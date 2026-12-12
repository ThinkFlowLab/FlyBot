import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { apply } from '../index.js'
import { RelayTransport, RpcClient, SecureTransport, deviceIdFor, generateKeyPair, parsePairingUri, randomToken } from '../link.js'
import { startRelayServer } from '../../link/server/server.ts'
import { fakeAttachments, fakeContext } from './fake-ctx.js'
import { PNG } from 'pngjs'
import { makeFakeTailscale, rejectServeWrites } from './fake-tailscale.js'
import { BROWSER_ALLOWED, DEFAULT_SERVER, install as installPhone, remoteAccessError, resolveRelayCloudIssuer } from '../src/host/phone.js'
import { COMPUTER_ONLY_ENDPOINTS, COMPUTER_ONLY_PREFIXES, TEAM_COMPUTER_PREFIX_EXCEPTIONS, TEAM_ENDPOINTS, isClassifiedEndpoint, isComputerOnlyEndpoint, isTeamEndpoint } from '../src/shared/remote-endpoints.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

// Every test pairs fresh devices off one shared loopback Server; the per-address
// registration cap exists for the public relay, not for a test file's own pairings.
const server = await startRelayServer({ maxNewDevicesPerHour: 1000 })
after(() => server.close())

function open(home) {
  const ctx = fakeContext()
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => { ctx.route = route; return register(route) }
  const rt = apply(ctx, { home, github: false })
  const call = async (endpoint, payload) => (await (await ctx.route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json())
  return { ctx, rt, call }
}

async function until(read, check) {
  for (let tries = 0; tries < 200; tries += 1) {
    const value = await read()
    if (check(value)) return value
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('timed out')
}

function phone(offer, hello, keys = generateKeyPair(), token = randomToken()) {
  const self = { deviceId: deviceIdFor(keys.publicKey), ...keys }
  const relay = new RelayTransport(offer.server, { deviceId: self.deviceId, identityKey: self.publicKey, accessToken: token, targetDeviceId: offer.hostDeviceId })
  const secure = new SecureTransport(relay, self, { deviceId: offer.hostDeviceId, identityKey: offer.hostKey }, { hello, handshakeTimeoutMs: 2_000 })
  const client = new RpcClient(secure, 5_000)
  after(() => client.close())
  return { client, keys, token }
}

test('a phone pairs with the QR code and calls the same endpoints as the window', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  let desk = open(home)
  t.after(async () => { await desk.ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  const first = await desk.call('state', {})
  assert.equal(first.value.phone.mode, 'official')
  assert.equal(first.value.phone.server, DEFAULT_SERVER)
  assert.equal(first.value.phone.on, false)
  assert.equal(first.value.phone.status, 'off')
  assert.equal(first.value.phone.webSupported, true)
  assert.deepEqual(first.value.phone.phones, [])
  assert.equal(first.value.phone.pairing, null)
  assert.equal((await desk.call('phone-set', { server: 'http://relay.test' })).error.code, 'bot/invalid')
  assert.equal((await desk.call('phone-pair', {})).ok, false)

  await desk.call('phone-set', { server: server.url, on: true })
  await until(() => desk.call('state', {}), state => state.value.phone.status === 'online')
  if (process.platform !== 'win32') assert.equal(statSync(join(home, 'phone.json')).mode & 0o777, 0o600)

  const paired = await desk.call('phone-pair', {})
  const offer = parsePairingUri(paired.value.pairing.uri)
  assert.equal(offer.device, undefined)
  assert.equal(parsePairingUri(paired.value.pairing.browserUri).device, 'browser')
  assert.notEqual(parsePairingUri(paired.value.pairing.browserUri).code, offer.code)
  const link = phone(offer, { pairingCode: offer.code, name: 'Pixel' })
  await link.client.connect()
  const state = await link.client.rpc('bot', { endpoint: 'state', payload: {} })
  assert.equal(state.ok, true)
  assert.deepEqual(state.value.bots.map(bot => bot.name), ['Chief'])
  const refused = await link.client.rpc('bot', { endpoint: 'phone-pair', payload: {} })
  assert.equal(refused.error.code, 'bot/refused')
  const quota = await link.client.rpc('bot', { endpoint: 'local-agent-quota', payload: { route: 'local-antigravity' } })
  assert.equal(quota.error.code, 'bot/refused')
  const quotas = await link.client.rpc('bot', { endpoint: 'local-agent-quotas', payload: {} })
  assert.equal(quotas.error.code, 'bot/refused')
  // Migrated domain routes stay subject to the same remote boundary over the live link.
  const diag = await link.client.rpc('bot', { endpoint: 'diagnostics', payload: {} })
  assert.equal(diag.ok, true)
  assert.equal(typeof diag.value.markdown, 'string')
  const telemetry = await link.client.rpc('bot', { endpoint: 'telemetry-status', payload: {} })
  assert.equal(telemetry.ok, false)
  assert.equal(telemetry.error.code, 'bot/refused')

  const listed = (await desk.call('state', {})).value.phone
  assert.equal(listed.pairing, null)
  assert.deepEqual(listed.phones.map(entry => [entry.name, entry.connected]), [['Pixel', true]])
  assert.equal(listed.phones[0].kind, 'phone')
  await link.client.close()

  // The computer keeps its identity across restarts, so the phone comes back without a code.
  await desk.ctx.dispose()
  desk = open(home)
  await until(() => desk.call('state', {}), next => next.value.phone.status === 'online')
  const again = phone(offer, {}, link.keys, link.token)
  await again.client.connect()
  assert.equal((await again.client.rpc('bot', { endpoint: 'state', payload: {} })).ok, true)

  const closed = new Promise(resolve => again.client.onClose(resolve))
  const removed = await desk.call('phone-remove', { id: listed.phones[0].id })
  assert.deepEqual(removed.value.phones, [])
  await closed
  await assert.rejects(phone(offer, {}, link.keys, link.token).client.connect(), { code: 'NOT_PAIRED' })

  await desk.call('phone-set', { on: false })
  assert.equal((await desk.call('state', {})).value.phone.status, 'off')
})

test('local agent quota is readable in a read-only computer window', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-quota-'))
  const { ctx, rt, call } = open(home)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  rt.readOnly = () => 'The team is open elsewhere'
  const quota = await call('local-agent-quota', { route: 'local-claude-code', refresh: true })
  assert.equal(quota.ok, true)
  assert.equal(quota.value.status, 'unsupported')
  const quotas = await call('local-agent-quotas', { cachedOnly: true })
  assert.equal(quotas.ok, true)
  assert.equal(typeof quotas.value.quotas, 'object')
})

test('a browser pairs with its own code and is listed by authenticated kind', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-browser-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const desk = open(home)
  t.after(async () => { await desk.ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await desk.call('phone-set', { server: server.url, on: true })
  await until(() => desk.call('state', {}), state => state.value.phone.status === 'online')
  const paired = await desk.call('phone-pair', {})
  const offer = parsePairingUri(paired.value.pairing.browserUri)
  const link = phone(offer, { pairingCode: offer.code, name: 'iPhone' })
  await link.client.connect()
  const listed = (await desk.call('state', {})).value.phone
  assert.equal(listed.pairing, null)
  assert.equal(listed.phones[0].kind, 'browser')
  assert.equal(listed.phones[0].name, 'iPhone')
  assert.equal((await link.client.rpc('bot', { endpoint: 'state' })).ok, true)
  await link.client.close()
})

test('remote state and live polls never disclose pairing offers, including attached state', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-private-pairing-'))
  const view = { type: 'text', let: { pairing: 'ready', phone: { pairing: 'application data' } }, value: '$pairing' }
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEAM, views: { m1: { id: 'view-1', callId: 'call-1', callSessionId: 'm1', title: 'Status', view, askedAt: 1 } } }))
  const desk = open(home)
  t.after(async () => { await desk.ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await desk.call('phone-set', { server: server.url, on: true })
  await until(() => desk.call('state', {}), state => state.value.phone.status === 'online')
  for (const kind of ['browser', 'phone']) {
    const paired = await desk.call('phone-pair', {})
    const offer = parsePairingUri(kind === 'browser' ? paired.value.pairing.browserUri : paired.value.pairing.uri)
    const link = phone(offer, { pairingCode: offer.code })
    await link.client.connect()
    const before = (await link.client.rpc('bot', { endpoint: 'state', payload: {} })).value
    const opened = (await desk.call('phone-pair', {})).value.pairing
    const desktop = (await desk.call('state', {})).value
    assert.ok(Object.hasOwn(desktop, 'api'))
    assert.deepEqual(desktop.phone.pairing, opened)
    for (const uri of [opened.uri, opened.browserUri]) assert.ok(parsePairingUri(uri).code)
    const answers = [
      await link.client.rpc('bot', { endpoint: 'state', payload: {} }),
      await link.client.rpc('bot', { endpoint: 'state', payload: { since: before.revision, live: before.liveKey } }),
      await link.client.rpc('bot', { endpoint: 'update-bot', payload: { id: 'm1', color: kind === 'browser' ? '#112233' : '#334455' }, state: { since: before.revision } }),
    ]
    assert.equal(answers[1].value.unchanged, true)
    assert.equal(answers[2].state.revision, before.revision + 1)
    assert.deepEqual(answers[0].value.views.m1.view, view)
    assert.deepEqual(answers[2].state.views.m1.view, view)
    for (const answer of answers) {
      assert.equal(answer.ok, true)
      const view = answer.state ?? answer.value
      assert.equal(Object.hasOwn(view, 'api'), false)
      assert.equal(Object.hasOwn(view, 'telemetryPrompt'), false)
      assert.equal(Object.hasOwn(view, 'releaseNotes'), false)
      assert.equal(Object.hasOwn(view, 'userQuestions'), false)
      assert.equal(Object.hasOwn(view, 'sessionQueues'), false)
      assert.ok(view.phone)
      assert.equal(Object.hasOwn(view.phone, 'pairing'), false)
      for (const uri of [opened.uri, opened.browserUri]) {
        assert.equal(JSON.stringify(answer).includes(uri), false)
        assert.equal(JSON.stringify(answer).includes(parsePairingUri(uri).code), false)
      }
    }
    assert.deepEqual((await desk.call('state', {})).value.phone.pairing, opened)
    await link.client.close()
  }
})

test('the host enforces a default-deny browser allowlist across every channel route, and fails closed on unknown devices', async t => {
  const routeHome = mkdtempSync(join(tmpdir(), 'dsb-routes-'))
  const routeDesk = open(routeHome)
  t.after(async () => { await routeDesk.ctx.dispose(); rmSync(routeHome, { recursive: true, force: true, maxRetries: 5 }) })

  // Enumerate all reachable host routes from the live channel registry (registered domain
  // routes + remaining inline cases + prefix-dispatched domains) instead of regex-scanning
  // channel.js, so migrated routes cannot escape remote security classification.
  const runtimeRoutes = routeDesk.rt.channelRoutes()
  const allHostRoutes = new Set(runtimeRoutes.map(entry => entry.endpoint))
  const directChannelRoutes = new Set(runtimeRoutes.filter(entry => entry.kind === 'registered' || entry.kind === 'inline').map(entry => entry.endpoint))
  const registeredRoutes = new Set(runtimeRoutes.filter(entry => entry.kind === 'registered').map(entry => entry.endpoint))
  const computerRoutes = runtimeRoutes.filter(entry => entry.domain === 'computer').map(entry => entry.endpoint)
  const sessionControlRoutes = runtimeRoutes.filter(entry => entry.domain === 'session-controls').map(entry => entry.endpoint)
  const gatedSrc = readFileSync(new URL('../../mobile/src/team/gated.ts', import.meta.url), 'utf8')
  const gatedRoutes = new Set([...gatedSrc.matchAll(/'([^']+)'/g)].map(match => match[1]))

  // Sanity-check that migrated domains and every prefix family are present in the live inventory.
  for (const migrated of ['diagnostics', 'diagnostics-log', 'diagnostics-clear', 'telemetry-status', 'telemetry-update', 'telemetry-reset-id', 'telemetry-clear-log', 'telemetry-client-error']) {
    assert.equal(registeredRoutes.has(migrated), true, `expected ${migrated} to be registered in the live channel registry`)
  }
  for (const requiredPrefix of ['computer-', 'workspace-', 'terminal-', 'engine-', 'engine-feedback-', 'plugins-', 'session-', 'job-', 'connector-']) {
    assert.equal([...allHostRoutes].some(endpoint => endpoint.startsWith(requiredPrefix)), true, `expected live routes for prefix ${requiredPrefix}`)
  }

  // Every host endpoint is explicitly classified. A new endpoint fails here until a
  // maintainer decides whether it acts on the team or on this computer.
  for (const endpoint of allHostRoutes) {
    assert.equal(isClassifiedEndpoint(endpoint), true, `${endpoint} is not classified in shared/remote-endpoints.js`)
    assert.equal(TEAM_ENDPOINTS.has(endpoint) && COMPUTER_ONLY_ENDPOINTS.has(endpoint), false, `${endpoint} is classified twice`)
  }
  for (const endpoint of TEAM_ENDPOINTS) {
    if (COMPUTER_ONLY_PREFIXES.some(prefix => endpoint.startsWith(prefix))) {
      assert.equal(TEAM_COMPUTER_PREFIX_EXCEPTIONS.has(endpoint), true, `${endpoint} matches a computer-only prefix without being a named exception`)
      assert.equal(isComputerOnlyEndpoint(endpoint), false, `${endpoint} is a named team exception`)
    }
  }
  assert.equal(isComputerOnlyEndpoint('computer-not-an-endpoint'), true, 'an accidental computer-* team entry must still fail closed')
  TEAM_ENDPOINTS.add('computer-not-an-endpoint')
  assert.equal(isComputerOnlyEndpoint('computer-not-an-endpoint'), true, 'computer-* prefix wins over the team set outside named exceptions')
  TEAM_ENDPOINTS.delete('computer-not-an-endpoint')
  for (const endpoint of BROWSER_ALLOWED) assert.equal(isTeamEndpoint(endpoint), true, `browser endpoint ${endpoint} is not a team endpoint`)
  for (const endpoint of TEAM_ENDPOINTS) assert.equal(allHostRoutes.has(endpoint) || endpoint === 'push-register' || endpoint === 'push-unregister', true, `team endpoint ${endpoint} is not a real host route`)

  // Every allowlisted endpoint must be a real host route (registered or inline) and strictly disjoint from GATED.
  for (const endpoint of BROWSER_ALLOWED) {
    assert.equal(directChannelRoutes.has(endpoint), true, `allowlisted route ${endpoint} missing from live channel routes`)
    assert.equal(gatedRoutes.has(endpoint), false, `gated route ${endpoint} must never be in BROWSER_ALLOWED`)
  }
  // A newly registered unclassified route must surface in runtime enumeration and fail closed remotely.
  routeDesk.rt.registerChannelRoutes('audit-probe', {
    'probe-unclassified-action': { readOnly: true, handler: () => true },
  })
  assert.equal(routeDesk.rt.channelRoutes().some(entry => entry.endpoint === 'probe-unclassified-action'), true)
  assert.equal(isClassifiedEndpoint('probe-unclassified-action'), false)
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'probe-unclassified-action').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'browser' }, 'probe-unclassified-action').code, 'bot/refused')

  // High-risk RCE, vault, provider, IM, mail, local-agent, computer-use, and unknown routes must be denied to browsers.
  const mustDenyBrowser = [
    ...gatedRoutes,
    'connector-add', 'connector-remove', 'connector-set', 'connector-import', 'connector-import-scan', 'connector-cancel',
    'secret-encrypt', 'secret-decrypt', 'secret-unlock', 'secret-store',
    'provider-models', 'provider-save', 'provider-detail', 'provider-add', 'provider-key', 'provider-remove', 'provider-test',
    'im-add', 'im-update', 'im-remove', 'im-pair', 'im-unpair', 'im-chat', 'im-retry', 'im-login-start', 'im-login-wait',
    'local-agents', 'local-agent-models', 'local-agent-quota', 'local-agent-quotas', 'local-agent-refresh', 'local-agent-add', 'local-agent-update', 'local-agent-remove',
    'mail-account-add', 'mail-account-remove', 'mail-rule-set', 'mail-send-answer', 'mail-sign-in-code',
    ...computerRoutes,
    'future-unlisted-endpoint',
  ]
  for (const endpoint of mustDenyBrowser) {
    assert.equal(BROWSER_ALLOWED.has(endpoint), false, `${endpoint} must not be in BROWSER_ALLOWED`)
  }
  // Fail-closed checks when device lookup returns undefined or an unexpected kind.
  assert.deepEqual(remoteAccessError(undefined, 'state'), { code: 'bot/refused', message: 'This device is not paired', details: {} })
  assert.deepEqual(remoteAccessError(undefined, 'connector-add'), { code: 'bot/refused', message: 'This device is not paired', details: {} })
  assert.deepEqual(remoteAccessError({ deviceId: 'x', kind: 'unknown' }, 'connector-add'), { code: 'bot/refused', message: 'Not available from a browser. Use the phone app or the computer.', details: {} })
  assert.deepEqual(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'phone-pair'), { code: 'bot/refused', message: 'Phones are paired and removed on the computer', details: {} })
  assert.deepEqual(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'api-set'), { code: 'bot/refused', message: 'External API settings and tokens are managed on the computer', details: {} })
  assert.deepEqual(remoteAccessError({ deviceId: 'x', kind: 'browser' }, 'api-token-create'), { code: 'bot/refused', message: 'External API settings and tokens are managed on the computer', details: {} })
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'connector-add'), undefined)
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'session-page').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'local-agent-quota').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'browser' }, 'local-agent-quota').code, 'bot/refused')
  assert.equal(COMPUTER_ONLY_ENDPOINTS.has('local-agent-quota'), true)
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'folder-pick').message, 'Folders are chosen in a window on the computer')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'computer-open-settings').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'computer-shot').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'browser-wait').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'chatgpt-sign-in').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'computer-stop'), undefined)
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'computer-app-answer'), undefined)
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'browser' }, 'computer-app-answer').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'connector-import-scan').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'connector-import').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'engine-feedback-list').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'engine-feedback-put').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'browser' }, 'engine-feedback-delete').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'future-unlisted-endpoint').code, 'bot/refused')
  assert.equal(BROWSER_ALLOWED.has('session-page'), false)
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'job-list').message, 'Background jobs are available on the computer')
  assert.equal(sessionControlRoutes.length >= 10, true, 'session-controls routes are included in remote boundary checks')
  for (const localOnly of ['job-list', 'job-read', 'job-kill', ...sessionControlRoutes, 'workspace-list', 'workspace-read', 'workspace-changes', 'terminal-open', 'terminal-read', 'engine-settings-list', 'engine-settings-mutate', 'engine-account-state', 'speech-catalog', 'speech-configure', 'speech-prepare', 'speech-cancel', 'speech-transcribe', 'telemetry-status', 'telemetry-update', 'telemetry-reset-id', 'telemetry-clear-log', 'telemetry-client-error']) {
    assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, localOnly).code, 'bot/refused')
    assert.equal(remoteAccessError({ deviceId: 'x', kind: 'browser' }, localOnly).code, 'bot/refused')
    assert.equal(BROWSER_ALLOWED.has(localOnly), false)
  }

  // Side App endpoints act on this computer alone: `open` moves a window on it, and
  // read/diff/preview/opened/bytes read files out of the computer's own working
  // folders. They are classified computer-only, never team endpoints, and paired
  // devices fail closed on every one of them.
  for (const endpoint of ['side-app-open', 'side-app-read', 'side-app-diff', 'side-app-preview', 'side-app-opened', 'side-app-bytes']) {
    assert.equal(isClassifiedEndpoint(endpoint), true, `${endpoint} must be classified`)
    assert.equal(isComputerOnlyEndpoint(endpoint), true, `${endpoint} must be computer-only`)
    assert.equal(COMPUTER_ONLY_ENDPOINTS.has(endpoint), true, `${endpoint} must be in the computer-only set`)
    assert.equal(TEAM_ENDPOINTS.has(endpoint), false, `${endpoint} must never widen to the team set`)
    assert.equal(BROWSER_ALLOWED.has(endpoint), false, `${endpoint} must never reach a paired browser`)
    assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, endpoint)?.code, 'bot/refused', `a paired phone fails closed on ${endpoint}`)
    assert.equal(remoteAccessError({ deviceId: 'x', kind: 'browser' }, endpoint)?.code, 'bot/refused', `a paired browser fails closed on ${endpoint}`)
  }

  const home = mkdtempSync(join(tmpdir(), 'dsb-gated-'))
  const ctx = fakeContext()
  const rt = { home, ctx, state: { revision: 0 }, load: async () => {}, readOnly: () => undefined, feedTap: () => () => {}, agentOf: id => (id === 'agent-s1' ? { id: 'a1' } : undefined) }
  installPhone(rt)
  const served = []
  rt.phoneServe(async endpoint => { served.push(endpoint); return { ok: true, value: endpoint } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.phoneEndpoint('phone-set', { server: server.url, on: true })
  await until(async () => rt.phoneView(), view => view.status === 'online')

  const deniedEndpoints = [...allHostRoutes].filter(endpoint => !endpoint.startsWith('phone-') && !endpoint.startsWith('api-') && !endpoint.startsWith('speech-') && !BROWSER_ALLOWED.has(endpoint))
  deniedEndpoints.push('future-unlisted-endpoint')
  for (const kind of ['browser', 'phone']) {
    const view = await rt.phoneEndpoint('phone-pair', {})
    const offer = parsePairingUri(kind === 'browser' ? view.pairing.browserUri : view.pairing.uri)
    const link = phone(offer, { pairingCode: offer.code, name: kind === 'browser' ? 'iPhone' : 'Web browser' })
    await link.client.connect()
    for (const endpoint of deniedEndpoints) {
      const payload = endpoint === 'connector-add' ? { name: 'pwn', command: 'id', args: [] } : {}
      const answer = await link.client.rpc('bot', { endpoint, payload })
      if (kind === 'browser') {
        const legacyComputerMessage = endpoint.startsWith('phone-') || endpoint.startsWith('session-') || endpoint.startsWith('api-')
        if (!legacyComputerMessage) assert.deepEqual(answer, { ok: false, error: { code: 'bot/refused', message: 'Not available from a browser. Use the phone app or the computer.', details: {} } }, endpoint)
        else assert.equal(answer.ok, false, endpoint)
      } else if (isTeamEndpoint(endpoint)) assert.deepEqual(answer, { ok: true, value: endpoint }, endpoint)
      else assert.equal(answer.ok, false, endpoint)
    }
    // DSH Agent chats are phone-only, and so is their media.
    for (const endpoint of ['image', 'file-download', 'markdown-image']) {
      const answer = await link.client.rpc('bot', { endpoint, payload: { sessionId: 'agent-s1' } })
      if (kind === 'browser') assert.deepEqual(answer, { ok: false, error: { code: 'bot/refused', message: 'Not available from a browser. Use the phone app or the computer.', details: {} } }, endpoint)
      else assert.deepEqual(answer, { ok: true, value: endpoint }, endpoint)
    }
    // Subagent image reads via `parent` are computer-only (prevents paired-browser Classic Agent bypass).
    const subImgAnswer = await link.client.rpc('bot', { endpoint: 'image', payload: { sessionId: 'sub-child-1', parent: 'agent-s1', attachmentId: 'att-1' } })
    assert.equal(subImgAnswer.ok, false)
    assert.equal(subImgAnswer.error.code, 'bot/refused')
    for (const endpoint of ['state', 'send', 'chat', 'diagnostics', 'secret-cancel', 'connector-request-cancel']) {
      assert.equal((await link.client.rpc('bot', { endpoint })).ok, true, `${kind} should reach ${endpoint}`)
    }
    await link.client.close()
  }
  const browserServed = served.slice(0, 6)
  assert.deepEqual(browserServed, ['state', 'send', 'chat', 'diagnostics', 'secret-cancel', 'connector-request-cancel'])
})

test('a browser device may stop a Bot background task, as it may stop a chat', () => {
  for (const endpoint of ['stop-chat', 'stop-room-work', 'bot-stop-task']) {
    assert.equal(remoteAccessError({ deviceId: 'x', kind: 'browser' }, endpoint), undefined, endpoint)
  }
})

test('the link strips pairing offers from feed events without changing the desktop payload', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-private-feed-'))
  const ctx = fakeContext()
  let tap
  const rt = { home, ctx, state: { revision: 0 }, load: async () => {}, readOnly: () => undefined, feedTap: listener => { tap = listener; return () => { tap = undefined } } }
  installPhone(rt)
  const application = { pairing: 'user value', phone: { pairing: 'not a phone view' }, view: { let: { pairing: 'ready' } } }
  rt.phoneServe(async () => ({ ok: true, value: application }))
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.phoneEndpoint('phone-set', { server: server.url, on: true })
  await until(async () => rt.phoneView(), view => view.status === 'online')
  for (const kind of ['browser', 'phone']) {
    const paired = await rt.phoneEndpoint('phone-pair', {})
    const offer = parsePairingUri(kind === 'browser' ? paired.pairing.browserUri : paired.pairing.uri)
    const link = phone(offer, { pairingCode: offer.code })
    await link.client.connect()
    await until(async () => tap, callback => typeof callback === 'function')
    const desktop = await rt.phoneEndpoint('phone-pair', {})
    const data = { phone: desktop, views: { m1: application }, empty: null }
    const events = []
    const off = link.client.onEvent(event => events.push(event))
    tap('live', data)
    const event = await until(async () => events[0], Boolean)
    assert.equal(event.event, 'live')
    const { pairing, customServer: _cs, ssh: _ssh, tailscale: _ts, probe: _probe, listening: _listening, ...remote } = desktop
    assert.deepEqual(event.data, { ...data, phone: remote })
    assert.ok(data.phone.pairing.uri)
    assert.ok(data.phone.pairing.browserUri)
    for (const uri of [pairing.uri, pairing.browserUri]) assert.equal(JSON.stringify(event).includes(parsePairingUri(uri).code), false)
    // Terminal output and exit events are computer-local only and must never cross the link.
    tap('terminal', { id: 't1', chunk: 'secret-shell-output\n' })
    tap('terminal-exit', { id: 't1', code: 0 })
    tap('message', application)
    const message = await until(async () => events[1], Boolean)
    assert.deepEqual(message, { event: 'message', data: application })
    assert.equal(events.some(e => e.event === 'terminal' || e.event === 'terminal-exit'), false)
    off()
    assert.deepEqual(await link.client.rpc('bot', { endpoint: 'chat' }), { ok: true, value: application })
    await link.client.close()
  }
})

test('a phone write that moved the team carries the new state in its reply', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const desk = open(home)
  t.after(async () => { await desk.ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  await desk.call('phone-set', { server: server.url, on: true })
  await until(() => desk.call('state', {}), state => state.value.phone.status === 'online')
  const paired = await desk.call('phone-pair', {})
  const offer = parsePairingUri(paired.value.pairing.uri)
  const link = phone(offer, { pairingCode: offer.code, name: 'Pixel' })
  await link.client.connect()

  const before = (await link.client.rpc('bot', { endpoint: 'state', payload: {} })).value.revision

  // The write reply doubles as the `state` answer the phone would have asked for.
  const written = await link.client.rpc('bot', { endpoint: 'update-bot', payload: { id: 'm1', color: '#112233' }, state: { since: before, avatars: 'ref' } })
  assert.equal(written.ok, true)
  assert.equal(written.state.revision, before + 1)
  assert.equal(written.state.bots.find(bot => bot.id === 'm1').color, '#112233')

  // A read with `state` attached carries none: the revision never moved.
  const read = await link.client.rpc('bot', { endpoint: 'models', payload: {}, state: { since: before } })
  assert.equal(read.ok, true)
  assert.equal(read.state, undefined)

  // A rejected write stays a failure and carries no state.
  const failed = await link.client.rpc('bot', { endpoint: 'update-bot', payload: { id: 'ghost', color: '#112233' }, state: { since: before } })
  assert.equal(failed.ok, false)
  assert.equal(failed.state, undefined)

  // Phone link refuses plugins-* and speech-* endpoints and strips `data` from `folders`.
  const pluginDenied = await link.client.rpc('bot', { endpoint: 'plugins-install', payload: { id: 'x' } })
  assert.equal(pluginDenied.ok, false)
  assert.equal(pluginDenied.error.code, 'bot/refused')
  for (const speechEndpoint of ['speech-catalog', 'speech-configure', 'speech-prepare', 'speech-cancel', 'speech-transcribe']) {
    const speechDenied = await link.client.rpc('bot', { endpoint: speechEndpoint, payload: {} })
    assert.equal(speechDenied.ok, false, `${speechEndpoint} must be refused over phone link`)
    assert.equal(speechDenied.error.code, 'bot/refused')
  }
  const localFolders = await desk.call('folders', {})
  assert.equal(typeof localFolders.value.data, 'string')
  const remoteFolders = await link.client.rpc('bot', { endpoint: 'folders', payload: {} })
  assert.equal(remoteFolders.ok, true)
  assert.equal('data' in remoteFolders.value, false, 'paired phone must not see protected data path')

  await link.client.close()
})

test('a bare Server host means the link path; a dead Server shows why', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const desk = open(home)
  t.after(async () => { await desk.ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  // Bare host: the link path is implied.
  const bare = server.url.replace(/\/v1\/link$/, '')
  await desk.call('phone-set', { server: bare, on: true })
  assert.equal((await desk.call('state', {})).value.phone.server, server.url)
  await until(() => desk.call('state', {}), state => state.value.phone.status === 'online')

  // An explicit path is kept as typed. The dead Server is a closed local port, so the
  // refusal is immediate wherever the test runs (a public name may hang on DNS or TCP).
  await desk.call('phone-set', { server: 'ws://127.0.0.1:1/some-path' })
  assert.equal((await desk.call('state', {})).value.phone.server, 'ws://127.0.0.1:1/some-path')
  const state = await until(() => desk.call('state', {}), next => next.value.phone.status === 'offline')
  assert.equal(typeof state.value.phone.error, 'string')

  // Turned off and cleared, the address falls back to the DS Bot relay (off, so nothing dials it).
  await desk.call('phone-set', { on: false })
  await desk.call('phone-set', { server: '' })
  assert.equal((await desk.call('state', {})).value.phone.server, DEFAULT_SERVER)
})

test('paired browsers cannot see or answer Classic Agent approvals in state, live events, or approval-answer, while paired phones can', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-browser-approvals-'))
  const ctx = fakeContext()
  let tap
  const botApproval = { id: 'appr-bot', sessionId: 'm1', botId: 'm1', tool: 'write', reason: 'Bot write', answerable: true, alwaysAllow: { kind: 'extra-dir', dirs: ['/tmp/ext'], scope: 'bot' } }
  const agentApproval = { id: 'appr-agent', sessionId: 'agent-s1', tool: 'write', reason: 'Classic write', answerable: true, alwaysAllow: { kind: 'extra-dir', dirs: ['/tmp/ext'], scope: 'bot' } }
  const approvals = [botApproval, agentApproval]
  const answered = []
  const rt = {
    home,
    ctx,
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: (listener) => { tap = listener; return () => { tap = undefined } },
    agentOf: id => (id === 'agent-s1' ? { id: 'a1' } : undefined),
    approvalsView: () => approvals,
    approvalById: id => approvals.find(entry => entry.id === id),
  }
  installPhone(rt)
  rt.phoneServe(async (endpoint, payload) => {
    if (endpoint === 'state') return { ok: true, value: { revision: 1, work: { approvals } } }
    if (endpoint === 'approval-answer') {
      answered.push(payload)
      return { ok: true, value: true }
    }
    return { ok: true, value: null }
  })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.phoneEndpoint('phone-set', { server: server.url, on: true })
  await until(async () => rt.phoneView(), view => view.status === 'online')

  const pair1 = await rt.phoneEndpoint('phone-pair', {})
  const browserLink = phone(parsePairingUri(pair1.pairing.browserUri), { pairingCode: parsePairingUri(pair1.pairing.browserUri).code, name: 'Chrome' })
  await browserLink.client.connect()

  const pair2 = await rt.phoneEndpoint('phone-pair', {})
  const phoneLink = phone(parsePairingUri(pair2.pairing.uri), { pairingCode: parsePairingUri(pair2.pairing.uri).code, name: 'Pixel' })
  await phoneLink.client.connect()

  await until(async () => tap, callback => typeof callback === 'function')

  // `state` strips Classic Agent approvals for browser, keeps them for phone, and strips `alwaysAllow` for ALL remote devices.
  const browserState = await browserLink.client.rpc('bot', { endpoint: 'state', payload: {} })
  assert.deepEqual(browserState.value.work.approvals.map(a => a.id), ['appr-bot'])
  assert.equal(browserState.value.work.approvals[0].alwaysAllow, undefined)
  const phoneState = await phoneLink.client.rpc('bot', { endpoint: 'state', payload: {} })
  assert.deepEqual(phoneState.value.work.approvals.map(a => a.id), ['appr-bot', 'appr-agent'])
  assert.equal(phoneState.value.work.approvals.every(a => a.alwaysAllow === undefined), true)

  // `live` feed events also filter per device and strip `alwaysAllow` for all remote devices.
  const browserEvents = []
  const phoneEvents = []
  const offBrowser = browserLink.client.onEvent(e => browserEvents.push(e))
  const offPhone = phoneLink.client.onEvent(e => phoneEvents.push(e))
  tap('live', { work: { approvals } })
  const bEvt = await until(async () => browserEvents.find(e => e.event === 'live'), Boolean)
  const pEvt = await until(async () => phoneEvents.find(e => e.event === 'live'), Boolean)
  offBrowser()
  offPhone()
  assert.deepEqual(bEvt.data.work.approvals.map(a => a.id), ['appr-bot'])
  assert.equal(bEvt.data.work.approvals[0].alwaysAllow, undefined)
  assert.deepEqual(pEvt.data.work.approvals.map(a => a.id), ['appr-bot', 'appr-agent'])
  assert.equal(pEvt.data.work.approvals.every(a => a.alwaysAllow === undefined), true)

  // Both paired browsers AND paired phones are refused `choice: 'always'` (Always allow is computer-only).
  const browserAlways = await browserLink.client.rpc('bot', { endpoint: 'approval-answer', payload: { id: 'appr-bot', choice: 'always' } })
  assert.equal(browserAlways.ok, false)
  assert.equal(browserAlways.error.code, 'bot/refused')
  const phoneAlways = await phoneLink.client.rpc('bot', { endpoint: 'approval-answer', payload: { id: 'appr-bot', choice: 'always' } })
  assert.equal(phoneAlways.ok, false)
  assert.equal(phoneAlways.error.code, 'bot/refused')
  assert.equal(answered.length, 0)

  // Paired phones are also refused `answer: 'full'` on computer-app-answer (Full access is computer-only).
  const phoneComputerFull = await phoneLink.client.rpc('bot', { endpoint: 'computer-app-answer', payload: { id: 'ask-1', answer: 'full' } })
  assert.equal(phoneComputerFull.ok, false)
  assert.equal(phoneComputerFull.error.code, 'bot/refused')

  // Browser is refused when trying to answer a Classic Agent approval, but may still answer a Bot approval.
  const denied = await browserLink.client.rpc('bot', { endpoint: 'approval-answer', payload: { id: 'appr-agent', choice: 'allow' } })
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'bot/refused')
  assert.equal(answered.length, 0)

  const allowedBot = await browserLink.client.rpc('bot', { endpoint: 'approval-answer', payload: { id: 'appr-bot', choice: 'allow' } })
  assert.equal(allowedBot.ok, true)
  const allowedAgentOnPhone = await phoneLink.client.rpc('bot', { endpoint: 'approval-answer', payload: { id: 'appr-agent', choice: 'allow' } })
  assert.equal(allowedAgentOnPhone.ok, true)
  assert.deepEqual(answered.map(entry => entry.id), ['appr-bot', 'appr-agent'])

  await browserLink.client.close()
  await phoneLink.client.close()
})

test('paired phones and browsers cannot opt into IM-only Antigravity artifacts (#2405)', async (t) => {
  const relay = await startRelayServer()
  const root = mkdtempSync(join(tmpdir(), 'dsb-phone-artifacts-'))
  const home = join(root, 'data')
  const artifactDir = join(root, '.gemini', 'antigravity-cli', 'brain', 'turn')
  mkdirSync(home)
  mkdirSync(artifactDir, { recursive: true })
  writeFileSync(join(artifactDir, 'plot.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...TEAM,
    bots: { m1: { ...TEAM.bots.m1, model: 'local-antigravity/default' } },
  }))
  const desk = open(home)
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const previousHome = process.env[homeKey]
  process.env[homeKey] = root
  t.after(async () => {
    if (previousHome === undefined) delete process.env[homeKey]
    else process.env[homeKey] = previousHome
    await desk.ctx.dispose()
    await relay.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  await desk.call('phone-set', { server: relay.url, on: true })
  await until(() => desk.call('state', {}), state => state.value.phone.status === 'online')
  for (const key of ['uri', 'browserUri']) {
    const paired = await desk.call('phone-pair', {})
    const offer = parsePairingUri(paired.value.pairing[key])
    const { client } = phone(offer, { pairingCode: offer.code })
    await client.connect()
    const result = await client.rpc('bot', {
      endpoint: 'markdown-image',
      payload: { sessionId: 'm1', path: '~/.gemini/antigravity-cli/brain/turn/plot.png', allowAgentArtifacts: true },
    })
    assert.equal(result.error?.code, 'bot/forbidden', key)
    assert.equal(result.error?.message, 'Image outside workspace', key)
    await client.close()
  }
})

test('paired phones and browsers transfer images and files over binary relay + DSBB without base64', async (t) => {
  const relay = await startRelayServer()
  const root = mkdtempSync(join(tmpdir(), 'dsb-phone-media-e2e-'))
  const home = join(root, 'home')
  const workDir = join(root, 'work')
  mkdirSync(home)
  mkdirSync(workDir)
  // Valid 4x4 PNG for workspace markdown-image preview and upload tests.
  const png = new PNG({ width: 4, height: 4 })
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = 40; png.data[i + 1] = 120; png.data[i + 2] = 220; png.data[i + 3] = 255
  }
  const pngBytes = PNG.sync.write(png)
  writeFileSync(join(workDir, 'chart.png'), pngBytes)
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...TEAM,
    bots: { m1: { ...TEAM.bots.m1, workDir } },
  }))

  const attachments = fakeAttachments()
  const uploadedReceipts = new Map()
  const fileUploads = {
    async uploadStream({ name, data }) {
      const chunks = []
      for await (const chunk of data) chunks.push(Buffer.from(chunk))
      const saved = await attachments.saveFile({ data: Buffer.concat(chunks), name })
      const receiptId = `rcpt-${uploadedReceipts.size + 1}`
      uploadedReceipts.set(receiptId, saved)
      return { receiptId }
    },
  }
  const prompts = []
  const sessionEvents = new Map()
  const ctx = fakeContext({ services: { attachments, fileUploads } })
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  ctx.sessionController = {
    prompt: async (request) => {
      prompts.push(request)
      const list = sessionEvents.get(request.sessionId) ?? []
      const materialized = await Promise.all((request.content ?? []).map(async (block) => {
        if (block?.type === 'file' && uploadedReceipts.has(block.receiptId)) {
          return { type: 'file', attachment: uploadedReceipts.get(block.receiptId) }
        }
        if (block?.type === 'image' && typeof block.data === 'string') {
          const ref = await attachments.saveImage({
            data: Buffer.from(block.data, 'base64'),
            mediaType: block.mediaType ?? 'image/png',
            width: 4,
            height: 4,
          })
          return { type: 'image', attachment: ref }
        }
        return block
      }))
      list.push({ type: 'user/message', seq: list.length + 1, data: { id: `u-${list.length + 1}`, content: materialized, source: { kind: 'user', rpcId: request.requestId } } })
      sessionEvents.set(request.sessionId, list)
      return { accepted: true }
    },
    page: async ({ address, beforeSeq, maxMessages }) => {
      const all = (sessionEvents.get(address.sessionId) ?? []).filter(event => beforeSeq === undefined || event.seq < beforeSeq)
      const events = maxMessages === undefined ? all : all.slice(-maxMessages)
      return { records: events.map(event => ({ event })), hasMore: events.length < all.length }
    },
  }
  ctx.sessions = { get: (id) => ({ id, snapshotEvents: () => [...(sessionEvents.get(id) ?? [])] }), flush: async () => true }
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => { ctx.route = route; return register(route) }
  apply(ctx, { home, github: false })
  const call = async (endpoint, payload) => (await (await ctx.route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json())
  t.after(async () => { await ctx.dispose(); await relay.close(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }) })

  await call('phone-set', { server: relay.url, on: true })
  await until(() => call('state', {}), state => state.value.phone.status === 'online')

  for (const key of ['uri', 'browserUri']) {
    const paired = await call('phone-pair', {})
    const offer = parsePairingUri(paired.value.pairing[key])
    const { client } = phone(offer, { pairingCode: offer.code, name: key === 'uri' ? 'Phone' : 'Web' })
    await client.connect()
    assert.equal(client.supportsBinary(), true, `${key} should negotiate binary RPC + binary relay`)

    const hello = await client.rpc('bot', { endpoint: 'hello', payload: {} })
    assert.equal(hello.ok, true)
    for (const cap of ['send-images', 'send-files', 'stage-upload-chunks', 'markdown-image-preview']) {
      assert.ok(hello.value.capabilities.includes(cap), `${key} hello missing capability ${cap}`)
    }

    // 1. Multi-chunk binary file upload + 1-RTT binary image upload -> send.
    const chunkA = Uint8Array.from({ length: 256 * 1024 }, (_, i) => (i * 11) & 0xff)
    const chunkB = Uint8Array.from({ length: 12_345 }, (_, i) => (i * 5 + 9) & 0xff)
    const totalFileBytes = chunkA.byteLength + chunkB.byteLength
    const started = await client.rpcBinary('bot', {
      endpoint: 'stage-upload-start',
      payload: { kind: 'file', name: `bundle-${key}.bin`, size: totalFileBytes },
    }, chunkA)
    assert.equal(started.result.ok, true, `${key} stage-upload-start failed: ${JSON.stringify(started.result)}`)
    assert.equal(started.result.value.done, false)

    const finished = await client.rpcBinary('bot', {
      endpoint: 'stage-upload-chunk',
      payload: { uploadId: started.result.value.uploadId, offset: chunkA.byteLength, final: true },
    }, chunkB)
    assert.equal(finished.result.ok, true)
    assert.equal(finished.result.value.done, true)

    const stagedImg = await client.rpcBinary('bot', {
      endpoint: 'stage-upload-start',
      payload: { kind: 'image', mediaType: 'image/png', name: 'snap.png', size: pngBytes.length, final: true },
    }, new Uint8Array(pngBytes))
    assert.equal(stagedImg.result.ok, true)
    assert.equal(stagedImg.result.value.done, true)

    const sent = await client.rpc('bot', {
      endpoint: 'send',
      payload: { sessionId: 'm1', text: `media from ${key}`, files: [finished.result.value.id], images: [stagedImg.result.value.id] },
    })
    assert.equal(sent.ok, true, `${key} send failed: ${JSON.stringify(sent)}`)

    const lastPrompt = prompts.at(-1)
    const fileBlock = lastPrompt.content.find(b => b.type === 'file')
    assert.ok(fileBlock?.receiptId, `${key} should attach file block with receiptId`)
    const savedRef = uploadedReceipts.get(fileBlock.receiptId)
    assert.ok(savedRef, `${key} receipt should resolve to saved attachment`)
    const savedFile = attachments.files.get(savedRef.attachmentId)
    assert.equal(savedFile.length, totalFileBytes)
    assert.deepEqual(savedFile.subarray(0, chunkA.byteLength), Buffer.from(chunkA))
    assert.deepEqual(savedFile.subarray(chunkA.byteLength), Buffer.from(chunkB))

    // 2. Binary file-download (zero base64).
    const downloaded = await client.rpcBinary('bot', {
      endpoint: 'file-download',
      payload: { attachmentId: savedRef.attachmentId, sessionId: 'm1', offset: 0, binary: true },
    })
    assert.equal(downloaded.result.ok, true)
    assert.equal(downloaded.result.value.bytes, undefined, 'binary file-download must omit base64 bytes')
    assert.ok(downloaded.binary instanceof Uint8Array && downloaded.binary.byteLength > 0)
    assert.deepEqual(Buffer.from(downloaded.binary), savedFile.subarray(0, downloaded.binary.byteLength))

    // 3. Binary chat image endpoint (zero base64).
    const imgEvent = sessionEvents.get('m1').at(-1)
    const imgAttachmentId = imgEvent.data.content.find(b => b.type === 'image')?.attachment?.attachmentId
    assert.ok(imgAttachmentId, `${key} should materialize image attachment`)
    const fetchedImg = await client.rpcBinary('bot', {
      endpoint: 'image',
      payload: { sessionId: 'm1', attachmentId: imgAttachmentId, preview: true, binary: true },
    })
    assert.equal(fetchedImg.result.ok, true, `${key} image failed: ${JSON.stringify(fetchedImg.result)}`)
    assert.equal(fetchedImg.result.value.data, undefined, 'binary image must omit base64 data')
    assert.ok(fetchedImg.binary instanceof Uint8Array && fetchedImg.binary.byteLength > 0)

    // 4. Binary markdown-image with preview: true (zero base64).
    const mdImg = await client.rpcBinary('bot', {
      endpoint: 'markdown-image',
      payload: { sessionId: 'm1', path: 'chart.png', preview: true, binary: true },
    })
    assert.equal(mdImg.result.ok, true, `${key} markdown-image failed: ${JSON.stringify(mdImg.result)}`)
    assert.equal(mdImg.result.value.bytes, undefined, 'binary markdown-image must omit base64 bytes')
    assert.ok(mdImg.binary instanceof Uint8Array && mdImg.binary.byteLength > 0)

    // 5. Full-resolution >4 MiB markdown image streams in 512 KiB chunks over the 4 MiB tunnel without dropping it.
    if (key === 'uri') {
      const bigBytes = Buffer.alloc(5 * 1024 * 1024, 0x42)
      pngBytes.copy(bigBytes, 0)
      writeFileSync(join(workDir, 'huge.png'), bigBytes)
      const assembled = []
      let first = await client.rpcBinary('bot', {
        endpoint: 'markdown-image',
        payload: { sessionId: 'm1', path: 'huge.png', preview: false, binary: true, chunkable: true },
      })
      assert.equal(first.result.ok, true)
      assert.equal(first.result.value.done, false)
      assert.equal(first.result.value.bytes, undefined)
      assert.ok(first.binary instanceof Uint8Array && first.binary.byteLength > 0)
      assembled.push(Buffer.from(first.binary))
      let offset = first.result.value.nextOffset
      const version = first.result.value.rev
      while (offset < bigBytes.length) {
        const next = await client.rpcBinary('bot', {
          endpoint: 'markdown-image',
          payload: { sessionId: 'm1', path: 'huge.png', preview: false, binary: true, offset, version },
        })
        assert.equal(next.result.ok, true)
        assert.equal(next.result.value.bytes, undefined)
        assembled.push(Buffer.from(next.binary))
        offset = next.result.value.nextOffset
        if (next.result.value.done) break
      }
      assert.deepEqual(Buffer.concat(assembled), bigBytes)
    }

    await client.close()
  }
})

test('a phone reconnecting mid-stream replays the in-flight reply baseline', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-stream-replay-'))
  const ctx = fakeContext()
  let tap
  let replay
  const rt = {
    home,
    ctx,
    state: { revision: 0 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: listener => { tap = listener; return () => { tap = undefined } },
    replayFeed: listener => { replay = listener },
  }
  installPhone(rt)
  rt.phoneServe(async () => ({ ok: true, value: { revision: 0 } }))
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.phoneEndpoint('phone-set', { server: server.url, on: true })
  await until(async () => rt.phoneView(), view => view.status === 'online')

  const paired = await rt.phoneEndpoint('phone-pair', {})
  const offer = parsePairingUri(paired.pairing.uri)
  const first = phone(offer, { pairingCode: offer.code, name: 'Pixel' })
  await first.client.connect()
  await until(async () => tap, callback => typeof callback === 'function')

  // The turn starts while the phone is connected: it sees the live frames.
  const firstEvents = []
  const offFirst = first.client.onEvent(event => firstEvents.push(event))
  tap('stream', { botId: 'm1', sessionId: 'm1c', attemptId: 'a1', phase: 'start' })
  tap('stream', { botId: 'm1', sessionId: 'm1c', attemptId: 'a1', text: 'Hel' })
  await until(async () => firstEvents.length >= 2, Boolean)
  offFirst()
  await first.client.close()

  // The link drops mid-reply: everything streamed meanwhile is invisible to the phone.
  tap('stream', { botId: 'm1', sessionId: 'm1c', attemptId: 'a1', text: 'lo, ' })

  // Reconnecting replays the accumulated reply, so the phone sees the whole text so far.
  const second = phone(offer, { name: 'Pixel' }, first.keys, first.token)
  const events = []
  const offSecond = second.client.onEvent(event => events.push(event))
  await second.client.connect()
  const replayed = []
  if (typeof replay === 'function') {
    replay('hello', { revision: 0 })
    replay('stream', { botId: 'm1', sessionId: 'm1c', attemptId: 'a1', phase: 'start' })
    replay('stream', { botId: 'm1', sessionId: 'm1c', attemptId: 'a1', text: 'Hel' })
    replay('stream', { botId: 'm1', sessionId: 'm1c', attemptId: 'a1', text: 'lo, ' })
    replayed.push('done')
  }
  assert.equal(replayed.length, 1, 'the link must invite a feed replay when a device connects')
  await until(async () => events.filter(entry => entry.event === 'stream').length >= 3, Boolean)
  const streams = events.filter(entry => entry.event === 'stream')
  assert.deepEqual(streams[0].data, { botId: 'm1', sessionId: 'm1c', attemptId: 'a1', phase: 'start' })
  assert.deepEqual(streams[1].data.text, 'Hel')
  assert.deepEqual(streams[2].data.text, 'lo, ')
  offSecond()
  await second.client.close()
})

// Minimal harness around install() for Tailscale Serve persistence tests: the phone
// module runs against a stateful fake `tailscale` CLI and a real loopback DirectHostLink.
function tailscaleHarness(t, home, execFileFn) {
  const ctx = fakeContext()
  const rt = {
    home,
    ctx,
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => {},
  }
  installPhone(rt, {
    probeTailscaleFn: async () => ({
      installed: true,
      cliPath: '/usr/local/bin/tailscale',
      running: true,
      backendState: 'Running',
      ip: '100.77.8.9',
      dnsName: 'desk.tail99.ts.net',
      nodeName: 'desk',
      httpsEnabled: true,
    }),
    probeSshFn: async () => ({ available: true, version: 'OpenSSH_9.9' }),
    execFileFn,
  })
  rt.phoneServe(async (endpoint) => ({ ok: true, value: { endpoint, ok: true } }))
  t.after(async () => { await ctx.dispose() })
  return { ctx, rt }
}

function phoneJson(home) {
  return JSON.parse(readFileSync(join(home, 'phone.json'), 'utf8'))
}

function writeServeOwner(home, patch) {
  writeFileSync(join(home, 'phone.json'), JSON.stringify({
    mode: 'tailscale',
    tailscale: { useServe: true, servePort: 8443, localPort: 0, publicUrl: '' },
    on: true,
    ...patch,
  }))
}

test('tailscale serve ownership persists in phone.json and recovers the ephemeral-port route after an unclean exit', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-serve-owned-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const fake = makeFakeTailscale()
  let teardownKilled = false
  const execFileFn = async (bin, args) => {
    if (teardownKilled && args[args.length - 1] === 'off') {
      throw Object.assign(new Error('tailscaled offline'), { stderr: 'error: tailscaled offline\n' })
    }
    return fake.execFileFn(bin, args)
  }

  // Run 1: the bridge comes online on an OS-assigned ephemeral port and phone.json
  // records which loopback proxy it owns on the serve port.
  const run1 = tailscaleHarness(t, home, execFileFn)
  await run1.rt.phoneEndpoint('phone-set', { mode: 'tailscale', tailscale: { useServe: true, servePort: 8443, localPort: 0 }, on: true })
  const view1 = await until(async () => run1.rt.phoneView(), v => v.status === 'online')
  const target1 = `http://127.0.0.1:${view1.listening.port}`
  assert.deepEqual(phoneJson(home).tailscaleServeOwned, { byPort: { '8443': [target1] } })
  assert.deepEqual(fake.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'], { Proxy: target1 })

  // Unclean exit: teardown never runs its `serve off`, so the `--bg` route and the
  // ownership record survive exactly as a crash or SIGKILL would leave them.
  teardownKilled = true
  await run1.ctx.dispose()
  teardownKilled = false
  assert.deepEqual(fake.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'], { Proxy: target1 }, 'stale route survived the unclean exit')

  // Restart: the ephemeral port moves. The stale route matches the persisted record
  // instead of blocking as a foreign app, and is replaced with the new target.
  const blocker = createServer()
  await new Promise((resolve, reject) => {
    blocker.once('error', reject)
    blocker.listen(view1.listening.port, '127.0.0.1', resolve)
  })
  t.after(() => new Promise(resolve => blocker.close(() => resolve())))
  const run2 = tailscaleHarness(t, home, execFileFn)
  const view2 = await until(async () => run2.rt.phoneView(), v => v.status === 'online')
  assert.notEqual(view2.listening.port, view1.listening.port, 'the restart binds a fresh ephemeral port')
  const target2 = `http://127.0.0.1:${view2.listening.port}`
  assert.deepEqual(
    fake.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'],
    { Proxy: target2 },
    'the stale ephemeral-port route is replaced instead of blocking recovery',
  )
  assert.deepEqual(phoneJson(home).tailscaleServeOwned, { byPort: { '8443': [target2] } }, 'the record collapses to the live target')

  // A clean stop removes the route and clears the record.
  await run2.ctx.dispose()
  assert.equal(fake.state.config.Web, undefined, 'clean stop removes the owned route')
  assert.equal(phoneJson(home).tailscaleServeOwned, undefined, 'clean stop clears the ownership record')
})

test('a foreign or off-port serve route still blocks recovery despite a persisted ownership record', async (t) => {
  // The user replaced `/` with their own app while DS Bot was down: the persisted
  // record must never authorize overwriting it.
  const homeForeign = mkdtempSync(join(tmpdir(), 'dsb-phone-serve-foreign-'))
  t.after(() => rmSync(homeForeign, { recursive: true, force: true, maxRetries: 5 }))
  writeServeOwner(homeForeign, { tailscaleServeOwned: { servePort: 8443, targets: ['http://127.0.0.1:40001'] } })
  const foreignFake = makeFakeTailscale({
    config: { TCP: { 8443: { HTTPS: true } }, Web: { 'desk.tail99.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:9000' } } } } },
  })
  const runA = tailscaleHarness(t, homeForeign, foreignFake.execFileFn)
  const viewA = await until(async () => runA.rt.phoneView(), v => v.status === 'offline' && typeof v.error === 'string' && v.error.length > 0)
  assert.match(viewA.error, /already serves another app at \//)
  assert.equal(
    foreignFake.state.calls.some(([, args]) => args.includes('--bg')),
    false,
    'never writes over the user app despite the persisted record',
  )
  assert.deepEqual(foreignFake.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'], { Proxy: 'http://127.0.0.1:9000' }, 'user app untouched')
  assert.equal(
    foreignFake.state.calls.some(([, args]) => args[args.length - 1] === 'off'),
    false,
    'a refused bridge never tears anything down either',
  )

  // Ownership is scoped to its serve port: a record written for 8443 does not
  // authorize overwriting a route on 8444, even one that looks like ours.
  const homePort = mkdtempSync(join(tmpdir(), 'dsb-phone-serve-port-'))
  t.after(() => rmSync(homePort, { recursive: true, force: true, maxRetries: 5 }))
  writeServeOwner(homePort, {
    tailscale: { useServe: true, servePort: 8444, localPort: 0, publicUrl: '' },
    tailscaleServeOwned: { servePort: 8443, targets: ['http://127.0.0.1:40001'] },
  })
  const portFake = makeFakeTailscale({
    config: { TCP: { 8444: { HTTPS: true } }, Web: { 'desk.tail99.ts.net:8444': { Handlers: { '/': { Proxy: 'http://127.0.0.1:40001' } } } } },
  })
  const runB = tailscaleHarness(t, homePort, portFake.execFileFn)
  const viewB = await until(async () => runB.rt.phoneView(), v => v.status === 'offline' && typeof v.error === 'string' && v.error.length > 0)
  assert.match(viewB.error, /already serves another app at \//)
  assert.equal(
    portFake.state.calls.some(([, args]) => args.includes('--bg')),
    false,
    'the 8443 record never authorizes a write on 8444',
  )
  assert.deepEqual(portFake.state.config.Web['desk.tail99.ts.net:8444'].Handlers['/'], { Proxy: 'http://127.0.0.1:40001' }, 'other-port route untouched')

  // A malformed record in an existing phone.json is ignored safely and never
  // authorizes anything.
  const homeBad = mkdtempSync(join(tmpdir(), 'dsb-phone-serve-bad-'))
  t.after(() => rmSync(homeBad, { recursive: true, force: true, maxRetries: 5 }))
  writeServeOwner(homeBad, { tailscaleServeOwned: { servePort: 8443, targets: 'http://127.0.0.1:40001' } })
  const badFake = makeFakeTailscale({
    config: { TCP: { 8443: { HTTPS: true } }, Web: { 'desk.tail99.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:40001' } } } } },
  })
  const runC = tailscaleHarness(t, homeBad, badFake.execFileFn)
  const viewC = await until(async () => runC.rt.phoneView(), v => v.status === 'offline' && typeof v.error === 'string' && v.error.length > 0)
  assert.match(viewC.error, /already serves another app at \//)
  assert.equal(badFake.state.calls.some(([, args]) => args.includes('--bg')), false, 'malformed records authorize nothing')
})

test('a rejected tailscale serve write preserves the stale route and the persisted targets for the next retry', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-serve-rejected-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  writeServeOwner(home, { tailscaleServeOwned: { servePort: 8443, targets: ['http://127.0.0.1:40001'] } })
  const fake = makeFakeTailscale({
    config: { TCP: { 8443: { HTTPS: true } }, Web: { 'desk.tail99.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:40001' } } } } },
  })
  const run = tailscaleHarness(t, home, rejectServeWrites(fake.execFileFn))
  const view = await until(async () => run.rt.phoneView(), v => v.status === 'offline' && typeof v.error === 'string' && v.error.length > 0)
  assert.match(view.error, /Tailscale Serve failed/)
  assert.deepEqual(
    fake.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'],
    { Proxy: 'http://127.0.0.1:40001' },
    'the rejected write never touched the stale route',
  )
  assert.equal(
    fake.state.calls.some(([, args]) => args[args.length - 1] === 'off'),
    false,
    'stop after the rejection never deletes the untouched previous-generation target',
  )
  const record = phoneJson(home).tailscaleServeOwned
  const targets8443 = record?.byPort?.['8443']
  assert.equal(targets8443?.length, 2)
  assert.ok(targets8443.includes('http://127.0.0.1:40001'), 'the stale target stays recorded so the next retry can still adopt it')
  assert.ok(
    targets8443.some(target => target !== 'http://127.0.0.1:40001' && /^http:\/\/127\.0\.0\.1:\d+$/.test(target)),
    'the new ephemeral target was recorded before the write, so a crash at any point stays recoverable',
  )
})

test('switching serve ports after an unclean exit preserves the old port ownership record for later recovery', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-serve-port-switch-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  // Legacy single-port record for 8443 survives migration into per-port storage when starting on 8444.
  writeServeOwner(home, {
    tailscale: { useServe: true, servePort: 8444, localPort: 0, publicUrl: '' },
    tailscaleServeOwned: { servePort: 8443, targets: ['http://127.0.0.1:40001'] },
  })
  const fake = makeFakeTailscale({
    config: { TCP: { 8443: { HTTPS: true } }, Web: { 'desk.tail99.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:40001' } } } } },
  })
  const run1 = tailscaleHarness(t, home, fake.execFileFn)
  await until(async () => run1.rt.phoneView(), v => v.status === 'online')
  assert.deepEqual(phoneJson(home).tailscaleServeOwned?.byPort?.['8443'], ['http://127.0.0.1:40001'], 'starting on 8444 preserves 8443 ownership record')

  // Switching back to 8443 still recognizes and replaces the stale 40001 route.
  await run1.rt.phoneEndpoint('phone-set', { mode: 'tailscale', tailscale: { useServe: true, servePort: 8443, localPort: 0 }, on: true })
  const viewBack = await until(async () => run1.rt.phoneView(), v => v.status === 'online' && v.tailscale?.servePort === 8443)
  const targetBack = `http://127.0.0.1:${viewBack.listening.port}`
  assert.deepEqual(fake.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'], { Proxy: targetBack })
  assert.deepEqual(phoneJson(home).tailscaleServeOwned, { byPort: { '8443': [targetBack] } })
})

test('phone link coalesces rapid stream text deltas and flushes strictly before phase end', async (t) => {
  const localServer = await startRelayServer()
  t.after(() => localServer.close())
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-stream-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const desk = open(home)
  t.after(async () => { await desk.ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await desk.call('phone-set', { on: true, server: localServer.url })
  await until(() => desk.call('state', {}), state => state.value.phone.status === 'online')
  const offered = await desk.call('phone-pair', {})
  const offer = parsePairingUri(offered.value.pairing.uri)
  const peer = phone(offer, { pairingCode: offer.code, name: 'Android' })
  await peer.client.connect()

  const received = []
  peer.client.onEvent(({ event, data }) => {
    if (event === 'stream') received.push(data)
  })

  desk.rt.publishFeed('stream', { botId: 'm1', sessionId: 'm1', attemptId: 'att-1', phase: 'start' })
  for (let i = 0; i < 80; i += 1) {
    desk.rt.publishFeed('stream', { botId: 'm1', sessionId: 'm1', attemptId: 'att-1', text: 'x' })
  }
  desk.rt.publishFeed('stream', { botId: 'm1', sessionId: 'm1', attemptId: 'att-1', phase: 'end' })

  await until(() => received, list => list.some(ev => ev.phase === 'end'))
  assert.equal(received[0].phase, 'start')
  assert.equal(received.at(-1).phase, 'end')
  const deltas = received.filter(ev => ev.phase === undefined)
  assert.ok(deltas.length < 10, `expected coalesced deltas, got ${deltas.length}`)
  assert.equal(deltas.map(ev => ev.text).join(''), 'x'.repeat(80), 'all text preserved in exact order before end')
})

test('resolveRelayCloudIssuer caches HTTP 404 responses for /v1/auth-info', async () => {
  const cache = new Map()
  let hits = 0
  const fetch404 = async () => {
    hits += 1
    return new Response(null, { status: 404 })
  }
  const first = await resolveRelayCloudIssuer('wss://relay.dsbot.app/v1/link', { fetchFn: fetch404, cache })
  const second = await resolveRelayCloudIssuer('wss://relay.dsbot.app/v1/link', { fetchFn: fetch404, cache })
  assert.equal(first, 'https://auth.dsbot.app')
  assert.equal(second, 'https://auth.dsbot.app')
  assert.equal(hits, 1, '404 auth-info response should be cached across reconnects')
})
