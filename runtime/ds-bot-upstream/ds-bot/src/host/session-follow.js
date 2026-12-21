// A Session's log for a window that draws the conversation itself (the desktop app's own
// interface): DSH's `follow` and `page`, passed on through ds-bot's own channel so the
// window never calls DSH's services. Alongside DS Bot's mention refs, the frames carry an opening
// snapshot with its cursor, then every committed event in order, and the reply being
// written (`assistant-stream`). A window that reconnects names the last committed seq it
// holds as `after`; when the opening no longer reaches back to it, the missing durable
// events are paged in first, then the opening and live frames follow in order. An earlier
// page is `session-page` with `beforeSeq`.
// DSH tells a follow about events committed in its own process. A window that only reads the
// team (another dsh holds it) gets the opening and no later events; it opens again when the
// live feed says the team changed.
//   GET  api/bot/session?id=<Session>[&parent=<Session>&mode=<mode>][&max=<messages>][&after=<seq>]
//        Server-Sent Events: `frame` (one follow frame), `error` ({ code, message }), `end`
//   POST api/bot `session-page` { sessionId, parent?, mode?, beforeSeq?, throughSeq?, maxMessages? }
// Reading never wakes a Session: the follow is passive.
import { randomUUID } from 'node:crypto'
import { isCorruptSessionError } from '../shared/session-corruption.js'
import { errorCode } from './errors.js'
import { redactDeep, streamVaultText } from './secrets.js'
import { CLASSIC_STATS_KEYS, classicStatsValue, requireClassicSession } from './classic-session.js'
import { HANDOFF_ACK, ROUTE, VAULT_SHELL_TOOL } from './constants.js'
import { serviceOf } from './services.js'
import { stripReasoning } from './text.js'

export const SESSION_ROUTE = `${ROUTE}/session`
const KEEPALIVE_MS = 20_000
const OPENING_SNAPSHOT_TIMEOUT_MS = 30_000
// A window that stops reading is let go once this many frames wait for it; it opens again.
const MAX_QUEUED = 512
const SUBAGENT_MODES = new Set(['one-shot', 'continuable', 'unknown'])
const SESSION_ID = /^[\w-]{1,128}$/
const ACTIVITY_ROWS = 24
const ACTIVITY_HANDLES = 1000
const preview = value => typeof value === 'string' ? value.trim().slice(0, 1200) : ''

function assistantPreview(content, redact) {
  if (typeof content === 'string') return preview(redact(stripReasoning(content)))
  if (!Array.isArray(content)) return ''
  const blocks = content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text)
  const separated = stripReasoning(blocks.join('\n'))
  if (blocks.length > 1) {
    // A block boundary can also fall inside a reasoning tag or a vault value.
    const joined = stripReasoning(blocks.join(''))
    const masked = redact(joined)
    if (masked !== joined || joined.replace(/\s/g, '') !== separated.replace(/\s/g, '')) return preview(masked)
  }
  return preview(redact(separated))
}

function activityTrace(events, turn, redact) {
  const rows = []
  const calls = new Map()
  let startedAt
  let finishedAt
  let reason
  let step
  let recentError
  for (const { type, data, time, seq } of events) {
    if (data?.turn !== turn) continue
    if (type === 'turn/start') startedAt = time
    else if (type === 'turn/end') {
      finishedAt = time
      reason = data.reason?.kind
      if (data.reason?.error || data.reason?.message) recentError ||= 'The turn ended with an error.'
    } else if (type === 'step/start') step = data.step
    else if (type === 'tool/call' || type === 'tool/ptc-dispatch-start') {
      const row = { seq, kind: 'tool', name: preview(data.name ?? data.toolName), step: data.step ?? step, status: 'running' }
      rows.push(row)
      calls.set(data.subCallId ?? data.callId, row)
    } else if (type === 'tool/result' || type === 'tool/ptc-dispatch') {
      const message = data.message ?? data.result ?? data
      const id = data.subCallId ?? message.toolCallId ?? message.source?.callId ?? data.callId
      const row = calls.get(id) ?? { seq, kind: 'tool', name: preview(data.name ?? data.toolName), step: data.step ?? step }
      if (!calls.has(id)) rows.push(row)
      const error = message.error ?? data.error
      row.status = message.isError || data.isError || data.ok === false || error != null ? 'failed' : 'done'
      if (row.status === 'failed') recentError = 'A tool call failed.'
    } else if (type === 'assistant/message') {
      const text = assistantPreview(data.message?.content, redact)
      if (text) rows.push({ seq, kind: 'output', text, step: data.step ?? step })
    }
  }
  if (finishedAt !== undefined) {
    for (const row of calls.values()) if (row.status === 'running') row.status = 'ended'
  }
  return { startedAt, finishedAt, reason, step, recentError, rows: rows.slice(-ACTIVITY_ROWS), truncated: rows.length > ACTIVITY_ROWS }
}

function followClassicStats(rt, sessionId, write) {
  const pending = new Map()
  let cursor
  const emit = (kind, seq, values) => write('classic-stats', { kind, sessionId, asOfSeq: seq, values }, { live: true })
  const off = serviceOf(rt.ctx, 'sessionProjections')?.onEventChanged?.((session, changes, seq) => {
    if (session.id !== sessionId || rt.agentOf?.(sessionId) === undefined || (cursor !== undefined && seq <= cursor)) return
    const values = {}
    for (const { key, val } of changes) {
      if (!CLASSIC_STATS_KEYS.includes(key)) continue
      const value = classicStatsValue(key, val)
      if (cursor === undefined) pending.set(key, { seq, value })
      else values[key] = value
    }
    if (Object.keys(values).length > 0) {
      cursor = seq
      emit('delta', cursor, values)
    }
  })
  return {
    baseline(frame) {
      requireClassicSession(rt, sessionId)
      cursor = frame.projections?.asOfSeq ?? frame.cursor
      const values = Object.fromEntries(CLASSIC_STATS_KEYS.map(key => [key, classicStatsValue(key, frame.projections?.values?.[key])]))
      emit('snapshot', cursor, values)
      const newer = [...pending].filter(([, entry]) => entry.seq > cursor)
      pending.clear()
      if (newer.length === 0) return
      cursor = Math.max(...newer.map(([, entry]) => entry.seq))
      emit('delta', cursor, Object.fromEntries(newer.map(([key, entry]) => [key, entry.value])))
    },
    close: () => off?.(),
  }
}

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const missing = message => Object.assign(new Error(message), { code: 'bot/not-found' })
// A number field: absent, or a whole number from `min` (DSH takes -1 as an empty cut).
const whole = (value, name, min = 0) => {
  if (value === undefined || value === null || value === '') return undefined
  const number = Number(value)
  if (!Number.isInteger(number) || number < min) throw invalid(`${name} must be a whole number from ${min}`)
  return number
}

/**
 * The DSH address a request names: a Session, or a subagent Session under its parent.
 * @param {{ sessionId?: unknown, parent?: unknown, mode?: unknown }} request
 */
export function addressOf({ sessionId, parent, mode }) {
  const id = typeof sessionId === 'string' ? sessionId : ''
  if (!SESSION_ID.test(id)) throw invalid('A Session id is needed')
  if (parent === undefined || parent === null || parent === '') return { kind: 'session', sessionId: id }
  if (typeof parent !== 'string' || !SESSION_ID.test(parent)) throw invalid('The parent Session id is not one')
  if (mode !== undefined && mode !== null && mode !== '' && !SUBAGENT_MODES.has(mode)) throw invalid(`A subagent mode is one of ${[...SUBAGENT_MODES].join(', ')}`)
  return { kind: 'subagent', parentSessionId: parent, childSessionId: id, mode: SUBAGENT_MODES.has(mode) ? mode : 'unknown' }
}

// DSH's refusals as the window hears them: a Session or subagent that is not there is
// not-found (the window stops asking); an address DSH turns away (a subagent's Session read
// without its parent, or under another one) is refused; anything else as every endpoint.
const GONE = new Set(['session/not-found', 'subagent/not-found'])
const TURNED_AWAY = new Set(['session/agent-busy', 'subagent/unauthorized'])
export function windowError(error) {
  const message = error?.message ?? String(error)
  if (GONE.has(error?.code) || /^session ".*" not found$/.test(message)) return Object.assign(new Error(message), { code: 'bot/not-found' })
  if (TURNED_AWAY.has(error?.code)) return Object.assign(new Error(message), { code: 'bot/refused' })
  if (isCorruptSessionError(error)) return Object.assign(new Error(message, { cause: error }), { code: 'bot/session-corrupt' })
  return error
}

export function install(rt) {
  const { ctx } = rt
  const encoder = new TextEncoder()
  const controller = () => ctx.sessionController
  /** @type {Set<() => void>} */
  const open = new Set()
  let disposed = false
  const ownerSession = address => address.kind === 'session' ? address.sessionId : address.parentSessionId
  const targetSession = address => address.kind === 'session' ? address.sessionId : address.childSessionId
  const hiddenRoomMember = id => {
    if (rt.groupOwners.has(id)) return true
    const owner = rt.pastOwners.get(id)
    return owner?.roomId !== undefined && owner.botId !== undefined
      && rt.roomOf(owner.roomId)?.segments?.[owner.botId]?.some(part => part.sessionId === id)
  }
  const requireGenericRead = address => {
    if (hiddenRoomMember(ownerSession(address)) || hiddenRoomMember(address.childSessionId)) {
      throw Object.assign(new Error('Use the group activity view for member work'), { code: 'bot/refused' })
    }
  }
  const groupAddress = address => {
    const id = ownerSession(address)
    return rt.groupOwners.has(id) || rt.roomOwners.has(id)
      || rt.taskOwners.get(id)?.roomId !== undefined || rt.pastOwners.get(id)?.roomId !== undefined
  }
  const vaultTool = name => name === VAULT_SHELL_TOOL || name === 'request_secret'
  const withoutInputs = ({ arguments: _arguments, input: _input, ...rest }) => rest
  const projectArgument = (id, args) => {
    if (typeof args === 'string') {
      let parsed
      try { parsed = JSON.parse(args) } catch { return rt.redactGroupVault(id, args) }
      const masked = rt.redactGroupVaultArgument(id, parsed)
      return masked === parsed ? args : JSON.stringify(masked)
    }
    return rt.redactGroupVaultArgument(id, args)
  }
  const projectInputs = (address, data) => {
    if (vaultTool(data?.name ?? data?.toolName)) return withoutInputs(data)
    const sessionId = ownerSession(address)
    const inputs = Object.fromEntries(['arguments', 'input'].filter(key => Object.hasOwn(data ?? {}, key))
      .map(key => [key, projectArgument(sessionId, data[key])]))
    return { ...data, ...inputs }
  }
  const projectChunk = (address, chunk) => {
    if (chunk?.type === 'tool-call-delta') return { ...chunk, argumentsDelta: '' }
    if (chunk?.block?.type === 'tool-call') {
      return { ...chunk, block: projectInputs(address, chunk.block) }
    }
    if (chunk?.block?.type === 'file' || chunk?.block?.type === 'image') {
      return { ...chunk, block: projectBlock(ownerSession(address), chunk.block) }
    }
    return chunk
  }
  const projectAttempt = (address, stream, liveText, attemptId) => {
    const id = ownerSession(address)
    const projectText = liveText ?? streamVaultText(() => rt.groupVaultMask(id))
    return stream.map(frame => {
      if (frame.type === 'tool-call-chunks') return { ...frame, args: frame.args.map(() => '') }
      if (frame.type === 'text-chunks' || frame.type === 'reasoning-chunks') {
        const type = frame.type === 'text-chunks' ? 'text-delta' : 'reasoning-delta'
        return { ...frame, texts: frame.texts.map(text => projectText({ type, index: frame.index, text }, attemptId).text) }
      }
      if (frame.type === 'chunk') return { ...frame, chunk: projectText(projectChunk(address, frame.chunk), attemptId) }
      return frame
    })
  }
  const projectEvent = (address, event, { live = false } = {}) => {
    if (groupAddress(address)) {
      if ((event?.type === 'agent/inbox/spliced' || event?.type === 'agent/inbox/note-spliced') && Array.isArray(event.data?.inserted)) {
        const id = ownerSession(address)
        const inserted = event.data.inserted.map(message => projectPendingMessage(id, message))
        return { ...event, data: { ...event.data, inserted } }
      }
      if (event?.type === 'tool/call' || event?.type === 'tool/ptc-dispatch-start') {
        return { ...event, data: projectInputs(address, event.data) }
      }
      if (event?.type === 'tool/result' || event?.type === 'tool/ptc-dispatch') {
        return { ...event, data: rt.redactGroupVault(ownerSession(address), projectInputs(address, event.data)) }
      }
      if (event?.type === 'system/message' || event?.type === 'subagent/catalog' || event?.type === 'compaction/summary') {
        event = { ...event, data: rt.redactGroupVault(ownerSession(address), event.data) }
      }
      if (event?.type === 'user/message' && event.data) {
        const { content, source, ...fields } = event.data
        const id = ownerSession(address)
        const projectedSource = source === undefined ? {} : { source: projectSource(id, source) }
        const projected = source?.kind === 'schedule' ? rt.projectScheduleContent(id, content) : projectContent(id, content)
        event = { ...event, data: { ...rt.redactGroupVault(id, fields), ...projectedSource, content: projected } }
      }
      if (event?.type === 'deliverables/presented' && Array.isArray(event.data?.files)) {
        const id = ownerSession(address)
        event = { ...event, data: { ...event.data, files: event.data.files.map(file => rt.projectGroupFile(id, file)) } }
      }
      if (event?.type === 'assistant/attempt' && Array.isArray(event.data?.stream)) {
        return { ...event, data: { ...event.data, stream: projectAttempt(address, event.data.stream) } }
      }
      if (event?.type === 'assistant/message' && Array.isArray(event.data?.message?.content)) {
        const message = event.data.message
        const stream = Array.isArray(event.data.stream) ? projectAttempt(address, event.data.stream) : undefined
        event = { ...event, data: { ...event.data, ...(stream === undefined ? {} : { stream }), message: { ...message,
          content: projectContent(ownerSession(address), message.content).map(block =>
            ['tool-call', 'tool_use'].includes(block?.type) ? projectInputs(address, block) : block) } } }
      }
    }
    if (event?.type !== 'user/message' && event?.type !== 'assistant/message') return event
    const sessionId = address.kind === 'session' ? address.sessionId : address.childSessionId
    const botMentions = rt.sessionMentionData?.(sessionId, event.seq)
    const rpcId = event.type === 'user/message'
      && event.data?.source?.kind === 'user'
      && typeof event.data?.source?.rpcId === 'string'
      && event.data.source.rpcId.trim() !== ''
      ? event.data.source.rpcId.trim()
      : ''
    const durable = rpcId !== '' && rt.isUserMessageDurable?.(sessionId, rpcId, { liveFrame: live }) === true
    if (botMentions === undefined && !durable) return event
    return {
      ...event,
      ...(botMentions === undefined ? {} : { botMentions }),
      ...(durable ? { durable: true } : {}),
    }
  }
  const projectSource = (id, source, pending = false) => {
    if (source === null || typeof source !== 'object') return source
    const { kind: _kind, role: _role, senderSessionId: _sender, exchangeId: _exchange, via: _via, presented, ...display } = source
    if (pending) {
      delete display.rpcId
      delete display.callId
    }
    return { ...source, ...rt.redactGroupVault(id, display),
      ...(Array.isArray(presented) ? { presented: presented.map(file => rt.projectGroupFile(id, file)) } : {}) }
  }
  const projectBlock = (id, block) => {
    if (block?.type === 'tool-call' || block?.type === 'tool_use' || block === null || typeof block !== 'object') return block
    const { type: _type, attachment, ...display } = block
    return { ...block, ...rt.redactGroupVault(id, display),
      ...(attachment === undefined ? {} : { attachment: rt.projectGroupFile(id, attachment) }) }
  }
  const projectContent = (id, content) => Array.isArray(content)
    ? content.map(block => projectBlock(id, block)) : rt.redactGroupVault(id, content)
  const projectPendingMessage = (id, message) => {
    if (!message || typeof message !== 'object' || !groupAddress({ kind: 'session', sessionId: id })) return message
    const { id: _id, role: _role, source, content, ...display } = message
    return {
      ...message,
      ...rt.redactGroupVault(id, display),
      ...(source === undefined ? {} : { source: projectSource(id, source, true) }),
      ...(content === undefined ? {} : { content: source?.kind === 'schedule'
        ? rt.projectScheduleContent(id, content) : projectContent(id, content) }),
    }
  }
  rt.projectPendingMessage = projectPendingMessage
  rt.roomsMatchingPendingInput = async (mask, knownRooms) => {
    const matches = new Set()
    const relays = [...rt.roomOwners, ...[...rt.pastOwners].filter(([, owner]) => owner.roomId !== undefined && owner.botId === undefined)
      .map(([id, owner]) => [id, owner.roomId])]
    for (const [id, roomId] of relays) {
      if (knownRooms.has(roomId) || matches.has(roomId)) continue
      const inbox = await rt.readSessionInbox(id).catch(() => undefined)
      if (!inbox?.inboxPresent) {
        if (serviceOf(ctx, 'sessionQuery') !== undefined) matches.add(roomId)
        continue
      }
      if ([...inbox.nextTurn, ...inbox.nextStep].some(message => {
        let matched = false
        const detect = text => {
          const projected = mask(text)
          matched ||= projected !== text
          return projected
        }
        if (message?.source?.kind === 'schedule') rt.projectScheduleContent(id, message.content, detect, false)
        return matched || redactDeep(message, mask) !== message
      })) matches.add(roomId)
    }
    return [...matches]
  }
  rt.projectGroupSessionEvent = (sessionId, event) => projectEvent({ kind: 'session', sessionId }, event)
  const projectInbox = (address, inbox) => groupAddress(address) && inbox && typeof inbox === 'object'
    ? Object.fromEntries(Object.entries(inbox).map(([lane, messages]) => [lane, Array.isArray(messages)
      ? messages.map(message => projectPendingMessage(ownerSession(address), message)) : messages]))
    : inbox
  const withMentionRecords = (address, page, projectText) => {
    const baseline = page.assistantStream
    const attempt = baseline?.activeAttempt
    const assistantStream = groupAddress(address) && Array.isArray(attempt?.stream)
      ? { ...baseline, activeAttempt: { ...attempt, stream: projectAttempt(address, attempt.stream, projectText, attempt.attemptId) } } : baseline
    const projections = page.projections
    const inbox = projectInbox(address, projections?.values?.inbox)
    return {
      ...page,
      ...(inbox === projections?.values?.inbox ? {} : { projections: { ...projections, values: { ...projections.values, inbox } } }),
      ...(assistantStream === undefined ? {} : { assistantStream }),
      records: page.records.map(record => {
        const event = projectEvent(address, record.event)
        return event === record.event ? record : { ...record, event }
      }),
    }
  }
  const projectStream = (address, value, projectText) => {
    const chunk = value?.frame?.chunk
    if (value?.type !== 'assistant-stream' || !groupAddress(address) || !chunk) return value
    const projected = projectText(projectChunk(address, chunk), value.frame.attemptId)
    return projected === chunk ? value : { ...value, frame: { ...value.frame, chunk: projected } }
  }

  const stale = message => Object.assign(new Error(message), { code: 'bot/stale' })

  // A reconnect names the last committed seq the window holds. DSH's follow always opens
  // at the current end, so a gap wider than its opening is filled from cold-safe pages
  // before the opening and any live frames reach the window.
  const gapBefore = async (address, after, opening, maxMessages, signal) => {
    const boundary = opening.records[0]?.event?.seq ?? opening.cursor + 1
    if (!Number.isSafeInteger(boundary) || after >= boundary - 1) return []
    const pages = []
    let beforeSeq = boundary
    for (;;) {
      const request = {
        address,
        beforeSeq,
        throughSeq: opening.cursor,
        ...(maxMessages === undefined ? {} : { maxMessages }),
      }
      const page = await controller().events(request, signal).catch((error) => { throw windowError(error) })
      const events = (page.records ?? []).map(record => record.event).filter(event => Number.isSafeInteger(event?.seq))
      if (events.length === 0) {
        if (page.hasMore) throw stale('Session history could not be paged to the reconnect position')
        break
      }
      pages.unshift(events)
      const oldest = events[0].seq
      // Paging must move strictly backwards; a page that repeats its own cut would loop forever.
      if (oldest >= beforeSeq) throw stale('Session history could not be paged to the reconnect position')
      if (oldest <= after + 1) {
        return pages.flat()
          .filter(event => event.seq > after && event.seq < boundary)
          .map(event => ({ type: 'event', event }))
      }
      if (!page.hasMore) break
      beforeSeq = oldest
    }
    throw stale('Session history no longer reaches the reconnect position')
  }

  async function* resumedFollow(request, after, signal) {
    const rawOpeningTimeout = rt.config?.sessionFollowOpeningTimeoutMs
    const openingTimeoutMs = Number.isFinite(rawOpeningTimeout) && rawOpeningTimeout > 0
      ? rawOpeningTimeout
      : OPENING_SNAPSHOT_TIMEOUT_MS
    if (signal?.aborted) return
    const followStop = new AbortController()
    let openingTimedOut = false
    let openingAborted = false
    let openingTimer = null
    let rejectOpening = null
    const clearOpeningTimer = () => {
      if (openingTimer !== null) {
        clearTimeout(openingTimer)
        openingTimer = null
      }
    }
    const onParentAbort = () => {
      clearOpeningTimer()
      followStop.abort(signal?.reason)
      if (rejectOpening !== null) {
        openingAborted = true
        const reject = rejectOpening
        rejectOpening = null
        reject(signal?.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      }
    }
    if (signal?.aborted) followStop.abort(signal.reason)
    else signal?.addEventListener?.('abort', onParentAbort, { once: true })
    const stream = controller().follow(request, followStop.signal)
    const iterator = stream[Symbol.asyncIterator]()
    try {
      const openingPhase = await new Promise((resolve, reject) => {
        if (signal?.aborted) {
          openingAborted = true
          reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }))
          return
        }
        rejectOpening = reject
        // Keep the opening watchdog ref'd so Node 22 in-memory/IPC callers do not exit
        // the event loop before the timeout fires; clearOpeningTimer() runs on settle,
        // parent abort, and plugin dispose so the timer never outlives the stream.
        openingTimer = setTimeout(() => {
          openingTimer = null
          rejectOpening = null
          openingTimedOut = true
          const err = Object.assign(new Error('Opening session snapshot timed out'), { code: 'bot/unavailable' })
          followStop.abort(err)
          reject(err)
        }, openingTimeoutMs)
        ;(async () => {
          const first = await iterator.next()
          if (first.done) return { done: true, gap: [], opening: undefined }
          const opening = first.value
          const gap = opening?.type === 'snapshot' && after !== undefined
            ? await gapBefore(request.address, after, opening, request.maxMessages, followStop.signal)
            : []
          return { done: false, gap, opening }
        })().then(
          (res) => { clearOpeningTimer(); rejectOpening = null; resolve(res) },
          (err) => { clearOpeningTimer(); rejectOpening = null; reject(err) },
        )
      })
      if (openingPhase.done) return
      for (const frame of openingPhase.gap) yield frame
      yield openingPhase.opening
      for (;;) {
        const next = await iterator.next()
        if (next.done) return
        yield next.value
      }
    } catch (error) {
      if (openingTimedOut && !signal?.aborted) {
        throw Object.assign(new Error('Opening session snapshot timed out'), { code: 'bot/unavailable' })
      }
      throw error
    } finally {
      clearOpeningTimer()
      rejectOpening = null
      signal?.removeEventListener?.('abort', onParentAbort)
      if (openingTimedOut || openingAborted) void Promise.resolve(iterator.return?.()).catch(() => {})
      else await iterator.return?.().catch?.(() => {})
    }
  }

  const activityHandles = new Map()
  const resolveActivity = ({ roomId, botId, handle }) => {
    const selection = activityHandles.get(handle)
    const room = rt.roomOf(roomId)
    const bot = rt.botOf(botId)
    if (selection === undefined || selection.roomId !== roomId || selection.botId !== botId
      || !room?.members.includes(botId) || bot === undefined || bot.private === true || bot.privacy === true
      || room.sessions?.[botId] !== selection.sessionId) throw missing('The group activity is no longer available')
    return selection
  }
  const requireLiveActivity = body => {
    const selection = resolveActivity(body)
    if (!rt.canStopRoomActivity(selection.sessionId, selection.turn)) throw stale('This group activity is no longer active')
    return selection
  }
  const startEventTurn = event => Number.isSafeInteger(event?.data?.turn) ? event.data.turn : undefined
  const backgroundOnTurn = (sessionId, turn) => (
    rt.activeRoomSubagentTurn?.(sessionId, { turn }) === turn || rt.hasRoomActivityJobs?.(sessionId, turn)
  )
  const isHandoffAckTurn = (records, turn) => {
    const texts = records.filter(event => event.type === 'assistant/message' && event.data?.turn === turn)
      .flatMap(event => event.data?.message?.content ?? []).filter(block => block?.type === 'text').map(block => block.text)
    return texts.length > 0 && texts.every(text => text === HANDOFF_ACK)
  }
  // Clicks made during a part switch carry the switch time; the turn the Bot resumes with starts after it.
  const switchClicks = new Set()
  const clickedActivityTurn = ({ pinnedTurn, since, switching, live, records, sessionId }) => {
    if (Number.isSafeInteger(pinnedTurn)) return pinnedTurn
    const lastStart = records.findLast(event => event.type === 'turn/start')
    const owner = rt.groupOwners.get(sessionId)
    const switchKey = `${owner?.roomId}\0${owner?.botId}\0${since}`
    if (Number.isFinite(since) && [...(rt.switchJobs?.() ?? [])].some(job => job.roomId === owner?.roomId && job.botId === owner?.botId && job.since === since)) {
      switchClicks.delete(switchKey)
      switchClicks.add(switchKey)
      if (switchClicks.size > ACTIVITY_HANDLES) switchClicks.delete(switchClicks.values().next().value)
      return undefined
    }
    if (Number.isFinite(since) && (switching === true || switchClicks.has(switchKey))) {
      const after = records.filter(event => event.type === 'turn/start' && startEventTurn(event) !== undefined && event.time >= since).map(startEventTurn)
      const resumed = after.find(turn => !isHandoffAckTurn(records, turn))
        ?? (live?.turn !== undefined && live.since >= since && !after.includes(live.turn) ? live.turn : undefined)
      if (resumed === undefined && after.length > 0 && live?.turn === undefined) {
        throw missing('The Bot had no group work to resume after switching')
      }
      return resumed
    }
    const liveIsNew = Number.isFinite(since) && live?.turn !== undefined && Number.isFinite(live.since) && live.since > since
    const exactSub = rt.activeRoomSubagentTurn?.(sessionId, { since })
    const laterSub = rt.activeRoomSubagentTurn?.(sessionId, { since, afterSince: true })
    const laterSubTurn = laterSub !== undefined && (!liveIsNew || laterSub !== live.turn) ? laterSub : undefined
    const jobTurn = rt.liveRoomActivityJobTurn?.(sessionId, { except: liveIsNew ? live.turn : undefined })
    const startAtSince = Number.isFinite(since)
      ? records.findLast(event => event.type === 'turn/start' && startEventTurn(event) !== undefined && event.time === since)
      : undefined
    if (Number.isSafeInteger(exactSub)) return exactSub
    const started = startEventTurn(startAtSince)
    if (started !== undefined) return started
    if (live?.turn !== undefined && !liveIsNew && live.since === since) return live.turn
    if (laterSubTurn !== undefined) return laterSubTurn
    if (Number.isSafeInteger(jobTurn)) return jobTurn
    if (live?.turn !== undefined && !liveIsNew) return live.turn
    if (!Number.isFinite(since)) return startEventTurn(lastStart)
    // Work that ended before the first poll still belongs to the turn that was running at `since`.
    return startEventTurn(records.findLast(event => event.type === 'turn/start' && startEventTurn(event) !== undefined && event.time <= since))
  }
  const dropIdleActivityHandles = keep => {
    for (const [id, selection] of activityHandles) {
      if (activityHandles.size <= ACTIVITY_HANDLES) return
      if (id === keep) continue
      if (rt.live.get(selection.sessionId)?.turn === selection.turn) continue
      if (backgroundOnTurn(selection.sessionId, selection.turn)) continue
      activityHandles.delete(id)
    }
  }

  async function groupActivity({ roomId, botId, handle, since, switching }, signal) {
    if (!SESSION_ID.test(roomId ?? '') || !SESSION_ID.test(botId ?? '')) throw invalid('A group and member are needed')
    await rt.load()
    const room = rt.roomOf(roomId)
    const bot = rt.botOf(botId)
    if (!room?.members.includes(botId) || bot === undefined || bot.private === true || bot.privacy === true) throw missing('Group member not found')
    const sessionId = room.sessions?.[botId]
    const owner = rt.groupOwners.get(sessionId)
    const pinnedTurn = handle === undefined ? undefined : resolveActivity({ roomId, botId, handle }).turn
    if (sessionId === undefined) return { status: 'starting', rows: [] }
    if (owner?.roomId !== roomId || owner?.botId !== botId) throw missing('Group member session not found')
    const address = { kind: 'session', sessionId }
    await rt.loadSecrets()
    const deadline = AbortSignal.timeout(10_000)
    const readSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
    const read = params => controller().events({ address, maxMessages: 30, ...params }, readSignal)
      .catch(error => {
        const code = windowError(error).code
        if (code === 'bot/not-found') throw missing('The group activity is no longer available')
        throw Object.assign(new Error('Could not read group activity'), { code })
      })
    const page = await read({})
    if (room.sessions?.[botId] !== sessionId || !room.members.includes(botId)) throw missing('Group member session not found')
    const records = (page.records ?? []).map(record => record.event).filter(Boolean)
    const live = rt.live.get(sessionId)
    const lastStart = records.findLast(event => event.type === 'turn/start')
    const turn = clickedActivityTurn({ pinnedTurn, since, switching, live, records, sessionId })
    if (!Number.isSafeInteger(turn)) return { status: 'starting', rows: [] }
    let older = page
    for (let i = 0; i < 2 && older.hasMore && !records.some(event => event.type === 'turn/start' && event.data?.turn === turn); i += 1) {
      const beforeSeq = records[0]?.seq
      if (!Number.isSafeInteger(beforeSeq)) break
      older = await read({ beforeSeq })
      const earlier = (older.records ?? []).map(record => record.event).filter(event => event?.seq < beforeSeq)
      if (!earlier.length) break
      records.unshift(...earlier)
    }
    if (room.sessions?.[botId] !== sessionId || !room.members.includes(botId)) throw missing('Group member session not found')
    const redact = value => rt.redactGroupVault(sessionId, value)
    const relevant = records.filter(event => event.data?.turn === turn)
    const backgroundRunning = backgroundOnTurn(sessionId, turn)
    if (relevant.length === 0 && live?.turn !== turn && !backgroundRunning && pinnedTurn === undefined) {
      throw missing('Group work details are no longer available')
    }
    const trace = activityTrace(relevant.map(event => projectEvent(address, event)), turn, redact)
    const { trigger, goal, workStatus } = rt.groupActivityContext?.(room, sessionId, turn) ?? {}
    const current = (live?.turn ?? rt.latestTurnOf?.(sessionId) ?? lastStart?.data?.turn) === turn
    const approvalIds = rt.live.get(sessionId)?.turn === turn ? rt.groupTurnApprovalIds?.(sessionId, turn) ?? [] : []
    const backgroundStoppedAt = rt.stoppedRoomBackgroundAt?.(sessionId, turn)
    const status = approvalIds.length > 0 ? 'approval'
      : workStatus === 'paused' || workStatus === 'needs_verification' ? 'blocked'
        : current && (rt.state.questions[sessionId] || rt.state.views[sessionId]) ? 'input'
          : live?.turn === turn || backgroundRunning ? 'running'
            : backgroundStoppedAt !== undefined ? 'stopped'
              : workStatus === 'waiting' ? 'waiting'
                : trace.reason === 'completed' ? 'done' : trace.reason === 'aborted' ? 'stopped'
                  : trace.reason || workStatus === 'failed' ? 'failed' : 'ended'
    handle ??= randomUUID()
    activityHandles.delete(handle)
    activityHandles.set(handle, { roomId, botId, sessionId, turn })
    if (activityHandles.size > ACTIVITY_HANDLES) dropIdleActivityHandles(handle)
    if (activityHandles.size > ACTIVITY_HANDLES) activityHandles.delete(activityHandles.keys().next().value)
    return {
      ...trace, status, handle, approvalIds, canStop: rt.canStopRoomActivity?.(sessionId, turn) === true,
      finishedAt: backgroundRunning ? undefined
        : backgroundStoppedAt === undefined ? trace.finishedAt : Math.max(backgroundStoppedAt, trace.finishedAt ?? 0),
      startedAt: trace.startedAt ?? (live?.turn === turn ? live.since : undefined),
      trigger: preview(trigger), goal: preview(redact(goal)),
      truncated: trace.truncated || relevant.length === 0 || (trace.startedAt === undefined && older.hasMore === true),
    }
  }

  rt.sessionEndpoint = async (name, body, signal) => {
    if (name === 'group-activity-stop' || name === 'group-activity-answer') {
      await rt.load()
      const selection = requireLiveActivity(body)
      if (name === 'group-activity-stop') return rt.stopRoomActivity(selection, () => requireLiveActivity(body))
      if (!rt.groupTurnApprovalIds(selection.sessionId, selection.turn).includes(body.id)) throw stale('This group approval is no longer open')
      if (body.choice !== 'allow' && body.choice !== 'reject') throw invalid('Choose allow or reject')
      await rt.answerApproval(body.id, body.choice)
      return true
    }
    if (name !== 'page') throw missing(`Unknown endpoint session-${name}`)
    if (body.groupActivity !== undefined) return groupActivity(body.groupActivity ?? {}, signal)
    await rt.load()
    const request = {
      address: addressOf(body),
      ...(whole(body.beforeSeq, 'beforeSeq') === undefined ? {} : { beforeSeq: whole(body.beforeSeq, 'beforeSeq') }),
      ...(whole(body.throughSeq, 'throughSeq', -1) === undefined ? {} : { throughSeq: whole(body.throughSeq, 'throughSeq', -1) }),
      ...(whole(body.maxMessages, 'maxMessages', 1) === undefined ? {} : { maxMessages: whole(body.maxMessages, 'maxMessages', 1) }),
    }
    requireGenericRead(request.address)
    if (groupAddress(request.address)) await rt.loadSecrets()
    // `events` is DSH's name for the page read (`page` stays for its own web client).
    const page = await controller().events(request, signal ?? AbortSignal.timeout(30_000)).catch(async (error) => {
      if (rt.isCorruptSessionError?.(error)) {
        await rt.noteCorruptSession?.(targetSession(request.address), error).catch(() => {})
      }
      throw windowError(error)
    })
    rt.clearCorruptSession?.(targetSession(request.address))
    return withMentionRecords(request.address, page)
  }

  ctx.effect(() => ctx.connection.fetch.register({
    path: SESSION_ROUTE,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const disposedResponse = () => Response.json(
        { ok: false, error: { code: 'bot/unavailable', message: 'Host is stopping', details: {} } },
        { status: 503 },
      )
      if (disposed) return disposedResponse()
      const query = new URL(request.url).searchParams
      const stats = query.get('stats') === '1'
      let follow
      try {
        await rt.load()
        if (disposed) return disposedResponse()
        const max = whole(query.get('max'), 'max', 1)
        const after = whole(query.get('after'), 'after', 0)
        const address = addressOf({ sessionId: query.get('id'), parent: query.get('parent'), mode: query.get('mode') })
        requireGenericRead(address)
        if (groupAddress(address)) {
          await rt.loadSecrets()
          if (disposed) return disposedResponse()
        }
        follow = {
          request: { address, assistantStream: true, ...(max === undefined ? {} : { maxMessages: max }) },
          after,
        }
      } catch (error) {
        return Response.json({ ok: false, error: { code: error.code ?? 'bot/invalid', message: error.message, details: {} } }, { status: error.code === 'bot/refused' ? 403 : 400 })
      }
      if (stats) {
        const { address } = follow.request
        await rt.refresh()
        if (disposed) return disposedResponse()
        try {
          requireClassicSession(rt, address.kind === 'session' ? address.sessionId : address.childSessionId)
          if (address.kind !== 'session') throw Object.assign(new Error('Classic stats require a top-level Session address'), { code: 'bot/refused' })
        } catch (error) {
          return Response.json({ ok: false, error: { code: error.code, message: error.message, details: {} } }, { status: 403 })
        }
      }
      if (disposed) return disposedResponse()
      const stop = new AbortController()
      const ended = () => stop.abort()
      request.signal.addEventListener('abort', ended, { once: true })
      if (request.signal.aborted) ended()
      let keepalive
      const demandWaiters = new Set()
      const notifyDemand = () => {
        for (const resolve of demandWaiters) resolve()
        demandWaiters.clear()
      }
      stop.signal.addEventListener('abort', notifyDemand, { once: true })
      const body = new ReadableStream({
        start(stream) {
          const write = (event, data, { live = false, whenEmpty = false } = {}) => {
            const size = stream.desiredSize ?? 0
            // Catch-up is finite and paced by `pull`; live output is not, so only live
            // frames trip the runaway-queue guard.
            if (live && size < -MAX_QUEUED) {
              stop.abort()
              return false
            }
            if (whenEmpty && size <= 0) return false
            try {
              stream.enqueue(encoder.encode(data === undefined ? event : `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
              return true
            } catch {
              stop.abort()
              return false
            }
          }
          const waitForDemand = async () => {
            while (!stop.signal.aborted && (stream.desiredSize ?? 0) <= 0) {
              await new Promise(resolve => demandWaiters.add(resolve))
            }
          }
          const pump = async () => {
            if (disposed || stop.signal.aborted) {
              ended()
              request.signal.removeEventListener('abort', ended)
              try { stream.close() } catch { /* the window left */ }
              return
            }
            keepalive = setInterval(() => write(': keepalive\n\n', undefined, { whenEmpty: true }), KEEPALIVE_MS)
            keepalive.unref?.()
            open.add(ended)
            let live = false
            let statsFollow
            const projectText = streamVaultText(() => rt.groupVaultMask(ownerSession(follow.request.address)))
            try {
              if (stats) statsFollow = followClassicStats(rt, follow.request.address.sessionId, write)
              for await (const frame of resumedFollow(follow.request, follow.after, stop.signal)) {
                if (stop.signal.aborted) break
                if (!live) await waitForDemand()
                const { address } = follow.request
                const value = frame?.type === 'snapshot' ? withMentionRecords(address, frame, projectText)
                  : frame?.type === 'event' ? { ...frame, event: projectEvent(address, frame.event, { live }) } : projectStream(address, frame, projectText)
                if (stop.signal.aborted || !write('frame', value, { live })) break
                if (frame?.type === 'snapshot') {
                  rt.clearCorruptSession?.(targetSession(address))
                  statsFollow?.baseline(frame)
                  live = true
                }
              }
              if (!stop.signal.aborted) write('end', {})
            } catch (error) {
              if (!stop.signal.aborted) {
                if (rt.isCorruptSessionError?.(error)) {
                  await rt.noteCorruptSession?.(targetSession(follow.request.address), error).catch(() => {})
                }
                const mapped = windowError(error)
                const code = errorCode(mapped)
                if (code === 'bot/internal') rt.noteFailure?.({ source: 'api', text: `session follow: ${mapped.message}`, code: error?.code ?? error?.name, stack: error?.stack })
                write('error', { code, message: mapped.message })
              }
            } finally {
              statsFollow?.close()
              clearInterval(keepalive)
              open.delete(ended)
              request.signal.removeEventListener('abort', ended)
              try { stream.close() } catch { /* the window left */ }
            }
          }
          void pump()
        },
        pull() { notifyDemand() },
        cancel() { stop.abort() },
      })
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' } })
    },
  }), 'ds-bot: session follow route')

  ctx.effect(() => () => {
    disposed = true
    for (const end of open) end()
  }, 'ds-bot: session follows')
}
