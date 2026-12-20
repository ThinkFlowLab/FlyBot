// Regression tests for #1406:
//   One Bot's slow, hung, or failing MCP/skill capability mount must never
//   serially block other Bots' preparation, foreground activation, or team
//   startup. Startup, foreground bursts, and per-Agent MCP mounts run with
//   bounded concurrency; concurrent requests for the same session coalesce
//   (single-flight) while respecting settings/secret changes; and plugin
//   disposal immediately clears pending timers, resolves waiting promises,
//   and ignores late results.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { format } from 'node:util'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const makeHome = state => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-cap-1406-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  return home
}

const team = () => ({
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', sessionId: 'chief', name: 'Chief', capabilities: [], createdAt: 1 },
    worker: { id: 'worker', sessionId: 'worker', name: 'Worker', capabilities: [], createdAt: 2 },
    helper: { id: 'helper', sessionId: 'helper', name: 'Helper', capabilities: [], createdAt: 3 },
  },
  rooms: { room: { id: 'room', members: ['chief'], sessions: { chief: 'room-chief' }, admin: 'chief', mode: 'everyone' } },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  revision: 1,
})

const mcp = (name, command = 'node') => ({
  name,
  kind: 'mcp',
  description: 'Mock MCP service',
  transport: 'stdio',
  command,
  args: [],
  env: {},
})

const created = env => env.ctx.listeners.get('agent/created').find(listener => listener.name === 'prepareCapabilities')

function startupTeam(assignments) {
  const state = team()
  const items = {}
  let createdAt = 4
  for (const [id, names] of Object.entries(assignments)) {
    const list = Array.isArray(names) ? [...names] : [names]
    state.bots[id] ??= { id, sessionId: id, name: id, createdAt: createdAt++ }
    state.bots[id].capabilities = list
    for (const name of list) {
      items[name] ??= { ...mcp(name), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 }
    }
  }
  state.capabilities = { items }
  return state
}

function testAgent(id, mounts, skillsBySession, { awaitMount = async () => {}, onDispose } = {}) {
  const disposers = []
  const skills = new Map()
  skillsBySession.set(id, skills)
  const agentCtx = {
    extend(meta) { return Object.assign(Object.create(this), meta) },
    effect(execute) {
      const dispose = execute()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    plugin(plugin, config) {
      const record = { plugin, config, sessionId: id, disposed: false }
      mounts.push(record)
      if (plugin.inject?.includes('skills')) {
        const c = {
          skills: { register(skill) { skills.set(skill.name, skill); return () => skills.delete(skill.name) } },
          effect: execute => { record.cleanup = execute() },
        }
        plugin.apply(c)
      }
      return {
        await: () => awaitMount(record),
        dispose: () => {
          record.disposed = true
          record.cleanup?.()
          return onDispose?.(record)
        },
      }
    },
    dispose() { for (const dispose of disposers.reverse()) dispose() },
  }
  return { id, session: { id }, ctx: agentCtx }
}

async function setup({ state = team(), secret, beforeLoad } = {}) {
  const home = makeHome(state)
  if (secret) writeFileSync(join(home, 'secrets.json'), JSON.stringify({ secrets: [secret] }))
  const mounts = []
  const skills = new Map()
  const mcpPlugin = { name: 'mcp-client', apply() {} }
  const loader = { import: async () => ({ default: mcpPlugin }), unwrapExports: exports => exports.default }
  const ctx = fakeContext({ services: { loader } })
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  ctx.sessionTitle = { rename: async () => {} }
  rt.resolveAgent = async sessionId => ({ session: { id: sessionId } })
  beforeLoad?.({ ctx, rt, mounts, skills, mcpPlugin })
  await rt.load()
  return {
    home,
    ctx,
    rt,
    mounts,
    skills,
    mcpPlugin,
    async dispose() {
      await ctx.dispose()
      await rt.scheduleCapabilitiesReconcile()
      await new Promise(resolve => setImmediate(resolve))
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

async function withinBudget(promise, ms, message) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

// 1. Bot B completes rapidly while Bot A's slow MCP handshake blocks
for (const coldWorker of [true, false]) {
  test(`#1406 a ${coldWorker ? 'cold' : 'existing'} Bot B mounts private and group sessions rapidly while Bot A hangs`, async t => {
    const state = startupTeam({ chief: 'slow', worker: 'fast' })
    state.rooms.room.members.push('worker')
    state.rooms.room.sessions.worker = 'room-worker'
    const slowMount = Promise.withResolvers()
    const release = Promise.withResolvers()
    const privateReady = Promise.withResolvers()
    const groupReady = Promise.withResolvers()
    const resolved = []
    const startedAt = Date.now()
    const env = await setup({
      state,
      beforeLoad: ({ ctx, rt, mounts, skills }) => {
        rt.capabilityEnsureTimeoutMs = 30_000
        const chief = testAgent('chief', mounts, skills, {
          awaitMount: async () => {
            slowMount.resolve()
            await release.promise
          },
        })
        const agents = {
          chief,
          worker: testAgent('worker', mounts, skills),
          'room-worker': testAgent('room-worker', mounts, skills),
        }
        const markReady = (agent, gate) => {
          const origPlugin = agent.ctx.plugin
          agent.ctx.plugin = function (...args) {
            const fiber = origPlugin.apply(this, args)
            return {
              ...fiber,
              async await() {
                await fiber.await()
                gate.resolve()
              },
            }
          }
        }
        markReady(agents.worker, privateReady)
        markReady(agents['room-worker'], groupReady)
        rt.resolveAgent = async sessionId => {
          if (sessionId === 'room') return { session: { id: sessionId } }
          resolved.push(sessionId)
          const agent = agents[sessionId]
          if (agent && (sessionId === 'chief' || coldWorker)) await created({ ctx })({ agent })
          return agent
        }
      },
    })
    t.after(async () => { release.resolve(); await env.dispose() })

    const stepBudgetMs = process.platform === 'win32' ? 5_000 : 1_000
    await withinBudget(slowMount.promise, stepBudgetMs, 'Bot A never entered slow mount')
    await withinBudget(
      Promise.all([privateReady.promise, groupReady.promise]),
      stepBudgetMs,
      'Bot B waited behind Bot A slow MCP mount',
    )
    // Wait a tick for statusSet after fiber.await() settles.
    await new Promise(resolve => setImmediate(resolve))
    const elapsedMs = Date.now() - startedAt
    const maxElapsedMs = process.platform === 'win32' ? 10_000 : 2_000
    assert.ok(elapsedMs < maxElapsedMs, `Bot B should not wait for Bot A timeout (elapsed ${elapsedMs}ms, budget ${maxElapsedMs}ms)`)
    const statuses = env.rt.capabilityStatusesView()
    assert.equal(statuses.chief.slow.state, 'connecting')
    assert.equal(statuses.worker.fast.state, 'ready')
    assert.deepEqual(
      env.mounts.filter(m => m.config?.serverName === 'fast').map(m => m.sessionId).sort(),
      ['room-worker', 'worker'],
    )
    assert.equal(resolved.includes('helper'), false, 'Bot without always-on capabilities needs no startup resolve')
  })
}

test('#1406 live ctx.agents startup prepares Bot B rapidly while Bot A hangs and skips cold Bot C', async t => {
  const state = startupTeam({ chief: 'slow', worker: 'fast', helper: 'fast' })
  state.rooms = {}
  const slowMount = Promise.withResolvers()
  const release = Promise.withResolvers()
  const workerDone = Promise.withResolvers()
  const resolved = []
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      rt.capabilityEnsureTimeoutMs = 30_000
      const chief = testAgent('chief', mounts, skills, {
        awaitMount: async () => {
          slowMount.resolve()
          await release.promise
        },
      })
      const worker = testAgent('worker', mounts, skills, {
        awaitMount: async () => { workerDone.resolve() },
      })
      const liveMap = new Map([['chief', chief], ['worker', worker]])
      ctx.agents = { get: id => liveMap.get(id) }
      rt.resolveAgent = async sessionId => {
        resolved.push(sessionId)
        throw new Error(`cold session ${sessionId} must not be force-resumed at startup`)
      }
    },
  })
  t.after(async () => { release.resolve(); await env.dispose() })

  await withinBudget(slowMount.promise, 1000, 'live Bot A never began slow mount')
  await withinBudget(workerDone.promise, 1000, 'live Bot B waited behind live Bot A')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(env.rt.capabilityStatusesView().chief.slow.state, 'connecting')
  assert.equal(env.rt.capabilityStatusesView().worker.fast.state, 'ready')
  assert.deepEqual(resolved, [], 'cold Bot C must stay cold when ctx.agents is available')
})

// 2. Bot A error or timeout never pollutes Bot B and always emits clear diagnostic logs
test('#1406 Bot A mount error and timeout stay isolated from Bot B with clear redacted logs', async t => {
  const secretValue = 'super-secret-token-1406'
  const state = startupTeam({ chief: 'broken', worker: 'healthy' })
  state.rooms = {}
  const warnings = []
  const env = await setup({
    state,
    secret: { name: 'API_KEY', value: secretValue, purpose: '', scope: ['chief'], requestedBy: null, createdAt: 1, updatedAt: 1 },
    beforeLoad: ({ rt, mounts, skills }) => {
      rt.warn = (...args) => warnings.push(format(...args))
      const chief = testAgent('chief', mounts, skills, {
        awaitMount: async () => {
          throw new Error(`handshake boom with ${secretValue}`)
        },
      })
      const worker = testAgent('worker', mounts, skills)
      const agents = { chief, worker }
      rt.resolveAgent = async id => agents[id]
    },
  })
  t.after(() => env.dispose())

  await withinBudget(
    Promise.all([env.rt.ensureCapabilities('chief'), env.rt.ensureCapabilities('worker')]),
    1000,
    'parallel ensureCapabilities did not settle promptly',
  )
  const statuses = env.rt.capabilityStatusesView()
  assert.equal(statuses.worker.healthy.state, 'ready')
  assert.equal(statuses.chief.broken.state, 'error')
  assert.match(statuses.chief.broken.error, /handshake boom/)
  assert.equal(statuses.chief.broken.error.includes(secretValue), false, 'status error must redact secrets')
  const mountWarn = warnings.find(line => line.includes('broken') && line.includes('chief') && line.includes('handshake boom'))
  assert.ok(mountWarn, `expected diagnostic warning for Bot A mount error; got: ${JSON.stringify(warnings)}`)
  assert.equal(mountWarn.includes(secretValue), false, 'diagnostic warning must redact secrets')

  // Timeout case: Bot A hangs while Bot B succeeds well before Bot A times out.
  await env.rt.capabilitySave({ ...mcp('hanging'), approved: true }, { ui: true })
  await env.rt.changeCapabilityAttachment('attach', { name: 'hanging' }, 'chief')
  await env.rt.changeCapabilityAttachment('detach', { name: 'broken' }, 'chief')
  const releaseHang = Promise.withResolvers()
  const slowAgent = testAgent('chief', env.mounts, env.skills, {
    awaitMount: async () => { await releaseHang.promise },
  })
  const fastAgent = testAgent('worker', env.mounts, env.skills)
  env.rt.resolveAgent = async id => (id === 'chief' ? slowAgent : fastAgent)
  env.rt.capabilityEnsureTimeoutMs = 300
  t.after(() => releaseHang.resolve())

  // Bot B must structurally complete while Bot A is still waiting on its 300ms timeout.
  let chiefSettled = false
  const chiefPromise = env.rt.ensureCapabilities('chief').then(() => { chiefSettled = true })
  const workerPromise = env.rt.ensureCapabilities('worker')
  await withinBudget(workerPromise, 1000, 'Bot B did not finish promptly while Bot A hung')
  assert.equal(chiefSettled, false, 'Bot B should finish before Bot A times out')
  await withinBudget(chiefPromise, 1000, 'Bot A did not settle at its timeout')
  assert.equal(chiefSettled, true)

  assert.equal(env.rt.capabilityStatusesView().worker.healthy.state, 'ready')
  const timeoutWarn = warnings.find(line => line.includes('capability mount for chief did not finish within 300ms'))
  assert.ok(timeoutWarn, `expected timeout warning for Bot A; got: ${JSON.stringify(warnings)}`)
})

// 3. Bounded concurrency under multi-Bot startup, foreground burst, per-Bot MCP burst, and saturated startup pool
test('#1406 startup pool bounds active concurrency across many Bots and completes all of them', async t => {
  const botIds = Array.from({ length: 10 }, (_, i) => `bot-${i + 1}`)
  const assignments = Object.fromEntries(botIds.map(id => [id, `mcp-${id}`]))
  const state = startupTeam(assignments)
  state.rooms = {}
  let active = 0
  let maxActive = 0
  let finished = 0
  const allDone = Promise.withResolvers()
  const env = await setup({
    state,
    beforeLoad: ({ rt, mounts, skills }) => {
      const agents = new Map()
      rt.resolveAgent = async id => {
        if (!agents.has(id)) {
          agents.set(id, testAgent(id, mounts, skills, {
            awaitMount: async () => {
              active += 1
              if (active > maxActive) maxActive = active
              await new Promise(resolve => setTimeout(resolve, 15))
              active -= 1
              finished += 1
              if (finished === botIds.length) allDone.resolve()
            },
          }))
        }
        return agents.get(id)
      }
    },
  })
  t.after(() => env.dispose())

  await withinBudget(allDone.promise, 3000, 'not all startup Bots finished')
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(maxActive >= 2, `expected parallel startup concurrency >= 2, got ${maxActive}`)
  assert.ok(maxActive <= 4, `expected bounded startup concurrency <= 4, got ${maxActive}`)
  const statuses = env.rt.capabilityStatusesView()
  for (const id of botIds) {
    assert.equal(statuses[id][`mcp-${id}`]?.state, 'ready', `${id} did not reach ready`)
  }
})

test('#1406 foreground ensureCapabilities burst bounds active concurrency and completes all Bots', async t => {
  const botIds = Array.from({ length: 10 }, (_, i) => `fg-${i + 1}`)
  const assignments = Object.fromEntries(botIds.map(id => [id, `fg-mcp-${id}`]))
  const state = startupTeam(assignments)
  state.rooms = {}
  let active = 0
  let maxActive = 0
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      // Keep startup out of the picture by providing an empty live ctx.agents registry.
      ctx.agents = { get: () => undefined }
      const agents = new Map()
      rt.resolveAgent = async id => {
        if (!agents.has(id)) {
          agents.set(id, testAgent(id, mounts, skills, {
            awaitMount: async () => {
              active += 1
              if (active > maxActive) maxActive = active
              await new Promise(resolve => setTimeout(resolve, 15))
              active -= 1
            },
          }))
        }
        return agents.get(id)
      }
    },
  })
  t.after(() => env.dispose())

  await withinBudget(
    Promise.all(botIds.map(id => env.rt.ensureCapabilities(id))),
    3000,
    'foreground burst did not complete in time',
  )
  assert.ok(maxActive >= 2, `expected parallel foreground concurrency >= 2, got ${maxActive}`)
  assert.ok(maxActive <= 4, `expected bounded foreground concurrency <= 4, got ${maxActive}`)
  const statuses = env.rt.capabilityStatusesView()
  for (const id of botIds) {
    assert.equal(statuses[id][`fg-mcp-${id}`]?.state, 'ready', `${id} did not reach ready`)
  }
})

test('#1406 per-Bot multiple MCP mounts run with bounded concurrency while skills register first', async t => {
  const mcpNames = Array.from({ length: 8 }, (_, i) => `cap-${i + 1}`)
  const state = startupTeam({ chief: mcpNames })
  state.rooms = {}
  state.capabilities.items.guide = {
    name: 'guide',
    kind: 'skill',
    description: 'Guide',
    content: 'Instructions',
    createdBy: 'chief',
    createdAt: 1,
    updatedAt: 1,
  }
  state.bots.chief.capabilities.push('guide')
  let active = 0
  let maxActive = 0
  let mcpCount = 0
  let skillReadyBeforeEveryMcp = true
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      const chief = testAgent('chief', mounts, skills, {
        awaitMount: async record => {
          if (record.plugin.inject?.includes('skills')) return
          mcpCount += 1
          if (!skills.get('chief')?.has('guide')) skillReadyBeforeEveryMcp = false
          active += 1
          if (active > maxActive) maxActive = active
          await new Promise(resolve => setTimeout(resolve, 12))
          active -= 1
        },
      })
      rt.resolveAgent = async () => chief
    },
  })
  t.after(() => env.dispose())

  await withinBudget(env.rt.ensureCapabilities('chief'), 3000, 'per-Bot mount did not finish')
  assert.ok(mcpCount > 0, 'expected at least one MCP handshake to run')
  assert.equal(mcpCount, mcpNames.length, 'every MCP should have mounted')
  assert.equal(skillReadyBeforeEveryMcp, true, 'skills must be ready before every MCP handshake starts')
  assert.ok(maxActive >= 2, `expected parallel per-Bot MCP concurrency >= 2, got ${maxActive}`)
  assert.ok(maxActive <= 4, `expected bounded per-Bot MCP concurrency <= 4, got ${maxActive}`)
  const statuses = env.rt.capabilityStatusesView().chief
  assert.equal(statuses.guide.state, 'ready')
  for (const name of mcpNames) assert.equal(statuses[name].state, 'ready')
})

test('#1406 foreground opening and sending bypass a saturated startup worker pool', async t => {
  const state = startupTeam({ chief: 'slow', worker: 'fast', helper: 'fast', a: 'slow', b: 'slow', c: 'slow' })
  const { chief, a, b, c, helper, worker } = state.bots
  state.bots = { chief, a, b, c, helper, worker }
  state.rooms = {}
  const blocked = Promise.withResolvers()
  const release = Promise.withResolvers()
  const started = new Set()
  const resolved = []
  const firstTools = []
  let openSession
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      rt.capabilityEnsureTimeoutMs = 30_000
      const agents = new Map()
      const makeAgent = async id => {
        let tools = []
        const agent = testAgent(id, mounts, skills, {
          awaitMount: async record => {
            if (record.config.serverName === 'slow') {
              started.add(id)
              if (started.size === 4) blocked.resolve()
              await release.promise
            }
            tools = [{ name: `mcp__${record.config.serverName}__ping` }]
          },
        })
        agent.ctx.tools = { schemas: () => tools }
        await created({ ctx })({ agent })
        return agent
      }
      const resolve = async id => {
        resolved.push(id)
        if (!agents.has(id)) agents.set(id, makeAgent(id))
        return agents.get(id)
      }
      rt.resolveAgent = resolve
      ctx.sessionController = {
        resolveAgent: async id => ({ agent: await resolve(id) }),
        async prompt({ sessionId, content }) {
          const agent = await resolve(sessionId)
          firstTools.push({ sessionId, content, tools: agent.ctx.tools.schemas().map(tool => tool.name) })
        },
      }
      openSession = id => ctx.sessionController.resolveAgent(id)
    },
  })
  t.after(async () => { release.resolve(); await env.dispose() })

  await withinBudget(blocked.promise, 1000, 'four startup workers did not enter slow mounts')
  assert.deepEqual(resolved, ['chief', 'a', 'b', 'c'])
  const content = [{ type: 'text', text: 'Hello Worker' }]
  const [opened] = await withinBudget(
    Promise.all([
      openSession('helper'),
      env.rt.sendUser({ sessionId: 'worker', content, requestId: 'first-worker-message' }),
    ]),
    1000,
    'foreground opening or sending waited for saturated startup workers',
  )
  assert.equal(opened.agent.session.id, 'helper')
  assert.deepEqual(opened.agent.ctx.tools.schemas(), [{ name: 'mcp__fast__ping' }])
  assert.deepEqual(firstTools, [{ sessionId: 'worker', content, tools: ['mcp__fast__ping'] }])
  release.resolve()
  await env.rt.reconcileCapabilities()
  for (const id of ['helper', 'worker']) {
    assert.equal(
      env.mounts.filter(mount => mount.sessionId === id && mount.config?.serverName === 'fast').length,
      1,
      `duplicate mount created for ${id}`,
    )
  }
})

// 4. Single-flight coalescing, settings change invalidation, and leak-free dispose
test('#1406 concurrent startup, agent/created, and ensureCapabilities coalesce single-flight without duplicate mounts', async t => {
  const state = startupTeam({ worker: 'fast' })
  state.rooms = {}
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const deadlines = []
  const budget = 26_391
  const schedule = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay !== budget) return schedule(callback, delay, ...args)
    const token = { cleared: false }
    deadlines.push({ token, fire: () => { if (!token.cleared) callback(...args) } })
    return token
  })
  const cancel = globalThis.clearTimeout
  t.mock.method(globalThis, 'clearTimeout', token => {
    if (token && typeof token === 'object' && 'cleared' in token) {
      token.cleared = true
      return
    }
    return cancel(token)
  })
  let agent
  let inputLoads = 0
  const env = await setup({
    state,
    beforeLoad: ({ rt, mounts, skills }) => {
      rt.capabilityEnsureTimeoutMs = budget
      agent = testAgent('worker', mounts, skills, {
        awaitMount: async () => {
          entered.resolve()
          await release.promise
        },
      })
      const load = rt.loadSecrets
      rt.loadSecrets = () => { inputLoads += 1; return load() }
      rt.resolveAgent = async () => agent
    },
  })
  t.after(async () => { release.resolve(); await env.dispose() })

  await withinBudget(entered.promise, 1000, 'startup mount did not start')
  // Startup prepare timer + per-MCP mount lane timer (+ any boot reconcile timer).
  const initialDeadlines = deadlines.length
  assert.ok(initialDeadlines >= 2, `expected startup prepare and mount timers, got ${initialDeadlines}`)
  const startedLoads = inputLoads
  let finished = false
  const pending = Promise.all([
    created(env)({ agent }),
    env.rt.ensureCapabilities('worker'),
    env.rt.ensureCapabilities('worker'),
  ]).then(() => { finished = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(finished, false)
  assert.equal(inputLoads, startedLoads, 'coalesced callers must not re-run loadInputs')
  assert.equal(deadlines.length, initialDeadlines + 3)

  // Expiring startup's timer must not expire foreground callers sharing the preparation.
  deadlines[0].fire()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(finished, false, 'expiry of startup wait must not expire foreground callers')

  release.resolve()
  await pending
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(env.mounts.length, 1, 'coalesced callers must mount only once')
  assert.equal(env.rt.capabilityStatusesView().worker.fast.state, 'ready')
  assert.equal(deadlines.slice(1).every(d => d.token.cleared), true, 'foreground and mount timers must be cleared on completion')
})

test('#1406 concurrent cold ensureCapabilities for same session single-flights resolveAgent and mount', async t => {
  const state = startupTeam({ worker: 'fast' })
  state.rooms = {}
  let resolveCalls = 0
  let mountCalls = 0
  const releaseResolve = Promise.withResolvers()
  const enteredResolve = Promise.withResolvers()
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      const worker = testAgent('worker', mounts, skills, {
        awaitMount: async () => {
          mountCalls += 1
          await new Promise(resolve => setTimeout(resolve, 10))
        },
      })
      rt.resolveAgent = async () => {
        resolveCalls += 1
        enteredResolve.resolve()
        await releaseResolve.promise
        return worker
      }
    },
  })
  t.after(() => { releaseResolve.resolve(); return env.dispose() })

  const p1 = env.rt.ensureCapabilities('worker')
  const p2 = env.rt.ensureCapabilities('worker')
  const p3 = env.rt.ensureCapabilities('worker')
  await withinBudget(enteredResolve.promise, 1000, 'resolveAgent was never called')
  releaseResolve.resolve()
  await withinBudget(Promise.all([p1, p2, p3]), 1000, 'concurrent ensureCapabilities did not settle')
  assert.equal(resolveCalls, 1, 'concurrent ensureCapabilities for same session must single-flight resolveAgent')
  assert.equal(mountCalls, 1, 'concurrent ensureCapabilities for same session must mount once')
})

test('#1406 foreground preparation waits for a capability attached while startup is in flight', async t => {
  const state = startupTeam({ worker: 'slow' })
  state.rooms = {}
  state.capabilities.items.fast = { ...state.capabilities.items.slow, ...mcp('fast') }
  const slow = Promise.withResolvers()
  const fast = Promise.withResolvers()
  const releaseSlow = Promise.withResolvers()
  const releaseFast = Promise.withResolvers()
  const env = await setup({
    state,
    beforeLoad: ({ rt, mounts, skills }) => {
      const agent = testAgent('worker', mounts, skills, {
        awaitMount: async record => {
          if (record.config.serverName === 'slow') {
            slow.resolve()
            await releaseSlow.promise
          } else {
            fast.resolve()
            await releaseFast.promise
          }
        },
      })
      rt.resolveAgent = async () => agent
    },
  })
  t.after(async () => { releaseSlow.resolve(); releaseFast.resolve(); await env.dispose() })

  await withinBudget(slow.promise, 1000, 'first mount did not start')
  await env.rt.capabilityEndpoint('bot-capability', { botId: 'worker', name: 'fast', attached: true })
  let ready = false
  const ensure = env.rt.ensureCapabilities('worker').then(() => { ready = true })
  releaseSlow.resolve()
  await withinBudget(fast.promise, 1000, 'newly attached capability did not begin')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ready, false, 'foreground ensure must not resolve before newly attached capability finishes')
  releaseFast.resolve()
  await ensure
  assert.equal(env.rt.capabilityStatusesView().worker.fast.state, 'ready')
})

test('#1406 dispose immediately clears pending prepare timers and settles dangling ensureCapabilities promises', async t => {
  const state = startupTeam({ chief: 'slow' })
  state.rooms = {}
  const budget = 60_421
  const activeTimers = new Set()
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    const handle = origSetTimeout(callback, delay, ...args)
    if (delay === budget) activeTimers.add(handle)
    return handle
  })
  t.mock.method(globalThis, 'clearTimeout', handle => {
    activeTimers.delete(handle)
    return origClearTimeout(handle)
  })
  const entered = Promise.withResolvers()
  const neverSettles = new Promise(() => {})
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityEnsureTimeoutMs = budget
      const chief = testAgent('chief', mounts, skills, {
        awaitMount: async () => {
          entered.resolve()
          await neverSettles
        },
      })
      rt.resolveAgent = async () => chief
    },
  })
  t.after(() => env.dispose())

  const ensure1 = env.rt.ensureCapabilities('chief')
  const ensure2 = env.rt.ensureCapabilities('chief')
  await withinBudget(entered.promise, 1000, 'mount never started')
  assert.equal(activeTimers.size, 3, 'both concurrent callers plus the bounded mount wait should have active timers before dispose')

  await env.ctx.dispose()
  assert.equal(activeTimers.size, 0, 'dispose must synchronously clear every pending prepare and mount timer')
  await withinBudget(
    Promise.all([ensure1, ensure2]),
    1000,
    'dispose must settle waiting ensureCapabilities promises immediately instead of dangling for 60s',
  )
})

for (const late of ['resolution', 'mount success', 'mount failure']) {
  test(`#1406 startup ignores late ${late} after plugin disposal`, async t => {
    const state = startupTeam({ chief: 'slow' })
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    const resolved = []
    const warnings = []
    let tracked = 0
    const liveTools = new Set()
    const env = await setup({
      state,
      beforeLoad: ({ rt, mounts, skills }) => {
        rt.capabilityEnsureTimeoutMs = 30_000
        rt.warn = (...args) => warnings.push(format(...args))
        let registerLate
        const agent = testAgent('chief', mounts, skills, {
          awaitMount: async () => {
            entered.resolve()
            await release.promise
            registerLate?.()
            if (late === 'mount failure') throw new Error('late fake mount error')
          },
        })
        const effect = agent.ctx.effect
        const plugin = agent.ctx.plugin
        agent.ctx.effect = (...args) => { tracked += 1; return effect(...args) }
        agent.ctx.tools = {
          register(name) { liveTools.add(name); return () => liveTools.delete(name) },
          schemas: () => [...liveTools].map(name => ({ name })),
        }
        agent.ctx.plugin = function (...args) {
          registerLate = () => this.tools.register('mcp__slow__ping')
          return plugin.apply(this, args)
        }
        rt.resolveAgent = async id => {
          if (id === 'room') return { session: { id } }
          resolved.push(id)
          if (late === 'resolution') {
            entered.resolve()
            await release.promise
          }
          return agent
        }
      },
    })
    t.after(async () => { release.resolve(); await env.dispose() })

    await withinBudget(entered.promise, 1000, 'startup did not reach wait point')
    await env.ctx.dispose()
    release.resolve()
    await new Promise(resolve => setImmediate(resolve))
    await env.rt.ensureCapabilities('chief')
    assert.deepEqual(resolved, ['chief'], 'disposal must stop before resolving the group Session')
    assert.equal(tracked, late === 'resolution' ? 0 : 1)
    assert.deepEqual(env.mounts.map(mount => mount.disposed), late === 'resolution' ? [] : [true])
    assert.equal(liveTools.size, 0)
    assert.deepEqual(env.rt.capabilityStatusesView().chief, {})
    assert.deepEqual(warnings, [], 'late events after dispose must not emit spurious warnings')
  })
}

test('#1406 agent/created signal abort cancels prepare timer and frees foreground concurrency slot', async t => {
  const state = startupTeam({ chief: 'slow', worker: 'fast' })
  state.rooms = {}
  const budget = 60_777
  const activeTimers = new Set()
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    const handle = origSetTimeout(callback, delay, ...args)
    if (delay === budget) activeTimers.add(handle)
    return handle
  })
  t.mock.method(globalThis, 'clearTimeout', handle => {
    activeTimers.delete(handle)
    return origClearTimeout(handle)
  })
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const warnings = []
  let chief
  let worker
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityEnsureTimeoutMs = budget
      rt.capabilityConcurrency = 1
      rt.warn = (...args) => warnings.push(format(...args))
      chief = testAgent('chief', mounts, skills, {
        awaitMount: async () => {
          entered.resolve()
          await release.promise
        },
      })
      worker = testAgent('worker', mounts, skills)
      rt.resolveAgent = async id => (id === 'chief' ? chief : worker)
    },
  })
  t.after(async () => { release.resolve(); await env.dispose() })

  // Let any boot migration reconcile settle before starting the agent/created call.
  await env.rt.scheduleCapabilitiesReconcile()
  const controller = new AbortController()
  const creation = created(env)({ agent: chief, signal: controller.signal })
  await withinBudget(entered.promise, 1000, 'chief mount did not start')
  const beforeAbort = activeTimers.size
  assert.equal(beforeAbort, 2, 'expected caller prepare timer plus per-MCP mount lane timer before abort')

  controller.abort(new Error('activation cancelled'))
  await withinBudget(creation, 1000, 'aborted agent/created listener did not return promptly')
  assert.equal(activeTimers.size, beforeAbort - 1, 'aborting signal must immediately clear caller prepare timer')

  // Even with capabilityConcurrency = 1, aborting chief must release the slot so worker proceeds immediately.
  await withinBudget(env.rt.ensureCapabilities('worker'), 1000, 'worker blocked on slot leaked by aborted chief')
  assert.equal(env.rt.capabilityStatusesView().worker.fast.state, 'ready')
  assert.deepEqual(warnings, [], 'aborted agent/created must not log spurious warnings')
  release.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(activeTimers.size, 0, 'background mount timer must clear once mount completes')
})

// 5. P0-1: Queued acquire abort & timeout must cancel limiter waiter and never leak foreground slots
test('#1406 aborting queued agent/created preparations cancels limiter wait and never deadlocks foreground pool', async t => {
  const state = startupTeam({ chief: 'slow', worker: 'hung-b', helper: 'hung-c', botd: 'fast' })
  state.rooms = {}
  const chiefEntered = Promise.withResolvers()
  const releaseChief = Promise.withResolvers()
  let workerMountStarted = false
  let helperMountStarted = false
  let chief
  let worker
  let helper
  let botd
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityEnsureTimeoutMs = 30_000
      rt.capabilityConcurrency = 1
      chief = testAgent('chief', mounts, skills, {
        awaitMount: async () => {
          chiefEntered.resolve()
          await releaseChief.promise
        },
      })
      worker = testAgent('worker', mounts, skills, {
        awaitMount: async () => {
          workerMountStarted = true
          await new Promise(() => {})
        },
      })
      helper = testAgent('helper', mounts, skills, {
        awaitMount: async () => {
          helperMountStarted = true
          await new Promise(() => {})
        },
      })
      botd = testAgent('botd', mounts, skills)
      const byId = { chief, worker, helper, botd }
      rt.resolveAgent = async id => byId[id]
    },
  })
  t.after(async () => { releaseChief.resolve(); await env.dispose() })

  const chiefEnsure = env.rt.ensureCapabilities('chief')
  await withinBudget(chiefEntered.promise, 1000, 'Bot A did not hold foreground slot')

  // Queue Bot B and Bot C behind Bot A, then abort BOTH while they are still queued in foregroundLimiter.
  const ctrlB = new AbortController()
  const ctrlC = new AbortController()
  const createB = created(env)({ agent: worker, signal: ctrlB.signal })
  const createC = created(env)({ agent: helper, signal: ctrlC.signal })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(workerMountStarted, false, 'Bot B should still be queued behind Bot A')
  assert.equal(helperMountStarted, false, 'Bot C should still be queued behind Bot A')

  ctrlB.abort(new Error('B aborted while queued'))
  ctrlC.abort(new Error('C aborted while queued'))
  await withinBudget(Promise.all([createB, createC]), 1000, 'aborted queued preparations did not return promptly')

  // Release Bot A: aborted waiters must NOT steal the foreground slot or start hung mounts.
  releaseChief.resolve()
  await withinBudget(chiefEnsure, 1000, 'Bot A did not finish after release')
  await withinBudget(env.rt.ensureCapabilities('botd'), 1000, 'healthy Bot D deadlocked on slot leaked by aborted queued waiters')
  assert.equal(workerMountStarted, false, 'aborted queued Bot B must never enter mount')
  assert.equal(helperMountStarted, false, 'aborted queued Bot C must never enter mount')
  assert.equal(env.rt.capabilityStatusesView().botd.fast.state, 'ready')
})

test('#1406 timing out while queued in foregroundLimiter continues in background without holding a foreground slot', async t => {
  const state = startupTeam({ chief: 'slow-a', worker: 'slow-b', helper: 'fast' })
  state.rooms = {}
  const chiefEntered = Promise.withResolvers()
  const releaseChief = Promise.withResolvers()
  const workerEntered = Promise.withResolvers()
  const releaseWorker = Promise.withResolvers()
  const warnings = []
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityEnsureTimeoutMs = 30_000
      rt.capabilityConcurrency = 1
      rt.warn = (...args) => warnings.push(format(...args))
      const chief = testAgent('chief', mounts, skills, {
        awaitMount: async () => {
          chiefEntered.resolve()
          await releaseChief.promise
        },
      })
      const worker = testAgent('worker', mounts, skills, {
        awaitMount: async () => {
          workerEntered.resolve()
          await releaseWorker.promise
        },
      })
      const helper = testAgent('helper', mounts, skills)
      const byId = { chief, worker, helper }
      rt.resolveAgent = async id => byId[id]
    },
  })
  t.after(async () => { releaseChief.resolve(); releaseWorker.resolve(); await env.dispose() })

  const chiefEnsure = env.rt.ensureCapabilities('chief')
  await withinBudget(chiefEntered.promise, 1000, 'Bot A did not acquire slot')

  // Queue Bot B with a short timeout so it times out while queued behind Bot A.
  env.rt.capabilityEnsureTimeoutMs = 60
  await withinBudget(env.rt.ensureCapabilities('worker'), 1000, 'queued Bot B did not time out promptly')
  env.rt.capabilityEnsureTimeoutMs = 30_000

  // Bot B continues mounting in the background without occupying a foreground slot.
  await withinBudget(workerEntered.promise, 1000, 'timed-out Bot B should continue background reconcile')

  // Releasing Bot A must immediately free the sole foreground slot for healthy Bot C even while Bot B stays hung.
  releaseChief.resolve()
  await withinBudget(chiefEnsure, 1000, 'Bot A did not complete after release')
  await withinBudget(env.rt.ensureCapabilities('helper'), 1000, 'healthy Bot C deadlocked on slot held by timed-out queued Bot B')
  assert.equal(env.rt.capabilityStatusesView().helper.fast.state, 'ready')
  assert.equal(env.rt.capabilityStatusesView().worker['slow-b'].state, 'connecting')

  // Once Bot B eventually unblocks, its background mount finishes cleanly.
  releaseWorker.resolve()
  await withinBudget(env.rt.reconcileCapabilities(), 1000, 'reconcile did not finish after releasing Bot B')
  assert.equal(env.rt.capabilityStatusesView().worker['slow-b'].state, 'ready')
  assert.ok(warnings.some(line => line.includes('capability mount for worker did not finish within 60ms')))
})

// 6. P1-1: reconcile() runs pruneAgent synchronously up front and bounds every hung agent wait
test('#1406 reconcile runs pruneAgent synchronously and does not starve healthy Bot #5 behind 4 hung Bots', async t => {
  const state = startupTeam({
    a: 'hang-a',
    b: 'hang-b',
    c: 'hang-c',
    d: 'hang-d',
    worker: 'old-cap',
  })
  state.rooms = {}
  state.capabilities.items['fresh-cap'] = { ...mcp('fresh-cap'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 }
  state.capabilities.items['fresh-two'] = { ...mcp('fresh-two'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 }
  const hungStarted = new Set()
  const allFourHung = Promise.withResolvers()
  const releaseHung = Promise.withResolvers()
  let agents
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityEnsureTimeoutMs = 150
      const makeHung = id => testAgent(id, mounts, skills, {
        awaitMount: async () => {
          hungStarted.add(id)
          if (hungStarted.size === 4) allFourHung.resolve()
          await releaseHung.promise
        },
      })
      agents = {
        a: makeHung('a'),
        b: makeHung('b'),
        c: makeHung('c'),
        d: makeHung('d'),
        worker: testAgent('worker', mounts, skills),
      }
      rt.resolveAgent = async id => agents[id]
    },
  })
  t.after(async () => { releaseHung.resolve(); await env.dispose() })

  // Track worker first and mount old-cap so we can verify synchronous pruning later.
  await withinBudget(env.rt.ensureCapabilities('worker'), 1000, 'initial worker mount failed')
  assert.equal(env.rt.capabilityStatusesView().worker['old-cap'].state, 'ready')
  const oldMount = env.mounts.find(m => m.sessionId === 'worker' && m.config?.serverName === 'old-cap')
  assert.ok(oldMount)
  assert.equal(oldMount.disposed, false)

  // Track 4 hung agents via systemPrompt section (like trackAgent / applyAttachment, without prepare()).
  const trackSection = env.ctx.sections.get('feature-packs')
  for (const id of ['a', 'b', 'c', 'd']) trackSection.text({ agent: agents[id] })

  // Detach old-cap and attach fresh-cap on worker, then trigger reconcile().
  env.rt.state.bots.worker.capabilities = ['fresh-cap']
  const reconcileRun = env.rt.reconcileCapabilities()

  // While all 4 hung Bots are still blocking (well before their timeout), worker's old-cap must ALREADY be pruned synchronously.
  await withinBudget(allFourHung.promise, 1000, '4 hung Bots did not enter reconcile mounts')
  assert.equal(oldMount.disposed, true, 'pruneAgent must dispose detached capabilities up front without waiting for hung Bots')
  assert.equal(env.rt.capabilityStatusesView().worker['old-cap'], undefined)

  // Bound per-agent wait releases workers so Bot #5 mounts fresh-cap even while Bots a-d stay hung.
  await withinBudget(reconcileRun, 1500, 'reconcile starved Bot #5 behind 4 hung Bots')
  assert.equal(env.rt.capabilityStatusesView().worker['fresh-cap'].state, 'ready')

  // Subsequent reconcile prioritizes healthy Bot #5 immediately without stalling on a-d.
  env.rt.state.bots.worker.capabilities = ['fresh-cap', 'fresh-two']
  await withinBudget(env.rt.reconcileCapabilities(), 1000, 'second reconcile stalled on already-stalled Bots')
  assert.equal(env.rt.capabilityStatusesView().worker['fresh-two'].state, 'ready')
})

// 7. P1-2: Overwriting preparation mid-flight releases previous foreground slot and never leaks on dispose
test('#1406 replacing a Bot preparation mid-flight never holds multiple slots or leaks on releaseTrackedSession', async t => {
  const state = startupTeam({ chief: 'slow-1', worker: 'fast' })
  state.rooms = {}
  state.capabilities.items['slow-2'] = { ...mcp('slow-2'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 }
  const entered1 = Promise.withResolvers()
  const release1 = Promise.withResolvers()
  let chief
  let worker
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityEnsureTimeoutMs = 30_000
      rt.capabilityConcurrency = 2
      chief = testAgent('chief', mounts, skills, {
        awaitMount: async () => {
          entered1.resolve()
          await release1.promise
        },
      })
      worker = testAgent('worker', mounts, skills)
      rt.resolveAgent = async id => (id === 'chief' ? chief : worker)
    },
  })
  t.after(async () => { release1.resolve(); await env.dispose() })

  // Chief holds slot 1 with slow-1.
  const ensure1 = env.rt.ensureCapabilities('chief')
  await withinBudget(entered1.promise, 1000, 'chief slow-1 did not start')

  // Mid-flight capability change starts prep2; prep1's slot MUST be released so chief still holds at most 1 slot.
  await env.rt.capabilityEndpoint('bot-capability', { botId: 'chief', name: 'slow-2', attached: true })
  const ensure2 = env.rt.ensureCapabilities('chief')
  await new Promise(resolve => setImmediate(resolve))

  // With capabilityConcurrency = 2, healthy worker must immediately take slot 2 (proving chief did not hold 2 slots).
  await withinBudget(env.rt.ensureCapabilities('worker'), 1000, 'chief mid-flight capability change consumed >1 foreground slot')
  assert.equal(env.rt.capabilityStatusesView().worker.fast.state, 'ready')

  // Now test capabilityConcurrency = 1 + dispose (releaseTrackedSession) releases all slots cleanly.
  env.rt.capabilityConcurrency = 1
  const helperState = env.rt.state.bots.helper
  helperState.capabilities = ['fast']
  const helperAgent = testAgent('helper', env.mounts, env.skills)
  const origResolve = env.rt.resolveAgent
  env.rt.resolveAgent = async id => (id === 'helper' ? helperAgent : origResolve(id))
  chief.ctx.dispose()
  await withinBudget(env.rt.ensureCapabilities('helper'), 1000, 'disposing chief leaked an overwritten preparation slot')
  assert.equal(env.rt.capabilityStatusesView().helper.fast.state, 'ready')
  release1.resolve()
  await Promise.all([ensure1, ensure2])
})

// 8. P1-3: Per-MCP mount wait inside reconcileAgent is bounded so hung MCPs never starve healthy MCPs
test('#1406 single Bot with 4 hung MCPs still mounts 5th healthy MCP and future attachments', async t => {
  const state = startupTeam({ chief: ['hang-1', 'hang-2', 'hang-3', 'hang-4', 'fast-5'] })
  state.rooms = {}
  state.capabilities.items['fast-6'] = { ...mcp('fast-6'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 }
  const releaseHung = Promise.withResolvers()
  const fast5Ready = Promise.withResolvers()
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityEnsureTimeoutMs = 60
      const chief = testAgent('chief', mounts, skills, {
        awaitMount: async record => {
          if (record.config?.serverName?.startsWith('hang-')) {
            await releaseHung.promise
            return
          }
          if (record.config?.serverName === 'fast-5') fast5Ready.resolve()
        },
      })
      rt.resolveAgent = async () => chief
    },
  })
  t.after(async () => { releaseHung.resolve(); await env.dispose() })

  await withinBudget(env.rt.ensureCapabilities('chief'), 1000, 'ensureCapabilities did not settle at timeout')
  await withinBudget(fast5Ready.promise, 1000, '5th healthy MCP starved behind 4 hung MCPs')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(env.rt.capabilityStatusesView().chief['fast-5'].state, 'ready')
  assert.equal(env.rt.capabilityStatusesView().chief['hang-1'].state, 'connecting')

  // chains.get(agent) must NOT stay wedged: attaching a 6th healthy MCP mounts immediately.
  await env.rt.capabilityEndpoint('bot-capability', { botId: 'chief', name: 'fast-6', attached: true })
  await withinBudget(env.rt.ensureCapabilities('chief'), 1000, '6th healthy MCP blocked on wedged reconcile chain')
  assert.equal(env.rt.capabilityStatusesView().chief['fast-6'].state, 'ready')
})

test('#1406 capabilityMountConcurrency=1 still mounts healthy MCP behind a hung MCP within bounded time', async t => {
  const state = startupTeam({ chief: ['hang-1', 'fast-2'] })
  state.rooms = {}
  const releaseHung = Promise.withResolvers()
  const fast2Ready = Promise.withResolvers()
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityMountConcurrency = 1
      rt.capabilityEnsureTimeoutMs = 60
      const chief = testAgent('chief', mounts, skills, {
        awaitMount: async record => {
          if (record.config?.serverName === 'hang-1') {
            await releaseHung.promise
            return
          }
          if (record.config?.serverName === 'fast-2') fast2Ready.resolve()
        },
      })
      rt.resolveAgent = async () => chief
    },
  })
  t.after(async () => { releaseHung.resolve(); await env.dispose() })

  await withinBudget(env.rt.ensureCapabilities('chief'), 1000, 'ensureCapabilities did not settle')
  await withinBudget(fast2Ready.promise, 1000, 'healthy MCP starved under capabilityMountConcurrency=1')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(env.rt.capabilityStatusesView().chief['fast-2'].state, 'ready')
})

// 9. P2-1: Secret mutation during another Bot's async loadSecrets() invalidates stale timedOut preparation
test('#1406 secret mutation during another Bot async loadSecrets invalidates stale timedOut preparation', async t => {
  const state = startupTeam({ worker: 'fast' })
  state.rooms = {}
  state.capabilities.items.authed = {
    name: 'authed',
    kind: 'mcp',
    description: 'Authed HTTP MCP',
    transport: 'streamable-http',
    url: 'https://example.test/mcp',
    headers: { Authorization: 'Bearer $DSH_SECRET_API_KEY' },
    approved: true,
    createdBy: 'chief',
    createdAt: 1,
    updatedAt: 1,
  }
  state.bots.chief.capabilities = ['authed']
  const v1Entered = Promise.withResolvers()
  const releaseV1 = Promise.withResolvers()
  const workerInLoadSecrets = Promise.withResolvers()
  const releaseWorkerLoadSecrets = Promise.withResolvers()
  let raiseMountBudgetOnLoad = false
  let pauseNextLoadSecrets = false
  let v2MountedAuth = null
  const env = await setup({
    state,
    secret: { name: 'API_KEY', value: 'secret-v1', purpose: '', scope: 'all', requestedBy: null, createdAt: 1, updatedAt: 1 },
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      const origLoadSecrets = rt.loadSecrets
      rt.loadSecrets = async () => {
        await origLoadSecrets()
        if (raiseMountBudgetOnLoad) {
          raiseMountBudgetOnLoad = false
          rt.capabilityEnsureTimeoutMs = 30_000
        }
        if (pauseNextLoadSecrets) {
          pauseNextLoadSecrets = false
          workerInLoadSecrets.resolve()
          await releaseWorkerLoadSecrets.promise
        }
      }
      const chief = testAgent('chief', mounts, skills, {
        awaitMount: async record => {
          const auth = record.config?.headers?.Authorization
          if (auth === 'Bearer secret-v1') {
            v1Entered.resolve()
            await releaseV1.promise
            return
          }
          v2MountedAuth = auth
        },
      })
      const worker = testAgent('worker', mounts, skills)
      rt.resolveAgent = async id => (id === 'chief' ? chief : worker)
    },
  })
  t.after(async () => { releaseV1.resolve(); releaseWorkerLoadSecrets.resolve(); await env.dispose() })
  await env.rt.scheduleCapabilitiesReconcile()

  // Start chief with short prepare timeout (40ms) while keeping per-MCP mount wait long (30s)
  // so chief's timedOut preparation stays active in `preparations` when the secret mutates.
  env.rt.capabilityEnsureTimeoutMs = 40
  raiseMountBudgetOnLoad = true
  const ensure1 = env.rt.ensureCapabilities('chief')
  await withinBudget(v1Entered.promise, 1000, 'chief v1 mount never started')
  await withinBudget(ensure1, 1000, 'chief ensure1 did not time out at 40ms')

  // With unchanged secret, a second ensureCapabilities returns immediately on the timedOut preparation.
  await withinBudget(env.rt.ensureCapabilities('chief'), 1000, 'unchanged secret should skip timedOut preparation')
  assert.equal(v2MountedAuth, null)

  // Pause worker inside async await rt.loadSecrets(), then mutate API_KEY while worker is awaiting.
  pauseNextLoadSecrets = true
  const workerEnsure = env.rt.ensureCapabilities('worker')
  await withinBudget(workerInLoadSecrets.promise, 1000, 'worker never entered gated loadSecrets')

  await env.rt.secretEndpoint('secret-set', { name: 'API_KEY', value: 'secret-v2', purpose: '', scope: 'all' })
  releaseWorkerLoadSecrets.resolve()
  await withinBudget(workerEnsure, 1000, 'worker ensure did not finish')

  // Subsequent ensureCapabilities('chief') must NOT skip on the stale v1 timedOut preparation.
  let ensure2Settled = false
  const ensure2 = env.rt.ensureCapabilities('chief').then(() => { ensure2Settled = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ensure2Settled, false, 'ensureCapabilities must invalidate stale timedOut preparation after secret mutation during async loadSecrets')

  releaseV1.resolve()
  await withinBudget(ensure2, 1000, 'chief did not mount updated v2 secret')
  assert.equal(v2MountedAuth, 'Bearer secret-v2')
  assert.equal(env.rt.capabilityStatusesView().chief.authed.state, 'ready')
})

// 10. P2-2: Invalid/dangling capability state coalesces concurrent prepare() calls single-flight
test('#1406 dangling capability reference coalesces concurrent ensureCapabilities calls onto one preparation', async t => {
  const state = team()
  state.rooms = {}
  state.bots.worker.capabilities = ['dangling-missing']
  let loadSecretsCalls = 0
  const enteredLoad = Promise.withResolvers()
  const releaseLoad = Promise.withResolvers()
  const warnings = []
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.warn = (...args) => warnings.push(format(...args))
      const worker = testAgent('worker', mounts, skills)
      rt.resolveAgent = async () => worker
    },
  })
  t.after(async () => { releaseLoad.resolve(); await env.dispose() })
  await env.rt.scheduleCapabilitiesReconcile()
  const origLoadSecrets = env.rt.loadSecrets
  env.rt.loadSecrets = async () => {
    loadSecretsCalls += 1
    enteredLoad.resolve()
    await releaseLoad.promise
    return origLoadSecrets()
  }

  const p1 = env.rt.ensureCapabilities('worker')
  const p2 = env.rt.ensureCapabilities('worker')
  const p3 = env.rt.ensureCapabilities('worker')
  await withinBudget(enteredLoad.promise, 1000, 'preparation never reached loadSecrets')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(loadSecretsCalls, 1, 'concurrent calls on invalid capability state must coalesce onto one preparation')

  releaseLoad.resolve()
  await withinBudget(Promise.all([p1, p2, p3]), 1000, 'coalesced invalid preparations did not settle')
  assert.equal(loadSecretsCalls, 1, 'coalesced invalid preparations must run loadInputs only once')
  const reconcileWarnings = warnings.filter(line => line.includes('dangling-missing'))
  assert.equal(reconcileWarnings.length, 1, `expected single warning for coalesced invalid state, got: ${JSON.stringify(warnings)}`)
})

// 11. P2-3: usePack() respects stopped guards on dispose and never pollutes loaded packs
test('#1406 usePack returns empty string and leaves loaded packs clean when disposed mid-resolve', async t => {
  const state = team()
  state.rooms = {}
  state.capabilities = {
    items: {
      guide: { name: 'guide', kind: 'skill', description: 'Guide', content: 'Instructions', createdBy: 'chief', createdAt: 1, updatedAt: 1 },
    },
  }
  state.bots.chief.packs = ['guide']
  const enteredResolve = Promise.withResolvers()
  const releaseResolve = Promise.withResolvers()
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      const chief = testAgent('chief', mounts, skills)
      rt.resolveAgent = async () => {
        enteredResolve.resolve()
        await releaseResolve.promise
        return chief
      }
    },
  })
  t.after(async () => { releaseResolve.resolve(); await env.dispose() })

  const pending = env.rt.usePack('chief', 'guide')
  await withinBudget(enteredResolve.promise, 1000, 'usePack never reached resolveAgent')
  await env.ctx.dispose()
  releaseResolve.resolve()
  const result = await withinBudget(pending, 1000, 'usePack hung after plugin disposal')
  assert.equal(result, '')
  assert.equal(env.rt.hasLoadedPacks('chief'), false, 'late resolveAgent after dispose must not pollute loaded packs')
  assert.equal(await env.rt.usePack('chief', 'guide'), '')
  assert.equal(env.rt.hasLoadedPacks('chief'), false)
})

// 12. R2 P1-1(a): Late resolveExternalForBot in mountOne #1 must not overwrite v2 or bypass approved:false
for (const nextState of ['updated-v2', 'unapproved-stdio']) {
  test(`#1406 late mountOne resolveExternalForBot after timeout cannot clobber ${nextState}`, async t => {
    const state = team()
    state.rooms = {}
    state.capabilities = {
      items: {
        companion: { name: 'companion', kind: 'skill', description: 'Companion', content: 'Keep agentMounts populated', createdBy: 'chief', createdAt: 1, updatedAt: 1 },
        ext: {
          ...mcp('ext'),
          args: ['v1'],
          env: { TOKEN: '$DSH_SECRET_API_KEY' },
          approved: true,
          createdBy: 'chief',
          createdAt: 1,
          updatedAt: 1,
        },
      },
    }
    state.bots.chief.capabilities = ['companion', 'ext']
    const resolve1Entered = Promise.withResolvers()
    const releaseResolve1 = Promise.withResolvers()
    let resolveCalls = 0
    const env = await setup({
      state,
      secret: { name: 'API_KEY', value: 'secret-token', purpose: '', scope: 'all', requestedBy: null, createdAt: 1, updatedAt: 1 },
      beforeLoad: ({ ctx, rt, mounts, skills }) => {
        ctx.agents = { get: () => undefined }
        rt.capabilityEnsureTimeoutMs = 40
        rt.resolveExternalForBot = async () => {
          resolveCalls += 1
          if (resolveCalls === 1) {
            resolve1Entered.resolve()
            await releaseResolve1.promise
          }
        }
        const chief = testAgent('chief', mounts, skills)
        rt.resolveAgent = async () => chief
      },
    })
    t.after(async () => { releaseResolve1.resolve(); await env.dispose() })
    await env.rt.scheduleCapabilitiesReconcile()

    // mountOne #1 hangs inside resolveExternalForBot on v1 until the per-MCP timeout fires.
    const firstEnsure = env.rt.ensureCapabilities('chief')
    await withinBudget(resolve1Entered.promise, 1000, 'mountOne #1 never entered resolveExternalForBot')
    await withinBudget(firstEnsure, 1000, 'first ensureCapabilities did not time out promptly')

    env.rt.capabilityEnsureTimeoutMs = 30_000
    if (nextState === 'updated-v2') {
      await env.rt.capabilitySave({
        ...mcp('ext'),
        args: ['v2'],
        env: { TOKEN: '$DSH_SECRET_API_KEY' },
        approved: true,
      }, { ui: true })
    } else {
      await env.rt.capabilitySave({
        ...mcp('ext'),
        command: 'unapproved-cmd',
        args: ['v2'],
        env: { TOKEN: '$DSH_SECRET_API_KEY' },
      }, { botId: 'chief' })
    }
    await withinBudget(env.rt.ensureCapabilities('chief'), 1000, 'second ensureCapabilities did not settle')

    const extMountsBefore = env.mounts.filter(m => m.config?.serverName === 'ext')
    if (nextState === 'updated-v2') {
      assert.equal(extMountsBefore.length, 1)
      assert.deepEqual(extMountsBefore[0].config.args, ['v2'])
      assert.equal(extMountsBefore[0].disposed, false)
      assert.equal(env.rt.capabilityStatusesView().chief.ext.state, 'ready')
    } else {
      assert.equal(extMountsBefore.length, 0)
      assert.equal(env.rt.capabilityStatusesView().chief.ext.state, 'needs-approval')
    }

    // Now let stale mountOne #1 resume from resolveExternalForBot.
    releaseResolve1.resolve()
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))

    const extMountsAfter = env.mounts.filter(m => m.config?.serverName === 'ext')
    if (nextState === 'updated-v2') {
      assert.equal(extMountsAfter.length, 1, 'stale mountOne #1 must not mount v1 after v2 is active')
      assert.deepEqual(extMountsAfter[0].config.args, ['v2'])
      assert.equal(extMountsAfter[0].disposed, false, 'stale mountOne #1 must not dispose active v2 mount')
      assert.equal(env.rt.capabilityStatusesView().chief.ext.state, 'ready')
    } else {
      assert.equal(extMountsAfter.length, 0, 'stale mountOne #1 must not bypass approved:false and mount v1')
      assert.equal(env.rt.capabilityStatusesView().chief.ext.state, 'needs-approval')
    }
  })
}

// 13. R2 P1-1(b): Slow disposeMount(mounted0) during drop() must not overwrite or leak mounted2
test('#1406 slow disposeMount during drop after timeout cannot overwrite or leak newer mounted2', async t => {
  const state = team()
  state.rooms = {}
  state.capabilities = {
    items: {
      companion: { name: 'companion', kind: 'skill', description: 'Companion', content: 'Keep agentMounts populated', createdBy: 'chief', createdAt: 1, updatedAt: 1 },
      swapped: { ...mcp('swapped'), args: ['v0'], approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 },
    },
  }
  state.bots.chief.capabilities = ['companion', 'swapped']
  const dispose0Entered = Promise.withResolvers()
  const releaseDispose0 = Promise.withResolvers()
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      const chief = testAgent('chief', mounts, skills, {
        onDispose: async record => {
          if (record.config?.serverName === 'swapped' && record.config?.args?.[0] === 'v0') {
            dispose0Entered.resolve()
            await releaseDispose0.promise
          }
        },
      })
      rt.resolveAgent = async () => chief
    },
  })
  t.after(async () => { releaseDispose0.resolve(); await env.dispose() })

  // Mount initial v0.
  await withinBudget(env.rt.ensureCapabilities('chief'), 1000, 'initial v0 mount did not finish')
  const v0Mount = env.mounts.find(m => m.config?.serverName === 'swapped' && m.config?.args?.[0] === 'v0')
  assert.ok(v0Mount)
  assert.equal(v0Mount.disposed, false)
  assert.equal(env.rt.capabilityStatusesView().chief.swapped.state, 'ready')

  // Update to v1 with short timeout so mountOne #1 hangs in slow disposeMount(mounted0) and times out.
  env.rt.capabilityEnsureTimeoutMs = 40
  env.rt.state.capabilities.items.swapped = { ...env.rt.state.capabilities.items.swapped, args: ['v1'], updatedAt: 2 }
  const v1Ensure = env.rt.ensureCapabilities('chief')
  await withinBudget(dispose0Entered.promise, 1000, 'mountOne #1 never started disposing v0')
  await withinBudget(v1Ensure, 1000, 'v1 ensureCapabilities did not time out promptly')
  assert.equal(
    env.mounts.filter(m => m.config?.serverName === 'swapped' && m.config?.args?.[0] === 'v1').length,
    0,
    'v1 must not mount while disposeMount(v0) is still pending',
  )

  // Update to v2 and let mountOne #2 mount mounted2 while v0 disposal is still in flight.
  env.rt.capabilityEnsureTimeoutMs = 30_000
  env.rt.state.capabilities.items.swapped = { ...env.rt.state.capabilities.items.swapped, args: ['v2'], updatedAt: 3 }
  await withinBudget(env.rt.ensureCapabilities('chief'), 1000, 'v2 mount did not finish')
  const v2Mount = env.mounts.find(m => m.config?.serverName === 'swapped' && m.config?.args?.[0] === 'v2')
  assert.ok(v2Mount, 'expected v2 mount to be created')
  assert.equal(v2Mount.disposed, false)
  assert.equal(env.rt.capabilityStatusesView().chief.swapped.state, 'ready')

  // Finish slow disposeMount(mounted0): mountOne #1 resumes after await drop(previous) and must bail cleanly.
  releaseDispose0.resolve()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  const swappedArgs = env.mounts
    .filter(m => m.config?.serverName === 'swapped')
    .map(m => m.config?.args?.[0])
  assert.deepEqual(swappedArgs, ['v0', 'v2'], 'stale mountOne #1 must not create or leak a v1 mount over v2')
  assert.equal(v2Mount.disposed, false, 'mounted2 must remain intact and undisposed')
  assert.equal(env.rt.capabilityStatusesView().chief.swapped.state, 'ready')
})

// 14. R2 P1-2: Waiters accounting when startPreparation overwrites a queued preparation
for (const abortTiming of ['after-reattach', 'immediate']) {
  test(`#1406 Waiter 1 still waits and mounts when Waiter 2 replaces queued prep and aborts (${abortTiming})`, async t => {
    const state = startupTeam({ chief: 'slow-a', worker: 'cap-1' })
    state.rooms = {}
    state.capabilities.items['cap-2'] = { ...mcp('cap-2'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 }
    const chiefEntered = Promise.withResolvers()
    const releaseChief = Promise.withResolvers()
    let chief
    let worker
    const env = await setup({
      state,
      beforeLoad: ({ ctx, rt, mounts, skills }) => {
        ctx.agents = { get: () => undefined }
        rt.capabilityEnsureTimeoutMs = 30_000
        rt.capabilityConcurrency = 1
        chief = testAgent('chief', mounts, skills, {
          awaitMount: async () => {
            chiefEntered.resolve()
            await releaseChief.promise
          },
        })
        worker = testAgent('worker', mounts, skills)
        rt.resolveAgent = async id => (id === 'chief' ? chief : worker)
      },
    })
    t.after(async () => { releaseChief.resolve(); await env.dispose() })

    // Chief occupies the single foreground concurrency slot.
    const chiefEnsure = env.rt.ensureCapabilities('chief')
    await withinBudget(chiefEntered.promise, 1000, 'chief never acquired foreground slot')

    // Waiter 1 (no signal) queues prep1 for worker behind chief.
    let waiter1Done = false
    const waiter1 = env.rt.ensureCapabilities('worker').then(() => { waiter1Done = true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(waiter1Done, false, 'Waiter 1 should be queued behind chief')

    // Config changes while worker is queued; Waiter 2 (with signal) starts prep2 overwriting prep1.
    env.rt.state.bots.worker.capabilities = ['cap-1', 'cap-2']
    const ctrl2 = new AbortController()
    let immediateAborted = false
    if (abortTiming === 'immediate') {
      const origAdd = ctrl2.signal.addEventListener.bind(ctrl2.signal)
      ctrl2.signal.addEventListener = (...args) => {
        origAdd(...args)
        if (args[0] === 'abort' && !immediateAborted) {
          immediateAborted = true
          // Abort synchronously right after startPreparation() creates prep2 and registers Waiter 2,
          // before Waiter 1's prep1 continuation has re-attached.
          ctrl2.abort(new Error('Waiter 2 aborted immediately'))
        }
      }
    }
    const waiter2 = created(env)({ agent: worker, signal: ctrl2.signal })
    if (abortTiming === 'after-reattach') {
      await new Promise(resolve => setImmediate(resolve))
      ctrl2.abort(new Error('Waiter 2 aborted after Waiter 1 re-attached'))
    }
    await withinBudget(waiter2, 1000, 'aborted Waiter 2 did not settle promptly')
    if (abortTiming === 'immediate') {
      assert.equal(immediateAborted, true, 'expected Waiter 2 to reach raceWithTimeout and abort immediately')
    }
    await new Promise(resolve => setImmediate(resolve))

    // Waiter 1 must NOT have silently returned with zero capabilities mounted.
    assert.equal(waiter1Done, false, 'Waiter 1 must stay waiting after Waiter 2 aborts')
    assert.equal(env.mounts.filter(m => m.sessionId === 'worker').length, 0)

    // Releasing chief frees the foreground slot so worker mounts both capabilities for Waiter 1.
    releaseChief.resolve()
    await withinBudget(Promise.all([chiefEnsure, waiter1]), 1000, 'Waiter 1 did not complete after chief finished')
    assert.equal(waiter1Done, true)
    assert.equal(env.rt.capabilityStatusesView().worker['cap-1'].state, 'ready')
    assert.equal(env.rt.capabilityStatusesView().worker['cap-2'].state, 'ready')
  })
}

// 15. R2 P2-1: Refreshing preparation.key after loadInputs resets stale timedOut flag
test('#1406 refreshing preparation key after loadInputs resets timedOut so callers await updated mount', async t => {
  const state = startupTeam({ chief: 'cap-1' })
  state.rooms = {}
  state.capabilities.items['cap-2'] = { ...mcp('cap-2'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 }
  const loadPaused = Promise.withResolvers()
  const releaseLoad = Promise.withResolvers()
  const cap2Entered = Promise.withResolvers()
  const releaseCap2 = Promise.withResolvers()
  let pauseNextLoad = false
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      const origLoadSecrets = rt.loadSecrets
      rt.loadSecrets = async () => {
        if (pauseNextLoad) {
          pauseNextLoad = false
          loadPaused.resolve()
          await releaseLoad.promise
        }
        return origLoadSecrets()
      }
      const chief = testAgent('chief', mounts, skills, {
        awaitMount: async record => {
          if (record.config?.serverName === 'cap-2') {
            cap2Entered.resolve()
            await releaseCap2.promise
          }
        },
      })
      rt.resolveAgent = async () => chief
    },
  })
  t.after(async () => { releaseLoad.resolve(); releaseCap2.resolve(); await env.dispose() })
  await env.rt.scheduleCapabilitiesReconcile()

  // Caller 1 times out while loadInputs() is paused on key K1.
  env.rt.capabilityEnsureTimeoutMs = 40
  pauseNextLoad = true
  const caller1 = env.rt.ensureCapabilities('chief')
  await withinBudget(loadPaused.promise, 1000, 'loadInputs never paused')
  await withinBudget(caller1, 1000, 'Caller 1 did not time out while loadInputs paused')

  // Update capabilities so loadInputs() refreshes preparation.key to K2 and starts mounting cap-2.
  env.rt.state.bots.chief.capabilities = ['cap-1', 'cap-2']
  env.rt.capabilityEnsureTimeoutMs = 30_000
  releaseLoad.resolve()
  await withinBudget(cap2Entered.promise, 1000, 'cap-2 mount never started after loadInputs resolved')

  // Caller 2 arrives for K2: it must wait for cap-2 instead of short-circuiting on the old K1 timedOut flag.
  let caller2Done = false
  const caller2 = env.rt.ensureCapabilities('chief').then(() => { caller2Done = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(caller2Done, false, 'Caller 2 must not short-circuit on stale timedOut after key refresh')

  releaseCap2.resolve()
  await withinBudget(caller2, 1000, 'Caller 2 did not finish once cap-2 mounted')
  assert.equal(caller2Done, true)
  assert.equal(env.rt.capabilityStatusesView().chief['cap-2'].state, 'ready')
})

// 16. R2 P2-2: Throwing rt.canUseSecret / rt.secretValue inside secretSnapshotFor degrades cleanly
test('#1406 throwing secret hooks in secretSnapshotFor do not reject prepare and recover cleanly', async t => {
  const state = team()
  state.rooms = {}
  state.capabilities = {
    items: {
      authed: {
        name: 'authed',
        kind: 'mcp',
        description: 'Authed HTTP MCP',
        transport: 'streamable-http',
        url: 'https://example.test/mcp',
        headers: { Authorization: 'Bearer $DSH_SECRET_API_KEY' },
        approved: true,
        createdBy: 'chief',
        createdAt: 1,
        updatedAt: 1,
      },
    },
  }
  state.bots.chief.capabilities = ['authed']
  const env = await setup({
    state,
    secret: { name: 'API_KEY', value: 'good-secret', purpose: '', scope: 'all', requestedBy: null, createdAt: 1, updatedAt: 1 },
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      const chief = testAgent('chief', mounts, skills)
      rt.resolveAgent = async () => chief
    },
  })
  t.after(() => env.dispose())

  const origCanUseSecret = env.rt.canUseSecret
  const origSecretValue = env.rt.secretValue

  env.rt.canUseSecret = () => { throw new Error('secret ACL read failed') }
  await withinBudget(env.rt.ensureCapabilities('chief'), 1000, 'ensureCapabilities should not hang or throw when canUseSecret throws')
  assert.equal(env.rt.capabilityStatusesView().chief.authed.state, 'error')
  assert.match(env.rt.capabilityStatusesView().chief.authed.error, /secret ACL read failed/)

  env.rt.canUseSecret = origCanUseSecret
  env.rt.secretValue = () => { throw new Error('secret store locked') }
  env.rt.secretsChanged()
  await withinBudget(env.rt.ensureCapabilities('chief'), 1000, 'ensureCapabilities should not hang or throw when secretValue throws')
  assert.equal(env.rt.capabilityStatusesView().chief.authed.state, 'error')
  assert.match(env.rt.capabilityStatusesView().chief.authed.error, /secret store locked/)

  env.rt.secretValue = origSecretValue
  env.rt.secretsChanged()
  await withinBudget(env.rt.ensureCapabilities('chief'), 1000, 'ensureCapabilities should recover once secret hooks succeed')
  assert.equal(env.rt.capabilityStatusesView().chief.authed.state, 'ready')
})

// 17. Shared ensureTimeoutMs: retain timedOut preparation and reuse unsettled in-flight mount
//     before agentMounts.set (resolveExternalForBot) without resetting the attempt token.
test('#1406 shared ensureTimeoutMs retains timedOut prep and reuses unsettled resolveExternalForBot attempt', async t => {
  const state = team()
  state.rooms = {}
  state.capabilities = {
    items: {
      ext: {
        ...mcp('ext'),
        args: ['v1'],
        env: { TOKEN: '$DSH_SECRET_API_KEY' },
        approved: true,
        createdBy: 'chief',
        createdAt: 1,
        updatedAt: 1,
      },
    },
  }
  state.bots.chief.capabilities = ['ext']
  const resolveEntered = Promise.withResolvers()
  const releaseResolve = Promise.withResolvers()
  const mountFinished = Promise.withResolvers()
  const warnings = []
  let resolveCalls = 0
  let loadSecretsCalls = 0
  let budgetTimers = 0
  const budget = 40
  const origSetTimeout = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay === budget) budgetTimers += 1
    return origSetTimeout(callback, delay, ...args)
  })
  const env = await setup({
    state,
    secret: { name: 'API_KEY', value: 'secret-v1', purpose: '', scope: 'all', requestedBy: null, createdAt: 1, updatedAt: 1 },
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityEnsureTimeoutMs = budget
      rt.warn = (...args) => warnings.push(format(...args))
      const origLoadSecrets = rt.loadSecrets
      rt.loadSecrets = () => {
        loadSecretsCalls += 1
        return origLoadSecrets()
      }
      rt.resolveExternalForBot = async () => {
        resolveCalls += 1
        resolveEntered.resolve()
        await releaseResolve.promise
      }
      const chief = testAgent('chief', mounts, skills, {
        awaitMount: async () => { mountFinished.resolve() },
      })
      rt.resolveAgent = async () => chief
    },
  })
  t.after(async () => { releaseResolve.resolve(); await env.dispose() })
  await env.rt.scheduleCapabilitiesReconcile()

  // First call times out under the shared ensureTimeoutMs while resolveExternalForBot is still pending.
  const first = env.rt.ensureCapabilities('chief')
  await withinBudget(resolveEntered.promise, 1000, 'resolveExternalForBot never started')
  await withinBudget(first, 1000, 'first ensureCapabilities did not time out')
  // Wait a beat so both prepare() and reconcileAgent() timers have fired under the shared budget.
  await new Promise(resolve => origSetTimeout(resolve, 15))
  assert.equal(resolveCalls, 1)
  assert.equal(warnings.filter(line => line.includes('capability mount for chief did not finish')).length, 1)

  // Unchanged ensureCapabilities must hit the retained timedOut preparation immediately without
  // re-running loadInputs, scheduling another timeout timer, or invalidating the in-flight attempt.
  const loadsBeforeRepeat = loadSecretsCalls
  const timersBeforeRepeat = budgetTimers
  await withinBudget(env.rt.ensureCapabilities('chief'), 1000, 'unchanged ensureCapabilities should return on retained timedOut prep')
  assert.equal(loadSecretsCalls, loadsBeforeRepeat, 'retained timedOut prep must bypass loadInputs')
  assert.equal(budgetTimers, timersBeforeRepeat, 'retained timedOut prep must not schedule another wait timer')
  assert.equal(resolveCalls, 1, 'unchanged ensureCapabilities must not restart resolveExternalForBot')
  assert.equal(warnings.filter(line => line.includes('capability mount for chief did not finish')).length, 1)

  // A global reconcile with unchanged config must also reuse the unsettled in-flight attempt
  // rather than calling beginMountAttempt() and restarting resolveExternalForBot.
  await withinBudget(env.rt.reconcileCapabilities(), 1000, 'reconcile should not block on already-timed-out mount')
  assert.equal(resolveCalls, 1, 'reconcile must reuse in-flight resolveExternalForBot attempt without resetting token')

  // Once the original resolveExternalForBot finishes, the reused attempt must complete instead of being discarded as superseded.
  releaseResolve.resolve()
  await withinBudget(mountFinished.promise, 1000, 'reused mount attempt was invalidated instead of completing')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(env.mounts.filter(m => m.config?.serverName === 'ext').length, 1)
  assert.equal(env.rt.capabilityStatusesView().chief.ext.state, 'ready')

  // After settlement, the retained timedOut entry is cleared so a subsequent call runs loadInputs normally.
  const loadsAfterSettle = loadSecretsCalls
  await withinBudget(env.rt.ensureCapabilities('chief'), 1000, 'post-settlement ensureCapabilities did not finish')
  assert.ok(loadSecretsCalls > loadsAfterSettle, 'retained preparation should be removed once the mount settles')
})

// 18. Shared ensureTimeoutMs: connecting mount retains timedOut prep, keeps agent in reconcileStalled
//     until fiber.await() settles (even across reconciles and metadata-only edits), and clears on settle.
test('#1406 shared ensureTimeoutMs keeps connecting mount in reconcileStalled until settled and clears retained prep', async t => {
  const state = team()
  state.rooms = {}
  state.capabilities = {
    items: {
      slow: { ...mcp('slow'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 },
      'probe-chief': { ...mcp('probe-chief'), env: { PROBE: '$DSH_SECRET_PROBE' }, approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 },
      'probe-worker': { ...mcp('probe-worker'), env: { PROBE: '$DSH_SECRET_PROBE' }, approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 },
    },
  }
  state.bots.chief.capabilities = ['slow', 'probe-chief']
  state.bots.worker.capabilities = ['probe-worker']
  const slowEntered = Promise.withResolvers()
  const releaseSlow = Promise.withResolvers()
  const slowDone = Promise.withResolvers()
  const budget = 40
  const order = []
  let loadSecretsCalls = 0
  let budgetTimers = 0
  const origSetTimeout = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay === budget) budgetTimers += 1
    return origSetTimeout(callback, delay, ...args)
  })
  const env = await setup({
    state,
    secret: { name: 'PROBE', value: 'ok', purpose: '', scope: 'all', requestedBy: null, createdAt: 1, updatedAt: 1 },
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityEnsureTimeoutMs = budget
      rt.capabilityPrepareConcurrency = 1
      const origLoadSecrets = rt.loadSecrets
      rt.loadSecrets = () => {
        loadSecretsCalls += 1
        return origLoadSecrets()
      }
      rt.resolveExternalForBot = async botId => {
        order.push(botId)
      }
      const chief = testAgent('chief', mounts, skills, {
        awaitMount: async record => {
          if (record.config?.serverName === 'slow') {
            slowEntered.resolve()
            await releaseSlow.promise
            slowDone.resolve()
          }
        },
      })
      const worker = testAgent('worker', mounts, skills)
      rt.resolveAgent = async id => (id === 'chief' ? chief : worker)
    },
  })
  t.after(async () => { releaseSlow.resolve(); await env.dispose() })
  await env.rt.scheduleCapabilitiesReconcile()

  // Track chief BEFORE worker in the agents map and let chief's slow MCP time out under shared budget.
  const chiefEnsure = env.rt.ensureCapabilities('chief')
  await withinBudget(slowEntered.promise, 1000, 'slow mount never entered fiber.await')
  await withinBudget(chiefEnsure, 1000, 'chief ensureCapabilities did not time out')
  await new Promise(resolve => origSetTimeout(resolve, 15))
  assert.equal(env.rt.capabilityStatusesView().chief.slow.state, 'connecting')

  await withinBudget(env.rt.ensureCapabilities('worker'), 1000, 'worker ensureCapabilities did not finish')

  // Unchanged ensureCapabilities('chief') short-circuits on the retained timedOut preparation.
  const loadsBefore = loadSecretsCalls
  const timersBefore = budgetTimers
  await withinBudget(env.rt.ensureCapabilities('chief'), 1000, 'repeat ensureCapabilities did not return promptly')
  assert.equal(loadSecretsCalls, loadsBefore, 'retained timedOut prep must skip loadInputs while connecting')
  assert.equal(budgetTimers, timersBefore, 'retained timedOut prep must not schedule another wait timer')

  // With prepareConcurrency=1, stalled chief must stay behind healthy worker across repeated reconciles
  // instead of hitting previous.key === key and prematurely returning 'completed' to clear reconcileStalled.
  for (let round = 1; round <= 2; round += 1) {
    order.length = 0
    await withinBudget(env.rt.reconcileCapabilities(), 1000, `reconcile round ${round} stalled`)
    assert.deepEqual(order, ['worker', 'chief'], `round ${round}: connecting chief must remain in reconcileStalled behind worker`)
  }

  // A metadata-only edit changes the snapshot key while keeping the resolved MCP config key identical;
  // mountOne must still wait on the unsettled connecting mount rather than clearing reconcileStalled.
  env.rt.state.capabilities.items.slow = { ...env.rt.state.capabilities.items.slow, description: 'Updated label', updatedAt: 2 }
  order.length = 0
  await withinBudget(env.rt.reconcileCapabilities(), 1000, 'metadata-only reconcile stalled')
  assert.deepEqual(order, ['worker', 'chief'], 'chief must remain behind worker during metadata-only reconcile')
  order.length = 0
  await withinBudget(env.rt.reconcileCapabilities(), 1000, 'post-metadata reconcile stalled')
  assert.deepEqual(order, ['worker', 'chief'], 'metadata-only edit must not clear reconcileStalled while still connecting')
  assert.equal(env.mounts.filter(m => m.config?.serverName === 'slow').length, 1, 'slow mount must not be duplicated')

  // Once the connecting mount settles, chief leaves reconcileStalled and returns ahead of worker.
  releaseSlow.resolve()
  await withinBudget(slowDone.promise, 1000, 'slow mount did not settle')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(env.rt.capabilityStatusesView().chief.slow.state, 'ready')

  order.length = 0
  await withinBudget(env.rt.reconcileCapabilities(), 1000, 'post-settle reconcile stalled')
  assert.deepEqual(order, ['chief', 'worker'], 'settled chief should leave reconcileStalled and reconcile in normal order')
})

// 19. Shared ensureTimeoutMs: secret/config mutation invalidates retained timedOut preparation
//     without needing to raise ensureTimeoutMs between prepare() and reconcileAgent().
test('#1406 shared ensureTimeoutMs invalidates retained timedOut prep on secret change and cleans up on dispose', async t => {
  const state = team()
  state.rooms = {}
  state.capabilities = {
    items: {
      authed: {
        name: 'authed',
        kind: 'mcp',
        description: 'Authed HTTP MCP',
        transport: 'streamable-http',
        url: 'https://example.test/mcp',
        headers: { Authorization: 'Bearer $DSH_SECRET_API_KEY' },
        approved: true,
        createdBy: 'chief',
        createdAt: 1,
        updatedAt: 1,
      },
      slow: { ...mcp('slow'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 },
    },
  }
  state.bots.chief.capabilities = ['authed']
  state.bots.worker.capabilities = ['slow']
  const v1Entered = Promise.withResolvers()
  const releaseV1 = Promise.withResolvers()
  const workerEntered = Promise.withResolvers()
  const releaseWorker = Promise.withResolvers()
  const budget = 40
  const origSetTimeout = globalThis.setTimeout
  let chief
  let worker
  let loadSecretsCalls = 0
  const env = await setup({
    state,
    secret: { name: 'API_KEY', value: 'secret-v1', purpose: '', scope: 'all', requestedBy: null, createdAt: 1, updatedAt: 1 },
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityEnsureTimeoutMs = budget
      const origLoadSecrets = rt.loadSecrets
      rt.loadSecrets = () => {
        loadSecretsCalls += 1
        return origLoadSecrets()
      }
      chief = testAgent('chief', mounts, skills, {
        awaitMount: async record => {
          if (record.config?.headers?.Authorization === 'Bearer secret-v1') {
            v1Entered.resolve()
            await releaseV1.promise
          }
        },
      })
      worker = testAgent('worker', mounts, skills, {
        awaitMount: async () => {
          workerEntered.resolve()
          await releaseWorker.promise
        },
      })
      rt.resolveAgent = async id => (id === 'chief' ? chief : worker)
    },
  })
  t.after(async () => { releaseV1.resolve(); releaseWorker.resolve(); await env.dispose() })
  await env.rt.scheduleCapabilitiesReconcile()

  // Retain a timedOut preparation on chief under constant shared budget.
  const ensure1 = env.rt.ensureCapabilities('chief')
  await withinBudget(v1Entered.promise, 1000, 'v1 mount never started')
  await withinBudget(ensure1, 1000, 'ensure1 did not time out')
  await new Promise(resolve => origSetTimeout(resolve, 15))

  // Rotate API_KEY to secret-v2 while v1 is still unsettled; ensureCapabilities must replace the retained prep and mount v2.
  await env.rt.secretEndpoint('secret-set', { name: 'API_KEY', value: 'secret-v2', purpose: '', scope: 'all' })
  await withinBudget(env.rt.ensureCapabilities('chief'), 1000, 'updated secret v2 did not mount')
  const authedMounts = env.mounts.filter(m => m.config?.serverName === 'authed')
  assert.equal(authedMounts.at(-1)?.config?.headers?.Authorization, 'Bearer secret-v2')
  assert.equal(authedMounts[0].disposed, true)
  assert.equal(env.rt.capabilityStatusesView().chief.authed.state, 'ready')

  // Retain a timedOut preparation on worker, then dispose the session and verify cleanup on re-track.
  const workerEnsure = env.rt.ensureCapabilities('worker')
  await withinBudget(workerEntered.promise, 1000, 'worker mount never started')
  await withinBudget(workerEnsure, 1000, 'worker ensure did not time out')
  await new Promise(resolve => origSetTimeout(resolve, 15))

  worker.ctx.dispose()
  releaseWorker.resolve()
  const loadsBeforeRetrack = loadSecretsCalls
  await withinBudget(env.rt.ensureCapabilities('worker'), 1000, 're-tracked worker did not mount after dispose')
  assert.ok(loadSecretsCalls > loadsBeforeRetrack, 'disposing session must clear retained timedOut preparation')
  assert.equal(env.rt.capabilityStatusesView().worker.slow.state, 'ready')
})

// 20. Replaced preparation after reconcileOne: prior waiter re-binds to prep2 instead of returning early
test('#1406 waiter re-binds to replacement preparation when replaced during reconcileOne', async t => {
  const state = startupTeam({ chief: 'cap-1' })
  state.rooms = {}
  state.capabilities.items['cap-2'] = { ...mcp('cap-2'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 }
  const cap1Entered = Promise.withResolvers()
  const releaseCap1 = Promise.withResolvers()
  const cap2Entered = Promise.withResolvers()
  const releaseCap2 = Promise.withResolvers()
  const secondLoadDone = Promise.withResolvers()
  let loadSecretsCalls = 0
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityEnsureTimeoutMs = 5_000
      const origLoadSecrets = rt.loadSecrets
      rt.loadSecrets = async () => {
        const result = await origLoadSecrets()
        loadSecretsCalls += 1
        if (loadSecretsCalls >= 2) secondLoadDone.resolve()
        return result
      }
      const chief = testAgent('chief', mounts, skills, {
        awaitMount: async record => {
          if (record.config?.serverName === 'cap-1') {
            cap1Entered.resolve()
            await releaseCap1.promise
          } else if (record.config?.serverName === 'cap-2') {
            cap2Entered.resolve()
            await releaseCap2.promise
          }
        },
      })
      rt.resolveAgent = async () => chief
    },
  })
  t.after(async () => { releaseCap1.resolve(); releaseCap2.resolve(); await env.dispose() })
  await env.rt.scheduleCapabilitiesReconcile()
  loadSecretsCalls = 0

  // Waiter A starts prep1 and pauses inside reconcileOne(chief) while mounting cap-1.
  let waiterADone = false
  const waiterA = env.rt.ensureCapabilities('chief').then(() => { waiterADone = true })
  await withinBudget(cap1Entered.promise, 1000, 'cap-1 mount never started')

  // Attach cap-2 mid-reconcile and start Waiter B, replacing prep1 with prep2.
  env.rt.state.bots.chief.capabilities = ['cap-1', 'cap-2']
  let waiterBDone = false
  const waiterB = env.rt.ensureCapabilities('chief').then(() => { waiterBDone = true })
  await withinBudget(secondLoadDone.promise, 1000, 'prep2 never finished loadInputs')

  // Complete cap-1 so prep1's reconcileOne returns 'completed' while cap-2 is still mounting.
  releaseCap1.resolve()
  await withinBudget(cap2Entered.promise, 1000, 'cap-2 mount never started')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(waiterADone, false, 'Waiter A must re-bind to prep2 instead of returning before cap-2 finishes')
  assert.equal(waiterBDone, false, 'Waiter B must wait for cap-2')

  releaseCap2.resolve()
  await withinBudget(Promise.all([waiterA, waiterB]), 1000, 'Waiters did not finish after cap-2 mounted')
  assert.equal(env.rt.capabilityStatusesView().chief['cap-1'].state, 'ready')
  assert.equal(env.rt.capabilityStatusesView().chief['cap-2'].state, 'ready')
})

// 21. Timed-out queued foreground waiters spill into bounded backgroundLimiter without blocking foreground
test('#1406 timeout burst of queued waiters is bounded by backgroundLimiter without blocking foreground', async t => {
  const queuedIds = ['q-1', 'q-2', 'q-3', 'q-4', 'q-5', 'q-6']
  const assignments = {
    'fg-1': 'fg-mcp-1',
    'fg-2': 'fg-mcp-2',
    healthy: 'healthy-mcp',
    ...Object.fromEntries(queuedIds.map(id => [id, `mcp-${id}`])),
  }
  const state = startupTeam(assignments)
  state.rooms = {}
  const budget = 25_419
  const deadlines = []
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay !== budget) return origSetTimeout(callback, delay, ...args)
    const token = { cleared: false }
    deadlines.push({ token, fire: () => { if (!token.cleared) callback(...args) } })
    return token
  })
  t.mock.method(globalThis, 'clearTimeout', token => {
    if (token && typeof token === 'object' && 'cleared' in token) {
      token.cleared = true
      return
    }
    return origClearTimeout(token)
  })
  const fgStarted = new Set()
  const bothFgEntered = Promise.withResolvers()
  const releaseFg = Promise.withResolvers()
  const bgStarted = new Set()
  const bgGates = Object.fromEntries(queuedIds.map(id => [id, Promise.withResolvers()]))
  const bgCountWaiters = []
  const waitForBgStarted = count => {
    if (bgStarted.size >= count) return Promise.resolve()
    const deferred = Promise.withResolvers()
    bgCountWaiters.push({ count, resolve: deferred.resolve })
    return deferred.promise
  }
  let activeBg = 0
  let maxActiveBg = 0
  let bgFinished = 0
  const allBgFinished = Promise.withResolvers()
  const agents = new Map()
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityEnsureTimeoutMs = budget
      rt.capabilityPrepareConcurrency = 2
      rt.capabilityStartupConcurrency = 2
      const make = id => {
        if (id.startsWith('fg-')) {
          return testAgent(id, mounts, skills, {
            awaitMount: async () => {
              fgStarted.add(id)
              if (fgStarted.size === 2) bothFgEntered.resolve()
              await releaseFg.promise
            },
          })
        }
        if (id.startsWith('q-')) {
          return testAgent(id, mounts, skills, {
            awaitMount: async () => {
              activeBg += 1
              if (activeBg > maxActiveBg) maxActiveBg = activeBg
              bgStarted.add(id)
              for (const waiter of bgCountWaiters) {
                if (bgStarted.size >= waiter.count) waiter.resolve()
              }
              await bgGates[id].promise
              activeBg -= 1
              bgFinished += 1
              if (bgFinished === queuedIds.length) allBgFinished.resolve()
            },
          })
        }
        return testAgent(id, mounts, skills)
      }
      rt.resolveAgent = async id => {
        if (!agents.has(id)) agents.set(id, make(id))
        return agents.get(id)
      }
    },
  })
  t.after(async () => {
    releaseFg.resolve()
    for (const gate of Object.values(bgGates)) gate.resolve()
    await env.dispose()
  })

  // Occupy both foreground slots with fg-1 and fg-2.
  const fgEnsures = Promise.all([env.rt.ensureCapabilities('fg-1'), env.rt.ensureCapabilities('fg-2')])
  await withinBudget(bothFgEntered.promise, 1000, 'foreground blockers did not start')

  // Queue 6 waiters behind fg-1 and fg-2, plus an extra abortable waiter on q-1.
  const q1Ctrl = new AbortController()
  const queuedEnsures = Promise.all(queuedIds.map(id => env.rt.ensureCapabilities(id)))
  await new Promise(resolve => setImmediate(resolve))
  const q1ExtraWaiter = created(env)({ agent: agents.get('q-1'), signal: q1Ctrl.signal })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bgStarted.size, 0, 'queued waiters must stay waiting behind foreground slots')

  // Fire all current shared-budget timers (except the extra q-1 waiter timer) simultaneously.
  assert.equal(deadlines.length, 11, 'expected 2 fg prepare, 2 fg mount, 6 queued prepare, and 1 extra waiter timer')
  const extraWaiterDeadline = deadlines.at(-1)
  for (const d of deadlines) {
    if (d !== extraWaiterDeadline) d.fire()
  }
  await withinBudget(Promise.all([fgEnsures, queuedEnsures]), 1000, 'timed-out waiters did not return')

  // Only startupConcurrency (2) timed-out queued waiters may run in the background at once.
  await withinBudget(waitForBgStarted(2), 1000, 'first 2 timed-out waiters did not enter backgroundLimiter')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bgStarted.size, 2, `expected at most 2 queued waiters active in backgroundLimiter, got ${bgStarted.size}`)
  assert.equal(maxActiveBg, 2)

  // Aborting a late second foreground waiter on q-1 must NOT release q-1's backgroundLimiter slot early.
  q1Ctrl.abort(new Error('late waiter aborted'))
  await withinBudget(q1ExtraWaiter, 1000, 'aborted extra q-1 waiter did not settle')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bgStarted.size, 2, 'aborting extra foreground waiter must not bypass backgroundLimiter')
  assert.equal(maxActiveBg, 2)

  // A healthy foreground caller must proceed immediately even while backgroundLimiter is saturated.
  await withinBudget(env.rt.ensureCapabilities('healthy'), 1000, 'healthy foreground caller was blocked by backgroundLimiter')
  assert.equal(env.rt.capabilityStatusesView().healthy['healthy-mcp'].state, 'ready')
  assert.equal(bgStarted.size, 2)

  // A repeat unchanged ensureCapabilities for a waiter already started in backgroundLimiter must
  // return immediately on its timedOut preparation without bypassing backgroundLimiter.
  await withinBudget(env.rt.ensureCapabilities('q-1'), 1000, 'repeat call for started background waiter did not return immediately')
  assert.equal(bgStarted.size, 2)

  // Drain the remaining background waiters in waves and verify peak concurrency never exceeds 2.
  const releaseActive = () => {
    for (const id of bgStarted) bgGates[id].resolve()
  }
  releaseActive()
  await withinBudget(waitForBgStarted(4), 1000, 'second wave did not enter backgroundLimiter')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(maxActiveBg, 2)

  releaseActive()
  await withinBudget(waitForBgStarted(6), 1000, 'third wave did not enter backgroundLimiter')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(maxActiveBg, 2)

  releaseActive()
  await withinBudget(allBgFinished.promise, 1000, 'background waiters did not finish')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(maxActiveBg, 2)
  const statuses = env.rt.capabilityStatusesView()
  for (const id of queuedIds) {
    assert.equal(statuses[id][`mcp-${id}`]?.state, 'ready', `${id} did not reach ready`)
  }
})

// 22. Shared ensureTimeoutMs: retained timedOut prep clears when a timed-out background mount settles with error
test('#1406 retained timedOut prep clears after late background mount failure so the next call retries', async t => {
  const state = startupTeam({ chief: 'flaky' })
  state.rooms = {}
  const attempt1Entered = Promise.withResolvers()
  const releaseAttempt1 = Promise.withResolvers()
  const attempt1Failed = Promise.withResolvers()
  const budget = 40
  const origSetTimeout = globalThis.setTimeout
  let attempts = 0
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityEnsureTimeoutMs = budget
      rt.warn = () => {}
      const chief = testAgent('chief', mounts, skills, {
        awaitMount: async () => {
          attempts += 1
          if (attempts === 1) {
            attempt1Entered.resolve()
            await releaseAttempt1.promise
            attempt1Failed.resolve()
            throw new Error('late handshake failure')
          }
        },
      })
      rt.resolveAgent = async () => chief
    },
  })
  t.after(async () => { releaseAttempt1.resolve(); await env.dispose() })

  const first = env.rt.ensureCapabilities('chief')
  await withinBudget(attempt1Entered.promise, 1000, 'attempt 1 never started')
  await withinBudget(first, 1000, 'attempt 1 did not time out')
  await new Promise(resolve => origSetTimeout(resolve, 15))
  assert.equal(attempts, 1)

  releaseAttempt1.resolve()
  await withinBudget(attempt1Failed.promise, 1000, 'attempt 1 did not settle')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(env.rt.capabilityStatusesView().chief.flaky.state, 'error')

  await withinBudget(env.rt.ensureCapabilities('chief'), 1000, 'retry after late failure did not finish')
  assert.equal(attempts, 2, 'retained timedOut prep must be cleared after failure so callers can retry')
  assert.equal(env.rt.capabilityStatusesView().chief.flaky.state, 'ready')
})

// 23. Review P1: hung MCP A must not block sibling MCP B retry via ensureCapabilities
test('#1406 hung MCP A does not block sibling MCP B retry and still fast-returns once settled', async t => {
  const state = startupTeam({
    chief: ['hung-a', 'flaky-b'],
    worker: ['hung-a', 'late-b'],
  })
  state.rooms = {}
  const chiefAEntered = Promise.withResolvers()
  const releaseChiefA = Promise.withResolvers()
  const workerAEntered = Promise.withResolvers()
  const releaseWorkerA = Promise.withResolvers()
  const workerBEntered = Promise.withResolvers()
  const releaseWorkerB = Promise.withResolvers()
  const workerBFailed = Promise.withResolvers()
  const budget = 40
  const origSetTimeout = globalThis.setTimeout
  let chiefAAttempts = 0
  let chiefBAttempts = 0
  let workerAAttempts = 0
  let workerBAttempts = 0
  let loadSecretsCalls = 0
  let budgetTimers = 0
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay === budget) budgetTimers += 1
    return origSetTimeout(callback, delay, ...args)
  })
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityEnsureTimeoutMs = budget
      rt.warn = () => {}
      const origLoadSecrets = rt.loadSecrets
      rt.loadSecrets = () => {
        loadSecretsCalls += 1
        return origLoadSecrets()
      }
      const chief = testAgent('chief', mounts, skills, {
        awaitMount: async record => {
          const name = record.config?.serverName
          if (name === 'hung-a') {
            chiefAAttempts += 1
            chiefAEntered.resolve()
            await releaseChiefA.promise
          } else if (name === 'flaky-b') {
            chiefBAttempts += 1
            if (chiefBAttempts === 1) throw new Error('transient handshake failure')
          }
        },
      })
      const worker = testAgent('worker', mounts, skills, {
        awaitMount: async record => {
          const name = record.config?.serverName
          if (name === 'hung-a') {
            workerAAttempts += 1
            workerAEntered.resolve()
            await releaseWorkerA.promise
          } else if (name === 'late-b') {
            workerBAttempts += 1
            if (workerBAttempts === 1) {
              workerBEntered.resolve()
              await releaseWorkerB.promise
              workerBFailed.resolve()
              throw new Error('late transient handshake failure')
            }
          }
        },
      })
      rt.resolveAgent = async id => (id === 'chief' ? chief : worker)
    },
  })
  t.after(async () => {
    releaseChiefA.resolve()
    releaseWorkerA.resolve()
    releaseWorkerB.resolve()
    await env.dispose()
  })
  await env.rt.scheduleCapabilitiesReconcile()

  // Sub-case A: flaky-b fails transiently while hung-a stays connecting and times out.
  const firstChief = env.rt.ensureCapabilities('chief')
  await withinBudget(chiefAEntered.promise, 1000, 'chief hung-a never started')
  await withinBudget(firstChief, 1000, 'first chief ensureCapabilities did not time out')
  await new Promise(resolve => origSetTimeout(resolve, 15))
  assert.equal(chiefAAttempts, 1)
  assert.equal(chiefBAttempts, 1)
  assert.equal(env.rt.capabilityStatusesView().chief['hung-a'].state, 'connecting')
  assert.equal(env.rt.capabilityStatusesView().chief['flaky-b'].state, 'error')

  // Next ensureCapabilities must retry flaky-b without waiting on a manual global reconcile().
  env.rt.capabilityEnsureTimeoutMs = 5_000
  const retryStartedAt = Date.now()
  await withinBudget(env.rt.ensureCapabilities('chief'), 1000, 'retry ensureCapabilities blocked on hung-a')
  assert.ok(Date.now() - retryStartedAt < 500, 'retrying flaky-b must skip already-timed-out hung-a')
  assert.equal(chiefAAttempts, 1, 'hung-a must not be duplicated when retrying flaky-b')
  assert.equal(chiefBAttempts, 2, 'flaky-b must be retried despite hung-a remaining in-flight')
  assert.equal(env.rt.capabilityStatusesView().chief['flaky-b'].state, 'ready')
  assert.equal(env.rt.capabilityStatusesView().chief['hung-a'].state, 'connecting')

  // Once flaky-b is ready and only hung-a remains connecting, unchanged ensureCapabilities must fast-return.
  env.rt.capabilityEnsureTimeoutMs = budget
  const chiefLoadsBefore = loadSecretsCalls
  const chiefTimersBefore = budgetTimers
  await withinBudget(env.rt.ensureCapabilities('chief'), 1000, 'settled chief ensureCapabilities did not fast-return')
  assert.equal(loadSecretsCalls, chiefLoadsBefore, 'fast-return must skip loadInputs when all siblings are settled')
  assert.equal(budgetTimers, chiefTimersBefore, 'fast-return must not schedule another wait timer')
  assert.equal(chiefAAttempts, 1)
  assert.equal(chiefBAttempts, 2)

  // Sub-case B: both time out and retain prep, then late-b fails asynchronously while hung-a stays connecting.
  const firstWorker = env.rt.ensureCapabilities('worker')
  await withinBudget(Promise.all([workerAEntered.promise, workerBEntered.promise]), 1000, 'worker mounts never started')
  await withinBudget(firstWorker, 1000, 'first worker ensureCapabilities did not time out')
  await new Promise(resolve => origSetTimeout(resolve, 15))
  const workerLoadsBefore = loadSecretsCalls
  await withinBudget(env.rt.ensureCapabilities('worker'), 1000, 'retained worker prep should fast-return while both connecting')
  assert.equal(loadSecretsCalls, workerLoadsBefore)

  releaseWorkerB.resolve()
  await withinBudget(workerBFailed.promise, 1000, 'late-b did not fail')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(env.rt.capabilityStatusesView().worker['late-b'].state, 'error')

  await withinBudget(env.rt.ensureCapabilities('worker'), 1000, 'worker retry ensureCapabilities did not finish')
  assert.equal(workerAAttempts, 1, 'worker hung-a must not be duplicated')
  assert.equal(workerBAttempts, 2, 'late-b must be retried after late failure while hung-a stays connecting')
  assert.equal(env.rt.capabilityStatusesView().worker['late-b'].state, 'ready')
  assert.equal(env.rt.capabilityStatusesView().worker['hung-a'].state, 'connecting')

  const workerLoadsAfter = loadSecretsCalls
  const workerTimersAfter = budgetTimers
  await withinBudget(env.rt.ensureCapabilities('worker'), 1000, 'worker should fast-return once late-b recovers')
  assert.equal(loadSecretsCalls, workerLoadsAfter)
  assert.equal(budgetTimers, workerTimersAfter)
})

// 24. Review P2: backgroundLimiter keeps slot held after timeout until in-flight handshake settles or disposes
test('#1406 backgroundLimiter holds slot after reconcileOne timeout until handshake settles or disposes', async t => {
  const state = startupTeam({
    'fg-1': 'mcp-fg',
    'q-1': 'mcp-q1',
    'q-2': 'mcp-q2',
    'q-3': 'mcp-q3',
    healthy: 'mcp-healthy',
  })
  state.rooms = {}
  const budget = 25_421
  const deadlines = []
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay !== budget) return origSetTimeout(callback, delay, ...args)
    const token = { cleared: false }
    deadlines.push({ token, fire: () => { if (!token.cleared) callback(...args) } })
    return token
  })
  t.mock.method(globalThis, 'clearTimeout', token => {
    if (token && typeof token === 'object' && 'cleared' in token) {
      token.cleared = true
      return
    }
    return origClearTimeout(token)
  })
  const fgEntered = Promise.withResolvers()
  const releaseFg = Promise.withResolvers()
  const bgStarted = new Set()
  const bgEntered = {
    'q-1': Promise.withResolvers(),
    'q-2': Promise.withResolvers(),
    'q-3': Promise.withResolvers(),
  }
  const bgRelease = {
    'q-1': Promise.withResolvers(),
    'q-2': Promise.withResolvers(),
    'q-3': Promise.withResolvers(),
  }
  const agents = new Map()
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityEnsureTimeoutMs = budget
      rt.capabilityPrepareConcurrency = 1
      rt.capabilityStartupConcurrency = 1
      rt.warn = () => {}
      const make = id => {
        if (id === 'fg-1') {
          return testAgent(id, mounts, skills, {
            awaitMount: async () => {
              fgEntered.resolve()
              await releaseFg.promise
            },
          })
        }
        if (id.startsWith('q-')) {
          return testAgent(id, mounts, skills, {
            awaitMount: async () => {
              bgStarted.add(id)
              bgEntered[id].resolve()
              await bgRelease[id].promise
            },
          })
        }
        return testAgent(id, mounts, skills)
      }
      rt.resolveAgent = async id => {
        if (!agents.has(id)) agents.set(id, make(id))
        return agents.get(id)
      }
    },
  })
  t.after(async () => {
    releaseFg.resolve()
    for (const gate of Object.values(bgRelease)) gate.resolve()
    await env.dispose()
  })

  const fgEnsure = env.rt.ensureCapabilities('fg-1')
  await withinBudget(fgEntered.promise, 1000, 'fg-1 did not occupy foreground slot')
  const queuedEnsures = Promise.all(['q-1', 'q-2', 'q-3'].map(id => env.rt.ensureCapabilities(id)))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bgStarted.size, 0)

  // Time out fg-1 and all 3 queued waiters so q-1 takes the sole backgroundLimiter slot.
  const initialDeadlines = deadlines.slice()
  for (const d of initialDeadlines) d.fire()
  await withinBudget(Promise.all([fgEnsure, queuedEnsures]), 1000, 'queued waiters did not time out')
  await withinBudget(bgEntered['q-1'].promise, 1000, 'q-1 did not start in backgroundLimiter')
  assert.deepEqual([...bgStarted], ['q-1'])

  // Fire q-1's per-MCP mount timeout WITHOUT resolving q-1's handshake.
  const pendingQ1Timers = deadlines.filter(d => !d.token.cleared)
  assert.ok(pendingQ1Timers.length >= 1, 'expected an active timeout timer for q-1 background mount')
  for (const d of pendingQ1Timers) d.fire()
  await new Promise(resolve => origSetTimeout(resolve, 25))
  assert.deepEqual([...bgStarted], ['q-1'], 'q-2 must NOT start while q-1 timed-out handshake is still unsettled')

  // Foreground healthy caller still proceeds immediately while backgroundLimiter is held by q-1.
  await withinBudget(env.rt.ensureCapabilities('healthy'), 1000, 'healthy foreground caller was blocked')
  assert.equal(env.rt.capabilityStatusesView().healthy['mcp-healthy'].state, 'ready')
  assert.deepEqual([...bgStarted], ['q-1'])

  // Resolving q-1's handshake releases the background slot so q-2 starts.
  bgRelease['q-1'].resolve()
  await withinBudget(bgEntered['q-2'].promise, 1000, 'q-2 did not start after q-1 handshake settled')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(env.rt.capabilityStatusesView()['q-1']['mcp-q1'].state, 'ready')
  assert.deepEqual([...bgStarted], ['q-1', 'q-2'])

  // Fire q-2's mount timeout WITHOUT resolving q-2, then verify disposal releases the held slot for q-3.
  for (const d of deadlines.filter(d => !d.token.cleared)) d.fire()
  await new Promise(resolve => origSetTimeout(resolve, 25))
  assert.deepEqual([...bgStarted], ['q-1', 'q-2'], 'q-3 must wait while q-2 handshake is still unsettled')

  agents.get('q-2').ctx.dispose()
  await withinBudget(bgEntered['q-3'].promise, 1000, 'disposing q-2 did not release backgroundLimiter slot for q-3')
  bgRelease['q-3'].resolve()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(env.rt.capabilityStatusesView()['q-3']['mcp-q3'].state, 'ready')
})

// 25. Review P2: structurally identical reloaded config object must not discard reused resolveExternalForBot attempt
test('#1406 state reload with equivalent config object preserves reused resolveExternalForBot attempt', async t => {
  const state = team()
  state.rooms = {}
  state.capabilities = {
    items: {
      ext: {
        ...mcp('ext'),
        args: ['v1'],
        env: { A: '1', TOKEN: '$DSH_SECRET_API_KEY' },
        approved: true,
        createdBy: 'chief',
        createdAt: 1,
        updatedAt: 1,
      },
    },
  }
  state.bots.chief.capabilities = ['ext']
  const resolveEntered = Promise.withResolvers()
  const releaseResolve = Promise.withResolvers()
  const mountFinished = Promise.withResolvers()
  const budget = 40
  const origSetTimeout = globalThis.setTimeout
  let resolveCalls = 0
  const env = await setup({
    state,
    secret: { name: 'API_KEY', value: 'secret-v1', purpose: '', scope: 'all', requestedBy: null, createdAt: 1, updatedAt: 1 },
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityEnsureTimeoutMs = budget
      rt.warn = () => {}
      rt.resolveExternalForBot = async () => {
        resolveCalls += 1
        resolveEntered.resolve()
        await releaseResolve.promise
      }
      const chief = testAgent('chief', mounts, skills, {
        awaitMount: async () => { mountFinished.resolve() },
      })
      rt.resolveAgent = async () => chief
    },
  })
  t.after(async () => { releaseResolve.resolve(); await env.dispose() })
  await env.rt.scheduleCapabilitiesReconcile()

  const first = env.rt.ensureCapabilities('chief')
  await withinBudget(resolveEntered.promise, 1000, 'resolveExternalForBot never started')
  await withinBudget(first, 1000, 'first ensureCapabilities did not time out')
  await new Promise(resolve => origSetTimeout(resolve, 15))
  assert.equal(resolveCalls, 1)

  // Replace state objects with structurally identical fresh clones (exact key order, as store.js adopt() does).
  const origExt = env.rt.state.capabilities.items.ext
  const origBot = env.rt.state.bots.chief
  env.rt.state.capabilities.items = { ext: JSON.parse(JSON.stringify(origExt)) }
  env.rt.state.bots = { ...env.rt.state.bots, chief: JSON.parse(JSON.stringify(origBot)) }
  assert.notEqual(env.rt.state.capabilities.items.ext, origExt)
  assert.notEqual(env.rt.state.bots.chief, origBot)

  // Reconcile and repeat ensureCapabilities reuse the in-flight attempt instead of starting a second one.
  await withinBudget(env.rt.reconcileCapabilities(), 1000, 'reconcile did not reuse equivalent config attempt')
  await withinBudget(env.rt.ensureCapabilities('chief'), 1000, 'ensureCapabilities did not reuse equivalent config attempt')
  assert.equal(resolveCalls, 1)

  // Resuming the reused attempt must still mount and publish ready status instead of discarding on `!==`.
  releaseResolve.resolve()
  await withinBudget(mountFinished.promise, 1000, 'reused attempt was discarded after structurally identical state reload')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(env.mounts.filter(m => m.config?.serverName === 'ext').length, 1)
  assert.equal(env.rt.capabilityStatusesView().chief.ext.state, 'ready')

  // Also verify reordered nested keys + external secret population without secretRevision bump reuse cleanly.
  const resolve2Entered = Promise.withResolvers()
  const releaseResolve2 = Promise.withResolvers()
  const mount2Finished = Promise.withResolvers()
  let extSecretValue
  const origSecretValue = env.rt.secretValue
  env.rt.secretValue = name => (name === 'EXT_KEY' ? extSecretValue : origSecretValue(name))
  const origCanUseSecret = env.rt.canUseSecret
  env.rt.canUseSecret = (name, botId) => (name === 'EXT_KEY' ? true : origCanUseSecret(name, botId))
  let workerResolveCalls = 0
  env.rt.resolveExternalForBot = async botId => {
    if (botId !== 'worker') return
    workerResolveCalls += 1
    resolve2Entered.resolve()
    await releaseResolve2.promise
    extSecretValue = 'fetched-value'
  }
  const worker = testAgent('worker', env.mounts, env.skills, {
    awaitMount: async () => { mount2Finished.resolve() },
  })
  const origResolveAgent = env.rt.resolveAgent
  env.rt.resolveAgent = async id => (id === 'worker' ? worker : origResolveAgent(id))
  t.after(() => releaseResolve2.resolve())
  env.rt.state.capabilities.items.ext2 = {
    ...mcp('ext2'),
    env: { A: '1', TOKEN: '$DSH_SECRET_EXT_KEY' },
    approved: true,
    createdBy: 'worker',
    createdAt: 1,
    updatedAt: 1,
  }
  env.rt.state.bots.worker.capabilities = ['ext2']
  const workerFirst = env.rt.ensureCapabilities('worker')
  await withinBudget(resolve2Entered.promise, 1000, 'worker resolveExternalForBot never started')
  await withinBudget(workerFirst, 1000, 'worker first ensureCapabilities did not time out')
  await new Promise(resolve => origSetTimeout(resolve, 15))
  const clonedExt2 = JSON.parse(JSON.stringify(env.rt.state.capabilities.items.ext2))
  clonedExt2.env = { TOKEN: '$DSH_SECRET_EXT_KEY', A: '1' }
  env.rt.state.capabilities.items.ext2 = clonedExt2
  await withinBudget(env.rt.reconcileCapabilities(), 1000, 'reconcile did not reuse reordered-key config attempt')
  assert.equal(workerResolveCalls, 1)
  releaseResolve2.resolve()
  await withinBudget(mount2Finished.promise, 1000, 'reused attempt was discarded after reordered-key reload + secret fetch')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(env.mounts.filter(m => m.config?.serverName === 'ext2').at(-1)?.config?.env?.TOKEN, 'fetched-value')
  assert.equal(env.rt.capabilityStatusesView().worker.ext2.state, 'ready')
})

// 26. Review P2: disposed/archived/pruned worker must not start resolveExternalForBot for subsequent MCPs
test('#1406 disposed archived or pruned session worker does not start resolveExternalForBot for next MCP', async t => {
  const state = team()
  state.rooms = {}
  state.capabilities = {
    items: {
      'hang-a': { ...mcp('hang-a'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 },
      'next-b': { ...mcp('next-b'), env: { TOKEN: '$DSH_SECRET_API_KEY' }, approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 },
    },
  }
  state.bots.chief.capabilities = ['hang-a', 'next-b']
  state.bots.worker.capabilities = ['hang-a', 'next-b']
  state.bots.helper.capabilities = ['hang-a', 'next-b']
  const entered = { chief: Promise.withResolvers(), worker: Promise.withResolvers(), helper: Promise.withResolvers() }
  const release = { chief: Promise.withResolvers(), worker: Promise.withResolvers(), helper: Promise.withResolvers() }
  const budget = 40
  const origSetTimeout = globalThis.setTimeout
  const resolveCalls = []
  let chiefFast = false
  let agents
  const env = await setup({
    state,
    secret: { name: 'API_KEY', value: 'secret-v1', purpose: '', scope: 'all', requestedBy: null, createdAt: 1, updatedAt: 1 },
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityMountConcurrency = 1
      rt.capabilityEnsureTimeoutMs = budget
      rt.warn = () => {}
      rt.resolveExternalForBot = async botId => {
        resolveCalls.push(botId)
      }
      const make = id => testAgent(id, mounts, skills, {
        awaitMount: async record => {
          if (record.config?.serverName === 'hang-a') {
            if (id === 'chief' && chiefFast) return
            entered[id].resolve()
            await release[id].promise
          }
        },
      })
      agents = { chief: make('chief'), worker: make('worker'), helper: make('helper') }
      rt.resolveAgent = async id => agents[id]
    },
  })
  t.after(async () => {
    for (const gate of Object.values(release)) gate.resolve()
    await env.dispose()
  })
  await env.rt.scheduleCapabilitiesReconcile()

  // Start all 3 sessions; each blocks on hang-a with mountConcurrency=1 so next-b is still queued.
  const chiefEnsure = env.rt.ensureCapabilities('chief')
  const workerEnsure = env.rt.ensureCapabilities('worker')
  const helperEnsure = env.rt.ensureCapabilities('helper')
  await withinBudget(Promise.all([entered.chief.promise, entered.worker.promise, entered.helper.promise]), 1000, 'hang-a never started')
  assert.deepEqual(resolveCalls, [])

  // 1) Dispose chief, 2) detach next-b from worker, 3) archive helper.
  agents.chief.ctx.dispose()
  env.rt.state.bots.worker.capabilities = ['hang-a']
  const workerPruneEnsure = env.rt.ensureCapabilities('worker')
  env.ctx.emit('workspace/session-archived', { sessionId: 'helper' })

  await withinBudget(Promise.all([chiefEnsure, workerEnsure, workerPruneEnsure, helperEnsure]), 1000, 'ensureCapabilities did not settle')
  await new Promise(resolve => origSetTimeout(resolve, budget * 2))
  for (const gate of Object.values(release)) gate.resolve()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  assert.deepEqual(resolveCalls, [], 'disposed, archived, or pruned workers must not call resolveExternalForBot for queued next-b')
  assert.equal(env.mounts.filter(m => m.config?.serverName === 'next-b').length, 0)
  assert.equal(env.rt.capabilityStatusesView().chief['next-b'], undefined)
  assert.equal(env.rt.capabilityStatusesView().helper['next-b'], undefined)

  // Re-tracking chief later mounts both cleanly with no poisoned inflightMounts entry.
  chiefFast = true
  await withinBudget(env.rt.ensureCapabilities('chief'), 1000, 're-tracked chief did not mount cleanly')
  assert.deepEqual(resolveCalls, ['chief'])
  assert.equal(env.rt.capabilityStatusesView().chief['hang-a'].state, 'ready')
  assert.equal(env.rt.capabilityStatusesView().chief['next-b'].state, 'ready')
})

// 27. Review P2: repeated metadata-only or same-config edits on a hung connection do not accumulate waiters on previous.done
test('#1406 repeated metadata-only edits on a hung connection reuse in-flight entry without chaining previous.done waiters', async t => {
  const state = team()
  state.rooms = {}
  state.capabilities = {
    items: {
      slow: { ...mcp('slow'), env: { ALPHA: '1', TOKEN: 'same-value' }, description: 'A', approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 },
    },
  }
  state.bots.chief.capabilities = ['slow']
  const slowEntered = Promise.withResolvers()
  const releaseSlow = Promise.withResolvers()
  const slowDone = Promise.withResolvers()
  const budget = 40
  const origSetTimeout = globalThis.setTimeout
  const origWithResolvers = Promise.withResolvers
  let captureDone = false
  let doneThenCalls = 0
  let capturedCount = 0
  let resolveCalls = 0
  class TrackedPromise extends Promise {
    // eslint-disable-next-line unicorn/no-thenable
    then(onFulfilled, onRejected) {
      doneThenCalls += 1
      return super.then(onFulfilled, onRejected)
    }
  }
  t.mock.method(Promise, 'withResolvers', () => {
    if (!captureDone) return origWithResolvers.call(Promise)
    let resolve
    let reject
    const promise = new TrackedPromise((res, rej) => {
      resolve = res
      reject = rej
    })
    capturedCount += 1
    return { promise, resolve, reject }
  })
  const env = await setup({
    state,
    secret: { name: 'SAME_TOKEN', value: 'same-value', purpose: '', scope: 'all', requestedBy: null, createdAt: 1, updatedAt: 1 },
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityEnsureTimeoutMs = budget
      rt.warn = () => {}
      rt.resolveExternalForBot = async () => { resolveCalls += 1 }
      const chief = testAgent('chief', mounts, skills, {
        awaitMount: async () => {
          captureDone = false
          slowEntered.resolve()
          await releaseSlow.promise
          slowDone.resolve()
        },
      })
      rt.resolveAgent = async () => chief
    },
  })
  t.after(async () => { releaseSlow.resolve(); await env.dispose() })
  await env.rt.scheduleCapabilitiesReconcile()

  captureDone = true
  const first = env.rt.ensureCapabilities('chief')
  await withinBudget(slowEntered.promise, 1000, 'slow mount never started')
  await withinBudget(first, 1000, 'first ensureCapabilities did not time out')
  await new Promise(resolve => origSetTimeout(resolve, 15))
  assert.ok(capturedCount >= 1, 'expected to instrument mountDone promise')

  doneThenCalls = 0
  // Alternate metadata-only edits (A -> B -> A) across reconciles and ensureCapabilities while slow stays hung.
  for (let i = 0; i < 30; i += 1) {
    env.rt.state.capabilities.items.slow = {
      ...env.rt.state.capabilities.items.slow,
      description: i % 2 === 0 ? 'B' : 'A',
      updatedAt: i + 2,
    }
    const op = i % 2 === 0 ? env.rt.reconcileCapabilities() : env.rt.ensureCapabilities('chief')
    await withinBudget(op, 1000, `metadata edit ${i} stalled`)
  }
  assert.equal(resolveCalls, 0, 'metadata-only edits must not trigger resolveExternalForBot')
  assert.equal(doneThenCalls, 0, `metadata-only edits must not attach waiters to previous.done (got ${doneThenCalls})`)

  // Alternate equivalent resolved config edits (literal vs secret ref + swapped env key order) while slow stays hung.
  for (let i = 0; i < 20; i += 1) {
    env.rt.state.capabilities.items.slow = {
      ...env.rt.state.capabilities.items.slow,
      env: i % 2 === 0
        ? { TOKEN: '$DSH_SECRET_SAME_TOKEN', ALPHA: '1' }
        : { ALPHA: '1', TOKEN: 'same-value' },
      updatedAt: 100 + i,
    }
    await withinBudget(env.rt.reconcileCapabilities(), 1000, `equivalent config edit ${i} stalled`)
  }
  assert.equal(doneThenCalls, 0, `equivalent-config edits must not attach waiters to previous.done (got ${doneThenCalls})`)
  assert.equal(env.mounts.filter(m => m.config?.serverName === 'slow').length, 1, 'slow mount must not be duplicated')

  // Settling the single hung mount finishes cleanly and reaches ready.
  releaseSlow.resolve()
  await withinBudget(slowDone.promise, 1000, 'slow mount did not finish')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(env.rt.capabilityStatusesView().chief.slow.state, 'ready')
})

test('28. Restoring an archived session with the same Agent remounts cleanly instead of stranding a stale mount', async (t) => {
  const state = team()
  state.rooms = {}
  state.capabilities = {
    items: {
      flaky: { ...mcp('flaky'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 },
    },
  }
  state.bots.chief.capabilities = ['flaky']
  const firstEntered = Promise.withResolvers()
  const releaseFirst = Promise.withResolvers()
  const secondReady = Promise.withResolvers()
  let mountCalls = 0
  let chief
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityEnsureTimeoutMs = 40
      rt.warn = () => {}
      chief = testAgent('chief', mounts, skills, {
        awaitMount: async () => {
          mountCalls += 1
          if (mountCalls === 1) {
            firstEntered.resolve()
            await releaseFirst.promise
          } else {
            secondReady.resolve()
          }
        },
      })
      rt.resolveAgent = async () => chief
    },
  })
  t.after(async () => { releaseFirst.resolve(); await env.dispose() })
  await env.rt.scheduleCapabilitiesReconcile()

  const p1 = env.rt.ensureCapabilities('chief')
  await withinBudget(firstEntered.promise, 1000, 'first mount did not start')
  env.ctx.emit('workspace/session-archived', { sessionId: 'chief' })
  await withinBudget(p1, 1000, 'first ensureCapabilities should settle on archive')

  // Restore session returning the same Agent instance while gen-1 mount is still pending.
  const p2 = env.rt.ensureCapabilities('chief')
  await withinBudget(secondReady.promise, 1000, 'restored session did not start fresh gen-2 mount')
  await withinBudget(p2, 1000, 'second ensureCapabilities did not finish')
  releaseFirst.resolve()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(mountCalls, 2)
  assert.equal(env.rt.capabilityStatusesView().chief.flaky.state, 'ready')
  const liveMounts = env.mounts.filter(m => m.config?.serverName === 'flaky' && !m.disposed)
  assert.equal(liveMounts.length, 1, 'only the restored gen-2 mount should stay active')
})

test('29. Unbinding an MCP while resolveExternalForBot is active keeps backgroundLimiter slot until resolution finishes', async (t) => {
  const state = team()
  state.rooms = {}
  state.capabilities = {
    items: {
      m1: { ...mcp('m1'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 },
      m2: { ...mcp('m2'), env: { TOKEN: '$DSH_SECRET_API_KEY' }, approved: true, createdBy: 'worker', createdAt: 1, updatedAt: 1 },
      m3: { ...mcp('m3'), env: { TOKEN: '$DSH_SECRET_API_KEY' }, approved: true, createdBy: 'helper', createdAt: 1, updatedAt: 1 },
    },
  }
  state.bots.chief.capabilities = ['m1']
  state.bots.worker.capabilities = ['m2']
  state.bots.helper.capabilities = ['m3']
  const fgEntered = Promise.withResolvers()
  const releaseFg = Promise.withResolvers()
  const workerResolveEntered = Promise.withResolvers()
  const releaseWorkerResolve = Promise.withResolvers()
  let helperResolveCalls = 0
  const helperResolveEntered = Promise.withResolvers()
  const env = await setup({
    state,
    secret: { name: 'API_KEY', value: 'secret-v1', purpose: '', scope: 'all', requestedBy: null, createdAt: 1, updatedAt: 1 },
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityPrepareConcurrency = 1
      rt.capabilityStartupConcurrency = 1
      rt.capabilityEnsureTimeoutMs = 35
      rt.warn = () => {}
      const agentsByBot = {
        chief: testAgent('chief', mounts, skills, {
          awaitMount: async () => {
            fgEntered.resolve()
            await releaseFg.promise
          },
        }),
        worker: testAgent('worker', mounts, skills),
        helper: testAgent('helper', mounts, skills),
      }
      rt.resolveAgent = async id => agentsByBot[id]
      rt.resolveExternalForBot = async botId => {
        if (botId === 'worker') {
          workerResolveEntered.resolve()
          await releaseWorkerResolve.promise
        } else if (botId === 'helper') {
          helperResolveCalls += 1
          helperResolveEntered.resolve()
        }
      }
    },
  })
  t.after(async () => { releaseFg.resolve(); releaseWorkerResolve.resolve(); await env.dispose() })
  await env.rt.scheduleCapabilitiesReconcile()

  // 1) chief occupies the sole foreground slot with a long budget so worker and helper both time out queued
  //    and enter backgroundLimiter (concurrency 1).
  env.rt.capabilityEnsureTimeoutMs = 5000
  const p1 = env.rt.ensureCapabilities('chief')
  await withinBudget(fgEntered.promise, 1000, 'chief never occupied foreground slot')

  env.rt.capabilityEnsureTimeoutMs = 35
  const p2 = env.rt.ensureCapabilities('worker')
  const p3 = env.rt.ensureCapabilities('helper')
  await Promise.all([withinBudget(p2, 1000), withinBudget(p3, 1000)])
  await withinBudget(workerResolveEntered.promise, 1000, 'worker background resolve never started')

  // 2) Free foregroundLimiter and let worker's background reconcileOne time out into its drain waiter.
  releaseFg.resolve()
  await withinBudget(p1, 1000, 'chief did not finish')
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(helperResolveCalls, 0, 'helper must stay queued behind worker in backgroundLimiter')

  // 3) Unbind m2 from worker and prune worker's capabilities while worker's resolveExternalForBot is STILL running.
  env.rt.state.bots.worker.capabilities = []
  await withinBudget(env.rt.ensureCapabilities('worker'), 1000, 'worker prune ensureCapabilities did not settle')
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(helperResolveCalls, 0, 'helper must not acquire background slot while worker resolveExternalForBot is still executing')

  // 4) Once worker's resolveExternalForBot finishes, the background slot releases and helper runs.
  releaseWorkerResolve.resolve()
  await withinBudget(helperResolveEntered.promise, 1000, 'helper did not start after worker background task finished')
  assert.equal(helperResolveCalls, 1)
})

test('30. Foreground request promotes a healthy Bot queued in backgroundLimiter instead of stranding it behind hung background mounts', async (t) => {
  const state = team()
  state.rooms = {}
  state.capabilities = {
    items: {
      m1: { ...mcp('m1'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 },
      m2: { ...mcp('m2'), approved: true, createdBy: 'worker', createdAt: 1, updatedAt: 1 },
      m3: { ...mcp('m3'), approved: true, createdBy: 'helper', createdAt: 1, updatedAt: 1 },
    },
  }
  state.bots.chief.capabilities = ['m1']
  state.bots.worker.capabilities = ['m2']
  state.bots.helper.capabilities = ['m3']
  const fgEntered = Promise.withResolvers()
  const releaseFg = Promise.withResolvers()
  const workerBgEntered = Promise.withResolvers()
  const releaseWorkerBg = Promise.withResolvers()
  let workerAttempts = 0
  let helperAttempts = 0
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityPrepareConcurrency = 1
      rt.capabilityStartupConcurrency = 1
      rt.capabilityEnsureTimeoutMs = 35
      rt.warn = () => {}
      const agentsByBot = {
        chief: testAgent('chief', mounts, skills, {
          awaitMount: async () => {
            fgEntered.resolve()
            await releaseFg.promise
          },
        }),
        worker: testAgent('worker', mounts, skills, {
          awaitMount: async () => {
            workerAttempts += 1
            workerBgEntered.resolve()
            await releaseWorkerBg.promise
          },
        }),
        helper: testAgent('helper', mounts, skills, {
          awaitMount: async () => {
            helperAttempts += 1
          },
        }),
      }
      rt.resolveAgent = async id => agentsByBot[id]
    },
  })
  t.after(async () => { releaseFg.resolve(); releaseWorkerBg.resolve(); await env.dispose() })
  await env.rt.scheduleCapabilitiesReconcile()

  // 1) chief occupies the sole foreground slot; worker and helper time out queued and move to backgroundLimiter.
  env.rt.capabilityEnsureTimeoutMs = 5000
  const pChief = env.rt.ensureCapabilities('chief')
  await withinBudget(fgEntered.promise, 1000, 'chief never occupied foreground slot')

  env.rt.capabilityEnsureTimeoutMs = 35
  const pWorker = env.rt.ensureCapabilities('worker')
  const pHelper = env.rt.ensureCapabilities('helper')
  await Promise.all([withinBudget(pWorker, 1000), withinBudget(pHelper, 1000)])
  await withinBudget(workerBgEntered.promise, 1000, 'worker did not acquire sole background slot')
  assert.equal(helperAttempts, 0, 'helper should still be queued behind hung worker in backgroundLimiter')

  // 2) Free foregroundLimiter while worker remains hung in backgroundLimiter.
  releaseFg.resolve()
  await withinBudget(pChief, 1000, 'chief did not finish')
  env.rt.capabilityEnsureTimeoutMs = 1000

  // 3) Repeat call for already-started hung worker must fast-return without restarting.
  await withinBudget(env.rt.ensureCapabilities('worker'), 1000, 'repeat call for hung worker did not fast-return')
  assert.equal(workerAttempts, 1)

  // 4) New foreground call for queued healthy helper must cancel its background ticket,
  //    promote through the free foregroundLimiter, and mount immediately.
  await withinBudget(env.rt.ensureCapabilities('helper'), 1000, 'queued healthy helper was stranded behind hung worker')
  assert.equal(helperAttempts, 1)
  assert.equal(env.rt.capabilityStatusesView().helper.m3.state, 'ready')

  // 5) Releasing worker's hung mount later must not cause a duplicate helper mount.
  releaseWorkerBg.resolve()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(helperAttempts, 1)
  assert.equal(env.rt.capabilityStatusesView().worker.m2.state, 'ready')
})

test('31. Unsettled pre-archive resolveExternalForBot does not hold a restored generation background slot', async (t) => {
  const state = team()
  state.rooms = {}
  state.capabilities = {
    items: {
      m1: { ...mcp('m1'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 },
      old: { ...mcp('old'), env: { TOKEN: '$DSH_SECRET_API_KEY' }, approved: true, createdBy: 'worker', createdAt: 1, updatedAt: 1 },
      fresh: { ...mcp('fresh'), approved: true, createdBy: 'worker', createdAt: 1, updatedAt: 1 },
      m3: { ...mcp('m3'), approved: true, createdBy: 'helper', createdAt: 1, updatedAt: 1 },
    },
  }
  state.bots.chief.capabilities = ['m1']
  state.bots.worker.capabilities = ['old']
  state.bots.helper.capabilities = ['m3']
  const fgEntered = Promise.withResolvers()
  const releaseFg = Promise.withResolvers()
  const oldResolveEntered = Promise.withResolvers()
  const releaseOldResolve = Promise.withResolvers()
  const helperMounted = Promise.withResolvers()
  const env = await setup({
    state,
    secret: { name: 'API_KEY', value: 'secret-v1', purpose: '', scope: 'all', requestedBy: null, createdAt: 1, updatedAt: 1 },
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.capabilityPrepareConcurrency = 1
      rt.capabilityStartupConcurrency = 1
      rt.capabilityEnsureTimeoutMs = 35
      rt.warn = () => {}
      const agentsByBot = {
        chief: testAgent('chief', mounts, skills, {
          awaitMount: async () => {
            fgEntered.resolve()
            await releaseFg.promise
          },
        }),
        worker: testAgent('worker', mounts, skills),
        helper: testAgent('helper', mounts, skills, {
          awaitMount: async () => {
            helperMounted.resolve()
          },
        }),
      }
      rt.resolveAgent = async id => agentsByBot[id]
      rt.resolveExternalForBot = async botId => {
        if (botId === 'worker') {
          oldResolveEntered.resolve()
          await releaseOldResolve.promise
        }
      }
    },
  })
  t.after(async () => { releaseFg.resolve(); releaseOldResolve.resolve(); await env.dispose() })
  await env.rt.scheduleCapabilitiesReconcile()

  // 1) Start gen-1 mount on worker that hangs in resolveExternalForBot, then archive worker.
  const pOld = env.rt.ensureCapabilities('worker')
  await withinBudget(oldResolveEntered.promise, 1000, 'gen-1 resolveExternalForBot never started')
  env.ctx.emit('workspace/session-archived', { sessionId: 'worker' })
  await withinBudget(pOld, 1000, 'archived worker ensureCapabilities did not settle')

  // 2) Switch worker to a fast capability and restore same Agent instance during a foreground burst
  //    so worker (gen-2) and helper both queue into backgroundLimiter (concurrency 1).
  env.rt.state.bots.worker.capabilities = ['fresh']
  env.rt.capabilityEnsureTimeoutMs = 5000
  const pChief = env.rt.ensureCapabilities('chief')
  await withinBudget(fgEntered.promise, 1000, 'chief never occupied foreground slot')

  env.rt.capabilityEnsureTimeoutMs = 35
  const pWorker2 = env.rt.ensureCapabilities('worker')
  const pHelper = env.rt.ensureCapabilities('helper')
  await Promise.all([withinBudget(pWorker2, 1000), withinBudget(pHelper, 1000)])

  // 3) Worker gen-2 finishes mounting 'fresh' quickly. Even though gen-1 resolveExternalForBot is
  //    still hung on the same Agent object, worker gen-2 must release the sole background slot so
  //    helper mounts immediately.
  await withinBudget(helperMounted.promise, 1000, 'pre-archive hung task blocked restored worker from releasing backgroundLimiter slot')
  releaseFg.resolve()
  await withinBudget(pChief, 1000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(env.rt.capabilityStatusesView().worker.fresh.state, 'ready')
  assert.equal(env.rt.capabilityStatusesView().helper.m3.state, 'ready')
})

test('32. Canonical HTTP headers reuse reordered distinct headers but remount reordered case-equivalent duplicates', async (t) => {
  const state = team()
  state.rooms = {}
  state.capabilities = {
    items: {
      http: {
        name: 'http',
        kind: 'mcp',
        description: '',
        transport: 'streamable-http',
        url: 'https://example.test/mcp',
        headers: { 'X-Alpha': 'a', 'X-Example': 'one', 'x-example': 'two', 'X-Beta': 'b' },
        approved: true,
        createdBy: 'chief',
        createdAt: 1,
        updatedAt: 1,
      },
    },
  }
  state.bots.chief.capabilities = ['http']
  let mountCount = 0
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      rt.warn = () => {}
      const chief = testAgent('chief', mounts, skills, {
        awaitMount: async () => { mountCount += 1 },
      })
      rt.resolveAgent = async () => chief
    },
  })
  t.after(() => env.dispose())

  await env.rt.ensureCapabilities('chief')
  assert.equal(mountCount, 1)

  // Reordering distinct headers while preserving relative order of X-Example / x-example must reuse.
  env.rt.state.capabilities.items.http = {
    ...env.rt.state.capabilities.items.http,
    headers: { 'X-Beta': 'b', 'X-Example': 'one', 'X-Alpha': 'a', 'x-example': 'two' },
  }
  await env.rt.ensureCapabilities('chief')
  assert.equal(mountCount, 1, 'reordering distinct headers must reuse the active MCP mount')

  // Swapping relative order of case-equivalent duplicates changes wire value ("one, two" -> "two, one") and must remount.
  env.rt.state.capabilities.items.http = {
    ...env.rt.state.capabilities.items.http,
    headers: { 'X-Beta': 'b', 'x-example': 'two', 'X-Alpha': 'a', 'X-Example': 'one' },
  }
  await env.rt.ensureCapabilities('chief')
  assert.equal(mountCount, 2, 'reordering case-equivalent duplicate headers must trigger remount')
  assert.deepEqual(Object.entries(env.mounts.at(-1).config.headers), [
    ['X-Beta', 'b'],
    ['x-example', 'two'],
    ['X-Alpha', 'a'],
    ['X-Example', 'one'],
  ])
})

test('33. #1406 cold-start stage-level startup telemetry records counts, timings, and timeout/error breakdown without leaking secrets or paths', async (t) => {
  const secretToken = 'sk-test-startup-telemetry-1406'
  const privatePath = '/home/user/private-startup-path'
  const state = startupTeam({ chief: 'hung', worker: 'broken', helper: 'cold-fast' })
  state.rooms = {}
  const infoLogs = []
  const releaseHung = Promise.withResolvers()
  const env = await setup({
    state,
    secret: { name: 'START_TOKEN', value: secretToken, purpose: '', scope: ['chief', 'worker'], requestedBy: null, createdAt: 1, updatedAt: 1 },
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      rt.warn = () => {}
      rt.capabilityEnsureTimeoutMs = 120
      ctx.logger.info = (...args) => infoLogs.push(format(...args))
      const chief = testAgent('chief', mounts, skills, {
        awaitMount: async () => { await releaseHung.promise },
      })
      const worker = testAgent('worker', mounts, skills, {
        awaitMount: async () => { throw new Error(`boom ${secretToken} ${privatePath}`) },
      })
      const liveMap = new Map([['chief', chief], ['worker', worker]])
      ctx.agents = { get: id => liveMap.get(id) }
      rt.resolveAgent = async () => { throw new Error('cold session must not be force-resumed') }
    },
  })
  t.after(async () => { releaseHung.resolve(); await env.dispose() })

  // Wait for prewarmCapabilities() to settle past the 80ms timeout on chief.
  const deadline = Date.now() + 2000
  while (env.rt.capabilityStartupTelemetry() === null) {
    if (Date.now() >= deadline) throw new Error('startup telemetry was never recorded')
    await new Promise(resolve => setTimeout(resolve, 15))
  }

  const telemetry = env.rt.capabilityStartupTelemetry()
  assert.equal(telemetry.bots, 3)
  assert.equal(telemetry.capBots, 3)
  assert.equal(telemetry.warmSessions, 2)
  assert.equal(telemetry.coldSessions, 1)
  assert.equal(telemetry.timedOut, 1)
  assert.equal(telemetry.failed, 1)
  assert.equal(telemetry.degraded, 2)
  assert.ok(Number.isFinite(telemetry.loadMs) && telemetry.loadMs >= 0)
  assert.ok(Number.isFinite(telemetry.prepareMs) && telemetry.prepareMs >= 60, `expected prepareMs >= 60ms, got ${telemetry.prepareMs}`)
  assert.ok(Number.isFinite(telemetry.mountMs) && telemetry.mountMs >= 40 && telemetry.mountMs <= telemetry.prepareMs + 2, `expected mountMs in [40, ${telemetry.prepareMs + 2}], got ${telemetry.mountMs}`)
  assert.ok(Number.isFinite(telemetry.totalMs) && telemetry.totalMs >= telemetry.prepareMs)

  const startupInfo = infoLogs.find(line => line.includes('startup capabilities'))
  assert.ok(startupInfo, `expected structured ctx.logger.info startup line, got: ${JSON.stringify(infoLogs)}`)
  for (const field of ['bots=3', 'capBots=3', 'warmSessions=2', 'coldSessions=1', 'prepareMs=', 'mountMs=', 'totalMs=', 'timedOut=1', 'failed=1', 'degraded=2']) {
    assert.ok(startupInfo.includes(field), `expected ${field} in ${startupInfo}`)
  }

  const diagEntries = await env.rt.diagnostics.entries()
  const startupDiag = diagEntries.find(entry => entry.source === 'startup' && entry.text.includes('startup capabilities'))
  assert.ok(startupDiag, `expected startup telemetry in diagnostics entries, got: ${JSON.stringify(diagEntries)}`)
  assert.equal(startupDiag.level, 'warn', 'degraded startup should record warn level in diagnostics')
  for (const text of [startupInfo, startupDiag.text]) {
    assert.equal(text.includes(secretToken), false, 'startup telemetry must never leak secrets')
    assert.equal(text.includes(privatePath), false, 'startup telemetry must never leak paths')
    assert.equal(text.includes('chief'), false, 'startup telemetry must not leak Bot ids/names')
  }
})

test('34. #1406 ensureCapabilities requires explicit visible:true for preparing status, skips background/zero-cap/warm paths, notifies live feed, and clears on settle', async (t) => {
  const state = startupTeam({ bgWorker: 'slow-bg', worker: 'slow-fg' })
  state.rooms = {}
  const bgEntered = Promise.withResolvers()
  const bgRelease = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let liveNotifies = 0
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      const origNotify = rt.notifyLive
      rt.notifyLive = () => {
        liveNotifies += 1
        origNotify?.()
      }
      const bgWorker = testAgent('bgWorker', mounts, skills, {
        awaitMount: async () => {
          bgEntered.resolve()
          await bgRelease.promise
        },
      })
      const worker = testAgent('worker', mounts, skills, {
        awaitMount: async () => {
          entered.resolve()
          await release.promise
        },
      })
      const chief = testAgent('chief', mounts, skills)
      rt.resolveAgent = async sid => (sid === 'bgWorker' ? bgWorker : sid === 'worker' ? worker : chief)
    },
  })
  t.after(async () => { bgRelease.resolve(); release.resolve(); await env.dispose() })

  // Zero-capability Bot (`chief`) must never trigger beginPreparing or notifyLive even with visible: true.
  await env.rt.ensureCapabilities('chief', { visible: true })
  assert.equal(liveNotifies, 0, 'zero-capability Bot must not notify live feed')
  assert.equal(env.rt.workView().chief, undefined)

  // Default ensureCapabilities() without visible: true (e.g. script-schedules.js background check)
  // must NOT show a fake preparing indicator or notify live feed.
  const bgPending = env.rt.ensureCapabilities('bgWorker')
  await withinBudget(bgEntered.promise, 1000, 'background mount never entered')
  assert.equal(env.rt.workView().bgWorker, undefined, 'default ensureCapabilities must not expose fake DM preparing state')
  assert.equal(env.rt.activityView().bgWorker, undefined)
  assert.equal(liveNotifies, 0, 'default ensureCapabilities must not notify live feed')
  bgRelease.resolve()
  await withinBudget(bgPending, 1000, 'background ensureCapabilities never settled')

  // Explicit visible: true foreground mount on Bot with capability triggers workView + activityView + notifyLive.
  const pending = env.rt.ensureCapabilities('worker', { visible: true })
  await withinBudget(entered.promise, 1000, 'foreground mount never entered')
  assert.equal(env.rt.workView().worker?.tool, 'capabilities')
  assert.equal(env.rt.workView().worker?.note, undefined, 'host must omit hardcoded English note')
  assert.equal(env.rt.activityView().worker, 'working')
  assert.equal(liveNotifies, 1, 'beginPreparing must notify live feed on start')

  release.resolve()
  await withinBudget(pending, 1000, 'foreground ensureCapabilities never settled')
  assert.equal(env.rt.workView().worker, undefined)
  assert.equal(env.rt.activityView().worker, undefined)
  assert.equal(liveNotifies, 2, 'endPreparing must notify live feed on settle')

  // Warm follow-up ensureCapabilities when all capabilities are already settled must not flash preparing.
  await env.rt.ensureCapabilities('worker', { visible: true })
  assert.equal(liveNotifies, 2, 'already-settled capabilities must not re-trigger beginPreparing')
})

test('35. #1406 startup telemetry stays quiet when bots === 0 and keeps healthy startups out of diagnostics error buffer', async (t) => {
  // 1. Empty team (0 Bots): telemetry is recorded, but neither logger.info nor diagnostics is written.
  const emptyInfoLogs = []
  const emptyState = { version: 1, mainBotIds: [], bots: {}, rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, revision: 1 }
  const emptyEnv = await setup({
    state: emptyState,
    beforeLoad: ({ ctx }) => {
      ctx.agents = { get: () => undefined }
      ctx.logger.info = (...args) => emptyInfoLogs.push(format(...args))
    },
  })
  t.after(() => emptyEnv.dispose())
  const emptyDeadline = Date.now() + 2000
  while (emptyEnv.rt.capabilityStartupTelemetry() === null) {
    if (Date.now() >= emptyDeadline) throw new Error('empty startup telemetry was never recorded')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(emptyEnv.rt.capabilityStartupTelemetry().bots, 0)
  assert.equal(emptyInfoLogs.some(line => line.includes('startup capabilities')), false, '0-Bot startup must not emit noisy info logs')
  assert.equal((await emptyEnv.rt.diagnostics.entries()).some(entry => entry.source === 'startup'), false, '0-Bot startup must not write diagnostics')

  // 2. Healthy team with capabilities (degraded === 0): logs ctx.logger.info only, never pollutes diagnostics buffer.
  const healthyInfoLogs = []
  const healthyState = startupTeam({ chief: 'healthy-cap' })
  healthyState.rooms = {}
  const healthyEnv = await setup({
    state: healthyState,
    beforeLoad: ({ ctx, mounts, skills }) => {
      ctx.logger.info = (...args) => healthyInfoLogs.push(format(...args))
      const chief = testAgent('chief', mounts, skills)
      ctx.agents = { get: id => (id === 'chief' ? chief : undefined) }
    },
  })
  t.after(() => healthyEnv.dispose())
  const healthyDeadline = Date.now() + 2000
  while (healthyEnv.rt.capabilityStartupTelemetry() === null) {
    if (Date.now() >= healthyDeadline) throw new Error('healthy startup telemetry was never recorded')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const telemetry = healthyEnv.rt.capabilityStartupTelemetry()
  assert.equal(telemetry.bots, 3)
  assert.equal(telemetry.capBots, 1)
  assert.equal(telemetry.degraded, 0)
  assert.equal(telemetry.timedOut, 0)
  assert.equal(telemetry.failed, 0)
  assert.ok(healthyInfoLogs.some(line => line.includes('startup capabilities') && line.includes('degraded=0')), 'healthy startup must still log structured info telemetry')
  const diagEntries = await healthyEnv.rt.diagnostics.entries()
  assert.equal(diagEntries.some(entry => entry.source === 'startup'), false, 'healthy startup must not pollute diagnostics failure ring buffer')
})

test('36. #3759 cold session activation awaiting agent/created shows Preparing tools for visible callers (and stays silent for background callers)', async (t) => {
  const visibleEntered = Promise.withResolvers()
  const visibleRelease = Promise.withResolvers()
  const deliveryEntered = Promise.withResolvers()
  const deliveryRelease = Promise.withResolvers()
  const bgEntered = Promise.withResolvers()
  const bgRelease = Promise.withResolvers()
  const state = startupTeam({ chief: undefined, worker: 'slow-cap', helper: 'delivery-cap' })
  state.bots.bgWorker = { id: 'bgWorker', sessionId: 'bgWorker', name: 'BG', role: 'BG', lab: 'deepseek', instructions: '', capabilities: ['slow-cap'], createdAt: 4 }
  state.rooms = {
    r1: { id: 'r1', sessionId: 'r1', name: 'Ops', members: ['worker'], mode: 'admin', admin: 'worker', named: true, sessions: { worker: 'r1-worker' }, createdAt: 1 },
  }
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      ctx.agents = { get: () => undefined }
      const createdAgents = new Map()
      rt.resolveAgent = async (sid) => {
        if (createdAgents.has(sid)) return createdAgents.get(sid)
        const agent = sid === 'worker'
          ? testAgent(sid, mounts, skills, { awaitMount: async () => { visibleEntered.resolve(); await visibleRelease.promise } })
          : sid === 'helper'
            ? testAgent(sid, mounts, skills, { awaitMount: async () => { deliveryEntered.resolve(); await deliveryRelease.promise } })
            : sid === 'bgWorker'
              ? testAgent(sid, mounts, skills, { awaitMount: async () => { bgEntered.resolve(); await bgRelease.promise } })
              : testAgent(sid, mounts, skills)
        createdAgents.set(sid, agent)
        // Real DSH SessionController awaits `agent/created` listeners BEFORE resolveAgent returns.
        const prepareCapabilities = ctx.listeners.get('agent/created')?.find(listener => listener.name === 'prepareCapabilities')
        assert.ok(prepareCapabilities, 'prepareCapabilities listener must be registered')
        await prepareCapabilities({ agent })
        return agent
      }
    },
  })
  t.after(async () => {
    visibleRelease.resolve()
    deliveryRelease.resolve()
    bgRelease.resolve()
    await env.dispose()
  })

  // 1. Background cold activation without visible: true (e.g. script-schedules.js) must stay silent during agent/created.
  const bgPending = env.rt.ensureCapabilities('bgWorker')
  await withinBudget(bgEntered.promise, 1000, 'bg cold agent/created mount never entered')
  assert.equal(env.rt.workView().bgWorker, undefined, 'background cold activation must not show DM preparing')
  assert.equal(env.rt.activityView().bgWorker, undefined, 'background cold activation must not mark avatar working')
  bgRelease.resolve()
  await withinBudget(bgPending, 1000, 'bg cold ensureCapabilities never settled')

  // 2. Visible cold activation (ensureCapabilities(..., { visible: true })) shows Preparing tools DURING agent/created,
  // and DM preparing overrides concurrent group room activity in BOTH workView and activityView.
  for (const listener of env.ctx.listeners.get('session/event') ?? []) {
    if (listener.length >= 2) listener({ id: 'r1-worker' }, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  }
  assert.equal(env.rt.activityView().worker, 'thinking')
  const visPending = env.rt.ensureCapabilities('worker', { visible: true })
  await withinBudget(visibleEntered.promise, 1000, 'visible cold agent/created mount never entered')
  assert.equal(env.rt.workView().worker?.tool, 'capabilities', 'cold ensureCapabilities({ visible: true }) must show Preparing tools during agent/created')
  assert.equal(env.rt.workView().worker?.roomId, undefined, 'DM preparing takes precedence over group room work')
  assert.equal(env.rt.activityView().worker, 'working', 'DM preparing overrides group activity so avatar matches DM preparing label')
  visibleRelease.resolve()
  await withinBudget(visPending, 1000, 'visible cold ensureCapabilities never settled')
  assert.equal(env.rt.workView().worker?.roomId, 'r1', 'after DM preparing clears, group room work resumes cleanly')
  assert.equal(env.rt.activityView().worker, 'thinking', 'after DM preparing clears, group room activity resumes cleanly')

  // 3. Delivery wake path registers beginVisibleCapabilities before resolveAgent so cold agent/created is visible too.
  const endVisible = env.rt.beginVisibleCapabilities('helper')
  const delivPending = env.rt.resolveAgent('helper').finally(() => endVisible())
  await withinBudget(deliveryEntered.promise, 1000, 'delivery cold agent/created mount never entered')
  assert.equal(env.rt.workView().helper?.tool, 'capabilities', 'delivery beginVisibleCapabilities exposes Preparing tools during cold resolveAgent')
  assert.equal(env.rt.activityView().helper, 'working')
  deliveryRelease.resolve()
  await withinBudget(delivPending, 1000, 'delivery cold resolveAgent never settled')
  assert.equal(env.rt.workView().helper, undefined)
  assert.equal(env.rt.activityView().helper, undefined)
})
