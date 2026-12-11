// User PATH resolution for plugin subprocesses (issue #2406).
//
// A desktop launch from the macOS Finder/Dock (or a Linux session manager) hands the
// host process a sparse launchd PATH like `/usr/bin:/bin:/usr/sbin:/sbin`. Nothing
// the user actually installed is on it: no Homebrew, no nvm/fnm/volta/asdf/mise, no
// npm global prefix. stdio MCP servers installed through npx/pnpm then break twice:
//   1. probing `npx`/`pnpm` against that sparse PATH finds nothing, and
//   2. even when the launcher itself resolves, the package it downloads is a shim
//      starting with `#!/usr/bin/env node`, and `env` looks `node` up in the CHILD's
//      PATH — so pnpm dies with `exec: node: not found` and the plugin never starts.
//
// The local-agent layer (`src/host/local-agents/discover.js`, read-only reference)
// solves the same problem for agent CLIs with a login-shell probe plus a list of
// well-known install folders. This module is the plugin-system twin: deliberately
// self-contained because the plugin env contract (closed allowlist, nullification
// overlay, verbatim declared env) differs from the agent env contract, and because
// the agent list carries CLI-specific folders a plugin subprocess has no business
// searching. What plugins need is exactly the user's own PATH, reconstructed:
//   1. the login shell's `$PATH` entries (nvm/fnm/asdf/mise inject themselves there),
//   2. the npm global prefix bin folder,
//   3. the directory containing the running Node binary, or the desktop app's own
//      standalone runtime Node when the host itself is an Electron executable,
//   4. the newest nvm-installed Node on POSIX when the login shell did not resolve one
//      (zshrc-only nvm setup never reaches a login-shell probe),
//   5. well-known user install folders (Homebrew, ~/.local/bin, volta, mise, asdf,
//      bun, pnpm, npm-global, scoop shims) that exist on disk.
//
// Everything here is additive: the parent PATH order leads, extras are deduplicated
// and appended, never replacing what the parent already has. Secret-bearing env is
// irrelevant — only PATH composition happens in this module.
//
// Probe hygiene contract (review round 1): every child process spawned here runs
// with a `sanitizePluginEnv`-scrubbed environment — never `discover.js`'s agent-CLI
// `cleanEnv()`, which would inject agent-specific search dirs into PATH and leak
// credential-shaped variables (`AWS_*`, `GITHUB_TOKEN`, `NPM_TOKEN`, `SSH_AUTH_SOCK`,
// `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`) into whatever the user's login shell executes.
import { existsSync, readdirSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { basename, delimiter, dirname, join, posix, win32 } from 'node:path'
import { runProbeCommand } from '../local-agents/discover.js'
import { sanitizePluginEnv } from './env.js'

const LOGIN_PROBE_TIMEOUT_MS = 5_000
const MAX_EXTRA_DIRS = 128

// Unique sentinels bracketing the PATH output: login shells may echo profile noise,
// greetings, or command echoes onto stdout (broken `echo` in ~/.zshrc, fish greeting,
// keychain output). Only the slice between the LAST start marker and its matching
// end marker is trusted; everything else is discarded.
export const LOGIN_PATH_START = '__DSB_PATH_START__'
export const LOGIN_PATH_END = '__DSB_PATH_END__'

// The probe command intentionally never interpolates `$PATH` in POSIX shells:
// fish expands list variables element-wise without separators (`printf %s "$PATH"`
// concatenates entries into garbage), so a uniform external-printer approach keeps
// every shell honest. fish gets its own `(string join : -- $PATH)` form because
// `/usr/bin/printenv` does not understand fish syntax and POSIX shells lack
// fish's `string` builtin. The trailing `echo` guarantees a newline before the end
// marker even when the printer omits one (GNU coreutils `printenv PATH` behavior).
function loginPathCommand(shell) {
  if (typeof shell === 'string' && basename(shell) === 'fish') {
    return `echo ${LOGIN_PATH_START}; string join : -- $PATH; echo; echo ${LOGIN_PATH_END}`
  }
  return `echo ${LOGIN_PATH_START}; /usr/bin/printenv PATH; echo; echo ${LOGIN_PATH_END}`
}

// Well-known install folders checked with existsSync, mirroring the user-facing
// subset of the local-agent search list (agent-CLI-specific folders deliberately excluded).
function wellKnownDirs({ home = homedir(), platform = process.platform, env = process.env, exists = existsSync } = {}) {
  const candidates = [
    join(home, '.local', 'bin'),
    join(home, '.volta', 'bin'),
    join(home, '.asdf', 'shims'),
    join(home, '.local', 'share', 'mise', 'shims'),
    join(home, '.bun', 'bin'),
    join(home, '.cargo', 'bin'),
    join(home, '.npm-global', 'bin'),
    platform === 'darwin' ? join(home, 'Library', 'pnpm') : join(home, '.local', 'share', 'pnpm'),
    platform === 'win32' ? join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'npm') : '',
    platform === 'win32' ? join(home, 'scoop', 'shims') : '',
    join(home, 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ]
  const out = []
  for (const dir of candidates) {
    if (dir !== '' && !out.includes(dir) && exists(dir)) out.push(dir)
  }
  return out
}

// The directory of the running runtime when it actually contains a Node binary.
// A plain `node` host trivially qualifies; an Electron host does not (its binary is
// the app executable), so the folder is honestly skipped there instead of polluting PATH.
function nodeRuntimeDir({ execPath = process.execPath, platform = process.platform, exists = existsSync } = {}) {
  const dir = dirname(execPath)
  const names = platform === 'win32' ? ['node.exe'] : ['node']
  return names.some(name => exists(join(dir, name))) ? dir : null
}

function nodeBinaryName(platform) {
  return platform === 'win32' ? 'node.exe' : 'node'
}

// A standalone-Node hint is trusted only when it names the platform's Node binary.
// In particular, an Electron app executable is never a fallback: on macOS it lives
// in `<App>.app/Contents/MacOS`, and launching it without ELECTRON_RUN_AS_NODE would
// start the shell rather than run the npm shim. The bundled Office runtime path is
// the desktop app's own payload contract (`app/src/host.mjs` exports the location).
function validStandaloneNode(file, { platform, exists, execPath = process.execPath } = {}) {
  if (typeof file !== 'string' || file === '') return false
  const pathApi = platform === 'win32' ? win32 : posix
  const expected = nodeBinaryName(platform)
  const base = pathApi.basename(file)
  if ((platform === 'win32' ? base.toLowerCase() : base) !== expected) return false
  if (platform === 'darwin' && /(?:^|\/)[^/]+\.app\/Contents\/MacOS\/[^/]+$/.test(file)) return false
  if (file === execPath && process.versions.electron !== undefined) return false
  return exists(file)
}

// Node locations the host environment can expose even when the host itself is an
// Electron binary: the desktop Office payload, its runtime root, and Node-launched
// wrapper conventions. Only existing files with the real Node binary name qualify.
function standaloneNodeDirs({ env = process.env, platform = process.platform, exists = existsSync, execPath = process.execPath } = {}) {
  const pathApi = platform === 'win32' ? win32 : posix
  const nodeName = nodeBinaryName(platform)
  const out = []
  const addFile = (file) => {
    if (!validStandaloneNode(file, { platform, exists, execPath })) return
    const dir = pathApi.dirname(file)
    if (!out.includes(dir)) out.push(dir)
  }
  for (const key of ['DS_BOT_OFFICE_NODE', 'DSH_NODE_PATH', 'DS_BOT_NODE_PATH', 'NODE', 'npm_node_execpath']) {
    addFile(env?.[key])
  }
  const runtimeDir = env?.DS_BOT_RUNTIME_DIR
  if (typeof runtimeDir === 'string' && runtimeDir !== '') {
    addFile(pathApi.join(runtimeDir, 'primary-runtime', 'dependencies', 'node', 'bin', nodeName))
  }
  return out
}

function latestNvmNodeBin({ home = homedir(), platform = process.platform, exists = existsSync, readdir = readdirSync } = {}) {
  if (platform === 'win32') return null
  const root = join(home, '.nvm', 'versions', 'node')
  if (!exists(root)) return null
  let names
  try {
    names = readdir(root)
  } catch {
    return null
  }
  const versions = []
  for (const name of names) {
    const match = /^v(\d+)\.(\d+)\.(\d+)$/.exec(String(name))
    if (match) versions.push({ name, parts: match.slice(1).map(Number) })
  }
  versions.sort((a, b) => {
    for (let i = 0; i < 3; i += 1) {
      if (a.parts[i] !== b.parts[i]) return b.parts[i] - a.parts[i]
    }
    return 0
  })
  for (const version of versions) {
    const bin = join(root, version.name, 'bin')
    if (exists(bin) && exists(join(bin, 'node'))) return bin
  }
  return null
}

function dirsContainNode(dirs, { platform, exists }) {
  const nodeName = nodeBinaryName(platform)
  return dirs.some(dir => exists(join(dir, nodeName)))
}

// Extract the trusted PATH slice out of raw probe stdout: the content between the
// LAST start sentinel and the first end sentinel that follows it. Profile noise
// before the last start marker (including any spurious earlier marker a profile
// happens to echo) is discarded; output without the bracket pair yields null and
// contributes no directories at all — a partial parse of noisy output is worse
// than none because garbage lines can concatenate into phantom directories.
export function extractLoginPathSlice(raw) {
  const text = String(raw ?? '')
  const start = text.lastIndexOf(LOGIN_PATH_START)
  if (start === -1) return null
  const rest = text.slice(start + LOGIN_PATH_START.length)
  const end = rest.indexOf(LOGIN_PATH_END)
  if (end === -1) return null
  return rest.slice(0, end)
}

// Login-shell probe output, split into clean directory entries. Input must be the
// sentinel-bracketed raw stdout of the probe command; entries containing control
// characters (`\r`, `\n`, `\0`) are rejected because a real directory never carries
// them and their presence means noise leaked inside the bracket. Exported for tests;
// the split is delimiter-aware because POSIX shells speak `:`.
export function parseLoginPathOutput(text, { delim = delimiter, max = MAX_EXTRA_DIRS } = {}) {
  const slice = extractLoginPathSlice(text)
  if (slice === null) return []
  const outputLine = slice.replace(/^[\r\n]+|[\r\n]+$/g, '')
  return [...new Set(
    outputLine
      .split(delim)
      .filter(entry => (entry.startsWith('/') || /^[A-Za-z]:[\\/]/.test(entry))
        && !entry.includes('\r') && !entry.includes('\n') && !entry.includes('\0')),
  )].slice(0, max)
}

// The environment every probe child spawned from this module runs with: the plugin
// env contract's allowlist applied to the parent process env. This never inherits
// `discover.js`'s agent-CLI environment — its PATH would inject agent search dirs
// and its copy of the parent env would carry credential-shaped variables into the
// user's login shell startup and npm. `pathOverride` replaces any inherited PATH
// spelling for the target platform so the child sees exactly one composed PATH.
export function pluginProbeEnv({ baseEnv = process.env, pathOverride, platform = process.platform } = {}) {
  const env = sanitizePluginEnv(baseEnv, undefined, { platform })
  if (typeof pathOverride === 'string') {
    const isPathKey = key => (platform === 'win32' ? key.toUpperCase() === 'PATH' : key === 'PATH')
    for (const key of Object.keys(env)) {
      if (isPathKey(key)) delete env[key]
    }
    env.PATH = pathOverride
  }
  return env
}

function comspecOf(env) {
  for (const source of [env, process.env]) {
    if (!source || typeof source !== 'object') continue
    const key = Object.keys(source).find(k => k.toUpperCase() === 'COMSPEC')
    if (key && typeof source[key] === 'string' && source[key].trim() !== '') return source[key].trim()
  }
  return 'cmd.exe'
}

function resolveLoginShell(env = process.env, { getUserInfo = userInfo } = {}) {
  if (typeof env?.SHELL === 'string' && env.SHELL.trim() !== '') return env.SHELL.trim()
  try {
    const accountShell = getUserInfo()?.shell
    if (typeof accountShell === 'string' && accountShell.trim() !== '') return accountShell.trim()
  } catch { /* container UID or environment without a passwd entry */ }
  return '/bin/sh'
}

async function defaultProbe(file, args, { env, platform = process.platform, spawnCommand } = {}) {
  const probeEnvVal = env ?? pluginProbeEnv({ platform })
  let launchFile = file
  let launchArgs = args
  let spawnOptions
  // Node cannot spawn `.cmd`/`.bat` shims directly on Windows without a shell
  // (EINVAL after CVE-2024-27980). Route batch shims through ComSpec with fixed
  // literal probe arguments; `PATH` in `probeEnvVal` resolves `npm.cmd` safely.
  if (platform === 'win32' && /\.(?:cmd|bat)$/iu.test(file)) {
    launchFile = comspecOf(probeEnvVal)
    launchArgs = ['/d', '/s', '/c', `"${win32.basename(file)} ${args.join(' ')}"`]
    spawnOptions = { windowsVerbatimArguments: true }
  }
  const result = await runProbeCommand(launchFile, launchArgs, {
    timeoutMs: LOGIN_PROBE_TIMEOUT_MS,
    env: probeEnvVal,
    ...(spawnOptions ? { spawnOptions } : {}),
    ...(spawnCommand ? { spawnCommand } : {}),
  })
  return result.ok ? result.stdout : undefined
}

// Last non-empty line of a probe's stdout: `npm prefix -g` prints exactly one line,
// but a noisy npmrc script or shell wrapper can prepend junk.
function lastMeaningfulLine(raw) {
  const lines = String(raw ?? '').split(/\r?\n/).map(line => line.replace(/^[\r\n]+|[\r\n]+$/g, '')).filter(line => line !== '')
  return lines.at(-1)
}

// npm's global prefix must be one absolute path that can safely become a PATH entry.
// A relative answer, an embedded delimiter, or control characters mean wrapper noise
// (or a corrupt npm installation), not a directory plugins may search.
function validNpmPrefix(line, platform) {
  if (typeof line !== 'string' || line === '') return false
  const pathApi = platform === 'win32' ? win32 : posix
  const pathDelimiter = platform === 'win32' ? ';' : ':'
  return pathApi.isAbsolute(line)
    && !line.includes(pathDelimiter)
    && !line.includes('\r') && !line.includes('\n') && !line.includes('\0')
}

// Locate `npm` in one of the candidate PATH directories. Existence-only (not X_OK):
// npm resolution is best-effort and the actual spawn reports its own failure — the
// check exists so no useless child process is spawned when npm is clearly absent,
// and so a prefix probe never runs against an uncomposed PATH.
function findNpmOnPath(pathValue, { platform, exists }) {
  const pathApi = platform === 'win32' ? win32 : posix
  const sep = platform === 'win32' ? ';' : ':'
  const names = platform === 'win32' ? ['npm.cmd', 'npm.exe', 'npm'] : ['npm']
  for (const dir of String(pathValue ?? '').split(sep)) {
    if (!dir) continue
    for (const name of names) {
      try {
        const candidate = pathApi.join(dir, name)
        if (exists(candidate)) return { name, path: candidate }
      } catch { /* skip unreadable entries */ }
    }
  }
  return null
}

// Shared discovery flow used by both production probing and test hooks so Windows
// and POSIX share identical npm-prefix resolution and validation.
async function collectUserPathDirs({
  runProbe,
  shell,
  env = process.env,
  platform = process.platform,
  exists = existsSync,
  execPath = process.execPath,
  home = homedir(),
  requireExisting = false,
}) {
  const delim = platform === 'win32' ? ';' : ':'
  const out = []
  const loginDirs = []
  // Step 1 (POSIX only): the login shell knows nvm/fnm/asdf/mise. Bracketed output
  // parsing discards profile noise, and fish gets a list-aware command. Windows
  // has no POSIX login shell, so it skips straight to the npm-prefix probe.
  if (platform !== 'win32') {
    const loginOut = await runProbe(shell, ['-l', '-c', loginPathCommand(shell)], {
      env: pluginProbeEnv({ baseEnv: env, platform }),
      platform,
    }).catch(() => undefined)
    if (typeof loginOut === 'string') {
      for (const dir of parseLoginPathOutput(loginOut, { delim })) {
        if (!requireExisting || exists(dir)) {
          loginDirs.push(dir)
          out.push(dir)
        }
      }
    }
  }
  // Step 2: only after the login result is in (POSIX) or directly on Windows,
  // compose the candidate PATH (parent + login entries + runtime/well-known dirs)
  // and probe npm's global prefix against THAT — sparse launchd PATHs rarely carry
  // npm, and Windows users with a custom npm prefix also need it on child PATH.
  const parentKey = pathKeyOf(env, platform)
  const parentPath = typeof env?.[parentKey] === 'string' ? env[parentKey] : ''
  const candidate = buildChildPath(parentPath, {
    extraDirs: userPathDirs({ loginDirs, platform, env, exists, execPath, home }),
    delim,
  })
  const npmFound = findNpmOnPath(candidate, { platform, exists })
  if (npmFound !== null) {
    const npmFile = platform === 'win32' ? npmFound.name : 'npm'
    const prefix = await runProbe(npmFile, ['prefix', '-g'], {
      env: pluginProbeEnv({ baseEnv: env, pathOverride: candidate, platform }),
      platform,
    }).catch(() => undefined)
    const line = typeof prefix === 'string' ? lastMeaningfulLine(prefix) : undefined
    if (validNpmPrefix(line, platform)) {
      const npmBin = platform === 'win32' ? line : posix.join(line, 'bin')
      if (!out.includes(npmBin) && (!requireExisting || exists(npmBin))) out.push(npmBin)
    }
  }
  return [...new Set(out)]
}

// Module-level frozen result of the one-time login-shell / npm-prefix probe. Frozen
// forever once the probe settles — including when it failed — because the probe
// result feeds the MCP mount config hash, and a PATH that flips mid-session would
// thrash mounts into pointless restarts. Well-known dirs are still re-evaluated live
// in userPathDirs().
let frozenLoginDirs = null
let probeInflight = null

/**
 * Resolve the login shell's PATH entries (POSIX) and npm global prefix bin dir once
 * per process. The probe never throws: a hung or missing shell yields an empty list,
 * and the well-known fallbacks still cover Homebrew and version managers. Pass `probe`
 * (or `spawnCommand`) in tests to bypass real subprocesses; custom probes are neither
 * cached nor shared globally. On POSIX, the probe runs strictly in sequence: login
 * shell first, then `npm prefix -g` against the candidate PATH composed from the
 * login result plus the parent PATH — never concurrently with a PATH that does not
 * yet know where npm lives.
 */
export async function refreshUserPathDirs({
  probe,
  shell,
  env = process.env,
  platform = process.platform,
  exists = existsSync,
  execPath = process.execPath,
  home = homedir(),
  getUserInfo = userInfo,
  spawnCommand,
} = {}) {
  const effectiveShell = typeof shell === 'string' && shell.trim() !== ''
    ? shell.trim()
    : resolveLoginShell(env, { getUserInfo })
  if (typeof probe === 'function') {
    return collectUserPathDirs({
      runProbe: (file, args, opts) => probe(file, args, opts),
      shell: effectiveShell,
      env,
      platform,
      exists,
      execPath,
      home,
      requireExisting: false,
    })
  }
  if (typeof spawnCommand === 'function') {
    return collectUserPathDirs({
      runProbe: (file, args, opts) => defaultProbe(file, args, { ...opts, spawnCommand }),
      shell: effectiveShell,
      env,
      platform,
      exists,
      execPath,
      home,
      requireExisting: true,
    })
  }
  if (frozenLoginDirs !== null) return frozenLoginDirs
  probeInflight ??= collectUserPathDirs({
    runProbe: defaultProbe,
    shell: effectiveShell,
    env,
    platform,
    exists,
    execPath,
    home,
    requireExisting: true,
  }).then((dirs) => {
    frozenLoginDirs = dirs
    return dirs
  }).finally(() => { probeInflight = null })
  return probeInflight
}

/**
 * Extra directories (beyond the parent PATH) a plugin subprocess may need, deduped
 * in lookup order: frozen login-shell entries, the running or bundled Node's bin
 * folder, the newest nvm fallback when login PATH has no Node, then well-known
 * install folders that exist. Pure and synchronous so both command probing and
 * child-env construction can share it; `loginDirs` is injectable for tests.
 */
export function userPathDirs({
  loginDirs = frozenLoginDirs ?? [],
  platform = process.platform,
  env = process.env,
  exists = existsSync,
  execPath = process.execPath,
  home = homedir(),
  readdir = readdirSync,
} = {}) {
  const out = []
  for (const dir of loginDirs) {
    if (typeof dir === 'string' && dir !== '' && !out.includes(dir)) out.push(dir)
  }
  const runtimeDir = nodeRuntimeDir({ execPath, platform, exists })
  if (runtimeDir !== null && !out.includes(runtimeDir)) out.push(runtimeDir)
  for (const dir of standaloneNodeDirs({ env, platform, exists, execPath })) {
    if (!out.includes(dir)) out.push(dir)
  }
  // zsh users often initialize nvm in .zshrc, which a login probe does not read.
  // Only scan the newest installed nvm Node when the login result itself has none;
  // an explicit login-shell Node keeps the user's chosen precedence.
  if (!dirsContainNode(loginDirs, { platform, exists })) {
    const nvmBin = latestNvmNodeBin({ home, platform, exists, readdir })
    if (nvmBin !== null && !out.includes(nvmBin)) out.push(nvmBin)
  }
  for (const dir of wellKnownDirs({ home, platform, env, exists })) {
    if (!out.includes(dir)) out.push(dir)
  }
  return out.slice(0, MAX_EXTRA_DIRS)
}

/**
 * Compose the child PATH string: the parent's entries first in their original order,
 * then each extra dir once. Empty pieces are dropped; extras already present in
 * the parent PATH are never duplicated.
 */
export function buildChildPath(parentPath, { extraDirs = [], delim = delimiter } = {}) {
  const dirs = String(parentPath ?? '').split(delim).filter(Boolean)
  for (const extra of extraDirs) {
    if (typeof extra === 'string' && extra !== '' && !dirs.includes(extra)) dirs.push(extra)
  }
  return dirs.join(delim)
}

// Target-platform PATH key lookup (Windows spells it `Path`; POSIX is exact uppercase `PATH`).
export function pathKeyOf(env, platform = process.platform) {
  if (!env || typeof env !== 'object') return 'PATH'
  if (platform !== 'win32') return 'PATH'
  return Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
}

/**
 * Return the final explicit env for an MCP stdio transport. POSIX environment names
 * are case-sensitive, so `PATH` and any differently cased declared variables (e.g.
 * `path` or `Path`) coexist verbatim without renaming. Windows needs every PATH
 * spelling the parent can contribute overwritten with the same winning value: DSH
 * merges `{ ...scrubbedParentEnv(), ...config.env }`, object spread keeps an
 * overwritten key at its original position, and cross-spawn's path-key picks the
 * LAST case-variant in the merged object. Writing only uppercase PATH can therefore
 * lose to a later stale parent `Path`; writing PATH, the standard Windows `Path`,
 * and every spelling present in the parent makes whichever key wins resolve to the
 * same enhanced value.
 */
export function transportPathEnv(env, { platform = process.platform, parentEnv = process.env } = {}) {
  if (platform !== 'win32') return { ...env }
  const out = {}
  let hasPath = false
  let pathValue
  for (const [key, value] of Object.entries(env ?? {})) {
    if (key.toUpperCase() === 'PATH') {
      hasPath = true
      pathValue = value
    } else {
      out[key] = value
    }
  }
  if (!hasPath) return out
  const keys = []
  const add = (key) => {
    if (!keys.includes(key)) keys.push(key)
  }
  add('PATH')
  add('Path')
  for (const key of Object.keys(parentEnv ?? {})) {
    if (key.toUpperCase() === 'PATH') add(key)
  }
  for (const key of keys) out[key] = pathValue
  return out
}

/**
 * The explicit PATH entry for a plugin child's env config, given the base env the
 * host would otherwise pass. The key is canonical uppercase `PATH` as the stable
 * computation baseline; `transportPathEnv` decides the final Windows spellings at
 * the transport boundary. The default extra dirs and the separator both follow
 * the TARGET platform, so a win32 child path is always `;`-joined even when
 * computed from a POSIX host test.
 */
export function childPathEntry(env = process.env, {
  platform = process.platform,
  extraDirs = userPathDirs({ env, platform }),
} = {}) {
  const isWin = platform === 'win32'
  const delim = isWin ? ';' : ':'
  const parentKey = pathKeyOf(env, platform)
  const parentValue = env && typeof env === 'object' && typeof env[parentKey] === 'string' ? env[parentKey] : ''
  return { key: 'PATH', value: buildChildPath(parentValue, { extraDirs, delim }) }
}
