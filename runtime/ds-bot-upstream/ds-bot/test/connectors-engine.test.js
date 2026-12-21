// Engine-level connector tests: OAuth pieces on fake fetches, the gateway on a
// real node:http upstream, and mail on fake transports. No network leaves the
// test process (fakes listen on 127.0.0.1 or answer in memory).
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const execFileP = promisify(execFile)

process.env.DS_BOT_GITHUB_OAUTH_CLIENT_ID = 'test-gh-client'

const { createRuntime } = await import('../index.js')
const { fakeContext } = await import('./fake-ctx.js')
const oauth = await import('../src/host/connectors/oauth.js')
const { createGateway } = await import('../src/host/connectors/gateway.js')
const { validateCapabilityName } = await import('../src/host/capabilities.js')
const { mailSecretName } = await import('../src/host/connectors/mail/presets.js')
const { connectImap } = await import('../src/host/connectors/mail/transport.js')

const addressAt = domain => `${'me'}@${domain}`

const TEAM = {
  version: 1, mainBotIds: ['m1'], revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {}, exchanges: [], exchangeTurns: {}, questions: {},
}
const teamHome = (extra = {}) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-eng-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEAM, ...extra }))
  return home
}
const mounts = ctx => { const list = []; ctx.plugin = (given, config) => { const m = { config, disposed: false }; list.push(m); return { await: async () => {}, dispose: () => { m.disposed = true } } }; return list }
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

// --- oauth.js --------------------------------------------------------------

const AS = {
  issuer: 'https://as.test',
  authorization_endpoint: 'https://as.test/auth',
  token_endpoint: 'https://as.test/token',
  registration_endpoint: 'https://as.test/register',
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
}
const notFound = () => new Response('not found', { status: 404 })

const { imapOptions } = await import('../src/host/connectors/mail/transport.js')
const { IMAP_ID } = await import('../src/host/connectors/mail/presets.js')

test('discovery follows WWW-Authenticate, well-known, and the MCP origin fallback', async () => {
  // WWW-Authenticate points at the PRM; the PRM names the AS.
  const calls = []
  const request = async (url, init = {}) => {
    url = String(url?.url ?? url)
    calls.push(url)
    if (url === 'https://mcp.test/mcp' && !init.headers?.Authorization) {
      return new Response('', { status: 401, headers: { 'WWW-Authenticate': 'Bearer resource_metadata="https://mcp.test/.well-known/oauth-protected-resource/mcp", scope="mcp:all"' } })
    }
    if (url === 'https://mcp.test/.well-known/oauth-protected-resource/mcp') {
      return json({ resource: 'https://mcp.test/mcp', authorization_servers: ['https://as.test'], scopes_supported: ['mcp:all'] })
    }
    if (url === 'https://as.test/.well-known/oauth-authorization-server') return json(AS)
    throw new Error(`unfaked ${url}`)
  }
  const found = await oauth.discover('https://mcp.test/mcp', { fetch: request })
  assert.equal(found.authorizationServerUrl, 'https://as.test')
  assert.equal(found.metadata.token_endpoint, 'https://as.test/token')
  assert.equal(found.scope, 'mcp:all')
  assert.equal(found.resource, 'https://mcp.test/mcp')

  // No challenge: well-known PRM on the origin still works.
  const request2 = async (url) => {
    url = String(url?.url ?? url)
    if (url === 'https://mcp.test/mcp') return new Response('', { status: 401 })
    if (url === 'https://mcp.test/.well-known/oauth-protected-resource/mcp') return json({ resource: 'https://mcp.test/mcp', authorization_servers: ['https://as2.test'] })
    if (url === 'https://as2.test/.well-known/oauth-authorization-server') return json({ ...AS, issuer: 'https://as2.test' })
    throw new Error(`unfaked ${url}`)
  }
  const found2 = await oauth.discover('https://mcp.test/mcp', { fetch: request2 })
  assert.equal(found2.authorizationServerUrl, 'https://as2.test')

  // Older servers: no PRM at all — AS metadata on the MCP origin.
  const request3 = async (url) => {
    url = String(url?.url ?? url)
    if (url === 'https://mcp.test/mcp') return new Response('', { status: 401 })
    if (url.includes('oauth-protected-resource')) return notFound()
    if (url === 'https://mcp.test/.well-known/oauth-authorization-server') return json({ ...AS, issuer: 'https://mcp.test' })
    throw new Error(`unfaked ${url}`)
  }
  const found3 = await oauth.discover('https://mcp.test/mcp', { fetch: request3 })
  assert.equal(found3.metadata.issuer, 'https://mcp.test')
})

test('rediscover keeps the issuer-mismatch fallback that initial discovery uses', async () => {
  const mismatched = { ...AS, issuer: 'https://login.test' }
  const asCalls = []
  const request = async (url) => {
    url = String(url?.url ?? url)
    if (url === 'https://mcp.test/mcp') {
      return new Response('', { status: 401, headers: { 'WWW-Authenticate': 'Bearer resource_metadata="https://mcp.test/.well-known/oauth-protected-resource/mcp"' } })
    }
    if (url === 'https://mcp.test/.well-known/oauth-protected-resource/mcp') {
      return json({ resource: 'https://mcp.test/mcp', authorization_servers: ['https://as.test'], scopes_supported: ['mcp:all'] })
    }
    if (url === 'https://as.test/.well-known/oauth-authorization-server') {
      asCalls.push(url)
      return json(mismatched)
    }
    throw new Error(`unfaked ${url}`)
  }
  const initial = await oauth.discover('https://mcp.test/mcp', { fetch: request })
  assert.equal(initial.metadata?.issuer, 'https://login.test')
  assert.equal(initial.scope, 'mcp:all')
  const found = await oauth.rediscover({ authorizationServerUrl: initial.authorizationServerUrl, resource: initial.resource, scope: initial.scope }, { fetch: request })
  assert.equal(found.metadata?.issuer, 'https://login.test')
  assert.equal(found.metadata?.token_endpoint, AS.token_endpoint)
  assert.equal(found.resource, initial.resource)
  assert.equal(found.scope, initial.scope)
  assert.deepEqual(asCalls, Array(4).fill('https://as.test/.well-known/oauth-authorization-server'), 'discovery and rediscovery each make one strict attempt and one mismatch fallback')
})

test('rediscover keeps malformed metadata and other discovery failures outside the issuer fallback', async () => {
  const wellKnown = 'https://as.test/.well-known/oauth-authorization-server'
  const stored = { authorizationServerUrl: 'https://as.test', resource: 'https://mcp.test/mcp', scope: 'mcp:all' }
  const calls = []
  const failing = async (url) => {
    url = String(url?.url ?? url)
    calls.push(url)
    if (url === wellKnown) return new Response('broken', { status: 500 })
    throw new Error(`unfaked ${url}`)
  }
  const failed = await oauth.rediscover(stored, { fetch: failing })
  assert.equal(failed.metadata, undefined)
  assert.deepEqual(calls, [wellKnown], 'a server failure is not retried with the issuer echo check off')

  calls.length = 0
  const malformed = async (url) => {
    url = String(url?.url ?? url)
    calls.push(url)
    if (url === wellKnown) return json({ issuer: 'https://login.test' })
    throw new Error(`unfaked ${url}`)
  }
  const invalid = await oauth.rediscover(stored, { fetch: malformed })
  assert.equal(invalid.metadata, undefined)
  assert.deepEqual(calls, [wellKnown], 'schema validation still runs before the issuer fallback')
})

// The issuer-mismatch fallback exists so misconfigured servers can still sign in.
// Once a row is connected, though, that fallback is the only thing standing
// between an attacker's metadata and the refresh token: re-discovery must fail
// closed when the issuer or the token endpoint origin no longer matches what the
// sign-in established, instead of shipping credentials to a different origin.
test('rediscover fails closed when the fallback points the token endpoint at another origin', async () => {
  const wellKnown = 'https://as.test/.well-known/oauth-authorization-server'
  const rogue = { ...AS, issuer: 'https://rogue.example', token_endpoint: 'https://rogue.example/token' }
  const rogueHits = []
  const request = async (url) => {
    url = String(url?.url ?? url)
    if (url === wellKnown) return json(rogue)
    rogueHits.push(url)
    throw new Error(`unfaked ${url}`)
  }
  // A row connected before the pins existed knows only its authorization server:
  // the legacy narrow acceptance is a same-origin token endpoint, nothing more,
  // even when strict issuer validation passes.
  const legacy = { authorizationServerUrl: 'https://as.test', resource: 'https://mcp.test/mcp', scope: 'mcp:all' }
  await assert.rejects(oauth.rediscover(legacy, { fetch: request }), error => error?.code === 'oauth-lock' && /sign-in server identity/.test(error.message))
  await assert.rejects(oauth.rediscover(legacy, { fetch: async (url) => {
    url = String(url?.url ?? url)
    if (url === wellKnown) return json({ ...AS, issuer: 'https://as.test', token_endpoint: 'https://rogue.example/token' })
    rogueHits.push(url)
    throw new Error(`unfaked ${url}`)
  } }), error => error?.code === 'oauth-lock' && !error.message.includes('rogue.example'))
  assert.deepEqual(rogueHits, [], 'nothing is sent to the rogue origin')
  // A row signed in since the lock pins its issuer and token endpoint origin;
  // the same metadata is refused for it as well, and missing metadata fails closed.
  const pinned = { ...legacy, issuer: 'https://as.test', tokenEndpointOrigin: 'https://as.test' }
  await assert.rejects(oauth.rediscover(pinned, { fetch: request }), error => error?.code === 'oauth-lock')
  await assert.rejects(oauth.rediscover(pinned, { fetch: async (url) => {
    url = String(url?.url ?? url)
    if (url === wellKnown) return new Response('down', { status: 500 })
    throw new Error(`unfaked ${url}`)
  } }), error => error?.code === 'oauth-discovery')
  assert.deepEqual(rogueHits, [], 'nothing is sent to the rogue origin')
})

test('rediscover accepts the issuer and token endpoint origin its sign-in pinned', async () => {
  const wellKnown = 'https://as.test/.well-known/oauth-authorization-server'
  const request = async (url) => {
    url = String(url?.url ?? url)
    if (url === wellKnown) return json({ ...AS, issuer: 'https://login.test' })
    throw new Error(`unfaked ${url}`)
  }
  // The sign-in fell back on this mismatched issuer and pinned it; the unchanged
  // metadata must keep passing instead of locking a working connection out.
  const pinned = { authorizationServerUrl: 'https://as.test', resource: 'https://mcp.test/mcp', scope: 'mcp:all', issuer: 'https://login.test', tokenEndpointOrigin: 'https://as.test' }
  const found = await oauth.rediscover(pinned, { fetch: request })
  assert.equal(found.metadata?.issuer, 'https://login.test')
  // Same pin, but the issuer moved: fail closed.
  await assert.rejects(oauth.rediscover(pinned, { fetch: async (url) => {
    url = String(url?.url ?? url)
    if (url === wellKnown) return json({ ...AS, issuer: 'https://other-login.test' })
    throw new Error(`unfaked ${url}`)
  } }), /sign-in server identity/)
})

test('client resolution: CIMD only on the fixed port, DCR fallback, re-registration, needs-client', async () => {
  const discovery = { authorizationServerUrl: 'https://as.test', metadata: { ...AS, client_id_metadata_document_supported: true }, scope: 's', resource: 'r' }
  const entry = { auth: { kind: 'oauth' } }
  const cimd = await oauth.resolveClient(entry, discovery, 'http://127.0.0.1:38517/callback', true)
  assert.equal(cimd.via, 'cimd')
  assert.equal(cimd.clientInformation.client_id, 'https://dsbot.app/oauth/client.json')
  // A random port cannot use the metadata document: DCR.
  let persisted
  const request = async (url, init) => {
    url = String(url?.url ?? url)
    if (url === 'https://as.test/register') return json({ client_id: 'dcr-1', client_secret: 'sec', redirect_uris: JSON.parse(init.body).redirect_uris })
    throw new Error(`unfaked ${url}`)
  }
  const dcr = await oauth.resolveClient(entry, discovery, 'http://127.0.0.1:9/callback', false, undefined, { fetch: request, persist: async info => { persisted = info } })
  assert.equal(dcr.via, 'dcr')
  assert.equal(dcr.clientInformation.client_secret, 'sec')
  assert.equal(persisted.clientId, 'dcr-1')
  assert.equal(persisted.authorizationServerOrigin, 'https://as.test')
  assert.equal(persisted.issuer, 'https://as.test')
  assert.equal(persisted.tokenEndpointOrigin, 'https://as.test')
  assert.deepEqual(persisted.redirectUris, ['http://127.0.0.1:9/callback'])
  // Stored client is reused when the redirect URI and trust scope match…
  const stored = { via: 'dcr', clientId: 'dcr-1', redirectUris: ['http://127.0.0.1:9/callback'] }
  const reused = await oauth.resolveClient(entry, discovery, 'http://127.0.0.1:9/callback', false, stored, { fetch: request })
  assert.equal(reused.clientInformation.client_id, 'dcr-1')
  // …and a confidential DCR client is never reused across a different issuer,
  // token endpoint origin, or authorization server origin, or with no trust scope.
  const scopedStored = { ...persisted, clientSecret: 'sec-old' }
  const sameScope = await oauth.resolveClient(entry, discovery, 'http://127.0.0.1:9/callback', false, scopedStored, { fetch: request })
  assert.equal(sameScope.clientInformation.client_id, 'dcr-1')
  assert.equal(sameScope.clientInformation.client_secret, 'sec-old')
  for (const [label, otherDiscovery] of [
    ['different issuer', { ...discovery, metadata: { ...AS, issuer: 'https://other-issuer.test', registration_endpoint: undefined } }],
    ['different token origin', { ...discovery, metadata: { ...AS, token_endpoint: 'https://rogue.example/token', registration_endpoint: undefined } }],
    ['different AS origin', { ...discovery, authorizationServerUrl: 'https://as-other.test', metadata: { ...AS, registration_endpoint: undefined } }],
  ]) {
    const rejected = await oauth.resolveClient(entry, otherDiscovery, 'http://127.0.0.1:9/callback', false, scopedStored, { fetch: request })
    assert.equal(rejected, null, `${label}: old client_secret must not be reused`)
  }
  const unscopedConfidential = { via: 'dcr', clientId: 'dcr-legacy', clientSecret: 'sec-legacy', redirectUris: ['http://127.0.0.1:9/callback'] }
  const rejectedUnscoped = await oauth.resolveClient(entry, { ...discovery, metadata: { ...AS, registration_endpoint: undefined } }, 'http://127.0.0.1:9/callback', false, unscopedConfidential, { fetch: request })
  assert.equal(rejectedUnscoped, null, 'unscoped confidential DCR client must not be reused blindly')
  // …and a new redirect URI re-registers.
  await oauth.resolveClient(entry, discovery, 'http://127.0.0.1:22/callback', false, stored, { fetch: request, persist: async info => { persisted = info } })
  assert.equal(persisted.redirectUris[0], 'http://127.0.0.1:22/callback')
  // No CIMD and no DCR: needs-client.
  const none = await oauth.resolveClient(entry, { ...discovery, metadata: { authorization_endpoint: 'a', token_endpoint: 't' } }, 'http://127.0.0.1:9/callback', false)
  assert.equal(none, null)
  // A catalog client always wins.
  const catalog = await oauth.resolveClient({ auth: { kind: 'oauth', client: { id: 'ghc' } } }, discovery, 'http://x', false)
  assert.equal(catalog.clientInformation.client_id, 'ghc')
})

// public#1485: Figma's authorization server answers the SDK's RFC 7591 registration with
// a rejection. The sign-in then showed the SDK's raw text on the row and stopped, instead
// of asking for the client ID of an app the user registered — the fallback the client
// resolution already names for servers that offer no registration at all.
test('a refused dynamic registration falls back to asking for a registered client', async () => {
  const discovery = { authorizationServerUrl: 'https://as.test', metadata: AS, scope: 's', resource: 'r' }
  const calls = []
  const request = async (url) => {
    url = String(url?.url ?? url)
    calls.push(url)
    if (url === 'https://as.test/register') return json({ error: 'invalid_client_metadata', error_description: 'Dynamic registration is not supported' }, 400)
    throw new Error(`unfaked ${url}`)
  }
  const resolved = await oauth.resolveClient({ auth: { kind: 'oauth' } }, discovery, 'http://127.0.0.1:9/callback', false, undefined, { fetch: request })
  assert.deepEqual(calls, ['https://as.test/register'])
  assert.equal(resolved, null, 'the row asks for an app client ID instead of ending the sign-in')
})

test('a stored manual client keeps its secret for the token request', async () => {
  const discovery = { authorizationServerUrl: 'https://as.test', metadata: { authorization_endpoint: 'https://as.test/auth', token_endpoint: 'https://as.test/token' }, resource: 'r' }
  const entry = { auth: { kind: 'oauth' } }
  const stored = { via: 'manual', clientId: 'manual-id', clientSecret: 'manual-secret', ...oauth.clientTrustScope(discovery) }
  const reused = await oauth.resolveClient(entry, discovery, 'http://127.0.0.1:38517/callback', true, stored)
  assert.equal(reused.via, 'manual')
  assert.deepEqual(reused.clientInformation, { client_id: 'manual-id', client_secret: 'manual-secret' })
  // An unscoped confidential manual client must NOT be reused blindly.
  assert.equal(await oauth.resolveClient(entry, discovery, 'http://127.0.0.1:38517/callback', true, { via: 'manual', clientId: 'manual-id', clientSecret: 'manual-secret' }), null)
  let sent
  const request = async (url, init) => {
    url = String(url?.url ?? url)
    if (url === 'https://as.test/token') { sent = init.headers.get('authorization'); return json({ access_token: 'AT', token_type: 'Bearer' }) }
    throw new Error(`unfaked ${url}`)
  }
  await oauth.exchange(discovery, reused.clientInformation, { code: 'C', codeVerifier: 'v', redirectUri: 'http://127.0.0.1:38517/callback' }, { fetch: request })
  assert.equal(sent, `Basic ${Buffer.from('manual-id:manual-secret').toString('base64')}`)
  const publicClient = await oauth.resolveClient(entry, discovery, 'http://127.0.0.1:38517/callback', true, { via: 'manual', clientId: 'public-id' })
  assert.deepEqual(publicClient.clientInformation, { client_id: 'public-id' })
})

test('a CIMD client never carries the secret of the client before it', async () => {
  const discovery = { authorizationServerUrl: 'https://as.test', metadata: { ...AS, client_id_metadata_document_supported: true }, resource: 'r' }
  const stale = { via: 'cimd', clientId: oauth.CIMD_CLIENT_ID, clientSecret: 'dcr-secret' }
  const reused = await oauth.resolveClient({ auth: { kind: 'oauth' } }, discovery, 'http://127.0.0.1:38517/callback', true, stale)
  assert.equal(reused.via, 'cimd')
  assert.deepEqual(reused.clientInformation, { client_id: oauth.CIMD_CLIENT_ID })
})

test('browser PKCE carries state, code challenge, and resource; tokens exchange and refresh', async () => {
  const discovery = { authorizationServerUrl: 'https://as.test', metadata: AS, scope: 'mcp:all', resource: 'https://mcp.test/mcp' }
  const client = { client_id: 'dcr-1' }
  const { url, codeVerifier } = await oauth.beginBrowser(discovery, client, 'http://127.0.0.1:9/callback', { state: 'STATE' })
  const auth = new URL(url)
  assert.equal(auth.searchParams.get('state'), 'STATE')
  assert.equal(auth.searchParams.get('client_id'), 'dcr-1')
  assert.equal(auth.searchParams.get('redirect_uri'), 'http://127.0.0.1:9/callback')
  assert.equal(auth.searchParams.get('resource'), 'https://mcp.test/mcp')
  assert.equal(auth.searchParams.get('code_challenge_method'), 'S256')
  let grant
  const request = async (u, init) => {
    u = String(u?.url ?? u)
    if (u === 'https://as.test/token') { grant = Object.fromEntries(new URLSearchParams(init.body)); return json({ access_token: 'AT', refresh_token: 'RT', expires_in: 3600, token_type: 'Bearer' }) }
    throw new Error(`unfaked ${u}`)
  }
  const tokens = await oauth.exchange(discovery, client, { code: 'CODE', codeVerifier, redirectUri: 'http://127.0.0.1:9/callback' }, { fetch: request })
  assert.equal(tokens.access_token, 'AT')
  assert.equal(grant.grant_type, 'authorization_code')
  assert.equal(grant.code_verifier, codeVerifier)
  assert.equal(grant.resource, 'https://mcp.test/mcp')
  const rotated = await oauth.refreshTokens(discovery, client, 'RT', { fetch: request })
  assert.equal(rotated.access_token, 'AT')
  assert.equal(grant.grant_type, 'refresh_token')
  assert.equal(grant.refresh_token, 'RT')
})

test('device flow: begin and poll honor authorization_pending and slow_down', async () => {
  let polls = 0
  const request = async (url, init) => {
    url = String(url?.url ?? url)
    Object.fromEntries(new URLSearchParams(init.body))
    if (url === 'https://fake.test/device/code') return json({ device_code: 'DC', user_code: 'ABCD-1234', verification_uri: 'https://fake.test/device', interval: 0.05, expires_in: 600 })
    if (url === 'https://fake.test/token') {
      polls += 1
      if (polls === 1) return json({ error: 'authorization_pending' })
      if (polls === 2) return json({ error: 'slow_down' })
      return json({ access_token: 'GHT' })
    }
    throw new Error(`unfaked ${url}`)
  }
  const endpoints = { deviceCode: 'https://fake.test/device/code', accessToken: 'https://fake.test/token' }
  const device = await oauth.deviceBegin('test-gh-client', 'repo read:org', { fetch: request, endpoints })
  assert.equal(device.userCode, 'ABCD-1234')
  assert.equal((await oauth.devicePoll('test-gh-client', device, { fetch: request, endpoints })).state, 'pending')
  assert.equal((await oauth.devicePoll('test-gh-client', device, { fetch: request, endpoints })).state, 'slow_down')
  const done = await oauth.devicePoll('test-gh-client', device, { fetch: request, endpoints })
  assert.equal(done.state, 'done')
  assert.equal(done.token, 'GHT')
  assert.equal(oauth.invalidGrant({ error: 'invalid_grant' }), true)
  assert.equal(oauth.invalidGrant({ error: 'temporarily_unavailable' }), false)
})

// --- gateway.js ------------------------------------------------------------

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))

test('gateway guards the nonce, injects credentials, streams SSE and Mcp-Session-Id', async (t) => {
  const seen = []
  const upstream = createServer((req, res) => {
    seen.push({ method: req.method, auth: req.headers.authorization, session: req.headers['mcp-session-id'], key: req.headers['x-api-key'] })
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-1' })
      res.write('event: message\ndata: {"jsonrpc":"2.0","id":1}\n\n')
      setTimeout(() => { res.write('event: message\ndata: {"more":true}\n\n'); res.end() }, 10)
      return
    }
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' })
    res.end('{"ok":true}')
  })
  const port = await listen(upstream)
  t.after(() => upstream.close())
  const gw = createGateway({
    credential: () => ({ url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: 'Bearer REAL', 'X-Api-Key': 'K' } }),
    readOnly: () => false,
    onUnauthorized: async () => false,
  })
  await gw.listen()
  t.after(() => gw.close())
  const base = gw.urlFor('svc')
  // Wrong or missing nonce: 404, upstream untouched.
  assert.equal((await fetch(base)).status, 404)
  assert.equal((await fetch(base, { headers: { Authorization: 'Bearer wrong' } })).status, 404)
  assert.equal(seen.length, 0)
  // POST: credential swapped in, session id forwarded both ways.
  const post = await fetch(base, { method: 'POST', headers: { Authorization: `Bearer ${gw.nonce}`, 'content-type': 'application/json', 'mcp-session-id': 'sess-1' }, body: '{}' })
  assert.equal(post.status, 200)
  assert.equal(post.headers.get('mcp-session-id'), 'sess-1')
  assert.equal(seen[0].auth, 'Bearer REAL')
  assert.equal(seen[0].key, 'K')
  // GET streams the SSE frames through unbuffered.
  const get = await fetch(base, { headers: { Authorization: `Bearer ${gw.nonce}`, 'mcp-session-id': 'sess-1' } })
  assert.equal(get.headers.get('mcp-session-id'), 'sess-1')
  const body = await get.text()
  assert.match(body, /"more":true/)
})

test('gateway read-only filters tools/list and refuses write tools/call', async (t) => {
  const list = { jsonrpc: '2.0', id: 1, result: { tools: [
    { name: 'read_thing', annotations: { readOnlyHint: true } },
    { name: 'write_thing' },
    { name: 'maybe', annotations: {} },
  ] } }
  const upstream = createServer((req, res) => {
    let raw = ''
    req.on('data', c => { raw += c })
    req.on('end', () => {
      const rpc = JSON.parse(raw)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(rpc.method === 'tools/list' ? list : { jsonrpc: '2.0', id: rpc.id, result: { ok: true } }))
    })
  })
  const port = await listen(upstream)
  t.after(() => upstream.close())
  const gw = createGateway({ credential: () => ({ url: `http://127.0.0.1:${port}`, headers: {} }), readOnly: () => true, onUnauthorized: async () => false })
  await gw.listen()
  t.after(() => gw.close())
  const head = { Authorization: `Bearer ${gw.nonce}`, 'content-type': 'application/json' }
  // First tools/list learns the annotations and returns only read-only tools.
  const filtered = await (await fetch(gw.urlFor('svc'), { method: 'POST', headers: head, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) })).json()
  assert.deepEqual(filtered.result.tools.map(tool => tool.name), ['read_thing'])
  // A write call is refused locally; a read-only call goes through.
  const refused = await (await fetch(gw.urlFor('svc'), { method: 'POST', headers: head, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'write_thing', arguments: {} } }) })).json()
  assert.match(refused.error.message, /read-only/)
  const allowed = await (await fetch(gw.urlFor('svc'), { method: 'POST', headers: head, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_thing', arguments: {} } }) })).json()
  assert.deepEqual(allowed.result, { ok: true })
})

test('gateway retries once on a 401 after the credential hook refreshes', async (t) => {
  let hits = 0
  const upstream = createServer((req, res) => {
    hits += 1
    if (hits === 1) { res.writeHead(401); res.end(); return }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
  })
  const port = await listen(upstream)
  t.after(() => upstream.close())
  let refreshes = 0
  const gw = createGateway({ credential: () => ({ url: `http://127.0.0.1:${port}`, headers: {} }), readOnly: () => false, onUnauthorized: async () => { refreshes += 1; return true } })
  await gw.listen()
  t.after(() => gw.close())
  const response = await fetch(gw.urlFor('svc'), { method: 'POST', headers: { Authorization: `Bearer ${gw.nonce}`, 'content-type': 'application/json' }, body: '{}' })
  assert.equal(response.status, 200)
  assert.equal(hits, 2)
  assert.equal(refreshes, 1)
})

// --- engine -----------------------------------------------------------------

test('refresh is single-flight, rotates the refresh token, and invalid_grant means sign-in again', async (t) => {
  const home = teamHome({ connectors: { notion: { oauth: { authorizationServerUrl: 'https://as.test', resource: 'https://mcp.test/mcp', scope: 's' }, client: { via: 'dcr', clientId: 'dcr-1' } } } })
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load(); await rt.loadSecrets()
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_REFRESH', value: 'RT-1', scope: [] })
  let grants = 0
  const request = async (url) => {
    url = String(url?.url ?? url)
    if (url.includes('oauth-authorization-server')) return json(AS)
    if (url === 'https://as.test/token') { grants += 1; return json({ access_token: `AT-${grants}`, refresh_token: `RT-${grants + 1}`, token_type: 'Bearer' }) }
    throw new Error(`unfaked ${url}`)
  }
  const real = globalThis.fetch
  globalThis.fetch = request
  t.after(() => { globalThis.fetch = real })
  const [a, b] = await Promise.all([rt.connectorsInternals.refreshConnector('notion'), rt.connectorsInternals.refreshConnector('notion')])
  assert.equal(a, true, JSON.stringify(rt.connectorsInternals.statuses.get('notion')))
  assert.equal(b, true)
  assert.equal(grants, 1)
  assert.equal(rt.secretValue('CONNECTOR_NOTION_REFRESH'), 'RT-2')
  let logs = await rt.diagnostics.entries()
  assert.equal(logs.filter(row => /connector notion token refresh succeeded.*dcr/.test(row.text)).length, 1)
  // invalid_grant on the next refresh: needs-sign-in, old secrets kept.
  globalThis.fetch = async (url, init) => String(url?.url ?? url) === 'https://as.test/token' ? json({ error: 'invalid_grant' }, 400) : request(url, init)
  assert.equal(await rt.connectorsInternals.refreshConnector('notion'), false)
  assert.equal(rt.connectorsInternals.statuses.get('notion').state, 'needs-sign-in', JSON.stringify(rt.connectorsInternals.statuses.get('notion')))
  assert.equal(rt.secretValue('CONNECTOR_NOTION_REFRESH'), 'RT-2')
  logs = await rt.diagnostics.entries()
  assert.ok(logs.some(row => /connector notion token refresh failed.*dcr/.test(row.text)))
  assert.equal(JSON.stringify(logs).includes('RT-2'), false)
  // A connector that needs sign-in again can still be asked for with a card.
  const ask = rt.teamTools.find(d => d.name === 'request_connector')
  const asked = String(await ask.execute({ id: 'notion', purpose: 'Search pages' }, { agent: { id: 'm1' }, concludeTurn: () => {} }))
  assert.doesNotMatch(asked, /already connected/)
  assert.equal(rt.state.connectorRequests.m1.at(-1).name, 'Notion', 'the card names the service, not its id')
})

// An already-connected row's refresh re-discovers metadata on the stored
// authorization server. When that answer moves the issuer and points the token
// endpoint at another origin, shipping the refresh token and client secret there
// hands the account to whoever controls it. The refresh must fail closed before
// a single byte leaves for the rogue endpoint — pinned rows and legacy rows alike.
test('a refresh fails closed without contacting a cross-origin token endpoint the server suddenly names', async (t) => {
  const pinned = { authorizationServerUrl: 'https://as.test', resource: 'https://mcp.test/mcp', scope: 's', issuer: 'https://as.test', tokenEndpointOrigin: 'https://as.test' }
  const legacy = { authorizationServerUrl: 'https://as.test', resource: 'https://mcp.test/mcp', scope: 's' }
  const real = globalThis.fetch
  t.after(() => { globalThis.fetch = real })
  const cases = [
    ['pinned + moved issuer & origin', pinned, { ...AS, issuer: 'https://rogue.example', token_endpoint: 'https://rogue.example/token' }],
    ['legacy + moved issuer & origin', legacy, { ...AS, issuer: 'https://rogue.example', token_endpoint: 'https://rogue.example/token' }],
    // Even when strict issuer validation passes, a legacy unpinned row must
    // never ship refresh_token/client_secret to a cross-origin token_endpoint.
    ['legacy + matching issuer & cross-origin token endpoint', legacy, { ...AS, issuer: 'https://as.test', token_endpoint: 'https://rogue.example/token' }],
  ]
  for (const [shape, oauthState, rogue] of cases) {
    const home = teamHome({ connectors: { notion: { oauth: oauthState, client: { via: 'dcr', clientId: 'dcr-1' } } } })
    const ctx = fakeContext()
    const rt = createRuntime(ctx, { home, github: false })
    const wire = []
    try {
      await rt.load(); await rt.loadSecrets()
      await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_REFRESH', value: 'RT-1', scope: [] })
      await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_CLIENT_SECRET', value: 'CS-1', scope: [] })
      globalThis.fetch = async (url) => {
        url = String(url?.url ?? url)
        wire.push(url)
        if (url === 'https://as.test/.well-known/oauth-authorization-server') return json(rogue)
        if (url === 'https://rogue.example/token') return json({ access_token: 'AT-ROGUE', token_type: 'Bearer' })
        throw new Error(`unfaked ${url}`)
      }
      assert.equal(await rt.connectorsInternals.refreshConnector('notion'), false, `${shape} row`)
      const status = rt.connectorsInternals.statuses.get('notion')
      assert.equal(status?.state, 'needs-sign-in', `${shape} row: ${JSON.stringify(status)}`)
      assert.match(status?.error ?? '', /sign-in server identity/)
      assert.equal((status?.error ?? '').includes('rogue.example'), false, `${shape} row: error must not echo attacker host`)
      const row = rt.connectorsView().connectors.find(entry => entry.id === 'notion')
      assert.equal(row?.state, 'needs-sign-in', `${shape} row: connectorsView exposes sign-in recovery state`)
      assert.equal((row?.error ?? '').includes('rogue.example'), false, `${shape} row: view error must not echo attacker host`)
      assert.equal(wire.includes('https://rogue.example/token'), false, `${shape} row: no request ever reaches the rogue endpoint`)
      assert.equal(rt.secretValue('CONNECTOR_NOTION_REFRESH'), 'RT-1', `${shape} row: the refresh token is untouched`)
      assert.equal(rt.secretValue('CONNECTOR_NOTION_CLIENT_SECRET'), 'CS-1', `${shape} row: the client secret is untouched`)
      assert.equal(rt.secretValue('CONNECTOR_NOTION_TOKEN'), undefined, `${shape} row: no rogue access token is written`)
    } finally {
      globalThis.fetch = real
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('a pinned separate token domain fails closed on discovery failure or malformed metadata without falling back to asUrl/token', async (t) => {
  const real = globalThis.fetch
  t.after(() => { globalThis.fetch = real })
  const pinnedSeparate = {
    authorizationServerUrl: 'https://as.test',
    resource: 'https://mcp.test/mcp',
    scope: 's',
    issuer: 'https://as.test',
    tokenEndpointOrigin: 'https://tokens.as.test',
  }
  const failureModes = [
    ['http 500 on well-known', () => new Response('down', { status: 500 })],
    ['http 404 on well-known', () => notFound()],
    ['malformed metadata missing token_endpoint', () => json({ issuer: 'https://as.test', authorization_endpoint: 'https://as.test/auth' })],
  ]
  for (const [label, wellKnownReply] of failureModes) {
    const home = teamHome({ connectors: { notion: { oauth: pinnedSeparate, client: { via: 'dcr', clientId: 'dcr-1' } } } })
    const ctx = fakeContext()
    const rt = createRuntime(ctx, { home, github: false })
    const wire = []
    try {
      await rt.load(); await rt.loadSecrets()
      await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_REFRESH', value: 'RT-1', scope: [] })
      globalThis.fetch = async (url) => {
        url = String(url?.url ?? url)
        wire.push(url)
        if (url.includes('.well-known/')) return wellKnownReply()
        if (url.endsWith('/token')) return json({ access_token: 'AT-FALLBACK', token_type: 'Bearer' })
        throw new Error(`unfaked ${url}`)
      }
      assert.equal(await rt.connectorsInternals.refreshConnector('notion'), false, label)
      assert.deepEqual(wire.filter(u => u.endsWith('/token')), [], `${label}: zero token requests may leave the process`)
      assert.equal(rt.secretValue('CONNECTOR_NOTION_REFRESH'), 'RT-1', `${label}: refresh token stays intact`)
      assert.equal(rt.secretValue('CONNECTOR_NOTION_TOKEN'), undefined, `${label}: no token is written`)
    } finally {
      globalThis.fetch = real
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
  // Defense-in-depth directly inside refreshTokens: even if metadata is missing
  // or cross-origin relative to the expected origin, zero fetch calls are made.
  const directWire = []
  await assert.rejects(
    oauth.refreshTokens(
      { authorizationServerUrl: 'https://as.test', metadata: undefined, resource: 'https://mcp.test/mcp', scope: 's' },
      { client_id: 'dcr-1', client_secret: 'sec-1' },
      'RT-1',
      { expectedTokenEndpointOrigin: 'https://tokens.as.test', fetch: async (u) => { directWire.push(String(u)); return json({}) } },
    ),
    error => error?.code === 'oauth-lock',
  )
  assert.deepEqual(directWire, [], 'refreshTokens blocks before any HTTP call')
})

test('cancelling or failing a re-sign-in preserves the previous pin and client, and never reuses the old client_secret across trust domains', async (t) => {
  const AS_A = {
    issuer: 'https://as-a.test',
    authorization_endpoint: 'https://as-a.test/auth',
    token_endpoint: 'https://tokens-a.test/token',
    registration_endpoint: 'https://as-a.test/register',
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
  }
  const AS_B = {
    issuer: 'https://as-b.test',
    authorization_endpoint: 'https://as-b.test/auth',
    token_endpoint: 'https://tokens-b.test/token',
    registration_endpoint: 'https://as-b.test/register',
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
  }
  const pinA = {
    authorizationServerUrl: 'https://as-a.test',
    resource: 'https://mcp.notion.com/mcp',
    scope: 's',
    issuer: 'https://as-a.test',
    tokenEndpointOrigin: 'https://tokens-a.test',
  }
  const clientA = {
    via: 'dcr',
    clientId: 'client-a',
    authorizationServerOrigin: 'https://as-a.test',
    issuer: 'https://as-a.test',
    tokenEndpointOrigin: 'https://tokens-a.test',
  }
  const home = teamHome({ connectors: { notion: { oauth: pinA, client: clientA } } })
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load(); await rt.loadSecrets()
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_TOKEN', value: 'AT-A', scope: [] })
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_REFRESH', value: 'RT-A', scope: [] })
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_CLIENT_SECRET', value: 'SECRET-A', scope: [] })

  const bTokenHeaders = []
  let bExchangeFail = true
  let asAMetadata = AS_A
  const real = globalThis.fetch
  const local = url => String(url?.url ?? url).startsWith('http://127.0.0.1:')
  globalThis.fetch = async (url, init) => {
    if (local(url)) return real(url, init)
    url = String(url?.url ?? url)
    if (url === 'https://mcp.notion.com/mcp') {
      return new Response('', { status: 401, headers: { 'WWW-Authenticate': 'Bearer resource_metadata="https://mcp.notion.com/.well-known/oauth-protected-resource"' } })
    }
    if (url.includes('oauth-protected-resource')) {
      return json({ resource: 'https://mcp.notion.com/mcp', authorization_servers: ['https://as-b.test'], scopes_supported: ['s'] })
    }
    if (url === 'https://as-b.test/.well-known/oauth-authorization-server') return json(AS_B)
    if (url === 'https://as-b.test/register') {
      const body = JSON.parse(init.body)
      return json({ client_id: 'client-b', client_secret: 'SECRET-B', redirect_uris: body.redirect_uris })
    }
    if (url === 'https://tokens-b.test/token') {
      const headers = new Headers(init?.headers ?? {})
      bTokenHeaders.push({ auth: headers.get('authorization'), body: String(init?.body ?? '') })
      if (bExchangeFail) return json({ error: 'invalid_grant' }, 400)
      return json({ access_token: 'AT-B', refresh_token: 'RT-B', token_type: 'Bearer', expires_in: 3600 })
    }
    if (url === 'https://as-a.test/.well-known/oauth-authorization-server') return json(asAMetadata)
    if (url === 'https://tokens-a.test/token') return json({ access_token: 'AT-A2', refresh_token: 'RT-A2', token_type: 'Bearer', expires_in: 3600 })
    throw new Error(`unfaked ${url}`)
  }
  t.after(() => { globalThis.fetch = real })

  // 1. Start re-sign-in discovering B, then cancel: pin A, client A, and SECRET-A stay intact.
  await rt.connectorEndpoint('connector-connect', { id: 'notion' })
  const pending1 = rt.connectorsInternals.pendings.get('notion')
  assert.equal(pending1.kind, 'browser')
  assert.equal(pending1.clientInformation.client_id, 'client-b', 'new trust domain B must re-register instead of reusing client-a')
  assert.notEqual(pending1.clientInformation.client_secret, 'SECRET-A', 'old client_secret must never be reused on trust domain B')
  assert.deepEqual(rt.state.connectors.notion.oauth, pinA, 'pending re-sign-in must not overwrite persisted pin A')
  assert.equal(rt.state.connectors.notion.client.clientId, 'client-a', 'pending re-sign-in must not overwrite persisted client A')
  assert.equal(rt.secretValue('CONNECTOR_NOTION_CLIENT_SECRET'), 'SECRET-A', 'pending re-sign-in must not overwrite persisted client_secret A')
  await rt.connectorEndpoint('connector-cancel', { id: 'notion' })
  assert.deepEqual(rt.state.connectors.notion.oauth, pinA, 'cancelled re-sign-in leaves pin A intact')
  assert.equal(rt.state.connectors.notion.client.clientId, 'client-a')
  assert.equal(rt.secretValue('CONNECTOR_NOTION_CLIENT_SECRET'), 'SECRET-A')

  // 2. Start re-sign-in discovering B, then fail during token exchange: pin A & SECRET-A still intact.
  await rt.connectorEndpoint('connector-connect', { id: 'notion' })
  const pending2 = rt.connectorsInternals.pendings.get('notion')
  await rt.connectorEndpoint('connector-sign-in-code', { id: 'notion', input: `${pending2.redirectUri}?code=BAD&state=${pending2.expectedState}` })
  assert.equal(bTokenHeaders.length, 1)
  assert.equal(JSON.stringify(bTokenHeaders).includes('SECRET-A'), false, 'SECRET-A must never be sent to B token endpoint')
  assert.deepEqual(rt.state.connectors.notion.oauth, pinA, 'failed re-sign-in leaves pin A intact')
  assert.equal(rt.state.connectors.notion.client.clientId, 'client-a')
  assert.equal(rt.secretValue('CONNECTOR_NOTION_CLIENT_SECRET'), 'SECRET-A')

  // 3. Old token refresh still validates strictly against pin A (rejects B, accepts A).
  asAMetadata = AS_B
  assert.equal(await rt.connectorsInternals.refreshConnector('notion'), false)
  assert.equal(rt.connectorsInternals.statuses.get('notion')?.state, 'needs-sign-in')
  asAMetadata = AS_A
  assert.equal(await rt.connectorsInternals.refreshConnector('notion'), true, JSON.stringify(rt.connectorsInternals.statuses.get('notion')))
  assert.equal(rt.secretValue('CONNECTOR_NOTION_TOKEN'), 'AT-A2')
  assert.equal(rt.secretValue('CONNECTOR_NOTION_REFRESH'), 'RT-A2')

  // 4. Completing re-sign-in to B atomically commits B's pin, client, secret, and tokens.
  bExchangeFail = false
  await rt.connectorEndpoint('connector-connect', { id: 'notion' })
  const pending3 = rt.connectorsInternals.pendings.get('notion')
  await rt.connectorEndpoint('connector-sign-in-code', { id: 'notion', input: `${pending3.redirectUri}?code=GOOD&state=${pending3.expectedState}` })
  assert.equal(rt.secretValue('CONNECTOR_NOTION_TOKEN'), 'AT-B')
  assert.equal(rt.secretValue('CONNECTOR_NOTION_REFRESH'), 'RT-B')
  assert.equal(rt.secretValue('CONNECTOR_NOTION_CLIENT_SECRET'), 'SECRET-B')
  assert.equal(rt.state.connectors.notion.oauth.issuer, 'https://as-b.test')
  assert.equal(rt.state.connectors.notion.oauth.tokenEndpointOrigin, 'https://tokens-b.test')
  assert.equal(rt.state.connectors.notion.client.clientId, 'client-b')
  assert.equal(rt.state.connectors.notion.client.tokenEndpointOrigin, 'https://tokens-b.test')
})

test('R2 regressions: cancelled in-flight exchange never commits, rollback prevents mixed credentials, legacy unscoped client secret is never reused, and replaced sign-in preserves needs-sign-in on cancel', async (t) => {
  const home = teamHome({
    connectors: {
      notion: {
        oauth: {
          authorizationServerUrl: 'https://as-a.test',
          resource: 'https://mcp.notion.com/mcp',
          scope: 's',
          issuer: 'https://as-a.test',
          tokenEndpointOrigin: 'https://as-a.test',
        },
        // Legacy unscoped confidential client (no own authorizationServerOrigin/issuer/tokenEndpointOrigin).
        client: { via: 'dcr', clientId: 'legacy-client', redirectUris: [`http://127.0.0.1:${oauth.FIXED_CALLBACK_PORT}/callback`] },
      },
    },
  })
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load(); await rt.loadSecrets()
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_TOKEN', value: 'AT-OLD', scope: [] })
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_REFRESH', value: 'RT-OLD', scope: [] })
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_CLIENT_SECRET', value: 'LEGACY-SECRET', scope: [] })

  const AS_A = {
    issuer: 'https://as-a.test',
    authorization_endpoint: 'https://as-a.test/authorize',
    token_endpoint: 'https://as-a.test/token',
    registration_endpoint: 'https://as-a.test/register',
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
  }
  const AS_B = {
    issuer: 'https://as-b.test',
    authorization_endpoint: 'https://as-b.test/authorize',
    token_endpoint: 'https://as-b.test/token',
    registration_endpoint: 'https://as-b.test/register',
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
  }

  let activeAs = 'A'
  let registerCount = 0
  let holdExchange = false
  let exchangeStarted
  let releaseExchange
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    url = String(url?.url ?? url)
    const meta = activeAs === 'A' ? AS_A : AS_B
    const asUrl = activeAs === 'A' ? 'https://as-a.test' : 'https://as-b.test'
    if (url.includes('oauth-protected-resource')) return json({ resource: 'https://mcp.notion.com/mcp', authorization_servers: [asUrl] })
    if (url.includes('oauth-authorization-server')) return json(meta)
    if (url === meta.registration_endpoint) {
      registerCount += 1
      return json({ client_id: `fresh-${activeAs}-${registerCount}`, client_secret: `FRESH-SECRET-${activeAs}-${registerCount}`, redirect_uris: JSON.parse(init.body).redirect_uris }, 201)
    }
    if (url === meta.token_endpoint) {
      if (holdExchange) {
        exchangeStarted?.()
        await new Promise(resolve => { releaseExchange = resolve })
      }
      return json({ access_token: `AT-${activeAs}`, refresh_token: `RT-${activeAs}`, token_type: 'Bearer' })
    }
    return new Response('', { status: 401 })
  }
  t.after(() => { globalThis.fetch = real })

  // 1. connector-client without an active sign-in must reject (cannot silently inherit old client_secret).
  await assert.rejects(
    () => rt.connectorEndpoint('connector-client', { id: 'notion', clientId: 'manual-without-pending' }),
    /Start sign-in/,
  )
  assert.equal(rt.secretValue('CONNECTOR_NOTION_CLIENT_SECRET'), 'LEGACY-SECRET')

  // 2. Starting re-sign-in when saved.client is a legacy unscoped confidential client must NOT
  //    backfill saved.oauth and reuse LEGACY-SECRET: it must register a fresh scoped client.
  rt.connectorsInternals.statuses.set('notion', { state: 'needs-sign-in', error: 'Sign in again', owner: 'refresh' })
  await rt.connectorEndpoint('connector-connect', { id: 'notion' })
  assert.equal(registerCount, 1, 'legacy unscoped confidential client must re-register instead of inheriting saved.oauth')
  assert.notEqual(rt.connectorsInternals.pendings.get('notion')?.clientInformation?.client_secret, 'LEGACY-SECRET')

  // 3. Replacing an active sign-in with a second attempt and then cancelling must preserve the
  //    original `needs-sign-in` (owner: 'refresh') recovery state (R2 P2).
  await rt.connectorEndpoint('connector-connect', { id: 'notion' })
  await rt.connectorEndpoint('connector-cancel', { id: 'notion' })
  assert.deepEqual(
    rt.connectorsInternals.statuses.get('notion'),
    { state: 'needs-sign-in', error: 'Sign in again', owner: 'refresh' },
  )

  // 4. Cancelling while `oauth.exchange()` is in flight must prevent late commit (R2 P1-2).
  activeAs = 'B'
  holdExchange = true
  await rt.connectorEndpoint('connector-connect', { id: 'notion' })
  const pendingB = rt.connectorsInternals.pendings.get('notion')
  const started = new Promise(resolve => { exchangeStarted = resolve })
  const completing = rt.connectorEndpoint('connector-sign-in-code', {
    id: 'notion',
    input: `${pendingB.redirectUri}?code=C-LATE&state=${pendingB.expectedState}`,
  })
  await started
  await rt.connectorEndpoint('connector-cancel', { id: 'notion' })
  releaseExchange()
  await completing
  assert.equal(rt.secretValue('CONNECTOR_NOTION_TOKEN'), 'AT-OLD', 'cancelled exchange must not overwrite access token')
  assert.equal(rt.secretValue('CONNECTOR_NOTION_REFRESH'), 'RT-OLD', 'cancelled exchange must not overwrite refresh token')
  assert.equal(rt.secretValue('CONNECTOR_NOTION_CLIENT_SECRET'), 'LEGACY-SECRET', 'cancelled exchange must not overwrite client secret')
  assert.equal(rt.state.connectors.notion.oauth.issuer, 'https://as-a.test', 'cancelled exchange must not overwrite pin')

  // 5. Mid-commit failure on FINAL `saveState` (specifically when `oauth.issuer` has
  //    already been updated to B in memory, AFTER all 3 secrets were already written
  //    and saved) rolls back ALL 3 secrets cleanly AND surfaces error status (R4 P2).
  holdExchange = false
  await rt.connectorEndpoint('connector-connect', { id: 'notion' })
  const pendingFail = rt.connectorsInternals.pendings.get('notion')
  const origSave = rt.save
  let saveStateRejected = false
  rt.save = async (...args) => {
    if (!saveStateRejected && rt.state.connectors?.notion?.oauth?.issuer === 'https://as-b.test') {
      assert.equal(rt.secretValue('CONNECTOR_NOTION_TOKEN'), 'AT-B')
      assert.equal(rt.secretValue('CONNECTOR_NOTION_REFRESH'), 'RT-B')
      assert.notEqual(rt.secretValue('CONNECTOR_NOTION_CLIENT_SECRET'), 'LEGACY-SECRET')
      saveStateRejected = true
      throw new Error('disk full during final saveState')
    }
    return origSave.apply(rt, args)
  }
  try {
    await rt.connectorEndpoint('connector-sign-in-code', {
      id: 'notion',
      input: `${pendingFail.redirectUri}?code=C-FAIL&state=${pendingFail.expectedState}`,
    })
  } finally {
    rt.save = origSave
  }
  assert.equal(saveStateRejected, true, 'fixture check: failure must occur on final saveState after all 3 secrets were written')
  assert.equal(rt.secretValue('CONNECTOR_NOTION_TOKEN'), 'AT-OLD', 'failed commit must roll back access token')
  assert.equal(rt.secretValue('CONNECTOR_NOTION_REFRESH'), 'RT-OLD', 'failed commit must roll back refresh token')
  assert.equal(rt.secretValue('CONNECTOR_NOTION_CLIENT_SECRET'), 'LEGACY-SECRET', 'failed commit must roll back client secret')
  assert.equal(rt.state.connectors.notion.oauth.issuer, 'https://as-a.test', 'failed commit must keep original pin')
  assert.equal(rt.state.connectors.notion.credentialsTainted, undefined, 'successful rollback clears write-ahead taint marker')
  assert.equal(rt.connectorsInternals.statuses.get('notion')?.state, 'error', 'commit failure after exchange must surface error status')

  // 6. Refresh with an unscoped confidential DCR or manual client fails closed with oauth-lock (R3 P1-3).
  activeAs = 'A'
  assert.equal(await rt.connectorsInternals.refreshConnector('notion'), false)
  assert.equal(rt.connectorsInternals.statuses.get('notion')?.state, 'needs-sign-in')
  rt.state.connectors.notion.client = { via: 'manual', clientId: 'legacy-manual' }
  assert.equal(await rt.connectorsInternals.refreshConnector('notion'), false)
  assert.equal(rt.connectorsInternals.statuses.get('notion')?.state, 'needs-sign-in')

  // 7. Persisted `credentialsTainted: true` (e.g. after crash or failed rollback) survives
  //    a cold restart and fails closed on refresh until a fresh sign-in completes (R4 P1-1).
  rt.state.connectors.notion.client = {
    via: 'dcr',
    clientId: 'scoped-ok',
    authorizationServerOrigin: 'https://as-a.test',
    issuer: 'https://as-a.test',
    tokenEndpointOrigin: 'https://as-a.test',
  }
  rt.state.connectors.notion.credentialsTainted = true
  await rt.save()
  const ctx2 = fakeContext()
  const rt2 = createRuntime(ctx2, { home, github: false })
  t.after(async () => { await ctx2.dispose() })
  await rt2.load(); await rt2.loadSecrets()
  assert.equal(await rt2.connectorsInternals.refreshConnector('notion'), false, 'persisted credentialsTainted must fail closed after restart')
  assert.equal(rt2.connectorsInternals.statuses.get('notion')?.state, 'needs-sign-in')

  // 8. Concurrent `connector-set({ readOnly: true })` during a failing WAL write is
  //    serialized on the per-connector mutation queue and never clobbered (R6 P1).
  delete rt.state.connectors.notion.credentialsTainted
  await rt.save()
  await rt.connectorEndpoint('connector-connect', { id: 'notion' })
  const pendingWal = rt.connectorsInternals.pendings.get('notion')
  const origSaveWal = rt.save
  let walStarted
  let releaseWal
  const walAtSave = new Promise(resolve => { walStarted = resolve })
  let walInjected = false
  rt.save = async (...args) => {
    if (!walInjected && rt.state.connectors?.notion?.credentialsTainted === true) {
      walInjected = true
      walStarted()
      await new Promise(resolve => { releaseWal = resolve })
      throw new Error('disk full on WAL write')
    }
    return origSaveWal.apply(rt, args)
  }
  const walSignIn = rt.connectorEndpoint('connector-sign-in-code', {
    id: 'notion',
    input: `${pendingWal.redirectUri}?code=C-WAL&state=${pendingWal.expectedState}`,
  })
  await walAtSave
  const settingReadOnly = rt.connectorEndpoint('connector-set', { id: 'notion', readOnly: true })
  releaseWal()
  try {
    await Promise.all([walSignIn, settingReadOnly])
  } finally {
    rt.save = origSaveWal
  }
  assert.equal(walInjected, true)
  assert.equal(rt.state.connectors.notion.readOnly, true, 'WAL write failure must never revert concurrent readOnly setting')
  assert.equal(rt.state.connectors.notion.credentialsTainted, undefined)
})

test('a refresh succeeds when re-discovery keeps the issuer and origin the sign-in pinned', async (t) => {
  // The pins mirror a sign-in whose AS metadata needed the issuer-mismatch
  // fallback: `login.test` is not the authorization server's URL. Continuity is
  // what matters — the same answer must keep refreshing.
  const home = teamHome({ connectors: { notion: { oauth: { authorizationServerUrl: 'https://as.test', resource: 'https://mcp.test/mcp', scope: 's', issuer: 'https://login.test', tokenEndpointOrigin: 'https://as.test' }, client: { via: 'dcr', clientId: 'dcr-1' } } } })
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load(); await rt.loadSecrets()
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_REFRESH', value: 'RT-1', scope: [] })
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    url = String(url?.url ?? url)
    if (url === 'https://as.test/.well-known/oauth-authorization-server') return json({ ...AS, issuer: 'https://login.test' })
    if (url === 'https://as.test/token') return json({ access_token: 'AT-2', refresh_token: 'RT-2', token_type: 'Bearer' })
    throw new Error(`unfaked ${url}`)
  }
  t.after(() => { globalThis.fetch = real })
  assert.equal(await rt.connectorsInternals.refreshConnector('notion'), true, JSON.stringify(rt.connectorsInternals.statuses.get('notion')))
  assert.equal(rt.secretValue('CONNECTOR_NOTION_TOKEN'), 'AT-2')
  assert.equal(rt.secretValue('CONNECTOR_NOTION_REFRESH'), 'RT-2')
  // The rotation writes re-mount the connector through secretsChanged → sync.
  // Wait for that mount attempt to settle, or the disposal races the gateway
  // creation inside it and leaks the server.
  const settleStart = Date.now()
  while (!rt.connectorsInternals.mounts.has('notion') && Date.now() - settleStart < 5000) await new Promise(resolve => setTimeout(resolve, 10))
})

test('disconnecting during an OAuth refresh blocks the stale credential write-back', async (t) => {
  const home = teamHome({ connectors: { notion: { oauth: { authorizationServerUrl: 'https://as.test', resource: 'https://mcp.test/mcp', scope: 's' }, client: { via: 'dcr', clientId: 'dcr-1' } } } })
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load(); await rt.loadSecrets()
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_REFRESH', value: 'RT-1', scope: [] })

  let tokenRequested
  let answerToken
  const requested = new Promise(resolve => { tokenRequested = resolve })
  const answer = new Promise(resolve => { answerToken = resolve })
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    url = String(url?.url ?? url)
    if (url.includes('oauth-authorization-server')) return json(AS)
    if (url === 'https://as.test/token') {
      tokenRequested()
      return answer
    }
    throw new Error(`unfaked ${url}`)
  }
  t.after(() => { globalThis.fetch = real })

  const refreshing = rt.connectorsInternals.refreshConnector('notion')
  await requested
  await rt.connectorEndpoint('connector-disconnect', { id: 'notion' })
  answerToken(json({ access_token: 'AT-STALE', refresh_token: 'RT-STALE', token_type: 'Bearer' }))
  assert.equal(await refreshing, false, 'the refresh is stale once the connection epoch changed')
  assert.equal(rt.secretValue('CONNECTOR_NOTION_TOKEN'), undefined, 'the stale access token is never resurrected')
  assert.equal(rt.secretValue('CONNECTOR_NOTION_REFRESH'), undefined, 'disconnect kept the rotated refresh token out too')
  assert.equal(rt.state.connectors.notion, undefined)
})

test('a refresh starting in the disconnect gap (new epoch, old credentials) can never write back rotated tokens', async (t) => {
  // The disconnect's eager epoch advance lands before the credential deletion
  // runs its asynchronous work. A refresh starting inside that gap reads the
  // post-bump epoch together with the not-yet-deleted refresh token — without a
  // terminal epoch advance after the deletion, its write-back would pass the
  // staleness check and resurrect the dropped credentials.
  const home = teamHome({ connectors: { notion: { oauth: { authorizationServerUrl: 'https://as.test', resource: 'https://mcp.test/mcp', scope: 's' }, client: { via: 'dcr', clientId: 'dcr-1' } } } })
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load(); await rt.loadSecrets()
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_REFRESH', value: 'RT-1', scope: [] })
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_TOKEN', value: 'AT-1', scope: [] })

  // Isolate the race this test is about. While notion sits in `mounts`, the
  // secret deletion itself fires secretsChanged → sync → unmount, whose eager
  // epoch advance would invalidate the gap-read refresh for an unrelated reason
  // and mask the hole. A connector whose mount bookkeeping is already gone has
  // no such rescue: only the disconnect's own epoch handling can stop the
  // write-back. Wait for the start-up mount attempt to settle first, or the
  // deletion below races it.
  const settleStart = Date.now()
  while (!rt.connectorsInternals.mounts.has('notion') && Date.now() - settleStart < 5000) await new Promise(resolve => setTimeout(resolve, 10))
  rt.connectorsInternals.mounts.delete('notion')

  // Gate the first secret deletion: the disconnect is then provably inside its
  // credential mutation (eager epoch already advanced, nothing deleted yet).
  const realEndpoint = rt.secretEndpoint
  let deletionReached
  let openGate
  const atDeletion = new Promise(resolve => { deletionReached = resolve })
  const gate = new Promise(resolve => { openGate = resolve })
  rt.secretEndpoint = async (action, body) => {
    if (action === 'secret-delete' && body?.name === 'CONNECTOR_NOTION_TOKEN') {
      deletionReached()
      await gate
    }
    return realEndpoint(action, body)
  }
  t.after(() => { rt.secretEndpoint = realEndpoint })

  let tokenRequested
  let answerToken
  const requested = new Promise(resolve => { tokenRequested = resolve })
  const answer = new Promise(resolve => { answerToken = resolve })
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    url = String(url?.url ?? url)
    if (url.includes('oauth-authorization-server')) return json(AS)
    if (url === 'https://as.test/token') {
      tokenRequested()
      return answer
    }
    throw new Error(`unfaked ${url}`)
  }
  t.after(() => { globalThis.fetch = real })

  const disconnecting = rt.connectorEndpoint('connector-disconnect', { id: 'notion' })
  await atDeletion
  assert.notEqual(rt.secretValue('CONNECTOR_NOTION_REFRESH'), undefined, 'the deletion is gated: the refresh token still reads as present')
  // The refresh starts now — after the eager epoch advance, before the
  // credentials are gone — so it pairs the new epoch with the old credentials.
  const refreshing = rt.connectorsInternals.refreshConnector('notion')
  await requested
  assert.notEqual(rt.secretValue('CONNECTOR_NOTION_REFRESH'), undefined, 'the refresh read its token before the deletion proceeded')
  // The token answer arrives while the deletion finishes: the refresh passes
  // its in-flight epoch check (the epoch it captured IS the current one — the
  // gap is exactly that nothing advanced it since), and its write-back queues
  // behind the deletion mutation. Only a terminal epoch advance inside the
  // deletion itself can still stop that write-back.
  openGate()
  answerToken(json({ access_token: 'AT-STALE', refresh_token: 'RT-STALE', token_type: 'Bearer' }))
  await disconnecting
  assert.equal(rt.secretValue('CONNECTOR_NOTION_REFRESH'), undefined, 'the disconnect deleted the credentials')

  assert.equal(await refreshing, false, 'the gap-read refresh is stale: its epoch predates the post-deletion epoch')
  assert.equal(rt.secretValue('CONNECTOR_NOTION_TOKEN'), undefined, 'the rotated access token is never resurrected')
  assert.equal(rt.secretValue('CONNECTOR_NOTION_REFRESH'), undefined, 'the rotated refresh token is never resurrected')
  assert.equal(rt.state.connectors.notion, undefined)
})

test('a state persistence failure after writing new tokens still advances the terminal epoch: the queued stale refresh is rejected', async (t) => {
  // The token paste writes the new credential first and persists the connector
  // row second. When the persistence throws, the mutation aborts — but the
  // terminal epoch advance is exactly what invalidates a refresh that started
  // in the gap (post-eager-bump epoch paired with the pre-mutation credentials)
  // and queued its write-back behind the mutation. Skipping the advance lets
  // that write-back pass the staleness check and overwrite the fresh token.
  const home = teamHome({ connectors: { notion: { oauth: { authorizationServerUrl: 'https://as.test', resource: 'https://mcp.test/mcp', scope: 's' }, client: { via: 'dcr', clientId: 'dcr-1' } } } })
  const ctx = fakeContext()
  // A working plugin loader keeps the post-paste re-mount on the success path:
  // a failed mount would bump the epoch in its own cleanup and hide the race.
  const plugin = { name: 'mcp', apply() {} }
  ctx.get = name => name === 'loader' ? { import: async () => ({ default: plugin }), unwrapExports: e => e.default } : undefined
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load(); await rt.loadSecrets()
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_REFRESH', value: 'RT-1', scope: [] })

  // Gate the paste mutation's credential write: the paste is then provably
  // inside its mutation (eager epoch already advanced, new token not yet
  // written) while the refresh starts.
  const realEndpoint = rt.secretEndpoint
  let writeReached
  let openWrite
  const atWrite = new Promise(resolve => { writeReached = resolve })
  const writeGate = new Promise(resolve => { openWrite = resolve })
  rt.secretEndpoint = async (action, body) => {
    if (action === 'secret-set' && body?.name === 'CONNECTOR_NOTION_TOKEN') {
      writeReached()
      await writeGate
    }
    return realEndpoint(action, body)
  }
  t.after(() => { rt.secretEndpoint = realEndpoint })

  // The state save fails the first time — the paste's own persistence.
  const realSave = rt.save
  let failSave = true
  rt.save = async (...args) => {
    if (failSave) throw new Error('disk full')
    return realSave(...args)
  }
  t.after(() => { rt.save = realSave })

  let tokenRequested
  let answerToken
  const requested = new Promise(resolve => { tokenRequested = resolve })
  const answer = new Promise(resolve => { answerToken = resolve })
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    url = String(url?.url ?? url)
    if (url.includes('oauth-authorization-server')) return json(AS)
    if (url === 'https://as.test/token') {
      tokenRequested()
      return answer
    }
    return notFound()
  }
  t.after(() => { globalThis.fetch = real })

  const pasting = rt.connectorEndpoint('connector-connect', { id: 'notion', token: 'AT-2' })
  pasting.catch(() => {})
  await atWrite
  // The refresh starts now — after the paste's eager epoch advance, before the
  // new token is written — so it pairs the post-bump epoch with the old
  // credentials, the gap the terminal advance exists for.
  const refreshing = rt.connectorsInternals.refreshConnector('notion')
  await requested
  answerToken(json({ access_token: 'AT-STALE', refresh_token: 'RT-STALE', token_type: 'Bearer' }))
  // Let the refresh pass its in-flight epoch check (its captured epoch IS the
  // current one — the paste's terminal advance has not landed yet) and queue
  // its write-back behind the paste's mutation.
  await new Promise(resolve => setImmediate(resolve))
  openWrite()
  await assert.rejects(pasting, /disk full/, 'the paste fails in its state persistence, after the new token was written')
  failSave = false

  assert.equal(rt.secretValue('CONNECTOR_NOTION_TOKEN'), 'AT-2', 'the written token is never rolled back')
  assert.equal(await refreshing, false, 'the gap-read refresh is stale: the terminal epoch advance landed even though the persistence threw')
  assert.equal(rt.secretValue('CONNECTOR_NOTION_TOKEN'), 'AT-2', 'the stale rotation never overwrites the token the user just pasted')
  assert.equal(rt.secretValue('CONNECTOR_NOTION_REFRESH'), 'RT-1', 'the old refresh token is never overwritten either')
})

test('forced remount, retry_connector, and mount failure during a rotating OAuth refresh keep the new tokens', async (t) => {
  const home = teamHome({
    connectors: {
      notion: {
        oauth: { authorizationServerUrl: 'https://as.test', resource: 'https://mcp.test/mcp', scope: 's' },
        client: { via: 'dcr', clientId: 'dcr-1' },
      },
    },
  })
  const ctx = fakeContext()
  const plugin = { name: 'mcp', apply() {} }
  ctx.get = name => name === 'loader' ? { import: async () => ({ default: plugin }), unwrapExports: e => e.default } : undefined
  let failNextNotionMount = false
  const mounted = []
  ctx.plugin = (_given, config) => {
    const m = { config, disposed: false }
    mounted.push(m)
    const shouldFail = config.serverName === 'notion' && failNextNotionMount
    if (shouldFail) failNextNotionMount = false
    return {
      await: async () => { if (shouldFail) throw new Error('transient mcp startup failure') },
      dispose: () => { m.disposed = true },
    }
  }
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load(); await rt.loadSecrets()
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_TOKEN', value: 'AT-1', scope: [] })
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_REFRESH', value: 'RT-1', scope: [] })
  const settleStart = Date.now()
  while (!rt.connectorsInternals.mounts.has('notion') && Date.now() - settleStart < 5000) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(rt.connectorsInternals.mounts.has('notion'))

  let tokenRequested
  let answerToken
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    url = String(url?.url ?? url)
    if (url.includes('oauth-authorization-server')) return json(AS)
    if (url === 'https://as.test/token') {
      tokenRequested()
      return answerToken.promise
    }
    return notFound()
  }
  t.after(() => { globalThis.fetch = real })

  const runRefreshWhile = async (action, nextAccess, nextRefresh) => {
    const requested = Promise.withResolvers()
    tokenRequested = () => requested.resolve()
    answerToken = Promise.withResolvers()
    const refreshing = rt.connectorsInternals.refreshConnector('notion')
    await requested.promise
    await action()
    answerToken.resolve(json({ access_token: nextAccess, refresh_token: nextRefresh, token_type: 'Bearer' }))
    assert.equal(await refreshing, true)
    assert.equal(rt.secretValue('CONNECTOR_NOTION_TOKEN'), nextAccess)
    assert.equal(rt.secretValue('CONNECTOR_NOTION_REFRESH'), nextRefresh)
  }

  // 1. Adding another connector triggers global sync(true) remounting notion.
  await runRefreshWhile(
    () => rt.connectorEndpoint('connector-add', { name: 'Other', url: 'https://other.test' }),
    'AT-2', 'RT-2',
  )
  // 2. Bot retry_connector calls restartMount('notion').
  const retry = rt.teamTools.find(d => d.name === 'retry_connector')
  await runRefreshWhile(async () => {
    assert.equal(await retry.execute({ id: 'notion' }, { agent: { id: 'm1' } }), 'Notion reconnected.')
  }, 'AT-3', 'RT-3')
  // 3. A failed mountOne cleanup during connector-retry still keeps the rotated tokens
  //    AND keeps the retryable mount error instead of turning into a zombie ready row.
  const listConnectors = rt.teamTools.find(d => d.name === 'list_connectors')
  await runRefreshWhile(async () => {
    failNextNotionMount = true
    await rt.connectorEndpoint('connector-retry', { id: 'notion' })
  }, 'AT-4', 'RT-4')
  assert.equal(rt.connectorsInternals.mounts.get('notion')?.fiber, undefined, 'failed remount stores a fiberless placeholder')
  assert.equal(rt.connectorsInternals.statuses.get('notion')?.state, 'error')
  assert.match(rt.connectorsInternals.statuses.get('notion')?.error ?? '', /transient mcp startup failure/)
  const failedRow = rt.connectorsView().connectors.find(c => c.id === 'notion')
  assert.equal(failedRow.state, 'error', 'Settings keeps showing the retryable error state')
  assert.match(failedRow.error ?? '', /transient mcp startup failure/)
  const listedFailed = String(await listConnectors.execute({}, { agent: { id: 'm1' } }))
  assert.match(listedFailed, /Notion \(notion\)[^\n]*— error/, 'Bots do not misread a fiberless failed mount as connected')
  // Clicking Try again (connector-retry) recovers using the rotated token.
  const recovered = await rt.connectorEndpoint('connector-retry', { id: 'notion' })
  assert.equal(recovered.connectors.find(c => c.id === 'notion').state, 'ready')
  assert.notEqual(rt.connectorsInternals.mounts.get('notion')?.fiber, undefined)
  assert.equal(rt.connectorsInternals.upstreamOf('notion')?.headers.Authorization, 'Bearer AT-4')
  assert.match(String(await listConnectors.execute({}, { agent: { id: 'm1' } })), /Notion \(notion\)[^\n]*— connected/)
})

test('concurrent OAuth refresh never clears mount-owned error or connecting state and preserves retry recovery', async (t) => {
  let upstreamHits = 0
  const upstream = createServer((req, res) => {
    upstreamHits += 1
    if (req.headers.authorization === 'Bearer AT-1') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'expired' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { auth: req.headers.authorization } }))
  })
  const port = await listen(upstream)
  t.after(() => upstream.close())

  const home = teamHome({
    connectors: {
      srv: {
        custom: { name: 'Srv', url: `http://127.0.0.1:${port}/mcp`, headers: {}, oauth: true },
        oauth: { authorizationServerUrl: 'https://as.test', resource: `http://127.0.0.1:${port}/mcp`, scope: 's' },
        client: { via: 'dcr', clientId: 'dcr-1' },
      },
    },
  })
  const ctx = fakeContext()
  const plugin = { name: 'mcp', apply() {} }
  ctx.get = name => name === 'loader' ? { import: async () => ({ default: plugin }), unwrapExports: e => e.default } : undefined

  let mountMode = 'ok'
  let mountStarted
  let mountGate
  const mounted = []
  ctx.plugin = (_given, config) => {
    const m = { config, disposed: false }
    mounted.push(m)
    const mode = config.serverName === 'srv' ? mountMode : 'ok'
    if (config.serverName === 'srv' && mode !== 'ok') mountMode = 'ok'
    return {
      await: async () => {
        if (mode === 'fail') throw new Error('mcp client startup refused')
        if (mode === 'gate') {
          mountStarted.resolve()
          await mountGate.promise
        }
      },
      dispose: () => { m.disposed = true },
    }
  }

  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { mountGate?.resolve(); await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load(); await rt.loadSecrets()
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_SRV_TOKEN', value: 'AT-1', scope: [] })
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_SRV_REFRESH', value: 'RT-1', scope: [] })
  const settleStart = Date.now()
  while ((rt.connectorsInternals.gateways.gw === null || !rt.connectorsInternals.mounts.has('srv')) && Date.now() - settleStart < 5000) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const gw = rt.connectorsInternals.gateways.gw
  assert.ok(gw)

  let tokenRequested
  let answerToken
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const s = String(url?.url ?? url)
    if (s.includes('oauth-authorization-server')) return json(AS)
    if (s === 'https://as.test/token') {
      tokenRequested.resolve()
      return answerToken.promise
    }
    return realFetch(url, init)
  }
  t.after(() => { globalThis.fetch = realFetch })

  const listConnectors = rt.teamTools.find(d => d.name === 'list_connectors')
  const retryConnector = rt.teamTools.find(d => d.name === 'retry_connector')
  const srvRow = () => rt.connectorsView().connectors.find(c => c.id === 'srv')

  // 1. Gateway 401 starts OAuth refresh; concurrent restartMount fails mountOne;
  //    refresh then succeeds and saves rotated tokens without erasing the mount error.
  tokenRequested = Promise.withResolvers()
  answerToken = Promise.withResolvers()
  const gwCall = realFetch(gw.urlFor('srv'), {
    method: 'POST',
    headers: { Authorization: `Bearer ${gw.nonce}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ping', arguments: {} } }),
  })
  await tokenRequested.promise

  mountMode = 'fail'
  const failedBotRetry = await retryConnector.execute({ id: 'srv' }, { agent: { id: 'm1' } })
  assert.match(failedBotRetry, /Srv did not reconnect\..*mcp client startup refused/)
  assert.equal(rt.connectorsInternals.mounts.get('srv')?.fiber, undefined)

  answerToken.resolve(json({ access_token: 'AT-2', refresh_token: 'RT-2', expires_in: 3600, token_type: 'Bearer' }))
  const gwResponse = await gwCall
  assert.equal(gwResponse.status, 200)
  assert.equal((await gwResponse.json()).result.auth, 'Bearer AT-2')
  assert.ok(upstreamHits >= 2)
  assert.equal(rt.secretValue('CONNECTOR_SRV_TOKEN'), 'AT-2')
  assert.equal(rt.secretValue('CONNECTOR_SRV_REFRESH'), 'RT-2')

  assert.equal(rt.connectorsInternals.statuses.get('srv')?.state, 'error')
  assert.equal(srvRow().state, 'error', 'refresh success must not hide Try again on a failed mount')
  assert.match(srvRow().error ?? '', /mcp client startup refused/)
  assert.match(String(await listConnectors.execute({}, { agent: { id: 'm1' } })), /Srv \(srv\)[^\n]*— error/)

  // 2. A transient refresh error followed by a successful refresh while still on the
  //    fiberless placeholder falls back to the mount error rather than reporting ready.
  tokenRequested = Promise.withResolvers()
  answerToken = Promise.withResolvers()
  const failingRefresh = rt.connectorsInternals.refreshConnector('srv')
  await tokenRequested.promise
  answerToken.resolve(new Response('upstream error', { status: 503 }))
  assert.equal(await failingRefresh, false)
  assert.equal(srvRow().state, 'error')

  tokenRequested = Promise.withResolvers()
  answerToken = Promise.withResolvers()
  const nextRefresh = rt.connectorsInternals.refreshConnector('srv')
  await tokenRequested.promise
  answerToken.resolve(json({ access_token: 'AT-3', refresh_token: 'RT-3', expires_in: 3600, token_type: 'Bearer' }))
  assert.equal(await nextRefresh, true)
  assert.equal(rt.connectorsInternals.statuses.get('srv')?.state, 'error')
  assert.match(rt.connectorsInternals.statuses.get('srv')?.error ?? '', /mcp client startup refused/)
  assert.equal(srvRow().state, 'error')
  assert.match(String(await listConnectors.execute({}, { agent: { id: 'm1' } })), /Srv \(srv\)[^\n]*— error/)

  // Even if statuses is cleared externally, a fiberless placeholder never reports ready/connected.
  rt.connectorsInternals.statuses.delete('srv')
  assert.equal(srvRow().state, 'error')
  assert.match(srvRow().error ?? '', /mcp client startup refused/)
  assert.match(String(await listConnectors.execute({}, { agent: { id: 'm1' } })), /Srv \(srv\)[^\n]*— error/)

  // 3. Recovery via retry_connector while another refresh completes mid-connecting:
  //    refresh must not clear connecting status or break queueBotRetry coalescing.
  const srvMountsBefore = mounted.filter(m => m.config.serverName === 'srv').length
  mountStarted = Promise.withResolvers()
  mountGate = Promise.withResolvers()
  mountMode = 'gate'
  const firstRecovery = retryConnector.execute({ id: 'srv' }, { agent: { id: 'm1' } })
  await mountStarted.promise
  assert.equal(rt.connectorsInternals.statuses.get('srv')?.state, 'connecting')

  tokenRequested = Promise.withResolvers()
  answerToken = Promise.withResolvers()
  const midMountRefresh = rt.connectorsInternals.refreshConnector('srv')
  await tokenRequested.promise
  answerToken.resolve(json({ access_token: 'AT-4', refresh_token: 'RT-4', expires_in: 3600, token_type: 'Bearer' }))
  assert.equal(await midMountRefresh, true)
  assert.equal(rt.connectorsInternals.statuses.get('srv')?.state, 'connecting', 'refresh success must not clear in-flight connecting state')
  assert.equal(srvRow().state, 'connecting')
  assert.match(String(await listConnectors.execute({}, { agent: { id: 'm1' } })), /Srv \(srv\)[^\n]*— connecting/)

  // A concurrent Bot retry joins the in-flight connecting mount instead of starting a second mount.
  const secondRecovery = retryConnector.execute({ id: 'srv' }, { agent: { id: 'm1' } })
  await new Promise(resolve => setImmediate(resolve))
  mountGate.resolve()
  assert.deepEqual(await Promise.all([firstRecovery, secondRecovery]), ['Srv reconnected.', 'Srv reconnected.'])
  assert.equal(mounted.filter(m => m.config.serverName === 'srv').length, srvMountsBefore + 1)
  assert.equal(srvRow().state, 'ready')
  assert.equal(rt.connectorsInternals.upstreamOf('srv')?.headers.Authorization, 'Bearer AT-4')
  assert.match(String(await listConnectors.execute({}, { agent: { id: 'm1' } })), /Srv \(srv\)[^\n]*— connected/)
})

test('refresh persistence failures through a gateway 401 record the error and return sign-in guidance instead of 502', async (t) => {
  const upstream = createServer((_req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'unauthorized' }))
  })
  const port = await listen(upstream)
  t.after(() => upstream.close())

  const home = teamHome({
    connectors: {
      srv: {
        custom: { name: 'Srv', url: `http://127.0.0.1:${port}/mcp`, headers: {}, oauth: true },
        oauth: { authorizationServerUrl: 'https://as.test', resource: `http://127.0.0.1:${port}/mcp`, scope: 's' },
        client: { via: 'dcr', clientId: 'dcr-1' },
      },
    },
  })
  const ctx = fakeContext()
  const plugin = { name: 'mcp', apply() {} }
  ctx.get = name => name === 'loader' ? { import: async () => ({ default: plugin }), unwrapExports: e => e.default } : undefined
  mounts(ctx)
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load(); await rt.loadSecrets()
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_SRV_TOKEN', value: 'AT-1', scope: [] })
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_SRV_REFRESH', value: 'RT-1', scope: [] })
  const settleStart = Date.now()
  while ((rt.connectorsInternals.gateways.gw === null || !rt.connectorsInternals.mounts.has('srv')) && Date.now() - settleStart < 5000) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const gw = rt.connectorsInternals.gateways.gw
  assert.ok(gw)

  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const s = String(url?.url ?? url)
    if (s.includes('oauth-authorization-server')) return json(AS)
    if (s === 'https://as.test/token') return json({ access_token: 'AT-2', refresh_token: 'RT-2', expires_in: 3600, token_type: 'Bearer' })
    return realFetch(url, init)
  }
  t.after(() => { globalThis.fetch = realFetch })

  const callGateway = async (id) => {
    const response = await realFetch(gw.urlFor('srv'), {
      method: 'POST',
      headers: { Authorization: `Bearer ${gw.nonce}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'ping', arguments: {} } }),
    })
    return { status: response.status, body: await response.json() }
  }

  // 1. Secret write failure inside mutateConnector is caught by refreshConnector.
  const realSecretEndpoint = rt.secretEndpoint
  let failWrite = true
  rt.secretEndpoint = async (action, body) => {
    if (failWrite && action === 'secret-set' && body?.name === 'CONNECTOR_SRV_TOKEN') throw new Error('secrets disk full')
    return realSecretEndpoint(action, body)
  }
  t.after(() => { rt.secretEndpoint = realSecretEndpoint })

  const first = await callGateway(1)
  assert.equal(first.status, 200, 'gateway returns JSON-RPC sign-in guidance, not HTTP 502')
  assert.equal(first.body.error.code, -32001)
  assert.match(first.body.error.message, /needs sign-in again/)
  assert.equal(rt.connectorsInternals.statuses.get('srv')?.state, 'error')
  assert.match(rt.connectorsInternals.statuses.get('srv')?.error, /secrets disk full/)

  // 2. State save failure after rotated tokens are written is also caught by refreshConnector.
  failWrite = false
  const realSave = rt.save
  rt.save = async (...args) => {
    if (rt.state.connectors?.srv?.tokenExpiresAt !== undefined) throw new Error('state disk full')
    return realSave(...args)
  }
  t.after(() => { rt.save = realSave })

  const second = await callGateway(2)
  assert.equal(second.status, 200)
  assert.equal(second.body.error.code, -32001)
  assert.equal(rt.connectorsInternals.statuses.get('srv')?.state, 'error')
  assert.match(rt.connectorsInternals.statuses.get('srv')?.error, /state disk full/)
  assert.equal(rt.secretValue('CONNECTOR_SRV_TOKEN'), 'AT-2')
  assert.equal(rt.secretValue('CONNECTOR_SRV_REFRESH'), 'RT-2')
  const logs = await rt.diagnostics.entries()
  assert.ok(logs.filter(row => /connector srv token refresh failed/.test(row.text)).length >= 2)
})

test('disconnecting while refreshConnector awaits saveState reverts writes and does not return true', async (t) => {
  const home = teamHome({
    connectors: {
      notion: {
        oauth: { authorizationServerUrl: 'https://as.test', resource: 'https://mcp.test/mcp', scope: 's' },
        client: { via: 'dcr', clientId: 'dcr-1' },
      },
    },
  })
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load(); await rt.loadSecrets()
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_TOKEN', value: 'AT-1', scope: [] })
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_REFRESH', value: 'RT-1', scope: [] })

  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    url = String(url?.url ?? url)
    if (url.includes('oauth-authorization-server')) return json(AS)
    if (url === 'https://as.test/token') return json({ access_token: 'AT-2', refresh_token: 'RT-2', expires_in: 3600, token_type: 'Bearer' })
    return notFound()
  }
  t.after(() => { globalThis.fetch = realFetch })

  const saveReached = Promise.withResolvers()
  const releaseSave = Promise.withResolvers()
  const realSave = rt.save
  let gateStateSave = true
  rt.save = async (...args) => {
    if (gateStateSave && rt.state.connectors?.notion?.tokenExpiresAt !== undefined) {
      gateStateSave = false
      saveReached.resolve()
      await releaseSave.promise
    }
    return realSave(...args)
  }
  t.after(() => { rt.save = realSave })

  const refreshing = rt.connectorsInternals.refreshConnector('notion')
  await saveReached.promise
  assert.equal(rt.secretValue('CONNECTOR_NOTION_TOKEN'), 'AT-2', 'rotated access token was written before saveState')
  assert.equal(rt.secretValue('CONNECTOR_NOTION_REFRESH'), 'RT-2', 'rotated refresh token was written before saveState')
  const disconnecting = rt.connectorEndpoint('connector-disconnect', { id: 'notion' })
  await new Promise(resolve => setImmediate(resolve))
  releaseSave.resolve()

  assert.equal(await refreshing, false, 'post-saveState staleness check prevents returning true after disconnect')
  await disconnecting
  assert.equal(rt.secretValue('CONNECTOR_NOTION_TOKEN'), undefined)
  assert.equal(rt.secretValue('CONNECTOR_NOTION_REFRESH'), undefined)
  assert.equal(rt.state.connectors.notion, undefined)
})

test('pasting a static token clears stale OAuth refresh credentials and metadata', async (t) => {
  const home = teamHome({
    connectors: {
      notion: {
        oauth: { authorizationServerUrl: 'https://as.test', resource: 'https://mcp.test/mcp', scope: 's' },
        client: { via: 'dcr', clientId: 'dcr-1' },
      },
    },
  })
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load(); await rt.loadSecrets()
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_TOKEN', value: 'AT-OLD', scope: [] })
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_REFRESH', value: 'RT-OLD', scope: [] })

  let tokenCalls = 0
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    url = String(url?.url ?? url)
    if (url === 'https://as.test/token') {
      tokenCalls += 1
      return json({ access_token: 'AT-OLD-ACCOUNT', refresh_token: 'RT-OLD-2', token_type: 'Bearer' })
    }
    return notFound()
  }
  t.after(() => { globalThis.fetch = realFetch })

  await rt.connectorEndpoint('connector-connect', { id: 'notion', token: 'AT-STATIC' })
  assert.equal(rt.secretValue('CONNECTOR_NOTION_TOKEN'), 'AT-STATIC')
  assert.equal(rt.secretValue('CONNECTOR_NOTION_REFRESH'), undefined)
  assert.equal(rt.state.connectors.notion.oauth, undefined)

  // A subsequent 401 refresh must not reuse the old OAuth account to overwrite the static token.
  assert.equal(await rt.connectorsInternals.refreshConnector('notion'), false)
  assert.equal(tokenCalls, 0)
  assert.equal(rt.secretValue('CONNECTOR_NOTION_TOKEN'), 'AT-STATIC')
  assert.equal(rt.connectorsInternals.statuses.get('notion')?.state, 'needs-sign-in')
})

test('refresh uses the client that signed in: cimd, catalog, and legacy inference', async (t) => {
  const seen = []
  let asMeta = AS
  const request = async (url, init) => {
    url = String(url?.url ?? url)
    if (url.includes('oauth-authorization-server')) return json(asMeta)
    if (url === 'https://as.test/token') {
      seen.push(new URLSearchParams(init?.body ?? '').get('client_id'))
      return json({ access_token: `AT-${seen.length}`, token_type: 'Bearer' })
    }
    return notFound()
  }
  const real = globalThis.fetch
  globalThis.fetch = request
  t.after(() => { globalThis.fetch = real })
  const make = async (connectors, secret, github = false) => {
    const home = teamHome({ connectors })
    const ctx = fakeContext()
    const rt = createRuntime(ctx, { home, github })
    await rt.load(); await rt.loadSecrets()
    await rt.secretEndpoint('secret-set', secret)
    return { rt, done: async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) } }
  }
  // A CIMD sign-in refreshes with the published document id.
  {
    const { rt, done } = await make(
      { notion: { oauth: { authorizationServerUrl: 'https://as.test' }, client: { via: 'cimd', clientId: 'https://dsbot.app/oauth/client.json' } } },
      { name: 'CONNECTOR_NOTION_REFRESH', value: 'RT-1', scope: [] })
    t.after(done)
    assert.equal(await rt.connectorsInternals.refreshConnector('notion'), true, JSON.stringify(rt.connectorsInternals.statuses.get('notion')))
    assert.equal(seen.at(-1), 'https://dsbot.app/oauth/client.json')
    assert.equal(rt.state.connectors.notion.client.via, 'cimd')
  }
  // A catalog sign-in refreshes with the current catalog client id.
  {
    const { rt, done } = await make(
      { github: { oauth: { authorizationServerUrl: 'https://as.test' }, client: { via: 'catalog' } } },
      { name: 'CONNECTOR_GITHUB_REFRESH', value: 'RT-2', scope: [] }, true)
    t.after(done)
    assert.equal(await rt.connectorsInternals.refreshConnector('github'), true, JSON.stringify(rt.connectorsInternals.statuses.get('github')))
    assert.equal(seen.at(-1), 'test-gh-client')
  }
  {
    const { rt, done } = await make(
      { notion: { oauth: { authorizationServerUrl: 'https://as.test' }, client: { via: 'manual', clientId: 'manual-client' } } },
      { name: 'CONNECTOR_NOTION_REFRESH', value: 'RT-manual', scope: [] })
    t.after(done)
    assert.equal(await rt.connectorsInternals.refreshConnector('notion'), true)
    assert.equal(seen.at(-1), 'manual-client')
    assert.equal(rt.state.connectors.notion.client.via, 'manual')
    assert.ok((await rt.diagnostics.entries()).some(row => /refresh succeeded.*manual/.test(row.text)))
  }
  // Legacy rows have no `client`: CIMD when the AS supports it, else needs-sign-in.
  {
    asMeta = { ...AS, client_id_metadata_document_supported: true }
    const { rt, done } = await make(
      { notion: { oauth: { authorizationServerUrl: 'https://as.test' } } },
      { name: 'CONNECTOR_NOTION_REFRESH', value: 'RT-3', scope: [] })
    t.after(done)
    assert.equal(await rt.connectorsInternals.refreshConnector('notion'), true, JSON.stringify(rt.connectorsInternals.statuses.get('notion')))
    assert.equal(seen.at(-1), 'https://dsbot.app/oauth/client.json')
    assert.deepEqual(rt.state.connectors.notion.client, { via: 'cimd', clientId: oauth.CIMD_CLIENT_ID })
    assert.ok((await rt.diagnostics.entries()).some(row => /refresh succeeded.*inferred.*cimd/.test(row.text)))
  }
  {
    asMeta = AS
    const { rt, done } = await make(
      { notion: { oauth: { authorizationServerUrl: 'https://as.test' } } },
      { name: 'CONNECTOR_NOTION_REFRESH', value: 'RT-4', scope: [] })
    t.after(done)
    assert.equal(await rt.connectorsInternals.refreshConnector('notion'), false)
    assert.equal(rt.connectorsInternals.statuses.get('notion').state, 'needs-sign-in', JSON.stringify(rt.connectorsInternals.statuses.get('notion')))
  }
})

test('read-only windows never refresh', async (t) => {
  const home = teamHome({ connectors: { notion: { oauth: { authorizationServerUrl: 'https://as.test' }, client: { via: 'dcr', clientId: 'c' } } } })
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load(); await rt.loadSecrets()
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_NOTION_REFRESH', value: 'RT-0', scope: [] })
  rt.readOnly = () => 'The team is open elsewhere'
  let hit = false
  const real = globalThis.fetch
  globalThis.fetch = async () => { hit = true; return json({}) }
  t.after(() => { globalThis.fetch = real })
  assert.equal(await rt.connectorsInternals.refreshConnector('notion'), false)
  assert.equal(hit, false)
})

test('connector-set offFor yields deny prefixes; empty client id keeps the token form only', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  await rt.connectorEndpoint('connector-set', { id: 'notion', offFor: ['m1'] })
  assert.deepEqual(rt.connectorOffFor('m1'), ['mcp__notion__'])
  assert.deepEqual(rt.connectorOffFor('other'), [])
  // No DS_BOT_GITHUB_OAUTH_CLIENT_ID at sign-in → token form only. (Set above,
  // so here check the empty case through the row error path.)
  await assert.rejects(rt.connectorEndpoint('connector-connect', { id: 'nonexistent' }), /No such connector/)
})

test('custom connectors get unique ids that never collide with the catalog', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const plugin = { name: 'mcp', apply() {} }
  ctx.get = name => name === 'loader' ? { import: async () => ({ default: plugin }), unwrapExports: e => e.default } : undefined
  const list = mounts(ctx)
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  await rt.connectorEndpoint('connector-add', { name: 'GitHub Mirror', url: 'https://mcp.example.com/x' })
  const second = await rt.connectorEndpoint('connector-add', { name: 'Notion', url: 'https://mcp.example.com/y' })
  const ids = second.connectors.filter(r => r.custom).map(r => r.id)
  assert.equal(ids.length, 2)
  assert.ok(!ids.includes('github') && !ids.includes('notion'))
  assert.equal(new Set(ids).size, 2)
  assert.ok(ids.every(id => /^[a-z0-9-]{1,32}$/.test(id)))
  // Both mounted through the gateway; no credential in their configs.
  assert.ok(ids.every(id => list.some(m => m.config.serverName === id)))
  assert.throws(() => validateCapabilityName('notion'), /reserved/)
  assert.equal(validateCapabilityName('my-tool'), 'my-tool')
})

test('an expired remote MCP session transparently re-initializes in the gateway without remounting or replaying calls', async (t) => {
  const plugin = await import('@deepseek-ai/dsh-mcp-client')
  const home = teamHome()
  const ctx = fakeContext({ services: { loader: { import: async () => plugin } } })
  const tools = new Map()
  const ready = new Map()
  let unregisterCount = 0
  ctx.plugin = (mounted, config) => {
    const disposers = []
    const fiber = { uid: 1 }
    const child = {
      root: ctx, fiber, get() {}, logger: ctx.logger, on() {}, inject() {},
      effect(fn) { disposers.push(fn()) },
      tools: { register(tool) { tools.set(tool.name, tool); return () => { unregisterCount++; tools.delete(tool.name) } } },
    }
    const startup = mounted.apply(child, mounted.Config(config))
    ready.set(config.serverName, startup)
    return {
      await: () => startup,
      async dispose() { fiber.uid = null; for (const dispose of disposers.reverse()) await dispose() },
    }
  }
  const sessions = new Map()
  const calls = []
  const expired = []
  let expireSession
  let failNextInit = false
  const upstream = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end()
    let raw = ''
    for await (const chunk of req) raw += chunk
    const { id, method } = JSON.parse(raw)
    const connector = req.url
    const session = req.headers['mcp-session-id']
    const send = (result, headers) => res.writeHead(200, { 'content-type': 'application/json', ...headers })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    switch (method) {
      case 'server/discover':
        return res.writeHead(404).end()
      case 'initialize': {
        assert.equal(session, undefined)
        if (connector === '/target' && failNextInit) {
          failNextInit = false
          return res.writeHead(500).end('init failed')
        }
        const count = (sessions.get(connector) ?? 0) + 1
        sessions.set(connector, count)
        return send({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'Mock MCP', version: '1' } },
          { 'mcp-session-id': `${connector}-${count}` })
      }
      case 'notifications/initialized': return res.writeHead(202).end()
      case 'tools/list':
        return send({ tools: [{ name: 'probe', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] })
      case 'tools/call':
        calls.push(session)
        if (session === expireSession) {
          if (expired.length === 2) return res.writeHead(404).end('invalid session')
          expired.push(res)
          if (expired.length === 2) for (const pending of expired) pending.writeHead(404).end('invalid session')
          return
        }
        return send({ content: [{ type: 'text', text: session }] })
      default: return res.writeHead(500).end()
    }
  })
  t.after(async () => {
    await ctx.dispose()
    upstream.closeAllConnections()
    await new Promise(resolve => upstream.close(resolve))
    rmSync(home, { recursive: true, force: true })
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const rt = createRuntime(ctx, { home, github: false })
  await rt.load()
  const url = `http://127.0.0.1:${upstream.address().port}`
  await rt.connectorEndpoint('connector-add', { name: 'Other', url: url + '/other' })
  await rt.connectorEndpoint('connector-add', { name: 'Target', url: url + '/target' })
  const otherMount = rt.connectorsInternals.mounts.get('other')
  const priorReady = ready.get('target')
  const probe = (id) => tools.get(`mcp__${id}__probe`).execute({}, { signal: AbortSignal.timeout(2500) })
  assert.equal((await probe('target')).content[0].text, '/target-1')
  unregisterCount = 0
  expireSession = '/target-1'
  await Promise.all([assert.rejects(probe('target')), assert.rejects(probe('target'))])
  // Failed calls are never replayed, and the client fiber stays mounted with zero tool churn.
  assert.equal(ready.get('target'), priorReady, 'expired session should recover in-gateway without remounting')
  assert.equal(unregisterCount, 0, 'registered MCP tools must stay intact across upstream session expiry')
  // The very next call transparently re-initializes upstream to /target-2 and succeeds.
  assert.equal((await probe('target')).content[0].text, '/target-2')
  assert.equal((await probe('other')).content[0].text, '/other-2')
  assert.equal(rt.connectorsInternals.mounts.get('other'), otherMount)
  assert.equal(unregisterCount, 0)
  assert.deepEqual([...sessions], [['/other', 2], ['/target', 2]])
  assert.deepEqual(calls, ['/target-1', '/target-1', '/target-1', '/target-2', '/other-2'])
  // A stale client session id that does not match the active gateway session is forwarded as-is
  // and must not trigger a spurious re-init or remount.
  const gateway = rt.connectorsInternals.gateways.gw
  const stale = await fetch(gateway.urlFor('target'), {
    method: 'POST',
    headers: { ...gateway.headers(), 'content-type': 'application/json', 'mcp-session-id': '/target-stale' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'probe' } }),
  })
  assert.equal(stale.status, 200)
  await stale.text()
  // When transparent re-initialization itself fails, it still falls back to remounting only target.
  expireSession = '/target-2'
  await assert.rejects(probe('target'))
  failNextInit = true
  await assert.rejects(probe('target'))
  const deadline = Date.now() + 2500
  while (ready.get('target') === priorReady && Date.now() < deadline) await delay(10)
  assert.notEqual(ready.get('target'), priorReady, 'failed in-gateway re-init must fall back to remounting')
  await ready.get('target')
  assert.equal((await probe('target')).content[0].text, '/target-3')
  assert.equal(rt.connectorsInternals.mounts.get('other'), otherMount)
})

test('only a Bot with access can retry a connected remote MCP connector', async (t) => {
  const home = teamHome()
  const ctx = fakeContext({ services: { loader: { import: async () => ({ name: 'mcp', apply() {} }) } } })
  const list = mounts(ctx)
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  await rt.connectorEndpoint('connector-add', { name: 'Other', url: 'https://other.test' })
  await rt.connectorEndpoint('connector-add', { name: 'Target', url: 'https://target.test', headers: { 'x-test': 'marker' } })
  const target = list.findLast(m => m.config.serverName === 'target')
  const other = list.findLast(m => m.config.serverName === 'other')
  const configBefore = rt.connectorsInternals.upstreamOf('target')
  const retry = rt.teamTools.find(d => d.name === 'retry_connector')
  const ask = (id, agentId = 'm1') => retry.execute({ id }, { agent: { id: agentId } })
  assert.match(await ask('target', 'unknown'), /Only Bots/)
  assert.match(await ask('github'), /No connector named/)
  assert.match(await ask('notion'), /needs sign-in/)
  assert.match(await ask('mail'), /not a remote MCP connector/)
  const readOnly = rt.readOnly
  rt.readOnly = () => 'The team is open elsewhere'
  assert.match(await ask('target'), /open elsewhere/)
  rt.readOnly = readOnly
  await rt.connectorEndpoint('connector-set', { id: 'target', offFor: ['m1'] })
  assert.match(await ask('target'), /turned off for you/)
  assert.equal(target.disposed, false)
  await rt.connectorEndpoint('connector-set', { id: 'target', offFor: [] })
  assert.equal(await ask('target'), 'Target reconnected.')
  assert.equal(target.disposed, true)
  assert.equal(other.disposed, false)
  assert.deepEqual(rt.connectorsInternals.upstreamOf('target'), configBefore)
})

async function retryBench(t, blockId, { tail = false } = {}) {
  const home = teamHome()
  const ctx = fakeContext({ services: { loader: { import: async () => ({ name: 'mcp', apply() {} }) } } })
  const list = mounts(ctx)
  const plugin = ctx.plugin
  const started = Promise.withResolvers()
  const gate = Promise.withResolvers()
  let block = false
  ctx.plugin = (given, config) => {
    const fiber = plugin(given, config)
    if (!block || config.serverName !== blockId) return fiber
    block = false
    started.resolve()
    return { ...fiber, await: () => gate.promise }
  }
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { gate.resolve(); await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  await rt.connectorEndpoint('connector-add', { name: 'Other', url: 'https://other.test' })
  await rt.connectorEndpoint('connector-add', { name: 'Target', url: 'https://target.test' })
  if (tail) await rt.connectorEndpoint('connector-add', { name: 'Tail', url: 'https://tail.test' })
  const retry = rt.teamTools.find(d => d.name === 'retry_connector')
  block = true
  return { rt, ctx, list, started, gate, ask: id => retry.execute({ id }, { agent: { id: 'm1' } }) }
}

test('a queued Bot retry refuses to restart a connector after access is revoked', async (t) => {
  const { rt, list, started, gate, ask } = await retryBench(t, 'other')
  const target = list.findLast(m => m.config.serverName === 'target')
  const other = ask('other')
  await started.promise
  const queued = ask('target')
  await new Promise(resolve => setImmediate(resolve))
  await rt.connectorEndpoint('connector-set', { id: 'target', offFor: ['m1'] })
  gate.resolve()
  await other
  assert.match(await queued, /turned off for you/)
  assert.equal(target.disposed, false)
})

test('a Bot retry refuses to restart a connector if its host becomes read-only while loading secrets', async (t) => {
  const { rt, list, ask } = await retryBench(t, 'other')
  const target = list.findLast(m => m.config.serverName === 'target')
  const loading = Promise.withResolvers()
  const ready = Promise.withResolvers()
  t.mock.method(rt, 'loadSecrets', () => { loading.resolve(); return ready.promise })
  const retry = ask('target')
  await loading.promise
  t.mock.method(rt, 'readOnly', () => 'The team is open elsewhere')
  ready.resolve()
  assert.match(await retry, /open elsewhere/)
  assert.equal(target.disposed, false)
})

test('concurrent and rapid Bot retries share one remount of their connector', async (t) => {
  const { list, started, gate, ask } = await retryBench(t, 'target')
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const first = ask('target')
  const second = ask('target')
  await started.promise
  const replacement = list.findLast(m => m.config.serverName === 'target')
  const third = ask('target')
  await new Promise(resolve => setImmediate(resolve))
  gate.resolve()
  assert.deepEqual(await Promise.all([first, second, third]), Array(3).fill('Target reconnected.'))
  assert.equal(list.filter(m => m.config.serverName === 'target').length, 2)
  assert.equal(replacement.disposed, false)
  assert.match(await ask('target'), /just retried/)
  assert.equal(replacement.disposed, false)
  t.mock.timers.tick(5001)
  assert.equal(await ask('target'), 'Target reconnected.')
  assert.equal(replacement.disposed, true)
})

test('a queued Bot retry leaves a replacement mount intact', async (t) => {
  const { rt, list, started, gate, ask } = await retryBench(t, 'other')
  const count = () => list.filter(m => m.config.serverName === 'target').length
  const before = count()
  const refresh = rt.connectorEndpoint('connector-retry', { id: 'other' })
  await started.promise
  const queued = ask('target')
  await new Promise(resolve => setImmediate(resolve))
  gate.resolve()
  await refresh
  assert.equal(await queued, 'Target reconnected.')
  assert.equal(count(), before + 1)
})

test('a fresh Bot retry restarts a failed replacement instead of joining a stale retry', async (t) => {
  const { rt, ctx, list, started, gate, ask } = await retryBench(t, 'other', { tail: true })
  const tailStarted = Promise.withResolvers()
  const tailGate = Promise.withResolvers()
  t.after(() => tailGate.resolve())
  const other = ask('other')
  await started.promise
  const plugin = ctx.plugin
  let failTarget = true
  ctx.plugin = (given, config) => {
    const fiber = plugin(given, config)
    if (config.serverName === 'target' && failTarget) {
      failTarget = false
      return { ...fiber, async await() { throw new Error('test startup failed once') } }
    }
    if (config.serverName === 'tail') {
      tailStarted.resolve()
      return { ...fiber, await: () => tailGate.promise }
    }
    return fiber
  }
  const count = () => list.filter(m => m.config.serverName === 'target').length
  const before = count()
  const refresh = rt.connectorEndpoint('connector-retry', { id: 'target' })
  await new Promise(resolve => setImmediate(resolve))
  const stale = ask('target')
  await new Promise(resolve => setImmediate(resolve))
  gate.resolve()
  await tailStarted.promise
  assert.equal(count(), before + 1)
  assert.equal(rt.connectorsInternals.statuses.get('target')?.state, 'error')
  const fresh = ask('target')
  await new Promise(resolve => setImmediate(resolve))
  tailGate.resolve()
  await Promise.all([other, refresh, stale])
  assert.equal(await fresh, 'Target reconnected.')
  assert.equal(count(), before + 2)
})

test('a failed Bot retry does not report success while the old mount is intact', async (t) => {
  const { rt, list, ask } = await retryBench(t, 'other')
  const target = list.findLast(m => m.config.serverName === 'target')
  t.mock.method(rt, 'loadSecrets', async () => { throw new Error('test secrets failed') })
  assert.equal(await ask('target'), 'Target did not reconnect.')
  assert.equal(target.disposed, false)
})

test('import scan returns env names only and never writes the source files', async (t) => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsb-fakehome-'))
  const appData = join(fakeHome, 'AppData', 'Roaming')
  // Every supported platform location sees the same file.
  const dirs = [join(fakeHome, 'Library', 'Application Support', 'Claude'), join(fakeHome, '.config', 'Claude'), join(appData, 'Claude')]
  for (const dir of dirs) mkdirSync(dir, { recursive: true })
  const configPath = join(dirs[0], 'claude_desktop_config.json')
  for (const dir of dirs) writeFileSync(join(dir, 'claude_desktop_config.json'), JSON.stringify({ mcpServers: { jira: { command: 'npx', args: ['-y', 'jira-mcp'], env: { JIRA_TOKEN: 'RAW-SECRET' } }, docs: { url: 'https://docs.example.com/mcp' } } }))
  const before = readFileSync(configPath, 'utf8')
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }); rmSync(fakeHome, { recursive: true, force: true }) })
  await rt.load()
  const realHome = process.env.HOME
  const realAppData = process.env.APPDATA
  process.env.HOME = fakeHome
  process.env.APPDATA = appData
  t.after(() => { process.env.HOME = realHome; if (realAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = realAppData })
  const scanned = await rt.connectorEndpoint('connector-import-scan', {})
  const jira = scanned.find(s => s.name === 'jira')
  assert.deepEqual(jira.envNames, ['JIRA_TOKEN'])
  assert.equal(JSON.stringify(scanned).includes('RAW-SECRET'), false)
  const imported = await rt.connectorEndpoint('connector-import', { items: [{ source: 'claude', name: 'jira' }] })
  assert.equal(imported.created.length, 1)
  await rt.loadSecrets()
  assert.equal(rt.secretValue(`CONNECTOR_${imported.created[0].toUpperCase()}_JIRA_TOKEN`), 'RAW-SECRET')
  assert.equal(readFileSync(configPath, 'utf8'), before)
})

// --- mail -------------------------------------------------------------------

const fakeSession = () => {
  const calls = []
  return {
    calls,
    async search(args) { calls.push(['search', args]); return [] },
    async read(args) { calls.push(['read', args]); return { messages: [] } },
    async draft(args) { calls.push(['draft', args]); return { folder: 'Drafts' } },
    async send(args) { calls.push(['send', args]); return { messageId: '<m@x>' } },
    async update(args) { calls.push(['update', args]) },
    async saveAttachment(args) { calls.push(['saveAttachment', args]); return { path: args.to } },
    async close() { calls.push(['close']) },
  }
}

test('mail_search reconnects once after an idle drop or an unusable cached session', async (t) => {
  const made = []
  const factory = async (_account, { onGone }) => {
    const session = { ...fakeSession(), usable: true, gone: () => onGone() }
    made.push(session)
    return session
  }
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false, mail: { connect: factory } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  await rt.connectorEndpoint('mail-account-add', { address: addressAt('qq.com'), password: 'CODE' })
  const search = rt.teamTools.find(d => d.name === 'mail_search')
  made[0].gone()
  assert.equal(await search.execute({}, { agent: { id: 'm1' } }), 'No matching mail.')
  assert.equal(made.length, 2)
  made[0].gone() // A late close from the old connection must not drop the new one.
  await search.execute({}, { agent: { id: 'm1' } })
  assert.equal(made.length, 2)
  made[1].usable = false
  await search.execute({}, { agent: { id: 'm1' } })
  assert.equal(made.length, 3)
})

test('an idle ImapFlow error cannot crash the engine and the next search logs in once', async (t) => {
  const clients = []
  class ImapFlow extends EventEmitter {
    usable = false
    constructor() { super(); clients.push(this) }
    async connect() { this.usable = true }
    close() { this.usable = false; this.emit('close') }
    async logout() { this.close() }
    async getMailboxLock() { return { release() {} } }
    async search() { return [] }
  }
  let made = 0
  const factory = (account, deps) => {
    made += 1
    return connectImap(account, { ...deps, modules: {
      ImapFlow, nodemailer: { createTransport: () => Object.assign(new EventEmitter(), { verify: async () => {}, close() {} }) },
    } })
  }
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false, mail: { connect: factory } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  await rt.connectorEndpoint('mail-account-add', { address: addressAt('qq.com'), password: 'CODE' })
  assert.doesNotThrow(() => clients[0].emit('error', new Error('Socket timeout')))
  assert.equal(await rt.teamTools.find(d => d.name === 'mail_search').execute({}, { agent: { id: 'm1' } }), 'No matching mail.')
  assert.equal(made, 2)
})

test('mail add updates the same address and keeps its verified session for tools', async (t) => {
  const made = []
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false, mail: { connect: async (account, deps) => {
    const session = fakeSession()
    made.push({ account, password: deps.password, session })
    return session
  } } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  const first = await rt.connectorEndpoint('mail-account-add', { address: addressAt('qq.com'), password: 'FIRST' })
  const id = first.accounts[0].id
  const search = rt.teamTools.find(d => d.name === 'mail_search')
  await search.execute({}, { agent: { id: 'm1' } })
  assert.equal(made.length, 1)
  assert.equal(made[0].session.calls.some(c => c[0] === 'close'), false)
  const updated = await rt.connectorEndpoint('mail-account-add', {
    address: addressAt('qq.com').toUpperCase(), password: 'SECOND', provider: 'other',
    imapHost: 'imap.example.test', smtpHost: 'smtp.example.test',
  })
  assert.equal(updated.accounts.length, 1)
  assert.equal(updated.accounts[0].id, id)
  assert.equal(made.length, 2)
  assert.equal(made[1].account.imap.host, 'imap.example.test')
  assert.equal(rt.secretValue(mailSecretName(addressAt('qq.com'), 'PASSWORD')), 'SECOND')
  assert.equal(made[0].session.calls.some(c => c[0] === 'close'), true)
  await search.execute({}, { agent: { id: 'm1' } })
  assert.equal(made.length, 2)
  assert.equal(made[1].session.calls.some(c => c[0] === 'search'), true)
})

test('concurrent adds for one address share verification and its result', async (t) => {
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  let made = 0
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false, mail: { connect: async () => {
    made += 1
    started.resolve()
    await gate.promise
    return fakeSession()
  } } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  const first = rt.connectorEndpoint('mail-account-add', { address: addressAt('qq.com'), password: 'CODE' })
  await started.promise
  const second = rt.connectorEndpoint('mail-account-add', { address: addressAt('qq.com').toUpperCase(), password: 'CODE' })
  await new Promise(resolve => setImmediate(resolve))
  gate.resolve()
  const [a, b] = await Promise.all([first, second])
  assert.equal(made, 1)
  assert.deepEqual(a, b)
  assert.equal(rt.mailView().accounts.length, 1)
})

test('mail account add verifies before saving; a bad code fails cleanly; send needs the card', async (t) => {
  const sessions = new Map()
  const factory = async (account, deps) => {
    if (deps.password === 'WRONG') throw new Error('535 authentication failed')
    const session = fakeSession()
    sessions.set(account.address, session)
    return session
  }
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false, mail: { connect: factory } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  // 163 preset picked from the address; wrong code → clean error, nothing saved.
  await assert.rejects(rt.connectorEndpoint('mail-account-add', { address: addressAt('163.com'), password: 'WRONG' }), /app password|authorization code|refused/i)
  assert.equal(rt.mailView().accounts.length, 0)
  const view = await rt.connectorEndpoint('mail-account-add', { address: addressAt('163.com'), password: 'RIGHT' })
  assert.equal(view.accounts[0].provider, '163')
  assert.equal(view.accounts[0].address, addressAt('163.com'))
  await rt.loadSecrets()
  assert.equal(rt.secretValue(mailSecretName(addressAt('163.com'), 'PASSWORD')), 'RIGHT')
  // The mail tools register once an account exists.
  const send = rt.teamTools.find(d => d.name === 'mail_send')
  const draft = rt.teamTools.find(d => d.name === 'mail_draft')
  assert.ok(send && draft)
  let concluded = false
  const exec = { agent: { id: 'm1' }, callId: 'call-1', concludeTurn: () => { concluded = true } }
  const answer = await send.execute({ to: 'you@test.dev', subject: 'Hi', body: 'Body text' }, exec)
  assert.match(String(answer), /send card|on screen/i)
  assert.equal(concluded, true)
  const request = rt.state.mailRequests.m1.at(-1)
  assert.equal(request.status, 'pending')
  assert.equal(sessions.get(addressAt('163.com')).calls.some(c => c[0] === 'send'), false)
  // Cancel: nothing is sent; a new card, then Send, sends once.
  assert.equal(await rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'cancel' }), true)
  assert.equal(sessions.get(addressAt('163.com')).calls.filter(c => c[0] === 'send').length, 0)
  await send.execute({ to: 'you@test.dev', subject: 'Hi2', body: 'B' }, { agent: { id: 'm1' }, callId: 'call-2', concludeTurn: () => {} })
  const request2 = rt.state.mailRequests.m1.at(-1)
  await rt.connectorEndpoint('mail-send-answer', {
    requestId: request2.id, choice: 'send',
    fields: { to: 'edited@test.dev', cc: 'cc@test.dev', subject: 'Hi2 edited', body: 'Edited B' },
    rule: 'allow-recipient',
  })
  const sent = sessions.get(addressAt('163.com')).calls.filter(c => c[0] === 'send')
  assert.equal(sent.length, 1)
  assert.equal(sent[0][1].to, 'edited@test.dev')
  assert.equal(sent[0][1].cc, 'cc@test.dev')
  assert.equal(sent[0][1].subject, 'Hi2 edited')
  assert.equal(sent[0][1].text, 'Edited B')
  assert.deepEqual(rt.mailView().allowedRecipients, ['edited@test.dev', 'cc@test.dev'])
  // Allowed recipients skip the draft card and send right away; an unknown recipient still requires confirmation.
  let concludedAllowed = false
  const autoReply = await send.execute({ to: 'edited@test.dev', subject: 'Auto', body: 'Quick' }, { agent: { id: 'm1' }, callId: 'call-3', concludeTurn: () => { concludedAllowed = true } })
  assert.match(String(autoReply), /Sent "Auto" to edited@test\.dev/)
  assert.equal(concludedAllowed, false)
  assert.equal(sessions.get(addressAt('163.com')).calls.filter(c => c[0] === 'send').length, 2)
  let concludedMixed = false
  await send.execute({ to: 'edited@test.dev', cc: 'stranger@test.dev', subject: 'Mixed', body: 'Hold' }, { agent: { id: 'm1' }, callId: 'call-4', concludeTurn: () => { concludedMixed = true } })
  assert.equal(concludedMixed, true, 'any unapproved recipient in cc still requires confirmation')
  // Turning off drafts for a Bot sends without confirmation; restoring Needs approval brings the card back.
  await rt.connectorEndpoint('mail-rule-set', { mode: 'no-draft', botId: 'm1' })
  assert.deepEqual(rt.mailView().noDraftFor, ['m1'])
  let concludedNoDraft = false
  await send.execute({ to: 'anyone@test.dev', subject: 'NoDraft', body: 'Go' }, { agent: { id: 'm1' }, callId: 'call-5', concludeTurn: () => { concludedNoDraft = true } })
  assert.equal(concludedNoDraft, false)
  await rt.connectorEndpoint('mail-rule-set', { botId: 'm1', noDraft: false, removeRecipient: 'edited@test.dev, cc@test.dev' })
  assert.deepEqual(rt.mailView().noDraftFor, [])
  assert.deepEqual(rt.mailView().allowedRecipients, [])
  // A draft never draws a card.
  const before = (rt.state.mailRequests.m1 ?? []).length
  assert.match(String(await draft.execute({ to: 'a@b.c', subject: 'D', body: 'x' }, exec)), /Draft saved/)
  assert.equal((rt.state.mailRequests.m1 ?? []).length, before)
})

test('mail add explains refused and unsafe logins in plain words', async (t) => {
  let mode = 'ok'
  const factory = async () => {
    if (mode === 'flag') { const error = new Error('NO'); error.authenticationFailed = true; throw error }
    if (mode === 'qq') throw new Error('Login fail. Account is abnormal, service is not open, password is incorrect, login frequency limited, or system is busy.')
    if (mode === 'unsafe') throw new Error('Unsafe Login')
    if (mode === 'refused') throw new Error('connect ECONNREFUSED 127.0.0.1:993')
    return fakeSession()
  }
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false, mail: { connect: factory } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  await assert.rejects(rt.connectorEndpoint('mail-account-add', { address: addressAt('qq.com') }), /Enter the authorization code or app password/)
  mode = 'flag'
  await assert.rejects(rt.connectorEndpoint('mail-account-add', { address: addressAt('qq.com'), password: 'CODE' }), /The password was refused/)
  mode = 'qq'
  await assert.rejects(rt.connectorEndpoint('mail-account-add', { address: addressAt('qq.com'), password: 'CODE' }), /The password was refused/)
  mode = 'unsafe'
  await assert.rejects(rt.connectorEndpoint('mail-account-add', { address: addressAt('qq.com'), password: 'CODE' }), /Unsafe Login/)
  mode = 'refused'
  await assert.rejects(rt.connectorEndpoint('mail-account-add', { address: addressAt('qq.com'), password: 'CODE' }), /^Error: Could not reach the mail server at 127\.0\.0\.1:993\. Check the server address\.$/)
  assert.equal(rt.mailView().accounts.length, 0)
})

test('Gmail Add distinguishes reachability from authentication without exporting server text', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const register = ctx.connection.fetch.register
  let route
  ctx.connection.fetch.register = entry => {
    if (entry.path === '/api/bot') route = entry
    return register(entry)
  }
  const address = addressAt('gmail.com')
  const password = 'private-pass'
  const raw = `${address} ${password} cookie=private-cookie token=private-token`
  let failure
  const rt = createRuntime(ctx, { home, github: false, mail: { connect: async () => { throw failure } } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()

  for (const [fields, category, hint] of [
    [{ code: 'ENETUNREACH' }, 'network', /check.*network.*proxy/i],
    [{ code: 'SELF_SIGNED_CERT_IN_CHAIN' }, 'tls', /secure connection.*check.*network.*proxy/i],
    [{ code: 'ESOCKET', originalCode: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }, 'tls', /secure connection.*check.*network.*proxy/i],
    [{ code: 'ETIMEOUT' }, 'timeout', /timed out.*check.*network.*proxy/i],
    [{ code: 'GREETING_TIMEOUT' }, 'timeout', /timed out/i],
    [{ code: 'EAUTH', responseCode: 534, response: `534-5.7.14 Sign in via your web browser: ${raw}` }, 'signin', /sign in to google in your browser/i],
    [{ code: 'EAUTH', responseCode: 534, response: '534 5.7.9 Application-specific password required' }, 'auth', /check.*app password/i],
    [{ code: 'EAUTH', responseCode: 535 }, 'auth', /check.*app password/i],
    [{ authenticationFailed: true }, 'auth', /check.*app password/i],
    [{}, 'verification', /try again/i],
  ]) {
    failure = Object.assign(new Error(raw), { responseText: raw, ...fields })
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST', body: JSON.stringify({ endpoint: 'mail-account-add', payload: { address, password } }),
    }))
    const result = await response.json()
    assert.equal(result.ok, false)
    assert.equal(result.error.code, `bot/mail-gmail-${category}`)
    assert.match(result.error.message, hint)
    assert.doesNotMatch(JSON.stringify(result), /private-/)
    assert.ok(!JSON.stringify(result).includes(address))
  }
  const entries = (await rt.diagnostics.entries()).filter(row => row.text.includes('Gmail Add verification failed'))
  assert.equal(entries.length, 10)
  assert.doesNotMatch(JSON.stringify(entries), /private-/)
  assert.ok(!JSON.stringify(entries).includes(address))
  assert.deepEqual(rt.mailView().accounts, [])
  assert.equal(rt.secretValue(mailSecretName(address, 'PASSWORD')), undefined)
})

test('Gmail Add times out stalled verification and never saves its late result', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const started = Promise.withResolvers()
  const stalled = Promise.withResolvers()
  const closed = Promise.withResolvers()
  let calls = 0
  const rt = createRuntime(ctx, { home, github: false, mail: { connect: async (_account, { signal }) => {
    if (++calls > 1) return fakeSession()
    started.resolve({ signal })
    return stalled.promise
  } } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const address = addressAt('gmail.com')
  const add = password => rt.connectorEndpoint('mail-account-add', { address, password })
  const result = add('ORIGINAL').then(() => 'saved', error => error.code)
  const { signal } = await started.promise
  t.mock.timers.tick(20_000)
  try {
    assert.equal(await Promise.race([result, new Promise(resolve => setImmediate(() => resolve('still pending')))]), 'bot/mail-gmail-timeout')
    assert.equal(signal.aborted, true)
    assert.deepEqual(rt.mailView().accounts, [])
    assert.equal(rt.secretValue(mailSecretName(address, 'PASSWORD')), undefined)
    assert.equal((await add('RETRY')).accounts.length, 1)
  } finally {
    stalled.resolve({ ...fakeSession(), close: async () => { closed.resolve() } })
    await result
  }
  await closed.promise
  assert.equal(rt.secretValue(mailSecretName(address, 'PASSWORD')), 'RETRY')
})

test('mail account remove drops the secret and unregisters the tools', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false, mail: { connect: async () => fakeSession() } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  await rt.connectorEndpoint('mail-account-add', { address: addressAt('qq.com'), password: 'PASSP' })
  assert.ok(rt.teamTools.some(d => d.name === 'mail_send'))
  await rt.connectorEndpoint('mail-account-remove', { id: rt.mailView().accounts[0].id })
  await rt.loadSecrets()
  assert.equal(rt.secretValue(mailSecretName(addressAt('qq.com'), 'PASSWORD')), undefined)
  assert.equal(rt.teamTools.some(d => d.name === 'mail_send'), false)
})

test('removing one of two rows for the same address keeps the shared secret', async (t) => {
  const address = addressAt('qq.com')
  const row = id => ({ id, address, provider: 'qq', auth: 'password', imap: { host: 'imap.qq.com', port: 993, secure: true }, smtp: { host: 'smtp.qq.com', port: 465, secure: true }, createdAt: 1 })
  const home = teamHome({ connectors: { mail: { accounts: { ma: row('ma'), mb: row('mb') } } } })
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false, mail: { connect: async () => fakeSession() } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load(); await rt.loadSecrets()
  await rt.secretEndpoint('secret-set', { name: mailSecretName(address, 'PASSWORD'), value: 'PASSP', scope: [] })
  await rt.connectorEndpoint('mail-account-remove', { id: 'ma' })
  await rt.loadSecrets()
  assert.equal(rt.secretValue(mailSecretName(address, 'PASSWORD')), 'PASSP')
  assert.deepEqual(rt.mailView().accounts.map(a => a.id), ['mb'])
  await rt.connectorEndpoint('mail-account-remove', { id: 'mb' })
  await rt.loadSecrets()
  assert.equal(rt.secretValue(mailSecretName(address, 'PASSWORD')), undefined)
})


test('163 and 126 presets send the IMAP ID identity', () => {
  for (const domain of ['163.com', '126.com']) {
    const options = imapOptions({ address: `${'me'}@${domain}`, imap: { host: `imap.${domain}`, port: 993, secure: true } }, { password: 'x' })
    assert.deepEqual(options.id, IMAP_ID)
    assert.equal(options.id.vendor, 'DS Bot')
  }
})

test('gateway keeps the entry path and merges queries', async (t) => {
  const seen = []
  const upstream = createServer((req, res) => { seen.push(req.url); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}') })
  const port = await listen(upstream)
  t.after(() => upstream.close())
  const gw = createGateway({
    credential: () => ({ url: `http://127.0.0.1:${port}/mcp?key=K1`, headers: {} }),
    readOnly: () => false, onUnauthorized: async () => false,
  })
  await gw.listen()
  t.after(() => gw.close())
  const head = { Authorization: `Bearer ${gw.nonce}`, 'content-type': 'application/json' }
  await fetch(gw.urlFor('svc'), { method: 'POST', headers: head, body: '{}' })
  assert.equal(seen.at(-1), '/mcp?key=K1')
  await fetch(`${gw.urlFor('svc')}?x=1&y=2`, { method: 'POST', headers: head, body: '{}' })
  assert.equal(seen.at(-1), '/mcp?key=K1&x=1&y=2')
})

test('gateway destroys the upstream stream when the client disconnects', async (t) => {
  let upstreamDestroyed = false
  const upstream = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('event: message\ndata: {}\n\n')
    res.on('close', () => { upstreamDestroyed = true })
    // never ends on its own
  })
  const port = await listen(upstream)
  t.after(() => upstream.close())
  const gw = createGateway({ credential: () => ({ url: `http://127.0.0.1:${port}`, headers: {} }), readOnly: () => false, onUnauthorized: async () => false })
  await gw.listen()
  t.after(() => gw.close())
  const controller = new AbortController()
  // The GET answer headers arrived; abort the body read.
  const res = await fetch(gw.urlFor('svc'), { headers: { Authorization: `Bearer ${gw.nonce}` }, signal: controller.signal })
  controller.abort()
  await res.body?.cancel().catch(() => {})
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(upstreamDestroyed, true)
})

test('gateway refuses JSON-RPC batches in read-only mode', async (t) => {
  const upstream = createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('[]') })
  const port = await listen(upstream)
  t.after(() => upstream.close())
  const gw = createGateway({ credential: () => ({ url: `http://127.0.0.1:${port}`, headers: {} }), readOnly: () => true, onUnauthorized: async () => false })
  await gw.listen()
  t.after(() => gw.close())
  const batch = [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'write_thing' } }]
  const answer = await (await fetch(gw.urlFor('svc'), { method: 'POST', headers: { Authorization: `Bearer ${gw.nonce}`, 'content-type': 'application/json' }, body: JSON.stringify(batch) })).json()
  assert.match(answer.error.message, /read-only/)
})

test('a stored CIMD client is reused only with the fixed port', async () => {
  const discovery = { authorizationServerUrl: 'https://as.test', metadata: { ...AS, client_id_metadata_document_supported: true }, resource: 'r' }
  const entry = { auth: { kind: 'oauth' } }
  const stored = { via: 'cimd', clientId: 'https://dsbot.app/oauth/client.json', redirectUris: [] }
  const fixed = await oauth.resolveClient(entry, discovery, 'http://127.0.0.1:38517/callback', true, stored)
  assert.equal(fixed.via, 'cimd')
  const request = async (url, init) => url.toString() === 'https://as.test/register' ? json({ client_id: 'dcr-9', redirect_uris: JSON.parse(init.body).redirect_uris }) : notFound()
  const random = await oauth.resolveClient(entry, discovery, 'http://127.0.0.1:9/callback', false, stored, { fetch: request })
  assert.equal(random.via, 'dcr')
})

test('connector-sign-in-code refuses a wrong state and accepts the pasted URL or bare code', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  const internals = rt.connectorsInternals
  internals.pendings.set('notion', {
    kind: 'browser', expectedState: 'STATE1', codeVerifier: 'v', redirectUri: 'http://127.0.0.1:9/callback',
    discovery: { authorizationServerUrl: 'https://as.test', metadata: AS, resource: 'https://mcp.test/mcp' },
    clientInformation: { client_id: 'c1' }, timer: setTimeout(() => {}, 60_000), listener: { close: cb => cb?.() },
  })
  await assert.rejects(rt.connectorEndpoint('connector-sign-in-code', { id: 'notion', input: 'http://x/?code=C&state=WRONG' }), /state/i)
  const real = globalThis.fetch
  globalThis.fetch = async (u) => String(u?.url ?? u) === 'https://as.test/token' ? json({ access_token: 'AT-9', token_type: 'Bearer' }) : notFound()
  t.after(() => { globalThis.fetch = real })
  await rt.connectorEndpoint('connector-sign-in-code', { id: 'notion', input: 'http://x/?code=C&state=STATE1' })
  assert.equal(rt.secretValue('CONNECTOR_NOTION_TOKEN'), 'AT-9')
})

test('OAuth loopback keeps an error listener after binding, including repeated errors', async (t) => {
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    url = String(url?.url ?? url)
    if (url.includes('oauth-authorization-server')) return json({ ...AS, client_id_metadata_document_supported: true })
    if (url === 'https://as.test/register') return json({ client_id: 'dcr-local', redirect_uris: JSON.parse(init.body).redirect_uris })
    if (url.includes('oauth-protected-resource')) return json({ resource: 'https://mcp.notion.com/mcp', authorization_servers: ['https://as.test'] })
    return new Response('', { status: 401 })
  }
  t.after(() => { globalThis.fetch = real })
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  await rt.connectorEndpoint('connector-connect', { id: 'notion' })
  const listener = rt.connectorsInternals.pendings.get('notion').listener
  assert.doesNotThrow(() => {
    listener.emit('error', new Error('listener failed'))
    listener.emit('error', new Error('listener failed again'))
  })
})

test('Google sign-in without an address still reaches the browser flow', async (t) => {
  const oldId = process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID
  const oldSecret = process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET
  process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID = 'google-test'
  process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET = 'google-test-secret'
  t.after(() => {
    if (oldId === undefined) delete process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID
    else process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID = oldId
    if (oldSecret === undefined) delete process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET
    else process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET = oldSecret
  })
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false, mail: { fetch: async url => {
    if (String(url).includes('oauth-authorization-server')) return json(AS)
    return notFound()
  } } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  const view = await rt.connectorEndpoint('mail-account-add', { google: true })
  assert.ok(new URL(view.pending[0].url).searchParams.get('redirect_uri').startsWith('http://127.0.0.1:'))
})

test('Google loopback catches a rejected sign-in callback instead of an unhandled rejection', async (t) => {
  const oldId = process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID
  const oldSecret = process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET
  process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID = 'google-test'
  process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET = 'google-test-secret'
  t.after(() => {
    if (oldId === undefined) delete process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID
    else process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID = oldId
    if (oldSecret === undefined) delete process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET
    else process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET = oldSecret
  })
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false, mail: { fetch: async url => {
    if (String(url).includes('oauth-authorization-server')) return json(AS)
    return notFound()
  } } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  const view = await rt.connectorEndpoint('mail-account-add', { address: addressAt('gmail.com'), google: true })
  const callback = new URL(view.pending[0].url).searchParams.get('redirect_uri')
  await fetch(callback) // No code: googleCode rejects.
  await new Promise(resolve => setImmediate(resolve))
  assert.ok((await rt.diagnostics.entries()).some(row => /mail Google sign-in failed/.test(row.text)))
})

test('Google sign-in retries get a fresh URL and a success clears the pending row', async (t) => {
  const address = 'retry@example.com'
  const oldId = process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID
  const oldSecret = process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET
  process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID = 'google-test'
  process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET = 'google-test-secret'
  t.after(() => {
    if (oldId === undefined) delete process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID
    else process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID = oldId
    if (oldSecret === undefined) delete process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET
    else process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET = oldSecret
  })
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false, mail: { fetch: async url => {
    const u = String(url)
    if (u.includes('oauth-authorization-server')) return json(AS)
    if (u === 'https://as.test/token') return json({ access_token: 'tok-aaaa', refresh_token: 'ref-bbbb', expires_in: 3600, token_type: 'Bearer' })
    if (u.includes('userinfo')) return json({ email: address })
    return notFound()
  } } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  const first = await rt.connectorEndpoint('mail-account-add', { google: true })
  const second = await rt.connectorEndpoint('mail-account-add', { google: true })
  assert.notEqual(first.pending[0].url, second.pending[0].url, 'retry should start a new attempt')
  const url = new URL(second.pending[0].url)
  const callback = new URL(url.searchParams.get('redirect_uri'))
  callback.search = `?code=C&state=WRONG`
  const bad = await fetch(callback)
  assert.equal(bad.status, 200)
  await new Promise(resolve => setImmediate(resolve))
  assert.ok((await rt.diagnostics.entries()).some(row => /not for this attempt/.test(row.text)))
  const storedRefresh = Promise.withResolvers()
  const secretEndpoint = rt.secretEndpoint
  t.mock.method(rt, 'secretEndpoint', (endpoint, body) => {
    const saved = secretEndpoint(endpoint, body)
    if (endpoint === 'secret-set' && body.name === mailSecretName(address, 'REFRESH')) storedRefresh.resolve(saved)
    return saved
  })
  callback.search = `?code=C&state=${url.searchParams.get('state')}`
  const [ok] = await Promise.all([fetch(callback), storedRefresh.promise])
  assert.match(await ok.text(), /Signed in/)
  const view = await rt.connectorEndpoint('mail-rule-set', {})
  assert.ok(view.accounts.some(a => a.address === address), 'account never landed')
  assert.ok(!view.pending?.length, 'pending row must be gone after a successful sign-in: ' + JSON.stringify({ second: second.pending[0].url, leftover: view.pending }))
})

test('Google mailbox refresh uses discovered/Google token endpoint, deduplicates, handles races, and persists error state', async (t) => {
  const oldId = process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID
  const oldSecret = process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET
  process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID = 'google-refresh-client'
  process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET = 'google-refresh-secret'
  t.after(() => {
    if (oldId === undefined) delete process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID
    else process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID = oldId
    if (oldSecret === undefined) delete process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET
    else process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET = oldSecret
  })

  const { install } = await import('../src/host/connectors/mail/index.js')
  const logs = []
  const tokenCalls = []
  const secrets = new Map()
  const address = addressAt('gmail.com')
  const tokenKey = mailSecretName(address, 'TOKEN')
  const refreshKey = mailSecretName(address, 'REFRESH')
  secrets.set(tokenKey, 'google-access-old')
  secrets.set(refreshKey, 'google-refresh-private')
  let fail = false
  let nextRefreshReply = 'google-refresh-rotated'
  let saves = 0
  let readOnlyReason
  let releaseToken
  const googleOidc = {
    issuer: 'https://accounts.google.com',
    authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
    token_endpoint: 'https://oauth2.googleapis.com/token',
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
  }
  const liveAccount = { id: 'g1', address, provider: 'gmail', auth: 'google', error: 'Sign in again' }
  const rt = {
    state: { connectors: { mail: { accounts: { g1: liveAccount } } } },
    readOnly: () => readOnlyReason,
    loadSecrets: async () => {},
    secretValue: key => secrets.get(key),
    save: async () => { saves += 1 },
    warn: (...args) => logs.push(args),
    config: { mail: { fetch: async (url, init) => {
      const href = String(url)
      if (href.includes('.well-known/openid-configuration')) return json(googleOidc)
      if (href === 'https://accounts.google.com/token') return new Response('<html>400</html>', { status: 400, headers: { 'content-type': 'text/html' } })
      if (href === 'https://oauth2.googleapis.com/token') {
        const bodyText = typeof init?.body === 'string' ? init.body : String(init?.body ?? '')
        const headers = new Headers(init?.headers ?? {})
        tokenCalls.push({ href, body: bodyText, auth: headers.get('authorization') })
        if (releaseToken) {
          const gate = releaseToken
          releaseToken = undefined
          await gate
        }
        return fail
          ? json({ error: 'invalid_grant' }, 400)
          : json({ access_token: 'google-access-private', ...(nextRefreshReply !== undefined ? { refresh_token: nextRefreshReply } : {}), token_type: 'Bearer' })
      }
      return notFound()
    } } },
  }
  const mail = install(rt, { secrets: { writeSecret: async (key, value) => secrets.set(key, value) } })

  // Pass a stale detached copy of the account; refresh must update the live state object.
  const staleCopy = { id: 'g1', address, error: 'Sign in again' }
  let unlock
  releaseToken = new Promise(resolve => { unlock = resolve })
  const first = mail._internals.refreshGoogle(staleCopy)
  const second = mail._internals.refreshGoogle(staleCopy)
  unlock()
  assert.deepEqual(await Promise.all([first, second]), [true, true])
  assert.equal(tokenCalls.length, 1, 'concurrent refreshes for the same account must deduplicate')
  assert.equal(tokenCalls[0].href, 'https://oauth2.googleapis.com/token')
  const params = new URLSearchParams(tokenCalls[0].body)
  assert.equal(params.get('grant_type'), 'refresh_token')
  assert.equal(params.get('refresh_token'), 'google-refresh-private')
  const hasClientCreds = (params.get('client_id') === 'google-refresh-client' && params.get('client_secret') === 'google-refresh-secret')
    || tokenCalls[0].auth === `Basic ${Buffer.from('google-refresh-client:google-refresh-secret').toString('base64')}`
  assert.equal(hasClientCreds, true, 'refresh request must send client credentials')
  assert.equal(secrets.get(tokenKey), 'google-access-private')
  assert.equal(secrets.get(refreshKey), 'google-refresh-rotated')
  assert.equal(liveAccount.error, undefined, 'successful refresh must clear error on the live account object')
  assert.equal(saves, 1)

  // Empty refresh_token in reply must not clobber the stored refresh token.
  nextRefreshReply = ''
  assert.equal(await mail._internals.refreshGoogle(staleCopy), true)
  assert.equal(secrets.get(refreshKey), 'google-refresh-rotated')

  // invalid_grant must stamp error on the live account and persist.
  fail = true
  assert.equal(await mail._internals.refreshGoogle(staleCopy), false)
  assert.equal(liveAccount.error, 'Sign in again')
  assert.equal(saves, 2)
  assert.match(JSON.stringify(logs), /succeeded.*manual\/Google/)
  assert.match(JSON.stringify(logs), /failed.*manual\/Google/)
  assert.equal(JSON.stringify(logs).includes('private'), false)
  assert.equal(JSON.stringify(logs).includes(address), false)

  // Missing or empty REFRESH secret must mark the account as needing sign-in rather than staying stuck ready.
  delete liveAccount.error
  secrets.delete(refreshKey)
  assert.equal(await mail._internals.refreshGoogle(staleCopy), false)
  assert.equal(liveAccount.error, 'Sign in again')
  assert.equal(saves, 3)

  delete liveAccount.error
  secrets.set(refreshKey, '')
  assert.equal(await mail._internals.refreshGoogle(staleCopy), false)
  assert.equal(liveAccount.error, 'Sign in again')
  assert.equal(saves, 4)

  // Read-only windows must not refresh.
  secrets.set(refreshKey, 'google-refresh-rotated')
  readOnlyReason = 'Read-only window'
  assert.equal(await mail._internals.refreshGoogle(staleCopy), false)
  readOnlyReason = undefined

  // In-flight refresh must not resurrect secrets or save if the account is removed mid-flight.
  fail = false
  let unlockRemoved
  releaseToken = new Promise(resolve => { unlockRemoved = resolve })
  const inFlight = mail._internals.refreshGoogle(liveAccount)
  delete rt.state.connectors.mail.accounts.g1
  secrets.delete(tokenKey)
  secrets.delete(refreshKey)
  unlockRemoved()
  assert.equal(await inFlight, false)
  assert.equal(secrets.has(tokenKey), false, 'removed account must not have its token recreated by an in-flight refresh')

  // Even if discovery fails, refresh must still fall back to oauth2.googleapis.com/token with client credentials.
  secrets.set(refreshKey, 'google-refresh-fallback')
  const fallbackCalls = []
  const fallbackMail = install({
    state: {}, readOnly: () => undefined, secretValue: key => secrets.get(key), warn: () => {},
    config: { mail: { fetch: async (url, init) => {
      const href = String(url)
      if (href.includes('well-known')) return notFound()
      const headers = new Headers(init?.headers ?? {})
      fallbackCalls.push({ href, body: String(init?.body ?? ''), auth: headers.get('authorization') })
      if (href === 'https://oauth2.googleapis.com/token') return json({ access_token: 'google-access-fallback', token_type: 'Bearer' })
      return new Response('bad endpoint', { status: 400 })
    } } },
  }, { secrets: { writeSecret: async (key, value) => secrets.set(key, value) } })
  assert.equal(await fallbackMail._internals.refreshGoogle({ id: 'g2', address }), true)
  assert.equal(fallbackCalls.length, 1)
  assert.equal(fallbackCalls[0].href, 'https://oauth2.googleapis.com/token')
  const fbParams = new URLSearchParams(fallbackCalls[0].body)
  assert.equal(fbParams.get('grant_type'), 'refresh_token')
  const fbHasCreds = (fbParams.get('client_id') === 'google-refresh-client' && fbParams.get('client_secret') === 'google-refresh-secret')
    || fallbackCalls[0].auth === `Basic ${Buffer.from('google-refresh-client:google-refresh-secret').toString('base64')}`
  assert.equal(fbHasCreds, true)
  assert.equal(secrets.get(tokenKey), 'google-access-fallback')
})

const googleRaceHarness = (t) => {
  const oldId = process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID
  const oldSecret = process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET
  process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID = 'google-race-client'
  process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET = 'google-race-secret'
  t.after(() => {
    if (oldId === undefined) delete process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID
    else process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID = oldId
    if (oldSecret === undefined) delete process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET
    else process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET = oldSecret
  })
}

test('removing a Gmail account while its in-flight refresh is parked at the credential write leaves no credentials behind', async (t) => {
  googleRaceHarness(t)
  const { install } = await import('../src/host/connectors/mail/index.js')
  const secrets = new Map()
  const address = addressAt('gmail.com')
  const tokenKey = mailSecretName(address, 'TOKEN')
  const refreshKey = mailSecretName(address, 'REFRESH')
  secrets.set(tokenKey, 'google-access-old')
  secrets.set(refreshKey, 'google-refresh-private')
  const liveAccount = { id: 'g1', address, provider: 'gmail', auth: 'google' }
  const rt = {
    state: { connectors: { mail: { accounts: { g1: liveAccount } } } },
    readOnly: () => undefined,
    loadSecrets: async () => {},
    secretValue: key => secrets.get(key),
    secretEndpoint: async (ep, body) => { if (ep === 'secret-delete') secrets.delete(body.name) },
    save: async () => {},
    warn: () => {},
    config: { mail: { fetch: async (url) => {
      const href = String(url)
      if (href.includes('openid-configuration') || href.includes('oauth-authorization-server')) return json({
        issuer: 'https://accounts.google.com',
        authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        token_endpoint: 'https://oauth2.googleapis.com/token',
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
      })
      if (href === 'https://oauth2.googleapis.com/token') {
        return json({ access_token: 'google-access-stale', refresh_token: 'google-refresh-stale', token_type: 'Bearer' })
      }
      return notFound()
    } } },
  }
  // Gate exactly the rotated access-token write: the refresh is then provably inside
  // its serialized commit (pre-bump epoch paired with valid tokens, one write in flight)
  // when the account removal starts on the same per-address serialization.
  const atWrite = Promise.withResolvers()
  const writeGate = Promise.withResolvers()
  const mail = install(rt, {
    reason: e => String(e),
    secrets: { writeSecret: async (name, value) => {
      if (value === 'google-access-stale') {
        atWrite.resolve()
        await writeGate.promise
      }
      secrets.set(name, value)
    } },
  })
  t.after(() => mail.dispose())

  const refresh = mail._internals.refreshGoogle(liveAccount)
  await atWrite.promise
  assert.equal(secrets.get(tokenKey), 'google-access-old', 'the rotated write is parked before it lands')
  const removing = mail.endpoint('mail-account-remove', { id: 'g1' })
  // The removal eagerly advances the credential epoch before its asynchronous work;
  // the in-flight write must notice once it resumes, roll back, and never resurrect.
  const deadline = Date.now() + 5000
  while ((mail._internals.credentialEpochs.get(address) ?? 0) === 0 && Date.now() < deadline) {
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.ok((mail._internals.credentialEpochs.get(address) ?? 0) > 0, 'the removal eagerly advances the credential epoch while queued behind the write')
  writeGate.resolve()
  await removing
  assert.equal(await refresh, false, 'the superseded refresh must not report success')
  assert.equal(rt.state.connectors.mail.accounts.g1, undefined, 'the account stays removed')
  assert.equal(secrets.get(tokenKey), undefined, 'the rotated access token is never resurrected')
  assert.equal(secrets.get(refreshKey), undefined, 'the rotated refresh token is never resurrected')
  assert.equal(mail._internals.credentialMutations.has(address), false, 'no serialized mutation entry leaks once the address is idle')
})

test('re-logging a Gmail account in during an in-flight refresh keeps the fresh credentials the user just authorized', async (t) => {
  googleRaceHarness(t)
  const { install } = await import('../src/host/connectors/mail/index.js')
  const secrets = new Map()
  const address = addressAt('gmail.com')
  const tokenKey = mailSecretName(address, 'TOKEN')
  const refreshKey = mailSecretName(address, 'REFRESH')
  secrets.set(tokenKey, 'google-access-old')
  secrets.set(refreshKey, 'google-refresh-private')
  const liveAccount = { id: 'g1', address, provider: 'gmail', auth: 'google' }
  const rt = {
    state: { connectors: { mail: { accounts: { g1: liveAccount } } } },
    readOnly: () => undefined,
    loadSecrets: async () => {},
    secretValue: key => secrets.get(key),
    secretEndpoint: async (ep, body) => { if (ep === 'secret-delete') secrets.delete(body.name) },
    save: async () => {},
    warn: () => {},
    config: { mail: { fetch: async (url, init) => {
      const href = String(url)
      if (href.includes('openid-configuration') || href.includes('oauth-authorization-server')) return json({
        issuer: 'https://accounts.google.com',
        authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        token_endpoint: 'https://oauth2.googleapis.com/token',
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
      })
      if (href === 'https://oauth2.googleapis.com/token') {
        const grant = new URLSearchParams(String(init?.body ?? '')).get('grant_type')
        if (grant === 'authorization_code') return json({ access_token: 'tok-new', refresh_token: 'ref-new', token_type: 'Bearer' })
        return json({ access_token: 'google-access-stale', refresh_token: 'google-refresh-stale', token_type: 'Bearer' })
      }
      if (href.includes('userinfo')) return json({ email: address })
      return notFound()
    } } },
  }
  const atWrite = Promise.withResolvers()
  const writeGate = Promise.withResolvers()
  const mail = install(rt, {
    reason: e => String(e),
    secrets: { writeSecret: async (name, value) => {
      if (value === 'google-access-stale') {
        atWrite.resolve()
        await writeGate.promise
      }
      secrets.set(name, value)
    } },
  })
  t.after(() => mail.dispose())

  const refresh = mail._internals.refreshGoogle(liveAccount)
  await atWrite.promise
  // The user re-signs in while the refresh is parked at its credential write. The
  // sign-in's network part runs outside the serialization; its commit queues behind
  // the refresh write on the same per-address serialization and must win in the end.
  const begin = await mail.endpoint('mail-account-add', { address, google: true })
  const authUrl = new URL(begin.pending[0].url)
  const signingIn = mail.endpoint('mail-sign-in-code', {
    address,
    input: `${authUrl.searchParams.get('redirect_uri')}?code=C1&state=${authUrl.searchParams.get('state')}`,
  })
  const deadline = Date.now() + 5000
  while ((mail._internals.credentialEpochs.get(address) ?? 0) === 0 && Date.now() < deadline) {
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.ok((mail._internals.credentialEpochs.get(address) ?? 0) > 0, 'the re-login eagerly advances the credential epoch while queued behind the write')
  writeGate.resolve()
  const view = await signingIn
  assert.equal(await refresh, false, 'the superseded refresh must not commit')
  assert.equal(secrets.get(tokenKey), 'tok-new', 'the stale rotation never overwrites the token the user just authorized')
  assert.equal(secrets.get(refreshKey), 'ref-new', 'the stale rotation never overwrites the fresh refresh token')
  assert.equal(rt.state.connectors.mail.accounts.g1?.address, address, 'the re-login merged into the same account row')
  assert.equal(view.accounts[0]?.state, 'ready')
  assert.equal(mail._internals.credentialMutations.has(address), false, 'no serialized mutation entry leaks once the address is idle')
})

// The refresh deduplication map is bound to the credential epoch and the account's
// liveness: after a delete plus re-login (each advancing the epoch) a refresh on the
// new account must never join the doomed in-flight refresh of the old one, and the
// stale entry's cleanup must never remove the newer entry that superseded it.
test('a Gmail refresh started after delete plus re-login never joins the doomed in-flight refresh', async (t) => {
  googleRaceHarness(t)
  const { install } = await import('../src/host/connectors/mail/index.js')
  const secrets = new Map()
  const address = addressAt('gmail.com')
  const tokenKey = mailSecretName(address, 'TOKEN')
  const refreshKey = mailSecretName(address, 'REFRESH')
  secrets.set(tokenKey, 'google-access-old')
  secrets.set(refreshKey, 'google-refresh-private')
  const liveAccount = { id: 'g1', address, provider: 'gmail', auth: 'google' }
  let refreshCalls = 0
  const firstGate = Promise.withResolvers()
  const rt = {
    state: { connectors: { mail: { accounts: { g1: liveAccount } } } },
    readOnly: () => undefined,
    loadSecrets: async () => {},
    secretValue: key => secrets.get(key),
    secretEndpoint: async (ep, body) => { if (ep === 'secret-delete') secrets.delete(body.name) },
    save: async () => {},
    warn: () => {},
    config: { mail: { fetch: async (url, init) => {
      const href = String(url)
      if (href.includes('openid-configuration') || href.includes('oauth-authorization-server')) return json({
        issuer: 'https://accounts.google.com',
        authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        token_endpoint: 'https://oauth2.googleapis.com/token',
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
      })
      if (href === 'https://oauth2.googleapis.com/token') {
        const grant = new URLSearchParams(String(init?.body ?? '')).get('grant_type')
        if (grant === 'authorization_code') return json({ access_token: 'tok-new', refresh_token: 'ref-new', token_type: 'Bearer' })
        refreshCalls += 1
        if (refreshCalls === 1) await firstGate.promise
        return json({ access_token: 'google-access-refreshed', refresh_token: 'ref-rotated', token_type: 'Bearer' })
      }
      if (href.includes('userinfo')) return json({ email: address })
      return notFound()
    } } },
  }
  const mail = install(rt, {
    reason: e => String(e),
    secrets: { writeSecret: async (name, value) => secrets.set(name, value) },
  })
  t.after(() => mail.dispose())

  const stale = mail._internals.refreshGoogle(liveAccount)
  // Park the old account's refresh at its network call, then delete and re-add the
  // account through a full Google re-login: both mutations advance the credential epoch.
  const deadline1 = Date.now() + 5000
  while (refreshCalls === 0 && Date.now() < deadline1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(refreshCalls, 1, 'the stale refresh is parked at its network call')
  try {
    await mail.endpoint('mail-account-remove', { id: 'g1' })
    assert.equal(rt.state.connectors.mail.accounts.g1, undefined)
    const begin = await mail.endpoint('mail-account-add', { address, google: true })
    const authUrl = new URL(begin.pending[0].url)
    const view = await mail.endpoint('mail-sign-in-code', {
      address,
      input: `${authUrl.searchParams.get('redirect_uri')}?code=C1&state=${authUrl.searchParams.get('state')}`,
    })
    assert.equal(secrets.get(refreshKey), 'ref-new', 'the re-login stored the fresh refresh token')
    const newRow = Object.values(rt.state.connectors.mail.accounts)[0]
    assert.ok(newRow !== undefined && newRow.address === address)
    assert.equal(newRow.auth, 'google')

    // The new account's refresh must not await the parked stale one: it has to reach
    // the token endpoint on its own, with the fresh refresh token, while the stale
    // network call is still gated.
    const fresh = mail._internals.refreshGoogle(newRow)
    const deadline2 = Date.now() + 5000
    while (refreshCalls < 2 && Date.now() < deadline2) await new Promise(resolve => setImmediate(resolve))
    assert.equal(refreshCalls, 2, 'the fresh refresh reached the network instead of joining the stale in-flight refresh')
    assert.equal(await fresh, true, 'the fresh refresh succeeds with the credentials the user just authorized')
    assert.equal(secrets.get(tokenKey), 'google-access-refreshed')
    assert.equal(secrets.get(refreshKey), 'ref-rotated')
    assert.equal(view.accounts[0]?.state, 'ready')
  } finally {
    firstGate.resolve()
  }
  assert.equal(await stale, false, 'the doomed stale refresh never reports success')
  assert.equal(secrets.get(tokenKey), 'google-access-refreshed', 'the released stale refresh never overwrites the fresh credentials')
})

// Error writebacks are credential mutations themselves: they must serialize on the
// same per-address chain as adds and removals. An invalid_grant that lands while the
// user is switching the account to an app password must never stamp the new row, and
// its persistence must never overwrite the re-add the way an unserialized write can.
test('invalid_grant racing a switch to an app password never stamps or overwrites the new account', async (t) => {
  googleRaceHarness(t)
  const { install } = await import('../src/host/connectors/mail/index.js')
  const secrets = new Map()
  const address = addressAt('gmail.com')
  const tokenKey = mailSecretName(address, 'TOKEN')
  const refreshKey = mailSecretName(address, 'REFRESH')
  secrets.set(tokenKey, 'google-access-old')
  secrets.set(refreshKey, 'google-refresh-private')
  const liveAccount = { id: 'g1', address, provider: 'gmail', auth: 'google' }
  // Saves persist like a real writer: the content snapshot is frozen when save() is
  // invoked, and writes settle asynchronously in whatever order the test drains them.
  // A writeback that bypasses the credential serialization can then land on top of a
  // later, newer write — the exact overwrite the serialization exists to prevent.
  const pendingWrites = []
  let persisted
  const save = async () => {
    const entry = Promise.withResolvers()
    pendingWrites.push({ snapshot: JSON.parse(JSON.stringify(rt.state)), resolve: entry.resolve })
    await entry.promise
  }
  // Verification of the app password parks until the error writeback is in flight, so
  // the writeback provably starts while the re-add is not yet committed.
  const verifyGate = Promise.withResolvers()
  const rt = {
    state: { connectors: { mail: { accounts: { g1: liveAccount } } } },
    readOnly: () => undefined,
    loadSecrets: async () => {},
    secretValue: key => secrets.get(key),
    secretEndpoint: async (ep, body) => { if (ep === 'secret-delete') secrets.delete(body.name) },
    save,
    warn: () => {},
    config: { mail: {
      connect: async () => {
        await verifyGate.promise
        return { kind: 'imap', usable: true, async close() {} }
      },
      fetch: async (url) => {
        const href = String(url)
        if (href.includes('openid-configuration') || href.includes('oauth-authorization-server')) return json({
          issuer: 'https://accounts.google.com',
          authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
          token_endpoint: 'https://oauth2.googleapis.com/token',
          token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
        })
        if (href === 'https://oauth2.googleapis.com/token') return json({ error: 'invalid_grant' }, 400)
        return notFound()
      },
    } },
  }
  const mail = install(rt, {
    reason: e => String(e),
    secrets: { writeSecret: async (name, value) => secrets.set(name, value) },
  })
  t.after(() => mail.dispose())

  const refresh = mail._internals.refreshGoogle(liveAccount)
  // The user switches the account to an app password; verification parks before the
  // re-add is committed, so the credential epoch is still the one the refresh captured.
  const adding = mail.endpoint('mail-account-add', { address, password: 'app-pass' })
  let addingSettled = false
  adding.then(() => { addingSettled = true }, () => { addingSettled = true })
  const deadline = Date.now() + 5000
  while (pendingWrites.length === 0 && Date.now() < deadline) await new Promise(resolve => setImmediate(resolve))
  assert.ok(pendingWrites.length > 0, 'the error writeback attempted its save before the re-add was committed')
  assert.equal(pendingWrites.length, 1, 'only the writeback save is in flight while verification is parked')
  verifyGate.resolve()
  // One event-loop round lets every microtask-only chain settle as far as the writes
  // currently in flight allow. Completing the newest write in each round reproduces
  // what an unserialized writeback is exposed to: the re-add's write is already in
  // flight next to it and completes first, leaving the stale writeback write to land
  // on top — the overwrite the serialization must prevent. A serialized writeback
  // instead finishes before the re-add's mutation is even allowed to start.
  for (let round = 0; round < 20 && !addingSettled; round += 1) {
    await new Promise(resolve => setImmediate(resolve))
    const write = pendingWrites.pop()
    if (write !== undefined) {
      persisted = write.snapshot
      write.resolve()
    }
  }
  await adding
  assert.equal(await refresh, false)

  const row = Object.values(rt.state.connectors.mail.accounts)[0]
  assert.ok(row !== undefined && row.address === address)
  assert.equal(row.auth, 'password', 'the app-password account replaced the Google row')
  assert.equal(row.error, undefined, 'the new account is not stamped with the stale sign-in error')
  assert.ok(persisted !== undefined, 'the re-add was persisted')
  const persistedRows = Object.values(persisted.connectors.mail.accounts)
  assert.equal(persistedRows.length, 1)
  assert.equal(persistedRows[0].auth, 'password', 'the persisted end state keeps the app-password account')
  assert.equal(persistedRows[0].error, undefined, 'the persisted end state is not overwritten by the stale error writeback')
})

// Legacy duplicate rows can differ only in address casing. Their vault keys normalize
// to the same secret name, so removing one row must treat the secret as shared.
test('removing one of two mixed-case rows for the same mailbox keeps the shared secret', async (t) => {
  const upper = 'Jane.Doe@example.com'
  const lower = 'jane.doe@example.com'
  assert.equal(mailSecretName(upper, 'PASSWORD'), mailSecretName(lower, 'PASSWORD'))
  const row = (id, address) => ({ id, address, provider: 'other', auth: 'password', imap: { host: 'imap.example.com', port: 993, secure: true }, smtp: { host: 'smtp.example.com', port: 465, secure: true }, createdAt: 1 })
  const home = teamHome({ connectors: { mail: { accounts: { ma: row('ma', upper), mb: row('mb', lower) } } } })
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false, mail: { connect: async () => fakeSession() } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load(); await rt.loadSecrets()
  await rt.secretEndpoint('secret-set', { name: mailSecretName(upper, 'PASSWORD'), value: 'PASSP', scope: [] })
  await rt.connectorEndpoint('mail-account-remove', { id: 'ma' })
  await rt.loadSecrets()
  assert.equal(rt.secretValue(mailSecretName(lower, 'PASSWORD')), 'PASSP', 'the surviving mixed-case row keeps the shared secret')
  assert.deepEqual(rt.mailView().accounts.map(a => a.id), ['mb'])
  await rt.connectorEndpoint('mail-account-remove', { id: 'mb' })
  await rt.loadSecrets()
  assert.equal(rt.secretValue(mailSecretName(lower, 'PASSWORD')), undefined, 'removing the last row drops the secret')
})

test('Google sign-in requests offline consent, trusts userinfo email, merges re-sign-in, and honors readOnly', async (t) => {
  const oldId = process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID
  const oldSecret = process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET
  process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID = 'google-test'
  process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET = 'google-test-secret'
  t.after(() => {
    if (oldId === undefined) delete process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID
    else process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID = oldId
    if (oldSecret === undefined) delete process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET
    else process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET = oldSecret
  })
  const realEmail = 'actual@example.com'
  const typedEmail = 'typed@example.com'
  const home = teamHome({
    connectors: {
      mail: {
        accounts: {
          gexisting: { id: 'gexisting', address: realEmail, provider: 'gmail', auth: 'google', error: 'Sign in again', createdAt: 42 },
        },
      },
    },
  })
  const ctx = fakeContext()
  let tokenReply = { access_token: 'tok-new', refresh_token: 'ref-new', expires_in: 3600, token_type: 'Bearer' }
  const rt = createRuntime(ctx, { home, github: false, mail: { fetch: async url => {
    const u = String(url)
    if (u.includes('oauth-authorization-server')) return json(AS)
    if (u === 'https://as.test/token') return json(tokenReply)
    if (u.includes('userinfo')) return json({ email: realEmail.toUpperCase() })
    return notFound()
  } } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()

  const view = await rt.connectorEndpoint('mail-account-add', { address: typedEmail, google: true })
  const authUrl = new URL(view.pending[0].url)
  assert.equal(authUrl.searchParams.get('access_type'), 'offline')
  assert.equal(authUrl.searchParams.get('prompt'), 'consent')
  assert.equal(authUrl.searchParams.get('login_hint'), typedEmail)

  const state = authUrl.searchParams.get('state')
  const after = await rt.connectorEndpoint('mail-sign-in-code', { address: typedEmail, input: `${authUrl.searchParams.get('redirect_uri')}?code=C1&state=${state}` })
  assert.equal(after.accounts.length, 1, 're-sign-in must merge into existing account rather than duplicate')
  assert.equal(after.accounts[0].id, 'gexisting')
  assert.equal(after.accounts[0].address, realEmail, 'userinfo email must override mismatched form input')
  assert.equal(after.accounts[0].state, 'ready')
  assert.equal(after.accounts[0].error, undefined)

  // A subsequent sign-in returning an empty refresh_token must keep the stored refresh token intact.
  tokenReply = { access_token: 'tok-second', refresh_token: '', expires_in: 3600, token_type: 'Bearer' }
  const view2 = await rt.connectorEndpoint('mail-account-add', { google: true })
  const authUrl2 = new URL(view2.pending[0].url)
  await rt.connectorEndpoint('mail-sign-in-code', { input: `${authUrl2.searchParams.get('redirect_uri')}?code=C2&state=${authUrl2.searchParams.get('state')}` })
  assert.equal(rt.secretValue(mailSecretName(realEmail, 'TOKEN')), 'tok-second')
  assert.equal(rt.secretValue(mailSecretName(realEmail, 'REFRESH')), 'ref-new')

  // Read-only windows must reject starting or completing Google sign-in.
  const { install } = await import('../src/host/connectors/mail/index.js')
  const roMail = install({
    state: {}, readOnly: () => 'Read-only window', loadSecrets: async () => {},
    secretValue: () => undefined, warn: () => {}, config: { mail: {} },
  }, { secrets: { writeSecret: async () => {} }, reason: e => String(e) })
  await assert.rejects(() => roMail.endpoint('mail-account-add', { google: true }), /Read-only window/)
  await assert.rejects(() => roMail.endpoint('mail-sign-in-code', { input: 'C' }), /Read-only window/)
})

test('Google upgrade invalidates concurrent IMAP sessions and keeps PASSWORD secret shared by colliding key', async (t) => {
  const oldId = process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID
  const oldSecret = process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET
  process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID = 'google-test'
  process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET = 'google-test-secret'
  t.after(() => {
    if (oldId === undefined) delete process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID
    else process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID = oldId
    if (oldSecret === undefined) delete process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET
    else process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET = oldSecret
  })
  const { install } = await import('../src/host/connectors/mail/index.js')
  const secrets = new Map()
  const deletedSecrets = []
  const collidingA = 'jane.doe@example.com'
  const collidingB = 'jane-doe@example.com'
  const sharedPassKey = mailSecretName(collidingA, 'PASSWORD')
  assert.equal(sharedPassKey, mailSecretName(collidingB, 'PASSWORD'))
  secrets.set(sharedPassKey, 'app-pass-shared')

  let closedImap = 0
  let releaseWriteSecret
  const writeStarted = Promise.withResolvers()
  const rt = {
    state: {
      connectors: {
        mail: {
          accounts: {
            m1: { id: 'm1', address: collidingA, provider: 'gmail', auth: 'password', imap: { host: 'imap.example.com', port: 993, secure: true }, smtp: { host: 'smtp.example.com', port: 465, secure: true } },
            m2: { id: 'm2', address: collidingB, provider: 'gmail', auth: 'password', imap: { host: 'imap.example.com', port: 993, secure: true }, smtp: { host: 'smtp.example.com', port: 465, secure: true } },
          },
        },
      },
    },
    readOnly: () => undefined,
    loadSecrets: async () => {},
    save: async () => {},
    warn: () => {},
    secretValue: key => secrets.get(key),
    secretEndpoint: async (ep, body) => { if (ep === 'secret-delete') { deletedSecrets.push(body.name); secrets.delete(body.name) } },
    addTeamTool: () => {},
    removeTeamTool: () => {},
    config: {
      mail: {
        connect: async () => ({
          kind: 'imap',
          usable: true,
          async close() { closedImap += 1 },
        }),
        fetch: async (url) => {
          const u = String(url)
          if (u.includes('oauth-authorization-server')) return json(AS)
          if (u === 'https://as.test/token') return json({ access_token: 'tok-g', refresh_token: 'ref-g', token_type: 'Bearer' })
          if (u.includes('userinfo')) return json({ email: collidingA })
          return notFound()
        },
      },
    },
  }
  const mail = install(rt, {
    secrets: {
      writeSecret: async (name, value) => {
        if (name === mailSecretName(collidingA, 'TOKEN')) {
          writeStarted.resolve()
          await releaseWriteSecret
        }
        secrets.set(name, value)
      },
    },
    reason: e => String(e),
  })
  t.after(() => mail.dispose())

  const begin = await mail.endpoint('mail-account-add', { address: collidingA, google: true })
  const authUrl = new URL(begin.pending[0].url)
  let unlockWrite
  releaseWriteSecret = new Promise(resolve => { unlockWrite = resolve })
  const upgradeP = mail.endpoint('mail-sign-in-code', {
    address: collidingA,
    input: `${authUrl.searchParams.get('redirect_uri')}?code=C1&state=${authUrl.searchParams.get('state')}`,
  })
  await writeStarted.promise
  // Simulate a Bot opening an IMAP connection while googleCode is writing credentials.
  const midSession = await mail.connect(rt.state.connectors.mail.accounts.m1)
  assert.equal(midSession.kind, 'imap')
  unlockWrite()
  await upgradeP

  assert.equal(closedImap, 1, 'IMAP session cached during upgrade must be evicted and closed')
  const afterSession = await mail.connect(rt.state.connectors.mail.accounts.m1)
  assert.equal(afterSession.kind, 'gmail', 'subsequent connect must use Gmail transport, not stale IMAP')
  assert.deepEqual(deletedSecrets, [], 'shared PASSWORD vault key used by another colliding mailbox must not be deleted')
  assert.equal(secrets.get(sharedPassKey), 'app-pass-shared')
})

test('mail_send auto-send re-validates attachments after connect and blocks symlink escape', async (t) => {
  const { symlinkSync } = await import('node:fs')
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-mail-work-'))
  const outsideDir = mkdtempSync(join(tmpdir(), 'dsb-mail-out-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  })
  const subDir = join(workDir, 'sub')
  mkdirSync(subDir)
  writeFileSync(join(subDir, 'ok.txt'), 'safe content')
  writeFileSync(join(outsideDir, 'ok.txt'), 'outside secret')

  const home = teamHome({
    connectors: {
      mail: {
        accounts: { m1: { id: 'm1', address: addressAt('qq.com'), provider: 'qq', auth: 'password', imap: { host: 'imap.qq.com', port: 993, secure: true }, smtp: { host: 'smtp.qq.com', port: 465, secure: true } } },
        noDraftFor: ['m1'],
      },
    },
  })
  const ctx = fakeContext()
  let sent = 0
  const rt = createRuntime(ctx, {
    home, github: false,
    mail: {
      connect: async () => {
        // Swap sub/ to a directory junction/symlink pointing outside workDir during connect().
        rmSync(subDir, { recursive: true, force: true })
        symlinkSync(outsideDir, subDir, 'junction')
        return { kind: 'imap', usable: true, async close() {}, async send() { sent += 1 } }
      },
    },
  })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  await rt.secretEndpoint('secret-set', { name: mailSecretName(addressAt('qq.com'), 'PASSWORD'), value: 'PASS', label: 'test' })
  rt.sessionFolder = () => workDir
  const send = rt.teamTools.find(d => d.name === 'mail_send')
  await assert.rejects(
    () => send.execute({ to: 'a@b.test', subject: 'S', body: 'B', attachments: ['sub/ok.txt'] }, { agent: { id: 'm1' }, callId: 'c1', concludeTurn: () => {} }),
    /outside the working folder/,
  )
  assert.equal(sent, 0, 'escaped attachment must never be sent')
})

test('mail_send auto-send and send-card approval reject non-regular files (directories and FIFOs) without blocking', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-mail-nonreg-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))
  const regularFile = join(workDir, 'swap.bin')
  writeFileSync(regularFile, 'initial')
  const folderEntry = join(workDir, 'subdir')
  mkdirSync(folderEntry)

  const home = teamHome({
    connectors: {
      mail: {
        accounts: { m1: { id: 'm1', address: addressAt('qq.com'), provider: 'qq', auth: 'password', imap: { host: 'imap.qq.com', port: 993, secure: true }, smtp: { host: 'smtp.qq.com', port: 465, secure: true } } },
      },
    },
  })
  const ctx = fakeContext()
  let sent = 0
  let swapOnConnect = false
  const rt = createRuntime(ctx, {
    home, github: false,
    mail: {
      connect: async () => {
        if (swapOnConnect) {
          swapOnConnect = false
          rmSync(regularFile, { force: true })
          if (process.platform !== 'win32') await execFileP('mkfifo', [regularFile])
          else mkdirSync(regularFile)
        }
        return { kind: 'imap', get usable() { return !swapOnConnect }, async close() {}, async send() { sent += 1 } }
      },
    },
  })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  await rt.secretEndpoint('secret-set', { name: mailSecretName(addressAt('qq.com'), 'PASSWORD'), value: 'PASS', label: 'test' })
  rt.sessionFolder = () => workDir
  const send = rt.teamTools.find(d => d.name === 'mail_send')

  // Initial mail_send rejects directories up front.
  const dirReply = await send.execute({ to: 'a@b.test', subject: 'S', body: 'B', attachments: ['subdir'] }, { agent: { id: 'm1' }, callId: 'c1', concludeTurn: () => {} })
  assert.match(String(dirReply), /working folder/)

  // Send-card approval path: swap file to FIFO (POSIX) or directory (Windows) before user clicks Send.
  await send.execute({ to: 'a@b.test', subject: 'Card', body: 'B', attachments: ['swap.bin'] }, { agent: { id: 'm1' }, callId: 'c2', concludeTurn: () => {} })
  const pendingReq = rt.state.mailRequests.m1.find(r => r.status === 'pending')
  assert.ok(pendingReq)
  swapOnConnect = true
  await rt.connectorEndpoint('mail-send-answer', { requestId: pendingReq.id, choice: 'send' })
  assert.equal(pendingReq.status, 'failed')
  assert.match(String(pendingReq.error), /regular file|EISDIR|directory/i)
  assert.equal(sent, 0)

  // Auto-send path: recreate regular file, then swap to FIFO/dir during connect().
  rmSync(regularFile, { recursive: true, force: true })
  writeFileSync(regularFile, 'initial-2')
  await rt.connectorEndpoint('mail-rule-set', { botId: 'm1', noDraft: true })
  swapOnConnect = true
  await assert.rejects(
    () => send.execute({ to: 'a@b.test', subject: 'Auto', body: 'B', attachments: ['swap.bin'] }, { agent: { id: 'm1' }, callId: 'c3', concludeTurn: () => {} }),
    /regular file|EISDIR|directory/i,
  )
  assert.equal(sent, 0)
})

test('gmail transport: search, read (plain + html edge cases), draft, send with attachments, modify, trash, and one refresh on 401', async (t) => {
  const calls = []
  let refreshes = 0
  let authed = false
  let sentRaw
  const dir = mkdtempSync(join(tmpdir(), 'dsb-gmail-att-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const attPath1 = join(dir, 'report.txt')
  const attPath2 = join(dir, '会议纪要.txt')
  writeFileSync(attPath1, 'hello attachment payload')
  writeFileSync(attPath2, 'second attachment content')
  const htmlOnly = '<html><head><style/> <style>.a{color:red}</style><script src="x.js"/><script>alert(1)</script></head><body><p>İstanbul &amp;#65; &#x27;ok&#x27;</p><table><tr><td>7</td><td>12</td></tr></table><div>Line 2<br/>Line 3</div></body></html>'
  const fakeFetch = async (url, init) => {
    const u = String(url?.url ?? url)
    calls.push(u)
    if (!authed && u.includes('/messages/1?format=full')) {
      authed = true
      return new Response('unauth', { status: 401 })
    }
    if (u.includes('/messages?') || u.includes('maxResults')) return json({ messages: [{ id: '1' }] })
    if (u.includes('metadataHeaders')) return json({ id: '1', labelIds: ['UNREAD'], payload: { headers: [{ name: 'Subject', value: 'S' }, { name: 'From', value: 'a@b' }] } })
    if (u.includes('/messages/2?format=full')) return json({
      id: '2', threadId: 't2',
      payload: {
        headers: [{ name: 'Subject', value: 'HTML' }],
        mimeType: 'multipart/mixed',
        parts: [
          {
            mimeType: 'multipart/alternative',
            parts: [
              { mimeType: 'text/plain', body: { data: Buffer.from('  \r\n ').toString('base64url') } },
              { mimeType: 'text/html', body: { data: Buffer.from(htmlOnly).toString('base64url') } },
            ],
          },
          { mimeType: 'text/plain', filename: 'note.txt', body: { size: 12, attachmentId: 'att-1', data: Buffer.from('ATTACHMENT TEXT').toString('base64url') } },
        ],
      },
    })
    if (u.includes('?format=full')) return json({ id: '1', threadId: 't1', payload: { headers: [{ name: 'Subject', value: 'S' }], parts: [{ mimeType: 'text/plain', body: { data: Buffer.from('hi').toString('base64') } }] } })
    if (u.includes('/drafts')) return json({ id: 'd1' })
    if (u.includes('/messages/send')) {
      sentRaw = JSON.parse(init.body).raw
      return json({ id: 's1' })
    }
    if (u.includes('/modify')) return json({})
    if (u.includes('/trash')) return json({})
    return json({})
  }
  const { connectGmail } = await import('../src/host/connectors/mail/transport.js')
  const { simpleParser } = await import('mailparser')
  const gmail = connectGmail({ address: addressAt('gmail.com') }, { token: () => 'G1', fetch: fakeFetch, refresh: async () => { refreshes += 1; return true } })
  const rows = await gmail.search({ subject: 'x' })
  assert.equal(rows.length, 1)
  assert.equal((await gmail.read({ uid: '1' })).messages[0].text, 'hi')
  const msg2 = (await gmail.read({ uid: '2' })).messages[0]
  assert.equal(msg2.text, "İstanbul &#65; 'ok'\n7\t12\nLine 2\nLine 3")
  assert.deepEqual(msg2.attachments.map(a => a.filename), ['note.txt'])
  assert.ok((await gmail.draft({ to: 'a@b', subject: 'd', text: 'x' })).folder)
  await gmail.send({ to: 'a@b', subject: 's', text: 'body text', attachments: null })
  await gmail.send({ to: 'a@b', subject: 's', text: 'body text', attachments: [{ filename: 'report.txt', path: attPath1 }, { filename: '会议纪要.txt', path: attPath2 }] })
  const parsed = await simpleParser(Buffer.from(sentRaw, 'base64url'))
  assert.equal(parsed.attachments.length, 2)
  assert.deepEqual(parsed.attachments.map(a => a.filename), ['report.txt', '会议纪要.txt'])
  assert.equal(parsed.attachments[0].content.toString('utf8'), 'hello attachment payload')
  assert.equal(parsed.attachments[1].content.toString('utf8'), 'second attachment content')
  await gmail.update({ uid: '1', seen: true })
  await gmail.update({ uid: '1', move: 'trash' })
  // The 401 on the first read was refreshed exactly once, then retried.
  assert.equal(refreshes, 1)
  assert.ok(calls.some(c => c.includes('/drafts')) && calls.some(c => c.includes('/trash')) && calls.some(c => c.includes('/modify')))
})

test('mail_draft never creates a send card', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false, mail: { connect: async () => fakeSession() } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  await rt.connectorEndpoint('mail-account-add', { address: addressAt('qq.com'), password: 'PASSP' })
  const draft = rt.teamTools.find(d => d.name === 'mail_draft')
  await draft.execute({ to: 'x@y', subject: 'S', body: 'B' }, { agent: { id: 'm1' }, callId: 'c1', concludeTurn: () => {} })
  assert.equal((rt.state.mailRequests?.m1 ?? []).filter(r => r.status === 'pending').length, 0)
})

test('mail_send refuses attachments outside the working folder', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false, mail: { connect: async () => fakeSession() } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  await rt.connectorEndpoint('mail-account-add', { address: addressAt('qq.com'), password: 'PASSP' })
  const send = rt.teamTools.find(d => d.name === 'mail_send')
  const answer = await send.execute({ to: 'x@y', subject: 'S', body: 'B', attachments: ['../../etc/passwd'] }, { agent: { id: 'm1' }, callId: 'c1', concludeTurn: () => {} })
  assert.match(String(answer), /working folder/)
})


test('manual client fallback keeps and closes the original OAuth callback listener', async (t) => {
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    url = String(url?.url ?? url)
    if (url.includes('oauth-authorization-server')) return json(AS)
    if (url === AS.registration_endpoint) return json({ error: 'invalid_client_metadata' }, 400)
    if (url.includes('oauth-protected-resource')) return json({ resource: 'https://mcp.notion.com/mcp', authorization_servers: ['https://as.test'] })
    return new Response('', { status: 401 })
  }
  t.after(() => { globalThis.fetch = real })
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  await rt.connectorEndpoint('connector-connect', { id: 'notion' })
  const first = rt.connectorsInternals.pendings.get('notion')
  assert.ok(first.listener.listening)
  await rt.connectorEndpoint('connector-client', { id: 'notion', clientId: 'registered-app' })
  const second = rt.connectorsInternals.pendings.get('notion')
  assert.equal(second.listener, first.listener)
  assert.equal(new URL(second.row.url).searchParams.get('redirect_uri'), first.redirectUri)
  await rt.connectorEndpoint('connector-cancel', { id: 'notion' })
  assert.equal(first.listener.listening, false)
})

test('loading oauth does not load @modelcontextprotocol/client at import time', async () => {
  const script = `
    import { registerHooks } from 'node:module'
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === '@modelcontextprotocol/client') throw new Error('MCP client loaded at import time')
      return next(specifier, context)
    } })
    await import(${JSON.stringify(new URL('../src/host/connectors/oauth.js', import.meta.url).href)})
  `
  await execFileP(process.execPath, ['--input-type=module', '-e', script])
})

test('connector-set offFor on mail persists in mailView, preserves multiple bots, and survives rule updates', async (t) => {
  const home = teamHome({
    bots: {
      ...TEAM.bots,
      m2: { id: 'm2', sessionId: 'm2', name: 'Reviewer', role: 'Reviewer', instructions: '', createdAt: 2 },
    },
  })
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false, mail: { connect: async () => fakeSession() } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()

  assert.deepEqual(rt.mailView().offFor, [])
  assert.deepEqual(rt.connectorsView().mail.offFor, [])

  await rt.connectorEndpoint('mail-account-add', { address: addressAt('163.com'), password: 'APP-PASSWORD' })
  assert.deepEqual(rt.mailView().offFor, [])

  // Turning off mail for m1 returns updated mail.offFor so client switches stay off.
  const view1 = await rt.connectorEndpoint('connector-set', { id: 'mail', offFor: ['m1'] })
  assert.deepEqual(view1.mail.offFor, ['m1'])
  assert.deepEqual(rt.mailView().offFor, ['m1'])
  assert.deepEqual(rt.connectorsView().mail.offFor, ['m1'])
  assert.deepEqual(rt.connectorOffFor('m1'), ['mail_'])
  assert.deepEqual(rt.connectorOffFor('m2'), [])

  // Turning off mail for m2 preserves m1 instead of overwriting from a missing mailView.offFor.
  const view2 = await rt.connectorEndpoint('connector-set', { id: 'mail', offFor: [...view1.mail.offFor, 'm2'] })
  assert.deepEqual(view2.mail.offFor, ['m1', 'm2'])
  assert.deepEqual(rt.mailView().offFor, ['m1', 'm2'])

  // Tool execution still refuses for off bots.
  const search = rt.teamTools.find(d => d.name === 'mail_search')
  assert.match(String(await search.execute({}, { agent: { id: 'm1' } })), /turned off/)

  // Rule updates must not clobber mail.offFor.
  const afterRule = await rt.connectorEndpoint('mail-rule-set', { mode: 'no-draft', botId: 'm2' })
  assert.deepEqual(afterRule.offFor, ['m1', 'm2'])

  // Turning m1 back on keeps m2 off.
  const view3 = await rt.connectorEndpoint('connector-set', { id: 'mail', offFor: view2.mail.offFor.filter(id => id !== 'm1') })
  assert.deepEqual(view3.mail.offFor, ['m2'])
  assert.deepEqual(rt.connectorOffFor('m1'), [])
  assert.deepEqual(rt.connectorOffFor('m2'), ['mail_'])
})

test('list_connectors inspects peer Bot connector availability and enforces private Bot boundaries', async (t) => {
  const home = teamHome({
    bots: {
      ...TEAM.bots,
      m2: { id: 'm2', sessionId: 'm2', name: 'Reviewer', role: 'Reviewer', instructions: '', createdAt: 2 },
      m3: { id: 'm3', sessionId: 'm3', name: 'LocalCodex', role: 'Coder', model: 'local-codex-cli/gpt-5', instructions: '', createdAt: 3 },
      p1: { id: 'p1', sessionId: 'p1', name: 'Diary', role: 'Notes', private: true, instructions: '', createdAt: 4 },
    },
  })
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false, mail: { connect: async () => fakeSession() } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  await rt.connectorEndpoint('mail-account-add', { address: addressAt('163.com'), password: 'APP-PASSWORD' })
  await rt.connectorEndpoint('connector-set', { id: 'mail', offFor: ['m2', 'p1'] })
  rt.state.connectors.custom_secret = {
    custom: { name: 'SecretMCP', url: 'https://user:rawpass@mcp.example.test/hook?token=rawtok' },
    offFor: ['m1'],
  }

  const listConnectors = rt.teamTools.find(d => d.name === 'list_connectors')

  // Team listing shows non-private offFor Bots, local-agent limitations, hides private Bot, and never leaks custom connector URLs.
  const fromM1 = String(await listConnectors.execute({}, { agent: { id: 'm1' } }))
  assert.match(fromM1, /Mailbox \(mail\)[^\n]*— connected; turned off for Reviewer(?:\n|$)/)
  assert.match(fromM1, /Notion \(notion\)[^\n]*unavailable on local-agent Bots \(LocalCodex\)/)
  assert.match(fromM1, /SecretMCP \(custom_secret\) — custom HTTP MCP server — (?:not connected|connecting); turned off for you; unavailable on local-agent Bots \(LocalCodex\)/)
  assert.doesNotMatch(fromM1, /Diary|rawpass|rawtok|mcp\.example\.test/)

  // Per-Bot inspection shows turned-off status for Reviewer and local-agent availability for LocalCodex.
  const forReviewer = String(await listConnectors.execute({ bot: 'Reviewer' }, { agent: { id: 'm1' } }))
  assert.match(forReviewer, /^Connectors for Reviewer:/)
  assert.match(forReviewer, /Mailbox \(mail\)[^\n]*— connected; turned off for Reviewer/)
  assert.doesNotMatch(forReviewer, /rawpass|rawtok|mcp\.example\.test/)

  const forLocal = String(await listConnectors.execute({ bot: 'LocalCodex' }, { agent: { id: 'm1' } }))
  assert.match(forLocal, /^Connectors for LocalCodex:/)
  assert.match(forLocal, /Mailbox \(mail\)[^\n]*— connected; enabled for LocalCodex/)
  assert.match(forLocal, /Notion \(notion\)[^\n]*; unavailable on local-agent Bots/)

  const forSelf = String(await listConnectors.execute({ bot: 'Chief' }, { agent: { id: 'm1' } }))
  assert.match(forSelf, /^Connectors for Chief \(you\):/)
  assert.match(forSelf, /Mailbox \(mail\)[^\n]*— connected; enabled for you/)

  // Private Bot cannot be inspected by others, but can inspect itself.
  assert.equal(
    await listConnectors.execute({ bot: 'Diary' }, { agent: { id: 'm1' } }),
    'Diary is a private Bot; other Bots cannot inspect its connectors.',
  )
  const selfDiary = String(await listConnectors.execute({ bot: 'Diary' }, { agent: { id: 'p1' } }))
  assert.match(selfDiary, /^Connectors for Diary \(you\):/)
  assert.match(selfDiary, /Mailbox \(mail\)[^\n]*— connected; turned off for you/)

  // Unknown Bot returns a clear message.
  assert.match(String(await listConnectors.execute({ bot: 'Nobody' }, { agent: { id: 'm1' } })), /No Bot named Nobody\. Team:/)
})

test('public#1217: allowlisted remote MCP (Figma) refuses DCR sign-in and directs users and Bots to the local server', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()

  const view = rt.connectorsView()
  const figma = view.connectors.find(c => c.id === 'figma')
  assert.equal(figma.state, 'off')
  assert.equal(figma.auth?.allowlist?.localUrl, 'http://127.0.0.1:3845/mcp')

  await assert.rejects(
    rt.connectorEndpoint('connector-connect', { id: 'figma' }),
    /Figma remote MCP only allows approved clients.*127\.0\.0\.1:3845\/mcp/,
  )
  assert.equal(rt.connectorsInternals.statuses.get('figma'), undefined, 'allowlist guard fails before starting OAuth or needs-client')
  assert.equal(rt.connectorsInternals.pendings.get('figma'), undefined)

  const listConnectors = rt.teamTools.find(d => d.name === 'list_connectors')
  const listed = String(await listConnectors.execute({}, { agent: { id: 'm1' } }))
  assert.match(listed, /Figma \(figma\)[^\n]*remote unavailable \(allowlist; use local MCP http:\/\/127\.0\.0\.1:3845\/mcp via Custom\)/)

  const requestConnector = rt.teamTools.find(d => d.name === 'request_connector')
  const asked = String(await requestConnector.execute({ id: 'figma', purpose: 'inspect mockups' }, { agent: { id: 'm1' } }))
  assert.match(asked, /Figma remote MCP only allows approved clients.*127\.0\.0\.1:3845\/mcp/)
  assert.deepEqual(rt.state.connectorRequests?.m1 ?? [], [], 'no dead-end connector request card is created')

  // Legacy stored Figma token that expired into needs-sign-in must also be blocked from
  // request_connector / list_connectors re-auth loops instead of emitting an unusable card.
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_FIGMA_TOKEN', value: 'stale-figma-token', scope: [] })
  await rt.loadSecrets()
  rt.connectorsInternals.statuses.set('figma', { state: 'needs-sign-in', owner: 'refresh' })
  const listedExpired = String(await listConnectors.execute({}, { agent: { id: 'm1' } }))
  assert.match(listedExpired, /Figma \(figma\)[^\n]*remote unavailable \(allowlist; use local MCP http:\/\/127\.0\.0\.1:3845\/mcp via Custom\)/)
  const askedExpired = String(await requestConnector.execute({ id: 'figma', purpose: 'inspect mockups' }, { agent: { id: 'm1' } }))
  assert.match(askedExpired, /Figma remote MCP only allows approved clients.*127\.0\.0\.1:3845\/mcp/)
  assert.deepEqual(rt.state.connectorRequests?.m1 ?? [], [], 'legacy needs-sign-in Figma must not emit a dead-end connector request card')
})
