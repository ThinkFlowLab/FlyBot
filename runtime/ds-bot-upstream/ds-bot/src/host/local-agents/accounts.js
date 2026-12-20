// The account center: per-CLI AccountAdapter definitions and the AccountManager
// that runs official login processes, tracks their state machines, and keeps
// every account's writes under a per-account mutex. It never sees a token: the
// official CLI owns the credential store, and only sanitized challenge metadata
// (URL, user code, expiry) crosses back into DS Bot.
import { lstatSync, readFileSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { cleanEnv, findExecutable, launchOf, probeSignIn, processGroupAlive, runProbeCommand, signalProcessGroup, spawnAgent, terminateChild } from './discover.js'
import { ENGINES, ensureSecureSocketDir, grokSocketIsolationAvailable, MIN_GROK_SOCKET_VERSION, signedInFor, splitProfileRoute, supportsProfiles } from './engines.js'

const LOGIN_TIMEOUT_MS = 10 * 60_000
// Terminal states linger so the polling UI sees how the login ended; after this
// they are dropped and the status reads idle again.
const LOGIN_LINGER_MS = 5 * 60_000
const LOGIN_STATUS_TTL_MS = 30_000
const IDENTITY_TTL_MS = 60_000
const IDENTITY_RETRY_TTL_MS = 15_000
// Verified empirically against agy 1.5.20 with AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1
// + `--gemini-dir <profileDir> --app-data-dir antigravity-acp`: agy reads/writes
// `<profileDir>/antigravity-acp/antigravity-oauth-token` with JSON schema
// `{ token: { access_token, refresh_token, token_type, expiry, expires_in }, auth_method, id_token_email, writer_id }`.
// `acp_token.json` is retained as a legacy fallback filename.
const ANTIGRAVITY_APP_DATA_DIR = 'antigravity-acp'
const ANTIGRAVITY_TOKEN_FILES = ['antigravity-oauth-token', 'acp_token.json']
const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled', 'expired'])
// A login child that floods output is not a login flow: parsing stops rather
// than buffering unbounded memory, and the run fails with a fixed message.
const MAX_LOGIN_OUTPUT_BYTES = 64 * 1024
const MAX_LOGIN_LINE_LENGTH = 4096
// Query/fragment keys that make a URL a leaked credential rather than a
// challenge. Exact-key matching keeps OAuth's own parameters (client_id,
// redirect_uri, state — the CSRF nonce a legitimate flow needs) intact.
const CREDENTIAL_PARAM_KEYS = new Set(['code', 'access_token', 'refresh_token', 'id_token', 'token', 'auth_code', 'authorization_code'])
const USER_CODE_PATTERNS = [
  /enter (?:the|this)(?:\s+(?:one-time|verification|device))?\s+code:?\s*([A-Z0-9][A-Z0-9-]{2,23})\s*$/i,
  /enter code:?\s*([A-Z0-9][A-Z0-9-]{2,23})\s*$/i,
  /\bcode:\s*([A-Z0-9][A-Z0-9-]{2,23})\s*$/i,
]
const EXPECT_CODE_PROMPT_RE = /\benter\s+(?:the|this)(?:\s+(?:one-time|verification|device))?\s+code\b/i
const BARE_TOKEN_RE = /^[A-Z0-9][A-Z0-9-]{3,23}$/
const EXPIRES_RE = /expires in (\d+)\s*(minutes?|mins?|seconds?|secs?|hours?)/i

// ECMA-262 conformant ANSI/OSC sequence stripping. Lines are assembled before
// stripping, so a sequence split across two chunks still collapses correctly.
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g

function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_RE, '')
}

function isLoopbackHost(hostname) {
  const host = hostname.toLowerCase()
  if (host === 'localhost' || host === '[::1]' || host === '::1') return true
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return true
  return false
}

// Link-local and unspecified addresses never count as a real authorization
// page in either scheme: a metadata endpoint (169.254.169.254) serves over
// HTTPS too, and ::/0.0.0.0 is not a place at all.
function isLinkLocalOrWildcard(hostname) {
  const host = hostname.toLowerCase()
  if (/^169\.254(?:\.\d{1,3}){2}$/.test(host)) return true
  if (host === '0.0.0.0') return true
  if (/^\[(?:0{0,4}:){2,7}0{0,4}\]$/.test(host) || host === '[::]') return true
  if (host.startsWith('[fe80:')) return true
  return false
}

// The authorization hosts each CLI's official login flow is documented to use.
// Only a URL on one of these (or its subdomains), or plain HTTP strictly on this
// machine, may ever become a challenge: a compromised or misbehaving CLI binary
// must not redirect the user to an arbitrary HTTPS page it printed.
const AUTH_HOSTS = {
  'claude-code': ['claude.ai', 'console.anthropic.com'],
  'codex-cli': ['auth.openai.com'],
  'grok-cli': ['accounts.x.ai'],
  'devin-cli': ['app.devin.ai', 'devin.ai'],
  'cursor-cli': ['cursor.com', 'authenticator.cursor.sh'],
  'antigravity': ['accounts.google.com', 'antigravity.google'],
}

function isAllowedAuthHost(hostname, hosts) {
  if (!Array.isArray(hosts)) return false
  const host = hostname.toLowerCase()
  return hosts.some(allowed => host === allowed || host.endsWith(`.${allowed}`))
}

// Decoded exact-key scan of query AND fragment: URLSearchParams decodes percent
// escapes, so `%63ode` or `code%3d` cannot smuggle a credential past the check.
function urlCarriesCredentialParams(parsed) {
  const scan = (params) => {
    if (params === null) return false
    for (const key of params.keys()) {
      if (CREDENTIAL_PARAM_KEYS.has(key.toLowerCase())) return true
    }
    return false
  }
  if (scan(parsed.searchParams)) return true
  const fragment = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : parsed.hash
  if (fragment === '') return false
  try {
    return scan(new URLSearchParams(fragment))
  } catch {
    return true
  }
}

// The only URLs a challenge may carry: an HTTPS authorization page on the CLI's
// own documented host, or plain HTTP strictly on this machine (the CLI's
// loopback listener). A URL whose query or fragment already carries a callback
// code or a token is a leaked credential, not a challenge, and userinfo has no
// place in either. Anything else fails closed.
export function sanitizeLoginUrl(raw, hosts) {
  if (typeof raw !== 'string') return undefined
  let parsed
  try {
    parsed = new URL(raw.trim())
  } catch {
    return undefined
  }
  if (parsed.username !== '' || parsed.password !== '') return undefined
  if (isLinkLocalOrWildcard(parsed.hostname)) return undefined
  if (parsed.protocol === 'https:') {
    if (isLoopbackHost(parsed.hostname)) return undefined
    if (!isAllowedAuthHost(parsed.hostname, hosts)) return undefined
  } else if (parsed.protocol === 'http:') {
    if (!isLoopbackHost(parsed.hostname)) return undefined
  } else {
    return undefined
  }
  if (urlCarriesCredentialParams(parsed)) return undefined
  return parsed.href
}

export function scanLoginUrls(line, hosts) {
  const matches = String(line ?? '').match(/https?:\/\/[^\s"'<>\]}{()]+/gi) ?? []
  const urls = []
  for (const match of matches) {
    const clean = match.replace(/[.,;:!?]+$/, '')
    const url = sanitizeLoginUrl(clean, hosts)
    if (url !== undefined) urls.push({ url, loopback: isLoopbackHost(new URL(url).hostname) })
  }
  return urls
}

// The login flows each CLI officially documents. `args` run verbatim (no shell);
// a profile's Grok leader socket is inserted by the adapter. `acceptsCode` marks
// flows where the CLI accepts a manually pasted authorization code on stdin.
const LOGIN_FLOWS = {
  'claude-code': { flow: 'browser', args: ['auth', 'login'], acceptsCode: true, statusArgs: ['auth', 'status'], authHosts: AUTH_HOSTS['claude-code'] },
  'codex-cli': { flow: 'device', args: ['login', '--device-auth'], acceptsCode: false, statusArgs: ['login', 'status'], authHosts: AUTH_HOSTS['codex-cli'] },
  'grok-cli': { flow: 'device', args: ['login', '--device-auth'], acceptsCode: false, leaderSocket: true, authHosts: AUTH_HOSTS['grok-cli'] },
  // Devin's manual-token prompt reads raw terminal keys via crossterm; on POSIX it
  // needs a PTY so pasted codes from DS Bot reach its prompt instead of blocking.
  'devin-cli': { flow: 'browser', args: ['auth', 'login', '--process-model', 'in-process', '--force-manual-token-flow'], acceptsCode: true, pty: true, statusArgs: ['auth', 'status', '--process-model', 'in-process'], authHosts: AUTH_HOSTS['devin-cli'] },
  'cursor-cli': { flow: 'browser', args: ['login'], extraEnv: { NO_OPEN_BROWSER: '1' }, acceptsCode: false, statusArgs: ['status'], authHosts: AUTH_HOSTS['cursor-cli'] },
  'antigravity': { flow: 'browser', args: ['acp', '--login'], acceptsCode: true, authHosts: AUTH_HOSTS['antigravity'] },
}

// Minimal POSIX PTY bridge for CLIs whose interactive code prompt checks isatty(stdin).
// Runs inside the login's detached process group, forwards SIGTERM/SIGINT to the child,
// answers cursor-position probes (\x1b[6n]), and propagates the child's exact exit code.
const POSIX_PTY_BRIDGE = [
  'import errno, os, pty, select, signal, subprocess, sys',
  'master, slave = pty.openpty()',
  'proc = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, close_fds=True)',
  'os.close(slave)',
  'def forward(sig, _frame):',
  '  try: proc.send_signal(sig)',
  '  except OSError: pass',
  'signal.signal(signal.SIGTERM, forward)',
  'signal.signal(signal.SIGINT, forward)',
  'stdin_fd = sys.stdin.fileno()',
  'stdin_open = True',
  'while True:',
  '  rfds = [master] + ([stdin_fd] if stdin_open else [])',
  '  try: ready, _, _ = select.select(rfds, [], [], 0.1)',
  '  except InterruptedError: continue',
  '  if master in ready:',
  '    try: data = os.read(master, 4096)',
  '    except OSError as e:',
  '      if e.errno == errno.EIO: data = b""',
  '      else: raise',
  '    if not data: break',
  '    if b"\\x1b[6n" in data:',
  '      try: os.write(master, b"\\x1b[1;1R")',
  '      except OSError: pass',
  '    os.write(sys.stdout.fileno(), data)',
  '  if stdin_open and stdin_fd in ready:',
  '    data = os.read(stdin_fd, 4096)',
  '    if not data: stdin_open = False',
  '    else:',
  '      try: os.write(master, data)',
  '      except OSError: break',
  '  if proc.poll() is not None:',
  '    while True:',
  '      r, _, _ = select.select([master], [], [], 0.05)',
  '      if not r: break',
  '      try: data = os.read(master, 4096)',
  '      except OSError: break',
  '      if not data: break',
  '      os.write(sys.stdout.fileno(), data)',
  '    break',
  'os.close(master)',
  'rc = proc.wait()',
  'sys.exit(rc if rc >= 0 else 128 - rc)',
].join('\n')

const SECRET_LIKE_RE = /^(?:sk-|gho_|ghp_|github_pat_|xai-|eyJ|Bearer\s|AIza)/i

function sanitizeIdentityValue(raw, maxLen = 120) {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  // eslint-disable-next-line no-control-regex
  if (value === '' || value.length > maxLen || /[\x00-\x1f\x7f]/.test(value)) return null
  if (SECRET_LIKE_RE.test(value)) return null
  return value
}

function formatPlan(raw) {
  const clean = sanitizeIdentityValue(raw, 32)
  if (clean === null) return null
  if (/^[a-z]+$/.test(clean)) return `${clean[0].toUpperCase()}${clean.slice(1)}`
  return clean
}

function decodeJwtPayload(token) {
  if (typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length < 2 || parts[1] === '') return null
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function readJsonSilent(file) {
  try {
    const raw = readFileSync(file, 'utf8')
    return JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw)
  } catch {
    return null
  }
}

function envString(env, key, platform = process.platform) {
  if (env === undefined || env === null) return ''
  if (platform !== 'win32') return typeof env[key] === 'string' ? env[key].trim() : ''
  const upper = key.toUpperCase()
  const foundKey = Object.keys(env).find(candidate => candidate.toUpperCase() === upper)
  return foundKey !== undefined && typeof env[foundKey] === 'string' ? env[foundKey].trim() : ''
}

// Extracts strictly non-secret account identity (email/username + plan) from a
// CLI's local credential file when available. Never returns or logs tokens.
export function readFileAccountIdentity(spec, { home = homedir(), platform = process.platform, env = process.env } = {}) {
  if (spec === undefined || spec === null) return { accountLabel: null, plan: null }
  if (spec.id === 'codex-cli') {
    const dir = spec.profile === true
      ? spec.profileDir
      : (envString(spec.env, 'CODEX_HOME', platform) || envString(env, 'CODEX_HOME', platform) || join(home, '.codex'))
    if (typeof dir !== 'string' || dir.trim() === '') return { accountLabel: null, plan: null }
    const data = readJsonSilent(join(dir, 'auth.json'))
    const payload = decodeJwtPayload(data?.tokens?.id_token)
    if (payload === null) return { accountLabel: null, plan: null }
    const authClaim = payload['https://api.openai.com/auth']
    return {
      accountLabel: sanitizeIdentityValue(payload.email ?? payload.preferred_username),
      plan: formatPlan(authClaim?.chatgpt_plan_type),
    }
  }
  if (spec.id === 'antigravity') {
    const candidates = spec.profile === true
      ? (typeof spec.profileDir === 'string' && spec.profileDir.trim() !== ''
          ? ANTIGRAVITY_TOKEN_FILES.map(name => join(spec.profileDir, ANTIGRAVITY_APP_DATA_DIR, name))
          : [])
      : [
          join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
          join(home, '.gemini', 'antigravity-acp', 'acp_token.json'),
        ]
    for (const file of candidates) {
      const data = readJsonSilent(file)
      if (data === null || typeof data !== 'object') continue
      const direct = sanitizeIdentityValue(data.id_token_email ?? data.email ?? data.token?.email)
      if (direct !== null) return { accountLabel: direct, plan: null }
      const payload = decodeJwtPayload(data.id_token ?? data.token?.id_token)
      const jwtEmail = sanitizeIdentityValue(payload?.email)
      if (jwtEmail !== null) return { accountLabel: jwtEmail, plan: null }
    }
    return { accountLabel: null, plan: null }
  }
  if (spec.id === 'grok-cli') {
    const dir = spec.profile === true
      ? spec.profileDir
      : (envString(spec.env, 'GROK_HOME', platform) || envString(env, 'GROK_HOME', platform) || join(home, '.grok'))
    if (typeof dir !== 'string' || dir.trim() === '') return { accountLabel: null, plan: null }
    const data = readJsonSilent(join(dir, 'auth.json'))
    if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
      for (const session of Object.values(data)) {
        const label = sanitizeIdentityValue(session?.email ?? session?.username)
        if (label !== null) return { accountLabel: label, plan: null }
      }
    }
  }
  return { accountLabel: null, plan: null }
}

// Extracts strictly non-secret identity metadata (email/handle + plan) from a
// CLI's own `status` command output.
export function extractAccountIdentity(cliId, text) {
  const clean = stripAnsi(text)
  if (cliId === 'devin-cli') {
    const emailMatch = /^\s*Email:\s+([^\s]+@[^\s]+)\s*$/im.exec(clean)
    const planMatch = /^\s*Plan:\s+([A-Za-z0-9][A-Za-z0-9 ._-]{0,30})\s*$/im.exec(clean)
    return {
      accountLabel: sanitizeIdentityValue(emailMatch?.[1]),
      plan: formatPlan(planMatch?.[1]),
    }
  }
  if (cliId === 'claude-code') {
    const trimmed = clean.trim()
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed)
        const accountLabel = sanitizeIdentityValue(parsed?.email ?? parsed?.account?.email ?? parsed?.accountEmail)
        const plan = formatPlan(parsed?.subscriptionType ?? parsed?.plan ?? parsed?.account?.plan)
        if (accountLabel !== null || plan !== null) return { accountLabel, plan }
      } catch {}
    }
  }
  const asMatch = /\b(?:logged in|signed in) as\s+([^\s·,]+)/i.exec(clean)
  const emailMatch = asMatch ?? /\b([\w.+-]+@[\w-]+(?:\.[\w-]+)+)\b/.exec(clean)
  return {
    accountLabel: sanitizeIdentityValue(emailMatch?.[1]),
    plan: null,
  }
}

function removeAntigravityProfileTokens(profileDir) {
  if (typeof profileDir !== 'string' || profileDir.trim() === '') {
    throw Object.assign(new Error('Antigravity profile folder is missing'), { code: 'bot/invalid' })
  }
  const appDir = join(profileDir, ANTIGRAVITY_APP_DATA_DIR)
  let dirStat
  try {
    dirStat = lstatSync(appDir)
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  if (!dirStat.isDirectory()) {
    throw Object.assign(new Error('Antigravity profile data folder is not a regular directory'), { code: 'bot/invalid' })
  }
  for (const name of ANTIGRAVITY_TOKEN_FILES) {
    const target = join(appDir, name)
    let fileStat
    try {
      fileStat = lstatSync(target)
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    if (!fileStat.isFile()) {
      throw Object.assign(new Error('Refusing to remove non-regular credential entry'), { code: 'bot/invalid' })
    }
    unlinkSync(target)
  }
}

// One CLI family's account logic. Methods return metadata and runtime
// parameters only — never credentials.
export class CliAccountAdapter {
  constructor(id, engine) {
    this.id = id
    this.engine = engine
    this.loginFlow = LOGIN_FLOWS[id]
  }

  // Capability claims rest on verified isolation evidence only: a CLI without
  // a documented login flow or profile environment must not pretend otherwise,
  // and Grok's named accounts exist only where the installed version proves
  // the `--leader-socket` isolation they depend on.
  capabilities({ version, isGlobal, platform = process.platform, find = findExecutable } = {}) {
    const notes = []
    let namedAccounts = supportsProfiles(`local-${this.id}`, platform)
    if (this.id === 'grok-cli') {
      if (!grokSocketIsolationAvailable(version)) {
        namedAccounts = false
        notes.push(`Named accounts need Grok ${MIN_GROK_SOCKET_VERSION} or newer: only that version isolates the leader socket a profile's account depends on.`)
      } else {
        notes.push('Named accounts isolate GROK_HOME and use a dedicated leader socket; GROK_AUTH_PATH overrides are refused inside profiles.')
      }
    } else if (this.id === 'cursor-cli' && !namedAccounts) {
      notes.push('Named accounts are unavailable on macOS because Cursor CLI reads ~/.cursor/auth.json regardless of CURSOR_CONFIG_DIR.')
    }
    const ptyRequired = this.loginFlow?.pty === true
    const ptyAvailable = !ptyRequired || (platform !== 'win32' && typeof find('python3') === 'string')
    if (ptyRequired && !ptyAvailable) {
      notes.push('Guided sign-in requires a POSIX terminal with python3; use the manual sign-in command on this platform.')
    }
    return {
      globalLogin: typeof this.engine.signIn === 'string',
      namedAccounts,
      loginFlows: this.loginFlow === undefined || !ptyAvailable ? [] : [this.loginFlow.flow],
      // Antigravity has no CLI logout command and its global account shares the OS
      // keyring; named Antigravity profiles isolate file tokens and support safe logout.
      logout: this.loginFlow !== undefined && (this.id !== 'antigravity' || isGlobal === false),
      // PR 1a carries no structured quota probe; PR 1b wires Codex rateLimits
      // and `grok usage --json` separately. Unknown is never shown as zero.
      quota: false,
      notes,
      ...(version !== undefined ? { version } : {}),
    }
  }

  leaderSocketOf(spec) {
    if (this.loginFlow?.leaderSocket !== true || spec?.profile !== true) return undefined
    const at = spec.args?.indexOf('--leader-socket') ?? -1
    const path = at >= 0 ? spec.args[at + 1] : undefined
    return typeof path === 'string' && path !== '' ? path : undefined
  }

  loginArgs(spec) {
    if (this.loginFlow === undefined) return undefined
    if (this.id === 'antigravity' && spec?.profile === true) {
      if (typeof spec.profileDir !== 'string' || spec.profileDir.trim() === '') return undefined
      return ['acp', '--gemini-dir', spec.profileDir, '--app-data-dir', ANTIGRAVITY_APP_DATA_DIR, '--login']
    }
    const args = [...this.loginFlow.args]
    const socket = this.leaderSocketOf(spec)
    if (socket !== undefined) args.push('--leader-socket', socket)
    return args
  }

  supportsFileLogout(spec) {
    return this.id === 'antigravity' && spec?.profile === true && typeof spec.profileDir === 'string' && spec.profileDir.trim() !== ''
  }

  logoutArgs(spec) {
    if (this.loginFlow === undefined) return undefined
    if (this.id === 'antigravity') return undefined
    const args = this.id === 'claude-code'
      ? ['auth', 'logout']
      : this.id === 'devin-cli'
        ? ['auth', 'logout', '--process-model', 'in-process']
        : ['logout']
    const socket = this.leaderSocketOf(spec)
    if (socket !== undefined) args.push('--leader-socket', socket)
    return args
  }
}

export const ACCOUNT_ADAPTERS = Object.fromEntries(
  Object.values(ENGINES)
    .filter(spec => LOGIN_FLOWS[spec.id] !== undefined)
    .map(spec => [spec.id, new CliAccountAdapter(spec.id, spec)]),
)

// Diagnostic text from a CLI's output never surfaces raw. Beyond URLs and
// token-shaped assignments, JSON credentials ("access_token": "..."), echoed
// authorization codes and env-style exports are redacted before anything is
// stored or returned — a misbehaving CLI that prints its own secrets must not
// find them echoed in an error message, a log line or the status payload.
function sanitizeOutputText(text, { secrets = [] } = {}) {
  let clean = String(text ?? '')
    // URLs of any scheme: the diagnostic keeps the message, not the address —
    // a dangerous URL (javascript:, metadata IP) or one carrying a callback
    // code must survive nowhere, not even in an error string.
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>\]}{()]+/gi, '<redacted>')
    .replace(/\bjavascript:[^\s"'<>\]}{()]*/gi, '<redacted>')
    // Every credential shape disappears whole, key and value alike: keeping
    // even the key name would echo the CLI's secret vocabulary into a payload.
    .replace(/[?&#](?:access_token|refresh_token|id_token|code|client_secret)=[^\s&"']*/gi, '<redacted>')
    // JSON credentials: "access_token": "value".
    .replace(/"(?:access_token|refresh_token|id_token|api_key|client_secret|code)"\s*:\s*"[^"]*"/gi, '<redacted>')
    // Shell-style assignments and colon-separated echoes of tokens, the
    // authorization code the user pasted back, or a client secret.
    .replace(/\b(?:access_token|refresh_token|id_token|api_key|client_secret|authorization_code|auth_code)\s*[=:]\s*\S+/gi, '<redacted>')
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) clean = clean.split(secret).join('<redacted>')
  }
  return clean
}

function tail(text, max = 400, options) {
  // eslint-disable-next-line no-control-regex
  const clean = sanitizeOutputText(text, options).replace(/[\x00-\x1f]/g, ' ').trim()
  return clean.length <= max ? clean : `…${clean.slice(-max)}`
}

// The view id derives from the route itself, so a profile legitimately named
// `global` (id `local-grok-cli@global`) can never collide with the global
// account's `local-grok-cli:global`, and two different routes never share one id.
export function accountIdOf(route) {
  const split = splitProfileRoute(route)
  return split === null ? `${route}:global` : route
}

// Account login/logout must verify the CLI's real OpenAI credential, never the
// "unknown" answer a custom-provider config produces for inventory probes.
function withoutCodexCustomProvider(check) {
  if (check === null || typeof check !== 'object') return check
  let next = check
  if (check.codexCustomProvider === true) next = { ...next, codexCustomProvider: false }
  if (check.fallback !== undefined) {
    const fallback = withoutCodexCustomProvider(check.fallback)
    if (fallback !== check.fallback) next = { ...next, fallback }
  }
  return next
}

function isCodexCustomProviderCheck(check) {
  for (let current = check; current !== undefined; current = current.fallback) {
    if (current?.codexCustomProvider === true) return true
  }
  return false
}

// ---------------------------------------------------------------------------
// The manager: owns every in-flight login, the per-account mutex, and the
// sanitized status snapshots the endpoints serve.
export class AccountManager {
  // deps: {
  //   findExecutable, scan(), specForRoute(route), executableForBase(baseRoute),
  //   invalidateRoute(route, outcome), holdRoute(route) → release(), warn(...), now(),
  //   versionForBase(baseRoute), loginTimeoutMs, probeSignIn, spawnCommand
  // }
  constructor(deps) {
    this.deps = deps
    this.runs = new Map()        // route -> login run
    this.locks = new Map()       // route -> promise chain (per-account mutex)
    this.statusCache = new Map() // route -> { at, view }
    this.identityCache = new Map() // route -> { at, accountLabel, plan }
    this.identityInflight = new Map() // route -> promise<{ accountLabel, plan }>
    this.children = new Set()    // live login child processes, for host dispose
    this.invalidationChains = new Map() // route -> in-flight invalidation promise chain
    this.pendingReleases = new Map() // route -> route-gate releases parked on failed cleanups
    this.disposed = false
    this.nextRunId = 0
  }

  // The host owns the manager's lifetime: the local-agents effect disposes it
  // alongside the adapter. Disposal waits for every login child (and its POSIX
  // process group) to settle rather than only sending a termination request —
  // a POSIX hard-kill timer cancelled by the host exiting would leave the
  // process group behind.
  async dispose() {
    this.disposed = true
    const processGroup = process.platform !== 'win32'
    for (const child of this.children) {
      try {
        terminateChild(child, { processGroup })
      } catch {}
    }
    const deadline = this.now() + 8_000
    let remaining = 0
    // eslint-disable-next-line no-useless-spread -- the copy is load-bearing: close handlers shrink the live set while the awaits settle.
    for (const child of [...this.children]) {
      const left = Math.max(0, deadline - this.now())
      const settled = left === 0 ? false : await this.awaitChildSettled(child, left)
      if (settled) this.children.delete(child)
      else remaining += 1
    }
    // A close-started settlement — probe, invalidation, persistence — still in
    // flight is as unproven as a live process: the host does not report a
    // clean shutdown while cleanup work may still be writing. Two passes,
    // because a close event firing DURING the first scan can attach a settling
    // promise to a run the scan already passed.
    for (let pass = 0; pass < 2; pass += 1) {
      for (const run of this.runs.values()) {
        if (run.settling === undefined || run.settleCounted === true) continue
        const left = Math.max(0, deadline - this.now())
        // eslint-disable-next-line no-await-in-loop -- settlement order is serial by design: the budget is shared.
        let timer
        const landed = left === 0 ? false : await Promise.race([
          run.settling.then(() => true),
          new Promise(resolve => {
            // Keep this explicitly-awaited race timer ref'd so Node 22 does not
            // exit the event loop while waiting on settlement, and clear it on exit.
            timer = setTimeout(() => resolve(false), left)
          }),
        ]).finally(() => {
          clearTimeout(timer)
        })
        run.settleCounted = true
        if (!landed) remaining += 1
      }
    }
    for (const run of this.runs.values()) {
      clearTimeout(run.timer)
      if (!run.done) this.finishRun(run, { state: 'cancelled' })
    }
    this.runs.clear()
    // Honest bookkeeping: children that could not be proven dead STAY in the
    // set — disposal never reports a clean shutdown it does not have. The
    // result tells the host exactly what is still unaccounted for.
    return { settled: remaining === 0, remaining }
  }

  // Waits for the login child DS Bot directly spawned to be verifiably down.
  // Resolves true only with proof:
  //   - Windows: the direct child is dead — taskkill /T already targets its
  //     walkable children, and anything it cannot reach (detached offspring of
  //     intermediate layers, the system browser, independent credential
  //     services) is not owned by this login and stays outside the contract.
  //   - POSIX (detached login children form a process group): the leader is
  //     dead AND the group is empty. The group is exactly what DS Bot's own
  //     spawn created, so its strays are escalated to SIGKILL here — a leader
  //     that exits first cancels nothing, because this poll keeps re-checking
  //     the group itself.
  // Resolves false when the budget expires — callers must treat that as
  // failure, never as success.
  async awaitChildSettled(child, timeoutMs = 4_000) {
    if (child === undefined) return true
    const posix = process.platform !== 'win32'
    const leaderDead = () => child.exitCode != null || child.signalCode != null
    const down = () => posix ? leaderDead() && !processGroupAlive(child.pid) : leaderDead()
    const started = Date.now()
    const deadline = started + Math.max(0, timeoutMs)
    if (down()) return true
    let killed = false
    for (;;) {
      if (down()) return true
      if (posix && !killed && Date.now() - started >= 2_000) {
        killed = true
        signalProcessGroup(child.pid, 'SIGKILL')
      }
      if (Date.now() >= deadline) return down()
      const wait = Math.min(120, deadline - Date.now())
      if (wait <= 0) return false
      // Keep this explicitly-awaited short poll timer ref'd: once the child exits,
      // an unref'd timer leaves the event loop empty on Node 22 and cancels the test.
      await new Promise(resolve => { setTimeout(resolve, wait) })
    }
  }

  now() {
    return (this.deps.now ?? Date.now)()
  }

  adapterFor(spec) {
    if (spec === undefined) return undefined
    return ACCOUNT_ADAPTERS[spec.id]
  }

  // Serializes login begin/logout/cancel per account route; read-only status
  // and ordinary model sessions never pass through this.
  async withLock(route, fn) {
    const prev = this.locks.get(route) ?? Promise.resolve()
    const next = prev.then(fn)
    const stored = next.then(() => undefined, () => undefined)
    this.locks.set(route, stored)
    void stored.then(() => {
      if (this.locks.get(route) === stored) this.locks.delete(route)
    })
    return next
  }

  async resolveRoute(route) {
    if (this.disposed) throw Object.assign(new Error('the account manager is disposed'), { code: 'bot/invalid' })
    if (typeof route !== 'string' || route.trim() === '') throw Object.assign(new Error('A local agent route is required'), { code: 'bot/invalid' })
    const clean = route.trim()
    if (typeof this.deps.scan === 'function') await this.deps.scan().catch(() => {})
    const spec = this.deps.specForRoute(clean)
    if (spec === undefined) throw Object.assign(new Error(`Unknown local agent ${clean}`), { code: 'bot/not-found' })
    return { route: clean, spec }
  }

  executableOf(spec) {
    if (spec.profile === true) {
      return this.deps.executableForBase?.(spec.baseRoute)
    }
    return this.deps.executableForBase?.(`local-${spec.id}`)
  }

  // The configuration fingerprint a login round was started against. A profile
  // edited mid-login yields a different fingerprint, and the round's completion
  // must not backfill an identity probed in the old configuration.
  fingerprintOf(spec) {
    return JSON.stringify({
      env: spec.env ?? {},
      profileDir: spec.profileDir ?? null,
      args: spec.args ?? [],
      socketDir: spec.socketDir ?? null,
    })
  }

  // -------------------------------------------------------------------------
  // beginLogin: spawn the official CLI's login flow and stream-parse its
  // output into a sanitized challenge. The per-account lock covers the whole
  // mutation — spawn, and any wait for a previous round's teardown — while
  // read-only status never passes through it.
  async beginLogin(route) {
    const { route: clean, spec } = await this.resolveRoute(route)
    return this.withLock(clean, async () => {
      const existing = this.runs.get(clean)
      if (existing !== undefined && !TERMINAL_STATES.has(existing.state)) {
        return this.snapshotOf(existing)
      }
      // A terminal run's child may still be settling (an expiry kill, a cancel
      // whose wait timed out): the retry never races its tail on the credential
      // store, and a tail that cannot be proven dead blocks the retry outright.
      if (existing !== undefined) {
        const settled = await this.settleRun(existing)
        if (!settled) {
          throw Object.assign(
            new Error('The previous login process did not stop in time; cancel it again before retrying'),
            { code: 'bot/invalid' },
          )
        }
      }
      const adapter = this.adapterFor(spec)
      const args = adapter?.loginArgs(spec)
      if (adapter === undefined || args === undefined) {
        throw Object.assign(
          new Error(`${spec.name} has no guided login flow yet; use its manual sign-in command instead`),
          { code: 'bot/unsupported' },
        )
      }
      if (spec.id === 'grok-cli' && spec.profile === true) {
        const version = this.deps.versionForBase?.(spec.baseRoute)
        if (!grokSocketIsolationAvailable(version)) {
          throw Object.assign(
            new Error(`Signing in to a named Grok account needs Grok ${MIN_GROK_SOCKET_VERSION} or newer; this installation cannot isolate the leader socket a profile depends on`),
            { code: 'bot/unsupported' },
          )
        }
      }
      const executable = this.executableOf(spec)
      if (executable === undefined) throw Object.assign(new Error(`${spec.name} is not installed`), { code: 'bot/not-found' })
      let ptyPython
      if (adapter.loginFlow.pty === true) {
        if (process.platform === 'win32') {
          throw Object.assign(
            new Error(`${spec.name} guided login requires a POSIX terminal; use its manual sign-in command instead`),
            { code: 'bot/unsupported' },
          )
        }
        const envForLookup = cleanEnv({ ...(adapter.loginFlow.extraEnv ?? {}), ...(spec.env ?? {}) })
        ptyPython = (this.deps.findExecutable ?? findExecutable)('python3', { env: envForLookup })
        if (typeof ptyPython !== 'string' || ptyPython === '') {
          throw Object.assign(
            new Error(`${spec.name} guided login requires python3 for terminal input; use its manual sign-in command instead`),
            { code: 'bot/unsupported' },
          )
        }
      }
      if (spec.socketDir !== undefined) ensureSecureSocketDir(spec.socketDir)
      const run = {
        id: `login-${++this.nextRunId}`,
        route: clean,
        spec,
        configFingerprint: this.fingerprintOf(spec),
        adapter,
        executable,
        ptyPython,
        flow: adapter.loginFlow.flow,
        state: 'starting',
        challenge: undefined,
        pendingExpiry: undefined,
        error: undefined,
        startedAt: this.now(),
        expiresAt: this.now() + (this.deps.loginTimeoutMs ?? LOGIN_TIMEOUT_MS),
        done: false,
        cancelled: false,
        verified: undefined,
        lines: [],
        lineBytes: 0,
        outputBytes: 0,
        outputFlooded: false,
        expectCodeLines: 0,
        externalUrl: undefined,
        loopbackUrl: undefined,
        secrets: new Set(),
        releaseHold: undefined,
        settling: undefined,
        settleError: undefined,
      }
      this.runs.set(clean, run)
      this.spawnLogin(run, executable, args)
      return this.snapshotOf(run)
    })
  }

  spawnLogin(run, executable, args) {
    const env = cleanEnv({ ...(run.adapter.loginFlow.extraEnv ?? {}), ...(run.spec.env ?? {}) })
    const processGroup = process.platform !== 'win32'
    let cmd = executable
    let cmdArgs = args
    if (run.adapter.loginFlow.pty === true && typeof run.ptyPython === 'string' && run.ptyPython !== '') {
      cmd = run.ptyPython
      cmdArgs = ['-c', POSIX_PTY_BRIDGE, executable, ...args]
      run.usesPty = true
    }
    let child
    try {
      child = (this.deps.spawnCommand ?? spawnAgent)(cmd, cmdArgs, {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: processGroup,
      })
    } catch {
      this.finishRun(run, { state: 'failed', error: `Could not start ${run.spec.name}` })
      return
    }
    run.child = child
    this.children.add(child)
    const streams = {
      stdout: { decoder: new StringDecoder('utf8'), pending: '' },
      stderr: { decoder: new StringDecoder('utf8'), pending: '' },
    }
    const parse = (stream, chunk) => {
      if (run.done) return
      const io = streams[stream]
      run.outputBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk))
      if (run.outputBytes > MAX_LOGIN_OUTPUT_BYTES && !run.outputFlooded) {
        run.outputFlooded = true
        this.killRun(run)
        this.finishRun(run, { state: 'failed', error: `${run.spec.name} produced unusable login output` })
        return
      }
      io.pending += io.decoder.write(chunk)
      const lines = io.pending.split('\n')
      io.pending = lines.pop() ?? ''
      for (const rawLine of lines) this.parseLine(run, stripAnsi(rawLine).replace(/\r$/, ''))
    }
    child.stdout?.on('data', chunk => parse('stdout', chunk))
    child.stderr?.on('data', chunk => parse('stderr', chunk))
    run.timer = setTimeout(() => this.expireRun(run), Math.max(0, run.expiresAt - this.now()))
    run.timer.unref?.()
    child.once('error', () => {
      if (!run.done) this.finishRun(run, { state: 'failed', error: `${run.spec.name} login could not start` })
    })
    child.once('close', (code, signal) => {
      // Flush partial tails so a URL or code printed without a newline still counts.
      for (const stream of ['stdout', 'stderr']) {
        const io = streams[stream]
        const rest = io.pending + io.decoder.end()
        io.pending = ''
        if (!run.done && rest.trim() !== '') {
          for (const rawLine of rest.split('\n')) this.parseLine(run, stripAnsi(rawLine).replace(/\r$/, ''))
        }
      }
      // The run is not settled when its process closes — it is settled when
      // everything the close started has landed: the probe, the invalidation
      // chain with its rt.save, and the gate bookkeeping. Cancels, logouts
      // and profile mutations MUST wait for this promise after the child is
      // verifiably down, because until it resolves the round can still write
      // back into the identity the mutation is trying to replace (Hiro P1
      // round 3). The promise never rejects: the run's terminal state and
      // run.settleError carry the honest outcome.
      run.settling = this.onLoginClose(run, code, signal).then(
        () => undefined,
        (error) => {
          run.settleError = error
          this.deps.warn?.('ds-bot: login close settlement failed: %s', error)
        },
      )
      void run.settling.then(() => {
        // run.child is intentionally NOT cleared: a cancel/logout/retry may
        // still need the process handle (and on POSIX its process-group id)
        // after close. What leaves the disposal set is what is verifiably
        // over: a POSIX leader whose process group still lives stays in it —
        // host shutdown then re-attacks the group and counts it honestly
        // instead of losing sight of a credential-writing stray.
        if (process.platform === 'win32' || !processGroupAlive(child.pid)) this.children.delete(child)
      })
    })
  }

  parseLine(run, line) {
    if (run.done) return
    const trimmed = line.trim()
    if (trimmed === '') return
    if (run.lineBytes + trimmed.length <= 64 * 1024 && trimmed.length <= MAX_LOGIN_LINE_LENGTH) {
      run.lineBytes += trimmed.length
      run.lines.push(trimmed)
      if (run.lines.length > 200) {
        const dropped = run.lines.shift()
        run.lineBytes -= dropped.length
      }
    }
    // Only URLs on the CLI's documented authorization host (or its loopback
    // listener) may become a challenge. The first validated one wins; a
    // loopback HTTP page fills in only until an external URL appears.
    for (const found of scanLoginUrls(trimmed, run.adapter.loginFlow.authHosts)) {
      if (found.loopback) {
        run.loopbackUrl ??= found.url
      } else {
        run.externalUrl ??= found.url
      }
    }
    const url = run.externalUrl ?? run.loopbackUrl
    if (url !== undefined && run.challenge === undefined) {
      run.challenge = {
        flow: run.flow,
        url,
        userCode: run.pendingUserCode,
        expiresAt: run.pendingExpiry,
        acceptsCode: run.adapter.loginFlow.acceptsCode,
        state: 'waiting',
      }
    } else if (url !== undefined && run.challenge !== undefined && run.challenge.url !== url) {
      run.challenge.url = url
    }
    // Challenge fields assemble independently of print order: a CLI that
    // announces the expiry or the user code before its URL must not crash the
    // parser nor lose the field. Device user codes come from explicit
    // "enter the code: XXXX" lines, or a bare token right after an
    // "enter the code" instruction (Codex prints it on its own line).
    const setUserCode = (value) => {
      run.pendingUserCode = value
      if (run.challenge !== undefined) run.challenge.userCode = value
    }
    if (run.pendingUserCode === undefined) {
      for (const pattern of USER_CODE_PATTERNS) {
        const match = pattern.exec(trimmed)
        if (match !== null) {
          setUserCode(match[1])
          break
        }
      }
      if (run.pendingUserCode === undefined) {
        if (EXPECT_CODE_PROMPT_RE.test(trimmed)) run.expectCodeLines = 2
        else if (run.expectCodeLines > 0) {
          run.expectCodeLines -= 1
          if (BARE_TOKEN_RE.test(trimmed)) setUserCode(trimmed)
        }
      }
    }
    if (run.pendingExpiry === undefined) {
      const expires = EXPIRES_RE.exec(trimmed)
      if (expires !== null) {
        const amount = Number(expires[1])
        const unit = expires[2].toLowerCase()
        const ms = unit.startsWith('hour') ? amount * 3_600_000 : unit.startsWith('min') ? amount * 60_000 : amount * 1_000
        if (ms > 0) {
          run.pendingExpiry = this.now() + ms
          if (run.challenge !== undefined) run.challenge.expiresAt = run.pendingExpiry
        }
      }
    }
    if (run.challenge !== undefined && run.state === 'starting') run.state = 'waiting'
  }

  expireRun(run) {
    if (run.done) return
    const state = run.challenge !== undefined ? 'expired' : 'failed'
    const error = run.challenge !== undefined
      ? 'The login challenge expired before it was completed'
      : `${run.spec.name} produced no login challenge in time`
    this.killRun(run)
    this.finishRun(run, { state, error })
  }

  killRun(run) {
    if (run.child !== undefined) {
      try {
        terminateChild(run.child, { processGroup: process.platform !== 'win32' })
      } catch {}
    }
  }

  // Waits for the run to be fully over: the directly spawned child verifiably
  // down AND the close-started work — probe, invalidation with its
  // persistence, gate bookkeeping — landed. A cancel, a logout that preempts
  // a login, a retry or a profile mutation never races either tail on the
  // credential store, and never mutates configuration underneath an
  // invalidation that is still in flight (Hiro round-3 P1). True only with
  // proof of both; false means the budget expired with something unproven,
  // and the caller must fail rather than proceed. The invalidation is never
  // interrupted by this wait: it is awaited, not cancelled.
  async settleRun(run, timeoutMs = 30_000) {
    let childSettled = true
    if (run.child !== undefined) {
      childSettled = await this.awaitChildSettled(run.child)
    }
    let settlingLanded = true
    if (run.settling !== undefined) {
      let timer
      settlingLanded = await Promise.race([
        run.settling.then(() => true),
        new Promise(resolve => {
          // Keep this explicitly-awaited race timer ref'd for Node 22 and clear it
          // as soon as settlement resolves so it never delays process exit.
          timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs))
        }),
      ]).finally(() => {
        clearTimeout(timer)
      })
    }
    return childSettled && settlingLanded
  }

  finishRun(run, { state, error, verified } = {}) {
    if (run.done) return
    run.done = true
    clearTimeout(run.timer)
    run.state = state
    run.error = error
    if (verified !== undefined) run.verified = verified
    run.endedAt = this.now()
    // The child reference intentionally survives the finish: the process may
    // still be settling after an expiry or cancel kill, and a following begin
    // or logout must be able to wait for it. The close handler is what drops
    // the reference.
    if (run.challenge !== undefined) run.challenge.state = state
    this.scheduleLinger(run)
  }

  // Terminal snapshots linger briefly for the polling UI, then drop to idle.
  // A run whose child (or, on POSIX, its process group) is still alive never
  // drops: the run record is the ONLY recovery entry — it is what lets a
  // cancel or a retry wait for the process instead of starting a second CLI
  // over the same credential store. The timer reschedules instead; a child
  // that truly never exits already failed every settle against it.
  scheduleLinger(run) {
    const timer = setTimeout(() => {
      if (this.runs.get(run.route) !== run || !run.done) return
      const child = run.child
      const alive = child !== undefined && (
        (child.exitCode == null && child.signalCode == null)
        || (process.platform !== 'win32' && processGroupAlive(child.pid))
      )
      if (alive) {
        this.scheduleLinger(run)
        return
      }
      this.runs.delete(run.route)
    }, LOGIN_LINGER_MS)
    timer.unref?.()
  }

  async onLoginClose(run, code, signal) {
    // A round already terminal (expired, flooded, failed) keeps its business
    // outcome no matter how the process exits — but a LATE exit 0 is still
    // the CLI's word that credentials may have landed on disk: the session
    // cleanup is a security requirement of the process, not a branch of the
    // state machine, and must not be skipped just because the run is done.
    // The invalidation chain is per-route and idempotent, so a round whose
    // close simply raced its own terminal state repeats nothing harmful.
    if (run.done && code !== 0) return
    // The process is gone: the login-timeout timer no longer applies, and it
    // must not fire mid-invalidation and flip a successful round to failed.
    clearTimeout(run.timer)
    // POSIX cleanup of the process group this login's spawn created: a leader
    // that exited first leaves the group untargetable by terminateChild, so
    // its strays are signalled once, here. This is a nudge, not a gate — the
    // round's completion never waits on descendants, and on Windows anything
    // taskkill /T cannot reach (detached offspring, the system browser,
    // credential services) is not owned by this login by design.
    if (run.child !== undefined && process.platform !== 'win32' && processGroupAlive(run.child.pid)) {
      signalProcessGroup(run.child.pid, 'SIGTERM')
    }
    // A cancelled round only skips verification when the CLI confirms nothing
    // was written. exit 0 means the credentials may already be on disk — the
    // kill can land after the CLI's final write — so the probe and the
    // invalidation still run; what the cancel suppresses is the signed-in
    // backfill and the terminal spelling, never the session cleanup.
    if (run.cancelled && code !== 0) {
      this.finishRun(run, { state: 'cancelled' })
      return
    }
    if (code === 0) {
      // exit 0 is the CLI's own word; the account on disk may have changed this
      // very moment, so the route is gated before anything else: no model
      // session crosses into the old identity's threads while verification,
      // process teardown and session cleanup run. The hold releases only after
      // invalidation has persisted — or immediately when the round fails.
      if (!this.disposed && typeof this.deps.holdRoute === 'function' && run.releaseHold === undefined) {
        run.releaseHold = this.deps.holdRoute(run.route)
      }
      const releaseHold = () => {
        const release = run.releaseHold
        run.releaseHold = undefined
        if (typeof release === 'function') release()
      }
      try {
        // Verify what the CLI persisted with the same probe the inventory
        // uses. Only a definitive signed-out answer contradicts exit 0 — file
        // probes answer null when they cannot tell — and the contradiction
        // FINALIZES the round below; it never skips the cleanup, because
        // exit 0 means the CLI may have written credentials no matter what
        // the probe says afterwards.
        const probe = await this.probeSignIn(run).catch(() => null)
        // A profile edited or removed mid-login invalidates the round: the
        // probe answered about the OLD configuration, so nothing it says may
        // backfill the new one — and a round that no longer matches the
        // current configuration can never publish complete. The sessions of
        // the route are still dropped either way.
        const currentSpec = await this.specForRoute(run.route).catch(() => undefined)
        const sameConfig = currentSpec !== undefined && this.fingerprintOf(currentSpec) === run.configFingerprint
        if (this.disposed) return
        // exit 0 plus the absence of a definitive contradiction establishes the
        // sign-in. The invalidation runs even when a cancel or logout arrived
        // while the probe was in flight — and even when the round already
        // reached a terminal state — because the CLI already WROTE the
        // credentials before exiting: dropping the route's old sessions is a
        // security requirement, not a login outcome. What a cancel suppresses
        // is only the signed-in backfill: the user asked the round to never
        // happen, so the account row must not flip to signed-in behind their
        // back. Session teardown and persistence complete BEFORE the round
        // publishes its terminal state. A cleanup that never persisted is a
        // FAILED login — never a completed one: the gate stays parked on the
        // route, and the next login or logout is what retries the cleanup.
        let cleanupError = null
        try {
          await this.invalidateIdentity(run.route, { signedIn: sameConfig && !run.cancelled && !run.done && probe !== false ? true : undefined })
        } catch (error) {
          cleanupError = error
        }
        if (cleanupError !== null) {
          this.deps.warn?.('ds-bot: account invalidation failed: %s', cleanupError)
          if (run.releaseHold !== undefined) {
            this.deferRelease(run.route, run.releaseHold)
            run.releaseHold = undefined
          }
          this.finishRun(run, { state: 'failed', error: `${run.spec.name} signed in, but its session cleanup could not be saved; retry the login` })
          return
        }
        // Everything below only decides the terminal spelling — the cleanup
        // above has already landed. A round that was already terminal (a late
        // close) keeps exactly the state it had: exit 0 never flips it, and
        // the invalidation it just ran is invisible bookkeeping.
        if (run.done) return
        if (run.cancelled) {
          this.finishRun(run, { state: 'cancelled' })
          return
        }
        if (probe === false) {
          this.finishRun(run, { state: 'failed', error: `${run.spec.name} reported success but no sign-in was found` })
          return
        }
        if (!sameConfig) {
          // The login's configuration stopped existing mid-round: completing
          // it would sign the account row in under a configuration the round
          // never ran against, and its probe evidence describes the old one.
          this.finishRun(run, { state: 'failed', error: `${run.spec.name} login finished under an outdated configuration; retry the login` })
          return
        }
        this.finishRun(run, { state: 'completed', verified: probe })
        this.statusCache.delete(run.route)
        this.identityCache.delete(run.route)
        return
      } finally {
        releaseHold()
      }
    }
    // Failure details never echo the CLI raw: lines were captured trimmed and
    // length-capped, and the tail is stripped of URLs, tokens, JSON credentials
    // and any authorization code the user pasted into this run.
    const detail = tail(run.lines.slice(-8).join(' · '), 400, { secrets: [...run.secrets] })
    const why = signal !== null ? ` (${signal})` : code !== null ? ` (exit ${code})` : ''
    this.finishRun(run, { state: 'failed', error: `${run.spec.name} login failed${why}${detail !== '' ? `: ${detail}` : ''}` })
  }

  probeSignIn(run) {
    const platform = this.deps.platform ?? process.platform
    const check = signedInFor(run.spec, run.executable, { platform })
    if (check === undefined) return Promise.resolve(null)
    const probe = this.deps.probeSignIn ?? probeSignIn
    return probe(run.executable, withoutCodexCustomProvider(check), {
      extraEnv: run.spec.env,
      isolated: run.spec.profile === true,
      platform,
    })
  }

  specForRoute(route) {
    return Promise.resolve(this.deps.specForRoute(route))
  }

  // The identity behind this route changed (fresh login or logout): live CLI
  // processes close and every persisted CLI session of the route — private,
  // group, task, Classic and restorable archived alike — is dropped so the new
  // account never continues the previous account's threads. Invalidations of
  // one route serialize in the order they were raised: a login completing and
  // a logout racing it can never interleave their teardowns, and the later
  // requester's outcome is the one that persists last.
  async invalidateIdentity(route, outcome) {
    const prev = this.invalidationChains.get(route) ?? Promise.resolve()
    const chained = prev.catch(() => {}).then(async () => {
      if (this.disposed || typeof this.deps.invalidateRoute !== 'function') return
      // A failure REJECTS: no caller may declare its identity change complete
      // when the cleanup never persisted. The chain itself survives because
      // the next link catches the previous rejection before running.
      await this.deps.invalidateRoute(route, outcome)
    })
    this.invalidationChains.set(route, chained)
    // `.finally` would mint a second promise that inherits the rejection with
    // no handler — an unhandled rejection that kills the host process. A plain
    // then with both branches drops the chain entry without one.
    const cleanup = () => {
      if (this.invalidationChains.get(route) === chained) this.invalidationChains.delete(route)
    }
    void chained.then(cleanup, cleanup)
    await chained
    // Persistence proven: every hold a previous failed cleanup parked on this
    // route may finally release — this successful pass supersedes them.
    const pending = this.pendingReleases.get(route)
    if (pending !== undefined) {
      this.pendingReleases.delete(route)
      for (const release of pending) {
        try { release() } catch {}
      }
    }
  }

  // A failed invalidation does not release its route gate — the gate is what
  // stands between new sessions and the old identity's persisted threads while
  // the cleanup is unproven. The hold is parked here instead, and the FIRST
  // successful invalidation of the route releases every parked hold. Until
  // then the route stays closed to new model sessions: failing closed, not
  // deadlocked — the next login or logout attempt is the retry path.
  deferRelease(route, release) {
    if (typeof release !== 'function') return
    let pending = this.pendingReleases.get(route)
    if (pending === undefined) {
      pending = []
      this.pendingReleases.set(route, pending)
    }
    pending.push(release)
  }

  // Retries the parked cleanup of a route whose invalidation never persisted.
  // Serialized behind any in-flight pass, and idempotent: healing twice saves
  // the same teardown twice, which is the invariant cleanup work itself, not
  // a duplicate business outcome. Resolves 'healed' when the pass persisted
  // (or nothing was parked and there was nothing to do), REJECTS when the
  // cleanup cannot be saved again — callers must not proceed with their own
  // mutation then, because the memory/disk baseline the mutation rolls back
  // to is only trustworthy once the heal landed.
  async healRoute(route) {
    if (!this.pendingReleases.has(route)) return 'nothing'
    await this.invalidateIdentity(route, {})
    return 'healed'
  }

  // The wire shape the UI renders is flat and uses the frozen terminal
  // spelling: challenge fields sit directly on the status payload, and a
  // finished login reads `complete`. Internal bookkeeping keeps its own
  // names; the conversion happens exactly here.
  snapshotOf(run) {
    const snapshot = {
      route: run.route,
      state: run.state === 'completed' ? 'complete' : run.state,
      flow: run.flow,
      runId: run.id,
    }
    if (run.challenge !== undefined) {
      if (run.challenge.url !== undefined) snapshot.url = run.challenge.url
      if (run.challenge.userCode !== undefined) snapshot.userCode = run.challenge.userCode
      if (run.challenge.expiresAt !== undefined) snapshot.expiresAt = run.challenge.expiresAt
      snapshot.acceptsCode = run.challenge.acceptsCode
    }
    if (run.error !== undefined) snapshot.error = run.error
    if (run.verified !== undefined) snapshot.verified = run.verified
    snapshot.startedAt = run.startedAt
    if (run.endedAt !== undefined) snapshot.endedAt = run.endedAt
    return snapshot
  }

  async loginStatus(route) {
    const { route: clean } = await this.resolveRoute(route)
    const run = this.runs.get(clean)
    if (run === undefined) return { route: clean, state: 'idle' }
    return this.snapshotOf(run)
  }

  // Cancellation and cleanup must work even for a route whose profile was just
  // removed: the in-memory run is the only handle left, and resolveRoute's
  // spec requirement would make cleanup impossible exactly when it is needed
  // most. Only the route string is canonicalized here; anything that needs the
  // spec still goes through resolveRoute.
  async resolveRouteLenient(route) {
    if (this.disposed) throw Object.assign(new Error('the account manager is disposed'), { code: 'bot/invalid' })
    if (typeof route !== 'string' || route.trim() === '') throw Object.assign(new Error('A local agent route is required'), { code: 'bot/invalid' })
    return route.trim()
  }

  async cancelLogin(route) {
    const clean = await this.resolveRouteLenient(route)
    return this.withLock(clean, async () => {
      const run = this.runs.get(clean)
      if (run === undefined) return { route: clean, state: 'idle' }
      if (!TERMINAL_STATES.has(run.state) && !run.done) {
        run.cancelled = true
        this.killRun(run)
      }
      // Every path — live run, expired/failed terminal alike — waits for the
      // child to verifiably die before the cancel reports anything. An expiry
      // already sent the kill; this is where its proof lands. A settle that
      // cannot prove the child dead is a FAILED cancel: the run is kept so
      // the user can retry, and no retry or logout ever races the tail.
      const settled = await this.settleRun(run)
      if (!settled) {
        throw Object.assign(
          new Error('The login process did not stop in time; retry the cancel before continuing'),
          { code: 'bot/invalid' },
        )
      }
      if (!run.done) this.finishRun(run, { state: 'cancelled' })
      return this.snapshotOf(run)
    })
  }

  async submitLoginCode(route, code) {
    const { route: clean } = await this.resolveRoute(route)
    // eslint-disable-next-line no-control-regex
    if (typeof code !== 'string' || code.trim() === '' || code.length > 2048 || /[\x00-\x1f]/.test(code)) {
      throw Object.assign(new Error('A valid authorization code is required'), { code: 'bot/invalid' })
    }
    return this.withLock(clean, async () => {
      const run = this.runs.get(clean)
      if (run === undefined || TERMINAL_STATES.has(run.state) || run.done || run.cancelled === true) {
        throw Object.assign(new Error('No login is waiting for a code on this route'), { code: 'bot/invalid' })
      }
      if (run.state === 'submitting') {
        throw Object.assign(new Error('A code is already being submitted for this login'), { code: 'bot/invalid' })
      }
      if (run.adapter.loginFlow.acceptsCode !== true) {
        throw Object.assign(new Error(`${run.spec.name}'s ${run.flow} login does not accept a pasted code`), { code: 'bot/unsupported' })
      }
      if (run.child === undefined || run.child.exitCode != null || run.child.signalCode != null) {
        throw Object.assign(new Error('The login process is no longer running'), { code: 'bot/invalid' })
      }
      try {
        run.child.stdin.write(`${code.trim()}${run.usesPty ? '\r' : '\n'}`)
      } catch {
        throw Object.assign(new Error(`Could not pass the code to ${run.spec.name}`), { code: 'bot/invalid' })
      }
      // The CLI may echo the pasted authorization code back to stdout; it is
      // collected so the failure diagnostics scrub it verbatim, whatever shape
      // the echo takes.
      run.secrets.add(code.trim())
      run.state = 'submitting'
      return this.snapshotOf(run)
    })
  }

  // Explicit user action only. Never logs out the global CLI account as a side
  // effect of removing a profile; the route decides the exact scope. The route
  // is gated for the whole operation: the identity starts dying the moment the
  // CLI deletes it, so no model session may cross into the old account's
  // threads while the logout runs, and the gate releases only after the
  // session cleanup has persisted (Hiro P1-3).
  async logout(route) {
    const { route: clean, spec } = await this.resolveRoute(route)
    return this.withLock(clean, async () => {
      let release = typeof this.deps.holdRoute === 'function' ? this.deps.holdRoute(clean) : undefined
      try {
        const active = this.runs.get(clean)
        if (active !== undefined && active.child !== undefined) {
          if (!TERMINAL_STATES.has(active.state) && !active.done) {
            active.cancelled = true
            this.killRun(active)
          }
          // The login child must be provably down before the logout child
          // starts: both write the same credential store. A tail that cannot
          // be proven dead aborts the logout — it is retryable, and the gate
          // the finally clause releases only ever covered a no-op.
          const settled = await this.settleRun(active)
          if (!settled) {
            throw Object.assign(
              new Error('The running login process did not stop in time; retry the logout'),
              { code: 'bot/invalid' },
            )
          }
          if (!active.done) this.finishRun(active, { state: 'cancelled' })
        }
        const adapter = this.adapterFor(spec)
        const fileLogout = adapter?.supportsFileLogout(spec) === true
        const args = adapter?.logoutArgs(spec)
        if (adapter === undefined || (!fileLogout && args === undefined)) {
          throw Object.assign(new Error(`${spec.name} has no guided logout; use its manual command instead`), { code: 'bot/unsupported' })
        }
        const executable = this.executableOf(spec)
        if (executable === undefined) throw Object.assign(new Error(`${spec.name} is not installed`), { code: 'bot/not-found' })
        const customProviderRoute = isCodexCustomProviderCheck(signedInFor(spec, executable))
        let result = { ok: true, timedOut: false }
        if (fileLogout) {
          removeAntigravityProfileTokens(spec.profileDir)
        } else {
          if (spec.socketDir !== undefined) ensureSecureSocketDir(spec.socketDir)
          const launch = launchOf(executable, args)
          result = await runProbeCommand(launch.file, launch.args, {
            env: cleanEnv(spec.env ?? {}),
            timeoutMs: 15_000,
            spawnOptions: { ...launch.options, windowsHide: true },
          })
          if (result.timedOut) {
            throw Object.assign(new Error(`${spec.name} logout timed out`), { code: 'bot/invalid' })
          }
        }
        const probe = await this.probeSignIn({ spec, executable }).catch(() => null)
        if (probe === true) {
          throw Object.assign(new Error(`${spec.name} still reports signed in after logout`), { code: 'bot/invalid' })
        }
        if (!result.ok && probe !== false) {
          // The CLI's own output never surfaces in the failure: it is not a
          // trusted channel, and a credential store error needs no echo.
          throw Object.assign(new Error(`${spec.name} logout failed`), { code: 'bot/invalid' })
        }
        this.statusCache.delete(clean)
        this.identityCache.delete(clean)
        // Identity is gone even when the directory is unchanged: the route's
        // CLI threads belong to the previous account and must never be
        // continued. Invalidation completes before the gate releases; a cleanup
        // that never persisted fails the logout honestly — the gate stays
        // parked, and the retry of any login or logout finishes the job.
        try {
          await this.invalidateIdentity(clean, { signedIn: customProviderRoute ? undefined : false })
        } catch (error) {
          this.deps.warn?.('ds-bot: account invalidation failed: %s', error)
          if (release !== undefined) {
            this.deferRelease(clean, release)
            release = undefined
          }
          throw Object.assign(
            new Error(`${spec.name} signed out, but its session cleanup could not be saved; retry the logout`),
            { code: 'bot/invalid' },
          )
        }
        return { route: clean, ok: true, verified: probe === false }
      } finally {
        if (typeof release === 'function') release()
      }
    })
  }

  clearIdentityCache(route) {
    if (route === undefined) {
      this.identityCache.clear()
      return
    }
    this.identityCache.delete(route)
  }

  // Non-secret account identity (email/username + plan) for a signed-in route.
  // Reads local credential metadata first (zero subprocess) and falls back to
  // the CLI's official status command with a short per-route cache.
  async readAccountIdentity(route, { spec: providedSpec, executable: providedExecutable, force = false } = {}) {
    if (this.disposed) return { accountLabel: null, plan: null }
    const clean = typeof route === 'string' ? route.trim() : ''
    if (clean === '') return { accountLabel: null, plan: null }
    if (!force) {
      const cached = this.identityCache.get(clean)
      const ttl = cached?.retry === true ? IDENTITY_RETRY_TTL_MS : IDENTITY_TTL_MS
      if (cached !== undefined && this.now() - cached.at < ttl) {
        return { accountLabel: cached.accountLabel, plan: cached.plan }
      }
      const inflight = this.identityInflight.get(clean)
      if (inflight !== undefined) return inflight
    }
    const spec = providedSpec ?? this.deps.specForRoute(clean)
    if (spec === undefined) return { accountLabel: null, plan: null }
    const executable = providedExecutable ?? this.executableOf(spec)
    const run = (async () => {
      const fromFile = readFileAccountIdentity(spec)
      if (fromFile.accountLabel !== null || fromFile.plan !== null) {
        this.identityCache.set(clean, { at: this.now(), ...fromFile })
        return fromFile
      }
      const statusArgs = this.adapterFor(spec)?.loginFlow?.statusArgs
      if (executable !== undefined && Array.isArray(statusArgs)) {
        const launch = launchOf(executable, statusArgs)
        const result = await runProbeCommand(launch.file, launch.args, {
          env: cleanEnv(spec.env ?? {}),
          timeoutMs: 8_000,
          spawnOptions: { ...launch.options, windowsHide: true },
        }).catch(() => null)
        if (result?.ok) {
          const parsed = extractAccountIdentity(spec.id, `${result.stdout}\n${result.stderr}`)
          this.identityCache.set(clean, { at: this.now(), ...parsed })
          return parsed
        }
        const retryEmpty = { accountLabel: null, plan: null }
        this.identityCache.set(clean, { at: this.now(), retry: true, ...retryEmpty })
        return retryEmpty
      }
      const empty = { accountLabel: null, plan: null }
      this.identityCache.set(clean, { at: this.now(), ...empty })
      return empty
    })()
    this.identityInflight.set(clean, run)
    const clear = () => {
      if (this.identityInflight.get(clean) === run) this.identityInflight.delete(clean)
    }
    void run.then(clear, clear)
    return run
  }

  // Login state of the account behind a route, reusing the inventory probe with
  // a short cache. `unknown` means the check cannot tell — never a guess.
  async readLoginStatus(route, { force = false } = {}) {
    const { route: clean, spec } = await this.resolveRoute(route)
    const cached = this.statusCache.get(clean)
    if (!force && cached !== undefined && this.now() - cached.at < LOGIN_STATUS_TTL_MS) return { ...cached.view, cached: true }
    const executable = this.executableOf(spec)
    const base = {
      state: 'unknown',
      accountLabel: null,
      plan: null,
      checkedAt: this.now(),
      available: executable !== undefined,
    }
    if (executable === undefined) {
      return { ...base, state: 'unavailable', error: `${spec.name} is not installed` }
    }
    const probe = await this.probeSignIn({ spec, executable }).catch(() => null)
    const view = {
      ...base,
      state: probe === true ? 'signed-in' : probe === false ? 'signed-out' : 'unknown',
    }
    if (view.state === 'signed-in') {
      const identity = await this.readAccountIdentity(clean, { spec, executable, force }).catch(() => ({ accountLabel: null, plan: null }))
      view.accountLabel = identity.accountLabel
      view.plan = identity.plan
    }
    this.statusCache.set(clean, { at: this.now(), view })
    return view
  }
}
