// Usage ledger: the tokens each model call in this DSH spent, for the Usage page.
//
// A call that a Session logs (one assistant settlement per attempt) is read from that
// log, so calls made before this ledger existed count too. A call outside every log (a
// checkpoint, a handoff note, the steward, an image reading, DSH titles and compaction)
// is metered while it streams, from the time DS Bot runs. Rows go to usage.sqlite; like
// the chat index it is derived from the logs, and deleting it loses only the metered
// calls and the names of deleted Bots.
//
// A call belongs to a Bot (its own chat, its group Sessions, their earlier parts, and
// any Session forked or spawned under them), to a group chat's own Session, or to the
// rest of DSH ("other").
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { mkdir, unlink } from 'node:fs/promises'
import { availableParallelism, cpus } from 'node:os'
import { join } from 'node:path'
import { openSessions } from './threads.js'
import { isLocalAgentRoute } from './local-agents/engines.js'
import { serviceOf } from './services.js'
import { clearPendingSentRequests, clearPendingSentRequestsByOwner, noteSentRequest, releaseSentRequests, settleSentRequests } from './cache-prefix.js'

const LEDGER_VERSION = 5
const PAGE_MESSAGES = 2_000
const PAGE_TIMEOUT_MS = 20_000
const SCAN_TIMEOUT_MS = 180_000
const DEFAULT_SCAN_PARALLEL = Math.max(4, Math.min(8, Math.floor((typeof availableParallelism === 'function' ? availableParallelism() : cpus().length) / 2) || 4))
// Cooperative event-loop slice budget so background scans never starve startup or interactive RPCs.
const SCAN_SLICE_MS = 12
// Flush bulk-scan writes in small transactions to avoid per-session WAL commit overhead while keeping partial progress durable.
const COMMIT_BATCH_SIZE = 32
const COMMIT_BATCH_MS = 200
// A view waits this long for a scan, then answers with what it has.
const VIEW_WAIT_MS = 2_000
const RESCAN_AFTER_MS = 5_000
// An ended part still gets a few events (a title, a late reply) just after it ends.
const SEAL_AFTER_MS = 60_000
// Calls are summed per quarter hour, which every time zone offset divides.
const SLOT_MS = 15 * 60_000
const WAL_BUSY_TIMEOUT_MS = 5000
const WAL_AUTOCHECKPOINT_PAGES = 250
const WAL_TRUNCATE_PAGES = 250
const WAL_JOURNAL_SIZE_LIMIT = WAL_TRUNCATE_PAGES * 4096
const WAL_CHECKPOINT_INTERVAL_MS = 10 * 60_000
const WAL_CHECKPOINT_WRITES = 50

function checkpointWal(db, { truncate = false, closing = false, truncateAtPages = WAL_TRUNCATE_PAGES, walPath } = {}) {
  if (db === undefined || db === null) return undefined
  try {
    if (closing) {
      try { db.exec('PRAGMA busy_timeout = 0') } catch {}
      try {
        const res = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
        if (res?.busy === 0) return res
      } catch {}
      try {
        return db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()
      } catch {
        return undefined
      }
    }
    const passive = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()
    const walOversized = () => {
      if (typeof walPath !== 'string' || walPath === '') return false
      try {
        return statSync(walPath).size >= truncateAtPages * 4096
      } catch {
        return false
      }
    }
    const shouldTruncate = truncate || (passive?.busy === 0 && (Number(passive?.log ?? 0) >= truncateAtPages || walOversized()))
    if (!shouldTruncate) return passive
    try {
      db.exec('PRAGMA busy_timeout = 0')
      return db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() ?? passive
    } catch {
      return passive
    } finally {
      try { db.exec(`PRAGMA busy_timeout = ${WAL_BUSY_TIMEOUT_MS}`) } catch {}
    }
  } catch {
    return undefined
  }
}

const count = value => (Number.isSafeInteger(value) && value > 0 ? value : 0)
const callCount = value => (Number.isSafeInteger(value) && value > 0 ? value : 1)

export function usageChunk(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record?.type === 'chunk' && record.chunk?.type === 'usage') return record.chunk.usage
  }
  return undefined
}

// Local-agent logs recorded before `usage.calls` existed still carry one strictly
// advancing cumulative usage chunk per internal model call (e.g. Codex) in `stream`.
// Non-local providers (such as Anthropic message_start + message_delta) split one API
// call across chunks, so this fallback applies strictly to local-agent routes.
function streamCallCount(stream, provider) {
  if (!Array.isArray(stream) || !isLocalAgentRoute(provider)) return 1
  let steps = 0
  let prevTotal = 0
  for (const record of stream) {
    if (record?.type !== 'chunk' || record.chunk?.type !== 'usage' || record.chunk.usage === null || typeof record.chunk.usage !== 'object') continue
    const u = record.chunk.usage
    const total = count(u.inputTokens) + count(u.cacheReadTokens) + count(u.cacheWriteTokens) + count(u.outputTokens)
    if (total > prevTotal) {
      steps += 1
      prevTotal = total
    }
  }
  return steps > 0 ? steps : 1
}

const tokensOf = (usage, calls) => ({
  input: count(usage.inputTokens),
  cacheRead: count(usage.cacheReadTokens),
  cacheWrite: count(usage.cacheWriteTokens),
  output: count(usage.outputTokens),
  calls: callCount(calls ?? usage.calls),
})

// Folds Session events, oldest first, into one row per billed attempt, as DSH's own
// tokenUsage projection counts them: a later sample of one attempt replaces the earlier
// one, and `llm/retry-started` begins a new attempt. The model is the one the latest
// request header named. A fork's events up to its inherited cut are the parent's, so
// the cut drops the rows before it (`reset`).
export function foldCalls(events, from = {}) {
  const state = { provider: from.provider ?? '', model: from.model ?? '', retry: from.retry ?? null }
  const rows = new Map()
  let reset = false
  for (const event of events) {
    const data = event?.data ?? {}
    switch (event?.type) {
      case 'request/header': {
        const config = data.header?.config
        if (config?.provider && config?.model) Object.assign(state, { provider: config.provider, model: config.model })
        break
      }
      case 'request/context':
        if (data.provider && data.model) Object.assign(state, { provider: data.provider, model: data.model })
        break
      case 'llm/retry-started':
        state.retry = state.retry?.turn === data.turn && state.retry.step === data.step
          ? { ...state.retry, count: state.retry.count + 1 }
          : { turn: data.turn, step: data.step, count: 1 }
        break
      case 'session/end-seed':
        if (data.inherited === true) {
          rows.clear()
          reset = true
        }
        break
      case 'assistant/message':
      case 'assistant/attempt': {
        const usage = (event.type === 'assistant/message' ? data.usage : undefined) ?? usageChunk(data.stream)
        if (usage === undefined || usage === null) break
        const attempt = state.retry?.turn === data.turn && state.retry.step === data.step ? state.retry.count : 0
        const key = `${data.turn}:${data.step}:${attempt}`
        const calls = Number.isSafeInteger(usage.calls) && usage.calls > 0
          ? usage.calls
          : streamCallCount(data.stream, state.provider)
        rows.set(key, { key, time: Number.isFinite(event.time) ? event.time : 0, provider: state.provider, model: state.model, ...tokensOf(usage, calls) })
        break
      }
      default:
        break
    }
  }
  return { rows: [...rows.values()], state, reset }
}

// One aggregate per Session, model, use, and quarter hour.
function addTo(groups, row) {
  const slot = Math.floor(row.time / SLOT_MS)
  const id = `${row.session}\n${row.provider}\n${row.model}\n${row.kind}\n${slot}`
  const group = groups.get(id) ?? { session: row.session, provider: row.provider, model: row.model, kind: row.kind, slot, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0 }
  group.input += row.input
  group.cacheRead += row.cacheRead
  group.cacheWrite += row.cacheWrite
  group.output += row.output
  group.calls += row.calls ?? 1
  groups.set(id, group)
}

// A Session's seal, as the marks keep it. `seal` is undefined while the Session can
// still grow; `{ended: true, listed: null, revision}` for an ended part; `{listed, revision}`
// for a cold Session, keyed by its persisted file revision and/or cached projection watermark.
const sealFields = seal => ({ sealed: seal !== undefined, listed: seal?.listed ?? null, revision: seal?.revision ?? null })

function sealChanged(mark, seal) {
  const next = sealFields(seal)
  return mark.sealed !== next.sealed || mark.listed !== next.listed || mark.revision !== next.revision
}

// Classifies whether a cached mark lets a scan skip reading this Session's log:
// - 'hit': unchanged and mark already matches seal.
// - 'backfill': unchanged via legacy cold watermark; persist the disk revision without reading the log.
// - 'miss': must inspect the Session.
function cacheState(mark, asOfSeq, seal) {
  if (mark === undefined) return 'miss'
  if (seal !== undefined) {
    if (!mark.sealed) return 'miss'
    if (seal.ended === true && mark.listed === null) {
      if (seal.revision !== null) {
        if (mark.revision !== null) return mark.revision === seal.revision ? 'hit' : 'miss'
        // Legacy v5 ended marks had no watermark or revision; verify once before sealing with a disk revision.
        return 'miss'
      }
      return 'hit'
    }
    if (seal.revision !== null) {
      if (mark.revision !== null) return mark.revision === seal.revision ? 'hit' : 'miss'
      if (seal.listed !== null && mark.listed === seal.listed) return 'backfill'
      return 'miss'
    }
    if (seal.listed !== null && mark.listed === seal.listed) return 'hit'
    return 'miss'
  }
  if (!mark.sealed && Number.isSafeInteger(asOfSeq) && asOfSeq === mark.through) return 'hit'
  return 'miss'
}

function memoryLedger() {
  const calls = new Map()
  const marks = new Map()
  const owners = new Map()
  const kinds = new Map()
  return {
    mark: session => marks.get(session),
    marks: () => new Map(marks),
    deleteMark: session => { marks.delete(session) },
    pruneMarks(sessions) {
      for (const session of sessions) marks.delete(session)
    },
    backfillMarks(entries) {
      for (const [session, mark] of entries) marks.set(session, mark)
    },
    commit(session, { rows, reset, mark }) {
      if (reset) for (const [key, row] of calls) if (row.session === session && !row.live) calls.delete(key)
      for (const row of rows) calls.set(row.key, row)
      marks.set(session, mark)
    },
    commitBatch(entries) {
      for (const { session, rows, reset, mark } of entries) {
        if (reset) for (const [key, row] of calls) if (row.session === session && !row.live) calls.delete(key)
        for (const row of rows) calls.set(row.key, row)
        marks.set(session, mark)
      }
    },
    add: row => calls.set(row.key, { ...row, live: true }),
    owners: () => new Map(owners),
    setOwner: (session, owner) => owners.set(session, owner),
    kinds: () => new Map(kinds),
    setKind: (session, kind) => kinds.set(session, kind),
    groups() {
      const groups = new Map()
      for (const row of calls.values()) addTo(groups, row)
      return [...groups.values()]
    },
    groupsInSlots(startSlot, endSlot) {
      const byKey = new Map()
      for (const row of calls.values()) {
        const slot = Math.floor(row.time / SLOT_MS)
        if (slot < startSlot || slot >= endSlot) continue
        const key = `${row.session}\n${row.provider}`
        const acc = byKey.get(key) ?? { session: row.session, provider: row.provider, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0 }
        acc.input += row.input
        acc.cacheRead += row.cacheRead
        acc.cacheWrite += row.cacheWrite
        acc.output += row.output
        acc.calls += row.calls ?? 1
        byKey.set(key, acc)
      }
      return [...byKey.values()]
    },
    checkpoint() { return undefined },
    close() {},
  }
}

export function sqliteLedger(DatabaseSync, path) {
  const db = new DatabaseSync(path)
  try {
    // Desktop and Web may share one DSH home; the other writer holds the lock
    // briefly, and the timeout must be armed before the WAL pragma can block.
    db.exec(`PRAGMA busy_timeout = ${WAL_BUSY_TIMEOUT_MS}`)
    db.exec('PRAGMA journal_mode = WAL')
    // Keep FULL WAL durability for usage.sqlite: metered auxiliary and local-agent
    // calls (plus deleted Bot names) cannot be fully rebuilt from Session logs.
    db.exec('PRAGMA synchronous = FULL')
    db.exec(`PRAGMA wal_autocheckpoint = ${WAL_AUTOCHECKPOINT_PAGES}`)
    db.exec(`PRAGMA journal_size_limit = ${WAL_JOURNAL_SIZE_LIMIT}`)
    const version = db.prepare('PRAGMA user_version').get().user_version
    const hasRevisionColumn = () => db.prepare('PRAGMA table_info(marks)').all().some(col => col.name === 'revision')
    if (version !== LEDGER_VERSION || !hasRevisionColumn()) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const version = db.prepare('PRAGMA user_version').get().user_version
        if (version === LEDGER_VERSION) {
          // Additive upgrade that stays compatible with v5 readers (explicit column lists) so downgrades never drop metered calls.
          if (!hasRevisionColumn()) db.exec('ALTER TABLE marks ADD COLUMN revision TEXT')
        } else {
          if (version === 2 || version === 3 || version === 4) {
            const markCols = db.prepare('PRAGMA table_info(marks)').all().map(col => col.name)
            if (!markCols.includes('listed')) db.exec('ALTER TABLE marks ADD COLUMN listed INTEGER')
            if (!markCols.includes('revision')) db.exec('ALTER TABLE marks ADD COLUMN revision TEXT')
            const cols = db.prepare('PRAGMA table_info(calls)').all().map(col => col.name)
            if (!cols.includes('calls')) db.exec('ALTER TABLE calls ADD COLUMN calls INTEGER NOT NULL DEFAULT 1')
          } else {
            db.exec(`
              DROP TABLE IF EXISTS calls;
              DROP TABLE IF EXISTS call_slots;
              DROP TABLE IF EXISTS marks;
              DROP TABLE IF EXISTS owners;
              DROP TABLE IF EXISTS kinds;
              CREATE TABLE calls (key TEXT PRIMARY KEY, session TEXT NOT NULL, time INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, kind TEXT NOT NULL, live INTEGER NOT NULL, input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, output INTEGER NOT NULL, calls INTEGER NOT NULL DEFAULT 1);
              CREATE INDEX calls_session ON calls (session);
              CREATE TABLE marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, fold TEXT NOT NULL, sealed INTEGER NOT NULL, listed INTEGER, revision TEXT);
              CREATE TABLE owners (session TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL);
              CREATE TABLE kinds (session TEXT PRIMARY KEY, kind TEXT NOT NULL);`)
          }
          const add = `
            INSERT INTO call_slots VALUES (new.session, new.provider, new.model, new.kind, new.time / ${SLOT_MS}, new.input, new.cache_read, new.cache_write, new.output, new.calls)
            ON CONFLICT (session, provider, model, kind, slot) DO UPDATE SET
              input = input + excluded.input, cache_read = cache_read + excluded.cache_read,
              cache_write = cache_write + excluded.cache_write, output = output + excluded.output, calls = calls + excluded.calls;`
          const remove = (row, from = '') => `
            UPDATE call_slots SET input = call_slots.input - ${row}.input, cache_read = call_slots.cache_read - ${row}.cache_read,
              cache_write = call_slots.cache_write - ${row}.cache_write, output = call_slots.output - ${row}.output, calls = call_slots.calls - ${row}.calls
              ${from} WHERE call_slots.session = ${row}.session AND call_slots.provider = ${row}.provider AND call_slots.model = ${row}.model AND call_slots.kind = ${row}.kind AND slot = ${row}.time / ${SLOT_MS};
            DELETE FROM call_slots WHERE (session, provider, model, kind, slot) = (SELECT ${row}.session, ${row}.provider, ${row}.model, ${row}.kind, ${row}.time / ${SLOT_MS} ${from}) AND calls <= 0;`
          db.exec(`
            DROP TRIGGER IF EXISTS calls_insert;
            DROP TRIGGER IF EXISTS calls_delete;
            DROP TRIGGER IF EXISTS calls_replace;
            DROP TABLE IF EXISTS call_slots;
            CREATE TABLE call_slots (session TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, kind TEXT NOT NULL, slot INTEGER NOT NULL, input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, output INTEGER NOT NULL, calls INTEGER NOT NULL, PRIMARY KEY (session, provider, model, kind, slot)) WITHOUT ROWID;
            INSERT INTO call_slots SELECT session, provider, model, kind, time / ${SLOT_MS}, SUM(input), SUM(cache_read), SUM(cache_write), SUM(output), SUM(calls) FROM calls GROUP BY session, provider, model, kind, time / ${SLOT_MS};
            CREATE TRIGGER calls_insert AFTER INSERT ON calls BEGIN ${add} END;
            CREATE TRIGGER calls_delete AFTER DELETE ON calls BEGIN ${remove('old')} END;
            CREATE TRIGGER calls_replace BEFORE INSERT ON calls WHEN EXISTS (SELECT 1 FROM calls WHERE key = new.key) BEGIN
              ${remove('prev', 'FROM (SELECT * FROM calls WHERE key = new.key) AS prev')}
            END;
            PRAGMA user_version = ${LEDGER_VERSION};`)
        }
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* ignore if already rolled back */ }
        throw error
      }
    }
    const put = db.prepare('INSERT OR REPLACE INTO calls (key, session, time, provider, model, kind, live, input, cache_read, cache_write, output, calls) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    const dropLogged = db.prepare('DELETE FROM calls WHERE session = ? AND live = 0')
    const getMark = db.prepare('SELECT through, fold, sealed, listed, revision FROM marks WHERE session = ?')
    const allMarks = db.prepare('SELECT session, through, fold, sealed, listed, revision FROM marks')
    const setMark = db.prepare('INSERT OR REPLACE INTO marks (session, through, fold, sealed, listed, revision) VALUES (?, ?, ?, ?, ?, ?)')
    const delMark = db.prepare('DELETE FROM marks WHERE session = ?')
    const allOwners = db.prepare('SELECT session, owner, name FROM owners')
    const putOwner = db.prepare('INSERT OR REPLACE INTO owners (session, owner, name) VALUES (?, ?, ?)')
    const allKinds = db.prepare('SELECT session, kind FROM kinds')
    const putKind = db.prepare('INSERT OR REPLACE INTO kinds (session, kind) VALUES (?, ?)')
    const grouped = db.prepare('SELECT session, provider, model, kind, slot, input, cache_read AS cacheRead, cache_write AS cacheWrite, output, calls FROM call_slots ORDER BY session, provider, model, kind, slot')
    const groupedInSlots = db.prepare('SELECT session, provider, SUM(input) AS input, SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite, SUM(output) AS output, SUM(calls) AS calls FROM call_slots WHERE slot >= ? AND slot < ? GROUP BY session, provider')
    const insert = (row, live) => put.run(row.key, row.session, row.time, row.provider, row.model, row.kind, live ? 1 : 0, row.input, row.cacheRead, row.cacheWrite, row.output, callCount(row.calls))
    const decodeMark = row => ({ through: row.through, fold: JSON.parse(row.fold), sealed: row.sealed === 1, listed: row.listed ?? null, revision: row.revision ?? null })
    const walPath = `${path}-wal`
    checkpointWal(db, { walPath })
    return {
      mark(session) {
        const row = getMark.get(session)
        return row === undefined ? undefined : decodeMark(row)
      },
      marks: () => new Map(allMarks.all().map(row => [row.session, decodeMark(row)])),
      deleteMark: session => { delMark.run(session) },
      pruneMarks(sessions) {
        if (sessions.length === 0) return
        db.exec('BEGIN IMMEDIATE')
        try {
          for (const session of sessions) delMark.run(session)
          db.exec('COMMIT')
        } catch (error) {
          try { db.exec('ROLLBACK') } catch { /* ignore if already rolled back */ }
          throw error
        }
      },
      backfillMarks(entries) {
        if (entries.length === 0) return
        db.exec('BEGIN IMMEDIATE')
        try {
          for (const [session, mark] of entries) {
            setMark.run(session, mark.through, JSON.stringify(mark.fold), mark.sealed ? 1 : 0, mark.listed ?? null, mark.revision ?? null)
          }
          db.exec('COMMIT')
        } catch (error) {
          try { db.exec('ROLLBACK') } catch { /* ignore if already rolled back */ }
          throw error
        }
      },
      commit(session, { rows, reset, mark }) {
        db.exec('BEGIN IMMEDIATE')
        try {
          if (reset) dropLogged.run(session)
          for (const row of rows) insert(row, false)
          setMark.run(session, mark.through, JSON.stringify(mark.fold), mark.sealed ? 1 : 0, mark.listed ?? null, mark.revision ?? null)
          db.exec('COMMIT')
        } catch (error) {
          try { db.exec('ROLLBACK') } catch { /* ignore if already rolled back */ }
          throw error
        }
      },
      commitBatch(entries) {
        if (entries.length === 0) return
        db.exec('BEGIN IMMEDIATE')
        try {
          for (const { session, rows, reset, mark } of entries) {
            if (reset) dropLogged.run(session)
            for (const row of rows) insert(row, false)
            setMark.run(session, mark.through, JSON.stringify(mark.fold), mark.sealed ? 1 : 0, mark.listed ?? null, mark.revision ?? null)
          }
          db.exec('COMMIT')
        } catch (error) {
          try { db.exec('ROLLBACK') } catch { /* ignore if already rolled back */ }
          throw error
        }
      },
      add: row => insert(row, true),
      owners: () => new Map(allOwners.all().map(row => [row.session, { owner: row.owner, name: row.name }])),
      setOwner: (session, owner) => putOwner.run(session, owner.owner, owner.name),
      kinds: () => new Map(allKinds.all().map(row => [row.session, row.kind])),
      setKind: (session, kind) => putKind.run(session, kind),
      groups: () => grouped.all().map(row => ({ ...row, slot: Number(row.slot) })),
      groupsInSlots: (startSlot, endSlot) => groupedInSlots.all(startSlot, endSlot).map(row => ({
        session: row.session,
        provider: row.provider,
        input: Number(row.input) || 0,
        cacheRead: Number(row.cacheRead) || 0,
        cacheWrite: Number(row.cacheWrite) || 0,
        output: Number(row.output) || 0,
        calls: Number(row.calls) || 0,
      })),
      checkpoint: opts => checkpointWal(db, { walPath, ...opts }),
      close: () => {
        checkpointWal(db, { closing: true })
        db.close()
      },
    }
  } catch (error) {
    db.close()
    throw error
  }
}

// Every hour bucket in one time zone, as `YYYY-MM-DD HH`.
export function hourKeys(timeZone) {
  let format
  try {
    format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
  } catch {
    format = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
  }
  const cache = new Map()
  return (time) => {
    const slot = Math.floor(time / SLOT_MS)
    let key = cache.get(slot)
    if (key === undefined) {
      const part = Object.fromEntries(format.formatToParts(new Date(slot * SLOT_MS)).map(({ type, value }) => [type, value]))
      key = `${part.year}-${part.month}-${part.day} ${part.hour}`
      cache.set(slot, key)
    }
    return key
  }
}

const yieldToEventLoop = () => new Promise((resolve) => {
  if (typeof setImmediate === 'function') setImmediate(resolve)
  else setTimeout(resolve, 0)
})

const isNotFoundError = error => error?.code === 'session/not-found'
  || error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND'
  || error?.name === 'SessionPersistenceNotFoundError'

const isCorruptError = error => error?.code === 'SESSION_QUERY_CORRUPT_SESSION'
  || error?.name === 'SessionPersistenceCorruptionError'
  || (error?.code === 'subagent/catalog-diagnostic' && error?.details?.reason === 'corrupt')

async function eachLimited(items, limit, work, sliceMs = SCAN_SLICE_MS) {
  let next = 0
  let sliceStart = performance.now()
  const lane = async () => {
    for (;;) {
      if (next >= items.length) return
      if (performance.now() - sliceStart >= sliceMs) {
        await yieldToEventLoop()
        sliceStart = performance.now()
      }
      if (next >= items.length) return
      const item = items[next]
      next += 1
      await work(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
}

export function install(rt) {
  const { ctx, home, state } = rt
  const path = join(home, 'usage.sqlite')

  let ledger
  let opening
  let disposed = false
  let scanAbort
  // Metered calls that finish before the ledger opens.
  const early = []
  const TURN_SYNC_DELAY_MS = 250
  const turnSyncDelayMs = rt.config?.usageTurnSyncDelayMs ?? TURN_SYNC_DELAY_MS
  const turnSyncTimers = new Map()
  const turnSyncing = new Set()
  const turnSyncPending = new Set()
  let turnSyncAbort = new AbortController()
  // Active metered streams that already observed a usage chunk before finalizing.
  const activeMeters = new Set()
  function openLedger() {
    if (disposed) return Promise.resolve(memoryLedger())
    if (ledger !== undefined) return Promise.resolve(ledger)
    const job = opening ??= (async () => {
      let DatabaseSync
      try {
        ({ DatabaseSync } = await import('node:sqlite'))
        if (disposed) return memoryLedger()
        await mkdir(home, { recursive: true })
        if (disposed) return memoryLedger()
      } catch (error) {
        rt.warn('ds-bot: usage is kept in memory only: %s', error)
        return memoryLedger()
      }
      // Only proven damage warrants a rebuild: Desktop and Web share this file,
      // and a busy lock must never read as corruption, or the other writer's
      // ledger would be deleted under it.
      const damaged = error => /malformed|not a database|corrupt/i.test(String(error?.message ?? error))
      for (const fresh of [false, true]) {
        if (disposed) return memoryLedger()
        try {
          if (fresh) {
            await unlink(path).catch(() => {})
            if (disposed) return memoryLedger()
          }
          return sqliteLedger(DatabaseSync, path)
        } catch (error) {
          if (fresh || !damaged(error)) {
            rt.warn('ds-bot: usage is kept in memory only: %s', error)
            return memoryLedger()
          }
        }
      }
      return memoryLedger()
    })().then((opened) => {
      // The plugin may have been disposed while the file opened.
      if (disposed || opening !== job) {
        opened.close()
        return memoryLedger()
      }
      for (const row of early.splice(0)) opened.add(row)
      return ledger = opened
    })
    return job
  }
  const TRACKED_SESSION_IDS_MAX = 512
  const sendOwner = Symbol('ds-bot:usage-sends')
  const idleUnloadedSessions = new Set()
  const trackBounded = (set, id) => {
    if (set.has(id)) return
    if (set.size >= TRACKED_SESSION_IDS_MAX) {
      const oldest = set.values().next().value
      if (oldest !== undefined) set.delete(oldest)
    }
    set.add(id)
  }

  ctx.effect(() => {
    const timer = setInterval(() => {
      if (!disposed && scanning === undefined && ledger !== undefined) ledger.checkpoint?.({ truncate: true })
    }, WAL_CHECKPOINT_INTERVAL_MS)
    timer.unref?.()
    return () => {
      clearInterval(timer)
      // Persist any usage already observed by active metered streams before closing the DB.
      if (ledger !== undefined) {
        for (const meter of activeMeters) meter.flush(ledger)
      }
      activeMeters.clear()
      disposed = true
      for (const timer of turnSyncTimers.values()) clearTimeout(timer)
      turnSyncTimers.clear()
      turnSyncing.clear()
      turnSyncPending.clear()
      turnSyncAbort.abort()
      scanAbort?.abort()
      scanAbort = undefined
      const pending = opening
      opening = undefined
      ledger?.close()
      ledger = undefined
      early.length = 0
      listed = []
      journaled.clear()
      unreadable.clear()
      corruptRevisions.clear()
      clearPendingSentRequestsByOwner(sendOwner)
      idleUnloadedSessions.clear()
      return pending?.then(() => {
        ledger?.close()
        ledger = undefined
      }, () => {})
    }
  }, 'ds-bot: usage ledger')

  // Who each Session's calls belong to, from the team as it is now. Sessions forked or
  // spawned under one belong to the same owner, and a parent the team has lost
  // (a deleted Bot) still passes its journaled owner down the chain.
  function liveOwners(listed, stored) {
    const owners = new Map()
    const botOwner = bot => ({ owner: bot.id, name: bot.name })
    for (const bot of Object.values(state.bots)) {
      // Every part of the Bot's own chat: the foreground chain, and the parts opened
      // while it was busy with their own earlier parts. A Session missing here would
      // make its calls look like DSH's own, so the Bot would seem not to have spent them.
      for (const sessionId of [bot.id, rt.chatOf(bot.id), ...(bot.segments ?? []).map(segment => segment.sessionId), ...openSessions(bot)]) owners.set(sessionId, botOwner(bot))
    }
    for (const room of Object.values(state.rooms)) {
      for (const sessionId of [rt.sessionOfRoom(room), ...(room.parts ?? []).map(segment => segment.sessionId)].filter(Boolean)) owners.set(sessionId, { owner: `room:${room.id}`, name: room.name })
      const memberOwner = botId => ({ owner: botId, name: rt.botOf(botId)?.name ?? '' })
      for (const [botId, sessionId] of Object.entries(room.sessions ?? {})) owners.set(sessionId, memberOwner(botId))
      for (const [botId, segments] of Object.entries(room.segments ?? {})) {
        for (const segment of segments) owners.set(segment.sessionId, memberOwner(botId))
      }
    }
    // The DSH Agent is part of the team: its Sessions count beside the Bots, not
    // with the other sessions.
    for (const agent of Object.values(state.agents ?? {})) {
      for (const sessionId of agent.sessions ?? []) owners.set(sessionId, { owner: `agent:${agent.id}`, name: agent.name })
    }
    const parents = new Map((listed ?? []).filter(item => item.parentSessionId).map(item => [item.sessionId, item.parentSessionId]))
    for (const sessionId of parents.keys()) {
      let root = sessionId
      for (let depth = 0; parents.has(root) && depth < 32; depth += 1) root = parents.get(root)
      if (owners.has(sessionId)) continue
      const found = owners.get(root) ?? stored?.get(root)
      if (found !== undefined) owners.set(sessionId, found)
    }
    return owners
  }

  const JOURNALED_MAX = 5_000
  const UNREADABLE_MAX = 2_000
  let listed = []
  let listedVersion = 0
  let scanning
  let scannedAt = 0

  // Sessions that speak inside a group chat, from the rooms as they are now.
  const inGroup = () => new Set(Object.values(state.rooms).flatMap(room => [
    ...Object.values(room.sessions ?? {}),
    ...Object.values(room.segments ?? {}).flat().map(segment => segment.sessionId),
  ]))

  // DSH reads a subagent Session only through its parent's address; the parent
  // need not exist any more. One with no parent on record cannot be read.
  const addressOf = item => (item.origin !== 'subagent'
    ? { kind: 'session', sessionId: item.sessionId }
    : item.parentSessionId === undefined
      ? undefined
      : { kind: 'subagent', parentSessionId: item.parentSessionId, childSessionId: item.sessionId, mode: 'unknown' })
  // Sessions that already failed to read, so each one warns once, not every scan.
  const unreadable = new Set()
  const rememberUnreadable = (sessionId) => {
    if (unreadable.has(sessionId)) unreadable.delete(sessionId)
    else if (unreadable.size >= UNREADABLE_MAX) unreadable.delete(unreadable.keys().next().value)
    unreadable.add(sessionId)
  }
  // Cold sessions that failed with corruption at a specific disk revision; skipped until the file changes.
  const corruptRevisions = new Map()
  const rememberCorruptRevision = (sessionId, revision) => {
    if (typeof revision !== 'string' || revision === '') return
    if (corruptRevisions.has(sessionId)) corruptRevisions.delete(sessionId)
    else if (corruptRevisions.size >= UNREADABLE_MAX) corruptRevisions.delete(corruptRevisions.keys().next().value)
    corruptRevisions.set(sessionId, revision)
  }

  const optionalService = name => serviceOf(ctx, name)
  const scanParallel = Math.max(1, Number.isSafeInteger(rt.config?.usageScanParallel) && rt.config.usageScanParallel > 0 ? rt.config.usageScanParallel : DEFAULT_SCAN_PARALLEL)
  const scanTimeoutMs = Number.isSafeInteger(rt.config?.usageScanTimeoutMs) && rt.config.usageScanTimeoutMs > 0 ? rt.config.usageScanTimeoutMs : SCAN_TIMEOUT_MS
  const scanSliceMs = Number.isSafeInteger(rt.config?.usageScanSliceMs) && rt.config.usageScanSliceMs > 0 ? rt.config.usageScanSliceMs : SCAN_SLICE_MS
  const viewWaitMs = Number.isSafeInteger(rt.config?.usageViewWaitMs) && rt.config.usageViewWaitMs >= 0 ? rt.config.usageViewWaitMs : VIEW_WAIT_MS
  const rescanAfterMs = Number.isSafeInteger(rt.config?.usageRescanAfterMs) && rt.config.usageRescanAfterMs >= 0 ? rt.config.usageRescanAfterMs : RESCAN_AFTER_MS

  function commitFolded(book, sessionId, events, from, through, mark, seal, fullReset, enqueue) {
    const fold = foldCalls(events, fullReset ? {} : mark?.fold)
    const entry = {
      session: sessionId,
      rows: fold.rows.map(row => ({ ...row, key: `${sessionId}#${row.key}`, session: sessionId, kind: 'turn' })),
      reset: fullReset || fold.reset,
      mark: { through, fold: fold.state, ...sealFields(seal) },
    }
    if (enqueue) enqueue(entry)
    else book.commit(sessionId, entry)
  }

  function sliceFromEvents(allEvents, from) {
    if (from < 0) return { events: allEvents, fullReset: false }
    const direct = allEvents[from + 1]
    if (direct?.seq === from + 1) return { events: allEvents.slice(from + 1), fullReset: false }
    const tail = allEvents.filter(event => event.seq > from)
    if (tail.length === 0 || tail[0].seq === from + 1) return { events: tail, fullReset: false }
    // Sequence space shifted (e.g. rewritten log); re-fold from seq 0 cleanly.
    return { events: allEvents, fullReset: true }
  }

  async function scanSession(book, address, asOfSeq, seal, signal, cachedMark, enqueue) {
    if (disposed || book !== ledger) return
    const sessionId = address.kind === 'session' ? address.sessionId : address.childSessionId
    const mark = cachedMark !== undefined ? cachedMark : book.mark(sessionId)
    const stateHit = cacheState(mark, asOfSeq, seal)
    const write = (entry) => {
      if (enqueue) enqueue({ session: sessionId, ...entry })
      else book.commit(sessionId, entry)
    }
    if (stateHit === 'hit') return
    if (stateHit === 'backfill') {
      write({ rows: [], reset: false, mark: { ...mark, ...sealFields(seal) } })
      return
    }
    const from = mark?.through ?? -1
    // When a live sequenced cursor already confirms no new events arrived, update the seal in place without reading.
    if (Number.isSafeInteger(asOfSeq) && asOfSeq === from) {
      if (mark !== undefined && sealChanged(mark, seal)) {
        write({ rows: [], reset: false, mark: { ...mark, ...sealFields(seal) } })
      }
      return
    }

    const sessionQuery = optionalService('sessionQuery')
    if (typeof sessionQuery?.observeSession === 'function') {
      const readSignal = AbortSignal.any([signal, AbortSignal.timeout(PAGE_TIMEOUT_MS)])
      const obs = await sessionQuery.observeSession(sessionId, { projectionMode: 'none', signal: readSignal })
      try {
        if (disposed || book !== ledger || signal?.aborted) return
        // Read `cursor` before `events` so live observations never copy their event array on a no-op check.
        const hasCursor = Number.isSafeInteger(obs?.cursor)
        const readEvents = () => {
          const raw = obs?.events
          return Array.isArray(raw) ? raw : []
        }
        const through = hasCursor ? obs.cursor : (readEvents().at(-1)?.seq ?? -1)
        const obsRevision = typeof obs?.revision === 'string' && obs.revision !== '' ? obs.revision : null
        // Never seal a session that became live mid-read; for cold reads, pin the exact snapshot revision.
        const effectiveSeal = obs?.source === 'live'
          ? undefined
          : seal !== undefined
            ? { ...seal, revision: obsRevision ?? seal.revision }
            : obsRevision !== null
              ? { listed: null, revision: obsRevision }
              : undefined
        if (through < 0) {
          if (mark !== undefined && mark.through >= 0) {
            write({ rows: [], reset: true, mark: { through: -1, fold: {}, ...sealFields(effectiveSeal) } })
          } else if (effectiveSeal !== undefined && (mark === undefined || sealChanged(mark, effectiveSeal))) {
            write({ rows: [], reset: false, mark: { through: -1, fold: mark?.fold ?? {}, ...sealFields(effectiveSeal) } })
          }
          return
        }
        const revisionChanged = mark !== undefined
          && mark.revision !== null
          && effectiveSeal?.revision !== null
          && effectiveSeal?.revision !== undefined
          && mark.revision !== effectiveSeal.revision
        if (through === from && !revisionChanged) {
          if (mark === undefined || sealChanged(mark, effectiveSeal)) {
            write({ rows: [], reset: false, mark: { through, fold: mark?.fold ?? {}, ...sealFields(effectiveSeal) } })
          }
          return
        }
        const allEvents = readEvents()
        if (through < from || revisionChanged) {
          commitFolded(book, sessionId, allEvents, from, through, mark, effectiveSeal, true, enqueue)
          return
        }
        const { events, fullReset } = sliceFromEvents(allEvents, from)
        commitFolded(book, sessionId, events, from, through, mark, effectiveSeal, fullReset, enqueue)
        return
      } finally {
        obs?.[Symbol.dispose]?.()
      }
    }

    // Fallback path when `sessionQuery.observeSession` is unavailable (e.g. remote hosts or controller-only mocks).
    let through = asOfSeq
    if (through === undefined) {
      const projections = await ctx.sessionController.projections({ sessionId }, signal)
      if (disposed || book !== ledger || signal?.aborted) return
      if (projections === null || projections === undefined) {
        if (mark !== undefined) book.deleteMark(sessionId)
        return
      }
      through = projections.asOfSeq
    }
    if (!Number.isSafeInteger(through)) return
    if (through < 0) {
      if (mark !== undefined && mark.through >= 0) {
        write({ rows: [], reset: true, mark: { through: -1, fold: {}, ...sealFields(seal) } })
      } else if (seal !== undefined && (mark === undefined || sealChanged(mark, seal))) {
        write({ rows: [], reset: false, mark: { through: -1, fold: mark?.fold ?? {}, ...sealFields(seal) } })
      }
      return
    }
    if (through === from) {
      // Nothing new to read: a warm Session's seal is cleared, and a cold one is sealed again at its watermark/revision.
      if (mark !== undefined && sealChanged(mark, seal)) {
        write({ rows: [], reset: false, mark: { ...mark, ...sealFields(seal) } })
      }
      return
    }
    const isTruncated = through < from
    const stopSeq = isTruncated ? -1 : from
    const events = []
    let beforeSeq
    for (let reached = false; !reached;) {
      if (disposed || book !== ledger) return
      const page = await ctx.sessionController.page({
        address,
        throughSeq: through,
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
        maxMessages: PAGE_MESSAGES,
      }, AbortSignal.any([signal, AbortSignal.timeout(PAGE_TIMEOUT_MS)]))
      if (disposed || book !== ledger) return
      const got = page.records.map(record => record.event)
      for (let index = got.length - 1; index >= 0; index -= 1) {
        if (got[index].seq <= stopSeq) {
          reached = true
          break
        }
        events.push(got[index])
      }
      if (!page.hasMore || got.length === 0) break
      beforeSeq = got[0].seq
    }
    if (disposed || book !== ledger || signal?.aborted) return
    events.reverse()
    if (events.length > 0 && events[0].seq !== stopSeq + 1) throw new Error(`the history of ${sessionId} came back with a gap`)
    commitFolded(book, sessionId, events, from, through, mark, seal, isTruncated, enqueue)
  }

  // Catches every known Session up to its log. Unchanged cold Sessions are skipped in O(1)
  // via persisted file revisions (from sessionPersistence) or cached projection watermarks,
  // and scans yield cooperatively so startup and interactive RPCs are never blocked.
  function scan() {
    if (disposed) return Promise.resolve()
    if (scanning !== undefined) return scanning
    if (Date.now() - scannedAt < rescanAfterMs) return Promise.resolve()
    turnSyncAbort.abort()
    turnSyncAbort = new AbortController()
    const abort = new AbortController()
    scanAbort = abort
    const job = (async () => {
      const book = await openLedger()
      if (disposed || book !== ledger) return
      await rt.load()
      if (disposed || book !== ledger) return
      const signal = AbortSignal.any([AbortSignal.timeout(scanTimeoutMs), abort.signal])
      const persistence = optionalService('sessionPersistence')
      const liveSessions = optionalService('sessions')
      const projectionCache = optionalService('sessionProjectionCache')
      const projectionRegistry = optionalService('sessionProjections')
      let items = []
      let listSucceeded = false
      let persistedSnapshots = []
      let persistenceSucceeded = false
      const canListDirectly = typeof persistence?.list === 'function' && typeof liveSessions?.list === 'function'
      if (canListDirectly) {
        try {
          const snaps = await persistence.list({ signal })
          persistedSnapshots = Array.isArray(snaps) ? snaps : []
          persistenceSucceeded = true
          let summaryKeys
          try {
            summaryKeys = typeof projectionRegistry?.summaryKeys === 'function' ? projectionRegistry.summaryKeys() : undefined
          } catch { /* optional projection metadata */ }
          const byId = new Map()
          for (const snap of persistedSnapshots) {
            const header = snap?.header
            const id = header?.id
            if (typeof id !== 'string' || id === '') continue
            let cached
            if (typeof projectionRegistry?.getProjectionsFromCache === 'function') {
              try { cached = projectionRegistry.getProjectionsFromCache(header, summaryKeys) } catch { /* ignore unready cache */ }
            } else if (typeof projectionCache?.cachedSnapshot === 'function') {
              try { cached = projectionCache.cachedSnapshot(header, summaryKeys) } catch { /* ignore unready cache */ }
            }
            const metadata = cached?.values?.sessionListMetadata
            const hasCached = cached !== undefined && Number.isSafeInteger(cached.asOfSeq) && Object.keys(cached.values ?? {}).length > 0
            byId.set(id, {
              sessionId: id,
              updatedAt: Math.max(header.createdAt ?? 0, metadata?.lastPromptAt ?? 0),
              agentAvailable: false,
              running: false,
              blank: metadata?.blank ?? false,
              ...(header.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
              ...(header.origin === undefined ? {} : { origin: header.origin }),
              ...(hasCached ? { projections: { kind: 'cached', asOfSeq: cached.asOfSeq, values: cached.values } } : {}),
            })
          }
          for (const session of liveSessions.list() ?? []) {
            const id = session?.id
            if (typeof id !== 'string' || id === '') continue
            const header = session.header
            const asOfSeq = Number.isSafeInteger(session.seq) ? session.seq - 1 : undefined
            const prev = byId.get(id)
            byId.set(id, {
              sessionId: id,
              updatedAt: Math.max(header?.createdAt ?? 0, prev?.updatedAt ?? 0),
              agentAvailable: true,
              running: false,
              blank: false,
              ...(header?.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
              ...(header?.origin === undefined ? {} : { origin: header.origin }),
              ...(asOfSeq !== undefined ? { projections: { kind: 'sequenced', asOfSeq, values: {} } } : {}),
            })
          }
          items = [...byId.values()]
          listSucceeded = true
        } catch (error) {
          if (disposed || abort.signal.aborted) return
          if (typeof ctx.sessionController?.list === 'function') {
            try {
              const result = await ctx.sessionController.list({}, signal)
              items = result?.items ?? []
              listSucceeded = true
            } catch (listError) {
              if (disposed || abort.signal.aborted) return
              rt.warn('ds-bot: usage could not list the Sessions: %s', listError)
            }
          } else {
            rt.warn('ds-bot: usage could not list the Sessions: %s', error)
          }
        }
      } else {
        const listTask = typeof ctx.sessionController?.list === 'function'
          ? ctx.sessionController.list({}, signal).then((result) => {
              items = result?.items ?? []
              listSucceeded = true
            }, (error) => {
              if (disposed || abort.signal.aborted) return
              rt.warn('ds-bot: usage could not list the Sessions: %s', error)
            })
          : Promise.resolve()
        const persistenceTask = typeof persistence?.list === 'function'
          ? persistence.list({ signal }).then((snaps) => {
              persistedSnapshots = Array.isArray(snaps) ? snaps : []
              persistenceSucceeded = true
            }, () => {
              // Optional fast-path: fall back to controller projections if persistence listing fails.
            })
          : Promise.resolve()
        await Promise.all([listTask, persistenceTask])
      }
      if (disposed || book !== ledger) return
      if (listSucceeded) {
        listed = items
          .filter(item => item?.parentSessionId)
          .map(item => ({ sessionId: item.sessionId, parentSessionId: item.parentSessionId }))
        listedVersion += 1
      }
      const persistedRevisions = new Map()
      const persistedIds = new Set()
      for (const snap of persistedSnapshots) {
        const id = snap?.header?.id
        if (typeof id !== 'string' || id === '') continue
        persistedIds.add(id)
        if (typeof snap.revision === 'string' && snap.revision !== '') persistedRevisions.set(id, snap.revision)
      }
      const stored = book.owners()
      const owners = liveOwners(listed, stored)
      for (const [sessionId, owner] of owners) {
        const before = stored.get(sessionId)
        if (owner.name !== '' && (before?.owner !== owner.owner || before?.name !== owner.name)) book.setOwner(sessionId, owner)
      }
      // Group membership vanishes with the room, but a call that happened in a
      // group chat must stay one, so the kind is remembered like the owner is.
      const storedKinds = book.kinds()
      for (const sessionId of inGroup()) if (storedKinds.get(sessionId) !== 'group') book.setKind(sessionId, 'group')
      const ended = new Set()
      const longAgo = Date.now() - SEAL_AFTER_MS
      for (const bot of Object.values(state.bots)) for (const segment of bot.segments ?? []) if (segment.endedAt < longAgo && rt.isRetiring?.(segment.sessionId) !== true) ended.add(segment.sessionId)
      for (const room of Object.values(state.rooms)) {
        for (const segments of Object.values(room.segments ?? {})) for (const segment of segments) if (segment.endedAt < longAgo) ended.add(segment.sessionId)
      }
      const isLive = (item, sessionId) => item?.agentAvailable === true
        || item?.running === true
        || liveSessions?.get?.(sessionId) !== undefined
      // A listing row's projections are hints, not cursors. Only a 'sequenced'
      // block shares the Session log's sequence space; a 'cached' block carries
      // the persisted cache's own watermark, so it must not cut a page. The
      // Session's exact cursor is read below when no hint is usable.
      const listedCursor = item => (item?.projections?.kind === 'sequenced' && Number.isSafeInteger(item.projections.asOfSeq) ? item.projections.asOfSeq : undefined)
      const coldWatermark = (item, sessionId) => (!isLive(item, sessionId)
        && item?.projections?.kind === 'cached'
        && Number.isSafeInteger(item.projections.asOfSeq)
        ? item.projections.asOfSeq
        : null)
      const sealOf = (sessionId, item) => {
        if (isLive(item, sessionId)) return undefined
        const revision = persistedRevisions.get(sessionId) ?? null
        if (ended.has(sessionId)) return { ended: true, listed: null, revision }
        const listedSeq = item ? coldWatermark(item, sessionId) : null
        return revision !== null || listedSeq !== null ? { listed: listedSeq, revision } : undefined
      }

      const itemById = new Map()
      const targetOrder = []
      const targetSet = new Set()
      const sortedItems = [...items].sort((left, right) => (right?.updatedAt ?? 0) - (left?.updatedAt ?? 0))
      const liveTargets = []
      const coldTargets = []
      for (const item of sortedItems) {
        if (!item?.sessionId || item.blank === true) continue
        itemById.set(item.sessionId, item)
        if (targetSet.has(item.sessionId)) continue
        targetSet.add(item.sessionId)
        if (isLive(item, item.sessionId)) liveTargets.push(item.sessionId)
        else coldTargets.push(item.sessionId)
      }
      targetOrder.push(...liveTargets, ...coldTargets)
      for (const sessionId of owners.keys()) {
        if (targetSet.has(sessionId)) continue
        targetSet.add(sessionId)
        targetOrder.push(sessionId)
      }

      const existingMarks = book.marks()
      if (!signal.aborted && listSucceeded && (typeof persistence?.list !== 'function' || persistenceSucceeded)) {
        const staleMarks = []
        for (const sessionId of existingMarks.keys()) {
          if (targetSet.has(sessionId)) continue
          if (persistenceSucceeded && persistedIds.has(sessionId)) continue
          if (liveSessions?.get?.(sessionId) !== undefined) continue
          staleMarks.push(sessionId)
          unreadable.delete(sessionId)
          corruptRevisions.delete(sessionId)
        }
        if (staleMarks.length > 0) book.pruneMarks(staleMarks)
      }

      const pending = []
      const backfill = []
      let sliceStart = performance.now()
      for (const sessionId of targetOrder) {
        if (disposed || book !== ledger || signal.aborted) break
        if (performance.now() - sliceStart >= scanSliceMs) {
          await yieldToEventLoop()
          sliceStart = performance.now()
          if (disposed || book !== ledger || signal.aborted) break
        }
        const item = itemById.get(sessionId)
        const address = item !== undefined ? addressOf(item) : { kind: 'session', sessionId }
        if (address === undefined) continue
        const asOfSeq = listedCursor(item)
        const seal = sealOf(sessionId, item)
        const mark = existingMarks.get(sessionId)
        const stateHit = cacheState(mark, asOfSeq, seal)
        if (stateHit === 'hit') continue
        if (stateHit === 'backfill') {
          backfill.push([sessionId, { ...mark, ...sealFields(seal) }])
          continue
        }
        if (seal?.revision !== null && seal?.revision !== undefined && corruptRevisions.get(sessionId) === seal.revision) {
          continue
        }
        pending.push({ sessionId, address, asOfSeq, seal, mark })
      }
      if (disposed || book !== ledger) return
      if (backfill.length > 0) book.backfillMarks(backfill)

      let cut = 0
      const failed = []
      const pendingCommits = []
      let lastFlushAt = performance.now()
      const flushCommits = () => {
        if (disposed || book !== ledger || pendingCommits.length === 0) return
        const batch = pendingCommits.splice(0)
        book.commitBatch(batch)
        lastFlushAt = performance.now()
      }
      const enqueueCommit = (entry) => {
        pendingCommits.push(entry)
      }
      const maybeFlushCommits = () => {
        if (pendingCommits.length >= COMMIT_BATCH_SIZE || performance.now() - lastFlushAt >= COMMIT_BATCH_MS) {
          flushCommits()
        }
      }
      try {
        await eachLimited(pending, scanParallel, async ({ sessionId, address, asOfSeq, seal, mark }) => {
          if (disposed || book !== ledger) return
          if (signal.aborted) {
            cut += 1
            return
          }
          try {
            await scanSession(book, address, asOfSeq, seal, signal, mark, enqueueCommit)
            if (disposed || book !== ledger) return
            unreadable.delete(sessionId)
            corruptRevisions.delete(sessionId)
          } catch (error) {
            if (disposed || book !== ledger) return
            // The scan timeout cancels the reads still open. Those Sessions are not broken,
            // so they are counted with the ones it never reached, not remembered as unreadable.
            if (signal.aborted) {
              cut += 1
              return
            }
            if (isNotFoundError(error)) {
              book.deleteMark(sessionId)
              unreadable.delete(sessionId)
              corruptRevisions.delete(sessionId)
              return
            }
            if (address.kind === 'subagent' && error?.code === 'subagent/catalog-diagnostic' && error.details?.reason === 'unsupported') return
            if (isCorruptError(error) && seal?.revision) rememberCorruptRevision(sessionId, seal.revision)
            if (unreadable.has(sessionId)) return
            rememberUnreadable(sessionId)
            failed.push([sessionId, error])
            return
          }
          maybeFlushCommits()
        }, scanSliceMs)
      } finally {
        flushCommits()
      }
      if (disposed || book !== ledger) return
      // One line for the whole scan, not one per Session it could not read.
      const missed = failed.length + cut
      if (missed > 0) {
        rt.warn('ds-bot: usage could not read %d Session%s%s%s', missed, missed === 1 ? '' : 's',
          cut > 0 ? ' before the scan ran out of time' : '',
          failed.length > 0 ? `: ${failed.map(([sessionId]) => sessionId).join(', ')} (first error: ${failed[0][1]})` : '')
      }
      book.checkpoint?.({ truncate: true })
    })().finally(() => {
      if (!disposed) scannedAt = Date.now()
      if (scanAbort === abort) scanAbort = undefined
      scanning = undefined
    })
    scanning = job
    return job
  }

  // Tokens per hour, owner, model, and use, for the browser to sum by day, week, or month.
  async function usageView({ timeZone } = {}) {
    if (!disposed) {
      const job = scan().catch(error => rt.warn('ds-bot: usage scan failed: %s', error))
      let timer
      await Promise.race([job, new Promise((resolve) => { timer = setTimeout(resolve, viewWaitMs) })])
      clearTimeout(timer)
    }
    const opened = disposed ? memoryLedger() : await openLedger()
    const book = (disposed || opened !== ledger) ? memoryLedger() : opened
    const stored = book.owners()
    const live = liveOwners(listed, stored)
    const hourOf = hourKeys(typeof timeZone === 'string' ? timeZone : undefined)
    // A deleted Bot or group keeps the name it had when its calls were last read.
    const describe = (key, name) => {
      if (key === 'other') return { key, kind: 'other' }
      if (key.startsWith('room:')) {
        const id = key.slice('room:'.length)
        const room = rt.roomOf(id)
        return { key, kind: 'room', id, name: room?.name ?? name, ...(room ? {} : { deleted: true }) }
      }
      if (key.startsWith('agent:')) {
        const id = key.slice('agent:'.length)
        const agent = rt.own(state.agents, id)
        return { key, kind: 'agent', id, name: agent?.name ?? name, ...(agent ? {} : { deleted: true }) }
      }
      const bot = rt.botOf(key)
      return { key, kind: 'bot', id: key, name: bot?.name ?? name, ...(bot ? {} : { deleted: true }) }
    }
    const owners = []
    const ownerIndex = new Map()
    const ownerOf = (sessionId) => {
      const found = live.get(sessionId) ?? stored.get(sessionId)
      const key = found?.owner ?? 'other'
      if (!ownerIndex.has(key)) {
        ownerIndex.set(key, owners.length)
        owners.push(describe(key, found?.name ?? ''))
      }
      return ownerIndex.get(key)
    }
    const catalog = rt.cachedCatalog()
    const models = []
    const modelIndex = new Map()
    const modelOf = (provider, model) => {
      const key = `${provider}/${model}`
      if (!modelIndex.has(key)) {
        modelIndex.set(key, models.length)
        const entry = catalog.find(item => item.ref === key)
        models.push({ key, provider, model, name: entry?.name ?? model, ...(entry?.providerName ? { providerName: entry.providerName } : {}) })
      }
      return modelIndex.get(key)
    }
    const kinds = []
    const kindIndex = new Map()
    const kindOf = (kind) => {
      if (!kindIndex.has(kind)) {
        kindIndex.set(kind, kinds.length)
        kinds.push(kind)
      }
      return kindIndex.get(kind)
    }
    const groupSessions = inGroup()
    const buckets = new Map()
    const storedKinds = book.kinds()
    for (const group of book.groups()) {
      const kind = group.kind === 'turn' ? (groupSessions.has(group.session) || storedKinds.get(group.session) === 'group' ? 'group' : 'chat') : group.kind
      const row = [hourOf(group.slot * SLOT_MS), ownerOf(group.session), modelOf(group.provider, group.model), kindOf(kind)]
      const id = row.join('\n')
      const bucket = buckets.get(id) ?? [...row, 0, 0, 0, 0, 0]
      bucket[4] += group.input
      bucket[5] += group.cacheRead
      bucket[6] += group.cacheWrite
      bucket[7] += group.output
      bucket[8] += group.calls
      buckets.set(id, bucket)
    }
    return {
      owners,
      models,
      kinds,
      // [hour, owner, model, kind, input, cacheRead, cacheWrite, output, calls]
      rows: [...buckets.values()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
      now: hourOf(Date.now()),
      scanning: scanning !== undefined,
    }
  }

  // DS Bot tags the requests it makes outside a Session with the Session they serve.
  const tags = new WeakMap()
  const tagUsage = (messages, tag) => {
    if (messages !== null && typeof messages === 'object') tags.set(messages, tag)
    return messages
  }
  const carryUsageTag = (from, to) => {
    const tag = from !== null && typeof from === 'object' ? tags.get(from) : undefined
    if (tag !== undefined) tagUsage(to, tag)
  }
  // DS Bot's own requests name the Session they serve, as some routes require, so
  // `sessionId` alone does not make a request that Session's own round; the tag does.
  const ownRequest = options => tags.has(options?.messages)
  // Owner and group use are journaled with the call itself: a Bot or room that
  // is deleted before the first scan still leaves its calls under its own name.
  const journaled = new Map()
  const rememberJournaled = (sessionId, entry) => {
    if (journaled.has(sessionId)) journaled.delete(sessionId)
    else if (journaled.size >= JOURNALED_MAX) journaled.delete(journaled.keys().next().value)
    journaled.set(sessionId, entry)
  }
  const journal = (book, sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const rev = state.revision ?? 0
    const cached = journaled.get(sessionId)
    if (cached !== undefined && cached.rev === rev && cached.listedVersion === listedVersion) return
    let owner = liveOwners(listed).get(sessionId)
    if (owner === undefined && listed.some(item => item.sessionId === sessionId)) {
      owner = liveOwners(listed, book.owners()).get(sessionId)
    }
    let stamp = cached?.stamp
    if (owner !== undefined && owner.name !== '') {
      const nextStamp = `${owner.owner}\n${owner.name}`
      if (stamp !== nextStamp) {
        stamp = nextStamp
        book.setOwner(sessionId, owner)
      }
    }
    let group = cached?.group === true
    if (!group && inGroup().has(sessionId)) {
      group = true
      book.setKind(sessionId, 'group')
    }
    rememberJournaled(sessionId, { rev, listedVersion, stamp, group })
  }
  // Plain Session requests skip the meter, so every caller notes its Session
  // here. The journal needs the team state and the ledger; both load behind
  // the request, and `journaled` keeps the repeat calls from writing again.
  const noteSession = (sessionId) => {
    if (disposed || typeof sessionId !== 'string' || sessionId === '') return
    const cached = journaled.get(sessionId)
    if (ledger !== undefined && rt.hasLoaded?.() !== false && cached !== undefined && cached.rev === (state.revision ?? 0) && cached.listedVersion === listedVersion) return
    void (async () => {
      await rt.load()
      if (disposed) return
      const book = ledger ?? await openLedger().catch(() => undefined)
      if (disposed || book === undefined) return
      try { journal(book, sessionId) } catch (error) { rt.warn('ds-bot: usage could not journal %s: %s', sessionId, error) }
    })()
  }
  let liveWritesSinceCheckpoint = 0
  function record({ sessionId, kind, provider, model, usage }) {
    if (disposed) return
    noteSession(sessionId)
    const row = { key: `live:${randomUUID()}`, session: sessionId ?? '', time: Date.now(), provider: provider ?? '', model: model ?? '', kind, ...tokensOf(usage) }
    if (ledger !== undefined) {
      try {
        ledger.add(row)
        liveWritesSinceCheckpoint += 1
        if (liveWritesSinceCheckpoint >= WAL_CHECKPOINT_WRITES) {
          liveWritesSinceCheckpoint = 0
          ledger.checkpoint?.()
        }
      } catch (error) { rt.warn('ds-bot: usage could not record a call: %s', error) }
      return
    }
    early.push(row)
    void openLedger().catch(() => {})
  }

  // A request listener that rewrites a request starts it over, so the same usage chunk
  // can pass here twice; it counts once.
  const counted = new WeakSet()
  // Handoff notes and steward decisions keep their own wire `purpose` so gateways
  // that intercept compaction checkpoints never reject them (#2884), while still
  // metering under `'compaction'` ("Compaction and handoff") without tagging
  // conversation-faithful notes as `ownRequest` (which would bypass `images.js`).
  const meterKindOf = (tag, purpose) => (
    tag?.kind ?? (purpose === 'handoff' || purpose === 'steward' ? 'compaction' : (purpose ?? 'other'))
  )
  // A Session's own requests are in its log; every other request is metered here.
  // This is the last `llm/stream` listener, so a Session request seen here carries
  // every hook's rewrite (only the adapter's own projection follows): its prompt
  // prefix is noted for cache-retention evidence.
  ctx.on('llm/stream', (options, next) => {
    if (disposed) return next()
    const tag = tags.get(options.messages)
    const logicalSessionId = rt.originalSessionId?.(options) ?? options.sessionId
    if (tag === undefined && logicalSessionId !== undefined && options.purpose === undefined) {
      noteSession(logicalSessionId)
      idleUnloadedSessions.delete(logicalSessionId)
      const liveSeq = serviceOf(ctx, 'sessions')?.get?.(logicalSessionId)?.seq
      noteSentRequest(
        logicalSessionId,
        options,
        liveSeq !== undefined ? { atSeq: liveSeq, owner: sendOwner } : { owner: sendOwner },
      )
      return next()
    }
    return (async function* meter() {
      let usage
      let flushed = false
      const entry = {
        flush(target) {
          if (flushed || usage === undefined) return
          flushed = true
          const row = {
            key: `live:${randomUUID()}`,
            session: tag?.sessionId ?? logicalSessionId ?? '',
            time: Date.now(),
            provider: options.provider ?? '',
            model: options.model ?? '',
            kind: meterKindOf(tag, options.purpose),
            ...tokensOf(usage),
          }
          try { target.add(row) } catch (error) { rt.warn('ds-bot: usage could not record a call: %s', error) }
        },
      }
      activeMeters.add(entry)
      try {
        for await (const chunk of next()) {
          if (chunk?.type === 'usage' && chunk.usage && typeof chunk === 'object' && !counted.has(chunk)) {
            counted.add(chunk)
            usage = chunk.usage
          }
          yield chunk
        }
      } finally {
        activeMeters.delete(entry)
        if (!flushed && usage !== undefined) {
          flushed = true
          record({ sessionId: tag?.sessionId ?? logicalSessionId, kind: meterKindOf(tag, options.purpose), provider: options.provider, model: options.model, usage })
        }
      }
    })()
  })

  // Incrementally sync each completed turn into usage.sqlite so live views and
  // diagnostics are not skewed by real-time `memory` rows waiting on a manual scan.
  const scheduleTurnSync = (sessionId) => {
    if (disposed || rt.readOnly?.() !== undefined || typeof sessionId !== 'string' || sessionId === '') return
    const hasReader = typeof optionalService('sessionQuery')?.observeSession === 'function'
      || (typeof ctx.sessionController?.projections === 'function' && typeof ctx.sessionController?.page === 'function')
    if (!hasReader) return
    if (unreadable.has(sessionId)) return
    if (turnSyncing.has(sessionId)) {
      turnSyncPending.add(sessionId)
      return
    }
    const existing = turnSyncTimers.get(sessionId)
    if (existing !== undefined) clearTimeout(existing)
    const run = async () => {
      turnSyncTimers.delete(sessionId)
      if (disposed || rt.readOnly?.() !== undefined || scanning !== undefined || unreadable.has(sessionId)) return
      if (turnSyncing.has(sessionId)) {
        turnSyncPending.add(sessionId)
        return
      }
      turnSyncing.add(sessionId)
      try {
        await rt.load()
        if (disposed || rt.readOnly?.() !== undefined || scanning !== undefined) return
        const book = await openLedger().catch(() => undefined)
        if (disposed || rt.readOnly?.() !== undefined || scanning !== undefined || book === undefined || book !== ledger) return
        try { journal(book, sessionId) } catch { /* best-effort owner journaling */ }
        const signal = AbortSignal.any([AbortSignal.timeout(PAGE_TIMEOUT_MS), turnSyncAbort.signal])
        await scanSession(book, { kind: 'session', sessionId }, undefined, undefined, signal)
      } catch {
        // Transient read/lock race while the session flushes; the next turn or full scan catches up.
      } finally {
        turnSyncing.delete(sessionId)
        if (!disposed && turnSyncPending.delete(sessionId)) scheduleTurnSync(sessionId)
      }
    }
    const timer = setTimeout(() => { void run() }, turnSyncDelayMs)
    timer.unref?.()
    turnSyncTimers.set(sessionId, timer)
  }
  ctx.on?.('session/event', (session, event) => {
    if (typeof session?.id !== 'string' || session.id === '') return
    // When a step or turn ends, every request it sent has either logged its answer
    // (the answer consumed its noted send) or settled without one; reclaim the
    // pending prefix digests of those failed requests at once instead of letting
    // them sit in memory until some later answer happens to arrive. Settlement
    // follows the causal step lifecycle, not the wall clock, so a stepped-back
    // clock cannot strand a send stamped in the future.
    if (event?.type === 'step/end' || event?.type === 'turn/end') {
      settleSentRequests(session.id, event.time)
    }
    if (event?.type !== 'turn/end') return
    if (session.origin === 'subagent' || session.header?.origin === 'subagent') return
    scheduleTurnSync(session.id)
  })

  // Pending request digests leave with a Session that no longer answers in memory.
  // How much of the tiny evidence goes with it depends on why it left: only a
  // recoverable idle unload (which fires `onSessionReleased('idle-unload')` before
  // `handle.dispose()`) or an Agent restart under a still-live Session preserves the
  // answered baseline across reload; ordinary `session/disposed`, archiving, deletion,
  // retirement, and part replacement release the entire entry.
  rt.onSessionReleased?.((sessionId, { reason } = {}) => {
    if (reason === 'idle-unload') {
      trackBounded(idleUnloadedSessions, sessionId)
      clearPendingSentRequests(sessionId)
    } else {
      idleUnloadedSessions.delete(sessionId)
      releaseSentRequests(sessionId)
    }
  })
  ctx.on?.('session-manager/session-deleted', ({ sessionId } = {}) => {
    idleUnloadedSessions.delete(sessionId)
    releaseSentRequests(sessionId)
  })
  ctx.on?.('session/disposed', (session) => {
    const id = session?.id
    if (typeof id !== 'string' || id === '') return
    if (idleUnloadedSessions.delete(id)) {
      clearPendingSentRequests(id)
    } else {
      releaseSentRequests(id)
    }
  })
  ctx.on?.('agent/disposed', ({ agent } = {}) => {
    const id = agent?.id ?? agent?.session?.id
    if (typeof id !== 'string' || id === '') return
    const liveSession = serviceOf(ctx, 'sessions')?.get?.(id) !== undefined
    if (idleUnloadedSessions.has(id) || liveSession) {
      clearPendingSentRequests(id)
    } else {
      releaseSentRequests(id)
    }
  })

  // Read-only per-session/provider totals for one UTC calendar day, omitting model
  // names so anonymous telemetry can aggregate coarse provider traffic safely.
  async function usageDayRows(dayUtc) {
    if (disposed || typeof dayUtc !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dayUtc)) return []
    const startMs = Date.parse(`${dayUtc}T00:00:00Z`)
    if (!Number.isFinite(startMs)) return []
    const startSlot = Math.floor(startMs / SLOT_MS)
    const endSlot = startSlot + Math.round(86_400_000 / SLOT_MS)
    let book
    try {
      const opened = await openLedger()
      if (disposed || opened !== ledger) return []
      book = opened
    } catch {
      return []
    }
    const stored = book.owners()
    const live = liveOwners(listed, stored)
    const rows = book.groupsInSlots(startSlot, endSlot)
    return rows.map((row) => {
      const found = live.get(row.session) ?? stored.get(row.session)
      return {
        session: row.session,
        owner: found?.owner ?? '',
        provider: row.provider,
        input: row.input,
        cacheRead: row.cacheRead,
        cacheWrite: row.cacheWrite,
        output: row.output,
        calls: row.calls,
      }
    })
  }

  // A request DS Bot makes of a local agent CLI outside the model stream.
  const recordUsage = entry => record(entry)
  const checkpointUsageLedger = opts => (disposed ? undefined : ledger?.checkpoint?.(opts))
  Object.assign(rt, { usageView, usageDayRows, tagUsage, carryUsageTag, ownRequest, recordUsage, checkpointUsageLedger })
}
