import test from 'node:test'
import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { install as installSessionLifecycle } from '../src/host/session-lifecycle.js'
import { install as installTools } from '../src/host/tools.js'
import { install as installAgentCommands } from '../src/host/agent-commands.js'
import { install as installCapabilities } from '../src/host/capabilities.js'
import { install as installComputer } from '../src/host/computer/index.js'
import { installBotCodeMode } from '../src/host/bot-code-mode.js'
import { install as installModels } from '../src/host/models.js'
import { install as installDshAdapter } from '../src/host/dsh-adapter.js'
import { install as installEngineSettings } from '../src/host/engine-settings.js'
import { fakeContext } from './fake-ctx.js'

test('session-lifecycle releases non-active archived Sessions, guards active owners, and isolates listener errors', async () => {
  const ctx = fakeContext()
  const warnings = []
  const rt = {
    ctx,
    chatOwners: new Map([['active-chat', 'bot-1']]),
    groupOwners: new Map([['active-group', { botId: 'bot-1', roomId: 'room-1' }]]),
    roomOwners: new Map([['active-room', 'room-1']]),
    agentOf: id => (id === 'active-classic' ? { id: 'agent-1' } : undefined),
    warn: (...args) => warnings.push(args),
  }
  installSessionLifecycle(rt)

  const released = []
  rt.onSessionReleased(() => { throw new Error('boom') })
  rt.onSessionReleased((sessionId, info) => { released.push({ sessionId, reason: info.reason }) })

  // Active owners must NOT be released when DSH emits workspace/session-archived externally.
  for (const activeId of ['active-chat', 'active-group', 'active-room', 'active-classic']) {
    ctx.emit('workspace/session-archived', { sessionId: activeId })
  }
  assert.deepEqual(released, [])

  // Once a segment is no longer an active owner, workspace/session-archived triggers cleanup.
  ctx.emit('workspace/session-archived', { sessionId: 'old-segment-1' })
  assert.deepEqual(released, [{ sessionId: 'old-segment-1', reason: 'archived' }])
  assert.equal(warnings.length, 1, 'throwing listener is logged without blocking siblings')

  // Explicit releaseSession works even without workspace/session-archived.
  assert.equal(rt.releaseSession('retired-task-1', { reason: 'task-archived' }), true)
  assert.deepEqual(released[1], { sessionId: 'retired-task-1', reason: 'task-archived' })

  await ctx.dispose()
  assert.equal(rt.releaseSession('after-dispose'), false, 'releaseSession returns false after plugin dispose')
  assert.equal(released.length, 2, 'listeners are cleared on plugin dispose')
})

test('archiving a retired segment releases scoped tools, command shields, capabilities, and model state without agent/disposed', async () => {
  const disposedTools = []
  let shieldFiberDisposed = false
  let capabilityDisposed = false
  const shadowLifts = []

  const registeredTools = new Map()
  const fakeAgent = {
    id: 'old-part',
    session: { id: 'old-part', header: { id: 'old-part' } },
    ctx: {
      tools: {
        register: (def) => {
          registeredTools.set(def.name, def)
          return () => {
            registeredTools.delete(def.name)
            disposedTools.push(def.name)
          }
        },
        restrict: () => () => {},
      },
      plugin: (pluginObj) => {
        const fakeCmds = {
          list: () => [{ name: 'goal' }],
          register: (cmd) => {
            const lift = () => shadowLifts.push(cmd.name)
            return lift
          },
        }
        pluginObj.apply({ get: name => (name === 'commands' ? fakeCmds : undefined) })
        return {
          dispose: () => { shieldFiberDisposed = true },
        }
      },
      extend: () => ({
        effect: () => {},
        tools: { register: () => () => {} },
      }),
      effect: () => {},
    },
  }
  const ctx = fakeContext({
    services: {
      agents: {
        get: id => (id === 'old-part' ? fakeAgent : undefined),
        list: () => [fakeAgent],
      },
      llm: {
        listProviders: () => [],
        listModels: async () => [],
      },
    },
  })

  let isActive = true
  const rt = {
    ctx,
    home: '/tmp/ds-bot-test-lifecycle-unused',
    config: {},
    teamTools: [{ name: 'test_team_tool', description: 'test', parameters: {}, output: {}, execute: async () => ({}) }],
    state: {
      bots: {
        'bot-1': {
          id: 'bot-1',
          name: 'Chief',
          sessionId: 'old-part',
          segments: [{ sessionId: 'old-part', endedAt: 100 }],
          capabilities: ['cap-a'],
        },
      },
      rooms: {},
      agents: {},
      mainBotIds: ['bot-1'],
      closedCards: { 'old-part': { 'call-1': { ok: true } } },
      exchangeTurns: { 'old-part': [2] },
      sessionModelSelections: {
        'old-part': { requested: { provider: 'deepseek', model: 'v4-flash' }, resolved: { provider: 'deepseek', model: 'v4-flash' } },
      },
    },
    chatOwners: new Map([['old-part', 'bot-1']]),
    groupOwners: new Map(),
    roomOwners: new Map(),
    pastOwners: new Map(),
    taskOwners: new Map(),
    own: (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined),
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    chatOf: () => (isActive ? 'old-part' : 'new-part'),
    selfOf: id => (id === 'old-part' || id === 'new-part' ? 'bot-1' : undefined),
    isBotSession: id => (isActive ? id === 'old-part' : id === 'new-part'),
    agentOf: () => undefined,
    groupSessionsOf: () => [],
    readOnly: () => undefined,
    load: async () => {},
    loadSecrets: async () => {},
    save: async () => {},
    onSaved: () => () => {},
    isLocalRoute: () => false,
    resolveAgent: async id => (id === 'old-part' ? fakeAgent : undefined),
    warn: () => {},
  }

  installSessionLifecycle(rt)
  installAgentCommands(rt)
  installTools(rt)
  installModels(rt)
  installCapabilities(rt)

  // Mount command shield & team tools while `old-part` is active.
  ctx.emit('agent/created', { agent: fakeAgent })
  rt.syncScopedTools()
  assert.ok(registeredTools.has('test_team_tool'), 'active segment receives scoped team tools')
  assert.equal(shieldFiberDisposed, false)

  // Simulate mounting a capability entry by tracking and registering a mock mount disposer via onSessionReleased check.
  rt.onSessionReleased((id) => {
    if (id === 'old-part') capabilityDisposed = true
  })

  // Now simulate part switch: `old-part` leaves `chatOwners`, then DSH emits `workspace/session-archived`
  // WITHOUT firing `agent/disposed`.
  isActive = false
  rt.chatOwners.delete('old-part')
  rt.chatOwners.set('new-part', 'bot-1')
  rt.pastOwners.set('old-part', { botId: 'bot-1' })

  ctx.emit('workspace/session-archived', { sessionId: 'old-part' })

  assert.equal(registeredTools.has('test_team_tool'), false, 'scoped team tools must be disposed on archive')
  assert.ok(disposedTools.includes('test_team_tool'))
  assert.equal(shieldFiberDisposed, true, 'command shield fiber must be disposed on archive')
  assert.ok(shadowLifts.includes('goal'), 'command shadow registrations must be lifted on archive')
  assert.equal(capabilityDisposed, true)
  // Durable UI/chat history & persisted model witness must stay untouched on archive release.
  assert.deepEqual(rt.state.bots['bot-1'].segments, [{ sessionId: 'old-part', endedAt: 100 }])
  assert.deepEqual(rt.state.closedCards['old-part'], { 'call-1': { ok: true } })
  assert.deepEqual(rt.state.exchangeTurns['old-part'], [2])
  assert.ok(rt.state.sessionModelSelections['old-part'] !== undefined, 'archive release only cleans runtime model maps, not durable witnesses')
  await ctx.dispose()
})

test('models.js skips full listSessions() for live sessions and unmatched routes, and coalesces concurrent listings', async () => {
  let listCalls = 0
  let releaseList
  const listGate = new Promise((resolve) => { releaseList = resolve })
  const selected = []

  const ctx = fakeContext({
    services: {
      llm: {
        listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
        listModels: async () => [{ id: 'v4-flash', name: 'V4 Flash' }, { id: 'v4-pro', name: 'V4 Pro' }],
      },
      sessionQuery: {
        listSessions: async () => {
          listCalls += 1
          await listGate
          return [
            { header: { id: 'cold-1', cwd: '/repo/a' }, persisted: true, live: false },
            { header: { id: 'cold-2', cwd: '/repo/b' }, persisted: true, live: false },
          ]
        },
      },
      sessionProjectionCache: {
        cachedSnapshot: () => ({
          values: { modelSelection: { next: { provider: 'deepseek', model: 'v4-flash' }, lastUsed: { provider: 'deepseek', model: 'v4-flash' } } },
        }),
      },
      agents: {
        get: id => (id === 'live-1' ? { id: 'live-1', session: { id: 'live-1', header: { id: 'live-1' } } } : undefined),
      },
    },
  })
  ctx.sessionController = {
    selectModel: async ({ sessionId, provider, model }) => {
      selected.push(`${sessionId}:${provider}/${model}`)
      return { selected: { provider, model } }
    },
  }

  const rt = {
    ctx,
    config: {},
    state: {
      bots: {},
      rooms: {},
      sessionModelSelections: {
        'live-1': { requested: { provider: 'deepseek', model: 'v4-flash' }, resolved: { provider: 'deepseek', model: 'v4-flash' } },
        'cold-1': { requested: { provider: 'deepseek', model: 'v4-flash' }, resolved: { provider: 'deepseek', model: 'v4-flash' } },
      },
    },
    own: (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined),
    readOnly: () => undefined,
    load: async () => {},
    save: async () => {},
    groupSessionsOf: () => [],
    isLocalAgentRef: ref => String(ref ?? '').startsWith('local-'),
    warn: () => {},
  }
  installModels(rt)

  // 1. Live session with matching witness must NOT call listSessions()!
  await rt.selectSessionModel('live-1', { provider: 'deepseek', model: 'v4-flash' })
  assert.equal(listCalls, 0, 'live session must not trigger full sessionQuery.listSessions() scan')
  assert.deepEqual(selected, ['live-1:deepseek/v4-flash'])

  // 2. Concurrent cold lookups coalesce into a single listSessions() scan.
  const p1 = rt.sessionModelScope('cold-1', { cwd: '/default' }, 'local-codex-cli/gpt')
  const p2 = rt.sessionModelScope('cold-2', { cwd: '/default' }, 'local-codex-cli/gpt')
  const p3 = rt.selectSessionModel('cold-1', { provider: 'deepseek', model: 'v4-flash' })
  releaseList()
  const [scope1, scope2] = await Promise.all([p1, p2, p3])
  assert.equal(listCalls, 1, 'concurrent cold lookups must coalesce into one listSessions() call')
  assert.deepEqual(scope1, { cwd: '/repo/a' })
  assert.deepEqual(scope2, { cwd: '/repo/b' })
  assert.deepEqual(selected, ['live-1:deepseek/v4-flash'], 'matching cold session was skipped without selectModel')

  // 3. After initial prune, changing to a different model skips listSessions() even without TTL hit.
  // Force TTL expiry isn't needed to check unmatched route short-circuit, and with fresh route it goes straight to selectModel.
  await rt.selectSessionModel('fresh-1', { provider: 'deepseek', model: 'v4-pro' })
  assert.equal(listCalls, 1, 'unwitnessed new session must not trigger listSessions() after startup prune')
  assert.deepEqual(selected, ['live-1:deepseek/v4-flash', 'fresh-1:deepseek/v4-pro'])
  await ctx.dispose()
})

test('dsh-adapter readSessionEvidence prefers point observeSession over full-listing readSession', async () => {
  let observeCalls = 0
  let disposedCount = 0
  let readSessionCalls = 0

  const ctx = fakeContext({
    services: {
      sessionQuery: {
        observeSession: async (sessionId, options) => {
          observeCalls += 1
          assert.equal(sessionId, 'cold-ev-1')
          assert.equal(options.projectionMode, 'none')
          return {
            header: { id: sessionId },
            events: [{ seq: 0, type: 'user/message', data: { content: 'hi' } }],
            [Symbol.dispose]() { disposedCount += 1 },
          }
        },
        readSession: async () => {
          readSessionCalls += 1
          return { events: [] }
        },
      },
    },
  })

  const rt = {
    ctx,
    config: {},
    state: { bots: {}, rooms: {} },
    warn: () => {},
  }
  installDshAdapter(rt)

  const res = await rt.readSessionEvidence('cold-ev-1')
  assert.equal(res.status, 'ok')
  assert.equal(res.events.length, 1)
  assert.equal(observeCalls, 1)
  assert.equal(disposedCount, 1, 'observation lease must be disposed immediately')
  assert.equal(readSessionCalls, 0, 'readSession (full corpus listing) must not be called when observeSession succeeds')
  await ctx.dispose()
})

test('engine-settings coalesces concurrent passive session listings and invalidates on archive/unarchive without stale overwrite', async () => {
  const ctx = fakeContext()
  let listCalls = 0
  let releaseFirst
  const firstGate = new Promise((resolve) => { releaseFirst = resolve })
  const archived = ['s-arch-1']

  ctx.sessionController = {
    list: async () => {
      listCalls += 1
      const callNum = listCalls
      if (callNum === 1) await firstGate
      return {
        items: [
          { sessionId: 's-classic-1', title: `Classic #${callNum}`, updatedAt: 1000 + callNum, running: false, blank: false },
          { sessionId: 's-arch-1', title: `Arch #${callNum}`, updatedAt: 900 + callNum, running: false, blank: false },
        ],
      }
    },
  }
  ctx.workspaceRegistry = {
    get archivedSessionIds() { return archived },
    list: () => [],
    unarchiveSession: async (id) => {
      const idx = archived.indexOf(id)
      if (idx >= 0) archived.splice(idx, 1)
    },
  }

  const rt = {
    ctx,
    config: {},
    state: {
      bots: {},
      rooms: {},
      agents: { a1: { id: 'a1', sessions: ['s-classic-1'] } },
    },
    load: async () => {},
    readOnly: () => undefined,
    isTeamSession: () => false,
    agentOf: id => (id === 's-classic-1' ? rt.state.agents.a1 : undefined),
    warn: () => {},
  }
  installSessionLifecycle(rt)
  installEngineSettings(rt)

  // Two concurrent reads share one single sessionController.list() call.
  const pClassic = rt.engineEndpoint('classic-sessions', {})
  const pArchived = rt.engineEndpoint('archived-list', {})
  // A third caller with its own AbortController aborts without cancelling the shared scan.
  const ac = new AbortController()
  const pAborted = rt.engineEndpoint('classic-sessions', {}, ac.signal)
  ac.abort(new Error('caller cancelled'))
  await assert.rejects(pAborted, /caller cancelled/)

  releaseFirst()
  const [classicRes, archivedRes] = await Promise.all([pClassic, pArchived])
  assert.equal(listCalls, 1, 'concurrent classic-sessions and archived-list must coalesce into 1 scan')
  assert.equal(classicRes.sessions[0].title, 'Classic #1')
  assert.equal(archivedRes.sessions[0].title, 'Arch #1')

  // Subsequent read within short TTL hits cache without rescanning.
  const cachedClassic = await rt.engineEndpoint('classic-sessions', {})
  assert.equal(listCalls, 1)
  assert.equal(cachedClassic.sessions[0].title, 'Classic #1')

  // Unarchiving invalidates cache immediately so next read fetches fresh metadata.
  await rt.engineEndpoint('archived-unarchive', { sessionId: 's-arch-1', adopt: false })
  const freshClassic = await rt.engineEndpoint('classic-sessions', {})
  assert.equal(listCalls, 2, 'archived-unarchive must invalidate passive session cache')
  assert.equal(freshClassic.sessions[0].title, 'Classic #2')

  // Emitting workspace/session-archived for a non-active session also invalidates cache immediately.
  ctx.emit('workspace/session-archived', { sessionId: 's-arch-2' })
  const afterArchive = await rt.engineEndpoint('classic-sessions', {})
  assert.equal(listCalls, 3)
  assert.equal(afterArchive.sessions[0].title, 'Classic #3')
  await ctx.dispose()
})

test('computer/index.js does not rebuild applied restrictions on archived Agents during refreshComputer()', async () => {
  let restrictCalls = 0
  let liftCalls = 0
  let assembleHooks = 0
  const savedListeners = new Set()
  const fakeAgent = {
    id: 'archived-bot-seg',
    session: { id: 'archived-bot-seg', header: { id: 'archived-bot-seg' } },
    ctx: {
      tools: {
        list: () => [{ name: 'computer_screenshot' }],
        restrict: () => {
          restrictCalls += 1
          return () => { liftCalls += 1 }
        },
        register: () => () => {},
      },
      on: (event) => {
        if (event === 'system-prompt/assemble') assembleHooks += 1
        return () => {}
      },
    },
  }
  const ctx = fakeContext({
    services: {
      agents: {
        get: id => (id === 'archived-bot-seg' ? fakeAgent : undefined),
        list: () => [fakeAgent],
      },
      tools: {
        schemas: () => [{ name: 'cua' }],
      },
    },
  })
  ctx.tools = ctx.get('tools')

  let active = true
  const rt = {
    ctx,
    home: '/tmp/ds-bot-test-computer-unused',
    config: {},
    teamTools: [],
    state: {
      bots: { b1: { id: 'b1', name: 'Chief', sessionId: 'archived-bot-seg', computer: false } },
      rooms: {},
      agents: {},
      prefs: {},
    },
    chatOwners: new Map([['archived-bot-seg', 'b1']]),
    groupOwners: new Map(),
    roomOwners: new Map(),
    pastOwners: new Map(),
    taskOwners: new Map(),
    own: (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined),
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    selfOf: () => 'b1',
    isBotSession: id => active && id === 'archived-bot-seg',
    agentOf: () => undefined,
    readOnly: () => undefined,
    load: async () => {},
    save: async () => {},
    onSaved: (fn) => { savedListeners.add(fn); return () => savedListeners.delete(fn) },
    warn: () => {},
  }
  installSessionLifecycle(rt)
  installComputer(rt)

  // Initial agent/created applies computer denial on active bot session.
  ctx.emit('agent/created', { agent: fakeAgent })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(restrictCalls, 1)
  assert.equal(assembleHooks, 1)

  // Archive the segment while DSH keeps fakeAgent in `agents.list()`.
  active = false
  rt.chatOwners.delete('archived-bot-seg')
  rt.pastOwners.set('archived-bot-seg', { botId: 'b1' })
  ctx.emit('workspace/session-archived', { sessionId: 'archived-bot-seg' })
  assert.ok(liftCalls >= 1, 'release lifts existing computer restrictions')

  const restrictsAfterRelease = restrictCalls
  const hooksAfterRelease = assembleHooks
  // Subsequent rt.onSaved triggers refreshComputer() over `agents.list()`: must skip released agent!
  for (const fn of savedListeners) fn()
  assert.equal(restrictCalls, restrictsAfterRelease, 'refreshComputer must not re-restrict released archived Agent')
  assert.equal(assembleHooks, hooksAfterRelease, 'refreshComputer must not re-attach assemble hook on released archived Agent')
  await ctx.dispose()
})

test('bot-code-mode disposes native fallback fiber when an archived Agent is released without agent/disposed', async (t) => {
  const root = new Context()
  t.after(() => root.fiber.dispose())
  const executors = new Map()
  const toolsService = {
    setExecutor() {
      return () => {}
    },
    selectExecutor(key) {
      if (!executors.has(key)) throw new Error('no executor')
      return executors.get(key)
    },
  }
  root.provide('tools', toolsService)
  const fakeAgent = { id: 'cm-old', session: { id: 'cm-old' } }
  const agentScope = createScope(root, fakeAgent)
  t.after(() => agentScope.dispose())

  let fallbackFiberDisposed = false
  let fallbackExecutorDisposed = false
  const fakeFallbackExec = { kind: 'native-fallback' }

  const origPlugin = agentScope.ctx.plugin.bind(agentScope.ctx)
  agentScope.ctx.plugin = (pluginObj) => {
    if (pluginObj?.name === 'ds-bot-code-mode-fallback') {
      const child = {
        tools: {
          setExecutor(exec) {
            executors.set(fakeAgent, exec)
            return () => {
              fallbackExecutorDisposed = true
              if (executors.get(fakeAgent) === exec) executors.delete(fakeAgent)
            }
          },
        },
      }
      const fiber = Promise.resolve().then(() => pluginObj.apply(child))
      fiber.dispose = async () => { fallbackFiberDisposed = true }
      return fiber
    }
    return origPlugin(pluginObj)
  }
  fakeAgent.ctx = agentScope.ctx

  const savedListeners = new Set()
  let isBot = true
  const rt = {
    ctx: root,
    chatOwners: new Map([['cm-old', 'b1']]),
    groupOwners: new Map(),
    roomOwners: new Map(),
    agentOf: () => undefined,
    isBotSession: id => isBot && id === 'cm-old',
    onSaved: fn => { savedListeners.add(fn); return () => savedListeners.delete(fn) },
    warn: () => {},
  }
  installSessionLifecycle(rt)

  const fakePlugin = {
    apply: () => {},
    createFallbackExecutor: () => fakeFallbackExec,
  }
  installBotCodeMode(rt, { ctx: root, plugin: fakePlugin, config: {} })

  // Mount code-mode while Bot owns session.
  rt.scopeCodeMode(fakeAgent)
  // Lose Bot ownership -> triggers releaseEntry({ restore: true }) which mounts native fallback fiber.
  isBot = false
  rt.chatOwners.delete('cm-old')
  await rt.scopeCodeMode(fakeAgent)
  assert.equal(executors.get(fakeAgent), fakeFallbackExec, 'native fallback executor is mounted after losing Bot ownership')

  // Now archive the session WITHOUT agent/disposed: fallback fiber & executor must be disposed!
  root.emit('workspace/session-archived', { sessionId: 'cm-old' })
  await rt.awaitSessionRelease('cm-old')
  assert.equal(fallbackExecutorDisposed, true, 'fallback executor must be disposed on archive release')
  assert.equal(fallbackFiberDisposed, true, 'fallback fiber must be disposed on archive release')
  assert.equal(executors.has(fakeAgent), false)

  // Restore the deleted Bot's chat in Classic mode (still the same live Agent, not a Bot session):
  // `workspace/session-unarchiving` must restore a working native executor so tools can execute again,
  // even after a fresh plugin re-install (hot-reload) that has no prior WeakSet state for `fakeAgent`.
  root.provide('agents', {
    get: id => (id === 'cm-old' ? fakeAgent : undefined),
    list: () => [fakeAgent],
  })
  await root.parallel('workspace/session-unarchiving', { sessionId: 'cm-old' })
  assert.equal(toolsService.selectExecutor(fakeAgent), fakeFallbackExec, 'restored non-Bot live Agent must regain native executor on unarchive')

  // Simulate archive -> hot-reload (new installBotCodeMode instance) -> unarchive.
  root.emit('workspace/session-archived', { sessionId: 'cm-old' })
  await rt.awaitSessionRelease('cm-old')
  assert.equal(executors.has(fakeAgent), false)
  const reloadedScope = root.plugin({
    name: 'reloaded-code-mode-host',
    apply(c) {
      installBotCodeMode(rt, { ctx: c, plugin: fakePlugin, config: {} })
    },
  })
  t.after(() => reloadedScope.dispose())
  await root.parallel('workspace/session-unarchiving', { sessionId: 'cm-old' })
  assert.equal(toolsService.selectExecutor(fakeAgent), fakeFallbackExec, 'reloaded code-mode instance still restores native executor on unarchive')
})

test('bot-code-mode cold-session unarchiving on a Cordis child plugin without agents inject completes with zero warnings', async (t) => {
  const root = new Context()
  t.after(() => root.fiber.dispose())

  const executors = new Map()
  const liveAgents = new Map()
  const fakeFallbackExec = { kind: 'native-fallback' }

  class FakeTools extends Service {
    constructor(ctx) {
      super(ctx, 'tools', true)
    }
    setExecutor() {
      return () => {}
    }
    selectExecutor(key) {
      if (!executors.has(key)) throw new Error('no executor')
      return executors.get(key)
    }
  }
  class FakeSystemPrompt extends Service {
    constructor(ctx) {
      super(ctx, 'systemPrompt', true)
    }
  }
  class FakeAgents extends Service {
    constructor(ctx) {
      super(ctx, 'agents', true)
    }
    get(id) {
      return liveAgents.get(id)
    }
    list() {
      return [...liveAgents.values()]
    }
  }

  await root.plugin(FakeTools)
  await root.plugin(FakeSystemPrompt)
  await root.plugin(FakeAgents)

  const warnings = []
  const rt = {
    ctx: root,
    chatOwners: new Map(),
    groupOwners: new Map(),
    roomOwners: new Map(),
    agentOf: () => undefined,
    isBotSession: () => false,
    onSaved: () => () => {},
    warn: (...args) => warnings.push(args),
  }
  installSessionLifecycle(rt)

  const fakePlugin = {
    apply: () => {},
    createFallbackExecutor: () => fakeFallbackExec,
  }
  const childFiber = root.plugin({
    name: 'ds-bot-code-mode-scopes',
    inject: ['tools', 'systemPrompt'],
    apply(child) {
      installBotCodeMode(rt, { ctx: child, plugin: fakePlugin, config: {} })
    },
  })
  await childFiber
  t.after(() => childFiber.dispose())

  await root.parallel('workspace/session-unarchiving', { sessionId: 'cold-sess-1' })
  assert.deepEqual(warnings, [], 'cold unarchiving must not warn or throw on uninjected agents')

  const liveAgent = { id: 'live-sess-1', session: { id: 'live-sess-1' } }
  const agentScope = createScope(root, liveAgent)
  t.after(() => agentScope.dispose())
  const origPlugin = agentScope.ctx.plugin.bind(agentScope.ctx)
  agentScope.ctx.plugin = (pluginObj) => {
    if (pluginObj?.name === 'ds-bot-code-mode-fallback') {
      const child = {
        tools: {
          setExecutor(exec) {
            executors.set(liveAgent, exec)
            return () => {
              if (executors.get(liveAgent) === exec) executors.delete(liveAgent)
            }
          },
        },
      }
      const fiber = Promise.resolve().then(() => pluginObj.apply(child))
      fiber.dispose = async () => {}
      return fiber
    }
    return origPlugin(pluginObj)
  }
  liveAgent.ctx = agentScope.ctx
  liveAgents.set('live-sess-1', liveAgent)

  await root.parallel('workspace/session-unarchiving', { sessionId: 'live-sess-1' })
  assert.equal(root.get('tools').selectExecutor(liveAgent), fakeFallbackExec)
  assert.deepEqual(warnings, [])
})

test('bot-code-mode llm/stream passes through without throwing when llm is uninjected or disposed on scopeCtx', async (t) => {
  const root = new Context()
  t.after(() => root.fiber.dispose())

  const seenRequests = []
  class FakeTools extends Service {
    constructor(ctx) {
      super(ctx, 'tools', true)
    }
  }
  class FakeSystemPrompt extends Service {
    constructor(ctx) {
      super(ctx, 'systemPrompt', true)
    }
  }
  class FakeLlm extends Service {
    constructor(ctx) {
      super(ctx, 'llm', true)
    }
    stream(options) {
      return root.waterfall(this, 'llm/stream', options, () => {
        seenRequests.push(options)
        return (async function* () {
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      })
    }
  }

  await root.plugin(FakeTools)
  await root.plugin(FakeSystemPrompt)
  const llmFiber = root.plugin(FakeLlm)
  await llmFiber

  const sessionEvents = [
    { seq: 0, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:1', name: 'read', arguments: { path: 'a.txt' } } },
    { seq: 1, type: 'tool/ptc-dispatch', data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:1', name: 'read', arguments: { path: 'a.txt' }, isError: false, content: [{ type: 'text', text: 'ok' }] } },
  ]
  const session = { id: 'bot-off-1', seq: sessionEvents.length, eventAt: seq => sessionEvents[seq] }
  root.provide('sessions', { get: id => (id === 'bot-off-1' ? session : undefined) })

  const rt = {
    ctx: root,
    isBotSession: id => id === 'bot-off-1',
    selfOf: id => id,
    botOf: id => (id === 'bot-off-1' ? { id: 'bot-off-1', codeMode: 'off' } : undefined),
    onSaved: () => () => {},
    warn: () => {},
  }

  const childFiber = root.plugin({
    name: 'ds-bot-code-mode-scopes',
    inject: ['tools', 'systemPrompt'],
    apply(child) {
      installBotCodeMode(rt, { ctx: child, plugin: { apply: () => {} }, config: {}, defaultEnabled: false })
    },
  })
  await childFiber
  t.after(() => childFiber.dispose())

  const scriptMessages = [
    { role: 'user', content: [{ type: 'text', text: 'check' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'rc-1', name: 'run_code', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'rc-1', content: [{ type: 'text', text: '[Script completed]' }] },
  ]
  const chunks = []
  for await (const chunk of root.get('llm').stream({ sessionId: 'bot-off-1', messages: scriptMessages, tools: [{ name: 'read' }] })) {
    chunks.push(chunk)
  }
  assert.ok(chunks.length > 0)
  assert.equal(seenRequests.length, 1)
  assert.notStrictEqual(seenRequests[0].messages, scriptMessages, 'active llm service still projects off-mode history')

  await llmFiber.dispose()

  const sentinel = Symbol('passthrough')
  const result = root.waterfall(
    'llm/stream',
    { sessionId: 'bot-off-1', messages: scriptMessages, tools: [{ name: 'read' }] },
    () => sentinel,
  )
  assert.equal(result, sentinel, 'disposed/uninjected llm must pass through to next() without throwing')
})

test('session-lifecycle tracks async teardown barrier and drains it during workspace/session-unarchiving', async (t) => {
  const root = new Context()
  t.after(() => root.fiber.dispose())

  const rt = {
    ctx: root,
    chatOwners: new Map(),
    groupOwners: new Map(),
    roomOwners: new Map(),
    agentOf: () => undefined,
    warn: () => {},
  }
  installSessionLifecycle(rt)

  const timeline = []
  let finishTeardown
  const teardownGate = new Promise((resolve) => { finishTeardown = resolve })

  rt.onSessionReleased(async (id, { reason }) => {
    timeline.push(`release-start:${id}:${reason}`)
    await teardownGate
    timeline.push(`release-done:${id}`)
  })
  rt.onSessionUnarchiving((id) => {
    timeline.push(`unarchiving:${id}`)
  })

  // 1. Archive starts async teardown without blocking the write-queue event synchronously.
  await root.parallel('workspace/session-archived', { sessionId: 'seg-race' })
  assert.deepEqual(timeline, ['release-start:seg-race:archived'])

  // 2. Unarchiving before teardown completes MUST wait until release finishes, then run unarchiving hooks.
  let unarchiveSettled = false
  const unarchivePromise = root.parallel('workspace/session-unarchiving', { sessionId: 'seg-race' }).then(() => {
    unarchiveSettled = true
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(unarchiveSettled, false, 'workspace/session-unarchiving must wait for in-flight async release teardown')

  finishTeardown()
  await unarchivePromise
  assert.equal(unarchiveSettled, true)
  assert.deepEqual(timeline, [
    'release-start:seg-race:archived',
    'release-done:seg-race',
    'unarchiving:seg-race',
  ])

  // 3. Manual rt.releaseSession() uses the exact same pending-release barrier.
  let finishManual
  const manualGate = new Promise((resolve) => { finishManual = resolve })
  const offManual = rt.onSessionReleased(async (id) => {
    if (id !== 'manual-race') return
    await manualGate
    timeline.push('manual-done')
  })
  assert.equal(rt.releaseSession('manual-race', { reason: 'manual' }), true)
  let manualUnarchived = false
  const pManual = root.parallel('workspace/session-unarchiving', { sessionId: 'manual-race' }).then(() => {
    manualUnarchived = true
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(manualUnarchived, false)
  finishManual()
  await pManual
  assert.equal(manualUnarchived, true)
  assert.ok(timeline.indexOf('manual-done') < timeline.indexOf('unarchiving:manual-race'))
  offManual()
})

test('computer/index.js restores masking on unarchive and allows fresh Agent after agent/disposed without leaking released IDs', async () => {
  const archivedIds = []
  let restrictCalls = 0
  let liftCalls = 0
  let assembleHooks = 0
  let currentAgent

  const makeAgent = (tag) => ({
    id: 'classic-c1',
    tag,
    session: { id: 'classic-c1', header: { id: 'classic-c1' } },
    ctx: {
      tools: {
        list: () => [{ name: 'computer_screenshot' }],
        restrict: () => {
          restrictCalls += 1
          return () => { liftCalls += 1 }
        },
        register: () => () => {},
      },
      on: (event) => {
        if (event === 'system-prompt/assemble') assembleHooks += 1
        return () => {}
      },
    },
  })

  const agent1 = makeAgent('first')
  currentAgent = agent1
  const ctx = fakeContext({
    services: {
      agents: {
        get: id => (id === 'classic-c1' ? currentAgent : undefined),
        list: () => (currentAgent ? [currentAgent] : []),
      },
      workspaceRegistry: {
        get archivedSessionIds() { return archivedIds },
      },
      computerUse: {
        providerName: undefined,
      },
      loader: {
        import: async () => ({ name: 'fake-cua-provider', apply() {} }),
      },
      tools: {
        schemas: () => [{ name: 'cua' }],
      },
    },
  })
  ctx.tools = ctx.get('tools')
  // The provider mount registers its seat on the registry, as the real provider
  // does: ownership verification binds mountedByUs to the live fiber plus this
  // seat name, so a mount that never registers governs nobody. The provider
  // mount is the one carrying a config object; the registry mount carries none.
  ctx.plugin = (module, config) => {
    const computerUse = ctx.get('computerUse')
    if (config !== undefined && computerUse) computerUse.providerName = 'fake-provider'
    return { await: async () => {}, dispose: async () => {} }
  }

  const rt = {
    ctx,
    home: '/tmp/ds-bot-test-computer-unarchive',
    config: {},
    teamTools: [],
    state: {
      bots: {},
      rooms: {},
      agents: {},
      computer: { enabled: true },
    },
    chatOwners: new Map(),
    groupOwners: new Map(),
    roomOwners: new Map(),
    pastOwners: new Map(),
    taskOwners: new Map(),
    own: (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined),
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    isBotSession: () => false,
    agentOf: () => undefined,
    readOnly: () => undefined,
    load: async () => {},
    save: async () => {},
    onSaved: () => () => {},
    warn: () => {},
  }
  installSessionLifecycle(rt)
  installComputer(rt)

  // Wait for ensureProvider() to mount our provider (`mountedByUs = true`) and run initial refreshComputer().
  for (let i = 0; i < 10 && restrictCalls === 0; i++) {
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(restrictCalls, 1, 'plain non-team session gets computer-use denied when mountedByUs is true')
  assert.equal(assembleHooks, 1)

  // 1. Archive -> releases agent1; refreshComputer skips it.
  archivedIds.push('classic-c1')
  ctx.emit('workspace/session-archived', { sessionId: 'classic-c1' })
  assert.ok(liftCalls >= 1)
  rt.refreshComputer()
  assert.equal(restrictCalls, 1, 'archived live Agent stays skipped during refreshComputer')

  // 2. Unarchive while agent1 is still live (still NOT a team owner) -> restores masking immediately.
  const unarchiveListeners = ctx.listeners.get('workspace/session-unarchiving') ?? []
  for (const fn of unarchiveListeners) await fn({ sessionId: 'classic-c1' })
  archivedIds.length = 0
  assert.equal(restrictCalls, 2, 'unarchived live plain Agent restores computer masking immediately')
  assert.equal(assembleHooks, 2)

  // 3. Archive again, then dispose agent1 and create a brand-new agent2 for the same sessionId
  //    (still NOT a team owner) -> refreshComputer applies masking to agent2 with no stale released IDs.
  archivedIds.push('classic-c1')
  ctx.emit('workspace/session-archived', { sessionId: 'classic-c1' })
  ctx.emit('agent/disposed', { agent: agent1 })
  archivedIds.length = 0
  const agent2 = makeAgent('second')
  currentAgent = agent2
  rt.refreshComputer()
  assert.equal(restrictCalls, 3, 'fresh Agent created after dispose must not be blocked by stale released IDs')
  assert.equal(assembleHooks, 3)

  await ctx.dispose()
})

