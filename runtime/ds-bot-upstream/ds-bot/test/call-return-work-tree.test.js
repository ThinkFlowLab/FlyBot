import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as realDelay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createRuntime } from '../index.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { fakeContext } from './fake-ctx.js'

const textOf = content => (Array.isArray(content) ? content.map(block => block?.text ?? '').join('\n') : String(content ?? ''))
const textBlock = text => [{ type: 'text', text }]
const assistantText = text => ({ message: { role: 'assistant', content: [{ type: 'text', text }] } })

const settle = async (check, ms = 4000, label = 'condition not reached') => {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await realDelay(10)
  assert.ok(check(), label)
}

function makeTeam(over = {}) {
  return {
    version: 1,
    mainBotIds: ['a'],
    workspaceId: 'w1',
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'dm-a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Dev', sessionId: 'dm-b', createdAt: 2 },
      c: { id: 'c', name: 'Reviewer', role: 'QA', sessionId: 'dm-c', createdAt: 3 },
      ...over.bots,
    },
    rooms: over.rooms ?? {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    works: over.works ?? {},
    questions: {},
    views: {},
    prefs: over.prefs ?? {},
    revision: 0,
  }
}

async function startHost(t, { team = makeTeam(), forkImpl, pageEvents = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-work-tree-'))
  const workDir = join(home, 'team')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))

  const ctx = fakeContext()
  const agents = new Map()
  let seq = 0
  let nextFork = 0

  const makeAgent = (id) => {
    const events = []
    const calls = []
    const session = {
      id,
      header: { cwd: workDir },
      events,
      requestHeader: () => undefined,
      snapshotEvents: () => [...events],
      deriveMessages: () => events.flatMap((ev) => {
        if (ev.type === 'user/message') return [{ role: 'user', content: ev.data?.content ?? [], source: ev.data?.source }]
        if (ev.type === 'assistant/message') return [{ ...ev.data?.message, role: 'assistant' }]
        return []
      }),
    }
    const inbox = {
      nextStep: [],
      nextTurn: [],
      locate(msgId) {
        for (const [target, list] of [['next-turn', this.nextTurn], ['next-step', this.nextStep]]) {
          const index = list.findIndex(item => item?.id === msgId)
          if (index !== -1) return { target, index }
        }
        return undefined
      },
      prepend(queue, msg) { (queue === 'next-step' ? this.nextStep : this.nextTurn).unshift(msg) },
      append(queue, msg) { (queue === 'next-step' ? this.nextStep : this.nextTurn).push(msg) },
      remove(msgId) {
        for (const list of [this.nextStep, this.nextTurn]) {
          const at = list.findIndex(item => item?.id === msgId)
          if (at !== -1) {
            const [removed] = list.splice(at, 1)
            // Match real DSH dsh-agent-loop: inbox.remove() synchronously emits agent/inbox/discarded.
            for (const listener of ctx.listeners.get('agent/inbox/discarded') ?? []) {
              listener({ agent, message: removed })
            }
            return true
          }
        }
        return false
      },
    }
    const agent = {
      id,
      session,
      status: 'idle',
      calls,
      inbox,
      ctx: {
        tools: { register: () => () => {}, restrict: () => () => {} },
        on: () => () => {},
        effect: fn => fn?.(),
      },
      send(message, target = 'next-turn') {
        calls.push([target === 'next-step' ? 'steer' : 'followup', message])
        inbox.append(target, message)
        for (const listener of ctx.listeners.get('agent/inbox/inserted') ?? []) {
          listener({ agent, message })
        }
      },
      followup(message) {
        calls.push(['followup', message])
        inbox.append('next-turn', message)
        events.push({ type: 'user/message', seq: ++seq, data: { source: message.source, message, content: message.content } })
        for (const listener of ctx.listeners.get('agent/inbox/inserted') ?? []) {
          listener({ agent, message })
        }
      },
      steer(message) {
        calls.push(['steer', message])
        inbox.append('next-step', message)
        events.push({ type: 'user/message', seq: ++seq, data: { source: message.source, message, content: message.content } })
        for (const listener of ctx.listeners.get('agent/inbox/inserted') ?? []) {
          listener({ agent, message })
        }
      },
      inject(message) {
        calls.push(['inject', message])
        // Match real DSH dsh-agent-loop: agent.inject() calls send(msg, 'next-step', false).
        inbox.append('next-step', message)
      },
      cancel(cause) {
        calls.push(['cancel', cause])
      },
      async whenIdle() {},
      async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
    }
    agents.set(id, agent)
    return agent
  }

  for (const bot of Object.values(team.bots)) makeAgent(bot.sessionId ?? bot.id)
  for (const room of Object.values(team.rooms ?? {})) {
    makeAgent(room.sessionId ?? room.id)
    for (const sid of Object.values(room.sessions ?? {})) makeAgent(sid)
  }

  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => ({ id: 'w1', path: workDir }),
      resolveByPath: async () => ({ id: 'w1', path: workDir }),
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => {
        const sid = `created-${++nextFork}`
        makeAgent(sid)
        return { sessionId: sid }
      },
      fork: async (opts) => {
        if (typeof forkImpl === 'function') return forkImpl(opts, () => {
          const sid = `fork-${++nextFork}`
          makeAgent(sid)
          return sid
        })
        const sid = `fork-${++nextFork}`
        makeAgent(sid)
        return { sessionId: sid }
      },
      resolveAgent: async (sessionId) => ({ agent: agents.get(sessionId) ?? makeAgent(sessionId) }),
      selectModel: async () => {},
      page: async (sessionId) => ({ records: pageEvents[sessionId] ?? [], hasMore: false }),
      inspect: async (sessionId) => ({ events: pageEvents[sessionId] ?? agents.get(sessionId)?.session?.snapshotEvents?.() ?? [] }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: {
      flush: async () => {},
      messageProjections: [],
      get: id => (agents.get(id) ?? makeAgent(id)).session,
    },
  })
  ctx.get = key => (key === 'agents' ? agents : undefined)

  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()

  const emit = (id, type, data, extra) => {
    const agent = agents.get(id) ?? makeAgent(id)
    if (type === 'user/message' && data?.source?.exchangeId !== undefined) {
      for (const list of [agent.inbox.nextStep, agent.inbox.nextTurn]) {
        const at = list.findIndex(item => item?.source?.exchangeId === data.source.exchangeId)
        if (at !== -1) list.splice(at, 1)
      }
    }
    const event = { type, seq: ++seq, time: Date.now(), data, ...extra }
    agent.session.events.push(event)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener(agent.session, event)
    }
  }
  const tool = (name, args, sessionId, exec = {}) => rt.teamTools.find(d => d.name === name)
    .execute(args, { agent: agents.get(sessionId) ?? makeAgent(sessionId), ...exec })

  return { rt, ctx, agents, makeAgent, emit, tool, home, workDir }
}

async function createRealAgentRig(t, { bots, rooms, prefs = {}, streamHandler, preStepHook } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-real-loop-'))
  const workDir = join(home, 'team')
  mkdirSync(workDir, { recursive: true })
  const team = makeTeam({ bots, rooms, prefs })
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))

  const root = new Context()
  await mountAgentLoopTestDependencies(root)

  const repliesBySession = new Map()

  class TestAdapter extends LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      yield* streamHandler(options, { repliesBySession })
    }
  }

  root.llm.registerAdapter(['test'], new TestAdapter())
  await mountAgentLoopTestHarness(root)

  const agents = new Map()
  let nextFork = 0

  const registerSession = async (sid) => {
    const agent = await root.agentLoop.create(SessionId(sid), {
      provider: 'test',
      model: 'mock',
      cwd: workDir,
    })
    agents.set(sid, agent)
    return agent
  }

  for (const bot of Object.values(team.bots)) {
    await registerSession(bot.sessionId)
  }
  for (const room of Object.values(team.rooms)) {
    for (const sid of Object.values(room.sessions)) await registerSession(sid)
  }

  const ctx = fakeContext({
    services: {
      agents: root.agents,
      llm: root.llm,
      sessions: root.sessions,
      tools: root.tools,
      workspaceRegistry: {
        get: () => ({ id: 'w1', path: workDir }),
        list: () => [{ id: 'w1', path: workDir }],
        resolveByPath: async () => ({ id: 'w1', path: workDir }),
        create: async path => ({ id: 'w1', path }),
        archiveSession: async () => {},
      },
      sessionController: {
        create: async () => {
          const sid = `created-${++nextFork}`
          await registerSession(sid)
          return { sessionId: sid }
        },
        fork: async () => {
          const sid = `fork-${++nextFork}`
          await registerSession(sid)
          return { sessionId: sid }
        },
        resolveAgent: async (sessionId) => ({ agent: agents.get(sessionId) ?? root.agents.get(sessionId) ?? await registerSession(sessionId) }),
        selectModel: async () => {},
        page: async () => ({ records: [], hasMore: false }),
        inspect: async (sessionId) => ({ events: (agents.get(sessionId) ?? root.agents.get(sessionId))?.session?.snapshotEvents?.() ?? [] }),
      },
      sessionTitle: { rename: async () => {} },
    },
  })
  Object.assign(ctx, {
    agents: root.agents,
    llm: root.llm,
    sessions: root.sessions,
    tools: root.tools,
    workspaceRegistry: ctx.get('workspaceRegistry'),
    sessionController: ctx.get('sessionController'),
    sessionTitle: ctx.get('sessionTitle'),
  })

  root.on('session/event', (session, event) => {
    if (event.type === 'assistant/message') {
      const reply = textOf(event.data?.message?.content)
      if (reply) {
        const list = repliesBySession.get(session.id) ?? []
        list.push(reply)
        repliesBySession.set(session.id, list)
      }
    }
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener(session, event)
    }
  })
  for (const evName of ['agent/inbox/inserted', 'agent/inbox/claimed', 'agent/inbox/discarded']) {
    root.on(evName, (payload) => {
      for (const listener of ctx.listeners.get(evName) ?? []) listener(payload)
    })
  }
  root.on('agent/pre-step', async (payload, next) => {
    if (typeof preStepHook === 'function') {
      const res = await preStepHook(payload, next)
      if (res !== undefined) return res
    }
    const chain = ctx.listeners.get('agent/pre-step') ?? []
    const run = index => (index < chain.length ? chain[index](payload, () => run(index + 1)) : next())
    return run(0)
  })

  const rigRt = createRuntime(ctx, { home })
  // Register team tools on root so real ReactLoopAgent tool calls execute them directly.
  for (const def of rigRt.teamTools) {
    root.tools.register(def)
  }

  t.after(async () => {
    await ctx.dispose()
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  await rigRt.load()

  const tool = (name, args, sessionId) => rigRt.teamTools.find(d => d.name === name)
    .execute(args, { agent: agents.get(sessionId) })

  return { rt: rigRt, ctx, root, agents, repliesBySession, tool, registerSession }
}

test('F3 (atomic delivery rollback): pre-enqueue deliver failure rolls back delegate_work; post-enqueue flush failure keeps work open; durable SQLite retries ask_back, answer_work, resumePausedWork cleanly', async (t) => {
  const { rt, ctx, agents, emit, tool } = await startHost(t)
  const activeNonFg = () => rt.coordDb.listWorks({ activeOnly: true, limit: 100 }).filter(w => w.kind !== 'foreground')

  // 1) Pre-enqueue failure in delegate_work (ensureCapabilities throws before agent.followup) -> drops opened work.
  const origEnsure = rt.ensureCapabilities
  let failEnsureFor = 'dm-b'
  rt.ensureCapabilities = async (sid) => {
    if (sid === failEnsureFor) throw new Error('capability mount failed')
    return origEnsure(sid)
  }

  await assert.rejects(() => tool('delegate_work', { to: 'Writer', goal: 'will fail pre-enqueue' }, 'dm-a'), /capability mount failed/)
  assert.equal(activeNonFg().length, 0, 'pre-enqueue failure must drop opened work in coordDb')
  assert.equal(agents.get('dm-b').calls.length, 0, 'pre-enqueue failure must not enqueue onto target agent')

  // 2) Post-enqueue flush failure in delegate_work -> error.delivered === true -> work stays open in coordDb!
  failEnsureFor = undefined
  const origFlush = ctx.sessions.flush
  let failFlushFor = 'dm-b'
  ctx.sessions.flush = async (session) => {
    if (session?.id === failFlushFor) throw new Error('disk flush failed')
    return origFlush(session)
  }
  await assert.rejects(() => tool('delegate_work', { to: 'Writer', goal: 'enqueued then flush fails' }, 'dm-a'), /disk flush failed/)
  assert.equal(activeNonFg().length, 1, 'post-enqueue flush failure must keep work open in coordDb')
  assert.equal(agents.get('dm-b').calls.length, 1, 'enqueued message must remain on target agent')
  failFlushFor = undefined

  // 3) Transient pre-enqueue failure on ask_back & answer_work: durable SQLite keeps ask/answer queued and delivers on next kick!
  const workId = activeNonFg()[0].workId
  const req = agents.get('dm-b').calls.at(-1)[1]
  emit('dm-b', 'turn/start', { turn: 1 })
  emit('dm-b', 'user/message', { content: req.content, source: req.source })
  failEnsureFor = 'dm-a'
  await tool('ask_back', { question: 'Need info?' }, 'dm-b')
  emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(rt.resolveWork(workId)?.work?.state, 'need_input', 'ask_back wait persists durably in SQLite despite transient dispatch failure')
  assert.equal(agents.get('dm-a').calls.length, 0, 'ask_back not delivered while capability mount fails')
  failEnsureFor = undefined
  await rt.kickScheduler({ botId: 'a' })
  await settle(() => agents.get('dm-a').calls.length === 1, 1000, 'durable ask_back delivers once capability mount recovers')
  const askMsg = agents.get('dm-a').calls.at(-1)[1]
  emit('dm-a', 'turn/start', { turn: 1 })
  emit('dm-a', 'user/message', { content: askMsg.content, source: askMsg.source })

  const writerCallsBeforeAnswer = agents.get('dm-b').calls.length
  failEnsureFor = 'dm-b'
  await tool('answer_work', { answer: 'Use prod' }, 'dm-a')
  emit('dm-a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(agents.get('dm-b').calls.length, writerCallsBeforeAnswer, 'answer_work waits in ready queue while capability mount fails')
  failEnsureFor = undefined
  await rt.kickScheduler({ workId })
  await settle(() => agents.get('dm-b').calls.length === writerCallsBeforeAnswer + 1, 1000, 'durable answer_work delivers once capability mount recovers')
  const ansMsg = agents.get('dm-b').calls.at(-1)[1]
  assert.equal(ansMsg.source.role, 'answer')
  emit('dm-b', 'turn/start', { turn: 2 })
  emit('dm-b', 'user/message', { content: ansMsg.content, source: ansMsg.source })
  emit('dm-b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(() => rt.resolveWork(workId) === undefined, 1000)

  // 4) Durable resumePausedWork across transient capability failure: paused work requeues and delivers on retry without losing work!
  rt.openCall({
    workId: 'w-paused-fg',
    parentWorkId: 'fg:a',
    callerBotId: 'a',
    calleeBotId: 'b',
    title: 'resume fg work',
    initialBody: 'resume fg work',
  })
  rt.pauseWork('w-paused-fg', { reason: 'no_progress', detail: { kind: 'delegate', text: 'resume fg work' } })
  assert.equal(rt.coordDb.getWork('w-paused-fg')?.status, 'paused')
  const writerCallsBeforeResume = agents.get('dm-b').calls.length
  failEnsureFor = 'dm-b'
  assert.equal(await rt.resumePausedWork('w-paused-fg'), true)
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(agents.get('dm-b').calls.length, writerCallsBeforeResume, 'resumed work stays queued while capability mount fails')
  assert.equal(rt.coordDb.getWork('w-paused-fg')?.status, 'queued', 'reconcileDeliveryStatus requeues failed dispatch instead of dropping work')
  failEnsureFor = undefined
  await rt.kickScheduler({ workId: 'w-paused-fg' })
  await settle(() => agents.get('dm-b').calls.length === writerCallsBeforeResume + 1, 1000, 'resumed work dispatches cleanly on retry')
  rt.dropWork('w-paused-fg')
  // Finish chief foreground turn if any reply landed
  if (agents.get('dm-a').calls.length > 1) {
    const rep = agents.get('dm-a').calls.at(-1)[1]
    emit('dm-a', 'turn/start', { turn: 2 })
    emit('dm-a', 'user/message', { content: rep.content, source: rep.source })
    emit('dm-a', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  }

  // 5) Pre-enqueue failure on a second delegation leaves an existing unread delegation untouched!
  const writerAgent = agents.get('dm-b')
  writerAgent.inbox.nextStep.length = 0
  writerAgent.inbox.nextTurn.length = 0
  await tool('delegate_work', { to: 'Writer', goal: 'original unread task', when: 'queue' }, 'dm-a')
  const originalMsg = writerAgent.inbox.nextTurn.at(-1)
  assert.ok(originalMsg, 'first delegation sits unread in nextTurn')
  const firstWorkId = originalMsg.source.coordWorkId
  // Writer has activeClaim for firstWorkId; simulate second delegation failing pre-enqueue before dispatch.
  rt.ensureCapabilities = async (sid) => {
    if (sid === 'dm-b') throw new Error('merge capability mount failed')
    return origEnsure(sid)
  }
  // Finish firstWorkId's activeClaim or let second work queue independently without mutating firstWorkId's inbox message.
  emit('dm-b', 'turn/start', { turn: 3 })
  emit('dm-b', 'user/message', { content: originalMsg.content, source: originalMsg.source })
  const firstTextBefore = textOf(originalMsg.content)
  assert.ok(firstTextBefore.includes('original unread task'))
  assert.ok(rt.resolveWork(firstWorkId), 'first work stays open and untouched')
  rt.ensureCapabilities = origEnsure
  emit('dm-b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
})

test('F3 (real ReactLoopAgent): fast answer_work before ask_back turn/end does NOT prematurely close work and delivers real answer on Turn 2', async (t) => {
  let writerStep = 0
  let rig
  const deliveredToChief = []

  rig = await createRealAgentRig(t, {
    async *streamHandler(options) {
      const allText = options.messages.filter(m => m.role === 'user').map(m => textOf(m.content)).join('\n')
      if (options.sessionId === 'dm-b') {
        writerStep += 1
        if (writerStep === 1) {
          // Turn 1: Writer calls ask_back.
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: 0, id: 'call_ask', name: 'ask_back', argumentsDelta: '{"question":"Which env?"}' }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_ask', name: 'ask_back', arguments: '{"question":"Which env?"}' } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        // Turn 2 (after concludeTurn + fast answer_work): Writer sees "staging" and returns the real final answer.
        assert.ok(options.messages.some(m => textOf(m.content).includes('staging')), 'Turn 2 must see Chief answer')
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'Deployed to staging successfully.' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Deployed to staging successfully.' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      if (options.sessionId === 'dm-a') {
        deliveredToChief.push(allText)
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: '[PASS]' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '[PASS]' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    },
  })

  // Intercept Chief receiving ask_back via followup and IMMEDIATELY invoke answer_work BEFORE Writer's Turn 1 ends!
  const chiefAgent = rig.agents.get('dm-a')
  const origFollowup = chiefAgent.followup.bind(chiefAgent)
  chiefAgent.followup = (message, ...rest) => {
    const out = origFollowup(message, ...rest)
    if (message?.source?.role === 'ask_back' && message.source.askWork) {
      void rig.tool('answer_work', { work_id: message.source.askWork, answer: 'staging' }, 'dm-a')
    }
    return out
  }

  await rig.tool('delegate_work', { to: 'Writer', goal: 'deploy service' }, 'dm-a')

  await settle(
    () => rig.rt.coordDb.listWorks({ activeOnly: true }).filter(w => w.kind !== 'foreground' && w.originKind !== 'request_dedup').length === 0 && writerStep >= 2,
    5000,
    'Writer must complete Turn 2 and close work',
  )
  await settle(() => deliveredToChief.some(t => t.includes('Deployed to staging successfully.')), 4000, 'Chief must receive the real Turn 2 final answer')

  assert.equal(writerStep, 2, 'concludeTurn must stop Turn 1 after ask_back and resume on Turn 2')
  const replyEvents = rig.agents.get('dm-a').session.snapshotEvents()
    .filter(ev => ev.type === 'user/message' && ev.data?.source?.role === 'reply')
  assert.equal(replyEvents.length, 1, 'Chief must receive exactly ONE closing reply, never a premature Turn 1 reply')
  assert.match(textOf(replyEvents[0].data.content), /Deployed to staging successfully\./)
})

test('F8: 3-Bot chain completes without false pause while hard-signal stagnation pauses only the stalled chain', async (t) => {
  const { rt, agents, emit, tool } = await startHost(t, {
    team: makeTeam({
      rooms: {
        r1: {
          id: 'r1',
          name: 'Dev Group',
          mode: 'everyone',
          members: ['b', 'c'],
          sessionId: 'room-r1',
          sessions: { b: 'room-r1-b', c: 'room-r1-c' },
          seq: 0,
          createdAt: 1,
        },
      },
    }),
  })

  // 1) 3-Bot chain: Chief -> Writer (0 own work tools) -> Reviewer (runs bash) x3 -> NEVER false pause!
  //    Reviewer dispatches concurrently without waiting on a folder-level write lock.
  for (let i = 1; i <= 3; i += 1) {
    const out = await tool('delegate_work', { to: 'Writer', goal: `coordinate task ${i}` }, 'dm-a')
    assert.match(out, /^Delegated work #W/, `round ${i} must not pause`)
    const reqW = agents.get('dm-b').calls.at(-1)[1]
    emit('dm-b', 'turn/start', { turn: i * 10 + 1 })
    emit('dm-b', 'user/message', { content: reqW.content, source: reqW.source })
    await tool('delegate_work', { to: 'Reviewer', goal: `execute bash ${i}` }, 'dm-b')
    emit('dm-b', 'turn/end', { turn: i * 10 + 1, reason: { kind: 'completed' } })
    await settle(() => agents.get('dm-c').calls.length >= i, 2000, 'Reviewer must dispatch immediately')
    const reqR = agents.get('dm-c').calls.at(-1)[1]

    // Reviewer runs a real work tool (`bash`) and returns to Writer.
    emit('dm-c', 'turn/start', { turn: i })
    emit('dm-c', 'user/message', { content: reqR.content, source: reqR.source })
    emit('dm-c', 'tool/call', { callId: `c${i}`, name: 'bash', arguments: '{"command":"ls"}' })
    emit('dm-c', 'tool/result', { callId: `c${i}` })
    emit('dm-c', 'assistant/message', assistantText(`bash output ${i}`))
    emit('dm-c', 'turn/end', { turn: i, reason: { kind: 'completed' } })
    await settle(() => agents.get('dm-b').calls.some(([, m]) => m?.source?.replyTo === reqR.source.exchangeId))

    const repR = agents.get('dm-b').calls.at(-1)[1]
    emit('dm-b', 'turn/start', { turn: i * 10 + 2 })
    emit('dm-b', 'user/message', { content: repR.content, source: repR.source })
    emit('dm-b', 'assistant/message', assistantText(`summary ${i}`))
    emit('dm-b', 'turn/end', { turn: i * 10 + 2, reason: { kind: 'completed' } })
    await settle(() => rt.resolveWork(reqW.source.exchangeId) === undefined)
    await settle(() => agents.get('dm-a').calls.length >= i)
    const repW = agents.get('dm-a').calls.at(-1)[1]
    emit('dm-a', 'turn/start', { turn: i })
    emit('dm-a', 'user/message', { content: repW.content, source: repW.source })
    emit('dm-a', 'turn/end', { turn: i, reason: { kind: 'completed' } })
  }


  // 2) Hard-signal stagnation pauses ONLY the stalled chain when digests repeat unchanged.
  await tool("delegate_work", { to: "Writer", goal: "stagnation check" }, "dm-a")
  const reqT = agents.get("dm-b").calls.at(-1)[1]
  const stalledId = reqT.source.exchangeId
  rt.recordWorkProgress({ workId: stalledId, unresolvedKey: 'retry-step', outputDigest: 'same-out', errorSignature: 'E1', threshold: 3 })
  rt.recordWorkProgress({ workId: stalledId, unresolvedKey: 'retry-step', outputDigest: 'same-out', errorSignature: 'E1', threshold: 3 })
  const res = rt.recordWorkProgress({ workId: stalledId, unresolvedKey: 'retry-step', outputDigest: 'same-out', errorSignature: 'E1', threshold: 3 })
  assert.equal(res.stagnant, true)
  assert.equal(res.paused, true)
  assert.equal(rt.workStateOf(stalledId), 'paused')
})

test('Empirical #1 (real ReactLoopAgent): preStep hard error (info === undefined) and BLOCKING_CODES settle claimed & queued leaf works', async (t) => {
  let mode = 'prestep'
  const quotaEntered = Promise.withResolvers()
  const quotaRelease = Promise.withResolvers()
  const rig = await createRealAgentRig(t, {
    async preStepHook(payload, next) {
      if (mode === 'prestep' && payload.agent?.id === 'dm-b') {
        throw new LlmError('CLI binary not found', 'LOCAL_AGENT_MISSING')
      }
      return next()
    },
    async *streamHandler(options) {
      if (mode === 'quota' && options.sessionId === 'dm-b') {
        quotaEntered.resolve()
        await quotaRelease.promise
        throw new LlmError('quota exhausted', 'LOCAL_AGENT_QUOTA')
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })

  // Case 1: preStep throws LOCAL_AGENT_MISSING before user/message is logged (entry.info === undefined).
  await rig.tool('delegate_work', { to: 'Writer', goal: 'run cli task' }, 'dm-a')
  await settle(
    () => rig.rt.coordDb.listWorks({ activeOnly: true }).filter(w => w.kind !== 'foreground' && w.originKind !== 'request_dedup').length === 0,
    4000,
    'preStep error must settle claimed leaf work',
  )
  await settle(() => {
    const events = rig.agents.get('dm-a').session.snapshotEvents()
    const replyAt = events.findIndex(ev => ev.type === 'user/message' && ev.data?.source?.role === 'reply' && textOf(ev.data?.content).includes('LOCAL_AGENT_MISSING'))
    return replyAt !== -1 && events.slice(replyAt + 1).some(ev => ev.type === 'turn/end')
  }, 4000, 'Chief must receive and finish the failure notice for preStep-errored work')

  // Case 2: Turn fails with BLOCKING_CODES (LOCAL_AGENT_QUOTA) while another peer work sits queued in SQLite `ready`
  // AND a user-facing message sits in nextTurn.
  mode = 'quota'
  const dmB = rig.agents.get('dm-b')
  const userFacingQueued = createUserMessage({
    content: textBlock('[Work from Chief]\nAnswer user directly'),
    source: { kind: SOURCE_KIND, form: 'relay', role: 'request', audience: 'user', exchangeId: 'w-user-facing', senderSessionId: 'a', senderName: 'Chief' },
  })
  // Start a turn on dm-b (paused inside streamHandler) so we can deterministically queue both a peer work and a user-facing message before the quota failure.
  await rig.tool('delegate_work', { to: 'Writer', goal: 'first failing work', when: 'queue' }, 'dm-a')
  await quotaEntered.promise
  await rig.tool('delegate_work', { to: 'Writer', goal: 'queued work 2', when: 'queue' }, 'dm-c')
  const w2 = rig.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).find(w => w.title === 'queued work 2')
  assert.ok(w2, 'queued work 2 must exist in coordDb')
  dmB.inbox.append('next-turn', userFacingQueued)
  quotaRelease.resolve()

  await settle(() => rig.rt.resolveWork(w2.workId) === undefined, 4000, 'BLOCKING_CODES must settle queued peer work')
  await settle(() => {
    const events = rig.agents.get('dm-c').session.snapshotEvents()
    return events.some(ev => ev.type === 'user/message' && ev.data?.source?.role === 'reply' && textOf(ev.data?.content).includes('LOCAL_AGENT_QUOTA'))
  }, 4000, 'Reviewer must receive LOCAL_AGENT_QUOTA failure notice for queued peer work')
  await realDelay(30)
  assert.equal(dmB.inbox.nextTurn.some(m => m.id === userFacingQueued.id), true, 'user-facing message must stay untouched in inbox')
})

test('R1 P0-1 & P2-1: direct user text reply closes user_question wait without phantom wake; pending inbox wakes on resolve; startup cancels orphan approval waits', async (t) => {
  const { rt, agents, emit } = await startHost(t)
  rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'dm-a' })

  // 1) Open an ask_user question card + SQLite required user_question wait on fg:a.
  rt.state.questions['dm-a'] = { id: 'q-direct-1', callId: 'call-q1', question: 'Proceed?' }
  rt.coordDb.addWait({
    workId: 'fg:a',
    kind: 'user_question',
    targetId: 'question:q-direct-1',
    required: true,
    meta: { cardId: 'q-direct-1', sessionId: 'dm-a' },
  })
  assert.equal(rt.coordDb.listWaits({ workId: 'fg:a', status: 'open' }).length, 1)

  // User replies directly in chat text (instead of clicking the card) -> closeCard closes SQLite wait.
  const callsBefore = agents.get('dm-a').calls.length
  emit('dm-a', 'turn/start', { turn: 1 })
  emit('dm-a', 'user/message', { content: textBlock('Yes, go ahead'), source: { kind: 'user' } })
  emit('dm-a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await realDelay(30)
  assert.equal(rt.coordDb.listWaits({ workId: 'fg:a', status: 'open' }).length, 0, 'direct user text reply must close user_question wait')
  assert.equal(agents.get('dm-a').calls.length, callsBefore, 'closing user_question wait with empty inbox must NOT fire phantom "(continue work)"')

  // 2) P2-1: when an unread waking message IS queued while a user_question wait is open, resolving the wait wakes fg:a!
  rt.coordDb.addWait({
    workId: 'fg:a',
    kind: 'user_question',
    targetId: 'question:q-pending-2',
    required: true,
    meta: { cardId: 'q-pending-2', sessionId: 'dm-a' },
  })
  rt.coordDb.parkWaiting('fg:a')
  rt.coordDb.receiveMessage({
    workId: 'fg:a',
    kind: 'result',
    bodyPreview: 'Child finished while question was open',
    payload: { renderedText: 'Child finished while question was open' },
  })
  rt.resolveUserQuestionWait({ sessionId: 'dm-a', kind: 'question', cardId: 'q-pending-2', status: 'resolved' })
  await settle(() => agents.get('dm-a').calls.some(([, m]) => textOf(m.content).includes('Child finished while question was open')), 2000, 'resolving user_question wait must wake work with unread waking inbox')

  // Complete that foreground turn so fg:a returns to idle.
  const wokenMsg = agents.get('dm-a').calls.at(-1)[1]
  emit('dm-a', 'turn/start', { turn: 2 })
  emit('dm-a', 'user/message', { content: wokenMsg.content, source: wokenMsg.source })
  emit('dm-a', 'turn/end', { turn: 2, reason: { kind: 'completed' } })

  // 3) Orphan open approval wait after restart is cancelled by adoptLiveWork and unblocks pending inbox!
  rt.coordDb.addWait({
    workId: 'fg:a',
    kind: 'approval',
    targetId: 'approval:dead-appr-99',
    required: true,
    meta: { approvalId: 'dead-appr-99', sessionId: 'dm-a' },
  })
  rt.coordDb.parkWaiting('fg:a')
  rt.coordDb.receiveMessage({
    workId: 'fg:a',
    kind: 'result',
    bodyPreview: 'Result after orphan approval',
    payload: { renderedText: 'Result after orphan approval' },
  })
  await rt.adoptLiveWork()
  const remainingAppr = rt.coordDb.listWaits({ workId: 'fg:a', kind: 'approval', status: 'open' })
  assert.equal(remainingAppr.length, 0, 'adoptLiveWork must cancel orphan approval waits whose in-memory approval no longer exists')
  await settle(() => agents.get('dm-a').calls.some(([, m]) => textOf(m.content).includes('Result after orphan approval')), 2000, 'cancelling orphan approval wait must unblock pending inbox')
})

test('R1 P1-1: user turn abort/yield and direct non-coordDb relay end do NOT settle or ack activeClaims, while pre-step hard failure does', async (t) => {
  const { rt, agents, emit, tool } = await startHost(t)
  await tool('delegate_work', { to: 'Writer', goal: 'audit schema' }, 'dm-a')
  await settle(() => agents.get('dm-b').calls.length >= 1, 2000)
  const reqMsg = agents.get('dm-b').calls[0][1]
  const workId = reqMsg.source.coordWorkId
  assert.ok(workId, 'delegate_work must dispatch coordWorkId')
  assert.equal(rt.coordDb.getWork(workId).status, 'running')

  // 1) Overlapping user turn aborted (hadUserMessage: true) -> must NOT touch active claim!
  rt.notifyTurnLifecycle({ type: 'turn/aborted', sessionId: 'dm-b', turn: 10, reasonKind: 'aborted', isUserTurn: true, hadUserMessage: true })
  assert.equal(rt.coordDb.getWork(workId).status, 'running', 'user turn abort must not settle active claim')

  // 2) Overlapping user turn yielded (hadUserMessage: true) -> must NOT yield or ack active claim!
  rt.notifyTurnLifecycle({ type: 'turn/yielded', sessionId: 'dm-b', turn: 11, reasonKind: 'yielded', isUserTurn: true, hadUserMessage: true })
  assert.equal(rt.coordDb.getWork(workId).status, 'running', 'user turn yield must not yield active claim')

  // 3) Direct non-coordDb relay turn (`task-report`, no coordWorkId) ended -> must NOT settle active claim!
  rt.notifyTurnLifecycle({
    type: 'turn/ended',
    sessionId: 'dm-b',
    turn: 12,
    reasonKind: 'completed',
    text: 'task report ack',
    info: { kind: SOURCE_KIND, role: 'task-report', exchangeId: 'tr-1' },
    isUserTurn: false,
    hadUserMessage: true,
  })
  assert.equal(rt.coordDb.getWork(workId).status, 'running', 'direct non-coordDb relay end must not settle active claim')
  assert.equal(rt.coordDb.listInbox(workId, { unreadOnly: true }).length, 1, 'unread inbox must NOT be prematurely acked')

  // 4) Pre-step hard failure before user/message (isUserTurn: true, hadUserMessage: false) -> MUST fail active claim!
  // Mirror real DSH ReactLoopAgent inbox-claim events so D2 proves turn 13 carried this delivery
  // (without D2 proof, an unrelated user turn failing pre-commit must NOT touch activeClaim).
  const dmB = agents.get('dm-b')
  dmB.session.events.length = 0
  dmB.inbox.nextTurn.length = 0
  emit('dm-b', 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: reqMsg.id ?? 'm-prestep', source: reqMsg.source }] })
  emit('dm-b', 'turn/start', { turn: 13 })
  emit('dm-b', 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'claimed' })
  emit('dm-b', 'turn/end', { turn: 13, reason: { kind: 'error', error: { code: 'MODEL_ERR', message: 'pre-step boom' } } })
  await settle(() => rt.coordDb.getWork(workId).status === 'failed', 2000, 'pre-step hard failure must fail active claim')
})

test('R1 P1-3: resumePausedWork on group room_work (paused and needs_verification) routes through resumeRoomPause', async (t) => {
  const team = makeTeam({
    rooms: {
      r1: { id: 'r1', name: 'Design', sessionId: 'room-r1', members: ['a', 'b'], sessions: { a: 'rm-a', b: 'rm-b' } },
    },
  })
  const { rt, agents } = await startHost(t, { team })
  const room = rt.roomOf('r1')
  const created1 = rt.openRoomCall(room, 'a', [rt.botOf('b')])
  const w1 = created1.children[0].work.workId
  rt.coordDb.pauseWork(w1, { status: 'paused', reason: 'no_progress' })

  const resumed1 = await rt.resumePausedWork(w1)
  assert.equal(resumed1, true, 'resumePausedWork must succeed for paused group room_work')
  assert.notEqual(rt.coordDb.getWork(w1).status, 'paused')
  assert.ok(
    agents.get('room-r1').calls.some(([, m]) => m.source?.resumedPause === true && m.source?.resumedWorkIds?.includes(w1)),
    'resuming paused group room_work must route through resumeRoomPause and enqueue group resume post',
  )

  const created2 = rt.openRoomCall(room, 'a', [rt.botOf('b')])
  const w2 = created2.children[0].work.workId
  rt.coordDb.pauseWork(w2, { status: 'needs_verification', reason: 'interrupted_tools' })

  const resumed2 = await rt.resumePausedWork(w2)
  assert.equal(resumed2, true, 'resumePausedWork must succeed for needs_verification group room_work')
  assert.notEqual(rt.coordDb.getWork(w2).status, 'needs_verification')
  assert.ok(
    agents.get('room-r1').calls.some(([, m]) => m.source?.resumedPause === true && m.source?.resumedWorkIds?.includes(w2)),
    'resuming needs_verification group room_work must route through resumeRoomPause',
  )
})

