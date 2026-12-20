// SQLite coordination ledger for DS Bot: works, calls, inbox, waits, and ready.
//
// Owns scheduling truth without duplicating full chat logs or tool output bodies.
// Uses Node 24's built-in `node:sqlite` (WAL mode on Unix/macOS; DELETE journal mode on Windows
// to avoid sidecar `-shm`/`-wal` file-locking conflicts): a single state.lock holder writes
// atomically via BEGIN IMMEDIATE transactions, while secondary windows open the same
// file with `{ readonly: true }` and never take write locks or mutate state.
import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync, statSync, unlinkSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { homeLock, processStartDefault } from './home-lock.js'
import { terminalWorkResultText } from './work-result.js'

const activeRecoveryLocks = new Set()
let cachedOwnProcessStart
let ownProcessStartResolved = false
const recoveryProcessStart = (platform, targetPid) => {
  if (platform === process.platform && targetPid === process.pid) {
    if (!ownProcessStartResolved) {
      const start = processStartDefault(platform, targetPid)
      if (typeof start === 'string') {
        cachedOwnProcessStart = start
        ownProcessStartResolved = true
      }
      return start
    }
    return cachedOwnProcessStart
  }
  return processStartDefault(platform, targetPid)
}

export const SCHEMA_VERSION = 4

const IS_WINDOWS = process.platform === 'win32'

const TRANSIENT_FAILURE_CODES = new Set([
  'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED',
  'EMPTY_RESPONSE', 'INVALID_TOOL_ARGUMENTS', 'MALFORMED_RESPONSE', 'LOCAL_AGENT_BUSY',
])
const TRANSIENT_HTTP_STATUSES = new Set([429, 500, 502, 503, 504, 529])
const TRANSIENT_CAPACITY_MESSAGE = /(?:overloaded|at capacity)/i
const BLOCKING_FAILURE_CODES = new Set([
  'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH', 'QUOTA', 'ACCOUNT_QUOTA',
  'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_TOKEN_INVALID',
  'LOCAL_AGENT_MISSING', 'LOCAL_AGENT_SIGNIN', 'LOCAL_AGENT_QUOTA', 'LOCAL_AGENT_EXIT', 'LOCAL_AGENT_ERROR',
])
const PERMANENT_FAILURE_CODES = new Set([
  'BAD_REQUEST', 'INVALID_REQUEST', 'INVALID_MODEL', 'UNKNOWN_MODEL', 'NO_ADAPTER',
  'MODEL_UNSUPPORTED', 'UNSUPPORTED_CONTENT', 'UNSUPPORTED_OPTION', 'INVALID_CONFIG',
  'CONTENT_POLICY', 'CONTENT_REFUSED', 'INPUT_CONTENT_BLOCKED', 'IMAGE_REQUEST_TOO_LARGE', 'REQUEST_TOO_LARGE',
  'TOOL_HISTORY_INVALID', 'HOSTED_ENGINE_ROUTE',
])
const PERMANENT_HTTP_STATUSES = new Set([400, 401, 402, 403, 404, 422])
const PERMANENT_FAILURE_MESSAGE = /(?:insufficient[_ -]?quota|billing|invalid[_ -]?api[_ -]?key|invalid model)/i

const httpStatusOfFailure = (failure) => {
  if (Number.isInteger(failure?.status)) return failure.status
  const matched = /^HTTP_(\d{3})$/.exec(failure?.code ?? '')
  return matched === null ? undefined : Number(matched[1])
}

const failureTextOf = failure => [
  failure?.code,
  failure?.message,
  failure?.type,
  failure?.error?.code,
  failure?.error?.message,
  failure?.details?.type,
  failure?.details?.error?.type,
  failure?.details?.error?.message,
].filter(value => typeof value === 'string' && value !== '').join('\n')

export const isPermanentTurnFailure = (failure) => {
  const code = failure?.code
  if (typeof code === 'string' && PERMANENT_FAILURE_CODES.has(code)) return true
  if (PERMANENT_HTTP_STATUSES.has(httpStatusOfFailure(failure))) return true
  return PERMANENT_FAILURE_MESSAGE.test(failureTextOf(failure))
}

export const isTransientTurnFailure = (failure) => {
  const code = failure?.code
  if (typeof code !== 'string' || code === '' || BLOCKING_FAILURE_CODES.has(code) || code === 'CONTEXT_WINDOW_EXCEEDED') return false
  if (isPermanentTurnFailure(failure)) return false
  if (TRANSIENT_FAILURE_CODES.has(code) || TRANSIENT_HTTP_STATUSES.has(httpStatusOfFailure(failure))) return true
  return TRANSIENT_CAPACITY_MESSAGE.test(failure?.message ?? '')
}

function failedDeliveryVerificationPause(deliveryStatus, failure, fallbackDeliveryKey) {
  if (deliveryStatus?.consumed !== true) return null
  const rawToolCount = Number.isFinite(deliveryStatus.toolCalls)
    ? deliveryStatus.toolCalls
    : (Number.isFinite(deliveryStatus.toolCount) ? deliveryStatus.toolCount : undefined)
  const toolCalls = rawToolCount !== undefined ? Math.max(0, Math.trunc(rawToolCount)) : undefined
  const interruptedTools = Array.isArray(deliveryStatus.interruptedTools) ? deliveryStatus.interruptedTools : []
  const transient = isTransientTurnFailure(failure)
  if (!(transient && toolCalls !== 0) && interruptedTools.length === 0) return null
  const toolNames = Array.isArray(deliveryStatus.toolNames) && deliveryStatus.toolNames.length > 0
    ? deliveryStatus.toolNames.slice(0, 20)
    : interruptedTools.slice(0, 20)
  return {
    reason: interruptedTools.length > 0 && !transient
      ? 'failed_with_interrupted_tools'
      : 'transient_failure_after_tool_execution',
    detail: {
      failure,
      toolCalls: toolCalls ?? null,
      toolNames,
      ...(interruptedTools.length > 0 ? { interruptedTools } : {}),
      evidence: toolCalls === undefined ? 'unavailable' : 'turn_tool_calls',
      inputCommitted: true,
      deliveryKey: deliveryStatus.idempotencyKey ?? fallbackDeliveryKey ?? null,
      message: 'Turn failed after tool execution (or tool evidence is unavailable); verify before resuming so side effects are not duplicated',
    },
  }
}
const CRITICAL_CORRUPT_SUFFIXES = ['', '-wal', '-journal']
const ALL_CORRUPT_SUFFIXES = ['', '-wal', '-shm', '-journal']
// Only SQLite's own words mean damage. A `CoordinationError` we raised ourselves is a verdict, not
// a symptom — its message can carry a file path, and a profile folder called `corrupt-backup` would
// otherwise read as a damaged database and get the whole file replaced.
const isCorruptSqliteError = error =>
  !(error instanceof CoordinationError)
  && /malformed|not a database|corrupt|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(String(error?.message ?? error))
// A database written by a newer DS Bot cannot be read by this one: the schema only moves forward.
// Say so where the reader can act on it — the schema number alone leaves them stuck.
const schemaNewerMessage = (version, dbPath) => [
  `Coordination database ${dbPath} was written by a newer DS Bot (schema version ${version}; this one supports ${SCHEMA_VERSION}).`,
  `Run the DS Bot version that wrote it, or upgrade to the latest one. Otherwise stop DS Bot and move ${basename(dbPath)} aside — together with its -wal, -shm and -journal files if they exist — then start again.`,
  'Moving them aside loses coordination history (works, calls, queues); Bots, chats and settings stay. Nothing is deleted automatically.',
].join(' ')
const isFatalCorruptError = error =>
  error instanceof CoordinationError
  && (error.code === 'coordination/corrupt_backup_failed' || error.code === 'coordination/corrupt_reset_failed')

const LEGACY_V2_TABLES_SQL = `
  DROP TABLE IF EXISTS obligations;
  DROP TABLE IF EXISTS deliveries;
  DROP TABLE IF EXISTS active_turns;
  DROP TABLE IF EXISTS silent_notes;
  DROP TABLE IF EXISTS terminal_markers;
  DROP TABLE IF EXISTS meta;
`

export const WORK_KINDS = Object.freeze(['foreground', 'task', 'room_work'])
export const WORK_STATUSES = Object.freeze([
  'idle',
  'queued',
  'running',
  'waiting',
  'paused',
  'needs_verification',
  'stopping',
  'done',
  'failed',
  'stopped',
])
export const TERMINAL_WORK_STATUSES = new Set(['done', 'failed', 'stopped'])
export const CALL_STATUSES = Object.freeze(['open', 'done', 'failed', 'stopped'])
export const CALL_DELIVERY_STATUSES = Object.freeze(['pending', 'delivered', 'undeliverable', 'archived'])

export function secretWaitTargetOf(request) {
  if (typeof request === 'string') {
    return request !== '' ? { key: request, targetId: `secret:${request}`, hasExplicitId: true } : undefined
  }
  if (!request || typeof request !== 'object') return undefined
  if (typeof request.id === 'string' && request.id !== '') {
    return { key: request.id, targetId: `secret:${request.id}`, hasExplicitId: true }
  }
  if (typeof request.name === 'string' && request.name !== '') {
    return { key: request.name, targetId: `secret:${request.name}`, hasExplicitId: false }
  }
  return undefined
}
export const INBOX_KINDS = Object.freeze(['request', 'revise', 'ask', 'answer', 'result', 'note'])
export const WAIT_KINDS = Object.freeze(['call', 'ask', 'approval', 'user_question', 'secret'])
export const WAIT_STATUSES = Object.freeze(['open', 'resolved', 'cancelled'])
export const PRIORITIES = Object.freeze(['foreground', 'interactive', 'background'])
export const PRIORITY_RANK = Object.freeze({ foreground: 0, interactive: 1, background: 2 })
export const VISIBILITIES = Object.freeze(['private', 'direct', 'room'])
export const WORKSPACE_MODES = Object.freeze(['read', 'write', 'isolated'])
export const EXECUTION_KINDS = Object.freeze(['dsh', 'local_cli'])

const DEFAULT_STAGNATION_THRESHOLD = 3
const ACTIVE_LEGACY_TASK_STATUSES = new Set(['running', 'waiting_work', 'waiting_approval'])

export class CoordinationError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'CoordinationError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

const toSql = value => (value === undefined ? null : value)
const toJson = value => (value === undefined || value === null ? null : JSON.stringify(value))
const fromJson = (raw) => {
  if (typeof raw !== 'string' || raw === '') return null
  try { return JSON.parse(raw) } catch { return null }
}
const nonEmptyString = (value, field) => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CoordinationError('coordination/invalid_argument', `${field} must be a non-empty string`)
  }
  return value
}
const oneOf = (value, allowed, field) => {
  if (!allowed.includes(value)) {
    throw new CoordinationError('coordination/invalid_argument', `${field} must be one of: ${allowed.join(', ')}`)
  }
  return value
}
const rankOf = priority => PRIORITY_RANK[oneOf(priority, PRIORITIES, 'priority')]

// Canonicalizes a workspace path so equivalent paths (relative segments, trailing slashes,
// symlinks like `/var` vs `/private/var` on macOS) store and compare identically.
export function canonicalizeWorkspaceDir(dir) {
  if (typeof dir !== 'string') return null
  const trimmed = dir.trim()
  if (trimmed === '') return null
  const resolved = resolve(trimmed)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

export function computeProgressSignature({
  revision = 1,
  workspaceDigest = '',
  outputDigest = '',
  errorSignature = '',
} = {}) {
  const payload = JSON.stringify([
    Number.isInteger(revision) ? revision : 1,
    String(workspaceDigest ?? ''),
    String(outputDigest ?? ''),
    String(errorSignature ?? ''),
  ])
  return createHash('sha256').update(payload).digest('hex')
}

function mapWork(row) {
  if (!row) return undefined
  return {
    workId: row.work_id,
    workRef: row.work_ref,
    botId: row.bot_id,
    kind: row.kind,
    logicalAddress: row.logical_address,
    status: row.status,
    priority: row.priority,
    revision: row.revision,
    rootWorkId: row.root_work_id,
    parentWorkId: row.parent_work_id,
    roomId: row.room_id,
    title: row.title,
    originKind: row.origin_kind,
    imOrigin: fromJson(row.im_origin_json),
    apiRunId: row.api_run_id,
    apiIdempotencyKey: row.api_idempotency_key,
    apiMeta: fromJson(row.api_meta_json),
    visibility: row.visibility,
    privacyScoped: row.privacy_scoped === 1,
    sessionId: row.session_id,
    executionKind: row.execution_kind,
    workspaceDir: row.workspace_dir,
    workspaceMode: row.workspace_mode,
    lastDeliveredSeq: row.last_delivered_seq,
    lastConsumedSeq: row.last_consumed_seq,
    activeDeliveryKey: row.active_delivery_key,
    deliveryAttempt: row.delivery_attempt,
    activeTurn: row.active_turn,
    claimToken: row.claim_token,
    claimOwner: row.claim_owner,
    claimedAt: row.claimed_at,
    claimedRevision: row.claimed_revision,
    claimedInboxSeq: row.claimed_inbox_seq,
    claimedFromSeq: row.claimed_from_seq,
    progressSignature: row.progress_signature,
    stagnationKey: row.stagnation_key,
    stagnationCount: row.stagnation_count,
    pauseReason: row.pause_reason,
    pauseDetail: fromJson(row.pause_detail_json),
    resultSummary: row.result_summary,
    resultRef: row.result_ref,
    error: fromJson(row.error_json),
    meta: fromJson(row.meta_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  }
}

function mapCall(row) {
  if (!row) return undefined
  return {
    callId: row.call_id,
    parentWorkId: row.parent_work_id,
    childWorkId: row.child_work_id,
    callerBotId: row.caller_bot_id,
    calleeBotId: row.callee_bot_id,
    returnAddress: row.return_address,
    visibleScope: row.visible_scope,
    roomId: row.room_id,
    status: row.status,
    deliveryStatus: row.delivery_status,
    targetRevision: row.target_revision,
    resultSummary: row.result_summary,
    resultRef: row.result_ref,
    error: fromJson(row.error_json),
    meta: fromJson(row.meta_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    settledAt: row.settled_at,
    deliveredAt: row.delivered_at,
  }
}

function mapInbox(row) {
  if (!row) return undefined
  return {
    workId: row.work_id,
    seq: row.seq,
    dedupKey: row.dedup_key,
    kind: row.kind,
    senderAddress: row.sender_address,
    senderBotId: row.sender_bot_id,
    callId: row.call_id,
    waitId: row.wait_id,
    targetRevision: row.target_revision,
    bodyRef: row.body_ref,
    bodyPreview: row.body_preview,
    payload: fromJson(row.payload_json),
    readAt: row.read_at,
    archived: row.archived === 1,
    dshIdempotencyKey: row.dsh_idempotency_key,
    createdAt: row.created_at,
  }
}

function mapWait(row) {
  if (!row) return undefined
  return {
    waitId: row.wait_id,
    workId: row.work_id,
    kind: row.kind,
    targetId: row.target_id,
    targetWorkId: row.target_work_id,
    required: row.required === 1,
    status: row.status,
    resolution: fromJson(row.resolution_json),
    meta: fromJson(row.meta_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at,
  }
}

function mapReady(row) {
  if (!row) return undefined
  return {
    workId: row.work_id,
    botId: row.bot_id,
    priority: row.priority,
    priorityRank: row.priority_rank,
    reason: row.reason,
    enqueuedAt: row.enqueued_at,
    updatedAt: row.updated_at,
  }
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS works (
  work_id TEXT PRIMARY KEY,
  work_ref TEXT UNIQUE,
  bot_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('foreground', 'task', 'room_work')),
  logical_address TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'idle', 'queued', 'running', 'waiting', 'paused', 'needs_verification', 'stopping', 'done', 'failed', 'stopped'
  )),
  priority TEXT NOT NULL DEFAULT 'background' CHECK (priority IN ('foreground', 'interactive', 'background')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  root_work_id TEXT NOT NULL,
  parent_work_id TEXT,
  room_id TEXT,
  title TEXT,
  origin_kind TEXT,
  im_origin_json TEXT,
  api_run_id TEXT UNIQUE,
  api_idempotency_key TEXT UNIQUE,
  api_meta_json TEXT,
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'direct', 'room')),
  privacy_scoped INTEGER NOT NULL DEFAULT 0 CHECK (privacy_scoped IN (0, 1)),
  session_id TEXT,
  execution_kind TEXT NOT NULL DEFAULT 'dsh' CHECK (execution_kind IN ('dsh', 'local_cli')),
  workspace_dir TEXT,
  workspace_mode TEXT NOT NULL DEFAULT 'write' CHECK (workspace_mode IN ('read', 'write', 'isolated')),
  last_delivered_seq INTEGER NOT NULL DEFAULT 0,
  last_consumed_seq INTEGER NOT NULL DEFAULT 0,
  active_delivery_key TEXT,
  delivery_attempt INTEGER NOT NULL DEFAULT 0,
  active_turn INTEGER,
  claim_token TEXT,
  claim_owner TEXT,
  claimed_at INTEGER,
  claimed_revision INTEGER,
  claimed_inbox_seq INTEGER,
  claimed_from_seq INTEGER,
  progress_signature TEXT,
  stagnation_key TEXT,
  stagnation_count INTEGER NOT NULL DEFAULT 0,
  pause_reason TEXT,
  pause_detail_json TEXT,
  result_summary TEXT,
  result_ref TEXT,
  error_json TEXT,
  meta_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_works_bot_foreground
  ON works (bot_id)
  WHERE kind = 'foreground' AND status NOT IN ('done', 'failed', 'stopped');
CREATE INDEX IF NOT EXISTS idx_works_bot_status ON works (bot_id, status);
CREATE INDEX IF NOT EXISTS idx_works_room_status ON works (room_id, status) WHERE room_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_works_session ON works (session_id) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_works_logical_address ON works (logical_address);
CREATE INDEX IF NOT EXISTS idx_works_root ON works (root_work_id);

CREATE TABLE IF NOT EXISTS calls (
  call_id TEXT PRIMARY KEY,
  parent_work_id TEXT NOT NULL REFERENCES works(work_id),
  child_work_id TEXT NOT NULL REFERENCES works(work_id),
  caller_bot_id TEXT NOT NULL,
  callee_bot_id TEXT NOT NULL,
  return_address TEXT NOT NULL,
  visible_scope TEXT NOT NULL DEFAULT 'direct' CHECK (visible_scope IN ('private', 'direct', 'room')),
  room_id TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'failed', 'stopped')),
  delivery_status TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending', 'delivered', 'undeliverable', 'archived')),
  target_revision INTEGER NOT NULL DEFAULT 1,
  result_summary TEXT,
  result_ref TEXT,
  error_json TEXT,
  meta_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  settled_at INTEGER,
  delivered_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_calls_parent_status ON calls (parent_work_id, status);
CREATE INDEX IF NOT EXISTS idx_calls_child_status ON calls (child_work_id, status);
CREATE INDEX IF NOT EXISTS idx_calls_delivery ON calls (delivery_status) WHERE delivery_status = 'pending';

CREATE TRIGGER IF NOT EXISTS trg_calls_immutable_routing
BEFORE UPDATE ON calls
WHEN NEW.return_address <> OLD.return_address
  OR NEW.parent_work_id <> OLD.parent_work_id
  OR NEW.child_work_id <> OLD.child_work_id
BEGIN
  SELECT RAISE(ABORT, 'calls routing fields are immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_calls_single_settlement
BEFORE UPDATE ON calls
WHEN OLD.status <> 'open' AND NEW.status <> OLD.status
BEGIN
  SELECT RAISE(ABORT, 'call already settled');
END;

CREATE TABLE IF NOT EXISTS inbox (
  work_id TEXT NOT NULL REFERENCES works(work_id),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  dedup_key TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('request', 'revise', 'ask', 'answer', 'result', 'note')),
  sender_address TEXT,
  sender_bot_id TEXT,
  call_id TEXT,
  wait_id TEXT,
  target_revision INTEGER,
  body_ref TEXT,
  body_preview TEXT,
  payload_json TEXT,
  read_at INTEGER,
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  dsh_idempotency_key TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (work_id, seq)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_inbox_work_dedup
  ON inbox (work_id, dedup_key)
  WHERE dedup_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_inbox_unread
  ON inbox (work_id, seq)
  WHERE read_at IS NULL;

CREATE TABLE IF NOT EXISTS waits (
  wait_id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(work_id),
  kind TEXT NOT NULL CHECK (kind IN ('call', 'ask', 'approval', 'user_question', 'secret')),
  target_id TEXT NOT NULL,
  target_work_id TEXT REFERENCES works(work_id),
  required INTEGER NOT NULL DEFAULT 1 CHECK (required IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'cancelled')),
  resolution_json TEXT,
  meta_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_waits_open_unique
  ON waits (work_id, kind, target_id)
  WHERE status = 'open';
CREATE INDEX IF NOT EXISTS idx_waits_work_status ON waits (work_id, status);
CREATE INDEX IF NOT EXISTS idx_waits_target ON waits (kind, target_id, status);
CREATE INDEX IF NOT EXISTS idx_waits_target_work ON waits (target_work_id, status) WHERE target_work_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS ready (
  work_id TEXT PRIMARY KEY REFERENCES works(work_id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL,
  priority TEXT NOT NULL CHECK (priority IN ('foreground', 'interactive', 'background')),
  priority_rank INTEGER NOT NULL CHECK (priority_rank IN (0, 1, 2)),
  reason TEXT,
  enqueued_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ready_dispatch ON ready (priority_rank ASC, enqueued_at ASC, work_id ASC);
CREATE INDEX IF NOT EXISTS idx_ready_bot_dispatch ON ready (bot_id, priority_rank ASC, enqueued_at ASC, work_id ASC);
`

const EXTERNAL_GROUP_INVITES_SQL = `
CREATE TABLE IF NOT EXISTS external_group_invites (
  room_id TEXT NOT NULL,
  post_seq INTEGER NOT NULL,
  poster_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'done', 'failed', 'stopped')),
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  result_seq INTEGER,
  PRIMARY KEY (room_id, post_seq, bot_id)
);
CREATE INDEX IF NOT EXISTS idx_external_group_invites_room_status
  ON external_group_invites (room_id, status, finished_at DESC, started_at);
`
const HAS_EXTERNAL_GROUP_INVITES_SQL = "SELECT 1 FROM sqlite_schema WHERE name = 'external_group_invites' AND type = 'table'"

export function openCoordinationDb({
  path: explicitPath,
  home,
  readonly = false,
  busyTimeoutMs = 5000,
  journalMode,
  now = Date.now,
  idGenerator = randomUUID,
  onWarn,
  onWorkSettled,
  writeFence,
  lstat = lstatSync,
} = {}) {
  const dbPath = explicitPath ?? (home ? join(home, 'coordination.sqlite') : undefined)
  if (!dbPath) {
    throw new CoordinationError('coordination/invalid_argument', 'openCoordinationDb requires path or home')
  }
  const targetJournalMode = journalMode === 'DELETE'
    ? 'DELETE'
    : journalMode === 'WAL'
      ? 'WAL'
      : (IS_WINDOWS ? 'DELETE' : 'WAL')
  if (writeFence !== undefined && typeof writeFence !== 'function') {
    throw new CoordinationError('coordination/invalid_argument', 'openCoordinationDb writeFence must be a function')
  }
  const assertWriteFence = writeFence ?? (() => {})
  const inMemory = dbPath === ':memory:'
  if (!readonly) assertWriteFence()
  if (!readonly && !inMemory) {
    mkdirSync(dirname(dbPath), { recursive: true })
  }

  const recoverLockPath = !readonly && !inMemory ? `${dbPath}.recover.lock` : undefined
  const recoverLockKey = recoverLockPath
    ? (() => {
        try {
          return join(realpathSync(dirname(dbPath)), basename(recoverLockPath))
        } catch {
          return resolve(recoverLockPath)
        }
      })()
    : undefined
  let activeRecoverLock = null
  let recoverLockUnavailableError

  const makeCorruptTag = () => {
    const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-')
    return `corrupt-${stamp}-${String(idGenerator()).slice(0, 8)}`
  }

  const createBackupContext = () => ({
    tag: makeCorruptTag(),
    created: [],
    preserved: [],
    backedUp: new Map(),
    identities: new Map(),
  })

  const readFileIdentity = (filePath) => {
    let st
    try {
      st = lstat(filePath, { bigint: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw error
    }
    return {
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeNs: st.mtimeNs,
      isFile: st.isFile(),
      isSymbolicLink: st.isSymbolicLink(),
    }
  }

  const captureCorruptIdentities = (backupCtx) => {
    for (const suffix of ALL_CORRUPT_SUFFIXES) {
      if (!backupCtx.identities.has(suffix)) {
        backupCtx.identities.set(suffix, readFileIdentity(`${dbPath}${suffix}`))
      }
    }
  }

  const sameFileIdentity = (expected, current) => {
    if (expected === null || current === null) return false
    if (expected.isSymbolicLink !== current.isSymbolicLink || expected.isFile !== current.isFile) return false
    if (expected.ino <= 0n || current.ino <= 0n) return false
    return expected.dev === current.dev && expected.ino === current.ino
  }

  const cleanupCreatedBackups = (backupCtx) => {
    for (const file of backupCtx.created) {
      try { unlinkSync(file) } catch { /* best-effort cleanup of partial backup created in this attempt */ }
    }
  }

  const copyAndVerifyBackupFile = (backupCtx, suffix) => {
    const src = `${dbPath}${suffix}`
    if (!existsSync(src)) return false
    const dst = `${dbPath}.${backupCtx.tag}${suffix}`
    const srcStat = statSync(src)
    if (!srcStat.isFile()) {
      throw new Error(`Refusing to back up non-file coordination path: ${src}`)
    }
    const existedBefore = existsSync(dst)
    try {
      copyFileSync(src, dst, fsConstants.COPYFILE_EXCL)
    } catch (error) {
      if (!existedBefore && error?.code !== 'EEXIST' && error?.code !== 'EISDIR' && existsSync(dst)) {
        try { unlinkSync(dst) } catch { /* ignore cleanup failure on partial copy */ }
      }
      throw error
    }
    backupCtx.created.push(dst)
    const dstStat = statSync(dst)
    if (!dstStat.isFile() || dstStat.size !== srcStat.size) {
      throw new Error(`Backup verification failed for ${dst} (expected ${srcStat.size} bytes, got ${dstStat.size})`)
    }
    backupCtx.backedUp.set(suffix, { dst, size: srcStat.size })
    backupCtx.preserved.push(dst)
    return true
  }

  const wrapCorruptBackupError = (corruptCause, backupError, failedPath) => new CoordinationError(
    'coordination/corrupt_backup_failed',
    `Coordination database at ${dbPath} is corrupt (${corruptCause?.message ?? corruptCause}), and backing up ${failedPath ?? dbPath} failed (${backupError?.message ?? backupError}); original files were left untouched`,
    {
      cause: backupError,
      corruptCause,
      dbPath,
      ...(failedPath ? { failedPath } : {}),
    },
  )

  const snapshotCorruptFilesBeforeClose = (corruptCause) => {
    assertWriteFence()
    if (recoverLockUnavailableError !== undefined) {
      throw wrapCorruptBackupError(corruptCause, recoverLockUnavailableError, recoverLockPath)
    }
    const backupCtx = createBackupContext()
    captureCorruptIdentities(backupCtx)
    // Snapshot `-wal` and `-journal` BEFORE `conn.close()`, since SQLite may unlink
    // sidecar files while closing a malformed database handle.
    for (const suffix of ['-wal', '-journal']) {
      try {
        copyAndVerifyBackupFile(backupCtx, suffix)
      } catch (backupError) {
        cleanupCreatedBackups(backupCtx)
        throw wrapCorruptBackupError(corruptCause, backupError, `${dbPath}${suffix}`)
      }
    }
    // Also snapshot the main database file before `conn.close()` when possible so main DB
    // and WAL backups reflect the same pre-close state. On Windows, defer to post-close if
    // the open handle triggers a sharing/lock error.
    try {
      copyAndVerifyBackupFile(backupCtx, '')
    } catch (backupError) {
      if (IS_WINDOWS && ['EBUSY', 'EACCES', 'EPERM'].includes(backupError?.code)) {
        return backupCtx
      }
      cleanupCreatedBackups(backupCtx)
      throw wrapCorruptBackupError(corruptCause, backupError, dbPath)
    }
    return backupCtx
  }

  const backupAndClearCorruptFiles = (corruptCause, preSaved = undefined) => {
    if (inMemory || readonly) return
    assertWriteFence()
    if (recoverLockUnavailableError !== undefined) {
      throw wrapCorruptBackupError(corruptCause, recoverLockUnavailableError, recoverLockPath)
    }
    const backupCtx = preSaved ?? createBackupContext()
    captureCorruptIdentities(backupCtx)
    let currentPath = dbPath
    try {
      for (const suffix of CRITICAL_CORRUPT_SUFFIXES) {
        currentPath = `${dbPath}${suffix}`
        const already = backupCtx.backedUp.get(suffix)
        if (already !== undefined) {
          const dstStat = statSync(already.dst)
          if (!dstStat.isFile() || dstStat.size !== already.size) {
            throw new Error(`Pre-close backup verification failed for ${already.dst} (expected ${already.size} bytes, got ${dstStat.size})`)
          }
          continue
        }
        copyAndVerifyBackupFile(backupCtx, suffix)
      }
      currentPath = dbPath
      if (existsSync(dbPath) && !backupCtx.backedUp.has('')) {
        throw new Error(`Main database backup missing for ${dbPath}`)
      }
    } catch (backupError) {
      cleanupCreatedBackups(backupCtx)
      throw wrapCorruptBackupError(corruptCause, backupError, currentPath)
    }

    // Hard precondition satisfied: every existing critical file is verified on disk at its
    // backup path. Recovery runs under `${dbPath}.recover.lock` (mutually exclusive with
    // concurrent writable opens/recreation), and we re-verify the write fence, recovery lock
    // ownership, and provable non-zero `(dev, ino)` identity before every unlink.
    for (const suffix of ALL_CORRUPT_SUFFIXES) {
      const src = `${dbPath}${suffix}`
      assertWriteFence()
      if (activeRecoverLock !== null && !activeRecoverLock.owns()) {
        throw new CoordinationError(
          'coordination/corrupt_reset_failed',
          `Backed up corrupt coordination database (${backupCtx.preserved.join(', ')}) but refused to remove ${src} because the recovery lock was lost`,
          {
            corruptCause,
            dbPath,
            failedPath: src,
            backups: [...backupCtx.preserved],
            reason: 'recovery_lock_lost',
          },
        )
      }
      const currentIdentity = readFileIdentity(src)
      if (currentIdentity === null) continue
      const expectedIdentity = backupCtx.identities.get(suffix) ?? null
      if (expectedIdentity !== null && (expectedIdentity.ino <= 0n || currentIdentity.ino <= 0n)) {
        throw new CoordinationError(
          'coordination/corrupt_reset_failed',
          `Backed up corrupt coordination database (${backupCtx.preserved.join(', ')}) but refused to remove ${src} because its filesystem inode identity cannot be verified`,
          {
            corruptCause,
            dbPath,
            failedPath: src,
            backups: [...backupCtx.preserved],
            reason: 'unverifiable_identity',
          },
        )
      }
      if (!sameFileIdentity(expectedIdentity, currentIdentity)) {
        throw new CoordinationError(
          'coordination/corrupt_reset_failed',
          `Backed up corrupt coordination database (${backupCtx.preserved.join(', ')}) but refused to remove ${src} because its file identity changed before unlink`,
          {
            corruptCause,
            dbPath,
            failedPath: src,
            backups: [...backupCtx.preserved],
            reason: 'identity_changed',
          },
        )
      }
      try {
        unlinkSync(src)
      } catch (removeError) {
        if (removeError?.code === 'ENOENT') continue
        throw new CoordinationError(
          'coordination/corrupt_reset_failed',
          `Backed up corrupt coordination database (${backupCtx.preserved.join(', ')}) but failed to remove original file ${src}: ${removeError?.message ?? removeError}`,
          {
            cause: removeError,
            corruptCause,
            dbPath,
            failedPath: src,
            backups: [...backupCtx.preserved],
          },
        )
      }
    }

    if (backupCtx.preserved.length > 0) {
      onWarn?.(
        'ds-bot: coordination database %s was corrupt (%s); preserved backup (%s) and initialized a fresh ledger',
        dbPath,
        corruptCause?.message ?? corruptCause,
        backupCtx.preserved.join(', '),
      )
    }
  }

  const openAndInit = (allowCorruptReset) => {
    if (!readonly) assertWriteFence()
    let conn
    try {
      conn = readonly
        ? new DatabaseSync(dbPath, { readOnly: true })
        : new DatabaseSync(dbPath)
    } catch (error) {
      if (allowCorruptReset && !readonly && !inMemory && isCorruptSqliteError(error)) {
        backupAndClearCorruptFiles(error)
        return openAndInit(false)
      }
      throw new CoordinationError('coordination/open_failed', `Failed to open coordination database at ${dbPath}: ${error?.message ?? error}`, { cause: error })
    }

    const schemaTransaction = (write) => {
      assertWriteFence()
      conn.exec('BEGIN IMMEDIATE')
      try {
        write()
        assertWriteFence()
        conn.exec('COMMIT')
      } catch (error) {
        try { conn.exec('ROLLBACK') } catch {}
        throw error
      }
    }

    try {
      if (!readonly) assertWriteFence()
      conn.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))}`)
      conn.exec('PRAGMA foreign_keys = ON')
      if (readonly) {
        conn.exec('PRAGMA query_only = ON')
        const version = conn.prepare('PRAGMA user_version').get()?.user_version ?? 0
        if (version > SCHEMA_VERSION) {
          throw new CoordinationError(
            'coordination/schema_newer',
            schemaNewerMessage(version, dbPath),
            { version, supported: SCHEMA_VERSION },
          )
        }
        if (version < SCHEMA_VERSION) {
          throw new CoordinationError(
            'coordination/schema_uninitialized',
            `Coordination database version ${version} is not initialized (expected ${SCHEMA_VERSION})`,
            { version, expected: SCHEMA_VERSION },
          )
        }
      } else {
        // Read the version first: switching to WAL rewrites the header and creates `-wal`/`-shm`,
        // and a database this host must refuse should be left exactly as the newer one wrote it.
        const version = conn.prepare('PRAGMA user_version').get()?.user_version ?? 0
        if (version > SCHEMA_VERSION) {
          throw new CoordinationError(
            'coordination/schema_newer',
            schemaNewerMessage(version, dbPath),
            { version, supported: SCHEMA_VERSION },
          )
        }
        if (!inMemory) {
          if (targetJournalMode === 'WAL') {
            conn.exec('PRAGMA journal_mode = WAL')
          }
          conn.exec('PRAGMA synchronous = FULL')
        }
        if (version < SCHEMA_VERSION) {
          schemaTransaction(() => {
            if (version === 2) {
              // Clean single-track upgrade from prior sidecar coordination tables (`user_version = 2`).
              conn.exec(LEGACY_V2_TABLES_SQL)
            }
            conn.exec(SCHEMA_SQL)
            // v3 -> v4: `CREATE TABLE IF NOT EXISTS` leaves pre-existing tables untouched,
            // so additive columns are applied explicitly for databases created before v4.
            if (version < 4) {
              const worksColumns = new Set(conn.prepare('PRAGMA table_info(works)').all().map(col => col.name))
              if (!worksColumns.has('claimed_from_seq')) {
                conn.exec('ALTER TABLE works ADD COLUMN claimed_from_seq INTEGER')
              }
            }
            conn.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
          })
        }
        // Additive column for already-initialized v4 databases: distinguishes late messages
        // archived on a terminal work from consumed/delivered messages without bumping SCHEMA_VERSION.
        const inboxColumns = new Set(conn.prepare('PRAGMA table_info(inbox)').all().map(col => col.name))
        if (!inboxColumns.has('archived')) {
          schemaTransaction(() => {
            conn.exec('ALTER TABLE inbox ADD COLUMN archived INTEGER NOT NULL DEFAULT 0')
            conn.exec(`
              UPDATE inbox
              SET archived = 1
              WHERE read_at IS NOT NULL
                AND kind IN ('result', 'note')
                AND EXISTS (
                  SELECT 1 FROM works w
                  WHERE w.work_id = inbox.work_id
                    AND w.status IN ('done', 'failed', 'stopped')
                    AND inbox.seq > COALESCE(w.last_consumed_seq, 0)
                )
            `)
          })
        }
        if (!conn.prepare(HAS_EXTERNAL_GROUP_INVITES_SQL).get()) {
          schemaTransaction(() => conn.exec(EXTERNAL_GROUP_INVITES_SQL))
        }
        if (!inMemory && targetJournalMode === 'DELETE') {
          // On Windows, DELETE rollback journal avoids lingering NTFS WAL/SHM locks
          // while preserving full atomic crash-safe transactions. Switch only after
          // schema init/migration succeeds so a corrupt WAL-mode DB keeps its `-wal`
          // sidecar intact for pre-close backup before any reset.
          assertWriteFence()
          conn.exec('PRAGMA journal_mode = DELETE')
        }
      }
      return conn
    } catch (error) {
      const willReset = allowCorruptReset && !readonly && !inMemory && isCorruptSqliteError(error)
      let preSaved
      let preSaveError
      if (willReset) {
        try {
          preSaved = snapshotCorruptFilesBeforeClose(error)
        } catch (backupError) {
          preSaveError = backupError
        }
      }
      try { conn.close() } catch {}
      if (preSaveError !== undefined) {
        throw preSaveError
      }
      if (willReset) {
        backupAndClearCorruptFiles(error, preSaved)
        return openAndInit(false)
      }
      throw error
    }
  }

  const withRecoveryLock = (fn) => {
    if (readonly || inMemory || recoverLockPath === undefined || recoverLockKey === undefined) {
      return fn()
    }
    if (activeRecoveryLocks.has(recoverLockKey)) {
      throw new CoordinationError(
        'coordination/recovery_in_progress',
        `Coordination database at ${dbPath} is currently being opened or recovered by another caller`,
        { dbPath, lockPath: recoverLockPath },
      )
    }
    const lock = homeLock(recoverLockPath, { now, processStart: recoveryProcessStart, onWarn })
    let conflict
    try {
      conflict = lock.claim()
    } catch (error) {
      if (['EACCES', 'EROFS', 'EPERM'].includes(error?.code) && existsSync(dbPath)) {
        // Directory is read-only for an existing database: allow opening a healthy DB,
        // while corrupt recovery fails closed with `coordination/corrupt_backup_failed`.
        recoverLockUnavailableError = error
        activeRecoveryLocks.add(recoverLockKey)
        try {
          return fn()
        } finally {
          activeRecoveryLocks.delete(recoverLockKey)
        }
      }
      throw new CoordinationError(
        'coordination/open_failed',
        `Failed to acquire coordination recovery lock at ${recoverLockPath}: ${error?.message ?? error}`,
        { cause: error, dbPath, lockPath: recoverLockPath },
      )
    }
    if (conflict !== undefined) {
      throw new CoordinationError(
        'coordination/recovery_in_progress',
        `Coordination database at ${dbPath} is currently being opened or recovered by another process (pid ${conflict.pid ?? 'unknown'})`,
        { dbPath, lockPath: recoverLockPath, holder: conflict },
      )
    }
    activeRecoverLock = lock
    activeRecoveryLocks.add(recoverLockKey)
    try {
      return fn()
    } finally {
      activeRecoveryLocks.delete(recoverLockKey)
      activeRecoverLock = null
      try { lock.release() } catch {}
    }
  }

  let db = withRecoveryLock(() => openAndInit(true))
  const hasInboxArchived = db.prepare('PRAGMA table_info(inbox)').all().some(col => col.name === 'archived')
  let closed = false
  let txDepth = 0
  const MAX_PREPARED_CACHE = 128
  const preparedCache = new Map()
  const prepareCached = (sql) => {
    let cached = preparedCache.get(sql)
    if (cached === undefined) {
      cached = db.prepare(sql)
      if (preparedCache.size >= MAX_PREPARED_CACHE) {
        const oldest = preparedCache.keys().next().value
        if (oldest !== undefined) preparedCache.delete(oldest)
      }
      preparedCache.set(sql, cached)
    }
    return cached
  }

  const ensureOpen = () => {
    if (closed) throw new CoordinationError('coordination/closed', 'Coordination database is closed')
  }
  const ensureWritable = () => {
    ensureOpen()
    if (readonly) {
      throw new CoordinationError('coordination/readonly', 'Coordination database is open in readonly mode')
    }
    assertWriteFence()
  }

  const cancelStaleRequiredCallWaits = scope => db.prepare(`
    UPDATE waits
    SET status = 'cancelled',
        resolution_json = json_object('reason', 'target_work_unavailable', 'targetWorkId', target_work_id),
        updated_at = ?, resolved_at = ?
    WHERE ${scope}
      AND status = 'open' AND required = 1 AND kind = 'call'
      AND target_work_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM works AS child
        WHERE child.work_id = waits.target_work_id AND child.status NOT IN ('done', 'failed', 'stopped')
      )
  `)

  // Null-safe SQL predicates (using `IS` / `IS NOT` instead of `NOT (...)` so NULL
  // `payload_json` or absent `$.targetSessionId` never evaluates to SQL UNKNOWN).
  const IS_SCOPED_NOTE_SQL = "(kind = 'note' AND json_type(payload_json, '$.targetSessionId') IS 'text' AND json_extract(payload_json, '$.targetSessionId') IS NOT '')"
  const IS_UNSCOPED_ROW_SQL = "(kind <> 'note' OR json_type(payload_json, '$.targetSessionId') IS NOT 'text' OR json_extract(payload_json, '$.targetSessionId') IS '')"

  const stmt = {
    getWork: db.prepare('SELECT * FROM works WHERE work_id = ?'),
    getWorkByRef: db.prepare('SELECT * FROM works WHERE work_ref = ?'),
    getWorkByApiRun: db.prepare('SELECT * FROM works WHERE api_run_id = ?'),
    getWorkByApiIdem: db.prepare('SELECT * FROM works WHERE api_idempotency_key = ?'),
    getForegroundWork: db.prepare(
      "SELECT * FROM works WHERE bot_id = ? AND kind = 'foreground' AND status NOT IN ('done', 'failed', 'stopped') LIMIT 1",
    ),
    getWorkBySession: db.prepare(
      "SELECT * FROM works WHERE session_id = ? ORDER BY CASE WHEN status = 'running' THEN 0 WHEN status NOT IN ('done', 'failed', 'stopped') THEN 1 ELSE 2 END, updated_at DESC LIMIT 1",
    ),
    listWorksBySession: db.prepare(
      "SELECT * FROM works WHERE session_id = ? ORDER BY CASE WHEN status = 'running' THEN 0 WHEN status NOT IN ('done', 'failed', 'stopped') THEN 1 ELSE 2 END, updated_at DESC LIMIT ?",
    ),
    listActiveWorksBySession: db.prepare(
      "SELECT * FROM works WHERE session_id = ? AND status NOT IN ('done', 'failed', 'stopped') ORDER BY CASE WHEN status = 'running' THEN 0 ELSE 1 END, updated_at DESC LIMIT ?",
    ),
    listWorksWithUnreadNotesBySession: db.prepare(hasInboxArchived
      ? `
      SELECT * FROM works
      WHERE session_id = ?
        AND EXISTS (
          SELECT 1 FROM inbox
          WHERE inbox.work_id = works.work_id
            AND inbox.read_at IS NULL
            AND inbox.archived = 0
            AND inbox.kind = 'note'
        )
      ORDER BY created_at ASC, work_id ASC
      LIMIT ?
    `
      : `
      SELECT * FROM works
      WHERE session_id = ?
        AND EXISTS (
          SELECT 1 FROM inbox
          WHERE inbox.work_id = works.work_id
            AND inbox.read_at IS NULL
            AND inbox.kind = 'note'
        )
      ORDER BY created_at ASC, work_id ASC
      LIMIT ?
    `),
    getWorkByAddress: db.prepare(
      "SELECT * FROM works WHERE logical_address = ? ORDER BY CASE WHEN status NOT IN ('done', 'failed', 'stopped') THEN 0 ELSE 1 END, updated_at DESC LIMIT 1",
    ),
    listInterruptedWorks: db.prepare(
      "SELECT * FROM works WHERE status = 'running' OR active_delivery_key IS NOT NULL ORDER BY updated_at ASC",
    ),
    insertWork: db.prepare(`
      INSERT INTO works (
        work_id, work_ref, bot_id, kind, logical_address, status, priority, revision,
        root_work_id, parent_work_id, room_id, title, origin_kind, im_origin_json,
        api_run_id, api_idempotency_key, api_meta_json, visibility, privacy_scoped,
        session_id, execution_kind, workspace_dir, workspace_mode,
        meta_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    rebindSession: db.prepare(`
      UPDATE works
      SET session_id = ?,
          execution_kind = COALESCE(?, execution_kind),
          workspace_dir = COALESCE(?, workspace_dir),
          updated_at = ?
      WHERE work_id = ?
    `),
    getInboxByDedup: db.prepare('SELECT * FROM inbox WHERE work_id = ? AND dedup_key = ? LIMIT 1'),
    nextInboxSeq: db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM inbox WHERE work_id = ?'),
    maxInboxSeq: db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM inbox WHERE work_id = ?'),
    countInboxByIdempotencyKey: db.prepare(
      "SELECT COUNT(*) AS n FROM inbox WHERE work_id = ? AND dsh_idempotency_key = ? AND kind <> 'note'",
    ),
    ackInboxByIdempotencyKey: db.prepare(
      "UPDATE inbox SET read_at = COALESCE(read_at, ?) WHERE work_id = ? AND dsh_idempotency_key = ? AND kind <> 'note'",
    ),
    countInboxByIdempotencyKeyForSession: db.prepare(
      `SELECT COUNT(*) AS n FROM inbox WHERE work_id = ? AND dsh_idempotency_key = ? AND ${IS_SCOPED_NOTE_SQL} AND json_extract(payload_json, '$.targetSessionId') = ?`,
    ),
    ackInboxByIdempotencyKeyForSession: db.prepare(
      `UPDATE inbox SET read_at = COALESCE(read_at, ?) WHERE work_id = ? AND dsh_idempotency_key = ? AND ${IS_SCOPED_NOTE_SQL} AND json_extract(payload_json, '$.targetSessionId') = ?`,
    ),
    minUnreadScopedNoteSeq: db.prepare(
      `SELECT MIN(seq) AS min_seq FROM inbox WHERE work_id = ? AND read_at IS NULL AND ${IS_SCOPED_NOTE_SQL}`,
    ),
    contiguousConsumedSeq: db.prepare(hasInboxArchived
      ? `
      SELECT COALESCE(
        (SELECT MIN(seq) - 1 FROM inbox WHERE work_id = ? AND read_at IS NULL),
        (SELECT COALESCE(MAX(seq), 0) FROM inbox WHERE work_id = ? AND archived = 0 AND read_at IS NOT NULL)
      ) AS contiguous_seq
    `
      : `
      SELECT COALESCE(
        (SELECT MIN(seq) - 1 FROM inbox WHERE work_id = ? AND read_at IS NULL),
        (SELECT COALESCE(MAX(seq), 0) FROM inbox WHERE work_id = ? AND read_at IS NOT NULL)
      ) AS contiguous_seq
    `),
    maxWakingInboxSeq: db.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM inbox WHERE work_id = ? AND kind <> 'note'"),
    hasUnreadWakingAfter: db.prepare(
      "SELECT seq FROM inbox WHERE work_id = ? AND seq > ? AND read_at IS NULL AND kind <> 'note' ORDER BY seq ASC LIMIT 1",
    ),
    hasUnreadInterruptingAfter: db.prepare(
      "SELECT seq FROM inbox WHERE work_id = ? AND seq > ? AND read_at IS NULL AND kind IN ('request', 'revise', 'ask') ORDER BY seq ASC LIMIT 1",
    ),
    hasUnreadForegroundInterruptingAfter: db.prepare(
      "SELECT seq FROM inbox WHERE work_id = ? AND seq > ? AND read_at IS NULL AND kind <> 'note' ORDER BY seq ASC LIMIT 1",
    ),
    insertInbox: db.prepare(hasInboxArchived
      ? `
      INSERT INTO inbox (
        work_id, seq, dedup_key, kind, sender_address, sender_bot_id,
        call_id, wait_id, target_revision, body_ref, body_preview,
        payload_json, read_at, archived, dsh_idempotency_key, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `
      : `
      INSERT INTO inbox (
        work_id, seq, dedup_key, kind, sender_address, sender_bot_id,
        call_id, wait_id, target_revision, body_ref, body_preview,
        payload_json, read_at, dsh_idempotency_key, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getInboxRow: db.prepare('SELECT * FROM inbox WHERE work_id = ? AND seq = ?'),
    unreadInbox: db.prepare('SELECT * FROM inbox WHERE work_id = ? AND read_at IS NULL ORDER BY seq ASC'),
    // #3975-R2: unread, unarchived report-back result rows parked on a work's inbox. When that
    // work settles terminal, every such row is a zombie — the terminal work can never consume
    // it — and must be re-anchored onto the caller's foreground work inside the settlement
    // transaction (see the terminal-parent scan in `settleWork`).
    unreadReportResults: db.prepare(hasInboxArchived
      ? `SELECT * FROM inbox WHERE work_id = ? AND read_at IS NULL AND archived = 0 AND kind = 'result' AND dedup_key LIKE 'call:%' AND json_type(payload_json, '$.role') IS 'text' AND json_extract(payload_json, '$.role') = 'report' ORDER BY seq ASC`
      : `SELECT * FROM inbox WHERE work_id = ? AND read_at IS NULL AND kind = 'result' AND dedup_key LIKE 'call:%' AND json_type(payload_json, '$.role') IS 'text' AND json_extract(payload_json, '$.role') = 'report' ORDER BY seq ASC`),
    archiveInboxRow: db.prepare(hasInboxArchived
      ? 'UPDATE inbox SET archived = 1, read_at = COALESCE(read_at, ?) WHERE work_id = ? AND seq = ?'
      : 'UPDATE inbox SET read_at = COALESCE(read_at, ?) WHERE work_id = ? AND seq = ?'),
    // Session-scoped notes carry `payload.targetSessionId` in a shared container
    // (such as `fg:<botId>`) and are acknowledged individually via `ackInboxSeq`
    // when their target session commits `user/message`.
    ackInbox: db.prepare(`UPDATE inbox SET read_at = COALESCE(read_at, ?) WHERE work_id = ? AND seq <= ? AND ${IS_UNSCOPED_ROW_SQL}`),
    ackInboxWaking: db.prepare("UPDATE inbox SET read_at = COALESCE(read_at, ?) WHERE work_id = ? AND seq <= ? AND kind <> 'note'"),
    ackInboxExact: db.prepare('UPDATE inbox SET read_at = COALESCE(read_at, ?) WHERE work_id = ? AND seq = ?'),
    bumpRevision: db.prepare('UPDATE works SET revision = revision + 1, updated_at = ? WHERE work_id = ?'),
    upsertReady: db.prepare(`
      INSERT INTO ready (work_id, bot_id, priority, priority_rank, reason, enqueued_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(work_id) DO UPDATE SET
        priority = CASE WHEN excluded.priority_rank < ready.priority_rank THEN excluded.priority ELSE ready.priority END,
        priority_rank = MIN(ready.priority_rank, excluded.priority_rank),
        reason = excluded.reason,
        updated_at = excluded.updated_at
    `),
    deleteReady: db.prepare('DELETE FROM ready WHERE work_id = ?'),
    getReady: db.prepare('SELECT * FROM ready WHERE work_id = ?'),
    listReadyAll: db.prepare('SELECT * FROM ready ORDER BY priority_rank ASC, enqueued_at ASC, work_id ASC LIMIT ?'),
    listReadyBot: db.prepare('SELECT * FROM ready WHERE bot_id = ? ORDER BY priority_rank ASC, enqueued_at ASC, work_id ASC LIMIT ?'),
    listReadyAllUnbounded: db.prepare('SELECT * FROM ready ORDER BY priority_rank ASC, enqueued_at ASC, work_id ASC'),
    listReadyBotUnbounded: db.prepare('SELECT * FROM ready WHERE bot_id = ? ORDER BY priority_rank ASC, enqueued_at ASC, work_id ASC'),
    countOpenRequiredWaits: db.prepare("SELECT COUNT(*) AS n FROM waits WHERE work_id = ? AND status = 'open' AND required = 1"),
    // Counts only required waits whose target can still progress on its own:
    // dead/missing targets and held (`paused`/`needs_verification`/`stopping`) call children
    // must not starve sibling results on non-group works.
    countBlockingRequiredWaits: db.prepare(`
      SELECT COUNT(*) AS n
      FROM waits w
      LEFT JOIN works t ON t.work_id = w.target_work_id
      WHERE w.work_id = ?
        AND w.status = 'open'
        AND w.required = 1
        AND (
          w.kind <> 'call'
          OR (
            w.target_work_id IS NOT NULL
            AND t.work_id IS NOT NULL
            AND t.status NOT IN ('done', 'failed', 'stopped', 'paused', 'needs_verification', 'stopping')
          )
        )
    `),
    archiveOrphanedOpenCalls: db.prepare(`
      UPDATE calls
      SET status = COALESCE(
            (SELECT child.status FROM works AS child WHERE child.work_id = calls.child_work_id AND child.status IN ('done', 'failed', 'stopped')),
            'stopped'
          ),
          delivery_status = 'archived',
          updated_at = ?,
          settled_at = COALESCE(settled_at, ?)
      WHERE status = 'open'
        AND NOT EXISTS (
          SELECT 1 FROM works AS child
          WHERE child.work_id = calls.child_work_id AND child.status NOT IN ('done', 'failed', 'stopped')
        )
    `),
    cancelStaleRequiredCallWaits: cancelStaleRequiredCallWaits('work_id = ?'),
    cancelOtherStaleRequiredCallWaits: cancelStaleRequiredCallWaits('work_id = ? AND target_work_id <> ?'),
    cancelActiveWorksStaleRequiredCallWaits: cancelStaleRequiredCallWaits("work_id IN (SELECT work_id FROM works WHERE status NOT IN ('done', 'failed', 'stopped'))"),
    cancelActiveWorksOrphanedCallWaits: db.prepare(`
      UPDATE waits
      SET status = 'cancelled',
          resolution_json = json_object('reason', 'call_target_unavailable', 'targetId', target_id, 'targetWorkId', target_work_id),
          updated_at = ?, resolved_at = ?
      WHERE work_id IN (SELECT work_id FROM works WHERE status NOT IN ('done', 'failed', 'stopped'))
        AND status = 'open' AND kind = 'call'
        AND (
          (target_work_id IS NULL AND NOT EXISTS (
            SELECT 1 FROM calls AS c
            JOIN works AS child ON child.work_id = c.child_work_id
            WHERE c.call_id = waits.target_id
              AND c.status = 'open'
              AND child.status NOT IN ('done', 'failed', 'stopped')
          ))
          OR (target_work_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM works AS child
            WHERE child.work_id = waits.target_work_id AND child.status NOT IN ('done', 'failed', 'stopped')
          ))
          OR EXISTS (
            SELECT 1 FROM calls AS c
            WHERE c.call_id = waits.target_id AND c.status IN ('done', 'failed', 'stopped')
          )
        )
    `),
    listActiveWorksStaleAskWaits: db.prepare(`
      SELECT w.*, target.status AS target_status, target.logical_address AS target_logical_address, target.bot_id AS target_bot_id, target.revision AS target_revision
      FROM waits w
      LEFT JOIN works target ON target.work_id = w.target_work_id
      WHERE w.work_id IN (SELECT work_id FROM works WHERE status NOT IN ('done', 'failed', 'stopped'))
        AND w.status = 'open' AND w.kind = 'ask'
        AND w.target_work_id IS NOT NULL
        AND (target.work_id IS NULL OR target.status IN ('done', 'failed', 'stopped'))
    `),
    cancelActiveWorksStaleAskWaits: db.prepare(`
      UPDATE waits
      SET status = 'cancelled',
          resolution_json = json_object('reason', 'ask_target_unavailable', 'targetWorkId', target_work_id),
          updated_at = ?, resolved_at = ?
      WHERE work_id IN (SELECT work_id FROM works WHERE status NOT IN ('done', 'failed', 'stopped'))
        AND status = 'open' AND kind = 'ask'
        AND target_work_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM works AS target
          WHERE target.work_id = waits.target_work_id AND target.status NOT IN ('done', 'failed', 'stopped')
        )
    `),
    openWorkWaitTargets: db.prepare(
      "SELECT target_work_id, kind FROM waits WHERE work_id = ? AND status = 'open' AND target_work_id IS NOT NULL",
    ),
    openIncomingAsksForTarget: db.prepare(
      "SELECT * FROM waits WHERE kind = 'ask' AND target_work_id = ? AND status = 'open' ORDER BY created_at ASC",
    ),
    sumChainRevisions: db.prepare('SELECT COALESCE(SUM(revision), 1) AS rev_sum FROM works WHERE root_work_id = ?'),
    getWait: db.prepare('SELECT * FROM waits WHERE wait_id = ?'),
    getOpenWaitByTarget: db.prepare("SELECT * FROM waits WHERE work_id = ? AND kind = ? AND target_id = ? AND status = 'open' LIMIT 1"),
    insertWait: db.prepare(`
      INSERT INTO waits (
        wait_id, work_id, kind, target_id, target_work_id, required, status, meta_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)
    `),
    closeWait: db.prepare(`
      UPDATE waits
      SET status = ?, resolution_json = ?, updated_at = ?, resolved_at = ?
      WHERE wait_id = ? AND status = 'open'
    `),
    cancelWorkOpenWaits: db.prepare(`
      UPDATE waits
      SET status = 'cancelled', updated_at = ?, resolved_at = ?
      WHERE work_id = ? AND status = 'open'
    `),
    getCall: db.prepare('SELECT * FROM calls WHERE call_id = ?'),
    insertCall: db.prepare(`
      INSERT INTO calls (
        call_id, parent_work_id, child_work_id, caller_bot_id, callee_bot_id,
        return_address, visible_scope, room_id, status, delivery_status,
        target_revision, meta_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', 'pending', ?, ?, ?, ?)
    `),
    openCallsForChild: db.prepare("SELECT * FROM calls WHERE child_work_id = ? AND status = 'open' ORDER BY created_at ASC"),
    openCallsForParent: db.prepare("SELECT * FROM calls WHERE parent_work_id = ? AND status = 'open' ORDER BY created_at ASC"),
    settleCall: db.prepare(`
      UPDATE calls
      SET status = ?,
          delivery_status = ?,
          target_revision = ?,
          result_summary = ?,
          result_ref = ?,
          error_json = ?,
          updated_at = ?,
          settled_at = ?,
          delivered_at = ?
      WHERE call_id = ? AND status = 'open'
    `),
    updateCallDelivery: db.prepare(`
      UPDATE calls
      SET delivery_status = ?,
          updated_at = ?,
          delivered_at = CASE WHEN ? = 'delivered' THEN COALESCE(delivered_at, ?) ELSE delivered_at END
      WHERE call_id = ?
    `),
    listChainActiveWorks: db.prepare(
      "SELECT * FROM works WHERE root_work_id = ? AND status NOT IN ('done', 'failed', 'stopped')",
    ),
    listChainPausedWorks: db.prepare(
      "SELECT * FROM works WHERE root_work_id = ? AND status IN ('paused', 'needs_verification')",
    ),
  }

  const workSettledListeners = new Set()
  if (typeof onWorkSettled === 'function') workSettledListeners.add(onWorkSettled)
  let txSettledEvents = []
  const flushSettledEvents = (events) => {
    for (const ev of events) {
      for (const listener of workSettledListeners) {
        try {
          listener(ev)
        } catch (error) {
          onWarn?.('ds-bot: coordination work settled listener failed: %s', error?.message ?? error)
        }
      }
    }
  }

  function transaction(fn) {
    ensureWritable()
    if (txDepth === 0) {
      db.exec('BEGIN IMMEDIATE')
      txDepth = 1
      txSettledEvents = []
      try {
        const result = fn()
        assertWriteFence()
        ensureOpen()
        db.exec('COMMIT')
        txDepth = 0
        const committed = txSettledEvents
        txSettledEvents = []
        if (committed.length > 0) flushSettledEvents(committed)
        return result
      } catch (error) {
        txSettledEvents = []
        try {
          if (!closed) db.exec('ROLLBACK')
        } catch {} finally {
          txDepth = 0
        }
        throw error
      }
    }
    const sp = `sp_${txDepth}`
    const settledMark = txSettledEvents.length
    db.exec(`SAVEPOINT ${sp}`)
    txDepth += 1
    try {
      const result = fn()
      assertWriteFence()
      ensureOpen()
      db.exec(`RELEASE SAVEPOINT ${sp}`)
      txDepth -= 1
      return result
    } catch (error) {
      txSettledEvents.length = settledMark
      try {
        if (!closed) {
          try { db.exec(`ROLLBACK TO SAVEPOINT ${sp}`) } catch {}
          try { db.exec(`RELEASE SAVEPOINT ${sp}`) } catch {}
        }
      } finally {
        txDepth -= 1
      }
      throw error
    }
  }

  function enqueueReadyInternal(workRow, priorityOverride, reason, ts) {
    const chosenPriority = priorityOverride ?? (workRow.kind === 'foreground' ? 'foreground' : workRow.priority)
    const rank = rankOf(chosenPriority)
    stmt.upsertReady.run(workRow.work_id, workRow.bot_id, chosenPriority, rank, toSql(reason), ts, ts)
  }

  const isGroupRelayWork = workRow => workRow?.kind === 'room_work'
    && (workRow.origin_kind === 'group' || workRow.origin_kind === 'group_report')

  // Group-relay works (`groups.js`) manage paused children via user Continue / room messages,
  // so they count every open required wait; foreground chats NEVER block incoming results or
  // answers behind required waits (`call`, `ask`, `approval`, `user_question`, `secret`) —
  // active live turns/approvals are gated at session dispatch by `dsh-adapter.js` (#2808);
  // other non-group works exclude held/dead call children so a paused or needs_verification
  // wait never starves sibling results.
  const blockingRequiredWaitsFor = workRow => {
    if (isGroupRelayWork(workRow)) return stmt.countOpenRequiredWaits.get(workRow.work_id).n
    if (workRow?.kind === 'foreground') return 0
    return stmt.countBlockingRequiredWaits.get(workRow.work_id).n
  }

  // Wakes a schedulable work (`waiting`, `idle`, or already `queued` whose `ready` row may
  // be missing or at lower priority) inside an active write transaction. Returns `'woken'`
  // when enqueued to `ready`, `'running'` when an in-flight turn will see the unread inbox
  // on yield, or `undefined` when held/terminal.
  function wakeWorkIfSchedulable(workRow, { priority, reason, ts }) {
    if (!workRow || TERMINAL_WORK_STATUSES.has(workRow.status)) return undefined
    if (workRow.status === 'waiting' || workRow.status === 'idle' || workRow.status === 'queued') {
      if (workRow.status !== 'queued') {
        db.prepare("UPDATE works SET status = 'queued', updated_at = ? WHERE work_id = ?").run(ts, workRow.work_id)
      }
      const refreshed = stmt.getWork.get(workRow.work_id)
      enqueueReadyInternal(refreshed, priority ?? (refreshed.kind === 'foreground' ? 'foreground' : refreshed.priority), reason, ts)
      return 'woken'
    }
    if (workRow.status === 'running') return 'running'
    return undefined
  }

  // #1656: when a delegated work is interrupted mid-turn (transport-class failure) after
  // tool execution, it is held in `needs_verification` so side effects are never duplicated
  // — but without a notice nobody ever learns the work stopped progressing: the caller waits
  // forever and reports the Bot as still working. Notify each live caller exactly once
  // (dedup key per call) with the work ref, a summary of what ran, and the actionable path
  // (`cancel_work` + `delegate_work` afresh). Fail-closed semantics stay untouched: nothing
  // is auto-settled, auto-resumed, or re-run here.
  const INTERRUPTION_NOTICE_REASONS = new Set(['transient_failure_after_tool_execution', 'transient_failure_exhausted', 'failed_with_interrupted_tools'])
  function notifyInterruptionInternal(workRow, { ts, toolNames, toolCalls, failure } = {}) {
    if (!workRow || workRow.status !== 'needs_verification') return
    if (!INTERRUPTION_NOTICE_REASONS.has(workRow.pause_reason)) return
    // Foreground work belongs to the user, and room fan-out relay works (chain/caller/call
    // rows, marked `meta.kind: room_*`) already surface interruptions through the group's own
    // channel — only genuine bot-to-bot delegations need this notice, including delegations
    // a member makes inside a group from its own non-relay work.
    if (workRow.kind === 'foreground') return
    const childMeta = fromJson(workRow.meta_json)
    if (typeof childMeta?.kind === 'string' && childMeta.kind.startsWith('room_')) return
    const toolList = Array.isArray(toolNames) ? toolNames.filter(Boolean).slice(0, 8) : []
    const ranSummary = toolList.length > 0
      ? `it had already run: ${toolList.join(', ')}`
      : (Number.isFinite(toolCalls) && toolCalls > 0 ? `it had already run ${toolCalls} tool${toolCalls === 1 ? '' : 's'}` : 'it may have partially executed tools')
    const ref = workRow.work_ref ?? workRow.work_id
    const failureLine = failure?.code ? ` (${failure.code}${failure.status ? ` ${failure.status}` : ''})` : ''
    for (const call of stmt.openCallsForChild.all(workRow.work_id)) {
      const parent = stmt.getWork.get(call.parent_work_id)
      if (!parent || TERMINAL_WORK_STATUSES.has(parent.status)) continue
      const dedupKey = `call:${call.call_id}:interrupted`
      if (stmt.getInboxByDedup.get(parent.work_id, dedupKey)) continue
      const renderedText = `[Work #${ref} interrupted${failureLine}] The delegated work is paused awaiting verification: the turn carrying it was interrupted after tool execution, so it is held to avoid duplicating side effects — ${ranSummary}. It will not make further progress or report back on its own. Decide what to do: use cancel_work on #${ref} to close it, then delegate_work again if the task is still needed (the session history keeps its completed tool results, so a fresh delegation can pick up where it stopped).`
      const seq = stmt.nextInboxSeq.get(parent.work_id).next_seq
      stmt.insertInbox.run(
        parent.work_id,
        seq,
        dedupKey,
        'result',
        workRow.logical_address,
        workRow.bot_id,
        call.call_id,
        null,
        null,
        null,
        renderedText.slice(0, 400),
        toJson({
          role: 'reply',
          replyTo: workRow.work_id,
          ...(workRow.work_ref ? { workRef: workRow.work_ref } : {}),
          interrupted: true,
          held: true,
          renderedText,
          ...(toolList.length > 0 ? { toolNames: toolList } : {}),
          ...(failure !== undefined ? { error: failure } : {}),
          source: { replyTo: workRow.work_id, ...(workRow.work_ref ? { workRef: workRow.work_ref } : {}) },
        }),
        null,
        0,
        null,
        ts,
      )
      const latestParent = stmt.getWork.get(parent.work_id)
      if (latestParent && (latestParent.kind === 'foreground' || blockingRequiredWaitsFor(latestParent) === 0)) {
        wakeWorkIfSchedulable(latestParent, {
          priority: latestParent.kind === 'foreground' ? 'foreground' : latestParent.priority,
          reason: 'interrupted_child_notice',
          ts,
        })
      }
    }
  }

  // Pausing or holding (`paused` / `needs_verification`) the last live child of a non-group
  // parent that already holds unread waking results (e.g. from finished siblings) unblocks
  // that parent immediately instead of stranding those results behind a held child.
  function unblockParentsOfHeldWorksInternal(targetWorkIds, ts, reason = 'sibling_paused_unblock') {
    const wokenParents = []
    const checkedParents = new Set()
    const heldSet = new Set(targetWorkIds)
    for (const targetWorkId of targetWorkIds) {
      for (const call of stmt.openCallsForChild.all(targetWorkId)) {
        const parentId = call.parent_work_id
        if (!parentId || checkedParents.has(parentId) || heldSet.has(parentId)) continue
        checkedParents.add(parentId)
        const parent = stmt.getWork.get(parentId)
        if (!parent || TERMINAL_WORK_STATUSES.has(parent.status) || isGroupRelayWork(parent)) continue
        if (parent.status !== 'waiting' && parent.status !== 'idle' && parent.status !== 'queued') continue
        if (blockingRequiredWaitsFor(parent) > 0) continue
        if (stmt.hasUnreadWakingAfter.get(parentId, 0) === undefined) continue
        if (wakeWorkIfSchedulable(parent, {
          priority: parent.kind === 'foreground' ? 'foreground' : parent.priority,
          reason,
          ts,
        }) === 'woken') {
          wokenParents.push(parentId)
        }
      }
    }
    return wokenParents
  }

  function detectWaitCycle(workId, targetWorkId, { kinds = ['call'] } = {}) {
    ensureOpen()
    nonEmptyString(workId, 'workId')
    nonEmptyString(targetWorkId, 'targetWorkId')
    const kindSet = new Set(kinds)
    if (workId === targetWorkId) {
      return { hasCycle: true, path: [workId, targetWorkId] }
    }
    const queue = [[targetWorkId, [workId, targetWorkId]]]
    const visited = new Set([targetWorkId])
    while (queue.length > 0) {
      const [current, path] = queue.shift()
      const edges = stmt.openWorkWaitTargets.all(current)
      for (const edge of edges) {
        if (!kindSet.has(edge.kind)) continue
        const next = edge.target_work_id
        if (next === workId) {
          return { hasCycle: true, path: [...path, workId] }
        }
        if (!visited.has(next)) {
          visited.add(next)
          queue.push([next, [...path, next]])
        }
      }
    }
    return { hasCycle: false, path: [] }
  }

  function ensureForegroundWork({
    botId,
    workId,
    logicalAddress,
    sessionId,
    workspaceDir,
    executionKind = 'dsh',
    privacyScoped = false,
    meta,
  }) {
    nonEmptyString(botId, 'botId')
    return transaction(() => {
      const existing = stmt.getForegroundWork.get(botId)
      if (existing) return { work: mapWork(existing), created: false }
      const ts = now()
      const id = workId ?? `fg:${botId}`
      const address = logicalAddress ?? `foreground:${botId}`
      const terminalExisting = stmt.getWork.get(id)
      if (terminalExisting) {
        db.prepare(`
          UPDATE works
          SET status = 'idle',
              session_id = COALESCE(?, session_id),
              finished_at = NULL,
              updated_at = ?
          WHERE work_id = ?
        `).run(toSql(sessionId), ts, id)
        return { work: mapWork(stmt.getWork.get(id)), created: false }
      }
      stmt.insertWork.run(
        id,
        null,
        botId,
        'foreground',
        address,
        'idle',
        'foreground',
        1,
        id,
        null,
        null,
        null,
        'foreground',
        null,
        null,
        null,
        null,
        privacyScoped ? 'private' : 'direct',
        privacyScoped ? 1 : 0,
        toSql(sessionId),
        oneOf(executionKind, EXECUTION_KINDS, 'executionKind'),
        canonicalizeWorkspaceDir(workspaceDir),
        'write',
        toJson(meta),
        ts,
        ts,
      )
      return { work: mapWork(stmt.getWork.get(id)), created: true }
    })
  }

  function createWork({
    workId,
    workRef,
    botId,
    kind = 'task',
    logicalAddress,
    status = 'idle',
    priority,
    rootWorkId,
    parentWorkId,
    roomId,
    title,
    originKind,
    imOrigin,
    apiRunId,
    apiIdempotencyKey,
    apiMeta,
    visibility,
    privacyScoped = false,
    sessionId,
    executionKind = 'dsh',
    workspaceDir,
    workspaceMode = 'write',
    meta,
  }) {
    nonEmptyString(botId, 'botId')
    oneOf(kind, WORK_KINDS, 'kind')
    oneOf(status, WORK_STATUSES, 'status')
    oneOf(executionKind, EXECUTION_KINDS, 'executionKind')
    oneOf(workspaceMode, WORKSPACE_MODES, 'workspaceMode')
    const resolvedPriority = priority ?? (kind === 'foreground' ? 'foreground' : 'background')
    oneOf(resolvedPriority, PRIORITIES, 'priority')
    const resolvedVisibility = visibility ?? (privacyScoped ? 'private' : (roomId ? 'room' : 'direct'))
    oneOf(resolvedVisibility, VISIBILITIES, 'visibility')

    if (privacyScoped && resolvedVisibility === 'room') {
      throw new CoordinationError('coordination/privacy_escalation', 'Privacy-scoped work cannot be created with room visibility')
    }

    return transaction(() => {
      if (apiIdempotencyKey) {
        const existingByIdem = stmt.getWorkByApiIdem.get(apiIdempotencyKey)
        if (existingByIdem) return { work: mapWork(existingByIdem), created: false, deduplicated: true }
      }
      if (apiRunId) {
        const existingByRun = stmt.getWorkByApiRun.get(apiRunId)
        if (existingByRun) return { work: mapWork(existingByRun), created: false, deduplicated: true }
      }
      if (kind === 'foreground') {
        const existingFg = stmt.getForegroundWork.get(botId)
        if (existingFg) {
          throw new CoordinationError('coordination/foreground_exists', `Bot ${botId} already has an active foreground work`, { workId: existingFg.work_id })
        }
      }

      const id = workId ?? `w_${idGenerator()}`
      const existingById = stmt.getWork.get(id)
      if (existingById) return { work: mapWork(existingById), created: false, deduplicated: true }

      let effectiveRoot = rootWorkId ?? id
      if (parentWorkId && !rootWorkId) {
        const parent = stmt.getWork.get(parentWorkId)
        if (!parent) {
          throw new CoordinationError('coordination/not_found', `Parent work ${parentWorkId} not found`)
        }
        // Foreground chats are permanent interactive anchors, not shared causal chains:
        // each work spawned from foreground starts its own isolated causal chain.
        effectiveRoot = parent.kind === 'foreground' ? id : (parent.root_work_id ?? parent.work_id)
      }

      const address = logicalAddress
        ?? (kind === 'foreground'
          ? `foreground:${botId}`
          : kind === 'room_work' && roomId
            ? `room:${roomId}:${botId}`
            : `task:${id}`)
      const ts = now()
      stmt.insertWork.run(
        id,
        toSql(workRef),
        botId,
        kind,
        address,
        status,
        resolvedPriority,
        1,
        effectiveRoot,
        toSql(parentWorkId),
        toSql(roomId),
        toSql(title),
        toSql(originKind),
        toJson(imOrigin),
        toSql(apiRunId),
        toSql(apiIdempotencyKey),
        toJson(apiMeta),
        resolvedVisibility,
        privacyScoped ? 1 : 0,
        toSql(sessionId),
        executionKind,
        canonicalizeWorkspaceDir(workspaceDir),
        workspaceMode,
        toJson(meta),
        ts,
        ts,
      )
      const createdRow = stmt.getWork.get(id)
      if (status === 'queued') {
        enqueueReadyInternal(createdRow, resolvedPriority, 'created', ts)
      }
      return { work: mapWork(createdRow), created: true, deduplicated: false }
    })
  }

  function clearPendingSessionBindMeta(existing, ts) {
    if (!existing?.meta_json) return
    const meta = fromJson(existing.meta_json)
    if (!meta || meta.pendingSessionBind !== true) return
    const next = { ...meta }
    delete next.pendingSessionBind
    db.prepare('UPDATE works SET meta_json = ?, updated_at = ? WHERE work_id = ?')
      .run(Object.keys(next).length > 0 ? toJson(next) : null, ts, existing.work_id)
  }

  function rebindSession(workId, sessionId, { executionKind, workspaceDir, enqueue = false, clearPendingBind = enqueue, reason = 'session_bound' } = {}) {
    nonEmptyString(workId, 'workId')
    if (executionKind !== undefined) oneOf(executionKind, EXECUTION_KINDS, 'executionKind')
    return transaction(() => {
      const existing = stmt.getWork.get(workId)
      if (!existing) throw new CoordinationError('coordination/not_found', `Work ${workId} not found`)
      const ts = now()
      stmt.rebindSession.run(
        toSql(sessionId),
        toSql(executionKind),
        toSql(workspaceDir !== undefined ? canonicalizeWorkspaceDir(workspaceDir) : undefined),
        ts,
        workId,
      )
      if (clearPendingBind) {
        clearPendingSessionBindMeta(existing, ts)
      }
      if (enqueue && (existing.status === 'idle' || existing.status === 'waiting')) {
        db.prepare(`
          UPDATE works
          SET status = 'queued',
              claim_token = NULL,
              claim_owner = NULL,
              claimed_at = NULL,
              active_delivery_key = NULL,
              active_turn = NULL,
              updated_at = ?
          WHERE work_id = ?
        `).run(ts, workId)
        const refreshed = stmt.getWork.get(workId)
        enqueueReadyInternal(refreshed, refreshed.kind === 'foreground' ? 'foreground' : refreshed.priority, reason, ts)
      }
      return mapWork(stmt.getWork.get(workId))
    })
  }

  function updateApiMeta(workId, patch) {
    nonEmptyString(workId, 'workId')
    return transaction(() => {
      const existing = stmt.getWork.get(workId)
      if (!existing) throw new CoordinationError('coordination/not_found', `Work ${workId} not found`)
      const current = fromJson(existing.api_meta_json) ?? {}
      const next = typeof patch === 'function' ? patch(current) : { ...current, ...patch }
      db.prepare('UPDATE works SET api_meta_json = ?, updated_at = ? WHERE work_id = ?').run(toJson(next), now(), workId)
      return mapWork(stmt.getWork.get(workId))
    })
  }

  function clearApiIdempotencyKey(workId) {
    nonEmptyString(workId, 'workId')
    return transaction(() => {
      db.prepare('UPDATE works SET api_idempotency_key = NULL, updated_at = ? WHERE work_id = ?').run(now(), workId)
    })
  }

  function updateWorkMeta(workId, patch) {
    nonEmptyString(workId, 'workId')
    return transaction(() => {
      const existing = stmt.getWork.get(workId)
      if (!existing) throw new CoordinationError('coordination/not_found', `Work ${workId} not found`)
      const current = fromJson(existing.meta_json) ?? {}
      const next = typeof patch === 'function' ? patch(current) : { ...current, ...patch }
      db.prepare('UPDATE works SET meta_json = ?, updated_at = ? WHERE work_id = ?').run(toJson(next), now(), workId)
      return mapWork(stmt.getWork.get(workId))
    })
  }

  function receiveMessage({
    workId,
    kind,
    dedupKey,
    senderAddress,
    senderBotId,
    callId,
    waitId,
    targetRevision,
    bodyRef,
    bodyPreview,
    payload,
    priority,
    wake,
    dshIdempotencyKey,
  }) {
    nonEmptyString(workId, 'workId')
    oneOf(kind, INBOX_KINDS, 'kind')
    if (priority !== undefined) oneOf(priority, PRIORITIES, 'priority')

    return transaction(() => {
      const work = stmt.getWork.get(workId)
      if (!work) throw new CoordinationError('coordination/not_found', `Work ${workId} not found`)

      if (dedupKey !== undefined && dedupKey !== null) {
        const existing = stmt.getInboxByDedup.get(workId, dedupKey)
        if (existing) {
          const wasArchived = existing.archived === 1
          return {
            accepted: true,
            deduplicated: true,
            archived: wasArchived,
            message: mapInbox(existing),
            work: mapWork(work),
            readyEnqueued: false,
          }
        }
      }

      const ts = now()
      const terminal = TERMINAL_WORK_STATUSES.has(work.status)
      if (terminal) {
        if (kind === 'result' || kind === 'note') {
          const seq = stmt.nextInboxSeq.get(workId).next_seq
          stmt.insertInbox.run(
            workId,
            seq,
            toSql(dedupKey),
            kind,
            toSql(senderAddress),
            toSql(senderBotId),
            toSql(callId),
            toSql(waitId),
            toSql(targetRevision),
            toSql(bodyRef),
            toSql(bodyPreview),
            toJson(payload),
            ts,
            1,
            toSql(dshIdempotencyKey),
            ts,
          )
          return {
            accepted: true,
            deduplicated: false,
            archived: true,
            message: mapInbox(stmt.getInboxRow.get(workId, seq)),
            work: mapWork(work),
            readyEnqueued: false,
          }
        }
        return {
          accepted: false,
          deduplicated: false,
          archived: false,
          reason: 'work_terminal',
          status: work.status,
          work: mapWork(work),
          readyEnqueued: false,
        }
      }

      let effectiveRevision = work.revision
      if (kind === 'revise') {
        stmt.bumpRevision.run(ts, workId)
        effectiveRevision += 1
      }

      const seq = stmt.nextInboxSeq.get(workId).next_seq
      stmt.insertInbox.run(
        workId,
        seq,
        toSql(dedupKey),
        kind,
        toSql(senderAddress),
        toSql(senderBotId),
        toSql(callId),
        toSql(waitId),
        toSql(targetRevision ?? (kind === 'revise' ? effectiveRevision : null)),
        toSql(bodyRef),
        toSql(bodyPreview),
        toJson(payload),
        null,
        0,
        toSql(dshIdempotencyKey),
        ts,
      )

      if (kind === 'answer' && waitId) {
        const waitRow = stmt.getWait.get(waitId)
        if (waitRow && waitRow.work_id === workId && waitRow.status === 'open') {
          stmt.closeWait.run('resolved', toJson({ seq, bodyRef, bodyPreview }), ts, ts, waitId)
        }
      }
      if (kind === 'result' && wake === true) {
        stmt.cancelStaleRequiredCallWaits.run(ts, ts, workId)
      }

      // Strict invariant: `note` NEVER sets ready and NEVER wakes a work.
      let readyEnqueued = false
      const refreshed = stmt.getWork.get(workId)
      const isNote = kind === 'note'
      const blockingReqWaits = blockingRequiredWaitsFor(refreshed)

      let shouldWake = false
      if (!isNote && wake !== false) {
        if (kind === 'request' || kind === 'revise' || kind === 'ask') {
          shouldWake = true
        } else if (kind === 'answer') {
          shouldWake = blockingReqWaits === 0
        } else if (kind === 'result') {
          shouldWake = wake === true && blockingReqWaits === 0
        }
      }

      if (shouldWake && (refreshed.status === 'idle' || refreshed.status === 'queued' || refreshed.status === 'waiting')) {
        let readyPriority = priority
        if (!readyPriority) {
          if (refreshed.kind === 'foreground') readyPriority = 'foreground'
          else if (kind === 'ask' || kind === 'revise' || kind === 'answer') readyPriority = 'interactive'
          else readyPriority = refreshed.priority
        }
        if (refreshed.status !== 'queued') {
          db.prepare("UPDATE works SET status = 'queued', updated_at = ? WHERE work_id = ?").run(ts, workId)
        }
        enqueueReadyInternal(refreshed, readyPriority, kind, ts)
        readyEnqueued = true
      }

      return {
        accepted: true,
        deduplicated: false,
        archived: false,
        message: mapInbox(stmt.getInboxRow.get(workId, seq)),
        work: mapWork(stmt.getWork.get(workId)),
        readyEnqueued,
      }
    })
  }

  function addWait({
    waitId,
    workId,
    kind,
    targetId,
    targetWorkId,
    required = true,
    meta,
  }) {
    nonEmptyString(workId, 'workId')
    oneOf(kind, WAIT_KINDS, 'kind')
    nonEmptyString(targetId, 'targetId')
    return transaction(() => {
      const work = stmt.getWork.get(workId)
      if (!work) throw new CoordinationError('coordination/not_found', `Work ${workId} not found`)
      if (TERMINAL_WORK_STATUSES.has(work.status)) {
        throw new CoordinationError('coordination/work_terminal', `Cannot add wait to terminal work ${workId}`)
      }
      if (waitId !== undefined) {
        const existingById = stmt.getWait.get(waitId)
        if (existingById) {
          if (existingById.work_id === workId && existingById.kind === kind && existingById.target_id === targetId) {
            return { wait: mapWait(existingById), created: false }
          }
          throw new CoordinationError(
            'coordination/conflict',
            `Wait ${waitId} already exists for ${existingById.work_id} (${existingById.kind}:${existingById.target_id})`,
          )
        }
      }
      const existing = stmt.getOpenWaitByTarget.get(workId, kind, targetId)
      if (existing) return { wait: mapWait(existing), created: false }

      if (targetWorkId) {
        const target = stmt.getWork.get(targetWorkId)
        if (!target) throw new CoordinationError('coordination/not_found', `Target work ${targetWorkId} not found`)
        if (kind === 'call') {
          const check = detectWaitCycle(workId, targetWorkId, { kinds: ['call'] })
          if (check.hasCycle) {
            throw new CoordinationError(
              'coordination/wait_cycle',
              `Adding call wait ${workId} -> ${targetWorkId} would form a cycle`,
              { cycle: check.path, suggestedAction: 'ask' },
            )
          }
        } else if (kind === 'ask') {
          const check = detectWaitCycle(workId, targetWorkId, { kinds: ['ask'] })
          if (check.hasCycle) {
            throw new CoordinationError(
              'coordination/ask_cycle',
              `Adding ask wait ${workId} -> ${targetWorkId} would form a mutual-questioning cycle`,
              { cycle: check.path, suggestedAction: 'user_question' },
            )
          }
        }
      }

      const id = waitId ?? `wt_${idGenerator()}`
      const ts = now()
      stmt.insertWait.run(id, workId, kind, targetId, toSql(targetWorkId), required ? 1 : 0, toJson(meta), ts, ts)
      return { wait: mapWait(stmt.getWait.get(id)), created: true }
    })
  }

  function createCall({
    callId,
    parentWorkId,
    childWorkId,
    callerBotId,
    calleeBotId,
    returnAddress,
    visibleScope = 'direct',
    roomId,
    explicitPublish = false,
    required = true,
    waitId,
    initialMessage,
    meta,
  }) {
    nonEmptyString(parentWorkId, 'parentWorkId')
    nonEmptyString(childWorkId, 'childWorkId')
    nonEmptyString(callerBotId, 'callerBotId')
    nonEmptyString(calleeBotId, 'calleeBotId')
    oneOf(visibleScope, VISIBILITIES, 'visibleScope')

    return transaction(() => {
      const parent = stmt.getWork.get(parentWorkId)
      if (!parent) throw new CoordinationError('coordination/not_found', `Parent work ${parentWorkId} not found`)
      if (TERMINAL_WORK_STATUSES.has(parent.status)) {
        throw new CoordinationError('coordination/work_terminal', `Parent work ${parentWorkId} is terminal`)
      }
      const child = stmt.getWork.get(childWorkId)
      if (!child) throw new CoordinationError('coordination/not_found', `Child work ${childWorkId} not found`)
      if (TERMINAL_WORK_STATUSES.has(child.status)) {
        throw new CoordinationError('coordination/work_terminal', `Child work ${childWorkId} is terminal`)
      }

      if ((child.privacy_scoped === 1 || child.visibility === 'private') && visibleScope === 'room' && !explicitPublish) {
        throw new CoordinationError(
          'coordination/privacy_escalation',
          'Privacy-scoped work cannot implicitly escalate call visibility to room',
        )
      }

      const id = callId ?? `c_${idGenerator()}`
      const existingCall = stmt.getCall.get(id)
      if (existingCall) {
        const existingWait = stmt.getOpenWaitByTarget.get(parentWorkId, 'call', id)
        return {
          call: mapCall(existingCall),
          wait: mapWait(existingWait),
          childMessage: undefined,
          childWork: mapWork(child),
          created: false,
        }
      }

      const cycleCheck = detectWaitCycle(parentWorkId, childWorkId, { kinds: ['call'] })
      if (cycleCheck.hasCycle) {
        throw new CoordinationError(
          'coordination/wait_cycle',
          `Delegation ${parentWorkId} -> ${childWorkId} would create a wait cycle`,
          { cycle: cycleCheck.path, suggestedAction: 'ask' },
        )
      }

      const lockedReturnAddress = returnAddress ?? parent.logical_address
      const ts = now()
      stmt.insertCall.run(
        id,
        parentWorkId,
        childWorkId,
        callerBotId,
        calleeBotId,
        lockedReturnAddress,
        visibleScope,
        toSql(roomId ?? parent.room_id ?? child.room_id),
        child.revision,
        toJson(meta),
        ts,
        ts,
      )

      if (child.parent_work_id === null) {
        const nextRoot = parent.kind === 'foreground' ? childWorkId : parent.root_work_id
        db.prepare('UPDATE works SET parent_work_id = ?, root_work_id = ?, updated_at = ? WHERE work_id = ?')
          .run(parentWorkId, nextRoot, ts, childWorkId)
      }

      const { wait } = addWait({
        waitId: waitId ?? `wt_call_${id}`,
        workId: parentWorkId,
        kind: 'call',
        targetId: id,
        targetWorkId: childWorkId,
        required,
        meta: { callId: id, calleeBotId },
      })

      let childMessage
      if (initialMessage) {
        const received = receiveMessage({
          workId: childWorkId,
          kind: 'request',
          dedupKey: initialMessage.dedupKey ?? `call:${id}:request`,
          senderAddress: initialMessage.senderAddress ?? lockedReturnAddress,
          senderBotId: initialMessage.senderBotId ?? callerBotId,
          callId: id,
          bodyRef: initialMessage.bodyRef,
          bodyPreview: initialMessage.bodyPreview,
          payload: initialMessage.payload,
          priority: initialMessage.priority,
          dshIdempotencyKey: initialMessage.dshIdempotencyKey,
          ...(initialMessage.wake === false ? { wake: false } : {}),
        })
        childMessage = received.message
      }

      return {
        call: mapCall(stmt.getCall.get(id)),
        wait,
        childMessage,
        childWork: mapWork(stmt.getWork.get(childWorkId)),
        created: true,
      }
    })
  }

  function askBack({
    waitId,
    askerWorkId,
    targetWorkId,
    dedupKey,
    bodyRef,
    bodyPreview,
    payload,
    meta,
  }) {
    nonEmptyString(askerWorkId, 'askerWorkId')
    nonEmptyString(targetWorkId, 'targetWorkId')
    return transaction(() => {
      const asker = stmt.getWork.get(askerWorkId)
      if (!asker) throw new CoordinationError('coordination/not_found', `Asker work ${askerWorkId} not found`)
      const target = stmt.getWork.get(targetWorkId)
      if (!target) throw new CoordinationError('coordination/not_found', `Target work ${targetWorkId} not found`)
      if (TERMINAL_WORK_STATUSES.has(target.status)) {
        throw new CoordinationError('coordination/work_terminal', `Target work ${targetWorkId} is terminal`)
      }

      const id = waitId ?? `ask_${idGenerator()}`
      const { wait } = addWait({
        waitId: id,
        workId: askerWorkId,
        kind: 'ask',
        targetId: id,
        targetWorkId,
        required: true,
        meta,
      })

      const delivered = receiveMessage({
        workId: targetWorkId,
        kind: 'ask',
        dedupKey: dedupKey ?? `ask:${id}`,
        senderAddress: asker.logical_address,
        senderBotId: asker.bot_id,
        waitId: id,
        bodyRef,
        bodyPreview,
        payload,
      })

      return {
        wait,
        message: delivered.message,
        targetWork: delivered.work,
        readyEnqueued: delivered.readyEnqueued,
      }
    })
  }

  function resolveWait({
    waitId,
    workId,
    kind,
    targetId,
    status = 'resolved',
    resolution,
    inboxMessage,
    wake = true,
  }) {
    if (status !== 'resolved' && status !== 'cancelled') {
      throw new CoordinationError('coordination/invalid_argument', 'resolveWait status must be resolved or cancelled')
    }
    return transaction(() => {
      let waitRow
      if (waitId) {
        waitRow = stmt.getWait.get(waitId)
      } else if (workId && kind && targetId) {
        waitRow = stmt.getOpenWaitByTarget.get(workId, kind, targetId)
      } else {
        throw new CoordinationError('coordination/invalid_argument', 'resolveWait requires waitId or (workId, kind, targetId)')
      }
      if (!waitRow) {
        return { resolved: false, alreadyClosed: false, notFound: true, wait: undefined, workWoken: false }
      }
      if (waitRow.status !== 'open') {
        return {
          resolved: false,
          alreadyClosed: true,
          notFound: false,
          wait: mapWait(waitRow),
          work: mapWork(stmt.getWork.get(waitRow.work_id)),
          workWoken: false,
        }
      }

      const workBefore = stmt.getWork.get(waitRow.work_id)
      const beforeRequired = stmt.countOpenRequiredWaits.get(waitRow.work_id).n
      const beforeBlocking = workBefore ? blockingRequiredWaitsFor(workBefore) : 0
      const ts = now()
      stmt.closeWait.run(status, toJson(resolution), ts, ts, waitRow.wait_id)
      const afterRequired = stmt.countOpenRequiredWaits.get(waitRow.work_id).n

      let deliveredMsg
      if (inboxMessage) {
        const res = receiveMessage({
          workId: waitRow.work_id,
          kind: inboxMessage.kind ?? 'answer',
          dedupKey: inboxMessage.dedupKey ?? `wait:${waitRow.wait_id}:${status}`,
          senderAddress: inboxMessage.senderAddress,
          senderBotId: inboxMessage.senderBotId,
          callId: inboxMessage.callId,
          waitId: waitRow.wait_id,
          bodyRef: inboxMessage.bodyRef,
          bodyPreview: inboxMessage.bodyPreview,
          payload: inboxMessage.payload,
          wake: false,
        })
        deliveredMsg = res.message
      }

      const workRow = stmt.getWork.get(waitRow.work_id)
      const afterBlocking = workRow ? blockingRequiredWaitsFor(workRow) : 0
      let workWoken = false
      const allRequiredCleared = beforeRequired > 0 && afterRequired === 0
      const allBlockingCleared = beforeBlocking > 0 && afterBlocking === 0
      const canWakeNullClaimRunning = workRow?.status === 'running'
        && workRow.claim_token === null
        && workRow.active_delivery_key === null
        && !isGroupRelayWork(workRow)
        && workRow.api_run_id === null
        && (workRow.origin_kind ?? '') !== 'request_dedup'
      if (workRow && (workRow.status === 'waiting' || workRow.status === 'idle' || workRow.status === 'queued' || canWakeNullClaimRunning)) {
        if (wake === false) {
          if (allRequiredCleared && workRow.status === 'waiting') {
            db.prepare("UPDATE works SET status = 'idle', updated_at = ? WHERE work_id = ?").run(ts, workRow.work_id)
          }
        } else if ((workRow.kind === 'foreground' && inboxMessage !== undefined) || allRequiredCleared || allBlockingCleared) {
          if (canWakeNullClaimRunning) {
            const nextMetaJson = withoutRequeuedClaimMeta(workRow.meta_json)
            db.prepare(`
              UPDATE works
              SET status = 'queued',
                  claim_owner = NULL,
                  claimed_at = NULL,
                  active_delivery_key = NULL,
                  active_turn = NULL,
                  meta_json = ?,
                  updated_at = ?
              WHERE work_id = ?
            `).run(nextMetaJson, ts, workRow.work_id)
          }
          const latestForWake = stmt.getWork.get(workRow.work_id)
          const priority = latestForWake.kind === 'foreground' ? 'foreground' : latestForWake.priority
          const wakeReason = afterRequired === 0
            ? 'waits_satisfied'
            : (latestForWake.kind === 'foreground' ? 'foreground_wait_resolved' : 'waits_satisfied')
          if (wakeWorkIfSchedulable(latestForWake, { priority, reason: wakeReason, ts }) === 'woken') {
            workWoken = true
          }
        }
      }

      return {
        resolved: true,
        alreadyClosed: false,
        notFound: false,
        wait: mapWait(stmt.getWait.get(waitRow.wait_id)),
        message: deliveredMsg,
        remainingRequiredWaits: afterRequired,
        work: mapWork(stmt.getWork.get(waitRow.work_id)),
        workWoken,
      }
    })
  }

  function peekReady({ botId, limit = 50 } = {}) {
    ensureOpen()
    const rows = botId
      ? stmt.listReadyBot.all(botId, limit)
      : stmt.listReadyAll.all(limit)
    return rows.map(mapReady)
  }

  // Allowlist metadata for restart-hydration fallback: ONLY a claim requeued by startup
  // recovery (`reconcileDeliveryStatus` / `requeueInterruptedWork`) may force-settle a
  // `queued` work via its non-retried original turn; manual pause/resume, new claims, and
  // terminal settlement immediately revoke that eligibility.
  const withRequeuedClaimMeta = (workRow) => {
    const meta = fromJson(workRow.meta_json) ?? {}
    if (typeof workRow.claim_token === 'string' && workRow.claim_token !== '') {
      return toJson({
        ...meta,
        requeuedClaim: {
          claimToken: workRow.claim_token,
          deliveryKey: typeof workRow.active_delivery_key === 'string' && workRow.active_delivery_key !== ''
            ? workRow.active_delivery_key
            : null,
          claimedRevision: workRow.claimed_revision ?? workRow.revision,
          claimedInboxSeq: workRow.claimed_inbox_seq ?? workRow.last_consumed_seq ?? 0,
        },
      })
    }
    if (meta.requeuedClaim === undefined) return workRow.meta_json
    const cleaned = { ...meta }
    delete cleaned.requeuedClaim
    return Object.keys(cleaned).length > 0 ? toJson(cleaned) : null
  }

  const withoutRequeuedClaimMeta = (metaJson) => {
    const meta = fromJson(metaJson)
    if (!meta || meta.requeuedClaim === undefined) return metaJson
    const cleaned = { ...meta }
    delete cleaned.requeuedClaim
    return Object.keys(cleaned).length > 0 ? toJson(cleaned) : null
  }

  const withClaimBatchMeta = (metaJson, priorReadSeqs) => {
    const base = withoutRequeuedClaimMeta(metaJson)
    const meta = fromJson(base)
    const hasPrior = Array.isArray(priorReadSeqs) && priorReadSeqs.length > 0
    if (!hasPrior && meta?.claimedPriorReadSeqs === undefined) return base
    const cleaned = { ...meta }
    if (hasPrior) cleaned.claimedPriorReadSeqs = priorReadSeqs
    else delete cleaned.claimedPriorReadSeqs
    return Object.keys(cleaned).length > 0 ? toJson(cleaned) : null
  }

  function claimReady({
    botId,
    workId,
    owner,
    excludeWorkIds,
    excludeSessionIds,
    candidateFilter,
  } = {}) {
    const excluded = excludeWorkIds instanceof Set
      ? excludeWorkIds
      : (Array.isArray(excludeWorkIds) && excludeWorkIds.length > 0 ? new Set(excludeWorkIds) : undefined)
    const excludedSessions = excludeSessionIds instanceof Set
      ? excludeSessionIds
      : (Array.isArray(excludeSessionIds) && excludeSessionIds.length > 0 ? new Set(excludeSessionIds) : undefined)
    return transaction(() => {
      const candidates = workId
        ? [stmt.getReady.get(workId)].filter(Boolean)
        : (botId ? stmt.listReadyBotUnbounded.all(botId) : stmt.listReadyAllUnbounded.all())

      for (const candidate of candidates) {
        if (excluded?.has(candidate.work_id)) continue
        const work = stmt.getWork.get(candidate.work_id)
        if (!work || TERMINAL_WORK_STATUSES.has(work.status) || work.status === 'running' || work.status === 'paused' || work.status === 'needs_verification' || work.status === 'stopping') {
          if (!work || TERMINAL_WORK_STATUSES.has(work.status) || work.status === 'paused' || work.status === 'needs_verification' || work.status === 'stopping') {
            stmt.deleteReady.run(candidate.work_id)
          }
          continue
        }
        if (excludedSessions && work.kind !== 'foreground' && work.session_id && excludedSessions.has(work.session_id)) continue
        if (typeof candidateFilter === 'function' && candidateFilter(mapWork(work)) !== true) continue

        const ts = now()
        const claimToken = `clm_${idGenerator()}`
        const maxSeq = stmt.maxInboxSeq.get(work.work_id).max_seq
        const unreadRows = stmt.unreadInbox.all(work.work_id)
        const unread = unreadRows.map(mapInbox)
        const unreadMessages = unread.filter(msg => msg.kind !== 'note')
        const notes = unread.filter(msg => msg.kind === 'note')
        const firstUnreadWakingSeq = unreadMessages[0]?.seq
        const wakingBoundary = firstUnreadWakingSeq !== undefined
          ? firstUnreadWakingSeq - 1
          : stmt.maxWakingInboxSeq.get(work.work_id).max_seq
        const claimedFromSeq = Math.max(work.last_consumed_seq ?? 0, wakingBoundary)
        const preReadRequestSeqs = firstUnreadWakingSeq !== undefined && maxSeq > firstUnreadWakingSeq
          ? prepareCached(
              "SELECT seq FROM inbox WHERE work_id = ? AND seq > ? AND seq <= ? AND read_at IS NOT NULL AND kind IN ('request', 'revise') ORDER BY seq ASC",
            ).all(work.work_id, claimedFromSeq, maxSeq).map(row => row.seq)
          : []

        stmt.deleteReady.run(work.work_id)
        // `claimed_from_seq` freezes the waking claim batch boundary separately from the
        // all-inbox `last_consumed_seq` watermark (which `capConsumedWatermark` keeps below
        // any earlier unread session-scoped note). Every request/revise row with `seq <=` it
        // was already consumed by an earlier batch, and any pre-read/dropped request/revise
        // row sitting inside a non-contiguous span is recorded in `meta.claimedPriorReadSeqs`
        // so `inflightRequestsOf` never misclassifies finished rows as in-flight. NULL on
        // rows claimed before this column existed.
        const nextMetaJson = withClaimBatchMeta(work.meta_json, preReadRequestSeqs)
        db.prepare(`
          UPDATE works
          SET status = 'running',
              claim_token = ?,
              claim_owner = ?,
              claimed_at = ?,
              claimed_revision = revision,
              claimed_inbox_seq = ?,
              claimed_from_seq = ?,
              started_at = COALESCE(started_at, ?),
              meta_json = ?,
              updated_at = ?
          WHERE work_id = ?
        `).run(claimToken, toSql(owner), ts, maxSeq, claimedFromSeq, ts, nextMetaJson, ts, work.work_id)

        return {
          work: mapWork(stmt.getWork.get(work.work_id)),
          claimToken,
          claimedRevision: work.revision,
          claimedInboxSeq: maxSeq,
          unreadMessages,
          notes,
        }
      }
      return undefined
    })
  }

  // Claims a non-foreground work for a user-card reply that was delivered straight into
  // the DSH session instead of through the coordination inbox. Unlike `claimReady`, this
  // consumes no inbox rows: the claimed watermark stays at `last_consumed_seq` so older
  // unread input still blocks settlement and is redelivered afterwards.
  function claimDirectContinuation({
    workId,
    owner,
    sessionId,
    idempotencyKey,
    continuationToken,
    ignoreWaitTargetIds,
  } = {}) {
    nonEmptyString(workId, 'workId')
    const ignoredWaits = ignoreWaitTargetIds instanceof Set
      ? ignoreWaitTargetIds
      : new Set(Array.isArray(ignoreWaitTargetIds) ? ignoreWaitTargetIds.filter(id => typeof id === 'string' && id !== '') : [])
    return transaction(() => {
      const work = stmt.getWork.get(workId)
      if (!work) throw new CoordinationError('coordination/not_found', `Work ${workId} not found`)
      if (TERMINAL_WORK_STATUSES.has(work.status)) {
        return { claimed: false, reason: 'work_terminal', status: work.status, work: mapWork(work) }
      }
      if (work.kind === 'foreground') {
        return { claimed: false, reason: 'foreground_work', status: work.status, work: mapWork(work) }
      }
      const meta = fromJson(work.meta_json) ?? {}
      const pendingContinuations = Array.isArray(meta.pendingDirectContinuations) ? meta.pendingDirectContinuations : []
      const pendingContinuation = pendingContinuations.find(item => item?.idempotencyKey === idempotencyKey)
      const activeContinuation = meta.activeDirectContinuation && typeof meta.activeDirectContinuation === 'object'
        ? meta.activeDirectContinuation
        : undefined
      const continuationTokenMatches = typeof continuationToken === 'string' && continuationToken !== ''
        && (pendingContinuation?.continuationToken === continuationToken
          || (activeContinuation?.idempotencyKey === idempotencyKey && activeContinuation?.continuationToken === continuationToken))
      const hasTokenBinding = typeof pendingContinuation?.continuationToken === 'string' && pendingContinuation.continuationToken !== ''
        || (activeContinuation?.idempotencyKey === idempotencyKey && typeof activeContinuation?.continuationToken === 'string' && activeContinuation.continuationToken !== '')
      if (typeof idempotencyKey === 'string' && idempotencyKey.startsWith('coord-direct:') && hasTokenBinding && !continuationTokenMatches) {
        return { claimed: false, reason: 'continuation_token_mismatch', status: work.status, work: mapWork(work) }
      }
      if (idempotencyKey !== undefined && work.active_delivery_key === idempotencyKey && work.status === 'running' && work.claim_token) {
        const activeClaimMatches = activeContinuation?.idempotencyKey === idempotencyKey
          && activeContinuation?.claimToken === work.claim_token
          && activeContinuation?.continuationToken === continuationToken
        if (hasTokenBinding && !activeClaimMatches) {
          return { claimed: false, reason: 'continuation_claim_conflict', status: work.status, work: mapWork(work) }
        }
        return {
          claimed: true,
          alreadyClaimed: true,
          work: mapWork(work),
          claimToken: work.claim_token,
          claimedRevision: work.claimed_revision ?? work.revision,
          claimedInboxSeq: work.claimed_inbox_seq ?? work.last_consumed_seq ?? 0,
          deliveryKey: work.active_delivery_key,
          throughSeq: work.claimed_inbox_seq ?? work.last_consumed_seq ?? 0,
        }
      }
      if (work.status === 'running' || work.status === 'stopping' || work.status === 'paused' || work.status === 'needs_verification') {
        return { claimed: false, reason: 'work_unavailable', status: work.status, work: mapWork(work) }
      }
      if (work.status !== 'idle' && work.status !== 'waiting' && work.status !== 'queued') {
        return { claimed: false, reason: 'work_unavailable', status: work.status, work: mapWork(work) }
      }
      const blockingWaits = db.prepare(`
        SELECT target_id FROM waits
        WHERE work_id = ? AND status = 'open' AND required = 1
      `).all(workId).filter(row => !ignoredWaits.has(row.target_id))
      if (blockingWaits.length > 0) {
        return { claimed: false, reason: 'required_waits_open', status: work.status, work: mapWork(work), waitTargetIds: blockingWaits.map(row => row.target_id) }
      }

      const ts = now()
      const claimToken = `clm_${idGenerator()}`
      const throughSeq = Math.max(0, work.last_consumed_seq ?? 0)
      const attempt = (work.delivery_attempt ?? 0) + 1
      const deliveryKey = idempotencyKey ?? `coord-direct:${workId}:rev${work.revision}:seq${throughSeq}:a${attempt}`
      stmt.deleteReady.run(workId)
      const nextMeta = {
        ...meta,
        activeDirectContinuation: {
          idempotencyKey: deliveryKey,
          continuationToken,
          claimToken,
          sessionId: sessionId ?? work.session_id ?? null,
          claimedAt: ts,
        },
        activeDelivery: {
          idempotencyKey: deliveryKey,
          throughSeq,
          exactSeq: null,
          consumesInbox: false,
        },
      }
      delete nextMeta.requeuedClaim
      delete nextMeta.claimedPriorReadSeqs
      db.prepare(`
        UPDATE works
        SET status = 'running',
            claim_token = ?,
            claim_owner = ?,
            claimed_at = ?,
            claimed_revision = revision,
            claimed_inbox_seq = ?,
            claimed_from_seq = ?,
            delivery_attempt = ?,
            active_delivery_key = ?,
            active_turn = NULL,
            last_delivered_seq = MAX(last_delivered_seq, ?),
            session_id = COALESCE(?, session_id),
            started_at = COALESCE(started_at, ?),
            meta_json = ?,
            updated_at = ?
        WHERE work_id = ?
      `).run(claimToken, toSql(owner), ts, throughSeq, throughSeq, attempt, deliveryKey, throughSeq, toSql(sessionId), ts, toJson(nextMeta), ts, workId)
      return {
        claimed: true,
        work: mapWork(stmt.getWork.get(workId)),
        claimToken,
        claimedRevision: work.revision,
        claimedInboxSeq: throughSeq,
        deliveryKey,
        throughSeq,
      }
    })
  }

  // Issues a deterministic DSH D2 idempotencyKey for the active delivery attempt before calling DSH send().
  function beginDeliveryAttempt({
    workId,
    claimToken,
    throughSeq,
    exactSeq,
    idempotencyKey,
    sessionId,
  }) {
    nonEmptyString(workId, 'workId')
    return transaction(() => {
      const work = stmt.getWork.get(workId)
      if (!work) throw new CoordinationError('coordination/not_found', `Work ${workId} not found`)
      if (claimToken !== undefined && work.claim_token !== claimToken) {
        throw new CoordinationError('coordination/claim_mismatch', `Claim token mismatch on work ${workId}`)
      }
      const attempt = (work.delivery_attempt ?? 0) + 1
      const hasExactSeq = Number.isInteger(exactSeq) && exactSeq > 0
      const deliveryThroughSeq = hasExactSeq
        ? 0
        : Math.max(0, Math.trunc(throughSeq ?? work.claimed_inbox_seq ?? 0))
      const bound = Math.max(work.last_delivered_seq ?? 0, deliveryThroughSeq)
      const deliveryKey = idempotencyKey ?? (hasExactSeq
        ? `coord:${workId}:rev${work.revision}:exact${exactSeq}:a${attempt}`
        : `coord:${workId}:rev${work.revision}:seq${bound}:a${attempt}`)
      const ts = now()
      if (hasExactSeq) {
        db.prepare(`
          UPDATE inbox
          SET dsh_idempotency_key = ?
          WHERE work_id = ? AND seq = ? AND read_at IS NULL
        `).run(deliveryKey, workId, exactSeq)
      }
      const meta = fromJson(work.meta_json) ?? {}
      const nextMeta = {
        ...meta,
        activeDelivery: {
          idempotencyKey: deliveryKey,
          throughSeq: deliveryThroughSeq,
          ...(hasExactSeq ? { exactSeq } : {}),
          consumesInbox: hasExactSeq || deliveryThroughSeq > 0,
        },
      }
      db.prepare(`
        UPDATE works
        SET delivery_attempt = ?,
            active_delivery_key = ?,
            claimed_inbox_seq = ?,
            last_delivered_seq = MAX(last_delivered_seq, ?),
            session_id = COALESCE(?, session_id),
            meta_json = ?,
            updated_at = ?
        WHERE work_id = ?
      `).run(
        attempt,
        deliveryKey,
        hasExactSeq ? (work.last_consumed_seq ?? 0) : work.claimed_inbox_seq,
        bound,
        toSql(sessionId),
        toJson(nextMeta),
        ts,
        workId,
      )
      return {
        deliveryKey,
        attempt,
        work: mapWork(stmt.getWork.get(workId)),
      }
    })
  }

  // Atomically advances `active_delivery_key` when a running claim launches an auto-retry
  // turn with a fresh DSH idempotencyKey, preserving `activeDelivery` inbox-consumption
  // semantics and clearing `active_turn` until the retry turn opens.
  function rotateDeliveryKey({
    workId,
    claimToken,
    expectedDeliveryKey,
    nextDeliveryKey,
  }) {
    nonEmptyString(workId, 'workId')
    nonEmptyString(nextDeliveryKey, 'nextDeliveryKey')
    return transaction(() => {
      const work = stmt.getWork.get(workId)
      if (!work || work.status !== 'running') return { rotated: false }
      if (typeof claimToken === 'string' && claimToken !== '' && work.claim_token !== claimToken) {
        return { rotated: false }
      }
      if (typeof expectedDeliveryKey === 'string' && expectedDeliveryKey !== '' && work.active_delivery_key !== expectedDeliveryKey) {
        return { rotated: false }
      }
      const ts = now()
      const attempt = (work.delivery_attempt ?? 0) + 1
      const prevDeliveryKey = work.active_delivery_key
      const meta = fromJson(work.meta_json) ?? {}
      const prevActiveDelivery = meta.activeDelivery && typeof meta.activeDelivery === 'object'
        ? meta.activeDelivery
        : undefined
      const activeExactSeq = Number.isInteger(prevActiveDelivery?.exactSeq) && prevActiveDelivery.exactSeq > 0
        ? prevActiveDelivery.exactSeq
        : null
      if (activeExactSeq !== null) {
        db.prepare(`
          UPDATE inbox
          SET dsh_idempotency_key = ?
          WHERE work_id = ? AND seq = ? AND read_at IS NULL
        `).run(nextDeliveryKey, workId, activeExactSeq)
      } else if (typeof prevDeliveryKey === 'string' && prevDeliveryKey !== '') {
        db.prepare(`
          UPDATE inbox
          SET dsh_idempotency_key = ?
          WHERE work_id = ? AND dsh_idempotency_key = ? AND read_at IS NULL
        `).run(nextDeliveryKey, workId, prevDeliveryKey)
      }
      const nextMeta = {
        ...meta,
        activeDelivery: prevActiveDelivery !== undefined
          ? {
              ...prevActiveDelivery,
              idempotencyKey: nextDeliveryKey,
            }
          : {
              idempotencyKey: nextDeliveryKey,
              throughSeq: work.claimed_inbox_seq ?? 0,
              consumesInbox: (work.claimed_inbox_seq ?? 0) > 0,
            },
      }
      db.prepare(`
        UPDATE works
        SET delivery_attempt = ?,
            active_delivery_key = ?,
            active_turn = NULL,
            meta_json = ?,
            updated_at = ?
        WHERE work_id = ?
      `).run(attempt, nextDeliveryKey, toJson(nextMeta), ts, workId)
      return {
        rotated: true,
        deliveryKey: nextDeliveryKey,
        attempt,
        work: mapWork(stmt.getWork.get(workId)),
      }
    })
  }

  function markDelivered(workId, throughSeq) {
    nonEmptyString(workId, 'workId')
    return transaction(() => {
      const work = stmt.getWork.get(workId)
      if (!work) throw new CoordinationError('coordination/not_found', `Work ${workId} not found`)
      db.prepare('UPDATE works SET last_delivered_seq = MAX(last_delivered_seq, ?), updated_at = ? WHERE work_id = ?')
        .run(Math.max(0, Math.trunc(throughSeq)), now(), workId)
      return mapWork(stmt.getWork.get(workId))
    })
  }

  // Keep `last_consumed_seq` from advancing past any unread session-scoped note skipped
  // by range acks, while leaving watermark progression untouched when none exist.
  const capConsumedWatermark = (workId, bound) => {
    const minScoped = stmt.minUnreadScopedNoteSeq.get(workId)?.min_seq
    return minScoped !== null && minScoped !== undefined ? Math.min(bound, minScoped - 1) : bound
  }

  function ackInbox(workId, throughSeq, { claimToken, turn, includeNotes = true } = {}) {
    nonEmptyString(workId, 'workId')
    return transaction(() => {
      const work = stmt.getWork.get(workId)
      if (!work) throw new CoordinationError('coordination/not_found', `Work ${workId} not found`)
      if (claimToken !== undefined && work.claim_token !== claimToken) {
        throw new CoordinationError('coordination/claim_mismatch', `Claim token mismatch on work ${workId}`)
      }
      const ts = now()
      const bound = Math.max(0, Math.trunc(throughSeq))
      if (includeNotes === false) stmt.ackInboxWaking.run(ts, workId, bound)
      else stmt.ackInbox.run(ts, workId, bound)
      const consumedBound = capConsumedWatermark(workId, bound)
      db.prepare(`
        UPDATE works
        SET last_consumed_seq = MAX(last_consumed_seq, ?),
            last_delivered_seq = MAX(last_delivered_seq, ?),
            active_turn = COALESCE(?, active_turn),
            updated_at = ?
        WHERE work_id = ?
      `).run(consumedBound, bound, toSql(turn), ts, workId)
      return mapWork(stmt.getWork.get(workId))
    })
  }

  // Marks exactly one inbox row read (e.g. a silent note committed via user/message)
  // without advancing `last_consumed_seq` or touching earlier unread waking rows.
  function ackInboxSeq(workId, seq, { claimToken, turn } = {}) {
    nonEmptyString(workId, 'workId')
    return transaction(() => {
      const work = stmt.getWork.get(workId)
      if (!work) throw new CoordinationError('coordination/not_found', `Work ${workId} not found`)
      if (claimToken !== undefined && work.claim_token !== claimToken) {
        throw new CoordinationError('coordination/claim_mismatch', `Claim token mismatch on work ${workId}`)
      }
      const ts = now()
      const targetSeq = Math.max(0, Math.trunc(seq))
      stmt.ackInboxExact.run(ts, workId, targetSeq)
      const contiguous = stmt.contiguousConsumedSeq.get(workId, workId).contiguous_seq
      db.prepare(`
        UPDATE works
        SET last_consumed_seq = MAX(last_consumed_seq, ?),
            active_turn = COALESCE(?, active_turn),
            updated_at = ?
        WHERE work_id = ?
      `).run(contiguous, toSql(turn), ts, workId)
      return mapWork(stmt.getWork.get(workId))
    })
  }

  // Marks a single unconsumed inbox row dropped and clears its `dedup_key` without reusing `seq`,
  // parking the work idle/waiting when no other unread waking rows remain.
  function dropUnreadInboxSeq(workId, seq) {
    nonEmptyString(workId, 'workId')
    return transaction(() => {
      const work = stmt.getWork.get(workId)
      if (!work || work.status === 'running' || work.active_delivery_key !== null) return false
      const ts = now()
      const targetSeq = Math.max(0, Math.trunc(seq))
      const updated = db.prepare(`
        UPDATE inbox
        SET read_at = ?, dedup_key = NULL, dsh_idempotency_key = NULL
        WHERE work_id = ? AND seq = ? AND read_at IS NULL
      `).run(ts, workId, targetSeq)
      if (updated.changes !== 1) return false
      const contiguous = stmt.contiguousConsumedSeq.get(workId, workId).contiguous_seq
      const remainingWaking = db.prepare("SELECT COUNT(*) AS n FROM inbox WHERE work_id = ? AND read_at IS NULL AND kind != 'note'")
        .get(workId).n
      if (remainingWaking === 0 && work.status === 'queued') {
        const nextStatus = stmt.countOpenRequiredWaits.get(workId).n > 0 ? 'waiting' : 'idle'
        db.prepare('UPDATE works SET status = ?, last_consumed_seq = MAX(last_consumed_seq, ?), updated_at = ? WHERE work_id = ?')
          .run(nextStatus, contiguous, ts, workId)
        stmt.deleteReady.run(workId)
      } else {
        db.prepare('UPDATE works SET last_consumed_seq = MAX(last_consumed_seq, ?), updated_at = ? WHERE work_id = ?')
          .run(contiguous, ts, workId)
      }
      return true
    })
  }

  // Records `active_turn` on `turn/start` without prematurely marking inbox messages read.
  function recordActiveTurn(workId, turn, { claimToken } = {}) {
    nonEmptyString(workId, 'workId')
    return transaction(() => {
      const work = stmt.getWork.get(workId)
      if (!work) throw new CoordinationError('coordination/not_found', `Work ${workId} not found`)
      if (claimToken !== undefined && work.claim_token !== claimToken) {
        throw new CoordinationError('coordination/claim_mismatch', `Claim token mismatch on work ${workId}`)
      }
      const ts = now()
      db.prepare('UPDATE works SET active_turn = ?, updated_at = ? WHERE work_id = ?')
        .run(toSql(turn), ts, workId)
      return mapWork(stmt.getWork.get(workId))
    })
  }

  // Records a durable delivery attempt key + sessionId for direct-dispatched works
  // (such as group `room_work` dispatched via `rt.deliver` rather than `claimReady`),
  // so startup recovery can reconcile them against DSH D2 `DeliveryStatus` instead of
  // losing them or falsely settling them `stopped`.
  function recordDirectDeliveryAttempt({
    workId,
    idempotencyKey,
    sessionId,
    throughSeq,
    setRunning = true,
  }) {
    nonEmptyString(workId, 'workId')
    nonEmptyString(idempotencyKey, 'idempotencyKey')
    return transaction(() => {
      const work = stmt.getWork.get(workId)
      if (!work) throw new CoordinationError('coordination/not_found', `Work ${workId} not found`)
      if (TERMINAL_WORK_STATUSES.has(work.status)) {
        return mapWork(work)
      }
      if (work.status === 'paused' || work.status === 'needs_verification' || work.status === 'stopping') {
        throw new CoordinationError(
          'coordination/work_paused',
          `Cannot start direct delivery for ${work.status} work ${workId}`,
        )
      }
      const ts = now()
      const nextStatus = setRunning ? 'running' : work.status
      const nextSession = sessionId !== undefined ? toSql(sessionId) : work.session_id
      // Only batch direct deliveries whose prompt genuinely includes all unread inbox items
      // up to `throughSeq` (e.g. group synthesis turns) stamp `dsh_idempotency_key` across
      // `seq <= throughSeq` and advance `last_delivered_seq`. Single-message direct deliveries
      // (such as `deliverToTask` follow-ups) omit `throughSeq` and rely on their single inbox
      // row's own `dsh_idempotency_key`, never sweeping earlier unread `result`/`answer`/`note` rows.
      const batchThroughSeq = Number.isInteger(throughSeq) ? Math.max(0, Math.trunc(throughSeq)) : 0
      if (batchThroughSeq > 0) {
        db.prepare(`
          UPDATE inbox
          SET dsh_idempotency_key = COALESCE(dsh_idempotency_key, ?)
          WHERE work_id = ? AND seq <= ? AND read_at IS NULL AND kind <> 'note'
        `).run(idempotencyKey, workId, batchThroughSeq)
      }
      const meta = fromJson(work.meta_json) ?? {}
      const nextMeta = {
        ...meta,
        activeDelivery: {
          idempotencyKey,
          throughSeq: batchThroughSeq,
          consumesInbox: batchThroughSeq > 0,
        },
      }
      db.prepare(`
        UPDATE works
        SET status = ?,
            session_id = ?,
            active_delivery_key = ?,
            active_turn = NULL,
            last_delivered_seq = MAX(last_delivered_seq, ?),
            meta_json = ?,
            updated_at = ?
        WHERE work_id = ?
      `).run(nextStatus, nextSession, idempotencyKey, batchThroughSeq, toJson(nextMeta), ts, workId)
      return mapWork(stmt.getWork.get(workId))
    })
  }

  // Parks a direct-dispatched running work (e.g. a group `room_work` that delegated
  // nested child work during its turn) into `waiting` without requiring a scheduler `claimToken`.
  // Only transitions `running -> waiting` so `paused`, `needs_verification`, and terminal states stay untouched.
  function parkWaiting(workId) {
    nonEmptyString(workId, 'workId')
    return transaction(() => {
      const work = stmt.getWork.get(workId)
      if (!work) throw new CoordinationError('coordination/not_found', `Work ${workId} not found`)
      if (work.status !== 'running' && work.status !== 'queued' && work.status !== 'idle') return mapWork(work)
      const ts = now()
      stmt.deleteReady.run(workId)
      db.prepare(`
        UPDATE works
        SET status = 'waiting',
            claim_token = NULL,
            claim_owner = NULL,
            claimed_at = NULL,
            active_delivery_key = NULL,
            active_turn = NULL,
            updated_at = ?
        WHERE work_id = ?
          AND status IN ('running', 'queued', 'idle')
      `).run(ts, workId)
      return mapWork(stmt.getWork.get(workId))
    })
  }

  // Reconciles an interrupted work against DSH D2 `DeliveryStatus` during startup recovery.
  // Never routes a failed/unstarted background task into the foreground chat.
  function reconcileDeliveryStatus({
    workId,
    deliveryStatus,
    autoSettle = false,
    resultMeta,
    resolveResultRef,
    expectedClaimToken,
    expectedDeliveryKey,
    targetSessionId,
  }) {
    nonEmptyString(workId, 'workId')
    if (!deliveryStatus || typeof deliveryStatus !== 'object') {
      throw new CoordinationError('coordination/invalid_argument', 'deliveryStatus object is required')
    }
    return transaction(() => {
      const work = stmt.getWork.get(workId)
      if (!work) throw new CoordinationError('coordination/not_found', `Work ${workId} not found`)
      if (TERMINAL_WORK_STATUSES.has(work.status)) {
        return { action: 'already_terminal', work: mapWork(work) }
      }
      if (expectedClaimToken !== undefined && work.claim_token !== expectedClaimToken) {
        return { action: 'stale_snapshot', work: mapWork(work) }
      }
      if (expectedDeliveryKey !== undefined && work.active_delivery_key !== expectedDeliveryKey) {
        return { action: 'stale_snapshot', work: mapWork(work) }
      }
      const ts = now()
      if (work.status === 'paused' || work.status === 'needs_verification') {
        db.prepare('UPDATE works SET claim_token = NULL, claim_owner = NULL, claimed_at = NULL, active_delivery_key = NULL, active_turn = NULL, updated_at = ? WHERE work_id = ?')
          .run(ts, workId)
        return { action: 'keep_paused', work: mapWork(stmt.getWork.get(workId)) }
      }
      if (work.status === 'stopping') {
        const stopped = settleWork({
          workId,
          outcome: 'stopped',
          force: true,
          error: { code: 'work/stopped', message: 'Stopped before host restart' },
        })
        return { action: 'stopped', ...stopped }
      }
      const status = deliveryStatus.status
      const consumed = deliveryStatus.consumed === true
      const interruptedTools = Array.isArray(deliveryStatus.interruptedTools) ? deliveryStatus.interruptedTools : []
      const deliveryKey = deliveryStatus.idempotencyKey ?? work.active_delivery_key
      const rawTargetSessionId = targetSessionId ?? deliveryStatus.targetSessionId
      const scopedTargetSessionId = typeof rawTargetSessionId === 'string' && rawTargetSessionId !== ''
        ? rawTargetSessionId
        : undefined
      const hasKeyedRows = typeof deliveryKey === 'string' && deliveryKey !== ''
        && (scopedTargetSessionId !== undefined
          ? stmt.countInboxByIdempotencyKeyForSession.get(workId, deliveryKey, scopedTargetSessionId).n > 0
          : stmt.countInboxByIdempotencyKey.get(workId, deliveryKey).n > 0)
      const consumeDelivered = () => {
        if (scopedTargetSessionId !== undefined) {
          if (hasKeyedRows) {
            stmt.ackInboxByIdempotencyKeyForSession.run(ts, workId, deliveryKey, scopedTargetSessionId)
            const contiguous = stmt.contiguousConsumedSeq.get(workId, workId).contiguous_seq
            return Math.max(work.last_consumed_seq, contiguous)
          }
          return work.last_consumed_seq
        }
        const meta = fromJson(work.meta_json) ?? {}
        const activeDelivery = meta.activeDelivery && typeof meta.activeDelivery === 'object' ? meta.activeDelivery : undefined
        const rawExactSeq = deliveryStatus.exactSeq
          ?? deliveryStatus.coordExactSeq
          ?? (activeDelivery?.idempotencyKey === deliveryKey ? activeDelivery.exactSeq : null)
        const resolvedExactSeq = Number.isInteger(rawExactSeq) && rawExactSeq > 0 ? rawExactSeq : null
        if (resolvedExactSeq !== null) {
          stmt.ackInboxExact.run(ts, workId, resolvedExactSeq)
          const contiguous = stmt.contiguousConsumedSeq.get(workId, workId).contiguous_seq
          return Math.max(work.last_consumed_seq, contiguous)
        }
        if (hasKeyedRows) {
          // Exact key-based consumption: ONLY marks inbox rows tagged with THIS deliveryKey
          // (skipping `targetSessionId`-scoped notes unless matched explicitly), and advances
          // `last_consumed_seq` only to the contiguous consumed watermark so earlier unread
          // `result`/`answer`/`note` rows (including unread scoped notes) are never crossed.
          stmt.ackInboxByIdempotencyKey.run(ts, workId, deliveryKey)
          const contiguous = stmt.contiguousConsumedSeq.get(workId, workId).contiguous_seq
          return Math.max(work.last_consumed_seq, contiguous)
        }
        // A card continuation consumes no inbox rows at all. Never let its completed
        // delivery reuse an older batch watermark: that would ack unread input the card
        // turn never saw. Prefer the durable shape recorded when the delivery started;
        // explicit reconciliation fields override it, and the key-prefix test is only a
        // compatibility fallback for scheduler batches that predate exact inbox-key stamping.
        const explicitThroughSeq = Number.isInteger(deliveryStatus.throughSeq)
          ? Math.max(0, Math.trunc(deliveryStatus.throughSeq))
          : (Number.isInteger(deliveryStatus.coordThroughSeq) ? Math.max(0, Math.trunc(deliveryStatus.coordThroughSeq)) : null)
        const legacyBatchDelivery = typeof deliveryKey === 'string'
          && deliveryKey.startsWith('coord:')
          && !deliveryKey.startsWith('coord-direct:')
        const carriesInboxInput = explicitThroughSeq !== null
          ? explicitThroughSeq > 0
          : (activeDelivery?.idempotencyKey === deliveryKey ? activeDelivery.consumesInbox === true : legacyBatchDelivery)
        if (!carriesInboxInput) return work.last_consumed_seq
        const bound = Math.max(work.last_consumed_seq, work.last_delivered_seq)
        if (bound > work.last_consumed_seq) {
          // Waking batch deliveries never carry `note` rows; leave unread notes for
          // their own durable commit checkpoint.
          stmt.ackInboxWaking.run(ts, workId, bound)
        }
        return Math.max(work.last_consumed_seq, capConsumedWatermark(workId, bound))
      }

      if (status === 'running' || status === 'queued') {
        const nextConsumed = consumed ? consumeDelivered() : work.last_consumed_seq
        db.prepare(`
          UPDATE works
          SET active_turn = COALESCE(?, active_turn),
              last_consumed_seq = MAX(last_consumed_seq, ?),
              updated_at = ?
          WHERE work_id = ?
        `).run(toSql(deliveryStatus.turn), nextConsumed, ts, workId)
        return { action: 'adopt_live', work: mapWork(stmt.getWork.get(workId)) }
      }

      if (status === 'not_found' && deliveryStatus.truncated === true) {
        db.prepare('UPDATE works SET active_delivery_key = NULL, active_turn = NULL WHERE work_id = ?').run(workId)
        const paused = pauseWork(workId, {
          status: 'needs_verification',
          reason: 'delivery_history_truncated',
          detail: {
            deliveryKey: deliveryStatus.idempotencyKey ?? work.active_delivery_key,
          },
        })
        return { action: 'needs_verification', work: paused.work }
      }

      if (status === 'not_found' || (status === 'aborted' && !consumed)) {
        const nextMetaJson = withRequeuedClaimMeta(work)
        db.prepare(`
          UPDATE works
          SET status = 'queued',
              claim_token = NULL,
              claim_owner = NULL,
              claimed_at = NULL,
              active_delivery_key = NULL,
              active_turn = NULL,
              meta_json = ?,
              updated_at = ?
          WHERE work_id = ?
        `).run(nextMetaJson, ts, workId)
        const refreshed = stmt.getWork.get(workId)
        enqueueReadyInternal(refreshed, refreshed.kind === 'foreground' ? 'foreground' : refreshed.priority, 'restart_reconcile', ts)
        return { action: 'requeue', work: mapWork(stmt.getWork.get(workId)) }
      }

      if (status === 'aborted' && consumed) {
        const ackBound = consumeDelivered()
        db.prepare('UPDATE works SET last_consumed_seq = MAX(last_consumed_seq, ?) WHERE work_id = ?').run(ackBound, workId)
        if (interruptedTools.length > 0) {
          db.prepare('UPDATE works SET active_delivery_key = NULL, active_turn = NULL WHERE work_id = ?').run(workId)
          const paused = pauseWork(workId, {
            status: 'needs_verification',
            reason: 'interrupted_tools',
            detail: {
              interruptedTools,
              turn: deliveryStatus.turn ?? null,
              deliveryKey: deliveryStatus.idempotencyKey ?? work.active_delivery_key,
              cancelCause: deliveryStatus.cancelCause ?? null,
            },
          })
          return { action: 'needs_verification', work: paused.work }
        }
        const nextMetaJson = withRequeuedClaimMeta(work)
        db.prepare(`
          UPDATE works
          SET status = 'queued',
              claim_token = NULL,
              claim_owner = NULL,
              claimed_at = NULL,
              active_delivery_key = NULL,
              active_turn = NULL,
              meta_json = ?,
              updated_at = ?
          WHERE work_id = ?
        `).run(nextMetaJson, ts, workId)
        const refreshed = stmt.getWork.get(workId)
        enqueueReadyInternal(refreshed, refreshed.kind === 'foreground' ? 'foreground' : refreshed.priority, 'aborted_retry', ts)
        return { action: 'requeue', work: mapWork(stmt.getWork.get(workId)) }
      }

      if (status === 'completed') {
        const ackBound = consumeDelivered()
        db.prepare(`
          UPDATE works
          SET last_consumed_seq = MAX(last_consumed_seq, ?),
              active_delivery_key = NULL,
              active_turn = NULL,
              updated_at = ?
          WHERE work_id = ?
        `).run(ackBound, ts, workId)
        const openReqWaits = stmt.countOpenRequiredWaits.get(workId).n
        const blockingReqWaits = blockingRequiredWaitsFor(work)
        const revisionChanged = work.claimed_revision !== null && work.claimed_revision !== undefined && work.revision !== work.claimed_revision
        const unreadAfter = blockingReqWaits > 0
          ? (work.kind === 'foreground'
              ? stmt.hasUnreadForegroundInterruptingAfter.get(workId, ackBound)
              : stmt.hasUnreadInterruptingAfter.get(workId, ackBound))
          : stmt.hasUnreadWakingAfter.get(workId, ackBound)

        if (deliveryStatus.yielded === true || work.kind === 'foreground' || openReqWaits > 0) {
          if (revisionChanged || unreadAfter) {
            db.prepare(`
              UPDATE works
              SET status = 'queued',
                  claim_token = NULL,
                  claim_owner = NULL,
                  claimed_at = NULL,
                  updated_at = ?
              WHERE work_id = ?
            `).run(ts, workId)
            const refreshed = stmt.getWork.get(workId)
            enqueueReadyInternal(refreshed, refreshed.kind === 'foreground' ? 'foreground' : 'interactive', 'reconcile_unread', ts)
            return { action: 'requeue', work: mapWork(stmt.getWork.get(workId)) }
          }
          const nextStatus = openReqWaits > 0 ? 'waiting' : 'idle'
          db.prepare(`
            UPDATE works
            SET status = ?,
                claim_token = NULL,
                claim_owner = NULL,
                claimed_at = NULL,
                updated_at = ?
            WHERE work_id = ?
          `).run(nextStatus, ts, workId)
          return { action: 'yielded', work: mapWork(stmt.getWork.get(workId)) }
        }
        if (autoSettle) {
          const settled = settleWork({
            workId,
            outcome: 'done',
            expectedRevision: work.claimed_revision ?? undefined,
            expectedInboxSeq: ackBound,
            force: false,
            releaseOnConflict: true,
            summary: deliveryStatus.assistantText,
            ...(typeof resolveResultRef === 'function' ? { resolveResultRef } : {}),
            ...(resultMeta && typeof resultMeta === 'object' ? { resultMeta } : {}),
          })
          if (settled.conflict) {
            return { action: 'requeue', ...settled }
          }
          return { action: 'settled', ...settled }
        }
        return { action: 'ready_to_settle', work: mapWork(stmt.getWork.get(workId)), assistantText: deliveryStatus.assistantText }
      }

      if (status === 'failed') {
        const failure = deliveryStatus.error ?? { code: 'turn/failed', message: 'Turn failed before host acknowledgement' }
        const ackBound = consumed ? consumeDelivered() : work.last_consumed_seq
        db.prepare(`
          UPDATE works
          SET last_consumed_seq = MAX(last_consumed_seq, ?),
              active_delivery_key = NULL,
              active_turn = NULL,
              updated_at = ?
          WHERE work_id = ?
        `).run(ackBound, ts, workId)
        if (autoSettle && work.kind !== 'foreground') {
          const verifyPause = (deliveryStatus.pauseForVerification && typeof deliveryStatus.pauseForVerification === 'object')
            ? deliveryStatus.pauseForVerification
            : failedDeliveryVerificationPause(deliveryStatus, failure, work.active_delivery_key)
          if (verifyPause) {
            const paused = pauseWork(workId, {
              status: 'needs_verification',
              reason: verifyPause.reason ?? 'transient_failure_after_tool_execution',
              detail: verifyPause.detail ?? {
                failure,
                deliveryKey: deliveryStatus.idempotencyKey ?? work.active_delivery_key,
              },
            })
            return { action: 'needs_verification', work: paused.work }
          }
          const settled = settleWork({
            workId,
            outcome: 'failed',
            expectedRevision: work.claimed_revision ?? undefined,
            expectedInboxSeq: ackBound,
            force: false,
            respectConflictOnFailure: true,
            releaseOnConflict: true,
            error: failure,
            ...(resultMeta && typeof resultMeta === 'object' ? { resultMeta } : {}),
          })
          if (settled.conflict) {
            return { action: 'requeue', ...settled }
          }
          return { action: 'failed', ...settled }
        }
        // Release claim and return foreground (or non-autoSettled work) to a schedulable state so it never sticks in `running`.
        const openReqWaits = stmt.countOpenRequiredWaits.get(workId).n
        const blockingReqWaits = blockingRequiredWaitsFor(work)
        const unreadAfter = blockingReqWaits > 0
          ? (work.kind === 'foreground'
              ? stmt.hasUnreadForegroundInterruptingAfter.get(workId, ackBound)
              : stmt.hasUnreadInterruptingAfter.get(workId, ackBound))
          : stmt.hasUnreadWakingAfter.get(workId, ackBound)
        const nextStatus = unreadAfter ? 'queued' : (openReqWaits > 0 ? 'waiting' : 'idle')
        db.prepare(`
          UPDATE works
          SET status = ?,
              claim_token = NULL,
              claim_owner = NULL,
              claimed_at = NULL,
              error_json = ?,
              updated_at = ?
          WHERE work_id = ?
        `).run(nextStatus, toJson(failure), ts, workId)
        if (nextStatus === 'queued') {
          const refreshed = stmt.getWork.get(workId)
          enqueueReadyInternal(refreshed, refreshed.kind === 'foreground' ? 'foreground' : refreshed.priority, 'failed_turn_pending_inbox', ts)
        }
        return { action: 'failed', work: mapWork(stmt.getWork.get(workId)), error: failure }
      }

      throw new CoordinationError('coordination/invalid_argument', `Unsupported deliveryStatus.status: ${String(status)}`)
    })
  }

  function yieldWork({
    workId,
    claimToken,
    requeuedClaim,
    nextStatus,
    expectedRevision,
    expectedInboxSeq,
    ackThroughSeq,
    releaseOnConflict = true,
    respectConflictOnHold = false,
    pauseReason,
    pauseDetail,
  }) {
    nonEmptyString(workId, 'workId')
    const hasRequeuedClaim = requeuedClaim && typeof requeuedClaim === 'object'
      && typeof requeuedClaim.claimToken === 'string' && requeuedClaim.claimToken !== ''
    if (!hasRequeuedClaim) nonEmptyString(claimToken, 'claimToken')
    if (nextStatus !== undefined) {
      oneOf(nextStatus, ['idle', 'waiting', 'paused', 'needs_verification'], 'nextStatus')
    }

    return transaction(() => {
      const work = stmt.getWork.get(workId)
      if (!work) throw new CoordinationError('coordination/not_found', `Work ${workId} not found`)
      if (TERMINAL_WORK_STATUSES.has(work.status)) {
        return { yielded: false, conflict: true, reason: 'work_terminal', status: work.status, work: mapWork(work) }
      }
      const existingMeta = hasRequeuedClaim ? fromJson(work.meta_json) : undefined
      if (hasRequeuedClaim) {
        const liveRequeued = existingMeta?.requeuedClaim
        const requeuedMatches = work.status === 'queued'
          && work.claim_token === null
          && work.active_delivery_key === null
          && liveRequeued?.claimToken === requeuedClaim.claimToken
          && liveRequeued?.deliveryKey === (requeuedClaim.deliveryKey ?? null)
        if (!requeuedMatches) {
          return { yielded: false, conflict: true, reason: 'claim_mismatch', status: work.status, work: mapWork(work) }
        }
      } else if (work.status !== 'running' || work.claim_token !== claimToken) {
        return { yielded: false, conflict: true, reason: 'claim_mismatch', status: work.status, work: mapWork(work) }
      }

      const ts = now()
      const openReqWaits = stmt.countOpenRequiredWaits.get(workId).n
      const blockingReqWaits = blockingRequiredWaitsFor(work)
      const checkRevision = expectedRevision ?? (hasRequeuedClaim ? requeuedClaim.claimedRevision : undefined) ?? work.claimed_revision
      const checkSeq = expectedInboxSeq ?? (hasRequeuedClaim ? requeuedClaim.claimedInboxSeq : undefined) ?? work.claimed_inbox_seq ?? 0
      const revisionChanged = checkRevision !== null && checkRevision !== undefined && work.revision !== checkRevision
      // When live required waits remain open, non-foreground works hold partial `result`/`answer`
      // messages until all live required waits resolve (ignoring held/paused call children on
      // non-group works); foreground works wake on any unread non-note message (#2695, #2707).
      const unreadWaking = blockingReqWaits > 0
        ? (work.kind === 'foreground'
            ? stmt.hasUnreadForegroundInterruptingAfter.get(workId, checkSeq)
            : stmt.hasUnreadInterruptingAfter.get(workId, checkSeq))
        : stmt.hasUnreadWakingAfter.get(workId, checkSeq)

      // Silent notes never block yield; only revision changes or unread waking messages do.
      // For recovery fallback claims (`hasRequeuedClaim` or `respectConflictOnHold`), transient
      // retry backoff (`paused`) and normal yields must not override newer revisions or unread
      // waking messages, and we never ack on conflict. After-tool `needs_verification` holds
      // are NEVER bypassed when the claim still matches, so unknown tool side effects cannot be
      // re-executed automatically while newer unread inbox rows remain preserved for resume.
      if ((hasRequeuedClaim || respectConflictOnHold) && (revisionChanged || unreadWaking) && nextStatus !== 'needs_verification') {
        const latestWakingSeq = stmt.maxWakingInboxSeq.get(workId).max_seq
        if (!hasRequeuedClaim && releaseOnConflict && work.status === 'running') {
          db.prepare(`
            UPDATE works
            SET status = 'queued',
                claim_token = NULL,
                claim_owner = NULL,
                claimed_at = NULL,
                active_delivery_key = NULL,
                active_turn = NULL,
                updated_at = ?
            WHERE work_id = ?
          `).run(ts, workId)
          const refreshed = stmt.getWork.get(workId)
          enqueueReadyInternal(refreshed, refreshed.kind === 'foreground' ? 'foreground' : 'interactive', 'requeue', ts)
        }
        return {
          yielded: false,
          conflict: true,
          reason: revisionChanged ? 'revision_changed' : 'unread_inbox',
          requeued: hasRequeuedClaim || (releaseOnConflict && work.status === 'running'),
          currentRevision: work.revision,
          latestWakingSeq,
          work: mapWork(stmt.getWork.get(workId)),
        }
      }

      if (ackThroughSeq !== undefined) {
        const bound = Math.max(0, Math.trunc(ackThroughSeq))
        // Waking turn yield never carries `note` rows; notes are acked individually
        // after their own durable persistence checkpoint.
        stmt.ackInboxWaking.run(ts, workId, bound)
        const consumedBound = capConsumedWatermark(workId, bound)
        db.prepare(`
          UPDATE works
          SET last_consumed_seq = MAX(last_consumed_seq, ?),
              last_delivered_seq = MAX(last_delivered_seq, ?)
          WHERE work_id = ?
        `).run(consumedBound, bound, workId)
      }

      if (!hasRequeuedClaim && (revisionChanged || unreadWaking) && nextStatus !== 'paused' && nextStatus !== 'needs_verification') {
        const latestWakingSeq = stmt.maxWakingInboxSeq.get(workId).max_seq
        if (releaseOnConflict) {
          db.prepare(`
            UPDATE works
            SET status = 'queued',
                claim_token = NULL,
                claim_owner = NULL,
                claimed_at = NULL,
                active_delivery_key = NULL,
                active_turn = NULL,
                updated_at = ?
            WHERE work_id = ?
          `).run(ts, workId)
          const refreshed = stmt.getWork.get(workId)
          enqueueReadyInternal(refreshed, refreshed.kind === 'foreground' ? 'foreground' : 'interactive', 'requeue', ts)
        }
        return {
          yielded: false,
          conflict: true,
          reason: revisionChanged ? 'revision_changed' : 'unread_inbox',
          requeued: releaseOnConflict,
          currentRevision: work.revision,
          latestWakingSeq,
          work: mapWork(stmt.getWork.get(workId)),
        }
      }

      let targetStatus = nextStatus
      if (targetStatus === undefined) {
        targetStatus = openReqWaits > 0 ? 'waiting' : 'idle'
      } else if (targetStatus === 'idle' && openReqWaits > 0) {
        targetStatus = 'waiting'
      }

      const nextMetaJson = hasRequeuedClaim && existingMeta?.requeuedClaim !== undefined
        ? (() => {
            const cleaned = { ...existingMeta }
            delete cleaned.requeuedClaim
            return Object.keys(cleaned).length > 0 ? toJson(cleaned) : null
          })()
        : work.meta_json

      db.prepare(`
        UPDATE works
        SET status = ?,
            claim_token = NULL,
            claim_owner = NULL,
            claimed_at = NULL,
            active_delivery_key = NULL,
            active_turn = NULL,
            pause_reason = ?,
            pause_detail_json = ?,
            meta_json = ?,
            updated_at = ?
        WHERE work_id = ?
      `).run(
        targetStatus,
        targetStatus === 'paused' || targetStatus === 'needs_verification' ? toSql(pauseReason) : null,
        targetStatus === 'paused' || targetStatus === 'needs_verification' ? toJson(pauseDetail) : null,
        nextMetaJson,
        ts,
        workId,
      )
      stmt.deleteReady.run(workId)
      const wokenParents = (targetStatus === 'paused' || targetStatus === 'needs_verification')
        ? unblockParentsOfHeldWorksInternal([workId], ts, 'sibling_paused_unblock')
        : []
      if (targetStatus === 'needs_verification') {
        const detail = pauseDetail && typeof pauseDetail === 'object' ? pauseDetail : {}
        notifyInterruptionInternal(stmt.getWork.get(workId), {
          ts,
          toolNames: detail.toolNames,
          toolCalls: detail.toolCalls,
          failure: detail.failure,
        })
      }

      return {
        yielded: true,
        conflict: false,
        wokenParents,
        work: mapWork(stmt.getWork.get(workId)),
      }
    })
  }

  function settleWork({
    workId,
    outcome,
    claimToken,
    requeuedClaim,
    expectedRevision,
    expectedInboxSeq,
    ackThroughSeq,
    force = false,
    releaseOnConflict = true,
    respectConflictOnFailure = false,
    summary,
    resultRef,
    resolveResultRef,
    resultMeta,
    error,
    explicitPublish = false,
    archiveLate = true,
    notifyParents = true,
    suppressParentBotId,
    // #3965/#3975-R1: opt-in evidence that the caller BOT of a report-back still exists on the
    // roster. The DB layer has no roster reference, so validity must arrive as data from the
    // one settlement path that re-verifies it immediately before settling: `deliverRoomReport`
    // re-checks the roster after its last async attachment step, making this flag a
    // proof-carrying signal. Any other settlement (cascade stops of deleted bots, abandon-work,
    // crashes) leaves it off and keeps pure archival semantics — terminal rows are never
    // resurrected and no orphan foreground rows appear.
    reparentReportToForeground = false,
    // #3975-R2: when reparenting has to CREATE the deterministic foreground row (the bot had
    // no live foreground work yet), it must carry the caller's real session/workspace/privacy
    // context. Otherwise a reparented report would materialize `fg:<botId>` with empty
    // `session_id`/`workspace_dir` and `privacy_scoped = 0`, silently stripping a private bot's
    // isolation. The host passes the freshly re-validated bot metadata here; the DB only uses
    // it for row creation under the same read-only terminal guards as above.
    reparentForegroundMeta,
    // #3975-R2: proof-of-deletion for the zombie scan, scoped PER BOT. Bot deletion paths
    // (`roster:deleteBot`, `forgetBot`, `abandonWork('gone')`) pass the id of the Bot being
    // deleted down the whole cascade. Only a settling work OWNED by that Bot skips the
    // zombie re-anchor — its foreground would belong to a dead roster entry. Cascade-stopped
    // children owned by other, living bots still re-anchor normally: their callers expect
    // their reports back. A user-initiated stop passes no id at all, so the #3965 main path
    // (cancel your own delegation, still get the report) is unaffected.
    deletingBotId,
  }) {
    nonEmptyString(workId, 'workId')
    oneOf(outcome, ['done', 'failed', 'stopped'], 'outcome')
    const hasRequeuedClaim = requeuedClaim && typeof requeuedClaim === 'object'
      && typeof requeuedClaim.claimToken === 'string' && requeuedClaim.claimToken !== ''

    return transaction(() => {
      const work = stmt.getWork.get(workId)
      if (!work) throw new CoordinationError('coordination/not_found', `Work ${workId} not found`)

      const ts = now()

      if (TERMINAL_WORK_STATUSES.has(work.status)) {
        let lateArchived = false
        if (archiveLate && work.status !== outcome && (summary || resultRef || error)) {
          const seq = stmt.nextInboxSeq.get(workId).next_seq
          stmt.insertInbox.run(
            workId,
            seq,
            null,
            'note',
            work.logical_address,
            work.bot_id,
            null,
            null,
            work.revision,
            toSql(resultRef),
            toSql(summary),
            toJson({ lateOutcome: outcome, error: error ?? null }),
            ts,
            1,
            null,
            ts,
          )
          lateArchived = true
        }
        return {
          settled: false,
          alreadyTerminal: true,
          status: work.status,
          lateArchived,
          work: mapWork(work),
          settledCalls: [],
          wokenParents: [],
        }
      }

      if (work.kind === 'foreground' && outcome !== 'stopped' && !force) {
        throw new CoordinationError('coordination/foreground_permanent', 'Foreground work stays active and yields to idle instead of settling as done/failed')
      }

      if (hasRequeuedClaim) {
        const liveMeta = fromJson(work.meta_json)
        const liveRequeued = liveMeta?.requeuedClaim
        const requeuedMatches = work.status === 'queued'
          && work.claim_token === null
          && work.active_delivery_key === null
          && liveRequeued?.claimToken === requeuedClaim.claimToken
          && liveRequeued?.deliveryKey === (requeuedClaim.deliveryKey ?? null)
        if (!requeuedMatches) {
          return {
            settled: false,
            alreadyTerminal: false,
            conflict: true,
            reason: 'claim_mismatch',
            work: mapWork(work),
            settledCalls: [],
            wokenParents: [],
          }
        }
        const checkRevision = expectedRevision ?? requeuedClaim.claimedRevision ?? work.claimed_revision
        const checkSeq = expectedInboxSeq ?? requeuedClaim.claimedInboxSeq ?? work.claimed_inbox_seq ?? 0
        const revisionChanged = checkRevision !== null && checkRevision !== undefined && work.revision !== checkRevision
        const unreadWaking = stmt.hasUnreadWakingAfter.get(workId, checkSeq)
        if (revisionChanged || unreadWaking) {
          const latestWakingSeq = stmt.maxWakingInboxSeq.get(workId).max_seq
          return {
            settled: false,
            alreadyTerminal: false,
            conflict: true,
            reason: revisionChanged ? 'revision_changed' : 'unread_inbox',
            requeued: false,
            currentRevision: work.revision,
            latestWakingSeq,
            work: mapWork(work),
            settledCalls: [],
            wokenParents: [],
          }
        }
      } else if (!force && (outcome === 'done' || respectConflictOnFailure)) {
        if (claimToken !== undefined && work.claim_token !== claimToken) {
          onWarn?.(
            'ds-bot: settleWork(%s) skipped due to claim_mismatch (status=%s, expectedClaim=%s, actualClaim=%s)',
            workId,
            work.status,
            claimToken,
            work.claim_token ?? 'null',
          )
          return {
            settled: false,
            alreadyTerminal: false,
            conflict: true,
            reason: 'claim_mismatch',
            work: mapWork(work),
            settledCalls: [],
            wokenParents: [],
          }
        }
        const checkRevision = expectedRevision ?? work.claimed_revision
        const checkSeq = expectedInboxSeq ?? work.claimed_inbox_seq ?? 0
        const revisionChanged = checkRevision !== null && checkRevision !== undefined && work.revision !== checkRevision
        const unreadWaking = stmt.hasUnreadWakingAfter.get(workId, checkSeq)
        if (revisionChanged || unreadWaking) {
          const latestWakingSeq = stmt.maxWakingInboxSeq.get(workId).max_seq
          if (releaseOnConflict && work.status === 'running') {
            db.prepare(`
              UPDATE works
              SET status = 'queued',
                  claim_token = NULL,
                  claim_owner = NULL,
                  claimed_at = NULL,
                  active_delivery_key = NULL,
                  active_turn = NULL,
                  updated_at = ?
              WHERE work_id = ?
            `).run(ts, workId)
            const refreshed = stmt.getWork.get(workId)
            enqueueReadyInternal(refreshed, 'interactive', 'requeue', ts)
          }
          return {
            settled: false,
            alreadyTerminal: false,
            conflict: true,
            reason: revisionChanged ? 'revision_changed' : 'unread_inbox',
            requeued: releaseOnConflict && work.status === 'running',
            currentRevision: work.revision,
            latestWakingSeq,
            work: mapWork(stmt.getWork.get(workId)),
            settledCalls: [],
            wokenParents: [],
          }
        }
      }

      const effectiveResultRef = resultRef ?? (typeof resolveResultRef === 'function' ? resolveResultRef() : undefined)

      if (ackThroughSeq !== undefined) {
        const bound = Math.max(0, Math.trunc(ackThroughSeq))
        // Waking turn settlement never carries `note` rows; preserve unread notes for
        // session-level replay until their own durable persistence checkpoint succeeds.
        stmt.ackInboxWaking.run(ts, workId, bound)
        const consumedBound = capConsumedWatermark(workId, bound)
        db.prepare(`
          UPDATE works
          SET last_consumed_seq = MAX(last_consumed_seq, ?),
              last_delivered_seq = MAX(last_delivered_seq, ?)
          WHERE work_id = ?
        `).run(consumedBound, bound, workId)
      }

      db.prepare(`
        UPDATE works
        SET status = ?,
            claim_token = NULL,
            claim_owner = NULL,
            claimed_at = NULL,
            active_delivery_key = NULL,
            active_turn = NULL,
            result_summary = ?,
            result_ref = ?,
            error_json = ?,
            finished_at = ?,
            updated_at = ?
        WHERE work_id = ?
      `).run(outcome, toSql(summary), toSql(effectiveResultRef), toJson(error), ts, ts, workId)
      const terminalMeta = fromJson(work.meta_json)
      if (terminalMeta && (terminalMeta.pendingDirectContinuations !== undefined || terminalMeta.activeDirectContinuation !== undefined || terminalMeta.activeDelivery !== undefined || terminalMeta.requeuedClaim !== undefined)) {
        const cleanedMeta = { ...terminalMeta }
        delete cleanedMeta.pendingDirectContinuations
        delete cleanedMeta.activeDirectContinuation
        delete cleanedMeta.activeDelivery
        delete cleanedMeta.requeuedClaim
        db.prepare('UPDATE works SET meta_json = ? WHERE work_id = ?').run(toJson(cleanedMeta), workId)
      }
      stmt.deleteReady.run(workId)
      stmt.cancelWorkOpenWaits.run(ts, ts, workId)

      // Unblock any live work waiting on an `ask` directed at this now-terminal work.
      const incomingAsks = stmt.openIncomingAsksForTarget.all(workId)
      const wokenAskers = []
      for (const askWait of incomingAsks) {
        const askerBefore = stmt.getWork.get(askWait.work_id)
        const beforeReq = stmt.countOpenRequiredWaits.get(askWait.work_id).n
        const beforeBlocking = askerBefore ? blockingRequiredWaitsFor(askerBefore) : 0
        stmt.closeWait.run(
          'cancelled',
          toJson({ reason: 'target_work_terminal', targetWorkId: workId, outcome }),
          ts,
          ts,
          askWait.wait_id,
        )
        const asker = stmt.getWork.get(askWait.work_id)
        if (asker && !TERMINAL_WORK_STATUSES.has(asker.status)) {
          const dedupKey = `ask:${askWait.wait_id}:target_terminal`
          if (!stmt.getInboxByDedup.get(asker.work_id, dedupKey)) {
            const seq = stmt.nextInboxSeq.get(asker.work_id).next_seq
            stmt.insertInbox.run(
              asker.work_id,
              seq,
              dedupKey,
              'answer',
              work.logical_address,
              work.bot_id,
              null,
              askWait.wait_id,
              work.revision,
              null,
              `Target work ${workId} ended (${outcome}) before answering.`,
              toJson({ targetTerminal: true, targetWorkId: workId, outcome }),
              null,
              0,
              null,
              ts,
            )
          }
          const afterReq = stmt.countOpenRequiredWaits.get(asker.work_id).n
          const latestAsker = stmt.getWork.get(asker.work_id)
          const afterBlocking = latestAsker ? blockingRequiredWaitsFor(latestAsker) : 0
          const askerUnblocked = latestAsker.kind === 'foreground'
            || (beforeReq > 0 && afterReq === 0)
            || (beforeBlocking > 0 && afterBlocking === 0)
          if (askerUnblocked) {
            const priority = latestAsker.kind === 'foreground' ? 'foreground' : 'interactive'
            if (wakeWorkIfSchedulable(latestAsker, { priority, reason: 'ask_target_terminal', ts }) === 'woken') {
              wokenAskers.push(asker.work_id)
            }
          }
        }
      }

      const openCalls = stmt.openCallsForChild.all(workId)
      const settledCalls = []
      const wokenParents = []
      const satisfiedParents = []

      for (const call of openCalls) {
        const parent = stmt.getWork.get(call.parent_work_id)
        const parentLive = parent !== undefined && !TERMINAL_WORK_STATUSES.has(parent.status)
        // #3975-R3/P1-3: a parent in `stopping` is technically non-terminal, but it cannot
        // consume anything — `wakeWorkIfSchedulable` returns undefined for it and the work
        // falls into a terminal status moments later. Treating it as receivable would write
        // a live unread row AND a re-anchored foreground copy at once, leaving the parent
        // row to rot as a zombie the terminal scan then has to clean up after the fact.
        // One rule controls every receivability decision in this loop: delivery status,
        // inbox write flags, wait closure, wake eligibility, and the direct re-anchor.
        const parentReceivable = parentLive && parent.status !== 'stopping'
        const effectiveScope = (work.privacy_scoped === 1 || work.visibility === 'private') && call.visible_scope === 'room' && !explicitPublish
          ? 'private'
          : call.visible_scope
        const deliveryStatus = !parent ? 'undeliverable' : parentReceivable ? 'delivered' : 'archived'

        stmt.settleCall.run(
          outcome,
          deliveryStatus,
          work.revision,
          toSql(summary),
          toSql(effectiveResultRef),
          toJson(error),
          ts,
          ts,
          deliveryStatus === 'delivered' ? ts : null,
          call.call_id,
        )

        if (parent) {
          const shouldNotifyParent = parentReceivable && notifyParents && (suppressParentBotId === undefined || parent.bot_id !== suppressParentBotId)
          const dedupKey = `call:${call.call_id}:result`
          const resultPayload = {
            ...(resultMeta && typeof resultMeta === 'object' ? resultMeta : {}),
            ...(work.meta_json ? { workMeta: fromJson(work.meta_json) } : {}),
            ...(call.meta_json ? { callMeta: fromJson(call.meta_json) } : {}),
            outcome,
            returnAddress: call.return_address,
            visibleScope: effectiveScope,
            ...(error !== undefined ? { error } : {}),
          }
          const existingMsg = stmt.getInboxByDedup.get(parent.work_id, dedupKey)
          if (!existingMsg) {
            const seq = stmt.nextInboxSeq.get(parent.work_id).next_seq
            stmt.insertInbox.run(
              parent.work_id,
              seq,
              dedupKey,
              'result',
              work.logical_address,
              work.bot_id,
              call.call_id,
              null,
              work.revision,
              toSql(effectiveResultRef),
              toSql(summary),
              toJson(resultPayload),
              shouldNotifyParent ? null : ts,
              shouldNotifyParent ? 0 : 1,
              null,
              ts,
            )
          }

          // #3965: the parent work of a report-back (`post_to_group` with `report_back`) can
          // already be terminal when the group's replies finally arrive — the caller cancelled
          // or crashed out of the delegation, the wait was abandoned, or the parent settled
          // through another path. The archive on the terminal parent is correct history, but a
          // terminal work can never be woken, so the contract "the final outcome comes back to
          // you as a new message" silently broke: the result rotted unread forever. Report-back
          // is a promise to the caller BOT (whose foreground chat is permanent), not to the
          // parent work row — unlike `delegate_work` results, which belong to the parent work
          // alone and correctly archive with it. Re-anchor such results onto the caller's
          // foreground work INSIDE this same transaction: the terminal work row stays
          // immutable (never re-queued, never re-run), the copy dedups against redelivery, and
          // the foreground chat consumes it in one normal turn.
          //
          // R1 guards (every check is read-only and runs BEFORE any write; writes only happen
          // once reparenting is provably safe):
          // - `reparentReportToForeground` must carry roster validity from `deliverRoomReport`,
          //   so cascade stops of deleted bots never reparent and no orphan `fg` row is created
          //   for a bot nobody can verify;
          // - a foreground-kind parent never reparents at all (it IS the re-anchor target);
          // - the deterministic `fg:<botId>` row must never be resurrected from a terminal
          //   status: if that row exists while no live foreground work is found, reparenting
          //   is skipped entirely.
          // #3975-R2/P1-3: a parent in `stopping` cannot consume results either —
          // `wakeWorkIfSchedulable` returns undefined for it and the work falls into a
          // terminal status moments later — so it counts as non-receivable and the report
          // re-anchors immediately instead of parking a zombie unread row on a dying parent.
          if (
            reparentReportToForeground
            && !parentReceivable
            && parent.kind !== 'foreground'
            && fromJson(call.meta_json)?.kind === 'room_report'
            && typeof parent.bot_id === 'string' && parent.bot_id !== ''
            && notifyParents
            && (suppressParentBotId === undefined || parent.bot_id !== suppressParentBotId)
          ) {
            const fgTargetId = `fg:${parent.bot_id}`
            const liveForeground = stmt.getForegroundWork.get(parent.bot_id)
            const deterministicRow = stmt.getWork.get(fgTargetId)
            if (liveForeground === undefined && deterministicRow !== undefined) {
              // The deterministic foreground row exists but no LIVE foreground work does, so
              // that row is terminal (or otherwise not receivable). Resurrecting it would
              // break terminal-work immutability, so the result stays archived on the parent.
            } else {
              const fgMeta = reparentForegroundMeta && typeof reparentForegroundMeta === 'object' ? reparentForegroundMeta : {}
              const foreground = ensureForegroundWork({
                botId: parent.bot_id,
                // Only row creation consumes these fields; an existing live row is returned
                // unchanged, so stale context never overwrites the caller's real session.
                ...(typeof fgMeta.sessionId === 'string' && fgMeta.sessionId !== '' ? { sessionId: fgMeta.sessionId } : {}),
                ...(typeof fgMeta.workspaceDir === 'string' && fgMeta.workspaceDir !== '' ? { workspaceDir: fgMeta.workspaceDir } : {}),
                ...(typeof fgMeta.executionKind === 'string' && fgMeta.executionKind !== '' ? { executionKind: fgMeta.executionKind } : {}),
                privacyScoped: fgMeta.privacyScoped === true,
              }).work
              if (foreground.workId !== parent.work_id && !TERMINAL_WORK_STATUSES.has(foreground.status)) {
                const fallbackRow = stmt.getWork.get(foreground.workId)
                if (fallbackRow !== undefined) {
                  // #3975-R4/P2: same invariant as the zombie scan — only an ACTUAL insert
                  // justifies a wake. A dedup hit means the copy is already being handled;
                  // waking an idle foreground here would phantom-run a turn over nothing new.
                  let insertedCopy = false
                  if (!stmt.getInboxByDedup.get(foreground.workId, dedupKey)) {
                    insertedCopy = true
                    // #3975-R2/P1: the copy that lands on the caller's OWN foreground chat is
                    // sanitized — `resultMeta.sessionId` names the member session of the room
                    // the report was posted FROM (or where the caller delegated from), not the
                    // foreground chat. Keeping it would make the scheduler deliver the result
                    // back into a stopped group session AND persistently overwrite
                    // `fg:<botId>.session_id` via `beginDeliveryAttempt`'s COALESCE. A stopped
                    // room parent's `imOrigin` likewise must never leak into the Bot's own chat.
                    const reparentedPayload = { ...resultPayload }
                    delete reparentedPayload.sessionId
                    if (typeof parent.room_id === 'string' && parent.room_id !== '') {
                      delete reparentedPayload.imOrigin
                    }
                    reparentedPayload.reparentedFrom = parent.work_id
                    reparentedPayload.reparentedParentStatus = parent.status
                    const fgSeq = stmt.nextInboxSeq.get(foreground.workId).next_seq
                    stmt.insertInbox.run(
                      foreground.workId,
                      fgSeq,
                      dedupKey,
                      'result',
                      work.logical_address,
                      work.bot_id,
                      call.call_id,
                      null,
                      work.revision,
                      toSql(effectiveResultRef),
                      toSql(summary),
                      toJson(reparentedPayload),
                      null,
                      0,
                      null,
                      ts,
                    )
                  }
                  const latestForeground = stmt.getWork.get(foreground.workId)
                  if (insertedCopy && latestForeground && wakeWorkIfSchedulable(latestForeground, {
                    priority: 'foreground',
                    reason: 'reparented_report_result',
                    ts,
                  }) === 'woken' && !wokenParents.includes(foreground.workId)) {
                    wokenParents.push(foreground.workId)
                  }
                }
              }
            }
          }

          const waitRow = stmt.getOpenWaitByTarget.get(parent.work_id, 'call', call.call_id)
          if (waitRow) {
            const wasRequired = waitRow.required === 1
            stmt.closeWait.run(
              parentReceivable ? 'resolved' : 'cancelled',
              toJson({ callId: call.call_id, outcome, targetRevision: work.revision }),
              ts,
              ts,
              waitRow.wait_id,
            )
            if (shouldNotifyParent) stmt.cancelOtherStaleRequiredCallWaits.run(ts, ts, parent.work_id, workId)
            const afterReq = stmt.countOpenRequiredWaits.get(parent.work_id).n
            const latestParent = stmt.getWork.get(parent.work_id)
            const afterBlocking = blockingRequiredWaitsFor(latestParent)
            // A foreground chat never settles to `done` and hosts independent user delegations,
            // so every settled child call wakes it instead of holding completed answers behind
            // unrelated sibling waits (#2695). Non-foreground works keep the live-waits barrier
            // while ignoring held (`paused`/`needs_verification`/`stopping`) call children (#2707).
            if (shouldNotifyParent && (latestParent.kind === 'foreground' || (wasRequired && afterBlocking === 0))) {
              const priority = latestParent.kind === 'foreground' ? 'foreground' : latestParent.priority
              const wakeReason = afterReq === 0
                ? 'waits_satisfied'
                : (latestParent.kind === 'foreground' ? 'foreground_child_result' : 'waits_satisfied')
              const woke = wakeWorkIfSchedulable(latestParent, { priority, reason: wakeReason, ts })
              if (woke === 'woken') {
                if (!satisfiedParents.includes(parent.work_id)) satisfiedParents.push(parent.work_id)
                if (!wokenParents.includes(parent.work_id)) wokenParents.push(parent.work_id)
              } else if (woke === 'running') {
                if (!satisfiedParents.includes(parent.work_id)) satisfiedParents.push(parent.work_id)
              }
            }
          } else if (shouldNotifyParent) {
            stmt.cancelOtherStaleRequiredCallWaits.run(ts, ts, parent.work_id, workId)
            const afterReq = stmt.countOpenRequiredWaits.get(parent.work_id).n
            const latestParent = stmt.getWork.get(parent.work_id)
            const afterBlocking = latestParent ? blockingRequiredWaitsFor(latestParent) : 0
            if (latestParent && (latestParent.kind === 'foreground' || afterBlocking === 0)) {
              const priority = latestParent.kind === 'foreground' ? 'foreground' : latestParent.priority
              const wakeReason = latestParent.kind === 'foreground'
                ? 'foreground_child_result'
                : (afterReq === 0 ? 'waits_satisfied' : 'child_result_unblocked')
              const woke = wakeWorkIfSchedulable(latestParent, { priority, reason: wakeReason, ts })
              if (woke === 'woken') {
                if (!satisfiedParents.includes(parent.work_id)) satisfiedParents.push(parent.work_id)
                if (!wokenParents.includes(parent.work_id)) wokenParents.push(parent.work_id)
              } else if (woke === 'running') {
                if (!satisfiedParents.includes(parent.work_id)) satisfiedParents.push(parent.work_id)
              }
            }
          }
        }

        settledCalls.push(mapCall(stmt.getCall.get(call.call_id)))
      }

      // #3975-R2/P1-3 (reverse race): a report-back result can be delivered live onto this
      // work BEFORE the work settles terminal — e.g. the report settled while this parent was
      // still waiting on another child, and `stopWork` (or a failure settlement) lands before
      // the result was consumed. Such rows are unread, unarchived zombies: this terminal work
      // can never consume them, no future settlement will ever scan this inbox again, and
      // `reconcileRuntimeInvariants` never touches terminal works. The Issue #3965 production
      // snapshot (`delivery_status='delivered'`, `archived=0`, unread, parent stopped) is
      // exactly this interleaving. Re-anchor every zombie report row onto the caller's live
      // foreground work inside this same transaction:
      // - the original row is archived as honest history on the terminal parent;
      // - the foreground copy shares the SAME dedup key (`call:<id>:result`), so a redelivery
      //   or a repeated settlement can never insert it twice;
      // - #3975-R3/P1-2: this scan NEVER creates the deterministic `fg:<botId>` row. Only
      //   `deliverRoomReport` carries roster-verified creation context; this layer has none,
      //   and copying this settling work's own `session_id`/`workspace_dir`/`privacy_scoped`
      //   would fabricate a foreground row bound to the wrong session — a room work's
      //   `session_id` is the member's group session and its workspace the group folder,
      //   which would make `getWorkBySession` resolve the group session as `foreground` and
      //   mis-bind approvals. A bot whose foreground row already lives receives its copies;
      //   a bot without one keeps the archived rows as honest history, and any still-valid
      //   direct delivery re-anchors with verified metadata instead;
      // - #3975-R3/P1-1: stops cascading from the deletion of THIS work's owner bot
      //   (`deletingBotId === work.bot_id`) skip re-anchoring entirely — the foreground would
      //   belong to a dead roster entry. Cascade-stopped children owned by other, living
      //   bots are unaffected and still re-anchor;
      // - #3975-R3/P1-3: the foreground is woken ONLY when this scan actually inserted at
      //   least one copy. A dedup-hit copy means the original insert already woke the
      //   foreground earlier; re-waking an idle foreground with nothing new to read would
      //   be a phantom `queued` flip.
      if (
        work.kind !== 'foreground'
        && typeof work.bot_id === 'string' && work.bot_id !== ''
        && work.bot_id !== deletingBotId
      ) {
        const zombieRows = stmt.unreadReportResults.all(workId)
        if (zombieRows.length > 0) {
          const liveForeground = stmt.getForegroundWork.get(work.bot_id)
          let insertedAny = false
          for (const zombie of zombieRows) {
            if (liveForeground !== undefined) {
              const zombiePayload = fromJson(zombie.payload_json) ?? {}
              const reparentedPayload = { ...zombiePayload }
              delete reparentedPayload.sessionId
              if (typeof work.room_id === 'string' && work.room_id !== '') {
                delete reparentedPayload.imOrigin
              }
              reparentedPayload.reparentedFrom = workId
              reparentedPayload.reparentedParentStatus = outcome
              if (!stmt.getInboxByDedup.get(liveForeground.work_id, zombie.dedup_key)) {
                const fgSeq = stmt.nextInboxSeq.get(liveForeground.work_id).next_seq
                stmt.insertInbox.run(
                  liveForeground.work_id,
                  fgSeq,
                  zombie.dedup_key,
                  zombie.kind,
                  zombie.sender_address,
                  zombie.sender_bot_id,
                  zombie.call_id,
                  zombie.wait_id,
                  zombie.target_revision,
                  zombie.body_ref,
                  zombie.body_preview,
                  toJson(reparentedPayload),
                  null,
                  0,
                  null,
                  ts,
                )
                insertedAny = true
              }
            }
            // The zombie row itself is archived in every case — including when no live
            // foreground exists to receive a copy. The row keeps its full content as
            // honest terminal-parent history; only the unread zombie state is resolved.
            stmt.archiveInboxRow.run(ts, workId, zombie.seq)
          }
          if (insertedAny && liveForeground !== undefined) {
            const latestForeground = stmt.getWork.get(liveForeground.work_id)
            if (latestForeground && wakeWorkIfSchedulable(latestForeground, {
              priority: 'foreground',
              reason: 'reparented_report_result',
              ts,
            }) === 'woken' && !wokenParents.includes(liveForeground.work_id)) {
              wokenParents.push(liveForeground.work_id)
            }
          }
        }
      }

      const settledWork = mapWork(stmt.getWork.get(workId))
      const settledResult = {
        settled: true,
        alreadyTerminal: false,
        conflict: false,
        work: settledWork,
        settledCalls,
        wokenParents,
        satisfiedParents,
        wokenAskers,
      }
      txSettledEvents.push({
        outcome,
        ...settledResult,
        ...(summary !== undefined ? { summary } : {}),
        ...(error !== undefined ? { error } : {}),
        notifyParents,
        ...(suppressParentBotId !== undefined ? { suppressParentBotId } : {}),
      })
      return settledResult
    })
  }

  function stopWork(workId, { reason = 'Stopped', by, cascadeChildren = false, summary, resultMeta, notifyParents = true, suppressParentBotId, captureExecution = false, deletingBotId } = {}) {
    nonEmptyString(workId, 'workId')
    return transaction(() => {
      const work = stmt.getWork.get(workId)
      if (!work) throw new CoordinationError('coordination/not_found', `Work ${workId} not found`)
      const stoppedChildren = []
      const executionSnapshots = []
      const cascadeWokenParents = []
      const cascadeWokenAskers = []
      if (cascadeChildren) {
        const outgoing = stmt.openCallsForParent.all(workId)
        for (const call of outgoing) {
          const child = stmt.getWork.get(call.child_work_id)
          if (child && !TERMINAL_WORK_STATUSES.has(child.status)) {
            // The deletion marker propagates down the whole cascade tree unchanged: it names
            // the DELETED bot, not the stopped one, so children owned by other living bots
            // keep their zombie re-anchor while the deleted bot's own works skip it.
            const childRes = stopWork(child.work_id, { reason, by, cascadeChildren: true, notifyParents: false, captureExecution, ...(deletingBotId !== undefined ? { deletingBotId } : {}) })
            if (childRes.settled) stoppedChildren.push(child.work_id, ...childRes.stoppedChildren)
            // #3975-R4/P1: cascade-stopped children owned by LIVING bots re-anchor their
            // zombie reports onto their own foregrounds and queue them — those wakes must
            // reach the outer caller or the scheduler is never kicked and the re-anchored
            // copy sits unconsumed. Collect them into FRESH arrays (never mutating
            // `res.wokenParents`/`res.wokenAskers`, which per-settlement events reference).
            if (Array.isArray(childRes.wokenParents)) cascadeWokenParents.push(...childRes.wokenParents)
            if (Array.isArray(childRes.wokenAskers)) cascadeWokenAskers.push(...childRes.wokenAskers)
            if (captureExecution) {
              executionSnapshots.push(...childRes.executionSnapshots)
            }
          }
        }
      }
      const res = settleWork({
        workId,
        outcome: 'stopped',
        force: true,
        summary: summary ?? reason,
        ...(resultMeta !== undefined ? { resultMeta } : {}),
        notifyParents,
        ...(suppressParentBotId !== undefined ? { suppressParentBotId } : {}),
        ...(deletingBotId !== undefined ? { deletingBotId } : {}),
        error: { code: 'work/stopped', message: reason, ...(by ? { by } : {}) },
      })
      if (captureExecution && res.settled) executionSnapshots.unshift(mapWork(work))
      const mergedWokenParents = cascadeWokenParents.length > 0
        ? [...new Set([...(res.wokenParents ?? []), ...cascadeWokenParents])]
        : res.wokenParents
      const mergedWokenAskers = cascadeWokenAskers.length > 0
        ? [...new Set([...(res.wokenAskers ?? []), ...cascadeWokenAskers])]
        : res.wokenAskers
      return { ...res, wokenParents: mergedWokenParents, wokenAskers: mergedWokenAskers, stoppedChildren, ...(captureExecution ? { executionSnapshots } : {}) }
    })
  }

  function pauseWork(workId, { reason = 'paused', detail, status = 'paused', pauseChain = false } = {}) {
    nonEmptyString(workId, 'workId')
    oneOf(status, ['paused', 'needs_verification'], 'status')
    return transaction(() => {
      const work = stmt.getWork.get(workId)
      if (!work) throw new CoordinationError('coordination/not_found', `Work ${workId} not found`)
      if (TERMINAL_WORK_STATUSES.has(work.status)) {
        return { paused: false, reason: 'work_terminal', pausedWorkIds: [], work: mapWork(work) }
      }
      const targets = pauseChain
        ? stmt.listChainActiveWorks.all(work.root_work_id).filter(t => t.kind !== 'foreground' || t.work_id === workId)
        : [work]
      const ts = now()
      const pausedWorkIds = []
      const updateStmt = db.prepare(`
        UPDATE works
        SET status = ?,
            claim_token = NULL,
            claim_owner = NULL,
            claimed_at = NULL,
            pause_reason = ?,
            pause_detail_json = ?,
            meta_json = ?,
            updated_at = ?
        WHERE work_id = ?
      `)
      for (const target of targets) {
        const meta = fromJson(target.meta_json) ?? {}
        const nextMeta = { ...meta, pauseCount: (Number.isInteger(meta.pauseCount) ? meta.pauseCount : 0) + 1 }
        delete nextMeta.requeuedClaim
        delete nextMeta.claimedPriorReadSeqs
        updateStmt.run(status, toSql(reason), toJson(detail), toJson(nextMeta), ts, target.work_id)
        stmt.deleteReady.run(target.work_id)
        pausedWorkIds.push(target.work_id)
      }
      // Pausing the last live child of a non-group parent that already holds unread waking
      // results (e.g. from finished siblings) unblocks that parent immediately instead of
      // stranding those results behind a paused child awaiting manual action.
      const wokenParents = unblockParentsOfHeldWorksInternal(pausedWorkIds, ts, 'sibling_paused_unblock')
      if (status === 'needs_verification') {
        const detailInfo = detail && typeof detail === 'object' ? detail : {}
        for (const targetId of pausedWorkIds) {
          notifyInterruptionInternal(stmt.getWork.get(targetId), {
            ts,
            toolNames: Array.isArray(detailInfo.toolNames) && detailInfo.toolNames.length > 0 ? detailInfo.toolNames : detailInfo.interruptedTools,
            toolCalls: detailInfo.toolCalls,
            failure: detailInfo.failure,
          })
        }
      }
      return {
        paused: true,
        pausedWorkIds,
        wokenParents,
        work: mapWork(stmt.getWork.get(workId)),
      }
    })
  }

  function resumeWork(workId, { resumeChain = true, resetProgress = true, reason = 'resume' } = {}) {
    nonEmptyString(workId, 'workId')
    return transaction(() => {
      const work = stmt.getWork.get(workId)
      if (!work) throw new CoordinationError('coordination/not_found', `Work ${workId} not found`)
      const targets = resumeChain
        ? stmt.listChainPausedWorks.all(work.root_work_id)
        : (work.status === 'paused' || work.status === 'needs_verification' ? [work] : [])
      if (targets.length === 0) {
        return { resumed: false, resumedWorkIds: [], queuedWorkIds: [], work: mapWork(work) }
      }
      const ts = now()
      const resumedWorkIds = []
      const queuedWorkIds = []
      const clearPause = db.prepare(`
        UPDATE works
        SET status = 'waiting',
            claim_token = NULL,
            claim_owner = NULL,
            claimed_at = NULL,
            active_delivery_key = NULL,
            active_turn = NULL,
            pause_reason = NULL,
            pause_detail_json = NULL,
            stagnation_count = CASE WHEN ? = 1 THEN 0 ELSE stagnation_count END,
            stagnation_key = CASE WHEN ? = 1 THEN NULL ELSE stagnation_key END,
            progress_signature = CASE WHEN ? = 1 THEN NULL ELSE progress_signature END,
            meta_json = ?,
            updated_at = ?
        WHERE work_id = ?
      `)
      const markQueued = db.prepare("UPDATE works SET status = 'queued', updated_at = ? WHERE work_id = ?")
      // Pass 1: move all resumed targets out of paused/needs_verification first so
      // `blockingRequiredWaitsFor` sees concurrently resumed children as live again.
      for (const target of targets) {
        const nextMetaJson = withoutRequeuedClaimMeta(target.meta_json)
        clearPause.run(resetProgress ? 1 : 0, resetProgress ? 1 : 0, resetProgress ? 1 : 0, nextMetaJson, ts, target.work_id)
        resumedWorkIds.push(target.work_id)
      }
      // Pass 2: queue targets with no open required waits, or non-group targets that have
      // unread waking inbox items and zero live blocking required waits remaining.
      for (const target of targets) {
        stmt.cancelStaleRequiredCallWaits.run(ts, ts, target.work_id)
        const openReqWaits = stmt.countOpenRequiredWaits.get(target.work_id).n
        const shouldQueue = openReqWaits === 0
          || ((target.kind === 'foreground' || blockingRequiredWaitsFor(target) === 0)
            && stmt.hasUnreadWakingAfter.get(target.work_id, 0) !== undefined)
        if (shouldQueue) {
          markQueued.run(ts, target.work_id)
          const refreshed = stmt.getWork.get(target.work_id)
          enqueueReadyInternal(refreshed, refreshed.kind === 'foreground' ? 'foreground' : refreshed.priority, reason, ts)
          queuedWorkIds.push(target.work_id)
        }
      }
      if (resetProgress && resumeChain) {
        db.prepare('UPDATE works SET stagnation_count = 0, stagnation_key = NULL, progress_signature = NULL, updated_at = ? WHERE root_work_id = ? OR work_id = ?')
          .run(ts, work.root_work_id, work.root_work_id)
      }
      return {
        resumed: true,
        resumedWorkIds,
        queuedWorkIds,
        work: mapWork(stmt.getWork.get(workId)),
      }
    })
  }

  function recordProgressCheck({
    workId,
    unresolvedKey,
    workspaceDigest = '',
    outputDigest = '',
    errorSignature = '',
    revision,
    threshold = DEFAULT_STAGNATION_THRESHOLD,
    pauseOnStagnation = true,
    reason,
  }) {
    nonEmptyString(workId, 'workId')
    nonEmptyString(unresolvedKey, 'unresolvedKey')
    const limit = Math.max(2, Math.trunc(threshold))

    return transaction(() => {
      const work = stmt.getWork.get(workId)
      if (!work) throw new CoordinationError('coordination/not_found', `Work ${workId} not found`)
      const rootWorkId = work.root_work_id ?? work.work_id
      const root = stmt.getWork.get(rootWorkId) ?? work
      // Chain-wide revision sum ensures parent and child checks share a consistent revision
      // baseline while any revision anywhere in the chain immediately invalidates stagnation.
      const effectiveRevision = revision ?? stmt.sumChainRevisions.get(root.work_id).rev_sum
      const signature = computeProgressSignature({
        revision: effectiveRevision,
        workspaceDigest,
        outputDigest,
        errorSignature,
      })

      const sameKey = root.stagnation_key === unresolvedKey
      const sameSig = root.progress_signature === signature
      const progressed = !(sameKey && sameSig)
      const count = progressed ? 1 : (root.stagnation_count + 1)
      const ts = now()

      db.prepare(`
        UPDATE works
        SET stagnation_key = ?,
            progress_signature = ?,
            stagnation_count = ?,
            updated_at = ?
        WHERE work_id = ?
      `).run(unresolvedKey, signature, count, ts, root.work_id)

      if (work.work_id !== root.work_id) {
        db.prepare(`
          UPDATE works
          SET stagnation_key = ?,
              progress_signature = ?,
              stagnation_count = ?,
              updated_at = ?
          WHERE work_id = ?
        `).run(unresolvedKey, signature, count, ts, work.work_id)
      }

      const stagnant = !progressed && count >= limit
      let pausedWorkIds = []
      if (stagnant && pauseOnStagnation) {
        const paused = pauseWork(workId, {
          reason: 'no_progress',
          pauseChain: true,
          detail: {
            message: reason ?? `No measurable progress across ${count} visits to "${unresolvedKey}"`,
            unresolvedKey,
            signature,
            count,
            threshold: limit,
            revision: effectiveRevision,
            workspaceDigest,
            outputDigest,
            errorSignature,
          },
        })
        pausedWorkIds = paused.pausedWorkIds
      }

      return {
        progressed,
        stagnant,
        paused: pausedWorkIds.length > 0,
        count,
        threshold: limit,
        signature,
        rootWorkId: root.work_id,
        pausedWorkIds,
      }
    })
  }

  function setCallDeliveryStatus(callId, deliveryStatus) {
    nonEmptyString(callId, 'callId')
    oneOf(deliveryStatus, CALL_DELIVERY_STATUSES, 'deliveryStatus')
    return transaction(() => {
      const existing = stmt.getCall.get(callId)
      if (!existing) throw new CoordinationError('coordination/not_found', `Call ${callId} not found`)
      const ts = now()
      stmt.updateCallDelivery.run(deliveryStatus, ts, deliveryStatus, ts, callId)
      return mapCall(stmt.getCall.get(callId))
    })
  }

  function requeueInterruptedWork(workId, { reason = 'restart_reconcile', priority } = {}) {
    nonEmptyString(workId, 'workId')
    return transaction(() => {
      const work = stmt.getWork.get(workId)
      if (!work) throw new CoordinationError('coordination/not_found', `Work ${workId} not found`)
      if (TERMINAL_WORK_STATUSES.has(work.status)) {
        return { requeued: false, reason: 'work_terminal', work: mapWork(work) }
      }
      const ts = now()
      clearPendingSessionBindMeta(work, ts)
      const currentForRequeue = stmt.getWork.get(workId)
      const nextMetaJson = withRequeuedClaimMeta(currentForRequeue)
      db.prepare(`
        UPDATE works
        SET status = 'queued',
            claim_token = NULL,
            claim_owner = NULL,
            claimed_at = NULL,
            active_delivery_key = NULL,
            active_turn = NULL,
            meta_json = ?,
            updated_at = ?
        WHERE work_id = ?
      `).run(nextMetaJson, ts, workId)
      const refreshed = stmt.getWork.get(workId)
      enqueueReadyInternal(refreshed, priority ?? (refreshed.kind === 'foreground' ? 'foreground' : refreshed.priority), reason, ts)
      return { requeued: true, work: mapWork(refreshed) }
    })
  }

  // Requeues a non-group `running` work whose host turn is confirmed gone (no live turn,
  // no parked inbox delivery, no in-flight dispatch) while unread waking inbox input
  // (such as an `answer_work` reply) sits unconsumed with zero blocking required waits.
  // Clears any stale claim and `requeuedClaim` allowlist so the fresh delivery runs cleanly.
  function requeueStrandedRunningWork(workId, { reason = 'stranded_running_requeue', priority, afterClaimedOnly = false } = {}) {
    nonEmptyString(workId, 'workId')
    return transaction(() => {
      const work = stmt.getWork.get(workId)
      if (!work) return { requeued: false, reason: 'not_found' }
      if (work.status !== 'running') return { requeued: false, reason: 'not_running', work: mapWork(work) }
      if (work.kind === 'room_work' && (work.origin_kind === 'group' || work.origin_kind === 'group_report')) {
        return { requeued: false, reason: 'relay_managed', work: mapWork(work) }
      }
      if (work.api_run_id !== null || (work.origin_kind ?? '') === 'request_dedup') {
        return { requeued: false, reason: 'excluded_work', work: mapWork(work) }
      }
      if (blockingRequiredWaitsFor(work) > 0) {
        return { requeued: false, reason: 'still_blocked', work: mapWork(work) }
      }
      const afterSeq = afterClaimedOnly ? (work.claimed_inbox_seq ?? 0) : 0
      if (stmt.hasUnreadWakingAfter.get(workId, afterSeq) === undefined) {
        return { requeued: false, reason: 'no_unread_waking', work: mapWork(work) }
      }
      const ts = now()
      clearPendingSessionBindMeta(work, ts)
      const current = stmt.getWork.get(workId)
      const nextMetaJson = withoutRequeuedClaimMeta(current.meta_json)
      db.prepare(`
        UPDATE works
        SET status = 'queued',
            claim_token = NULL,
            claim_owner = NULL,
            claimed_at = NULL,
            active_delivery_key = NULL,
            active_turn = NULL,
            meta_json = ?,
            updated_at = ?
        WHERE work_id = ?
      `).run(nextMetaJson, ts, workId)
      const refreshed = stmt.getWork.get(workId)
      enqueueReadyInternal(refreshed, priority ?? (refreshed.kind === 'foreground' ? 'foreground' : refreshed.priority), reason, ts)
      return { requeued: true, work: mapWork(refreshed) }
    })
  }

  // Repairs the waiting-with-nothing starvation invariant: a work left in `waiting`
  // with zero open required waits must never sit there forever. One caller-side path
  // (dropping an empty shell silently) closes a wait without waking the waiter, so the
  // waiter is re-derived here exactly as `settleWork`/`resolveWait` do for loud closes:
  // unread waking inbox content means something arrived it has not seen — requeue it;
  // a foreground work with nothing unread simply yields back to `idle` (it belongs to
  // the user's chat and must never dispatch a ghost turn); any other live work is
  // requeued so it can finish and report instead of deadlocking its own parent.
  // Works with any open required wait, non-waiting works and terminal works are untouched.
  // The repair itself, factored out of `unstarveWaitingWork` so the single-work path,
  // the startup invariant sweep and the atomic silent-shell drop all derive the waiter
  // the same way inside whatever transaction the caller already opened. Must only be
  // called with a live write transaction active.
  function unstarveWaitingWorkInternal(work, { reason, ts }) {
    if (TERMINAL_WORK_STATUSES.has(work.status)) {
      return { action: 'untouched', reason: 'work_terminal', work: mapWork(work) }
    }
    if (work.status !== 'waiting') {
      return { action: 'untouched', reason: 'not_waiting', work: mapWork(work) }
    }
    // Group-relay-managed works (room batch members, room report trackers) are driven by
    // the relay watching the room Session, never by a coordDb dispatch turn of their own.
    // Requeueing one would dispatch a contentless fake turn into the member's Session and
    // settle the report empty, cutting its caller off while the round is still running —
    // their reconciler (`settleRoomBatches`) owns their recovery, exactly as the
    // interrupted-work loop already leaves them to it.
    if (work.kind === 'room_work' && (work.origin_kind === 'group' || work.origin_kind === 'group_report')) {
      return { action: 'untouched', reason: 'relay_managed', work: mapWork(work) }
    }
    const openRequired = stmt.countOpenRequiredWaits.get(work.work_id).n
    if (openRequired > 0) {
      return { action: 'untouched', reason: 'still_waiting', work: mapWork(work) }
    }
    const unreadWaking = stmt.hasUnreadWakingAfter.get(work.work_id, 0)
    if (unreadWaking !== undefined || work.kind !== 'foreground') {
      db.prepare("UPDATE works SET status = 'queued', updated_at = ? WHERE work_id = ?").run(ts, work.work_id)
      const refreshed = stmt.getWork.get(work.work_id)
      enqueueReadyInternal(refreshed, refreshed.kind === 'foreground' ? 'foreground' : refreshed.priority, reason, ts)
      return { action: 'requeued', reason: unreadWaking !== undefined ? 'unread_inbox' : 'finish_unstarved', work: mapWork(refreshed) }
    }
    db.prepare("UPDATE works SET status = 'idle', updated_at = ? WHERE work_id = ?").run(ts, work.work_id)
    return { action: 'idled', reason: 'nothing_pending', work: mapWork(stmt.getWork.get(work.work_id)) }
  }

  function unstarveWaitingWork(workId, { reason = 'waits_closed_silently' } = {}) {
    nonEmptyString(workId, 'workId')
    return transaction(() => {
      const work = stmt.getWork.get(workId)
      if (!work) throw new CoordinationError('coordination/not_found', `Work ${workId} not found`)
      return unstarveWaitingWorkInternal(work, { reason, ts: now() })
    })
  }

  // Startup invariant sweep: no work may sit in `waiting` with zero open required waits.
  // A host crash anywhere between a silent wait close and its caller repair leaves exactly
  // that state behind even when both sides were individually atomic, so boot must re-derive
  // the repair for every starved waiter it finds instead of trusting that earlier repairs
  // always committed. One transaction covers the whole sweep, so the database is either
  // fully healed or untouched.
  let hasIdleSweepCandidateStmt
  function hasRuntimeReconcileCandidates() {
    if (hasIdleSweepCandidateStmt === undefined) {
      // Uses indexed status/read_at lookups outside any write transaction; if none of
      // these 4 predicates match, sweepStarvedWaitingWorks({ includeStrandedIdleChildren: false })
      // is provably a no-op and avoids acquiring SQLite's BEGIN IMMEDIATE write lock while idle.
      hasIdleSweepCandidateStmt = db.prepare(`
        SELECT 1 WHERE
          EXISTS (SELECT 1 FROM waits WHERE status = 'open')
          OR EXISTS (SELECT 1 FROM calls WHERE status = 'open')
          OR EXISTS (SELECT 1 FROM works WHERE status IN ('queued', 'waiting'))
          OR EXISTS (SELECT 1 FROM inbox WHERE read_at IS NULL AND kind <> 'note')
      `)
    }
    return hasIdleSweepCandidateStmt.get() !== undefined
  }

  function sweepStarvedWaitingWorks({ reason = 'startup_invariant_sweep', includeStrandedIdleChildren = true, busySessionIds, pendingSecretTargetIds } = {}) {
    if (!includeStrandedIdleChildren && !hasRuntimeReconcileCandidates()) {
      return { swept: 0, cancelledWaits: 0, archivedCalls: 0, results: [] }
    }
    const busySessions = busySessionIds instanceof Set
      ? busySessionIds
      : (Array.isArray(busySessionIds) && busySessionIds.length > 0 ? new Set(busySessionIds) : undefined)
    const pendingBindClause = includeStrandedIdleChildren
      ? ''
      : "AND COALESCE(json_extract(w.meta_json, '$.pendingSessionBind'), 0) <> 1"
    return transaction(() => {
      const ts = now()
      const staleAskWaits = stmt.listActiveWorksStaleAskWaits.all()
      for (const askWait of staleAskWaits) {
        const dedupKey = `ask:${askWait.wait_id}:target_terminal`
        if (stmt.getInboxByDedup.get(askWait.work_id, dedupKey)) continue
        const outcome = askWait.target_status ?? 'unavailable'
        const seq = stmt.nextInboxSeq.get(askWait.work_id).next_seq
        stmt.insertInbox.run(
          askWait.work_id,
          seq,
          dedupKey,
          'answer',
          askWait.target_logical_address ?? 'system:recovery',
          askWait.target_bot_id ?? null,
          null,
          askWait.wait_id,
          askWait.target_revision ?? 1,
          null,
          `Target work ${askWait.target_work_id} ended (${outcome}) before answering.`,
          toJson({ targetTerminal: true, targetWorkId: askWait.target_work_id, outcome }),
          null,
          0,
          null,
          ts,
        )
      }
      let cancelledWaits = stmt.cancelActiveWorksStaleRequiredCallWaits.run(ts, ts).changes
        + stmt.cancelActiveWorksOrphanedCallWaits.run(ts, ts).changes
        + stmt.cancelActiveWorksStaleAskWaits.run(ts, ts).changes
      const pendingSecrets = pendingSecretTargetIds instanceof Set || Array.isArray(pendingSecretTargetIds)
        ? JSON.stringify([...pendingSecretTargetIds])
        : null
      // Runtime reconciliation has no card snapshot. A settled legacy name on one
      // Bot must not cancel a live card with the same name on another Bot.
      if (includeStrandedIdleChildren || pendingSecrets !== null) {
        cancelledWaits += db.prepare(`
          UPDATE waits
          SET status = 'cancelled', resolution_json = json_object('reason', 'orphaned_secret_request'),
              updated_at = ?, resolved_at = ?
          WHERE kind = 'secret' AND status = 'open'
            AND CASE WHEN ? IS NULL THEN EXISTS (
              SELECT 1 FROM waits sibling
              WHERE sibling.kind = 'secret' AND sibling.target_id = waits.target_id
                AND sibling.status IN ('resolved', 'cancelled')
            ) ELSE target_id NOT IN (SELECT value FROM json_each(?)) END
        `).run(ts, ts, pendingSecrets, pendingSecrets).changes
      }
      const archivedCalls = stmt.archiveOrphanedOpenCalls.run(ts, ts).changes

      const results = []
      if (includeStrandedIdleChildren) {
        // Clear any leftover `pendingSessionBind` reservations from a crashed process on boot.
        const stalePendingBinds = db.prepare(`
          SELECT w.* FROM works w
          WHERE w.status NOT IN ('done', 'failed', 'stopped')
            AND json_extract(w.meta_json, '$.pendingSessionBind') = 1
        `).all()
        for (const row of stalePendingBinds) {
          clearPendingSessionBindMeta(row, ts)
        }
      }

      // Settle delegated non-group child works that already ran/consumed input (or were
      // migrated from legacy `state.works`/`bot.tasks` on startup) yet fell stranded in
      // `idle` with zero open waits, zero unread waking inbox items, no active delivery key,
      // and no ready token. Never touch subagent rows (`meta.child`), live `pendingSessionBind`
      // reservations, busy sessions, or never-dispatched manual `openWork` tracking rows.
      const legacyMigratedIdleClause = includeStrandedIdleChildren
        ? "OR json_extract(w.meta_json, '$.migratedFrom') IN ('state.works', 'bot.tasks')"
        : ''
      const strandedChildren = db.prepare(`
        SELECT w.* FROM works w
        WHERE w.status = 'idle'
          AND w.kind <> 'foreground'
          AND NOT (w.kind = 'room_work' AND w.origin_kind IN ('group', 'group_report'))
          AND w.api_run_id IS NULL
          AND COALESCE(w.origin_kind, '') <> 'request_dedup'
          ${pendingBindClause}
          AND (
            w.last_consumed_seq > 0
            OR w.delivery_attempt > 0
            ${legacyMigratedIdleClause}
          )
          AND w.active_delivery_key IS NULL
          AND (
            w.meta_json IS NULL
            OR (
              json_extract(w.meta_json, '$.child') IS NULL
              AND CASE
                WHEN json_type(w.meta_json, '$.pendingDirectContinuations') = 'array'
                THEN json_array_length(w.meta_json, '$.pendingDirectContinuations')
                ELSE 0
              END = 0
            )
          )
          AND EXISTS (SELECT 1 FROM calls c WHERE c.child_work_id = w.work_id AND c.status = 'open')
          AND NOT EXISTS (SELECT 1 FROM calls oc WHERE oc.parent_work_id = w.work_id AND oc.status = 'open')
          AND NOT EXISTS (SELECT 1 FROM works ch WHERE ch.parent_work_id = w.work_id AND ch.status NOT IN ('done', 'failed', 'stopped'))
          AND NOT EXISTS (SELECT 1 FROM waits wt WHERE wt.work_id = w.work_id AND wt.status = 'open')
          AND NOT EXISTS (SELECT 1 FROM inbox i WHERE i.work_id = w.work_id AND i.read_at IS NULL AND i.kind <> 'note')
          AND NOT EXISTS (SELECT 1 FROM ready r WHERE r.work_id = w.work_id)
      `).all()
      for (const child of strandedChildren) {
        if (busySessions !== undefined && child.session_id && busySessions.has(child.session_id)) continue
        const current = stmt.getWork.get(child.work_id)
        if (!current || current.status !== 'idle') continue
        const openChildCall = db.prepare("SELECT 1 FROM calls WHERE parent_work_id = ? AND status = 'open' LIMIT 1").get(child.work_id)
        if (openChildCall !== undefined) continue
        const summary = 'Work was stranded idle with no pending input.'
        const settled = settleWork({
          workId: child.work_id,
          outcome: 'stopped',
          force: true,
          summary,
          resultMeta: {
            role: 'reply',
            replyTo: child.work_id,
            ...(child.work_ref ? { workRef: child.work_ref } : {}),
            renderedText: terminalWorkResultText({
              outcome: 'stopped',
              workRef: child.work_ref,
              body: summary,
              includeBody: true,
            }),
            source: {
              replyTo: child.work_id,
              ...(child.work_ref ? { workRef: child.work_ref } : {}),
            },
          },
          error: { code: 'coordination/abandoned_idle_child', message: 'Child work was stranded idle with no pending work' },
        })
        if (settled.settled) {
          results.push({ workId: child.work_id, action: 'settled_stranded_child', reason, outcome: 'stopped', ...settled })
        }
      }

      // Restore missing `ready` rows for non-group scheduler works marked `queued`.
      // Exclude `/v1` API tracking rows (`api_run_id IS NOT NULL`), `request_dedup` rows,
      // and live works awaiting async session binding (`pendingSessionBind`).
      const missingReady = db.prepare(`
        SELECT w.* FROM works w
        WHERE w.status = 'queued'
          AND NOT (w.kind = 'room_work' AND w.origin_kind IN ('group', 'group_report'))
          AND w.api_run_id IS NULL
          AND COALESCE(w.origin_kind, '') <> 'request_dedup'
          ${pendingBindClause}
          AND NOT EXISTS (SELECT 1 FROM ready r WHERE r.work_id = w.work_id)
      `).all()
      for (const work of missingReady) {
        enqueueReadyInternal(work, work.kind === 'foreground' ? 'foreground' : work.priority, reason, ts)
        results.push({ workId: work.work_id, action: 'restored_ready', reason })
      }

      // Unstarve non-group scheduler works left in `waiting` with zero open required waits,
      // skipping works whose session currently has active DSH background jobs, subagents, or
      // approvals (`busySessionIds`) so live runtime reconciliation never spins them.
      const starved = db.prepare(`
        SELECT w.* FROM works w
        WHERE w.status = 'waiting'
          AND NOT (w.kind = 'room_work' AND w.origin_kind IN ('group', 'group_report'))
          AND w.api_run_id IS NULL
          AND COALESCE(w.origin_kind, '') <> 'request_dedup'
          ${pendingBindClause}
          AND NOT EXISTS (SELECT 1 FROM waits WHERE waits.work_id = w.work_id AND waits.status = 'open' AND waits.required = 1)
      `).all()
      for (const work of starved) {
        if (busySessions !== undefined && work.session_id && busySessions.has(work.session_id)) continue
        results.push({ workId: work.work_id, ...unstarveWaitingWorkInternal(work, { reason, ts }) })
      }

      // Also wake any non-group `idle`/`waiting` scheduler work that has unread waking inbox
      // items (such as `result` or `answer` rows previously held behind a `paused` /
      // `needs_verification` child, or a foreground result arriving alongside sibling waits)
      // when zero live blocking required waits remain.
      // Exclude `/v1` API tracking rows (`api_run_id IS NOT NULL`, whose initial request is
      // persisted with `wake: false`), `request_dedup` rows, rows with an active delivery key,
      // and live works reserved for async session binding (`pendingSessionBind`).
      const unblockedUnread = db.prepare(`
        SELECT w.* FROM works w
        WHERE w.status IN ('idle', 'waiting')
          AND NOT (w.kind = 'room_work' AND w.origin_kind IN ('group', 'group_report'))
          AND w.api_run_id IS NULL
          AND COALESCE(w.origin_kind, '') <> 'request_dedup'
          ${pendingBindClause}
          AND w.active_delivery_key IS NULL
          AND EXISTS (
            SELECT 1 FROM inbox i
            WHERE i.work_id = w.work_id
              AND i.read_at IS NULL
              AND i.kind <> 'note'
          )
      `).all()
      for (const work of unblockedUnread) {
        if (blockingRequiredWaitsFor(work) > 0) continue
        db.prepare("UPDATE works SET status = 'queued', updated_at = ? WHERE work_id = ?").run(ts, work.work_id)
        const refreshed = stmt.getWork.get(work.work_id)
        enqueueReadyInternal(refreshed, refreshed.kind === 'foreground' ? 'foreground' : refreshed.priority, reason, ts)
        results.push({ workId: work.work_id, action: 'requeued', reason: 'held_wait_unblocked', work: mapWork(refreshed) })
      }

      return { swept: results.length, cancelledWaits, archivedCalls, results }
    })
  }

  function reconcileRuntimeInvariants({ reason = 'runtime_reconcile', busySessionIds } = {}) {
    return sweepStarvedWaitingWorks({ reason, includeStrandedIdleChildren: false, busySessionIds })
  }

  // Idempotent migration of legacy state.json / inflight.json / api-runs.json into SQLite.
  function importLegacyState({
    state: legacyState,
    inflight: legacyInflight,
    apiRuns: legacyApiRuns,
    includeSettledTasks = false,
    hasDeliveredReply,
  } = {}) {
    return transaction(() => {
      const imported = { works: 0, calls: 0, inbox: 0, waits: 0, ready: 0 }
      const skipped = { works: 0, calls: 0, inbox: 0, waits: 0, ready: 0 }
      const sessionToWorkId = new Map()
      const foregroundSessionsByBot = new Map()
      const terminalTaskSessions = new Set()
      const taskToWorkId = new Map()
      const legacyWorkToWorkId = new Map()

      const trackWork = (res) => {
        if (res.created) imported.works += 1
        else skipped.works += 1
        // Preserve earlier foreground / dedicated task session bindings so legacy handoffs
        // referencing a Bot's foreground session never hijack that session's owner mapping.
        if (res.work.sessionId && !sessionToWorkId.has(res.work.sessionId)) {
          sessionToWorkId.set(res.work.sessionId, res.work.workId)
        }
        return res.work
      }

      const bots = legacyState?.bots && typeof legacyState.bots === 'object' ? legacyState.bots : {}
      for (const [key, bot] of Object.entries(bots)) {
        if (!bot || typeof bot !== 'object') continue
        const botId = typeof bot.id === 'string' && bot.id !== '' ? bot.id : key
        const fgSession = bot.sessionId ?? botId
        const fgSet = new Set([botId, fgSession].filter(Boolean))
        for (const seg of Array.isArray(bot.segments) ? bot.segments : []) {
          if (typeof seg?.sessionId === 'string' && seg.sessionId !== '') fgSet.add(seg.sessionId)
        }
        foregroundSessionsByBot.set(botId, fgSet)
        for (const sid of Array.isArray(bot.retiredTaskSessions) ? bot.retiredTaskSessions : []) {
          if (typeof sid === 'string' && sid !== '') terminalTaskSessions.add(sid)
        }
        const fgRes = ensureForegroundWork({
          botId,
          workId: `fg:${botId}`,
          logicalAddress: `foreground:${botId}`,
          sessionId: fgSession,
          workspaceDir: bot.workDir,
          privacyScoped: bot.private === true || bot.privacy === true,
          meta: { migratedFrom: 'state.bots' },
        })
        trackWork(fgRes)
        for (const sid of fgSet) sessionToWorkId.set(sid, fgRes.work.workId)
      }
      for (const [sid, sw] of Object.entries(legacyState?.switching && typeof legacyState.switching === 'object' ? legacyState.switching : {})) {
        if (typeof sid === 'string' && sid !== '' && typeof sw?.botId === 'string' && sw.botId !== '' && !sessionToWorkId.has(sid)) {
          sessionToWorkId.set(sid, `fg:${sw.botId}`)
        }
      }
      for (const [key, bot] of Object.entries(bots)) {
        if (!bot || typeof bot !== 'object') continue
        const botId = typeof bot.id === 'string' && bot.id !== '' ? bot.id : key

        for (const task of Array.isArray(bot.tasks) ? bot.tasks : []) {
          if (!task || typeof task !== 'object' || typeof task.id !== 'string' || task.id === '') continue
          const active = ACTIVE_LEGACY_TASK_STATUSES.has(task.status)
          if (!active) {
            if (typeof task.sessionId === 'string' && task.sessionId !== '') terminalTaskSessions.add(task.sessionId)
            for (const seg of Array.isArray(task.segments) ? task.segments : []) {
              if (typeof seg?.sessionId === 'string' && seg.sessionId !== '') terminalTaskSessions.add(seg.sessionId)
            }
          }
          if (!active && !includeSettledTasks) continue
          const mappedStatus = task.status === 'running'
            ? 'queued'
            : (task.status === 'waiting_work' || task.status === 'waiting_approval')
              ? 'waiting'
              : task.status === 'completed'
                ? 'done'
                : task.status === 'failed'
                  ? 'failed'
                  : 'stopped'
          const tWorkId = `task:${task.id}`
          const tRes = createWork({
            workId: tWorkId,
            botId,
            kind: task.roomId ? 'room_work' : 'task',
            logicalAddress: `task:${task.id}`,
            status: mappedStatus,
            priority: 'background',
            parentWorkId: `fg:${botId}`,
            roomId: task.roomId,
            title: task.title,
            originKind: task.origin ?? 'task',
            imOrigin: task.imOrigin,
            privacyScoped: bot.private === true || bot.privacy === true,
            sessionId: task.sessionId,
            workspaceDir: task.workDir ?? bot.workDir,
            meta: { migratedFrom: 'bot.tasks', legacyTaskId: task.id, legacyStatus: task.status },
          })
          trackWork(tRes)
          for (const seg of Array.isArray(task.segments) ? task.segments : []) {
            if (typeof seg?.sessionId === 'string' && seg.sessionId !== '' && !sessionToWorkId.has(seg.sessionId)) {
              sessionToWorkId.set(seg.sessionId, tWorkId)
            }
          }
          taskToWorkId.set(task.id, tWorkId)
          if (tRes.created && mappedStatus === 'queued') imported.ready += 1
          if (task.status === 'waiting_approval' && !TERMINAL_WORK_STATUSES.has(tRes.work.status)) {
            const legacyApprWaitId = `wt_legacy_appr_task_${task.id}`
            if (stmt.getWait.get(legacyApprWaitId)) {
              skipped.waits += 1
            } else {
              const wRes = addWait({
                waitId: legacyApprWaitId,
                workId: tWorkId,
                kind: 'approval',
                targetId: `legacy_task_approval:${task.id}`,
                meta: { migratedFrom: 'bot.tasks' },
              })
              if (wRes.created) imported.waits += 1
              else skipped.waits += 1
            }
          }
        }
      }

      const legacyWorks = legacyState?.works && typeof legacyState.works === 'object' ? legacyState.works : {}
      const legacyWorkEntries = Object.entries(legacyWorks).filter(([, w]) => w && typeof w === 'object')
      const exchangeShellFields = new Set(['id', 'from', 'to', 'at', 'state', 'open', 'results', 'worked', 'rounds'])

      const hasLegacyInflightTurns = legacyInflight?.turns && typeof legacyInflight.turns === 'object'
        && Object.keys(legacyInflight.turns).length > 0

      const newlyCreatedLegacyHandoffs = new Set()
      for (const [id, lw] of legacyWorkEntries) {
        // Older message_bot delegations have the same shape until a reply is delivered.
        if (lw.from && lw.to && (lw.state ?? 'open') === 'open'
          && (lw.open ?? []).length === 0 && (lw.results ?? []).length === 0
          && (lw.worked ?? false) === false && (lw.rounds ?? 0) === 0
          && Object.keys(lw).every(key => exchangeShellFields.has(key))
          && (!Object.hasOwn(bots, lw.to) || hasDeliveredReply?.(lw.to, lw.from, id) === true)) continue
        const ownerBot = lw.to ?? lw.from
        if (!ownerBot) continue
        if (lw.toTaskId && taskToWorkId.has(lw.toTaskId)) {
          legacyWorkToWorkId.set(id, taskToWorkId.get(lw.toTaskId))
          continue
        }
        const workId = `handoff:${id}`
        const bot = bots[ownerBot]
        const hasPendingSubwork = lw.state === 'need_input'
          || (Array.isArray(lw.open) && lw.open.length > 0)
          || (Array.isArray(lw.results) && lw.results.length > 0)
        const isOrphanLegacyOpen = hasLegacyInflightTurns && lw.state === 'open' && !hasPendingSubwork && !lw.toSession
        const status = lw.state === 'paused'
          ? 'paused'
          : isOrphanLegacyOpen
            ? 'queued'
            : 'waiting'
        const resolvedSessionId = lw.toSession
          ?? (!isOrphanLegacyOpen && !lw.room ? (bot?.sessionId ?? (bot ? ownerBot : undefined)) : undefined)
        const res = createWork({
          workId,
          workRef: typeof lw.ref === 'string' ? lw.ref : undefined,
          botId: ownerBot,
          kind: lw.room ? 'room_work' : 'task',
          logicalAddress: lw.room ? `room:${lw.room}:${ownerBot}` : `task:${workId}`,
          status,
          priority: 'background',
          roomId: lw.room ?? lw.fromRoom,
          title: lw.goal,
          originKind: 'bot',
          imOrigin: lw.imOrigin,
          privacyScoped: bot?.private === true || bot?.privacy === true,
          sessionId: resolvedSessionId,
          // A v1 work that handed part of itself on (`open` child ids) was mid-delegation,
          // never bare exchange bookkeeping: the marker survives the migration so restart
          // recovery can tell it apart from a contentless leaf shell even though v1 never
          // stored the delegation text itself.
          meta: { migratedFrom: 'state.works', legacyWorkId: id, legacyState: lw.state ?? 'open', ...(Array.isArray(lw.results) && lw.results.length > 0 ? { legacyResults: lw.results } : {}), ...(Array.isArray(lw.open) && lw.open.length > 0 ? { legacyOpenChildren: lw.open.filter(child => typeof child === 'string' && child !== '') } : {}) },
        })
        trackWork(res)
        if (res.created) newlyCreatedLegacyHandoffs.add(workId)
        if (lw.state === 'paused' && res.created) {
          pauseWork(workId, { reason: lw.paused?.reason ?? 'legacy_paused', detail: lw.paused ?? null })
        }
        legacyWorkToWorkId.set(id, workId)
      }

      const orphanedLegacyHandoffs = new Set()
      const retireLegacyMigratedCall = (legacyId, childWorkId) => {
        const legacyCallId = `call:${legacyId}`
        const existingCall = stmt.getCall.get(legacyCallId)
        const existingCallMeta = existingCall ? fromJson(existingCall.meta_json) : null
        if (existingCall && existingCall.status === 'open' && existingCallMeta?.migratedFrom === 'state.works') {
          const healTs = now()
          db.prepare("UPDATE calls SET status = 'stopped', delivery_status = 'archived', updated_at = ?, settled_at = COALESCE(settled_at, ?) WHERE call_id = ? AND status = 'open'")
            .run(healTs, healTs, legacyCallId)
          db.prepare("UPDATE waits SET status = 'cancelled', resolution_json = json_object('reason', 'legacy_parent_terminal', 'targetId', target_id, 'targetWorkId', target_work_id), updated_at = ?, resolved_at = ? WHERE status = 'open' AND (wait_id = ? OR (kind = 'call' AND target_id = ?))")
            .run(healTs, healTs, `wt_legacy_call_${legacyId}`, legacyCallId)
          const callerRow = stmt.getWork.get(existingCall.parent_work_id)
          if (callerRow && callerRow.status === 'waiting') {
            unstarveWaitingWorkInternal(callerRow, { reason: 'legacy_parent_terminal', ts: healTs })
          }
        }
        const askWait = stmt.getWait.get(`wt_legacy_ask_${legacyId}`)
        const askMeta = askWait ? fromJson(askWait.meta_json) : null
        if (askWait && askWait.status === 'open' && askMeta?.migratedFrom === 'state.works') {
          const healTs = now()
          db.prepare("UPDATE waits SET status = 'cancelled', resolution_json = json_object('reason', 'legacy_parent_terminal', 'targetWorkId', target_work_id), updated_at = ?, resolved_at = ? WHERE wait_id = ? AND status = 'open'")
            .run(healTs, healTs, askWait.wait_id)
        }
        const childRow = stmt.getWork.get(childWorkId)
        const childMeta = childRow ? fromJson(childRow.meta_json) : null
        if (newlyCreatedLegacyHandoffs.has(childWorkId) || childMeta?.migratedFrom === 'state.works') {
          orphanedLegacyHandoffs.add(childWorkId)
        }
      }
      for (const [id, lw] of legacyWorkEntries) {
        const childWorkId = legacyWorkToWorkId.get(id)
        const calleeBotId = lw.to ?? lw.from
        if (!childWorkId || !lw.from || !calleeBotId) continue
        const resolvedParentWorkId = lw.parent ? legacyWorkToWorkId.get(lw.parent) : undefined
        if (!resolvedParentWorkId && typeof lw.fromPart === 'string' && lw.fromPart !== ''
          && terminalTaskSessions.has(lw.fromPart)) {
          skipped.calls += 1
          retireLegacyMigratedCall(id, childWorkId)
          continue
        }
        const parentWorkId = resolvedParentWorkId
          ?? (lw.fromPart && sessionToWorkId.get(lw.fromPart))
          ?? ensureForegroundWork({ botId: lw.from }).work.workId
        const parent = stmt.getWork.get(parentWorkId)
        const child = stmt.getWork.get(childWorkId)
        if (!parent || !child || parentWorkId === childWorkId) continue
        if (TERMINAL_WORK_STATUSES.has(parent.status) || TERMINAL_WORK_STATUSES.has(child.status)) {
          skipped.calls += 1
          if (TERMINAL_WORK_STATUSES.has(parent.status)) {
            retireLegacyMigratedCall(id, childWorkId)
          }
          continue
        }

        const callId = `call:${id}`
        const legacyCallWaitId = `wt_legacy_call_${id}`
        if (stmt.getCall.get(callId) || stmt.getWait.get(legacyCallWaitId)) {
          skipped.calls += 1
        } else {
          const check = detectWaitCycle(parentWorkId, childWorkId, { kinds: ['call'] })
          if (!check.hasCycle) {
            const visibleScope = lw.room && child.privacy_scoped !== 1 ? 'room' : 'direct'
            const callRes = createCall({
              callId,
              parentWorkId,
              childWorkId,
              callerBotId: lw.from,
              calleeBotId,
              returnAddress: parent.logical_address,
              visibleScope,
              roomId: lw.room ?? lw.fromRoom,
              waitId: legacyCallWaitId,
              meta: { migratedFrom: 'state.works' },
            })
            if (callRes.created) {
              imported.calls += 1
              imported.waits += 1
            } else {
              skipped.calls += 1
            }
          }
        }
        if (lw.state === 'need_input') {
          const legacyAskWaitId = `wt_legacy_ask_${id}`
          if (stmt.getWait.get(legacyAskWaitId)) {
            skipped.waits += 1
          } else {
            const askWait = addWait({
              waitId: legacyAskWaitId,
              workId: childWorkId,
              kind: 'ask',
              targetId: `legacy_ask:${id}`,
              targetWorkId: parentWorkId,
              meta: { question: lw.question ?? null, migratedFrom: 'state.works' },
            })
            if (askWait.created) imported.waits += 1
            else skipped.waits += 1
          }
        }
      }

      // Retire orphaned legacy handoffs (newly created or previously migrated from `state.works`)
      // whose parent was already terminal, walking descendants safely without stopping any child
      // that still has another live caller or was not migrated from `state.works` (#2974).
      const orphanQueue = [...orphanedLegacyHandoffs]
      const orphanTs = now()
      while (orphanQueue.length > 0) {
        const orphanWorkId = orphanQueue.shift()
        const orphan = stmt.getWork.get(orphanWorkId)
        if (!orphan || TERMINAL_WORK_STATUSES.has(orphan.status)) continue
        const orphanMeta = fromJson(orphan.meta_json)
        if (!newlyCreatedLegacyHandoffs.has(orphanWorkId) && orphanMeta?.migratedFrom !== 'state.works') continue
        const hasOpenIncoming = db.prepare("SELECT 1 FROM calls WHERE child_work_id = ? AND status = 'open' LIMIT 1").get(orphanWorkId)
        if (hasOpenIncoming !== undefined) continue
        const outgoingChildren = stmt.openCallsForParent.all(orphanWorkId).map(c => c.child_work_id)
        stopWork(orphanWorkId, { reason: 'legacy_parent_terminal', cascadeChildren: false, notifyParents: false })
        for (const nextChildId of outgoingChildren) {
          db.prepare("UPDATE calls SET status = 'stopped', delivery_status = 'archived', updated_at = ?, settled_at = COALESCE(settled_at, ?) WHERE parent_work_id = ? AND child_work_id = ? AND status = 'open'")
            .run(orphanTs, orphanTs, orphanWorkId, nextChildId)
          const nextChild = stmt.getWork.get(nextChildId)
          const nextChildMeta = nextChild ? fromJson(nextChild.meta_json) : null
          if (newlyCreatedLegacyHandoffs.has(nextChildId) || nextChildMeta?.migratedFrom === 'state.works') {
            orphanQueue.push(nextChildId)
          }
        }
      }

      const roomReports = legacyState?.roomReports && typeof legacyState.roomReports === 'object' ? legacyState.roomReports : {}
      for (const [id, report] of Object.entries(roomReports)) {
        if (!report || typeof report !== 'object' || !report.botId || !report.roomId) continue
        const parentWorkId = (report.fromTaskId && taskToWorkId.get(report.fromTaskId))
          ?? ensureForegroundWork({ botId: report.botId }).work.workId
        const rWorkId = `room-report:${id}`
        const rRes = createWork({
          workId: rWorkId,
          botId: report.botId,
          kind: 'room_work',
          logicalAddress: `room:${report.roomId}:${report.botId}`,
          status: report.paused ? 'paused' : 'waiting',
          priority: 'background',
          parentWorkId,
          roomId: report.roomId,
          originKind: 'group',
          imOrigin: report.imOrigin,
          meta: { migratedFrom: 'state.roomReports', ids: report.ids ?? null, fromSeq: report.fromSeq ?? null },
        })
        trackWork(rRes)
      }

      const roomBatches = legacyState?.roomBatches && typeof legacyState.roomBatches === 'object' ? legacyState.roomBatches : {}
      for (const [key, batch] of Object.entries(roomBatches)) {
        if (!batch || typeof batch !== 'object' || !Array.isArray(batch.pending) || batch.pending.length === 0) continue
        const callerBotId = batch.botId ?? batch.callerBotId ?? batch.from
        const roomId = batch.roomId
        if (!callerBotId || !roomId) continue
        const bWorkId = `room-batch:${key}`
        const bRes = createWork({
          workId: bWorkId,
          botId: callerBotId,
          kind: 'room_work',
          logicalAddress: `room:${roomId}:${callerBotId}`,
          status: 'waiting',
          priority: 'background',
          roomId,
          originKind: 'group',
          meta: { migratedFrom: 'state.roomBatches', done: batch.done ?? [] },
        })
        trackWork(bRes)
        if (TERMINAL_WORK_STATUSES.has(bRes.work.status)) {
          skipped.calls += batch.pending.filter(memberBotId => typeof memberBotId === 'string' && memberBotId !== '').length
          continue
        }
        for (const memberBotId of batch.pending) {
          if (typeof memberBotId !== 'string' || memberBotId === '') continue
          const mWorkId = `room-batch:${key}:member:${memberBotId}`
          const mRes = createWork({
            workId: mWorkId,
            botId: memberBotId,
            kind: 'room_work',
            logicalAddress: `room:${roomId}:${memberBotId}`,
            status: 'queued',
            priority: 'background',
            parentWorkId: bWorkId,
            roomId,
            originKind: 'group',
            meta: { migratedFrom: 'state.roomBatches' },
          })
          trackWork(mRes)
          if (mRes.created) imported.ready += 1
          const cId = `call_batch:${key}:${memberBotId}`
          const batchWaitId = `wt_batch_${key}_${memberBotId}`
          if (stmt.getCall.get(cId) || stmt.getWait.get(batchWaitId) || TERMINAL_WORK_STATUSES.has(bRes.work.status) || TERMINAL_WORK_STATUSES.has(mRes.work.status)) {
            skipped.calls += 1
          } else {
            const cRes = createCall({
              callId: cId,
              parentWorkId: bWorkId,
              childWorkId: mWorkId,
              callerBotId,
              calleeBotId: memberBotId,
              visibleScope: bots[memberBotId]?.privacy === true ? 'private' : 'room',
              roomId,
              waitId: batchWaitId,
              meta: { migratedFrom: 'state.roomBatches' },
            })
            if (cRes.created) {
              imported.calls += 1
              imported.waits += 1
            } else {
              skipped.calls += 1
            }
          }
        }
      }

      const questions = legacyState?.questions && typeof legacyState.questions === 'object' ? legacyState.questions : {}
      for (const [sid, q] of Object.entries(questions)) {
        const wId = sessionToWorkId.get(sid) ?? stmt.getWorkBySession.get(sid)?.work_id
        if (!wId) continue
        const targetWork = stmt.getWork.get(wId)
        if (!targetWork || TERMINAL_WORK_STATUSES.has(targetWork.status)) {
          skipped.waits += 1
          continue
        }
        const questionId = typeof q?.id === 'string' && q.id !== '' ? q.id : undefined
        if (questionId !== undefined) {
          // Modern ask_user cards carry a UUID `id` and already manage `question:${id}` waits in
          // coord-db; skip if this card already has any wait (open or closed) and otherwise key by
          // `questionId` so a later question on the same session never collides on `wt_legacy_q_${sid}`.
          const existingCardWaits = findUserQuestionWaitsByCard({
            cardKind: 'question',
            cardId: questionId,
            includeClosed: true,
            exactCardOnly: true,
          })
          const legacyQuestionWaitId = `wt_legacy_q_${questionId}`
          if (existingCardWaits.length > 0 || stmt.getWait.get(legacyQuestionWaitId)) {
            skipped.waits += 1
            continue
          }
          const wRes = addWait({
            waitId: legacyQuestionWaitId,
            workId: wId,
            kind: 'user_question',
            targetId: `question:${questionId}`,
            meta: { migratedFrom: 'state.questions', questionId, question: q ?? null },
          })
          if (wRes.created) imported.waits += 1
          else skipped.waits += 1
          continue
        }
        const legacyQuestionWaitId = `wt_legacy_q_${sid}`
        if (stmt.getWait.get(legacyQuestionWaitId)) {
          skipped.waits += 1
          continue
        }
        const wRes = addWait({
          waitId: legacyQuestionWaitId,
          workId: wId,
          kind: 'user_question',
          targetId: `question:${sid}`,
          meta: { migratedFrom: 'state.questions', question: q ?? null },
        })
        if (wRes.created) imported.waits += 1
        else skipped.waits += 1
      }

      const secretReqs = legacyState?.secretRequests && typeof legacyState.secretRequests === 'object' ? legacyState.secretRequests : {}
      const existingSecretWaitByTargetStmt = db.prepare("SELECT 1 FROM waits WHERE kind = 'secret' AND target_id = ? LIMIT 1")
      const existingSecretWaitByWorkTargetStmt = db.prepare("SELECT 1 FROM waits WHERE work_id = ? AND kind = 'secret' AND target_id = ? LIMIT 1")
      for (const [botId, list] of Object.entries(secretReqs)) {
        for (const req of Array.isArray(list) ? list : []) {
          if (!req || req.status !== 'pending' || req.roomId !== undefined) continue
          const target = secretWaitTargetOf(req)
          if (target === undefined) continue
          const { key: reqId, targetId: secretTargetId, hasExplicitId: hasExplicitReqId } = target
          const wId = (req.sessionId && (sessionToWorkId.get(req.sessionId) ?? stmt.getWorkBySession.get(req.sessionId)?.work_id))
            ?? ensureForegroundWork({ botId }).work.workId
          const targetWork = stmt.getWork.get(wId)
          if (!targetWork || TERMINAL_WORK_STATUSES.has(targetWork.status)) {
            skipped.waits += 1
            continue
          }
          const legacySecretWaitId = `wt_legacy_sec_${botId}_${reqId}`
          const alreadyTracked = hasExplicitReqId
            ? existingSecretWaitByTargetStmt.get(secretTargetId)
            : existingSecretWaitByWorkTargetStmt.get(wId, secretTargetId)
          if (stmt.getWait.get(legacySecretWaitId) || alreadyTracked) {
            skipped.waits += 1
            continue
          }
          const wRes = addWait({
            waitId: legacySecretWaitId,
            workId: wId,
            kind: 'secret',
            targetId: secretTargetId,
            meta: { migratedFrom: 'state.secretRequests', name: req.name ?? null },
          })
          if (wRes.created) imported.waits += 1
          else skipped.waits += 1
        }
      }

      const resolveWorkForSession = (sessionId, fallbackBotId) => {
        // Never leak a settled/retired background task session back into foreground chat.
        if (terminalTaskSessions.has(sessionId)) return undefined
        if (sessionToWorkId.has(sessionId)) return sessionToWorkId.get(sessionId)
        const bySession = stmt.getWorkBySession.get(sessionId)
        if (bySession) {
          return TERMINAL_WORK_STATUSES.has(bySession.status) ? undefined : bySession.work_id
        }
        if (fallbackBotId) {
          const fgSessions = foregroundSessionsByBot.get(fallbackBotId)
          if (fgSessions === undefined ? sessionId === fallbackBotId : fgSessions.has(sessionId)) {
            return ensureForegroundWork({ botId: fallbackBotId, sessionId }).work.workId
          }
        }
        return undefined
      }

      const inflightTurns = legacyInflight?.turns && typeof legacyInflight.turns === 'object' ? legacyInflight.turns : {}
      for (const [sessionId, record] of Object.entries(inflightTurns)) {
        if (!record || typeof record !== 'object') continue
        const wId = resolveWorkForSession(sessionId, record.botId)
        if (!wId) continue
        const targetWork = stmt.getWork.get(wId)
        if (!targetWork || TERMINAL_WORK_STATUSES.has(targetWork.status)) continue
        if (targetWork.kind === 'foreground' && record.trigger === undefined && Number.isInteger(record.turn)) {
          noteForegroundTurn(targetWork.bot_id, sessionId, record.turn)
        }
        // Record interrupted turn metadata for DSH D2 reconciliation instead of synthesizing
        // a fake inbox request or an unanswerable orphan approval wait (memory pending approvals
        // do not survive restart, so leaving an open required approval wait would deadlock the work).
        const turnKey = record.trigger?.exchangeId ?? `legacy:turn:${sessionId}:${record.turn ?? record.since ?? 0}`
        if (targetWork.active_delivery_key === turnKey) {
          skipped.works += 1
          continue
        }
        const ts = now()
        stmt.deleteReady.run(wId)
        db.prepare(`
          UPDATE works
          SET status = 'running',
              active_delivery_key = ?,
              active_turn = COALESCE(?, active_turn),
              updated_at = ?
          WHERE work_id = ?
        `).run(turnKey, toSql(Number.isInteger(record.turn) ? record.turn : null), ts, wId)
      }

      const cancelledLegacyIds = new Set()
      const closedLegacyWorks = legacyState?.closedWorks && typeof legacyState.closedWorks === 'object' ? legacyState.closedWorks : {}
      for (const [id, cw] of Object.entries(closedLegacyWorks)) {
        if (cw?.status === 'cancelled') cancelledLegacyIds.add(id)
      }

      const inflightQueued = legacyInflight?.queued && typeof legacyInflight.queued === 'object' ? legacyInflight.queued : {}
      for (const [sessionId, list] of Object.entries(inflightQueued)) {
        for (let idx = 0; idx < (Array.isArray(list) ? list.length : 0); idx += 1) {
          const item = list[idx]
          const args = item?.args
          if (!args || typeof args !== 'object') continue
          if ((typeof args.exchangeId === 'string' && cancelledLegacyIds.has(args.exchangeId))
            || (typeof args.work === 'string' && cancelledLegacyIds.has(args.work))) {
            skipped.inbox += 1
            continue
          }
          const wId = resolveWorkForSession(sessionId, args.toId)
          if (!wId) continue
          const isSilent = args.wake === false || args.role === 'note'
          const msgKind = isSilent
            ? 'note'
            : args.role === 'reply' || args.role === 'task-report' || args.role === 'report'
              ? 'result'
              : args.role === 'ask_back'
                ? 'ask'
                : args.role === 'answer'
                  ? 'answer'
                  : 'request'
          const dedup = `legacy:queued:${args.exchangeId ?? `${sessionId}:${idx}`}`
          const fullText = typeof args.text === 'string' ? args.text : undefined
          const res = receiveMessage({
            workId: wId,
            kind: msgKind,
            dedupKey: dedup,
            senderAddress: args.fromId ? `foreground:${args.fromId}` : 'system:migration',
            senderBotId: args.fromId,
            bodyPreview: fullText !== undefined ? fullText.slice(0, 400) : undefined,
            payload: {
              migratedFrom: 'inflight.queued',
              role: args.role ?? null,
              exchangeId: args.exchangeId ?? null,
              ...(fullText !== undefined ? { text: fullText, renderedText: fullText } : {}),
              ...(Array.isArray(args.images) && args.images.length > 0 ? { images: args.images } : {}),
              ...(Array.isArray(args.files) && args.files.length > 0 ? { files: args.files } : {}),
              ...(Array.isArray(args.attachments) && args.attachments.length > 0 ? { attachments: args.attachments } : {}),
              ...(args.work ? { work: args.work } : {}),
              ...(args.replyTo ? { replyTo: args.replyTo } : {}),
              ...(args.workRef ? { workRef: args.workRef } : {}),
              ...(args.roomId ? { roomId: args.roomId } : {}),
              ...(args.fromId ? { fromId: args.fromId } : {}),
              ...(args.toId ? { toId: args.toId } : {}),
            },
            dshIdempotencyKey: args.idempotencyKey ?? args.exchangeId,
            wake: isSilent ? false : true,
          })
          if (res.deduplicated) skipped.inbox += 1
          else imported.inbox += 1
          if (res.readyEnqueued) imported.ready += 1
        }
      }

      const inflightSilent = legacyInflight?.silent && typeof legacyInflight.silent === 'object' ? legacyInflight.silent : {}
      for (const [sessionId, list] of Object.entries(inflightSilent)) {
        for (let idx = 0; idx < (Array.isArray(list) ? list.length : 0); idx += 1) {
          const entry = list[idx]
          const msg = entry?.message
          if (!msg || typeof msg !== 'object') continue
          const wId = resolveWorkForSession(sessionId, msg.source?.toId)
          if (!wId) continue
          const dedup = `legacy:silent:${msg.source?.exchangeId ?? msg.id ?? `${sessionId}:${idx}`}`
          const silentText = typeof msg.text === 'string'
            ? msg.text
            : Array.isArray(msg.content)
              ? msg.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
              : undefined
          const res = receiveMessage({
            workId: wId,
            kind: 'note',
            dedupKey: dedup,
            senderAddress: msg.source?.fromId ? `foreground:${msg.source.fromId}` : 'system:migration',
            senderBotId: msg.source?.fromId,
            bodyPreview: silentText !== undefined ? silentText.slice(0, 400) : undefined,
            payload: {
              migratedFrom: 'inflight.silent',
              ledger: entry.ledger ?? null,
              ...(silentText !== undefined ? { text: silentText, renderedText: silentText } : {}),
              ...(Array.isArray(msg.content) ? { content: msg.content } : {}),
            },
          })
          if (res.deduplicated) skipped.inbox += 1
          else imported.inbox += 1
        }
      }

      const idemByRun = new Map()
      if (Array.isArray(legacyApiRuns?.idempotency)) {
        for (const pair of legacyApiRuns.idempotency) {
          if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[1] && typeof pair[1].runId === 'string') {
            idemByRun.set(pair[1].runId, { key: pair[0], fingerprint: pair[1].fingerprint })
          }
        }
      }
      const runsList = Array.isArray(legacyApiRuns?.runs) ? legacyApiRuns.runs : []
      for (const run of runsList) {
        if (!run || typeof run !== 'object' || typeof run.runId !== 'string' || run.runId === '') continue
        const isGroupTarget = run.target?.kind === 'group' || run.target?.kind === 'room'
        const botId = run.target?.kind === 'bot' ? run.target.id : (run.botId ?? 'api')
        const status = run.status === 'completed'
          ? 'done'
          : run.status === 'failed'
            ? 'failed'
            : 'stopped'
        const idem = idemByRun.get(run.runId)
        const res = createWork({
          workId: `api:${run.runId}`,
          botId,
          kind: isGroupTarget ? 'room_work' : 'task',
          logicalAddress: `api:${run.runId}`,
          status,
          originKind: 'api',
          roomId: isGroupTarget ? run.target.id : undefined,
          apiRunId: run.runId,
          ...(idem?.key ? { apiIdempotencyKey: idem.key } : {}),
          apiMeta: {
            tokenId: run.tokenId ?? null,
            tokenName: run.tokenName ?? null,
            target: run.target ?? null,
            mode: run.mode ?? 'chat',
            runStatus: run.status ?? status,
            usage: run.usage ?? null,
            ...(run.output !== undefined ? { output: run.output } : {}),
            ...(run.error !== undefined ? { error: run.error } : {}),
            ...(run.taskId !== undefined ? { taskId: run.taskId } : {}),
            ...(run.partId !== undefined ? { partId: run.partId } : {}),
            ...(idem?.fingerprint !== undefined ? { idempotencyFingerprint: idem.fingerprint } : {}),
          },
          sessionId: run.sessionId,
          meta: { migratedFrom: 'api-runs.json' },
        })
        trackWork(res)
      }

      return { imported, skipped }
    })
  }

  function getWork(workId) {
    ensureOpen()
    return mapWork(stmt.getWork.get(workId))
  }
  function getWorkByRef(workRef) {
    ensureOpen()
    return mapWork(stmt.getWorkByRef.get(workRef))
  }
  function getWorkByApiRunId(apiRunId) {
    ensureOpen()
    return mapWork(stmt.getWorkByApiRun.get(apiRunId))
  }
  function getWorkByApiIdempotencyKey(key) {
    ensureOpen()
    return mapWork(stmt.getWorkByApiIdem.get(key))
  }
  function getForegroundWork(botId) {
    ensureOpen()
    return mapWork(stmt.getForegroundWork.get(botId))
  }
  function noteForegroundTurn(botId, sessionId, turn, { ended = false } = {}) {
    return transaction(() => {
      const row = stmt.getForegroundWork.get(botId)
      if (!row) return
      const meta = fromJson(row.meta_json) ?? {}
      const current = meta.directTurn
      if (ended) {
        if (!current || current.sessionId !== sessionId || current.turn > turn) return
        delete meta.directTurn
      } else {
        if (current?.sessionId === sessionId && current.turn >= turn) return
        meta.directTurn = { sessionId, turn }
      }
      db.prepare('UPDATE works SET meta_json = ? WHERE work_id = ?').run(toJson(meta), row.work_id)
    })
  }
  function getWorkBySessionId(sessionId) {
    ensureOpen()
    return mapWork(stmt.getWorkBySession.get(sessionId))
  }
  function listWorksBySessionId(sessionId, { activeOnly = false, limit = 200 } = {}) {
    ensureOpen()
    const bounded = limit === null
      ? -1
      : (typeof limit === 'number' && Number.isFinite(limit) ? Math.max(1, Math.trunc(limit)) : 10_000)
    const rows = activeOnly
      ? stmt.listActiveWorksBySession.all(sessionId, bounded)
      : stmt.listWorksBySession.all(sessionId, bounded)
    return rows.map(mapWork)
  }
  function listWorksWithUnreadNotesBySessionId(sessionId, { limit = 200 } = {}) {
    ensureOpen()
    const bounded = limit === null
      ? -1
      : (typeof limit === 'number' && Number.isFinite(limit) ? Math.max(1, Math.trunc(limit)) : 200)
    return stmt.listWorksWithUnreadNotesBySession.all(sessionId, bounded).map(mapWork)
  }
  function getWorkByLogicalAddress(logicalAddress) {
    ensureOpen()
    return mapWork(stmt.getWorkByAddress.get(logicalAddress))
  }
  function listInterruptedWorks() {
    ensureOpen()
    return stmt.listInterruptedWorks.all().map(mapWork)
  }
  function addExternalGroupInvite(roomId, postSeq, posterId, botId) {
    ensureWritable()
    prepareCached(`
      INSERT INTO external_group_invites
        (room_id, post_seq, poster_id, bot_id, status, started_at)
      VALUES (?, ?, ?, ?, 'running', ?)
      ON CONFLICT (room_id, post_seq, bot_id) DO UPDATE SET
        status = 'running', started_at = excluded.started_at, finished_at = NULL, result_seq = NULL
      WHERE external_group_invites.status = 'stopped'
    `).run(roomId, postSeq, posterId, botId, now())
  }

  function settleExternalGroupInvite(roomId, postSeq, botId, status, resultSeq) {
    ensureWritable()
    prepareCached(`
      UPDATE external_group_invites
      SET status = ?, finished_at = ?, result_seq = ?
      WHERE room_id = ? AND post_seq = ? AND bot_id = ? AND status = 'running'
    `).run(status, now(), resultSeq ?? null, roomId, postSeq, botId)
  }

  function listExternalGroupInvites(roomId, { active, limit }) {
    ensureOpen()
    if (readonly && !prepareCached(HAS_EXTERNAL_GROUP_INVITES_SQL).get()) return []
    const rows = prepareCached(`
      SELECT post_seq AS postSeq, poster_id AS posterId, bot_id AS botId,
        status, started_at AS startedAt, finished_at AS finishedAt, result_seq AS resultSeq
      FROM external_group_invites
      WHERE room_id = ? AND status ${active ? '=' : '<>'} 'running'
      ORDER BY ${active ? 'started_at ASC' : 'finished_at DESC'}, post_seq, bot_id
      LIMIT ?
    `).all(roomId, limit)
    return rows.map(row => ({
      ...row,
      workId: `room-invite:${roomId}:${row.postSeq}:${row.botId}`,
      resultRef: row.resultSeq === null ? undefined : `G${row.resultSeq}`,
    }))
  }

  function deleteExternalGroupInvites(roomId) {
    ensureWritable()
    prepareCached('DELETE FROM external_group_invites WHERE room_id = ?').run(roomId)
  }

  function stopRunningExternalGroupInvites(roomId) {
    ensureWritable()
    const scope = roomId === undefined ? '' : ' AND room_id = ?'
    prepareCached(`
      UPDATE external_group_invites SET status = 'stopped', finished_at = ?
      WHERE status = 'running'${scope}
    `).run(now(), ...(roomId === undefined ? [] : [roomId]))
  }

  function listWorks({ botId, kind, status, statuses, roomId, rootWorkId, activeOnly = false, limit = 200 } = {}) {
    ensureOpen()
    const where = []
    const args = []
    if (botId !== undefined) { where.push('bot_id = ?'); args.push(botId) }
    if (kind !== undefined) { where.push('kind = ?'); args.push(kind) }
    if (status !== undefined) { where.push('status = ?'); args.push(status) }
    if (Array.isArray(statuses) && statuses.length > 0) {
      where.push(`status IN (${statuses.map(() => '?').join(', ')})`)
      args.push(...statuses)
    }
    if (activeOnly) where.push("status NOT IN ('done', 'failed', 'stopped')")
    if (roomId !== undefined) { where.push('room_id = ?'); args.push(roomId) }
    if (rootWorkId !== undefined) { where.push('root_work_id = ?'); args.push(rootWorkId) }
    // `limit: null` asks for every matching row: callers classifying chains or repairing
    // invariants must never silently truncate their view (a truncated window once dropped
    // real delegation children beyond row 1000).
    const bounded = typeof limit === 'number' && Number.isFinite(limit)
    const sql = `SELECT * FROM works${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC, work_id ASC${bounded ? ' LIMIT ?' : ''}`
    if (bounded) args.push(limit)
    return prepareCached(sql).all(...args).map(mapWork)
  }
  function getCall(callId) {
    ensureOpen()
    return mapCall(stmt.getCall.get(callId))
  }
  function listCalls({ parentWorkId, childWorkId, status, deliveryStatus, limit = 200 } = {}) {
    ensureOpen()
    const where = []
    const args = []
    if (parentWorkId !== undefined) { where.push('parent_work_id = ?'); args.push(parentWorkId) }
    if (childWorkId !== undefined) { where.push('child_work_id = ?'); args.push(childWorkId) }
    if (status !== undefined) { where.push('status = ?'); args.push(status) }
    if (deliveryStatus !== undefined) { where.push('delivery_status = ?'); args.push(deliveryStatus) }
    const bounded = typeof limit === 'number' && Number.isFinite(limit)
    const sql = `SELECT * FROM calls${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at ASC${bounded ? ' LIMIT ?' : ''}`
    if (bounded) args.push(limit)
    return prepareCached(sql).all(...args).map(mapCall)
  }
  function listInbox(workId, { afterSeq = 0, unreadOnly = false, includeNotes = true, kind, noteGeneration, targetSessionId, forSessionId, limit = 200 } = {}) {
    ensureOpen()
    const where = ['work_id = ?', 'seq > ?']
    const args = [workId, Math.max(0, Math.trunc(afterSeq))]
    if (unreadOnly) where.push('read_at IS NULL')
    if (kind !== undefined) {
      where.push('kind = ?')
      args.push(kind)
    }
    if (!includeNotes) where.push("kind <> 'note'")
    if (targetSessionId !== undefined) {
      where.push(`(${IS_SCOPED_NOTE_SQL} AND json_extract(payload_json, '$.targetSessionId') = ?)`)
      args.push(targetSessionId)
    } else if (forSessionId !== undefined) {
      where.push(`(${IS_UNSCOPED_ROW_SQL} OR json_extract(payload_json, '$.targetSessionId') = ?)`)
      args.push(forSessionId)
    }
    if (noteGeneration !== undefined) {
      where.push(`(kind <> 'note' OR ${IS_SCOPED_NOTE_SQL} OR json_extract(payload_json, '$.foregroundGeneration') = ?)`)
      args.push(noteGeneration)
    }
    const bounded = typeof limit === 'number' && Number.isFinite(limit)
    const sql = `SELECT * FROM inbox WHERE ${where.join(' AND ')} ORDER BY seq ASC${bounded ? ' LIMIT ?' : ''}`
    if (bounded) args.push(limit)
    return prepareCached(sql).all(...args).map(mapInbox)
  }
  function findNoteByKey({ workId, botId, sessionId, dedupKey, idempotencyKey, includeArchived = false } = {}) {
    ensureOpen()
    const keys = []
    if (typeof dedupKey === 'string' && dedupKey !== '') keys.push(['inbox.dedup_key = ?', dedupKey])
    if (typeof idempotencyKey === 'string' && idempotencyKey !== '') keys.push(['inbox.dsh_idempotency_key = ?', idempotencyKey])
    if (keys.length === 0) return undefined
    const keySql = `(${keys.map(([clause]) => clause).join(' OR ')})`
    const keyArgs = keys.map(([, val]) => val)
    const archivedSql = !includeArchived && hasInboxArchived ? ' AND inbox.archived = 0' : ''
    if (typeof workId === 'string' && workId !== '') {
      const row = prepareCached(
        `SELECT * FROM inbox WHERE inbox.work_id = ? AND inbox.kind = 'note'${archivedSql} AND ${keySql} ORDER BY CASE WHEN inbox.read_at IS NOT NULL THEN 0 ELSE 1 END, inbox.seq ASC LIMIT 1`,
      ).get(workId, ...keyArgs)
      if (row) return mapInbox(row)
    }
    if (typeof sessionId === 'string' && sessionId !== '') {
      const hasBot = typeof botId === 'string' && botId !== ''
      const botSql = hasBot ? ' AND works.bot_id = ?' : ''
      const args = hasBot ? [sessionId, botId, ...keyArgs] : [sessionId, ...keyArgs]
      const row = prepareCached(`
        SELECT inbox.* FROM inbox
        JOIN works ON works.work_id = inbox.work_id
        WHERE works.session_id = ?${botSql}
          AND works.kind <> 'foreground'
          AND inbox.kind = 'note'${archivedSql}
          AND ${keySql}
        ORDER BY CASE WHEN inbox.read_at IS NOT NULL THEN 0 ELSE 1 END, inbox.created_at ASC, inbox.seq ASC
        LIMIT 1
      `).get(...args)
      if (row) return mapInbox(row)
    }
    return undefined
  }
  function findUnreadNotesByKey({ workId, sessionId, idempotencyKey, exchangeId } = {}) {
    ensureOpen()
    const keyClauses = []
    const keyArgs = []
    const hasIdem = typeof idempotencyKey === 'string' && idempotencyKey !== ''
    const hasEx = typeof exchangeId === 'string' && exchangeId !== ''
    if (hasIdem) {
      keyClauses.push('inbox.dsh_idempotency_key = ?')
      keyArgs.push(idempotencyKey)
      keyClauses.push('(inbox.dsh_idempotency_key IS NULL AND inbox.dedup_key = ?)')
      keyArgs.push(idempotencyKey)
    } else if (hasEx) {
      keyClauses.push("json_extract(inbox.payload_json, '$.exchangeId') = ?")
      keyArgs.push(exchangeId)
    }
    if (keyClauses.length === 0) return []
    const keySql = `(${keyClauses.join(' OR ')})`
    const archivedSql = hasInboxArchived ? ' AND inbox.archived = 0' : ''
    const results = []
    const seen = new Set()
    const pushRow = (row) => {
      const mapped = mapInbox(row)
      const rowKey = `${mapped.workId}:${mapped.seq}`
      if (seen.has(rowKey)) return
      seen.add(rowKey)
      results.push(mapped)
    }
    if (typeof workId === 'string' && workId !== '') {
      const rows = prepareCached(`
        SELECT inbox.* FROM inbox
        WHERE inbox.work_id = ?
          AND inbox.kind = 'note'
          AND inbox.read_at IS NULL${archivedSql}
          AND ${keySql}
        ORDER BY inbox.seq ASC
      `).all(workId, ...keyArgs)
      for (const row of rows) pushRow(row)
    }
    if (typeof sessionId === 'string' && sessionId !== '') {
      const nonFgRows = prepareCached(`
        SELECT inbox.* FROM inbox
        JOIN works ON works.work_id = inbox.work_id
        WHERE works.session_id = ?
          AND works.kind <> 'foreground'
          AND inbox.kind = 'note'
          AND inbox.read_at IS NULL${archivedSql}
          AND ${keySql}
        ORDER BY inbox.created_at ASC, inbox.seq ASC
      `).all(sessionId, ...keyArgs)
      for (const row of nonFgRows) pushRow(row)
      const scopedFgRows = prepareCached(`
        SELECT inbox.* FROM inbox
        JOIN works ON works.work_id = inbox.work_id
        WHERE works.kind = 'foreground'
          AND inbox.kind = 'note'
          AND inbox.read_at IS NULL${archivedSql}
          AND json_type(inbox.payload_json, '$.targetSessionId') IS 'text'
          AND json_extract(inbox.payload_json, '$.targetSessionId') = ?
          AND ${keySql}
        ORDER BY inbox.seq ASC
      `).all(sessionId, ...keyArgs)
      for (const row of scopedFgRows) pushRow(row)
    }
    return results
  }
  function listWaits({ workId, kind, status, targetId, targetWorkId, limit = 200 } = {}) {
    ensureOpen()
    const where = []
    const args = []
    if (workId !== undefined) { where.push('work_id = ?'); args.push(workId) }
    if (kind !== undefined) { where.push('kind = ?'); args.push(kind) }
    if (status !== undefined) { where.push('status = ?'); args.push(status) }
    if (targetId !== undefined) { where.push('target_id = ?'); args.push(targetId) }
    if (targetWorkId !== undefined) { where.push('target_work_id = ?'); args.push(targetWorkId) }
    const bounded = typeof limit === 'number' && Number.isFinite(limit)
    const sql = `SELECT * FROM waits${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at ASC${bounded ? ' LIMIT ?' : ''}`
    if (bounded) args.push(limit)
    return prepareCached(sql).all(...args).map(mapWait)
  }

  // Finds card waits by identity in SQLite itself. Closed waits can be arbitrarily far back in
  // history, so callers recovering a late card answer must never scan a capped ascending page.
  function findUserQuestionWaitsByCard({ cardKind, cardId, callId, includeClosed = false, exactCardOnly = false } = {}) {
    ensureOpen()
    nonEmptyString(cardKind, 'cardKind')
    const statusSql = includeClosed ? '' : "AND status = 'open'"
    const cardIdsOf = meta => [meta?.cardId, meta?.questionId, meta?.viewId, meta?.requestId, meta?.question?.id, meta?.view?.id]
      .filter(value => typeof value === 'string' && value !== '')
      .map(String)
    const orderSql = 'ORDER BY created_at DESC, rowid DESC'
    if (typeof cardId === 'string' && cardId !== '') {
      const exactRows = db.prepare(`
        SELECT * FROM waits
        WHERE kind = 'user_question'
          AND (
            target_id IN (?, ?)
            OR json_extract(meta_json, '$.cardId') = ?
            OR json_extract(meta_json, '$.questionId') = ?
            OR json_extract(meta_json, '$.viewId') = ?
            OR json_extract(meta_json, '$.requestId') = ?
            OR json_extract(meta_json, '$.question.id') = ?
            OR json_extract(meta_json, '$.view.id') = ?
          )
          ${statusSql}
        ${orderSql}
      `).all(
        cardId,
        `${cardKind}:${cardId}`,
        cardId,
        cardId,
        cardId,
        cardId,
        cardId,
        cardId,
      )
      const exact = exactRows
        .map(mapWait)
        .filter(wait => cardIdsOf(wait.meta).includes(cardId) || wait.targetId === cardId || wait.targetId === `${cardKind}:${cardId}`)
      if (exact.length > 0) return exact
    }
    if (exactCardOnly || typeof callId !== 'string' || callId === '') return []
    const legacyRows = db.prepare(`
      SELECT * FROM waits
      WHERE kind = 'user_question'
        AND (target_id IN (?, ?) OR json_extract(meta_json, '$.callId') = ?)
        ${statusSql}
      ${orderSql}
    `).all(callId, `${cardKind}:${callId}`, callId)
    return legacyRows
      .map(mapWait)
      .filter(wait => cardIdsOf(wait.meta).length === 0)
  }
  function replaceInboxDeliveryKey(workId, seq, previousKey, idempotencyKey) {
    return transaction(() => db.prepare(`
      UPDATE inbox SET dsh_idempotency_key = ?
      WHERE work_id = ? AND seq = ? AND dsh_idempotency_key IS ?
    `).run(idempotencyKey, workId, seq, previousKey ?? null).changes === 1)
  }
  function getSnapshot({ botId, roomId } = {}) {
    ensureOpen()
    const works = listWorks({ botId, roomId, limit: 1000 })
    const workIds = new Set(works.map(w => w.workId))
    const allCalls = listCalls({ limit: 1000 })
    const calls = botId !== undefined || roomId !== undefined
      ? allCalls.filter(c => workIds.has(c.parentWorkId) || workIds.has(c.childWorkId))
      : allCalls
    const allWaits = listWaits({ status: 'open', limit: 1000 })
    const waits = botId !== undefined || roomId !== undefined
      ? allWaits.filter(w => workIds.has(w.workId))
      : allWaits
    const ready = peekReady({ botId, limit: 1000 })
    return { works, calls, waits, ready }
  }
  function schemaVersion() {
    ensureOpen()
    return db.prepare('PRAGMA user_version').get()?.user_version ?? 0
  }
  function close() {
    if (closed) return
    closed = true
    preparedCache.clear()
    db.close()
    workSettledListeners.clear()
  }

  return {
    get readonly() { return readonly },
    get path() { return dbPath },
    isClosed: () => closed,
    assertWritable: ensureWritable,
    schemaVersion,
    transaction,
    close,
    onWorkSettled(listener) {
      if (typeof listener !== 'function') return () => {}
      workSettledListeners.add(listener)
      return () => workSettledListeners.delete(listener)
    },
    ensureForegroundWork,
    createWork,
    rebindSession,
    updateApiMeta,
    clearApiIdempotencyKey,
    updateWorkMeta,
    receiveMessage,
    addWait,
    createCall,
    askBack,
    resolveWait,
    detectWaitCycle,
    peekReady,
    claimReady,
    claimDirectContinuation,
    beginDeliveryAttempt,
    rotateDeliveryKey,
    markDelivered,
    ackInbox,
    ackInboxSeq,
    dropUnreadInboxSeq,
    recordActiveTurn,
    recordDirectDeliveryAttempt,
    parkWaiting,
    reconcileDeliveryStatus,
    yieldWork,
    settleWork,
    stopWork,
    pauseWork,
    resumeWork,
    recordProgressCheck,
    setCallDeliveryStatus,
    requeueInterruptedWork,
    requeueStrandedRunningWork,
    unstarveWaitingWork,
    sweepStarvedWaitingWorks,
    reconcileRuntimeInvariants,
    importLegacyState,
    getWork,
    getWorkByRef,
    getWorkByApiRunId,
    getWorkByApiIdempotencyKey,
    getForegroundWork,
    noteForegroundTurn,
    getWorkBySessionId,
    listWorksBySessionId,
    listWorksWithUnreadNotesBySessionId,
    getWorkByLogicalAddress,
    listInterruptedWorks,
    listWorks,
    addExternalGroupInvite,
    settleExternalGroupInvite,
    listExternalGroupInvites,
    deleteExternalGroupInvites,
    stopRunningExternalGroupInvites,
    getCall,
    listCalls,
    listInbox,
    findNoteByKey,
    findUnreadNotesByKey,
    replaceInboxDeliveryKey,
    listWaits,
    findUserQuestionWaitsByCard,
    getSnapshot,
  }
}

// Host plugin lifecycle adapter: mounts `rt.coordDb`, respects `state.lock` read-only windows,
// upgrades cleanly on `rt.onAdopted`, and closes SQLite deterministically on disposal.
export function install(rt) {
  const dbPath = join(rt.home, 'coordination.sqlite')
  let handle = null
  let handleLease
  let lastError = null
  let lastErrorIsReadOnly = null
  // The same failure reaches this host on every claim, hand-off and relay; one line per reason is
  // enough, and a different reason must still be heard.
  let lastWarnedReason = null
  let disposed = false
  let overridden = false
  let overrideValue

  const leaseAware = typeof rt.teamWriteLease === 'function' && typeof rt.assertTeamWriteLease === 'function'
  const writeAccess = () => {
    const storeReadOnly = rt.readOnly?.() !== undefined
    const lease = leaseAware && !storeReadOnly ? rt.teamWriteLease() : undefined
    return {
      readonly: storeReadOnly || (leaseAware && lease === undefined),
      lease,
    }
  }
  const sameLease = (left, right) => left === right || (
    left !== undefined && right !== undefined
    && left?.epoch === right?.epoch
    && left?.serial === right?.serial
    && left?.access === right?.access
  )
  const closeHandle = () => {
    if (handle !== null) {
      handle.close()
      handle = null
    }
    handleLease = undefined
  }
  let recoveredInviteLease
  let recoveredInvites = false

  const openHandle = ({ propagateFatal = false, forceRetry = false } = {}) => {
    if (disposed) return null
    const access = writeAccess()
    if (handle !== null && !handle.isClosed() && handle.readonly === access.readonly && sameLease(handleLease, access.lease)) {
      return handle
    }
    closeHandle()
    if (access.readonly && !existsSync(dbPath)) {
      // The file went away: whatever was reported before is no longer this database's story.
      lastError = null
      lastErrorIsReadOnly = null
      lastWarnedReason = null
      return null
    }
    if (!forceRetry && lastError !== null && lastErrorIsReadOnly === access.readonly && isFatalCorruptError(lastError)) {
      if (propagateFatal) throw lastError
      return null
    }
    try {
      const lease = access.lease
      const assertLease = rt.assertTeamWriteLease
      handle = openCoordinationDb({
        path: dbPath,
        readonly: access.readonly,
        onWarn: rt.warn,
        onWorkSettled: payload => rt.emitWorkSettled?.(payload),
        writeFence: !access.readonly && lease !== undefined && typeof assertLease === 'function'
          ? () => assertLease(lease)
          : undefined,
      })
      if (!access.readonly && (!recoveredInvites || !sameLease(recoveredInviteLease, lease))) {
        handle.stopRunningExternalGroupInvites()
        recoveredInviteLease = lease
        recoveredInvites = true
      }
      handleLease = access.readonly ? undefined : lease
      lastError = null
      lastErrorIsReadOnly = null
      // The database opened: a later failure with the same words is a new event, not a repeat.
      lastWarnedReason = null
    } catch (error) {
      closeHandle()
      lastError = error
      lastErrorIsReadOnly = access.readonly
      // Two different failures can share a message, so the code is part of what makes a repeat.
      const reason = `${error?.code ?? ''}: ${error?.message ?? error}`
      if (reason !== lastWarnedReason) {
        lastWarnedReason = reason
        rt.warn?.('ds-bot: coordination database unavailable: %s', error?.message ?? error)
      }
      if (propagateFatal && isFatalCorruptError(error)) {
        throw error
      }
    }
    return handle
  }

  const hasExistingCoordDb = () => {
    if (overridden) return overrideValue != null && !overrideValue.isClosed?.()
    if (disposed) return false
    if (handle !== null && !handle.isClosed()) return true
    return existsSync(dbPath)
  }

  const existingCoordDb = () => {
    if (overridden) return overrideValue && !overrideValue.isClosed?.() ? overrideValue : null
    if (disposed) return null
    if (handle === null && !existsSync(dbPath)) {
      // No file, no failure to remember — a database put here later must be able to report itself.
      lastError = null
      lastErrorIsReadOnly = null
      lastWarnedReason = null
      return null
    }
    return openHandle({ propagateFatal: false })
  }

  const refreshCoordDb = ({ throwOnError = false } = {}) => {
    overridden = false
    overrideValue = undefined
    if (disposed) return null
    const access = writeAccess()
    // Keep SQLite lazy when no coordination.sqlite exists yet so hosts/tests that never
    // use coordination do not create an OS-locked DB handle during startup/load.
    if (handle === null && !existsSync(dbPath)) {
      lastError = null
      lastErrorIsReadOnly = null
      lastWarnedReason = null
      return null
    }
    if (handle !== null && !handle.isClosed() && handle.readonly === access.readonly && sameLease(handleLease, access.lease)) {
      return handle
    }
    return openHandle({ propagateFatal: throwOnError, forceRetry: true })
  }

  const coordDbError = () => lastError

  Object.defineProperty(rt, 'coordDb', {
    configurable: true,
    enumerable: true,
    get() {
      if (overridden) return overrideValue
      return openHandle({ propagateFatal: true })
    },
    set(value) {
      overridden = true
      overrideValue = value
    },
  })

  if (existsSync(dbPath) && (typeof rt.hasLoaded !== 'function' || rt.hasLoaded())) {
    refreshCoordDb()
  }
  const offAdopted = rt.onAdopted?.(() => { refreshCoordDb() })
  rt.ctx?.effect?.(() => () => {
    disposed = true
    offAdopted?.()
    closeHandle()
    lastError = null
    lastErrorIsReadOnly = null
    lastWarnedReason = null
    overridden = false
    overrideValue = undefined
  }, 'ds-bot: coordination db')

  Object.assign(rt, { refreshCoordDb, hasExistingCoordDb, existingCoordDb, coordDbError })
}
