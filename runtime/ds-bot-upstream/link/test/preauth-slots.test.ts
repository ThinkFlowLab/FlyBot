import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WebSocket as WsClient } from 'ws'
import {
  DeviceRegistry,
  HostLink,
  PROTOCOL_VERSION,
  RelayTransport,
  RpcClient,
  SecureTransport,
  createControlFrame,
  deviceIdFor,
  encodeControlFrame,
  generateKeyPair,
  randomToken,
  type HandshakeHello,
  type KeyPair,
} from '../src/index.ts'
import { DirectHostLink } from '../src/direct-host.ts'
import { startRelayServer } from '../server/server.ts'

function identity(keys: KeyPair = generateKeyPair()) {
  return { deviceId: deviceIdFor(keys.publicKey), ...keys }
}

function paired(device: ReturnType<typeof identity>) {
  return { deviceId: device.deviceId, identityKey: device.publicKey, name: 'paired', pairedAt: Date.now(), kind: 'phone' as const }
}

function connectPhone(
  url: string,
  host: { deviceId: string; publicKey: string },
  hello: HandshakeHello,
  phone = identity(),
  token = randomToken(),
) {
  const relay = new RelayTransport(url, {
    deviceId: phone.deviceId,
    identityKey: phone.publicKey,
    accessToken: token,
    targetDeviceId: host.deviceId,
  })
  const secure = new SecureTransport(relay, phone, { deviceId: host.deviceId, identityKey: host.publicKey }, {
    hello,
    handshakeTimeoutMs: 2_000,
  })
  return { client: new RpcClient(secure, 5_000), phone, token }
}

function sendFrame(ws: WsClient, type: Parameters<typeof createControlFrame>[0], payload: unknown): void {
  ws.send(encodeControlFrame(createControlFrame(type, payload)))
}

function nextFrame(ws: WsClient, predicate: (frame: { type: string; payload: Record<string, unknown> }) => boolean, timeoutMs = 2_000) {
  return new Promise<{ type: string; payload: Record<string, unknown> }>((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error(`timed out waiting for a control frame on socket state ${ws.readyState}`)), timeoutMs)
    const finish = (error?: Error, frame?: { type: string; payload: Record<string, unknown> }): void => {
      clearTimeout(timer)
      ws.off('message', onMessage)
      ws.off('close', onClose)
      if (error !== undefined) reject(error)
      else resolve(frame!)
    }
    const onMessage = (data: unknown): void => {
      const frame = JSON.parse(String(data)) as { type: string; payload: Record<string, unknown> }
      if (predicate(frame)) finish(undefined, frame)
    }
    const onClose = (code: number, reason: Buffer): void => finish(new Error(`socket closed while waiting for a control frame: ${code} ${reason.toString('utf8')}`))
    ws.on('message', onMessage)
    ws.once('close', onClose)
  })
}

function waitClose(ws: WsClient, timeoutMs = 2_000) {
  return new Promise<{ code: number; reason: string }>((resolve, reject) => {
    if (ws.readyState === WsClient.CLOSED) {
      resolve({ code: 1006, reason: '' })
      return
    }
    const timer = setTimeout(() => {
      ws.off('close', onClose)
      reject(new Error('socket did not close in time'))
    }, timeoutMs)
    const onClose = (code: number, reason: Buffer): void => {
      clearTimeout(timer)
      resolve({ code, reason: reason.toString('utf8') })
    }
    ws.once('close', onClose)
  })
}

async function openSocket(url: string): Promise<WsClient> {
  const ws = new WsClient(url)
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })
  return ws
}

async function openPreauthSocket(url: string, device: ReturnType<typeof identity>, hostDeviceId: string) {
  const ws = await openSocket(url)
  const helloAck = nextFrame(ws, frame => frame.type === 'hello.ack')
  sendFrame(ws, 'hello', {
    role: 'client',
    deviceId: device.deviceId,
    identityKey: device.publicKey,
    accessToken: randomToken(),
    protocols: [PROTOCOL_VERSION],
    capabilities: ['transport.relay'],
  })
  await helloAck
  const accepted = nextFrame(ws, frame => frame.type === 'connect.accepted' || frame.type === 'connect.rejected' || frame.type === 'error')
  sendFrame(ws, 'connect.request', { hostDeviceId })
  const reply = await accepted
  assert.equal(reply.type, 'connect.accepted', `pre-auth connect was not accepted: ${JSON.stringify(reply)}`)
  return { ws, connectionId: String(reply.payload.connectionId) }
}

async function tryPreauthSocket(url: string, device: ReturnType<typeof identity>, hostDeviceId: string) {
  const ws = await openSocket(url)
  const helloAck = nextFrame(ws, frame => frame.type === 'hello.ack')
  sendFrame(ws, 'hello', {
    role: 'client',
    deviceId: device.deviceId,
    identityKey: device.publicKey,
    accessToken: randomToken(),
    protocols: [PROTOCOL_VERSION],
    capabilities: ['transport.relay'],
  })
  await helloAck
  const replyPromise = nextFrame(ws, frame => frame.type === 'connect.accepted' || frame.type === 'connect.rejected' || frame.type === 'error')
  sendFrame(ws, 'connect.request', { hostDeviceId })
  const reply = await replyPromise
  return { ws, reply, connectionId: typeof reply.payload.connectionId === 'string' ? reply.payload.connectionId : '' }
}

async function waitForCondition(check: () => boolean, message: string, timeoutMs = 2_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(message)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function closeAll(sockets: WsClient[]): Promise<void> {
  for (const ws of sockets) {
    try { ws.terminate() } catch {}
  }
}

test('direct half-open Noise floods cannot consume ready slots or block the paired phone', async (t) => {
  const host = identity()
  const victim = identity()
  const registry = new DeviceRegistry([paired(victim)])
  const link = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    admits: (deviceId, key) => registry.admits(deviceId, key),
    authorize: (deviceId, key, hello) => registry.authorize(deviceId, key, hello),
    handle: async method => ({ ok: method }),
    maxPendingTunnels: 8,
    maxPendingTunnelsPerDevice: 8,
    handshakeTimeoutMs: 10_000,
  })
  const attackers: WsClient[] = []
  const clients: RpcClient[] = []
  try {
    link.start()
    await link.waitOnline()
    for (let index = 0; index < 20; index += 1) {
      attackers.push((await openPreauthSocket(link.url!, victim, host.deviceId)).ws)
    }
    assert.ok(attackers.some(ws => ws.readyState === WsClient.CLOSED || ws.readyState === WsClient.CLOSING), 'oldest half-open sockets were not evicted')

    const legit = connectPhone(link.url!, host, { name: 'Victim' }, victim)
    clients.push(legit.client)
    await legit.client.connect()
    assert.deepEqual(await legit.client.rpc('bot', { endpoint: 'ping' }), { ok: 'bot' })
    assert.deepEqual(link.connectedDevices(), [victim.deviceId])
  } finally {
    await closeAll(attackers)
    await Promise.all(clients.map(client => client.close().catch(() => {})))
    await link.stop()
  }
})

test('direct handshake timeout, handshake failure, and repeated connect.request close the unauthenticated peer', async () => {
  const host = identity()
  const victim = identity()
  const registry = new DeviceRegistry([paired(victim)])
  const link = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    admits: (deviceId, key) => registry.admits(deviceId, key),
    authorize: (deviceId, key, hello) => registry.authorize(deviceId, key, hello),
    handle: async () => null,
    handshakeTimeoutMs: 60,
  })
  const sockets: WsClient[] = []
  try {
    link.start()
    await link.waitOnline()

    const idle = await openPreauthSocket(link.url!, victim, host.deviceId)
    sockets.push(idle.ws)
    const timedOut = await waitClose(idle.ws)
    assert.equal(timedOut.code, 4001)
    assert.equal(timedOut.reason, 'HANDSHAKE_TIMEOUT')

    const badNoise = await openPreauthSocket(link.url!, victim, host.deviceId)
    sockets.push(badNoise.ws)
    const badNoiseClose = waitClose(badNoise.ws)
    sendFrame(badNoise.ws, 'secure.handshake', {
      connectionId: badNoise.connectionId,
      targetDeviceId: host.deviceId,
      step: 1,
      data: 'AAAA',
    })
    assert.equal((await badNoiseClose).reason, 'HANDSHAKE_FAILED')

    const repeated = await openPreauthSocket(link.url!, victim, host.deviceId)
    sockets.push(repeated.ws)
    const repeatedClose = waitClose(repeated.ws)
    sendFrame(repeated.ws, 'connect.request', { hostDeviceId: host.deviceId })
    assert.equal((await repeatedClose).reason, 'INVALID_MESSAGE')
  } finally {
    await closeAll(sockets)
    await link.stop()
  }
})

test('relay half-open Noise floods neither block a paired phone nor drop the host control socket', async () => {
  const server = await startRelayServer({ maxNewDevicesPerHour: 100, maxConnectRequestsPerHostPerSecond: 1000, connectRequestBurstPerHost: 1000 })
  const hostIdentity = identity()
  const victim = identity()
  const attackers = Array.from({ length: 24 }, () => identity())
  const registry = new DeviceRegistry([victim, ...attackers].map(paired))
  const statuses: string[] = []
  const host = new HostLink({
    url: server.url,
    identity: hostIdentity,
    accessToken: randomToken(),
    admits: (deviceId, key) => registry.admits(deviceId, key),
    authorize: (deviceId, key, hello) => registry.authorize(deviceId, key, hello),
    handle: async method => ({ ok: method }),
    maxPendingTunnels: 8,
    maxPendingTunnelsPerDevice: 2,
    handshakeTimeoutMs: 10_000,
    retryMs: [50, 100],
    onStatus: status => { statuses.push(status) },
  })
  const attackSockets: WsClient[] = []
  const clients: RpcClient[] = []
  try {
    host.start()
    await host.waitOnline()
    const statusEventsAtOnline = statuses.length
    for (const attacker of attackers) {
      attackSockets.push((await openPreauthSocket(server.url, attacker, hostIdentity.deviceId)).ws)
    }

    const legit = connectPhone(server.url, hostIdentity, { name: 'Victim' }, victim)
    clients.push(legit.client)
    await legit.client.connect()
    assert.deepEqual(await legit.client.rpc('bot', { endpoint: 'ping' }), { ok: 'bot' })
    assert.deepEqual(host.connectedDevices(), [victim.deviceId])
    assert.equal(host.status, 'online')
    assert.deepEqual(statuses.slice(statusEventsAtOnline), [], 'the Relay control socket changed state during the flood')
  } finally {
    await closeAll(attackSockets)
    await Promise.all(clients.map(client => client.close().catch(() => {})))
    await host.stop()
    await server.close()
  }
})

async function exerciseReadyQuota(mode: 'direct' | 'relay'): Promise<void> {
  const hostIdentity = identity()
  const devices = Array.from({ length: 17 }, () => identity())
  const registry = new DeviceRegistry(devices.map(paired))
  const server = mode === 'relay' ? await startRelayServer() : undefined
  const direct = mode === 'direct'
    ? new DirectHostLink({
      host: '127.0.0.1',
      port: 0,
      identity: hostIdentity,
      admits: (deviceId, key) => registry.admits(deviceId, key),
      authorize: (deviceId, key, hello) => registry.authorize(deviceId, key, hello),
      handle: async method => ({ ok: method }),
      maxTunnels: 16,
    })
    : undefined
  const relayHost = mode === 'relay'
    ? new HostLink({
      url: server!.url,
      identity: hostIdentity,
      accessToken: randomToken(),
      admits: (deviceId, key) => registry.admits(deviceId, key),
      authorize: (deviceId, key, hello) => registry.authorize(deviceId, key, hello),
      handle: async method => ({ ok: method }),
      maxTunnels: 16,
      retryMs: [50, 100],
    })
    : undefined
  const link = direct ?? relayHost!
  const clients: RpcClient[] = []
  const tokens = new Map(devices.map(device => [device.deviceId, randomToken()]))
  const phoneFor = (index: number, name: string) => connectPhone(direct?.url ?? server!.url, hostIdentity, { name }, devices[index], tokens.get(devices[index].deviceId))
  try {
    link.start()
    await link.waitOnline()
    for (let index = 0; index < 16; index += 1) {
      const phone = phoneFor(index, `Phone ${index}`)
      clients.push(phone.client)
      await phone.client.connect()
    }
    assert.equal(link.connectedDevices().length, 16, `${mode}: first 16 devices did not become ready`)

    const replacement = phoneFor(0, 'Phone 0 replacement')
    clients.push(replacement.client)
    await replacement.client.connect()
    assert.deepEqual(await replacement.client.rpc('bot', { replacement: true }), { ok: 'bot' })
    assert.equal(link.connectedDevices().length, 16, `${mode}: authenticated same-device reconnect must replace, not consume, a ready slot`)

    const seventeenth = phoneFor(16, 'Phone 17')
    clients.push(seventeenth.client)
    await assert.rejects(
      seventeenth.client.connect(),
      (error: unknown) => (error as { code?: unknown }).code === 'HOST_BUSY',
      `${mode}: seventeenth distinct authenticated device was not rejected with HOST_BUSY`,
    )
    assert.equal(link.connectedDevices().includes(devices[16].deviceId), false)
  } finally {
    await Promise.all(clients.map(client => client.close().catch(() => {})))
    await link.stop()
    await server?.close()
  }
}

test('ready quota is enforced only after Noise IK authentication and same-device reconnects still replace', async () => {
  await exerciseReadyQuota('direct')
  await exerciseReadyQuota('relay')
})

test('direct pending eviction is per-device FIFO then global FIFO, closes the victim, and returns physical quota', async () => {
  const host = identity()
  const deviceA = identity()
  const deviceB = identity()
  const deviceC = identity()
  const registry = new DeviceRegistry([deviceA, deviceB, deviceC].map(paired))
  const link = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    admits: (deviceId, key) => registry.admits(deviceId, key),
    authorize: (deviceId, key, hello) => registry.authorize(deviceId, key, hello),
    handle: async () => null,
    maxPendingTunnels: 2,
    maxPendingTunnelsPerDevice: 1,
    handshakeTimeoutMs: 10_000,
  })
  const sockets: WsClient[] = []
  try {
    link.start()
    await link.waitOnline()

    const a1 = await openPreauthSocket(link.url!, deviceA, host.deviceId)
    sockets.push(a1.ws)
    const a1Close = waitClose(a1.ws)
    const a2 = await openPreauthSocket(link.url!, deviceA, host.deviceId)
    sockets.push(a2.ws)
    assert.equal((await a1Close).reason, 'PENDING_EVICTED', 'per-device FIFO did not evict the oldest tunnel of that device')

    const b1 = await openPreauthSocket(link.url!, deviceB, host.deviceId)
    sockets.push(b1.ws)
    const a2Close = waitClose(a2.ws)
    const c1 = await openPreauthSocket(link.url!, deviceC, host.deviceId)
    sockets.push(c1.ws)
    assert.equal((await a2Close).reason, 'PENDING_EVICTED', 'global FIFO did not evict the oldest pending tunnel')
    assert.equal(b1.ws.readyState, WsClient.OPEN)
    assert.equal(c1.ws.readyState, WsClient.OPEN)

    await closeAll([b1.ws, c1.ws])
    const internals = link as unknown as { physicalSockets: Set<unknown>; socketsByAddr: Map<string, number> }
    await waitForCondition(() => internals.physicalSockets.size === 0 && internals.socketsByAddr.size === 0, 'closed sockets did not return their physical quota')
  } finally {
    await closeAll(sockets)
    await link.stop()
  }
})

async function exerciseBusyPairing(mode: 'direct' | 'relay'): Promise<void> {
  const hostIdentity = identity()
  const devices = Array.from({ length: 16 }, () => identity())
  const newcomer = identity()
  const registry = new DeviceRegistry(devices.map(paired))
  const server = mode === 'relay' ? await startRelayServer() : undefined
  const common = {
    identity: hostIdentity,
    admits: (deviceId: string, key: string) => registry.admits(deviceId, key),
    authorize: (deviceId: string, key: string, hello: HandshakeHello) => registry.authorize(deviceId, key, hello),
    handle: async (method: string) => ({ ok: method }),
    maxTunnels: 16,
  }
  const link = mode === 'direct'
    ? new DirectHostLink({ host: '127.0.0.1', port: 0, ...common })
    : new HostLink({ url: server!.url, accessToken: randomToken(), retryMs: [50, 100], ...common })
  const clients: RpcClient[] = []
  const url = () => mode === 'direct' ? (link as DirectHostLink).url! : server!.url
  try {
    link.start()
    await link.waitOnline()
    for (let index = 0; index < 16; index += 1) {
      const phone = connectPhone(url(), hostIdentity, { name: `Phone ${index}` }, devices[index])
      clients.push(phone.client)
      await phone.client.connect()
    }
    const { code } = registry.openPairing()
    const newcomerToken = randomToken()
    const firstTry = connectPhone(url(), hostIdentity, { name: 'New phone', pairingCode: code }, newcomer, newcomerToken)
    clients.push(firstTry.client)
    await assert.rejects(firstTry.client.connect(), (error: unknown) => (error as { code?: unknown }).code === 'HOST_BUSY')
    assert.equal(registry.pairingOpen(), true, `${mode}: HOST_BUSY consumed the pairing code`)
    assert.equal(registry.list().some(device => device.deviceId === newcomer.deviceId), false, `${mode}: HOST_BUSY registered the device`)

    await clients[0].close()
    await waitForCondition(() => !link.connectedDevices().includes(devices[0].deviceId), `${mode}: first device did not leave ready`)
    const secondTry = connectPhone(url(), hostIdentity, { name: 'New phone', pairingCode: code }, newcomer, newcomerToken)
    clients.push(secondTry.client)
    await secondTry.client.connect()
    assert.equal(registry.list().some(device => device.deviceId === newcomer.deviceId), true, `${mode}: the preserved pairing code did not pair after a slot opened`)
  } finally {
    await Promise.all(clients.map(client => client.close().catch(() => {})))
    await link.stop()
    await server?.close()
  }
}

test('a full host rejects a new pairing with HOST_BUSY before consuming the code or registering the device', async () => {
  await exerciseBusyPairing('direct')
  await exerciseBusyPairing('relay')
})

test('concurrent handshakes atomically reserve the last ready slot before authorization', async () => {
  for (const mode of ['direct', 'relay'] as const) {
    const hostIdentity = identity()
    const filler = identity()
    const contenders = [identity(), identity()]
    const registry = new DeviceRegistry([filler, ...contenders].map(paired))
    const server = mode === 'relay' ? await startRelayServer() : undefined
    const started: string[] = []
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const authorize = (deviceId: string, key: string, hello: HandshakeHello) => {
      if (contenders.some(device => device.deviceId === deviceId)) {
        started.push(deviceId)
        return gate.then(() => registry.authorize(deviceId, key, hello))
      }
      return registry.authorize(deviceId, key, hello)
    }
    const common = {
      identity: hostIdentity,
      admits: (deviceId: string, key: string) => registry.admits(deviceId, key),
      authorize,
      handle: async () => null,
      maxTunnels: 2,
    }
    const link = mode === 'direct'
      ? new DirectHostLink({ host: '127.0.0.1', port: 0, ...common })
      : new HostLink({ url: server!.url, accessToken: randomToken(), retryMs: [50, 100], ...common })
    const clients: RpcClient[] = []
    try {
      link.start()
      await link.waitOnline()
      const url = mode === 'direct' ? (link as DirectHostLink).url! : server!.url
      const first = connectPhone(url, hostIdentity, { name: 'filler' }, filler)
      clients.push(first.client)
      await first.client.connect()

      const attempts = contenders.map((device, index) => {
        const phone = connectPhone(url, hostIdentity, { name: `contender ${index}` }, device)
        clients.push(phone.client)
        return phone.client.connect().then(() => 'ready' as const, error => ((error as { code?: unknown }).code ?? 'error') as string)
      })
      await waitForCondition(() => started.length === 1, `${mode}: exactly one contender did not enter authorization`)
      release()
      const results = await Promise.all(attempts)
      assert.deepEqual(results.sort(), ['HOST_BUSY', 'ready'], `${mode}: last-slot race did not produce exactly one winner`)
      assert.equal(started.length, 1, `${mode}: the losing handshake consumed authorization instead of reserving atomically`)
    } finally {
      release()
      await Promise.all(clients.map(client => client.close().catch(() => {})))
      await link.stop()
      await server?.close()
    }
  }
})

test('eviction while authorization is unresolved releases the reservation and never commits ready', async () => {
  for (const mode of ['direct', 'relay'] as const) {
    const hostIdentity = identity()
    const device = identity()
    const registry = new DeviceRegistry([paired(device)])
    const server = mode === 'relay' ? await startRelayServer() : undefined
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let entered = 0
    const authorize = (deviceId: string, key: string, hello: HandshakeHello) => {
      entered += 1
      return gate.then(() => registry.authorize(deviceId, key, hello))
    }
    const common = {
      identity: hostIdentity,
      admits: (deviceId: string, key: string) => registry.admits(deviceId, key),
      authorize,
      handle: async () => null,
      maxTunnels: 1,
    }
    const link = mode === 'direct'
      ? new DirectHostLink({ host: '127.0.0.1', port: 0, ...common })
      : new HostLink({ url: server!.url, accessToken: randomToken(), retryMs: [50, 100], ...common })
    let phone: RpcClient | undefined
    try {
      link.start()
      await link.waitOnline()
      const url = mode === 'direct' ? (link as DirectHostLink).url! : server!.url
      phone = connectPhone(url, hostIdentity, { name: 'evicted' }, device).client
      const attempt = phone.connect().then(() => 'ready', error => ((error as { code?: unknown }).code ?? 'error'))
      await waitForCondition(() => entered === 1, `${mode}: authorization did not start`)
      link.disconnect(device.deviceId)
      release()
      assert.notEqual(await attempt, 'ready')
      assert.equal(link.connectedDevices().length, 0, `${mode}: an evicted pending tunnel committed ready`)
    } finally {
      release()
      await phone?.close().catch(() => {})
      await link.stop()
      await server?.close()
    }
  }
})

test('shared-address pre-auth sockets are evicted before a legitimate direct reconnect is refused', async () => {
  const host = identity()
  const victim = identity()
  const registry = new DeviceRegistry([paired(victim)])
  const link = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    admits: (deviceId, key) => registry.admits(deviceId, key),
    authorize: (deviceId, key, hello) => registry.authorize(deviceId, key, hello),
    handle: async method => ({ ok: method }),
    maxTunnels: 1,
    maxSocketsPerAddress: 2,
  })
  const attackers: WsClient[] = []
  let legit: RpcClient | undefined
  try {
    link.start()
    await link.waitOnline()
    attackers.push(await openSocket(link.url!), await openSocket(link.url!))
    const firstClose = waitClose(attackers[0])
    legit = connectPhone(link.url!, host, { name: 'Victim' }, victim).client
    await legit.connect()
    assert.deepEqual(await legit.rpc('bot', { endpoint: 'ping' }), { ok: 'bot' })
    assert.equal((await firstClose).reason, 'PREAUTH_EVICTED')
    assert.equal(attackers[1].readyState, WsClient.OPEN, 'admission evicted more than the oldest reclaimable pre-auth peer')
  } finally {
    await closeAll(attackers)
    await legit?.close().catch(() => {})
    await link.stop()
  }
})

test('relay limits pending inbound requests and burst rate without dropping the host control channel', async () => {
  for (const scenario of ['pending' , 'burst'] as const) {
    const server = await startRelayServer(scenario === 'pending'
      ? { maxPendingLinksPerHost: 2, maxConnectRequestsPerHostPerSecond: 1000, connectRequestBurstPerHost: 1000 }
      : { maxPendingLinksPerHost: 32, maxConnectRequestsPerHostPerSecond: 1, connectRequestBurstPerHost: 2 })
    const hostIdentity = identity()
    const host = new HostLink({
      url: server.url,
      identity: hostIdentity,
      accessToken: randomToken(),
      admits: () => true,
      authorize: () => true,
      handle: async () => null,
      retryMs: [50, 100],
    })
    const sockets: WsClient[] = []
    try {
      host.start()
      await host.waitOnline()
      const first = await tryPreauthSocket(server.url, identity(), hostIdentity.deviceId)
      const second = await tryPreauthSocket(server.url, identity(), hostIdentity.deviceId)
      sockets.push(first.ws, second.ws)
      assert.equal(first.reply.type, 'connect.accepted')
      assert.equal(second.reply.type, 'connect.accepted')
      const third = await tryPreauthSocket(server.url, identity(), hostIdentity.deviceId)
      sockets.push(third.ws)
      assert.equal(third.reply.type, 'connect.rejected')
      assert.equal(third.reply.payload.code, scenario === 'pending' ? 'HOST_BUSY' : 'RATE_LIMITED')
      assert.equal(host.status, 'online', 'relay-side admission control tore down the shared host control channel')
    } finally {
      await closeAll(sockets)
      await host.stop()
      await server.close()
    }
  }
})


async function exerciseNoiseReplacement(mode: 'direct' | 'relay'): Promise<void> {
  const hostIdentity = identity()
  const wrongHostKey = identity()
  const device = identity()
  const registry = new DeviceRegistry([paired(device)])
  const server = mode === 'relay' ? await startRelayServer() : undefined
  const counts: number[] = []
  const common = {
    identity: hostIdentity,
    admits: (deviceId: string, key: string) => registry.admits(deviceId, key),
    authorize: (deviceId: string, key: string, hello: HandshakeHello) => registry.authorize(deviceId, key, hello),
    handle: async (method: string) => ({ ok: method }),
    maxTunnels: 2,
    onReadyCount: (count: number) => {
      counts.push(count)
      if (counts.length === 2) throw new Error('observer failure must not interrupt replacement')
    },
  }
  const link = mode === 'direct'
    ? new DirectHostLink({ host: '127.0.0.1', port: 0, ...common })
    : new HostLink({ url: server!.url, accessToken: randomToken(), retryMs: [50, 100], ...common })
  const clients: RpcClient[] = []
  try {
    link.start()
    await link.waitOnline()
    const url = mode === 'direct' ? (link as DirectHostLink).url! : server!.url
    const deviceToken = randomToken()
    const original = connectPhone(url, hostIdentity, { name: 'original' }, device, deviceToken)
    clients.push(original.client)
    await original.client.connect()
    assert.deepEqual(await original.client.rpc('bot', { generation: 1 }), { ok: 'bot' })

    const failed = connectPhone(url, { deviceId: hostIdentity.deviceId, publicKey: wrongHostKey.publicKey }, { name: 'bad noise' }, device, deviceToken)
    clients.push(failed.client)
    await assert.rejects(failed.client.connect())
    assert.deepEqual(await original.client.rpc('bot', { after: 'failed-noise' }), { ok: 'bot' }, `${mode}: Noise failure replaced the old ready connection`)

    const replacement = connectPhone(url, hostIdentity, { name: 'replacement' }, device, deviceToken)
    clients.push(replacement.client)
    await replacement.client.connect()
    assert.deepEqual(await replacement.client.rpc('bot', { generation: 2 }), { ok: 'bot' })
    assert.equal(link.connectedDevices().length, 1)
    assert.equal(counts.includes(0), false, `${mode}: same-device replacement emitted a false 0 ready count`)
  } finally {
    await Promise.all(clients.map(client => client.close().catch(() => {})))
    await link.stop()
    await server?.close()
  }
}

test('noise failure preserves the old ready connection and a successful noise handshake replaces it atomically', async () => {
  await exerciseNoiseReplacement('direct')
  await exerciseNoiseReplacement('relay')
})

test('a replacement reservation survives loss of its old ready tunnel while authorization is unresolved', async () => {
  for (const mode of ['direct', 'relay'] as const) {
    const hostIdentity = identity()
    const deviceA = identity()
    const deviceB = identity()
    const registry = new DeviceRegistry([deviceA, deviceB].map(paired))
    const server = mode === 'relay' ? await startRelayServer() : undefined
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let replacementAuthorizationStarted = false
    const authorize = (deviceId: string, key: string, hello: HandshakeHello) => {
      if (deviceId === deviceA.deviceId && hello.name === 'replacement') {
        replacementAuthorizationStarted = true
        return gate.then(() => registry.authorize(deviceId, key, hello))
      }
      return registry.authorize(deviceId, key, hello)
    }
    const common = {
      identity: hostIdentity,
      admits: (deviceId: string, key: string) => registry.admits(deviceId, key),
      authorize,
      handle: async () => null,
      maxTunnels: 1,
    }
    const link = mode === 'direct'
      ? new DirectHostLink({ host: '127.0.0.1', port: 0, ...common })
      : new HostLink({ url: server!.url, accessToken: randomToken(), retryMs: [50, 100], ...common })
    const clients: RpcClient[] = []
    try {
      link.start()
      await link.waitOnline()
      const url = mode === 'direct' ? (link as DirectHostLink).url! : server!.url
      const deviceToken = randomToken()
      const original = connectPhone(url, hostIdentity, { name: 'original' }, deviceA, deviceToken)
      clients.push(original.client)
      await original.client.connect()

      const replacement = connectPhone(url, hostIdentity, { name: 'replacement' }, deviceA, deviceToken)
      clients.push(replacement.client)
      const replacementAttempt = replacement.client.connect().then(() => 'ready', error => ((error as { code?: unknown }).code ?? 'error'))
      await waitForCondition(() => replacementAuthorizationStarted, `${mode}: replacement authorization did not start`)
      await original.client.close()
      await waitForCondition(() => link.connectedDevices().length === 0, `${mode}: old ready tunnel did not close`)

      const contender = connectPhone(url, hostIdentity, { name: 'contender' }, deviceB)
      clients.push(contender.client)
      await assert.rejects(contender.client.connect(), (error: unknown) => (error as { code?: unknown }).code === 'HOST_BUSY')
      release()
      assert.equal(await replacementAttempt, 'ready', `${mode}: replacement did not commit after authorization`)
      assert.deepEqual(link.connectedDevices(), [deviceA.deviceId])
    } finally {
      release()
      await Promise.all(clients.map(client => client.close().catch(() => {})))
      await link.stop()
      await server?.close()
    }
  }
})

test('stopping while authorization is unresolved releases the reservation and never commits ready', async () => {
  for (const mode of ['direct', 'relay'] as const) {
    const hostIdentity = identity()
    const device = identity()
    const registry = new DeviceRegistry([paired(device)])
    const server = mode === 'relay' ? await startRelayServer() : undefined
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let entered = 0
    const authorize = (deviceId: string, key: string, hello: HandshakeHello) => {
      entered += 1
      return gate.then(() => registry.authorize(deviceId, key, hello))
    }
    const common = {
      identity: hostIdentity,
      admits: (deviceId: string, key: string) => registry.admits(deviceId, key),
      authorize,
      handle: async () => null,
      maxTunnels: 1,
    }
    const link = mode === 'direct'
      ? new DirectHostLink({ host: '127.0.0.1', port: 0, ...common })
      : new HostLink({ url: server!.url, accessToken: randomToken(), retryMs: [50, 100], ...common })
    let phone: RpcClient | undefined
    try {
      link.start()
      await link.waitOnline()
      const url = mode === 'direct' ? (link as DirectHostLink).url! : server!.url
      phone = connectPhone(url, hostIdentity, { name: 'stopping' }, device).client
      const attempt = phone.connect().then(() => 'ready', error => ((error as { code?: unknown }).code ?? 'error'))
      await waitForCondition(() => entered === 1, `${mode}: authorization did not start`)
      const stopping = link.stop()
      release()
      assert.notEqual(await attempt, 'ready')
      await stopping
      assert.equal(link.connectedDevices().length, 0, `${mode}: a stopped pending tunnel committed ready`)
    } finally {
      release()
      await phone?.close().catch(() => {})
      await link.stop()
      await server?.close()
    }
  }
})

test('relay idle-closes linkless client sockets without touching the shared host control channel', async () => {
  const server = await startRelayServer({ clientIdleTimeoutMs: 60 })
  const hostIdentity = identity()
  const host = new HostLink({
    url: server.url,
    identity: hostIdentity,
    accessToken: randomToken(),
    admits: () => true,
    authorize: () => true,
    handle: async () => null,
    retryMs: [50, 100],
  })
  let ws: WsClient | undefined
  try {
    host.start()
    await host.waitOnline()
    ws = await openSocket(server.url)
    const helloAck = nextFrame(ws, frame => frame.type === 'hello.ack')
    const client = identity()
    sendFrame(ws, 'hello', {
      role: 'client',
      deviceId: client.deviceId,
      identityKey: client.publicKey,
      accessToken: randomToken(),
      protocols: [PROTOCOL_VERSION],
      capabilities: ['transport.relay'],
    })
    await helloAck
    const closed = await waitClose(ws)
    assert.equal(closed.reason, 'IDLE_TIMEOUT')
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(host.status, 'online', 'client idle reaping affected the host control channel')
  } finally {
    if (ws !== undefined && ws.readyState === WsClient.OPEN) ws.close()
    await host.stop()
    await server.close()
  }
})
