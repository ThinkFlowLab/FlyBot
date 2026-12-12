// Phone link: the computer's end of the DS Bot phone app. A paired phone calls the same
// api/bot endpoints as this window, end to end encrypted through a Relay Server that only
// forwards (link/). The computer only connects out, so it needs no open port.
//
// phone.json keeps this computer's identity key, its Server token and the paired phones.
// Only the dsh that owns the team runs the link: two would push each other off the Server.
import { randomBytes } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { chmodSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { hostname } from 'node:os'
import { join } from 'node:path'
import {
  DeviceRegistry,
  DirectHostLink,
  HostLink,
  LINK_PATH,
  deviceIdFor,
  generateKeyPair,
  isPublicIpAddress,
  isUrgentNoticeKind,
  isValidPushEndpoint,
  pairingUri,
  randomToken,
  sealPushEnvelope,
  withBinary,
} from '../../link.js'
import {
  DEFAULT_DIRECT_PORT,
  DEFAULT_SSH_PORT,
  DEFAULT_SSH_REMOTE_PORT,
  DEFAULT_TAILSCALE_SERVE_PORT,
  SshTunnelBridge,
  TailscaleServeBridge,
  buildSshCommands,
  extractSshHostname,
  isOwnLoopbackTarget,
  normalizePort,
  normalizeWsServerUrl,
  probeSsh,
  probeTailscale,
  testRelayServer,
  validateIdentityFile,
  validateSshTarget,
} from './phone-transports.js'
import { replaceFileSync, syncDirRequiredSync, syncDirSync, writeFileFlushedSync } from './files.js'
import { BROWSER_ALLOWED } from '../shared/browser-endpoints.js'
import {
  DEFAULT_CLOUD_AUTH_ISSUER,
  canSendCloudTokenToRelay,
  isOfficialRelayUrl,
  isRelayTrustedForIssuer,
  normalizeStrictIssuer,
  relayAuthInfoUrl,
} from '../shared/cloud-auth-issuer.js'
import { computerOnlyError, unclassifiedRemoteError } from '../shared/remote-endpoints.js'

const RAW_BYTES = Symbol.for('dsbot.host.rawBytes')

const FILE = 'phone.json'
const PHONE_MODES = new Set(['official', 'custom-relay', 'tailscale', 'ssh'])
const AUTH_INFO_CACHE_MS = 30_000
const AUTH_INFO_TIMEOUT_MS = 5_000
const STREAM_COALESCE_MS = 50
const STREAM_COALESCE_MAX_CHARS = 4096
const MAX_PUSH_QUEUE = 16
const PUSH_TIMEOUT_MS = 5_000
const PUSH_TEXT_MAX_BYTES = 600
const PUSH_NAME_MAX_BYTES = 120
const PUSH_HOST_MAX_BYTES = 80
export const DEFAULT_SERVER = `wss://relay.dsbot.app${LINK_PATH}`
export { BROWSER_ALLOWED, canSendCloudTokenToRelay, isRelayTrustedForIssuer, relayAuthInfoUrl }

async function fetchIssuerTrustedRelays(authIssuer, { fetchFn = fetch, cache, now = () => Date.now() } = {}) {
  const key = `trusted:${authIssuer}`
  if (cache) {
    const cached = cache.get(key)
    if (cached && now() - cached.at < AUTH_INFO_CACHE_MS) return cached.relays
  }
  try {
    const res = await fetchFn(`${authIssuer}/v1/providers`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(AUTH_INFO_TIMEOUT_MS),
    })
    if (res.ok) {
      const json = await res.json().catch(() => null)
      const relays = Array.isArray(json?.trustedRelays)
        ? json.trustedRelays.map(entry => normalizeStrictIssuer(entry)).filter(Boolean)
        : []
      cache?.set(key, { at: now(), relays })
      return relays
    }
  } catch { /* fail closed: no extra trusted relays */ }
  return []
}

export async function resolveRelayCloudIssuer(rawUrl, { fetchFn = fetch, bypassCache = false, cache, now = () => Date.now(), sessionIssuer } = {}) {
  const infoUrl = relayAuthInfoUrl(rawUrl)
  if (!infoUrl) return null
  const normalizedSession = sessionIssuer !== undefined ? normalizeStrictIssuer(sessionIssuer) : null
  if (sessionIssuer !== undefined && normalizedSession === null) return null
  const cacheKey = normalizedSession ? `${infoUrl}|${normalizedSession}` : infoUrl
  if (!bypassCache && cache) {
    const cached = cache.get(cacheKey)
    if (cached && now() - cached.at < AUTH_INFO_CACHE_MS) return cached.issuer
  }
  try {
    const res = await fetchFn(infoUrl, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(AUTH_INFO_TIMEOUT_MS),
    })
    if (res.ok) {
      const json = await res.json().catch(() => null)
      const mode = json?.authMode === 'required' || json?.authMode === 'optional' ? json.authMode : 'off'
      const advertisedIssuer = mode === 'off' ? null : normalizeStrictIssuer(json?.authIssuer)
      let trustedIssuer = null
      if (advertisedIssuer !== null && (normalizedSession === null || advertisedIssuer === normalizedSession)) {
        if (isRelayTrustedForIssuer(rawUrl, advertisedIssuer)) {
          trustedIssuer = advertisedIssuer
        } else {
          // Relay claims an issuer on a different origin/host: verify directly with the
          // authoritative issuer's /v1/providers trustedRelays list before trusting it.
          const relays = await fetchIssuerTrustedRelays(advertisedIssuer, { fetchFn, cache, now })
          if (isRelayTrustedForIssuer(rawUrl, advertisedIssuer, relays)) {
            trustedIssuer = advertisedIssuer
          }
        }
      }
      cache?.set(cacheKey, { at: now(), issuer: trustedIssuer })
      return trustedIssuer
    }
    if (res.status === 404 || res.status === 405) {
      await res.body?.cancel?.().catch(() => {})
      const fallback = isOfficialRelayUrl(rawUrl) && (normalizedSession === null || normalizedSession === DEFAULT_CLOUD_AUTH_ISSUER)
        ? DEFAULT_CLOUD_AUTH_ISSUER
        : null
      cache?.set(cacheKey, { at: now(), issuer: fallback })
      return fallback
    }
  } catch { /* fall through to fail-closed / official-relay fallback */ }
  if (isOfficialRelayUrl(rawUrl) && (normalizedSession === null || normalizedSession === DEFAULT_CLOUD_AUTH_ISSUER)) {
    return DEFAULT_CLOUD_AUTH_ISSUER
  }
  return null
}

function trimUtf8(value, maxBytes) {
  const str = String(value ?? '')
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str
  let out = ''
  let used = 0
  for (const ch of str) {
    const bytes = Buffer.byteLength(ch, 'utf8')
    if (used + bytes > maxBytes) break
    out += ch
    used += bytes
  }
  return out
}

export async function resolveVerifiedPushAddresses(hostname, lookupFn = dnsLookup) {
  const entries = await lookupFn(hostname, { all: true, verbatim: true })
  if (!Array.isArray(entries) || entries.length === 0) return []
  if (!entries.every(entry => isPublicIpAddress(entry.address))) {
    throw new Error('Push endpoint resolved to a non-public address')
  }
  return entries.map(({ address, family }) => ({ address, family }))
}

async function postUnifiedPush(endpoint, bodyText, urgency, signal, allowLoopbackHttp, lookupFn = dnsLookup) {
  if (!isValidPushEndpoint(endpoint, { allowLoopbackHttp })) return { status: 0 }
  const parsed = new URL(endpoint)
  const isLoopbackTest = allowLoopbackHttp && parsed.protocol === 'http:'
  const hostBare = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname
  let resolvedList
  if (isLoopbackTest) {
    resolvedList = [{ address: hostBare === 'localhost' ? '127.0.0.1' : hostBare, family: hostBare.includes(':') ? 6 : 4 }]
  } else {
    resolvedList = await resolveVerifiedPushAddresses(hostBare, lookupFn)
    if (resolvedList.length === 0) return { status: 0 }
  }

  const body = Buffer.from(bodyText, 'utf8')
  const transport = parsed.protocol === 'https:' ? httpsRequest : httpRequest
  const combined = AbortSignal.any([signal, AbortSignal.timeout(PUSH_TIMEOUT_MS)])
  return new Promise((resolve, reject) => {
    if (combined.aborted) { reject(new Error('Push aborted')); return }
    const req = transport(parsed, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(body.byteLength),
        ttl: '86400',
        urgency,
      },
      // Return every verified public IP when Node requests `{ all: true }` so Happy Eyeballs
      // can fall back from IPv6 to IPv4 on dual-stack hosts without risking DNS rebinding.
      lookup: (_host, opts, cb) => {
        if (typeof opts === 'function') { opts(null, resolvedList[0].address, resolvedList[0].family); return }
        if (opts && opts.all) { cb(null, resolvedList.map(entry => ({ ...entry }))); return }
        cb(null, resolvedList[0].address, resolvedList[0].family)
      },
    }, (res) => {
      const status = res.statusCode ?? 0
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        resolve({ status })
      }
      res.resume()
      res.once('end', done)
      res.once('close', done)
      res.once('error', done)
    })
    const onAbort = () => { req.destroy(new Error('Push aborted')) }
    combined.addEventListener('abort', onAbort, { once: true })
    req.once('close', () => combined.removeEventListener('abort', onAbort))
    req.once('error', reject)
    req.end(body)
  })
}

export function remoteAccessError(device, endpoint) {
  if (device === undefined) return { code: 'bot/refused', message: 'This device is not paired', details: {} }
  // Pairing, Session logs and external API tokens had their own messages before the
  // classification moved into shared/remote-endpoints.js; browsers keep seeing them.
  if (endpoint.startsWith('phone-') || endpoint.startsWith('session-') || endpoint.startsWith('api-')) return computerOnlyError(endpoint)
  if (device.kind !== 'phone' && !BROWSER_ALLOWED.has(endpoint)) {
    return { code: 'bot/refused', message: 'Not available from a browser. Use the phone app or the computer.', details: {} }
  }
  return computerOnlyError(endpoint) ?? unclassifiedRemoteError(endpoint)
}

// A browser may not open DSH Agent chats, so it may not read their media or answer their approvals either.
const AGENT_MEDIA = new Set(['image', 'file-download', 'markdown-image'])
const BROWSER_DENIED = { code: 'bot/refused', message: 'Not available from a browser. Use the phone app or the computer.', details: {} }
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

export function remoteState(state, { browser = false } = {}) {
  if (!state || typeof state !== 'object') return state
  let next = state
  if (Object.hasOwn(next, 'userQuestions') || Object.hasOwn(next, 'sessionQueues') || Object.hasOwn(next, 'cloudAuth')) {
    next = { ...next }
    delete next.userQuestions
    delete next.sessionQueues
    delete next.cloudAuth
  }
  if (next.phone && typeof next.phone === 'object') {
    const phone = { ...next.phone }
    delete phone.pairing
    delete phone.customServer
    delete phone.ssh
    delete phone.probe
    delete phone.tailscale
    delete phone.listening
    next = { ...next, phone }
  }
  if (Array.isArray(next.work?.approvals)) {
    let changed = false
    const approvals = []
    for (const entry of next.work.approvals) {
      if (browser && entry?.botId === undefined) {
        changed = true
        continue
      }
      if (entry && Object.hasOwn(entry, 'alwaysAllow')) {
        const { alwaysAllow: _, ...rest } = entry
        approvals.push(rest)
        changed = true
      } else {
        approvals.push(entry)
      }
    }
    if (changed) {
      next = { ...next, work: { ...next.work, approvals } }
    }
  }
  return next
}

function remoteFolders(value) {
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, 'data')) return value
  const copy = { ...value }
  delete copy.data
  return copy
}

export function phoneRoutes(rt) {
  const forward = (endpoint) => ({
    readOnly: endpoint === 'phone-probe' || endpoint === 'phone-test',
    handler: async ({ body }) => await rt.phoneEndpoint(endpoint, body),
  })
  return {
    'phone-set': forward('phone-set'),
    'phone-pair': forward('phone-pair'),
    'phone-pair-cancel': forward('phone-pair-cancel'),
    'phone-remove': forward('phone-remove'),
    'phone-probe': forward('phone-probe'),
    'phone-test': forward('phone-test'),
  }
}

export function install(rt, {
  fetchFn,
  probeTailscaleFn,
  probeSshFn,
  execFileFn,
  spawnFn,
  sshReadyGraceMs,
} = {}) {
  const path = join(rt.home, FILE)
  let data
  let registry
  let link = null
  let serveBridge = null
  let sshBridge = null
  let feedUntap = null
  let activeKey = null
  let runGen = 0
  let stopTail = Promise.resolve()
  let directRetryTimer = null
  let directRetryDelayMs = 5_000
  let transportStatus = null
  let transportError
  let serve = null
  let pairing = null
  let blocked
  let readyCount = 0
  let probeSnapshot = null
  let probeInFlight = null
  const pushQueues = new Map()
  const pushDraining = new Set()
  let pushAbort = new AbortController()
  // In-memory version of each device's push registration, deviceId → { version, endpoint }.
  // A push delivery to a rotated-away endpoint can finish after the phone registered its
  // new one, so a 404/410 only evicts when the live registration still is the version the
  // request went out with. Kept out of phone.json: a registration loaded from disk lazily
  // gets the next version on first use, which is fine because nothing older is in flight.
  const pushRegistrations = new Map()
  let pushVersionCounter = 0

  const pushVersionFor = (device) => {
    const known = pushRegistrations.get(device.deviceId)
    if (known !== undefined && known.endpoint === device.push.endpoint) return known
    const fresh = { version: ++pushVersionCounter, endpoint: device.push.endpoint }
    pushRegistrations.set(device.deviceId, fresh)
    return fresh
  }

  const hasPushDevices = () => registry?.list().some(entry => entry.kind === 'phone' && entry.push !== undefined) === true

  const clearPushQueue = (deviceId) => {
    pushQueues.delete(deviceId)
  }

  const deliverPush = async (device, notice, urgency, signal) => {
    const registration = device.push
    const sentWith = registration === undefined ? undefined : pushVersionFor(device)
    const hostIdentity = identity()
    const boot = rt.noticeCursor?.()?.boot
    const compactNotice = {
      ...notice,
      name: trimUtf8(notice.name, PUSH_NAME_MAX_BYTES),
      text: trimUtf8(notice.text, PUSH_TEXT_MAX_BYTES),
      ...(notice.title !== undefined ? { title: trimUtf8(notice.title, PUSH_NAME_MAX_BYTES) } : {}),
    }
    const envelope = sealPushEnvelope(hostIdentity.privateKey, hostIdentity.publicKey, device.identityKey, {
      hostName: trimUtf8(hostname(), PUSH_HOST_MAX_BYTES),
      ...(typeof boot === 'string' ? { boot } : {}),
      notice: compactNotice,
    })
    if (registration?.kind === 'unifiedpush') {
      const bodyText = JSON.stringify(envelope)
      let status = 0
      if (typeof rt.pushFetch === 'function') {
        const response = await rt.pushFetch(registration.endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ttl: '86400', urgency },
          body: bodyText,
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(PUSH_TIMEOUT_MS)]),
        })
        status = response.status
        await response.body?.cancel?.().catch(() => {})
      } else {
        const res = await postUnifiedPush(
          registration.endpoint,
          bodyText,
          urgency,
          signal,
          rt.pushAllowLoopbackHttp === true,
          rt.pushLookup ?? dnsLookup,
        )
        status = res.status
      }
      if (status === 404 || status === 410) {
        // The endpoint answered Gone, but this delivery may have started before the phone
        // rotated or dropped its subscription: a newer registration must survive the late
        // answer. Evict only when the live registration still is the version and endpoint
        // this request went out with, and leave the queue alone when it is not.
        const current = registry?.list().find(entry => entry.deviceId === device.deviceId)
        const live = current?.push === undefined ? undefined : pushRegistrations.get(device.deviceId)
        if (live !== undefined && live.version === sentWith.version && live.endpoint === sentWith.endpoint && current.push.endpoint === sentWith.endpoint) {
          registry?.setPush(device.deviceId, undefined)
          pushRegistrations.delete(device.deviceId)
          clearPushQueue(device.deviceId)
          reconcileFeed()
        }
      }
    }
  }

  const drainPushQueue = (deviceId) => {
    if (pushDraining.has(deviceId)) return
    pushDraining.add(deviceId)
    void (async () => {
      try {
        while (true) {
          const queue = pushQueues.get(deviceId)
          if (!queue || queue.length === 0) {
            pushQueues.delete(deviceId)
            return
          }
          const item = queue.shift()
          const current = registry?.list().find(entry => entry.deviceId === deviceId)
          if (current?.push === undefined || link === null) {
            pushQueues.delete(deviceId)
            return
          }
          const connectedNow = new Set(link.connectedDevices())
          if (connectedNow.has(deviceId)) continue
          try {
            await deliverPush(current, item.notice, item.urgency, pushAbort.signal)
          } catch {
            /* offline push is best-effort; notices endpoint catches up on reconnect */
          }
        }
      } finally {
        pushDraining.delete(deviceId)
      }
    })()
  }

  const enqueueOfflinePushes = (notice) => {
    if (link === null || notice === null || typeof notice !== 'object') return
    const connectedNow = new Set(link.connectedDevices())
    const urgency = isUrgentNoticeKind(notice.kind) ? 'high' : 'normal'
    for (const device of registry?.list() ?? []) {
      if (device.kind !== 'phone' || device.push === undefined || connectedNow.has(device.deviceId)) continue
      let queue = pushQueues.get(device.deviceId)
      if (queue === undefined) {
        queue = []
        pushQueues.set(device.deviceId, queue)
      }
      if (queue.length >= MAX_PUSH_QUEUE) {
        const dropIndex = queue.findIndex(entry => entry.urgency !== 'high')
        queue.splice(dropIndex >= 0 ? dropIndex : 0, 1)
      }
      queue.push({ notice, urgency })
      drainPushQueue(device.deviceId)
    }
  }

  const streamBuffers = new Map()
  let streamFlushTimer = null
  const clearStreamBuffers = () => {
    if (streamFlushTimer !== null) {
      clearTimeout(streamFlushTimer)
      streamFlushTimer = null
    }
    streamBuffers.clear()
  }
  const flushStreamKey = (running, key) => {
    const entry = streamBuffers.get(key)
    if (entry === undefined) return
    streamBuffers.delete(key)
    if (streamBuffers.size === 0 && streamFlushTimer !== null) {
      clearTimeout(streamFlushTimer)
      streamFlushTimer = null
    }
    if (link === running && readyCount > 0) running.emit('stream', entry)
  }
  const flushAllStreams = (running) => {
    if (streamFlushTimer !== null) {
      clearTimeout(streamFlushTimer)
      streamFlushTimer = null
    }
    if (streamBuffers.size === 0) return
    const pending = [...streamBuffers.values()]
    streamBuffers.clear()
    if (link !== running || readyCount <= 0) return
    for (const entry of pending) running.emit('stream', entry)
  }

  // Forwards one feed event to the connected devices. Live rapid stream deltas are
  // coalesced per attempt (see the flush helpers above); replayed frames bypass the
  // buffers because they carry the accumulated text as one snapshot, and buffering
  // them behind live deltas would corrupt the rebuild.
  const forwardFeedEvent = (running, event, payload, { coalesce = true } = {}) => {
    if (event === 'terminal' || event === 'terminal-exit' || event === 'jobs' || event === 'workspace-changed') return
    if (readyCount > 0) {
      if (coalesce && event === 'stream'
        && payload !== null
        && typeof payload === 'object'
        && payload.phase === undefined
        && typeof payload.text === 'string'
        && typeof payload.sessionId === 'string'
        && typeof payload.attemptId === 'string') {
        const key = `${payload.sessionId}\0${payload.attemptId}`
        const existing = streamBuffers.get(key)
        if (existing !== undefined) {
          existing.text += payload.text
          if (existing.text.length >= STREAM_COALESCE_MAX_CHARS) flushStreamKey(running, key)
        } else {
          streamBuffers.set(key, { ...payload })
          if (payload.text.length >= STREAM_COALESCE_MAX_CHARS) {
            flushStreamKey(running, key)
          } else if (streamFlushTimer === null) {
            streamFlushTimer = setTimeout(() => flushAllStreams(running), STREAM_COALESCE_MS)
            streamFlushTimer.unref?.()
          }
        }
      } else {
        if (coalesce && event === 'stream' && payload && typeof payload.sessionId === 'string' && typeof payload.attemptId === 'string') {
          flushStreamKey(running, `${payload.sessionId}\0${payload.attemptId}`)
        } else if (coalesce && (event === 'message' || event === 'room')) {
          flushAllStreams(running)
        }
        if (event === 'live') {
          running.emit(event, remoteState(payload, { browser: true }), (targetDeviceId) => {
            const target = registry.list().find(entry => entry.deviceId === targetDeviceId)
            return remoteState(payload, { browser: target?.kind !== 'phone' })
          })
        } else {
          running.emit(event, payload)
        }
      }
    }
    if (event === 'notice') enqueueOfflinePushes(payload)
  }

  const reconcileFeed = (replay = false) => {
    const running = link
    const wantFeed = running !== null && (readyCount > 0 || hasPushDevices())
    if (wantFeed && feedUntap === null) {
      feedUntap = rt.feedTap((event, payload) => forwardFeedEvent(running, event, payload))
    } else if (!wantFeed && feedUntap !== null) {
      clearStreamBuffers()
      feedUntap()
      feedUntap = null
    }
    // A device that (re)connects mid-turn missed the stream frames already published.
    // Replaying the feed opening re-sends the accumulated reply text to every connected
    // device; the ones already tracking it rebuild the same text, the newcomer catches up.
    // Pending coalesced live deltas flush first and the replay bypasses the buffers:
    // its `start` frame resets the client's accumulation and its text frame carries the
    // full snapshot, so a buffered partial delta must never land after it.
    if (replay && running !== null && readyCount > 0 && typeof rt.replayFeed === 'function') {
      flushAllStreams(running)
      rt.replayFeed((event, payload) => forwardFeedEvent(running, event, payload, { coalesce: false }))
    }
  }

  const read = () => {
    if (data !== undefined) return data
    try { data = JSON.parse(readFileSync(path, 'utf8')) } catch { data = {} }
    if (!Array.isArray(data.devices)) data.devices = []
    registry = new DeviceRegistry(data.devices, (devices) => { data.devices = devices; write() })
    return data
  }
  // Revocations whose disk write failed stay owed: the device is already out of
  // the in-memory registry (and its tunnel is dropped) but the pre-failure
  // phone.json still carries it, so a restart would re-pair it. The endpoint
  // can retry the persistence of exactly these ids, and any successful write —
  // of any change — persists the same memory state and clears the debt. The
  // entry keeps a snapshot of the revoked device so the device list can keep
  // showing it (disconnected) while the revocation is unproven: revocation is
  // retryable exactly as long as the user can still see and remove the device.
  const unpersistedRevocations = new Map()
  // The write running inside a revocation is a security-critical durability
  // barrier, not an ordinary flush: a power loss before the rename's entry is
  // proven durable can bring back the pre-revocation phone.json and RE-GRANT
  // access to the revoked device. Ordinary configuration or pairing writes
  // stay lenient (the change is the truth on disk the moment the atomic
  // rename lands; only its power-loss window is unproven), but a write that
  // carries a revocation must surface an unproven flush as a failure so the
  // revocation stays visible and retryable instead of looking done.
  let revokingWrite = false
  const write = () => {
    mkdirSync(rt.home, { recursive: true })
    // Unique random suffix: a leftover temp from a dead process is never
    // truncated/reused, so the 0600 create-mode always applies to a freshly
    // created file.
    const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      // Flushed before the rename publishes it: after a crash or power loss, a
      // renamed phone.json whose bytes never reached the disk can come back empty,
      // and an empty file reads as an unconfigured link that silently forgets every
      // paired phone (#2238).
      writeFileFlushedSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
      chmodSync(temp, 0o600)
      replaceFileSync(temp, path)
    } catch (error) {
      try { rmSync(temp, { force: true }) } catch {}
      throw error
    }
    // The rename is already published, so a directory-fsync failure can never
    // un-publish it: it only means the new pairing/revocation may reappear or
    // vanish after a power loss before the next write flushes the directory.
    // The owed revocations settle ONLY behind the proven flush — never behind
    // the rename alone: a power loss inside that window resurrects the
    // pre-revocation phone.json and re-grants the revoked device access, so
    // the revocation must stay visible and retryable until the directory
    // itself is proven flushed.
    if (revokingWrite) {
      // The write carrying a revocation is a strict durability barrier: it
      // throws on POSIX when the flush fails or cannot even be attempted
      // (EINVAL), and Windows degrades to the documented no-op. The caller
      // keeps the revocation in effect (disconnected, blocked) and records
      // the owed persistence while surfacing the retryable failure — success
      // is only ever reported behind the flush that genuinely ran.
      syncDirRequiredSync(rt.home)
      unpersistedRevocations.clear()
      return
    }
    try {
      // An ordinary write stays lenient — the change is already the truth on
      // disk and throwing here would report a failure for a write that is
      // already published — but it still settles owed revocations only when
      // its flush genuinely ran: the published memory state and the durable
      // memory state are only the same thing behind the proven barrier.
      const proven = syncDirSync(rt.home)
      if (proven === true || process.platform === 'win32') unpersistedRevocations.clear()
    } catch (error) {
      rt.warn?.('ds-bot: phone.json is written but its directory could not be flushed, so a power loss before the next write may lose this change: %s', error)
    }
  }
  const effectiveMode = () => {
    if (PHONE_MODES.has(data.mode)) return data.mode
    return data.server && data.server !== DEFAULT_SERVER ? 'custom-relay' : 'official'
  }
  const tailscaleConfig = () => {
    const ts = data.tailscale && typeof data.tailscale === 'object' ? data.tailscale : {}
    return {
      useServe: ts.useServe !== false,
      servePort: Number.isInteger(ts.servePort) ? ts.servePort : DEFAULT_TAILSCALE_SERVE_PORT,
      localPort: Number.isInteger(ts.localPort) ? ts.localPort : DEFAULT_DIRECT_PORT,
      publicUrl: typeof ts.publicUrl === 'string' ? ts.publicUrl : '',
    }
  }
  const sshConfig = () => {
    const cfg = data.ssh && typeof data.ssh === 'object' ? data.ssh : {}
    return {
      managed: cfg.managed === true,
      target: typeof cfg.target === 'string' ? cfg.target : '',
      sshPort: Number.isInteger(cfg.sshPort) ? cfg.sshPort : DEFAULT_SSH_PORT,
      identityFile: typeof cfg.identityFile === 'string' ? cfg.identityFile : '',
      remoteBind: cfg.remoteBind === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1',
      remotePort: Number.isInteger(cfg.remotePort) ? cfg.remotePort : DEFAULT_SSH_REMOTE_PORT,
      localPort: Number.isInteger(cfg.localPort) ? cfg.localPort : DEFAULT_DIRECT_PORT,
      publicUrl: typeof cfg.publicUrl === 'string' ? cfg.publicUrl : '',
    }
  }
  const serverUrl = () => {
    const mode = effectiveMode()
    if (mode === 'official') return DEFAULT_SERVER
    if (mode === 'custom-relay') return data.server || ''
    if (mode === 'tailscale') {
      const ts = tailscaleConfig()
      if (ts.publicUrl) return ts.publicUrl
      const detected = probeSnapshot?.tailscale
      if (ts.useServe && detected?.dnsName) {
        return ts.servePort === 443
          ? `wss://${detected.dnsName}${LINK_PATH}`
          : `wss://${detected.dnsName}:${ts.servePort}${LINK_PATH}`
      }
      if (!ts.useServe && detected?.ip) {
        const port = link?.listeningPort ?? ts.localPort
        return `ws://${detected.ip}:${port}${LINK_PATH}`
      }
      return ''
    }
    if (mode === 'ssh') {
      const ssh = sshConfig()
      if (ssh.publicUrl) return ssh.publicUrl
      if (ssh.managed) {
        if (ssh.remoteBind === '0.0.0.0') {
          const host = extractSshHostname(ssh.target)
          return host ? `ws://${host}:${ssh.remotePort}${LINK_PATH}` : ''
        }
        // Loopback reverse tunnel requires a TLS reverse proxy (or explicit publicUrl)
        // to be reachable from a phone; avoid generating an unreachable 127.0.0.1 QR code.
        return ''
      }
      const port = link?.listeningPort ?? ssh.localPort
      return `ws://127.0.0.1:${port}${LINK_PATH}`
    }
    return DEFAULT_SERVER
  }
  const runProbe = async () => {
    if (probeInFlight !== null) return probeInFlight
    probeInFlight = (async () => {
      const [tailscale, ssh] = await Promise.all([
        (probeTailscaleFn ?? probeTailscale)(execFileFn ? { execFileFn } : undefined),
        (probeSshFn ?? probeSsh)(execFileFn ? { execFileFn } : undefined),
      ])
      probeSnapshot = { tailscale, ssh, checkedAt: Date.now() }
      return probeSnapshot
    })().finally(() => {
      probeInFlight = null
    })
    return probeInFlight
  }
  const configKey = () => {
    const mode = effectiveMode()
    if (mode === 'official') return `official:${DEFAULT_SERVER}`
    if (mode === 'custom-relay') return `custom-relay:${data.server || ''}`
    if (mode === 'tailscale') {
      const ts = tailscaleConfig()
      return `tailscale:${ts.useServe ? 'serve' : 'ip'}:${ts.servePort}:${ts.localPort}:${ts.publicUrl}`
    }
    if (mode === 'ssh') {
      const ssh = sshConfig()
      return `ssh:${ssh.managed ? 'managed' : 'manual'}:${ssh.target}:${ssh.sshPort}:${ssh.identityFile}:${ssh.remoteBind}:${ssh.remotePort}:${ssh.localPort}:${ssh.publicUrl}`
    }
    return 'official'
  }
  const identity = () => {
    const keys = data.identity
    try {
      if (keys && deviceIdFor(keys.publicKey) === keys.deviceId && typeof keys.privateKey === 'string' && typeof data.accessToken === 'string') return keys
    } catch { /* a broken key is made again */ }
    const fresh = generateKeyPair()
    data.identity = { deviceId: deviceIdFor(fresh.publicKey), ...fresh }
    data.accessToken = randomToken()
    data.devices = []
    registry = new DeviceRegistry([], (devices) => { data.devices = devices; write() })
    write()
    return data.identity
  }

  // A phone may call every endpoint but these: pairing stays on the computer.
  // When the call carries `state` (the payload the phone would send `state`) and
  // it moved the team, the reply carries the new state too — one round trip
  // through the relay instead of waiting for the revision event and a read.
  const agentApprovalDenied = (endpoint, payload) => {
    if (endpoint !== 'approval-answer') return false
    const id = String(payload?.id ?? '')
    if (id === '') return false
    const entry = rt.approvalById?.(id) ?? rt.approvalsView?.()?.find(item => item.id === id)
    return entry !== undefined && (entry.botId === undefined || rt.agentOf?.(entry.sessionId) !== undefined || rt.agentOf?.(entry.ownerSessionId) !== undefined)
  }
  const hasParentArg = payload => payload?.parent !== undefined && payload?.parent !== null && String(payload.parent).trim() !== ''
  const agentAccessError = (device, endpoint, payload) => {
    if (endpoint === 'approval-answer' && payload?.choice === 'always') {
      return { code: 'bot/refused', message: 'Always allow is available on the computer', details: {} }
    }
    if (endpoint === 'computer-app-answer' && payload?.answer === 'full') {
      return { code: 'bot/refused', message: 'Full access is available on the computer', details: {} }
    }
    if (endpoint === 'image' && hasParentArg(payload)) {
      return device.kind !== 'phone'
        ? BROWSER_DENIED
        : { code: 'bot/refused', message: 'Session logs are read on the computer', details: {} }
    }
    if (device.kind !== 'phone'
      && ((AGENT_MEDIA.has(endpoint) && (
        rt.agentOf?.(String(payload?.sessionId ?? '')) !== undefined
        || rt.agentOf?.(String(payload?.parent ?? '')) !== undefined
      ))
        || agentApprovalDenied(endpoint, payload))) {
      return BROWSER_DENIED
    }
    return undefined
  }
  const callBot = async (params, signal, deviceId, { binary, supportsBinary = false } = {}) => {
    const endpoint = String(params?.endpoint ?? '')
    // Fail closed if the calling device is missing, unknown, or was revoked.
    const device = typeof deviceId === 'string' && deviceId !== ''
      ? registry.list().find(entry => entry.deviceId === deviceId)
      : undefined
    const denied = remoteAccessError(device, endpoint) ?? agentAccessError(device, endpoint, params?.payload)
    if (denied !== undefined) return { ok: false, error: denied }
    const browser = device.kind !== 'phone'
    if (endpoint === 'push-register') {
      const payload = params?.payload ?? {}
      if (payload?.kind !== 'unifiedpush') {
        return { ok: false, error: { code: 'bot/invalid', message: 'Push kind must be unifiedpush', details: {} } }
      }
      if (!isValidPushEndpoint(payload?.endpoint, { allowLoopbackHttp: rt.pushAllowLoopbackHttp === true })) {
        return { ok: false, error: { code: 'bot/invalid', message: 'Push endpoint must be a valid https:// URL', details: {} } }
      }
      registry.setPush(device.deviceId, { kind: 'unifiedpush', endpoint: payload.endpoint, updatedAt: Date.now() })
      pushRegistrations.set(device.deviceId, { version: ++pushVersionCounter, endpoint: payload.endpoint })
      reconcileFeed()
      // Notices queued before this registration may have been waiting on a delivery that
      // the old endpoint never finished; the new endpoint can carry them now.
      drainPushQueue(device.deviceId)
      return { ok: true, value: { registered: true, kind: 'unifiedpush' } }
    }
    if (endpoint === 'push-unregister') {
      registry.setPush(device.deviceId, undefined)
      pushRegistrations.delete(device.deviceId)
      clearPushQueue(device.deviceId)
      reconcileFeed()
      return { ok: true, value: { registered: false } }
    }
    const wanted = params?.state !== null && typeof params?.state === 'object' && !Array.isArray(params.state) ? params.state : undefined
    const before = rt.state.revision
    const answer = await serve(endpoint, params?.payload ?? null, signal, {
      deviceId: device.deviceId,
      ...(binary !== undefined ? { binary } : {}),
      supportsBinary,
    })
    const result = endpoint === 'state' && answer?.ok === true
      ? { ...answer, value: remoteState(answer.value, { browser }) }
      : endpoint === 'folders' && answer?.ok === true
        ? { ...answer, value: remoteFolders(answer.value) }
        : answer
    const rawBytes = supportsBinary && result?.ok === true && result.value?.[RAW_BYTES] instanceof Uint8Array
      ? result.value[RAW_BYTES]
      : undefined
    const wrap = (payload) => (rawBytes !== undefined ? withBinary(payload, rawBytes) : payload)
    if (wanted === undefined || result?.ok !== true || rt.state.revision === before) return wrap(result)
    const state = await serve('state', wanted, signal, { deviceId: device.deviceId }).then(answer => (answer?.ok === true ? answer.value : undefined), () => undefined)
    return wrap(state === undefined ? result : { ...result, state: remoteState(state, { browser }) })
  }

  const clearDirectRetry = () => {
    if (directRetryTimer !== null) {
      clearTimeout(directRetryTimer)
      directRetryTimer = null
    }
  }
  const scheduleDirectRetry = (myGen) => {
    clearDirectRetry()
    const wait = directRetryDelayMs
    directRetryDelayMs = Math.min(directRetryDelayMs * 2, 30_000)
    directRetryTimer = setTimeout(() => {
      directRetryTimer = null
      if (myGen !== runGen || !data?.on) return
      activeKey = null
      reconcile()
    }, wait)
    directRetryTimer.unref?.()
  }
  const authInfoCache = new Map()
  const stop = ({ resetRetry = true } = {}) => {
    runGen += 1
    clearDirectRetry()
    if (resetRetry) directRetryDelayMs = 5_000
    const running = link
    const runningServe = serveBridge
    const runningSsh = sshBridge
    link = null
    serveBridge = null
    sshBridge = null
    activeKey = null
    transportStatus = null
    transportError = undefined
    readyCount = 0
    pushAbort.abort()
    pushAbort = new AbortController()
    pushQueues.clear()
    feedUntap?.()
    feedUntap = null
    clearStreamBuffers()
    // Chain teardown after any in-flight start/stop transition so a superseded
    // `TailscaleServeBridge.start()` or `DirectHostLink.listen()` finishes and rolls
    // back before the next generation starts or `ctx.dispose()` resolves.
    const next = stopTail.then(() => Promise.all([
      runningSsh?.stop(),
      runningServe?.stop(),
      running?.stop(),
    ])).then(() => undefined, () => undefined)
    stopTail = next
    return next
  }

  const commonHandlers = (myGen) => ({
    identity: identity(),
    name: hostname(),
    admits: (deviceId, key) => registry.admits(deviceId, key),
    authorize: (deviceId, key, hello) => registry.authorize(deviceId, key, hello),
    handle: (method, params, request) => method === 'bot'
      ? callBot(params, request.signal, request.deviceId, { binary: request.binary, supportsBinary: request.supportsBinary === true })
      : Promise.reject(Object.assign(new Error(`Unknown method ${method}`), { code: 'METHOD_NOT_FOUND' })),
    // Feed events ride the link while a phone is connected, and also when an
    // offline phone has an E2E push subscription registered.
    onReadyCount: count => {
      if (myGen !== runGen) return
      const joined = count > readyCount
      readyCount = count
      if (count <= 0) clearStreamBuffers()
      reconcileFeed(joined)
    },
    onStatus: () => {
      if (myGen !== runGen) return
      rt.notifyLive?.()
    },
  })

  const startRelayLink = (targetServer, myGen) => {
    if (!targetServer) {
      transportStatus = 'offline'
      transportError = 'Enter a custom Relay Server URL'
      rt.notifyLive?.()
      return
    }
    const allowCloudToken = canSendCloudTokenToRelay(targetServer)
    link = new HostLink({
      ...commonHandlers(myGen),
      url: targetServer,
      accessToken: data.accessToken,
      ...(allowCloudToken ? {
        getAccountToken: async (opts) => {
          const view = rt.cloudAuthView?.()
          if (!view?.signedIn || !view.issuer) return undefined
          const expectedIssuer = await resolveRelayCloudIssuer(targetServer, {
            fetchFn: fetchFn ?? fetch,
            bypassCache: opts?.forceRefresh === true,
            cache: authInfoCache,
            sessionIssuer: view.issuer,
          })
          if (!expectedIssuer || expectedIssuer !== view.issuer) return undefined
          return rt.cloudAuthToken?.({ ...opts, issuer: expectedIssuer })
        },
      } : {}),
      onAuthError: () => {
        if (myGen !== runGen) return
        authInfoCache.clear()
        rt.notifyLive?.()
      },
    })
    link.start()
    reconcileFeed()
  }

  const startTailscaleLink = (myGen) => {
    const ts = tailscaleConfig()
    transportStatus = 'connecting'
    transportError = undefined
    const job = stopTail.then(async () => {
      let direct = null
      let bridge = null
      try {
        if (myGen !== runGen) return
        const probed = await runProbe()
        if (myGen !== runGen) return
        const info = probed.tailscale
        if (!info?.running) {
          transportStatus = 'offline'
          transportError = info?.error ?? 'Tailscale is not running on this computer'
          scheduleDirectRetry(myGen)
          rt.notifyLive?.()
          return
        }
        if (ts.useServe) {
          if (!info.cliPath) {
            transportStatus = 'offline'
            transportError = 'Tailscale CLI not found; switch off Tailscale HTTPS to bind the Tailscale IP directly'
            rt.notifyLive?.()
            return
          }
          if (!info.dnsName) {
            transportStatus = 'offline'
            transportError = 'Tailscale MagicDNS is not enabled on this Tailnet'
            rt.notifyLive?.()
            return
          }
        } else if (!info.ip) {
          transportStatus = 'offline'
          transportError = 'No Tailscale IPv4 address detected on this computer'
          rt.notifyLive?.()
          return
        }

        const bindHost = ts.useServe ? '127.0.0.1' : info.ip
        direct = new DirectHostLink({
          ...commonHandlers(myGen),
          host: bindHost,
          port: ts.localPort,
        })
        link = direct
        direct.start()
        reconcileFeed()
        await direct.waitOnline(10_000)
        if (myGen !== runGen) {
          await direct.stop()
          return
        }

        if (ts.useServe) {
          // phone.json remembers which loopback proxies this computer's bridge owned
          // per serve port. After an unclean exit the persisted `--bg` route stays
          // in tailscaled; the targets recorded here let the next run recognize that
          // stale route as its own (instead of blocking on it as a foreign app) and
          // replace it — an ephemeral `localPort: 0` changes every run, so without
          // this record the phone link could never recover on its own.
          const readOwnedByPort = () => {
            const raw = data.tailscaleServeOwned
            const map = {}
            if (raw === null || typeof raw !== 'object') return map
            const addEntry = (portKey, targets) => {
              const p = Number(portKey)
              if (!Number.isInteger(p) || p < 1 || p > 65535 || !Array.isArray(targets)) return
              const clean = [...new Set(targets.map(t => (typeof t === 'string' ? t.trim() : '')).filter(isOwnLoopbackTarget))]
              if (clean.length > 0) map[String(p)] = clean
            }
            if (raw.byPort !== null && typeof raw.byPort === 'object') {
              for (const [portKey, targets] of Object.entries(raw.byPort)) addEntry(portKey, targets)
            } else {
              // Legacy single-port shape `{ servePort, targets }`.
              addEntry(raw.servePort, raw.targets)
            }
            return map
          }
          const portKey = String(ts.servePort)
          const previousTargets = readOwnedByPort()[portKey] ?? []
          // The record is crash recovery data, never a reason to fail the phone
          // link: a failing write (or a read-only home) just loses the recovery.
          const persistServeOwnedForPort = (targets) => {
            try {
              const nextMap = readOwnedByPort()
              const clean = Array.isArray(targets)
                ? [...new Set(targets.map(t => (typeof t === 'string' ? t.trim() : '')).filter(isOwnLoopbackTarget))]
                : []
              if (clean.length === 0) {
                if (!(portKey in nextMap) && data.tailscaleServeOwned === undefined) return
                delete nextMap[portKey]
                if (Object.keys(nextMap).length === 0) {
                  delete data.tailscaleServeOwned
                } else {
                  data.tailscaleServeOwned = { byPort: nextMap }
                }
                write()
              } else {
                nextMap[portKey] = clean
                data.tailscaleServeOwned = { byPort: nextMap }
                write()
              }
            } catch { /* best-effort: losing the record only costs crash recovery */ }
          }
          bridge = new TailscaleServeBridge({
            cliPath: info.cliPath,
            servePort: ts.servePort,
            localPort: direct.listeningPort ?? ts.localPort,
            ...(execFileFn ? { execFileFn } : {}),
            previousTargets,
            onBeforeWrite: (target) => {
              // Record BOTH the still-valid previous targets and the new one before
              // the write is sent: no matter when a crash hits — before, during, or
              // right after the write — some recorded target always matches what
              // tailscaled actually holds.
              persistServeOwnedForPort([...previousTargets, target])
            },
            onWriteSucceeded: (target) => {
              // Write confirmed: tailscaled now points at exactly this target, so
              // the older entries are gone from this port and no longer need recording.
              persistServeOwnedForPort([target])
            },
            onRouteRemoved: () => {
              persistServeOwnedForPort([])
            },
          })
          await bridge.start()
          if (myGen !== runGen) {
            await bridge.stop()
            await direct.stop()
            return
          }
          serveBridge = bridge
        }
        directRetryDelayMs = 5_000
        transportStatus = 'online'
        transportError = undefined
        rt.notifyLive?.()
      } catch (error) {
        await bridge?.stop().catch(() => {})
        await direct?.stop().catch(() => {})
        if (myGen !== runGen) return
        if (link === direct) link = null
        if (serveBridge === bridge) serveBridge = null
        transportStatus = 'offline'
        transportError = error?.message ?? String(error)
        scheduleDirectRetry(myGen)
        rt.notifyLive?.()
      }
    })
    stopTail = job.then(() => undefined, () => undefined)
  }

  const startSshLink = (myGen) => {
    const ssh = sshConfig()
    if (ssh.managed && !ssh.target) {
      transportStatus = 'offline'
      transportError = 'Enter an SSH target (e.g. user@server) for the reverse tunnel'
      rt.notifyLive?.()
      return
    }
    transportStatus = 'connecting'
    transportError = undefined

    const job = stopTail.then(async () => {
      let direct = null
      let bridge = null
      try {
        if (myGen !== runGen) return
        direct = new DirectHostLink({
          ...commonHandlers(myGen),
          host: '127.0.0.1',
          port: ssh.localPort,
        })
        link = direct
        direct.start()
        reconcileFeed()
        await direct.waitOnline(10_000)
        if (myGen !== runGen) {
          await direct.stop()
          return
        }

        if (!ssh.managed) {
          directRetryDelayMs = 5_000
          transportStatus = 'online'
          transportError = undefined
          rt.notifyLive?.()
          return
        }

        bridge = new SshTunnelBridge({
          target: ssh.target,
          sshPort: ssh.sshPort,
          identityFile: ssh.identityFile,
          remoteBind: ssh.remoteBind,
          remotePort: ssh.remotePort,
          localPort: direct.listeningPort ?? ssh.localPort,
          ...(spawnFn ? { spawnFn } : {}),
          ...(sshReadyGraceMs !== undefined ? { readyGraceMs: sshReadyGraceMs } : {}),
          onStatus: (status) => {
            if (myGen !== runGen) return
            if (status === 'online') directRetryDelayMs = 5_000
            transportStatus = status
            transportError = bridge.error
            rt.notifyLive?.()
          },
        })
        sshBridge = bridge
        bridge.start()
        rt.notifyLive?.()
      } catch (error) {
        await bridge?.stop().catch(() => {})
        await direct?.stop().catch(() => {})
        if (myGen !== runGen) return
        if (link === direct) link = null
        if (sshBridge === bridge) sshBridge = null
        transportStatus = 'offline'
        transportError = error?.message ?? String(error)
        scheduleDirectRetry(myGen)
        rt.notifyLive?.()
      }
    })
    stopTail = job.then(() => undefined, () => undefined)
  }

  const reconcile = () => {
    read()
    const mode = effectiveMode()
    const needsWebSocket = mode === 'official' || mode === 'custom-relay'
    blocked = !data.on ? undefined
      : rt.readOnly() !== undefined ? 'Another dsh has this Bot team open, so phones connect to that one'
        : needsWebSocket && typeof WebSocket !== 'function' ? 'This dsh runs on a Node without WebSocket'
          : undefined
    const want = data.on === true && serve !== null && blocked === undefined
    const nextKey = configKey()
    if ((link !== null || activeKey !== null) && (!want || activeKey !== nextKey)) void stop()
    if (!want || activeKey === nextKey) return
    activeKey = nextKey
    const myGen = ++runGen
    if (mode === 'official' || mode === 'custom-relay') {
      startRelayLink(serverUrl(), myGen)
    } else if (mode === 'tailscale') {
      startTailscaleLink(myGen)
    } else if (mode === 'ssh') {
      startSshLink(myGen)
    }
  }

  rt.phoneOnCloudAuthChanged = () => {
    authInfoCache.clear()
    if (link === null) return
    // Tear down and immediately reconnect whether signing in, switching accounts,
    // or signing out so optional-mode sessions upgrade/downgrade and mid-handshake
    // attempts never stall behind backoff.
    link.reconnectNow()
  }

  const combinedStatus = () => {
    if (!data.on || blocked !== undefined) return 'off'
    const mode = effectiveMode()
    if (mode === 'official' || mode === 'custom-relay') {
      return transportStatus ?? link?.status ?? 'off'
    }
    if (transportStatus !== null) return transportStatus
    return link?.status ?? 'off'
  }

  rt.phoneView = () => {
    reconcile()
    if (pairing !== null && !registry.pairingOpen()) pairing = null
    const mode = effectiveMode()
    const ts = tailscaleConfig()
    const ssh = sshConfig()
    const connected = new Set(link?.connectedDevices() ?? [])
    const authError = link?.authError
    const authRequired = authError === 'ACCOUNT_AUTH_REQUIRED' || authError === 'ACCOUNT_AUTH_INVALID'
    const reason = blocked ?? transportError ?? link?.error
    const effectivePort = link?.listeningPort ?? ssh.localPort
    return {
      mode,
      server: serverUrl(),
      customServer: data.server || '',
      on: data.on === true,
      status: combinedStatus(),
      webSupported: mode === 'official' || mode === 'custom-relay',
      ...(link?.listeningHost !== undefined && link?.listeningPort !== undefined
        ? { listening: { host: link.listeningHost, port: link.listeningPort } }
        : {}),
      tailscale: ts,
      ssh: {
        ...ssh,
        commands: buildSshCommands({
          localPort: effectivePort,
          remoteBind: ssh.remoteBind,
          remotePort: ssh.remotePort,
          target: ssh.target,
          sshPort: ssh.sshPort,
          identityFile: ssh.identityFile,
          hostLabel: hostname(),
        }),
      },
      ...(probeSnapshot !== null ? { probe: probeSnapshot } : {}),
      ...(authRequired ? { authRequired: true } : {}),
      ...(authError ? { authError } : {}),
      ...(reason === undefined ? {} : { error: reason }),
      phones: [
        ...registry.list().map(({ deviceId, name, pairedAt, kind, push }) => ({
          id: deviceId,
          name,
          pairedAt,
          kind,
          connected: connected.has(deviceId),
          ...(push !== undefined ? { push: { kind: push.kind } } : {}),
        })),
        // A device whose revocation persistence failed is revoked for real —
        // out of the registry, disconnected, unable to reconnect — but the
        // disk file may still re-pair it on restart, so it must stay visible
        // (disconnected) and retryable until the revocation is durably on
        // disk. Devices that re-paired in the meantime are listed live above.
        ...[...unpersistedRevocations.entries()]
          .filter(([deviceId]) => !registry.list().some(entry => entry.deviceId === deviceId))
          .map(([deviceId, snapshot]) => ({
            id: deviceId,
            name: snapshot?.name ?? '',
            pairedAt: snapshot?.pairedAt ?? 0,
            kind: snapshot?.kind ?? 'phone',
            connected: false,
            revoking: true,
          })),
      ],
      pairing,
    }
  }

  rt.phoneEndpoint = async (endpoint, body = {}) => {
    read()
    switch (endpoint) {
      case 'phone-set': {
        const beforeUrl = serverUrl()
        const beforeMode = effectiveMode()
        if (body.mode !== undefined) {
          const nextMode = String(body.mode)
          if (!PHONE_MODES.has(nextMode)) throw invalid('Unknown phone connection mode')
          data.mode = nextMode
        }
        if (body.server !== undefined) {
          let normalized
          try { normalized = normalizeWsServerUrl(body.server) } catch (error) { throw invalid(error.message) }
          data.server = normalized
          // Preserve legacy callers that pass only `{ server }` without `mode`.
          if (body.mode === undefined) {
            data.mode = normalized === '' || normalized === DEFAULT_SERVER ? 'official' : 'custom-relay'
          }
        }
        if (body.tailscale !== undefined && body.tailscale !== null && typeof body.tailscale === 'object') {
          const prev = tailscaleConfig()
          const patch = body.tailscale
          let publicUrl = prev.publicUrl
          if (patch.publicUrl !== undefined) {
            try { publicUrl = normalizeWsServerUrl(patch.publicUrl) } catch (error) { throw invalid(error.message) }
          }
          let servePort = prev.servePort
          let localPort = prev.localPort
          try {
            if (patch.servePort !== undefined) servePort = normalizePort(patch.servePort, DEFAULT_TAILSCALE_SERVE_PORT, { min: 1, max: 65535 })
            if (patch.localPort !== undefined) localPort = normalizePort(patch.localPort, DEFAULT_DIRECT_PORT, { min: 1024, max: 65535, allowZero: true })
          } catch (error) { throw invalid(error.message) }
          data.tailscale = {
            useServe: patch.useServe !== undefined ? patch.useServe === true : prev.useServe,
            servePort,
            localPort,
            publicUrl,
          }
        }
        if (body.ssh !== undefined && body.ssh !== null && typeof body.ssh === 'object') {
          const prev = sshConfig()
          const patch = body.ssh
          let target = prev.target
          let identityFile = prev.identityFile
          let publicUrl = prev.publicUrl
          let sshPort = prev.sshPort
          let remotePort = prev.remotePort
          let localPort = prev.localPort
          try {
            if (patch.target !== undefined) target = validateSshTarget(patch.target)
            if (patch.identityFile !== undefined) identityFile = validateIdentityFile(patch.identityFile)
            if (patch.publicUrl !== undefined) publicUrl = normalizeWsServerUrl(patch.publicUrl)
            if (patch.sshPort !== undefined) sshPort = normalizePort(patch.sshPort, DEFAULT_SSH_PORT, { min: 1, max: 65535 })
            if (patch.remotePort !== undefined) remotePort = normalizePort(patch.remotePort, DEFAULT_SSH_REMOTE_PORT, { min: 1024, max: 65535 })
            if (patch.localPort !== undefined) localPort = normalizePort(patch.localPort, DEFAULT_DIRECT_PORT, { min: 1024, max: 65535, allowZero: true })
          } catch (error) { throw invalid(error.message) }
          data.ssh = {
            managed: patch.managed !== undefined ? patch.managed === true : prev.managed,
            target,
            sshPort,
            identityFile,
            remoteBind: patch.remoteBind !== undefined ? (patch.remoteBind === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1') : prev.remoteBind,
            remotePort,
            localPort,
            publicUrl,
          }
        }
        if (body.on !== undefined) data.on = body.on === true
        if (beforeUrl !== serverUrl() || beforeMode !== effectiveMode()) {
          pairing = null
          registry?.closePairing()
        }
        identity()
        write()
        break
      }
      case 'phone-probe': {
        await runProbe()
        // If Tailscale or SSH direct mode is offline, clear failed state so reconcile retries immediately.
        const mode = effectiveMode()
        if ((mode === 'tailscale' || mode === 'ssh') && data.on && combinedStatus() === 'offline') {
          void stop()
        }
        break
      }
      case 'phone-test': {
        const target = body.server !== undefined ? String(body.server) : (data.server || DEFAULT_SERVER)
        return await testRelayServer(target, { fetchFn: fetchFn ?? fetch })
      }
      case 'phone-pair': {
        reconcile()
        if (link === null || combinedStatus() !== 'online') {
          throw invalid(blocked ?? transportError ?? link?.error ?? 'Turn on phone access first')
        }
        const targetServer = serverUrl()
        if (!targetServer) {
          const mode = effectiveMode()
          if (mode === 'ssh' && sshConfig().managed && sshConfig().remoteBind === '127.0.0.1') {
            throw invalid('Enter a wss:// Public address (e.g. behind Nginx or Caddy) before pairing')
          }
          throw invalid('No remote address is ready yet')
        }
        const { code, browserCode, expiresAt } = registry.openPairing()
        const offer = { server: targetServer, hostDeviceId: data.identity.deviceId, hostKey: data.identity.publicKey, name: hostname() }
        const mode = effectiveMode()
        const webSupported = mode === 'official' || mode === 'custom-relay'
        pairing = {
          uri: pairingUri({ ...offer, code }),
          ...(webSupported ? { browserUri: pairingUri({ ...offer, code: browserCode, device: 'browser' }) } : {}),
          expiresAt,
        }
        break
      }
      case 'phone-pair-cancel':
        registry.closePairing()
        pairing = null
        break
      case 'phone-remove': {
        const id = String(body.id ?? '')
        // `revoke` throws only out of the write() inside its change callback, and
        // that callback runs only after the device already left the in-memory
        // registry — so a throw here always means the pairing is revoked in memory
        // even though phone.json may still carry it. Whatever happens to the disk
        // write, the device must never keep its live access: the tunnel and queues
        // drop first, then the error surfaces so the failure is not silent.
        let diskError
        let removed = false
        // Captured BEFORE the revoke: the registry entry is gone by the time a
        // write failure surfaces, and the snapshot is what keeps the revoked
        // device visible in the list while its persistence is owed.
        const snapshotBeforeRevoke = registry.list().find(entry => entry.deviceId === id) ?? null
        // `revokingWrite` arms the strict durability barrier for the write the
        // revocation itself triggers (and for its retries): the revoke callback
        // runs write() synchronously inside revoke(), and the flag is scoped to
        // exactly these synchronous calls so no other write turns strict.
        revokingWrite = true
        try {
          removed = registry.revoke(id) === true
        } catch (error) {
          diskError = error
          removed = true
          // The memory revocation must not become unreachable: without this
          // record a retry would report "not paired" and never write again,
          // while the pre-failure phone.json on disk would re-pair the device
          // on the next start. The id stays owed until any write publishes
          // the memory state that no longer carries it. The snapshot keeps
          // the device visible in the list so the retry stays reachable from
          // the UI exactly like a first removal.
          unpersistedRevocations.set(id, unpersistedRevocations.get(id) ?? snapshotBeforeRevoke)
        } finally {
          revokingWrite = false
        }
        if (!removed && unpersistedRevocations.has(id)) {
          // Retry of a revocation whose first write failed: the device is
          // already out of memory and disconnects stay revoked, only the disk
          // persistence is owed. A successful DURABLE write settles the debt
          // (and any successful durable write of an unrelated change does too,
          // since every write serializes the same memory state).
          revokingWrite = true
          try {
            write()
            removed = true
          } catch (error) {
            diskError = error
            removed = true
          } finally {
            revokingWrite = false
          }
        }
        if (!removed) throw invalid('This phone is not paired')
        // Revocation is a security operation: a failing fsync, rename or directory
        // flush must never skip disconnecting the revoked device's active sessions.
        pushRegistrations.delete(id)
        clearPushQueue(id)
        link?.disconnect(id)
        reconcileFeed()
        if (diskError !== undefined) throw diskError
        break
      }
      default:
        throw invalid(`Unknown endpoint ${endpoint}`)
    }
    return rt.phoneView()
  }

  // channel.js hands over its endpoint handler once it has one.
  rt.phoneServe = (handle) => {
    serve = handle
    rt.ctx.effect(() => {
      void rt.load().then(reconcile, () => {})
      return () => stop()
    }, 'ds-bot: phone link')
  }
}
