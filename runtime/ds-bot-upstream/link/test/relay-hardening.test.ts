import assert from 'node:assert/strict'
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { connect as connectTcp, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebSocket as WsClient } from 'ws'
import { AccountAuthenticator } from '../server/auth.ts'
import { startRelayServer } from '../server/server.ts'
import { DeviceStore } from '../server/store.ts'
import { serveWeb } from '../server/web.ts'

function makeEd25519Key(kid: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pubJwk = { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'EdDSA' }
  return { kid, publicKey, privateKey, pubJwk }
}

function signJwt(privateKey: KeyObject, kid: string, payload: Record<string, unknown>): string {
  return signJwtWithPayloadText(privateKey, kid, JSON.stringify(payload))
}

function signJwtWithPayloadText(privateKey: KeyObject, kid: string, payloadText: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid })).toString('base64url')
  const body = Buffer.from(payloadText).toString('base64url')
  const sig = cryptoSign(null, Buffer.from(`${header}.${body}`, 'utf8'), privateKey).toString('base64url')
  return `${header}.${body}.${sig}`
}

function craftUnsigned(headerText: string, payloadText: string): string {
  const header = Buffer.from(headerText).toString('base64url')
  const body = Buffer.from(payloadText).toString('base64url')
  const sig = Buffer.from('unsigned').toString('base64url')
  return `${header}.${body}.${sig}`
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

function unknownKidsOf(auth: AccountAuthenticator): Map<string, number> {
  return (auth as unknown as { unknownKids: Map<string, number> }).unknownKids
}

function rawExchange(port: number, bytes: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connectTcp(port, '127.0.0.1', () => socket.write(bytes))
    let data = ''
    let settled = false
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(data)
    }
    const timer = setTimeout(() => finish(new Error(`timed out waiting for a response, got so far: ${JSON.stringify(data)}`)), 3_000)
    socket.on('data', chunk => { data += chunk })
    socket.once('end', () => finish())
    socket.once('close', () => finish())
    socket.once('error', () => finish())
  })
}

test('a malformed upgrade request-target is rejected with 400 and the Relay Server stays alive', async () => {
  const server = await startRelayServer()
  try {
    const { hostname, port } = new URL(server.url.replace(/^ws:/, 'http:'))
    // `//[::1` passes the HTTP parser as a valid request-target but throws in `new URL()`;
    // a single unauthenticated packet like this must never crash the Relay process.
    const malformed = await rawExchange(Number(port), 'GET //[::1 HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    assert.ok(malformed.startsWith('HTTP/1.1 400'), `expected a 400 rejection, got: ${JSON.stringify(malformed)}`)

    const wrongPath = await rawExchange(Number(port), 'GET /nope HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    assert.ok(wrongPath.startsWith('HTTP/1.1 404'), `expected a 404 rejection, got: ${JSON.stringify(wrongPath)}`)

    // The server keeps answering HTTP after the hostile packets.
    const health = await fetch(`http://${hostname}:${port}/healthz`)
    assert.equal(health.status, 200)
    assert.equal(await health.text(), 'ok\n')

    // And it still accepts a genuine WebSocket upgrade on the link path.
    await new Promise<void>((resolve, reject) => {
      const ws = new WsClient(server.url)
      const timer = setTimeout(() => reject(new Error('WebSocket upgrade timed out')), 3_000)
      ws.once('open', () => { clearTimeout(timer); ws.close(); resolve() })
      ws.once('error', error => { clearTimeout(timer); reject(error) })
    })
  } finally {
    await server.close()
  }
})

test('concurrent verifies on a cold start share one in-flight JWKS fetch and all succeed', async () => {
  const key = makeEd25519Key('k-cold')
  let hits = 0
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const auth = new AccountAuthenticator({
    mode: 'required',
    jwksUrl: 'https://auth.test/.well-known/jwks.json',
    fetchFn: async () => {
      hits += 1
      await gate
      return new Response(JSON.stringify({ keys: [key.pubJwk] }), { status: 200 })
    },
  })
  const nowSec = Math.floor(Date.now() / 1000)
  const token = signJwt(key.privateKey, key.kid, { sub: 'usr_cold', aud: 'dsbot-cloud', iat: nowSec, exp: nowSec + 900 })
  const attempts = Promise.all([auth.verify(token, nowSec), auth.verify(token, nowSec), auth.verify(token, nowSec)])
  await sleep(10)
  assert.equal(hits, 1, 'concurrent cold-start verifies must share a single upstream fetch')
  release()
  const results = await attempts
  for (const result of results) assert.deepEqual(result, { ok: true, accountId: 'usr_cold' })
  assert.equal(hits, 1)
})

test('concurrent verifies during key rotation share one fetch, both succeed, and the rotated kid is never negatively cached', async () => {
  const k1 = makeEd25519Key('k1')
  const k2 = makeEd25519Key('k2')
  let keys: unknown[] = [k1.pubJwk]
  let hits = 0
  let release!: () => void
  let gate: Promise<void> | undefined
  const auth = new AccountAuthenticator({
    mode: 'required',
    jwksUrl: 'https://auth.test/.well-known/jwks.json',
    jwksRefreshMinIntervalMs: 150,
    fetchFn: async () => {
      hits += 1
      if (gate !== undefined) await gate
      return new Response(JSON.stringify({ keys }), { status: 200 })
    },
  })
  const nowSec = Math.floor(Date.now() / 1000)
  const claims = { sub: 'usr_rot', aud: 'dsbot-cloud', iat: nowSec, exp: nowSec + 900 }
  assert.equal((await auth.verify(signJwt(k1.privateKey, 'k1', claims), nowSec)).ok, true)
  assert.equal(hits, 1)

  // Rotate after the warmup cooldown has elapsed: upstream now serves k1+k2 and two
  // verifies for k2 arrive together.
  // The first one stamps lastFetchAt when it starts the fetch; the second must join it,
  // not be turned away by the cooldown with stale keys or a premature unknown-kid mark.
  keys = [k1.pubJwk, k2.pubJwk]
  await sleep(250)
  gate = new Promise<void>(resolve => { release = resolve })
  const token2 = signJwt(k2.privateKey, 'k2', claims)
  const attempts = Promise.all([auth.verify(token2, nowSec), auth.verify(token2, nowSec)])
  await sleep(10)
  assert.equal(hits, 2, 'exactly one rotation fetch even under concurrency')
  release()
  const results = await attempts
  for (const result of results) assert.deepEqual(result, { ok: true, accountId: 'usr_rot' })
  assert.equal(hits, 2)
  assert.equal(unknownKidsOf(auth).has('k2'), false, 'a successfully rotated kid must never be negatively cached')

  // The cache now holds k2: further verifies are pure cache hits.
  assert.equal((await auth.verify(token2, nowSec)).ok, true)
  assert.equal(hits, 2)
})

test('a transient JWKS failure never negatively caches the rotated kid, and one verify never double-fetches', async () => {
  const k1 = makeEd25519Key('k1')
  const k2 = makeEd25519Key('k2')
  let keys: unknown[] = [k1.pubJwk]
  let hits = 0
  let failNext = false
  const auth = new AccountAuthenticator({
    mode: 'required',
    jwksUrl: 'https://auth.test/.well-known/jwks.json',
    jwksRefreshMinIntervalMs: 150,
    fetchFn: async () => {
      hits += 1
      if (failNext) {
        failNext = false
        return new Response('upstream outage', { status: 503 })
      }
      return new Response(JSON.stringify({ keys }), { status: 200 })
    },
  })
  const nowSec = Math.floor(Date.now() / 1000)
  const claims = { sub: 'usr_flake', aud: 'dsbot-cloud', iat: nowSec, exp: nowSec + 900 }
  assert.equal((await auth.verify(signJwt(k1.privateKey, 'k1', claims), nowSec)).ok, true)
  assert.equal(hits, 1)

  // Rotation happens upstream, but the first rotation fetch hits a transient 503.
  keys = [k1.pubJwk, k2.pubJwk]
  await sleep(250)
  failNext = true
  const token2 = signJwt(k2.privateKey, 'k2', claims)
  const failed = await auth.verify(token2, nowSec)
  assert.equal(failed.ok, false)
  assert.equal(hits, 2, 'the rotation fetch was attempted once')
  assert.equal(unknownKidsOf(auth).has('k2'), false, 'a failed fetch proves nothing about kid absence')

  // Within the cooldown the failure must not be upgraded into a 60s negative cache entry.
  const throttled = await auth.verify(token2, nowSec)
  assert.equal(throttled.ok, false)
  assert.equal(hits, 2, 'the cooldown still throttles upstream fetches')
  assert.equal(unknownKidsOf(auth).has('k2'), false, 'a throttled retry after a failed fetch must not negatively cache either')

  // Once the short cooldown elapses (way before the 60s unknown-kid TTL), the retry recovers.
  await sleep(250)
  assert.deepEqual(await auth.verify(token2, nowSec), { ok: true, accountId: 'usr_flake' })
  assert.equal(hits, 3)

  // With a zero cooldown a failed fetch must still not re-fire inside a single verify().
  let zeroHits = 0
  const zeroAuth = new AccountAuthenticator({
    mode: 'required',
    jwksUrl: 'https://auth.test/.well-known/jwks.json',
    jwksRefreshMinIntervalMs: 0,
    fetchFn: async () => {
      zeroHits += 1
      throw new Error('network down')
    },
  })
  const firstTry = await zeroAuth.verify(token2, nowSec)
  assert.equal(firstTry.ok, false)
  assert.equal(zeroHits, 1, 'a single verify() must not fire a duplicate retry fetch even with a zero cooldown')
})

test('a genuinely unknown kid is negatively cached after a successful fetch proves it absent', async () => {
  const k1 = makeEd25519Key('k1')
  let hits = 0
  const auth = new AccountAuthenticator({
    mode: 'required',
    jwksUrl: 'https://auth.test/.well-known/jwks.json',
    jwksRefreshMinIntervalMs: 150,
    fetchFn: async () => {
      hits += 1
      return new Response(JSON.stringify({ keys: [k1.pubJwk] }), { status: 200 })
    },
  })
  const nowSec = Math.floor(Date.now() / 1000)
  const claims = { sub: 'usr_real', aud: 'dsbot-cloud', iat: nowSec, exp: nowSec + 900 }
  assert.equal((await auth.verify(signJwt(k1.privateKey, 'k1', claims), nowSec)).ok, true)
  assert.equal(hits, 1)

  // A successful JWKS 200 without k-unknown proves its absence: negative-cache it.
  await sleep(250)
  const forged = signJwt(k1.privateKey, 'k-unknown', { ...claims, sub: 'usr_attacker' })
  const first = await auth.verify(forged, nowSec)
  assert.equal(first.ok, false)
  assert.equal(hits, 2, 'the first unknown kid after the cooldown forces one refetch')
  assert.equal(unknownKidsOf(auth).has('k-unknown'), true)

  // Even after the refresh cooldown elapses, the negative cache suppresses amplification.
  await sleep(250)
  const second = await auth.verify(forged, nowSec)
  assert.equal(second.ok, false)
  assert.equal(hits, 2, 'a proven-absent kid must not refetch within its negative-cache TTL')
})

test('one malformed remote JWK entry is skipped while valid keys still verify, but a malformed static key throws', async () => {
  const key = makeEd25519Key('k-good')
  const corrupt = { kty: 'OKP', crv: 'Ed25519', x: 'AAAA', kid: 'k-corrupt', use: 'sig', alg: 'EdDSA' }
  const auth = new AccountAuthenticator({
    mode: 'required',
    jwksUrl: 'https://auth.test/.well-known/jwks.json',
    fetchFn: async () => new Response(JSON.stringify({ keys: [corrupt, key.pubJwk] }), { status: 200 }),
  })
  const nowSec = Math.floor(Date.now() / 1000)
  const token = signJwt(key.privateKey, key.kid, { sub: 'usr_jwk', aud: 'dsbot-cloud', iat: nowSec, exp: nowSec + 900 })
  assert.deepEqual(await auth.verify(token, nowSec), { ok: true, accountId: 'usr_jwk' })

  // Static keys are local configuration: a corrupt entry is a misconfiguration and must fail loudly.
  assert.throws(() => new AccountAuthenticator({
    mode: 'required',
    publicKey: JSON.stringify(corrupt),
  }))
})

test('array-shaped header or payload and non-numeric or non-finite nbf are rejected as invalid', async () => {
  const key = makeEd25519Key('k-shape')
  const issuer = 'https://auth.test'
  const auth = new AccountAuthenticator({
    mode: 'required',
    issuer,
    publicKey: JSON.stringify(key.pubJwk),
  })
  const nowSec = Math.floor(Date.now() / 1000)
  const good = { iss: issuer, sub: 'usr_shape', aud: 'dsbot-cloud', iat: nowSec, exp: nowSec + 900 }
  assert.equal((await auth.verify(signJwt(key.privateKey, key.kid, good), nowSec)).ok, true)

  const arrayHeader = craftUnsigned('[{"alg":"EdDSA"}]', JSON.stringify(good))
  const arrayHeaderResult = await auth.verify(arrayHeader, nowSec)
  assert.equal(arrayHeaderResult.ok, false)
  if (!arrayHeaderResult.ok) assert.equal(arrayHeaderResult.code, 'ACCOUNT_AUTH_INVALID')

  const arrayPayload = craftUnsigned(JSON.stringify({ alg: 'EdDSA', kid: key.kid }), '[{"sub":"usr_shape"}]')
  const arrayPayloadResult = await auth.verify(arrayPayload, nowSec)
  assert.equal(arrayPayloadResult.ok, false)
  if (!arrayPayloadResult.ok) assert.equal(arrayPayloadResult.code, 'ACCOUNT_AUTH_INVALID')

  for (const nbf of ['soon', null, true]) {
    const result = await auth.verify(signJwt(key.privateKey, key.kid, { ...good, nbf }), nowSec)
    assert.equal(result.ok, false, `nbf ${JSON.stringify(nbf)} must be rejected`)
    if (!result.ok) assert.equal(result.code, 'ACCOUNT_AUTH_INVALID')
  }

  // Infinity survives JSON.parse as `1e999`; JSON.stringify cannot express it in an object.
  const infinityPayload = `{ "iss": "${issuer}", "sub": "usr_shape", "aud": "dsbot-cloud", "exp": ${nowSec + 900}, "nbf": 1e999 }`
  const infinityResult = await auth.verify(signJwtWithPayloadText(key.privateKey, key.kid, infinityPayload), nowSec)
  assert.equal(infinityResult.ok, false)
  if (!infinityResult.ok) assert.equal(infinityResult.code, 'ACCOUNT_AUTH_INVALID')

  // A genuinely future nbf stays rejected, a valid one still passes.
  const future = await auth.verify(signJwt(key.privateKey, key.kid, { ...good, nbf: nowSec + 3600 }), nowSec)
  assert.equal(future.ok, false)
  if (!future.ok) assert.equal(future.code, 'ACCOUNT_AUTH_INVALID')
  assert.equal((await auth.verify(signJwt(key.privateKey, key.kid, { ...good, nbf: nowSec - 5 }), nowSec)).ok, true)
})

class FakeResponse {
  headersSent: boolean
  writableEnded: boolean
  destroyed: boolean
  readonly throwOnWriteHead: boolean
  readonly calls = { writeHead: 0, end: 0, destroy: 0, status: 0 }

  constructor(init: { headersSent?: boolean; writableEnded?: boolean; destroyed?: boolean; throwOnWriteHead?: boolean } = {}) {
    this.headersSent = init.headersSent ?? false
    this.writableEnded = init.writableEnded ?? false
    this.destroyed = init.destroyed ?? false
    this.throwOnWriteHead = init.throwOnWriteHead ?? false
  }

  setHeader(): void { /* security headers are accepted */ }

  writeHead(status: number): this {
    this.calls.writeHead += 1
    this.calls.status = status
    if (this.throwOnWriteHead) {
      throw Object.assign(new Error('Cannot write headers after they are sent to the client'), { code: 'ERR_HTTP_HEADERS_SENT' })
    }
    this.headersSent = true
    return this
  }

  end(): this {
    this.calls.end += 1
    this.writableEnded = true
    return this
  }

  destroy(): this {
    this.calls.destroy += 1
    this.destroyed = true
    return this
  }
}

function fakeRequest(path: string): IncomingMessage {
  return { method: 'GET', url: path, headers: { host: 'localhost' } } as unknown as IncomingMessage
}

test('serveWeb error replies never re-write sent headers nor throw into an unhandled rejection', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsbot-web-failsafe-'))
  try {
    writeFileSync(join(directory, 'index.html'), '<html>ok</html>')

    // Headers already sent when the error path runs: the reply is abandoned by destroying
    // the response instead of throwing ERR_HTTP_HEADERS_SENT out of the floating promise.
    const broken = new FakeResponse({ headersSent: true, writableEnded: true, throwOnWriteHead: true })
    assert.equal(serveWeb(fakeRequest('/web/'), broken as unknown as ServerResponse, directory), true)
    await sleep(50)
    assert.equal(broken.calls.writeHead, 1, 'only the success-path write is attempted')
    assert.equal(broken.calls.destroy, 1, 'a broken response is destroyed instead of re-headed')

    // A response destroyed before the error path runs is left alone.
    const gone = new FakeResponse({ destroyed: true, throwOnWriteHead: true })
    assert.equal(serveWeb(fakeRequest('/web/'), gone as unknown as ServerResponse, directory), true)
    await sleep(50)
    assert.equal(gone.calls.writeHead, 1, 'only the success-path write is attempted')
    assert.equal(gone.calls.destroy, 0, 'an already-destroyed response needs no further teardown')

    // A healthy response still gets its ordinary error status for a missing file.
    const healthy = new FakeResponse()
    assert.equal(serveWeb(fakeRequest('/web/missing.js'), healthy as unknown as ServerResponse, directory), true)
    await sleep(50)
    assert.equal(healthy.calls.writeHead, 1)
    assert.equal(healthy.calls.status, 404)
    assert.equal(healthy.calls.end, 1)
    assert.equal(healthy.calls.destroy, 0, 'a successfully written error reply must not be destroyed')
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

function tcpSocketWrapCount(): number {
  return process.getActiveResourcesInfo().filter(name => /TCPSocket/i.test(name)).length
}

/**
 * Earlier tests can leave TCP wraps that are still finishing their close handshake, so a
 * single sample is not a trustworthy baseline. Waits until two samples 100 ms apart agree.
 */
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

/**
 * Connects with allowHalfOpen and sends an upgrade request the Relay rejects, but never
 * answers the server's FIN with its own. Before the hardening, each of these pinned one
 * untracked raw socket fd on the server forever, surviving even server.close().
 */
function pinHalfOpenRejection(port: number): PinnedRejection {
  const socket = connectTcp({ port, host: '127.0.0.1', allowHalfOpen: true }, () => {
    socket.write('GET /nope HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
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

test('rejected upgrade sockets pinned half-open are destroyed when the server closes', async () => {
  // A generous reject timeout keeps the pinned sockets alive, so only the close() path
  // can free them here.
  const server = await startRelayServer({ upgradeRejectTimeoutMs: 60_000 })
  const port = Number(new URL(server.url.replace(/^ws:/, 'http:')).port)
  const pinned: PinnedRejection[] = []
  try {
    const before = await settledTcpSocketWrapCount()
    for (let i = 0; i < 3; i += 1) pinned.push(pinHalfOpenRejection(port))
    for (const entry of pinned) {
      assert.equal(await entry.response, 'HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
    }
    // Every rejection pinned one client socket plus one untracked server-side socket.
    await waitForCondition(() => tcpSocketWrapCount() === before + 6, 2_000, 'the pinned sockets to be active')

    const started = Date.now()
    await server.close()
    assert.ok(Date.now() - started < 2_000, 'server.close() must not stall on untracked upgrade sockets')

    // The server-side halves are gone even though the peers never finished the close
    // handshake; only the client sockets this test still holds remain active.
    await waitForCondition(() => tcpSocketWrapCount() === before + 3, 2_000, 'the pinned server sockets to be destroyed by close()')
  } finally {
    for (const entry of pinned) entry.socket.destroy()
    await server.close()
  }
})

test('a half-open rejected upgrade socket is force-destroyed at the reject timeout', async () => {
  const server = await startRelayServer({ upgradeRejectTimeoutMs: 150 })
  const port = Number(new URL(server.url.replace(/^ws:/, 'http:')).port)
  let client: Socket | undefined
  try {
    const before = await settledTcpSocketWrapCount()
    const entry = pinHalfOpenRejection(port)
    client = entry.socket
    assert.equal(await entry.response, 'HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
    // The peer never answers the FIN, but the server cannot wait for a FIN that never
    // arrives: at the reject timeout the untracked raw socket is destroyed, freeing its
    // fd while the peer stays open. (Whether the pinned pair is still observable at this
    // exact instant is racy against the short deadline, so only the drop is asserted.)
    await waitForCondition(() => tcpSocketWrapCount() === before + 1, 3_000, 'the pinned server socket to be destroyed at the reject timeout')
    assert.equal(client.destroyed, false, 'the client half of the connection is unaffected')
  } finally {
    client?.destroy()
    await server.close()
  }
})

test('a pipelining peer cannot RST-truncate its own rejection reply', async () => {
  const server = await startRelayServer()
  const port = Number(new URL(server.url.replace(/^ws:/, 'http:')).port)
  try {
    const outcome = await new Promise<{ data: string; hadError: boolean }>((resolve, reject) => {
      const socket = connectTcp({ port, host: '127.0.0.1' }, () => {
        socket.write('GET /nope HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
        // Bytes keep flowing after the upgrade line: some race the parser into the head
        // buffer, the rest lands in the server receive buffer after the 'upgrade' event.
        // Closing with unread receive bytes would RST and could destroy the rejection
        // reply before this peer reads it, so the server must drain instead.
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
      const timer = setTimeout(() => { socket.destroy(); reject(new Error(`timed out waiting for the close; got: ${JSON.stringify(data)}`)) }, 3_000)
      socket.once('close', hadError => { clearTimeout(timer); resolve({ data, hadError }) })
    })
    assert.equal(outcome.data, 'HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
    assert.equal(outcome.hadError, false, 'the rejection reply must never race a RST')
  } finally {
    await server.close()
  }
})

test('a socketPath startup failure after listen removes the socket file it created', { skip: process.platform === 'win32' }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'link-chmod-fail-'))
  try {
    const socketPath = join(directory, 'relay.sock')
    // NaN is out of range for chmodSync: listen() has already succeeded when it throws,
    // so the startup failure path must still unlink the socket file it just created.
    await assert.rejects(startRelayServer({ socketPath, socketMode: NaN, trustProxy: true }), { code: 'ERR_OUT_OF_RANGE' })
    assert.equal(existsSync(socketPath), false, 'a failed startup must not leave its socket file behind')
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

test('the device store load rejects corrupt files loudly instead of admitting invalid records', () => {
  const directory = mkdtempSync(join(tmpdir(), 'link-store-corrupt-'))
  try {
    const file = join(directory, 'devices.json')
    const valid = { role: 'client', identityKey: 'k', tokenHash: 'h', firstSeen: 1, lastSeen: 2 }
    writeFileSync(file, JSON.stringify({ dev1: { ...valid, unknownFutureField: true } }))
    const store = new DeviceStore(file)
    assert.deepEqual(store.get('dev1'), valid, 'a valid record loads normalized to the schema fields')

    const corruptFiles: Array<[string, string]> = [
      ['null', 'a JSON null'],
      ['[1,2]', 'a JSON array'],
      ['"hello"', 'a JSON string'],
      ['42', 'a JSON number'],
      ['true', 'a JSON boolean'],
      ['{"dev1":null}', 'a null record'],
      ['{"dev1":[1,2]}', 'an array record'],
      ['{"dev1":{"identityKey":"k","tokenHash":"h","firstSeen":1,"lastSeen":2}}', 'a missing role'],
      ['{"dev1":{"role":"admin","identityKey":"k","tokenHash":"h","firstSeen":1,"lastSeen":2}}', 'an invalid role'],
      ['{"dev1":{"role":"client","identityKey":"","tokenHash":"h","firstSeen":1,"lastSeen":2}}', 'an empty identityKey'],
      ['{"dev1":{"role":"client","identityKey":"k","firstSeen":1,"lastSeen":2}}', 'a missing tokenHash'],
      ['{"dev1":{"role":"client","identityKey":"k","tokenHash":"","firstSeen":1,"lastSeen":2}}', 'an empty tokenHash'],
      ['{"dev1":{"role":"client","identityKey":"k","tokenHash":"h","firstSeen":"1","lastSeen":2}}', 'a non-numeric firstSeen'],
      ['{"dev1":{"role":"client","identityKey":"k","tokenHash":"h","firstSeen":null,"lastSeen":2}}', 'a null firstSeen'],
      ['{"dev1":{"role":"client","identityKey":"k","tokenHash":"h","firstSeen":1,"lastSeen":1e999}}', 'a non-finite lastSeen'],
      ['{"dev1":{"role":"client","identityKey":"k","tokenHash":"h","firstSeen":1}}', 'a missing lastSeen'],
    ]
    for (const [text, description] of corruptFiles) {
      writeFileSync(file, text)
      assert.throws(
        () => new DeviceStore(file),
        (error: unknown) => error instanceof Error && error.message.includes('Invalid device store file') && error.message.includes(file),
        `${description} must fail loudly instead of populating invalid records`,
      )
    }

    // A missing file is not corruption: the store starts empty.
    rmSync(file)
    const empty = new DeviceStore(file)
    assert.equal(empty.get('dev1'), undefined)
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

test('DeviceStore flush publishes with 0600 permissions and leaves no temp files behind', { skip: process.platform === 'win32' }, () => {
  const directory = mkdtempSync(join(tmpdir(), 'link-store-flush-'))
  try {
    const file = join(directory, 'devices.json')
    const store = new DeviceStore(file)
    store.admit('dev1', 'host', 'identity', 'token', 1_000)
    store.flush()
    assert.equal(statSync(file).mode & 0o777, 0o600, 'device token hashes must never be world-readable')
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { role: string }>
    assert.equal(saved.dev1?.role, 'host')
    assert.deepEqual(readdirSync(directory), ['devices.json'], 'no temp artifact is left behind')
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

test('DeviceStore flush unlinks a squatted legacy temp symlink instead of following it', { skip: process.platform === 'win32' }, () => {
  const directory = mkdtempSync(join(tmpdir(), 'link-store-squat-'))
  try {
    const file = join(directory, 'devices.json')
    const innocent = join(directory, 'innocent.txt')
    writeFileSync(innocent, 'precious')
    // A pre-created symlink at the legacy temp path must never be followed: before the
    // hardening, writeFileSync would have truncated the target and inherited its loose
    // permissions onto device token hashes.
    symlinkSync(innocent, `${file}.tmp`)
    const store = new DeviceStore(file)
    store.admit('dev1', 'client', 'identity', 'token', 1_000)
    store.flush()
    assert.equal(readFileSync(innocent, 'utf8'), 'precious', 'the symlink target is never written')
    assert.equal(lstatSync(`${file}.tmp`, { throwIfNoEntry: false })?.isSymbolicLink() ?? false, false, 'the squatted symlink is gone')
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { role: string }>
    assert.equal(saved.dev1?.role, 'client')
    assert.equal(statSync(file).mode & 0o777, 0o600)
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

test('DeviceStore flush cleans up its unique temp file when the publish rename fails', () => {
  const directory = mkdtempSync(join(tmpdir(), 'link-store-rename-fail-'))
  try {
    const file = join(directory, 'devices.json')
    const store = new DeviceStore(file)
    store.admit('dev1', 'client', 'identity', 'token', 1_000)
    // A directory at the target path defeats renameSync of a regular file, so the flush
    // must fail loudly but clean up its own unique temp file instead of littering the
    // data directory with sensitive debris on every retry.
    mkdirSync(file)
    assert.throws(() => store.flush())
    const litter = readdirSync(directory).filter(name => name.endsWith('.tmp'))
    assert.deepEqual(litter, [], 'the unique temp file is cleaned up after a failed flush')
    rmSync(file, { recursive: true, force: true })
    store.flush()
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { role: string }>
    assert.equal(saved.dev1?.role, 'client', 'the failed flush kept dirty=true so the retry persists')
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})
