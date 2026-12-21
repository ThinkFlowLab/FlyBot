// Feishu / Lark: the long connection speaks protobuf pbbp2 frames — control
// pings sent at the server's interval, data frames ACKed by sending the frame back with a
// {"code":200} payload and a biz_rt header; split payloads reassemble by
// sum/seq. p2p messages are direct; a group message counts when the bot's
// open_id is in its mentions. Sends go through the OpenAPI with a tenant
// access token: interactive cards with a markdown element and buttons, edited
// by PATCH. The tiny protobuf codec below implements only this frame shape.
// Protocol ported from @larksuiteoapi/node-sdk (MIT, see NOTICE).
import { chunkMarkdown } from '../format.js'
import { createChatQueue, discardBody, fetchTimeoutOf, fetchWithDeadline, FILE_LIMIT, IMAGE_LIMIT, mediaSignal, readCappedBytes, readJson } from './media.js'
import { retryDelay, retryWait } from './retry.js'
import { closeOrTerminate, socketClass } from './socket.js'

const TEXT_LIMIT = 4000
// The shared outbound reply caps all files in one reply at 20 MiB; Feishu's
// own upload endpoint accepts up to 30 MiB per file.
const FILE_MAX_BYTES = 20 * 1024 * 1024
const SOCKET_TIMEOUT = 30_000
const PARTS_TTL_MS = 30_000
const PARTS_MAX = 500
const GATEWAY_RETRY_DELAYS = [5_000, 15_000]
const POLICY_ERROR = 'Feishu denied long-connection discovery under its platform policy. Contact Feishu support if the problem persists.'
const isPolicyDenial = message => typeof message === 'string' && /^access denied due to platform policy\b/i.test(message)
const pingInterval = seconds => {
  const ms = Number(seconds) * 1000
  return Number.isFinite(ms) && ms >= 1000 && ms <= 2_147_483_647 ? ms : undefined
}

// The Retry-After header is numeric seconds or an RFC 9110 HTTP-date. Anything
// else — a missing header, a malformed value, zero, a negative count, or a date
// in the past — is no hint at all: `Number(null)` is 0 and `Number('abc')` is
// NaN, and either one used to land on the error as a retryAfter that paused the
// queue for zero or NaN milliseconds.
const parseRetryAfter = (headers) => {
  const raw = headers?.get?.('retry-after')?.trim()
  if (!raw) return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds)) return seconds > 0 ? seconds : undefined
  const at = Date.parse(raw)
  if (!Number.isFinite(at)) return undefined
  const delta = (at - Date.now()) / 1000
  return delta > 0 ? delta : undefined
}

const apiBase = (env, fields) => String(env.config?.api ?? (fields.domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn')).replace(/\/+$/, '')

// ---- pbbp2.Frame codec (protobuf wire format, only this message) ----------
// Frame: SeqID u64=1, LogID u64=2, service i32=3, method i32=4,
// headers repeated Header=5, payload_encoding string=6, payload_type
// string=7, payload bytes=8, LogIDNew string=9. Header: key string=1, value
// string=2. Wire types: 0 varint, 2 length-delimited.
const uvarint = (value) => {
  let v = BigInt(value)
  const bytes = []
  while (v > 127n) { bytes.push(Number(v & 127n) | 128); v >>= 7n }
  bytes.push(Number(v))
  return bytes
}
const field = (number, wire, bytes) => {
  const tag = uvarint((number << 3) | wire)
  if (wire === 0) return [...tag, ...uvarint(bytes)]
  const body = typeof bytes === 'string' ? [...Buffer.from(bytes, 'utf8')] : [...bytes]
  return [...tag, ...uvarint(body.length), ...body]
}
const encodeHeader = ({ key, value }) => [...field(1, 2, key), ...field(2, 2, value)]
export const encodeFrame = (frame) => {
  const out = []
  if (frame.SeqID !== undefined) out.push(...field(1, 0, frame.SeqID))
  if (frame.LogID !== undefined) out.push(...field(2, 0, frame.LogID))
  if (frame.service !== undefined) out.push(...field(3, 0, frame.service))
  if (frame.method !== undefined) out.push(...field(4, 0, frame.method))
  for (const header of frame.headers ?? []) out.push(...field(5, 2, encodeHeader(header)))
  if (frame.payloadEncoding !== undefined) out.push(...field(6, 2, frame.payloadEncoding))
  if (frame.payloadType !== undefined) out.push(...field(7, 2, frame.payloadType))
  if (frame.payload !== undefined) out.push(...field(8, 2, frame.payload))
  if (frame.LogIDNew !== undefined) out.push(...field(9, 2, frame.LogIDNew))
  return Buffer.from(out)
}
export const decodeFrame = (buffer) => {
  const frame = { headers: [] }
  let at = 0
  const varint = () => {
    let value = 0n
    let shift = 0n
    while (at < buffer.length) {
      const byte = buffer[at]
      at += 1
      value |= BigInt(byte & 127) << shift
      if ((byte & 128) === 0) break
      shift += 7n
    }
    return value
  }
  const bytes = () => {
    const length = Number(varint())
    const part = buffer.subarray(at, at + length)
    at += length
    return part
  }
  const header = (buf) => {
    let index = 0
    const out = {}
    const v = () => {
      let value = 0n
      let shift = 0n
      while (index < buf.length) {
        const byte = buf[index]
        index += 1
        value |= BigInt(byte & 127) << shift
        if ((byte & 128) === 0) break
        shift += 7n
      }
      return value
    }
    const b = () => {
      const length = Number(v())
      const part = buf.subarray(index, index + length)
      index += length
      return part
    }
    while (index < buf.length) {
      const tag = Number(v())
      if (tag >> 3 === 1) out.key = b().toString('utf8')
      else if (tag >> 3 === 2) out.value = b().toString('utf8')
      else if ((tag & 7) === 2) b()
      else if ((tag & 7) === 0) v()
    }
    return out
  }
  while (at < buffer.length) {
    const tag = Number(varint())
    const number = tag >> 3
    const wire = tag & 7
    if (wire === 0) {
      const value = varint()
      if (number === 1) frame.SeqID = Number(value)
      else if (number === 2) frame.LogID = Number(value)
      else if (number === 3) frame.service = Number(value)
      else if (number === 4) frame.method = Number(value)
    } else if (wire === 2) {
      const value = bytes()
      if (number === 5) frame.headers.push(header(value))
      else if (number === 6) frame.payloadEncoding = value.toString('utf8')
      else if (number === 7) frame.payloadType = value.toString('utf8')
      else if (number === 8) frame.payload = Buffer.from(value)
      else if (number === 9) frame.LogIDNew = value.toString('utf8')
    }
  }
  return frame
}
// ---------------------------------------------------------------------------

export default {
  id: 'feishu',
  fileMaxBytes: FILE_MAX_BYTES,

  async check(fields, env) {
    const { token } = await tenantToken(fields, env)
    const me = await api(env, apiBase(env, fields), token, '/open-apis/bot/v3/info', { method: 'GET' })
    const bot = me?.bot ?? me
    return { account: { id: String(bot?.open_id ?? bot?.app_id ?? fields.appId), name: bot?.app_name ?? String(fields.appId) } }
  },

  connect(fields, env, handlers) {
    const appId = String(fields.appId ?? '').trim()
    const appSecret = String(fields.appSecret ?? '').trim()
    let stopped = false
    const stopping = new AbortController()
    let socket
    let generation = 0
    let reconnectTimer
    let connectTimer
    let pingTimer
    let heartbeatTimer
    let token
    let tokenExpiresAt = 0
    let refreshing
    let botOpenId = ''
    // A send invoked after stop() must not touch the wire and carries `stopped`
    // so the core drops it. An in-flight send interrupted by stop() rejects
    // retryably WITHOUT `stopped: true`, matching Slack/QQ/WeCom, so
    // im/index.js preserves it for replay on the restarted connection instead
    // of dropping the reply.
    const stoppedError = () => Object.assign(new Error('stopped'), { stopped: true })
    const interruptedByStopError = () => new Error('Feishu connection stopped before delivery')
    // Split data frames reassemble by (sum, seq) until all parts arrive.
    const parts = new Map()
    // Two events of one chat run in arrival order: a slow image download on the
    // first must not let the second overtake it into onMessage, while chats
    // unrelated to it still run freely.
    const inOrder = createChatQueue()

    // Inbound downloads share the expiry check: a socket that only receives
    // still needs a live token. Callers wait on the one in-flight refresh —
    // two images arriving together must not race two tokens.
    const freshToken = async () => {
      if (token === undefined || Date.now() > tokenExpiresAt - 30_000) {
        refreshing ??= tenantToken({ appId, appSecret }, env, { signal: stopping.signal })
          .then(got => { token = got.token; tokenExpiresAt = got.expiresAt })
          .finally(() => { refreshing = undefined })
        await refreshing
      }
      return token
    }

    const rest = async (path, { method = 'POST', body, delivery } = {}) =>
      api(env, apiBase(env, fields), await freshToken(), path, { method, body, signal: stopping.signal, delivery })

    const sendFrame = (buffer) => { if (socket?.readyState === 1) socket.send(buffer) }
    const pong = (frame) => sendFrame(encodeFrame({ ...frame, headers: frame.headers.map(h => h.key === 'type' ? { key: 'type', value: 'pong' } : h), payload: Buffer.from('pong') }))
    const ack = (frame, ms) => sendFrame(encodeFrame({
      ...frame,
      headers: [...frame.headers.filter(h => h.key !== 'biz_rt'), { key: 'biz_rt', value: String(ms) }],
      payload: Buffer.from(JSON.stringify({ code: 200, headers: {}, data: '' })),
      payloadType: 'json',
    }))

    const downloadResource = (messageId, key, resourceType) => freshToken()
      .then(bearer => resource(env, apiBase(env, fields), bearer, messageId, key, resourceType, resourceType === 'image' ? IMAGE_LIMIT : FILE_LIMIT, stopping.signal))
      .catch(() => undefined)

    // The key both inbound branches hand to the core: the message event takes
    // the chat id, the card action the open_chat_id of where its card sits,
    // whichever shape the frame arrived in. The listener reads it before
    // queueing so only one chat serializes.
    const inboundKey = payload => String(payload?.event?.context?.open_chat_id ?? payload?.event?.message?.chat_id ?? '')

    const dispatch = async (type, payload) => {
      if (stopped) return
      if (type === 'event' && payload.header?.event_type === 'im.message.receive_v1') {
        const event = payload.event ?? {}
        const message = event.message ?? {}
        if (message.message_type === 'system') return
        const direct = message.chat_type === 'p2p'
        const mentions = message.mentions ?? []
        if (!direct && botOpenId === '' && mentions.length > 0) {
          const me = await rest('/open-apis/bot/v3/info', { method: 'GET' }).catch(() => ({}))
          botOpenId = String(me?.bot?.open_id ?? me?.open_id ?? '')
        }
        const isBotMention = m => botOpenId !== '' && m.id?.open_id === botOpenId
        const mentioned = !direct && mentions.some(isBotMention)
        const mentionNames = new Map(mentions.map(m => [m.key, isBotMention(m) ? '' : (m.name ? `@${m.name}` : '')]))
        const content = safeJson(message.content)
        const post = message.message_type === 'post' ? flattenPost(content, botOpenId, mentionNames) : undefined
        const rawText = post !== undefined ? post.text : String(content.text ?? '')
        const note = messageNote(message.message_type, content)
        const text = [
          rawText.replace(/@_user_\d+/g, key => mentionNames.get(key) ?? '').trim(),
          note,
        ].filter(Boolean).join('\n').trim()
        const images = []
        if (message.message_type === 'image' && content.image_key !== undefined) {
          const bytes = await downloadResource(message.message_id, content.image_key, 'image')
          if (bytes !== undefined) {
            const buffer = Buffer.from(bytes)
            images.push({ mediaType: imageMediaType(buffer), data: buffer.toString('base64') })
          } else env.log?.warn?.('ds-bot im: feishu image download failed for %s', String(message.message_id ?? ''))
        }
        for (const key of post?.imageKeys ?? []) {
          const bytes = await downloadResource(message.message_id, key, 'image')
          if (bytes === undefined) {
            env.log?.warn?.('ds-bot im: feishu post image download failed for %s', String(message.message_id ?? ''))
            continue
          }
          try {
            const buffer = Buffer.from(bytes)
            images.push({ mediaType: imageMediaType(buffer), data: buffer.toString('base64') })
          } catch (error) {
            env.log?.warn?.('ds-bot im: feishu post image skipped for %s: %s', String(message.message_id ?? ''), error?.message ?? error)
          }
        }
        const files = []
        const fileName = fileAttachmentName(message.message_type, content, message.message_id)
        if (fileName !== undefined && content.file_key !== undefined) {
          const bytes = await downloadResource(message.message_id, content.file_key, 'file')
          if (bytes !== undefined) files.push({ name: fileName, data: bytes })
          else env.log?.warn?.('ds-bot im: feishu %s download failed for %s', String(message.message_type), String(message.message_id ?? ''))
        }
        const sender = event.sender?.sender_id?.open_id ?? event.sender?.user_id ?? ''
        if (stopped) return
        await handlers.onMessage({
          chat: { key: String(message.chat_id ?? ''), kind: direct ? 'direct' : 'group', title: String(message.chat_id ?? '') },
          sender: { id: String(sender), name: String(sender) },
          text, images, files,
          mentioned, messageId: String(message.message_id ?? ''),
        })
      }
      if (type === 'card' || payload.header?.event_type === 'card.action.trigger') {
        const event = payload.event ?? {}
        const action = event.action ?? event.actions?.[0] ?? {}
        const data = action.value ?? action.action_data?.value ?? action.action_data ?? {}
        if (stopped) return
        await handlers.onAction({
          chat: { key: String(event.context?.open_chat_id ?? event.message?.chat_id ?? ''), kind: 'direct', title: '' },
          sender: { id: String(event.operator?.open_id ?? event.user_id ?? ''), name: '' },
          data: String(typeof data === 'object' ? (data.v ?? JSON.stringify(data)) : data),
          messageId: String(event.message_id ?? event.context?.open_message_id ?? ''),
        })
      }
    }

    const clearSocketTimers = () => {
      clearTimeout(connectTimer)
      clearTimeout(pingTimer)
      clearTimeout(heartbeatTimer)
      connectTimer = pingTimer = heartbeatTimer = undefined
    }
    let openFailures = 0
    let gatewayRefusals = 0
    // The gateway endpoint lookup of one generation, aborted the moment that
    // generation ends: without it stop() (or a superseding retry) left an
    // unanswered fetch hanging until the server or the OS gave up on it, and
    // its late answer could still steer a connection that no longer existed.
    let endpointAbort
    const supersedeEndpoint = () => {
      endpointAbort?.abort()
      endpointAbort = new AbortController()
      return endpointAbort
    }
    const pruneParts = (now = Date.now()) => {
      for (const [id, entry] of parts) {
        if (now - entry.at > PARTS_TTL_MS) parts.delete(id)
      }
    }
    const retry = (gen, error, delay = retryDelay(openFailures)) => {
      if (stopped || generation !== gen) return
      generation += 1
      supersedeEndpoint()
      clearSocketTimers()
      pruneParts()
      const previous = socket
      socket = undefined
      closeOrTerminate(previous, 4001, 'reconnect')
      handlers.onStatus({ state: 'retrying', error })
      clearTimeout(reconnectTimer)
      reconnectTimer = setTimeout(() => { if (!stopped) void open() }, delay)
      reconnectTimer.unref?.()
      openFailures += 1
    }
    const open = async () => {
      if (stopped) return
      const gen = ++generation
      const endpoint = supersedeEndpoint()
      let url
      let pingEvery = 90_000
      try {
        // The endpoint lookup is bounded end to end: both stop() and a
        // superseding generation abort it through the parent signals, while
        // fetchWithDeadline's own timer covers the response headers AND the
        // body read — a bare stopping signal used to bypass the timeout
        // entirely, so a server that accepted the request and stalled (even
        // after flushing headers and a partial JSON body) hung the connection
        // in connecting until stop().
        const endpointAnswer = await fetchWithDeadline(
          env.fetch,
          `${apiBase(env, fields)}/callback/ws/endpoint`,
          {
            method: 'POST',
            redirect: 'manual',
            headers: { 'content-type': 'application/json', locale: 'zh', 'user-agent': 'DS-Bot' },
            body: JSON.stringify({ AppID: appId, AppSecret: appSecret }),
            signal: AbortSignal.any([stopping.signal, endpoint.signal]),
          },
          async (answer, deadlineSignal) => {
            // An unexpected redirect means the credentials were forwarded to
            // a stranger: refused permanently, like tenantToken does.
            if (answer.status >= 300 && answer.status < 400) {
              const error = new Error('Feishu/Lark returned an unexpected redirect; app credentials were not forwarded.')
              error.status = answer.status
              error.permanent = true
              throw error
            }
            // A permanent refusal is decided by the status line alone: when
            // the body read itself fails or is truncated, the 4xx must not
            // fall back to the generic retry path — re-authenticating against
            // a definitive rejection only stalls the connection in retrying
            // forever. The same permanent error the parsed path raises below
            // is rethrown here, without the message the body never delivered.
            let parsed
            try {
              parsed = await readJson(answer, { allowInvalid: true, signal: deadlineSignal })
            } catch (error) {
              if (answer.status >= 400 && answer.status < 500 && answer.status !== 429) {
                const refused = new Error(`Feishu answered ${answer.status}`)
                refused.status = answer.status
                refused.permanent = true
                throw refused
              }
              throw error
            }
            if (answer.ok && !parsed.ok) {
              throw new Error(`Feishu returned an invalid JSON endpoint response (HTTP ${answer.status})`)
            }
            return {
              ok: answer.ok,
              status: answer.status,
              body: parsed.value && typeof parsed.value === 'object' ? parsed.value : {},
            }
          },
          fetchTimeoutOf(env),
        )
        const { ok, status, body } = endpointAnswer
        url = body.data?.URL
        if (!ok || url === undefined || (body.code !== undefined && body.code !== 0)) {
          const deniedByPolicy = isPolicyDenial(body.msg)
          if (deniedByPolicy && status === 200 && body.code === undefined) {
            const delay = GATEWAY_RETRY_DELAYS[gatewayRefusals]
            if (delay !== undefined) {
              if (stopped || generation !== gen) return
              gatewayRefusals += 1
              retry(gen, POLICY_ERROR, delay)
              return
            }
          }
          const reason = deniedByPolicy ? POLICY_ERROR : (body.msg ?? `Feishu answered ${status}`)
          const error = new Error(deniedByPolicy || body.code === undefined ? reason : `${reason} (code ${body.code})`)
          error.status = status
          error.permanent = ok || (status >= 400 && status < 500 && status !== 429)
          throw error
        }
        pingEvery = pingInterval(body.data?.ClientConfig?.PingInterval) ?? pingEvery
      } catch (error) {
        if (stopped || generation !== gen) return
        if (error?.permanent === true) {
          handlers.onStatus({ state: 'error', error: error.message })
          return
        }
        // The handshake is retried, also when this is the first one: a connection
        // started before the network is up is not over (#1119).
        retry(gen, error.message)
        return
      }
      if (stopped || generation !== gen) return
      let next
      let service
      try {
        const id = Number(new URL(url).searchParams.get('service_id') ?? 0)
        service = Number.isSafeInteger(id) && id >= 0 ? id : 0
        // `ws` loads lazily, so the constructor is asynchronous in shape even
        // though it stays synchronous for a test's own class.
        const Socket = await socketClass(env)
        if (stopped || generation !== gen) return
        next = new Socket(url)
        next.binaryType = 'arraybuffer'
        socket = next
      } catch (error) {
        retry(gen, `Feishu could not open a socket: ${error?.message ?? error}`)
        return
      }
      const current = () => !stopped && generation === gen && socket === next
      const schedulePing = () => {
        clearTimeout(pingTimer)
        pingTimer = setTimeout(ping, pingEvery)
        pingTimer.unref?.()
      }
      const ping = () => {
        if (!current() || next.readyState !== 1) return
        if (heartbeatTimer === undefined) {
          heartbeatTimer = setTimeout(() => retry(gen, 'Feishu heartbeat timed out'), SOCKET_TIMEOUT)
          heartbeatTimer.unref?.()
        }
        try {
          next.send(encodeFrame({ SeqID: 0, LogID: 0, service, method: 0, headers: [{ key: 'type', value: 'ping' }] }))
        } catch {
          retry(gen, 'Feishu could not send a heartbeat')
          return
        }
        schedulePing()
      }
      next.addEventListener('message', (event) => {
        if (!current()) return
        // Any inbound frame answers the liveness probe. The next scheduled
        // ping arms it again; healthy idle time must not start a short timeout.
        clearTimeout(heartbeatTimer)
        heartbeatTimer = undefined
        let frame
        try { frame = decodeFrame(Buffer.from(event.data)) } catch { return }
        const type = frame.headers.find(h => h.key === 'type')?.value
        if (frame.method === 0 && type === 'ping') { pong(frame); return }
        if (frame.method === 0 && type === 'pong') {
          const interval = pingInterval(safeJson(frame.payload?.toString('utf8'))?.PingInterval)
          if (interval !== undefined) { pingEvery = interval; schedulePing() }
          return
        }
        if (frame.method === 1 && type === 'reconnect') { retry(gen, 'Feishu requested a reconnect'); return }
        if (frame.method !== 1 || (type !== 'event' && type !== 'card')) return
        const messageId = frame.headers.find(h => h.key === 'message_id')?.value ?? ''
        const sum = Number(frame.headers.find(h => h.key === 'sum')?.value ?? 1)
        const seq = Number(frame.headers.find(h => h.key === 'seq')?.value ?? 1)
        ack(frame, 0)
        if (sum > 1) {
          const now = Date.now()
          for (const [id, entry] of parts) {
            if (now - entry.at > PARTS_TTL_MS) parts.delete(id)
          }
          const held = parts.get(messageId) ?? { received: new Map(), sum, at: now }
          held.at = now
          held.received.set(seq, frame.payload)
          parts.delete(messageId)
          parts.set(messageId, held)
          while (parts.size > PARTS_MAX) parts.delete(parts.keys().next().value)
          if (held.received.size !== sum) return
          frame.payload = Buffer.concat([...held.received.keys()].sort((a, b) => a - b).map(s => held.received.get(s)))
          parts.delete(messageId)
        }
        // The frame is already ACKed above: the queue behind a slow download
        // must never delay the protocol, only the chat's own delivery.
        let payload
        try { payload = JSON.parse(frame.payload.toString('utf8')) } catch (error) {
          env.log?.warn?.('ds-bot im: feishu event failed: %s', error?.message ?? error)
          return
        }
        // Valid JSON is not necessarily an event object: a null or scalar
        // payload must not throw inside the socket listener.
        if (payload === null || typeof payload !== 'object') {
          env.log?.warn?.('ds-bot im: feishu event failed: payload is not an object')
          return
        }
        const key = inboundKey(payload)
        // A frame with no chat at all orders nothing, so keyless events do not
        // wait on each other in a shared empty-key queue.
        const task = () => dispatch(type, payload)
        void (key === '' ? task() : inOrder(key, task))
          .catch(error => env.log?.warn?.('ds-bot im: feishu event failed: %s', error?.message ?? error))
      })
      next.addEventListener('open', () => {
        if (!current()) return
        clearTimeout(connectTimer)
        openFailures = 0
        gatewayRefusals = 0
        handlers.onStatus({ state: 'ready' })
        ping()
      })
      next.addEventListener('close', () => retry(gen, 'Feishu socket closed'))
      next.addEventListener('error', () => retry(gen, 'Feishu socket error'))
      connectTimer = setTimeout(() => retry(gen, 'Feishu socket opening timed out'), SOCKET_TIMEOUT)
      connectTimer.unref?.()
    }

    handlers.onStatus({ state: 'connecting' })
    // The tenant token is fetched until it arrives: a connection started before the
    // network is up must connect once it is (#1119). The bot identity fills the mention check.
    void (async () => {
      let attempt = 0
      while (!stopped) {
        try {
          const got = await tenantToken({ appId, appSecret }, env, { signal: stopping.signal })
          token = got.token
          tokenExpiresAt = got.expiresAt
          const me = await api(env, apiBase(env, fields), token, '/open-apis/bot/v3/info', { method: 'GET', signal: stopping.signal }).catch(() => ({}))
          botOpenId = String(me?.bot?.open_id ?? me?.open_id ?? '')
          break
        } catch (error) {
          if (stopped) return
          if (error?.permanent === true) {
            handlers.onStatus({ state: 'error', error: error.message })
            return
          }
          handlers.onStatus({ state: 'retrying', error: error.message })
          await retryWait(retryDelay(attempt))
          attempt += 1
        }
      }
      if (!stopped) await open()
    })()

    const card = (text, buttons) => JSON.stringify({
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', content: text },
          ...(buttons?.length > 0 ? [{
            // Schema 2.0 removed the `action` container; buttons live in column_set with callback behaviors.
            tag: 'column_set',
            flex_mode: 'flow',
            horizontal_spacing: '8px',
            columns: buttons.slice(0, 5).map(button => ({
              tag: 'column',
              width: 'auto',
              elements: [{
                tag: 'button',
                type: 'primary',
                text: { tag: 'plain_text', content: button.label.slice(0, 20) },
                behaviors: [{ type: 'callback', value: { v: button.data } }],
              }],
            })),
          }] : []),
        ],
      },
    })

    const uploadMedia = async (path, form, keyField, label) => {
      const { status, headers, json } = await fetchWithDeadline(
        env.fetch,
        `${apiBase(env, fields)}${path}`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${await freshToken()}` },
          body: form,
          signal: stopping.signal,
        },
        async (upload, deadlineSignal) => {
          let parsed
          try {
            parsed = await readJson(upload, { allowInvalid: true, signal: deadlineSignal })
          } catch (error) {
            // A non-2xx is a definite refusal decided by the status line;
            // an unreadable error body must not mask it as a retryable
            // transport failure — and the upload is idempotent anyway.
            if (!upload.ok) {
              const failure = apiError(upload, undefined, `Feishu ${label} upload answered ${upload.status}`)
              failure.cause = error
              throw failure
            }
            throw error
          }
          return {
            status: upload.status,
            headers: upload.headers,
            json: parsed.value && typeof parsed.value === 'object' ? parsed.value : {},
          }
        },
        fetchTimeoutOf(env, 30_000),
      )
      const key = String(json?.data?.[keyField] ?? '')
      if (status < 200 || status >= 300 || (json.code !== undefined && json.code !== 0) || key === '') {
        throw apiError({ ok: status >= 200 && status < 300, status, headers }, json, `Feishu ${label} upload answered ${status}`)
      }
      return key
    }

    return {
      send: async (chat, { text, buttons }) => {
        if (stopped || stopping.signal.aborted) throw stoppedError()
        const chunks = chunkMarkdown(String(text ?? ''), TEXT_LIMIT)
        let messageId
        try {
          for (const [index, chunk] of chunks.entries()) {
            if (stopped || stopping.signal.aborted) throw interruptedByStopError()
            const interactive = buttons !== undefined && index === chunks.length - 1
            const sent = await rest('/open-apis/im/v1/messages?receive_id_type=chat_id', {
              body: {
                receive_id: chat.key,
                msg_type: interactive ? 'interactive' : 'text',
                content: interactive ? card(chunk, buttons) : JSON.stringify({ text: chunk }),
              },
              delivery: true,
            })
            messageId = String(sent?.data?.message_id ?? messageId ?? '')
          }
          return { messageId }
        } catch (error) {
          if ((stopped || stopping.signal.aborted) && error?.permanent !== true && error?.unknown !== true) throw interruptedByStopError()
          throw error
        }
      },
      sendImage: async (chat, image) => {
        const bytes = Buffer.isBuffer(image?.data) ? image.data : Buffer.from(image?.data ?? [])
        if (bytes.byteLength === 0) throw Object.assign(new Error('Empty image'), { permanent: true })
        if (stopped || stopping.signal.aborted) throw stoppedError()
        try {
          const form = new FormData()
          form.append('image_type', 'message')
          form.append('image', new Blob([bytes], { type: image.mediaType || 'image/png' }), image.name || 'image.png')
          // The image upload posts nothing into any chat, so a timeout here is
          // safely retryable — the unknown-delivery classification belongs to
          // the message POST below alone.
          const imageKey = await uploadMedia('/open-apis/im/v1/images', form, 'image_key', 'image')
          const sent = await rest('/open-apis/im/v1/messages?receive_id_type=chat_id', {
            body: {
              receive_id: chat.key,
              msg_type: 'image',
              content: JSON.stringify({ image_key: imageKey }),
            },
            delivery: true,
          })
          return { messageId: String(sent?.data?.message_id ?? '') }
        } catch (error) {
          if ((stopped || stopping.signal.aborted) && error?.permanent !== true && error?.unknown !== true) throw interruptedByStopError()
          throw error
        }
      },
      sendFile: async (chat, file) => {
        const bytes = Buffer.isBuffer(file?.data) ? file.data : Buffer.from(file?.data ?? [])
        if (bytes.byteLength === 0) throw Object.assign(new Error('Empty file'), { permanent: true })
        if (bytes.byteLength > FILE_MAX_BYTES) throw Object.assign(new Error('File too large for Feishu'), { permanent: true })
        if (stopped || stopping.signal.aborted) throw stoppedError()
        try {
          const name = file.name || 'file'
          const form = new FormData()
          form.append('file_type', 'stream')
          form.append('file_name', name)
          form.append('file', new Blob([bytes], { type: file.mediaType || 'application/octet-stream' }), name)
          // The file upload posts nothing into any chat, so a timeout here is
          // safely retryable — the unknown-delivery classification belongs to
          // the message POST below alone.
          const fileKey = await uploadMedia('/open-apis/im/v1/files', form, 'file_key', 'file')
          const sent = await rest('/open-apis/im/v1/messages?receive_id_type=chat_id', {
            body: {
              receive_id: chat.key,
              msg_type: 'file',
              content: JSON.stringify({ file_key: fileKey }),
            },
            delivery: true,
          })
          return { messageId: String(sent?.data?.message_id ?? '') }
        } catch (error) {
          if ((stopped || stopping.signal.aborted) && error?.permanent !== true && error?.unknown !== true) throw interruptedByStopError()
          throw error
        }
      },
      edit: async (chat, messageId, { text, buttons, sentLength }) => {
        // `send` spreads a long reply over several messages and returns the last one, so
        // the edit has to describe that message's own chunk. Slicing the whole reply to
        // the limit wrote the head of it into the last message, over that message's tail.
        const last = editedBody(text, sentLength)
        if (stopped || stopping.signal.aborted) throw stoppedError()
        try {
          // A PATCH overwrites the same message, so it is idempotent: a timeout
          // stays plainly retryable and never needs the unknown verdict a
          // message POST gets.
          await rest(`/open-apis/im/v1/messages/${messageId}`, {
            method: 'PATCH',
            body: { msg_type: 'interactive', content: card(toMarkdown(last), buttons) },
          })
        } catch (error) {
          if ((stopped || stopping.signal.aborted) && error?.permanent !== true) throw interruptedByStopError()
          throw error
        }
      },
      stop: () => {
        stopped = true
        stopping.abort()
        generation += 1
        clearTimeout(reconnectTimer)
        clearSocketTimers()
        parts.clear()
        const previous = socket
        socket = undefined
        closeOrTerminate(previous, 1000, 'stop')
      },
    }
  },
}

const safeJson = (text) => { try { return JSON.parse(text ?? '{}') } catch { return {} } }
const toMarkdown = text => String(text ?? '')

const TYPE_NOTES = {
  sticker: '[Feishu sticker]',
  merge_forward: '[Feishu merged-and-forwarded chat history: cannot be expanded, ask the user to paste the key content]',
  share_chat: '[Feishu shared group card]',
  share_user: '[Feishu shared contact card]',
  location: '[Feishu shared location]',
  todo: '[Feishu shared task]',
  share_calendar_event: '[Feishu shared calendar event]',
}
const HANDLED_MESSAGE_TYPES = new Set(['text', 'post', 'image', 'file', 'audio', 'media', 'system'])

function messageNote(messageType, content) {
  if (!messageType || HANDLED_MESSAGE_TYPES.has(messageType)) return ''
  if (messageType === 'location' && content.name) return `[Feishu shared location: ${content.name}]`
  return TYPE_NOTES[messageType] ?? `[Feishu ${messageType} message]`
}

function fileAttachmentName(messageType, content, messageId) {
  const id = String(messageId ?? '')
  if (messageType === 'file') return String(content.file_name || (id ? `file-${id}` : 'file'))
  if (messageType === 'audio') return String(content.file_name || (id ? `voice-${id}.opus` : 'voice.opus'))
  if (messageType === 'media') return String(content.file_name || (id ? `video-${id}.mp4` : 'video.mp4'))
  return undefined
}

function flattenPost(content, botOpenId, mentionNames) {
  const body = Array.isArray(content.content) ? content : (Object.values(content).find(v => Array.isArray(v?.content)) ?? {})
  const imageKeys = []
  const formatAt = (el) => {
    const id = String(el.user_id ?? '')
    if (mentionNames.has(id)) return mentionNames.get(id)
    if (botOpenId !== '' && id === botOpenId) return ''
    return el.user_name ? `@${el.user_name}` : String(el.text ?? '')
  }
  const formatElement = (el) => {
    if (el?.tag === 'img' && el.image_key !== undefined && el.image_key !== '') {
      imageKeys.push(el.image_key)
      return ''
    }
    if (el?.tag === 'a') {
      if (!el.href) return String(el.text ?? '')
      return el.text && el.text !== el.href ? `${el.text} (${el.href})` : String(el.href)
    }
    if (el?.tag === 'at') return formatAt(el)
    if (el?.tag === 'emotion') return el.emoji_type ? `[${el.emoji_type}]` : ''
    if (el?.tag === 'code_block') return `\n\`\`\`${el.language ?? ''}\n${el.text ?? ''}\n\`\`\`\n`
    if (el?.tag === 'hr') return '---'
    return String(el?.text ?? '')
  }
  const lines = (body.content ?? []).map(row => (Array.isArray(row) ? row : []).map(formatElement).join(''))
  const text = [body.title, ...lines].filter(line => line !== undefined && line !== '').join('\n')
  return { text, imageKeys }
}

function imageMediaType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  const header = bytes.toString('latin1', 0, 6)
  if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif'
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  throw new Error('Feishu returned an unsupported image format')
}

// One HTTP-verdict shape for the token endpoint, the OpenAPI calls and the
// image upload: a 4xx other than 429 is permanent, everything else retries,
// and a retryable failure carries the server's Retry-After hint when it sent
// a parseable one. On a permanent error the hint would only steer the
// reconnect loop, so it is dropped there, matching slack.js.
function apiError(response, json, fallback) {
  const body = json && typeof json === 'object' ? json : {}
  const error = new Error(String(body.msg ?? fallback ?? `Feishu answered ${response.status}`))
  error.status = response.status
  error.permanent = response.status >= 400 && response.status < 500 && response.status !== 429
  if (!error.permanent) {
    const retryAfter = parseRetryAfter(response.headers)
    if (retryAfter !== undefined) error.retryAfter = retryAfter
  }
  return error
}

// A non-2xx answer is decided by its status line: the server already gave a
// definite refusal, so a body read that stalls, truncates or aborts underneath
// it rethrows the same HTTP error the parsed path would have raised — never the
// bare abort, which the send classification would misread as a transport
// failure (or worse, as an unknown delivery). Conversely, once an HTTP 2xx
// response header arrives for a delivery call, any body-read failure — deadline
// timeout, stop() abort, or mid-body socket reset (TypeError: terminated) —
// leaves the delivery outcome unknown unconditionally, matching slack.js.
async function readApiJson(response, deadlineSignal, { unknownOnOkError } = {}) {
  try {
    return await readJson(response, { allowInvalid: true, signal: deadlineSignal })
  } catch (error) {
    if (!response.ok) {
      const failure = apiError(response, undefined)
      failure.cause = error
      throw failure
    }
    if (unknownOnOkError !== undefined) {
      throw Object.assign(new Error(unknownOnOkError), { unknown: true, cause: error })
    }
    throw error
  }
}

// The app credentials are posted with redirect: 'manual' and a redirect is
// refused permanently: following it would forward them to a stranger.
async function tenantToken(fields, env, { signal } = {}) {
  return fetchWithDeadline(
    env.fetch,
    `${apiBase(env, fields)}/open-apis/auth/v3/tenant_access_token/internal`,
    {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        app_id: String(fields.appId ?? '').trim(),
        app_secret: String(fields.appSecret ?? '').trim(),
      }),
      ...(signal !== undefined ? { signal } : {}),
    },
    async (response, deadlineSignal) => {
      if (response.status >= 300 && response.status < 400) {
        const error = new Error('Feishu/Lark returned an unexpected redirect; app credentials were not forwarded.')
        error.status = response.status
        error.permanent = true
        throw error
      }
      const parsed = await readApiJson(response, deadlineSignal)
      const body = parsed.value && typeof parsed.value === 'object' ? parsed.value : {}
      if (body.tenant_access_token === undefined) {
        // A valid JSON answer without a token refuses these credentials and is
        // permanent; an unreadable or invalid body is the service failing, so
        // it keeps the transient verdict of its own status line. Either way a
        // 5xx or a 429 is the service, not the credentials: retry those.
        if (response.ok && parsed.ok) {
          const error = new Error(body.msg ?? 'Feishu refused these credentials')
          error.status = response.status
          error.permanent = true
          throw error
        }
        throw apiError(response, body)
      }
      // A malformed expire (`"abc"` numberifies to NaN, and Math.max(60, NaN)
      // is NaN) made `Date.now() > NaN` false forever: the dead token was
      // never refreshed. Anything unreadable falls back to the two hours the
      // endpoint documents, while a genuine zero keeps the safe one-minute TTL.
      const expire = Number(body.expire ?? 7200)
      return {
        token: body.tenant_access_token,
        expiresAt: Date.now() + Math.max(60, (Number.isFinite(expire) ? expire : 7200) - 300) * 1000,
      }
    },
    fetchTimeoutOf(env),
  )
}

// Every call is bounded end to end by fetchWithDeadline and answers to the
// connection's stopping signal, so a stalled OpenAPI socket can neither pin a
// send nor outlive stop(). `delivery` marks the POST that puts a message into
// a chat: a timeout there — or an aborted or invalid body on an HTTP 2xx —
// leaves the outcome unknown, because retrying would post the message twice.
async function api(env, base, token, path, { method = 'GET', body, signal, delivery = false } = {}) {
  try {
    return await fetchWithDeadline(
      env.fetch,
      `${base}${path}`,
      {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        ...(signal !== undefined ? { signal } : {}),
      },
      async (response, deadlineSignal) => {
        const parsed = await readApiJson(response, deadlineSignal, {
          unknownOnOkError: delivery ? 'Feishu accepted the send but did not finish the response body' : undefined,
        })
        if (!response.ok) throw apiError(response, parsed.value)
        if (!parsed.ok) {
          // An HTTP 2xx whose body is not valid JSON proves neither success
          // nor refusal. For a delivery that uncertainty is exactly the
          // unknown verdict; anywhere else the answer is simply broken and
          // the call retries.
          if (delivery) {
            throw Object.assign(new Error('Feishu accepted the send but answered an unreadable body'), { unknown: true })
          }
          throw new Error(`Feishu returned an invalid JSON response (HTTP ${response.status})`)
        }
        const json = parsed.value && typeof parsed.value === 'object' ? parsed.value : {}
        if (json.code !== undefined && json.code !== 0) throw apiError(response, json)
        return json
      },
      fetchTimeoutOf(env),
    )
  } catch (error) {
    if (delivery === true && error?.unknown !== true && error?.permanent !== true
      && signal?.aborted !== true
      && (error?.name === 'TimeoutError' || error?.name === 'AbortError')) {
      throw Object.assign(new Error('Feishu did not answer the send in time'), { unknown: true, cause: error })
    }
    throw error
  }
}

async function resource(env, base, token, messageId, key, type, limit = FILE_LIMIT, signal) {
  const response = await env.fetch(`${base}/open-apis/im/v1/messages/${messageId}/resources/${key}?type=${type}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: mediaSignal(signal),
  })
  if (!response.ok) {
    await discardBody(response)
    return undefined
  }
  const got = await readCappedBytes(response, limit)
  if (got.overLimit) {
    env.log?.warn?.('ds-bot im: feishu %s over %d byte cap, skipped', type, limit)
    return undefined
  }
  return got.bytes === undefined ? undefined : new Uint8Array(got.bytes.buffer, got.bytes.byteOffset, got.bytes.byteLength)
}

// The body an edit has to write. `send` spreads a long reply over several messages and
// answers with the last one, so the edit belongs to that message's own chunk. A settled
// card arrives as the card plus `\n— <answer>`: cutting the combined text again moves
// every boundary, and a card already near the limit comes out as the answer alone. Cut
// the part that was already sent, then append what came after it, giving up the tail of
// the card only when the answer needs the room.
function editedBody(text, sentLength) {
  const whole = String(text ?? '')
  if (sentLength === undefined || sentLength >= whole.length) return chunkMarkdown(whole, TEXT_LIMIT).at(-1) ?? ''
  const sent = whole.slice(0, Math.max(0, sentLength))
  const tail = whole.slice(Math.max(0, sentLength))
  const room = TEXT_LIMIT - Array.from(tail).length
  if (room <= 0) return Array.from(tail).slice(-TEXT_LIMIT).join('')
  const head = chunkMarkdown(sent, TEXT_LIMIT).at(-1) ?? ''
  let kept = Array.from(head).slice(0, room).join('')
  // Reserving room for the answer can cut away the closing fence of a card that ends in a
  // code block. Only that case is repaired: the block has to be closed in `head` and left
  // open by the trim. A card that was already inside a fence (opened in an earlier chunk),
  // and a card the trim never touched, are left exactly as they were.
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
  const block = Array.from(head.slice(start))
  if (block.length <= room) {
    const prefix = Array.from(head.slice(0, start)).slice(0, room - block.length).join('')
    // A fence has to start its own line, so the prose stops at the last line break.
    return prefix.slice(0, prefix.lastIndexOf('\n') + 1) + block.join('')
  }
  const closing = `\n${marker}`
  // A long answer can leave less room than the closing marker itself. There is then no
  // room for the block at all, and a negative end offset for `slice` would drop that
  // many characters from the tail instead of keeping none.
  if (room - closing.length > 0) {
    const body = Array.from(head.slice(start)).slice(0, room - closing.length).join('')
    const cut = body.lastIndexOf('\n')
    if (cut > 0) return body.slice(0, cut) + closing
  }
  return Array.from(head.slice(0, start).trimEnd()).slice(0, room).join('')
}
