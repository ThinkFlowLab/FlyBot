import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AccountAuthenticator } from '../server/auth.ts'
import { startRelayServer } from '../server/server.ts'
import {
  DeviceRegistry,
  HostLink,
  RelayTransport,
  RpcClient,
  SecureTransport,
  deviceIdFor,
  generateKeyPair,
  randomToken,
} from '../src/index.ts'

function makeEd25519Key(kid: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pubJwk = { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'EdDSA' }
  return { kid, publicKey, privateKey, pubJwk }
}

function signJwt(privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'], kid: string, payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const sig = cryptoSign(null, Buffer.from(`${header}.${body}`, 'utf8'), privateKey).toString('base64url')
  return `${header}.${body}.${sig}`
}

function makeIdentity() {
  const pair = generateKeyPair()
  return { deviceId: deviceIdFor(pair.publicKey), ...pair }
}

test('required mode rejects unauthenticated peers, accepts valid Ed25519 JWT, and relays E2E RPC', async () => {
  const key = makeEd25519Key('k1')
  const issuer = 'https://auth.dsbot.app'
  const server = await startRelayServer({
    accountAuth: {
      mode: 'required',
      issuer,
      audience: 'dsbot-cloud',
      publicKey: JSON.stringify(key.pubJwk),
    },
  })
  const httpBase = server.url.replace(/^ws:/, 'http:').replace(/\/v1\/link$/, '')
  try {
    // Public auth-info endpoint advertises mode and issuer
    const infoRes = await fetch(`${httpBase}/v1/auth-info`)
    assert.equal(infoRes.status, 200)
    assert.deepEqual(await infoRes.json(), { authMode: 'required', authIssuer: issuer })

    const hostId = makeIdentity()
    const phoneId = makeIdentity()
    const registry = new DeviceRegistry([])
    const { code } = registry.openPairing()

    // Unauthenticated HostLink gets ACCOUNT_AUTH_REQUIRED
    let resolveAuthErr!: (code: string) => void
    const authErrPromise = new Promise<string>((resolve) => { resolveAuthErr = resolve })
    const unauthHost = new HostLink({
      url: server.url,
      identity: hostId,
      accessToken: randomToken(),
      admits: (id, pk) => registry.admits(id, pk),
      authorize: (id, pk, hello) => registry.authorize(id, pk, hello),
      handle: async () => ({ ok: true }),
      retryMs: [50, 200],
      onAuthError: (c) => { resolveAuthErr(c) },
    })
    try {
      unauthHost.start()
      const authErrCode = await Promise.race([
        authErrPromise,
        new Promise<string>((_, reject) => setTimeout(() => reject(new Error('timed out waiting for ACCOUNT_AUTH_REQUIRED')), 5_000).unref()),
      ])
      assert.equal(authErrCode, 'ACCOUNT_AUTH_REQUIRED')
      assert.equal(unauthHost.authError, 'ACCOUNT_AUTH_REQUIRED')
    } finally {
      await unauthHost.stop()
    }

    // Authenticated HostLink + authenticated phone complete full Noise IK RPC
    const nowSec = Math.floor(Date.now() / 1000)
    const validToken = signJwt(key.privateKey, key.kid, {
      iss: issuer,
      sub: 'usr_alice',
      aud: 'dsbot-cloud',
      iat: nowSec,
      nbf: nowSec,
      exp: nowSec + 900,
    })

    const host = new HostLink({
      url: server.url,
      identity: hostId,
      accessToken: randomToken(),
      getAccountToken: async () => validToken,
      admits: (id, pk) => registry.admits(id, pk),
      authorize: (id, pk, hello) => registry.authorize(id, pk, hello),
      handle: async (method, params) => ({ method, params, from: 'host' }),
    })
    host.start()
    await host.waitOnline()

    // Unauthenticated phone is rejected with ACCOUNT_AUTH_REQUIRED
    const unauthRelay = new RelayTransport(server.url, {
      deviceId: phoneId.deviceId,
      identityKey: phoneId.publicKey,
      accessToken: randomToken(),
      targetDeviceId: hostId.deviceId,
    })
    await assert.rejects(() => unauthRelay.connect(), (err: Error & { code?: string }) => err.code === 'ACCOUNT_AUTH_REQUIRED')

    // Authenticated phone connects and runs encrypted RPC
    const authRelay = new RelayTransport(server.url, {
      deviceId: phoneId.deviceId,
      identityKey: phoneId.publicKey,
      accessToken: randomToken(),
      getAccountToken: async () => validToken,
      targetDeviceId: hostId.deviceId,
    })
    const secure = new SecureTransport(authRelay, phoneId, { deviceId: hostId.deviceId, identityKey: hostId.publicKey }, {
      hello: { name: 'Test Phone', pairingCode: code },
    })
    const rpc = new RpcClient(secure)
    await rpc.connect()
    const reply = await rpc.rpc('ping', { n: 42 })
    assert.deepEqual(reply, { method: 'ping', params: { n: 42 }, from: 'host' })

    await rpc.close()
    await host.stop()
  } finally {
    await server.close()
  }
})

test('HostLink refreshes expired token automatically and Relay verifies via remote JWKS + CSP allows auth origin', async () => {
  const key = makeEd25519Key('k-jwks')
  const jwksServer = createServer((req, res) => {
    if (req.url === '/.well-known/jwks.json') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ keys: [key.pubJwk] }))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>(resolve => jwksServer.listen(0, '127.0.0.1', resolve))
  const jwksPort = (jwksServer.address() as { port: number }).port
  const issuer = `http://127.0.0.1:${jwksPort}`

  const webDir = mkdtempSync(join(tmpdir(), 'dsbot-link-auth-web-'))
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>web</title>')

  const relay = await startRelayServer({
    webDir,
    accountAuth: {
      mode: 'required',
      issuer,
      audience: 'dsbot-cloud',
    },
  })
  const httpBase = relay.url.replace(/^ws:/, 'http:').replace(/\/v1\/link$/, '')
  try {
    // /web/ CSP includes validated auth origin in connect-src
    const webRes = await fetch(`${httpBase}/web/`)
    assert.equal(webRes.status, 200)
    const csp = webRes.headers.get('content-security-policy') ?? ''
    assert.ok(csp.includes(`connect-src 'self'`), `unexpected CSP: ${csp}`)
    assert.ok(csp.includes(issuer), `expected CSP connect-src to allow ${issuer}, got: ${csp}`)

    // First attempt returns expired JWT; HostLink must get ACCOUNT_AUTH_EXPIRED and retry with forceRefresh: true
    const nowSec = Math.floor(Date.now() / 1000)
    const expiredToken = signJwt(key.privateKey, key.kid, {
      iss: issuer,
      sub: 'usr_bob',
      aud: 'dsbot-cloud',
      iat: nowSec - 3600,
      exp: nowSec - 120,
    })
    const freshToken = signJwt(key.privateKey, key.kid, {
      iss: issuer,
      sub: 'usr_bob',
      aud: 'dsbot-cloud',
      iat: nowSec,
      exp: nowSec + 900,
    })

    let calls = 0
    let sawForceRefresh = false
    const hostId = makeIdentity()
    const host = new HostLink({
      url: relay.url,
      identity: hostId,
      accessToken: randomToken(),
      retryMs: [20, 100],
      getAccountToken: async (opts) => {
        calls += 1
        if (opts?.forceRefresh) sawForceRefresh = true
        return opts?.forceRefresh ? freshToken : expiredToken
      },
      admits: () => false,
      authorize: () => false,
      handle: async () => null,
    })
    host.start()
    await host.waitOnline(5_000)
    assert.equal(sawForceRefresh, true)
    assert.ok(calls >= 2)
    assert.equal(host.authError, undefined)
    await host.stop()
  } finally {
    await relay.close()
    await new Promise<void>(resolve => jwksServer.close(() => resolve()))
    rmSync(webDir, { recursive: true, force: true })
  }
})

test('optional mode permits anonymous connections while still rejecting invalid tokens', async () => {
  const key = makeEd25519Key('k-opt')
  const server = await startRelayServer({
    accountAuth: {
      mode: 'optional',
      issuer: 'https://auth.dsbot.app',
      publicKey: JSON.stringify(key.pubJwk),
    },
  })
  try {
    const hostId = makeIdentity()
    const host = new HostLink({
      url: server.url,
      identity: hostId,
      accessToken: randomToken(),
      admits: () => false,
      authorize: () => false,
      handle: async () => null,
    })
    host.start()
    await host.waitOnline(3_000)
    await host.stop()

    const phoneId = makeIdentity()
    const badTokenRelay = new RelayTransport(server.url, {
      deviceId: phoneId.deviceId,
      identityKey: phoneId.publicKey,
      accessToken: randomToken(),
      accountToken: 'not-a-valid-jwt',
      targetDeviceId: hostId.deviceId,
    })
    await assert.rejects(() => badTokenRelay.connect(), (err: Error & { code?: string }) => err.code === 'ACCOUNT_AUTH_INVALID')
  } finally {
    await server.close()
  }
})

test('unknown random kids are throttled and negatively cached without upstream JWKS amplification, and plaintext non-loopback issuers fail closed', async () => {
  assert.throws(() => new AccountAuthenticator({
    mode: 'required',
    issuer: 'http://auth.example.com',
  }), /https:\/\//)

  assert.throws(() => new AccountAuthenticator({
    mode: 'required',
    jwksUrl: 'http://auth.example.com/.well-known/jwks.json',
  }), /https:\/\//)

  const key = makeEd25519Key('k-real')
  let jwksHits = 0
  const auth = new AccountAuthenticator({
    mode: 'required',
    issuer: 'https://auth.dsbot.app',
    audience: 'dsbot-cloud',
    jwksRefreshMinIntervalMs: 10_000,
    fetchFn: async () => {
      jwksHits += 1
      return new Response(JSON.stringify({ keys: [key.pubJwk] }), { status: 200 })
    },
  })

  const nowSec = Math.floor(Date.now() / 1000)
  // Warm up with a valid token (1 JWKS fetch)
  const valid = signJwt(key.privateKey, key.kid, {
    iss: 'https://auth.dsbot.app',
    sub: 'usr_1',
    aud: 'dsbot-cloud',
    iat: nowSec,
    exp: nowSec + 900,
  })
  assert.equal((await auth.verify(valid, nowSec)).ok, true)
  assert.equal(jwksHits, 1)

  // Hammer with 20 distinct unknown kids -> must stay at 1 fetch total (0 additional upstream calls)
  for (let i = 0; i < 20; i += 1) {
    const forged = signJwt(key.privateKey, `unknown-kid-${i}`, {
      iss: 'https://auth.dsbot.app',
      sub: 'usr_attacker',
      aud: 'dsbot-cloud',
      iat: nowSec,
      exp: nowSec + 900,
    })
    const res = await auth.verify(forged, nowSec)
    assert.equal(res.ok, false)
    if (!res.ok) assert.equal(res.code, 'ACCOUNT_AUTH_INVALID')
  }
  assert.equal(jwksHits, 1)
})

test('HostLink.reconnectNow() immediately tears down an online optional socket to send updated token', async () => {
  const key = makeEd25519Key('k-reconn')
  const issuer = 'https://auth.example.test'
  const server = await startRelayServer({
    accountAuth: {
      mode: 'optional',
      issuer,
      audience: 'dsbot-cloud',
      publicKey: JSON.stringify(key.pubJwk),
    },
  })
  const hostId = makeIdentity()
  const registry = new DeviceRegistry([])
  let currentToken: string | undefined
  let tokenReads = 0
  const host = new HostLink({
    url: server.url,
    identity: hostId,
    accessToken: randomToken(),
    retryMs: [50, 30_000],
    getAccountToken: async () => {
      tokenReads += 1
      return currentToken
    },
    admits: (id, pk) => registry.admits(id, pk),
    authorize: (id, pk, hello) => registry.authorize(id, pk, hello),
    handle: async () => ({}),
  })
  try {
    host.start()
    await host.waitOnline()
    assert.equal(tokenReads, 1)

    const nowSec = Math.floor(Date.now() / 1000)
    currentToken = signJwt(key.privateKey, key.kid, {
      iss: issuer,
      sub: 'usr_upgraded',
      aud: 'dsbot-cloud',
      iat: nowSec,
      exp: nowSec + 900,
    })

    // Trigger reconnect while already online -> must tear down and reconnect without waiting 30s backoff
    host.reconnectNow()
    const deadline = Date.now() + 3_000
    while (tokenReads < 2 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.ok(tokenReads >= 2, `expected reconnectNow() to re-read token while online, got ${tokenReads}`)
    await host.waitOnline(3_000)
  } finally {
    await host.stop()
    await server.close()
  }
})

test('HostLink resolves getAccountToken before creating the socket and stop() aborts pending token fetch', async () => {
  const events: string[] = []
  let resolveToken!: (token: string | undefined) => void
  const hostId = makeIdentity()
  const host = new HostLink({
    url: 'ws://127.0.0.1:1/v1/link',
    identity: hostId,
    accessToken: randomToken(),
    getAccountToken: () => {
      events.push('token:start')
      return new Promise<string | undefined>(resolve => { resolveToken = resolve })
    },
    createSocket: () => {
      events.push('socket:create')
      throw new Error('should not open socket before token resolves or after stop')
    },
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
  })
  host.start()
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.deepEqual(events, ['token:start'], 'socket must not be created while getAccountToken is pending')
  const stopping = host.stop()
  await Promise.race([
    stopping,
    new Promise((_, reject) => setTimeout(() => reject(new Error('host.stop() hung on pending getAccountToken')), 1_000)),
  ])
  resolveToken('late-token')
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.deepEqual(events, ['token:start'], 'stopped HostLink must never open a socket when late token resolves')
})
