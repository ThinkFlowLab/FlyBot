import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import {
  BINARY_RELAY_HEADER_BYTES,
  DeviceRegistry,
  HostLink,
  RELAY_CAPABILITY,
  RelayTransport,
  RpcClient,
  SecureTransport,
  createMessage,
  decodeBinaryRelayFrame,
  decodeMessageWithBinary,
  deviceIdFor,
  encodeBinaryRelayFrame,
  encodeMessage,
  generateKeyPair,
  randomToken,
  uuidBytesToHex,
  uuidToBytes,
  withBinary,
} from '../src/index.ts'
import { startRelayServer } from '../server/server.ts'

const identity = () => {
  const keys = generateKeyPair()
  return { ...keys, deviceId: deviceIdFor(keys.publicKey) }
}

test('binary relay frame and DSBB message codecs round trip and reject malformed headers', () => {
  const id = randomUUID()
  const idBytes = uuidToBytes(id)
  assert.ok(idBytes !== undefined && idBytes.byteLength === 16)
  assert.equal(uuidToBytes('not-a-uuid'), undefined)

  const ciphertext = Uint8Array.from({ length: 128 }, (_, i) => (i * 19) & 0xff)
  const frame = encodeBinaryRelayFrame(idBytes, 42, ciphertext)
  assert.equal(frame.byteLength, BINARY_RELAY_HEADER_BYTES + ciphertext.byteLength)
  const decoded = decodeBinaryRelayFrame(frame)
  assert.equal(decoded.connectionIdHex, uuidBytesToHex(idBytes))
  assert.equal(decoded.counter, 42)
  assert.deepEqual(decoded.ciphertext, ciphertext)

  const badVersion = Uint8Array.from(frame)
  badVersion[0] = 2
  assert.throws(() => decodeBinaryRelayFrame(badVersion), /header is invalid/)

  const badFlags = Uint8Array.from(frame)
  badFlags[1] = 1
  assert.throws(() => decodeBinaryRelayFrame(badFlags), /header is invalid/)

  const msg = createMessage('rpc.request', { method: 'upload', params: { offset: 0 } })
  const payload = Uint8Array.from({ length: 65_537 }, (_, i) => (i * 31) & 0xff)
  const encoded = encodeMessage(msg, payload)
  const unpacked = decodeMessageWithBinary(encoded)
  assert.deepEqual(unpacked.message, msg)
  assert.deepEqual(unpacked.binary, payload)

  // Plain JSON messages still decode without a binary sidecar.
  const plain = decodeMessageWithBinary(encodeMessage(msg))
  assert.deepEqual(plain.message, msg)
  assert.equal(plain.binary, undefined)
})

test('binary relay and binary RPC round trip raw bytes end-to-end without base64', async t => {
  const server = await startRelayServer()
  t.after(() => server.close())

  const self = identity()
  const phone = identity()
  const registry = new DeviceRegistry()
  const code = registry.openPairing().code

  let observedBinaryFrames = 0
  let observedTextRelayFrames = 0
  const wrapSocket = (url: string) => {
    const ws = new WebSocket(url)
    const origSend = ws.send.bind(ws)
    ws.send = ((data: Parameters<WebSocket['send']>[0]) => {
      if (typeof data === 'string') {
        if (data.includes('"type":"relay"')) observedTextRelayFrames += 1
      } else {
        observedBinaryFrames += 1
      }
      return origSend(data)
    }) as typeof ws.send
    return ws
  }

  let hostSawSupportsBinary = false
  const host = new HostLink({
    url: server.url,
    identity: self,
    accessToken: randomToken(),
    createSocket: wrapSocket,
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async (method, params, req) => {
      hostSawSupportsBinary = req.supportsBinary
      if (method === 'echo-bin') {
        assert.ok(req.binary instanceof Uint8Array)
        const flipped = Uint8Array.from(req.binary, b => b ^ 0x5a)
        return withBinary({ len: req.binary.byteLength, tag: (params as { tag: string }).tag }, flipped)
      }
      return { ok: true }
    },
  })
  host.start()
  t.after(() => host.stop())
  await host.waitOnline()

  const relay = new RelayTransport(server.url, {
    deviceId: phone.deviceId,
    identityKey: phone.publicKey,
    accessToken: randomToken(),
    targetDeviceId: self.deviceId,
    createSocket: wrapSocket,
  })
  const client = new RpcClient(new SecureTransport(relay, phone, { deviceId: self.deviceId, identityKey: self.publicKey }, { hello: { pairingCode: code } }))
  t.after(() => client.close())
  await client.connect()

  assert.equal(client.supportsBinary(), true)
  const chunk = Uint8Array.from({ length: 256 * 1024 }, (_, i) => (i * 13 + 7) & 0xff)
  const { result, binary } = await client.rpcBinary<{ len: number; tag: string }>('echo-bin', { tag: 'chunk-0' }, chunk)
  assert.equal(hostSawSupportsBinary, true)
  assert.deepEqual(result, { len: chunk.byteLength, tag: 'chunk-0' })
  assert.ok(binary instanceof Uint8Array)
  assert.deepEqual(binary, Uint8Array.from(chunk, b => b ^ 0x5a))
  assert.ok(observedBinaryFrames >= 10, `expected binary relay frames, got ${observedBinaryFrames}`)
  assert.equal(observedTextRelayFrames, 0)
})

test('legacy text-only client negotiates cleanly without binary relay or binary RPC', async t => {
  const server = await startRelayServer()
  t.after(() => server.close())

  const self = identity()
  const phone = identity()
  const registry = new DeviceRegistry()
  const code = registry.openPairing().code

  let observedBinaryFrames = 0
  let hostSawSupportsBinary = true
  const host = new HostLink({
    url: server.url,
    identity: self,
    accessToken: randomToken(),
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async (_method, params, req) => {
      hostSawSupportsBinary = req.supportsBinary
      return withBinary({ echo: params, fallback: true }, new Uint8Array([1, 2, 3]))
    },
  })
  host.start()
  t.after(() => host.stop())
  await host.waitOnline()

  const relay = new RelayTransport(server.url, {
    deviceId: phone.deviceId,
    identityKey: phone.publicKey,
    accessToken: randomToken(),
    targetDeviceId: self.deviceId,
    capabilities: [RELAY_CAPABILITY],
    createSocket: (url) => {
      const ws = new WebSocket(url)
      const origSend = ws.send.bind(ws)
      ws.send = ((data: Parameters<WebSocket['send']>[0]) => {
        if (typeof data !== 'string') observedBinaryFrames += 1
        return origSend(data)
      }) as typeof ws.send
      return ws
    },
  })
  const client = new RpcClient(new SecureTransport(
    relay,
    phone,
    { deviceId: self.deviceId, identityKey: self.publicKey },
    { hello: { pairingCode: code, features: [] } },
  ))
  t.after(() => client.close())
  await client.connect()

  assert.equal(client.supportsBinary(), false)
  const answer = await client.rpc('ping', { v: 1 })
  assert.equal(hostSawSupportsBinary, false)
  assert.deepEqual(answer, { echo: { v: 1 }, fallback: true })
  assert.equal(observedBinaryFrames, 0)
})

test('relay enforces global buffered memory ceiling without crashing', async t => {
  const server = await startRelayServer({ maxTotalBufferedBytes: 16 * 1024, maxSocketBufferedBytes: 16 * 1024 })
  t.after(() => server.close())

  const self = identity()
  const phone = identity()
  const registry = new DeviceRegistry()
  const code = registry.openPairing().code

  const host = new HostLink({
    url: server.url,
    identity: self,
    accessToken: randomToken(),
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async () => 'x'.repeat(64 * 1024),
  })
  host.start()
  t.after(() => host.stop())
  await host.waitOnline()

  const relay = new RelayTransport(server.url, {
    deviceId: phone.deviceId,
    identityKey: phone.publicKey,
    accessToken: randomToken(),
    targetDeviceId: self.deviceId,
  })
  const client = new RpcClient(new SecureTransport(relay, phone, { deviceId: self.deviceId, identityKey: self.publicKey }, { hello: { pairingCode: code } }))
  t.after(() => client.close())
  await client.connect()

  // A 64 KiB reply exceeds the 16 KiB relay buffer ceiling and is rejected cleanly as SLOW_CONSUMER.
  await assert.rejects(client.rpc('big', {}))
})

test('stale binary relay frame for a closed link sends per-link error without disconnecting host or sibling clients', async t => {
  const server = await startRelayServer()
  t.after(() => server.close())

  const self = identity()
  const phoneA = identity()
  const phoneB = identity()
  const registry = new DeviceRegistry()
  let hostSocket: WebSocket | undefined

  const host = new HostLink({
    url: server.url,
    identity: self,
    accessToken: randomToken(),
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async (_method, params) => ({ ok: true, params }),
    createSocket: (url) => {
      hostSocket = new WebSocket(url)
      return hostSocket
    },
  })
  host.start()
  t.after(() => host.stop())
  await host.waitOnline()

  const codeA = registry.openPairing().code
  const clientA = new RpcClient(new SecureTransport(
    new RelayTransport(server.url, { deviceId: phoneA.deviceId, identityKey: phoneA.publicKey, accessToken: randomToken(), targetDeviceId: self.deviceId }),
    phoneA,
    { deviceId: self.deviceId, identityKey: self.publicKey },
    { hello: { pairingCode: codeA } },
  ))
  t.after(() => clientA.close())
  await clientA.connect()

  const codeB = registry.openPairing().code
  const clientB = new RpcClient(new SecureTransport(
    new RelayTransport(server.url, { deviceId: phoneB.deviceId, identityKey: phoneB.publicKey, accessToken: randomToken(), targetDeviceId: self.deviceId }),
    phoneB,
    { deviceId: self.deviceId, identityKey: self.publicKey },
    { hello: { pairingCode: codeB } },
  ))
  t.after(() => clientB.close())
  await clientB.connect()

  // Simulate an in-flight binary frame arriving on the host socket for a closed/unknown connectionId.
  const closedConnBytes = uuidToBytes('11111111-2222-3333-4444-555555555555')!
  const staleFrame = encodeBinaryRelayFrame(closedConnBytes, 0, new Uint8Array(32))
  assert.ok(hostSocket !== undefined)
  hostSocket.send(staleFrame)

  // Give the gateway a moment to process the stale frame; both Host and sibling client B must remain healthy.
  await new Promise(resolve => setTimeout(resolve, 40))
  const replyB = await clientB.rpc('ping', { stillAlive: true })
  assert.deepEqual(replyB, { ok: true, params: { stillAlive: true } })
  const replyA = await clientA.rpc('ping', { alsoAlive: true })
  assert.deepEqual(replyA, { ok: true, params: { alsoAlive: true } })
})
