// Phase 1 of #4141: concurrency classification for DS Bot's read-only tools.
// Drives the real DSH ToolExecutionPipeline + executeToolBatch with the real DS Bot
// tool definitions, using promise gates instead of timing to prove overlap and barriers.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { projectToolSchema } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline, executeToolBatch } from '@deepseek-ai/dsh-tools/pipeline'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const SAFE_TOOLS = ['list_capabilities']
const CONDITIONAL_TOOLS = ['group_task', 'group_todo', 'group_goal']
const READ_ONLY_ACTIONS = {
  group_task: [{ action: 'show' }],
  group_todo: [{ group: 'Ops', action: 'list' }],
  group_goal: [{ action: 'show' }],
}

const seed = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
  },
  rooms: {
    r1: {
      id: 'r1',
      name: 'Ops',
      members: ['a', 'b'],
      mode: 'admin',
      admin: 'a',
      named: true,
      sessions: { a: 'ga', b: 'gb' },
      log: [],
      seq: 0,
      seen: {},
    },
  },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

async function start(t) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-concurrency-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed()))
  const ctx = fakeContext()
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session: { id: sessionId }, cancel() {}, followup() {}, steer() {} } }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home, browser: true, diagnosticsFile: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  await rt.load()
  // Let the startup recovery tasks settle so a read batch cannot race their writes.
  await new Promise(resolve => setTimeout(resolve, 50))
  const tool = (name) => {
    const def = rt.teamTools.find(entry => entry.name === name)
    assert.ok(def, `tool ${name} must be registered`)
    return def
  }
  return { home, ctx, rt, tool }
}

// A minimal DSH pipeline host: no policy hooks, no guards, no observers.
function makePipeline(rt, overrides = {}) {
  const byName = new Map(rt.teamTools.map(entry => [entry.name, entry]))
  for (const [name, def] of Object.entries(overrides)) {
    assert.ok(byName.has(name), `tool ${name} must be registered`)
    byName.set(name, def)
  }
  const ctx = {
    tools: {
      executable: name => byName.get(name),
      checkGuards: () => undefined,
    },
    waterfall: async (...args) => args.at(-1)(),
    events: { dispatch: () => [] },
    logger: { warn() {} },
    get: () => undefined,
  }
  return new ToolExecutionPipeline(ctx)
}

const call = (id, name, args = {}) => ({ type: 'tool-call', id, name, arguments: JSON.stringify(args) })

const runBatch = (pipeline, calls, agentId, maxParallelToolCalls = calls.length) => executeToolBatch({
  calls,
  agent: { id: agentId },
  maxParallelToolCalls,
  signal: new AbortController().signal,
}, pipeline)

const textOf = result => result.content.filter(block => block.type === 'text').map(block => block.text).join('\n')

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function latch(count) {
  let hits = 0
  let open
  const all = new Promise(resolve => { open = resolve })
  return {
    all,
    hit() { if (++hits === count) open() },
  }
}

// Wraps a real tool definition, keeping its classifier, schema and execute body,
// around a deterministic gate keyed by the DSH call id.
function gated(def, log, hold) {
  return {
    ...def,
    async execute(args, exec) {
      log.push(`enter:${exec.callId}`)
      const wait = hold?.(exec.callId)
      if (wait !== undefined) await wait
      try {
        return await def.execute(args, exec)
      } finally {
        log.push(`exit:${exec.callId}`)
      }
    },
  }
}

async function within(ms, promise, message) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

async function waitFor(predicate, message, ms = 2000) {
  const deadline = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(message)
    await new Promise(resolve => setTimeout(resolve, 1))
  }
}

test('two concurrency-safe reads overlap and still commit in model order', async (t) => {
  const env = await start(t)
  const log = []
  const entered = latch(2)
  const gates = { c1: deferred(), c2: deferred() }
  const hold = (id) => {
    const gate = gates[id]
    if (gate === undefined) return undefined
    entered.hit()
    return gate.promise
  }
  const pipeline = makePipeline(env.rt, {
    list_capabilities: gated(env.tool('list_capabilities'), log, hold),
  })
  const batch = runBatch(pipeline, [
    call('c1', 'list_capabilities'),
    call('c2', 'list_capabilities'),
  ], 'a', 2)
  await within(2000, entered.all, 'the second safe read did not start while the first was held')
  assert.deepEqual(log, ['enter:c1', 'enter:c2'])
  // Release the second call first: both are in flight and neither has finished.
  gates.c2.resolve()
  await waitFor(() => log.includes('exit:c2'), 'the released call did not finish')
  assert.equal(log.includes('exit:c1'), false, 'the still-held call must not have finished')
  gates.c1.resolve()
  const result = await within(2000, batch, 'the parallel batch did not settle')
  assert.deepEqual(result.results.map(entry => entry.callId), ['c1', 'c2'])
  assert.ok(result.results.every(entry => entry.result.isError === false))
  assert.equal(log.indexOf('enter:c2') < log.indexOf('exit:c1'), true, 'the second call entered before the first exited')
  assert.equal(result.concluded, false)
})

test('read_browser stays exclusive and runs serially', async (t) => {
  // read_browser is kept exclusive in Phase 1: waking a dormant Electron BotView tab
  // triggers network load, state persistence, view eviction, and concurrent read races;
  // hardening that path is deferred to a later phase.
  const env = await start(t)
  const readBrowser = env.tool('read_browser')
  assert.equal(readBrowser.isConcurrencySafe, undefined, 'read_browser must not be marked concurrency-safe')
  const channel = env.rt.browserChannel
  const open = { b: { url: 'https://example.com/', title: 'Example' } }
  const log = []
  const pipeline = makePipeline(env.rt, {
    read_browser: gated(readBrowser, log),
  })
  assert.equal(pipeline.executionMode({ name: 'read_browser', arguments: {} }).kind, 'exclusive')
  const firstPoll = channel.wait('window-1', open)
  const batch = runBatch(pipeline, [
    call('r1', 'read_browser', {}),
    call('r2', 'read_browser', { from: 0 }),
  ], 'gb', 2)
  const [first] = await within(2000, firstPoll, 'the first read_browser request never reached the window')
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(log, ['enter:r1'], 'the second read_browser call must wait until the first completes')
  const secondPoll = channel.wait('window-1', open)
  assert.equal(channel.result({ id: first.id, ok: true, page: { url: 'https://example.com/one', title: 'First', text: 'first page' } }), true)
  const [second] = await within(2000, secondPoll, 'the second read_browser request never started after the first finished')
  assert.notEqual(first.id, second.id)
  assert.deepEqual([first.botId, second.botId], ['b', 'b'])
  assert.equal(log.indexOf('exit:r1') < log.indexOf('enter:r2'), true, 'the first read_browser call must exit before the second enters')
  assert.equal(channel.result({ id: second.id, ok: true, page: { url: 'https://example.com/two', title: 'Second', text: 'second page' } }), true)
  const result = await within(2000, batch, 'the read_browser batch did not settle')
  assert.deepEqual(log, ['enter:r1', 'exit:r1', 'enter:r2', 'exit:r2'])
  assert.deepEqual(result.results.map(entry => entry.callId), ['r1', 'r2'])
  assert.ok(result.results.every(entry => entry.result.isError === false))
  const [r1, r2] = result.results.map(entry => textOf(entry.result))
  assert.match(r1, /Title: First/)
  assert.match(r1, /first page/)
  assert.doesNotMatch(r1, /Second|second page/)
  assert.match(r2, /Title: Second/)
  assert.match(r2, /second page/)
  assert.doesNotMatch(r2, /First|first page/)
})

test('a read/write batch forms an exclusive barrier around the write', async (t) => {
  const env = await start(t)
  const log = []
  const readsEntered = latch(2)
  const writeEntered = latch(1)
  const releaseReads = deferred()
  const releaseWrite = deferred()
  const hold = (id) => {
    if (id === 'c1' || id === 'c2') {
      readsEntered.hit()
      return releaseReads.promise
    }
    if (id === 'c3') {
      writeEntered.hit()
      return releaseWrite.promise
    }
    return undefined
  }
  const pipeline = makePipeline(env.rt, {
    list_capabilities: gated(env.tool('list_capabilities'), log, hold),
    group_todo: gated(env.tool('group_todo'), log, hold),
    group_goal: gated(env.tool('group_goal'), log, hold),
  })
  const batch = runBatch(pipeline, [
    call('c1', 'list_capabilities'),
    call('c2', 'group_todo', { group: 'Ops', action: 'list' }),
    call('c3', 'group_todo', { group: 'Ops', action: 'add', text: 'Write docs' }),
    call('c4', 'group_goal', { action: 'show' }),
  ], 'gb', 2)
  await within(2000, readsEntered.all, 'both safe reads did not start together')
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(log.some(line => line.startsWith('enter:c3')), false, 'the write must wait for both reads')
  assert.equal(log.some(line => line.startsWith('enter:c4')), false, 'the later read must wait for the write')
  releaseReads.resolve()
  await within(2000, writeEntered.all, 'the write never started after the reads finished')
  assert.equal(log.indexOf('exit:c1') < log.indexOf('enter:c3'), true, 'read c1 finished before the write started')
  assert.equal(log.indexOf('exit:c2') < log.indexOf('enter:c3'), true, 'read c2 finished before the write started')
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(log.some(line => line.startsWith('enter:c4')), false, 'the read after the write must wait for it')
  releaseWrite.resolve()
  const result = await within(2000, batch, 'the read/write batch did not settle')
  assert.deepEqual(result.results.map(entry => entry.callId), ['c1', 'c2', 'c3', 'c4'])
  assert.ok(result.results.every(entry => entry.result.isError === false))
  assert.equal(log.indexOf('exit:c3') < log.indexOf('enter:c4'), true, 'the write finished before the later read started')
  const todos = env.rt.roomOf('r1').todos ?? []
  assert.deepEqual(todos.map(item => item.text), ['Write docs'])
})

test('the three conditional tools run concurrently only for their read-only actions', async (t) => {
  const env = await start(t)
  const log = []
  const entered = latch(3)
  const release = deferred()
  const hold = () => {
    entered.hit()
    return release.promise
  }
  const pipeline = makePipeline(env.rt, {
    group_task: gated(env.tool('group_task'), log, hold),
    group_todo: gated(env.tool('group_todo'), log, hold),
    group_goal: gated(env.tool('group_goal'), log, hold),
  })
  const batch = runBatch(pipeline, [
    call('t1', 'group_task', { action: 'show' }),
    call('t2', 'group_todo', { group: 'Ops', action: 'list' }),
    call('t3', 'group_goal', { action: 'show' }),
  ], 'gb', 3)
  await within(2000, entered.all, 'the three conditional read actions did not overlap')
  assert.deepEqual(log.sort(), ['enter:t1', 'enter:t2', 'enter:t3'])
  release.resolve()
  const result = await within(2000, batch, 'the conditional read batch did not settle')
  assert.deepEqual(result.results.map(entry => entry.callId), ['t1', 't2', 't3'])
  assert.ok(result.results.every(entry => entry.result.isError === false))
})

test('conditional classifiers accept only the read-only actions and valid arguments', async (t) => {
  const env = await start(t)
  const pipeline = makePipeline(env.rt)
  const mode = (name, args) => pipeline.executionMode({ name, arguments: args }).kind
  for (const [name, actions] of Object.entries(READ_ONLY_ACTIONS)) {
    for (const args of actions) assert.equal(mode(name, args), 'parallel', `${name} ${JSON.stringify(args)}`)
  }
  for (const name of SAFE_TOOLS) assert.equal(mode(name, {}), 'parallel', name)
  // Non-read-only enum values stay exclusive, even with otherwise valid arguments.
  for (const action of ['open', 'update', 'complete', 'cancel']) {
    assert.equal(mode('group_task', { action }), 'exclusive', `group_task ${action}`)
  }
  for (const action of ['add', 'check', 'remove', 'clear']) {
    assert.equal(mode('group_todo', { group: 'Ops', action }), 'exclusive', `group_todo ${action}`)
  }
  for (const action of ['draft', 'start', 'revise', 'task', 'pass', 'rework', 'complete', 'pause', 'resume', 'stop']) {
    assert.equal(mode('group_goal', { action }), 'exclusive', `group_goal ${action}`)
  }
  // Unknown enum values, missing required fields and invalid types are exclusive.
  for (const [name, args] of [
    ['group_task', { action: 'bogus' }],
    ['group_task', {}],
    ['group_todo', { group: 'Ops', action: 'bogus' }],
    ['group_todo', { action: 'list' }],
    ['group_todo', { group: 'Ops' }],
    ['group_goal', { action: 'bogus' }],
    ['group_goal', {}],
  ]) {
    assert.equal(mode(name, args), 'exclusive', `${name} ${JSON.stringify(args)}`)
  }
  // read_browser stays exclusive in Phase 1: reviving a dormant Electron BotView tab
  // causes network load, state persistence, view eviction, and concurrent read races.
  assert.equal(mode('read_browser', {}), 'exclusive')
  assert.equal(mode('read_browser', { from: 0 }), 'exclusive')
  assert.equal(mode('read_browser', { from: 'not-an-integer' }), 'exclusive')
  // list_bots was withdrawn: loading the team or reading status can open the
  // coordination database and stop stale invites on cold start or a new lease.
  assert.equal(mode('list_bots', {}), 'exclusive')
})

test('ask_user stays an exclusive, turn-concluding barrier', async (t) => {
  const env = await start(t)
  const log = []
  const firstEntered = latch(1)
  const lastEntered = latch(1)
  const releaseFirst = deferred()
  const releaseLast = deferred()
  const hold = (id) => {
    if (id === 'a1') {
      firstEntered.hit()
      return releaseFirst.promise
    }
    if (id === 'a3') {
      lastEntered.hit()
      return releaseLast.promise
    }
    return undefined
  }
  const pipeline = makePipeline(env.rt, {
    list_capabilities: gated(env.tool('list_capabilities'), log, hold),
    ask_user: gated(env.tool('ask_user'), log),
  })
  const batch = runBatch(pipeline, [
    call('a1', 'list_capabilities'),
    call('a2', 'ask_user', { question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] }),
    call('a3', 'list_capabilities'),
  ], 'a', 2)
  await within(2000, firstEntered.all, 'the first read did not start')
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(log.some(line => line.startsWith('enter:a2')), false, 'ask_user must wait for the read before it')
  releaseFirst.resolve()
  await within(2000, lastEntered.all, 'the last read did not start after ask_user')
  assert.equal(log.indexOf('exit:a1') < log.indexOf('enter:a2'), true, 'the first read finished before ask_user')
  assert.equal(log.indexOf('enter:a2') < log.indexOf('exit:a2'), true)
  assert.equal(log.indexOf('exit:a2') < log.indexOf('enter:a3'), true, 'ask_user finished before the next read')
  releaseLast.resolve()
  const result = await within(2000, batch, 'the ask_user batch did not settle')
  assert.deepEqual(result.results.map(entry => entry.callId), ['a1', 'a2', 'a3'])
  assert.ok(result.results.every(entry => entry.result.isError === false))
  assert.equal(result.concluded, true)
  const asked = result.results.find(entry => entry.callId === 'a2')
  assert.match(textOf(asked.result), /card is on screen/)
})

test('safe reads leave state untouched and model schemas hide the classifier', async (t) => {
  const env = await start(t)
  const pipeline = makePipeline(env.rt)
  const result = await runBatch(pipeline, [
    call('s1', 'list_capabilities'),
    call('s2', 'group_task', { action: 'show' }),
    call('s3', 'group_todo', { group: 'Ops', action: 'list' }),
    call('s4', 'group_goal', { action: 'show' }),
  ], 'gb', 4)
  assert.deepEqual(result.results.map(entry => entry.callId), ['s1', 's2', 's3', 's4'])
  assert.ok(result.results.every(entry => entry.result.isError === false))
  assert.match(textOf(result.results[1].result), /Tasks in "Ops": none open\./)
  const room = env.rt.roomOf('r1')
  assert.equal(Object.hasOwn(room, 'tasks'), false, 'group_task(show) must not create room.tasks')
  assert.equal(Object.hasOwn(room, 'todos'), false, 'group_todo(list) must not create room.todos')
  assert.equal(existsSync(join(env.home, 'coordination.sqlite')), false, 'safe reads must not create the coordination database')

  // Save counter around one more read-only batch: no state write is triggered.
  const originalSave = env.rt.save
  let saves = 0
  env.rt.save = (...args) => {
    saves += 1
    return originalSave(...args)
  }
  try {
    await runBatch(pipeline, [
      call('s5', 'group_task', { action: 'show' }),
      call('s6', 'group_todo', { group: 'Ops', action: 'list' }),
    ], 'gb', 2)
  } finally {
    env.rt.save = originalSave
  }
  assert.equal(saves, 0, 'safe reads must not call rt.save()')

  for (const name of [...SAFE_TOOLS, ...CONDITIONAL_TOOLS]) {
    const schema = projectToolSchema(env.tool(name))
    assert.deepEqual(Object.keys(schema).sort(), ['description', 'name', 'parameters'], `${name} schema fields`)
    assert.doesNotMatch(JSON.stringify(schema), /concurrenc/i, `${name} schema must not expose the classifier`)
  }
})

test('only the four verified tools carry a classifier; all other tools stay exclusive', async (t) => {
  const env = await start(t)
  const pipeline = makePipeline(env.rt)
  const classified = new Set([...SAFE_TOOLS, ...CONDITIONAL_TOOLS])
  for (const tool of env.rt.teamTools) {
    if (classified.has(tool.name)) assert.equal(typeof tool.isConcurrencySafe, 'function', `${tool.name} must be classified`)
    else assert.equal(tool.isConcurrencySafe, undefined, `${tool.name} must keep the default exclusive mode`)
  }
  const excluded = [
    ['read_browser', {}],
    ['read_browser', { from: 0 }],
    ['list_bots', {}],
    ['list_bot_models', {}],
    ['bot_recall', {}],
    ['bot_remember', { text: 'x' }],
    ['read_own_chat', {}],
    ['read_group_chat', {}],
    ['list_secrets', {}],
    ['list_connectors', {}],
    ['open_canvas', { path: 'a.html' }],
    ['open_reader', { path: 'a.md' }],
    ['delegate_work', { to: 'Writer', goal: 'Do it' }],
    ['note_bot', { to: 'Writer', note: 'fyi' }],
    ['post_to_group', { group: 'Ops', message: 'hi' }],
    ['schedule_script', { action: 'list' }],
    ['group_relay', {}],
    ['ask_user', { question: 'Q', options: [{ label: 'A' }] }],
  ]
  for (const [name, args] of excluded) {
    assert.equal(pipeline.executionMode({ name, arguments: args }).kind, 'exclusive', name)
  }
})
