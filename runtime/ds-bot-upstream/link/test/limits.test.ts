import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { WebSocket as WsClient } from 'ws'
import { PROTOCOL_VERSION, createControlFrame, deviceIdFor, generateKeyPair, randomToken } from '../src/index.ts'
import { startRelayServer, type RelayServerOptions } from '../server/server.ts'
import { DeviceStore } from '../server/store.ts'

async function relay(options: RelayServerOptions) {
  const server = await startRelayServer(options)
  after(() => server.close())
  return server
}

function device() {
  const keys = generateKeyPair()
  return { deviceId: deviceIdFor(keys.publicKey), publicKey: keys.publicKey, token: randomToken() }
}

async function open(url: string, headers: Record<string, string> = {}): Promise<WsClient | number> {
  const ws = new WsClient(url, { headers })
  return new Promise(resolve => {
    ws.once('open', () => { after(() => ws.close()); resolve(ws) })
    ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
  })
}

async function hello(url: string, self = device(), headers: Record<string, string> = {}): Promise<string> {
  const ws = await open(url, headers)
  if (typeof ws === 'number') return String(ws)
  ws.send(JSON.stringify(createControlFrame('hello', {
    role: 'client',
    deviceId: self.deviceId,
    identityKey: self.publicKey,
    accessToken: self.token,
    protocols: [PROTOCOL_VERSION],
    capabilities: ['transport.relay'],
  })))
  const reply = JSON.parse(String(await new Promise(resolve => ws.once('message', resolve)))) as { type: string; payload: { code?: string } }
  ws.close()
  return reply.type === 'error' ? reply.payload.code ?? 'error' : reply.type
}

test('one address may hold only so many sockets, and gets a slot back when one closes', async () => {
  const server = await relay({ maxSocketsPerAddress: 2 })
  const first = await open(server.url)
  const second = await open(server.url)
  assert.equal(await open(server.url), 429)
  assert.ok(first instanceof WsClient && second instanceof WsClient)
  await new Promise(resolve => { first.once('close', resolve); first.close() })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.ok((await open(server.url)) instanceof WsClient)
})

test('one address may register only so many new devices an hour, but known devices still come back', async () => {
  const server = await relay({ maxNewDevicesPerHour: 2 })
  const known = device()
  assert.equal(await hello(server.url, known), 'hello.ack')
  assert.equal(await hello(server.url), 'hello.ack')
  assert.equal(await hello(server.url), 'RATE_LIMITED')
  assert.equal(await hello(server.url, known), 'hello.ack')
})

test('behind a trusted proxy, limits apply to the forwarded address only', async () => {
  const server = await relay({ maxNewDevicesPerHour: 1, trustProxy: true })
  assert.equal(await hello(server.url, device(), { 'x-forwarded-for': '203.0.113.9, 198.51.100.1' }), 'hello.ack')
  assert.equal(await hello(server.url, device(), { 'x-forwarded-for': '198.51.100.1' }), 'RATE_LIMITED')
  assert.equal(await hello(server.url, device(), { 'x-forwarded-for': '198.51.100.2' }), 'hello.ack')
})

test('the forwarded header is ignored unless the proxy is trusted', async () => {
  const server = await relay({ maxNewDevicesPerHour: 1 })
  assert.equal(await hello(server.url, device(), { 'x-forwarded-for': '198.51.100.3' }), 'hello.ack')
  assert.equal(await hello(server.url, device(), { 'x-forwarded-for': '198.51.100.4' }), 'RATE_LIMITED')
})

test('one address may send only so many bytes an hour across reconnects', async () => {
  const server = await relay({ maxBytesPerHour: 450, trustProxy: true })
  const self = device()
  assert.equal(await hello(server.url, self, { 'x-forwarded-for': '198.51.100.9' }), 'hello.ack')
  assert.equal(await hello(server.url, self, { 'x-forwarded-for': '198.51.100.9' }), 'RATE_LIMITED')
  assert.equal(await hello(server.url, device(), { 'x-forwarded-for': '198.51.100.10' }), 'hello.ack')
})

test('devices not seen for a long time are forgotten, and the file keeps the rest', () => {
  const dir = mkdtempSync(join(tmpdir(), 'link-store-'))
  after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'devices.json')
  const now = Date.now()
  const record = (lastSeen: number) => ({ role: 'client', identityKey: 'k', tokenHash: 'h', firstSeen: lastSeen, lastSeen })
  writeFileSync(file, JSON.stringify({ old: record(now - 200 * 86_400_000), recent: record(now - 86_400_000) }))
  const store = new DeviceStore(file)
  assert.equal(store.prune(180 * 86_400_000, now), 1)
  store.flush()
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8'))), ['recent'])
})

test('DeviceStore throttles lastSeen writes and skips flushing when clean', () => {
  const dir = mkdtempSync(join(tmpdir(), 'link-store-throttle-'))
  after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'devices.json')
  const t0 = 1_700_000_000_000
  const store = new DeviceStore(file, { lastSeenTouchMs: 3_600_000, saveDebounceMs: 30_000 })
  const self = device()
  store.admit(self.deviceId, 'host', self.publicKey, self.token, t0)
  store.flush()
  const initialRaw = readFileSync(file, 'utf8')
  const sentinel = JSON.stringify({ sentinel: true })
  writeFileSync(file, sentinel)

  // Re-admitting within lastSeenTouchMs must neither mark dirty nor rewrite disk.
  store.admit(self.deviceId, 'host', self.publicKey, self.token, t0 + 60_000)
  store.flush()
  assert.equal(readFileSync(file, 'utf8'), sentinel)
  assert.equal(store.get(self.deviceId)?.lastSeen, t0)

  // Re-admitting after lastSeenTouchMs updates lastSeen and persists on flush.
  store.admit(self.deviceId, 'host', self.publicKey, self.token, t0 + 3_600_000)
  store.flush()
  const updated = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { lastSeen: number }>
  assert.equal(updated[self.deviceId]?.lastSeen, t0 + 3_600_000)
  assert.notEqual(initialRaw, readFileSync(file, 'utf8'))

  // A transient write failure keeps dirty=true so a subsequent flush persists the update.
  const blocker = `${file}.tmp`
  mkdirSync(blocker)
  store.admit(self.deviceId, 'host', self.publicKey, self.token, t0 + 7_200_000)
  assert.throws(() => store.flush())
  rmSync(blocker, { recursive: true, force: true })
  store.flush()
  const recovered = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { lastSeen: number }>
  assert.equal(recovered[self.deviceId]?.lastSeen, t0 + 7_200_000)
})

test('relay server supports listening on a Unix domain socket and validates socketPath', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'link-unix-'))
  after(() => rmSync(dir, { recursive: true, force: true }))
  await assert.rejects(startRelayServer({ socketPath: 'relative.sock' }), /Invalid Unix socket path/)
  await assert.rejects(startRelayServer({ socketPath: join(dir, 'bad:name.sock') }), /Invalid Unix socket path/)
  await assert.rejects(startRelayServer({ socketPath: join(dir, 'with space.sock') }), /Invalid Unix socket path/)
  await assert.rejects(startRelayServer({ socketPath: join(dir, 'caret^name.sock') }), /Invalid Unix socket path/)
  await assert.rejects(startRelayServer({ socketPath: join(dir, 'nonascii-é.sock') }), /Invalid Unix socket path/)
  await assert.rejects(startRelayServer({ socketPath: `${dir}/${'a'.repeat(120)}.sock` }), /sun_path limit/)

  const regularFile = join(dir, 'keep.txt')
  writeFileSync(regularFile, 'do-not-delete')
  await assert.rejects(startRelayServer({ socketPath: regularFile, trustProxy: true }), /Refusing to remove non-socket path/)
  assert.equal(readFileSync(regularFile, 'utf8'), 'do-not-delete')

  const socketPath = join(dir, 'relay.sock')
  const server = await startRelayServer({ socketPath, socketMode: 0o660, trustProxy: true })
  try {
    assert.equal(server.url, `ws+unix://${socketPath}:/v1/link`)
    assert.equal(statSync(socketPath).mode & 0o777, 0o660)
    // A second server must not unlink or hijack an actively listening socket.
    await assert.rejects(startRelayServer({ socketPath, trustProxy: true }), { code: 'EADDRINUSE' })
    const health = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest({ socketPath, path: '/healthz', method: 'GET' }, res => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { body += chunk })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      })
      req.once('error', reject)
      req.end()
    })
    assert.deepEqual(health, { status: 200, body: 'ok\n' })
    assert.equal(await hello(server.url, device(), { 'x-forwarded-for': '198.51.100.42' }), 'hello.ack')
  } finally {
    await server.close()
    await server.close()
  }
  assert.equal(existsSync(socketPath), false)
})
