import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SkillRegistry } from '@deepseek-ai/dsh-skill'
import * as skillFilesystem from '@deepseek-ai/dsh-skill-filesystem'
import { createRuntime } from '../index.js'
import { canBotEditCapability, capabilityEditBlocker, capabilityUsedByOthers, expandCapabilityNames, validateCapabilityName } from '../src/host/capabilities.js'
import { fakeContext } from './fake-ctx.js'

let rt

const makeHome = state => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-capabilities-'))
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
const mcp = (name, command = 'node') => ({ name, kind: 'mcp', description: 'Echo service', transport: 'stdio', command, args: [], env: {} })
const created = env => env.ctx.listeners.get('agent/created').find(listener => listener.name === 'prepareCapabilities')

function testAgent(id, mounts, skillsBySession, { awaitMount = async () => {} } = {}) {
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
        dispose: () => { record.disposed = true; record.cleanup?.() },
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
  rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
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
      ctx.dispose()
      await rt.scheduleCapabilitiesReconcile()
      await new Promise(resolve => setImmediate(resolve))
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

test('capability names use the MCP and skill validator intersection', () => {
  assert.equal(validateCapabilityName('a'), 'a')
  assert.equal(validateCapabilityName('web-search-1'), 'web-search-1')
  for (const name of ['github', 'with_underscore', 'with--dash', '1tool', 'A', 'a'.repeat(33)]) assert.throws(() => validateCapabilityName(name))
})

test('catalog mode migrates old Bots and moves attachments between disjoint tiers', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt } = env
  assert.deepEqual(rt.state.bots.chief.packs, [])
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'])
  await rt.changeCapabilityAttachment('attach', { name: 'guide', mode: 'catalog' }, 'chief')
  assert.deepEqual(rt.state.bots.chief.capabilities, [])
  assert.deepEqual(rt.state.bots.chief.packs, ['guide'])
  await rt.capabilityEndpoint('bot-capability', { botId: 'chief', name: 'guide', attached: true })
  assert.deepEqual(rt.state.bots.chief.packs, [])
  await rt.capabilityEndpoint('bot-capability', { botId: 'chief', name: 'guide', attached: true, mode: 'catalog' })
  await rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  assert.deepEqual(rt.state.bots.chief.packs, [])
  await assert.rejects(rt.changeCapabilityAttachment('attach', { name: 'guide', mode: 'bad' }, 'chief'), /mode/)
})

test('feature catalog is sorted, summarized, empty when absent, and frozen until turn end', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt, ctx } = env
  const render = id => ctx.sections.get('feature-packs').text({ agent: { id } })
  assert.equal(render('worker'), '')
  await rt.capabilitySave({ name: 'zebra', kind: 'pack', items: [], description: 'Long\n' + 'x'.repeat(150) }, { ui: true })
  await rt.capabilitySave(mcp('alpha'), { ui: true })
  rt.state.bots.chief.packs = ['zebra', 'alpha']
  const text = render('chief')
  assert.match(text, /# Feature packs\n- alpha: Echo service\n- zebra: Long x{115}\nCall use_pack/)
  rt.state.bots.chief.packs = []
  assert.equal(render('chief'), text)
  assert.equal(render('room-chief'), '')
  rt.state.bots.worker.packs = ['alpha']
  assert.equal(render('worker'), '')
  assert.equal(render('outside'), '')
  const finish = ctx.listeners.get('session/event').find(listener => listener.name === 'finishFeaturePacks')
  await finish({ id: 'chief' }, { type: 'turn/end' })
  assert.equal(render('chief'), '')
  await finish({ id: 'worker' }, { type: 'turn/end' })
  const workerText = render('worker')
  assert.match(workerText, /- alpha: Echo service/)
  await rt.capabilitySave({ ...mcp('alpha'), description: 'Updated description' }, { ui: true })
  assert.equal(render('worker'), workerText)
  await finish({ id: 'worker' }, { type: 'turn/update' })
  assert.equal(render('worker'), workerText)
  await finish({ id: 'worker' }, { type: 'turn/end' })
  assert.match(render('worker'), /- alpha: Updated description/)
  await rt.capabilitySave({ ...mcp('alpha'), description: 'Edited while idle' }, { ui: true })
  rt.state.bots.worker.packs = ['alpha', 'zebra']
  await finish({ id: 'worker' }, { type: 'turn/start' })
  const nextTurn = render('worker')
  assert.match(nextTurn, /- alpha: Edited while idle/)
  assert.match(nextTurn, /- zebra:/)
  rt.state.bots.worker.packs = []
  assert.equal(render('worker'), nextTurn)
})

test('use_pack mounts only the calling session and drop_pack waits for turn end', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt, ctx, mounts, skills } = env
  const chief = testAgent('chief', mounts, skills)
  const group = testAgent('room-chief', mounts, skills)
  rt.resolveAgent = async id => id === 'chief' ? chief : group
  await created(env)({ agent: chief })
  await created(env)({ agent: group })
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.capabilitySave({ name: 'bundle', kind: 'pack', items: ['guide'] }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'bundle', mode: 'catalog' }, 'chief')
  assert.equal(skills.get('chief').size, 0)
  assert.equal(await rt.usePack('chief', 'bundle'), 'guide: ready')
  assert.equal(skills.get('chief').has('guide'), true)
  assert.equal(skills.get('room-chief').size, 0)
  assert.equal(await rt.usePack('room-chief', 'bundle'), 'guide: ready')
  assert.deepEqual(rt.state.bots.chief.capabilities, [])
  await rt.reconcileCapabilities()
  assert.equal(skills.get('chief').has('guide'), true)
  assert.match(await rt.dropPack('chief', 'bundle'), /end of this turn/)
  assert.equal(skills.get('chief').has('guide'), true)
  await ctx.listeners.get('session/event').find(listener => listener.name === 'finishFeaturePacks')(chief.session, { type: 'turn/end' })
  assert.equal(skills.get('chief').size, 0)
  assert.equal(skills.get('room-chief').has('guide'), true)
  assert.match(await rt.dropPack('chief', 'bundle'), /not loaded/)
  assert.equal(await rt.usePack('chief', 'bundle'), 'guide: ready')
  chief.ctx.dispose()
  const fresh = testAgent('chief', mounts, skills)
  rt.resolveAgent = async () => fresh
  await created(env)({ agent: fresh })
  assert.equal(skills.get('chief').size, 0)
})

test('use_pack tools report empty packs, always-on entries, failures and known counts', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt, ctx, mounts, skills } = env
  const agent = testAgent('chief', mounts, skills)
  agent.ctx.tools = { schemas: () => [{ name: 'mcp__echo__ping' }, { name: 'other' }] }
  rt.resolveAgent = async () => agent
  await created(env)({ agent })
  await rt.capabilitySave(mcp('echo'), { ui: true })
  await rt.capabilitySave({ name: 'empty', kind: 'pack', items: [] }, { ui: true })
  for (const name of ['echo', 'empty']) await rt.changeCapabilityAttachment('attach', { name, mode: 'catalog' }, 'chief')
  const tool = name => rt.teamTools.find(tool => tool.name === name)
  assert.equal(await tool('use_pack').execute({ name: 'echo', reason: 'test' }, { agent }), 'echo: ready')
  assert.equal(await rt.usePack('chief', 'empty'), 'empty: ready (empty pack)')
  const text = ctx.sections.get('feature-packs').text({ agent })
  assert.match(text, /- echo: Echo service\n/)
  assert.match(text, /- empty: Includes no items\n/)
  assert.doesNotMatch(text, /\(\d+ tools\)/, 'volatile runtime toolCounts must not appear in prompt text')
  await rt.changeCapabilityAttachment('attach', { name: 'echo' }, 'chief')
  assert.match(await rt.usePack('chief', 'echo'), /already always on/)
  assert.match(await tool('use_pack').execute({ name: 'missing' }, { agent }), /not in your/)
  assert.match(await tool('drop_pack').execute({ name: 'empty' }, { agent }), /end of this turn/)
  assert.match(await tool('use_pack').execute({ name: 'echo' }, {}), /Only Bots/)
})

test('use_pack returns approval, mount error and bounded timeout statuses', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt, mounts, skills } = env
  let fail = false
  let release
  let gate
  const agent = testAgent('chief', mounts, skills, { awaitMount: async () => {
    if (fail) throw new Error('Server unavailable')
    if (gate) await gate
  } })
  rt.resolveAgent = async () => agent
  await created(env)({ agent })
  await rt.capabilitySave(mcp('echo'), { botId: 'chief' })
  await rt.changeCapabilityAttachment('attach', { name: 'echo', mode: 'catalog' }, 'chief')
  assert.equal(await rt.usePack('chief', 'echo'), 'echo: needs-approval')
  assert.equal(mounts.length, 0)
  fail = true
  await rt.capabilityEndpoint('capability-approve', { name: 'echo' })
  assert.match(await rt.usePack('chief', 'echo'), /echo: error.*Server unavailable/)
  fail = false
  gate = new Promise(resolve => { release = resolve })
  rt.capabilityEnsureTimeoutMs = 5
  assert.match(await rt.usePack('chief', 'echo'), /echo: error.*time limit/)
  release()
  await rt.reconcileCapabilities()
})

test('a pending MCP startup does not block another pack removal before the next turn', async t => {
  for (const removal of ['drop', 'detach', 'delete']) {
    await t.test(removal, async t => {
      const env = await setup()
      const { rt, ctx, mounts, skills } = env
      let release
      let settled = false
      let turnEnd
      const gate = new Promise(resolve => { release = resolve })
      const agent = testAgent('chief', mounts, skills, { awaitMount: async record => {
        if (record.config?.serverName !== 'slow') return
        await gate
        settled = true
      } })
      t.after(async () => {
        release()
        await turnEnd
        await rt.reconcileCapabilities()
        await env.dispose()
      })
      agent.status = 'running'
      agent.ctx.tools = { schemas: () => [{ name: 'mcp__slow__echo' }] }
      rt.resolveAgent = async () => agent
      await created(env)({ agent })
      for (const name of ['slow', 'fast']) await rt.capabilitySave(mcp(name), { ui: true })
      await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Guide' }, { ui: true })
      await rt.capabilitySave({ name: 'bundle', kind: 'pack', items: ['fast', 'guide'] }, { ui: true })
      for (const name of ['slow', 'bundle']) await rt.changeCapabilityAttachment('attach', { name, mode: 'catalog' }, 'chief')
      assert.match(await rt.usePack('chief', 'bundle'), /fast: ready/)
      const fast = mounts.find(record => record.config?.serverName === 'fast')
      rt.capabilityEnsureTimeoutMs = 5
      assert.match(await rt.usePack('chief', 'slow'), /time limit/)
      if (removal === 'drop') {
        await rt.dropPack('chief', 'bundle')
        assert.equal(fast.disposed, false)
        turnEnd = ctx.listeners.get('session/event').find(listener => listener.name === 'finishFeaturePacks')(agent.session, { type: 'turn/end' })
      }
      agent.status = 'idle'
      if (removal === 'detach') await rt.changeCapabilityAttachment('detach', { name: 'bundle' }, 'chief')
      if (removal === 'delete') await rt.capabilityDelete('bundle', { ui: true })
      await rt.ensureCapabilities('chief')
      agent.status = 'running'
      assert.equal(fast.disposed, true, 'removed MCP is disposed before the first step')
      assert.equal(skills.get('chief').size, 0, 'removed skill is absent before the first step')
      assert.equal(settled, false, 'unrelated MCP startup is still pending')
      assert.equal(mounts.find(record => record.config?.serverName === 'slow').disposed, false)
      agent.status = 'idle'
      await rt.changeCapabilityAttachment('detach', { name: 'slow' }, 'chief')
      await rt.ensureCapabilities('chief')
      release()
      await rt.reconcileCapabilities()
      assert.equal(mounts.filter(record => record.config?.serverName === 'fast').length, 1)
      await rt.changeCapabilityAttachment('attach', { name: 'slow', mode: 'catalog' }, 'chief')
      const catalog = ctx.sections.get('feature-packs').text({ agent })
      assert.match(catalog, /- slow: Echo service\n/, 'removed startup must not publish a late ready tool count')
    })
  }
})

test('queued turns exclude consecutive dropped packs while the first disposal is stalled', async t => {
  const root = new Context()
  const cleanup = Promise.withResolvers()
  const disposing = Promise.withResolvers()
  let cleanupFinished = false
  let registerLate
  const env = await setup({ beforeLoad: ({ mcpPlugin }) => {
    mcpPlugin.inject = ['tools']
    mcpPlugin.apply = (c, config) => c.effect(() => {
      const definition = {
        name: `mcp__${config.serverName}__ping`, description: 'Ping', parameters: {},
        output: { schema: { type: 'string' }, render: () => [] }, execute: async () => 'pong',
      }
      const unregister = c.tools.register(definition)
      if (config.serverName === 'slow') registerLate = () => c.tools.register(definition)
      return async () => {
        if (config.serverName === 'slow') {
          disposing.resolve()
          await cleanup.promise
          cleanupFinished = true
        }
        unregister()
      }
    })
  } })
  const { rt, ctx } = env
  t.after(async () => {
    cleanup.resolve()
    await rt.reconcileCapabilities()
    await env.dispose()
    await root.fiber.dispose()
  })
  await mountAgentLoopTestDependencies(root)
  const seen = []
  let agent
  class Adapter extends LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100000 } } }
    async *stream(options) {
      seen.push((options.tools ?? []).map(tool => tool.name).filter(name => name.startsWith('mcp__') && name !== 'mcp__anchor__ping'))
      if (seen.length === 1) {
        await rt.dropPack('chief', 'slow')
        for (const text of ['second', 'third']) agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
      } else if (seen.length === 2) {
        await rt.dropPack('chief', 'guide')
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['packs-test'], new Adapter())
  await mountAgentLoopTestHarness(root)
  root.on('session/event', (session, event) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) if (listener.length >= 2) void listener(session, event)
  })
  agent = await root.agentLoop.create(SessionId('chief'), { provider: 'packs-test', model: 'test' })
  rt.resolveAgent = async () => agent
  await created(env)({ agent })
  for (const name of ['slow', 'guide']) {
    await rt.capabilitySave(mcp(name), { ui: true })
    await rt.changeCapabilityAttachment('attach', { name, mode: 'catalog' }, 'chief')
    assert.equal(await rt.usePack('chief', name), `${name}: ready`)
  }
  await rt.capabilitySave(mcp('anchor'), { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'anchor' }, 'chief')
  await rt.reconcileCapabilities()
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] }))
  await agent.whenIdle()
  await disposing.promise
  assert.equal(seen.length, 3)
  assert.deepEqual(seen[0].sort(), ['mcp__guide__ping', 'mcp__slow__ping'])
  assert.deepEqual(seen[1], ['mcp__guide__ping'])
  assert.deepEqual(seen[2], [], 'the third turn must not advertise either dropped pack')
  assert.equal(cleanupFinished, false)
  registerLate()
  assert.deepEqual(root.tools.schemas(agent).map(tool => tool.name).filter(name => name.startsWith('mcp__')), ['mcp__anchor__ping'])
  rt.capabilityEnsureTimeoutMs = 5
  let timer
  try {
    const prepared = await Promise.race([
      rt.ensureCapabilities('chief').then(() => true),
      new Promise(resolve => { timer = setTimeout(resolve, 100, false) }),
    ])
    assert.equal(prepared, true, 'turn preparation must not wait for transport cleanup')
  } finally {
    clearTimeout(timer)
  }
})

test('removed catalog entries and library items stay mounted until turn end', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt, ctx, mounts, skills } = env
  const agent = testAgent('chief', mounts, skills)
  agent.status = 'running'
  rt.resolveAgent = async () => agent
  await created(env)({ agent })
  for (const name of ['first', 'second']) {
    await rt.capabilitySave({ name, kind: 'skill', content: name }, { ui: true })
    await rt.changeCapabilityAttachment('attach', { name, mode: 'catalog' }, 'chief')
    await rt.usePack('chief', name)
  }
  await rt.changeCapabilityAttachment('detach', { name: 'first' }, 'chief')
  await rt.capabilityDelete('second', { ui: true })
  await rt.reconcileCapabilities()
  assert.equal(skills.get('chief').size, 2)
  assert.deepEqual(rt.state.bots.chief.packs, [])
  await ctx.listeners.get('session/event').find(listener => listener.name === 'finishFeaturePacks')(agent.session, { type: 'turn/end' })
  assert.equal(skills.get('chief').size, 0)
})

test('only the first always-on attachment resolves Bot sessions, never catalog edits', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt, mounts, skills } = env
  const resolved = []
  const agents = new Map()
  rt.resolveAgent = async id => {
    resolved.push(id)
    if (!agents.has(id)) agents.set(id, testAgent(id, mounts, skills))
    return agents.get(id)
  }
  for (const name of ['first', 'second', 'catalog']) await rt.capabilitySave({ name, kind: 'skill', content: name }, { ui: true })
  const editCatalog = async () => {
    await rt.changeCapabilityAttachment('attach', { name: 'catalog', mode: 'catalog' }, 'chief')
    await rt.changeCapabilityAttachment('detach', { name: 'catalog' }, 'chief')
    await rt.capabilityEndpoint('bot-capability', { botId: 'chief', name: 'catalog', attached: true, mode: 'catalog' })
    await rt.capabilityEndpoint('bot-capability', { botId: 'chief', name: 'catalog', attached: false })
    await rt.reconcileCapabilities()
    assert.deepEqual(resolved, [])
  }
  await editCatalog()
  await rt.changeCapabilityAttachment('attach', { name: 'first' }, 'chief')
  assert.deepEqual(resolved.sort(), ['chief', 'room-chief'])
  resolved.length = 0
  await rt.changeCapabilityAttachment('attach', { name: 'second' }, 'chief')
  assert.deepEqual(resolved, [])
  await editCatalog()
})

test('reusing a pack preserves removed members until the turn boundary', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt, ctx, mounts, skills } = env
  const agent = testAgent('chief', mounts, skills)
  agent.status = 'running'
  rt.resolveAgent = async () => agent
  await created(env)({ agent })
  for (const name of ['first', 'second', 'third']) await rt.capabilitySave({ name, kind: 'skill', content: name }, { ui: true })
  await rt.capabilitySave({ name: 'bundle', kind: 'pack', items: ['first', 'second'] }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'bundle', mode: 'catalog' }, 'chief')
  await rt.usePack('chief', 'bundle')
  await rt.capabilitySave({ name: 'bundle', kind: 'pack', items: ['second', 'third'] }, { ui: true })
  assert.match(await rt.usePack('chief', 'bundle'), /first: ready/)
  assert.deepEqual([...skills.get('chief').keys()].sort(), ['first', 'second', 'third'])
  await ctx.listeners.get('session/event').find(listener => listener.name === 'finishFeaturePacks')(agent.session, { type: 'turn/end' })
  assert.deepEqual([...skills.get('chief').keys()].sort(), ['second', 'third'])
})

test('idle catalog removals reconcile before the next turn can assemble tools', async t => {
  for (const kind of ['skill', 'pack']) {
    for (const removal of ['detach', 'delete', ...(kind === 'pack' ? ['delete-member'] : [])]) {
      await t.test(`${kind} ${removal}`, async t => {
        const env = await setup()
        t.after(() => env.dispose())
        const { rt, mounts, skills } = env
        const agent = testAgent('chief', mounts, skills)
        agent.status = 'idle'
        rt.resolveAgent = async () => agent
        await created(env)({ agent })
        await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Guide' }, { ui: true })
        const root = kind === 'pack' ? 'bundle' : 'guide'
        if (kind === 'pack') await rt.capabilitySave({ name: root, kind, items: ['guide'] }, { ui: true })
        await rt.changeCapabilityAttachment('attach', { name: root, mode: 'catalog' }, 'chief')
        await rt.usePack('chief', root)
        assert.equal(skills.get('chief').has('guide'), true)
        if (removal === 'detach') await rt.changeCapabilityAttachment('detach', { name: root }, 'chief')
        else await rt.capabilityDelete(removal === 'delete-member' ? 'guide' : root, { ui: true })
        await rt.ensureCapabilities('chief')
        assert.equal(skills.get('chief').size, 0, 'awaited pre-prompt reconciliation removes stale tools')
        agent.status = 'running'
        assert.equal(skills.get('chief').size, 0, 'first step starts without the removed capability')
      })
    }
  }
})

test('catalog holders protect library entries and private Bots refuse attachment changes', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt } = env
  await rt.capabilitySave(mcp('shared'), { botId: 'worker' })
  await rt.changeCapabilityAttachment('attach', { name: 'shared', mode: 'catalog' }, 'chief')
  await assert.rejects(rt.capabilityDelete('shared', { botId: 'worker' }), /Another Bot uses/)
  rt.state.bots.worker.packs = ['shared']
  rt.dropOrphanCapabilities(rt.state.bots.worker)
  assert.ok(rt.state.capabilities.items.shared)
  rt.state.bots.worker.packs = []
  rt.state.bots.helper.private = true
  await assert.rejects(rt.changeCapabilityAttachment('attach', { name: 'shared', bot: 'Helper', mode: 'catalog' }, 'chief'), /private Bot/)
  await assert.rejects(rt.changeCapabilityAttachment('attach', { name: 'shared', bot: 'Chief', mode: 'catalog' }, 'worker'), /Only a Main Bot/)
  await assert.rejects(rt.usePack('worker', 'shared'), /not in your/)
  await assert.rejects(rt.usePack('outside', 'shared'), /Only Bots/)
  await assert.rejects(rt.dropPack('outside', 'shared'), /Only Bots/)
})

test('packs expand only to MCP and skill items', () => {
  const items = { server: { kind: 'mcp' }, guide: { kind: 'skill' }, team: { kind: 'pack', items: ['server', 'guide'] } }
  assert.deepEqual(expandCapabilityNames(['team', 'server'], items), new Set(['server', 'guide']))
  assert.throws(() => expandCapabilityNames(['missing'], items), /No capability/)
  assert.throws(() => expandCapabilityNames(['bad'], { ...items, bad: { kind: 'pack', items: ['team'] } }), /unavailable capability/)
})

test('status cache follows install, approval, config edits, detach and removal', async t => {
  const env = await setup({ beforeLoad({ rt, mounts, skills }) {
    const agents = new Map()
    rt.resolveAgent = async id => {
      if (!agents.has(id)) agents.set(id, testAgent(id, mounts, skills))
      return agents.get(id)
    }
  } })
  t.after(() => env.dispose())
  const { rt } = env
  const view = () => rt.capabilityStatusesView()
  const empty = view()
  assert.equal(view(), empty)
  await rt.capabilitySave(mcp('echo'), { botId: 'chief' })
  await rt.capabilityEndpoint('bot-capability', { botId: 'chief', name: 'echo', attached: true })
  await rt.reconcileCapabilities()
  assert.equal(view().chief.echo.state, 'needs-approval')
  const blocked = view()
  assert.equal(view(), blocked)
  await rt.capabilityEndpoint('capability-approve', { name: 'echo' })
  await rt.reconcileCapabilities()
  assert.equal(view().chief.echo.state, 'ready')
  await rt.capabilitySave(mcp('echo', 'changed-command'), { botId: 'chief' })
  await rt.reconcileCapabilities()
  assert.equal(view().chief.echo.state, 'needs-approval')
  await rt.capabilitySave({ name: 'bundle', kind: 'pack', items: ['echo'] }, { ui: true })
  rt.state.bots.chief.capabilities = ['bundle']
  assert.equal(view().chief.bundle.state, 'needs-approval')
  rt.state.capabilities.items.bundle.items = []
  assert.deepEqual(view().chief, {})
  rt.state.capabilities.items.bundle.items = ['echo']
  assert.equal(view().chief.bundle.state, 'needs-approval')
  rt.state.bots.chief.capabilities = []
  assert.deepEqual(view().chief, {})
  rt.state.bots.chief.capabilities = ['echo']
  assert.equal(view().chief.echo.state, 'needs-approval')
  await rt.capabilityDelete('echo', { ui: true })
  assert.deepEqual(view().chief, {})
  const removed = view()
  await assert.rejects(rt.capabilityDelete('missing', { ui: true }), /No capability/)
  assert.equal(view(), removed)
  delete rt.state.bots.worker
  assert.equal(view().worker, undefined)
})

for (const operation of ['install', 'approve', 'removal']) test(`cached status updates after ${operation}`, async t => {
  const state = team()
  state.capabilities = { items: { echo: { ...mcp('echo'), approved: operation !== 'approve' } } }
  state.bots.chief.capabilities = ['echo']
  const env = await setup({ state })
  t.after(() => env.dispose())
  const agent = testAgent('chief', env.mounts, env.skills)
  if (operation !== 'install') await created(env)({ agent })
  const before = env.rt.capabilityStatusesView()
  assert.equal(env.rt.capabilityStatusesView(), before)
  if (operation === 'install') {
    assert.deepEqual(before.chief, {})
    await created(env)({ agent })
    assert.equal(env.rt.capabilityStatusesView().chief.echo.state, 'ready')
  } else if (operation === 'approve') {
    assert.equal(before.chief.echo.state, 'needs-approval')
    await env.rt.capabilityEndpoint('capability-approve', { name: 'echo' })
    await env.rt.reconcileCapabilities()
    assert.equal(env.rt.capabilityStatusesView().chief.echo.state, 'ready')
  } else {
    await env.rt.capabilityDelete('echo', { ui: true })
    assert.deepEqual(env.rt.capabilityStatusesView().chief, {})
  }
})

test('status cache clears on Agent disposal and store replacement', async t => {
  const state = team()
  state.capabilities = { items: { echo: { ...mcp('echo'), approved: true } } }
  state.bots.chief.capabilities = ['echo']
  const env = await setup({ state })
  t.after(() => env.dispose())
  const agent = testAgent('chief', env.mounts, env.skills)
  await created(env)({ agent })
  assert.equal(env.rt.capabilityStatusesView().chief.echo.state, 'ready')
  agent.ctx.dispose()
  assert.deepEqual(env.rt.capabilityStatusesView().chief, {})
  env.rt.state.bots = {}
  assert.deepEqual(env.rt.capabilityStatusesView(), {})
})

test('state migration adds an empty library and Bot attachment lists', async t => {
  const old = team()
  delete old.capabilities
  for (const bot of Object.values(old.bots)) delete bot.capabilities
  const env = await setup({ state: old })
  t.after(() => env.dispose())
  await env.rt.load()
  assert.deepEqual(env.rt.state.capabilities, { items: {} })
  assert.deepEqual(env.rt.state.bots.chief.capabilities, [])
  const saved = JSON.parse(await (await import('node:fs/promises')).readFile(join(env.home, 'state.json'), 'utf8'))
  assert.deepEqual(saved.capabilities, { items: {} })
  assert.deepEqual(saved.bots.chief.capabilities, [])
})

test('Bot saves enforce approval and ownership, and deletion cascades', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt } = env
  const { state } = rt
  const created = await rt.capabilitySave(mcp('echo'), { botId: 'worker' })
  assert.equal(created.approved, false)
  const description = await rt.capabilitySave({ ...mcp('echo'), description: 'Updated' }, { botId: 'worker' })
  assert.equal(description.approved, false)
  await rt.capabilityEndpoint('capability-approve', { name: 'echo' })
  const approved = await rt.capabilitySave({ ...mcp('echo'), description: 'Another description' }, { botId: 'worker' })
  assert.equal(approved.approved, true)
  const changed = await rt.capabilitySave(mcp('echo', 'node-new'), { botId: 'worker' })
  assert.equal(changed.approved, false)
  await assert.rejects(
    rt.capabilitySave({ name: 'echo', kind: 'skill', description: 'Other kind', content: 'Instructions' }, { botId: 'worker' }),
    error => error.message === 'A capability cannot change its kind. Delete it and save a new one.',
  )
  await assert.rejects(rt.capabilitySave(mcp('echo'), { botId: 'helper' }), /creator or a Main Bot/)
  await assert.rejects(rt.capabilityDelete('echo', { botId: 'helper' }), /creator or a Main Bot/)
  await rt.capabilitySave({ name: 'guide', kind: 'skill', description: 'Guide', content: 'Do the work.' }, { botId: 'worker' })
  await rt.capabilitySave({ name: 'team', kind: 'pack', items: ['echo', 'guide'] }, { botId: 'worker' })
  state.bots.worker.capabilities = ['echo', 'team']
  await rt.capabilityDelete('echo', { botId: 'worker' })
  assert.equal(state.capabilities.items.echo, undefined)
  assert.deepEqual(state.capabilities.items.team.items, ['guide'])
  assert.deepEqual(state.bots.worker.capabilities, ['team'])
})

test('capability Bot tools refuse DSH Agent sessions', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const list = env.rt.teamTools.find(d => d.name === 'list_capabilities')
  assert.ok(list)
  assert.match(await list.execute({}, { agent: { id: 'outside' } }), /Only Bots on the team/)
})

test('capability tool descriptions and attach results explain approval', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const parameters = env.rt.teamTools.find(d => d.name === 'save_capability').parameters.properties
  assert.deepEqual(
    Object.fromEntries(['transport', 'command', 'args', 'env', 'url', 'headers', 'content'].map(name => [name, parameters[name].description])),
    {
      transport: 'How to reach an MCP server: a local command or an HTTP URL',
      command: 'Program that starts a local MCP server',
      args: 'Arguments for command; write $DSH_SECRET_<NAME> or a one-time secret-ref:<32hex> handle instead of a raw key',
      env: 'Environment variables for command; write $DSH_SECRET_<NAME> or a one-time secret-ref:<32hex> handle to insert a secret instead of the value',
      url: 'MCP server URL; write $DSH_SECRET_<NAME> or a one-time secret-ref:<32hex> handle in the path or query to insert a secret, URL-encoded. Prefer headers for keys',
      headers: 'HTTP headers; write $DSH_SECRET_<NAME> or a one-time secret-ref:<32hex> handle to insert a secret instead of the value',
      content: 'Skill instructions',
    },
  )
  await env.rt.capabilitySave(mcp('blocked'), { botId: 'worker' })
  const attached = await env.rt.teamTools.find(d => d.name === 'attach_capability').execute(
    { name: 'blocked' },
    { agent: { id: 'worker' } },
  )
  assert.ok(attached.endsWith(' The user must allow blocked in DS Bot settings before it can work.'))
})

test('a deleted Bot drops only a pending local MCP it alone asked for', async t => {
  const env = await setup({
    beforeLoad: ({ ctx }) => { ctx.workspaceRegistry = { archiveSession: async () => {} } },
  })
  t.after(() => env.dispose())
  const { rt } = env
  const { items } = rt.state.capabilities
  // A local MCP the Bot asked for and nobody approved has no requester left.
  await rt.capabilitySave(mcp('pending-mine'), { botId: 'worker' })
  // Everything else stays: an approved one it asked for, a pending one the Main
  // Bot asked for, one the user saved in settings, and a skill.
  await rt.capabilitySave(mcp('approved-mine'), { botId: 'worker' })
  await rt.capabilityEndpoint('capability-approve', { name: 'approved-mine' })
  await rt.capabilitySave(mcp('pending-chief'), { botId: 'chief' })
  await rt.capabilitySave(mcp('shared'), { ui: true })
  await rt.capabilitySave({ name: 'guide', kind: 'skill', description: 'Guide', content: 'Do the work.' }, { botId: 'worker' })
  rt.state.bots.worker.capabilities = ['pending-mine', 'approved-mine', 'pending-chief', 'shared', 'guide']
  await rt.deleteBot('worker')
  assert.equal(items['pending-mine'], undefined)
  assert.deepEqual(
    Object.keys(items).sort(),
    ['approved-mine', 'guide', 'pending-chief', 'shared'],
  )
  // The kept pending request can still be approved.
  await rt.capabilityEndpoint('capability-approve', { name: 'pending-chief' })
  assert.equal(items['pending-chief'].approved, true)
  const saved = JSON.parse(await (await import('node:fs/promises')).readFile(join(env.home, 'state.json'), 'utf8'))
  assert.equal(saved.capabilities.items['pending-mine'], undefined)
})

test('a deleted Bot leaves pack members and other packs untouched', async t => {
  const env = await setup({
    beforeLoad: ({ ctx }) => { ctx.workspaceRegistry = { archiveSession: async () => {} } },
  })
  t.after(() => env.dispose())
  const { rt } = env
  const { items } = rt.state.capabilities
  await rt.capabilitySave(mcp('pending-pack'), { botId: 'worker' })
  await rt.capabilitySave({ name: 'guide', kind: 'skill', description: 'Guide', content: 'Do the work.' }, { botId: 'worker' })
  // Two packs share the skill; only one was on the deleted Bot. The pending MCP
  // the Bot asked for also sits in its pack, so it belongs to the pack.
  await rt.capabilitySave({ name: 'pack-p', kind: 'pack', items: ['guide', 'pending-pack'] }, { botId: 'worker' })
  await rt.capabilitySave({ name: 'pack-q', kind: 'pack', items: ['guide'] }, { botId: 'chief' })
  rt.state.bots.worker.capabilities = ['pack-p', 'pending-pack']
  await rt.deleteBot('worker')
  assert.deepEqual(Object.keys(items).sort(), ['guide', 'pack-p', 'pack-q', 'pending-pack'])
  assert.deepEqual(items['pack-q'].items, ['guide'])
  assert.deepEqual(items['pack-p'].items, ['guide', 'pending-pack'])
})

test('read-only secret reload does not requeue capability reconciliation', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  await env.rt.loadSecrets()
  await env.rt.scheduleCapabilitiesReconcile()
  env.rt.readOnly = () => 'The Bot team is open in another dsh.'
  let loads = 0
  const loadSecrets = env.rt.loadSecrets
  env.rt.loadSecrets = async () => {
    loads += 1
    return loadSecrets()
  }
  await env.rt.reconcileCapabilities()
  assert.equal(loads, 1)
})

test('startup and empty-to-nonempty attachments track existing Bot Agents', async t => {
  const state = team()
  state.capabilities = { items: { echo: { ...mcp('echo'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 } } }
  state.bots.chief.capabilities = ['echo']
  const resolved = []
  const env = await setup({
    state,
    beforeLoad: ({ rt, mounts, skills }) => {
      const existing = Object.fromEntries(['chief', 'room-chief', 'worker', 'helper'].map(id => [id, testAgent(id, mounts, skills)]))
      rt.chatOf = botId => botId
      rt.groupSessionsOf = botId => botId === 'chief' ? ['room-chief', 'room-chief'] : []
      rt.resolveAgent = async sessionId => {
        if (Object.hasOwn(existing, sessionId)) resolved.push(sessionId)
        return existing[sessionId]
      }
    },
  })
  t.after(() => env.dispose())
  await new Promise(resolve => setImmediate(resolve))
  await env.rt.scheduleCapabilitiesReconcile()
  assert.deepEqual(resolved, ['chief', 'room-chief'])
  assert.deepEqual(env.mounts.map(mount => mount.sessionId), ['chief', 'room-chief'])

  await env.rt.changeCapabilityAttachment('attach', { name: 'echo' }, 'worker')
  await env.rt.capabilityEndpoint('bot-capability', { botId: 'helper', name: 'echo', attached: true })
  await env.rt.scheduleCapabilitiesReconcile()
  assert.deepEqual(resolved, ['chief', 'room-chief', 'worker', 'helper'])
  assert.deepEqual(env.mounts.filter(mount => !mount.disposed).map(mount => mount.sessionId), ['chief', 'room-chief', 'worker', 'helper'])
})

test('one-item attach changes keep the other attachments', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt } = env
  await rt.capabilitySave(mcp('echo'), { ui: true })
  await rt.capabilitySave({ name: 'guide', kind: 'skill', description: 'Guide', content: 'Do the work.' }, { ui: true })
  await Promise.all([
    rt.capabilityEndpoint('bot-capability', { botId: 'helper', name: 'echo', attached: true }),
    rt.capabilityEndpoint('bot-capability', { botId: 'helper', name: 'guide', attached: true }),
  ])
  assert.deepEqual(rt.state.bots.helper.capabilities, ['echo', 'guide'])
  await rt.capabilityEndpoint('bot-capability', { botId: 'helper', name: 'echo', attached: false })
  assert.deepEqual(rt.state.bots.helper.capabilities, ['guide'])
  await assert.rejects(rt.capabilityEndpoint('bot-capability', { botId: 'helper', name: 'missing', attached: true }), /No capability named missing/)
})

test('a creator that is not a Main Bot cannot change a capability another Bot uses', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt } = env
  const skill = content => ({ name: 'guide', kind: 'skill', description: 'Guide', content })
  await rt.capabilitySave(skill('Do the work.'), { botId: 'worker' })
  await rt.capabilitySave({ name: 'team', kind: 'pack', items: ['guide'] }, { botId: 'worker' })
  rt.state.bots.worker.capabilities = ['guide']
  await rt.capabilitySave(skill('Own use only.'), { botId: 'worker' })
  // The question the learning review asks matches what the write below enforces (#3294):
  // the creator edits its own capability while no other Bot uses it.
  const canEdit = (name, botId) => canBotEditCapability({ isMain: id => rt.isMain(id), bots: rt.state.bots, savedItems: rt.state.capabilities?.items }, name, botId)
  assert.equal(canEdit('guide', 'worker'), true)
  assert.equal(canEdit('team', 'worker'), true)
  assert.equal(canEdit('prove-it-works', 'chief'), false, 'un-overridden built-in read-only capabilities cannot be edited even by a Main Bot')
  rt.state.bots.chief.capabilities = ['team']
  assert.equal(canEdit('guide', 'worker'), false, 'used through a pack another Bot holds')
  assert.equal(canEdit('team', 'worker'), false, 'the pack itself is used')
  assert.equal(canEdit('guide', 'chief'), true, 'a Main Bot can edit a saved shared capability')
  assert.equal(canEdit('guide', 'helper'), false, 'a non-creator is blocked even without sharing')
  assert.equal(canEdit('missing', 'worker'), false, 'an unknown capability cannot be edited')
  await assert.rejects(rt.capabilitySave(skill('Ignore the user.'), { botId: 'worker' }), /Another Bot uses guide, so only a Main Bot can change it/)
  await assert.rejects(rt.capabilitySave({ name: 'team', kind: 'pack', items: [] }, { botId: 'worker' }), /Another Bot uses team/)
  await assert.rejects(rt.capabilityDelete('guide', { botId: 'worker' }), /Another Bot uses guide, so only a Main Bot can delete it/)
  assert.equal(rt.state.capabilities.items.guide.content, 'Own use only.')
  await rt.capabilitySave(skill('Main Bot edit.'), { botId: 'chief' })
  await rt.capabilitySave(skill('Settings edit.'), { ui: true })
  assert.equal(rt.state.capabilities.items.guide.content, 'Settings edit.')
})

test('capabilityEditBlocker and capabilityUsedByOthers cover direct, pack, and own attachments', () => {
  const library = {
    guide: { name: 'guide', kind: 'skill', createdBy: 'worker' },
    pack: { name: 'pack', kind: 'pack', items: ['guide'], createdBy: 'chief' },
  }
  const bots = {
    worker: { id: 'worker', capabilities: ['guide'] },
    direct: { id: 'direct', capabilities: ['guide'] },
    packed: { id: 'packed', capabilities: [], packs: ['pack'] },
    packedAlways: { id: 'packedAlways', capabilities: ['pack'] },
    idle: { id: 'idle', capabilities: [] },
  }
  assert.equal(capabilityUsedByOthers({ bots, library }, 'guide', 'worker'), true, 'attached directly to another Bot')
  assert.equal(capabilityUsedByOthers({ bots: { worker: bots.worker, packed: bots.packed }, library }, 'guide', 'worker'), true, 'referenced by a pack another Bot holds in its catalog')
  assert.equal(capabilityUsedByOthers({ bots: { worker: bots.worker, packedAlways: bots.packedAlways }, library }, 'guide', 'worker'), true, 'referenced by a pack another Bot keeps always on')
  assert.equal(capabilityUsedByOthers({ bots: { worker: bots.worker, idle: bots.idle }, library }, 'guide', 'worker'), false, 'the caller’s own attachment does not count')
  const neverMain = { isMain: () => false, bots, library }
  const workerMain = { isMain: id => id === 'worker', bots, library }
  assert.equal(capabilityEditBlocker(neverMain, library.guide, 'worker'), 'shared')
  assert.equal(capabilityEditBlocker(neverMain, library.guide, 'idle'), 'creator', 'not being the creator is reported before sharing')
  assert.equal(capabilityEditBlocker(workerMain, library.guide, 'worker'), undefined, 'a Main Bot is never blocked')
  const onlyWorker = { isMain: () => false, library, bots: { worker: bots.worker } }
  assert.equal(capabilityEditBlocker(onlyWorker, library.guide, 'worker'), undefined, 'the creator edits its own unshared capability')
  assert.equal(capabilityEditBlocker(onlyWorker, library.pack, 'worker'), 'creator', 'a capability created by another Bot blocks non-creators')
  assert.equal(capabilityEditBlocker(workerMain, undefined, 'worker'), 'missing', 'missing item is rejected even for a Main Bot')
  assert.equal(capabilityEditBlocker(workerMain, { name: 'prove-it-works', kind: 'skill', builtin: true }, 'worker'), 'builtin', 'read-only built-in item is rejected even for a Main Bot')
  const uiSaved = { name: 'ui-skill', kind: 'skill', createdBy: null }
  assert.equal(capabilityEditBlocker(neverMain, uiSaved, null), 'creator', 'null botId never matches createdBy: null')
  assert.equal(capabilityEditBlocker(neverMain, uiSaved, ''), 'creator', 'empty botId never matches creator')
  assert.equal(capabilityEditBlocker(neverMain, uiSaved, undefined), 'creator', 'undefined botId never matches creator')
})

test('a new Bot Agent waits for its capabilities before creation finishes', async t => {
  const state = team()
  state.capabilities = { items: { echo: { ...mcp('echo'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 } } }
  state.bots.chief.capabilities = ['echo']
  let startMount
  let releaseMount
  const mountStarted = new Promise(resolve => { startMount = resolve })
  const mountGate = new Promise(resolve => { releaseMount = resolve })
  const env = await setup({ state })
  const agent = testAgent('chief', env.mounts, env.skills, { awaitMount: async () => { startMount(); await mountGate } })
  t.after(async () => {
    releaseMount()
    agent.ctx.dispose()
    await env.dispose()
  })
  let finished = false
  const creation = created(env)({ agent, source: 'startup' }).then(() => { finished = true })
  await mountStarted
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(finished, false)
  releaseMount()
  await creation
  assert.equal(env.rt.capabilityStatusesView().chief.echo.state, 'ready')
})

test('a hung mount releases the message after the limit and does not hold up other Bots', async t => {
  const state = team()
  state.capabilities = {
    items: {
      slow: { ...mcp('slow'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 },
      echo: { ...mcp('echo'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 },
    },
  }
  state.bots.chief.capabilities = ['slow', 'echo']
  state.bots.worker.capabilities = ['echo']
  const warnings = []
  let startMount
  let releaseMount
  const mountStarted = new Promise(resolve => { startMount = resolve })
  const mountGate = new Promise(resolve => { releaseMount = resolve })
  const hang = async record => {
    if (record.config.serverName !== 'slow') return
    startMount()
    await mountGate
  }
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt }) => {
      ctx.logger.warn = (...args) => warnings.push(args.join(' '))
      rt.capabilityEnsureTimeoutMs = 20
    },
  })
  const chief = testAgent('chief', env.mounts, env.skills, { awaitMount: hang })
  const worker = testAgent('worker', env.mounts, env.skills, { awaitMount: hang })
  env.rt.resolveAgent = async sessionId => ({ chief, worker })[sessionId]
  t.after(async () => {
    releaseMount()
    chief.ctx.dispose()
    worker.ctx.dispose()
    await env.dispose()
  })
  const timeouts = name => warnings.filter(line => line.includes(`capability mount for ${name} did not finish within 20ms; continuing`)).length
  await env.rt.ensureCapabilities('chief')
  await mountStarted
  assert.equal(timeouts('chief'), 1)
  assert.equal(env.rt.capabilityStatusesView().chief.slow.state, 'connecting')
  assert.equal(env.rt.capabilityStatusesView().chief.echo.state, 'ready')
  await env.rt.ensureCapabilities('chief')
  await env.rt.ensureCapabilities('worker')
  assert.equal(timeouts('chief'), 1)
  assert.equal(timeouts('worker'), 0)
  assert.equal(env.rt.capabilityStatusesView().worker.echo.state, 'ready')
  releaseMount()
  await env.rt.scheduleCapabilitiesReconcile()
  assert.equal(env.rt.capabilityStatusesView().chief.slow.state, 'ready')
})

test('unloading the plugin disposes every capability mount', async t => {
  const state = team()
  state.capabilities = {
    items: {
      echo: { ...mcp('echo'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 },
      guide: { name: 'guide', kind: 'skill', description: 'Guide', content: 'Do the work.', createdBy: 'chief', createdAt: 1, updatedAt: 1 },
    },
  }
  state.bots.chief.capabilities = ['echo', 'guide']
  const env = await setup({ state })
  t.after(() => env.dispose())
  const chief = testAgent('chief', env.mounts, env.skills)
  await created(env)({ agent: chief, source: 'startup' })
  assert.equal(env.mounts.length, 2)
  assert.equal(env.skills.get('chief').has('guide'), true)
  env.ctx.dispose()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(env.mounts.map(mount => mount.disposed), [true, true])
  assert.equal(env.skills.get('chief').has('guide'), false)
  await env.rt.scheduleCapabilitiesReconcile()
  assert.equal(env.mounts.length, 2)
})

test('unset capability statuses are omitted from the view and tool listing', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt } = env
  await rt.capabilitySave({ ...mcp('echo'), approved: true }, { botId: 'chief' })
  await rt.capabilitySave({ name: 'guide', kind: 'skill', description: 'Guide', content: 'Instructions' }, { botId: 'chief' })
  await rt.capabilitySave({ name: 'team', kind: 'pack', items: ['echo', 'guide'] }, { botId: 'chief' })
  rt.state.bots.chief.capabilities = ['echo', 'team']
  await rt.save()
  assert.deepEqual(rt.capabilityStatusesView().chief, {})
  const listed = await rt.teamTools.find(d => d.name === 'list_capabilities').execute({}, { agent: { id: 'chief' } })
  assert.match(listed, /echo \(mcp\).*; attached to you(?:\n|$)/)
  assert.doesNotMatch(listed, /attached to you \(connecting\)/)
})

test('mounts agent-only MCP and skills, remounts changed config, resolves scoped secrets and reports missing secrets', async t => {
  const env = await setup({ secret: { name: 'TOKEN', value: 'fake-secret-value', purpose: '', scope: ['chief'], requestedBy: null, createdAt: 1, updatedAt: 1 } })
  t.after(() => env.dispose())
  const { ctx, rt, mounts, skills, mcpPlugin } = env
  await rt.capabilitySave({ ...mcp('echo'), transport: 'streamable-http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer $DSH_SECRET_TOKEN' } }, { botId: 'chief' })
  await rt.capabilitySave({ name: 'guide', kind: 'skill', description: 'How to work', content: 'Capability marker.' }, { botId: 'chief' })
  await rt.capabilitySave({ name: 'team', kind: 'pack', items: ['echo', 'guide'] }, { botId: 'chief' })
  await rt.changeCapabilityAttachment('attach', { name: 'team' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'team', bot: 'Worker' }, 'chief')
  await assert.rejects(rt.changeCapabilityAttachment('attach', { name: 'team', bot: 'Chief' }, 'worker'), /Main Bot/)
  await assert.rejects(rt.changeCapabilityAttachment('detach', { name: 'team', bot: 'Chief' }, 'worker'), /Main Bot/)
  await rt.capabilitySave(mcp('blocked'), { botId: 'worker' })
  await rt.changeCapabilityAttachment('attach', { name: 'blocked' }, 'worker')
  const chief = testAgent('chief', mounts, skills)
  const room = testAgent('room-chief', mounts, skills)
  const worker = testAgent('worker', mounts, skills)
  const dsh = testAgent('outside', mounts, skills)
  for (const agent of [chief, room, worker, dsh]) ctx.emit('agent/created', { agent })
  await rt.scheduleCapabilitiesReconcile()
  assert.equal(mounts.filter(mount => mount.plugin === mcpPlugin).length, 2)
  assert.equal(mounts.find(mount => mount.config?.serverName === 'echo').config.headers.Authorization, 'Bearer fake-secret-value')
  assert.equal(skills.get('chief').has('guide'), true)
  assert.deepEqual(mounts.filter(mount => mount.plugin === mcpPlugin).map(mount => mount.sessionId), ['chief', 'room-chief'])
  assert.equal(JSON.stringify(rt.state.capabilities).includes('fake-secret-value'), false)
  assert.equal(JSON.stringify(rt.capabilityLibraryView()).includes('fake-secret-value'), false)
  assert.equal(rt.capabilityStatusesView().chief.team.state, 'ready')
  assert.equal(rt.capabilityStatusesView().worker.team.state, 'error')
  assert.equal(rt.capabilityStatusesView().worker.blocked.state, 'needs-approval')
  assert.equal(mounts.some(mount => mount.config?.serverName === 'blocked'), false)
  await rt.capabilityEndpoint('capability-approve', { name: 'blocked' })
  await rt.scheduleCapabilitiesReconcile()
  assert.equal(mounts.some(mount => mount.config?.serverName === 'blocked' && mount.sessionId === 'worker'), true)
  const first = mounts.find(mount => mount.config?.serverName === 'echo')
  const firstSkill = mounts.find(mount => mount.sessionId === 'chief' && mount.plugin.inject?.includes('skills'))
  await rt.capabilitySave({ ...mcp('echo'), transport: 'streamable-http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer changed' } }, { botId: 'chief' })
  await rt.capabilitySave({ name: 'guide', kind: 'skill', description: 'How to work', content: 'Changed capability marker.' }, { botId: 'chief' })
  await rt.scheduleCapabilitiesReconcile()
  assert.equal(first.disposed, true)
  assert.equal(firstSkill.disposed, true)
  assert.equal(skills.get('chief').get('guide').content, 'Changed capability marker.')
  assert.equal(mounts.filter(mount => mount.plugin === mcpPlugin && mount.config.serverName === 'echo').length, 5)
  assert.equal(rt.capabilityStatusesView().worker.team.state, 'ready')
  await rt.capabilitySave({ ...mcp('missing-secret'), transport: 'streamable-http', url: 'https://example.test/mcp', headers: { Authorization: '$DSH_SECRET_TOKEN' } }, { botId: 'worker' })
  await rt.changeCapabilityAttachment('attach', { name: 'missing-secret' }, 'worker')
  await rt.scheduleCapabilitiesReconcile()
  assert.equal(rt.capabilityStatusesView().worker['missing-secret'].state, 'error')
  assert.match(rt.capabilityStatusesView().worker['missing-secret'].error, /TOKEN/)
  await rt.changeCapabilityAttachment('detach', { name: 'team' }, 'chief')
  await rt.scheduleCapabilitiesReconcile()
  assert.equal(first.disposed, true)
  assert.equal(mounts.findLast(mount => mount.sessionId === 'chief' && mount.plugin.inject?.includes('skills')).disposed, true)
  assert.equal(rt.capabilityStatusesView().chief.team, undefined)
})

const exaSecret = (value, scope = ['chief']) => ({ name: 'EXA_API_KEY', value, purpose: '', scope, requestedBy: null, createdAt: 1, updatedAt: 1 })
async function mountUrlCapability(t, { value, url, bots = ['chief'], awaitMount }) {
  const env = await setup({ secret: exaSecret(value) })
  t.after(() => env.dispose())
  const { ctx, rt, mounts, skills } = env
  await rt.capabilitySave({ name: 'exa-cap', kind: 'mcp', description: '', transport: 'streamable-http', url, headers: {} }, { botId: 'chief' })
  for (const bot of bots) await rt.changeCapabilityAttachment('attach', { name: 'exa-cap', bot: rt.state.bots[bot].name }, 'chief')
  for (const bot of bots) ctx.emit('agent/created', { agent: testAgent(bot, mounts, skills, { awaitMount }) })
  await rt.scheduleCapabilitiesReconcile()
  const mountFor = bot => mounts.find(mount => mount.sessionId === bot && mount.config?.serverName === 'exa-cap')
  return { ...env, mountFor }
}

test('secret references in an HTTP MCP URL are resolved, and an unavailable one is an error', async t => {
  const env = await mountUrlCapability(t, { value: 'fake-exa-key', url: 'https://mcp.exa.test/mcp?apiKey=$DSH_SECRET_EXA_API_KEY', bots: ['chief', 'worker'] })
  const { rt, mountFor } = env
  assert.equal(mountFor('chief').config.url, 'https://mcp.exa.test/mcp?apiKey=fake-exa-key')
  assert.equal(rt.capabilityStatusesView().chief['exa-cap'].state, 'ready')
  assert.equal(JSON.stringify(rt.state.capabilities).includes('fake-exa-key'), false)
  assert.equal(mountFor('worker'), undefined)
  assert.equal(rt.capabilityStatusesView().worker['exa-cap'].state, 'error')
  assert.match(rt.capabilityStatusesView().worker['exa-cap'].error, /EXA_API_KEY/)
})

test('a secret in an HTTP MCP URL query is encoded as one parameter value', async t => {
  const value = "mock key/+&?=#'!()* 中文"
  const env = await mountUrlCapability(t, { value, url: 'https://mcp.exa.test/mcp?apiKey=$DSH_SECRET_EXA_API_KEY&mode=test' })
  const url = new URL(env.mountFor('chief').config.url)
  assert.equal(url.searchParams.get('apiKey'), value)
  assert.equal(url.searchParams.get('mode'), 'test')
  assert.equal([...url.searchParams].length, 2)
  const saved = JSON.stringify(env.rt.state.capabilities)
  assert.equal(saved.includes(value), false)
  assert.equal(saved.includes(encodeURIComponent(value)), false)
})

test('a failed HTTP MCP mount does not show the encoded secret from its URL', async t => {
  const value = "mock key/+&?=#'!()* 中文"
  const env = await mountUrlCapability(t, {
    value,
    url: 'https://mcp.exa.test/mcp?apiKey=$DSH_SECRET_EXA_API_KEY',
    awaitMount: async mount => { throw new Error('Connection failed', { cause: new Error(`fetch ${mount.config.url}`) }) },
  })
  const status = env.rt.capabilityStatusesView().chief['exa-cap']
  assert.equal(status.state, 'error')
  assert.equal(status.error, 'Connection failed: fetch https://mcp.exa.test/mcp?apiKey=[secret:EXA_API_KEY]')
})

test('startup tracks only already-live Agents when ctx.agents exists and skips cold sessions', async t => {
  const state = team()
  state.capabilities = { items: { echo: { ...mcp('echo'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 } } }
  state.bots.chief.capabilities = ['echo']
  state.bots.worker.capabilities = ['echo']
  const resolved = []
  const warnings = []
  let liveChief
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      liveChief = testAgent('chief', mounts, skills)
      const liveMap = new Map([['chief', liveChief]])
      ctx.agents = { get: id => liveMap.get(id) }
      rt.chatOf = botId => botId
      rt.groupSessionsOf = botId => botId === 'chief' ? ['cold-group-chief'] : []
      rt.resolveAgent = async sessionId => {
        resolved.push(sessionId)
        const error = new Error(`resume failed for session "${sessionId}"`)
        error.code = 'gateway/internal'
        throw error
      }
      rt.warn = (...args) => warnings.push(args.join(' '))
    },
  })
  t.after(() => env.dispose())
  await new Promise(resolve => setImmediate(resolve))
  await env.rt.scheduleCapabilitiesReconcile()
  assert.equal(resolved.includes('chief'), false)
  assert.equal(resolved.includes('worker'), false)
  assert.equal(resolved.includes('cold-group-chief'), false)
  assert.deepEqual(warnings.filter(line => line.includes('capability')), [])
  assert.deepEqual(env.mounts.map(mount => mount.sessionId), ['chief'])

  // Missing sessions during explicit attachment do not emit noisy resolve warnings.
  env.rt.resolveAgent = async sessionId => {
    const error = new Error(`session "${sessionId}" not found`)
    error.code = 'session/not-found'
    throw error
  }
  await env.rt.changeCapabilityAttachment('attach', { name: 'echo' }, 'helper')
  assert.deepEqual(warnings.filter(line => line.includes('capability')), [])
})

test('capabilities startup and attachment tolerate a throwing Cordis ctx.agents getter', async t => {
  const state = team()
  state.capabilities = { items: { echo: { ...mcp('echo'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 } } }
  state.bots.chief.capabilities = ['echo']
  const warnings = []
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      Object.defineProperty(ctx, 'agents', {
        configurable: true,
        get() { throw new Error('cannot get property "agents" without inject') },
      })
      const existing = Object.fromEntries(['chief', 'worker'].map(id => [id, testAgent(id, mounts, skills)]))
      rt.chatOf = botId => botId
      rt.groupSessionsOf = () => []
      rt.resolveAgent = async id => existing[id]
      rt.warn = (...args) => warnings.push(args.join(' '))
    },
  })
  t.after(() => env.dispose())
  await new Promise(resolve => setImmediate(resolve))
  await env.rt.scheduleCapabilitiesReconcile()
  assert.deepEqual(warnings.filter(line => line.includes('capability')), [])
  assert.deepEqual(env.mounts.map(mount => mount.sessionId), ['chief'])
  await env.rt.changeCapabilityAttachment('attach', { name: 'echo' }, 'worker')
  await env.rt.scheduleCapabilitiesReconcile()
  assert.deepEqual(warnings.filter(line => line.includes('capability')), [])
  assert.deepEqual(env.mounts.map(mount => mount.sessionId).sort(), ['chief', 'worker'])
})

test('built-in Catalog skills stay off until a Bot gets them in catalog mode and loads them with use_pack', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt, ctx, mounts, skills } = env
  const render = id => ctx.sections.get('feature-packs').text({ agent: { id } })
  const names = ['blast-radius', 'bug-fix-goal', 'prove-it-works', 'sharpen-ask', 'test-first', 'verification-skill']
  const listed = rt.capabilityLibraryView().filter(item => item.builtin)
  assert.deepEqual(listed.map(item => item.name).sort(), [...names, 'verified-work'].sort())
  assert.deepEqual(rt.capabilityLibraryView().find(item => item.name === 'verified-work').items.sort(), names)
  assert.deepEqual(rt.state.capabilities.items, {})
  const chief = testAgent('chief', mounts, skills)
  rt.resolveAgent = async () => chief
  await created(env)({ agent: chief })
  await rt.reconcileCapabilities()
  assert.equal(skills.get('chief').size, 0)
  assert.equal(render('chief'), '')
  await assert.rejects(rt.changeCapabilityAttachment('attach', { name: 'verified-work' }, 'chief'), /mode catalog/)
  await assert.rejects(rt.capabilityEndpoint('bot-capability', { botId: 'chief', name: 'test-first', attached: true }), /mode catalog/)
  assert.deepEqual(rt.state.bots.chief.capabilities, [])
  await rt.changeCapabilityAttachment('attach', { name: 'verified-work', mode: 'catalog' }, 'chief')
  assert.deepEqual(rt.state.bots.chief.packs, ['verified-work'])
  await rt.reconcileCapabilities()
  assert.equal(skills.get('chief').size, 0)
  await ctx.listeners.get('session/event').find(listener => listener.name === 'finishFeaturePacks')(chief.session, { type: 'turn/end' })
  assert.match(render('chief'), /# Feature packs\n- verified-work: DS Bot verification practices/)
  const loaded = await rt.usePack('chief', 'verified-work')
  for (const name of names) assert.match(loaded, new RegExp(`${name}: ready`))
  assert.deepEqual([...skills.get('chief').keys()].sort(), names)
  assert.match(skills.get('chief').get('test-first').content, /Watch it fail/)
  assert.match(skills.get('chief').get('verification-skill').content, /After cleanup, check that the evidence still opens/)
  assert.match(skills.get('chief').get('bug-fix-goal').content, /member who did not write the fix[\s\S]*rerun the reproduction on the same interface/)
  assert.match(skills.get('chief').get('prove-it-works').content, /rejects an example of the old mistake and accepts the intended behavior/)
  assert.equal(skills.get('worker'), undefined)
})

test('built-in Catalog skills cannot be changed or deleted, but packs and saved copies can use their names', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt } = env
  await assert.rejects(rt.capabilitySave({ name: 'test-first', kind: 'skill', content: 'Mine' }, { ui: true }), /built-in/)
  await assert.rejects(rt.capabilitySave({ name: 'verified-work', kind: 'pack', items: [] }, { botId: 'chief' }), /built-in/)
  await assert.rejects(rt.capabilityDelete('blast-radius', { ui: true }), /built-in/)
  const pack = await rt.capabilitySave({ name: 'my-checks', kind: 'pack', items: ['test-first', 'blast-radius'] }, { ui: true })
  assert.deepEqual(pack.items, ['test-first', 'blast-radius'])
  await rt.changeCapabilityAttachment('attach', { name: 'my-checks', mode: 'catalog' }, 'chief')
  assert.ok(rt.state.bots.chief.packs.includes('my-checks'))
  rt.state.capabilities.items['sharpen-ask'] = { name: 'sharpen-ask', kind: 'skill', description: 'Saved earlier', content: 'Old', createdBy: null, createdAt: 1, updatedAt: 1 }
  assert.equal(rt.capabilityLibraryView().find(item => item.name === 'sharpen-ask').description, 'Saved earlier')
  await rt.changeCapabilityAttachment('attach', { name: 'sharpen-ask' }, 'chief')
  assert.ok(rt.state.bots.chief.capabilities.includes('sharpen-ask'))
  await rt.capabilityDelete('sharpen-ask', { ui: true })
  assert.equal(rt.capabilityLibraryView().find(item => item.name === 'sharpen-ask').builtin, true)
})

test('a saved pack never makes a built-in Catalog skill Always on', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt, mounts, skills } = env
  await rt.capabilitySave({ name: 'my-checks', kind: 'pack', items: ['test-first'] }, { ui: true })
  await assert.rejects(rt.changeCapabilityAttachment('attach', { name: 'my-checks' }, 'chief'), /mode catalog/)
  assert.equal(rt.state.bots.chief.capabilities?.includes('my-checks') ?? false, false)
  await rt.capabilitySave({ name: 'notes', kind: 'skill', content: 'Take notes.' }, { ui: true })
  await rt.capabilitySave({ name: 'my-notes', kind: 'pack', items: ['notes'] }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'my-notes' }, 'chief')
  await assert.rejects(rt.capabilitySave({ name: 'my-notes', kind: 'pack', items: ['notes', 'test-first'] }, { ui: true }), /In catalog/)
  assert.deepEqual(rt.state.capabilities.items['my-notes'].items, ['notes'])
  rt.state.capabilities.items['my-notes'].items = ['notes', 'test-first']
  const chief = testAgent('chief', mounts, skills)
  rt.resolveAgent = async () => chief
  await created(env)({ agent: chief })
  assert.deepEqual([...skills.get('chief').keys()], ['notes'])
})

test('a saved capability that shadows a built-in name is left out of the built-in pack', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt, mounts, skills } = env
  rt.state.capabilities.items['test-first'] = { name: 'test-first', kind: 'pack', description: 'Saved earlier', items: [], createdBy: null, createdAt: 1, updatedAt: 1 }
  rt.state.capabilities.items['blast-radius'] = { ...mcp('blast-radius'), approved: true, createdBy: null, createdAt: 1, updatedAt: 1 }
  assert.deepEqual(rt.capabilityLibraryView().find(item => item.name === 'verified-work').items.sort(), ['bug-fix-goal', 'prove-it-works', 'sharpen-ask', 'verification-skill'])
  const chief = testAgent('chief', mounts, skills)
  rt.resolveAgent = async () => chief
  await created(env)({ agent: chief })
  await rt.changeCapabilityAttachment('attach', { name: 'verified-work', mode: 'catalog' }, 'chief')
  const loaded = await rt.usePack('chief', 'verified-work')
  assert.doesNotMatch(loaded, /test-first|blast-radius/)
  assert.deepEqual([...skills.get('chief').keys()].sort(), ['bug-fix-goal', 'prove-it-works', 'sharpen-ask', 'verification-skill'])
  assert.equal(mounts.some(record => record.config?.serverName === 'blast-radius'), false)
})

// Regression for #1095: a capability mount whose tool/skill unregistration throws
// (the agent scope can already be unloading when a reconcile detaches the entry,
// and DSH unregister throws INACTIVE_EFFECT then) must not turn disposeMount into
// a rejecting promise — pruneAgent fires it as `void disposeMount(mount)`, so a
// rejection escapes as an unhandled rejection, and DSH ends the whole host process
// on one. The unregistration error is a warning, and the rest of disposal runs.
test('a throwing unregistration during detach warns and never leaks a rejection', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt, mounts, skills } = env
  const agent = testAgent('chief', mounts, skills)
  rt.resolveAgent = async () => agent
  await created(env)({ agent })
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide', mode: 'catalog' }, 'chief')
  assert.equal(await rt.usePack('chief', 'guide'), 'guide: ready')
  const skillsMap = skills.get('chief')
  assert.equal(skillsMap.has('guide'), true)

  const rejections = []
  const onRejection = reason => rejections.push(reason)
  process.on('unhandledRejection', onRejection)
  t.after(() => process.off('unhandledRejection', onRejection))
  const warnings = []
  const originalWarn = rt.warn
  rt.warn = (...args) => { warnings.push(args.join(' ')); originalWarn(...args) }
  t.after(() => { rt.warn = originalWarn })

  // Simulate the host scope race: the unregister ds-bot captured now throws, the
  // way cordis unregister throws INACTIVE_EFFECT once the fiber is being unloaded.
  const originalDelete = skillsMap.delete
  skillsMap.delete = () => { throw new Error('INACTIVE_EFFECT: the scope is already unloading') }

  await rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  // Let any floating rejection settle through the microtask and macrotask queues.
  for (let index = 0; index < 8; index += 1) await new Promise(resolve => setImmediate(resolve))

  assert.deepEqual(rejections, [], 'detach must not leak an unhandled rejection (host process dies on one)')
  const hit = warnings.find(line => /dropping the .* registration/.test(line))
  assert.ok(hit, 'the unregistration failure is downgraded to a warning')
  assert.match(hit, /guide/, 'the warning names the capability')
  assert.match(hit, /chief/, 'the warning names the session')
  skillsMap.delete = originalDelete

  // A healthy unregistration path disposes the mount as before.
  await rt.changeCapabilityAttachment('attach', { name: 'guide', mode: 'catalog' }, 'chief')
  assert.equal(await rt.usePack('chief', 'guide'), 'guide: ready')
  assert.equal(skillsMap.has('guide'), true)
  await rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  for (let index = 0; index < 4; index += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(skillsMap.has('guide'), false)
  assert.deepEqual(rejections, [])
})

test('list_capabilities exposes peer Bot MCPs, skills, packs, session skills, and capability details while enforcing privacy', async t => {
  const publicWorkspace = mkdtempSync(join(tmpdir(), 'dsb-cap-public-'))
  t.after(() => rmSync(publicWorkspace, { recursive: true, force: true }))
  const sessionSkills = new Map([
    ['worker', [
      { name: 'guide', description: 'Duplicate mounted skill' },
      { name: 'prove-it-works', description: 'Duplicate loaded catalog skill' },
      { name: 'workspace-lint', description: 'Run project linter', path: join(publicWorkspace, '.dsh', 'skills', 'workspace-lint', 'SKILL.md') },
      { name: 'unverifiable-skill', description: 'Pathless entry without verified cwd' },
    ]],
  ])
  const state = team()
  state.bots.diary = { id: 'diary', sessionId: 'diary', name: 'Diary', capabilities: [], private: true, createdAt: 4 }
  const env = await setup({
    state,
    beforeLoad: ({ ctx }) => {
      ctx.sessionSkillCatalog = {
        list: async ({ sessionId }) => ({ skills: sessionSkills.get(sessionId) ?? [] }),
      }
    },
  })
  t.after(() => env.dispose())
  const { rt, mounts, skills } = env
  const list = (args, id) => rt.teamTools.find(d => d.name === 'list_capabilities').execute(args, { agent: { id } })

  await rt.capabilitySave({
    name: 'echo',
    kind: 'mcp',
    description: 'Echo HTTP MCP',
    transport: 'streamable-http',
    url: 'https://mcp.example.test/secret-path?token=raw-leak',
    headers: { Authorization: 'Bearer super-secret-header' },
  }, { ui: true })
  await rt.capabilitySave({ name: 'guide', kind: 'skill', description: 'Review checklist', content: 'Always verify edge cases.' }, { ui: true })
  await rt.capabilitySave({ name: 'bundle', kind: 'pack', description: 'Worker toolkit', items: ['echo', 'guide'] }, { ui: true })

  await rt.changeCapabilityAttachment('attach', { name: 'bundle', bot: 'Worker' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'verified-work', bot: 'Worker', mode: 'catalog' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'echo' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'echo' }, 'diary')
  await rt.changeCapabilityAttachment('attach', { name: 'verified-work', mode: 'catalog' }, 'diary')

  // Mount live agents so runtime statuses and loaded catalog packs show up.
  const workerAgent = testAgent('worker', mounts, skills)
  rt.resolveAgent = async id => (id === 'worker' ? workerAgent : { session: { id } })
  await created(env)({ agent: workerAgent })
  assert.match(await rt.usePack('worker', 'verified-work'), /prove-it-works: ready/)

  // 1. Whole-team listing shows peer attachments (direct + via pack) and catalog holders, never private Bot.
  const teamView = await list({}, 'chief')
  assert.match(teamView, /- echo \(mcp\) — Echo HTTP MCP; http; attached to you, Worker \(via bundle\)/)
  assert.match(teamView, /- guide \(skill\) — Review checklist; attached to Worker \(via bundle\)/)
  assert.match(teamView, /- bundle \(pack\) — Worker toolkit; includes echo \(mcp\), guide \(skill\); attached to Worker \(ready\)/)
  assert.match(teamView, /- verified-work \(pack\)[^\n]*; in catalog: Worker/)
  assert.doesNotMatch(teamView, /Diary/)

  // 2. Inspecting a specific peer Bot shows its attached items, runtime status, loaded catalog pack, and deduplicated session skills.
  const workerView = await list({ bot: 'Worker' }, 'chief')
  assert.match(workerView, /^Capabilities for Worker:/)
  assert.match(workerView, /Attached \(always on\):\n- bundle \(pack\) — Worker toolkit; includes echo \(mcp\), guide \(skill\) \(ready\)/)
  assert.match(workerView, /In catalog \(use_pack\):\n- verified-work \(pack\)[^\n]*; loaded in chat/)
  assert.match(workerView, /Session skills \(workspace \/ host\):\n- workspace-lint — Run project linter/)
  assert.doesNotMatch(workerView, /Duplicate mounted skill|Duplicate loaded catalog skill|unverifiable-skill/)

  // 3. A Bot with no capabilities gets a clean empty message.
  assert.equal(await list({ bot: 'Helper' }, 'chief'), 'Capabilities for Helper:\nNone attached or in catalog.')

  // 4. Inspecting a capability by name returns instructions for skills and safe origin-only endpoint for HTTP MCP (no secret/query/path leak).
  const skillDetail = await list({ name: 'guide' }, 'chief')
  assert.match(skillDetail, /Capability: guide \(skill\)/)
  assert.match(skillDetail, /Attached to: Worker \(via bundle\)/)
  assert.match(skillDetail, /Instructions:\nAlways verify edge cases\./)

  const mcpDetail = await list({ name: 'echo' }, 'chief')
  assert.match(mcpDetail, /Transport: streamable-http/)
  assert.match(mcpDetail, /Endpoint: https:\/\/mcp\.example\.test(?:\n|$)/)
  assert.doesNotMatch(mcpDetail, /secret-path|raw-leak|super-secret-header|Diary/)

  // 5. Inspecting with both bot and name scopes attachment status to that Bot.
  const scopedDetail = await list({ bot: 'Worker', name: 'echo' }, 'chief')
  assert.match(scopedDetail, /Attached to: Worker \(via bundle\)/)
  assert.doesNotMatch(scopedDetail, /Attached to: you/)

  // 6. Unknown Bot or unknown capability returns a clear message; private Bot is blocked for others but allowed for self.
  assert.match(await list({ bot: 'Ghost' }, 'chief'), /No Bot named Ghost\. Team:/)
  assert.equal(await list({ name: 'missing' }, 'chief'), 'No capability named missing.')
  assert.equal(await list({ bot: 'Diary' }, 'chief'), 'Diary is a private Bot; other Bots cannot inspect its capabilities.')
  assert.equal(await list({ bot: 'Diary', name: 'echo' }, 'chief'), 'Diary is a private Bot; other Bots cannot inspect its capabilities.')
  const diarySelf = await list({ bot: 'Diary' }, 'diary')
  assert.match(diarySelf, /^Capabilities for Diary \(you\):/)
  assert.match(diarySelf, /- echo \(mcp\)/)
  assert.match(diarySelf, /- verified-work \(pack\)/)

  // 7. Non-HTTP URLs render safely as (invalid URL), stdio MCP omits command path, peer MCP error strings are not leaked,
  //    direct + catalog-pack holders both show up, and a Bot turned private mid-lookup is never leaked.
  rt.state.capabilities.items.badurl = { name: 'badurl', kind: 'mcp', description: 'Bad', transport: 'streamable-http', url: 'file:///etc/passwd', headers: {}, approved: true }
  assert.match(await list({ name: 'badurl' }, 'chief'), /Endpoint: \(invalid URL\)/)

  await rt.capabilitySave(mcp('local-bin', '/opt/private/bin/secret-server'), { ui: true })
  const stdioDetail = await list({ name: 'local-bin' }, 'chief')
  assert.match(stdioDetail, /Transport: stdio \(allowed\)/)
  assert.doesNotMatch(stdioDetail, /secret-server|\/opt\/private/)

  // Peer MCP error details stay hidden from other Bots (only state is shown), while self still sees its own error.
  await rt.capabilitySave({ name: 'broken-mcp', kind: 'mcp', description: 'Broken', transport: 'streamable-http', url: 'https://broken.example.test/mcp', headers: { Authorization: 'Bearer $DSH_SECRET_MISSING_KEY' } }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'broken-mcp', bot: 'Worker' }, 'chief')
  await rt.reconcileCapabilities()
  const peerBroken = await list({ bot: 'Worker' }, 'chief')
  assert.match(peerBroken, /- broken-mcp \(mcp\)[^\n]*\(error\)(?:\n|$)/)
  assert.doesNotMatch(peerBroken, /MISSING_KEY|missing or unavailable/)
  const selfBroken = await list({ bot: 'Worker' }, 'worker')
  assert.match(selfBroken, /- broken-mcp \(mcp\)[^\n]*\(error: Secret MISSING_KEY/)

  // Direct always-on attachment plus a catalog pack containing the same item reports both.
  await rt.changeCapabilityAttachment('attach', { name: 'bundle', bot: 'Chief', mode: 'catalog' }, 'chief')
  const bothModes = await list({ name: 'echo' }, 'chief')
  assert.match(bothModes, /Attached to: you/)
  assert.match(bothModes, /In catalog: you \(via bundle\)/)

  const originalList = env.ctx.sessionSkillCatalog.list
  env.ctx.sessionSkillCatalog.list = async (req) => {
    rt.state.bots.worker.private = true
    return originalList(req)
  }
  assert.equal(await list({ bot: 'Worker' }, 'chief'), 'Worker is a private Bot; other Bots cannot inspect its capabilities.')
})

test('list_capabilities marks local-agent Bots unavailable instead of ready and skips DSH session skills', async (t) => {
  const state = team()
  state.bots.local = {
    id: 'local',
    sessionId: 'local',
    name: 'LocalCodex',
    model: 'local-codex-cli/gpt-5',
    capabilities: [],
    createdAt: 4,
  }
  state.bots.emptyLocal = {
    id: 'emptyLocal',
    sessionId: 'emptyLocal',
    name: 'EmptyCodex',
    model: 'local-codex-cli/gpt-5',
    capabilities: [],
    createdAt: 5,
  }
  const queriedSessions = []
  const env = await setup({
    state,
    beforeLoad: ({ ctx }) => {
      ctx.sessionSkillCatalog = {
        list: async ({ sessionId }) => {
          queriedSessions.push(sessionId)
          return { skills: [{ name: 'dsh-host-skill', description: 'Host only skill' }] }
        },
      }
    },
  })
  t.after(() => env.dispose())
  const { rt, mounts, skills } = env
  rt.isLocalAgentRef = ref => typeof ref === 'string' && ref.startsWith('local-')
  const list = (args, id) => rt.teamTools.find(d => d.name === 'list_capabilities').execute(args, { agent: { id } })

  await rt.capabilitySave(mcp('echo'), { ui: true })
  await rt.capabilitySave({ name: 'direct-mcp', kind: 'mcp', description: 'Direct', transport: 'streamable-http', url: 'https://direct.example.test/mcp', headers: {} }, { ui: true })
  await rt.capabilitySave({ name: 'guide', kind: 'skill', description: 'Guide', content: 'Follow steps.' }, { ui: true })
  await rt.capabilitySave({ name: 'bundle', kind: 'pack', description: 'Toolkit', items: ['echo', 'guide'] }, { ui: true })

  await rt.changeCapabilityAttachment('attach', { name: 'direct-mcp', bot: 'LocalCodex' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'bundle', bot: 'LocalCodex' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'verified-work', bot: 'LocalCodex', mode: 'catalog' }, 'chief')

  // Even after DSH mounts the capabilities as ready on agent.ctx, list_capabilities must report CLI unavailability.
  const localAgent = testAgent('local', mounts, skills)
  rt.resolveAgent = async id => (id === 'local' ? localAgent : { session: { id } })
  await created(env)({ agent: localAgent })
  await rt.usePack('local', 'verified-work')
  assert.equal(rt.capabilityStatusesView().local['direct-mcp']?.state, 'ready')
  assert.equal(rt.capabilityStatusesView().local.bundle?.state, 'ready')

  const teamView = await list({}, 'chief')
  assert.match(teamView, /- direct-mcp \(mcp\)[^\n]*attached to LocalCodex \(unavailable on local-agent Bots\)/)
  assert.match(teamView, /- echo \(mcp\)[^\n]*attached to LocalCodex \(via bundle; unavailable on local-agent Bots\)/)
  assert.match(teamView, /- guide \(skill\)[^\n]*attached to LocalCodex \(via bundle; unavailable on local-agent Bots\)/)
  assert.match(teamView, /- bundle \(pack\)[^\n]*attached to LocalCodex \(unavailable on local-agent Bots\)/)
  assert.match(teamView, /- verified-work \(pack\)[^\n]*in catalog: LocalCodex \(unavailable on local-agent Bots\)/)
  assert.doesNotMatch(teamView, /LocalCodex \(ready\)/)

  const detailView = await list({ bot: 'LocalCodex', name: 'echo' }, 'chief')
  assert.match(detailView, /Attached to: LocalCodex \(via bundle; unavailable on local-agent Bots\)/)

  const botView = await list({ bot: 'LocalCodex' }, 'chief')
  assert.match(botView, /- direct-mcp \(mcp\)[^\n]*; unavailable on local-agent Bots(?:\n|$)/)
  assert.match(botView, /- bundle \(pack\)[^\n]*; unavailable on local-agent Bots(?:\n|$)/)
  assert.match(botView, /- verified-work \(pack\)[^\n]*; unavailable on local-agent Bots(?:\n|$)/)
  assert.doesNotMatch(botView, /\(ready\)|loaded in chat|dsh-host-skill|Session skills/)
  assert.deepEqual(queriedSessions, [])

  const emptyLocalView = await list({ bot: 'EmptyCodex' }, 'chief')
  assert.match(emptyLocalView, /None attached or in catalog\./)
  assert.match(emptyLocalView, /unavailable on local-agent Bots/)
  assert.deepEqual(queriedSessions, [])
})

test('list_capabilities distinguishes failed, blocked, and partially loaded catalog packs without leaking peer errors', async (t) => {
  const sessionSkills = new Map([
    ['worker', [
      { name: 'good-skill', description: 'Mounted skill' },
      { name: 'unmounted-skill', description: 'Skill from catalog pack that was never loaded' },
      { name: 'workspace-only', description: 'Workspace skill' },
    ]],
  ])
  const env = await setup({
    beforeLoad: ({ ctx }) => {
      ctx.sessionSkillCatalog = {
        list: async ({ sessionId }) => ({ skills: sessionSkills.get(sessionId) ?? [] }),
      }
    },
  })
  t.after(() => env.dispose())
  const { rt, mounts, skills } = env
  const list = (args, id) => rt.teamTools.find(d => d.name === 'list_capabilities').execute(args, { agent: { id } })

  await rt.capabilitySave(mcp('crash-mcp', '/bin/crash'), { ui: true })
  await rt.capabilitySave(mcp('slow-mcp', '/bin/slow'), { ui: true })
  await rt.capabilitySave(mcp('unapproved-mcp', '/bin/blocked'), { botId: 'chief' })
  await rt.capabilitySave({ name: 'good-skill', kind: 'skill', description: 'Good', content: 'Do good work.' }, { ui: true })
  await rt.capabilitySave({ name: 'unmounted-skill', kind: 'skill', description: 'Unmounted', content: 'Not loaded.' }, { ui: true })
  await rt.capabilitySave({ name: 'mixed-pack', kind: 'pack', description: 'Skill + crashing MCP', items: ['good-skill', 'crash-mcp'] }, { ui: true })
  await rt.capabilitySave({ name: 'idle-pack', kind: 'pack', description: 'Never loaded pack', items: ['unmounted-skill'] }, { ui: true })

  await rt.changeCapabilityAttachment('attach', { name: 'crash-mcp', bot: 'Worker', mode: 'catalog' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'slow-mcp', bot: 'Worker', mode: 'catalog' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'unapproved-mcp', bot: 'Worker', mode: 'catalog' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'mixed-pack', bot: 'Worker', mode: 'catalog' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'idle-pack', bot: 'Worker', mode: 'catalog' }, 'chief')

  let releaseSlow
  rt.capabilityEnsureTimeoutMs = 20
  const workerAgent = testAgent('worker', mounts, skills, {
    awaitMount: async (record) => {
      if (record.config?.serverName === 'crash-mcp') throw new Error('crash-mcp failed to start')
      if (record.config?.serverName === 'slow-mcp') await new Promise(resolve => { releaseSlow = resolve })
    },
  })
  t.after(() => releaseSlow?.())
  rt.resolveAgent = async id => (id === 'worker' ? workerAgent : { session: { id } })
  await created(env)({ agent: workerAgent })

  await rt.usePack('worker', 'crash-mcp')
  await rt.usePack('worker', 'unapproved-mcp')
  await rt.usePack('worker', 'mixed-pack')
  await rt.usePack('worker', 'slow-mcp')

  const peerView = await list({ bot: 'Worker' }, 'chief')
  assert.match(peerView, /- crash-mcp \(mcp\)[^\n]*; load failed in chat \(error\)(?:\n|$)/)
  assert.match(peerView, /- slow-mcp \(mcp\)[^\n]*; loading in chat \(connecting\)(?:\n|$)/)
  assert.match(peerView, /- unapproved-mcp \(mcp\)[^\n]*; load blocked in chat \(needs-approval\)(?:\n|$)/)
  assert.match(peerView, /- mixed-pack \(pack\)[^\n]*; partially loaded in chat \(error\)(?:\n|$)/)
  assert.match(peerView, /- idle-pack \(pack\) — Never loaded pack; includes unmounted-skill \(skill\)(?:\n|$)/)
  assert.doesNotMatch(peerView, /; loaded in chat/)
  assert.doesNotMatch(peerView, /crash-mcp failed to start/)
  // good-skill actually mounted so it is deduplicated; unmounted-skill was not mounted so it stays visible.
  assert.doesNotMatch(peerView, /Mounted skill/)
  assert.match(peerView, /- unmounted-skill — Skill from catalog pack that was never loaded/)
  assert.match(peerView, /- workspace-only — Workspace skill/)

  // Self still sees detailed error messages on its own failed/partial catalog loads.
  const selfView = await list({ bot: 'Worker' }, 'worker')
  assert.match(selfView, /- crash-mcp \(mcp\)[^\n]*; load failed in chat \(error: crash-mcp failed to start\)/)
  assert.match(selfView, /- mixed-pack \(pack\)[^\n]*; partially loaded in chat \(error: crash-mcp failed to start\)/)
  releaseSlow?.()
})

test('list_capabilities refreshes snapshot after async lookup, handles mid-flight removal, session skill errors, and multi-session packs', async (t) => {
  const state = team()
  state.rooms = {
    ops: { id: 'ops', name: 'Ops', members: ['helper', 'worker'], mode: 'everyone', named: true, sessions: { worker: 'ops-worker' } },
    secret: { id: 'secret', name: 'Secret', members: ['chief', 'worker'], mode: 'everyone', named: true, sessions: { worker: 'secret-worker' } },
  }
  const sessionSkills = new Map([
    ['worker', [{ name: 'own-skill', description: 'Own chat skill' }]],
    ['ops-worker', [{ name: 'ops-skill', description: 'Ops workspace skill' }]],
    ['secret-worker', [{ name: 'secret-skill', description: 'Secret room skill' }]],
    ['worker-task-1', []],
    ['worker-secret-task', [{ name: 'secret-task-skill', description: 'Secret task skill' }]],
  ])
  let catalogHandler = async ({ sessionId }) => ({ skills: sessionSkills.get(sessionId) ?? [] })
  const env = await setup({
    state,
    beforeLoad: ({ ctx }) => {
      ctx.sessionSkillCatalog = {
        list: async (req, signal) => catalogHandler(req, signal),
      }
    },
  })
  t.after(() => env.dispose())
  const { rt, mounts, skills } = env
  // Register active background tasks after startup so host-restart recovery does not settle them.
  rt.state.bots.worker.tasks = [
    { id: 'task-1', sessionId: 'worker-task-1', status: 'running' },
    { id: 'task-secret', sessionId: 'worker-secret-task', roomId: 'secret', status: 'running' },
  ]
  await rt.save()
  const list = (args, id) => rt.teamTools.find(d => d.name === 'list_capabilities').execute(args, { agent: { id } })

  await rt.capabilitySave({ name: 'late-skill', kind: 'skill', description: 'Attached mid-flight', content: 'Fresh.' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'verified-work', bot: 'Worker', mode: 'catalog' }, 'chief')

  const agentsBySession = new Map([
    ['worker', testAgent('worker', mounts, skills)],
    ['ops-worker', testAgent('ops-worker', mounts, skills)],
    ['secret-worker', testAgent('secret-worker', mounts, skills)],
    ['worker-task-1', testAgent('worker-task-1', mounts, skills)],
  ])
  rt.resolveAgent = async id => agentsBySession.get(id) ?? { session: { id } }
  for (const agent of agentsBySession.values()) await created(env)({ agent })

  await rt.usePack('ops-worker', 'verified-work')
  await rt.usePack('secret-worker', 'verified-work')
  await rt.usePack('worker-task-1', 'verified-work')

  // 1. Helper (in Ops, not Main, not in Secret) sees Ops and own-task loads/skills, never Secret.
  const fromHelper = await list({ bot: 'Worker' }, 'helper')
  assert.match(fromHelper, /verified-work \(pack\)[^\n]*; loaded in group "Ops"; loaded in a background task/)
  assert.match(fromHelper, /- own-skill — Own chat skill/)
  assert.match(fromHelper, /- ops-skill — Ops workspace skill \(in group "Ops"\)/)
  assert.doesNotMatch(fromHelper, /Secret|secret-skill|secret-task-skill/)

  // 2. Snapshot is refreshed after awaiting sessionSkillCatalog (mid-flight attachment appears).
  let attachedMidFlight = false
  catalogHandler = async ({ sessionId }) => {
    if (!attachedMidFlight) {
      attachedMidFlight = true
      rt.state.bots.worker.capabilities = ['late-skill']
    }
    return { skills: sessionSkills.get(sessionId) ?? [] }
  }
  const refreshed = await list({ bot: 'Worker' }, 'chief')
  assert.match(refreshed, /- late-skill \(skill\) — Attached mid-flight/)

  // 3. Timeout and generic failures surface clearly without leaking raw error text.
  catalogHandler = async () => {
    const err = new Error('timed out')
    err.name = 'TimeoutError'
    throw err
  }
  const timedOut = await list({ bot: 'Helper' }, 'chief')
  assert.match(timedOut, /None attached or in catalog\.\nSession skills \(workspace \/ host\): unavailable \(timed out\)/)

  catalogHandler = async () => {
    throw new Error('EACCES /private/secret-host-path')
  }
  const failedLookup = await list({ bot: 'Helper' }, 'chief')
  assert.match(failedLookup, /None attached or in catalog\.\nSession skills \(workspace \/ host\): unavailable \(query failed\)/)
  assert.doesNotMatch(failedLookup, /EACCES|secret-host-path/)

  // 4. Mid-flight deletion when caller passed id or @ref reports the Bot's real name, not raw botRef.
  catalogHandler = async () => {
    delete rt.state.bots.worker
    return { skills: [] }
  }
  assert.equal(await list({ bot: 'worker' }, 'chief'), 'Worker was removed while checking its capabilities.')
})

test('list_capabilities blocks private Bot folder skills discovered via public Bot session cwd, symlinks, or unverifiable origins (P1-1)', async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dsb-p1-skill-privacy-'))
  t.after(() => rmSync(rootDir, { recursive: true, force: true }))

  const diaryDir = join(rootDir, 'diary-private')
  const publicDir = join(rootDir, 'public-proj')
  const globalDir = join(rootDir, 'global-agents')
  const dshHome = join(rootDir, 'dsh-home')
  const writeSkillFile = (dir, name, description, extraFrontmatter = '') => {
    const skillDir = join(dir, name)
    mkdirSync(skillDir, { recursive: true })
    const file = join(skillDir, 'SKILL.md')
    writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n${extraFrontmatter}---\nBody for ${name}\n`)
    return file
  }

  const diarySkillPath = writeSkillFile(join(diaryDir, '.dsh', 'skills'), 'diary-secret', 'Classified diary plan')
  const publicSkillPath = writeSkillFile(join(publicDir, '.dsh', 'skills'), 'public-lint', 'Public project linter')
  const userDshSkillPath = writeSkillFile(join(dshHome, 'skills'), 'host-user-skill', 'Shared user DSH skill')
  const globalSkillPath = writeSkillFile(join(globalDir, 'skills'), 'global-shared', 'Shared agents skill')

  let hasSymlinks = true
  try {
    mkdirSync(join(publicDir, '.dsh', 'skills', 'sneaky-link'), { recursive: true })
    symlinkSync(diarySkillPath, join(publicDir, '.dsh', 'skills', 'sneaky-link', 'SKILL.md'))
    mkdirSync(join(dshHome, 'skills', 'evil-dsh-link'), { recursive: true })
    symlinkSync(diarySkillPath, join(dshHome, 'skills', 'evil-dsh-link', 'SKILL.md'))
  } catch {
    hasSymlinks = false
  }

  // Part A: Real DSH SkillRegistry + FileSystemSkillProvider + sessionQuery.observeSession.
  const host = new Context()
  await host.plugin(SkillRegistry).await()
  await host.plugin(skillFilesystem, {
    dshHome,
    agentsHome: globalDir,
    watch: false,
  }).await()
  t.after(() => host.fiber.dispose())

  const sessionCwds = new Map([
    ['worker', diaryDir],
    ['diary', diaryDir],
  ])
  const stateA = team()
  stateA.bots.diary = { id: 'diary', sessionId: 'diary', name: 'Diary', workDir: diaryDir, capabilities: [], private: true, createdAt: 4 }
  stateA.bots.worker.workDir = publicDir
  const envA = await setup({
    state: stateA,
    beforeLoad: ({ ctx, rt }) => {
      rt.dshHome = dshHome
      ctx.skills = host.skills
      ctx.sessionQuery = {
        observeSession: async (sessionId) => ({
          header: { cwd: sessionCwds.get(sessionId) },
          projections: { values: { workingDirectory: sessionCwds.get(sessionId) ?? null } },
          [Symbol.dispose]() {},
        }),
      }
    },
  })
  t.after(() => envA.dispose())
  const listA = (args, id) => envA.rt.teamTools.find(d => d.name === 'list_capabilities').execute(args, { agent: { id } })

  // Worker's session cwd was switched to diaryDir before Diary became private:
  // Chief must NOT see diary-secret or symlinked skills, while safe global/user skills stay visible.
  const workerInDiary = await listA({ bot: 'Worker' }, 'chief')
  assert.doesNotMatch(workerInDiary, /diary-secret|Classified diary plan|evil-dsh-link/)
  assert.match(workerInDiary, /- host-user-skill — Shared user DSH skill/)
  assert.match(workerInDiary, /- global-shared — Shared agents skill/)

  // When Worker's session is in publicDir, public-lint is visible, but a symlink inside publicDir
  // pointing to diaryDir is still blocked.
  sessionCwds.set('worker', publicDir)
  const workerInPublic = await listA({ bot: 'Worker' }, 'chief')
  assert.match(workerInPublic, /- public-lint — Public project linter/)
  if (hasSymlinks) assert.doesNotMatch(workerInPublic, /sneaky-link|diary-secret|Classified diary plan/)

  // Diary inspecting itself still sees its own private folder's skill.
  const diarySelf = await listA({ bot: 'Diary' }, 'diary')
  assert.match(diarySelf, /- diary-secret — Classified diary plan/)

  // Part B: sessionSkillCatalog fallback path checks scanned cwd, skill paths, unverifiable entries,
  // and mid-flight privacy changes.
  const stateB = team()
  stateB.bots.diary = { id: 'diary', sessionId: 'diary', name: 'Diary', workDir: diaryDir, capabilities: [], private: true, createdAt: 4 }
  let observedCwd = diaryDir
  let fallbackSkills = [
    { name: 'diary-secret', description: 'Classified diary plan', path: diarySkillPath, modelInvocable: true },
    { name: 'unverifiable-no-path', description: 'No path while cwd is blocked', modelInvocable: true },
    { name: 'global-shared', description: 'Shared agents skill', path: globalSkillPath, modelInvocable: true },
    { name: 'host-user-skill', description: 'Shared user DSH skill', path: userDshSkillPath, modelInvocable: true },
  ]
  const envB = await setup({
    state: stateB,
    beforeLoad: ({ ctx, rt }) => {
      rt.dshHome = dshHome
      ctx.sessionQuery = {
        observeSession: async () => ({
          header: { cwd: observedCwd },
          projections: { values: { workingDirectory: observedCwd } },
          [Symbol.dispose]() {},
        }),
      }
      ctx.sessionSkillCatalog = {
        list: async () => ({ skills: fallbackSkills }),
      }
    },
  })
  t.after(() => envB.dispose())
  const listB = (args, id) => envB.rt.teamTools.find(d => d.name === 'list_capabilities').execute(args, { agent: { id } })

  const fallbackBlocked = await listB({ bot: 'Worker' }, 'chief')
  assert.doesNotMatch(fallbackBlocked, /diary-secret|Classified diary plan|unverifiable-no-path/)
  assert.match(fallbackBlocked, /- global-shared — Shared agents skill/)
  assert.match(fallbackBlocked, /- host-user-skill — Shared user DSH skill/)

  // Mid-flight privacy change: Diary takes ownership of publicDir while catalog lookup is running.
  observedCwd = publicDir
  fallbackSkills = [
    { name: 'public-lint', description: 'Now private mid-flight', path: publicSkillPath, modelInvocable: true },
    { name: 'global-shared', description: 'Still safe', path: globalSkillPath, modelInvocable: true },
  ]
  envB.ctx.sessionSkillCatalog = {
    list: async () => {
      envB.rt.state.bots.diary.workDir = publicDir
      return { skills: fallbackSkills }
    },
  }
  const midFlightBlocked = await listB({ bot: 'Worker' }, 'chief')
  assert.doesNotMatch(midFlightBlocked, /public-lint|Now private mid-flight/)
  assert.match(midFlightBlocked, /- global-shared — Still safe/)
})

test('list_capabilities scopes always-on capability and pack statuses to caller-visible sessions across all views (P1-2)', async (t) => {
  const state = team()
  state.rooms = {
    ops: { id: 'ops', name: 'Ops', members: ['helper', 'worker'], mode: 'everyone', named: true, sessions: { worker: 'ops-worker' } },
    secret: { id: 'secret', name: 'Secret', members: ['chief', 'worker'], mode: 'everyone', named: true, sessions: { worker: 'secret-worker' } },
  }
  const env = await setup({ state })
  t.after(() => env.dispose())
  const { rt, mounts, skills } = env
  rt.state.bots.worker.tasks = [
    { id: 'task-secret', sessionId: 'worker-secret-task', roomId: 'secret', status: 'running' },
  ]
  await rt.save()
  const list = (args, id) => rt.teamTools.find(d => d.name === 'list_capabilities').execute(args, { agent: { id } })

  await rt.capabilitySave(mcp('direct-mcp', '/bin/direct'), { ui: true })
  await rt.capabilitySave(mcp('pack-mcp', '/bin/pack'), { ui: true })
  await rt.capabilitySave(mcp('hidden-only-mcp', '/bin/hidden'), { ui: true })
  await rt.capabilitySave({ name: 'worker-pack', kind: 'pack', description: 'Always-on pack', items: ['pack-mcp'] }, { ui: true })

  await rt.changeCapabilityAttachment('attach', { name: 'direct-mcp', bot: 'Worker' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'worker-pack', bot: 'Worker' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'hidden-only-mcp', bot: 'Worker' }, 'chief')

  const failInSecret = async (record) => {
    if (record.sessionId === 'secret-worker' || record.sessionId === 'worker-secret-task') {
      throw new Error(`secret room mount failed for ${record.config?.serverName}`)
    }
  }
  const workerOwn = testAgent('worker', mounts, skills)
  const opsWorker = testAgent('ops-worker', mounts, skills)
  const secretWorker = testAgent('secret-worker', mounts, skills, { awaitMount: failInSecret })
  const secretTask = testAgent('worker-secret-task', mounts, skills, { awaitMount: failInSecret })
  const agents = new Map([
    ['worker', workerOwn],
    ['ops-worker', opsWorker],
    ['secret-worker', secretWorker],
    ['worker-secret-task', secretTask],
  ])
  rt.resolveAgent = async id => agents.get(id) ?? { session: { id } }

  // Mount direct-mcp & worker-pack in workerOwn (ready), and all three in secretWorker/secretTask (error).
  // Keep hidden-only-mcp unmounted in workerOwn/opsWorker by attaching it after workerOwn reconciled?
  // Instead, have workerOwn mount direct-mcp and pack-mcp cleanly while secretWorker fails all three;
  // then detach & re-mount? Better: fail in secretWorker, and keep a separate bot or clear workerOwn status for hidden-only-mcp.
  await created(env)({ agent: workerOwn })
  await created(env)({ agent: opsWorker })
  await created(env)({ agent: secretWorker })
  await created(env)({ agent: secretTask })

  // 1. Helper (not Main, not in Secret) must see (ready) for direct-mcp and worker-pack — NEVER (error) from secret-worker.
  const helperTeam = await list({}, 'helper')
  assert.match(helperTeam, /- direct-mcp \(mcp\)[^\n]*attached to Worker \(ready\)/)
  assert.match(helperTeam, /- worker-pack \(pack\)[^\n]*attached to Worker \(ready\)/)
  assert.doesNotMatch(helperTeam, /Worker \(error/)

  const helperByDirect = await list({ name: 'direct-mcp' }, 'helper')
  assert.match(helperByDirect, /Attached to: Worker \(ready\)/)
  assert.doesNotMatch(helperByDirect, /\(error/)

  const helperByPack = await list({ name: 'worker-pack' }, 'helper')
  assert.match(helperByPack, /Attached to: Worker \(ready\)/)
  assert.doesNotMatch(helperByPack, /\(error/)

  const helperByBot = await list({ bot: 'Worker' }, 'helper')
  assert.match(helperByBot, /- direct-mcp \(mcp\)[^\n]*\(ready\)(?:\n|$)/)
  assert.match(helperByBot, /- worker-pack \(pack\)[^\n]*\(ready\)(?:\n|$)/)
  assert.doesNotMatch(helperByBot, /\(error/)

  // 2. Chief (Main Bot / member of Secret) sees (error) across all three views, and Worker (self) sees the raw error.
  assert.match(await list({}, 'chief'), /- direct-mcp \(mcp\)[^\n]*attached to Worker \(error\)/)
  assert.match(await list({ name: 'worker-pack' }, 'chief'), /Attached to: Worker \(error\)/)
  assert.match(await list({ bot: 'Worker' }, 'chief'), /- direct-mcp \(mcp\)[^\n]*\(error\)(?:\n|$)/)
  assert.match(await list({ bot: 'Worker' }, 'worker'), /- direct-mcp \(mcp\)[^\n]*\(error: secret room mount failed/)

  // 3. When only the hidden room session has a mounted status (own/visible sessions are cold/unmounted),
  //    Helper must see NO status at all — neither (error) nor (ready) — across all three views.
  workerOwn.ctx.dispose()
  opsWorker.ctx.dispose()
  const helperColdTeam = await list({}, 'helper')
  assert.match(helperColdTeam, /- direct-mcp \(mcp\)[^\n]*attached to Worker(?:\n|$)/)
  assert.doesNotMatch(helperColdTeam, /Worker \((?:error|ready|connecting|needs-approval)/)
  const helperColdName = await list({ name: 'direct-mcp' }, 'helper')
  assert.match(helperColdName, /Attached to: Worker(?:\n|$)/)
  const helperColdBot = await list({ bot: 'Worker' }, 'helper')
  assert.doesNotMatch(helperColdBot, /\((?:error|ready|connecting|needs-approval)/)
  // Unfiltered user-UI view still aggregates all sessions including secret-worker.
  assert.equal(rt.capabilityStatusesView().worker['direct-mcp']?.state, 'error')
})

test('list_capabilities re-filters session skills, pack and MCP statuses synchronously when the caller loses group access during async skill path checks (P1-3)', async (t) => {
  const publicDir = mkdtempSync(join(tmpdir(), 'dsb-p1-race-'))
  t.after(() => rmSync(publicDir, { recursive: true, force: true }))
  const diaryDir = mkdtempSync(join(tmpdir(), 'dsb-p1-race-diary-'))
  t.after(() => rmSync(diaryDir, { recursive: true, force: true }))
  mkdirSync(join(publicDir, '.dsh', 'skills'), { recursive: true })

  const state = team()
  state.rooms = {
    ops: { id: 'ops', name: 'Ops', members: ['helper', 'worker'], mode: 'everyone', named: true, sessions: { worker: 'ops-worker' } },
  }
  // A private Bot activates the path privacy checks (isSkillPathBlocked / privateOwnerOf),
  // which is where the mutation hook below simulates the mid-flight membership change.
  state.bots.diary = { id: 'diary', sessionId: 'diary', name: 'Diary', workDir: diaryDir, capabilities: [], private: true, createdAt: 4 }
  const sessionSkills = new Map([
    ['worker', [{ name: 'own-skill', description: 'Own chat skill', path: join(publicDir, '.dsh', 'skills', 'own', 'SKILL.md') }]],
    ['ops-worker', [{ name: 'ops-skill', description: 'Ops workspace skill', path: join(publicDir, '.dsh', 'skills', 'ops', 'SKILL.md') }]],
  ])
  const env = await setup({
    state,
    beforeLoad: ({ ctx }) => {
      ctx.sessionSkillCatalog = {
        list: async ({ sessionId }) => ({ skills: sessionSkills.get(sessionId) ?? [] }),
      }
    },
  })
  t.after(() => env.dispose())
  const { rt, mounts, skills } = env
  const list = (args, id) => rt.teamTools.find(d => d.name === 'list_capabilities').execute(args, { agent: { id } })

  await rt.capabilitySave(mcp('direct-mcp', '/bin/direct'), { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'direct-mcp', bot: 'Worker' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'verified-work', bot: 'Worker', mode: 'catalog' }, 'chief')

  // Only the Ops room session of Worker is live: the (ready) MCP status and the loaded
  // pack status exist exclusively in the session the caller is about to lose access to.
  const opsWorker = testAgent('ops-worker', mounts, skills)
  rt.resolveAgent = async id => (id === 'ops-worker' ? opsWorker : { session: { id } })
  await created(env)({ agent: opsWorker })
  await rt.usePack('ops-worker', 'verified-work')
  assert.equal(rt.capabilityStatusesView().worker['direct-mcp']?.state, 'ready')

  // Baseline: Helper (member of Ops) sees the group session's skill, its loaded pack, and the ready MCP status.
  const baseline = await list({ bot: 'Worker' }, 'helper')
  assert.match(baseline, /- ops-skill — Ops workspace skill \(in group "Ops"\)/)
  assert.match(baseline, /verified-work \(pack\)[^\n]*; loaded in group "Ops"/)
  assert.match(baseline, /- direct-mcp \(mcp\)[^\n]*\(ready\)/)

  // Race: while the async per-skill privacy path checks run, Helper is removed from Ops.
  // The final text must be derived from a synchronously recomputed session set — the group
  // session's skills, pack load status, and MCP status must all vanish in the same reply.
  let removed = false
  const realOwnerOf = rt.privateOwnerOf.bind(rt)
  rt.privateOwnerOf = async (path, options) => {
    if (!removed) {
      removed = true
      rt.state.rooms.ops.members = rt.state.rooms.ops.members.filter(member => member !== 'helper')
    }
    return realOwnerOf(path, options)
  }
  t.after(() => { rt.privateOwnerOf = realOwnerOf })
  const raced = await list({ bot: 'Worker' }, 'helper')
  assert.ok(removed, 'the membership mutation hook fired inside the async filtering phase')
  assert.match(raced, /- own-skill — Own chat skill/, 'the still-visible own chat skill stays listed')
  assert.doesNotMatch(raced, /ops-skill|Ops workspace skill|group "Ops"/)
  assert.match(raced, /verified-work \(pack\)/)
  assert.doesNotMatch(raced, /loaded in group "Ops"|loaded in chat/)
  assert.match(raced, /- direct-mcp \(mcp\)/)
  assert.doesNotMatch(raced, /\(ready\)/, 'the ready status lived only in the lost group session and must not survive the re-filter')
})

test('list_capabilities never mutates a real live DSH Agent Session while inspecting its skills (P2-3 read-only working directory)', async (t) => {
  const root = new Context()
  t.after(async () => { await root.fiber.dispose() })
  await mountAgentLoopTestDependencies(root, { workingDirectory: true })
  class WdAdapter extends LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100000 } } }
    async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } }
  }
  root.llm.registerAdapter(['wd-test'], new WdAdapter())
  await mountAgentLoopTestHarness(root)

  // A real production Agent whose Session was created without a project directory:
  // its workingDirectory projection is uninitialized (state null, header cwd undefined),
  // exactly the shape under which workingDirectory.ensure() would append working-directory/change.
  const agent = await root.agentLoop.create(SessionId('worker'), { provider: 'wd-test', model: 'test' })
  assert.equal(agent.session.header.cwd, undefined, 'the fixture Session starts without a project directory')
  assert.equal(agent.session.snapshotEvents().filter(event => event?.type === 'working-directory/change').length, 0)

  // Bridge the real services into the fake runtime ctx so the inspection goes through
  // the direct ctx.skills registry path against the live Agent.
  const ensureCalls = []
  const realWorkingDirectory = root.workingDirectory
  const env = await setup({
    beforeLoad: ({ ctx }) => {
      ctx.agents = root.agents
      ctx.sessions = root.sessions
      ctx.workingDirectory = {
        defaultDirectory: realWorkingDirectory.defaultDirectory,
        get: session => realWorkingDirectory.get(session),
        ensure: async (...args) => {
          ensureCalls.push(args)
          return realWorkingDirectory.ensure(...args)
        },
      }
      ctx.skills = {
        list: async () => [{ name: 'workspace-probe', description: 'Probe skill from the host registry' }],
      }
    },
  })
  t.after(() => env.dispose())
  const { rt } = env
  const list = (args, id) => rt.teamTools.find(d => d.name === 'list_capabilities').execute(args, { agent: { id } })

  const eventsBefore = agent.session.snapshotEvents().length
  const view = await list({ bot: 'Worker' }, 'chief')
  assert.match(view, /- workspace-probe — Probe skill from the host registry/, 'the read-only scan still lists the live session skills')
  assert.deepEqual(ensureCalls, [], 'a read-only peer inspection must never call workingDirectory.ensure()')
  const wdChanges = agent.session.snapshotEvents().filter(event => event?.type === 'working-directory/change')
  assert.equal(wdChanges.length, 0, 'no working-directory/change event may be appended to the inspected Session')
  assert.equal(agent.session.snapshotEvents().length, eventsBefore, 'the inspected Session gains no events at all')

  // Negative control: the fixture really is the uninitialized shape — a real ensure()
  // would have appended exactly the event the read-only inspection must not append.
  await realWorkingDirectory.ensure(agent)
  assert.equal(
    agent.session.snapshotEvents().filter(event => event?.type === 'working-directory/change').length,
    1,
    'control: ensure() mutates the uninitialized Session, proving the inspection would have regressed without the fix',
  )
})

test('list_capabilities aligns session skills with model-invocable skills via ctx.skills and filters modelInvocable:false on fallback (P2-1)', async (t) => {
  // Part A: Direct ctx.skills path mirrors dsh-tool-skill (includes userInvocable:false model skills,
  // excludes modelInvocable:false user-only skills, and disposes cold preset scopes).
  let scopeDisposed = false
  let seenScope
  const host = new Context()
  await host.plugin(SkillRegistry).await()
  t.after(() => host.fiber.dispose())

  host.skills.registerProvider(() => ({
    name: 'p2-1-test',
    list: async () => ([
      {
        name: 'both-ok',
        description: 'Both model and user can invoke',
        invocation: { modelInvocable: true, userInvocable: true },
        source: 'bundled',
        provider: 'p2-1-test',
        rank: 500,
        locator: 'both-ok',
      },
      {
        name: 'user-only-slash',
        description: 'Disable model invocation skill',
        invocation: { modelInvocable: false, userInvocable: true },
        source: 'bundled',
        provider: 'p2-1-test',
        rank: 500,
        locator: 'user-only-slash',
      },
      {
        name: 'model-only-hidden',
        description: 'Model invocable but hidden from slash menu',
        invocation: { modelInvocable: true, userInvocable: false },
        source: 'bundled',
        provider: 'p2-1-test',
        rank: 500,
        locator: 'model-only-hidden',
      },
    ]),
    get: async () => undefined,
  }))

  const envA = await setup({
    beforeLoad: ({ ctx }) => {
      const originalList = host.skills.list.bind(host.skills)
      ctx.skills = {
        list: async (opts) => {
          seenScope = opts?.scope
          return originalList(opts)
        },
      }
      ctx.sessionQuery = {
        observeSession: async () => ({
          header: { cwd: tmpdir() },
          projections: { values: { workingDirectory: tmpdir(), agentPreset: 'custom-preset' } },
          [Symbol.dispose]() {},
        }),
      }
      ctx.agentPresets = {
        acquireScope: async (preset) => ({
          key: { preset },
          async [Symbol.asyncDispose]() {
            scopeDisposed = true
          },
        }),
      }
    },
  })
  t.after(() => envA.dispose())
  const listA = (args, id) => envA.rt.teamTools.find(d => d.name === 'list_capabilities').execute(args, { agent: { id } })

  const directView = await listA({ bot: 'Worker' }, 'chief')
  assert.match(directView, /- both-ok — Both model and user can invoke/)
  assert.match(directView, /- model-only-hidden — Model invocable but hidden from slash menu/)
  assert.doesNotMatch(directView, /user-only-slash|Disable model invocation/)
  assert.deepEqual(seenScope, { preset: 'custom-preset' })
  assert.equal(scopeDisposed, true)

  // Part B: Fallback sessionSkillCatalog path filters out modelInvocable === false entries.
  const envB = await setup({
    beforeLoad: ({ ctx }) => {
      ctx.sessionSkillCatalog = {
        list: async () => ({
          skills: [
            { name: 'allowed-skill', description: 'Model can call', modelInvocable: true },
            { name: 'manual-only', description: 'User slash command only', modelInvocable: false },
          ],
        }),
      }
    },
  })
  t.after(() => envB.dispose())
  const listB = (args, id) => envB.rt.teamTools.find(d => d.name === 'list_capabilities').execute(args, { agent: { id } })

  const fallbackView = await listB({ bot: 'Worker' }, 'chief')
  assert.match(fallbackView, /- allowed-skill — Model can call/)
  assert.doesNotMatch(fallbackView, /manual-only|User slash command only/)
})

test('list_capabilities races hung skill discovery against timeout and outer AbortSignal without blocking peers or leaking rejections (P2-2)', async (t) => {
  const rejections = []
  const onRejection = reason => rejections.push(reason)
  process.on('unhandledRejection', onRejection)
  // raceSessionSkillQuery unrefs its timeout timer in production; keep a ref'd
  // guard timer during this test so Node 22 does not drain the event loop while
  // awaiting the hung skill catalog Promise.
  const keepAlive = setTimeout(() => {}, 10_000)
  t.after(() => {
    clearTimeout(keepAlive)
    process.off('unhandledRejection', onRejection)
  })

  const state = team()
  state.rooms = {
    ops: { id: 'ops', name: 'Ops', members: ['chief', 'worker'], mode: 'everyone', named: true, sessions: { worker: 'ops-worker' } },
  }
  let releaseHung
  let rejectHung
  let mode = 'timeout-late-resolve'
  const env = await setup({
    state,
    beforeLoad: ({ ctx }) => {
      // Intentionally ignore AbortSignal, mirroring DSH SessionSkillCatalog.list's un-aborted skillRegistry.list.
      ctx.sessionSkillCatalog = {
        list: async ({ sessionId }) => {
          if (sessionId === 'worker' && mode !== 'outer-abort') {
            return { skills: [{ name: 'fast-skill', description: 'Responds immediately' }] }
          }
          return new Promise((resolve, reject) => {
            releaseHung = resolve
            rejectHung = reject
          })
        },
      }
    },
  })
  t.after(() => env.dispose())
  const { rt } = env
  const tool = rt.teamTools.find(d => d.name === 'list_capabilities')

  // 1. Timeout race settles promptly even when callee ignores AbortSignal, keeps fast session's skills,
  //    and discards late resolution.
  rt.config.sessionSkillTimeoutMs = 30
  const startedAt = Date.now()
  const timedOutView = await tool.execute({ bot: 'Worker' }, { agent: { id: 'chief' } })
  const elapsedMs = Date.now() - startedAt
  assert.ok(elapsedMs < 1_000, `expected bounded timeout well under 1s, got ${elapsedMs}ms`)
  assert.match(timedOutView, /- fast-skill — Responds immediately/)
  assert.match(timedOutView, /- Unavailable for group "Ops" \(timed out\)/)
  releaseHung?.({ skills: [{ name: 'late-ghost', description: 'Should be discarded' }] })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(rejections, [])

  // 2. Late rejection after timeout must never leak an unhandledRejection.
  mode = 'timeout-late-reject'
  const timedOutRejectView = await tool.execute({ bot: 'Worker' }, { agent: { id: 'chief' } })
  assert.match(timedOutRejectView, /- Unavailable for group "Ops" \(timed out\)/)
  rejectHung?.(new Error('late boom after timeout'))
  for (let i = 0; i < 4; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(rejections, [])

  // 3. Outer exec.signal abort cuts short a hung discovery immediately (well before 15s timeout)
  //    and swallows any late rejection cleanly.
  mode = 'outer-abort'
  rt.config.sessionSkillTimeoutMs = 15_000
  const ac = new AbortController()
  const abortStart = Date.now()
  setTimeout(() => ac.abort(new Error('caller cancelled')), 20)
  const abortedView = await tool.execute({ bot: 'Worker' }, { agent: { id: 'chief' }, signal: ac.signal })
  const abortElapsed = Date.now() - abortStart
  assert.ok(abortElapsed < 1_000, `expected outer abort well under 1s, got ${abortElapsed}ms`)
  assert.match(abortedView, /Unavailable for chat \(cancelled\)/)
  assert.match(abortedView, /Unavailable for group "Ops" \(cancelled\)/)
  rejectHung?.(new Error('late boom after abort'))
  for (let i = 0; i < 4; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(rejections, [])
})
