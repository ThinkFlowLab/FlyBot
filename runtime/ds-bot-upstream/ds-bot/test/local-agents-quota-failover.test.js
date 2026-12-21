import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { test } from 'node:test'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { engineOf, profileRoute } from '../src/host/local-agents/engines.js'
import {
  DEFAULT_COOLDOWN_MS,
  MAX_COOLDOWN_MS,
  MIN_COOLDOWN_MS,
  QuotaFailoverPool,
  baseRouteOf,
  formatCooldownRemaining,
  parseQuotaCooldownMs,
} from '../src/host/local-agents/failover.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { install as installModels } from '../src/host/models.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function fakeEngine(route, handler) {
  const opens = []
  const prompts = []
  let closed = 0
  let seq = 0
  return {
    route,
    opens,
    prompts,
    get closed() { return closed },
    async open(sessionId, opts) {
      opens.push({ sessionId, opts })
      const events = []
      const waiters = []
      const push = (event) => {
        const waiter = waiters.shift()
        if (waiter !== undefined) waiter(event)
        else events.push(event)
      }
      const sess = {
        acpSessionId: `${route}-cli-${++seq}`,
        resumed: Boolean(opts.resumeId),
        dead: false,
        push,
        next: () => (events.length > 0 ? Promise.resolve(events.shift()) : new Promise(resolve => waiters.push(resolve))),
      }
      if (opts.resumeId && !opts.resumeId.startsWith(`${route}-cli-`)) {
        throw new Error(`cross-account resume leak: ${route} received ${opts.resumeId}`)
      }
      return sess
    },
    async prompt(session, blocks, opts) {
      prompts.push({ session, blocks, opts })
      await handler(session, blocks, opts)
    },
    async closeSession(session) {
      session.dead = true
    },
    async close() {
      closed += 1
    },
    forget() {},
    abortSession() {},
  }
}

async function collectStream(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

test('parseQuotaCooldownMs parses real Antigravity reset durations, ISO timestamps, retryAfterMs, and bounded fallbacks', () => {
  const now = Date.parse('2026-12-10T06:00:00.000Z')

  const agy = parseQuotaCooldownMs(
    { message: '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 71h49m38s.' },
    { now },
  )
  assert.equal(agy.resetsAtKnown, true)
  assert.equal(agy.cooldownMs, ((71 * 60 + 49) * 60 + 38) * 1_000)
  assert.equal(agy.cooldownUntil, now + agy.cooldownMs)

  const iso = parseQuotaCooldownMs({ message: 'Usage limit exceeded; resets at 2026-12-10T07:30:00Z' }, { now })
  assert.equal(iso.resetsAtKnown, true)
  assert.equal(iso.cooldownMs, 90 * 60_000)

  const header = parseQuotaCooldownMs({ providerRetryAfterMs: 45_000, message: '429 Too Many Requests' }, { now })
  assert.equal(header.resetsAtKnown, true)
  assert.equal(header.cooldownMs, 45_000)

  const tiny = parseQuotaCooldownMs({ retryAfterMs: 1_000 }, { now })
  assert.equal(tiny.cooldownMs, MIN_COOLDOWN_MS)

  const huge = parseQuotaCooldownMs({ message: 'Resets in 999d' }, { now })
  assert.equal(huge.cooldownMs, MAX_COOLDOWN_MS)

  const fromQuota = parseQuotaCooldownMs(
    { message: 'quota exceeded' },
    {
      now,
      quotaView: {
        status: 'ok',
        groups: [{ windows: [{ window: '5h', remainingFraction: 0, resetAt: now + 12 * 60_000, disabled: false }] }],
      },
    },
  )
  assert.equal(fromQuota.resetsAtKnown, true)
  assert.equal(fromQuota.cooldownMs, 12 * 60_000)

  const fb1 = parseQuotaCooldownMs({ message: 'quota reached' }, { now, consecutiveExhaustions: 1 })
  const fb2 = parseQuotaCooldownMs({ message: 'quota reached' }, { now, consecutiveExhaustions: 2 })
  const fb3 = parseQuotaCooldownMs({ message: 'quota reached' }, { now, consecutiveExhaustions: 3 })
  const fb4 = parseQuotaCooldownMs({ message: 'quota reached' }, { now, consecutiveExhaustions: 9 })
  assert.equal(fb1.resetsAtKnown, false)
  assert.equal(fb1.cooldownMs, DEFAULT_COOLDOWN_MS)
  assert.equal(fb2.cooldownMs, 15 * 60_000)
  assert.equal(fb3.cooldownMs, 30 * 60_000)
  assert.equal(fb4.cooldownMs, 30 * 60_000)
  assert.equal(formatCooldownRemaining(45_000), '45s')
  assert.equal(formatCooldownRemaining(12 * 60_000), '12m')
  assert.equal(formatCooldownRemaining(2 * 3_600_000 + 15 * 60_000), '2h 15m')
})

test('QuotaFailoverPool enforces strict same-engine boundaries, sign-in/gate guards, ranking, and cooldown recovery', () => {
  let clock = Date.parse('2026-12-10T06:00:00.000Z')
  const pool = new QuotaFailoverPool({ now: () => clock })

  assert.equal(baseRouteOf('local-antigravity'), 'local-antigravity')
  assert.equal(baseRouteOf('local-antigravity@agy2'), 'local-antigravity')
  assert.equal(baseRouteOf('local-acp-custom'), null)

  // Never crosses engine boundary even when passed foreign routes.
  pool.markExhausted('local-antigravity', { error: { message: 'Resets in 10m' } })
  const noCross = pool.selectRoute('local-antigravity', {
    candidates: ['local-antigravity', 'local-codex-cli', 'local-devin-cli'],
    signInState: () => true,
  })
  assert.equal(noCross.route, null)
  assert.equal(noCross.allExhausted, true)
  assert.equal(noCross.poolSize, 1)

  // Respects signInState === false and hasRouteGate === true; prefers confirmed signed-in.
  const picked = pool.selectRoute('local-antigravity', {
    candidates: ['local-antigravity', 'local-antigravity@out', 'local-antigravity@gated', 'local-antigravity@unknown', 'local-antigravity@ready'],
    hasRouteGate: route => route === 'local-antigravity@gated',
    signInState: route => (route === 'local-antigravity@out' ? false : route === 'local-antigravity@ready' ? true : null),
  })
  assert.equal(picked.route, 'local-antigravity@ready')
  assert.equal(picked.switched, true)

  // Multi-group passive quota view does not falsely block when one group still has quota.
  const partialView = {
    status: 'ok',
    fetchedAt: clock,
    groups: [
      { label: 'Gemini', windows: [{ window: '5h', remainingFraction: 0, resetAt: clock + 60_000, disabled: false }] },
      { label: 'Claude', windows: [{ window: '5h', remainingFraction: 0.8, resetAt: clock + 60_000, disabled: false }] },
    ],
  }
  assert.equal(pool.isCoolingDown('local-antigravity@ready', { quotaView: partialView }), false)

  // All windows at 0% passively cools down the account until resetAt.
  const emptyView = {
    status: 'ok',
    fetchedAt: clock,
    groups: [{ label: 'All', windows: [{ window: '5h', remainingFraction: 0, resetAt: clock + 120_000, disabled: false }] }],
  }
  assert.equal(pool.isCoolingDown('local-antigravity@ready', { quotaView: emptyView }), true)

  // Advancing clock past cooldown expires it and restores primary on a cold turn.
  clock += 11 * 60_000
  const recovered = pool.selectRoute('local-antigravity', {
    candidates: ['local-antigravity', 'local-antigravity@ready'],
    signInState: () => true,
  })
  assert.equal(recovered.route, 'local-antigravity')
  assert.equal(recovered.switched, false)

  // Live healthy quota probe clears an earlier runtime exhaustion.
  pool.markExhausted('local-antigravity', { error: { message: 'Resets in 60m' } })
  assert.equal(pool.isCoolingDown('local-antigravity'), true)
  const cleared = pool.observeQuota('local-antigravity', {
    status: 'ok',
    fetchedAt: clock + 5_000,
    groups: [{ windows: [{ window: '5h', remainingFraction: 0.9, resetAt: clock + 3_600_000, disabled: false }] }],
  })
  assert.equal(cleared, true)
  assert.equal(pool.isCoolingDown('local-antigravity'), false)
})

test('LocalAgentAdapter automatically fails over across Antigravity accounts on LOCAL_AGENT_QUOTA without cross-account session bleed, and recovers after cooldown', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-failover-'))
  let clock = Date.parse('2026-12-10T06:00:00.000Z')
  const pool = new QuotaFailoverPool({ now: () => clock })
  const profiles = [
    { id: 'agy2', baseRoute: 'local-antigravity', name: 'AGY 2' },
    { id: 'agy3', baseRoute: 'local-antigravity', name: 'AGY 3' },
  ]
  const routes = ['local-antigravity', 'local-antigravity@agy2', 'local-antigravity@agy3']
  const records = new Map()
  const failovers = []
  const statusEvents = []
  const quotaState = {
    'local-antigravity': 'quota',
    'local-antigravity@agy2': 'ok',
    'local-antigravity@agy3': 'ok',
  }
  const engines = new Map()

  const adapter = new LocalAgentAdapter({
    home,
    rt: {
      warn() {},
      noteLocalAgentEvent(sessionId, event) { statusEvents.push({ sessionId, event }) },
    },
    profiles: () => profiles,
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session) => {
        if (quotaState[route] === 'quota') {
          session.push({ type: 'error', error: { message: '⚠ Individual quota reached. Resets in 20m.' } })
          return
        }
        session.push({ type: 'text', text: `reply-from-${route}` })
        session.push({ type: 'done' })
      })
      engines.set(route, eng)
      return eng
    },
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: routes,
      signInState: () => true,
    }),
    onQuotaExhausted: (route, { error } = {}) => { pool.markExhausted(route, { error }) },
    onQuotaHealthy: route => pool.markHealthy(route),
    onQuotaFailover: (info) => {
      failovers.push(info)
      pool.recordSessionFailover(info.sessionId, {
        requestedRoute: info.requestedRoute,
        activeRoute: info.toRoute,
        fromRoute: info.fromRoute,
        cooldownUntil: info.fromCooldown?.cooldownUntil ?? null,
      })
      statusEvents.push({ sessionId: info.sessionId, event: { type: 'status', text: `${info.fromRoute}->${info.toRoute}` } })
    },
    formatQuotaExhausted: (requestedRoute, { triedRoutes, error } = {}) => {
      let earliestResetAt = null
      for (const route of routes) {
        const active = pool.cooldownOf(route)
        if (active && (earliestResetAt === null || active.cooldownUntil < earliestResetAt)) earliestResetAt = active.cooldownUntil
      }
      return pool.formatAllExhaustedMessage({
        engineName: 'Antigravity',
        triedNames: [...triedRoutes],
        earliestResetAt,
        lastMessage: error?.message ?? '',
      })
    },
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    // Seed an existing record belonging to primary so we prove failover does NOT pass primary's cliSessionId to agy2.
    records.set('sess-1', { route: 'local-antigravity', cliSessionId: 'local-antigravity-cli-old', cwd: home, handedId: 'm0' })

    const chunks1 = await collectStream(adapter.stream({
      sessionId: 'sess-1',
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [
        { id: 'm0', role: 'user', content: [{ type: 'text', text: 'earlier' }] },
        { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }] },
      ],
    }))
    const text1 = chunks1.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.equal(text1, 'reply-from-local-antigravity@agy2')
    assert.equal(failovers.length, 1)
    assert.equal(failovers[0].fromRoute, 'local-antigravity')
    assert.equal(failovers[0].toRoute, 'local-antigravity@agy2')
    assert.equal(pool.isCoolingDown('local-antigravity'), true)
    assert.equal(engines.get('local-antigravity@agy2').opens[0].opts.resumeId, undefined)
    assert.equal(records.get('sess-1').route, 'local-antigravity@agy2')

    // Turn 2 while primary is still cooling down routes directly to agy2 with zero wasted primary prompts.
    const primaryPromptsBefore = engines.get('local-antigravity').prompts.length
    const chunks2 = await collectStream(adapter.stream({
      sessionId: 'sess-1',
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [
        { id: 'm0', role: 'user', content: [{ type: 'text', text: 'earlier' }] },
        { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }] },
        { id: 'm2', role: 'user', content: [{ type: 'text', text: 'follow up' }] },
      ],
    }))
    assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'reply-from-local-antigravity@agy2')
    assert.equal(engines.get('local-antigravity').prompts.length, primaryPromptsBefore)

    // Now agy2 hits quota too -> automatically hops to agy3!
    quotaState['local-antigravity@agy2'] = 'quota'
    const chunks3 = await collectStream(adapter.stream({
      sessionId: 'sess-1',
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [
        { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }] },
        { id: 'm3', role: 'user', content: [{ type: 'text', text: 'third turn' }] },
      ],
    }))
    assert.equal(chunks3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'reply-from-local-antigravity@agy3')
    assert.equal(pool.isCoolingDown('local-antigravity@agy2'), true)

    // Now agy3 ALSO hits quota on a fresh session -> all 3 exhausted -> clear LOCAL_AGENT_QUOTA error with reset window.
    quotaState['local-antigravity@agy3'] = 'quota'
    await assert.rejects(
      () => collectStream(adapter.stream({
        sessionId: 'sess-2',
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'all out' }] }],
      })),
      (error) => {
        assert.equal(error.code, 'LOCAL_AGENT_QUOTA')
        assert.match(error.message, /quota/i)
        return true
      },
    )

    // Advance clock past 20m cooldown & restore primary quota -> new cold turn recovers to primary automatically!
    clock += 25 * 60_000
    quotaState['local-antigravity'] = 'ok'
    await adapter.closeSession('sess-1', 'idle')
    const chunks4 = await collectStream(adapter.stream({
      sessionId: 'sess-1',
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [{ id: 'm4', role: 'user', content: [{ type: 'text', text: 'recovered' }] }],
    }))
    assert.equal(chunks4.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'reply-from-local-antigravity')
    assert.equal(records.get('sess-1').route, 'local-antigravity')

    // One-shot ask() also fails over cleanly when primary hits quota.
    quotaState['local-antigravity'] = 'quota'
    quotaState['local-antigravity@agy2'] = 'ok'
    pool.clear('local-antigravity@agy2')
    const askReply = await adapter.ask('sess-ask', {
      route: 'local-antigravity',
      model: 'gemini-4-neon',
      system: 'sys',
      prompt: 'decide',
    })
    assert.equal(askReply, 'reply-from-local-antigravity@agy2')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('LocalAgentAdapter does NOT replay mid-stream after partial output on LOCAL_AGENT_QUOTA, and arms failover for next turn', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-failover-partial-'))
  const clock = Date.parse('2026-12-10T06:00:00.000Z')
  const pool = new QuotaFailoverPool({ now: () => clock })
  const profiles = [{ id: 'agy2', baseRoute: 'local-antigravity', name: 'AGY 2' }]
  const routes = ['local-antigravity', 'local-antigravity@agy2']
  const records = new Map()
  const armedEvents = []
  let backupPrompts = 0

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {}, noteLocalAgentEvent() {} },
    profiles: () => profiles,
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => fakeEngine(route, async (session) => {
      if (route === 'local-antigravity') {
        session.push({ type: 'text', text: 'partial answer ' })
        await sleep(5)
        session.push({ type: 'error', error: { message: '429 Too Many Requests. Resets in 10m.' } })
        return
      }
      backupPrompts += 1
      session.push({ type: 'text', text: 'backup reply' })
      session.push({ type: 'done' })
    }),
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: routes,
      signInState: () => true,
    }),
    onQuotaExhausted: (route, { error } = {}) => { pool.markExhausted(route, { error }) },
    onQuotaHealthy: route => pool.markHealthy(route),
    onQuotaFailover: info => armedEvents.push(info),
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    const partialChunks = []
    await assert.rejects(
      async () => {
        for await (const chunk of adapter.stream({
          sessionId: 'sess-partial',
          provider: 'local-antigravity',
          model: 'gemini-4-neon',
          messages: [{ id: 'p1', role: 'user', content: [{ type: 'text', text: 'run' }] }],
        })) {
          partialChunks.push(chunk)
        }
      },
      err => err.code === 'LOCAL_AGENT_QUOTA',
    )
    assert.equal(partialChunks.some(c => c.type === 'text-delta' && c.text === 'partial answer '), true)
    assert.equal(backupPrompts, 0, 'must not silently re-run prompt on backup after partial output')
    assert.equal(pool.isCoolingDown('local-antigravity'), true)
    assert.equal(armedEvents.some(e => e.armedForNextTurn === true && e.toRoute === 'local-antigravity@agy2'), true)

    // Next explicit turn now seamlessly uses backup.
    const nextChunks = await collectStream(adapter.stream({
      sessionId: 'sess-partial',
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [
        { id: 'p1', role: 'user', content: [{ type: 'text', text: 'run' }] },
        { id: 'p2', role: 'user', content: [{ type: 'text', text: 'continue' }] },
      ],
    }))
    assert.equal(nextChunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'backup reply')
    assert.equal(backupPrompts, 1)
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('Antigravity and Devin named profile isolation contracts + profile fork capability fix', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-iso-check-'))
  try {
    const agySpec = engineOf(
      profileRoute('local-antigravity', 'agy2'),
      [],
      [{ id: 'agy2', baseRoute: 'local-antigravity', name: 'AGY 2' }],
      { home },
    )
    assert.equal(agySpec.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1')
    assert.deepEqual(agySpec.args, ['acp', '--gemini-dir', agySpec.profileDir, '--app-data-dir', 'antigravity-acp'])

    const devinSpec = engineOf(
      profileRoute('local-devin-cli', 'alt'),
      [],
      [{ id: 'alt', baseRoute: 'local-devin-cli', name: 'Devin Alt' }],
      { home: '/srv/home', platform: 'darwin' },
    )
    assert.deepEqual(devinSpec.args, ['acp', '--process-model', 'in-process'])
    assert.equal(devinSpec.env.XDG_DATA_HOME, posix.join(devinSpec.profileDir, 'data'))
    assert.equal(devinSpec.env.XDG_CONFIG_HOME, posix.join(devinSpec.profileDir, 'config'))
    assert.equal(devinSpec.env.XDG_CACHE_HOME, posix.join(devinSpec.profileDir, 'cache'))

    // Verify localAgentSupportsFork resolves baseRoute for named profiles via installLocalAgents.
    const registered = new Set()
    const effects = []
    const rt = {
      home,
      ctx: {
        get: (name) => (name === 'llm'
          ? {
              listProviders: () => [],
              registerAdapter: (routes) => {
                routes.forEach(r => registered.add(r))
                return Object.assign(() => {}, { replace: next => { registered.clear(); next.forEach(r => registered.add(r)) } })
              },
            }
          : undefined),
        effect: fn => effects.push(fn()),
      },
      state: {
        bots: {
          b1: { id: 'b1', name: 'Coder', model: 'local-codex-cli@work/gpt-6.2', blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli' } },
        },
        localAgents: {
          custom: [],
          profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work' }],
          retiredProfiles: [],
          sessions: {},
          windows: {},
        },
      },
      teamTools: [],
      save: async () => {},
      load: async () => {},
      warn() {},
      releaseKickoff: async () => {},
    }
    installLocalAgents(rt, {
      findExecutable: cmd => (cmd === 'codex' ? '/usr/local/bin/codex' : undefined),
      probeVersion: async () => ({ ok: true, version: 'codex-cli 0.120.0' }),
      probeSignIn: async () => true,
      refreshSearchDirs: async () => {},
    })
    try {
      const canForkBase = await rt.ensureLocalAgentForkCapability('local-codex-cli')
      const canForkProfile = await rt.ensureLocalAgentForkCapability('local-codex-cli@work')
      assert.equal(canForkBase, true)
      assert.equal(canForkProfile, true)
      assert.equal(rt.localAgentSupportsFork('local-codex-cli@work'), true)

      // Adding a new healthy same-engine profile lifts bots blocked on LOCAL_AGENT_QUOTA.
      await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Backup' })
      assert.equal(rt.state.bots.b1.blocked, undefined)
    } finally {
      for (const dispose of effects) await dispose?.()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('models agent/request-error short-circuits LOCAL_AGENT_QUOTA without spinning on retry policies', async () => {
  const handlers = new Map()
  const rt = {
    ctx: {
      on: (event, fn) => handlers.set(event, fn),
      get: () => undefined,
      effect: () => {},
    },
    state: { bots: {}, rooms: {} },
    isBotSession: () => true,
    warn() {},
  }
  installModels(rt)
  const onRequestError = handlers.get('agent/request-error')
  assert.equal(typeof onRequestError, 'function')

  let nextCalled = false
  const decision = await onRequestError(
    {
      agent: { id: 'sess-q' },
      turn: 1,
      step: 1,
      provider: 'local-antigravity',
      signal: new AbortController().signal,
      retryPolicy: { mode: 'normal', maxRetries: 5, retryableCodes: ['LOCAL_AGENT_QUOTA'] },
      failure: { code: 'LOCAL_AGENT_QUOTA', message: 'All 3 Antigravity accounts are out of quota' },
    },
    async () => {
      nextCalled = true
      return { kind: 'retry' }
    },
  )
  assert.equal(decision, undefined)
  assert.equal(nextCalled, false)
})

// Regression: the P1 out-of-order completion race. Bot A starts a long healthy turn
// on an account; meanwhile Bot B hits quota on the SAME account and writes a cooldown;
// A's turn ends successfully afterwards. A's success only proves the account served
// requests started before B's evidence — it must not erase B's cooldown, or the next
// turn would pick the rate-limited account again.
function raceHarness(home, { handler }) {
  const records = new Map()
  const pool = new QuotaFailoverPool({ now: () => Date.parse('2026-12-10T06:00:00.000Z') })
  const routes = ['local-antigravity', 'local-antigravity@agy2']
  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {}, noteLocalAgentEvent() {} },
    profiles: () => [{ id: 'agy2', baseRoute: 'local-antigravity', name: 'AGY 2' }],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => fakeEngine(route, handler),
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: routes,
      signInState: () => true,
    }),
    quotaEpochOf: route => pool.generationOf(route),
    onQuotaExhausted: (route, { error } = {}) => { pool.markExhausted(route, { error }) },
    onQuotaHealthy: (route, { generation } = {}) => pool.markHealthy(route, { generation }),
    onQuotaFailover: () => {},
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })
  return { adapter, pool, records }
}

test('a late healthy stream completion does not erase a fresher cooldown written by a concurrent failure', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-failover-race-'))
  // Gate lets bot A's turn hold mid-stream while bot B's failure lands.
  let releaseA
  const gateA = new Promise(resolve => { releaseA = resolve })
  let gateArmed = false
  const sessions = new Map()
  const { adapter, pool } = raceHarness(home, {
    handler: async (session) => {
      sessions.set(session.acpSessionId, true)
      if (session.quotaBehavior === 'fail') {
        session.push({ type: 'error', error: { message: '429 Too Many Requests. Resets in 20m.' } })
        return
      }
      session.push({ type: 'text', text: 'half reply ' })
      if (!gateArmed) {
        gateArmed = true
        await gateA
      }
      session.push({ type: 'text', text: 'rest of reply' })
      session.push({ type: 'done' })
    },
  })
  try {
    // Patch open() so bot B's session can be told to fail while bot A's succeeds.
    const engineFor = adapter.engine('local-antigravity')
    const rawOpen = engineFor.open.bind(engineFor)
    engineFor.open = async (sessionId, opts) => {
      const session = await rawOpen(sessionId, opts)
      session.quotaBehavior = sessionId === 'sess-b' ? 'fail' : 'ok'
      return session
    }

    const turnA = collectStream(adapter.stream({
      sessionId: 'sess-a',
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [{ id: 'a1', role: 'user', content: [{ type: 'text', text: 'slow turn' }] }],
    }))
    // Let A start and hold inside the gate.
    await sleep(30)
    // B hits quota on the same account; its failover retry runs on the backup account.
    const turnB = collectStream(adapter.stream({
      sessionId: 'sess-b',
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [{ id: 'b1', role: 'user', content: [{ type: 'text', text: 'fast turn' }] }],
    }))
    await turnB
    assert.equal(pool.isCoolingDown('local-antigravity'), true, 'B wrote the cooldown')
    // A finishes successfully only now — its health report is stale evidence.
    releaseA()
    const chunksA = await turnA
    assert.equal(chunksA.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'half reply rest of reply')
    assert.equal(pool.isCoolingDown('local-antigravity'), true, 'the fresher cooldown survives the late success')
    // And the pool keeps routing away from the rate-limited account.
    const picked = pool.selectRoute('local-antigravity', {
      candidates: ['local-antigravity', 'local-antigravity@agy2'],
      signInState: () => true,
    })
    assert.equal(picked.route, 'local-antigravity@agy2')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('a late healthy auxiliary ask does not erase a fresher cooldown written by a concurrent failure', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-failover-ask-race-'))
  let releaseA
  const gateA = new Promise(resolve => { releaseA = resolve })
  let primaryStarted = 0
  const firstSeen = Promise.withResolvers()
  const { adapter, pool } = raceHarness(home, {
    handler: async (session) => {
      if (session.acpSessionId.startsWith('local-antigravity@agy2')) {
        // The backup account always serves.
        session.push({ type: 'text', text: 'backup-decision' })
        session.push({ type: 'done' })
        return
      }
      primaryStarted += 1
      if (primaryStarted === 1) {
        // First ask (bot A) holds in the gate, then succeeds.
        firstSeen.resolve()
        await gateA
        session.push({ type: 'text', text: 'a-decision' })
        session.push({ type: 'done' })
        return
      }
      // Second ask (bot B) hits quota immediately.
      session.push({ type: 'error', error: { message: 'Individual quota reached. Resets in 20m.' } })
    },
  })
  try {
    const askA = adapter.ask('sess-side-a', {
      route: 'local-antigravity', model: 'gemini-4-neon', system: 'sys', prompt: 'decide slowly',
    })
    await firstSeen.promise
    const askB = adapter.ask('sess-side-b', {
      route: 'local-antigravity', model: 'gemini-4-neon', system: 'sys', prompt: 'decide fast',
    })
    // B hit quota on the primary and failed over to the backup account.
    const replyB = await askB
    assert.equal(replyB, 'backup-decision', 'B failed over to the backup account')
    assert.equal(pool.isCoolingDown('local-antigravity'), true, 'B wrote the cooldown')
    releaseA()
    const replyA = await askA
    assert.equal(replyA, 'a-decision')
    assert.equal(pool.isCoolingDown('local-antigravity'), true, 'the fresher cooldown survives the late ask success')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

// Regression: when every signed-in account of the same-engine pool sits in cooldown,
// the adapter must fail fast BEFORE spawning a CLI or sending a prompt — re-hitting
// the rate-limited accounts only burns them further and delays the error the user
// needs. The error names the earliest known recovery moment.
function allCoolingHarness(home) {
  const records = new Map()
  const pool = new QuotaFailoverPool({ now: () => Date.parse('2026-12-10T06:00:00.000Z') })
  const routes = ['local-antigravity', 'local-antigravity@agy2']
  const engines = new Map()
  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {}, noteLocalAgentEvent() {} },
    profiles: () => [{ id: 'agy2', baseRoute: 'local-antigravity', name: 'AGY 2' }],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session) => {
        session.push({ type: 'text', text: 'should never run' })
        session.push({ type: 'done' })
      })
      engines.set(route, eng)
      return eng
    },
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: routes,
      signInState: () => true,
    }),
    quotaEpochOf: route => pool.generationOf(route),
    onQuotaExhausted: (route, { error } = {}) => { pool.markExhausted(route, { error }) },
    onQuotaHealthy: (route, { generation } = {}) => pool.markHealthy(route, { generation }),
    onQuotaFailover: () => {},
    formatQuotaExhausted: (requestedRoute, { triedRoutes } = {}) => {
      let earliestResetAt = null
      for (const route of routes) {
        const active = pool.cooldownOf(route)
        if (active && (earliestResetAt === null || active.cooldownUntil < earliestResetAt)) earliestResetAt = active.cooldownUntil
      }
      return pool.formatAllExhaustedMessage({
        engineName: 'Antigravity',
        triedNames: [...(triedRoutes ?? [])],
        earliestResetAt,
        lastMessage: '',
      })
    },
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })
  const spawnCounts = () => ({
    opens: [...engines.values()].reduce((n, e) => n + e.opens.length, 0),
    prompts: [...engines.values()].reduce((n, e) => n + e.prompts.length, 0),
  })
  return { adapter, pool, engines, spawnCounts }
}

test('a fully cooling pool fails a stream fast without spawning any CLI, naming the recovery window', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-failfast-stream-'))
  const { adapter, pool, engines, spawnCounts } = allCoolingHarness(home)
  try {
    // Both pool members have just proven rate-limited.
    pool.markExhausted('local-antigravity', { error: { message: 'Resets in 20m' } })
    pool.markExhausted('local-antigravity@agy2', { error: { message: 'Resets in 35m' } })
    assert.equal(pool.isCoolingDown('local-antigravity'), true)
    assert.equal(pool.isCoolingDown('local-antigravity@agy2'), true)

    await assert.rejects(
      () => collectStream(adapter.stream({
        sessionId: 'sess-fast',
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [{ id: 'f1', role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      })),
      (error) => {
        assert.equal(error.code, 'LOCAL_AGENT_QUOTA')
        assert.match(error.message, /out of quota/i)
        assert.match(error.message, /earliest cooldown ends in/i)
        return true
      },
    )
    const counts = spawnCounts()
    assert.equal(counts.opens, 0, `no CLI may start while the whole pool cools, got ${counts.opens} opens`)
    assert.equal(counts.prompts, 0, `no prompt may go out while the whole pool cools, got ${counts.prompts} prompts`)
    void engines
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('a fully cooling pool fails an auxiliary ask fast without spawning any CLI, naming the recovery window', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-failfast-ask-'))
  const { adapter, pool, spawnCounts } = allCoolingHarness(home)
  try {
    pool.markExhausted('local-antigravity', { error: { message: 'Resets in 20m' } })
    pool.markExhausted('local-antigravity@agy2', { error: { message: 'Resets in 35m' } })

    await assert.rejects(
      () => adapter.ask('sess-side-fast', {
        route: 'local-antigravity', model: 'gemini-4-neon', system: 'sys', prompt: 'decide',
      }),
      (error) => {
        assert.equal(error.code, 'LOCAL_AGENT_QUOTA')
        assert.match(error.message, /out of quota/i)
        assert.match(error.message, /earliest cooldown ends in/i)
        return true
      },
    )
    const counts = spawnCounts()
    assert.equal(counts.opens, 0, `no CLI may start while the whole pool cools, got ${counts.opens} opens`)
    assert.equal(counts.prompts, 0, `no prompt may go out while the whole pool cools, got ${counts.prompts} prompts`)
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('a lone signed-in account in cooldown fails fast consistently, while a healthy one is never blocked', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-failfast-single-'))
  const records = new Map()
  const pool = new QuotaFailoverPool({ now: () => Date.parse('2026-12-10T06:00:00.000Z') })
  const routes = ['local-antigravity']
  const engines = new Map()
  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {}, noteLocalAgentEvent() {} },
    profiles: () => [],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session) => {
        session.push({ type: 'text', text: 'lone reply' })
        session.push({ type: 'done' })
      })
      engines.set(route, eng)
      return eng
    },
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: routes,
      signInState: () => true,
    }),
    quotaEpochOf: route => pool.generationOf(route),
    onQuotaExhausted: (route, { error } = {}) => { pool.markExhausted(route, { error }) },
    onQuotaHealthy: (route, { generation } = {}) => pool.markHealthy(route, { generation }),
    onQuotaFailover: () => {},
    formatQuotaExhausted: (requestedRoute, { triedRoutes } = {}) => {
      let earliestResetAt = null
      for (const route of routes) {
        const active = pool.cooldownOf(route)
        if (active && (earliestResetAt === null || active.cooldownUntil < earliestResetAt)) earliestResetAt = active.cooldownUntil
      }
      return pool.formatAllExhaustedMessage({
        engineName: 'Antigravity',
        triedNames: [...(triedRoutes ?? [])],
        earliestResetAt,
        lastMessage: '',
      })
    },
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })
  const counts = () => ({
    opens: [...engines.values()].reduce((n, e) => n + e.opens.length, 0),
    prompts: [...engines.values()].reduce((n, e) => n + e.prompts.length, 0),
  })
  try {
    // Healthy single account: no blocking, the turn just runs.
    const chunks = await collectStream(adapter.stream({
      sessionId: 'sess-lone',
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [{ id: 'l1', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))
    assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'lone reply')
    assert.equal(counts().opens > 0, true, 'a healthy single account must keep serving')

    // The same account freshly cooling: the policy is uniform — fail fast instead of
    // hammering the proven-limited account again, with the recovery window in the error.
    pool.markExhausted('local-antigravity', { error: { message: 'Resets in 20m' } })
    const before = counts()
    await assert.rejects(
      () => collectStream(adapter.stream({
        sessionId: 'sess-lone-2',
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [{ id: 'l2', role: 'user', content: [{ type: 'text', text: 'hi again' }] }],
      })),
      (error) => {
        assert.equal(error.code, 'LOCAL_AGENT_QUOTA')
        assert.match(error.message, /out of quota/i)
        return true
      },
    )
    assert.equal(counts().opens, before.opens, 'no extra CLI spawn for the cooling single account')
    assert.equal(counts().prompts, before.prompts, 'no extra prompt for the cooling single account')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})
