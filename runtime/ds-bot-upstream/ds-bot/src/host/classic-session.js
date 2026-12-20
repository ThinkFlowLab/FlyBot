import { serviceOf } from './services.js'

const PAGE_MESSAGES = 100
const REPLAY_BATCH_EVENTS = 1024
const MAX_HISTORY_BYTES = 32 * 1024 * 1024
const MAX_STEPS = 200
const MAX_FIELD_BYTES = 128 * 1024
const MAX_MESSAGE_BYTES = 256 * 1024

// DSH reuses immutable event snapshots at the same cut. Keep only byte totals, without pinning any snapshot.
const replaySizes = new WeakMap()

const error = (code, message) => Object.assign(new Error(message), { code })
const bytes = value => Buffer.byteLength(JSON.stringify(value))

export function requireClassicSession(rt, sessionId) {
  if (typeof sessionId !== 'string' || !/^[\w-]{1,128}$/.test(sessionId)) {
    throw error('bot/invalid', 'A Session id is needed')
  }
  if (rt.agentOf?.(sessionId) === undefined) {
    throw error('bot/refused', 'This read is available only for DS Bot Classic sessions')
  }
}

const traceUnavailable = () => error('bot/unavailable', 'The recorded prompt could not be reconstructed')

function checkReplaySize(size) {
  if (size > MAX_HISTORY_BYTES) {
    throw error('bot/limit', 'This session history is too large to reconstruct the prompt trace')
  }
}

async function pageJournal(controller, sessionId, beforeSeq, signal) {
  const requestedBefore = beforeSeq
  const pages = []
  let cursor
  let size = 0
  for (;;) {
    signal.throwIfAborted()
    const page = await controller.events({
      address: { kind: 'session', sessionId },
      maxMessages: PAGE_MESSAGES,
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
      ...(cursor === undefined ? {} : { throughSeq: cursor }),
    }, signal)
    cursor ??= page.cursor
    const events = page.records.map(record => record.event)
    if (!Number.isSafeInteger(cursor) || (page.hasMore && events.length === 0)) throw traceUnavailable()
    size += bytes(events)
    checkReplaySize(size)
    pages.push(events)
    if (!page.hasMore) break
    const oldest = events[0].seq
    if (!Number.isSafeInteger(oldest) || oldest <= 0 || (beforeSeq !== undefined && oldest >= beforeSeq)) throw traceUnavailable()
    beforeSeq = oldest
  }
  const events = pages.reverse().flat()
  const expectedEnd = Math.min(requestedBefore ?? Infinity, cursor + 1)
  if (events.length !== expectedEnd || events.some((event, seq) => event.seq !== seq)) throw traceUnavailable()
  return events
}

async function observeJournal(query, sessionId, signal) {
  signal.throwIfAborted()
  try {
    return await query.observeSession(sessionId, { projectionMode: 'none', signal })
  } catch (cause) {
    if (cause?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') throw error('bot/not-found', 'This Classic session is no longer available')
    throw cause
  }
}

function replayBatchBytes(events, start, end, signal) {
  signal.throwIfAborted()
  const batch = events.slice(start, end)
  if (batch.some((event, offset) => event.seq !== start + offset)) throw traceUnavailable()
  // Between batches, one comma replaces the two adjacent array brackets.
  return bytes(batch) - (start === 0 ? 0 : 1)
}

function observationEvents(observation, beforeSeq, signal) {
  const { header, cursor } = observation
  if (header?.cwd === undefined) throw error('bot/not-found', 'This Classic session is no longer available')
  if (header.origin === 'subagent') throw error('bot/refused', 'This read is available only for DS Bot Classic sessions')
  const events = observation.events
  if (!Number.isSafeInteger(cursor) || events.length !== cursor + 1) throw traceUnavailable()
  const end = Math.min(beforeSeq ?? events.length, events.length)
  let sizes = replaySizes.get(events)
  if (sizes === undefined) {
    sizes = [0]
    if (Object.isFrozen(events)) replaySizes.set(events, sizes)
  }
  const completeBatches = end === events.length
    ? Math.ceil(end / REPLAY_BATCH_EVENTS)
    : Math.floor(end / REPLAY_BATCH_EVENTS)
  for (let i = sizes.length - 1; i < completeBatches; i++) {
    const start = i * REPLAY_BATCH_EVENTS
    const size = sizes[i] + replayBatchBytes(events, start, Math.min(start + REPLAY_BATCH_EVENTS, end), signal)
    checkReplaySize(size)
    sizes.push(size)
  }
  const start = completeBatches * REPLAY_BATCH_EVENTS
  if (start < end) checkReplaySize(sizes[completeBatches] + replayBatchBytes(events, start, end, signal))
  return end === events.length ? events : events.slice(0, end)
}

function collectSteps(events) {
  const steps = new Map()
  for (const { type, data, seq } of events) {
    if (type === 'step/start') {
      steps.set(`${data.turn}:${data.step}`, { turn: data.turn, step: data.step, startSeq: seq, requestThroughSeq: null })
    } else if (type === 'assistant/message' || type === 'assistant/attempt') {
      const step = steps.get(`${data.turn}:${data.step}`)
      if (step !== undefined) step.requestThroughSeq ??= seq - 1
    }
  }
  return [...steps.values()]
}

function boundedPrompt(header, system, messages) {
  const headerOmitted = bytes(header) > MAX_FIELD_BYTES
  const systemOmitted = bytes(system) > MAX_FIELD_BYTES
  const tail = []
  let remaining = MAX_MESSAGE_BYTES - 2
  for (let i = messages.length - 1; i >= 0; i--) {
    remaining -= bytes(messages[i]) + 1
    if (remaining < 0) break
    tail.push(messages[i])
  }
  return {
    header: headerOmitted ? null : header,
    system: systemOmitted ? null : system,
    messages: tail.reverse(),
    omitted: { header: headerOmitted, system: systemOmitted, messages: messages.length - tail.length },
  }
}

export async function readClassicTrace(rt, { sessionId, turn, step, beforeSeq }, signal) {
  requireClassicSession(rt, sessionId)
  if ([turn, step, beforeSeq].some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 1))
    || (step !== undefined && turn === undefined)) {
    throw error('bot/invalid', 'Use positive integer turn, step and beforeSeq values; step requires turn')
  }
  const query = serviceOf(rt.ctx, 'sessionQuery')
  if (typeof query?.observeSession !== 'function') {
    const events = await pageJournal(rt.ctx.sessionController, sessionId, beforeSeq, signal)
    return traceFromEvents(rt, { sessionId, turn, step }, events)
  }
  const observation = await observeJournal(query, sessionId, signal)
  try {
    signal.throwIfAborted()
    return await traceFromEvents(rt, { sessionId, turn, step }, observationEvents(observation, beforeSeq, signal))
  } finally {
    observation[Symbol.dispose]()
  }
}

async function traceFromEvents(rt, { sessionId, turn, step }, events) {
  requireClassicSession(rt, sessionId)
  const steps = collectSteps(events)
  const selected = steps.findLast(entry => (turn === undefined || entry.turn === turn) && (step === undefined || entry.step === step))
  if (selected === undefined && turn !== undefined) throw error('bot/not-found', 'This step is not in the recorded trace')
  const visible = steps.slice(-MAX_STEPS)
  const result = {
    sessionId,
    steps: visible,
    nextBeforeSeq: steps.length > visible.length ? visible[0].startSeq : null,
    selected: selected ?? null,
    prompt: null,
  }
  if (selected?.requestThroughSeq == null) return result

  const sessionMod = await import('@deepseek-ai/dsh-session')
  const { deriveEventMessage } = sessionMod
  let foldSurface = sessionMod.foldSurface
  let foldRequestHeader = sessionMod.foldRequestHeader
  let canonicalHeader = sessionMod.canonicalHeader
  if (typeof foldSurface !== 'function' || (typeof foldRequestHeader !== 'function' && typeof canonicalHeader !== 'function')) {
    try {
      const storeMod = await import('@deepseek-ai/dsh-session-store')
      if (typeof foldSurface !== 'function') foldSurface = storeMod.foldSurface
      if (typeof canonicalHeader !== 'function') canonicalHeader = storeMod.canonicalHeader
    } catch {}
  }
  if (typeof foldSurface !== 'function') throw traceUnavailable()
  requireClassicSession(rt, sessionId)
  const prefix = events.slice(0, selected.requestThroughSeq + 1)
  let surface
  let header
  try {
    const sessions = serviceOf(rt.ctx, 'sessions')
    surface = foldSurface(prefix, sessions?.messageProjections ?? [])
    if (typeof foldRequestHeader === 'function') {
      header = foldRequestHeader(prefix) ?? null
    } else {
      const request = prefix.findLast(event => event.type === 'request/header')
      header = request === undefined ? null
        : (typeof canonicalHeader === 'function' ? canonicalHeader(request.data.header) : (request.data?.header ?? null))
    }
  } catch {
    throw traceUnavailable()
  }
  const messages = []
  let system = null
  const activeSections = new Map()
  try {
    for (const seq of surface.nodes) {
      const event = prefix[seq]
      const message = deriveEventMessage(event, surface.projectedMessages)
      if (event.type === 'system/message') {
        const sections = message?.source?.sections
        if (Array.isArray(sections) && Array.isArray(message?.content)) {
          // DSH 0.3.0 emits incremental section updates and retirements (`contentIndex` omitted).
          for (const sec of sections) {
            if (typeof sec?.name !== 'string' || sec.name === '') continue
            if (typeof sec.contentIndex === 'number') {
              const block = message.content[sec.contentIndex]
              if (block !== undefined) activeSections.set(sec.name, block)
            } else {
              activeSections.delete(sec.name)
            }
          }
          system = activeSections.size > 0
            ? { ...message, content: [...activeSections.values()] }
            : null
        } else {
          activeSections.clear()
          system = message
        }
      }
      if (message !== null) messages.push(message)
    }
  } catch {
    throw traceUnavailable()
  }
  return { ...result, prompt: boundedPrompt(header, system, messages) }
}

export async function listClassicSubagents(rt, sessionId, signal) {
  requireClassicSession(rt, sessionId)
  const subagents = serviceOf(rt.ctx, 'subagents')
  if (typeof subagents?.listDescendants !== 'function') {
    throw error('bot/unavailable', 'Subagent discovery is not available on this host')
  }
  const rows = await subagents.listDescendants(sessionId, signal)
  requireClassicSession(rt, sessionId)
  return {
    sessionId,
    descendants: rows.map(row => ({
      id: row.id,
      parentId: row.parentId,
      depth: row.depth,
      title: row.label || row.name || row.id,
      agentName: row.name ?? null,
      mode: row.mode ?? 'unknown',
      status: row.activity ?? 'unknown',
      external: row.mode === 'external',
      transcriptAvailable: row.kind === 'child' && row.mode !== 'external',
      ...(row.kind === 'diagnostic' ? { reason: row.reason } : {}),
    })),
  }
}

export const CLASSIC_STATS_KEYS = ['tokenUsage', 'contextPressure', 'sessionStats']

export function classicStatsValue(key, value) {
  if (value == null) return null
  if (key !== 'contextPressure') return value
  const { projectedTokens, pressureTokens, contextWindow } = value
  const used = projectedTokens ?? pressureTokens
  const percent = Number.isFinite(used) && used >= 0 && Number.isFinite(contextWindow) && contextWindow > 0
    ? Math.min(100, Math.round(used * 100 / contextWindow)) : null
  return { projectedTokens, pressureTokens, contextWindow, percent }
}
