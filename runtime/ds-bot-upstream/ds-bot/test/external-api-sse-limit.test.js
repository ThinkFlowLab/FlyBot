// Active SSE connection lease tests for the external API gateway: every SSE
// transport (/v1/runs/:id/events, /v1/events/stream, streaming POST message
// endpoints, OpenAI-compatible streaming) shares one lease manager per server,
// over-limit requests fail as clean JSON 429s before SSE headers, and leases
// follow the real connection lifecycle — never the stop-producing cleanup —
// so finished, disconnected, zombie, and shutdown paths all free their slot.
//
// Transport fidelity note: behavior tests run against a REAL node:http server
// (plus raw net.connect clients where pipelining or a never-reading TCP peer
// is needed) so socket close/finish events, keep-alive reuse, HTTP pipelined
// responses, and abrupt client TCP teardown behave exactly as in production
// instead of a hand-waved mock.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createApiAuth } from '../src/host/api/auth.js'
import { createOpenAiHandler } from '../src/host/api/openai.js'
import { createApiRoutes, inFlightBodyBytesNow, sendError } from '../src/host/api/routes.js'
import { createRunCoordinator } from '../src/host/api/runs.js'
import { createSseLeaseManager, DEFAULT_MAX_SSE_CONNECTIONS, MAX_SSE_CONNECTIONS_LIMIT, SSE_DESTROY_GRACE_MS } from '../src/host/api/sse-leases.js'

async function waitUntil(predicate, { timeoutMs = 5_000, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return true
}

// A raw SSE connection handle: the request stays open until the test ends it,
// exactly like a long-lived streaming API client.
function connectSse(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      resolve({ req, res, output: () => text })
    })
    req.on('error', () => {})
    if (body !== undefined) req.write(body)
    req.end()
  })
}

async function readResponse(res) {
  return new Promise((resolve) => {
    let text = ''
    res.setEncoding('utf8')
    res.on('data', (chunk) => { text += chunk })
    res.on('end', () => resolve(text))
  })
}

// A raw TCP client speaking HTTP by hand, for scenarios node:http cannot
// produce: several pipelined requests on one shared connection, or a client
// that never reads a single byte from the socket.
function connectRawTcp(port) {
  const socket = net.connect(port, '127.0.0.1')
  socket.setNoDelay(true)
  let received = ''
  const state = { socket, output: () => received }
  socket.on('error', () => {})
  socket.on('data', (chunk) => { received += chunk.toString() })
  return state
}

// A TCP client that NEVER reads: no data listener ever attached, so once the
// kernel receive buffer fills the server's writes stall exactly like they do
// behind a frozen production client.
function connectNeverReading(port, path, headers = {}) {
  const socket = net.connect(port, '127.0.0.1')
  socket.on('error', () => {})
  const lines = Object.entries({ host: 'localhost', connection: 'close', ...headers })
    .map(([key, value]) => `${key}: ${value}`).join('\r\n')
  socket.write(`GET ${path} HTTP/1.1\r\n${lines}\r\n\r\n`)
  return socket
}

function postHeaders(headers, payload) {
  return { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
}

// Miniature gateway wiring mirroring api/index.js: auth, then the route
// handler inside the same try/catch that renders errors as JSON through
// sendError — so a thrown lease rejection becomes the real wire envelope.
function sseHarness(t, { maxSseConnections = 2 } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-sse-limit-'))
  const rt = {
    home,
    ctx: {},
    state: { bots: { b1: { id: 'b1', name: 'Chief' } }, rooms: { g1: { id: 'g1', name: 'Team' } }, revision: 1 },
    botOf: id => (id === 'b1' ? { id, name: 'Chief' } : undefined),
    roomOf: id => (id === 'g1' ? { id, name: 'Team', members: [] } : undefined),
    refresh: async () => {},
  }
  const auth = createApiAuth(rt)
  auth.updateConfig({ openaiCompat: true })
  const created = auth.createToken({ name: 'SseLimit', scopes: ['read', 'message'], targetScope: 'all_public' })

  const run = { runId: 'run_live', target: { kind: 'bot', id: 'b1', name: 'Chief' }, status: 'running', output: { text: '' } }
  // Every live subscription is tracked individually — keyed by the run id it
  // subscribed to — so tests can target events at one specific pipelined
  // stream and can prove teardown removed a subscription exactly.
  const subscriptions = []
  let replay = []
  let subscribeCalls = 0
  // subscribeMode simulates coordinator failures: 'null' answers null (run
  // record vanished), 'throw' raises inside subscribeRun.
  let subscribeMode = 'normal'
  // The dispatch implementation can be swapped per test; the default mirrors
  // the real startBotRun contract — including invoking acquireStreamLease —
  // and returns the shared live run immediately.
  let botDispatch = async () => ({ run, replayed: false })
  const runs = {
    // The subscription id follows the REQUESTED run id, not one shared
    // record, so two pipelined streams to different run ids are distinct
    // subscriptions a test can target individually.
    getRunForPrincipal: id => ({ ok: true, run: id === undefined || id === run.runId ? run : { ...run, runId: id } }),
    subscribeCalls: () => subscribeCalls,
    liveSubscriptions: () => subscriptions.filter(sub => sub.live).length,
    startBotRun: async ({ text, attachments = [], acquireStreamLease } = {}) => {
      // Mirror the real contract: input validation happens BEFORE the lease
      // is acquired, so a doomed request never consumes a slot.
      if (String(text ?? '').trim() === '' && attachments.length === 0) {
        throw Object.assign(new Error('Message text or attachments required'), { status: 400, code: 'api/invalid' })
      }
      if (typeof acquireStreamLease === 'function') acquireStreamLease()
      return botDispatch()
    },
    startGroupRun: async ({ text, attachments = [], acquireStreamLease } = {}) => {
      if (String(text ?? '').trim() === '' && attachments.length === 0) {
        throw Object.assign(new Error('Message text or attachments required'), { status: 400, code: 'api/invalid' })
      }
      if (typeof acquireStreamLease === 'function') acquireStreamLease()
      return botDispatch()
    },
    subscribeRun: (id, cb, { lastEventId } = {}) => {
      subscribeCalls += 1
      if (subscribeMode === 'null') return null
      if (subscribeMode === 'throw') throw Object.assign(new Error('coordinator exploded'), { code: 'api/internal-error' })
      let start = 0
      if (typeof lastEventId === 'string' && lastEventId !== '') {
        const found = replay.findIndex(item => item.id === lastEventId)
        if (found >= 0) start = found + 1
      }
      for (let i = start; i < replay.length; i += 1) cb(replay[i])
      const sub = { id, cb, live: true }
      subscriptions.push(sub)
      return () => { sub.live = false }
    },
  }

  const sseLeases = createSseLeaseManager({ maxSseConnections })
  const sseClients = new Set()
  const routes = createApiRoutes(rt, { auth, runs, sseClients, sseLeases })
  // The OpenAI adapter runs on the REAL service exactly like production, so
  // target validation, authorization, and lease acquisition follow the same
  // code path as the REST endpoints.
  const openai = createOpenAiHandler({
    auth,
    runs,
    sseClients,
    sseLeases,
    service: routes.service,
  })

  // Requests are captured at handler entry, where the order is the parser's
  // deterministic wire order — unlike the completion order of the async
  // handlers, which racing pipelined requests can flip.
  const seenRequests = []
  const server = createServer((req, res) => {
    seenRequests.push({ req, res })
    void (async () => {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        const check = await auth.authenticate(req)
        if (!check.ok) {
          sendError(res, check)
          return
        }
        if (await routes.handleV1(req, res, url, check.token, {})) return
        if (await openai.handleOpenAi(req, res, url, check.token, {})) return
        sendError(res, { status: 404, code: 'api/not-found', message: 'not found' })
      } catch (error) {
        if (!res.headersSent) sendError(res, error)
        else if (!res.writableEnded) res.end()
      }
    })()
  })

  const started = new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })

  t.after(async () => {
    for (const client of Array.from(sseClients)) client.close()
    sseClients.clear()
    sseLeases.drain()
    // Open SSE streams would otherwise keep server.close() pending forever.
    try { server.closeAllConnections?.() } catch { /* already closed */ }
    await new Promise((resolve) => server.close(() => resolve()))
    await routes.dispose()
    await auth.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  return {
    rt,
    auth,
    run,
    token: created.token,
    created,
    sseLeases,
    sseClients,
    runs,
    server,
    emitRun: entry => {
      for (const sub of subscriptions) {
        if (sub.live) sub.cb(entry)
      }
    },
    emitRunFor: (runId, entry) => {
      for (const sub of subscriptions) {
        if (sub.live && sub.id === runId) sub.cb(entry)
      }
    },
    setReplay: events => { replay = events },
    setDispatch: fn => { botDispatch = fn },
    setSubscribeMode: mode => { subscribeMode = mode },
    seenRequests,
    port: async () => {
      await started
      return server.address().port
    },
    headers: { authorization: `Bearer ${created.token}`, host: 'localhost' },
  }
}

test('lease manager normalizes its bound, counts idempotently, evicts, and drains', () => {
  assert.equal(DEFAULT_MAX_SSE_CONNECTIONS, 64)
  assert.equal(createSseLeaseManager().limit, 64)
  assert.equal(createSseLeaseManager({}).limit, 64)
  assert.equal(createSseLeaseManager({ maxSseConnections: undefined }).limit, 64)
  assert.equal(createSseLeaseManager({ maxSseConnections: 1 }).limit, 1)
  assert.equal(createSseLeaseManager({ maxSseConnections: MAX_SSE_CONNECTIONS_LIMIT }).limit, MAX_SSE_CONNECTIONS_LIMIT)
  // An invalid configured value must never crash the server at startup: it
  // falls back to the default and surfaces a warning instead of throwing.
  for (const bad of [0, -1, 1.5, '2', Number.NaN, null, MAX_SSE_CONNECTIONS_LIMIT + 1, Infinity]) {
    const warnings = []
    const manager = createSseLeaseManager({ maxSseConnections: bad, warn: msg => warnings.push(msg) })
    assert.equal(manager.limit, DEFAULT_MAX_SSE_CONNECTIONS, `maxSseConnections=${String(bad)} falls back to the default`)
    assert.equal(warnings.length, 1, `maxSseConnections=${String(bad)} warns once`)
  }
  const manager = createSseLeaseManager({ maxSseConnections: 2 })
  const first = manager.acquire()
  const second = manager.acquire()
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(manager.activeCount(), 2)
  const denied = manager.acquire()
  assert.equal(denied.ok, false)
  assert.equal(denied.status, 429)
  assert.equal(denied.code, 'api/sse-connection-limit')
  assert.equal(denied.details.limit, 2)
  assert.equal(denied.details.active, 2)
  assert.ok(denied.details.retryAfterMs > 0)

  first.lease.release()
  first.lease.release()
  assert.equal(manager.activeCount(), 1, 'double release must not underflow the count')
  const third = manager.acquire()
  assert.equal(third.ok, true, 'a released slot is immediately reusable')
  manager.evict(second.lease)
  assert.equal(manager.activeCount(), 1)
  manager.drain()
  assert.equal(manager.activeCount(), 0)
  third.lease.release()
  assert.equal(manager.activeCount(), 0, 'post-drain release of a dead lease stays idempotent')
})

test('lease binding follows finish, close, socket close, and premature request death exactly once', () => {
  const manager = createSseLeaseManager({ maxSseConnections: 1 })
  const finished = manager.acquire().lease
  const resFinish = new EventEmitter()
  resFinish.socket = new EventEmitter()
  finished.bind(resFinish)
  resFinish.emit('finish')
  assert.equal(manager.activeCount(), 0, 'finish releases the lease even without close')

  const closed = manager.acquire().lease
  const resClose = new EventEmitter()
  resClose.socket = new EventEmitter()
  closed.bind(resClose)
  resClose.emit('close')
  assert.equal(manager.activeCount(), 0, 'response close releases the lease')

  const socked = manager.acquire().lease
  const resSocket = new EventEmitter()
  const socket = new EventEmitter()
  resSocket.socket = socket
  socked.bind(resSocket)
  socket.emit('close')
  assert.equal(manager.activeCount(), 0, 'socket close releases the lease')

  const alreadyDead = manager.acquire().lease
  alreadyDead.bind({ writableEnded: true })
  assert.equal(manager.activeCount(), 0, 'binding an already-finished response releases immediately')

  const detached = manager.acquire().lease
  const resLive = new EventEmitter()
  detached.bind(resLive)
  detached.release()
  assert.equal(resLive.listenerCount('finish'), 0, 'manual release detaches lifecycle listeners')
  assert.equal(resLive.listenerCount('close'), 0)

  // A premature request death releases the lease, while a request that simply
  // finished being read (a consumed POST body) does NOT: the connection, and
  // therefore the response, is still alive.
  const premature = manager.acquire().lease
  const reqDead = Object.assign(new EventEmitter(), { destroyed: true, readableEnded: false, socket: new EventEmitter() })
  const resForDeadReq = Object.assign(new EventEmitter(), { socket: reqDead.socket })
  premature.bind(resForDeadReq, reqDead)
  assert.equal(manager.activeCount(), 0, 'a prematurely destroyed request releases at bind time')

  const consumed = manager.acquire().lease
  const sharedSocket = new EventEmitter()
  const reqConsumed = Object.assign(new EventEmitter(), { destroyed: true, readableEnded: true, socket: sharedSocket })
  const resHealthy = Object.assign(new EventEmitter(), { socket: sharedSocket })
  consumed.bind(resHealthy, reqConsumed)
  assert.equal(manager.activeCount(), 1, 'a fully consumed request body is not a disconnect')
  reqConsumed.emit('close')
  assert.equal(manager.activeCount(), 1, 'the close of a fully consumed request is not a disconnect')
  sharedSocket.emit('close')
  assert.equal(manager.activeCount(), 0, 'the shared socket closing still releases the lease')

  // Rebinding the same lease is a no-op and never stacks listeners.
  const once = manager.acquire().lease
  const resA = new EventEmitter()
  const resB = new EventEmitter()
  once.bind(resA)
  once.bind(resB)
  assert.equal(resB.listenerCount('close'), 0, 'the first bind wins')
  once.release()
  assert.equal(manager.activeCount(), 0)

  // An already-aborted signal ends the lease at bind time; a later abort ends
  // it too — covering dispatch-time disconnects on every platform.
  const controller = new AbortController()
  controller.abort()
  const preAborted = manager.acquire().lease
  preAborted.bind(new EventEmitter(), undefined, controller.signal)
  assert.equal(manager.activeCount(), 0, 'an already-aborted signal releases at bind time')

  const controller2 = new AbortController()
  const abortBound = manager.acquire().lease
  abortBound.bind(new EventEmitter(), undefined, controller2.signal)
  assert.equal(manager.activeCount(), 1)
  controller2.abort()
  assert.equal(manager.activeCount(), 0, 'a later signal abort releases the lease')
})

test('GET SSE transports fill to the cap, reject the next with a clean JSON 429, and reuse closed slots', async t => {
  const h = sseHarness(t, { maxSseConnections: 2 })
  const port = await h.port()

  // Both GET SSE transports count into the one shared cap.
  const heldEvents = await connectSse(port, '/v1/events/stream', { headers: h.headers })
  const heldRun = await connectSse(port, '/v1/runs/run_live/events', { headers: h.headers })
  assert.equal(heldEvents.res.statusCode, 200)
  assert.equal(heldRun.res.statusCode, 200)
  assert.match(String(heldEvents.res.headers['content-type']), /text\/event-stream/)
  assert.equal(h.sseLeases.activeCount(), 2)

  // One probe per SSE GET transport: both must fail identically, before any
  // SSE headers — the response is the ordinary JSON error envelope.
  for (const path of ['/v1/events/stream', '/v1/runs/run_live/events']) {
    const probe = await new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path, headers: h.headers }, resolve)
      req.on('error', reject)
      req.end()
    })
    assert.equal(probe.statusCode, 429, `${path} must reject over-limit SSE with 429`)
    assert.doesNotMatch(String(probe.headers['content-type']), /text\/event-stream/, 'no SSE content type on rejection')
    assert.equal(probe.headers['retry-after'], '1')
    const body = JSON.parse(await readResponse(probe))
    assert.equal(body.error.code, 'api/sse-connection-limit')
    assert.equal(body.error.details.limit, 2)
    assert.equal(body.error.details.active, 2)
  }
  assert.equal(h.sseLeases.activeCount(), 2, 'rejected probes never consume a lease')

  // An abrupt client disconnect frees exactly one slot, immediately reusable.
  heldEvents.req.destroy()
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 1), true, 'client disconnect releases the lease')
  const replacement = await connectSse(port, '/v1/events/stream', { headers: h.headers })
  assert.equal(replacement.res.statusCode, 200, 'a new SSE connection succeeds once a slot frees')
  assert.equal(h.sseLeases.activeCount(), 2)

  replacement.req.destroy()
  heldRun.req.destroy()
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 0), true)
})

test('pipelined SSE requests on one shared connection release every lease on disconnect', async t => {
  const h = sseHarness(t, { maxSseConnections: 2 })
  const port = await h.port()

  // Two GET SSE requests pipelined onto ONE TCP connection: the second
  // response is queued behind the first and is never attached to the socket —
  // the shape that leaks its lease forever on Node 22 when nothing but the
  // response's own events is watched.
  const client = connectRawTcp(port)
  client.socket.write(
    `GET /v1/runs/run_live/events HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${h.token}\r\nconnection: keep-alive\r\n\r\n`
    + `GET /v1/runs/run_live/events HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${h.token}\r\nconnection: keep-alive\r\n\r\n`,
  )
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 2), true, 'both pipelined streams hold a lease')
  assert.equal(await waitUntil(() => client.output().includes('HTTP/1.1 200')), true, 'the first response reaches the client')

  client.socket.destroy()
  assert.equal(
    await waitUntil(() => h.sseLeases.activeCount() === 0, { timeoutMs: 2_000 }),
    true,
    'disconnecting the shared connection must release BOTH pipelined leases',
  )
})

test('evicting a pipelined stream guarantees its buffered frames never reach the client', async t => {
  const h = sseHarness(t, { maxSseConnections: 2 })
  const port = await h.port()

  const client = connectRawTcp(port)
  client.socket.write(
    `GET /v1/runs/run_live/events HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${h.token}\r\nconnection: keep-alive\r\n\r\n`
    + `GET /v1/runs/run_live/events HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${h.token}\r\nconnection: keep-alive\r\n\r\n`,
  )
  assert.equal(await waitUntil(() => h.sseClients.size === 2), true, 'both pipelined streams are open')
  assert.equal(await waitUntil(() => client.output().includes('HTTP/1.1 200')), true, 'stream one is live')

  // Evict the second (pipelined, never attached) stream. Because HTTP
  // pipelining shares one connection, the only correct teardown is to destroy
  // the connection itself — anything less lets the evicted response's
  // buffered status line and frames flush once the first response ends. The
  // client is matched through the second request's response object because
  // racing async handlers can insert into sseClients in either order.
  const secondRes = h.seenRequests[1].res
  const evicted = [...h.sseClients].find(client => client.res === secondRes)
  assert.ok(evicted !== undefined, 'the second stream is registered')
  evicted.close()
  assert.equal(
    await waitUntil(() => h.sseLeases.activeCount() === 0, { timeoutMs: 2_000 }),
    true,
    'the connection teardown releases both leases',
  )
  assert.equal(await waitUntil(() => client.socket.destroyed === true, { timeoutMs: 2_000 }), true, 'the shared connection is destroyed')

  // Give any wrongly-scheduled flush a fair chance to happen, then verify.
  await new Promise(resolve => setTimeout(resolve, 300))
  const wire = client.output()
  const statusLines = wire.match(/HTTP\/1\.1 200/g) ?? []
  assert.equal(statusLines.length, 1, 'the evicted pipelined response never sends its status line')
  assert.equal(wire.includes('server_shutdown'), false, 'the evicted stream never sends its shutdown frame')
})

test('already-finished run replay to a terminal Last-Event-ID closes gracefully and releases its lease', async t => {
  const h = sseHarness(t, { maxSseConnections: 2 })
  const port = await h.port()
  h.run.status = 'completed'
  h.setReplay([
    { id: 'rev_1', event: 'delta', data: { text: 'first' } },
    { id: 'rev_2', event: 'run.completed', data: { runId: 'run_live', status: 'completed', output: { text: 'done' } } },
  ])

  // Fill the other slot so the release is observable against the cap.
  const holder = await connectSse(port, '/v1/events/stream', { headers: h.headers })
  assert.equal(holder.res.statusCode, 200)
  assert.equal(h.sseLeases.activeCount(), 1)

  // Cursor AT the terminal frame: nothing can ever follow, so the stream must
  // end gracefully instead of hanging on keepalives — and free its lease.
  const terminal = await new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: '/v1/runs/run_live/events',
      headers: { ...h.headers, 'last-event-id': 'rev_2' },
    }, resolve)
    req.on('error', reject)
    req.end()
  })
  assert.equal(terminal.statusCode, 200)
  assert.match(String(terminal.headers['content-type']), /text\/event-stream/)
  const text = await readResponse(terminal)
  assert.equal(text.includes('run.completed'), false, 'no frame follows the terminal cursor')
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 1), true, 'terminal replay frees its lease after finish')

  // Cursor BEFORE the terminal frame: the replay includes it and the stream
  // ends right behind the terminal frame, again releasing the lease.
  const beforeTerminal = await new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: '/v1/runs/run_live/events',
      headers: { ...h.headers, 'last-event-id': 'rev_1' },
    }, resolve)
    req.on('error', reject)
    req.end()
  })
  assert.equal(beforeTerminal.statusCode, 200)
  const tail = await readResponse(beforeTerminal)
  assert.equal(tail.includes('run.completed'), true, 'the terminal frame is replayed for an earlier cursor')
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 1), true)

  // The freed slots are reusable while the first stream is still held.
  const reuse = await connectSse(port, '/v1/events/stream', { headers: h.headers })
  assert.equal(reuse.res.statusCode, 200)
  assert.equal(h.sseLeases.activeCount(), 2)
  holder.req.destroy()
  reuse.req.destroy()
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 0), true)
})

test('OpenAI streaming shares the same cap, releases on normal completion and on abrupt disconnect', async t => {
  const h = sseHarness(t, { maxSseConnections: 2 })
  const port = await h.port()
  const payload = JSON.stringify({ model: 'dsbot/bot/b1', stream: true, messages: [{ role: 'user', content: 'hi' }] })
  const headers = postHeaders(h.headers, payload)
  const openaiPath = '/compat/openai/v1/chat/completions'

  // 1. One OpenAI stream plus one REST SSE stream already saturate the shared cap.
  const restHeld = await connectSse(port, '/v1/events/stream', { headers: h.headers })
  const oaiHeld = await connectSse(port, openaiPath, { method: 'POST', headers, body: payload })
  assert.equal(oaiHeld.res.statusCode, 200)
  assert.match(String(oaiHeld.res.headers['content-type']), /text\/event-stream/)
  assert.equal(h.sseLeases.activeCount(), 2, 'both transports count into one shared cap')

  const probe = await new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: openaiPath, method: 'POST', headers }, resolve)
    req.on('error', reject)
    req.end(payload)
  })
  assert.equal(probe.statusCode, 429, 'over-limit OpenAI streaming is rejected before SSE headers')
  assert.doesNotMatch(String(probe.headers['content-type']), /text\/event-stream/)
  assert.equal(JSON.parse(await readResponse(probe)).error.code, 'api/sse-connection-limit')

  // 2. Normal completion: run.completed ends the stream and finish releases the lease.
  h.emitRun({ event: 'delta', data: { text: 'partial' } })
  h.emitRun({ event: 'run.completed', data: { runId: 'run_live', status: 'completed', output: { text: 'done' } } })
  assert.equal(await waitUntil(() => oaiHeld.output().includes('[DONE]')), true, 'completion writes the [DONE] frame')
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 1), true, 'normal completion releases the lease')

  // 3. Abrupt client disconnect mid-run releases the replacement lease too.
  const replacement = await connectSse(port, openaiPath, { method: 'POST', headers, body: payload })
  assert.equal(replacement.res.statusCode, 200)
  assert.equal(h.sseLeases.activeCount(), 2)
  replacement.req.destroy()
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 1), true, 'abrupt OpenAI disconnect frees its lease')
  restHeld.req.destroy()
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 0), true)
})

test('streaming POST leases release the instant the client disconnects mid-dispatch, not when dispatch returns', async t => {
  const h = sseHarness(t, { maxSseConnections: 2 })
  const port = await h.port()

  for (const [label, path, payload] of [
    ['REST bot', '/v1/bots/b1/messages', JSON.stringify({ text: 'go', stream: true })],
    ['OpenAI', '/compat/openai/v1/chat/completions', JSON.stringify({ model: 'dsbot/bot/b1', stream: true, messages: [{ role: 'user', content: 'go' }] })],
  ]) {
    // The dispatch hangs until the test resolves it: the window in which a
    // disconnect must already free the lease.
    let resolveDispatch
    const dispatchGate = new Promise((resolve) => { resolveDispatch = resolve })
    h.setDispatch(async () => {
      await dispatchGate
      return { run: h.run, replayed: false }
    })
    const subscribesBefore = h.runs.subscribeCalls()

    const headers = postHeaders(h.headers, payload)
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', headers }, () => {})
    req.on('error', () => {})
    req.end(payload)

    assert.equal(
      await waitUntil(() => h.sseLeases.activeCount() === 1, { timeoutMs: 2_000 }),
      true,
      `${label}: the lease is held while the dispatch is still launching`,
    )
    req.destroy()
    assert.equal(
      await waitUntil(() => h.sseLeases.activeCount() === 0, { timeoutMs: 2_000 }),
      true,
      `${label}: disconnecting during dispatch frees the lease immediately`,
    )
    resolveDispatch()

    // When the dispatch finally returns, the dead request must NOT open a
    // stream: no subscription, no SSE client, no re-acquired lease.
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(h.runs.subscribeCalls(), subscribesBefore, `${label}: no subscription starts for a dead response`)
    assert.equal(h.sseClients.size, 0, `${label}: no SSE client is registered for a dead response`)
    assert.equal(h.sseLeases.activeCount(), 0, `${label}: the lease is never resurrected`)
  }
})

test('a non-reading client stalling a large terminal frame is evicted at the destroy-grace window', async t => {
  const h = sseHarness(t, { maxSseConnections: 1 })
  const port = await h.port()

  // A raw TCP client that never reads a single byte.
  const socket = connectNeverReading(port, '/v1/runs/run_live/events', { authorization: `Bearer ${h.token}` })
  t.after(() => socket.destroy())
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 1, { timeoutMs: 2_000 }), true, 'the stream opens and holds the lease')

  // A terminal frame of ~1.75 MiB: smaller than the 2 MiB backpressure hard
  // limit (so the stream is not destroyed while writing) yet far beyond what
  // loopback kernel buffers absorb (so finish never fires). This is exactly
  // the zombie shape: writableEnded true, writableFinished false, forever.
  const bigText = 'x'.repeat(1_800_000)
  h.emitRun({ event: 'run.completed', data: { runId: 'run_live', status: 'completed', output: { text: bigText } } })

  assert.equal(
    await waitUntil(() => h.sseLeases.activeCount() === 0, { timeoutMs: SSE_DESTROY_GRACE_MS + 2_000 }),
    true,
    'the destroy-grace eviction frees the lease of a zombie socket',
  )
})

test('validation failures win over the connection cap: 404 and 403 never surface as 429', async t => {
  const h = sseHarness(t, { maxSseConnections: 2 })
  const port = await h.port()

  // A second token whose target whitelist does not include b1.
  const selected = h.auth.createToken({ name: 'Selected', scopes: ['read', 'message'], targetScope: 'selected', botIds: [], roomIds: [] })
  const selectedHeaders = { authorization: `Bearer ${selected.token}`, host: 'localhost' }

  // Saturate the shared cap.
  const held1 = await connectSse(port, '/v1/events/stream', { headers: h.headers })
  const held2 = await connectSse(port, '/v1/runs/run_live/events', { headers: h.headers })
  assert.equal(held1.res.statusCode, 200)
  assert.equal(held2.res.statusCode, 200)
  assert.equal(h.sseLeases.activeCount(), 2)

  const post = async (path, payload, headers) => {
    const res = await new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', headers: postHeaders(headers, payload) }, resolve)
      req.on('error', reject)
      req.end(payload)
    })
    const body = JSON.parse(await readResponse(res))
    return { status: res.statusCode, body }
  }
  const streamPayload = JSON.stringify({ text: 'go', stream: true })
  const openaiPayload = model => JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: 'go' }] })

  // Unknown target at full capacity: 404, never 429.
  const missingBot = await post('/v1/bots/nope/messages', streamPayload, h.headers)
  assert.equal(missingBot.status, 404, 'unknown Bot must 404 even at full capacity')
  assert.equal(missingBot.body.error.code, 'bot/not-found')
  const missingGroup = await post('/v1/groups/nope/messages', streamPayload, h.headers)
  assert.equal(missingGroup.status, 404, 'unknown group must 404 even at full capacity')
  assert.equal(missingGroup.body.error.code, 'room/not-found')
  const missingModel = await post('/compat/openai/v1/chat/completions', openaiPayload('dsbot/bot/nope'), h.headers)
  assert.equal(missingModel.status, 404, 'unknown OpenAI model target must 404 even at full capacity')

  // Unauthorized target at full capacity: 403, never 429.
  const forbiddenBot = await post('/v1/bots/b1/messages', streamPayload, selectedHeaders)
  assert.equal(forbiddenBot.status, 403, 'an unauthorized Bot must 403 even at full capacity')
  assert.equal(forbiddenBot.body.error.code, 'api/target-forbidden')
  const forbiddenModel = await post('/compat/openai/v1/chat/completions', openaiPayload('dsbot/bot/b1'), selectedHeaders)
  assert.equal(forbiddenModel.status, 403, 'an unauthorized OpenAI target must 403 even at full capacity')

  // Input validation at full capacity: 400, never 429.
  const emptyMessage = await post('/v1/bots/b1/messages', JSON.stringify({ text: '', stream: true }), h.headers)
  assert.equal(emptyMessage.status, 400, 'an empty streaming message must 400 even at full capacity')

  // Filtered global streams validate their filter target before taking a slot.
  for (const path of ['/v1/events/stream?botId=nope', '/v1/events/stream?groupId=nope']) {
    const res = await new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path, headers: h.headers }, resolve)
      req.on('error', reject)
      req.end()
    })
    assert.equal(res.statusCode, 404, `${path} must 404 even at full capacity`)
    await readResponse(res)
  }
  const forbiddenFilter = await new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/v1/events/stream?botId=b1', headers: selectedHeaders }, resolve)
    req.on('error', reject)
    req.end()
  })
  assert.equal(forbiddenFilter.statusCode, 403, 'an unauthorized stream filter must 403 even at full capacity')
  await readResponse(forbiddenFilter)

  // None of the rejected requests consumed or probed a slot.
  assert.equal(h.sseLeases.activeCount(), 2, 'validation failures never touch the lease count')

  // The control: a VALID streaming request at full capacity still fails as 429.
  const valid = await post('/v1/bots/b1/messages', streamPayload, h.headers)
  assert.equal(valid.status, 429, 'a valid streaming request at full capacity is the one that 429s')
  assert.equal(valid.body.error.code, 'api/sse-connection-limit')
  const validOpenai = await post('/compat/openai/v1/chat/completions', openaiPayload('dsbot/bot/b1'), h.headers)
  assert.equal(validOpenai.status, 429, 'a valid OpenAI stream at full capacity is the one that 429s')

  held1.req.destroy()
  held2.req.destroy()
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 0), true)
})

test('streaming POST /v1/bots/:id/messages rejects over-limit before launching work and releases on failure', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-sse-post-limit-'))
  const rt = {
    home,
    ctx: {},
    state: { bots: {}, rooms: {}, revision: 1 },
    botOf: id => ({ id }),
    roomOf: id => ({ id, members: [] }),
  }
  const auth = createApiAuth(rt)
  const sseLeases = createSseLeaseManager({ maxSseConnections: 1 })
  const sseClients = new Set()
  let launches = 0
  const run = { runId: 'run_post', target: { kind: 'bot', id: 'b1' }, status: 'running', output: { text: '' } }
  const runs = {
    getRunForPrincipal: () => ({ ok: true, run }),
    subscribeRun: () => () => {},
    startGroupRun: async ({ acquireStreamLease } = {}) => {
      if (typeof acquireStreamLease === 'function') acquireStreamLease()
      return { run, replayed: false }
    },
  }
  const routes = createApiRoutes(rt, { auth, runs, sseClients, sseLeases })
  const principal = { keyId: 'tok', hasScope: () => true, assertBotAccess: () => ({ ok: true }), canAccessBot: () => true }
  routes.service.sendToBot = async (_p, _id, _body, { acquireStreamLease } = {}) => {
    if (typeof acquireStreamLease === 'function') acquireStreamLease()
    launches += 1
    return { run }
  }
  t.after(async () => {
    for (const client of Array.from(sseClients)) client.close()
    await routes.dispose()
    await auth.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  // Hold the single slot with a manual lease, as if another stream were live.
  const held = sseLeases.acquire().lease
  const body = JSON.stringify({ text: 'go', stream: true })
  const makeReq = () => {
    const req = new EventEmitter()
    req.method = 'POST'
    req.headers = { 'content-type': 'application/json' }
    req[Symbol.asyncIterator] = async function* () { yield Buffer.from(body) }
    return req
  }
  const makeRes = () => Object.assign(new EventEmitter(), {
    writableEnded: false,
    writableLength: 0,
    destroyed: false,
    writeHead() {},
    write() {},
    end() { this.writableEnded = true },
    destroy() { this.destroyed = true },
  })

  for (const path of ['/v1/bots/b1/messages', '/v1/groups/g1/messages']) {
    await assert.rejects(
      routes.handleV1(makeReq(), makeRes(), new URL(`http://localhost${path}`), { ...principal, assertRoomAccess: () => ({ ok: true }), canAccessRoom: () => true }, {}),
      error => error.status === 429 && error.code === 'api/sse-connection-limit',
    )
  }
  assert.equal(launches, 0, 'over-limit streaming POST must never launch a run')

  // A launch failure after the lease was taken releases it exactly once.
  held.release()
  assert.equal(sseLeases.activeCount(), 0)
  routes.service.sendToBot = async (_p, _id, _body, { acquireStreamLease } = {}) => {
    if (typeof acquireStreamLease === 'function') acquireStreamLease()
    launches += 1
    throw Object.assign(new Error('kaput'), { status: 502, code: 'bot/turn-failed' })
  }
  await assert.rejects(
    routes.handleV1(makeReq(), makeRes(), new URL('http://localhost/v1/bots/b1/messages'), principal, {}),
    error => error.status === 502,
  )
  assert.equal(launches, 1)
  assert.equal(sseLeases.activeCount(), 0, 'a failed launch must not leak the pre-acquired lease')
})

test('a streaming POST acquires its lease for exactly the stream lifetime', async t => {
  const h = sseHarness(t, { maxSseConnections: 1 })
  const port = await h.port()
  const payload = JSON.stringify({ text: 'go', stream: true })

  const stream = await connectSse(port, '/v1/bots/b1/messages', { method: 'POST', headers: postHeaders(h.headers, payload), body: payload })
  assert.equal(stream.res.statusCode, 200)
  assert.match(String(stream.res.headers['content-type']), /text\/event-stream/)
  assert.equal(h.sseLeases.activeCount(), 1, 'the streaming POST holds its lease once open')

  // Normal completion through the live subscription ends the stream and frees
  // the lease — the full acquire-to-release lifecycle over real HTTP.
  h.emitRun({ event: 'run.completed', data: { runId: 'run_live', status: 'completed', output: { text: 'done' } } })
  assert.equal(await waitUntil(() => stream.output().includes('run.completed'), { timeoutMs: 2_000 }), true)
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 0, { timeoutMs: 2_000 }), true, 'completion releases the streaming POST lease')

  // A second streaming POST can take the freed slot, and destroying it
  // mid-run releases again.
  const second = await connectSse(port, '/v1/bots/b1/messages', { method: 'POST', headers: postHeaders(h.headers, payload), body: payload })
  assert.equal(second.res.statusCode, 200)
  assert.equal(h.sseLeases.activeCount(), 1)
  second.req.destroy()
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 0, { timeoutMs: 2_000 }), true, 'mid-stream disconnect releases the slot')
})

test('zombie stalled sockets free their lease exactly at the destroy-grace eviction', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-sse-zombie-'))
  const rt = { home, ctx: {}, state: { revision: 1 }, botOf: id => ({ id }) }
  const auth = createApiAuth(rt)
  const created = auth.createToken({ name: 'Zombie', scopes: ['read', 'message'], targetScope: 'all_public' })
  const checked = await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })
  assert.equal(checked.ok, true)
  const sseLeases = createSseLeaseManager({ maxSseConnections: 1 })
  const sseClients = new Set()
  const run = { runId: 'run_z', target: { kind: 'bot', id: 'b1' }, status: 'running', output: { text: '' } }
  const runs = {
    getRunForPrincipal: () => ({ ok: true, run }),
    subscribeRun: () => () => {},
  }
  const routes = createApiRoutes(rt, { auth, runs, sseClients, sseLeases })
  t.after(async () => {
    for (const client of Array.from(sseClients)) client.close()
    await routes.dispose()
    await auth.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  // The zombie shape: end() is swallowed and the socket NEVER emits finish or
  // close — exactly a frozen half-open client connection. The attached fake
  // socket is what distinguishes this from a pipelined queue position: the
  // response owns the connection, so the grace window applies.
  const socket = Object.assign(new EventEmitter(), {
    destroyed: false,
    destroy() { this.destroyed = true },
  })
  const req = new EventEmitter()
  req.method = 'GET'
  req.headers = {}
  req.socket = socket
  const res = Object.assign(new EventEmitter(), {
    writableEnded: false,
    writableLength: 0,
    destroyed: false,
    socket,
    writeHead() {},
    write() {},
    end() { this.writableEnded = true },
    destroy() { this.destroyed = true },
  })
  await routes.handleV1(req, res, new URL('http://localhost/v1/events/stream'), checked.token, {})
  assert.equal(sseLeases.activeCount(), 1)
  assert.equal(sseClients.size, 1)

  t.mock.timers.enable({ apis: ['setTimeout'], now: Date.now() })
  auth.revokeToken(created.meta.keyId)
  assert.equal(res.writableEnded, true, 'revoke end()s the stream synchronously')
  assert.equal(res.destroyed, false, 'the socket still gets its grace window')
  // The lease survives production stop but not socket teardown: still held
  // while the zombie connection itself is technically alive.
  assert.equal(sseLeases.activeCount(), 1, 'stop-producing does not free the connection lease')
  assert.equal(sseClients.size, 0, 'production teardown already removed the client')

  t.mock.timers.tick(1_499)
  assert.equal(res.destroyed, false)
  assert.equal(sseLeases.activeCount(), 1, 'the zombie still occupies its slot during the grace window')
  t.mock.timers.tick(1)
  assert.equal(res.destroyed, true, 'the stalled response is destroyed after the grace window')
  assert.equal(socket.destroyed, true, 'the stalled socket is destroyed with it')
  assert.equal(sseLeases.activeCount(), 0, 'eviction frees the lease even without any close event')

  const reuse = sseLeases.acquire()
  assert.equal(reuse.ok, true, 'the evicted slot is immediately reusable')
  reuse.lease.release()
})

test('a pipelined SSE that ends before socket attachment arms the destroy-grace fallback when it attaches', async t => {
  const h = sseHarness(t, { maxSseConnections: 2 })
  const port = await h.port()

  // A raw TCP client that writes two pipelined SSE GETs and NEVER reads a
  // byte: the second stream's terminal frame stalls on the socket the instant
  // the queued response attaches, so only the destroy-grace fallback — armed
  // at the attachment moment — can ever free its lease.
  const socket = net.connect(port, '127.0.0.1')
  socket.on('error', () => {})
  t.after(() => socket.destroy())
  await new Promise(resolve => socket.on('connect', resolve))
  socket.write(
    `GET /v1/runs/run_head/events HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${h.token}\r\nconnection: keep-alive\r\n\r\n`
    + `GET /v1/runs/run_tail/events HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${h.token}\r\nconnection: keep-alive\r\n\r\n`,
  )

  assert.equal(await waitUntil(() => h.sseClients.size === 2, { timeoutMs: 2_000 }), true, 'both pipelined streams opened')
  assert.equal(h.sseLeases.activeCount(), 2)
  const [headSeen, tailSeen] = h.seenRequests
  assert.notEqual(headSeen.res.socket, null, 'the first response owns the connection socket')
  assert.equal(tailSeen.res.socket, null, 'the queued response is not attached yet')

  // Watch the attachment through the 'socket' event instead of polling
  // res.socket: a finished response detaches its socket again, so the
  // observable window would otherwise be a race. The same listener corks the
  // connection inside the attachment burst (before Node flushes the buffered
  // pipeline bytes): together with the never-reading client this makes the
  // post-attachment stall deterministic on every platform — kernel buffer
  // capacity no longer decides whether finish can ever fire.
  let attachedAt = 0
  tailSeen.res.once('socket', (sock) => {
    attachedAt = Date.now()
    ;(sock ?? tailSeen.req.socket)?.cork?.()
  })

  // The queued stream ENDS while still unattached: its terminal frame and the
  // end() bytes sit in the pipeline queue behind the first response.
  const bigText = 'x'.repeat(1_800_000)
  h.emitRunFor('run_tail', { event: 'run.completed', data: { runId: 'run_tail', status: 'completed', output: { text: bigText } } })
  assert.equal(await waitUntil(() => tailSeen.res.writableEnded === true, { timeoutMs: 2_000 }), true, 'the queued stream ended before attachment')
  assert.equal(tailSeen.res.socket, null, 'still unattached behind the first response')

  // Now finish the predecessor with a tiny frame: loopback kernel buffers
  // absorb it even though the client never reads, so the first response
  // completes and the queued response finally ATTACHES to the socket.
  h.emitRunFor('run_head', { event: 'run.completed', data: { runId: 'run_head', status: 'completed', output: { text: 'done' } } })
  assert.equal(
    await waitUntil(() => attachedAt !== 0, { timeoutMs: 2_000 }),
    true,
    'the queued response attached once its predecessor finished',
  )
  // The connection is corked behind a client that never reads: the big
  // terminal frame stalls on the socket, so finish never fires. Only the
  // grace timer armed at attachment destroys the zombie — without it the
  // lease would leak behind the stalled socket forever.
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(tailSeen.res.writableFinished !== true, true, 'the stalled connection never lets the response finish')
  assert.equal(
    await waitUntil(() => h.sseLeases.activeCount() === 0, { timeoutMs: SSE_DESTROY_GRACE_MS + 2_500 }),
    true,
    'the destroy-grace fallback armed at attachment evicts the stalled stream',
  )
  assert.equal(await waitUntil(() => h.sseClients.size === 0, { timeoutMs: 2_000 }), true)
  assert.equal(h.runs.liveSubscriptions(), 0)
})

test('a token revoked while its terminal frame is queued behind a pipelined response never receives the frame', async t => {
  const h = sseHarness(t, { maxSseConnections: 2 })
  const port = await h.port()

  // Two pipelined SSE subscriptions on one shared connection.
  const client = connectRawTcp(port)
  t.after(() => client.socket.destroy())
  client.socket.write(
    `GET /v1/runs/run_head/events HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${h.token}\r\nconnection: keep-alive\r\n\r\n`
    + `GET /v1/runs/run_tail/events HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${h.token}\r\nconnection: keep-alive\r\n\r\n`,
  )
  assert.equal(await waitUntil(() => h.sseClients.size === 2, { timeoutMs: 2_000 }), true, 'both pipelined streams opened')
  const tailRes = h.seenRequests[1].res

  // The queued stream commits its terminal frame behind the predecessor and
  // ends. None of those bytes can flush yet: the first response is still open.
  h.emitRunFor('run_tail', { event: 'run.completed', data: { runId: 'run_tail', status: 'completed', output: { text: 'REVOKED_TERMINAL_SECRET' } } })
  assert.equal(await waitUntil(() => tailRes.writableEnded === true, { timeoutMs: 2_000 }), true, 'the queued stream ended with its terminal frame buffered')
  assert.equal(tailRes.socket, null, 'the terminal frame is still queued behind the first response')

  // Revoke the token NOW — while the terminal frame is still unsent. The
  // eviction must retract every unsent byte of the revoked client instead of
  // flushing the frame once the predecessor finishes.
  h.auth.revokeToken(h.created.meta.keyId)
  assert.equal(await waitUntil(() => client.socket.destroyed === true, { timeoutMs: 2_000 }), true, 'revocation destroyed the shared connection')
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 0, { timeoutMs: 2_000 }), true, 'both leases released')
  assert.equal(await waitUntil(() => h.sseClients.size === 0, { timeoutMs: 2_000 }), true)
  assert.equal(h.runs.liveSubscriptions(), 0)

  // Give any wrongly-scheduled flush a fair chance to happen, then verify.
  await new Promise(resolve => setTimeout(resolve, 300))
  const wire = client.output()
  assert.equal(wire.includes('REVOKED_TERMINAL_SECRET'), false, 'the revoked client never receives the queued terminal frame')
  const statusLines = wire.match(/HTTP\/1\.1 200/g) ?? []
  assert.ok(statusLines.length <= 1, 'the revoked stream never sends a second status line')
})

test('a token that expires naturally while its terminal frame is queued behind a pipelined response never receives the frame', async t => {
  for (const [label, buildTail, emitTail] of [
    [
      'REST',
      token => `GET /v1/runs/run_tail/events HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${token}\r\nconnection: keep-alive\r\n\r\n`,
      h => h.emitRunFor('run_tail', { event: 'run.completed', data: { runId: 'run_tail', status: 'completed', output: { text: 'EXPIRED_TERMINAL_SECRET' } } }),
    ],
    [
      'OpenAI',
      (token) => {
        const body = JSON.stringify({ model: 'dsbot/bot/b1', stream: true, messages: [{ role: 'user', content: 'go' }] })
        return `POST /compat/openai/v1/chat/completions HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${token}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: keep-alive\r\n\r\n${body}`
      },
      h => h.emitRunFor('run_live', { event: 'run.completed', data: { runId: 'run_live', status: 'completed', output: { text: 'EXPIRED_TERMINAL_SECRET' } } }),
    ],
  ]) {
    const h = sseHarness(t, { maxSseConnections: 2 })
    const port = await h.port()
    // Head uses the non-expiring token; ONLY the queued tail uses the expiring
    // token so teardown can only come from the tail's OWN expiryTimer surviving
    // cleanup(). Give the token a generous 60s lifetime so TCP setup and scrypt
    // verification never expire under CI load, capture the real expiryTimer
    // scheduled by openSse/openai, assert cleanup() leaves it armed, then
    // advance Date.now past expiresAt and trigger that real timer callback.
    const realSetTimeout = globalThis.setTimeout
    const realClearTimeout = globalThis.clearTimeout
    const realDateNow = Date.now
    const capturedTimers = new Map()
    globalThis.setTimeout = (fn, delay, ...args) => {
      const handle = realSetTimeout(fn, delay, ...args)
      if (typeof delay === 'number' && delay >= 45_000 && delay <= 60_000) {
        capturedTimers.set(handle, { fn: () => fn(...args), cleared: false })
      }
      return handle
    }
    globalThis.clearTimeout = (handle) => {
      const entry = capturedTimers.get(handle)
      if (entry) entry.cleared = true
      return realClearTimeout(handle)
    }

    try {
      const expiresAt = realDateNow() + 60_000
      const expiring = h.auth.createToken({
        name: `Expiring-${label}`,
        scopes: ['read', 'message'],
        targetScope: 'all_public',
        expiresAt,
      })

      const client = connectRawTcp(port)
      t.after(() => client.socket.destroy())
      client.socket.write(
        `GET /v1/runs/run_head/events HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${h.token}\r\nconnection: keep-alive\r\n\r\n`
        + buildTail(expiring.token),
      )
      assert.equal(await waitUntil(() => h.sseClients.size === 2, { timeoutMs: 2_000 }), true, `${label}: both pipelined streams opened`)
      const tailRes = h.seenRequests[1].res

      // Commit the tail's terminal frame and end() it BEFORE expiry while it is
      // still unattached behind run_head. cleanup() runs here; expiryTimer must
      // survive until teardown() so natural expiry still retracts the buffered bytes.
      emitTail(h)
      assert.equal(await waitUntil(() => tailRes.writableEnded === true, { timeoutMs: 2_000 }), true, `${label}: queued tail ended before expiry`)
      assert.equal(tailRes.socket, null, `${label}: queued tail is still unattached behind head`)

      const armedExpiryTimers = [...capturedTimers.entries()].filter(([, entry]) => !entry.cleared)
      assert.equal(armedExpiryTimers.length, 1, `${label}: tail expiryTimer survived cleanup()`)
      const [expiryHandle, expiryEntry] = armedExpiryTimers[0]

      // Fire the real expiryTimer callback at natural expiry (no revokeToken call!).
      // Offset realDateNow() instead of freezing it so waitUntil() deadlines still advance.
      realClearTimeout(expiryHandle)
      Date.now = () => realDateNow() + 65_000
      expiryEntry.fn()

      assert.equal(
        await waitUntil(() => client.socket.destroyed === true, { timeoutMs: 2_000 }),
        true,
        `${label}: natural expiry destroyed the shared connection before flushing queued bytes`,
      )
      assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 0, { timeoutMs: 2_000 }), true, `${label}: both leases released`)
      assert.equal(await waitUntil(() => h.sseClients.size === 0, { timeoutMs: 2_000 }), true, `${label}: no clients left`)
      assert.equal(h.runs.liveSubscriptions(), 0, `${label}: no live subscriptions left`)

      await new Promise(resolve => realSetTimeout(resolve, 150))
      const wire = client.output()
      assert.equal(wire.includes('EXPIRED_TERMINAL_SECRET'), false, `${label}: expired client never receives the queued terminal frame`)
    } finally {
      for (const handle of capturedTimers.keys()) realClearTimeout(handle)
      Date.now = realDateNow
      globalThis.setTimeout = realSetTimeout
      globalThis.clearTimeout = realClearTimeout
    }
  }
})

test('a queued pipelined response whose token expired before its expiry timer fires destroys on socket attach before flushing', async t => {
  for (const [label, buildTail, emitTail] of [
    [
      'REST',
      token => `GET /v1/runs/run_tail/events HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${token}\r\nconnection: keep-alive\r\n\r\n`,
      h => h.emitRunFor('run_tail', { event: 'run.completed', data: { runId: 'run_tail', status: 'completed', output: { text: 'EXPIRED_ATTACH_RACE_SECRET' } } }),
    ],
    [
      'OpenAI',
      (token) => {
        const body = JSON.stringify({ model: 'dsbot/bot/b1', stream: true, messages: [{ role: 'user', content: 'go' }] })
        return `POST /compat/openai/v1/chat/completions HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${token}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: keep-alive\r\n\r\n${body}`
      },
      h => h.emitRunFor('run_live', { event: 'run.completed', data: { runId: 'run_live', status: 'completed', output: { text: 'EXPIRED_ATTACH_RACE_SECRET' } } }),
    ],
  ]) {
    const h = sseHarness(t, { maxSseConnections: 2 })
    const port = await h.port()
    // Generous 60s expiry window so slow CI never expires during setup; once
    // the tail is deterministically queued and ended, we advance Date.now
    // past expiresAt so expiryTimer has not fired when head finishes.
    const expiresAt = Date.now() + 60_000
    const expiring = h.auth.createToken({
      name: `AttachRace-${label}`,
      scopes: ['read', 'message'],
      targetScope: 'all_public',
      expiresAt,
    })

    const client = connectRawTcp(port)
    t.after(() => client.socket.destroy())
    client.socket.write(
      `GET /v1/runs/run_head/events HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${h.token}\r\nconnection: keep-alive\r\n\r\n`
      + buildTail(expiring.token),
    )
    assert.equal(await waitUntil(() => h.sseClients.size === 2, { timeoutMs: 2_000 }), true, `${label}: both pipelined streams opened`)
    const tailRes = h.seenRequests[1].res

    // End the queued tail while still unattached behind head.
    emitTail(h)
    assert.equal(await waitUntil(() => tailRes.writableEnded === true, { timeoutMs: 2_000 }), true, `${label}: queued tail ended before expiry`)
    assert.equal(tailRes.socket, null, `${label}: queued tail is still unattached`)

    // Advance Date.now past expiresAt with a controlled clock so the token IS
    // expired while the 60s expiryTimer has NOT fired, then finish head so
    // assignSocket() attaches the tail synchronously while expired.
    let attachedObserved = false
    tailRes.once('socket', () => { attachedObserved = true })
    const realDateNow = Date.now
    Date.now = () => expiresAt + 5
    try {
      h.emitRunFor('run_head', { event: 'run.completed', data: { runId: 'run_head', status: 'completed', output: { text: 'head-done' } } })
      assert.equal(
        await new Promise((resolve) => {
          const check = () => {
            if (attachedObserved || client.socket.destroyed) resolve(true)
            else setTimeout(check, 5)
          }
          setTimeout(() => resolve(false), 2_000).unref?.()
          check()
        }),
        true,
        `${label}: head finished and tail reached attach while clock was past expiresAt`,
      )
    } finally {
      Date.now = realDateNow
    }

    assert.equal(await waitUntil(() => client.socket.destroyed === true, { timeoutMs: 2_000 }), true, `${label}: socket attach auth re-check destroyed the connection`)
    assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 0, { timeoutMs: 2_000 }), true, `${label}: leases released`)
    assert.equal(await waitUntil(() => h.sseClients.size === 0, { timeoutMs: 2_000 }), true, `${label}: clients cleared`)
    assert.equal(h.runs.liveSubscriptions(), 0, `${label}: subscriptions cleared`)
    assert.equal(attachedObserved, true, `${label}: tail genuinely reached assignSocket() before the expiry timer ran`)

    await new Promise(resolve => setTimeout(resolve, 150))
    const wire = client.output()
    assert.equal(wire.includes('EXPIRED_ATTACH_RACE_SECRET'), false, `${label}: queued expired terminal frame must never flush during assignSocket`)
  }
})

test('a re-entrant cross-process revocation during socket attach on an un-ended pipelined stream destroys without flushing buffered frames', async t => {
  for (const [label, buildTail, emitDelta] of [
    [
      'REST',
      token => `GET /v1/runs/run_tail/events HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${token}\r\nconnection: keep-alive\r\n\r\n`,
      h => h.emitRunFor('run_tail', { event: 'delta', data: { text: 'REENTRANT_REVOKED_SECRET' } }),
    ],
    [
      'OpenAI',
      (token) => {
        const body = JSON.stringify({ model: 'dsbot/bot/b1', stream: true, messages: [{ role: 'user', content: 'go' }] })
        return `POST /compat/openai/v1/chat/completions HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${token}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: keep-alive\r\n\r\n${body}`
      },
      h => h.emitRunFor('run_live', { event: 'delta', data: { text: 'REENTRANT_REVOKED_SECRET' } }),
    ],
  ]) {
    const h = sseHarness(t, { maxSseConnections: 2 })
    const port = await h.port()
    const revocable = h.auth.createToken({
      name: `ReentrantRevoke-${label}`,
      scopes: ['read', 'message'],
      targetScope: 'all_public',
    })

    const client = connectRawTcp(port)
    t.after(() => client.socket.destroy())
    client.socket.write(
      `GET /v1/runs/run_head/events HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${h.token}\r\nconnection: keep-alive\r\n\r\n`
      + buildTail(revocable.token),
    )
    assert.equal(await waitUntil(() => h.sseClients.size === 2, { timeoutMs: 2_000 }), true, `${label}: both pipelined streams opened`)
    const tailRes = h.seenRequests[1].res

    // Buffer a real coordinator `delta` frame (`{ event: 'delta', data: { text } }`)
    // on the still-open, unattached tail stream and prove the secret bytes
    // actually grew tailRes's pre-attach buffer before finishing head.
    const bufferedBefore = tailRes.outputSize ?? 0
    emitDelta(h)
    assert.equal(
      await waitUntil(
        () => (tailRes.outputSize ?? 0) > bufferedBefore
          && Array.isArray(tailRes.outputData)
          && tailRes.outputData.some(chunk => String(chunk?.data ?? '').includes('REENTRANT_REVOKED_SECRET')),
        { timeoutMs: 2_000 },
      ),
      true,
      `${label}: tail response buffer actually holds the queued secret payload before head finishes`,
    )
    assert.equal(tailRes.writableEnded, false, `${label}: tail stream is still open (un-ended)`)
    assert.equal(tailRes.socket, null, `${label}: tail stream is still unattached behind head`)

    // Rewrite api-tokens.json directly on disk right as tailRes.assignSocket()
    // fires 'socket' — BEFORE createSseEnder's onSocketAttach listener runs —
    // simulating a cross-process revocation landing between head's final write
    // and tail's socket attachment: onSocketAttach calls isCurrent() -> sync
    // token reload -> synchronous onTokenChange -> client.close() while
    // res.socket is ALREADY assigned. isPreFlush() must skip writing
    // shutdown/[DONE] and destroy immediately before any buffered bytes flush.
    const tokensPath = join(h.rt.home, 'api-tokens.json')
    const entries = JSON.parse(readFileSync(tokensPath, 'utf8'))
    const target = entries.find(entry => entry.keyId === revocable.meta.keyId)
    assert.ok(target, `${label}: target token exists in api-tokens.json`)
    target.revoked = true

    let attachedObserved = false
    tailRes.prependOnceListener('socket', () => {
      attachedObserved = true
      writeFileSync(tokensPath, JSON.stringify(entries, null, 2))
    })
    h.emitRunFor('run_head', { event: 'run.completed', data: { runId: 'run_head', status: 'completed', output: { text: 'head-done' } } })

    assert.equal(await waitUntil(() => client.socket.destroyed === true, { timeoutMs: 2_000 }), true, `${label}: re-entrant revocation destroyed the connection`)
    assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 0, { timeoutMs: 2_000 }), true, `${label}: leases released`)
    assert.equal(await waitUntil(() => h.sseClients.size === 0, { timeoutMs: 2_000 }), true, `${label}: clients cleared`)
    assert.equal(h.runs.liveSubscriptions(), 0, `${label}: subscriptions cleared`)
    assert.equal(attachedObserved, true, `${label}: tail reached assignSocket() and triggered sync reload`)

    await new Promise(resolve => setTimeout(resolve, 150))
    const wire = client.output()
    assert.equal(wire.includes('REENTRANT_REVOKED_SECRET'), false, `${label}: buffered secret must never flush during re-entrant attach revocation`)
    assert.equal(wire.includes('server_shutdown'), false, `${label}: must not write shutdown frame before destroying`)
    assert.equal(wire.includes('[DONE]'), false, `${label}: must not write [DONE] frame before destroying`)
  }
})

test('a pipelined streaming POST disconnecting before socket attachment releases lease, client, and subscription', async t => {
  for (const [label, path, payload] of [
    ['REST', '/v1/bots/b1/messages', JSON.stringify({ text: 'go', stream: true })],
    ['OpenAI', '/compat/openai/v1/chat/completions', JSON.stringify({ model: 'dsbot/bot/b1', stream: true, messages: [{ role: 'user', content: 'go' }] })],
  ]) {
    const h = sseHarness(t, { maxSseConnections: 4 })
    const port = await h.port()
    const client = connectRawTcp(port)
    client.socket.write(
      `GET /v1/runs/run_live/events HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${h.token}\r\nconnection: keep-alive\r\n\r\n`
      + `POST ${path} HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${h.token}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(payload)}\r\nconnection: keep-alive\r\n\r\n${payload}`,
    )
    assert.equal(
      await waitUntil(() => h.sseClients.size === 2 && h.runs.liveSubscriptions() === 2, { timeoutMs: 2_000 }),
      true,
      `${label}: the GET stream and the pipelined streaming POST are both open and subscribed`,
    )
    assert.equal(h.sseLeases.activeCount(), 2)
    assert.equal(h.seenRequests[1].res.socket, null, `${label}: the streaming POST response is queued behind the first response`)

    // Disconnect BEFORE the queued response ever attaches. On Node 22 the
    // queued response emits no close of its own, so every piece of teardown
    // must follow the one signal that always exists: the lease release driven
    // by the shared connection socket.
    client.socket.destroy()
    assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 0, { timeoutMs: 2_000 }), true, `${label}: disconnect releases both leases`)
    assert.equal(await waitUntil(() => h.sseClients.size === 0, { timeoutMs: 2_000 }), true, `${label}: disconnect tears down both stream clients`)
    assert.equal(await waitUntil(() => h.runs.liveSubscriptions() === 0, { timeoutMs: 2_000 }), true, `${label}: disconnect unsubscribes both run subscriptions`)
  }
})

test('OpenAI streaming ends cleanly when the run subscription fails instead of leaking an open 200 stream', async t => {
  for (const mode of ['null', 'throw']) {
    const h = sseHarness(t, { maxSseConnections: 2 })
    const port = await h.port()
    h.setSubscribeMode(mode)
    const payload = JSON.stringify({ model: 'dsbot/bot/b1', stream: true, messages: [{ role: 'user', content: 'hi' }] })
    const headers = postHeaders(h.headers, payload)
    const res = await new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: '/compat/openai/v1/chat/completions', method: 'POST', headers }, resolve)
      req.on('error', reject)
      req.end(payload)
    })
    assert.equal(res.statusCode, 200, `${mode}: headers were already committed before the subscription ran`)
    // The stream must END through the unified teardown — never stay open on
    // keepalives holding its lease. readResponse hanging would fail the test
    // by timeout.
    const text = await readResponse(res)
    assert.equal(text.includes('[DONE]'), true, `${mode}: the failed subscription ends through the unified [DONE] teardown`)
    assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 0, { timeoutMs: 2_000 }), true, `${mode}: no lease leaks behind the failed stream`)
    assert.equal(await waitUntil(() => h.sseClients.size === 0, { timeoutMs: 2_000 }), true, `${mode}: no client leaks behind the failed stream`)
    assert.equal(h.runs.liveSubscriptions(), 0, `${mode}: no subscription survives the failed stream`)
  }
})

// Real-coordinator harness over real HTTP: the run lifecycle, attachment
// ownership, and idempotency validation all run in the production modules —
// only the Bot-facing sendUser boundary is stubbed, because the failures
// under test happen before any dispatch.
function realApiHarness(t, { maxSseConnections = 1 } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-sse-realcoord-'))
  const bots = { b1: { id: 'b1', name: 'Chief', private: false } }
  const rooms = { g1: { id: 'g1', name: 'Team', members: ['b1'] } }
  const rt = {
    home,
    ctx: { on: () => () => {}, get: () => undefined },
    state: { bots, rooms, questions: {}, views: {}, secretRequests: {}, revision: 1 },
    live: new Map(),
    chatOwners: new Map(),
    roomOwners: new Map(),
    groupOwners: new Map(),
    botOf: id => bots[id],
    roomOf: id => rooms[id],
    chatOf: id => id,
    sessionOfRoom: room => room?.id,
    isMain: () => false,
    own: () => false,
    sendUser: async () => {},
    refresh: async () => {},
  }
  const auth = createApiAuth(rt)
  auth.updateConfig({ openaiCompat: true })
  const created = auth.createToken({ name: 'RealCoord', scopes: ['read', 'message'], targetScope: 'all_public' })
  const runs = createRunCoordinator(rt, auth)
  runs.attachListeners()
  const sseLeases = createSseLeaseManager({ maxSseConnections })
  const sseClients = new Set()
  const routes = createApiRoutes(rt, { auth, runs, sseClients, sseLeases })
  const server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        const check = await auth.authenticate(req)
        if (!check.ok) {
          sendError(res, check)
          return
        }
        if (await routes.handleV1(req, res, url, check.token, {})) return
        sendError(res, { status: 404, code: 'api/not-found', message: 'not found' })
      } catch (error) {
        if (!res.headersSent) sendError(res, error)
        else if (!res.writableEnded) res.end()
      }
    })()
  })
  const started = new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(async () => {
    for (const client of Array.from(sseClients)) client.close()
    sseClients.clear()
    sseLeases.drain()
    try { server.closeAllConnections?.() } catch { /* already closed */ }
    await new Promise((resolve) => server.close(() => resolve()))
    runs.dispose()
    await routes.dispose()
    await auth.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return {
    rt,
    auth,
    runs,
    created,
    token: created.token,
    sseLeases,
    sseClients,
    routes,
    server,
    headers: { authorization: `Bearer ${created.token}`, host: 'localhost' },
    port: async () => {
      await started
      return server.address().port
    },
  }
}

async function postJson(port, path, headers, payload, extraHeaders = {}) {
  const res = await new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', headers: { ...postHeaders(headers, payload), ...extraHeaders } }, resolve)
    req.on('error', reject)
    req.end(payload)
  })
  const text = await readResponse(res)
  let body = null
  try { body = JSON.parse(text) } catch { /* an SSE stream or empty body */ }
  return { status: res.statusCode, headers: res.headers, body, text }
}

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0KsAAAAASUVORK5CYII='

test('a group streaming POST rejected at the SSE cap releases inline budget and staged upload references', async t => {
  const h = realApiHarness(t, { maxSseConnections: 1 })
  const port = await h.port()

  // Stage a real upload through the real endpoint, then measure the baseline
  // of the shared in-flight body budget.
  const staged = await postJson(port, '/v1/uploads', h.headers, JSON.stringify({ name: 'photo.png', data: PNG_BASE64 }))
  assert.equal(staged.status, 201)
  const uploadId = staged.body.uploadId
  assert.equal(h.routes.uploadsSnapshot().find(entry => entry.id === uploadId)?.inFlight ?? null, 0)
  const baseline = inFlightBodyBytesNow()

  // Fill the single SSE slot so the streaming POST rejects with 429 inside
  // startGroupRun — BEFORE the run tracker exists to own the attachments.
  const held = sseLeasesHeld(h.sseLeases)
  const payload = JSON.stringify({
    text: 'go',
    stream: true,
    attachments: [{ uploadId }, { name: 'inline.png', data: PNG_BASE64 }],
  })
  const rejected = await postJson(port, '/v1/groups/g1/messages', h.headers, payload)
  assert.equal(rejected.status, 429, 'the streaming POST is rejected at the SSE connection cap')
  assert.equal(rejected.body.error.code, 'api/sse-connection-limit')

  // The 429 exit must release exactly what resolving the attachments
  // reserved: the inline attachment bytes leave the shared in-flight budget
  // and the staged upload's in-flight reference count returns to zero.
  assert.equal(inFlightBodyBytesNow(), baseline, 'the inline attachment byte budget is fully released after the 429')
  assert.equal(h.routes.uploadsSnapshot().find(entry => entry.id === uploadId)?.inFlight ?? null, 0, 'the staged upload keeps no in-flight reference after the 429')

  // Once the cap frees, the same attachments are still usable: the staged
  // upload was not consumed or corrupted by the rejected attempt.
  held.release()
  assert.equal(h.sseLeases.activeCount(), 0)
  const accepted = await postJson(port, '/v1/groups/g1/messages', h.headers, JSON.stringify({ text: 'go', attachments: [{ uploadId }] }))
  assert.equal(accepted.status, 202, 'the same staged upload works in a later message')
  assert.equal(await waitUntil(() => inFlightBodyBytesNow() === baseline, { timeoutMs: 2_000 }), true, 'the accepted message settles its budget too')
})

test('startGroupRun releases attachments and acquired run slots on pre-handoff exceptions (text coercion and tracker construction)', async t => {
  const h = realApiHarness(t, { maxSseConnections: 2 })
  const port = await h.port()
  const singleSlot = h.auth.createToken({
    name: 'SingleSlot',
    scopes: ['read', 'message'],
    targetScope: 'all_public',
    maxConcurrentRuns: 1,
  })
  const singleHeaders = { authorization: `Bearer ${singleSlot.token}`, host: 'localhost' }

  const staged = await postJson(port, '/v1/uploads', singleHeaders, JSON.stringify({ name: 'photo.png', data: PNG_BASE64 }))
  assert.equal(staged.status, 201)
  const uploadId = staged.body.uploadId
  const baseline = inFlightBodyBytesNow()

  // Case 1: text coercion throws at startGroupRun entry (before lease/slot acquisition).
  let releasedInline = 0
  const principal = (await h.auth.authenticate({ headers: singleHeaders, socket: { remoteAddress: '127.0.0.1' } })).token
  await assert.rejects(
    h.runs.startGroupRun({
      principal,
      room: h.rt.roomOf('g1'),
      text: { toString() { throw new Error('boom-text-coercion') } },
      attachments: [{ release() { releasedInline += 1 } }],
    }),
    /boom-text-coercion/,
  )
  assert.equal(releasedInline, 1, 'text coercion throw still releases attachments via pre-handoff finally')

  // Case 2: failure AFTER acquireRunSlot (rt.sessionOfRoom throws during tracker
  // construction) must release BOTH attachments AND the acquired run slot.
  const realSessionOfRoom = h.rt.sessionOfRoom
  h.rt.sessionOfRoom = () => { throw new Error('boom-session-of-room') }
  const failed = await postJson(
    port,
    '/v1/groups/g1/messages',
    singleHeaders,
    JSON.stringify({ text: 'go', attachments: [{ uploadId }, { name: 'inline.png', data: PNG_BASE64 }] }),
  )
  h.rt.sessionOfRoom = realSessionOfRoom
  assert.equal(failed.status, 500, 'pre-handoff tracker construction error returns 500')
  assert.equal(inFlightBodyBytesNow(), baseline, 'inline attachment byte budget is fully released on post-slot throw')
  assert.equal(h.routes.uploadsSnapshot().find(entry => entry.id === uploadId)?.inFlight ?? null, 0, 'staged upload inFlight returns to 0 on post-slot throw')

  // Because the acquired run slot was released too (maxConcurrentRuns: 1), a
  // follow-up message with the same staged upload succeeds cleanly.
  const followUp = await postJson(port, '/v1/groups/g1/messages', singleHeaders, JSON.stringify({ text: 'after-recovery', attachments: [{ uploadId }] }))
  assert.equal(followUp.status, 202, 'acquired run slot was released and upload remains reusable')
  assert.equal(await waitUntil(() => inFlightBodyBytesNow() === baseline, { timeoutMs: 2_000 }), true)
})

function sseLeasesHeld(sseLeases) {
  const acquired = sseLeases.acquire()
  assert.equal(acquired.ok, true)
  return acquired.lease
}

test('an invalid Idempotency-Key fails as 400 even when every SSE slot is occupied', async t => {
  const h = realApiHarness(t, { maxSseConnections: 1 })
  const port = await h.port()
  const held = sseLeasesHeld(h.sseLeases)
  t.after(() => held.release())

  const tooLongKey = 'k'.repeat(201)
  const streamPayload = JSON.stringify({ text: 'go', stream: true })
  for (const [label, path] of [
    ['bot', '/v1/bots/b1/messages'],
    ['group', '/v1/groups/g1/messages'],
  ]) {
    const rejected = await postJson(port, path, h.headers, streamPayload, { 'idempotency-key': tooLongKey })
    assert.equal(rejected.status, 400, `${label}: a malformed Idempotency-Key is a 400 even at full SSE capacity`)
    assert.equal(rejected.body.error.code, 'api/invalid')
    assert.match(rejected.body.error.message, /Idempotency-Key/)
  }

  // The control: the same request with a VALID key is the one that hits the
  // capacity 429, proving the 400 above was never a disguised slot rejection.
  for (const path of ['/v1/bots/b1/messages', '/v1/groups/g1/messages']) {
    const valid = await postJson(port, path, h.headers, streamPayload, { 'idempotency-key': 'valid-key' })
    assert.equal(valid.status, 429, `${path}: a valid streaming request at full capacity 429s`)
    assert.equal(valid.body.error.code, 'api/sse-connection-limit')
  }
  assert.equal(h.sseLeases.activeCount(), 1, 'no rejected request ever consumed or probed a slot')
})

test('server shutdown and restart over real HTTP closes streams and leaves the lease count at zero', async t => {
  const h = sseHarness(t, { maxSseConnections: 2 })
  const port = await h.port()
  const first = await connectSse(port, '/v1/events/stream', { headers: h.headers })
  const second = await connectSse(port, '/v1/runs/run_live/events', { headers: h.headers })
  assert.equal(first.res.statusCode, 200)
  assert.equal(second.res.statusCode, 200)
  assert.equal(h.sseLeases.activeCount(), 2)

  // Stop the REAL server the way api/index.js stopServerLocked does — close
  // every stream client — but WITHOUT touching the lease manager manually:
  // the real socket teardown of closeAllConnections must release every lease
  // through the same lifecycle bindings production relies on.
  for (const client of Array.from(h.sseClients)) client.close()
  h.sseClients.clear()
  assert.equal(await waitUntil(() => first.output().includes('server_shutdown') || first.res.destroyed || first.res.readableEnded), true,
    'clients observe the shutdown frame or the teardown')
  try { h.server.closeAllConnections?.() } catch { /* already closed */ }
  await new Promise((resolve) => h.server.close(() => resolve()))
  assert.equal(
    await waitUntil(() => h.sseLeases.activeCount() === 0, { timeoutMs: 2_000 }),
    true,
    'real server socket teardown releases every lease without any manual drain',
  )
  first.req.destroy()
  second.req.destroy()

  // Restart the same server object: the lease generation is clean, slots are
  // free, and fresh streams count from zero.
  await new Promise((resolve, reject) => {
    h.server.once('error', reject)
    h.server.listen(0, '127.0.0.1', resolve)
  })
  const restartedPort = h.server.address().port
  assert.equal(h.sseLeases.activeCount(), 0, 'a restarted server starts from zero active leases')
  const fresh = await connectSse(restartedPort, '/v1/events/stream', { headers: h.headers })
  assert.equal(fresh.res.statusCode, 200, 'streams open again after the restart')
  assert.equal(h.sseLeases.activeCount(), 1)
  fresh.req.destroy()
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 0, { timeoutMs: 2_000 }), true)
})
