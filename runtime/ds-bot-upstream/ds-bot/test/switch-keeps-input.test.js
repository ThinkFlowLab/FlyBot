import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

let rt

// #280: a switch that fails while the plugin is being unloaded must not lose the input
// it carried — a turn's claimed messages and whatever the old part held. The old
// part's durable inbox keeps them (the fake persists it across starts), a switch is
// marked in state.switching until its input is handed on, a retry does not double,
// and the restart pass hands marked input on or wakes the part that kept it.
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

// The error every ctx service lookup gives once the plugin's fiber is disposed.
const INACTIVE = 'cannot get required service "sessions" in inactive context'

// `fail.create`/`fail.resolve`/`fail.flush`: true fails with the inactive-context
// error; an Error value fails with it, so an ordinary error is testable too.
async function start({ fail = {}, services = {}, home: reuse, state: seed = TEAM, modelInfo = {}, onFollowup } = {}) {
  const root = reuse === undefined
    ? realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-switch-')))
    : join(reuse, '..', '..')
  const home = reuse ?? join(root, 'dsh', 'bot')
  const team = join(home, 'workspace')
  const project = join(root, 'project')
  for (const dir of [team, project]) mkdirSync(dir, { recursive: true })
  if (reuse === undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(seed))

  // The real inbox is durable; the fake keeps it in a file so a "restart" sees it.
  const inboxPath = join(home, 'fake-inbox.json')
  const inboxSeed = () => {
    try { return JSON.parse(readFileSync(inboxPath, 'utf8')) } catch { return {} }
  }
  const saved = inboxSeed()
  const persist = (agents) => {
    const all = { ...saved }
    for (const [id, agent] of agents) all[id] = { nextStep: agent.inbox.nextStep, nextTurn: agent.inbox.nextTurn }
    writeFileSync(inboxPath, JSON.stringify(all))
  }

  const ctx = fakeContext({ services })
  const warnings = []
  const infos = []
  ctx.logger = {
    warn: (...args) => warnings.push(args.map(String).join(' ')),
    info: (...args) => infos.push(args.map(String).join(' ')),
  }
  const errorOf = value => (value instanceof Error ? value : new Error(INACTIVE))
  let flushes = 0
  const created = []
  const resolved = []
  const archived = []
  const cwds = new Map()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const nextStep = [...saved[sessionId]?.nextStep ?? []]
      const nextTurn = [...saved[sessionId]?.nextTurn ?? []]
      agents.set(sessionId, {
        id: sessionId,
        session: { id: sessionId, seq: 0, header: { cwd: cwds.get(sessionId) ?? team }, requestHeader: () => undefined, deriveMessages: () => [] },
        ctx: { tools: { register: () => () => {} } },
        calls,
        status: 'idle',
        followup(message) {
          onFollowup?.(sessionId, message)
          calls.push(['followup', message])
        },
        steer(message) { calls.push(['steer', message]) },
        inject(message) { calls.push(['inject', message]) },
        send(message, target, wakeup) {
          ;(target === 'next-turn' ? nextTurn : nextStep).push(message)
          calls.push(['send', message, target, wakeup])
          persist(agents)
        },
        cancel() {},
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: {
          nextStep,
          nextTurn,
          prepend(target, message) { ;(target === 'next-turn' ? nextTurn : nextStep).unshift(message); persist(agents) },
          append(target, message) { ;(target === 'next-turn' ? nextTurn : nextStep).push(message); persist(agents) },
          remove(id) {
            for (const list of [nextStep, nextTurn]) {
              const at = list.findIndex(message => message.id === id)
              if (at !== -1) { list.splice(at, 1); persist(agents); return true }
            }
            return false
          },
        },
      })
    }
    return agents.get(sessionId)
  }
  const workspaces = new Map([['w1', { id: 'w1', path: team }]])
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => modelInfo },
    workspaceRegistry: {
      get: id => workspaces.get(id),
      list: () => [...workspaces.values()],
      resolveByPath: async path => [...workspaces.values()].find(w => w.path === path),
      create: async path => {
        const workspace = { id: 'w-new', path }
        workspaces.set(workspace.id, workspace)
        return workspace
      },
      archiveSession: async (sessionId, options) => { archived.push([sessionId, options]) },
    },
    sessionController: {
      create: async (options) => {
        if (fail.create) throw errorOf(fail.create)
        const sessionId = `s${created.length + 1}`
        created.push(options)
        cwds.set(sessionId, options.cwd ?? ctx.workspaceRegistry.get(options.workspaceId)?.path ?? team)
        return { sessionId }
      },
      resolveAgent: async (sessionId) => {
        if (fail.resolve?.has(sessionId)) throw errorOf(fail.resolve)
        resolved.push(sessionId)
        return { agent: agentOf(sessionId) }
      },
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: {
      // A number fails that call; true fails them all, so a test can break the flush
      // of the handed-on input without breaking the fresh part's own write before it.
      flush: async () => {
        flushes += 1
        if (fail.flush === true || fail.flush instanceof Error || fail.flush === flushes) throw errorOf(fail.flush)
      },
    },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  rt = createRuntime(ctx, { home })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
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
  const stop = async ({ keep = false } = {}) => {
    await ctx.dispose()
    if (!keep) rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
  await tool('list_bots', {}, 'a')
  return { ctx, rt, root, home, team, project, created, resolved, archived, agentOf, call, tool, preStep, emit, state, warnings, infos, fail, stop }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20))
const until = async (check, ms = 3000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('until: the condition did not hold')
    await settle()
  }
}

const text = message => message.content.map(block => block.text ?? '').join('\n')
const inboxTexts = agent => [...agent.inbox.nextStep, ...agent.inbox.nextTurn].map(text)
const PAUSE = 'DS Bot paused your turn for a context check. Go on with it now from where you stopped.'
const said = (id, body, exchangeId) => ({ id, role: 'user', content: [{ type: 'text', text: body }], source: { kind: 'user', ...(exchangeId ? { exchangeId } : {}) } })
// A folder outside the team workspace asks for approval once; then the move is allowed.
const services = {
  sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
  approval: { request: async () => 'allowed-once' },
}

// Writer's own chat gets a working folder while it is mid-turn; its next step starts
// the switch and carries that step's input along.
const moveWriter = async (host, input, step = 2) => {
  host.agentOf('b').status = 'running'
  assert.equal((await host.tool('update_bot', { work_dir: host.project }, 'b')).includes('From your next step on'), true)
  assert.deepEqual(await host.preStep('b', input, step), { kind: 'reject' })
}

// The scheduler delivers an ask to Writer. If the part changes before its first
// step, the successor can finish answering even before the switch has flushed.
async function checkLaterResult(t, { prepare, rejectOnce = false, midTurn = false, meter } = {}) {
  let ask
  const host = await start({
    services: { ...services, tokenMeter: meter },
    onFollowup(sid, message) {
      if (sid === 'b' || !ask || message.source.idempotencyKey !== ask.source.idempotencyKey) return
      if (rejectOnce) throw new Error('successor refused the ask')
      emit(sid, 'turn/start', { turn: 1 })
      answer(sid, message)
    },
  })
  t.after(host.stop)
  const { rt, agentOf, emit } = host
  const db = rt.coordDb
  const { work } = db.ensureForegroundWork({ botId: 'b', sessionId: 'b' })
  const receive = (kind, role, renderedText) => db.receiveMessage({
    workId: work.workId, kind, wake: true, payload: { role, renderedText },
  })
  const end = sid => emit(sid, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  const answer = (sid, message) => {
    emit(sid, 'user/message', { content: message.content, source: message.source })
    end(sid)
  }
  const old = agentOf('b')
  if (prepare && !midTurn) await prepare(host)
  receive('ask', 'ask_back', 'A question from Chief')
  await rt.kickScheduler()
  ask = old.calls.find(([, m]) => m.source?.coordWorkId === work.workId)[1]
  emit('b', 'turn/start', { turn: 1 })
  let current = old
  if (prepare) {
    if (midTurn) {
      emit('b', 'user/message', { content: ask.content, source: ask.source })
      await prepare(host)
      assert.deepEqual(await host.preStep('b', [], 2), { kind: 'reject' })
    } else {
      assert.deepEqual(await host.preStep('b', [ask]), { kind: 'enter', messages: [] })
    }
    end('b')
    if (rejectOnce) {
      await until(() => host.warnings.some(line => line.includes('successor refused the ask')))
      assert.deepEqual(old.inbox.nextTurn, [ask])
      assert.equal(db.getWork(work.workId).activeDeliveryKey, ask.source.idempotencyKey)
      rejectOnce = false
      // Another delivery can use the successor after rejection. A retry must
      // retain the original until that delivery has finished.
      const successor = agentOf(rt.chatOf('b'))
      const { work: other } = db.ensureForegroundWork({ botId: 'a', sessionId: 'a' })
      db.receiveMessage({ workId: other.workId, kind: 'ask', wake: true, payload: {
        renderedText: 'Another pending ask', sessionId: successor.id,
      } })
      await rt.kickScheduler()
      const otherAsk = successor.calls.find(([, m]) => m.source?.coordWorkId === other.workId)[1]
      await rt.heldBack()
      assert.deepEqual(old.inbox.nextTurn, [ask])
      assert.equal(successor.calls.some(([, m]) => m.source?.coordWorkId === work.workId), false)
      emit(successor.id, 'turn/start', { turn: 1 })
      answer(successor.id, otherAsk)
      assert.equal(db.getWork(other.workId).status, 'idle')
      await host.rt.heldBack()
    }
    await until(() => host.archived.some(([id]) => id === 'b'))
    current = agentOf(rt.chatOf('b'))
    assert.equal(current.calls.filter(([, m]) => m.source?.idempotencyKey === ask.source.idempotencyKey).length, 1)
    assert.deepEqual(old.inbox.nextTurn, [])
  } else {
    assert.equal(await host.preStep('b', [ask]), 'next')
    answer('b', ask)
  }
  receive('result', 'reply', 'The finished result')
  await rt.kickScheduler()
  const results = () => current.calls.filter(([, m]) => text(m).includes('The finished result'))
  await until(() => results().length > 0)
  assert.equal(results().length, 1)
  assert.equal(db.getWork(work.workId).sessionId, current.id)
}

const moveWorkspace = async host => {
  assert.deepEqual((await host.call('team-workspace', { path: host.project })).value, { team: host.project })
}

test('a foreground chat receives a later result in the same part', t => checkLaterResult(t))
test('a foreground chat receives a later result after the workspace changes', t =>
  checkLaterResult(t, { prepare: moveWorkspace }))
test('a foreground chat receives a later result when a handoff resumes the ask mid-turn', t =>
  checkLaterResult(t, { prepare: moveWorkspace, midTurn: true }))
test('a foreground chat receives a later result after retrying a rejected transfer', t =>
  checkLaterResult(t, { prepare: moveWorkspace, rejectOnce: true }))
test('a foreground chat receives a later result after its Bot folder changes', t =>
  checkLaterResult(t, { prepare: async host => {
    host.agentOf('b').status = 'running'
    await host.tool('update_bot', { work_dir: host.project }, 'b')
    host.agentOf('b').status = 'idle'
  } }))
test('a foreground chat receives a later result after its engine changes', t =>
  checkLaterResult(t, { prepare: host => {
    host.rt.botOf('b').model = 'deepseek/flash'
    host.agentOf('b').session.requestHeader = () => ({ config: { provider: 'local-codex-cli', model: 'default' } })
  } }))
test('a foreground chat receives a later result after its context fills', t =>
  checkLaterResult(t, {
    meter: { measure: () => ({ totalTokens: 100_000 }) },
    prepare: host => {
      host.agentOf('b').session.requestHeader = () => ({ config: { provider: 'deepseek', model: 'flash' } })
      host.ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 100_000 } })
    },
  }))

for (const committed of [false, true]) {
  test(`a card reply continues once in a new part after ${committed ? 'commit' : 'enqueue'}`, async t => {
    const host = await start({ services: { sessions: { get: id => host.agentOf(id).session } } })
    t.after(host.stop)
    const { rt, agentOf, emit } = host
    const { childWork } = rt.createCall({
      callerBotId: 'a', calleeBotId: 'b', sessionId: 'b', title: 'Continue with the chosen answer',
    })
    const { workId } = childWork
    const key = 'coord-direct:card-answer'
    const result = await rt.sendDirectContinuation({
      sessionId: 'b', workId, idempotencyKey: key,
      source: { kind: 'user-question-reply' }, content: [{ type: 'text', text: 'Use the second option' }],
    })
    assert.equal(result.sent, true)
    const reply = agentOf('b').calls.find(([, m]) => m.source.idempotencyKey === key)[1]
    const enter = async (sid, message) => {
      const payload = { agent: agentOf(sid), step: 1, messages: [message], signal: AbortSignal.timeout(3000) }
      const listeners = host.ctx.listeners.get('agent/pre-step')
      const run = listeners.reduceRight((next, listener) => () => listener(payload, next),
        () => ({ kind: 'enter', messages: [message] }))
      return (await run()).messages.filter(m => m.source?.idempotencyKey === key)
    }
    emit('b', 'turn/start', { turn: 1 })
    if (committed) {
      assert.deepEqual(await enter('b', reply), [reply])
      emit('b', 'user/message', reply)
      await until(() => !rt.coordDb.getWork(workId).meta.pendingDirectContinuations?.length)
    }
    await moveWorkspace(host)
    await host.preStep('b', committed ? [] : [reply], committed ? 2 : 1)
    emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    await until(() => host.archived.some(([id]) => id === 'b'))
    const sid = rt.chatOf('b')
    const copies = agentOf(sid).calls.filter(([, m]) => m.source.idempotencyKey === key)
    assert.equal(copies.length, 1)
    const moved = copies[0][1]
    emit(sid, 'turn/start', { turn: 1 })
    assert.equal((await enter(sid, moved)).length, 1, 'successor admits the transferred card')
    emit(sid, 'user/message', moved)
    await until(() => !rt.coordDb.getWork(workId).meta.pendingDirectContinuations?.length)
    assert.equal((await enter(sid, moved)).length, 0, 'successor drops a committed duplicate')
    emit(sid, 'assistant/message', { message: { content: [{ type: 'text', text: 'Finished the second option' }] } })
    emit(sid, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    await until(() => rt.coordDb.getWork(workId).status === 'done')
    await rt.kickScheduler()
    assert.equal(agentOf('a').calls.filter(([, m]) => text(m).includes('Finished the second option')).length, 1)
  })
}

test('a partially forwarded batch runs once across a second part switch', async t => {
  const host = await start()
  t.after(host.stop)
  const { rt, agentOf, emit } = host
  const nextPart = async sid => {
    const reply = await host.call('new-part', { botId: 'b', sessionId: sid, manual: true, clean: true })
    assert.equal(reply.ok, true, JSON.stringify(reply))
    await until(() => host.archived.some(([id]) => id === sid))
    return rt.chatOf('b')
  }
  const middle = await nextPart('b')
  const a = said('a-late', 'First late input')
  const b = said('b-late', 'Second late input')
  const executions = []
  const finish = (sid, message, turn) => {
    emit(sid, 'turn/start', { turn })
    emit(sid, 'user/message', message)
    emit(sid, 'turn/end', { turn, reason: { kind: 'completed' } })
    executions.push([sid, message.source.transferId])
  }
  agentOf(middle).followup = message => {
    if (message.source.transferId === b.id) throw new Error('second input refused')
    finish(middle, message, 1)
  }
  await host.preStep('b', [a, b])
  assert.deepEqual(executions, [[middle, a.id]])
  assert.ok(host.state().switching.b)
  const last = await nextPart(middle)
  agentOf(last).followup = message => finish(last, message, executions.length + 1)
  await rt.heldBack()
  assert.deepEqual(executions, [[middle, a.id], [last, b.id]])
  assert.deepEqual(agentOf('b').inbox.nextTurn, [])
})

test('restoring inputs sharing an exchange keeps distinct transfers in order', async t => {
  const host = await start()
  t.after(host.stop)
  const moved = await host.call('new-part', { botId: 'b', sessionId: 'b', manual: true, clean: true })
  assert.equal(moved.ok, true)
  await until(() => host.archived.some(([id]) => id === 'b'))
  host.agentOf(host.rt.chatOf('b')).followup = () => { throw new Error('target refused input') }
  const first = said('m1', 'Original request', 'shared-exchange')
  const second = said('m2', 'Resume note', 'shared-exchange')
  first.source.transferId = 'request'
  second.source.transferId = 'resume'
  await host.preStep('b', [first, second])
  const parked = host.agentOf('b').inbox.nextTurn
  assert.deepEqual(parked.map(m => m.id), ['m1', 'm2'])
  await host.preStep('b', [{ ...first, id: 'retry' }])
  assert.deepEqual(parked.map(m => m.id), ['m1', 'm2'])
  const legacy = said('old', 'Legacy input', 'legacy-exchange')
  await host.preStep('b', [legacy])
  await host.preStep('b', [{ ...legacy, id: 'old-copy' }])
  assert.deepEqual(parked.map(m => m.id), ['old', 'm1', 'm2'])
})

for (const failure of ['successor refusal', 'disk full', 'plugin unload']) {
  test(`late input on an earlier part survives ${failure} and reaches the successor once`, async t => {
    const host = await start()
    t.after(host.stop)
    await moveWorkspace(host)
    await host.preStep('b', [said('first', 'start the move')])
    await until(() => host.archived.some(([id]) => id === 'b') && !host.state().switching?.b)

    const old = host.agentOf('b')
    const successor = host.agentOf(host.rt.chatOf('b'))
    const late = said('late', 'arrived after the switch')
    let refuse = failure === 'successor refusal'
    const followup = successor.followup.bind(successor)
    successor.followup = message => {
      if (refuse) throw new Error('successor refused the input')
      successor.inbox.append('next-turn', message)
      followup(message)
    }
    if (failure === 'disk full') host.fail.flush = new Error('disk full')
    if (failure === 'plugin unload') host.fail.flush = true
    const save = host.rt.save
    const saveSpy = t.mock.method(host.rt, 'save', () => {
      if (failure === 'plugin unload') throw new Error(INACTIVE)
      return save()
    })
    const warnSpy = failure === 'plugin unload'
      ? t.mock.method(host.rt, 'warn', () => { throw new Error(INACTIVE) })
      : undefined

    assert.deepEqual(await host.preStep('b', [late]), { kind: 'enter', messages: [] })
    assert.deepEqual(old.inbox.nextTurn, [late])
    assert.ok(host.rt.state.switching.b)
    assert.ok(saveSpy.mock.callCount() > 0)
    if (warnSpy) assert.equal(warnSpy.mock.callCount(), 0)
    const deliveries = () => successor.calls.filter(([kind, message]) => kind === 'followup' && text(message) === text(late))
    assert.equal(deliveries().length, refuse ? 0 : 1)

    refuse = false
    host.fail.flush = false
    t.mock.restoreAll()
    await host.rt.heldBack()
    assert.deepEqual(old.inbox.nextTurn, [])
    assert.equal(host.state().switching.b, undefined)
    assert.equal(deliveries().length, 1)
  })
}

test('a move that fails while the plugin unloads hands its input back to the part it left', async (t) => {
  // Flush 1 checkpoints the parked input on the old part, flush 2 writes the fresh
  // part's handoff, and flush 3 moves the input.
  const fail = { flush: 3 }
  const host = await start({ fail, services })
  t.after(host.stop)
  host.agentOf('b').inbox.nextTurn.push(said('h1', 'waiting input', 'e-held'))
  await moveWriter(host, [said('m1', 'Now build it', 'e-carry'), said('m2', 'and this too', 'e-carry2')])

  // The fresh part took over, then moving the input failed while unloaded.
  await until(() => host.infos.some(line => line.includes('plugin unloaded')))
  assert.equal(host.state().bots.b.sessionId, 's1')
  // The part stays marked until the restart pass hands the input on.
  assert.deepEqual(Object.keys(host.state().switching), ['b'])
  assert.equal(host.state().switching.b.botId, 'b')
  assert.equal(typeof host.state().switching.b.since, 'number')

  // carry went back in order at the front of next-turn; the held message stayed put.
  assert.deepEqual(inboxTexts(host.agentOf('b')), ['Now build it', 'and this too', 'waiting input'])
  assert.equal(host.warnings.length, 0)
  assert.ok(host.infos.some(line => line.includes('input kept in part')))
})

test('a move that never started keeps carry and one pause note in the inbox; a retry adds none', async (t) => {
  const fail = { create: true, flush: true }
  const host = await start({ fail, services })
  t.after(host.stop)
  await moveWriter(host, [said('m1', 'keep me', 'e1')])
  await until(() => host.infos.some(line => line.includes('plugin unloaded')))
  assert.equal(host.warnings.length, 0)
  assert.deepEqual(inboxTexts(host.agentOf('b')), [PAUSE, 'keep me'])
  // The part stayed put and kept its input, so it stays marked.
  assert.deepEqual(Object.keys(host.state().switching), ['b'])
  assert.equal(host.state().switching.b.botId, 'b')
  assert.equal(typeof host.state().switching.b.since, 'number')

  // A retry that also fails neither loses nor doubles the note; a folder move waits
  // out its retry cooldown, so the retry comes in as an overflow switch.
  const retry = () => Promise.all((host.ctx.listeners.get('agent/request-error') ?? [])
    .map(listener => listener({ agent: host.agentOf('b'), failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal: AbortSignal.timeout(60_000) }, async () => undefined)))
  await retry()
  await until(() => host.infos.filter(line => line.includes('plugin unloaded')).length >= 2)
  assert.deepEqual(inboxTexts(host.agentOf('b')), [PAUSE, 'keep me'])
  assert.deepEqual(Object.keys(host.state().switching), ['b'])
  assert.equal(host.state().switching.b.botId, 'b')
  assert.equal(typeof host.state().switching.b.since, 'number')

  // With the plugin live again the same input moves on — the note still only once.
  fail.create = false
  fail.flush = false
  await retry()
  await until(() => host.state().bots.b.sessionId === 's1' && host.state().switching?.b === undefined)
  const forwarded = host.agentOf('s1').calls.filter(([kind]) => kind === 'followup' || kind === 'inject').map(([, message]) => text(message))
  assert.equal(forwarded.filter(line => line === PAUSE).length, 1)
  assert.equal(forwarded.filter(line => line === 'keep me').length, 1)
  assert.deepEqual(inboxTexts(host.agentOf('b')), [])
  // The move finished and nothing stayed behind, so the mark is gone.
  assert.deepEqual(host.state().switching, {})
})

test('an ordinary failure during the move is still a warning, not the unload note', async (t) => {
  const fail = { create: new Error('disk full'), flush: new Error('disk full') }
  const host = await start({ fail, services })
  t.after(host.stop)
  await moveWriter(host, [said('m1', 'keep me', 'e1')])
  await until(() => host.warnings.some(line => line.includes('did not move on to a fresh part')))
  await until(() => host.warnings.some(line => line.includes('was not handed on')))
  assert.equal(host.infos.filter(line => line.includes('plugin unloaded')).length, 0)
  // The input is back in the part's inbox even for an ordinary failure.
  assert.deepEqual(inboxTexts(host.agentOf('b')), [PAUSE, 'keep me'])
})

test('an ordinary failure in the move that never started wakes the part at once', async (t) => {
  const fail = { create: new Error('disk full'), flush: new Error('disk full') }
  const host = await start({ fail, services })
  t.after(host.stop)
  await moveWriter(host, [said('m1', 'keep me', 'e1')])
  await until(() => host.warnings.some(line => line.includes('was not handed on')))
  const sends = host.agentOf('b').calls.filter(([kind]) => kind === 'send')
  // One wake on the first message, in the order the inbox kept them.
  assert.deepEqual(sends.map(([, message, target, wakeup]) => [text(message), target, wakeup]), [
    [PAUSE, 'next-turn', true],
    ['keep me', 'next-turn', false],
  ])
  assert.deepEqual(inboxTexts(host.agentOf('b')), [PAUSE, 'keep me'])
  // An unload instead would not wake it: no send calls at all.
  const failOff = { create: true, flush: true }
  const silent = await start({ fail: failOff, services })
  t.after(silent.stop)
  await moveWriter(silent, [said('m1', 'keep me', 'e1')])
  await until(() => silent.infos.some(line => line.includes('plugin unloaded')))
  assert.equal(silent.agentOf('b').calls.filter(([kind]) => kind === 'send').length, 0)
})

test('a marked earlier part hands its kept input on after a restart, once, and is archived', async (t) => {
  const fail = { flush: 3 }
  const host = await start({ fail, services })
  host.agentOf('b').inbox.nextTurn.push(said('h1', 'waiting input', 'e-held'))
  await moveWriter(host, [said('m1', 'Now build it', 'e-carry')])
  await until(() => host.infos.some(line => line.includes('plugin unloaded')))
  assert.equal(host.state().bots.b.sessionId, 's1')
  assert.deepEqual(Object.keys(host.state().switching), ['b'])
  assert.equal(host.state().switching.b.botId, 'b')
  assert.equal(typeof host.state().switching.b.since, 'number')
  await host.stop({ keep: true })

  // The restart: the kept input sits in the earlier part's (durable fake) inbox; a
  // copy of one message already reached the fresh part before the unload.
  const second = await start({ home: host.home, services })
  t.after(second.stop)
  second.agentOf('s1').inbox.nextTurn.push(said('m1-copy', 'Now build it', 'e-carry'))
  await second.rt.heldBack()

  const delivered = second.agentOf('s1').calls
    .filter(([kind, message]) => (kind === 'followup' || kind === 'inject') && message.source?.role !== 'handoff')
    .map(([, message]) => message.source?.exchangeId)
  assert.equal(delivered.filter(id => id === 'e-carry').length, 0) // already pending — not sent twice
  assert.equal(delivered.filter(id => id === 'e-held').length, 1)
  assert.deepEqual(inboxTexts(second.agentOf('b')), [])
  assert.deepEqual(second.archived, [['b', { stopActivity: true }]])
  assert.deepEqual(second.state().switching, {})
})

test('a refused Bot delivery executes and settles once after restart', async t => {
  let host = await start({ onFollowup(sid, message) {
    if (sid !== 'b' && message.source?.coordWorkId === 'fg:b') throw new Error('new part refused delivery')
  } })
  t.after(() => host.stop())
  const db = host.rt.coordDb
  const { work: { workId } } = db.ensureForegroundWork({ botId: 'b', sessionId: 'b' })
  db.receiveMessage({ workId, kind: 'ask', wake: true, payload: { role: 'ask_back', renderedText: 'Ask once' } })
  await host.rt.kickScheduler()
  const original = host.agentOf('b').calls.find(([, m]) => m.source.coordWorkId === workId)[1]
  await moveWorkspace(host)
  host.emit('b', 'turn/start', { turn: 1 })
  await host.preStep('b', [original])
  host.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await until(() => host.state().switching.b && host.agentOf('b').inbox.nextTurn.length === 1
    && host.warnings.some(w => w.includes('new part refused delivery')))
  assert.deepEqual(host.agentOf('b').inbox.nextTurn, [original])
  assert.equal(db.getWork(workId).status, 'running')
  const sid = host.rt.chatOf('b')
  const home = host.home
  await host.stop({ keep: true })

  const queued = []
  const events = []
  host = await start({ home, services: { sessionQuery: {
    observeSession: async id => ({ events: id === sid ? events : [], inheritedEventCount: 0 }),
  } }, onFollowup(id, message) {
    if (id === sid && message.source?.coordWorkId === workId) queued.push(message)
  } })
  const executions = []
  let settlements = 0
  const finishQueued = () => {
    for (const message of queued.splice(0)) {
      const turn = executions.length + 1
      const before = host.rt.coordDb.getWork(workId).status
      for (const [type, data] of [
        ['turn/start', { turn }], ['user/message', message],
        ['turn/end', { turn, reason: { kind: 'completed' } }],
      ]) {
        events.push({ seq: events.length + 1, type, data })
        host.emit(sid, type, data)
      }
      executions.push(message.source.idempotencyKey)
      if (before === 'running' && host.rt.coordDb.getWork(workId).status === 'idle') settlements++
    }
  }
  await host.rt.adoptLiveWork()
  await host.rt.kickScheduler()
  finishQueued()
  await host.rt.heldBack()
  finishQueued()
  assert.deepEqual(executions, [original.source.idempotencyKey])
  assert.equal(settlements, 1)
  assert.equal(host.rt.coordDb.getWork(workId).status, 'idle')
  assert.deepEqual(host.agentOf('b').inbox.nextTurn, [])
})

test('a marked part that stayed current is woken for its kept input, once, in order', async (t) => {
  const fail = { create: true, flush: true }
  const host = await start({ fail, services })
  await moveWriter(host, [said('m1', 'keep me', 'e1'), said('m2', 'and me', 'e2')])
  await until(() => host.infos.some(line => line.includes('plugin unloaded')))
  assert.equal(host.state().bots.b.sessionId, 'b')
  assert.deepEqual(Object.keys(host.state().switching), ['b'])
  assert.equal(host.state().switching.b.botId, 'b')
  assert.equal(typeof host.state().switching.b.since, 'number')
  await host.stop({ keep: true })

  const second = await start({ home: host.home, services })
  t.after(second.stop)
  await second.rt.heldBack()

  // The inbox kept the input; the wake re-sends it through send() so the driver runs.
  const sends = second.agentOf('b').calls.filter(([kind]) => kind === 'send')
  assert.deepEqual(sends.map(([, message, target, wakeup]) => [text(message), target, wakeup]), [
    [PAUSE, 'next-turn', true],
    ['keep me', 'next-turn', false],
    ['and me', 'next-turn', false],
  ])
  assert.deepEqual(inboxTexts(second.agentOf('b')), [PAUSE, 'keep me', 'and me'])
  assert.deepEqual(second.state().switching, {})
})

// #571: archiving with stopActivity drops the tasks the earlier part still owns, so
// the archive waits for the task move the switch started.
test('an earlier part is stopped only after its tasks moved to the fresh part', async (t) => {
  const host = await start({ services })
  t.after(host.stop)
  const order = []
  let release
  const moved = new Promise(resolve => { release = resolve })
  host.rt.moveSchedules = async (from, to) => { order.push(['move', from, to]); await moved }
  const archive = host.ctx.workspaceRegistry.archiveSession
  host.ctx.workspaceRegistry.archiveSession = async (id, options) => { order.push(['archive', id]); return archive(id, options) }
  await moveWriter(host, [])
  await until(() => order.length >= 1)
  await settle()
  assert.deepEqual(order, [['move', 'b', 's1']])
  release()
  await until(() => order.some(([kind]) => kind === 'archive'))
  assert.deepEqual(order, [['move', 'b', 's1'], ['archive', 'b']])
})

test('a part switch carries a reminder arriving from a pruned task', async (t) => {
  const reminder = { id: 'reminder', status: 'active', target: { kind: 'session', sessionId: 'pruned' } }
  const editStarted = Promise.withResolvers()
  const releaseEdit = Promise.withResolvers()
  const editFinished = Promise.withResolvers()
  const schedule = {
    catalog: async () => reminder.status === 'ended' ? [] : [{ ...reminder }],
    edit: async ({ patch }) => {
      if (patch.target.sessionId === 'b') {
        editStarted.resolve()
        await releaseEdit.promise
      }
      reminder.target = patch.target
      if (patch.target.sessionId === 'b') editFinished.resolve()
    },
  }
  const host = await start({ services: { ...services, schedule } })
  t.after(async () => { releaseEdit.resolve(); await host.stop() })
  const switchMoveStarted = Promise.withResolvers()
  const moveSchedules = host.rt.moveSchedules
  host.rt.moveSchedules = (from, ...args) => {
    if (from === 'b') switchMoveStarted.resolve()
    return moveSchedules(from, ...args)
  }
  const archive = host.ctx.workspaceRegistry.archiveSession
  host.ctx.workspaceRegistry.archiveSession = async (id, options) => {
    if (id === 'b' && options?.stopActivity) {
      await editFinished.promise
      if (reminder.target.sessionId === id) reminder.status = 'ended'
    }
    return archive(id, options)
  }
  host.rt.state.retiredTasks = [{ botId: 'b', sessionIds: ['pruned'] }]
  const retirement = host.rt.retireTasks()
  await editStarted.promise
  await moveWriter(host, [])
  await switchMoveStarted.promise
  await new Promise(resolve => setImmediate(resolve))
  releaseEdit.resolve()

  await retirement
  await until(() => host.archived.some(([id]) => id === 'b'))
  await host.rt.retireTasks()
  assert.equal(reminder.status, 'active')
  assert.equal(reminder.target.sessionId, 's1')
  assert.ok(host.archived.some(([id]) => id === 'pruned'))
})

test('a failed task move leaves the earlier part unarchived and marked for retry', async (t) => {
  const host = await start({ services })
  t.after(host.stop)
  host.rt.moveSchedules = async () => { throw new Error('task storage unavailable') }
  await moveWriter(host, [])
  await until(() => host.warnings.some(line => line.includes('task storage unavailable')))
  await settle()
  assert.deepEqual(host.archived, [])
  assert.deepEqual(Object.keys(host.state().switching), ['b'])
  assert.equal(host.state().switching.b.botId, 'b')
  assert.equal(typeof host.state().switching.b.since, 'number')
  assert.match(host.state().switching.b.lastError, /task storage unavailable/)

  host.rt.moveSchedules = async () => {}
  await host.rt.heldBack()
  assert.deepEqual(host.archived, [['b', { stopActivity: true }]])
  assert.deepEqual(host.state().switching, {})
})

test('a switch stops an earlier part when deleting a copied legacy reminder fails', async (t) => {
  const reminder = { id: 'reminder', kind: 'every', title: 'Check in', prompt: 'Check', everySeconds: 3600 }
  const copies = []
  const schedule = {
    list: async ({ sessionId }) => sessionId === 'b' ? [reminder] : [],
    create: async (sessionId, request) => {
      copies.push({ sessionId, request })
      return { id: 'copy' }
    },
    delete: async () => { throw new Error('Temporary deletion failure') },
  }
  const host = await start({ services: { ...services, schedule } })
  t.after(host.stop)
  await moveWriter(host, [])
  await until(() => host.state().bots.b.sessionId === 's1' && Object.keys(host.state().switching).length === 0)
  assert.deepEqual(host.archived, [['b', { stopActivity: true }]])
  assert.deepEqual(copies, [{ sessionId: 's1', request: { title: 'Check in', prompt: 'Check', every_seconds: 3600 } }])
  assert.equal(host.state().legacyScheduleMoves, undefined)
})

test('unmarked earlier parts are never resolved by the restart pass', async (t) => {
  const host = await start({ services })
  await moveWriter(host, [])
  // The fresh part is the Bot's before the switch ends and drops its mark.
  await until(() => host.state().bots.b.sessionId === 's1' && Object.keys(host.state().switching).length === 0)
  await host.stop({ keep: true })

  const second = await start({ home: host.home, services })
  t.after(second.stop)
  await second.rt.heldBack()
  assert.equal(second.resolved.includes('b'), false)
})

test('a state write that fails as a switch ends is warned about, not left unhandled', async (t) => {
  const unhandled = []
  const note = (error) => { unhandled.push(error) }
  process.on('unhandledRejection', note)
  t.after(() => { process.off('unhandledRejection', note) })
  const host = await start({ services })
  t.after(host.stop)
  // The write that drops the switch's mark fails, as on a full disk.
  const save = host.rt.save
  host.rt.save = () => (host.rt.state.bots.b.sessionId === 's1' && Object.keys(host.rt.state.switching).length === 0
    ? Promise.reject(new Error('disk full'))
    : save())
  await moveWriter(host, [])
  await until(() => host.warnings.some(line => line.includes('did not finish') && line.includes('disk full')))
  await settle()
  assert.deepEqual(unhandled, [])
})

// A turn cut off at the output limit with nothing written, twice in a row, is the
// shape a route whose real window is smaller than configured leaves behind. The part
// moves on the way an overflow moves it, without a note at the same size (#1104).
const cutOffServices = { ...services, tokenMeter: { measure: () => ({ totalTokens: 129_000 }) } }
// Explicitly declare a 256k window so 129k sits below the steward's check line —
// matching the #1104/#1461 scenario of a route whose real window (~128k) is smaller
// than its declared window (whereas undeclared models now conservatively default to 128k).
const cutOffModelInfo = { context: { contextWindow: 256_000 } }
const GROUP_TEAM = {
  ...TEAM,
  rooms: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'admin', admin: 'a', named: true, sessions: { b: 'gb' }, log: [], seq: 0, seen: {} } },
}
const cutOff = (host, sessionId, turn) => {
  host.emit(sessionId, 'turn/start', { turn })
  host.emit(sessionId, 'turn/end', { turn, reason: { kind: 'max-tokens' } })
}
const finished = (host, sessionId, turn) => {
  host.emit(sessionId, 'turn/start', { turn })
  host.emit(sessionId, 'turn/end', { turn, reason: { kind: 'completed' } })
}

test('a Bot cut off at the output limit with nothing written moves on to a fresh part', async (t) => {
  const host = await start({ services: cutOffServices, modelInfo: cutOffModelInfo })
  t.after(host.stop)
  const agent = host.agentOf('b')
  agent.session.requestHeader = () => ({ config: { provider: 'gateway', model: 'step-5', maxTokens: 16384 } })
  const idle = () => host.ctx.emit('agent/status', { agent, status: 'idle' })
  for (const turn of [1, 2]) {
    cutOff(host, 'b', turn)
    idle()
    await settle()
  }
  await until(() => host.state().bots.b.sessionId === 's1')

  // The diagnostics name the route and the input size, so a wrong window is findable.
  const entries = (await host.rt.diagnostics.entries()).filter(entry => entry.code === 'MAX_TOKENS')
  assert.equal(entries.length, 2)
  assert.match(entries[0].text, /^the turn was cut off at the output limit before it wrote anything \(gateway\/step-5, 129000 tokens in\)$/)
  assert.deepEqual([entries[0].level, entries[0].bot, entries[0].where], ['warn', 'Writer', 'own chat'])

  // The old part is archived and the fresh one opens with the deterministic handoff:
  // no model call, and the cut-off turn is not replayed.
  await until(() => host.archived.length > 0)
  assert.deepEqual(host.archived, [['b', { stopActivity: true }]])
  const handoff = text(host.agentOf('s1').calls.find(([kind]) => kind === 'followup')[1])
  assert.match(handoff, /^\[Handoff · part 2\]/)
  assert.match(handoff, /kept being cut off at the output limit/)
  assert.match(handoff, /Nothing needs an answer now/)
  assert.equal(host.state().bots.b.segments[0].fallback, 'cutoff')
})

test('a turn that finished in between resets the count, so one cut-off does not move the part', async (t) => {
  const host = await start({ services: cutOffServices, modelInfo: cutOffModelInfo })
  t.after(host.stop)
  const agent = host.agentOf('b')
  const idle = () => host.ctx.emit('agent/status', { agent, status: 'idle' })
  cutOff(host, 'b', 1)
  idle()
  await settle()
  finished(host, 'b', 2)
  idle()
  await settle()
  cutOff(host, 'b', 3)
  idle()
  await settle()
  assert.equal(host.state().bots.b.sessionId, 'b')
  assert.deepEqual(host.created, [])
})

test('a cut-off turn that wrote text does not move the part without usage to tell it apart', async (t) => {
  const host = await start({ services: cutOffServices, modelInfo: cutOffModelInfo })
  t.after(host.stop)
  const agent = host.agentOf('b')
  const idle = () => host.ctx.emit('agent/status', { agent, status: 'idle' })
  for (const turn of [1, 2]) {
    host.emit('b', 'turn/start', { turn })
    // No usage: the model's output limit cannot be ruled out, so this stays a cut-off
    // answer and the part stays.
    host.emit('b', 'assistant/message', { message: { content: [{ type: 'text', text: `Half ${turn}` }] } })
    host.emit('b', 'turn/end', { turn, reason: { kind: 'max-tokens' } })
    idle()
    await settle()
  }
  assert.equal(host.state().bots.b.sessionId, 'b')
  assert.deepEqual(host.created, [])
})

// #1461: an OpenAI-compatible route whose real window is smaller than the declared one
// stops an oversized request with finish `length` and a short answer, not an error. The
// turn wrote a line, so #1109's nothing-written count never moved the part, and every
// later turn stopped at the same wall.
const shortCutOff = (host, turn, usage) => {
  host.emit('b', 'turn/start', { turn })
  host.emit('b', 'assistant/message', { message: { content: [{ type: 'text', text: `Half ${turn}` }] }, usage })
  host.emit('b', 'turn/end', { turn, reason: { kind: 'max-tokens' } })
}

test('a short answer cut off twice in a row makes room like an overflow', async (t) => {
  const host = await start({ services: cutOffServices, modelInfo: cutOffModelInfo })
  t.after(host.stop)
  const agent = host.agentOf('b')
  agent.session.requestHeader = () => ({ config: { provider: 'gateway', model: 'step-5', maxTokens: 16384 } })
  const idle = () => host.ctx.emit('agent/status', { agent, status: 'idle' })
  // The second turn reads most of its prompt from the provider's cache: the request is
  // still the whole prompt, so it counts the same.
  const sizes = [{ inputTokens: 129_000, outputTokens: 40 }, { inputTokens: 4_000, cacheReadTokens: 125_000, outputTokens: 40 }]
  for (const [index, usage] of sizes.entries()) {
    shortCutOff(host, index + 1, usage)
    idle()
    await settle()
  }
  await until(() => host.state().bots.b.sessionId === 's1')
  // The diagnostics name the route, the input and what came out, so the too-large
  // window can be found from them.
  const entries = (await host.rt.diagnostics.entries()).filter(entry => entry.code === 'MAX_TOKENS')
  assert.equal(entries.length, 2)
  assert.match(entries[0].text, /the turn was cut off at the output limit, so its answer is not complete \(gateway\/step-5, 129000 tokens in, 40 tokens out\)$/)
  assert.equal(host.state().bots.b.segments[0].fallback, 'cutoff')
})

test('a cut-off at the model output limit is not a window cut, so the part stays', async (t) => {
  const host = await start({ services: cutOffServices, modelInfo: cutOffModelInfo })
  t.after(host.stop)
  const agent = host.agentOf('b')
  agent.session.requestHeader = () => ({ config: { provider: 'gateway', model: 'step-5', maxTokens: 16384 } })
  const idle = () => host.ctx.emit('agent/status', { agent, status: 'idle' })
  for (const turn of [1, 2]) {
    shortCutOff(host, turn, { inputTokens: 129_000, outputTokens: 120_000 })
    idle()
    await settle()
  }
  assert.equal(host.state().bots.b.sessionId, 'b')
  assert.deepEqual(host.created, [])
})

test('a group conversation cut off with nothing written moves on too', async (t) => {
  const host = await start({ services: cutOffServices, modelInfo: cutOffModelInfo, state: GROUP_TEAM })
  t.after(host.stop)
  const agent = host.agentOf('gb')
  const idle = () => host.ctx.emit('agent/status', { agent, status: 'idle' })
  for (const turn of [1, 2]) {
    cutOff(host, 'gb', turn)
    idle()
    await settle()
  }
  await until(() => host.state().rooms.r1.sessions.b === 's1')
  assert.equal(host.state().rooms.r1.segments.b[0].fallback, 'cutoff')
  // The old part is archived just after the switch is saved.
  await until(() => host.archived.length > 0)
  assert.deepEqual(host.archived, [['gb', { stopActivity: true }]])
})

test('stream-only usage on assistant/message also detects premature window cut-offs', async (t) => {
  const host = await start({ services: cutOffServices, modelInfo: cutOffModelInfo })
  t.after(host.stop)
  const agent = host.agentOf('b')
  agent.session.requestHeader = () => ({ config: { provider: 'gateway', model: 'step-5', maxTokens: 16384 } })
  const idle = () => host.ctx.emit('agent/status', { agent, status: 'idle' })
  for (const turn of [1, 2]) {
    host.emit('b', 'turn/start', { turn })
    host.emit('b', 'assistant/message', {
      message: { content: [{ type: 'text', text: `Half ${turn}` }] },
      stream: [{ type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 129_000, outputTokens: 40 } } }],
    })
    host.emit('b', 'turn/end', { turn, reason: { kind: 'max-tokens' } })
    idle()
    await settle()
  }
  await until(() => host.state().bots.b.sessionId === 's1')
  assert.equal(host.state().bots.b.segments[0].fallback, 'cutoff')
})


test('a configured small output limit is an ordinary cutoff, including reasoning-only output', async t => {
  const host = await start({ services: cutOffServices, modelInfo: cutOffModelInfo })
  t.after(host.stop)
  const agent = host.agentOf('b')
  agent.session.requestHeader = () => ({ config: { provider: 'gateway', model: 'small-budget', maxTokens: 1024 } })
  for (const turn of [1, 2]) {
    host.emit('b', 'turn/start', { turn })
    host.emit('b', 'assistant/message', { message: { content: [] }, usage: { inputTokens: 129000, outputTokens: 1024 } })
    host.emit('b', 'turn/end', { turn, reason: { kind: 'max-tokens' } })
    host.ctx.emit('agent/status', { agent, status: 'idle' })
    await settle()
  }
  assert.equal(host.state().bots.b.sessionId, 'b')
  assert.deepEqual(host.created, [])
})

test('part switch releases the old Session only after archiveSession succeeds and keeps durable history', async (t) => {
  // 1. When archiveSession fails, the old segment is NOT released even though job.moved is true.
  const failing = await start({
    services: cutOffServices,
    state: {
      ...TEAM,
      closedCards: { b: { 'c-1': { ok: true } } },
      exchangeTurns: { b: [1] },
    },
  })
  t.after(failing.stop)
  const releasedFail = []
  rt.onSessionReleased((id, info) => releasedFail.push({ id, reason: info.reason }))
  failing.ctx.workspaceRegistry.archiveSession = async () => { throw new Error('archive unavailable') }
  const failAgent = failing.agentOf('b')
  for (const turn of [1, 2]) {
    cutOff(failing, 'b', turn)
    failing.ctx.emit('agent/status', { agent: failAgent, status: 'idle' })
    await settle()
  }
  await until(() => failing.state().bots.b.sessionId === 's1')
  await until(() => failing.warnings.some(msg => msg.includes('earlier part b not archived')))
  assert.deepEqual(releasedFail, [], 'failed archiveSession must not release the earlier part')

  // 2. When archiveSession succeeds, the old segment IS released while segments/closedCards/exchangeTurns stay intact.
  const ok = await start({
    services: cutOffServices,
    state: {
      ...TEAM,
      closedCards: { b: { 'c-1': { ok: true } } },
      exchangeTurns: { b: [1] },
    },
  })
  t.after(ok.stop)
  const releasedOk = []
  rt.onSessionReleased((id, info) => releasedOk.push({ id, reason: info.reason }))
  const okAgent = ok.agentOf('b')
  for (const turn of [1, 2]) {
    cutOff(ok, 'b', turn)
    ok.ctx.emit('agent/status', { agent: okAgent, status: 'idle' })
    await settle()
  }
  await until(() => ok.state().bots.b.sessionId === 's1')
  await until(() => ok.archived.length > 0)
  await settle()
  assert.deepEqual(releasedOk, [{ id: 'b', reason: 'part-switched' }])
  assert.equal(ok.state().bots.b.segments[0].sessionId, 'b')
  assert.deepEqual(ok.state().closedCards.b, { 'c-1': { ok: true } })
  assert.deepEqual(ok.state().exchangeTurns.b, [1])
})

test('archiving a Classic chat closes its live CLI handle without deleting the saved CLI thread binding', async (t) => {
  const host = await start({
    services: cutOffServices,
    state: { ...TEAM },
  })
  t.after(host.stop)

  const closed = []
  const forgotten = []
  let finishClose
  const closeGate = new Promise(resolve => { finishClose = resolve })
  rt.closeLocalAgentSession = async (sessionId, reason) => {
    closed.push({ sessionId, reason })
    if (sessionId === 'classic-cli') await closeGate
  }
  rt.forgetLocalAgentSession = (sessionId) => {
    forgotten.push(sessionId)
    return true
  }

  // 1. Restorable archive of a Classic chat closes the CLI process (tracked in release barrier)
  //    without calling forgetLocalAgentSession so CLI thread continuity survives restore.
  host.ctx.emit('workspace/session-archived', { sessionId: 'classic-cli' })
  assert.deepEqual(closed, [{ sessionId: 'classic-cli', reason: 'session archived' }])
  assert.deepEqual(forgotten, [], 'archiving a Classic chat must not delete its saved CLI thread binding')

  let unarchiveSettled = false
  const unarchiveListeners = host.ctx.listeners.get('workspace/session-unarchiving') ?? []
  const pUnarchive = Promise.all(unarchiveListeners.map(fn => fn({ sessionId: 'classic-cli' }))).then(() => {
    unarchiveSettled = true
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(unarchiveSettled, false, 'workspace/session-unarchiving must wait for closeLocalAgentSession to finish')
  finishClose()
  await pUnarchive
  assert.equal(unarchiveSettled, true)

  // 2. Permanent retirement (part-switched / task-archived) deletes the binding as well.
  rt.releaseSession('retired-part', { reason: 'part-switched' })
  await rt.awaitSessionRelease('retired-part')
  assert.deepEqual(forgotten, ['retired-part'])
})

test('CLI thread bindings survive archive, deleteBot, deleteRoom, and background pruneLocalAgentSessions until restored', async (t) => {
  const archivedIds = []
  const host = await start({
    services: cutOffServices,
    state: {
      ...TEAM,
      bots: {
        b: { id: 'b', name: 'Chief', role: 'Boss', sessionId: 'b', createdAt: 1, segments: [] },
        pub: { id: 'pub', name: 'Writer', role: 'Write', sessionId: 'pub', createdAt: 2, segments: [] },
        priv: { id: 'priv', name: 'Secret', role: 'Private', sessionId: 'priv', private: true, createdAt: 3, segments: [] },
      },
      rooms: {
        r1: { id: 'r1', name: 'Ops', sessionId: 'r1', members: ['b', 'pub'], sessions: { b: 'r1-b', pub: 'r1-pub' }, segments: {}, createdAt: 4 },
      },
      agents: {
        a1: { id: 'a1', name: 'Classic', sessions: ['active-classic', 'classic-arch'], createdAt: 5 },
      },
      mainBotIds: ['b'],
      localAgents: {
        sessions: {
          b: { route: 'local-codex', threadId: 'thr-b' },
          pub: { route: 'local-codex', threadId: 'thr-pub' },
          priv: { route: 'local-codex', threadId: 'thr-priv' },
          r1: { route: 'local-codex', threadId: 'thr-r1' },
          'classic-arch': { route: 'local-codex', threadId: 'thr-classic-arch' },
          'active-classic': { route: 'local-codex', threadId: 'thr-active-classic' },
          'orphan-gone': { route: 'local-codex', threadId: 'thr-orphan' },
        },
      },
    },
  })
  t.after(host.stop)
  Object.defineProperty(host.ctx.workspaceRegistry, 'archivedSessionIds', {
    get: () => archivedIds,
    configurable: true,
  })
  host.ctx.workspaceRegistry.archiveSession = async (id) => {
    if (!archivedIds.includes(id)) archivedIds.push(id)
    host.ctx.emit('workspace/session-archived', { sessionId: id })
  }
  host.ctx.workspaceRegistry.unarchiveSession = async (id) => {
    const listeners = host.ctx.listeners.get('workspace/session-unarchiving') ?? []
    for (const fn of listeners) await fn({ sessionId: id })
    const idx = archivedIds.indexOf(id)
    if (idx >= 0) archivedIds.splice(idx, 1)
  }

  // 1. Archive a Classic chat via the real archiveAgentSession flow, delete a non-private Bot,
  //    delete a private Bot, and delete a group room.
  await rt.archiveAgentSession('a1', 'classic-arch')
  await rt.deleteRoom('r1')
  await rt.deleteBot('pub')
  await rt.deleteBot('priv')

  // Immediately after delete/archive (which already ran archiveBotMemory/archiveRoomMemory -> pruneSnapshots):
  // private Bot & orphan-gone bindings are gone, while restorable chats survived!
  assert.equal(host.state().localAgents.sessions.priv, undefined, 'private deleted Bot must drop its CLI binding')
  assert.equal(host.state().localAgents.sessions['orphan-gone'], undefined, 'orphan binding was pruned by background cleanup')
  assert.deepEqual(host.state().localAgents.sessions.pub, { route: 'local-codex', threadId: 'thr-pub' })
  assert.deepEqual(host.state().localAgents.sessions.r1, { route: 'local-codex', threadId: 'thr-r1' })
  assert.deepEqual(host.state().localAgents.sessions['classic-arch'], { route: 'local-codex', threadId: 'thr-classic-arch' })

  // 2. Run explicit background pruneLocalAgentSessions with a newly orphaned entry alongside restorable archives.
  rt.state.localAgents.sessions['orphan-after'] = { route: 'local-codex', threadId: 'thr-orphan-after' }
  const pruned = rt.pruneLocalAgentSessions(new Set(['b']))
  assert.equal(pruned, 1, 'only orphan-after should be pruned')
  assert.equal(host.state().localAgents.sessions['orphan-after'], undefined)
  assert.deepEqual(host.state().localAgents.sessions.b, { route: 'local-codex', threadId: 'thr-b' })
  assert.deepEqual(host.state().localAgents.sessions['active-classic'], { route: 'local-codex', threadId: 'thr-active-classic' })
  assert.deepEqual(host.state().localAgents.sessions['classic-arch'], { route: 'local-codex', threadId: 'thr-classic-arch' })
  assert.deepEqual(host.state().localAgents.sessions.pub, { route: 'local-codex', threadId: 'thr-pub' })
  assert.deepEqual(host.state().localAgents.sessions.r1, { route: 'local-codex', threadId: 'thr-r1' })

  // 3. Restore each archived session via Classic restore endpoint and confirm CLI thread bindings remain intact.
  for (const [sid, threadId] of [['classic-arch', 'thr-classic-arch'], ['pub', 'thr-pub'], ['r1', 'thr-r1']]) {
    const res = await rt.engineEndpoint('archived-unarchive', { sessionId: sid, adopt: true })
    assert.equal(res.restored, true)
    assert.deepEqual(host.state().localAgents.sessions[sid], { route: 'local-codex', threadId })
  }
})
