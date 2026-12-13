import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { generateSigningJwk } from '../../cloud-auth/src/crypto.js'
import { handleRequest as handleCloudAuth } from '../../cloud-auth/src/index.js'
import { startRelayServer } from '../../link/server/server.ts'
import * as cloudAuth from '../src/host/cloud-auth.js'
import * as phone from '../src/host/phone.js'

const SCHEMA = readFileSync(new URL('../../cloud-auth/schema.sql', import.meta.url), 'utf8')

function createMemoryD1() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON;')
  sqlite.exec(SCHEMA)
  return {
    prepare(sql) {
      const stmt = sqlite.prepare(sql)
      return {
        bind(...args) {
          return {
            async run() {
              const info = stmt.run(...args)
              return { success: true, meta: { changes: Number(info.changes ?? 0) } }
            },
            async first() { return stmt.get(...args) ?? null },
            async all() { return { results: stmt.all(...args) } },
          }
        },
      }
    },
    close() { sqlite.close() },
  }
}

async function startLocalAuthServer() {
  const db = createMemoryD1()
  const jwk = await generateSigningJwk()
  const mockUpstreamFetch = async (url) => {
    const key = String(url)
    if (key === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'mock-g-token' }), { status: 200 })
    }
    if (key === 'https://openidconnect.googleapis.com/v1/userinfo') {
      return new Response(JSON.stringify({
        sub: 'g-1001',
        name: 'Cloud Tester',
        email: 'tester@example.com',
        email_verified: true,
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 })
  }

  let issuer = ''
  const server = createServer((req, res) => {
    void (async () => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = chunks.length ? Buffer.concat(chunks) : undefined
      const webReq = new Request(`${issuer}${req.url}`, {
        method: req.method,
        headers: req.headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
      })
      const env = {
        DB: db,
        AUTH_ISSUER: issuer,
        AUTH_AUDIENCE: 'dsbot-cloud',
        AUTH_JWT_PRIVATE_JWK: JSON.stringify(jwk),
        GOOGLE_CLIENT_ID: 'g-cid',
        GOOGLE_CLIENT_SECRET: 'g-sec',
        GITHUB_CLIENT_ID: 'gh-cid',
        GITHUB_CLIENT_SECRET: 'gh-sec',
      }
      const webRes = await handleCloudAuth(webReq, env, { fetchFn: mockUpstreamFetch })
      res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()))
      res.end(Buffer.from(await webRes.arrayBuffer()))
    })()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  issuer = `http://127.0.0.1:${server.address().port}`
  return {
    issuer,
    async close() {
      await new Promise(resolve => server.close(resolve))
      db.close()
    },
  }
}

async function waitFor(predicate, timeoutMs = 5_000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const value = predicate()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  throw new Error('Timed out waiting for condition')
}

test('desktop cloud-auth loopback PKCE sign-in unlocks an auth-required Relay and sign-out revokes it', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsbot-cloud-auth-test-'))
  const authServer = await startLocalAuthServer()
  const relay = await startRelayServer({
    accountAuth: {
      mode: 'required',
      issuer: authServer.issuer,
      audience: 'dsbot-cloud',
    },
  })

  const secretBag = new Map()
  const cleanups = []
  const rt = {
    home,
    config: { cloudAuthIssuer: authServer.issuer },
    ctx: { effect: (fn) => { cleanups.push(fn()) } },
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => {},
    loadSecrets: async () => {},
    secretValue: (name) => secretBag.get(name),
    secretEndpoint: async (endpoint, body) => {
      if (endpoint === 'secret-set') secretBag.set(body.name, body.value)
      if (endpoint === 'secret-delete') secretBag.delete(body.name)
    },
  }

  try {
    cloudAuth.install(rt)
    phone.install(rt)
    rt.phoneServe(async () => ({ ok: true, value: {} }))

    // 1. Check providers discovery (un-fetched view must not forge fallback providers)
    assert.equal(rt.cloudAuthView().providers, null)
    const status = await rt.cloudAuthEndpoint('cloud-auth-status', { refresh: true })
    assert.equal(status.signedIn, false)
    assert.deepEqual(status.providers.map(p => p.id), ['google', 'github'])

    // 2. Enable phone access against required Relay before sign-in -> authRequired
    await rt.phoneEndpoint('phone-set', { server: relay.url, on: true })
    await waitFor(() => rt.phoneView().authRequired === true)
    assert.equal(rt.phoneView().authError, 'ACCOUNT_AUTH_REQUIRED')

    // 3. Start browser PKCE sign-in and simulate browser redirect through cloud-auth
    const started = await rt.cloudAuthEndpoint('cloud-auth-start', { provider: 'google' })
    assert.ok(started.authorizeUrl.startsWith(`${authServer.issuer}/v1/oauth/google/start?`))

    const step1 = await fetch(started.authorizeUrl, { redirect: 'manual' })
    assert.equal(step1.status, 302)
    const googleUrl = new URL(step1.headers.get('location'))
    const state = googleUrl.searchParams.get('state')

    const step2 = await fetch(`${authServer.issuer}/oauth/google/callback?code=ok&state=${encodeURIComponent(state)}`, { redirect: 'manual' })
    assert.equal(step2.status, 302)
    const loopbackUrl = step2.headers.get('location')
    assert.ok(loopbackUrl.startsWith('http://127.0.0.1:'))

    const step3 = await fetch(loopbackUrl)
    assert.equal(step3.status, 200)
    assert.ok((await step3.text()).includes('Signed in to DS Bot'))

    // 4. Refresh token is in secret store only (never in cloud-auth.json) and Relay comes online
    assert.ok(secretBag.get('CLOUD_AUTH_REFRESH_TOKEN')?.startsWith('dsbr_'))
    const diskJson = readFileSync(join(home, 'cloud-auth.json'), 'utf8')
    assert.equal(diskJson.includes('dsbr_'), false)
    assert.equal(rt.cloudAuthView().signedIn, true)
    assert.equal(rt.cloudAuthView().user.displayName, 'Cloud Tester')

    await waitFor(() => rt.phoneView().status === 'online')
    assert.equal(rt.phoneView().authRequired, undefined)

    // 5. Remote boundaries strip cloudAuth from state, refuse cloud-auth-* endpoints, and refuse plaintext non-loopback ws://
    const stripped = phone.remoteState({ phone: { pairing: { uri: 'x' } }, cloudAuth: rt.cloudAuthView() })
    assert.equal('cloudAuth' in stripped, false)
    assert.equal(phone.remoteAccessError({ kind: 'phone' }, 'cloud-auth-status')?.code, 'bot/refused')
    assert.equal(phone.remoteAccessError({ kind: 'phone' }, 'cloud-auth-complete')?.code, 'bot/refused')
    assert.equal(phone.remoteAccessError({ kind: 'browser' }, 'cloud-auth-signout')?.code, 'bot/refused')
    assert.equal(phone.canSendCloudTokenToRelay('wss://relay.dsbot.app/v1/link'), true)
    assert.equal(phone.canSendCloudTokenToRelay('ws://127.0.0.1:8787/v1/link'), true)
    assert.equal(phone.canSendCloudTokenToRelay('ws://relay.example.com/v1/link'), false)

    // 6. Sign out clears secret store and causes required Relay to drop back to authRequired
    const afterSignOut = await rt.cloudAuthEndpoint('cloud-auth-signout')
    assert.equal(afterSignOut.signedIn, false)
    assert.equal(secretBag.has('CLOUD_AUTH_REFRESH_TOKEN'), false)
    await waitFor(() => rt.phoneView().authRequired === true)
  } finally {
    for (const stop of cleanups) await stop?.()
    await relay.close()
    await authServer.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('resolveRelayCloudIssuer fails closed on third-party/off relays and cloudAuthToken enforces issuer binding', async () => {
  // Third-party relay reporting authMode=off must never receive a token
  const offIssuer = await phone.resolveRelayCloudIssuer('wss://third-party.example.com/v1/link', {
    fetchFn: async () => new Response(JSON.stringify({ authMode: 'off', authIssuer: 'https://auth.dsbot.app' }), { status: 200 }),
  })
  assert.equal(offIssuer, null)

  // Third-party relay failing /v1/auth-info (404 or network error) must fail closed
  const missingIssuer = await phone.resolveRelayCloudIssuer('wss://evil-relay.example.com/v1/link', {
    fetchFn: async () => new Response(null, { status: 404 }),
  })
  assert.equal(missingIssuer, null)

  const errIssuer = await phone.resolveRelayCloudIssuer('wss://evil-relay.example.com/v1/link', {
    fetchFn: async () => { throw new Error('network down') },
  })
  assert.equal(errIssuer, null)

  // Malicious third-party relay spoofing the official authIssuer MUST still be rejected!
  const spoofedOfficial = await phone.resolveRelayCloudIssuer('wss://evil-relay.example.com/v1/link', {
    fetchFn: async (url) => {
      if (String(url) === 'https://evil-relay.example.com/v1/auth-info') {
        return new Response(JSON.stringify({ authMode: 'required', authIssuer: cloudAuth.DEFAULT_CLOUD_AUTH_ISSUER }), { status: 200 })
      }
      if (String(url) === `${cloudAuth.DEFAULT_CLOUD_AUTH_ISSUER}/v1/providers`) {
        return new Response(JSON.stringify({ providers: [] }), { status: 200 })
      }
      return new Response(null, { status: 404 })
    },
  })
  assert.equal(spoofedOfficial, null)

  // Malicious third-party relay spoofing a custom issuer not authorizing it MUST be rejected
  const spoofedCustom = await phone.resolveRelayCloudIssuer('wss://evil-relay.example.com/v1/link', {
    fetchFn: async (url) => {
      if (String(url) === 'https://evil-relay.example.com/v1/auth-info') {
        return new Response(JSON.stringify({ authMode: 'required', authIssuer: 'https://other-auth.example.com/' }), { status: 200 })
      }
      return new Response(JSON.stringify({ providers: [], trustedRelays: ['https://relay.other-auth.example.com'] }), { status: 200 })
    },
  })
  assert.equal(spoofedCustom, null)

  // Same-origin self-hosted relay + issuer is trusted directly
  const sameOriginIssuer = await phone.resolveRelayCloudIssuer('wss://selfhosted.example.com/v1/link', {
    fetchFn: async () => new Response(JSON.stringify({ authMode: 'required', authIssuer: 'https://selfhosted.example.com/' }), { status: 200 }),
  })
  assert.equal(sameOriginIssuer, 'https://selfhosted.example.com')

  // Split-domain self-hosted relay is trusted only when the issuer's /v1/providers explicitly authorizes it
  const issuerAuthorized = await phone.resolveRelayCloudIssuer('wss://relay.corp.example/v1/link', {
    fetchFn: async (url) => {
      if (String(url) === 'https://relay.corp.example/v1/auth-info') {
        return new Response(JSON.stringify({ authMode: 'required', authIssuer: 'https://auth.corp.example' }), { status: 200 })
      }
      if (String(url) === 'https://auth.corp.example/v1/providers') {
        return new Response(JSON.stringify({ providers: [], trustedRelays: ['https://relay.corp.example'] }), { status: 200 })
      }
      return new Response(null, { status: 404 })
    },
  })
  assert.equal(issuerAuthorized, 'https://auth.corp.example')

  // Official relay falls back to DEFAULT_CLOUD_AUTH_ISSUER only when /v1/auth-info is unavailable,
  // and still respects explicit authMode=off
  const officialFallback = await phone.resolveRelayCloudIssuer('wss://relay.dsbot.app/v1/link', {
    fetchFn: async () => new Response(null, { status: 404 }),
  })
  assert.equal(officialFallback, cloudAuth.DEFAULT_CLOUD_AUTH_ISSUER)

  const officialOff = await phone.resolveRelayCloudIssuer('wss://relay.dsbot.app/v1/link', {
    fetchFn: async () => new Response(JSON.stringify({ authMode: 'off' }), { status: 200 }),
  })
  assert.equal(officialOff, null)

  // Host cloudAuthToken must refuse to hand out a token when expected issuer does not match the signed-in issuer
  const home = mkdtempSync(join(tmpdir(), 'dsbot-cloud-issuer-bind-'))
  const authServer = await startLocalAuthServer()
  const secretBag = new Map()
  const cleanups = []
  const rt = {
    home,
    config: { cloudAuthIssuer: authServer.issuer },
    ctx: { effect: (fn) => { cleanups.push(fn()) } },
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => {},
    loadSecrets: async () => {},
    secretValue: (name) => secretBag.get(name),
    secretEndpoint: async (endpoint, body) => {
      if (endpoint === 'secret-set') secretBag.set(body.name, body.value)
      if (endpoint === 'secret-delete') secretBag.delete(body.name)
    },
  }
  try {
    cloudAuth.install(rt)
    const started = await rt.cloudAuthEndpoint('cloud-auth-start', { provider: 'google' })
    const s1 = await fetch(started.authorizeUrl, { redirect: 'manual' })
    const st = new URL(s1.headers.get('location')).searchParams.get('state')
    const s2 = await fetch(`${authServer.issuer}/oauth/google/callback?code=ok&state=${encodeURIComponent(st)}`, { redirect: 'manual' })
    await fetch(s2.headers.get('location'))

    assert.ok(await rt.cloudAuthToken({ issuer: authServer.issuer }))
    assert.equal(await rt.cloudAuthToken({ issuer: 'https://evil-auth.example.com' }), undefined)
    assert.equal(await rt.cloudAuthToken({ issuer: 'http://evil-auth.example.com' }), undefined)
  } finally {
    for (const stop of cleanups) await stop?.()
    await authServer.close()
    rmSync(home, { recursive: true, force: true })
  }
})

// A host with an existing session and a token endpoint the test answers by hand.
function heldSessionHost() {
  const home = mkdtempSync(join(tmpdir(), 'dsbot-cloud-race-'))
  const issuer = 'http://issuer.test'
  writeFileSync(join(home, 'cloud-auth.json'), JSON.stringify({ issuer, user: { name: 'Old' } }))
  const secrets = new Map([['CLOUD_AUTH_REFRESH_TOKEN', 'old-refresh']])
  const held = []
  const fetchFn = async (url, init) => {
    const path = new URL(String(url)).pathname
    if (path === '/v1/logout') return new Response('{}', { status: 200 })
    if (path !== '/v1/token') return new Response('{}', { status: 404 })
    const body = JSON.parse(init.body)
    return await new Promise(resolve => held.push({ body, answer: (status, json) => resolve(new Response(JSON.stringify(json), { status })) }))
  }
  const rt = {
    home,
    config: { cloudAuthIssuer: issuer },
    ctx: { effect: () => {} },
    notifyLive: () => {},
    loadSecrets: async () => {},
    secretValue: name => secrets.get(name),
    secretEndpoint: async (endpoint, { name, value }) => {
      if (endpoint === 'secret-set') secrets.set(name, value)
      if (endpoint === 'secret-delete') secrets.delete(name)
    },
  }
  cloudAuth.install(rt, { fetchFn })
  return { rt, home, secrets, held }
}

test('a refresh answered after sign-out does not sign the host back in', async () => {
  const { rt, home, secrets, held } = heldSessionHost()
  try {
    const token = rt.cloudAuthToken()
    await waitFor(() => held.length === 1)
    await rt.cloudAuthEndpoint('cloud-auth-signout')
    assert.equal(rt.cloudAuthView().signedIn, false)
    held[0].answer(200, { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 900, user: { name: 'Old' } })
    assert.equal(await token, undefined)
    assert.equal(secrets.has('CLOUD_AUTH_REFRESH_TOKEN'), false)
    assert.equal(rt.cloudAuthView().signedIn, false)
    assert.equal(await rt.cloudAuthToken(), undefined)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a stale refresh rejected after a new sign-in does not expire the new session', async () => {
  const { rt, home, secrets, held } = heldSessionHost()
  try {
    const token = rt.cloudAuthToken()
    await waitFor(() => held.length === 1)
    const { authorizeUrl } = await rt.cloudAuthEndpoint('cloud-auth-start', { provider: 'google' })
    const params = new URL(authorizeUrl).searchParams
    const callback = fetch(`${params.get('redirect_uri')}?code=c1&state=${params.get('client_state')}`)
    await waitFor(() => held.length === 2)
    assert.equal(held[1].body.grant_type, 'authorization_code')
    held[1].answer(200, { access_token: 'signed-in-access', refresh_token: 'signed-in-refresh', expires_in: 900, user: { name: 'New' } })
    assert.equal((await callback).status, 200)
    assert.equal(rt.cloudAuthView().user?.name, 'New')

    // The old refresh token was rotated away by the sign-in, so the server rejects it.
    held[0].answer(401, { error: 'invalid_grant' })
    assert.equal(await token, undefined)
    assert.equal(secrets.get('CLOUD_AUTH_REFRESH_TOKEN'), 'signed-in-refresh')
    assert.deepEqual([rt.cloudAuthView().signedIn, rt.cloudAuthView().sessionExpired], [true, false])
    assert.equal(await rt.cloudAuthToken(), 'signed-in-access')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('signing in while already online in optional mode immediately reconnects with the cloud token', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsbot-cloud-optional-upgrade-'))
  const authServer = await startLocalAuthServer()
  const relay = await startRelayServer({
    accountAuth: {
      mode: 'optional',
      issuer: authServer.issuer,
      audience: 'dsbot-cloud',
    },
  })
  const secretBag = new Map()
  const cleanups = []
  let tokenLookups = 0
  const rt = {
    home,
    config: { cloudAuthIssuer: authServer.issuer },
    ctx: { effect: (fn) => { cleanups.push(fn()) } },
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => {},
    loadSecrets: async () => {},
    secretValue: (name) => secretBag.get(name),
    secretEndpoint: async (endpoint, body) => {
      if (endpoint === 'secret-set') secretBag.set(body.name, body.value)
      if (endpoint === 'secret-delete') secretBag.delete(body.name)
    },
  }
  try {
    cloudAuth.install(rt)
    const origToken = rt.cloudAuthToken
    rt.cloudAuthToken = async (opts) => {
      const tok = await origToken(opts)
      if (tok) tokenLookups += 1
      return tok
    }
    phone.install(rt)
    rt.phoneServe(async () => ({ ok: true, value: {} }))

    // Connect anonymously first (optional mode comes online without a token)
    await rt.phoneEndpoint('phone-set', { server: relay.url, on: true })
    await waitFor(() => rt.phoneView().status === 'online')
    assert.equal(tokenLookups, 0)

    // Now sign in while already online -> HostLink must tear down and reconnect immediately with the token
    const started = await rt.cloudAuthEndpoint('cloud-auth-start', { provider: 'google' })
    const s1 = await fetch(started.authorizeUrl, { redirect: 'manual' })
    const st = new URL(s1.headers.get('location')).searchParams.get('state')
    const s2 = await fetch(`${authServer.issuer}/oauth/google/callback?code=ok&state=${encodeURIComponent(st)}`, { redirect: 'manual' })
    await fetch(s2.headers.get('location'))

    await waitFor(() => tokenLookups >= 1 && rt.phoneView().status === 'online')
    assert.ok(tokenLookups >= 1)
  } finally {
    for (const stop of cleanups) await stop?.()
    await relay.close()
    await authServer.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('starting or cancelling a sign-in leaves connected phones online', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsbot-cloud-start-keeps-link-'))
  const authServer = await startLocalAuthServer()
  const relay = await startRelayServer({})
  const cleanups = []
  const statuses = []
  const rt = {
    home,
    config: { cloudAuthIssuer: authServer.issuer },
    ctx: { effect: (fn) => { cleanups.push(fn()) } },
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => {
      const status = rt.phoneView?.().status
      if (status !== undefined && statuses.at(-1) !== status) statuses.push(status)
    },
    loadSecrets: async () => {},
    secretValue: () => undefined,
    secretEndpoint: async () => {},
  }
  try {
    cloudAuth.install(rt)
    phone.install(rt)
    rt.phoneServe(async () => ({ ok: true, value: {} }))
    await rt.phoneEndpoint('phone-set', { server: relay.url, on: true })
    await waitFor(() => rt.phoneView().status === 'online')

    // Neither starts nor cancels a session: the account state is unchanged, so the
    // Relay link must not be torn down under the phones already on it.
    statuses.length = 0
    await rt.cloudAuthEndpoint('cloud-auth-start', { provider: 'google' })
    assert.equal(rt.cloudAuthView().pending?.provider, 'google')
    await rt.cloudAuthEndpoint('cloud-auth-cancel')
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.deepEqual(statuses.filter(status => status !== 'online'), [])
    assert.equal(rt.phoneView().status, 'online')
  } finally {
    for (const stop of cleanups) await stop?.()
    await relay.close()
    await authServer.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('remote/NAS device flow signs in without reaching 127.0.0.1 and unlocks an auth-required Relay', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsbot-cloud-device-flow-'))
  const authServer = await startLocalAuthServer()
  const relay = await startRelayServer({
    accountAuth: {
      mode: 'required',
      issuer: authServer.issuer,
      audience: 'dsbot-cloud',
    },
  })
  const secretBag = new Map()
  const cleanups = []
  const rt = {
    home,
    config: { cloudAuthIssuer: authServer.issuer },
    ctx: { effect: (fn) => { cleanups.push(fn()) } },
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => {},
    loadSecrets: async () => {},
    secretValue: (name) => secretBag.get(name),
    secretEndpoint: async (endpoint, body) => {
      if (endpoint === 'secret-set') secretBag.set(body.name, body.value)
      if (endpoint === 'secret-delete') secretBag.delete(body.name)
    },
  }
  try {
    cloudAuth.install(rt, { devicePollIntervalMs: 30 })
    phone.install(rt)
    rt.phoneServe(async () => ({ ok: true, value: {} }))

    await rt.phoneEndpoint('phone-set', { server: relay.url, on: true })
    await waitFor(() => rt.phoneView().authRequired === true)

    // Start remote sign-in (as sent when the browser accesses DS Bot via NAS IP/domain).
    const started = await rt.cloudAuthEndpoint('cloud-auth-start', { provider: 'google', remote: true })
    assert.equal(started.pending?.mode, 'device')
    assert.match(started.pending?.userCode ?? '', /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
    assert.ok(started.authorizeUrl.startsWith(`${authServer.issuer}/v1/device/verify?id=`))

    // User opens verification_uri in another machine's browser, enters userCode shown in DS Bot,
    // and follows the 200 meta-refresh hop to Google OAuth (never blocked by CSP form-action).
    const verifyRes = await fetch(started.authorizeUrl)
    const csrfCookie = (verifyRes.headers.get('set-cookie') ?? '').split(';')[0]
    const verifyHtml = await verifyRes.text()
    assert.ok(!verifyHtml.includes(started.pending.userCode))
    const tx = verifyHtml.match(/name="tx"\s+value="([^"]+)"/)?.[1]
    const csrf = verifyHtml.match(/name="csrf_token"\s+value="([^"]+)"/)?.[1]
    assert.ok(tx && csrf && csrfCookie)

    const confirmRes = await fetch(`${authServer.issuer}/v1/device/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: authServer.issuer,
        'sec-fetch-site': 'same-origin',
        cookie: csrfCookie,
      },
      body: new URLSearchParams({
        tx,
        csrf_token: csrf,
        user_code: started.pending.userCode,
        decision: 'continue',
      }).toString(),
    })
    assert.equal(confirmRes.status, 200)
    const txCookie = (confirmRes.headers.get('set-cookie') ?? '').split(';')[0]
    const redirectHtml = await confirmRes.text()
    const rawGoogleHref = redirectHtml.match(/http-equiv="refresh"\s+content="0;url=([^"]+)"/i)?.[1]?.replace(/&amp;/g, '&')
    assert.ok(rawGoogleHref)
    const upstreamState = new URL(rawGoogleHref).searchParams.get('state')

    const cbRes = await fetch(`${authServer.issuer}/oauth/google/callback?code=mock&state=${encodeURIComponent(upstreamState)}`, {
      headers: { cookie: txCookie },
    })
    assert.equal(cbRes.status, 200)
    assert.match(await cbRes.text(), /Signed in to DS Bot/)

    // NAS host finishes polling automatically without ever receiving a 127.0.0.1 callback.
    await waitFor(() => rt.cloudAuthView().signedIn === true)
    assert.equal(rt.cloudAuthView().pending, null)
    assert.equal(rt.cloudAuthView().user?.displayName, 'Cloud Tester')
    assert.ok(secretBag.get('CLOUD_AUTH_REFRESH_TOKEN'))
    await waitFor(() => rt.phoneView().status === 'online')
  } finally {
    for (const stop of cleanups) await stop?.()
    await relay.close()
    await authServer.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('remote sign-in falls back to manual callback URL paste when auth server lacks device flow', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsbot-cloud-manual-fallback-'))
  const authServer = await startLocalAuthServer()
  const secretBag = new Map()
  const cleanups = []
  // Wrap fetch to simulate an older cloud-auth deployment where /v1/device/start returns 404 not_found.
  const legacyFetch = (url, init) => {
    if (new URL(String(url)).pathname === '/v1/device/start') {
      return Promise.resolve(new Response(JSON.stringify({ error: 'not_found' }), { status: 404 }))
    }
    return fetch(url, init)
  }
  const rt = {
    home,
    config: { cloudAuthIssuer: authServer.issuer },
    ctx: { effect: (fn) => { cleanups.push(fn()) } },
    notifyLive: () => {},
    loadSecrets: async () => {},
    secretValue: (name) => secretBag.get(name),
    secretEndpoint: async (endpoint, body) => {
      if (endpoint === 'secret-set') secretBag.set(body.name, body.value)
      if (endpoint === 'secret-delete') secretBag.delete(body.name)
    },
  }
  try {
    cloudAuth.install(rt, { env: { DS_BOT_CLOUD_AUTH_MODE: 'device' }, fetchFn: legacyFetch })
    const started = await rt.cloudAuthEndpoint('cloud-auth-start', { provider: 'google' })
    assert.equal(started.pending?.mode, 'loopback')
    assert.equal(started.pending?.manualCallback, true)

    // Complete upstream OAuth without ever calling the host's 127.0.0.1 listener directly.
    const step1 = await fetch(started.authorizeUrl, { redirect: 'manual' })
    const upstreamState = new URL(step1.headers.get('location')).searchParams.get('state')
    const step2 = await fetch(`${authServer.issuer}/oauth/google/callback?code=mock&state=${encodeURIComponent(upstreamState)}`, { redirect: 'manual' })
    const landedCallbackUrl = step2.headers.get('location')
    assert.ok(landedCallbackUrl.startsWith('http://127.0.0.1:'))

    // Wrong state is rejected without cancelling the pending attempt.
    await assert.rejects(
      () => rt.cloudAuthEndpoint('cloud-auth-complete', { callbackUrl: `${landedCallbackUrl.split('?')[0]}?code=abc&state=wrong` }),
      /does not match/i,
    )
    assert.equal(rt.cloudAuthView().pending?.mode, 'loopback')

    // Truncated URL missing code is rejected without tearing down the pending attempt.
    const parsedLanded = new URL(landedCallbackUrl)
    await assert.rejects(
      () => rt.cloudAuthEndpoint('cloud-auth-complete', {
        callbackUrl: `${parsedLanded.origin}${parsedLanded.pathname}?state=${encodeURIComponent(parsedLanded.searchParams.get('state'))}`,
      }),
      /missing the authorization code/i,
    )
    assert.equal(rt.cloudAuthView().pending?.mode, 'loopback')

    // Pasting the exact callback URL from the browser completes sign-in.
    const completed = await rt.cloudAuthEndpoint('cloud-auth-complete', { callbackUrl: `  ${landedCallbackUrl}  ` })
    assert.equal(completed.signedIn, true)
    assert.equal(completed.pending, null)
    assert.equal(completed.user?.displayName, 'Cloud Tester')
    assert.ok(secretBag.get('CLOUD_AUTH_REFRESH_TOKEN'))
  } finally {
    for (const stop of cleanups) await stop?.()
    await authServer.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('device flow rejects cross-origin verification_uri, surfaces browser denial, and rolls back cancelled secret writes', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsbot-cloud-device-edge-'))
  const authServer = await startLocalAuthServer()
  const cleanups = []
  const rt = {
    home,
    config: { cloudAuthIssuer: authServer.issuer },
    ctx: { effect: (fn) => { cleanups.push(fn()) } },
    notifyLive: () => {},
    loadSecrets: async () => {},
    secretValue: () => undefined,
    secretEndpoint: async () => {},
  }
  try {
    // 1. Reject tampered verification_uri pointing to another origin.
    const evilRt = { ...rt, ctx: { effect: (fn) => { cleanups.push(fn()) } } }
    cloudAuth.install(evilRt, {
      fetchFn: async () => new Response(JSON.stringify({
        device_code: 'dsbd_x',
        user_code: 'ABCD-EFGH',
        verification_uri: 'https://evil.example/v1/device/verify?id=1',
        expires_in: 600,
        interval: 3,
      }), { status: 200 }),
    })
    await assert.rejects(
      () => evilRt.cloudAuthEndpoint('cloud-auth-start', { provider: 'google', remote: true }),
      /invalid sign-in response/i,
    )

    // 2. User denies device confirmation -> polling ends with Sign-in was cancelled.
    cloudAuth.install(rt, { devicePollIntervalMs: 30 })
    const started = await rt.cloudAuthEndpoint('cloud-auth-start', { provider: 'google', remote: true })
    const verifyRes = await fetch(started.authorizeUrl)
    const csrfCookie = (verifyRes.headers.get('set-cookie') ?? '').split(';')[0]
    const verifyHtml = await verifyRes.text()
    const tx = verifyHtml.match(/name="tx"\s+value="([^"]+)"/)?.[1]
    const csrf = verifyHtml.match(/name="csrf_token"\s+value="([^"]+)"/)?.[1]
    await fetch(`${authServer.issuer}/v1/device/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: authServer.issuer,
        'sec-fetch-site': 'same-origin',
        cookie: csrfCookie,
      },
      body: new URLSearchParams({ tx, csrf_token: csrf, decision: 'deny' }).toString(),
    })

    await waitFor(() => rt.cloudAuthView().pending === null && Boolean(rt.cloudAuthView().error))
    assert.equal(rt.cloudAuthView().error, 'Sign-in was cancelled.')
    assert.equal(rt.cloudAuthView().signedIn, false)

    // 3. Starting a new attempt and cancelling while an earlier attempt is inside writeRefreshToken
    // rolls back the secret store cleanly and revokes the discarded refresh token.
    const raceHome = mkdtempSync(join(tmpdir(), 'dsbot-cloud-secret-race-'))
    const raceSecrets = new Map()
    const revokedTokens = []
    let releaseFirstSecretWrite = null
    let holdFirstWrite = true
    const raceRt = {
      home: raceHome,
      config: { cloudAuthIssuer: 'http://issuer.test' },
      ctx: { effect: (fn) => { cleanups.push(fn()) } },
      notifyLive: () => {},
      loadSecrets: async () => {},
      secretValue: (name) => raceSecrets.get(name),
      secretEndpoint: async (endpoint, body) => {
        if (endpoint === 'secret-set') {
          if (holdFirstWrite) {
            holdFirstWrite = false
            await new Promise((resolve) => { releaseFirstSecretWrite = resolve })
          }
          raceSecrets.set(body.name, body.value)
        }
        if (endpoint === 'secret-delete') raceSecrets.delete(body.name)
      },
    }
    try {
      cloudAuth.install(raceRt, {
        fetchFn: async (url, init) => {
          const path = new URL(String(url)).pathname
          if (path === '/v1/token') {
            return new Response(JSON.stringify({
              access_token: 'acc-cancelled',
              refresh_token: 'dsbr_cancelled',
              expires_in: 900,
              user: { displayName: 'Cancelled User' },
            }), { status: 200 })
          }
          if (path === '/v1/logout') {
            revokedTokens.push(JSON.parse(init.body).refresh_token)
            return new Response('{}', { status: 200 })
          }
          return new Response('{}', { status: 404 })
        },
      })
      const a1 = await raceRt.cloudAuthEndpoint('cloud-auth-start', { provider: 'google' })
      const p1 = new URL(a1.authorizeUrl).searchParams
      const cbPromise = fetch(`${p1.get('redirect_uri')}?code=c1&state=${p1.get('client_state')}`)
      await waitFor(() => releaseFirstSecretWrite !== null)
      // User starts attempt 2 while attempt 1 is mid-writeRefreshToken, then cancels attempt 2.
      await raceRt.cloudAuthEndpoint('cloud-auth-start', { provider: 'github' })
      await raceRt.cloudAuthEndpoint('cloud-auth-cancel')
      releaseFirstSecretWrite()
      await cbPromise
      await waitFor(() => revokedTokens.includes('dsbr_cancelled'))
      assert.equal(raceSecrets.has('CLOUD_AUTH_REFRESH_TOKEN'), false)
      assert.equal(raceRt.cloudAuthView().signedIn, false)
    } finally {
      rmSync(raceHome, { recursive: true, force: true })
    }
  } finally {
    for (const stop of cleanups) await stop?.()
    await authServer.close()
    rmSync(home, { recursive: true, force: true })
  }
})
