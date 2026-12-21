// Loopback HTTP/CONNECT guard proxy for standalone Bot Browser Chromium launches.
// Resolves each non-loopback hostname once, blocks cloud instance metadata targets
// (`169.254.0.0/16`, `::ffff:169.254.*`, `168.63.129.16`, `100.100.100.200`, `fe80::/10`,
// `fd00:ec2::254`, `metadata.google.internal`), and connects directly to verified IPs
// (or chains through HTTP/HTTPS/SOCKS4/SOCKS5 env, OS static system, or resolver proxies).
// Local previews (`localhost`, `*.localhost`, `127.0.0.1`, `[::1]`) bypass directly.
import { execFile } from 'node:child_process'
import { lookup as defaultDnsLookup } from 'node:dns/promises'
import { Agent, createServer, request as httpRequest } from 'node:http'
import { connect as netConnect, isIP } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { promisify } from 'node:util'
import { isMetadataBrowserHost } from '../browser.js'

const execFileAsync = promisify(execFile)

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

const OS_PROXY_CACHE_TTL_MS = 5_000
const MAX_CONNECT_HEADER_BYTES = 16 * 1024
const MAX_CONNECT_EARLY_DATA_BYTES = 64 * 1024
const EMPTY_OS_PROXY = Object.freeze({ kind: 'none', http: null, https: null, socks: null, pacUrl: null, bypass: [] })
let cachedOsProxy = null
let cachedOsProxyAt = 0

function normalizeHost(raw) {
  return String(raw ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
}

function formatHostForAuthority(address) {
  return address.includes(':') ? `[${address}]` : address
}

function isLoopbackRemote(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function parseAuthority(authority, fallbackPort) {
  const text = String(authority ?? '').trim()
  if (!text) return null
  if (text.startsWith('[')) {
    const close = text.indexOf(']')
    if (close === -1) return null
    const host = text.slice(1, close)
    const rest = text.slice(close + 1)
    if (rest && !rest.startsWith(':')) return null
    const port = rest ? Number(rest.slice(1)) : fallbackPort
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return { host, port }
  }
  const colon = text.lastIndexOf(':')
  const host = colon === -1 ? text : text.slice(0, colon)
  const port = colon === -1 ? fallbackPort : Number(text.slice(colon + 1))
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

function ipv4ToUint32(ip) {
  const parts = String(ip).split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null
    const num = Number(part)
    if (num < 0 || num > 255) return null
    value = ((value << 8) | num) >>> 0
  }
  return value
}

function ipv6ToBytes(ip) {
  const clean = String(ip ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '')
  const pieces = clean.split('::')
  if (pieces.length > 2) return null
  const parseSide = (side) => {
    if (!side) return []
    const groups = []
    const tokens = side.split(':')
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null
        const v4 = ipv4ToUint32(token)
        if (v4 === null) return null
        groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff)
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null
        groups.push(parseInt(token, 16))
      }
    }
    return groups
  }
  const left = parseSide(pieces[0])
  const right = pieces.length === 2 ? parseSide(pieces[1]) : []
  if (!left || !right) return null
  const missing = pieces.length === 2 ? 8 - (left.length + right.length) : 0
  if ((pieces.length === 1 && left.length !== 8) || missing < 0) return null
  const words = pieces.length === 2 ? [...left, ...Array(missing).fill(0), ...right] : left
  if (words.length !== 8) return null
  const buf = Buffer.alloc(16)
  for (let i = 0; i < 8; i += 1) buf.writeUInt16BE(words[i], i * 2)
  return buf
}

function matchBypassPattern(bareHost, rawPattern) {
  const entry = String(rawPattern ?? '').trim().toLowerCase()
  if (!entry) return false
  if (entry === '*') return true
  if (entry === '<local>') return isIP(bareHost) === 0 && !bareHost.includes('.')
  // Match IPv4 CIDR / macOS shorthand prefix such as `169.254/16` or `10.0.0.0/8`.
  const slash = entry.indexOf('/')
  if (slash !== -1 && isIP(bareHost) === 4) {
    const netPart = entry.slice(0, slash)
    const bits = Number(entry.slice(slash + 1))
    if (Number.isInteger(bits) && bits >= 0 && bits <= 32) {
      const octets = netPart.split('.')
      if (octets.length >= 1 && octets.length <= 4) {
        const padded = [...octets, ...Array(4 - octets.length).fill('0')].join('.')
        const netNum = ipv4ToUint32(padded)
        const hostNum = ipv4ToUint32(bareHost)
        if (netNum !== null && hostNum !== null) {
          const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
          if ((hostNum & mask) === (netNum & mask)) return true
        }
      }
    }
  }
  const clean = entry.replace(/^\*\./, '').replace(/^\./, '')
  if (!entry.includes('*')) {
    return bareHost === clean || bareHost.endsWith(`.${clean}`)
  }
  if (entry.startsWith('*.') && !entry.slice(2).includes('*')) {
    return bareHost === clean || bareHost.endsWith(`.${clean}`)
  }
  const escaped = entry.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`).test(bareHost)
}

function shouldBypassUpstream(host, noProxy) {
  if (!noProxy) return false
  const bare = normalizeHost(host)
  for (const raw of String(noProxy).split(',')) {
    if (matchBypassPattern(bare, raw)) return true
  }
  return false
}

function shouldBypassOsHost(host, bypassList) {
  if (!Array.isArray(bypassList) || bypassList.length === 0) return false
  const bare = normalizeHost(host)
  return bypassList.some(pattern => matchBypassPattern(bare, pattern))
}

export function hasEnvProxy(env = process.env) {
  for (const key of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
    if (String(env?.[key] ?? '').trim() !== '') return true
  }
  return false
}

const DEFAULT_PROXY_PORTS = Object.freeze({
  'http:': 80,
  'https:': 443,
  'socks5:': 1080,
  'socks5h:': 1080,
  'socks4:': 1080,
  'socks4a:': 1080,
})

function parseUpstreamProxyUrl(raw) {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return { kind: 'direct' }
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return { kind: 'error', reason: 'Invalid upstream proxy URL' }
  }
  const defaultPort = DEFAULT_PROXY_PORTS[parsed.protocol]
  if (defaultPort === undefined) {
    return {
      kind: 'error',
      reason: `Unsupported upstream proxy protocol (${parsed.protocol}); refusing to bypass proxy directly`,
    }
  }
  if (!parsed.hostname) return { kind: 'error', reason: 'Upstream proxy URL missing hostname' }
  const port = parsed.port ? Number(parsed.port) : defaultPort
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { kind: 'error', reason: 'Invalid upstream proxy port' }
  }
  const username = parsed.username ? decodeURIComponent(parsed.username) : ''
  const password = parsed.password ? decodeURIComponent(parsed.password) : ''
  const kind = parsed.protocol.slice(0, -1)
  return {
    kind,
    host: parsed.hostname.replace(/^\[|\]$/g, ''),
    port,
    username,
    password,
    auth: (kind === 'http' || kind === 'https') && (username || password)
      ? `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
      : null,
  }
}

export function parsePacProxyList(pacResult) {
  const out = []
  for (const raw of String(pacResult ?? '').split(';')) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (/^DIRECT$/i.test(trimmed)) {
      out.push({ kind: 'direct' })
      continue
    }
    const match = trimmed.match(/^(PROXY|HTTP|HTTPS|SOCKS5|SOCKS4|SOCKS)\s+(.+)$/i)
    if (!match) continue
    const token = match[1].toUpperCase()
    const defaultPort = token === 'HTTPS' ? 443 : token.startsWith('SOCKS') ? 1080 : 80
    const parsed = parseAuthority(match[2], defaultPort)
    if (!parsed) continue
    const kind = token === 'HTTPS' ? 'https'
      : token === 'SOCKS5' ? 'socks5h'
      : token === 'SOCKS4' || token === 'SOCKS' ? 'socks4a'
      : 'http'
    out.push({ kind, host: parsed.host, port: parsed.port, username: '', password: '', auth: null })
  }
  return out
}

export function parseMacOsSystemProxy(output) {
  const text = String(output ?? '')
  const scalars = new Map()
  const bypass = []
  let inExceptions = false
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (inExceptions) {
      if (line === '}') {
        inExceptions = false
        continue
      }
      const item = line.match(/^\d+\s*:\s*(.+)$/)
      if (item) bypass.push(item[1].trim())
      continue
    }
    if (/^ExceptionsList\s*:\s*<array>\s*\{/.test(line)) {
      inExceptions = true
      continue
    }
    const kv = line.match(/^([A-Za-z0-9_]+)\s*:\s*(.+)$/)
    if (kv) scalars.set(kv[1], kv[2].trim())
  }
  const makeUrl = (scheme, hostKey, portKey, enableKey) => {
    if (scalars.get(enableKey) !== '1') return null
    const host = scalars.get(hostKey)
    const port = Number(scalars.get(portKey))
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
    return `${scheme}://${formatHostForAuthority(host)}:${port}`
  }
  const http = makeUrl('http', 'HTTPProxy', 'HTTPPort', 'HTTPEnable')
  const https = makeUrl('http', 'HTTPSProxy', 'HTTPSPort', 'HTTPSEnable')
  const socks = makeUrl('socks5', 'SOCKSProxy', 'SOCKSPort', 'SOCKSEnable')
  const pacUrl = scalars.get('ProxyAutoConfigEnable') === '1'
    ? (scalars.get('ProxyAutoConfigURLString') || null)
    : null
  const kind = (http || https || socks) ? 'static' : pacUrl ? 'pac-only' : 'none'
  return { kind, http, https, socks, pacUrl, bypass }
}

export function parseWindowsSystemProxy(output) {
  const text = String(output ?? '')
  const values = new Map()
  for (const rawLine of text.split(/\r?\n/)) {
    const match = rawLine.match(/^\s*([A-Za-z0-9_]+)\s+REG_[A-Z_]+\s+(.*)$/)
    if (match) values.set(match[1], match[2].trim())
  }
  const enableRaw = (values.get('ProxyEnable') ?? '').toLowerCase()
  const enabled = enableRaw === '0x1' || enableRaw === '1'
  let http = null
  let https = null
  let socks = null
  const serverRaw = enabled ? (values.get('ProxyServer') ?? '').trim() : ''
  const normalizeWinProxy = (val, defaultScheme) => {
    const trimmed = String(val ?? '').trim()
    if (!trimmed) return null
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `${defaultScheme}://${trimmed}`
  }
  if (serverRaw) {
    if (serverRaw.includes('=')) {
      for (const part of serverRaw.split(';')) {
        const eq = part.indexOf('=')
        if (eq === -1) continue
        const key = part.slice(0, eq).trim().toLowerCase()
        const val = part.slice(eq + 1).trim()
        if (key === 'http') http = normalizeWinProxy(val, 'http')
        else if (key === 'https') https = normalizeWinProxy(val, 'http')
        else if (key === 'socks') socks = normalizeWinProxy(val, 'socks5')
      }
    } else {
      const url = normalizeWinProxy(serverRaw, 'http')
      http = url
      https = url
    }
  }
  const bypass = (values.get('ProxyOverride') ?? '')
    .split(';')
    .map(s => s.trim())
    .filter(Boolean)
  const pacRaw = (values.get('AutoConfigURL') ?? '').trim()
  const pacUrl = pacRaw || null
  const kind = (http || https || socks) ? 'static' : pacUrl ? 'pac-only' : 'none'
  return { kind, http, https, socks, pacUrl, bypass }
}

export async function detectOsSystemProxy({ forceRefresh = false, platform = process.platform } = {}) {
  const now = Date.now()
  if (!forceRefresh && cachedOsProxy && now - cachedOsProxyAt < OS_PROXY_CACHE_TTL_MS) {
    return cachedOsProxy
  }
  let detected = EMPTY_OS_PROXY
  try {
    if (platform === 'darwin') {
      const { stdout } = await execFileAsync('scutil', ['--proxy'], { timeout: 1500, windowsHide: true })
      detected = parseMacOsSystemProxy(stdout)
    } else if (platform === 'win32') {
      const { stdout } = await execFileAsync(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { timeout: 1500, windowsHide: true },
      )
      detected = parseWindowsSystemProxy(stdout)
    }
  } catch {
    detected = EMPTY_OS_PROXY
  }
  cachedOsProxy = detected
  cachedOsProxyAt = Date.now()
  return detected
}

function upstreamProxyFromEnv(protocol, host, env) {
  if (shouldBypassUpstream(host, env.NO_PROXY ?? env.no_proxy)) return { kind: 'direct' }
  const raw = protocol === 'http:'
    ? (env.HTTP_PROXY ?? env.http_proxy ?? env.ALL_PROXY ?? env.all_proxy)
    : (env.HTTPS_PROXY ?? env.https_proxy ?? env.ALL_PROXY ?? env.all_proxy)
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return null
  return parseUpstreamProxyUrl(trimmed)
}

function upstreamProxyFromOs(protocol, host, osProxy) {
  if (!osProxy || osProxy.kind !== 'static') return { kind: 'direct' }
  if (shouldBypassOsHost(host, osProxy.bypass)) return { kind: 'direct' }
  const raw = protocol === 'http:'
    ? (osProxy.http ?? osProxy.socks)
    : (osProxy.https ?? osProxy.http ?? osProxy.socks)
  if (!raw) return { kind: 'direct' }
  return parseUpstreamProxyUrl(raw)
}

function stripHopByHop(headers) {
  const out = {}
  const extra = new Set()
  const conn = headers.connection
  if (typeof conn === 'string') {
    for (const token of conn.split(',')) {
      const name = token.trim().toLowerCase()
      if (name) extra.add(name)
    }
  }
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (HOP_BY_HOP.has(lower) || extra.has(lower)) continue
    out[key] = value
  }
  return out
}

/**
 * Resolve `hostname` once and reject if the hostname or any resolved IP targets
 * a cloud metadata address. Returns a pinned `{ address, family, addresses }` for
 * direct TCP connection or IP-pinned upstream tunneling, eliminating DNS-rebinding TOCTOU.
 */
export async function resolvePinnedBrowserTarget(hostname, lookupFn = defaultDnsLookup) {
  const lookupHost = String(hostname ?? '').trim().replace(/^\[|\]$/g, '')
  const bare = lookupHost.toLowerCase().replace(/\.$/, '')
  if (!bare) return { ok: false, status: 400, reason: 'invalid host' }
  if (isMetadataBrowserHost(bare)) return { ok: false, status: 403, reason: 'metadata host blocked' }
  const ipFamily = isIP(bare)
  if (ipFamily !== 0) {
    const single = { address: bare, family: ipFamily }
    return { ok: true, address: bare, family: ipFamily, addresses: [single] }
  }
  const isLocalhostName = bare === 'localhost' || bare.endsWith('.localhost')
  let records
  try {
    // Pass `lookupHost` with any trailing dot intact so absolute FQDNs skip OS DNS search domains.
    records = await lookupFn(lookupHost, { all: true, verbatim: true })
  } catch (error) {
    if (isLocalhostName) {
      const loopback = [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]
      return { ok: true, address: '127.0.0.1', family: 4, addresses: loopback }
    }
    return { ok: false, status: 502, reason: error?.message ?? 'DNS lookup failed' }
  }
  const valid = Array.isArray(records) ? records.filter(r => typeof r?.address === 'string') : []
  if (valid.length === 0) {
    if (isLocalhostName) {
      const loopback = [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]
      return { ok: true, address: '127.0.0.1', family: 4, addresses: loopback }
    }
    return { ok: false, status: 502, reason: 'no DNS records' }
  }
  if (valid.some(r => isMetadataBrowserHost(r.address))) {
    return { ok: false, status: 403, reason: 'metadata address blocked' }
  }
  const seen = new Set()
  const addresses = []
  for (const r of valid) {
    if (seen.has(r.address)) continue
    seen.add(r.address)
    addresses.push({ address: r.address, family: r.family || isIP(r.address) || 4 })
  }
  const first = addresses[0]
  return { ok: true, address: first.address, family: first.family, addresses }
}

const DEFAULT_CONNECT_FALLBACK_DELAY_MS = 300
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000

// Connect across all DNS-verified non-metadata candidate addresses using staggered
// Happy Eyeballs (RFC 8305): start the first verified address immediately, kick off
// the next verified address immediately on fast refusal or after `fallbackDelayMs` on
// a silent/blackholed handshake, destroy all losing attempts once one connects, and
// propagate client aborts, bounded connect timeout, and proxy shutdown immediately.
function connectVerifiedTarget({
  addresses,
  port,
  fallbackDelayMs = DEFAULT_CONNECT_FALLBACK_DELAY_MS,
  timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  connectSocket = netConnect,
  trackSocket,
  trackInflight,
  cancelSource,
  isCancelled,
}) {
  return new Promise((resolve, reject) => {
    const cancelledNow = () => Boolean(
      isCancelled?.()
      || cancelSource?.destroyed
      || cancelSource?.aborted
      || cancelSource?.socket?.destroyed,
    )
    if (cancelledNow()) {
      reject(Object.assign(new Error('Connection cancelled.'), { status: 502 }))
      return
    }
    const candidates = Array.isArray(addresses) && addresses.length > 0 ? addresses : []
    if (candidates.length === 0) {
      reject(Object.assign(new Error('No verified target addresses.'), { status: 502 }))
      return
    }
    let settled = false
    let nextIndex = 0
    let lastError = null
    let staggerTimer = null
    let timeoutTimer = null
    const pendingSockets = new Set()
    let untrack = () => {}

    const clearStagger = () => {
      if (staggerTimer !== null) {
        clearTimeout(staggerTimer)
        staggerTimer = null
      }
    }
    const clearDeadline = () => {
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer)
        timeoutTimer = null
      }
    }
    const destroyPending = (keepSocket = null) => {
      for (const sock of pendingSockets) {
        if (sock !== keepSocket) sock.destroy()
      }
      pendingSockets.clear()
    }
    const cleanup = () => {
      clearStagger()
      clearDeadline()
      untrack()
      cancelSource?.off?.('aborted', onCancel)
      cancelSource?.off?.('close', onCancel)
    }
    const onCancel = () => {
      if (settled) return
      settled = true
      destroyPending()
      cleanup()
      reject(Object.assign(new Error('Connection cancelled.'), { status: 502 }))
    }
    untrack = trackInflight(onCancel)
    cancelSource?.once?.('aborted', onCancel)
    cancelSource?.once?.('close', onCancel)

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timeoutTimer = null
        if (settled) return
        settled = true
        destroyPending()
        cleanup()
        reject(Object.assign(new Error('Connection timed out.'), { status: 504, code: 'ETIMEDOUT' }))
      }, timeoutMs)
      timeoutTimer.unref?.()
    }

    const scheduleNext = () => {
      clearStagger()
      if (settled || nextIndex >= candidates.length) return
      const delay = Math.max(1, fallbackDelayMs)
      staggerTimer = setTimeout(() => {
        staggerTimer = null
        startNext()
      }, delay)
      staggerTimer.unref?.()
    }

    const maybeRejectAllFailed = () => {
      if (settled || pendingSockets.size > 0 || nextIndex < candidates.length) return
      settled = true
      cleanup()
      reject(Object.assign(lastError ?? new Error('Connection failed.'), { status: 502 }))
    }

    const startNext = () => {
      if (settled) return
      if (cancelledNow()) {
        onCancel()
        return
      }
      if (nextIndex >= candidates.length) {
        maybeRejectAllFailed()
        return
      }
      const candidate = candidates[nextIndex++]
      const socket = trackSocket(connectSocket({
        host: candidate.address,
        port,
        family: candidate.family,
      }))
      if (socket.destroyed) {
        if (cancelledNow()) {
          onCancel()
          return
        }
        lastError = new Error('Connection closed during dial.')
        if (nextIndex < candidates.length) {
          clearStagger()
          startNext()
        } else {
          maybeRejectAllFailed()
        }
        return
      }
      pendingSockets.add(socket)

      const onError = error => {
        pendingSockets.delete(socket)
        socket.off('connect', onConnect)
        socket.destroy()
        if (settled) return
        lastError = error
        if (nextIndex < candidates.length && pendingSockets.size === 0) {
          clearStagger()
          startNext()
        } else {
          maybeRejectAllFailed()
        }
      }
      const onConnect = () => {
        pendingSockets.delete(socket)
        socket.off('error', onError)
        if (settled || cancelledNow() || socket.destroyed) {
          socket.destroy()
          if (!settled) {
            settled = true
            destroyPending()
            cleanup()
            reject(Object.assign(new Error('Connection cancelled.'), { status: 502 }))
          }
          return
        }
        settled = true
        destroyPending(socket)
        cleanup()
        resolve(socket)
      }
      socket.once('error', onError)
      socket.once('connect', onConnect)

      if (nextIndex < candidates.length) scheduleNext()
    }

    startNext()
  })
}

function endConnectWithError(clientSocket, payload) {
  if (clientSocket.destroyed) return
  if (clientSocket.writable && !clientSocket.writableEnded) {
    try {
      // Discard any unread client tail data so closing the fd does not stall on a
      // paused allowHalfOpen socket after `end()` flushes the error response.
      clientSocket.resume()
      clientSocket.end(payload, () => {
        if (!clientSocket.destroyed) clientSocket.destroy()
      })
      return
    } catch {
      // Fall through to destroy.
    }
  }
  if (!clientSocket.destroyed) clientSocket.destroy()
}

function waitForWritableDrain(targetSocket, peerSocket) {
  return new Promise(resolve => {
    if (targetSocket.destroyed || targetSocket.writableEnded || peerSocket.destroyed) {
      resolve(false)
      return
    }
    const cleanup = () => {
      targetSocket.off('drain', onDrain)
      targetSocket.off('error', onAbort)
      targetSocket.off('close', onAbort)
      peerSocket.off('error', onAbort)
      peerSocket.off('close', onAbort)
    }
    const onDrain = () => { cleanup(); resolve(true) }
    const onAbort = () => { cleanup(); resolve(false) }
    targetSocket.once('drain', onDrain)
    targetSocket.once('error', onAbort)
    targetSocket.once('close', onAbort)
    peerSocket.once('error', onAbort)
    peerSocket.once('close', onAbort)
  })
}

function createBufferedReader(socket, signal) {
  let buf = Buffer.alloc(0)
  const waitMore = () => new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(Object.assign(new Error('Handshake cancelled'), { status: 502 }))
      return
    }
    if (socket.destroyed || socket.readableEnded) {
      reject(Object.assign(new Error('Upstream proxy socket closed during handshake'), { status: 502 }))
      return
    }
    const cleanup = () => {
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('end', onEnd)
      socket.off('close', onClose)
      signal.removeEventListener('abort', onAbort)
    }
    const onData = chunk => {
      cleanup()
      buf = buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([buf, chunk])
      resolve()
    }
    const onError = err => {
      cleanup()
      reject(Object.assign(err, { status: 502 }))
    }
    const onEnd = () => {
      cleanup()
      reject(Object.assign(new Error('Upstream proxy closed connection during handshake'), { status: 502 }))
    }
    const onClose = () => {
      cleanup()
      reject(Object.assign(new Error('Upstream proxy socket closed during handshake'), { status: 502 }))
    }
    const onAbort = () => {
      cleanup()
      reject(Object.assign(new Error('Handshake cancelled'), { status: 502 }))
    }
    socket.once('data', onData)
    socket.once('error', onError)
    socket.once('end', onEnd)
    socket.once('close', onClose)
    signal.addEventListener('abort', onAbort, { once: true })
  })

  return {
    async readExact(length) {
      while (buf.length < length) await waitMore()
      const out = buf.subarray(0, length)
      buf = buf.subarray(length)
      return out
    },
    async readUntil(delimiter, maxBytes) {
      while (true) {
        const idx = buf.indexOf(delimiter)
        if (idx !== -1) {
          const out = buf.subarray(0, idx)
          buf = buf.subarray(idx + delimiter.length)
          return out
        }
        if (buf.length > maxBytes) {
          throw Object.assign(new Error('Upstream proxy response headers too large'), { status: 502 })
        }
        await waitMore()
      }
    },
    remainder() {
      return buf
    },
  }
}

// Open an isolated (`new Agent({ keepAlive: false })`) TCP tunnel to the upstream
// proxy's verified IP using an IP-pinned `CONNECT <targetIp>:<targetPort>` authority
// with matching outer `Host` header (RFC 9112 §3.2). Propagates client aborts,
// bounded handshake timeout, and guard shutdown immediately even before the upstream responds.
function openUpstreamConnectTunnel({
  upstreamProxy,
  pinnedUpstream,
  targetAddress,
  targetPort,
  timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  trackSocket,
  trackInflight,
  cancelSource,
  isCancelled,
}) {
  return new Promise((resolve, reject) => {
    const cancelledNow = () => Boolean(
      isCancelled?.()
      || cancelSource?.destroyed
      || cancelSource?.aborted
      || cancelSource?.socket?.destroyed,
    )
    if (cancelledNow()) {
      reject(Object.assign(new Error('CONNECT canceled'), { status: 502 }))
      return
    }
    const authority = `${formatHostForAuthority(targetAddress)}:${targetPort}`
    const proxyHeaders = {
      host: authority,
      ...(upstreamProxy.auth ? { 'proxy-authorization': upstreamProxy.auth } : {}),
    }
    const agent = new Agent({ keepAlive: false })
    const tunnelReq = httpRequest({
      agent,
      host: pinnedUpstream.address,
      port: upstreamProxy.port,
      family: pinnedUpstream.family,
      method: 'CONNECT',
      path: authority,
      headers: proxyHeaders,
    })
    tunnelReq.once('socket', s => trackSocket(s))
    let settled = false
    let timeoutTimer = null
    const clearDeadline = () => {
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer)
        timeoutTimer = null
      }
    }
    const cancel = () => {
      if (settled) return
      settled = true
      finish()
      tunnelReq.destroy()
      agent.destroy()
      reject(Object.assign(new Error('CONNECT canceled'), { status: 502 }))
    }
    const untrack = trackInflight(cancel)
    const onCancel = () => cancel()
    cancelSource?.once?.('close', onCancel)
    cancelSource?.once?.('aborted', onCancel)
    const finish = () => {
      clearDeadline()
      untrack()
      cancelSource?.off?.('close', onCancel)
      cancelSource?.off?.('aborted', onCancel)
    }
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timeoutTimer = null
        if (settled) return
        settled = true
        finish()
        tunnelReq.destroy()
        agent.destroy()
        reject(Object.assign(new Error('Upstream CONNECT timed out'), { status: 504, code: 'ETIMEDOUT' }))
      }, timeoutMs)
      timeoutTimer.unref?.()
    }
    tunnelReq.once('connect', (proxyRes, upstreamSocket, upstreamHead) => {
      trackSocket(upstreamSocket)
      if (settled || cancelledNow() || upstreamSocket.destroyed) {
        upstreamSocket.destroy()
        agent.destroy()
        if (!settled) {
          settled = true
          finish()
          reject(Object.assign(new Error('CONNECT canceled'), { status: 502 }))
        }
        return
      }
      settled = true
      finish()
      if (proxyRes.statusCode !== 200) {
        upstreamSocket.destroy()
        agent.destroy()
        reject(Object.assign(new Error(`Upstream proxy refused CONNECT (${proxyRes.statusCode ?? 502})`), { status: proxyRes.statusCode ?? 502 }))
        return
      }
      resolve({ socket: upstreamSocket, head: upstreamHead })
    })
    tunnelReq.once('error', error => {
      if (settled) return
      settled = true
      finish()
      agent.destroy()
      reject(Object.assign(error, { status: 502 }))
    })
    tunnelReq.once('close', () => {
      if (settled) return
      settled = true
      finish()
      agent.destroy()
      reject(Object.assign(new Error('Upstream proxy closed connection during CONNECT'), { status: 502 }))
    })
    tunnelReq.end()
  })
}

async function openUpstreamTlsConnectTunnel({
  upstreamProxy,
  pinnedUpstream,
  targetAddress,
  targetPort,
  fallbackDelayMs,
  timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  connectSocket,
  trackSocket,
  trackInflight,
  cancelSource,
  isCancelled,
  tlsOptions = {},
}) {
  const cancelledNow = () => Boolean(
    isCancelled?.()
    || cancelSource?.destroyed
    || cancelSource?.aborted
    || cancelSource?.socket?.destroyed,
  )
  if (cancelledNow()) {
    throw Object.assign(new Error('TLS proxy handshake cancelled'), { status: 502 })
  }
  const hasDeadline = Number.isFinite(timeoutMs) && timeoutMs > 0
  const deadline = hasDeadline ? Date.now() + timeoutMs : null
  const remainingMs = () => (deadline === null ? undefined : Math.max(1, deadline - Date.now()))
  const rawSocket = await connectVerifiedTarget({
    addresses: pinnedUpstream.addresses,
    port: upstreamProxy.port,
    fallbackDelayMs,
    timeoutMs: remainingMs(),
    connectSocket,
    trackSocket,
    trackInflight,
    cancelSource,
    isCancelled,
  })
  if (cancelledNow() || rawSocket.destroyed) {
    rawSocket.destroy()
    throw Object.assign(new Error('TLS proxy handshake cancelled'), { status: 502 })
  }
  const controller = new AbortController()
  let tlsSocket = null
  let timedOut = false
  let timeoutTimer = null
  const onCancel = () => {
    controller.abort()
    tlsSocket?.destroy()
    rawSocket.destroy()
  }
  const untrack = trackInflight(onCancel)
  cancelSource?.once?.('aborted', onCancel)
  cancelSource?.once?.('close', onCancel)
  if (deadline !== null) {
    const left = deadline - Date.now()
    if (left <= 0) {
      timedOut = true
      onCancel()
    } else {
      timeoutTimer = setTimeout(() => {
        timeoutTimer = null
        timedOut = true
        onCancel()
      }, left)
      timeoutTimer.unref?.()
    }
  }
  try {
    tlsSocket = await new Promise((resolve, reject) => {
      if (controller.signal.aborted || cancelledNow() || rawSocket.destroyed) {
        rawSocket.destroy()
        reject(Object.assign(new Error('TLS proxy handshake cancelled'), { status: 502 }))
        return
      }
      const sock = trackSocket(tlsConnect({
        socket: rawSocket,
        ...(isIP(upstreamProxy.host) === 0 ? { servername: upstreamProxy.host } : {}),
        ...tlsOptions,
      }))
      const cleanup = () => {
        sock.off('secureConnect', onSecure)
        sock.off('error', onError)
        sock.off('close', onClose)
        controller.signal.removeEventListener('abort', onAbort)
      }
      const onSecure = () => { cleanup(); resolve(sock) }
      const onError = err => { cleanup(); sock.destroy(); reject(Object.assign(err, { status: 502 })) }
      const onClose = () => { cleanup(); sock.destroy(); reject(Object.assign(new Error('TLS proxy closed connection during handshake'), { status: 502 })) }
      const onAbort = () => { cleanup(); sock.destroy(); reject(Object.assign(new Error('TLS proxy handshake cancelled'), { status: 502 })) }
      sock.once('secureConnect', onSecure)
      sock.once('error', onError)
      sock.once('close', onClose)
      controller.signal.addEventListener('abort', onAbort, { once: true })
    })
    if (controller.signal.aborted || cancelledNow() || tlsSocket.destroyed) {
      tlsSocket.destroy()
      throw Object.assign(new Error('TLS proxy handshake cancelled'), { status: 502 })
    }
    const authority = `${formatHostForAuthority(targetAddress)}:${targetPort}`
    const lines = [
      `CONNECT ${authority} HTTP/1.1`,
      `Host: ${authority}`,
      ...(upstreamProxy.auth ? [`Proxy-Authorization: ${upstreamProxy.auth}`] : []),
      '',
      '',
    ]
    const reader = createBufferedReader(tlsSocket, controller.signal)
    tlsSocket.write(lines.join('\r\n'))
    const headerBlock = (await reader.readUntil('\r\n\r\n', MAX_CONNECT_HEADER_BYTES)).toString('latin1')
    const statusMatch = headerBlock.match(/^HTTP\/\d\.\d\s+(\d{3})/i)
    const statusCode = statusMatch ? Number(statusMatch[1]) : 502
    if (statusCode !== 200) {
      tlsSocket.destroy()
      throw Object.assign(new Error(`HTTPS upstream proxy refused CONNECT (${statusCode})`), { status: statusCode })
    }
    if (controller.signal.aborted || cancelledNow() || tlsSocket.destroyed) {
      tlsSocket.destroy()
      throw Object.assign(new Error('TLS proxy handshake cancelled'), { status: 502 })
    }
    return { socket: tlsSocket, head: reader.remainder() }
  } catch (error) {
    tlsSocket?.destroy()
    rawSocket.destroy()
    if (timedOut) {
      throw Object.assign(new Error('HTTPS upstream proxy handshake timed out'), { status: 504, code: 'ETIMEDOUT' })
    }
    throw error
  } finally {
    if (timeoutTimer !== null) clearTimeout(timeoutTimer)
    untrack()
    cancelSource?.off?.('aborted', onCancel)
    cancelSource?.off?.('close', onCancel)
  }
}

async function openUpstreamSocksTunnel({
  upstreamProxy,
  pinnedUpstream,
  pinnedTarget,
  targetHost,
  targetPort,
  fallbackDelayMs,
  timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  connectSocket,
  trackSocket,
  trackInflight,
  cancelSource,
  isCancelled,
}) {
  const cancelledNow = () => Boolean(
    isCancelled?.()
    || cancelSource?.destroyed
    || cancelSource?.aborted
    || cancelSource?.socket?.destroyed,
  )
  if (cancelledNow()) {
    throw Object.assign(new Error('SOCKS proxy handshake cancelled'), { status: 502 })
  }
  const hasDeadline = Number.isFinite(timeoutMs) && timeoutMs > 0
  const deadline = hasDeadline ? Date.now() + timeoutMs : null
  const remainingMs = () => (deadline === null ? undefined : Math.max(1, deadline - Date.now()))
  const socket = await connectVerifiedTarget({
    addresses: pinnedUpstream.addresses,
    port: upstreamProxy.port,
    fallbackDelayMs,
    timeoutMs: remainingMs(),
    connectSocket,
    trackSocket,
    trackInflight,
    cancelSource,
    isCancelled,
  })
  if (cancelledNow() || socket.destroyed) {
    socket.destroy()
    throw Object.assign(new Error('SOCKS proxy handshake cancelled'), { status: 502 })
  }
  const controller = new AbortController()
  let timedOut = false
  let timeoutTimer = null
  const onCancel = () => {
    controller.abort()
    socket.destroy()
  }
  const untrack = trackInflight(onCancel)
  cancelSource?.once?.('aborted', onCancel)
  cancelSource?.once?.('close', onCancel)
  if (deadline !== null) {
    const left = deadline - Date.now()
    if (left <= 0) {
      timedOut = true
      onCancel()
    } else {
      timeoutTimer = setTimeout(() => {
        timeoutTimer = null
        timedOut = true
        onCancel()
      }, left)
      timeoutTimer.unref?.()
    }
  }
  try {
    if (controller.signal.aborted || cancelledNow() || socket.destroyed) {
      throw Object.assign(new Error('SOCKS proxy handshake cancelled'), { status: 502 })
    }
    const reader = createBufferedReader(socket, controller.signal)
    const isSocks5 = upstreamProxy.kind === 'socks5' || upstreamProxy.kind === 'socks5h'
    if (isSocks5) {
      const hasAuth = Boolean(upstreamProxy.username || upstreamProxy.password)
      socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]))
      const greeting = await reader.readExact(2)
      if (greeting[0] !== 0x05) throw Object.assign(new Error('Invalid SOCKS5 greeting version'), { status: 502 })
      if (greeting[1] === 0x02) {
        if (!hasAuth) throw Object.assign(new Error('SOCKS5 proxy requires authentication'), { status: 502 })
        const userBuf = Buffer.from(upstreamProxy.username, 'utf8')
        const passBuf = Buffer.from(upstreamProxy.password, 'utf8')
        if (userBuf.length > 255 || passBuf.length > 255) {
          throw Object.assign(new Error('SOCKS5 credentials exceed 255 bytes'), { status: 502 })
        }
        socket.write(Buffer.concat([Buffer.from([0x01, userBuf.length]), userBuf, Buffer.from([passBuf.length]), passBuf]))
        const authReply = await reader.readExact(2)
        if (authReply[0] !== 0x01 || authReply[1] !== 0x00) {
          throw Object.assign(new Error('SOCKS5 authentication failed'), { status: 502 })
        }
      } else if (greeting[1] !== 0x00) {
        throw Object.assign(new Error(`SOCKS5 proxy selected unsupported auth method ${greeting[1]}`), { status: 502 })
      }
      let addrPart
      const bareHost = normalizeHost(targetHost)
      if (upstreamProxy.kind === 'socks5h' && isIP(bareHost) === 0) {
        const hostBuf = Buffer.from(bareHost, 'utf8')
        if (hostBuf.length > 255) throw Object.assign(new Error('Target hostname exceeds SOCKS5 limit'), { status: 502 })
        addrPart = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf])
      } else {
        const addr = pinnedTarget?.address ?? bareHost
        const family = isIP(addr)
        if (family === 4) {
          addrPart = Buffer.from([0x01, ...addr.split('.').map(Number)])
        } else if (family === 6) {
          const bytes = ipv6ToBytes(addr)
          if (!bytes) throw Object.assign(new Error('Invalid IPv6 target address'), { status: 502 })
          addrPart = Buffer.concat([Buffer.from([0x04]), bytes])
        } else {
          throw Object.assign(new Error('Missing verified IP for SOCKS5 connection'), { status: 502 })
        }
      }
      const portBuf = Buffer.alloc(2)
      portBuf.writeUInt16BE(targetPort, 0)
      socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]))
      const reply = await reader.readExact(4)
      if (reply[0] !== 0x05 || reply[1] !== 0x00) {
        throw Object.assign(new Error(`SOCKS5 CONNECT failed with code ${reply[1]}`), { status: 502 })
      }
      const atyp = reply[3]
      if (atyp === 0x01) {
        await reader.readExact(6)
      } else if (atyp === 0x04) {
        await reader.readExact(18)
      } else if (atyp === 0x03) {
        const lenBuf = await reader.readExact(1)
        await reader.readExact(lenBuf[0] + 2)
      } else {
        throw Object.assign(new Error(`Unsupported SOCKS5 reply ATYP ${atyp}`), { status: 502 })
      }
      if (controller.signal.aborted || cancelledNow() || socket.destroyed) {
        throw Object.assign(new Error('SOCKS proxy handshake cancelled'), { status: 502 })
      }
      return { socket, head: reader.remainder() }
    }
    // SOCKS4 / SOCKS4a
    const portBuf = Buffer.alloc(2)
    portBuf.writeUInt16BE(targetPort, 0)
    const userBuf = Buffer.from(upstreamProxy.username || '', 'utf8')
    const bareHost = normalizeHost(targetHost)
    let payload
    if (upstreamProxy.kind === 'socks4a' && isIP(bareHost) !== 4) {
      payload = Buffer.concat([
        Buffer.from([0x04, 0x01]),
        portBuf,
        Buffer.from([0x00, 0x00, 0x00, 0x01]),
        userBuf,
        Buffer.from([0x00]),
        Buffer.from(bareHost, 'utf8'),
        Buffer.from([0x00]),
      ])
    } else {
      const ipv4Entry = (pinnedTarget?.addresses ?? []).find(entry => isIP(entry.address) === 4)
        ?? (isIP(bareHost) === 4 ? { address: bareHost } : null)
      if (!ipv4Entry) throw Object.assign(new Error('SOCKS4 requires an IPv4 target address'), { status: 502 })
      payload = Buffer.concat([
        Buffer.from([0x04, 0x01]),
        portBuf,
        Buffer.from(ipv4Entry.address.split('.').map(Number)),
        userBuf,
        Buffer.from([0x00]),
      ])
    }
    socket.write(payload)
    const reply = await reader.readExact(8)
    if (reply[0] !== 0x00 || reply[1] !== 0x5a) {
      throw Object.assign(new Error(`SOCKS4 CONNECT failed with code ${reply[1]}`), { status: 502 })
    }
    if (controller.signal.aborted || cancelledNow() || socket.destroyed) {
      throw Object.assign(new Error('SOCKS proxy handshake cancelled'), { status: 502 })
    }
    return { socket, head: reader.remainder() }
  } catch (error) {
    socket.destroy()
    if (timedOut) {
      throw Object.assign(new Error('SOCKS upstream proxy handshake timed out'), { status: 504, code: 'ETIMEDOUT' })
    }
    throw error
  } finally {
    if (timeoutTimer !== null) clearTimeout(timeoutTimer)
    untrack()
    cancelSource?.off?.('aborted', onCancel)
    cancelSource?.off?.('close', onCancel)
  }
}

export async function createBrowserGuardProxy({
  dnsLookup = defaultDnsLookup,
  env,
  systemProxy,
  detectSystemProxy,
  upstreamResolver,
  connectFallbackDelayMs = DEFAULT_CONNECT_FALLBACK_DELAY_MS,
  connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  connectSocket = netConnect,
  tlsOptions,
} = {}) {
  // When callers omit `env` (production standalone launches), honor both `process.env`
  // and OS static system proxies; when tests pass an explicit `env` object, stay isolated
  // from the host machine's live OS settings unless `systemProxy`/`detectSystemProxy` is passed.
  const effectiveEnv = env ?? process.env
  const effectiveConnectTimeoutMs = Number.isFinite(connectTimeoutMs) && connectTimeoutMs > 0
    ? connectTimeoutMs
    : DEFAULT_CONNECT_TIMEOUT_MS
  const readOsProxy = typeof detectSystemProxy === 'function'
    ? detectSystemProxy
    : systemProxy !== undefined
      ? async () => systemProxy
      : env === undefined
        ? () => detectOsSystemProxy()
        : null

  const sockets = new Set()
  const inflightCancels = new Set()
  let closed = false

  const trackSocket = socket => {
    if (sockets.has(socket) || socket.destroyed) return socket
    sockets.add(socket)
    // Lifecycle fallback error guard on every proxy-owned socket until close:
    // prevents uncaught ECONNRESET/EPIPE during Promise handoff gaps or after
    // httpRequest detaches its own error listener on response completion.
    const onLateSocketError = () => {
      if (socket.listenerCount('error') === 1 && !socket.destroyed) socket.destroy()
    }
    socket.on('error', onLateSocketError)
    socket.once('close', () => {
      socket.off('error', onLateSocketError)
      sockets.delete(socket)
    })
    if (closed) socket.destroy()
    return socket
  }

  const trackInflight = cancel => {
    inflightCancels.add(cancel)
    return () => inflightCancels.delete(cancel)
  }

  async function resolveRoute(protocol, host, targetUrl) {
    const fromEnv = upstreamProxyFromEnv(protocol, host, effectiveEnv)
    if (fromEnv !== null) return fromEnv
    if (typeof upstreamResolver === 'function') {
      try {
        const pacResult = await upstreamResolver(targetUrl)
        const candidates = parsePacProxyList(pacResult)
        if (candidates.length > 0) return candidates[0]
      } catch {
        return { kind: 'error', reason: 'Upstream proxy resolver failed' }
      }
    }
    if (readOsProxy) {
      const osProxy = await readOsProxy().catch(() => EMPTY_OS_PROXY)
      return upstreamProxyFromOs(protocol, host, osProxy)
    }
    return { kind: 'direct' }
  }

  async function resolveTargetForRoute(rawHost, route) {
    const bare = normalizeHost(rawHost)
    if (!bare) return { ok: false, status: 400, reason: 'invalid host' }
    if (isMetadataBrowserHost(bare)) return { ok: false, status: 403, reason: 'metadata host blocked' }
    // Remote-DNS SOCKS schemes (`socks5h:` / `socks4a:`) intentionally resolve hostnames at
    // the proxy when local DNS cannot reach or stalls on internal/remote domains; still run
    // a bounded local check so a locally-resolved cloud metadata target is rejected with 403.
    if (route.kind === 'socks5h' || route.kind === 'socks4a') {
      let timer
      const localCheck = await Promise.race([
        resolvePinnedBrowserTarget(rawHost, dnsLookup),
        new Promise(resolve => {
          timer = setTimeout(() => resolve({ ok: false, status: 504, reason: 'local DNS check timed out' }), 1000)
          timer.unref?.()
        }),
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer)
      })
      if (localCheck.status === 403) return localCheck
      return localCheck.ok ? localCheck : { ok: true, address: null, family: 0, addresses: [] }
    }
    return resolvePinnedBrowserTarget(rawHost, dnsLookup)
  }

  async function openTunnelForRoute({ route, pinnedUpstream, pinnedTarget, targetHost, targetPort, cancelSource, isCancelled }) {
    if (route.kind === 'http') {
      return openUpstreamConnectTunnel({
        upstreamProxy: route,
        pinnedUpstream,
        targetAddress: pinnedTarget.address,
        targetPort,
        timeoutMs: effectiveConnectTimeoutMs,
        trackSocket,
        trackInflight,
        cancelSource,
        isCancelled,
      })
    }
    if (route.kind === 'https') {
      return openUpstreamTlsConnectTunnel({
        upstreamProxy: route,
        pinnedUpstream,
        targetAddress: pinnedTarget.address,
        targetPort,
        fallbackDelayMs: connectFallbackDelayMs,
        timeoutMs: effectiveConnectTimeoutMs,
        connectSocket,
        trackSocket,
        trackInflight,
        cancelSource,
        isCancelled,
        tlsOptions,
      })
    }
    return openUpstreamSocksTunnel({
      upstreamProxy: route,
      pinnedUpstream,
      pinnedTarget,
      targetHost,
      targetPort,
      fallbackDelayMs: connectFallbackDelayMs,
      timeoutMs: effectiveConnectTimeoutMs,
      connectSocket,
      trackSocket,
      trackInflight,
      cancelSource,
      isCancelled,
    })
  }

  const server = createServer(async (req, res) => {
    const isRequestGone = () => closed
      || res.destroyed
      || req.socket?.destroyed === true
      || (req.destroyed && !req.complete)
    if (isRequestGone()) return
    if (!isLoopbackRemote(req.socket.remoteAddress)) {
      res.writeHead(403, { connection: 'close' })
      res.end()
      return
    }
    let parsed
    try {
      parsed = new URL(req.url ?? '')
    } catch {
      res.writeHead(400, { connection: 'close' })
      res.end()
      return
    }
    if (parsed.protocol !== 'http:' || parsed.username !== '' || parsed.password !== '') {
      res.writeHead(403, { connection: 'close' })
      res.end()
      return
    }
    const port = Number(parsed.port || 80)
    const upstreamRoute = await resolveRoute('http:', parsed.hostname, parsed.href)
    if (isRequestGone()) return
    if (upstreamRoute.kind === 'error') {
      res.writeHead(502, {
        connection: 'close',
        'content-type': 'text/plain; charset=utf-8',
        'x-ds-bot-proxy-error': 'unsupported-upstream-proxy',
      })
      res.end(upstreamRoute.reason)
      return
    }
    const pinned = await resolveTargetForRoute(parsed.hostname, upstreamRoute)
    if (isRequestGone()) return
    if (!pinned.ok) {
      res.writeHead(pinned.status, { connection: 'close' })
      res.end()
      return
    }

    const upstreamProxy = upstreamRoute.kind !== 'direct' ? upstreamRoute : null
    let pinnedUpstream = null
    let tunnel = null
    let useAbsoluteUpstreamFallback = false
    if (upstreamProxy) {
      pinnedUpstream = await resolvePinnedBrowserTarget(upstreamProxy.host, dnsLookup)
      if (isRequestGone()) return
      if (!pinnedUpstream.ok) {
        res.writeHead(pinnedUpstream.status, { connection: 'close' })
        res.end()
        return
      }
      try {
        tunnel = await openTunnelForRoute({
          route: upstreamProxy,
          pinnedUpstream,
          pinnedTarget: pinned,
          targetHost: parsed.hostname,
          targetPort: port,
          cancelSource: res,
          isCancelled: isRequestGone,
        })
        if (isRequestGone()) {
          tunnel.socket.destroy()
          return
        }
        if (tunnel.socket.destroyed) {
          tunnel.socket.destroy()
          throw Object.assign(new Error('Upstream tunnel closed during handoff'), { status: 502 })
        }
      } catch (error) {
        if (isRequestGone()) return
        // Only fall back to absolute-form HTTP on `http:` proxies when the target is already a literal IP:
        // RFC 9112 §3.2.2 makes upstream HTTP proxies rewrite `Host` from the absolute-URI
        // authority, so using an IP authority for a hostname would silently break virtual hosts.
        if (upstreamProxy.kind === 'http' && (error?.status === 403 || error?.status === 405) && isIP(normalizeHost(parsed.hostname)) !== 0) {
          useAbsoluteUpstreamFallback = true
        } else {
          const isConnectRefused = upstreamProxy.kind === 'http' && (error?.status === 403 || error?.status === 405)
          const status = isConnectRefused ? 502 : (error?.status ?? 502)
          res.writeHead(status, {
            connection: 'close',
            'content-type': 'text/plain; charset=utf-8',
            ...(isConnectRefused ? { 'x-ds-bot-proxy-error': 'upstream-connect-required' } : {}),
          })
          res.end(isConnectRefused
            ? 'Upstream HTTP proxy refused IP-pinned CONNECT tunnel; refusing hostname-unpinned or IP-authority fallback.'
            : (error?.message ?? 'Upstream proxy connection failed'))
          return
        }
      }
    }

    const forwardHeaders = stripHopByHop(req.headers)
    if (!forwardHeaders.host) forwardHeaders.host = parsed.host

    // Always use an isolated non-pooled Agent per request so every request opens a
    // dedicated socket to the verified IP without reusing globalAgent pools or
    // inheriting Node 24's `NODE_USE_ENV_PROXY` globalAgent proxy configuration.
    let directSocket = null
    let fallbackProxySocket = null
    if (!upstreamProxy) {
      if (isRequestGone()) return
      try {
        directSocket = await connectVerifiedTarget({
          addresses: pinned.addresses,
          port,
          fallbackDelayMs: connectFallbackDelayMs,
          timeoutMs: effectiveConnectTimeoutMs,
          connectSocket,
          trackSocket,
          trackInflight,
          cancelSource: res,
          isCancelled: isRequestGone,
        })
        if (isRequestGone()) {
          directSocket.destroy()
          return
        }
        if (directSocket.destroyed) {
          directSocket.destroy()
          res.writeHead(502, { connection: 'close' })
          res.end()
          return
        }
      } catch (error) {
        if (isRequestGone()) return
        res.writeHead(error?.status ?? 502, { connection: 'close' })
        res.end()
        return
      }
    } else if (useAbsoluteUpstreamFallback && pinnedUpstream) {
      if (isRequestGone()) return
      try {
        fallbackProxySocket = await connectVerifiedTarget({
          addresses: pinnedUpstream.addresses,
          port: upstreamProxy.port,
          fallbackDelayMs: connectFallbackDelayMs,
          timeoutMs: effectiveConnectTimeoutMs,
          connectSocket,
          trackSocket,
          trackInflight,
          cancelSource: res,
          isCancelled: isRequestGone,
        })
        if (isRequestGone()) {
          fallbackProxySocket.destroy()
          return
        }
        if (fallbackProxySocket.destroyed) {
          fallbackProxySocket.destroy()
          res.writeHead(502, { connection: 'close' })
          res.end()
          return
        }
      } catch (error) {
        if (isRequestGone()) return
        res.writeHead(error?.status ?? 502, { connection: 'close' })
        res.end()
        return
      }
    }
    if (isRequestGone()) {
      tunnel?.socket?.destroy()
      directSocket?.destroy()
      fallbackProxySocket?.destroy()
      return
    }
    if (tunnel?.socket?.destroyed || directSocket?.destroyed || fallbackProxySocket?.destroyed) {
      tunnel?.socket?.destroy()
      directSocket?.destroy()
      fallbackProxySocket?.destroy()
      res.writeHead(502, { connection: 'close' })
      res.end()
      return
    }
    const requestAgent = new Agent({ keepAlive: false })
    if (tunnel) {
      requestAgent.createConnection = () => {
        if (tunnel.head?.length) tunnel.socket.unshift(tunnel.head)
        return tunnel.socket
      }
    } else if (directSocket) {
      requestAgent.createConnection = () => directSocket
    } else if (fallbackProxySocket) {
      requestAgent.createConnection = () => fallbackProxySocket
    }
    const pinnedAuthority = pinned.address ? `${formatHostForAuthority(pinned.address)}${parsed.port ? `:${port}` : ''}` : ''
    const options = tunnel || directSocket
      ? {
        agent: requestAgent,
        method: req.method,
        path: `${parsed.pathname}${parsed.search}`,
        headers: forwardHeaders,
      }
      : useAbsoluteUpstreamFallback && upstreamProxy && pinnedUpstream
        ? {
          agent: requestAgent,
          host: pinnedUpstream.address,
          port: upstreamProxy.port,
          family: pinnedUpstream.family,
          method: req.method,
          path: `http://${pinnedAuthority}${parsed.pathname}${parsed.search}`,
          headers: upstreamProxy.auth
            ? { ...forwardHeaders, 'proxy-authorization': upstreamProxy.auth }
            : forwardHeaders,
        }
        : {
          agent: requestAgent,
          host: pinned.address,
          port,
          family: pinned.family,
          method: req.method,
          path: `${parsed.pathname}${parsed.search}`,
          headers: forwardHeaders,
        }

    let cleaned = false
    let activeUpstreamRes = null
    let untrackReq = () => {}
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      untrackReq()
      requestAgent.destroy()
    }
    const abortDownstream = () => {
      tunnel?.socket?.destroy()
      directSocket?.destroy()
      fallbackProxySocket?.destroy()
      cleanup()
      if (closed || res.destroyed) return
      if (!res.headersSent) {
        res.writeHead(502, { connection: 'close' })
        res.end()
      } else if (!res.writableEnded) {
        res.destroy()
      }
    }
    const upstream = httpRequest(options, upstreamRes => {
      activeUpstreamRes = upstreamRes
      if (isRequestGone()) {
        upstreamRes.destroy()
        abortDownstream()
        return
      }
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
      upstreamRes.on('error', abortDownstream)
      upstreamRes.on('aborted', abortDownstream)
      upstreamRes.on('close', () => {
        if (!upstreamRes.complete) abortDownstream()
      })
      upstreamRes.pipe(res)
    })
    upstream.once('socket', s => trackSocket(s))
    untrackReq = trackInflight(() => {
      activeUpstreamRes?.destroy()
      upstream.destroy()
      tunnel?.socket?.destroy()
      directSocket?.destroy()
      fallbackProxySocket?.destroy()
      requestAgent.destroy()
    })
    upstream.on('error', abortDownstream)
    res.once('close', () => {
      if (!res.writableFinished) {
        activeUpstreamRes?.destroy()
        upstream.destroy()
        tunnel?.socket?.destroy()
        directSocket?.destroy()
        fallbackProxySocket?.destroy()
      }
      cleanup()
    })
    req.on('aborted', () => {
      activeUpstreamRes?.destroy()
      upstream.destroy()
      tunnel?.socket?.destroy()
      directSocket?.destroy()
      fallbackProxySocket?.destroy()
      cleanup()
    })
    req.pipe(upstream)
  })

  server.on('connection', trackSocket)

  const connectErrorLine = error => (
    error?.status === 504
      ? '504 Gateway Timeout'
      : `${error?.status ?? 502} Bad Gateway`
  )

  server.on('connect', async (req, clientSocket, head) => {
    trackSocket(clientSocket)
    if (closed || clientSocket.destroyed || clientSocket.readableEnded) {
      clientSocket.destroy()
      return
    }
    if (!isLoopbackRemote(clientSocket.remoteAddress)) {
      endConnectWithError(clientSocket, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    const target = parseAuthority(req.url, 443)
    if (!target) {
      endConnectWithError(clientSocket, 'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }
    const initialHead = head?.length ? head : null
    if ((initialHead?.length ?? 0) > MAX_CONNECT_EARLY_DATA_BYTES) {
      endConnectWithError(clientSocket, 'HTTP/1.1 413 Payload Too Large\r\nConnection: close\r\n\r\n')
      return
    }

    // Node's `http.Server` enables `allowHalfOpen: true`, so a CONNECT client that
    // disconnects during routing, DNS, or upstream dial emits `end` (`readableEnded`)
    // without destroying the socket — and if the client also wrote early tunnel data
    // before disconnecting, Node will not emit `end` until those bytes are consumed.
    // Drain and cap early tunnel data while waiting so FIN triggers `end` immediately,
    // then flush `head` + buffered chunks in order before handing off to `pipe()`.
    let clientEndedBeforeTunnel = false
    let earlyBytes = initialHead?.length ?? 0
    const earlyChunks = []
    let earlyActive = true

    function cleanupEarlyConnect() {
      if (!earlyActive) return
      earlyActive = false
      if (!clientSocket.destroyed) clientSocket.pause()
      clientSocket.off('data', onClientEarlyData)
      clientSocket.off('end', onClientEarlyEnd)
      clientSocket.off('close', cleanupEarlyConnect)
      earlyChunks.length = 0
    }
    function failConnect(payload) {
      cleanupEarlyConnect()
      endConnectWithError(clientSocket, payload)
    }
    function onClientEarlyEnd() {
      clientEndedBeforeTunnel = true
      cleanupEarlyConnect()
      if (!clientSocket.destroyed) clientSocket.destroy()
    }
    function onClientEarlyData(chunk) {
      if (!earlyActive) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (buf.length === 0) return
      if (earlyBytes + buf.length > MAX_CONNECT_EARLY_DATA_BYTES) {
        clientEndedBeforeTunnel = true
        failConnect('HTTP/1.1 413 Payload Too Large\r\nConnection: close\r\n\r\n')
        return
      }
      earlyBytes += buf.length
      earlyChunks.push(buf)
    }

    const isClientGone = () => closed || clientEndedBeforeTunnel || clientSocket.destroyed || clientSocket.readableEnded
    const bridgeConnectTunnel = async (upstreamSocket, upstreamHead) => {
      // Pause before detaching the temporary listener so bytes arriving during handoff
      // stay queued in `clientSocket` and flush strictly after `head` + `earlyChunks`.
      if (!clientSocket.destroyed) clientSocket.pause()
      const bufferedEarly = earlyChunks.slice()
      cleanupEarlyConnect()
      if (isClientGone()) {
        upstreamSocket.destroy()
        return
      }
      if (upstreamSocket.destroyed) {
        upstreamSocket.destroy()
        endConnectWithError(clientSocket, 'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
        return
      }
      let clientTeardownStarted = false
      const closeClientAfterUpstreamEnd = () => {
        if (clientTeardownStarted) return
        clientTeardownStarted = true
        if (clientSocket.destroyed) return
        if (closed || !upstreamSocket.readableEnded) {
          clientSocket.destroy()
          return
        }
        // `upstreamSocket` ended cleanly before or after `clientSocket.pipe(upstreamSocket)`.
        // Resume the allowHalfOpen `clientSocket` so unread client bytes (e.g. TLS close_notify)
        // and FIN drain, and destroy it once the flushed response finishes so the server FD
        // cannot stay parked in `sockets`.
        clientSocket.resume()
        if (clientSocket.writableFinished) {
          clientSocket.destroy()
        } else if (clientSocket.writableEnded) {
          clientSocket.once('finish', () => {
            if (!clientSocket.destroyed) clientSocket.destroy()
          })
        } else if (clientSocket.writable) {
          try {
            clientSocket.end(() => {
              if (!clientSocket.destroyed) clientSocket.destroy()
            })
          } catch {
            if (!clientSocket.destroyed) clientSocket.destroy()
          }
        } else {
          clientSocket.destroy()
        }
      }
      const onUpstreamClose = () => {
        closeClientAfterUpstreamEnd()
      }
      upstreamSocket.on('error', () => {
        if (!clientSocket.destroyed) clientSocket.destroy()
        if (!upstreamSocket.destroyed) upstreamSocket.destroy()
      })
      clientSocket.once('close', () => {
        upstreamSocket.off('close', onUpstreamClose)
        if (!upstreamSocket.destroyed) upstreamSocket.destroy()
      })
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (upstreamHead?.length) clientSocket.write(upstreamHead)
      upstreamSocket.pipe(clientSocket)

      const shouldAbortPrePipe = () => (
        closed || clientSocket.destroyed || upstreamSocket.destroyed || upstreamSocket.writableEnded
      )
      const abortPrePipe = () => {
        if (!upstreamSocket.destroyed) upstreamSocket.destroy()
        closeClientAfterUpstreamEnd()
      }
      const prePipeChunks = initialHead ? [initialHead, ...bufferedEarly] : bufferedEarly
      for (const chunk of prePipeChunks) {
        if (shouldAbortPrePipe()) {
          abortPrePipe()
          return
        }
        if (!upstreamSocket.write(chunk)) {
          const drained = await waitForWritableDrain(upstreamSocket, clientSocket)
          if (!drained || shouldAbortPrePipe()) {
            abortPrePipe()
            return
          }
        }
      }
      if (shouldAbortPrePipe()) {
        abortPrePipe()
        return
      }
      clientSocket.pipe(upstreamSocket)
      // Register after `clientSocket.pipe(upstreamSocket)` so `pipe`'s `close` -> `unpipe()`
      // -> `pause()` runs first and `closeClientAfterUpstreamEnd()` re-resumes `clientSocket`.
      upstreamSocket.once('close', onUpstreamClose)
      if (upstreamSocket.destroyed) closeClientAfterUpstreamEnd()
    }

    clientSocket.once('end', onClientEarlyEnd)
    clientSocket.once('close', cleanupEarlyConnect)
    clientSocket.on('data', onClientEarlyData)

    try {
      const targetUrl = `https://${formatHostForAuthority(target.host)}:${target.port}/`
      const upstreamRoute = await resolveRoute('https:', target.host, targetUrl)
      if (isClientGone()) return
      if (upstreamRoute.kind === 'error') {
        failConnect('HTTP/1.1 502 Bad Gateway\r\nX-DS-Bot-Proxy-Error: unsupported-upstream-proxy\r\nConnection: close\r\n\r\n')
        return
      }
      const pinned = await resolveTargetForRoute(target.host, upstreamRoute)
      if (isClientGone()) return
      if (!pinned.ok) {
        const line = pinned.status === 403 ? '403 Forbidden' : '502 Bad Gateway'
        failConnect(`HTTP/1.1 ${line}\r\nConnection: close\r\n\r\n`)
        return
      }

      const upstreamProxy = upstreamRoute.kind !== 'direct' ? upstreamRoute : null
      if (upstreamProxy) {
        const pinnedUpstream = await resolvePinnedBrowserTarget(upstreamProxy.host, dnsLookup)
        if (isClientGone()) return
        if (!pinnedUpstream.ok) {
          const line = pinnedUpstream.status === 403 ? '403 Forbidden' : '502 Bad Gateway'
          failConnect(`HTTP/1.1 ${line}\r\nConnection: close\r\n\r\n`)
          return
        }
        try {
          const tunnel = await openTunnelForRoute({
            route: upstreamProxy,
            pinnedUpstream,
            pinnedTarget: pinned,
            targetHost: target.host,
            targetPort: target.port,
            cancelSource: clientSocket,
            isCancelled: isClientGone,
          })
          await bridgeConnectTunnel(tunnel.socket, tunnel.head)
        } catch (error) {
          if (!isClientGone()) {
            failConnect(`HTTP/1.1 ${connectErrorLine(error)}\r\nConnection: close\r\n\r\n`)
          } else {
            cleanupEarlyConnect()
          }
        }
        return
      }

      try {
        const upstreamSocket = await connectVerifiedTarget({
          addresses: pinned.addresses,
          port: target.port,
          fallbackDelayMs: connectFallbackDelayMs,
          timeoutMs: effectiveConnectTimeoutMs,
          connectSocket,
          trackSocket,
          trackInflight,
          cancelSource: clientSocket,
          isCancelled: isClientGone,
        })
        await bridgeConnectTunnel(upstreamSocket, null)
      } catch (error) {
        if (!isClientGone()) {
          failConnect(`HTTP/1.1 ${connectErrorLine(error)}\r\nConnection: close\r\n\r\n`)
        } else {
          cleanupEarlyConnect()
        }
      }
    } finally {
      cleanupEarlyConnect()
    }
  })

  // Plain non-CONNECT Upgrade requests (if any) are refused; Chromium uses CONNECT for ws:/wss:.
  server.on('upgrade', (_req, socket) => {
    endConnectWithError(socket, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0

  return {
    // Deliberately omit username/password: Playwright 1.64 applies proxy credentials as
    // origin-unscoped httpCredentials, which would leak to website 401 challenges.
    // The proxy binds strictly to 127.0.0.1 and holds no secrets.
    proxy: {
      server: `http://127.0.0.1:${port}`,
      // `<-loopback>` disables Chromium's implicit bypass of link-local `169.254.0.0/16`
      // so literal metadata IPs also pass through the guard proxy (including from Web
      // Workers), while explicitly keeping localhost/*.localhost/127.0.0.1/[::1] direct for previews.
      bypass: '<-loopback>,localhost,.localhost,127.0.0.1,[::1]',
    },
    get activeSocketCount() {
      return sockets.size
    },
    async close() {
      if (closed) return
      closed = true
      for (const cancel of Array.from(inflightCancels)) cancel()
      inflightCancels.clear()
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise(resolve => server.close(() => resolve()))
    },
  }
}
