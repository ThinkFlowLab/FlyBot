// #2856: DSH 0.2.3-alpha.2 ships Cordis strict inject, where a plugin context no
// longer inherits `root` — reading `ctx.root` (even with `?.`) throws
// `cannot get property "root" without inject`. These tests mount the host modules
// on strict Cordis-like proxies that reproduce that throw and verify provider-gate,
// session-pool, and the full createRuntime install path boot cleanly and preserve
// cross-reload shared state without ever reading `ctx.root`.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { symbols } from '@deepseek-ai/cordis'
import { createRuntime } from '../index.js'
import { sessionComplete } from '../src/host/browser/session-model.js'
import { install as installMessageFeedback } from '../src/host/message-feedback.js'
import { install as installProviderGate } from '../src/host/provider-gate.js'
import { install as installSessionPool } from '../src/host/session-pool.js'
import { rootOf, serviceOf, unwrapService } from '../src/host/services.js'
import { fakeContext } from './fake-ctx.js'

const CORDIS_ROOT = Symbol.for('cordis.root')

const strictThrow = prop => new Error(`cannot get property "${String(prop)}" without inject`)

// Mirror Cordis `getTraceable`: every read of a tracked Service returns a brand-new
// Proxy whose `[symbols.original]` points back to the stable underlying service.
function traceableProxyOf(service) {
  return new Proxy(service, {
    get(target, prop, receiver) {
      if (prop === symbols.original) return target
      return Reflect.get(target, prop, receiver)
    },
  })
}

// A strict Cordis-like proxy: injected services and context methods read normally,
// while `root` (never injectable) and — in full-strict mode — every service the
// plugin did not inject throw synchronously, exactly as DSH 0.2.3 does.
function strictProxyOf(target, { injected = [], fullStrict = false } = {}) {
  const injectSet = new Set(injected)
  const isSpecial = prop => typeof prop === 'symbol'
    || prop === 'then'
    || prop === 'catch'
    || prop === 'finally'
    || prop === Symbol.toPrimitive
  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (isSpecial(prop)) return Reflect.get(obj, prop, receiver)
      if (prop === 'root') throw strictThrow(prop)
      if (Reflect.has(obj, prop)) {
        if (fullStrict && injectSet.size > 0 && !injectSet.has(prop)) throw strictThrow(prop)
        return Reflect.get(obj, prop, receiver)
      }
      throw strictThrow(prop)
    },
  })
}

// Own properties the runtime and tests always read directly on the fake context —
// declared as "injected" so the full-strict proxy lets them through.
const FAKE_OWN_PROPS = [
  'llm', 'tools', 'systemPrompt', 'sessionController', 'sessions', 'sessionTitle',
  'workspaceRegistry', 'connection', 'get', 'on', 'once', 'emit', 'emitAsync',
  'effect', 'dispose', 'scopeAgent', 'listeners', 'calls', 'registeredTools',
  'guards', 'sections', 'logger', 'reflect', 'adapters', 'inject', 'plugin',
  'waterfall', 'serial', 'bail', 'parallel', 'provide', 'fiber',
]

test('rootOf returns undefined instead of throwing when ctx.root throws, and the root when present', () => {
  const strict = strictProxyOf({}, { fullStrict: false })
  assert.throws(() => strict.root, /cannot get property "root" without inject/)
  assert.equal(rootOf(strict), undefined)
  assert.equal(rootOf(undefined), undefined)
  assert.equal(rootOf(null), undefined)
  assert.equal(rootOf({}), undefined, 'a context without any root yields undefined')
  const root = { rootish: true }
  assert.equal(rootOf({ root }), root, 'a present root is returned unchanged')
  assert.equal(rootOf({ root: 'root' }), undefined, 'a non-object root is ignored')
  assert.equal(rootOf({ root: null }), undefined)
  // Cordis 4.2 exposes the application root on `ctx[Symbol.for("cordis.root")]`
  // (`Context.root`) while throwing on string `ctx.root`: `rootOf` must resolve it.
  const strictWithSymbolRoot = strictProxyOf({ [CORDIS_ROOT]: root }, { fullStrict: true })
  assert.throws(() => strictWithSymbolRoot.root, /cannot get property "root" without inject/)
  assert.equal(rootOf(strictWithSymbolRoot), root, 'Symbol.for("cordis.root") resolves the root even when string ctx.root throws')
  // serviceOf still resolves services through a strict proxy without touching root,
  // and unwrapService recovers the underlying target across fresh Cordis proxies.
  const llm = { listProviders: () => [] }
  const ctx = strictProxyOf({ llm, get: name => (name === 'llm' ? traceableProxyOf(llm) : undefined) }, { fullStrict: false })
  const firstRead = serviceOf(ctx, 'llm')
  const secondRead = serviceOf(ctx, 'llm')
  assert.notEqual(firstRead, secondRead, 'Cordis traceable reads return a fresh proxy each time')
  assert.equal(unwrapService(firstRead), llm)
  assert.equal(unwrapService(secondRead), llm)
  assert.equal(unwrapService(llm), llm)
  assert.equal(unwrapService(undefined), undefined)
  assert.equal(unwrapService(null), null)
  assert.equal(serviceOf(ctx, 'agents'), undefined, 'missing services yield undefined, never throw')
})

// Provider gate harness over strict contexts sharing one `llm` service object,
// returning a fresh Cordis traceable proxy on every read so unwrapping is proven.
function strictGateHost(sharedLlm) {
  let streamHandler
  let disposeEffect
  const target = {
    on: (name, fn) => {
      if (name === 'llm/stream') streamHandler = fn
      return () => {}
    },
    effect: (fn) => {
      disposeEffect = fn()
    },
    get: name => (name === 'llm' ? traceableProxyOf(sharedLlm) : undefined),
  }
  const ctx = strictProxyOf(target, { injected: ['llm', 'on', 'effect', 'get'], fullStrict: true })
  const rt = {
    ctx,
    state: { bots: {}, rooms: {} },
    chatOwners: new Map(),
    groupOwners: new Map(),
    taskOwners: new Map(),
    isLocalAgentRoute: () => false,
    warn: () => {},
  }
  return {
    rt,
    getHandler: () => streamHandler,
    dispose: () => disposeEffect?.(),
    install: () => installProviderGate(rt),
  }
}

const collectAll = async (gen) => {
  const out = []
  for await (const chunk of gen) out.push(chunk)
  return out
}

const userMessage = text => ({
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
})

test('provider gate installs on a strict ctx, gates concurrent streams, and preserves congestion across reload without ctx.root', async () => {
  const sharedLlm = { name: 'shared-llm-service' }

  // Runtime 1 mounts on a strict context: install must not throw on ctx.root.
  const host1 = strictGateHost(sharedLlm)
  assert.doesNotThrow(() => host1.install(), 'providerGate.install must boot cleanly without ctx.root')

  // Drive two overlapping streams into a TIMEOUT so AIMD tightens the limit to 1.
  const overlapReady = Promise.withResolvers()
  let overlapHits = 0
  const triggerTimeout = id => host1.getHandler()(
    { provider: 'strict-relay', sessionId: id, messages: [userMessage('hi')], signal: new AbortController().signal },
    async function* () {
      overlapHits += 1
      if (overlapHits === 2) overlapReady.resolve()
      await overlapReady.promise
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'stalled' } } }
    },
  )
  await Promise.all([collectAll(triggerTimeout('s1')), collectAll(triggerTimeout('s2'))])
  assert.equal(host1.rt.providerGateSnapshot()['strict-relay'].limit, 1, 'congestion tightens the window under a strict ctx')

  // Occupy the single slot with stream A; stream B queues behind it.
  const gates = {
    a: { entered: Promise.withResolvers(), release: Promise.withResolvers() },
    b: { entered: Promise.withResolvers(), release: Promise.withResolvers() },
  }
  const dispatched = []
  const makeStream = (handler, id) => handler(
    { provider: 'strict-relay', sessionId: id, messages: [userMessage('go')], signal: new AbortController().signal },
    async function* () {
      dispatched.push(id)
      if (gates[id]) {
        gates[id].entered.resolve()
        await gates[id].release.promise
      }
      yield { type: 'text-delta', index: 0, text: `done:${id}` }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  )
  const pA = collectAll(makeStream(host1.getHandler(), 'a'))
  await gates.a.entered.promise
  const pB = collectAll(makeStream(host1.getHandler(), 'b'))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(host1.rt.providerGateSnapshot()['strict-relay'].queued, 1, 'B queues behind the tightened window')

  // In-place reload: dispose runtime 1 mid-stream, mount runtime 2 on a NEW strict
  // context that shares only the same `llm` service — no ctx.root anywhere.
  host1.dispose()
  const host2 = strictGateHost(sharedLlm)
  assert.doesNotThrow(() => host2.install())
  const inherited = host2.rt.providerGateSnapshot()['strict-relay']
  assert.equal(inherited.limit, 1, 'learned congestion limit survives the strict reload')
  assert.equal(inherited.inFlight, 1, 'in-flight count survives the strict reload')
  assert.equal(inherited.queued, 1, 'queued waiters survive the strict reload')

  // Releasing A admits exactly the queued B — no burst — and the queue drains.
  assert.deepEqual(dispatched, ['a'], 'only A is in flight while its slot is held')
  gates.a.release.resolve()
  const chunksA = await pA
  assert.equal(chunksA.at(-1)?.reason?.kind, 'stop')
  await gates.b.entered.promise
  assert.deepEqual(dispatched, ['a', 'b'], 'the queued stream inherits capacity across the reload')
  gates.b.release.resolve()
  const chunksB = await pB
  assert.equal(chunksB.at(-1)?.reason?.kind, 'stop')
  assert.equal(host2.rt.providerGateSnapshot()['strict-relay'].inFlight, 0)
})

// Session pool harness: strict contexts sharing the same fake DSH services so an
// in-place reload re-reads the same `sessionController`/`agents` objects.
function strictPoolHarness() {
  const agentMap = new Map()
  const emitted = []
  const agentsService = {
    list: () => [...agentMap.values()],
    get: id => agentMap.get(id),
    create: async () => { throw new Error('not exercised') },
    resume: async () => { throw new Error('not exercised') },
    requireFactory: () => { throw new Error('no factory in strict harness') },
  }
  const controllerTarget = {
    resolveAgent: async sessionId => ({ agent: agentMap.get(sessionId) }),
    create: async () => ({ sessionId: 's1' }),
    fork: async () => ({ sessionId: 'f1' }),
    prompt: async () => {},
    selectModel: async () => {},
    updateQueue: async () => {},
    rename: async () => {},
    async *follow() {},
    listState: { summaryFor: session => ({ sessionId: session?.id, running: true }) },
  }
  const services = {
    agents: agentsService,
    sessionController: controllerTarget,
    sessions: { flush: async () => true, messageProjections: [], get: () => undefined, list: () => [] },
    workspaceRegistry: { archivedSessionIds: [], get: () => undefined, list: () => [] },
  }
  const makeHost = () => {
    const listeners = new Map()
    const disposers = []
    const target = {
      get sessionController() { return traceableProxyOf(controllerTarget) },
      workspaceRegistry: services.workspaceRegistry,
      on: (name, fn) => {
        listeners.set(name, [...(listeners.get(name) ?? []), fn])
        return () => {}
      },
      effect: (fn) => {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose)
      },
      emit: (name, ...args) => {
        emitted.push([name, ...args])
        for (const listener of listeners.get(name) ?? []) {
          if (listener.length < 2) listener(...args)
        }
      },
      once: (name, fn) => target.on(name, fn),
      waterfall: async (_name, _payload, next) => (typeof next === 'function' ? next() : undefined),
      serial: async () => {},
      parallel: async () => {},
      fiber: { uid: 1, state: 1 },
      get: name => (name === 'sessionController' || name === 'agents' ? traceableProxyOf(services[name]) : services[name]),
    }
    const ctx = strictProxyOf(target, {
      injected: ['sessionController', 'sessions', 'workspaceRegistry', 'on', 'once', 'emit', 'effect', 'waterfall', 'serial', 'parallel', 'fiber', 'get'],
      fullStrict: true,
    })
    const rt = {
      ctx,
      state: { bots: {}, rooms: {}, switching: {} },
      chatOwners: new Map(),
      groupOwners: new Map(),
      taskOwners: new Map(),
      pastOwners: new Map(),
      config: { idleUnloadMs: 60_000, sessionIdleSweepMs: 60_000 },
      warn: () => {},
    }
    return {
      rt,
      dispose: async () => {
        for (const dispose of disposers.splice(0).reverse()) await dispose()
      },
    }
  }
  return { agentMap, agentsService, controllerTarget, services, emitted, makeHost }
}

test('session pool installs on a strict ctx, follows ownerAgents via ctx.get, and keeps handles across reload without ctx.root', async (t) => {
  const harness = strictPoolHarness()
  const host1 = harness.makeHost()
  assert.doesNotThrow(() => installSessionPool(host1.rt), 'sessionPool.install must boot cleanly without ctx.root')
  t.after(async () => { await host1.dispose() })

  // ownerAgents() resolves the shared registry through `ctx.get` even though
  // `agents` is not injected and `ctx.root` throws.
  assert.equal(host1.rt.sessionPoolStats().liveAgents, 0)
  const agent = {
    id: 'sess-1',
    session: { id: 'sess-1', header: {} },
    status: 'idle',
    inbox: { nextStep: [], nextTurn: [] },
  }
  harness.agentMap.set('sess-1', agent)
  assert.equal(host1.rt.liveAgent('sess-1'), agent, 'live lookup reaches the shared agents registry without ctx.root')
  assert.equal(host1.rt.sessionPoolStats().liveAgents, 1)

  // Simulate owned handles surviving an in-place reload by recording through the
  // pool's shared map: dispose runtime 1 before installing runtime 2 on a fresh
  // strict context over fresh traceable proxies for the same services.
  const handlesKey = Symbol.for('ds-bot:session-pool-handles')
  const followersKey = Symbol.for('ds-bot:session-pool-followers')
  const sharedKey = harness.controllerTarget
  const perHost = globalThis[Symbol.for('ds-bot:session-pool-shared')]?.get(sharedKey)
  assert.ok(perHost instanceof Map, 'shared state keys on the unwrapped sessionController when ctx.root is absent')
  assert.ok(perHost.get(handlesKey) instanceof Map, 'owned-handles map is host-keyed, not ctx-keyed')
  assert.ok(perHost.get(followersKey) instanceof Map, 'active-followers map is host-keyed, not ctx-keyed')

  // Reload: dispose runtime 1 first, then mount runtime 2 on a fresh strict ctx.
  await host1.dispose()
  const host2 = harness.makeHost()
  assert.doesNotThrow(() => installSessionPool(host2.rt))
  t.after(async () => { await host2.dispose() })
  const perHost2 = globalThis[Symbol.for('ds-bot:session-pool-shared')]?.get(sharedKey)
  assert.equal(perHost2, perHost, 'replacement runtime adopts the same shared maps without ctx.root')
  assert.equal(host2.rt.liveAgent('sess-1'), agent, 'replacement runtime resolves ownerAgents the same way')
})

test('idle-unload cold summary re-emits api-session/added through controllerTarget.ctx or ctx itself without reading ctx.root', async (t) => {
  const harness = strictPoolHarness()
  const host = harness.makeHost()
  installSessionPool(host.rt)
  t.after(async () => { await host.dispose() })
  // A live agent the pool owns, idle and unreferenced: seed the shared owned map
  // as a resume would, then dispose runtime 1 and mount runtime 2 to model reload.
  const agent = {
    id: 'sess-cold',
    session: { id: 'sess-cold', header: { cwd: '/tmp/x', createdAt: 1 } },
    status: 'idle',
    inbox: { nextStep: [], nextTurn: [] },
    async whenIdle() {},
  }
  harness.agentMap.set('sess-cold', agent)
  const owned = globalThis[Symbol.for('ds-bot:session-pool-shared')].get(harness.controllerTarget).get(Symbol.for('ds-bot:session-pool-handles'))
  const handle = { agent, dispose: async () => { harness.agentMap.delete('sess-cold') } }
  owned.set('sess-cold', handle)
  await host.dispose()
  // Reinstall so the replacement runtime adopts the seeded handle as its own.
  const host2 = harness.makeHost()
  installSessionPool(host2.rt)
  t.after(async () => { await host2.dispose() })
  assert.ok(host2.rt.sessionPoolStats().ownedIds.includes('sess-cold'), 'replacement runtime adopted the seeded handle')

  const evicted = await host2.rt.evictIdleSessions({ forceIds: ['sess-cold'], allowFollowed: true, idleUnloadMs: 0 })
  assert.deepEqual(evicted.evicted, ['sess-cold'], 'idle eviction completes without throwing on ctx.root')
  const added = harness.emitted.filter(([name]) => name === 'api-session/added')
  assert.equal(added.length, 1, 'cold summary re-emitted through the strict-safe emitter path')
  assert.equal(added[0][1].sessionId, 'sess-cold')
  assert.equal(added[0][1].agentAvailable, false)
})

function teamSeed() {
  return {
    version: 1,
    mainBotIds: ['a'],
    bots: { a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 } },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }
}

test('full createRuntime boots cleanly on a full-strict context that throws on ctx.root and every non-injected service', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-strict-boot-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(teamSeed()))
  const agents = new Map()
  const base = fakeContext()
  // Core Cordis context methods every plugin may read regardless of inject:
  // the real runtime mixes them onto every context, the fake ctx lacks them.
  Object.assign(base, {
    once: base.on,
    inject: () => () => {},
    plugin: () => ({ dispose: async () => {} }),
    waterfall: async (name, payload, next) => (typeof next === 'function' ? next() : payload),
    serial: async () => {},
    bail: async () => {},
    parallel: async () => {},
    provide: () => () => {},
    fiber: { uid: 1, state: 1 },
  })
  Object.assign(base, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
      list: () => [],
    },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({ agent: agents.get(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
      inspect: async () => ({ events: [] }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {}, messageProjections: [] },
  })
  // Full-strict: anything outside the injected list — `root` included — throws.
  const injected = [
    'llm', 'tools', 'systemPrompt', 'sessionController', 'sessions', 'sessionTitle',
    'workspaceRegistry', 'connection',
    ...FAKE_OWN_PROPS,
  ]
  const ctx = strictProxyOf(base, { injected, fullStrict: true })
  assert.throws(() => ctx.root, /cannot get property "root" without inject/, 'harness reproduces the DSH 0.2.3 crash read')

  let rt
  assert.doesNotThrow(() => {
    rt = createRuntime(ctx, { home })
  }, 'createRuntime installs every module — provider-gate and session-pool included — without reading ctx.root')
  t.after(async () => {
    await base.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  assert.equal(rt.installed, true, 'runtime finished installing')
  assert.equal(typeof rt.providerGateSnapshot, 'function', 'provider gate is live')
  assert.equal(typeof rt.sessionPoolStats, 'function', 'session pool is live')
  assert.doesNotThrow(() => rt.providerGateSnapshot())
  assert.doesNotThrow(() => rt.sessionPoolStats())
})

test('strict Cordis 4.2 hot reload: Context.root binds created and resumed Agents to the application root so fiber disposal keeps turns alive', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'ds-bot-strict-reload-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }))

  const agentMap = new Map()
  const ownerLog = []
  const rootDisposers = []
  const makeAgentsForCaller = (callerLabel, callerDisposers) => {
    const bindHandle = (sessionId, agent) => {
      let disposed = false
      const handle = {
        agent,
        dispose: async () => {
          if (disposed) return
          disposed = true
          agent.status = 'disposed'
          agentMap.delete(sessionId)
        },
      }
      // Mirror Cordis traceable ownership: disposing the caller fiber tears down every
      // Agent created or resumed through that caller's `agents` lookup.
      callerDisposers.push(() => handle.dispose())
      agentMap.set(sessionId, agent)
      return handle
    }
    return {
      list: () => [...agentMap.values()],
      get: id => agentMap.get(id),
      requireFactory: () => {},
      create: async ({ sessionId, meta }) => {
        ownerLog.push({ op: 'create', sessionId, owner: callerLabel })
        const agent = {
          id: sessionId,
          session: { id: sessionId, header: { id: sessionId, cwd: meta?.cwd ?? cwd, createdAt: 1 } },
          status: 'idle',
          inbox: { nextStep: [], nextTurn: [] },
          async whenIdle() {},
        }
        return bindHandle(sessionId, agent)
      },
      resume: async ({ resumeSessionId }) => {
        ownerLog.push({ op: 'resume', sessionId: resumeSessionId, owner: callerLabel })
        const agent = {
          id: resumeSessionId,
          session: { id: resumeSessionId, header: { id: resumeSessionId, cwd, createdAt: 1 } },
          status: 'running',
          inbox: { nextStep: [], nextTurn: [] },
          async whenIdle() {},
        }
        return bindHandle(resumeSessionId, agent)
      },
    }
  }

  const rootAgents = makeAgentsForCaller('app-root', rootDisposers)
  const controllerTarget = {
    resolveAgent: async sessionId => ({ agent: agentMap.get(sessionId) }),
    create: async () => { throw new Error('should use managed session creation') },
    fork: async () => ({ sessionId: 'f1' }),
    prompt: async () => {},
    selectModel: async () => {},
    updateQueue: async () => {},
    rename: async () => {},
    async *follow() {},
    listState: { summaryFor: session => ({ sessionId: session?.id, running: false }) },
  }
  const sharedServices = {
    sessionController: controllerTarget,
    sessions: { flush: async () => true, messageProjections: [], get: () => undefined, list: () => [] },
    sessionQuery: {
      observeSession: async sessionId => ({
        header: { id: sessionId, cwd, createdAt: 1 },
        projections: { values: {} },
      }),
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'm1' }) },
    workspaceRegistry: { archivedSessionIds: [], get: () => undefined, list: () => [] },
  }
  // Application root context: string `root` still throws under Cordis 4.2, while
  // `get('agents')` returns the root-owned registry.
  const appRoot = strictProxyOf({
    get: name => (name === 'agents' ? traceableProxyOf(rootAgents) : sharedServices[name]),
    on: () => () => {},
    emit: () => {},
  }, { injected: ['get', 'on', 'emit'], fullStrict: true })

  const mountStrictPlugin = (label) => {
    const fiberDisposers = []
    const fiberAgents = makeAgentsForCaller(label, fiberDisposers)
    const target = {
      [CORDIS_ROOT]: appRoot,
      get sessionController() { return traceableProxyOf(controllerTarget) },
      workspaceRegistry: sharedServices.workspaceRegistry,
      on: () => () => {},
      once: () => () => {},
      emit: () => {},
      effect: (fn) => {
        const dispose = fn()
        if (typeof dispose === 'function') fiberDisposers.push(dispose)
      },
      waterfall: async (_n, _p, next) => (typeof next === 'function' ? next() : undefined),
      serial: async () => {},
      parallel: async () => {},
      fiber: { uid: 1, state: 1 },
      get: (name) => {
        if (name === 'agents') return traceableProxyOf(fiberAgents)
        if (name === 'sessionController') return traceableProxyOf(controllerTarget)
        return sharedServices[name]
      },
    }
    const ctx = strictProxyOf(target, {
      injected: ['sessionController', 'sessions', 'workspaceRegistry', 'on', 'once', 'emit', 'effect', 'waterfall', 'serial', 'parallel', 'fiber', 'get'],
      fullStrict: true,
    })
    assert.throws(() => ctx.root, /cannot get property "root" without inject/, 'string ctx.root still throws under Cordis 4.2')
    const rt = {
      ctx,
      state: { bots: {}, rooms: {}, switching: {} },
      chatOwners: new Map(),
      groupOwners: new Map(),
      taskOwners: new Map(),
      pastOwners: new Map(),
      config: { idleUnloadMs: 60_000, sessionIdleSweepMs: 60_000 },
      warn: () => {},
    }
    installSessionPool(rt)
    return {
      rt,
      disposeFiber: async () => {
        target.fiber.uid = null
        for (const dispose of fiberDisposers.splice(0).reverse()) await dispose()
      },
    }
  }

  t.after(async () => {
    for (const dispose of rootDisposers.splice(0).reverse()) await dispose()
  })

  const plugin1 = mountStrictPlugin('plugin-fiber-1')
  const created = await plugin1.rt.createManagedSession({ cwd })
  const resumedAgent = await plugin1.rt.resolveAgent('sess-resumed')
  assert.equal(resumedAgent.status, 'running')
  assert.deepEqual(
    ownerLog.map(entry => [entry.op, entry.owner]),
    [['create', 'app-root'], ['resume', 'app-root']],
    'both create and resume must resolve agents through app-root, never the plugin fiber',
  )

  // Hot reload: dispose plugin fiber 1 while `sess-resumed` has a running turn.
  await plugin1.disposeFiber()
  assert.equal(agentMap.get(created.sessionId)?.status, 'idle', 'created Agent survived plugin fiber disposal')
  assert.equal(agentMap.get('sess-resumed')?.status, 'running', 'running resumed Agent survived plugin fiber disposal without aborting its turn')

  // Complete the turn after plugin 1 is gone, then mount replacement plugin 2.
  resumedAgent.status = 'idle'
  const plugin2 = mountStrictPlugin('plugin-fiber-2')
  t.after(async () => { await plugin2.disposeFiber() })
  const ownedIds = plugin2.rt.sessionPoolStats().ownedIds
  assert.ok(ownedIds.includes(created.sessionId), 'replacement runtime adopted the created handle')
  assert.ok(ownedIds.includes('sess-resumed'), 'replacement runtime adopted the resumed handle')
})

test('optional DSH services (messageFeedback, attachments) do not throw when absent on a full-strict Cordis context', async () => {
  const ctx = strictProxyOf({
    get: () => undefined,
  }, { injected: ['get'], fullStrict: true })
  assert.throws(() => ctx.messageFeedback, /cannot get property "messageFeedback" without inject/)
  assert.throws(() => ctx.attachments, /cannot get property "attachments" without inject/)

  const rt = {
    ctx,
    load: async () => {},
    readOnly: () => undefined,
    assembleLlm: async () => ({
      finish: { kind: 'stop' },
      blocks: () => [{ type: 'text', text: 'ok' }],
    }),
  }
  installMessageFeedback(rt)
  const listed = await rt.feedbackEndpoint('list', { sessionId: 'classic-1' })
  assert.deepEqual(listed, { available: false, items: [] }, 'missing messageFeedback returns unavailable instead of throwing')

  const exec = {
    callId: 'c1',
    signal: new AbortController().signal,
    agent: {
      session: {
        id: 'sess-browser',
        requestHeader: () => ({ config: { provider: 'mock', model: 'm1' } }),
      },
    },
  }
  const complete = sessionComplete(ctx, exec, rt)
  const result = await complete({
    messages: [{
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }],
    }],
    tools: [],
  })
  assert.equal(result.choices[0].message.content, 'ok')
  assert.equal(result.vision, 'rejected', 'missing attachments degrades cleanly instead of throwing on ctx.attachments')
})
