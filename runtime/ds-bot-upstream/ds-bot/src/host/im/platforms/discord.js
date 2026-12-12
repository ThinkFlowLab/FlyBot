// Discord: the Gateway over a WebSocket and the REST API for sends. DMs have no
// guild_id; a group message counts as a mention when the bot user is in
// `mentions`. Buttons are components; interactions come back as
// INTERACTION_CREATE and are answered with a deferred update (type 6).
// Wire details ported from dsh-im (MIT, see NOTICE).
import { chunkMarkdown } from '../format.js'
import { discardBody, fetchTimeoutOf, FILE_LIMIT, IMAGE_LIMIT, mediaSignal, readCappedBytes } from './media.js'
import { retryDelay } from './retry.js'
import { boundPeerClose, CLOSE_GRACE_MS, closeOrTerminate, socketClass, terminateSocket } from './socket.js'

const API = 'https://discord.com/api/v10'
const GATEWAY = 'wss://gateway.discord.gg/?v=10&encoding=json'
// guilds | guild messages | direct messages | message content
const INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15)
const TEXT_LIMIT = 2000
const CHANNEL_TITLES_MAX = 500
const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014])
// Close codes the gateway answers a dead session with: not authenticated (4003),
// invalid seq (4007) and session timed out (4009) are reconnectable, but the
// session they came for can never be resumed — the next connection has to
// identify fresh, so the session id, the resume address and the sequence all go.
const NON_RESUMABLE_CLOSE_CODES = new Set([4003, 4007, 4009])
// How long a fresh socket gets to deliver the gateway `hello` (op 10). Without
// this deadline a server that accepts the upgrade but never speaks held the
// connection in connecting forever: no close event, no heartbeat, no reconnect.
const SOCKET_TIMEOUT = 30_000

const apiBase = env => String(env.config?.api ?? API).replace(/\/+$/, '')
const wsBase = env => String(env.config?.gateway ?? GATEWAY)

// A retry hint is only a hint when it is a finite number of seconds: a malformed
// body value (`"abc"` numberified to NaN) or one counted in milliseconds by
// accident would otherwise make `retryAfter` NaN, and `Math.min(NaN, cap)` in the
// send queue turned the wait into NaN — the retry timer fired never, or at once.
const secondsOf = (value) => {
  if (typeof value === 'boolean' || value === null || value === undefined) return undefined
  if (typeof value === 'string' && value.trim() === '') return undefined
  const seconds = Number(value)
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined
}

// The Retry-After header is numeric seconds or an HTTP-date; the date form is a
// delta from now, matching what the body carries. Anything unreadable is no hint.
const retryAfterHeader = (headers) => {
  const raw = headers?.get?.('retry-after')?.trim()
  if (!raw) return undefined
  const seconds = secondsOf(raw)
  if (seconds !== undefined) return seconds
  const at = Date.parse(raw)
  if (Number.isNaN(at)) return undefined
  const delta = (at - Date.now()) / 1000
  return Number.isFinite(delta) && delta >= 0 ? delta : undefined
}

const errorOf = (body, status, headers) => {
  const error = new Error(String(body?.message ?? `Discord answered ${status}`))
  error.status = status
  // Discord's retry_after is in seconds and may be fractional. The body wins over
  // the header; a body that carries no usable number falls back to the header, and
  // neither means no hint at all — never a NaN dressed up as one.
  const hint = secondsOf(body?.retry_after ?? body?.errors?.retry_after) ?? retryAfterHeader(headers)
  if (hint !== undefined) error.retryAfter = hint
  error.permanent = status >= 400 && status < 500 && status !== 429
  return error
}

export default {
  id: 'discord',

  async check(fields, env) {
    const me = await request(env, fields, '/users/@me')
    if (me?.id === undefined || me.bot !== true) throw new Error('This token does not belong to a Discord bot')
    return { account: { id: String(me.id), name: me.username ? `@${me.username}` : String(me.id) } }
  },

  connect(fields, env, handlers) {
    const token = String(fields.token ?? '').trim()
    let stopped = false
    const stopping = new AbortController()
    let socket
    let heartbeatTimer
    let helloTimer
    let heartbeatAcked = true
    let sequence
    let sessionId
    let resumeUrl
    let generation = 0
    let reconnectTimer
    let reconnectAttempt = 0
    const self = { id: undefined, name: '' }
    // MESSAGE_CREATE carries a `channel_id`, not a channel object, so a guild
    // message has no name in the payload. Read it once per channel through REST
    // and keep it for the life of the connection. The cache holds the pending
    // read too, so two messages of the same channel arriving back to back share
    // one lookup; a read that yields no name is forgotten so the next message
    // tries again.
    const channelTitles = new Map()
    const channelTitle = async (id) => {
      if (!id) return ''
      const known = channelTitles.get(id)
      if (known) {
        channelTitles.delete(id)
        channelTitles.set(id, known)
        return known
      }
      const pending = rest(`/channels/${id}`, { method: 'GET', background: true }).then((channel) => {
        const name = typeof channel?.name === 'string' ? channel.name : ''
        if (!name && channelTitles.get(id) === pending) channelTitles.delete(id)
        return name
      }, () => {
        if (channelTitles.get(id) === pending) channelTitles.delete(id)
        return ''
      })
      channelTitles.set(id, pending)
      if (channelTitles.size > CHANNEL_TITLES_MAX) {
        channelTitles.delete(channelTitles.keys().next().value)
      }
      return pending
    }

    // Every REST call is bounded: a server that accepts the connection and never
    // answers held a send (or the whole startup) open forever. Connection-scoped
    // background reads (`/gateway/bot`, channel lookups, the interaction callback,
    // typing) also answer to stop(), so they die with the connection instead of
    // outliving it. A body read that aborts or times out is rethrown as itself —
    // swallowing it into `{}` misread a truncated answer as a successful empty one.
    const restTimeoutMs = fetchTimeoutOf(env, 30_000)
    const restSignal = (background) => {
      const timeout = AbortSignal.timeout(restTimeoutMs)
      return background === true ? AbortSignal.any([stopping.signal, timeout]) : timeout
    }
    const rest = async (path, options = {}) => {
      const response = await env.fetch(`${apiBase(env)}${path}`, {
        method: options.method ?? 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bot ${token}` },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: restSignal(options.background),
      })
      const body = await response.json().catch((error) => {
        if (response.ok && (error?.name === 'AbortError' || error?.name === 'TimeoutError')) throw error
        return {}
      })
      if (!response.ok) throw errorOf(body, response.status, response.headers)
      return body
    }

    // A delivery that never got its answer may have landed anyway: retrying it
    // would post twice, so the timeout is unknown rather than a plain failure.
    const unknownTimeout = (error) => {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        return Object.assign(new Error('Discord did not answer in time'), { unknown: true, cause: error })
      }
      return error
    }

    // Inbound events are handled one at a time in socket order. A guild message
    // awaits its channel's name and attachments their downloads, and without the
    // queue a plain DM that arrived after them reached the core first, scrambling
    // the order Discord delivered. A failed event must not stall the ones behind
    // it, so the chain continues past rejections; each event logs its own.
    let inbound = Promise.resolve()
    const enqueueInbound = (work) => {
      const run = inbound.then(work)
      inbound = run.catch(() => {})
      return run
    }

    // The close of a detached socket whose reconnect is still unclassified: the
    // only close event allowed to decide what happens next. `ws` emits 'close'
    // with the peer's real close code even when terminate() has to destroy the
    // transport first, so the fatal/non-fatal verdict belongs in the close
    // handler alone — a reconnect that started before the verdict was exactly
    // the race that let a fresh socket identify next to an in-flight fatal
    // close and then lose its generation to that close's teardown.
    let pendingDrop
    // What each socket dialed and whether the gateway ever confirmed it. The
    // reconnect policy is decided per socket: a close event can arrive for a
    // detached socket generations after the attempt it belongs to, and only this
    // record keeps its verdict scoped to the attempt that earned it.
    // `resuming` is whether the socket dialed the resume address, `dialedUrl`
    // the exact URL it was built with, `sessionAtDial` the session id the
    // attempt belonged to, and `established` turns true only when the gateway
    // answers this very socket with READY or RESUMED.
    const socketAttempts = new WeakMap()
    // A socket that dialed the resume address and died before the gateway ever
    // confirmed it proves one thing only: this resume address is not working.
    // A shard migration or an expired resume_gateway_url accepts no connection
    // at all — the upgrade is refused, the TCP dial fails or the peer goes
    // silent — and every one of those deaths is asynchronous, so the constructor
    // never sees it. Without the forgetting the reconnect loop dials the dead
    // address forever and never falls back to the main gateway. Only the exact
    // URL this socket dialed is forgotten: a READY that landed in the meantime
    // replaced it with a fresh one no dead socket's verdict may touch. The
    // session itself — id and sequence — survives: a resume over the main
    // gateway is still valid and costs nothing.
    const forgetDeadResume = (target) => {
      const attempt = socketAttempts.get(target)
      if (attempt?.resuming !== true || attempt.established === true) return
      if (resumeUrl === attempt.dialedUrl) resumeUrl = undefined
    }
    const classifyDrop = (target) => {
      if (pendingDrop?.target !== target) return
      const { gen, attempt } = pendingDrop
      pendingDrop = undefined
      if (stopped) return
      forgetDeadResume(target)
      clearTimeout(reconnectTimer)
      reconnectTimer = setTimeout(() => { if (!stopped && generation === gen) void open(sessionId !== undefined) }, retryDelay(attempt))
      reconnectTimer.unref?.()
    }
    // A fatal close on a detached socket is as final as one on the live socket:
    // the generation is invalidated and any connection already open — one can
    // only exist when the classification fallback fired because no close event
    // ever arrived — is torn down with it, so the process never holds a socket
    // that identifies into a refusal the gateway already delivered.
    const fatalClose = (event) => {
      pendingDrop = undefined
      generation += 1
      clearTimeout(heartbeatTimer)
      clearTimeout(helloTimer)
      helloTimer = undefined
      clearTimeout(reconnectTimer)
      sessionId = undefined
      resumeUrl = undefined
      sequence = undefined
      const previous = socket
      socket = undefined
      closeOrTerminate(previous, 1000, 'fatal close')
      handlers.onStatus({ state: 'error', error: `Discord closed the gateway (${event?.code}${event?.reason ? `: ${event.reason}` : ''})` })
    }
    const dropSocket = (gen, target, reason) => {
      if (stopped || generation !== gen || socket !== target) return
      // Detach and advance the generation, but do not reconnect yet: the close
      // code is not known. closeOrTerminate forces the verdict — terminate()
      // inside the grace window emits 'close' with the peer's real code even
      // when the peer blackholes the TCP teardown — and the detached close
      // handler then classifies: fatal stops the connection for good, anything
      // else reconnects. On a socket that can terminate(), 'close' is
      // guaranteed: terminate() destroys the transport itself, so the event
      // fires no matter what the peer does, and no independent reconnect timer
      // may run — one would only race ahead of the classification whenever the
      // event loop stalls past it, dialing a second socket next to an
      // unclassified fatal close. The fallback is kept only for a socket whose
      // close event is not guaranteed at all (a test fake or a non-ws
      // implementation without terminate()).
      const nextGen = ++generation
      const attempt = reconnectAttempt++
      clearTimeout(heartbeatTimer)
      clearTimeout(helloTimer)
      helloTimer = undefined
      clearTimeout(reconnectTimer)
      socket = undefined
      pendingDrop = { target, gen: nextGen, attempt }
      // A socket that is already closing carries its verdict in the close frame
      // it has, so there is nothing to wait for: terminate() at once and the
      // real code is still delivered. A socket that is still open may have a
      // fatal close frame in flight — the peer can answer our own close with
      // one — so it gets the polite close first and the bounded grace window
      // to deliver whatever is already on the wire.
      if (target.readyState === 1) closeOrTerminate(target, 4000, reason)
      else terminateSocket(target, 4000, reason)
      handlers.onStatus({ state: 'connecting' })
      if (typeof target.terminate !== 'function') {
        reconnectTimer = setTimeout(() => {
          if (!stopped && generation === nextGen) {
            // The close event that would classify this drop is not guaranteed
            // on a socket without terminate() — the fallback is what reclaims
            // it, so the fallback has to carry the verdict the close never
            // delivered: an unestablished resume attempt forgets its dead
            // address here instead of being dialed again.
            forgetDeadResume(target)
            void open(sessionId !== undefined)
          }
        }, CLOSE_GRACE_MS + retryDelay(attempt))
        reconnectTimer.unref?.()
      }
    }
    const send = (gen, target, packet) => {
      if (stopped || generation !== gen || socket !== target) return false
      // A write into a socket that is no longer open goes nowhere — ws throws
      // or silently discards it — and the socket's close verdict is already
      // fixed, so it is dropped on the spot instead of holding a zombie in
      // `ready` until the close handshake gives up on its own.
      if (target?.readyState !== 1) {
        dropSocket(gen, target, 'Socket closing')
        return false
      }
      // A write can throw on a half-dead transport. Letting it escape beat()
      // crashed the process as an uncaught exception inside a timer, so drop the
      // socket and move to the next generation instead.
      try {
        target.send(JSON.stringify(packet))
        return true
      } catch {
        dropSocket(gen, target, 'Send failed')
        return false
      }
    }
    const heartbeat = (gen, target) => send(gen, target, { op: 1, d: sequence ?? null })
    const scheduleHeartbeat = (interval, gen, next) => {
      clearTimeout(heartbeatTimer)
      heartbeatAcked = true
      const beat = () => {
        // A timer armed by a replaced or stopped connection must not touch the
        // new generation's socket: it read the shared `socket` and closed the
        // live one for a heartbeat the dead one missed.
        if (stopped || generation !== gen || socket !== next) return
        // A socket that is no longer open is dropped at once rather than given
        // a grace window: terminate() preserves the close code the peer already
        // sent, so the grace bought nothing but dead time in `ready`.
        if (next.readyState !== 1) {
          dropSocket(gen, next, 'Socket closing')
          return
        }
        if (!heartbeatAcked) {
          dropSocket(gen, next, 'Heartbeat lost')
          return
        }
        heartbeatAcked = false
        if (!heartbeat(gen, next) || stopped || generation !== gen || socket !== next) return
        heartbeatTimer = setTimeout(beat, interval)
        heartbeatTimer.unref?.()
      }
      heartbeatTimer = setTimeout(beat, interval * Math.random())
      heartbeatTimer.unref?.()
    }

    const onMessageEvent = async (data) => {
      if (data.author?.bot === true) return
      const direct = data.guild_id === undefined
      const mentioned = direct ? false : (data.mentions ?? []).some(user => String(user.id) === self.id)
      const chat = {
        key: String(data.channel_id),
        kind: direct ? 'direct' : 'group',
        // A group is named after its channel, a DM after the person. The
        // message payload has no channel object, so the name is looked up by
        // `channel_id`; a DM has no channel name to look up.
        title: direct
          ? String(data.author?.username ?? '')
          : String(data.channel?.name ?? '') || await channelTitle(String(data.channel_id ?? '')),
      }
      const images = []
      const files = []
      for (const item of data.attachments ?? []) {
        if (stopped) return
        try {
          const mediaType = String(item.content_type ?? '')
          const asImage = mediaType.startsWith('image/')
          const limit = asImage ? IMAGE_LIMIT : FILE_LIMIT
          const response = await env.fetch(item.url, { signal: mediaSignal(stopping.signal) })
          if (!response.ok) {
            await discardBody(response)
            continue
          }
          const got = await readCappedBytes(response, limit)
          if (got.overLimit || got.bytes === undefined || got.bytes.length === 0) continue
          if (asImage) images.push({ mediaType, data: got.bytes.toString('base64') })
          else files.push({ name: String(item.filename ?? 'file'), data: got.bytes })
        } catch { /* an attachment that cannot be fetched just does not arrive */ }
      }
      if (stopped) return
      const text = String(data.content ?? '')
      await handlers.onMessage({
        chat,
        sender: { id: String(data.author?.id ?? ''), name: String(data.author?.username ?? '') },
        // The mention strip keys off the bot's id, not its name: an empty username
        // is no reason to leave `<@id>` litter in the text.
        text: mentioned && self.id ? text.replaceAll(`<@${self.id}>`, '').replaceAll(`<@!${self.id}>`, '').trim() : text,
        images, files, mentioned, messageId: String(data.id ?? ''),
      })
    }

    const onInteraction = async (data) => {
      // Type 3 is a component press. Discord answers it within three seconds, so
      // the deferred-update ACK is fired where the packet arrives, ahead of the
      // inbound queue; only the action itself waits its turn there.
      if (data.type !== 3) return
      const key = String(data.channel_id ?? data.channel?.id ?? '')
      const group = data.guild_id !== undefined
      const title = group
        ? String(data.channel?.name ?? '') || await channelTitle(key)
        : ''
      if (stopped) return
      const from = data.user ?? data.member?.user ?? {}
      const chat = { key, kind: group ? 'group' : 'direct', title }
      await handlers.onAction({
        chat,
        sender: { id: String(from.id ?? ''), name: String(from.username ?? '') },
        data: String(data.data?.custom_id ?? ''),
        messageId: String(data.message?.id ?? ''),
      })
    }

    // Discord hands resume_gateway_url bare (no query string), so the version and
    // encoding parameters the first connection carries have to be put back on it;
    // a value that does not even parse is forgotten rather than dialed forever.
    const gatewaySocket = (base) => {
      try {
        const url = new URL(base)
        url.searchParams.set('v', '10')
        url.searchParams.set('encoding', 'json')
        return url.href
      } catch { return undefined }
    }

    // One reconnect wait, shared by the close handler and a socket constructor
    // that throws. The generation check keeps a stale timer from opening a second
    // socket next to a live one.
    const scheduleReconnect = (gen) => {
      if (stopped || generation !== gen) return
      clearTimeout(reconnectTimer)
      reconnectTimer = setTimeout(() => { if (!stopped && generation === gen) void open(sessionId !== undefined) }, retryDelay(reconnectAttempt++))
      reconnectTimer.unref?.()
    }

    let gatewayUrl
    // A fresh socket gets a bounded window to deliver the gateway hello: a peer
    // that accepts the upgrade (or stalls inside it) and never speaks otherwise
    // strands the connection in connecting forever — no close event fires and
    // no heartbeat has been scheduled yet. Past the deadline the socket is
    // dropped like any dead one, which reclaims its transport and retries.
    const socketTimeoutMs = Number(env.config?.socketTimeoutMs) > 0 ? Number(env.config.socketTimeoutMs) : SOCKET_TIMEOUT
    const helloTimedOut = (gen, target) => dropSocket(gen, target, 'Hello timed out')
    const open = async (resume) => {
      if (stopped) return
      const gen = ++generation
      clearTimeout(heartbeatTimer)
      clearTimeout(helloTimer)
      helloTimer = undefined
      clearTimeout(reconnectTimer)
      // A replacement socket does not inherit the previous generation's
      // unclassified close: any close that still arrives for it belongs to a
      // dead generation, except for a fatal code, which is always honored.
      pendingDrop = undefined
      const previous = socket
      socket = undefined
      closeOrTerminate(previous, 1000, 'replaced')
      const resuming = resume === true && resumeUrl !== undefined
      const url = resuming ? resumeUrl : gatewayUrl
      let next
      try {
        // `ws` loads lazily, so the constructor is asynchronous in shape even
        // though it stays synchronous for a test's own class; the same
        // generation guard as every other await in this loop applies.
        const Socket = await socketClass(env)
        if (stopped || generation !== gen) return
        next = new Socket(url)
        socket = next
        socketAttempts.set(next, { resuming, dialedUrl: url, sessionAtDial: sessionId, established: false })
        // A peer-initiated close frame (fatal or not) must not wait out ws's
        // own 30-second close timer when the FIN never follows: the real
        // Discord heartbeat interval is ~41s, so even the first watchdog beat
        // lands after that timer. The hook bounds the peer's close handshake
        // to the terminate grace instead.
        boundPeerClose(next)
      } catch (error) {
        // A constructor that throws used to end the connection for good: no
        // socket, no close event, no timer. It is the same kind of transient
        // failure as a refused handshake, so it waits and tries again — after
        // forgetting a resume address that cannot even be dialed, or the same
        // throw would repeat on every attempt.
        if (stopped || generation !== gen) return
        if (resuming) resumeUrl = undefined
        env.log?.warn?.('ds-bot im: discord could not open a socket: %s', error?.message ?? error)
        handlers.onStatus({ state: 'connecting' })
        scheduleReconnect(gen)
        return
      }
      next.addEventListener('message', (event) => {
        if (stopped || generation !== gen || socket !== next) return
        let packet
        try { packet = JSON.parse(String(event.data)) } catch { return }
        if (Number.isSafeInteger(packet.s)) sequence = packet.s
        if (packet.op === 10) {
          clearTimeout(helloTimer)
          helloTimer = undefined
          send(gen, next, resume && sessionId
            ? { op: 6, d: { token, session_id: sessionId, seq: sequence ?? null } }
            : { op: 2, d: { token, intents: INTENTS, properties: { os: process.platform, browser: 'ds-bot', device: 'ds-bot' } } })
          if (!stopped && generation === gen && socket === next) {
            scheduleHeartbeat(Number(packet.d?.heartbeat_interval) || 40_000, gen, next)
          }
          return
        }
        if (packet.op === 11) { heartbeatAcked = true; return }
        if (packet.op === 1) { heartbeat(gen, next); return }
        if (packet.op === 7) {
          dropSocket(gen, next, 'Reconnect requested')
          return
        }
        if (packet.op === 9) {
          if (packet.d !== true) { sessionId = undefined; resumeUrl = undefined; sequence = undefined }
          dropSocket(gen, next, 'Invalid session')
          return
        }
        if (packet.op !== 0) return
        if (packet.t === 'READY') {
          reconnectAttempt = 0
          const attempt = socketAttempts.get(next)
          if (attempt !== undefined) attempt.established = true
          sessionId = packet.d?.session_id
          resumeUrl = gatewaySocket(packet.d?.resume_gateway_url)
          self.id = String(packet.d?.user?.id ?? '')
          self.name = String(packet.d?.user?.username ?? '')
          handlers.onStatus({ state: 'ready', account: { id: self.id, name: self.name ? `@${self.name}` : self.id } })
        } else if (packet.t === 'RESUMED') {
          reconnectAttempt = 0
          const attempt = socketAttempts.get(next)
          if (attempt !== undefined) attempt.established = true
          handlers.onStatus({ state: 'ready' })
        } else if (packet.t === 'MESSAGE_CREATE') {
          void enqueueInbound(() => onMessageEvent(packet.d)).catch(error => env.log?.warn?.('ds-bot im: discord message failed: %s', error?.message ?? error))
        } else if (packet.t === 'INTERACTION_CREATE') {
          // The three-second ACK cannot wait behind a slow message's downloads,
          // so it goes out where the packet arrives; only the action itself is
          // serialized with the rest of inbound.
          if (packet.d?.type === 3 && packet.d.id !== undefined && packet.d.token !== undefined) {
            void rest(`/interactions/${packet.d.id}/${packet.d.token}/callback`, { body: { type: 6 }, background: true }).catch(() => {})
          }
          void enqueueInbound(() => onInteraction(packet.d)).catch(error => env.log?.warn?.('ds-bot im: discord action failed: %s', error?.message ?? error))
        }
      })
      next.addEventListener('close', (event) => {
        // A fatal close code means the token itself is refused, so it is honored
        // even when it arrives on a socket the watchdog already detached: the
        // teardown kills whatever the classification fallback may have opened
        // in the meantime, and nothing reconnects past it.
        if (socket !== next) {
          if (stopped) return
          if (FATAL_CLOSE_CODES.has(event?.code)) {
            fatalClose(event)
            return
          }
          if (NON_RESUMABLE_CLOSE_CODES.has(event?.code)) {
            if (pendingDrop?.target === next) {
              // The close whose verdict the reconnect is waiting for: no
              // replacement exists yet, so the session state it invalidates
              // can only be the one the next open() would try to resume.
              sessionId = undefined
              resumeUrl = undefined
              sequence = undefined
            } else {
              // A late close from a long-dead socket, arriving after the
              // reconnect already moved on. Its verdict is honored only while
              // it still concerns the current session — the id the dead
              // socket's own attempt belonged to — and only while no live
              // socket has already proven that session alive by reaching
              // READY or RESUMED. Otherwise the zombie would wipe a brand-new
              // session that established itself generations later.
              const attempt = socketAttempts.get(next)
              const proven = socket !== undefined && socketAttempts.get(socket)?.established === true
              if (attempt?.sessionAtDial === sessionId && proven !== true) {
                sessionId = undefined
                resumeUrl = undefined
                sequence = undefined
              }
            }
          }
          // The only non-fatal detached close allowed to act is the one whose
          // reconnect is still unclassified; a close that arrives after the
          // fallback already opened the replacement belongs to a dead
          // generation and must not schedule a second socket next to it.
          classifyDrop(next)
          return
        }
        if (stopped || generation !== gen) return
        // The identity checks come first: a close event on a replaced socket must
        // not clear the live generation's heartbeat timer or double its reconnect.
        // Detach the socket and advance generation before branching so a fatal
        // close cannot be resurrected by a late message on the closed socket.
        const nextGen = ++generation
        clearTimeout(heartbeatTimer)
        clearTimeout(helloTimer)
        helloTimer = undefined
        clearTimeout(reconnectTimer)
        socket = undefined
        const code = event?.code
        if (FATAL_CLOSE_CODES.has(code)) {
          fatalClose(event)
          return
        }
        forgetDeadResume(next)
        if (NON_RESUMABLE_CLOSE_CODES.has(code)) {
          sessionId = undefined
          resumeUrl = undefined
          sequence = undefined
        }
        handlers.onStatus({ state: 'connecting' })
        scheduleReconnect(nextGen)
      })
      next.addEventListener('error', () => {})
      // The hello deadline is armed only after the socket exists: constructing
      // it can throw, and a socket that never opens must not double with the
      // close its refusal already produces.
      clearTimeout(helloTimer)
      helloTimer = setTimeout(() => helloTimedOut(gen, next), socketTimeoutMs)
      helloTimer.unref?.()
    }

    handlers.onStatus({ state: 'connecting' })
    void (async () => {
      try {
        const gateway = await rest('/gateway/bot', { method: 'GET', background: true })
        gatewayUrl = gatewaySocket(gateway?.url) ?? gatewaySocket(wsBase(env))
      } catch {
        gatewayUrl = gatewaySocket(wsBase(env))
      }
      if (stopped) return
      if (gatewayUrl === undefined) handlers.onStatus({ state: 'error', error: 'Discord gave no usable gateway URL' })
      else void open(false)
    })()

    return {
      send: async (chat, { text, buttons }) => {
        const chunks = chunkMarkdown(String(text ?? ''), TEXT_LIMIT, { unit: 'utf16' })
        let messageId
        for (const [index, chunk] of chunks.entries()) {
          const components = index === chunks.length - 1 && buttons?.length > 0
            ? [{ type: 1, components: buttons.slice(0, 5).map(button => ({ type: 2, style: 1, label: button.label.slice(0, 80), custom_id: button.data })) }]
            : []
          let sent
          try {
            sent = await rest(`/channels/${chat.key}/messages`, { body: { content: chunk, components } })
          } catch (error) {
            throw unknownTimeout(error)
          }
          messageId = String(sent?.id ?? messageId ?? '')
        }
        return { messageId }
      },
      sendImage: async (chat, image) => {
        const bytes = Buffer.isBuffer(image?.data) ? image.data : Buffer.from(image?.data ?? [])
        if (bytes.byteLength === 0) throw Object.assign(new Error('Empty image'), { permanent: true })
        const form = new FormData()
        form.append('payload_json', JSON.stringify({ content: '' }))
        form.append('files[0]', new Blob([bytes], { type: image.mediaType || 'image/png' }), image.name || 'image.png')
        let response
        try {
          response = await env.fetch(`${apiBase(env)}/channels/${chat.key}/messages`, {
            method: 'POST',
            headers: { authorization: `Bot ${token}` },
            body: form,
            signal: AbortSignal.timeout(restTimeoutMs),
          })
        } catch (error) {
          if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
            throw Object.assign(new Error('Discord did not answer the image send in time'), { unknown: true })
          }
          throw error
        }
        const body = await response.json().catch(() => ({}))
        if (!response.ok) throw errorOf(body, response.status, response.headers)
        return { messageId: String(body?.id ?? '') }
      },
      edit: async (chat, messageId, { text, buttons, sentLength }) => {
        const components = buttons?.length > 0
          ? [{ type: 1, components: buttons.slice(0, 5).map(button => ({ type: 2, style: 1, label: button.label.slice(0, 80), custom_id: button.data })) }]
          : []
        // Discord renders Markdown in `content`, so an edit that goes through `toPlain`
        // silently drops every emphasis, code fence and link the message had: a streamed
        // reply looked formatted while it was being sent and plain once it was edited.
        // `send` spreads a long reply over several messages and returns the last one, so
        // the edit has to write that last chunk: the head of the reply belongs to the
        // first message and put it back in the last one, over that message's own tail.
        const body = editedBody(text, sentLength)
        try {
          await rest(`/channels/${chat.key}/messages/${messageId}`, { method: 'PATCH', body: { content: body, components } })
        } catch (error) {
          throw unknownTimeout(error)
        }
      },
      typing: async (chat) => rest(`/channels/${chat.key}/typing`, { background: true }).then(() => {}, () => {}),
      stop: () => {
        stopped = true
        stopping.abort()
        generation += 1
        clearTimeout(heartbeatTimer)
        clearTimeout(helloTimer)
        helloTimer = undefined
        clearTimeout(reconnectTimer)
        pendingDrop = undefined
        channelTitles.clear()
        const previous = socket
        socket = undefined
        closeOrTerminate(previous, 1000, 'stop')
      },
    }
  },
}

async function request(env, fields, path) {
  const response = await env.fetch(`${apiBase(env)}${path}`, {
    headers: { authorization: `Bot ${String(fields.token ?? '').trim()}` },
    signal: AbortSignal.timeout(fetchTimeoutOf(env, 30_000)),
  })
  const body = await response.json().catch((error) => {
    if (response.ok && (error?.name === 'AbortError' || error?.name === 'TimeoutError')) throw error
    return {}
  })
  if (!response.ok) throw errorOf(body, response.status, response.headers)
  return body
}

// The body an edit has to write. `send` spreads a long reply over several messages and
// answers with the last one, so the edit belongs to that message's own chunk. A settled
// card arrives as the card plus `\n— <answer>`: cutting the combined text again moves
// every boundary, and a card already near the limit comes out as the answer alone. Cut
// the part that was already sent, then append what came after it, giving up the tail of
// the card only when the answer needs the room.
function editedBody(text, sentLength) {
  const whole = String(text ?? '')
  if (sentLength === undefined || sentLength >= whole.length) return chunkMarkdown(whole, TEXT_LIMIT, { unit: 'utf16' }).at(-1) ?? ''
  const sent = whole.slice(0, Math.max(0, sentLength))
  const tail = whole.slice(Math.max(0, sentLength))
  // Discord caps a message at 2,000 UTF-16 units, so the room this answer leaves and the
  // trim of the card's last chunk are measured in units, not code points: `Array.from`
  // counted an astral character in the answer as one, which made the update two units
  // longer than the card it replaced. Discord rejects that PATCH, the old card stays on
  // screen with its buttons, and the dispatcher has already marked it edited.
  const room = TEXT_LIMIT - tail.length
  if (room <= 0) return unitsFromEnd(tail, TEXT_LIMIT)
  const head = chunkMarkdown(sent, TEXT_LIMIT, { unit: 'utf16' }).at(-1) ?? ''
  let kept = unitsFromStart(head, room)
  // Reserving room for the answer by trimming the end of an already-sent chunk can cut
  // away the closing fence of a card that ends in a code block. Only that case is
  // repaired: the block has to be closed in `head` and left open by the trim. A card
  // that was already inside a fence (one opened in an earlier chunk), and a card the
  // trim never touched, are left exactly as they were.
  const before = openFence(head)
  const after = openFence(kept)
  if (before === null && after !== null) kept = keepFence(head, after, room)
  return kept + tail
}

// The last fence still open at the end of `text`, with where its line starts, or null
// when every block is closed. A closing fence repeats the marker and carries no info
// string; a backtick fence whose info string holds a backtick (```` ```npm test``` ````)
// is an inline code span and opens nothing (CommonMark §4.5). Lines are matched without
// their CR so a card written on Windows closes where it looks closed.
function openFence(text) {
  let open = null
  let start = null
  let offset = 0
  for (const raw of text.split('\n')) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw.endsWith('\r') ? raw.slice(0, -1) : raw)
    if (fence) {
      if (!open) {
        if (fence[1][0] === '~' || !fence[2].includes('`')) {
          open = fence[1]
          start = offset
        }
      } else if (fence[1][0] === open[0] && fence[1].length >= open.length && fence[2].trim() === '') {
        open = null
        start = null
      }
    }
    offset += raw.length + 1
  }
  return start === null ? null : { start, marker: open }
}

// The trim cut into a block that was closed before it. The block is what the card asks
// about — an approval card without its command is worthless — so it is carried whole and
// the prose before it gives way. When the block alone is over budget it is closed again
// on a whole line, and only a block with no room left at all is dropped.
function keepFence(head, { start, marker }, room) {
  const block = head.slice(start)
  if (block.length <= room) {
    const prefix = unitsFromStart(head.slice(0, start), room - block.length)
    // A fence has to start its own line, so the prose stops at the last line break.
    return prefix.slice(0, prefix.lastIndexOf('\n') + 1) + block
  }
  const closing = `\n${marker}`
  // A long answer can leave less room than the closing marker itself. There is then no
  // room for the block at all: falling through to the prose trim is the only outcome
  // inside the budget, and `slice(0, -n)` must never be asked for it.
  if (room - closing.length > 0) {
    const body = unitsFromStart(block, room - closing.length)
    const cut = body.lastIndexOf('\n')
    if (cut > 0) return body.slice(0, cut) + closing
  }
  return unitsFromStart(head.slice(0, start).trimEnd(), room)
}

// The first `count` UTF-16 units of `text`, never ending on the high half of an astral
// character: a unit offset can land between the two surrogates of one character. A
// negative count is nothing left, not "everything but the last few units": keeping a
// fence closed can leave less room than the closing marker itself, and `slice(0, -n)`
// returned the block minus its tail — a PATCH far over the 2,000-unit cap.
function unitsFromStart(text, count) {
  const limit = Math.max(0, count)
  if (text.length <= limit) return text
  const at = limit > 0 && isHighSurrogate(text.charCodeAt(limit - 1)) ? limit - 1 : limit
  return text.slice(0, at)
}

// The last `count` UTF-16 units of `text`, for the same reason from the other end.
function unitsFromEnd(text, count) {
  const limit = Math.max(0, count)
  if (text.length <= limit) return text
  const from = text.length - limit
  return text.slice(isLowSurrogate(text.charCodeAt(from)) ? from + 1 : from)
}

const isHighSurrogate = code => code >= 0xd800 && code <= 0xdbff
const isLowSurrogate = code => code >= 0xdc00 && code <= 0xdfff
