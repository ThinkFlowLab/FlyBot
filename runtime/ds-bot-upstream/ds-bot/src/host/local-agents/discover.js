// Finding agent CLIs and the environment they run in: PATH plus the user's
// login-shell PATH plus the usual install folders, and an environment that
// keeps their own sign-in but leaks nothing of ours.
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, posix, win32 } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { StringDecoder } from 'node:string_decoder'
import { compareSemver, parseSemver } from '../../shared/semver.js'
import { isInjectedGitConfigEnvKey } from '../git-config-env.js'

// The CLI signs in by itself; an API key or another agent's backend variable in
// our environment would shadow that or leak, so neither reaches the child.
const DROP_EXACT = new Set([
  'ACP_BACKEND', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'XAI_API_KEY', 'ELECTRON_RUN_AS_NODE',
])
const DROP_PREFIX = ['DS_BOT_', 'DSH_', 'ANTIGRAVITY_', 'AGY_', 'DEEPSEEK_']
export const PROBE_FORCE_KILL_AFTER_MS = 1_000
const DEFAULT_FORCE_KILL_AFTER_MS = 5_000
const MAX_PROBE_OUTPUT_BYTES = 1024 * 1024
const POST_KILL_CLOSE_MS = 250

function isFile(path) {
  try { return statSync(path).isFile() } catch { return false }
}

function findEnvKey(env, upperName) {
  if (env === undefined || env === null) return undefined
  return Object.keys(env).find(key => key.toUpperCase() === upperName && env[key] !== undefined)
}

function setCaseInsensitiveEnv(env, name, value) {
  const upper = name.toUpperCase()
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper && key !== name) delete env[key]
  }
  env[name] = value
}

export function isDroppedEnvKey(key) {
  const upper = String(key ?? '').toUpperCase()
  return isInjectedGitConfigEnvKey(upper)
    || DROP_EXACT.has(upper)
    || DROP_PREFIX.some(prefix => upper.startsWith(prefix))
}

export function cleanEnv(extra = {}) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    // Git's injected config is one group; dropping only KEY leaves COUNT/VALUE malformed.
    if (isDroppedEnvKey(key)) continue
    env[key] = value
  }
  // A CLI found outside our sparse PATH (a script with `#!/usr/bin/env node`)
  // needs the same folders to find its interpreter. Windows spells it `Path`.
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
  env[pathKey] = searchDirs().join(delimiter)
  for (const [key, value] of Object.entries(extra)) {
    setCaseInsensitiveEnv(env, key, value)
  }
  // An isolated Grok home (any spec carrying GROK_HOME) and the host's
  // GROK_AUTH_PATH single-file override are mutually exclusive: if both reach
  // the child, the CLI reads and writes the GLOBAL credential file while every
  // probe watches the isolated one. The override never survives into such a
  // child — login, logout, status probes and the ACP engine alike.
  if (Object.keys(env).some(key => key.toUpperCase() === 'GROK_HOME')) {
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'GROK_AUTH_PATH') delete env[key]
    }
  }
  return env
}

// Loopback entries every NO_PROXY merge carries: the IPv6 loopback goes in both
// spellings because Node's undici matches the unbracketed form while curl and
// older Bun builds only match the bracketed literal `[::1]`. Team tools reach a
// CLI over a loopback MCP server; unlike Node's fetch, some CLIs route even
// 127.0.0.1 through HTTP_PROXY/HTTPS_PROXY (Bun does, #3347) unless loopback is
// excluded.
const LOOPBACK_NO_PROXY = ['127.0.0.1', 'localhost', '::1', '[::1]']

// Merges the loopback exclusions into the NO_PROXY/no_proxy of a copy of `env`.
// Existing entries keep their order and survive; the loopback entries are
// appended when missing (matching entries compare case-insensitively, as every
// NO_PROXY reader does) — except when the user already bypasses everything with
// a standalone `*` wildcard: curl and undici honor `*` only as the whole list,
// so rewriting it to `*,127.0.0.1,...` would silently re-enable proxying for
// hosts the user excluded. `*` alone already covers loopback, so it survives
// untouched. Odd casings (Windows `No_Proxy`) fold into the two canonical keys
// instead of becoming case duplicates on a case-insensitive process environment.
//
// POSIX children get both canonical spellings (curl honors only lowercase
// no_proxy while other readers honor only the uppercase form), each keeping its
// own exclusion list. Windows is different: the environment block is
// case-insensitive, so a child receives exactly one effective value even when
// the block carries several case variants — and which one wins is the
// unpredictable result of sorting and merging. If a narrow `no_proxy` and a
// global `NO_PROXY=*` both reached the block, the `*` could silently swallow
// the narrow exemptions, or vice versa. So on win32 this merges every variant
// into a deterministic pick (the same preference order POSIX lowercase readers
// use: lowercase, then uppercase, then odd casings) and writes exactly one
// `NO_PROXY` key.
export function withLoopbackNoProxy(env, { platform = process.platform } = {}) {
  const next = { ...env }
  // Only the literal empty string `''` counts as unset, matching curl's own
  // `no_proxy[0] == '\0'` check (whitespace-only `' '` still takes precedence).
  const nonEmpty = value => (typeof value === 'string' && value !== '' ? value : undefined)
  let upperRaw
  let lowerRaw
  let oddRaw
  for (const key of Object.keys(next)) {
    if (key.toUpperCase() !== 'NO_PROXY') continue
    const value = next[key]
    delete next[key]
    if (key === 'NO_PROXY') upperRaw = value
    else if (key === 'no_proxy') lowerRaw = value
    // An empty odd-cased duplicate must not shadow a real value the way a raw
    // undefined check would: only the first NON-EMPTY odd casing counts.
    else if (oddRaw === undefined && nonEmpty(value) !== undefined) oddRaw = value
  }
  const upper = nonEmpty(upperRaw)
  const lower = nonEmpty(lowerRaw)
  const odd = nonEmpty(oddRaw)
  if (platform === 'win32') {
    const base = lower ?? upper ?? odd
    next.NO_PROXY = mergeLoopbackEntries(base)
    return next
  }
  // Keep each canonical spelling's own non-empty exclusion list when both are
  // set so an overridden uppercase `NO_PROXY=*` is never promoted into
  // lowercase `no_proxy` (which curl prefers) and vice versa.
  const baseUpper = upper ?? lower ?? odd
  const baseLower = lower ?? upper ?? odd
  next.NO_PROXY = mergeLoopbackEntries(baseUpper)
  next.no_proxy = mergeLoopbackEntries(baseLower)
  return next
}

function mergeLoopbackEntries(rawValue) {
  // Only the exact literal `*` (before trimming or splitting) means global
  // bypass in curl; values like `' * '`, `'*,*'`, or `'*,'` are not global
  // wildcards in curl and must not be normalized into bare `*`.
  if (rawValue === '*') return '*'
  const values = []
  if (typeof rawValue === 'string') {
    for (const entry of rawValue.split(',')) {
      const trimmed = entry.trim()
      if (trimmed !== '' && !values.some(seen => seen.toLowerCase() === trimmed.toLowerCase())) values.push(trimmed)
    }
  }
  for (const entry of LOOPBACK_NO_PROXY) {
    if (!values.some(seen => seen.toLowerCase() === entry)) values.push(entry)
  }
  return values.join(',')
}

// Background probes disable mise auto-install/network metadata fetches unless the
// user explicitly configured a non-empty MISE_OFFLINE; live sessions keep plain cleanEnv().
export function withProbeEnv(env = cleanEnv()) {
  const next = { ...env }
  const existingKey = findEnvKey(next, 'MISE_OFFLINE')
  if (existingKey === undefined || String(next[existingKey]).trim() === '') {
    setCaseInsensitiveEnv(next, existingKey ?? 'MISE_OFFLINE', '1')
  }
  return next
}

export function probeEnv(extra = {}) {
  return withProbeEnv(cleanEnv(extra))
}

const ALLOWED_PROFILE_PROBE_ENV = new Set(['AGY_CLI_FORCE_FILE_TOKEN_STORAGE'])

// Builds a probe environment from sanitized host env + explicit caller/profile
// overrides (CLAUDE_CONFIG_DIR, CODEX_HOME, MISE_OFFLINE, etc.)
// without leaking dropped host secrets or losing PATH when overrideEnv is sparse.
function probeEnvWithOverride(overrideEnv, extraEnv) {
  const merged = {}
  if (overrideEnv !== undefined && overrideEnv !== null && overrideEnv !== process.env) {
    for (const [key, value] of Object.entries(overrideEnv)) {
      if (value === undefined || isDroppedEnvKey(key)) continue
      setCaseInsensitiveEnv(merged, key, String(value))
    }
  }
  if (extraEnv !== undefined && extraEnv !== null) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value === undefined || (isDroppedEnvKey(key) && !ALLOWED_PROFILE_PROBE_ENV.has(key.toUpperCase()))) continue
      setCaseInsensitiveEnv(merged, key, String(value))
    }
  }
  return probeEnv(merged)
}

export function agentEnv(executable, env, { platform = process.platform, find = name => findExecutable(name, { platform, env }) } = {}) {
  if (platform !== 'win32' || !/^pi-acp(?:\.(?:cmd|bat|exe))?$/iu.test(win32.basename(executable)) || Object.keys(env).some(key => key.toUpperCase() === 'PI_ACP_PI_COMMAND')) return env
  const pi = find('pi')
  return pi === undefined ? env : { ...env, PI_ACP_PI_COMMAND: pi }
}

function isChildAlive(child) {
  return child !== undefined && child.exitCode == null && child.signalCode == null
}

// Whether ANY process of the detached child's POSIX process group still lives.
// `kill(-pid, 0)` answers for the whole group: a leader that exited first does
// not prove its descendants are gone — they are exactly the processes that can
// keep ignoring SIGTERM. EPERM means the group exists but belongs to another
// user, which for liveness purposes is still alive.
export function processGroupAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

// Signals the whole process group of a detached child; false when there is no
// such group left. Guarded against pgid 0/-1 exactly like signalChild.
export function signalProcessGroup(pid, signal) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false
  try {
    process.kill(-pid, signal)
    return true
  } catch {
    return false
  }
}

function killWindowsTree(child, spawnKiller = spawn) {
  if (!isChildAlive(child)) return
  const pid = child.pid
  const fallback = () => {
    if (isChildAlive(child)) {
      try { child.kill() } catch {}
    }
  }
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    fallback()
    return
  }
  try {
    // On Windows, child.kill('SIGTERM') immediately calls TerminateProcess on the
    // parent only and orphans descendants. Run taskkill /T /F first and only fall
    // back to child.kill() if taskkill itself fails while the parent is still alive.
    const killer = spawnKiller('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    let fellBack = false
    const onFail = () => {
      if (fellBack) return
      fellBack = true
      fallback()
    }
    killer?.once?.('error', onFail)
    killer?.once?.('close', (code) => { if (code !== 0) onFail() })
    killer?.unref?.()
  } catch {
    fallback()
  }
}

function signalChild(child, signal, { processGroup = false, platform = process.platform, spawnKiller = spawn } = {}) {
  if (!isChildAlive(child)) return
  if (platform === 'win32') {
    killWindowsTree(child, spawnKiller)
    return
  }
  const pid = child.pid
  // Negative PID targets the detached child's process group so grandchildren holding
  // stdout/stderr pipes die together; guard pid > 1 to never signal pgid 0 or -1.
  if (processGroup && Number.isSafeInteger(pid) && pid > 1) {
    try {
      process.kill(-pid, signal)
      return
    } catch {}
  }
  try { child.kill(signal) } catch {}
}

// Runs a short-lived probe child with bounded timeout, SIGTERM->SIGKILL escalation
// across its process group/tree, and capped output so a hung or SIGTERM-ignoring CLI
// never stalls discovery or leaks orphan processes.
export function runProbeCommand(file, args, {
  env,
  timeoutMs = 5_000,
  forceKillAfterMs = PROBE_FORCE_KILL_AFTER_MS,
  maxOutputBytes = MAX_PROBE_OUTPUT_BYTES,
  signal,
  spawnOptions = {},
  spawnCommand = spawn,
} = {}) {
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, timedOut: false, aborted: true, overflowed: false, stdout: '', stderr: '', code: null, signal: null, error: new Error('probe aborted') })
  }
  if (timeoutMs <= 0) {
    return Promise.resolve({ ok: false, timedOut: true, aborted: false, overflowed: false, stdout: '', stderr: '', code: null, signal: null, error: new Error('probe timed out') })
  }
  return new Promise((resolve) => {
    const processGroup = process.platform !== 'win32'
    let child
    try {
      child = spawnCommand(file, args, {
        ...spawnOptions,
        env: withProbeEnv(env ?? cleanEnv()),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: processGroup,
      })
    } catch (error) {
      resolve({ ok: false, timedOut: false, aborted: false, overflowed: false, stdout: '', stderr: '', code: null, signal: null, error })
      return
    }

    let settled = false
    let timedOut = false
    let aborted = false
    let overflowed = false
    let killing = false
    let stdout = ''
    let stderr = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')
    let timeoutTimer
    let forceKillTimer
    let postKillTimer

    const cleanup = () => {
      clearTimeout(timeoutTimer)
      clearTimeout(forceKillTimer)
      clearTimeout(postKillTimer)
      signal?.removeEventListener('abort', onAbort)
    }

    const finish = ({ code = null, sig = null, spawnError } = {}) => {
      if (settled) return
      settled = true
      cleanup()
      stdout += stdoutDecoder.end()
      stderr += stderrDecoder.end()
      const ok = spawnError === undefined && !timedOut && !aborted && !overflowed && code === 0 && sig === null
      const error = ok ? null : (spawnError ?? new Error(
        timedOut ? 'probe timed out'
          : aborted ? 'probe aborted'
            : overflowed ? 'probe output limit exceeded'
              : `probe exited${sig !== null ? ` on ${sig}` : code !== null ? ` with code ${code}` : ''}`,
      ))
      resolve({ ok, timedOut, aborted, overflowed, stdout, stderr, code, signal: sig, error })
    }

    const schedulePostKillClose = (fallbackSig) => {
      postKillTimer = setTimeout(() => {
        child.stdout?.destroy()
        child.stderr?.destroy()
        finish({ code: child.exitCode, sig: child.signalCode ?? fallbackSig })
      }, POST_KILL_CLOSE_MS)
      postKillTimer.unref?.()
    }

    const beginKill = () => {
      if (killing || settled) return
      killing = true
      clearTimeout(timeoutTimer)
      if (process.platform === 'win32') {
        signalChild(child, 'SIGKILL', { processGroup: false })
        schedulePostKillClose('SIGKILL')
        return
      }
      signalChild(child, 'SIGTERM', { processGroup })
      forceKillTimer = setTimeout(() => {
        if (settled) return
        signalChild(child, 'SIGKILL', { processGroup })
        schedulePostKillClose('SIGKILL')
      }, Math.max(0, forceKillAfterMs))
      forceKillTimer.unref?.()
    }

    const onAbort = () => {
      if (killing || settled) return
      aborted = true
      beginKill()
    }

    child.stdout?.on('data', (chunk) => {
      if (overflowed || killing || settled) return
      const size = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk)
      if (stdoutBytes + size > maxOutputBytes) {
        overflowed = true
        beginKill()
        return
      }
      stdoutBytes += size
      stdout += Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      if (overflowed || killing || settled) return
      const size = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk)
      if (stderrBytes + size > maxOutputBytes) {
        overflowed = true
        beginKill()
        return
      }
      stderrBytes += size
      stderr += Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk)
    })

    child.once('error', spawnError => finish({ spawnError }))
    child.once('close', (code, sig) => finish({ code, sig }))

    timeoutTimer = setTimeout(() => {
      if (killing || settled) return
      timedOut = true
      beginKill()
    }, timeoutMs)
    timeoutTimer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

// A command's output, or undefined. Never synchronous: this runs inside the DSH
// host, and a blocking child process there freezes every Session.
const outputOf = async (file, args, options) => {
  const result = await runProbeCommand(file, args, { timeoutMs: 5_000, forceKillAfterMs: PROBE_FORCE_KILL_AFTER_MS, env: probeEnv(), ...options })
  return result.ok ? result.stdout : undefined
}

const PACKAGES_KEY = 'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages'

async function bundledCodex(env, query, fileExists) {
  const systemRoot = envValue(env, 'SystemRoot', 'win32')
  if (!win32.isAbsolute(systemRoot)) return undefined
  const output = await query(win32.join(systemRoot, 'System32', 'reg.exe'), ['query', PACKAGES_KEY, '/s', '/f', 'OpenAI.Codex_', '/d'])
  const roots = [...(output ?? '').matchAll(/^\s*PackageRootFolder\s+REG_SZ\s+([^\r\n]+)$/gimu)]
    .map(match => match[1].trim())
    .filter(root => win32.isAbsolute(root) && /^OpenAI\.Codex_/iu.test(win32.basename(root)))
  roots.sort((a, b) => win32.basename(b).localeCompare(win32.basename(a), 'en', { numeric: true }))
  return roots.map(root => win32.join(root, 'app', 'resources', 'codex.exe')).find(fileExists)
}

async function bundledClaude(env, readDirs, fileExists) {
  const localAppData = envValue(env, 'LOCALAPPDATA', 'win32')
  if (!win32.isAbsolute(localAppData)) return undefined
  const base = win32.join(localAppData, 'Claude-Data')
  let newest
  let executable
  for (const pkg of await readDirs(base)) {
    const versions = win32.join(base, pkg, 'claude-code')
    for (const version of await readDirs(versions)) {
      if (!parseSemver(version) || (newest && compareSemver(version, newest) <= 0)) continue
      const dir = win32.join(versions, version)
      for (const build of await readDirs(dir)) {
        const root = win32.join(dir, build)
        const cli = win32.join(root, 'claude.exe')
        if (!fileExists(win32.join(root, '.verified')) || !fileExists(cli)) continue
        newest = version
        executable = cli
        break
      }
    }
  }
  return executable
}

export async function windowsBundledClis({ env = process.env, query = outputOf, readDirs = path => readdir(path).catch(() => []), fileExists = isFile } = {}) {
  const [codex, claude] = await Promise.all([bundledCodex(env, query, fileExists), bundledClaude(env, readDirs, fileExists)])
  return { codex, claude }
}

// macOS/Linux apps launched from a dock icon inherit a sparse PATH; the login
// shell knows where the user actually installed things, and so does npm's global
// prefix. Both are looked up in the background and kept for a minute.
let found = { at: 0, dirs: [], bundled: {} }
let looking
let lookingForced

export function isBundledExecutable(command, path) {
  return typeof path === 'string' && Object.hasOwn(found.bundled, command) && found.bundled[command] === path
}

export function refreshSearchDirs({ force = false, platform = process.platform, scanBundled = windowsBundledClis } = {}) {
  const windows = platform === 'win32'
  if (!(windows && force) && Date.now() - found.at < 60_000) return Promise.resolve()
  if (looking) {
    // A normal scan may already have read the old package location before an update.
    if (windows && force && !lookingForced) return looking.then(() => refreshSearchDirs({ force, platform, scanBundled }))
    return looking
  }
  lookingForced = windows && force
  looking = Promise.all([
    windows ? undefined : outputOf(process.env.SHELL ?? '/bin/sh', ['-l', '-c', 'printf %s "$PATH"']),
    // `npm bin -g` is gone since npm 9; the prefix holds the bin folder. Node starts
    // no `.cmd` without a shell, and npm's Windows prefix is fixed, so it is not asked.
    windows ? undefined : outputOf('npm', ['prefix', '-g']),
    windows ? scanBundled() : {},
  ]).then(([loginPath, prefix, bundled]) => {
    const npmBin = windows ? (process.env.APPDATA ? join(process.env.APPDATA, 'npm') : undefined)
      : prefix?.trim() ? join(prefix.trim(), 'bin') : undefined
    found = { at: Date.now(), dirs: [...(loginPath ?? '').split(delimiter).filter(Boolean), ...(npmBin ? [npmBin] : [])], bundled }
  }).finally(() => { looking = undefined })
  return looking
}

// Every folder a CLI may hide in, in lookup order.
function searchDirs() {
  const home = homedir()
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  for (const extra of [
    ...found.dirs,
    join(home, '.grok', 'bin'),
    join(home, '.local', 'bin'),
    join(home, '.local', 'share', 'devin', 'cli', '_versions', 'current', 'bin'),
    join(home, '.opencode', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.cargo', 'bin'),
    join(home, '.npm-global', 'bin'),
    process.platform === 'darwin' ? join(home, 'Library', 'pnpm') : join(home, '.local', 'share', 'pnpm'),
    process.platform === 'win32' ? join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'npm') : '',
    process.platform === 'win32' ? join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'agy', 'bin') : '',
    process.platform === 'win32' ? join(home, 'scoop', 'shims') : '',
    join(home, 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ]) {
    if (extra !== '' && !dirs.includes(extra) && existsSync(extra)) dirs.push(extra)
  }
  return dirs
}

// The executable's full path, or undefined when the CLI is not installed. Only
// file checks: the folders from refreshSearchDirs() join once it has run.
export function findExecutable(name, { platform = process.platform, env = process.env, isFile: fileExists = isFile } = {}) {
  const windows = platform === 'win32'
  const pathJoin = windows ? win32.join : join
  const allowedExt = ['.cmd', '.exe', '.bat', '.com']
  const hasExtension = allowedExt.includes(win32.extname(name).toLowerCase())
  if (name.includes('/') || name.includes('\\')) {
    if (windows && !hasExtension) return undefined
    const path = name.startsWith('~') ? join(homedir(), name.slice(1)) : name
    return fileExists(path) ? path : undefined
  }
  const pathExt = env.PATHEXT === undefined ? allowedExt : env.PATHEXT.split(';').map(ext => ext.toLowerCase()).filter(ext => allowedExt.includes(ext))
  const extensions = windows && !hasExtension ? pathExt : ['']
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
  const dirs = windows ? [...(env[pathKey] ?? '').split(';').filter(Boolean), ...(platform === process.platform ? searchDirs() : [])] : searchDirs()
  const seen = windows ? new Set() : undefined
  for (const dir of dirs) {
    if (seen !== undefined) {
      if (!win32.isAbsolute(dir)) continue
      const key = win32.normalize(dir).replace(/\\+$/u, '')
      if (seen.has(key)) continue
      seen.add(key)
    }
    for (const ext of extensions) {
      const path = pathJoin(dir, `${name}${ext}`)
      if (fileExists(path)) return path
    }
  }
  // A desktop application's private tools must not join the general command PATH.
  if (windows && extensions.includes('.exe') && Object.hasOwn(found.bundled, name)) {
    const executable = found.bundled[name]
    if (executable && fileExists(executable)) return executable
  }
  return undefined
}

export function findEngineExecutable(spec, find = findExecutable) {
  for (const command of spec.commands ?? [spec.command]) {
    const path = find(command)
    if (path !== undefined) return path
  }
  return undefined
}

// Keep a normal launch synchronous up to spawn; only a missing Windows bundle needs I/O.
export function findEngineExecutableForLaunch(spec, find, { platform = process.platform, refresh = refreshSearchDirs } = {}) {
  const path = findEngineExecutable(spec, find)
  if (path !== undefined || platform !== 'win32' || !['codex', 'claude'].includes(spec.command)) return path
  // A desktop update can remove the cached version directory between listing and launch.
  return refresh({ force: true }).then(() => findEngineExecutable(spec, find))
}

// npm's shims name their runner in _prog: "%dp0%\node.exe" when one lies beside them, else "node".
const SHIM_PROGRAM = /SET "_prog=(?:%dp0%\\)?([^"\\]+?)(?:\.exe)?"/iu
const CMD_SAFE = /^[\w\-.:/\\=@+,~ ]*$/u

// What a Windows shim starts: the quoted paths on its last line that passes the
// arguments on (%*), with the shim's folder (npm "%dp0%", pnpm "%~dp0") filled in.
function shimLaunch(shim, dir, { exists, find }) {
  const line = shim.split(/\r?\n/u).filter(text => text.includes('%*')).at(-1) ?? ''
  const paths = [...line.matchAll(/"([^"]+)"/gu)].map(match => match[1])
  if (paths.length === 0) return undefined
  const stripShimDir = path => path.replace(/^%~?dp0%?\\?/iu, '')
  const script = stripShimDir(paths.at(-1))
  if (/%[^%\\/]+%/u.test(script)) return undefined
  const target = win32.resolve(dir, script)
  if (paths.length === 1 && /\.exe$/iu.test(target)) return { file: target }
  const named = paths.length > 1 && paths[0] !== '%_prog%' ? win32.resolve(dir, stripShimDir(paths[0])) : undefined
  const program = SHIM_PROGRAM.exec(shim)?.[1] ?? 'node'
  const runner = named !== undefined && exists(named) ? named : exists(win32.join(dir, `${program}.exe`)) ? win32.join(dir, `${program}.exe`) : find(program)
  return runner !== undefined && /\.exe$/iu.test(runner) ? { file: runner, script: target } : undefined
}

// The program and arguments that start `executable`. Node starts no `.cmd` or
// `.bat` without a shell (spawn EINVAL), and a shell would mangle a system prompt
// with quotes or line breaks. The shims that npm and pnpm install for a CLI only
// start a script with Node or a program beside them, so that runs directly.
export function launchOf(executable, args, { platform = process.platform, readFile = readFileSync, exists = existsSync, find = findExecutable } = {}) {
  if (platform !== 'win32' || !/\.(?:cmd|bat)$/iu.test(executable)) return { file: executable, args }
  let shim = ''
  try { shim = readFile(executable, 'utf8') } catch { /* started through cmd.exe below */ }
  const shimmed = shimLaunch(shim, win32.dirname(executable), { exists, find })
  if (shimmed !== undefined) return { file: shimmed.file, args: shimmed.script === undefined ? args : [shimmed.script, ...args] }
  // Another kind of batch file goes through cmd.exe, which only passes plain arguments intact.
  if (![executable, ...args].every(arg => CMD_SAFE.test(arg))) {
    throw new Error(`${win32.basename(executable)} is a batch file that DS Bot cannot start with these arguments. Point the agent at its .exe or Node script instead.`)
  }
  const line = [executable, ...args].map(arg => (arg === '' || arg.includes(' ') ? `"${arg}"` : arg)).join(' ')
  return { file: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], options: { windowsVerbatimArguments: true } }
}

// spawn() for an agent CLI, also when Windows found it as a `.cmd` shim.
export function terminateChild(child, { forceKillAfterMs = DEFAULT_FORCE_KILL_AFTER_MS, processGroup = false, platform = process.platform, spawnKiller = spawn } = {}) {
  if (!isChildAlive(child) || !Number.isSafeInteger(child.pid) || child.pid <= 0) return
  if (platform === 'win32') {
    killWindowsTree(child, spawnKiller)
    return
  }
  signalChild(child, 'SIGTERM', { processGroup, platform, spawnKiller })
  const groupMode = processGroup === true
  // Outside process-group mode the child itself is the whole target, so any of
  // exit/close/error settles it: the escalation disarms even when the fake or
  // the event ordering still answers isChildAlive. In process-group mode the
  // escalation target is the group, not the leader: a leader that exits first
  // must not disarm the SIGKILL while descendants still ignore the SIGTERM.
  const targetGone = () => !isChildAlive(child) && (!groupMode || !processGroupAlive(child.pid))
  if (targetGone()) return
  let timer
  const disarm = () => {
    clearTimeout(timer)
    child.off?.('exit', onEnd)
    child.off?.('close', onEnd)
    child.off?.('error', onEnd)
  }
  const onEnd = () => {
    // In group mode only a dead target disarms the escalation; the listeners
    // stay in place while the group still lives so a late descendant death
    // shortens the wait.
    if (!groupMode || targetGone()) disarm()
  }
  timer = setTimeout(() => {
    disarm()
    if (groupMode) {
      if (processGroupAlive(child.pid) || isChildAlive(child)) {
        signalChild(child, 'SIGKILL', { processGroup, platform, spawnKiller })
      }
    } else if (isChildAlive(child)) {
      signalChild(child, 'SIGKILL', { processGroup, platform, spawnKiller })
    }
  }, Math.max(0, forceKillAfterMs))
  timer.unref?.()
  if (typeof child.once === 'function') {
    child.on?.('exit', onEnd)
    child.on?.('close', onEnd)
    child.on?.('error', onEnd)
  }
}

export function spawnAgent(executable, args, options) {
  const launch = launchOf(executable, args)
  return spawn(launch.file, launch.args, { ...options, ...launch.options, env: agentEnv(executable, options?.env ?? process.env) })
}

// One `--version` call, bounded; the version line is for display only.
export async function probeVersion(executable, args, env, { timeoutMs = 10_000, forceKillAfterMs = PROBE_FORCE_KILL_AFTER_MS, maxOutputBytes = MAX_PROBE_OUTPUT_BYTES, signal } = {}) {
  try {
    const launch = launchOf(executable, args)
    const result = await runProbeCommand(launch.file, launch.args, {
      timeoutMs,
      forceKillAfterMs,
      maxOutputBytes,
      signal,
      env: withProbeEnv(env ?? cleanEnv()),
      spawnOptions: launch.options,
    })
    if (!result.ok || result.timedOut || result.aborted || result.overflowed) return { ok: false, version: undefined }
    // Strip ANSI escapes and skip leading warning/error lines (e.g. a keychain
    // warning printed before the actual version string).
    // eslint-disable-next-line no-control-regex
    const clean = text => String(text ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    const lines = `${clean(result.stdout)}\n${clean(result.stderr)}`
      .split(/\r?\n/u)
      .map(line => line.trim())
      .filter(Boolean)
    const text = lines.find(line => /\d+\.\d+/.test(line) && !/^(?:error|warn(?:ing)?):/iu.test(line))
      ?? lines.find(line => !/^(?:error|warn(?:ing)?):/iu.test(line))
      ?? lines[0]
    return { ok: result.ok, version: text }
  } catch {
    return { ok: false, version: undefined }
  }
}

function parseJsonSignIn(stdout) {
  const trimmed = String(stdout ?? '').trim()
  if (trimmed === '') return null
  const candidate = trimmed.startsWith('{') ? trimmed : trimmed.match(/\{[\s\S]*\}$/u)?.[0]
  if (!candidate) return null
  try {
    const parsed = JSON.parse(candidate)
    if (parsed === null || typeof parsed !== 'object') return null
    for (const key of ['loggedIn', 'logged_in', 'authenticated', 'signedIn', 'signed_in']) {
      if (typeof parsed[key] === 'boolean') return parsed[key]
    }
  } catch {}
  return null
}

function classifySignIn(error, stdout, stderr, check) {
  const fromJson = parseJsonSignIn(stdout)
  if (fromJson !== null) return fromJson
  const text = `${stdout ?? ''}${stderr ?? ''}`
  if (/not (?:logged|signed) in|not authenticated|unauthenticated|partially authenticated|no (?:active )?(?:account|credentials|token)|please (?:log ?in|sign ?in|authenticate)/iu.test(text)) {
    return false
  }
  if (/(?:logged|signed) in/iu.test(text) || /^authenticated(?:\s|$|[:.,])/imu.test(text)) {
    return true
  }
  if (check.nonEmpty === true && error === null && String(stdout ?? '').trim() !== '') return true
  return null
}

// Network-backed status commands (e.g. `devin auth status`, `cursor-agent status`)
// routinely take 2-4s under concurrent startup; 3s killed them before stdout flushed.
const SIGN_IN_TIMEOUT_MS = 6_000
const KEYCHAIN_TIMEOUT_MS = 2_000

function probeMacKeychainItem(service, account, spawnKeychain, timeoutMs, signal) {
  if (signal?.aborted) return Promise.resolve(null)
  return new Promise((resolve) => {
    try {
      const timeoutSignal = AbortSignal.timeout(timeoutMs)
      const combined = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal
      // Without -g or -w this looks up metadata only. A miss proves nothing:
      // the CLI may be using a fallback credential store.
      const child = spawnKeychain('/usr/bin/security', ['find-generic-password', '-s', service, '-a', account], {
        env: probeEnv(), stdio: 'ignore', signal: combined, killSignal: 'SIGKILL',
      })
      child.once('error', () => resolve(null))
      child.once('close', (code) => resolve(code === 0 ? true : null))
    } catch { resolve(null) }
  })
}

async function probeMacKeychain({ service, services, account }, spawnKeychain, timeoutMs = KEYCHAIN_TIMEOUT_MS, signal) {
  const cap = Math.min(timeoutMs, KEYCHAIN_TIMEOUT_MS)
  const list = services ?? (service === undefined ? [] : [service])
  if (list.length === 0) return null
  const results = await Promise.all(list.map(name => probeMacKeychainItem(name, account, spawnKeychain, cap, signal)))
  return results.every(result => result === true) ? true : null
}

function cmdkeyExecutable(env) {
  const root = envValue(env, 'SystemRoot', 'win32')
  return root !== '' && win32.isAbsolute(root) ? win32.join(root, 'System32', 'cmdkey.exe') : 'cmdkey.exe'
}

// `cmdkey /list` outputs only Target/Type/User metadata (never secrets). Each
// credential is an indented block whose first line carries the target after a
// localized label (e.g. `Target: LegacyGeneric:target=gemini:antigravity` or
// `目标: LegacyGeneric:target=gemini:antigravity`, even if the localized prefix
// came from a non-UTF-8 OEM codepage).
export function cmdkeyHasTarget(stdout, target) {
  const wanted = String(target ?? '').trim().toLowerCase()
  if (wanted === '') return false
  let prevIndented = false
  for (const rawLine of String(stdout ?? '').split(/\r?\n/u)) {
    const trimmed = rawLine.trim()
    if (trimmed === '') {
      prevIndented = false
      continue
    }
    const indented = /^[ \t]/u.test(rawLine)
    const isEntryFirstLine = indented && !prevIndented
    prevIndented = indented
    if (!isEntryFirstLine) continue
    const typed = /(?:^|[\s:：\ufffd])(?:[A-Za-z]+:)?target=(.+)$/u.exec(trimmed)
    let entryTarget
    if (typed !== null) {
      entryTarget = typed[1].trim().toLowerCase()
    } else {
      const sep = trimmed.search(/[:：]/u)
      if (sep === -1) continue
      entryTarget = trimmed.slice(sep + 1).trim().toLowerCase()
    }
    if (entryTarget === wanted) return true
  }
  return false
}

async function probeWinCred({ target, targets }, { env, spawnWinCred, timeoutMs, forceKillAfterMs, maxOutputBytes, signal, deadline }) {
  const list = targets ?? (target === undefined ? [] : [target])
  if (list.length === 0 || signal?.aborted) return null
  const primary = cmdkeyExecutable(env)
  const candidates = primary === 'cmdkey.exe' ? [primary] : [primary, 'cmdkey.exe']
  for (const file of candidates) {
    const remaining = Math.min(deadline - Date.now(), timeoutMs, KEYCHAIN_TIMEOUT_MS)
    if (remaining <= 0 || signal?.aborted) return null
    const result = await runProbeCommand(file, ['/list'], {
      timeoutMs: remaining,
      forceKillAfterMs,
      maxOutputBytes,
      signal,
      env: probeEnvWithOverride(env),
      spawnCommand: spawnWinCred,
    })
    if (result.error?.code === 'ENOENT' && file !== 'cmdkey.exe') continue
    if (!result.ok) return null
    return list.every(name => cmdkeyHasTarget(result.stdout, name)) ? true : null
  }
  return null
}

// The per-user data folder as CodeBuddy resolves it from the home directory
// (it ignores XDG_DATA_HOME and LOCALAPPDATA).
const APP_DATA = { darwin: ['Library', 'Application Support'], win32: ['AppData', 'Local'] }

const pathValue = (data, path) => path.reduce((current, key) => current?.[key], data)
const isNonEmptyString = value => typeof value === 'string' && value.trim() !== ''
function isNonEmptyValue(value) {
  if (typeof value === 'string') return value.trim() !== ''
  if (value !== null && typeof value === 'object') return Array.isArray(value) ? value.length > 0 : Object.keys(value).length > 0
  return Boolean(value)
}

// `{ provider: { type, access, refresh } }`: at least one entry must hold a real credential.
// `type` only says which kind of credential the entry would carry, so an entry that has just
// `type: "oauth"` and no token yet is not a session. Any other field counts, so a renamed
// credential field still reads as signed in rather than hiding the Sign in button.
const CREDENTIAL_METADATA = new Set(['type'])
function isCredentialMap(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return false
  return Object.values(data).some(entry => entry !== null && typeof entry === 'object' && !Array.isArray(entry)
    && Object.entries(entry).some(([key, value]) => !CREDENTIAL_METADATA.has(key) && isNonEmptyString(value)))
}

function readJsonFile(file) {
  try {
    const text = readFileSync(file, 'utf8')
    // A file written on Windows can start with a byte-order mark; `JSON.parse` rejects it, and the
    // catch below would then report a perfectly good credential file as unreadable.
    return JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text)
  } catch {
    return undefined
  }
}

function parseTomlStringValue(raw) {
  const quote = raw[0]
  if (quote !== '"' && quote !== "'") return undefined
  if (quote === "'") {
    const end = raw.indexOf("'", 1)
    if (end === -1) return undefined
    const tail = raw.slice(end + 1).trim()
    return tail === '' || tail.startsWith('#') ? raw.slice(1, end) : undefined
  }
  let out = ''
  for (let i = 1; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === '\\') {
      if (i + 1 >= raw.length) return undefined
      out += raw[++i]
      continue
    }
    if (ch === '"') {
      const tail = raw.slice(i + 1).trim()
      return tail === '' || tail.startsWith('#') ? out : undefined
    }
    out += ch
  }
  return undefined
}

// Checks top-level TOML string keys (stops at the first `[table]` header so
// keys nested inside sections cannot spoof top-level credentials).
function hasTomlTopLevelStrings(file, keys) {
  try {
    const found = new Set()
    for (const rawLine of readFileSync(file, 'utf8').split(/\r?\n/u)) {
      const trimmed = rawLine.trim()
      if (trimmed === '' || trimmed.startsWith('#')) continue
      if (trimmed.startsWith('[')) break
      const eq = rawLine.indexOf('=')
      if (eq === -1) continue
      const key = rawLine.slice(0, eq).trim()
      if (!keys.includes(key)) continue
      const value = parseTomlStringValue(rawLine.slice(eq + 1).trim())
      if (value !== undefined && value.trim() !== '') found.add(key)
    }
    return keys.every(key => found.has(key))
  } catch {
    return false
  }
}

function probeFile(file, { loggedOut, has = [], stringGroups = [], tomlStrings = [], objectValues = false } = {}) {
  if (!isFile(file) || (loggedOut !== undefined && isFile(`${file}${loggedOut}`))) return null
  if (has.length > 0 || stringGroups.length > 0 || objectValues) {
    const data = readJsonFile(file)
    if (data === undefined) return null
    // A map of provider -> credential object. A logout can leave the map and its provider keys
    // behind with nothing in them, so an entry counts only when it carries a string value.
    if (objectValues && !isCredentialMap(data)) return null
    if (has.length > 0 && !has.every(path => isNonEmptyValue(pathValue(data, path)))) return null
    if (stringGroups.length > 0 && !stringGroups.some(group => group.every(path => isNonEmptyString(pathValue(data, path))))) return null
  }
  if (tomlStrings.length > 0 && !hasTomlTopLevelStrings(file, tomlStrings)) return null
  return true
}

const isAbsoluteFor = (value, platform) => (platform === 'win32' ? win32.isAbsolute(value) : (posix.isAbsolute(value) || isAbsolute(value)))

function rawEnvValue(env, name, platform) {
  if (env === undefined || env === null || name === undefined) return ''
  const key = platform === 'win32' ? findEnvKey(env, name.toUpperCase()) : name
  return key === undefined ? '' : String(env[key] ?? '')
}

const envValue = (env, name, platform) => rawEnvValue(env, name, platform).trim()

const CODEX_CONFIG_MAX_BYTES = 256 * 1024
const CODEX_BUILTIN_PROVIDERS = new Set(['oss', 'ollama', 'lmstudio'])

function isTomlBareKeyChar(ch) {
  return typeof ch === 'string' && /[A-Za-z0-9_-]/u.test(ch)
}

function decodeTomlEscape(text, index) {
  const next = text[index + 1]
  switch (next) {
    case 'b': return { value: '\b', end: index + 2 }
    case 't': return { value: '\t', end: index + 2 }
    case 'n': return { value: '\n', end: index + 2 }
    case 'f': return { value: '\f', end: index + 2 }
    case 'r': return { value: '\r', end: index + 2 }
    case 'e': return { value: '\x1b', end: index + 2 }
    case '"': return { value: '"', end: index + 2 }
    case '\\': return { value: '\\', end: index + 2 }
    case 'x': {
      const hex = text.slice(index + 2, index + 4)
      if (hex.length !== 2 || !/^[0-9A-Fa-f]{2}$/u.test(hex)) return undefined
      return { value: String.fromCodePoint(Number.parseInt(hex, 16)), end: index + 4 }
    }
    case 'u':
    case 'U': {
      const length = next === 'u' ? 4 : 8
      const hex = text.slice(index + 2, index + 2 + length)
      if (hex.length !== length || !/^[0-9A-Fa-f]+$/u.test(hex)) return undefined
      const codePoint = Number.parseInt(hex, 16)
      if (codePoint > 0x10FFFF || (codePoint >= 0xD800 && codePoint <= 0xDFFF)) return undefined
      return { value: String.fromCodePoint(codePoint), end: index + 2 + length }
    }
    default: return undefined
  }
}

// Parses a TOML basic/literal string (single-line or triple-quoted) starting at start.
function parseTomlStringAt(text, start) {
  const len = text.length
  const quote = text[start]
  if (quote === '"' && text.startsWith('"""', start)) {
    let i = start + 3
    if (text[i] === '\r' && text[i + 1] === '\n') i += 2
    else if (text[i] === '\n') i += 1
    let out = ''
    while (i < len) {
      if (text[i] === '"') {
        let run = 0
        while (text[i + run] === '"') run += 1
        if (run >= 3) {
          if (run > 5) return undefined
          return { value: out + '"'.repeat(run - 3), end: i + run }
        }
        out += '"'.repeat(run)
        i += run
        continue
      }
      if (text[i] === '\\') {
        if (text[i + 1] === undefined) return undefined
        let look = i + 1
        while (look < len && (text[look] === ' ' || text[look] === '\t')) look += 1
        if (look < len && (text[look] === '\n' || (text[look] === '\r' && text[look + 1] === '\n'))) {
          i = text[look] === '\r' ? look + 2 : look + 1
          while (i < len) {
            const ch = text[i]
            if (ch === ' ' || ch === '\t' || ch === '\n') {
              i += 1
              continue
            }
            if (ch === '\r') {
              if (text[i + 1] !== '\n') return undefined
              i += 2
              continue
            }
            break
          }
          continue
        }
        const decoded = decodeTomlEscape(text, i)
        if (decoded === undefined) return undefined
        out += decoded.value
        i = decoded.end
        continue
      }
      if (text[i] === '\r') {
        if (text[i + 1] !== '\n') return undefined
        out += '\n'
        i += 2
        continue
      }
      out += text[i]
      i += 1
    }
    return undefined
  }
  if (quote === "'" && text.startsWith("'''", start)) {
    let i = start + 3
    if (text[i] === '\r' && text[i + 1] === '\n') i += 2
    else if (text[i] === '\n') i += 1
    let out = ''
    while (i < len) {
      if (text[i] === "'") {
        let run = 0
        while (text[i + run] === "'") run += 1
        if (run >= 3) {
          if (run > 5) return undefined
          return { value: out + "'".repeat(run - 3), end: i + run }
        }
        out += "'".repeat(run)
        i += run
        continue
      }
      if (text[i] === '\r') {
        if (text[i + 1] !== '\n') return undefined
        out += '\n'
        i += 2
        continue
      }
      out += text[i]
      i += 1
    }
    return undefined
  }
  if (quote === '"') {
    let i = start + 1
    let out = ''
    while (i < len) {
      const ch = text[i]
      if (ch === '\n' || ch === '\r') return undefined
      if (ch === '"') return { value: out, end: i + 1 }
      if (ch === '\\') {
        const decoded = decodeTomlEscape(text, i)
        if (decoded === undefined) return undefined
        out += decoded.value
        i = decoded.end
        continue
      }
      out += ch
      i += 1
    }
    return undefined
  }
  if (quote === "'") {
    const end = text.indexOf("'", start + 1)
    if (end === -1) return undefined
    const value = text.slice(start + 1, end)
    if (value.includes('\n') || value.includes('\r')) return undefined
    return { value, end: end + 1 }
  }
  return undefined
}

function parseTomlKeyPath(text, start) {
  const len = text.length
  let i = start
  const path = []
  while (true) {
    while (i < len && (text[i] === ' ' || text[i] === '\t')) i += 1
    if (i >= len) return undefined
    if (text[i] === '"' || text[i] === "'") {
      const parsed = parseTomlStringAt(text, i)
      if (parsed === undefined) return undefined
      path.push(parsed.value)
      i = parsed.end
    } else {
      let end = i
      while (end < len && isTomlBareKeyChar(text[end])) end += 1
      if (end === i) return undefined
      path.push(text.slice(i, end))
      i = end
    }
    while (i < len && (text[i] === ' ' || text[i] === '\t')) i += 1
    if (text[i] === '.') {
      i += 1
      continue
    }
    return { path, end: i }
  }
}

function skipTomlInlineTrivia(text, start) {
  const len = text.length
  let i = start
  while (i < len) {
    const ch = text[i]
    if (ch === ' ' || ch === '\t' || ch === '\n') {
      i += 1
      continue
    }
    if (ch === '\r') {
      if (text[i + 1] !== '\n') return undefined
      i += 2
      continue
    }
    if (ch === '#') {
      while (i < len && text[i] !== '\n' && text[i] !== '\r') i += 1
      continue
    }
    break
  }
  return i
}

const TOML_INLINE_NUMBER = /^(?:[+-]?(?:\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?|inf|nan)|0x[0-9A-Fa-f_]+|0o[0-7_]+|0b[01_]+)$/u

function parseTomlInlineScalarAt(text, start) {
  const len = text.length
  let i = start
  if (text[i] === '"' || text[i] === "'") {
    const parsed = parseTomlStringAt(text, i)
    if (parsed === undefined) return undefined
    return { value: parsed.value, end: parsed.end }
  }
  if (text[i] === '[') {
    let depth = 0
    while (i < len) {
      const ch = text[i]
      if (ch === '#') {
        while (i < len && text[i] !== '\n' && text[i] !== '\r') i += 1
        continue
      }
      if (ch === '"' || ch === "'") {
        const parsed = parseTomlStringAt(text, i)
        if (parsed === undefined) return undefined
        i = parsed.end
        continue
      }
      if (ch === '[') {
        depth += 1
        i += 1
        continue
      }
      if (ch === ']') {
        if (depth <= 0) return undefined
        depth -= 1
        i += 1
        if (depth === 0) return { value: undefined, end: i }
        continue
      }
      if (ch === '\r') {
        if (text[i + 1] !== '\n') return undefined
        i += 2
        continue
      }
      i += 1
    }
    return undefined
  }
  for (const word of ['true', 'false']) {
    if (text.startsWith(word, i) && !isTomlBareKeyChar(text[i + word.length])) {
      return { value: word === 'true', end: i + word.length }
    }
  }
  let end = i
  while (end < len) {
    const ch = text[end]
    if (ch === ',' || ch === '}' || ch === '#' || ch === '\n' || ch === '\r') break
    end += 1
  }
  const raw = text.slice(i, end).trimEnd()
  if (raw === '' || !TOML_INLINE_NUMBER.test(raw)) return undefined
  return { value: undefined, end: i + raw.length }
}

function parseTomlInlineTableAt(text, start) {
  const len = text.length
  let i = skipTomlInlineTrivia(text, start + 1)
  if (i === undefined || i >= len) return undefined
  const entries = []
  if (text[i] === '}') return { entries, end: i + 1 }
  while (true) {
    if (i >= len) return undefined
    const key = parseTomlKeyPath(text, i)
    if (key === undefined) return undefined
    i = skipTomlInlineTrivia(text, key.end)
    if (i === undefined || i >= len || text[i] !== '=') return undefined
    i = skipTomlInlineTrivia(text, i + 1)
    if (i === undefined || i >= len) return undefined
    if (text[i] === '{') {
      const nested = parseTomlInlineTableAt(text, i)
      if (nested === undefined) return undefined
      entries.push({ path: [...key.path] })
      for (const entry of nested.entries) entries.push({ path: [...key.path, ...entry.path], value: entry.value })
      i = nested.end
    } else {
      const parsed = parseTomlInlineScalarAt(text, i)
      if (parsed === undefined) return undefined
      entries.push({ path: [...key.path], value: parsed.value })
      i = parsed.end
    }
    i = skipTomlInlineTrivia(text, i)
    if (i === undefined || i >= len) return undefined
    if (text[i] === '}') return { entries, end: i + 1 }
    if (text[i] !== ',') return undefined
    i = skipTomlInlineTrivia(text, i + 1)
    if (i === undefined || i >= len) return undefined
    if (text[i] === '}') return { entries, end: i + 1 }
  }
}

function parseTomlValue(text, start) {
  const len = text.length
  let i = start
  while (i < len && (text[i] === ' ' || text[i] === '\t')) i += 1
  if (i >= len) return undefined
  if (text[i] === '{') {
    const inline = parseTomlInlineTableAt(text, i)
    if (inline === undefined) return undefined
    return { value: undefined, end: inline.end, inlineEntries: inline.entries }
  }
  if (text[i] === '"' || text[i] === "'") {
    const parsed = parseTomlStringAt(text, i)
    if (parsed === undefined) return undefined
    return { value: parsed.value, end: parsed.end }
  }
  for (const word of ['true', 'false']) {
    if (text.startsWith(word, i) && !isTomlBareKeyChar(text[i + word.length])) {
      return { value: word === 'true', end: i + word.length }
    }
  }
  let depth = 0
  let end = i
  while (end < len) {
    const ch = text[end]
    if (ch === '#') {
      while (end < len && text[end] !== '\n' && text[end] !== '\r') end += 1
      continue
    }
    if (ch === '"' || ch === "'") {
      const parsed = parseTomlStringAt(text, end)
      if (parsed === undefined) return undefined
      end = parsed.end
      continue
    }
    if (ch === '[' || ch === '{') {
      depth += 1
      end += 1
      continue
    }
    if (ch === ']' || ch === '}') {
      if (depth <= 0) return undefined
      depth -= 1
      end += 1
      continue
    }
    if ((ch === '\n' || ch === '\r') && depth === 0) break
    end += 1
  }
  if (depth !== 0) return undefined
  if (end === i && (i >= len || text[i] === '\n' || text[i] === '\r')) return undefined
  return { value: undefined, end }
}

function skipTomlLineTail(text, start) {
  const len = text.length
  let i = start
  while (i < len && (text[i] === ' ' || text[i] === '\t')) i += 1
  if (text[i] === '#') {
    while (i < len && text[i] !== '\n' && text[i] !== '\r') i += 1
  }
  if (i >= len) return i
  if (text[i] === '\r') {
    i += 1
    if (text[i] === '\n') i += 1
    return i
  }
  if (text[i] === '\n') return i + 1
  return undefined
}

// Minimal TOML reader for Codex config: tracks table headers (including quoted
// and dotted keys) and reads only the scalar values that decide the provider.
// Returns undefined on malformed input so the probe fails closed.
function parseTomlDocument(text) {
  const len = text.length
  let i = 0
  let currentTable = []
  const entries = []
  while (i < len) {
    while (i < len) {
      const ch = text[i]
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        i += 1
        continue
      }
      if (ch === '#') {
        while (i < len && text[i] !== '\n' && text[i] !== '\r') i += 1
        continue
      }
      break
    }
    if (i >= len) break
    if (text[i] === '[') {
      const arrayTable = text[i + 1] === '['
      i += arrayTable ? 2 : 1
      const key = parseTomlKeyPath(text, i)
      if (key === undefined) return undefined
      i = key.end
      while (i < len && (text[i] === ' ' || text[i] === '\t')) i += 1
      if (arrayTable) {
        if (text[i] !== ']' || text[i + 1] !== ']') return undefined
        i += 2
      } else {
        if (text[i] !== ']') return undefined
        i += 1
      }
      const next = skipTomlLineTail(text, i)
      if (next === undefined) return undefined
      i = next
      currentTable = key.path
      entries.push({ table: key.path })
      continue
    }
    const key = parseTomlKeyPath(text, i)
    if (key === undefined) return undefined
    i = key.end
    while (i < len && (text[i] === ' ' || text[i] === '\t')) i += 1
    if (text[i] !== '=') return undefined
    i += 1
    const parsed = parseTomlValue(text, i)
    if (parsed === undefined) return undefined
    const next = skipTomlLineTail(text, parsed.end)
    if (next === undefined) return undefined
    i = next
    const basePath = [...currentTable, ...key.path]
    if (parsed.inlineEntries !== undefined) {
      entries.push({ path: basePath })
      for (const entry of parsed.inlineEntries) {
        entries.push({ path: [...basePath, ...entry.path], value: entry.value })
      }
    } else {
      entries.push({ path: basePath, value: parsed.value })
    }
  }
  return entries
}

function codexConfigSkipsOpenAiAuth(home, platform, fileEnv, isolated) {
  const codexHome = envValue(fileEnv, 'CODEX_HOME', platform)
  let dir
  if (codexHome !== '') {
    if (!isAbsoluteFor(codexHome, platform)) return false
    dir = codexHome
  } else {
    if (isolated === true || typeof home !== 'string' || home === '') return false
    dir = join(home, '.codex')
  }
  const file = join(dir, 'config.toml')
  let stat
  try {
    stat = statSync(file)
  } catch {
    return false
  }
  if (!stat.isFile() || stat.size > CODEX_CONFIG_MAX_BYTES) return false
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return false
  }
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1)
  const entries = parseTomlDocument(text)
  if (entries === undefined) return false

  let topProvider
  let selectedProfile
  const profileProviders = new Map()
  const providerRequiresAuth = new Map()
  const providerTables = new Set()
  for (const entry of entries) {
    if (entry.table !== undefined) {
      if (entry.table[0] === 'model_providers' && entry.table.length >= 2) providerTables.add(entry.table[1])
      continue
    }
    const path = entry.path
    if (path[0] === 'model_providers' && path.length >= 2) providerTables.add(path[1])
    if (path.length === 1 && path[0] === 'model_provider' && typeof entry.value === 'string') {
      topProvider = entry.value
    } else if (path.length === 1 && path[0] === 'profile' && typeof entry.value === 'string') {
      selectedProfile = entry.value
    } else if (path.length === 3 && path[0] === 'profiles' && path[2] === 'model_provider' && typeof entry.value === 'string') {
      profileProviders.set(path[1], entry.value)
    } else if (path.length === 3 && path[0] === 'model_providers' && path[2] === 'requires_openai_auth' && typeof entry.value === 'boolean') {
      providerRequiresAuth.set(path[1], entry.value)
    }
  }

  let provider = ''
  if (typeof selectedProfile === 'string' && selectedProfile.trim() !== '') {
    const profileProvider = profileProviders.get(selectedProfile)
    if (typeof profileProvider === 'string' && profileProvider.trim() !== '') provider = profileProvider
  }
  if (provider === '' && typeof topProvider === 'string' && topProvider.trim() !== '') provider = topProvider
  if (provider === '') provider = 'openai'
  const requiresOpenAiAuth = providerRequiresAuth.get(provider)
  if (provider === 'openai') return requiresOpenAiAuth === false
  if (requiresOpenAiAuth === true) return false
  if (CODEX_BUILTIN_PROVIDERS.has(provider)) return true
  return providerTables.has(provider)
}

function probeGrokAuth(home, platform, env, isolated) {
  // Inside an isolated profile GROK_HOME alone decides where auth.json lives:
  // GROK_AUTH_PATH is a single-file escape hatch, and honoring it here would
  // let two profiles share (or probe) one auth store.
  let file = isolated === true ? '' : rawEnvValue(env, 'GROK_AUTH_PATH', platform)
  if (!file) {
    const root = rawEnvValue(env, 'GROK_HOME', platform) || (isolated ? '' : join(home, '.grok'))
    if (!root) return null
    file = join(root, 'auth.json')
  }
  // Relative overrides depend on the CLI's working directory, which the inventory does not know.
  if (!isAbsoluteFor(file, platform) || !isFile(file)) return null
  const store = readJsonFile(file)
  if (!store || typeof store !== 'object' || Array.isArray(store)) return null
  // Grok stores browser logins by scope. Logout can leave an empty map on disk.
  const signedIn = Object.values(store).some(session => {
    if (session?.auth_mode !== 'oidc' || !isNonEmptyString(session.key)) return false
    if ([session.refresh_token, session.oidc_issuer, session.oidc_client_id].every(isNonEmptyString)) return true
    // Grok falls back to a 30-day lifetime when the issuer did not supply an expiry.
    const expiresAt = session.expires_at == null
      ? Date.parse(session.create_time) + 30 * 24 * 60 * 60 * 1000
      : Date.parse(session.expires_at)
    return expiresAt > Date.now()
  })
  return signedIn ? true : null
}

// `kimi-cli` is one route over two installs. Kimi Code 2.x reads `KIMI_CODE_HOME`, then
// `~/.kimi-code`, and finally the Kimi CLI 1.x share dir (`KIMI_SHARE_DIR` or `~/.kimi`).
// An explicit `KIMI_CODE_HOME` is the whole answer: falling back from it would borrow a
// login from an install the user pointed away from.
function probeKimiAuth(home, platform, env, isolated) {
  const file = ['credentials', 'kimi-code.json']
  const candidates = []
  const codeHome = rawEnvValue(env, 'KIMI_CODE_HOME', platform).trim()
  if (codeHome !== '') {
    if (!isAbsoluteFor(codeHome, platform)) return null
    candidates.push(join(codeHome, ...file))
  } else if (!isolated) {
    const codeDir = join(home, '.kimi-code')
    candidates.push(join(codeDir, ...file))
    // Kimi Code 2.x reads the 1.x share dir only while migrating, and OAuth credentials are not
    // migrated. So a 1.x file beside a 2.x home is a leftover: trusting it would report a login
    // that the 2.x install no longer has.
    if (!existsSync(codeDir)) {
      const shareDir = rawEnvValue(env, 'KIMI_SHARE_DIR', platform).trim()
      // A relative share dir is unknown, exactly as a relative KIMI_CODE_HOME is: guessing the
      // default home there would report a login from a directory the CLI never reads.
      if (shareDir !== '' && !isAbsoluteFor(shareDir, platform)) return null
      candidates.push(shareDir !== '' ? join(shareDir, ...file) : join(home, '.kimi', ...file))
    }
  }
  // A credential file is a session only while it still carries a token.
  const tokens = { stringGroups: [[['refresh_token']], [['access_token']]] }
  return candidates.some(candidate => probeFile(candidate, tokens) === true) ? true : null
}

// OpenCode 2.x keeps its login in `<data dir>/opencode.db`, table `credential`; `auth.json` is a
// v1 leftover that 2.x neither writes nor deletes. So a 2.x install answers from its database,
// and the leftover file is not consulted at all — a migrated user who signed out in 2.x would
// otherwise look signed in forever, with the Sign in button hidden.
const OPENCODE_AUTH_JSON = {
  default: { env: 'XDG_DATA_HOME', base: ['.local', 'share'], path: ['opencode', 'auth.json'] },
  objectValues: true,
}

// The directory the app keeps its data in, or `null` when an override is set but cannot be resolved
// (a relative path depends on the CLI's working directory, which the inventory does not know).
// OpenCode resolves its data directory through xdg-basedir on every platform — there is no
// macOS or Windows branch to mirror, and both read XDG_DATA_HOME like Linux does.
function openCodeDataDir(home, platform, env, isolated) {
  const override = rawEnvValue(env, 'XDG_DATA_HOME', platform).trim()
  if (override !== '' && !isAbsoluteFor(override, platform)) return null
  if (override !== '') return join(override, 'opencode')
  return isolated ? undefined : join(home, '.local', 'share', 'opencode')
}

// `opencode.db` plus any preview-channel `opencode-<channel>.db` in the data directory.
function openCodeDatabases(dir) {
  if (dir === undefined) return []
  try {
    return readdirSync(dir)
      .filter(name => /^opencode(-.+)?\.db$/u.test(name))
      .sort()
      .map(name => join(dir, name))
  } catch {
    return []
  }
}

// What the app's database says about a login, read only and without waiting: a probe that answers
// "unknown" is worth more than one that holds the CLI's lock.
//   a number  — the `credential` table exists and holds that many rows (0 means signed out)
//   'no-table' — a 1.x database: it stores sessions, and its login stayed in auth.json
//   undefined — cannot be read at all
function openCodeCredentials(file) {
  let db
  try {
    db = new DatabaseSync(file, { readOnly: true })
    db.exec('PRAGMA busy_timeout = 0')
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'credential'").get()
    if (table === undefined) return 'no-table'
    return Number(db.prepare('SELECT COUNT(*) AS n FROM credential').get()?.n ?? 0)
  } catch {
    return undefined
  } finally {
    try { db?.close() } catch {}
  }
}

// `OPENCODE_DB` may be absolute, `:memory:`, or relative to the data directory. A Windows drive
// with no separator (`C:custom.db`) is relative to that drive's working directory, which the
// inventory cannot know — the CLI resolves it somewhere else entirely. The check runs on every
// platform: on POSIX `C:custom.db` is an ordinary relative name, and reading it as unknown costs
// a status the user could have had, which is the safe direction.
const isDriveRelative = value => /^[A-Za-z]:(?![\\/])/u.test(value)

function openCodeDatabaseFiles(home, platform, env, isolated, override) {
  if (override !== '') {
    if (override === ':memory:') return null
    if (isAbsoluteFor(override, platform)) return [override]
    if (isDriveRelative(override)) return null
    // A plain relative name is joined onto the data directory, exactly as the CLI resolves it.
    const dir = openCodeDataDir(home, platform, env, isolated)
    return dir === undefined || dir === null ? null : [join(dir, override)]
  }
  const dir = openCodeDataDir(home, platform, env, isolated)
  // An unusable data directory is unknown, not a reason to read the v1 file instead.
  if (dir === null) return null
  return openCodeDatabases(dir)
}

function probeOpenCodeAuth(home, platform, env, isolated) {
  const override = rawEnvValue(env, 'OPENCODE_DB', platform).trim()
  const databases = openCodeDatabaseFiles(home, platform, env, isolated, override)
  if (databases === null) return null

  // Any credential counts: which `integration_id` means "signed in to a model" is not pinned
  // down, and filtering on a guess would report a signed-in user as signed out. `active` is no
  // use either — 2.x inserts without it, so it stays false/NULL even for a live login.
  let sawCredentialTable = false
  let sawLoginDatabase = false
  let sawUnreadableDatabase = false
  for (const file of databases) {
    const stored = openCodeCredentials(file)
    if (stored === 'no-table') {
      // A 1.x database: it holds sessions, and its login is still the v1 file.
      sawLoginDatabase = true
      continue
    }
    if (stored === undefined) {
      sawUnreadableDatabase = true
      continue
    }
    sawCredentialTable = true
    if (stored > 0) return true
  }
  // A database that knows about credentials speaks for the install, even when it holds none: that
  // is what a 2.x logout leaves behind, and the v1 file must not undo it.
  if (sawCredentialTable) return null
  // A database we could not read might be the 2.x one, so the v1 file cannot answer for the install.
  if (sawUnreadableDatabase) return null
  // Only 1.x databases (or none at all): the login is the v1 file.
  if (databases.length > 0 && !sawLoginDatabase) return null
  const file = resolvePlatformFile(OPENCODE_AUTH_JSON, home, platform, env, { isolated })
  return file === undefined ? null : probeFile(file, OPENCODE_AUTH_JSON)
}

function resolvePlatformFile(spec, home, platform, env, { isolated = false } = {}) {
  const entry = spec[platform] ?? spec.default
  if (entry === undefined) return undefined
  const envRoot = envValue(env, entry.env, platform)
  if (envRoot !== '' && isAbsoluteFor(envRoot, platform)) return join(envRoot, ...entry.path)
  // An isolated profile must not silently fall back to the default global home directory.
  if (isolated) return undefined
  return join(home, ...(entry.base ?? []), ...entry.path)
}

function resolveSimpleFile(check, home, platform, env, { isolated = false } = {}) {
  if (check.envDir !== undefined) {
    const envRoot = envValue(env, check.envDir, platform)
    if (envRoot !== '' && isAbsoluteFor(envRoot, platform)) {
      return join(envRoot, ...check.file.slice(1))
    }
  }
  if (isolated) return undefined
  return join(home, ...check.file)
}

const ANTIGRAVITY_PROFILE_TOKENS = {
  stringGroups: [[['refresh_token']], [['token', 'refresh_token']], [['access_token']], [['token', 'access_token']]],
}

function probeAntigravityProfileAuth(profileDir) {
  if (typeof profileDir !== 'string' || profileDir.trim() === '') return false
  const appDir = join(profileDir, 'antigravity-acp')
  for (const name of ['antigravity-oauth-token', 'acp_token.json']) {
    if (probeFile(join(appDir, name), ANTIGRAVITY_PROFILE_TOKENS) === true) return true
  }
  return false
}

function hasIsolatedProfileEnv(env, extraEnv, isolated) {
  if (isolated === true) return true
  const checkKeys = (obj, keys) => obj !== undefined && obj !== null
    && Object.keys(obj).some(key => keys.includes(key.toUpperCase()) && String(obj[key] ?? '').trim() !== '')
  if (checkKeys(extraEnv, ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'CURSOR_CONFIG_DIR', 'CURSOR_DATA_DIR', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE'])) return true
  if (env !== process.env && checkKeys(env, ['CLAUDE_CONFIG_DIR', 'CODEX_HOME'])) return true
  return false
}

function mergeExtraEnv(base, extra) {
  if (extra === undefined || extra === null) return base
  const merged = base !== undefined && base !== null ? { ...base } : {}
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) setCaseInsensitiveEnv(merged, key, value)
  }
  return merged
}

function probeOne(executable, check, { home, platform, env, extraEnv, isolated, spawnKeychain, spawnWinCred, timeoutMs, forceKillAfterMs, maxOutputBytes, signal, deadline }) {
  if (signal?.aborted) return Promise.resolve(null)
  const isIsolated = hasIsolatedProfileEnv(env, extraEnv, isolated)
  // Isolated profiles must read file-probe roots only from their own `extraEnv`,
  // never falling back to host process.env values like APPDATA or XDG_DATA_HOME.
  const fileEnv = isIsolated
    ? (isolated === true || (extraEnv !== undefined && extraEnv !== null) ? (extraEnv ?? {}) : env)
    : mergeExtraEnv(env, extraEnv)
  if (check.macKeychain !== undefined) {
    // macOS Keychain stores the global default account; never attribute it to an isolated profile.
    if (isIsolated) return Promise.resolve(null)
    return platform === 'darwin' ? probeMacKeychain(check.macKeychain, spawnKeychain, timeoutMs, signal) : Promise.resolve(null)
  }
  if (check.winCred !== undefined) {
    // Windows Credential Manager stores the global default account; never attribute it to an isolated profile.
    if (isIsolated) return Promise.resolve(null)
    return platform === 'win32'
      ? probeWinCred(check.winCred, { env, spawnWinCred, timeoutMs, forceKillAfterMs, maxOutputBytes, signal, deadline })
      : Promise.resolve(null)
  }
  if (check.grokAuth === true) return Promise.resolve(probeGrokAuth(home, platform, fileEnv, isIsolated))
  if (check.kimiAuth === true) return Promise.resolve(probeKimiAuth(home, platform, fileEnv, isIsolated))
  if (check.openCodeAuth === true) return Promise.resolve(probeOpenCodeAuth(home, platform, fileEnv, isIsolated))
  if (typeof check.antigravityProfileDir === 'string') return Promise.resolve(probeAntigravityProfileAuth(check.antigravityProfileDir))
  if (check.file !== undefined) {
    const file = resolveSimpleFile(check, home, platform, fileEnv, { isolated: isIsolated })
    return Promise.resolve(file === undefined ? null : probeFile(file, check))
  }
  if (check.appDataFile !== undefined) {
    if (isIsolated) return Promise.resolve(null)
    return Promise.resolve(probeFile(join(home, ...(APP_DATA[platform] ?? ['.local', 'share']), ...check.appDataFile.path), check.appDataFile))
  }
  if (check.platformFile !== undefined) {
    const file = resolvePlatformFile(check.platformFile, home, platform, fileEnv, { isolated: isIsolated })
    return Promise.resolve(file === undefined ? null : probeFile(file, check.platformFile))
  }
  if (check.args === undefined) return Promise.resolve(null)
  const remaining = deadline - Date.now()
  if (remaining <= 0) return Promise.resolve(null)
  try {
    const launch = launchOf(executable, check.args)
    return runProbeCommand(launch.file, launch.args, {
      timeoutMs: remaining,
      forceKillAfterMs,
      maxOutputBytes,
      signal,
      env: probeEnvWithOverride(env, extraEnv),
      spawnOptions: launch.options,
    }).then((result) => {
      if (result.timedOut || result.aborted || result.overflowed) return null
      const classified = classifySignIn(result.ok ? null : result.error, result.stdout, result.stderr, check)
      if (classified === false && check.codexCustomProvider === true
        && codexConfigSkipsOpenAiAuth(home, platform, fileEnv, isIsolated)) return null
      return classified
    })
  } catch {
    return Promise.resolve(null)
  }
}

// true, false, or null when the check cannot tell. Only a CLI's status command
// can say false; a missing credential in one store proves nothing.
export async function probeSignIn(executable, check, { home = homedir(), platform = process.platform, env = process.env, extraEnv, isolated = false, spawnKeychain = spawn, spawnWinCred = spawn, timeoutMs = SIGN_IN_TIMEOUT_MS, forceKillAfterMs = PROBE_FORCE_KILL_AFTER_MS, maxOutputBytes = MAX_PROBE_OUTPUT_BYTES, signal } = {}) {
  const deadline = Date.now() + timeoutMs
  for (let current = check; current !== undefined; current = current.fallback) {
    if (signal?.aborted) return null
    const result = await probeOne(executable, current, { home, platform, env, extraEnv, isolated, spawnKeychain, spawnWinCred, timeoutMs, forceKillAfterMs, maxOutputBytes, signal, deadline })
    if (signal?.aborted) return null
    if (result !== null) return result
  }
  return null
}
