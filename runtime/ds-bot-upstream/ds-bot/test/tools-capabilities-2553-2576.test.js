// Regression tests for two host bugs:
//   #2553 — `new-part: ctx.tools.schemas is not a function` on DSH 0.2.3-alpha.3,
//     where the tools service renamed schemas()/definitions() to getAll(). Tool
//     scoping must enumerate through whichever API the host offers, never throw
//     a TypeError, and must not silently expose denied connector/plugin/hidden
//     tools when enumeration is unavailable.
//   #2576 — detach_capability reported success but never took effect and
//     state.json never updated: capability mutations rode non-required saves,
//     whose writes the store can skip silently, so the in-memory change never
//     reached the disk and `capabilitiesStateSaved` never fired the reconcile
//     that unmounts the capability. Mutations must ride required saves, roll
//     back in memory when the write fails, and detach must report honestly
//     (no-op detach, pack-inherited capability).
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import repl from 'node:repl'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createRuntime } from '../index.js'
import { toolSchemasByName, toolSchemasOf } from '../src/host/tools.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { fakeContext } from './fake-ctx.js'

function patchFsp(method, replace) {
  const original = fsp[method]
  fsp[method] = replace(original)
  syncBuiltinESMExports()
  return () => {
    fsp[method] = original
    syncBuiltinESMExports()
  }
}

const team = () => ({
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', sessionId: 'chief', name: 'Chief', capabilities: [], createdAt: 1 },
    worker: { id: 'worker', sessionId: 'worker', name: 'Worker', capabilities: [], createdAt: 2 },
  },
  rooms: { room: { id: 'room', members: ['chief'], sessions: { chief: 'room-chief' }, admin: 'chief', mode: 'everyone' } },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  revision: 1,
})

function home() {
  const directory = mkdtempSync(join(tmpdir(), 'dsb-2553-2576-'))
  writeFileSync(join(directory, 'state.json'), JSON.stringify(team()))
  return directory
}

// One scoped Agent whose ctx records every tools.restrict()/register() call.
function scopedAgent(sessionId, record) {
  const agent = {
    id: sessionId,
    session: { id: sessionId, header: { cwd: '/team' } },
    status: 'idle',
    ctx: {
      tools: {
        register: (tool) => { record.registrations.push({ sessionId, name: tool.name }); return () => {} },
        restrict: (filter) => {
          const entry = { sessionId, deny: [...(filter.deny ?? [])], lifted: false }
          record.restrictions.push(entry)
          return () => { entry.lifted = true }
        },
      },
      effect: execute => (typeof execute === 'function' ? execute() : undefined),
      on: () => () => {},
      extend(meta) { return Object.assign(Object.create(this), meta) },
    },
  }
  return agent
}

function setup({ tools, services = {} } = {}) {
  const directory = home()
  const ctx = fakeContext({ services })
  if (tools !== undefined) {
    for (const key of Object.keys(ctx.tools)) delete ctx.tools[key]
    Object.assign(ctx.tools, tools)
  }
  const rt = createRuntime(ctx, { home: directory, github: false, diagnosticsFile: false })
  ctx.sessionTitle = { rename: async () => {} }
  const record = { registrations: [], restrictions: [] }
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) agents.set(sessionId, scopedAgent(sessionId, record))
    return agents.get(sessionId)
  }
  rt.resolveAgent = async sessionId => agentOf(sessionId)
  return {
    ctx,
    rt,
    record,
    agentOf,
    home: directory,
    async stop() {
      ctx.dispose()
      rmSync(directory, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

const stateFile = directory => JSON.parse(readFileSync(join(directory, 'state.json'), 'utf8'))

// ---------------------------------------------------------------------------
// #2553 — ctx.tools.schemas renamed/absent (DSH 0.2.3-alpha.3 compatibility)
// ---------------------------------------------------------------------------

test('#2553 toolSchemasOf reads schemas() on DSH 0.2.2 hosts', () => {
  let scoped
  const ctx = { tools: { schemas: agent => { scoped = agent?.id; return [{ name: 'seen', description: 'd', parameters: {} }] } } }
  const agent = { id: 'a' }
  assert.deepEqual(toolSchemasOf(ctx, agent), [{ name: 'seen', description: 'd', parameters: {} }])
  assert.equal(scoped, 'a', 'the agent scope is passed through')
})

test('#2553 toolSchemasOf reads getAll() on DSH 0.2.3 hosts and projects schema fields only', () => {
  const ctx = {
    tools: {
      getAll: () => [{
        name: 'seen',
        description: 'd',
        parameters: { type: 'object' },
        output: { schema: {}, render: () => [] },
        execute: async () => {},
        guidance: { order: 1 },
      }],
    },
  }
  const agent = { id: 'a' }
  const schemas = toolSchemasOf(ctx, agent)
  assert.equal(Array.isArray(schemas), true)
  assert.deepEqual(schemas, [{ name: 'seen', description: 'd', parameters: { type: 'object' } }])
})

test('#2553 toolSchemasOf reads definitions() when neither schemas nor getAll exist', () => {
  const ctx = { tools: { definitions: () => [{ name: 'seen', description: 'd', parameters: {}, execute: async () => {} }] } }
  assert.deepEqual(toolSchemasOf(ctx, { id: 'a' }), [{ name: 'seen', description: 'd', parameters: {} }])
})

test('#2553 toolSchemasOf returns undefined when the host offers no enumeration and when it throws', () => {
  assert.equal(toolSchemasOf({ tools: {} }, { id: 'a' }), undefined)
  assert.equal(toolSchemasOf({}, { id: 'a' }), undefined)
  assert.equal(toolSchemasOf({ tools: { getAll: () => { throw new Error('root unavailable') } } }, { id: 'a' }), undefined)
})

test('#2553 scoping a Bot Agent never throws when schemas is absent (DSH 0.2.3)', async t => {
  for (const variant of ['getAll', 'none']) {
    await t.test(variant, async t => {
      const tools = {
        register: () => () => {},
        restrict: () => () => {},
        guard: () => () => {},
        ...(variant === 'getAll'
          ? { getAll: () => [{ name: 'ask_user_question', description: '', parameters: {} }, { name: 'subagent', description: '', parameters: {} }] }
          : {}),
      }
      const env = setup({ tools })
      t.after(env.stop)
      await env.rt.load()
      const agent = env.agentOf('chief')
      // The exact crash path of #2553: hideBotUnusedTools ran unguarded ctx.tools.schemas().
      assert.doesNotThrow(() => env.rt.hideBotUnusedTools(agent))
      // Hidden global tools are masked — through getAll() enumeration, or
      // fail-closed blind deny when the host offers no enumeration at all.
      const denied = env.record.restrictions.flatMap(entry => entry.deny)
      assert.ok(denied.includes('ask_user_question'), `${variant}: ask_user_question is masked, got ${JSON.stringify(denied)}`)
      assert.ok(denied.includes('subagent'), `${variant}: subagent is masked, got ${JSON.stringify(denied)}`)
    })
  }
})

test('#2553 agent/created never crashes new-part flows when enumeration is missing or throwing', async t => {
  const tools = {
    register: () => () => {},
    restrict: () => () => {},
    guard: () => () => {},
    getAll: () => { throw new Error('ToolRegistryUnavailableError: no root') },
  }
  const env = setup({ tools })
  t.after(env.stop)
  await env.rt.load()
  const listener = env.ctx.listeners.get('agent/created').find(fn => String(fn).includes('hideBotUnusedTools'))
  assert.ok(listener)
  const agent = env.agentOf('chief')
  await assert.doesNotReject(listener({ agent }))
  // Even with enumeration throwing, hidden tools are blind-denied (fail closed).
  const denied = env.record.restrictions.flatMap(entry => entry.deny)
  assert.ok(denied.includes('ask_user_question'), `hidden tools masked despite enumeration failure, got ${JSON.stringify(denied)}`)
})

test('#2553 syncScopedTools sweeps live Agents without throwing when schemas is absent', async t => {
  const tools = { register: () => () => {}, restrict: () => () => {}, guard: () => () => {} }
  const env = setup({ tools })
  t.after(env.stop)
  await env.rt.load()
  const agent = env.agentOf('chief')
  env.ctx.get = name => (name === 'agents' ? { list: () => [agent], get: () => agent } : undefined)
  assert.doesNotThrow(() => env.rt.syncScopedTools?.())
})

test('#2553 system-prompt assembly never throws when schemas is absent', async t => {
  const tools = {
    register: () => () => {},
    restrict: () => () => {},
    guard: () => () => {},
    getAll: () => [{ name: 'ask_user_question', description: '', parameters: {} }],
  }
  const env = setup({ tools })
  t.after(env.stop)
  await env.rt.load()
  const agent = env.agentOf('chief')
  env.rt.hideBotUnusedTools(agent)
  const listener = env.ctx.listeners.get('system-prompt/assemble').find(fn => fn.name === 'scopeTeamTools')
  assert.ok(listener)
  const assembled = await listener({}, { agent }, async () => ({ tools: [{ name: 'unrelated' }] }))
  // Never throws; unrelated assembly shape is preserved.
  assert.deepEqual(assembled, { tools: [{ name: 'unrelated' }] })
})

// ---------------------------------------------------------------------------
// #2576 — detach reports success without effect; state.json never updates
// ---------------------------------------------------------------------------

test('#2576 attach then detach persists to state.json and reload shows the capability gone', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide', bot: 'Worker' }, 'chief')
  assert.deepEqual(rt.state.bots.worker.capabilities, ['guide'])
  assert.deepEqual(stateFile(env.home).bots.worker.capabilities, ['guide'], 'attach lands in state.json')
  await rt.changeCapabilityAttachment('detach', { name: 'guide', bot: 'Worker' }, 'chief')
  assert.deepEqual(rt.state.bots.worker.capabilities, [])
  assert.deepEqual(stateFile(env.home).bots.worker.capabilities, [], 'detach lands in state.json')

  // Simulated restart: a fresh runtime over the same directory sees the capability gone.
  const ctx2 = fakeContext({ services: {} })
  const rt2 = createRuntime(ctx2, { home: env.home, github: false, diagnosticsFile: false })
  ctx2.sessionTitle = { rename: async () => {} }
  await rt2.load()
  assert.deepEqual(rt2.state.bots.worker.capabilities, [], 'a restart keeps the detach')
  ctx2.dispose()
})

test('#2576 detach unmounts the skill from the live Agent without a manual reconcile', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt, ctx } = env
  await rt.load()
  const mounts = []
  const skillsBySession = new Map()
  const skills = new Map()
  skillsBySession.set('chief', skills)
  const disposers = []
  const agentCtx = {
    extend(meta) { return Object.assign(Object.create(this), meta) },
    effect(execute) { const dispose = execute(); if (typeof dispose === 'function') disposers.push(dispose) },
    plugin(plugin, config) {
      const record = { plugin, config, disposed: false }
      mounts.push(record)
      if (plugin.inject?.includes('skills')) {
        plugin.apply({
          skills: { register(skill) { skills.set(skill.name, skill); return () => skills.delete(skill.name) } },
          effect: execute => { record.cleanup = execute() },
        })
      }
      return { await: async () => {}, dispose: () => { record.disposed = true; record.cleanup?.() } }
    },
    dispose() { for (const dispose of disposers.reverse()) dispose() },
  }
  const agent = { id: 'chief', session: { id: 'chief' }, ctx: agentCtx, status: 'running' }
  rt.resolveAgent = async () => agent
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  const created = ctx.listeners.get('agent/created').find(listener => listener.name === 'prepareCapabilities')
  await created({ agent })
  assert.equal(skills.has('guide'), true, 'skill mounts on the live Agent')
  await rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  // The save completing fires capabilitiesStateSaved, whose reconcile prunes the mount.
  for (let attempt = 0; attempt < 50 && skills.has('guide'); attempt += 1) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(skills.has('guide'), false, 'the skill unmounts after detach')
})

test('#2576 a failed save rejects the detach and rolls the attachment back in memory', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'])

  // A write that cannot land (the store skipped or failed it) must surface as an
  // error — never as the silent success of #2576 — and leave the memory state intact.
  const realSave = rt.save
  rt.save = options => (options?.required === true ? Promise.reject(new Error('write skipped: host is read-only')) : realSave(options))
  await assert.rejects(rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief'), /write skipped|cannot save/)
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'], 'memory keeps the attachment when the write fails')
  rt.save = realSave

  // Once writes go through again the detach succeeds — both in memory and on disk.
  await rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  assert.deepEqual(rt.state.bots.chief.capabilities, [])
  assert.deepEqual(stateFile(env.home).bots.chief.capabilities, [])
})

test('#2576 detach of a never-attached capability does not claim success', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  const result = await rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  assert.equal(result.changed, false, 'nothing was attached, so nothing changed')
  assert.equal(result.attached, false)
})

test('#2576 detach of a pack-inherited skill reports the inheritance instead of success', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.capabilitySave({ name: 'bundle', kind: 'pack', items: ['guide'] }, { ui: true })
  // The pack is attached always-on: guide is mounted only through the pack.
  await rt.changeCapabilityAttachment('attach', { name: 'bundle' }, 'chief')
  const result = await rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  assert.equal(result.changed, false, 'guide was never directly attached')
  assert.deepEqual(result.inheritedVia, ['bundle'], 'the inheritance is reported')
  assert.deepEqual(rt.state.bots.chief.capabilities, ['bundle'], 'the pack stays attached')

  // Even when the direct attachment really existed, detaching it must disclose the rest.
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  const direct = await rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  assert.equal(direct.changed, true)
  assert.deepEqual(direct.inheritedVia, ['bundle'], 'still mounted through the pack after the direct detach')
  assert.deepEqual(rt.state.bots.chief.capabilities, ['bundle'])
})

test('#2576 the detach tool output is honest about no-ops and pack inheritance', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.capabilitySave({ name: 'bundle', kind: 'pack', items: ['guide'] }, { ui: true })
  const tool = rt.teamTools.find(def => def.name === 'detach_capability')
  const exec = { agent: { id: 'chief' } }

  // Never attached: no "Detached" claim.
  const noop = await tool.execute({ name: 'guide' }, exec)
  assert.doesNotMatch(String(noop), /^Detached/, `no-op detach must not claim success, got: ${noop}`)

  // Directly attached: honest detach.
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  const detached = await tool.execute({ name: 'guide' }, exec)
  assert.match(String(detached), /Detached guide/)

  // Inherited through an always-on pack: the inheritance is disclosed.
  await rt.changeCapabilityAttachment('attach', { name: 'bundle' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  const inherited = await tool.execute({ name: 'guide' }, exec)
  assert.match(String(inherited), /bundle/, `pack inheritance disclosed, got: ${inherited}`)
  assert.match(String(inherited), /still/)
})

test('#2576 read-only hosts refuse the detach instead of reporting success', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')

  // Hand the lock to a live foreign holder: this host turns read-only.
  writeFileSync(join(env.home, 'state.lock'), JSON.stringify({ pid: 1, host: 'foreign-host', token: 'foreign', since: Date.now() }))
  await rt.refresh()
  assert.notEqual(rt.readOnly(), undefined, 'a live foreign lock holder makes this host read-only')
  await assert.rejects(rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief'), /open in another dsh|read-only|cannot/)
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'], 'a refused detach changes nothing')
})

test('#2576 a mid-flight lock takeover rejects the save and rolls the detach back', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'])

  // writeCheck() passes — the lock file still shows this host's token — then a
  // foreign host takes the lock over before the required write runs: the write
  // fails with ELOCKLOST, so the detach must reject and restore memory (#2576).
  writeFileSync(join(env.home, 'state.lock'), JSON.stringify({ pid: 1, host: 'foreign-host', token: 'foreign', since: Date.now() }))
  await assert.rejects(rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief'), /lock|cannot save|read-only/i)
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'], 'the detach is rolled back when the write cannot land')
})

test('#2576 capability approval and deletion also ride required saves', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'echo', kind: 'mcp', transport: 'stdio', command: 'node', args: [], env: {} }, { ui: true })
  const requiredSaves = []
  const realSave = rt.save
  rt.save = (options) => { if (options?.required === true) requiredSaves.push('required'); return realSave(options) }
  await rt.capabilityEndpoint('capability-approve', { name: 'echo' })
  await rt.capabilityEndpoint('capability-delete', { name: 'echo' })
  assert.ok(requiredSaves.length >= 2, `mutations use required saves (got ${requiredSaves.length})`)
})

// ---------------------------------------------------------------------------
// Review round 1 — PTC run_code masking, exact-name fail-closed, serialization
// ---------------------------------------------------------------------------

test('#2553 toolSchemasOf treats a PTC run_code-only list as non-enumerable', () => {
  const ptc = { tools: { getAll: () => [{ name: 'run_code', description: 'Run code', parameters: {} }] } }
  assert.equal(toolSchemasOf(ptc, { id: 'a' }), undefined, 'a sole run_code transport entry is not an enumeration')
  const mixed = { tools: { getAll: () => [{ name: 'run_code', parameters: {} }, { name: 'bash', parameters: {} }] } }
  assert.deepEqual(toolSchemasOf(mixed, { id: 'a' })?.map(schema => schema.name), ['run_code', 'bash'], 'run_code among other tools stays enumerable')
})

test('#2553 toolSchemasOf filters invalid entries and detaches parameters', () => {
  const parameters = { type: 'object', properties: { q: { type: 'string' } } }
  const ctx = {
    tools: {
      getAll: () => [
        null,
        'a-string',
        { description: 'no name' },
        { name: 'valid', description: 'd', parameters },
      ],
    },
  }
  const schemas = toolSchemasOf(ctx, { id: 'a' })
  assert.deepEqual(schemas?.map(schema => schema.name), ['valid'], 'entries without a string name are filtered')
  assert.notEqual(schemas[0].parameters, parameters, 'parameters are detached from the live definition')
  assert.deepEqual(schemas[0].parameters, parameters)
  parameters.properties.q.type = 'number'
  assert.equal(schemas[0].parameters.properties.q.type, 'string', 'later host mutations do not leak into the projection')
})

test('#2553 a PTC run_code-only transport list does not disarm the hidden or exact masks', async t => {
  const tools = {
    register: () => () => {},
    restrict: () => () => {},
    guard: () => () => {},
    getAll: () => [{ name: 'run_code', description: 'PTC transport', parameters: {} }],
  }
  const env = setup({ tools })
  t.after(env.stop)
  await env.rt.load()
  const agent = env.agentOf('chief')
  env.rt.hideBotUnusedTools(agent)
  const denied = env.record.restrictions.flatMap(entry => entry.deny)
  assert.ok(denied.includes('ask_user_question'), `hidden tools are blind-denied under PTC, got ${JSON.stringify(denied)}`)
  assert.ok(denied.includes('subagent'), `delegation tools are blind-denied under PTC, got ${JSON.stringify(denied)}`)
})

test('#2553 exact-name masks apply blind under PTC and still lift when the rules clear', async t => {
  const tools = {
    register: () => () => {},
    restrict: () => () => {},
    guard: () => () => {},
    getAll: () => [{ name: 'run_code', description: 'PTC transport', parameters: {} }],
  }
  const env = setup({ tools })
  t.after(env.stop)
  await env.rt.load()
  const agent = env.agentOf('chief')

  // Plugin exact-name denials are blind-applied even when enumeration is PTC-only.
  env.rt.pluginDeniedRules = () => ({ prefixes: [], exact: ['dangerous_tool'], scopedDenied: new Set(), protectedTools: new Set() })
  env.rt.hideBotUnusedTools(agent)
  let denied = env.record.restrictions.flatMap(entry => entry.deny)
  assert.ok(denied.includes('dangerous_tool'), `exact plugin denials apply blind, got ${JSON.stringify(denied)}`)

  // The rules clearing lifts the blind denials again — enumeration or not.
  env.rt.pluginDeniedRules = () => ({ prefixes: [], exact: [], scopedDenied: new Set(), protectedTools: new Set() })
  const pluginMaskCalls = env.record.restrictions.length
  env.rt.reapplyToolMasks()
  denied = env.record.restrictions.slice(pluginMaskCalls).flatMap(entry => entry.deny)
  assert.ok(!denied.includes('dangerous_tool'), 'the cleared denial is not re-applied')
  assert.ok(env.record.restrictions.filter(entry => entry.deny.includes('dangerous_tool')).every(entry => entry.lifted), 'the blind denial lifts when the rules clear')

  // Task-only global tools are blind-denied while the session is a task...
  env.rt.toolScopeForTurn = () => ({ main: true, hasRooms: true, inRoom: true, isGroup: false, isTask: true, hasTaskRoom: false, preserveTaskPrefix: false, hasPacks: false })
  env.rt.hideBotUnusedTools(agent)
  denied = env.record.restrictions.flatMap(entry => entry.deny)
  assert.ok(denied.includes('browser_handoff'), `task-global tools blind-denied, got ${JSON.stringify(denied)}`)
  assert.ok(denied.includes('schedule_create'), `schedule tools blind-denied for tasks, got ${JSON.stringify(denied)}`)

  // ...and lifted when the session stops being a task, without enumeration.
  env.rt.toolScopeForTurn = undefined
  const taskMaskCalls = env.record.restrictions.length
  env.rt.reapplyToolMasks()
  denied = env.record.restrictions.slice(taskMaskCalls).flatMap(entry => entry.deny)
  assert.ok(!denied.includes('browser_handoff'), 'the task mask is not re-applied off-task')
  assert.ok(env.record.restrictions.filter(entry => entry.deny.includes('browser_handoff')).every(entry => entry.lifted), 'the task mask lifts off-task even without enumeration')
})

test('#2553 maskHiddenTools does not latch restricted when every blind restrict() throws', async t => {
  const tools = {
    register: () => () => {},
    restrict: () => () => {},
    guard: () => () => {},
    // No enumeration at all: the hidden mask runs blind.
  }
  const env = setup({ tools })
  t.after(env.stop)
  await env.rt.load()
  const agent = env.agentOf('chief')
  // The Agent's own restrict throws — a host mid-scope swap: the first mask
  // applies nothing, so it must not latch restricted and never retry.
  let restrictCalls = 0
  const originalRestrict = agent.ctx.tools.restrict
  agent.ctx.tools.restrict = () => { restrictCalls += 1; throw new Error('scope swap in progress') }
  env.rt.hideBotUnusedTools(agent)
  assert.ok(restrictCalls > 0, 'restrict was attempted')
  const before = restrictCalls
  env.rt.hideBotUnusedTools(agent)
  assert.ok(restrictCalls > before, 'a failed blind mask does not latch restricted, so scoping retries')
  // Once the host accepts restrictions again, the retried mask applies.
  agent.ctx.tools.restrict = originalRestrict
  env.rt.hideBotUnusedTools(agent)
  const denied = env.record.restrictions.flatMap(entry => entry.deny)
  assert.ok(denied.includes('ask_user_question'), 'the retried mask lands once restrict works again')
})

test('#2553 the tools guard denies connector-off tools even when masking cannot enumerate', async t => {
  const capturedGuards = []
  const tools = {
    register: () => () => {},
    restrict: () => () => {},
    // The host keeps the guards it registers, like the real tools service.
    guard(guard) { capturedGuards.push(guard); return () => {} },
    // PTC-only enumeration: the connector mask can never prefix-deny mail_*.
    getAll: () => [{ name: 'run_code', description: 'PTC transport', parameters: {} }],
  }
  const env = setup({ tools })
  t.after(env.stop)
  await env.rt.load()
  env.rt.connectorOffFor = () => ['mail_']
  env.rt.hideBotUnusedTools(env.agentOf('chief'))
  const denied = env.record.restrictions.flatMap(entry => entry.deny)
  assert.ok(!denied.includes('mail_send'), 'the prefix mask cannot apply without enumeration')
  const verdicts = capturedGuards.map(guard => guard({ agent: { id: 'chief' }, name: 'mail_send', arguments: {} }))
  assert.ok(verdicts.some(verdict => typeof verdict === 'string' && /disabled/.test(verdict)), `the guard denies the execution, got ${JSON.stringify(verdicts)}`)
  // Tools of connectors that are on, and non-bot sessions, pass through.
  const allowed = capturedGuards.map(guard => guard({ agent: { id: 'chief' }, name: 'calendar_read', arguments: {} }))
  assert.ok(allowed.every(verdict => verdict === undefined), 'unaffected tools pass')
})

test('#2553 the local-agent bridge falls back to stream tools under a PTC run_code-only list', async t => {
  const ctx = fakeContext()
  const rt = {
    ctx,
    state: { bots: {}, localAgents: { custom: [{ id: 'x', name: 'X', command: process.execPath, args: [] }], sessions: {} } },
    teamTools: [{ name: 'message_bot' }, { name: 'bot_remember' }],
    warn() {},
    save: async () => {},
  }
  installLocalAgents(rt)
  t.after(() => ctx.dispose())
  const adapter = ctx.adapters?.[0]?.adapter
  assert.ok(adapter !== undefined, 'the local-agent adapter registered')
  // The live Agent's host enumerates a sole run_code (PTC-rooted): treating it
  // as the tool list used to strip every bridged team tool to nothing.
  ctx.tools.schemas = undefined
  ctx.tools.getAll = () => [{ name: 'run_code', description: 'PTC transport', parameters: {} }]
  const liveAgent = { id: 's1', session: { id: 's1' } }
  const realGet = ctx.get
  ctx.get = name => (name === 'agents' ? { get: () => liveAgent, list: () => [liveAgent] } : realGet(name))
  const given = ['message_bot', 'bash', 'run_code'].map(name => ({ name, description: name, parameters: { type: 'object', properties: {} } }))
  const bridged = adapter.deps.toolsFor({ tools: given, sessionId: 's1' }).map(tool => tool.name)
  assert.ok(bridged.includes('message_bot'), `team tools cross under PTC, got ${JSON.stringify(bridged)}`)
  assert.ok(!bridged.includes('bash'), 'host-native tools stay out')
})

// ---------------------------------------------------------------------------
// Review round 1 — serialized capability mutations and honest rollback
// ---------------------------------------------------------------------------

test('#2576 concurrent attach/detach mutations serialize and roll back independently', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.capabilitySave({ name: 'extra', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')

  // Every required save fails: both concurrent mutations must reject, each
  // rolling back only its own change — the detach never sticks, the attach
  // never half-applies.
  const realSave = rt.save
  rt.save = options => (options?.required === true ? Promise.reject(new Error('write skipped: host is read-only')) : realSave(options))
  const [detached, attached] = await Promise.allSettled([
    rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief'),
    rt.changeCapabilityAttachment('attach', { name: 'extra' }, 'chief'),
  ])
  assert.equal(detached.status, 'rejected', 'the failing detach rejects')
  assert.equal(attached.status, 'rejected', 'the failing attach rejects')
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'], 'both rollbacks restore the committed state')
  assert.deepEqual(rt.state.bots.chief.packs ?? [], [], 'no pack half-applies')

  // The queue survives rejections: once writes land again, mutations succeed.
  rt.save = realSave
  await rt.changeCapabilityAttachment('attach', { name: 'extra' }, 'chief')
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide', 'extra'])
})

test('#2576 a failed catalog detach never drops bot.packs in memory so scoped pack tools stay served', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.capabilitySave({ name: 'bundle', kind: 'pack', items: ['guide'] }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'bundle', mode: 'catalog' }, 'chief')
  assert.deepEqual(rt.state.bots.chief.packs, ['bundle'])

  const statePath = join(env.home, 'state.json')
  let packsDuringWrite
  const restore = patchFsp('writeFile', original => async (path, ...args) => {
    if (String(path).startsWith(`${statePath}.`)) {
      packsDuringWrite = [...(rt.state.bots.chief.packs ?? [])]
      throw Object.assign(new Error('disk write failed'), { code: 'EIO' })
    }
    return original(path, ...args)
  })
  t.after(restore)

  await assert.rejects(rt.changeCapabilityAttachment('detach', { name: 'bundle' }, 'chief'), /disk write failed/)
  assert.deepEqual(packsDuringWrite, ['bundle'], 'bot.packs stays committed during async I/O so use_pack/drop_pack are never transiently dropped')
  assert.deepEqual(rt.state.bots.chief.packs, ['bundle'], 'the catalog pack remains intact after failure')
  assert.deepEqual(stateFile(env.home).bots.chief.packs, ['bundle'], 'disk keeps the catalog pack')
})

test('#2576 a catalog-only pack reads as available, not mounted, after a detach', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.capabilitySave({ name: 'bundle', kind: 'pack', items: ['guide'] }, { ui: true })
  const tool = rt.teamTools.find(def => def.name === 'detach_capability')
  const exec = { agent: { id: 'chief' } }

  // Catalog attachment plus direct attachment: detaching the direct one must
  // not claim the skill is still mounted — use_pack would only load it on demand.
  await rt.changeCapabilityAttachment('attach', { name: 'bundle', mode: 'catalog' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  const detached = await tool.execute({ name: 'guide' }, exec)
  assert.match(String(detached), /Detached guide/)
  assert.doesNotMatch(String(detached), /still mounted/, `a catalog-only pack is not mounted, got: ${detached}`)
  assert.match(String(detached), /available/, `the catalog availability is disclosed, got: ${detached}`)

  // A no-op detach with catalog-only inheritance does not call it mounted either.
  const noop = await tool.execute({ name: 'guide' }, exec)
  assert.doesNotMatch(String(noop), /mounted/, `no-op detach stays honest about catalog-only packs, got: ${noop}`)
  assert.match(String(noop), /available/, `the catalog is disclosed, got: ${noop}`)

  // An always-on pack, by contrast, really keeps it mounted.
  await rt.changeCapabilityAttachment('attach', { name: 'bundle' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  const mounted = await tool.execute({ name: 'guide' }, exec)
  assert.match(String(mounted), /still mounted/, `an always-on pack keeps it mounted, got: ${mounted}`)
})

// ---------------------------------------------------------------------------
// Review round 2 — P1-1..P1-5 + non-blocking detached parameters fallback
// ---------------------------------------------------------------------------

test('#2576 P1-1 concurrent delete + attach serializes existence checks and leaves no dangling attachment', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })

  const statePath = join(env.home, 'state.json')
  const atDeleteWrite = Promise.withResolvers()
  const releaseDeleteWrite = Promise.withResolvers()
  let gated = false
  const restore = patchFsp('writeFile', original => async (path, ...args) => {
    if (!gated && String(path).startsWith(`${statePath}.`)) {
      gated = true
      atDeleteWrite.resolve()
      await releaseDeleteWrite.promise
    }
    return original(path, ...args)
  })
  t.after(() => {
    releaseDeleteWrite.resolve()
    restore()
  })

  // Start delete first; while delete is in flight on disk, race BOTH attach
  // entrypoints (`changeCapabilityAttachment` and `bot-capability` UI endpoint).
  const deleting = rt.capabilityDelete('guide', { ui: true })
  await atDeleteWrite.promise
  const racingBotAttach = rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  const racingUiAttach = rt.capabilityEndpoint('bot-capability', { botId: 'worker', name: 'guide', attached: true })
  releaseDeleteWrite.resolve()

  const [delResult, botAttachResult, uiAttachResult] = await Promise.allSettled([deleting, racingBotAttach, racingUiAttach])
  assert.equal(delResult.status, 'fulfilled', 'delete succeeds')
  assert.equal(botAttachResult.status, 'rejected', 'concurrent tool attach rejects after delete')
  assert.match(String(botAttachResult.reason?.message), /No capability named guide/)
  assert.equal(uiAttachResult.status, 'rejected', 'concurrent UI attach rejects after delete')
  assert.match(String(uiAttachResult.reason?.message), /No capability named guide/)
  assert.deepEqual(rt.state.bots.chief.capabilities ?? [], [], 'chief has no dangling attachment in memory')
  assert.deepEqual(rt.state.bots.worker.capabilities ?? [], [], 'worker has no dangling attachment in memory')
  assert.deepEqual(stateFile(env.home).bots.chief.capabilities ?? [], [], 'chief has no dangling attachment on disk')
  assert.deepEqual(stateFile(env.home).bots.worker.capabilities ?? [], [], 'worker has no dangling attachment on disk')
  assert.equal(stateFile(env.home).capabilities.items.guide, undefined, 'deleted capability is absent on disk')
})

test('#2576 P1-2 failed detach never exposes uncommitted state to concurrent rt.save() callers', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  assert.deepEqual(stateFile(env.home).bots.chief.capabilities, ['guide'])

  const statePath = join(env.home, 'state.json')
  const atDetachWrite = Promise.withResolvers()
  const failDetachWrite = Promise.withResolvers()
  let writeAttempt = 0
  let capsDuringDetachWrite
  const restore = patchFsp('writeFile', original => async (path, ...args) => {
    if (String(path).startsWith(`${statePath}.`)) {
      writeAttempt += 1
      if (writeAttempt === 1) {
        capsDuringDetachWrite = [...(rt.state.bots.chief.capabilities ?? [])]
        atDetachWrite.resolve()
        await failDetachWrite.promise
        throw Object.assign(new Error('synthetic EIO on detach'), { code: 'EIO' })
      }
    }
    return original(path, ...args)
  })
  t.after(() => {
    failDetachWrite.resolve()
    restore()
  })

  const detaching = rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  await atDetachWrite.promise
  assert.deepEqual(capsDuringDetachWrite, ['guide'], 'live memory never exposes uncommitted detach during disk I/O')

  // Concurrent unrelated rt.save() queues behind the failing detach write.
  rt.state.prefs.unrelated = 'persisted'
  const concurrentSave = rt.save()
  failDetachWrite.resolve()

  await assert.rejects(detaching, /synthetic EIO/)
  await concurrentSave
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'], 'memory keeps the attachment after failed detach')
  assert.deepEqual(stateFile(env.home).bots.chief.capabilities, ['guide'], 'concurrent rt.save() did not flush uncommitted detach to disk')
  assert.equal(stateFile(env.home).prefs.unrelated, 'persisted', 'concurrent rt.save() still landed its own change')
})

test('#2576 P1-3 lock takeover adopting external state rejects required save instead of reporting changed: true', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  assert.deepEqual(stateFile(env.home).bots.chief.capabilities, ['guide'])

  // Another process modifies state.json (keeping guide attached) and removes state.lock.
  const external = stateFile(env.home)
  external.revision = 900
  external.prefs = { ...external.prefs, externalMarker: 'from-other-host' }
  writeFileSync(join(env.home, 'state.json'), JSON.stringify(external))
  rmSync(join(env.home, 'state.lock'))

  // A required detach must reject when lock reclaim adopts external state, never
  // resolving with changed: true while both memory and disk still have guide.
  await assert.rejects(
    rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief'),
    error => error?.code === 'ELOCKLOST' && /external team state/i.test(error.message),
  )
  assert.equal(rt.state.prefs.externalMarker, 'from-other-host', 'external state was adopted in memory')
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'], 'adopted memory still has guide attached')
  assert.deepEqual(stateFile(env.home).bots.chief.capabilities, ['guide'], 'disk still has guide attached')

  // Direct non-transactional rt.save({ required: true }) also rejects when a lock
  // takeover adopts external state.
  const external2 = stateFile(env.home)
  external2.revision = 901
  external2.prefs = { ...external2.prefs, externalMarker: 'second-external' }
  writeFileSync(join(env.home, 'state.json'), JSON.stringify(external2))
  rmSync(join(env.home, 'state.lock'))
  rt.state.prefs.lostLocalEdit = true
  await assert.rejects(
    rt.save({ required: true }),
    error => error?.code === 'ELOCKLOST' && /external team state/i.test(error.message),
  )
  assert.equal(rt.state.prefs.externalMarker, 'second-external', 'second external state adopted')
  assert.equal(rt.state.prefs.lostLocalEdit, undefined, 'superseded local edit was not falsely confirmed')
  assert.equal(stateFile(env.home).prefs.externalMarker, 'second-external', 'disk keeps second external state')
})

test('#2553 P1-4 maskHiddenTools retries after total enumerable failure and after partial PTC group failure', async t => {
  await t.test('enumerable host: total restrict() failure retries on next pass without duplicating succeeded masks', async t => {
    const tools = {
      register: () => () => {},
      restrict: () => () => {},
      guard: () => () => {},
      getAll: () => [
        { name: 'ask_user_question', description: '', parameters: {} },
        { name: 'subagent', description: '', parameters: {} },
      ],
    }
    const env = setup({ tools })
    t.after(env.stop)
    await env.rt.load()
    const agent = env.agentOf('chief')
    const originalRestrict = agent.ctx.tools.restrict
    let fail = true
    agent.ctx.tools.restrict = filter => {
      if (fail) throw new Error('transient restrict failure')
      return originalRestrict(filter)
    }

    // First pass: every restrict() throws, so nothing may be marked masked.
    env.rt.hideBotUnusedTools(agent)
    assert.equal(env.record.restrictions.length, 0, 'nothing restricted while restrict throws')

    // Second pass: restrict recovers -> both hidden tools are masked.
    fail = false
    env.rt.hideBotUnusedTools(agent)
    const denied = env.record.restrictions.flatMap(entry => entry.deny)
    assert.ok(denied.includes('ask_user_question'), 'ask_user_question masked on retry')
    assert.ok(denied.includes('subagent'), 'subagent masked on retry')

    // Third pass: already-masked tools are not re-restricted redundantly.
    const countAfterMask = env.record.restrictions.length
    env.rt.hideBotUnusedTools(agent)
    assert.equal(env.record.restrictions.length, countAfterMask, 'already-masked hidden tools are not restricted twice')
  })

  await t.test('PTC non-enumerable host: partial group failure retries only the failed group via reapplyToolMasks', async t => {
    const tools = {
      register: () => () => {},
      restrict: () => () => {},
      guard: () => () => {},
      getAll: () => [{ name: 'run_code', description: 'PTC transport', parameters: {} }],
    }
    const env = setup({ tools })
    t.after(env.stop)
    await env.rt.load()
    const agent = env.agentOf('chief')
    const originalRestrict = agent.ctx.tools.restrict
    let failDelegation = true
    agent.ctx.tools.restrict = filter => {
      if (failDelegation && (filter.deny ?? []).some(name => name === 'subagent' || name === 'workflow')) {
        throw new Error('delegation group unavailable yet')
      }
      return originalRestrict(filter)
    }

    // First pass: group 0 (ask_user_question + goals) succeeds; group 1 (delegation) fails.
    env.rt.hideBotUnusedTools(agent)
    const firstDenied = env.record.restrictions.flatMap(entry => entry.deny)
    assert.ok(firstDenied.includes('ask_user_question'), 'first group landed')
    assert.ok(!firstDenied.includes('subagent'), 'failed delegation group did not land')

    // Delegation group becomes restrictable; reapplyToolMasks retries only unmasked tools.
    failDelegation = false
    const beforeRetry = env.record.restrictions.length
    env.rt.reapplyToolMasks()
    const retryDenied = env.record.restrictions.slice(beforeRetry).flatMap(entry => entry.deny)
    assert.ok(retryDenied.includes('subagent'), 'failed delegation group retried and masked')
    assert.ok(!retryDenied.includes('ask_user_question'), 'already-masked group is not duplicated')
  })
})

test('#2553 toolSchemasOf detaches parameters even when structuredClone throws on non-cloneable fields', () => {
  const parameters = {
    type: 'object',
    properties: { query: { type: 'string' } },
    helper: () => 'not cloneable',
  }
  const ctx = { tools: { getAll: () => [{ name: 'search', description: 'Search', parameters }] } }
  const schemas = toolSchemasOf(ctx, { id: 'a' })
  assert.equal(schemas?.length, 1)
  assert.notEqual(schemas[0].parameters, parameters, 'parameters is detached even after structuredClone throws')
  assert.deepEqual(schemas[0].parameters, { type: 'object', properties: { query: { type: 'string' } } })
  parameters.properties.query.type = 'number'
  assert.equal(schemas[0].parameters.properties.query.type, 'string', 'mutations to host parameters never leak')
})

test('#2553 P1-5 real DSH PtcExecutor root: local-agent bridge discovers and executes bridged tools end-to-end', async t => {
  const [{ mountAgentLoopTestDependencies, provideWorkingDirectoryFixture }, { PtcRuntime }] = await Promise.all([
    import('@deepseek-ai/dsh-agent-loop-testkit'),
    import('@deepseek-ai/dsh-ptc-runtime'),
  ])
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  const fakeAcp = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))

  for (const variant of [
    { label: 'DSH 0.2.2 PTC root (function-body)', programFormat: 'function-body', hideBulkEnumeration: false },
    { label: 'DSH 0.2.3 PTC root run_code-only getAll (repl expression)', programFormat: 'repl', hideBulkEnumeration: true },
  ]) {
    await t.test(variant.label, async t => {
      const ctx = new Context()
      t.after(() => ctx.fiber.dispose())
      const format = variant.programFormat
      class ContractPtcRuntime extends PtcRuntime {
        language = 'typescript'
        isolation = 'test'
        get programFormat() { return format }
        resolve(request) { return { ...request, cwd: process.cwd(), timeoutMs: 120_000 } }
        async run(spec) {
          const logs = []
          const bindings = spec.bindings.find(binding => binding.global === 'tools').functions
          const console_ = { log: value => logs.push(String(value)) }
          try {
            let value
            if (format === 'function-body') {
              value = await new AsyncFunction('tools', 'console', spec.program)(bindings, console_)
            } else {
              // Mirror the real node-runtime REPL contract faithfully: a bare
              // top-level `return` is a parse error, a `return` nested inside a
              // function is legal, and the final expression is the completion.
              const replServer = repl.start({ prompt: '', terminal: false, useGlobal: false })
              try {
                replServer.context.tools = bindings
                replServer.context.console = console_
                value = await new Promise(resolve => replServer.eval(`${spec.program}\n`, replServer.context, 'ptc-repl', (error, result) => {
                  if (error) resolve({ error })
                  else resolve({ result })
                }))
                if (value.error !== undefined) throw value.error
                value = value.result
              } finally {
                replServer.close()
              }
            }
            return { logs, ...(value === undefined ? {} : { value }) }
          } catch (error) {
            return { logs, error: { kind: 'exception', message: error.message } }
          }
        }
      }
      await ctx.plugin(ContractPtcRuntime)
      await mountAgentLoopTestDependencies(ctx, { tools: { mode: 'ptc' } })
      await provideWorkingDirectoryFixture(ctx)

      const events = []
      const agent = {
        id: 'ptc-bot',
        session: {
          id: 'ptc-bot',
          header: { cwd: process.cwd() },
          append(type, data) { const event = { seq: events.length, type, data }; events.push(event); return event },
        },
      }
      const agentScope = createScope(ctx, agent)
      agent.ctx = agentScope.ctx
      t.after(() => agentScope.dispose())

      // Global non-bridged tool + scoped bridged team tool + approval tool.
      ctx.tools.register(defineTool({
        name: 'bash',
        description: 'Run shell',
        parameters: { command: { type: 'string' } },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: async () => 'bash-output',
      }))
      const receivedCalls = []
      const messageBotDef = defineTool({
        name: 'message_bot',
        description: 'Message another Bot',
        parameters: { bot: { type: 'string' }, text: { type: 'string' } },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: async (args) => {
          receivedCalls.push(args)
          return `Kai replied to ${args.bot ?? 'team'}: ${args.text ?? ''}`
        },
      })
      await agent.ctx.plugin({
        inject: ['tools'],
        apply(scopedCtx) {
          scopedCtx.tools.register(messageBotDef)
        },
      })

      // Under a real PtcExecutor root, systemPrompt.assemble() exposes ONLY `run_code`.
      const assembled = await ctx.systemPrompt.assemble({ scope: agent })
      assert.deepEqual(assembled.tools.map(tool => tool.name), ['run_code'], 'real PtcExecutor exposes only run_code to stream')

      // Direct execution of `message_bot` is rejected by real PtcExecutor.
      const directAttempt = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: 'direct-1', name: 'message_bot', arguments: JSON.stringify({ bot: 'Kai', text: 'hi' }) }],
        agent,
        signal: new AbortController().signal,
      })
      assert.equal(directAttempt.results[0].result.isError, true, 'real PtcExecutor rejects direct calls to bound tools')
      assert.match(directAttempt.results[0].result.content.map(block => block.text).join('\n'), /run_code/)

      // Simulate DSH 0.2.3 PTC root where bulk enumeration returns run_code-only while
      // tools.get(name, agent) resolves bound tools (keeping ctx.tools.schemas intact
      // for PtcExecutor's internal binding loop).
      const bridgeCtx = variant.hideBulkEnumeration
        ? {
          get: name => (name === 'agents' ? { get: id => (id === 'ptc-bot' ? agent : undefined), list: () => [agent] } : ctx.get(name)),
          tools: {
            getAll: () => [{ name: 'run_code', description: 'PTC', parameters: {} }],
            get: (name, scope) => ctx.tools.get(name, scope),
          },
        }
        : {
          get: name => (name === 'agents' ? { get: id => (id === 'ptc-bot' ? agent : undefined), list: () => [agent] } : ctx.get(name)),
          tools: ctx.tools,
        }

      // Install local-agents bridge with real discovery logic against bridgeCtx.
      const registeredAdapters = []
      const localCtx = fakeContext()
      localCtx.get = name => (name === 'llm' ? localCtx.llm : bridgeCtx.get(name))
      localCtx.reflect = { get: name => localCtx.get(name) }
      localCtx.tools = bridgeCtx.tools
      localCtx.llm = {
        listProviders: () => [],
        registerAdapter: (routes, adapter) => {
          registeredAdapters.push({ routes, adapter })
          const handle = () => {}
          handle.replace = () => {}
          return handle
        },
      }
      const localRt = {
        ctx: localCtx,
        state: { bots: {}, localAgents: { custom: [{ id: 'fake', name: 'Fake ACP', command: process.execPath, args: [fakeAcp] }], sessions: {} } },
        teamTools: [messageBotDef],
        warn() {},
        save: async () => {},
      }
      installLocalAgents(localRt)
      t.after(() => localCtx.dispose())
      const installedAdapter = registeredAdapters[0]?.adapter
      assert.ok(installedAdapter, 'local-agent adapter registered')

      // 1. Discovery check: toolsFor discovers message_bot + approve_agent_action (not bash)
      //    even though assembled.tools only contains [{ name: 'run_code' }].
      const discovered = installedAdapter.deps.toolsFor({ tools: assembled.tools, sessionId: 'ptc-bot' })
      assert.deepEqual(
        discovered.map(tool => tool.name).sort(),
        ['approve_agent_action', 'message_bot'],
        'bridge discovers bound bridged tools and excludes host-native bash under real PTC root',
      )

      // 2. Full list -> call -> PtcExecutor.execute -> result roundtrip via real LoopbackMcp + fake-acp.mjs.
      const cwd = mkdtempSync(join(tmpdir(), 'dsb-ptc-local-agent-'))
      t.after(() => rmSync(cwd, { recursive: true, force: true }))
      const records = {}
      const adapter = new LocalAgentAdapter({
        rt: { warn: () => {} },
        customAgents: () => [{ id: 'fake', name: 'Fake ACP', command: process.execPath, args: [] }],
        findExecutable: path => path,
        spawnEngine: (_kind, route, spec) => new AcpEngine(route, { ...spec, command: process.execPath, args: [fakeAcp] }, { findExecutable: path => path }),
        record: id => records[id],
        saveRecord: (id, rec) => { records[id] = rec },
        presetFor: () => 'workspace-write',
        cwdFor: async () => cwd,
        probeCwd: () => cwd,
        ptcRuntime: () => ctx.get('ptcRuntime'),
        toolsFor: (opts, sid) => installedAdapter.deps.toolsFor(opts, sid),
      })
      t.after(() => adapter.dispose())

      const collect = async (stream) => {
        const out = { text: '', calls: [], finish: undefined }
        for await (const chunk of stream) {
          if (chunk.type === 'text-delta') out.text += chunk.text
          else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') out.calls.push(chunk.block)
          else if (chunk.type === 'finish') out.finish = chunk.reason
        }
        return out
      }
      const userMsg = { id: 'm1', role: 'user', content: [{ type: 'text', text: 'please call-tool now' }], source: { kind: 'user' } }
      const first = await collect(adapter.stream({
        provider: 'local-acp-fake',
        model: 'default',
        sessionId: 'ptc-bot',
        messages: [userMsg],
        tools: assembled.tools,
        signal: AbortSignal.timeout(30_000),
      }))
      assert.equal(first.finish?.kind, 'tool-calls', 'CLI tool call suspends the turn')
      assert.equal(first.calls.length, 1)
      assert.equal(first.calls[0].name, 'run_code', 'under PTC-only stream, bridged tool call is wrapped in run_code')

      // Execute the emitted tool call through the REAL DSH PtcExecutor!
      const batch = await ctx.tools.execute({
        calls: first.calls,
        agent,
        log: { turn: 1, step: 1 },
        signal: AbortSignal.timeout(30_000),
      })
      assert.equal(batch.results.length, 1)
      assert.equal(batch.results[0].result.isError, false, `real PtcExecutor executed wrapped tool call cleanly: ${JSON.stringify(batch.results[0].result)}`)
      assert.equal(receivedCalls.length, 1, 'real bound message_bot tool ran once')

      const resultText = batch.results[0].result.content.map(block => block.text ?? '').join('\n')
      const toolResultMsg = {
        id: 'm2',
        role: 'tool',
        toolCallId: first.calls[0].id,
        content: [{ type: 'text', text: resultText }],
        isError: batch.results[0].result.isError,
        source: { kind: 'tool', callId: first.calls[0].id },
      }
      const second = await collect(adapter.stream({
        provider: 'local-acp-fake',
        model: 'default',
        sessionId: 'ptc-bot',
        messages: [userMsg, toolResultMsg],
        tools: assembled.tools,
        signal: AbortSignal.timeout(30_000),
      }))
      assert.equal(second.finish?.kind, 'stop', 'CLI turn completes after PTC tool result')
      assert.match(second.text, /tool said: Kai replied to/, `CLI received real PTC tool result, got: ${second.text}`)
    })
  }
})

// ---------------------------------------------------------------------------
// Review round 2b — Bot deletion orphan cleanup, PTC approval structure, prefix masks
// ---------------------------------------------------------------------------

test('#2576 R2b Bot deletion orphan cleanup serializes behind an in-flight attach', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'orphan', kind: 'mcp', transport: 'stdio', command: 'node', args: [], env: {} }, { botId: 'worker' })
  await rt.changeCapabilityAttachment('attach', { name: 'orphan', bot: 'worker' }, 'chief')
  assert.deepEqual(rt.state.bots.worker.capabilities, ['orphan'])

  const statePath = join(env.home, 'state.json')
  const atAttachWrite = Promise.withResolvers()
  const releaseAttachWrite = Promise.withResolvers()
  let gated = false
  const restore = patchFsp('writeFile', original => async (path, ...args) => {
    if (!gated && String(path).startsWith(`${statePath}.`)) {
      gated = true
      atAttachWrite.resolve()
      await releaseAttachWrite.promise
    }
    return original(path, ...args)
  })
  t.after(() => {
    releaseAttachWrite.resolve()
    restore()
  })

  // The attach enters its required write first. Bot deletion reaches orphan
  // cleanup while that write is still in flight; the cleanup must queue behind
  // the attach instead of deleting the capability out from under it.
  const attaching = rt.changeCapabilityAttachment('attach', { name: 'orphan', bot: 'chief' }, 'chief')
  await atAttachWrite.promise
  const cleanupReached = Promise.withResolvers()
  const realDeleteSegmentNotes = rt.deleteSegmentNotes
  rt.deleteSegmentNotes = (ids) => {
    cleanupReached.resolve()
    return realDeleteSegmentNotes(ids)
  }
  env.ctx.workspaceRegistry = { archiveSession: async () => {} }
  const deleting = rt.deleteBot('worker')
  await cleanupReached.promise
  releaseAttachWrite.resolve()

  const [attachResult, deleteResult] = await Promise.allSettled([attaching, deleting])
  assert.equal(attachResult.status, 'fulfilled', `attach failed: ${attachResult.reason?.message}`)
  assert.equal(deleteResult.status, 'fulfilled', `delete failed: ${deleteResult.reason?.message}`)
  assert.deepEqual(rt.state.bots.chief.capabilities, ['orphan'], 'chief keeps the committed attach')
  assert.equal(rt.state.bots.worker, undefined, 'worker is deleted')
  assert.notEqual(rt.state.capabilities.items.orphan, undefined, 'a capability another Bot now uses is not orphaned')
  const saved = stateFile(env.home)
  assert.deepEqual(saved.bots.chief.capabilities, ['orphan'], 'disk keeps the committed attach')
  assert.notEqual(saved.capabilities.items.orphan, undefined, 'disk has no dangling capability reference')
})

test('#2553 R2b transient enumeration failure preserves existing plugin-prefix restrictions', async t => {
  let enumerable = true
  const tools = {
    register: () => () => {},
    restrict: () => () => {},
    guard: () => () => {},
    getAll: () => {
      if (!enumerable) throw new Error('transient enumeration failure')
      return [
        { name: 'plugx_alpha', description: 'plugin tool', parameters: {} },
        { name: 'ordinary', description: 'ordinary tool', parameters: {} },
      ]
    },
  }
  const env = setup({ tools })
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  const agent = env.agentOf('chief')
  const rules = { prefixes: ['plugx_'], exact: [], scopedDenied: new Set(), protectedTools: new Set() }
  rt.pluginDeniedRules = () => rules

  rt.hideBotUnusedTools(agent)
  const masked = () => env.record.restrictions.filter(entry => entry.deny.includes('plugx_alpha'))
  assert.equal(masked().length, 1, 'the prefix restriction initially applies')
  assert.equal(masked()[0].lifted, false)

  enumerable = false
  rt.reapplyToolMasks()
  assert.equal(masked()[0].lifted, false, 'a transient enumeration failure does not lift the live prefix restriction')

  rules.prefixes = []
  rt.reapplyToolMasks()
  assert.equal(masked()[0].lifted, true, 'a restriction whose rule really cleared still lifts without enumeration')
})

test('#2576 R2b real PtcExecutor partial sandbox output still allows Allow once through the structured channel', async t => {
  const [{ mountAgentLoopTestDependencies, provideWorkingDirectoryFixture }, { PtcRuntime }] = await Promise.all([
    import('@deepseek-ai/dsh-agent-loop-testkit'),
    import('@deepseek-ai/dsh-ptc-runtime'),
  ])
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  const fakeAcp = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())

  class PartialSandboxPtcRuntime extends PtcRuntime {
    language = 'typescript'
    isolation = 'test'
    get programFormat() { return 'function-body' }
    resolve(request) { return { ...request, cwd: process.cwd(), timeoutMs: 120_000 } }
    async run(spec) {
      const logs = []
      const bindings = spec.bindings.find(binding => binding.global === 'tools').functions
      try {
        const value = await new AsyncFunction('tools', 'console', spec.program)(bindings, { log: value => logs.push(String(value)) })
        return {
          logs,
          ...(value === undefined ? {} : { value }),
          sandbox: { mode: 'workspace-write', denied: false, enforcement: 'partial' },
        }
      } catch (error) {
        return { logs, error: { kind: 'exception', message: error.message }, sandbox: { mode: 'workspace-write', denied: false, enforcement: 'partial' } }
      }
    }
  }
  await ctx.plugin(PartialSandboxPtcRuntime)
  await mountAgentLoopTestDependencies(ctx, { tools: { mode: 'ptc' } })
  await provideWorkingDirectoryFixture(ctx)
  ctx.provide('approval', { request: async () => 'allowed-once' })

  const events = []
  const agent = {
    id: 'ptc-approval',
    session: {
      id: 'ptc-approval',
      header: { cwd: process.cwd() },
      append(type, data) { const event = { seq: events.length, type, data }; events.push(event); return event },
    },
  }
  const agentScope = createScope(ctx, agent)
  agent.ctx = agentScope.ctx
  t.after(() => agentScope.dispose())

  const registeredAdapters = []
  const localCtx = fakeContext()
  const bridgeGet = name => (name === 'agents' ? { get: id => (id === 'ptc-approval' ? agent : undefined), list: () => [agent] } : ctx.get(name))
  localCtx.get = name => (name === 'llm' ? localCtx.llm : bridgeGet(name))
  localCtx.reflect = { get: name => localCtx.get(name) }
  localCtx.tools = ctx.tools
  localCtx.llm = {
    listProviders: () => [],
    registerAdapter: (routes, adapter) => {
      registeredAdapters.push({ routes, adapter })
      const handle = () => {}
      handle.replace = () => {}
      return handle
    },
  }
  const localRt = {
    ctx: localCtx,
    state: { bots: {}, localAgents: { custom: [{ id: 'fake', name: 'Fake ACP', command: process.execPath, args: [fakeAcp] }], sessions: {} } },
    teamTools: [],
    warn() {},
    save: async () => {},
  }
  installLocalAgents(localRt)
  t.after(() => localCtx.dispose())
  const adapter = registeredAdapters[0]?.adapter
  assert.ok(adapter, 'local-agent adapter registered')
  adapter.deps.presetFor = () => 'workspace-write'
  adapter.deps.requiredPresetFor = () => undefined
  adapter.deps.cwdFor = async () => process.cwd()
  adapter.deps.probeCwd = () => process.cwd()
  adapter.deps.findExecutable = path => path

  // Register the production approval tool in this Bot scope; the registration
  // condition itself is not under test here, the PTC result contract is.
  await agent.ctx.plugin({
    inject: ['tools'],
    apply(scopedCtx) { scopedCtx.tools.register(localRt.localAgentTools[0]) },
  })
  const assembled = await ctx.systemPrompt.assemble({ scope: agent })
  assert.deepEqual(assembled.tools.map(tool => tool.name), ['run_code'], 'real PtcExecutor exposes only run_code')

  const collect = async (stream) => {
    const out = { text: '', calls: [], finish: undefined }
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') out.text += chunk.text
      else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') out.calls.push(chunk.block)
      else if (chunk.type === 'finish') out.finish = chunk.reason
    }
    return out
  }
  const userMsg = { id: 'm1', role: 'user', content: [{ type: 'text', text: 'ask-permission' }], source: { kind: 'user' } }
  const first = await collect(adapter.stream({
    provider: 'local-acp-fake',
    model: 'default',
    sessionId: 'ptc-approval',
    messages: [userMsg],
    tools: assembled.tools,
    signal: AbortSignal.timeout(30_000),
  }))
  assert.equal(first.finish?.kind, 'tool-calls', 'CLI permission prompt suspends as a tool call')
  assert.equal(first.calls[0]?.name, 'run_code', 'approval bridge is wrapped for the PTC root')

  const batch = await ctx.tools.execute({
    calls: first.calls,
    agent,
    log: { turn: 1, step: 1 },
    signal: AbortSignal.timeout(30_000),
  })
  const result = batch.results[0]?.result
  assert.equal(result?.isError, false, `approval run_code failed: ${JSON.stringify(result)}`)
  const resultText = result.content.map(block => block.text ?? '').join('\n')
  assert.match(resultText, /File sandbox enforcement is partial on this host\./, 'the contract exercises the partial-sandbox suffix')
  assert.throws(() => JSON.parse(resultText), SyntaxError, 'the rendered display text is intentionally not whole-text JSON')

  const toolResultMsg = {
    id: 'm2',
    role: 'tool',
    toolCallId: first.calls[0].id,
    content: [{ type: 'text', text: resultText }],
    isError: result.isError,
    source: { kind: 'tool', callId: first.calls[0].id },
  }
  const second = await collect(adapter.stream({
    provider: 'local-acp-fake',
    model: 'default',
    sessionId: 'ptc-approval',
    messages: [userMsg, toolResultMsg],
    tools: assembled.tools,
    signal: AbortSignal.timeout(30_000),
  }))
  assert.equal(second.finish?.kind, 'stop', 'CLI turn completes after the approval result')
  assert.match(second.text, /allowed via allow-once/, `Allow once must reach the CLI as allow, got: ${second.text}`)
})

// ---------------------------------------------------------------------------
// PR #2624 Devin P1 — DSH 0.2.3-alpha.3 PTC registry output contract and
// binding discovery through `registered(name, scope)`
// ---------------------------------------------------------------------------

test('#2553 toolSchemasByName resolves registrations through registered() on DSH 0.2.3, preferring it over the root-entry get()', () => {
  // DSH 0.2.3-alpha.3 semantics: tools.get(name, scope) resolves only entries of
  // the scope's selected root (a PTC root: only run_code); the scope's
  // registrations — the program bindings — resolve through registered(name, scope).
  const scheduleDef = { name: 'schedule_list', description: 'List scheduled tasks', parameters: { type: 'object' } }
  const tools = {
    get: name => (name === 'run_code' ? { name: 'run_code', description: 'PTC', parameters: {} } : undefined),
    registered: name => (name === 'schedule_list' ? scheduleDef : undefined),
  }
  const schemas = toolSchemasByName({ tools }, { id: 'a' }, new Set(['schedule_list', 'run_code_x']))
  assert.deepEqual(schemas?.map(schema => schema.name), ['schedule_list'], 'registered() resolves a binding the root get() cannot see')
  assert.equal(schemas[0].description, 'List scheduled tasks')

  // Without registered() (DSH up to 0.2.2), get() is itself the registration lookup.
  const legacy = toolSchemasByName({ tools: { get: name => (name === 'schedule_list' ? scheduleDef : undefined) } }, { id: 'a' }, ['schedule_list'])
  assert.deepEqual(legacy?.map(schema => schema.name), ['schedule_list'], 'legacy get() lookup still resolves registrations')
})

test('#2553 toolSchemasByName keeps scope restrictions through registered(): a denied inherited tool reads as absent', () => {
  const tools = {
    // registered() applies the scope chain: the Bot's restriction on the
    // inherited scheduling tool hides it exactly as on native roots.
    registered: (name, scope) => (scope?.denied?.has(name) ? undefined : ({ name, description: name, parameters: {} })),
  }
  const schemas = toolSchemasByName({ tools }, { id: 'a', denied: new Set(['schedule_list']) }, new Set(['schedule_list', 'message_bot']))
  assert.deepEqual(schemas?.map(schema => schema.name), ['message_bot'], 'a restricted inherited binding is not offered to the bridge')
})

test('#2553 P1a DSH 0.2.3-alpha.3 PTC output contract: discardCompletion discards return values, inspect() carries the bridge result', async t => {
  const [{ mountAgentLoopTestDependencies, provideWorkingDirectoryFixture }, { PtcRuntime }] = await Promise.all([
    import('@deepseek-ai/dsh-agent-loop-testkit'),
    import('@deepseek-ai/dsh-ptc-runtime'),
  ])
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  const fakeAcp = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))

  for (const format of ['function-body', 'repl']) {
    await t.test(`alpha.3 contract on ${format}`, async t => {
      const ctx = new Context()
      t.after(() => ctx.fiber.dispose())
      // Runtime honoring the alpha.3 contract: an `inspect` output global, a
      // completion value that resolve() may discard, and captured output.
      class Alpha3PtcRuntime extends PtcRuntime {
        language = 'typescript'
        isolation = 'test'
        get programFormat() { return format }
        resolve(request) { return { ...request, cwd: process.cwd(), timeoutMs: 120_000 } }
        async run(spec) {
          const output = []
          const inspect = (...values) => {
            output.push({ type: 'text', text: values.map(value => (typeof value === 'string' ? value : JSON.stringify(value))).join(' ') + '\n' })
          }
          const console_ = { log: (...values) => output.push({ type: 'text', text: values.map(String).join(' ') + '\n' }) }
          const bindings = spec.bindings.find(binding => binding.global === 'tools').functions
          try {
            let value
            if (format === 'function-body') {
              value = await new AsyncFunction('tools', 'console', 'inspect', spec.program)(bindings, console_, inspect)
            } else {
              const replServer = repl.start({ prompt: '', terminal: false, useGlobal: false })
              try {
                replServer.context.tools = bindings
                replServer.context.console = console_
                replServer.context.inspect = inspect
                value = await new Promise(resolve => replServer.eval(`${spec.program}\n`, replServer.context, 'ptc-repl', (error, result) => resolve(error ? { error } : { result })))
                if (value.error !== undefined) throw value.error
                value = value.result
              } finally {
                replServer.close()
              }
            }
            // Both output vocabularies: the rc.5 PtcExecutor reads `logs` and
            // the completion `value`; the alpha.3 PtcToolRegistry reads `output`
            // and discards the completion.
            return {
              logs: output.filter(block => block.type === 'text').map(block => block.text),
              output,
              // discardCompletion drops the completion exactly as the alpha.3
              // PtcToolRegistry requests it: no value field at all.
              ...(spec.discardCompletion === true || value === undefined ? {} : { value }),
            }
          } catch (error) {
            return { logs: [], output, error: { kind: 'exception', message: error.message } }
          }
        }
      }
      await ctx.plugin(Alpha3PtcRuntime)
      await mountAgentLoopTestDependencies(ctx, { tools: { mode: 'ptc' } })
      await provideWorkingDirectoryFixture(ctx)

      const events = []
      const agent = {
        id: 'ptc-alpha3',
        session: {
          id: 'ptc-alpha3',
          header: { cwd: process.cwd() },
          append(type, data) { const event = { seq: events.length, type, data }; events.push(event); return event },
        },
      }
      const agentScope = createScope(ctx, agent)
      agent.ctx = agentScope.ctx
      t.after(() => agentScope.dispose())

      const receivedCalls = []
      const messageBotDef = defineTool({
        name: 'message_bot',
        description: 'Message another Bot',
        parameters: { bot: { type: 'string' }, text: { type: 'string' } },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: async (args) => {
          receivedCalls.push(args)
          return `Kai replied to ${args.bot ?? 'team'}: ${args.text ?? ''}`
        },
      })
      ctx.tools.register(defineTool({
        name: 'bash',
        description: 'Run shell',
        parameters: { command: { type: 'string' } },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: async () => 'bash-output',
      }))
      await agent.ctx.plugin({
        inject: ['tools'],
        apply(scopedCtx) {
          scopedCtx.tools.register(messageBotDef)
        },
      })

      const assembled = await ctx.systemPrompt.assemble({ scope: agent })
      assert.deepEqual(assembled.tools.map(tool => tool.name), ['run_code'], 'real PtcExecutor exposes only run_code to stream')

      const registeredAdapters = []
      const localCtx = fakeContext()
      localCtx.get = name => (name === 'llm' ? localCtx.llm : (name === 'agents' ? { get: id => (id === 'ptc-alpha3' ? agent : undefined), list: () => [agent] } : ctx.get(name)))
      localCtx.reflect = { get: name => localCtx.get(name) }
      localCtx.tools = ctx.tools
      localCtx.llm = {
        listProviders: () => [],
        registerAdapter: (routes, adapter) => {
          registeredAdapters.push({ routes, adapter })
          const handle = () => {}
          handle.replace = () => {}
          return handle
        },
      }
      const localRt = {
        ctx: localCtx,
        state: { bots: {}, localAgents: { custom: [{ id: 'fake', name: 'Fake ACP', command: process.execPath, args: [fakeAcp] }], sessions: {} } },
        teamTools: [messageBotDef],
        warn() {},
        save: async () => {},
      }
      installLocalAgents(localRt)
      t.after(() => localCtx.dispose())
      const installedAdapter = registeredAdapters[0]?.adapter
      assert.ok(installedAdapter, 'local-agent adapter registered')

      const cwd = mkdtempSync(join(tmpdir(), 'dsb-ptc-alpha3-'))
      t.after(() => rmSync(cwd, { recursive: true, force: true }))
      const records = {}
      const adapter = new LocalAgentAdapter({
        rt: { warn: () => {} },
        customAgents: () => [{ id: 'fake', name: 'Fake ACP', command: process.execPath, args: [] }],
        findExecutable: path => path,
        spawnEngine: (_kind, route, spec) => new AcpEngine(route, { ...spec, command: process.execPath, args: [fakeAcp] }, { findExecutable: path => path }),
        record: id => records[id],
        saveRecord: (id, rec) => { records[id] = rec },
        presetFor: () => 'workspace-write',
        cwdFor: async () => cwd,
        probeCwd: () => cwd,
        ptcRuntime: () => ctx.get('ptcRuntime'),
        toolsFor: (opts, sid) => installedAdapter.deps.toolsFor(opts, sid),
      })
      t.after(() => adapter.dispose())

      const collect = async (stream) => {
        const out = { text: '', calls: [], finish: undefined }
        for await (const chunk of stream) {
          if (chunk.type === 'text-delta') out.text += chunk.text
          else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') out.calls.push(chunk.block)
          else if (chunk.type === 'finish') out.finish = chunk.reason
        }
        return out
      }
      const userMsg = { id: 'm1', role: 'user', content: [{ type: 'text', text: 'please call-tool now' }], source: { kind: 'user' } }
      const first = await collect(adapter.stream({
        provider: 'local-acp-fake',
        model: 'default',
        sessionId: 'ptc-alpha3',
        messages: [userMsg],
        tools: assembled.tools,
        signal: AbortSignal.timeout(30_000),
      }))
      assert.equal(first.finish?.kind, 'tool-calls', 'CLI tool call suspends the turn')
      assert.equal(first.calls[0]?.name, 'run_code', 'bridged tool call is wrapped in run_code')
      const emittedCode = JSON.parse(first.calls[0].arguments).code
      assert.match(emittedCode, /inspect/, 'the bridge inspects the tool result so a discardCompletion root captures it')

      // Execute the emitted program under the alpha.3 contract: the registry
      // resolves the program with discardCompletion — the completion is dropped
      // and only inspect()/console output renders into the model-facing result,
      // exactly the renderRunOutput() path of @deepseek-ai/dsh-tool-registry-ptc.
      const batch = await ctx.tools.execute({
        calls: first.calls,
        agent,
        log: { turn: 1, step: 1 },
        signal: AbortSignal.timeout(30_000),
      })
      const result = batch.results[0]?.result
      assert.equal(result?.isError, false, `alpha.3-contract PTC run failed: ${JSON.stringify(result)}`)
      assert.equal(receivedCalls.length, 1, 'bound message_bot ran once')

      // rc.5 PtcExecutor composes logs + completion; the alpha.3 registry composes
      // captured output only. Either way the tool result must reach the CLI. To
      // prove the inspect channel — not the completion — carries it, the runtime
      // additionally verifies the completion was discarded under discardCompletion
      // when run directly below.
      const resultText = result.content.map(block => block.text ?? '').join('\n')
      const toolResultMsg = {
        id: 'm2',
        role: 'tool',
        toolCallId: first.calls[0].id,
        content: [{ type: 'text', text: resultText }],
        isError: result.isError,
        source: { kind: 'tool', callId: first.calls[0].id },
      }
      const second = await collect(adapter.stream({
        provider: 'local-acp-fake',
        model: 'default',
        sessionId: 'ptc-alpha3',
        messages: [userMsg, toolResultMsg],
        tools: assembled.tools,
        signal: AbortSignal.timeout(30_000),
      }))
      assert.equal(second.finish?.kind, 'stop', 'CLI turn completes after the alpha.3-contract tool result')
      assert.match(second.text, /tool said: Kai replied to/, `CLI received the inspected result, got: ${second.text}`)

      // Direct proof of the alpha.3 output contract itself: running the exact
      // emitted program with discardCompletion drops the completion value while
      // inspect() output carries the tool's answer.
      const runtime = ctx.get('ptcRuntime')
      const directBindings = {
        global: 'tools',
        functions: {
          message_bot: async (args) => `Kai replied to ${args.bot ?? 'team'}: ${args.text ?? ''}`,
        },
      }
      const direct = await runtime.run(runtime.resolve({
        program: emittedCode,
        discardCompletion: true,
        bindings: [directBindings],
        signal: new AbortController().signal,
      }))
      assert.equal(direct.error, undefined, `direct alpha.3 run failed: ${JSON.stringify(direct.error)}`)
      assert.equal(direct.value, undefined, 'discardCompletion drops the program completion value')
      const captured = direct.output.filter(block => block.type === 'text').map(block => block.text).join('')
      assert.match(captured, /Kai replied to/, 'inspect() output carries the bridged tool result under discardCompletion')
    })
  }
})

test('#2553 P1b DSH 0.2.3-alpha.3 root: inherited scheduling tools enter the local-agent bridge catalog through registered()', async t => {
  const env = setup({
    tools: {
      register: () => () => {},
      restrict: () => () => {},
      guard: () => () => {},
      // alpha.3 PTC root: bulk enumeration serves only the program entry.
      getAll: () => [{ name: 'run_code', description: 'PTC transport', parameters: {} }],
      // alpha.3 semantics: get() resolves root entries only — never bindings.
      get: name => (name === 'run_code' ? { name: 'run_code', description: 'PTC transport', parameters: {} } : undefined),
    },
  })
  t.after(env.stop)
  await env.rt.load()
  const agent = env.agentOf('chief')
  // The Bot's scope inherits the host's scheduling registrations; registered()
  // resolves them as the scope sees them, restrictions applied.
  const inherited = new Map([
    ['schedule_list', { name: 'schedule_list', description: 'List scheduled tasks', parameters: { type: 'object' } }],
    ['schedule_create', { name: 'schedule_create', description: 'Create a scheduled task', parameters: { type: 'object' } }],
    ['message_bot', { name: 'message_bot', description: 'Message a Bot', parameters: { type: 'object' } }],
  ])
  agent.ctx.tools = {
    ...agent.ctx.tools,
    getAll: () => [{ name: 'run_code', description: 'PTC transport', parameters: {} }],
    get: name => (name === 'run_code' ? { name: 'run_code', parameters: {} } : undefined),
    registered: name => inherited.get(name),
  }
  const schemas = toolSchemasByName(agent.ctx, agent, new Set(['schedule_list', 'message_bot', 'approve_agent_action']))
  assert.deepEqual(
    schemas?.map(schema => schema.name).sort(),
    ['message_bot', 'schedule_list'],
    'an inherited scheduling tool the root cannot enumerate is discovered as a program binding',
  )
})
