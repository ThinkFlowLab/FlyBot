// PR 1a: readOnly protection of the account endpoints (spec §4.4: in a
// multi-window read-only session every login/logout/account mutation returns
// bot/read-only, while accounts and login-status stay readable) and the
// classification of the new endpoints on the api/bot channel.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { install as installChannel } from '../src/host/channel.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { fakeContext } from './fake-ctx.js'

// Boots the api/bot channel with local agents installed over a read-only
// runtime, mirroring approval-always.test.js's channel wiring.
function setup(t, { readOnly = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acct-ro-'))
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
  const routes = {}
  const realRegister = ctx.connection?.fetch?.register?.bind(ctx.connection.fetch)
  if (realRegister !== undefined) {
    ctx.connection.fetch.register = (opts) => {
      routes[opts.path] = opts
      return realRegister(opts)
    }
  }
  const bots = {}
  const rt = {
    ctx,
    home,
    config: {},
    readOnly: () => (readOnly ? 'This window is read-only. Close the other DS Bot window to make changes here.' : undefined),
    phoneServe: () => {},
    state: { version: 1, revision: 1, bots, rooms: {}, prefs: {}, agents: {}, localAgents: { custom: [], profiles: [], retiredProfiles: [], sessions: {} } },
    chatOwners: new Map(),
    groupOwners: new Map(),
    pastOwners: new Map(),
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    chatOf: () => undefined,
    bootstrap: async () => {},
    catalog: async () => [],
    cachedCatalog: () => [],
    loadSecrets: async () => {},
    secretStoreStatus: () => ({}),
    secretsView: () => [],
    activityView: () => ({}),
    roomWorkView: () => ({}),
    memoryNews: () => ({}),
    memoryReviews: () => [],
    learningView: () => ({}),
    learningSettledView: () => ({}),
    connectorsView: () => ({}),
    capabilityStatusesView: () => ({}),
    phoneView: () => ({}),
    load: async () => {},
    refresh: async () => {},
    save: async () => {},
    warn() {},
    stateView: () => ({}),
    workView: () => ({}),
    teamTools: [],
  }
  installLocalAgents(rt, {
    probeVersion: async () => ({ version: '2.0.0' }),
    probeSignIn: async () => null,
  })
  installChannel(rt)
  t.after(async () => {
    try {
      await ctx.dispose()
      await owner.fiber.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 })
    }
  })
  const callApi = async (endpoint, payload = {}) => {
    const route = routes['/api/bot'] ?? ctx.route
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  return { rt, callApi }
}

test('read-only window: login/logout write endpoints answer bot/read-only; accounts and login-status stay readable', async (t) => {
  const { callApi } = setup(t, { readOnly: true })

  for (const endpoint of ['local-agent-login-begin', 'local-agent-login-submit', 'local-agent-login-cancel', 'local-agent-logout']) {
    const res = await callApi(endpoint, { route: 'local-codex-cli' })
    assert.equal(res.ok, false, `${endpoint} must not run in a read-only window`)
    assert.equal(res.error?.code ?? res.code, 'bot/read-only', `${endpoint} returns the read-only refusal`)
  }

  // Existing write endpoints keep the same protection (baseline, must not regress).
  const legacy = await callApi('local-agent-profile-add', { baseRoute: 'local-claude-code', name: 'Work' })
  assert.equal(legacy.ok, false)
  assert.equal(legacy.error?.code ?? legacy.code, 'bot/read-only')

  // The read side stays reachable: accounts rich view and login-status are in READS.
  for (const endpoint of ['local-agent-accounts', 'local-agent-login-status']) {
    const res = await callApi(endpoint, { route: 'local-codex-cli' })
    assert.equal(res.ok, true, `${endpoint} is a read endpoint and answers in a read-only window: ${JSON.stringify(res).slice(0, 200)}`)
  }
})

test('writable window: write endpoints reach their handler instead of the read-only guard', async (t) => {
  const { callApi } = setup(t, { readOnly: false })
  const res = await callApi('local-agent-login-begin', { route: 'local-codex-cli' })
  // Whatever the outcome (the fake scan finds no codex binary here), the refusal
  // must not be the read-only guard's.
  assert.notEqual(res.error?.code ?? res.code, 'bot/read-only', 'a writable window never sees the read-only refusal')
})
