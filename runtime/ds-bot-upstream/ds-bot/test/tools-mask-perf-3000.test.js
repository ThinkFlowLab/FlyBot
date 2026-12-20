import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { toolNamesOf, toolSchemasOf } from '../src/host/tools.js'
import { fakeContext } from './fake-ctx.js'

function makeDummyTool(name) {
  return {
    name,
    description: `Tool ${name}`,
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'query string' },
        options: {
          type: 'object',
          properties: { limit: { type: 'number' }, nested: { type: 'array', items: { type: 'string' } } },
        },
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute: async () => 'ok',
  }
}

function makeTeam(botCount) {
  const bots = {}
  for (let i = 0; i < botCount; i++) {
    const id = `b${i}`
    bots[id] = { id, name: `Bot${i}`, role: 'Worker', sessionId: id }
  }
  return {
    version: 1,
    mainBotIds: ['b0'],
    workspaceId: 'w1',
    bots,
    rooms: {},
    pending: {},
  }
}

function createFakeHost(botCount) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-3000-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(makeTeam(botCount)))
  const ctx = fakeContext()
  const emitToolsChange = () => {
    for (const fn of ctx.listeners.get('tools/change') ?? []) fn()
  }
  const liveAgents = new Map()
  const scoped = []
  const restricted = []
  const globals = new Map([
    ['ask_user_question', { name: 'ask_user_question' }],
    ['subagent', { name: 'subagent' }],
    ['browser_handoff', { name: 'browser_handoff' }],
    ['schedule_create', { name: 'schedule_create' }],
    ['schedule_edit', { name: 'schedule_edit' }],
    ['mcp__notion__search', { name: 'mcp__notion__search' }],
    ['acme_ping', { name: 'acme_ping' }],
    ['danger_op', { name: 'danger_op' }],
  ])

  ctx.tools.register = (tool) => {
    globals.set(tool.name, tool)
    emitToolsChange()
    return () => {
      globals.delete(tool.name)
      emitToolsChange()
    }
  }

  let schemaReads = 0
  ctx.tools.schemas = (agent) => {
    schemaReads += 1
    const denied = new Set()
    for (const entry of restricted) {
      if (entry.sessionId === agent?.id) {
        for (const name of entry.deny) denied.add(name)
      }
    }
    const view = new Map()
    for (const [name, def] of globals) {
      if (!denied.has(name)) view.set(name, def)
    }
    for (const entry of scoped) {
      if (entry.sessionId === agent?.id) view.set(entry.name, entry.tool)
    }
    return [...view.values()]
  }

  const agentOf = (sessionId) => {
    const existing = liveAgents.get(sessionId)
    if (existing !== undefined) return existing
    const agent = {
      id: sessionId,
      session: { id: sessionId, header: { cwd: '/team' }, requestHeader: () => undefined, deriveMessages: () => [] },
      ctx: {
        fiber: { uid: 1, disposed: false },
        tools: {
          register: (tool) => {
            const entry = { sessionId, name: tool.name, tool }
            scoped.push(entry)
            emitToolsChange()
            return () => {
              const at = scoped.indexOf(entry)
              if (at !== -1) scoped.splice(at, 1)
              emitToolsChange()
            }
          },
          restrict: (filter) => {
            const entry = { sessionId, deny: [...(filter.deny ?? [])] }
            restricted.push(entry)
            emitToolsChange()
            return () => {
              const at = restricted.indexOf(entry)
              if (at !== -1) restricted.splice(at, 1)
              emitToolsChange()
            }
          },
        },
        effect: execute => (typeof execute === 'function' ? execute() : undefined),
        on: () => () => {},
      },
      status: 'idle',
    }
    liveAgents.set(sessionId, agent)
    return agent
  }

  Object.assign(ctx, {
    get: name => (name === 'agents' ? { list: () => [...liveAgents.values()], get: id => liveAgents.get(id) } : undefined),
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id: 'w1', path: '/team' } : undefined),
      list: () => [{ id: 'w1', path: '/team' }],
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 'extra' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })

  // Disable default Bot Browser so the test's synthetic global `browser_handoff`
  // exercises task-hidden global masking without colliding with Bot-scoped tools.
  const rt = createRuntime(ctx, { home, browserPlugin: false })
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return {
    ctx,
    rt,
    agentOf,
    liveAgents,
    scoped,
    restricted,
    globals,
    emitToolsChange,
    getSchemaReads: () => schemaReads,
    resetSchemaReads: () => { schemaReads = 0 },
    stop,
  }
}

test('#3000 toolNamesOf prefers prototype definitions() without deep-cloning parameters and preserves DSH 0.2.3/PTC semantics', () => {
  let schemasCalled = 0
  let definitionsCalled = 0
  let parametersRead = 0
  const makeEntry = (name) => ({
    name,
    get parameters() {
      parametersRead += 1
      return { type: 'object', properties: {} }
    },
  })

  // 1. DSH 0.2.2-shaped ToolsService (schemas & definitions live on prototype):
  // toolNamesOf must call definitions() and never trigger schemas() or touch parameters.
  class Dsh022Tools {
    definitions() {
      definitionsCalled += 1
      return [makeEntry('bash'), makeEntry('mcp__notion__search')]
    }
    schemas() {
      schemasCalled += 1
      return this.definitions().map(e => ({ name: e.name, parameters: structuredClone(e.parameters) }))
    }
  }
  const dsh022 = { tools: new Dsh022Tools() }
  const names = toolNamesOf(dsh022, { id: 'b0' })
  assert.deepEqual([...names].sort(), ['bash', 'mcp__notion__search'])
  assert.equal(definitionsCalled, 1)
  assert.equal(schemasCalled, 0)
  assert.equal(parametersRead, 0)

  // Contrast: toolSchemasOf still projects & detaches parameters.
  const projected = toolSchemasOf(dsh022, { id: 'b0' })
  assert.equal(projected.length, 2)
  assert.equal(schemasCalled, 1)
  assert.ok(parametersRead > 0)

  // 2. Own-property schemas spy override is still respected without cloning parameters.
  let ownSchemasCalled = 0
  parametersRead = 0
  const overridden = new Dsh022Tools()
  overridden.schemas = () => {
    ownSchemasCalled += 1
    return [makeEntry('custom_tool')]
  }
  assert.deepEqual([...toolNamesOf({ tools: overridden }, { id: 'b0' })], ['custom_tool'])
  assert.equal(ownSchemasCalled, 1)
  assert.equal(parametersRead, 0)

  // 3. DSH 0.2.3 PTC root: getAll() wins over definitions() so run_code-only stays undefined.
  let getAllCalled = 0
  let defs23Called = 0
  const dsh023Ptc = {
    tools: {
      getAll: () => { getAllCalled += 1; return [{ name: 'run_code' }] },
      definitions: () => { defs23Called += 1; return [{ name: 'bash' }, { name: 'mcp__notion__search' }] },
    },
  }
  assert.equal(toolNamesOf(dsh023Ptc, { id: 'b0' }), undefined)
  assert.equal(getAllCalled, 1)
  assert.equal(defs23Called, 0)

  // 4. Throwing enumeration returns undefined.
  assert.equal(toolNamesOf({ tools: { definitions: () => { throw new Error('boom') } } }, { id: 'b0' }), undefined)
})

test('#3000 real DSH ToolsService 50-bot startup & 50-tool burst eliminate O(N_bots * N_tools^2) CPU storm', async (t) => {
  const BOT_COUNT = 50
  const host = createFakeHost(BOT_COUNT)
  const root = new Context()
  t.after(async () => {
    await root.fiber.dispose()
    await host.stop()
  })

  await host.rt.load()
  await mountAgentLoopTestDependencies(root)

  // Register initial global tools on the real DSH ToolsService.
  for (const name of ['ask_user_question', 'subagent', 'browser_handoff', 'schedule_create', 'schedule_edit']) {
    root.tools.register(makeDummyTool(name))
  }
  for (let i = 0; i < 15; i++) root.tools.register(makeDummyTool(`global_tool_${i}`))

  class NoopAdapter extends LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } } }
    async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } }
  }
  root.llm.registerAdapter(['perf-test'], new NoopAdapter())
  await mountAgentLoopTestHarness(root)

  // Point host.ctx.tools directly at the real DSH 0.2.2 ToolsService (no own `schemas` override!)
  // and forward real synchronous `tools/change` events to host.ctx.
  host.ctx.tools = root.tools
  let realSchemasCalls = 0
  let realDefinitionsCalls = 0
  let globalDefinitionsCalls = 0
  const toolsProto = Object.getPrototypeOf(root.tools)
  const origProtoSchemas = toolsProto.schemas
  const origProtoDefinitions = toolsProto.definitions
  toolsProto.schemas = function (...args) {
    realSchemasCalls += 1
    return origProtoSchemas.apply(this, args)
  }
  toolsProto.definitions = function (...args) {
    if (args[0] === undefined) globalDefinitionsCalls += 1
    else realDefinitionsCalls += 1
    return origProtoDefinitions.apply(this, args)
  }
  t.after(() => {
    toolsProto.schemas = origProtoSchemas
    toolsProto.definitions = origProtoDefinitions
  })

  let shellRefreshCalls = 0
  let notifyCalls = 0
  host.rt.refreshShellShadows = () => { shellRefreshCalls += 1 }
  host.rt.notifyLocalAgentToolsChanged = () => { notifyCalls += 1 }
  host.rt.connectorOffFor = () => []
  root.on('tools/change', () => {
    for (const fn of host.ctx.listeners.get('tools/change') ?? []) fn()
  })

  // Phase 1: Create and scope 50 real DSH ReactLoopAgents with 0 connectors off (exact #3000 scenario).
  const agents = []
  for (let i = 0; i < BOT_COUNT; i++) {
    agents.push(await root.agentLoop.create(SessionId(`b${i}`), { provider: 'perf-test', model: 'test' }))
  }

  realSchemasCalls = 0
  realDefinitionsCalls = 0
  shellRefreshCalls = 0
  notifyCalls = 0

  const startupStart = performance.now()
  for (const agent of agents) {
    host.rt.hideBotUnusedTools(agent)
  }
  await Promise.resolve()
  const startupMs = performance.now() - startupStart

  assert.equal(realSchemasCalls, 0, 'startup masking must never call deep-cloning ToolsService.schemas()')
  assert.equal(realDefinitionsCalls, BOT_COUNT, `each bot enumerates names at most once during initial hideBotUnusedTools (got ${realDefinitionsCalls})`)
  assert.equal(shellRefreshCalls, 0, 'self-emitted tools/change during hideBotUnusedTools must not fan out reapplyToolMasks()')
  assert.equal(notifyCalls, BOT_COUNT, `at most one local-agent notification per bot startup, not per registered tool (got ${notifyCalls})`)
  assert.ok(startupMs < 3000, `50-bot startup scoping should complete quickly (took ${startupMs.toFixed(1)}ms)`)

  // Spot-check security invariants on bot 0 and bot 49.
  const b0Names = new Set(origProtoDefinitions.call(root.tools, agents[0]).map(d => d.name))
  const b49Names = new Set(origProtoDefinitions.call(root.tools, agents[49]).map(d => d.name))
  assert.equal(b0Names.has('list_bots'), true)
  assert.equal(b0Names.has('ask_user_question'), false)
  assert.equal(b0Names.has('subagent'), false)
  assert.equal(b49Names.has('list_bots'), true)
  assert.equal(b49Names.has('ask_user_question'), false)
  assert.equal(b49Names.has('subagent'), false)

  // Phase 2: External burst of 50 global MCP/plugin tools registered synchronously across 50 bots:
  // - Bots 0..4 have Notion connector off
  // - Bots 5..9 have plugin prefix `acme_` + exact `danger_op` denied
  // - Bots 10..11 are background tasks
  // - Bots 12..49 have no masks active (must stay on zero-enumeration fast path)
  const offConnectorBots = new Set(['b0', 'b1', 'b2', 'b3', 'b4'])
  const offPluginBots = new Set(['b5', 'b6', 'b7', 'b8', 'b9'])
  host.rt.connectorOffFor = botId => (offConnectorBots.has(botId) ? ['mcp__notion__'] : [])
  host.rt.pluginDeniedRules = botId => (offPluginBots.has(botId)
    ? { prefixes: ['acme_'], exact: ['danger_op'], scopedDenied: new Set(), protectedTools: new Set() }
    : { prefixes: [], exact: [], scopedDenied: new Set(), protectedTools: new Set() })
  host.rt.taskOwners.set('b10', { botId: 'b10' })
  host.rt.taskOwners.set('b11', { botId: 'b11' })

  realSchemasCalls = 0
  realDefinitionsCalls = 0
  globalDefinitionsCalls = 0
  shellRefreshCalls = 0
  notifyCalls = 0

  for (let i = 0; i < 20; i++) root.tools.register(makeDummyTool(`mcp__notion__t${i}`))
  for (let i = 0; i < 20; i++) root.tools.register(makeDummyTool(`acme_t${i}`))
  root.tools.register(makeDummyTool('danger_op'))
  for (let i = 0; i < 9; i++) root.tools.register(makeDummyTool(`other_t${i}`))

  // Before microtask flush: newly added denied global tools are already masked
  // synchronously while the full reapply pass stays coalesced!
  assert.equal(shellRefreshCalls, 0, '50 synchronous tools/change events must coalesce instead of running synchronously 50 times')
  assert.equal(notifyCalls, 0, 'notifications must coalesce until microtask flush')
  assert.equal(realDefinitionsCalls, 0, 'no per-bot definition enumeration runs inside the synchronous burst')
  assert.equal(origProtoDefinitions.call(root.tools, agents[0]).some(d => d.name.startsWith('mcp__notion__t')), false, 'connector-off bot masks newly registered notion tools synchronously before microtask')
  assert.equal(origProtoDefinitions.call(root.tools, agents[5]).some(d => d.name.startsWith('acme_t') || d.name === 'danger_op'), false, 'plugin-denied bot masks newly registered plugin tools synchronously before microtask')

  await Promise.resolve()

  assert.equal(realSchemasCalls, 0, 'coalesced burst reapply must never call deep-cloning ToolsService.schemas()')
  assert.equal(shellRefreshCalls, BOT_COUNT, `coalesced burst runs reapplyToolMasks exactly once across ${BOT_COUNT} bots (got ${shellRefreshCalls})`)
  assert.equal(realDefinitionsCalls, 12, `only the 12 bots with active connector/plugin/task rules enumerate tools once each (got ${realDefinitionsCalls})`)
  assert.equal(globalDefinitionsCalls, 50, `global name diff reads once per external registration, independent of bot count (got ${globalDefinitionsCalls})`)
  assert.equal(notifyCalls, 1, `all 50 external registrations + resulting restrict() calls coalesce into 1 notification (got ${notifyCalls})`)

  // Verify masking correctness across all four bot classes.
  const b0After = new Set(origProtoDefinitions.call(root.tools, agents[0]).map(d => d.name))
  const b5After = new Set(origProtoDefinitions.call(root.tools, agents[5]).map(d => d.name))
  const b10After = new Set(origProtoDefinitions.call(root.tools, agents[10]).map(d => d.name))
  const b49After = new Set(origProtoDefinitions.call(root.tools, agents[49]).map(d => d.name))

  assert.equal(b0After.has('mcp__notion__t0'), false, 'connector-off bot masks newly registered notion tools')
  assert.equal(b0After.has('mcp__notion__t19'), false)
  assert.equal(b0After.has('acme_t0'), true)
  assert.equal(b0After.has('other_t0'), true)

  assert.equal(b5After.has('acme_t0'), false, 'plugin-denied bot masks newly registered acme_ tools')
  assert.equal(b5After.has('acme_t19'), false)
  assert.equal(b5After.has('danger_op'), false, 'plugin-denied bot masks exact denied tool')
  assert.equal(b5After.has('mcp__notion__t0'), true)

  assert.equal(b10After.has('browser_handoff'), false, 'task bot masks task-hidden global tools')
  assert.equal(b10After.has('schedule_create'), false)
  assert.equal(b10After.has('mcp__notion__t0'), true)

  assert.equal(b49After.has('mcp__notion__t0'), true, 'clean bot sees all newly registered tools')
  assert.equal(b49After.has('acme_t0'), true)
  assert.equal(b49After.has('danger_op'), true)
  assert.equal(b49After.has('other_t8'), true)
})

test('#3000 addTeamTool, removeTeamTool, syncScopedTools, and unscope batch synchronous tools/change without fan-out', async (t) => {
  const BOT_COUNT = 20
  const host = createFakeHost(BOT_COUNT)
  t.after(async () => {
    host.rt.removeTeamTool('burst_extra_tool')
    await host.stop()
  })
  await host.rt.load()

  let shellRefreshCalls = 0
  let notifyCalls = 0
  host.rt.refreshShellShadows = () => { shellRefreshCalls += 1 }
  host.rt.notifyLocalAgentToolsChanged = () => { notifyCalls += 1 }
  host.rt.connectorOffFor = () => []

  for (let i = 0; i < BOT_COUNT; i++) {
    host.rt.hideBotUnusedTools(host.agentOf(`b${i}`))
  }
  await Promise.resolve()

  shellRefreshCalls = 0
  notifyCalls = 0
  host.resetSchemaReads()

  host.rt.addTeamTool(makeDummyTool('burst_extra_tool'))
  await Promise.resolve()
  assert.equal(shellRefreshCalls, 0, 'addTeamTool must not fan out reapplyToolMasks()')
  assert.equal(host.getSchemaReads(), 0, 'addTeamTool must not trigger schema reads')
  assert.equal(notifyCalls, 1, 'addTeamTool coalesces 20 bot registrations into 1 notification')

  notifyCalls = 0
  host.rt.removeTeamTool('burst_extra_tool')
  await Promise.resolve()
  assert.equal(shellRefreshCalls, 0, 'removeTeamTool must not fan out reapplyToolMasks()')
  assert.equal(host.getSchemaReads(), 0)
  assert.equal(notifyCalls, 1, 'removeTeamTool coalesces 20 disposals into 1 notification')

  notifyCalls = 0
  host.rt.syncScopedTools()
  await Promise.resolve()
  assert.equal(shellRefreshCalls, 0, 'syncScopedTools must not fan out reapplyToolMasks()')
  assert.equal(host.getSchemaReads(), 0)
  assert.ok(notifyCalls <= 1)

  // Disposing one agent (unscope) must not fan out reapplyToolMasks() across remaining 19 bots.
  notifyCalls = 0
  for (const fn of host.ctx.listeners.get('agent/disposed') ?? []) fn({ agent: host.agentOf('b19') })
  await Promise.resolve()
  assert.equal(shellRefreshCalls, 0, 'unscope on agent/disposed must not fan out reapplyToolMasks()')
  assert.equal(host.getSchemaReads(), 0)
  assert.equal(notifyCalls, 1)
})

test('#3000 shared per-agent served reader avoids duplicate reads across overlapping masks and clearing masks reads 0 schemas', async (t) => {
  const host = createFakeHost(2)
  t.after(host.stop)
  await host.rt.load()

  host.rt.connectorOffFor = botId => (botId === 'b0' ? ['mcp__notion__'] : [])
  host.rt.pluginDeniedRules = botId => (botId === 'b0'
    ? { prefixes: ['acme_'], exact: ['danger_op'], scopedDenied: new Set(), protectedTools: new Set() }
    : { prefixes: [], exact: [], scopedDenied: new Set(), protectedTools: new Set() })
  host.rt.taskOwners.set('b0', { botId: 'b0' })

  host.resetSchemaReads()
  host.rt.hideBotUnusedTools(host.agentOf('b0'))
  assert.equal(host.getSchemaReads(), 1, 'initial hideBotUnusedTools with hidden + task + connector + plugin masks reads served names only once')

  const deniedForB0 = new Set(host.restricted.filter(e => e.sessionId === 'b0').flatMap(e => e.deny))
  assert.equal(deniedForB0.has('ask_user_question'), true)
  assert.equal(deniedForB0.has('browser_handoff'), true)
  assert.equal(deniedForB0.has('mcp__notion__search'), true)
  assert.equal(deniedForB0.has('acme_ping'), true)
  assert.equal(deniedForB0.has('danger_op'), true)

  // Clearing connector, plugin, and task rules lifts all restrictions with 0 schema reads!
  host.rt.connectorOffFor = () => []
  host.rt.pluginDeniedRules = () => ({ prefixes: [], exact: [], scopedDenied: new Set(), protectedTools: new Set() })
  host.rt.taskOwners.delete('b0')
  host.resetSchemaReads()
  host.rt.reapplyToolMasks()
  assert.equal(host.getSchemaReads(), 0, 'lifting cleared connector/plugin/task masks must not enumerate served tools')

  const afterClear = new Set(host.restricted.filter(e => e.sessionId === 'b0').flatMap(e => e.deny))
  assert.equal(afterClear.has('browser_handoff'), false)
  assert.equal(afterClear.has('mcp__notion__search'), false)
  assert.equal(afterClear.has('acme_ping'), false)
  assert.equal(afterClear.has('danger_op'), false)
  assert.equal(afterClear.has('ask_user_question'), true, 'hidden tool mask remains intact')
})

test('#3000 explicit reapplyToolMasks cancels pending microtask, cleans inactive agents, and ctx.dispose cancels pending flush', async (t) => {
  const host = createFakeHost(3)
  t.after(host.stop)
  await host.rt.load()

  let shellRefreshCalls = 0
  let notifyCalls = 0
  host.rt.refreshShellShadows = () => { shellRefreshCalls += 1 }
  host.rt.notifyLocalAgentToolsChanged = () => { notifyCalls += 1 }
  host.rt.connectorOffFor = botId => (botId === 'b0' ? ['mcp__notion__'] : [])

  const a0 = host.agentOf('b0')
  const a1 = host.agentOf('b1')
  host.rt.hideBotUnusedTools(a0)
  host.rt.hideBotUnusedTools(a1)

  // Mark b1 inactive without emitting agent/disposed.
  a1.ctx.fiber.disposed = true

  // Register a new global tool (schedules microtask), then synchronously call reapplyToolMasks().
  shellRefreshCalls = 0
  notifyCalls = 0
  host.ctx.tools.register({ name: 'mcp__notion__late' })
  assert.equal(shellRefreshCalls, 0)

  host.rt.reapplyToolMasks()
  // Only live b0 gets refreshed; inactive b1 is unscoped and skipped.
  assert.equal(shellRefreshCalls, 1)
  assert.equal(notifyCalls, 1)
  assert.equal(host.restricted.some(e => e.sessionId === 'b0' && e.deny.includes('mcp__notion__late')), true)
  assert.equal(host.scoped.some(e => e.sessionId === 'b1'), false, 'inactive agent is unscoped during reapplyToolMasks')

  // Pending microtask was cancelled by the synchronous reapplyToolMasks(), so flushing does no duplicate work.
  await Promise.resolve()
  assert.equal(shellRefreshCalls, 1)
  assert.equal(notifyCalls, 1)

  // Re-entrant reapplyToolMasks() triggered mid-pass coalesces into one follow-up pass instead of recursing.
  let reentered = false
  let depth = 0
  let maxDepth = 0
  host.rt.refreshShellShadows = () => {
    shellRefreshCalls += 1
    depth += 1
    if (depth > maxDepth) maxDepth = depth
    try {
      if (!reentered) {
        reentered = true
        host.rt.reapplyToolMasks()
        host.rt.reapplyToolMasks()
      }
    } finally {
      depth -= 1
    }
  }
  shellRefreshCalls = 0
  host.rt.reapplyToolMasks()
  assert.equal(maxDepth, 1, 're-entrant reapplyToolMasks must not recurse synchronously')
  assert.equal(shellRefreshCalls, 2, 'multiple re-entrant calls coalesce into one follow-up pass')

  // Scheduling another tools/change and disposing ctx immediately must cancel the pending flush.
  shellRefreshCalls = 0
  notifyCalls = 0
  host.emitToolsChange()
  await host.ctx.dispose()
  await Promise.resolve()
  assert.equal(shellRefreshCalls, 0, 'disposed context must not run queued reapply microtask')
  assert.equal(notifyCalls, 0, 'disposed context must not emit notifications on queued microtask')
})

test('#3000 overlapping mask lift keeps tools masked by earlier masks in one pass', async (t) => {
  const host = createFakeHost(2)
  const root = new Context()
  t.after(async () => {
    await root.fiber.dispose()
    await host.stop()
  })

  await host.rt.load()
  await mountAgentLoopTestDependencies(root)
  for (const name of ['ask_user_question', 'subagent', 'browser_handoff', 'schedule_create', 'mcp__notion__search', 'acme_ping']) {
    root.tools.register(makeDummyTool(name))
  }
  class NoopAdapter extends LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } } }
    async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } }
  }
  root.llm.registerAdapter(['overlap-test'], new NoopAdapter())
  await mountAgentLoopTestHarness(root)
  host.ctx.tools = root.tools
  root.on('tools/change', () => {
    for (const fn of host.ctx.listeners.get('tools/change') ?? []) fn()
  })

  const a0 = await root.agentLoop.create(SessionId('b0'), { provider: 'overlap-test', model: 'test' })
  const visible = () => new Set(root.tools.definitions(a0).map(d => d.name))

  // Case 1: plugin hides mcp__notion__search -> connector turns off mcp__notion__ -> plugin lifts (full clear).
  host.rt.connectorOffFor = () => []
  host.rt.pluginDeniedRules = botId => (botId === 'b0'
    ? { prefixes: ['mcp__notion__'], exact: ['acme_ping'], scopedDenied: new Set(), protectedTools: new Set() }
    : { prefixes: [], exact: [], scopedDenied: new Set(), protectedTools: new Set() })
  host.rt.hideBotUnusedTools(a0)
  assert.equal(visible().has('mcp__notion__search'), false)
  assert.equal(visible().has('acme_ping'), false)

  // Connector turns off mcp__notion__ while plugin still hides mcp__notion__search.
  host.rt.connectorOffFor = botId => (botId === 'b0' ? ['mcp__notion__'] : [])
  host.rt.reapplyToolMasks()
  assert.equal(visible().has('mcp__notion__search'), false)

  // Partial plugin lift (removes mcp__notion__ prefix, keeps exact acme_ping):
  // connector mask must immediately pick up mcp__notion__search in the same pass!
  host.rt.pluginDeniedRules = botId => (botId === 'b0'
    ? { prefixes: [], exact: ['acme_ping'], scopedDenied: new Set(), protectedTools: new Set() }
    : { prefixes: [], exact: [], scopedDenied: new Set(), protectedTools: new Set() })
  host.rt.reapplyToolMasks()
  assert.equal(visible().has('mcp__notion__search'), false, 'partial plugin lift must not re-expose connector-denied tool')
  assert.equal(visible().has('acme_ping'), false, 'remaining plugin exact denial stays active')

  // Full plugin clear via hideBotUnusedTools: mcp__notion__search stays masked by connector, acme_ping returns.
  host.rt.pluginDeniedRules = () => ({ prefixes: [], exact: [], scopedDenied: new Set(), protectedTools: new Set() })
  host.rt.hideBotUnusedTools(a0)
  assert.equal(visible().has('mcp__notion__search'), false, 'full plugin clear must keep connector-denied tool masked')
  assert.equal(visible().has('acme_ping'), true, 'non-connector tool becomes visible after plugin clear')

  // Case 2: connector hides schedule_create -> bot enters task mode -> connector turns back on -> task mask keeps schedule_create hidden.
  host.rt.connectorOffFor = botId => (botId === 'b0' ? ['schedule_'] : [])
  host.rt.reapplyToolMasks()
  assert.equal(visible().has('schedule_create'), false)

  host.rt.taskOwners.set('b0', { botId: 'b0' })
  host.rt.reapplyToolMasks()
  assert.equal(visible().has('schedule_create'), false)

  host.rt.connectorOffFor = () => []
  host.rt.reapplyToolMasks()
  assert.equal(visible().has('schedule_create'), false, 'lifting connector mask must keep task-hidden global tool masked')
})

test('#3000 re-entrant external global tools/change during withToolMutation masks other bots and broadcasts notification', async (t) => {
  for (const listenerOrder of ['before-dsbot', 'after-dsbot']) {
    const home = mkdtempSync(join(tmpdir(), 'dsb-3000-reentrant-'))
    writeFileSync(join(home, 'state.json'), JSON.stringify(makeTeam(2)))
    const root = new Context()
    t.after(async () => {
      await root.fiber.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    })

    await mountAgentLoopTestDependencies(root)
    root.tools.register(makeDummyTool('ask_user_question'))
    class NoopAdapter extends LlmAdapter {
      async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } } }
      async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } }
    }
    root.llm.registerAdapter(['reentrant-test'], new NoopAdapter())
    await mountAgentLoopTestHarness(root)

    let armed = false
    const externalToolName = `mcp__notion__reentrant_${listenerOrder.replaceAll('-', '_')}`
    const attachExternalListener = () => root.on('tools/change', () => {
      if (!armed) return
      armed = false
      root.tools.register(makeDummyTool(externalToolName))
    })

    if (listenerOrder === 'before-dsbot') attachExternalListener()

    const ctx = fakeContext()
    ctx.tools = root.tools
    ctx.on = (name, listener) => (name === 'tools/change' ? root.on(name, listener) : () => {})
    const rt = createRuntime(ctx, { home })
    t.after(async () => { await ctx.dispose() })
    await rt.load()

    if (listenerOrder === 'after-dsbot') attachExternalListener()

    const notifiedTargets = []
    rt.notifyLocalAgentToolsChanged = (sessionId) => { notifiedTargets.push(sessionId) }
    rt.connectorOffFor = botId => (botId === 'b1' ? ['mcp__notion__'] : [])

    const agentA = await root.agentLoop.create(SessionId('b0'), { provider: 'reentrant-test', model: 'test' })
    const agentB = await root.agentLoop.create(SessionId('b1'), { provider: 'reentrant-test', model: 'test' })

    // Scope Bot B first with mcp__notion__ connector off.
    rt.hideBotUnusedTools(agentB)
    notifiedTargets.length = 0

    // Arm the external listener so it synchronously registers a global mcp__notion__* tool
    // while Bot A's hideBotUnusedTools() is inside withToolMutation('b0', ...).
    armed = true
    rt.hideBotUnusedTools(agentA)
    assert.equal(armed, false, `[${listenerOrder}] external listener must fire synchronously inside Bot A mutation`)
    await Promise.resolve()

    const b1Visible = new Set(root.tools.definitions(agentB).map(d => d.name))
    const b0Visible = new Set(root.tools.definitions(agentA).map(d => d.name))
    assert.equal(b0Visible.has(externalToolName), true, `[${listenerOrder}] Bot A sees newly registered global tool`)
    assert.equal(b1Visible.has(externalToolName), false, `[${listenerOrder}] Bot B with connector off must mask re-entrant global tool`)
    assert.equal(notifiedTargets.includes(undefined), true, `[${listenerOrder}] re-entrant global tool must trigger broadcast notifyLocalAgentToolsChanged()`)
  }
})

test('#3000 re-entrant reapplyToolMasks inside notifyLocalAgentToolsChanged runs without dropping or recursing', async (t) => {
  const host = createFakeHost(2)
  t.after(host.stop)
  await host.rt.load()

  let connectorOff = false
  host.rt.connectorOffFor = botId => (botId === 'b0' && connectorOff ? ['mcp__notion__'] : [])
  const a0 = host.agentOf('b0')
  host.rt.hideBotUnusedTools(a0)

  let refreshCount = 0
  let activeDepth = 0
  let maxDepth = 0
  host.rt.refreshShellShadows = () => {
    refreshCount += 1
    activeDepth += 1
    if (activeDepth > maxDepth) maxDepth = activeDepth
    activeDepth -= 1
  }

  let notifyCount = 0
  let triggered = false
  host.rt.notifyLocalAgentToolsChanged = () => {
    notifyCount += 1
    if (!triggered) {
      triggered = true
      connectorOff = true
      // Multiple synchronous re-entrant requests from inside notify must coalesce and run!
      host.rt.reapplyToolMasks()
      host.rt.reapplyToolMasks()
    }
  }

  // Register a global tool and explicitly run reapplyToolMasks() so notifyLocalAgentToolsChanged fires.
  host.ctx.tools.register({ name: 'mcp__notion__from_notify' })
  host.rt.reapplyToolMasks()

  assert.equal(maxDepth, 1, 're-entrant reapply inside notifyLocalAgentToolsChanged must not recurse synchronously')
  assert.equal(refreshCount, 2, 'follow-up reapply pass queued inside notifyLocalAgentToolsChanged must execute')
  assert.equal(notifyCount, 2, 'follow-up pass that applied new masks emits its own notification')
  assert.equal(
    host.restricted.some(e => e.sessionId === 'b0' && e.deny.includes('mcp__notion__from_notify')),
    true,
    'connector mask toggled inside notifyLocalAgentToolsChanged must be applied before reapplyToolMasks returns',
  )
})

test('#3000 real Cordis plugin fork.dispose() and root.fiber.dispose() suppress queued microtask reapply before async disposers run', async (t) => {
  for (const mode of ['fork-dispose', 'root-dispose']) {
    const home = mkdtempSync(join(tmpdir(), `dsb-3000-cordis-${mode}-`))
    writeFileSync(join(home, 'state.json'), JSON.stringify(makeTeam(1)))
    const root = new Context()
    t.after(async () => {
      await root.fiber.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    })

    await mountAgentLoopTestDependencies(root)
    class NoopAdapter extends LlmAdapter {
      async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } } }
      async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } }
    }
    root.llm.registerAdapter(['cordis-dispose-test'], new NoopAdapter())
    await mountAgentLoopTestHarness(root)

    let rt
    const fork = root.plugin({
      name: `ds-bot-dispose-${mode}`,
      inject: ['tools', 'systemPrompt', 'llm'],
      apply(pluginCtx) {
        const base = fakeContext()
        const wired = Object.create(pluginCtx, {
          get: { value: name => pluginCtx.get(name) ?? base.get(name) },
          connection: { value: base.connection },
          workspaceRegistry: {
            value: {
              get: id => (id === 'w1' ? { id: 'w1', path: '/team' } : undefined),
              list: () => [{ id: 'w1', path: '/team' }],
              resolveByPath: async () => undefined,
              create: async path => ({ id: 'w1', path }),
              archiveSession: async () => {},
            },
          },
          sessionController: {
            value: {
              create: async () => ({ sessionId: 'extra' }),
              resolveAgent: async () => ({ agent: undefined }),
              selectModel: async () => {},
              page: async () => ({ records: [], hasMore: false }),
            },
          },
          sessionTitle: { value: { rename: async () => {} } },
          sessions: { value: { flush: async () => {} } },
        })
        rt = createRuntime(wired, { home })
      },
    })
    await fork.await()
    await rt.load()

    const agent = await root.agentLoop.create(SessionId('b0'), { provider: 'cordis-dispose-test', model: 'test' })
    rt.hideBotUnusedTools(agent)

    let shellRefreshCalls = 0
    let notifyCalls = 0
    rt.refreshShellShadows = () => { shellRefreshCalls += 1 }
    rt.notifyLocalAgentToolsChanged = () => { notifyCalls += 1 }

    // Synchronously register a global tool (queues microtask) and IMMEDIATELY start Cordis disposal
    // without awaiting — Cordis runs async disposers after Promise.resolve(), AFTER our microtask!
    root.tools.register(makeDummyTool(`late_tool_${mode.replaceAll('-', '_')}`))
    const disposing = mode === 'fork-dispose' ? fork.dispose() : root.fiber.dispose()

    // Flush the microtask queue BEFORE disposal completes, then await disposal.
    await Promise.resolve()
    await disposing

    assert.equal(shellRefreshCalls, 0, `[${mode}] queued reapply microtask must not run after Cordis disposal starts`)
    assert.equal(notifyCalls, 0, `[${mode}] queued reapply microtask must not notify after Cordis disposal starts`)
  }
})

test('#3000 unscope prompt context cleanup does not consume self-tool budget for re-entrant global tools', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tools-unscope-ctx-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(makeTeam(2)))

  const root = new Context()
  t.after(async () => {
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  await mountAgentLoopTestDependencies(root)
  class NoopAdapter extends LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } } }
    async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } }
  }
  root.llm.registerAdapter(['unscope-ctx-test'], new NoopAdapter())
  await mountAgentLoopTestHarness(root)

  const base = fakeContext()
  const wired = Object.create(root, {
    get: { value: name => root.get(name) ?? base.get(name) },
    connection: { value: base.connection },
    workspaceRegistry: {
      value: {
        get: id => (id === 'w1' ? { id: 'w1', path: '/team' } : undefined),
        list: () => [{ id: 'w1', path: '/team' }],
        resolveByPath: async () => undefined,
        create: async path => ({ id: 'w1', path }),
        archiveSession: async () => {},
      },
    },
    sessionController: {
      value: {
        create: async () => ({ sessionId: 'extra' }),
        resolveAgent: async () => ({ agent: undefined }),
        selectModel: async () => {},
        page: async () => ({ records: [], hasMore: false }),
      },
    },
    sessionTitle: { value: { rename: async () => {} } },
    sessions: { value: { flush: async () => {} } },
  })
  const rt = createRuntime(wired, { home })
  await rt.load()
  rt.connectorOffFor = botId => (botId === 'b1' ? ['notion_'] : [])

  const origShadowShells = rt.shadowShells
  let shellDisposerInjected = false
  rt.shadowShells = (agent) => {
    const cleanups = origShadowShells?.(agent) ?? []
    if (agent.session?.id !== 'b0') return cleanups
    return [...cleanups, () => {
      if (shellDisposerInjected) return
      shellDisposerInjected = true
      root.tools.register(makeDummyTool('notion_pages'))
    }]
  }

  const a0 = await root.agentLoop.create(SessionId('b0'), { provider: 'unscope-ctx-test', model: 'test' })
  const a1 = await root.agentLoop.create(SessionId('b1'), { provider: 'unscope-ctx-test', model: 'test' })
  rt.hideBotUnusedTools(a0)
  rt.hideBotUnusedTools(a1)

  const notifications = []
  rt.notifyLocalAgentToolsChanged = (sid) => { notifications.push(sid) }

  let injected = false
  root.on('system-prompt/change', () => {
    if (injected) return
    injected = true
    root.tools.register(makeDummyTool('notion_search'))
  })

  // Unscoping b0 runs non-tool disposers (shadowShells + systemPrompt contexts) without granting
  // a self-tool budget, so re-entrant global tool registrations must still mask b1 and broadcast.
  root.emit('agent/disposed', { agent: a0 })
  await Promise.resolve()

  assert.equal(injected, true, 'system-prompt/change must fire during unscope')
  assert.equal(shellDisposerInjected, true, 'shadowShells cleanup must fire during unscope')
  const globalNames = new Set(root.tools.definitions().map(d => d.name))
  assert.equal(globalNames.has('notion_search'), true, 're-entrant global tool from prompt cleanup must exist on root')
  assert.equal(globalNames.has('notion_pages'), true, 're-entrant global tool from shadowShells cleanup must exist on root')
  const b1Names = new Set(root.tools.definitions(a1).map(d => d.name))
  assert.equal(b1Names.has('notion_search'), false, 'Bot B with notion_ off must mask global tool registered during Bot A prompt cleanup')
  assert.equal(b1Names.has('notion_pages'), false, 'Bot B with notion_ off must mask global tool registered during Bot A shadowShells cleanup')
  assert.ok(notifications.includes(undefined), 're-entrant global tool must trigger broadcast notifyLocalAgentToolsChanged()')
})

test('#3000 newly registered global tool is denied synchronously at sync return and in pre-queued continuations while full reapply coalesces', async (t) => {
  const host = createFakeHost(2)
  t.after(host.stop)
  await host.rt.load()

  host.rt.connectorOffFor = botId => (botId === 'b0' ? ['mcp__notion__'] : [])
  host.rt.hideBotUnusedTools(host.agentOf('b0'))
  host.rt.hideBotUnusedTools(host.agentOf('b1'))
  await Promise.resolve()

  const denied = name => host.restricted.some(entry => entry.sessionId === 'b0' && entry.deny.includes(name))
  let notifyCalls = 0
  let shellRefreshes = 0
  host.rt.notifyLocalAgentToolsChanged = () => { notifyCalls += 1 }
  host.rt.refreshShellShadows = () => { shellRefreshes += 1 }

  let continuationDenied = null
  const pending = Promise.resolve().then(() => {
    continuationDenied = denied('mcp__notion__burst')
  })

  notifyCalls = 0
  shellRefreshes = 0
  host.ctx.tools.register({ name: 'mcp__notion__burst' })
  assert.equal(denied('mcp__notion__burst'), true, 'connector-off global tool is denied synchronously before register() returns')
  assert.equal(shellRefreshes, 0, 'full reapply stays coalesced until a barrier or the microtask')
  assert.equal(notifyCalls, 0, 'notifications wait for a barrier or the microtask')

  host.rt.flushPendingToolMasks()
  assert.equal(shellRefreshes, 2, 'flushPendingToolMasks flushes the deferred full reapply synchronously')
  assert.equal(notifyCalls, 1, 'one local CLI notification for the flushed burst')

  await pending
  assert.equal(continuationDenied, true, 'pre-queued Promise continuation sees the mask without calling flushPendingToolMasks')
  await Promise.resolve()
  assert.equal(shellRefreshes, 2, 'the cancelled microtask does not run a second pass')
  assert.equal(notifyCalls, 1, 'the cancelled microtask does not notify again')
})

test('#3000 assemble, pre-step, llm/stream, and agent/created flush deferred reapply barriers while denials land synchronously', async (t) => {
  const host = createFakeHost(2)
  t.after(host.stop)
  await host.rt.load()

  host.rt.connectorOffFor = botId => (botId === 'b0' ? ['mcp__notion__'] : [])
  const a0 = host.agentOf('b0')
  const a1 = host.agentOf('b1')
  host.rt.hideBotUnusedTools(a0)
  host.rt.hideBotUnusedTools(a1)
  await Promise.resolve()

  const denied = name => host.restricted.some(entry => entry.sessionId === 'b0' && entry.deny.includes(name))
  let shellRefreshes = 0
  host.rt.refreshShellShadows = () => { shellRefreshes += 1 }
  const assemble = host.ctx.listeners.get('system-prompt/assemble').find(fn => fn.name === 'scopeTeamTools')
  const preStep = host.ctx.listeners.get('agent/pre-step').find(fn => fn.name === 'flushToolMasks')
  const stream = host.ctx.listeners.get('llm/stream').find(fn => fn.name === 'plainConnectorSchemas')
  const created = host.ctx.listeners.get('agent/created').find(fn => String(fn).includes('hideBotUnusedTools(agent)'))
  assert.equal(typeof assemble, 'function')
  assert.equal(typeof preStep, 'function')
  assert.equal(typeof stream, 'function')
  assert.equal(typeof created, 'function')

  shellRefreshes = 0
  host.ctx.tools.register({ name: 'mcp__notion__assemble' })
  assert.equal(denied('mcp__notion__assemble'), true)
  assert.equal(shellRefreshes, 0)
  await assemble({}, { agent: a1 }, async () => ({ tools: [] }))
  assert.equal(shellRefreshes, 2, 'assemble flushes deferred full reapply before next()')

  shellRefreshes = 0
  host.ctx.tools.register({ name: 'mcp__notion__prestep' })
  assert.equal(denied('mcp__notion__prestep'), true)
  assert.equal(shellRefreshes, 0)
  await preStep({ agent: a1 }, async () => ({ kind: 'enter' }))
  assert.equal(shellRefreshes, 2, 'agent/pre-step flushes deferred full reapply before next()')

  shellRefreshes = 0
  host.ctx.tools.register({ name: 'mcp__notion__stream' })
  assert.equal(denied('mcp__notion__stream'), true)
  assert.equal(shellRefreshes, 0)
  stream({ tools: [{ name: 'list_bots', parameters: { type: 'object' } }] }, () => 'next')
  assert.equal(shellRefreshes, 2, 'llm/stream flushes deferred full reapply before rewriting schemas')

  shellRefreshes = 0
  host.ctx.tools.register({ name: 'mcp__notion__created' })
  assert.equal(denied('mcp__notion__created'), true)
  assert.equal(shellRefreshes, 0)
  await created({ agent: a1 })
  assert.equal(shellRefreshes, 2, 'agent/created flushes deferred full reapply before hideBotUnusedTools')
})

test('#3000 external tools/change during reapply loops until clean and notifies once', async (t) => {
  const host = createFakeHost(2)
  t.after(host.stop)
  await host.rt.load()

  host.rt.connectorOffFor = botId => (botId === 'b0' ? ['mcp__notion__'] : [])
  host.rt.hideBotUnusedTools(host.agentOf('b0'))
  host.rt.hideBotUnusedTools(host.agentOf('b1'))
  await Promise.resolve()

  let notifyCalls = 0
  host.rt.notifyLocalAgentToolsChanged = () => { notifyCalls += 1 }

  let injected = false
  host.rt.refreshShellShadows = (agent) => {
    if (injected || agent.session?.id !== 'b1') return
    injected = true
    host.ctx.tools.register({ name: 'mcp__notion__mid_pass' })
  }

  notifyCalls = 0
  host.rt.reapplyToolMasks()
  assert.equal(injected, true, 'Bot b1 refresh injects a global tool after Bot b0 was already visited')
  assert.equal(
    host.restricted.some(entry => entry.sessionId === 'b0' && entry.deny.includes('mcp__notion__mid_pass')),
    true,
    'already-visited Bot b0 is remasked in the same pass',
  )
  assert.equal(notifyCalls, 1, 'one local CLI notification for the whole round')
  await Promise.resolve()
  assert.equal(notifyCalls, 1, 'no follow-up microtask notification')
})
