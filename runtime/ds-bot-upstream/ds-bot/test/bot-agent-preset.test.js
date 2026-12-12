import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { format } from 'node:util'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

// A Bot may run its own DSH Agent preset: the pick is stored on the Bot, every Session
// it speaks from is made with it, and a changed pick moves those Sessions on to fresh
// parts (a Session keeps the composition it was made with). The standard default stays
// for Bots without a pick, and the group's own relay Session keeps it too.

const TEAM = {
  version: 1,
  mainBotIds: ['chief'],
  workspaceId: 'w1',
  bots: {
    chief: { id: 'chief', sessionId: 'chief', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 },
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
}

const ROSTER = [{ id: 'standard', name: 'Standard', description: 'Everyday work' }, { id: 'research', name: 'Research' }]

let rt
// Enough of DSH for Bot Sessions, with the preset roster, the recorded preset of each
// Session (its header), and a switch that can be told to fail.
function start({ presets = ROSTER, team = TEAM, home: reuse } = {}) {
  const home = reuse ?? mkdtempSync(join(tmpdir(), 'ds-bot-bot-preset-'))
  if (reuse === undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const services = {}
  const headers = new Map()
  // Presets whose composition replaces the Bot's own prompt (a complete persona).
  const complete = new Set()
  // `presets: null` is a profile that mounts no Agent preset roster at all.
  if (presets !== null) services.agentPresets = {
    __rows: () => presets,
    list: async () => presets,
    // The preset a Session records, as the registry reads it from a live Session.
    presetForSession: session => headers.get(session?.id) ?? null,
    // A preset mount's own services; this harness composes none.
    serviceFor: () => undefined,
    // The public scope lease and prompt assembly the compatibility check uses.
    acquireScope: async id => ({ key: { id }, [Symbol.asyncDispose]: async () => {} }),
    defaultId: 'standard',
  }
  services.systemPrompt = {
    assemble: async ({ scope }) => ({
      sections: complete.has(scope?.id) ? [{ name: 'minimal-persona' }] : [{ name: 'harness:identity' }, { name: 'bot-identity' }],
    }),
  }
  const ctx = fakeContext({ services })
  const warnings = []
  ctx.logger = { warn: (...args) => warnings.push(format(...args)), info() {} }
  const created = []
  const archived = []
  const agents = new Map()
  const sent = []
  const teamPath = join(home, 'workspace')
  // Session ids keep growing across a restart on the same home, so a reused id is never
  // mistaken for a part the earlier host made.
  let sessions = reuse === undefined ? 0 : 100
  const fail = { create: 0 }
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const agent = {
        id: sessionId,
        session: { id: sessionId, header: { cwd: teamPath }, requestHeader: () => undefined, deriveMessages: () => [] },
        ctx: { tools: { register: () => () => {}, restrict: () => {} }, on: () => () => {}, effect: () => {} },
        status: 'idle',
        calls,
        followup(message) { calls.push(['followup', message]); sent.push({ sessionId, message }) },
        steer(message) { calls.push(['steer', message]) },
        inject(message) { calls.push(['inject', message]) },
        send(message, target = 'next-turn') {
          agent.inbox.append(target, message)
          calls.push(['send', message, target])
        },
        cancel() {},
        async whenIdle() {
          while (agent.status !== 'idle') await new Promise(resolve => setTimeout(resolve, 5))
        },
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: {
          nextStep: [],
          nextTurn: [],
          prepend(target, message) { (target === 'next-turn' ? this.nextTurn : this.nextStep).unshift(message) },
          append(target, message) { (target === 'next-turn' ? this.nextTurn : this.nextStep).push(message) },
          remove(id) {
            for (const list of [this.nextStep, this.nextTurn]) {
              const at = list.findIndex(message => message.id === id)
              if (at !== -1) {
                list.splice(at, 1)
                return true
              }
            }
            return false
          },
        },
      }
      agents.set(sessionId, agent)
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id, path: teamPath, attachSession: async () => {} } : undefined),
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w-new', path }),
      archiveSession: async (sessionId, options) => { archived.push([sessionId, options]) },
      unarchiveSession: async () => {},
      attachSession: async () => {},
    },
    sessionController: {
      create: async (options) => {
        if (fail.create > 0) {
          fail.create -= 1
          throw new Error('disk full')
        }
        const sessionId = `s${++sessions}`
        created.push({ sessionId, ...options })
        headers.set(sessionId, options.agentPreset)
        return { sessionId }
      },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  rt = createRuntime(ctx, { home })
  const call = async (endpoint, payload = {}) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const state = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  // DS Bot's own pre-step listener (parts.js registers it last): a turn starting in a
  // Session checks the preset that Session runs.
  const step = async (sessionId, number = 1) => {
    const listener = (ctx.listeners.get('agent/pre-step') ?? []).at(-1)
    assert.ok(listener !== undefined, 'no pre-step listener')
    return listener({ agent: agentOf(sessionId), messages: [], step: number, signal: AbortSignal.timeout(10_000) }, async () => 'next')
  }
  const idle = (sessionId) => {
    const agent = agentOf(sessionId)
    agent.status = 'idle'
    for (const listener of ctx.listeners.get('agent/status') ?? []) listener({ agent, status: 'idle' })
  }
  const startTurn = async (sessionId) => {
    agentOf(sessionId).status = 'running'
    const result = await step(sessionId)
    idle(sessionId)
    return result
  }
  const stop = async ({ keep = false } = {}) => {
    await ctx.dispose()
    if (!keep) rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, rt, home, call, state, stop, startTurn, step, idle, chatOf: id => rt.chatOf(id), created, archived, headers, agentOf, fail, warnings, sent, teamPath, complete, presetService: services.agentPresets }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 15))
const until = async (check, ms = 3000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('until: the condition did not hold')
    await settle()
  }
}
const text = message => (message.content ?? []).map(block => block.text ?? '').join('\n')

const completedTurnEvents = () => [
  { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
  { type: 'turn/end', seq: 1, time: 1, data: { turn: 1, reason: { kind: 'stop' } } },
]

// Enough owned-Agent infrastructure for session-pool's real cold-resume and fork
// branches: the registry decides what is live, while the session query reads the
// durable preset projection and event log those branches consume. The projection is
// replayed as DSH does it: initialized from the header, then every `agent-preset/selected`
// event of the log in order — so a forked prefix logged with a preset disagrees with
// the header a composition mounted instead.
function installOwnedPresetHarness(host, entries) {
  const records = new Map(entries)
  const live = new Map()
  const mounts = []
  const presets = host.presetService
  const rows = () => presets.__rows()
  const presetOf = (record) => {
    if (record === undefined) return null
    let projected = record.header?.agentPreset ?? null
    for (const event of record.events ?? []) {
      if (event?.type === 'agent-preset/selected') projected = event.data?.agentPreset ?? null
    }
    return projected
  }
  presets.resolve = async (id) => {
    const wanted = id ?? presets.defaultId
    const row = rows().find(entry => entry.id === wanted)
    if (row === undefined) {
      throw Object.assign(new Error(`Unknown agent preset: ${wanted}`), { code: 'agent-preset/not-found' })
    }
    return { id: wanted, ...(row.broken === undefined ? {} : { broken: row.broken }) }
  }
  presets.mount = async (_agentCtx, id) => {
    const resolved = await presets.resolve(id)
    if (resolved.broken !== undefined) {
      throw Object.assign(new Error(resolved.broken), { code: 'agent-preset/invalid' })
    }
    mounts.push(id)
    return { id }
  }
  presets.presetForSession = session => presetOf(records.get(session?.id))

  const publish = async (sessionId, options, record) => {
    const agent = host.agentOf(sessionId)
    agent.session.header = { ...record.header }
    agent.session.seq = Math.max(0, (record.events ?? []).length)
    await options.setup?.(agent.ctx)
    live.set(sessionId, agent)
    records.set(sessionId, record)
    // The append selection events land in the durable log exactly as a live Session's
    // own append would, so the replayed projection follows them at once.
    agent.session.append = (type, data) => {
      record.events = [...(record.events ?? []), { type, seq: (record.events ?? []).length, time: Date.now(), data }]
      agent.session.seq = record.events.length
      return record.events.length - 1
    }
    return {
      agent,
      dispose: async () => {
        if (live.get(sessionId) === agent) live.delete(sessionId)
      },
    }
  }
  Object.assign(host.ctx, {
    agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'model' }) },
    sessionQuery: {
      observeSession: async (sessionId) => {
        const record = records.get(sessionId)
        if (record === undefined) throw Object.assign(new Error('not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
        return {
          header: record.header,
          events: record.events ?? [],
          cursor: Math.max(-1, (record.events ?? []).length - 1),
          projections: { values: { agentPreset: presetOf(record) } },
          [Symbol.dispose]() {},
        }
      },
    },
    agents: {
      get: sessionId => live.get(sessionId),
      list: () => [...live.values()],
      create: async (options) => publish(options.sessionId, options, {
        header: {
          id: options.sessionId,
          cwd: options.meta?.cwd ?? host.teamPath,
          ...(options.meta?.agentPreset !== undefined ? { agentPreset: options.meta.agentPreset } : {}),
        },
        events: options.seed ?? [],
      }),
      resume: async ({ resumeSessionId, setup }) => {
        const record = records.get(resumeSessionId)
        if (record === undefined) throw Object.assign(new Error(`session "${resumeSessionId}" not found`), { code: 'session/not-found' })
        return publish(resumeSessionId, { setup }, record)
      },
    },
  })
  return { records, live, mounts, presetOf }
}

function ownedPresetTeam() {
  const team = JSON.parse(JSON.stringify(TEAM))
  team.bots.writer = { id: 'writer', sessionId: 'writer', name: 'Writer', role: 'Write', instructions: '', createdAt: 2 }
  team.rooms.room = {
    id: 'room', name: 'Desk', members: ['chief', 'writer'], admin: 'chief', mode: 'everyone',
    sessionId: 'room', sessions: { writer: 'group-writer' }, seq: 0, log: [],
  }
  return team
}

function dormantPresetRecords(host, agentPreset) {
  return ['writer', 'group-writer', 'room'].map(sessionId => [sessionId, {
    header: { id: sessionId, cwd: host.teamPath, agentPreset },
    events: completedTurnEvents(),
  }])
}

test('the presets endpoint lists what the profile serves, broken ones included', async (t) => {
  const host = start({ presets: [
    { id: 'standard', name: 'Standard', description: 'Everyday work', order: 1, isDefault: true },
    { id: 'ptc', name: 'PTC', broken: 'failed to start: missing service' },
  ] })
  t.after(host.stop)
  const answer = await host.call('presets')
  assert.equal(answer.ok, true, JSON.stringify(answer))
  assert.deepEqual(answer.value.presets, [
    { id: 'standard', name: 'Standard', description: 'Everyday work' },
    { id: 'ptc', name: 'PTC', broken: 'failed to start: missing service' },
  ])
})

test('the picker gets the DS Bot default and its real fallback without changing saved picks', async (t) => {
  const presets = [...ROSTER.map(row => ({ ...row })), { id: 'ops-ptc', name: 'OPS (PTC)' }]
  const host = start({ presets })
  t.after(host.stop)
  host.presetService.defaultId = 'ops-ptc'
  await host.call('state')

  const defaultChoice = async () => (await host.call('presets')).value.dsBotDefault
  assert.deepEqual(await defaultChoice(), {
    id: 'standard', name: 'Standard',
    effective: { id: 'standard', name: 'Standard', usable: true },
  })
  const regular = (await host.call('create-bot', { name: 'Regular Writer' })).value
  assert.equal(host.headers.get(regular.id), 'standard')
  const explicit = (await host.call('create-bot', { name: 'Explicit Writer', agentPreset: 'research' })).value
  assert.equal(host.headers.get(explicit.id), 'research')

  presets[0].broken = 'failed to start: missing service'
  assert.deepEqual(await defaultChoice(), {
    id: 'standard', name: 'Standard',
    effective: { id: 'ops-ptc', name: 'OPS (PTC)', usable: true },
    fallbackReason: 'failed to start: missing service',
  })
  const fallback = (await host.call('create-bot', { name: 'Fallback Writer' })).value
  assert.equal(host.headers.get(fallback.id), 'ops-ptc')
  const bots = (await host.call('state')).value.bots
  assert.equal(bots.find(bot => bot.id === regular.id).agentPreset, undefined)
  assert.equal(bots.find(bot => bot.id === fallback.id).agentPreset, undefined)
  assert.equal(bots.find(bot => bot.id === explicit.id).agentPreset, 'research')
  assert.equal(host.headers.get(explicit.id), 'research')
})

test('a profile without an agent-preset roster lists none and still makes Bots', async (t) => {
  const host = start({ presets: null })
  t.after(host.stop)
  const { presets, dsBotDefault } = (await host.call('presets')).value
  assert.deepEqual(presets, [])
  assert.equal(dsBotDefault.effective, null)
  // The baseline DSH has nothing to check or name, so a Bot is made as before.
  const writer = (await host.call('create-bot', { name: 'Writer' })).value
  assert.equal(writer.agentPreset, undefined)
  assert.equal(host.created.at(-1).agentPreset, undefined)
})

test('a preset whose composition turns complete is refused at once', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state')
  assert.equal((await host.call('presets')).value.presets.find(row => row.id === 'research').broken, undefined)
  // The same id now composes a complete persona: the next check sees it, with no cache
  // holding the old answer.
  host.complete.add('research')
  assert.match((await host.call('presets')).value.presets.find(row => row.id === 'research').broken, /replaces/)
  const created = host.created.length
  const refused = await host.call('create-bot', { name: 'Writer', agentPreset: 'research' })
  assert.equal(refused.ok, false, JSON.stringify(refused))
  assert.match(refused.error.message, /cannot be used for a Bot/)
  assert.equal(host.created.length, created)
})

test('with no usable standard, a default that replaces the Bot prompt is refused before a Session', async (t) => {
  const host = start({ presets: [{ id: 'research', name: 'Research' }] })
  t.after(host.stop)
  host.complete.add('research')
  host.presetService.defaultId = 'research'
  await host.call('state')
  const { dsBotDefault } = (await host.call('presets')).value
  assert.equal(dsBotDefault.effective.id, 'research')
  assert.equal(dsBotDefault.effective.usable, false)
  assert.match(dsBotDefault.effective.problem, /default agent preset "research" cannot be used for a Bot/)
  const created = host.created.length
  const refused = await host.call('create-bot', { name: 'Writer' })
  assert.equal(refused.ok, false, JSON.stringify(refused))
  assert.match(refused.error.message, /default agent preset "research" cannot be used for a Bot/)
  assert.equal(host.created.length, created)
})

test('with no usable standard, a compatible default is named for the new Session', async (t) => {
  const host = start({ presets: [{ id: 'research', name: 'Research' }] })
  t.after(host.stop)
  host.presetService.defaultId = 'research'
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer' })).value
  assert.equal(writer.agentPreset, undefined)
  assert.equal(host.created.at(-1).agentPreset, 'research')
})

test('a missing registry default falls back to a real preset for implicit and stale standard picks', async (t) => {
  const team = JSON.parse(JSON.stringify(TEAM))
  team.bots.chief.agentPreset = 'standard'
  const host = start({ presets: [{ id: 'programming', name: 'Programming' }], team })
  t.after(host.stop)
  host.presetService.defaultId = 'standard'
  host.headers.set('chief', 'standard')
  await host.call('state')

  const writer = (await host.call('create-bot', { name: 'Writer' })).value
  assert.equal(writer.agentPreset, undefined)
  assert.equal(host.created.at(-1).agentPreset, 'programming')

  // Live parts keep the stale pick's strict answer — the fallback never replaces what
  // runs — while new Sessions are made on it.
  assert.deepEqual(await host.rt.botPresetOf(host.rt.botOf('chief')), { id: 'standard', usable: false })
  const sessionId = await host.rt.createSession('Chief work', { bot: host.rt.botOf('chief') })
  assert.equal(host.headers.get(sessionId), 'programming')
  const warnings = () => host.warnings.filter(line => line.includes('configured agent preset "standard"') && line.includes('use "programming" instead'))
  assert.equal(warnings().length, 1)
  await host.rt.createSession('Chief more work', { bot: host.rt.botOf('chief') })
  assert.equal(warnings().length, 1, 'the fallback warning is not repeated for every Session')
})

test('a missing default falls back even when an old DSH cannot probe compatibility', async (t) => {
  const host = start({ presets: [{ id: 'programming', name: 'Programming' }] })
  t.after(host.stop)
  host.presetService.defaultId = 'standard'
  host.presetService.acquireScope = undefined
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer' })).value
  assert.equal(writer.agentPreset, undefined)
  assert.equal(host.created.at(-1).agentPreset, 'programming')
})

test('a usable standard still wins over a PTC preset chosen as the registry default', async (t) => {
  const host = start({ presets: [{ id: 'standard', name: 'Standard' }, { id: 'ops-ptc', name: 'OPS PTC' }] })
  t.after(host.stop)
  host.presetService.defaultId = 'ops-ptc'
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer' })).value
  assert.equal(writer.agentPreset, undefined)
  assert.equal(host.created.at(-1).agentPreset, 'standard')
})

test('after a missing default the first usable non-PTC preset wins', async (t) => {
  const host = start({ presets: [{ id: 'ops-ptc', name: 'OPS PTC' }, { id: 'programming', name: 'Programming' }] })
  t.after(host.stop)
  host.presetService.defaultId = 'standard'
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer' })).value
  assert.equal(writer.agentPreset, undefined)
  assert.equal(host.created.at(-1).agentPreset, 'programming')
})

test('the composition inventory marks PTC even when its id does not say so', async (t) => {
  const host = start({ presets: [{ id: 'composer', name: 'Composer' }, { id: 'programming', name: 'Programming' }] })
  t.after(host.stop)
  host.presetService.defaultId = 'standard'
  host.presetService.compositionInventory = async () => [
    { id: 'composer', rows: [{ moduleName: '@deepseek-ai/dsh-tool-executor-ptc', enabled: true }] },
    { id: 'programming', rows: [] },
  ]
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer' })).value
  assert.equal(writer.agentPreset, undefined)
  assert.equal(host.created.at(-1).agentPreset, 'programming')
})

test('the PTC id fallback is case-insensitive', async (t) => {
  const host = start({ presets: [{ id: 'OPS-PTC', name: 'OPS PTC' }, { id: 'programming', name: 'Programming' }] })
  t.after(host.stop)
  host.presetService.defaultId = 'standard'
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer' })).value
  assert.equal(writer.agentPreset, undefined)
  assert.equal(host.created.at(-1).agentPreset, 'programming')
})

test('an empty or unusable registry names no preset instead of a missing standard', async (t) => {
  for (const presets of [[], [{ id: 'standard', broken: 'missing service' }]]) {
    const host = start({ presets })
    t.after(host.stop)
    host.presetService.defaultId = 'standard'
    await host.call('state')
    assert.equal(await host.rt.botPresetOf(host.rt.botOf('chief')), undefined)
    const sessionId = await host.rt.createSession('Chief work', { bot: host.rt.botOf('chief') })
    assert.equal(host.headers.get(sessionId), undefined)
    assert.equal(host.created.at(-1).agentPreset, undefined)
  }
})

test('an incompatible standard falls back for creation and clearing a saved pick', async (t) => {
  const host = start({ presets: [...ROSTER, { id: 'custom' }] })
  t.after(host.stop)
  host.complete.add('standard')
  host.presetService.defaultId = 'research'
  await host.call('state')
  const { dsBotDefault } = (await host.call('presets')).value
  assert.equal(dsBotDefault.effective.id, 'research')
  assert.match(dsBotDefault.fallbackReason, /replaces/)
  const answer = await host.call('create-bot', { name: 'Default Writer' })
  assert.equal(answer.ok, true, JSON.stringify(answer))
  assert.equal(host.headers.get(answer.value.id), 'research')
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'custom' })).value
  assert.equal((await host.call('update-bot', { id: writer.id, agentPreset: null })).ok, true)
  await until(() => host.chatOf(writer.id) !== writer.id)
  assert.equal(host.headers.get(host.chatOf(writer.id)), 'research')
  const refused = await host.call('create-bot', { name: 'Explicit', agentPreset: 'standard' })
  assert.equal(refused.ok, false, 'an explicit incompatible choice still fails')
})

test('with no standard, clearing the pick follows the compatible default', async (t) => {
  const host = start({ presets: [{ id: 'research', name: 'Research' }, { id: 'custom', name: 'Custom' }] })
  t.after(host.stop)
  host.presetService.defaultId = 'research'
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'custom' })).value
  assert.equal(host.headers.get(writer.id), 'custom')
  assert.equal((await host.call('update-bot', { id: writer.id, agentPreset: null })).ok, true)
  await until(() => host.chatOf(writer.id) !== writer.id)
  assert.equal(host.headers.get(host.chatOf(writer.id)), 'research')
  assert.equal(host.state().bots[writer.id].agentPreset, undefined)
  assert.equal(host.state().bots[writer.id].agentPresetDefault, true)
})

test('with no standard, a failed clear to the default is retried on the next turn', async (t) => {
  const host = start({ presets: [{ id: 'research', name: 'Research' }, { id: 'custom', name: 'Custom' }] })
  t.after(host.stop)
  host.presetService.defaultId = 'research'
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'custom' })).value
  host.fail.create = 1
  assert.equal((await host.call('update-bot', { id: writer.id, agentPreset: null })).ok, true)
  await until(() => host.warnings.some(line => line.includes('did not move on to a fresh part')))
  assert.equal(host.chatOf(writer.id), writer.id)
  // The next turn resolves the same effective default and moves the part on.
  await host.startTurn(writer.id)
  await until(() => host.chatOf(writer.id) !== writer.id)
  assert.equal(host.headers.get(host.chatOf(writer.id)), 'research')
})

for (const missing of ['defaultId', 'acquireScope', 'assemble']) test('an explicit clear moves own and group parts when ' + missing + ' is unavailable', async t => {
  const host = start({ presets: [{ id: 'research' }, { id: 'custom' }] })
  t.after(host.stop)
  host.presetService.defaultId = 'research'
  const chief = (await host.call('state')).value.mainBotId
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'custom' })).value
  const room = (await host.call('create-room', { members: [chief, writer.id], admin: writer.id })).value
  const cue = { role: 'user', content: [{ type: 'text', text: 'Hello team' }], source: { kind: 'user' } }
  for (const listener of host.ctx.listeners.get('session/event') ?? []) listener({ id: room.id }, { type: 'user/message', data: cue })
  const controller = new AbortController()
  const relay = rt.teamTools.find(tool => tool.name === 'group_relay').execute({}, { agent: { id: room.id }, callId: 'relay', signal: controller.signal })
  await until(() => host.state().rooms[room.id]?.sessions?.[writer.id] !== undefined)
  controller.abort()
  await relay.catch(() => {})
  const old = [writer.id, host.state().rooms[room.id].sessions[writer.id]]
  for (const id of old) host.agentOf(id).status = 'running'
  if (missing === 'assemble') host.ctx.get('systemPrompt').assemble = undefined
  else host.presetService[missing] = undefined
  assert.equal((await host.call('update-bot', { id: writer.id, agentPreset: null })).ok, true)
  assert.equal(host.chatOf(writer.id), writer.id, 'the running turn finishes first')
  for (const id of old) host.idle(id)
  await until(() => old.every(id => host.archived.some(([archived]) => archived === id)))
  const saved = host.state()
  const fresh = [saved.bots[writer.id].sessionId, saved.rooms[room.id].sessions[writer.id]]
  for (const id of fresh) {
    assert.ok(!old.includes(id))
    assert.equal(host.headers.get(id), undefined, 'DSH composes its default without an explicit preset')
    assert.match(host.agentOf(id).calls.map(([, message]) => text(message)).join('\n'), /agent preset changed/)
  }
  const count = host.created.length
  await host.rt.applyBotPreset(host.rt.botOf(writer.id))
  assert.equal(host.created.length, count, 'the default-composed parts do not keep rolling over')
})

test('an opaque default clear survives a failed switch and restart', async t => {
  const presets = [{ id: 'research' }, { id: 'custom' }]
  const first = start({ presets })
  first.presetService.defaultId = 'research'
  await first.call('state')
  const writer = (await first.call('create-bot', { name: 'Writer', agentPreset: 'custom' })).value
  first.presetService.defaultId = undefined
  first.fail.create = 1
  assert.equal((await first.call('update-bot', { id: writer.id, agentPreset: null })).ok, true)
  await until(() => first.warnings.some(line => line.includes('did not move on to a fresh part')))
  await until(() => first.state().switching?.[writer.id] === undefined)
  assert.deepEqual(first.state().bots[writer.id].agentPresetDefaultPending, [writer.id])
  await first.stop({ keep: true })
  const second = start({ presets, home: first.home })
  t.after(second.stop)
  second.presetService.defaultId = undefined
  second.headers.set(writer.id, 'custom')
  await second.call('state')
  await second.startTurn(writer.id)
  await until(() => second.archived.some(([id]) => id === writer.id))
  assert.notEqual(second.chatOf(writer.id), writer.id)
  assert.equal(second.headers.get(second.chatOf(writer.id)), undefined)
  assert.equal(second.state().bots[writer.id].agentPresetDefaultPending, undefined)
  const count = second.created.length
  await second.rt.applyBotPreset(second.rt.botOf(writer.id))
  assert.equal(second.created.length, count)
})

test('an opaque clear arriving during creation follows the new part', async t => {
  const host = start({ presets: [{ id: 'research' }, { id: 'custom' }] })
  t.after(host.stop)
  host.presetService.defaultId = undefined
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'research' })).value
  const create = host.ctx.sessionController.create
  let release
  let entered
  const started = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  host.ctx.sessionController.create = async options => {
    if (options.agentPreset === 'custom') { entered(); await gate }
    return create(options)
  }
  assert.equal((await host.call('update-bot', { id: writer.id, agentPreset: 'custom' })).ok, true)
  await started
  assert.equal((await host.call('update-bot', { id: writer.id, agentPreset: null })).ok, true)
  release()
  await until(() => host.archived.some(([id]) => id === writer.id))
  const intermediate = host.chatOf(writer.id)
  assert.equal(host.headers.get(intermediate), 'custom')
  await host.startTurn(intermediate)
  await until(() => host.archived.some(([id]) => id === intermediate))
  assert.equal(host.headers.get(host.chatOf(writer.id)), undefined)
  assert.equal(host.state().bots[writer.id].agentPresetDefaultPending, undefined)
})

test('a preset change keeps failed-turn recovery until the user retries', async t => {
  const host = start()
  t.after(host.stop)
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'standard' })).value
  const agent = host.agentOf(writer.id)
  let reason = { kind: 'error', failure: { code: 'AUTH' } }
  agent.session.seq = 1
  agent.session.eventAt = () => ({ type: 'turn/end', data: { reason } })
  host.rt.botOf(writer.id).blocked = { code: 'AUTH', at: 1 }
  assert.equal((await host.call('update-bot', { id: writer.id, agentPreset: 'research' })).ok, true)
  await host.rt.applyBotPreset(host.rt.botOf(writer.id))
  assert.equal(host.chatOf(writer.id), writer.id)
  assert.deepEqual([...host.rt.switchJobs()], [], 'a failed request is not replaced by a completed handoff')
  assert.equal(host.rt.botOf(writer.id).blocked.code, 'AUTH')
  assert.equal(host.rt.botOf(writer.id).agentPreset, 'research', 'the new choice is saved for recovery')
  reason = { kind: 'completed' }
  host.idle(writer.id)
  await until(() => host.archived.some(([id]) => id === writer.id))
  assert.equal(host.headers.get(host.chatOf(writer.id)), 'research')
})

test('a stale preset check preserves a newer opaque clear', async t => {
  const host = start({ presets: [{ id: 'research' }, { id: 'custom' }] })
  t.after(host.stop)
  host.presetService.defaultId = undefined
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'custom' })).value
  const acquire = host.presetService.acquireScope
  let release
  let entered
  const started = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  host.presetService.acquireScope = async id => {
    if (id === 'custom') { entered(); await gate }
    return acquire(id)
  }
  const checking = host.rt.applyBotPreset(host.rt.botOf(writer.id))
  await started
  host.agentOf(writer.id).status = 'running'
  await host.call('update-bot', { id: writer.id, agentPreset: null })
  release()
  await checking
  assert.deepEqual(host.state().bots[writer.id].agentPresetDefaultPending, [writer.id])
  const exposed = (await host.call('state')).value.bots.find(bot => bot.id === writer.id)
  assert.equal(exposed.agentPresetDefaultPending, undefined)
  host.idle(writer.id)
  await until(() => host.archived.some(([id]) => id === writer.id))
  assert.equal(host.headers.get(host.chatOf(writer.id)), undefined)
})

test('a running turn does not open a parallel session; the current part already has the pick', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'research' })).value
  const running = writer.id
  assert.equal(host.rt.newPart, undefined)
  host.agentOf(running).status = 'running'
  const made = host.created.length
  await host.rt.applyBotPreset(host.rt.botOf(writer.id))
  assert.equal(host.created.length, made)
  assert.equal(host.chatOf(writer.id), running)
  assert.equal(host.state().bots[writer.id].openParts, undefined)
  assert.equal(host.archived.some(([id]) => id === running), false)
  assert.equal(host.headers.get(running), 'research')
  assert.equal(await host.step(running), 'next')
  host.idle(running)
  await settle()
  assert.equal(host.chatOf(writer.id), running, 'the current part already runs the pick, so idle does not roll it')
  assert.equal(host.created.length, made)
  assert.equal(host.headers.get(running), 'research')
})

test('fresh background and busy-foreground fallback sessions use the saved preset', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'research' })).value
  const bot = host.rt.botOf(writer.id)
  host.rt.desiredModel = async () => 'test/model'

  // This harness has no sessionController.fork, so both paths take their fresh-Session fallback.
  const opened = await host.rt.openTaskPart(bot, writer.id, {
    id: 'task-1', title: 'Research', status: 'running', startedAt: 1, updatedAt: 1,
  })
  assert.equal(opened.forked, false)
  assert.equal(host.created.at(-1).agentPreset, 'research')
  assert.equal(host.headers.get(opened.sessionId), 'research')

  const foreground = await host.rt.forkForegroundPart(bot, writer.id)
  assert.equal(foreground.forked, false)
  assert.equal(host.created.at(-1).agentPreset, 'research')
  assert.equal(host.headers.get(foreground.sessionId), 'research')
})

test('an opaque default clear moves the current part and group Sessions', async (t) => {
  const host = start({ presets: [{ id: 'research' }, { id: 'custom' }] })
  t.after(host.stop)
  host.presetService.defaultId = undefined
  const chief = (await host.call('state')).value.mainBotId
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'research' })).value
  const room = (await host.call('create-room', { members: [chief, writer.id], admin: writer.id })).value
  const cue = { role: 'user', content: [{ type: 'text', text: 'Hello team' }], source: { kind: 'user' } }
  for (const listener of host.ctx.listeners.get('session/event') ?? []) listener({ id: room.id }, { type: 'user/message', data: cue })
  const controller = new AbortController()
  const relay = rt.teamTools.find(tool => tool.name === 'group_relay').execute({}, { agent: { id: room.id }, callId: 'relay', signal: controller.signal })
  await until(() => host.state().rooms[room.id]?.sessions?.[writer.id] !== undefined)
  controller.abort()
  await relay.catch(() => {})
  const own = writer.id
  const member = host.state().rooms[room.id].sessions[writer.id]
  assert.equal(host.headers.get(own), 'research')
  assert.equal(host.headers.get(member), 'research')
  host.agentOf(own).status = 'running'
  host.agentOf(member).status = 'running'
  assert.equal((await host.call('update-bot', { id: writer.id, agentPreset: null })).ok, true)
  await settle()
  assert.deepEqual([...(host.state().bots[writer.id].agentPresetDefaultPending ?? [])].sort(), [member, own].sort())
  assert.equal(host.chatOf(writer.id), own, 'a running turn finishes before the clear moves it')
  assert.equal(host.state().bots[writer.id].openParts, undefined)
  host.idle(own)
  host.idle(member)
  await host.rt.applyBotPreset(host.rt.botOf(writer.id))
  await until(() => [own, member].every(id => host.archived.some(([archived]) => archived === id)))
  const saved = host.state()
  const freshOwn = saved.bots[writer.id].sessionId
  const freshMember = saved.rooms[room.id].sessions[writer.id]
  assert.notEqual(freshOwn, own)
  assert.notEqual(freshMember, member)
  for (const id of [freshOwn, freshMember]) {
    assert.equal(host.headers.get(id), undefined, 'DSH composes its default without an explicit preset')
    assert.match(host.agentOf(id).calls.map(([, message]) => text(message)).join('\n'), /agent preset changed/)
  }
  assert.equal(saved.bots[writer.id].agentPresetDefaultPending, undefined)
  const count = host.created.length
  await host.rt.applyBotPreset(host.rt.botOf(writer.id))
  host.idle(freshOwn)
  host.idle(freshMember)
  await settle()
  assert.equal(host.created.length, count, 'the default-composed parts do not keep rolling over')
})

test('a new Bot is made with the preset the user picked and keeps it', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'research' })).value
  assert.equal(writer.agentPreset, 'research')
  assert.deepEqual(host.created.at(-1), { sessionId: writer.id, workspaceId: 'w1', agentPreset: 'research' })
  assert.equal(host.state().bots[writer.id].agentPreset, 'research')
  const view = (await host.call('state')).value.bots.find(bot => bot.id === writer.id)
  assert.equal(view.agentPreset, 'research')
})

test('a Bot without a pick keeps the standard default and the team file gains no field', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer' })).value
  assert.equal(writer.agentPreset, undefined)
  assert.equal(host.created.at(-1).agentPreset, 'standard')
  assert.equal(host.state().bots[writer.id].agentPreset, undefined)

  // A Bot saved before the feature (no field) does not archive on idle: there is no
  // pick to follow. A later createSession path still uses the standard default.
  assert.equal(host.rt.newPart, undefined)
  const made = host.created.length
  await host.rt.applyBotPreset(host.rt.botOf('chief'))
  await settle()
  assert.equal(host.state().bots.chief.sessionId, 'chief')
  assert.equal(host.created.length, made)
  assert.equal(host.state().bots.chief.agentPreset, undefined)

  host.rt.desiredModel = async () => 'test/model'
  const opened = await host.rt.openTaskPart(host.rt.botOf('chief'), 'chief', {
    id: 'task-1', title: 'Research', status: 'running', startedAt: 1, updatedAt: 1,
  })
  assert.equal(opened.forked, false)
  assert.equal(host.created.at(-1).agentPreset, 'standard')
  assert.equal(host.state().bots.chief.agentPreset, undefined)
})

test('a Bot keeps its preset and sidebar section through creation, copy and update', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state')
  const section = await host.rt.saveSection({ name: 'Research' })
  const created = await host.call('create-bot', { name: 'Writer', agentPreset: 'research', sectionId: section.id })
  assert.equal(created.ok, true, JSON.stringify(created))
  const writer = created.value
  assert.equal(writer.sectionId, section.id)
  assert.equal(host.headers.get(writer.id), 'research')
  const copied = await host.call('duplicate-bot', { id: writer.id })
  assert.equal(copied.ok, true, JSON.stringify(copied))
  assert.equal(copied.value.sectionId, section.id)
  assert.equal(copied.value.agentPreset, 'research')
  const updated = await host.call('update-bot', { id: writer.id, agentPreset: 'standard', sectionId: null })
  assert.equal(updated.ok, true, JSON.stringify(updated))
  await until(() => host.chatOf(writer.id) !== writer.id)
  assert.equal(host.state().bots[writer.id].sectionId, undefined)
  assert.equal(host.headers.get(host.chatOf(writer.id)), 'standard')
})

test('an unknown or broken preset leaves no Bot and no Session behind', async (t) => {
  const cases = [
    [[{ id: 'standard' }, { id: 'research' }], 'nope', /not available/],
    [[{ id: 'standard' }, { id: 'ptc', broken: 'it cannot start' }], 'ptc', /cannot run: it cannot start/],
  ]
  for (const [presets, id, message] of cases) {
    const host = start({ presets })
    t.after(host.stop)
    await host.call('state')
    const before = host.created.length
    const answer = await host.call('create-bot', { name: 'Writer', agentPreset: id })
    assert.equal(answer.ok, false, JSON.stringify(answer))
    assert.match(answer.error.message, message)
    assert.equal(host.created.length, before, 'no Session is made for a refused preset')
    assert.equal((await host.call('state')).value.bots.some(bot => bot.name === 'Writer'), false)
  }
})

test('a copy keeps the pick, and a copy whose pick is gone fails visibly', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'research' })).value
  const copy = (await host.call('duplicate-bot', { id: writer.id })).value
  assert.equal(copy.agentPreset, 'research')
  assert.equal(host.created.at(-1).agentPreset, 'research')

  // The preset leaves the profile: the copy is refused, not started on another one.
  host.ctx.get('agentPresets').list = async () => [{ id: 'standard' }]
  const before = host.created.length
  const refused = await host.call('duplicate-bot', { id: writer.id })
  assert.equal(refused.ok, false, JSON.stringify(refused))
  assert.match(refused.error.message, /not available/)
  assert.equal(host.created.length, before)
  assert.equal((await host.call('state')).value.bots.filter(bot => bot.name.startsWith('Writer copy')).length, 1)
})

test('changing the pick moves the Bot\'s own chat and its group Session to fresh parts', async (t) => {
  const host = start()
  t.after(host.stop)
  const chief = (await host.call('state')).value.mainBotId
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'standard' })).value

  // A group round makes the member's group Session. The room's Session gets the user's
  // message as a session event, as DSH announces it; the admin (Writer) is the member
  // the round calls first.
  const room = (await host.call('create-room', { members: [chief, writer.id], admin: writer.id })).value
  const cue = { role: 'user', content: [{ type: 'text', text: 'Hello team' }], source: { kind: 'user' } }
  for (const listener of host.ctx.listeners.get('session/event') ?? []) listener({ id: room.id }, { type: 'user/message', data: cue })
  const controller = new AbortController()
  const relay = rt.teamTools.find(tool => tool.name === 'group_relay').execute({}, { agent: { id: room.id }, callId: 'relay', signal: controller.signal })
  await until(() => host.state().rooms[room.id]?.sessions?.[writer.id] !== undefined)
  controller.abort()
  await relay.catch(() => {})
  const memberBefore = host.state().rooms[room.id].sessions[writer.id]
  const ownBefore = writer.id
  // Input the member's group part has not taken up yet moves along with the switch.
  host.agentOf(memberBefore).inbox.nextTurn.push({
    id: 'held', role: 'user', content: [{ type: 'text', text: 'held for the group' }], source: { kind: 'user' },
  })
  host.agentOf(ownBefore).status = 'running'
  host.agentOf(memberBefore).status = 'running'

  const answer = await host.call('update-bot', { id: writer.id, agentPreset: 'research' })
  assert.equal(answer.ok, true, JSON.stringify(answer))
  for (const sessionId of [ownBefore, memberBefore]) {
    assert.equal(await host.step(sessionId, 2), 'next')
    assert.equal(await host.step(sessionId, 3), 'next')
  }
  host.idle(ownBefore)
  host.idle(memberBefore)
  await until(() => host.chatOf(writer.id) !== ownBefore)
  await until(() => host.state().rooms[room.id].sessions[writer.id] !== memberBefore)
  // New ids are saved before handoff delivery and archiving finish.
  await until(() => [ownBefore, memberBefore].every(id => host.state().switching?.[id] === undefined))

  const saved = host.state()
  assert.equal(saved.bots[writer.id].agentPreset, 'research')
  assert.deepEqual(saved.bots[writer.id].segments.map(segment => segment.sessionId), [ownBefore])
  assert.deepEqual(saved.rooms[room.id].segments[writer.id].map(segment => segment.sessionId), [memberBefore])
  // Every fresh part was made with the new pick; the group's own Session was not touched.
  const fresh = [saved.bots[writer.id].sessionId, saved.rooms[room.id].sessions[writer.id]]
  for (const sessionId of fresh) {
    assert.equal(host.headers.get(sessionId), 'research')
    const handoff = host.agentOf(sessionId).calls.filter(([kind]) => kind === 'followup').map(([, message]) => text(message)).join('\n')
    assert.match(handoff, /agent preset changed/)
  }
  // The group part's queued input went along.
  const carried = host.agentOf(fresh[1]).calls.map(([, message]) => text(message)).join('\n')
  assert.match(carried, /held for the group/)
  assert.deepEqual(host.agentOf(memberBefore).inbox.nextTurn, [])
  // The earlier parts were archived, not dropped.
  assert.deepEqual(host.archived.map(([sessionId]) => sessionId).sort(), [memberBefore, ownBefore].sort())
})

test('a preset change keeps an unanswered IM group card answerable on the active member session', async (t) => {
  const host = start()
  t.after(host.stop)
  const chief = (await host.call('state')).value.mainBotId
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'standard' })).value
  const room = (await host.call('create-room', { members: [chief, writer.id], admin: writer.id })).value
  const cue = { role: 'user', content: [{ type: 'text', text: 'Hello team' }], source: { kind: 'user' } }
  for (const listener of host.ctx.listeners.get('session/event') ?? []) listener({ id: room.id }, { type: 'user/message', data: cue })
  const controller = new AbortController()
  const relay = rt.teamTools.find(tool => tool.name === 'group_relay').execute({}, { agent: { id: room.id }, callId: 'relay', signal: controller.signal })
  await until(() => host.state().rooms[room.id]?.sessions?.[writer.id] !== undefined)
  controller.abort()
  await relay.catch(() => {})
  const memberBefore = host.state().rooms[room.id].sessions[writer.id]
  const imOrigin = { connId: 'tg', chatKey: 'c1', senderId: 'u1', binding: 'room:desk' }
  host.rt.state.questions[memberBefore] = {
    id: 'q-group', callId: 'ask-1', question: 'Which way?', options: [{ label: 'Left' }, { label: 'Right' }],
    multiSelect: false, imOrigin, askedAt: 1,
  }
  host.rt.state.views[memberBefore] = {
    id: 'v-group', callId: 'view-1', title: 'Pick',
    view: { type: 'options', id: 'pick', options: [{ label: 'A' }, { label: 'B' }] },
    imOrigin, askedAt: 2,
  }
  await host.rt.save()

  assert.equal((await host.call('update-bot', { id: writer.id, agentPreset: 'research' })).ok, true)
  await until(() => host.state().rooms[room.id].sessions[writer.id] !== memberBefore)
  await until(() => host.state().switching?.[memberBefore] === undefined)

  const active = host.state().rooms[room.id].sessions[writer.id]
  const saved = host.state()
  assert.equal(saved.questions[memberBefore], undefined, 'the question card must not stay on the archived member session')
  assert.equal(saved.views[memberBefore], undefined, 'the view card must not stay on the archived member session')
  assert.equal(saved.questions[active]?.id, 'q-group')
  assert.equal(saved.questions[active].callSessionId, memberBefore)
  assert.equal(saved.questions[active].imOrigin.connId, 'tg')
  assert.equal(saved.views[active]?.id, 'v-group')
  assert.equal(saved.views[active].callSessionId, memberBefore)
  assert.ok(host.archived.some(([sessionId]) => sessionId === memberBefore), 'the earlier member session is archived')

  const answered = await host.call('answer-question', {
    sessionId: active, questionId: 'q-group', answer: { selected: ['Left'] },
  })
  assert.equal(answered.ok, true, JSON.stringify(answered))
  assert.equal(host.state().questions[active], undefined)
  const questionOnActive = host.agentOf(active).calls.some(([, message]) => text(message).includes('answer_to_pending_question'))
  assert.equal(questionOnActive, true, 'the question answer reaches the active member session')

  const viewed = await host.call('view-reply', {
    sessionId: active, viewId: 'v-group', action: 'pick', values: { selected: ['A'] },
  })
  assert.equal(viewed.ok, true, JSON.stringify(viewed))
  assert.equal(host.state().views[active], undefined)
  const viewOnActive = host.agentOf(active).calls.some(([, message]) => text(message).includes('answer_to_pending_view'))
  assert.equal(viewOnActive, true, 'the view answer reaches the active member session')
  const stranded = host.agentOf(memberBefore).calls.some(([, message]) => /answer_to_pending_(question|view)/.test(text(message)))
  assert.equal(stranded, false, 'answers must not be delivered to the archived session')
})

test('a preset check does not rotate a settled task still named by a stale owner map', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'standard' })).value
  const taskSession = 'task-old'
  host.headers.set(taskSession, 'standard')
  host.rt.botOf(writer.id).tasks = [{
    id: 'task-1', title: 'Side work', status: 'running', sessionId: taskSession, segments: [],
  }]
  await host.rt.save()
  assert.equal(host.rt.chatOwners.has(taskSession), true)

  const list = host.presetService.list
  let release
  const held = new Promise(resolve => { release = resolve })
  let entered = false
  host.presetService.list = async () => { entered = true; await held; return list() }
  host.rt.botOf(writer.id).agentPreset = 'research'
  const before = host.created.length
  host.idle(taskSession)
  await until(() => entered)
  // Settled, but not saved: chatOwners still names the task, and the live set does not.
  host.rt.botOf(writer.id).tasks[0].status = 'done'
  release()
  await until(() => host.state().switching?.[taskSession] !== undefined || host.created.length > before, 400).catch(() => {})
  assert.equal(host.state().switching?.[taskSession], undefined)
  assert.equal(host.created.length, before)
  assert.equal(host.archived.some(([sessionId]) => sessionId === taskSession), false)
  assert.equal(host.rt.botOf(writer.id).tasks[0].sessionId, taskSession)
})

test('changing back during a running turn needs no new part', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'standard' })).value
  // The Bot is working: the first switch waits for it.
  host.agentOf(writer.id).status = 'running'
  assert.equal((await host.call('update-bot', { id: writer.id, agentPreset: 'research' })).ok, true)
  await settle()
  // A second pick lands while that switch waits.
  assert.equal((await host.call('update-bot', { id: writer.id, agentPreset: 'standard' })).ok, true)
  host.idle(writer.id)
  await settle()
  assert.equal(host.chatOf(writer.id), writer.id)
  assert.equal(host.state().bots[writer.id].agentPreset, 'standard')
  assert.equal(host.headers.get(host.chatOf(writer.id)), 'standard')
})

test('a preset edit lets every step finish before moving the conversation', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'standard' })).value
  host.agentOf(writer.id).status = 'running'
  assert.equal(await host.step(writer.id), 'next')
  assert.equal((await host.call('update-bot', { id: writer.id, agentPreset: 'research' })).ok, true)
  assert.equal(await host.step(writer.id, 2), 'next')
  assert.equal(await host.step(writer.id, 3), 'next')
  assert.equal(host.chatOf(writer.id), writer.id)
  assert.equal(host.state().switching?.[writer.id], undefined)
  host.idle(writer.id)
  await until(() => host.chatOf(writer.id) !== writer.id)
  assert.equal(host.headers.get(host.chatOf(writer.id)), 'research')
})

test('a saved mismatch after restart lets a whole turn finish before switching', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state')
  host.rt.botOf('chief').agentPreset = 'research'
  host.headers.set('chief', 'standard')
  host.agentOf('chief').status = 'running'
  assert.equal(await host.step('chief'), 'next')
  assert.equal(await host.step('chief', 2), 'next')
  assert.equal(host.chatOf('chief'), 'chief')
  host.idle('chief')
  await until(() => host.chatOf('chief') !== 'chief')
  assert.equal(host.headers.get(host.chatOf('chief')), 'research')
})

test('an idle preset check yields to a turn that starts during validation', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state')
  host.rt.botOf('chief').agentPreset = 'research'
  host.headers.set('chief', 'standard')
  const list = host.presetService.list
  let release
  const held = new Promise(resolve => { release = resolve })
  let entered = false
  host.presetService.list = async () => { entered = true; await held; return list() }
  host.idle('chief')
  await until(() => entered)
  host.agentOf('chief').status = 'running'
  release()
  await settle()
  assert.equal(await host.step('chief', 2), 'next')
  assert.equal(host.chatOf('chief'), 'chief')
  host.idle('chief')
  await until(() => host.chatOf('chief') !== 'chief')
})

test('a switch that fails keeps the queued input, and the stored pick is applied later', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'standard' })).value
  host.agentOf(writer.id).inbox.nextTurn.push({
    id: 'held', role: 'user', content: [{ type: 'text', text: 'waiting input' }], source: { kind: 'user' },
  })
  host.fail.create = 1
  assert.equal((await host.call('update-bot', { id: writer.id, agentPreset: 'research' })).ok, true)
  await until(() => host.warnings.some(line => line.includes('did not move on to a fresh part')))
  // The warning is logged before the switch's own cleanup is saved: wait for the
  // persisted state to show it finished before asserting nothing is left behind.
  await until(() => host.state().switching[writer.id] === undefined)
  // Nothing was lost: the part stayed current with its input, and the pick is stored.
  assert.equal(host.chatOf(writer.id), writer.id)
  assert.equal(host.state().bots[writer.id].agentPreset, 'research')
  assert.deepEqual(host.agentOf(writer.id).inbox.nextTurn.map(message => text(message)), ['waiting input'])
  assert.equal(host.state().switching[writer.id], undefined)

  // The next turn in the part sees that it runs another preset and moves it on.
  await host.startTurn(writer.id)
  // The fresh part is recorded before its handoff and the queued input are moved, so
  // wait for those to land rather than only for the new id.
  const movedOn = () => {
    const fresh = host.chatOf(writer.id)
    return fresh !== writer.id
      && host.agentOf(fresh).calls.some(([, message]) => text(message) === 'waiting input')
      && host.agentOf(writer.id).inbox.nextTurn.length === 0
  }
  await until(movedOn)
  const fresh = host.chatOf(writer.id)
  assert.equal(host.headers.get(fresh), 'research')
  assert.match(host.agentOf(fresh).calls.map(([, message]) => text(message)).join('\n'), /waiting input/)
  assert.deepEqual(host.agentOf(writer.id).inbox.nextTurn, [])
})

test('a part left on an older preset catches up after a restart', async (t) => {
  const host = start({ team: {
    ...TEAM,
    bots: { ...TEAM.bots, writer: { id: 'writer', sessionId: 'writer', name: 'Writer', role: 'Write', instructions: '', createdAt: 2, agentPreset: 'research' } },
  } })
  t.after(host.stop)
  // The stored Session was made with standard before the pick was set.
  host.headers.set('writer', 'standard')
  await host.call('state')
  // The next turn in the part sees it runs another preset and moves it on.
  await host.startTurn('writer')
  // The new part is written to the team file together with the earlier segment; wait
  // for that record, not only for the in-memory id, which is set before the save.
  const settled = () => {
    const saved = host.state().bots.writer
    return saved.sessionId !== undefined && saved.sessionId !== 'writer'
      && Array.isArray(saved.segments) && saved.segments.length === 1 && saved.segments[0].sessionId === 'writer'
  }
  await until(settled)
  const fresh = host.state().bots.writer.sessionId
  assert.equal(host.headers.get(fresh), 'research')
  assert.deepEqual(host.state().bots.writer.segments.map(segment => segment.sessionId), ['writer'])
})

test('a Bot cannot choose its own preset through update_bot', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer' })).value
  await assert.rejects(
    host.rt.updateBot(writer.id, { agentPreset: 'research' }, writer.id, writer.id),
    /Only the user can choose the agent preset/,
  )
  // The tool's own arguments do not carry the pick at all.
  const tool = rt.teamTools.find(entry => entry.name === 'update_bot')
  assert.equal(Object.hasOwn(tool.parameters, 'agentPreset'), false)
  assert.equal((await tool.execute({ agentPreset: 'research' }, { agent: { id: writer.id }, name: 'update_bot', callId: 'c1' })).includes('Updated'), true)
  assert.equal(host.state().bots[writer.id].agentPreset, undefined)
})

test('clearing the pick returns the next part to the default', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'research' })).value
  assert.equal(host.headers.get(writer.id), 'research')
  assert.equal((await host.call('update-bot', { id: writer.id, agentPreset: null })).ok, true)
  await until(() => host.chatOf(writer.id) !== writer.id)
  assert.equal(host.state().bots[writer.id].agentPreset, undefined)
  assert.equal(host.headers.get(host.chatOf(writer.id)), 'standard')
})

test('a cleared pick whose switch failed is retried on the next turn', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'research' })).value
  assert.equal(host.headers.get(writer.id), 'research')
  host.fail.create = 1
  assert.equal((await host.call('update-bot', { id: writer.id, agentPreset: null })).ok, true)
  await until(() => host.warnings.some(line => line.includes('did not move on to a fresh part')))
  // The pick is gone, the default is now the user's own choice, and the part stayed put.
  assert.equal(host.chatOf(writer.id), writer.id)
  assert.equal(host.state().bots[writer.id].agentPreset, undefined)
  assert.equal(host.state().bots[writer.id].agentPresetDefault, true)
  // The next turn in the part sees it runs another preset and retries the switch.
  await host.startTurn(writer.id)
  await until(() => host.chatOf(writer.id) !== writer.id)
  assert.equal(host.headers.get(host.chatOf(writer.id)), 'standard')
})

test('a cleared pick whose switch failed is retried after a restart', async (t) => {
  const first = start()
  await first.call('state')
  const writer = (await first.call('create-bot', { name: 'Writer', agentPreset: 'research' })).value
  first.fail.create = 1
  assert.equal((await first.call('update-bot', { id: writer.id, agentPreset: null })).ok, true)
  await until(() => first.warnings.some(line => line.includes('did not move on to a fresh part')))
  await first.stop({ keep: true })

  // The intent survives the restart, so the next turn there catches up.
  const saved = JSON.parse(readFileSync(join(first.home, 'state.json'), 'utf8'))
  assert.equal(saved.bots[writer.id].agentPreset, undefined)
  assert.equal(saved.bots[writer.id].agentPresetDefault, true)
  const second = start({ home: first.home })
  t.after(second.stop)
  await second.call('state')
  await second.startTurn(writer.id)
  await until(() => second.chatOf(writer.id) !== writer.id)
  assert.equal(second.headers.get(second.chatOf(writer.id)), 'standard')
})

test('a team saved before presets existed keeps the parts it has', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state')
  // Chief has neither a pick nor a cleared-pick mark: its part is left as it was.
  host.headers.set('chief', 'ptc')
  await host.startTurn('chief')
  await settle()
  assert.equal(host.chatOf('chief'), 'chief')
  assert.equal(host.headers.get('chief'), 'ptc')
})

test('a corrupted stored pick falls back to the default instead of failing every Session', async (t) => {
  const host = start({ team: {
    ...TEAM,
    bots: { ...TEAM.bots, writer: { id: 'writer', sessionId: 'writer', name: 'Writer', role: 'Write', instructions: '', createdAt: 2, agentPreset: 7, agentPresetDefault: 'yes' } },
  } })
  t.after(host.stop)
  const team = (await host.call('state')).value
  const writer = team.bots.find(bot => bot.id === 'writer')
  assert.equal(writer.agentPreset, undefined)
  assert.equal(writer.agentPresetDefault, undefined)
  assert.equal(host.state().bots.writer.agentPreset, undefined)
  assert.equal(host.state().bots.writer.agentPresetDefault, undefined)
})

test('a forked task Session inherits opaque default-clear tracking', async (t) => {
  const host = start({ presets: [{ id: 'research' }, { id: 'custom' }] })
  t.after(host.stop)
  host.presetService.defaultId = undefined
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'research' })).value
  const bot = host.rt.botOf(writer.id)
  host.rt.desiredModel = async () => 'test/model'
  host.agentOf(writer.id).status = 'running'
  assert.equal((await host.call('update-bot', { id: writer.id, agentPreset: null })).ok, true)
  assert.deepEqual(host.state().bots[writer.id].agentPresetDefaultPending, [writer.id])

  host.ctx.sessionController.fork = async ({ sessionId }) => {
    const forkedId = 'fork-task-1'
    host.headers.set(forkedId, host.headers.get(sessionId))
    return { sessionId: forkedId }
  }
  const opened = await host.rt.openTaskPart(bot, writer.id, {
    id: 'task-fork', title: 'Forked task', brief: 'Forked task', origin: 'user', status: 'running', startedAt: 1, updatedAt: 1,
  })
  assert.equal(opened.forked, true)
  assert.equal(opened.sessionId, 'fork-task-1')
  assert.equal(host.headers.get('fork-task-1'), 'research')
  assert.deepEqual([...(host.state().bots[writer.id].agentPresetDefaultPending ?? [])].sort(), ['fork-task-1', writer.id].sort())

  // Once the forked task becomes idle, it rolls over to a default-composed part.
  host.idle('fork-task-1')
  await until(() => host.archived.some(([id]) => id === 'fork-task-1'))
  const taskAfter = host.state().bots[writer.id].tasks.find(entry => entry.id === 'task-fork')
  assert.notEqual(taskAfter.sessionId, 'fork-task-1')
  assert.equal(host.headers.get(taskAfter.sessionId), undefined)
  assert.deepEqual(host.state().bots[writer.id].agentPresetDefaultPending, [writer.id])
})

for (const mode of ['missing', 'broken']) test(`a dormant Bot or group Session whose recorded preset is ${mode} cold-resumes on the fallback`, async (t) => {
  const presets = mode === 'missing'
    ? [{ id: 'programming', name: 'Programming' }]
    : [{ id: 'standard', name: 'Standard', broken: 'missing mcp' }, { id: 'programming', name: 'Programming' }]
  const host = start({ presets, team: ownedPresetTeam() })
  t.after(host.stop)
  host.presetService.defaultId = 'standard'
  const entries = dormantPresetRecords(host, 'standard')
  entries[1][1].header.agentPreset = null
  const owned = installOwnedPresetHarness(host, entries)
  await host.call('state')

  const mountedBefore = owned.mounts.length
  const own = await host.rt.resolveAgent('writer')
  assert.equal(own.id, 'writer')
  const group = await host.rt.resolveAgent('group-writer')
  assert.equal(group.id, 'group-writer')
  assert.deepEqual(owned.mounts.slice(mountedBefore), ['programming', 'programming'])
  const warnings = host.warnings.filter(line => line.includes('configured agent preset "standard"') && line.includes('use "programming" instead'))
  assert.equal(warnings.length, 1, 'both cold resumes share the deduplicated fallback warning')

  const updated = await host.call('update-bot', { id: 'writer', agentPreset: 'programming' })
  assert.equal(updated.ok, true, JSON.stringify(updated))
  if (mode === 'missing') {
    await until(() => host.chatOf('writer') !== 'writer')
    assert.equal(owned.presetOf(owned.records.get(host.chatOf('writer'))), 'programming')
  }
})

for (const mode of ['missing', 'broken']) test(`a fork whose source recorded a ${mode} preset is composed on the fallback`, async (t) => {
  const presets = mode === 'missing'
    ? [{ id: 'programming', name: 'Programming' }]
    : [{ id: 'standard', name: 'Standard', broken: 'missing mcp' }, { id: 'programming', name: 'Programming' }]
  const host = start({ presets, team: ownedPresetTeam() })
  t.after(host.stop)
  host.presetService.defaultId = 'standard'
  const owned = installOwnedPresetHarness(host, dormantPresetRecords(host, 'standard'))
  await host.call('state')

  const forked = await host.rt.forkManagedSession({ sessionId: 'writer' })
  assert.ok(forked.sessionId)
  assert.equal(owned.mounts.at(-1), 'programming')
  assert.equal(owned.presetOf(owned.records.get(forked.sessionId)), 'programming')
})

for (const mode of ['missing', 'broken']) test(`a fork inheriting a ${mode} preset selection reopens on the fallback after idle unload`, async (t) => {
  const presets = mode === 'missing'
    ? [{ id: 'programming', name: 'Programming' }]
    : [{ id: 'standard', name: 'Standard', broken: 'missing mcp' }, { id: 'programming', name: 'Programming' }]
  const host = start({ presets, team: ownedPresetTeam() })
  t.after(host.stop)
  host.presetService.defaultId = 'standard'
  const records = dormantPresetRecords(host, 'standard')
  // The source logged its preset selection before its first turn (a reused blank
  // Session, or a picked composition): a fork inherits that event in its prefix, and
  // DSH's `agentPreset` projection replays it over the header the fallback was mounted
  // into — without a child-local selection the reopened fork would resolve the dead
  // preset again, and a standalone UI/RPC fork is no team Session the fallback covers.
  records[0][1].events = [
    { type: 'agent-preset/selected', seq: 0, time: 1, data: { agentPreset: 'standard' } },
    ...completedTurnEvents().map(event => ({ ...event, seq: event.seq + 1 })),
  ]
  const owned = installOwnedPresetHarness(host, records)
  await host.call('state')

  const forked = await host.rt.forkManagedSession({ sessionId: 'writer' })
  assert.ok(forked.sessionId)
  const child = owned.records.get(forked.sessionId)
  assert.equal(owned.mounts.at(-1), 'programming')
  // The inherited prefix still names the dead preset, but the fork logs its mounted
  // fallback as its own selection, so the replayed projection follows it.
  assert.ok(child.events.some(event => event.type === 'agent-preset/selected' && event.data?.agentPreset === 'standard'), 'the inherited prefix keeps its original selection')
  assert.deepEqual(child.events.at(-1).type, 'agent-preset/selected')
  assert.deepEqual(child.events.at(-1).data, { agentPreset: 'programming' })
  assert.equal(owned.presetOf(child), 'programming')

  // Idle unload, then reopen: nothing owns this standalone fork any more, so only the
  // recorded selection keeps it off the dead preset — before it, the reopen threw.
  const evicted = await host.rt.evictIdleSessions({ forceIds: [forked.sessionId] })
  assert.deepEqual(evicted.evicted, [forked.sessionId])
  const mountsBefore = owned.mounts.length
  const reopened = await host.rt.resolveAgent(forked.sessionId)
  assert.equal(reopened.id, forked.sessionId)
  assert.equal(owned.mounts.length, mountsBefore + 1)
  assert.equal(owned.mounts.at(-1), 'programming')
})

for (const mode of ['missing', 'broken']) test(`a live Bot whose saved preset becomes ${mode} keeps its running part`, async (t) => {
  const presets = [{ id: 'standard', name: 'Standard' }, { id: 'research', name: 'Research' }]
  const host = start({ presets })
  t.after(host.stop)
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'research' })).value
  assert.equal(host.headers.get(writer.id), 'research')

  // The pick disappears or breaks underneath a healthy part through no action of the
  // user: the conversation keeps the composition it was made with instead of being
  // moved onto the fail-safe fallback.
  if (mode === 'missing') presets.splice(1, 1)
  else presets[1].broken = 'missing mcp'
  const created = host.created.length
  await host.startTurn(writer.id)
  await settle()
  assert.equal(host.chatOf(writer.id), writer.id)
  assert.equal(host.created.length, created)
  assert.equal(host.headers.get(writer.id), 'research')

  // Migration logic sees the strict answer — gone and unusable — not a fallback target.
  assert.deepEqual(await host.rt.botPresetOf(host.rt.botOf(writer.id)), { id: 'research', usable: false })

  // An explicit new pick still moves the part on; only the silent fallback never does.
  assert.equal((await host.call('update-bot', { id: writer.id, agentPreset: 'standard' })).ok, true)
  await until(() => host.chatOf(writer.id) !== writer.id)
  assert.equal(host.headers.get(host.chatOf(writer.id)), 'standard')
})

test('a local CLI Bot whose recorded preset is missing cold-resumes on the default fallback', async (t) => {
  const team = ownedPresetTeam()
  // A local CLI Bot keeps its saved DSH preset for when it switches back to a model;
  // the Session that carries the CLI is composed with the default, never with it.
  team.bots.writer.model = 'local-acp-fake/default'
  team.bots.writer.appliedModel = 'local-acp-fake/default'
  team.bots.writer.agentPreset = 'research'
  const host = start({ presets: [{ id: 'standard', name: 'Standard' }, { id: 'research', name: 'Research' }], team })
  t.after(host.stop)
  host.presetService.defaultId = 'standard'
  const owned = installOwnedPresetHarness(host, dormantPresetRecords(host, 'obsolete'))
  await host.call('state')
  host.rt.isLocalAgentRef = ref => ref === 'local-acp-fake/default'

  // The recorded "obsolete" preset no longer composes: the cold resume must fall back
  // to the default the local Session runs, not to the Bot's model-mode pick — before
  // the local check, `resolveOwnedPreset` would have mounted "research".
  const own = await host.rt.resolveAgent('writer')
  assert.equal(own.id, 'writer')
  assert.equal(owned.mounts.at(-1), 'standard')
})

test('a broken saved preset falls back, warns once, and warns again after it recovers', async (t) => {
  const presets = [{ id: 'standard', name: 'Standard' }, { id: 'research', name: 'Research' }]
  const host = start({ presets })
  t.after(host.stop)
  await host.call('state')
  const writer = (await host.call('create-bot', { name: 'Writer', agentPreset: 'research' })).value
  const fallbackWarnings = () => host.warnings.filter(line => line.includes('configured agent preset "research"'))

  // Break the selected preset: the part already running it stays on it, and the first
  // new Session falls back to standard with exactly one deduplicated warning.
  presets[1].broken = 'missing mcp'
  assert.deepEqual(await host.rt.botPresetOf(host.rt.botOf(writer.id)), { id: 'research', usable: false })
  await host.rt.createSession('Writer side work', { bot: host.rt.botOf(writer.id) })
  await until(() => fallbackWarnings().length === 1)
  assert.match(fallbackWarnings()[0], /use "standard" instead/)
  assert.equal(host.created.at(-1).agentPreset, 'standard')
  await host.rt.createSession('Writer more side work', { bot: host.rt.botOf(writer.id) })
  assert.equal(fallbackWarnings().length, 1, 'the fallback warning is not repeated for every Session')

  // Recovering the preset clears the deduplication entry once resolution serves the
  // pick again, so a later breakage warns again.
  delete presets[1].broken
  assert.deepEqual(await host.rt.botPresetOf(host.rt.botOf(writer.id)), { id: 'research', usable: true })
  await host.rt.createSession('Writer recovered work', { bot: host.rt.botOf(writer.id) })
  assert.equal(host.created.at(-1).agentPreset, 'research')

  presets[1].broken = 'missing mcp again'
  assert.deepEqual(await host.rt.botPresetOf(host.rt.botOf(writer.id)), { id: 'research', usable: false })
  await host.rt.createSession('Writer later side work', { bot: host.rt.botOf(writer.id) })
  assert.equal(host.created.at(-1).agentPreset, 'standard')
  assert.equal(fallbackWarnings().length, 2)
  assert.match(fallbackWarnings()[1], /missing mcp again/)
})

// The user's preset for new Bots (#2946): a create that names no preset — from the
// create dialog, a Main Bot's create_bot, or the external API — starts on it, an
// explicit pick still wins, and Bots made before keep what they run.
test('new Bots start on the preset the user set for new Bots', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state')
  const before = (await host.call('create-bot', { name: 'Earlier' })).value
  assert.equal(host.headers.get(before.id), 'standard')

  const saved = await host.call('set-prefs', { defaultBotPreset: 'research' })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  assert.equal(host.state().prefs.defaultBotPreset, 'research')

  const writer = (await host.call('create-bot', { name: 'Writer' })).value
  assert.equal(writer.agentPreset, 'research')
  assert.equal(host.headers.get(writer.id), 'research')

  const answer = await host.rt.teamTools.find(tool => tool.name === 'create_bot')
    .execute({ name: 'Editor', role: 'Editor', instructions: 'Edit.' }, { agent: { id: 'chief' } })
  assert.match(String(answer), /Created Editor/)
  const editor = Object.values(host.state().bots).find(bot => bot.name === 'Editor')
  assert.equal(editor.agentPreset, 'research')
  assert.equal(host.headers.get(editor.id), 'research')

  // An explicit pick, the default included, still wins over the preset for new Bots.
  const explicit = (await host.call('create-bot', { name: 'Explicit', agentPreset: 'standard' })).value
  assert.equal(explicit.agentPreset, 'standard')
  const onDefault = (await host.call('create-bot', { name: 'On Default', agentPreset: null })).value
  assert.equal(onDefault.agentPreset, undefined)
  assert.equal(host.headers.get(onDefault.id), 'standard')

  // A copy of a Bot on the default stays on it.
  const copy = (await host.call('duplicate-bot', { id: before.id })).value
  assert.equal(host.state().bots[copy.id].agentPreset, undefined)
  assert.equal(host.headers.get(copy.id), 'standard')

  // Bots made earlier keep their own choice.
  const bots = host.state().bots
  assert.equal(bots[before.id].agentPreset, undefined)
  assert.equal(bots.chief.agentPreset, undefined)

  assert.equal((await host.call('set-prefs', { defaultBotPreset: null })).ok, true)
  assert.equal(host.state().prefs.defaultBotPreset, undefined)
  const later = (await host.call('create-bot', { name: 'Later' })).value
  assert.equal(later.agentPreset, undefined)
  assert.equal(host.headers.get(later.id), 'standard')
})

test('the preset for new Bots is checked when the user sets it', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state')
  const missing = await host.call('set-prefs', { defaultBotPreset: 'gone', theme: 'paper' })
  assert.equal(missing.ok, false, JSON.stringify(missing))
  assert.match(missing.error.message, /"gone" is not available/)
  host.complete.add('research')
  const replaces = await host.call('set-prefs', { defaultBotPreset: 'research' })
  assert.equal(replaces.ok, false, JSON.stringify(replaces))
  assert.match(replaces.error.message, /cannot be used for a Bot/)
  const wrongType = await host.call('set-prefs', { defaultBotPreset: 7 })
  assert.equal(wrongType.ok, false, JSON.stringify(wrongType))
  assert.equal(host.state().prefs.defaultBotPreset, undefined)
  assert.notEqual(host.state().prefs.theme, 'paper', 'a refused change saves no other field')
})

test('a preset for new Bots that broke since is skipped with a warning', async (t) => {
  const presets = ROSTER.map(row => ({ ...row }))
  const host = start({ presets })
  t.after(host.stop)
  await host.call('state')
  assert.equal((await host.call('set-prefs', { defaultBotPreset: 'research' })).ok, true)
  presets[1].broken = 'missing mcp'
  const writer = await host.call('create-bot', { name: 'Writer' })
  assert.equal(writer.ok, true, JSON.stringify(writer))
  assert.equal(writer.value.agentPreset, undefined)
  assert.equal(host.headers.get(writer.value.id), 'standard')
  assert.ok(host.warnings.some(line => line.includes('default agent preset for new Bots "research"') && line.includes('missing mcp')))
  // The saved choice stays the user's: it applies again once the preset recovers.
  assert.equal(host.state().prefs.defaultBotPreset, 'research')
  delete presets[1].broken
  const editor = (await host.call('create-bot', { name: 'Editor' })).value
  assert.equal(editor.agentPreset, 'research')
})

test('a preset for new Bots that breaks while the create runs is skipped too', async (t) => {
  const presets = ROSTER.map(row => ({ ...row }))
  const host = start({ presets })
  t.after(host.stop)
  await host.call('state')
  assert.equal((await host.call('set-prefs', { defaultBotPreset: 'research' })).ok, true)
  // The first catalog read of the create still finds it usable; it breaks right after.
  const list = host.presetService.list
  let reads = 0
  host.presetService.list = async () => {
    if (++reads === 2) presets[1].broken = 'missing mcp'
    return list()
  }
  const writer = await host.call('create-bot', { name: 'Writer' })
  assert.equal(writer.ok, true, JSON.stringify(writer))
  assert.equal(writer.value.agentPreset, undefined)
  assert.equal(host.headers.get(writer.value.id), 'standard')
  assert.ok(host.warnings.some(line => line.includes('default agent preset for new Bots "research"') && line.includes('missing mcp')))
})

test('a corrupt saved defaultBotPreset is dropped on load', async (t) => {
  const team = JSON.parse(JSON.stringify(TEAM))
  team.prefs = { defaultBotPreset: '   ' }
  const host = start({ team })
  t.after(host.stop)
  const res = await host.call('state')
  assert.equal(res.ok, true)
  assert.equal(res.value.prefs.defaultBotPreset, undefined)
  assert.equal(host.state().prefs.defaultBotPreset, undefined)
})
