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
import { errorCode } from './channel.js'
import { redactDeep, streamVaultText } from './secrets.js'
import { CLASSIC_STATS_KEYS, classicStatsValue, requireClassicSession } from './classic-session.js'
import { ROUTE, VAULT_SHELL_TOOL } from './constants.js'
import { serviceOf } from './services.js'

export const SESSION_ROUTE = `${ROUTE}/session`
const KEEPALIVE_MS = 20_000
// A window that stops reading is let go once this many frames wait for it; it opens again.
const MAX_QUEUED = 512
const SUBAGENT_MODES = new Set(['one-shot', 'continuable', 'unknown'])
const SESSION_ID = /^[\w-]{1,128}$/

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
  return error
}

export function install(rt) {
  const { ctx } = rt
  const encoder = new TextEncoder()
  const controller = () => ctx.sessionController
  /** @type {Set<() => void>} */
  const open = new Set()
  const ownerSession = address => address.kind === 'session' ? address.sessionId : address.parentSessionId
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
  const projectEvent = (address, event) => {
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
    return botMentions === undefined ? event : { ...event, botMentions }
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
    const stream = controller().follow(request, signal)
    const iterator = stream[Symbol.asyncIterator]()
    try {
      const first = await iterator.next()
      if (first.done) return
      const opening = first.value
      if (opening?.type === 'snapshot' && after !== undefined) {
        for (const frame of await gapBefore(request.address, after, opening, request.maxMessages, signal)) yield frame
      }
      yield opening
      for (;;) {
        const next = await iterator.next()
        if (next.done) return
        yield next.value
      }
    } finally {
      await iterator.return?.()
    }
  }

  rt.sessionEndpoint = async (name, body, signal) => {
    if (name !== 'page') throw missing(`Unknown endpoint session-${name}`)
    const request = {
      address: addressOf(body),
      ...(whole(body.beforeSeq, 'beforeSeq') === undefined ? {} : { beforeSeq: whole(body.beforeSeq, 'beforeSeq') }),
      ...(whole(body.throughSeq, 'throughSeq', -1) === undefined ? {} : { throughSeq: whole(body.throughSeq, 'throughSeq', -1) }),
      ...(whole(body.maxMessages, 'maxMessages', 1) === undefined ? {} : { maxMessages: whole(body.maxMessages, 'maxMessages', 1) }),
    }
    if (groupAddress(request.address)) await rt.loadSecrets()
    // `events` is DSH's name for the page read (`page` stays for its own web client).
    const page = await controller().events(request, signal ?? AbortSignal.timeout(30_000)).catch((error) => { throw windowError(error) })
    return withMentionRecords(request.address, page)
  }

  ctx.effect(() => ctx.connection.fetch.register({
    path: SESSION_ROUTE,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const query = new URL(request.url).searchParams
      const stats = query.get('stats') === '1'
      let follow
      try {
        await rt.load()
        const max = whole(query.get('max'), 'max', 1)
        const after = whole(query.get('after'), 'after', 0)
        const address = addressOf({ sessionId: query.get('id'), parent: query.get('parent'), mode: query.get('mode') })
        if (groupAddress(address)) await rt.loadSecrets()
        follow = {
          request: { address, assistantStream: true, ...(max === undefined ? {} : { maxMessages: max }) },
          after,
        }
      } catch (error) {
        return Response.json({ ok: false, error: { code: error.code ?? 'bot/invalid', message: error.message, details: {} } }, { status: 400 })
      }
      if (stats) {
        const { address } = follow.request
        await rt.refresh()
        try {
          requireClassicSession(rt, address.kind === 'session' ? address.sessionId : address.childSessionId)
          if (address.kind !== 'session') throw Object.assign(new Error('Classic stats require a top-level Session address'), { code: 'bot/refused' })
        } catch (error) {
          return Response.json({ ok: false, error: { code: error.code, message: error.message, details: {} } }, { status: 403 })
        }
      }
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
                  : frame?.type === 'event' ? { ...frame, event: projectEvent(address, frame.event) } : projectStream(address, frame, projectText)
                if (stop.signal.aborted || !write('frame', value, { live })) break
                if (frame?.type === 'snapshot') {
                  statsFollow?.baseline(frame)
                  live = true
                }
              }
              if (!stop.signal.aborted) write('end', {})
            } catch (error) {
              if (!stop.signal.aborted) {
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
    for (const end of open) end()
  }, 'ds-bot: session follows')
}
