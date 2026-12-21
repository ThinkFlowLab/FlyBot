// WeChat iLink: a QR login creates the connection — get_bot_qrcode, then a
// get_qrcode_status long poll until the owner confirms on their phone; the
// reply carries bot_token, ilink_bot_id, ilink_user_id and the base URL.
// From then a getupdates long poll delivers messages (the get_updates_buf
// cursor and the latest context_token per user live in the connection
// runtime so they survive restarts); sends go out through sendmessage with
// that user's context_token, ~1800-char text chunks. Typing uses the
// getconfig ticket. Voice items arrive with a transcript; images download
// from the CDN and decrypt with their AES key. A refused send is permanent
// with the platform's reason. A quoted reply names the message it answers and
// usually repeats its text; both are passed on as `quote`, and the ids a send
// comes back with are kept so a later quote can name that message.
// Protocol ported from dsh-im (MIT, see NOTICE).
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import {
  detectImageMediaType, discardBody, fetchTimeoutOf, fetchWithDeadline,
  FILE_LIMIT, IMAGE_LIMIT, isHttpUrl, MEDIA_TIMEOUT_MS, readCappedBytes,
} from './media.js'
import { retryDelay } from './retry.js'

const QR_BASE = 'https://ilinkai.weixin.qq.com/'
const CDN_BASE = 'https://novac2c.cdn.weixin.qq.com/c2c'
const CDN_HOSTS = new Set([
  'novac2c.cdn.weixin.qq.com', 'ilinkai.weixin.qq.com', 'wx.qlogo.cn',
  'thirdwx.qlogo.cn', 'res.wx.qq.com', 'mmbiz.qpic.cn', 'mmbiz.qlogo.cn',
])
const BOT_TYPE = '3'
const TEXT_LIMIT = 1800
const FILE_SEND_LIMIT = 5 * 1024 * 1024
const POLL_TIMEOUT_MS = 35_000
const LOGIN_TIMEOUT_MS = 15_000
// Cap JSON control-plane responses (QR login, getupdates, sends) well above
// any realistic batch while preventing a broken or hostile relay from OOMing
// the host; binary media is downloaded separately under IMAGE_LIMIT/FILE_LIMIT.
const CONTROL_BODY_LIMIT = 4 * 1024 * 1024
const CONTEXT_TOKENS_MAX = 500
const ILINK_APP_ID = 'bot'
// The iLink client version, packed as 0x00MMNNPP: 2.4.6 is what the reference
// client (dsh-im 5.10.0, the source of this port) identifies itself as.
const ILINK_CLIENT_VERSION = (2 << 16) | (4 << 8) | 6
// The server answers this on getupdates when the bot session is not open; the
// account has to scan a new QR code.
const SESSION_EXPIRED = -14
// Waits between attempts to open the session, from the reference client; the
// last one repeats while the network stays down, like the poll's own retry.
const START_RETRY_DELAYS_MS = [250, 1_000, 3_000]

const isOfficialWeixinHost = hostname => /(^|\.)(wechat|weixin)\.qq\.com$/i.test(hostname)
  || /(^|\.)wechat\.com$/i.test(hostname)

const hasMatchingOrigin = (url, bases) => {
  for (const raw of bases) {
    try {
      if (!raw) continue
      const candidate = new URL(String(raw))
      if ((candidate.protocol === 'http:' || candidate.protocol === 'https:')
        && candidate.username === '' && candidate.password === ''
        && candidate.origin === url.origin) {
        return true
      }
    } catch {}
  }
  return false
}

// QR login receives a server-supplied `baseurl` that becomes both the API
// target and a trusted media/upload origin. Never let a compromised or MITM
// QR endpoint widen that trust boundary onto arbitrary, internal, or
// downgraded origins: accept only official iLink HTTPS hosts on the default
// port or an exact origin the user explicitly configured.
const trustedIlinkBase = (raw, configuredBases = []) => {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.includes('?') || trimmed.includes('#')) return undefined
  let url
  try {
    url = new URL(trimmed)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  if (url.username !== '' || url.password !== '') return undefined
  if (url.search !== '' || url.hash !== '') return undefined
  const official = isOfficialWeixinHost(url.hostname)
    && url.protocol === 'https:'
    && (url.port === '' || url.port === '443')
  return official || hasMatchingOrigin(url, configuredBases) ? trimmed : undefined
}

// One trust rule covers every URL the server tells this client to talk to —
// outbound uploads and inbound media downloads alike. A
// configured self-hosted relay or CDN origin is trusted by exact ORIGIN match
// (scheme + host + port together: a scanned or configured https relay must
// never satisfy an http media URL, because URL.host strips default ports and
// a bare host match would silently downgrade https://host to plaintext
// http://host:80), while production media must come from a known Tencent host
// over https on the default port. Userinfo never passes either way. Anything
// else — a bare IP, an internal or metadata endpoint, another scheme or host
// entirely — is refused, so a malicious or compromised relay cannot turn
// inbound media fetches into SSRF against the user's network.
const trustedMediaUrl = (url, customBases) => {
  // The scheme gate comes before every origin comparison: URL.origin of a
  // blob:https://host/... URL is the inner https origin, so without it a blob
  // (or any other scheme nesting an https inner URL) would inherit the trust
  // of a configured https relay origin it merely embeds.
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  const allowedCustomOrigin = hasMatchingOrigin(url, customBases)
  const trustedProdHost = (CDN_HOSTS.has(url.hostname) || isOfficialWeixinHost(url.hostname))
    && url.protocol === 'https:'
    && (url.port === '' || url.port === '443')
  return url.username === '' && url.password === ''
    && (allowedCustomOrigin || trustedProdHost)
}

// iLink answers with the bare host (no trailing slash), and the request URL is
// built by appending a path: normalize to exactly one slash either way.
const withSlash = value => `${String(value).replace(/\/+$/, '')}/`
const qrBase = env => withSlash(env.config?.qr ?? env.config?.api ?? env.config?.baseUrl ?? QR_BASE)
const base = (env, fields) => withSlash(fields.baseUrl || env.config?.api || env.config?.baseUrl || QR_BASE)
const baseInfo = () => ({ channel_version: 'ds-bot' })
// iLink identifies the calling client by these two headers on every request.
const clientHeaders = () => ({
  'iLink-App-Id': ILINK_APP_ID,
  'iLink-App-ClientVersion': String(ILINK_CLIENT_VERSION),
})
// X-WECHAT-UIN is base64 of a random uint32. The protocol reference and the
// reference client both mint a new value per request rather than keeping one.
const randomUin = () => Buffer.from(String(randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64')

// iLink omits ret on a successful getupdates answer, so the answer itself has to
// prove it came from iLink: a bad proxy or a stale endpoint can answer 200 with
// anything, and that must not read as an idle successful poll.
const isUpdatesAnswer = answer => answer !== null && typeof answer === 'object'
  && (Array.isArray(answer.msgs) || typeof answer.get_updates_buf === 'string' || typeof answer.sync_buf === 'string')

const logins = new Map() // loginId → { qrcode, baseUrl, expiresAt, result }

const fail = (reason, opts = {}) => Object.assign(new Error(String(reason)), opts)

export default {
  id: 'weixin',
  fileMaxBytes: FILE_SEND_LIMIT,

  // This platform hands back a quoted reply's message, so the host keeps what
  // it sent here (by platform id) for a quote to name. Platforms without it do
  // not need their replies written to the runtime file — they would never be
  // read back.
  quote: true,

  // ---- QR login (im-login-start / im-login-wait drive these) --------------
  async loginStart(env) {
    const body = await fetchWithDeadline(
      env.fetch,
      `${qrBase(env)}ilink/bot/get_bot_qrcode?bot_type=${BOT_TYPE}`,
      {
        method: 'POST',
        headers: { ...clientHeaders(), 'content-type': 'application/json' },
        body: JSON.stringify({ local_token_list: [] }),
        redirect: 'error',
      },
      async (response, deadlineSignal) => {
        const text = await readCappedText(response, CONTROL_BODY_LIMIT, deadlineSignal)
        let parsed
        try { parsed = text === '' ? {} : JSON.parse(text) } catch { parsed = undefined }
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
      },
      fetchTimeoutOf(env, LOGIN_TIMEOUT_MS),
    )
    if (body.qrcode === undefined) throw fail(body.errmsg ?? 'WeChat did not return a code', { permanent: false })
    const loginId = `wx_${randomBytes(8).toString('hex')}`
    const expiresAt = Date.now() + 5 * 60_000
    logins.set(loginId, { qrcode: String(body.qrcode), expiresAt })
    for (const [id, held] of logins) if (held.expiresAt < Date.now()) logins.delete(id)
    return { loginId, qr: String(body.qrcode_img_content ?? body.qrcode), expiresAt }
  },

  async loginWait(loginId, env) {
    const held = logins.get(String(loginId))
    if (held === undefined) return { status: 'expired' }
    if (held.expiresAt < Date.now()) { logins.delete(String(loginId)); return { status: 'expired' } }
    let headersReceived = false
    let body
    try {
      body = await fetchWithDeadline(
        env.fetch,
        `${qrBase(env)}ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(held.qrcode)}`,
        {
          headers: clientHeaders(),
          redirect: 'error',
        },
        async (response, deadlineSignal) => {
          headersReceived = true
          const text = await readCappedText(response, CONTROL_BODY_LIMIT, deadlineSignal)
          let parsed
          try { parsed = text === '' ? {} : JSON.parse(text) } catch { parsed = undefined }
          return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
        },
        fetchTimeoutOf(env, POLL_TIMEOUT_MS),
      )
    } catch (error) {
      // Only a pre-header timeout means an idle QR long poll while waiting for
      // the user to scan. Mid-body stalls, oversized bodies, redirects, and
      // transport errors must fail cleanly instead of looping silently.
      if (!headersReceived && isAbortOrTimeout(error)) {
        if (logins.get(String(loginId)) !== held || held.expiresAt < Date.now()) {
          if (logins.get(String(loginId)) === held) logins.delete(String(loginId))
          return { status: 'expired' }
        }
        return { status: 'waiting' }
      }
      throw error
    }
    // Re-check that this loginId was not invalidated or consumed by another
    // concurrent poll while our status request was in flight.
    if (logins.get(String(loginId)) !== held) return { status: 'expired' }
    const status = String(body.status ?? 'wait')
    if (status === 'expired' || status === 'invalid') { logins.delete(String(loginId)); return { status: 'expired' } }
    if (status === 'scaned' || status === 'scaned_but_redirect' || status === 'binded_redirect') return { status: 'scanned' }
    if (status !== 'confirmed') return { status: 'waiting' }
    logins.delete(String(loginId))
    const configuredBases = [env.config?.qr, env.config?.api, env.config?.baseUrl]
    let baseUrl = String(env.config?.api ?? env.config?.qr ?? env.config?.baseUrl ?? QR_BASE)
    if (body.baseurl !== undefined && body.baseurl !== null && String(body.baseurl).trim() !== '') {
      const accepted = trustedIlinkBase(typeof body.baseurl === 'string' ? body.baseurl : '', configuredBases)
      if (accepted === undefined) {
        env.log?.warn?.('ds-bot im: weixin QR login returned untrusted baseurl %s, rejected', String(body.baseurl))
        throw fail('WeChat returned an untrusted server address', { permanent: true })
      }
      baseUrl = accepted
    }
    return {
      status: 'done',
      connection: {
        settings: { baseUrl },
        secrets: { token: String(body.bot_token ?? '') },
        account: { id: String(body.ilink_bot_id ?? ''), name: 'WeChat' },
      },
      owner: { id: String(body.ilink_user_id ?? ''), name: String(body.ilink_user_id ?? '') },
    }
  },

  // The token is proven by a short getupdates poll: ret 0 is a valid bot. iLink
  // omits ret altogether on success and sends it only on errors; without one the
  // answer must still look like a getupdates answer.
  async check(fields, env) {
    const answer = await request(env, base(env, fields), fields.token, 'getupdates', { get_updates_buf: '', timeout_ms: 0 }, 8_000, { requireJson: true })
    if (answer.ret !== undefined) {
      if (Number(answer.ret) !== 0) throw fail(`WeChat answered ${answer.ret}`, { permanent: true })
    } else if (!isUpdatesAnswer(answer)) {
      throw fail('WeChat answered an unreadable response')
    }
    return { account: { id: String(fields.ilinkBotId ?? ''), name: 'WeChat' } }
  },

  // -------------------------------------------------------------------------
  connect(fields, env, handlers) {
    let stopped = false
    let running = false
    let generation = 0
    // Every request this connection makes ends with the connection: a stop must not
    // leave the getupdates long poll (up to 50 s) holding the host process open.
    const stopping = new AbortController()
    const call = (endpoint, body, timeoutMs, options) =>
      request(env, base(env, fields), fields.token, endpoint, body, timeoutMs, { ...options, signal: stopping.signal })

    // Media URLs may legitimately point at this connection's own relay (the
    // scanned or manually configured base), even when no global config.api/cdn
    // override exists: trust it by exact host next to those overrides.
    const mediaTrustBases = [env.config?.cdn, env.config?.api, env.config?.baseUrl, fields.baseUrl]
    const runtime = () => env.runtime.get()
    const setRuntime = patch => env.runtime.set(patch)
    // Context tokens live in two tiers. The LIVE tier (memory, seeded from the
    // persisted one) is what sends use: it must already hold the token of the
    // message currently being delivered, or an immediate reply triggered
    // inside that very delivery would go out without a context token. The
    // PERSISTED tier only ever moves forward together with the batch cursor
    // that covers it, so a restart can never resurrect a state where an older
    // redelivered message's token overwrites a newer persisted one — whatever
    // cursor the file holds, the file's tokens are consistent with it.
    const persistedTokens = () => runtime().contextTokens ?? {}
    const persistedTokenTimes = () => runtime().contextTokenTimes ?? {}
    const liveTokens = { ...persistedTokens() }
    // The newest per-user message timestamp whose token each tier holds. Tokens
    // of messages WITHOUT a timestamp are published unconditionally (nothing
    // comparable exists); once a timestamp is on record, a strictly older
    // message can never move either tier back — this is what keeps even a
    // cross-restart redelivery (where `deliveredMsgIds` is empty and the host's
    // dedupe silently absorbs the repeat) from rolling the token back.
    const liveTokenTimes = { ...persistedTokenTimes() }
    // The confirmed per-user delivery waterline: the highest timestamp of any
    // message this user SUCCESSFULLY delivered (or re-delivered), advanced
    // only behind a completed onMessage — never by the pre-delivery publish.
    // Seeded from the persisted tier, which only ever moves forward together
    // with the cursor of a fully delivered batch, so every persisted timestamp
    // is by construction a delivered one. Two jobs depend on it being kept
    // apart from the token the live tier happens to hold: an untimed message
    // inherits this waterline instead of falling back to whatever older time
    // the file carried, so a mid-batch failure and its retry can never strand
    // the newest token at a stale timestamp a later redelivery could climb
    // over; and persistence is judged against this waterline, not against the
    // ordering of one batch.
    const deliveredTimes = { ...persistedTokenTimes() }
    const contextTokens = () => liveTokens
    const tokenTimeOf = msg => {
      const raw = msg?.create_time ?? msg?.timestamp
      const time = typeof raw === 'number' && Number.isFinite(raw) ? raw : Number(raw)
      return Number.isFinite(time) && time > 0 ? time : undefined
    }
    // Publish a token into the live tier the moment its message is delivered.
    // Monotonic per user: in-order serial delivery moves it forward, a known
    // redelivery never republishes, and a strictly older timestamp is refused
    // even when the redelivery is not recognisable (after a restart). Returns
    // true only when the tier actually advanced to this message's token.
    //
    // A message the frame left UNTIMED inherits the confirmed delivery
    // waterline as its effective time — exactly the value its persistence
    // contribution later carries. Recording that inherited waterline on the
    // live tier is what makes the memory monotonicity match the disk merge:
    // a timed message strictly below the waterline then loses to the untimed
    // token in BOTH tiers, so an older token redelivered inside the same
    // retried batch can never overwrite the newer untimed one — neither live
    // nor, through the forward-fill exception that keys on the live tier, in
    // the persisted file.
    const publishLive = (userId, token, time, alreadyDelivered) => {
      if (typeof token !== 'string' || token === '') return false
      if (alreadyDelivered) return false
      const prevTime = liveTokenTimes[userId]
      // The recorded time is strictly monotonically non-decreasing per user:
      // any message at or below the newest timestamp on record — whether a
      // cross-restart redelivery or an out-of-order frame — can never move
      // either the token or its time backwards. A re-publish of the very
      // token already held is the one tolerated no-op: it changes nothing,
      // and even it never lowers the recorded time.
      if (time !== undefined && prevTime !== undefined && time <= prevTime) {
        if (token === liveTokens[userId]) return false
        return false
      }
      liveTokens[userId] = token
      const effectiveTime = time ?? deliveredTimes[userId]
      if (effectiveTime !== undefined) liveTokenTimes[userId] = prevTime !== undefined ? Math.max(prevTime, effectiveTime) : effectiveTime
      return true
    }
    // Persist the batch's tokens — newest in batch order per user — together
    // with the cursor advance that covers them. The same monotonic timestamp
    // rule guards the merge itself, so a batch carrying nothing but stale
    // redeliveries writes nothing back over the newer persisted tier.
    const persistTokens = (tokens) => {
      const next = { ...persistedTokens() }
      const nextTimes = { ...persistedTokenTimes() }
      for (const { userId, token, time } of tokens) {
        if (typeof token !== 'string' || token === '') continue
        // Never lower the recorded timestamp and never let a strictly older
        // message republish a different token over the newest one. An
        // equally-old token CAN refresh the persisted tier: the live tier —
        // the only ordering witness that survives restarts — already refused
        // it if it was not genuinely newer, so what reaches this point at the
        // exact waterline is a legitimate newer delivery (same-timestamp
        // frames of one batch, or an untimed token inheriting the waterline),
        // never an older one. A forward-filled re-persist of the identical
        // token (the redelivery exception at the delivery site) is accepted
        // too — it cannot regress anything — but even then the timestamp
        // only ever moves forward, so `contextTokenTimes` stays monotonically
        // non-decreasing across batches and restarts.
        if (time !== undefined && nextTimes[userId] !== undefined && time < nextTimes[userId] && token !== next[userId]) continue
        delete next[userId]
        next[userId] = token
        if (time !== undefined) nextTimes[userId] = nextTimes[userId] !== undefined ? Math.max(nextTimes[userId], time) : time
      }
      const keys = Object.keys(next)
      if (keys.length > CONTEXT_TOKENS_MAX) {
        for (const oldKey of keys.slice(0, keys.length - CONTEXT_TOKENS_MAX)) {
          delete next[oldKey]
          delete nextTimes[oldKey]
        }
      }
      // A merge that changed nothing — a batch re-persisting exactly the
      // tokens and times already on record — must not schedule a write: the
      // runtime state is byte-identical, and every write it would trigger is
      // pure wear. (Order is irrelevant here; keys are inserted in the same
      // deterministic sequence on both sides of the comparison.)
      const unchanged = (a, b) => {
        const ka = Object.keys(a)
        const kb = Object.keys(b)
        return ka.length === kb.length && ka.every(key => a[key] === b[key])
      }
      if (unchanged(next, persistedTokens()) && unchanged(nextTimes, persistedTokenTimes())) return
      setRuntime({ contextTokens: next, contextTokenTimes: nextTimes })
    }

    // Media downloads that can succeed on a second attempt must retry the whole
    // batch before the cursor moves past the message they belong to; only
    // permanent failures (untrusted, missing key, 4xx, oversize) skip the media.
    const transientMediaError = (kind, cause) => Object.assign(
      new Error(`weixin ${kind} media download failed transiently: ${cause?.message ?? cause}`, { cause }),
      { transientMedia: true },
    )
    const downloadForRetry = async (kind, media, aeskey, limit) => {
      try {
        return await downloadMedia(media, aeskey, limit, env, stopping.signal, mediaTrustBases)
      } catch (error) {
        if (stopping.signal.aborted) throw error
        // A permanent refusal (a redirect the policy never follows) degrades to
        // stripped media like any other permanent failure; anything else —
        // network drops, timeouts, 429/5xx — retries the batch with the cursor held.
        const template = kind === 'image' ? 'ds-bot im: weixin image download failed: %s' : 'ds-bot im: weixin file download failed: %s'
        if (error?.permanent === true) {
          if (!stopping.signal.aborted) env.log?.warn?.(template, error?.message ?? error)
          return undefined
        }
        // A transient failure is logged exactly once at the batch boundary
        // where the retry is decided, not here and there again.
        throw transientMediaError(kind, error)
      }
    }

    // Messages this adapter already delivered to the host at least once (memory
    // only): a batch retry re-delivers them for the host's durable dedupe, but
    // their context token must not be re-published over the newer token of a
    // message that landed after them.
    const deliveredMsgIds = new Set()
    const noteDeliveredMsg = (id) => {
      deliveredMsgIds.add(id)
      if (deliveredMsgIds.size > 1000) deliveredMsgIds.delete(deliveredMsgIds.values().next().value)
    }

    // Delivers one polled message to the host. Returns the context token the
    // batch persists once EVERY message landed, so a mid-batch failure and its
    // retry never durably regress a newer token with an older one — tokens are
    // persisted newest-in-batch-order only with the cursor that covers them.
    const deliver = async (msg, msgIndex = 0, pollCursor = '') => {
      if (msg === null || typeof msg !== 'object') return undefined
      const userId = String(msg.from_user_id ?? '')
      if (userId === '') return undefined
      // A malformed frame shape (item_list that is not an array, or non-object
      // items in it) is skipped piecewise rather than thrown: one corrupt item
      // must never wedge the whole batch behind it.
      const items = Array.isArray(msg.item_list) ? msg.item_list.filter(item => item !== null && typeof item === 'object') : []
      const joinedText = []
      for (const item of items) {
        if (item.type === 1 && item.text_item?.text !== undefined) joinedText.push(String(item.text_item.text))
        // Voice items carry their transcript in voice_item.text.
        else if (item.type === 3 && item.voice_item?.text !== undefined) joinedText.push(String(item.voice_item.text))
      }
      const text = joinedText.join('\n').trim()
      const rawItems = items.map(item => [
        item.type ?? 0,
        item.text_item?.text ?? item.voice_item?.text ?? '',
        item.image_item?.media?.encrypt_query_param ?? item.image_item?.media?.file_id ?? item.image_item?.aeskey ?? '',
        item.file_item?.file_name ?? '',
        item.file_item?.media?.encrypt_query_param ?? item.file_item?.media?.file_id ?? item.file_item?.aeskey ?? '',
      ])
      const explicitId = [msg.client_id, msg.message_id, msg.msg_id, msg.msgid, msg.seq]
        .find(value => (typeof value === 'string' && value.trim() !== '') || (typeof value === 'number' && Number.isFinite(value)))
      const messageId = explicitId !== undefined
        ? String(explicitId)
        : `wx:${createHash('sha256').update(JSON.stringify([userId, pollCursor, msgIndex, msg.create_time ?? msg.timestamp ?? '', text, rawItems])).digest('hex').slice(0, 24)}`
      const images = []
      const files = []
      for (const item of items) {
        if (item.type === 2 && item.image_item?.media !== null && typeof item.image_item?.media === 'object') {
          const bytes = await downloadForRetry('image', item.image_item.media, item.image_item.aeskey, IMAGE_LIMIT)
          if (stopping.signal.aborted) return undefined
          if (bytes !== undefined && bytes.length > 0) {
            const mediaType = detectImageMediaType(bytes)
            if (mediaType !== undefined) images.push({ mediaType, data: bytes.toString('base64') })
            else files.push({ name: 'image', data: bytes })
          }
        } else if (item.type === 4 && item.file_item !== null && typeof item.file_item === 'object') {
          const name = String(item.file_item.file_name ?? 'file')
          const bytes = item.file_item.media === null || typeof item.file_item.media !== 'object'
            ? undefined
            : await downloadForRetry('file', item.file_item.media, item.file_item.aeskey, FILE_LIMIT)
          if (stopping.signal.aborted) return undefined
          if (bytes !== undefined && bytes.length > 0) files.push({ name, data: bytes })
        }
      }
      // A redelivery of a message already delivered in this process must not
      // re-publish its (older) token over the newer one of a message that
      // landed after it in the meantime.
      const alreadyDelivered = deliveredMsgIds.has(messageId)
      const tokenTime = tokenTimeOf(msg)
      const advanced = publishLive(userId, msg.context_token, tokenTime, alreadyDelivered)
      await handlers.onMessage({
        chat: { key: userId, kind: 'direct', title: '' },
        sender: { id: userId, name: userId },
        text, images, files,
        mentioned: false, messageId,
        quote: quotedOf(msg),
      })
      noteDeliveredMsg(messageId)
      // Only now — the host accepted the message — may the confirmed delivery
      // waterline move. A delivery that fails throws above and leaves it
      // untouched, so a retried batch's untimed message inherits the waterline
      // the successful parts of the batch genuinely earned, not a clock value
      // nobody ever delivered at. Redeliveries re-advance it through max():
      // they are confirmed deliveries too, and the monotonic merge makes the
      // re-advance a no-op whenever newer messages already moved past.
      if (tokenTime !== undefined) deliveredTimes[userId] = deliveredTimes[userId] !== undefined ? Math.max(deliveredTimes[userId], tokenTime) : tokenTime
      const token = msg.context_token
      if (typeof token !== 'string' || token === '') return undefined
      // The time a token contribution carries: the message's own timestamp,
      // or — for a message the frame left untimed — the confirmed delivery
      // waterline it must inherit. Never the older time the persisted file
      // still holds: an untimed message landing after a timed one of the same
      // batch (or after its retry) would otherwise persist at the stale time
      // and a later redelivery in between could overwrite it after a restart.
      const contributionTime = tokenTime ?? deliveredTimes[userId]
      if (!advanced) {
        // The live tier never moved backwards for this user, so a redelivered
        // or strictly older message's token is never newer than the live one —
        // and must never reach the batch persistence map either: a batch that
        // carries nothing but this redelivery would otherwise write the OLD
        // token over the newer persisted one, and a restart would send with
        // the rolled-back token. Forward-filling the identical live value is
        // the one exception: it cannot regress anything, only re-persist what
        // is already newest.
        return liveTokens[userId] === token ? { userId, token, time: contributionTime } : undefined
      }
      return { userId, token, time: contributionTime }
    }

    const poll = async () => {
      if (running || stopped) return
      running = true
      const gen = generation
      // Coalesce consecutive identical transient poll errors so offline / flaky
      // networks do not flood the log while still surfacing the first error,
      // periodic summaries, error changes, and recovery.
      const ERROR_SUMMARY_MS = 5 * 60_000
      const ERROR_SUMMARY_EVERY = 60
      const customRetryMs = Number.isFinite(env.config?.pollRetryMs) && env.config.pollRetryMs >= 0 ? env.config.pollRetryMs : undefined
      let pollAttempt = 0
      const nextRetryWait = () => (customRetryMs !== undefined ? customRetryMs : retryDelay(pollAttempt++))
      let lastErrKey = ''
      let errCount = 0
      let lastLogAt = 0
      const warnTransient = (key, message) => {
        const now = Date.now()
        if (key !== lastErrKey) {
          if (errCount > 1) {
            env.log?.warn?.('ds-bot im: weixin poll previous error repeated %d times (%s)', errCount, lastErrKey)
          }
          lastErrKey = key
          errCount = 1
          lastLogAt = now
          env.log?.warn?.('%s', message)
          return
        }
        errCount += 1
        if (errCount % ERROR_SUMMARY_EVERY === 0 || now - lastLogAt >= ERROR_SUMMARY_MS) {
          lastLogAt = now
          env.log?.warn?.('%s (repeated %d times)', message, errCount)
        }
      }
      const clearTransient = () => {
        if (errCount > 1) {
          env.log?.warn?.('ds-bot im: weixin poll recovered after %d consecutive failures (%s)', errCount, lastErrKey)
        }
        lastErrKey = ''
        errCount = 0
        lastLogAt = 0
      }
      try {
        while (!stopped && generation === gen) {
          let answer
          const startedAt = Date.now()
          try {
            answer = await call('getupdates', { get_updates_buf: runtime().cursor ?? '' }, POLL_TIMEOUT_MS + 15_000, { requireJson: true })
          } catch (error) {
            if (stopped || generation !== gen) return
            // Only treat a pre-header timeout as a normal idle long-poll re-poll after
            // an actual long-poll wait; fast aborts and mid-body stalls must surface
            // and back off instead of spinning or staying falsely ready.
            if (error?.timeout === true && error?.afterHeaders !== true && Date.now() - startedAt >= POLL_TIMEOUT_MS / 2) {
              pollAttempt = 0
              continue
            }
            const msg = String(error?.message ?? error)
            if (error.permanent) {
              env.log?.warn?.('ds-bot im: weixin poll failed: %s', msg)
            } else {
              warnTransient(`poll:${msg}`, `ds-bot im: weixin poll failed: ${msg}`)
            }
            handlers.onStatus({ state: error.permanent ? 'error' : 'connecting', ...(error.permanent ? { error: error.message } : {}) })
            if (error.permanent) return
            const wait = Number.isFinite(error.retryAfter) && error.retryAfter > 0
              ? error.retryAfter * 1000
              : nextRetryWait()
            await sleep(wait, stopping.signal)
            continue
          }
          const code = answer.ret ?? answer.errcode
          if (Number(code) === SESSION_EXPIRED) {
            const reason = 'WeChat session expired; scan the QR code again'
            env.log?.warn?.('ds-bot im: %s', reason)
            handlers.onStatus({ state: 'error', error: reason })
            return
          }
          if (answer.ret !== undefined) {
            if (Number(answer.ret) !== 0) {
              if (Number(answer.ret) === 401 || Number(answer.ret) === 403) {
                env.log?.warn?.('ds-bot im: weixin getupdates answered %s', answer.ret)
                handlers.onStatus({ state: 'error', error: `WeChat answered ${answer.ret}` })
                return
              }
              warnTransient(`ret:${answer.ret}`, `ds-bot im: weixin getupdates answered ${answer.ret}`)
              await sleep(nextRetryWait(), stopping.signal)
              continue
            }
          } else if (!isUpdatesAnswer(answer)) {
            warnTransient('unreadable', 'ds-bot im: weixin getupdates answered an unreadable response')
            handlers.onStatus({ state: 'connecting' })
            await sleep(nextRetryWait(), stopping.signal)
            continue
          }
          handlers.onStatus({ state: 'ready' })
          const pollCursor = runtime().cursor ?? ''
          // A poll answer whose msgs field is missing or not an array is a
          // malformed transport frame: treating it as an empty batch would
          // advance the cursor past messages the frame may actually carry but
          // this client could not read. Only a well-shaped array — empty or
          // not — may ever confirm a batch.
          if (!Array.isArray(answer.msgs)) {
            warnTransient('malformed-msgs', 'ds-bot im: weixin getupdates answered a malformed message list')
            await sleep(nextRetryWait(), stopping.signal)
            continue
          }
          const msgs = answer.msgs
          let deliveredAll = true
          const batchTokens = []
          for (let msgIndex = 0; msgIndex < msgs.length; msgIndex += 1) {
            if (stopped || generation !== gen) return
            try {
              const token = await deliver(msgs[msgIndex], msgIndex, pollCursor)
              if (token !== undefined) batchTokens.push(token)
            } catch (error) {
              if (stopping.signal.aborted || stopped || generation !== gen) return
              // A message the host refused is NOT delivered, so the cursor must
              // not move past it: the batch is re-polled from the unadvanced
              // cursor and the messages that already landed are dropped by the
              // host's deduplication (seenInbound + the deterministic messageId
              // derived from pollCursor and index). Parsing itself cannot throw
              // — unknown item types and malformed media are skipped inside
              // `deliver` — so only a real delivery failure ever takes this
              // branch, and retrying it can never spin on a poison payload. A
              // failure the host marks permanent — one the identical message can
              // never survive, like a corrupt target session — is logged and
              // stepped past instead of head-of-line blocking every later
              // message forever.
              if (error?.permanent === true) {
                env.log?.warn?.('ds-bot im: weixin message can never be delivered, skipping: %s', String(error?.message ?? error))
                continue
              }
              warnTransient(`deliver:${String(error?.message ?? error)}`, `ds-bot im: weixin message failed, will retry: ${String(error?.message ?? error)}`)
              deliveredAll = false
              break
            }
          }
          if (stopped || generation !== gen) return
          if (!deliveredAll) {
            // The backoff counts consecutive delivery failures: it is only reset
            // once a batch was fully delivered, so a host that keeps refusing
            // waits longer and longer instead of re-polling in a tight loop.
            await sleep(nextRetryWait(), stopping.signal)
            continue
          }
          // Delivery is fully done only now: the error summary and counter are
          // cleared here, not at the bare HTTP 200 — a poll that answered fine
          // but could not deliver is still an outstanding failure.
          clearTransient()
          pollAttempt = 0
          // Context tokens persist in batch order together with the cursor that
          // covers them, so a retried batch can never regress a newer token with
          // an older message's one — and tokens of users whose messages already
          // landed survive in the file even when a later user's delivery fails.
          // Newest contribution per user wins within the batch; the monotonic
          // timestamp guard inside persistTokens then refuses anything older
          // than what the persisted tier already holds. Batch order is the
          // server order, so later is normally newer — but a forward-filled
          // redelivery contribution (same token, older timestamp) can sit
          // after a genuinely newer message of the same user, and a blind
          // last-wins merge would feed the stale timestamp into the batch.
          // Comparing timestamps keeps the merge itself monotonic: only a
          // contribution at least as new as what is already chosen may
          // replace it. A contribution whose message carries NO timestamp
          // still publishes the newest token in batch order, but it inherits
          // the batch-best timestamp already observed for that user instead
          // of resetting the clock to nothing: an untimed message must never
          // pull the recorded time backwards, or a later redelivery at an
          // in-between timestamp would overwrite the newest token after a
          // restart.
          const merged = new Map()
          for (const contribution of batchTokens) {
            const heldContribution = merged.get(contribution.userId)
            if (heldContribution === undefined
              || contribution.time === undefined
              || heldContribution.time === undefined
              || contribution.time >= heldContribution.time) {
              const time = contribution.time === undefined
                ? heldContribution?.time
                : (heldContribution?.time !== undefined ? Math.max(heldContribution.time, contribution.time) : contribution.time)
              merged.set(contribution.userId, { ...contribution, time })
            }
          }
          // The token merge is a pure function of what the batch delivered:
          // an empty batch — or one whose contributions merge into exactly
          // what is already persisted — must not schedule another runtime
          // write. Idle long polling would otherwise rewrite the unchanged
          // file forever, wearing the disk for no state change at all.
          if (merged.size > 0) persistTokens(merged.values())
          const nextCursor = [answer.get_updates_buf, answer.sync_buf].find(value => typeof value === 'string' && value.trim() !== '')
          if (nextCursor !== undefined && nextCursor !== runtime().cursor) {
            setRuntime({ cursor: nextCursor })
          }
        }
      } finally {
        running = false
      }
    }

    // The session has to be opened before getupdates carries anything. A
    // refused or expired session is shown once and polling never starts. A
    // network failure keeps retrying, as the poll does: an app started before
    // the network is up must still connect once it is. After the quick retries
    // the failure is on screen until a start succeeds.
    const startSession = async () => {
      const configuredDelays = env.config?.startRetryDelaysMs
      const hasCustomDelays = Array.isArray(configuredDelays) && configuredDelays.length > 0
        && configuredDelays.every(ms => Number.isFinite(ms) && ms >= 0)
      const delays = hasCustomDelays ? configuredDelays : START_RETRY_DELAYS_MS
      let shown = false
      for (let attempt = 0; ; attempt += 1) {
        if (stopped) return
        try {
          await notifyStart(env, base(env, fields), fields.token, stopping.signal)
          break
        } catch (error) {
          if (stopped) return
          const reason = String(error?.message ?? error)
          if (error?.permanent === true) {
            env.log?.warn?.('ds-bot im: weixin could not start the session: %s', reason)
            handlers.onStatus({ state: 'error', error: reason })
            return
          }
          const wait = delays[attempt]
          if (wait === undefined && !shown) {
            shown = true
            env.log?.warn?.('ds-bot im: weixin could not start the session, still retrying: %s', reason)
            handlers.onStatus({ state: 'error', error: reason })
          } else if (wait !== undefined) {
            env.log?.warn?.('ds-bot im: weixin session start failed, retrying: %s', reason)
          }
          await sleep(wait ?? (hasCustomDelays ? delays.at(-1) : retryDelay(attempt)), stopping.signal)
        }
      }
      if (!stopped) void poll()
    }

    const sendMedia = async (chat, attachment, kind) => {
      const isFile = kind === 'file'
      const contextTokenForSend = () => {
        const token = contextTokens()[chat.key]
        if (isFile && (typeof token !== 'string' || token === '')) {
          throw fail('WeChat needs a message from this chat before it can send a file (missing context token)', { permanent: true })
        }
        return token
      }
      if (isFile) contextTokenForSend()
      const bytes = Buffer.isBuffer(attachment?.data) ? attachment.data : Buffer.from(attachment?.data ?? [])
      if (bytes.byteLength === 0) throw fail(`Empty ${kind}`, { permanent: true })
      if (bytes.byteLength > (isFile ? FILE_SEND_LIMIT : IMAGE_LIMIT)) {
        throw fail(`${isFile ? 'File' : 'Image'} too large for WeChat`, { permanent: true })
      }
      const fileKey = randomBytes(16).toString('hex')
      const aesKey = randomBytes(16)
      const padded = Math.ceil((bytes.byteLength + 1) / 16) * 16
      const upload = await call('getuploadurl', {
        filekey: fileKey,
        media_type: isFile ? 3 : 1,
        to_user_id: chat.key,
        rawsize: bytes.byteLength,
        rawfilemd5: createHash('md5').update(bytes).digest('hex'),
        filesize: padded,
        no_need_thumb: true,
        aeskey: aesKey.toString('hex'),
      })
      const ticketError = (message) => fail(message, isFile ? { permanent: true, rawAnswer: upload } : { permanent: true })
      const upCode = upload?.ret ?? upload?.errcode
      if (upCode !== undefined && Number(upCode) !== 0) {
        throw ticketError(`WeChat refused the ${kind} upload (${upload.errmsg ?? upCode})`)
      }
      const full = String(upload?.upload_full_url ?? '').trim()
      const param = String(upload?.upload_param ?? '').trim()
      const configuredCdn = cdnBase(env)
      let url
      try {
        if (full !== '') url = new URL(full)
        else if (param !== '') {
          url = new URL(`${configuredCdn}/upload`)
          url.searchParams.set('encrypted_query_param', param)
          url.searchParams.set('filekey', fileKey)
        } else {
          throw ticketError('WeChat returned no upload address')
        }
      } catch (error) {
        if (error?.permanent === true) throw error
        throw ticketError('WeChat returned an invalid upload address')
      }
      // Uploads may legitimately land on this connection's own relay (the
      // scanned or manually configured base), so they share the same trust
      // bases as inbound media — exact origins only, never a host-only match.
      if (!trustedMediaUrl(url, mediaTrustBases)) {
        throw fail(`Untrusted upload address (${url.hostname})`, { permanent: true })
      }
      const cipher = createCipheriv('aes-128-ecb', aesKey, null)
      const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()])
      const downloadParam = await fetchWithDeadline(
        env.fetch,
        url,
        {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream', 'content-length': String(encrypted.byteLength) },
          body: encrypted,
          redirect: 'error',
          signal: stopping.signal,
        },
        (response) => {
          if (!response.ok) {
            const error = fail(`WeChat ${kind} upload failed (HTTP ${response.status})`)
            error.status = response.status
            if (response.status === 429) {
              const retryAfter = parseRetryAfter(response.headers)
              if (retryAfter !== undefined) error.retryAfter = retryAfter
            }
            error.permanent = response.status >= 400 && response.status < 500 && response.status !== 429
            throw error
          }
          return response.headers.get('x-encrypted-param')
        },
        fetchTimeoutOf(env, 30_000),
      )
      if (!downloadParam) throw fail('WeChat upload returned no download parameter', { permanent: true })
      const clientId = `ds-bot-${randomBytes(8).toString('hex')}`
      const contextToken = contextTokenForSend()
      const media = {
        encrypt_query_param: downloadParam,
        aes_key: Buffer.from(aesKey.toString('hex')).toString('base64'),
        encrypt_type: 1,
      }
      let answer
      try {
        answer = await call('sendmessage', {
          msg: {
            from_user_id: '', to_user_id: chat.key, client_id: clientId,
            message_type: 2, message_state: 2,
            item_list: [isFile
            ? { type: 4, file_item: { media, file_name: attachment.name || 'file', len: String(bytes.byteLength) } }
            : { type: 2, image_item: { media, mid_size: encrypted.byteLength } }],
            ...(contextToken ? { context_token: contextToken } : {}),
          },
        })
      } catch (error) {
        if (error?.timeout === true || error?.afterHeaders === true || error?.overLimit === true) error.unknown = true
        throw error
      }
      const sendCode = answer?.ret ?? answer?.errcode
      if (sendCode !== undefined && Number(sendCode) !== 0) {
        throw fail(`WeChat refused the ${kind} (${answer.errmsg ?? sendCode})`, { permanent: true })
      }
      return { messageId: clientId }
    }

    handlers.onStatus({ state: 'connecting' })
    void startSession()

    return {
      send: async (chat, { text }) => {
        const chunks = chunk(String(text ?? ''), TEXT_LIMIT)
        const contextToken = contextTokens()[chat.key]
        let messageId
        const ids = []
        // A long reply goes out as several WeChat messages with an id each, so a
        // quote names one chunk: keep every chunk's ids next to its own text.
        const parts = []
        for (const chunkText of chunks) {
          const clientId = `ds-bot-${randomBytes(8).toString('hex')}`
          let answer
          try {
            answer = await call('sendmessage', {
              msg: {
                from_user_id: '', to_user_id: chat.key, client_id: clientId,
                message_type: 2, message_state: 2,
                item_list: [{ type: 1, text_item: { text: chunkText } }],
                ...(contextToken ? { context_token: contextToken } : {}),
              },
            })
          } catch (error) {
            if (error && typeof error === 'object') {
              if (error.timeout === true || error.afterHeaders === true || error.overLimit === true) error.unknown = true
              if (parts.length > 0 && error.parts === undefined) error.parts = parts
            }
            throw error
          }
          if (Number(answer.ret) !== 0 && answer.ret !== undefined) {
            // WeChat may already have accepted earlier chunks. Hand them back on
            // the error so the host can still remember them for quoted replies:
            // a later failure must not lose the ids of delivered messages.
            throw fail(`WeChat refused the reply (${answer.errmsg ?? answer.ret})`, { permanent: true, parts })
          }
          messageId = clientId
          addId(ids, clientId)
          const partIds = [clientId]
          for (const id of answerIds(answer)) {
            addId(ids, id)
            addId(partIds, id)
          }
          parts.push({ ids: partIds, text: chunkText })
        }
        return { messageId, ids, parts }
      },
      sendImage: (chat, image) => sendMedia(chat, image, 'image'),
      sendFile: (chat, file) => sendMedia(chat, file, 'file'),
      typing: async (chat) => {
        const answer = await call('getconfig', { ilink_user_id: chat.key }, 8_000).catch(() => undefined)
        const ticket = String(answer?.typing_ticket ?? '')
        if (ticket === '') return
        await call('sendtyping', { ilink_user_id: chat.key, typing_ticket: ticket, status: 1 }, 8_000).catch(() => {})
      },
      stop: () => {
        stopped = true
        generation += 1
        stopping.abort(new Error('stopped'))
      },
    }
  },
}

const parseRetryAfter = (headers) => {
  const raw = headers?.get?.('retry-after')?.trim()
  if (!raw) return undefined
  const seconds = Number(raw)
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined
}

const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) { resolve(); return }
  const onAbort = () => {
    clearTimeout(timer)
    resolve()
  }
  const timer = setTimeout(() => {
    signal?.removeEventListener?.('abort', onAbort)
    resolve()
  }, ms)
  timer.unref?.()
  signal?.addEventListener?.('abort', onAbort, { once: true })
})

// Text chunks: paragraphs/lines first, a hard cut at the limit otherwise.
const chunk = (text, limit) => {
  const chunks = []
  let rest = String(text)
  while (rest !== '') {
    if (rest.length <= limit) { chunks.push(rest); break }
    let at = limit
    const newline = rest.lastIndexOf('\n', at)
    if (newline > limit / 2) at = newline
    else {
      const space = rest.lastIndexOf(' ', at)
      if (space > limit / 2) at = space
    }
    // The limit and the cut are both UTF-16 offsets, so the cut can land between the two
    // halves of an astral character. WeChat then receives a lone surrogate and draws a
    // replacement character for each half; stepping back one unit keeps the pair whole in
    // the next chunk, the same way `chunkMarkdown` does it for the other platforms.
    const before = rest.charCodeAt(at - 1)
    if (at > 1 && before >= 0xd800 && before <= 0xdbff) at -= 1
    chunks.push(rest.slice(0, at))
    rest = rest.slice(at).replace(/^\s+/, '')
  }
  return chunks
}

// iLink has sent the same id as a string and as a number, and fills the field
// with 0 when a message quotes nothing: every form has to end up comparable.
const addId = (ids, value) => {
  if (value === undefined || value === null) return
  const id = String(value).trim()
  if (id === '' || id === '0') return
  if (!ids.includes(id)) ids.push(id)
}

// A reply quotes one earlier message. iLink names it at the top level and again
// inside a ref_msg item, under several fields, and repeats its text when it has
// it. The ids go in the protocol's order: the first one is the message itself,
// the rest only ever name the same message, and a caller matches them in turn.
const quotedOf = (msg) => {
  const ids = []
  let text = ''
  addId(ids, msg.referenced_msg_id)
  for (const item of Array.isArray(msg.item_list) ? msg.item_list : []) {
    const ref = item?.ref_msg
    if (ref === undefined || ref === null) continue
    addId(ids, ref.message_item?.msg_id)
    addId(ids, ref.msg_id)
    addId(ids, ref.referenced_msg_id)
    if (text === '') text = String(ref.message_item?.text_item?.text ?? '').trim()
  }
  if (ids.length === 0 && text === '') return undefined
  return { ids, text }
}

// The platform names the message it accepted in one of several places, and a
// quoted reply can use any of them: keep every name it gives. A malformed shape
// is ignored rather than thrown: the message has already been delivered, and a
// throw from here would read as a failed send and be retried.
const answerIds = (answer) => {
  const ids = []
  for (const holder of [answer, answer?.msg, answer?.data]) {
    if (holder === null || typeof holder !== 'object') continue
    for (const value of [holder.message_id, holder.msg_id, holder.msgid, holder.client_id]) addId(ids, value)
    const items = Array.isArray(holder) ? holder : Array.isArray(holder.item_list) ? holder.item_list : []
    for (const item of items) addId(ids, item?.msg_id)
  }
  return ids
}

// iLink only carries getupdates for an opened session: before msg/notifystart
// the server keeps answering {"errcode":-14,"errmsg":"session timeout"}.
async function notifyStart(env, baseUrl, token, signal) {
  const answer = await request(env, baseUrl, token, 'msg/notifystart', {}, 10_000, { signal })
  const code = answer?.errcode ?? answer?.ret
  if (code === undefined || Number(code) === 0) return
  const reason = Number(code) === SESSION_EXPIRED
    ? 'WeChat session expired; scan the QR code again'
    : `WeChat did not start the session (${code})`
  throw fail(reason, { permanent: true })
}

const raceSignal = (promise, signal) => {
  if (signal === undefined) return promise
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(signal.reason)
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(signal.aborted ? signal.reason : error)
      },
    )
  })
}

function networkErrorMessage(error) {
  // DOMException can have a numeric code of 0 even when its message is useful.
  const text = value => typeof value === 'string' ? value.trim() : ''
  let reason = text(error?.code) || text(error?.message) || text(error) || 'network error'
  // Fetch and the body stream can each wrap the socket error. Prefer the
  // first cause code, then the innermost message. Bound cyclic cause chains.
  for (let cause = error?.cause, depth = 1; cause && depth < 4; cause = cause.cause, depth += 1) {
    const code = text(cause.code)
    if (code) {
      reason = code
      break
    }
    reason = text(cause.message) || text(cause) || reason
  }
  // A failed media request can include its signed download URL in the message.
  return reason.replace(/https?:\/\/\S+/gi, '[hidden]')
}

const isAbortOrTimeout = (error, deadlineSignal, callerSignal) => {
  if (callerSignal?.aborted) return false
  if (deadlineSignal?.aborted) return true
  return error?.name === 'AbortError'
    || error?.name === 'TimeoutError'
    || error?.cause?.name === 'AbortError'
    || error?.cause?.name === 'TimeoutError'
    || /timed?\s*out|aborted/i.test(String(error?.message ?? ''))
}

async function readCappedText(response, limit, signal) {
  const declared = Number(response?.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    await discardBody(response)
    throw fail(`WeChat response exceeded ${limit} byte limit`, { overLimit: true })
  }
  // Real fetch Responses expose a ReadableStream body (or arrayBuffer for empty
  // bodies); reuse readCappedBytes so oversize streams are cancelled immediately
  // without buffering the whole payload. Minimal test stubs that only implement
  // text() or json() still enforce the byte cap and abort deadline.
  if ((response?.body && typeof response.body.getReader === 'function') || typeof response?.arrayBuffer === 'function') {
    const got = await raceSignal(readCappedBytes(response, limit), signal)
    if (signal?.aborted) throw signal.reason
    if (got.overLimit) {
      throw fail(`WeChat response exceeded ${limit} byte limit`, { overLimit: true })
    }
    return new TextDecoder().decode(got.bytes)
  }
  if (typeof response?.text === 'function') {
    const text = await raceSignal(response.text(), signal)
    if (signal?.aborted) throw signal.reason
    if (Buffer.byteLength(text, 'utf8') > limit) {
      throw fail(`WeChat response exceeded ${limit} byte limit`, { overLimit: true })
    }
    return text
  }
  if (typeof response?.json === 'function') {
    const value = await raceSignal(response.json(), signal)
    if (signal?.aborted) throw signal.reason
    const text = JSON.stringify(value ?? {})
    if (Buffer.byteLength(text, 'utf8') > limit) {
      throw fail(`WeChat response exceeded ${limit} byte limit`, { overLimit: true })
    }
    return text
  }
  return ''
}

async function request(env, baseUrl, token, endpoint, body, timeoutMs = POLL_TIMEOUT_MS, { requireJson = false, signal } = {}) {
  // Keep the deadline armed across BOTH headers and body consumption via
  // fetchWithDeadline, and cancel any unconsumed body in finally. A connection
  // that stops passes `signal` so in-flight long polls end immediately.
  const effectiveTimeoutMs = fetchTimeoutOf(env, timeoutMs)
  let headersReceived = false
  try {
    return await fetchWithDeadline(
      env.fetch,
      `${baseUrl}ilink/bot/${endpoint}`,
      {
        method: 'POST',
        headers: {
          ...clientHeaders(),
          'content-type': 'application/json',
          'X-WECHAT-UIN': randomUin(),
          ...(token ? { authorization: `Bearer ${token}`, AuthorizationType: 'ilink_bot_token' } : {}),
        },
        body: JSON.stringify({ ...body, base_info: baseInfo() }),
        // A compromised or malicious relay must never bounce host requests — the
        // long poll and getuploadurl alike — onto an internal or metadata address
        // with a redirect. Redirects are refused outright, exactly like the media
        // download and upload POST paths already do.
        redirect: 'error',
        ...(signal !== undefined ? { signal } : {}),
      },
      async (response, deadlineSignal) => {
        headersReceived = true
        if (response.status === 429) {
          const retryAfter = parseRetryAfter(response.headers)
          throw fail('WeChat rate limited the request', retryAfter !== undefined ? { retryAfter } : {})
        }
        if (response.status === 401 || response.status === 403) {
          throw fail('WeChat refused the token', { permanent: true })
        }
        if (!response.ok) {
          throw fail(`WeChat answered ${response.status}`)
        }
        let text
        try {
          text = await readCappedText(response, CONTROL_BODY_LIMIT, deadlineSignal)
        } catch (error) {
          if (error?.overLimit === true) {
            error.afterHeaders = true
            throw error
          }
          const timedOut = isAbortOrTimeout(error, deadlineSignal, signal)
          throw Object.assign(
            new Error(timedOut ? 'timeout' : networkErrorMessage(error), { cause: error }),
            { timeout: timedOut, afterHeaders: true },
          )
        }
        let parsed
        try { parsed = text === '' ? {} : JSON.parse(text) } catch { parsed = undefined }
        const json = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
        if (json?.ret === 429) {
          const retryAfter = parseRetryAfter(response.headers)
          throw fail('WeChat rate limited the request', retryAfter !== undefined ? { retryAfter } : {})
        }
        // A caller that reads fields from the answer (getupdates) needs a real JSON
        // object; anyone else keeps the old empty answer on a malformed body.
        if (json === undefined) {
          if (requireJson) throw fail('WeChat answered an unreadable response', { status: response.status })
          return {}
        }
        return json
      },
      effectiveTimeoutMs,
    )
  } catch (error) {
    if (headersReceived) throw error
    const timedOut = isAbortOrTimeout(error, undefined, signal)
    // fetch reports "fetch failed" and hides ENOTFOUND, ECONNRESET and the like in
    // cause; surface it in the message and keep the chain for diagnosis.
    throw Object.assign(new Error(timedOut ? 'timeout' : networkErrorMessage(error), { cause: error }), { timeout: timedOut })
  }
}

// Inbound media: the CDN URL plus an optional AES-128 key (ECB, PKCS7), carried
// either as strict base64-encoded 32-char hex / 16-byte raw key on `media.aes_key`,
// or as plain 32-char hex on the item's `aeskey`.
const STRICT_B64 = /^[A-Za-z0-9+/]+={0,2}$/
function parseWeixinAesKeys(rawKey, fallbackHex) {
  const keys = []
  const seen = new Set()
  const add = (buf) => {
    const id = buf.toString('hex')
    if (seen.has(id)) return
    seen.add(id)
    keys.push(buf)
  }
  const candidates = [rawKey, fallbackHex].filter(value => typeof value === 'string' && value.trim() !== '')
  for (const raw of candidates) {
    const trimmed = raw.trim()
    if (/^[0-9a-f]{32}$/i.test(trimmed)) { add(Buffer.from(trimmed, 'hex')); continue }
    if (trimmed.length % 4 !== 0 || !STRICT_B64.test(trimmed)) continue
    const decoded = Buffer.from(trimmed, 'base64')
    if (decoded.length === 16) { add(decoded); continue }
    const text = decoded.toString('utf8').trim()
    if (/^[0-9a-f]{32}$/i.test(text)) add(Buffer.from(text, 'hex'))
  }
  return keys
}

const cdnBase = env => String(env.config?.cdn ?? CDN_BASE).replace(/\/+$/, '')

// Inbound media carries server-supplied URLs, so the download is an outbound
// request the relay can aim anywhere. Before fetching, the URL must pass the
// same host trust rule as the upload target — a known Tencent CDN host or an
// explicitly configured relay/CDN origin — with no userinfo, and redirects
// are refused outright so a trusted host cannot bounce the fetch onto an
// internal or metadata endpoint. `trustBases` adds the connection's own
// scanned base URL so self-hosted relays keep working without `config.api`.
async function downloadMedia(media, fallbackHex, limit, env, signal, trustBases) {
  let url = String(media.full_url ?? media.url ?? '').trim()
  const encryptedCdn = url === '' && Boolean(media.encrypt_query_param)
  if (encryptedCdn) {
    url = `${cdnBase(env)}/download?encrypted_query_param=${encodeURIComponent(String(media.encrypt_query_param))}`
  }
  if (!isHttpUrl(url)) return undefined
  const parsed = new URL(url)
  if (!trustedMediaUrl(parsed, trustBases ?? [env.config?.cdn, env.config?.api])) {
    env.log?.warn?.('ds-bot im: weixin media from untrusted host %s, skipped', parsed.hostname)
    return undefined
  }
  const keySpecified = (typeof media.aes_key === 'string' && media.aes_key.trim() !== '')
    || (typeof fallbackHex === 'string' && fallbackHex.trim() !== '')
  const keys = parseWeixinAesKeys(media.aes_key, fallbackHex)
  if ((encryptedCdn || keySpecified) && keys.length === 0) {
    env.log?.warn?.('ds-bot im: weixin media missing valid AES key, skipped')
    return undefined
  }
  let headersReceived = false
  let got
  try {
    got = await fetchWithDeadline(
      env.fetch,
      parsed,
      { redirect: 'error', ...(signal !== undefined ? { signal } : {}) },
      async (response, deadlineSignal) => {
        headersReceived = true
        if (!response.ok) {
          // 4xx means this copy of the media is gone for good; 429/5xx can succeed on
          // a retry, so they fail the batch instead of stripping the media.
          if (response.status === 429 || response.status >= 500) {
            throw Object.assign(new Error(`weixin media download answered ${response.status}`), { status: response.status, transientMedia: true })
          }
          env.log?.warn?.('ds-bot im: weixin media download answered %s', response.status)
          return undefined
        }
        try {
          const result = await raceSignal(readCappedBytes(response, limit), deadlineSignal)
          if (deadlineSignal.aborted) throw deadlineSignal.reason
          return result
        } catch (error) {
          if (signal?.aborted) throw error
          throw Object.assign(new Error(`weixin media download broke off: ${networkErrorMessage(error)}`), { cause: error, transientMedia: true })
        }
      },
      fetchTimeoutOf(env, MEDIA_TIMEOUT_MS),
    )
  } catch (error) {
    if (headersReceived) throw error
    if (signal?.aborted) throw error
    // Redirects are refused outright by policy: a redirect refusal is not a
    // transient failure — retrying can never succeed — so the media is dropped
    // permanently instead of looping the batch forever.
    if (/redirect/i.test(String(error?.cause?.message ?? error?.message ?? ''))) {
      throw Object.assign(new Error('redirect refused', { cause: error }), { permanent: true })
    }
    // A network failure fetching media is transient: the same URL works once
    // the network recovers, so the batch must hold the cursor and retry rather
    // than deliver the message permanently stripped of its media.
    throw Object.assign(new Error(`weixin media download failed: ${networkErrorMessage(error)}`), { cause: error, transientMedia: true })
  }
  if (got === undefined) return undefined
  if (got.overLimit) {
    env.log?.warn?.('ds-bot im: weixin media over %d byte cap, skipped', limit)
    return undefined
  }
  if (got.bytes === undefined || got.bytes.length === 0) return undefined
  if (keys.length === 0) return got.bytes
  for (const key of keys) {
    try {
      const decipher = createDecipheriv('aes-128-ecb', key, null)
      return Buffer.concat([decipher.update(got.bytes), decipher.final()])
    } catch { /* try next candidate key */ }
  }
  env.log?.warn?.('ds-bot im: weixin media decrypt failed, skipped')
  return undefined
}
