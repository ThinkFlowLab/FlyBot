// Unified Run coordinator for the external API:
// Maps external `/v1` Runs directly onto `rt.coordDb` (`works(api_run_id)` + `waits` +
// `api_idempotency_key`), without maintaining a duplicate `api-runs.json` state machine,
// duplicate session/room/task index maps, or polling timers.
//   queued -> running -> waiting_human -> running -> completed | stopped | failed
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { validateViewAnswer } from '../../deep-view/core.js'
import { HANDOFF_ACK, REPLY_KIND } from '../constants.js'
import { viewReply } from '../parts.js'
import { textOf } from '../text.js'
import { resolveLogicalSession } from '../threads.js'
import { turnFailure } from '../turns.js'
import { usageChunk } from '../usage.js'
import { sanitizeRunError } from './routes.js'

const EXECUTING_WORK_STATUSES = new Set(['running', 'stopping'])

const EVENT_BUFFER_MAX = 400
const IDEMPOTENCY_MAX_LEN = 200
const TERMINAL_STATUSES = new Set(['completed', 'stopped', 'failed'])
const COMPOSER_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const isTerminal = status => TERMINAL_STATUSES.has(status)
const newRunId = () => `run_${randomBytes(6).toString('hex')}`

// Pure format validation of Idempotency-Key. It is side-effect-free, so it
// runs BEFORE the streaming SSE lease is acquired: a malformed key must
// always surface as its own 400 even when every SSE slot is occupied, never
// as the capacity 429. The replay/conflict lookup itself stays behind the
// lease because it is part of dispatch.
function assertValidIdempotencyKey(idempotencyKey) {
  if (idempotencyKey === undefined || idempotencyKey === null || idempotencyKey === '') return
  if (String(idempotencyKey).trim().length > IDEMPOTENCY_MAX_LEN) {
    throw Object.assign(new Error(`Idempotency-Key must be at most ${IDEMPOTENCY_MAX_LEN} characters`), { status: 400, code: 'api/invalid' })
  }
}
const newFileRef = () => `file_${randomBytes(8).toString('hex')}`
const workIdOf = runId => `api:${runId}`

function toIso(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

function fingerprintOf(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

function outcomeOfRunStatus(status) {
  if (status === 'completed') return 'done'
  if (status === 'failed') return 'failed'
  return 'stopped'
}

export function createRunCoordinator(rt, auth) {
  const { ctx, state } = rt

  // Live in-memory handles for active/tailing SSE runs, request matching, file refs, and UI badges.
  const active = new Map() // runId -> LiveTracker
  const byRequestId = new Map() // requestId -> runId
  const inflightIdem = new Map() // scopedIdemKey -> { fingerprint, record }
  const pendingGroupLaunches = new Set() // trackers waiting for a busy room to become idle
  let pendingLaunchTimer = null
  const files = new Map() // fileRef -> { kind, sessionId, botId, roomId, seq, index, attachmentId, name, mime, size }

  // Fallback in-memory stores used ONLY when `rt.coordDb` is unavailable (e.g. isolated unit tests).
  const memRuns = new Map()
  const memIdem = new Map()

  // API-originated user messages, keyed by sessionId -> { [seq]: tokenName }, for chat UI badges.
  const apiVia = new Map()
  let reconciled = false
  let disposed = false

  const writes = () => rt.readOnly?.() === undefined
  const readableDb = () => (typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : (rt.coordDb && !rt.coordDb.isClosed?.() ? rt.coordDb : null))
  const writableDb = () => (writes() && rt.coordDb && !rt.coordDb.readonly && !rt.coordDb.isClosed?.() ? rt.coordDb : null)

  function serializeMeta(record, extra = {}) {
    return {
      runId: record.runId,
      tokenId: record.tokenId,
      tokenName: record.tokenName,
      target: record.target,
      mode: record.mode,
      runStatus: record.status,
      createdAtMs: record.createdAtMs,
      startedAtMs: record.startedAtMs,
      finishedAtMs: record.finishedAtMs,
      sessionId: record.sessionId,
      partId: record.partId,
      taskId: record.taskId,
      output: record.output,
      pendingAction: record.pendingAction,
      usage: record.usage,
      error: record.error,
      ...(record.requestId ? { requestId: record.requestId } : {}),
      ...(record.idempotencyFingerprint !== undefined ? { idempotencyFingerprint: record.idempotencyFingerprint } : {}),
      ...extra,
    }
  }

  function recordFromWork(work) {
    if (!work || !work.apiRunId) return undefined
    const live = active.get(work.apiRunId)
    if (live !== undefined) return live.run
    const meta = work.apiMeta && typeof work.apiMeta === 'object' ? work.apiMeta : {}
    let status = meta.runStatus
    if (work.status === 'done') status = 'completed'
    else if (work.status === 'failed') status = 'failed'
    else if (work.status === 'stopped') status = 'stopped'
    else if (work.status === 'needs_verification' || work.status === 'paused') status = 'needs_verification'
    else if (typeof status !== 'string') status = 'queued'
    return {
      runId: work.apiRunId,
      tokenId: meta.tokenId ?? null,
      tokenName: meta.tokenName ?? null,
      target: meta.target ?? {
        kind: work.roomId ? 'group' : 'bot',
        id: work.roomId ?? work.botId ?? '',
        name: work.title ?? '',
      },
      mode: meta.mode ?? 'chat',
      status,
      createdAtMs: typeof meta.createdAtMs === 'number' ? meta.createdAtMs : work.createdAt,
      startedAtMs: typeof meta.startedAtMs === 'number' ? meta.startedAtMs : work.startedAt,
      finishedAtMs: typeof meta.finishedAtMs === 'number' ? meta.finishedAtMs : work.finishedAt,
      sessionId: meta.sessionId ?? work.sessionId ?? null,
      partId: meta.partId ?? meta.sessionId ?? work.sessionId ?? null,
      taskId: meta.taskId ?? null,
      output: meta.output ?? { text: work.resultSummary ?? '', truncated: false, fullFileRef: null, messages: [], deliverables: [] },
      pendingAction: isTerminal(status) ? null : (meta.pendingAction ?? null),
      usage: meta.usage ?? { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, calls: 0 },
      error: meta.error ?? work.error ?? null,
      ...(meta.requestId ? { requestId: meta.requestId } : {}),
      ...(meta.idempotencyFingerprint !== undefined ? { idempotencyFingerprint: meta.idempotencyFingerprint } : {}),
    }
  }

  function persistCreateWork(record, { idempotencyKey = null, idempotencyFingerprint, inputText = '', attachmentCount = 0 } = {}) {
    if (idempotencyFingerprint !== undefined) record.idempotencyFingerprint = idempotencyFingerprint
    const db = writableDb()
    if (!db) {
      memRuns.set(record.runId, record)
      if (idempotencyKey) memIdem.set(idempotencyKey, { fingerprint: idempotencyFingerprint, runId: record.runId, createdAt: record.createdAtMs })
      return
    }
    const wid = workIdOf(record.runId)
    db.transaction(() => {
      const existing = db.getWork(wid)
      if (existing !== undefined) {
        db.updateApiMeta(wid, serializeMeta(record))
        return
      }
      // Persist the API work, its Idempotency-Key, and its initial request input atomically
      // BEFORE any side-effecting dispatch (`startTask` / `sendUser` / group launch) so a
      // crash in between never drops the Run or permits duplicate execution on client retry.
      db.createWork({
        workId: wid,
        kind: record.target.kind === 'group' ? 'room_work' : 'task',
        botId: record.target.kind === 'bot' ? record.target.id : `group:${record.target.id}`,
        roomId: record.target.kind === 'group' ? record.target.id : null,
        sessionId: null,
        logicalAddress: wid,
        status: 'idle',
        originKind: 'api',
        apiRunId: record.runId,
        apiIdempotencyKey: idempotencyKey,
        apiMeta: serializeMeta(record),
        title: record.target.name || record.runId,
      })
      if (inputText !== '' || attachmentCount > 0) {
        db.receiveMessage({
          workId: wid,
          kind: 'request',
          dedupKey: `api-input:${record.runId}`,
          senderAddress: `api:${record.tokenId ?? 'unknown'}`,
          bodyPreview: inputText.slice(0, 400),
          payload: { text: inputText, attachmentCount },
          dshIdempotencyKey: `api:${record.tokenId ?? 'unknown'}:${record.runId}`,
          wake: false,
        })
      }
    })
  }

  function syncWorkMeta(record) {
    const db = writableDb()
    if (!db) {
      memRuns.set(record.runId, record)
      return
    }
    const wid = workIdOf(record.runId)
    try {
      if (db.getWork(wid) !== undefined) {
        db.updateApiMeta(wid, serializeMeta(record))
      }
    } catch { /* best-effort */ }
  }

  function settlePersistedWork(record) {
    const db = writableDb()
    if (!db) {
      memRuns.set(record.runId, record)
      return
    }
    const wid = workIdOf(record.runId)
    try {
      db.transaction(() => {
        if (db.getWork(wid) === undefined) {
          db.createWork({
            workId: wid,
            kind: record.target.kind === 'group' ? 'room_work' : 'task',
            botId: record.target.kind === 'bot' ? record.target.id : `group:${record.target.id}`,
            roomId: record.target.kind === 'group' ? record.target.id : null,
            sessionId: null,
            logicalAddress: wid,
            status: 'idle',
            originKind: 'api',
            apiRunId: record.runId,
            apiIdempotencyKey: null,
            apiMeta: serializeMeta(record),
            title: record.target.name || record.runId,
          })
        } else {
          db.updateApiMeta(wid, serializeMeta(record))
        }
        db.settleWork({
          workId: wid,
          outcome: outcomeOfRunStatus(record.status),
          force: true,
          summary: record.output?.text ? record.output.text.slice(0, 500) : null,
          error: record.error,
        })
      })
    } catch (error) {
      rt.warn?.('ds-bot: failed to settle API run %s: %s', record.runId, error?.message ?? error)
    }
  }

  function loadRunRecord(runId) {
    if (!reconciled) reconcileInterruptedApiRuns()
    const id = String(runId ?? '')
    const live = active.get(id)
    if (live !== undefined) return live.run
    const db = readableDb()
    if (db) {
      try {
        const work = db.getWorkByApiRunId(id)
        if (work !== undefined) return recordFromWork(work)
      } catch { /* fall through */ }
    }
    return memRuns.get(id)
  }

  function listAllRunRecords() {
    if (!reconciled) reconcileInterruptedApiRuns()
    const byId = new Map()
    const db = readableDb()
    if (db) {
      try {
        const works = db.listWorks({ limit: 1_000 })
        for (const work of works) {
          if (work.apiRunId === null) continue
          const rec = recordFromWork(work)
          if (rec !== undefined) byId.set(rec.runId, rec)
        }
      } catch { /* fall through */ }
    }
    for (const [id, rec] of memRuns) {
      if (!byId.has(id)) byId.set(id, rec)
    }
    for (const [id, tracker] of active) {
      byId.set(id, tracker.run)
    }
    return [...byId.values()]
  }

  // One-time idempotent migration of legacy `api-runs.json` into `rt.coordDb`, followed
  // by settling any in-flight API runs left over from a previous host process.
  function migrateLegacyApiRuns() {
    const legacyPath = join(rt.home, 'api-runs.json')
    if (!existsSync(legacyPath)) return
    let saved
    try { saved = JSON.parse(readFileSync(legacyPath, 'utf8')) } catch { return }
    if (!saved || typeof saved !== 'object') return
    const idemByRun = new Map()
    if (Array.isArray(saved.idempotency)) {
      for (const pair of saved.idempotency) {
        if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[1] && typeof pair[1].runId === 'string') {
          idemByRun.set(pair[1].runId, { key: pair[0], fingerprint: pair[1].fingerprint })
        }
      }
    }
    const now = Date.now()
    const restartErr = { code: 'api/host-restarted', message: 'Host restarted before the run completed' }
    if (Array.isArray(saved.runs)) {
      for (const item of saved.runs) {
        if (!item || typeof item.runId !== 'string') continue
        let status = item.status ?? 'stopped'
        let finishedAtMs = typeof item.finishedAtMs === 'number' ? item.finishedAtMs : (item.finishedAt ? Date.parse(item.finishedAt) : null)
        let error = item.error ?? null
        if (!isTerminal(status)) {
          status = 'stopped'
          finishedAtMs = now
          error = restartErr
        }
        const idem = idemByRun.get(item.runId)
        const rec = {
          runId: item.runId,
          tokenId: item.tokenId ?? null,
          tokenName: item.tokenName ?? null,
          target: item.target ?? { kind: 'bot', id: '', name: '' },
          mode: item.mode ?? 'chat',
          status,
          createdAtMs: typeof item.createdAtMs === 'number' ? item.createdAtMs : (Date.parse(item.createdAt) || now),
          startedAtMs: typeof item.startedAtMs === 'number' ? item.startedAtMs : (item.startedAt ? Date.parse(item.startedAt) : null),
          finishedAtMs,
          sessionId: item.sessionId ?? null,
          partId: item.partId ?? null,
          taskId: item.taskId ?? null,
          output: item.output ?? { text: '', truncated: false, fullFileRef: null, messages: [], deliverables: [] },
          pendingAction: null,
          usage: item.usage ?? { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, calls: 0 },
          error,
          ...(idem?.fingerprint !== undefined ? { idempotencyFingerprint: idem.fingerprint } : {}),
        }
        persistCreateWork(rec, { idempotencyKey: idem?.key ?? null, idempotencyFingerprint: idem?.fingerprint })
        settlePersistedWork(rec)
      }
    }
    if (writes()) {
      try { renameSync(legacyPath, `${legacyPath}.migrated`) } catch { /* best-effort */ }
    }
  }

  let asyncReconciled = false

  function findLinkedTaskWork(db, rec) {
    if (rec.mode !== 'task') return undefined
    const works = db.listWorks({ limit: 1_000 })
    return works.find(w => w.apiRunId === null && (
      w.meta?.apiRunId === rec.runId
      || (rec.taskId && w.meta?.taskId === rec.taskId)
    ))
  }

  function applyLinkedTaskState(db, apiWork, rec, linked, now) {
    const restartErr = { code: 'api/host-restarted', message: 'Host restarted before the run completed' }
    if (!linked) {
      rec.status = 'stopped'
      rec.finishedAtMs = now
      rec.pendingAction = null
      rec.error = restartErr
      db.updateApiMeta(apiWork.workId, serializeMeta(rec))
      db.settleWork({ workId: apiWork.workId, outcome: 'stopped', force: true, error: restartErr })
      return
    }
    rec.taskId = linked.meta?.taskId ?? rec.taskId
    rec.sessionId = linked.sessionId ?? rec.sessionId
    rec.partId = rec.sessionId
    if (linked.status === 'done') {
      rec.status = 'completed'
      rec.finishedAtMs = linked.finishedAt ?? now
      rec.pendingAction = null
      rec.error = null
      if (linked.resultSummary && !rec.output.text) rec.output.text = linked.resultSummary
      db.updateApiMeta(apiWork.workId, serializeMeta(rec))
      db.settleWork({ workId: apiWork.workId, outcome: 'done', force: true, summary: rec.output.text.slice(0, 500) || null })
      return
    }
    if (linked.status === 'failed') {
      rec.status = 'failed'
      rec.finishedAtMs = linked.finishedAt ?? now
      rec.pendingAction = null
      rec.error = linked.error ?? { code: 'task/failed', message: 'Linked background task failed' }
      db.updateApiMeta(apiWork.workId, serializeMeta(rec))
      db.settleWork({ workId: apiWork.workId, outcome: 'failed', force: true, error: rec.error })
      return
    }
    if (linked.status === 'stopped') {
      rec.status = 'stopped'
      rec.finishedAtMs = linked.finishedAt ?? now
      rec.pendingAction = null
      rec.error = linked.error ?? restartErr
      db.updateApiMeta(apiWork.workId, serializeMeta(rec))
      db.settleWork({ workId: apiWork.workId, outcome: 'stopped', force: true, error: rec.error })
      return
    }
    // Linked task is STILL active in coordination.sqlite (queued / running / waiting / paused / needs_verification):
    // NEVER falsely claim the API Run stopped.
    rec.status = (linked.status === 'paused' || linked.status === 'needs_verification') ? 'needs_verification' : 'running'
    rec.error = linked.status === 'needs_verification'
      ? { code: 'api/needs-verification', message: `Linked background task needs verification (${linked.pauseReason ?? 'interrupted'})` }
      : null
    db.updateApiMeta(apiWork.workId, serializeMeta(rec))
    if (linked.status === 'needs_verification') {
      db.pauseWork(apiWork.workId, {
        status: 'needs_verification',
        reason: linked.pauseReason ?? 'linked_task_needs_verification',
        detail: { linkedWorkId: linked.workId },
      })
    }
  }

  // Synchronous startup reconciliation:
  // - Task-mode API Runs reconcile honestly against their linked task work in `coordination.sqlite`
  //   (preserving live/completed/needs_verification state instead of blindly marking stopped).
  // - Chat/group API Runs with no D2 query hook fall back to `stopped(api/host-restarted)`;
  //   when D2 `rt.queryDeliveryStatus` is present, non-terminal chat Runs wait for async D2 check
  //   (showing `needs_verification` rather than falsely claiming `stopped`).
  function reconcileInterruptedApiRuns() {
    if (typeof rt.hasExistingCoordDb === 'function' && !rt.hasExistingCoordDb() && !existsSync(join(rt.home, 'api-runs.json'))) {
      return
    }
    let db
    try {
      db = writableDb()
    } catch (error) {
      rt.warn?.('ds-bot: skipping API run reconciliation (coordination database unavailable): %s', error?.message ?? error)
      return
    }
    if (!db) return
    reconciled = true
    migrateLegacyApiRuns()
    try {
      const stale = db.listWorks({ activeOnly: true, limit: 1_000 }).filter(w => w.apiRunId !== null && !active.has(w.apiRunId))
      if (stale.length === 0) return
      const now = Date.now()
      const err = { code: 'api/host-restarted', message: 'Host restarted before the run completed' }
      const hasD2 = typeof rt.queryDeliveryStatus === 'function'
      db.transaction(() => {
        for (const work of stale) {
          if (work.status === 'needs_verification' || work.status === 'paused') continue
          const rec = recordFromWork(work)
          if (!rec || isTerminal(rec.status)) continue
          if (rec.mode === 'task') {
            const linked = findLinkedTaskWork(db, rec)
            applyLinkedTaskState(db, work, rec, linked, now)
            continue
          }
          if (hasD2 && !asyncReconciled && rec.target.kind === 'bot' && rec.sessionId && rec.requestId) {
            // Defer final classification to async D2 verification rather than fabricating `stopped`.
            rec.status = 'needs_verification'
            rec.error = { code: 'api/needs-verification', message: 'Host restarted; verifying delivery status' }
            db.updateApiMeta(work.workId, serializeMeta(rec))
            continue
          }
          rec.status = 'stopped'
          rec.finishedAtMs = now
          rec.pendingAction = null
          rec.error = err
          db.updateApiMeta(work.workId, serializeMeta(rec))
          db.settleWork({ workId: work.workId, outcome: 'stopped', force: true, error: err })
        }
      })
    } catch { /* best-effort */ }
  }

  // Async startup reconciliation called from `resume.js` (`adoptLiveWork`):
  // Queries cold DSH D2 `queryDeliveryStatus` for interrupted chat-mode API Runs and refreshes
  // task-mode linkage so clients see honest final/needs_verification status instead of fake `stopped`.
  async function reconcileInterruptedApiRunsAsync() {
    if (typeof rt.hasExistingCoordDb === 'function' && !rt.hasExistingCoordDb() && !existsSync(join(rt.home, 'api-runs.json'))) {
      return
    }
    const db = writableDb()
    if (!db) return
    if (!reconciled) reconcileInterruptedApiRuns()
    asyncReconciled = true
    const stale = db.listWorks({ activeOnly: true, limit: 1_000 }).filter(w => w.apiRunId !== null && !active.has(w.apiRunId))
    const now = Date.now()
    const restartErr = { code: 'api/host-restarted', message: 'Host restarted before the run completed' }
    for (const work of stale) {
      const rec = recordFromWork(work)
      if (!rec || isTerminal(rec.status)) continue
      if (rec.mode === 'task') {
        db.transaction(() => {
          const fresh = db.getWork(work.workId)
          if (!fresh || fresh.status === 'done' || fresh.status === 'failed' || fresh.status === 'stopped') return
          const linked = findLinkedTaskWork(db, rec)
          applyLinkedTaskState(db, fresh, rec, linked, now)
        })
        continue
      }
      if (rec.target.kind === 'bot' && rec.sessionId && rec.requestId && typeof rt.queryDeliveryStatus === 'function') {
        let deliveryStatus
        try {
          deliveryStatus = await rt.queryDeliveryStatus(rec.sessionId, { idempotencyKey: rec.requestId })
        } catch (error) {
          const detailErr = { code: 'api/needs-verification', message: `Delivery status unreadable after restart: ${String(error?.message ?? error).slice(0, 240)}` }
          rec.status = 'needs_verification'
          rec.error = detailErr
          db.transaction(() => {
            db.updateApiMeta(work.workId, serializeMeta(rec))
            db.pauseWork(work.workId, { status: 'needs_verification', reason: 'delivery_status_unreadable', detail: { sessionId: rec.sessionId } })
          })
          continue
        }
        if (deliveryStatus?.status === 'completed' && deliveryStatus?.yielded !== true) {
          rec.status = 'completed'
          rec.finishedAtMs = now
          rec.pendingAction = null
          rec.error = null
          const text = String(deliveryStatus.assistantText ?? '').trim()
          if (text !== '' && !rec.output.text) rec.output.text = text
          db.transaction(() => {
            db.updateApiMeta(work.workId, serializeMeta(rec))
            db.settleWork({ workId: work.workId, outcome: 'done', force: true, summary: rec.output.text.slice(0, 500) || null })
          })
          continue
        }
        if (deliveryStatus?.status === 'failed') {
          rec.status = 'failed'
          rec.finishedAtMs = now
          rec.pendingAction = null
          rec.error = { code: 'bot/turn-failed', message: String(deliveryStatus.error ?? 'Turn failed before restart') }
          db.transaction(() => {
            db.updateApiMeta(work.workId, serializeMeta(rec))
            db.settleWork({ workId: work.workId, outcome: 'failed', force: true, error: rec.error })
          })
          continue
        }
        if (deliveryStatus?.status === 'not_found') {
          rec.status = 'stopped'
          rec.finishedAtMs = now
          rec.pendingAction = null
          rec.error = restartErr
          db.transaction(() => {
            db.updateApiMeta(work.workId, serializeMeta(rec))
            db.settleWork({ workId: work.workId, outcome: 'stopped', force: true, error: restartErr })
          })
          continue
        }
        // Consumed / interrupted / queued / running / yielded: NEVER falsely claim stopped.
        const reason = Array.isArray(deliveryStatus?.interruptedTools) && deliveryStatus.interruptedTools.length > 0
          ? 'interrupted_tools'
          : (deliveryStatus?.yielded === true ? 'yielded_before_restart' : 'interrupted_delivery')
        rec.status = 'needs_verification'
        rec.pendingAction = null
        rec.error = {
          code: 'api/needs-verification',
          message: `Run delivery requires verification after restart (${deliveryStatus?.status ?? 'unknown'})`,
        }
        db.transaction(() => {
          db.updateApiMeta(work.workId, serializeMeta(rec))
          db.pauseWork(work.workId, {
            status: 'needs_verification',
            reason,
            detail: {
              sessionId: rec.sessionId,
              deliveryStatus: deliveryStatus?.status ?? null,
              interruptedTools: deliveryStatus?.interruptedTools ?? [],
            },
          })
        })
        continue
      }
      rec.status = 'stopped'
      rec.finishedAtMs = now
      rec.pendingAction = null
      rec.error = restartErr
      db.transaction(() => {
        db.updateApiMeta(work.workId, serializeMeta(rec))
        db.settleWork({ workId: work.workId, outcome: 'stopped', force: true, error: restartErr })
      })
    }
  }

  function prepareApiGroupPrompt(requestId) {
    const tracker = active.get(byRequestId.get(requestId))
    if (tracker?.run.target.kind !== 'group') return undefined
    return sessionId => {
      if (disposed || isTerminal(tracker.run.status)) {
        throw Object.assign(new Error('Group run stopped before dispatch'), { code: 'api/cancelled' })
      }
      const room = rt.roomOf(tracker.run.target.id)
      if (room === undefined) throw Object.assign(new Error('Group not found'), { code: 'api/not-found' })
      if (rt.sessionOfRoom(room) !== sessionId || isRoomBusyForLaunch(room.id, sessionId, tracker)) return false
      tracker.dispatched = true
      tracker.dispatchSessionId = sessionId
      return true
    }
  }

  // A group can have unrelated work while this Run's prompt is queued. Only the
  // matching user/message starts attribution, even after submission to DSH.
  const tracksGroupWork = ({ run }) => run.target.kind === 'group' && run.startedAtMs !== null && !isTerminal(run.status)

  // Pre-relay orchestrator error attribution. A group Run fails with a pre-relay
  // orchestrator error ONLY when the errored turn is the very turn that consumed this
  // Run's prompt (or its post-switch continuation): any other error leaves the prompt
  // and the round pipeline untouched, and blaming it would withdraw a prompt that is
  // still on its way to the members.
  //
  // Orchestrator vs member: `rt.roomOf` resolves only the room's CURRENT part, so the
  // session-level fallback in `handleSessionEvent` also reaches historical MEMBER
  // segments — `rt.pastOwners` entries carry `{ botId }` for member Sessions — whose
  // late `turn/end(error)` must NEVER fail the Run: they are member work, handled by
  // the separate member block, and the round pipeline absorbs member failures itself.
  const isGroupOrchestratorSid = (tracker, room, sid) => {
    if (room === undefined || sid === undefined) return false
    // Current or historical MEMBER Sessions never orchestrate a round.
    if (rt.groupOwners.has(sid)) return false
    if (rt.pastOwners?.get(sid)?.botId !== undefined) return false
    if (sid === tracker.run.sessionId) return true
    if (rt.sessionOfRoom?.(room) === sid) return true
    // A rotated-out room part carries `{ roomId }` without a `botId` in pastOwners.
    const past = rt.pastOwners?.get(sid)
    return past !== undefined && past.botId === undefined && past.roomId === room.id
  }

  // Collect every orchestrator Session that can belong to this Run's prompt: the
  // admission Session itself plus every successor part published AFTER admission
  // (strictly later in `[...room.parts, rt.sessionOfRoom(room)]` or linked forward
  // through `state.switching[cursor].next`). Historical parts that rotated out BEFORE
  // admission are excluded, while intermediate parts across consecutive switches are
  // all included so neither error attribution nor live-turn settlement checks miss them.
  const promptOrchestratorSids = (tracker, room) => {
    const sids = new Set()
    const admissionSid = tracker?.run.sessionId
    if (admissionSid === undefined) return sids
    sids.add(admissionSid)
    const chain = [...(room?.parts ?? []).map(part => part?.sessionId), rt.sessionOfRoom?.(room)].filter(Boolean)
    const admissionIdx = chain.lastIndexOf(admissionSid)
    if (admissionIdx !== -1) {
      for (let i = admissionIdx + 1; i < chain.length; i += 1) sids.add(chain[i])
    }
    const queue = [...sids]
    while (queue.length > 0) {
      const cursor = queue.shift()
      const next = state.switching?.[cursor]?.next
      if (typeof next === 'string' && next !== '' && !sids.has(next)) {
        sids.add(next)
        queue.push(next)
      }
    }
    return sids
  }

  const isPromptOrchestratorSuccessor = (tracker, room, sid) => {
    const admissionSid = tracker?.run.sessionId
    if (admissionSid === undefined || sid === undefined || sid === admissionSid) return false
    return promptOrchestratorSids(tracker, room).has(sid)
  }

  const isPromptOrchestratorSid = (tracker, room, sid) => sid !== undefined
    && promptOrchestratorSids(tracker, room).has(sid)

  // Only the prompt-consuming turn and its post-rotation continuations own the prompt.
  // Dispatch requires an idle orchestrator Session, so the turn live at admission IS
  // the consuming turn: on the admission Session its number never decreases, and a turn
  // below it started before the prompt existed. On a successor orchestrator part, only
  // a turn that STARTED after admission (`startedSeq > admittedSeq`) is the continuation
  // the part switch resumed the prompt into; a historical part from before admission
  // never qualifies regardless of when its turn started.
  const orchestratorTurnOwnsPrompt = (tracker, room, sid, turnInfo, eventTurn) => {
    if (sid === tracker.run.sessionId) {
      if (!Number.isInteger(tracker.promptTurnNumber)) return true
      return !Number.isInteger(eventTurn) || eventTurn >= tracker.promptTurnNumber
    }
    if (!isPromptOrchestratorSuccessor(tracker, room, sid)) return false
    if (!Number.isInteger(eventTurn)) return false
    return turnInfo !== undefined && turnInfo.number === eventTurn
      && Number.isInteger(turnInfo.startedSeq)
      && Number.isInteger(tracker.admittedSeq)
      && turnInfo.startedSeq > tracker.admittedSeq
  }

  function extractEventTextBlocks(content) {
    if (typeof content === 'string') return content.trim()
    if (!Array.isArray(content)) return ''
    return content
      .map(block => (typeof block === 'string' ? block : (typeof block?.text === 'string' ? block.text : '')))
      .filter(Boolean)
      .join('\n')
      .trim()
  }

  function extractJsonRelayError(data) {
    const text = extractEventTextBlocks(data?.message?.content) || extractEventTextBlocks(data?.content)
    if (text === '' || text[0] !== '{') return undefined
    try {
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === 'object' && typeof parsed.error === 'string' && parsed.error.trim() !== '') {
        return { code: 'bot/turn-failed', message: parsed.error.trim() }
      }
    } catch { /* non-JSON output */ }
    return undefined
  }

  function relayFailureFromEvent(data) {
    const raw = data?.error ?? data?.message?.error
    if (raw && typeof raw === 'object') {
      const fail = turnFailure(raw)
      const detail = (typeof raw.message === 'string' && raw.message.trim() !== '' ? raw.message.trim() : '')
        || (typeof raw.reason === 'string' && raw.reason.trim() !== '' ? raw.reason.trim() : '')
        || (typeof fail.message === 'string' && fail.message.trim() !== '' ? fail.message.trim() : '')
        || extractEventTextBlocks(data?.message?.content)
        || extractEventTextBlocks(data?.content)
      return {
        code: (typeof raw.code === 'string' && raw.code.trim() !== '' ? raw.code.trim() : fail.code) ?? 'bot/turn-failed',
        message: detail || 'The group relay failed before delivering the message',
      }
    }
    const text = (typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : '')
      || extractEventTextBlocks(data?.message?.content)
      || extractEventTextBlocks(data?.content)
    return { code: 'bot/turn-failed', message: text || 'The group relay failed before delivering the message' }
  }

  // An error before the relay fails the Run only while the prompt can still be an
  // orphan. When this Run's own captured room-inbox entry is still sitting unconsumed
  // in `rt.roomInbox`, the prompt was NEVER relayed (even if a direct or PTC
  // `group_relay` call was attempted and failed before draining the inbox). Once the
  // captured entry is drained — or when no entry was captured and a successful relay
  // / active round / member work was observed — the prompt already entered the round.
  function hasRelayEvidence(tracker, room) {
    if (Array.isArray(tracker.inboxKeys) && tracker.inboxKeys.length > 0) {
      const posts = rt.roomInbox.get(tracker.run.target.id) ?? []
      const trackedPosts = tracker.inboxKeys.filter(entry => entry.post !== undefined)
      if (trackedPosts.length > 0) {
        if (trackedPosts.some(entry => posts.includes(entry.post))) return false
        return true
      }
    }
    if (tracker.relaySeen === true) return true
    if (rt.roomActive?.(tracker.run.target.id) === true) return true
    if (room !== undefined && (rt.workingInRoom?.(room)?.length ?? 0) > 0) return true
    return false
  }
  const groupSecretForAction = ({ run }) => {
    const action = run.pendingAction
    if (run.target.kind !== 'group' || action?.kind !== 'secret') return undefined
    const requests = rt.own(state.secretRequests, action.botId)
    return Array.isArray(requests) ? requests.find(item => item.id === action.actionId && item.roomId === run.target.id) : undefined
  }
  const awaitsGroupSecretReply = tracker => {
    const request = groupSecretForAction(tracker)
    if (!request) return false
    const action = tracker.run.pendingAction
    if (rt.actionableGroupSecretSession(action.botId, request) !== undefined) return true
    return request.answerDelivered === true && request.answerSessionId !== undefined
      && rt.groupSecretSession(action.botId, request) !== undefined
  }
  const pendingGroupSecrets = function* (roomId) {
    for (const [sessionId, owner] of rt.groupOwners) {
      if (owner.roomId !== roomId) continue
      const requests = rt.own(state.secretRequests, owner.botId)
      if (!Array.isArray(requests)) continue
      for (const request of requests) {
        if (request?.roomId === roomId && rt.actionableGroupSecretSession(owner.botId, request) === sessionId) {
          yield { request, botId: owner.botId, sessionId }
        }
      }
    }
  }

  // Reactive active-tracker helpers (no duplicate bySession/byRoom/byTaskId index maps).
  const activeGroupTrackers = (roomId) => {
    const out = []
    for (const tracker of active.values()) {
      if (tracksGroupWork(tracker) && tracker.run.target.id === roomId) {
        out.push(tracker)
      }
    }
    return out
  }
  const hasAnyActiveGroupTracker = () => {
    for (const tracker of active.values()) {
      if (tracksGroupWork(tracker)) return true
    }
    return pendingGroupLaunches.size > 0
  }
  const activeSessionTrackers = (sid) => {
    const out = []
    for (const tracker of active.values()) {
      if (!isTerminal(tracker.run.status) && tracker.sessions.has(sid)) out.push(tracker)
    }
    return out
  }
  const activeTaskTracker = (taskId) => {
    if (!taskId) return undefined
    for (const tracker of active.values()) {
      if (!isTerminal(tracker.run.status) && tracker.run.taskId === taskId) return tracker
    }
    return undefined
  }

  let offFeed = null
  const syncRoomFeedTap = () => {
    const need = hasAnyActiveGroupTracker()
    if (need && offFeed === null) {
      offFeed = rt.feedTap?.((event, data) => {
        if (event === 'room' && data?.roomId) {
          tryPendingGroupLaunches(data.roomId)
          for (const tracker of activeGroupTrackers(data.roomId)) {
            // `mobile.js` debounces a `room` feed signal after `user/message`; only
            // treat the ping as group activity when new non-user room lines arrived.
            if (syncRoomLines(tracker)) tracker.roomHeardActivity = true
            if (tracker.roomHeardActivity) scheduleGroupSettleCheck(tracker)
          }
        } else if (event === 'live') {
          // `groups.js` publishes `live` right after `finalizing` clears at the end of
          // a round. A silent round (a `[PASS]`, or one whose speakers never logged a
          // line) produces no fresh room lines and no member session events, so the
          // last settle check ran while the round was still active and the debounced
          // `room` ping fired long before the round finished: this `live` frame is the
          // only signal landing after the room goes quiet, and the Run settles here.
          for (const tracker of active.values()) {
            if (tracksGroupWork(tracker) && tracker.roomHeardActivity) scheduleGroupSettleCheck(tracker)
          }
        }
      }) ?? null
    } else if (!need && offFeed !== null) {
      offFeed()
      offFeed = null
    }
  }

  function registerFile(descriptor) {
    const ref = newFileRef()
    files.set(ref, descriptor)
    while (files.size > 4_000) files.delete(files.keys().next().value)
    return ref
  }

  function getFileDescriptor(fileRef) {
    return files.get(String(fileRef ?? ''))
  }

  function toPublicView(record) {
    return {
      runId: record.runId,
      target: { ...record.target },
      mode: record.mode,
      status: record.status,
      createdAt: toIso(record.createdAtMs),
      startedAt: toIso(record.startedAtMs),
      finishedAt: toIso(record.finishedAtMs),
      sessionId: record.sessionId,
      partId: record.partId,
      ...(record.taskId ? { taskId: record.taskId } : {}),
      output: {
        text: record.output.text ?? '',
        truncated: record.output.truncated === true,
        fullFileRef: record.output.fullFileRef ?? null,
        messages: [...(record.output.messages ?? [])],
        deliverables: [...(record.output.deliverables ?? [])],
      },
      pendingAction: record.pendingAction ? { ...record.pendingAction } : null,
      usage: { ...record.usage },
      // The stored error is written by turn failures and restart reconciliation,
      // whose messages can carry operator-facing detail (corrupt-session repair
      // guidance names absolute session-log paths). External readers only ever
      // see the scrubbed form; the raw object stays internal.
      error: record.error ? sanitizeRunError({ ...record.error }) : null,
    }
  }

  function emitRunEvent(tracker, type, data) {
    tracker.eventSeq += 1
    // Single-run and global SSE frames (both live and replayed) are external-
    // facing: scrub any error payload once here and reuse it for every stream.
    const payload = {
      runId: tracker.run.runId,
      ...data,
      ...(data?.error !== undefined && data.error !== null ? { error: sanitizeRunError(data.error) } : {}),
    }
    const entry = {
      id: `${tracker.run.runId}:${tracker.eventSeq}`,
      event: type,
      data: payload,
    }
    tracker.events.push(entry)
    if (tracker.events.length > EVENT_BUFFER_MAX) tracker.events.shift()
    for (const listener of tracker.listeners) {
      try { listener(entry) } catch { /* isolate subscriber errors */ }
    }
    rt.apiEmitGlobal?.(type, {
      target: tracker.run.target,
      ...payload,
    })
  }

  function wakeWaiters(tracker) {
    const status = tracker.run.status
    if (!isTerminal(status) && status !== 'waiting_human') return
    const waiters = tracker.waiters.splice(0, tracker.waiters.length)
    for (const resolve of waiters) resolve(toPublicView(tracker.run))
  }

  // A group Run's own prompt that `group_relay` never consumed must die with the Run:
  // an orchestrator turn that ended without relaying (error, abort, no relay tool)
  // leaves the post in `rt.roomInbox` forever, and the next Run's relay would drain it
  // together with its own — one round silently answering two prompts. Entries are
  // matched strictly by the exact inbox object captured at admission, falling back to
  // its (session, seq) pair, so no other Run's or user's post can be touched.
  function purgeOrphanedInboxPosts(tracker) {
    const entries = tracker.inboxKeys
    if (!Array.isArray(entries) || entries.length === 0) return
    const roomId = tracker.run.target.id
    const posts = rt.roomInbox.get(roomId)
    if (!Array.isArray(posts) || posts.length === 0) return
    const kept = posts.filter(post => !entries.some(entry =>
      (entry.post !== undefined && post === entry.post)
      || (Number.isInteger(post.eventSeq) && post.eventSession !== undefined && `${post.eventSession}\0${post.eventSeq}` === entry.key)))
    if (kept.length === posts.length) return
    if (kept.length > 0) rt.roomInbox.set(roomId, kept)
    else rt.roomInbox.delete(roomId)
  }

  function finishRun(tracker, status, { error = null, text } = {}) {
    const { run } = tracker
    if (isTerminal(run.status)) return
    if (run.target.kind === 'group') {
      const id = rt.sessionOfRoom(rt.roomOf(run.target.id))
      text = rt.redactGroupVault(id, text)
      if (error !== null) error = { ...error, message: rt.redactGroupVault(id, error.message) }
      purgeOrphanedInboxPosts(tracker)
    }
    pendingGroupLaunches.delete(tracker)
    if (tracker.tryLaunch) tracker.tryLaunch = null
    if (typeof text === 'string' && text.trim() !== '' && run.output.text.trim() === '') {
      run.output.text = text.trim()
    }
    if (run.output.text.trim() === '' && run.output.messages.length > 0) {
      run.output.text = run.output.messages.map(msg => msg.text).filter(Boolean).join('\n\n')
    }
    run.status = status
    run.finishedAtMs = Date.now()
    run.pendingAction = null
    run.error = error
    tracker.uploadAbort?.abort()
    tracker.releaseAttachments?.()
    tracker.releaseAttachments = null
    tracker.releaseSlot?.()
    tracker.releaseSlot = null

    if (!tracker.withdrawPendingGroupPrompt) byRequestId.delete(tracker.requestId)
    syncRoomFeedTap()
    settlePersistedWork(run)

    emitRunEvent(tracker, `run.${status}`, {
      status,
      output: run.output,
      usage: run.usage,
      error: run.error,
    })
    wakeWaiters(tracker)
    // Keep tracker briefly for tail SSE readers, then drop active handle.
    setTimeout(() => {
      active.delete(run.runId)
      if (tracker.withdrawPendingGroupPrompt) byRequestId.delete(tracker.requestId)
    }, 30_000).unref?.()
    if (run.target.kind === 'group') tryPendingGroupLaunches(run.target.id)
  }

  function setWaitingHuman(tracker, action) {
    const { run } = tracker
    if (isTerminal(run.status)) return
    run.status = 'waiting_human'
    run.pendingAction = action
    syncWorkMeta(run)
    emitRunEvent(tracker, 'human.required', { pendingAction: action })
    wakeWaiters(tracker)
  }

  function clearWaitingHuman(tracker) {
    const { run } = tracker
    if (run.status !== 'waiting_human') return
    run.status = 'running'
    run.pendingAction = null
    syncWorkMeta(run)
    emitRunEvent(tracker, 'run.resumed', { status: 'running' })
  }

  // Approval text crossing the External API is re-masked by the approval's resolved
  // Bot and room scope, not only by its Session, which may be a retired or switching
  // part the vault no longer maps to a group.
  function redactApprovalText(entry, value) {
    if (typeof value !== 'string' || value === '') return value
    const sessionId = entry?.ownerSessionId ?? entry?.sessionId
    if (typeof rt.redactGroupVaultScope === 'function') {
      return rt.redactGroupVaultScope({ sessionId, botId: entry?.botId, roomId: entry?.roomId }, value)
    }
    return rt.redactGroupVault?.(sessionId, value) ?? value
  }

  function approvalActionOf(entry) {
    const isLocalOnly = rt.isPrivacyApproval?.(entry.id) === true || rt.isLocalOnlyApproval?.(entry.id) === true
    const reason = redactApprovalText(entry, entry.reason)
    return {
      kind: 'approval',
      actionId: entry.id,
      botId: entry.botId,
      sessionId: entry.sessionId,
      summary: `${entry.tool || 'tool'}${reason ? `: ${reason}` : ''}`,
      options: ['allow', 'reject'],
      canRespondViaApi: entry.answerable === true && !isLocalOnly,
    }
  }

  function isArchivedOrSwitchingSession(sid) {
    if (typeof sid !== 'string' || sid === '') return false
    return rt.pastOwners?.has(sid) === true || rt.own?.(rt.state?.switching, sid) !== undefined
  }

  // A retired (`pastOwners`) or in-flight switching part this group Run neither tracks
  // nor speaks through as the room's current member Session.
  function isHistoricalGroupSession(tracker, sid) {
    if (typeof sid !== 'string' || sid === '') return false
    if (tracker.sessions.has(sid) || tracker.run.sessionId === sid) return false
    if (rt.groupOwners?.get(sid)?.roomId === tracker.run.target.id) return false
    return isArchivedOrSwitchingSession(sid)
  }

  // The segment a room Work belongs to. A Work that is executing stays in the Session it
  // was claimed into. A Work that is not executing (queued, waiting, paused) is delivered
  // again through its logical address, like the dispatcher does, so a row still carrying
  // a retired Session id but re-bound to the member's current part is not historical.
  function workSegmentOf(work) {
    if (EXECUTING_WORK_STATUSES.has(work.status)) return work.sessionId
    const resolve = typeof rt.resolveLogicalSession === 'function'
      ? rt.resolveLogicalSession
      : address => resolveLogicalSession(rt, address)
    const rebound = typeof work.logicalAddress === 'string' ? resolve(work.logicalAddress) : undefined
    return typeof rebound === 'string' && rebound !== '' ? rebound : work.sessionId
  }

  // An approval owned by a historical segment of the room. Shared by the pending-action
  // filter and room settlement so a wait the Run never surfaces can never hold it open.
  function isHistoricalGroupApproval(tracker, entry) {
    if (!entry) return false
    const approvalId = entry.id ?? entry.approvalId
    if (entry.archived === true || (approvalId !== undefined && rt.approvalById?.(approvalId)?.archived === true)) return true
    const ownerSid = entry.ownerSessionId ?? entry.sessionId
    if (ownerSid === undefined) return false
    if (tracker.sessions.has(ownerSid) || (entry.sessionId !== undefined && tracker.sessions.has(entry.sessionId))) return false
    if (rt.groupOwners?.get(ownerSid)?.roomId === tracker.run.target.id) return false
    return isHistoricalGroupSession(tracker, ownerSid) || isHistoricalGroupSession(tracker, entry.sessionId)
  }

  function matchesGroupApproval(tracker, entry, { workId } = {}) {
    if (!entry || entry.roomId !== tracker.run.target.id) return false
    if (entry.taskId !== undefined || (typeof workId === 'string' && workId.startsWith('task:'))) return false
    return !isHistoricalGroupApproval(tracker, entry)
  }

  // Projects an open SQLite approval wait onto the live approval it mirrors, so the
  // ownership checks see the same owner, room, task, and archived flag as the live card.
  function approvalWaitCandidate(wait) {
    const meta = wait.meta ?? {}
    const approvalId = String(meta.approvalId ?? (wait.targetId?.startsWith('approval:') ? wait.targetId.slice(9) : wait.waitId))
    const liveEntry = rt.approvalById?.(approvalId)
    const candidate = {
      ...meta,
      ...(liveEntry !== undefined ? {
        id: liveEntry.id,
        sessionId: liveEntry.sessionId ?? meta.sessionId,
        ownerSessionId: liveEntry.ownerSessionId ?? meta.ownerSessionId,
        botId: liveEntry.botId ?? meta.botId,
        roomId: liveEntry.roomId ?? meta.roomId,
        taskId: liveEntry.taskId ?? meta.taskId,
      } : { id: approvalId }),
      ...(liveEntry?.archived === true || meta.archived === true ? { archived: true } : {}),
    }
    return { approvalId, liveEntry, candidate }
  }

  function matchesRunApproval(tracker, entry, { workId, requireChatTurn = false } = {}) {
    if (!entry) return false
    const { run } = tracker
    if (run.target.kind === 'group') {
      return matchesGroupApproval(tracker, entry, { workId })
    }
    if (run.mode === 'chat') {
      if (requireChatTurn && tracker.chatTurn === undefined) return false
      return entry.sessionId === run.sessionId
    }
    return tracker.sessions.has(entry.sessionId)
      || Boolean(run.taskId && (entry.taskId === run.taskId || workId === `task:${run.taskId}`))
  }

  // Inspects whether a Bot/session/room currently has any open human-interaction card
  // by reading `rt.coordDb` `waits` alongside live host card state.
  function detectPendingAction(tracker) {
    const { run } = tracker
    if (run.target.kind === 'group' && !tracksGroupWork(tracker)) return null
    if (tracker.dispatched === false) return null
    const botId = run.target.kind === 'bot' ? run.target.id : undefined
    const roomId = run.target.kind === 'group' ? run.target.id : undefined
    const sessionIds = run.target.kind === 'bot' && run.mode === 'chat' ? [run.sessionId] : [...tracker.sessions]

    // 1. Open tool approvals (live view, preserving privacy check)
    const approvals = rt.approvalsView?.() ?? []
    for (const entry of approvals) {
      if (!matchesRunApproval(tracker, entry)) continue
      return approvalActionOf(entry)
    }

    // 2. Open ask_user question cards
    for (const sid of sessionIds) {
      const q = rt.own(state.questions, sid)
      if (q !== undefined) {
        const safe = rt.redactGroupVault?.(sid, q) ?? q
        return {
          kind: 'question',
          actionId: q.id,
          botId: botId ?? rt.chatOwners.get(sid) ?? null,
          sessionId: sid,
          summary: String(safe.question ?? safe.title ?? 'Bot asked a question'),
          ...(Array.isArray(safe.options) ? { options: safe.options } : {}),
          canRespondViaApi: true,
        }
      }
    }

    // 3. Open show_view interactive cards
    for (const sid of sessionIds) {
      const v = rt.own(state.views, sid)
      if (v !== undefined) {
        return {
          kind: 'view',
          actionId: v.id,
          botId: botId ?? rt.chatOwners.get(sid) ?? null,
          sessionId: sid,
          summary: String(v.title ?? 'Bot shared an interactive view'),
          canRespondViaApi: true,
        }
      }
    }

    // 4. Secret request cards (never answerable via API; supports both array-by-botId and object-by-sessionId shapes)
    if (roomId !== undefined) {
      for (const { request, botId, sessionId } of pendingGroupSecrets(roomId)) {
        if (tracker.priorGroupSecretIds?.has(request.id)) continue
        return {
          kind: 'secret',
          actionId: request.id,
          botId,
          sessionId,
          summary: 'Waiting for the user to answer a private request.',
          canRespondViaApi: false,
        }
      }
    } else {
      for (const sid of sessionIds) {
        const raw = rt.own(state.secretRequests, sid)
        if (raw === undefined) continue
        const s = Array.isArray(raw) ? raw.find(item => item?.status === 'pending' && item.roomId === undefined) : raw
        if (s !== undefined && s.roomId === undefined) {
          return {
            kind: 'secret',
            actionId: String(s.id ?? s.name ?? sid),
            botId: botId ?? rt.chatOwners.get(sid) ?? null,
            sessionId: sid,
            summary: `Bot requested secret "${s.name ?? ''}" — complete on computer or phone`,
            canRespondViaApi: false,
          }
        }
      }
      const byBot = rt.own(state.secretRequests, botId)
      const pendingSecret = Array.isArray(byBot)
        ? byBot.find(item => item?.status === 'pending' && item.roomId === undefined && (item.sessionId === undefined || sessionIds.includes(item.sessionId)))
        : (byBot && typeof byBot === 'object' ? byBot : undefined)
      if (pendingSecret !== undefined && pendingSecret.roomId === undefined) {
        return {
          kind: 'secret',
          actionId: String(pendingSecret.id ?? pendingSecret.name ?? botId),
          botId,
          sessionId: pendingSecret.sessionId ?? run.sessionId,
          summary: `Bot requested secret "${pendingSecret.name ?? ''}" — complete on computer or phone`,
          canRespondViaApi: false,
        }
      }
    }

    // 5. Open coordination-db waits (`approval` / `secret` / `user_question`)
    const db = readableDb()
    if (db) {
      try {
        const openWaits = db.listWaits({ status: 'open', limit: 200 })
        for (const wait of openWaits) {
          if (wait.kind !== 'approval' && wait.kind !== 'secret' && wait.kind !== 'user_question') continue
          const meta = wait.meta ?? {}
          if (wait.kind === 'approval') {
            const { approvalId, liveEntry, candidate } = approvalWaitCandidate(wait)
            if (!matchesRunApproval(tracker, candidate, { workId: wait.workId })) continue
            const isLocalOnly = meta.privacy === true
              || meta.localHumanOnly === true
              || rt.isPrivacyApproval?.(approvalId) === true
              || rt.isLocalOnlyApproval?.(approvalId) === true
            const reason = redactApprovalText(candidate, meta.reason)
            return {
              kind: 'approval',
              actionId: approvalId,
              botId: candidate.botId ?? botId ?? null,
              sessionId: candidate.sessionId ?? run.sessionId,
              summary: `${meta.tool || 'tool'}${reason ? `: ${reason}` : ''}`,
              options: ['allow', 'reject'],
              canRespondViaApi: !isLocalOnly && liveEntry?.answer !== undefined,
            }
          }
          const match = roomId !== undefined
            ? matchesGroupApproval(tracker, meta, { workId: wait.workId })
            : (sessionIds.includes(meta.sessionId)
              || (run.taskId && (meta.taskId === run.taskId || wait.workId === `task:${run.taskId}`)))
          if (!match) continue
          if (wait.kind === 'secret') {
            if (roomId !== undefined || meta.roomId !== undefined) continue
            return {
              kind: 'secret',
              actionId: String(meta.requestId ?? wait.targetId),
              botId: meta.botId ?? botId ?? null,
              sessionId: meta.sessionId ?? run.sessionId,
              summary: `Bot requested secret "${meta.name ?? ''}" — complete on computer or phone`,
              canRespondViaApi: false,
            }
          }
          if (wait.kind === 'user_question') {
            const isView = meta.cardKind === 'view' || wait.targetId.startsWith('view:')
            const actionId = String(meta.questionId ?? meta.viewId ?? meta.cardId ?? wait.targetId.replace(/^(?:question|view):/, ''))
            return {
              kind: isView ? 'view' : 'question',
              actionId,
              botId: meta.botId ?? botId ?? null,
              sessionId: meta.sessionId ?? run.sessionId,
              summary: isView ? 'Bot shared an interactive view' : 'Bot asked a question',
              canRespondViaApi: true,
            }
          }
        }
      } catch { /* best-effort */ }
    }

    // 6. Browser hold / handoff (never answerable via API)
    if (botId !== undefined) {
      const hold = rt.browserChannel?.holdOf?.(botId)
      if (hold && hold.by !== 'user') {
        return {
          kind: 'browser_hold',
          actionId: String(hold.callId ?? botId),
          botId,
          sessionId: hold.sessionId ?? run.sessionId,
          summary: String(hold.note ?? 'Bot requested manual browser takeover'),
          canRespondViaApi: false,
        }
      }
    }
    return null
  }

  function addUsage(run, usage) {
    if (!usage || typeof usage !== 'object') return
    run.usage.inputTokens += Number(usage.inputTokens ?? 0) || 0
    run.usage.cacheReadTokens += Number(usage.cacheReadTokens ?? 0) || 0
    run.usage.outputTokens += Number(usage.outputTokens ?? 0) || 0
    run.usage.calls += 1
  }

  function isRoomSettled(roomId, tracker) {
    if (rt.roomActive?.(roomId) === true) return false
    // The room orchestrator session itself is not a `groupOwners` member, so neither
    // `rt.roomWorkView` nor `rt.workingInRoom` covers it: while its turn is live (up to
    // and beyond `group_relay`'s `tool/call`), the round pipeline may not have started
    // yet. `group_relay` drains `rt.roomInbox` and `startRound` registers
    // `rt.roomProgress` synchronously inside that same live turn, so the live-turn check
    // covers the whole pre-round window and unconsumed inbox posts can only be orphans
    // of a turn that ended without relaying (error, abort, or an unavailable relay) —
    // holding the Run open for them wedges it forever, since nothing re-reads the inbox.
    // Treating that live window as settled completed API Runs with empty output before
    // any reply existed — the same premature-settle shape as the debounced room feed ping.
    // `tracker.run.sessionId` is checked alongside the room's current orchestrator
    // session because the room may have rotated parts while the prior part still has a
    // live turn.
    const roomObject = rt.roomOf(roomId)
    const orchestratorSid = rt.sessionOfRoom?.(roomObject)
    if (orchestratorSid !== undefined && rt.live?.get(orchestratorSid)?.turn !== undefined) return false
    // Check EVERY orchestrator Session from this Run's admission Session onward
    // (including intermediate rotated parts across consecutive switches, not just the
    // admission Session and current Session): a live turn on any intermediate part can
    // still be relaying or handing off the Run's prompt.
    for (const sid of promptOrchestratorSids(tracker, roomObject)) {
      if (rt.live?.get(sid)?.turn !== undefined || liveSessionTurns.has(sid)) return false
    }
    if (roomObject !== undefined && (rt.workingInRoom?.(roomObject)?.length ?? 0) > 0) return false
    const working = rt.roomWorkView?.()[roomId] ?? []
    if (working.length > 0) return false
    if (rt.hasRoomTasks?.(roomId) === true) return false
    for (const batch of Object.values(state.roomBatches ?? {})) {
      if (batch?.roomId === roomId && Array.isArray(batch.pending) && batch.pending.length > 0) return false
    }
    const db = readableDb()
    if (db) {
      try {
        // Scan every unsettled room Work: historical rows are skipped below, so a capped
        // page of newer historical rows could hide an older Work that still runs.
        const activeRoomWorks = db.listWorks({ roomId, activeOnly: true, limit: null })
          .filter(w => w.apiRunId === null && w.originKind !== 'request_dedup' && w.status !== 'idle')
        const priorSecretIds = tracker?.priorGroupSecretIds
        // Works running in a retired or switching segment, and waiting Works held only by
        // historical-segment approvals, use the same ownership rule as the pending-action
        // filter: the Run never surfaces them, so they never hold it open either.
        const ignorableWait = wait => (wait.kind === 'secret' && priorSecretIds?.has(wait.meta?.requestId) === true)
          || (tracker !== undefined && wait.kind === 'approval'
            && isHistoricalGroupApproval(tracker, approvalWaitCandidate(wait).candidate))
        // A Work is excluded when it runs in a historical segment, or when it only waits
        // and every open required wait is ignorable or a call whose target Work is itself
        // excluded. Follows `call.targetWorkId` edges; a revisited Work (a cycle) counts
        // as a real hold.
        const excluded = new Map()
        const visiting = new Set()
        const isExcludedWork = (work) => {
          if (excluded.has(work.workId)) return excluded.get(work.workId)
          if (visiting.has(work.workId)) return false
          visiting.add(work.workId)
          let result = false
          if (tracker !== undefined && isHistoricalGroupSession(tracker, workSegmentOf(work))) {
            result = true
          } else if (work.status === 'waiting') {
            const required = db.listWaits({ workId: work.workId, status: 'open', limit: null }).filter(wait => wait.required)
            result = required.length > 0 && required.every(wait => {
              if (ignorableWait(wait)) return true
              if (tracker === undefined || wait.kind !== 'call' || typeof wait.targetWorkId !== 'string') return false
              const target = db.getWork(wait.targetWorkId)
              return target !== undefined && target !== null && isExcludedWork(target)
            })
          }
          visiting.delete(work.workId)
          excluded.set(work.workId, result)
          return result
        }
        for (const work of activeRoomWorks) {
          if (!isExcludedWork(work)) return false
        }
      } catch { /* best-effort */ }
    }
    return true
  }

  function isRoomBusyForLaunch(roomId, roomSid, requestingTracker) {
    // A submitted API prompt owns the next API launch even before DSH opens
    // its turn. Once it starts, hold later API launches through settlement.
    for (const tracker of active.values()) {
      if (tracker !== requestingTracker && tracker.run.target.kind === 'group' && tracker.run.target.id === roomId
        && tracker.dispatched && !isTerminal(tracker.run.status)) return true
    }
    const memberBusy = [...rt.groupOwners].some(([sid, owner]) => owner.roomId === roomId && rt.live.get(sid)?.turn !== undefined)
    return rt.roomActive?.(roomId) === true || memberBusy || rt.live.get(roomSid)?.turn !== undefined
  }

  function deferGroupLaunch(tracker) {
    if (isTerminal(tracker.run.status)) return
    pendingGroupLaunches.add(tracker)
    syncRoomFeedTap()
    schedulePendingGroupLaunchRecheck()
  }

  function schedulePendingGroupLaunchRecheck() {
    if (disposed || pendingGroupLaunches.size === 0 || pendingLaunchTimer !== null) return
    pendingLaunchTimer = setTimeout(() => {
      pendingLaunchTimer = null
      tryPendingGroupLaunches()
      if (pendingGroupLaunches.size > 0) schedulePendingGroupLaunchRecheck()
    }, 50)
    pendingLaunchTimer.unref?.()
  }

  function tryPendingGroupLaunches(roomId) {
    if (disposed || pendingGroupLaunches.size === 0) return
    for (const tracker of Array.from(pendingGroupLaunches)) {
      if (roomId !== undefined && tracker.run.target.id !== roomId) continue
      if (isTerminal(tracker.run.status)) {
        pendingGroupLaunches.delete(tracker)
        continue
      }
      if (typeof tracker.tryLaunch === 'function') void tracker.tryLaunch()
    }
    if (pendingGroupLaunches.size === 0 && pendingLaunchTimer !== null) {
      clearTimeout(pendingLaunchTimer)
      pendingLaunchTimer = null
    }
  }

  // Event-driven microtask settlement check (zero polling timers).
  function scheduleGroupSettleCheck(tracker) {
    if (isTerminal(tracker.run.status) || tracker.settleCheckQueued) return
    tracker.settleCheckQueued = true
    queueMicrotask(() => {
      tracker.settleCheckQueued = false
      if (disposed || isTerminal(tracker.run.status)) return
      if (groupSecretForAction(tracker)?.closedByStop === true) {
        stopForClosedCard(tracker)
        return
      }
      const roomId = tracker.run.target.id
      const pending = detectPendingAction(tracker)
      if (pending !== null) {
        setWaitingHuman(tracker, pending)
        return
      }
      if (awaitsGroupSecretReply(tracker)) return
      if (!tracker.roomHeardActivity) return
      if (isRoomSettled(roomId, tracker)) {
        syncRoomLines(tracker)
        const room = rt.roomOf(roomId)
        if (tracker.relayFailure !== undefined && !hasRelayEvidence(tracker, room)) {
          finishRun(tracker, 'failed', { error: tracker.relayFailure })
          return
        }
        finishRun(tracker, 'completed')
      }
    })
  }

  function syncRoomLines(tracker) {
    const room = rt.roomOf(tracker.run.target.id)
    if (room === undefined) return false
    const rows = Array.isArray(room.log) ? room.log : []
    let sawActivity = false
    for (const line of rows) {
      if (typeof line?.seq !== 'number' || line.seq <= tracker.lastRoomSeq) continue
      tracker.lastRoomSeq = line.seq
      if (line.who !== 'User') sawActivity = true
      if (line.kind !== undefined || line.who === 'User' || !line.botId) continue
      const bot = rt.botOf(line.botId)
      const msg = {
        botId: line.botId,
        name: bot?.name ?? line.who ?? line.botId,
        text: rt.redactGroupVault(rt.sessionOfRoom(room), String(line.text ?? '')),
        time: Number.isFinite(line.time) ? line.time : Date.now(),
      }
      tracker.run.output.messages.push(msg)
      tracker.run.output.text = tracker.run.output.messages.map(m => `${m.name}: ${m.text}`).join('\n\n')
      emitRunEvent(tracker, 'group.message', { message: msg })
    }
    return sawActivity
  }

  // Hook into DSH session/stream events only while the API server is running so an
  // idle/disabled gateway adds zero per-event overhead to normal chats.
  let offSessionEvent = null
  let offStreamEvent = null
  let sessionTurns = new WeakMap()
  let liveSessionTurns = new Map()

  function bindChatTurn(tracker, sid, turn) {
    tracker.chatTurn = turn
    tracker.composerAnswer = undefined
    tracker.resumeSession = undefined
    tracker.waitingReply = undefined
    tracker.sessions.add(sid)
    tracker.run.sessionId = sid
    tracker.run.partId = sid
    if (tracker.run.status === 'queued') {
      tracker.run.status = 'running'
      tracker.run.startedAtMs = Date.now()
      syncWorkMeta(tracker.run)
      emitRunEvent(tracker, 'run.started', { sessionId: sid, partId: sid, turn: turn.number })
    } else {
      clearWaitingHuman(tracker)
    }
  }

  function isComposerAnswer(source, ownerComposer) {
    // Direct DSH composer submissions use UUIDs; linked submissions are marked at the host channel.
    return source?.kind === 'user' && source.handoff !== true && source.principal === undefined
      && source.imOrigin === undefined && typeof source.rpcId === 'string'
      && (ownerComposer === true || COMPOSER_REQUEST_ID.test(source.rpcId))
  }

  function stopForClosedCard(tracker) {
    finishRun(tracker, 'stopped', { error: { code: 'api/cancelled', message: 'The pending card closed without an answer for this run' } })
  }

  function onApiCardClosed(sessionId, card, { session, source, ownerComposer } = {}) {
    const turn = session === undefined ? undefined : sessionTurns.get(session)
    for (const tracker of active.values()) {
      if (isTerminal(tracker.run.status)) continue
      const action = tracker.run.pendingAction
      if ((action?.kind !== 'question' && action?.kind !== 'view') || action.actionId !== card.id
        || tracker.waitingReply?.callId === undefined) continue
      if (turn !== undefined && !turn.hasPrompt && isComposerAnswer(source, ownerComposer)) {
        bindChatTurn(tracker, sessionId, turn)
        tracker.composerAnswer = source
      } else if (turn !== undefined && source?.kind === REPLY_KIND && source.callId === tracker.waitingReply.callId
        && !source.rpcId?.startsWith('im:')) {
        bindChatTurn(tracker, sessionId, turn)
      } else {
        stopForClosedCard(tracker)
      }
    }
  }

  function stopBlockedPartRuns(messages) {
    for (const message of messages) {
      const runId = byRequestId.get(message?.source?.rpcId)
      const tracker = active.get(runId)
      if (tracker?.run.status === 'queued' && tracker.run.target.kind === 'bot' && tracker.run.mode === 'chat') {
        finishRun(tracker, 'stopped', { error: { code: 'api/stopped', message: 'The queued prompt stayed in the previous part after a provider content block' } })
      }
    }
  }

  let sessionEventSeq = 0
  function handleSessionEvent(session, event) {
    const sid = session?.id
    if (!sid || !event) return
    if (event.type === 'turn/start') {
      sessionTurns.set(session, { number: event.data.turn, startedSeq: ++sessionEventSeq })
      liveSessionTurns.set(sid, event.data?.turn ?? true)
    }
    const turn = sessionTurns.get(session)
    if (event.type === 'turn/end') {
      if (event.data?.turn === turn?.number) sessionTurns.delete(session)
      if (event.data?.turn === undefined || liveSessionTurns.get(sid) === event.data.turn) liveSessionTurns.delete(sid)
    }

    // 1. Match freshly queued user/message by rpcId so we bind exact session/part even after fg-handoff.
    if (event.type === 'user/message') {
      const source = event.data?.source
      const rpcId = source?.rpcId
      const fromIm = typeof rpcId === 'string' && rpcId.startsWith('im:')
      if (turn !== undefined && (source?.kind === 'user' || source?.kind === 'schedule' || fromIm)) {
        turn.hasPrompt = true
        for (const tracker of activeSessionTrackers(sid)) {
          if (tracker.chatTurn === turn && tracker.composerAnswer !== undefined && tracker.composerAnswer !== source) {
            finishRun(tracker, 'stopped', { error: { code: 'api/stopped', message: 'The answer shared a turn with another prompt' } })
          }
        }
      }
      if (typeof rpcId === 'string' && rpcId.startsWith('api:')) {
        const runId = byRequestId.get(rpcId)
        const tracker = runId ? active.get(runId) : undefined
        if (tracker !== undefined && !isTerminal(tracker.run.status)) {
          if (Number.isInteger(event.seq)) {
            apiVia.set(sid, { ...apiVia.get(sid), [event.seq]: tracker.run.tokenName || 'API' })
          }
          if (tracker.run.target.kind === 'group') {
            tracker.run.sessionId = sid
            tracker.run.partId = sid
            tracker.sessions.add(sid)
            const room = rt.roomOf(tracker.run.target.id)
            tracker.lastRoomSeq = Math.max(tracker.lastRoomSeq, Number(room?.seq ?? 0))
            // Remember the exact room-inbox key of this Run's own queued post so a
            // settling Run can withdraw only that entry: turns.js queues the post into
            // `rt.roomInbox` synchronously in this same `user/message` event under the
            // session event's (seq, session) pair. Without it an orphaned prompt leaks
            // into the next `group_relay`, which would drain two Runs' prompts at once.
            if (Number.isInteger(event.seq)) {
              const inboxKey = `${sid}\0${event.seq}`
              const queuedPost = (rt.roomInbox.get(tracker.run.target.id) ?? [])
                .find(post => post.eventSession === sid && post.eventSeq === event.seq)
              tracker.inboxKeys = [...(tracker.inboxKeys ?? []), { key: inboxKey, post: queuedPost }]
            }
            // The turn live at admission is the one consuming this prompt: dispatch
            // only happens on an idle orchestrator Session, and the prompt's own
            // turn/start precedes its user/message in the session log. Recording a
            // monotonic event sequence number (instead of millisecond wall clock)
            // ensures a pre-admission turn that started in the exact same millisecond
            // on a rotated-out part is never mistaken for a post-admission continuation.
            tracker.admittedSeq = ++sessionEventSeq
            if (tracker.promptTurnNumber === undefined && turn !== undefined) tracker.promptTurnNumber = turn.number
            tracker.priorGroupSecretIds ??= new Set(Array.from(pendingGroupSecrets(tracker.run.target.id), ({ request }) => request.id))
            tracker.run.status = 'running'
            tracker.run.startedAtMs ??= Date.now()
            syncRoomFeedTap()
            syncWorkMeta(tracker.run)
            emitRunEvent(tracker, 'run.started', { sessionId: sid, partId: sid })
          } else if (tracker.run.mode === 'chat' && turn !== undefined && tracker.run.status === 'queued') {
            bindChatTurn(tracker, sid, turn)
          }
        }
      }
      if (turn !== undefined && (source?.kind === REPLY_KIND || source?.role === 'secret'
        || (source?.handoff === true && source.resume === true))) {
        if (source.role === 'secret') {
          for (const tracker of activeGroupTrackers(rt.groupOwners.get(sid)?.roomId)) {
            const action = tracker.run.pendingAction
            if (action?.kind === 'secret' && source.idempotencyKey === `secret:${action.actionId}`
              && rt.groupSecretSession(action.botId, { roomId: tracker.run.target.id, sessionId: action.sessionId }) === sid) {
              clearWaitingHuman(tracker)
            }
          }
        }
        for (const tracker of active.values()) {
          const { run } = tracker
          if (run.target.kind !== 'bot' || run.mode !== 'chat' || isTerminal(run.status)) continue
          const reply = tracker.waitingReply
          const cardReply = reply?.sessionId === sid && source.kind === REPLY_KIND
            && reply.callId !== undefined && reply.callId === source.callId
          if (cardReply && fromIm) {
            stopForClosedCard(tracker)
            continue
          }
          const answersCard = cardReply || (reply?.sessionId === sid && source.role === 'secret'
            && reply.secretKey !== undefined && reply.secretKey === source.idempotencyKey)
          const resumesHandoff = source.handoff === true && source.resume === true && (
            tracker.resumeSession === sid || (tracker.chatTurn !== undefined && run.sessionId !== sid
              && rt.chatOf(run.target.id) === sid && rt.live.get(run.sessionId)?.switched === true)
          )
          if (answersCard || resumesHandoff) bindChatTurn(tracker, sid, turn)
        }
      }
    }

    // Track group relay activity and member replies.
    // `rt.roomOf` only resolves the room's CURRENT part: after a part switch the prior
    // part's id leaves `roomOwners` for `pastOwners`, so a late `turn/end` of the old
    // part — which is exactly the event the settle check waits on — would read as no
    // room at all and wedge every group Run in this room. Fall back to the archived
    // part owner, and finally to the active tracker that dispatched this session, so
    // the settlement check always runs.
    let eventRoom = rt.roomOf(sid)
    if (eventRoom === undefined) {
      const past = rt.pastOwners?.get(sid)
      if (past?.roomId !== undefined) eventRoom = rt.roomOf(past.roomId)
    }
    if (eventRoom === undefined) {
      for (const tracker of active.values()) {
        if (tracksGroupWork(tracker) && (tracker.run.sessionId === sid || tracker.sessions.has(sid))) {
          eventRoom = rt.roomOf(tracker.run.target.id)
          break
        }
      }
    }
    if (eventRoom !== undefined) {
      if (event.type === 'turn/end' || event.type === 'tool/result') tryPendingGroupLaunches(eventRoom.id)
      const groupTrackers = activeGroupTrackers(eventRoom.id)
      for (const tracker of groupTrackers) {
        // Orchestrator-only facts: a `group_relay` tool call belongs to the room
        // orchestrator Session, which also owns the pre-relay error attribution.
        // The session-level fallback above can hand this block events of historical
        // MEMBER segments (a `pastOwners` entry with a `botId`): their turns are
        // round member work, so they still drive activity and the settle check but
        // must never fail the Run.
        const orchestratorEvent = isGroupOrchestratorSid(tracker, eventRoom, sid)
        const promptOrchestrator = orchestratorEvent && isPromptOrchestratorSid(tracker, eventRoom, sid)
        if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
          tracker.roomHeardActivity = true
          // Direct `tool/call` records relay attempt (still cross-checked against
          // `rt.roomInbox` in `hasRelayEvidence` and superseded if its `tool/result`
          // errors); for programmatic `run_code` PTC dispatches, do NOT mark
          // `relaySeen` on `-start` — wait for a non-error `tool/ptc-dispatch`
          // completion (or drained inbox evidence).
          if (promptOrchestrator && event.type === 'tool/call') {
            if (event.data?.name === 'group_relay') {
              if (event.data?.callId !== undefined) (tracker.relayCallIds ??= new Set()).add(event.data.callId)
              tracker.relaySeen = true
            } else if (event.data?.name === 'run_code') {
              if (event.data?.callId !== undefined) (tracker.ptcCallIds ??= new Set()).add(event.data.callId)
            }
          }
          syncRoomLines(tracker)
        } else if (event.type === 'tool/result' || event.type === 'tool/ptc-dispatch' || event.type === 'turn/end') {
          tracker.roomHeardActivity = true
          if (promptOrchestrator && event.type === 'tool/ptc-dispatch' && event.data?.name === 'group_relay') {
            const payloadError = extractJsonRelayError(event.data)
            if (event.data?.isError === true || event.data?.ok === false || event.data?.error != null || payloadError !== undefined) {
              tracker.relayFailure = payloadError ?? relayFailureFromEvent(event.data)
              tracker.relaySeen = false
            } else {
              tracker.relaySeen = true
              tracker.relayFailure = undefined
            }
          } else if (promptOrchestrator && event.type === 'tool/result') {
            const callId = event.data?.message?.source?.callId ?? event.data?.message?.toolCallId ?? event.data?.callId
            const toolName = event.data?.name ?? event.data?.message?.toolName ?? event.data?.message?.name
            const isError = event.data?.isError === true
              || event.data?.message?.isError === true
              || event.data?.message?.ok === false
              || event.data?.error != null
              || event.data?.message?.error != null
            if (toolName === 'group_relay' || (callId !== undefined && tracker.relayCallIds?.has(callId))) {
              const payloadError = isError ? undefined : extractJsonRelayError(event.data)
              if (isError || payloadError !== undefined) {
                tracker.relayFailure = payloadError ?? relayFailureFromEvent(event.data)
                tracker.relaySeen = false
              } else {
                tracker.relaySeen = true
                tracker.relayFailure = undefined
              }
            } else if (isError && (toolName === 'run_code' || (callId !== undefined && tracker.ptcCallIds?.has(callId)))) {
              // If `run_code` fails BEFORE issuing any `group_relay` sub-call, there is
              // only this outer `tool/result`. Record the failure so normal turn/end with
              // an undelivered inbox prompt fails instead of completing with empty output;
              // a subsequent successful `group_relay` (or drained inbox) overrides it.
              tracker.relayFailure = relayFailureFromEvent(event.data)
            }
          }
          syncRoomLines(tracker)
          // An orchestrator turn that FAILS before its `group_relay` never delivers the
          // Run's prompt: it stays an orphan in `rt.roomInbox` and no retry re-reads it.
          // Reporting `completed` with empty output would lie, so the Run fails with the
          // turn's error instead, and `finishRun` withdraws the orphaned post. Only the
          // prompt-consuming turn (or its post-rotation continuation) owns that blame:
          // a historical part, a pre-admission turn, or any member Session error leaves
          // the prompt's own pipeline untouched. And once relay evidence exists — a seen
          // dispatch, the drained inbox, or live round/member work — the prompt is
          // already consumed and the error belongs to post-relay processing, which the
          // round pipeline reports on its own.
          if (event.type === 'turn/end' && event.data?.reason?.kind === 'error' && orchestratorEvent
            && orchestratorTurnOwnsPrompt(tracker, eventRoom, sid, turn, event.data?.turn) && !hasRelayEvidence(tracker, eventRoom)) {
            const fail = turnFailure(event.data.reason.error)
            finishRun(tracker, 'failed', { error: { code: fail.code ?? 'bot/turn-failed', message: fail.message || 'The group turn failed before relaying the message' } })
            continue
          }
          scheduleGroupSettleCheck(tracker)
        }
      }
    }

    // Track member group sessions for usage and tool events during a group run.
    const groupOwner = rt.groupOwners.get(sid)
    if (groupOwner !== undefined) {
      if (event.type === 'turn/end') tryPendingGroupLaunches(groupOwner.roomId)
      const groupTrackers = activeGroupTrackers(groupOwner.roomId)
      for (const tracker of groupTrackers) {
        if (event.type === 'assistant/message') {
          const messageUsage = event.data?.usage ?? usageChunk(event.data?.stream)
          if (messageUsage !== undefined) addUsage(tracker.run, messageUsage)
        } else if (event.type === 'tool/call') {
          tracker.roomHeardActivity = true
          emitRunEvent(tracker, 'tool.call', { botId: groupOwner.botId, callId: event.data?.callId, name: event.data?.name })
        } else if (event.type === 'tool/result') {
          tracker.roomHeardActivity = true
          emitRunEvent(tracker, 'tool.result', { botId: groupOwner.botId, callId: event.data?.message?.toolCallId })
          scheduleGroupSettleCheck(tracker)
        } else if (event.type === 'turn/end') {
          tracker.roomHeardActivity = true
          syncRoomLines(tracker)
          scheduleGroupSettleCheck(tracker)
        }
      }
    }

    // Track single-Bot chat or task runs bound to this session.
    const trackers = activeSessionTrackers(sid)
    if (trackers.length === 0) return
    for (const tracker of trackers) {
      if (isTerminal(tracker.run.status)) continue
      if (tracker.run.target.kind === 'group') continue
      if (tracker.run.mode === 'chat' && (turn === undefined || tracker.chatTurn !== turn
        || (event.data?.turn !== undefined && event.data.turn !== turn.number))) continue

      if (event.type === 'turn/start') {
        const turnNum = event.data?.turn
        if (tracker.run.status === 'queued') {
          tracker.run.status = 'running'
          tracker.run.startedAtMs = Date.now()
          syncWorkMeta(tracker.run)
          emitRunEvent(tracker, 'run.started', { sessionId: sid, partId: sid, turn: turnNum })
        } else if (tracker.run.status === 'waiting_human') {
          clearWaitingHuman(tracker)
        }
      } else if (event.type === 'tool/call') {
        emitRunEvent(tracker, 'tool.call', {
          sessionId: sid,
          callId: event.data?.callId ?? null,
          name: event.data?.name ?? '',
        })
      } else if (event.type === 'tool/result') {
        emitRunEvent(tracker, 'tool.result', {
          sessionId: sid,
          callId: event.data?.message?.toolCallId ?? null,
        })
      } else if (event.type === 'deliverables/presented') {
        const presented = Array.isArray(event.data?.files) ? event.data.files : []
        presented.forEach((file, index) => {
          if (typeof file?.path !== 'string') return
          const ref = registerFile({
            kind: 'presented',
            sessionId: sid,
            botId: tracker.run.target.kind === 'bot' ? tracker.run.target.id : undefined,
            roomId: tracker.run.target.kind === 'group' ? tracker.run.target.id : undefined,
            seq: event.seq,
            index,
            name: file.name || file.path.split(/[\\/]/).pop() || 'file',
            mime: file.mime ?? 'application/octet-stream',
            size: Number.isFinite(file.size) ? file.size : null,
          })
          tracker.run.output.deliverables.push({
            fileRef: ref,
            name: file.name || file.path.split(/[\\/]/).pop() || 'file',
            mime: file.mime ?? 'application/octet-stream',
            size: Number.isFinite(file.size) ? file.size : null,
          })
        })
      } else if (event.type === 'assistant/message') {
        const messageUsage = event.data?.usage ?? usageChunk(event.data?.stream)
        if (messageUsage !== undefined) addUsage(tracker.run, messageUsage)
        const text = textOf(event.data?.message?.content ?? []).trim()
        if (text !== '' && text !== HANDOFF_ACK) {
          const bot = rt.botOf(tracker.run.target.id)
          tracker.run.output.messages.push({
            botId: tracker.run.target.id,
            name: bot?.name ?? tracker.run.target.name,
            text,
            time: Number.isFinite(event.time) ? event.time : Date.now(),
          })
          tracker.run.output.text = tracker.run.output.messages.map(m => m.text).join('\n\n')
        }
      } else if (event.type === 'turn/end') {
        // For task mode, bot-tasks.js / coordDb owns final task settlement.
        if (tracker.run.mode === 'task') continue
        tracker.chatTurn = undefined
        // If the Bot switched to a new part mid-run, follow the new part instead of settling.
        const currentChat = rt.chatOf(tracker.run.target.id)
        const live = rt.live.get(sid)
        if (currentChat && currentChat !== sid && (live?.switched === true || live?.lastSwitched === true)) {
          tracker.resumeSession = currentChat
          tracker.run.sessionId = currentChat
          tracker.run.partId = currentChat
          syncWorkMeta(tracker.run)
          continue
        }
        const reason = event.data?.reason
        if (reason?.kind === 'error') {
          const fail = turnFailure(reason.error)
          finishRun(tracker, 'failed', { error: { code: fail.code ?? 'bot/turn-failed', message: fail.message ?? 'Turn failed' } })
          continue
        }
        if (reason?.kind === 'aborted') {
          finishRun(tracker, 'stopped', { error: { code: 'api/stopped', message: 'Turn was stopped' } })
          continue
        }
        // Check if this turn paused to wait for a human card (question/view/secret/browser_hold).
        const pending = detectPendingAction(tracker)
        if (pending !== null) {
          const card = pending.kind === 'question' ? rt.own(state.questions, pending.sessionId)
            : pending.kind === 'view' ? rt.own(state.views, pending.sessionId) : undefined
          tracker.waitingReply = {
            sessionId: pending.sessionId,
            callId: card !== undefined || pending.kind === 'browser_hold' ? card?.callId ?? pending.actionId : undefined,
            secretKey: pending.kind === 'secret' ? `secret:${pending.actionId}` : undefined,
          }
          setWaitingHuman(tracker, pending)
          continue
        }
        finishRun(tracker, 'completed')
      }
    }
  }

  // Stream text deltas for active Bot chat/task runs.
  function handleAssistantStream({ agent, frame }) {
    const sid = agent?.id
    if (!sid) return
    const turn = sessionTurns.get(agent.session)
    if (frame?.type === 'start') {
      if (turn !== undefined && frame.turn === turn.number) turn.attemptId = frame.attemptId
      return
    }
    if (frame?.type === 'end') {
      if (turn !== undefined && frame.attemptId === turn.attemptId) turn.attemptId = undefined
      return
    }
    if (frame?.type !== 'chunk' || frame.chunk?.type !== 'text-delta') return
    const text = frame.chunk.text
    if (typeof text !== 'string' || text === '') return
    for (const tracker of activeSessionTrackers(sid)) {
      if (isTerminal(tracker.run.status) || tracker.run.target.kind === 'group') continue
      if (tracker.run.mode === 'chat' && (turn === undefined || tracker.chatTurn !== turn
        || frame.attemptId === undefined || frame.attemptId !== turn.attemptId)) continue
      if (tracker.run.status === 'queued') {
        tracker.run.status = 'running'
        tracker.run.startedAtMs ??= Date.now()
        syncWorkMeta(tracker.run)
        emitRunEvent(tracker, 'run.started', { sessionId: sid, partId: sid })
      }
      emitRunEvent(tracker, 'delta', { sessionId: sid, text })
    }
  }

  function attachListeners() {
    if (!reconciled) reconcileInterruptedApiRuns()
    if (offSessionEvent === null) offSessionEvent = ctx.on('session/event', handleSessionEvent)
    if (offStreamEvent === null) offStreamEvent = ctx.on('agent/assistant-stream', handleAssistantStream)
  }

  function detachListeners() {
    offSessionEvent?.()
    offSessionEvent = null
    offStreamEvent?.()
    offStreamEvent = null
    sessionTurns = new WeakMap()
    liveSessionTurns = new Map()
  }

  // Track approval open/settled transitions for active runs.
  const offApproval = rt.onApproval?.((kind, data) => {
    for (const tracker of active.values()) {
      if (isTerminal(tracker.run.status)) continue
      if (kind === 'settled') {
        // Clear `waiting_human` by the tracked approval id; any closed approval in the
        // Run's room may also release a SQLite Work hold, so re-check room settlement.
        const tracked = tracker.run.pendingAction?.kind === 'approval' && tracker.run.pendingAction.actionId === data?.id
        if (tracked) clearWaitingHuman(tracker)
        if (tracker.run.target.kind === 'group'
          && (tracked || (data?.roomId !== undefined && data.roomId === tracker.run.target.id && tracksGroupWork(tracker)))) {
          scheduleGroupSettleCheck(tracker)
        }
        continue
      }
      if (kind !== 'open') continue
      const match = tracker.run.target.kind === 'group'
        ? tracksGroupWork(tracker) && matchesGroupApproval(tracker, data)
        : matchesRunApproval(tracker, data, { requireChatTurn: true })
      if (!match) continue
      setWaitingHuman(tracker, approvalActionOf(data))
    }
  })

  // Track background task completion/failure/stop for `mode: 'task'` runs (both live trackers
  // and tasks that survived a host restart without an in-memory tracker).
  const offTaskEvent = rt.onTaskEvent?.((payload) => {
    const tracker = activeTaskTracker(payload?.taskId)
    if (tracker && !isTerminal(tracker.run.status)) {
      if (payload.type === 'task.waiting_approval') {
        const pending = detectPendingAction(tracker)
        if (pending !== null) setWaitingHuman(tracker, pending)
      } else if (payload.type === 'task.resumed') {
        clearWaitingHuman(tracker)
      } else if (payload.type === 'task.completed') {
        finishRun(tracker, 'completed', { text: payload.summary })
      } else if (payload.type === 'task.failed') {
        finishRun(tracker, 'failed', { error: { code: 'task/failed', message: payload.error ?? 'Background task failed' } })
      } else if (payload.type === 'task.stopped' || payload.type === 'task.interrupted') {
        finishRun(tracker, 'stopped', { error: { code: payload.type === 'task.interrupted' ? 'api/host-restarted' : 'api/stopped', message: payload.error ?? 'Background task stopped' } })
      }
      return
    }
    if (!payload?.taskId || !['task.completed', 'task.failed', 'task.stopped', 'task.interrupted'].includes(payload.type)) return
    const db = writableDb()
    if (!db) return
    try {
      const linked = db.listWorks({ limit: 1_000 }).find(w => w.apiRunId === null && (w.meta?.taskId === payload.taskId || w.workId === `task:${payload.taskId}`))
      const linkedApiRunId = linked?.meta?.apiRunId
      if (typeof linkedApiRunId !== 'string' || linkedApiRunId === '' || active.has(linkedApiRunId)) return
      const apiWork = db.getWork(workIdOf(linkedApiRunId))
      const rec = apiWork ? recordFromWork(apiWork) : undefined
      if (!apiWork || !rec || isTerminal(rec.status)) return
      const mappedStatus = payload.type === 'task.completed' ? 'done' : payload.type === 'task.failed' ? 'failed' : 'stopped'
      const mappedError = payload.type === 'task.failed'
        ? { code: 'task/failed', message: String(payload.error ?? 'Background task failed') }
        : payload.type === 'task.interrupted'
          ? { code: 'api/host-restarted', message: String(payload.error ?? 'Background task interrupted') }
          : payload.type === 'task.stopped'
            ? { code: 'api/stopped', message: String(payload.error ?? 'Background task stopped') }
            : undefined
      db.transaction(() => {
        applyLinkedTaskState(db, apiWork, rec, {
          ...linked,
          status: mappedStatus,
          ...(payload.summary !== undefined ? { resultSummary: payload.summary } : {}),
          ...(mappedError !== undefined ? { error: mappedError } : {}),
        }, Date.now())
      })
    } catch { /* best-effort */ }
  })

  // React to coordination-db work settlements (tasks & group room works).
  const offWorkSettled = rt.onWorkSettled?.(({ work, outcome, summary, error }) => {
    if (!work || work.apiRunId !== null) return
    if (work.roomId) {
      tryPendingGroupLaunches(work.roomId)
      for (const tracker of activeGroupTrackers(work.roomId)) {
        tracker.roomHeardActivity = true
        syncRoomLines(tracker)
        scheduleGroupSettleCheck(tracker)
      }
    }
    const legacyTaskId = work.meta?.taskId ?? work.meta?.legacyTaskId ?? (work.workId.startsWith('task:') ? work.workId.slice(5) : undefined)
    const tracker = activeTaskTracker(legacyTaskId)
    if (tracker && !isTerminal(tracker.run.status)) {
      if (outcome === 'done') finishRun(tracker, 'completed', { text: summary ?? work.resultSummary })
      else if (outcome === 'failed') finishRun(tracker, 'failed', { error: { code: error?.code ?? 'task/failed', message: error?.message ?? 'Background task failed' } })
      else finishRun(tracker, 'stopped', { error: { code: error?.code ?? 'api/stopped', message: error?.message ?? 'Background task stopped' } })
      return
    }
    // Reconcile a persisted API Run whose linked task survived restart without an in-memory tracker.
    const linkedApiRunId = work.meta?.apiRunId
    if (typeof linkedApiRunId === 'string' && linkedApiRunId !== '' && !active.has(linkedApiRunId)) {
      const db = writableDb()
      if (db) {
        try {
          const apiWork = db.getWork(workIdOf(linkedApiRunId))
          const rec = apiWork ? recordFromWork(apiWork) : undefined
          if (apiWork && rec && !isTerminal(rec.status)) {
            db.transaction(() => {
              const latestLinked = db.getWork(work.workId) ?? work
              applyLinkedTaskState(db, apiWork, rec, {
                ...latestLinked,
                status: outcome === 'done' ? 'done' : outcome === 'failed' ? 'failed' : 'stopped',
                ...(summary !== undefined ? { resultSummary: summary } : {}),
                ...(error !== undefined ? { error } : {}),
              }, Date.now())
            })
          }
        } catch { /* best-effort */ }
      }
    }
  })

  // Also watch state saves for card dismissals, question/view settlement, and group progress.
  const offSaved = rt.onSaved?.(() => {
    for (const tracker of active.values()) {
      if (isTerminal(tracker.run.status)) continue
      if (groupSecretForAction(tracker)?.closedByStop === true) {
        stopForClosedCard(tracker)
        continue
      }
      const action = tracker.run.pendingAction
      const waitsForCard = tracker.waitingReply?.callId !== undefined && (action?.kind === 'question' || action?.kind === 'view')
      if (tracker.run.status === 'waiting_human' && !waitsForCard && !awaitsGroupSecretReply(tracker)) {
        const current = detectPendingAction(tracker)
        if (current === null) clearWaitingHuman(tracker)
      }
      if (tracksGroupWork(tracker) && tracker.roomHeardActivity) {
        scheduleGroupSettleCheck(tracker)
      }
    }
    tryPendingGroupLaunches()
  })

  function releaseAllAttachments(attachments) {
    if (!Array.isArray(attachments)) return
    for (const attachment of attachments) attachment.release?.()
  }

  async function sendChatPrompt(tracker, principal, text, attachments, requestSignal) {
    const { run: record, uploadAbort } = tracker
    const dispatchSignal = requestSignal ? AbortSignal.any([requestSignal, uploadAbort.signal]) : uploadAbort.signal
    const checkFileDispatch = async () => {
      await auth?.reloadTokensAsync?.()
      if (requestSignal?.aborted) throw Object.assign(new Error('Client closed request'), { status: 499, code: 'api/client-closed' })
      if (disposed || isTerminal(record.status)) {
        throw Object.assign(new Error('Run ended before dispatch'), { status: 409, code: 'api/cancelled' })
      }
      assertRunAuthorized(record, principal)
      if (!writes()) throw Object.assign(new Error('Host is read-only'), { status: 503, code: 'bot/read-only' })
    }
    try {
      const content = text === '' ? [] : [{ type: 'text', text }]
      const files = []
      for (const attachment of attachments) {
        if (attachment.mime !== undefined) {
          await checkFileDispatch()
          const bytes = await attachment.load(dispatchSignal)
          content.push({ type: 'image', mediaType: attachment.mime, data: bytes.toString('base64') })
        } else {
          files.push({ id: attachment.id, name: attachment.name, load: attachment.load, contentIndex: content.length + files.length })
        }
      }
      const result = await rt.sendUser({
        sessionId: record.target.id,
        content,
        requestId: record.requestId,
        idempotencyKey: record.requestId,
        files,
        checkFileDispatch,
        dispatchSignal,
        fileReceipts: files.length > 0 ? (tracker.fileReceipts ??= new Map()) : undefined,
        beforePrompt: record.target.kind === 'bot' ? () => { tracker.dispatched = true } : undefined,
      })
      if (result?.deferred !== true) {
        for (const attachment of attachments) {
          attachment.markConsumed?.()
          attachment.release?.()
        }
      }
      return result
    } catch (error) {
      // Underlying readFile / uploadStream rejects with a raw AbortError / DOMException
      // when the client disconnects mid-transfer. Normalize before-dispatch client aborts
      // so the caller releases Idempotency-Key instead of permanently caching a failed Run.
      if (!tracker.dispatched && requestSignal?.aborted && error?.code !== 'api/client-closed') {
        throw Object.assign(new Error('Client closed request'), { status: 499, code: 'api/client-closed', cause: error })
      }
      throw error
    }
  }

  function releasePreDispatchIdempotency(record, idemKey) {
    if (idemKey === undefined) return
    const db = writableDb()
    if (db) {
      try { db.clearApiIdempotencyKey?.(workIdOf(record.runId)) } catch { /* best-effort */ }
    } else if (memIdem.get(idemKey)?.runId === record.runId) {
      memIdem.delete(idemKey)
    }
  }

  async function startBotRun({ principal, bot, text, mode = 'chat', title, attachments = [], idempotencyKey, signal, acquireStreamLease }) {
    if (!writes()) throw Object.assign(new Error('Host is read-only'), { status: 503, code: 'bot/read-only' })
    if (mode === 'task') {
      throw Object.assign(
        new Error('External API mode="task" was retired because per-Bot background task sessions were removed (#2808). Use mode="chat" instead.'),
        { status: 410, code: 'bot/unsupported' },
      )
    }
    const cleanMode = 'chat'
    const cleanText = String(text ?? '').trim()
    if (cleanText === '' && attachments.length === 0) {
      throw Object.assign(new Error('Message text or attachments required'), { status: 400, code: 'api/invalid' })
    }
    assertValidIdempotencyKey(idempotencyKey)

    // A streaming caller takes its SSE connection lease here — after every
    // side-effect-free validation of the request itself, before any run slot,
    // idempotency replay, or dispatch — so validation failures never consume
    // or probe the capped SSE slots.
    if (typeof acquireStreamLease === 'function') acquireStreamLease()

    // Idempotency check before acquiring a run slot or sending anything.
    const idemRecord = checkIdempotency({
      tokenId: principal.keyId,
      targetKind: 'bot',
      targetId: bot.id,
      idempotencyKey,
      payload: { targetKind: 'bot', targetId: bot.id, mode: cleanMode, text: cleanText, title: title ?? null, attachments: attachments.map(a => a.fingerprint ?? a.id ?? a.name) },
    })
    if (idemRecord.replay !== undefined) {
      for (const attachment of attachments) attachment.markConsumed?.()
      return { run: idemRecord.replay, replayed: true }
    }

    const slot = auth.acquireRunSlot(principal)
    if (!slot.ok) throw Object.assign(new Error(slot.message), { status: slot.status, code: slot.code, details: slot.details })

    const runId = newRunId()
    const requestId = `api:${principal.keyId}:${runId}`
    const now = Date.now()
    const record = {
      runId,
      requestId,
      tokenId: principal.keyId,
      tokenName: principal.name,
      target: { kind: 'bot', id: bot.id, name: bot.name },
      mode: cleanMode,
      status: 'queued',
      createdAtMs: now,
      startedAtMs: null,
      finishedAtMs: null,
      sessionId: rt.chatOf(bot.id) ?? null,
      partId: rt.chatOf(bot.id) ?? null,
      taskId: null,
      output: { text: '', truncated: false, fullFileRef: null, messages: [], deliverables: [] },
      pendingAction: null,
      usage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, calls: 0 },
      error: null,
    }
    const tracker = {
      run: record,
      requestId,
      sessions: new Set(),
      dispatched: false,
      events: [],
      eventSeq: 0,
      listeners: new Set(),
      waiters: [],
      settleCheckQueued: false,
      lastRoomSeq: 0,
      roomHeardActivity: false,
      releaseSlot: slot.release,
      uploadAbort: new AbortController(),
    }
    active.set(runId, tracker)
    byRequestId.set(requestId, runId)
    if (idemRecord.key !== undefined) {
      inflightIdem.set(idemRecord.key, { fingerprint: idemRecord.fingerprint, record })
    }

    // Persist API work + Idempotency-Key in SQLite BEFORE any side-effecting dispatch
    // so a crash after `startTask`/`sendUser` never drops the Run or duplicates on retry.
    try {
      persistCreateWork(record, {
        idempotencyKey: idemRecord.key ?? null,
        idempotencyFingerprint: idemRecord.fingerprint,
        inputText: cleanText,
        attachmentCount: attachments.length,
      })
    } catch (error) {
      if (idemRecord.key !== undefined) inflightIdem.delete(idemRecord.key)
      byRequestId.delete(requestId)
      active.delete(runId)
      tracker.releaseSlot?.()
      tracker.releaseSlot = null
      throw error
    }

    try {
      if (cleanMode === 'task') {
        const fromSessionId = rt.chatOf(bot.id)
        const taskTitle = String(title ?? '').trim() || cleanText.replace(/\s+/g, ' ').slice(0, 60) || 'API task'
        const started = await rt.startTask(fromSessionId, { title: taskTitle, brief: cleanText }, undefined, { api: true, apiRunId: runId })
        record.taskId = started.id
        record.sessionId = started.sessionId
        record.partId = started.sessionId
        record.status = 'running'
        record.startedAtMs = Date.now()
        tracker.sessions.add(started.sessionId)
        emitRunEvent(tracker, 'run.started', { sessionId: started.sessionId, partId: started.sessionId, taskId: started.id })
      } else {
        await sendChatPrompt(tracker, principal, cleanText, attachments, signal)
        const afterSid = rt.chatOf(bot.id)
        if (afterSid && record.status === 'queued') {
          record.sessionId = afterSid
          record.partId = afterSid
        }
      }
      syncWorkMeta(record)
      if (idemRecord.key !== undefined) inflightIdem.delete(idemRecord.key)
      return { run: toPublicView(record), replayed: false }
    } catch (error) {
      if (idemRecord.key !== undefined) inflightIdem.delete(idemRecord.key)
      if (record.status === 'stopped' && !tracker.dispatched) return { run: toPublicView(record), replayed: false }
      finishRun(tracker, 'failed', { error: { code: error?.code ?? 'api/send-failed', message: error?.message ?? String(error) } })
      if (!tracker.dispatched && error?.code === 'api/client-closed') {
        releasePreDispatchIdempotency(record, idemRecord.key)
      }
      throw error
    }
  }

  async function startGroupRun({ principal, room, text, mentions = [], attachments = [], idempotencyKey, signal, acquireStreamLease }) {
    // Until the tracker is persisted and registered, NOTHING owns the
    // attachments or the acquired run slot yet. A single `finally` umbrella
    // covers the ENTIRE pre-handoff region — read-only checks, text coercion,
    // key format validation, SSE lease acquisition, mentions resolution,
    // idempotency lookup/replay, run-slot acquisition, tracker construction,
    // and SQLite persistence — so any early return or thrown error releases
    // both the attachments and any acquired run slot idempotently.
    let handedOff = false
    let slot = null
    let cleanText
    let idemRecord
    let roomSid
    let record
    let launching = false
    let tracker
    try {
      if (!writes()) {
        throw Object.assign(new Error('Host is read-only'), { status: 503, code: 'bot/read-only' })
      }
      cleanText = String(text ?? '').trim()
      if (cleanText === '' && attachments.length === 0) {
        throw Object.assign(new Error('Message text or attachments required'), { status: 400, code: 'api/invalid' })
      }
      assertValidIdempotencyKey(idempotencyKey)
      if (typeof acquireStreamLease === 'function') acquireStreamLease()
      // Prepend explicit @mentions if the caller passed `mentions` not already in the body.
      if (Array.isArray(mentions) && mentions.length > 0) {
        const prefix = []
        for (const ref of mentions) {
          const member = rt.botOf(ref) ?? room.members.map(id => rt.botOf(id)).find(b => b?.name === ref)
          if (member !== undefined && room.members.includes(member.id) && !cleanText.includes(`@${member.name}`)) {
            prefix.push(`@${member.name}`)
          }
        }
        if (prefix.length > 0) cleanText = `${prefix.join(' ')} ${cleanText}`.trim()
      }

      idemRecord = checkIdempotency({
        tokenId: principal.keyId,
        targetKind: 'group',
        targetId: room.id,
        idempotencyKey,
        payload: { targetKind: 'group', targetId: room.id, text: cleanText, mentions, attachments: attachments.map(a => a.fingerprint ?? a.id ?? a.name) },
      })
      if (idemRecord.replay !== undefined) {
        for (const attachment of attachments) attachment.markConsumed?.()
        return { run: idemRecord.replay, replayed: true }
      }

      const acquiredSlot = auth.acquireRunSlot(principal)
      if (!acquiredSlot.ok) {
        throw Object.assign(new Error(acquiredSlot.message), { status: acquiredSlot.status, code: acquiredSlot.code, details: acquiredSlot.details })
      }
      slot = acquiredSlot

      const runId = newRunId()
      const requestId = `api:${principal.keyId}:${runId}`
      const now = Date.now()
      roomSid = rt.sessionOfRoom(room)
      record = {
        runId,
        requestId,
        tokenId: principal.keyId,
        tokenName: principal.name,
        target: { kind: 'group', id: room.id, name: room.name },
        mode: 'chat',
        status: 'queued',
        createdAtMs: now,
        startedAtMs: null,
        finishedAtMs: null,
        sessionId: roomSid ?? room.id,
        partId: roomSid ?? room.id,
        taskId: null,
        output: { text: '', truncated: false, fullFileRef: null, messages: [], deliverables: [] },
        pendingAction: null,
        usage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, calls: 0 },
        error: null,
      }
      tracker = {
        run: record,
        requestId,
        sessions: new Set([roomSid ?? room.id]),
        dispatched: false,
        events: [],
        eventSeq: 0,
        listeners: new Set(),
        waiters: [],
        settleCheckQueued: false,
        lastRoomSeq: Number(room.seq ?? 0),
        roomHeardActivity: false,
        releaseSlot: slot.release,
        releaseAttachments: () => releaseAllAttachments(attachments),
        uploadAbort: new AbortController(),
        tryLaunch: null,
        requestSignal: signal,
      }
      active.set(runId, tracker)
      byRequestId.set(requestId, runId)
      if (idemRecord.key !== undefined) {
        inflightIdem.set(idemRecord.key, { fingerprint: idemRecord.fingerprint, record })
      }

      // Persist group API work + Idempotency-Key in SQLite BEFORE launching into the room.
      try {
        persistCreateWork(record, {
          idempotencyKey: idemRecord.key ?? null,
          idempotencyFingerprint: idemRecord.fingerprint,
          inputText: cleanText,
          attachmentCount: attachments.length,
        })
      } catch (error) {
        if (idemRecord.key !== undefined) inflightIdem.delete(idemRecord.key)
        byRequestId.delete(requestId)
        active.delete(runId)
        tracker.releaseAttachments = null
        tracker.releaseSlot = null
        throw error
      }
      handedOff = true
    } finally {
      if (!handedOff) {
        releaseAllAttachments(attachments)
        slot?.release?.()
      }
    }

    const launch = async () => {
      if (disposed || launching || tracker.dispatched || isTerminal(record.status)) return
      const currentRoomSid = rt.sessionOfRoom(room) ?? roomSid
      if (isRoomBusyForLaunch(room.id, currentRoomSid, tracker)) {
        deferGroupLaunch(tracker)
        return
      }
      launching = true
      pendingGroupLaunches.delete(tracker)
      try {
        tracker.lastRoomSeq = Number(room.seq ?? 0)
        syncRoomFeedTap()
        // IM origin follows the admitted user/message in the IM event listener.
        const result = await sendChatPrompt(tracker, principal, cleanText, attachments, tracker.requestSignal)
        if (result?.deferred === true) deferGroupLaunch(tracker)
        syncWorkMeta(record)
        if (idemRecord.key !== undefined) inflightIdem.delete(idemRecord.key)
      } catch (error) {
        if (idemRecord.key !== undefined) inflightIdem.delete(idemRecord.key)
        finishRun(tracker, 'failed', { error: { code: error?.code ?? 'api/send-failed', message: error?.message ?? String(error) } })
        if (!tracker.dispatched && error?.code === 'api/client-closed') {
          releasePreDispatchIdempotency(record, idemRecord.key)
        }
      } finally {
        launching = false
      }
    }
    tracker.tryLaunch = launch
    await launch()
    // A queued Run belongs to the API, even after its successful POST has returned.
    tracker.requestSignal = undefined
    if (!tracker.dispatched && !isTerminal(record.status)) {
      syncWorkMeta(record)
      if (idemRecord.key !== undefined) inflightIdem.delete(idemRecord.key)
    }
    return { run: toPublicView(record), replayed: false }
  }

  function checkIdempotency({ tokenId, targetKind, targetId, idempotencyKey, payload }) {
    if (!reconciled) reconcileInterruptedApiRuns()
    assertValidIdempotencyKey(idempotencyKey)
    if (idempotencyKey === undefined || idempotencyKey === null || idempotencyKey === '') return {}
    const clean = String(idempotencyKey).trim()
    const key = `${tokenId}\0${targetKind}\0${targetId}\0${clean}`
    const fingerprint = fingerprintOf(payload)

    const inflight = inflightIdem.get(key)
    if (inflight !== undefined) {
      if (inflight.fingerprint !== fingerprint) {
        throw Object.assign(new Error('Idempotency-Key was already used with a different request payload'), { status: 409, code: 'api/idempotency-conflict' })
      }
      return { replay: toPublicView(inflight.record) }
    }

    const db = readableDb()
    if (db) {
      try {
        const work = db.getWorkByApiIdempotencyKey(key)
        if (work !== undefined) {
          const prev = active.get(work.apiRunId)?.run ?? recordFromWork(work)
          const savedFp = work.apiMeta?.idempotencyFingerprint
          if (savedFp !== undefined && savedFp !== fingerprint) {
            throw Object.assign(new Error('Idempotency-Key was already used with a different request payload'), { status: 409, code: 'api/idempotency-conflict' })
          }
          if (prev !== undefined) return { replay: toPublicView(prev) }
        }
      } catch (error) {
        if (error?.code === 'api/idempotency-conflict') throw error
      }
    } else {
      const existing = memIdem.get(key)
      if (existing !== undefined) {
        if (existing.fingerprint !== fingerprint) {
          throw Object.assign(new Error('Idempotency-Key was already used with a different request payload'), { status: 409, code: 'api/idempotency-conflict' })
        }
        const prev = memRuns.get(existing.runId)
        if (prev !== undefined) return { replay: toPublicView(prev) }
      }
    }
    return { key, fingerprint }
  }

  function getRunForPrincipal(runId, principal) {
    const record = loadRunRecord(runId)
    if (record === undefined) return { ok: false, status: 404, code: 'run/not-found', message: 'Run not found' }
    // Verify the caller still has access to the target (handles revoked or newly-private Bots).
    if (record.target.kind === 'bot') {
      const access = principal.assertBotAccess(record.target.id)
      if (!access.ok) return access
    } else if (record.target.kind === 'group') {
      const access = principal.assertRoomAccess(record.target.id)
      if (!access.ok) return access
    }
    return { ok: true, run: toPublicView(record), record }
  }

  function listRunsForPrincipal(principal, { limit = 50, targetId, status } = {}) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 50))
    const list = []
    for (const record of listAllRunRecords()) {
      if (targetId && record.target.id !== targetId) continue
      if (status && record.status !== status) continue
      const allowed = record.target.kind === 'bot'
        ? principal.canAccessBot(record.target.id)
        : principal.canAccessRoom(record.target.id)
      if (!allowed) continue
      list.push(record)
    }
    list.sort((a, b) => b.createdAtMs - a.createdAtMs)
    return list.slice(0, cap).map(toPublicView)
  }

  function assertRunAuthorized(record, principal) {
    if (!principal) return
    const tokenErr = principal.currentError?.()
    if (tokenErr) {
      throw Object.assign(new Error(tokenErr.message), { status: tokenErr.status, code: tokenErr.code })
    }
    if (principal.isCurrent?.() === false) {
      throw Object.assign(new Error('Token authorization changed'), { status: 403, code: 'api/token-changed' })
    }
    if (record.target.kind === 'bot') {
      const access = principal.assertBotAccess?.(record.target.id)
      if (access && !access.ok) {
        throw Object.assign(new Error(access.message), { status: access.status, code: access.code })
      }
    } else if (record.target.kind === 'group') {
      const access = principal.assertRoomAccess?.(record.target.id)
      if (access && !access.ok) {
        throw Object.assign(new Error(access.message), { status: access.status, code: access.code })
      }
    }
  }

  async function waitForRun(runId, waitSeconds, { principal, signal } = {}) {
    const record = loadRunRecord(runId)
    if (record === undefined) return null
    if (principal) await auth?.reloadTokensAsync?.()
    assertRunAuthorized(record, principal)
    if (signal?.aborted) {
      throw Object.assign(new Error('Client closed request'), { status: 499, code: 'api/client-closed' })
    }
    if (isTerminal(record.status) || record.status === 'waiting_human') return toPublicView(record)
    const tracker = active.get(runId)
    if (tracker === undefined) return toPublicView(record)
    const ms = Math.max(0, Math.min(300_000, Math.round(Number(waitSeconds) * 1_000)))
    if (ms === 0) return toPublicView(record)
    const snapshot = await new Promise((resolve, reject) => {
      let settled = false
      let timer
      let expiryTimer
      let offTokenChange
      let offSavedWait
      const cleanup = () => {
        if (timer !== undefined) { clearTimeout(timer); timer = undefined }
        if (expiryTimer !== undefined) { clearTimeout(expiryTimer); expiryTimer = undefined }
        offTokenChange?.()
        offTokenChange = undefined
        offSavedWait?.()
        offSavedWait = undefined
        signal?.removeEventListener?.('abort', onAbort)
        const idx = tracker.waiters.indexOf(done)
        if (idx >= 0) tracker.waiters.splice(idx, 1)
      }
      const fail = (error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
      const done = (snap) => {
        if (settled) return
        settled = true
        cleanup()
        try {
          assertRunAuthorized(record, principal)
        } catch (error) {
          reject(error)
          return
        }
        resolve(snap)
      }
      const onAbort = () => {
        fail(Object.assign(new Error('Client closed request'), { status: 499, code: 'api/client-closed' }))
      }
      const checkAuth = () => {
        try {
          assertRunAuthorized(record, principal)
        } catch (error) {
          fail(error)
        }
      }
      tracker.waiters.push(done)
      timer = setTimeout(() => done(toPublicView(record)), ms)
      timer.unref?.()
      if (principal) {
        offTokenChange = auth?.onTokenChange?.(checkAuth)
        offSavedWait = rt.onSaved?.(checkAuth)
        if (typeof principal.expiresAt === 'number' && Number.isFinite(principal.expiresAt)) {
          const remaining = principal.expiresAt - Date.now()
          if (remaining <= 0) {
            checkAuth()
            return
          }
          if (remaining < ms) {
            expiryTimer = setTimeout(checkAuth, remaining)
            expiryTimer.unref?.()
          }
        }
      }
      if (signal) {
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener?.('abort', onAbort, { once: true })
      }
      if (principal) checkAuth()
    })
    if (principal) {
      await auth?.reloadTokensAsync?.()
      assertRunAuthorized(record, principal)
    }
    return snapshot
  }

  function subscribeRun(runId, listener, { lastEventId } = {}) {
    const record = loadRunRecord(runId)
    if (record === undefined) return null
    const tracker = active.get(runId)
    if (tracker === undefined) {
      // Already settled and evicted from live buffer: send terminal snapshot directly.
      listener({ id: `${runId}:final`, event: `run.${record.status}`, data: toPublicView(record) })
      return () => {}
    }
    let startIndex = 0
    if (typeof lastEventId === 'string' && lastEventId !== '') {
      const found = tracker.events.findIndex(item => item.id === lastEventId)
      if (found >= 0) startIndex = found + 1
    }
    for (let i = startIndex; i < tracker.events.length; i += 1) {
      listener(tracker.events[i])
    }
    if (isTerminal(record.status)) return () => {}
    tracker.listeners.add(listener)
    return () => tracker.listeners.delete(listener)
  }

  function withdrawQueuedGroupPrompt(agent, message) {
    try {
      agent.inbox.remove(message.id)
    } catch (error) {
      rt.warn('ds-bot: withdrawing an external API group prompt failed: %s', error)
    }
  }

  // The SDK can complete prompt admission after the caller starts cancellation.
  // Discard the exact late inbox occurrence before it can wake a turn.
  const offGroupPromptInsertion = ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    const tracker = active.get(byRequestId.get(message.source?.rpcId))
    if (tracker?.withdrawPendingGroupPrompt === true) withdrawQueuedGroupPrompt(agent, message)
  })

  function withdrawPendingGroupPrompt(record, tracker) {
    if (record.requestId === undefined) return
    const registry = ctx.get?.('agents')
    const room = rt.roomOf(record.target.id)
    const currentSid = room === undefined ? undefined : rt.sessionOfRoom(room)
    for (const sid of new Set([tracker?.dispatchSessionId, record.sessionId, currentSid])) {
      if (sid === undefined) continue
      const agent = registry?.get(sid)
      if (agent?.inbox === undefined) continue
      for (const message of [...agent.inbox.nextStep, ...agent.inbox.nextTurn]) {
        if (message.source?.rpcId === record.requestId) withdrawQueuedGroupPrompt(agent, message)
      }
    }
  }

  async function cancelRun(runId, principal) {
    const found = getRunForPrincipal(runId, principal)
    if (!found.ok) return found
    const { record } = found
    if (isTerminal(record.status)) return { ok: true, run: toPublicView(record) }
    const tracker = active.get(record.runId)
    if (tracker?.dispatched === false) {
      finishRun(tracker, 'stopped', { error: { code: 'api/cancelled', message: 'Cancelled before dispatch' } })
      return { ok: true, run: toPublicView(record) }
    }
    if (record.target.kind === 'group') {
      if (tracker !== undefined && tracksGroupWork(tracker)) {
        await rt.stopRoomWork?.(record.target.id)
      } else {
        if (tracker !== undefined) tracker.withdrawPendingGroupPrompt = true
        withdrawPendingGroupPrompt(record, tracker)
      }
    } else if (record.mode === 'task' && record.taskId) {
      await rt.stopTask?.(record.target.id, record.taskId, 'cancelled via API')
    } else {
      await rt.stopChat?.(record.target.id)
    }
    if (tracker !== undefined) {
      finishRun(tracker, 'stopped', { error: { code: 'api/cancelled', message: 'Cancelled via API' } })
    } else {
      record.status = 'stopped'
      record.finishedAtMs = Date.now()
      record.pendingAction = null
      record.error = { code: 'api/cancelled', message: 'Cancelled via API' }
      settlePersistedWork(record)
    }
    return { ok: true, run: toPublicView(record) }
  }

  async function respondToRun(runId, principal, body = {}) {
    if (typeof body.actionId !== 'string' || body.actionId.trim() === '') {
      return { ok: false, status: 400, code: 'api/invalid', message: 'actionId is required' }
    }
    const found = getRunForPrincipal(runId, principal)
    if (!found.ok) return found
    const { record } = found
    const tracker = active.get(record.runId)
    if (record.status !== 'waiting_human' || record.pendingAction === null) {
      return { ok: false, status: 409, code: 'run/not-waiting', message: 'This run is not waiting for human input' }
    }
    const action = record.pendingAction
    if (body.actionId !== action.actionId) {
      return { ok: false, status: 409, code: 'run/stale-action', message: 'Pending action id does not match' }
    }
    if (action.kind === 'approval') {
      const live = (rt.approvalsView?.() ?? []).find(entry => entry.id === action.actionId && entry.sessionId === action.sessionId && entry.botId === action.botId && entry.answerable === true)
      if (!live) return { ok: false, status: 409, code: 'run/stale-action', message: 'This approval is no longer open' }
      const effectiveTracker = tracker ?? { run: record, sessions: new Set(record.sessionId ? [record.sessionId] : []) }
      if (!matchesRunApproval(effectiveTracker, live)) {
        return { ok: false, status: 409, code: 'run/stale-action', message: 'This approval is no longer open' }
      }
      if (rt.isPrivacyApproval?.(live.id) === true) {
        return { ok: false, status: 403, code: 'api/action-not-permitted', message: 'Privacy approvals must be completed by the user on the computer or phone' }
      }
      if (rt.isLocalOnlyApproval?.(live.id) === true) {
        return { ok: false, status: 403, code: 'api/action-not-permitted', message: 'This approval must be completed by the user on the computer or phone' }
      }
    }
    if (action.kind === 'question' && rt.own(state.questions, action.sessionId)?.id !== action.actionId) {
      return { ok: false, status: 409, code: 'run/stale-action', message: 'This question is no longer open' }
    }
    if (action.kind === 'secret' || action.kind === 'browser_hold' || action.canRespondViaApi !== true) {
      return { ok: false, status: 403, code: 'api/action-not-permitted', message: `Action "${action.kind}" must be completed by the user on the computer or phone` }
    }

    if (action.kind === 'approval') {
      if (!principal.hasScope('approval')) {
        return { ok: false, status: 403, code: 'api/scope-required', message: 'The "approval" scope is required to answer tool approvals' }
      }
      const choice = String(body.choice ?? body.answer ?? '').trim()
      if (choice !== 'allow' && choice !== 'reject') {
        return { ok: false, status: 400, code: 'api/invalid', message: 'choice must be "allow" or "reject"' }
      }
      try {
        rt.answerApproval(action.actionId, choice, { channel: 'api' })
      } catch (error) {
        if (error?.code === 'bot/refused') {
          return { ok: false, status: 403, code: 'api/action-not-permitted', message: error.message || 'This approval must be completed by the user on the computer or phone' }
        }
        if (error?.code === 'bot/stale') {
          return { ok: false, status: 409, code: 'run/stale-action', message: 'This approval is no longer open' }
        }
        throw error
      }
      if (tracker !== undefined) clearWaitingHuman(tracker)
      return { ok: true, run: toPublicView(record) }
    }

    if (action.kind === 'question') {
      if (!principal.hasScope('message')) {
        return { ok: false, status: 403, code: 'api/scope-required', message: 'The "message" scope is required to answer questions' }
      }
      let normalized = body.answer
      const question = rt.own(state.questions, action.sessionId)
      const labels = new Set((question.options ?? []).map(opt => typeof opt === 'string' ? opt : opt?.label).filter(label => typeof label === 'string'))
      const customAllowed = question.allowCustom === true || labels.size === 0
      if (typeof normalized === 'string') {
        normalized = labels.has(normalized) ? { selected: [normalized] } : { custom: normalized }
      } else if (Array.isArray(normalized)) {
        normalized = { selected: normalized }
      }
      if (!normalized || typeof normalized !== 'object'
        || Object.keys(normalized).some(key => !['selected', 'custom'].includes(key))
        || (normalized.selected !== undefined && (!Array.isArray(normalized.selected)
          || normalized.selected.some(label => typeof label !== 'string' || !labels.has(label))
          || (question.multiSelect !== true && normalized.selected.length > 1)))
        || (normalized.custom !== undefined && (!customAllowed || typeof normalized.custom !== 'string'))
        || (!(normalized.selected?.length) && !(normalized.custom?.trim()))) {
        return { ok: false, status: 400, code: 'api/invalid', message: 'answer must contain valid question choices or permitted custom text' }
      }
      await rt.answerQuestion(action.sessionId, action.actionId, normalized, `api:${principal.keyId}:${record.runId}:q`)
      if (tracker !== undefined) clearWaitingHuman(tracker)
      return { ok: true, run: toPublicView(record) }
    }

    if (action.kind === 'view') {
      if (!principal.hasScope('message')) {
        return { ok: false, status: 403, code: 'api/scope-required', message: 'The "message" scope is required to answer views' }
      }
      const pending = rt.own(state.views, action.sessionId)
      if (pending === undefined || pending.id !== action.actionId) {
        return { ok: false, status: 409, code: 'run/stale-action', message: 'This view is no longer open' }
      }
      const checked = validateViewAnswer(pending.view, body.action, body.values)
      if (checked.error !== undefined) {
        return { ok: false, status: 400, code: 'api/invalid', message: checked.error }
      }
      const reply = viewReply(pending, body.action, body.values)
      if (reply === undefined) {
        return { ok: false, status: 400, code: 'api/invalid', message: 'Invalid view response' }
      }
      delete state.views[action.sessionId]
      try {
        await rt.ensureCapabilities(action.sessionId, { visible: true })
        const agent = await rt.resolveAgent(action.sessionId)
        agent.followup(createUserMessage({ content: [{ type: 'text', text: reply.text }], source: { ...reply.source, rpcId: `api:${principal.keyId}:${record.runId}:v` } }))
        await ctx.sessions.flush(agent.session)
      } catch (error) {
        state.views[action.sessionId] ??= pending
        throw error
      }
      const db = writableDb()
      if (db) {
        let wakeWorkId
        try {
          const wait = db.listWaits({ kind: 'user_question', status: 'open', targetId: `view:${action.actionId}`, limit: 1 })[0]
          if (wait !== undefined) {
            db.transaction(() => {
              db.resolveWait({
                waitId: wait.waitId,
                status: 'resolved',
                resolution: { kind: 'view', cardId: action.actionId, action: body.action },
                wake: false,
              })
              const openReq = db.listWaits({ workId: wait.workId, status: 'open', limit: 20 })
                .filter(item => item.required)
              if (openReq.length === 0) {
                const work = db.getWork(wait.workId)
                if (work && (work.status === 'waiting' || work.status === 'idle')) {
                  const unreadWaking = db.listInbox(wait.workId, { unreadOnly: true, includeNotes: false, limit: 1 })
                  if (unreadWaking.length > 0) {
                    db.requeueInterruptedWork(wait.workId, { reason: 'pending_inbox_after_user_question' })
                    wakeWorkId = wait.workId
                  }
                }
              }
            })
          }
        } catch { /* best-effort */ }
        if (wakeWorkId) void Promise.resolve(rt.kickScheduler?.({ workId: wakeWorkId })).catch(() => {})
      }
      await rt.save()
      if (tracker !== undefined) clearWaitingHuman(tracker)
      return { ok: true, run: toPublicView(record) }
    }

    return { ok: false, status: 400, code: 'api/invalid', message: 'Unsupported action kind' }
  }

  function apiViaView() {
    for (const sessionId of apiVia.keys()) {
      if (!rt.chatOwners.has(sessionId) && !rt.roomOwners.has(sessionId)) apiVia.delete(sessionId)
    }
    return Object.fromEntries([...apiVia.entries()].map(([sid, seqs]) => [sid, { ...seqs }]))
  }

  function dispose() {
    disposed = true
    if (rt.reconcileApiRuns === reconcileInterruptedApiRunsAsync) rt.reconcileApiRuns = undefined
    if (rt.onApiCardClosed === onApiCardClosed) rt.onApiCardClosed = undefined
    if (rt.prepareApiGroupPrompt === prepareApiGroupPrompt) rt.prepareApiGroupPrompt = undefined
    if (rt.stopBlockedPartRuns === stopBlockedPartRuns) rt.stopBlockedPartRuns = undefined
    detachListeners()
    offApproval?.()
    offTaskEvent?.()
    offWorkSettled?.()
    offGroupPromptInsertion?.()
    offFeed?.()
    offSaved?.()
    pendingGroupLaunches.clear()
    if (pendingLaunchTimer !== null) {
      clearTimeout(pendingLaunchTimer)
      pendingLaunchTimer = null
    }
    for (const tracker of active.values()) {
      tracker.uploadAbort?.abort()
      tracker.releaseAttachments?.()
      tracker.releaseAttachments = null
      for (const resolve of tracker.waiters.splice(0, tracker.waiters.length)) resolve(toPublicView(tracker.run))
    }
  }

  rt.reconcileApiRuns = reconcileInterruptedApiRunsAsync
  rt.onApiCardClosed = onApiCardClosed
  rt.prepareApiGroupPrompt = prepareApiGroupPrompt
  rt.stopBlockedPartRuns = stopBlockedPartRuns
  reconcileInterruptedApiRuns()

  return {
    attachListeners,
    detachListeners,
    reconcileInterruptedApiRunsAsync,
    startBotRun,
    startGroupRun,
    getRunForPrincipal,
    listRunsForPrincipal,
    waitForRun,
    subscribeRun,
    cancelRun,
    respondToRun,
    registerFile,
    getFileDescriptor,
    apiViaView,
    dispose,
  }
}
