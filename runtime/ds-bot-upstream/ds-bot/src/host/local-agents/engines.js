// The engines a local agent can run on. Each entry names its route, its display
// name, how it starts, and which driver speaks its protocol: 'acp' (Agent
// Client Protocol over stdio), 'codex' (the Codex app-server JSON-RPC), or
// 'claude' (Claude Code's stream-json).
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, posix, resolve, win32 } from 'node:path'
import { bareToolName, metaToolName, metaToolTextName } from '../../shared/meta-tools.js'
import { probeAntigravityQuota, probeClaudeQuota, probeCodexQuota, probeGrokQuota } from './quota.js'
import { isInjectedGitConfigEnvKey } from '../git-config-env.js'
import { isBundledExecutable } from './discover.js'

export const KINDS = ['acp', 'codex', 'claude']
export const PROFILE_SEPARATOR = '@'
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const BLOCKED_PROFILE_ENV = new Set([
  'PATH', 'NODE_OPTIONS', 'LD_PRELOAD', 'LD_LIBRARY_PATH',
  'ACP_BACKEND', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'XAI_API_KEY', 'ELECTRON_RUN_AS_NODE',
  // GROK_AUTH_PATH points Grok at one file anywhere on disk; inside an isolated
  // profile it would let two profiles share one auth store. GROK_HOME alone
  // decides where a profile's auth.json lives.
  'GROK_AUTH_PATH',
])
const BLOCKED_PROFILE_ENV_PREFIX = ['DS_BOT_', 'DSH_', 'ANTIGRAVITY_', 'AGY_', 'DEEPSEEK_', 'DYLD_']

// `args` run verbatim (no shell). `env` merges over the sanitized environment.
// `signedIn` checks a CLI status command, a credential file (in the home
// directory or the per-user app data folder), or a Keychain item (see probeSignIn).
// Local-agent routes live under their own prefix. Before it they shared the
// provider namespace, so a CLI named like a provider DSH or another plugin
// ships (`opencode`) took that provider's name and the LLM service failed to
// load with a duplicate adapter.
export const ROUTE_PREFIX = 'local-'

const QODER_CN_COMMANDS = ['qoderclicn', 'qodercn', 'qoder-cn']
const QODER_CN_SIGN_IN = { file: ['.qoder-cn', '.auth', 'user'] }

const CLIS = {
  'devin-cli': {
    name: 'Devin CLI', kind: 'acp', command: 'devin', args: ['acp'], version: ['--version'], signIn: 'devin auth login',
    profileEnv: { win32: 'APPDATA', default: 'XDG_DATA_HOME' },
    defaultConfigDir: { win32: ['AppData', 'Roaming', 'devin'], default: ['.local', 'share', 'devin'] },
    // A warm Devin runtime keeps the original MCP bridge even after session/load.
    sessionPerProcess: true,
    // `devin auth status` fetches remote team settings and can time out offline;
    // `devin auth logout` deletes credentials.toml, which requires top-level `windsurf_api_key`.
    signedIn: {
      args: ['auth', 'status'],
      fallback: {
        platformFile: {
          win32: { env: 'APPDATA', base: ['AppData', 'Roaming'], path: ['devin', 'credentials.toml'] },
          default: { env: 'XDG_DATA_HOME', base: ['.local', 'share'], path: ['devin', 'credentials.toml'] },
          tomlStrings: ['windsurf_api_key'],
        },
      },
    },
  },
  'claude-code': { name: 'Claude Code', kind: 'claude', command: 'claude', args: [], version: ['--version'], signIn: 'claude', profileEnv: 'CLAUDE_CONFIG_DIR', defaultConfigDir: ['.claude'], quota: { probe: probeClaudeQuota }, signedIn: { args: ['auth', 'status'], fallback: { file: ['.claude', '.credentials.json'], envDir: 'CLAUDE_CONFIG_DIR' } } },
  'codex-cli': { name: 'Codex CLI', kind: 'codex', command: 'codex', args: ['app-server', '--listen', 'stdio://'], version: ['--version'], signIn: 'codex login', profileEnv: 'CODEX_HOME', defaultConfigDir: ['.codex'], quota: { probe: probeCodexQuota }, signedIn: { args: ['login', 'status'], codexCustomProvider: true } },
  'cursor-cli': {
    name: 'Cursor CLI', kind: 'acp', command: 'cursor-agent', args: ['acp'], version: ['--version'], signIn: 'cursor-agent login',
    // Verified against cursor-agent 2026.11.11's getAuthFilePath(): with
    // AGENT_CLI_CREDENTIAL_STORE=file, Windows reads %APPDATA%\Cursor\auth.json and
    // Linux reads $XDG_CONFIG_HOME/cursor/auth.json, whereas macOS hardcodes
    // ~/.cursor/auth.json and ignores CURSOR_CONFIG_DIR/XDG_CONFIG_HOME.
    // Named accounts therefore stay disabled on darwin rather than corrupting global auth.
    profileEnv: { win32: 'APPDATA', linux: 'XDG_CONFIG_HOME' },
    defaultConfigDir: { darwin: ['.cursor'], win32: ['AppData', 'Roaming', 'Cursor'], default: ['.config', 'cursor'] },
    // `cursor-agent status` validates over the network and requires either both OAuth
    // tokens (access + refresh) or an API key; fall back to macOS Keychain metadata
    // or auth.json with the same contract if the status call is inconclusive.
    signedIn: {
      args: ['status'],
      fallback: {
        macKeychain: { services: ['cursor-access-token', 'cursor-refresh-token'], account: 'cursor-user' },
        fallback: {
          macKeychain: { service: 'cursor-api-key', account: 'cursor-user' },
          fallback: {
            platformFile: {
              darwin: { path: ['.cursor', 'auth.json'] },
              win32: { env: 'APPDATA', base: ['AppData', 'Roaming'], path: ['Cursor', 'auth.json'] },
              default: { env: 'XDG_CONFIG_HOME', base: ['.config'], path: ['cursor', 'auth.json'] },
              stringGroups: [[['accessToken'], ['refreshToken']], [['apiKey']]],
            },
          },
        },
      },
    },
  },
  'copilot-cli': { name: 'GitHub Copilot', kind: 'acp', command: 'copilot', args: ['--acp'], version: ['--version'], signIn: 'copilot' },
  'gemini-cli': { name: 'Gemini CLI', kind: 'acp', command: 'gemini', args: ['--acp'], version: ['--version'], signIn: 'gemini', signedIn: { file: ['.gemini', 'oauth_creds.json'] } },
  'antigravity': {
    name: 'Antigravity', kind: 'acp', command: 'agy', args: ['acp'], version: ['--version'], signIn: 'agy acp --login',
    profileIsolation: true,
    defaultConfigDir: ['.gemini'],
    // agy retries a silent model stream after its own ten-minute timeout without
    // an ACP update first. A running prompt with no active tool gets this much
    // past the idle deadline so the backoff and the retried reply can still land.
    turnIdleGraceMs: 2 * 60_000,
    quota: { minVersion: '1.5.20', probe: probeAntigravityQuota },
    // Antigravity stores OAuth credentials via go-keyring: macOS Keychain
    // (`gemini` / `antigravity`) on macOS and Windows Credential Manager
    // (`gemini:antigravity`) on Windows. When the OS keyring is unavailable or
    // locked, it falls back to file-backed token storage.
    signedIn: {
      macKeychain: { service: 'gemini', account: 'antigravity' },
      fallback: {
        winCred: { target: 'gemini:antigravity' },
        fallback: {
          platformFile: {
            default: { path: ['.gemini', 'antigravity-cli', 'antigravity-oauth-token'] },
            stringGroups: [[['refresh_token']], [['token', 'refresh_token']]],
          },
          fallback: {
            platformFile: {
              default: { path: ['.gemini', 'antigravity-acp', 'acp_token.json'] },
              stringGroups: [[['refresh_token']], [['token', 'refresh_token']]],
            },
          },
        },
      },
    },
    // `agy models` lists the same concrete model ids the ACP session advertises in
    // models.availableModels. The ACP reply can be a partial snapshot while the CLI
    // is still fetching its catalog (#2145), so the probe merges both sources.
    modelsArgs: ['models'],
    // Dynamic ACP MCP servers in agy hit a 16 KiB eager schema ceiling and hard-
    // disable tools past the cap (#2212). Keeping tools/list under 13.5 KiB leaves
    // headroom for Go JSON escaping while exposing deferred tools progressively.
    mcpSchemaBudget: 13_500,
    cwdPerProcess: true,
    // A shared agy process can route a session's team tool through another bridge.
    sessionPerProcess: true,
    modes: {
      'read-only': ['default'],
      'workspace-write': ['accept-edits'],
      'danger-full-access': ['auto'],
    },
  },
  // `opencode auth logout` leaves an empty object in auth.json, so the file alone is not proof of a session.
  // 2.x keeps its login in its own SQLite database; `auth.json` is a v1 leftover it neither
  // writes nor deletes, so the probe reads the database first and only falls back to the file
  // when no 2.x database exists. See probeOpenCodeAuth.
  'opencode': {
    name: 'OpenCode', kind: 'acp', command: 'opencode', args: ['acp'], version: ['--version'], signIn: 'opencode auth login', modelScopedThoughtLevels: true,
    signedIn: { openCodeAuth: true },
  },
  'cline': { name: 'Cline', kind: 'acp', command: 'cline', args: ['--acp'], version: ['--version'], signIn: 'cline auth', env: { CLINE_SESSION_BACKEND_MODE: 'local' } },
  'kilo': { name: 'Kilo CLI', kind: 'acp', command: 'kilo', commands: ['kilo', 'kilocode'], args: ['acp'], version: ['--version'], signIn: 'kilo auth' },
  'goose': { name: 'Goose', kind: 'acp', command: 'goose', args: ['acp'], version: ['--version'], signIn: 'goose configure' },
  // GROK_HOME isolates an account's whole Grok home (auth.json, sessions, leader
  // state); GROK_AUTH_PATH is a single-file escape hatch, so profiles must not
  // override it (BLOCKED_PROFILE_ENV) and isolated probes ignore it.
  // Grok delegates sessions to a shared external leader daemon (~/.grok/leader.sock
  // or a per-profile leader.sock) that is not isolated per Bot session, so shell
  // secret env injection is disabled.
  'grok-cli': { name: 'Grok CLI', kind: 'acp', command: 'grok', args: ['agent', 'stdio'], version: ['--version'], signIn: 'grok', profileEnv: 'GROK_HOME', defaultConfigDir: ['.grok'], supportsSecretEnv: false, quota: { probe: probeGrokQuota }, signedIn: { grokAuth: true } },
  // One route over two installs: Kimi Code 2.x reads KIMI_CODE_HOME then ~/.kimi-code, and
  // Kimi CLI 1.x keeps its login in KIMI_SHARE_DIR (~/.kimi). See probeKimiAuth.
  'kimi-cli': {
    name: 'Kimi CLI', kind: 'acp', command: 'kimi', args: ['acp'], version: ['--version'], signIn: 'kimi login',
    // A warm Kimi process keeps the old MCP endpoint on session/load (#3119).
    sessionPerProcess: true,
    signedIn: { kimiAuth: true },
  },
  'qwen-code': { name: 'Qwen Code', kind: 'acp', command: 'qwen', args: ['--acp'], version: ['--version'], signIn: 'qwen', signedIn: { file: ['.qwen', 'oauth_creds.json'] } },
  'codebuddy': {
    name: 'CodeBuddy Code', kind: 'acp', command: 'codebuddy', commands: ['codebuddy', 'codebuddy-code'], args: ['--acp'], version: ['--version'], signIn: 'codebuddy',
    // CodeBuddy has no status command. Its OAuth session file stays in place
    // until logout renames it and leaves a `.logged-out` marker beside it; it
    // only accepts a file with a token and an account (the values may be encrypted).
    signedIn: { appDataFile: { path: ['CodeBuddyExtension', 'Data', 'Public', 'auth', 'Tencent-Cloud.coding-copilot.info'], loggedOut: '.logged-out', has: [['auth', 'accessToken'], ['account']] } },
  },
  'qoder': {
    name: 'Qoder CLI', kind: 'acp', command: 'qodercli', commands: ['qodercli', 'qoder', ...QODER_CN_COMMANDS], args: ['--acp'], version: ['--version'], signIn: 'qodercli',
    signInBy: Object.fromEntries(QODER_CN_COMMANDS.map(command => [command, 'qoderclicn'])),
    signedInBy: Object.fromEntries(QODER_CN_COMMANDS.map(command => [command, QODER_CN_SIGN_IN])),
    // The international install keeps its login in ~/.qoder/.auth/user. The CN
    // commands above keep strictly preferring their own ~/.qoder-cn store through
    // signedInBy, so neither edition ever reads the other's credential.
    signedIn: { file: ['.qoder', '.auth', 'user'] },
  },
  'minimax-code': { name: 'MiniMax Code', kind: 'acp', command: 'mcode', args: ['acp'], version: ['--version'], signIn: 'mcode' },
  'glm-cli': { name: 'GLM Agent', kind: 'acp', command: 'glm-acp-agent', args: [], version: ['--version'], signIn: 'glm-acp-agent --setup' },
  'kiro-cli': { name: 'Kiro CLI', kind: 'acp', command: 'kiro-cli', args: ['acp'], version: ['--version'], signIn: 'kiro-cli login' },
  // Factory Droid runs via `acp-daemon`, which delegates execution to an external
  // daemon not isolated per Bot session; fail closed on shell secret env injection.
  'factory-droid': { name: 'Factory Droid', kind: 'acp', command: 'droid', args: ['exec', '--output-format', 'acp-daemon'], version: ['--version'], signIn: 'droid', supportsSecretEnv: false },
  'auggie': { name: 'Auggie CLI', kind: 'acp', command: 'auggie', args: ['--acp'], version: ['--version'], signIn: 'auggie login' },
  'mistral-vibe': { name: 'Mistral Vibe', kind: 'acp', command: 'vibe-acp', args: [], version: ['--version'], signIn: 'vibe' },
  'junie': { name: 'Junie', kind: 'acp', command: 'junie', args: ['--acp=true'], version: ['--version'], signIn: 'junie' },
  'iflow': { name: 'iFlow CLI', kind: 'acp', command: 'iflow', args: ['--experimental-acp'], version: ['--version'], signIn: 'iflow' },
}

// route -> engine, e.g. 'local-codex-cli'. `id` is the CLI's name without the prefix.
export const ENGINES = Object.fromEntries(Object.entries(CLIS).map(([id, spec]) => [`${ROUTE_PREFIX}${id}`, { ...spec, id }]))

// Whether an engine can isolate per-session DS Bot Secrets ($DSH_SECRET_*) in a
// dedicated child process environment without leaking them to sibling sessions.
// An engine spec may opt out with `supportsSecretEnv: false` when its shell runs
// inside an externally shared daemon process.
export function supportsSecretEnv(spec) {
  if (spec === undefined || spec === null) return false
  if (spec.supportsSecretEnv === false) return false
  return spec.kind === 'codex' || spec.kind === 'claude' || spec.kind === 'acp'
}

// Lookup keys (`signedInBy`, `signInBy`) are lowercase command names. Only a
// real Windows host resolves executables case-insensitively, so the command key
// is case-folded strictly when `platform === 'win32'` — never guessed from the
// file extension. A POSIX file legitimately named `QODERCLICN.CMD` is not the CN
// command, while on Windows the same shim spelling must hit the CN entries
// instead of falling back to the international probe. The extension is still
// stripped the same way on every platform so a `.cmd`/`.exe` shim resolves to
// its command name.
const executableCommand = (path, platform = process.platform) => {
  if (typeof path !== 'string') return undefined
  const base = (platform === 'win32' ? win32 : posix).basename(path)
  const name = base.replace(/\.(cmd|exe|bat|com)$/i, '')
  return platform === 'win32' ? name.toLowerCase() : name
}

function hasControlChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1F || code === 0x7F) return true
  }
  return false
}

function quotePosixSingle(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

// PowerShell treats ASCII ' and Unicode single-quote variants as string delimiters
// inside single-quoted literals; doubling each escapes it safely.
function quotePowerShellSingle(value) {
  return `'${String(value).replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`
}

// An engine found under another product's command (Qoder CN) signs in through that command.
// Isolated profile specs include their config directory environment variable so the user
// signs into that profile instead of the default global account.
export function signInFor(spec, path, { platform = process.platform } = {}) {
  let base = spec?.signInBy?.[executableCommand(path, platform)] ?? spec?.signIn
  if (!base || (typeof path === 'string' && hasControlChars(path))) return undefined
  if (platform === 'win32' && isBundledExecutable(spec.command, path)) {
    base = `& ${quotePowerShellSingle(path)}${base.slice(spec.command.length)}`
  }
  if (spec?.profile === true) {
    // Profiles whose isolation requires multiple env vars or CLI flags (Grok leader
    // socket, Devin in-process XDG, Cursor file credential store, Antigravity
    // --gemini-dir) cannot be safely expressed in a single shell line without risking
    // global credentials; the guided flow is the only safe path.
    if (!spec.profileEnvKey || !spec.profileDir) return undefined
    if (spec.id === 'grok-cli' || spec.id === 'devin-cli' || spec.id === 'cursor-cli' || spec.id === 'antigravity') return undefined
    const key = String(spec.profileEnvKey)
    if (!ENV_KEY_RE.test(key) || hasControlChars(String(spec.profileDir))) return undefined
    return platform === 'win32'
      ? `$__p=$env:${key}; $env:${key}=${quotePowerShellSingle(spec.profileDir)}; try { ${base} } finally { if ($null -eq $__p) { Remove-Item Env:${key} -ErrorAction SilentlyContinue } else { $env:${key}=$__p } }`
      : `${key}=${quotePosixSingle(spec.profileDir)} ${base}`
  }
  return base
}

export const signedInFor = (spec, path, { platform = process.platform } = {}) => spec?.signedInBy?.[executableCommand(path, platform)] ?? spec?.signedIn

export const CUSTOM_PREFIX = `${ROUTE_PREFIX}acp-`

export const isValidProfileId = id => typeof id === 'string' && PROFILE_ID_RE.test(id)

export function profileRoute(baseRoute, profileId) {
  if (ENGINES[baseRoute] === undefined) throw new Error(`Unknown built-in local agent: ${baseRoute}`)
  if (!isValidProfileId(profileId)) throw new Error('Profile ID must use lowercase letters, digits, hyphens, or underscores')
  return `${baseRoute}${PROFILE_SEPARATOR}${profileId}`
}

export function splitProfileRoute(route) {
  if (typeof route !== 'string') return null
  const at = route.indexOf(PROFILE_SEPARATOR)
  if (at <= 0 || route.indexOf(PROFILE_SEPARATOR, at + 1) !== -1) return null
  const baseRoute = route.slice(0, at)
  const profileId = route.slice(at + 1)
  if (ENGINES[baseRoute] === undefined || !isValidProfileId(profileId)) return null
  return { baseRoute, profileId }
}

export const isProfileRoute = route => splitProfileRoute(route) !== null

export function profileEnvKeyFor(baseRoute, platform = process.platform) {
  const spec = ENGINES[baseRoute]
  if (spec === undefined || spec.profileEnv === undefined || spec.profileEnv === null) return null
  if (typeof spec.profileEnv === 'string') return spec.profileEnv.trim() || null
  if (typeof spec.profileEnv === 'object') {
    const key = spec.profileEnv[platform] ?? spec.profileEnv.default
    return typeof key === 'string' && key.trim() !== '' ? key.trim() : null
  }
  return null
}

export function supportsProfiles(baseRoute, platform = process.platform) {
  return profileEnvKeyFor(baseRoute, platform) !== null || ENGINES[baseRoute]?.profileIsolation === true
}

function envLookup(env, name, platform) {
  if (env === undefined || env === null || !name) return ''
  if (platform !== 'win32') return String(env[name] ?? '').trim()
  const upper = name.toUpperCase()
  const key = Object.keys(env).find(candidate => candidate.toUpperCase() === upper)
  return key === undefined ? '' : String(env[key] ?? '').trim()
}

function expandHomeDir(raw, userHome, platform) {
  const pathImpl = platform === 'win32' ? win32 : posix
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return platform === process.platform ? join(userHome, raw.slice(2)) : pathImpl.join(userHome, raw.slice(2))
  }
  return raw
}

function isAbsoluteForPlatform(value, platform) {
  return platform === 'win32' ? win32.isAbsolute(value) : (platform === process.platform ? isAbsolute(value) : posix.isAbsolute(value))
}

function resolveForPlatform(value, platform) {
  if (platform === process.platform) return resolve(value)
  return platform === 'win32' ? win32.resolve(value) : posix.resolve(value)
}

export function canonicalizeProfileDir(dir, { platform = process.platform } = {}) {
  const pathImpl = platform === 'win32' ? win32 : posix
  let resolved = resolveForPlatform(dir, platform)
  if (platform === process.platform) {
    // Walk up to the deepest existing ancestor so symlinks (e.g. /tmp -> /private/tmp
    // or a symlinked config folder) compare identically even before the leaf exists.
    const tail = []
    let cursor = resolved
    while (true) {
      try {
        const real = realpathSync(cursor)
        resolved = tail.length > 0 ? join(real, ...tail.reverse()) : real
        break
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') break
        const parent = dirname(cursor)
        if (parent === cursor) break
        tail.push(basename(cursor))
        cursor = parent
      }
    }
  }
  const root = (platform === process.platform ? parse(resolved) : pathImpl.parse(resolved)).root
  while (resolved.length > root.length && (resolved.endsWith('/') || resolved.endsWith('\\'))) {
    resolved = resolved.slice(0, -1)
  }
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

function joinForPlatform(platform, ...parts) {
  if (platform === process.platform) return join(...parts)
  return (platform === 'win32' ? win32 : posix).join(...parts)
}

function defaultConfigDirParts(spec, platform) {
  const raw = spec?.defaultConfigDir
  if (Array.isArray(raw)) return raw
  if (raw !== undefined && raw !== null && typeof raw === 'object') {
    const picked = raw[platform] ?? raw.default
    return Array.isArray(picked) ? picked : null
  }
  return null
}

export function globalProfileDirsFor(baseRoute, { userHome = homedir(), env = process.env, platform = process.platform } = {}) {
  const spec = ENGINES[baseRoute]
  if (spec === undefined) return []
  const dirs = []
  const parts = defaultConfigDirParts(spec, platform)
  if (parts !== null && parts.length > 0 && userHome) {
    dirs.push(joinForPlatform(platform, userHome, ...parts))
  }
  const envKey = profileEnvKeyFor(baseRoute, platform)
  if (envKey !== null) {
    const rawEnvDir = envLookup(env, envKey, platform)
    if (rawEnvDir !== '' && !hasControlChars(rawEnvDir)) {
      const expanded = expandHomeDir(rawEnvDir, userHome, platform)
      if (isAbsoluteForPlatform(expanded, platform)) {
        const resolved = resolveForPlatform(expanded, platform)
        // Devin nests under `<XDG_DATA_HOME>/devin` or `%APPDATA%\devin`;
        // Cursor nests under `<XDG_CONFIG_HOME>/cursor` (Linux) or `%APPDATA%\Cursor` (Windows).
        if (spec.id === 'devin-cli') dirs.push(joinForPlatform(platform, resolved, 'devin'))
        else if (spec.id === 'cursor-cli') dirs.push(joinForPlatform(platform, resolved, platform === 'win32' ? 'Cursor' : 'cursor'))
        else dirs.push(resolved)
      }
    }
  }
  return dirs
}

export function validateProfileDirUnique(baseRoute, targetDir, profiles = [], {
  home,
  userHome = homedir(),
  env = process.env,
  platform = process.platform,
  ignoreId,
} = {}) {
  const base = ENGINES[baseRoute]
  if (base === undefined) throw new Error(`Unknown built-in local agent: ${baseRoute}`)
  const canonicalTarget = canonicalizeProfileDir(targetDir, { platform })
  for (const globalDir of globalProfileDirsFor(baseRoute, { userHome, env, platform })) {
    if (canonicalizeProfileDir(globalDir, { platform }) === canonicalTarget) {
      throw new Error(`Profile folder cannot be ${base.name}'s default global directory`)
    }
  }
  for (const profile of profiles) {
    if (profile?.baseRoute !== baseRoute) continue
    if (ignoreId !== undefined && profile.id === ignoreId) continue
    const otherDir = profile.configDir ?? (home ? defaultProfileDir(home, baseRoute, profile.id) : undefined)
    if (otherDir === undefined) continue
    if (canonicalizeProfileDir(otherDir, { platform }) === canonicalTarget) {
      throw new Error(`Profile folder is already used by another ${base.name} profile (${profile.name || profile.id})`)
    }
  }
}

export function isBlockedProfileEnvKey(key) {
  const upper = String(key ?? '').toUpperCase()
  return isInjectedGitConfigEnvKey(upper)
    || BLOCKED_PROFILE_ENV.has(upper)
    || BLOCKED_PROFILE_ENV_PREFIX.some(prefix => upper.startsWith(prefix))
}

export function validateProfileEnv(raw) {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Environment overrides must be a key-value object')
  const clean = {}
  for (const [rawKey, rawValue] of Object.entries(raw)) {
    const key = String(rawKey).trim()
    if (!ENV_KEY_RE.test(key)) throw new Error(`Invalid environment variable name: ${key}`)
    if (isBlockedProfileEnvKey(key)) throw new Error(`Environment variable ${key} cannot be overridden in a profile`)
    if (typeof rawValue !== 'string' || rawValue.includes('\0') || /[\r\n]/.test(rawValue)) throw new Error(`Invalid value for environment variable ${key}`)
    clean[key] = rawValue
  }
  return clean
}

// A configured folder can be gone (deleted, or a drive that is not mounted), and a CLI cannot start
// in one: take the first candidate that really is a folder, and the last one when none is, so the
// caller still gets a usable path instead of an ENOENT from spawn.
export async function firstExistingFolder(candidates, isFolder) {
  const list = (candidates ?? []).filter(folder => typeof folder === 'string' && folder !== '')
  if (list.length === 0) return undefined
  if (typeof isFolder !== 'function') return list[0]
  for (const folder of list) {
    if (await isFolder(folder).catch(() => false)) return folder
  }
  return list.at(-1)
}

// Where a local Agent's CLI starts: the folder DS Bot gives the Session, unless that folder is gone
// (deleted, or a drive that is not mounted) — then where the Session really is, then the caller's
// fallbacks. A path that does not exist would make `spawn` fail with ENOENT mid-turn.
export async function cliStartFolder({
  sessionId,
  session,
  resolveSession,
  readSessionHeader,
  sessionFolder,
  isFolder,
  fallbacks = [],
}) {
  const cold = session === undefined && typeof readSessionHeader === 'function'
  const header = cold ? await readSessionHeader(sessionId) : session?.header
  if (session === undefined && !cold && typeof resolveSession === 'function') session = await resolveSession(sessionId)
  const folder = sessionFolder?.(cold ? { id: sessionId, header } : session)
  return firstExistingFolder([folder, header?.cwd, ...fallbacks], isFolder)
}

function setManagedEnv(env, entries) {
  for (const [name, value] of Object.entries(entries)) {
    const upper = name.toUpperCase()
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === upper) delete env[key]
    }
    env[name] = value
  }
}

export function profileEnvFor(baseRoute, profileDir, extraEnv = {}, { platform = process.platform } = {}) {
  if (ENGINES[baseRoute] === undefined) throw new Error(`Unknown built-in local agent: ${baseRoute}`)
  if (!supportsProfiles(baseRoute, platform)) throw new Error(`${ENGINES[baseRoute].name} does not support isolated profiles`)
  const isolationKey = profileEnvKeyFor(baseRoute, platform)
  const env = validateProfileEnv(extraEnv)
  if (profileDir !== undefined && profileDir !== null && String(profileDir) !== '') {
    if (typeof profileDir !== 'string' || hasControlChars(profileDir)) {
      throw new Error('Profile folder must not contain control characters or newlines')
    }
    if (profileDir.trim() !== '') {
      if (baseRoute === 'local-devin-cli') {
        setManagedEnv(env, platform === 'win32'
          ? {
              APPDATA: joinForPlatform(platform, profileDir, 'roaming'),
              LOCALAPPDATA: joinForPlatform(platform, profileDir, 'local'),
            }
          : {
              XDG_DATA_HOME: joinForPlatform(platform, profileDir, 'data'),
              XDG_CONFIG_HOME: joinForPlatform(platform, profileDir, 'config'),
              XDG_CACHE_HOME: joinForPlatform(platform, profileDir, 'cache'),
            })
      } else if (baseRoute === 'local-cursor-cli') {
        setManagedEnv(env, platform === 'win32'
          ? {
              APPDATA: joinForPlatform(platform, profileDir, 'roaming'),
              CURSOR_CONFIG_DIR: profileDir,
              CURSOR_DATA_DIR: profileDir,
              AGENT_CLI_CREDENTIAL_STORE: 'file',
            }
          : {
              XDG_CONFIG_HOME: joinForPlatform(platform, profileDir, 'config'),
              CURSOR_CONFIG_DIR: profileDir,
              CURSOR_DATA_DIR: profileDir,
              AGENT_CLI_CREDENTIAL_STORE: 'file',
            })
      } else if (baseRoute === 'local-antigravity') {
        setManagedEnv(env, { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' })
      } else if (isolationKey !== null) {
        setManagedEnv(env, { [isolationKey]: profileDir })
      }
    }
  }
  return env
}

export function defaultProfileDir(home, baseRoute, profileId) {
  if (typeof home !== 'string' || home.trim() === '') throw new Error('DS Bot home directory is required for default profile paths')
  const base = ENGINES[baseRoute]
  if (base === undefined) throw new Error(`Unknown built-in local agent: ${baseRoute}`)
  if (!isValidProfileId(profileId)) throw new Error('Invalid profile ID')
  const root = resolve(home, 'cli-profiles')
  const target = resolve(root, `${base.id}-${profileId}`)
  // Defense in depth: ensure the derived folder stays strictly inside `<home>/cli-profiles/`.
  if (!target.startsWith(`${root}${process.platform === 'win32' ? '\\' : '/'}`) && !target.startsWith(`${root}/`)) {
    throw new Error('Derived profile directory escaped cli-profiles root')
  }
  return target
}

export function ensureProfileDir(dir, { managed = false } = {}) {
  if (typeof dir !== 'string' || dir.trim() === '' || hasControlChars(dir)) {
    throw new Error('Config folder path is invalid')
  }
  let existed = false
  try {
    const stat = statSync(dir)
    if (!stat.isDirectory()) {
      throw new Error('Config folder must be a directory, not a file')
    }
    existed = true
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      if (error?.code === 'ENOTDIR') {
        throw new Error('Config folder must be a directory, not a file')
      }
      throw error
    }
  }
  if (!existed) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    } catch (error) {
      if (error?.code === 'EEXIST' || error?.code === 'ENOTDIR') {
        throw new Error('Config folder must be a directory, not a file')
      }
      throw error
    }
  }
  if (!existed || managed) {
    try { chmodSync(dir, 0o700) } catch {}
  }
  return dir
}

// A profile's Grok leader-socket folder before every spawn, verified rather
// than trusted: login, logout and the ACP engine share exactly this one check.
// A pre-existing entry is NEVER removed — deleting a foreign file or tree to
// make room is data loss, not a fix. The folder must be a real directory (a
// symlink is refused at lstat), owned by this user where ownership is
// meaningful, and on POSIX carry no group/other permission bits; anything less
// fails closed and the CLI never starts.
export function ensureSecureSocketDir(dir) {
  if (typeof dir !== 'string' || dir.trim() === '' || hasControlChars(dir)) {
    throw new Error('Leader socket folder path is invalid')
  }
  let stat
  try {
    stat = lstatSync(dir)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  if (stat === undefined) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    } catch (error) {
      if (error?.code === 'EEXIST') throw new Error('Leader socket folder could not be created securely')
      throw error
    }
    stat = lstatSync(dir)
  }
  if (!stat.isDirectory()) {
    throw new Error('Leader socket folder is occupied by something that is not a plain directory')
  }
  if (process.platform !== 'win32') {
    if ((stat.mode & 0o077) !== 0) {
      throw new Error('Leader socket folder is accessible to group or others')
    }
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
    if (uid !== undefined && stat.uid !== uid) {
      throw new Error('Leader socket folder is owned by another user')
    }
  }
  try { chmodSync(dir, 0o700) } catch {}
  return dir
}

export function slugifyProfileId(name, existingIds = new Set()) {
  const base = String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-_]+$/g, '')
    .slice(0, 24)
  const seed = base !== '' && isValidProfileId(base) ? base : 'profile'
  if (!existingIds.has(seed)) return seed
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${seed.slice(0, 27)}-${n}`
    if (!existingIds.has(candidate)) return candidate
  }
  for (;;) {
    const candidate = `p-${randomBytes(4).toString('hex')}`
    if (!existingIds.has(candidate)) return candidate
  }
}

export function validateProfile({ id, baseRoute, name, configDir, env }, {
  existingIds,
  existingProfiles,
  home,
  userHome = homedir(),
  env: hostEnv = process.env,
  platform = process.platform,
  ignoreId,
} = {}) {
  const cleanBase = String(baseRoute ?? '').trim()
  if (ENGINES[cleanBase] === undefined) throw new Error('Choose a built-in local agent')
  if (!supportsProfiles(cleanBase, platform)) {
    throw new Error(`${ENGINES[cleanBase].name} does not support isolated profiles`)
  }
  const cleanName = String(name ?? '').trim().slice(0, 32)
  if (cleanName === '') throw new Error('Profile name is required')
  let cleanId
  if (id !== undefined && String(id).trim() !== '') {
    cleanId = String(id).trim().toLowerCase()
    if (!isValidProfileId(cleanId)) throw new Error('Profile ID must start with a lowercase letter or digit and use only a-z, 0-9, -, _')
  } else {
    cleanId = slugifyProfileId(cleanName, existingIds)
  }
  let cleanDir
  if (configDir !== undefined && configDir !== null && String(configDir).trim() !== '') {
    const raw = String(configDir).trim()
    if (hasControlChars(raw)) throw new Error('Profile folder must not contain control characters or newlines')
    const expanded = expandHomeDir(raw, userHome, platform)
    if (!isAbsoluteForPlatform(expanded, platform)) throw new Error('Profile folder must be an absolute path')
    const resolved = resolveForPlatform(expanded, platform)
    const canonical = canonicalizeProfileDir(resolved, { platform })
    const rootDir = (platform === process.platform ? parse(resolved) : (platform === 'win32' ? win32 : posix).parse(resolved)).root
    const canonicalRoot = platform === 'win32' ? rootDir.toLowerCase() : rootDir
    if (canonical === canonicalRoot || canonical === canonicalizeProfileDir(userHome, { platform })) {
      throw new Error('Profile folder must be a dedicated subfolder, not the root or home directory')
    }
    for (const globalDir of globalProfileDirsFor(cleanBase, { userHome, env: hostEnv, platform })) {
      if (canonicalizeProfileDir(globalDir, { platform }) === canonical) {
        throw new Error(`Profile folder cannot be ${ENGINES[cleanBase].name}'s default global directory`)
      }
    }
    cleanDir = resolved
  }
  if (existingProfiles !== undefined) {
    const effectiveDir = cleanDir ?? (home ? defaultProfileDir(home, cleanBase, cleanId) : undefined)
    if (effectiveDir !== undefined) {
      validateProfileDirUnique(cleanBase, effectiveDir, existingProfiles, { home, userHome, env: hostEnv, platform, ignoreId })
    }
  }
  const cleanEnv = validateProfileEnv(env)
  return {
    id: cleanId,
    baseRoute: cleanBase,
    name: cleanName,
    ...(cleanDir !== undefined ? { configDir: cleanDir } : {}),
    ...(Object.keys(cleanEnv).length > 0 ? { env: cleanEnv } : {}),
  }
}

// LEGACY: the route a ref saved before the prefix names, or undefined when its
// provider was never a local-agent route. Only the CLIs that shipped before the
// prefix (v0.3.2) were saved unprefixed: a later CLI's name, such as `qoder`,
// `antigravity` or `mistral-vibe`, is always a provider of that name (#1890,
// #2104). `opencode` is also DSH's own provider, so an old `opencode/...` ref is
// ambiguous: the caller decides on evidence.
const OLD_CUSTOM_PREFIX = 'acp-'
export const AMBIGUOUS_OLD_ROUTES = new Set(['opencode'])
const OLD_ROUTES = new Set(['devin-cli', 'claude-code', 'codex-cli', 'opencode', 'cursor-cli', 'gemini-cli', 'grok-cli', 'cline', 'qwen-code', 'goose'])
export const legacyRoute = (provider) => {
  if (typeof provider !== 'string') return undefined
  if (OLD_ROUTES.has(provider) && CLIS[provider] !== undefined) return `${ROUTE_PREFIX}${provider}`
  if (provider.startsWith(OLD_CUSTOM_PREFIX)) return `${ROUTE_PREFIX}${provider}`
  return undefined
}

// A custom ACP agent's route id from its list position (stable across edits).
export const customRoute = (id) => `${CUSTOM_PREFIX}${id}`

// A Grok profile's leader socket. The default `~/.grok/leader.sock` is shared by
// every home, so two accounts would interleave on one leader; each profile binds
// its own. POSIX sun_path is short (108 bytes) and $TMPDIR can be deep, so the
// socket always lives directly under /tmp (POSIX) or %TEMP% (Windows) with a
// deterministic 10-hex hash of user, home and route. `grok leader list` only
// discovers `~/.grok/leader-*.sock`; these paths intentionally isolate instead.
export function grokLeaderSocket(baseRoute, profileId, profileDir) {
  const hash = createHash('sha256').update(`grok-leader\0${homedir()}\0${baseRoute}\0${profileId}\0${profileDir ?? ''}`).digest('hex').slice(0, 10)
  const root = process.platform === 'win32' ? resolve(tmpdir(), `dsbg-${hash}`) : `/tmp/dsbg-${hash}`
  return { dir: root, path: join(root, 'leader.sock') }
}

// `grok agent --leader-socket <path> stdio` first parses and binds with Grok
// 1.0.97; its help output then shows the flag on login/agent/usage alike.
// Without a version at or above this, a named Grok account is not offered —
// fail closed rather than spawning a CLI that ignores the flag and silently
// shares the global leader.
export const MIN_GROK_SOCKET_VERSION = '1.0.97'

export function compareVersions(a, b) {
  // Version strings arrive as the CLI prints them ("grok 1.2.3", "v1.2.3-rc"):
  // only the first dotted numeric run counts, exactly like parseCliSemver.
  const parts = (value) => {
    const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(value ?? ''))
    if (match === null) return undefined
    return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)]
  }
  const left = parts(a)
  const right = parts(b)
  if (left === undefined || right === undefined) return 0
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1
  }
  return 0
}

export function grokSocketIsolationAvailable(version) {
  if (typeof version !== 'string' || version.trim() === '') return false
  if (!/(\d+)\.(\d+)(?:\.(\d+))?/.test(version)) return false
  return compareVersions(version, MIN_GROK_SOCKET_VERSION) >= 0
}

export function engineOf(route, custom = [], profiles = [], { home, platform = process.platform } = {}) {
  if (ENGINES[route] !== undefined) return ENGINES[route]
  if (route.startsWith(CUSTOM_PREFIX)) {
    const entry = custom.find(agent => agent.id === route.slice(CUSTOM_PREFIX.length))
    if (entry !== undefined) {
      return {
        name: entry.name,
        kind: 'acp',
        command: entry.command,
        args: entry.args ?? [],
        custom: true,
        ...(entry.supportsSecretEnv === false ? { supportsSecretEnv: false } : {}),
      }
    }
  }
  const split = splitProfileRoute(route)
  if (split !== null) {
    if (!supportsProfiles(split.baseRoute, platform)) return undefined
    const entry = profiles.find(profile => profile?.baseRoute === split.baseRoute && profile?.id === split.profileId)
    if (entry !== undefined) {
      const base = ENGINES[split.baseRoute]
      const profileDir = entry.configDir ?? (home ? defaultProfileDir(home, split.baseRoute, split.profileId) : undefined)
      const profileEnvKey = profileEnvKeyFor(split.baseRoute, platform)
      const env = { ...base.env, ...profileEnvFor(split.baseRoute, profileDir, entry.env, { platform }) }
      const spec = {
        ...base,
        name: `${base.name} (${entry.name})`,
        baseRoute: split.baseRoute,
        profileId: split.profileId,
        profileName: entry.name,
        profileDir,
        profileEnvKey,
        env,
        profile: true,
      }
      if (base.id === 'grok-cli') {
        // Verified with 1.0.97 help output: `grok agent --leader-socket <path> stdio`
        // parses, and the flag exists on login/agent/usage alike. The socket dir is
        // created before each spawn (accounts login / ACP engine).
        const socket = grokLeaderSocket(split.baseRoute, split.profileId, profileDir)
        spec.socketDir = socket.dir
        spec.args = ['agent', '--leader-socket', socket.path, 'stdio']
      } else if (base.id === 'devin-cli') {
        if (profileDir === undefined) return undefined
        // Devin shares a background daemon by default; named profiles run in-process
        // against their isolated XDG/APPDATA folders so credentials never bleed.
        spec.args = ['acp', '--process-model', 'in-process']
        spec.signedIn = {
          args: ['auth', 'status', '--process-model', 'in-process'],
          fallback: base.signedIn.fallback,
        }
      } else if (base.id === 'cursor-cli') {
        if (profileDir === undefined) return undefined
        // Named Cursor profiles use file-backed auth via APPDATA (win32) or
        // XDG_CONFIG_HOME (linux) and never fall back to global OS credential stores.
        spec.signedIn = {
          args: ['status'],
          fallback: {
            platformFile: {
              win32: { env: 'APPDATA', base: ['AppData', 'Roaming'], path: ['Cursor', 'auth.json'] },
              default: { env: 'XDG_CONFIG_HOME', base: ['.config'], path: ['cursor', 'auth.json'] },
              stringGroups: [[['accessToken'], ['refreshToken']], [['apiKey']]],
            },
          },
        }
      } else if (base.id === 'antigravity') {
        if (profileDir === undefined) return undefined
        // Antigravity isolates accounts via `--gemini-dir <profileDir> --app-data-dir antigravity-acp`
        // plus AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1. `agy models` does not accept --gemini-dir,
        // so isolated profiles discover models through the ACP session itself.
        spec.args = ['acp', '--gemini-dir', profileDir, '--app-data-dir', 'antigravity-acp']
        delete spec.modelsArgs
        delete spec.quota
        spec.signedIn = { antigravityProfileDir: profileDir }
      }
      return spec
    }
  }
  return undefined
}

export const isLocalAgentRoute = route => typeof route === 'string' && (ENGINES[route] !== undefined || route.startsWith(CUSTOM_PREFIX) || isProfileRoute(route))

// A custom agent the user typed: a bare command name, an absolute path or
// ~/path; args without NUL or newlines (they would smuggle extra arguments).
export function validateCustom({ name, command, args, supportsSecretEnv: secretEnvFlag }) {
  const clean = {
    name: String(name ?? '').trim().slice(0, 40),
    command: String(command ?? '').trim(),
    args: (Array.isArray(args) ? args : String(args ?? '').split(' ')).map(arg => String(arg).trim()).filter(Boolean),
    ...(secretEnvFlag === false ? { supportsSecretEnv: false } : {}),
  }
  if (clean.name === '') throw new Error('Name is required')
  if (clean.command === '' || /[\s]/.test(clean.command) || !(clean.command.startsWith('/') || clean.command.startsWith('~/') || /^[A-Za-z]:[\\/]/.test(clean.command) || /^[\w.-]+$/.test(clean.command))) {
    throw new Error('Command must be a program name, an absolute path, or a ~/path')
  }
  if (clean.args.some(arg => arg.includes('\0') || /[\r\n]/.test(arg))) throw new Error('Arguments must not contain newlines')
  return clean
}

// The permission preset DS Bot gives the Bot, mapped to each driver's mode.
// An ACP agent that lists its modes gets one of them or none: an agent with no
// matching mode keeps its own (see acp.js).
export const MODES = {
  'read-only': { acp: ['ask', 'plan', 'read-only', 'readonly'], claude: 'plan', codex: 'read-only' },
  'workspace-write': { acp: ['accept-edits', 'accept_edits', 'acceptEdits'], claude: 'acceptEdits', codex: 'workspace-write' },
  'danger-full-access': { acp: ['bypass', 'bypassPermissions', 'bypass-permissions', 'yolo', 'full-access', 'auto-approve', 'full_access'], claude: 'bypassPermissions', codex: 'danger-full-access' },
}
export const acpMode = (preset, advertised, modes) => {
  const wanted = modes?.[preset] ?? MODES[preset]?.acp ?? []
  const ids = (advertised ?? []).map(option => option.id ?? option.value ?? option)
  return ids.length === 0 ? wanted[0] : wanted.find(id => ids.includes(id))
}
// Codex and Claude take a fixed mode; an ACP engine maps the preset itself once
// its session lists the modes (acpMode).
export const cliMode = (kind, preset) => (kind === 'acp' ? undefined : MODES[preset]?.[kind])

// ---------------------------------------------------------------------------
// Thinking levels and activity noise shared by every engine driver.

// The canonical weak-to-strong order of known thinking levels. Everything the
// host and the client assume about `reasoning.efforts` rests on it: the effort
// bar fills left to right, and the adapter's one-off side requests take
// `efforts[0]` as the cheapest level. CLIs report their own order — Grok lists
// `xhigh, high, medium, low` — so every list is normalized, never trusted.
export const EFFORT_ORDER = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
export const effortRank = id => {
  const rank = EFFORT_ORDER.indexOf(String(id ?? '').trim().toLowerCase())
  return rank === -1 ? EFFORT_ORDER.length : rank
}
// A stable weak-to-strong sort; levels the table does not know keep their
// original relative order behind the known ones.
export const sortEfforts = (efforts) => (Array.isArray(efforts) ? [...efforts] : [])
  .map((effort, index) => ({ effort, index, rank: effortRank(effort?.id) }))
  .sort((a, b) => a.rank - b.rank || a.index - b.index)
  .map(entry => entry.effort)

export { bareToolName }
export const isMetaToolCall = (call) => {
  if (metaToolName(call?.name ?? call?.toolName) !== undefined) return true
  // ACP carries no standard tool-name field: some agents only title the call.
  return metaToolTextName(call?.title) !== undefined
}

// An activity line starts with the tool's name, so only that name may mark a
// team call. Reading the whole line would treat a `dsbot/` path in a shell
// argument as the team server and hide real work from the group.
export const LOCAL_TEAM_TOOL = /^(?:mcp(?:__|_)dsbot(?=[_:]|$)|dsbot(?=[_:]|$))/i
export const localTeamCall = text => LOCAL_TEAM_TOOL.test(String(text ?? '').trim().split(/\s+/)[0] ?? '')
