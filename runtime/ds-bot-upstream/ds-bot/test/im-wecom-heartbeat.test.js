import assert from 'node:assert/strict'
import { test } from 'node:test'
import { format } from 'node:util'
import wecom from '../src/host/im/platforms/wecom.js'
import { RETRY_DELAYS_MS } from '../src/host/im/platforms/retry.js'
import { fakeWsServer } from './fake-ws.js'
import { clearProxyEnv } from './proxy-fixture.js'

clearProxyEnv()

// Heartbeat liveness of the WeCom long connection. The frames follow
// @wecom/aibot-node-sdk 1.0.7 (WsConnectionManager): after the aibot_subscribe
// receipt the client sends { cmd: 'ping', headers: { req_id } } every interval,
// and the gateway answers with a receipt that carries no cmd —
// { headers: { req_id }, errcode: 0, errmsg: 'ok' }. Two pings in a row without
// a receipt mean the path is dead, and the next tick terminates the socket.
//
// `behavior(index, packet)` decides per connection (1-based) what the fake
// gateway answers: 'ok' (the default) answers like the real gateway, 'silent'
// drops the frame — a path that still accepts bytes but never answers, which is
// what a half-open TCP connection looks like from the client — and any object
// is sent back as the receipt with the frame's req_id.
async function fakeGateway({ behavior = () => 'ok' } = {}) {
  const connections = []
  const wss = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws) {
      const conn = { index: connections.length + 1, frames: [], closed: false, closedAt: 0, ws }
      connections.push(conn)
      ws.on('close', () => { conn.closed = true; conn.closedAt = Date.now() })
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        conn.frames.push(packet)
        const answer = behavior(conn.index, packet, ws)
        if (answer === 'silent') return
        const req_id = packet.headers?.req_id
        if (answer !== 'ok') {
          ws.send(JSON.stringify({ headers: { req_id }, ...answer }))
          return
        }
        if (packet.cmd === 'aibot_subscribe' || packet.cmd === 'ping') {
          ws.send(JSON.stringify({ headers: { req_id }, errcode: 0, errmsg: 'ok' }))
        } else if (packet.cmd === 'aibot_send_msg') {
          ws.send(JSON.stringify({ headers: { req_id }, errcode: 0, errmsg: 'ok', body: { msgid: `m${conn.index}` } }))
        }
      })
    },
  })
  // Upgraded sockets are half-open by default: answer the client's FIN so the
  // server side sees the close a client terminate() causes.
  wss.server.on('upgrade', (_req, socket) => socket.on('end', () => socket.end()))
  return {
    url: wss.url,
    connections,
    pings: index => connections[index - 1]?.frames.filter(packet => packet.cmd === 'ping') ?? [],
    close: () => wss.close(),
  }
}

const INTERVAL_MS = 100
const FIELDS = { botId: 'bot-1', secret: 'sec-1' }
const sleep = ms => new Promise(done => setTimeout(done, ms))
const until = async (fn, timeoutMs = 4000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    if (Date.now() >= deadline) return undefined
    await sleep(20)
  }
}

function connectTo(gateway, t, config = {}) {
  const statuses = []
  const warnings = []
  const handle = wecom.connect(FIELDS, {
    fetch: globalThis.fetch,
    config: { gateway: gateway.url, heartbeatIntervalMs: INTERVAL_MS, ...config },
    runtime: { get: () => ({}), set: () => {} },
    log: { warn: (...args) => warnings.push(format(...args)) },
  }, {
    onMessage: () => {},
    onAction: () => {},
    onStatus: status => statuses.push({ ...status, at: Date.now() }),
  })
  t.after(() => { handle.stop(); gateway.close() })
  const readyCount = () => statuses.filter(status => status.state === 'ready').length
  return { handle, statuses, warnings, readyCount }
}

test('a gateway that answers every ping keeps the one connection, and ping receipts settle nothing else', async (t) => {
  const gateway = await fakeGateway()
  const { handle, statuses, warnings, readyCount } = connectTo(gateway, t)
  assert.ok(await until(() => readyCount() === 1), 'subscribes')
  await sleep(INTERVAL_MS * 8)
  const pings = gateway.pings(1)
  assert.ok(pings.length >= 5, `pings go out every interval (got ${pings.length})`)
  assert.equal(new Set(pings.map(ping => ping.headers.req_id)).size, pings.length, 'every ping has its own req_id')
  assert.equal(gateway.connections.length, 1, 'never reconnects')
  assert.equal(gateway.connections[0].closed, false)
  assert.equal(statuses.some(status => status.state === 'connecting' && status.at > statuses.find(s => s.state === 'ready').at), false)
  // A ping receipt is heartbeat bookkeeping, not a fresh status report.
  assert.equal(readyCount(), 1)
  assert.deepEqual(warnings, [])
  const sent = await handle.send({ key: 'u1', kind: 'direct' }, { text: 'still here' })
  assert.equal(sent.messageId, 'm1')
})

test('one ping without a receipt is forgiven when the next one is answered', async (t) => {
  let skipped = false
  const gateway = await fakeGateway({
    behavior: (_index, packet) => {
      if (packet.cmd === 'ping' && !skipped) {
        skipped = true
        return 'silent'
      }
      return 'ok'
    },
  })
  const { warnings } = connectTo(gateway, t)
  assert.ok(await until(() => gateway.pings(1).length >= 6))
  assert.equal(skipped, true)
  assert.equal(gateway.connections.length, 1, 'a single missing receipt does not drop the socket')
  assert.equal(gateway.connections[0].closed, false)
  assert.deepEqual(warnings, [])
})

test('a half-open socket is dropped after two unanswered pings, the waiting send stays retryable, and the new socket carries it', async (t) => {
  // The first connection subscribes and then never answers anything again.
  const gateway = await fakeGateway({
    behavior: (index, packet) => (index === 1 && packet.cmd !== 'aibot_subscribe' ? 'silent' : 'ok'),
  })
  // The send timeout is far past the heartbeat verdict: the send must not be
  // left to time out into an unknown-delivery drop.
  const { handle, statuses, warnings, readyCount } = connectTo(gateway, t, { sendTimeoutMs: 20_000 })
  assert.ok(await until(() => readyCount() === 1))
  const readyAt = statuses.find(status => status.state === 'ready').at
  const message = { text: 'reply during the outage' }
  const inFlight = handle.send({ key: 'u1', kind: 'direct' }, message).then(value => ({ value }), error => ({ error }))

  assert.ok(await until(() => gateway.connections[0].closed), 'the silent socket is terminated')
  const droppedAt = gateway.connections[0].closedAt
  // Ticks at 1, 2 and 3 intervals after the subscription: two pings, then the verdict.
  assert.equal(gateway.pings(1).length, 2, 'exactly the miss limit of pings went out before the verdict')
  assert.ok(droppedAt - readyAt >= INTERVAL_MS * 3 - 20, `not dropped before the third tick (${droppedAt - readyAt}ms)`)
  assert.ok(warnings.some(line => /heartbeat lost/.test(line)), warnings.join('\n'))

  const outcome = await inFlight
  assert.ok(outcome.error, 'the send on the dead socket rejects')
  assert.notEqual(outcome.error.unknown, true, 'a dropped socket is a retryable failure, not an unknown delivery')
  assert.match(outcome.error.message, /closed before send was acknowledged/)

  assert.ok(await until(() => statuses.some(status => status.state === 'connecting' && status.at >= readyAt)), 'reports connecting while it reconnects')
  assert.ok(await until(() => gateway.connections.length === 2 && readyCount() === 2), 'reconnects and subscribes again')
  const reconnectedAt = statuses.filter(status => status.state === 'ready')[1].at
  assert.ok(reconnectedAt - droppedAt >= RETRY_DELAYS_MS[0] - 50, 'the reconnect waits out the backoff')

  // The core retries the same message object; the new socket delivers it.
  const retried = await handle.send({ key: 'u1', kind: 'direct' }, message)
  assert.equal(retried.messageId, 'm2')
  assert.ok(gateway.connections[1].frames.some(packet => packet.cmd === 'aibot_send_msg' && packet.body.markdown.content === 'reply during the outage'))
})

test('the replacement socket starts its own heartbeat: the dead socket\'s missed pings and timer never judge it', async (t) => {
  const gateway = await fakeGateway({
    behavior: (index, packet) => (index === 1 && packet.cmd === 'ping' ? 'silent' : 'ok'),
  })
  const { warnings, readyCount } = connectTo(gateway, t)
  assert.ok(await until(() => gateway.connections.length === 2 && readyCount() === 2))
  // Long enough for many ticks of the new socket, and for any leftover tick of
  // the old one to have fired against it.
  await sleep(INTERVAL_MS * 8)
  assert.ok(gateway.pings(2).length >= 5, `the new socket pings (got ${gateway.pings(2).length})`)
  assert.equal(gateway.connections.length, 2, 'the answered socket is never dropped')
  assert.equal(gateway.connections[1].closed, false)
  assert.equal(gateway.pings(1).length, 2, 'the old socket sends nothing after its verdict')
  assert.equal(warnings.filter(line => /heartbeat lost/.test(line)).length, 1)
})

test('a refused ping receipt does not count as an answer', async (t) => {
  const gateway = await fakeGateway({
    behavior: (index, packet) => (index === 1 && packet.cmd === 'ping' ? { errcode: -1, errmsg: 'system busy' } : 'ok'),
  })
  const { statuses, warnings, readyCount } = connectTo(gateway, t)
  assert.ok(await until(() => gateway.connections[0]?.closed === true), 'dropped after refused pings')
  assert.equal(gateway.pings(1).length, 2)
  assert.ok(warnings.some(line => /heartbeat refused: system busy/.test(line)), warnings.join('\n'))
  // A refused ping is not a refused send: it never puts the connection in error.
  assert.ok(await until(() => readyCount() === 2))
  assert.equal(statuses.every(status => status.state !== 'error'), true)
})

test('stop() ends the heartbeat and the reconnect for good, even with pings unanswered', async (t) => {
  const gateway = await fakeGateway({
    behavior: (_index, packet) => (packet.cmd === 'ping' ? 'silent' : 'ok'),
  })
  const { handle, statuses, readyCount } = connectTo(gateway, t)
  assert.ok(await until(() => readyCount() === 1))
  assert.ok(await until(() => gateway.pings(1).length === 1), 'one ping is waiting for its receipt')
  handle.stop()
  const statusesAtStop = statuses.length
  assert.ok(await until(() => gateway.connections[0].closed), 'stop closes the socket')
  // The server saw the close, so every frame sent before it has arrived.
  const pingsAtStop = gateway.pings(1).length
  await sleep(INTERVAL_MS * 5 + RETRY_DELAYS_MS[0])
  assert.equal(gateway.pings(1).length, pingsAtStop, 'no ping after stop')
  assert.equal(gateway.connections.length, 1, 'no reconnect after stop')
  assert.equal(statuses.length, statusesAtStop, 'no status after stop')
  await assert.rejects(() => handle.send({ key: 'u1', kind: 'direct' }, { text: 'late' }), /stopped/)
})

test('stop() between the heartbeat verdict and the reconnect cancels the reconnect', async (t) => {
  const gateway = await fakeGateway({
    behavior: (index, packet) => (index === 1 && packet.cmd === 'ping' ? 'silent' : 'ok'),
  })
  const { handle, readyCount } = connectTo(gateway, t)
  assert.ok(await until(() => readyCount() === 1))
  assert.ok(await until(() => gateway.connections[0].closed))
  // The reconnect is now waiting out its backoff.
  handle.stop()
  await sleep(RETRY_DELAYS_MS[0] + INTERVAL_MS * 3)
  assert.equal(gateway.connections.length, 1)
})

test('out-of-range or non-numeric heartbeatIntervalMs falls back to the 30s default without overflow or 1ms storms', async (t) => {
  const processWarnings = []
  const onWarning = w => processWarnings.push(w)
  process.on('warning', onWarning)
  t.after(() => process.off('warning', onWarning))
  for (const bad of [Infinity, 'Infinity', 3_000_000_000, true, 0.5, 1, -100, NaN, '']) {
    const gateway = await fakeGateway({ behavior: (_i, p) => (p.cmd === 'ping' ? 'silent' : 'ok') })
    const { handle, readyCount } = connectTo(gateway, t, { heartbeatIntervalMs: bad })
    assert.ok(await until(() => readyCount() === 1), `subscribes with bad interval ${String(bad)}`)
    await sleep(40)
    assert.equal(gateway.pings(1).length, 0, `no 1ms ping storm for ${String(bad)}`)
    assert.equal(gateway.connections.length, 1, `no reconnect storm for ${String(bad)}`)
    handle.stop()
    await gateway.close()
  }
  assert.equal(processWarnings.some(w => w?.name === 'TimeoutOverflowWarning'), false)
})

test('a late ping receipt clears only up to itself: newer in-flight ping stays tracked and never re-emits ready', async (t) => {
  let pingCount = 0
  let firstPingReqId
  const gateway = await fakeGateway({
    behavior: (index, packet, ws) => {
      if (index !== 1 || packet.cmd !== 'ping') return 'ok'
      pingCount += 1
      if (pingCount === 1) {
        firstPingReqId = packet.headers?.req_id
        return 'silent'
      }
      if (pingCount === 2) {
        // Answer ping #1 late after ping #2 has already gone out, then refuse ping #2.
        ws.send(JSON.stringify({ headers: { req_id: firstPingReqId }, errcode: 0, errmsg: 'ok' }))
        return { errcode: -1, errmsg: 'late refusal on ping 2' }
      }
      return 'silent'
    },
  })
  const { warnings, readyCount } = connectTo(gateway, t)
  assert.ok(await until(() => gateway.connections[0]?.closed === true), 'ping #2 still counted as unanswered so ping #3 triggers reconnect')
  assert.equal(gateway.pings(1).length, 3, 'ping #1 cleared, ping #2 + #3 unanswered trigger drop on tick 4')
  assert.ok(warnings.some(line => /heartbeat refused: late refusal on ping 2/.test(line)), warnings.join('\n'))
  assert.ok(await until(() => readyCount() === 2))
  assert.equal(readyCount(), 2, 'late/out-of-order ping receipts never emit extra ready states')
})

test('concurrent send and ping receipts stay strictly isolated', async (t) => {
  let sendWs
  let sendReqId
  let pingsSeen = 0
  const gateway = await fakeGateway({
    behavior: (index, packet, ws) => {
      if (index !== 1) return 'ok'
      if (packet.cmd === 'aibot_send_msg') {
        sendWs = ws
        sendReqId = packet.headers?.req_id
        return 'silent'
      }
      if (packet.cmd === 'ping') {
        pingsSeen += 1
        // Answering a send while pings remain silent must NOT clear unansweredPings.
        if (pingsSeen === 1 && sendWs && sendReqId) {
          sendWs.send(JSON.stringify({ headers: { req_id: sendReqId }, errcode: 0, errmsg: 'ok', body: { msgid: 'm-concurrent' } }))
        }
        return 'silent'
      }
      return 'ok'
    },
  })
  const { handle, readyCount } = connectTo(gateway, t, { sendTimeoutMs: 20_000 })
  assert.ok(await until(() => readyCount() === 1))
  const sent = await handle.send({ key: 'u1', kind: 'direct' }, { text: 'concurrent' })
  assert.equal(sent.messageId, 'm-concurrent')
  assert.ok(await until(() => gateway.connections[0]?.closed === true), 'send receipt did not reset unanswered pings')
  assert.equal(gateway.pings(1).length, 2)
})
