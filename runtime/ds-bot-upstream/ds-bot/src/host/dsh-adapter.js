// Unified DSH execution adapter (D1–D4 dual-mode with 0.2.2-rc.5 fallback) and single
// coordination scheduler pump consuming `rt.coordDb` ready cards in strict priority order.
import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { DISPATCH_ACTIVATION_CANCEL_TIMEOUT_MS, DISPATCH_ACTIVATION_TIMEOUT_MS, DISPATCH_FLUSH_TIMEOUT_MS, HISTORY_TIMEOUT_MS, MESSAGE_INLINE_MAX, REPLY_KIND, SOURCE_KIND, TEXT_KEPT } from './constants.js'
import { boundedDispatchStage, dispatchStageTimeout, positiveTimeoutMs, safeDispatchErrorCode } from './dispatch-stage.js'
import { isTransientTurnFailure, TERMINAL_WORK_STATUSES } from './coordination-db.js'
import { isContextOnlySource } from './context-messages.js'
import { headOf, textOf } from './text.js'
import { serviceOf } from './services.js'
import { isMissingSessionError, threadOfPart } from './threads.js'
import { providerRetryAfterMsOf } from './overload.js'
import { answerSender, BLOCKING_CODES } from './turns.js'
import { terminalWorkResultText } from './work-result.js'

const isWakingPreStepMessage = (msg) => {
  const src = msg?.source
  if (src === undefined) return true
  return !isContextOnlySource(src)
}

const matchesIdempotency = (source, key) => {
  if (!source || typeof key !== 'string' || key === '') return false
  return source.idempotencyKey === key || source.rpcId === key || source.exchangeId === key
}

const isNotFoundSessionError = (error) => (
  error?.code === 'session/not-found'
  || error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND'
  || error?.name === 'WorkspaceUnknownSessionError'
)

const WRITE_LEASE_LOSS_CODES = new Set([
  'ELOCKLOST',
  'bot/read-only',
  'coordination/readonly',
  'coordination/closed',
  'plugin/disposed',
])
const isWriteLeaseLossError = error => WRITE_LEASE_LOSS_CODES.has(error?.code)

const INTERRUPTED_TOOL_ERROR_CODES = new Set(['TOOL_OUTCOME_UNKNOWN', 'TOOL_NOT_STARTED'])
const TRANSIENT_RETRY_MAX_ATTEMPTS = 3
const TRANSIENT_RETRY_INITIAL_DELAY_MS = 500
const TRANSIENT_RETRY_MAX_DELAY_MS = 10_000

// Pure D2 delivery status inspector over a session's event log (+ optional live inbox).
// Used when running on DSH 0.2.2-rc.5 without native `queryDeliveryStatus`, matching
// the real DSH event schema:
// - `agent/inbox/spliced`: `{ target: 'next-step' | 'next-turn' | 'note', start, removedCount, inserted, outcome }`
// - `session/end-seed`: `{ inherited: true }` clears inherited `note` queue across fork boundary
// - `tool/result`: `data.message.source.callId` and `data.error?.code` (`TOOL_OUTCOME_UNKNOWN` / `TOOL_NOT_STARTED`)
export function inspectDeliveryStatusFromEvents(events, query, options = {}) {
  const inheritedCount = Number.isInteger(options.inheritedEventCount) && options.inheritedEventCount > 0
    ? options.inheritedEventCount
    : 0
  const liveStatus = options.liveStatus
  const liveInbox = options.liveInbox
  const wantedKey = typeof query?.idempotencyKey === 'string' && query.idempotencyKey !== '' ? query.idempotencyKey : undefined
  const wantedTurn = Number.isInteger(query?.turn) ? query.turn : undefined
  const allEvents = Array.isArray(events) ? events : []

  const findInLiveInbox = () => {
    if (!wantedKey || !liveInbox) return undefined
    for (const bucket of [liveInbox.nextStep, liveInbox.nextTurn, liveInbox.notes, liveInbox.note]) {
      for (const msg of Array.isArray(bucket) ? bucket : []) {
        if (matchesIdempotency(msg?.source, wantedKey)) return msg
      }
    }
    return undefined
  }

  // Reconstruct the 3 inbox queues from seq 0 so `start` / `removedCount` splices are exact.
  const queues = {
    'next-step': [],
    'next-turn': [],
    note: [],
  }

  let matchedMessageId
  let state = 'not_found'
  let consumed = false
  let targetTurn = wantedTurn
  let currentTurn
  let currentTurnStartSeq
  let currentAssistantTexts = []
  let currentToolCalls = 0
  let openTools = new Map()
  let explicitInterruptedTools = []
  let boundTurnSummary

  const collectInterruptedTools = () => [...explicitInterruptedTools, ...openTools.values()]

  const finalizeBoundTurn = (reason, endSeq) => {
    const kind = reason?.kind
    const interruptedTools = collectInterruptedTools()
    const assistantText = currentAssistantTexts.join('\n\n').trim() || undefined
    if (kind === 'completed' || kind === 'yielded' || kind === 'max-tokens') {
      boundTurnSummary = {
        status: 'completed',
        consumed,
        ...(matchedMessageId !== undefined ? { messageId: matchedMessageId } : {}),
        ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
        turn: currentTurn,
        turnStartSeq: currentTurnStartSeq,
        turnEndSeq: endSeq,
        turnEndKind: kind,
        yielded: kind === 'yielded',
        ...(kind === 'yielded' && reason?.reason ? { yieldReason: reason.reason } : {}),
        ...(assistantText !== undefined ? { assistantText } : {}),
        toolCalls: currentToolCalls,
        interruptedTools,
      }
    } else if (kind === 'error' || kind === 'blocked') {
      boundTurnSummary = {
        status: 'failed',
        consumed,
        ...(matchedMessageId !== undefined ? { messageId: matchedMessageId } : {}),
        ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
        turn: currentTurn,
        turnStartSeq: currentTurnStartSeq,
        turnEndSeq: endSeq,
        turnEndKind: kind,
        ...(reason?.error !== undefined ? { error: reason.error } : {}),
        ...(assistantText !== undefined ? { assistantText } : {}),
        toolCalls: currentToolCalls,
        interruptedTools,
      }
    } else {
      boundTurnSummary = {
        status: 'aborted',
        consumed,
        ...(matchedMessageId !== undefined ? { messageId: matchedMessageId } : {}),
        ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
        turn: currentTurn,
        turnStartSeq: currentTurnStartSeq,
        turnEndSeq: endSeq,
        turnEndKind: kind,
        ...(reason?.reason?.kind ? { cancelCause: reason.reason.kind } : {}),
        ...(assistantText !== undefined ? { assistantText } : {}),
        toolCalls: currentToolCalls,
        interruptedTools,
      }
    }
  }

  for (let index = 0; index < allEvents.length; index += 1) {
    const event = allEvents[index]
    if (!event || typeof event !== 'object') continue
    const ownEvent = index >= inheritedCount

    if (event.type === 'session/end-seed' && event.data?.inherited === true) {
      queues.note.length = 0
      continue
    }

    if (event.type === 'agent/inbox/spliced' || event.type === 'agent/inbox/note-spliced') {
      const targetName = event.type === 'agent/inbox/note-spliced' ? 'note' : event.data?.target
      const queue = queues[targetName]
      const inserted = Array.isArray(event.data?.inserted) ? event.data.inserted : []
      let removed = []
      if (queue !== undefined) {
        const start = Number.isInteger(event.data?.start) && event.data.start >= 0 ? event.data.start : 0
        const removedCount = Number.isInteger(event.data?.removedCount) && event.data.removedCount >= 0 ? event.data.removedCount : 0
        removed = queue.splice(start, removedCount, ...inserted)
      }
      if (ownEvent && wantedKey !== undefined) {
        // Check `removed` before `inserted` so an in-place `inbox.replace` with the same key ends as `queued`.
        for (const msg of removed) {
          if (matchesIdempotency(msg?.source, wantedKey) || (matchedMessageId !== undefined && msg?.id === matchedMessageId)) {
            matchedMessageId ??= msg.id
            if (!consumed) {
              if (event.data?.outcome === 'canceled' || event.data?.outcome === 'cancelled') {
                state = 'aborted'
                targetTurn = wantedTurn
              } else if (currentTurn !== undefined) {
                // Claimed into the active turn before user/message is logged (B3/B4 crash window).
                targetTurn = currentTurn
                state = 'claimed'
              }
            }
          }
        }
        for (const msg of inserted) {
          if (matchesIdempotency(msg?.source, wantedKey) || (matchedMessageId !== undefined && msg?.id === matchedMessageId)) {
            if (msg?.id !== undefined) matchedMessageId = msg.id
            if (!consumed) {
              // Message was parked/re-queued back into the inbox before consumption
              // (e.g. step-1 `switchBeforeStep` / `takeOverStep`); clear any turn
              // binding from the prior claim so `turn/end` cannot fabricate a
              // completed/aborted turn for an unexecuted delivery.
              state = 'queued'
              targetTurn = wantedTurn
              boundTurnSummary = undefined
            }
          }
        }
      }
      continue
    }

    if (!ownEvent) continue

    if (event.type === 'turn/start') {
      currentTurn = event.data?.turn
      currentTurnStartSeq = event.seq
      currentAssistantTexts = []
      currentToolCalls = 0
      openTools = new Map()
      explicitInterruptedTools = []
      if (wantedTurn !== undefined && currentTurn === wantedTurn) {
        state = 'running'
        consumed = true
      }
      continue
    }

    if (event.type === 'user/message') {
      const src = event.data?.source
      if (wantedKey !== undefined && matchesIdempotency(src, wantedKey)) {
        consumed = true
        state = 'running'
        if (currentTurn !== undefined) targetTurn = currentTurn
      }
      continue
    }

    if (currentTurn !== undefined && (targetTurn === currentTurn || wantedTurn === currentTurn)) {
      if (event.type === 'tool/call') {
        currentToolCalls += 1
        const callId = event.data?.callId ?? `call_${currentToolCalls}`
        openTools.set(callId, String(event.data?.name ?? 'tool'))
      } else if (event.type === 'tool/result') {
        const callId = event.data?.message?.source?.callId ?? event.data?.callId
        const toolName = (callId !== undefined ? openTools.get(callId) : undefined)
          ?? event.data?.message?.source?.toolName
          ?? event.data?.name
          ?? 'tool'
        if (callId !== undefined) openTools.delete(callId)
        const errCode = event.data?.error?.code
        if (typeof errCode === 'string' && INTERRUPTED_TOOL_ERROR_CODES.has(errCode)) {
          explicitInterruptedTools.push(String(toolName))
        }
      } else if (event.type === 'assistant/message') {
        const text = textOf(event.data?.message?.content).trim()
        if (text !== '') currentAssistantTexts.push(text)
      }
    }

    if (event.type === 'turn/end') {
      if (targetTurn !== undefined && currentTurn === targetTurn) {
        finalizeBoundTurn(event.data?.reason, event.seq)
      }
      currentTurn = undefined
    }
  }

  if (boundTurnSummary !== undefined) return boundTurnSummary

  if (currentTurn !== undefined && (targetTurn === currentTurn || wantedTurn === currentTurn)) {
    const assistantText = currentAssistantTexts.join('\n\n').trim() || undefined
    if (liveStatus !== 'running') {
      return {
        status: 'aborted',
        consumed,
        ...(matchedMessageId !== undefined ? { messageId: matchedMessageId } : {}),
        ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
        turn: currentTurn,
        turnStartSeq: currentTurnStartSeq,
        cancelCause: 'interrupted',
        ...(assistantText !== undefined ? { assistantText } : {}),
        toolCalls: currentToolCalls,
        interruptedTools: collectInterruptedTools(),
      }
    }
    return {
      status: 'running',
      consumed,
      ...(matchedMessageId !== undefined ? { messageId: matchedMessageId } : {}),
      ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
      turn: currentTurn,
      turnStartSeq: currentTurnStartSeq,
      ...(assistantText !== undefined ? { assistantText } : {}),
      toolCalls: currentToolCalls,
      interruptedTools: [],
    }
  }

  const liveMsg = findInLiveInbox()
  if (liveMsg !== undefined) {
    return {
      status: 'queued',
      consumed: false,
      messageId: liveMsg.id,
      ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
      toolCalls: 0,
      interruptedTools: [],
    }
  }

  if (state === 'queued' || state === 'aborted') {
    return {
      status: state,
      consumed: false,
      ...(matchedMessageId !== undefined ? { messageId: matchedMessageId } : {}),
      ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
      toolCalls: 0,
      interruptedTools: [],
    }
  }

  return {
    status: 'not_found',
    consumed: false,
    ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
    toolCalls: 0,
    interruptedTools: [],
  }
}

const PERSISTED_SESSION_PROBE_MAX_DEPTH = 3
const PERSISTED_SESSION_PROBE_MAX_IN_FLIGHT = 512

const matchesPersistedSessionFile = (name, sessionId) => (
  name === `${sessionId}.jsonl`
  || name.startsWith(`${sessionId}.jsonl.`)
  || name.endsWith(`-${sessionId}.jsonl`)
  || name.endsWith(`_${sessionId}.jsonl`)
  || name.includes(`-${sessionId}.jsonl.`)
  || name.includes(`_${sessionId}.jsonl.`)
)

const isPersistedJsonlFile = item => item.isFile() && (item.name.endsWith('.jsonl') || item.name.includes('.jsonl.'))

const readDirEntries = async (dir) => {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch {
    return undefined
  }
}

const scanPersistedSessionDir = async (sessionId, dir, depth) => {
  if (depth > PERSISTED_SESSION_PROBE_MAX_DEPTH) return false
  const entries = await readDirEntries(dir)
  if (entries === undefined) return false
  for (const entry of entries) {
    if (entry.isFile() && matchesPersistedSessionFile(entry.name, sessionId)) return true
    if (entry.isDirectory()) {
      const full = join(dir, entry.name)
      // Real DSH JSONL layout: `<sessionsRoot>/<cwdKey>/<sessionId>/session.v4.jsonl[.zst]`
      if (entry.name === sessionId) {
        const children = await readDirEntries(full)
        if (children?.some(isPersistedJsonlFile) === true) return true
      }
      if (await scanPersistedSessionDir(sessionId, full, depth + 1)) return true
    }
  }
  return false
}

const scanPersistedSessionFileOnDisk = async (sessionId, roots) => {
  for (const root of roots) {
    if (await scanPersistedSessionDir(sessionId, root, 0)) return true
  }
  return false
}

export function createPersistedSessionFileProbe(resolveRoots, { scan = scanPersistedSessionFileOnDisk } = {}) {
  const inFlight = new Map()

  const startScan = (key, sessionId, roots, { replaceEntry } = {}) => {
    const canTrack = replaceEntry !== undefined || inFlight.size < PERSISTED_SESSION_PROBE_MAX_IN_FLIGHT
    const entry = {
      waiters: 0,
      followUp: null,
      promise: null,
    }
    let run
    try {
      run = Promise.resolve(scan(sessionId, roots))
    } catch (error) {
      run = Promise.reject(error)
    }
    if (!canTrack) {
      entry.promise = run
      return entry
    }
    if (replaceEntry === undefined || inFlight.get(key) === replaceEntry) {
      inFlight.set(key, entry)
    }
    entry.promise = run.then(
      (found) => {
        if (!found && entry.waiters > 0) {
          // Atomically replace this key's slot BEFORE releasing it so concurrent waiters
          // always coalesce onto ONE shared follow-up probe even at the 512-entry cap.
          const followUp = startScan(key, sessionId, roots, { replaceEntry: entry })
          followUp.promise.catch(() => {})
          entry.followUp = followUp
          return false
        }
        if (inFlight.get(key) === entry) inFlight.delete(key)
        return found
      },
      (error) => {
        if (inFlight.get(key) === entry) inFlight.delete(key)
        throw error
      },
    )
    return entry
  }

  return (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return Promise.resolve(false)
    const roots = []
    for (const root of resolveRoots() ?? []) {
      if (typeof root === 'string' && root !== '' && !roots.includes(root)) roots.push(root)
    }
    const key = JSON.stringify([sessionId, roots])
    const existing = inFlight.get(key)
    if (existing === undefined) {
      return startScan(key, sessionId, roots).promise
    }
    existing.waiters += 1
    return existing.promise.then((found) => {
      if (found) return true
      return existing.followUp ? existing.followUp.promise : startScan(key, sessionId, roots).promise
    })
  }
}

export function install(rt) {
  const { ctx } = rt

  /** @type {Set<(event: any) => void>} */
  const workSettledListeners = new Set()
  /** @type {Array<(payload: any) => Promise<any> | any>} */
  const promptGates = []
  /** @type {Map<string, {workId:string, claimToken:string, claimedRevision:number, claimedInboxSeq:number, deliveryKey:string, continuationToken?:string, transferredMessageId?:string, throughSeq:number, exactSeq?:number|null, consumesInbox?:boolean, logicalAddress:string}>} */
  const activeClaims = new Map()
  /** @type {Map<string, string>} workId -> sessionId */
  const activeWorkClaims = new Map()
  /** @type {Map<string, Map<string, {work:object, deliveryStatus:object, retryAfter?:number}>>} sessionId -> workId -> parked startup adoption waiting for the active turn */
  const heldAdoptions = new Map()
  /** @type {Map<string, {sessionId:string, claimToken:string, deliveryKey:string, inflight:number}>} workId -> recovery ownership retained across held-adoption backoff and retry handoff */
  const adoptionRecoveryClaims = new Map()
  /** @type {Map<string, ReturnType<typeof setTimeout>>} sessionId -> delayed adoption retry timer */
  const heldAdoptionRetryTimers = new Map()
  /** @type {Map<string, number>} workId -> pre-wake activation retry count */
  const adoptionActivationRetryAttempts = new Map()
  /** @type {Map<string, number>} works whose live claim is intentionally held while cancellation finishes */
  const stoppingWorkIds = new Map()
  /** @type {Map<string, {reason:string, at:number}>} fallback D4 yielded sessions */
  const fallbackYieldedSessions = new Map()
  /** @type {Map<string, number>} fallback D4 yield turn marker for non-activeClaims observers (e.g. groups.js) */
  const recentFallbackYieldTurns = new Map()
  const wasFallbackYielded = (sessionId, turn) => {
    if (fallbackYieldedSessions.has(sessionId)) return true
    return Number.isInteger(turn) && recentFallbackYieldTurns.get(sessionId) === turn
  }
  /** @type {Map<string, {workId:string, seqs:number[]}>} fallback D1 notes attached in pre-step awaiting user/message confirmation */
  const pendingFallbackNoteAcks = new Map()
  /** @type {Map<string, Map<number, Set<string>>>} sessionId -> turn -> committed delivery evidence keys */
  const turnDeliveryEvidence = new Map()
  /** @type {Map<string, {turn:number, active:boolean}>} latest lifecycle turn observed on each session */
  const latestObservedTurn = new Map()
  const turnObservedUserMessages = new Map()
  // Direct continuations accepted by pre-step but not yet proven by `user/message`.
  // They stay durable in SQLite; this process-local bridge only prevents a duplicate
  // pre-step copy from entering the model during that short uncommitted window.
  const preStepAcceptedContinuations = new Set()
  const pendingContinuationFlushes = new Map()
  const pendingCommittedNoteFlushes = new Map()

  const deliveryEvidenceKeys = (source) => [
    source?.idempotencyKey,
    source?.rpcId,
    source?.exchangeId,
    source?.transferId,
  ].filter(key => typeof key === 'string' && key !== '')

  const sourceClaimsDeliveryKey = (source, deliveryKey) => (
    typeof deliveryKey === 'string' && deliveryKey !== '' && deliveryEvidenceKeys(source).includes(deliveryKey)
  )

  const releaseClaimRecord = (sessionId, claimRecord) => {
    if (claimRecord === undefined || activeClaims.get(sessionId) !== claimRecord) return false
    activeClaims.delete(sessionId)
    if (activeWorkClaims.get(claimRecord.workId) === sessionId) {
      activeWorkClaims.delete(claimRecord.workId)
    }
    retryHeldAdoptions(sessionId)
    return true
  }

  function clearAdoptionRecovery(workId) {
    if (typeof workId !== 'string' || workId === '') return
    adoptionRecoveryClaims.delete(workId)
    adoptionActivationRetryAttempts.delete(workId)
    for (const [sid, byWork] of heldAdoptions.entries()) {
      byWork.delete(workId)
      if (byWork.size === 0) heldAdoptions.delete(sid)
    }
  }

  function rememberHeldAdoption(sessionId, work, deliveryStatus, { retryAfter } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '' || typeof work?.workId !== 'string' || work.workId === '') return
    let byWork = heldAdoptions.get(sessionId)
    if (byWork === undefined) heldAdoptions.set(sessionId, byWork = new Map())
    byWork.set(work.workId, { work: { ...work }, deliveryStatus, retryAfter })
    let owner = adoptionRecoveryClaims.get(work.workId)
    if (owner === undefined || owner.claimToken !== work.claimToken || owner.deliveryKey !== work.activeDeliveryKey) {
      owner = { inflight: 0 }
      adoptionRecoveryClaims.set(work.workId, owner)
    }
    owner.sessionId = sessionId
    owner.claimToken = work.claimToken
    owner.deliveryKey = work.activeDeliveryKey
  }

  const heldPartTargetsForWork = (work, ...extras) => {
    const resolvedSid = work?.logicalAddress ? rt.resolveLogicalSession?.(work.logicalAddress) : undefined
    const roomSid = work?.roomId !== undefined && work?.botId !== undefined
      ? rt.roomOf?.(work.roomId)?.sessions?.[work.botId]
      : undefined
    return [...new Set([resolvedSid, roomSid, ...extras, work?.sessionId]
      .filter(s => typeof s === 'string' && s !== ''))]
  }

  const hasPendingHeldPartForTargets = (targets) => {
    if (!Array.isArray(targets) || targets.length === 0) return false
    if (typeof rt.hasHeldPartSwitchingSource === 'function') {
      return targets.some(target => rt.hasHeldPartSwitchingSource(target) === true)
    }
    const switching = rt.state?.switching
    if (!switching || typeof switching !== 'object') return false
    const targetSet = new Set(targets)
    for (const [sid, owner] of Object.entries(switching)) {
      if (owner == null || owner.missing || owner.contentBlocked || owner.archiveOnly === true || owner.orphanOnly === true) continue
      const dest = owner.roomId !== undefined && owner.botId !== undefined
        ? rt.roomOf?.(owner.roomId)?.sessions?.[owner.botId]
        : (owner.next ?? (owner.botId !== undefined ? rt.chatOf?.(owner.botId) : undefined))
      if (typeof dest === 'string' && dest !== '' && dest !== sid && targetSet.has(dest)) return true
    }
    return false
  }

  async function checkHeldPartDeliveryForWork(work, ...extras) {
    const targets = heldPartTargetsForWork(work, ...extras)
    if (typeof rt.hasHeldPartDelivery !== 'function') {
      return { status: 'missing_helper', target: targets[0] }
    }
    if (targets.length === 0) return { status: 'absent', target: undefined }
    let unknownTarget
    for (const target of targets) {
      let held = 'unknown'
      try {
        held = await rt.hasHeldPartDelivery(target, work) ?? 'unknown'
      } catch {
        held = 'unknown'
      }
      if (held === 'found') return { status: 'found', target }
      if (held === 'unknown' && unknownTarget === undefined) unknownTarget = target
    }
    if (unknownTarget !== undefined) return { status: 'unknown', target: unknownTarget }
    return { status: 'absent', target: targets[0] }
  }

  // Startup can prove that the successor has no copy while an earlier part is still
  // unreadable. That unknown state must own the delivery just as strongly as a held
  // adoption: otherwise the runtime sweeper treats a missing current-session D2 row as
  // permission to mint a second key before the earlier part can hand the original on.
  function noteHeldPartDeliveryRecovery(work, sessionId) {
    if (typeof work?.workId !== 'string' || work.workId === ''
      || typeof work.claimToken !== 'string' || work.claimToken === ''
      || typeof work.activeDeliveryKey !== 'string' || work.activeDeliveryKey === '') return false
    let owner = adoptionRecoveryClaims.get(work.workId)
    if (owner === undefined || owner.claimToken !== work.claimToken || owner.deliveryKey !== work.activeDeliveryKey) {
      owner = { inflight: 0 }
      adoptionRecoveryClaims.set(work.workId, owner)
    }
    owner.sessionId = typeof sessionId === 'string' && sessionId !== ''
      ? sessionId
      : (heldPartTargetsForWork(work)[0] ?? work.sessionId)
    owner.claimToken = work.claimToken
    owner.deliveryKey = work.activeDeliveryKey
    owner.heldPart = true
    return true
  }

  function verifyHeldPartDeliveryRecovery(workId, owner) {
    if ((owner?.inflight ?? 0) > 0) return
    const expectedClaimToken = owner.claimToken
    const expectedDeliveryKey = owner.deliveryKey
    owner.inflight += 1
    void (async () => {
      const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      const work = coordDb?.getWork?.(workId)
      if (work?.status !== 'running'
        || work.claimToken !== expectedClaimToken
        || work.activeDeliveryKey !== expectedDeliveryKey) {
        if (adoptionRecoveryClaims.get(workId) === owner) clearAdoptionRecovery(workId)
        return
      }
      if (activeWorkClaims.has(workId)) {
        if (adoptionRecoveryClaims.get(workId) === owner) clearAdoptionRecovery(workId)
        return
      }
      const held = await checkHeldPartDeliveryForWork(work, owner.sessionId)
      if (adoptionRecoveryClaims.get(workId) !== owner
        || owner.claimToken !== expectedClaimToken
        || owner.deliveryKey !== expectedDeliveryKey) return
      if (held.status === 'missing_helper') return
      if (disposed || rt.readOnly?.() !== undefined) return
      const latestDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      const latest = latestDb?.getWork?.(workId)
      if (latest?.status !== 'running'
        || latest.claimToken !== expectedClaimToken
        || latest.activeDeliveryKey !== expectedDeliveryKey
        || activeWorkClaims.has(workId)) {
        clearAdoptionRecovery(workId)
        return
      }
      if (held.status === 'absent') {
        clearAdoptionRecovery(workId)
        return
      }
      if (typeof held.target === 'string' && held.target !== '') owner.sessionId = held.target
      if (held.status === 'found') {
        void rt.heldBack?.().catch(error => {
          rt.warn?.('ds-bot: handing on input kept in earlier parts failed: %s', error?.message ?? error)
        })
      }
    })().catch(error => {
      rt.warn?.('ds-bot: re-checking an earlier-part delivery for %s failed: %s', workId, error?.message ?? error)
    }).finally(() => {
      owner.inflight = Math.max(0, owner.inflight - 1)
    })
  }

  const adoptionRecoveryProtects = (workId, coordDb) => {
    const owner = adoptionRecoveryClaims.get(workId)
    if (owner === undefined) return false
    const current = coordDb?.getWork?.(workId)
    if (current?.status === 'running'
      && current.claimToken === owner.claimToken
      && current.activeDeliveryKey === owner.deliveryKey) return true
    clearAdoptionRecovery(workId)
    return false
  }

  const heldAdoptionRetryDelayMs = (workId) => {
    const initialMs = Math.max(10, Number(rt.schedulerRetryInitialMs) || SCHEDULER_RETRY_INITIAL_MS)
    const maxMs = Math.max(initialMs, Number(rt.schedulerRetryMaxMs) || SCHEDULER_RETRY_MAX_MS)
    const attempt = Math.max(1, adoptionActivationRetryAttempts.get(workId) ?? 1)
    return Math.min(initialMs * (2 ** (attempt - 1)), maxMs)
  }

  function scheduleHeldAdoptionRetry(sessionId, delayMs) {
    if (disposed || heldAdoptionRetryTimers.has(sessionId)) return
    const timer = setTimeout(() => {
      heldAdoptionRetryTimers.delete(sessionId)
      if (!disposed) retryHeldAdoptions(sessionId)
    }, Math.max(1, delayMs))
    timer.unref?.()
    heldAdoptionRetryTimers.set(sessionId, timer)
  }

  function retryHeldAdoptions(sessionId) {
    const byWork = heldAdoptions.get(sessionId)
    if (byWork === undefined || byWork.size === 0) return
    queueMicrotask(() => {
      if (disposed) return
      let coordDb
      try {
        coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      } catch {
        return
      }
      if (!coordDb || coordDb.isClosed?.() || isStopped(coordDb) || pruneStaleActiveClaim(sessionId) !== undefined) return
      for (const [workId, held] of [...byWork.entries()]) {
        const current = coordDb.getWork(workId)
        const key = held.work.activeDeliveryKey
        if (!current || current.status !== 'running' || current.claimToken !== held.work.claimToken || current.activeDeliveryKey !== key) {
          clearAdoptionRecovery(workId)
          continue
        }
        const owner = adoptionRecoveryClaims.get(workId)
        if ((owner?.inflight ?? 0) > 0) continue
        const waitMs = Number.isFinite(held.retryAfter) ? held.retryAfter - Date.now() : 0
        if (waitMs > 0) {
          scheduleHeldAdoptionRetry(sessionId, waitMs)
          continue
        }
        if (owner !== undefined) owner.inflight += 1
        void adoptActiveDelivery(current, sessionId, held.deliveryStatus)
          .then((result) => {
            if (result?.retrying === true || result?.held === true || result?.reconciled?.action === 'session_claim_occupied') return
            clearAdoptionRecovery(workId)
          })
          .catch(error => {
            rt.warn?.('ds-bot: adopting held delivery for %s on %s failed: %s', workId, sessionId, error?.message ?? error)
            const latestHeld = byWork.get(workId)
            if (latestHeld !== undefined && !Number.isFinite(latestHeld.retryAfter)) {
              const retryAfter = Date.now() + heldAdoptionRetryDelayMs(workId)
              latestHeld.retryAfter = retryAfter
              scheduleHeldAdoptionRetry(sessionId, retryAfter - Date.now())
            }
          })
          .finally(() => {
            if (owner !== undefined) owner.inflight = Math.max(0, owner.inflight - 1)
            if (byWork.size === 0 && heldAdoptions.get(sessionId) === byWork) heldAdoptions.delete(sessionId)
          })
      }
      if (byWork.size === 0 && heldAdoptions.get(sessionId) === byWork) heldAdoptions.delete(sessionId)
    })
  }

  const matchesActiveRetryDelivery = (source, active) => (
    active !== undefined
    && typeof source?.coordDeliveryKey === 'string' && source.coordDeliveryKey !== ''
    && source.coordWorkId === active.workId
    && source.coordClaimToken === active.claimToken
    && source.coordDeliveryKey === active.deliveryKey
  )

  // Generation-aware check for whether `event.info` (the message that opened a turn)
  // belongs to `claim`: when `coordClaimToken` or `coordDeliveryKey` is carried on `info`,
  // it MUST match the live/durable claim so a delayed stale retry from an older claim
  // generation can never settle a newer resumed claim for the same `workId`.
  const infoMatchesClaim = (info, claim) => {
    if (info === undefined || claim === undefined || info.coordWorkId === undefined) return false
    if (info.coordWorkId !== claim.workId && rt.workOf?.(info) !== claim.workId) return false
    if (typeof info.coordClaimToken === 'string' && info.coordClaimToken !== ''
      && typeof claim.claimToken === 'string' && claim.claimToken !== ''
      && info.coordClaimToken !== claim.claimToken) return false
    if (typeof info.coordDeliveryKey === 'string' && info.coordDeliveryKey !== ''
      && typeof claim.deliveryKey === 'string' && claim.deliveryKey !== ''
      && info.coordDeliveryKey !== claim.deliveryKey) return false
    return true
  }

  const recordTurnDeliveryEvidence = (sessionId, turn, source) => {
    if (!Number.isInteger(turn)) return
    let observed = turnObservedUserMessages.get(sessionId)
    if (observed === undefined) turnObservedUserMessages.set(sessionId, observed = new Set())
    observed.add(turn)
    if (observed.size > 80) observed.delete(observed.values().next().value)
    const keys = deliveryEvidenceKeys(source)
    // Auto-retries of a card continuation get a fresh send idempotencyKey while
    // carrying the original claim key in `coordDeliveryKey`. Only credit that copied
    // claim key as turn evidence when workId + claimToken + deliveryKey all match the
    // live claim on this session, so a superseded retry never gains cancel authority
    // over a replacement claim.
    const active = activeClaims.get(sessionId)
    if (matchesActiveRetryDelivery(source, active) && !keys.includes(source.coordDeliveryKey)) {
      keys.push(source.coordDeliveryKey)
    }
    if (keys.length === 0) return
    let byTurn = turnDeliveryEvidence.get(sessionId)
    if (byTurn === undefined) turnDeliveryEvidence.set(sessionId, byTurn = new Map())
    let evidence = byTurn.get(turn)
    if (evidence === undefined) byTurn.set(turn, evidence = new Set())
    for (const key of keys) evidence.add(key)
    if (byTurn.size > 80) byTurn.delete(byTurn.keys().next().value)
  }

  const isDeliveryQueuedInLiveInbox = (sessionId, active) => {
    const deliveryKey = typeof active === 'string' ? active : active?.deliveryKey
    if (typeof deliveryKey !== 'string' || deliveryKey === '') return false
    const inbox = serviceOf(ctx, 'agents')?.get?.(sessionId)?.inbox
    if (!inbox) return false
    const claim = typeof active === 'object' ? active : activeClaims.get(sessionId)
    for (const bucket of [inbox.nextStep, inbox.nextTurn]) {
      for (const msg of Array.isArray(bucket) ? bucket : []) {
        if (matchesIdempotency(msg?.source, deliveryKey) || matchesActiveRetryDelivery(msg?.source, claim)) return true
      }
    }
    return false
  }

  const turnClaimsDeliveryKey = (sessionId, turn, deliveryKey) => (
    Number.isInteger(turn) && turnDeliveryEvidence.get(sessionId)?.get(turn)?.has(deliveryKey) === true
  )

  // True while any still-open turn on this session provably committed `deliveryKey` as a
  // user/message. Evidence rows are cleared the moment their turn's terminal lifecycle event
  // is processed, so a hit means the turn carrying this input has not ended yet.
  const hasOpenTurnDeliveryEvidence = (sessionId, deliveryKey) => {
    if (typeof deliveryKey !== 'string' || deliveryKey === '') return false
    const byTurn = turnDeliveryEvidence.get(sessionId)
    if (byTurn === undefined) return false
    for (const evidence of byTurn.values()) {
      if (evidence.has(deliveryKey)) return true
    }
    return false
  }

  const clearTurnDeliveryEvidence = (sessionId, turn) => {
    if (!Number.isInteger(turn)) return
    const byTurn = turnDeliveryEvidence.get(sessionId)
    byTurn?.delete(turn)
    if (byTurn?.size === 0) turnDeliveryEvidence.delete(sessionId)
    const observed = turnObservedUserMessages.get(sessionId)
    observed?.delete(turn)
    if (observed?.size === 0) turnObservedUserMessages.delete(sessionId)
  }

  const exactTurnDeliveryEvidence = (sessionId, event, deliveryKey, turnEvidence) => (
    sourceClaimsDeliveryKey(event?.info, deliveryKey)
    || sourceClaimsDeliveryKey(event?.source, deliveryKey)
    || turnClaimsDeliveryKey(sessionId, event?.turn, deliveryKey)
    || turnEvidence?.has(deliveryKey) === true
    || event?.verifiedDeliveryKey === deliveryKey
  )

  const deliveryAckThroughSeq = active => (active?.consumesInbox === false || Number.isInteger(active?.exactSeq))
    ? undefined
    : active?.throughSeq
  const ackExactDeliveryIfNeeded = (coordDb, active, turn) => {
    if (!Number.isInteger(active?.exactSeq)) return
    try {
      coordDb.ackInboxSeq(active.workId, active.exactSeq, Number.isInteger(turn) ? { turn } : undefined)
    } catch {}
  }
  const preStepContinuationKey = (sessionId, source) => [
    sessionId,
    source?.coordWorkId ?? '',
    source?.idempotencyKey ?? '',
    source?.coordContinuationToken ?? '',
    source?.coordClaimToken ?? '',
  ].join('\0')
  const clearPreStepAcceptedContinuations = (sessionId) => {
    const prefix = `${sessionId}\0`
    for (const key of [...preStepAcceptedContinuations]) {
      if (key.startsWith(prefix)) preStepAcceptedContinuations.delete(key)
    }
  }

  const activeClaimOwnsWork = (coordDb, active, work = coordDb?.getWork?.(active?.workId)) => (
    work?.status === 'running'
    && typeof work.claimToken === 'string' && work.claimToken !== ''
    && work.claimToken === active?.claimToken
    && typeof work.activeDeliveryKey === 'string' && work.activeDeliveryKey !== ''
    && work.activeDeliveryKey === active?.deliveryKey
  )

  const emittedWorkRefs = new WeakSet()
  const emitWorkSettled = (payload) => {
    const work = payload?.work
    if (typeof work?.workId === 'string') clearAdoptionRecovery(work.workId)
    if (work && typeof work === 'object') {
      if (emittedWorkRefs.has(work)) return
      emittedWorkRefs.add(work)
    }
    for (const listener of workSettledListeners) {
      try { listener(payload) } catch (error) { rt.warn?.('ds-bot: work settled listener failed: %s', error) }
    }
  }
  const onWorkSettled = (listener) => {
    workSettledListeners.add(listener)
    return () => workSettledListeners.delete(listener)
  }

  const dshCapabilities = (agent) => {
    const ctrlCaps = ctx.sessionController?.capabilities
    const agentCaps = agent?.capabilities
    const query = ctx.get?.('sessionQuery')
    return Object.freeze({
      zeroWakeNote: Boolean(ctrlCaps?.zeroWakeNote || agentCaps?.zeroWakeNote || typeof agent?.appendNote === 'function'),
      idempotency: Boolean(
        ctrlCaps?.idempotency
        || agentCaps?.idempotency
        || typeof ctx.sessionController?.deliveryStatus === 'function'
        || typeof query?.queryDeliveryStatus === 'function',
      ),
      beforePrompt: Boolean(ctrlCaps?.beforePrompt),
      beforeSend: Boolean(ctrlCaps?.beforeSend || agentCaps?.beforeSend),
      yieldTurn: Boolean(ctrlCaps?.yieldTurn || agentCaps?.yieldTurn),
    })
  }

  // D3: Unified prompt gate registration (native `session/before-prompt` or 0.2.2-rc.5 wrapper).
  const runPromptGates = async (payload) => {
    for (const gate of promptGates) {
      const decision = await gate(payload)
      if (decision && decision.kind && decision.kind !== 'pass') return decision
    }
    return { kind: 'pass' }
  }

  const registerPromptGate = (gate) => {
    if (typeof gate !== 'function') return () => {}
    promptGates.push(gate)
    return () => {
      const at = promptGates.indexOf(gate)
      if (at !== -1) promptGates.splice(at, 1)
    }
  }

  // D3: Native `session/before-prompt` gate when supported by DSH. On official
  // `0.2.2-rc.5` (no `beforePrompt` capability), DS Bot never wraps or patches
  // `sessionController.prompt` — foreground isolation uses the public
  // `agent/inbox/inserted` handoff path in `bot-tasks.js`.
  if (ctx.sessionController?.capabilities?.beforePrompt) {
    ctx.on('session/before-prompt', async (payload, next) => {
      const decision = await runPromptGates({
        ...payload,
        sessionId: payload?.request?.sessionId,
      })
      if (decision.kind !== 'pass') return decision
      const targetSid = payload?.request?.sessionId
      if (typeof targetSid === 'string' && targetSid !== '') {
        await drainPendingNotes(targetSid).catch(() => {})
      }
      return next()
    })
  }

  // D4: Deterministic tool yield (native `exec.yieldTurn` or 0.2.2-rc.5 `concludeTurn` + clean pre-step break).
  const yieldToolTurn = (exec, reason = 'yielded') => {
    if (typeof exec?.yieldTurn === 'function') {
      exec.yieldTurn(reason)
      return
    }
    exec?.concludeTurn?.()
    const sessionId = exec?.sessionId ?? exec?.agent?.id ?? exec?.session?.id
    if (typeof sessionId === 'string' && sessionId !== '') {
      fallbackYieldedSessions.set(sessionId, { reason, at: Date.now() })
    }
  }

  const foregroundNoteGeneration = work => work?.kind === 'foreground' ? rt.botOf?.(work.botId)?.foregroundNoteGeneration : undefined
  const scopedNoteTarget = note => (
    typeof note?.payload?.targetSessionId === 'string' && note.payload.targetSessionId !== ''
      ? note.payload.targetSessionId
      : undefined
  )
  // Notes explicitly scoped to a non-foreground session (e.g. a group or task session)
  // do not belong to a foreground DM generation and must survive `/new-part`.
  const currentNote = (work, note) => (
    work?.kind !== 'foreground'
    || scopedNoteTarget(note) !== undefined
    || note?.payload?.foregroundGeneration === foregroundNoteGeneration(work)
  )
  const noteTargetsSession = (note, sessionId) => {
    const target = scopedNoteTarget(note)
    return target === undefined || target === sessionId
  }
  const isRetiredForegroundSessionForBot = (botId, sid) => {
    if (typeof botId !== 'string' || botId === '' || typeof sid !== 'string' || sid === '') return false
    const bot = rt.botOf?.(botId)
    const live = typeof rt.chatOf === 'function' ? rt.chatOf(botId) : bot?.sessionId
    if (live === sid) return false
    return threadOfPart(bot, sid)?.thread === 'current'
  }
  const findRetiredForegroundBot = (sid, preferredBotId) => {
    if (typeof sid !== 'string' || sid === '') return undefined
    if (isRetiredForegroundSessionForBot(preferredBotId, sid)) return preferredBotId
    const direct = [
      rt.selfOf?.(sid),
      rt.chatOwners?.get?.(sid),
      rt.pastOwners?.get?.(sid)?.botId,
    ]
    for (const candidate of direct) {
      if (isRetiredForegroundSessionForBot(candidate, sid)) return candidate
    }
    const bots = rt.state?.bots
    if (bots && typeof bots === 'object') {
      for (const [key, bot] of Object.entries(bots)) {
        const botId = typeof bot?.id === 'string' && bot.id !== '' ? bot.id : key
        if (isRetiredForegroundSessionForBot(botId, sid)) return botId
      }
    }
    return undefined
  }
  const noteBelongsToSession = (work, note, sessionId) => {
    const hasSession = typeof sessionId === 'string' && sessionId !== ''
    if (hasSession && work?.botId && isRetiredForegroundSessionForBot(work.botId, sessionId)) {
      return false
    }
    const target = scopedNoteTarget(note)
    if (target !== undefined) return hasSession && target === sessionId
    if (hasSession && work?.kind === 'foreground' && typeof rt.chatOf === 'function' && rt.chatOf(work.botId) !== sessionId) {
      return false
    }
    return true
  }
  const isActiveNoteContainer = candidate => (
    candidate !== undefined
    && !TERMINAL_WORK_STATUSES.has(candidate.status)
    && candidate.status !== 'stopping'
  )

  // A foreground logical target may carry an explicit non-foreground container for
  // cancellation notices. Check foreground thread history before `getWorkBySessionId`
  // so a retired DM segment that once hosted a delegated `task` work stays `'foreground'`.
  const explicitSessionScopeForBot = (coordDb, botId, sessionId) => {
    if (typeof botId !== 'string' || botId === '' || typeof sessionId !== 'string' || sessionId === '') return { kind: 'none' }
    if (typeof rt.chatOf === 'function' && rt.chatOf(botId) === sessionId) return { kind: 'foreground' }
    const thread = threadOfPart(rt.botOf?.(botId), sessionId)
    if (thread?.thread === 'current') return { kind: 'foreground' }
    const sessionWork = coordDb && !coordDb.isClosed() && typeof coordDb.getWorkBySessionId === 'function'
      ? coordDb.getWorkBySessionId(sessionId)
      : undefined
    if (sessionWork?.botId === botId) {
      return sessionWork.kind === 'foreground'
        ? { kind: 'foreground' }
        : { kind: 'owned-non-foreground', work: sessionWork }
    }
    if (thread?.thread === 'task') return { kind: 'owned-non-foreground' }
    if (typeof rt.selfOf === 'function' && rt.selfOf(sessionId) === botId) return { kind: 'owned-non-foreground' }
    if (rt.groupOwners?.get?.(sessionId)?.botId === botId || rt.taskOwners?.get?.(sessionId)?.botId === botId) {
      return { kind: 'owned-non-foreground' }
    }
    return { kind: 'foreign' }
  }
  const explicitSessionScope = (coordDb, foregroundWork, sessionId) => (
    foregroundWork?.kind === 'foreground'
      ? explicitSessionScopeForBot(coordDb, foregroundWork.botId, sessionId)
      : { kind: 'none' }
  )

  // Tracks native `appendNote` deliveries already handed to a live `agent` instance in
  // this process so late activation replay, pre-prompt drains, scheduler drains, and
  // step-1 `agent/pre-step` never double-deliver the same SQLite note. Keyed by live
  // `agent` object via WeakMap so agent eviction/restart starts fresh and falls back to
  // inspecting `agent.session.snapshotEvents()` + `agent.inbox`.
  const appendedNativeNotes = new WeakMap()

  const noteSeqKey = (workId, seq) => (
    typeof workId === 'string' && workId !== '' && Number.isInteger(seq)
      ? `${workId}:${seq}`
      : undefined
  )

  const recordAppendedNativeNote = (agent, { key, workId, seq, exchangeId } = {}) => {
    if (!agent || typeof agent !== 'object') return
    let entry = appendedNativeNotes.get(agent)
    if (entry === undefined) {
      entry = { keys: new Set(), weakExchangeIds: new Set(), seqKeys: new Set() }
      appendedNativeNotes.set(agent, entry)
    }
    const sk = noteSeqKey(workId, seq)
    const hasKey = typeof key === 'string' && key !== ''
    if (hasKey) entry.keys.add(key)
    if (sk !== undefined) entry.seqKeys.add(sk)
    if (!hasKey && sk === undefined && typeof exchangeId === 'string' && exchangeId !== '') {
      entry.weakExchangeIds.add(exchangeId)
    }
  }

  const noteStrongKey = (note) => {
    if (typeof note?.dshIdempotencyKey === 'string' && note.dshIdempotencyKey !== '') return note.dshIdempotencyKey
    if (typeof note?.dedupKey === 'string' && note.dedupKey !== '') return note.dedupKey
    return undefined
  }

  const isLegacySyntheticSourceKey = src => (
    typeof src?.coordWorkId === 'string' && src.coordWorkId !== ''
    && Number.isInteger(src?.coordNoteSeq)
    && src.idempotencyKey === `coord-note:${src.coordWorkId}:${src.coordNoteSeq}`
  )

  const sourceExplicitKey = (src, { legacyKeyCache, neededKeys } = {}) => {
    if (!src || typeof src !== 'object') return undefined
    if (src.coordSyntheticKey === true) return undefined
    if (typeof src.idempotencyKey !== 'string' || src.idempotencyKey === '') return undefined
    // Pre-upgrade (v0.4.12) session logs wrote `coord-note:<workId>:<seq>` without
    // `coordSyntheticKey` for unkeyed stored rows, and also omitted `coordExplicitKey`
    // when a caller's explicit request ID happened to match that coordinate string.
    // Disambiguate using the original SQLite row when available: preserve the key as
    // explicit only when that row stored the same strong key; otherwise keep it synthetic.
    if (src.coordExplicitKey !== true && isLegacySyntheticSourceKey(src)) {
      if (neededKeys !== undefined && !neededKeys.has(src.idempotencyKey)) return undefined
      const rowCacheKey = `${src.coordWorkId}\0${src.coordNoteSeq}`
      if (legacyKeyCache !== undefined && legacyKeyCache.has(rowCacheKey)) {
        const cached = legacyKeyCache.get(rowCacheKey)
        return cached === src.idempotencyKey ? cached : undefined
      }
      let queried = false
      let storedStrongKey
      try {
        const db = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
        if (db && !db.isClosed?.() && typeof db.listInbox === 'function' && src.coordNoteSeq >= 1) {
          const origRow = db.listInbox(src.coordWorkId, {
            afterSeq: src.coordNoteSeq - 1,
            kind: 'note',
            limit: 1,
          })[0]
          queried = true
          if (origRow?.seq === src.coordNoteSeq) storedStrongKey = noteStrongKey(origRow)
        }
      } catch {
        // Fall through to coordinate-only synthetic treatment if coordDb is unavailable.
      }
      if (queried && legacyKeyCache !== undefined) legacyKeyCache.set(rowCacheKey, storedStrongKey ?? null)
      return storedStrongKey === src.idempotencyKey ? src.idempotencyKey : undefined
    }
    return src.idempotencyKey
  }

  const collectNeededStrongKeys = (entries) => {
    const needed = new Set()
    for (const entry of entries) {
      const k = noteStrongKey(entry?.note) ?? (entry?.note === undefined && typeof entry?.key === 'string' && entry.key !== '' ? entry.key : undefined)
      if (k !== undefined) needed.add(k)
    }
    return needed
  }

  // Injective transport-key encoding for DSH `appendNote(..., { idempotencyKey })`:
  // - Explicit keys not starting with `coord-note:` pass through unchanged.
  // - Explicit keys starting with `coord-note:` escape under `coord-note:key:<raw>`.
  // - Unkeyed stored rows encode under `coord-note:row:<encodeURIComponent(workId)>:<seq>`.
  // The three images are pairwise disjoint and 1-to-1 on all strings.
  const explicitNoteTransportKey = key => (
    typeof key === 'string' && key.startsWith('coord-note:') ? `coord-note:key:${key}` : key
  )

  const syntheticNoteTransportKey = (workId, seq) => (
    `coord-note:row:${encodeURIComponent(String(workId))}:${seq}`
  )

  const buildStoredNoteMessage = (workId, note) => {
    const text = note.payload?.renderedText ?? note.bodyPreview ?? ''
    if (text === '') return undefined
    const storedKey = noteStrongKey(note)
    const transportKey = storedKey !== undefined
      ? explicitNoteTransportKey(storedKey)
      : syntheticNoteTransportKey(workId, note.seq)
    const files = Array.isArray(note.payload?.files) ? note.payload.files : []
    const images = Array.isArray(note.payload?.images) ? note.payload.images : []
    const senderName = note.payload?.fromName ?? note.payload?.senderName
    const exchangeId = typeof note.payload?.exchangeId === 'string' && note.payload.exchangeId !== ''
      ? note.payload.exchangeId
      : undefined
    return {
      key: storedKey,
      transportKey,
      exchangeId,
      message: createUserMessage({
        content: [
          { type: 'text', text },
          ...images.map(attachment => ({ type: 'image', attachment })),
          ...files.map(attachment => ({ type: 'file', attachment })),
        ],
        source: {
          kind: SOURCE_KIND,
          form: 'relay',
          role: note.payload?.role ?? 'note',
          silent: true,
          idempotencyKey: storedKey ?? transportKey,
          ...(storedKey === undefined
            ? { coordSyntheticKey: true }
            : (storedKey === `coord-note:${workId}:${note.seq}` ? { coordExplicitKey: true } : {})),
          coordWorkId: workId,
          coordNoteSeq: note.seq,
          ...(exchangeId ? { exchangeId } : {}),
          ...(typeof senderName === 'string' && senderName !== '' ? { senderName } : {}),
          ...(typeof note.payload?.workRef === 'string' && note.payload.workRef !== '' ? { workRef: note.payload.workRef } : {}),
          ...(note.senderBotId ? { senderSessionId: note.senderBotId } : {}),
        },
      }),
    }
  }

  const ownerBotIdsForSession = (coordDb, sessionId, { hintWork, sessionWork } = {}) => {
    const owners = new Set()
    const add = (id) => {
      if (typeof id === 'string' && id !== '') owners.add(id)
    }
    add(rt.chatOwners?.get?.(sessionId))
    add(rt.selfOf?.(sessionId))
    add(rt.groupOwners?.get?.(sessionId)?.botId)
    add(rt.taskOwners?.get?.(sessionId)?.botId)
    add(rt.pastOwners?.get?.(sessionId)?.botId)
    add(sessionWork?.botId)
    if (hintWork?.kind === 'foreground') {
      const scope = explicitSessionScopeForBot(coordDb, hintWork.botId, sessionId)
      if (scope.kind === 'foreground' || scope.kind === 'owned-non-foreground') add(hintWork.botId)
    }
    if (owners.size === 0) {
      const bots = rt.state?.bots
      if (bots && typeof bots === 'object') {
        for (const [key, bot] of Object.entries(bots)) {
          const botId = typeof bot?.id === 'string' && bot.id !== '' ? bot.id : key
          if (threadOfPart(bot, sessionId)?.thread === 'task' || rt.chatOf?.(botId) === sessionId) add(botId)
        }
      }
      const rooms = rt.state?.rooms
      if (rooms && typeof rooms === 'object') {
        for (const room of Object.values(rooms)) {
          for (const [botId, sid] of Object.entries(room?.sessions ?? {})) {
            if (sid === sessionId) add(botId)
          }
          for (const [botId, segments] of Object.entries(room?.segments ?? {})) {
            if (Array.isArray(segments) && segments.some(segment => segment?.sessionId === sessionId)) add(botId)
          }
        }
      }
    }
    return owners
  }

  const collectUnreadNotesForSession = (coordDb, sessionId, { hintWorkId } = {}) => {
    if (!coordDb || coordDb.isClosed() || typeof sessionId !== 'string' || sessionId === '') return []
    if (findRetiredForegroundBot(sessionId) !== undefined) return []
    const noteWorks = []
    const seenWorkIds = new Set()
    const addNoteWork = (w) => {
      if (!w || seenWorkIds.has(w.workId)) return
      let scopedOnly = false
      if (w.kind === 'foreground') {
        if (typeof rt.chatOf === 'function' && rt.chatOf(w.botId) !== sessionId) {
          // Retired foreground segments stay excluded; non-foreground Bot sessions
          // still read notes parked in `fg:<botId>` with `targetSessionId === sessionId`.
          if (threadOfPart(rt.botOf?.(w.botId), sessionId)?.thread === 'current') return
          scopedOnly = true
        }
      } else {
        if (isRetiredForegroundSessionForBot(w.botId, sessionId)) return
        if (typeof w.sessionId === 'string' && w.sessionId !== '' && w.sessionId !== sessionId) return
      }
      seenWorkIds.add(w.workId)
      noteWorks.push({ work: w, scopedOnly })
    }
    const unreadSessionWorks = typeof coordDb.listWorksWithUnreadNotesBySessionId === 'function'
      ? coordDb.listWorksWithUnreadNotesBySessionId(sessionId, { limit: 200 })
      : []
    const sessionWork = coordDb.getWorkBySessionId(sessionId) ?? unreadSessionWorks[0]
    const hintWork = typeof hintWorkId === 'string' && hintWorkId !== '' ? coordDb.getWork(hintWorkId) : undefined
    for (const botId of ownerBotIdsForSession(coordDb, sessionId, { hintWork, sessionWork })) {
      addNoteWork(coordDb.getForegroundWork(botId))
    }
    for (const w of unreadSessionWorks) addNoteWork(w)
    addNoteWork(sessionWork)
    if (hintWork !== undefined && hintWork.kind !== 'foreground' && !seenWorkIds.has(hintWork.workId)) {
      addNoteWork(hintWork)
    }
    if (noteWorks.length === 0) return []
    const unreadNotes = []
    for (const { work: w, scopedOnly } of noteWorks) {
      const listOpts = scopedOnly
        ? { unreadOnly: true, kind: 'note', targetSessionId: sessionId }
        : { unreadOnly: true, kind: 'note', noteGeneration: foregroundNoteGeneration(w), forSessionId: sessionId }
      for (const m of coordDb.listInbox(w.workId, listOpts)) {
        if (m.kind !== 'note' || m.archived === true) continue
        if (scopedOnly) {
          if (scopedNoteTarget(m) === sessionId) unreadNotes.push({ work: w, workId: w.workId, note: m })
        } else if (currentNote(w, m) && noteTargetsSession(m, sessionId)) {
          unreadNotes.push({ work: w, workId: w.workId, note: m })
        }
      }
    }
    return unreadNotes
  }

  const isNoteMessageSource = src => Boolean(
    src && typeof src === 'object'
    && (src.silent === true || src.role === 'note' || Number.isInteger(src.coordNoteSeq)),
  )

  const collectUnreadNotesForSessionByKey = (coordDb, sessionId, { idempotencyKey, exchangeId } = {}) => {
    if (!coordDb || coordDb.isClosed() || typeof sessionId !== 'string' || sessionId === '') return []
    if (findRetiredForegroundBot(sessionId) !== undefined) return []
    const hasIdem = typeof idempotencyKey === 'string' && idempotencyKey !== ''
    const hasEx = typeof exchangeId === 'string' && exchangeId !== ''
    if (!hasIdem && !hasEx) return []
    const fgWorkIds = new Set()
    const sessionWork = coordDb.getWorkBySessionId(sessionId)
    for (const botId of ownerBotIdsForSession(coordDb, sessionId, { sessionWork })) {
      const fgWork = coordDb.getForegroundWork(botId)
      if (fgWork !== undefined) fgWorkIds.add(fgWork.workId)
    }
    const candidates = []
    const seen = new Set()
    const addRow = (note) => {
      if (!note || note.kind !== 'note' || note.readAt !== null || note.archived === true) return
      const rowKey = `${note.workId}:${note.seq}`
      if (seen.has(rowKey)) return
      seen.add(rowKey)
      const work = coordDb.getWork(note.workId)
      if (work === undefined || !currentNote(work, note) || !noteBelongsToSession(work, note, sessionId)) return
      if (work.kind !== 'foreground' && typeof work.sessionId === 'string' && work.sessionId !== '' && work.sessionId !== sessionId) return
      candidates.push({ work, workId: work.workId, note })
    }
    if (typeof coordDb.findUnreadNotesByKey === 'function') {
      for (const note of coordDb.findUnreadNotesByKey({ sessionId, idempotencyKey, exchangeId })) addRow(note)
      for (const fgWorkId of fgWorkIds) {
        for (const note of coordDb.findUnreadNotesByKey({ workId: fgWorkId, idempotencyKey, exchangeId })) addRow(note)
      }
    }
    return candidates
  }

  const sourceMatchesStoredNote = (src, workId, note, key, exchangeId, keyOpts) => {
    if (!src || typeof src !== 'object') return false
    const noteSk = noteSeqKey(workId, note?.seq)
    const srcSk = noteSeqKey(src.coordWorkId, src.coordNoteSeq)
    if (noteSk !== undefined && srcSk !== undefined && noteSk === srcSk) return true
    const srcKey = sourceExplicitKey(src, keyOpts)
    const strongNoteKey = noteStrongKey(note) ?? (note === undefined && typeof key === 'string' && key !== '' ? key : undefined)
    if (srcKey !== undefined) {
      return strongNoteKey !== undefined && srcKey === strongNoteKey
    }
    // If the event carries an exact row coordinate `(coordWorkId, coordNoteSeq)` for a
    // different row without an explicit `idempotencyKey`, never fall back to `exchangeId`.
    if (srcSk !== undefined) return false
    const srcEx = typeof src.exchangeId === 'string' && src.exchangeId !== '' ? src.exchangeId : undefined
    const noteEx = typeof exchangeId === 'string' && exchangeId !== ''
      ? exchangeId
      : (typeof note?.payload?.exchangeId === 'string' && note.payload.exchangeId !== '' ? note.payload.exchangeId : undefined)
    return srcEx !== undefined && noteEx !== undefined && srcEx === noteEx
  }

  // Incremental per-session cursor cache for `collectAlreadyPresentNoteIdentities`:
  // avoids O(N) synchronous event-log scans on every `agent/pre-step`, `dispatchNote`,
  // and `appendStoredNotesToAgent` call on long sessions. Automatically resets on new
  // session objects (part rollover/reload), event truncation/reset, `snapshotEvents`
  // replacement, or explicit session release/archive.
  const sessionNoteEventCache = new WeakMap()
  const sessionNoteCacheById = new Map()
  const invalidateSessionNoteEventCache = (sessionOrId) => {
    if (typeof sessionOrId === 'string' && sessionOrId !== '') {
      const ref = sessionNoteCacheById.get(sessionOrId)
      sessionNoteCacheById.delete(sessionOrId)
      const cachedSession = ref?.deref()
      if (cachedSession !== undefined) sessionNoteEventCache.delete(cachedSession)
    } else if (sessionOrId !== null && typeof sessionOrId === 'object') {
      sessionNoteEventCache.delete(sessionOrId)
    }
  }
  const offNoteCacheReleased = rt.onSessionReleased?.((sessionId) => {
    invalidateSessionNoteEventCache(sessionId)
  })
  const offNoteCacheArchived = ctx.on?.('workspace/session-archived', ({ sessionId } = {}) => {
    invalidateSessionNoteEventCache(sessionId)
  })

  const scanSessionNoteEvents = (session) => {
    if (!session || typeof session !== 'object') return undefined
    const canUseSeqCursor = Number.isInteger(session.seq) && session.seq >= 0
      && typeof session.eventAt === 'function'
      && (typeof session.snapshotEvents !== 'function' || !Object.hasOwn(session, 'snapshotEvents'))
    let length
    let getAt
    let snapshotFn
    if (canUseSeqCursor) {
      length = session.seq
      getAt = index => session.eventAt(index)
      snapshotFn = null
    } else if (typeof session.snapshotEvents === 'function') {
      snapshotFn = session.snapshotEvents
      const events = snapshotFn.call(session)
      if (!Array.isArray(events)) return undefined
      length = events.length
      getAt = index => events[index]
    } else {
      return undefined
    }
    let cache = sessionNoteEventCache.get(session)
    let valid = cache !== undefined
      && cache.snapshotFn === snapshotFn
      && length >= cache.cursor
    if (valid && cache.cursor > 0) {
      const prevLast = getAt(cache.cursor - 1)
      valid = getAt(0) === cache.firstEvent
        && prevLast === cache.lastEvent
        && prevLast?.seq === cache.lastSeq
    }
    if (!valid) {
      cache = {
        snapshotFn,
        cursor: 0,
        firstEvent: undefined,
        lastEvent: undefined,
        lastSeq: undefined,
        queues: { 'next-step': [], 'next-turn': [], note: [] },
        currentTurn: undefined,
        claimedInCurrentTurn: [],
        committed: { keys: new Set(), weakExchangeIds: new Set(), seqKeys: new Set() },
        legacyCommittedByKey: new Map(),
      }
      sessionNoteEventCache.set(session, cache)
      if (typeof session.id === 'string' && session.id !== '') {
        if (sessionNoteCacheById.size >= 512) {
          for (const [sid, ref] of sessionNoteCacheById) {
            if (ref.deref() === undefined) sessionNoteCacheById.delete(sid)
          }
        }
        sessionNoteCacheById.set(session.id, new WeakRef(session))
      }
    }
    for (let i = cache.cursor; i < length; i += 1) {
      const ev = getAt(i)
      if (!ev || typeof ev !== 'object') continue
      if (ev.type === 'session/end-seed' && ev.data?.inherited === true) {
        cache.queues.note.length = 0
        cache.claimedInCurrentTurn.length = 0
        continue
      }
      if (ev.type === 'turn/start') {
        cache.currentTurn = ev.data?.turn
        cache.claimedInCurrentTurn.length = 0
        continue
      }
      if (ev.type === 'turn/end') {
        cache.currentTurn = undefined
        cache.claimedInCurrentTurn.length = 0
        continue
      }
      if (ev.type === 'user/message') {
        const src = ev.data?.source
        if (!isNoteMessageSource(src)) continue
        const sk = noteSeqKey(src.coordWorkId, src.coordNoteSeq)
        if (sk !== undefined) cache.committed.seqKeys.add(sk)
        if (src.coordSyntheticKey !== true && typeof src.idempotencyKey === 'string' && src.idempotencyKey !== '') {
          if (src.coordExplicitKey !== true && isLegacySyntheticSourceKey(src)) {
            let list = cache.legacyCommittedByKey.get(src.idempotencyKey)
            if (list === undefined) cache.legacyCommittedByKey.set(src.idempotencyKey, list = [])
            list.push(src)
          } else {
            cache.committed.keys.add(src.idempotencyKey)
          }
        } else if (sk === undefined && typeof src.exchangeId === 'string' && src.exchangeId !== '') {
          cache.committed.weakExchangeIds.add(src.exchangeId)
        }
        continue
      }
      if (ev.type === 'agent/inbox/spliced' || ev.type === 'agent/inbox/note-spliced') {
        const targetName = ev.type === 'agent/inbox/note-spliced' ? 'note' : ev.data?.target
        const queue = cache.queues[targetName]
        const inserted = Array.isArray(ev.data?.inserted) ? ev.data.inserted : []
        let removed = []
        if (queue !== undefined) {
          const start = Number.isInteger(ev.data?.start) && ev.data.start >= 0 ? ev.data.start : 0
          const removedCount = Number.isInteger(ev.data?.removedCount) && ev.data.removedCount >= 0 ? ev.data.removedCount : 0
          removed = queue.splice(start, removedCount, ...inserted)
        }
        if (cache.currentTurn !== undefined && ev.data?.outcome !== 'canceled' && ev.data?.outcome !== 'cancelled') {
          for (const msg of removed) {
            if (targetName === 'note' || isNoteMessageSource(msg?.source)) cache.claimedInCurrentTurn.push(msg)
          }
        }
      }
    }
    if (length !== cache.cursor) {
      cache.cursor = length
      if (length > 0) {
        if (cache.firstEvent === undefined) cache.firstEvent = getAt(0)
        cache.lastEvent = getAt(length - 1)
        cache.lastSeq = cache.lastEvent?.seq
      } else {
        cache.firstEvent = undefined
        cache.lastEvent = undefined
        cache.lastSeq = undefined
      }
    }
    return cache
  }

  const collectAlreadyPresentNoteIdentities = (agent, extraMessages = [], { sessionId, includePendingPreStep = false, neededKeys } = {}) => {
    const keys = new Set()
    const weakExchangeIds = new Set()
    const seqKeys = new Set()
    const committedKeys = new Set()
    const committedWeakExchangeIds = new Set()
    const committedSeqKeys = new Set()
    const legacyKeyCache = new Map()
    const keyOpts = { legacyKeyCache, neededKeys }
    const addSource = (src, { committed = false } = {}) => {
      if (!src || typeof src !== 'object') return
      const sk = noteSeqKey(src.coordWorkId, src.coordNoteSeq)
      const srcKey = sourceExplicitKey(src, keyOpts)
      if (srcKey !== undefined) {
        keys.add(srcKey)
        if (committed) committedKeys.add(srcKey)
      }
      if (sk !== undefined) {
        seqKeys.add(sk)
        if (committed) committedSeqKeys.add(sk)
      }
      if (srcKey === undefined && sk === undefined && typeof src.exchangeId === 'string' && src.exchangeId !== '') {
        weakExchangeIds.add(src.exchangeId)
        if (committed) committedWeakExchangeIds.add(src.exchangeId)
      }
    }

    for (const msg of Array.isArray(extraMessages) ? extraMessages : []) {
      if (isNoteMessageSource(msg?.source)) addSource(msg.source)
    }

    const tracked = agent && typeof agent === 'object' ? appendedNativeNotes.get(agent) : undefined
    if (tracked !== undefined) {
      for (const k of tracked.keys) keys.add(k)
      for (const ex of tracked.weakExchangeIds) weakExchangeIds.add(ex)
      for (const sk of tracked.seqKeys) seqKeys.add(sk)
    }

    if (includePendingPreStep && typeof sessionId === 'string' && sessionId !== '') {
      const pendingAck = pendingFallbackNoteAcks.get(sessionId)
      for (const entry of Array.isArray(pendingAck?.entries) ? pendingAck.entries : []) {
        const sk = noteSeqKey(entry?.workId, entry?.seq)
        if (typeof entry?.key === 'string' && entry.key !== '') keys.add(entry.key)
        if (sk !== undefined) seqKeys.add(sk)
      }
    }

    const inbox = agent?.inbox
    if (inbox && typeof inbox === 'object') {
      for (const bucket of [inbox.notes, inbox.note]) {
        for (const msg of Array.isArray(bucket) ? bucket : []) addSource(msg?.source)
      }
      for (const bucket of [inbox.nextStep, inbox.nextTurn]) {
        for (const msg of Array.isArray(bucket) ? bucket : []) {
          if (isNoteMessageSource(msg?.source)) addSource(msg.source)
        }
      }
    }

    const scanned = scanSessionNoteEvents(agent?.session)
    if (scanned !== undefined) {
      if (scanned.legacyCommittedByKey.size > 0) {
        if (neededKeys !== undefined) {
          for (const key of neededKeys) {
            const sources = scanned.legacyCommittedByKey.get(key)
            if (sources === undefined) continue
            for (const src of sources) addSource(src, { committed: true })
          }
        } else {
          for (const sources of scanned.legacyCommittedByKey.values()) {
            for (const src of sources) addSource(src, { committed: true })
          }
        }
      }
      for (const msg of scanned.queues.note) addSource(msg?.source)
      for (const queue of [scanned.queues['next-step'], scanned.queues['next-turn']]) {
        for (const msg of queue) {
          if (isNoteMessageSource(msg?.source)) addSource(msg.source)
        }
      }
      if (agent?.status === 'running') {
        for (const msg of scanned.claimedInCurrentTurn) addSource(msg?.source)
      }
    }

    return {
      keys,
      weakExchangeIds,
      seqKeys,
      committedKeys,
      committedWeakExchangeIds,
      committedSeqKeys,
      cachedCommitted: scanned?.committed,
    }
  }

  const matchesNoteIdentitySets = (keySet, weakExSet, seqKeySet, workId, note, key, exchangeId) => {
    const sk = noteSeqKey(workId, note?.seq)
    if (sk !== undefined && seqKeySet.has(sk)) return true
    const strongKey = noteStrongKey(note) ?? (note === undefined && typeof key === 'string' && key !== '' ? key : undefined)
    if (strongKey !== undefined && keySet.has(strongKey)) return true
    const noteEx = typeof exchangeId === 'string' && exchangeId !== ''
      ? exchangeId
      : (typeof note?.payload?.exchangeId === 'string' && note.payload.exchangeId !== '' ? note.payload.exchangeId : undefined)
    if (noteEx !== undefined && weakExSet.has(noteEx)) return true
    return false
  }

  const matchesCachedCommitted = (already, workId, note, key, exchangeId) => (
    already.cachedCommitted !== undefined && matchesNoteIdentitySets(
      already.cachedCommitted.keys, already.cachedCommitted.weakExchangeIds, already.cachedCommitted.seqKeys,
      workId, note, key, exchangeId,
    )
  )

  const isNoteAlreadyPresent = (already, workId, note, key, exchangeId) => (
    matchesNoteIdentitySets(already.keys, already.weakExchangeIds, already.seqKeys, workId, note, key, exchangeId)
    || matchesCachedCommitted(already, workId, note, key, exchangeId)
  )

  const isNoteCommitted = (already, workId, note, key, exchangeId) => (
    matchesNoteIdentitySets(already.committedKeys, already.committedWeakExchangeIds, already.committedSeqKeys, workId, note, key, exchangeId)
    || matchesCachedCommitted(already, workId, note, key, exchangeId)
  )

  const buildCommittedNoteIndex = (events, { legacyKeyCache, neededKeys } = {}) => {
    if (!Array.isArray(events) || events.length === 0) return undefined
    const keys = new Set()
    const weakExchangeIds = new Set()
    const seqKeys = new Set()
    const keyOpts = { legacyKeyCache, neededKeys }
    for (const ev of events) {
      if (ev?.type !== 'user/message') continue
      const src = ev.data?.source
      if (!isNoteMessageSource(src)) continue
      const sk = noteSeqKey(src.coordWorkId, src.coordNoteSeq)
      const srcKey = sourceExplicitKey(src, keyOpts)
      if (srcKey !== undefined) keys.add(srcKey)
      if (sk !== undefined) seqKeys.add(sk)
      if (srcKey === undefined && sk === undefined && typeof src.exchangeId === 'string' && src.exchangeId !== '') {
        weakExchangeIds.add(src.exchangeId)
      }
    }
    return { keys, weakExchangeIds, seqKeys }
  }

  const committedIndexMatchesNote = (index, workId, note, key, exchangeId) => (
    index !== undefined
    && matchesNoteIdentitySets(index.keys, index.weakExchangeIds, index.seqKeys, workId, note, key, exchangeId)
  )

  const eventsContainCommittedNote = (events, workId, note, key, exchangeId, { legacyKeyCache } = {}) => {
    if (!Array.isArray(events) || events.length === 0) return false
    const strongNoteKey = noteStrongKey(note) ?? (note === undefined && typeof key === 'string' && key !== '' ? key : undefined)
    const keyOpts = {
      legacyKeyCache,
      neededKeys: strongNoteKey !== undefined ? new Set([strongNoteKey]) : new Set(),
    }
    for (const ev of events) {
      if (ev?.type !== 'user/message') continue
      const src = ev.data?.source
      if (!isNoteMessageSource(src)) continue
      if (sourceMatchesStoredNote(src, workId, note, key, exchangeId, keyOpts)) return true
    }
    return false
  }

  // Persisted-only session log reader for note durability checkpoints:
  // 1. Prefers `sessionPersistence.open(sessionId, 'read')`, which reads disk directly even
  //    when a live session exists (unlike `observeSession`, which prefers live snapshots).
  // 2. Falls back to `sessionQuery.observeSession` ONLY when `obs.source === 'prepared'`.
  // 3. Never invokes non-persisted readers (`inspectSession`, `readSession`, etc.).
  // 4. Always enforces a hard wall-clock deadline via `boundedDispatchStage`, actively closing
  //    any open handle or observation immediately on timeout (and again if `open` resolves late).
  const readPersistedNoteEvidenceBounded = async (sessionId, { signal, timeoutMs = flushTimeoutMs() } = {}) => {
    if (typeof sessionId !== 'string' || sessionId === '' || disposed || signal?.aborted) return undefined
    const ac = new AbortController()
    let activeHandle
    let activeObs
    const closedHandles = new Set()
    const disposedObservations = new Set()
    const closeHandleOnce = (handle) => {
      const target = handle ?? activeHandle
      if (!target) return
      if (target === activeHandle) activeHandle = undefined
      if (closedHandles.has(target)) return
      closedHandles.add(target)
      try { void Promise.resolve(target.close?.()).catch(() => {}) } catch {}
    }
    const disposeObsOnce = (obs) => {
      const target = obs ?? activeObs
      if (!target) return
      if (target === activeObs) activeObs = undefined
      if (disposedObservations.has(target)) return
      disposedObservations.add(target)
      try { target?.[Symbol.dispose]?.() } catch {}
    }
    const abortAndRelease = () => {
      if (!ac.signal.aborted) ac.abort()
      closeHandleOnce()
      disposeObsOnce()
    }
    if (signal) {
      if (signal.aborted) return undefined
      signal.addEventListener('abort', abortAndRelease, { once: true })
    }
    const timer = setTimeout(abortAndRelease, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    const readPersistedOnly = async () => {
      const persistence = serviceOf(ctx, 'sessionPersistence')
      if (typeof persistence?.open === 'function') {
        let handle
        try {
          handle = await persistence.open(sessionId, 'read', { signal: ac.signal })
          if (ac.signal.aborted) {
            closeHandleOnce(handle)
            return { status: 'error', error: ac.signal.reason }
          }
          activeHandle = handle
          const read = await handle.read(0, undefined, { signal: ac.signal })
          return { status: 'ok', events: Array.isArray(read?.events) ? [...read.events] : [], persisted: true, source: 'persisted' }
        } catch (error) {
          if (error?.name === 'SessionPersistenceNotFoundError' || isMissingSessionError(error) || isNotFoundSessionError(error)) {
            return { status: 'not_found', events: [], persisted: true, source: 'persisted' }
          }
          return { status: 'error', error }
        } finally {
          closeHandleOnce(handle)
        }
      }
      const query = serviceOf(ctx, 'sessionQuery')
      if (typeof query?.observeSession === 'function') {
        let obs
        try {
          obs = await query.observeSession(sessionId, { projectionMode: 'none', signal: ac.signal })
          if (ac.signal.aborted) {
            disposeObsOnce(obs)
            return { status: 'error', error: ac.signal.reason }
          }
          activeObs = obs
          const isPrepared = obs?.source === 'prepared'
          return {
            status: 'ok',
            events: isPrepared && Array.isArray(obs?.events) ? [...obs.events] : [],
            persisted: isPrepared,
            source: isPrepared ? 'persisted' : (obs?.source === 'live' ? 'live' : 'unknown'),
          }
        } catch (error) {
          if (isMissingSessionError(error) || isNotFoundSessionError(error)) {
            return { status: 'not_found', events: [], persisted: true, source: 'persisted' }
          }
          return { status: 'error', error }
        } finally {
          disposeObsOnce(obs)
        }
      }
      return { status: 'unavailable' }
    }
    try {
      const evidence = await boundedDispatchStage(
        readPersistedOnly,
        'persisted note evidence',
        sessionId,
        timeoutMs,
      )
      if (evidence?.status === 'ok' && evidence.persisted === true && Array.isArray(evidence.events)) {
        return evidence.events
      }
      return undefined
    } catch {
      abortAndRelease()
      return undefined
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', abortAndRelease)
    }
  }

  const ackStoredNoteIfWritable = (coordDb, workId, note, dispatchLease = rt.teamWriteLease?.(), ackOptions = {}) => {
    if (!coordDb || !hasNoteWriteLease(coordDb, dispatchLease) || typeof coordDb.ackInboxSeq !== 'function') return false
    if (typeof workId !== 'string' || workId === '' || !Number.isInteger(note?.seq) || note?.archived === true) return false
    try {
      coordDb.ackInboxSeq(workId, note.seq, ackOptions)
      return true
    } catch {
      return false
    }
  }

  const ackCommittedNotesAfterPersist = async (sessionId, agent, candidates, {
    coordDb,
    dispatchLease = rt.teamWriteLease?.(),
    signal,
    skipFlush = false,
  } = {}) => {
    if (!Array.isArray(candidates) || candidates.length === 0 || disposed || signal?.aborted) return 0
    if (typeof sessionId !== 'string' || sessionId === '') return 0
    let flushConfirmed = false
    const session = agent?.status !== 'disposed' ? (agent?.session ?? liveSessionForFlush(sessionId)) : undefined
    const hasEvidenceRequired = candidates.some(candidate => candidate.requireEvidence === true)
    // Snapshot live session events BEFORE flushing so any committed event accepted under
    // `flushConfirmed` is strictly known to have been present prior to the durability flush.
    const liveEvents = hasEvidenceRequired && typeof session?.snapshotEvents === 'function'
      ? session.snapshotEvents()
      : undefined
    if (!skipFlush && session !== undefined && typeof ctx.sessions?.flush === 'function') {
      try {
        const flushed = await boundedDispatchStage(
          () => ctx.sessions.flush(session),
          'session flush',
          sessionId,
          flushTimeoutMs(),
        )
        flushConfirmed = flushed !== false
      } catch {
        flushConfirmed = false
      }
    }
    const legacyKeyCache = new Map()
    const neededKeys = collectNeededStrongKeys(candidates)
    const liveIndex = flushConfirmed
      ? buildCommittedNoteIndex(liveEvents, { legacyKeyCache, neededKeys })
      : undefined
    const needsPersistedCheck = !flushConfirmed || (
      hasEvidenceRequired && candidates.some(candidate => (
        candidate.requireEvidence === true
        && !committedIndexMatchesNote(liveIndex, candidate.workId, candidate.note, candidate.key, candidate.exchangeId)
      ))
    )
    let persistedEvents
    if (needsPersistedCheck && !disposed && !signal?.aborted) {
      persistedEvents = await readPersistedNoteEvidenceBounded(sessionId, { signal, timeoutMs: flushTimeoutMs() })
    }
    if ((!flushConfirmed && persistedEvents === undefined) || disposed || signal?.aborted) return 0
    const latestDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : coordDb
    if (!latestDb || !hasNoteWriteLease(latestDb, dispatchLease)) return 0
    const persistedIndex = buildCommittedNoteIndex(persistedEvents, { legacyKeyCache, neededKeys })
    let acked = 0
    for (const candidate of candidates) {
      if (candidate.requireEvidence === true) {
        const confirmedInLive = flushConfirmed
          && committedIndexMatchesNote(liveIndex, candidate.workId, candidate.note, candidate.key, candidate.exchangeId)
        const confirmedOnDisk = committedIndexMatchesNote(persistedIndex, candidate.workId, candidate.note, candidate.key, candidate.exchangeId)
        if (!confirmedInLive && !confirmedOnDisk) continue
      } else if (!flushConfirmed && !committedIndexMatchesNote(persistedIndex, candidate.workId, candidate.note, candidate.key, candidate.exchangeId)) {
        continue
      }
      if (ackStoredNoteIfWritable(latestDb, candidate.workId, candidate.note, dispatchLease)) acked += 1
    }
    return acked
  }

  const retireCommittedNoteCopiesAfterFlush = (coordDb, sessionId, source) => {
    if (!isNoteMessageSource(source)) return
    const directWorkId = typeof source.coordWorkId === 'string' && source.coordWorkId !== '' ? source.coordWorkId : undefined
    const directSeq = Number.isInteger(source.coordNoteSeq) ? source.coordNoteSeq : undefined
    const hasDirectNote = directWorkId !== undefined && directSeq !== undefined
    const idempotencyKey = sourceExplicitKey(source)
    // When the event carries an exact row coordinate `(coordWorkId, coordNoteSeq)` without a
    // strong `idempotencyKey`, never query or cross-ack other rows via `exchangeId`.
    const exchangeId = !hasDirectNote && typeof source.exchangeId === 'string' && source.exchangeId !== ''
      ? source.exchangeId
      : undefined
    if (!hasDirectNote && idempotencyKey === undefined && exchangeId === undefined) return
    const dispatchLease = rt.teamWriteLease?.()
    if (!hasNoteWriteLease(coordDb, dispatchLease)) return
    const keyMatchesNow = (idempotencyKey !== undefined || exchangeId !== undefined)
      ? collectUnreadNotesForSessionByKey(coordDb, sessionId, { idempotencyKey, exchangeId })
        .filter(({ workId: noteWorkId, note }) => sourceMatchesStoredNote(source, noteWorkId, note, noteStrongKey(note), note.payload?.exchangeId))
      : []
    if (!hasDirectNote && keyMatchesNow.length === 0) return
    const flushKey = `${sessionId}\0${hasDirectNote ? `${directWorkId}:${directSeq}` : ''}\0${idempotencyKey ?? ''}\0${exchangeId ?? ''}`
    if (pendingCommittedNoteFlushes.has(flushKey)) return
    const initialSession = liveSessionForFlush(sessionId)
    const run = (async () => {
      // Yield one microtask before flushing so any DSH persistence listener registered
      // after this callback has enqueued the `user/message` event into the checkpoint batch.
      await Promise.resolve()
      try {
        const midDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : coordDb
        if (disposed || !hasNoteWriteLease(midDb, dispatchLease)) return
        let flushConfirmed = false
        const liveAgent = ctx.get?.('agents')?.get?.(sessionId)
        if (initialSession !== undefined
          && liveAgent?.status !== 'disposed'
          && liveSessionForFlush(sessionId) === initialSession
          && typeof ctx.sessions?.flush === 'function') {
          try {
            const flushed = await boundedDispatchStage(
              () => ctx.sessions.flush(initialSession),
              'session flush',
              sessionId,
              flushTimeoutMs(),
            )
            flushConfirmed = flushed !== false
          } catch {
            flushConfirmed = false
          }
        }
        let persistedEvents
        if (!flushConfirmed && !disposed) {
          persistedEvents = await readPersistedNoteEvidenceBounded(sessionId, { timeoutMs: flushTimeoutMs() })
        }
        if ((!flushConfirmed && persistedEvents === undefined) || disposed) return
        const latestDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : midDb
        if (!latestDb || !hasNoteWriteLease(latestDb, dispatchLease)) return
        const legacyKeyCache = new Map()
        let persistedIndex
        let persistedIndexKeys
        const getPersistedIndex = (needed) => {
          if (flushConfirmed) return undefined
          if (persistedIndex === undefined || [...needed].some(k => !persistedIndexKeys.has(k))) {
            persistedIndexKeys = new Set(needed)
            if (typeof idempotencyKey === 'string' && idempotencyKey !== '') persistedIndexKeys.add(idempotencyKey)
            persistedIndex = buildCommittedNoteIndex(persistedEvents, {
              legacyKeyCache,
              neededKeys: persistedIndexKeys,
            })
          }
          return persistedIndex
        }
        if (hasDirectNote) {
          const directRow = latestDb.listInbox(directWorkId, { afterSeq: directSeq - 1, unreadOnly: true, kind: 'note', limit: 1 })[0]
          const hasDirectRow = directRow?.seq === directSeq
          const directNote = hasDirectRow ? directRow : { seq: directSeq }
          const directKey = hasDirectRow ? noteStrongKey(directRow) : idempotencyKey
          const directEx = hasDirectRow ? directRow.payload?.exchangeId : source.exchangeId
          const directNeeded = new Set()
          if (typeof directKey === 'string' && directKey !== '') directNeeded.add(directKey)
          if (flushConfirmed || committedIndexMatchesNote(getPersistedIndex(directNeeded), directWorkId, directNote, directKey, directEx)) {
            // Single-row note ack: NEVER marks earlier unread waking messages read, and never
            // stamps `works.active_turn` (delayed flush completion could otherwise restore an
            // ended turn or clobber a newer turn's `activeTurn`).
            ackStoredNoteIfWritable(latestDb, directWorkId, directNote, dispatchLease)
          }
        }
        if (idempotencyKey !== undefined || exchangeId !== undefined) {
          const matching = collectUnreadNotesForSessionByKey(latestDb, sessionId, { idempotencyKey, exchangeId })
          const matchingIndex = matching.length > 0 ? getPersistedIndex(collectNeededStrongKeys(matching)) : undefined
          for (const { workId: noteWorkId, note } of matching) {
            const key = noteStrongKey(note)
            const exId = typeof note.payload?.exchangeId === 'string' && note.payload.exchangeId !== ''
              ? note.payload.exchangeId
              : undefined
            if (!sourceMatchesStoredNote(source, noteWorkId, note, key, exId, { legacyKeyCache })) continue
            if (!flushConfirmed && !committedIndexMatchesNote(matchingIndex, noteWorkId, note, key, exId)) {
              continue
            }
            ackStoredNoteIfWritable(latestDb, noteWorkId, note, dispatchLease)
          }
        }
      } catch (error) {
        if (!disposed && !isWriteLeaseLossError(error)) {
          rt.warn?.('ds-bot: durable flush for committed note %s on %s failed: %s', idempotencyKey ?? exchangeId ?? `${directWorkId}:${directSeq}`, sessionId, error?.message ?? error)
        }
      } finally {
        if (pendingCommittedNoteFlushes.get(flushKey) === run) pendingCommittedNoteFlushes.delete(flushKey)
      }
    })()
    pendingCommittedNoteFlushes.set(flushKey, run)
  }

  const markNoteSeenInSet = (already, workId, note, key, exchangeId) => {
    const hasKey = typeof key === 'string' && key !== ''
    const sk = noteSeqKey(workId, note.seq)
    if (hasKey) already.keys.add(key)
    if (sk !== undefined) already.seqKeys.add(sk)
    if (!hasKey && sk === undefined && typeof exchangeId === 'string' && exchangeId !== '') {
      already.weakExchangeIds.add(exchangeId)
    }
  }

  const appendStoredNotesToAgent = (agent, unreadNotes, { sessionId, committedCandidates } = {}) => {
    if (!agent || agent.status === 'disposed' || typeof agent.appendNote !== 'function') return 0
    if (!Array.isArray(unreadNotes) || unreadNotes.length === 0) return 0
    const targetSid = sessionId ?? agent.id ?? agent.session?.id
    const already = collectAlreadyPresentNoteIdentities(agent, [], {
      sessionId: targetSid,
      includePendingPreStep: agent.status === 'running',
      neededKeys: collectNeededStrongKeys(unreadNotes),
    })
    let appended = 0
    for (const { work, workId: noteWorkId, note } of unreadNotes) {
      if (work !== undefined && !currentNote(work, note)) continue
      if (!noteBelongsToSession(work, note, targetSid)) continue
      const built = buildStoredNoteMessage(noteWorkId, note)
      if (built === undefined) continue
      if (isNoteAlreadyPresent(already, noteWorkId, note, built.key, built.exchangeId)) {
        if (Array.isArray(committedCandidates) && isNoteCommitted(already, noteWorkId, note, built.key, built.exchangeId)) {
          committedCandidates.push({ workId: noteWorkId, note, key: built.key, exchangeId: built.exchangeId })
        }
        continue
      }
      const appendResult = agent.appendNote(built.message, { idempotencyKey: built.transportKey })
      if (appendResult?.alreadyDelivered === true) {
        // Do NOT mark `appendedNativeNotes` here: a cross-upgrade DSH transport-key collision
        // can report `alreadyDelivered` without actually storing this row, so leaving it out
        // of `appendedNativeNotes` keeps `agent/pre-step` fallback delivery intact unless
        // positive commit evidence confirms this exact row is durable in DSH.
        markNoteSeenInSet(already, noteWorkId, note, built.key, built.exchangeId)
        if (Array.isArray(committedCandidates)) {
          committedCandidates.push({
            workId: noteWorkId,
            note,
            key: built.key,
            exchangeId: built.exchangeId,
            requireEvidence: true,
          })
        }
        continue
      }
      recordAppendedNativeNote(agent, {
        key: built.key,
        workId: noteWorkId,
        seq: note.seq,
        exchangeId: built.exchangeId,
      })
      markNoteSeenInSet(already, noteWorkId, note, built.key, built.exchangeId)
      appended += 1
    }
    return appended
  }

  // D1 fallback + native safety net + D4 fallback pre-step hook (never marks newly prepended
  // SQLite notes read in pre-step; waits for durable `user/message` commit, while acknowledging
  // unread copies only after a bounded durability flush or persisted session log confirms them).
  // Even when native `zeroWakeNote` is supported, any unread SQLite note that missed immediate
  // `appendNote` (e.g. cold activation timeout or restart before flush) and is not yet present
  // on `agent` or in `decision.messages` is prepended here so direct chat turns never drop queued notes.
  ctx.on('agent/pre-step', async ({ agent, step, messages, signal }, next) => {
    const id = agent?.id ?? agent?.session?.id
    if (id !== undefined && step > 1 && fallbackYieldedSessions.has(id)) {
      return { kind: 'enter', messages: [] }
    }
    const proposed = await next()
    if (proposed?.kind === 'reject' || signal?.aborted || !Array.isArray(proposed?.messages)) return proposed
    const decision = await (rt.projectScheduledStep?.(id, proposed, step, agent) ?? proposed)
    // A schedule gate may collapse a noise-only batch into a reject, which carries no
    // messages at all: it must pass through untouched, exactly like a reject from next().
    if (decision?.kind === 'reject' || step !== 1 || id === undefined) return decision
    const gated = gateCoordinationStep(id, step, messages, decision)
    if (gated !== undefined) {
      if (gated.kind === 'enter' && Array.isArray(gated.messages) && gated.messages.length === 0
        && typeof rt.redriveInbox === 'function'
        && ((agent?.inbox?.nextTurn?.length ?? 0) > 0 || (agent?.inbox?.nextStep?.length ?? 0) > 0)) {
        const redrive = rt.redriveInbox
        void agent.whenIdle?.().then(() => { redrive(agent) }).catch(() => {})
      }
      return gated
    }
    if (!decision.messages.some(isWakingPreStepMessage) || (Array.isArray(messages) && !messages.some(isWakingPreStepMessage))) {
      return decision
    }
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!coordDb || coordDb.isClosed()) return decision
    const unreadNotes = collectUnreadNotesForSession(coordDb, id)
    if (unreadNotes.length === 0) return decision

    const already = collectAlreadyPresentNoteIdentities(
      agent,
      [...(Array.isArray(messages) ? messages : []), ...decision.messages],
      { sessionId: id, includePendingPreStep: false, neededKeys: collectNeededStrongKeys(unreadNotes) },
    )
    const toPrepend = []
    const attachedEntries = []
    const committedCandidates = []
    for (const { workId: noteWorkId, note } of unreadNotes) {
      const built = buildStoredNoteMessage(noteWorkId, note)
      if (built === undefined) continue
      if (isNoteAlreadyPresent(already, noteWorkId, note, built.key, built.exchangeId)) {
        if (isNoteCommitted(already, noteWorkId, note, built.key, built.exchangeId)) {
          committedCandidates.push({ workId: noteWorkId, note, key: built.key, exchangeId: built.exchangeId })
        }
        continue
      }
      markNoteSeenInSet(already, noteWorkId, note, built.key, built.exchangeId)
      toPrepend.push(built.message)
      attachedEntries.push({ workId: noteWorkId, seq: note.seq, ...(built.key !== undefined ? { key: built.key } : {}) })
    }
    if (committedCandidates.length > 0) {
      await ackCommittedNotesAfterPersist(id, agent, committedCandidates, {
        coordDb,
        dispatchLease: rt.teamWriteLease?.(),
        signal,
      })
    }
    if (signal?.aborted || toPrepend.length === 0) return decision
    pendingFallbackNoteAcks.set(id, { entries: attachedEntries })
    return {
      ...decision,
      messages: [...toPrepend, ...decision.messages],
    }
  })

  // D1: Zero-wake silent note delivery.
  const hasNoteWriteLease = (coordDb, dispatchLease) => {
    if (disposed || rt.readOnly?.() !== undefined) return false
    if (coordDb) return hasDispatchLease(coordDb, dispatchLease)
    if (typeof rt.teamWriteLease === 'function') {
      if (dispatchLease === undefined) return false
      if (typeof rt.assertTeamWriteLease === 'function') {
        try {
          rt.assertTeamWriteLease(dispatchLease)
        } catch (error) {
          if (isWriteLeaseLossError(error)) return false
          throw error
        }
      }
    }
    return true
  }

  const activationTimeoutMs = () => positiveTimeoutMs(rt.dispatchActivationTimeoutMs, DISPATCH_ACTIVATION_TIMEOUT_MS)
  const flushTimeoutMs = () => positiveTimeoutMs(rt.dispatchFlushTimeoutMs, DISPATCH_FLUSH_TIMEOUT_MS)
  const activationCancelTimeoutMs = () => positiveTimeoutMs(rt.dispatchActivationCancelTimeoutMs, DISPATCH_ACTIVATION_CANCEL_TIMEOUT_MS)

  async function replayPendingNotesToAgent(sessionId, {
    agent: initialAgent,
    dispatchLease,
    hintWorkId,
    resolveIfCold = false,
    flush = false,
  } = {}) {
    if (disposed || rt.readOnly?.() !== undefined || typeof sessionId !== 'string' || sessionId === '') return 0
    const lease = dispatchLease !== undefined ? dispatchLease : rt.teamWriteLease?.()
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!coordDb || coordDb.isClosed() || !hasNoteWriteLease(coordDb, lease)) return 0
    if (collectUnreadNotesForSession(coordDb, sessionId, { hintWorkId }).length === 0) return 0

    const run = async () => {
      const currentDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      if (disposed || !currentDb || currentDb.isClosed() || !hasNoteWriteLease(currentDb, lease)) return 0
      const live = ctx.get?.('agents')?.get?.(sessionId)
      let agent = live ?? (initialAgent?.status !== 'disposed' ? initialAgent : undefined)
      if (!agent && resolveIfCold && dshCapabilities().zeroWakeNote && typeof rt.resolveAgent === 'function') {
        const actBudgetMs = activationTimeoutMs()
        agent = await boundedDispatchStage(
          () => rt.resolveAgent(sessionId, { activationTimeoutMs: actBudgetMs, activationCancelTimeoutMs: activationCancelTimeoutMs() }),
          'session activation',
          sessionId,
          actBudgetMs,
          {
            onLateRejection: (lateError, { elapsedMs }) => {
              rt.warn?.(
                'ds-bot: dispatchNote late stage failure stage=%s sessionId=%s elapsedMs=%d errorCode=%s',
                'session activation',
                sessionId,
                elapsedMs,
                safeDispatchErrorCode(lateError),
              )
            },
          },
        ).catch(() => undefined)
      }
      if (!agent || agent.status === 'disposed' || typeof agent.appendNote !== 'function') return 0
      const postDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      if (disposed || !postDb || postDb.isClosed() || !hasNoteWriteLease(postDb, lease)) return 0
      const unreadNotes = collectUnreadNotesForSession(postDb, sessionId, { hintWorkId })
      if (unreadNotes.length === 0) return 0
      const committedCandidates = []
      const appended = appendStoredNotesToAgent(agent, unreadNotes, { sessionId, committedCandidates })
      if (committedCandidates.length > 0) {
        await ackCommittedNotesAfterPersist(sessionId, agent, committedCandidates, {
          coordDb: postDb,
          dispatchLease: lease,
        })
      }
      if (appended > 0 && flush && typeof ctx.sessions?.flush === 'function') {
        const flBudgetMs = flushTimeoutMs()
        await boundedDispatchStage(
          () => ctx.sessions.flush(agent.session),
          'session flush',
          sessionId,
          flBudgetMs,
          {
            onLateRejection: (lateError, { elapsedMs }) => {
              rt.warn?.(
                'ds-bot: dispatchNote late stage failure stage=%s sessionId=%s elapsedMs=%d errorCode=%s',
                'session flush',
                sessionId,
                elapsedMs,
                safeDispatchErrorCode(lateError),
              )
            },
          },
        ).catch(() => {})
      }
      return appended
    }

    return typeof rt.withSessionLease === 'function'
      ? await rt.withSessionLease(sessionId, run)
      : await run()
  }

  async function drainPendingNotes(sessionId, { agent, flush = false } = {}) {
    try {
      return await replayPendingNotesToAgent(sessionId, {
        agent,
        resolveIfCold: true,
        flush,
      })
    } catch (error) {
      if (isWriteLeaseLossError(error)) return 0
      rt.warn?.(
        'ds-bot: draining pending silent notes for %s failed errorCode=%s',
        sessionId,
        safeDispatchErrorCode(error),
      )
      return 0
    }
  }

  async function dispatchNote(target, msgSpec, opts = {}) {
    const idempotencyKey = opts.idempotencyKey ?? opts.dedupKey ?? msgSpec?.source?.idempotencyKey ?? msgSpec?.source?.exchangeId ?? `note_${randomUUID()}`
    if (disposed || rt.readOnly?.() !== undefined) {
      return { delivered: false, queuedInDb: false, idempotencyKey }
    }
    const dispatchLease = rt.teamWriteLease?.()
    let coordDb
    try {
      coordDb = rt.coordDb
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { delivered: false, queuedInDb: false, idempotencyKey }
      throw error
    }
    if (!hasNoteWriteLease(coordDb, dispatchLease)) {
      return { delivered: false, queuedInDb: false, idempotencyKey }
    }

    let workId = opts.workId
    let sessionId = opts.sessionId
    const explicitSessionId = typeof opts.sessionId === 'string' && opts.sessionId !== '' ? opts.sessionId : undefined
    let noteTargetSessionId
    let retiredForegroundTarget = false
    let parkedTerminalNote = false
    const dbOpen = Boolean(coordDb && !coordDb.isClosed())
    const rawTarget = typeof target === 'string' && target !== '' ? target : undefined
    const targetFgPrefixBotId = !workId && rawTarget !== undefined
      ? (rawTarget.startsWith('fg:') ? rawTarget.slice(3)
          : (rawTarget.startsWith('foreground:') ? rawTarget.slice('foreground:'.length) : undefined))
      : undefined
    const hasLiveOrOwnedSessionRecord = (botId, sid) => {
      if (typeof botId !== 'string' || botId === '' || typeof sid !== 'string' || sid === '') return false
      if (ctx.get?.('agents')?.get?.(sid) !== undefined) return true
      if (threadOfPart(rt.botOf?.(botId), sid)?.thread === 'task') return true
      if (rt.groupOwners?.get?.(sid)?.botId === botId || rt.taskOwners?.get?.(sid)?.botId === botId) return true
      if (typeof rt.selfOf === 'function' && rt.selfOf(sid) === botId) return true
      const rooms = rt.state?.rooms
      if (rooms && typeof rooms === 'object') {
        for (const room of Object.values(rooms)) {
          if (room?.sessions?.[botId] === sid) return true
        }
      }
      if (dbOpen && typeof coordDb.listWorksBySessionId === 'function'
        && coordDb.listWorksBySessionId(sid, { activeOnly: true, limit: 1 }).length > 0) {
        return true
      }
      return false
    }
    const shouldParkTerminalWork = (candidate, sid) => (
      candidate === undefined
      || candidate.status === 'stopping'
      || hasLiveOrOwnedSessionRecord(candidate.botId, sid)
    )
    const effectiveDedupKey = opts.dedupKey ?? idempotencyKey
    let reusedExistingNote
    const ensureFgWorkFor = (botId) => {
      if (!dbOpen || typeof botId !== 'string' || botId === '') return { work: undefined, leaseLost: false }
      const existing = coordDb.getForegroundWork(botId)
      if (existing !== undefined) return { work: existing, leaseLost: false }
      if (coordDb.readonly) return { work: undefined, leaseLost: false }
      const fgBot = rt.botOf?.(botId)
      if (fgBot === undefined) return { work: undefined, leaseLost: false }
      try {
        return {
          work: coordDb.ensureForegroundWork({
            botId: fgBot.id,
            sessionId: rt.chatOf?.(fgBot.id) ?? fgBot.sessionId ?? null,
            privacyScoped: fgBot.private === true,
            visibility: fgBot.private === true ? 'private' : 'private',
          }).work,
          leaseLost: false,
        }
      } catch (error) {
        if (isWriteLeaseLossError(error)) return { work: undefined, leaseLost: true }
        throw error
      }
    }
    let work = workId && dbOpen ? coordDb.getWork(workId) : undefined
    let addressedByWork = Boolean(workId)
    let chatBotId
    let ownChat = false
    if (!workId && rawTarget !== undefined) {
      const byAddress = dbOpen ? (coordDb.getWork(rawTarget) ?? coordDb.getWorkByLogicalAddress(rawTarget)) : undefined
      addressedByWork = byAddress !== undefined
      work = byAddress ?? (dbOpen ? coordDb.getWorkBySessionId(rawTarget) : undefined)
      chatBotId = byAddress === undefined ? rt.chatOwners?.get?.(rawTarget) : undefined
      if (byAddress === undefined && chatBotId === undefined && work?.botId && rt.chatOf?.(work.botId) === rawTarget) {
        chatBotId = work.botId
      }
      // A delegation can share the Bot's own session. Only that live chat can
      // fall back to foreground; explicit work addresses keep their scope.
      ownChat = chatBotId !== undefined && rt.chatOf?.(chatBotId) === rawTarget
      if (ownChat && work?.kind !== 'foreground' && !isActiveNoteContainer(work)) work = undefined
      workId = work?.workId
    }
    const rawTargetSessionId = !addressedByWork && targetFgPrefixBotId === undefined ? rawTarget : undefined
    const initialBotId = work?.botId ?? targetFgPrefixBotId ?? (ownChat ? chatBotId : undefined)
      ?? (rawTargetSessionId !== undefined ? findRetiredForegroundBot(rawTargetSessionId) : undefined)
    if (explicitSessionId !== undefined && initialBotId !== undefined) {
      const sameNonRetiredWorkSession = work?.sessionId === explicitSessionId
        && !isRetiredForegroundSessionForBot(initialBotId, explicitSessionId)
      if (!sameNonRetiredWorkSession && explicitSessionScopeForBot(coordDb, initialBotId, explicitSessionId).kind === 'foreign') {
        return { delivered: false, queuedInDb: false, idempotencyKey }
      }
    }
    const tryReuseExistingNote = (sourceWorkId, botId, sid) => {
      if (!dbOpen || coordDb.readonly || typeof coordDb.findNoteByKey !== 'function') return false
      const existing = coordDb.findNoteByKey({
        workId: sourceWorkId,
        botId,
        sessionId: sid,
        dedupKey: effectiveDedupKey,
        idempotencyKey,
      })
      if (existing === undefined) return false
      const existingWork = existing.workId === work?.workId ? work : coordDb.getWork(existing.workId)
      const sameSession = existingWork?.sessionId === sid || scopedNoteTarget(existing) === sid
      if (!sameSession || !noteBelongsToSession(existingWork, existing, sid)) return false
      work = existingWork ?? work
      workId = existing.workId
      noteTargetSessionId = scopedNoteTarget(existing)
      sessionId ??= sid
      reusedExistingNote = existing
      return true
    }
    const candidateSessionId = explicitSessionId ?? rawTargetSessionId ?? work?.sessionId
    const retiredBotId = candidateSessionId !== undefined
      ? findRetiredForegroundBot(candidateSessionId, initialBotId)
      : undefined
    if (retiredBotId !== undefined && (initialBotId === undefined || retiredBotId === initialBotId)) {
      // Retired `/new-part` DM segments (even when addressed by raw sessionId or via a
      // historical task workId) stay queued on `fg:<botId>` for the live foreground part
      // to drain and never write into or cold-activate the retired segment.
      retiredForegroundTarget = true
      noteTargetSessionId = undefined
      const ensured = ensureFgWorkFor(retiredBotId)
      if (ensured.leaseLost) return { delivered: false, queuedInDb: false, idempotencyKey }
      work = ensured.work
      workId = work?.workId
    } else if (work !== undefined && work.kind !== 'foreground') {
      if (!isActiveNoteContainer(work)) {
        const parkSessionId = explicitSessionId ?? rawTargetSessionId ?? work.sessionId
        const parkScope = parkSessionId !== undefined && work.botId
          ? explicitSessionScopeForBot(coordDb, work.botId, parkSessionId)
          : { kind: 'none' }
        if (parkScope.kind === 'foreign') {
          return { delivered: false, queuedInDb: false, idempotencyKey }
        }
        if (parkScope.kind === 'owned-non-foreground') {
          // Never archive non-foreground notes onto a reachable terminal or stopping work;
          // park them unread on `fg:<botId>` with `targetSessionId` (and no foregroundGeneration).
          // Terminal works targeting an unreachable session with no live agent, active work, or
          // Bot/room record keep archiving regardless of addressing form (logicalAddress, workId,
          // or raw sessionId) so unreachable notes cannot mark the ledger delivered or stall
          // `fg:<botId>`'s consumed watermark; finished own-chat works also keep archiving (#3204).
          if (shouldParkTerminalWork(work, parkSessionId) && !tryReuseExistingNote(work.workId, work.botId, parkSessionId)) {
            const ensured = ensureFgWorkFor(work.botId)
            if (ensured.leaseLost) return { delivered: false, queuedInDb: false, idempotencyKey }
            if (ensured.work !== undefined) {
              work = ensured.work
              workId = work.workId
              noteTargetSessionId = parkSessionId
              parkedTerminalNote = true
            }
          }
        }
      }
    } else if (!workId && !work) {
      const fgBotId = targetFgPrefixBotId ?? (ownChat ? chatBotId : undefined)
      const fgBot = fgBotId ? rt.botOf?.(fgBotId) : undefined
      if (fgBot !== undefined) {
        const explicitScope = explicitSessionId !== undefined
          ? explicitSessionScopeForBot(coordDb, fgBot.id, explicitSessionId)
          : undefined
        if (explicitScope?.kind === 'foreign') {
          return { delivered: false, queuedInDb: false, idempotencyKey }
        }
        if (explicitScope?.kind === 'owned-non-foreground' && isActiveNoteContainer(explicitScope.work)) {
          work = explicitScope.work
          workId = work.workId
          noteTargetSessionId = explicitSessionId
        } else if (explicitScope?.kind === 'owned-non-foreground' && explicitScope.work !== undefined && !shouldParkTerminalWork(explicitScope.work, explicitSessionId)) {
          work = explicitScope.work
          workId = work.workId
        } else if (explicitScope?.kind === 'owned-non-foreground' && tryReuseExistingNote(explicitScope.work?.workId, fgBot.id, explicitSessionId)) {
          // Reused existing non-archived session note without parking a duplicate copy on `fg:<botId>`.
        } else if (dbOpen && !coordDb.readonly) {
          const ensured = ensureFgWorkFor(fgBot.id)
          if (ensured.leaseLost) return { delivered: false, queuedInDb: false, idempotencyKey }
          work = ensured.work
          workId = work?.workId
        } else if (explicitScope?.kind === 'owned-non-foreground') {
          noteTargetSessionId = explicitSessionId
        }
      }
    }
    if (!retiredForegroundTarget && !parkedTerminalNote && reusedExistingNote === undefined && work?.kind === 'foreground' && explicitSessionId !== undefined) {
      const scope = explicitSessionScope(coordDb, work, explicitSessionId)
      if (scope.kind === 'owned-non-foreground') {
        // Never re-bind onto a reachable terminal or stopping work: `receiveMessage` auto-archives
        // notes on terminal works, which hides them from SQLite fallback drains. Unreachable
        // terminal works archive directly instead of stranding a scoped note on `fg:<botId>`.
        if (isActiveNoteContainer(scope.work)) {
          noteTargetSessionId = explicitSessionId
          workId = scope.work.workId
          work = scope.work
        } else if (scope.work !== undefined && !shouldParkTerminalWork(scope.work, explicitSessionId)) {
          workId = scope.work.workId
          work = scope.work
        } else if (!tryReuseExistingNote(scope.work?.workId, work.botId, explicitSessionId)) {
          noteTargetSessionId = explicitSessionId
        }
      } else if (scope.kind === 'foreign') {
        return { delivered: false, queuedInDb: false, idempotencyKey }
      }
    }
    const generation = noteTargetSessionId === undefined ? foregroundNoteGeneration(work) : undefined
    sessionId ??= noteTargetSessionId ?? (generation !== undefined ? rt.chatOf?.(work.botId) : undefined) ?? (opts.workId ? undefined : work?.sessionId)
    if (!sessionId && typeof target === 'string') {
      sessionId = rt.resolveLogicalSession?.(target) ?? target
    }

    let queuedInDb = false
    let note
    if (reusedExistingNote !== undefined) {
      note = reusedExistingNote
      queuedInDb = reusedExistingNote.archived !== true
    } else if (workId && coordDb && !coordDb.readonly && !coordDb.isClosed()) {
      const renderedText = typeof msgSpec === 'string'
        ? msgSpec
        : (typeof msgSpec?.text === 'string' ? msgSpec.text : textOf(msgSpec?.content))
      const contentBlocks = Array.isArray(msgSpec?.content) ? msgSpec.content : []
      const msgFiles = contentBlocks.filter(b => b?.type === 'file' && b.attachment !== undefined).map(b => b.attachment)
      const msgImages = contentBlocks.filter(b => b?.type === 'image' && b.attachment !== undefined).map(b => b.attachment)
      const basePayload = opts.payload && typeof opts.payload === 'object' ? opts.payload : {}
      const notePayload = {
        ...basePayload,
        renderedText,
        ...(basePayload.role === undefined && typeof msgSpec?.source?.role === 'string' ? { role: msgSpec.source.role } : {}),
        ...(basePayload.exchangeId === undefined && typeof msgSpec?.source?.exchangeId === 'string' ? { exchangeId: msgSpec.source.exchangeId } : {}),
        ...(basePayload.fromName === undefined && basePayload.senderName === undefined && typeof msgSpec?.source?.senderName === 'string' ? { senderName: msgSpec.source.senderName } : {}),
        ...(basePayload.workRef === undefined && typeof msgSpec?.source?.workRef === 'string' ? { workRef: msgSpec.source.workRef } : {}),
        ...(!Array.isArray(basePayload.files) && msgFiles.length > 0 ? { files: msgFiles } : {}),
        ...(!Array.isArray(basePayload.images) && msgImages.length > 0 ? { images: msgImages } : {}),
        ...(generation !== undefined ? { foregroundGeneration: generation } : {}),
      }
      if (noteTargetSessionId !== undefined) {
        notePayload.targetSessionId = noteTargetSessionId
        delete notePayload.foregroundGeneration
      } else {
        delete notePayload.targetSessionId
      }
      try {
        const recv = coordDb.receiveMessage({
          workId,
          kind: 'note',
          dedupKey: effectiveDedupKey,
          senderAddress: opts.senderAddress,
          senderBotId: opts.senderBotId,
          bodyPreview: opts.bodyPreview ?? renderedText.slice(0, 400),
          payload: notePayload,
          dshIdempotencyKey: idempotencyKey,
          wake: false,
        })
        note = recv?.message
        queuedInDb = recv?.archived !== true
      } catch (error) {
        if (isWriteLeaseLossError(error)) return { delivered: false, queuedInDb: false, idempotencyKey }
        throw error
      }
    }

    const archivedScopedNote = note !== undefined
      && !queuedInDb
      && note.archived === true
      && noteTargetSessionId !== undefined
      && typeof sessionId === 'string'
      && sessionId !== ''
      && scopedNoteTarget(note) === sessionId
    if (
      retiredForegroundTarget
      || (reusedExistingNote !== undefined && reusedExistingNote.readAt != null)
      || (note !== undefined && !archivedScopedNote && (!queuedInDb || note.readAt != null))
    ) {
      return { delivered: false, queuedInDb, idempotencyKey }
    }
    if (sessionId) {
      if (findRetiredForegroundBot(sessionId, work?.botId ?? initialBotId) !== undefined) {
        return { delivered: false, queuedInDb, idempotencyKey }
      }
      if (work?.kind === 'foreground' && noteTargetSessionId === undefined && typeof rt.chatOf === 'function' && rt.chatOf(work.botId) !== sessionId) {
        return { delivered: false, queuedInDb, idempotencyKey }
      }
      const runNative = async () => {
        const liveAgent = ctx.get?.('agents')?.get?.(sessionId)
        const actBudgetMs = activationTimeoutMs()
        let actTimedOut = false
        const actStartedAt = performance.now()
        const agent = liveAgent ?? (dshCapabilities().zeroWakeNote && typeof rt.resolveAgent === 'function'
          ? await boundedDispatchStage(
              () => rt.resolveAgent(sessionId, { activationTimeoutMs: actBudgetMs, activationCancelTimeoutMs: activationCancelTimeoutMs() }),
              'session activation',
              sessionId,
              actBudgetMs,
              {
                onTimeout: ({ elapsedMs, timeoutMs }) => {
                  actTimedOut = true
                  rt.warn?.(
                    'ds-bot: dispatchNote stage timed out stage=%s sessionId=%s idempotencyKey=%s queuedInDb=%s elapsedMs=%d budgetMs=%d',
                    'session activation',
                    sessionId,
                    idempotencyKey,
                    queuedInDb,
                    elapsedMs,
                    Math.round(timeoutMs),
                  )
                },
                onLateRejection: (lateError, { elapsedMs }) => {
                  rt.warn?.(
                    'ds-bot: dispatchNote late stage failure stage=%s sessionId=%s idempotencyKey=%s elapsedMs=%d errorCode=%s',
                    'session activation',
                    sessionId,
                    idempotencyKey,
                    elapsedMs,
                    safeDispatchErrorCode(lateError),
                  )
                },
                onLateSettle: ({ rejected, value: lateAgent }) => {
                  if (rejected || !lateAgent) return
                  void replayPendingNotesToAgent(sessionId, {
                    agent: lateAgent,
                    dispatchLease,
                    hintWorkId: workId,
                    flush: true,
                  }).catch((lateReplayError) => {
                    rt.warn?.(
                      'ds-bot: dispatchNote late stage failure stage=%s sessionId=%s idempotencyKey=%s elapsedMs=%d errorCode=%s',
                      'note replay',
                      sessionId,
                      idempotencyKey,
                      Math.max(0, Math.round(performance.now() - actStartedAt)),
                      safeDispatchErrorCode(lateReplayError),
                    )
                  })
                },
              },
            ).catch((error) => {
              if (!actTimedOut && error?.code === 'session/activation-timeout') {
                rt.warn?.(
                  'ds-bot: dispatchNote stage timed out stage=%s sessionId=%s idempotencyKey=%s queuedInDb=%s elapsedMs=%d budgetMs=%d',
                  'session activation',
                  sessionId,
                  idempotencyKey,
                  queuedInDb,
                  Math.max(0, Math.round(performance.now() - actStartedAt)),
                  Math.round(actBudgetMs),
                )
              }
              return undefined
            })
          : undefined)
        const currentDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : coordDb
        if ((coordDb && (!currentDb || currentDb.isClosed())) || !hasNoteWriteLease(currentDb ?? coordDb, dispatchLease)) {
          return { delivered: false, queuedInDb, idempotencyKey }
        }
        const liveNow = ctx.get?.('agents')?.get?.(sessionId)
        const targetAgent = liveNow ?? agent
        if (!targetAgent || targetAgent.status === 'disposed' || typeof targetAgent.appendNote !== 'function') {
          return { delivered: false, queuedInDb, idempotencyKey }
        }
        const latestWork = (workId && currentDb && !currentDb.isClosed())
          ? (currentDb.getWork(workId) ?? work)
          : work
        if (findRetiredForegroundBot(sessionId, latestWork?.botId ?? work?.botId ?? initialBotId) !== undefined) {
          return { delivered: false, queuedInDb, idempotencyKey }
        }
        if (latestWork?.kind === 'foreground') {
          const explicitScope = noteTargetSessionId !== undefined && sessionId === noteTargetSessionId
            ? explicitSessionScope(currentDb ?? coordDb, latestWork, sessionId)
            : undefined
          if (explicitScope !== undefined) {
            if (explicitScope.kind !== 'owned-non-foreground') {
              return { delivered: false, queuedInDb, idempotencyKey }
            }
          } else if (typeof rt.chatOf === 'function' && rt.chatOf(latestWork.botId) !== sessionId) {
            return { delivered: false, queuedInDb, idempotencyKey }
          }
        } else if (typeof latestWork?.sessionId === 'string' && latestWork.sessionId !== '' && latestWork.sessionId !== sessionId) {
          return { delivered: false, queuedInDb, idempotencyKey }
        }
        if (note !== undefined) {
          if ((!queuedInDb && !archivedScopedNote) || !currentNote(latestWork, note)) {
            return { delivered: false, queuedInDb, idempotencyKey }
          }
          if (workId && currentDb && !currentDb.isClosed() && Number.isInteger(note.seq) && typeof currentDb.listInbox === 'function') {
            const storedRow = currentDb.listInbox(workId, {
              afterSeq: note.seq - 1,
              ...(archivedScopedNote ? {} : { unreadOnly: true }),
              includeNotes: true,
              limit: 1,
            })[0]
            const rowStateValid = storedRow !== undefined && (archivedScopedNote
              ? storedRow.archived === true
              : (storedRow.readAt == null && storedRow.archived !== true))
            if (!rowStateValid || storedRow.seq !== note.seq || storedRow.kind !== 'note' || !currentNote(latestWork, storedRow) || !noteBelongsToSession(latestWork, storedRow, sessionId)) {
              return { delivered: false, queuedInDb, idempotencyKey }
            }
          }
        }
        const baseMsg = typeof msgSpec === 'string'
          ? createUserMessage({
              content: [{ type: 'text', text: msgSpec }],
              source: {
                kind: SOURCE_KIND,
                form: 'relay',
                role: 'note',
                silent: true,
              },
            })
          : msgSpec
        const userMessage = {
          ...baseMsg,
          source: {
            ...(baseMsg?.source ?? { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true }),
            idempotencyKey,
            ...(workId && Number.isInteger(note?.seq) && idempotencyKey === `coord-note:${workId}:${note.seq}` ? { coordExplicitKey: true } : {}),
            ...(workId ? { coordWorkId: workId } : {}),
            ...(Number.isInteger(note?.seq) ? { coordNoteSeq: note.seq } : {}),
          },
        }
        const singleNeededKeys = collectNeededStrongKeys([{ note, key: idempotencyKey }])
        const already = collectAlreadyPresentNoteIdentities(targetAgent, [], {
          sessionId,
          includePendingPreStep: targetAgent.status === 'running',
          neededKeys: singleNeededKeys,
        })
        if (isNoteAlreadyPresent(already, workId, note, idempotencyKey, userMessage.source?.exchangeId)) {
          if (note !== undefined && queuedInDb && !archivedScopedNote
            && isNoteCommitted(already, workId, note, idempotencyKey, userMessage.source?.exchangeId)) {
            await ackCommittedNotesAfterPersist(
              sessionId,
              targetAgent,
              [{ workId, note, key: idempotencyKey, exchangeId: userMessage.source?.exchangeId }],
              { coordDb: currentDb, dispatchLease },
            )
          }
          return { delivered: true, queuedInDb, idempotencyKey }
        }
        const appendResult = targetAgent.appendNote(userMessage, { idempotencyKey: explicitNoteTransportKey(idempotencyKey) })
        const reportedAlreadyDelivered = appendResult?.alreadyDelivered === true
        if (!reportedAlreadyDelivered) {
          recordAppendedNativeNote(targetAgent, {
            key: idempotencyKey,
            workId,
            seq: note?.seq,
            exchangeId: userMessage.source?.exchangeId,
          })
        }
        const preFlushLiveEvents = reportedAlreadyDelivered && typeof targetAgent.session?.snapshotEvents === 'function'
          ? targetAgent.session.snapshotEvents()
          : undefined
        let flushConfirmed = false
        if (typeof ctx.sessions?.flush === 'function') {
          const flBudgetMs = flushTimeoutMs()
          try {
            const flushed = await boundedDispatchStage(
              () => ctx.sessions.flush(targetAgent.session),
              'session flush',
              sessionId,
              flBudgetMs,
              {
                onTimeout: ({ elapsedMs, timeoutMs }) => {
                  rt.warn?.(
                    'ds-bot: dispatchNote stage timed out stage=%s sessionId=%s idempotencyKey=%s queuedInDb=%s elapsedMs=%d budgetMs=%d',
                    'session flush',
                    sessionId,
                    idempotencyKey,
                    queuedInDb,
                    elapsedMs,
                    Math.round(timeoutMs),
                  )
                },
                onLateRejection: (lateError, { elapsedMs }) => {
                  rt.warn?.(
                    'ds-bot: dispatchNote late stage failure stage=%s sessionId=%s idempotencyKey=%s elapsedMs=%d errorCode=%s',
                    'session flush',
                    sessionId,
                    idempotencyKey,
                    elapsedMs,
                    safeDispatchErrorCode(lateError),
                  )
                },
              },
            )
            flushConfirmed = flushed !== false
          } catch {
            flushConfirmed = false
          }
        }
        if (reportedAlreadyDelivered) {
          // A preserved pre-upgrade DSH dedup entry can return `alreadyDelivered: true` for a
          // colliding transport key without writing this note. Require positive commit evidence
          // for THIS note before acknowledging SQLite, and confirm actual presence before
          // reporting `delivered: true`.
          const noteExchangeId = userMessage.source?.exchangeId
          const legacyKeyCache = new Map()
          const confirmedInLive = flushConfirmed
            && Array.isArray(preFlushLiveEvents)
            && eventsContainCommittedNote(preFlushLiveEvents, workId, note, idempotencyKey, noteExchangeId, { legacyKeyCache })
          let confirmedOnDisk = false
          if (!confirmedInLive && !disposed) {
            const persistedEvents = await readPersistedNoteEvidenceBounded(sessionId, { timeoutMs: flushTimeoutMs() })
            confirmedOnDisk = Array.isArray(persistedEvents)
              && eventsContainCommittedNote(persistedEvents, workId, note, idempotencyKey, noteExchangeId, { legacyKeyCache })
          }
          const confirmedCommitted = confirmedInLive || confirmedOnDisk
          if (confirmedCommitted && note !== undefined && queuedInDb && !archivedScopedNote) {
            const latestDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : currentDb
            ackStoredNoteIfWritable(latestDb, workId, note, dispatchLease)
          }
          let confirmedPresent = confirmedCommitted
          if (!confirmedPresent) {
            const postAlready = collectAlreadyPresentNoteIdentities(targetAgent, [], {
              sessionId,
              includePendingPreStep: targetAgent.status === 'running',
              neededKeys: singleNeededKeys,
            })
            confirmedPresent = isNoteAlreadyPresent(postAlready, workId, note, idempotencyKey, noteExchangeId)
          }
          return { delivered: confirmedPresent, queuedInDb, idempotencyKey }
        }
        return { delivered: true, queuedInDb, idempotencyKey }
      }
      return typeof rt.withSessionLease === 'function'
        ? await rt.withSessionLease(sessionId, runNative)
        : await runNative()
    }
    return { delivered: false, queuedInDb, idempotencyKey }
  }

  // Detects when DSH skipped indexing a corrupt persisted `.jsonl` file on disk and
  // reported `SESSION_QUERY_SESSION_NOT_FOUND` / `session/not-found`: in that case
  // cold-read MUST fail closed (`session/log_unreadable`) so recovery pauses as
  // `needs_verification` rather than fabricating `not_found` and blindly re-running.
  const persistedSessionProbeRoots = () => {
    const roots = new Set()
    const persistenceRoot = ctx.get?.('sessionPersistence')?.root
    if (typeof persistenceRoot === 'string' && persistenceRoot !== '') roots.add(persistenceRoot)
    if (typeof rt.dshHome === 'string' && rt.dshHome !== '') roots.add(join(rt.dshHome, 'sessions'))
    if (typeof rt.home === 'string' && rt.home !== '') {
      roots.add(join(rt.home, 'sessions'))
      roots.add(join(dirname(rt.home), 'sessions'))
    }
    return roots
  }
  const hasPersistedSessionFileOnDisk = createPersistedSessionFileProbe(persistedSessionProbeRoots)

  const handleNotFoundSessionError = async (sessionId, error) => {
    if (await hasPersistedSessionFileOnDisk(sessionId)) {
      throw Object.assign(
        new Error(`Persisted session log for ${sessionId} exists on disk but could not be read/indexed`),
        { code: 'session/log_unreadable', cause: error },
      )
    }
    return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
  }

  // Native D2 `deliveryStatus` / `queryDeliveryStatus` internally maps `SESSION_QUERY_SESSION_NOT_FOUND`
  // to `{ status: 'not_found' }`. When a persisted `.jsonl` file exists on disk for a cold session,
  // probe `observeSession` once (disposing the lease immediately) to distinguish a valid session whose
  // delivery never arrived (B1 -> `not_found`) from a corrupt-header file skipped by the scanner (B6a -> fail closed).
  const verifyNotFoundAgainstDisk = async (sessionId, result, signal) => {
    if (result?.status !== 'not_found') return result
    if (ctx.get?.('agents')?.get?.(sessionId) !== undefined) return result
    if (!await hasPersistedSessionFileOnDisk(sessionId)) return result
    const sessionQuery = ctx.get?.('sessionQuery')
    if (typeof sessionQuery?.observeSession !== 'function') return result
    let obs
    try {
      obs = await sessionQuery.observeSession(sessionId, { projectionMode: 'none', signal })
      return result
    } catch (probeError) {
      if (isNotFoundSessionError(probeError)) return handleNotFoundSessionError(sessionId, probeError)
      throw probeError
    } finally {
      obs?.[Symbol.dispose]?.()
    }
  }

  // D2: Cold-read-safe delivery status query (never hydrates cold agents; propagates real I/O & corrupt-log errors).
  async function queryDeliveryStatus(sessionId, query, { liveStatus, signal } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
    }
    if (typeof ctx.sessionController?.deliveryStatus === 'function') {
      try {
        const res = await ctx.sessionController.deliveryStatus({
          sessionId,
          ...query,
        }, signal)
        return await verifyNotFoundAgainstDisk(sessionId, res, signal)
      } catch (error) {
        if (isNotFoundSessionError(error)) return handleNotFoundSessionError(sessionId, error)
        throw error
      }
    }
    const sessionQuery = ctx.get?.('sessionQuery')
    if (typeof sessionQuery?.queryDeliveryStatus === 'function') {
      try {
        const res = await sessionQuery.queryDeliveryStatus(sessionId, query, { signal })
        return await verifyNotFoundAgainstDisk(sessionId, res, signal)
      } catch (error) {
        if (isNotFoundSessionError(error)) return handleNotFoundSessionError(sessionId, error)
        throw error
      }
    }
    const liveAgent = ctx.get?.('agents')?.get?.(sessionId)
    if (liveAgent && typeof liveAgent.getDeliveryStatus === 'function') {
      return liveAgent.getDeliveryStatus(query)
    }
    const effectiveLiveStatus = liveStatus ?? (liveAgent ? liveAgent.status : 'idle')
    if (liveAgent && typeof liveAgent.session?.snapshotEvents === 'function') {
      return inspectDeliveryStatusFromEvents(liveAgent.session.snapshotEvents(), query, {
        inheritedEventCount: liveAgent.session.inheritedEventCount ?? 0,
        liveStatus: effectiveLiveStatus,
        liveInbox: liveAgent.inbox,
      })
    }
    if (typeof sessionQuery?.observeSession === 'function') {
      let obs
      try {
        obs = await sessionQuery.observeSession(sessionId, { projectionMode: 'none', signal })
        const events = Array.isArray(obs?.events) ? obs.events : (Array.isArray(obs?.records) ? obs.records.map(r => r.event) : [])
        return inspectDeliveryStatusFromEvents(events, query, {
          inheritedEventCount: obs?.inheritedEventCount ?? 0,
          liveStatus: effectiveLiveStatus,
        })
      } catch (error) {
        if (isNotFoundSessionError(error)) return handleNotFoundSessionError(sessionId, error)
        throw error
      } finally {
        obs?.[Symbol.dispose]?.()
      }
    }
    if (typeof ctx.sessionController?.page === 'function') {
      const pages = []
      let beforeSeq
      let truncated = false
      const effectiveSignal = signal ?? new AbortController().signal
      try {
        for (let i = 0; i < 20; i += 1) {
          const page = await ctx.sessionController.page({
            address: { kind: 'session', sessionId },
            ...(beforeSeq !== undefined ? { beforeSeq } : {}),
            maxMessages: 200,
          }, effectiveSignal)
          const events = (page.records ?? []).map(r => r.event).filter(Boolean)
          if (events.length > 0) pages.push(events)
          if (!page.hasMore || events.length === 0) break
          if (i === 19 || events[0].seq === undefined || events[0].seq === beforeSeq) {
            truncated = true
            break
          }
          beforeSeq = events[0].seq
        }
      } catch (error) {
        if (isNotFoundSessionError(error)) return handleNotFoundSessionError(sessionId, error)
        throw error
      }
      const inspected = inspectDeliveryStatusFromEvents(pages.reverse().flat(), query, {
        liveStatus: effectiveLiveStatus,
        ...(liveAgent?.inbox !== undefined ? { liveInbox: liveAgent.inbox } : {}),
      })
      return truncated ? { ...inspected, truncated: true } : inspected
    }
    return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
  }

  // A card receipt re-delivered through the coordination queue (a secret card
  // answer waking a suspended work) carries the call it answers. It must reach
  // the Bot as a message of its own: folding it into a mixed batch would both
  // drop its call identity behind the batch's metadata and bury unrelated
  // content inside the tool result the suspended call receives.
  // Only card-receipt roles count (the same roles whose receipts the local-agent
  // bridge folds into a suspended card call): a delegated request also names
  // its coordination call in `payload.callId`, and that is not a card call.
  const CARD_RECEIPT_ROLES = new Set(['secret', 'connector', 'mail', 'answer'])
  const isCardReceiptInboxMessage = msg => CARD_RECEIPT_ROLES.has(msg?.payload?.role)
    && ((typeof msg.payload.callId === 'string' && msg.payload.callId !== '')
      || (typeof msg.payload.rootCallId === 'string' && msg.payload.rootCallId !== ''))

  // Split the unread set into delivery parts in input order: card receipts
  // ride as singletons, everything else batches as before.
  function partitionInboxParts(unreadMessages) {
    const parts = []
    let batch = []
    const flushBatch = () => {
      if (batch.length > 0) parts.push({ messages: batch.splice(0), receipt: false })
    }
    for (const msg of unreadMessages) {
      if (isCardReceiptInboxMessage(msg)) {
        flushBatch()
        parts.push({ messages: [msg], receipt: true })
      } else {
        batch.push(msg)
      }
    }
    flushBatch()
    // A resumed work can re-dispatch with its input already committed (the
    // transient-retry path rewinds no unread rows): the turn still needs its
    // '(continue work)' nudge, exactly as the unpartitioned batch sent one.
    if (parts.length === 0) parts.push({ messages: [], receipt: false })
    return parts
  }

  function formatInboxBatch(work, unreadMessages) {
    const parts = []
    for (const msg of unreadMessages) {
      const payloadText = typeof msg.payload?.text === 'string' && msg.payload.text !== '' ? msg.payload.text : undefined
      const fallbackText = payloadText ?? msg.bodyPreview ?? msg.bodyRef ?? ''
      if (typeof msg.payload?.renderedText === 'string' && msg.payload.renderedText !== '') {
        parts.push(msg.payload.renderedText)
      } else if (msg.kind === 'revise') {
        parts.push(`[Revision #${msg.targetRevision ?? work.revision}]\n${fallbackText}`)
      } else if (msg.kind === 'ask') {
        parts.push(`[Question from ${msg.senderAddress ?? 'teammate'} · wait ${msg.waitId ?? ''}]\n${fallbackText}`)
      } else if (msg.kind === 'answer') {
        parts.push(`[Answer · wait ${msg.waitId ?? ''}]\n${fallbackText}`)
      } else if (msg.kind === 'result') {
        parts.push(`[Result for call ${msg.callId ?? ''}]\n${fallbackText}`)
      } else {
        parts.push(fallbackText)
      }
    }
    return parts.filter(Boolean).join('\n\n')
  }

  // Single coordination scheduler pump with merged filter state, anti-livelock deferral,
  // bounded self-driving retries (#2694), and a level-triggered runtime reconciler (#2808)
  // so starved waits, missing ready tokens, or stale claims can never stall indefinitely.
  const SCHEDULER_RETRY_INITIAL_MS = 2_000
  const SCHEDULER_RETRY_MAX_MS = 10_000
  const SCHEDULER_RECONCILE_INTERVAL_MS = 10_000
  let disposed = false
  let pumping = null
  let pendingPumpAll = false
  const pendingBotIds = new Set()
  const pendingWorkIds = new Set()
  /** @type {Set<string>} workIds currently awaiting async `attachLong` before SQLite settlement */
  const pendingAttachWorks = new Set()
  /** @type {Map<string, number>} workId -> refcount of in-flight dispatches (scheduler, direct continuation, adopt) */
  const dispatchingWorkCounts = new Map()
  const beginWorkDispatch = (workId) => {
    if (typeof workId !== 'string' || workId === '') return
    dispatchingWorkCounts.set(workId, (dispatchingWorkCounts.get(workId) ?? 0) + 1)
  }
  const endWorkDispatch = (workId) => {
    if (typeof workId !== 'string' || workId === '') return
    const next = (dispatchingWorkCounts.get(workId) ?? 0) - 1
    if (next <= 0) dispatchingWorkCounts.delete(workId)
    else dispatchingWorkCounts.set(workId, next)
  }
  const isWorkDispatching = workId => (dispatchingWorkCounts.get(workId) ?? 0) > 0
  /** @type {Map<string, Promise<void>>} workId -> in-flight async D2 pre-commit ownership check */
  const pendingTurnVerifications = new Map()
  /** @type {Map<string, { promise: Promise<object>, requestKick: () => void }>} workId -> in-flight async D2 stranded-running check */
  const pendingStrandedVerifications = new Map()
  /** @type {ReturnType<typeof setTimeout> | null} */
  let retryTimer = null
  let retryDelayMs = 0
  /** @type {ReturnType<typeof setTimeout> | null} */
  let pendingContinuationRetryTimer = null
  let pendingContinuationRetryDelayMs = 0
  /** @type {ReturnType<typeof setInterval> | null} */
  let reconcileTimer = null
  const idleWatchers = new Set()
  const queryDeliveryStatusCancellable = (sessionId, query, timeoutMs) => {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return queryDeliveryStatus(sessionId, query)
    const controller = new AbortController()
    let timer
    return Promise.race([
      queryDeliveryStatus(sessionId, query, { signal: controller.signal }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = dispatchStageTimeout('delivery status check', sessionId, timeoutMs)
          controller.abort(error)
          reject(error)
        }, timeoutMs)
      }),
    ]).finally(() => clearTimeout(timer))
  }
  // Cold activation and capability mounting are separate budgets: activation may
  // consume its whole timeout without starving the independently bounded mount.
  const capabilityCheckTimeoutMs = () => {
    const configuredMount = Number(rt.capabilityEnsureTimeoutMs)
    const mountBudgetMs = Number.isFinite(configuredMount) ? Math.max(1, configuredMount) : 15_000
    return activationTimeoutMs() + mountBudgetMs
  }
  const isActivationClassDispatchError = error => error?.code === 'coordination/dispatch-timeout' || error?.code === 'session/activation-timeout'
  const isCurrentCoordHandle = (db) => {
    if (!db) return false
    if (typeof rt.existingCoordDb === 'function') {
      try {
        return rt.existingCoordDb() === db
      } catch (error) {
        if (isWriteLeaseLossError(error)) return false
        throw error
      }
    }
    try {
      return rt.coordDb === undefined || rt.coordDb === db
    } catch (error) {
      if (isWriteLeaseLossError(error)) return false
      throw error
    }
  }
  const isStopped = (db) => {
    if (db) hookCoordDbTimerCleanup(db)
    if (disposed || !db || db.readonly || db.isClosed?.() || rt.readOnly?.() !== undefined) return true
    if (typeof db.assertWritable === 'function') {
      try {
        db.assertWritable()
      } catch (error) {
        if (isWriteLeaseLossError(error)) return true
        throw error
      }
    }
    return false
  }
  const hasDispatchLease = (db, dispatchLease) => {
    if (isStopped(db)) return false
    if (dispatchLease !== undefined && typeof rt.assertTeamWriteLease === 'function') {
      try {
        rt.assertTeamWriteLease(dispatchLease)
      } catch (error) {
        if (isWriteLeaseLossError(error)) return false
        throw error
      }
    }
    return isCurrentCoordHandle(db)
  }

  /** @type {Map<string, {retryId:string, timer:NodeJS.Timeout}>} workId -> bounded transient retry timer */
  const transientRetryTimers = new Map()

  const clearTransientRetryTimer = (workId) => {
    const pending = transientRetryTimers.get(workId)
    if (pending === undefined) return
    clearTimeout(pending.timer)
    transientRetryTimers.delete(workId)
  }

  const timerCleanupHooked = new WeakSet()
  const coordDbUnsubscribers = []
  const hookCoordDbTimerCleanup = (coordDb) => {
    if (!coordDb || typeof coordDb !== 'object' || timerCleanupHooked.has(coordDb)) return
    timerCleanupHooked.add(coordDb)
    if (typeof coordDb.onWorkSettled === 'function') {
      const off = coordDb.onWorkSettled((payload) => {
        if (disposed) return
        const workId = payload?.work?.workId
        if (typeof workId === 'string' && workId !== '') clearTransientRetryTimer(workId)
        emitWorkSettled(payload)
      })
      if (typeof off === 'function') coordDbUnsubscribers.push(off)
    }
    if (typeof coordDb.settleWork === 'function') {
      const original = coordDb.settleWork
      coordDb.settleWork = function wrappedSettleWork(...args) {
        const result = original.apply(this, args)
        const workId = args[0]?.workId
        if (typeof workId === 'string' && (result?.settled === true || result?.alreadyTerminal === true || result?.conflict === true)) {
          clearTransientRetryTimer(workId)
        }
        return result
      }
    }
    if (typeof coordDb.stopWork === 'function') {
      const original = coordDb.stopWork
      coordDb.stopWork = function wrappedStopWork(...args) {
        const result = original.apply(this, args)
        const workId = args[0]
        if (typeof workId === 'string' && result?.settled === true) clearTransientRetryTimer(workId)
        for (const childWorkId of result?.stoppedChildren ?? []) clearTransientRetryTimer(childWorkId)
        return result
      }
    }
    if (typeof coordDb.resumeWork === 'function') {
      const original = coordDb.resumeWork
      coordDb.resumeWork = function wrappedResumeWork(...args) {
        const result = original.apply(this, args)
        for (const resumedWorkId of result?.resumedWorkIds ?? []) clearTransientRetryTimer(resumedWorkId)
        return result
      }
    }
    if (typeof coordDb.close === 'function') {
      const original = coordDb.close
      coordDb.close = function wrappedClose(...args) {
        if (!disposed) transientRetryRestoreNeeded = true
        for (const workId of [...transientRetryTimers.keys()]) clearTransientRetryTimer(workId)
        return original.apply(this, args)
      }
    }
  }

  const transientRetryDelayMs = (attempt, failure) => {
    const providerDelay = providerRetryAfterMsOf(failure)
    if (providerDelay !== undefined) {
      return {
        delayMs: Math.min(providerDelay, TRANSIENT_RETRY_MAX_DELAY_MS),
        providerDelayMs: providerDelay,
        exceedsCap: providerDelay > TRANSIENT_RETRY_MAX_DELAY_MS,
      }
    }
    const configured = typeof rt.coordinationTransientRetryBackoffMs === 'function'
      ? rt.coordinationTransientRetryBackoffMs(attempt, failure)
      : rt.coordinationTransientRetryBackoffMs
    if (Number.isFinite(configured) && configured >= 0) {
      return { delayMs: Math.min(configured, TRANSIENT_RETRY_MAX_DELAY_MS), exceedsCap: false }
    }
    const localDelay = TRANSIENT_RETRY_INITIAL_DELAY_MS * (2 ** Math.max(0, attempt - 1))
    return { delayMs: Math.min(localDelay, TRANSIENT_RETRY_MAX_DELAY_MS), exceedsCap: false }
  }

  const transientRetryCountOf = work => Math.max(0, Math.trunc(
    work?.apiMeta?.transientRetryCount ?? work?.pauseDetail?.transientRetryCount ?? 0,
  ))

  const resetTransientRetryCount = (coordDb, workId) => {
    try {
      const work = coordDb.getWork(workId)
      if (transientRetryCountOf(work) > 0) {
        coordDb.updateApiMeta?.(workId, current => ({ ...current, transientRetryCount: 0 }))
      }
    } catch {}
  }

  const armTransientRetryTimer = (workId, retryId, delayMs) => {
    clearTransientRetryTimer(workId)
    const boundedDelay = Math.min(Math.max(0, Number.isFinite(delayMs) ? delayMs : 0), TRANSIENT_RETRY_MAX_DELAY_MS)
    const timer = setTimeout(() => {
      transientRetryTimers.delete(workId)
      if (disposed) return
      let coordDb
      try {
        coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      } catch (error) {
        if (isWriteLeaseLossError(error)) {
          transientRetryRestoreNeeded = true
          return
        }
        throw error
      }
      if (isStopped(coordDb)) {
        transientRetryRestoreNeeded = true
        return
      }
      try {
        const latest = coordDb.getWork(workId)
        if (latest?.status !== 'paused'
          || latest.pauseReason !== 'transient_failure_retry'
          || latest.pauseDetail?.retryId !== retryId) return
        const resumed = coordDb.resumeWork(workId, { resumeChain: false, resetProgress: false, reason: 'transient_failure_retry' })
        if (resumed.queuedWorkIds?.includes(workId)) {
          queueMicrotask(() => void kickScheduler({ workId }))
        }
      } catch (error) {
        if (isStopped(coordDb) || isWriteLeaseLossError(error)) {
          transientRetryRestoreNeeded = true
        } else {
          rt.warn?.('ds-bot: transient retry for work %s failed: %s', workId, error?.message ?? error)
        }
      }
    }, boundedDelay)
    timer.unref?.()
    transientRetryTimers.set(workId, { retryId, timer })
  }

  const claimAuthFor = (active) => active?.requeuedClaimSnapshot !== undefined
    ? { requeuedClaim: active.requeuedClaimSnapshot }
    : (typeof active?.claimToken === 'string' && active.claimToken !== ''
        ? { claimToken: active.claimToken }
        : undefined)

  const pauseForTransientRetry = (coordDb, work, active, failure, hadUserMessage, retryCount) => {
    const auth = claimAuthFor(active)
    if (!auth) return false
    const retryId = randomUUID()
    const delay = transientRetryDelayMs(retryCount, failure)
    const pauseDetail = {
      retryId,
      transientRetryCount: retryCount,
      maxAttempts: TRANSIENT_RETRY_MAX_ATTEMPTS,
      retryAt: Date.now() + delay.delayMs,
      inputCommitted: hadUserMessage === true,
      failure,
      ...(delay.providerDelayMs !== undefined ? { providerRetryAfterMs: delay.providerDelayMs } : {}),
    }
    const exceedsCap = delay.exceedsCap === true
    let yielded
    const ackThroughSeq = deliveryAckThroughSeq(active)
    coordDb.transaction(() => {
      if (hadUserMessage === true) ackExactDeliveryIfNeeded(coordDb, active)
      yielded = coordDb.yieldWork({
        workId: work.workId,
        ...auth,
        nextStatus: exceedsCap ? 'needs_verification' : 'paused',
        expectedRevision: active.claimedRevision,
        expectedInboxSeq: active.claimedInboxSeq,
        ...(active.forceSettle ? { respectConflictOnHold: true } : {}),
        ...(hadUserMessage === true && ackThroughSeq !== undefined ? { ackThroughSeq } : {}),
        pauseReason: exceedsCap ? 'transient_failure_retry_after_exceeds_cap' : 'transient_failure_retry',
        pauseDetail: exceedsCap
          ? { ...pauseDetail, message: `Provider asked to wait ${Math.ceil(delay.providerDelayMs)}ms, above the automatic retry wait cap` }
          : pauseDetail,
      })
      if (yielded.yielded === true) {
        coordDb.updateApiMeta?.(work.workId, current => ({ ...current, transientRetryCount: retryCount }))
      }
    })
    if (yielded.yielded !== true) return yielded.requeued === true
    if (!exceedsCap) armTransientRetryTimer(work.workId, retryId, delay.delayMs)
    return true
  }

  const listAllPausedWorks = (coordDb) => coordDb.listWorks({ statuses: ['paused'], limit: null })

  let transientRetryRestoreNeeded = true
  const restoreTransientRetries = () => {
    if (disposed || !transientRetryRestoreNeeded || rt.readOnly?.() !== undefined) return
    let coordDb
    try {
      coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    } catch (error) {
      if (isWriteLeaseLossError(error)) return
      throw error
    }
    if (isStopped(coordDb)) return
    transientRetryRestoreNeeded = false
    let paused
    try {
      paused = listAllPausedWorks(coordDb)
    } catch {
      transientRetryRestoreNeeded = true
      return
    }
    for (const work of paused) {
      if (work.pauseReason !== 'transient_failure_retry') continue
      const retryId = work.pauseDetail?.retryId
      if (typeof retryId !== 'string' || retryId === '') continue
      const retryAt = Number(work.pauseDetail?.retryAt)
      const delayMs = Number.isFinite(retryAt) ? retryAt - Date.now() : 0
      armTransientRetryTimer(work.workId, retryId, Math.min(Math.max(0, delayMs), TRANSIENT_RETRY_MAX_DELAY_MS))
    }
  }
  queueMicrotask(restoreTransientRetries)
  const offAdopted = rt.onAdopted?.(() => {
    if (disposed) return
    transientRetryRestoreNeeded = true
    queueMicrotask(restoreTransientRetries)
  })

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  const clearReconcileTimer = () => {
    if (reconcileTimer !== null) {
      clearTimeout(reconcileTimer)
      reconcileTimer = null
    }
  }

  const isSessionTurnLive = (sessionId) => {
    const liveAgent = ctx.get?.('agents')?.get?.(sessionId)
    if (liveAgent?.status === 'running') return true
    if (rt.live?.get?.(sessionId)?.turn !== undefined) return true
    return false
  }

  const pruneStaleActiveClaim = (sessionId, { turnEnded = false } = {}) => {
    const claim = activeClaims.get(sessionId)
    if (claim === undefined) return undefined
    const coordDb = rt.coordDb
    if (coordDb && !coordDb.isClosed?.()) {
      const w = coordDb.getWork(claim.workId)
      const terminal = !w || w.status === 'done' || w.status === 'failed' || w.status === 'stopped'
      const released = w !== undefined && (
        w.status !== 'running'
        || (claim.claimToken !== undefined && w.claimToken !== claim.claimToken)
      )
      // `pauseWork` / stagnation updates SQLite without cancelling an in-flight DSH turn;
      // never evict a non-terminal claim while the session's live turn is still running (#2694).
      // During `turn/end`, the turn has just completed even if the DSH agent has not yet
      // flipped `status` from `'running'` to `'idle'`, so `turnEnded: true` prunes released claims.
      const stale = terminal || (released && (turnEnded || !isSessionTurnLive(sessionId)))
      if (stale) {
        if (stoppingWorkIds.has(claim.workId)) return claim
        activeClaims.delete(sessionId)
        if (activeWorkClaims.get(claim.workId) === sessionId) activeWorkClaims.delete(claim.workId)
        return undefined
      }
    }
    return claim
  }

  const isSessionSamePartStalled = (s) => {
    if (typeof s !== 'string' || s === '') return false
    if (typeof rt.isSamePartStalledSwitch === 'function') {
      return rt.isSamePartStalledSwitch(s) === true
    }
    const sw = rt.state?.switching?.[s]
    if (!sw || sw.archiveOnly === true || sw.orphanOnly === true || sw.stalled !== true) return false
    if (sw.roomId !== undefined && sw.botId !== undefined) {
      return rt.roomOf?.(sw.roomId)?.sessions?.[sw.botId] === s
    }
    if (sw.botId !== undefined) {
      return rt.chatOf?.(sw.botId) === s || rt.taskOwners?.has?.(s) === true
    }
    return true
  }

  const isSessionDispatchBlockedBySwitch = (s) => (
    isSessionSamePartStalled(s) || rt.isSwitchingPart?.(s) === true
  )

  const collectBusySessions = () => {
    const busy = new Set()
    for (const sid of [...activeClaims.keys()]) {
      if (pruneStaleActiveClaim(sid) !== undefined) busy.add(sid)
    }
    for (const sid of Object.keys(rt.state?.switching ?? {})) {
      if (isSessionDispatchBlockedBySwitch(sid)) busy.add(sid)
    }
    return busy
  }

  // Startup reconciliation and the part retry can run in either order. Reattach
  // the parked original before forwarding, including when the successor refuses again.
  function restoreHeldPartClaim(sessionId, source) {
    if (source?.kind !== SOURCE_KIND || !source.coordWorkId || !source.idempotencyKey
      || activeWorkClaims.has(source.coordWorkId)) return
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (isStopped(coordDb)) return
    const work = coordDb.getWork(source.coordWorkId)
    if (work?.status !== 'running' || work.activeDeliveryKey !== source.idempotencyKey
      || work.claimToken !== source.coordClaimToken || work.activeDeliveryKey !== source.coordDeliveryKey
      || pruneStaleActiveClaim(sessionId) !== undefined) return
    activeClaims.set(sessionId, claimFromWork(work))
    activeWorkClaims.set(work.workId, sessionId)
  }

  // Reserve the successor for the exact delivery being handed on. A refused
  // enqueue puts ownership back; after admission even a failed flush can leave
  // a live turn on the successor, so the claim must stay with that turn.
  function movePartDeliveryClaim(message, target, heldSessionId) {
    const source = message.source
    const direct = source?.kind === REPLY_KIND && source.coordDirectContinuation === true
    if ((!direct && source?.kind !== SOURCE_KIND) || !source.coordWorkId || !source.idempotencyKey) return
    if (heldSessionId !== undefined) restoreHeldPartClaim(heldSessionId, source)
    const from = activeWorkClaims.get(source.coordWorkId)
    if (from === undefined || from === target) return
    const claim = activeClaims.get(from)
    if (claim?.workId !== source.coordWorkId || claim.deliveryKey !== source.idempotencyKey) return
    if (!matchesActiveRetryDelivery(source, claim) || (direct && claim.continuationToken !== source.coordContinuationToken)) return
    if (pruneStaleActiveClaim(target) !== undefined) {
      throw new Error(`Cannot hand on delivery to part ${target} while it is handling another delivery`)
    }
    const move = (oldId, newId) => {
      activeClaims.delete(oldId)
      activeClaims.set(newId, claim)
      activeWorkClaims.set(claim.workId, newId)
    }
    const previousTransfer = claim.transferredMessageId
    if (direct) claim.transferredMessageId = message.id
    move(from, target)
    return () => {
      if (activeClaims.get(target) !== claim) return
      if (direct) claim.transferredMessageId = previousTransfer
      move(target, from)
    }
  }

  const liveInboxHasPendingMessages = (sessionId) => {
    const inbox = ctx.get?.('agents')?.get?.(sessionId)?.inbox
    return (inbox?.nextStep?.length ?? 0) > 0 || (inbox?.nextTurn?.length ?? 0) > 0
  }

  // A card reply bypasses the coordination inbox by design (it must remain a user/card
  // reply in chat). Once that reply commits to a real turn, bind the turn to the work it
  // resumes so terminal lifecycle settlement uses the same claim contract as inbox dispatch.
  const adoptDirectContinuation = (sessionId, source) => {
    if (source?.coordDirectContinuation !== true || typeof source.coordWorkId !== 'string' || source.coordWorkId === '') return undefined
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (isStopped(coordDb)) return undefined
    const workId = source.coordWorkId
    const work = coordDb.getWork(workId)
    if (rt.startupDispatchHoldReason?.(work) !== undefined) return undefined
    const deliveryKey = typeof source.idempotencyKey === 'string' && source.idempotencyKey !== ''
      ? source.idempotencyKey
      : `coord-direct:${workId}:${typeof source.callId === 'string' && source.callId !== '' ? source.callId : randomUUID()}`
    const continuationToken = typeof source.coordContinuationToken === 'string' && source.coordContinuationToken !== ''
      ? source.coordContinuationToken
      : undefined
    const existingForWork = activeWorkClaims.get(workId)
    if (existingForWork !== undefined) {
      const existing = pruneStaleActiveClaim(existingForWork)
      if (existing !== undefined && existing.workId === workId) {
        return existingForWork === sessionId
          && existing.deliveryKey === deliveryKey
          && existing.continuationToken === continuationToken
          ? { ...existing, alreadyClaimed: true, reusedInMemory: true, claimRecord: existing }
          : undefined
      }
      if (activeWorkClaims.get(workId) === existingForWork) activeWorkClaims.delete(workId)
    }
    if (pruneStaleActiveClaim(sessionId) !== undefined) return undefined
    let claim
    try {
      claim = coordDb.claimDirectContinuation?.({
        workId,
        owner: 'user-card-reply',
        sessionId,
        idempotencyKey: deliveryKey,
        continuationToken,
        ignoreWaitTargetIds: [typeof source.coordWaitTarget === 'string' ? source.coordWaitTarget : undefined].filter(Boolean),
      })
    } catch (error) {
      if (!disposed && !isWriteLeaseLossError(error)) {
        rt.warn?.('ds-bot: claiming direct continuation for work %s failed: %s', workId, error?.message ?? error)
      }
      return undefined
    }
    if (claim?.claimed !== true) return undefined
    const claimRecord = {
      workId,
      claimToken: claim.claimToken,
      claimedRevision: claim.claimedRevision,
      claimedInboxSeq: claim.claimedInboxSeq,
      deliveryKey: claim.deliveryKey,
      continuationToken,
      throughSeq: claim.throughSeq,
      exactSeq: null,
      consumesInbox: false,
      logicalAddress: claim.work?.logicalAddress,
    }
    activeClaims.set(sessionId, claimRecord)
    activeWorkClaims.set(workId, sessionId)
    return {
      ...claimRecord,
      alreadyClaimed: claim.alreadyClaimed === true,
      reusedInMemory: false,
      claimRecord,
    }
  }

  const clearPendingContinuationRetryTimer = () => {
    if (pendingContinuationRetryTimer !== null) {
      clearTimeout(pendingContinuationRetryTimer)
      pendingContinuationRetryTimer = null
    }
  }

  // Activation timeouts fire before the card reply is committed. They leave no ready
  // row behind, so the scan needs its own bounded backoff instead of waiting for an
  // external turn/scheduler event; the periodic reconciler is the durable fallback.
  const schedulePendingContinuationRetry = () => {
    if (disposed || rt.readOnly?.() !== undefined || pendingContinuationRetryTimer !== null) return
    const initialMs = Math.max(10, Number(rt.schedulerRetryInitialMs) || SCHEDULER_RETRY_INITIAL_MS)
    const maxMs = Math.max(initialMs, Number(rt.schedulerRetryMaxMs) || SCHEDULER_RETRY_MAX_MS)
    const delay = Math.min(Math.max(pendingContinuationRetryDelayMs, initialMs), maxMs)
    pendingContinuationRetryDelayMs = Math.min(delay * 2, maxMs)
    pendingContinuationRetryTimer = setTimeout(() => {
      pendingContinuationRetryTimer = null
      if (disposed) return
      void scanPendingDirectContinuations()
    }, delay)
    pendingContinuationRetryTimer.unref?.()
  }

  const PENDING_DIRECT_CONTINUATIONS = 'pendingDirectContinuations'
  const pendingContinuationsOf = work => (
    Array.isArray(work?.meta?.[PENDING_DIRECT_CONTINUATIONS])
      ? work.meta[PENDING_DIRECT_CONTINUATIONS].filter(item => item && typeof item === 'object')
      : []
  )
  const updatePendingContinuations = (coordDb, workId, update) => {
    if (typeof coordDb.updateWorkMeta !== 'function') return undefined
    return coordDb.updateWorkMeta(workId, (meta) => {
      const nextMeta = { ...(meta ?? {}) }
      const current = Array.isArray(nextMeta[PENDING_DIRECT_CONTINUATIONS]) ? nextMeta[PENDING_DIRECT_CONTINUATIONS] : []
      const next = update(current.slice())
      if (next.length > 0) nextMeta[PENDING_DIRECT_CONTINUATIONS] = next
      else delete nextMeta[PENDING_DIRECT_CONTINUATIONS]
      return nextMeta
    })
  }
  const putPendingContinuation = (coordDb, item) => {
    const durable = {
      ...item,
      continuationToken: typeof item.continuationToken === 'string' && item.continuationToken !== '' ? item.continuationToken : randomUUID(),
      state: item.state === 'enqueued' ? 'enqueued' : 'pending',
    }
    updatePendingContinuations(coordDb, item.workId, (items) => {
      const rest = items.filter(existing => existing.idempotencyKey !== item.idempotencyKey)
      return [...rest, durable]
    })
    return durable
  }
  const dropPendingContinuation = (coordDb, workId, idempotencyKey, continuationToken) => {
    updatePendingContinuations(coordDb, workId, items => items.filter(item => item.idempotencyKey !== idempotencyKey
      || (continuationToken !== undefined && item.continuationToken !== continuationToken)))
  }
  const markPendingContinuationEnqueued = (coordDb, workId, idempotencyKey, continuationToken, claim) => {
    updatePendingContinuations(coordDb, workId, items => items.map(item => (
      item.idempotencyKey === idempotencyKey && item.continuationToken === continuationToken
        ? { ...item, state: 'enqueued', claimToken: claim?.claimToken, enqueuedAt: Date.now() }
        : item
    )))
  }
  const rebindPendingContinuation = (coordDb, workId, idempotencyKey, continuationToken, nextSessionId) => {
    let rebound
    updatePendingContinuations(coordDb, workId, items => items.map((item) => {
      if (item.idempotencyKey === idempotencyKey && item.continuationToken === continuationToken) {
        rebound = { ...item, sessionId: nextSessionId }
        return rebound
      }
      return item
    }))
    return rebound
  }
  const resolveLiveContinuationSession = (work, item) => {
    const isRetired = sid => typeof sid === 'string' && sid !== '' && rt.pastOwners?.has?.(sid) === true
    const liveCandidate = sid => (typeof sid === 'string' && sid !== '' && !isRetired(sid) ? sid : undefined)
    const logicalSid = work?.logicalAddress ? rt.resolveLogicalSession?.(work.logicalAddress) : undefined
    const liveLogicalSid = liveCandidate(logicalSid)
    if (liveLogicalSid !== undefined) return liveLogicalSid
    if (typeof work?.roomId === 'string' && work.roomId !== '' && typeof work?.botId === 'string' && work.botId !== '' && typeof rt.roomOf === 'function') {
      const room = rt.roomOf(work.roomId)
      if (room === undefined) return undefined
      if (!Array.isArray(room.members) || !room.members.includes(work.botId)) return undefined
      return liveCandidate(room.sessions?.[work.botId])
    }
    if (typeof work?.logicalAddress === 'string' && work.logicalAddress.startsWith('room:') && typeof rt.resolveLogicalSession === 'function') {
      return undefined
    }
    if (typeof work?.sessionId === 'string' && work.sessionId !== '' && work.sessionId !== item?.sessionId) {
      return liveCandidate(work.sessionId)
    }
    if (isRetired(item?.sessionId)) return undefined
    return liveCandidate(work?.sessionId) ?? liveCandidate(item?.sessionId)
  }

  const liveSessionForFlush = (sessionId) => {
    const sessionsSvc = serviceOf(ctx, 'sessions')
    const direct = typeof sessionsSvc?.get === 'function' ? sessionsSvc.get(sessionId) : undefined
    if (direct !== undefined) return direct
    const agentsSvc = serviceOf(ctx, 'agents')
    return typeof agentsSvc?.get === 'function' ? agentsSvc.get(sessionId)?.session : undefined
  }

  // `user/message` is only the in-memory commit point. Keep the SQLite recovery row until
  // the session durability checkpoint that includes it has completed; a flush failure must
  // leave the row intact for replay instead of turning the event into an unrecoverable loss.
  const retirePendingContinuationAfterFlush = (coordDb, sessionId, source) => {
    const workId = source?.coordWorkId
    const idempotencyKey = source?.idempotencyKey
    const continuationToken = source?.coordContinuationToken
    if (typeof workId !== 'string' || workId === ''
      || typeof idempotencyKey !== 'string' || idempotencyKey === ''
      || typeof continuationToken !== 'string' || continuationToken === '') return
    const dispatchLease = rt.teamWriteLease?.()
    if (!hasDispatchLease(coordDb, dispatchLease)) return
    const flushKey = preStepContinuationKey(sessionId, source)
    if (pendingContinuationFlushes.has(flushKey)) return
    const run = (async () => {
      // Never start the checkpoint synchronously inside `session/event` dispatch: another
      // listener registered after this one may still be the persistence writer enqueueing
      // this very event. Yielding first makes the flush observe the complete live batch.
      await Promise.resolve()
      try {
        if (!hasDispatchLease(coordDb, dispatchLease)) return
        const session = liveSessionForFlush(sessionId)
        if (session === undefined) return
        const flushed = await ctx.sessions?.flush?.(session)
        if (flushed === false) return
        if (hasDispatchLease(coordDb, dispatchLease)) {
          dropPendingContinuation(coordDb, workId, idempotencyKey, continuationToken)
          preStepAcceptedContinuations.delete(flushKey)
        }
      } catch (error) {
        if (!disposed && !isWriteLeaseLossError(error)) {
          rt.warn?.('ds-bot: durable flush for direct continuation %s on %s failed: %s', idempotencyKey, sessionId, error?.message ?? error)
        }
      } finally {
        if (pendingContinuationFlushes.get(flushKey) === run) pendingContinuationFlushes.delete(flushKey)
      }
    })()
    pendingContinuationFlushes.set(flushKey, run)
  }
  const continuationTerminal = work => work === undefined || work.status === 'done' || work.status === 'failed' || work.status === 'stopped'
  const releaseUncommittedClaim = (coordDb, active, { sessionId, dispatchLease } = {}) => {
    if (!active) return
    const record = active.claimRecord ?? active
    const leaseHeld = hasDispatchLease(coordDb, dispatchLease)
    const dropMatchingInMemoryClaim = () => {
      if (typeof sessionId === 'string' && sessionId !== '') {
        if (releaseClaimRecord(sessionId, record)) return
      }
      for (const [sid, claim] of activeClaims.entries()) {
        if (claim === record || (claim.workId === active.workId && claim.claimToken === active.claimToken)) {
          releaseClaimRecord(sid, claim)
        }
      }
    }

    if (active.alreadyClaimed === true) {
      if (!leaseHeld) {
        if (typeof sessionId === 'string' && sessionId !== '') {
          releaseClaimRecord(sessionId, record)
        } else {
          dropMatchingInMemoryClaim()
        }
      } else if (active.reusedInMemory !== true) {
        const sid = typeof sessionId === 'string' && sessionId !== '' ? sessionId : activeWorkClaims.get(active.workId)
        if (typeof sid === 'string' && sid !== '' && !hasOpenTurnDeliveryEvidence(sid, active.deliveryKey)) {
          releaseClaimRecord(sid, record)
        }
      }
      return
    }

    if (leaseHeld) {
      try {
        const work = coordDb.getWork(active.workId)
        if (work?.status === 'running' && work.claimToken === active.claimToken && work.activeDeliveryKey === active.deliveryKey) {
          coordDb.yieldWork({
            workId: active.workId,
            claimToken: active.claimToken,
            expectedRevision: active.claimedRevision,
            expectedInboxSeq: active.claimedInboxSeq,
          })
        }
        const after = coordDb.getWork(active.workId)
        if (after && after.claimToken !== active.claimToken && typeof coordDb.updateWorkMeta === 'function') {
          const binding = after.meta?.activeDirectContinuation
          const matchesBinding = binding && typeof binding === 'object'
            && binding.claimToken === active.claimToken
            && binding.idempotencyKey === active.deliveryKey
            && binding.continuationToken === active.continuationToken
          if (matchesBinding) {
            coordDb.updateWorkMeta(active.workId, (meta) => {
              const nextMeta = { ...meta }
              const curBinding = nextMeta.activeDirectContinuation
              if (curBinding && typeof curBinding === 'object'
                && curBinding.claimToken === active.claimToken
                && curBinding.idempotencyKey === active.deliveryKey
                && curBinding.continuationToken === active.continuationToken) {
                delete nextMeta.activeDirectContinuation
                const curDelivery = nextMeta.activeDelivery
                if (after.activeDeliveryKey !== active.deliveryKey
                  && curDelivery && typeof curDelivery === 'object'
                  && curDelivery.idempotencyKey === active.deliveryKey
                  && curDelivery.consumesInbox === false) {
                  delete nextMeta.activeDelivery
                }
              }
              return nextMeta
            })
          }
        }
      } catch (error) {
        if (!disposed && !isWriteLeaseLossError(error)) {
          rt.warn?.('ds-bot: releasing uncommitted direct continuation claim for work %s failed: %s', active.workId, error?.message ?? error)
        }
      }
    }
    dropMatchingInMemoryClaim()
  }

  const continuationPumps = new Map()
  const pendingContinuationRebinds = new Map()
  const beginContinuationRebind = (id) => {
    pendingContinuationRebinds.set(id, (pendingContinuationRebinds.get(id) ?? 0) + 1)
  }
  const endContinuationRebind = (id) => {
    const next = (pendingContinuationRebinds.get(id) ?? 0) - 1
    if (next <= 0) pendingContinuationRebinds.delete(id)
    else pendingContinuationRebinds.set(id, next)
  }
  async function pumpDirectContinuation(workId, wantedKey) {
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    const dispatchLease = rt.teamWriteLease?.()
    if (!hasDispatchLease(coordDb, dispatchLease)) return { sent: false, held: false, stopped: true }
    const pumpKey = `${workId}:${wantedKey ?? '*'}`
    const existing = continuationPumps.get(pumpKey)
    if (existing !== undefined) return existing
    let rescanKey
    const run = (async () => {
      let work = coordDb.getWork(workId)
      let item = pendingContinuationsOf(work).find(candidate => wantedKey === undefined || candidate.idempotencyKey === wantedKey)
      if (item === undefined) return { sent: false, held: false, missing: true }
      if (continuationTerminal(work) || item.source?.coordDiscardContinuation === true) {
        dropPendingContinuation(coordDb, workId, item.idempotencyKey)
        return { sent: false, held: false, terminal: true, discarded: item.source?.coordDiscardContinuation === true }
      }
      if (work.status === 'paused' || work.status === 'needs_verification' || work.status === 'stopping') {
        return { sent: false, held: true, status: work.status }
      }
      const matchesContinuationClaim = (claim, entry) => claim !== undefined
        && claim.workId === workId
        && claim.deliveryKey === entry.idempotencyKey
        && claim.continuationToken === entry.continuationToken
      const activeClaimForItem = (entry) => {
        const sid = activeWorkClaims.get(workId)
        return sid !== undefined ? activeClaims.get(sid) : activeClaims.get(entry.sessionId)
      }
      if (item.state === 'enqueued' && matchesContinuationClaim(activeClaimForItem(item), item)) {
        return { sent: true, held: false, alreadyEnqueued: true }
      }
      const isContinuationAlreadyAdmittedMeta = (workRow, entry) => {
        if (entry.state === 'enqueued') return true
        if (typeof entry.claimToken === 'string' && entry.claimToken !== '') return true
        if (matchesContinuationClaim(activeClaimForItem(entry), entry)) return true
        const binding = workRow?.meta?.activeDirectContinuation && typeof workRow.meta.activeDirectContinuation === 'object'
          ? workRow.meta.activeDirectContinuation
          : undefined
        if (workRow?.status === 'running' && (
          workRow.activeDeliveryKey === entry.idempotencyKey
          || (binding?.idempotencyKey === entry.idempotencyKey
            && binding?.continuationToken === entry.continuationToken
            && binding?.claimToken === workRow.claimToken)
        )) {
          return true
        }
        return false
      }
      const matchesPendingMessage = (entry, msg) => msg?.source?.coordDirectContinuation === true
        && msg?.source?.coordWorkId === workId
        && msg?.source?.idempotencyKey === entry.idempotencyKey
        && msg?.source?.coordContinuationToken === entry.continuationToken

      let liveSessionId = resolveLiveContinuationSession(work, item)
      let targetSessionId = item.sessionId
      if (liveSessionId === undefined) {
        return {
          sent: false,
          held: true,
          status: isContinuationAlreadyAdmittedMeta(work, item) ? 'already_admitted' : 'session_unavailable',
        }
      } else if (liveSessionId !== item.sessionId) {
        // Keep already-admitted continuations on the existing exact-delivery handoff path.
        if (isContinuationAlreadyAdmittedMeta(work, item)) {
          return { sent: false, held: true, status: 'already_admitted' }
        }
        const oldSessionId = item.sessionId
        const oldLiveAgent = ctx.get?.('agents')?.get?.(oldSessionId)
        const inOldLiveInbox = [...(oldLiveAgent?.inbox?.nextStep ?? []), ...(oldLiveAgent?.inbox?.nextTurn ?? [])]
          .some(msg => matchesPendingMessage(item, msg))
        if (inOldLiveInbox) {
          return { sent: false, held: true, status: 'already_admitted' }
        }
        const binding = work.meta?.activeDirectContinuation && typeof work.meta.activeDirectContinuation === 'object'
          ? work.meta.activeDirectContinuation
          : undefined
        const wasPreviouslyClaimedOnOld = binding?.idempotencyKey === item.idempotencyKey
          && binding?.continuationToken === item.continuationToken
        const hasStatusBackend = hasDeliveryStatusBackend(oldSessionId)
        const hasColdInboxReader = typeof rt.readSessionInbox === 'function'
        // `readSessionInbox` only exposes unconsumed inbox entries and cannot prove
        // a previously-claimed continuation was never consumed on `oldSessionId`.
        if (wasPreviouslyClaimedOnOld && !hasStatusBackend) {
          return { sent: false, held: true, status: 'admission_unverified' }
        }
        if (hasStatusBackend || hasColdInboxReader) {
          let admittedOnOld = false
          let unverified = false
          beginContinuationRebind(workId)
          beginWorkDispatch(workId)
          try {
            if (hasStatusBackend) {
              try {
                const status = await queryDeliveryStatusCancellable(
                  oldSessionId,
                  { idempotencyKey: item.idempotencyKey },
                  activationTimeoutMs(),
                )
                if (status?.consumed === true || (status?.status !== undefined && status.status !== 'not_found')) {
                  admittedOnOld = true
                } else if (status?.truncated === true && wasPreviouslyClaimedOnOld) {
                  unverified = true
                }
              } catch (error) {
                if (isActivationClassDispatchError(error)) {
                  unverified = true
                  schedulePendingContinuationRetry()
                } else if (wasPreviouslyClaimedOnOld) {
                  unverified = true
                }
              }
            }
            if (!admittedOnOld && !unverified && hasColdInboxReader) {
              try {
                const coldInbox = await boundedDispatchStage(
                  Promise.resolve().then(() => rt.readSessionInbox(oldSessionId, { allowHydration: false })),
                  'cold inbox check',
                  oldSessionId,
                  activationTimeoutMs(),
                )
                if ([...(coldInbox?.nextStep ?? []), ...(coldInbox?.nextTurn ?? [])].some(msg => matchesPendingMessage(item, msg))) {
                  admittedOnOld = true
                }
              } catch (error) {
                if (isActivationClassDispatchError(error)) {
                  unverified = true
                  schedulePendingContinuationRetry()
                } else if (wasPreviouslyClaimedOnOld || !hasStatusBackend) {
                  unverified = true
                  if (!hasStatusBackend) schedulePendingContinuationRetry()
                }
              }
            }
          } finally {
            endWorkDispatch(workId)
            endContinuationRebind(workId)
          }
          if (admittedOnOld) return { sent: false, held: true, status: 'already_admitted' }
          if (unverified) return { sent: false, held: true, status: 'admission_unverified' }
          if (!hasDispatchLease(coordDb, dispatchLease)) return { sent: false, held: false, stopped: true }
          work = coordDb.getWork(workId)
          item = pendingContinuationsOf(work).find(candidate =>
            candidate.idempotencyKey === item.idempotencyKey
            && candidate.continuationToken === item.continuationToken)
          if (item === undefined) return { sent: false, held: false, missing: true }
          if (continuationTerminal(work) || item.source?.coordDiscardContinuation === true) {
            dropPendingContinuation(coordDb, workId, item.idempotencyKey)
            return { sent: false, held: false, terminal: true, discarded: item.source?.coordDiscardContinuation === true }
          }
          if (work.status === 'paused' || work.status === 'needs_verification' || work.status === 'stopping') {
            return { sent: false, held: true, status: work.status }
          }
          if (isContinuationAlreadyAdmittedMeta(work, item)) {
            return { sent: false, held: true, status: 'already_admitted' }
          }
          liveSessionId = resolveLiveContinuationSession(work, item)
          if (liveSessionId === undefined) return { sent: false, held: true, status: 'session_unavailable' }
        }
        if (liveSessionId !== item.sessionId) {
          if (!hasDispatchLease(coordDb, dispatchLease)) return { sent: false, held: false, stopped: true }
          try {
            const rebound = rebindPendingContinuation(coordDb, workId, item.idempotencyKey, item.continuationToken, liveSessionId)
            if (rebound !== undefined) item = rebound
            else item = { ...item, sessionId: liveSessionId }
          } catch (rebindError) {
            if (isWriteLeaseLossError(rebindError)) return { sent: false, held: false, stopped: true }
            throw rebindError
          }
        }
        targetSessionId = item.sessionId
      }
      if (isSessionDispatchBlockedBySwitch(targetSessionId)) {
        return {
          sent: false,
          held: true,
          status: isSessionSamePartStalled(targetSessionId) ? 'part_switch_stalled' : 'part_switching',
        }
      }
      if (item.state === 'enqueued' && matchesContinuationClaim(activeClaimForItem(item), item)) {
        return { sent: true, held: false, alreadyEnqueued: true }
      }
      const source = {
        ...(item.source ?? {}),
        coordWorkId: workId,
        coordDirectContinuation: true,
        ...(item.coordWaitTarget ? { coordWaitTarget: item.coordWaitTarget } : {}),
        idempotencyKey: item.idempotencyKey,
        coordContinuationToken: item.continuationToken,
      }
      const claim = adoptDirectContinuation(targetSessionId, source)
      if (claim === undefined) return { sent: false, held: true, status: coordDb.getWork(workId)?.status }
      const claimRecord = claim.claimRecord ?? claim
      let enqueued = false
      beginWorkDispatch(workId)
      try {
        await boundedDispatchStage(
          Promise.resolve().then(() => rt.ensureCapabilities?.(targetSessionId, { activationTimeoutMs: activationTimeoutMs(), activationCancelTimeoutMs: activationCancelTimeoutMs() })),
          'capability check',
          targetSessionId,
          capabilityCheckTimeoutMs(),
        )
        if (!hasDispatchLease(coordDb, dispatchLease)) {
          releaseUncommittedClaim(coordDb, claim, { sessionId: targetSessionId, dispatchLease })
          return { sent: false, held: false, stopped: true }
        }
        const agent = await boundedDispatchStage(
          Promise.resolve().then(() => rt.resolveAgent(targetSessionId, { activationTimeoutMs: activationTimeoutMs(), activationCancelTimeoutMs: activationCancelTimeoutMs() })),
          'session activation',
          targetSessionId,
          activationTimeoutMs(),
        )
        if (!hasDispatchLease(coordDb, dispatchLease)) {
          releaseUncommittedClaim(coordDb, claim, { sessionId: targetSessionId, dispatchLease })
          return { sent: false, held: false, stopped: true }
        }
        const latest = coordDb.getWork(workId)
        if (!latest || latest.status !== 'running' || latest.claimToken !== claim.claimToken || latest.activeDeliveryKey !== claim.deliveryKey) {
          if (claim.alreadyClaimed !== true) {
            releaseUncommittedClaim(coordDb, claim, { sessionId: targetSessionId, dispatchLease })
          } else if (claim.reusedInMemory !== true) {
            if (!hasOpenTurnDeliveryEvidence(targetSessionId, claim.deliveryKey)) {
              releaseClaimRecord(targetSessionId, claimRecord)
            }
          } else {
            pruneStaleActiveClaim(targetSessionId)
          }
          return { sent: false, held: true, status: latest?.status }
        }
        if (!hasDispatchLease(coordDb, dispatchLease)) {
          releaseUncommittedClaim(coordDb, claim, { sessionId: targetSessionId, dispatchLease })
          return { sent: false, held: false, stopped: true }
        }
        const latestItem = pendingContinuationsOf(latest).find(candidate =>
          candidate.idempotencyKey === item.idempotencyKey
          && candidate.continuationToken === item.continuationToken)
        const latestLiveSessionId = resolveLiveContinuationSession(latest, latestItem ?? item)
        const targetBlocked = isSessionDispatchBlockedBySwitch(targetSessionId)
        if (latest.sessionId !== targetSessionId || latestLiveSessionId !== targetSessionId || targetBlocked) {
          releaseUncommittedClaim(coordDb, claim, { sessionId: targetSessionId, dispatchLease })
          if (claim.alreadyClaimed === true) {
            return {
              sent: false,
              held: true,
              status: targetBlocked
                ? (isSessionSamePartStalled(targetSessionId) ? 'part_switch_stalled' : 'part_switching')
                : 'already_admitted',
            }
          }
          const afterRelease = coordDb.getWork(workId)
          const stillNeedsPump = afterRelease !== undefined
            && !continuationTerminal(afterRelease)
            && afterRelease.status !== 'paused'
            && afterRelease.status !== 'needs_verification'
            && afterRelease.status !== 'stopping'
            && rt.startupDispatchHoldReason?.(afterRelease) === undefined
            && latestItem !== undefined
            && latestItem.source?.coordDiscardContinuation !== true
          const hasLiveUnblockedSuccessor = typeof latestLiveSessionId === 'string'
            && latestLiveSessionId !== ''
            && latestLiveSessionId !== targetSessionId
            && !isSessionDispatchBlockedBySwitch(latestLiveSessionId)
          if (stillNeedsPump) {
            if (hasLiveUnblockedSuccessor) {
              rescanKey = latestItem.idempotencyKey
            } else if (latestLiveSessionId !== undefined && !isSessionSamePartStalled(latestLiveSessionId)) {
              schedulePendingContinuationRetry()
            }
          }
          return {
            sent: false,
            held: true,
            status: targetBlocked
              ? (isSessionSamePartStalled(targetSessionId) ? 'part_switch_stalled' : 'part_switching')
              : (latestLiveSessionId === undefined ? 'session_unavailable' : 'session_changed'),
          }
        }
        agent.followup(createUserMessage({
          content: item.content,
          source: { ...source, coordClaimToken: claim.claimToken, coordDeliveryKey: claim.deliveryKey },
        }), { idempotencyKey: item.idempotencyKey })
        enqueued = true
        await boundedDispatchStage(
          Promise.resolve().then(() => ctx.sessions?.flush?.(agent.session)),
          'session flush',
          targetSessionId,
          flushTimeoutMs(),
        )
        if (!hasDispatchLease(coordDb, dispatchLease)) {
          releaseClaimRecord(targetSessionId, claimRecord)
          return { sent: false, held: false, stopped: true }
        }
      } catch (error) {
        if (!enqueued) {
          releaseUncommittedClaim(coordDb, claim, { sessionId: targetSessionId, dispatchLease })
          if (!hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(error)) return { sent: false, held: false, stopped: true }
          if (isActivationClassDispatchError(error)) schedulePendingContinuationRetry()
        } else {
          if (!hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(error)) {
            releaseClaimRecord(targetSessionId, claimRecord)
            return { sent: false, held: false, stopped: true }
          }
          try {
            markPendingContinuationEnqueued(coordDb, workId, item.idempotencyKey, item.continuationToken, claim)
          } catch (markError) {
            if (!isWriteLeaseLossError(markError)) throw markError
          }
        }
        return { sent: false, held: true, error }
      } finally {
        endWorkDispatch(workId)
      }
      if (!hasDispatchLease(coordDb, dispatchLease)) {
        releaseClaimRecord(targetSessionId, claimRecord)
        return { sent: false, held: false, stopped: true }
      }
      try {
        markPendingContinuationEnqueued(coordDb, workId, item.idempotencyKey, item.continuationToken, claim)
      } catch (markError) {
        if (!isWriteLeaseLossError(markError)) throw markError
      }
      pendingContinuationRetryDelayMs = 0
      return { sent: true, held: false }
    })().finally(() => {
      if (continuationPumps.get(pumpKey) === run) continuationPumps.delete(pumpKey)
      if (rescanKey !== undefined && !disposed) {
        const retryKey = rescanKey
        queueMicrotask(() => {
          if (disposed) return
          void pumpDirectContinuation(workId, retryKey).catch(() => {})
        })
      }
    })
    continuationPumps.set(pumpKey, run)
    return run
  }

  let pendingContinuationScan = null
  const scanPendingDirectContinuations = () => {
    if (pendingContinuationScan !== null) return pendingContinuationScan
    pendingContinuationScan = (async () => {
      let coordDb
      try {
        coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      } catch (error) {
        if (isWriteLeaseLossError(error)) return
        throw error
      }
      if (isStopped(coordDb)) return
      let works = []
      try { works = coordDb.listWorks({ activeOnly: true, limit: null }) } catch { return }
      for (const work of works) {
        // Direct card continuations are claims too: they use exactly the startup
        // arbitration barrier as ordinary claimReady candidates. While classification
        // is pending (or upgrade migration still owns a legacy task), the durable item
        // stays pending instead of being committed early and then stopped.
        if (rt.startupDispatchHoldReason?.(work) !== undefined) continue
        for (const item of pendingContinuationsOf(work)) {
          // Pumps synchronously claim their Session before their first await. Starting
          // them without awaiting keeps one cold activation from blocking every other
          // ready work behind the singleton scheduler pump.
          void pumpDirectContinuation(work.workId, item.idempotencyKey).catch(() => {})
        }
      }
    })().finally(() => { pendingContinuationScan = null })
    return pendingContinuationScan
  }

  async function sendDirectContinuation({ sessionId, workId, coordWaitTarget, content, source, idempotencyKey }) {
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (isStopped(coordDb) || typeof workId !== 'string' || workId === '') return { sent: false, held: false, unavailable: true }
    const continuationToken = randomUUID()
    const item = {
      idempotencyKey: typeof idempotencyKey === 'string' && idempotencyKey !== '' ? idempotencyKey : `coord-direct:${workId}:${randomUUID()}`,
      continuationToken,
      sessionId,
      workId,
      ...(typeof coordWaitTarget === 'string' && coordWaitTarget !== '' ? { coordWaitTarget } : {}),
      content,
      source: { ...(source ?? {}), coordContinuationToken: continuationToken },
      createdAt: Date.now(),
    }
    const durable = putPendingContinuation(coordDb, item)
    return pumpDirectContinuation(workId, durable?.idempotencyKey ?? item.idempotencyKey)
  }

  const preserveDirectContinuationMessage = (coordDb, sessionId, message) => {
    const src = message?.source
    if (src?.coordDirectContinuation !== true || typeof src.coordWorkId !== 'string' || src.coordWorkId === '') return false
    const work = coordDb.getWork(src.coordWorkId)
    if (continuationTerminal(work)) return false
    const key = typeof src.idempotencyKey === 'string' && src.idempotencyKey !== '' ? src.idempotencyKey : `coord-direct:${src.coordWorkId}:${randomUUID()}`
    const pendingForKey = pendingContinuationsOf(work).find(item => item?.idempotencyKey === key)
    const activeBinding = work.meta?.activeDirectContinuation && typeof work.meta.activeDirectContinuation === 'object'
      ? work.meta.activeDirectContinuation
      : undefined
    if (activeBinding?.idempotencyKey === key) {
      if (src.coordContinuationToken !== activeBinding.continuationToken) return false
      if (typeof activeBinding.claimToken === 'string' && activeBinding.claimToken !== '' && src.coordClaimToken !== activeBinding.claimToken) return false
      if (pendingForKey === undefined) return false
    }
    if (work.status === 'running' && typeof work.claimToken === 'string' && work.claimToken !== '' && src.coordClaimToken !== work.claimToken) {
      return false
    }
    const liveClaim = activeClaims.get(sessionId)
    if (liveClaim?.workId === src.coordWorkId && liveClaim.claimToken !== src.coordClaimToken) {
      return false
    }
    if (pendingForKey !== undefined && src.coordContinuationToken !== pendingForKey.continuationToken) return false
    const continuationToken = randomUUID()
    putPendingContinuation(coordDb, {
      idempotencyKey: key,
      continuationToken,
      sessionId,
      workId: src.coordWorkId,
      ...(typeof src.coordWaitTarget === 'string' && src.coordWaitTarget !== '' ? { coordWaitTarget: src.coordWaitTarget } : {}),
      content: message.content,
      source: { ...src, idempotencyKey: key, coordContinuationToken: continuationToken },
      createdAt: Date.now(),
    })
    return true
  }

  // Last pre-model gate for coordination-owned input. A queue race must never execute a
  // continuation or stale auto-retry after its work was paused/cancelled or superseded.
  const gateCoordinationStep = (sessionId, step, claimed, decision) => {
    if (step !== 1 || !Array.isArray(claimed) || decision?.kind !== 'enter') return undefined
    const isCoordMessage = message => message?.source?.coordDirectContinuation === true
      && typeof message?.source?.coordWorkId === 'string'
      && message.source.coordWorkId !== ''
    const isCoordRetryMessage = message => message?.source?.retried === true
      && typeof message?.source?.coordWorkId === 'string'
      && message.source.coordWorkId !== ''
      && typeof message?.source?.coordClaimToken === 'string'
      && message.source.coordClaimToken !== ''
    const coordMessages = claimed.filter(isCoordMessage)
    const coordRetryMessages = claimed.filter(isCoordRetryMessage)
    if (coordMessages.length === 0 && coordRetryMessages.length === 0) return undefined
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (isStopped(coordDb)) return undefined

    const isStaleCoordRetry = (message) => {
      if (!isCoordRetryMessage(message)) return false
      const src = message.source
      const work = coordDb.getWork(src.coordWorkId)
      if (!work || work.status !== 'running') return true
      if (work.claimToken !== src.coordClaimToken) return true
      if (typeof src.coordDeliveryKey === 'string' && src.coordDeliveryKey !== '' && work.activeDeliveryKey !== src.coordDeliveryKey) {
        return true
      }
      return false
    }

    if (coordMessages.length === 0) {
      if (!coordRetryMessages.some(isStaleCoordRetry)) return undefined
      const messages = decision.messages.filter(message => !isStaleCoordRetry(message))
      if (messages.length === decision.messages.length) return undefined
      if (messages.some(message => message?.source?.kind !== 'runtime-context')) return { ...decision, messages }
      return { kind: 'enter', messages: [] }
    }

    const pendingMatches = (workRow, src) => pendingContinuationsOf(workRow).some(item =>
      item?.idempotencyKey === src.idempotencyKey
      && item?.continuationToken === src.coordContinuationToken
    )
    const activeContinuationOf = workRow => (
      workRow?.meta?.activeDirectContinuation && typeof workRow.meta.activeDirectContinuation === 'object'
        ? workRow.meta.activeDirectContinuation
        : undefined
    )
    const activeContinuationMatches = (workRow, src) => {
      const binding = activeContinuationOf(workRow)
      return binding?.idempotencyKey === src.idempotencyKey
        && binding?.continuationToken === src.coordContinuationToken
        && binding?.claimToken === src.coordClaimToken
    }
    const adoptionCandidate = (workRow, src) => {
      if (workRow?.status === 'running' && typeof workRow.claimToken === 'string' && workRow.claimToken !== '' && src.coordClaimToken !== workRow.claimToken) {
        return false
      }
      const binding = activeContinuationOf(workRow)
      if (binding?.idempotencyKey === src.idempotencyKey) {
        return binding.continuationToken === src.coordContinuationToken
          && binding.claimToken === src.coordClaimToken
      }
      return pendingMatches(workRow, src)
    }

    // Startup/pre-step adoption is generation-aware: a stale queued copy must never create
    // or hydrate a claim just because it reached the gate before the current redispatch.
    for (const message of coordMessages) {
      const src = message.source
      const active = activeClaims.get(sessionId)
      if (active?.workId === src.coordWorkId) continue
      if (adoptionCandidate(coordDb.getWork(src.coordWorkId), src)) adoptDirectContinuation(sessionId, src)
    }

    const validCounts = new Map()
    const acceptedKeys = []
    const invalidReleases = []
    let sawCoordInDecision = false

    for (const message of coordMessages) {
      const src = message.source
      const key = preStepContinuationKey(sessionId, src)
      const work = coordDb.getWork(src.coordWorkId)
      const active = activeClaims.get(sessionId)
      const exactActiveClaim = active !== undefined
        && active.workId === src.coordWorkId
        && active.deliveryKey === src.idempotencyKey
        && active.continuationToken === src.coordContinuationToken
        && active.claimToken === src.coordClaimToken
      const workOwnsClaim = work?.status === 'running'
        && work.claimToken === src.coordClaimToken
        && work.activeDeliveryKey === src.idempotencyKey
      const alreadyAccepted = preStepAcceptedContinuations.has(key) || validCounts.has(key)

      // A repeated copy of an accepted or already committed delivery is only filtered.
      // In particular it must never release the live claim that the first copy legitimately owns.
      if (alreadyAccepted) continue
      if (exactActiveClaim && workOwnsClaim && activeContinuationMatches(work, src)) {
        // A switch can hand on a turn after its old user/message retired the pending row.
        const transferred = message.id !== undefined && active.transferredMessageId === message.id
        if (transferred || pendingMatches(work, src)) {
          if (transferred) delete active.transferredMessageId
          validCounts.set(key, 1)
          acceptedKeys.push(key)
        }
        // If the exact durable row is already gone, `user/message` has retired it after a
        // successful durability checkpoint; this copy is a post-commit duplicate and is dropped.
        continue
      }

      // Only the exact uncommitted claim generation may release its own memory/SQLite claim.
      // Older generations, wrong claim tokens and post-commit duplicates are inert by design.
      if (exactActiveClaim && pendingMatches(work, src)) invalidReleases.push(active)
      preserveDirectContinuationMessage(coordDb, sessionId, message)
    }

    for (const key of acceptedKeys) preStepAcceptedContinuations.add(key)
    for (const active of new Set(invalidReleases)) releaseUncommittedClaim(coordDb, active, { sessionId })

    const remainingValidCounts = new Map(validCounts)
    const messages = decision.messages.filter((message) => {
      if (isStaleCoordRetry(message)) return false
      if (!isCoordMessage(message)) return true
      sawCoordInDecision = true
      const key = preStepContinuationKey(sessionId, message.source)
      const remaining = remainingValidCounts.get(key) ?? 0
      if (remaining > 0) {
        remainingValidCounts.set(key, remaining - 1)
        return true
      }
      return false
    })
    if (!sawCoordInDecision && validCounts.size === 0) return { kind: 'enter', messages: [] }
    const removedAny = messages.length !== decision.messages.length
    if (!removedAny) return undefined
    if (messages.some(message => message?.source?.kind !== 'runtime-context')) return { ...decision, messages }
    return { kind: 'enter', messages: [] }
  }

  const watchBusySessionsForIdle = () => {
    const agentsSvc = ctx.get?.('agents')
    if (typeof agentsSvc?.get !== 'function') return
    for (const sid of collectBusySessions()) {
      if (idleWatchers.has(sid)) continue
      const liveAgent = agentsSvc.get(sid)
      if (liveAgent?.status === 'running' && typeof liveAgent.whenIdle === 'function') {
        idleWatchers.add(sid)
        void Promise.resolve(liveAgent.whenIdle()).catch(() => {}).finally(() => {
          idleWatchers.delete(sid)
          // Only kick immediately if the agent actually left `running` (guards against
          // instant-resolving `whenIdle()` stubs spinning the microtask queue).
          if (!disposed && liveAgent.status !== 'running') {
            const t = setTimeout(() => { if (!disposed) void kickScheduler() }, 0)
            t.unref?.()
          }
        })
      }
    }
  }

  const scheduleRetryIfReady = ({ madeProgress = false } = {}) => {
    if (disposed || rt.readOnly?.() !== undefined) {
      clearRetryTimer()
      return
    }
    let coordDb
    try {
      coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    } catch (error) {
      if (!isWriteLeaseLossError(error)) throw error
      clearRetryTimer()
      return
    }
    if (isStopped(coordDb)) {
      clearRetryTimer()
      return
    }
    const initialMs = Math.max(10, Number(rt.schedulerRetryInitialMs) || SCHEDULER_RETRY_INITIAL_MS)
    const maxMs = Math.max(initialMs, Number(rt.schedulerRetryMaxMs) || SCHEDULER_RETRY_MAX_MS)
    let hasReady = false
    try {
      hasReady = coordDb.peekReady({ limit: 1 }).length > 0
    } catch {
      hasReady = false
    }
    if (!hasReady) {
      clearRetryTimer()
      retryDelayMs = 0
      return
    }
    watchBusySessionsForIdle()
    if (madeProgress) retryDelayMs = 0
    if (retryTimer !== null) return
    const delay = Math.min(Math.max(retryDelayMs, initialMs), maxMs)
    retryDelayMs = Math.min(delay * 2, maxMs)
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (disposed) return
      void kickScheduler()
    }, delay)
    retryTimer.unref?.()
  }

  const ownSessionCard = (map, sessionId) => (
    map && typeof map === 'object' && Object.prototype.hasOwnProperty.call(map, sessionId)
      ? map[sessionId]
      : undefined
  )

  const hasUnownedOrOwnSessionCard = (coordDb, work, sessionIds) => {
    const questions = rt.state?.questions
    const views = rt.state?.views
    if (!questions && !views) return false
    let openQuestionWaits
    for (const sid of sessionIds) {
      if (typeof sid !== 'string' || sid === '') continue
      const q = ownSessionCard(questions, sid)
      const v = ownSessionCard(views, sid)
      if (q === undefined && v === undefined) continue
      const targets = [
        ...(q !== undefined ? [typeof q?.id === 'string' && q.id !== '' ? `question:${q.id}` : 'question'] : []),
        ...(v !== undefined ? [typeof v?.id === 'string' && v.id !== '' ? `view:${v.id}` : 'view'] : []),
      ]
      if (openQuestionWaits === undefined) {
        openQuestionWaits = typeof coordDb?.listWaits === 'function'
          ? coordDb.listWaits({ status: 'open', kind: 'user_question', limit: 200 })
          : []
      }
      for (const targetId of targets) {
        const ownerWait = openQuestionWaits.find(w => w.targetId === targetId)
        if (ownerWait === undefined || ownerWait.workId === work?.workId) return true
      }
    }
    return false
  }

  const hasPendingOtherContinuation = (work, activeDeliveryKey = work?.activeDeliveryKey) => {
    const pending = pendingContinuationsOf(work)
    if (pending.length === 0) return false
    const activeKey = typeof activeDeliveryKey === 'string' && activeDeliveryKey !== ''
      ? activeDeliveryKey
      : undefined
    return pending.some(item => item?.source?.coordDiscardContinuation !== true && (activeKey === undefined || item.idempotencyKey !== activeKey))
  }

  const isGroupRelayStrandedWork = work => (
    work?.kind === 'room_work' && (work.originKind === 'group' || work.originKind === 'group_report')
  )

  const isExcludedStrandedWork = work => (
    (work?.apiRunId !== undefined && work.apiRunId !== null) || (work?.originKind ?? '') === 'request_dedup'
  )

  const buildTerminalResultMeta = (coordDb, targetWork, outcome, bodyText, failure, long) => {
    const senderName = rt.botOf?.(targetWork.botId)?.name ?? 'The other Bot'
    const displayBody = long?.text ?? bodyText
    const parentWork = targetWork.parentWorkId ? coordDb.getWork(targetWork.parentWorkId) : undefined
    const grandAsker = parentWork && parentWork.kind !== 'foreground'
      ? rt.botOf?.(coordDb.listCalls({ childWorkId: parentWork.workId, status: 'open', limit: 1 })[0]?.callerBotId)?.name
      : undefined
    const renderedText = terminalWorkResultText({
      outcome,
      workRef: targetWork.workRef,
      senderName,
      grandAsker,
      body: displayBody,
      failure,
      includeBody: outcome === 'done',
    })
    return {
      role: 'reply',
      replyTo: targetWork.workId,
      ...(targetWork.workRef ? { workRef: targetWork.workRef } : {}),
      senderName,
      renderedText,
      ...(long?.files?.length ? { files: long.files } : {}),
      ...(long?.length !== undefined ? { length: long.length, ...(Number.isFinite(long?.displayLength) ? { displayLength: long.displayLength } : {}) } : {}),
      source: {
        replyTo: targetWork.workId,
        ...(targetWork.workRef ? { workRef: targetWork.workRef } : {}),
        senderName,
        ...(long?.length !== undefined ? { length: long.length, ...(Number.isFinite(long?.displayLength) ? { displayLength: long.displayLength } : {}) } : {}),
      },
    }
  }

  const isSessionPartTransitioning = (s) => {
    if (rt.isSwitchingPart?.(s) === true
      || rt.isCheckingContext?.(s) === true
      || rt.isHandingOff?.(s) === true) return true
    const sw = rt.state?.switching?.[s]
    // Stalled (retry-exhausted), archiveOnly, or orphanOnly markers are no longer actively transitioning
    // and must not permanently suppress coordination recovery or work claims.
    return Boolean(sw && sw.archiveOnly !== true && sw.orphanOnly !== true && sw.stalled !== true)
  }

  const collectExternalWaitSessions = (coordDb) => {
    const busy = collectBusySessions()
    try {
      const candidateWorks = coordDb.listWorks({ statuses: ['waiting', 'idle'], limit: null })
      for (const work of candidateWorks) {
        const sid = work.sessionId
        if (!sid || busy.has(sid)) continue
        if ((rt.runningJobs?.(sid)?.length ?? 0) > 0
          || rt.hasSubagents?.(sid) === true
          || rt.waitsForApproval?.(sid) === true
          || rt.hasPendingApproval?.(sid) === true
          || isSessionPartTransitioning(sid)
          || hasUnownedOrOwnSessionCard(coordDb, work, [sid])
          || pendingContinuationsOf(work).some(item => item?.source?.coordDiscardContinuation !== true)
          || isSessionTurnLive(sid)
          || liveInboxHasPendingMessages(sid)) {
          busy.add(sid)
        }
      }
    } catch { /* best-effort */ }
    return busy
  }

  const anyCandidateSessionActive = (sessionIds) => {
    for (const s of sessionIds) {
      if (typeof s !== 'string' || s === '') continue
      if (isSessionTurnLive(s)
        || liveInboxHasPendingMessages(s)
        || (rt.runningJobs?.(s)?.length ?? 0) > 0
        || rt.hasSubagents?.(s) === true
        || rt.waitsForApproval?.(s) === true
        || rt.hasPendingApproval?.(s) === true
        || isSessionPartTransitioning(s)) {
        return true
      }
    }
    return false
  }

  const candidateSessionsForWork = (work, claimSid) => {
    const resolvedSid = work?.logicalAddress ? rt.resolveLogicalSession?.(work.logicalAddress) : undefined
    return new Set([work?.sessionId, resolvedSid, claimSid].filter(s => typeof s === 'string' && s !== ''))
  }

  const releaseAllWorkClaims = (workId, sessionIds) => {
    const claimSid = activeWorkClaims.get(workId)
    if (claimSid !== undefined) {
      const claim = activeClaims.get(claimSid)
      if (claim !== undefined && claim.workId === workId) releaseClaimRecord(claimSid, claim)
    }
    for (const s of sessionIds) {
      const sidClaim = activeClaims.get(s)
      if (sidClaim !== undefined && sidClaim.workId === workId) releaseClaimRecord(s, sidClaim)
    }
  }

  const hasDeliveryStatusBackend = (sessionId) => {
    if (typeof ctx.sessionController?.deliveryStatus === 'function') return true
    const sessionQuery = ctx.get?.('sessionQuery')
    if (typeof sessionQuery?.queryDeliveryStatus === 'function') return true
    if (typeof sessionId === 'string' && sessionId !== '') {
      const liveAgent = ctx.get?.('agents')?.get?.(sessionId)
      if (liveAgent && (typeof liveAgent.getDeliveryStatus === 'function'
        || typeof liveAgent.session?.snapshotEvents === 'function')) {
        return true
      }
    }
    if (typeof sessionQuery?.observeSession === 'function') return true
    if (typeof ctx.sessionController?.page === 'function') return true
    return false
  }

  // Recovers a non-group work left in SQLite `status = 'running'` when its turn is
  // provably gone (no live turn, no parked DSH inbox delivery, no in-flight dispatch or
  // external wait across BOTH the claim's session and the work's current session) while
  // unread waking inbox input (e.g. an `answer_work` reply) sits waiting with zero
  // blocking required waits (#2947).
  const recoverStrandedRunningWork = (workId, { reason = 'stranded_running_requeue' } = {}) => {
    if (disposed || rt.readOnly?.() !== undefined || typeof workId !== 'string' || workId === '') {
      return { requeued: false, reason: 'stopped' }
    }
    let coordDb
    try {
      coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { requeued: false, reason: 'stopped' }
      throw error
    }
    if (isStopped(coordDb) || typeof coordDb.requeueStrandedRunningWork !== 'function') {
      return { requeued: false, reason: 'stopped' }
    }
    if (isWorkDispatching(workId) || adoptionRecoveryProtects(workId, coordDb) || rt.isAdoptingLiveWork?.() === true || pendingAttachWorks.has(workId) || pendingTurnVerifications.has(workId) || stoppingWorkIds.has(workId)) {
      return { requeued: false, reason: 'in_flight' }
    }
    const work = coordDb.getWork(workId)
    if (!work || work.status !== 'running') return { requeued: false, reason: 'not_running' }
    if (isGroupRelayStrandedWork(work)) return { requeued: false, reason: 'relay_managed', work }
    if (isExcludedStrandedWork(work)) return { requeued: false, reason: 'excluded_work', work }
    const claimSid = activeWorkClaims.get(workId)
    const candidateSids = candidateSessionsForWork(work, claimSid)
    if (anyCandidateSessionActive(candidateSids) || hasUnownedOrOwnSessionCard(coordDb, work, candidateSids)) {
      return { requeued: false, reason: 'session_active' }
    }
    const activeClaim = claimSid !== undefined ? activeClaims.get(claimSid) : undefined
    const hasLiveClaimRecord = activeClaim !== undefined && activeClaim.workId === workId
    const hasLiveAgentEvidence = [...candidateSids].some(sid => ctx.get?.('agents')?.get?.(sid) !== undefined)
    const hasActiveKey = typeof work.activeDeliveryKey === 'string' && work.activeDeliveryKey !== ''
    if (hasActiveKey && (!hasLiveAgentEvidence || hasPendingHeldPartForTargets(heldPartTargetsForWork(work, claimSid)))) {
      return { requeued: false, reason: 'delivery_unverified' }
    }
    // If an in-memory claim still points at this work (e.g. a mock agent before its turn
    // flipped status) — OR the work carries a durable delivery key that can be verified via
    // D2 / event-log fallback — only requeue synchronously when strictly newer unread waking
    // input arrived after the claimed inbox watermark (such as an `answer_work` reply after
    // `ask_back`). Otherwise let the async D2 verifier distinguish an unstarted delivery from
    // an already-completed/failed turn so finished work is settled instead of replayed (#3783).
    const canVerifyDelivery = hasActiveKey && [...candidateSids].some(sid => hasDeliveryStatusBackend(sid))
    let res
    try {
      res = coordDb.requeueStrandedRunningWork(workId, { reason, afterClaimedOnly: hasLiveClaimRecord || canVerifyDelivery })
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { requeued: false, reason: 'stopped' }
      throw error
    }
    if (res?.requeued === true) {
      releaseAllWorkClaims(workId, candidateSids)
    }
    return res
  }

  // Async companion to `recoverStrandedRunningWork`: verifies a stranded `running` work's
  // active delivery via `queryDeliveryStatus` (native D2 or DSH 0.2.2-rc.5 event-log fallback).
  // Unconsumed/dead deliveries requeue unread waking input; deliveries that already finished
  // after consuming their batch (`completed` / `failed` / `aborted`) reconcile through
  // `reconcileDeliveryStatus({ autoSettle: true })` so missed live `turn/end` events settle
  // cleanly, release claims, emit `workSettled`, and wake parent Bots (#2947, #3783).
  const recoverStrandedRunningWorkAsync = async (workId, { reason = 'stranded_running_requeue', kick = false } = {}) => {
    const syncRes = recoverStrandedRunningWork(workId, { reason })
    if (syncRes?.requeued === true || (syncRes?.reason !== 'no_unread_waking' && syncRes?.reason !== 'delivery_unverified')) return syncRes
    const existing = pendingStrandedVerifications.get(workId)
    if (existing !== undefined) {
      if (kick) existing.requestKick()
      return existing.promise
    }
    const dispatchLease = rt.teamWriteLease?.()
    let coordDb
    try {
      coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { requeued: false, reason: 'stopped' }
      throw error
    }
    if (!hasDispatchLease(coordDb, dispatchLease)) return { requeued: false, reason: 'stopped' }
    const snapshot = coordDb.getWork(workId)
    if (!snapshot || snapshot.status !== 'running' || typeof snapshot.activeDeliveryKey !== 'string' || snapshot.activeDeliveryKey === '') {
      return syncRes
    }
    if (isGroupRelayStrandedWork(snapshot)) return { requeued: false, reason: 'relay_managed', work: snapshot }
    if (isExcludedStrandedWork(snapshot)) return { requeued: false, reason: 'excluded_work', work: snapshot }
    const resolveCurrentDestSid = (work) => {
      const resolved = work?.logicalAddress ? rt.resolveLogicalSession?.(work.logicalAddress) : undefined
      if (typeof resolved === 'string' && resolved !== '') return resolved
      const roomSid = work?.roomId !== undefined && work?.botId !== undefined
        ? rt.roomOf?.(work.roomId)?.sessions?.[work.botId]
        : undefined
      return typeof roomSid === 'string' && roomSid !== '' ? roomSid : undefined
    }
    const snapClaimSid = activeWorkClaims.get(workId)
    const snapResolvedSid = snapshot.logicalAddress ? rt.resolveLogicalSession?.(snapshot.logicalAddress) : undefined
    const snapRoomSid = snapshot.roomId !== undefined && snapshot.botId !== undefined
      ? rt.roomOf?.(snapshot.roomId)?.sessions?.[snapshot.botId]
      : undefined
    // Query the current live destination BEFORE older part/claim sessionIds so a mid-turn
    // rollover A -> B never mistakes A's pre-switch error/abort for terminal failure on B.
    const queryCandidates = [...new Set([snapResolvedSid, snapRoomSid, snapClaimSid, snapshot.sessionId]
      .filter(s => typeof s === 'string' && s !== ''))]
    const initialQuerySid = queryCandidates.find(sid => hasDeliveryStatusBackend(sid))
    const canQueryStatus = initialQuerySid !== undefined
    const snapHeldTargets = heldPartTargetsForWork(snapshot, snapClaimSid)
    const canCheckHeldPart = typeof rt.hasHeldPartDelivery === 'function' && hasPendingHeldPartForTargets(snapHeldTargets)
    if (!canQueryStatus && !canCheckHeldPart) return syncRes

    let shouldKick = kick
    const entry = {
      promise: undefined,
      requestKick: () => { shouldKick = true },
    }
    const checkPromise = (async () => {
      let querySid = initialQuerySid
      const revalidatePostAwait = () => {
        if (disposed || rt.readOnly?.() !== undefined) {
          return { ok: false, result: { requeued: false, reason: 'stopped' } }
        }
        let db
        try {
          db = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
        } catch (error) {
          if (isWriteLeaseLossError(error)) return { ok: false, result: { requeued: false, reason: 'stopped' } }
          throw error
        }
        if (!hasDispatchLease(db, dispatchLease) || typeof db.requeueStrandedRunningWork !== 'function') {
          return { ok: false, result: { requeued: false, reason: 'stopped' } }
        }
        if (isWorkDispatching(workId) || adoptionRecoveryProtects(workId, db) || rt.isAdoptingLiveWork?.() === true || pendingAttachWorks.has(workId) || pendingTurnVerifications.has(workId) || stoppingWorkIds.has(workId)) {
          return { ok: false, result: { requeued: false, reason: 'in_flight' } }
        }
        const current = db.getWork(workId)
        if (!current || current.status !== 'running'
          || current.claimToken !== snapshot.claimToken
          || current.activeDeliveryKey !== snapshot.activeDeliveryKey) {
          return { ok: false, result: { requeued: false, reason: 'claim_changed' } }
        }
        if (isGroupRelayStrandedWork(current)) return { ok: false, result: { requeued: false, reason: 'relay_managed', work: current } }
        if (isExcludedStrandedWork(current)) return { ok: false, result: { requeued: false, reason: 'excluded_work', work: current } }
        const currentClaimSid = activeWorkClaims.get(workId)
        if (currentClaimSid !== undefined && currentClaimSid !== snapClaimSid) {
          return { ok: false, result: { requeued: false, reason: 'claim_changed' } }
        }
        const currentSids = candidateSessionsForWork(current, currentClaimSid)
        if (typeof querySid === 'string' && querySid !== '') currentSids.add(querySid)
        if (anyCandidateSessionActive(currentSids) || hasUnownedOrOwnSessionCard(db, current, currentSids)) {
          return { ok: false, result: { requeued: false, reason: 'session_active' } }
        }
        return { ok: true, db, work: current, claimSid: currentClaimSid, candidateSids: currentSids }
      }

      if (!canQueryStatus) {
        const held = await checkHeldPartDeliveryForWork(snapshot, snapClaimSid)
        const afterHeld = revalidatePostAwait()
        if (!afterHeld.ok) return afterHeld.result
        if (held.status === 'found' || held.status === 'unknown') {
          noteHeldPartDeliveryRecovery(afterHeld.work, held.target)
          return { requeued: false, reason: 'held_in_earlier_part' }
        }
        const hasLiveAgentEvidence = [...afterHeld.candidateSids].some(sid => ctx.get?.('agents')?.get?.(sid) !== undefined)
        if (!hasLiveAgentEvidence) return { requeued: false, reason: 'delivery_unverified' }
        const activeClaim = afterHeld.claimSid !== undefined ? activeClaims.get(afterHeld.claimSid) : undefined
        const hasLiveClaimRecord = activeClaim !== undefined && activeClaim.workId === workId
        let rec
        try {
          rec = afterHeld.db.requeueStrandedRunningWork(workId, { reason, afterClaimedOnly: hasLiveClaimRecord })
        } catch (error) {
          if (isWriteLeaseLossError(error)) return { requeued: false, reason: 'stopped' }
          throw error
        }
        if (rec?.requeued === true) {
          releaseAllWorkClaims(workId, afterHeld.candidateSids)
          if (shouldKick) void kickScheduler({ workId })
        }
        return rec
      }

      let status
      try {
        status = await queryDeliveryStatusCancellable(querySid, { idempotencyKey: snapshot.activeDeliveryKey }, activationTimeoutMs())
      } catch {
        return { requeued: false, reason: 'delivery_status_error' }
      }
      let checked = revalidatePostAwait()
      if (!checked.ok) return checked.result
      let latestDb = checked.db
      let latest = checked.work
      let currentClaimSid = checked.claimSid
      let currentSids = checked.candidateSids

      const classifyStatus = (s) => {
        const dead = (s?.status === 'not_found' && s?.truncated !== true)
          || ((s?.status === 'aborted' || s?.status === 'failed') && s?.consumed === false)
        const ended = !dead && (s?.status === 'completed' || s?.status === 'aborted' || s?.status === 'failed')
        return { dead, ended }
      }
      const nonTerminalReason = (s) => (
        s?.truncated === true && s?.status === 'not_found'
          ? 'delivery_history_truncated'
          : `delivery_${s?.status ?? 'unknown'}`
      )
      let { dead: deadAndUnconsumed, ended: endedAfterConsuming } = classifyStatus(status)
      if (!deadAndUnconsumed && !endedAfterConsuming) {
        return { requeued: false, reason: nonTerminalReason(status) }
      }

      let checkedHeldPart = false
      const runHeldPartCheck = async () => {
        if (typeof rt.hasHeldPartDelivery !== 'function') return { held: false }
        checkedHeldPart = true
        const held = await checkHeldPartDeliveryForWork(latest, currentClaimSid)
        checked = revalidatePostAwait()
        if (!checked.ok) return { abort: checked.result }
        latestDb = checked.db
        latest = checked.work
        currentClaimSid = checked.claimSid
        currentSids = checked.candidateSids
        if (held.status === 'found' || held.status === 'unknown') {
          noteHeldPartDeliveryRecovery(latest, held.target)
          return { held: true, result: { requeued: false, reason: 'held_in_earlier_part' } }
        }
        return { held: false }
      }

      // Never trust an old part's terminal/dead state (or any result while a pending
      // held-part source targets this work) without first checking held-part handoffs/inboxes
      // and inspecting the current live destination.
      const heldTargets = heldPartTargetsForWork(latest, currentClaimSid)
      const currentDestSid = resolveCurrentDestSid(latest)
      const queriedOldPart = typeof currentDestSid === 'string' && currentDestSid !== '' && currentDestSid !== querySid
      const shouldCheckHeldPart = typeof rt.hasHeldPartDelivery === 'function'
        && (hasPendingHeldPartForTargets(heldTargets)
          || queriedOldPart
          || (deadAndUnconsumed && status?.status === 'not_found' && status?.truncated !== true))
      if (shouldCheckHeldPart) {
        const heldCheck = await runHeldPartCheck()
        if (heldCheck.abort !== undefined) return heldCheck.abort
        if (heldCheck.held) return heldCheck.result
      }

      const nextDestSid = resolveCurrentDestSid(latest)
      if (typeof nextDestSid === 'string' && nextDestSid !== '' && nextDestSid !== querySid) {
        if (!checkedHeldPart && typeof rt.hasHeldPartDelivery === 'function') {
          const heldCheck = await runHeldPartCheck()
          if (heldCheck.abort !== undefined) return heldCheck.abort
          if (heldCheck.held) return heldCheck.result
        }
        const liveDestSid = resolveCurrentDestSid(latest)
        if (typeof liveDestSid === 'string' && liveDestSid !== '' && liveDestSid !== querySid) {
          if (hasDeliveryStatusBackend(liveDestSid)) {
            let destStatus
            try {
              destStatus = await queryDeliveryStatusCancellable(liveDestSid, { idempotencyKey: snapshot.activeDeliveryKey }, activationTimeoutMs())
            } catch {
              return { requeued: false, reason: 'delivery_status_error' }
            }
            const prevQuerySid = querySid
            querySid = liveDestSid
            checked = revalidatePostAwait()
            if (!checked.ok) return checked.result
            latestDb = checked.db
            latest = checked.work
            currentClaimSid = checked.claimSid
            currentSids = checked.candidateSids
            const destClass = classifyStatus(destStatus)
            if (!destClass.dead && !destClass.ended) {
              return { requeued: false, reason: nonTerminalReason(destStatus) }
            }
            if (destClass.ended || !(destStatus?.status === 'not_found' && destStatus?.truncated !== true && endedAfterConsuming)) {
              status = destStatus
              deadAndUnconsumed = destClass.dead
              endedAfterConsuming = destClass.ended
            } else {
              // Destination has no record while the older part had a consumed terminal turn
              // (e.g. finished on old part before an idle rollover); re-check held parts if a
              // switching source appeared mid-await before trusting the older part.
              querySid = prevQuerySid
              if (hasPendingHeldPartForTargets(heldPartTargetsForWork(latest, currentClaimSid))) {
                const heldCheck = await runHeldPartCheck()
                if (heldCheck.abort !== undefined) return heldCheck.abort
                if (heldCheck.held) return heldCheck.result
              }
            }
          } else if (!(status?.status === 'completed' && status?.consumed === true)) {
            return { requeued: false, reason: 'delivery_unverified' }
          }
        }
      }

      if (deadAndUnconsumed && status?.status === 'not_found' && status?.truncated !== true) {
        // When the current destination has no record and no earlier part holds a pending
        // handoff/inbox copy, check older work/claim sessions so a work that already ran
        // to completion on an earlier part before a clean idle rollover is settled instead
        // of replayed on the new part.
        const destSid = resolveCurrentDestSid(latest)
        const olderCandidates = [...new Set([currentClaimSid, latest.sessionId]
          .filter(s => typeof s === 'string' && s !== '' && s !== querySid && s !== destSid))]
        for (const oldSid of olderCandidates) {
          if (!hasDeliveryStatusBackend(oldSid)) continue
          let oldStatus
          try {
            oldStatus = await queryDeliveryStatusCancellable(oldSid, { idempotencyKey: snapshot.activeDeliveryKey }, activationTimeoutMs())
          } catch {
            return { requeued: false, reason: 'delivery_status_error' }
          }
          checked = revalidatePostAwait()
          if (!checked.ok) return checked.result
          latestDb = checked.db
          latest = checked.work
          currentClaimSid = checked.claimSid
          currentSids = checked.candidateSids
          const oldClass = classifyStatus(oldStatus)
          if (!oldClass.dead && !oldClass.ended) {
            return { requeued: false, reason: nonTerminalReason(oldStatus) }
          }
          if (oldClass.ended) {
            if (hasPendingHeldPartForTargets(heldPartTargetsForWork(latest, currentClaimSid))) {
              const heldCheck = await runHeldPartCheck()
              if (heldCheck.abort !== undefined) return heldCheck.abort
              if (heldCheck.held) return heldCheck.result
            }
            const latestDestSid = resolveCurrentDestSid(latest)
            if (typeof latestDestSid === 'string' && latestDestSid !== '' && latestDestSid !== oldSid) {
              if (hasDeliveryStatusBackend(latestDestSid)) {
                let destStatus
                try {
                  destStatus = await queryDeliveryStatusCancellable(latestDestSid, { idempotencyKey: snapshot.activeDeliveryKey }, activationTimeoutMs())
                } catch {
                  return { requeued: false, reason: 'delivery_status_error' }
                }
                const prevQuerySid = querySid
                querySid = latestDestSid
                checked = revalidatePostAwait()
                if (!checked.ok) return checked.result
                latestDb = checked.db
                latest = checked.work
                currentClaimSid = checked.claimSid
                currentSids = checked.candidateSids
                const destClass = classifyStatus(destStatus)
                if (!destClass.dead && !destClass.ended) {
                  return { requeued: false, reason: nonTerminalReason(destStatus) }
                }
                if (destClass.ended || !(destStatus?.status === 'not_found' && destStatus?.truncated !== true)) {
                  status = destStatus
                  deadAndUnconsumed = destClass.dead
                  endedAfterConsuming = destClass.ended
                  break
                }
                querySid = prevQuerySid
                if (hasPendingHeldPartForTargets(heldPartTargetsForWork(latest, currentClaimSid))) {
                  const heldCheck = await runHeldPartCheck()
                  if (heldCheck.abort !== undefined) return heldCheck.abort
                  if (heldCheck.held) return heldCheck.result
                }
              } else if (!(oldStatus?.status === 'completed' && oldStatus?.consumed === true)) {
                return { requeued: false, reason: 'delivery_unverified' }
              }
            }
            querySid = oldSid
            status = oldStatus
            deadAndUnconsumed = false
            endedAfterConsuming = true
            break
          }
        }
      }

      if (deadAndUnconsumed) {
        let rec
        try {
          rec = latestDb.requeueStrandedRunningWork(workId, { reason, afterClaimedOnly: false })
        } catch (error) {
          if (isWriteLeaseLossError(error)) return { requeued: false, reason: 'stopped' }
          throw error
        }
        if (rec?.requeued === true) {
          releaseAllWorkClaims(workId, currentSids)
          if (shouldKick) void kickScheduler({ workId })
          return rec
        }
        if (status?.status !== 'failed' || rec?.reason !== 'no_unread_waking') {
          return rec
        }
      }

      if (typeof latestDb.reconcileDeliveryStatus !== 'function') {
        let rec
        try {
          rec = latestDb.requeueStrandedRunningWork(workId, { reason, afterClaimedOnly: endedAfterConsuming })
        } catch (error) {
          if (isWriteLeaseLossError(error)) return { requeued: false, reason: 'stopped' }
          throw error
        }
        if (rec?.requeued === true) {
          releaseAllWorkClaims(workId, currentSids)
          if (shouldKick) void kickScheduler({ workId })
        }
        return rec
      }

      let preAttachedLong
      let preAttachText
      if (status?.status === 'completed'
        && status.yielded !== true
        && latest.kind !== 'foreground'
        && !hasPendingOtherContinuation(latest)
        && typeof rt.attachLong === 'function') {
        const preOpenReqWaits = latestDb.listWaits({ workId, status: 'open' }).some(w => w.required)
        const preRevisionChanged = latest.claimedRevision != null && latest.revision !== latest.claimedRevision
        const preSenderName = rt.botOf?.(latest.botId)?.name ?? 'The other Bot'
        const preRawText = typeof status.assistantText === 'string' ? status.assistantText : ''
        const candidateFullText = !preOpenReqWaits && !preRevisionChanged
          ? (rt.answerText?.(workId, preRawText, preSenderName, { consume: false }) ?? preRawText)
          : ''
        if (candidateFullText.length > MESSAGE_INLINE_MAX) {
          preAttachText = candidateFullText
          pendingAttachWorks.add(workId)
          try {
            preAttachedLong = await rt.attachLong(candidateFullText, `Answer from ${preSenderName}.txt`)
          } catch (error) {
            rt.warn?.('ds-bot: attaching long recovered answer for %s failed: %s', workId, error?.message ?? error)
          } finally {
            pendingAttachWorks.delete(workId)
          }
          if (disposed || isStopped(latestDb) || rt.readOnly?.() !== undefined || !hasDispatchLease(latestDb, dispatchLease)) {
            return { requeued: false, reason: 'stopped' }
          }
          if (isWorkDispatching(workId) || adoptionRecoveryProtects(workId, latestDb) || rt.isAdoptingLiveWork?.() === true || pendingAttachWorks.has(workId) || pendingTurnVerifications.has(workId) || stoppingWorkIds.has(workId)) {
            return { requeued: false, reason: 'in_flight' }
          }
        }
      }

      let reconciled
      try {
        reconciled = latestDb.transaction(() => {
          const current = latestDb.getWork(workId)
          if (!current || current.status !== 'running'
            || current.claimToken !== snapshot.claimToken
            || current.activeDeliveryKey !== snapshot.activeDeliveryKey) {
            return { action: 'stale_snapshot', work: current ?? latest }
          }
          if (isGroupRelayStrandedWork(current)) return { action: 'excluded', reason: 'relay_managed', work: current }
          if (isExcludedStrandedWork(current)) return { action: 'excluded', reason: 'excluded_work', work: current }
          const txSids = candidateSessionsForWork(current, activeWorkClaims.get(workId))
          txSids.add(querySid)
          if (anyCandidateSessionActive(txSids) || hasUnownedOrOwnSessionCard(latestDb, current, txSids)) {
            return { action: 'excluded', reason: 'session_active', work: current }
          }

          const effectiveStatus = (status.status === 'completed' && hasPendingOtherContinuation(current))
            ? { ...status, yielded: true }
            : status
          let reconcileDelivery = effectiveStatus
          let reconcileResultMeta
          let reconcileResolveResultRef
          let reconcileOrigLength
          if (current.kind !== 'foreground' && (effectiveStatus.status === 'completed' || effectiveStatus.status === 'failed')) {
            if (effectiveStatus.status === 'completed') {
              const openReqWaits = latestDb.listWaits({ workId, status: 'open' }).some(w => w.required)
              const revisionChanged = current.claimedRevision != null && current.revision !== current.claimedRevision
              const deliveryKey = effectiveStatus.idempotencyKey ?? current.activeDeliveryKey
              const unreadInbox = latestDb.listInbox(workId, { unreadOnly: true, includeNotes: false, limit: 500 })
              const hasKeyedRows = typeof deliveryKey === 'string' && deliveryKey !== ''
                && unreadInbox.some(row => row.dshIdempotencyKey === deliveryKey)
              const activeDelivery = current.meta?.activeDelivery && typeof current.meta.activeDelivery === 'object'
                ? current.meta.activeDelivery
                : undefined
              const resolvedExactSeq = activeDelivery?.idempotencyKey === deliveryKey
                && Number.isInteger(activeDelivery.exactSeq)
                && activeDelivery.exactSeq > 0
                ? activeDelivery.exactSeq
                : null
              const consumesBatch = hasKeyedRows
                || resolvedExactSeq !== null
                || (activeDelivery?.idempotencyKey === deliveryKey
                  ? activeDelivery.consumesInbox === true
                  : (typeof deliveryKey === 'string' && deliveryKey.startsWith('coord:') && !deliveryKey.startsWith('coord-direct:')))
              const batchBound = Math.max(current.lastConsumedSeq ?? 0, current.lastDeliveredSeq ?? 0)
              const hasUnreadOutsideBatch = unreadInbox.some(row => (
                hasKeyedRows
                  ? row.dshIdempotencyKey !== deliveryKey
                  : (resolvedExactSeq !== null
                      ? row.seq !== resolvedExactSeq
                      : (!consumesBatch || row.seq > batchBound))
              ))
              const willSettleDone = effectiveStatus.yielded !== true && !openReqWaits && !revisionChanged && !hasUnreadOutsideBatch
              if (willSettleDone) {
                const senderName = rt.botOf?.(current.botId)?.name ?? 'The other Bot'
                const rawAssistantText = typeof effectiveStatus.assistantText === 'string' ? effectiveStatus.assistantText : ''
                const fullText = rt.answerText?.(workId, rawAssistantText, senderName, { consume: false }) ?? rawAssistantText
                const parentWork = current.parentWorkId ? latestDb.getWork(current.parentWorkId) : undefined
                const needsResultFile = parentWork !== undefined && parentWork.kind !== 'foreground'
                reconcileOrigLength = fullText.length > TEXT_KEPT ? fullText.length : undefined
                const longForResult = preAttachedLong !== undefined && fullText === preAttachText ? preAttachedLong : undefined
                const summaryText = fullText !== '' ? headOf(fullText, TEXT_KEPT) : undefined
                reconcileDelivery = summaryText !== undefined
                  ? { ...effectiveStatus, assistantText: summaryText }
                  : effectiveStatus
                if (needsResultFile && typeof rt.keepResultFile === 'function') {
                  reconcileResolveResultRef = () => rt.keepResultFile(workId, fullText)
                }
                reconcileResultMeta = {
                  ...buildTerminalResultMeta(latestDb, current, 'done', fullText, undefined, longForResult),
                  ...(reconcileOrigLength !== undefined ? { resultLength: reconcileOrigLength } : {}),
                }
              }
            } else {
              const failure = effectiveStatus.error ?? { code: 'turn/failed', message: 'Turn failed before host acknowledgement' }
              reconcileResultMeta = buildTerminalResultMeta(latestDb, current, 'failed', effectiveStatus.assistantText ?? '', failure)
            }
          }

          const result = latestDb.reconcileDeliveryStatus({
            workId,
            deliveryStatus: reconcileDelivery,
            autoSettle: true,
            expectedClaimToken: snapshot.claimToken,
            expectedDeliveryKey: snapshot.activeDeliveryKey,
            ...(reconcileResolveResultRef !== undefined ? { resolveResultRef: reconcileResolveResultRef } : {}),
            ...(reconcileResultMeta !== undefined ? { resultMeta: reconcileResultMeta } : {}),
          })
          if (result?.settled) {
            rt.answerText?.(workId, '', '', { consume: true })
            if (reconcileOrigLength !== undefined) {
              try { latestDb.updateApiMeta?.(workId, { resultLength: reconcileOrigLength }) } catch {}
            }
          }
          if ((status?.consumed === true || status?.status === 'completed')
            && result?.action !== 'stale_snapshot'
            && result?.action !== 'already_terminal'
            && result?.action !== 'keep_paused'
            && result?.settled !== true
            && pendingContinuationsOf(result?.work ?? current).some(item => item.idempotencyKey === snapshot.activeDeliveryKey)) {
            dropPendingContinuation(latestDb, workId, snapshot.activeDeliveryKey)
            return { ...result, work: latestDb.getWork(workId) ?? result.work }
          }
          return result
        })
      } catch (error) {
        if (isStopped(latestDb) || isWriteLeaseLossError(error)) return { requeued: false, reason: 'stopped' }
        throw error
      }

      if (!reconciled || reconciled.action === 'stale_snapshot') {
        return { requeued: false, reason: 'claim_changed', work: reconciled?.work }
      }
      if (reconciled.action === 'excluded') {
        return { requeued: false, reason: reconciled.reason, work: reconciled.work }
      }
      if (reconciled.action === 'already_terminal' || reconciled.action === 'keep_paused') {
        releaseAllWorkClaims(workId, currentSids)
        return { requeued: false, reason: 'not_running', action: reconciled.action, work: reconciled.work }
      }

      if (status?.consumed === true || status?.status === 'completed') {
        const activeDelivery = latest.meta?.activeDelivery && typeof latest.meta.activeDelivery === 'object'
          && typeof latest.activeDeliveryKey === 'string' && latest.activeDeliveryKey !== ''
          && latest.meta.activeDelivery.idempotencyKey === latest.activeDeliveryKey
          ? latest.meta.activeDelivery
          : undefined
        const activeExactSeq = Number.isInteger(activeDelivery?.exactSeq) && activeDelivery.exactSeq > 0
          ? activeDelivery.exactSeq
          : null
        markWorkDeliveredPairs(
          latest,
          activeExactSeq !== null ? 0 : (latest.lastDeliveredSeq ?? latest.claimedInboxSeq ?? 0),
          querySid,
          {
            ...(activeDelivery?.consumesInbox !== undefined ? { consumesInbox: activeDelivery.consumesInbox === true } : {}),
            ...(activeExactSeq !== null ? { exactSeq: activeExactSeq } : {}),
          },
        )
      }
      releaseAllWorkClaims(workId, currentSids)

      if (reconciled.action === 'requeue') {
        if (shouldKick) void kickScheduler({ workId })
        return { requeued: true, action: 'requeue', work: reconciled.work }
      }
      if (reconciled.action === 'settled' || reconciled.action === 'failed' || reconciled.action === 'stopped') {
        const outcome = reconciled.action === 'settled' ? 'done' : reconciled.action
        if (reconciled.settled) {
          emitWorkSettled({ outcome, ...reconciled })
          if (shouldKick) void kickScheduler()
          return { requeued: false, ...reconciled, settled: true, outcome, action: reconciled.action }
        }
        const requeued = reconciled.work?.status === 'queued'
        if (shouldKick && requeued) void kickScheduler({ workId })
        return { requeued, ...reconciled, settled: false, action: reconciled.action }
      }
      if (reconciled.action === 'yielded') {
        if (hasPendingOtherContinuation(reconciled.work ?? latest, snapshot.activeDeliveryKey)) {
          void scanPendingDirectContinuations()
        }
        return { requeued: false, yielded: true, action: 'yielded', work: reconciled.work }
      }
      if (reconciled.action === 'needs_verification') {
        if (shouldKick) void kickScheduler()
        return { requeued: false, paused: true, action: 'needs_verification', work: reconciled.work }
      }
      return { requeued: false, action: reconciled.action, work: reconciled.work }
    })().finally(() => {
      if (pendingStrandedVerifications.get(workId) === entry) {
        pendingStrandedVerifications.delete(workId)
      }
    })
    entry.promise = checkPromise
    pendingStrandedVerifications.set(workId, entry)
    return checkPromise
  }

  // Level-triggered runtime reconciler: scans SQLite directly for invariants that
  // edge-triggered events can miss (stale required waits on active works, missing ready
  // rows, unblocked unread inbox items, stranded running works with unread waking input,
  // and stale in-memory activeClaims) and pumps the scheduler whenever work is healed or
  // still ready (#2808, #2947).
  const reconcileScheduler = ({ reason = 'runtime_reconcile', kick = true } = {}) => {
    if (disposed || rt.readOnly?.() !== undefined) return { swept: 0, kicked: false }
    let coordDb
    try {
      coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { swept: 0, kicked: false }
      throw error
    }
    if (isStopped(coordDb)) return { swept: 0, kicked: false }
    restoreTransientRetries()
    for (const sessionId of heldAdoptions.keys()) retryHeldAdoptions(sessionId)
    for (const [workId, owner] of adoptionRecoveryClaims.entries()) {
      if (owner?.heldPart === true) verifyHeldPartDeliveryRecovery(workId, owner)
    }
    void scanPendingDirectContinuations()
    let recoveredRunning = 0
    if (pumping === null) {
      try {
        for (const work of coordDb.listWorks({ statuses: ['running'], limit: null })) {
          const rec = recoverStrandedRunningWork(work.workId, { reason })
          if (rec?.requeued === true) {
            recoveredRunning += 1
          } else if ((rec?.reason === 'no_unread_waking' || rec?.reason === 'delivery_unverified') && typeof work.activeDeliveryKey === 'string' && work.activeDeliveryKey !== '') {
            const claimSid = activeWorkClaims.get(work.workId)
            const resolvedSid = work.logicalAddress ? rt.resolveLogicalSession?.(work.logicalAddress) : undefined
            const roomSid = work.roomId !== undefined && work.botId !== undefined
              ? rt.roomOf?.(work.roomId)?.sessions?.[work.botId]
              : undefined
            const hasStatusBackend = [resolvedSid, roomSid, claimSid, work.sessionId]
              .some(sid => typeof sid === 'string' && sid !== '' && hasDeliveryStatusBackend(sid))
            const hasHeldCheck = typeof rt.hasHeldPartDelivery === 'function'
              && hasPendingHeldPartForTargets(heldPartTargetsForWork(work, claimSid))
            if (hasStatusBackend || hasHeldCheck) {
              void recoverStrandedRunningWorkAsync(work.workId, { reason, kick }).catch(() => {})
            }
          }
        }
      } catch { /* best-effort */ }
    }
    const busySessionIds = collectExternalWaitSessions(coordDb)
    let healed = { swept: 0, cancelledWaits: 0, archivedCalls: 0, results: [] }
    if (typeof coordDb.reconcileRuntimeInvariants === 'function') {
      try {
        healed = coordDb.reconcileRuntimeInvariants({ reason, busySessionIds })
      } catch (error) {
        if (!disposed && !isWriteLeaseLossError(error)) {
          rt.warn?.('ds-bot: runtime coordination reconcile failed: %s', error?.message ?? error)
        }
        return { swept: recoveredRunning, kicked: false }
      }
    }
    for (const item of healed.results ?? []) {
      if (item?.action === 'settled_stranded_child' && item.settled === true) {
        emitWorkSettled({ outcome: item.outcome ?? 'stopped', ...item })
      }
    }
    if (recoveredRunning > 0) healed = { ...healed, swept: (healed.swept ?? 0) + recoveredRunning }
    let hasReady = false
    try {
      hasReady = coordDb.peekReady({ limit: 1 }).length > 0
    } catch {
      hasReady = false
    }
    const shouldKick = kick && (healed.swept > 0 || hasReady)
    if (shouldKick) {
      void kickScheduler()
    }
    return { ...healed, hasReady, kicked: shouldKick, busyCount: busySessionIds.size }
  }

  const MAX_IDLE_RECONCILE_INTERVAL_MS = 60_000
  let quietReconcileTicks = 0
  let currentReconcileIntervalMs = SCHEDULER_RECONCILE_INTERVAL_MS
  const scheduleReconcileTick = (baseMs, adaptive) => {
    if (disposed || rt.readOnly?.() !== undefined) return
    clearReconcileTimer()
    const delayMs = adaptive ? currentReconcileIntervalMs : baseMs
    reconcileTimer = setTimeout(() => {
      reconcileTimer = null
      if (disposed) return
      if (pumping !== null || rt.isAdoptingLiveWork?.() === true) {
        if (adaptive) {
          quietReconcileTicks = 0
          currentReconcileIntervalMs = baseMs
        }
      } else {
        const res = reconcileScheduler({ reason: 'periodic_reconcile' })
        if (adaptive) {
          const quiet = (res?.swept ?? 0) === 0
            && (res?.cancelledWaits ?? 0) === 0
            && (res?.archivedCalls ?? 0) === 0
            && (res?.busyCount ?? 0) === 0
            && res?.hasReady !== true
            && activeWorkClaims.size === 0
            && pendingStrandedVerifications.size === 0
            && heldAdoptions.size === 0
            && adoptionRecoveryClaims.size === 0
          if (quiet) {
            quietReconcileTicks += 1
            if (quietReconcileTicks >= 3) {
              currentReconcileIntervalMs = Math.min(MAX_IDLE_RECONCILE_INTERVAL_MS, currentReconcileIntervalMs * 2)
            }
          } else {
            quietReconcileTicks = 0
            currentReconcileIntervalMs = baseMs
          }
        }
      }
      scheduleReconcileTick(baseMs, adaptive)
    }, delayMs)
    reconcileTimer.unref?.()
  }
  const resetReconcileBackoff = () => {
    quietReconcileTicks = 0
    if (rt.schedulerReconcileIntervalMs === undefined && currentReconcileIntervalMs > SCHEDULER_RECONCILE_INTERVAL_MS) {
      currentReconcileIntervalMs = SCHEDULER_RECONCILE_INTERVAL_MS
      if (reconcileTimer !== null) scheduleReconcileTick(SCHEDULER_RECONCILE_INTERVAL_MS, true)
    }
  }
  const ensureReconcileTimer = () => {
    if (disposed || reconcileTimer !== null || rt.readOnly?.() !== undefined) return
    const configured = rt.schedulerReconcileIntervalMs
    if (configured === 0) return
    const adaptive = configured === undefined
    const baseMs = Math.max(50, Number(configured) || SCHEDULER_RECONCILE_INTERVAL_MS)
    currentReconcileIntervalMs = baseMs
    quietReconcileTicks = 0
    scheduleReconcileTick(baseMs, adaptive)
  }

  const markBatchPairExchangesDelivered = (work, unreadMessages, sessionId) => {
    if (typeof rt.markPairExchangeDelivered !== 'function' || !Array.isArray(unreadMessages)) return
    for (const msg of unreadMessages) {
      const pe = msg?.payload?.pairExchange
      if (pe && typeof pe.id === 'string' && pe.id !== '' && pe.from && pe.to) {
        void Promise.resolve(rt.markPairExchangeDelivered({
          id: pe.id,
          from: pe.from,
          to: pe.to,
          sessionId,
          work: pe.work ?? (work.kind !== 'foreground' ? work.workId : undefined),
        })).catch(() => {})
      } else if (msg?.kind === 'result' && msg.senderBotId && work?.botId && msg.senderBotId !== work.botId) {
        const replyId = msg.callId ?? msg.payload?.replyTo
        if (typeof replyId === 'string' && replyId !== '') {
          void Promise.resolve(rt.markPairExchangeDelivered({
            id: `reply:${replyId}`,
            from: msg.senderBotId,
            to: work.botId,
            sessionId,
            work: work.workId,
          })).catch(() => {})
        }
      }
    }
  }

  // Reconciles durable pair-ledger `delivered` marks for inbox rows already committed to a
  // DSH Session (`turn/user-message`, `adoptActiveDelivery`, or post-crash D2 recovery).
  const markWorkDeliveredPairs = (workOrId, throughSeq, sessionId, { consumesInbox, exactSeq } = {}) => {
    if (typeof rt.markPairExchangeDelivered !== 'function') return
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!coordDb || coordDb.isClosed?.() || isStopped(coordDb)) return
    const work = typeof workOrId === 'string' ? coordDb.getWork(workOrId) : workOrId
    if (!work) return
    if (consumesInbox === false) return
    const activeDelivery = work.meta?.activeDelivery && typeof work.meta.activeDelivery === 'object'
      ? work.meta.activeDelivery
      : undefined
    const matchesActiveDelivery = typeof work.activeDeliveryKey === 'string'
      && work.activeDeliveryKey !== ''
      && activeDelivery?.idempotencyKey === work.activeDeliveryKey
    if (matchesActiveDelivery && activeDelivery.consumesInbox === false) return
    const resolvedExactSeq = Number.isInteger(exactSeq) && exactSeq > 0
      ? exactSeq
      : (exactSeq === undefined
          && matchesActiveDelivery
          && Number.isInteger(activeDelivery.exactSeq)
          && activeDelivery.exactSeq > 0
          ? activeDelivery.exactSeq
          : null)
    if (resolvedExactSeq !== null) {
      try {
        const rows = coordDb.listInbox(work.workId, { unreadOnly: false, includeNotes: false, limit: 500 })
          .filter(row => row.seq === resolvedExactSeq)
        markBatchPairExchangesDelivered(work, rows, sessionId ?? work.sessionId)
      } catch { /* best-effort */ }
      return
    }
    const bound = Number.isInteger(throughSeq) && throughSeq > 0
      ? throughSeq
      : Math.max(work.lastDeliveredSeq ?? 0, work.claimedInboxSeq ?? 0)
    if (bound <= 0) return
    try {
      const rows = coordDb.listInbox(work.workId, { unreadOnly: false, includeNotes: false, limit: 500 })
        .filter(row => row.seq <= bound)
      markBatchPairExchangesDelivered(work, rows, sessionId ?? work.sessionId)
    } catch { /* best-effort */ }
  }

  async function dispatchClaimedWork(claim, { onError, syncCallerWaiting = false } = {}) {
    const coordDb = rt.coordDb
    const dispatchLease = rt.teamWriteLease?.()
    if (!hasDispatchLease(coordDb, dispatchLease)) return 'stopped'
    const { work, claimToken, claimedRevision, claimedInboxSeq, unreadMessages, notes } = claim
    // Group-relay-managed room_call / room_caller works are orchestrated by `groups.js`, never raw-dispatched.
    if (work.kind === 'room_work' && work.originKind === 'group') {
      coordDb.yieldWork({
        workId: work.workId,
        claimToken,
        nextStatus: 'waiting',
        expectedRevision: claimedRevision,
        expectedInboxSeq: claimedInboxSeq,
        releaseOnConflict: false,
      })
      return 'deferred'
    }
    // Never emit a ghost `(continue work)` turn into a user's foreground chat when no waking inbox message exists.
    if (work.kind === 'foreground' && unreadMessages.length === 0) {
      coordDb.yieldWork({
        workId: work.workId,
        claimToken,
        nextStatus: 'idle',
        expectedRevision: claimedRevision,
        expectedInboxSeq: claimedInboxSeq,
      })
      return 'yielded'
    }
    // Card receipts re-delivered through coordination must run as their own
    // single-message turn ahead of mixed plain batches: DSH ReactLoopInbox
    // claims only one next-turn message per turn, so dispatching a card
    // receipt first with an exact-seq ack ensures it immediately answers a
    // suspended bridged call while leaving earlier/later plain rows unread
    // for the next turn.
    const inboxParts = partitionInboxParts(unreadMessages)
    const isPartialDelivery = inboxParts.length > 1
    const selectedPart = isPartialDelivery
      ? (inboxParts.find(part => part.receipt) ?? inboxParts[0])
      : inboxParts[0]
    const partMessages = selectedPart.messages
    const exactSeq = isPartialDelivery && partMessages.length === 1 && Number.isInteger(partMessages[0]?.seq)
      ? partMessages[0].seq
      : null

    // When delivering a single partitioned receipt ahead of mixed unread rows,
    // read explicit session targeting strictly from `partMessages` so an
    // unselected plain message's older `payload.sessionId` never misroutes it.
    const explicitSessionId = work.kind === 'foreground'
      ? (partMessages.find(m => typeof m.payload?.sessionId === 'string' && m.payload.sessionId !== '')?.payload?.sessionId
        ?? (isPartialDelivery ? undefined : unreadMessages.find(m => typeof m.payload?.sessionId === 'string' && m.payload.sessionId !== '')?.payload?.sessionId))
      : undefined
    const sessionId = explicitSessionId || rt.resolveLogicalSession?.(work.logicalAddress) || work.sessionId
    if (!sessionId) {
      const unresolvableErr = Object.assign(
        new Error(`No active session for ${work.logicalAddress}`),
        { code: 'coordination/unresolvable_address' },
      )
      onError?.(work.workId, unresolvableErr)
      if (work.kind !== 'foreground') {
        const notifyParents = !syncCallerWaiting
        const res = coordDb.settleWork({
          workId: work.workId,
          outcome: 'failed',
          force: true,
          notifyParents,
          summary: unresolvableErr.message,
          error: { code: unresolvableErr.code, message: unresolvableErr.message },
        })
        if (res.settled) {
          emitWorkSettled({ outcome: 'failed', notifyParents, ...res })
          for (const wId of [...(res.wokenParents ?? []), ...(res.wokenAskers ?? [])]) pendingWorkIds.add(wId)
        }
      } else {
        coordDb.yieldWork({ workId: work.workId, claimToken, nextStatus: 'idle', expectedRevision: claimedRevision, expectedInboxSeq: claimedInboxSeq })
      }
      return 'settled'
    }

    // Enforce strict 1:1 active claim mutual exclusion on every session (DSH & local CLI alike),
    // never stealing a session already running a user turn. Folder-level locks are intentionally
    // absent so Bots (including multiple local CLI Bots) can work concurrently in a shared folder;
    // file-level safety belongs to per-file locking and CAS version checks in the filesystem layer.
    const cliCap = rt.localAgentCapability?.(work.botId)
    if (isSessionDispatchBlockedBySwitch(sessionId)) {
      coordDb.requeueInterruptedWork(work.workId, { reason: isSessionSamePartStalled(sessionId) ? 'part_switch_stalled' : 'part_switching' })
      return 'deferred'
    }
    if (pruneStaleActiveClaim(sessionId) !== undefined) {
      coordDb.requeueInterruptedWork(work.workId, { reason: cliCap?.serialPerSession ? 'cli_session_busy' : 'session_busy' })
      return 'deferred'
    }

    if (!explicitSessionId && sessionId !== work.sessionId) {
      coordDb.rebindSession(work.workId, sessionId)
    }

    const throughSeq = exactSeq !== null ? 0 : claimedInboxSeq
    const effectiveClaimedInboxSeq = exactSeq !== null ? (work.lastConsumedSeq ?? 0) : claimedInboxSeq
    const { deliveryKey } = coordDb.beginDeliveryAttempt({
      workId: work.workId,
      claimToken,
      throughSeq,
      ...(exactSeq !== null ? { exactSeq } : {}),
      sessionId,
    })

    const claimRecord = {
      workId: work.workId,
      claimToken,
      claimedRevision,
      claimedInboxSeq: effectiveClaimedInboxSeq,
      deliveryKey,
      throughSeq,
      exactSeq,
      logicalAddress: work.logicalAddress,
    }
    activeClaims.set(sessionId, claimRecord)
    activeWorkClaims.set(work.workId, sessionId)

    let enqueued = false
    let sendAttempted = false
    try {
      await boundedDispatchStage(
        Promise.resolve().then(() => rt.ensureCapabilities?.(sessionId, { activationTimeoutMs: activationTimeoutMs(), activationCancelTimeoutMs: activationCancelTimeoutMs() })),
        'capability check',
        sessionId,
        capabilityCheckTimeoutMs(),
      )
      if (!hasDispatchLease(coordDb, dispatchLease)) {
        releaseClaimRecord(sessionId, claimRecord)
        return 'stopped'
      }
      const agent = await boundedDispatchStage(
        Promise.resolve().then(() => rt.resolveAgent(sessionId, { activationTimeoutMs: activationTimeoutMs(), activationCancelTimeoutMs: activationCancelTimeoutMs() })),
        'session activation',
        sessionId,
        activationTimeoutMs(),
      )
      if (!hasDispatchLease(coordDb, dispatchLease)) {
        releaseClaimRecord(sessionId, claimRecord)
        return 'stopped'
      }
      const caps = dshCapabilities(agent)

      if (caps.zeroWakeNote && typeof agent.appendNote === 'function') {
        const claimedNotes = notes.map(note => ({ work, workId: work.workId, note }))
        const sessionNotes = !coordDb.isClosed()
          ? collectUnreadNotesForSession(coordDb, sessionId, { hintWorkId: work.workId })
          : []
        if (sessionNotes.length > 0 || claimedNotes.length > 0) {
          const committedCandidates = []
          appendStoredNotesToAgent(
            agent,
            sessionNotes.length > 0 ? [...sessionNotes, ...claimedNotes] : claimedNotes,
            { sessionId, committedCandidates },
          )
          if (committedCandidates.length > 0) {
            await ackCommittedNotesAfterPersist(sessionId, agent, committedCandidates, { coordDb, dispatchLease })
          }
        }
      }

      // Collect attachments strictly from the part being delivered so plain-message
      // images/files never leak onto a secret card receipt (which would disqualify
      // the receipt from card-answer folding).
      const buildPartMessage = (part) => {
        const msgs = part.messages
        const body = formatInboxBatch(work, msgs)
        const partImages = msgs.flatMap(m => (Array.isArray(m.payload?.images) ? m.payload.images : []))
        const partFiles = msgs.flatMap(m => [
          ...(Array.isArray(m.payload?.files) ? m.payload.files : []),
          ...(Array.isArray(m.payload?.workMeta?.files) && !Array.isArray(m.payload?.files) ? m.payload.workMeta.files : []),
        ])
        const lastMsg = msgs.at(-1)
        const msgPayload = lastMsg?.payload ?? {}
        const extraSource = msgPayload.source && typeof msgPayload.source === 'object' ? msgPayload.source : {}
        const resolvedRole = msgPayload.role
          ?? msgPayload.callMeta?.role
          ?? msgPayload.workMeta?.role
          ?? (lastMsg?.kind === 'ask' ? 'ask_back' : lastMsg?.kind === 'answer' ? 'answer' : lastMsg?.kind === 'result' ? 'reply' : 'request')
        const resolvedRoomId = msgPayload.roomId ?? msgPayload.workMeta?.roomId ?? work.roomId
        const resolvedImOrigin = msgPayload.imOrigin ?? msgPayload.workMeta?.imOrigin ?? work.imOrigin
        const resolvedWorkRef = msgPayload.workRef ?? msgPayload.source?.workRef ?? work.workRef
        const resolvedReplyTo = msgPayload.replyTo ?? msgPayload.source?.replyTo
        const resolvedSenderName = msgPayload.senderName ?? msgPayload.source?.senderName ?? rt.botOf?.(lastMsg?.senderBotId)?.name
        const resolvedLength = typeof msgPayload.length === 'number'
          ? msgPayload.length
          : (typeof msgPayload.workMeta?.length === 'number' ? msgPayload.workMeta.length : undefined)
        const resolvedDisplayLength = typeof msgPayload.displayLength === 'number'
          ? msgPayload.displayLength
          : (typeof msgPayload.workMeta?.displayLength === 'number' ? msgPayload.workMeta.displayLength : undefined)
        const resolvedWorkField = work.kind !== 'foreground'
          ? work.workId
          : (typeof msgPayload.work === 'string' && !msgPayload.work.startsWith('fg:') ? msgPayload.work : undefined)
        const exchangeId = msgPayload.exchangeId ?? deliveryKey
        const resolvedCallId = typeof msgPayload.callId === 'string' && msgPayload.callId !== '' ? msgPayload.callId : undefined
        const resolvedRootCallId = typeof msgPayload.rootCallId === 'string' && msgPayload.rootCallId !== '' ? msgPayload.rootCallId : undefined
        return createUserMessage({
          content: [
            { type: 'text', text: body || '(continue work)' },
            ...partImages.map(attachment => ({ type: 'image', attachment })),
            ...partFiles.map(attachment => ({ type: 'file', attachment })),
          ],
          source: {
            ...extraSource,
            kind: SOURCE_KIND,
            form: 'relay',
            role: resolvedRole,
            exchangeId,
            transferId: msgPayload.transferId ?? extraSource.transferId ?? deliveryKey,
            idempotencyKey: deliveryKey,
            coordWorkId: work.workId,
            ...(exactSeq !== null ? { coordExactSeq: exactSeq } : { coordThroughSeq: throughSeq }),
            coordRevision: claimedRevision,
            coordClaimToken: claimToken,
            coordDeliveryKey: deliveryKey,
            ...(resolvedCallId !== undefined ? { callId: resolvedCallId } : {}),
            ...(resolvedRootCallId !== undefined ? { rootCallId: resolvedRootCallId } : {}),
            ...(resolvedWorkField ? { work: resolvedWorkField } : {}),
            ...(resolvedRoomId ? { roomId: resolvedRoomId } : {}),
            ...(resolvedWorkRef ? { workRef: resolvedWorkRef } : {}),
            ...(resolvedReplyTo ? { replyTo: resolvedReplyTo } : {}),
            ...(resolvedSenderName ? { senderName: resolvedSenderName } : {}),
            ...(resolvedImOrigin ? { imOrigin: resolvedImOrigin } : {}),
            ...(resolvedLength !== undefined ? { length: resolvedLength } : {}),
            ...(resolvedDisplayLength !== undefined ? { displayLength: resolvedDisplayLength } : {}),
            ...(lastMsg?.senderBotId ? { senderSessionId: lastMsg.senderBotId } : {}),
          },
        })
      }
      const partMessage = buildPartMessage(selectedPart)
      const useSteer = (partMessages.at(-1)?.payload ?? {}).steer === true && cliCap?.supportsSteer !== false

      const latestBeforeSend = coordDb.getWork(work.workId)
      const stillOwnsClaim = latestBeforeSend?.status === 'running'
        && latestBeforeSend.claimToken === claimToken
        && latestBeforeSend.activeDeliveryKey === deliveryKey
      const stillValid = stillOwnsClaim && latestBeforeSend.sessionId === sessionId
      if (!stillValid) {
        releaseClaimRecord(sessionId, claimRecord)
        if (stillOwnsClaim && !isStopped(coordDb)) {
          // Session was rebound (e.g. foreground part rollover) while awaiting `resolveAgent`,
          // before anything was sent: release our SQLite claim and requeue for the new session.
          try {
            coordDb.transaction(() => {
              const current = coordDb.getWork(work.workId)
              if (current?.status === 'running' && current.claimToken === claimToken && current.activeDeliveryKey === deliveryKey && current.sessionId !== sessionId) {
                coordDb.reconcileDeliveryStatus({ workId: work.workId, deliveryStatus: { status: 'not_found' } })
              }
            })
          } catch {}
        }
        return latestBeforeSend === undefined || ['done', 'failed', 'stopped'].includes(latestBeforeSend.status) ? 'stopped' : 'deferred'
      }

      if (!hasDispatchLease(coordDb, dispatchLease)) {
        releaseClaimRecord(sessionId, claimRecord)
        return 'stopped'
      }
      sendAttempted = true
      if (useSteer && typeof agent.steer === 'function') {
        agent.steer(partMessage, { idempotencyKey: deliveryKey })
      } else {
        agent.followup(partMessage, { idempotencyKey: deliveryKey })
      }
      enqueued = true
      await boundedDispatchStage(
        Promise.resolve().then(() => ctx.sessions?.flush?.(agent.session)),
        'session flush',
        sessionId,
        flushTimeoutMs(),
      )
      if (!hasDispatchLease(coordDb, dispatchLease)) {
        releaseClaimRecord(sessionId, claimRecord)
        return 'stopped'
      }
      markBatchPairExchangesDelivered(work, partMessages, sessionId)
      return 'dispatched'
    } catch (error) {
      if (enqueued) {
        if (!hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(error)) {
          releaseClaimRecord(sessionId, claimRecord)
          return 'stopped'
        }
        // Message was already enqueued into DSH live inbox before flush threw:
        // keep activeClaims & coordDb delivery intact (never drop or double-deliver).
        markBatchPairExchangesDelivered(work, partMessages, sessionId)
        if (error && typeof error === 'object') error.delivered = true
        rt.warn?.('ds-bot: post-enqueue flush for work %s on %s failed: %s', work.workId, sessionId, error?.message ?? error)
        onError?.(work.workId, error)
        return 'dispatched'
      }
      if (sendAttempted && error && typeof error === 'object') error.sendAttempted = true
      releaseClaimRecord(sessionId, claimRecord)
      if (!hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(error)) {
        return 'stopped'
      }
      rt.warn?.('ds-bot: dispatching work %s to %s failed: %s', work.workId, sessionId, error?.message ?? error)
      onError?.(work.workId, error)

      if (work.kind !== 'foreground' && (isNotFoundSessionError(error) || error?.code === 'bot/unknown')) {
        if (!hasDispatchLease(coordDb, dispatchLease)) return 'stopped'
        const notifyParents = !syncCallerWaiting
        let res
        try {
          res = coordDb.settleWork({
            workId: work.workId,
            outcome: 'failed',
            force: true,
            notifyParents,
            summary: String(error?.message ?? error),
            error: { code: error.code, message: error.message },
          })
        } catch (settleError) {
          if (isStopped(coordDb) || isWriteLeaseLossError(settleError)) return 'stopped'
          throw settleError
        }
        if (res.settled) {
          emitWorkSettled({ outcome: 'failed', notifyParents, ...res })
          for (const wId of [...(res.wokenParents ?? []), ...(res.wokenAskers ?? [])]) pendingWorkIds.add(wId)
        }
        return 'failed'
      }

      const matchesOriginalDelivery = (current) => current !== undefined
        && current.status === 'running'
        && current.claimToken === claimToken
        && current.activeDeliveryKey === deliveryKey
        && current.sessionId === sessionId

      let status
      try {
        status = sendAttempted !== true
          ? { status: 'not_found' }
          : await queryDeliveryStatusCancellable(sessionId, { idempotencyKey: deliveryKey }, activationTimeoutMs())
      } catch (statusError) {
        if (!hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(statusError)) return 'stopped'
        rt.warn?.('ds-bot: delivery status check after dispatch error for %s failed: %s', work.workId, statusError?.message ?? statusError)
        let pauseResult
        try {
          pauseResult = coordDb.transaction(() => {
            if (!matchesOriginalDelivery(coordDb.getWork(work.workId))) return undefined
            return coordDb.pauseWork(work.workId, {
              status: 'needs_verification',
              reason: 'delivery_status_unreadable',
              detail: {
                sessionId,
                deliveryKey,
                dispatchError: String(error?.message ?? error),
                statusError: String(statusError?.message ?? statusError),
              },
            })
          })
        } catch (pauseError) {
          if (isStopped(coordDb) || isWriteLeaseLossError(pauseError)) return 'stopped'
          throw pauseError
        }
        return pauseResult === undefined ? 'reconciled' : 'paused'
      }

      if (!hasDispatchLease(coordDb, dispatchLease)) return 'stopped'
      if (!matchesOriginalDelivery(coordDb.getWork(work.workId))) return 'reconciled'
      if (status.status === 'running' || status.status === 'queued') {
        activeClaims.set(sessionId, claimRecord)
        activeWorkClaims.set(work.workId, sessionId)
        markBatchPairExchangesDelivered(work, partMessages, sessionId)
        if (error && typeof error === 'object') {
          error.delivered = true
          error.adoptedLive = true
        }
      } else {
        try {
          coordDb.transaction(() => {
            if (!matchesOriginalDelivery(coordDb.getWork(work.workId))) return { action: 'stale_snapshot' }
            return coordDb.reconcileDeliveryStatus({
              workId: work.workId,
              deliveryStatus: status,
              expectedClaimToken: claimToken,
              expectedDeliveryKey: deliveryKey,
            })
          })
        } catch (reconcileError) {
          if (isStopped(coordDb) || isWriteLeaseLossError(reconcileError)) return 'stopped'
          throw reconcileError
        }
      }
      return 'reconciled'
    }
  }

  const dispatchErrorListeners = new Map()

  function kickScheduler({ botId, workId, throwOnError = false, suppressParentNotify = true } = {}) {
    if (disposed || rt.readOnly?.() !== undefined) return Promise.resolve()
    let coordDb
    try {
      coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    } catch (error) {
      if (isWriteLeaseLossError(error)) return Promise.resolve()
      throw error
    }
    if (isStopped(coordDb)) return Promise.resolve()
    restoreTransientRetries()
    resetReconcileBackoff()
    ensureReconcileTimer()

    if (typeof workId === 'string' && workId !== '') pendingWorkIds.add(workId)
    else if (typeof botId === 'string' && botId !== '') pendingBotIds.add(botId)
    else pendingPumpAll = true

    let capturedError
    let listenerEntry
    if (throwOnError && typeof workId === 'string' && workId !== '') {
      listenerEntry = { fn: (err) => { capturedError = err }, suppressParentNotify: suppressParentNotify !== false }
      let set = dispatchErrorListeners.get(workId)
      if (set === undefined) dispatchErrorListeners.set(workId, set = new Set())
      set.add(listenerEntry)
    }

    if (pumping === null) {
      pumping = (async () => {
        let madeProgress = false
        try {
          while (!disposed && (pendingPumpAll || pendingWorkIds.size > 0 || pendingBotIds.size > 0)) {
            // Direct user-card continuations are user input, not synthetic `(continue work)`
            // batches: pump them through the same session-claim arbitration before ready work.
            await scanPendingDirectContinuations()
            const runAll = pendingPumpAll
            const runWorkIds = [...pendingWorkIds]
            const runBotIds = [...pendingBotIds]
            pendingPumpAll = false
            pendingWorkIds.clear()
            pendingBotIds.clear()

            const deferredWorkIds = new Set()
            const maxBatch = 64
            let dispatched = 0

            const notifyError = (failedWorkId, err) => {
              const listeners = dispatchErrorListeners.get(failedWorkId)
              if (listeners === undefined) return
              for (const entry of listeners) entry.fn(err)
            }

            const claimAndDispatch = async (filter) => {
              try {
                if (rt.readOnly?.() !== undefined || isStopped(rt.coordDb)) return false
                const claim = rt.coordDb.claimReady({
                  ...filter,
                  excludeWorkIds: deferredWorkIds,
                  excludeSessionIds: collectBusySessions(),
                  candidateFilter: (candidate) => {
                    if (rt.startupDispatchHoldReason?.(candidate) !== undefined) return false
                    if (pendingContinuationRebinds.has(candidate?.workId)) return false
                    const resolvedSid = candidate?.logicalAddress ? rt.resolveLogicalSession?.(candidate.logicalAddress) : undefined
                    const targetSid = resolvedSid ?? candidate?.sessionId
                    if (isSessionDispatchBlockedBySwitch(targetSid)) return false
                    return true
                  },
                })
                if (!claim) return false
                beginWorkDispatch(claim.work.workId)
                let outcome
                try {
                  const listeners = dispatchErrorListeners.get(claim.work.workId)
                  const syncCallerWaiting = listeners !== undefined && [...listeners].some(entry => entry.suppressParentNotify)
                  outcome = await dispatchClaimedWork(claim, {
                    onError: notifyError,
                    syncCallerWaiting,
                  })
                } finally {
                  endWorkDispatch(claim.work.workId)
                }
                if (outcome === 'stopped') return false
                if (outcome === 'deferred' || outcome === 'reconciled') deferredWorkIds.add(claim.work.workId)
                if (outcome === 'dispatched' || outcome === 'settled' || outcome === 'yielded') madeProgress = true
                dispatched += 1
                return true
              } catch (error) {
                if (disposed || isWriteLeaseLossError(error)) return false
                throw error
              }
            }

            for (const targetWorkId of runWorkIds) {
              if (dispatched >= maxBatch) break
              await claimAndDispatch({ workId: targetWorkId })
            }
            if (!runAll) {
              for (const targetBotId of runBotIds) {
                while (dispatched < maxBatch) {
                  const more = await claimAndDispatch({ botId: targetBotId })
                  if (!more) break
                }
              }
            } else {
              while (dispatched < maxBatch) {
                const more = await claimAndDispatch({})
                if (!more) break
              }
            }
          }
        } catch (error) {
          if (!isWriteLeaseLossError(error)) throw error
        } finally {
          pumping = null
          void scanPendingDirectContinuations()
          scheduleRetryIfReady({ madeProgress })
        }
      })()
    }

    if (!listenerEntry) return pumping
    return pumping.finally(() => {
      const set = dispatchErrorListeners.get(workId)
      set?.delete(listenerEntry)
      if (set?.size === 0) dispatchErrorListeners.delete(workId)
    }).then(() => {
      if (capturedError !== undefined) throw capturedError
    })
  }

  // Normalized turn lifecycle handler invoked by `turns.js`.
  function notifyTurnLifecycle(event) {
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!coordDb || coordDb.readonly || coordDb.isClosed()) return
    hookCoordDbTimerCleanup(coordDb)
    const sessionId = event?.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') return
    resetReconcileBackoff()
    ensureReconcileTimer()

    if (event.type === 'turn/user-message') {
      const src = event.source
      recordTurnDeliveryEvidence(sessionId, event.turn, src)
      const directClaim = adoptDirectContinuation(sessionId, src)
      if (directClaim !== undefined && Number.isInteger(event.turn)) {
        try { coordDb.recordActiveTurn(directClaim.workId, event.turn, { claimToken: directClaim.claimToken }) } catch {}
      }
      if (src?.coordDirectContinuation === true && typeof src.coordWorkId === 'string' && typeof src.idempotencyKey === 'string') {
        retirePendingContinuationAfterFlush(coordDb, sessionId, src)
      }
      retireCommittedNoteCopiesAfterFlush(coordDb, sessionId, src)
      if (src?.coordWorkId && Number.isInteger(src.coordExactSeq)) {
        // Single-row exact direct-message ack (e.g. `deliverToTask` follow-up):
        // NEVER marks earlier unread `result`/`answer`/`note` messages read.
        try { coordDb.ackInboxSeq(src.coordWorkId, src.coordExactSeq, { turn: event.turn }) } catch {}
        markWorkDeliveredPairs(src.coordWorkId, 0, sessionId, { exactSeq: src.coordExactSeq })
      }
      if (src?.coordWorkId && Number.isInteger(src.coordThroughSeq)) {
        const ackWork = coordDb.getWork(src.coordWorkId)
        const nonForegroundTarget = ackWork?.kind === 'foreground'
          && typeof rt.chatOf === 'function'
          && rt.chatOf(ackWork.botId) !== sessionId
          && threadOfPart(rt.botOf?.(ackWork.botId), sessionId)?.thread !== 'current'
        // Waking batches never carry `note` rows (notes are delivered and acked individually
        // after their own durable persistence checkpoint), so always exclude notes here.
        try {
          coordDb.ackInbox(
            src.coordWorkId,
            src.coordThroughSeq,
            nonForegroundTarget ? { includeNotes: false } : { turn: event.turn, includeNotes: false },
          )
        } catch {}
        markWorkDeliveredPairs(src.coordWorkId, src.coordThroughSeq, sessionId)
      }
      const pendingAck = pendingFallbackNoteAcks.get(sessionId)
      if (pendingAck && src?.coordNoteSeq !== undefined && Array.isArray(pendingAck.entries)) {
        const remaining = pendingAck.entries.filter(e => !(e.workId === src.coordWorkId && e.seq === src.coordNoteSeq))
        if (remaining.length === 0) pendingFallbackNoteAcks.delete(sessionId)
        else pendingAck.entries = remaining
      }
      return
    }

    if (event.type === 'turn/started') {
      // A new turn has started on this session, so any leftover fallback yield marker from
      // an earlier turn (e.g. steer-cut or missed turn/end after `ask_back`) is stale and
      // must never cause this turn to exit early or falsely yield to `idle` (#2947).
      fallbackYieldedSessions.delete(sessionId)
      if (Number.isInteger(event.turn)) {
        const prev = latestObservedTurn.get(sessionId)
        if (prev === undefined || event.turn >= prev.turn) {
          latestObservedTurn.set(sessionId, { turn: event.turn, active: true })
        }
      }
      // A session runs exactly one turn at a time, so a new turn/start proves every earlier
      // turn is over — even when its terminal lifecycle event never arrived (steer-cut turns
      // skip it in turns.js). Any delivery evidence still bound to those earlier turns is
      // stale: clear it NOW so it can never grant ownership or cancellation authority over
      // the NEW turn (e.g. a native user turn B after a steer-cut turn A).
      const staleEvidence = turnDeliveryEvidence.get(sessionId)
      if (staleEvidence !== undefined) {
        for (const evidenceTurn of staleEvidence.keys()) {
          if (evidenceTurn !== event.turn) staleEvidence.delete(evidenceTurn)
        }
        if (staleEvidence.size === 0) turnDeliveryEvidence.delete(sessionId)
      }
      const staleObserved = turnObservedUserMessages.get(sessionId)
      if (staleObserved !== undefined) {
        for (const observedTurn of staleObserved) {
          if (observedTurn !== event.turn) staleObserved.delete(observedTurn)
        }
        if (staleObserved.size === 0) turnObservedUserMessages.delete(sessionId)
      }
      // Record active_turn only — NEVER mark inbox rows read before `user/message` commits!
      const active = activeClaims.get(sessionId)
      if (active && Number.isInteger(event.turn)) {
        try { coordDb.recordActiveTurn(active.workId, event.turn, { claimToken: active.claimToken }) } catch {}
      }
      return
    }

    if (event.type === 'turn/ended' || event.type === 'turn/yielded' || event.type === 'turn/failed' || event.type === 'turn/aborted') {
      clearPreStepAcceptedContinuations(sessionId)
      if (Number.isInteger(event.turn)) {
        const prev = latestObservedTurn.get(sessionId)
        if (prev === undefined || event.turn >= prev.turn) {
          latestObservedTurn.set(sessionId, { turn: event.turn, active: false })
        }
      }
      const fallbackYield = fallbackYieldedSessions.get(sessionId)
      if (fallbackYield !== undefined) {
        fallbackYieldedSessions.delete(sessionId)
        if (Number.isInteger(event.turn)) recentFallbackYieldTurns.set(sessionId, event.turn)
      }
      pendingFallbackNoteAcks.delete(sessionId)

      // Snapshot this turn's committed delivery evidence, then clear it: the turn is over, so
      // its evidence must never grant ownership or cancellation authority for LATER turns.
      // The snapshot still answers ownership questions ABOUT this turn below.
      const turnEvidence = turnDeliveryEvidence.get(sessionId)?.get(event.turn)
      const turnHadObservedUserMessage = Number.isInteger(event.turn)
        && turnObservedUserMessages.get(sessionId)?.has(event.turn) === true
      clearTurnDeliveryEvidence(sessionId, event.turn)

      const initialActive = pruneStaleActiveClaim(sessionId, { turnEnded: true })
      let active = initialActive
      if (active) {
        const exact = exactTurnDeliveryEvidence(sessionId, event, active.deliveryKey, turnEvidence)
        // `info` is the message that OPENED this turn (never a steered/joined one): when it
        // names this exact coordDb work AND matches its claim generation (`coordClaimToken` /
        // `coordDeliveryKey`), the turn belongs to this claim. A delayed stale retry from an
        // earlier claim generation of the same work must never settle the replacement claim.
        const openedForWork = infoMatchesClaim(event.info, active)
        if (!exact && !openedForWork) {
          const turnCommittedAny = event.hadUserMessage === true
            || (turnEvidence !== undefined && turnEvidence.size > 0)
            || turnHadObservedUserMessage
          const deliveryStillParked = isDeliveryQueuedInLiveInbox(sessionId, active)
          if (!turnCommittedAny && !deliveryStillParked) {
            // This turn never committed any user/message, carries zero exact delivery evidence,
            // and the active delivery is no longer queued in the live inbox: release the claim
            // immediately so it cannot corrupt `recordActiveTurn` or grant false cancellation
            // authority over a newer unrelated turn on this session.
            releaseClaimRecord(sessionId, active)
          }
          if (event.type === 'turn/failed' && !turnCommittedAny && !deliveryStillParked && event.verifiedDeliveryKey === undefined) {
            // A pre-commit failure carries no user/message evidence yet. Prove ownership from D2
            // before attributing it; an unrelated user turn on the same session must never settle this work.
            const activeSnapshot = active
            const verifyPromise = (async () => {
              let status
              try {
                status = await queryDeliveryStatusCancellable(sessionId, { idempotencyKey: activeSnapshot.deliveryKey }, activationTimeoutMs())
              } catch (error) {
                if (!disposed) rt.warn?.('ds-bot: delivery ownership check for work %s failed: %s', activeSnapshot.workId, error?.message ?? error)
                return
              }
              // The live claim was already released above: session claims are strictly 1:1, so the entry
              // can only still be `activeSnapshot` (legacy replay) or `undefined` (released). Anything
              // else means another work now owns this session and settlement must not proceed.
              const currentClaim = activeClaims.get(sessionId)
              if (disposed || (currentClaim !== activeSnapshot && currentClaim !== undefined)) return
              const latestDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
              if (isStopped(latestDb)) return
              if (!activeClaimOwnsWork(latestDb, activeSnapshot)) {
                releaseClaimRecord(sessionId, activeSnapshot)
                return
              }
              const ownsTurn = status?.turn === event.turn && status?.status !== 'not_found' && status?.status !== 'queued'
              if (ownsTurn) {
                notifyTurnLifecycle({
                  ...event,
                  verifiedDeliveryKey: activeSnapshot.deliveryKey,
                  verifiedWorkId: activeSnapshot.workId,
                  verifiedThroughSeq: activeSnapshot.throughSeq,
                  verifiedConsumed: status?.consumed === true,
                  toolCount: event.toolCount ?? status.toolCalls ?? (status?.consumed === false ? 0 : undefined),
                })
              } else if (!BLOCKING_CODES.has(event.failure?.code)) {
                scheduleRetryIfReady()
              }
              // D2 `not_found` is absence of evidence, not proof that this failed turn carried the work.
            })().finally(() => {
              if (pendingTurnVerifications.get(activeSnapshot.workId) === verifyPromise) {
                pendingTurnVerifications.delete(activeSnapshot.workId)
              }
            })
            pendingTurnVerifications.set(activeSnapshot.workId, verifyPromise)
            return
          }
          // Never infer ownership merely from an active claim on the same session,
          // but keep ready/deferred works driven once an unrelated turn completes (#2694).
          if (event.type !== 'turn/failed' || !BLOCKING_CODES.has(event.failure?.code)) {
            scheduleRetryIfReady()
          }
          return
        }
        if (event.info !== undefined && event.info.coordWorkId !== undefined) {
          if (!infoMatchesClaim(event.info, active)) {
            // An unrelated coordDb work's turn (or a stale claim generation of the same work)
            // ended on this session: do not settle `active`.
            active = undefined
          }
        } else if (!exact && event.verifiedDeliveryKey === undefined) {
          // The turn was opened by a user message or a direct non-coordDb relay (`info`
          // undefined / without coordWorkId) and this delivery was not provably its input:
          // it never carries this work's answer.
          if (event.type !== 'turn/failed' || !BLOCKING_CODES.has(event.failure?.code)) {
            scheduleRetryIfReady()
          }
          return
        } else if (event.isUserTurn === true && event.verifiedDeliveryKey === undefined) {
          // A user-opened turn. The work's delivery may have been steered in mid-turn and
          // even committed (`exact`), but this turn's answer belongs to the user's message:
          // the joined request is re-asked in a turn of its own (`turns.js` deferred
          // handback), and only that dedicated turn may settle the work. The live claim
          // deliberately survives so the session stays claimed until then.
          if (event.type !== 'turn/failed' || !BLOCKING_CODES.has(event.failure?.code)) {
            scheduleRetryIfReady()
          }
          return
        }
      }
      if (!active) {
        const infoWorkId = event.info?.coordWorkId !== undefined
          ? (rt.workOf?.(event.info) ?? event.info.coordWorkId)
          : (typeof event.verifiedWorkId === 'string' ? event.verifiedWorkId : undefined)
        const dbWork = infoWorkId !== undefined ? coordDb.getWork(infoWorkId) : undefined
        // D2-verified ownership re-entry (`verifiedWorkId`) is proof by construction, so it
        // bypasses the heuristic kind/origin exclusions (including `foreground` works) that
        // only guard weakly-inferred works.
        const verified = typeof event.verifiedWorkId === 'string' && event.verifiedWorkId === infoWorkId
        const rejectedLiveClaim = initialActive !== undefined && dbWork !== undefined && initialActive.workId === dbWork.workId
        // Allowlist restart-hydration fallback: when `event.info` carries claim evidence,
        // it may settle `dbWork` ONLY if it matches the currently running claim OR (for
        // non-retried original turns) matches the exact `meta.requeuedClaim` allowlisted by
        // startup recovery. Manual pause/resume revokes `requeuedClaim`, so pre-pause turns
        // and stale retries can never force-settle a `queued` work across any number of cycles.
        const hasClaimEvidenceOnInfo = (typeof event.info?.coordClaimToken === 'string' && event.info.coordClaimToken !== '')
          || (typeof event.info?.coordDeliveryKey === 'string' && event.info.coordDeliveryKey !== '')
        const matchesRunningClaim = dbWork?.status === 'running'
          && (typeof event.info?.coordClaimToken !== 'string' || event.info.coordClaimToken === '' || dbWork.claimToken === event.info.coordClaimToken)
          && (typeof event.info?.coordDeliveryKey !== 'string' || event.info.coordDeliveryKey === '' || dbWork.activeDeliveryKey === event.info.coordDeliveryKey)
        const requeuedClaim = dbWork?.meta?.requeuedClaim && typeof dbWork.meta.requeuedClaim === 'object'
          ? dbWork.meta.requeuedClaim
          : undefined
        const matchesRequeuedClaim = event.info?.retried !== true
          && dbWork?.status === 'queued'
          && requeuedClaim !== undefined
          && (typeof event.info?.coordClaimToken !== 'string' || event.info.coordClaimToken === '' || requeuedClaim.claimToken === event.info.coordClaimToken)
          && (typeof event.info?.coordDeliveryKey !== 'string' || event.info.coordDeliveryKey === '' || requeuedClaim.deliveryKey === event.info.coordDeliveryKey)
        const infoMatchesDbWork = dbWork !== undefined
          && infoMatchesClaim(event.info, { workId: dbWork.workId, claimToken: dbWork.claimToken, deliveryKey: dbWork.activeDeliveryKey })
          && (!hasClaimEvidenceOnInfo || matchesRunningClaim || matchesRequeuedClaim)
        if (dbWork
          && !rejectedLiveClaim
          && (verified || (dbWork.kind !== 'foreground' && dbWork.kind !== 'room_work' && !(dbWork.kind === 'task' && dbWork.originKind !== 'bot')))
          && !['done', 'failed', 'stopped', 'paused', 'needs_verification'].includes(dbWork.status)
          && (exactTurnDeliveryEvidence(sessionId, event, dbWork.activeDeliveryKey, turnEvidence)
            || infoMatchesDbWork)) {
          // Turn carrying the work's input completed after a restart/reload before
          // `activeClaims` was hydrated. `info` naming this exact work is proof on its own:
          // it is the message that opened the turn, and the work may have been requeued in
          // the meantime (clearing its durable key) by a sweep that falsely found no delivery.
          const infoExactSeq = Number.isInteger(event.info?.coordExactSeq) && !Number.isInteger(event.info?.coordThroughSeq)
            ? event.info.coordExactSeq
            : null
          const resolvedClaimedRevision = matchesRequeuedClaim && Number.isInteger(requeuedClaim?.claimedRevision)
            ? requeuedClaim.claimedRevision
            : (dbWork.claimedRevision ?? dbWork.revision)
          const resolvedClaimedInboxSeq = infoExactSeq !== null
            ? (dbWork.lastConsumedSeq ?? 0)
            : (matchesRequeuedClaim && Number.isInteger(requeuedClaim?.claimedInboxSeq)
                ? requeuedClaim.claimedInboxSeq
                : (dbWork.claimedInboxSeq ?? dbWork.lastDeliveredSeq ?? 0))
          active = {
            workId: dbWork.workId,
            claimToken: dbWork.claimToken,
            claimedRevision: resolvedClaimedRevision,
            claimedInboxSeq: resolvedClaimedInboxSeq,
            deliveryKey: dbWork.activeDeliveryKey,
            throughSeq: infoExactSeq !== null ? 0 : (event.verifiedThroughSeq ?? event.info?.coordThroughSeq ?? resolvedClaimedInboxSeq),
            exactSeq: infoExactSeq,
            logicalAddress: dbWork.logicalAddress,
            forceSettle: true,
            forceSettleStatus: dbWork.status,
            forceSettlePauseCount: Number.isInteger(dbWork.meta?.pauseCount) ? dbWork.meta.pauseCount : 0,
            ...(matchesRequeuedClaim && requeuedClaim !== undefined
              ? {
                  requeuedClaimSnapshot: {
                    claimToken: requeuedClaim.claimToken,
                    deliveryKey: requeuedClaim.deliveryKey,
                    claimedRevision: resolvedClaimedRevision,
                    claimedInboxSeq: resolvedClaimedInboxSeq,
                  },
                }
              : {}),
          }
        }
      }
      if (!active) {
        // Late reply for an abandoned coordDb work whose active claim was already cleared:
        // deliver `[Late answer: ...]` back to the caller via `answerSender` if it finished cleanly.
        const infoWorkId = event.type === 'turn/ended' && event.info?.coordWorkId !== undefined
          ? rt.workOf?.(event.info)
          : undefined
        if (infoWorkId !== undefined && rt.closedWorkOf?.(infoWorkId)?.status === 'abandoned') {
          const asker = rt.workAsker?.(infoWorkId)
          const senderName = rt.botOf?.(rt.selfOf?.(sessionId))?.name ?? 'The other Bot'
          const replyBody = rt.answerText?.(infoWorkId, event.text ?? '', senderName) ?? (event.text ?? '')
          if (asker?.senderSessionId !== undefined && replyBody !== '') {
            if (replyBody.length > MESSAGE_INLINE_MAX && typeof rt.attachLong === 'function') {
              void rt.attachLong(replyBody, `Answer from ${senderName}.txt`)
                .then(long => answerSender(rt, sessionId, asker, replyBody, long))
                .catch(error => rt.warn?.('ds-bot: late answer from %s not sent: %s', senderName, error))
            } else {
              answerSender(rt, sessionId, asker, replyBody)
            }
          }
        }
        // Any non-coordDb turn (e.g. a user turn) ending frees the session for queued works.
        if (event.type !== 'turn/failed' || !BLOCKING_CODES.has(event.failure?.code)) {
          queueMicrotask(() => void kickScheduler())
        }
        return
      }
      clearTurnDeliveryEvidence(sessionId, event.turn)
      activeClaims.delete(sessionId)
      if (activeWorkClaims.get(active.workId) === sessionId) activeWorkClaims.delete(active.workId)
      retryHeldAdoptions(sessionId)
      void scanPendingDirectContinuations()

      const work = coordDb.getWork(active.workId)
      if (!work) return
      if (event.type === 'turn/aborted' && event.cancelCause === 'disposed') {
        return
      }
      // If a running work was paused/held while its DSH turn was in flight, releasing the
      // session claim above is all that is needed; do not overwrite the pause state.
      if (work.status === 'paused' || work.status === 'needs_verification') {
        queueMicrotask(() => void kickScheduler())
        return
      }
      // Restart/reload recovery actives (`forceSettle`) carry the work's own durable snapshot,
      // not a live claim: the durable row may already have been requeued (claim token and
      // delivery key cleared) by a sweep that found no delivery evidence. The turn still
      // provably carried this work's input, so the settlement must not be dropped —
      // only the terminal check matters. Live-claim actives keep the strict gate.
      if (!active.forceSettle && !activeClaimOwnsWork(coordDb, active, work)) {
        if (event.type !== 'turn/failed' || !BLOCKING_CODES.has(event.failure?.code)) {
          queueMicrotask(() => void kickScheduler())
        }
        return
      }
      const isYielded = event.type === 'turn/yielded' || fallbackYield !== undefined || event.reasonKind === 'yielded'
      const deliveryCommitted = event.hadUserMessage === true
        || event.verifiedConsumed === true
        || sourceClaimsDeliveryKey(event.info, active.deliveryKey)
        || sourceClaimsDeliveryKey(event.source, active.deliveryKey)
        || turnEvidence?.has(active.deliveryKey) === true
        || infoMatchesClaim(event.info, active)
      if (event.type === 'turn/ended' || event.type === 'turn/yielded') resetTransientRetryCount(coordDb, active.workId)

      const buildResultMeta = (outcome, bodyText, failure, long, targetWork = work) => (
        buildTerminalResultMeta(coordDb, targetWork, outcome, bodyText, failure, long)
      )

      let blockedBotId
      const wokenAfterFailure = []
      const activeAuth = claimAuthFor(active)
      if (isYielded || work.kind === 'foreground') {
        if (work.kind === 'foreground' && event.type === 'turn/failed' && !deliveryCommitted) {
          // Pre-commit foreground failure: never ack the unconsumed result batch.
          // Transient failures enter bounded retry backoff; permanent or exhausted failures
          // hold in `needs_verification` so unread results stay redeliverable without tight-looping.
          const failure = event.failure ?? { code: 'turn/failed', message: 'Turn failed' }
          const transient = isTransientTurnFailure(failure)
          const retryCount = transientRetryCountOf(work) + 1
          const toolCalls = Number.isFinite(event.toolCount) ? Math.max(0, Math.trunc(event.toolCount)) : undefined
          let transientHandled = false
          if (transient && retryCount < TRANSIENT_RETRY_MAX_ATTEMPTS && toolCalls === 0) {
            transientHandled = pauseForTransientRetry(coordDb, work, active, failure, false, retryCount)
          }
          if (!transientHandled && activeAuth) {
            const exhausted = transient && retryCount >= TRANSIENT_RETRY_MAX_ATTEMPTS
            coordDb.yieldWork({
              workId: active.workId,
              ...activeAuth,
              nextStatus: 'needs_verification',
              expectedRevision: active.claimedRevision,
              expectedInboxSeq: active.claimedInboxSeq,
              pauseReason: exhausted
                ? 'transient_failure_exhausted'
                : (transient && toolCalls !== 0 ? 'transient_failure_after_tool_execution' : 'pre_commit_delivery_failed'),
              pauseDetail: {
                failure,
                toolCalls: toolCalls ?? null,
                inputCommitted: false,
                deliveryKey: active.deliveryKey,
                message: 'Foreground delivery failed before input committed; unread results were preserved for retry',
              },
            })
          }
        } else if (activeAuth) {
          if (deliveryCommitted) ackExactDeliveryIfNeeded(coordDb, active, event.turn)
          coordDb.yieldWork({
            workId: active.workId,
            ...activeAuth,
            expectedRevision: active.claimedRevision,
            expectedInboxSeq: deliveryCommitted ? active.claimedInboxSeq : (work.lastConsumedSeq ?? 0),
            ...(deliveryCommitted && deliveryAckThroughSeq(active) !== undefined ? { ackThroughSeq: deliveryAckThroughSeq(active) } : {}),
          })
        }
        if (event.type === 'turn/failed' && BLOCKING_CODES.has(event.failure?.code) && work.botId) {
          blockedBotId = work.botId
        }
      } else if (event.type === 'turn/failed') {
        const failure = event.failure ?? { code: 'turn/failed', message: 'Turn failed' }
        const transient = isTransientTurnFailure(failure)
        const retryCount = transientRetryCountOf(work) + 1
        const toolCalls = Number.isFinite(event.toolCount) ? Math.max(0, Math.trunc(event.toolCount)) : undefined
        let transientHandled = false
        if (transient) {
          if (toolCalls !== 0) {
            // A transient failure after a tool call has an unknown side-effect boundary. Never
            // blindly re-enter or fall through to conflict-requeuing failure settlement, even
            // after earlier zero-tool retries: always pause for explicit verification instead.
            if (activeAuth) {
              if (deliveryCommitted) ackExactDeliveryIfNeeded(coordDb, active, event.turn)
              const yielded = coordDb.yieldWork({
                workId: active.workId,
                ...activeAuth,
                nextStatus: 'needs_verification',
                expectedRevision: active.claimedRevision,
                expectedInboxSeq: active.claimedInboxSeq,
                ...(deliveryCommitted && deliveryAckThroughSeq(active) !== undefined ? { ackThroughSeq: deliveryAckThroughSeq(active) } : {}),
                pauseReason: 'transient_failure_after_tool_execution',
                pauseDetail: {
                  failure,
                  toolCalls: toolCalls ?? null,
                  toolNames: Array.isArray(event.toolNames) ? event.toolNames.slice(0, 20) : [],
                  evidence: toolCalls === undefined ? 'unavailable' : 'turn_tool_calls',
                  inputCommitted: deliveryCommitted,
                  deliveryKey: active.deliveryKey,
                  message: 'Transient failure happened after tool execution (or tool evidence is unavailable); verify before resuming so side effects are not duplicated',
                },
              })
              transientHandled = yielded.yielded === true || yielded.requeued === true
            }
          } else if (retryCount < TRANSIENT_RETRY_MAX_ATTEMPTS) {
            const openWaits = coordDb.listWaits({ workId: active.workId, status: 'open' })
            const hasDurableWake = openWaits.some(wait => wait.required === true || wait.kind === 'approval' || wait.kind === 'subagent')
            if (hasDurableWake) {
              if (activeAuth) {
                if (deliveryCommitted) ackExactDeliveryIfNeeded(coordDb, active, event.turn)
                const yielded = coordDb.yieldWork({
                  workId: active.workId,
                  ...activeAuth,
                  nextStatus: 'waiting',
                  expectedRevision: active.claimedRevision,
                  expectedInboxSeq: active.claimedInboxSeq,
                  ...(deliveryCommitted && deliveryAckThroughSeq(active) !== undefined ? { ackThroughSeq: deliveryAckThroughSeq(active) } : {}),
                })
                // A revision/new revise inbox legitimately requeues the work; that is a handled
                // outcome, not a failure to force-settle.
                transientHandled = yielded.yielded === true || yielded.requeued === true
              }
            } else {
              transientHandled = pauseForTransientRetry(coordDb, work, active, failure, deliveryCommitted, retryCount)
            }
          }
        }
        const exhausted = transient && !transientHandled && retryCount >= TRANSIENT_RETRY_MAX_ATTEMPTS
        const effectiveFailure = exhausted
          ? {
              ...failure,
              code: 'TRANSIENT_RETRY_EXHAUSTED',
              message: `Transient failure persisted after ${retryCount} attempts (${failure.code}${failure.message ? `: ${failure.message}` : ''})`,
              transientCode: failure.code,
            }
          : failure
        let res = { settled: false }
        const failureSettleAuth = active.requeuedClaimSnapshot !== undefined
          ? {
              requeuedClaim: active.requeuedClaimSnapshot,
              expectedRevision: active.requeuedClaimSnapshot.claimedRevision,
              expectedInboxSeq: active.requeuedClaimSnapshot.claimedInboxSeq,
            }
          : (active.forceSettle && typeof active.claimToken === 'string' && active.claimToken !== ''
              ? {
                  claimToken: active.claimToken,
                  expectedRevision: active.claimedRevision,
                  expectedInboxSeq: active.claimedInboxSeq,
                  respectConflictOnFailure: true,
                }
              : { force: true })
        if (!transientHandled) {
          res = coordDb.settleWork({
            workId: active.workId,
            outcome: 'failed',
            ...failureSettleAuth,
            error: effectiveFailure,
            resultMeta: buildResultMeta('failed', event.text, effectiveFailure),
          })
        }
        if (res.settled) {
          emitWorkSettled({ outcome: 'failed', ...res })
          wokenAfterFailure.push(...(res.wokenParents ?? []), ...(res.wokenAskers ?? []))
        }
        // When a blocking provider/quota error hits a Bot (e.g. LOCAL_AGENT_QUOTA, AUTH),
        // fail its other queued non-foreground works cleanly instead of dispatching them into
        // the blocked agent and draining waiting user messages.
        if (BLOCKING_CODES.has(failure?.code) && work.botId && !res.conflict) {
          blockedBotId = work.botId
          for (const queued of coordDb.listWorks({ botId: work.botId, statuses: ['queued'], limit: 200 })) {
            if (queued.kind === 'foreground' || queued.workId === active.workId) continue
            const qRes = coordDb.settleWork({
              workId: queued.workId,
              outcome: 'failed',
              force: true,
              error: failure,
              resultMeta: buildResultMeta('failed', '', failure, undefined, queued),
            })
            if (qRes.settled) {
              emitWorkSettled({ outcome: 'failed', ...qRes })
              wokenAfterFailure.push(...(qRes.wokenParents ?? []), ...(qRes.wokenAskers ?? []))
            }
          }
        }
      } else if (event.type === 'turn/aborted') {
        const abortSettleAuth = active.requeuedClaimSnapshot !== undefined
          ? {
              requeuedClaim: active.requeuedClaimSnapshot,
              expectedRevision: active.requeuedClaimSnapshot.claimedRevision,
              expectedInboxSeq: active.requeuedClaimSnapshot.claimedInboxSeq,
            }
          : (active.forceSettle && typeof active.claimToken === 'string' && active.claimToken !== ''
              ? {
                  claimToken: active.claimToken,
                  expectedRevision: active.claimedRevision,
                  expectedInboxSeq: active.claimedInboxSeq,
                  respectConflictOnFailure: true,
                }
              : { force: true })
        const res = coordDb.settleWork({
          workId: active.workId,
          outcome: 'stopped',
          ...abortSettleAuth,
          error: { code: 'turn/aborted', message: event.reason ?? 'Turn aborted' },
          resultMeta: buildResultMeta('stopped', event.text),
        })
        if (res.settled) emitWorkSettled({ outcome: 'stopped', ...res })
      } else {
        const openReqWaits = coordDb.listWaits({ workId: active.workId, status: 'open' }).filter(w => w.required)
        const hasRunningJobs = (rt.runningJobs?.(sessionId)?.length ?? 0) > 0
        const hasPendingApproval = rt.waitsForApproval?.(sessionId) === true
        const hasActiveSubagents = rt.hasSubagents?.(sessionId) === true
        if (openReqWaits.length > 0 || hasRunningJobs || hasPendingApproval || hasActiveSubagents) {
          if (activeAuth) {
            ackExactDeliveryIfNeeded(coordDb, active, event.turn)
            coordDb.yieldWork({
              workId: active.workId,
              ...activeAuth,
              nextStatus: 'waiting',
              expectedRevision: active.claimedRevision,
              expectedInboxSeq: active.claimedInboxSeq,
              ...(deliveryAckThroughSeq(active) !== undefined ? { ackThroughSeq: deliveryAckThroughSeq(active) } : {}),
            })
          }
        } else {
          const senderName = rt.botOf?.(work.botId)?.name ?? 'The other Bot'
          const fullText = rt.answerText?.(active.workId, event.text ?? '', senderName) ?? (event.text ?? '')
          const parentWork = work.parentWorkId ? coordDb.getWork(work.parentWorkId) : undefined
          const needsResultFile = parentWork !== undefined && parentWork.kind !== 'foreground'
          const origLength = fullText.length > TEXT_KEPT ? fullText.length : undefined
          const finalizeDone = (long) => {
            if (isStopped(rt.coordDb)) return
            const forceSettleSnapshotValid = () => {
              const latest = rt.coordDb.getWork(active.workId)
              if (!latest || ['done', 'failed', 'stopped', 'paused', 'needs_verification'].includes(latest.status)) return false
              const latestPauseCount = Number.isInteger(latest.meta?.pauseCount) ? latest.meta.pauseCount : 0
              if (latest.status !== active.forceSettleStatus
                || latest.claimToken !== active.claimToken
                || latest.activeDeliveryKey !== active.deliveryKey
                || latestPauseCount !== active.forceSettlePauseCount) {
                return false
              }
              if (active.requeuedClaimSnapshot !== undefined) {
                const liveRequeued = latest.meta?.requeuedClaim
                if (liveRequeued?.claimToken !== active.requeuedClaimSnapshot.claimToken
                  || liveRequeued?.deliveryKey !== active.requeuedClaimSnapshot.deliveryKey) {
                  return false
                }
              }
              return true
            }
            const settleAuth = active.requeuedClaimSnapshot !== undefined
              ? {
                  requeuedClaim: active.requeuedClaimSnapshot,
                  expectedRevision: active.requeuedClaimSnapshot.claimedRevision,
                  expectedInboxSeq: active.requeuedClaimSnapshot.claimedInboxSeq,
                }
              : (typeof active.claimToken === 'string' && active.claimToken !== ''
                  ? {
                      claimToken: active.claimToken,
                      expectedRevision: active.claimedRevision,
                      expectedInboxSeq: active.claimedInboxSeq,
                    }
                  : { force: true })
            const res = rt.coordDb.transaction(() => {
              if (active.forceSettle ? !forceSettleSnapshotValid() : !activeClaimOwnsWork(rt.coordDb, active)) {
                return { settled: false }
              }
              ackExactDeliveryIfNeeded(rt.coordDb, active, event.turn)
              const settled = rt.coordDb.settleWork({
                workId: active.workId,
                outcome: 'done',
                ...settleAuth,
                ...(deliveryAckThroughSeq(active) !== undefined ? { ackThroughSeq: deliveryAckThroughSeq(active) } : {}),
                summary: headOf(fullText, TEXT_KEPT),
                ...(needsResultFile && typeof rt.keepResultFile === 'function'
                  ? { resolveResultRef: () => rt.keepResultFile(active.workId, fullText) }
                  : {}),
                resultMeta: {
                  ...buildResultMeta('done', fullText, undefined, long),
                  ...(origLength !== undefined ? { resultLength: origLength } : {}),
                },
              })
              if (settled.settled && origLength !== undefined) {
                try { rt.coordDb.updateApiMeta?.(active.workId, { resultLength: origLength }) } catch {}
              }
              return settled
            })
            if (res.settled) emitWorkSettled({ outcome: 'done', ...res })
            queueMicrotask(() => void kickScheduler())
          }
          if (fullText.length > MESSAGE_INLINE_MAX && typeof rt.attachLong === 'function') {
            pendingAttachWorks.add(active.workId)
            void rt.attachLong(fullText, `Answer from ${senderName}.txt`)
              .then((long) => {
                pendingAttachWorks.delete(active.workId)
                finalizeDone(long)
              })
              .catch((error) => {
                pendingAttachWorks.delete(active.workId)
                rt.warn?.('ds-bot: attaching long answer for %s failed: %s', active.workId, error?.message ?? error)
                finalizeDone(undefined)
              })
            return
          }
          finalizeDone(undefined)
          return
        }
      }

      if (blockedBotId !== undefined) {
        const distinctTargets = [...new Set(wokenAfterFailure)]
        if (distinctTargets.length > 0) {
          queueMicrotask(() => {
            for (const targetWorkId of distinctTargets) {
              const target = coordDb.getWork(targetWorkId)
              if (target && target.botId !== blockedBotId) {
                void kickScheduler({ workId: targetWorkId })
              }
            }
          })
        }
        return
      }

      queueMicrotask(() => void kickScheduler())
    }
  }

  // `adopt_live` for a confirmed live running turn (D2 reports `running` + `consumed: true`):
  // the input provably committed on a turn that is STILL running, but this process has no
  // memory of the commit (`turnDeliveryEvidence` is process-local). Re-seed the open-turn
  // delivery evidence for the adopted work so `abortWorkExecution` regains cancellation
  // authority over exactly that turn. The seeded evidence is invalidated automatically when
  // the turn's terminal lifecycle event arrives or a new `turn/start` opens on the session.
  const seedAdoptedLiveTurnEvidence = (sessionId, deliveryKey, deliveryStatus, fallbackTurn) => {
    if (deliveryStatus?.status !== 'running' || deliveryStatus?.consumed !== true) return
    if (typeof deliveryKey !== 'string' || deliveryKey === '') return
    const turn = Number.isInteger(deliveryStatus.turn) ? deliveryStatus.turn : fallbackTurn
    if (!Number.isInteger(turn)) return
    // Guard against async D2 staleness: if a newer turn has already started on this
    // session (or this turn already ended) while the D2 query was in flight, never
    // re-seed stale evidence that could cancel the newer turn.
    const latest = latestObservedTurn.get(sessionId)
    if (latest !== undefined && (latest.turn !== turn || !latest.active)) return
    const liveEntry = rt.live?.get?.(sessionId)
    if (Number.isInteger(liveEntry?.turn) && liveEntry.turn >= 0 && liveEntry.turn !== turn) return
    recordTurnDeliveryEvidence(sessionId, turn, { idempotencyKey: deliveryKey })
    if (liveEntry !== undefined && liveEntry.turn === -1) liveEntry.turn = turn
  }

  function claimFromWork(work) {
    const activeDelivery = work.meta?.activeDelivery && typeof work.meta.activeDelivery === 'object'
      && work.meta.activeDelivery.idempotencyKey === work.activeDeliveryKey
      ? work.meta.activeDelivery
      : undefined
    const activeContinuation = work.meta?.activeDirectContinuation && typeof work.meta.activeDirectContinuation === 'object'
      && work.meta.activeDirectContinuation.idempotencyKey === work.activeDeliveryKey
      && work.meta.activeDirectContinuation.claimToken === work.claimToken
      ? work.meta.activeDirectContinuation
      : undefined
    const nonConsumingDelivery = activeDelivery?.consumesInbox === false
    const exactSeq = nonConsumingDelivery ? null : (Number.isInteger(activeDelivery?.exactSeq) ? activeDelivery.exactSeq : null)
    return {
      workId: work.workId,
      claimToken: work.claimToken,
      claimedRevision: work.claimedRevision ?? work.revision,
      claimedInboxSeq: exactSeq !== null ? (work.lastConsumedSeq ?? 0) : (work.claimedInboxSeq ?? work.lastDeliveredSeq ?? 0),
      deliveryKey: work.activeDeliveryKey,
      ...(typeof activeContinuation?.continuationToken === 'string' && activeContinuation.continuationToken !== ''
        ? { continuationToken: activeContinuation.continuationToken }
        : {}),
      throughSeq: nonConsumingDelivery || exactSeq !== null
        ? 0
        : (Number.isInteger(activeDelivery?.throughSeq) ? activeDelivery.throughSeq : (work.lastDeliveredSeq ?? work.claimedInboxSeq ?? 0)),
      exactSeq,
      ...(activeDelivery?.consumesInbox !== undefined ? { consumesInbox: activeDelivery.consumesInbox === true } : {}),
      logicalAddress: work.logicalAddress,
    }
  }

  // Re-attaches an active claim after restart/reload (`adopt_live`) and wakes parked B2a
  // queued deliveries (`status: 'queued'`) in DSH without duplicating inbox entries.
  const adoptionChains = new Map()
  function adoptActiveDelivery(work, sessionId, deliveryStatus) {
    if (typeof sessionId !== 'string' || sessionId === '') return Promise.resolve({ adopted: false, woken: false })
    const previous = adoptionChains.get(sessionId)
    const run = previous === undefined
      ? adoptActiveDeliveryInner(work, sessionId, deliveryStatus)
      : previous.then(() => adoptActiveDeliveryInner(work, sessionId, deliveryStatus))
    const tracked = run.then(() => undefined, () => undefined)
    adoptionChains.set(sessionId, tracked)
    void tracked.then(() => {
      if (adoptionChains.get(sessionId) === tracked) adoptionChains.delete(sessionId)
    })
    return run
  }

  async function adoptActiveDeliveryInner(work, sessionId, deliveryStatus) {
    if (!work || typeof sessionId !== 'string' || sessionId === '') return { adopted: false, woken: false }
    let coordDb
    try {
      coordDb = rt.coordDb
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { adopted: false, woken: false }
      throw error
    }
    const dispatchLease = rt.teamWriteLease?.()
    if (!hasDispatchLease(coordDb, dispatchLease)) return { adopted: false, woken: false }

    const key = work.activeDeliveryKey
    const snapshotStillMatches = () => {
      const current = coordDb.getWork(work.workId)
      if (current === undefined
        || current.status !== 'running'
        || current.claimToken !== work.claimToken
        || current.activeDeliveryKey !== key) {
        return false
      }
      if (typeof current.sessionId === 'string' && current.sessionId !== '' && current.sessionId !== sessionId) {
        return false
      }
      if (!current.sessionId && current.logicalAddress) {
        const resolvedSid = rt.resolveLogicalSession?.(current.logicalAddress)
        if (typeof resolvedSid === 'string' && resolvedSid !== '' && resolvedSid !== sessionId) {
          return false
        }
      }
      return true
    }

    if (!snapshotStillMatches()) {
      return { adopted: false, woken: false, reconciled: { action: 'stale_snapshot' } }
    }
    const startupHold = rt.startupDispatchHoldReason?.(work)
    if (deliveryStatus?.status === 'queued'
      && (startupHold === 'startup_legacy_task_recovery' || startupHold === 'startup_recovery_classifier_pending')) {
      return { adopted: false, woken: false, startupHeld: true, startupHoldReason: startupHold }
    }
    let claimRecord = claimFromWork(work)
    const occupying = pruneStaleActiveClaim(sessionId)
    if (occupying !== undefined) {
      const sameDelivery = occupying.workId === work.workId
        && occupying.claimToken === work.claimToken
        && occupying.deliveryKey === key
      if (!sameDelivery) {
        rememberHeldAdoption(sessionId, work, deliveryStatus)
        return { adopted: false, woken: false, held: true }
      }
      if (deliveryStatus?.status !== 'queued') {
        return { adopted: true, woken: false, alreadyActive: true }
      }
      // A queued adoption of the exact live claim still has to finish the wake path:
      // the in-memory claim alone does not prove DSH's driver has admitted the parked input.
      claimRecord = occupying
    } else {
      activeClaims.set(sessionId, claimRecord)
      activeWorkClaims.set(work.workId, sessionId)
    }
    seedAdoptedLiveTurnEvidence(sessionId, work.activeDeliveryKey, deliveryStatus, work.activeTurn)

    if (deliveryStatus?.status !== 'queued') {
      markWorkDeliveredPairs(work, claimRecord.throughSeq, sessionId, { consumesInbox: claimRecord.consumesInbox, exactSeq: claimRecord.exactSeq })
      return { adopted: true, woken: false }
    }

    let wakeEnqueued = false
    beginWorkDispatch(work.workId)
    try {
      await boundedDispatchStage(
        Promise.resolve().then(() => rt.ensureCapabilities?.(sessionId, { activationTimeoutMs: activationTimeoutMs(), activationCancelTimeoutMs: activationCancelTimeoutMs() })),
        'capability check',
        sessionId,
        capabilityCheckTimeoutMs(),
      )
      if (!hasDispatchLease(coordDb, dispatchLease)) {
        releaseClaimRecord(sessionId, claimRecord)
        return { adopted: false, woken: false }
      }
      const agent = await boundedDispatchStage(
        Promise.resolve().then(() => rt.resolveAgent(sessionId, { activationTimeoutMs: activationTimeoutMs(), activationCancelTimeoutMs: activationCancelTimeoutMs() })),
        'session activation',
        sessionId,
        activationTimeoutMs(),
      )
      if (!hasDispatchLease(coordDb, dispatchLease)) {
        releaseClaimRecord(sessionId, claimRecord)
        return { adopted: false, woken: false }
      }
      if (agent.status === 'running') {
        if (!snapshotStillMatches() || activeClaims.get(sessionId) !== claimRecord) {
          releaseClaimRecord(sessionId, claimRecord)
          return { adopted: false, woken: false, reconciled: { action: 'stale_snapshot' } }
        }
        markWorkDeliveredPairs(work, claimRecord.throughSeq, sessionId, { consumesInbox: claimRecord.consumesInbox, exactSeq: claimRecord.exactSeq })
        return { adopted: true, woken: false }
      }

      const nextStepHit = (agent.inbox?.nextStep ?? []).find(m => matchesIdempotency(m?.source, key))
      const nextTurnHit = nextStepHit ? undefined : (agent.inbox?.nextTurn ?? []).find(m => matchesIdempotency(m?.source, key))
      const parked = nextStepHit ?? nextTurnHit
      const target = nextStepHit ? 'next-step' : 'next-turn'

      if (parked !== undefined) {
        if (!snapshotStillMatches() || activeClaims.get(sessionId) !== claimRecord) {
          releaseClaimRecord(sessionId, claimRecord)
          return { adopted: false, woken: false, reconciled: { action: 'stale_snapshot' } }
        }
        if (!hasDispatchLease(coordDb, dispatchLease)) {
          releaseClaimRecord(sessionId, claimRecord)
          return { adopted: false, woken: false }
        }
        const msg = createUserMessage({ content: parked.content, source: parked.source })
        const caps = dshCapabilities(agent)
        if (caps.idempotency && typeof agent.send === 'function') {
          agent.send(msg, target, true, { idempotencyKey: key })
        } else {
          agent.inbox?.remove?.(parked.id)
          if (target === 'next-step' && typeof agent.steer === 'function') agent.steer(msg)
          else agent.followup(msg)
        }
        wakeEnqueued = true
        await boundedDispatchStage(
          Promise.resolve().then(() => ctx.sessions?.flush?.(agent.session)),
          'session flush',
          sessionId,
          flushTimeoutMs(),
        )
        if (!hasDispatchLease(coordDb, dispatchLease)) {
          releaseClaimRecord(sessionId, claimRecord)
          return { adopted: false, woken: false }
        }
        markWorkDeliveredPairs(work, claimRecord.throughSeq, sessionId, { consumesInbox: claimRecord.consumesInbox, exactSeq: claimRecord.exactSeq })
        return { adopted: true, woken: true }
      }

      // Message already left the inbox between cold read and hydration: re-query D2 and reconcile.
      releaseClaimRecord(sessionId, claimRecord)
      if (!hasDispatchLease(coordDb, dispatchLease)) return { adopted: false, woken: false }
      const rechecked = await queryDeliveryStatusCancellable(sessionId, { idempotencyKey: key }, activationTimeoutMs())
      if (!hasDispatchLease(coordDb, dispatchLease)) return { adopted: false, woken: false }
      // Live agent is idle and the parked message is missing from `agent.inbox`, yet cold D2
      // inspection still reports `queued`. Never re-insert a dead `activeClaims` entry (deadlock)
      // and never mint a fresh delivery key while the original parked entry may still replay
      // (duplicate delivery): fail closed to `needs_verification` and unblock waiting parents (#2808).
      if (rechecked?.status === 'queued' && agent.status !== 'running') {
        const paused = coordDb.transaction(() => {
          if (!snapshotStillMatches()) return undefined
          return coordDb.pauseWork(work.workId, {
            status: 'needs_verification',
            reason: 'parked_delivery_missing_from_inbox',
            detail: {
              sessionId,
              deliveryKey: key,
              recheckedStatus: rechecked.status,
              messageId: rechecked.messageId ?? null,
            },
          })
        })
        if (paused === undefined) return { adopted: false, woken: false }
        clearAdoptionRecovery(work.workId)
        if (paused.wokenParents?.length > 0) void kickScheduler()
        return { adopted: false, woken: false, paused }
      }
      const reconciled = coordDb.transaction(() => {
        if (!snapshotStillMatches()) return { action: 'stale_snapshot' }
        return coordDb.reconcileDeliveryStatus({
          workId: work.workId,
          deliveryStatus: rechecked,
          autoSettle: true,
          expectedClaimToken: work.claimToken,
          expectedDeliveryKey: key,
        })
      })
      if (reconciled.action === 'stale_snapshot') {
        return { adopted: false, woken: false, reconciled }
      }
      if (rechecked?.consumed === true || rechecked?.status === 'running' || rechecked?.status === 'completed') {
        markWorkDeliveredPairs(work, claimRecord.throughSeq, sessionId, { consumesInbox: claimRecord.consumesInbox, exactSeq: claimRecord.exactSeq })
      }
      if (reconciled.action === 'adopt_live') {
        const occupying = pruneStaleActiveClaim(sessionId)
        const sameDelivery = occupying !== undefined
          && occupying.workId === work.workId
          && occupying.claimToken === work.claimToken
          && occupying.deliveryKey === key
        if (occupying !== undefined && !sameDelivery) {
          rememberHeldAdoption(sessionId, reconciled.work ?? work, rechecked)
          return { adopted: false, woken: false, held: true, reconciled: { action: 'session_claim_occupied', work: reconciled.work } }
        }
        activeClaims.set(sessionId, claimRecord)
        activeWorkClaims.set(work.workId, sessionId)
        seedAdoptedLiveTurnEvidence(sessionId, key, rechecked, work.activeTurn)
      } else if (reconciled.settled && (reconciled.action === 'settled' || reconciled.action === 'failed' || reconciled.action === 'stopped')) {
        emitWorkSettled({
          outcome: reconciled.action === 'settled' ? 'done' : reconciled.action,
          ...reconciled,
        })
      }
      return { adopted: reconciled.action === 'adopt_live', woken: false, reconciled }
    } catch (error) {
      if (wakeEnqueued) {
        if (!hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(error)) {
          releaseClaimRecord(sessionId, claimRecord)
          return { adopted: false, woken: false }
        }
        // The parked input has already been re-admitted to the live Agent. A flush
        // timeout is a durability signal, not a wake failure: the running turn keeps
        // the exact claim it needs for settlement instead of being paused blind.
        markWorkDeliveredPairs(work, claimRecord.throughSeq, sessionId, { consumesInbox: claimRecord.consumesInbox, exactSeq: claimRecord.exactSeq })
        rt.warn?.('ds-bot: post-wake flush for adopted delivery %s on %s failed: %s', work.workId, sessionId, error?.message ?? error)
        return { adopted: true, woken: true, flushError: error }
      }
      releaseClaimRecord(sessionId, claimRecord)
      if (!hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(error)) {
        return { adopted: false, woken: false }
      }
      if (isActivationClassDispatchError(error)) {
        const attempts = (adoptionActivationRetryAttempts.get(work.workId) ?? 0) + 1
        adoptionActivationRetryAttempts.set(work.workId, attempts)
        const retryDelayMs = heldAdoptionRetryDelayMs(work.workId)
        rememberHeldAdoption(sessionId, work, deliveryStatus, { retryAfter: Date.now() + retryDelayMs })
        scheduleHeldAdoptionRetry(sessionId, retryDelayMs)
        rt.warn?.('ds-bot: adopting queued delivery for %s on %s hit a transient activation timeout; retrying: %s', work.workId, sessionId, error?.message ?? error)
        return { adopted: false, woken: false, retrying: true, error }
      }
      rt.warn?.('ds-bot: adopting queued delivery for %s on %s failed: %s', work.workId, sessionId, error?.message ?? error)
      let outcome
      try {
        outcome = coordDb.transaction(() => {
          if (!snapshotStillMatches()) return undefined
          if (work.kind !== 'foreground' && isNotFoundSessionError(error)) {
            return {
              kind: 'settled',
              result: coordDb.settleWork({
                workId: work.workId,
                outcome: 'failed',
                force: true,
                error: { code: error.code ?? 'session/not-found', message: String(error?.message ?? error) },
              }),
            }
          }
          coordDb.pauseWork(work.workId, {
            status: 'needs_verification',
            reason: 'queued_delivery_adopt_failed',
            detail: { sessionId, deliveryKey: work.activeDeliveryKey, message: String(error?.message ?? error) },
          })
          return { kind: 'paused' }
        })
      } catch (fallbackError) {
        if (isStopped(coordDb) || isWriteLeaseLossError(fallbackError)) {
          return { adopted: false, woken: false }
        }
        throw fallbackError
      }
      if (outcome !== undefined) clearAdoptionRecovery(work.workId)
      if (outcome?.kind === 'settled' && outcome.result.settled) {
        emitWorkSettled({ outcome: 'failed', ...outcome.result })
      }
      return { adopted: false, woken: false }
    } finally {
      endWorkDispatch(work.workId)
    }
  }

  async function abortWorkExecution(workOrId, { reason = 'Stopped', by, cascadeChildren = false } = {}) {
    if (Array.isArray(workOrId?.executionSnapshots)) {
      const results = await Promise.allSettled(workOrId.executionSnapshots.map(work => abortWorkExecution(work, { reason, by })))
      const completed = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
      return {
        stopped: completed.some(result => result.stopped),
        work: results[0]?.value?.work,
        cancelledTurns: completed.flatMap(result => result.cancelledTurns),
      }
    }
    const workId = typeof workOrId === 'string' ? workOrId : (workOrId?.workId ?? workOrId?.id)
    const executionSnapshot = typeof workOrId?.status === 'string' ? workOrId : undefined
    let sessionId = workOrId?.sessionId ?? workOrId?.toSession
    let settledResult
    let childExecutions = []
    const cancelledTurns = []
    if (workId) clearTransientRetryTimer(workId)

    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    const mappedSession = workId ? activeWorkClaims.get(workId) : undefined
    sessionId ??= mappedSession
    let ownsExecutionOnSession = workId === undefined
    let legacyDirectCancel = false
    let claimSnapshot
    let directDeliveryKey
    const ownedSubagentChildIds = new Set()
    const collectCoordSubagentChildren = (targetWorkId) => {
      if (!targetWorkId || !coordDb || coordDb.isClosed?.()) return
      try {
        for (const w of coordDb.listWorks?.({ limit: null }) ?? []) {
          if (w.parentWorkId === targetWorkId && typeof w.meta?.child === 'string' && w.meta.child !== '') {
            ownedSubagentChildIds.add(w.meta.child)
          }
        }
        for (const wait of coordDb.listWaits?.({ workId: targetWorkId, kind: 'subagent' }) ?? []) {
          const cid = wait.meta?.childId ?? wait.targetId
          if (typeof cid === 'string' && cid !== '') ownedSubagentChildIds.add(cid)
        }
      } catch { /* best-effort */ }
    }
    if (workId) stoppingWorkIds.set(workId, (stoppingWorkIds.get(workId) ?? 0) + 1)
    try {
      if (workId && coordDb && !coordDb.readonly && !coordDb.isClosed()) {
        hookCoordDbTimerCleanup(coordDb)
        const existing = coordDb.getWork(workId)
        if (existing) {
          const execution = existing.status === 'stopped' ? executionSnapshot ?? existing : existing
          sessionId ??= execution.sessionId ?? rt.resolveLogicalSession?.(execution.logicalAddress)
          collectCoordSubagentChildren(workId)
          let memoryClaim = sessionId ? activeClaims.get(sessionId) : undefined
          const memoryOwnsTurn = memoryClaim?.workId === workId
            && (execution.claimToken == null || memoryClaim.claimToken === execution.claimToken)
            && (execution.activeDeliveryKey == null || memoryClaim.deliveryKey === execution.activeDeliveryKey)
          // A nested group synthesis can own a ready-queue token without being a scheduler claim.
          const groupDispatch = execution.kind === 'room_work' && execution.claimOwner === 'groups:round'
          if ((execution.status === 'running' || execution.status === 'waiting')
            && sessionId === execution.sessionId
            && (execution.claimToken == null || groupDispatch)
            && execution.meta?.activeDelivery?.idempotencyKey === execution.activeDeliveryKey
            && typeof execution.activeDeliveryKey === 'string' && execution.activeDeliveryKey !== '') {
            directDeliveryKey = execution.activeDeliveryKey
          }
          const durableOwnsTurn = execution.status === 'running'
            && execution.sessionId === sessionId
            && !groupDispatch
            && typeof execution.claimToken === 'string'
            && typeof execution.activeDeliveryKey === 'string'
            && Number.isInteger(execution.activeTurn)
          ownsExecutionOnSession = memoryClaim !== undefined ? memoryOwnsTurn : durableOwnsTurn
          if (!memoryClaim && durableOwnsTurn && hasOpenTurnDeliveryEvidence(sessionId, execution.activeDeliveryKey)) {
            memoryClaim = {
              workId,
              claimToken: execution.claimToken,
              claimedRevision: execution.claimedRevision ?? execution.revision,
              claimedInboxSeq: execution.claimedInboxSeq ?? execution.lastDeliveredSeq ?? 0,
              deliveryKey: execution.activeDeliveryKey,
              throughSeq: execution.lastDeliveredSeq ?? execution.claimedInboxSeq ?? 0,
              logicalAddress: execution.logicalAddress,
            }
            activeClaims.set(sessionId, memoryClaim)
            activeWorkClaims.set(workId, sessionId)
          }
          claimSnapshot = ownsExecutionOnSession && memoryClaim !== undefined
            ? memoryClaim
            : undefined
          const { executionSnapshots, ...result } = coordDb.stopWork(workId, {
            reason, by, cascadeChildren, captureExecution: cascadeChildren,
          })
          settledResult = result
          childExecutions = executionSnapshots?.filter(child => child.workId !== workId) ?? []
          if (result.settled) emitWorkSettled({ outcome: 'stopped', ...result })
        } else {
          // Legacy pre-coordination snapshots carry no SQLite row.
          legacyDirectCancel = executionSnapshot === undefined
        }
      }

      if (typeof sessionId === 'string' && sessionId !== '') {
        // An open turn must prove the exact delivery; a durable row only records the attempt.
        const directAuthority = workId === undefined || legacyDirectCancel
        const ownsLiveCommittedTurn = () => {
          const claim = activeClaims.get(sessionId)
          if (claimSnapshot !== undefined && claim === claimSnapshot) {
            return hasOpenTurnDeliveryEvidence(sessionId, claimSnapshot.deliveryKey)
          }
          return claim === undefined && hasOpenTurnDeliveryEvidence(sessionId, directDeliveryKey)
        }
        // Verify ownership BEFORE touching subagents: when this work owns the live turn, stop
        // the session's subagents; otherwise (e.g. parent turn finished and work is `waiting`
        // on its background helper), stop ONLY subagents provably owned by this work so
        // helpers belonging to another turn are never interrupted.
        const preAuthorized = directAuthority || ownsLiveCommittedTurn()
        if (preAuthorized) {
          await rt.stopSubagents?.(sessionId).catch(() => {})
        } else if (workId) {
          for (const childId of rt.subagentsForWork?.(sessionId, workId) ?? []) {
            ownedSubagentChildIds.add(childId)
          }
          if (ownedSubagentChildIds.size > 0) {
            await rt.stopSubagents?.(sessionId, { workId, childIds: [...ownedSubagentChildIds] }).catch(() => {})
          }
        }
        const matchesWorkInput = msg => workId && (
          msg?.source?.coordWorkId === workId || msg?.source?.exchangeId === workId
          || (directDeliveryKey !== undefined && matchesIdempotency(msg?.source, directDeliveryKey))
        )
        const postAuthorized = directAuthority || ownsLiveCommittedTurn()
        let agent = ctx.get?.('agents')?.get?.(sessionId)
        let matchingQueuedInput = false
        if (agent === undefined && !postAuthorized && workId) {
          // Inspect durable input without loading an unrelated cold session.
          const inbox = await rt.readSessionInbox?.(sessionId, { allowHydration: false }).catch(() => undefined)
          agent = inbox?.agent ?? ctx.get?.('agents')?.get?.(sessionId)
          matchingQueuedInput = [...(inbox?.nextStep ?? []), ...(inbox?.nextTurn ?? [])].some(matchesWorkInput)
        }
        let hydrated = false
        const hydrationAuthorized = directAuthority || ownsLiveCommittedTurn()
        if (agent === undefined && (hydrationAuthorized || matchingQueuedInput)) {
          agent = await rt.resolveAgent?.(sessionId).catch(() => undefined)
          hydrated = agent !== undefined
        }
        if (agent) {
          // A turn can commit or be replaced while subagents stop or the session loads.
          const stillOwnsExecutionOnSession = directAuthority || ownsLiveCommittedTurn()
          let cancelledAgent = false
          if (stillOwnsExecutionOnSession && agent.status === 'running' && typeof agent.cancel === 'function') {
            const turn = rt.live?.get?.(sessionId)?.turn
            try {
              agent.cancel({ kind: 'hook', reason: 'ds-bot/stopped' }, { keepInbox: true })
              cancelledAgent = true
              if (Number.isInteger(turn)) cancelledTurns.push({ sessionId, turn })
            } catch {}
          }
          try {
            let removed = false
            for (const msg of [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])]) {
              if (!matchesWorkInput(msg)) continue
              try { removed = agent.inbox?.remove?.(msg.id) === true || removed } catch {}
            }
            if (hydrated && removed) await ctx.sessions?.flush?.(agent.session)
          } catch {}
          if (cancelledAgent && typeof rt.redriveInbox === 'function'
            && !(typeof by === 'string' && by.startsWith('roster:'))
            && ((agent.inbox?.nextTurn?.length ?? 0) > 0 || (agent.inbox?.nextStep?.length ?? 0) > 0)) {
            const redrive = rt.redriveInbox
            void agent.whenIdle?.().then(() => { redrive(agent) }).catch(() => {})
          }
        }
      }
    } finally {
      // Neither an inbox sweep error nor any other failure above may strand the claim or stall the
      // scheduler: release them in `finally` so queued works behind this one always keep flowing.
      if (workId) {
        try {
          const currentMappedSession = activeWorkClaims.get(workId)
          if (currentMappedSession) {
            activeWorkClaims.delete(workId)
            if (activeClaims.get(currentMappedSession)?.workId === workId) activeClaims.delete(currentMappedSession)
          }
        } catch {}
        const holds = (stoppingWorkIds.get(workId) ?? 1) - 1
        if (holds > 0) stoppingWorkIds.set(workId, holds)
        else stoppingWorkIds.delete(workId)
      }
      queueMicrotask(() => void kickScheduler())
    }

    if (childExecutions.length > 0) {
      const children = await abortWorkExecution({ executionSnapshots: childExecutions }, { reason, by })
      cancelledTurns.push(...children.cancelledTurns)
    }
    return { stopped: Boolean(settledResult?.settled || sessionId), work: settledResult?.work, cancelledTurns }
  }

  // Single-flight coalescing for cold `sessionQuery.observeSession` reads. DSH's
  // `SessionObservationReader` has a small LRU cache (5 entries) and does not coalesce
  // concurrent cold misses; sharing an in-flight read avoids parallel full-log parses of
  // the same cold `.jsonl` file while still honoring each caller's independent AbortSignal.
  const inFlightColdObservations = new Map() // sessionId -> { query, controller, waiters, done, promise }

  ctx.effect?.(() => () => {
    disposed = true
    offAdopted?.()
    offNoteCacheReleased?.()
    offNoteCacheArchived?.()
    sessionNoteCacheById.clear()
    clearRetryTimer()
    clearReconcileTimer()
    idleWatchers.clear()
    activeClaims.clear()
    activeWorkClaims.clear()
    heldAdoptions.clear()
    adoptionRecoveryClaims.clear()
    adoptionActivationRetryAttempts.clear()
    for (const timer of heldAdoptionRetryTimers.values()) clearTimeout(timer)
    heldAdoptionRetryTimers.clear()
    clearPendingContinuationRetryTimer()
    stoppingWorkIds.clear()
    fallbackYieldedSessions.clear()
    recentFallbackYieldTurns.clear()
    pendingFallbackNoteAcks.clear()
    turnDeliveryEvidence.clear()
    turnObservedUserMessages.clear()
    preStepAcceptedContinuations.clear()
    pendingContinuationFlushes.clear()
    pendingCommittedNoteFlushes.clear()
    latestObservedTurn.clear()
    pendingBotIds.clear()
    pendingWorkIds.clear()
    pendingPumpAll = false
    pendingAttachWorks.clear()
    pendingTurnVerifications.clear()
    for (const workId of transientRetryTimers.keys()) clearTransientRetryTimer(workId)
    for (const off of coordDbUnsubscribers.splice(0)) {
      try { off() } catch {}
    }
    dispatchErrorListeners.clear()
    workSettledListeners.clear()
    for (const flight of inFlightColdObservations.values()) {
      flight.done = true
      try { flight.controller.abort() } catch {}
    }
    inFlightColdObservations.clear()
  }, 'ds-bot: dsh adapter')

  function abortedObservationResult(signal) {
    return {
      status: 'error',
      error: Object.assign(new Error('session observation was aborted'), {
        code: 'SESSION_QUERY_ABORTED',
        cause: signal?.reason,
      }),
    }
  }

  function awaitColdObservationFlight(sessionId, flight, signal) {
    if (signal?.aborted) return Promise.resolve(abortedObservationResult(signal))
    flight.waiters += 1
    return new Promise((resolve) => {
      let settled = false
      const release = () => {
        if (settled) return
        settled = true
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
        flight.waiters -= 1
        if (flight.waiters <= 0 && !flight.done) {
          flight.done = true
          if (inFlightColdObservations.get(sessionId) === flight) inFlightColdObservations.delete(sessionId)
          try { flight.controller.abort(signal?.reason) } catch {}
        }
      }
      const onAbort = signal ? () => {
        release()
        resolve(abortedObservationResult(signal))
      } : null
      if (signal && onAbort) signal.addEventListener('abort', onAbort, { once: true })
      flight.promise.then((result) => {
        if (settled) return
        release()
        resolve(result)
      })
    })
  }

  // Shared durable session evidence reader used by `bot-tasks.js` and `channel.js`.
  // Works on official DSH (`sessionQuery.observeSession` / `inspectSession` / `readSession`,
  // `sessionPersistence.open`, `sessionController.inspect` / `page`), live loaded sessions,
  // distinguishing missing sessions from I/O failures so recovery fails closed on errors,
  // and reporting `persisted: true` ONLY when events are proven to come from persisted
  // storage (never from a live-preferred switch or unflushed in-memory Session).
  async function readSessionEvidence(sessionId, signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS), options = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      return { status: 'not_found', events: [], persisted: true, source: 'persisted' }
    }
    const preferPersisted = options?.preferPersisted === true
    const agentsSvc = serviceOf(ctx, 'agents')
    const sessionsSvc = serviceOf(ctx, 'sessions')
    const getLiveSession = () => (
      (typeof agentsSvc?.get === 'function' ? agentsSvc.get(sessionId)?.session : undefined)
      ?? (typeof sessionsSvc?.get === 'function' ? sessionsSvc.get(sessionId) : undefined)
    )
    const liveSession = preferPersisted ? undefined : getLiveSession()
    const liveEvents = typeof liveSession?.snapshotEvents === 'function' ? liveSession.snapshotEvents() : undefined

    const preferLiveIfNewer = (result) => {
      if (!preferPersisted && Array.isArray(liveEvents) && liveEvents.length > 0) {
        if (result.status === 'not_found') return { status: 'ok', events: liveEvents, persisted: false, source: 'live' }
        if (result.status === 'ok' && liveEvents.length > result.events.length) {
          return { status: 'ok', events: liveEvents, persisted: false, source: 'live' }
        }
      }
      return result
    }

    const query = serviceOf(ctx, 'sessionQuery')
    // Prefer point observation (`observeSession`) over `inspectSession` and `readSession`:
    // `observeSession` avoids `readSession`'s full-corpus `list()` preflight AND exposes
    // `obs.source` ('prepared' vs 'live') so durability callers never mistake a mid-read
    // live-preferred switch for persisted disk evidence.
    if (typeof query?.observeSession === 'function') {
      if (getLiveSession() === undefined && !signal?.aborted) {
        let flight = inFlightColdObservations.get(sessionId)
        if (flight === undefined || flight.query !== query || flight.done) {
          const controller = new AbortController()
          flight = { query, controller, waiters: 0, done: false, promise: null }
          inFlightColdObservations.set(sessionId, flight)
          const currentFlight = flight
          currentFlight.promise = (async () => {
            let obs
            try {
              obs = await query.observeSession(sessionId, { projectionMode: 'none', signal: controller.signal })
              const events = Array.isArray(obs?.events) ? [...obs.events] : []
              const isPrepared = obs?.source === 'prepared'
              const source = isPrepared ? 'persisted' : (obs?.source === 'live' ? 'live' : 'unknown')
              return { status: 'ok', events, persisted: isPrepared, source }
            } catch (error) {
              if (isMissingSessionError(error) || isNotFoundSessionError(error)) {
                return { status: 'not_found', events: [], persisted: true, source: 'persisted' }
              }
              return { status: 'error', error }
            } finally {
              currentFlight.done = true
              if (inFlightColdObservations.get(sessionId) === currentFlight) {
                inFlightColdObservations.delete(sessionId)
              }
              try { obs?.[Symbol.dispose]?.() } catch {}
            }
          })()
        }
        const shared = await awaitColdObservationFlight(sessionId, flight, signal)
        if (shared.status === 'ok') {
          return preferLiveIfNewer({ ...shared, events: [...shared.events] })
        }
        if (shared.status === 'not_found') {
          return preferLiveIfNewer({ ...shared, events: [] })
        }
        return shared
      }
      let obs
      try {
        obs = await query.observeSession(sessionId, { projectionMode: 'none', signal })
        const events = Array.isArray(obs?.events) ? [...obs.events] : []
        const isPrepared = obs?.source === 'prepared'
        const source = isPrepared ? 'persisted' : (obs?.source === 'live' ? 'live' : 'unknown')
        return preferLiveIfNewer({ status: 'ok', events, persisted: isPrepared, source })
      } catch (error) {
        if (isMissingSessionError(error) || isNotFoundSessionError(error)) {
          return preferLiveIfNewer({ status: 'not_found', events: [], persisted: true, source: 'persisted' })
        }
        return { status: 'error', error }
      } finally {
        try { obs?.[Symbol.dispose]?.() } catch {}
      }
    }
    const persistence = serviceOf(ctx, 'sessionPersistence')
    if (typeof persistence?.open === 'function' && getLiveSession() === undefined) {
      let handle
      try {
        handle = await persistence.open(sessionId, 'read', signal ? { signal } : undefined)
        const read = await handle.read(0, undefined, signal ? { signal } : undefined)
        const events = Array.isArray(read?.events) ? [...read.events] : []
        const stayedCold = getLiveSession() === undefined
        return preferLiveIfNewer({
          status: 'ok',
          events,
          persisted: stayedCold,
          source: stayedCold ? 'persisted' : 'unknown',
        })
      } catch (error) {
        if (error?.name === 'SessionPersistenceNotFoundError' || isMissingSessionError(error) || isNotFoundSessionError(error)) {
          return preferLiveIfNewer({ status: 'not_found', events: [], persisted: true, source: 'persisted' })
        }
        return { status: 'error', error }
      } finally {
        try { await handle?.close?.() } catch {}
      }
    }
    if (typeof query?.inspectSession === 'function') {
      try {
        const events = await query.inspectSession(sessionId, session => session?.snapshotEvents?.() ?? [], signal)
        return preferLiveIfNewer({ status: 'ok', events: Array.isArray(events) ? events : [], persisted: false, source: 'unknown' })
      } catch (error) {
        if (isMissingSessionError(error) || isNotFoundSessionError(error)) {
          return preferLiveIfNewer({ status: 'not_found', events: [], persisted: false, source: 'unknown' })
        }
        return { status: 'error', error }
      }
    }
    if (typeof query?.readSession === 'function') {
      try {
        const seen = await query.readSession(sessionId)
        return preferLiveIfNewer({ status: 'ok', events: Array.isArray(seen?.events) ? seen.events : [], persisted: false, source: 'unknown' })
      } catch (error) {
        if (isMissingSessionError(error) || isNotFoundSessionError(error)) {
          return preferLiveIfNewer({ status: 'not_found', events: [], persisted: false, source: 'unknown' })
        }
        return { status: 'error', error }
      }
    }
    const controller = ctx.sessionController
    if (typeof controller?.inspect === 'function') {
      try {
        const seen = await controller.inspect(sessionId, signal)
        return preferLiveIfNewer({ status: 'ok', events: Array.isArray(seen?.events) ? seen.events : [], persisted: false, source: 'unknown' })
      } catch (error) {
        if (isMissingSessionError(error) || isNotFoundSessionError(error)) {
          return preferLiveIfNewer({ status: 'not_found', events: [], persisted: false, source: 'unknown' })
        }
        return { status: 'error', error }
      }
    }
    if (typeof ctx.sessionController?.page === 'function' && typeof rt.eventsBackwards === 'function') {
      try {
        const collected = []
        const read = {}
        for await (const event of rt.eventsBackwards(sessionId, signal, 50, read)) {
          collected.push(event)
        }
        collected.reverse()
        if (collected.length === 0 && read.complete) {
          return preferLiveIfNewer({ status: 'not_found', events: [], persisted: false, source: 'unknown' })
        }
        return preferLiveIfNewer({ status: 'ok', events: collected, persisted: false, source: 'unknown' })
      } catch (error) {
        if (isMissingSessionError(error) || isNotFoundSessionError(error)) {
          return preferLiveIfNewer({ status: 'not_found', events: [], persisted: false, source: 'unknown' })
        }
        return { status: 'error', error }
      }
    }
    if (!preferPersisted && Array.isArray(liveEvents)) {
      return { status: 'ok', events: liveEvents, persisted: false, source: 'live' }
    }
    return { status: 'unavailable' }
  }

  // Rebinds any SQLite works attached to `fromSessionId` onto `toSessionId` so unread
  // zero-wake notes survive part switches and missing-session recovery (#2004).
  const moveSilentNotes = async (fromSessionId, toSessionId) => {
    if (typeof fromSessionId !== 'string' || fromSessionId === '' || typeof toSessionId !== 'string' || toSessionId === '' || fromSessionId === toSessionId) return
    invalidateSessionNoteEventCache(fromSessionId)
    invalidateSessionNoteEventCache(toSessionId)
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!coordDb || coordDb.readonly || coordDb.isClosed()) return
    try {
      const works = coordDb.listWorks({ limit: 500 }).filter(w => w.sessionId === fromSessionId)
      if (works.length > 0) {
        coordDb.transaction(() => {
          for (const w of works) coordDb.rebindSession(w.workId, toSessionId)
        })
      }
    } catch { /* best-effort */ }
  }

  function retireForegroundNotes(botId, freshId) {
    invalidateSessionNoteEventCache(freshId)
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!coordDb || coordDb.readonly || coordDb.isClosed()) return
    const work = coordDb.getForegroundWork(botId)
    if (work === undefined) return
    coordDb.transaction(() => {
      for (const note of coordDb.listInbox(work.workId, { unreadOnly: true, kind: 'note', limit: Infinity })) {
        if (note.kind === 'note' && !currentNote(work, note)) coordDb.ackInboxSeq(work.workId, note.seq)
      }
      coordDb.rebindSession(work.workId, freshId)
    })
  }

  function rotateCoordRetryDelivery({ sessionId, workId, claimToken, expectedDeliveryKey, nextDeliveryKey }) {
    if (typeof workId !== 'string' || workId === '' || typeof nextDeliveryKey !== 'string' || nextDeliveryKey === '') {
      return false
    }
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (isStopped(coordDb) || typeof coordDb.rotateDeliveryKey !== 'function') return false
    const active = typeof sessionId === 'string' && sessionId !== '' ? activeClaims.get(sessionId) : undefined
    if (active !== undefined) {
      if (active.workId !== workId) return false
      if (typeof claimToken === 'string' && claimToken !== '' && active.claimToken !== claimToken) return false
      if (typeof expectedDeliveryKey === 'string' && expectedDeliveryKey !== '' && active.deliveryKey !== expectedDeliveryKey) return false
    }
    const res = coordDb.rotateDeliveryKey({ workId, claimToken, expectedDeliveryKey, nextDeliveryKey })
    if (res?.rotated !== true) return false
    if (active !== undefined && active.workId === workId) {
      active.deliveryKey = nextDeliveryKey
    }
    return true
  }

  Object.assign(rt, {
    dshCapabilities,
    kickScheduler,
    reconcileScheduler,
    recoverStrandedRunningWork,
    recoverStrandedRunningWorkAsync,
    isPendingAttachWork: workId => pendingAttachWorks.has(workId),
    awaitPendingTurnVerification: async (workId) => {
      if (typeof workId !== 'string' || workId === '') return
      const pending = pendingTurnVerifications.get(workId)
      if (pending !== undefined) await pending.catch(() => {})
    },
    dispatchNote,
    drainPendingNotes,
    moveSilentNotes,
    movePartDeliveryClaim,
    noteHeldPartDeliveryRecovery,
    retireForegroundNotes,
    queryDeliveryStatus,
    readSessionEvidence,
    registerPromptGate,
    yieldToolTurn,
    wasFallbackYielded,
    abortWorkExecution,
    markWorkDeliveredPairs,
    hasActiveWorkClaim(workId, claimToken) {
      if (typeof workId !== 'string' || workId === '') return false
      const sid = activeWorkClaims.get(workId)
      if (sid === undefined) return false
      const claim = activeClaims.get(sid)
      if (claim === undefined || claim.workId !== workId) return false
      return claimToken === undefined || claim.claimToken === claimToken
    },
    hasActiveSessionClaim(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return false
      return pruneStaleActiveClaim(sessionId) !== undefined
    },
    adoptActiveDelivery,
    seedAdoptedLiveTurnEvidence,
    adoptDirectContinuation,
    rotateCoordRetryDelivery,
    sendDirectContinuation,
    scanPendingDirectContinuations,
    adoptQueuedDelivery: (work, sessionId) => adoptActiveDelivery(work, sessionId, { status: 'queued' }),
    onWorkSettled,
    emitWorkSettled,
    settleUnadmittedDelivery(sessionId, turn, info, failure, { toolCount } = {}) {
      const active = activeClaims.get(sessionId)
      if (active !== undefined && !infoMatchesClaim(info, active)) return false
      notifyTurnLifecycle({
        type: failure === undefined ? 'turn/aborted' : 'turn/failed', sessionId, turn, info,
        reasonKind: failure === undefined ? 'aborted' : 'error',
        isUserTurn: false, hadUserMessage: false,
        ...(Number.isFinite(toolCount) ? { toolCount } : {}),
        ...(failure === undefined ? {} : { failure }),
      })
      return true
    },
    notifyTurnLifecycle,
  })
  const initialCoordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
  if (initialCoordDb && !initialCoordDb.isClosed?.()) hookCoordDbTimerCleanup(initialCoordDb)
}
