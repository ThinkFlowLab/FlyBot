// WeCom intelligent robot: one long-lived WebSocket, a { cmd, headers: {
// req_id }, body } protocol — aibot_subscribe authenticates, ping heartbeats,
// aibot_msg_callback carries inbound messages answered through
// aibot_respond_msg with the callback's req_id, later messages use
// aibot_send_msg. Template-card buttons come back as aibot_event_callback.
// Encrypted images download with their per-link AES-256 key. Markdown.
// Wire details ported from @wecom/aibot-node-sdk (MIT, see NOTICE).
// The gateway takes a WebSocket on its root path only (/wss answers 403) and
// matches Connection / Upgrade case-sensitively, so the socket comes from `ws`:
// Node's built-in WebSocket sends those header names in lowercase.
import { createDecipheriv, randomBytes } from 'node:crypto'
import { chunkMarkdown } from '../format.js'
import { createChatQueue, discardBody, FILE_LIMIT, IMAGE_LIMIT, mediaSignal, readCappedBytes } from './media.js'
import { retryDelay } from './retry.js'
// `ws` is unconditional here even in tests: the gateway matches Connection /
// Upgrade case-sensitively and Node's built-in WebSocket lowercases them, so
// there is no injected-socket path to preserve. `ws` also carries terminate(),
// without which a blackholed gateway's close frame never finishes and every
// reconnect would leave one more TCP socket open forever.
import { loadWs, terminateSocket } from './socket.js'

const WSS = 'wss://openws.work.weixin.qq.com'
const TEXT_LIMIT = 4000
const LAST_REQ_ID_MAX = 1000
// A callback req_id dies with the socket session that issued it, and the passive
// reply window itself is short-lived. Past it, aibot_respond_msg goes nowhere —
// the chat falls back to an active aibot_send_msg instead. A send near the edge
// would still expire in transit, so the local copy ends one margin early.
const PASSIVE_REPLY_TTL_MS = 5 * 60_000
const PASSIVE_REPLY_MARGIN_MS = 30_000
const SUBSCRIBE_TIMEOUT_MS = 15_000
const SEND_TIMEOUT_MS = 15_000
// The liveness check the gateway expects, as @wecom/aibot-node-sdk runs it: once
// the subscription lands, a { cmd: 'ping' } frame every 30s, answered by a
// receipt { headers: { req_id }, errcode: 0 } that carries no cmd. A half-open
// TCP path (a NAT or proxy that dropped the flow, a sleeping laptop) raises no
// error and no close, so without the receipt check the socket stays `ready`
// while every reply times out into an unknown-delivery drop.
const HEARTBEAT_INTERVAL_MS = 30_000
const MIN_HEARTBEAT_INTERVAL_MS = 50
const MAX_TIMER_MS = 2_147_483_647
// The SDK forgives one ping without a receipt and drops the socket when a
// second one in a row also goes unanswered; the next tick after that does it
// here too. A late receipt for either ping still proves the path alive.
const HEARTBEAT_MISS_LIMIT = 2
// Known permanent WeCom credential/config errcodes (invalid secret/corpid/token/agentid/bot or disabled API).
// Transient errors (-1, 45009/45011 rate limits, session conflicts, unknown codes) retry with backoff.
const FATAL_SUBSCRIBE_ERRCODES = new Set([40001, 40013, 40014, 40056, 41002, 41004, 48002, 60111])
// Errcodes on an aibot_send_msg receipt that mean nothing about the message
// itself: the system is busy or the bot is being rate limited, so the core
// retries instead of parking the reply in failed sends.
const TRANSIENT_SEND_ERRCODES = new Set([-1, 45009, 45011])

// Retried multi-chunk sends must not repeat the chunks already out: the core
// retries the same message object, so what it already delivered is tracked here
// and the retry picks up at the first chunk that never left.
const delivered = new WeakMap()

const socketUrl = env => String(env.config?.gateway ?? env.config?.api ?? WSS).replace(/\/+$/, '')
// Keep the cause on screen: a refused handshake reports its HTTP status here.
const socketError = (error) => {
  const code = error?.code ?? error?.cause?.code
  const message = String(error?.message ?? error)
  return code !== undefined && !message.includes(code) ? `${message} (${code})` : message
}

export default {
  id: 'wecom',

  // The subscription itself is the credential check: a bad bot id or secret
  // fails the aibot_subscribe response.
  async check(fields, env) {
    const WebSocket = await loadWs()
    const botId = String(fields.botId ?? '').trim()
    const secret = String(fields.secret ?? '').trim()
    return await new Promise((resolve, reject) => {
      let socket
      let settled = false
      const finish = (error, account) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try { socket?.terminate() } catch { /* not open */ }
        if (error === undefined) resolve({ account })
        else reject(error)
      }
      const timer = setTimeout(() => finish(new Error('WeCom did not answer the subscription')), 10_000)
      timer.unref?.()
      try { socket = new WebSocket(socketUrl(env)) } catch (error) {
        finish(new Error(`WeCom could not open a socket: ${socketError(error)}`))
        return
      }
      socket.on('open', () => {
        socket.send(JSON.stringify({ cmd: 'aibot_subscribe', headers: { req_id: 'check-1' }, body: { secret, bot_id: botId } }))
      })
      socket.on('message', (data) => {
        let packet
        try { packet = JSON.parse(String(data)) } catch { return }
        if (packet.errcode === undefined) return
        if (packet.errcode === 0) finish(undefined, { id: botId, name: botId })
        else finish(new Error(String(packet.errmsg ?? `WeCom answered ${packet.errcode}`)))
      })
      socket.on('error', error => finish(new Error(`WeCom could not connect: ${socketError(error)}`)))
      socket.on('close', () => {})
    })
  },

  connect(fields, env, handlers) {
    const botId = String(fields.botId ?? '').trim()
    const secret = String(fields.secret ?? '').trim()
    let stopped = false
    const stopping = new AbortController()
    let socket
    let generation = 0
    let reconnectTimer
    let reconnectAttempt = 0
    let fatalAuth = false
    let pingTimer
    let subscribeTimer
    const subscribeTimeoutMs = Number(env.config?.subscribeTimeoutMs) > 0 ? Number(env.config.subscribeTimeoutMs) : SUBSCRIBE_TIMEOUT_MS
    const sendTimeoutMs = Number(env.config?.sendTimeoutMs) > 0 ? Number(env.config.sendTimeoutMs) : SEND_TIMEOUT_MS
    const rawHeartbeatInterval = env.config?.heartbeatIntervalMs
    const parsedHeartbeatInterval = typeof rawHeartbeatInterval === 'number' || (typeof rawHeartbeatInterval === 'string' && rawHeartbeatInterval.trim() !== '')
      ? Number(rawHeartbeatInterval)
      : NaN
    const heartbeatIntervalMs = Number.isFinite(parsedHeartbeatInterval)
      && parsedHeartbeatInterval >= MIN_HEARTBEAT_INTERVAL_MS
      && parsedHeartbeatInterval <= MAX_TIMER_MS
      ? parsedHeartbeatInterval
      : HEARTBEAT_INTERVAL_MS
    // Pings carry a per-connection random namespace (`ping-<nonce>-<n>`) so
    // their receipts never collide with outbound `r<n>` sends or server-issued
    // passive callback req_ids, and late/out-of-order ping receipts stay inside
    // heartbeat bookkeeping instead of re-emitting `ready`.
    const pingPrefix = `ping-${randomBytes(6).toString('hex')}-`
    const unansweredPings = new Set()
    let reqCounter = 0
    // True only between the current socket's aibot_subscribe receipt and its
    // replacement: the open frame alone does not mean the gateway routes sends.
    let subscribed = false
    // A refusal is kept on the status while the adapter retries.
    let lastError
    const fail = (message) => {
      lastError = message
      handlers.onStatus({ state: 'error', error: message })
    }
    // Passive replies reuse the last callback req_id per chat, while it is valid:
    // only a non-empty id, only within the passive reply window, never after a
    // timeout/ambiguous failure poisoned that req_id, and never across a socket
    // session — a reconnect clears them all.
    const lastReqId = new Map()
    const retiredReqIds = new Set()
    let passiveDisabled = false
    const serializePassive = createChatQueue()
    // Two callbacks of one chat run in arrival order: a slow encrypted download
    // on the first must not let the second overtake it into onMessage — that
    // would invert the conversation and clobber the passive reply req_id with
    // one from a message the chat has not even read yet. Unrelated chats still
    // run freely. `serializePassive` keys on req_ids instead, so they cannot share.
    const inboundOrder = createChatQueue()
    // The key every inbound branch hands to the core: the user id of a direct
    // chat, the chat id of a group, falling back to where the template card sits.
    // The socket listener reads it before queueing so only one chat serializes.
    const chatKeyOf = (body, card = {}) => String(body.chattype === 'single' ? body.from?.userid ?? '' : body.chatid ?? card.chatid ?? '')
    const retireReqId = (reqId) => {
      if (typeof reqId !== 'string' || reqId === '') return
      if (!passiveDisabled) {
        if (!retiredReqIds.has(reqId) && retiredReqIds.size >= LAST_REQ_ID_MAX) {
          // Once a single socket session accumulates LAST_REQ_ID_MAX timed-out
          // passive req_ids, disable passive reuse for the rest of this session
          // rather than evicting old entries and risking late-ack mismatches.
          passiveDisabled = true
          lastReqId.clear()
          retiredReqIds.clear()
        } else {
          retiredReqIds.add(reqId)
        }
      }
      for (const [key, held] of lastReqId.entries()) {
        if (held.reqId === reqId) lastReqId.delete(key)
      }
    }
    const clearSessionReqIds = () => {
      lastReqId.clear()
      retiredReqIds.clear()
      passiveDisabled = false
    }
    const rememberReqId = (key, reqId, receivedAt) => {
      if (passiveDisabled || typeof reqId !== 'string' || reqId.trim() === '' || retiredReqIds.has(reqId)) return
      lastReqId.delete(key)
      // The window runs from when the frame arrived, not from when the queue got
      // around to it: time spent behind a slow download eats the reply window.
      const at = receivedAt ?? Date.now()
      const expiresAt = at + PASSIVE_REPLY_TTL_MS - PASSIVE_REPLY_MARGIN_MS
      if (expiresAt <= Date.now()) return
      lastReqId.set(key, { reqId, at, expiresAt })
      while (lastReqId.size > LAST_REQ_ID_MAX) lastReqId.delete(lastReqId.keys().next().value)
    }
    const passiveReqId = (key) => {
      if (passiveDisabled) return undefined
      const held = lastReqId.get(key)
      if (held === undefined) return undefined
      if (retiredReqIds.has(held.reqId)) {
        lastReqId.delete(key)
        return undefined
      }
      // A clock that ran backwards makes the entry look fresh forever: distrust
      // it the same way as an expired one.
      const now = Date.now()
      if (now < held.at || held.expiresAt <= now) {
        lastReqId.delete(key)
        return undefined
      }
      return held.reqId
    }
    const pending = new Map() // req_id → [{resolve, reject, timer}]
    const enqueuePending = (reqId, entry) => {
      let list = pending.get(reqId)
      if (list === undefined) pending.set(reqId, list = [])
      list.push(entry)
    }
    const shiftPending = (reqId) => {
      if (reqId === undefined) return undefined
      const list = pending.get(reqId)
      if (list === undefined || list.length === 0) return undefined
      const held = list.shift()
      if (list.length === 0) pending.delete(reqId)
      return held
    }
    const removePending = (reqId, entry) => {
      const list = pending.get(reqId)
      if (list === undefined) return false
      const index = list.indexOf(entry)
      if (index === -1) return false
      list.splice(index, 1)
      if (list.length === 0) pending.delete(reqId)
      return true
    }
    const rejectPending = (error) => {
      for (const list of pending.values()) {
        for (const held of list) held.reject(error)
      }
      pending.clear()
    }
    const stoppedError = () => Object.assign(new Error('stopped'), { stopped: true })

    const nextReqId = () => `r${++reqCounter}`
    const nextPingId = () => `${pingPrefix}${++reqCounter}`
    // Fire-and-forget frames (ping, aibot_subscribe): sent only on an open socket,
    // a closed or failing one is simply skipped. Returns whether it went out.
    const sendFrame = (packet) => {
      if (socket?.readyState !== 1) return false
      try {
        socket.send(JSON.stringify(packet))
        return true
      } catch {
        return false
      }
    }
    const stopHeartbeat = () => {
      clearInterval(pingTimer)
      pingTimer = undefined
      unansweredPings.clear()
    }
    // Every tick first judges the pings already out, then sends the next one.
    // A dead path is terminated rather than closed: a close frame cannot cross
    // it, and terminate() fires 'close' without waiting on the peer, so the
    // socket's own close handler rejects the waiting sends as retryable and
    // reconnects with backoff. A send that already timed out stays an unknown
    // delivery: one slow receipt says nothing about the path, the heartbeat does.
    const startHeartbeat = (gen, target) => {
      stopHeartbeat()
      const timer = setInterval(() => {
        // A timer of a replaced or stopped socket must never judge the live one.
        if (stopped || generation !== gen || socket !== target || !subscribed) {
          clearInterval(timer)
          return
        }
        let lost
        // A socket that is no longer open (the peer's close frame came but its
        // FIN did not) is waiting out ws's own close timer: drop it now.
        if (target.readyState !== 1) lost = 'socket closing'
        else if (unansweredPings.size >= HEARTBEAT_MISS_LIMIT) lost = `heartbeat lost (${unansweredPings.size} pings unanswered)`
        else {
          const req_id = nextPingId()
          unansweredPings.add(req_id)
          if (!sendFrame({ cmd: 'ping', headers: { req_id } })) lost = 'heartbeat could not be sent'
        }
        if (lost === undefined) return
        stopHeartbeat()
        // Sends from here on reject as not connected — retryable — instead of
        // going into the dead socket and timing out as unknown delivery. Reject
        // any in-flight sends synchronously too so a sendTimeoutMs expiring in
        // the same timers tick cannot turn a dead socket into an unknown drop.
        subscribed = false
        clearSessionReqIds()
        rejectPending(new Error('WeCom socket closed before send was acknowledged'))
        env.log?.warn?.('ds-bot im: wecom %s, reconnecting', lost)
        terminateSocket(target, 4000, 'heartbeat lost')
      }, heartbeatIntervalMs)
      timer.unref?.()
      pingTimer = timer
    }
    // Outbound user traffic is the opposite: a message that cannot leave must
    // reject, so the core retries it instead of silently losing the reply. The
    // gateway routes nothing before the subscription lands, so an open but
    // unsubscribed socket counts as not connected — a send then would be refused
    // by the gateway instead of retried here.
    const transmit = (packet) => {
      if (stopped || stopping.signal.aborted) throw stoppedError()
      if (socket?.readyState !== 1 || !subscribed) throw new Error('WeCom socket is not connected')
      socket.send(JSON.stringify(packet))
    }
    const request = (cmd, body, reqId, { retireOnAmbiguous = false } = {}) => {
      const req_id = reqId ?? nextReqId()
      // The frame goes out before the wait is registered: a socket that cannot
      // send rejects at once instead of stalling on a 15s answer that never comes.
      try {
        transmit({ cmd, headers: { req_id }, body })
      } catch (error) {
        if (retireOnAmbiguous) retireReqId(req_id)
        throw error
      }
      return new Promise((resolve, reject) => {
        const entry = {
          timer: undefined,
          resolve: (value) => { clearTimeout(entry.timer); resolve(value) },
          reject: (error) => { clearTimeout(entry.timer); reject(error) },
        }
        entry.timer = setTimeout(() => {
          // The frame is on the wire but the receipt never came: whether the
          // gateway delivered it is unknown, so the core drops rather than
          // retries and risks the chat reading the answer twice — the same
          // trade-off the REST adapters take on a written-but-unanswered send.
          // Retire the passive req_id so a late receipt for this send can never
          // falsely settle a subsequent passive send on the same req_id.
          if (removePending(req_id, entry)) {
            if (retireOnAmbiguous) retireReqId(req_id)
            reject(Object.assign(new Error('WeCom did not answer the send'), { unknown: true }))
          }
        }, sendTimeoutMs)
        entry.timer.unref?.()
        enqueuePending(req_id, entry)
      })
    }

    const onCallback = async (headers, body, session = {}) => {
      if (stopped) return
      // Only the two documented chat types are dispatched. A callback with a
      // missing or unknown chattype would otherwise fall through as a "group"
      // with mentioned=true — a channel/ai-assistant compat frame or a future
      // chat type would ring the group binding flow for a message nobody
      // @-ed. Undispatched frames must not be remembered either: nothing of
      // theirs is ever answered through the passive req_id.
      if (body.chattype !== 'single' && body.chattype !== 'group') return
      const key = chatKeyOf(body)
      // Inside the serialized item, so the id replaces the previous chat's one
      // only once the message it came with is the one being handled. Only a
      // frame of the live socket session counts: a callback that waited out a
      // reconnect behind a slow download would otherwise resurrect the dead
      // socket's req_id on the new one, and aibot_respond_msg would go nowhere.
      // The message itself is still delivered — replies to it take the active
      // aibot_send_msg instead.
      if (session.isCurrentSession?.() !== false) {
        rememberReqId(key, headers?.req_id === undefined || headers.req_id === null ? undefined : String(headers.req_id), session.receivedAt)
      }
      const direct = body.chattype === 'single'
      // A voice message carries its own transcription, which is all of the text
      // there is to send on. A mixed message carries its words as items, so those
      // are gathered here rather than dropped: a caption is the whole instruction.
      const text = String(body.text?.content ?? body.voice?.content ?? '').trim()
      const images = []
      const files = []
      if (body.msgtype === 'image' && body.image?.url !== undefined) {
        const got = await downloadMedium(body.image, env, IMAGE_LIMIT, stopping.signal).catch(() => undefined)
        if (got !== undefined) images.push({ mediaType: imageTypeOf(got.bytes, got.name), data: got.bytes.toString('base64') })
      }
      if (body.msgtype === 'file' || body.msgtype === 'video') {
        const media = body[body.msgtype]
        if (media?.url !== undefined) {
          const got = await downloadMedium(media, env, FILE_LIMIT, stopping.signal).catch(error => error)
          if (got?.overLimit === true) env.log?.warn?.('ds-bot im: wecom %s is over the %d byte cap, skipped', body.msgtype, FILE_LIMIT)
          else if (got?.bytes !== undefined) files.push({ name: got.name || `wecom-${body.msgid ?? 'file'}`, data: got.bytes })
        }
      }
      // 图文混排: the words and the pictures of one message. Both matter — a picture
      // without its caption loses the instruction, and a text-only one would otherwise
      // arrive empty and be dropped.
      const mixedText = []
      if (body.msgtype === 'mixed' && Array.isArray(body.mixed?.msg_item)) {
        for (const item of body.mixed.msg_item) {
          if (item?.msgtype === 'text') {
            const itemText = String(item.text?.content ?? '').trim()
            if (itemText !== '') mixedText.push(itemText)
            continue
          }
          if (item?.msgtype !== 'image' || item.image?.url === undefined) continue
          const got = await downloadMedium(item.image, env, IMAGE_LIMIT, stopping.signal).catch(error => error)
          if (got?.overLimit === true) env.log?.warn?.('ds-bot im: wecom mixed image is over the %d byte cap, skipped', IMAGE_LIMIT)
          else if (got?.bytes !== undefined) images.push({ mediaType: imageTypeOf(got.bytes, got.name), data: got.bytes.toString('base64') })
        }
      }
      // The core places one text part before every image, so splitting a mixed
      // message into its parts loses which caption sat beside which picture. The
      // words are joined rather than dropped: a caption is the whole instruction.
      const words = mixedText.length === 0 ? text : [text, ...mixedText].filter(part => part !== '').join('\n')
      // Reply frames go out with the callback's req_id; a failed reply is
      // logged but the message itself still lands in the core.
      if (stopped) return
      await handlers.onMessage({
        chat: { key, kind: direct ? 'direct' : 'group', title: '' },
        sender: { id: String(body.from?.userid ?? ''), name: String(body.from?.name ?? body.from?.userid ?? '') },
        text: words, images, files,
        // WeCom pushes ONLY the group messages that @-ed the bot (the official
        // contract: 用户在群聊中@机器人或向机器人发送单聊消息时推送回调), and the
        // wire carries no mention flag at all — mention_robot was a guessed field
        // that never exists, so requiring it dropped every group mention in the
        // core before pairing, registration or routing ever ran. The leading
        // "@BotName" is NOT stripped here: nothing on the wire or in the config
        // names the bot's display name (botId is the id, not the mention text),
        // so guessing a cut would eat what the user wrote.
        mentioned: body.chattype === 'group',
        messageId: String(body.msgid ?? ''),
      })
    }

    const onEvent = async (headers, body) => {
      if (stopped) return
      if (body.event?.event_type !== 'template_card_event' && body.event_type !== 'template_card_event') return
      const card = body.event?.template_card_event ?? body.template_card_event ?? {}
      const key = chatKeyOf(body, card)
      await handlers.onAction({
        chat: { key, kind: body.chattype === 'single' ? 'direct' : 'group', title: '' },
        sender: { id: String(body.from?.userid ?? card.userid ?? ''), name: '' },
        data: String(card.event_key ?? card.key ?? ''),
        messageId: String(body.msgid ?? ''),
      })
    }

    const open = async () => {
      if (stopped || fatalAuth) return
      const gen = ++generation
      stopHeartbeat()
      clearTimeout(subscribeTimer)
      subscribeTimer = undefined
      const previous = socket
      socket = undefined
      subscribed = false
      // The session behind the old socket is gone: its callback req_ids no longer
      // answer, and a send waiting on it is retried rather than stalled 15s.
      clearSessionReqIds()
      rejectPending(new Error('WeCom socket closed before send was acknowledged'))
      terminateSocket(previous, 4001, 'reconnect')
      let next
      try {
        const WebSocket = await loadWs()
        if (stopped || generation !== gen) return
        next = new WebSocket(socketUrl(env))
        socket = next
      } catch (error) {
        if (stopped || generation !== gen) return
        fail(`WeCom could not open a socket: ${socketError(error)}`)
        clearTimeout(reconnectTimer)
        reconnectTimer = setTimeout(() => { if (!stopped) void open() }, retryDelay(reconnectAttempt++))
        reconnectTimer.unref?.()
        return
      }
      let subscribeReqId
      let timedOut = false
      // Attach the error handler synchronously before arming the handshake
      // deadline so terminate() during CONNECTING never emits an unhandled error.
      next.on('error', (error) => {
        if (stopped || generation !== gen || socket !== next || timedOut) return
        fail(`WeCom socket failed: ${socketError(error)}`)
      })
      next.on('open', () => {
        if (stopped || generation !== gen || socket !== next) return
        subscribeReqId = nextReqId()
        sendFrame({ cmd: 'aibot_subscribe', headers: { req_id: subscribeReqId }, body: { secret, bot_id: botId } })
      })
      next.on('message', (data) => {
        if (stopped || generation !== gen || socket !== next) return
        let packet
        try { packet = JSON.parse(String(data)) } catch { return }
        if (packet.errcode !== undefined) {
          // A ping receipt is heartbeat bookkeeping only: it settles no send and
          // changes no status. Match only our per-connection ping namespace and
          // cumulatively ack up to the answered ping so newer in-flight pings
          // stay tracked, while late out-of-order ping receipts still return
          // here instead of falling through to emit a redundant `ready`.
          const receiptId = packet.headers?.req_id
          const id = receiptId !== undefined && receiptId !== null ? String(receiptId) : ''
          if ((packet.cmd === undefined || packet.cmd === 'ping') && id.startsWith(pingPrefix) && !pending.has(id)) {
            if (unansweredPings.has(id)) {
              if (packet.errcode === 0) {
                for (const pendingPingId of unansweredPings) {
                  unansweredPings.delete(pendingPingId)
                  if (pendingPingId === id) break
                }
              } else {
                env.log?.warn?.('ds-bot im: wecom heartbeat refused: %s', String(packet.errmsg ?? packet.errcode))
              }
            } else if (packet.errcode !== 0) {
              env.log?.warn?.('ds-bot im: wecom heartbeat refused: %s', String(packet.errmsg ?? packet.errcode))
            }
            return
          }
          if (packet.errcode !== 0) {
            const held = shiftPending(packet.headers?.req_id)
            if (held !== undefined) {
              const refusal = new Error(String(packet.errmsg ?? 'WeCom refused'))
              // A busy gateway or a rate limit heals on its own, so only those
              // receipts stay retryable; anything else names a message or a
              // configuration the gateway cannot ever accept.
              if (!TRANSIENT_SEND_ERRCODES.has(Number(packet.errcode))) refusal.permanent = true
              held.reject(refusal)
            }
            // A refused send is a failed job, not a broken connection: only a
            // subscribe refusal puts the connection itself into error.
            if (subscribeReqId !== undefined && packet.headers?.req_id === subscribeReqId) {
              subscribeReqId = undefined
              clearTimeout(subscribeTimer)
              subscribeTimer = undefined
              fail(String(packet.errmsg ?? `WeCom answered ${packet.errcode}`))
              if (FATAL_SUBSCRIBE_ERRCODES.has(Number(packet.errcode))) fatalAuth = true
              stopHeartbeat()
              terminateSocket(next, 1000, fatalAuth ? 'auth refused' : 'subscribe failed')
            }
            return
          }
          const held = shiftPending(packet.headers?.req_id)
          if (held !== undefined) held.resolve(packet.body)
          if (subscribeReqId !== undefined && packet.headers?.req_id === subscribeReqId) {
            subscribeReqId = undefined
            clearTimeout(subscribeTimer)
            subscribeTimer = undefined
            subscribed = true
            // The heartbeat belongs to the subscribed session: it starts here,
            // not at socket creation, so every ping has a full interval to come
            // back and none is judged before the session exists.
            startHeartbeat(gen, next)
          }
          // Never report ready before the current socket's aibot_subscribe receipt
          // succeeds — otherwise heartbeats/unrelated errcode:0 frames mask a dead
          // subscription while transmit() rejects every outbound reply.
          if (subscribed) {
            reconnectAttempt = 0
            lastError = undefined
            handlers.onStatus({ state: 'ready', account: { id: botId, name: botId } })
          }
          return
        }
        if (packet.cmd === 'aibot_msg_callback') {
          const body = packet.body ?? {}
          // The session and the arrival time are pinned now: the queue can run
          // this callback long after a reconnect replaced the socket, and only
          // the pinned checks can tell whether its req_id is still usable and
          // how much of the passive reply window is already gone.
          const session = {
            isCurrentSession: () => !stopped && generation === gen && socket === next,
            receivedAt: Date.now(),
          }
          const key = chatKeyOf(body)
          // A frame with no chat at all orders nothing, so keyless events do
          // not wait on each other in a shared empty-key queue.
          const task = () => onCallback(packet.headers, body, session)
          void (key === '' ? task() : inboundOrder(key, task))
            .catch(error => env.log?.warn?.('ds-bot im: wecom message failed: %s', error?.message ?? error))
        } else if (packet.cmd === 'aibot_event_callback') {
          const body = packet.body ?? {}
          const key = chatKeyOf(body, body.event?.template_card_event ?? body.template_card_event ?? {})
          const task = () => onEvent(packet.headers, body)
          void (key === '' ? task() : inboundOrder(key, task))
            .catch(error => env.log?.warn?.('ds-bot im: wecom event failed: %s', error?.message ?? error))
        }
      })
      next.on('close', () => {
        if (socket === next) {
          socket = undefined
          subscribed = false
          stopHeartbeat()
          clearTimeout(subscribeTimer)
          subscribeTimer = undefined
          clearSessionReqIds()
          rejectPending(new Error('WeCom socket closed before send was acknowledged'))
        }
        if (stopped || generation !== gen || fatalAuth) return
        // A refusal stays on screen until a socket subscribes again.
        if (lastError === undefined) handlers.onStatus({ state: 'connecting' })
        clearTimeout(reconnectTimer)
        reconnectTimer = setTimeout(() => { if (!stopped) void open() }, retryDelay(reconnectAttempt++))
        reconnectTimer.unref?.()
      })
      // Bound the entire WebSocket Upgrade handshake + aibot_subscribe receipt
      // from socket creation so a stalled Upgrade never hangs connecting forever.
      clearTimeout(subscribeTimer)
      subscribeTimer = setTimeout(() => {
        subscribeTimer = undefined
        if (stopped || generation !== gen || socket !== next || subscribed) return
        timedOut = true
        fail('WeCom did not complete handshake and subscription in time')
        terminateSocket(next, 1000, 'subscribe timeout')
      }, subscribeTimeoutMs)
      subscribeTimer.unref?.()
    }

    handlers.onStatus({ state: 'connecting' })
    void open()

    const sendChunk = async (chatKey, body, previousMessageId) => {
      for (;;) {
        if (stopped || stopping.signal.aborted) {
          throw new Error('WeCom connection stopped before the send was acknowledged')
        }
        const reqId = passiveReqId(chatKey)
        if (reqId === undefined) {
          // aibot_send_msg takes the conversation id in `chatid` for group and
          // direct chats alike: a direct chat is addressed by the user's id
          // there, and the gateway refuses a frame that carries userid instead.
          const result = await request('aibot_send_msg', { ...body, chatid: chatKey })
          return String(result?.msgid ?? previousMessageId ?? '')
        }
        // Serialize passive sends per req_id so at most one aibot_respond_msg
        // awaits a receipt on a given callback req_id at a time. If an earlier
        // send on that req_id times out or disconnects before ack, the req_id
        // is retired and later sends fall back cleanly to aibot_send_msg with a
        // fresh unique req_id instead of sharing the poisoned id with a late ack.
        const outcome = await serializePassive(reqId, async () => {
          if (stopped || stopping.signal.aborted) {
            throw new Error('WeCom connection stopped before the send was acknowledged')
          }
          if (retiredReqIds.has(reqId) || passiveReqId(chatKey) !== reqId) {
            return { retry: true }
          }
          const result = await request('aibot_respond_msg', body, reqId, { retireOnAmbiguous: true })
          return { retry: false, messageId: result?.msgid !== undefined ? String(result.msgid) : undefined }
        })
        if (!outcome.retry) return outcome.messageId
      }
    }

    return {
      send: async (chat, message) => {
        if (stopped || stopping.signal.aborted) throw stoppedError()
        const { text, buttons } = message
        const chunks = chunkMarkdown(String(text ?? ''), TEXT_LIMIT)
        // The core retries the same message object when a chunk fails, so the
        // chunks already out must not go again — the chat would read them twice.
        const done = delivered.get(message)?.text === String(text ?? '') ? delivered.get(message) : undefined
        let count = done?.count ?? 0
        let messageId = done?.messageId
        for (const [index, chunk] of chunks.entries()) {
          if (index < count) continue
          const body = { msgtype: 'markdown', markdown: { content: chunk } }
          // Buttons ride a template card on the last chunk.
          if (index === chunks.length - 1 && buttons?.length > 0) {
            body.msgtype = 'template_card'
            body.template_card = {
              card_type: 'text_notice',
              main_title: { title: chunk.slice(0, 100) },
              card_action: { type: 2, url: 'https://work.weixin.qq.com' },
              button_selection: { question_key: 'choice', option_list: buttons.slice(0, 10).map(b => ({ id: b.data, text: b.label.slice(0, 30) })) },
            }
          }
          // One callback req_id answers the whole turn: the protocol streams a
          // reply across several frames on the same req_id, so the id is reused
          // for every chunk rather than spent once — but only within its window,
          // inside the socket session that issued it, and never after a timeout.
          messageId = await sendChunk(chat.key, body, messageId)
          count += 1
          delivered.set(message, { text: String(text ?? ''), count, messageId })
        }
        delivered.delete(message)
        return { messageId }
      },
      stop: () => {
        stopped = true
        stopping.abort()
        generation += 1
        clearTimeout(reconnectTimer)
        stopHeartbeat()
        clearTimeout(subscribeTimer)
        subscribeTimer = undefined
        clearSessionReqIds()
        // An interrupted send is indistinguishable from a socket close: its frame
        // may or may not have left. The rejection stays retryable — without the
        // stopped marker the core hands it to the replacement runner on a
        // settings save or keeps it for Try again — and the delivered-chunk
        // ledger means only the one unacknowledged chunk can ever repeat.
        rejectPending(new Error('WeCom connection stopped before the send was acknowledged'))
        subscribed = false
        const previous = socket
        socket = undefined
        terminateSocket(previous, 1000, 'stop')
      },
    }
  },
}

// Inbound media (images, files, video, mixed items) downloads from its CDN URL and
// decrypts with the per-link AES-256 key (base64). The name comes from
// Content-Disposition: the callback body carries none for a file.
//
// The body is read in chunks and abandoned the moment it passes `limit`, so an
// oversized attachment costs neither the buffer nor the decrypt. Checking the size
// after buffering would have guarded nothing: the memory is already spent by then.
async function downloadMedium(medium, env, limit, signal) {
  const response = await env.fetch(String(medium.url), { signal: mediaSignal(signal) })
  if (!response.ok) {
    await discardBody(response)
    return undefined
  }
  const got = await readCappedBytes(response, limit)
  if (got.overLimit) throw Object.assign(new Error('over the media cap'), { overLimit: true })
  if (got.bytes === undefined) return undefined
  const key = Buffer.from(String(medium.aeskey ?? ''), 'base64')
  if (key.length !== 32) return undefined
  return { bytes: decryptMedia(got.bytes, key), name: filenameOf(response.headers?.get?.('content-disposition')) }
}

// WeCom pads to a 32-byte block, not the 16 that `setAutoPadding` assumes, so the
// padding is removed here: leaving it on makes `final()` throw on a bad decrypt.
function decryptMedia(encrypted, key) {
  const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16))
  decipher.setAutoPadding(false)
  const plain = Buffer.concat([decipher.update(encrypted), decipher.final()])
  const pad = plain[plain.length - 1]
  if (pad < 1 || pad > 32 || pad > plain.length) return plain
  for (let i = plain.length - pad; i < plain.length; i += 1) if (plain[i] !== pad) return plain
  return plain.subarray(0, plain.length - pad)
}

function filenameOf(contentDisposition) {
  const header = String(contentDisposition ?? '')
  if (header === '') return ''
  const utf8 = header.match(/filename\*=UTF-8''([^;\s]+)/i)
  if (utf8 !== null) {
    try { return decodeURIComponent(utf8[1]) } catch { /* a malformed escape keeps the plain name */ }
  }
  // A quoted filename may itself contain a semicolon, so it runs to its closing
  // quote; an unquoted one ends at the first semicolon, as the header grammar says.
  const plain = header.match(/(?:^|;)\s*filename\s*=\s*(?:"([^"]*)"|([^;\s]+))/i)
  const name = (plain?.[1] ?? plain?.[2] ?? '').trim()
  if (name === '') return ''
  try { return decodeURIComponent(name) } catch { return name }
}

// WeCom does not say what an image is: declare what the bytes actually are, since a
// decrypted PNG labelled image/jpeg fails admission later on. The name is only a
// fallback for a format the signatures do not cover.
function imageTypeOf(bytes, name) {
  const at = (offset, ...signature) => signature.every((byte, index) => bytes[offset + index] === byte)
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png'
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return 'image/gif'
  if (at(0, 0x42, 0x4d)) return 'image/bmp'
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp'
  const ext = String(name ?? '').toLowerCase().match(/\.([a-z0-9]+)$/)?.[1]
  if (ext === 'png') return 'image/png'
  if (ext === 'gif') return 'image/gif'
  if (ext === 'webp') return 'image/webp'
  if (ext === 'bmp') return 'image/bmp'
  return 'image/jpeg'
}
