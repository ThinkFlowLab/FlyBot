import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DeviceRegistry,
  RelayTransport,
  RpcClient,
  SecureTransport,
  deviceIdFor,
  generateKeyPair,
  randomToken,
  withBinary,
} from '../src/index.ts'
import { DirectHostLink } from '../src/direct-host.ts'

function identity() {
  const keys = generateKeyPair()
  return { deviceId: deviceIdFor(keys.publicKey), ...keys }
}

function connectPhone(url: string, host: ReturnType<typeof identity>, hello: { name?: string; pairingCode?: string }, phone = identity(), token = randomToken()) {
  const relay = new RelayTransport(url, {
    deviceId: phone.deviceId,
    identityKey: phone.publicKey,
    accessToken: token,
    targetDeviceId: host.deviceId,
  })
  const secure = new SecureTransport(relay, phone, { deviceId: host.deviceId, identityKey: host.publicKey }, {
    hello,
    handshakeTimeoutMs: 3_000,
  })
  const client = new RpcClient(secure, 5_000)
  return { client, phone, token }
}

test('DirectHostLink pairs a phone over Noise IK without an external Relay Server and serves RPC + events', async (t) => {
  const host = identity()
  const registry = new DeviceRegistry()
  const events: Array<{ event: string; data: unknown }> = []
  let readyCount = 0
  const link = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    name: 'Studio Mac',
    admits: (deviceId, key) => registry.admits(deviceId, key),
    authorize: (deviceId, key, hello) => registry.authorize(deviceId, key, hello),
    handle: async (method, params) => ({ echo: method, params }),
    onReadyCount: count => { readyCount = count },
  })
  t.after(() => link.stop())

  link.start()
  await link.waitOnline()
  assert.equal(link.status, 'online')
  assert.ok(link.url?.startsWith('ws://127.0.0.1:'))
  assert.ok((link.listeningPort ?? 0) > 0)

  // Health and auth-info HTTP endpoints work cleanly.
  const baseHttp = link.url!.replace(/^ws:/, 'http:').replace(/\/v1\/link$/, '')
  const health = await fetch(`${baseHttp}/healthz`)
  assert.equal(health.status, 200)
  assert.equal(await health.text(), 'ok\n')
  const authInfo = await fetch(`${baseHttp}/v1/auth-info`)
  assert.equal(authInfo.status, 200)
  assert.deepEqual(await authInfo.json(), { authMode: 'off' })

  // Unpaired phone is rejected when no pairing code is open.
  const stranger = connectPhone(link.url!, host, { name: 'Stranger' })
  await assert.rejects(() => stranger.client.connect(), /NOT_PAIRED|rejected|closed/i)
  await stranger.client.close()

  // Open pairing code, connect and pair.
  const { code } = registry.openPairing()
  const paired = connectPhone(link.url!, host, { name: 'iPhone', pairingCode: code })
  t.after(() => paired.client.close())
  paired.client.onEvent((payload) => { events.push({ event: payload.event, data: payload.data }) })
  await paired.client.connect()
  assert.equal(readyCount, 1)
  assert.deepEqual(link.connectedDevices(), [paired.phone.deviceId])

  const res = await paired.client.rpc('bot', { endpoint: 'state', payload: { ping: 1 } })
  assert.deepEqual(res, { echo: 'bot', params: { endpoint: 'state', payload: { ping: 1 } } })

  link.emit('live', { revision: 42 })
  for (let i = 0; i < 40 && events.length === 0; i += 1) await new Promise(r => setTimeout(r, 20))
  assert.deepEqual(events, [{ event: 'live', data: { revision: 42 } }])

  // Reconnect without pairing code succeeds because device is now registered.
  await paired.client.close()
  const again = connectPhone(link.url!, host, { name: 'iPhone' }, paired.phone, paired.token)
  t.after(() => again.client.close())
  await again.client.connect()
  const res2 = await again.client.rpc('bot', { endpoint: 'ping' })
  assert.deepEqual(res2, { echo: 'bot', params: { endpoint: 'ping' } })

  // Revoking disconnects immediately and prevents reconnect.
  registry.revoke(paired.phone.deviceId)
  link.disconnect(paired.phone.deviceId)
  await again.client.close()
  const blocked = connectPhone(link.url!, host, { name: 'iPhone' }, paired.phone, paired.token)
  await assert.rejects(() => blocked.client.connect(), /NOT_PAIRED|rejected|closed/i)
  await blocked.client.close()
})

test('DirectHostLink rejects wrong hostDeviceId and cross-origin browser upgrades', async (t) => {
  const host = identity()
  const wrongHost = identity()
  const registry = new DeviceRegistry()
  registry.openPairing()
  const link = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async () => null,
  })
  t.after(() => link.stop())
  link.start()
  await link.waitOnline()

  const wrong = connectPhone(link.url!, wrongHost, { name: 'WrongHost' })
  await assert.rejects(() => wrong.client.connect(), /offline/i)
  await wrong.client.close()

  // Any Origin header (including same-host DNS rebinding) is refused with 403.
  const { WebSocket: NodeWs } = await import('ws')
  await new Promise<void>((resolve, reject) => {
    const ws = new NodeWs(link.url!, { headers: { origin: 'https://evil.example' } })
    ws.once('unexpected-response', (_req, res) => {
      try {
        assert.equal(res.statusCode, 403)
        resolve()
      } catch (err) {
        reject(err)
      }
    })
    ws.once('open', () => {
      ws.close()
      reject(new Error('cross-origin upgrade should not open'))
    })
  })
  // Empty bind host is rejected at construction so server.listen never falls back to 0.0.0.0.
  assert.throws(() => new DirectHostLink({
    host: '   ',
    port: 0,
    identity: host,
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
  }), /explicit bind host/)
})

test('DirectHostLink does not evict an authenticated phone on unauthenticated connect.request spoofing', async (t) => {
  const host = identity()
  const registry = new DeviceRegistry()
  const link = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async (method) => ({ ok: method }),
  })
  t.after(() => link.stop())
  link.start()
  await link.waitOnline()

  const { code } = registry.openPairing()
  const legit = connectPhone(link.url!, host, { name: 'Legit', pairingCode: code })
  t.after(() => legit.client.close())
  await legit.client.connect()

  // Attacker knows legit's publicKey/deviceId, opens raw WS, sends hello + connect.request,
  // but cannot finish Noise IK without legit's private key.
  const { WebSocket: NodeWs } = await import('ws')
  const { createControlFrame, encodeControlFrame } = await import('../src/frames.ts')
  const attacker = new NodeWs(link.url!)
  t.after(() => { try { attacker.terminate() } catch {} })
  await new Promise<void>((resolve, reject) => {
    attacker.once('open', () => resolve())
    attacker.once('error', reject)
  })
  attacker.send(encodeControlFrame(createControlFrame('hello', {
    role: 'client',
    deviceId: legit.phone.deviceId,
    identityKey: legit.phone.publicKey,
    accessToken: 'spoofed',
    protocols: [1],
    capabilities: ['transport.relay'],
  })))
  await new Promise<void>(resolve => attacker.once('message', () => resolve()))
  attacker.send(encodeControlFrame(createControlFrame('connect.request', { hostDeviceId: host.deviceId })))
  await new Promise<void>(resolve => attacker.once('message', () => resolve()))

  // Legitimate phone session must still be alive and answer RPCs!
  const res = await legit.client.rpc('bot', { endpoint: 'ping' })
  assert.deepEqual(res, { ok: 'bot' })
  assert.deepEqual(link.connectedDevices(), [legit.phone.deviceId])
})

test('DirectHostLink closes idle post-hello peers that never send connect.request', async (t) => {
  const host = identity()
  const stranger = identity()
  const link = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    connectTimeoutMs: 60,
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
  })
  t.after(() => link.stop())
  link.start()
  await link.waitOnline()

  const { WebSocket: NodeWs } = await import('ws')
  const { createControlFrame, encodeControlFrame } = await import('../src/frames.ts')
  const ws = new NodeWs(link.url!)
  t.after(() => { try { ws.terminate() } catch {} })
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })
  ws.send(encodeControlFrame(createControlFrame('hello', {
    role: 'client',
    deviceId: stranger.deviceId,
    identityKey: stranger.publicKey,
    accessToken: 'idle',
    protocols: [1],
    capabilities: ['transport.relay'],
  })))
  const closed = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('idle peer was not closed in time')), 2_000)
    ws.once('close', (code, reason) => {
      clearTimeout(timer)
      resolve({ code, reason: reason.toString('utf8') })
    })
  })
  assert.equal(closed.code, 4001)
  assert.equal(closed.reason, 'CONNECT_TIMEOUT')

  // An invalid connect.request (wrong hostDeviceId) must NOT disarm connectTimer either.
  const wsInvalid = new NodeWs(link.url!)
  t.after(() => { try { wsInvalid.terminate() } catch {} })
  await new Promise<void>((resolve, reject) => {
    wsInvalid.once('open', () => resolve())
    wsInvalid.once('error', reject)
  })
  wsInvalid.send(encodeControlFrame(createControlFrame('hello', {
    role: 'client',
    deviceId: stranger.deviceId,
    identityKey: stranger.publicKey,
    accessToken: 'invalid-req',
    protocols: [1],
    capabilities: ['transport.relay'],
  })))
  wsInvalid.send(encodeControlFrame(createControlFrame('connect.request', {
    hostDeviceId: 'wrong-host-id',
  })))
  const invalidClosed = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('invalid connect.request disarmed connectTimer')), 2_000)
    wsInvalid.once('close', (code, reason) => {
      clearTimeout(timer)
      resolve({ code, reason: reason.toString('utf8') })
    })
  })
  assert.equal(invalidClosed.code, 4001)
  assert.equal(invalidClosed.reason, 'CONNECT_TIMEOUT')
})

test('DirectHostLink negotiates binary relay + DSBB binary RPC, falls back for legacy text clients, and rejects pre-ready binary frames', async (t) => {
  const host = identity()
  const registry = new DeviceRegistry()
  const link = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    name: 'Studio Mac',
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async (method, params, req) => {
      if (method === 'echo-bin') {
        const incoming = req.binary ?? new Uint8Array(0)
        const mirrored = new Uint8Array(incoming.length)
        for (let i = 0; i < incoming.length; i += 1) mirrored[i] = incoming[i]! ^ 0x5a
        return req.supportsBinary
          ? withBinary({ ok: true, len: incoming.length, params }, mirrored)
          : { ok: true, len: incoming.length, legacy: true }
      }
      return { method, params }
    },
  })
  t.after(() => link.stop())
  link.start()
  await link.waitOnline()

  // Modern client negotiates binary relay + DSBB binary RPC end-to-end.
  const { code: binCode } = registry.openPairing()
  const modernPhone = identity()
  const modernRelay = new RelayTransport(link.url!, {
    deviceId: modernPhone.deviceId,
    identityKey: modernPhone.publicKey,
    accessToken: randomToken(),
    targetDeviceId: host.deviceId,
  })
  const modernSecure = new SecureTransport(modernRelay, modernPhone, { deviceId: host.deviceId, identityKey: host.publicKey }, {
    hello: { name: 'Modern Phone', pairingCode: binCode },
    handshakeTimeoutMs: 3_000,
  })
  const modernClient = new RpcClient(modernSecure, 5_000)
  t.after(() => modernClient.close())
  await modernClient.connect()
  assert.equal(modernClient.supportsBinary(), true)

  const payload = new Uint8Array(32 * 1024)
  for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 17) & 0xff
  const reply = await modernClient.rpcBinary<{ ok: boolean; len: number; params: { tag: string } }>('echo-bin', { tag: 'direct' }, payload)
  assert.deepEqual(reply.result, { ok: true, len: payload.length, params: { tag: 'direct' } })
  assert.ok(reply.binary instanceof Uint8Array)
  assert.equal(reply.binary.length, payload.length)
  for (let i = 0; i < payload.length; i += 1) {
    assert.equal(reply.binary[i], payload[i]! ^ 0x5a)
  }

  // Legacy text-only client negotiates cleanly without binary relay or binary RPC.
  const { code: legacyCode } = registry.openPairing()
  const legacyPhone = identity()
  const legacyRelay = new RelayTransport(link.url!, {
    deviceId: legacyPhone.deviceId,
    identityKey: legacyPhone.publicKey,
    accessToken: randomToken(),
    targetDeviceId: host.deviceId,
    capabilities: ['transport.relay'],
  })
  const legacySecure = new SecureTransport(legacyRelay, legacyPhone, { deviceId: host.deviceId, identityKey: host.publicKey }, {
    hello: { name: 'Legacy Phone', pairingCode: legacyCode, features: [] },
    handshakeTimeoutMs: 3_000,
  })
  const legacyClient = new RpcClient(legacySecure, 5_000)
  t.after(() => legacyClient.close())
  await legacyClient.connect()
  assert.equal(legacyClient.supportsBinary(), false)
  const legacyRes = await legacyClient.rpc('echo-bin', { tag: 'legacy' })
  assert.deepEqual(legacyRes, { ok: true, len: 0, legacy: true })

  // Pre-hello binary WebSocket frame is rejected immediately without affecting paired clients.
  const { WebSocket: NodeWs } = await import('ws')
  const rogue = new NodeWs(link.url!)
  t.after(() => { try { rogue.terminate() } catch {} })
  await new Promise<void>((resolve, reject) => {
    rogue.once('open', () => resolve())
    rogue.once('error', reject)
  })
  rogue.send(Buffer.from([1, 0, 1, 2, 3, 4]), { binary: true })
  const rogueClosed = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('pre-hello binary frame was not rejected')), 2_000)
    rogue.once('close', (code, reason) => {
      clearTimeout(timer)
      resolve({ code, reason: reason.toString('utf8') })
    })
  })
  assert.equal(rogueClosed.code, 4001)
  assert.equal(rogueClosed.reason, 'INVALID_MESSAGE')

  // Existing modern client stays healthy after rogue peer rejection.
  assert.deepEqual(await modernClient.rpc('ping', { ok: 1 }), { method: 'ping', params: { ok: 1 } })
})
