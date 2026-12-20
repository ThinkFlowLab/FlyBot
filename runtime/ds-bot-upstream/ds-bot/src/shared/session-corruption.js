// Shared corruption detection and offline repair command helpers for host, CLI, and client.
// Kept dependency-free so both Node host/CLI modules and browser bundles can import it.

export const OFFLINE_REPAIR_DOCS_URL = 'https://github.com/Fei-Craft/DS-Bot/blob/main/docs/known-issues.md#a-bot-session-will-not-open-toolresult-is-outside-an-open-turn-or-out-of-step-orphan-toolresult'
export const OFFLINE_REPAIR_DSH_VERSION = '0.2.2-rc.5'
export const OFFLINE_REPAIR_CORDIS_VERSION = '4.1.0'
export const REMOTE_CORRUPT_SESSION_MESSAGE = 'This session log is corrupt and quarantined read-only on your computer. Open DS Bot on your computer to view offline recovery instructions.'

const CATALOG_PACKAGE = '@deepseek-ai/dsh-session-format-catalog'
const DSH_REPAIR_PACKAGES = Object.freeze([
  '@deepseek-ai/dsh-error',
  '@deepseek-ai/dsh-scope',
  '@deepseek-ai/dsh-session',
  CATALOG_PACKAGE,
])

export const OFFLINE_REPAIR_PACKAGES = Object.freeze([
  'ds-bot',
  `@deepseek-ai/cordis@${OFFLINE_REPAIR_CORDIS_VERSION}`,
  ...DSH_REPAIR_PACKAGES.map(name => `${name}@${OFFLINE_REPAIR_DSH_VERSION}`),
])

const CORRUPT_MESSAGE_RE = /\bis corrupt\b|\bcorrupt session log\b|\bcorrupt Zstandard session log\b|\bSessionFormatError\b|\btool\/result is outside an open turn\b|\btool\/result does not match an open turn and step\b|\bleaves unresolved tool call\b|\bhas seq gap\b/i
const CONTROL_CHAR_RE = /[\p{Cc}\p{Cf}]/u

/**
 * Detect DSH persistence / format corruption errors across live Error instances
 * and serialized RemoteError / OpenError payloads.
 */
export function isCorruptSessionError(error) {
  if (error === undefined || error === null) return false
  if (error.name === 'SessionPersistenceCorruptionError' || error.name === 'SessionFormatError') return true
  if (error.code === 'session/log_unreadable' || error.code === 'SESSION_DATA_CORRUPT' || error.code === 'bot/session-corrupt') return true
  const message = String(error?.message ?? error)
  return CORRUPT_MESSAGE_RE.test(message)
}

export function hasUnsafeControlChars(value) {
  return typeof value !== 'string' || CONTROL_CHAR_RE.test(value)
}

export function shellForPlatform(platform) {
  return platform === 'win32' ? 'powershell' : 'posix'
}

// PowerShell treats ASCII apostrophe and Unicode curly/low single quotes as
// interchangeable single-quote delimiters inside single-quoted literals.
const POWERSHELL_SINGLE_QUOTE_RE = /['\u2018\u2019\u201a\u201b]/g

export function quoteShellArg(value, shell = 'posix') {
  const text = String(value)
  if (shell === 'powershell') return `'${text.replace(POWERSHELL_SINGLE_QUOTE_RE, '$&$&')}'`
  return `'${text.replaceAll("'", "'\\''")}'`
}

/**
 * Build a directly runnable offline `npm exec` command for `ds-bot repair-session`,
 * properly quoted for POSIX shells (`darwin`/`linux`) or PowerShell (`win32`).
 * Returns `null` if any path contains unsafe Unicode control/format characters.
 */
export function buildOfflineRepairCommand({ args = [], paths = [], platform = 'posix' } = {}) {
  const shell = platform === 'powershell' || platform === 'win32' ? 'powershell' : 'posix'
  const cleanPaths = paths.map(value => String(value))
  if (cleanPaths.some(path => path.length === 0 || hasUnsafeControlChars(path))) return null
  const quotedPaths = cleanPaths.map(path => quoteShellArg(path, shell))
  const command = [
    'npm exec --legacy-peer-deps',
    ...OFFLINE_REPAIR_PACKAGES.map(name => `--package=${name}`),
    '-- ds-bot repair-session',
    ...args,
    ...quotedPaths,
  ].join(' ')
  return { shell, command }
}

/**
 * Build offline check, in-place repair (with verified backup), and copy repair commands
 * for a quarantined session log path.
 */
export function buildSessionRecoveryCommands(logPath, { platform = 'posix' } = {}) {
  const shell = shellForPlatform(platform)
  const hasUsablePath = typeof logPath === 'string' && logPath.length > 0 && !hasUnsafeControlChars(logPath)
  if (!hasUsablePath) {
    const checkFallback = buildOfflineRepairCommand({ args: ['--check'], paths: ['<session.v4.jsonl.zstd>'], platform })
    const repairFallback = buildOfflineRepairCommand({ args: ['--in-place'], paths: ['<session.v4.jsonl.zstd>'], platform })
    const copyFallback = buildOfflineRepairCommand({ paths: ['<session.v4.jsonl.zstd>', '<session.v4.jsonl.zstd>.repaired'], platform })
    return {
      shell,
      hasPath: false,
      checkCommand: checkFallback?.command ?? 'ds-bot repair-session --check <session.v4.jsonl.zstd>',
      repairCommand: repairFallback?.command ?? 'ds-bot repair-session --in-place <session.v4.jsonl.zstd>',
      recoveryCommand: copyFallback?.command ?? 'ds-bot repair-session <session.v4.jsonl.zstd> <session.v4.jsonl.zstd>.repaired',
      docsUrl: OFFLINE_REPAIR_DOCS_URL,
    }
  }
  const check = buildOfflineRepairCommand({ args: ['--check'], paths: [logPath], platform })
  const repair = buildOfflineRepairCommand({ args: ['--in-place'], paths: [logPath], platform })
  const copy = buildOfflineRepairCommand({ paths: [logPath, `${logPath}.repaired`], platform })
  return {
    shell,
    hasPath: true,
    checkCommand: check.command,
    repairCommand: repair.command,
    recoveryCommand: copy.command,
    docsUrl: OFFLINE_REPAIR_DOCS_URL,
  }
}
