// Shared production WebSocket for the stream platforms. Every gateway here is a
// long-lived connection, and Node's built-in WebSocket cannot drop one for good:
// it only has close(), which waits for the peer's close handshake, so a gateway
// that accepts the upgrade, never speaks and blackholes close frames keeps its
// TCP socket open on every reconnect forever — the reconnect loop leaks one
// socket each round. The `ws` package speaks the same standard interface
// (constructor, addEventListener, readyState, send, close) and adds terminate(),
// which destroys the transport at once. It also answers a close frame it
// already received even when the FIN never comes: terminate() then still fires
// 'close' with the peer's real close code instead of an abnormal 1006, so a
// fatal close code is never lost to a half-dead transport.
import { Agent as HttpAgent } from 'node:http'
import { Agent as HttpsAgent } from 'node:https'
import { connect as connectTcp, isIP } from 'node:net'
import { connect as connectTls } from 'node:tls'

// ---------------------------------------------------------------- proxy support
//
// `ws` opens its own TCP connection, so it never saw the proxy the built-in
// WebSocket honored: the host process routes fetch (and what was undici's
// WebSocket) through the environment's HTTP(S)_PROXY, and behind a corporate
// proxy — the normal way to reach Discord — the REST half connects while
// every gateway socket dies on a direct dial. The class loadWs() hands out
// therefore routes its own connections through the same environment, with the
// semantics Node's built-in WebSocket gets from undici (verified against
// Node 24, which is also what dsh-http-proxy resolves for its own routing):
//
// - ws:/wss: read http_proxy|HTTP_PROXY and https_proxy|HTTPS_PROXY first,
//   lowercase shadowing uppercase even when blank; a missing https value
//   falls back to the http one. all_proxy is NOT read: NODE_USE_ENV_PROXY
//   ignores it, so matching it would diverge from fetch in a child dsh that
//   never installed dsh-http-proxy's own normalization.
// - A value that is not an http:/https: URL names no proxy for its scheme
//   (typically a SOCKS proxy exported for other tools) and is not fallen
//   back from: the dial the built-in WebSocket would make is direct.
// - no_proxy|NO_PROXY (lowercase first, comma or whitespace separated)
//   bypasses on exact host, dot-suffix domain (entry `example.com` or
//   `.example.com` matches both `example.com` and `sub.example.com`, never
//   `notexample.com`), bare `*` (optionally `*:port`), an optional `:port`
//   suffix, and bracketed IPv6 — the modern undici/dsh reading, not the
//   exact-match-only reading Node 22's bundled undici still ships. (Dsh's
//   own normalization additionally bypasses loopback by writing it into
//   no_proxy, so no implicit loopback rule is duplicated here.)
// - The tunnel is HTTP CONNECT for ws: and wss: alike — the only form a
//   CONNECT proxy can carry an upgrade through, and what the desktop app's
//   own proxy bridge answers — with Proxy-Authorization from credentials in
//   the proxy URL, and TLS for a wss: target layered on the tunnel after the
//   200, carrying the caller's ca/rejectUnauthorized and SNI for hostnames
//   only, exactly as ws's own direct tls.connect does.

// How long the CONNECT exchange and TLS wrap may take before the tunnel is
// destroyed: long enough for a congested proxy, short enough that the
// platforms' own 30s socket deadline never has to inherit a stalled dial.
export const CONNECT_TIMEOUT_MS = 15_000

const MAX_PROXY_HEADER_BYTES = 16 * 1024

const envEntry = (env, lower) => env[lower] ?? env[lower.toUpperCase()]

const stripHostBrackets = (host) => host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host

const formatHost = (host) => host.includes(':') ? `[${host}]` : host

// The proxy URL one scheme's environment names, or undefined for a direct
// connection. The slot selection copies undici exactly, blank lowercase
// shadowing included: the lowercase name claims the slot whenever it exists
// — even empty — and only a truly missing lowercase falls to the uppercase;
// a slot that ends blank or absent (never one holding an unusable value)
// then falls through to the fallback undici applies, the https scheme
// inheriting the http proxy. The reverse fallback never happens.
export const resolveProxyEnv = (env, secure) => {
  // A slot is present when the environment names it with a non-blank value.
  // Blank counts as absent — undici's blank lowercase shadows the uppercase
  // either way, and a blank slot never constructs an agent, so the https
  // fallback behind it sees the same nothing undici sees. A present slot
  // blocks the fallback even when its value turns out unusable: a scheme
  // the user pointed at a SOCKS or malformed proxy must go direct rather
  // than silently tunnel through another scheme's proxy.
  const slot = (lower) => {
    const raw = envEntry(env, lower)
    if (typeof raw !== 'string' || raw.trim() === '') return { present: false }
    return { present: true, raw: raw.trim() }
  }
  const parse = (raw) => {
    let parsed
    try { parsed = new URL(raw.includes('://') ? raw : `http://${raw}`) } catch { return undefined }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    if (!parsed.hostname) return undefined
    let username = ''
    let password = ''
    try {
      username = parsed.username ? decodeURIComponent(parsed.username) : ''
      password = parsed.password ? decodeURIComponent(parsed.password) : ''
    } catch { return undefined }
    return {
      protocol: parsed.protocol,
      host: stripHostBrackets(parsed.hostname),
      port: parsed.port !== '' ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80),
      username,
      password,
    }
  }
  const own = slot(secure ? 'https_proxy' : 'http_proxy')
  if (own.present) return parse(own.raw)
  if (!secure) return undefined
  const fallback = slot('http_proxy')
  return fallback.present ? parse(fallback.raw) : undefined
}

const canonicalHost = (raw) => {
  const host = stripHostBrackets(String(raw ?? '').toLowerCase().replace(/\.$/u, ''))
  if (host === '') return ''
  if (isIP(host) === 6) {
    try { return stripHostBrackets(new URL(`http://[${host}]/`).hostname) } catch { return '' }
  }
  return host
}

const parseValidPort = (text) => {
  if (!/^\d+$/u.test(text)) return undefined
  const port = Number(text)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined
}

const splitRuleHostPort = (entry) => {
  if (entry.startsWith('[')) {
    const end = entry.indexOf(']')
    if (end === -1) return null
    const host = entry.slice(1, end).toLowerCase()
    if (host === '' || isIP(host) !== 6) return null
    const rest = entry.slice(end + 1)
    if (rest === '') return { host, port: undefined }
    if (!rest.startsWith(':')) return null
    const port = parseValidPort(rest.slice(1))
    if (port === undefined) return null
    return { host, port }
  }
  // A bare IPv6 literal carries several colons and no port, so only a
  // single-colon entry can be host:port.
  const colon = entry.indexOf(':')
  if (colon !== -1 && entry.indexOf(':', colon + 1) === -1) {
    const port = parseValidPort(entry.slice(colon + 1))
    if (port === undefined) return null
    return { host: entry.slice(0, colon).toLowerCase(), port }
  }
  return { host: entry.toLowerCase(), port: undefined }
}

// Whether no_proxy exempts one target. Entries are lowercase-normalized by
// the host already (dsh publishes its own normalized list); every entry is
// normalized again here because a hand-exported environment never went
// through that normalization: trailing root dots, IPv6 forms, and case all
// compare clean.
export const proxyBypassed = (noProxy, host, port) => {
  if (typeof noProxy !== 'string' || noProxy.trim() === '') return false
  const target = canonicalHost(host)
  if (!target) return false
  for (const raw of noProxy.split(/[,\s]+/u)) {
    const entry = raw.trim()
    if (!entry) continue
    const parsedRule = splitRuleHostPort(entry)
    if (parsedRule === null) continue
    const { host: ruleHostRaw, port: rulePort } = parsedRule
    if (rulePort !== undefined && Number(port) !== rulePort) continue
    // A leading `.` or `*.` means the same suffix rule: it matches the apex
    // itself together with every subdomain — the reading Node 24's undici and
    // dsh-http-proxy share, which keeps ws on the same route as fetch
    // wherever the environment reaches both.
    const rule = canonicalHost(ruleHostRaw.replace(/^\*?\./u, ''))
    if (!rule) continue
    if (rule === '*') return true
    if (target === rule || target.endsWith(`.${rule}`)) return true
  }
  return false
}

// The proxy one ws:/wss: target goes through under the process environment,
// or undefined for a direct connection. Read at construction time: a hot-
// switched policy applies to the next socket, never retroactively.
export const proxyForTarget = (target, env = process.env) => {
  if (proxyBypassed(envEntry(env, 'no_proxy'), target.host, target.port)) return undefined
  return resolveProxyEnv(env, target.secure)
}

// The target a ws constructor call points at, normalized the way ws itself
// normalizes it (http:→ws:, https:→wss:) before dialing. Returns undefined
// for anything ws's constructor would reject or for the server-side null
// address; the constructor's own error then carries the failure.
export const parseSocketTarget = (address) => {
  if (typeof address !== 'string' && !(address instanceof URL)) return undefined
  let parsed
  try { parsed = new URL(address instanceof URL ? address.href : address) } catch { return undefined }
  if (parsed.protocol === 'http:') parsed.protocol = 'ws:'
  else if (parsed.protocol === 'https:') parsed.protocol = 'wss:'
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return undefined
  const secure = parsed.protocol === 'wss:'
  return {
    secure,
    host: stripHostBrackets(parsed.hostname),
    port: parsed.port !== '' ? Number(parsed.port) : (secure ? 443 : 80),
  }
}

// One event must settle the socket step exactly once, whether it comes as the
// event, an error, or the socket closing first — a proxy socket destroyed
// from outside (the abort teardown) reaches the handshake as 'close', not as
// a transport error.
const waitSocketEvent = (socket, event, failure) => new Promise((resolve, reject) => {
  const done = (fn, value) => {
    cleanup()
    fn(value)
  }
  const onEvent = () => done(resolve, socket)
  const onError = error => done(reject, error)
  const onClose = () => done(reject, new Error(failure))
  function cleanup() {
    socket.off(event, onEvent)
    socket.off('error', onError)
    socket.off('close', onClose)
  }
  socket.once(event, onEvent)
  socket.once('error', onError)
  socket.once('close', onClose)
})

// Reads the proxy's answer byte by byte in paused mode, never pulling a byte
// of the tunneled protocol out of the socket's internal buffer: bytes the
// target already sent coalesced into the same segment stay buffered, where
// Node's HTTP parser picks them up natively once the socket is handed over.
// Flowing-mode reads plus socket.unshift() corrupt or hang that handover, so
// they are never used here. The dial-wide timer is the caller's; the read
// itself only fails on error/close or a header block beyond the size cap.
const readProxyStatus = (socket) => new Promise((resolve, reject) => {
  let buf = Buffer.allocUnsafe(2048)
  let len = 0
  const finish = (fn, value) => {
    cleanup()
    fn(value)
  }
  const drain = () => {
    let chunk
    while ((chunk = socket.read(1)) !== null) {
      if (len === buf.length) {
        const grown = Buffer.allocUnsafe(Math.min(buf.length * 2, MAX_PROXY_HEADER_BYTES + 1))
        buf.copy(grown, 0, 0, len)
        buf = grown
      }
      buf[len] = chunk[0]
      len += 1
      if (len >= 4
        && buf[len - 4] === 0x0d && buf[len - 3] === 0x0a
        && buf[len - 2] === 0x0d && buf[len - 1] === 0x0a) {
        const head = buf.subarray(0, len - 4).toString('latin1')
        const match = /^HTTP\/\d\.\d (\d{3})(?:[ \t].*)?$/u.exec(head.split('\r\n')[0] ?? '')
        if (!match) {
          finish(reject, new Error('the proxy answered the CONNECT with a malformed response'))
          return
        }
        finish(resolve, Number(match[1]))
        return
      }
      if (len > MAX_PROXY_HEADER_BYTES) {
        finish(reject, new Error('the proxy CONNECT response headers exceed the size cap'))
        return
      }
    }
  }
  const onError = error => finish(reject, error)
  const onClose = () => finish(reject, new Error('the proxy closed before answering the CONNECT'))
  const onEnd = onClose
  function cleanup() {
    socket.off('readable', drain)
    socket.off('error', onError)
    socket.off('close', onClose)
    socket.off('end', onEnd)
  }
  socket.on('readable', drain)
  socket.once('error', onError)
  socket.once('close', onClose)
  socket.once('end', onEnd)
  drain()
})

// Dials target through proxy with an HTTP CONNECT tunnel: TCP (TLS when the
// proxy URL is https:) to the proxy, the CONNECT exchange, and for a secure
// target the TLS wrap of the tunnel with the same options ws would hand a
// direct tls.connect — including ca/rejectUnauthorized and SNI only for real
// hostnames, never an IP literal. `state.socket` tracks the live transport as
// it changes hands so the abort teardown in the agent destroys exactly the
// socket the dial is inside of, immediately rather than when the dial would
// have timed out on its own. Every failure destroys the transport before it
// reaches the callback; a tunnel that completed is owned by the agent.
const dialTunnel = async (proxy, options, secureTarget, tlsOptions, state) => {
  const servername = isIP(proxy.host) === 0 ? proxy.host : undefined
  // A TLS proxy verifies against the same trust the caller configured for
  // the connection: a corporate proxy that terminates TLS with its own
  // certificate authority is exactly the deployment an https: proxy URL
  // names, and the caller's ca/rejectUnauthorized/cert/key must reach that
  // handshake as much as the target's.
  const clientTls = {}
  for (const key of ['ca', 'rejectUnauthorized', 'cert', 'key', 'passphrase']) {
    if (tlsOptions[key] !== undefined) clientTls[key] = tlsOptions[key]
  }
  const raw = proxy.protocol === 'https:'
    ? connectTls({ ...clientTls, host: proxy.host, port: proxy.port, ...(servername !== undefined ? { servername } : {}) })
    : connectTcp({ host: proxy.host, port: proxy.port })
  state.socket = raw
  raw.setNoDelay(true)
  const timeout = setTimeout(() => raw.destroy(new Error('the proxy CONNECT timed out')), CONNECT_TIMEOUT_MS)
  timeout.unref?.()
  try {
    await waitSocketEvent(raw, proxy.protocol === 'https:' ? 'secureConnect' : 'connect', 'the proxy connection closed before connecting')
    const authority = `${formatHost(options.host)}:${String(options.port)}`
    const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`]
    if (proxy.username !== '' || proxy.password !== '') {
      lines.push(`Proxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64')}`)
    }
    lines.push('Proxy-Connection: Keep-Alive', '', '')
    raw.write(lines.join('\r\n'))
    const status = await readProxyStatus(raw)
    if (status < 200 || status >= 300) {
      throw new Error(`the proxy rejected the CONNECT with status ${String(status)}`)
    }
    if (!secureTarget) return raw
    // TLS over the established tunnel. The connect options ws prepared for
    // the request are passed wholesale — the same keys ws's own tlsConnect
    // would see — with socket/host/servername replaced by the tunnel's. As
    // in ws, servername is suppressed entirely for an IP-literal target
    // rather than sent as forbidden IP SNI, and host rides along because
    // Node verifies against servername ?? host.
    const targetHost = stripHostBrackets(String(options.host ?? ''))
    const targetServername = isIP(targetHost) === 0 && targetHost !== '' ? targetHost : undefined
    const secure = connectTls({
      ...tlsOptions,
      socket: raw,
      host: targetHost,
      servername: targetServername,
      path: undefined,
    })
    state.socket = secure
    await waitSocketEvent(secure, 'secureConnect', 'the TLS handshake over the proxy tunnel closed early')
    return secure
  } catch (error) {
    state.socket?.destroy()
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

// One agent per socket: ws forwards it to http(s).request, and because the
// request carries an explicit agent Node never consults ws's own default
// createConnection — the agent's createSocket is the only dialer. The dial
// itself is asynchronous, so nothing is returned synchronously (a socket
// handed back before CONNECT finished would receive the WebSocket upgrade
// bytes ahead of the CONNECT answer). createSocket — not createConnection —
// is the override because only it sees the request: its listeners are what
// reclaim the in-flight proxy socket the moment close(), terminate() or a
// handshake abort kills the request mid-tunnel. Both events are needed
// because Node splits the death of a socket-less request in two: abort()
// emits 'abort' at once but no 'close' yet — the 'close' waits for the
// dial's late answer — while a plain destroy() can end the request without
// an 'abort'. Whichever arrives first destroys the transport immediately;
// the dial's own machinery then rejects on the dead socket instead of
// waiting out the proxy. Once the callback hands the tunnel over, Node owns
// it (destroying it on an aborted or upgraded request), and the listeners
// are gone before the request's natural close can misfire.
const connectAgentClass = (base) => class extends base {
  constructor(proxy, secureTarget) {
    super()
    this.proxyTarget = { proxy, secureTarget }
  }
  createSocket(req, options, callback) {
    const { proxy, secureTarget } = this.proxyTarget
    if (req.destroyed || req.aborted) {
      callback(new Error('the proxy CONNECT request was aborted'))
      return
    }
    const state = { socket: undefined }
    let adopted = false
    const orphan = () => {
      if (!adopted) state.socket?.destroy()
    }
    const release = () => {
      req.off('abort', orphan)
      req.off('close', orphan)
      req.off('socket', onAssigned)
    }
    const onAssigned = () => {
      adopted = true
      release()
    }
    req.once('abort', orphan)
    req.once('close', orphan)
    req.once('socket', onAssigned)
    dialTunnel(proxy, options, secureTarget, options, state).then(
      (socket) => {
        if (req.destroyed || req.aborted) {
          release()
          socket.destroy()
          callback(new Error('the proxy CONNECT request was aborted'))
          return
        }
        // Keep orphan listeners armed until Node confirms adoption via req's
        // 'socket' event. If terminate() fires between callback() and adoption,
        // Node emits 'free' instead of adopting — because createSocket bypassed
        // the base Agent pool, destroy any freed socket explicitly here.
        const onFree = () => {
          if (!adopted) {
            release()
            socket.destroy()
          }
        }
        socket.once('free', onFree)
        req.once('socket', () => socket.off('free', onFree))
        callback(null, socket)
        if (!adopted && (req.destroyed || req.aborted)) {
          release()
          socket.off('free', onFree)
          socket.destroy()
        }
      },
      (error) => {
        release()
        callback(error)
      },
    )
  }
}

const HttpConnectAgent = connectAgentClass(HttpAgent)
const HttpsConnectAgent = connectAgentClass(HttpsAgent)

// Wraps ws's WebSocket so a construction without explicit transport options
// (no agent, no createConnection — every platform caller here) tunnels
// through the environment's proxy when one applies. The argument
// normalization mirrors ws's own constructor exactly, so caller-visible
// behavior is unchanged whenever no proxy applies: no agent is injected and
// the connection is the same direct dial ws always made. A caller that
// injects its own transport keeps it untouched, which is also why a test's
// own env.WebSocket never sees any of this: socketClass() hands the test's
// class straight through without wrapping it.
export const proxiedSocketClass = (WsClass) => class extends WsClass {
  constructor(address, protocols, options) {
    let protos = protocols
    let opts = options
    if (protos === undefined) protos = []
    else if (!Array.isArray(protos)) {
      if (typeof protos === 'object' && protos !== null) {
        opts = protos
        protos = []
      } else {
        protos = [protos]
      }
    }
    if (address !== null && opts?.agent === undefined && opts?.createConnection === undefined) {
      const target = parseSocketTarget(address)
      const proxy = target === undefined ? undefined : proxyForTarget(target)
      if (proxy !== undefined) {
        const AgentClass = target.secure ? HttpsConnectAgent : HttpConnectAgent
        super(address, protos, { ...opts, agent: new AgentClass(proxy, target.secure) })
        return
      }
    }
    super(address, protos, opts)
  }
}

// One shared promise per producer: callers in flight at the same time
// deduplicate onto it, a resolved value stays cached for good, and a rejection
// clears the cache so the next caller tries again instead of re-using a
// failure. A load that never settles keeps its entry either way — there is
// nothing better to hand out.
export const cacheSettled = (produce) => {
  let cached
  return () => {
    cached ??= produce().then(
      value => value,
      (error) => { cached = undefined; throw error },
    )
    return cached
  }
}

// Loaded on first socket so plugin startup skips `ws` when no stream platform
// is in use. The rejection must not be cached either: one transient resolution
// failure (a corrupted read, a half-written install) cannot be allowed to
// poison every socket the process ever opens. What it hands out is the
// proxy-aware wrapper: production sockets must route like the rest of the
// host's outbound traffic, and the wrapper is a no-op whenever no proxy
// environment applies or the caller brought its own transport.
export const loadWs = cacheSettled(() => import('ws').then(mod => proxiedSocketClass(mod.default)))

// A test's own WebSocket class wins. Anything else — undefined, or Node's
// built-in passed straight through by the host — is replaced by `ws`, which is
// the only implementation that can drop a blackholed connection for good.
export const socketClass = (env) => env.WebSocket !== undefined && env.WebSocket !== null && env.WebSocket !== globalThis.WebSocket
  ? Promise.resolve(env.WebSocket)
  : loadWs()

// How long a polite close() gets before the transport is destroyed anyway: long
// enough for a healthy peer to finish the close handshake (and for a close frame
// carrying a fatal code to be delivered), short enough that a blackholed peer
// does not pin the socket for long. The timer is unref'd: a teardown in flight
// must never hold the process open. Exported because the reconnect fallback of
// a dropped socket is sized from it: that fallback must fire only after the
// grace window has had its chance to deliver the real close code.
export const CLOSE_GRACE_MS = 1_000

// Tearing a socket down for good. close() is sent first so a healthy peer sees
// a proper close handshake and a fake socket in a test only ever needs close();
// when the implementation can terminate() and the close handshake has not
// finished inside the grace window, the transport is destroyed so the socket
// (and its file descriptor) is reclaimed even against a peer that blackholes
// close frames. A socket with no terminate() is all a standard or fake socket
// can do: close() and hope. Already-closed and never-opened sockets are safe —
// close() on them either no-ops or aborts the handshake.
export const closeOrTerminate = (target, code, reason, graceMs = CLOSE_GRACE_MS) => {
  if (target === undefined || target === null) return
  try { target.close(code, reason) } catch { /* already gone */ }
  if (typeof target.terminate !== 'function') return
  if (target.readyState === 3) return
  // The grace timer pins the socket object until it fires, so a close that
  // finishes inside the window must cancel it: a healthy connection churning
  // sockets would otherwise hold every one of them alive for a full second
  // past its natural end. The one-shot listener is removed again from whichever
  // side runs second, so it never outlives its need either.
  let timer
  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    if (typeof target.removeEventListener === 'function') target.removeEventListener('close', cancel)
    else if (typeof target.removeListener === 'function') target.removeListener('close', cancel)
  }
  if (typeof target.addEventListener === 'function') target.addEventListener('close', cancel, { once: true })
  else if (typeof target.once === 'function') target.once('close', cancel)
  else if (typeof target.on === 'function') target.on('close', cancel)
  timer = setTimeout(() => {
    cancel()
    try {
      if (target.readyState !== 3) target.terminate()
    } catch { /* already gone */ }
  }, graceMs)
  timer.unref?.()
}

// Dropping a socket without any close frame at all: terminate() when the
// implementation has it, so the TCP transport dies at once even when the peer
// ignores close frames; close() otherwise, which is all a standard socket (or
// a fake one in a test) can do.
export const terminateSocket = (target, code, reason) => {
  try {
    if (typeof target?.terminate === 'function') target.terminate()
    else target?.close?.(code, reason)
  } catch { /* already gone */ }
}

// Bounding the close handshake a peer started. ws@8.18.3 enters CLOSING the
// moment the peer's close frame is parsed and then waits out its own 30-second
// close timer when the TCP FIN never follows — far longer than the liveness
// window of a heartbeat-driven gateway, where the next beat can be 41 seconds
// away, so even a fatal close code surfaced half a minute late while the
// connection sat in `ready` on a dead socket. There is no public event for
// "the peer's close frame arrived", but ws parses it in its receiver and emits
// 'conclude' there before anything else reacts, which is the earliest reliable
// signal. The reaction is the bounded teardown every other close here gets:
// the echo close frame ws already sent gets the grace window to finish the
// handshake naturally — a peer that FINs promptly, the normal graceful close,
// completes within milliseconds and the terminate timer is cancelled — and
// only a peer withholding its FIN is terminated, which still emits 'close'
// with the peer's real close code. A socket without ws internals (the standard
// implementation, or a test fake) has nothing to hook and simply never arms
// the guard: it keeps its own close timing, and nothing here ever throws on it.
export const boundPeerClose = (target) => {
  if (typeof target?.addEventListener !== 'function') return
  // The receiver exists only once the upgrade completes, so the hook goes in
  // on open. A close frame cannot arrive before that, and a socket that never
  // opens never needs the guard.
  target.addEventListener('open', () => {
    if (typeof target._receiver?.on !== 'function') return
    target._receiver.on('conclude', () => closeOrTerminate(target, 1000, 'peer closing'))
  }, { once: true })
}
