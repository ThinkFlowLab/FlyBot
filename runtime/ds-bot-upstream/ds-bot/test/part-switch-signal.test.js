import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

// #732: a part switch must be visible to external consumers as a handoff, not only
// as a blocked turn followed by an archived Session. A completed switch emits one
// `bot.part-switched` event on the external API's global event stream, naming the
// old and new Sessions, so consumers following DSH's turn stream can re-target
// instead of telling the user to /new. The event fires even when archiving the old
// Session fails transiently — exactly the degraded path where consumers most need
// the signal, since the old Session may never appear archived while the
// conversation already moved on.
//
// The owner pre-registration before archiveSession is belt-and-suspenders against
// a concurrent indexSessions rebuild and carries no dedicated test: the direct
// ordering (segments indexed before the archive) was already guaranteed by the
// commit-time save, so such a test can only ever be green.
const TEAM = {
  version: 1,
  mainBotIds: ['a'],
  workspaceId: 'w1',
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
}

const GROUP_TEAM = {
  ...TEAM,
  rooms: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'admin', admin: 'a', named: true, sessions: { b: 'gb' }, log: [], seq: 0, seen: {} } },
}

async function start({ services = {}, state: seed = TEAM, failArchive = false } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-psignal-')))
  const home = join(root, 'dsh', 'bot')
  const team = join(home, 'workspace')
  const project = join(root, 'project')
  for (const dir of [team, project]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))

  const ctx = fakeContext({ services })
  ctx.logger = {
    warn: () => {},
    info: () => {},
  }
  const archived = []
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      agents.set(sessionId, {
        id: sessionId,
        session: { id: sessionId, seq: 0, header: { cwd: team }, requestHeader: () => undefined, deriveMessages: () => [] },
        ctx: { tools: { register: () => () => {} } },
        calls: [],
        status: 'idle',
        followup(message) { this.calls.push(['followup', message]) },
        steer() {},
        inject() {},
        send() {},
        cancel() {},
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: {
          nextStep: [],
          nextTurn: [],
          prepend() {},
          append() {},
          remove: () => false,
        },
      })
    }
    return agents.get(sessionId)
  }
  const workspaces = new Map([['w1', { id: 'w1', path: team }]])
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: id => workspaces.get(id),
      list: () => [...workspaces.values()],
      resolveByPath: async path => [...workspaces.values()].find(w => w.path === path),
      create: async path => {
        const workspace = { id: 'w-new', path }
        workspaces.set(workspace.id, workspace)
        return workspace
      },
      archiveSession: async (sessionId) => {
        // failArchive simulates a transient DSH-side failure: not terminal, so the
        // switch keeps the old part for a later retry.
        if (failArchive) throw new Error('archive backend temporarily unavailable')
        archived.push(sessionId)
      },
    },
    sessionController: {
      create: async () => ({ sessionId: `s${workspaces.size + agents.size}` }),
      resolveAgent: async (sessionId) => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: agentOf(sessionId), name, callId: 'c1' })
  const preStep = (sessionId, messages = [], step = 1) => ctx.listeners.get('agent/pre-step').at(-1)(
    { agent: agentOf(sessionId), messages, step, signal: AbortSignal.timeout(60_000) }, async () => 'next')
  // A Session event as DSH emits it, on the Session the test's Agent holds.
  let seq = 0
  const emit = (sessionId, type, data) => {
    const session = agentOf(sessionId).session
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener(session, { type, seq: ++seq, data })
    }
  }
  const state = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  const stop = async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
  await tool('list_bots', {}, 'a')
  return { ctx, rt, root, home, team, project, archived, agentOf, tool, preStep, emit, state, stop }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20))
const until = async (check, ms = 3000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('until: the condition did not hold')
    await settle()
  }
}

const said = (id, body, exchangeId) => ({ id, role: 'user', content: [{ type: 'text', text: body }], source: { kind: 'user', ...(exchangeId ? { exchangeId } : {}) } })
const services = {
  sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
  approval: { request: async () => 'allowed-once' },
}

// Writer's chat gets a working folder while mid-turn; the next pre-step starts the
// switch, which creates a fresh part, hands the input on, and archives the old one.
async function runFolderSwitch(host) {
  host.agentOf('b').status = 'running'
  const answer = await host.tool('update_bot', { work_dir: host.project }, 'b')
  assert.equal(answer.includes('From your next step on'), true)
  assert.deepEqual(await host.preStep('b', [said('m1', 'keep working', 'e1')], 2), { kind: 'reject' })
  await until(() => host.state().bots.b.sessionId !== 'b')
  const freshId = host.state().bots.b.sessionId
  return freshId
}

// Two turns that ended at the output limit with nothing written move the part on
// exactly like a full-context overflow — deterministic, no folder approval needed.
const cutOff = (host, sessionId, turn) => {
  host.emit(sessionId, 'turn/start', { turn })
  host.emit(sessionId, 'turn/end', { turn, reason: { kind: 'max-tokens' } })
}
const cutOffServices = { ...services, tokenMeter: { measure: () => ({ totalTokens: 129_000 }) } }
const cutOffModelInfo = { context: { contextWindow: 256_000 } }

async function runCutOffSwitch(host, sessionId, moved) {
  const agent = host.agentOf(sessionId)
  agent.session.requestHeader = () => ({ config: { provider: 'gateway', model: 'step-5', maxTokens: 16384 } })
  const idle = () => host.ctx.emit('agent/status', { agent, status: 'idle' })
  for (const turn of [1, 2]) {
    cutOff(host, sessionId, turn)
    idle()
    await settle()
  }
  await until(moved)
}

test('a completed part switch emits one bot.part-switched event naming both parts', async (t) => {
  const host = await start({ services })
  t.after(host.stop)
  const emitted = []
  host.rt.apiEmitGlobal = (event, data) => { emitted.push([event, data]) }
  const freshId = await runFolderSwitch(host)
  await until(() => host.archived.includes('b'))
  const events = emitted.filter(([event]) => event === 'bot.part-switched')
  assert.equal(events.length, 1, `expected exactly one bot.part-switched event, got ${events.length}: ${JSON.stringify(emitted.map(([e]) => e))}`)
  const [, data] = events[0]
  assert.equal(data.botId, 'b')
  assert.equal(data.fromSessionId, 'b')
  assert.equal(data.toSessionId, freshId)
  assert.equal(data.roomId, undefined)
  assert.equal(typeof data.part, 'number')
  assert.equal(data.reason, 'folder')
  // The archived old part resolves to its owner.
  assert.equal(host.rt.pastOwners.get('b')?.botId, 'b')
})

test('the event still fires exactly once when archiving the old part fails transiently', async (t) => {
  const host = await start({ services, failArchive: true })
  t.after(host.stop)
  const emitted = []
  host.rt.apiEmitGlobal = (event, data) => { emitted.push([event, data]) }
  const freshId = await runFolderSwitch(host)
  await until(() => emitted.some(([event]) => event === 'bot.part-switched'))
  // Nothing archived: the failure was transient, the part is kept for a retry.
  assert.deepEqual(host.archived, [])
  const events = emitted.filter(([event]) => event === 'bot.part-switched')
  assert.equal(events.length, 1, `expected exactly one bot.part-switched event even with the archive degraded, got ${events.length}`)
  const [, data] = events[0]
  assert.equal(data.botId, 'b')
  assert.equal(data.fromSessionId, 'b')
  assert.equal(data.toSessionId, freshId)
  assert.equal(data.reason, 'folder')
})

test('a cut-off-driven switch reports reason cutoff', async (t) => {
  const host = await start({ services: cutOffServices })
  t.after(host.stop)
  host.ctx.llm.resolveModelInfo = async () => cutOffModelInfo
  const emitted = []
  host.rt.apiEmitGlobal = (event, data) => { emitted.push([event, data]) }
  await runCutOffSwitch(host, 'b', () => host.state().bots.b.sessionId !== 'b')
  await until(() => emitted.some(([event]) => event === 'bot.part-switched'))
  const events = emitted.filter(([event]) => event === 'bot.part-switched')
  assert.equal(events.length, 1)
  const [, data] = events[0]
  assert.equal(data.reason, 'cutoff', 'a max-tokens cut-off switch keeps its own reason')
  assert.equal(data.botId, 'b')
  assert.equal(data.fromSessionId, 'b')
  assert.equal(data.toSessionId, host.state().bots.b.sessionId)
})

test('a group member part switch emits the event scoped to the room', async (t) => {
  const host = await start({ services: cutOffServices, state: GROUP_TEAM })
  t.after(host.stop)
  host.ctx.llm.resolveModelInfo = async () => cutOffModelInfo
  const emitted = []
  host.rt.apiEmitGlobal = (event, data) => { emitted.push([event, data]) }
  await runCutOffSwitch(host, 'gb', () => host.state().rooms.r1.sessions.b !== 'gb')
  await until(() => emitted.some(([event]) => event === 'bot.part-switched'))
  const events = emitted.filter(([event]) => event === 'bot.part-switched')
  assert.equal(events.length, 1)
  const [, data] = events[0]
  assert.equal(data.botId, 'b')
  assert.equal(data.roomId, 'r1')
  assert.equal(data.fromSessionId, 'gb')
  assert.equal(data.toSessionId, host.state().rooms.r1.sessions.b)
  assert.notEqual(data.toSessionId, 'gb')
})

test('a switch that fails before moving emits no part-switched event', async (t) => {
  const host = await start({ services })
  t.after(host.stop)
  const emitted = []
  host.rt.apiEmitGlobal = (event, data) => { emitted.push([event, data]) }
  // The folder approval is never granted, so no switch ever starts or completes.
  host.agentOf('b').status = 'running'
  await host.tool('update_bot', { work_dir: host.project }, 'b')
  await settle()
  assert.equal(emitted.filter(([event]) => event === 'bot.part-switched').length, 0)
})
