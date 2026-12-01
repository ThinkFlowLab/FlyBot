// Unified DSH execution adapter (D1–D4 dual-mode with 0.2.2-rc.5 fallback) and single
// coordination scheduler pump consuming `rt.coordDb` ready cards in strict priority order.
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { HISTORY_TIMEOUT_MS, MESSAGE_INLINE_MAX, SOURCE_KIND, TEXT_KEPT } from './constants.js'
import { isContextOnlySource } from './context-messages.js'
import { headOf, textOf } from './text.js'
import { serviceOf } from './services.js'
import { isMissingSessionError } from './threads.js'
import { providerRetryAfterMsOf } from './overload.js'
import { answerSender, BLOCKING_CODES } from './turns.js'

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

const INTERRUPTED_TOOL_ERROR_CODES = new Set(['TOOL_OUTCOME_UNKNOWN', 'TOOL_NOT_STARTED'])
const TRANSIENT_FAILURE_CODES = new Set(['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED', 'EMPTY_RESPONSE', 'MALFORMED_RESPONSE', 'LOCAL_AGENT_BUSY'])
const TRANSIENT_HTTP_STATUSES = new Set([429, 500, 502, 503, 504, 529])
const TRANSIENT_RETRY_MAX_ATTEMPTS = 3
const TRANSIENT_RETRY_INITIAL_DELAY_MS = 500
const TRANSIENT_RETRY_MAX_DELAY_MS = 10_000
const TRANSIENT_CAPACITY_MESSAGE = /(?:overloaded|at capacity)/i
const PERMANENT_FAILURE_CODES = new Set([
  'BAD_REQUEST', 'INVALID_REQUEST', 'INVALID_MODEL', 'UNKNOWN_MODEL', 'NO_ADAPTER',
  'MODEL_UNSUPPORTED', 'UNSUPPORTED_CONTENT', 'UNSUPPORTED_OPTION', 'INVALID_CONFIG',
  'CONTENT_POLICY', 'CONTENT_REFUSED', 'HOSTED_ENGINE_ROUTE',
])
const PERMANENT_HTTP_STATUSES = new Set([400, 401, 402, 403, 404, 422])
const PERMANENT_FAILURE_MESSAGE = /(?:insufficient[_ -]?quota|billing|invalid[_ -]?api[_ -]?key|invalid model)/i

const httpStatusOf = (failure) => {
  if (Number.isInteger(failure?.status)) return failure.status
  const matched = /^HTTP_(\d{3})$/.exec(failure?.code ?? '')
  return matched === null ? undefined : Number(matched[1])
}

const failureText = failure => [
  failure?.code,
  failure?.message,
  failure?.type,
  failure?.error?.code,
  failure?.error?.message,
  failure?.details?.type,
  failure?.details?.error?.type,
  failure?.details?.error?.message,
].filter(value => typeof value === 'string' && value !== '').join('\n')

const isPermanentTurnFailure = (failure) => {
  const code = failure?.code
  if (typeof code === 'string' && PERMANENT_FAILURE_CODES.has(code)) return true
  if (PERMANENT_HTTP_STATUSES.has(httpStatusOf(failure))) return true
  return PERMANENT_FAILURE_MESSAGE.test(failureText(failure))
}

const isTransientTurnFailure = (failure) => {
  const code = failure?.code
  if (typeof code !== 'string' || code === '' || BLOCKING_CODES.has(code) || code === 'CONTEXT_WINDOW_EXCEEDED') return false
  if (isPermanentTurnFailure(failure)) return false
  if (TRANSIENT_FAILURE_CODES.has(code) || TRANSIENT_HTTP_STATUSES.has(httpStatusOf(failure))) return true
  return TRANSIENT_CAPACITY_MESSAGE.test(failure?.message ?? '')
}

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
              } else if (currentTurn !== undefined) {
                // Claimed into the active turn before user/message is logged (B3/B4 crash window).
                targetTurn = currentTurn
                state = 'claimed'
              }
            }
          }
        }
        for (const msg of inserted) {
          if (matchesIdempotency(msg?.source, wantedKey)) {
            matchedMessageId = msg.id
            if (!consumed) state = 'queued'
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

export function install(rt) {
  const { ctx } = rt

  /** @type {Set<(event: any) => void>} */
  const workSettledListeners = new Set()
  /** @type {Array<(payload: any) => Promise<any> | any>} */
  const promptGates = []
  /** @type {Map<string, {workId:string, claimToken:string, claimedRevision:number, claimedInboxSeq:number, deliveryKey:string, throughSeq:number, logicalAddress:string}>} */
  const activeClaims = new Map()
  /** @type {Map<string, string>} workId -> sessionId */
  const activeWorkClaims = new Map()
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

  const deliveryEvidenceKeys = (source) => [
    source?.idempotencyKey,
    source?.rpcId,
    source?.exchangeId,
    source?.transferId,
  ].filter(key => typeof key === 'string' && key !== '')

  const sourceClaimsDeliveryKey = (source, deliveryKey) => (
    typeof deliveryKey === 'string' && deliveryKey !== '' && deliveryEvidenceKeys(source).includes(deliveryKey)
  )

  const recordTurnDeliveryEvidence = (sessionId, turn, source) => {
    if (!Number.isInteger(turn)) return
    let observed = turnObservedUserMessages.get(sessionId)
    if (observed === undefined) turnObservedUserMessages.set(sessionId, observed = new Set())
    observed.add(turn)
    if (observed.size > 80) observed.delete(observed.values().next().value)
    const keys = deliveryEvidenceKeys(source)
    if (keys.length === 0) return
    let byTurn = turnDeliveryEvidence.get(sessionId)
    if (byTurn === undefined) turnDeliveryEvidence.set(sessionId, byTurn = new Map())
    let evidence = byTurn.get(turn)
    if (evidence === undefined) byTurn.set(turn, evidence = new Set())
    for (const key of keys) evidence.add(key)
    if (byTurn.size > 80) byTurn.delete(byTurn.keys().next().value)
  }

  const isDeliveryQueuedInLiveInbox = (sessionId, deliveryKey) => {
    if (typeof deliveryKey !== 'string' || deliveryKey === '') return false
    const inbox = serviceOf(ctx, 'agents')?.get?.(sessionId)?.inbox
    if (!inbox) return false
    for (const bucket of [inbox.nextStep, inbox.nextTurn]) {
      for (const msg of Array.isArray(bucket) ? bucket : []) {
        if (matchesIdempotency(msg?.source, deliveryKey)) return true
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

  // D1 fallback + D4 fallback pre-step hook (never marks SQLite notes read in pre-step; waits for user/message).
  ctx.on('agent/pre-step', async ({ agent, step, messages, signal }, next) => {
    const id = agent?.id ?? agent?.session?.id
    if (id !== undefined && step > 1 && fallbackYieldedSessions.has(id)) {
      return { kind: 'enter', messages: [] }
    }
    const decision = await next()
    if (decision?.kind === 'reject' || signal?.aborted || !Array.isArray(decision?.messages)) return decision
    if (step !== 1 || id === undefined) return decision
    if (!decision.messages.some(isWakingPreStepMessage) || (Array.isArray(messages) && !messages.some(isWakingPreStepMessage))) {
      return decision
    }
    if (dshCapabilities(agent).zeroWakeNote) return decision
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!coordDb || coordDb.isClosed()) return decision
    const noteWorks = []
    const seenWorkIds = new Set()
    const addNoteWork = (w) => {
      if (w && !seenWorkIds.has(w.workId)) {
        seenWorkIds.add(w.workId)
        noteWorks.push(w)
      }
    }
    const botId = rt.chatOwners?.get?.(id)
    if (botId !== undefined) addNoteWork(coordDb.getForegroundWork(botId))
    addNoteWork(coordDb.getWorkBySessionId(id))
    if (noteWorks.length === 0) return decision
    const unreadNotes = []
    for (const w of noteWorks) {
      for (const m of coordDb.listInbox(w.workId, { unreadOnly: true })) {
        if (m.kind === 'note') unreadNotes.push({ workId: w.workId, note: m })
      }
    }
    if (unreadNotes.length === 0) return decision

    const alreadyKeys = new Set(decision.messages.map(m => m?.source?.idempotencyKey ?? m?.source?.exchangeId).filter(Boolean))
    const toPrepend = []
    const attachedEntries = []
    for (const { workId: noteWorkId, note } of unreadNotes) {
      const key = note.dshIdempotencyKey ?? note.dedupKey ?? `coord-note:${noteWorkId}:${note.seq}`
      if (alreadyKeys.has(key)) continue
      alreadyKeys.add(key)
      const text = note.payload?.renderedText ?? note.bodyPreview ?? ''
      if (text === '') continue
      toPrepend.push(createUserMessage({
        content: [{ type: 'text', text }],
        source: {
          kind: SOURCE_KIND,
          form: 'relay',
          role: 'note',
          silent: true,
          idempotencyKey: key,
          coordWorkId: noteWorkId,
          coordNoteSeq: note.seq,
          ...(note.senderBotId ? { senderSessionId: note.senderBotId } : {}),
        },
      }))
      attachedEntries.push({ workId: noteWorkId, seq: note.seq })
    }
    if (toPrepend.length === 0) return decision
    pendingFallbackNoteAcks.set(id, { entries: attachedEntries })
    return {
      ...decision,
      messages: [...toPrepend, ...decision.messages],
    }
  })

  // D1: Zero-wake silent note delivery.
  async function dispatchNote(target, msgSpec, opts = {}) {
    const coordDb = rt.coordDb
    const idempotencyKey = opts.idempotencyKey ?? opts.dedupKey ?? msgSpec?.source?.idempotencyKey ?? msgSpec?.source?.exchangeId ?? `note_${randomUUID()}`
    let workId = opts.workId
    let sessionId = opts.sessionId
    if (!workId && coordDb && !coordDb.isClosed()) {
      if (typeof target === 'string' && target !== '') {
        const byId = coordDb.getWork(target)
        const byAddr = byId ?? coordDb.getWorkByLogicalAddress(target)
        const bySess = byAddr ?? coordDb.getWorkBySessionId(target)
        workId = bySess?.workId
        sessionId ??= bySess?.sessionId
        if (!workId && !coordDb.readonly) {
          const fgBotId = target.startsWith('fg:') ? target.slice(3)
            : (target.startsWith('foreground:') ? target.slice('foreground:'.length) : undefined)
          const fgBot = fgBotId ? rt.botOf?.(fgBotId) : undefined
          if (fgBot !== undefined) {
            const ensured = coordDb.ensureForegroundWork({
              botId: fgBot.id,
              sessionId: sessionId ?? rt.chatOf?.(fgBot.id) ?? fgBot.sessionId ?? null,
              privacyScoped: fgBot.private === true,
              visibility: fgBot.private === true ? 'private' : 'private',
            }).work
            workId = ensured.workId
            sessionId ??= ensured.sessionId
          }
        }
      }
    }
    if (!sessionId && typeof target === 'string') {
      sessionId = rt.resolveLogicalSession?.(target) ?? target
    }

    let queuedInDb = false
    let noteSeq
    if (workId && coordDb && !coordDb.readonly && !coordDb.isClosed()) {
      const renderedText = typeof msgSpec === 'string'
        ? msgSpec
        : (typeof msgSpec?.text === 'string' ? msgSpec.text : textOf(msgSpec?.content))
      const recv = coordDb.receiveMessage({
        workId,
        kind: 'note',
        dedupKey: opts.dedupKey ?? idempotencyKey,
        senderAddress: opts.senderAddress,
        senderBotId: opts.senderBotId,
        bodyPreview: opts.bodyPreview ?? renderedText.slice(0, 400),
        payload: { ...(opts.payload ?? {}), renderedText },
        dshIdempotencyKey: idempotencyKey,
        wake: false,
      })
      noteSeq = recv?.message?.seq
      queuedInDb = true
    }

    if (sessionId) {
      const liveAgent = ctx.get?.('agents')?.get?.(sessionId)
      const agent = liveAgent ?? (dshCapabilities().zeroWakeNote ? await rt.resolveAgent?.(sessionId).catch(() => undefined) : undefined)
      if (agent && typeof agent.appendNote === 'function') {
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
            ...(workId ? { coordWorkId: workId } : {}),
            ...(Number.isInteger(noteSeq) ? { coordNoteSeq: noteSeq } : {}),
          },
        }
        agent.appendNote(userMessage, { idempotencyKey })
        await ctx.sessions?.flush?.(agent.session).catch(() => {})
        return { delivered: true, queuedInDb, idempotencyKey }
      }
    }
    return { delivered: false, queuedInDb, idempotencyKey }
  }

  // Detects when DSH skipped indexing a corrupt persisted `.jsonl` file on disk and
  // reported `SESSION_QUERY_SESSION_NOT_FOUND` / `session/not-found`: in that case
  // cold-read MUST fail closed (`session/log_unreadable`) so recovery pauses as
  // `needs_verification` rather than fabricating `not_found` and blindly re-running.
  const hasPersistedSessionFileOnDisk = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    const roots = new Set()
    const persistenceRoot = ctx.get?.('sessionPersistence')?.root
    if (typeof persistenceRoot === 'string' && persistenceRoot !== '') roots.add(persistenceRoot)
    if (typeof rt.dshHome === 'string' && rt.dshHome !== '') roots.add(join(rt.dshHome, 'sessions'))
    if (typeof rt.home === 'string' && rt.home !== '') {
      roots.add(join(rt.home, 'sessions'))
      roots.add(join(dirname(rt.home), 'sessions'))
    }
    const matchesSessionFile = (name) => (
      name === `${sessionId}.jsonl`
      || name.startsWith(`${sessionId}.jsonl.`)
      || name.endsWith(`-${sessionId}.jsonl`)
      || name.endsWith(`_${sessionId}.jsonl`)
      || name.includes(`-${sessionId}.jsonl.`)
      || name.includes(`_${sessionId}.jsonl.`)
    )
    const hasJsonlInDir = (dir) => {
      try {
        return readdirSync(dir, { withFileTypes: true }).some(
          item => item.isFile() && (item.name.endsWith('.jsonl') || item.name.includes('.jsonl.')),
        )
      } catch {
        return false
      }
    }
    const scanDir = (dir, depth) => {
      if (depth > 3 || !existsSync(dir)) return false
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return false
      }
      for (const entry of entries) {
        if (entry.isFile() && matchesSessionFile(entry.name)) return true
        if (entry.isDirectory()) {
          const full = join(dir, entry.name)
          // Real DSH JSONL layout: `<sessionsRoot>/<cwdKey>/<sessionId>/session.v4.jsonl[.zst]`
          if (entry.name === sessionId && hasJsonlInDir(full)) return true
          if (scanDir(full, depth + 1)) return true
        }
      }
      return false
    }
    for (const root of roots) {
      if (scanDir(root, 0)) return true
    }
    return false
  }

  const handleNotFoundSessionError = (sessionId, error) => {
    if (hasPersistedSessionFileOnDisk(sessionId)) {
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
    if (!hasPersistedSessionFileOnDisk(sessionId)) return result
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
      try {
        for (let i = 0; i < 20; i += 1) {
          const page = await ctx.sessionController.page({
            address: { kind: 'session', sessionId },
            ...(beforeSeq !== undefined ? { beforeSeq } : {}),
            maxMessages: 200,
          }, signal)
          const events = (page.records ?? []).map(r => r.event).filter(Boolean)
          if (events.length > 0) pages.push(events)
          if (!page.hasMore || events.length === 0) break
          beforeSeq = events[0].seq
        }
      } catch (error) {
        if (isNotFoundSessionError(error)) return handleNotFoundSessionError(sessionId, error)
        throw error
      }
      return inspectDeliveryStatusFromEvents(pages.reverse().flat(), query, { liveStatus: effectiveLiveStatus })
    }
    return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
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
  /** @type {Map<string, Promise<void>>} workId -> in-flight async D2 pre-commit ownership check */
  const pendingTurnVerifications = new Map()
  /** @type {ReturnType<typeof setTimeout> | null} */
  let retryTimer = null
  let retryDelayMs = SCHEDULER_RETRY_INITIAL_MS
  /** @type {ReturnType<typeof setInterval> | null} */
  let reconcileTimer = null
  const idleWatchers = new Set()
  const isStopped = (db) => {
    if (db) hookCoordDbTimerCleanup(db)
    return disposed || !db || db.readonly || db.isClosed()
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
      const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      if (isStopped(coordDb)) return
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
        if (!isStopped(coordDb)) rt.warn?.('ds-bot: transient retry for work %s failed: %s', workId, error?.message ?? error)
      }
    }, boundedDelay)
    timer.unref?.()
    transientRetryTimers.set(workId, { retryId, timer })
  }

  const pauseForTransientRetry = (coordDb, work, active, failure, hadUserMessage, retryCount) => {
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
    coordDb.transaction(() => {
      yielded = coordDb.yieldWork({
        workId: work.workId,
        claimToken: active.claimToken,
        nextStatus: exceedsCap ? 'needs_verification' : 'paused',
        expectedRevision: active.claimedRevision,
        expectedInboxSeq: active.claimedInboxSeq,
        ...(hadUserMessage === true ? { ackThroughSeq: active.throughSeq } : {}),
        pauseReason: exceedsCap ? 'transient_failure_retry_after_exceeds_cap' : 'transient_failure_retry',
        pauseDetail: exceedsCap
          ? { ...pauseDetail, message: `Provider asked to wait ${Math.ceil(delay.providerDelayMs)}ms, above the automatic retry wait cap` }
          : pauseDetail,
      })
      if (yielded.yielded === true) {
        coordDb.updateApiMeta?.(work.workId, current => ({ ...current, transientRetryCount: retryCount }))
      }
    })
    if (yielded.yielded !== true) return false
    if (!exceedsCap) armTransientRetryTimer(work.workId, retryId, delay.delayMs)
    return true
  }

  const listAllPausedWorks = (coordDb) => coordDb.listWorks({ statuses: ['paused'], limit: null })

  let transientRetryRestoreNeeded = true
  const restoreTransientRetries = () => {
    if (disposed || !transientRetryRestoreNeeded || rt.readOnly?.() !== undefined) return
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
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

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  const clearReconcileTimer = () => {
    if (reconcileTimer !== null) {
      clearInterval(reconcileTimer)
      reconcileTimer = null
    }
  }

  const isSessionTurnLive = (sessionId) => {
    const liveAgent = ctx.get?.('agents')?.get?.(sessionId)
    if (liveAgent?.status === 'running') return true
    if (rt.live?.get?.(sessionId)?.turn !== undefined) return true
    return false
  }

  const pruneStaleActiveClaim = (sessionId) => {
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
      const stale = terminal || (released && !isSessionTurnLive(sessionId))
      if (stale) {
        if (stoppingWorkIds.has(claim.workId)) return claim
        activeClaims.delete(sessionId)
        if (activeWorkClaims.get(claim.workId) === sessionId) activeWorkClaims.delete(claim.workId)
        return undefined
      }
    }
    return claim
  }

  const collectBusySessions = () => {
    const busy = new Set()
    for (const sid of [...activeClaims.keys()]) {
      if (pruneStaleActiveClaim(sid) !== undefined) busy.add(sid)
    }
    return busy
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
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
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
      retryDelayMs = initialMs
      return
    }
    watchBusySessionsForIdle()
    if (madeProgress) retryDelayMs = initialMs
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

  const collectExternalWaitSessions = (coordDb) => {
    const busy = collectBusySessions()
    try {
      const waitingWorks = coordDb.listWorks({ status: 'waiting', limit: null })
      for (const work of waitingWorks) {
        const sid = work.sessionId
        if (!sid || busy.has(sid)) continue
        if ((rt.runningJobs?.(sid)?.length ?? 0) > 0
          || rt.hasSubagents?.(sid) === true
          || rt.waitsForApproval?.(sid) === true) {
          busy.add(sid)
        }
      }
    } catch { /* best-effort */ }
    return busy
  }

  // Level-triggered runtime reconciler: scans SQLite directly for invariants that
  // edge-triggered events can miss (stale required waits on active works, missing ready
  // rows, unblocked unread inbox items, and stale in-memory activeClaims) and pumps the
  // scheduler whenever work is healed or still ready (#2808).
  const reconcileScheduler = ({ reason = 'runtime_reconcile', kick = true } = {}) => {
    if (disposed || rt.readOnly?.() !== undefined) return { swept: 0, kicked: false }
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (isStopped(coordDb)) return { swept: 0, kicked: false }
    const busySessionIds = collectExternalWaitSessions(coordDb)
    let healed = { swept: 0, cancelledWaits: 0, archivedCalls: 0, results: [] }
    if (typeof coordDb.reconcileRuntimeInvariants === 'function') {
      try {
        healed = coordDb.reconcileRuntimeInvariants({ reason, busySessionIds })
      } catch (error) {
        if (!disposed && error?.code !== 'coordination/closed') {
          rt.warn?.('ds-bot: runtime coordination reconcile failed: %s', error?.message ?? error)
        }
        return { swept: 0, kicked: false }
      }
    }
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
    return { ...healed, hasReady, kicked: shouldKick }
  }

  const ensureReconcileTimer = () => {
    if (disposed || reconcileTimer !== null || rt.readOnly?.() !== undefined) return
    const configured = rt.schedulerReconcileIntervalMs
    if (configured === 0) return
    const intervalMs = Math.max(50, Number(configured) || SCHEDULER_RECONCILE_INTERVAL_MS)
    reconcileTimer = setInterval(() => {
      if (disposed) {
        clearReconcileTimer()
        return
      }
      if (pumping !== null || rt.isAdoptingLiveWork?.() === true) return
      reconcileScheduler({ reason: 'periodic_reconcile' })
    }, intervalMs)
    reconcileTimer.unref?.()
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
  const markWorkDeliveredPairs = (workOrId, throughSeq, sessionId) => {
    if (typeof rt.markPairExchangeDelivered !== 'function') return
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!coordDb || coordDb.isClosed?.()) return
    const work = typeof workOrId === 'string' ? coordDb.getWork(workOrId) : workOrId
    if (!work) return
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

  async function dispatchClaimedWork(claim, { onError } = {}) {
    const coordDb = rt.coordDb
    if (isStopped(coordDb)) return 'stopped'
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
    const explicitSessionId = work.kind === 'foreground'
      ? unreadMessages.find(m => typeof m.payload?.sessionId === 'string' && m.payload.sessionId !== '')?.payload?.sessionId
      : undefined
    const sessionId = explicitSessionId ?? rt.resolveLogicalSession?.(work.logicalAddress) ?? work.sessionId
    if (!sessionId) {
      if (work.kind !== 'foreground') {
        const res = coordDb.settleWork({
          workId: work.workId,
          outcome: 'failed',
          force: true,
          error: { code: 'coordination/unresolvable_address', message: `No active session for ${work.logicalAddress}` },
        })
        if (res.settled) emitWorkSettled({ outcome: 'failed', ...res })
      } else {
        coordDb.yieldWork({ workId: work.workId, claimToken, nextStatus: 'idle', expectedRevision: claimedRevision, expectedInboxSeq: claimedInboxSeq })
      }
      return 'settled'
    }

    // Enforce strict 1:1 active claim mutual exclusion on every session (DSH & local CLI alike),
    // never stealing a session already running a user turn, plus exclusive workspace boundary for local CLI engines.
    const cliCap = rt.localAgentCapability?.(work.botId)
    if (pruneStaleActiveClaim(sessionId) !== undefined) {
      coordDb.requeueInterruptedWork(work.workId, { reason: cliCap?.serialPerSession ? 'cli_session_busy' : 'session_busy' })
      return 'deferred'
    }
    if (cliCap?.exclusiveWorkspace && work.kind !== 'foreground' && work.workspaceDir) {
      for (const active of activeClaims.values()) {
        const runningWork = coordDb.getWork(active.workId)
        if (runningWork && runningWork.botId === work.botId && runningWork.workspaceDir === work.workspaceDir) {
          coordDb.requeueInterruptedWork(work.workId, { reason: 'cli_workspace_busy' })
          return 'deferred'
        }
      }
    }

    if (!explicitSessionId && sessionId !== work.sessionId) {
      coordDb.rebindSession(work.workId, sessionId)
    }

    const throughSeq = claimedInboxSeq
    const { deliveryKey } = coordDb.beginDeliveryAttempt({
      workId: work.workId,
      claimToken,
      throughSeq,
      sessionId,
    })

    const claimRecord = {
      workId: work.workId,
      claimToken,
      claimedRevision,
      claimedInboxSeq,
      deliveryKey,
      throughSeq,
      logicalAddress: work.logicalAddress,
    }
    activeClaims.set(sessionId, claimRecord)
    activeWorkClaims.set(work.workId, sessionId)

    let enqueued = false
    try {
      await rt.ensureCapabilities?.(sessionId)
      if (isStopped(coordDb)) {
        if (activeClaims.get(sessionId) === claimRecord) activeClaims.delete(sessionId)
        if (activeWorkClaims.get(work.workId) === sessionId) activeWorkClaims.delete(work.workId)
        return 'stopped'
      }
      const agent = await rt.resolveAgent(sessionId)
      if (isStopped(coordDb)) {
        if (activeClaims.get(sessionId) === claimRecord) activeClaims.delete(sessionId)
        if (activeWorkClaims.get(work.workId) === sessionId) activeWorkClaims.delete(work.workId)
        return 'stopped'
      }
      const caps = dshCapabilities(agent)

      if (notes.length > 0 && caps.zeroWakeNote && typeof agent.appendNote === 'function') {
        for (const note of notes) {
          const text = note.payload?.renderedText ?? note.bodyPreview ?? ''
          if (text === '') continue
          const noteKey = note.dshIdempotencyKey ?? note.dedupKey ?? `coord-note:${work.workId}:${note.seq}`
          agent.appendNote(createUserMessage({
            content: [{ type: 'text', text }],
            source: {
              kind: SOURCE_KIND,
              form: 'relay',
              role: 'note',
              silent: true,
              idempotencyKey: noteKey,
              coordWorkId: work.workId,
              coordNoteSeq: note.seq,
            },
          }), { idempotencyKey: noteKey })
        }
      }

      const body = formatInboxBatch(work, unreadMessages)
      const lastMsg = unreadMessages.at(-1)
      const msgPayload = lastMsg?.payload ?? {}
      const extraSource = msgPayload.source && typeof msgPayload.source === 'object' ? msgPayload.source : {}
      const images = unreadMessages.flatMap(m => (Array.isArray(m.payload?.images) ? m.payload.images : []))
      const files = unreadMessages.flatMap(m => [
        ...(Array.isArray(m.payload?.files) ? m.payload.files : []),
        ...(Array.isArray(m.payload?.workMeta?.files) && !Array.isArray(m.payload?.files) ? m.payload.workMeta.files : []),
      ])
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
      const resolvedWorkField = work.kind !== 'foreground'
        ? work.workId
        : (typeof msgPayload.work === 'string' && !msgPayload.work.startsWith('fg:') ? msgPayload.work : undefined)
      const exchangeId = msgPayload.exchangeId ?? deliveryKey
      const message = createUserMessage({
        content: [
          { type: 'text', text: body || '(continue work)' },
          ...images.map(attachment => ({ type: 'image', attachment })),
          ...files.map(attachment => ({ type: 'file', attachment })),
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
          coordThroughSeq: throughSeq,
          coordRevision: claimedRevision,
          ...(resolvedWorkField ? { work: resolvedWorkField } : {}),
          ...(resolvedRoomId ? { roomId: resolvedRoomId } : {}),
          ...(resolvedWorkRef ? { workRef: resolvedWorkRef } : {}),
          ...(resolvedReplyTo ? { replyTo: resolvedReplyTo } : {}),
          ...(resolvedSenderName ? { senderName: resolvedSenderName } : {}),
          ...(resolvedImOrigin ? { imOrigin: resolvedImOrigin } : {}),
          ...(resolvedLength !== undefined ? { length: resolvedLength } : {}),
          ...(lastMsg?.senderBotId ? { senderSessionId: lastMsg.senderBotId } : {}),
        },
      })

      const latestBeforeSend = coordDb.getWork(work.workId)
      const stillOwnsClaim = latestBeforeSend?.status === 'running'
        && latestBeforeSend.claimToken === claimToken
        && latestBeforeSend.activeDeliveryKey === deliveryKey
      const stillValid = stillOwnsClaim && latestBeforeSend.sessionId === sessionId
      if (!stillValid) {
        if (activeClaims.get(sessionId) === claimRecord) activeClaims.delete(sessionId)
        if (activeWorkClaims.get(work.workId) === sessionId) activeWorkClaims.delete(work.workId)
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

      const useSteer = msgPayload.steer === true && cliCap?.supportsSteer !== false
      if (useSteer && typeof agent.steer === 'function') {
        agent.steer(message, { idempotencyKey: deliveryKey })
      } else {
        agent.followup(message, { idempotencyKey: deliveryKey })
      }
      enqueued = true
      await ctx.sessions?.flush?.(agent.session)
      markBatchPairExchangesDelivered(work, unreadMessages, sessionId)
      return 'dispatched'
    } catch (error) {
      if (enqueued) {
        // Message was already enqueued into DSH live inbox before flush threw:
        // keep activeClaims & coordDb delivery intact (never drop or double-deliver).
        markBatchPairExchangesDelivered(work, unreadMessages, sessionId)
        if (error && typeof error === 'object') error.delivered = true
        rt.warn?.('ds-bot: post-enqueue flush for work %s on %s failed: %s', work.workId, sessionId, error?.message ?? error)
        onError?.(work.workId, error)
        return 'dispatched'
      }
      if (activeClaims.get(sessionId) === claimRecord) activeClaims.delete(sessionId)
      if (activeWorkClaims.get(work.workId) === sessionId) activeWorkClaims.delete(work.workId)
      if (isStopped(coordDb) || error?.code === 'coordination/closed' || error?.code === 'plugin/disposed') {
        return 'stopped'
      }
      rt.warn?.('ds-bot: dispatching work %s to %s failed: %s', work.workId, sessionId, error?.message ?? error)
      onError?.(work.workId, error)

      if (work.kind !== 'foreground' && (isNotFoundSessionError(error) || error?.code === 'bot/unknown')) {
        if (isStopped(coordDb)) return 'stopped'
        const res = coordDb.settleWork({
          workId: work.workId,
          outcome: 'failed',
          force: true,
          error: { code: error.code, message: error.message },
        })
        if (res.settled) emitWorkSettled({ outcome: 'failed', ...res })
        return 'failed'
      }

      let status
      try {
        status = await queryDeliveryStatus(sessionId, { idempotencyKey: deliveryKey })
      } catch (statusError) {
        if (isStopped(coordDb) || statusError?.code === 'coordination/closed') return 'stopped'
        rt.warn?.('ds-bot: delivery status check after dispatch error for %s failed: %s', work.workId, statusError?.message ?? statusError)
        coordDb.pauseWork(work.workId, {
          status: 'needs_verification',
          reason: 'delivery_status_unreadable',
          detail: {
            sessionId,
            deliveryKey,
            dispatchError: String(error?.message ?? error),
            statusError: String(statusError?.message ?? statusError),
          },
        })
        return 'paused'
      }

      if (isStopped(coordDb)) return 'stopped'
      if (status.status === 'running' || status.status === 'queued') {
        activeClaims.set(sessionId, claimRecord)
        activeWorkClaims.set(work.workId, sessionId)
      } else {
        coordDb.reconcileDeliveryStatus({ workId: work.workId, deliveryStatus: status })
      }
      return 'reconciled'
    }
  }

  const dispatchErrorListeners = new Map()

  function kickScheduler({ botId, workId, throwOnError = false } = {}) {
    if (disposed || rt.readOnly?.() !== undefined) return Promise.resolve()
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (isStopped(coordDb)) return Promise.resolve()
    restoreTransientRetries()
    ensureReconcileTimer()

    if (typeof workId === 'string' && workId !== '') pendingWorkIds.add(workId)
    else if (typeof botId === 'string' && botId !== '') pendingBotIds.add(botId)
    else pendingPumpAll = true

    let capturedError
    let listenerEntry
    if (throwOnError && typeof workId === 'string' && workId !== '') {
      listenerEntry = (err) => { capturedError = err }
      let set = dispatchErrorListeners.get(workId)
      if (set === undefined) dispatchErrorListeners.set(workId, set = new Set())
      set.add(listenerEntry)
    }

    if (pumping === null) {
      pumping = (async () => {
        let madeProgress = false
        try {
          while (!disposed && (pendingPumpAll || pendingWorkIds.size > 0 || pendingBotIds.size > 0)) {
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
              for (const fn of listeners) fn(err)
            }

            const claimAndDispatch = async (filter) => {
              if (rt.readOnly?.() !== undefined || isStopped(rt.coordDb)) return false
              try {
                const claim = rt.coordDb.claimReady({
                  ...filter,
                  respectWorkspaceLock: true,
                  excludeWorkIds: deferredWorkIds,
                  excludeSessionIds: collectBusySessions(),
                })
                if (!claim) return false
                const outcome = await dispatchClaimedWork(claim, { onError: notifyError })
                if (outcome === 'stopped') return false
                if (outcome === 'deferred' || outcome === 'reconciled') deferredWorkIds.add(claim.work.workId)
                if (outcome === 'dispatched' || outcome === 'settled' || outcome === 'yielded') madeProgress = true
                dispatched += 1
                return true
              } catch (error) {
                if (disposed || error?.code === 'coordination/closed') return false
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
        } finally {
          pumping = null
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
    ensureReconcileTimer()

    if (event.type === 'turn/user-message') {
      const src = event.source
      recordTurnDeliveryEvidence(sessionId, event.turn, src)
      if (src?.coordWorkId && Number.isInteger(src.coordNoteSeq)) {
        // Single-row note ack: NEVER marks earlier unread waking messages read.
        try { coordDb.ackInboxSeq(src.coordWorkId, src.coordNoteSeq, { turn: event.turn }) } catch {}
      }
      if (src?.coordWorkId && Number.isInteger(src.coordExactSeq)) {
        // Single-row exact direct-message ack (e.g. `deliverToTask` follow-up):
        // NEVER marks earlier unread `result`/`answer`/`note` messages read.
        try { coordDb.ackInboxSeq(src.coordWorkId, src.coordExactSeq, { turn: event.turn }) } catch {}
      }
      if (src?.coordWorkId && Number.isInteger(src.coordThroughSeq)) {
        try { coordDb.ackInbox(src.coordWorkId, src.coordThroughSeq, { turn: event.turn }) } catch {}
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

      let active = activeClaims.get(sessionId)
      if (active) {
        const exact = exactTurnDeliveryEvidence(sessionId, event, active.deliveryKey, turnEvidence)
        // `info` is the message that OPENED this turn (never a steered/joined one): when it
        // names this exact coordDb work, the turn is dedicated to the work regardless of
        // key bookkeeping, because within one session a turn for this work cannot overlap
        // with a newer delivery of the same work. `coordWorkId` is compared RAW: `rt.workOf`
        // deliberately strips `fg:` ids, but foreground works are exactly the coordDb works
        // a dispatch targets here.
        const openedForWork = event.info !== undefined && event.info.coordWorkId !== undefined
          && (event.info.coordWorkId === active.workId || rt.workOf?.(event.info) === active.workId)
        if (!exact && !openedForWork) {
          const turnCommittedAny = event.hadUserMessage === true
            || (turnEvidence !== undefined && turnEvidence.size > 0)
            || turnHadObservedUserMessage
          const deliveryStillParked = isDeliveryQueuedInLiveInbox(sessionId, active.deliveryKey)
          if (!turnCommittedAny && !deliveryStillParked) {
            // This turn never committed any user/message, carries zero exact delivery evidence,
            // and the active delivery is no longer queued in the live inbox: release the claim
            // immediately so it cannot corrupt `recordActiveTurn` or grant false cancellation
            // authority over a newer unrelated turn on this session.
            if (activeClaims.get(sessionId) === active) activeClaims.delete(sessionId)
            if (activeWorkClaims.get(active.workId) === sessionId) activeWorkClaims.delete(active.workId)
          }
          if (event.type === 'turn/failed' && !turnCommittedAny && !deliveryStillParked && event.verifiedDeliveryKey === undefined) {
            // A pre-commit failure carries no user/message evidence yet. Prove ownership from D2
            // before attributing it; an unrelated user turn on the same session must never settle this work.
            const activeSnapshot = active
            const verifyPromise = (async () => {
              let status
              try {
                status = await queryDeliveryStatus(sessionId, { idempotencyKey: activeSnapshot.deliveryKey })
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
                activeClaims.delete(sessionId)
                if (activeWorkClaims.get(activeSnapshot.workId) === sessionId) activeWorkClaims.delete(activeSnapshot.workId)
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
          if (event.info.coordWorkId !== active.workId && rt.workOf?.(event.info) !== active.workId) {
            // An unrelated coordDb work's turn ended on this session: do not settle `active`.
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
        if (dbWork
          && (verified || (dbWork.kind !== 'foreground' && dbWork.kind !== 'room_work' && !(dbWork.kind === 'task' && dbWork.originKind !== 'bot')))
          && !['done', 'failed', 'stopped'].includes(dbWork.status)
          && (exactTurnDeliveryEvidence(sessionId, event, dbWork.activeDeliveryKey, turnEvidence)
            || (event.info?.coordWorkId !== undefined && (event.info.coordWorkId === dbWork.workId || infoWorkId === dbWork.workId)))) {
          // Turn carrying the work's input completed after a restart/reload before
          // `activeClaims` was hydrated. `info` naming this exact work is proof on its own:
          // it is the message that opened the turn, and the work may have been requeued in
          // the meantime (clearing its durable key) by a sweep that falsely found no delivery.
          active = {
            workId: dbWork.workId,
            claimToken: dbWork.claimToken,
            claimedRevision: dbWork.claimedRevision ?? dbWork.revision,
            claimedInboxSeq: dbWork.claimedInboxSeq ?? dbWork.lastDeliveredSeq ?? 0,
            deliveryKey: dbWork.activeDeliveryKey,
            throughSeq: event.verifiedThroughSeq ?? event.info?.coordThroughSeq ?? dbWork.claimedInboxSeq ?? dbWork.lastDeliveredSeq ?? 0,
            logicalAddress: dbWork.logicalAddress,
            forceSettle: true,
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
        || (event.info?.coordWorkId !== undefined && (event.info.coordWorkId === active.workId || rt.workOf?.(event.info) === active.workId))
      if (event.type === 'turn/ended' || event.type === 'turn/yielded') resetTransientRetryCount(coordDb, active.workId)

      const buildResultMeta = (outcome, bodyText, failure, long) => {
        const senderName = rt.botOf?.(work.botId)?.name ?? 'The other Bot'
        const tag = work.workRef ? ` #${work.workRef}` : ''
        const displayBody = long?.text ?? bodyText
        const parentWork = work.parentWorkId ? coordDb.getWork(work.parentWorkId) : undefined
        const grandAsker = parentWork && parentWork.kind !== 'foreground'
          ? rt.botOf?.(coordDb.listCalls({ childWorkId: parentWork.workId, status: 'open', limit: 1 })[0]?.callerBotId)?.name
          : undefined
        const goesOn = grandAsker === undefined ? '' : ` · for the work ${grandAsker} asked you for; your answer goes to ${grandAsker} once everything you handed on is back`
        let renderedText
        if (outcome === 'done') {
          const header = `[Work${tag} completed by ${senderName} · closed${goesOn}; reply [PASS] if nothing needs to be told to the user]`
          renderedText = typeof displayBody === 'string' && displayBody !== '' ? `${header}\n${displayBody}` : header
        } else if (outcome === 'failed') {
          const errDetail = failure?.code
            ? ` (${failure.code}${failure.message ? `: ${failure.message}` : ''})`
            : ''
          renderedText = `[Work${tag} failed · ${senderName}]\n${senderName} could not complete this work${errDetail}.`
        } else {
          renderedText = `[Work${tag} stopped · ${senderName}]\n${senderName} was stopped before this work finished.`
        }
        return {
          role: 'reply',
          replyTo: work.workId,
          ...(work.workRef ? { workRef: work.workRef } : {}),
          senderName,
          renderedText,
          ...(long?.files?.length ? { files: long.files } : {}),
          ...(long?.length !== undefined ? { length: long.length } : {}),
          source: {
            replyTo: work.workId,
            ...(work.workRef ? { workRef: work.workRef } : {}),
            senderName,
            ...(long?.length !== undefined ? { length: long.length } : {}),
          },
        }
      }

      let blockedBotId
      const wokenAfterFailure = []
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
          if (!transientHandled) {
            const exhausted = transient && retryCount >= TRANSIENT_RETRY_MAX_ATTEMPTS
            coordDb.yieldWork({
              workId: active.workId,
              claimToken: active.claimToken,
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
        } else {
          coordDb.yieldWork({
            workId: active.workId,
            claimToken: active.claimToken,
            expectedRevision: active.claimedRevision,
            expectedInboxSeq: deliveryCommitted ? active.claimedInboxSeq : (work.lastConsumedSeq ?? 0),
            ...(deliveryCommitted ? { ackThroughSeq: active.throughSeq } : {}),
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
        if (transient && retryCount < TRANSIENT_RETRY_MAX_ATTEMPTS) {
          if (toolCalls !== 0) {
            // A transient failure after a tool call has an unknown side-effect boundary. Never
            // blindly re-enter with `(continue work)`: pause for explicit verification instead.
            transientHandled = coordDb.yieldWork({
              workId: active.workId,
              claimToken: active.claimToken,
              nextStatus: 'needs_verification',
              expectedRevision: active.claimedRevision,
              expectedInboxSeq: active.claimedInboxSeq,
              ...(deliveryCommitted ? { ackThroughSeq: active.throughSeq } : {}),
              pauseReason: 'transient_failure_after_tool_execution',
              pauseDetail: {
                failure,
                toolCalls: toolCalls ?? null,
                evidence: toolCalls === undefined ? 'unavailable' : 'turn_tool_calls',
                inputCommitted: deliveryCommitted,
                deliveryKey: active.deliveryKey,
                message: 'Transient failure happened after tool execution (or tool evidence is unavailable); verify before resuming so side effects are not duplicated',
              },
            }).yielded === true
          } else {
            const openWaits = coordDb.listWaits({ workId: active.workId, status: 'open' })
            const hasDurableWake = openWaits.some(wait => wait.required === true || wait.kind === 'approval' || wait.kind === 'subagent')
            if (hasDurableWake) {
              const yielded = coordDb.yieldWork({
                workId: active.workId,
                claimToken: active.claimToken,
                nextStatus: 'waiting',
                expectedRevision: active.claimedRevision,
                expectedInboxSeq: active.claimedInboxSeq,
                ...(deliveryCommitted ? { ackThroughSeq: active.throughSeq } : {}),
              })
              // A revision/new revise inbox legitimately requeues the work; that is a handled
              // outcome, not a failure to force-settle.
              transientHandled = yielded.yielded === true || yielded.requeued === true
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
        if (!transientHandled) {
          res = coordDb.settleWork({
            workId: active.workId,
            outcome: 'failed',
            force: true,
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
        if (BLOCKING_CODES.has(failure?.code) && work.botId) {
          blockedBotId = work.botId
          for (const queued of coordDb.listWorks({ botId: work.botId, statuses: ['queued'], limit: 200 })) {
            if (queued.kind === 'foreground' || queued.workId === active.workId) continue
            const qRes = coordDb.settleWork({
              workId: queued.workId,
              outcome: 'failed',
              force: true,
              error: failure,
              resultMeta: buildResultMeta('failed', '', failure),
            })
            if (qRes.settled) {
              emitWorkSettled({ outcome: 'failed', ...qRes })
              wokenAfterFailure.push(...(qRes.wokenParents ?? []), ...(qRes.wokenAskers ?? []))
            }
          }
        }
      } else if (event.type === 'turn/aborted') {
        const res = coordDb.settleWork({
          workId: active.workId,
          outcome: 'stopped',
          force: true,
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
          coordDb.yieldWork({
            workId: active.workId,
            claimToken: active.claimToken,
            nextStatus: 'waiting',
            expectedRevision: active.claimedRevision,
            expectedInboxSeq: active.claimedInboxSeq,
            ackThroughSeq: active.throughSeq,
          })
        } else {
          const senderName = rt.botOf?.(work.botId)?.name ?? 'The other Bot'
          const fullText = rt.answerText?.(active.workId, event.text ?? '', senderName) ?? (event.text ?? '')
          const parentWork = work.parentWorkId ? coordDb.getWork(work.parentWorkId) : undefined
          const needsResultFile = parentWork !== undefined && parentWork.kind !== 'foreground'
          const origLength = fullText.length > TEXT_KEPT ? fullText.length : undefined
          const finalizeDone = (long) => {
            if (isStopped(rt.coordDb)) return
            if (!active.forceSettle && !activeClaimOwnsWork(rt.coordDb, active)) return
            const resultRef = needsResultFile ? rt.keepResultFile?.(active.workId, fullText) : undefined
            if (origLength !== undefined) {
              try { rt.coordDb.updateApiMeta?.(active.workId, { resultLength: origLength }) } catch {}
            }
            const res = rt.coordDb.settleWork({
              workId: active.workId,
              outcome: 'done',
              ...(active.forceSettle ? { force: true } : {
                claimToken: active.claimToken,
                expectedRevision: active.claimedRevision,
                expectedInboxSeq: active.claimedInboxSeq,
              }),
              ackThroughSeq: active.throughSeq,
              summary: headOf(fullText, TEXT_KEPT),
              ...(resultRef ? { resultRef } : {}),
              resultMeta: {
                ...buildResultMeta('done', fullText, undefined, long),
                ...(origLength !== undefined ? { resultLength: origLength } : {}),
              },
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
    recordTurnDeliveryEvidence(sessionId, turn, { idempotencyKey: deliveryKey })
    const liveEntry = rt.live?.get?.(sessionId)
    if (liveEntry !== undefined && liveEntry.turn === -1) liveEntry.turn = turn
  }

  // Re-attaches an active claim after restart/reload (`adopt_live`) and wakes parked B2a
  // queued deliveries (`status: 'queued'`) in DSH without duplicating inbox entries.
  async function adoptActiveDelivery(work, sessionId, deliveryStatus) {
    if (!work || typeof sessionId !== 'string' || sessionId === '') return { adopted: false, woken: false }
    const coordDb = rt.coordDb
    if (!coordDb || coordDb.readonly || coordDb.isClosed()) return { adopted: false, woken: false }

    const claimRecord = {
      workId: work.workId,
      claimToken: work.claimToken,
      claimedRevision: work.claimedRevision ?? work.revision,
      claimedInboxSeq: work.claimedInboxSeq ?? work.lastDeliveredSeq ?? 0,
      deliveryKey: work.activeDeliveryKey,
      throughSeq: work.lastDeliveredSeq ?? work.claimedInboxSeq ?? 0,
      logicalAddress: work.logicalAddress,
    }
    activeClaims.set(sessionId, claimRecord)
    activeWorkClaims.set(work.workId, sessionId)
    seedAdoptedLiveTurnEvidence(sessionId, work.activeDeliveryKey, deliveryStatus, work.activeTurn)

    if (deliveryStatus?.status !== 'queued') {
      markWorkDeliveredPairs(work, claimRecord.throughSeq, sessionId)
      return { adopted: true, woken: false }
    }

    try {
      await rt.ensureCapabilities?.(sessionId)
      const agent = await rt.resolveAgent(sessionId)
      if (agent.status === 'running') {
        markWorkDeliveredPairs(work, claimRecord.throughSeq, sessionId)
        return { adopted: true, woken: false }
      }

      const key = work.activeDeliveryKey
      const nextStepHit = (agent.inbox?.nextStep ?? []).find(m => matchesIdempotency(m?.source, key))
      const nextTurnHit = nextStepHit ? undefined : (agent.inbox?.nextTurn ?? []).find(m => matchesIdempotency(m?.source, key))
      const parked = nextStepHit ?? nextTurnHit
      const target = nextStepHit ? 'next-step' : 'next-turn'

      if (parked !== undefined) {
        const msg = createUserMessage({ content: parked.content, source: parked.source })
        const caps = dshCapabilities(agent)
        if (caps.idempotency && typeof agent.send === 'function') {
          agent.send(msg, target, true, { idempotencyKey: key })
        } else {
          agent.inbox?.remove?.(parked.id)
          if (target === 'next-step' && typeof agent.steer === 'function') agent.steer(msg)
          else agent.followup(msg)
        }
        await ctx.sessions?.flush?.(agent.session)
        markWorkDeliveredPairs(work, claimRecord.throughSeq, sessionId)
        return { adopted: true, woken: true }
      }

      // Message already left the inbox between cold read and hydration: re-query D2 and reconcile.
      if (activeClaims.get(sessionId) === claimRecord) activeClaims.delete(sessionId)
      if (activeWorkClaims.get(work.workId) === sessionId) activeWorkClaims.delete(work.workId)
      if (isStopped(coordDb)) return { adopted: false, woken: false }
      const rechecked = await queryDeliveryStatus(sessionId, { idempotencyKey: key })
      if (isStopped(coordDb)) return { adopted: false, woken: false }
      // Live agent is idle and the parked message is missing from `agent.inbox`, yet cold D2
      // inspection still reports `queued`. Never re-insert a dead `activeClaims` entry (deadlock)
      // and never mint a fresh delivery key while the original parked entry may still replay
      // (duplicate delivery): fail closed to `needs_verification` and unblock waiting parents (#2808).
      if (rechecked?.status === 'queued' && agent.status !== 'running') {
        const paused = coordDb.pauseWork(work.workId, {
          status: 'needs_verification',
          reason: 'parked_delivery_missing_from_inbox',
          detail: {
            sessionId,
            deliveryKey: key,
            recheckedStatus: rechecked.status,
            messageId: rechecked.messageId ?? null,
          },
        })
        if (paused.wokenParents?.length > 0) void kickScheduler()
        return { adopted: false, woken: false, paused }
      }
      if (rechecked?.consumed === true || rechecked?.status === 'running' || rechecked?.status === 'completed') {
        markWorkDeliveredPairs(work, claimRecord.throughSeq, sessionId)
      }
      const reconciled = coordDb.reconcileDeliveryStatus({
        workId: work.workId,
        deliveryStatus: rechecked,
        autoSettle: true,
      })
      if (reconciled.action === 'adopt_live') {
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
      if (activeClaims.get(sessionId) === claimRecord) activeClaims.delete(sessionId)
      if (activeWorkClaims.get(work.workId) === sessionId) activeWorkClaims.delete(work.workId)
      if (isStopped(coordDb) || error?.code === 'coordination/closed' || error?.code === 'plugin/disposed') {
        return { adopted: false, woken: false }
      }
      rt.warn?.('ds-bot: adopting queued delivery for %s on %s failed: %s', work.workId, sessionId, error?.message ?? error)
      if (work.kind !== 'foreground' && isNotFoundSessionError(error)) {
        const settled = coordDb.settleWork({
          workId: work.workId,
          outcome: 'failed',
          force: true,
          error: { code: error.code ?? 'session/not-found', message: String(error?.message ?? error) },
        })
        if (settled.settled) emitWorkSettled({ outcome: 'failed', ...settled })
      } else {
        coordDb.pauseWork(work.workId, {
          status: 'needs_verification',
          reason: 'queued_delivery_adopt_failed',
          detail: { sessionId, deliveryKey: work.activeDeliveryKey, message: String(error?.message ?? error) },
        })
      }
      return { adopted: false, woken: false }
    }
  }

  // Unified work cancellation: atomically stops SQLite work + cancels active DSH agent turn/subagents.
  async function abortWorkExecution(workOrId, { reason = 'Stopped', by, cascadeChildren = false } = {}) {
    const workId = typeof workOrId === 'string' ? workOrId : (workOrId?.workId ?? workOrId?.id)
    let sessionId = typeof workOrId === 'object' ? (workOrId?.sessionId ?? workOrId?.toSession) : undefined
    let settledResult
    if (workId) clearTransientRetryTimer(workId)

    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    const mappedSession = workId ? activeWorkClaims.get(workId) : undefined
    sessionId ??= mappedSession
    let ownsExecutionOnSession = workId === undefined
    let legacyDirectCancel = false
    let claimSnapshot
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
          sessionId ??= rt.resolveLogicalSession?.(existing.logicalAddress) ?? existing.sessionId
          collectCoordSubagentChildren(workId)
          let memoryClaim = sessionId ? activeClaims.get(sessionId) : undefined
          const memoryOwnsTurn = memoryClaim?.workId === workId
          const durableOwnsTurn = existing.status === 'running'
            && existing.sessionId === sessionId
            && typeof existing.claimToken === 'string'
            && typeof existing.activeDeliveryKey === 'string'
            && Number.isInteger(existing.activeTurn)
          ownsExecutionOnSession = memoryClaim !== undefined ? memoryOwnsTurn : durableOwnsTurn
          if (!memoryClaim && durableOwnsTurn) {
            memoryClaim = {
              workId,
              claimToken: existing.claimToken,
              claimedRevision: existing.claimedRevision ?? existing.revision,
              claimedInboxSeq: existing.claimedInboxSeq ?? existing.lastDeliveredSeq ?? 0,
              deliveryKey: existing.activeDeliveryKey,
              throughSeq: existing.lastDeliveredSeq ?? existing.claimedInboxSeq ?? 0,
              logicalAddress: existing.logicalAddress,
            }
            activeClaims.set(sessionId, memoryClaim)
            activeWorkClaims.set(workId, sessionId)
          }
          claimSnapshot = ownsExecutionOnSession && memoryClaim !== undefined
            ? {
                memoryClaim,
                activeTurn: existing.activeTurn,
                // Cancellation authority requires proof the input was actually committed
                // (`turn/user-message` evidence). Evidence rows live exactly as long as their
                // turn is open, so a hit means a turn currently carrying this work's input is
                // still running. Neither an integer `active_turn` alone (a turn merely STARTED)
                // nor the work row's surviving fields can prove that — and once the work is
                // settled first (the `cancelWork` path does), those fields are NULLed, so only
                // the live evidence can still name the running turn's input.
                committedInput: hasOpenTurnDeliveryEvidence(sessionId, memoryClaim.deliveryKey),
              }
            : undefined
          settledResult = coordDb.stopWork(workId, { reason, by, cascadeChildren })
          for (const childWorkId of settledResult.stoppedChildren ?? []) {
            clearTransientRetryTimer(childWorkId)
            collectCoordSubagentChildren(childWorkId)
          }
          if (settledResult.settled) emitWorkSettled({ outcome: 'stopped', ...settledResult })
        } else {
          // Legacy pre-coordination snapshots carry no SQLite row; preserve their direct cancel path.
          ownsExecutionOnSession = true
          legacyDirectCancel = true
        }
      }

      if (typeof sessionId === 'string' && sessionId !== '') {
        // Cancellation authority over the LIVE session requires proof that a turn carrying
        // this work's committed input is still open: the exact surviving in-memory claim plus
        // open-turn delivery evidence. Anything less — a durable row alone, a claim released
        // by a pre-commit terminal event, or a stale steer-cut remnant — means whatever turn
        // and subagents are running on this session belong to someone else entirely.
        const directAuthority = workId === undefined || legacyDirectCancel
        const ownsLiveCommittedTurn = () => Boolean(
          ownsExecutionOnSession
          && claimSnapshot?.memoryClaim !== undefined
          && claimSnapshot.committedInput === true
          && activeClaims.get(sessionId) === claimSnapshot.memoryClaim
          && hasOpenTurnDeliveryEvidence(sessionId, claimSnapshot.memoryClaim.deliveryKey),
        )
        // Verify ownership BEFORE touching subagents: when this work owns the live turn, stop
        // the session's subagents; otherwise (e.g. parent turn finished and work is `waiting`
        // on its background helper), stop ONLY subagents provably owned by this work so
        // helpers belonging to another turn are never interrupted.
        if (directAuthority || ownsLiveCommittedTurn()) {
          await rt.stopSubagents?.(sessionId).catch(() => {})
        } else if (workId) {
          for (const childId of rt.subagentsForWork?.(sessionId, workId) ?? []) {
            ownedSubagentChildIds.add(childId)
          }
          if (ownedSubagentChildIds.size > 0) {
            await rt.stopSubagents?.(sessionId, { workId, childIds: [...ownedSubagentChildIds] }).catch(() => {})
          }
        }
        const agent = ctx.get?.('agents')?.get?.(sessionId) ?? await rt.resolveAgent?.(sessionId).catch(() => undefined)
        if (agent) {
          // `stopSubagents` yields the event loop; re-verify everything — the claim may have
          // been released by its terminal event or a different turn may have started in the
          // meantime. Only the exact surviving claim on the exact same open turn (with
          // committed input) still names this work's execution; anything else means there is
          // no owned turn to cancel and the inbox sweep alone suffices.
          const stillOwnsExecutionOnSession = directAuthority || ownsLiveCommittedTurn()
          if (stillOwnsExecutionOnSession && agent.status === 'running') {
            try { agent.cancel?.({ kind: 'hook', reason: 'ds-bot/stopped' }) } catch {}
          }
          try {
            for (const msg of [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])]) {
              if (workId && (msg?.source?.coordWorkId === workId || msg?.source?.exchangeId === workId)) {
                try { agent.inbox?.remove?.(msg.id) } catch {}
              }
            }
          } catch {}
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

    return { stopped: Boolean(settledResult?.settled || sessionId), work: settledResult?.work }
  }

  ctx.effect?.(() => () => {
    disposed = true
    clearRetryTimer()
    clearReconcileTimer()
    idleWatchers.clear()
    activeClaims.clear()
    activeWorkClaims.clear()
    stoppingWorkIds.clear()
    fallbackYieldedSessions.clear()
    recentFallbackYieldTurns.clear()
    pendingFallbackNoteAcks.clear()
    turnDeliveryEvidence.clear()
    turnObservedUserMessages.clear()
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
  }, 'ds-bot: dsh adapter')

  // Shared durable session evidence reader used by `bot-tasks.js` and `resume.js`.
  // Works on official DSH `0.2.2-rc.5` (`sessionQuery.inspectSession` / `readSession`,
  // `sessionController.page`), live loaded sessions, and test `inspect` hooks,
  // distinguishing missing sessions from I/O failures so recovery fails closed on errors.
  async function readSessionEvidence(sessionId, signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS)) {
    if (typeof sessionId !== 'string' || sessionId === '') return { status: 'not_found', events: [] }
    const agentsSvc = serviceOf(ctx, 'agents')
    const sessionsSvc = serviceOf(ctx, 'sessions')
    const liveSession = (typeof agentsSvc?.get === 'function' ? agentsSvc.get(sessionId)?.session : undefined)
      ?? (typeof sessionsSvc?.get === 'function' ? sessionsSvc.get(sessionId) : undefined)
    const liveEvents = typeof liveSession?.snapshotEvents === 'function' ? liveSession.snapshotEvents() : undefined

    const preferLiveIfNewer = (result) => {
      if (Array.isArray(liveEvents) && liveEvents.length > 0) {
        if (result.status === 'not_found') return { status: 'ok', events: liveEvents }
        if (result.status === 'ok' && liveEvents.length > result.events.length) {
          return { status: 'ok', events: liveEvents }
        }
      }
      return result
    }

    const query = serviceOf(ctx, 'sessionQuery')
    if (typeof query?.inspectSession === 'function') {
      try {
        const events = await query.inspectSession(sessionId, session => session?.snapshotEvents?.() ?? [], signal)
        return preferLiveIfNewer({ status: 'ok', events: Array.isArray(events) ? events : [] })
      } catch (error) {
        if (isMissingSessionError(error) || isNotFoundSessionError(error)) return preferLiveIfNewer({ status: 'not_found', events: [] })
        return { status: 'error', error }
      }
    }
    // Prefer point observation (`observeSession`) over `readSession`: DSH's `readSession`
    // runs a full persistence corpus `list()` preflight before reading one Session.
    if (typeof query?.observeSession === 'function') {
      let obs
      try {
        obs = await query.observeSession(sessionId, { projectionMode: 'none', signal })
        const events = Array.isArray(obs?.events) ? [...obs.events] : []
        return preferLiveIfNewer({ status: 'ok', events })
      } catch (error) {
        if (isMissingSessionError(error) || isNotFoundSessionError(error)) return preferLiveIfNewer({ status: 'not_found', events: [] })
        return { status: 'error', error }
      } finally {
        try { obs?.[Symbol.dispose]?.() } catch {}
      }
    }
    if (typeof query?.readSession === 'function') {
      try {
        const seen = await query.readSession(sessionId)
        return preferLiveIfNewer({ status: 'ok', events: Array.isArray(seen?.events) ? seen.events : [] })
      } catch (error) {
        if (isMissingSessionError(error) || isNotFoundSessionError(error)) return preferLiveIfNewer({ status: 'not_found', events: [] })
        return { status: 'error', error }
      }
    }
    const controller = ctx.sessionController
    if (typeof controller?.inspect === 'function') {
      try {
        const seen = await controller.inspect(sessionId, signal)
        return preferLiveIfNewer({ status: 'ok', events: Array.isArray(seen?.events) ? seen.events : [] })
      } catch (error) {
        if (isMissingSessionError(error) || isNotFoundSessionError(error)) return preferLiveIfNewer({ status: 'not_found', events: [] })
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
        if (collected.length === 0 && read.complete) return preferLiveIfNewer({ status: 'not_found', events: [] })
        return preferLiveIfNewer({ status: 'ok', events: collected })
      } catch (error) {
        if (isMissingSessionError(error) || isNotFoundSessionError(error)) return preferLiveIfNewer({ status: 'not_found', events: [] })
        return { status: 'error', error }
      }
    }
    if (Array.isArray(liveEvents)) {
      return { status: 'ok', events: liveEvents }
    }
    return { status: 'unavailable' }
  }

  // Rebinds any SQLite works attached to `fromSessionId` onto `toSessionId` so unread
  // zero-wake notes survive part switches and missing-session recovery (#2004).
  const moveSilentNotes = async (fromSessionId, toSessionId) => {
    if (typeof fromSessionId !== 'string' || fromSessionId === '' || typeof toSessionId !== 'string' || toSessionId === '' || fromSessionId === toSessionId) return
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

  Object.assign(rt, {
    dshCapabilities,
    kickScheduler,
    reconcileScheduler,
    isPendingAttachWork: workId => pendingAttachWorks.has(workId),
    awaitPendingTurnVerification: async (workId) => {
      if (typeof workId !== 'string' || workId === '') return
      const pending = pendingTurnVerifications.get(workId)
      if (pending !== undefined) await pending.catch(() => {})
    },
    dispatchNote,
    moveSilentNotes,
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
    adoptActiveDelivery,
    adoptQueuedDelivery: (work, sessionId) => adoptActiveDelivery(work, sessionId, { status: 'queued' }),
    onWorkSettled,
    emitWorkSettled,
    notifyTurnLifecycle,
  })
  const initialCoordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
  if (initialCoordDb && !initialCoordDb.isClosed?.()) hookCoordDbTimerCleanup(initialCoordDb)
}
