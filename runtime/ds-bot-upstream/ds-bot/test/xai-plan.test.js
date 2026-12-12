import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createXaiPlanRelay, isPinnedXaiUrl } from '../src/host/xai-plan-relay.js'
import {
  XAI_PLAN_KEY_REF,
  XAI_PLAN_PROVIDER,
  extractAccountFromTokens,
  fallbackXaiReasoningEfforts,
  install as installXaiPlan,
  normalizeXaiModels,
} from '../src/host/xai-plan.js'
import { install as installProviders } from '../src/host/providers.js'
import { install as installChannel } from '../src/host/channel.js'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { isComputerOnlyEndpoint, isTeamEndpoint } from '../src/shared/remote-endpoints.js'

function makeJwt(payload) {
  const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64url')
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(payload)}.sig`
}

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function createFixture(t, { fetchImpl, previous, redirectPort = 0 } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-xai-plan-test-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const effects = []
  const disposers = []
  const secrets = new Map()
  const secretScopes = new Map()
  const keys = {}
  const routes = {
    xai: { apiKeyEnv: 'XAI_API_KEY', models: [{ id: 'grok-4' }], compat: { supportsDeveloperRole: false } },
    ...(previous ? { [XAI_PLAN_PROVIDER]: structuredClone(previous) } : {}),
  }
  let revision = 0
  const settings = {
    describe: () => [{ ns: 'llm-pi-ai', revision, value: { providers: structuredClone(routes) }, user: { providers: structuredClone(routes) } }],
    mutate: async (ns, ops, expected) => {
      assert.equal(ns, 'llm-pi-ai')
      assert.equal(expected, revision)
      for (const op of ops) {
        assert.equal(op.path[0], 'providers')
        if (op.path.length === 2) {
          if (op.op === 'unset') delete routes[op.path[1]]
          else { assert.ok(op.value.models.length > 0); routes[op.path[1]] = structuredClone(op.value) }
        } else {
          routes[op.path[1]][op.path[2]] = structuredClone(op.value)
        }
      }
      revision++
    },
  }
  const credentials = {
    set: async (ref, value) => { keys[ref] = value },
    unset: async ref => { delete keys[ref] },
    describe: async ref => ({ configured: !!keys[ref], writable: true }),
  }
  const ctx = {
    get: name => ({ settings, credentials })[name],
    on: () => () => {},
    effect: execute => { effects.push(execute) },
    logger: { warn() {}, info() {} },
    connection: { fetch: { register: () => () => {} } },
    llm: {
      listConfigurableProviders: () => Object.entries(routes).map(([provider, profile]) => ({
        provider,
        displayName: profile.displayName ?? provider,
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', provider],
        declared: true,
      })),
    },
  }
  let readOnlyReason
  let lockEpoch = 0
  let leaseChecks = 0
  const rt = {
    ctx,
    home,
    config: {
      xaiPlan: {
        issuer: 'https://auth.x.ai',
        apiBase: 'https://api.x.ai/v1',
        redirectPort,
      },
    },
    state: { bots: {}, rooms: {}, prefs: {} },
    dropCatalog() {},
    cachedCatalog: () => [],
    cachedDefault: () => undefined,
    catalog: async () => Object.entries(routes).flatMap(([provider, profile]) =>
      (profile.models ?? []).map(model => ({ ...model, provider, ref: `${provider}/${model.id}` }))),
    refresh: async () => {},
    load: async () => {},
    loadSecrets: async () => {},
    secretValue: name => secrets.get(name),
    secretEndpoint: async (op, body) => {
      if (op === 'secret-set') {
        secrets.set(body.name, body.value)
        if (body.scope !== undefined) secretScopes.set(body.name, body.scope)
        return true
      }
      if (op === 'secret-delete') {
        secrets.delete(body.name)
        return true
      }
      throw new Error(`Unexpected secretEndpoint ${op}`)
    },
    readOnly: () => readOnlyReason,
    setReadOnly: reason => { readOnlyReason = reason },
    teamWriteLease: () => (readOnlyReason === undefined ? { epoch: lockEpoch } : undefined),
    assertTeamWriteLease: (lease, context) => {
      leaseChecks += 1
      if (readOnlyReason !== undefined) throw Object.assign(new Error(readOnlyReason), { code: 'bot/read-only' })
      if (!lease || typeof lease !== 'object' || lease.epoch !== lockEpoch) {
        throw Object.assign(new Error(`Lost write lease for ${context}`), { code: 'ELOCKLOST' })
      }
    },
    bumpLockEpoch: () => { lockEpoch += 1 },
    leaseChecks: () => leaseChecks,
    phoneServe() {},
    warn() {},
  }

  installProviders(rt)
  installXaiPlan(rt, {
    fetchFn: fetchImpl,
    sleepFn: async () => {},
  })
  installChannel(rt)

  const start = async () => {
    for (const effect of effects.splice(0)) {
      const dispose = effect()
      if (dispose) disposers.push(dispose)
    }
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
  }
  const calls = { credentialSets: 0, settingsMutates: 0 }
  const origSet = credentials.set
  credentials.set = async (...args) => { calls.credentialSets += 1; return origSet(...args) }
  const origMutate = settings.mutate
  settings.mutate = async (...args) => { calls.settingsMutates += 1; return origMutate(...args) }
  t.after(async () => {
    for (const dispose of disposers) await dispose?.()
  })

  return {
    home,
    rt,
    secrets,
    secretScopes,
    keys,
    routes,
    calls,
    start,
    post: (endpoint, payload) => rt.channelCall(endpoint, payload),
  }
}

test('isPinnedXaiUrl enforces exact origin and rejects userinfo or backslashes', () => {
  assert.equal(isPinnedXaiUrl('https://api.x.ai/v1', 'https://api.x.ai'), true)
  assert.equal(isPinnedXaiUrl('https://auth.x.ai', 'https://auth.x.ai'), true)
  assert.equal(isPinnedXaiUrl('https://evil.test/v1', 'https://api.x.ai'), false)
  assert.equal(isPinnedXaiUrl('https://user:pass@api.x.ai/v1', 'https://api.x.ai'), false)
  assert.equal(isPinnedXaiUrl('https://api.x.ai\\@evil.test/v1', 'https://api.x.ai'), false)
  assert.equal(isPinnedXaiUrl('http://api.x.ai/v1', 'https://api.x.ai'), false)
})

test('normalizeXaiModels filters non-chat models without pre-stamping efforts; fallbackXaiReasoningEfforts matches xAI model rules', () => {
  const models = normalizeXaiModels({
    data: [
      { id: 'grok-4', name: 'Grok 4', context_window: 256000, input_modalities: ['text', 'image'] },
      { id: 'grok-4-0709', name: 'Grok 4 0709' },
      { id: 'grok-4-fast-reasoning', name: 'Grok 4 Fast' },
      { id: 'grok-3-mini', name: 'Grok 3 Mini' },
      { id: 'grok-4.3', name: 'Grok 4.3' },
      { id: 'grok-4.20-multi-agent', name: 'Grok 4.20 Multi-Agent' },
      { id: 'grok-4.20-non-reasoning', name: 'Grok 4.20 Fast' },
      { id: 'grok-imagine-image', name: 'Imagine' },
      { id: 'grok-tts-1', name: 'TTS' },
      { id: 'grok-4', name: 'Duplicate' },
    ],
  })
  assert.deepEqual(
    models.map(m => m.id),
    ['grok-4', 'grok-4-0709', 'grok-4-fast-reasoning', 'grok-3-mini', 'grok-4.3', 'grok-4.20-multi-agent', 'grok-4.20-non-reasoning'],
  )
  // normalizeXaiModels intentionally omits inferred reasoningEfforts so user overrides survive refresh.
  for (const m of models) assert.equal(m.reasoningEfforts, undefined)
  assert.deepEqual(models[0].input, ['text', 'image'])
  assert.equal(models[0].contextWindow, 256000)

  // grok-4 / grok-4-0709 / grok-4-fast* reject reasoning_effort with HTTP 400 on xAI.
  assert.equal(fallbackXaiReasoningEfforts('grok-4'), undefined)
  assert.equal(fallbackXaiReasoningEfforts('grok-4-0709'), undefined)
  assert.equal(fallbackXaiReasoningEfforts('grok-4-fast-reasoning'), undefined)
  assert.equal(fallbackXaiReasoningEfforts('grok-4-1-fast-reasoning'), undefined)
  assert.equal(fallbackXaiReasoningEfforts('grok-4.20-non-reasoning'), undefined)
  // grok-3-mini accepts only low / high (no medium).
  assert.deepEqual(fallbackXaiReasoningEfforts('grok-3-mini'), { low: 'low', high: 'high' })
  assert.deepEqual(fallbackXaiReasoningEfforts('grok-4.3'), { low: 'low', medium: 'medium', high: 'high' })
  assert.deepEqual(fallbackXaiReasoningEfforts('grok-4.20-multi-agent'), { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' })
  assert.deepEqual(fallbackXaiReasoningEfforts('grok-build-preview'), { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' })
  assert.deepEqual(fallbackXaiReasoningEfforts('grok-4.5'), { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' })
})

test('extractAccountFromTokens reads name and email from JWT claims', () => {
  const idToken = makeJwt({ name: 'Ada Lovelace', email: 'ada@example.test' })
  assert.deepEqual(extractAccountFromTokens({ id_token: idToken }), { name: 'Ada Lovelace', email: 'ada@example.test' })
  assert.equal(extractAccountFromTokens({ access_token: 'opaque-token' }), undefined)
})

test('loopback relay enforces Host/auth/routes/body cap/no-redirects, streams SSE, and retries once on 401', async (t) => {
  let tokenVersion = 1
  const upstreamCalls = []
  let mode = 'sse'

  const relay = createXaiPlanRelay({
    getAccessToken: async ({ forceRefresh }) => {
      if (forceRefresh) tokenVersion += 1
      return `oauth-token-v${tokenVersion}`
    },
    upstreamBase: 'https://api.x.ai/v1',
    allowedOrigin: 'https://api.x.ai',
    maxBodyBytes: 256,
    fetchFn: async (url, init) => {
      upstreamCalls.push({ url, method: init.method, headers: init.headers, redirect: init.redirect })
      if (mode === 'redirect') {
        return new Response(null, { status: 302, headers: { location: 'https://evil.test/steal' } })
      }
      if (mode === '401-then-ok') {
        if (init.headers.authorization === 'Bearer oauth-token-v1') {
          return jsonResponse({ error: 'expired' }, 401)
        }
        return jsonResponse({ ok: true }, 200)
      }
      if (mode === '403') {
        return jsonResponse({ error: { message: 'Subscription tier required' } }, 403, { 'retry-after': '30' })
      }
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"hi"}\n\n'))
          controller.close()
        },
      })
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  const info = await relay.listen()
  t.after(() => relay.close())

  // Reject wrong auth token.
  const unauth = await fetch(`${info.baseURL}/models`, { headers: { authorization: 'Bearer wrong' } })
  assert.equal(unauth.status, 401)

  // Reject disallowed route.
  const notFound = await fetch(`${info.baseURL}/files`, { headers: { authorization: `Bearer ${info.secret}` } })
  assert.equal(notFound.status, 404)

  // Reject oversized body.
  const tooLarge = await fetch(`${info.baseURL}/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${info.secret}`, 'content-type': 'application/json' },
    body: 'x'.repeat(300),
  })
  assert.equal(tooLarge.status, 413)

  // Stream SSE and forward media + affinity headers (including space in content-type).
  const sseRes = await fetch(`${info.baseURL}/responses`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${info.secret}`,
      'content-type': 'application/json; charset=utf-8',
      accept: 'text/event-stream, application/json',
      'x-session-affinity': 'sess-123',
    },
    body: JSON.stringify({ model: 'grok-4', input: 'hello' }),
  })
  assert.equal(sseRes.status, 200)
  assert.equal(sseRes.headers.get('content-type'), 'text/event-stream')
  assert.match(await sseRes.text(), /response\.output_text\.delta/)
  assert.equal(upstreamCalls[0].headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(upstreamCalls[0].headers.accept, 'text/event-stream, application/json')
  assert.equal(upstreamCalls[0].headers['x-session-affinity'], 'sess-123')
  assert.equal(upstreamCalls[0].redirect, 'manual')

  // Single-retry forced refresh on upstream 401.
  mode = '401-then-ok'
  const retried = await fetch(`${info.baseURL}/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${info.secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'grok-4', input: 'retry' }),
  })
  assert.equal(retried.status, 200)
  assert.deepEqual(await retried.json(), { ok: true })
  assert.equal(tokenVersion, 2)

  // Refuse upstream 3xx redirects.
  mode = 'redirect'
  const redir = await fetch(`${info.baseURL}/models`, {
    headers: { authorization: `Bearer ${info.secret}` },
  })
  assert.equal(redir.status, 502)

  // Pass through 403 and Retry-After.
  mode = '403'
  const forbidden = await fetch(`${info.baseURL}/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${info.secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'grok-4' }),
  })
  assert.equal(forbidden.status, 403)
  assert.equal(forbidden.headers.get('retry-after'), '30')
  assert.match(await forbidden.text(), /Subscription tier required/)
})

test('device code sign-in polls pending/slow_down, persists encrypted tokens, creates xai-plan route, and protects providers guards', async (t) => {
  let tokenPolls = 0
  let revoked = false
  const idToken = makeJwt({ name: 'Test User', email: 'test@xai.example' })

  const f = createFixture(t, {
    fetchImpl: async (url, init) => {
      if (url === 'https://auth.x.ai/oauth2/device/code') {
        return jsonResponse({
          device_code: 'dev-code-123',
          user_code: 'ABCD-1234',
          verification_uri: 'https://auth.x.ai/device',
          verification_uri_complete: 'https://auth.x.ai/device?user_code=ABCD-1234',
          expires_in: 300,
          interval: 1,
        })
      }
      if (url === 'https://auth.x.ai/oauth2/token') {
        tokenPolls += 1
        if (tokenPolls === 1) return jsonResponse({ error: 'authorization_pending' }, 400)
        if (tokenPolls === 2) return jsonResponse({ error: 'slow_down' }, 400)
        return jsonResponse({
          access_token: 'xai-access-secret-1',
          refresh_token: 'xai-refresh-secret-1',
          id_token: idToken,
          expires_in: 3600,
        })
      }
      if (url === 'https://api.x.ai/v1/models') {
        assert.equal(init.headers.authorization, 'Bearer xai-access-secret-1')
        return jsonResponse({
          data: [
            { id: 'grok-4', name: 'Grok 4', context_window: 256000 },
            { id: 'grok-imagine-image', name: 'Imagine' },
          ],
        })
      }
      if (url === 'https://auth.x.ai/oauth2/revoke') {
        revoked = true
        return new Response(null, { status: 200 })
      }
      throw new Error(`Unexpected fetch ${url}`)
    },
  })
  await f.start()

  assert.deepEqual(await f.post('xai-plan'), { ok: true, value: { state: 'signed-out' } })
  const started = await f.post('xai-plan-sign-in', { method: 'device' })
  assert.equal(started.ok, true)
  assert.equal(started.value.state, 'signing-in')
  assert.equal(started.value.pending.kind, 'device')
  assert.equal(started.value.pending.userCode, 'ABCD-1234')

  // Wait for background polling loop to complete.
  for (let i = 0; i < 40; i += 1) {
    const cur = await f.post('xai-plan')
    if (cur.value.state === 'connected') break
    await new Promise(resolve => setTimeout(resolve, 15))
  }

  const connected = await f.post('xai-plan')
  assert.equal(connected.ok, true)
  assert.equal(connected.value.state, 'connected')
  assert.deepEqual(connected.value.account, { name: 'Test User', email: 'test@xai.example' })
  assert.equal(tokenPolls, 3)

  // Tokens live only in scope: [] secrets, never in xai-plan.json or provider views.
  assert.equal(f.secrets.get('XAI_PLAN_OAUTH_ACCESS_TOKEN'), 'xai-access-secret-1')
  assert.equal(f.secrets.get('XAI_PLAN_OAUTH_REFRESH_TOKEN'), 'xai-refresh-secret-1')
  assert.deepEqual(f.secretScopes.get('XAI_PLAN_OAUTH_ACCESS_TOKEN'), [])
  assert.deepEqual(f.secretScopes.get('XAI_PLAN_OAUTH_REFRESH_TOKEN'), [])

  const metaRaw = readFileSync(join(f.home, 'xai-plan.json'), 'utf8')
  assert.doesNotMatch(metaRaw, /xai-access-secret-1|xai-refresh-secret-1/)
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(f.home, 'xai-plan.json')).mode & 0o777, 0o600)
  }

  // Distinct `xai-plan` route created; existing `xai` API-key route untouched.
  assert.equal(f.routes[XAI_PLAN_PROVIDER].displayName, 'SpaceXSI Plan')
  assert.equal(f.routes[XAI_PLAN_PROVIDER].api, 'openai-responses')
  assert.equal(f.routes[XAI_PLAN_PROVIDER].apiKeyEnv, XAI_PLAN_KEY_REF)
  assert.match(f.routes[XAI_PLAN_PROVIDER].baseURL, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
  assert.deepEqual(f.routes[XAI_PLAN_PROVIDER].models.map(m => m.id), ['grok-4'])
  assert.deepEqual(f.routes.xai, { apiKeyEnv: 'XAI_API_KEY', models: [{ id: 'grok-4' }], compat: { supportsDeveloperRole: false } })
  assert.ok(f.keys[XAI_PLAN_KEY_REF] && f.keys[XAI_PLAN_KEY_REF] !== 'xai-access-secret-1')

  // Provider guards refuse manual key writes and route deletion.
  const providers = await f.rt.providersView()
  const row = providers.providers.find(item => item.id === XAI_PLAN_PROVIDER)
  assert.equal(row.auth, 'xai-plan')
  assert.equal(row.key.writable, false)
  assert.equal(row.removable, false)
  assert.ok(!JSON.stringify(providers).includes('xai-access-secret-1'))
  assert.ok(!JSON.stringify(providers).includes(f.keys[XAI_PLAN_KEY_REF]))

  const detail = await f.rt.providerDetail(XAI_PLAN_PROVIDER)
  assert.equal(detail.auth, 'xai-plan')
  assert.equal(detail.key, null)
  assert.equal(detail.removable, false)
  assert.deepEqual(detail.fields, ['models', 'retryPolicy'])

  assert.match((await f.post('provider-key', { provider: XAI_PLAN_PROVIDER, value: 'manual' })).error.message, /SpaceXSI plan sign-in/)
  assert.match((await f.post('provider-key', { provider: XAI_PLAN_PROVIDER, value: null })).error.message, /SpaceXSI plan sign-in/)
  assert.match((await f.post('provider-remove', { provider: XAI_PLAN_PROVIDER })).error.message, /SpaceXSI plan sign-out/)

  // Sign out revokes refresh token, deletes secrets, and retains the model route.
  const out = await f.post('xai-plan-sign-out')
  assert.equal(out.ok, true)
  assert.equal(out.value.state, 'signed-out')
  assert.equal(out.value.remoteRevocationConfirmed, true)
  assert.equal(revoked, true)
  assert.equal(f.secrets.get('XAI_PLAN_OAUTH_ACCESS_TOKEN'), undefined)
  assert.equal(f.secrets.get('XAI_PLAN_OAUTH_REFRESH_TOKEN'), undefined)
  assert.equal(f.routes[XAI_PLAN_PROVIDER].models[0].id, 'grok-4')
})

test('browser PKCE sign-in validates state, rejects forged error callbacks, and completes on valid callback', async (t) => {
  let receivedVerifier = ''
  const f = createFixture(t, {
    redirectPort: 0,
    fetchImpl: async (url, init) => {
      if (url === 'https://auth.x.ai/oauth2/token') {
        const params = new URLSearchParams(init.body)
        receivedVerifier = params.get('code_verifier') ?? ''
        assert.equal(params.get('grant_type'), 'authorization_code')
        assert.equal(params.get('code'), 'auth-code-xyz')
        return jsonResponse({
          access_token: 'browser-access-1',
          refresh_token: 'browser-refresh-1',
          expires_in: 3600,
        })
      }
      if (url === 'https://api.x.ai/v1/models') {
        return jsonResponse({ data: [{ id: 'grok-4', name: 'Grok 4' }] })
      }
      throw new Error(`Unexpected fetch ${url}`)
    },
  })
  await f.start()

  const started = await f.post('xai-plan-sign-in', { method: 'browser' })
  assert.equal(started.ok, true)
  assert.equal(started.value.state, 'signing-in')
  assert.equal(started.value.pending.kind, 'browser')
  const authUrl = new URL(started.value.pending.url)
  const state = authUrl.searchParams.get('state')
  const redirectUri = authUrl.searchParams.get('redirect_uri')
  assert.ok(state && redirectUri)

  // Forged error callback with wrong state must NOT cancel the pending flow.
  const forged = await fetch(`${redirectUri}?error=access_denied&state=wrong-state`)
  assert.equal(forged.status, 400)
  assert.equal((await f.post('xai-plan')).value.state, 'signing-in')

  // Valid callback completes exchange with PKCE verifier.
  const okRes = await fetch(`${redirectUri}?code=auth-code-xyz&state=${encodeURIComponent(state)}`)
  assert.equal(okRes.status, 200)
  assert.equal(okRes.headers.get('cache-control'), 'no-store')
  assert.ok(receivedVerifier.length >= 43)
  assert.equal((await f.post('xai-plan')).value.state, 'connected')
})

test('browser sign-in falls back to device code on EADDRINUSE and supports manual paste via xai-plan-code', async (t) => {
  const occupied = createServer((_req, res) => res.end('busy'))
  await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve))
  const busyPort = occupied.address().port
  t.after(() => new Promise(resolve => occupied.close(resolve)))

  const f = createFixture(t, {
    redirectPort: busyPort,
    fetchImpl: async (url) => {
      if (url === 'https://auth.x.ai/oauth2/device/code') {
        return jsonResponse({
          device_code: 'fallback-dev',
          user_code: 'FALL-9999',
          verification_uri: 'https://auth.x.ai/device',
          expires_in: 60,
          interval: 60,
        })
      }
      if (url === 'https://auth.x.ai/oauth2/token') {
        return jsonResponse({ error: 'authorization_pending' }, 400)
      }
      throw new Error(`Unexpected fetch ${url}`)
    },
  })
  await f.start()

  const res = await f.post('xai-plan-sign-in', { method: 'browser' })
  assert.equal(res.ok, true)
  assert.equal(res.value.state, 'signing-in')
  assert.equal(res.value.pending.kind, 'device')
  assert.equal(res.value.pending.userCode, 'FALL-9999')
  await f.post('xai-plan-cancel')

  // Manual code paste with browser sign-in on free port.
  const f2 = createFixture(t, {
    redirectPort: 0,
    fetchImpl: async (url) => {
      if (url === 'https://auth.x.ai/oauth2/token') {
        return jsonResponse({ access_token: 'manual-access', refresh_token: 'manual-refresh', expires_in: 3600 })
      }
      if (url === 'https://api.x.ai/v1/models') {
        return jsonResponse({ data: [{ id: 'grok-4' }] })
      }
      throw new Error(`Unexpected fetch ${url}`)
    },
  })
  await f2.start()
  const b = await f2.post('xai-plan-sign-in', { method: 'browser' })
  const authUrl = new URL(b.value.pending.url)
  const state = authUrl.searchParams.get('state')
  const badPaste = await f2.post('xai-plan-code', { input: 'http://127.0.0.1:56121/callback?code=c1&state=bad' })
  assert.equal(badPaste.ok, false)
  const goodPaste = await f2.post('xai-plan-code', { input: `http://127.0.0.1:56121/callback?code=c1&state=${encodeURIComponent(state)}` })
  assert.equal(goodPaste.ok, true)
  assert.equal(goodPaste.value.state, 'connected')
})

test('single-flight token refresh handles concurrent calls, terminal invalid_grant, and read-only/remote classification', async (t) => {
  let refreshCalls = 0
  let failMode = null
  const f = createFixture(t, {
    fetchImpl: async (url) => {
      if (url === 'https://auth.x.ai/oauth2/token') {
        refreshCalls += 1
        await new Promise(resolve => setTimeout(resolve, 10))
        if (failMode === 'invalid_grant') {
          return jsonResponse({ error: 'invalid_grant' }, 400)
        }
        return jsonResponse({ access_token: 'refreshed-access', refresh_token: 'refreshed-refresh', expires_in: 3600 })
      }
      throw new Error(`Unexpected fetch ${url}`)
    },
  })
  await f.start()
  f.secrets.set('XAI_PLAN_OAUTH_ACCESS_TOKEN', 'old-access')
  f.secrets.set('XAI_PLAN_OAUTH_REFRESH_TOKEN', 'old-refresh')

  // Concurrent forced refreshes coalesce into one upstream call.
  const [a, b] = await Promise.all([
    f.rt.xaiPlanInternals.resolveAccessToken({ forceRefresh: true }),
    f.rt.xaiPlanInternals.resolveAccessToken({ forceRefresh: true }),
  ])
  assert.equal(a, 'refreshed-access')
  assert.equal(b, 'refreshed-access')
  assert.equal(refreshCalls, 1)

  // Terminal invalid_grant transitions to needs-sign-in and clears secrets.
  failMode = 'invalid_grant'
  await assert.rejects(
    f.rt.xaiPlanInternals.resolveAccessToken({ forceRefresh: true }),
    error => error.state === 'needs-sign-in',
  )
  assert.equal((await f.post('xai-plan')).value.state, 'needs-sign-in')
  assert.equal(f.secrets.get('XAI_PLAN_OAUTH_ACCESS_TOKEN'), undefined)
  assert.equal(f.secrets.get('XAI_PLAN_OAUTH_REFRESH_TOKEN'), undefined)

  // Read-only window allows status reads and refuses sign-in mutations.
  f.rt.setReadOnly('Locked by another window')
  assert.equal((await f.post('xai-plan')).ok, true)
  assert.equal((await f.post('xai-plan-sign-in')).error.code, 'bot/read-only')

  // Remote endpoint boundary classification matches ChatGPT policy.
  assert.equal(isTeamEndpoint('xai-plan'), true)
  assert.equal(isTeamEndpoint('xai-plan-cancel'), true)
  assert.equal(isTeamEndpoint('xai-plan-models'), true)
  assert.equal(isTeamEndpoint('xai-plan-sign-out'), true)
  assert.equal(isComputerOnlyEndpoint('xai-plan-sign-in'), true)
  assert.equal(isComputerOnlyEndpoint('xai-plan-code'), true)
})

test('read-only window never mutates shared DSH route or refreshes tokens; writable boot rebinds stale previous port', async (t) => {
  let refreshCalled = false
  const f = createFixture(t, {
    previous: {
      displayName: 'SpaceXSI (plan)',
      api: 'openai-responses',
      baseURL: 'http://127.0.0.1:19999/v1',
      apiKeyEnv: XAI_PLAN_KEY_REF,
      models: [{ id: 'grok-4.3' }],
      compat: { supportsDeveloperRole: false },
    },
    fetchImpl: async () => {
      refreshCalled = true
      return jsonResponse({ access_token: 'should-not-happen' })
    },
  })
  f.secrets.set('XAI_PLAN_OAUTH_ACCESS_TOKEN', 'existing-access')
  f.secrets.set('XAI_PLAN_OAUTH_REFRESH_TOKEN', 'existing-refresh')
  f.rt.setReadOnly('Locked by primary window')
  await f.start()

  assert.equal(f.calls.credentialSets, 0)
  assert.equal(f.calls.settingsMutates, 0)
  assert.equal(f.routes[XAI_PLAN_PROVIDER].baseURL, 'http://127.0.0.1:19999/v1')
  await assert.rejects(
    f.rt.xaiPlanInternals.resolveAccessToken({ forceRefresh: true }),
    err => err.state === 'temporarily-unavailable',
  )
  assert.equal(refreshCalled, false)
  assert.equal((await f.post('xai-plan-cancel')).error.code, 'bot/read-only')
  assert.equal((await f.post('xai-plan-models')).error.code, 'bot/read-only')

  // Writable boot with a persisted previous route (even signed out) rebinds baseURL to live relay port.
  const f2 = createFixture(t, {
    previous: {
      displayName: 'SpaceXSI (plan)',
      api: 'openai-responses',
      baseURL: 'http://127.0.0.1:19999/v1',
      apiKeyEnv: XAI_PLAN_KEY_REF,
      models: [{ id: 'grok-4.3' }],
      compat: { supportsDeveloperRole: false },
    },
    fetchImpl: async () => { throw new Error('no upstream call expected') },
  })
  // Pretend established metadata exists on disk so signed-out keeps route and rebinds port.
  const { writeFileSync } = await import('node:fs')
  writeFileSync(join(f2.home, 'xai-plan.json'), JSON.stringify({ established: true }))
  await f2.start()
  assert.notEqual(f2.routes[XAI_PLAN_PROVIDER].baseURL, 'http://127.0.0.1:19999/v1')
  assert.match(f2.routes[XAI_PLAN_PROVIDER].baseURL, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
})

test('authQueue serializes signOut vs refresh, revokes both tokens, clears stale account/refresh on fresh login, and extracts 403 nested error', async (t) => {
  let releaseRefresh
  const revokedTokens = []
  let modelsMode = 'ok'
  const f = createFixture(t, {
    fetchImpl: async (url, init) => {
      if (url === 'https://auth.x.ai/oauth2/token') {
        const params = new URLSearchParams(init.body)
        if (params.get('grant_type') === 'refresh_token') {
          await new Promise(resolve => { releaseRefresh = resolve })
          return jsonResponse({ access_token: 'stale-refreshed', refresh_token: 'stale-refresh', expires_in: 3600 })
        }
        // Fresh login returning opaque access token with NO refresh_token and NO account claims.
        await new Promise(resolve => setTimeout(resolve, 25))
        return jsonResponse({ access_token: 'new-opaque-access', expires_in: 3600 })
      }
      if (url === 'https://auth.x.ai/oauth2/revoke') {
        const params = new URLSearchParams(init.body)
        revokedTokens.push([params.get('token'), params.get('token_type_hint')])
        return new Response(null, { status: 200 })
      }
      if (url === 'https://api.x.ai/v1/models') {
        if (modelsMode === '403') return jsonResponse({ error: { message: 'Subscription tier required' } }, 403)
        if (modelsMode === 'empty') return jsonResponse({ data: [] }, 200)
        return jsonResponse({ data: [{ id: 'grok-4.3', name: 'Grok 4.3' }] }, 200)
      }
      throw new Error(`Unexpected fetch ${url}`)
    },
  })
  await f.start()

  // Seed Account A credentials + metadata, start refresh, then signOut before refresh resolves.
  f.secrets.set('XAI_PLAN_OAUTH_ACCESS_TOKEN', 'acctA-access')
  f.secrets.set('XAI_PLAN_OAUTH_REFRESH_TOKEN', 'acctA-refresh')
  const refreshP = f.rt.xaiPlanInternals.resolveAccessToken({ forceRefresh: true })
  await new Promise(r => setTimeout(r, 10))
  const outRes = await f.post('xai-plan-sign-out')
  assert.equal(outRes.ok, true)
  assert.equal(outRes.value.remoteRevocationConfirmed, true)
  assert.deepEqual(revokedTokens, [['acctA-refresh', 'refresh_token'], ['acctA-access', 'access_token']])
  releaseRefresh()
  await assert.rejects(refreshP, err => err.state === 'signed-out')
  assert.equal(f.secrets.get('XAI_PLAN_OAUTH_ACCESS_TOKEN'), undefined)
  assert.equal(f.secrets.get('XAI_PLAN_OAUTH_REFRESH_TOKEN'), undefined)

  // Fresh browser login with opaque token + no refresh_token does not leave old refresh token or old account.
  const b = await f.post('xai-plan-sign-in', { method: 'browser' })
  const state = new URL(b.value.pending.url).searchParams.get('state')
  const redirectUri = new URL(b.value.pending.url).searchParams.get('redirect_uri')

  // Concurrent callback + manual code paste must exchange the auth code only once and return CSP headers.
  const [cbRes, pasteRes] = await Promise.all([
    fetch(`${redirectUri}?code=one-time-code&state=${encodeURIComponent(state)}`),
    f.post('xai-plan-code', { input: `http://127.0.0.1:56121/callback?code=one-time-code&state=${encodeURIComponent(state)}` }),
  ])
  assert.equal(cbRes.headers.get('referrer-policy'), 'no-referrer')
  assert.match(cbRes.headers.get('content-security-policy') ?? '', /default-src 'none'/)
  assert.ok((cbRes.status === 200 && pasteRes.ok === false) || ((cbRes.status === 400 || cbRes.status === 409) && pasteRes.ok === true))
  // Browser callback responds immediately and triggers background synchronize(true).
  for (let i = 0; i < 40; i += 1) {
    if (f.routes[XAI_PLAN_PROVIDER]?.models?.[0]?.id === 'grok-4.3') break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal((await f.post('xai-plan')).value.state, 'connected')
  assert.equal(f.secrets.get('XAI_PLAN_OAUTH_ACCESS_TOKEN'), 'new-opaque-access')
  assert.equal(f.secrets.get('XAI_PLAN_OAUTH_REFRESH_TOKEN'), undefined)
  assert.equal(f.routes[XAI_PLAN_PROVIDER].models[0].id, 'grok-4.3')
  // Default fallback efforts were applied by providers.js on initial save.
  assert.deepEqual(f.routes[XAI_PLAN_PROVIDER].models[0].reasoningEfforts, { low: 'low', medium: 'medium', high: 'high' })
  // User explicitly disables reasoningEfforts -> Refresh models preserves the user's override!
  f.routes[XAI_PLAN_PROVIDER].models[0].reasoningEfforts = false
  const refreshedKeep = await f.post('xai-plan-models')
  assert.equal(refreshedKeep.ok, true)
  assert.equal(f.routes[XAI_PLAN_PROVIDER].models[0].reasoningEfforts, false)

  // 403 nested `{ error: { message } }` extracts real message, never "[object Object]".
  modelsMode = '403'
  const errModels = await f.post('xai-plan-models')
  assert.equal(errModels.ok, false)
  assert.equal(errModels.error.message, 'Subscription tier required')

  // Empty upstream list returns `[]` while preserving existing route models.
  modelsMode = 'empty'
  const emptyModels = await f.post('xai-plan-models')
  assert.equal(emptyModels.ok, true)
  assert.deepEqual(emptyModels.value, [])
  assert.equal(f.routes[XAI_PLAN_PROVIDER].models[0].id, 'grok-4.3')
  assert.ok(f.rt.leaseChecks() >= 2, 'writeMeta checked real teamWriteLease')
})

test('idle cancel does not kill background token refresh, concurrent cancel during signOut still wipes secrets, and real createRuntime store.js lease succeeds', async (t) => {
  let releaseRefresh
  const f = createFixture(t, {
    fetchImpl: async (url) => {
      if (url === 'https://auth.x.ai/oauth2/token') {
        await new Promise(resolve => { releaseRefresh = resolve })
        return jsonResponse({ access_token: 'rotated-access', refresh_token: 'rotated-refresh', expires_in: 3600 })
      }
      if (url === 'https://auth.x.ai/oauth2/revoke') return new Response(null, { status: 200 })
      if (url === 'https://auth.x.ai/oauth2/device/code') {
        return jsonResponse({ device_code: 'd1', user_code: 'EVIL-1', verification_uri: 'https://evil.example/device', expires_in: 60 })
      }
      throw new Error(`Unexpected fetch ${url}`)
    },
  })
  await f.start()
  f.secrets.set('XAI_PLAN_OAUTH_ACCESS_TOKEN', 'orig-access')
  f.secrets.set('XAI_PLAN_OAUTH_REFRESH_TOKEN', 'orig-refresh')

  // Idle cancel() during in-flight refreshTokensNow() must NOT abort or discard rotated tokens.
  const refreshP = f.rt.xaiPlanInternals.resolveAccessToken({ forceRefresh: true })
  await new Promise(r => setTimeout(r, 10))
  await f.post('xai-plan-cancel')
  releaseRefresh()
  assert.equal(await refreshP, 'rotated-access')
  assert.equal(f.secrets.get('XAI_PLAN_OAUTH_ACCESS_TOKEN'), 'rotated-access')
  assert.equal(f.secrets.get('XAI_PLAN_OAUTH_REFRESH_TOKEN'), 'rotated-refresh')

  // Concurrent cancel() while signOut() is running must NOT skip local secret wipe.
  const [outRes] = await Promise.all([f.post('xai-plan-sign-out'), f.post('xai-plan-cancel')])
  assert.equal(outRes.ok, true)
  assert.equal(f.secrets.get('XAI_PLAN_OAUTH_ACCESS_TOKEN'), undefined)
  assert.equal(f.secrets.get('XAI_PLAN_OAUTH_REFRESH_TOKEN'), undefined)

  // Untrusted non-x.ai verification_uri is rejected.
  const evilDevice = await f.post('xai-plan-sign-in', { method: 'device' })
  assert.equal(evilDevice.ok, false)
  assert.match(evilDevice.error.message, /untrusted verification URL/i)

  // Integration check with real createRuntime (real store.js assertTeamWriteLease + real secrets.js).
  const realHome = mkdtempSync(join(tmpdir(), 'dsb-xai-real-rt-'))
  t.after(() => rmSync(realHome, { recursive: true, force: true, maxRetries: 5 }))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, {
    home: realHome,
    github: false,
    xaiPlan: {
      redirectPort: 0,
      fetch: async (url) => {
        if (url === 'https://auth.x.ai/oauth2/token') {
          return jsonResponse({ access_token: 'real-rt-access', refresh_token: 'real-rt-refresh', expires_in: 3600 })
        }
        if (url === 'https://auth.x.ai/oauth2/revoke') return new Response(null, { status: 200 })
        if (url === 'https://api.x.ai/v1/models') return jsonResponse({ data: [{ id: 'grok-4.3' }] })
        throw new Error(`Unexpected fetch ${url}`)
      },
    },
  })
  t.after(() => ctx.dispose())
  await rt.load()
  const started = await rt.xaiPlanEndpoint('xai-plan-sign-in', { method: 'browser' })
  const state = new URL(started.pending.url).searchParams.get('state')
  const finished = await rt.xaiPlanEndpoint('xai-plan-code', { input: `http://127.0.0.1:56121/callback?code=real-code&state=${encodeURIComponent(state)}` })
  assert.equal(finished.state, 'connected')
  const signedOut = await rt.xaiPlanEndpoint('xai-plan-sign-out')
  assert.equal(signedOut.state, 'signed-out')
  assert.equal(signedOut.remoteRevocationConfirmed, true)
})

test('invalid/empty env overrides fall back cleanly instead of throwing out of install(), and generic HTTP 400 refresh keeps tokens', async (t) => {
  const warnings = []
  const home = mkdtempSync(join(tmpdir(), 'dsb-xai-env-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const secrets = new Map([
    ['XAI_PLAN_OAUTH_ACCESS_TOKEN', 'keep-access'],
    ['XAI_PLAN_OAUTH_REFRESH_TOKEN', 'keep-refresh'],
  ])
  const rt = {
    ctx: { get: () => undefined, effect: () => {} },
    home,
    config: {},
    readOnly: () => undefined,
    loadSecrets: async () => {},
    secretValue: name => secrets.get(name),
    secretEndpoint: async (op, body) => { if (op === 'secret-delete') secrets.delete(body.name) },
    warn: (...args) => warnings.push(args.join(' ')),
  }
  installXaiPlan(rt, {
    env: {
      DS_BOT_XAI_OAUTH_ISSUER: '',
      DS_BOT_XAI_API_BASE_URL: 'https://evil.example/v1',
      DS_BOT_XAI_OAUTH_CLIENT_ID: '   ',
    },
    fetchFn: async () => jsonResponse({ error: 'invalid_request' }, 400),
  })
  assert.ok(warnings.some(w => w.includes('ignoring unpinned')))
  await assert.rejects(
    rt.xaiPlanInternals.resolveAccessToken({ forceRefresh: true }),
    err => err.state === 'temporarily-unavailable',
  )
  // Tokens must NOT be wiped on a generic HTTP 400 invalid_request.
  assert.equal(secrets.get('XAI_PLAN_OAUTH_REFRESH_TOKEN'), 'keep-refresh')
})

test('relay maps non-state token errors to 503, deduplicates concurrent 401 refreshes via failedToken, and calls onSuccess', async (t) => {
  let cleared = 0
  let seenFailedToken = null
  let throwPlain = true
  const relay = createXaiPlanRelay({
    getAccessToken: async ({ forceRefresh, failedToken }) => {
      if (throwPlain) throw new Error('Vault is locked')
      if (forceRefresh) {
        seenFailedToken = failedToken
        return 'fresh-token'
      }
      return 'expired-token'
    },
    onSuccess: () => { cleared += 1 },
    upstreamBase: 'https://api.x.ai/v1',
    allowedOrigin: 'https://api.x.ai',
    fetchFn: async (_url, init) => {
      if (init.headers.authorization === 'Bearer expired-token') return jsonResponse({ error: 'expired' }, 401)
      return jsonResponse({ ok: true }, 200)
    },
  })
  const info = await relay.listen()
  t.after(() => relay.close())

  const locked = await fetch(`${info.baseURL}/models`, { headers: { authorization: `Bearer ${info.secret}` } })
  assert.equal(locked.status, 503)

  throwPlain = false
  const ok = await fetch(`${info.baseURL}/models`, { headers: { authorization: `Bearer ${info.secret}` } })
  assert.equal(ok.status, 200)
  assert.equal(seenFailedToken, 'expired-token')
  assert.equal(cleared, 1)
})

test('providersView lists SpaceXSI Plan in addable before sign-in and providerDetail returns a clean subscription setup view', async (t) => {
  const f = createFixture(t, {
    fetchImpl: async (url) => {
      if (url.endsWith('/oauth2/token')) {
        return jsonResponse({
          access_token: makeJwt({ email: 'plan@xai.example', exp: Math.floor(Date.now() / 1000) + 3600 }),
          refresh_token: 'rt-plan-1',
          expires_in: 3600,
        })
      }
      if (url.endsWith('/v1/models')) {
        return jsonResponse({ data: [{ id: 'grok-4.5' }] })
      }
      throw new Error(`Unexpected URL: ${url}`)
    },
  })

  const before = await f.rt.providersView()
  assert.ok(before.addable.some(item => item.id === 'xai-plan' && item.name === 'SpaceXSI Plan' && item.auth === 'xai-plan'))
  assert.equal(before.providers.some(item => item.id === 'xai-plan'), false)

  const draftDetail = await f.rt.providerDetail('xai-plan')
  assert.equal(draftDetail.id, 'xai-plan')
  assert.equal(draftDetail.name, 'SpaceXSI Plan')
  assert.equal(draftDetail.auth, 'xai-plan')
  assert.equal(draftDetail.isNew, true)
  assert.equal(draftDetail.key, null)
  assert.deepEqual(draftDetail.fields, [])
  assert.equal(draftDetail.family, undefined)
  assert.equal(draftDetail.retry, null)

  const started = await f.post('xai-plan-sign-in', { method: 'browser' })
  assert.equal(started.ok, true)
  const state = new URL(started.value.pending.url).searchParams.get('state')
  const done = await f.post('xai-plan-code', { input: `http://127.0.0.1:56121/callback?code=plan-code&state=${encodeURIComponent(state)}` })
  assert.equal(done.ok, true)
  assert.equal(done.value.state, 'connected')

  const after = await f.rt.providersView()
  assert.equal(after.addable.some(item => item.id === 'xai-plan'), false)
  assert.ok(after.providers.some(item => item.id === 'xai-plan' && item.auth === 'xai-plan'))
  const liveDetail = await f.rt.providerDetail('xai-plan')
  assert.equal(liveDetail.isNew, undefined)
  assert.equal(liveDetail.family, 'pi-ai')
  assert.ok(liveDetail.models.served.some(m => m.id === 'grok-4.5'))
})
