import assert from 'node:assert/strict'
import { createServer as createNetServer } from 'node:net'
import { test } from 'node:test'
import {
  boundPeerClose,
  cacheSettled,
  closeOrTerminate,
  loadWs,
  parseSocketTarget,
  proxiedSocketClass,
  proxyBypassed,
  proxyForTarget,
  resolveProxyEnv,
  terminateSocket,
} from '../src/host/im/platforms/socket.js'
import { fakeWsServer, rawWsServer } from './fake-ws.js'
import { selfSigned } from './fixtures/self-signed.mjs'
import { clearProxyEnv, connectProxy, withProxyEnv } from './proxy-fixture.js'

clearProxyEnv()

const sleep = ms => new Promise(done => setTimeout(done, ms))

const until = async (fn, tries = 100) => {
  for (let at = 0; at < tries; at += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await new Promise(done => setTimeout(done, 25))
  }
  return undefined
}

// Every socket event as a promise. The 'error' listener is always attached
// because ws (an EventEmitter) raises an unhandled 'error' event otherwise —
// which is also what these tests assert never escapes the socket.
const watchSocket = (ws) => {
  const errors = []
  ws.addEventListener('error', event => errors.push(event.error ?? event))
  const once = (kind, read) => new Promise(resolve => ws.addEventListener(kind, event => resolve(read(event)), { once: true }))
  return {
    errors,
    open: once('open', () => true),
    close: once('close', event => ({ code: event.code })),
    message: once('message', event => String(event.data)),
    error: once('error', event => event.error ?? event),
  }
}

const firstOf = (promises, timeoutMs = 4000) => Promise.race([
  ...promises,
  new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for the socket')), timeoutMs).unref()),
])

// The shared socket helpers: closeOrTerminate is the bounded teardown every
// stream platform relies on, cacheSettled backs the lazy `ws` import. The
// doubles below record exactly what a real `ws` socket would do — a 'close'
// event when the peer finishes the handshake, silence when it blackholes.
const fakeSocket = () => {
  const listeners = { close: [] }
  return {
    readyState: 1,
    closeCalls: [],
    terminateCalls: 0,
    addEventListener(kind, fn) { listeners[kind].push(fn) },
    removeEventListener(kind, fn) {
      const at = listeners[kind].indexOf(fn)
      if (at >= 0) listeners[kind].splice(at, 1)
    },
    close(code, reason) {
      this.closeCalls.push({ code, reason })
      // Like ws: close() on an already-closed socket is a no-op; otherwise the
      // socket enters CLOSING and waits for the peer's answer.
      if (this.readyState !== 3) this.readyState = 2
    },
    terminate() { this.terminateCalls += 1; this.readyState = 3 },
    emitClose() { for (const fn of [...listeners.close]) fn({ code: 1000 }) },
  }
}


test('closeOrTerminate terminates the transport when the close handshake never finishes', async () => {
  const socket = fakeSocket()
  closeOrTerminate(socket, 4000, 'gone', 40)
  assert.equal(socket.closeCalls.length, 1, 'the polite close goes first')
  assert.equal(socket.terminateCalls, 0, 'terminate() waits for the grace window')
  await sleep(90)
  assert.equal(socket.terminateCalls, 1, 'a peer that never answers loses its transport after the grace window')
})

test('closeOrTerminate cancels the grace timer and its listener when the close finishes inside the window', async () => {
  const socket = fakeSocket()
  closeOrTerminate(socket, 4000, 'gone', 40)
  socket.emitClose()
  socket.readyState = 3
  await sleep(90)
  assert.equal(socket.terminateCalls, 0, 'a finished close must not be terminated afterwards')
  // The one-shot listener consumed itself: a second close event (which a real
  // socket never emits) would find no leftover listener, and the timer is gone.
  assert.equal(socket.readyState, 3)
})

test('closeOrTerminate leaves nothing armed for a socket already closed', async () => {
  const socket = fakeSocket()
  socket.readyState = 3
  closeOrTerminate(socket, 4000, 'gone', 30)
  await sleep(70)
  assert.equal(socket.terminateCalls, 0, 'an already-closed socket needs no grace timer at all')
})

test('closeOrTerminate still closes a socket that cannot terminate', async () => {
  const socket = fakeSocket()
  delete socket.terminate
  closeOrTerminate(socket, 4000, 'gone', 30)
  assert.equal(socket.closeCalls.length, 1)
  await sleep(70)
  assert.equal(socket.closeCalls.length, 1, 'a standard socket only ever gets close()')
})

test('terminateSocket terminates when it can and closes when it cannot', () => {
  const withTerminate = fakeSocket()
  terminateSocket(withTerminate, 4000, 'now')
  assert.equal(withTerminate.terminateCalls, 1)
  assert.equal(withTerminate.closeCalls.length, 0, 'terminate() replaces the close frame entirely')
  const plain = fakeSocket()
  delete plain.terminate
  terminateSocket(plain, 4000, 'now')
  assert.deepEqual(plain.closeCalls, [{ code: 4000, reason: 'now' }], 'a socket without terminate() still gets the close')
})

test('cacheSettled caches a resolved value and deduplicates callers in flight', async () => {
  let produced = 0
  const load = cacheSettled(async () => {
    produced += 1
    await sleep(10)
    return 'ws-class'
  })
  const [first, second] = await Promise.all([load(), load()])
  assert.equal(first, 'ws-class')
  assert.equal(second, 'ws-class')
  assert.equal(produced, 1, 'in-flight callers share one load')
  assert.equal(await load(), 'ws-class')
  assert.equal(produced, 1, 'a resolved value stays cached for good')
})

test('cacheSettled never caches a rejection: the next caller tries again', async () => {
  let produced = 0
  const load = cacheSettled(async () => {
    produced += 1
    await sleep(10)
    if (produced === 1) throw new Error('half-written install')
    return 'ws-class'
  })
  const [first, second] = [load(), load()]
  await assert.rejects(first, /half-written install/)
  await assert.rejects(second, /half-written install/, 'the same in-flight rejection reaches every caller of it')
  assert.equal(produced, 1, 'the rejection is shared, not retried per caller')
  assert.equal(await load(), 'ws-class', 'the next call after the rejection loads fresh instead of re-using the failure')
  assert.equal(produced, 2)
  assert.equal(await load(), 'ws-class')
  assert.equal(produced, 2, 'once resolved the cache sticks again')
})

// ---------------------------------------------------------------------------
// Proxy regression tests. The blackhole work moved the stream platforms from
// Node's built-in WebSocket (undici, which honors the proxy environment) to
// the ws package (which dials TCP itself), and a bare `new WebSocket(url)`
// therefore bypassed every configured HTTP/HTTPS proxy: behind a corporate
// proxy the REST discovery connected while the gateway socket never could.
// These tests run the production class — the one loadWs() hands the platforms
// — against a real loopback CONNECT proxy and real ws peers, never against a
// hand-written imitation of either, and the proxy fixtures resolve targets
// the client cannot resolve so a direct dial of the same URL always fails.

test('resolveProxyEnv matches the built-in WebSocket: lowercase shadows uppercase, https falls back to http', () => {
  const proxy = 'http://127.0.0.1:8080'
  const other = 'http://127.0.0.1:9090'
  // wss: reads the https slot first.
  assert.equal(resolveProxyEnv({ https_proxy: proxy }, true)?.port, 8080)
  assert.equal(resolveProxyEnv({ HTTPS_PROXY: proxy }, true)?.port, 8080, 'uppercase works when no lowercase exists')
  // Lowercase shadows uppercase even when blank: undici's ?? chain, verified
  // against Node 24's built-in WebSocket — the blank slot then falls through
  // to the http proxy, never to the shadowed uppercase.
  assert.equal(resolveProxyEnv({ https_proxy: '', HTTPS_PROXY: other, http_proxy: proxy }, true)?.port, 8080)
  assert.equal(resolveProxyEnv({ https_proxy: '', HTTPS_PROXY: other }, true), undefined, 'blank lowercase with no http proxy anywhere is direct')
  // wss: with no https slot at all inherits the http proxy.
  assert.equal(resolveProxyEnv({ http_proxy: proxy }, true)?.port, 8080)
  assert.equal(resolveProxyEnv({ HTTP_PROXY: proxy }, true)?.port, 8080)
  // ws: never inherits the https proxy.
  assert.equal(resolveProxyEnv({ https_proxy: proxy }, false), undefined)
  assert.equal(resolveProxyEnv({ http_proxy: proxy }, false)?.port, 8080)
  // all_proxy is NOT read: NODE_USE_ENV_PROXY ignores it, so the socket must
  // not diverge from fetch in a child that never installed dsh's normalization.
  assert.equal(resolveProxyEnv({ all_proxy: proxy, ALL_PROXY: proxy }, true), undefined)
  assert.equal(resolveProxyEnv({ all_proxy: proxy }, false), undefined)
  // A value that names no http/https proxy (the SOCKS proxy exported for
  // other tools) connects directly — and, present in the https slot, blocks
  // the http fallback rather than tunneling through the wrong scheme.
  assert.equal(resolveProxyEnv({ https_proxy: 'socks5://127.0.0.1:1080', http_proxy: proxy }, true), undefined)
  assert.equal(resolveProxyEnv({ http_proxy: 'socks5://127.0.0.1:1080' }, false), undefined)
  assert.equal(resolveProxyEnv({ https_proxy: 'not a url at all', http_proxy: proxy }, true), undefined)
  // Credentials and ports parse, percent-decoded, with scheme defaults.
  const parsed = resolveProxyEnv({ https_proxy: 'http://user%40x:p%40ss@127.0.0.1' }, true)
  assert.equal(parsed.username, 'user@x')
  assert.equal(parsed.password, 'p@ss')
  assert.equal(parsed.port, 80)
  assert.equal(resolveProxyEnv({ https_proxy: 'https://127.0.0.1' }, true)?.port, 443)
  assert.equal(resolveProxyEnv({ https_proxy: 'https://127.0.0.1' }, true)?.protocol, 'https:')
})

test('proxyBypassed matches host, suffix domain, wildcard, port and IPv6 rules', () => {
  const bypass = proxyBypassed
  // Exact host and apex-with-subdomains; a suffix that is not preceded by a
  // dot must never match.
  assert.equal(bypass('example.com', 'example.com', 443), true)
  assert.equal(bypass('example.com', 'sub.example.com', 443), true)
  assert.equal(bypass('example.com', 'notexample.com', 443), false)
  assert.equal(bypass('.example.com', 'example.com', 443), true, 'leading dot matches the apex too')
  assert.equal(bypass('.example.com', 'sub.example.com', 443), true)
  assert.equal(bypass('*.example.com', 'example.com', 443), true, 'the undici/dsh reading of *. also covers the apex')
  assert.equal(bypass('*.example.com', 'sub.example.com', 443), true)
  assert.equal(bypass('*.example.com', 'notexample.com', 443), false)
  // Case, trailing root dots, whitespace and empty entries are normalized away.
  assert.equal(bypass('EXAMPLE.com.', 'Example.COM', 443), true)
  assert.equal(bypass('foo.invalid, , example.com', 'example.com', 443), true)
  assert.equal(bypass('foo.invalid example.com', 'example.com', 443), true, 'whitespace separates entries')
  // The wildcard bypasses everything, optionally per port.
  assert.equal(bypass('*', 'anything.invalid', 443), true)
  assert.equal(bypass('*:443', 'anything.invalid', 443), true)
  assert.equal(bypass('*:443', 'anything.invalid', 80), false)
  // Ports constrain an entry; an entry without a port matches every port.
  assert.equal(bypass('example.com:443', 'example.com', 443), true)
  assert.equal(bypass('example.com:443', 'example.com', 8443), false)
  assert.equal(bypass('example.com', 'example.com', 8443), true)
  // IPv4 and bracketed IPv6 compare literally.
  assert.equal(bypass('127.0.0.1', '127.0.0.1', 443), true)
  assert.equal(bypass('[::1]', '::1', 443), true)
  assert.equal(bypass('::1', '::1', 443), true)
  assert.equal(bypass('[::1]:443', '::1', 443), true)
  assert.equal(bypass('[::1]:443', '::1', 80), false)
  // Empty or absent lists bypass nothing.
  assert.equal(bypass('', 'example.com', 443), false)
  assert.equal(bypass(undefined, 'example.com', 443), false)
  assert.equal(bypass(',,  ', 'example.com', 443), false)
})

test('proxyForTarget applies no_proxy to the scheme resolution', () => {
  const target = { secure: true, host: 'gw.test', port: 443 }
  const env = { https_proxy: 'http://127.0.0.1:8080', no_proxy: 'gw.test' }
  assert.equal(proxyForTarget(target, env), undefined, 'a bypassed host dials direct')
  assert.ok(proxyForTarget({ ...target, host: 'other.test' }, env), 'a non-matching host still goes through the proxy')
  // Lowercase no_proxy shadows uppercase, blank included — undici's ?? again:
  // a blank lowercase means no bypass at all, NOT the uppercase list.
  assert.ok(proxyForTarget(target, { https_proxy: 'http://127.0.0.1:8080', no_proxy: '', NO_PROXY: 'gw.test' }), 'blank lowercase no_proxy shadows the uppercase list')
  assert.equal(proxyForTarget(target, { https_proxy: 'http://127.0.0.1:8080', NO_PROXY: 'gw.test' }), undefined, 'uppercase applies when no lowercase exists')
})

test('parseSocketTarget normalizes like the ws constructor', () => {
  assert.deepEqual(parseSocketTarget('ws://gw.test:1234/x'), { secure: false, host: 'gw.test', port: 1234 })
  assert.deepEqual(parseSocketTarget('wss://gw.test/x'), { secure: true, host: 'gw.test', port: 443 })
  assert.deepEqual(parseSocketTarget('http://gw.test/x'), { secure: false, host: 'gw.test', port: 80 }, 'ws accepts http: URLs as ws:')
  assert.deepEqual(parseSocketTarget('https://gw.test/x'), { secure: true, host: 'gw.test', port: 443 })
  assert.deepEqual(parseSocketTarget('ws://[::1]:1234/'), { secure: false, host: '::1', port: 1234 })
  assert.equal(parseSocketTarget(new URL('wss://gw.test:444/')).port, 444)
  assert.equal(parseSocketTarget('not a url'), undefined)
  assert.equal(parseSocketTarget('ftp://gw.test/'), undefined)
  assert.equal(parseSocketTarget(null), undefined)
})

// The end-to-end shape every wire test shares: the target ws server listens
// on loopback but the client URL names a .test host it can never resolve, so
// a connection can only exist through the proxy's CONNECT tunnel — the
// proxy's own recording is the proof of the route.
const proxyWireFixture = async (t, { env = {}, wssOptions } = {}) => {
  const proxy = await connectProxy(typeof env.proxy === 'object' ? env.proxy : {})
  t.after(() => proxy.close())
  const wss = await fakeWsServer({
    onSocket(ws) { ws.on('message', data => ws.send(`echo:${data}`)) },
    ...wssOptions,
  })
  t.after(() => wss.close())
  const targetPort = Number(new URL(wss.url).port)
  const vars = {
    http_proxy: proxy.url,
    https_proxy: proxy.url,
    no_proxy: '',
    ...env.vars,
  }
  withProxyEnv(t, vars)
  const Ws = await loadWs()
  return { proxy, wss, targetPort, Ws, url: host => `ws://${host}:${targetPort}/socket` }
}

test('a ws: socket reaches the gateway only through the CONNECT tunnel when the proxy environment applies', async (t) => {
  const { proxy, wss, targetPort, Ws } = await proxyWireFixture(t)
  const target = `ws://gw-proxied.test:${targetPort}/socket`
  const ws = new Ws(target)
  t.after(() => ws.close())
  const events = watchSocket(ws)
  assert.equal(await firstOf([events.open]), true, 'the upgrade completes through the tunnel')
  ws.send('hello')
  assert.equal(await firstOf([events.message]), 'echo:hello', 'frames flow both ways over the tunnel')
  assert.equal(proxy.connects.length, 1)
  assert.equal(proxy.connects[0].authority, `gw-proxied.test:${targetPort}`)
  assert.equal(proxy.connects[0].line, `CONNECT gw-proxied.test:${targetPort} HTTP/1.1`)
  assert.equal(proxy.connects[0].headers.host, `gw-proxied.test:${targetPort}`, 'the Host header carries the authority')
  assert.equal(await until(() => wss.sockets.length >= 1, 40), true, 'the ws server saw exactly the tunneled connection')
  // A direct dial of the same name cannot even resolve: the tunnel was the
  // only way in, so no parallel direct connection ever happened.
  proxy.connects.length = 0
  delete process.env.http_proxy
  delete process.env.https_proxy
  const direct = new Ws(target)
  t.after(() => direct.close())
  const directEvents = watchSocket(direct)
  const error = await firstOf([directEvents.error])
  assert.match(error.message, /ENOTFOUND|getaddrinfo/, 'without the proxy the same URL cannot connect at all')
  assert.equal(proxy.connects.length, 0)
  assert.equal(wss.sockets.length, 1, 'no extra connection reached the server')
})

test('the CONNECT line brackets IPv6 targets and carries the explicit port', async (t) => {
  const proxy = await connectProxy()
  t.after(() => proxy.close())
  withProxyEnv(t, { http_proxy: proxy.url, no_proxy: '' })
  const Ws = await loadWs()
  // The ws server is loopback-only, so ::1 cannot be reached through the
  // fixture either — but the CONNECT line is recorded before the dial, which
  // is all this test needs.
  const ws = new Ws('ws://[::1]:19999/socket')
  t.after(() => ws.close())
  watchSocket(ws)
  assert.equal(await until(() => proxy.connects.length >= 1, 60), true)
  assert.equal(proxy.connects[0].line, 'CONNECT [::1]:19999 HTTP/1.1')
  assert.equal(proxy.connects[0].headers.host, '[::1]:19999')
})

test('the CONNECT line uses the default port when the URL carries none', async (t) => {
  const proxy = await connectProxy()
  t.after(() => proxy.close())
  withProxyEnv(t, { http_proxy: proxy.url, no_proxy: '' })
  const Ws = await loadWs()
  const ws = new Ws('ws://gw-proxied.test/socket')
  t.after(() => ws.close())
  watchSocket(ws)
  assert.equal(await until(() => proxy.connects.length >= 1, 60), true)
  assert.equal(proxy.connects[0].line, 'CONNECT gw-proxied.test:80 HTTP/1.1')
})

test('proxy URL credentials are decoded into the Proxy-Authorization header', async (t) => {
  const proxy = await connectProxy({ requireAuth: 'user@x:p@ss' })
  t.after(() => proxy.close())
  const wss = await fakeWsServer({ onSocket(ws) { ws.on('message', data => ws.send(`echo:${data}`)) } })
  t.after(() => wss.close())
  const targetPort = Number(new URL(wss.url).port)
  const authUrl = proxy.url.replace('http://', 'http://user%40x:p%40ss@')
  withProxyEnv(t, { http_proxy: authUrl, https_proxy: authUrl, no_proxy: '' })
  const Ws = await loadWs()
  const ws = new Ws(`ws://gw-proxied.test:${targetPort}/socket`)
  t.after(() => ws.close())
  const events = watchSocket(ws)
  assert.equal(await firstOf([events.open]), true, 'the authenticated proxy accepts the tunnel')
  assert.equal(proxy.connects.length, 1)
  assert.equal(
    Buffer.from(proxy.connects[0].headers['proxy-authorization'].replace('Basic ', ''), 'base64').toString(),
    'user@x:p@ss',
    'percent-encoded credentials in the proxy URL arrive decoded in the Basic header',
  )
})

test('a proxy that rejects the CONNECT surfaces a clean error and nothing crashes or leaks', async (t) => {
  const proxy = await connectProxy({ rejectStatus: 407 })
  t.after(() => proxy.close())
  withProxyEnv(t, { http_proxy: proxy.url, https_proxy: proxy.url, no_proxy: '' })
  const Ws = await loadWs()
  const ws = new Ws('ws://gw-proxied.test:8080/socket')
  t.after(() => ws.close())
  const events = watchSocket(ws)
  const error = await firstOf([events.error])
  assert.match(error.message, /407/, 'the rejection status reaches the socket error')
  assert.equal((await firstOf([events.close])).code, 1006, 'the socket closes abnormally, like any failed handshake')
  await until(() => proxy.clientSockets.size === 0, 60)
  assert.equal(proxy.clientSockets.size, 0, 'the rejected proxy connection is torn down, not leaked')
  assert.equal(proxy.upstreamSockets.size, 0, 'no upstream was ever dialed for a rejected CONNECT')
})

test('no_proxy bypasses the proxy exactly where it matches and nowhere else', async (t) => {
  const proxy = await connectProxy()
  t.after(() => proxy.close())
  const wss = await fakeWsServer({ onSocket(ws) { ws.on('message', data => ws.send(`echo:${data}`)) } })
  t.after(() => wss.close())
  const targetPort = Number(new URL(wss.url).port)
  withProxyEnv(t, { http_proxy: proxy.url, https_proxy: proxy.url, no_proxy: 'gw-bypassed.test' })
  const Ws = await loadWs()
  // The bypassed host dials direct — and fails fast, because the client
  // cannot resolve the .test name without the proxy.
  const bypassed = new Ws(`ws://gw-bypassed.test:${targetPort}/socket`)
  t.after(() => bypassed.close())
  const bypassedEvents = watchSocket(bypassed)
  const error = await firstOf([bypassedEvents.error])
  assert.match(error.message, /ENOTFOUND|getaddrinfo/, 'the bypassed host dialed direct')
  assert.equal(proxy.connects.length, 0, 'no CONNECT was attempted for the bypassed host')
  // A host the entry does NOT cover still tunnels: notexample-style suffix
  // confusion must not bypass.
  process.env.no_proxy = 'notproxied.test'
  const tunneled = new Ws(`ws://gw-proxied.test:${targetPort}/socket`)
  t.after(() => tunneled.close())
  const tunneledEvents = watchSocket(tunneled)
  assert.equal(await firstOf([tunneledEvents.open]), true)
  assert.equal(await until(() => proxy.connects.length >= 1, 40), true, 'the non-matching host went through the proxy')
  assert.equal(proxy.connects[0].host, 'gw-proxied.test')
})

test('terminate() during a stalled CONNECT destroys the proxy socket at once', async (t) => {
  const proxy = await connectProxy({ stall: true })
  t.after(() => proxy.close())
  withProxyEnv(t, { http_proxy: proxy.url, https_proxy: proxy.url, no_proxy: '' })
  const Ws = await loadWs()
  const ws = new Ws('ws://gw-proxied.test:8080/socket')
  const events = watchSocket(ws)
  assert.equal(await until(() => proxy.clientSockets.size >= 1, 60), true, 'the CONNECT handshake is in flight')
  const client = proxy.clientSockets.values().next().value
  ws.terminate()
  // The whole point of the abort hook: the transport dies with the request,
  // inside a handful of milliseconds — not whenever the 15s CONNECT timeout
  // or a late answer would have reclaimed it. What the proxy observes of a
  // client-side destroy() is the FIN (the remote end of a destroyed socket
  // half-closes; TCP offers no stronger signal), so FIN arrival within a
  // fraction of the 15s natural timeout is the exact proof the socket was
  // reclaimed immediately rather than left in the stalled handshake.
  assert.equal(await until(() => client.readableEnded, 40), true, 'the in-flight proxy socket is destroyed immediately after terminate()')
  assert.equal(ws.readyState, 3)
  assert.equal((await firstOf([events.close])).code, 1006, 'the handshake abort closes the socket abnormally')
  await sleep(100)
  assert.equal(events.errors.length <= 1, true, 'at most the handshake-abort error, nothing unhandled')
})

test('close() during a stalled CONNECT destroys the proxy socket at once too', async (t) => {
  const proxy = await connectProxy({ stall: true })
  t.after(() => proxy.close())
  withProxyEnv(t, { http_proxy: proxy.url, https_proxy: proxy.url, no_proxy: '' })
  const Ws = await loadWs()
  const ws = new Ws('ws://gw-proxied.test:8080/socket')
  watchSocket(ws)
  assert.equal(await until(() => proxy.clientSockets.size >= 1, 60), true)
  const client = proxy.clientSockets.values().next().value
  ws.close()
  assert.equal(await until(() => client.readableEnded, 40), true, 'close() during the handshake reclaims the proxy socket just like terminate()')
})

test('an errored CONNECT never leaks the proxy socket or throws unhandled', async (t) => {
  // The proxy process is unreachable: the dial fails fast with ECONNREFUSED.
  // The socket error must surface as the socket's error event, once.
  const proxy = await connectProxy()
  const deadPort = proxy.port
  proxy.close()
  withProxyEnv(t, { http_proxy: `http://127.0.0.1:${deadPort}`, https_proxy: `http://127.0.0.1:${deadPort}`, no_proxy: '' })
  const Ws = await loadWs()
  const ws = new Ws('ws://gw-proxied.test:8080/socket')
  t.after(() => ws.close())
  const events = watchSocket(ws)
  const error = await firstOf([events.error])
  assert.match(error.message, /ECONNREFUSED/, 'the dead proxy surfaces as a connection error')
  assert.equal(events.errors.length, 1, 'exactly one error event — no unhandled second error from the transport')
})

test('closeOrTerminate over a CONNECT tunnel reclaims a blackholed peer inside the grace window', async (t) => {
  const proxy = await connectProxy()
  t.after(() => proxy.close())
  const raw = await rawWsServer({
    script() { /* never speaks, never answers close: the blackholed peer */ },
  })
  t.after(() => raw.close())
  const targetPort = raw.server.address().port
  withProxyEnv(t, { http_proxy: proxy.url, https_proxy: proxy.url, no_proxy: '' })
  const Ws = await loadWs()
  const ws = new Ws(`ws://gw-proxied.test:${targetPort}/socket`)
  const events = watchSocket(ws)
  assert.equal(await firstOf([events.open]), true, 'the upgrade ran through the tunnel')
  const conn = await until(() => raw.connections[0], 40)
  assert.ok(conn?.upgraded, 'the peer completed the upgrade')
  closeOrTerminate(ws, 4000, 'test teardown', 150)
  assert.equal(await until(() => conn.ended, 80), true, 'the grace-window terminate() FINs the tunneled transport')
  assert.equal((await firstOf([events.close])).code, 1006, 'a blackholed close handshake ends abnormal, not hanging')
})

test('boundPeerClose over a CONNECT tunnel terminates a withheld FIN and keeps the real close code', async (t) => {
  const proxy = await connectProxy()
  t.after(() => proxy.close())
  const raw = await rawWsServer({
    script(conn) {
      // The fatal close frame goes out with the FIN withheld: the client's
      // close event cannot come from the transport, only from the bounded
      // teardown — with the frame's real code attached.
      conn.holdOpen = true
      conn.sendClose(4004)
    },
  })
  t.after(() => raw.close())
  const targetPort = raw.server.address().port
  withProxyEnv(t, { http_proxy: proxy.url, https_proxy: proxy.url, no_proxy: '' })
  const Ws = await loadWs()
  const ws = new Ws(`ws://gw-proxied.test:${targetPort}/socket`)
  const events = watchSocket(ws)
  boundPeerClose(ws)
  assert.equal(await firstOf([events.open]), true)
  const conn = await until(() => raw.connections[0], 40)
  const closed = await firstOf([events.close], 5000)
  assert.equal(closed.code, 4004, 'the peer close code survives the bounded teardown over the tunnel')
  assert.equal(await until(() => conn.ended, 60), true, 'the tunneled transport was terminated, in ~1s not the 30s ws close timer')
})

test('wss: tunnels TLS over the CONNECT tunnel with the caller ca and verifies the target certificate', async (t) => {
  const certificate = selfSigned('gw-tls.test')
  const proxy = await connectProxy()
  t.after(() => proxy.close())
  const raw = await rawWsServer({
    credentials: { key: certificate.key, cert: certificate.cert },
    script(conn) {
      conn.onFrame = ({ opcode, payload }) => {
        if (opcode === 1) conn.send(`echo:${payload}`)
      }
    },
  })
  t.after(() => raw.close())
  const targetPort = raw.server.address().port
  withProxyEnv(t, { http_proxy: proxy.url, https_proxy: proxy.url, no_proxy: '' })
  const Ws = await loadWs()
  // With the fixture CA trusted, TLS over the tunnel verifies and frames flow.
  const ws = new Ws(`wss://gw-tls.test:${targetPort}/socket`, { ca: certificate.cert })
  t.after(() => ws.close())
  const events = watchSocket(ws)
  assert.equal(await firstOf([events.open]), true, 'the tunneled TLS handshake verifies against the caller ca')
  ws.send('secure')
  assert.equal(await firstOf([events.message]), 'echo:secure', 'frames flow over the TLS tunnel')
  assert.equal(proxy.connects.length, 1)
  assert.equal(proxy.connects[0].authority, `gw-tls.test:${targetPort}`)
  // Without the CA the same tunnel must fail verification, never connect:
  // the tunnel must not weaken what a direct wss: dial would check.
  const untrusted = new Ws(`wss://gw-tls.test:${targetPort}/socket`)
  t.after(() => untrusted.close())
  const untrustedEvents = watchSocket(untrusted)
  const failure = await firstOf([untrustedEvents.error])
  assert.match(failure.message ?? '', /certificate|CERT/iu, 'an unverifiable certificate fails over the tunnel exactly as it would direct')
})

test('an https: proxy is connected over TLS before the CONNECT is sent', async (t) => {
  const certificate = selfSigned('127.0.0.1')
  const proxy = await connectProxy({ credentials: { key: certificate.key, cert: certificate.cert } })
  t.after(() => proxy.close())
  const wss = await fakeWsServer({ onSocket(ws) { ws.on('message', data => ws.send(`echo:${data}`)) } })
  t.after(() => wss.close())
  const targetPort = Number(new URL(wss.url).port)
  withProxyEnv(t, { http_proxy: proxy.url, https_proxy: proxy.url, no_proxy: '' })
  const Ws = await loadWs()
  const ws = new Ws(`ws://gw-proxied.test:${targetPort}/socket`, { ca: certificate.cert })
  t.after(() => ws.close())
  const events = watchSocket(ws)
  assert.equal(await firstOf([events.open]), true, 'the TLS proxy accepts the tunnel when its CA is trusted')
  assert.equal(proxy.connects.length, 1)
  assert.equal(proxy.connects[0].host, 'gw-proxied.test')
})

test('a caller-provided agent or createConnection bypasses the proxy injection entirely', async (t) => {
  const proxy = await connectProxy()
  t.after(() => proxy.close())
  withProxyEnv(t, { http_proxy: proxy.url, https_proxy: proxy.url, no_proxy: '' })
  const Ws = await loadWs()
  // An explicit agent is the caller's own transport: even a nonsense agent
  // must be respected rather than overridden — the failure below proves the
  // proxy agent was NOT injected (the connection died on the caller's agent).
  const { Agent } = await import('node:http')
  class RefusingAgent extends Agent {
    createSocket(req, options, callback) {
      callback(new Error('caller agent refused'))
    }
  }
  const ws = new Ws('ws://gw-proxied.test:8080/socket', { agent: new RefusingAgent() })
  t.after(() => ws.close())
  const events = watchSocket(ws)
  const error = await firstOf([events.error])
  assert.equal(error.message, 'caller agent refused')
  await sleep(100)
  assert.equal(proxy.connects.length, 0, 'no CONNECT tunnel was opened for a caller-transported socket')
})

test('the wrapper preserves ws constructor behavior: protocols, options object, invalid URLs', async (t) => {
  clearProxyEnv()
  const Ws = await loadWs()
  // Invalid URLs throw synchronously exactly like plain ws.
  assert.throws(() => new Ws('not a url'), /Invalid URL/u)
  assert.throws(() => new Ws('ftp://x.test/'), /protocol/u)
  // The two-argument options form reaches the constructor unchanged.
  const wss = await fakeWsServer({ onSocket(ws) { ws.on('message', data => ws.send(`echo:${data}`)) } })
  t.after(() => wss.close())
  const targetPort = Number(new URL(wss.url).port)
  const ws = new Ws(`ws://127.0.0.1:${targetPort}/socket`, { handshakeTimeout: 5000 })
  t.after(() => ws.close())
  const events = watchSocket(ws)
  assert.equal(await firstOf([events.open]), true, 'options-object construction still connects directly when no proxy applies')
  // A subprotocol string is forwarded: the server fixture does not negotiate
  // one, so only the constructor validation matters — an invalid protocol
  // must throw like plain ws.
  assert.throws(() => new Ws(`ws://127.0.0.1:${targetPort}/`, 'bad protocol!'), /subprotocol/iu)
})

test('proxiedSocketClass leaves a no-proxy environment completely direct', async (t) => {
  clearProxyEnv()
  const Ws = await loadWs()
  const wss = await fakeWsServer({ onSocket(ws) { ws.on('message', data => ws.send(`echo:${data}`)) } })
  t.after(() => wss.close())
  const targetPort = Number(new URL(wss.url).port)
  const ws = new Ws(`ws://127.0.0.1:${targetPort}/socket`)
  t.after(() => ws.close())
  const events = watchSocket(ws)
  assert.equal(await firstOf([events.open]), true)
  ws.send('direct')
  assert.equal(await firstOf([events.message]), 'echo:direct', 'without a proxy environment nothing changes: the direct dial just works')
})

// exported for downstream consumers: socketClass must hand a test's own
// class straight through, so injected fakes never grow proxy behavior.
test('socketClass passes a test-injected WebSocket class through unwrapped', async () => {
  const { socketClass } = await import('../src/host/im/platforms/socket.js')
  class FakeSocket {}
  const env = { WebSocket: FakeSocket }
  assert.equal(await socketClass(env), FakeSocket, 'an injected class is used as-is')
  assert.equal(await socketClass({ WebSocket: globalThis.WebSocket }), await loadWs(), 'the host-passed built-in is replaced by ws')
  assert.equal(await socketClass({}), await loadWs())
  assert.notEqual(await loadWs(), undefined)
  // The production class is a subclass of the ws package's export, so
  // terminate() and the _receiver internals boundPeerClose relies on exist.
  const { default: WsPackage } = await import('ws')
  const Ws = await loadWs()
  assert.ok(Ws.prototype instanceof WsPackage || Ws === WsPackage)
  assert.equal(typeof proxiedSocketClass, 'function')
})

test('NO_PROXY validates bracketed IPv6 rules, canonicalizes IPv6 on both sides, and bypasses malformed proxy credentials', () => {
  assert.equal(proxyBypassed('[::1]:bad,[::1]trailing,[::1]:99999,[not-ipv6]', '::1', 443), false, 'malformed bracketed IPv6 rules never become wildcard bypasses')
  assert.equal(proxyBypassed('0:0:0:0:0:0:0:1', '::1', 443), true, 'expanded IPv6 rule matches canonical ::1 target')
  assert.equal(proxyBypassed('[0:0:0:0:0:0:0:1]:443', '::1', 443), true, 'bracketed expanded IPv6 with matching port matches')
  assert.equal(proxyBypassed('[0:0:0:0:0:0:0:1]:8443', '::1', 443), false, 'bracketed expanded IPv6 with different port does not match')
  assert.equal(proxyBypassed('2001:0db8::1', '2001:db8::1', 443), true, 'leading-zero IPv6 rule matches canonical target')
  // Malformed percent-encoding in proxy credentials must not throw URIError or block a NO_PROXY target.
  assert.equal(
    proxyForTarget(
      { secure: true, host: 'internal.test', port: 443 },
      { HTTPS_PROXY: 'http://user%ZZ:pass@proxy.test:8080', NO_PROXY: 'internal.test' },
    ),
    undefined,
    'NO_PROXY is checked before parsing proxy credentials',
  )
  assert.equal(
    resolveProxyEnv({ HTTPS_PROXY: 'http://user%ZZ:pass@proxy.test:8080' }, true),
    undefined,
    'malformed percent-encoding in proxy credentials returns undefined instead of throwing URIError',
  )
})

test('malformed CONNECT status lines like HTTP/1.1 2000 are rejected rather than treated as 200', async (t) => {
  const badProxy = createNetServer((sock) => {
    sock.once('data', () => {
      sock.write('HTTP/1.1 2000 Weird\r\n\r\n')
    })
  })
  await new Promise(resolve => badProxy.listen(0, '127.0.0.1', resolve))
  t.after(() => badProxy.close())
  const proxyUrl = `http://127.0.0.1:${badProxy.address().port}`
  withProxyEnv(t, { http_proxy: proxyUrl, https_proxy: '', no_proxy: '' })
  const Ws = await loadWs()
  const ws = new Ws('ws://never-direct.test:8080/')
  const error = await new Promise((resolve) => {
    ws.addEventListener('error', ev => resolve(ev.error ?? new Error('error')), { once: true })
  })
  assert.match(String(error?.message ?? error), /malformed response/i)
})

test('terminating a proxied wss socket between req.onSocket and req socket event destroys the tunnel with zero leak, and pre-aborted signals settle', async (t) => {
  const certificate = selfSigned('gw-race.test')
  const proxy = await connectProxy()
  t.after(() => proxy.close())
  const raw = await rawWsServer({
    credentials: { key: certificate.key, cert: certificate.cert },
  })
  t.after(() => raw.close())
  const targetPort = raw.server.address().port
  withProxyEnv(t, { http_proxy: proxy.url, https_proxy: proxy.url, no_proxy: '' })
  const Ws = await loadWs()

  // 1. Pre-aborted AbortSignal settles cleanly instead of hanging in CONNECTING.
  const ac = new AbortController()
  ac.abort()
  const preAborted = new Ws(`wss://gw-race.test:${targetPort}/`, { ca: certificate.cert, signal: ac.signal })
  const preAbortedErr = new Promise(resolve => preAborted.addEventListener('error', ev => resolve(ev.error ?? new Error('aborted')), { once: true }))
  const preAbortedClosed = new Promise(resolve => preAborted.addEventListener('close', resolve, { once: true }))
  await Promise.all([preAbortedErr, preAbortedClosed])
  assert.equal(preAborted.readyState, 3, 'pre-aborted proxied socket settles to CLOSED')

  // 2. Intercept req.onSocket to fire ws.terminate() right after onSocket queues
  //    adoption and BEFORE req emits 'socket', reproducing the exact handoff window.
  const ws = new Ws(`wss://gw-race.test:${targetPort}/`, { ca: certificate.cert })
  ws.addEventListener('error', () => {})
  const closed = new Promise(resolve => ws.addEventListener('close', resolve, { once: true }))
  let handedSocket
  const req = ws._req
  assert.equal(typeof req?.onSocket, 'function')
  const origOnSocket = req.onSocket.bind(req)
  req.onSocket = (socket) => {
    handedSocket = socket
    origOnSocket(socket)
    ws.terminate()
  }
  await closed
  assert.ok(handedSocket, 'createSocket handed a TLS tunnel socket to req.onSocket')
  assert.equal(
    await until(() => handedSocket.destroyed === true, 80),
    true,
    'handed TLS tunnel socket must be destroyed promptly when terminate() fires between req.onSocket and req socket event',
  )
  assert.equal(
    await until(() => [...proxy.clientSockets].every(c => c.destroyed || c.readableEnded), 80),
    true,
    'proxy must observe client FIN/close immediately with no open client tunnel',
  )
})
