import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

function team() {
  return {
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Assistant', sessionId: 'b', createdAt: 2 },
    },
    rooms: {
      r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'admin', admin: 'a', named: true, sessions: { a: 'ga', b: 'gb' }, createdAt: 3 },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }
}

async function start(seed = team()) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-turns-status-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const messages = []
      agents.set(sessionId, {
        session: { id: sessionId, requestHeader: () => undefined, deriveMessages: () => messages },
        id: sessionId,
        status: 'idle',
        followup() {},
        steer() {},
        inject() {},
        cancel() {},
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
      })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {}, messageProjections: [], get: id => agentOf(id).session },
  })
  ctx.get = key => (key === 'agents' ? agents : undefined)
  const rt = createRuntime(ctx, { home })
  let seq = 0
  const emit = (id, type, data, extra) => {
    if (type === 'turn/start') agentOf(id).status = 'running'
    if (type === 'turn/end') agentOf(id).status = 'idle'
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data, ...extra })
    }
  }
  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  await tool('list_bots', {}, 'a')
  return { rt, emit, tool, stop }
}

test('DSH tool/result with message.toolCallId clears active tool call state and restores thinking activity', async (t) => {
  const { rt, emit, tool, stop } = await start()
  t.after(stop)

  emit('gb', 'turn/start', { turn: 1 })
  emit('gb', 'tool/call', { callId: 'c1', name: 'pwsh', arguments: JSON.stringify({ file_path: 'src/index.js' }) })

  assert.equal(rt.doingOf(rt.live.get('gb')).tool, 'pwsh')
  assert.equal(rt.activityView().b, 'working')
  assert.match(rt.statusOf('b'), /running pwsh on index\.js/)

  emit('gb', 'tool/result', {
    turn: 1,
    step: 1,
    message: {
      role: 'tool',
      toolCallId: 'c1',
      source: { kind: 'tool', callId: 'c1' },
      content: [{ type: 'text', text: 'ok' }],
    },
  })

  assert.equal(rt.doingOf(rt.live.get('gb')).tool, undefined)
  assert.equal(rt.activityView().b, 'thinking')
  assert.doesNotMatch(rt.statusOf('b'), /running pwsh/)
  assert.match(rt.statusOf('b'), /^working in group "Ops" /)
  assert.doesNotMatch(await tool('list_bots', {}, 'a'), /running pwsh/)
})

test('DSH tool/result with only message.source.callId clears active tool call state', async (t) => {
  const { rt, emit, stop } = await start()
  t.after(stop)

  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'tool/call', { callId: 'c2', name: 'pwsh', arguments: '{}' })
  assert.equal(rt.doingOf(rt.live.get('b')).tool, 'pwsh')

  emit('b', 'tool/result', {
    turn: 1,
    step: 1,
    message: {
      role: 'tool',
      source: { kind: 'tool', callId: 'c2' },
      content: [{ type: 'text', text: 'done' }],
    },
  })

  assert.equal(rt.doingOf(rt.live.get('b')).tool, undefined)
  assert.equal(rt.activityView().b, 'thinking')
  assert.doesNotMatch(rt.statusOf('b'), /running pwsh/)
})

test('statusOf reports active tool age separately from turn duration while workView.since stays turn-start time', async (t) => {
  const { rt, emit, stop } = await start()
  t.after(stop)

  const now = Date.now()
  const turnStart = now - (60 * 60_000 + 5_000)
  const freshToolStart = now - 5_000
  emit('gb', 'turn/start', { turn: 1 }, { time: turnStart })
  emit('gb', 'tool/call', {
    callId: 'c3',
    name: 'pwsh',
    arguments: JSON.stringify({ file_path: 'foo.js' }),
  }, { time: freshToolStart })

  const work = rt.workView().b
  assert.equal(work.since, turnStart)
  assert.equal(work.tool, 'pwsh')
  assert.equal(work.toolSince, freshToolStart)
  assert.equal(
    rt.statusOf('b'),
    'working in group "Ops" for 60 min: running pwsh on foo.js (for less than a minute)',
  )

  emit('gb', 'tool/result', {
    turn: 1,
    step: 1,
    message: {
      role: 'tool',
      toolCallId: 'c3',
      source: { kind: 'tool', callId: 'c3' },
      content: [{ type: 'text', text: 'ok' }],
    },
  })

  const twoMinToolStart = Date.now() - (2 * 60_000 + 5_000)
  emit('gb', 'tool/call', {
    callId: 'c4',
    name: 'pwsh',
    arguments: JSON.stringify({ file_path: 'bar.js' }),
  }, { time: twoMinToolStart })

  assert.equal(rt.workView().b.since, turnStart)
  assert.equal(
    rt.statusOf('b'),
    'working in group "Ops" for 60 min: running pwsh on bar.js (for 2 min)',
  )
})

test('local CLI activity exposes toolSince without clobbering workView.since and reports its own age in statusOf', async (t) => {
  const { rt, emit, stop } = await start()
  t.after(stop)

  const turnStart = Date.now() - (60 * 60_000 + 5_000)
  emit('b', 'turn/start', { turn: 1 }, { time: turnStart })
  rt.noteLocalAgentEvent('b', { type: 'activity', text: '▸ Run `pwsh foo.js`' })

  const work = rt.workView().b
  assert.equal(work.since, turnStart)
  assert.equal(work.tool, 'cli')
  assert.equal(Number.isFinite(work.toolSince), true)
  assert.ok(work.toolSince >= turnStart + 59 * 60_000)
  assert.equal(
    rt.statusOf('b'),
    'working in its own chat for 60 min, for the user: running cli (for less than a minute)',
  )

  rt.noteLocalAgentEvent('b', { type: 'idle' })
  assert.equal(rt.doingOf(rt.live.get('b')).tool, undefined)
  assert.equal(rt.doingOf(rt.live.get('b')).toolSince, undefined)
})

test('overlapping tool calls fall back to the remaining active call and its own start time when the newer call finishes', async (t) => {
  const { rt, emit, stop } = await start()
  t.after(stop)

  const now = Date.now()
  const turnStart = now - (10 * 60_000 + 5_000)
  const firstStart = now - (3 * 60_000 + 5_000)
  const secondStart = now - 5_000
  emit('gb', 'turn/start', { turn: 1 }, { time: turnStart })
  emit('gb', 'tool/call', { callId: 'c1', name: 'read', arguments: JSON.stringify({ file_path: 'a.js' }) }, { time: firstStart })
  emit('gb', 'tool/call', { callId: 'c2', name: 'pwsh', arguments: JSON.stringify({ file_path: 'b.js' }) }, { time: secondStart })

  assert.equal(
    rt.statusOf('b'),
    'working in group "Ops" for 10 min: running pwsh on b.js (for less than a minute)',
  )

  emit('gb', 'tool/result', {
    turn: 1,
    step: 1,
    message: {
      role: 'tool',
      toolCallId: 'c2',
      source: { kind: 'tool', callId: 'c2' },
      content: [{ type: 'text', text: 'ok' }],
    },
  })

  assert.equal(rt.doingOf(rt.live.get('gb')).tool, 'read')
  assert.equal(rt.doingOf(rt.live.get('gb')).toolSince, firstStart)
  assert.equal(
    rt.statusOf('b'),
    'working in group "Ops" for 10 min: running read on a.js (for 3 min)',
  )

  emit('gb', 'tool/result', {
    turn: 1,
    step: 1,
    message: {
      role: 'tool',
      toolCallId: 'c1',
      source: { kind: 'tool', callId: 'c1' },
      content: [{ type: 'text', text: 'ok' }],
    },
  })

  assert.equal(rt.doingOf(rt.live.get('gb')).tool, undefined)
  assert.equal(rt.activityView().b, 'thinking')
})

test('local CLI status description refresh keeps toolSince of the running call', async (t) => {
  const { rt, emit, stop } = await start()
  t.after(stop)

  const turnStart = Date.now() - (60 * 60_000 + 5_000)
  const toolStart = Date.now() - (2 * 60_000 + 5_000)
  emit('b', 'turn/start', { turn: 1 }, { time: turnStart })
  rt.noteLocalAgentEvent('b', { type: 'activity', text: '▸ Run `pwsh foo.js`', time: toolStart })
  assert.equal(rt.doingOf(rt.live.get('b')).toolSince, toolStart)

  rt.noteLocalAgentEvent('b', { type: 'status', text: 'Run `pwsh foo.js` extra=1' })
  assert.equal(rt.doingOf(rt.live.get('b')).tool, 'cli')
  assert.equal(rt.doingOf(rt.live.get('b')).note, 'Run pwsh foo.js extra=1')
  assert.equal(rt.doingOf(rt.live.get('b')).toolSince, toolStart)
  assert.equal(
    rt.statusOf('b'),
    'working in its own chat for 60 min, for the user: running cli (for 2 min)',
  )
})

test('local CLI status with event.time does not overwrite the running call since', async (t) => {
  const { rt, emit, stop } = await start()
  t.after(stop)

  const turnStart = Date.now() - (60 * 60_000 + 5_000)
  const toolStart = Date.now() - (2 * 60_000 + 5_000)
  emit('b', 'turn/start', { turn: 1 }, { time: turnStart })
  rt.noteLocalAgentEvent('b', { type: 'activity', text: '▸ Run `pwsh foo.js`', time: toolStart })

  rt.noteLocalAgentEvent('b', {
    type: 'status',
    text: 'Run `pwsh foo.js` extra=1',
    time: Date.now(),
  })
  assert.equal(rt.doingOf(rt.live.get('b')).toolSince, toolStart)
  assert.equal(
    rt.statusOf('b'),
    'working in its own chat for 60 min, for the user: running cli (for 2 min)',
  )

  const waitStart = Date.now() - (3 * 60_000 + 5_000)
  rt.noteLocalAgentEvent('b', {
    type: 'status',
    text: 'Waiting on subagent · Probe',
    waiting: true,
    time: waitStart,
  })
  assert.equal(rt.doingOf(rt.live.get('b')).toolSince, waitStart)

  rt.noteLocalAgentEvent('b', {
    type: 'status',
    text: 'Waiting on 2 subagents',
    waiting: true,
    time: Date.now(),
  })
  assert.equal(rt.doingOf(rt.live.get('b')).note, 'Waiting on 2 subagents')
  assert.equal(rt.doingOf(rt.live.get('b')).toolSince, waitStart)
})
