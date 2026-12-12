import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { ToolBatchExecutionError, defineTool } from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { installBotCodeMode } from '../src/host/bot-code-mode.js'
import { fakeContext } from './fake-ctx.js'

const missingExecutors = ['@deepseek-ai/dsh-tool-executor-native', '@deepseek-ai/schemastery'].filter(name => {
  try {
    import.meta.resolve(name)
    return false
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
    return true
  }
})
const skip = missingExecutors.length > 0 && `code-mode requires DSH >= 0.2.2-rc.1; host lacks ${missingExecutors.join(', ')}`
const test = (name, fn) => nodeTest(name, { skip }, fn)
const { mountAgentLoopTestDependencies, provideWorkingDirectoryFixture } = skip ? {} : await import('@deepseek-ai/dsh-agent-loop-testkit')
const [{ NativeToolExecutor }, { renderToolsSdk }, { CodeModeExecutor, Config, capResultText, renderCompactSdk }, codeMode] = skip
  ? [{}, {}, {}, {}]
  : await Promise.all([
    import('@deepseek-ai/dsh-tool-executor-native'),
    import('@deepseek-ai/dsh-tool-executor-ptc').catch(() => ({ renderToolsSdk: undefined })),
    import('../src/host/code-mode.js'),
    import('../code-mode.js'),
  ])

nodeTest('the main plugin loads without the optional code-mode entry', async () => {
  const plugin = await import('../plugin.js')
  assert.equal(typeof plugin.apply, 'function')
})

nodeTest('the code-mode entry loads or reports its minimum host and missing packages', async () => {
  if (!skip) {
    assert.equal(typeof codeMode.apply, 'function')
    return
  }
  await assert.rejects(import('../code-mode.js'), error => {
    assert.match(error.message, /code-mode requires DSH >= 0\.2\.2-rc\.1/)
    for (const name of missingExecutors) assert.ok(error.message.includes(name))
    assert.notEqual(error.code, 'ERR_MODULE_NOT_FOUND')
    return true
  })
  const plugin = await import('../plugin.js')
  await assert.rejects(plugin.apply({}, { codeMode: { enabled: true } }), /code-mode requires DSH >= 0\.2\.2-rc\.1/)
})

const fixture = JSON.parse(readFileSync(new URL('./fixtures/code-mode-tools.json', import.meta.url)))
const definitions = fixture.map(tool => ({ ...tool, output: { schema: tool.output, render: () => [] } }))

async function boot(t, config, dependencies) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, dependencies)
  await provideWorkingDirectoryFixture(ctx)
  const executor = new CodeModeExecutor(ctx, config)
  t.after(() => executor.dispose())
  const events = []
  const agent = { ctx, session: { id: 'code-mode-test', header: { cwd: process.cwd() }, append(type, data) { const event = { seq: events.length, type, data }; events.push(event); return event } } }
  const register = (name, execute = async () => 'ok', options = {}) => ctx.tools.register(defineTool({
    name, description: name, parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute,
  }), options)
  const run = (calls, options = {}) => executor.execute({ calls, agent, log: { turn: 1, step: 1 }, signal: new AbortController().signal, ...options })
  return { ctx, executor, events, agent, register, run }
}

const call = (name, args = {}, id = name) => ({ type: 'tool-call', id, name, arguments: JSON.stringify(args) })
const program = code => call('run_code', { code, description: 'Test code mode' })
const content = result => result.results[0].result.content.map(block => block.text ?? '').join('\n')

test('code mode starts cleanly without ctx.ptcRuntime and registers the Bot team API with zero errors', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-code-mode-startup-'))
  const ctx = fakeContext({ services: { tools: {}, systemPrompt: {} } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  let route
  ctx.connection.fetch.register = definition => {
    if (definition.path === '/api/bot') route = definition
    return () => {}
  }
  ctx.plugin = async definition => {
    if (definition.inject.some(name => ctx.get(name) === undefined)) return
    await definition.apply(ctx)
  }
  const entry = await import('../plugin.js')
  await entry.apply(ctx, { home, diagnosticsFile: false, codeMode: { enabled: true } })
  assert.ok(route, 'the Bot team API must start without ctx.ptcRuntime')
  const response = await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint: 'diagnostics' }),
  }))
  const report = await response.json()
  assert.equal(report.ok, true)
  assert.match(report.value.markdown, /No host errors recorded/)
  assert.equal(ctx.registeredTools.has('run_code'), false)
})

test('the Bot switch scopes code-mode to owned Bot Agents and restores native execution on removal or unload', async t => {
  const { ctx, agent, register } = await boot(t)
  const fallback = ctx.tools.selectExecutor(agent)
  const owned = new Set([agent.session.id])
  const botScope = createScope(ctx, agent)
  agent.ctx = botScope.ctx
  t.after(() => botScope.dispose())
  const outsider = { session: { id: 'ordinary' } }
  const outsiderScope = createScope(ctx, outsider)
  outsider.ctx = outsiderScope.ctx
  t.after(() => outsiderScope.dispose())
  const groupRoom = { session: { id: 'group-room' } }
  const groupRoomScope = createScope(ctx, groupRoom)
  groupRoom.ctx = groupRoomScope.ctx
  t.after(() => groupRoomScope.dispose())
  register('read')
  let rt
  const mount = () => ctx.plugin({
    inject: codeMode.inject,
    apply(child) {
      rt = { ctx: child, isBotSession: id => owned.has(id), roomOf: id => id === 'group-room' ? {} : undefined, onSaved: () => () => {} }
      installBotCodeMode(rt, { ctx: child, plugin: codeMode, config: Config({}) })
    },
  })
  const fiber = mount()
  await fiber
  assert.doesNotThrow(() => rt.scopeCodeMode(undefined))
  rt.scopeCodeMode(outsider)
  assert.equal(ctx.tools.selectExecutor(outsider), fallback)
  assert.equal(ctx.tools.selectExecutor(agent), fallback)
  // Relay-only group room sessions stay on the ordinary native executor.
  rt.scopeCodeMode(groupRoom)
  assert.equal(ctx.tools.selectExecutor(groupRoom), fallback)
  rt.scopeCodeMode(agent)
  assert.ok(ctx.tools.selectExecutor(agent) instanceof CodeModeExecutor)
  const executor = ctx.tools.selectExecutor(agent)
  rt.scopeCodeMode(agent)
  assert.equal(ctx.tools.selectExecutor(agent), executor)
  assert.equal(ctx.tools.selectExecutor(undefined), fallback)
  const prompt = await ctx.systemPrompt.assemble({ scope: agent })
  assert.deepEqual(prompt.tools.map(tool => tool.name).sort(), ['read', 'run_code', 'wait_for_script'])
  owned.add('missing-scope')
  assert.throws(() => rt.scopeCodeMode({ ctx, session: { id: 'missing-scope' } }), /Agent registration scope/)
  owned.delete('missing-scope')
  // Losing Bot ownership restores native execution on the same live Session.
  owned.clear()
  await rt.scopeCodeMode(agent)
  assert.ok(ctx.tools.selectExecutor(agent) instanceof NativeToolExecutor)
  const nativePrompt = await ctx.systemPrompt.assemble({ scope: agent })
  assert.deepEqual(nativePrompt.tools.map(tool => tool.name), ['read'])
  assert.equal(nativePrompt.sections.some(section => section.name === 'tools:code-mode'), false)
  const afterRemove = await ctx.tools.execute({ calls: [call('read')], agent, signal: new AbortController().signal })
  assert.equal(content(afterRemove), 'ok')
  // Re-acquiring Bot ownership re-mounts CodeModeExecutor on the same live Session.
  owned.add(agent.session.id)
  rt.scopeCodeMode(agent)
  assert.ok(ctx.tools.selectExecutor(agent) instanceof CodeModeExecutor)
  // Unloading the plugin restores native execution on the same live Session.
  await fiber.dispose()
  assert.ok(ctx.tools.selectExecutor(agent) instanceof NativeToolExecutor)
  const afterUnload = await ctx.tools.execute({ calls: [call('read')], agent, signal: new AbortController().signal })
  assert.equal(content(afterUnload), 'ok')
  assert.equal(rt.scopeCodeMode, undefined)
  // Reloading code-mode cleanly takes over again from the restored native fallback.
  const reloaded = mount()
  await reloaded
  rt.scopeCodeMode(agent)
  assert.ok(ctx.tools.selectExecutor(agent) instanceof CodeModeExecutor)
  await reloaded.dispose()
  assert.ok(ctx.tools.selectExecutor(agent) instanceof NativeToolExecutor)
})

test('replacement Agents before disposal and delayed old agent/disposed events preserve the newer scope', async t => {
  const { ctx, register } = await boot(t)
  register('read')
  const makeAgent = (id) => {
    const agent = { session: { id } }
    const scope = createScope(ctx, agent)
    agent.ctx = scope.ctx
    t.after(() => scope.dispose())
    return agent
  }
  const oldAgent = makeAgent('bot-1')
  const newAgent = makeAgent('bot-1')
  let rt
  const fiber = ctx.plugin({
    inject: codeMode.inject,
    apply(child) {
      rt = { ctx: child, isBotSession: id => id === 'bot-1', onSaved: () => () => {} }
      installBotCodeMode(rt, { ctx: child, plugin: codeMode, config: Config({}) })
    },
  })
  await fiber
  t.after(() => fiber.dispose())
  rt.scopeCodeMode(oldAgent)
  assert.ok(ctx.tools.selectExecutor(oldAgent) instanceof CodeModeExecutor)
  // A newer Agent for the same Session replaces the old scope without throwing.
  assert.doesNotThrow(() => rt.scopeCodeMode(newAgent))
  const newExec = ctx.tools.selectExecutor(newAgent)
  assert.ok(newExec instanceof CodeModeExecutor)
  // Delayed disposal of the old Agent must not tear down the newer Agent's scope.
  ctx.emit('agent/disposed', { agent: oldAgent })
  assert.equal(ctx.tools.selectExecutor(newAgent), newExec)
  // Disposing the current Agent cleans up its scope without error.
  ctx.emit('agent/disposed', { agent: newAgent })
})

test('Bot code-mode omits an agent-scoped MCP tool while its connector prefix is disabled', async t => {
  const { ctx, agent } = await boot(t)
  const botScope = createScope(ctx, agent)
  agent.ctx = botScope.ctx
  t.after(() => botScope.dispose())
  const name = 'mcp__shared__search'
  const register = (child, toolName) => child.tools.register(defineTool({
    name: toolName, description: toolName, parameters: {},
    output: { schema: { type: 'string' }, render: () => [] },
    execute: async () => 'ok',
  }))
  await agent.ctx.plugin({
    inject: ['tools'],
    apply(child) {
      register(child, name)
      register(child, 'mcp__unrelated__search')
    },
  })
  let prefixes = []
  const fiber = ctx.plugin({
    inject: codeMode.inject,
    apply(child) {
      const rt = {
        ctx: child, isBotSession: id => id === agent.session.id,
        selfOf: () => 'bot', connectorOffFor: () => prefixes, onSaved: () => () => {},
      }
      installBotCodeMode(rt, { ctx: child, plugin: codeMode, config: Config({}) })
      rt.scopeCodeMode(agent)
    },
  })
  await fiber
  t.after(() => fiber.dispose())
  const assemble = () => ctx.systemPrompt.assemble({ agent, scope: agent })
  const sdk = prompt => prompt.sections.find(section => section.name === 'tools:code-mode').text
  assert.match(sdk(await assemble()), /shared:/)
  prefixes = ['mcp__shared__']
  const disabled = await assemble()
  assert.match(sdk(disabled), /unrelated:/)
  assert.doesNotMatch(sdk(disabled), /shared:/)
  assert.equal(disabled.tools.some(tool => tool.name === name), false)
})

test('releaseEntry catches scope.dispose rejections, logs via rt.warn, and avoids unhandled rejections', async t => {
  const { ctx, register } = await boot(t)
  register('read')
  const agent = { session: { id: 'bot-dispose-fail' } }
  const agentScope = createScope(ctx, agent)
  agent.ctx = agentScope.ctx
  t.after(() => agentScope.dispose())
  const owned = new Set(['bot-dispose-fail'])
  const warnings = []
  const unhandled = []
  const onUnhandled = reason => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))
  let rt
  let disposeCalled = false
  const plugin = {
    ...codeMode,
    apply(scopeCtx, config, options) {
      codeMode.apply(scopeCtx, config, options)
      const origDispose = scopeCtx.fiber.dispose.bind(scopeCtx.fiber)
      scopeCtx.fiber.dispose = async () => {
        disposeCalled = true
        await origDispose()
        throw new Error('dispose boom')
      }
    },
  }
  const fiber = ctx.plugin({
    inject: codeMode.inject,
    apply(child) {
      rt = {
        ctx: child,
        isBotSession: id => owned.has(id),
        onSaved: () => () => {},
        warn: (...args) => warnings.push(args.join(' ')),
      }
      installBotCodeMode(rt, { ctx: child, plugin, config: Config({}) })
    },
  })
  await fiber
  t.after(() => fiber.dispose())
  rt.scopeCodeMode(agent)
  assert.ok(ctx.tools.selectExecutor(agent) instanceof CodeModeExecutor)
  // Fire-and-forget release (as in sync / hideBotUnusedTools) must not produce an unhandled rejection.
  owned.clear()
  void rt.scopeCodeMode(agent)
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(disposeCalled, true)
  assert.equal(unhandled.length, 0)
  assert.ok(warnings.some(msg => msg.includes('dispose boom')))
  assert.ok(ctx.tools.selectExecutor(agent) instanceof NativeToolExecutor)
})

test('plugin.js mounts code-mode directly on Bot Agents without ptcRuntime and restores native execution on unload', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-code-mode-plugin-'))
  const root = new Context()
  t.after(async () => { await root.fiber.dispose(); rmSync(home, { recursive: true, force: true }) })
  await mountAgentLoopTestDependencies(root)
  await provideWorkingDirectoryFixture(root)
  root.tools.register(defineTool({
    name: 'read', description: 'read', parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute: async () => 'ok',
  }))
  const botAgent = { id: 'a', session: { id: 'a', header: { cwd: home }, requestHeader: () => undefined, deriveMessages: () => [] }, status: 'idle', followup() {}, steer() {}, inject() {}, cancel() {}, async whenIdle() {}, inbox: { nextStep: [], nextTurn: [], remove() {} } }
  let botScope
  await root.plugin({ inject: ['tools', 'systemPrompt'], apply(loopCtx) { botScope = createScope(loopCtx, botAgent) } })
  botAgent.ctx = botScope.ctx
  t.after(() => botScope.dispose())
  root.agents.register(botAgent)
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['a'],
    bots: { a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 } },
    rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0,
  }))
  let route
  for (const [svc, impl] of Object.entries({
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async () => ({ agent: botAgent }), selectModel: async () => {}, page: async () => ({ records: [], hasMore: false }) },
    sessionTitle: { rename: async () => {} },
    workspaceRegistry: { get: () => undefined, list: () => [], resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    connection: { fetch: { register: def => { if (def.path === '/api/bot') route = def; return () => {} } } },
  })) {
    if (root.get(svc) === undefined) { root.provide(svc); root.set(svc, impl) }
  }
  const entry = await import('../plugin.js')
  const botFiber = root.plugin(entry, { home, diagnosticsFile: false, github: false, codeMode: { enabled: true } })
  await botFiber
  for (let i = 0; i < 50 && route === undefined; i++) await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(route)
  const checkTeam = async () => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint: 'state', payload: {} }),
  }))).json()
  assert.equal((await checkTeam()).ok, true)
  // CodeModeExecutor mounts immediately on Bot Agents without needing ctx.ptcRuntime.
  for (let i = 0; i < 50 && !(root.tools.selectExecutor(botAgent) instanceof CodeModeExecutor); i++) await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(root.tools.selectExecutor(botAgent) instanceof CodeModeExecutor)
  // Disposing the Bot plugin restores native execution cleanly on the live Agent.
  await botFiber.dispose()
  assert.ok(root.tools.selectExecutor(botAgent) instanceof NativeToolExecutor)
  const res = await root.tools.execute({ calls: [call('read')], agent: botAgent, signal: new AbortController().signal })
  assert.equal(content(res), 'ok')
})

test('hideBotUnusedTools isolates scopeCodeMode errors without aborting team tool scoping or masks', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-code-mode-isolate-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['a'],
    bots: { a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 } },
    rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0,
  }))
  const ctx = fakeContext({ services: { tools: {}, systemPrompt: {} } })
  t.after(() => ctx.dispose())
  ctx.tools.schemas = () => [{ name: 'ask_user_question' }]
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, list: () => [], resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async () => ({}), selectModel: async () => {}, page: async () => ({ records: [], hasMore: false }) },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const { createRuntime } = await import('../index.js')
  const rt = createRuntime(ctx, { home, diagnosticsFile: false, github: false })
  await rt.load()
  const registered = []
  const restricted = []
  const agent = {
    id: 'a',
    session: { id: 'a', header: { cwd: home } },
    ctx: {
      tools: {
        register: def => { registered.push(def.name); return () => {} },
        restrict: filter => { restricted.push(...(filter.deny ?? [])); return () => {} },
      },
      effect: fn => fn?.(),
      on: () => () => {},
    },
  }
  const warned = []
  rt.warn = (...args) => warned.push(args.join(' '))
  rt.scopeCodeMode = () => { throw new Error('scope boom') }
  assert.doesNotThrow(() => rt.hideBotUnusedTools(agent))
  assert.ok(warned.some(msg => msg.includes('scope boom')))
  assert.ok(registered.includes('list_bots'), 'team tools must still be registered')
  assert.ok(restricted.includes('ask_user_question'), 'hidden tools must still be restricted')
})

test('hybrid describes native tools plus run_code and wait_for_script; code-only describes only run_code and wait_for_script', async t => {
  const hybrid = await boot(t)
  assert.deepEqual(
    hybrid.executor.describe(definitions).schemas.map(tool => tool.name),
    [...fixture.map(tool => tool.name), 'run_code', 'wait_for_script'],
  )
  const only = await boot(t, { mode: 'code-only' })
  assert.deepEqual(only.executor.describe(definitions).schemas.map(tool => tool.name), ['run_code', 'wait_for_script'])
  assert.deepEqual(only.executor.describe([]).schemas.map(tool => tool.name), ['run_code', 'wait_for_script'])
  assert.ok(!hybrid.executor.sections.some(section => section.name === 'tools:ptc-only'))
  const defaults = Config({})
  assert.equal(defaults.mode, 'hybrid')
  assert.equal(defaults.sharedTextBudget, 65536)
  assert.equal(defaults.toolEchoBudget, 32768)
  assert.equal(defaults.foregroundWaitMs, 250000)
  assert.equal(defaults.foldMcpInHybrid, true)
  for (const config of [{ mode: 'wrong' }, { maxResultChars: 0 }, { maxResultChars: 255 }, { maxResultChars: 1.5 }]) {
    assert.throws(() => Config(config))
  }
})

test('hybrid preserves hidden registered names for toolOrder without exposing their schemas', async t => {
  const { ctx, agent, register } = await boot(t, {}, { systemPrompt: { toolOrder: ['restricted', 'inactive', 'run_code', '<unlisted-tools>'] } })
  register('read')
  register('restricted')
  register('inactive', undefined, { when: () => false })
  const scope = createScope(ctx, agent)
  t.after(() => scope.dispose())
  await scope.ctx.plugin(codeMode, { mode: 'hybrid' })
  await scope.ctx.plugin({ inject: ['tools'], apply(ctx) { ctx.tools.restrict({ deny: ['restricted'] }) } })
  const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal: new AbortController().signal })
  t.after(() => toolSet.dispose())
  const assembled = await ctx.systemPrompt.assemble({ scope: agent, toolSet })
  assert.deepEqual(assembled.tools.map(tool => tool.name), ['run_code', 'read', 'wait_for_script'])
})

test('hybrid unions explicit knownNames from native executor with run_code and wait_for_script', async t => {
  const { executor } = await boot(t)
  executor.native.describe = () => ({ schemas: [], knownNames: ['hidden', 'shared'] })
  assert.deepEqual(executor.describe([]).knownNames, ['hidden', 'shared', 'run_code', 'wait_for_script'])
})

test('an unselected hybrid executor does not make run_code a known native tool', async t => {
  const { ctx, agent } = await boot(t, {}, { systemPrompt: { toolOrder: ['run_code', '<unlisted-tools>'] } })
  await assert.rejects(ctx.systemPrompt.assemble({ scope: agent }), /toolOrder lists unregistered tool "run_code"/)
})

test('compact SDK is smaller than stock on the same 23 tool schemas', () => {
  assert.equal(fixture.length, 23)
  const stock = renderToolsSdk ? renderToolsSdk(fixture) : undefined
  for (const mode of ['hybrid', 'script', 'code-only']) {
    const compact = renderCompactSdk(definitions, mode)
    if (stock) {
      assert.ok(Buffer.byteLength(compact) < Buffer.byteLength(stock) * 0.65, `${mode} SDK must stay compact`)
    }
    assert.ok(!compact.includes('ToolOutputMap'))
    assert.ok(!compact.includes('Record<string, JsonValue>'))
    assert.ok(compact.includes('declare const tools:'))
    assert.ok(compact.includes('// @input:'))
    assert.equal(compact.includes('subagent('), mode === 'code-only')
    assert.equal(compact.includes('workflow('), mode === 'code-only')
  }
  const extra = [
    ...definitions,
    { name: 'mcp__catalog__lookup', description: 'Look up an item', parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
    { name: 'message_bot', parameters: { type: 'object' } },
  ]
  const extraSdk = renderCompactSdk(extra, 'hybrid')
  assert.ok(extraSdk.includes('mcp: {'))
  assert.ok(extraSdk.includes('catalog: {'))
  assert.ok(extraSdk.includes('lookup('))
  assert.ok(!extraSdk.includes('message_bot'))
  const native = [{ name: 'read', description: 'UNIQUE_DESCRIPTION', parameters: { type: 'object', properties: { UNIQUE_ARGUMENT: { type: 'string' } } } }]
  const hybrid = renderCompactSdk(native, 'hybrid')
  assert.ok(hybrid.includes('read(') && hybrid.includes('UNIQUE_ARGUMENT?: string') && hybrid.includes('Promise<string>'))
  assert.ok(!hybrid.includes('UNIQUE_DESCRIPTION'))
  assert.ok(!renderCompactSdk([], 'hybrid').includes('read('))
})

test('code-only SDK preserves whitespace inside enum values, constants and quoted property names', () => {
  const tools = [{
    name: 'mcp__example',
    parameters: {
      type: 'object',
      properties: {
        'two  words': { type: 'string', enum: ['left  right', '  padded   value  '] },
        constant: { type: 'string', const: 'keep   these  spaces' },
        nested: { type: 'array', items: { type: 'string', const: 'nested  literal' } },
      },
      required: ['two  words', 'constant', 'nested'],
      additionalProperties: false,
    },
  }]
  const sdk = renderCompactSdk(tools, 'code-only')
  for (const literal of ['two  words', 'left  right', '  padded   value  ', 'keep   these  spaces', 'nested  literal']) {
    assert.ok(sdk.includes(JSON.stringify(literal)), `preserves ${JSON.stringify(literal)}`)
  }
})

test('both mounted executors assemble only the compact SDK, without stock PTC sections or instructions', async t => {
  for (const mode of ['hybrid', 'code-only']) {
    const { ctx, agent, register } = await boot(t)
    register('read')
    const scope = createScope(ctx, agent)
    t.after(() => scope.dispose())
    await scope.ctx.plugin(codeMode, { mode })
    const assembled = await ctx.systemPrompt.assemble({ scope: agent })
    assert.deepEqual(assembled.sections.filter(section => section.name.startsWith('tools:')).map(section => section.name), ['tools:code-mode'])
    const prompt = renderPrompt(assembled)
    assert.ok(prompt.includes('declare const tools:'))
    assert.ok(!prompt.replaceAll('`', '').includes('run_code is the only tool you can call directly'))
    assert.ok(!prompt.includes('ToolOutputMap'))
    assert.deepEqual(
      assembled.tools.map(tool => tool.name).sort(),
      mode === 'hybrid' ? ['read', 'run_code', 'wait_for_script'] : ['run_code', 'wait_for_script'],
    )
  }
})

test('cap keeps a Unicode head and tail, reports the exact omission and respects the total budget', () => {
  for (const text of ['', 'short', 'a'.repeat(8000)]) assert.equal(capResultText(text, 8000), text)
  for (const text of ['H'.repeat(1500) + 'T'.repeat(1500), '😀'.repeat(1200), 'a'.repeat(10000)]) {
    const capped = capResultText(text, 256)
    assert.equal(Array.from(capped).length, 256)
    const marker = capped.match(/\n\[code-mode: (\d+) characters omitted\.[^\n]+\]\n/)
    assert.ok(marker)
    assert.equal(Number(marker[1]), Array.from(text).length - (Array.from(capped).length - marker[0].length))
    assert.ok(capped.startsWith(Array.from(text)[0]))
    assert.ok(capped.endsWith(Array.from(text).at(-1)))
    assert.ok(!capped.includes('\uFFFD'))
  }
})

test('hybrid native calls and nested program calls use the real policy pipeline and durable logs', async t => {
  const { ctx, register, run, events } = await boot(t)
  const seen = []
  register('read', async () => 'hello')
  ctx.on('tools/pre-execute', async (exec, next) => { seen.push([exec.name, Boolean(exec.parent)]); return next() })
  const native = await run([call('read')])
  assert.equal(content(native), 'hello')
  const nested = await run([program('return await tools.read({})')])
  assert.match(content(nested), /^hello\n\[Script completed/)
  assert.deepEqual(seen, [['read', false], ['run_code', false], ['read', true]])
  assert.ok(events.some(event => event.type === 'tool/ptc-dispatch' && event.data.name === 'read'))
  ctx.tools.guard(exec => exec.name === 'read' ? 'read denied' : undefined)
  assert.match(content(await run([program('return await tools.read({})')])), /read denied/)
})

test('program bindings exclude native-only tools, respect step admission and observe cancellation', async t => {
  const { ctx, agent, register, run } = await boot(t)
  let calls = 0
  register('message_bot', async () => { calls++; return 'sent' })
  register('read', async () => { calls++; return 'read' }, { when: () => false })
  const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal: new AbortController().signal })
  t.after(() => toolSet.dispose())
  assert.match(content(await run([program('return await tools.message_bot({})')])), /top-level tool/)
  assert.match(content(await run([program('return await tools.read({})')], { toolSet })), /Unknown tool binding/)
  const cancelled = await run([call('message_bot'), program('return await tools.message_bot({})')], { signal: AbortSignal.abort() })
  assert.ok(cancelled.results.every(item => item.result.isError))
  assert.equal(calls, 0)
})

test('code-only exposes native-only capabilities inside code, but refuses direct calls', async t => {
  const { register, run } = await boot(t, { mode: 'code-only' })
  register('message_bot', async () => 'sent')
  assert.match(content(await run([program('return await tools.message_bot({})')])), /^sent\n\[Script completed/)
  assert.ok((await run([call('message_bot')])).results[0].result.isError)
})

test('program output and errors are capped before recording while intermediates remain usable', async t => {
  const { register, run, events } = await boot(t, { maxResultChars: 256 })
  register('read', async () => 'x'.repeat(12000))
  assert.match(content(await run([program('const r = await tools.read({}); return r.length')])), /^12000\n\[Script completed/)
  const result = await run([program('return await tools.read({})')])
  assert.equal(Array.from(content(result)).length, 256)
  assert.match(content(result), /characters omitted/)
  const logged = events.filter(event => event.type === 'tool/result').at(-1)
  assert.equal(logged.data.message.content[0].text, content(result))
  const failure = await run([program('throw new Error("x".repeat(12000))')])
  assert.equal(failure.results[0].result.isError, true)
  assert.equal(Array.from(content(failure)).length, 256)
  assert.match(content(await run([program('')])), /Script body is empty/)
  assert.match(content(await run([program('const x = 1')])), /^\[Script completed · .* · 0 calls/)
})

test('mixed batches retain native/program/native order and native results are not capped', async t => {
  const { register, run } = await boot(t, { maxResultChars: 256 })
  register('read', async () => 'x'.repeat(400))
  const result = await run([call('read', {}, 'a'), program('return "middle"'), call('read', {}, 'b')])
  assert.deepEqual(result.results.map(item => item.callId), ['a', 'run_code', 'b'])
  assert.equal(result.results[0].result.content[0].text.length, 400)
  assert.equal(result.results[1].result.content[0].text, 'middle')
})

test('pre-dispatch denials and post-policy replacements are capped without bypassing policy', async t => {
  const { ctx, run, events } = await boot(t, { maxResultChars: 256 })
  const unguard = ctx.tools.guard(exec => exec.name === 'run_code' ? 'denied '.repeat(1000) : undefined)
  const denied = await run([program('return "never"')])
  assert.equal(denied.results[0].result.isError, true)
  assert.equal(Array.from(content(denied)).length, 256)
  assert.equal(events.at(-1).data.message.content[0].text, content(denied))
  unguard()
  ctx.on('tools/post-execute', async (exec, _result, next) => exec.name === 'run_code' ? { kind: 'accept', value: { logs: ['safe '.repeat(1000)] } } : next())
  const replaced = await run([program('return "original"')])
  assert.match(content(replaced), /^safe /)
  assert.ok(!content(replaced).includes('original'))
  assert.equal(Array.from(content(replaced)).length, 256)
  assert.deepEqual(await run([]), { results: [], additionalContexts: [], concluded: false })
})

test('execute enforces RangeError, wraps scheduler failures in ToolBatchExecutionError, and leaves no dangling tool/call', async t => {
  const { executor, events, run } = await boot(t)
  // Invalid maxParallelToolCalls throws bare RangeError before any tool/call is logged.
  await assert.rejects(run([program('return 1')], { maxParallelToolCalls: 0 }), error => error instanceof RangeError)
  await assert.rejects(run([], { maxParallelToolCalls: -1 }), error => error instanceof RangeError)
  assert.equal(events.length, 0, 'pre-validation failure must not leave a dangling tool/call')

  // Unexpected pipeline scheduler failure is wrapped in ToolBatchExecutionError with original cause.
  const rootCause = new Error('scheduler exploded')
  const origPrepare = executor.pipeline.prepare.bind(executor.pipeline)
  executor.pipeline.prepare = async () => { throw rootCause }
  await assert.rejects(run([program('return 1')]), error => {
    assert.ok(error instanceof ToolBatchExecutionError)
    assert.equal(error.cause, rootCause)
    return true
  })
  executor.pipeline.prepare = origPrepare
})

test('capResultText clamps tiny budgets, cleans nested descriptions, and code-only filters hidden tools', async t => {
  assert.equal(capResultText('a'.repeat(100), 20).length, 20)
  assert.equal(capResultText('abc', 0), '')
  const nestedSchema = [{
    name: 'mcp__tuple',
    parameters: {
      type: 'object',
      $defs: { item: { type: 'string', description: 'SECRET_DEF_DESC' } },
      properties: { pair: { type: 'array', prefixItems: [{ type: 'string', description: 'SECRET_PREFIX_DESC' }] } },
    },
  }]
  const sdk = renderCompactSdk(nestedSchema, 'code-only')
  assert.ok(!sdk.includes('SECRET_DEF_DESC'))
  assert.ok(!sdk.includes('SECRET_PREFIX_DESC'))

  // code-only with filterTools omits hidden tools from both SDK text and program bindings.
  const { ctx, agent, register } = await boot(t)
  register('read', async () => 'ok')
  register('subagent', async () => 'hidden')
  register('create_bot', async () => 'admin-only')
  const scope = createScope(ctx, agent)
  agent.ctx = scope.ctx
  t.after(() => scope.dispose())
  const hidden = new Set(['subagent', 'create_bot'])
  await scope.ctx.plugin({
    inject: codeMode.inject,
    apply(child) {
      codeMode.apply(child, { mode: 'code-only' }, { filterTools: tools => tools.filter(tool => !hidden.has(tool.name)) })
    },
  })
  const assembled = await ctx.systemPrompt.assemble({ scope: agent })
  const section = assembled.sections.find(s => s.name === 'tools:code-mode')
  assert.ok(section.text.includes('read('))
  assert.ok(!section.text.includes('subagent('))
  assert.ok(!section.text.includes('create_bot('))
  const denied = await ctx.tools.execute({
    calls: [program('return await tools.subagent({})')],
    agent,
    signal: new AbortController().signal,
  })
  assert.match(content(denied), /Unknown tool binding/)
})

test('QuickJS-ng WASM sandbox executes programs and honors privacy.js isolation', async t => {
  const rootDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-real-ptc-')))
  const dshHome = join(rootDir, 'dsh')
  const botHome = join(dshHome, 'bot')
  const teamDir = join(botHome, 'workspace')
  const diaryDir = join(rootDir, 'diary')
  for (const dir of [teamDir, diaryDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(diaryDir, 'secret.txt'), 'top-secret-diary-entry')
  const privateId = 'd1a40000-1111-4222-8333-444444444444'
  writeFileSync(join(botHome, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1, workDir: teamDir },
      [privateId]: { id: privateId, name: 'Diary', role: 'Notes', sessionId: privateId, createdAt: 2, workDir: diaryDir, private: true },
    },
    rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0,
  }))
  const privacy = await import('../src/host/privacy.js')
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5 })
  })
  await mountAgentLoopTestDependencies(ctx)
  await provideWorkingDirectoryFixture(ctx, { initial: teamDir })
  const state = JSON.parse(readFileSync(join(botHome, 'state.json'), 'utf8'))
  const rt = {
    ctx,
    dshHome,
    home: botHome,
    statePath: join(botHome, 'state.json'),
    state,
    botOf: id => state.bots[id],
    selfOf: id => (id in state.bots ? id : undefined),
    chatOf: id => state.bots[id]?.sessionId ?? id,
    groupSessionsOf: () => [],
    teamFolder: () => teamDir,
    defaultTeamFolder: () => teamDir,
    workDirOf: ({ botId }) => state.bots[botId]?.workDir ?? teamDir,
    sessionFolder: session => session?.header?.cwd ?? teamDir,
    realBeyond: async path => { try { return realpathSync.native(path) } catch { return path } },
    findBot: ref => Object.values(state.bots).find(bot => bot.id === ref || bot.name.toLowerCase() === ref.toLowerCase()),
    resolveAgent: async () => undefined,
  }
  privacy.install(rt)
  ctx.tools.register(defineTool({
    name: 'read',
    description: 'read',
    parameters: { file_path: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, value) => [{ type: 'text', text: value }] },
    execute: async args => `content:${args.file_path}`,
  }))
  const executor = new CodeModeExecutor(ctx, { mode: 'hybrid' })
  t.after(() => executor.dispose())
  const session = ctx.sessions.create('a', { meta: { cwd: teamDir } })
  const agent = { id: 'a', ctx, session }
  // 1. Isolated QuickJS-ng WASM sandbox calls nested tool cleanly.
  const ok = await executor.execute({
    calls: [program("const text = await tools.read({ file_path: 'open.txt' }); return text.toUpperCase()")],
    agent,
    log: { turn: 1, step: 1 },
    signal: new AbortController().signal,
  })
  assert.equal(ok.results[0].result.isError, false, content(ok))
  assert.match(content(ok), /^CONTENT:OPEN\.TXT\n\[Script completed/)

  // 2. Direct node:fs read of a private Bot's file inside run_code is blocked by privacy.js before execution.
  const blockedDirect = await executor.execute({
    calls: [program(`const fs = await import('node:fs'); return fs.readFileSync(${JSON.stringify(join(diaryDir, 'secret.txt'))}, 'utf8')`)],
    agent,
    log: { turn: 1, step: 2 },
    signal: new AbortController().signal,
  })
  assert.equal(blockedDirect.results[0].result.isError, true)
  assert.match(content(blockedDirect), /private Bot/)
  assert.ok(!content(blockedDirect).includes('top-secret-diary-entry'))

  // 3. Nested tools.read of a private Bot's file via obfuscated path is still blocked by privacy.js on nested dispatch.
  const blockedNested = await executor.execute({
    calls: [program(`const p = [${JSON.stringify(diaryDir.slice(0, -3))}, ${JSON.stringify(diaryDir.slice(-3))}, '/secret.txt'].join(''); return await tools.read({ file_path: p })`)],
    agent,
    log: { turn: 1, step: 3 },
    signal: new AbortController().signal,
  })
  assert.equal(blockedNested.results[0].result.isError, true)
  assert.match(content(blockedNested), /private Bot/)
})
