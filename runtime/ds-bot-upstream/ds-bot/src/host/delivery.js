// Delivery: how one Bot, the user, or DS Bot itself puts a message into a Bot Session,
// plus the pair exchange ledger (`pair-*.jsonl`) and long-message file attachment helpers.
//
// Zero-wake silent notices (`wake: false`) are routed exclusively through `rt.dispatchNote`
// (DSH D1 `appendNote` or SQLite `inbox(kind='note')` on 0.2.2-rc.5 fallback) — never via
// in-memory `pendingSilent` buffers or `agent.inject()` while busy.
import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  DELIVERY_SLOW_LOG_MS,
  DISPATCH_ACTIVATION_CANCEL_TIMEOUT_MS,
  DISPATCH_ACTIVATION_TIMEOUT_MS,
  DISPATCH_FLUSH_TIMEOUT_MS,
  HISTORY_TIMEOUT_MS,
  LONG_HEAD,
  MESSAGE_INLINE_MAX,
  READ_LINE_MAX,
  SOURCE_KIND,
  TEXT_KEPT,
  TEXT_SHOW_MAX,
} from './constants.js'
import { boundedDispatchStage, formatDispatchTimings, positiveTimeoutMs, safeDispatchErrorCode } from './dispatch-stage.js'
import { headOf, textOf } from './text.js'
import { parseLogicalAddress, roomMemberAddress, sameConversation } from './threads.js'
import { visibleCharCount } from '../shared/text-count.js'

export function install(rt) {
  const { ctx, state } = rt

  const resolveAgent = async (sessionId, options) => {
    try {
      const agent = options === undefined
        ? await rt.resolveAgent(sessionId)
        : await rt.resolveAgent(sessionId, options)
      rt.clearCorruptSession?.(sessionId)
      return agent
    } catch (error) {
      if (rt.isCorruptSessionError?.(error)) {
        throw await rt.decorateCorruptSessionError(sessionId, error)
      }
      throw error
    }
  }

  const activationTimeoutMs = () => positiveTimeoutMs(rt.dispatchActivationTimeoutMs, DISPATCH_ACTIVATION_TIMEOUT_MS)
  const activationCancelTimeoutMs = () => positiveTimeoutMs(rt.dispatchActivationCancelTimeoutMs, DISPATCH_ACTIVATION_CANCEL_TIMEOUT_MS)
  const flushTimeoutMs = () => positiveTimeoutMs(rt.dispatchFlushTimeoutMs, DISPATCH_FLUSH_TIMEOUT_MS)
  const slowLogMs = () => positiveTimeoutMs(rt.deliverySlowLogMs, DELIVERY_SLOW_LOG_MS)
  let disposed = false
  ctx.effect?.(() => () => {
    disposed = true
  }, 'ds-bot: delivery')

  const headerFor = (role, fromName, roomName, audience, note, deferred = false, { resumed = false, retried = false, resent = false, abandoned = false, abandonedReason, asker, workRef } = {}) => {
    const label = note ?? 'new message'
    const reportLabel = note ?? 'replies to your post'
    const tag = workRef ? ` #${workRef}` : ''
    const goesOn = asker === undefined ? '' : ` · for the work ${asker} asked you for; your answer goes to ${asker} once everything you handed on is back`
    if (role === 'cancelled') return `[Work${tag} cancelled by ${fromName} · no reply needed]`
    if (role === 'note') return `[Note from ${fromName} · FYI only, no reply needed]`
    if (role === 'stopped') return `[Stopped by ${fromName} · no reply needed]`
    if (abandoned && abandonedReason === 'restart') return `[Work${tag} · ${fromName} did not complete before restart${goesOn}]`
    if (abandoned) return `[Waiting given up · ${fromName} did not hand back this work; go on with the work it was for${goesOn}]`
    if (deferred && role === 'reply') return `[Work${tag} completed by ${fromName} · closed · you read it during your last task; go on with the work it is for now${goesOn}]`
    if (deferred && role === 'ask_back') return `[Work${tag} · ${fromName} asked during your last task${goesOn} · call answer_work to unblock or cancel_work to stop]`
    if (deferred && role === 'answer') return `[Work${tag} · ${fromName} answered during your last task · continue and reply when done]`
    if (deferred && role === 'report') return `[Group chat "${roomName}" · ${reportLabel} · you read them during your last task; go on with the work they are for now${goesOn}]`
    if (deferred && role === 'task-report') return `[Background task report · you read it during your last task; go on with the work it is for now${goesOn}]`
    if (deferred && role !== 'room') return `[Work${tag} from ${fromName} · you read it during your last task; complete it now]`
    if (retried && role !== 'room') return '[Your last reply wrote a tool call as text, so nothing ran]'
    if (resumed && role === 'resume') return '[DeepSeek Harness restarted while you were working]'
    if (resumed && role !== 'room') return `[Work${tag} from ${fromName} · DeepSeek Harness restarted while you were working on it]`
    if (resent && role === 'reply') return `[Work${tag} completed by ${fromName} · DeepSeek Harness restarted before it could reach you]`
    if (resent && role === 'ask_back') return `[Work${tag} · ${fromName} asks before continuing · DeepSeek Harness restarted before it could reach you · call answer_work or cancel_work]`
    if (resent && role === 'answer') return `[Work${tag} · ${fromName} answered your question · DeepSeek Harness restarted before it could reach you · continue and reply when done]`
    if (resent && role !== 'room') return `[Work${tag} from ${fromName} · DeepSeek Harness restarted before it could reach you]`
    if (role === 'reply') return `[Work${tag} completed by ${fromName} · closed${goesOn}; reply [PASS] if nothing needs to be told to the user]`
    if (role === 'ask_back') return `[Work${tag} · ${fromName} asks before continuing${goesOn} · call answer_work to unblock or cancel_work to stop]`
    if (role === 'answer') return `[Work${tag} · ${fromName} answered your question · continue and reply when done]`
    if (role === 'room') return `[Group chat "${roomName}" · ${label}]`
    if (role === 'group-note') return `[Group chat "${roomName}" · body @Name woke nobody · no reply needed]`
    if (role === 'report') return `[Group chat "${roomName}" · ${reportLabel}${goesOn}]`
    if (role === 'kickoff') return '[Bot team setup]'
    if (role === 'continue') return '[Retry after a failed turn]'
    if (role === 'update') return '[Your profile was updated — follow the latest version]'
    if (role === 'secret') return '[Secret card]'
    if (role === 'task') return `[Background task · ${label}]`
    if (role === 'task-followup') return `[Follow-up from your own chat · ${label}]`
    if (role === 'task-report') return `[Background task report · ${label}${goesOn}]`
    if (audience === 'user') return `[Work from ${fromName} · the user sees your reply here]`
    return `[Work${tag} from ${fromName} · reply closes work; call ask_back if blocked]`
  }

  const markLedgerDelivered = (ledger, overrideSessionId) => {
    if (ledger?.book === undefined) return Promise.resolve()
    rt.ledger.append(ledger.book, {
      event: 'delivered',
      id: ledger.id,
      sessionId: overrideSessionId ?? ledger.sessionId,
      time: Date.now(),
      ...(typeof ledger.failureRequestId === 'string' && ledger.failureRequestId !== '' ? { failureRequestId: ledger.failureRequestId } : {}),
      ...(typeof ledger.work === 'string' && ledger.work !== '' ? { work: ledger.work } : {}),
    })
    return rt.ledger.written(ledger.book).catch(() => {})
  }

  // Roles recorded as team exchanges.
  const EXCHANGE_ROLES = new Set(['request', 'reply', 'stopped', 'ask_back', 'answer', 'cancelled', 'note'])

  // What two Bots say to each other is in the book of the pair (ledger.js), whole, written
  // before the message goes out. A message is shown once a record says it was delivered.
  const pairBook = (a, b) => `pair-${[String(a), String(b)].sort().join('-')}`
  rt.ledger.importer('pair-', book => state.exchanges
    .filter(entry => entry.from !== undefined && entry.to !== undefined && pairBook(entry.from, entry.to) === book)
    .map(entry => ({ ...entry, delivered: true })))

  const pairCache = new Map()
  function pairRecords(a, b) {
    const book = pairBook(a, b)
    const records = rt.ledger.records(book)
    let cache = pairCache.get(book)
    if (cache === undefined || cache.ref !== records || cache.count > records.length) {
      cache = {
        ref: records,
        peers: [String(a), String(b)],
        count: 0,
        written: new Map(),
        shown: new Map(),
        marks: [],
        replies: new Map(),
        failures: new Map(),
      }
      pairCache.set(book, cache)
    }
    const indexShown = (record) => {
      cache.shown.set(record.id, record)
      if (record.role === 'reply' && typeof record.replyTo === 'string' && record.replyTo !== '') {
        cache.replies.set(`${record.from}\u0000${record.to}\u0000${record.replyTo}`, record)
      }
    }
    for (let i = cache.count; i < records.length; i += 1) {
      const record = records[i]
      if (record.event === 'delivered') {
        const message = cache.written.get(record.id)
        if (message !== undefined) indexShown(message)
        cache.marks.push(record)
        if (typeof record.failureRequestId === 'string' && record.failureRequestId !== '') {
          let list = cache.failures.get(record.failureRequestId)
          if (list === undefined) { list = []; cache.failures.set(record.failureRequestId, list) }
          list.push(record)
        }
      } else if (record.event === undefined) {
        cache.written.set(record.id, record)
        if (record.delivered === true) indexShown(record)
      }
    }
    cache.count = records.length
    return cache
  }
  const pairMessages = (a, b) => [...pairRecords(a, b).shown.values()]

  function dropBotLedgers(botId) {
    if (typeof botId !== 'string' || botId === '') return
    const booksToDrop = new Set()
    for (const otherId of Object.keys(state.bots ?? {})) {
      if (otherId !== botId) booksToDrop.add(pairBook(botId, otherId))
    }
    for (const [book, cache] of pairCache.entries()) {
      if (cache.peers?.includes(botId)) booksToDrop.add(book)
    }
    for (const book of booksToDrop) {
      pairCache.delete(book)
      rt.ledger.drop(book)
    }
    if (Array.isArray(state.exchanges) && state.exchanges.length > 0) {
      state.exchanges = state.exchanges.filter(entry => entry?.from !== botId && entry?.to !== botId)
    }
  }

  async function migrateLegacyExchanges() {
    if (rt.readOnly?.() !== undefined || !Array.isArray(state.exchanges) || state.exchanges.length === 0) return false
    const snapshot = state.exchanges.slice()
    const byBook = new Map()
    const migratedRefs = new Set()
    for (const entry of snapshot) {
      if (!entry || typeof entry !== 'object') {
        migratedRefs.add(entry)
        continue
      }
      const from = typeof entry.from === 'string' && entry.from !== '' ? entry.from : undefined
      const to = typeof entry.to === 'string' && entry.to !== '' ? entry.to : undefined
      if (from === undefined || to === undefined || rt.botOf(from) === undefined || rt.botOf(to) === undefined) {
        migratedRefs.add(entry)
        continue
      }
      const book = pairBook(from, to)
      let bucket = byBook.get(book)
      if (bucket === undefined) {
        bucket = []
        byBook.set(book, bucket)
      }
      bucket.push(entry)
    }
    for (const [book, entries] of byBook.entries()) {
      const ok = await rt.ledger.mergeRecords(book, entries.map(entry => ({ ...entry, delivered: true })))
      if (ok) {
        for (const entry of entries) migratedRefs.add(entry)
      }
    }
    if (migratedRefs.size === 0) return false
    const before = state.exchanges.length
    state.exchanges = state.exchanges.filter(entry => !migratedRefs.has(entry))
    return state.exchanges.length !== before
  }

  function deliveredReplyOf(fromId, toId, replyTo) {
    if (typeof fromId !== 'string' || fromId === '' || typeof replyTo !== 'string' || replyTo === '') return undefined
    if (typeof toId === 'string' && toId !== '') {
      if (rt.botOf(fromId) !== undefined && rt.botOf(toId) !== undefined) {
        const found = pairRecords(fromId, toId).replies.get(`${fromId}\u0000${toId}\u0000${replyTo}`)
        if (found !== undefined) return found
      }
      return (state.exchanges ?? []).findLast(entry => entry.from === fromId && entry.to === toId && entry.role === 'reply' && entry.replyTo === replyTo)
    }
    if (rt.botOf(fromId) !== undefined) {
      for (const otherId of Object.keys(state.bots ?? {})) {
        if (otherId === fromId) continue
        const found = pairRecords(fromId, otherId).replies.get(`${fromId}\u0000${otherId}\u0000${replyTo}`)
        if (found !== undefined) return found
      }
    }
    return (state.exchanges ?? []).findLast(entry => entry.from === fromId && entry.role === 'reply' && entry.replyTo === replyTo)
  }

  const wasReplyDelivered = (fromId, toId, replyTo) => deliveredReplyOf(fromId, toId, replyTo) !== undefined

  // A reply that was WRITTEN but never confirmed delivered. Restart recovery must treat
  // its delegation as real work in flight: the bytes exist in the ledger and only the
  // delivery mark is missing, so the reply still goes out through the late-answer path.
  // `state.exchanges` entries count as delivered the moment they migrate or land there.
  function undeliveredReplyOf(fromId, toId, replyTo) {
    if (typeof fromId !== 'string' || fromId === '' || typeof replyTo !== 'string' || replyTo === '') return undefined
    const undeliveredIn = (a, b) => {
      const { written, shown } = pairRecords(a, b)
      for (const record of written.values()) {
        if (record.from !== a || record.role !== 'reply' || record.replyTo !== replyTo) continue
        if (shown.has(record.id)) continue
        return record
      }
      return undefined
    }
    if (typeof toId === 'string' && toId !== '' && rt.botOf(fromId) !== undefined && rt.botOf(toId) !== undefined) {
      return undeliveredIn(fromId, toId)
    }
    if (rt.botOf(fromId) !== undefined) {
      for (const otherId of Object.keys(state.bots ?? {})) {
        if (otherId === fromId) continue
        const found = undeliveredIn(fromId, otherId)
        if (found !== undefined) return found
      }
    }
    return undefined
  }

  // Confirms an already-written ledger reply as delivered WITHOUT re-sending it: restart
  // recovery replays an undelivered reply by settling the delegation through coordDb
  // (atomic, wakes the caller's inbox), so the ledger only needs its `delivered` mark for
  // bookkeeping consistency — otherwise every later boot would replay the same reply again
  // and `deliveredReplyOf`/`undeliveredReplyOf` would disagree with reality forever.
  async function markReplyDelivered(fromId, toId, replyTo, { sessionId } = {}) {
    const record = undeliveredReplyOf(fromId, toId, replyTo)
    if (record === undefined) return false
    const book = pairBook(record.from, record.to)
    rt.ledger.append(book, {
      event: 'delivered',
      id: record.id,
      sessionId: sessionId ?? record.sessionId,
      time: Date.now(),
    })
    await rt.ledger.written(book).catch(() => {})
    return true
  }

  function deliveredFailuresOf(fromId, toId, requestId, targetSessionId, parentWork) {
    if (typeof fromId !== 'string' || typeof toId !== 'string' || typeof requestId !== 'string' || requestId === '') return []
    if (rt.botOf(fromId) === undefined || rt.botOf(toId) === undefined) return []
    const wantedWork = typeof parentWork === 'string' && parentWork !== '' ? parentWork : undefined
    const { written, failures } = pairRecords(fromId, toId)
    const marks = failures.get(requestId)
    if (marks === undefined) return []
    const matches = []
    for (const mark of marks) {
      const markWork = typeof mark.work === 'string' && mark.work !== '' ? mark.work : undefined
      if (markWork !== wantedWork) continue
      const message = written.get(mark.id)
      if (message?.from === fromId && message?.to === toId && sameConversation(state, toId, mark.sessionId, targetSessionId)) {
        matches.push({ id: mark.id, replyTo: message.replyTo, work: markWork, sessionId: mark.sessionId })
      }
    }
    return matches
  }

  const wasFailureRequestDelivered = (fromId, toId, requestId, targetSessionId, parentWork) =>
    deliveredFailuresOf(fromId, toId, requestId, targetSessionId, parentWork).length > 0

  const ownerBotOfTaskOrApiAddress = (canonicalAddress, parsed) => {
    if (parsed.kind === 'task' && state?.bots && typeof state.bots === 'object') {
      const stripped = parsed.taskId.startsWith('task:') ? parsed.taskId.slice('task:'.length) : parsed.taskId
      for (const bot of Object.values(state.bots)) {
        if (!bot || typeof bot !== 'object') continue
        const matched = (bot.tasks ?? []).some(item =>
          item?.id === parsed.taskId || item?.id === stripped || item?.workId === parsed.taskId || item?.workId === stripped)
        if (matched && typeof bot.id === 'string' && bot.id !== '') return bot.id
      }
    }
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (coordDb && !coordDb.isClosed?.()) {
      const work = parsed.kind === 'api'
        ? (coordDb.getWorkByApiRunId?.(parsed.apiRunId) ?? coordDb.getWorkByLogicalAddress?.(canonicalAddress))
        : (coordDb.getWorkByLogicalAddress?.(canonicalAddress)
          ?? coordDb.getWork?.(parsed.taskId)
          ?? coordDb.getWork?.(canonicalAddress))
      if (typeof work?.botId === 'string' && work.botId !== '') return work.botId
    }
    return undefined
  }

  const resolveExplicitLogicalAddress = (address, toId) => {
    const isFgAlias = address.startsWith('fg:') && address.length > 3
    const canonicalAddress = isFgAlias ? `foreground:${address.slice(3)}` : address
    const parsed = parseLogicalAddress(canonicalAddress)
    // Cross-Bot ownership guard: any logical address naming or owned by a different Bot
    // MUST fail closed instead of delivering into Bot A's session while accounting under Bot B.
    if (parsed?.botId !== undefined && parsed.botId !== toId) return undefined
    if (parsed?.kind === 'task' || parsed?.kind === 'api') {
      const ownerBotId = ownerBotOfTaskOrApiAddress(canonicalAddress, parsed)
      if (ownerBotId !== undefined && ownerBotId !== toId) return undefined
    }

    const resolved = rt.resolveLogicalSession?.(address)
      ?? (isFgAlias ? rt.resolveLogicalSession?.(canonicalAddress) : undefined)
    if (typeof resolved === 'string' && resolved !== '') return resolved

    // Minimal-mock fallback only when `rt.resolveLogicalSession` is absent AND the address
    // explicitly targets `toId`'s own foreground chat. Non-foreground addresses (`room:*`,
    // `task:*`, `api:*`, etc.) NEVER fall back to `rt.chatOf(toId)`.
    if (typeof rt.resolveLogicalSession !== 'function' && parsed?.kind === 'foreground' && parsed.botId === toId && rt.botOf(toId) !== undefined) {
      const chatId = rt.chatOf(toId)
      return typeof chatId === 'string' && chatId !== '' ? chatId : undefined
    }
    return undefined
  }

  async function deliver({
    fromId,
    fromName: senderName,
    pairFrom,
    toId,
    sessionId,
    logicalAddress,
    text,
    role,
    replyTo,
    roomId,
    audience,
    note,
    exchangeId = randomUUID(),
    transferId,
    idempotencyKey,
    callId,
    rootCallId,
    steer = false,
    wake = true,
    deferred = false,
    resumed = false,
    retried = false,
    resent = false,
    merged = false,
    abandoned = false,
    abandonedReason,
    recordExchange = true,
    askedBy,
    resultRef,
    follows,
    batchKey,
    resumedUpstream = false,
    userOriginated = false,
    fromRoomId,
    fromPart,
    images = [],
    files = [],
    length,
    displayLength,
    work,
    workRef,
    askWork,
    taskId,
    imOrigin,
    failureRequestId,
    coordWorkId,
    coordThroughSeq,
    coordExactSeq,
    coordClaimToken,
    coordDeliveryKey,
    ledgerDispatchSeqs,
    roomMessageIdentities,
    shouldEnqueue,
    onFlushSettled,
  }) {
    const from = rt.botOf(fromId)
    const to = rt.botOf(toId)
    if (to === undefined) throw Object.assign(new Error(`Unknown Bot ${toId}`), { delivered: false })
    const explicitSessionId = typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined
    const hasExplicitLogicalAddress = logicalAddress !== undefined
    const explicitLogicalAddress = typeof logicalAddress === 'string' && logicalAddress.trim() !== ''
      ? logicalAddress.trim()
      : undefined
    if (explicitSessionId === undefined && hasExplicitLogicalAddress && explicitLogicalAddress === undefined) {
      // Explicit empty/whitespace/non-string logicalAddress is unresolvable, not omitted:
      // fail closed instead of silently falling back to foreground DM.
      rt.warn?.(
        'ds-bot: refusing delivery %s to %s (%s): invalid empty logicalAddress',
        exchangeId,
        toId,
        role ?? 'message',
      )
      return undefined
    }
    const effectiveLogicalAddress = explicitSessionId === undefined
      ? (explicitLogicalAddress ?? (role === 'room' ? (roomMemberAddress(roomId, toId) ?? 'room:<missing>') : undefined))
      : explicitLogicalAddress
    let targetSessionId
    if (explicitSessionId !== undefined) {
      targetSessionId = explicitSessionId
    } else if (effectiveLogicalAddress !== undefined) {
      targetSessionId = resolveExplicitLogicalAddress(effectiveLogicalAddress, toId)
      if (targetSessionId === undefined) {
        // HARD INVARIANT (threads.js): an inactive/missing task or room logical address
        // NEVER falls back to a Bot's foreground DM.
        rt.warn?.(
          'ds-bot: refusing delivery %s to %s (%s): logical address %s has no live session',
          exchangeId,
          toId,
          role ?? 'message',
          effectiveLogicalAddress,
        )
        return undefined
      }
    } else {
      targetSessionId = rt.chatOf(toId)
    }
    const fromName = senderName ?? from?.name ?? 'You'
    const room = rt.roomOf(roomId)
    const asker = work === undefined ? undefined : rt.botOf(rt.resolveWork?.(work)?.work?.from ?? state.works?.[work]?.from)?.name
    const resolvedWorkRef = workRef ?? rt.workRefOf?.(role === 'reply' ? replyTo : askWork ?? work ?? exchangeId)
    const idemKey = idempotencyKey ?? exchangeId
    const resolvedTransferId = transferId ?? (wake === false ? undefined : randomUUID())
    const validLedgerDispatchSeqs = Array.isArray(ledgerDispatchSeqs)
      ? ledgerDispatchSeqs.filter(Number.isInteger)
      : []
    const validRoomMessageIdentities = Array.isArray(roomMessageIdentities)
      ? [...new Set(roomMessageIdentities.filter(key => typeof key === 'string' && key.trim() !== '').map(key => key.trim()))]
      : []
    const source = {
      kind: SOURCE_KIND,
      form: 'relay',
      role,
      exchangeId,
      ...(resolvedTransferId ? { transferId: resolvedTransferId } : {}),
      idempotencyKey: idemKey,
      ...(typeof callId === 'string' && callId !== '' ? { callId } : {}),
      ...(typeof rootCallId === 'string' && rootCallId !== '' ? { rootCallId } : {}),
      senderName: fromName,
      ...(wake === false ? { silent: true } : {}),
      ...(work ? { work } : {}),
      ...(resolvedWorkRef ? { workRef: resolvedWorkRef } : {}),
      ...(askWork ? { askWork } : {}),
      ...(taskId ? { taskId } : {}),
      ...(imOrigin ? { imOrigin } : {}),
      ...(fromId ? { senderSessionId: fromId } : {}),
      ...(fromPart ? { senderPart: fromPart } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(roomId ? { roomId } : {}),
      ...(audience === 'user' ? { audience } : {}),
      ...(deferred ? { deferred: true } : {}),
      ...(resumed ? { resumed: true } : {}),
      ...(retried ? { retried: true } : {}),
      ...(askedBy ? { askedBy } : {}),
      ...(resultRef ? { resultRef } : {}),
      ...(follows ? { follows } : {}),
      ...(batchKey ? { batchKey } : {}),
      ...(resumedUpstream ? { resumedUpstream: true } : {}),
      ...(userOriginated ? { userOriginated: true } : {}),
      ...(fromRoomId ? { senderRoomId: fromRoomId } : {}),
      ...(abandoned ? { abandoned: true } : {}),
      ...(coordWorkId ? { coordWorkId } : {}),
      ...(Number.isInteger(coordThroughSeq) ? { coordThroughSeq } : {}),
      ...(Number.isInteger(coordExactSeq) ? { coordExactSeq } : {}),
      ...(typeof coordClaimToken === 'string' && coordClaimToken !== '' ? { coordClaimToken } : {}),
      ...(typeof coordDeliveryKey === 'string' && coordDeliveryKey !== '' ? { coordDeliveryKey } : {}),
      ...(validLedgerDispatchSeqs.length > 0 ? { ledgerDispatchSeqs: validLedgerDispatchSeqs } : {}),
      ...(validRoomMessageIdentities.length > 0 ? { roomMessageIdentities: validRoomMessageIdentities } : {}),
    }
    const bookPeer = fromId !== undefined && from !== undefined
      ? fromId
      : (pairFrom !== undefined && rt.botOf(pairFrom) !== undefined ? pairFrom : undefined)
    const book = bookPeer !== undefined && recordExchange && EXCHANGE_ROLES.has(role) && !deferred && !resumed && !retried ? pairBook(bookPeer, toId) : undefined
    const ledgerMeta = book !== undefined
      ? {
          book,
          id: exchangeId,
          sessionId: targetSessionId,
          ...(typeof failureRequestId === 'string' && failureRequestId !== '' ? { failureRequestId } : {}),
          ...(typeof work === 'string' && work !== '' ? { work } : {}),
        }
      : undefined
    const renderedText = `${headerFor(role, fromName, room?.name, audience, note, deferred, { resumed, retried, resent, abandoned, abandonedReason, asker, workRef: resolvedWorkRef })}\n${text}`
    const message = createUserMessage({
      content: [
        { type: 'text', text: renderedText },
        ...images.map(attachment => ({ type: 'image', attachment })),
        ...files.map(attachment => ({ type: 'file', attachment })),
      ],
      source,
    })

    let enqueued = false
    const safeRole = typeof role === 'string' && role !== '' ? role : 'message'
    const elapsedSince = startedAt => Math.max(0, Math.round(performance.now() - startedAt))
    const timings = {
      leaseMs: undefined,
      capabilitiesMs: undefined,
      resolveAgentMs: undefined,
      injectMs: undefined,
      flushMs: undefined,
    }
    const timedOutStages = []
    let dispatchStartedAt
    try {
      if (book !== undefined && (merged || !pairRecords(bookPeer, toId).written.has(exchangeId))) {
        rt.ledger.append(book, {
          id: exchangeId,
          from: fromId ?? 'user',
          to: toId,
          role,
          text,
          time: Date.now(),
          ...(resolvedWorkRef ? { workRef: resolvedWorkRef } : {}),
          ...(follows ? { follows } : {}),
          ...(length !== undefined ? { length, files, ...(Number.isFinite(displayLength) ? { displayLength } : {}) } : {}),
          ...(replyTo ? { replyTo } : {}),
          ...(audience === 'user' ? { audience } : {}),
          ...(roomId ? { roomId } : {}),
        })
        await rt.ledger.written(book)
      }

      dispatchStartedAt = performance.now()
      if (wake === false && typeof rt.dispatchNote === 'function') {
        timings.leaseMs = 0
        timings.capabilitiesMs = 0
        const actTimeoutMs = activationTimeoutMs()
        const flTimeoutMs = flushTimeoutMs()
        const noteBaseBudgetMs = actTimeoutMs + flTimeoutMs
        const noteHeadroomMs = Math.min(5_000, Math.max(50, Math.round(noteBaseBudgetMs * 0.25)))
        const noteTimeoutMs = noteBaseBudgetMs + noteHeadroomMs
        const noteRes = await boundedDispatchStage(
          () => rt.dispatchNote(effectiveLogicalAddress ?? targetSessionId, message, {
            idempotencyKey: idemKey,
            dedupKey: idemKey,
            sessionId: targetSessionId,
            senderBotId: fromId,
            bodyPreview: renderedText.slice(0, 400),
            payload: { renderedText, role, exchangeId },
          }),
          'dispatch note',
          targetSessionId,
          noteTimeoutMs,
          {
            onTimeout: ({ elapsedMs, timeoutMs }) => {
              timedOutStages.push('dispatch note')
              timings.injectMs = elapsedMs
              rt.warn?.(
                'ds-bot: delivery stage timed out stage=%s sessionId=%s messageId=%s role=%s wake=%s elapsedMs=%d budgetMs=%d',
                'dispatch note',
                targetSessionId,
                exchangeId,
                safeRole,
                false,
                elapsedMs,
                Math.round(timeoutMs),
              )
            },
            onLateRejection: (lateError, { elapsedMs }) => {
              rt.warn?.(
                'ds-bot: background delivery stage failed stage=%s sessionId=%s messageId=%s elapsedMs=%d errorCode=%s',
                'dispatch note',
                targetSessionId,
                exchangeId,
                elapsedMs,
                safeDispatchErrorCode(lateError),
              )
            },
            onComplete: ({ elapsedMs }) => {
              if (timings.injectMs === undefined) timings.injectMs = elapsedMs
            },
          },
        )
        enqueued = noteRes === undefined
          ? true
          : (noteRes === true || noteRes?.delivered === true || noteRes?.queuedInDb === true)
      } else {
        const leaseStartedAt = performance.now()
        const actTimeoutMs = activationTimeoutMs()
        const actCancelTimeoutMs = activationCancelTimeoutMs()
        const activationOpts = { activationTimeoutMs: actTimeoutMs, activationCancelTimeoutMs: actCancelTimeoutMs }
        const flTimeoutMs = flushTimeoutMs()
        try {
          await (rt.withSessionLease ?? ((_id, fn) => fn()))(targetSessionId, async () => {
            timings.leaseMs = elapsedSince(leaseStartedAt)
            // Activate/resolve the target Agent BEFORE ensuring capabilities so cold
            // session activation uses its own `activationTimeoutMs` budget and timing
            // attribution. Register visibility before activation so cold `agent/created`
            // capability mounts surface "Preparing tools" while silent wakes stay quiet.
            const endVisible = wake !== false ? rt.beginVisibleCapabilities?.(targetSessionId) : undefined
            let agent
            try {
              agent = await boundedDispatchStage(
                () => resolveAgent(targetSessionId, activationOpts),
                'session activation',
                targetSessionId,
                actTimeoutMs,
                {
                  onTimeout: ({ elapsedMs }) => {
                    timedOutStages.push('session activation')
                    timings.resolveAgentMs = elapsedMs
                  },
                  onLateRejection: (lateError, { elapsedMs }) => {
                    rt.warn?.(
                      'ds-bot: background delivery stage failed stage=%s sessionId=%s messageId=%s elapsedMs=%d errorCode=%s',
                      'session activation',
                      targetSessionId,
                      exchangeId,
                      elapsedMs,
                      safeDispatchErrorCode(lateError),
                    )
                  },
                  onComplete: ({ elapsedMs }) => {
                    if (timings.resolveAgentMs === undefined) timings.resolveAgentMs = elapsedMs
                  },
                },
              )

              // Delegate single-flight coalescing, config/secret keying, per-MCP timeout
              // isolation, and visible preparation status directly to `capabilities.js` —
              // never silently skip healthy MCP startup with a short outer timeout, and
              // never flash preparation status for Bots without capabilities.
              const ensureFn = typeof rt.ensureCapabilities === 'function' ? rt.ensureCapabilities : undefined
              if (ensureFn !== undefined) {
                const capStartedAt = performance.now()
                const ensureOpts = wake !== false ? { ...activationOpts, visible: true } : activationOpts
                try {
                  await ensureFn.call(rt, targetSessionId, ensureOpts)
                } finally {
                  timings.capabilitiesMs = elapsedSince(capStartedAt)
                }
              } else {
                timings.capabilitiesMs = 0
              }
            } finally {
              endVisible?.()
            }

            const injectStartedAt = performance.now()
            if (shouldEnqueue?.(agent) === false) {
              timings.injectMs = elapsedSince(injectStartedAt)
              timings.flushMs = 0
              return exchangeId
            }
            if (wake === false) {
              if (typeof agent.appendNote === 'function') {
                agent.appendNote(message, { idempotencyKey: idemKey })
                enqueued = true
              }
            } else {
              if (steer) agent.steer(message, { idempotencyKey: idemKey })
              else agent.followup(message, { idempotencyKey: idemKey })
              enqueued = true
              rt.notePendingDelivery?.(targetSessionId, { exchangeId, transferId: resolvedTransferId, role, work, replyTo, ...(taskId ? { taskId } : {}) })
            }
            timings.injectMs = elapsedSince(injectStartedAt)

            if (enqueued && typeof ctx.sessions?.flush === 'function') {
              await boundedDispatchStage(
                () => ctx.sessions.flush(agent.session),
                'session flush',
                targetSessionId,
                flTimeoutMs,
                {
                  onTimeout: ({ elapsedMs }) => {
                    timedOutStages.push('session flush')
                    timings.flushMs = elapsedMs
                  },
                  onLateRejection: (lateError, { elapsedMs }) => {
                    rt.warn?.(
                      'ds-bot: background delivery stage failed stage=%s sessionId=%s messageId=%s elapsedMs=%d errorCode=%s',
                      'session flush',
                      targetSessionId,
                      exchangeId,
                      elapsedMs,
                      safeDispatchErrorCode(lateError),
                    )
                  },
                  onLateSettle: ({ rejected, value }) => {
                    if (disposed) return
                    const ok = !rejected && value !== false
                    if (
                      ok
                      && ledgerMeta !== undefined
                      && rt.readOnly?.() === undefined
                      && rt.botOf?.(toId) !== undefined
                      && (from === undefined || rt.botOf?.(fromId) !== undefined)
                      && (bookPeer === undefined || rt.botOf?.(bookPeer) !== undefined)
                    ) {
                      void markLedgerDelivered(ledgerMeta, targetSessionId)
                    }
                    if (typeof onFlushSettled === 'function') {
                      try { onFlushSettled({ ok, rejected }) } catch {}
                    }
                  },
                  onComplete: ({ elapsedMs }) => {
                    if (timings.flushMs === undefined) timings.flushMs = elapsedMs
                  },
                },
              )
            } else {
              timings.flushMs = 0
            }
          })
        } finally {
          if (timings.leaseMs === undefined) timings.leaseMs = elapsedSince(leaseStartedAt)
        }
      }
    } catch (error) {
      if (error?.code === 'session/activation-timeout' && !timedOutStages.includes('session activation')) {
        timedOutStages.push('session activation')
      }
      if (error !== null && typeof error === 'object' && error.delivered === undefined) {
        error.delivered = enqueued
      }
      throw error
    } finally {
      if (dispatchStartedAt !== undefined) {
        const totalMs = elapsedSince(dispatchStartedAt)
        if (timedOutStages.length > 0 || totalMs >= slowLogMs()) {
          const summary = [
            `sessionId=${targetSessionId}`,
            `messageId=${exchangeId}`,
            ...(idemKey !== exchangeId ? [`idempotencyKey=${idemKey}`] : []),
            ...(typeof roomId === 'string' && roomId !== '' ? [`roomId=${roomId}`] : []),
            `role=${safeRole}`,
            `wake=${wake !== false}`,
            `enqueued=${enqueued}`,
            `totalMs=${totalMs}`,
            formatDispatchTimings(timings),
            ...(timedOutStages.length > 0 ? [`timedOut=${timedOutStages.join(',')}`] : []),
          ].join(' ')
          rt.warn?.('ds-bot: delivery dispatch stages %s', summary)
        }
      }
    }

    if (enqueued && ledgerMeta !== undefined) {
      await markLedgerDelivered(ledgerMeta, targetSessionId)
    }
    return exchangeId
  }

  async function exchangeText(entry) {
    if (entry.ledger === true && entry.files?.length > 0) return await fileText(entry.files[0]) ?? { text: headOf(entry.text, TEXT_SHOW_MAX), whole: false }
    if (entry.ledger === true) return { text: headOf(entry.text, TEXT_SHOW_MAX), whole: entry.text.length <= TEXT_SHOW_MAX }
    if (entry.length === undefined) return { text: entry.text, whole: true }
    if (entry.files?.length > 0) return await fileText(entry.files[0]) ?? { text: entry.text, whole: false }
    try {
      for await (const event of rt.eventsBackwards(entry.sessionId ?? rt.chatOf(entry.to), AbortSignal.timeout(HISTORY_TIMEOUT_MS))) {
        if (event.type !== 'user/message' || event.data?.source?.exchangeId !== entry.id) continue
        const delivered = textOf(event.data.content)
        const text = delivered.slice(delivered.indexOf('\n') + 1)
        return { text: headOf(text, TEXT_SHOW_MAX), whole: text.length <= TEXT_SHOW_MAX }
      }
    } catch (error) {
      rt.warn('ds-bot: message %s not read back: %s', entry.id, error)
    }
    return { text: entry.text, whole: false }
  }

  async function attachLong(text, name) {
    if (text.length <= MESSAGE_INLINE_MAX) return { text, files: [] }
    try {
      const file = await ctx.get?.('attachments')?.saveFile({ data: new TextEncoder().encode(text), name })
      if (file === undefined) return undefined
      const wide = text.split('\n').some(line => line.length > READ_LINE_MAX)
      const note = `[A long message: ${text.length} characters. Its start is below; all of it is in the attached file. Read the file before you act on it.${wide ? ` Some lines are longer than the ${READ_LINE_MAX} characters the read tool shows of a line; read those with a shell command.` : ''}]`
      return { text: `${note}\n${headOf(text, LONG_HEAD)}…`, files: [file], length: text.length, displayLength: visibleCharCount(text, { markdown: true }) }
    } catch (error) {
      rt.warn('ds-bot: long message not stored as a file: %s', error)
      return undefined
    }
  }

  async function fileText(file, maxLength = TEXT_SHOW_MAX, mask) {
    const attachments = ctx.get?.('attachments')
    if (attachments === undefined) return undefined
    const decoder = new TextDecoder()
    let text = ''
    try {
      for await (const chunk of attachments.readFileStream(file, AbortSignal.timeout(HISTORY_TIMEOUT_MS))) {
        text += decoder.decode(chunk, { stream: true })
        if (text.length > maxLength) {
          const prefix = headOf(text, maxLength)
          const end = mask?.pendingAt?.(prefix) ?? prefix.length
          return { text: mask === undefined ? prefix : mask(prefix.slice(0, end)), whole: false }
        }
      }
    } catch (error) {
      rt.warn('ds-bot: file %s not read: %s', file?.name, error)
      return undefined
    }
    text += decoder.decode()
    text = mask?.(text) ?? text
    return { text: headOf(text, maxLength), whole: text.length <= maxLength }
  }

  async function projectRoomOverflow(file, maxBytes = Infinity) {
    await rt.loadSecrets()
    const withheld = { name: 'Post.txt', bytes: Buffer.from('[hidden until vault unlocks]'), withheld: true }
    if (rt.groupVaultUnavailable()) return withheld
    const attachments = ctx.get?.('attachments')
    if (attachments === undefined) return undefined
    const chunks = []
    let size = 0
    for await (const chunk of attachments.readFileStream(file, AbortSignal.timeout(HISTORY_TIMEOUT_MS))) {
      size += chunk.length
      if (size > maxBytes) return undefined
      chunks.push(Buffer.from(chunk))
    }
    if (rt.groupVaultUnavailable()) return withheld
    const mask = rt.roomFileTextMask()
    const raw = Buffer.concat(chunks)
    const original = raw.toString('utf8')
    const text = mask(original)
    const name = mask(file.name ?? 'Post.txt')
    const changed = text !== original || name !== file.name
    return { name, bytes: changed ? Buffer.from(text) : raw, changed }
  }

  const exchangesOf = (a, b) => pairMessages(a, b).map((record) => {
    const kept = headOf(record.text ?? '', TEXT_KEPT)
    const { delivered: _delivered, ...rest } = record
    return {
      ...rest,
      text: kept,
      ...(record.length === undefined && kept.length < (record.text ?? '').length
        ? { length: record.text.length, displayLength: visibleCharCount(record.text, { markdown: true }) }
        : {}),
    }
  })
  const formatExchangeRecord = (record) => {
    if (record === undefined) return undefined
    if (record.sessionId !== undefined || (record.length !== undefined && !(record.files?.length > 0))) return record
    return { ...record, ledger: true }
  }
  const exchangeOf = (id, a, b) => formatExchangeRecord(pairRecords(a, b).shown.get(id))
  const exchangeById = (id) => {
    if (typeof id !== 'string' || id === '') return undefined
    for (const cache of pairCache.values()) {
      if (!Array.isArray(cache.peers) || cache.peers.length < 2) continue
      const hit = pairRecords(cache.peers[0], cache.peers[1]).shown.get(id)
      if (hit !== undefined) return formatExchangeRecord(hit)
    }
    const botIds = Object.keys(state.bots ?? {})
    for (let i = 0; i < botIds.length; i += 1) {
      for (let j = i + 1; j < botIds.length; j += 1) {
        const book = pairBook(botIds[i], botIds[j])
        if (pairCache.has(book)) continue
        if (typeof rt.ledger.hasBook === 'function' && !rt.ledger.hasBook(book)) continue
        const hit = pairRecords(botIds[i], botIds[j]).shown.get(id)
        if (hit !== undefined) return formatExchangeRecord(hit)
      }
    }
    return (state.exchanges ?? []).find(item => item?.id === id)
  }

  Object.assign(rt, {
    deliver,
    dropBotLedgers,
    migrateLegacyExchanges,
    exchangeText,
    attachLong,
    projectRoomOverflow,
    fileText,
    exchangesOf,
    exchangeOf,
    exchangeById,
    deliveredReplyOf,
    undeliveredReplyOf,
    markReplyDelivered,
    wasReplyDelivered,
    deliveredFailuresOf,
    wasFailureRequestDelivered,
  })
}
