import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, Server } from 'node:http'
import { connect as connectTcp, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { test } from 'node:test'
import { WebSocket as WsClient } from 'ws'
import { Gateway } from '../server/gateway.ts'
import { startRelayServer } from '../server/server.ts'
import { DeviceStore } from '../server/store.ts'
import { DirectHostLink } from '../src/direct-host.ts'
import { deviceIdFor, generateKeyPair } from '../src/keys.ts'

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

function makeIdentity() {
  const keys = generateKeyPair()
  return { deviceId: deviceIdFor(keys.publicKey), ...keys }
}

function tcpSocketWrapCount(): number {
  return process.getActiveResourcesInfo().filter(name => /TCPSocket/i.test(name)).length
}

async function settledTcpSocketWrapCount(timeoutMs = 2_000): Promise<number> {
  const deadline = Date.now() + timeoutMs
  let previous = tcpSocketWrapCount()
  while (true) {
    await sleep(100)
    const current = tcpSocketWrapCount()
    if (current === previous) return current
    if (Date.now() > deadline) throw new Error(`timed out waiting for a stable TCP wrap count (last samples ${previous}, ${current})`)
    previous = current
  }
}

async function waitForCondition(condition: () => boolean, timeoutMs: number, description: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${description}`)
    await sleep(15)
  }
}

interface PinnedRejection {
  socket: Socket
  response: Promise<string>
}

function pinHalfOpenUpgrade(port: number, rawRequest: string): PinnedRejection {
  const socket = connectTcp({ port, host: '127.0.0.1', allowHalfOpen: true }, () => {
    socket.write(rawRequest)
  })
  socket.on('error', () => {})
  let received = ''
  socket.on('data', chunk => { received += chunk })
  const response = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the server never closed its write half; got: ${JSON.stringify(received)}`)), 3_000)
    socket.once('end', () => { clearTimeout(timer); resolve(received) })
  })
  return { socket, response }
}

class FaultyUpgradeSocket extends EventEmitter {
  destroyed = false
  closed = false
  writableEnded = false
  resumed = false
  written: string[] = []
  destroyCalls = 0
  private readonly mode: 'emit-epipe' | 'throw-sync' | 'emit-double-error' | 'already-destroyed'

  constructor(mode: 'emit-epipe' | 'throw-sync' | 'emit-double-error' | 'already-destroyed') {
    super()
    this.mode = mode
    if (mode === 'already-destroyed') {
      this.destroyed = true
      this.closed = true
    }
  }

  resume(): this {
    this.resumed = true
    return this
  }

  end(chunk?: string): this {
    if (chunk !== undefined) this.written.push(chunk)
    this.writableEnded = true
    if (this.mode === 'emit-epipe') {
      const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
      this.emit('error', err)
      this.destroy()
      return this
    }
    if (this.mode === 'emit-double-error') {
      this.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
      this.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))
      this.destroy()
      return this
    }
    if (this.mode === 'throw-sync') {
      throw Object.assign(new Error('write ECONNRESET'), { code: 'ECONNRESET' })
    }
    return this
  }

  destroy(): this {
    this.destroyCalls += 1
    if (!this.destroyed) {
      this.destroyed = true
      if (this.mode === 'throw-sync') {
        this.emit('error', Object.assign(new Error('late ECONNRESET on destroy'), { code: 'ECONNRESET' }))
      }
      this.closed = true
      this.emit('close', false)
    }
    return this
  }
}

function fakeUpgradeRequest({
  url = '/v1/link',
  host = 'localhost',
  origin,
  remoteAddress = '127.0.0.1',
}: {
  url?: string
  host?: string
  origin?: string
  remoteAddress?: string
} = {}): IncomingMessage {
  const headers: Record<string, string> = {
    host,
    upgrade: 'websocket',
    connection: 'Upgrade',
  }
  if (origin !== undefined) headers.origin = origin
  return {
    method: 'GET',
    url,
    headers,
    socket: { remoteAddress },
  } as unknown as IncomingMessage
}

test('Gateway.handleUpgrade absorbs socket error events and synchronous write failures on 403 and 429 rejections', () => {
  const gateway = new Gateway({
    store: new DeviceStore(),
    serverVersion: 'test',
    maxSocketsPerAddress: 1,
    upgradeRejectTimeoutMs: 100,
  })
  try {
    const socketsMap = (gateway as unknown as { sockets: Map<string, number> }).sockets

    // 403 cross-origin: peer resets with EPIPE, double error, or synchronous throw.
    for (const mode of ['emit-epipe', 'emit-double-error', 'throw-sync'] as const) {
      const sock = new FaultyUpgradeSocket(mode)
      const req = fakeUpgradeRequest({ origin: 'https://evil.example', remoteAddress: '10.0.0.1' })
      assert.doesNotThrow(() => gateway.handleUpgrade(req, sock as unknown as Duplex, Buffer.alloc(0)))
      assert.equal(sock.destroyed, true, `403 (${mode}) socket must be destroyed`)
      assert.equal(sock.resumed, true, `403 (${mode}) socket must drain before closing`)
    }

    // 429 per-address limit: pre-fill slot to 1 and reject next upgrade on faulty socket.
    socketsMap.set('10.0.0.2', 1)
    for (const mode of ['emit-epipe', 'emit-double-error', 'throw-sync'] as const) {
      const sock = new FaultyUpgradeSocket(mode)
      const req = fakeUpgradeRequest({ remoteAddress: '10.0.0.2' })
      assert.doesNotThrow(() => gateway.handleUpgrade(req, sock as unknown as Duplex, Buffer.alloc(0)))
      assert.equal(sock.destroyed, true, `429 (${mode}) socket must be destroyed`)
      assert.equal(sock.resumed, true, `429 (${mode}) socket must drain before closing`)
    }
    assert.equal(socketsMap.get('10.0.0.2'), 1, 'rejected 429 sockets must not alter the address counter')
  } finally {
    gateway.close()
  }
})

test('DirectHostLink absorbs socket error events and synchronous write failures across 400, 404, 403, and 429/503 rejections', async (t) => {
  const host = makeIdentity()
  const link = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    maxTunnels: 1,
    maxSocketsPerAddress: 1,
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
  })
  t.after(() => link.stop())
  link.start()
  await link.waitOnline()

  const server = (link as unknown as { server: Server }).server
  const socketsByAddr = (link as unknown as { socketsByAddr: Map<string, number> }).socketsByAddr

  const cases: Array<{ label: string; req: IncomingMessage; expectedPrefix: string }> = [
    { label: '400 malformed target', req: fakeUpgradeRequest({ url: '//[::1', remoteAddress: '10.0.1.1' }), expectedPrefix: 'HTTP/1.1 400' },
    { label: '404 wrong path', req: fakeUpgradeRequest({ url: '/wrong', remoteAddress: '10.0.1.2' }), expectedPrefix: 'HTTP/1.1 404' },
    { label: '403 cross-origin', req: fakeUpgradeRequest({ origin: 'https://evil.example', remoteAddress: '10.0.1.3' }), expectedPrefix: 'HTTP/1.1 403' },
  ]

  for (const item of cases) {
    for (const mode of ['emit-epipe', 'emit-double-error', 'throw-sync'] as const) {
      const sock = new FaultyUpgradeSocket(mode)
      assert.doesNotThrow(() => server.emit('upgrade', item.req, sock, Buffer.alloc(0)), `${item.label} (${mode}) must not crash`)
      assert.equal(sock.destroyed, true, `${item.label} (${mode}) socket must be destroyed`)
      assert.equal(sock.resumed, true, `${item.label} (${mode}) socket must drain before closing`)
      assert.ok(sock.written[0]?.startsWith(item.expectedPrefix), `${item.label} should write ${item.expectedPrefix}`)
    }
  }

  // 429 per-address admission rejection with faulty socket.
  socketsByAddr.set('10.0.1.4', 1)
  for (const mode of ['emit-epipe', 'throw-sync'] as const) {
    const sock = new FaultyUpgradeSocket(mode)
    const req = fakeUpgradeRequest({ remoteAddress: '10.0.1.4' })
    assert.doesNotThrow(() => server.emit('upgrade', req, sock, Buffer.alloc(0)), `429 (${mode}) must not crash`)
    assert.equal(sock.destroyed, true)
    assert.equal(sock.resumed, true)
    assert.ok(sock.written[0]?.startsWith('HTTP/1.1 429'))
  }
  socketsByAddr.delete('10.0.1.4')

  // Listener remains completely healthy after all faulty upgrade rejections.
  const baseHttp = link.url!.replace(/^ws:/, 'http:').replace(/\/v1\/link$/, '')
  const health = await fetch(`${baseHttp}/healthz`)
  assert.equal(health.status, 200)
})

test('Gateway half-open 403 and 429 rejected upgrade sockets are force-destroyed at upgradeRejectTimeoutMs and on server.close()', async () => {
  // Part A: destroy at upgradeRejectTimeoutMs (403 cross-origin + 429 per-address limit).
  const fastServer = await startRelayServer({ maxSocketsPerAddress: 1, upgradeRejectTimeoutMs: 150 })
  const fastPort = Number(new URL(fastServer.url.replace(/^ws:/, 'http:')).port)
  const heldClients: Array<Socket | WsClient> = []
  try {
    // Occupy the 1 allowed socket for 127.0.0.1 so the next valid-origin upgrade gets 429.
    const live = new WsClient(fastServer.url)
    heldClients.push(live)
    await new Promise<void>((resolve, reject) => {
      live.once('open', () => resolve())
      live.once('error', reject)
    })

    const before = await settledTcpSocketWrapCount()
    const pinned403 = pinHalfOpenUpgrade(
      fastPort,
      'GET /v1/link HTTP/1.1\r\nHost: localhost\r\nOrigin: https://evil.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
    )
    const pinned429 = pinHalfOpenUpgrade(
      fastPort,
      'GET /v1/link HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
    )
    heldClients.push(pinned403.socket, pinned429.socket)

    assert.equal(await pinned403.response, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    assert.equal(await pinned429.response, 'HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n')

    // Only our 2 client-side sockets remain; both server-side halves must be force-destroyed at timeout.
    await waitForCondition(
      () => tcpSocketWrapCount() === before + 2,
      3_000,
      'both gateway-rejected half-open server sockets (403 and 429) to be destroyed at timeout',
    )
  } finally {
    for (const c of heldClients) {
      if ('terminate' in c) c.terminate()
      else c.destroy()
    }
    await fastServer.close()
  }

  // Part B: generous timeout -> server.close() destroys tracked gateway-rejected sockets immediately.
  const slowServer = await startRelayServer({ upgradeRejectTimeoutMs: 60_000 })
  const slowPort = Number(new URL(slowServer.url.replace(/^ws:/, 'http:')).port)
  const pinned: PinnedRejection[] = []
  try {
    const before = await settledTcpSocketWrapCount()
    for (let i = 0; i < 3; i += 1) {
      pinned.push(pinHalfOpenUpgrade(
        slowPort,
        'GET /v1/link HTTP/1.1\r\nHost: localhost\r\nOrigin: https://evil.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
      ))
    }
    for (const entry of pinned) {
      assert.equal(await entry.response, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    }
    await waitForCondition(() => tcpSocketWrapCount() === before + 6, 2_000, '3 client + 3 pinned gateway server sockets')

    const started = Date.now()
    await slowServer.close()
    assert.ok(Date.now() - started < 2_000, 'server.close() must not stall on gateway-rejected sockets')
    await waitForCondition(() => tcpSocketWrapCount() === before + 3, 2_000, 'gateway-rejected server sockets to be destroyed on close()')
  } finally {
    for (const entry of pinned) entry.socket.destroy()
    await slowServer.close()
  }
})

test('DirectHostLink half-open rejected upgrade sockets (400, 404, 403, 429) are destroyed at timeout and on stop()', async () => {
  const host = makeIdentity()

  // Part A: timeout destruction across 400, 404, 403, and 429.
  const fastLink = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    maxTunnels: 1,
    maxSocketsPerAddress: 1,
    upgradeRejectTimeoutMs: 150,
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
  })
  const held: Array<Socket | WsClient> = []
  try {
    fastLink.start()
    await fastLink.waitOnline()
    const port = fastLink.listeningPort!

    // Occupy the single per-address slot with a non-evictable ready tunnel? Simpler:
    // keep the single slot non-evictable by setting socketsByAddr directly or filling overdrafts;
    // here we occupy the slot with a real WS AND exhaust the 4 admission overdrafts? Even cleaner:
    // set maxTunnels: 1 (maxPhysicalSockets = 4), open 4 ready-exempt or check 400/404/403 + 429 via real live socket with retired=true.
    const live = new WsClient(fastLink.url!)
    held.push(live)
    await new Promise<void>((resolve, reject) => {
      live.once('open', () => resolve())
      live.once('error', reject)
    })
    // Mark the live peer retired so admission overdraft cannot evict it and the next request gets 429 deterministically.
    const peers = (fastLink as unknown as { peers: Set<{ retired: boolean }> }).peers
    for (const peer of peers) peer.retired = true

    const before = await settledTcpSocketWrapCount()
    const p400 = pinHalfOpenUpgrade(port, 'GET //[::1 HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    const p404 = pinHalfOpenUpgrade(port, 'GET /nope HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    const p403 = pinHalfOpenUpgrade(port, 'GET /v1/link HTTP/1.1\r\nHost: localhost\r\nOrigin: https://evil.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    const p429 = pinHalfOpenUpgrade(port, 'GET /v1/link HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    held.push(p400.socket, p404.socket, p403.socket, p429.socket)

    assert.equal(await p400.response, 'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    assert.equal(await p404.response, 'HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
    assert.equal(await p403.response, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    assert.equal(await p429.response, 'HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n')

    await waitForCondition(
      () => tcpSocketWrapCount() === before + 4,
      3_000,
      'all 4 DirectHostLink rejected half-open server sockets to be destroyed at timeout',
    )
  } finally {
    for (const c of held) {
      if ('terminate' in c) c.terminate()
      else c.destroy()
    }
    await fastLink.stop()
  }

  // Part B: generous timeout -> link.stop() destroys tracked rejecting sockets immediately.
  const slowLink = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    upgradeRejectTimeoutMs: 60_000,
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
  })
  const pinned: PinnedRejection[] = []
  try {
    slowLink.start()
    await slowLink.waitOnline()
    const port = slowLink.listeningPort!
    const before = await settledTcpSocketWrapCount()
    for (let i = 0; i < 3; i += 1) {
      pinned.push(pinHalfOpenUpgrade(
        port,
        'GET /v1/link HTTP/1.1\r\nHost: localhost\r\nOrigin: https://evil.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
      ))
    }
    for (const entry of pinned) {
      assert.equal(await entry.response, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    }
    await waitForCondition(() => tcpSocketWrapCount() === before + 6, 2_000, '3 client + 3 pinned DirectHostLink server sockets')

    const started = Date.now()
    await slowLink.stop()
    assert.ok(Date.now() - started < 2_000, 'DirectHostLink.stop() must not stall on rejected upgrade sockets')
    await waitForCondition(() => tcpSocketWrapCount() === before + 3, 2_000, 'DirectHostLink rejected server sockets to be destroyed on stop()')
  } finally {
    for (const entry of pinned) entry.socket.destroy()
    await slowLink.stop()
  }
})

test('already-destroyed sockets never leak per-address or physical socket quota slots in Gateway or DirectHostLink', async (t) => {
  // Part A: Gateway.handleUpgrade with socket.destroyed === true must not leak `sockets` counter.
  const gateway = new Gateway({
    store: new DeviceStore(),
    serverVersion: 'test',
    maxSocketsPerAddress: 1,
  })
  t.after(() => gateway.close())
  const gwSockets = (gateway as unknown as { sockets: Map<string, number> }).sockets
  const deadGwSock = new FaultyUpgradeSocket('already-destroyed')
  gateway.handleUpgrade(fakeUpgradeRequest({ remoteAddress: '10.9.0.1' }), deadGwSock as unknown as Duplex, Buffer.alloc(0))
  assert.equal(gwSockets.size, 0, 'destroyed socket must never increment Gateway per-address slot count')

  // Part B: DirectHostLink upgrade with socket.destroyed === true must not leak `physicalSockets` or `socketsByAddr`.
  const host = makeIdentity()
  const link = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    maxSocketsPerAddress: 1,
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
  })
  t.after(() => link.stop())
  link.start()
  await link.waitOnline()

  const server = (link as unknown as { server: Server }).server
  const physicalSockets = (link as unknown as { physicalSockets: Set<unknown> }).physicalSockets
  const socketsByAddr = (link as unknown as { socketsByAddr: Map<string, number> }).socketsByAddr

  const deadDirectSock = new FaultyUpgradeSocket('already-destroyed')
  server.emit('upgrade', fakeUpgradeRequest({ remoteAddress: '127.0.0.1' }), deadDirectSock, Buffer.alloc(0))
  assert.equal(physicalSockets.size, 0, 'destroyed socket must not leak into DirectHostLink.physicalSockets')
  assert.equal(socketsByAddr.size, 0, 'destroyed socket must not leak into DirectHostLink.socketsByAddr')

  // A subsequent genuine WebSocket upgrade from 127.0.0.1 must still succeed (not blocked by a leaked 429 slot).
  await new Promise<void>((resolve, reject) => {
    const ws = new WsClient(link.url!)
    const timer = setTimeout(() => { ws.terminate(); reject(new Error('subsequent WS upgrade timed out')) }, 3_000)
    ws.once('open', () => { clearTimeout(timer); ws.close(); resolve() })
    ws.once('unexpected-response', (_req, res) => { clearTimeout(timer); reject(new Error(`unexpected HTTP ${res.statusCode}`)) })
    ws.once('error', err => { clearTimeout(timer); reject(err) })
  })
})

test('DirectHostLink.stop() destroys residual physicalSockets left closing by gracefulClosePeer', async () => {
  const host = makeIdentity()
  const link = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    maxTunnels: 1,
    maxSocketsPerAddress: 1,
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
  })
  const clients: WsClient[] = []
  try {
    link.start()
    await link.waitOnline()

    // Connect peer 1 and freeze its TCP read half so it never completes the WebSocket close handshake
    // when evicted by gracefulClosePeer (which removes it from `this.peers` immediately while keeping
    // its record in `this.physicalSockets` during the 250ms SOCKET_CLOSE_DEADLINE_MS grace window).
    const peer1 = new WsClient(link.url!)
    clients.push(peer1)
    await new Promise<void>((resolve, reject) => {
      peer1.once('open', () => resolve())
      peer1.once('error', reject)
    })
    const peer1Raw = (peer1 as unknown as { _socket?: Socket })._socket
    assert.ok(peer1Raw, 'expected underlying TCP socket on ws client')
    // Prevent ws from auto-replying with a close frame by pausing the client's underlying socket.
    peer1Raw.pause()

    const physicalSockets = (link as unknown as {
      physicalSockets: Set<{ socket: Duplex; admissionOverdraft: boolean }>
    }).physicalSockets
    const socketsByAddr = (link as unknown as { socketsByAddr: Map<string, number> }).socketsByAddr
    const peers = (link as unknown as { peers: Set<unknown> }).peers

    assert.equal(physicalSockets.size, 1)
    const [evictedRecord] = [...physicalSockets]
    assert.ok(evictedRecord)

    // Connect peer 2 from the same address to trigger evictReclaimableForAdmission -> gracefulClosePeer(peer1).
    const peer2 = new WsClient(link.url!)
    clients.push(peer2)
    await new Promise<void>((resolve, reject) => {
      peer2.once('open', () => resolve())
      peer2.once('error', reject)
    })

    // Confirm peer 1 was retired from `peers`, marked admissionOverdraft, and its server socket is STILL alive in `physicalSockets`.
    assert.equal(peers.size, 1, 'evicted peer1 should already be removed from active peers')
    assert.equal(evictedRecord.admissionOverdraft, true, 'evicted peer1 should be in admission overdraft grace')
    assert.equal(physicalSockets.has(evictedRecord), true, 'evicted peer1 record should still sit in physicalSockets')
    assert.equal(evictedRecord.socket.destroyed, false, 'evicted peer1 server socket is still alive before stop()')

    // Now stop() immediately (well before the 250ms close grace deadline).
    const stopStarted = Date.now()
    await link.stop()

    assert.ok(Date.now() - stopStarted < 200, 'stop() must destroy residual sockets immediately instead of waiting out the 250ms close grace')
    assert.equal(evictedRecord.socket.destroyed, true, 'stop() must immediately destroy residual closing physicalSockets')
    assert.equal(physicalSockets.size, 0, 'stop() must empty physicalSockets')
    assert.equal(socketsByAddr.size, 0, 'stop() must empty socketsByAddr')
    assert.equal((link as unknown as { admissionOverdrafts: number }).admissionOverdrafts, 0, 'stop() must reset admissionOverdrafts')
  } finally {
    for (const c of clients) c.terminate()
    await link.stop()
  }
})

test('DirectHostLink 503 global saturation and pipelining peers on Gateway + DirectHostLink do not crash or RST-truncate rejections', async () => {
  const host = makeIdentity()
  const link = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    maxTunnels: 1,
    maxSocketsPerAddress: 10,
    upgradeRejectTimeoutMs: 250,
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
  })
  const server = await startRelayServer({ upgradeRejectTimeoutMs: 250 })
  try {
    link.start()
    await link.waitOnline()
    const directPort = link.listeningPort!
    const relayPort = Number(new URL(server.url.replace(/^ws:/, 'http:')).port)

    // 503 global saturation path on DirectHostLink with faulty socket.
    const rawServer = (link as unknown as { server: Server }).server
    const physicalSockets = (link as unknown as { physicalSockets: Set<unknown> }).physicalSockets
    const dummies = Array.from({ length: 4 }, () => ({ socket: new FaultyUpgradeSocket('already-destroyed'), address: '10.2.0.1', openedAt: Date.now(), admissionOverdraft: false }))
    for (const d of dummies) physicalSockets.add(d)
    try {
      const sock503 = new FaultyUpgradeSocket('emit-epipe')
      assert.doesNotThrow(() => rawServer.emit('upgrade', fakeUpgradeRequest({ remoteAddress: '10.2.0.9' }), sock503, Buffer.alloc(0)))
      assert.equal(sock503.destroyed, true)
      assert.equal(sock503.resumed, true)
      assert.ok(sock503.written[0]?.startsWith('HTTP/1.1 503'))
    } finally {
      for (const d of dummies) physicalSockets.delete(d)
    }

    // Pipelining peer against Gateway 403 and DirectHostLink 403 must read the full rejection without RST.
    const runPipelining = (port: number) => new Promise<{ data: string; hadError: boolean }>((resolve, reject) => {
      const socket = connectTcp({ port, host: '127.0.0.1' }, () => {
        socket.write('GET /v1/link HTTP/1.1\r\nHost: localhost\r\nOrigin: https://evil.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
        let bursts = 0
        const junk = setInterval(() => {
          bursts += 1
          if (bursts > 10) { clearInterval(junk); return }
          if (!socket.destroyed && socket.writable) socket.write('X'.repeat(1024))
        }, 10)
        junk.unref()
        socket.once('end', () => clearInterval(junk))
      })
      socket.on('error', () => {})
      let data = ''
      socket.on('data', chunk => { data += chunk })
      const timer = setTimeout(() => { socket.destroy(); reject(new Error(`timed out waiting for close; got: ${JSON.stringify(data)}`)) }, 3_000)
      socket.once('close', hadError => { clearTimeout(timer); resolve({ data, hadError }) })
    })

    for (const [label, port] of [['Gateway', relayPort], ['DirectHostLink', directPort]] as const) {
      const outcome = await runPipelining(port)
      assert.equal(outcome.data, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n', `${label} pipelining 403 reply must arrive intact`)
      assert.equal(outcome.hadError, false, `${label} pipelining 403 reply must not race a RST`)
    }

    // Post-close Gateway.handleUpgrade destroys late sockets immediately without pinning rejector timers.
    const gw = new Gateway({ store: new DeviceStore(), serverVersion: 'test', upgradeRejectTimeoutMs: 60_000 })
    gw.close()
    const lateSock = new FaultyUpgradeSocket('throw-sync')
    assert.doesNotThrow(() => gw.handleUpgrade(fakeUpgradeRequest({ origin: 'https://evil.example' }), lateSock as unknown as Duplex, Buffer.alloc(0)))
    assert.equal(lateSock.destroyed, true)
    assert.equal((gw as unknown as { upgradeRejector: { size: number } }).upgradeRejector.size, 0)
  } finally {
    await link.stop()
    await server.close()
  }
})

test('DirectHostLink overlapping stop() completion never destroys a restarted generation\'s sockets or overwrites status', async () => {
  const host = makeIdentity()
  const link = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    upgradeRejectTimeoutMs: 60_000,
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
  })
  let ws: WsClient | undefined
  let pinned: PinnedRejection | undefined
  let releaseOldClose: (() => void) | undefined
  try {
    link.start()
    await link.waitOnline()
    assert.equal(link.status, 'online')

    const oldServer = (link as unknown as { server: Server }).server
    const origClose = oldServer.close.bind(oldServer)
    let markOldCloseCalled!: () => void
    const oldCloseCalled = new Promise<void>(resolve => { markOldCloseCalled = resolve })
    const allowOldCloseReturn = new Promise<void>(resolve => { releaseOldClose = resolve })

    // Deterministically suspend the old generation's stop() at `await server.close(...)`
    // while still closing the OS listener socket cleanly underneath.
    oldServer.close = ((cb?: (err?: Error) => void) => {
      markOldCloseCalled()
      return origClose(err => {
        void allowOldCloseReturn.then(() => cb?.(err))
      })
    }) as Server['close']

    const oldStop = link.stop()
    await oldCloseCalled

    // Restart the same instance while the previous stop() is still awaiting its listener close.
    link.start()
    await link.waitOnline()
    assert.equal(link.status, 'online')
    const newPort = link.listeningPort
    assert.ok(typeof newPort === 'number' && newPort > 0)

    const newServer = (link as unknown as { server: Server }).server
    assert.notEqual(newServer, oldServer)
    const physicalSockets = (link as unknown as {
      physicalSockets: Set<{ socket: Duplex }>
    }).physicalSockets
    const peers = (link as unknown as { peers: Set<unknown> }).peers
    const newRejector = (link as unknown as { upgradeRejector: { size: number } }).upgradeRejector

    // Accept an active WebSocket connection on the restarted generation.
    let wsClosed = false
    ws = new WsClient(link.url!)
    ws.once('close', () => { wsClosed = true })
    await new Promise<void>((resolve, reject) => {
      ws!.once('open', () => resolve())
      ws!.once('error', reject)
    })
    assert.equal(physicalSockets.size, 1)
    assert.equal(peers.size, 1)
    const [newRecord] = [...physicalSockets]
    assert.ok(newRecord)
    assert.equal(newRecord.socket.destroyed, false)

    // Also pin one half-open 403 rejection on the restarted generation to verify old stop()
    // cannot invoke destroyAll() against the restarted generation's upgradeRejector.
    let newRejectedServerSocket: Duplex | undefined
    newServer.prependListener('upgrade', (_req, sock) => { newRejectedServerSocket = sock })
    pinned = pinHalfOpenUpgrade(
      newPort,
      'GET /v1/link HTTP/1.1\r\nHost: localhost\r\nOrigin: https://evil.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
    )
    const reply = await pinned.response
    assert.ok(reply.startsWith('HTTP/1.1 403'))
    assert.ok(newRejectedServerSocket)
    assert.equal(newRejectedServerSocket.destroyed, false)
    assert.equal(newRejector.size, 1)

    // Release the old generation's close callback and let the old stop() finish.
    releaseOldClose!()
    await oldStop

    // The restarted generation's state, active connection, and rejector must all remain intact.
    assert.equal(link.status, 'online', 'old stop() completion must not overwrite restarted status with stopped')
    assert.equal(link.listeningPort, newPort, 'old stop() completion must not clear restarted listeningPort')
    assert.equal(link.listeningHost, '127.0.0.1', 'old stop() completion must not clear restarted listeningHost')
    assert.equal(physicalSockets.size, 1, 'old stop() completion must not purge restarted physicalSockets')
    assert.equal(physicalSockets.has(newRecord), true, 'restarted physical socket record must remain tracked')
    assert.equal(peers.size, 1, 'restarted peer must remain active')
    assert.equal(newRecord.socket.destroyed, false, 'restarted server socket must not be destroyed by old stop()')
    assert.equal(newRejector.size, 1, 'old stop() completion must not clear restarted upgradeRejector')
    assert.equal(newRejectedServerSocket.destroyed, false, 'old stop() completion must not destroy restarted rejecting sockets')

    await sleep(30)
    assert.equal(wsClosed, false, 'restarted client WebSocket must stay open after old stop() completes')
    assert.equal(ws.readyState, WsClient.OPEN)

    // Now genuinely stop the restarted generation and confirm deterministic full cleanup.
    await link.stop()
    assert.equal(link.status, 'stopped')
    assert.equal(physicalSockets.size, 0)
    assert.equal(peers.size, 0)
    assert.equal(newRecord.socket.destroyed, true)
    assert.equal(newRejectedServerSocket.destroyed, true)
    assert.equal(newRejector.size, 0)
  } finally {
    releaseOldClose?.()
    pinned?.socket.destroy()
    ws?.terminate()
    await link.stop()
  }
})
