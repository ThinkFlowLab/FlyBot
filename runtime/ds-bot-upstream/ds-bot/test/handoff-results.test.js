// The result of work a Bot handed on, when it is longer than state.json keeps: the
// whole result has to survive a restart, so the Bot that asked for it gets all of it.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { busyRename } from './busy-rename.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { install as installHandoffs } from '../src/host/handoffs.js'
import { scopeTarget } from '@deepseek-ai/dsh-scope'

let rt

const seed = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
    c: { id: 'c', name: 'Tester', role: 'Test', sessionId: 'c', createdAt: 3 },
    d: { id: 'd', name: 'Editor', role: 'Edit', sessionId: 'd', createdAt: 4 },
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

// A host over the plugin's own folder. Starting the same folder again is a restart:
// the first host is closed before the second one starts.
async function startHost(home, team, configure, sessionLogs = new Map()) {
  if (team !== undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const agents = new Map()
  const sessionStoreOf = (sessionId) => {
    if (!sessionLogs.has(sessionId)) {
      sessionLogs.set(sessionId, {
        events: [],
        inbox: { nextStep: [], nextTurn: [] },
        nextSeq: 0,
        nextMsgId: 0,
        turns: 0,
      })
    }
    return sessionLogs.get(sessionId)
  }
  const normalizeInboxMessage = (store, message) => (
    message && typeof message === 'object' && message.id !== undefined
      ? message
      : { ...(message && typeof message === 'object' ? message : {}), id: `msg-${++store.nextMsgId}` }
  )
  const recordSplice = (store, target, start, removedCount, inserted, outcome) => {
    store.events.push({
      type: 'agent/inbox/spliced',
      seq: ++store.nextSeq,
      data: { target, start, removedCount, inserted, ...(outcome !== undefined ? { outcome } : {}) },
    })
  }
  const matchesQueuedSource = (queued, source) => {
    if (!queued?.source || !source || typeof source !== 'object') return false
    if (queued.source === source) return true
    if (typeof source.idempotencyKey === 'string' && source.idempotencyKey !== '' && queued.source.idempotencyKey === source.idempotencyKey) return true
    if (typeof source.exchangeId === 'string' && source.exchangeId !== '' && queued.source.exchangeId === source.exchangeId) return true
    return false
  }
  const consumeQueuedMessage = (store, source) => {
    if (!source || typeof source !== 'object') return
    for (const [target, list] of [['next-step', store.inbox.nextStep], ['next-turn', store.inbox.nextTurn]]) {
      const at = list.findIndex(message => matchesQueuedSource(message, source))
      if (at !== -1) {
        list.splice(at, 1)
        recordSplice(store, target, at, 1, [], 'claimed')
        return
      }
    }
  }
  const ctx = fakeContext({
    services: {
      agents: {
        get: id => agents.get(id),
        list: () => [...agents.values()],
      },
    },
  })
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const store = sessionStoreOf(sessionId)
      const calls = []
      agents.set(sessionId, {
        session: {
          id: sessionId,
          requestHeader: () => undefined,
          snapshotEvents: () => [...store.events],
        },
        id: sessionId,
        calls,
        status: 'idle',
        followup(message) {
          calls.push(['followup', message])
          const entry = normalizeInboxMessage(store, message)
          const at = store.inbox.nextTurn.length
          store.inbox.nextTurn.push(entry)
          recordSplice(store, 'next-turn', at, 0, [entry])
        },
        steer(message) {
          calls.push(['steer', message])
          const entry = normalizeInboxMessage(store, message)
          const at = store.inbox.nextStep.length
          store.inbox.nextStep.push(entry)
          recordSplice(store, 'next-step', at, 0, [entry])
        },
        inject(message) { calls.push(['inject', message]) },
        cancel(cause) { calls.push(['cancel', cause]) },
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: {
          get nextStep() { return store.inbox.nextStep },
          get nextTurn() { return store.inbox.nextTurn },
          remove(id) {
            for (const [target, list] of [['next-step', store.inbox.nextStep], ['next-turn', store.inbox.nextTurn]]) {
              const at = list.findIndex(message => message.id === id)
              if (at !== -1) {
                list.splice(at, 1)
                recordSplice(store, target, at, 1, [], 'canceled')
                return true
              }
            }
            return false
          },
        },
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
      page: async (request) => {
        const sid = request?.address?.sessionId
        const events = typeof sid === 'string' ? (sessionLogs.get(sid)?.events ?? []) : []
        return { records: events.map(event => ({ event })), hasMore: false }
      },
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
  configure?.(rt)
  const emit = (id, type, data) => {
    const store = sessionStoreOf(id)
    if (type === 'turn/start') {
      agentOf(id).status = 'running'
      if (Number.isInteger(data?.turn)) store.turns = Math.max(store.turns, data.turn)
    }
    if (type === 'user/message') consumeQueuedMessage(store, data?.source)
    if (type === 'turn/end') agentOf(id).status = 'idle'
    const event = { type, seq: ++store.nextSeq, data }
    store.events.push(event)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, event)
    }
  }
  emit.nextTurn = (id) => {
    const store = sessionStoreOf(id)
    store.turns += 1
    return store.turns
  }
  // Scoped Cordis events (subagent lifecycle, tool results) reach the plugin
  // through a dispatch carrier DSH keys by the agent the event is for — that
  // carrier is what `this` is in a real listener call.
  const emitScoped = (parentId, name, ...args) => {
    const carrier = scopeTarget({}, agentOf(parentId))
    for (const listener of ctx.listeners.get(name) ?? []) listener.call(carrier, ...args)
  }
  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  // Loading once fills the Session-owner indexes turns.js filters events by.
  await tool('list_bots', {}, 'a')
  return { rt, ctx, agents, agentOf, emit, emitScoped, tool, call, home, stop: () => ctx.dispose() }
}

// The plugin folder of a test, and the hosts over it. A second host over the same
// folder is a restart. Everything is closed and removed when the test ends.
function bench(t) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-handoff-results-'))
  const hosts = []
  const sessionLogs = new Map()
  t.after(async () => {
    for (const host of hosts.reverse()) await host.stop()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return {
    home,
    start: async (team, configure) => {
      const host = await startHost(home, team, configure, sessionLogs)
      hosts.push(host)
      return host
    },
  }
}

const textBlock = content => [{ type: 'text', text: content }]
const assistantText = text => ({ message: { content: textBlock(text) } })
const textOf = content => content.map(block => block.text ?? '').join('\n')
const callsOf = (agents, id) => agents.get(id)?.calls ?? []
const settled = async (check, { timeoutMs = 15_000, signal, label = 'settled condition' } = {}) => {
  const startedAt = Date.now()
  while (!check()) {
    if (Date.now() - startedAt >= timeoutMs) {
      throw new Error(`settled timed out waiting for ${label} after ${timeoutMs}ms`)
    }
    await delay(5, undefined, { signal })
  }
}
const waitOptions = (t, label) => ({ signal: t.signal, label })

// Each Session takes up the newest message it was sent as its next turn.
function turnTaker(agents, emit) {
  const turns = new Map()
  const nextTurn = (id) => {
    const turn = typeof emit.nextTurn === 'function' ? emit.nextTurn(id) : (turns.get(id) ?? 0) + 1
    turns.set(id, turn)
    return turn
  }
  const open = (id, message) => {
    const turn = nextTurn(id)
    emit(id, 'turn/start', { turn })
    emit(id, 'user/message', { content: message.content, source: message.source })
    return message
  }
  const take = id => open(id, agents.get(id).calls.at(-1)[1])
  const end = (id, text) => {
    if (text !== undefined) emit(id, 'assistant/message', assistantText(text))
    emit(id, 'turn/end', { turn: turns.get(id), reason: { kind: 'completed' } })
  }
  const userTurn = (id, text) => {
    const turn = nextTurn(id)
    emit(id, 'turn/start', { turn })
    emit(id, 'user/message', { content: textBlock(text), source: { kind: 'user' } })
  }
  return { take, open, end, userTurn }
}

// Active non-foreground works in SQLite `coordDb`, mapped with open child waits and settled child results.
const worksIn = async ({ rt }) => {
  const db = rt.coordDb
  const out = {}
  for (const work of db.listWorks({ activeOnly: true, limit: 500 })) {
    if (work.kind === 'foreground' || work.originKind === 'request_dedup') continue
    const open = db.listWaits({ workId: work.workId, kind: 'call', status: 'open', limit: 100 })
      .map(wait => wait.targetWorkId)
      .filter(Boolean)
    const results = db.listCalls({ parentWorkId: work.workId, limit: 100 })
      .filter(call => call.status !== 'open')
      .map((call) => {
        const child = db.getWork(call.childWorkId)
        return {
          id: call.childWorkId,
          text: call.resultSummary ?? '',
          file: call.resultRef ?? undefined,
          length: child?.apiMeta?.resultLength ?? (call.resultRef ? readFileSync(join(rt.home, 'handoff-results', call.resultRef), 'utf8').length : undefined),
          abandoned: call.error?.abandoned === true,
          child: child?.meta?.child,
          name: child?.apiMeta?.name ?? child?.meta?.name,
        }
      })
    out[work.workId] = {
      ...work,
      to: work.botId,
      child: work.meta?.child,
      name: work.apiMeta?.name ?? work.meta?.name,
      open,
      results,
    }
  }
  return out
}
const keptIn = home => (existsSync(join(home, 'handoff-results')) ? readdirSync(join(home, 'handoff-results')) : [])

// Chief asks Writer, which hands part of it on to Tester, which answers.
async function handedOn({ start, t, configure }, review) {
  const first = await start(seed(), configure)
  const { agents, emit, tool } = first
  const turns = turnTaker(agents, emit)
  turns.userTurn('a', 'have Writer do it')
  await tool('delegate_work', { to: 'Writer', goal: 'carry out the plan' }, 'a')
  turns.end('a', 'asked Writer')
  turns.take('b')
  await tool('delegate_work', { to: 'Tester', goal: 'review my work' }, 'b')
  turns.end('b', 'handed it on')
  turns.take('c')
  turns.end('c', review)
  await settled(() => callsOf(agents, 'b').length === 2, waitOptions(t, 'Writer to receive Tester result'))
  return { first, agents, result: callsOf(agents, 'b')[1][1] }
}

const LONG = '审查意见。'.repeat(1000)

async function answerChief(host, result, t) {
  const turns = turnTaker(host.agents, host.emit)
  turns.open('b', result)
  turns.end('b', 'fixed both')
  await settled(() => callsOf(host.agents, 'a').length === 1, waitOptions(t, 'Chief to receive Writer answer'))
  return textOf(callsOf(host.agents, 'a')[0][1].content)
}

for (const restart of [false, true]) {
  test(`Chief receives the whole result after a busy rename ${restart ? 'with' : 'without'} a restart`, async (t) => {
    const { home, start } = bench(t)
    const attempts = busyRename(t, join(home, 'handoff-results'))
    const { first, result } = await handedOn({ start, t }, LONG)
    const [work] = Object.values(await worksIn(first))
    assert.equal(work.results[0].file, `${work.results[0].id}.txt`)
    assert.equal(readFileSync(join(home, 'handoff-results', work.results[0].file), 'utf8'), LONG)
    assert.ok(attempts() >= 2)
    let host = first
    if (restart) {
      await first.stop()
      host = await start()
    }
    assert.ok((await answerChief(host, result, t)).includes(LONG))
  })
}

for (const restart of [false, true]) {
  test(`periodic scheduler reconcile preserves queued handoff delivery claim ${restart ? 'with' : 'without'} a restart`, async (t) => {
    const { start } = bench(t)
    const fastReconcile = (runtime) => { runtime.schedulerReconcileIntervalMs = 50 }
    const { first, agents, result } = await handedOn({ start, t, configure: fastReconcile }, LONG)
    // Let multiple periodic reconcile ticks fire while Writer's delivery sits queued in inbox.
    await delay(160)
    assert.equal(callsOf(agents, 'b').length, 2, 'periodic reconcile must not falsely requeue a delivery already parked in Writer inbox')
    let host = first
    if (restart) {
      await first.stop()
      host = await start(undefined, fastReconcile)
      await delay(160)
    }
    assert.ok((await answerChief(host, result, t)).includes(LONG))
  })
}

test('Chief receives the whole result while its file stays busy', async (t) => {
  const { home, start } = bench(t)
  const attempts = busyRename(t, join(home, 'handoff-results'), Infinity)
  const { first, result } = await handedOn({ start, t }, LONG)
  const [work] = Object.values(await worksIn(first))
  assert.ok(attempts() > 0)
  assert.equal(work.results[0].file, undefined)
  assert.ok((await answerChief(first, result, t)).includes(LONG))
})

test('a result longer than 2,000 characters survives a restart before the Bot that asked for it answers', async (t) => {
  const { home, start } = bench(t)
  const { first, result } = await handedOn({ start, t }, LONG)
  // The whole result is in a file of its own, and the team file names it.
  const works = await worksIn(first)
  const [work] = Object.values(works)
  assert.equal(work.results.length, 1)
  assert.equal(work.results[0].text.length, 2000)
  assert.equal(work.results[0].length, LONG.length)
  assert.deepEqual(keptIn(home), [`${work.results[0].id}.txt`])
  assert.equal(readFileSync(join(home, 'handoff-results', `${work.results[0].id}.txt`), 'utf8'), LONG)

  // The host restarts before the Writer answers.
  await first.stop()
  const second = await start()
  const again = turnTaker(second.agents, second.emit)
  again.open('b', result)
  again.end('b', 'fixed both')
  await settled(() => callsOf(second.agents, 'a').length === 1, waitOptions(t, 'Chief to receive Writer answer after restart'))
  const answer = textOf(callsOf(second.agents, 'a')[0][1].content)
  assert.ok(answer.includes(LONG), 'the whole result goes up')
  assert.ok(!answer.includes('the rest was not kept'))
})

test('a short result stays in the team file, and no file of its own is made', async (t) => {
  const { home, start } = bench(t)
  const { first } = await handedOn({ start, t }, 'two things to fix')
  const works = await worksIn(first)
  const [work] = Object.values(works)
  assert.equal(work.results[0].text, 'two things to fix')
  assert.equal(work.results[0].length, undefined)
  assert.deepEqual(keptIn(home), [])
})

test('a result inside a result survives a restart too', async (t) => {
  const { home, start } = bench(t)
  const first = await start(seed())
  const { agents, emit, tool } = first
  const turns = turnTaker(agents, emit)
  turns.userTurn('a', 'have Writer do it')
  await tool('delegate_work', { to: 'Writer', goal: 'carry out the plan' }, 'a')
  turns.end('a', 'asked Writer')
  turns.take('b')
  await tool('delegate_work', { to: 'Tester', goal: 'review my work' }, 'b')
  turns.end('b', 'handed it on')
  turns.take('c')
  await tool('delegate_work', { to: 'Editor', goal: 'proofread it' }, 'c')
  turns.end('c', 'handed it on')
  turns.take('d')
  turns.end('d', LONG)
  await settled(() => callsOf(agents, 'c').length === 2, waitOptions(t, 'Tester to receive Editor result'))
  const fromEditor = callsOf(agents, 'c')[1][1]
  const works = await worksIn(first)
  const [testerId, tester] = Object.entries(works).find(([, work]) => work.to === 'c')
  assert.equal(tester.results.length, 1)
  assert.equal(tester.results[0].length, LONG.length)
  assert.deepEqual(keptIn(home), [`${tester.results[0].id}.txt`])

  // The host restarts before the Tester answers.
  await first.stop()
  // Both work settlements can finish while the startup sweep is still pending.
  const startupSweep = Promise.withResolvers()
  t.after(() => startupSweep.resolve())
  const second = await start(undefined, (runtime) => {
    const adoptLiveWork = runtime.adoptLiveWork
    runtime.adoptLiveWork = async options => {
      await adoptLiveWork(options)
      await startupSweep.promise
    }
  })
  const again = turnTaker(second.agents, second.emit)
  again.open('c', fromEditor)
  again.end('c', 'the review is done')
  await settled(() => callsOf(second.agents, 'b').length === 1, waitOptions(t, 'Writer to receive nested review'))
  const toWriter = callsOf(second.agents, 'b')[0][1]
  assert.ok(textOf(toWriter.content).includes(LONG), 'the result inside the result goes up')
  // The old copy goes only after the replacement state has been saved.
  await second.rt.waitForResultPrunes()
  assert.deepEqual(keptIn(home), [`${testerId}.txt`])

  // The Writer picks that up and answers the Chief.
  const last = turnTaker(second.agents, second.emit)
  last.open('b', toWriter)
  last.end('b', 'all done')
  await settled(() => callsOf(second.agents, 'a').length === 1, waitOptions(t, 'Chief to receive Writer answer after restart'))
  const toChief = textOf(callsOf(second.agents, 'a')[0][1].content)
  assert.ok(toChief.includes(LONG), 'the result inside the result is still there')
  assert.ok(toChief.includes('the review is done'))
  await second.rt.waitForResultPrunes()
  assert.deepEqual(keptIn(home), [])
})

test('a result whose file is gone is reported, not passed on as if it were whole', async (t) => {
  const { home, start } = bench(t)
  const { first, result } = await handedOn({ start, t }, LONG)
  rmSync(join(home, 'handoff-results'), { recursive: true, force: true })
  await first.stop()
  const second = await start()
  const again = turnTaker(second.agents, second.emit)
  again.open('b', result)
  again.end('b', 'fixed both')
  await settled(() => callsOf(second.agents, 'a').length === 1, waitOptions(t, 'Chief to receive Writer answer after restart'))
  const answer = textOf(callsOf(second.agents, 'a')[0][1].content)
  assert.ok(answer.includes(LONG.slice(0, 2000)))
  assert.ok(!answer.includes(LONG))
  assert.match(answer, /\[cut; 5000 characters in all, the rest was not kept\]/)
})

test('a result file that was cut short is reported as well', async (t) => {
  const { home, start } = bench(t)
  const { first, result } = await handedOn({ start, t }, LONG)
  const works = await worksIn(first)
  const [work] = Object.values(works)
  writeFileSync(join(home, 'handoff-results', `${work.results[0].id}.txt`), LONG.slice(0, 100), 'utf8')
  await first.stop()
  const second = await start()
  const again = turnTaker(second.agents, second.emit)
  again.open('b', result)
  again.end('b', 'fixed both')
  await settled(() => callsOf(second.agents, 'a').length === 1, waitOptions(t, 'Chief to receive Writer answer after restart'))
  const answer = textOf(callsOf(second.agents, 'a')[0][1].content)
  assert.ok(!answer.includes(LONG))
  assert.match(answer, /\[cut; 5000 characters in all, the rest was not kept\]/)
})

test('a result that could not be written is not claimed, and is reported after a restart', async (t) => {
  const { home, start } = bench(t)
  // A file where the folder of the results should be: the write cannot succeed.
  writeFileSync(join(home, 'handoff-results'), 'not a folder', 'utf8')
  const { first, result } = await handedOn({ start, t }, LONG)
  const works = await worksIn(first)
  const [work] = Object.values(works)
  assert.equal(work.results[0].length, LONG.length)
  assert.equal(work.results[0].file, undefined)
  await first.stop()
  const second = await start()
  const again = turnTaker(second.agents, second.emit)
  again.open('b', result)
  again.end('b', 'fixed both')
  await settled(() => callsOf(second.agents, 'a').length === 1, waitOptions(t, 'Chief to receive Writer answer after restart'))
  const answer = textOf(callsOf(second.agents, 'a')[0][1].content)
  assert.ok(!answer.includes(LONG))
  assert.match(answer, /\[cut; 5000 characters in all, the rest was not kept\]/)
})

test('closing or dropping work keeps durable result files in coordination.sqlite across restart', async (t) => {
  const { home } = bench(t)
  const db1 = openCoordinationDb({ home })
  try {
    const rt = { home, coordDb: db1, state: {}, botOf: () => undefined, readOnly: () => undefined, warn() {}, save: async () => {} }
    installHandoffs(rt)
    rt.openWork('parent', { from: 'a', to: 'b' })
    rt.openWork('child', { from: 'b', to: 'c', parent: 'parent' })
    rt.closeWork('child', 'Tester', LONG)
    assert.deepEqual(keptIn(home), ['child.txt'])
  } finally {
    db1.close()
  }

  const db2 = openCoordinationDb({ home })
  const restarted = { home, coordDb: db2, state: {}, botOf: () => undefined, readOnly: () => undefined, warn() {}, save: async () => {} }
  try {
    installHandoffs(restarted)
    assert.ok(restarted.answerText('parent', 'done', 'Writer').includes(LONG))
    restarted.dropWork('parent')
    assert.deepEqual(keptIn(home), ['child.txt'])
  } finally {
    db2.close()
  }
})

test('a durable result written on closeWork survives process restart in handoff-results', async (t) => {
  const { home } = bench(t)
  const db1 = openCoordinationDb({ home })
  try {
    const rt = { home, coordDb: db1, state: {}, botOf: () => undefined, readOnly: () => undefined, warn() {}, save: async () => {} }
    installHandoffs(rt)
    rt.openWork('parent', { from: 'a', to: 'b' })
    rt.openWork('child', { from: 'b', to: 'c', parent: 'parent' })
    rt.closeWork('child', 'Tester', LONG)
    assert.deepEqual(keptIn(home), ['child.txt'])
  } finally {
    db1.close()
  }

  const db2 = openCoordinationDb({ home })
  try {
    const restarted = { home, coordDb: db2, state: {}, botOf: () => undefined, readOnly: () => undefined, warn() {}, save: async () => {} }
    installHandoffs(restarted)
    assert.ok(restarted.answerText('parent', 'done', 'Writer').includes(LONG))
  } finally {
    db2.close()
  }
})

test('a team saved before the result was kept whole still answers, and says what is missing', async (t) => {
  const { start } = bench(t)
  const old = seed()
  old.works = { w1: { from: 'a', to: 'b', open: [], results: [{ id: 'w2', name: 'Tester', text: 'x'.repeat(2000), length: 5000 }], at: Date.now() } }
  const first = await start(old)
  const turns = turnTaker(first.agents, first.emit)
  turns.open('b', {
    content: textBlock('[Reply from Tester]\nthe review'),
    source: { kind: SOURCE_KIND, role: 'reply', exchangeId: 'x9', senderSessionId: 'c', senderName: 'Tester', work: 'w1', replyTo: 'w2' },
  })
  turns.end('b', 'fixed both')
  await settled(() => callsOf(first.agents, 'a').length === 1, waitOptions(t, 'Chief to receive Writer answer'))
  const answer = textOf(callsOf(first.agents, 'a')[0][1].content)
  assert.match(answer, /Tester:\nx{2000}\n\[cut; 5000 characters in all, the rest was not kept\]/)
})

test('a subagent a Bot delegated to hands its result into the work the turn answered', async (t) => {
  const { start } = bench(t)
  const first = await start(seed())
  const { agents, emit, emitScoped, tool } = first
  const turns = turnTaker(agents, emit)
  turns.userTurn('a', 'have Writer do it')
  await tool('delegate_work', { to: 'Writer', goal: 'carry out the plan' }, 'a')
  turns.end('a', 'asked Writer')
  turns.take('b')
  // Writer delegates part of the work to a subagent instead of another Bot.
  emit('b', 'tool/call', { callId: 'call1', name: 'subagent', arguments: JSON.stringify({ description: 'deep review', prompt: 'review the plan' }) })
  emitScoped('b', 'subagent/start', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true })
  emitScoped('b', 'tools/result', { callId: 'call1', name: 'subagent', arguments: { description: 'deep review', prompt: 'review the plan' }, agent: agents.get('b') }, { isError: false, value: { kind: 'activation', subagentId: 'sub1' } })
  emit('b', 'tool/result', { callId: 'call1', message: { callId: 'call1', content: textBlock('started subagent sub1'), isError: false } })
  turns.end('b', 'subagent is on it')
  // The answer waits while the sub-work is out, like a handed-on request.
  await delay(50)
  assert.equal(callsOf(agents, 'a').length, 0)
  const works = await worksIn(first)
  const [work] = Object.values(works).filter(entry => entry.to === 'b')
  assert.deepEqual(work.open, ['r1'])
  // The child settles; its closing message is the sub-work's result. DSH opens
  // the turn first, then records the notice that filled its inbox.
  emitScoped('b', 'subagent/end', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true, stopReason: 'completed', lastAssistantMessage: textBlock('reviewed: three findings') })
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: textBlock('Background subagent sub1 finished.\nIts closing message:\nreviewed: three findings'), source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub1 finished.', senderSessionId: 'sub1' } })
  emit('b', 'assistant/message', assistantText('all reviewed'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settled(() => callsOf(agents, 'a').length === 1, waitOptions(t, 'Chief to receive settled work answer'))
  const answer = textOf(callsOf(agents, 'a')[0][1].content)
  assert.ok(answer.includes('all reviewed'), `own reply goes up: ${answer}`)
  assert.ok(answer.includes('subagent deep review'), `result is named: ${answer}`)
  assert.ok(answer.includes('reviewed: three findings'), `result text goes up: ${answer}`)
  const after = await worksIn(first)
  assert.equal(Object.keys(after).length, 0)
})

// The user can give up the wait for a subagent run. When the run ends afterwards, its
// closing text still reaches the Bot that waited, marked late, and settles nothing a
// second time.
test('a subagent that ends after its wait was given up still hands over its closing text', async (t) => {
  const { start } = bench(t)
  const first = await start(seed())
  const { agents, emit, emitScoped, tool, call } = first
  const turns = turnTaker(agents, emit)
  turns.userTurn('a', 'have Writer do it')
  await tool('delegate_work', { to: 'Writer', goal: 'carry out the plan' }, 'a')
  turns.end('a', 'asked Writer')
  turns.take('b')
  emit('b', 'tool/call', { callId: 'call1', name: 'subagent', arguments: JSON.stringify({ description: 'deep review', prompt: 'review the plan' }) })
  emitScoped('b', 'subagent/start', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true })
  emitScoped('b', 'tools/result', { callId: 'call1', name: 'subagent', arguments: { description: 'deep review', prompt: 'review the plan' }, agent: agents.get('b') }, { isError: false, value: { kind: 'activation', subagentId: 'sub1' } })
  emit('b', 'tool/result', { callId: 'call1', message: { callId: 'call1', content: textBlock('started subagent sub1'), isError: false } })
  turns.end('b', 'subagent is on it')
  const before = callsOf(agents, 'b').length
  const started = await worksIn(first)
  const [parentId] = Object.entries(started).find(([, work]) => work.to === 'b')
  assert.deepEqual(started[parentId].open, ['r1'])

  // The user gives up the wait for the run.
  assert.equal((await call('abandon-work', { id: 'r1' })).ok, true)
  await settled(() => callsOf(agents, 'b').length === before + 1, waitOptions(t, 'Writer to receive wait abandonment notice'))
  assert.match(textOf(callsOf(agents, 'b').at(-1)[1].content), /^\[Waiting given up · subagent deep review did not hand back this work/)

  // The run finishes after that: its closing text arrives, marked late.
  emitScoped('b', 'subagent/end', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true, stopReason: 'completed', lastAssistantMessage: textBlock('reviewed: three findings') })
  await settled(() => callsOf(agents, 'b').length === before + 2, waitOptions(t, 'Writer to receive late subagent result'))
  const late = callsOf(agents, 'b').at(-1)[1]
  const body = textOf(late.content)
  assert.match(body, /^\[Work completed by subagent deep review[^\n]*\]\n\[Late answer: the user had already given up waiting for this work/)
  assert.match(body, /reviewed: three findings/)
  assert.equal(late.source.work, undefined)
  // It settles nothing twice: the one given-up result stays, and no wait is back.
  const after = await worksIn(first)
  assert.equal(after.r1, undefined)
  assert.equal(after[parentId].results.length, 1)
  assert.equal(after[parentId].results[0].abandoned, true)
  assert.deepEqual(after.abandonedWorks ?? {}, {})
  assert.equal((await call('state', {})).value.work.waiting.b, undefined)
})

test('a subagent started on a turn that answers no work changes nothing', async (t) => {
  const { start } = bench(t)
  const first = await start(seed())
  const { emit, emitScoped } = first
  const turns = turnTaker(first.agents, first.emit)
  turns.userTurn('b', 'summarize this')
  emit('b', 'tool/call', { callId: 'call1', name: 'subagent', arguments: JSON.stringify({ description: 'a summary', prompt: 'summarize' }) })
  emitScoped('b', 'subagent/start', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true })
  turns.end('b', 'done')
  const works = await worksIn(first)
  assert.deepEqual(works, {})
})

for (const stopReason of ['aborted', 'error']) test(`a subagent ending with ${stopReason} hands up its partial work and reason`, async (t) => {
  const { start } = bench(t)
  const first = await start(seed())
  const { agents, emit, emitScoped, tool } = first
  const turns = turnTaker(agents, emit)
  turns.userTurn('a', 'have Writer do it')
  await tool('delegate_work', { to: 'Writer', goal: 'carry out the plan' }, 'a')
  turns.end('a', 'asked Writer')
  turns.take('b')
  emit('b', 'tool/call', { callId: 'call1', name: 'subagent', arguments: JSON.stringify({ description: 'deep review', prompt: 'review the plan' }) })
  emitScoped('b', 'subagent/start', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true })
  emitScoped('b', 'tools/result', { callId: 'call1', name: 'subagent', arguments: { description: 'deep review', prompt: 'review the plan' }, agent: agents.get('b') }, { isError: false, value: { kind: 'activation', subagentId: 'sub1' } })
  emit('b', 'tool/result', { callId: 'call1', message: { callId: 'call1', content: textBlock('started subagent sub1'), isError: false } })
  turns.end('b', 'subagent is on it')
  // The child was stopped with partial output: the result says so, it does not
  // read like a finished answer.
  emitScoped('b', 'subagent/end', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true, stopReason, lastAssistantMessage: textBlock('two of three findings') })
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: textBlock('Background subagent sub1 was stopped before it finished.'), source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub1 was stopped before it finished.', senderSessionId: 'sub1' } })
  emit('b', 'assistant/message', assistantText('the review was stopped'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settled(() => callsOf(agents, 'a').length === 1, waitOptions(t, 'Chief to receive settled work answer'))
  const answer = textOf(callsOf(agents, 'a')[0][1].content)
  assert.ok(answer.includes(`ended (${stopReason}) before it finished`), `the stop is in the result: ${answer}`)
  assert.ok(answer.includes('two of three findings'), `partial output stays: ${answer}`)
})

test('parallel delegations get each call\'s own description for its child', async (t) => {
  const { start } = bench(t)
  const first = await start(seed())
  const { agents, emit, emitScoped, tool } = first
  const turns = turnTaker(agents, emit)
  turns.userTurn('a', 'have Writer do it')
  await tool('delegate_work', { to: 'Writer', goal: 'carry out the plan' }, 'a')
  turns.end('a', 'asked Writer')
  turns.take('b')
  emit('b', 'tool/call', { callId: 'call1', name: 'subagent', arguments: JSON.stringify({ description: 'deep review', prompt: 'review the plan' }) })
  emit('b', 'tool/call', { callId: 'call2', name: 'subagent_fork', arguments: JSON.stringify({ description: 'draft summary', prompt: 'summarize the plan' }) })
  emitScoped('b', 'subagent/start', { runId: 'r2', provider: 'spawn', id: 'sub2', local: true })
  emitScoped('b', 'subagent/start', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true })
  // Publication order differs from call order, and one child even settles before
  // its call returns. Only the result's child id identifies the right description.
  emitScoped('b', 'subagent/end', { runId: 'r2', provider: 'spawn', id: 'sub2', local: true, stopReason: 'completed', lastAssistantMessage: textBlock('a summary') })
  emitScoped('b', 'tools/result', { callId: 'call2', name: 'subagent_fork', arguments: { description: 'draft summary', prompt: 'summarize the plan' }, agent: agents.get('b') }, { isError: false, value: { kind: 'activation', subagentId: 'sub2' } })
  emitScoped('b', 'tools/result', { callId: 'call1', name: 'subagent', arguments: { description: 'deep review', prompt: 'review the plan' }, agent: agents.get('b') }, { isError: false, value: { kind: 'activation', subagentId: 'sub1' } })
  emit('b', 'tool/result', { callId: 'call1', message: { callId: 'call1', content: textBlock('started subagent sub1'), isError: false } })
  emit('b', 'tool/result', { callId: 'call2', message: { callId: 'call2', content: textBlock('started subagent sub2'), isError: false } })
  turns.end('b', 'subagents are on it')
  const works = await worksIn(first)
  assert.equal(Object.values(works).find(work => work.child === 'sub1').name, 'subagent deep review')
  assert.equal(Object.values(works).find(work => work.to === 'b').results.find(result => result.child === 'sub2').name, 'subagent draft summary')
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: textBlock('Background subagent sub2 finished.\nIts closing message:\na summary'), source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub2 finished.', senderSessionId: 'sub2' } })
  emit('b', 'assistant/message', assistantText('summary back, review still out'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await delay(50)
  assert.equal(callsOf(agents, 'a').length, 0)
  emitScoped('b', 'subagent/end', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true, stopReason: 'completed', lastAssistantMessage: textBlock('three findings') })
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', { content: textBlock('Background subagent sub1 finished.\nIts closing message:\nthree findings'), source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub1 finished.', senderSessionId: 'sub1' } })
  emit('b', 'assistant/message', assistantText('all back'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await settled(() => callsOf(agents, 'a').length === 1, waitOptions(t, 'Chief to receive settled work answer'))
  const answer = textOf(callsOf(agents, 'a')[0][1].content)
  assert.ok(answer.includes('subagent draft summary:\na summary'), `first child's own name: ${answer}`)
  assert.ok(answer.includes('subagent deep review:\nthree findings'), `second child's own name: ${answer}`)
})

// A child that finished can be sent more to do: DSH starts a fresh run on the
// same child id, with a new runId. Each run's result is its own, so the first
// one's is not lost to the second's.
test('a continued subagent hands up each run\'s own result', async (t) => {
  const { start } = bench(t)
  const first = await start(seed())
  const { agents, emit, emitScoped, tool } = first
  const turns = turnTaker(agents, emit)
  turns.userTurn('a', 'have Writer do it')
  await tool('delegate_work', { to: 'Writer', goal: 'carry out the plan' }, 'a')
  turns.end('a', 'asked Writer')
  turns.take('b')
  emit('b', 'tool/call', { callId: 'call1', name: 'subagent', arguments: JSON.stringify({ description: 'checks', prompt: 'check the plan' }) })
  emitScoped('b', 'subagent/start', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true })
  emitScoped('b', 'tools/result', { callId: 'call1', name: 'subagent', arguments: { description: 'checks', prompt: 'check the plan' }, agent: agents.get('b') }, { isError: false, value: { kind: 'activation', subagentId: 'sub1' } })
  emit('b', 'tool/result', { callId: 'call1', message: { callId: 'call1', content: textBlock('started subagent sub1'), isError: false } })
  turns.end('b', 'subagent is on it')
  // The first run settles and the Bot reads its notice, then sends the same
  // child more work: DSH opens a second run on the same child id.
  emitScoped('b', 'subagent/end', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true, stopReason: 'completed', lastAssistantMessage: textBlock('COST: 42') })
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: textBlock('Background subagent sub1 finished.\nIts closing message:\nCOST: 42'), source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub1 finished.', senderSessionId: 'sub1' } })
  emitScoped('b', 'subagent/start', { runId: 'r2', provider: 'spawn', id: 'sub1', local: true })
  emit('b', 'assistant/message', assistantText('sent it the schedule too'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  // The answer still waits while the second run is out.
  await delay(50)
  assert.equal(callsOf(agents, 'a').length, 0)
  emitScoped('b', 'subagent/end', { runId: 'r2', provider: 'spawn', id: 'sub1', local: true, stopReason: 'completed', lastAssistantMessage: textBlock('SCHEDULE: Monday') })
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', { content: textBlock('Background subagent sub1 finished.\nIts closing message:\nSCHEDULE: Monday'), source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub1 finished.', senderSessionId: 'sub1' } })
  emit('b', 'assistant/message', assistantText('all back'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await settled(() => callsOf(agents, 'a').length === 1, waitOptions(t, 'Chief to receive settled work answer'))
  const answer = textOf(callsOf(agents, 'a')[0][1].content)
  assert.ok(answer.includes('COST: 42'), `the first run's result goes up: ${answer}`)
  assert.ok(answer.includes('SCHEDULE: Monday'), `the second run's result goes up: ${answer}`)
  assert.ok(answer.indexOf('COST: 42') < answer.indexOf('SCHEDULE: Monday'), `in run order: ${answer}`)
})
