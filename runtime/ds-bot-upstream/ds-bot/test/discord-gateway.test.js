import assert from 'node:assert/strict'
import { test } from 'node:test'
import discord from '../src/host/im/platforms/discord.js'
import { rawWsServer } from './fake-ws.js'
import { clearProxyEnv, connectProxy, withProxyEnv } from './proxy-fixture.js'

clearProxyEnv()

// In-memory Discord harness: a fake WebSocket class that records every constructor
// URL, greets with an op-10 hello, and can be told to drop, refuse writes or skip
// heartbeat ACKs; plus a fake fetch routed by `METHOD path`, whose routes can hang
// (answerable to the abort signal, exactly like a connection the server accepted
// but never responds to) until the test releases them.
const jsonResponse = (value, status = 200, headers = {}) => new Response(JSON.stringify(value ?? {}), {
  status,
  headers: { 'content-type': 'application/json', ...headers },
})

const until = async (fn, tries = 100) => {
  for (let at = 0; at < tries; at += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await new Promise(done => setTimeout(done, 30))
  }
  return undefined
}

const sleep = ms => new Promise(done => setTimeout(done, ms))

// A route that never answers on its own: it rejects when the request's abort
// signal fires (recording it did) and resolves once the test releases the gate.
const hanging = () => {
  const state = { aborted: false }
  let open
  const gate = new Promise((resolve) => { open = resolve })
  const fn = init => new Promise((resolve, reject) => {
    const signal = init?.signal
    if (signal?.aborted) {
      state.aborted = true
      reject(signal.reason)
      return
    }
    // In Node 22, AbortSignal.timeout() uses an unref'd timer, so an in-memory
    // route waiting only on signal abort has no ref'd handle and causes
    // node:test to exit early ("event loop has already resolved"). Hold a
    // bounded ref'd timer until the request aborts or releases.
    const keepalive = signal ? setTimeout(() => {}, 30_000) : null
    let settled = false
    const finish = (cb) => {
      if (settled) return
      settled = true
      if (keepalive !== null) clearTimeout(keepalive)
      signal?.removeEventListener('abort', abort)
      cb()
    }
    const abort = () => finish(() => {
      state.aborted = true
      reject(signal.reason)
    })
    signal?.addEventListener('abort', abort, { once: true })
    void gate.then(value => finish(() => resolve(jsonResponse(value ?? {}))))
  })
  return { fn, state, release: value => open(value ?? {}) }
}

function fixture(t, {
  gatewayUrl = 'wss://gw.fixture',
  routes = {},
  heartbeatInterval = 60_000,
  fetchTimeoutMs,
  socketTimeoutMs,
  failConstruct = () => false,
  onConstruct,
  noHello,
} = {}) {
  const sockets = []
  const attempts = []
  const restLog = []
  const warnings = []
  const throwOnSend = new WeakSet()
  const noAck = new WeakSet()

  class Socket extends EventTarget {
    constructor(url) {
      super()
      attempts.push(url)
      if (failConstruct(url) === true) throw new Error('socket unavailable')
      this.url = url
      this.readyState = 1
      this.sent = []
      this.closeCalls = []
      this.closed = false
      sockets.push(this)
      onConstruct?.(this, sockets.length - 1)
      queueMicrotask(() => {
        if (!this.closed && noHello?.(url) !== true) this.receive({ op: 10, d: { heartbeat_interval: heartbeatInterval } })
      })
    }

    send(data) {
      if (this.closed) return
      if (throwOnSend.has(this)) throw new Error('write broken')
      const packet = JSON.parse(data)
      this.sent.push(packet)
      if (!noAck.has(this) && packet.op === 1) {
        queueMicrotask(() => { if (!this.closed) this.receive({ op: 11, d: null }) })
      }
    }

    emitClose(code, reason) {
      const event = new Event('close')
      event.code = code
      event.reason = reason
      this.dispatchEvent(event)
    }

    close(code, reason) {
      if (this.closed) return
      this.closeCalls.push({ code, reason })
      this.closed = true
      this.readyState = 3
      queueMicrotask(() => this.emitClose(code, reason))
    }

    // The transport drops without a close handshake: only the close event remains.
    lose(code = 1006, reason = 'lost') {
      if (this.closed) return
      this.closed = true
      this.readyState = 3
      this.emitClose(code, reason)
    }

    receive(packet) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(packet) }))
    }
  }

  const fetchImpl = async (url, init) => {
    const path = new URL(String(url)).pathname
    const method = init?.method ?? 'GET'
    let body
    try { body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined } catch { body = undefined }
    restLog.push({ method, path, body })
    const route = routes[`${method} ${path}`] ?? routes[path]
    if (typeof route === 'function') return route(init)
    if (route !== undefined) return jsonResponse(route.json, route.status ?? 200, route.headers)
    if (method === 'GET' && path === '/api/v10/gateway/bot') return jsonResponse({ url: gatewayUrl })
    return jsonResponse({ id: '900' })
  }

  const config = { api: 'https://rest.fixture/api/v10', gateway: gatewayUrl }
  if (fetchTimeoutMs !== undefined) config.fetchTimeoutMs = fetchTimeoutMs
  if (socketTimeoutMs !== undefined) config.socketTimeoutMs = socketTimeoutMs
  const env = {
    fetch: fetchImpl,
    WebSocket: Socket,
    config,
    log: { warn: (...args) => warnings.push(args.join(' ')) },
  }
  t.after(() => {})
  return { env, sockets, attempts, restLog, warnings, throwOnSend, noAck }
}

// Connects and drives the first socket through the identify handshake up to READY.
const connectReady = async (t, fix, { handlers = {}, readyData } = {}) => {
  const statuses = []
  const messages = []
  const actions = []
  const deliveries = []
  const handle = discord.connect({ token: 'tok' }, fix.env, {
    onStatus: (status) => { statuses.push(status); handlers.onStatus?.(status) },
    onMessage: async (message) => {
      if (handlers.onMessage !== undefined) return handlers.onMessage(message, { messages, deliveries })
      messages.push(message)
      deliveries.push(['message', message.messageId])
    },
    onAction: async (action) => {
      if (handlers.onAction !== undefined) return handlers.onAction(action, { actions, deliveries })
      actions.push(action)
      deliveries.push(['action', action.data])
    },
  })
  t.after(() => handle.stop())
  const socket = await until(() => fix.sockets[0]?.sent.some(packet => packet.op === 2) ? fix.sockets[0] : undefined)
  assert.ok(socket, 'the first socket identifies')
  socket.receive({
    op: 0, t: 'READY', s: 1,
    d: readyData ?? { session_id: 's1', resume_gateway_url: 'wss://resume.discord.example', user: { id: '81', username: 'fakebot' } },
  })
  await until(() => statuses.some(status => status.state === 'ready'))
  return { handle, statuses, messages, actions, deliveries, socket }
}

const guildMessage = (id, channel = 'g1') => ({
  op: 0, t: 'MESSAGE_CREATE', s: Number(id) + 10,
  d: { id, channel_id: channel, guild_id: 'w1', content: `text ${id}`, author: { id: 'u1', username: 'Fei' }, mentions: [] },
})

const directMessage = id => ({
  op: 0, t: 'MESSAGE_CREATE', s: Number(id) + 10,
  d: { id, channel_id: 'dm1', content: `text ${id}`, author: { id: 'u2', username: 'Yan' } },
})

test('a bare resume_gateway_url is dialed back with the version and encoding parameters', async (t) => {
  const fix = fixture(t)
  const { socket, statuses } = await connectReady(t, fix)
  assert.equal(socket.url, 'wss://gw.fixture/?v=10&encoding=json', 'the gateway URL itself is normalized')
  socket.lose()
  const resumed = await until(() => fix.sockets[1])
  assert.ok(resumed, 'a dropped socket reconnects')
  assert.equal(resumed.url, 'wss://resume.discord.example/?v=10&encoding=json', 'the bare resume address gains ?v=10&encoding=json')
  const identify = await until(() => resumed.sent.some(packet => packet.op === 6))
  assert.ok(identify, 'the reconnect resumes the session')
  resumed.receive({ op: 0, t: 'RESUMED', s: 9, d: {} })
  await until(() => statuses.filter(status => status.state === 'ready').length === 2)
})

test('a malformed resume_gateway_url is forgotten and the reconnect dials the gateway URL', async (t) => {
  const fix = fixture(t)
  const { socket } = await connectReady(t, fix, {
    readyData: { session_id: 's1', resume_gateway_url: ':::not a url', user: { id: '81', username: 'fakebot' } },
  })
  socket.lose()
  const resumed = await until(() => fix.sockets[1])
  assert.ok(resumed, 'a dropped socket reconnects')
  assert.equal(resumed.url, 'wss://gw.fixture/?v=10&encoding=json', 'an unparsable resume address is never dialed')
  await until(() => resumed.sent.some(packet => packet.op === 6))
  assert.ok(resumed.sent.some(packet => packet.op === 6), 'the session itself is still resumed on the main gateway')
})

test('a WebSocket constructor that throws forgets the resume address and retries instead of stranding the connection', async (t) => {
  let failed = 0
  const fix = fixture(t, {
    failConstruct: (url) => {
      if (!url.includes('resume.discord.example')) return false
      failed += 1
      return true
    },
  })
  const { socket, statuses } = await connectReady(t, fix)
  socket.lose()
  // The first reconnect dials the resume address and the constructor throws: no
  // socket, no close event. Before the fix the connection died here for good.
  await until(() => failed === 1)
  const recovered = await until(() => fix.sockets[1], 200)
  assert.ok(recovered, 'the failure schedules another reconnect instead of stranding the connection')
  assert.equal(recovered.url, 'wss://gw.fixture/?v=10&encoding=json', 'a resume address that cannot be dialed is forgotten')
  assert.ok(fix.attempts.filter(url => url.includes('resume.discord.example')).length === 1, 'the poisoned address is not retried forever')
  await until(() => recovered.sent.some(packet => packet.op === 6))
  recovered.receive({ op: 0, t: 'RESUMED', s: 9, d: {} })
  await until(() => statuses.filter(status => status.state === 'ready').length === 2)
  assert.ok(fix.warnings.some(line => line.includes('could not open a socket')), 'the cause is logged, not swallowed')
})

test('a resume gateway url that closes before RESUMED is forgotten and the next reconnect falls back to the gateway', async (t) => {
  // The regression this guards: a shard migration or an expired
  // resume_gateway_url accepts no connection, but the refusal is asynchronous —
  // the constructor returns fine and the socket closes later. resumeUrl stayed
  // set, so every retry dialed the dead address and the main gateway was never
  // tried again. Here the peer answers the hello, reads the RESUME frame and
  // then dies: the asynchronous close before any READY or RESUMED is exactly
  // the proof that this resume address does not work.
  const fix = fixture(t, {
    onConstruct: (sock) => {
      if (sock.url.includes('resume.discord.example')) {
        setTimeout(() => { if (!sock.closed) sock.lose(1006, 'shard gone') }, 20)
      }
    },
  })
  const { socket } = await connectReady(t, fix)
  socket.lose()
  const resuming = await until(() => fix.sockets[1])
  assert.ok(resuming, 'the first reconnect dials the resume address')
  assert.equal(resuming.url, 'wss://resume.discord.example/?v=10&encoding=json')
  assert.ok(await until(() => resuming.sent.some(packet => packet.op === 6)), 'the resume frame goes out before the socket dies')
  const recovered = await until(() => fix.sockets[2], 200)
  assert.ok(recovered, 'the dead socket reconnects again instead of stranding')
  assert.equal(recovered.url, 'wss://gw.fixture/?v=10&encoding=json', 'the dead resume address is forgotten and the main gateway is dialed')
  assert.ok(
    fix.attempts.filter(url => url.includes('resume.discord.example')).length === 1,
    'the dead resume address is never retried',
  )
  const resume = await until(() => recovered.sent.find(packet => packet.op === 6))
  assert.ok(resume, 'the session itself survives: the fallback still resumes instead of re-identifying')
  assert.equal(resume.d.session_id, 's1')
  assert.equal(resume.d.seq, 1)
})

test('a resume gateway url that never delivers a hello times out into the drop path, which forgets it and falls back', async (t) => {
  // Same failure through a different door: the dead resume address accepts the
  // socket but never speaks. The hello deadline drops it, the detached close
  // classifies the drop, and that verdict — not only the live close — has to
  // carry the dead-resume forgetting. This socket is given a terminate() so it
  // takes the ws path, where no fallback reconnect timer exists at all.
  const fix = fixture(t, {
    socketTimeoutMs: 100,
    noHello: url => url.includes('resume.discord.example'),
    onConstruct: (sock) => {
      if (sock.url.includes('resume.discord.example')) sock.terminate = () => { sock.close(4000, 'terminated') }
    },
  })
  const { socket } = await connectReady(t, fix)
  socket.lose()
  const resuming = await until(() => fix.sockets[1])
  assert.ok(resuming, 'the first reconnect dials the resume address')
  assert.equal(resuming.url, 'wss://resume.discord.example/?v=10&encoding=json')
  assert.ok(await until(() => resuming.closeCalls.length >= 1, 100), 'the hello deadline drops the silent resume socket')
  assert.equal(resuming.sent.some(packet => packet.op === 6), false, 'no hello means no resume frame was ever written')
  const recovered = await until(() => fix.sockets[2], 200)
  assert.ok(recovered, 'the classified drop reconnects')
  assert.equal(recovered.url, 'wss://gw.fixture/?v=10&encoding=json', 'the timed-out resume address is forgotten in favour of the main gateway')
  const resume = await until(() => recovered.sent.find(packet => packet.op === 6))
  assert.ok(resume, 'the fallback still attempts the resume')
  assert.equal(resume.d.session_id, 's1')
})

test('a resume gateway url that never delivers a hello is forgotten even when only the fallback timer can reclaim the socket', async (t) => {
  // The other side of the same drop: a socket without terminate() emits no
  // guaranteed close event at all, so the fallback timer — not the
  // classification — is what reclaims it. The fallback has to carry the dead
  // resume address' verdict itself, or this shape of socket would still loop
  // on the dead address forever. The close override swallows the event so the
  // fallback really is the only way out.
  const fix = fixture(t, {
    socketTimeoutMs: 100,
    noHello: url => url.includes('resume.discord.example'),
    onConstruct: (sock) => {
      if (!sock.url.includes('resume.discord.example')) return
      sock.close = (code, reason) => { sock.closeCalls.push({ code, reason }); sock.readyState = 2 }
    },
  })
  const { socket } = await connectReady(t, fix)
  socket.lose()
  const resuming = await until(() => fix.sockets[1])
  assert.ok(resuming, 'the first reconnect dials the resume address')
  assert.ok(await until(() => resuming.closeCalls.some(call => call.reason === 'Hello timed out'), 100), 'the hello deadline tries to close the silent socket')
  const recovered = await until(() => fix.sockets[2], 200)
  assert.ok(recovered, 'the fallback timer reconnects even without any close event')
  assert.equal(recovered.url, 'wss://gw.fixture/?v=10&encoding=json', 'the dead resume address is forgotten before the fallback reconnect dials')
  const resume = await until(() => recovered.sent.find(packet => packet.op === 6))
  assert.ok(resume, 'the fallback still attempts the resume')
  assert.equal(resume.d.session_id, 's1')
})

test('a resume that completes RESUMED keeps its resume address on a later normal drop', async (t) => {
  // The forgetting must be scoped to sockets that never got confirmed: a
  // resume address that carried a socket all the way to RESUMED is a working
  // address, and a later unlucky drop must not disown it.
  const fix = fixture(t)
  const { socket, statuses } = await connectReady(t, fix)
  socket.lose()
  const resuming = await until(() => fix.sockets[1])
  assert.ok(resuming, 'the first reconnect dials the resume address')
  assert.equal(resuming.url, 'wss://resume.discord.example/?v=10&encoding=json')
  await until(() => resuming.sent.some(packet => packet.op === 6))
  resuming.receive({ op: 0, t: 'RESUMED', s: 9, d: {} })
  await until(() => statuses.filter(status => status.state === 'ready').length === 2)
  resuming.lose(1006, 'unlucky')
  const redialed = await until(() => fix.sockets[2], 200)
  assert.ok(redialed, 'the established socket\'s drop still reconnects')
  assert.equal(redialed.url, 'wss://resume.discord.example/?v=10&encoding=json', 'a proven resume address is kept after a normal drop')
  assert.ok(await until(() => redialed.sent.some(packet => packet.op === 6)), 'the session resumes on the same address again')
})

for (const code of [4003, 4007, 4009]) {
  test(`a live ${code} close discards the session and reconnects with IDENTIFY, without an error`, async (t) => {
    // 4003/4007/4009 are reconnectable but never resumable: the session they
    // name is dead for good, so holding on to its id, resume address and
    // sequence loops op 6 frames the gateway can only refuse again. Unlike the
    // fatal codes they are not the token being refused, so the status stays
    // connecting and the recovery is a fresh IDENTIFY.
    const fix = fixture(t)
    const { socket, statuses } = await connectReady(t, fix)
    socket.lose(code, 'session invalidated')
    const recovered = await until(() => fix.sockets[1], 200)
    assert.ok(recovered, 'the non-resumable close still reconnects')
    assert.equal(recovered.url, 'wss://gw.fixture/?v=10&encoding=json', 'the dead session\'s resume address is discarded with it')
    const identify = await until(() => recovered.sent.find(packet => packet.op === 2))
    assert.ok(identify, 'the reconnect identifies a fresh session instead of resuming the dead one')
    assert.equal(recovered.sent.some(packet => packet.op === 6), false, 'no RESUME frame is ever sent for the invalidated session')
    assert.equal(statuses.some(status => status.state === 'error'), false, 'a non-resumable close is a reconnect, not an error')
  })
}

test('a 4007 or 4009 close on a detached socket awaiting classification still discards the session', async (t) => {
  // The same verdict arriving one step later: the watchdog already detached
  // the socket for an op 7 reconnect request, so the close event is the
  // detached classification path, not the live close. That verdict decides
  // what the pending reconnect dials, and a non-resumable code in it must
  // discard the session exactly like the live close does — otherwise the
  // reconnect resumes a session the gateway just declared dead.
  for (const code of [4007, 4009]) {
    const fix = fixture(t)
    const { handle, socket, statuses } = await connectReady(t, fix)
    socket.close = (closeCode, reason) => {
      socket.closeCalls.push({ code: closeCode, reason })
      socket.readyState = 2
    }
    socket.receive({ op: 7, d: null })
    assert.ok(await until(() => socket.closeCalls.some(call => call.reason === 'Reconnect requested'), 60), 'the drop detaches the socket before its close verdict is classified')
    socket.emitClose(code, 'session invalidated')
    const recovered = await until(() => fix.sockets[1], 200)
    assert.ok(recovered, `the classified ${code} close still reconnects`)
    assert.equal(recovered.url, 'wss://gw.fixture/?v=10&encoding=json', 'the dead session\'s resume address is discarded with it')
    const identify = await until(() => recovered.sent.find(packet => packet.op === 2))
    assert.ok(identify, `the reconnect identifies after a detached ${code}`)
    assert.equal(recovered.sent.some(packet => packet.op === 6), false, 'no RESUME frame is sent for the dead session')
    assert.equal(statuses.some(status => status.state === 'error'), false, 'a detached non-resumable close is not fatal')
    handle.stop()
  }
})

test('a late non-resumable close from a long-dead socket never wipes a session that already established itself', async (t) => {
  // The zombie race the session matching exists for: a resuming socket dies
  // silently, the fallback timer reclaims it because no close event ever
  // comes, and the connection moves on — a resume, a fresh identify, a brand
  // new session with its own READY. Only then does the dead socket's close
  // verdict finally arrive. The code is real and non-resumable, but the
  // session it invalidates no longer exists: honoring it blindly would wipe
  // the brand-new live session. The verdict must be scoped to the session the
  // dead socket's own attempt belonged to.
  const fix = fixture(t)
  const { socket, statuses } = await connectReady(t, fix)
  socket.lose()
  const resuming = await until(() => fix.sockets[1])
  assert.ok(resuming, 'the first reconnect dials the resume address')
  assert.equal(resuming.url, 'wss://resume.discord.example/?v=10&encoding=json')
  await until(() => resuming.sent.some(packet => packet.op === 6))
  // The resuming socket goes silent: its close never emits, so only the
  // fallback timer (CLOSE_GRACE_MS + backoff) can move the connection on.
  resuming.close = (code, reason) => { resuming.closeCalls.push({ code, reason }); resuming.readyState = 2 }
  resuming.receive({ op: 7, d: null })
  assert.ok(await until(() => resuming.closeCalls.some(call => call.reason === 'Reconnect requested'), 60), 'the drop detaches the resuming socket')
  const replacement = await until(() => fix.sockets[2], 200)
  assert.ok(replacement, 'the fallback timer reconnects without any close event')
  assert.equal(replacement.url, 'wss://gw.fixture/?v=10&encoding=json', 'the resuming socket never reached RESUMED, so the fallback itself forgets the unproven resume address')
  assert.ok(await until(() => replacement.sent.some(packet => packet.op === 6)), 'the fallback still tries the same session on the main gateway')
  // The gateway answers the resume with a definitive invalid session instead:
  // the connection re-identifies and earns a brand-new session.
  replacement.receive({ op: 9, d: false })
  const identifying = await until(() => fix.sockets[3], 200)
  assert.ok(identifying, 'the invalid session re-identifies')
  assert.ok(await until(() => identifying.sent.some(packet => packet.op === 2)), 'the re-identify goes out')
  identifying.receive({
    op: 0, t: 'READY', s: 2,
    d: { session_id: 's2', resume_gateway_url: 'wss://resume2.discord.example', user: { id: '81', username: 'fakebot' } },
  })
  await until(() => statuses.filter(status => status.state === 'ready').length === 2)
  // Only now does the long-dead resuming socket deliver its close verdict.
  resuming.emitClose(4007, 'late verdict')
  await sleep(400)
  identifying.lose()
  const final = await until(() => fix.sockets[4], 200)
  assert.ok(final, 'the connection reconnects after the zombie verdict')
  assert.equal(final.url, 'wss://resume2.discord.example/?v=10&encoding=json', 'the new session\'s resume address survives the dead socket\'s verdict')
  const resume = await until(() => final.sent.find(packet => packet.op === 6))
  assert.ok(resume, 'the brand-new session is still resumed')
  assert.equal(resume.d.session_id, 's2', 'the zombie\'s invalidation never touched the new session')
})

test('a heartbeat write that throws closes the socket and reconnects instead of crashing the process', async (t) => {
  const fix = fixture(t, { heartbeatInterval: 40 })
  const { socket, statuses } = await connectReady(t, fix)
  await until(() => socket.sent.filter(packet => packet.op === 1).length >= 1)
  fix.throwOnSend.add(socket)
  // The next beat's send() throws. Before the fix that exception escaped the
  // beat timer uncaught and took the process down with it.
  const recovered = await until(() => fix.sockets[1], 200)
  assert.ok(recovered, 'the connection recovers')
  assert.ok(socket.closeCalls.some(call => call.code === 4000 && call.reason === 'Send failed'), 'the broken socket is closed so the close event drives the reconnect')
  assert.equal(fix.sockets.length >= 1 && fix.sockets.at(-1), recovered)
  await until(() => recovered.sent.some(packet => packet.op === 6))
  recovered.receive({ op: 0, t: 'RESUMED', s: 9, d: {} })
  await until(() => statuses.filter(status => status.state === 'ready').length === 2)
  // Heartbeats continue on the new socket only; the dead one stays silent.
  const silent = socket.sent.length
  await until(() => recovered.sent.filter(packet => packet.op === 1).length >= 1)
  assert.equal(socket.sent.length, silent, 'a replaced socket never writes again')
})

test('a heartbeat that stays unacknowledged closes the socket, and stop() freezes every timer', async (t) => {
  const fix = fixture(t, { heartbeatInterval: 40 })
  const { handle, socket } = await connectReady(t, fix)
  fix.noAck.add(socket)
  await until(() => socket.closeCalls.some(call => call.code === 4000 && call.reason === 'Heartbeat lost'), 200)
  assert.ok(socket.closeCalls.some(call => call.reason === 'Heartbeat lost'), 'a lost heartbeat closes the socket for the reconnect path')
  const recovered = await until(() => fix.sockets[1], 200)
  assert.ok(recovered, 'the connection recovers')
  await until(() => recovered.sent.filter(packet => packet.op === 1).length >= 1)
  handle.stop()
  const sentOnLive = recovered.sent.length
  const closesOnLive = recovered.closeCalls.length
  await sleep(150)
  assert.equal(recovered.sent.length, sentOnLive, 'no heartbeat fires after stop()')
  assert.equal(recovered.closeCalls.length, closesOnLive, 'no stale timer closes the socket after stop()')
})

test('inbound messages are delivered in socket order even when a channel lookup is slow', async (t) => {
  const lookup = hanging()
  const fix = fixture(t, { routes: { 'GET /api/v10/channels/g1': lookup.fn } })
  const { socket, messages, deliveries } = await connectReady(t, fix)
  socket.receive(guildMessage(1))
  socket.receive(directMessage(2))
  // Message 2 needs nothing but microtasks: without the inbound queue it would
  // reach the core while message 1 is still waiting on its channel's name.
  await sleep(120)
  assert.equal(messages.length, 0, 'the fast message waits behind the slow one')
  lookup.release({ id: 'g1', name: 'general' })
  await until(() => messages.length === 2)
  assert.deepEqual(deliveries, [['message', '1'], ['message', '2']], 'delivery follows socket order')
  assert.equal(messages[0].chat.title, 'general')
})

test('a message whose handler rejects does not stall the messages behind it', async (t) => {
  const lookup = hanging()
  const fix = fixture(t, { routes: { 'GET /api/v10/channels/g1': lookup.fn } })
  const { socket, messages } = await connectReady(t, fix, {
    handlers: {
      onMessage: async (message, { messages: into, deliveries }) => {
        if (message.messageId === '1') throw new Error('core is having a bad day')
        into.push(message)
        deliveries.push(['message', message.messageId])
      },
    },
  })
  socket.receive(guildMessage(1))
  socket.receive(directMessage(2))
  lookup.release({ id: 'g1', name: 'general' })
  await until(() => messages.length === 1)
  assert.equal(messages[0].messageId, '2', 'the next message is delivered even though the first one failed')
  assert.ok(fix.warnings.some(line => line.includes('core is having a bad day')), 'the failure is logged, not swallowed')
})

test('an interaction is ACKed inside its three seconds while the action itself keeps socket order', async (t) => {
  const lookup = hanging()
  const fix = fixture(t, { routes: { 'GET /api/v10/channels/g1': lookup.fn } })
  const { socket, messages, actions, deliveries } = await connectReady(t, fix)
  socket.receive(guildMessage(1))
  socket.receive({
    op: 0, t: 'INTERACTION_CREATE', s: 20,
    d: { type: 3, id: 'i1', token: 'tk', channel_id: 'dm1', user: { id: 'u1', username: 'Fei' }, data: { custom_id: 'q:q1:0' }, message: { id: '77' } },
  })
  // The ACK must not queue behind message 1's slow lookup: Discord answers an
  // interaction within three seconds, and the message may take far longer.
  const ack = await until(() => fix.restLog.find(call => call.path === '/api/v10/interactions/i1/tk/callback'))
  assert.ok(ack, 'the deferred-update ACK goes out immediately')
  assert.equal(ack.body?.type, 6)
  assert.equal(messages.length, 0, 'the slow message is still pending when the ACK leaves')
  assert.equal(actions.length, 0, 'the action itself waits its turn behind the message')
  lookup.release({ id: 'g1', name: 'general' })
  await until(() => actions.length === 1)
  assert.deepEqual(deliveries, [['message', '1'], ['action', 'q:q1:0']], 'the action keeps socket order behind the message')
})

test('stop() during a pending lookup suppresses delivery and aborts the background read', async (t) => {
  const lookup = hanging()
  const fix = fixture(t, { routes: { 'GET /api/v10/channels/g1': lookup.fn } })
  const { handle, socket, messages, actions } = await connectReady(t, fix)
  socket.receive(guildMessage(1))
  socket.receive({
    op: 0, t: 'INTERACTION_CREATE', s: 20,
    d: { type: 3, id: 'i1', token: 'tk', channel_id: 'dm1', user: { id: 'u1', username: 'Fei' }, data: { custom_id: 'q:q1:0' }, message: { id: '77' } },
  })
  await until(() => fix.restLog.some(call => call.path === '/api/v10/interactions/i1/tk/callback'))
  handle.stop()
  lookup.release({ id: 'g1', name: 'general' })
  await sleep(150)
  assert.equal(messages.length, 0, 'a stopped connection delivers no message')
  assert.equal(actions.length, 0, 'a stopped connection delivers no action')
  assert.equal(lookup.state.aborted, true, 'the channel lookup dies with the connection')
})

test('stop() aborts a pending /gateway/bot read and no socket is ever opened', async (t) => {
  const gateway = hanging()
  const fix = fixture(t, { routes: { 'GET /api/v10/gateway/bot': gateway.fn } })
  const handle = discord.connect({ token: 'tok' }, fix.env, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => handle.stop())
  await until(() => fix.restLog.some(call => call.path === '/api/v10/gateway/bot'))
  handle.stop()
  assert.equal(gateway.state.aborted, true, 'the startup read dies with the connection')
  await sleep(400)
  assert.equal(fix.attempts.length, 0, 'no socket is opened after stop()')
})

test('send and edit time out as unknown so the core never double-posts a maybe-delivered reply', async (t) => {
  const posts = hanging()
  const patches = hanging()
  const fix = fixture(t, {
    fetchTimeoutMs: 60,
    routes: {
      'POST /api/v10/channels/ch1/messages': posts.fn,
      'PATCH /api/v10/channels/ch1/messages/55': patches.fn,
    },
  })
  const { handle } = await connectReady(t, fix)
  await assert.rejects(
    () => handle.send({ key: 'ch1', kind: 'group' }, { text: 'hello' }),
    error => error.unknown === true && error.permanent !== true,
  )
  assert.equal(posts.state.aborted, true, 'the stalled POST is aborted by the deadline')
  await assert.rejects(
    () => handle.edit({ key: 'ch1', kind: 'group' }, '55', { text: 'edited', buttons: [] }),
    error => error.unknown === true && error.permanent !== true,
  )
  assert.equal(patches.state.aborted, true, 'the stalled PATCH is aborted by the deadline')
})

test('a plain REST failure keeps its verdict instead of being read as a timeout', async (t) => {
  const fix = fixture(t, {
    routes: { 'POST /api/v10/channels/ch1/messages': { json: { message: 'Missing Access' }, status: 403 } },
  })
  const { handle } = await connectReady(t, fix)
  await assert.rejects(
    () => handle.send({ key: 'ch1', kind: 'group' }, { text: 'hello' }),
    error => error.permanent === true && error.unknown === undefined && error.status === 403,
  )
})

test('check() is bounded by the same REST deadline', async (t) => {
  const me = hanging()
  const fix = fixture(t, { fetchTimeoutMs: 60, routes: { 'GET /api/v10/users/@me': me.fn } })
  await assert.rejects(
    () => discord.check({ token: 'tok' }, fix.env),
    error => error?.name === 'TimeoutError' || error?.name === 'AbortError',
  )
})

test('rate-limit hints are finite seconds from the body or the Retry-After header, never NaN', async (t) => {
  const replies = []
  const fix = fixture(t, {
    routes: {
      'POST /api/v10/channels/ch1/messages': () => {
        const reply = replies.shift() ?? {}
        return jsonResponse(reply.json ?? { message: 'rate limited' }, 429, reply.headers)
      },
    },
  })
  const { handle } = await connectReady(t, fix)
  const send = () => handle.send({ key: 'ch1', kind: 'group' }, { text: 'hello' }).then(() => undefined, error => error)

  replies.push({ json: { message: 'rate limited', retry_after: 0.4 } })
  const fractional = await send()
  assert.equal(fractional.retryAfter, 0.4, 'fractional seconds survive')
  assert.equal(fractional.permanent, false, 'a 429 is retryable')

  replies.push({ json: { message: 'rate limited', retry_after: 'abc' } })
  const invalid = await send()
  assert.ok(!('retryAfter' in invalid) || invalid.retryAfter === undefined, 'a non-numeric hint is no hint at all')
  assert.ok(!Number.isNaN(invalid.retryAfter), 'never NaN')

  replies.push({ json: { message: 'rate limited', errors: { retry_after: 1.5 } } })
  const nested = await send()
  assert.equal(nested.retryAfter, 1.5, 'the nested errors shape is read')

  replies.push({ json: { message: 'rate limited' }, headers: { 'retry-after': '3' } })
  const header = await send()
  assert.equal(header.retryAfter, 3, 'the header backs up a body without a hint')

  replies.push({ json: { message: 'rate limited' }, headers: { 'retry-after': new Date(Date.now() + 2000).toUTCString() } })
  const dated = await send()
  assert.ok(dated.retryAfter > 0 && dated.retryAfter <= 2, `an HTTP-date becomes a delta in seconds, got ${dated.retryAfter}`)

  replies.push({ json: { message: 'rate limited', retry_after: 0.25 }, headers: { 'retry-after': '9' } })
  const both = await send()
  assert.equal(both.retryAfter, 0.25, 'the body wins over the header')

  replies.push({ json: { message: 'rate limited', retry_after: -5 } })
  const negative = await send()
  assert.ok(!('retryAfter' in negative) || negative.retryAfter === undefined, 'a negative hint is no hint at all')
})

test('the bot mention is stripped by id even when the bot has no username', async (t) => {
  const fix = fixture(t, { routes: { 'GET /api/v10/channels/g1': { json: { id: 'g1', name: 'general' } } } })
  const { socket, messages } = await connectReady(t, fix, {
    readyData: { session_id: 's1', resume_gateway_url: 'wss://resume.discord.example', user: { id: '81' } },
  })
  socket.receive({
    op: 0, t: 'MESSAGE_CREATE', s: 12,
    d: { id: '1', channel_id: 'g1', guild_id: 'w1', content: '<@!81> ping <@81>', author: { id: 'u1', username: 'Fei' }, mentions: [{ id: '81' }] },
  })
  await until(() => messages.length === 1)
  assert.equal(messages[0].mentioned, true)
  assert.equal(messages[0].text, 'ping', 'both mention spellings are stripped without a username')
})

test('a group interaction is titled by its channel', async (t) => {
  const fix = fixture(t, { routes: { 'GET /api/v10/channels/g1': { json: { id: 'g1', name: 'general' } } } })
  const { socket, actions } = await connectReady(t, fix)
  socket.receive({
    op: 0, t: 'INTERACTION_CREATE', s: 12,
    d: { type: 3, id: 'i1', token: 'tk', channel_id: 'g1', guild_id: 'w1', user: { id: 'u1', username: 'Fei' }, data: { custom_id: 'q:q1:0' }, message: { id: '77' } },
  })
  await until(() => actions.length === 1)
  assert.equal(actions[0].chat.kind, 'group')
  assert.equal(actions[0].chat.title, 'general', 'a group press names its channel like a group message does')
})

test('a blackholed close handshake on heartbeat loss still reconnects', async (t) => {
  const fix = fixture(t, { heartbeatInterval: 20 })
  const { socket, statuses } = await connectReady(t, fix)
  fix.noAck.add(socket)
  // Simulate a half-open TCP blackhole: close() never emits a 'close' event.
  socket.close = (code, reason) => { socket.closeCalls.push({ code, reason }); socket.readyState = 2 }
  assert.ok(await until(() => fix.sockets.length >= 2, 150), 'must reconnect even when close never fires')
  assert.equal(socket.closeCalls[0]?.reason, 'Heartbeat lost')
  assert.ok(statuses.some(s => s.state === 'connecting'))
  // A late 'close' from the dead socket must not trigger a second reconnect.
  const countBefore = fix.sockets.length
  socket.emitClose(1006, 'late')
  await sleep(60)
  assert.equal(fix.sockets.length, countBefore)
})

test('a drop whose close verdict is slow never reconnects ahead of the classification', async (t) => {
  // The regression this guards: the fallback reconnect timer was armed on
  // every drop, spaced to fire after the terminate grace in a healthy event
  // loop. Under a stall both timers expire together and the fallback's open()
  // ran before terminate()'s close event delivered the close code — a second
  // socket identified next to an unclassified fatal close. On a socket that
  // can terminate() the close event is guaranteed, so no fallback may exist:
  // only the classified close may start the reconnect. This fake blackholes
  // the close handshake and its terminate() delivers the close event slowly,
  // past the moment the fallback (CLOSE_GRACE_MS + first backoff) would fire.
  const events = []
  const fix = fixture(t, {
    heartbeatInterval: 25,
    onConstruct: (sock, index) => {
      events.push(['construct', index])
      if (index !== 0) return
      sock.close = (code, reason) => { sock.closeCalls.push({ code, reason }); sock.readyState = 2 }
      sock.terminate = () => {
        sock.readyState = 3
        // The verdict arrives 600ms after terminate(): past CLOSE_GRACE_MS +
        // retryDelay(0) = 1250ms from the drop, where the removed fallback
        // timer used to dial the replacement.
        setTimeout(() => {
          events.push(['close', 0])
          sock.emitClose(1006, 'blackholed')
        }, 600)
      }
    },
  })
  const { socket } = await connectReady(t, fix)
  events.length = 0
  socket.receive({ op: 7, d: null })
  const recovered = await until(() => fix.sockets[1], 200)
  assert.ok(recovered, 'the classified non-fatal close still reconnects')
  const closeAt = events.findIndex(event => event[0] === 'close')
  const replacementAt = events.findIndex(event => event[0] === 'construct')
  assert.ok(closeAt >= 0, 'the close event fired')
  assert.ok(replacementAt > closeAt, `the replacement is dialed only after the close verdict arrived (events: ${JSON.stringify(events)})`)
  assert.ok(socket.closeCalls.some(call => call.reason === 'Reconnect requested'), 'the polite close was attempted first')
  await until(() => recovered.sent.some(packet => packet.op === 6))
  recovered.receive({ op: 0, t: 'RESUMED', s: 9, d: {} })
})

test('a body-read abort on a non-2xx reply preserves the HTTP status and Retry-After header', async (t) => {
  const aborted429 = () => ({
    ok: false,
    status: 429,
    headers: new Headers({ 'retry-after': '4.5' }),
    json: () => Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
  })
  const fix = fixture(t, { routes: { 'POST /api/v10/channels/c1/messages': aborted429 } })
  const { handle } = await connectReady(t, fix)
  const err = await handle.send({ key: 'c1', kind: 'direct' }, { text: 'hi' }).then(() => null, e => e)
  assert.equal(err?.status, 429)
  assert.equal(err?.retryAfter, 4.5)
  assert.notEqual(err?.unknown, true, 'a 429 is a definitive rejection, never unknown')
  assert.equal(err?.permanent, false)
})

test('blank or boolean retry_after in body falls back to the Retry-After header', async (t) => {
  const replies = [
    { json: { message: 'rate limited', retry_after: '' }, headers: { 'retry-after': '3' } },
    { json: { message: 'rate limited', retry_after: '   ' }, headers: { 'retry-after': '7' } },
    { json: { message: 'rate limited', retry_after: false }, headers: { 'retry-after': '2.5' } },
  ]
  const fix = fixture(t, {
    routes: {
      'POST /api/v10/channels/c1/messages': () => {
        const next = replies.shift()
        return jsonResponse(next.json, 429, next.headers)
      },
    },
  })
  const { handle } = await connectReady(t, fix)
  for (const expected of [3, 7, 2.5]) {
    const err = await handle.send({ key: 'c1', kind: 'direct' }, { text: 'hi' }).then(() => null, e => e)
    assert.equal(err?.retryAfter, expected)
  }
})

test('a socket stuck in CLOSING without a close event is dropped at the first beat that notices and reconnects', async (t) => {
  const fix = fixture(t, { heartbeatInterval: 25 })
  const { socket, statuses } = await connectReady(t, fix)
  const readyIndex = statuses.findIndex(s => s.state === 'ready')
  assert.ok(readyIndex >= 0)
  // Half-open TCP peer: socket moves to CLOSING (readyState 2) and never emits 'close'.
  // The first beat that notices drops it at once — no grace window, because a
  // terminating teardown preserves the close code the peer already sent — and
  // the fallback reconnects even though this fake never delivers a close event.
  socket.close = (code, reason) => { socket.closeCalls.push({ code, reason }) }
  socket.readyState = 2
  const recovered = await until(() => fix.sockets[1], 400)
  assert.ok(recovered, 'watchdog must drop the stuck CLOSING socket and open a new generation')
  assert.ok(
    socket.closeCalls.some(call => call.code === 4000 && call.reason === 'Socket closing'),
    'dropSocket tears the stuck socket down as closing, not as a missed heartbeat',
  )
  assert.ok(
    statuses.slice(readyIndex + 1).some(s => s.state === 'connecting'),
    'connection transitions out of ready to connecting',
  )
  await until(() => recovered.sent.some(packet => packet.op === 6))
  recovered.receive({ op: 0, t: 'RESUMED', s: 9, d: {} })
  await until(() => statuses.filter(s => s.state === 'ready').length === 2)
  // A late 'close' from the detached socket must not trigger another reconnect (wait past 250 ms retry floor).
  const countBefore = fix.sockets.length
  const attemptsBefore = fix.attempts.length
  socket.emitClose(1006, 'late')
  await sleep(380)
  assert.equal(fix.sockets.length, countBefore)
  assert.equal(fix.attempts.length, attemptsBefore)
})

test('op 10 arriving while the socket is not open drops the socket at once instead of writing into it', async (t) => {
  const fix = fixture(t, {
    heartbeatInterval: 25,
    onConstruct: (sock, index) => {
      if (index !== 0) return
      // First socket enters CLOSING before op 10 arrives and never emits 'close'.
      sock.readyState = 2
      sock.close = (code, reason) => { sock.closeCalls.push({ code, reason }) }
    },
  })
  const statuses = []
  const handle = discord.connect({ token: 'tok' }, fix.env, {
    onMessage: () => {},
    onAction: () => {},
    onStatus: status => statuses.push(status),
  })
  t.after(() => handle.stop())
  const recovered = await until(() => fix.sockets[1], 400)
  assert.ok(recovered, 'op 10 on a non-open socket drops it and opens a new generation')
  assert.equal(fix.sockets[0].sent.length, 0, 'IDENTIFY is not written to the non-open socket')
  assert.ok(
    fix.sockets[0].closeCalls.some(call => call.code === 4000 && call.reason === 'Socket closing'),
    'first socket is torn down as closing the moment the write into it is attempted',
  )
  await until(() => recovered.sent.some(packet => packet.op === 2))
  recovered.receive({
    op: 0, t: 'READY', s: 1,
    d: { session_id: 's1', resume_gateway_url: 'wss://resume.discord.example', user: { id: '81', username: 'fakebot' } },
  })
  await until(() => statuses.some(s => s.state === 'ready'))
})

test('a fatal close detaches the socket and ignores late op 7/9/dispatch messages', async (t) => {
  const fix = fixture(t, { heartbeatInterval: 25 })
  const { socket, statuses, messages } = await connectReady(t, fix)
  socket.lose(4004, 'Authentication failed')
  await until(() => statuses.some(s => s.state === 'error'))
  const errorIndex = statuses.findIndex(s => s.state === 'error')
  assert.match(statuses[errorIndex].error, /4004/)
  const sentBefore = socket.sent.length
  // Late packets arriving on the fatally closed socket must not resurrect the connection.
  socket.receive({ op: 7, d: null })
  socket.receive({ op: 9, d: true })
  socket.receive({ op: 9, d: false })
  socket.receive({ op: 10, d: { heartbeat_interval: 20 } })
  socket.receive({ op: 0, t: 'RESUMED', s: 9, d: {} })
  socket.receive(directMessage(99))
  await sleep(400)
  assert.equal(fix.sockets.length, 1, 'no reconnect socket is opened after a fatal close')
  assert.equal(fix.attempts.length, 1, 'zero reconnect attempts after a fatal close')
  assert.equal(statuses.length, errorIndex + 1, 'status stays in error with no further transitions')
  assert.equal(statuses.at(-1)?.state, 'error')
  assert.equal(socket.closeCalls.length, 0, 'late op 7/9 never invokes dropSocket on the detached socket')
  assert.equal(socket.sent.length, sentBefore, 'no heartbeats or identify frames fire after fatal close')
  assert.equal(messages.length, 0, 'late dispatch packets are ignored after fatal close')
})

// ---- real TCP blackhole tests ----------------------------------------------
// These run the production socket class (`ws`, chosen automatically because no
// fake WebSocket is injected) against a real loopback peer that blackholes
// close frames. The server-side `closed` flag proves the client reclaimed the
// TCP transport instead of leaking it in CLOSING forever; undici's WebSocket,
// which the host passes in without this fix, has no terminate() and leaks.

const rawDiscordEnv = (port, extraConfig = {}) => ({
  fetch: async () => ({
    ok: true, status: 200,
    headers: { get: () => null },
    json: async () => ({ url: `ws://127.0.0.1:${port}` }),
    text: async () => JSON.stringify({ url: `ws://127.0.0.1:${port}` }),
  }),
  config: Object.keys(extraConfig).length > 0 ? extraConfig : undefined,
  log: { warn() {} },
})

const discordHello = (interval = 150) => JSON.stringify({ op: 10, d: { heartbeat_interval: interval } })
const discordReady = (url) => JSON.stringify({
  op: 0, t: 'READY', s: 1,
  // The resume address is the same server, reachable: a test that asserts no
  // second connection is only meaningful when a wrong reconnect would actually
  // land here and be seen.
  d: { session_id: 'raw-s1', resume_gateway_url: url, user: { id: '81', username: 'realbot' } },
})
// Script for a healthy gateway connection: hello, READY on identify, RESUMED on
// resume, heartbeat ACKs. Used for every connection after the blackholed one.
const healthyGateway = (conn, url) => {
  conn.send(discordHello())
  conn.onFrame = ({ payload }) => {
    const packet = JSON.parse(payload)
    if (packet.op === 2) conn.send(discordReady(url ?? 'ws://127.0.0.1:1'))
    if (packet.op === 6) conn.send(JSON.stringify({ op: 0, t: 'RESUMED', s: 9, d: {} }))
    if (packet.op === 1) conn.send(JSON.stringify({ op: 11, d: null }))
  }
}

test('a blackholed gateway reclaims the dead TCP socket and reconnects (production ws path)', async (t) => {
  const server = await rawWsServer({
    script(conn) {
      conn.send(discordHello())
      if (conn.index !== 0) healthyGateway(conn)
      // Connection 0 blackholes after the hello: no identify reply, no heartbeat
      // ACKs, and the close frame is read but never answered.
    },
  })
  t.after(() => server.close())
  const port = server.server.address().port
  const statuses = []
  const handle = discord.connect({ token: 'tok' }, rawDiscordEnv(port), {
    onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status),
  })
  t.after(() => handle.stop())

  const first = await until(() => server.connections[0])
  assert.ok(first, 'the first connection reached the gateway')
  assert.equal(await until(() => first.closeReceived, 150), true, 'the watchdog close() reached the blackholed peer')
  assert.equal(await until(() => first.closed, 150), true, 'the blackholed TCP socket is reclaimed instead of leaked')
  assert.equal(
    await until(() => server.connections.length >= 2 && statuses.filter(s => s.state === 'ready').length >= 1, 150),
    true, 'the bot reconnects on a fresh socket and reaches ready',
  )
  assert.equal(server.connections.length, 2, 'exactly one replacement socket — no reconnect storm')
  await sleep(400)
  assert.equal(server.connections.length, 2, 'the dead socket never resurrects a second reconnect')
})

test('a blackholed upgrade before hello times out, reclaims the socket and recovers', async (t) => {
  const server = await rawWsServer({
    hangUpgrade: index => index === 0,
    script(conn) { healthyGateway(conn) },
  })
  t.after(() => server.close())
  const port = server.server.address().port
  const statuses = []
  const handle = discord.connect({ token: 'tok' }, rawDiscordEnv(port, { socketTimeoutMs: 150 }), {
    onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status),
  })
  t.after(() => handle.stop())

  const first = await until(() => server.connections[0])
  assert.ok(first, 'the first connection reached TCP')
  assert.equal(await until(() => first.closed, 150), true, 'the stalled handshake is reclaimed instead of stranded forever')
  assert.equal(
    await until(() => server.connections.length >= 2 && statuses.some(s => s.state === 'ready'), 150),
    true, 'the retry completes the upgrade and identifies',
  )
})

test('an upgrade that completes but never delivers hello times out and recovers', async (t) => {
  const server = await rawWsServer({
    script(conn) {
      if (conn.index !== 0) healthyGateway(conn)
      // Connection 0 finishes the upgrade and then never speaks: no op 10 at all.
    },
  })
  t.after(() => server.close())
  const port = server.server.address().port
  const statuses = []
  const handle = discord.connect({ token: 'tok' }, rawDiscordEnv(port, { socketTimeoutMs: 150 }), {
    onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status),
  })
  t.after(() => handle.stop())

  const first = await until(() => server.connections[0])
  assert.equal(await until(() => first.upgraded, 40), true, 'the upgrade itself completed')
  assert.equal(await until(() => first.closed, 150), true, 'the hello-less socket is reclaimed')
  assert.equal(
    await until(() => server.connections.length >= 2 && statuses.some(s => s.state === 'ready'), 150),
    true, 'the retry receives a hello and reaches ready',
  )
})

// A fatal close frame from the server with the TCP FIN withheld. The client's
// close event cannot come from the transport — only the watchdog tearing the
// stuck CLOSING socket down delivers it, with the frame's real code. The
// verdict must be error, the resume address (reachable on this same server)
// must never be dialed, and no second upgrade may ever appear.
test('a fatal 4004 close frame with blackholed FIN reaches error fast and never reconnects (production ws path)', async (t) => {
  const server = await rawWsServer({
    script(conn) {
      conn.send(discordHello(150))
      if (conn.index !== 0) { healthyGateway(conn, server?.url); return }
      conn.holdOpen = true
      conn.onFrame = ({ payload }) => {
        const packet = JSON.parse(payload)
        if (packet.op === 2) {
          conn.send(discordReady(server?.url ?? rawUrl()))
          // The gateway refuses the session fatally, then blackholes the TCP
          // teardown: no close handshake answer to the client's echo, no FIN.
          setTimeout(() => {
            if (conn.tcp.destroyed) return
            conn.sendClose(4004)
            conn.onFrame = () => {}
          }, 30)
          conn.onFrame = () => {}
        }
      }
    },
  })
  t.after(() => server.close())
  const port = server.server.address().port
  const rawUrl = () => `ws://127.0.0.1:${port}`
  const statuses = []
  const handle = discord.connect({ token: 'tok' }, rawDiscordEnv(port), {
    onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status),
  })
  t.after(() => handle.stop())

  assert.equal(await until(() => statuses.some(s => s.state === 'ready'), 100), true, 'the session is ready before the fatal close')
  const error = await until(() => statuses.find(s => s.state === 'error'), 100)
  assert.ok(error, 'the fatal close code reaches the status even though the FIN never comes')
  assert.match(error.error, /4004/)
  const first = server.connections[0]
  assert.equal(await until(() => first.ended || first.closed, 100), true, 'the fatally closed socket is reclaimed')
  await sleep(600)
  assert.equal(server.connections.length, 1, 'a fatal close never reconnects, even with a reachable resume address')
  assert.equal(statuses.at(-1)?.state, 'error')
})

// The race the classification redesign exists for: the server asks for a
// reconnect (op 7), so the client closes its socket, and the fatal close frame
// is already on the wire answering that close. The reconnect must wait for the
// verdict instead of racing ahead of it: before the fix the first backoff
// (250ms) beat the terminate grace (1s), so a second connection identified
// next to the in-flight 4004 and was stranded half-dead when the late close
// detached its generation. Now no second upgrade may ever appear, and the
// error verdict still lands once the bounded teardown delivers the real code.
test('a fatal 4004 racing the client\'s own reconnect close never produces a second upgrade (production ws path)', async (t) => {
  const server = await rawWsServer({
    script(conn) {
      conn.send(discordHello(150))
      if (conn.index !== 0) { healthyGateway(conn, server?.url); return }
      conn.holdOpen = true
      conn.onFrame = ({ payload }) => {
        const packet = JSON.parse(payload)
        if (packet.op === 2) {
          conn.send(discordReady(server?.url ?? `ws://127.0.0.1:${server.server.address().port}`))
          setTimeout(() => {
            if (conn.tcp.destroyed) return
            // Same TCP flight: the client reads the reconnect request first and
            // close()s, with the fatal frame arriving as the answer to that
            // close — exactly a 4004 delivered on a socket the watchdog owns.
            conn.send(JSON.stringify({ op: 7, d: null }))
            conn.sendClose(4004)
            conn.onFrame = () => {}
          }, 30)
          conn.onFrame = () => {}
        }
      }
    },
  })
  t.after(() => server.close())
  const port = server.server.address().port
  const statuses = []
  const handle = discord.connect({ token: 'tok' }, rawDiscordEnv(port), {
    onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status),
  })
  t.after(() => handle.stop())

  const first = await until(() => server.connections[0])
  assert.ok(first, 'the first connection reached the gateway')
  assert.equal(await until(() => statuses.some(s => s.state === 'ready'), 100), true, 'the session is ready before the reconnect request')
  assert.equal(await until(() => first.closeReceived, 100), true, 'the client answers the reconnect request with a close frame')
  const error = await until(() => statuses.find(s => s.state === 'error'), 150)
  assert.ok(error, 'the in-flight fatal close still decides the connection')
  assert.match(error.error, /4004/)
  await sleep(600)
  assert.equal(server.connections.length, 1, 'no second upgrade is ever dialed, even though the resume address is reachable')
  assert.equal(server.connections.length, 1, 'still one connection after the full backoff window')
  assert.ok(
    !first.frames.some(frame => frame.opcode === 1 && JSON.parse(frame.payload).op === 6),
    'no resume frame left the client after the fatal close',
  )
  assert.equal(statuses.at(-1)?.state, 'error')
})

// A non-fatal server close (1000) with the TCP FIN withheld: the close frame's
// code is not fatal, so the connection must recover — and promptly, because
// the watchdog's teardown delivers the close event instead of the transport.
// Before the drop-on-closing fix the adapter sat in `ready` until the ws close
// timeout (30s) with a dead socket.
test('a non-fatal server close with blackholed FIN reconnects promptly on the production ws path', async (t) => {
  const server = await rawWsServer({
    script(conn) {
      conn.send(discordHello(150))
      if (conn.index !== 0) { healthyGateway(conn); return }
      conn.holdOpen = true
      conn.onFrame = ({ payload }) => {
        const packet = JSON.parse(payload)
        if (packet.op === 2) {
          conn.send(discordReady())
          setTimeout(() => {
            if (conn.tcp.destroyed) return
            conn.sendClose(1000)
            conn.onFrame = () => {}
          }, 30)
          conn.onFrame = () => {}
        }
      }
    },
  })
  t.after(() => server.close())
  const port = server.server.address().port
  const statuses = []
  const handle = discord.connect({ token: 'tok' }, rawDiscordEnv(port), {
    onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status),
  })
  t.after(() => handle.stop())

  assert.equal(await until(() => statuses.some(s => s.state === 'ready'), 100), true, 'the session is ready before the close')
  const recovered = await until(() => server.connections[1], 100)
  assert.ok(recovered, 'the watchdog reclaims the stuck CLOSING socket and reconnects well before the ws close timeout')
  assert.equal(await until(() => statuses.filter(s => s.state === 'ready').length >= 2, 100), true, 'the replacement socket reaches ready')
})

// The production case the peer-close bounding exists for: Discord's real
// heartbeat interval is 41.25 seconds, so the first watchdog beat lands long
// after ws's own 30-second close timer — a server-initiated fatal close whose
// FIN never arrives used to surface in `error` half a minute late while the
// connection sat in `ready` on a dead socket. The bounded peer close must
// deliver the verdict inside the terminate grace, and no heartbeat may be
// what triggers it: the interval is the production one, so no beat fires at
// all inside the verdict window.
test('a server-initiated 4004 with withheld FIN reaches error in seconds under the production 41.25s heartbeat (production ws path)', async (t) => {
  const server = await rawWsServer({
    script(conn) {
      conn.send(discordHello(41_250))
      if (conn.index !== 0) { healthyGateway(conn); return }
      conn.holdOpen = true
      conn.onFrame = ({ payload }) => {
        const packet = JSON.parse(payload)
        if (packet.op === 2) {
          conn.send(discordReady())
          setTimeout(() => {
            if (conn.tcp.destroyed) return
            // The fatal close frame, then silence: no close handshake answer,
            // no FIN. With the production heartbeat no client write ever
            // notices the stuck CLOSING socket — only the bounded peer close
            // can deliver the verdict.
            conn.closeSentAt = Date.now()
            conn.sendClose(4004)
            conn.onFrame = () => {}
          }, 30)
          conn.onFrame = () => {}
        }
      }
    },
  })
  t.after(() => server.close())
  const port = server.server.address().port
  const statuses = []
  const handle = discord.connect({ token: 'tok' }, rawDiscordEnv(port), {
    onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status),
  })
  t.after(() => handle.stop())

  assert.equal(await until(() => statuses.some(s => s.state === 'ready'), 100), true, 'the session is ready before the fatal close')
  const first = server.connections[0]
  const error = await until(() => statuses.find(s => s.state === 'error'), 100)
  assert.ok(error, 'the fatal close code reaches the status even though the FIN never comes')
  assert.match(error.error, /4004/)
  const elapsed = Date.now() - first.closeSentAt
  assert.ok(
    elapsed < 3_000,
    `the verdict lands inside the terminate grace (~1s), not after the ws 30s close timeout or the first 41s heartbeat (took ${elapsed}ms)`,
  )
  assert.equal(first.ended, true, 'the stuck socket is reclaimed by terminating the transport')
  await sleep(600)
  assert.equal(server.connections.length, 1, 'a fatal close never reconnects, even with a reachable resume address')
  assert.equal(statuses.at(-1)?.state, 'error')
})

// The inverse case the peer-close bounding must never regress: a graceful
// server close — the close frame AND the TCP FIN arriving promptly, the
// normal way every healthy teardown goes — completes within milliseconds, so
// the terminate timer the hook arms is cancelled by the close event and the
// transport is never destroyed mid-handshake. The proof is the verdict
// arriving well before the terminate grace could: a close event that only
// terminate() delivered would land at ~1s, while the natural one is measured
// in single-digit milliseconds. No error and a fast recovery close the case.
test('a graceful server close reconnects through the transport FIN inside milliseconds, never the terminate grace (production ws path)', async (t) => {
  const server = await rawWsServer({
    script(conn) {
      conn.send(discordHello(41_250))
      if (conn.index !== 0) { healthyGateway(conn); return }
      conn.onFrame = ({ payload }) => {
        const packet = JSON.parse(payload)
        if (packet.op === 2) {
          conn.send(discordReady())
          setTimeout(() => {
            if (conn.tcp.destroyed) return
            // A polite peer: the close frame, then its own FIN right behind
            // it — the normal end of every long-lived gateway connection.
            conn.closeSentAt = Date.now()
            conn.sendClose(1000)
            conn.tcp.end()
            conn.onFrame = () => {}
          }, 30)
          conn.onFrame = () => {}
        }
      }
    },
  })
  t.after(() => server.close())
  const port = server.server.address().port
  const statuses = []
  const handle = discord.connect({ token: 'tok' }, rawDiscordEnv(port), {
    onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status),
  })
  t.after(() => handle.stop())

  assert.equal(await until(() => statuses.some(s => s.state === 'ready'), 100), true, 'the session is ready before the close')
  const first = server.connections[0]
  const readyCount = statuses.filter(s => s.state === 'ready').length
  // The startup already emitted `connecting` once: only a transition AFTER
  // the ready state is the close verdict, so the elapsed measurement below
  // cannot be fooled by the connection's own startup.
  const readyAt = statuses.findIndex(s => s.state === 'ready')
  assert.equal(
    await until(() => statuses.slice(readyAt + 1).some(s => s.state === 'connecting'), 60),
    true, 'the close verdict classifies the drop',
  )
  const elapsed = Date.now() - first.closeSentAt
  assert.ok(
    elapsed < 500,
    `the verdict came from the transport FIN, not the 1s terminate grace (took ${elapsed}ms)`,
  )
  assert.equal(first.hadError, false, 'the server end of the transport closed cleanly, never reset by a mid-handshake destroy')
  assert.equal(await until(() => statuses.filter(s => s.state === 'ready').length > readyCount, 100), true, 'the non-fatal close reconnects and reaches ready again')
  assert.equal(statuses.some(s => s.state === 'error'), false, 'a graceful close is never an error')
})

// The race the classification redesign exists for, forced deterministically:
// the gateway asks for a reconnect (op 7) and its fatal close frame is on the
// same TCP flight, so the client close()s and the in-flight verdict is already
// bounded. Then the event loop stalls past BOTH deadlines at once — the
// terminate grace (1s) and the removed fallback reconnect timer (1.25s) — so
// they expire in the same timers phase, the exact ordering that let the
// fallback dial a replacement before terminate()'s close event delivered the
// close code. Atomics.wait freezes the loop for real; the fixed code arms no
// fallback on a terminable socket at all, so only the classification may
// reconnect, and the classification of 4004 is fatal: no second upgrade ever.
test('an op 7 drop racing a 4004 close under an event-loop stall never dials ahead of the verdict (production ws path)', async (t) => {
  const server = await rawWsServer({
    script(conn) {
      conn.send(discordHello(150))
      if (conn.index !== 0) { healthyGateway(conn); return }
      conn.holdOpen = true
      conn.onFrame = ({ payload }) => {
        const packet = JSON.parse(payload)
        if (packet.op === 2) {
          conn.send(discordReady(server?.url ?? `ws://127.0.0.1:${server.server.address().port}`))
          setTimeout(() => {
            if (conn.tcp.destroyed) return
            // One TCP flight: the client processes the reconnect request and
            // close()s, and the fatal frame is already the answer to that
            // close when the loop freezes — both the terminate grace and the
            // removed fallback reconnect are pending when the stall begins.
            conn.send(JSON.stringify({ op: 7, d: null }))
            conn.sendClose(4004)
            conn.onFrame = () => {}
          }, 30)
          conn.onFrame = () => {}
        }
      }
    },
  })
  t.after(() => server.close())
  const port = server.server.address().port
  const statuses = []
  const handle = discord.connect({ token: 'tok' }, rawDiscordEnv(port), {
    onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status),
  })
  t.after(() => handle.stop())

  const first = await until(() => server.connections[0])
  assert.ok(first, 'the first connection reached the gateway')
  assert.equal(await until(() => statuses.some(s => s.state === 'ready'), 100), true, 'the session is ready before the reconnect request')
  // The close frame arriving at the server proves dropSocket already armed
  // every timer: freeze the loop now, past the 1.25s fallback the fixed code
  // no longer arms — the race window the regression lived in.
  assert.equal(await until(() => first.closeReceived, 100), true, 'the reconnect request is answered with a close frame')
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_800)
  const error = await until(() => statuses.find(s => s.state === 'error'), 120)
  assert.ok(error, 'the stalled verdict still decides the connection')
  assert.match(error.error, /4004/)
  await sleep(600)
  assert.equal(server.connections.length, 1, 'no reconnect is ever dialed ahead of the fatal verdict — even after the fallback deadline passed inside the stall')
  assert.equal(statuses.at(-1)?.state, 'error')
})

// ---------------------------------------------------------------------------
// Proxy regression tests (production ws path). The blackhole fix replaced the
// built-in WebSocket — which followed the host's HTTP(S)_PROXY environment —
// with the ws package, which dialed direct and left every user behind an
// HTTPS proxy (the normal way Discord is reached at all) connected on REST
// and dead on the gateway socket. These run the real discord adapter against
// a real CONNECT proxy and a real gateway peer whose hostname the client can
// never resolve: the connection existing at all is the proof it tunneled.

const proxiedDiscordEnv = (port, extraConfig = {}) => ({
  fetch: async () => ({
    ok: true, status: 200,
    headers: { get: () => null },
    json: async () => ({ url: `ws://gw-proxied.test:${port}` }),
    text: async () => JSON.stringify({ url: `ws://gw-proxied.test:${port}` }),
  }),
  config: Object.keys(extraConfig).length > 0 ? extraConfig : undefined,
  log: { warn() {} },
})

test('the discord gateway connects through the CONNECT proxy the environment configures (production ws path)', async (t) => {
  const server = await rawWsServer({
    script(conn) { healthyGateway(conn) },
  })
  t.after(() => server.close())
  const proxy = await connectProxy()
  t.after(() => proxy.close())
  const port = server.server.address().port
  withProxyEnv(t, { http_proxy: proxy.url, https_proxy: proxy.url, no_proxy: '' })

  const statuses = []
  const handle = discord.connect({ token: 'tok' }, proxiedDiscordEnv(port), {
    onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status),
  })
  t.after(() => handle.stop())

  assert.equal(await until(() => statuses.some(s => s.state === 'ready'), 150), true, 'the bot reaches ready through the tunnel')
  assert.equal(await until(() => proxy.connects.length >= 1, 40), true, 'the gateway socket went through CONNECT')
  assert.equal(proxy.connects[0].authority, `gw-proxied.test:${port}`)
  assert.equal(await until(() => server.connections.length >= 1, 40), true, 'exactly the tunneled connection reached the gateway')
  assert.equal(server.connections.length, 1, 'no parallel direct connection exists — direct could not even resolve the name')
})

test('a fatal close over the CONNECT tunnel is classified fatal inside the bounded window and never reconnects (production ws path)', async (t) => {
  const server = await rawWsServer({
    script(conn) {
      conn.send(discordHello(150))
      if (conn.index !== 0) { healthyGateway(conn); return }
      conn.holdOpen = true
      conn.onFrame = ({ payload }) => {
        const packet = JSON.parse(payload)
        if (packet.op === 2) {
          conn.send(discordReady(`ws://gw-proxied.test:${server.server.address().port}`))
          setTimeout(() => {
            if (conn.tcp.destroyed) return
            // The fatal close frame with its FIN withheld: over a tunnel the
            // close event cannot arrive from the transport at all — only the
            // bounded teardown delivers it, with the real close code.
            conn.sendClose(4004)
            conn.onFrame = () => {}
          }, 30)
          conn.onFrame = () => {}
        }
      }
    },
  })
  t.after(() => server.close())
  const proxy = await connectProxy()
  t.after(() => proxy.close())
  const port = server.server.address().port
  withProxyEnv(t, { http_proxy: proxy.url, https_proxy: proxy.url, no_proxy: '' })

  const statuses = []
  const handle = discord.connect({ token: 'tok' }, proxiedDiscordEnv(port), {
    onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status),
  })
  t.after(() => handle.stop())

  assert.equal(await until(() => statuses.some(s => s.state === 'ready'), 150), true, 'the session is ready before the close')
  const first = server.connections[0]
  // The error verdict must land in the bounded window — the 1s grace plus
  // slack — not the 30s ws close timer the tunnel would otherwise wait out.
  const deadline = Date.now() + 4000
  assert.equal(await until(() => statuses.some(s => s.state === 'error'), 160), true, 'the fatal close reaches error over the tunnel')
  assert.ok(Date.now() < deadline, 'the verdict did not wait out the 30s ws close timer')
  assert.match(statuses.find(s => s.state === 'error')?.error ?? '', /4004/, 'the real close code survived the tunnel teardown')
  assert.equal(await until(() => first.ended, 60), true, 'the tunneled transport was terminated, not left blackholed')
  await sleep(600)
  assert.equal(server.connections.length, 1, 'no reconnect is ever dialed after the fatal verdict')
  assert.equal(proxy.connects.length, 1, 'and no second tunnel was opened either')
})

test('no_proxy bypass leaves the gateway direct, which fails fast on the unresolvable name instead of tunneling (production ws path)', async (t) => {
  const server = await rawWsServer({
    script(conn) { healthyGateway(conn) },
  })
  t.after(() => server.close())
  const proxy = await connectProxy()
  t.after(() => proxy.close())
  const port = server.server.address().port
  withProxyEnv(t, { http_proxy: proxy.url, https_proxy: proxy.url, no_proxy: 'gw-proxied.test' })

  const statuses = []
  const handle = discord.connect({ token: 'tok' }, proxiedDiscordEnv(port), {
    onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status),
  })
  t.after(() => handle.stop())

  // The bypass dials direct; direct cannot resolve the .test name, so the
  // connection retries in connecting forever and — the actual assertion —
  // never opens a tunnel and never reaches the gateway.
  await sleep(800)
  assert.equal(proxy.connects.length, 0, 'the bypassed host never went through the proxy')
  assert.equal(server.connections.length, 0, 'and never reached the gateway either')
  assert.equal(statuses.some(s => s.state === 'ready'), false)
  assert.equal(statuses.some(s => s.state === 'connecting'), true, 'the adapter keeps retrying direct, as configured')
})
