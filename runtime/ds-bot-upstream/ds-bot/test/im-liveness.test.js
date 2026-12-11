import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { setImmediate as flush } from 'node:timers/promises'
import { test } from 'node:test'
import dingtalk from '../src/host/im/platforms/dingtalk.js'
import feishu, { decodeFrame, encodeFrame } from '../src/host/im/platforms/feishu.js'
import qq from '../src/host/im/platforms/qq.js'
import slack from '../src/host/im/platforms/slack.js'
import { fetchWithDeadline, mediaSignal, readJson, timedFetch } from '../src/host/im/platforms/media.js'
import { clearProxyEnv } from './proxy-fixture.js'

clearProxyEnv()

const FIELDS = { appId: 'fixture', appSecret: 'fixture', clientId: 'fixture', clientSecret: 'fixture' }
const adapters = { feishu, dingtalk }
const POLICY_DENIAL = 'Access denied due to platform policy. Untrusted gateway response.'
const POLICY_ERROR = 'Feishu denied long-connection discovery under its platform policy. Contact Feishu support if the problem persists.'

function fixture(t, name, { autoOpen = true, constructFailures = 0, pauseHandshake = false, gatewayRefusals = 0, hang = [] } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000_000 })
  const sockets = []
  const statuses = []
  const messages = []
  const calls = []
  let constructors = 0
  let releaseHandshake
  // A fetch call whose path matches a `hang` prefix never answers on its own,
  // exactly like a connection the server accepted but never responds to — but it
  // still honors the abort signal, which a hung server's socket never would need
  // to. Entry strings can be removed to un-hang the next attempt.
  const hangOnce = (url, init) => hang.some(prefix => String(url).includes(prefix))
    ? new Promise((resolve, reject) => {
      const signal = init?.signal
      if (signal === undefined || signal === null) return
      if (signal.aborted) { reject(signal.reason); return }
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    : undefined
  class Socket extends EventTarget {
    readyState = 0
    sent = []
    closed = 0
    constructor(url) {
      super()
      constructors += 1
      if (constructors <= constructFailures) throw new Error('fixture socket unavailable')
      this.url = url
      sockets.push(this)
      if (autoOpen) queueMicrotask(() => this.open())
    }
    open() { this.readyState = 1; this.dispatchEvent(new Event('open')) }
    send(data) {
      assert.equal(this.readyState, 1)
      this.sent.push(data)
    }
    close() {
      this.closed += 1
      this.readyState = 2
      // A broken path need not send a close event, even after close() is called.
    }
    receive(data) { this.dispatchEvent(new MessageEvent('message', { data })) }
  }
  const environment = {
    WebSocket: Socket, config: {},
    async fetch(url, init) {
      const path = new URL(url).pathname
      calls.push(path)
      const hung = hangOnce(url, init)
      if (hung !== undefined) return hung
      if (path.includes('tenant_access_token')) return Response.json({ tenant_access_token: 'fixture-token', expire: 7200 })
      if (path === '/open-apis/bot/v3/info') return Response.json({ bot: { open_id: 'fixture-bot' } })
      if (path === '/gettoken') return Response.json({ errcode: 0, access_token: 'fixture-token', expires_in: 7200 })
      if (pauseHandshake) await new Promise(resolve => { releaseHandshake = resolve })
      if (name === 'feishu') {
        if (gatewayRefusals > 0) {
          gatewayRefusals -= 1
          return Response.json({ msg: POLICY_DENIAL })
        }
        return Response.json({
          code: 0, data: { URL: 'ws://fixture.invalid/feishu?service_id=100', ClientConfig: { PingInterval: 90 } },
        })
      }
      return Response.json({ endpoint: 'ws://fixture.invalid/dingtalk', ticket: 'fixture' })
    },
    log: { warn() {} },
  }
  const handle = adapters[name].connect(FIELDS, environment, {
    onStatus: status => statuses.push(status),
    onMessage: async message => { messages.push(message) },
    onAction() {},
  })
  t.after(() => handle.stop())
  return {
    handle, sockets, statuses, messages, calls, hang,
    constructors: () => constructors,
    release: () => releaseHandshake?.(),
    async advance(ms) { t.mock.timers.tick(ms); await flush() },
    async settle() { await flush(); await flush(); await flush() },
  }
}

// A Socket Mode fixture for slack.js: the same mocked-timer discipline as the
// stream fixtures, with the Web API answers `apps.connections.open` and
// `auth.test` expect. The fixture socket speaks nothing on its own — the
// platform's `hello` is pushed by the test, or never, which is the point.
function slackFixture(t, { hang = [] } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000_000 })
  const sockets = []
  const statuses = []
  const calls = []
  class Socket extends EventTarget {
    readyState = 0
    sent = []
    closed = 0
    constructor(url) {
      super()
      this.url = url
      sockets.push(this)
      queueMicrotask(() => this.open())
    }
    open() { this.readyState = 1; this.dispatchEvent(new Event('open')) }
    send(data) {
      assert.equal(this.readyState, 1)
      this.sent.push(data)
    }
    close() {
      this.closed += 1
      this.readyState = 2
      // A socket dead enough to never say hello need not answer close either.
    }
    receive(data) { this.dispatchEvent(new MessageEvent('message', { data })) }
  }
  const environment = {
    WebSocket: Socket, config: {},
    async fetch(url, init) {
      const path = new URL(url).pathname
      calls.push(path)
      if (hang.some(prefix => String(url).includes(prefix))) {
        return new Promise((resolve, reject) => {
          const signal = init?.signal
          if (signal === undefined || signal === null) return
          if (signal.aborted) { reject(signal.reason); return }
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      }
      if (path.endsWith('/auth.test')) return Response.json({ ok: true, user_id: 'U81', user: 'fixturebot' })
      if (path.endsWith('/apps.connections.open')) return Response.json({ ok: true, url: 'wss://fixture.invalid/slack' })
      return Response.json({ ok: true, ts: '1700.1' })
    },
    log: { warn() {} },
  }
  const handle = slack.connect({ appToken: 'xapp-fixture', botToken: 'xoxb-fixture' }, environment, {
    onStatus: status => statuses.push(status),
    async onMessage() {},
    onAction() {},
  })
  t.after(() => handle.stop())
  return {
    handle, sockets, statuses, calls, hang,
    async advance(ms) { t.mock.timers.tick(ms); await flush() },
    async settle() { await flush(); await flush(); await flush() },
  }
}

// Flushes microtask rounds until `fn` holds. Hung-fetch tests need this before
// ticking: the abort timer is armed when the fetch is really called, and a tick
// before that instant can never fire it.
const flushUntil = async (fn, rounds = 30) => {
  for (let round = 0; round < rounds; round += 1) {
    if (fn()) return true
    await flush()
  }
  return fn()
}

const pong = (interval = 90) => encodeFrame({
  method: 0, service: 100, headers: [{ key: 'type', value: 'pong' }],
  payload: Buffer.from(JSON.stringify({ PingInterval: interval })),
})
const pingFrames = socket => socket.sent.map(decodeFrame).filter(frame => frame.method === 0 && frame.headers.some(h => h.key === 'type' && h.value === 'ping'))
const keepalive = () => JSON.stringify({ type: 'SYSTEM', headers: { topic: 'KEEPALIVE' }, data: '' })
const inbound = name => name === 'feishu' ? encodeFrame({
  method: 1, headers: [{ key: 'type', value: 'event' }],
  payload: Buffer.from(JSON.stringify({
    header: { event_type: 'im.message.receive_v1' },
    event: { sender: { sender_id: { open_id: 'fixture-user' } }, message: { chat_type: 'p2p', chat_id: 'fixture-chat', message_type: 'text', content: '{"text":"hello"}' } },
  })),
}) : JSON.stringify({
  type: 'CALLBACK', headers: { messageId: 'fixture-message' },
  data: JSON.stringify({ conversationType: '1', senderStaffId: 'fixture-user', text: { content: 'hello' } }),
})

test('Feishu retries a code-less gateway policy refusal and recovers', async (t) => {
  const fake = fixture(t, 'feishu', { gatewayRefusals: 1 })
  await flush()
  assert.deepEqual(fake.statuses.at(-1), { state: 'retrying', error: POLICY_ERROR })
  await fake.advance(4_999)
  assert.equal(fake.sockets.length, 0)
  await fake.advance(1)
  assert.equal(fake.statuses.at(-1).state, 'ready')
  assert.equal(fake.sockets.length, 1)
})

test('Feishu stops after two retries of a code-less gateway policy refusal', async (t) => {
  const fake = fixture(t, 'feishu', { gatewayRefusals: Infinity })
  const attempts = () => fake.calls.filter(path => path === '/callback/ws/endpoint').length
  await flush()
  assert.equal(attempts(), 1)
  await fake.advance(5_000)
  assert.equal(attempts(), 2)
  await fake.advance(14_999)
  assert.equal(attempts(), 2)
  await fake.advance(1)
  await fake.advance(60_000)
  assert.equal(attempts(), 3)
  assert.equal(fake.sockets.length, 0)
  assert.deepEqual(fake.statuses.at(-1), { state: 'error', error: POLICY_ERROR })
})

test('Feishu sends a control ping using the handshake service id and interval', async (t) => {
  const fake = fixture(t, 'feishu')
  await flush()
  const socket = fake.sockets[0]
  assert.equal(pingFrames(socket).length, 1)
  assert.equal(pingFrames(socket)[0].service, 100)
  socket.receive(pong())
  await fake.advance(89_999)
  assert.equal(pingFrames(socket).length, 1)
  await fake.advance(1)
  assert.equal(pingFrames(socket).length, 2)
  assert.equal(fake.sockets.length, 1)
})

test('Feishu accepts pong interval updates without timing out a healthy idle connection', async (t) => {
  const fake = fixture(t, 'feishu')
  await flush()
  const socket = fake.sockets[0]
  socket.receive(pong(120))
  for (let index = 0; index < 8; index += 1) {
    await fake.advance(119_999)
    assert.equal(fake.sockets.length, 1)
    assert.equal(pingFrames(socket).length, index + 1)
    await fake.advance(1)
    assert.equal(pingFrames(socket).length, index + 2)
    socket.receive(pong(120))
  }
  assert.equal(socket.closed, 0)
  assert.equal(fake.statuses.at(-1).state, 'ready')
})

test('Feishu reconnects when its ping receives no frame', async (t) => {
  const fake = fixture(t, 'feishu')
  await flush()
  const first = fake.sockets[0]
  await fake.advance(30_001)
  assert.equal(first.closed, 1)
  assert.ok(fake.statuses.some(status => status.state === 'retrying' && /heartbeat/i.test(status.error)))
  await fake.advance(250)
  assert.equal(fake.sockets.length, 2)
  assert.equal(fake.statuses.at(-1).state, 'ready')
})

test('frequent Feishu pings do not postpone the timeout for a lost reply', async (t) => {
  const fake = fixture(t, 'feishu')
  await flush()
  fake.sockets[0].receive(pong(1))
  await fake.advance(1000)
  await fake.advance(30_001)
  assert.equal(fake.sockets[0].closed, 1)
  await fake.advance(250)
  assert.equal(fake.sockets.length, 2)
})

test('Feishu ignores invalid pong configuration and keeps the negotiated interval', async (t) => {
  const fake = fixture(t, 'feishu')
  await flush()
  const socket = fake.sockets[0]
  for (const payload of ['null', 'not json', '{"PingInterval":0}', '{"PingInterval":-1}', '{"PingInterval":"invalid"}']) {
    socket.receive(encodeFrame({ method: 0, headers: [{ key: 'type', value: 'pong' }], payload: Buffer.from(payload) }))
  }
  await fake.advance(89_999)
  assert.equal(pingFrames(socket).length, 1)
  assert.equal(socket.closed, 0)
  await fake.advance(1)
  assert.equal(pingFrames(socket).length, 2)
})

test('a Feishu event also proves liveness until the next scheduled ping', async (t) => {
  const fake = fixture(t, 'feishu')
  await flush()
  await fake.advance(10_000)
  fake.sockets[0].receive(inbound('feishu'))
  await fake.advance(60_000)
  assert.equal(fake.messages.length, 1)
  assert.equal(fake.sockets.length, 1)
  assert.equal(fake.sockets[0].closed, 0)
})

test('DingTalk reconnects after ten minutes without any inbound frame', async (t) => {
  const fake = fixture(t, 'dingtalk')
  await flush()
  await fake.advance(600_001)
  assert.equal(fake.sockets[0].closed, 1)
  assert.ok(fake.statuses.some(status => status.state === 'retrying' && /no frames|idle|silent/i.test(status.error)))
  await fake.advance(250)
  assert.equal(fake.sockets.length, 2)
})

test('DingTalk SYSTEM frames renew the idle deadline without requiring chat traffic', async (t) => {
  const fake = fixture(t, 'dingtalk')
  await flush()
  for (let index = 0; index < 4; index += 1) {
    await fake.advance(540_000)
    fake.sockets[0].receive(keepalive())
  }
  assert.equal(fake.sockets.length, 1)
  assert.equal(fake.sockets[0].closed, 0)
  assert.equal(fake.statuses.at(-1).state, 'ready')
})

test('DingTalk echoes SYSTEM ping data and headers back to the platform', async (t) => {
  const fake = fixture(t, 'dingtalk')
  await flush()
  const headers = { topic: 'ping', messageId: 'fixture-ping', connectionId: 'fixture-connection' }
  const data = '{"opaque":"fixture"}'
  fake.sockets[0].receive(JSON.stringify({ type: 'SYSTEM', headers, data }))
  const reply = JSON.parse(fake.sockets[0].sent.at(-1))
  assert.equal(reply.code, 200)
  assert.deepEqual(reply.headers, headers)
  assert.equal(reply.data, data)
})

test('DingTalk acknowledges a requested disconnect and reconnects without waiting for close', async (t) => {
  const fake = fixture(t, 'dingtalk')
  await flush()
  const first = fake.sockets[0]
  first.receive(JSON.stringify({ type: 'SYSTEM', headers: { topic: 'disconnect', messageId: 'fixture-disconnect' }, data: '' }))
  assert.equal(JSON.parse(first.sent.at(-1)).headers.messageId, 'fixture-disconnect')
  assert.equal(first.closed, 1)
  await fake.advance(250)
  assert.equal(fake.sockets.length, 2)
})

test('Feishu preserves already acknowledged fragments when a message continues after reconnect', async (t) => {
  const fake = fixture(t, 'feishu')
  await flush()
  const frame = decodeFrame(inbound('feishu'))
  const middle = Math.floor(frame.payload.length / 2)
  const part = seq => encodeFrame({
    ...frame,
    headers: [...frame.headers, { key: 'message_id', value: 'fixture-split' }, { key: 'sum', value: '2' }, { key: 'seq', value: String(seq) }],
    payload: seq === 1 ? frame.payload.subarray(0, middle) : frame.payload.subarray(middle),
  })
  fake.sockets[0].receive(part(1))
  fake.sockets[0].dispatchEvent(new Event('close'))
  await fake.advance(250)
  fake.sockets[1].receive(part(2))
  await flush()
  assert.equal(fake.messages.length, 1)
})

test('DingTalk times out a hung send as retryable, while stop still aborts it as stopped', async (t) => {
  // A hung sessionWebhook POST used to hold the send queue forever: the bare
  // stopping.signal bypassed the boundedFetch timeout entirely. Now the head
  // wait is bounded per request: the timeout surfaces as a retryable failure
  // (never permanent, never dropped), and a real stop still wins instantly.
  const fake = fixture(t, 'dingtalk', { hang: ['/webhook/'] })
  await flush()
  assert.equal(fake.sockets.length, 1)
  fake.sockets[0].receive(JSON.stringify({
    type: 'CALLBACK', headers: { messageId: 'fixture-callback' },
    data: JSON.stringify({
      conversationType: '1', senderStaffId: 'fixture-user', msgtype: 'text',
      text: { content: 'hello' }, sessionWebhook: 'https://fixture.invalid/webhook/fixture-session',
    }),
  }))
  await fake.settle()
  const timedOut = fake.handle.send({ key: 'fixture-user', kind: 'direct' }, { text: 'answer' })
  const outcome = timedOut.then(
    () => ({ resolved: true }),
    error => ({ permanent: error?.permanent === true, stopped: error?.stopped === true, name: error?.name }),
  )
  assert.equal(await flushUntil(() => fake.calls.some(path => path.includes('/webhook/'))), true, 'the webhook send was attempted')
  await fake.advance(60_001)
  await fake.settle()
  const verdict = await outcome
  assert.equal(verdict.resolved, undefined)
  assert.equal(verdict.stopped, false, 'a timeout is not a stop')
  assert.equal(verdict.permanent, false, 'a timeout is retryable, not permanent')
  assert.equal(verdict.name, 'TimeoutError')

  // A real stop while the same kind of send hangs still aborts it immediately,
  // long before the timeout would fire.
  const hanging = fake.handle.send({ key: 'fixture-user', kind: 'direct' }, { text: 'again' })
  const stoppedOutcome = hanging.then(
    () => ({ resolved: true }),
    error => ({ stopped: error?.stopped === true }),
  )
  await fake.settle()
  fake.handle.stop()
  assert.deepEqual(await stoppedOutcome, { stopped: true })
})

test('DingTalk times out a hung robot API send as retryable', async (t) => {
  // The OpenAPI path carried the same bare stopping.signal: a hung batchSend
  // stalled the queue the same way.
  const fake = fixture(t, 'dingtalk', { hang: ['/oToMessages/batchSend'] })
  await flush()
  assert.equal(fake.sockets.length, 1)
  const sending = fake.handle.send({ key: 'fixture-user', kind: 'direct' }, { text: 'push without a webhook' })
  const outcome = sending.then(
    () => ({ resolved: true }),
    error => ({ permanent: error?.permanent === true, stopped: error?.stopped === true, name: error?.name }),
  )
  assert.equal(await flushUntil(() => fake.calls.some(path => path.includes('/oToMessages/batchSend'))), true, 'the robot send was attempted')
  await fake.advance(60_001)
  await fake.settle()
  assert.deepEqual(await outcome, { permanent: false, stopped: false, name: 'TimeoutError' })
})

test('Slack times out a hung apps.connections.open and retries it', async (t) => {
  // The bare stopping.signal bypassed the timeout here too: a hung connection
  // handshake meant no error, no retry, no reconnect — forever. The retryable
  // timeout must schedule the normal backoff instead.
  const fake = slackFixture(t, { hang: ['/apps.connections.open'] })
  const attempts = () => fake.calls.filter(path => path.endsWith('/apps.connections.open')).length
  assert.equal(await flushUntil(() => attempts() === 1), true, 'the first handshake was attempted')
  assert.equal(fake.sockets.length, 0)
  await fake.advance(60_001)
  await fake.settle()
  assert.ok(fake.statuses.some(status => status.state === 'error' && /timed out/i.test(status.error)), 'the hung handshake is reported as a timeout')
  // The retry is scheduled on the normal backoff (250 ms first) and recovers
  // once the platform answers again.
  fake.hang.length = 0
  await fake.advance(250)
  assert.equal(await flushUntil(() => attempts() >= 2), true, 'apps.connections.open was retried after the timeout')
  assert.equal(await flushUntil(() => fake.sockets.length === 1), true, 'the retry opened the socket')
  fake.sockets[0].receive(JSON.stringify({ type: 'hello' }))
  await fake.settle()
  assert.equal(fake.statuses.at(-1).state, 'ready')
})

test('Slack tears down a socket that never sends hello and reconnects', async (t) => {
  const fake = slackFixture(t)
  assert.equal(await flushUntil(() => fake.sockets.length === 1), true, 'the socket connected')
  const first = fake.sockets[0]
  await fake.advance(29_999)
  assert.equal(first.closed, 0, 'the deadline has not fired yet')
  await fake.advance(2)
  await fake.settle()
  assert.equal(first.closed, 1, 'the silent socket is torn down')
  assert.ok(fake.statuses.some(status => /hello timed out/i.test(status.error ?? '')))
  // A hello that arrives after the teardown must not resurrect the dead socket.
  const statuses = fake.statuses.length
  first.receive(JSON.stringify({ type: 'hello' }))
  await fake.settle()
  assert.equal(fake.statuses.length, statuses, 'a late hello is ignored')
  await fake.advance(250)
  assert.equal(await flushUntil(() => fake.sockets.length === 2), true, 'the reconnect opens a fresh socket')
  fake.sockets[1].receive(JSON.stringify({ type: 'hello' }))
  await fake.settle()
  assert.equal(fake.statuses.at(-1).state, 'ready')
})

test('a late close from a torn-down Slack socket cannot disarm its replacement\'s hello deadline', async (t) => {
  // The hello deadline is one shared timer. The torn-down socket's close event
  // can arrive after its replacement already armed the next deadline — a close
  // handler that clears the timer before checking the socket's identity would
  // leave the live socket unwatched forever, exactly the silent death the
  // deadline was added for.
  const fake = slackFixture(t)
  assert.equal(await flushUntil(() => fake.sockets.length === 1), true, 'the socket connected')
  const first = fake.sockets[0]
  // The first socket never says hello and is torn down at the deadline; the
  // reconnect opens the second socket, which arms a fresh deadline.
  await fake.advance(30_001)
  await fake.settle()
  assert.equal(first.closed, 1, 'the silent socket is torn down')
  await fake.advance(250)
  assert.equal(await flushUntil(() => fake.sockets.length === 2), true, 'the reconnect opened a fresh socket')
  const second = fake.sockets[1]
  const statuses = fake.statuses.length
  // Only now does the torn-down socket's close event surface. It must be
  // ignored entirely: no timer cleared, no status, no extra reconnect.
  first.dispatchEvent(new Event('close'))
  await fake.settle()
  assert.equal(fake.statuses.length, statuses, 'a stale close reports nothing')
  // The second socket's deadline must still be armed: silence past it tears it
  // down and the reconnect opens a third socket.
  await fake.advance(30_001)
  await fake.settle()
  assert.equal(second.closed, 1, 'the replacement still times out without a hello')
  assert.equal(fake.statuses.filter(status => /hello timed out/i.test(status.error ?? '')).length, 2, 'both silent sockets hit the deadline')
  // No hello ever arrived, so the backoff has grown past the first 250 ms step.
  await fake.advance(500)
  assert.equal(await flushUntil(() => fake.sockets.length === 3), true, 'the second timeout reconnects')
  fake.sockets[2].receive(JSON.stringify({ type: 'hello' }))
  await fake.settle()
  assert.equal(fake.statuses.at(-1).state, 'ready')
})

test('Slack disarms the hello deadline once hello arrives, and stop cancels it', async (t) => {
  const fake = slackFixture(t)
  assert.equal(await flushUntil(() => fake.sockets.length === 1), true, 'the socket connected')
  const first = fake.sockets[0]
  first.receive(JSON.stringify({ type: 'hello' }))
  await fake.settle()
  assert.equal(fake.statuses.at(-1).state, 'ready')
  // Long past the deadline with a healthy hello: nothing is torn down.
  await fake.advance(120_000)
  await fake.settle()
  assert.equal(first.closed, 0)
  assert.equal(fake.sockets.length, 1)

  // A second connection whose socket goes silent is still caught; stopping
  // before the deadline must cancel the teardown and the reconnect.
  first.dispatchEvent(new Event('close'))
  await fake.advance(250)
  assert.equal(await flushUntil(() => fake.sockets.length === 2), true, 'the reconnect opened a fresh socket')
  const second = fake.sockets[1]
  await fake.advance(15_000)
  fake.handle.stop()
  await fake.advance(120_000)
  await fake.settle()
  assert.equal(fake.sockets.length, 2, 'no reconnect opens after stop')
  assert.equal(fake.statuses.some(status => /hello timed out/i.test(status.error ?? '')), false, 'the cancelled deadline never reports')
  assert.equal(second.closed, 1, 'stop still closes the silent socket once')
})

for (const name of Object.keys(adapters)) {
  test(`${name} recovers from error without close and ignores all stale socket events`, async (t) => {
    const fake = fixture(t, name)
    await flush()
    const first = fake.sockets[0]
    first.dispatchEvent(new Event('error'))
    first.dispatchEvent(new Event('close'))
    first.dispatchEvent(new Event('error'))
    assert.equal(first.closed, 1)
    assert.equal(fake.statuses.filter(status => status.state === 'retrying').length, 1)
    await fake.advance(250)
    assert.equal(fake.sockets.length, 2)
    const statusCount = fake.statuses.length
    first.open()
    first.receive(inbound(name))
    first.dispatchEvent(new Event('close'))
    await fake.advance(2_001)
    assert.equal(fake.messages.length, 0)
    assert.equal(fake.statuses.length, statusCount)
    assert.equal(fake.sockets.length, 2)
    fake.sockets[1].receive(inbound(name))
    await flush()
    assert.equal(fake.messages.length, 1)
    assert.equal(fake.messages[0].text, 'hello')
  })

  test(`${name} backs off repeated socket failures even when HTTP handshakes succeed`, async (t) => {
    const fake = fixture(t, name, { constructFailures: 3 })
    await flush()
    assert.equal(fake.constructors(), 1)
    await fake.advance(250)
    assert.equal(fake.constructors(), 2)
    await fake.advance(499)
    assert.equal(fake.constructors(), 2)
    await fake.advance(1)
    assert.equal(fake.constructors(), 3)
    await fake.advance(999)
    assert.equal(fake.constructors(), 3)
    await fake.advance(1)
    assert.equal(fake.constructors(), 4)
    assert.equal(fake.sockets.length, 1)
    assert.equal(fake.statuses.at(-1).state, 'ready')
  })

  test(`${name} retries a socket that never opens`, async (t) => {
    const fake = fixture(t, name, { autoOpen: false })
    await flush()
    await fake.advance(30_001)
    assert.equal(fake.sockets[0].closed, 1)
    assert.ok(fake.statuses.some(status => status.state === 'retrying' && /timed out/i.test(status.error)))
    await fake.advance(250)
    assert.equal(fake.sockets.length, 2)
  })

  test(`${name} cannot open a socket after stop during an HTTP handshake`, async (t) => {
    const fake = fixture(t, name, { pauseHandshake: true })
    await flush()
    fake.handle.stop()
    fake.release()
    await flush()
    assert.equal(fake.sockets.length, 0)
    assert.equal(fake.statuses.some(status => status.state === 'ready'), false)
  })

  test(`${name} stop clears liveness and reconnect timers`, async (t) => {
    const fake = fixture(t, name)
    await flush()
    const socket = fake.sockets[0]
    fake.handle.stop()
    const sent = socket.sent.length
    const statuses = fake.statuses.length
    const requests = fake.calls.length
    socket.open()
    socket.dispatchEvent(new Event('error'))
    socket.dispatchEvent(new Event('close'))
    socket.receive(inbound(name))
    await fake.advance(3_600_000)
    assert.equal(socket.sent.length, sent)
    assert.equal(fake.statuses.length, statuses)
    assert.equal(fake.calls.length, requests)
    assert.equal(fake.sockets.length, 1)
    assert.equal(fake.messages.length, 0)
  })

  test(`${name} stop cancels an already scheduled reconnect`, async (t) => {
    const fake = fixture(t, name)
    await flush()
    fake.sockets[0].dispatchEvent(new Event('close'))
    fake.handle.stop()
    const requests = fake.calls.length
    await fake.advance(60_000)
    assert.equal(fake.calls.length, requests)
    assert.equal(fake.sockets.length, 1)
  })
}

// Real network probes for the two paths mocked sockets cannot show: an abort
// that must survive past the response head into a stalled body, and a TCP
// transport that must die when the peer blackholes the close handshake.
const realSetTimeout = setTimeout
const untilReal = async (fn, tries = 100) => {
  for (let at = 0; at < tries; at += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await new Promise(done => realSetTimeout(done, 25))
  }
  return undefined
}

test('timedFetch keeps the caller signal wired into a stalled body after the head arrives', async (t) => {
  // The regression this guards: forwarding the parent into the controller by
  // hand disconnected the listener in `finally`, the moment headers arrived —
  // a body that never finished then ignored both the adapter's stop and the
  // mediaSignal deadline. The composite AbortSignal.any has to carry both into
  // the body read: fetch ties its signal to the response stream for good.
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.flushHeaders()
    // Headers only, never a body byte: the stalled-download shape.
  })
  t.after(() => { server.closeAllConnections?.(); server.close() })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/stalled`

  // Case 1: an explicit stop after the head must reject the body read with the
  // caller's own reason.
  const stopping = new AbortController()
  const stopReason = Object.assign(new Error('stopped'), { stopped: true })
  const first = await timedFetch(globalThis.fetch, url, { signal: stopping.signal }, 30_000)
  assert.equal(first.status, 200, 'the head arrived before the abort')
  const read = first.json().then(
    () => ({ resolved: true }),
    error => ({ stopped: error?.stopped === true }),
  )
  stopping.abort(stopReason)
  assert.deepEqual(await read, { stopped: true }, 'a stop after the head still aborts the stalled body')

  // Case 2: the mediaSignal deadline — the exact composition downloadCodeBytes
  // builds — must fire into the body read too, not just the head wait.
  const second = await timedFetch(globalThis.fetch, url, { signal: mediaSignal(undefined, 120) }, 30_000)
  assert.equal(second.status, 200, 'the second head arrived before the deadline')
  const deadlineRead = second.json().then(
    () => ({ resolved: true }),
    error => ({ name: error?.name }),
  )
  assert.deepEqual(await deadlineRead, { name: 'TimeoutError' }, 'the mediaSignal deadline aborts the stalled body')

  // Case 3: a parent already aborted before the call is honored at once, with
  // the parent's exact reason — the composite inherits both without a manual
  // listener to clean up.
  const preAborted = new AbortController()
  preAborted.abort(stopReason)
  await assert.rejects(
    () => timedFetch(globalThis.fetch, url, { signal: preAborted.signal }, 30_000),
    error => error === stopReason,
  )
})

test('Slack terminates the transport of a socket whose peer blackholes close frames', async (t) => {
  // A bare TCP server that completes the WebSocket upgrade, then never sends a
  // frame and never answers one — the blackholing gateway shape. No `ws`
  // server: it would answer close frames politely, which is exactly what must
  // not be needed. Incoming bytes are consumed and ignored so close frames the
  // client does send vanish into a black hole. Node hands upgrade sockets with
  // allowHalfOpen on, so the passive EOF half-close TCP mandates when the peer
  // is gone has to be applied here by hand — ending the writable side answers
  // nothing at the protocol level (it is the FIN the kernel would report
  // anyway) and leaves `close` as honest proof that the transport died: a peer
  // that was merely quiet but still connected never produces it.
  const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
  const accepted = []
  const server = createServer((req, res) => { res.writeHead(404); res.end() })
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'] ?? ''
    const accept = createHash('sha1').update(key + GUID).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.closedFully = false
    socket.on('data', () => { /* blackholed: close frames go unanswered */ })
    socket.on('end', () => socket.end())
    socket.on('close', () => { socket.closedFully = true })
    socket.on('error', () => {})
    accepted.push(socket)
  })
  t.after(() => {
    for (const socket of accepted) { try { socket.destroy() } catch { /* down */ } }
    server.closeAllConnections?.()
    server.close()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const wsUrl = `ws://127.0.0.1:${server.address().port}`

  // Mocked timers drive the adapter's hello deadline in a virtual instant;
  // the network below still runs in real time, and only real-time waits touch
  // it. env.WebSocket is left undefined, the production shape after the host
  // passes Node's built-in through: the adapter must fall back to `ws`, whose
  // terminate() is what kills the transport.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000_000 })
  const statuses = []
  const environment = {
    config: {},
    async fetch(url) {
      const path = new URL(url).pathname
      if (path.endsWith('/auth.test')) return Response.json({ ok: true, user_id: 'U81', user: 'fixturebot' })
      if (path.endsWith('/apps.connections.open')) return Response.json({ ok: true, url: wsUrl })
      return Response.json({ ok: true, ts: '1700.1' })
    },
    log: { warn() {} },
  }
  const handle = slack.connect({ appToken: 'xapp-fixture', botToken: 'xoxb-fixture' }, environment, {
    onStatus: status => statuses.push(status),
    async onMessage() {},
    onAction() {},
  })
  t.after(() => handle.stop())
  assert.equal(await untilReal(() => accepted.length === 1), true, 'the socket completed the upgrade')
  const first = accepted[0]
  assert.equal(first.closedFully, false, 'the silent upgrade is alive before the deadline')

  // The peer never says hello. The deadline fires and must tear the transport
  // down — not close(), which the blackholing peer would leave in CLOSING with
  // the TCP socket alive, but terminate(), which destroys it outright. The
  // proof is server-side: half of nothing — a graceful close frame the peer
  // blackholes leaves this socket open (the `end` EOF that triggers the
  // passive half-close above only exists once the client transport is really
  // destroyed).
  t.mock.timers.tick(30_001)
  await flush()
  assert.equal(await untilReal(() => first.closedFully), true, 'the server side saw the TCP socket die after the hello deadline')
  assert.ok(statuses.some(status => /hello timed out/i.test(status.error ?? '')), 'the timeout is reported')

  // The backoff reconnects into the same blackhole and dies the same way,
  // sockets never piling up open: the second transport dies at its own
  // deadline too.
  t.mock.timers.tick(250)
  assert.equal(await untilReal(() => accepted.length === 2), true, 'the reconnect opened a second transport')
  t.mock.timers.tick(30_001)
  await flush()
  assert.equal(await untilReal(() => accepted[1]?.closedFully), true, 'the second silent socket is terminated too')
})

test('fetchWithDeadline and DingTalk/Slack/QQ time out when a local HTTP server flushes headers then stalls the JSON body', async (t) => {
  // Real local HTTP server that sends 200 OK headers immediately and never
  // finishes the JSON body on targeted paths: verifies the deadline timer stays
  // armed past headers through body consumption across media.js, DingTalk,
  // Slack, and QQ (never hanging forever and never swallowing TimeoutError).
  const stalledSockets = new Set()
  const server = createServer((req, res) => {
    const url = req.url ?? ''
    if (url.startsWith('/gettoken')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ errcode: 0, access_token: 'dt-tok', expires_in: 7200 }))
      return
    }
    if (url === '/app/getAppAccessToken') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ access_token: 'qq-tok', expires_in: 7200 }))
      return
    }
    if (url.endsWith('/auth.test')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, user_id: 'U81', user: 'bot' }))
      return
    }
    // Every other path (/stalled, /v1.0/robot/oToMessages/batchSend,
    // /chat.postMessage, /v2/users/u1/messages, /v1.0/gateway/connections/open,
    // /apps.connections.open, /gateway): flush HTTP 200 headers immediately
    // and write an incomplete JSON chunk without ending the response.
    stalledSockets.add(res.socket)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.write('{"partial":')
    res.flushHeaders()
  })
  t.after(() => {
    for (const sock of stalledSockets) { try { sock.destroy() } catch { /* down */ } }
    server.closeAllConnections?.()
    server.close()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const TIMEOUT_MS = 120

  // 1. Direct fetchWithDeadline + readJson({ allowInvalid: true }) must still
  // reject with TimeoutError (never swallow timeout into `{}`).
  const startedDirect = Date.now()
  await assert.rejects(
    () => fetchWithDeadline(
      globalThis.fetch,
      `${base}/stalled`,
      { method: 'POST', body: '{}' },
      (response, signal) => readJson(response, { allowInvalid: true, signal }),
      TIMEOUT_MS,
    ),
    error => error?.name === 'TimeoutError',
  )
  assert.ok(Date.now() - startedDirect < 2_000, 'fetchWithDeadline timed out promptly on stalled body')

  // 2. DingTalk OpenAPI send with stalled JSON body times out as retryable TimeoutError.
  const dt = dingtalk.connect(
    { clientId: 'cli-1', clientSecret: 'sec-1' },
    { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket, config: { api: base, gateway: base, oapi: base, fetchTimeoutMs: TIMEOUT_MS }, log: { warn() {} } },
    { onStatus() {}, onMessage() {}, onAction() {} },
  )
  t.after(() => dt.stop())
  const dtStarted = Date.now()
  await assert.rejects(
    () => dt.send({ key: 'u1', kind: 'direct' }, { text: 'stalled dt' }),
    error => error?.name === 'TimeoutError' && error?.permanent !== true && error?.stopped !== true,
  )
  assert.ok(Date.now() - dtStarted < 2_000, 'DingTalk stalled body timed out promptly')

  // 3. Slack chat.postMessage with HTTP 200 stalled JSON body times out with unknown=true
  // (avoiding duplicate delivery after Slack already sent 200 headers).
  const sl = slack.connect(
    { appToken: 'xapp-1', botToken: 'xoxb-1' },
    { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket, config: { api: base, fetchTimeoutMs: TIMEOUT_MS }, log: { warn() {} } },
    { onStatus() {}, onMessage() {}, onAction() {} },
  )
  t.after(() => sl.stop())
  const slStarted = Date.now()
  await assert.rejects(
    () => sl.send({ key: 'D1', kind: 'direct' }, { text: 'stalled slack' }),
    error => error?.unknown === true && error?.cause?.name === 'TimeoutError' && error?.permanent !== true && error?.stopped !== true,
  )
  assert.ok(Date.now() - slStarted < 2_000, 'Slack stalled body timed out promptly')

  // 4. QQ /messages send with stalled JSON body times out as retryable TimeoutError.
  const q = qq.connect(
    { appId: '1020', appSecret: 'sekret' },
    { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket, config: { api: base, token: base, fetchTimeoutMs: TIMEOUT_MS }, log: { warn() {} } },
    { onStatus() {}, onMessage() {}, onAction() {} },
  )
  t.after(() => q.stop())
  const qqStarted = Date.now()
  await assert.rejects(
    () => q.send({ key: 'u1', kind: 'direct' }, { text: 'stalled qq' }),
    error => error?.name === 'TimeoutError' && error?.permanent !== true && error?.stopped !== true,
  )
  assert.ok(Date.now() - qqStarted < 2_000, 'QQ stalled body timed out promptly')
})

test('fetchWithDeadline cancels an unconsumed response body when consume returns normally', async (t) => {
  // 1. Unit check with a ReadableStream-backed Response: consume inspects only
  // status and headers without reading the body -> stream must be cancelled.
  let streamCancelled = false
  const stream = new ReadableStream({
    pull() {
      // Never closes on its own unless cancelled.
    },
    cancel() {
      streamCancelled = true
    },
  })
  const fakeFetch = async () => new Response(stream, { status: 200, headers: { 'x-check': 'ok' } })
  const headerVal = await fetchWithDeadline(
    fakeFetch,
    'http://127.0.0.1/headers-only',
    { method: 'GET' },
    (response) => ({ status: response.status, check: response.headers.get('x-check') }),
    2_000,
  )
  assert.deepEqual(headerVal, { status: 200, check: 'ok' })
  assert.equal(streamCancelled, true, 'unconsumed Response body stream was cancelled on normal return')

  // 2. Real local HTTP server check: server flushes 200 headers and keeps body
  // open; consume inspects headers only and returns -> client cancels body and
  // server observes the socket close without waiting for any deadline.
  let serverSocketClosed = false
  const openSockets = new Set()
  const server = createServer((_req, res) => {
    openSockets.add(res.socket)
    res.socket.on('close', () => { serverSocketClosed = true })
    res.writeHead(200, { 'content-type': 'text/plain', 'x-meta': 'live' })
    res.write('still-streaming')
    res.flushHeaders()
  })
  t.after(() => {
    for (const sock of openSockets) { try { sock.destroy() } catch { /* down */ } }
    server.closeAllConnections?.()
    server.close()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/meta`

  const meta = await fetchWithDeadline(
    globalThis.fetch,
    url,
    { method: 'GET' },
    (response) => ({ status: response.status, meta: response.headers.get('x-meta') }),
    2_000,
  )
  assert.deepEqual(meta, { status: 200, meta: 'live' })
  assert.equal(await untilReal(() => serverSocketClosed), true, 'server saw unconsumed body stream cancelled promptly')

  // 3. A hung cancel() (e.g. from a tee()-branched ReadableStream whose sibling
  // branch never closes) must still settle within the configured deadline.
  const teeBase = new ReadableStream({
    pull() {},
    cancel() { return new Promise(() => {}) },
  })
  const [branch1, branch2] = teeBase.tee()
  t.after(() => { void branch2.cancel().catch(() => {}) })
  const teeFetch = async () => new Response(branch1, { status: 200, headers: { 'x-tee': '1' } })
  const teeStarted = Date.now()
  const teeRes = await fetchWithDeadline(
    teeFetch,
    'http://127.0.0.1/tee',
    { method: 'GET' },
    (response) => response.headers.get('x-tee'),
    120,
  )
  assert.equal(teeRes, '1')
  assert.ok(Date.now() - teeStarted < 1_000, 'fetchWithDeadline returned within deadline even when body cancel() hung')
})

// Regression: a 401 whose body stalls used to enter the retrying loop — the
// readJson timeout erased the permanent refusal the status line had already
// decided. A definitive 4xx rejection is decided by the status alone: the
// connection must go to error, not retry forever.
test('a 401 endpoint answer with a stalled body stays permanent instead of retrying forever', async (t) => {
  const openSockets = new Set()
  const server = createServer((req, res) => {
    if (req.url?.includes('tenant_access_token')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ tenant_access_token: 'fixture-token', expire: 7200 }))
      return
    }
    if (!req.url?.includes('/callback/ws/endpoint')) { res.writeHead(404); res.end(); return }
    openSockets.add(res.socket)
    res.socket.on('close', () => openSockets.delete(res.socket))
    res.writeHead(401, { 'content-type': 'application/json' })
    res.write('{"msg":"unauthorized')
    res.flushHeaders()
    // The body never finishes: exactly a truncated/stalled rejection answer.
  })
  t.after(() => {
    for (const sock of openSockets) { try { sock.destroy() } catch { /* down */ } }
    server.closeAllConnections?.()
    server.close()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`

  const statuses = []
  const handle = feishu.connect(
    { appId: 'fixture', appSecret: 'fixture' },
    {
      fetch: globalThis.fetch,
      config: { api: base, fetchTimeoutMs: 150 },
      log: { warn() {} },
    },
    { onStatus: status => statuses.push(status), onMessage() {}, onAction() {} },
  )
  t.after(() => handle.stop())

  assert.equal(
    await untilReal(() => statuses.some(s => s.state === 'error'), 120),
    true,
    'the stalled 401 reaches the permanent error state inside the fetch deadline window',
  )
  assert.equal(
    statuses.some(s => s.state === 'retrying'),
    false,
    'a definitive 401 is never retried, even when its body cannot be read',
  )
  assert.match(statuses.find(s => s.state === 'error')?.error ?? '', /401/)
})

// The inverse contract of the same code path: a 5xx with a stalled body is a
// server-side failure where retrying is right, so the timeout must stay
// retryable rather than being classified permanent.
test('a 502 endpoint answer with a stalled body stays retryable', async (t) => {
  const openSockets = new Set()
  const server = createServer((req, res) => {
    if (req.url?.includes('tenant_access_token')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ tenant_access_token: 'fixture-token', expire: 7200 }))
      return
    }
    if (!req.url?.includes('/callback/ws/endpoint')) { res.writeHead(404); res.end(); return }
    openSockets.add(res.socket)
    res.socket.on('close', () => openSockets.delete(res.socket))
    res.writeHead(502, { 'content-type': 'text/html' })
    res.write('<html>bad gateway')
    res.flushHeaders()
  })
  t.after(() => {
    for (const sock of openSockets) { try { sock.destroy() } catch { /* down */ } }
    server.closeAllConnections?.()
    server.close()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`

  const statuses = []
  const handle = feishu.connect(
    { appId: 'fixture', appSecret: 'fixture' },
    {
      fetch: globalThis.fetch,
      config: { api: base, fetchTimeoutMs: 150 },
      log: { warn() {} },
    },
    { onStatus: status => statuses.push(status), onMessage() {}, onAction() {} },
  )
  t.after(() => handle.stop())

  assert.equal(
    await untilReal(() => statuses.some(s => s.state === 'retrying'), 120),
    true,
    'a stalled 502 body retries, as a transient server failure should',
  )
  assert.equal(statuses.some(s => s.state === 'error'), false, 'no permanent verdict for a 5xx')
})

test('a 200 Feishu endpoint answer with truncated invalid JSON retries and recovers instead of stopping permanently', async (t) => {
  let endpointCalls = 0
  const server = createServer((req, res) => {
    if (req.url?.includes('tenant_access_token')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ tenant_access_token: 'fixture-token', expire: 7200 }))
      return
    }
    if (!req.url?.includes('/callback/ws/endpoint')) { res.writeHead(404); res.end(); return }
    endpointCalls += 1
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"code":0,"data":{"URL":"wss://truncated')
  })
  t.after(() => {
    server.closeAllConnections?.()
    server.close()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`

  const statuses = []
  const handle = feishu.connect(
    { appId: 'fixture', appSecret: 'fixture' },
    {
      fetch: globalThis.fetch,
      config: { api: base, fetchTimeoutMs: 500 },
      log: { warn() {} },
    },
    { onStatus: status => statuses.push(status), onMessage() {}, onAction() {} },
  )
  t.after(() => handle.stop())

  assert.equal(
    await untilReal(() => statuses.some(s => s.state === 'retrying'), 120),
    true,
    'HTTP 200 with truncated invalid JSON must transition to retrying rather than permanent error',
  )
  assert.equal(statuses.some(s => s.state === 'error'), false, 'no permanent error for truncated HTTP 200 JSON')
  assert.ok(endpointCalls >= 1)
})
