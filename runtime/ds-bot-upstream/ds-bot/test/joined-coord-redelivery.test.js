import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as realDelay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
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

async function startHost(t, { team = makeTeam() } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-joined-coord-'))
  const workDir = join(home, 'team')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))

  const ctx = fakeContext()
  const agents = new Map()
  let seq = 0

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
      append(queue, msg) { (queue === 'next-step' ? this.nextStep : this.nextTurn).push(msg) },
      remove(msgId) {
        for (const list of [this.nextStep, this.nextTurn]) {
          const at = list.findIndex(item => item?.id === msgId)
          if (at !== -1) {
            list.splice(at, 1)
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
      followup(message, opts) {
        calls.push(['followup', message, opts])
        inbox.append('next-turn', message)
      },
      steer(message, opts) {
        calls.push(['steer', message, opts])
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

  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => ({ id: 'w1', path: workDir }),
      resolveByPath: async () => ({ id: 'w1', path: workDir }),
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      resolveAgent: async sessionId => ({ agent: agents.get(sessionId) ?? makeAgent(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
      inspect: async sessionId => ({ events: agents.get(sessionId)?.session?.snapshotEvents?.() ?? [] }),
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

  const emit = (id, type, data) => {
    const agent = agents.get(id) ?? makeAgent(id)
    if (type === 'turn/start') agent.status = 'running'
    if (type === 'turn/end') agent.status = 'idle'
    if (type === 'user/message' && data?.source?.exchangeId !== undefined) {
      for (const list of [agent.inbox.nextStep, agent.inbox.nextTurn]) {
        const at = list.findIndex(item => item?.source?.exchangeId === data.source.exchangeId)
        if (at !== -1) list.splice(at, 1)
      }
    }
    const event = { type, seq: ++seq, time: Date.now(), data }
    agent.session.events.push(event)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener(agent.session, event)
    }
  }
  const tool = (name, args, sessionId, exec = {}) => rt.teamTools.find(d => d.name === name)
    .execute(args, { agent: agents.get(sessionId) ?? makeAgent(sessionId), ...exec })

  return { rt, ctx, agents, emit, tool }
}

async function createRealAgentRig(t, { streamHandler, extraTool } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-joined-real-'))
  const workDir = join(home, 'team')
  mkdirSync(workDir, { recursive: true })
  const team = makeTeam()
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))

  const root = new Context()
  await mountAgentLoopTestDependencies(root)

  class TestAdapter extends LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      yield* streamHandler(options)
    }
  }

  root.llm.registerAdapter(['test'], new TestAdapter())
  await mountAgentLoopTestHarness(root)
  if (extraTool !== undefined) root.tools.register(extraTool)

  const agents = new Map()
  for (const bot of Object.values(team.bots)) {
    const agent = await root.agentLoop.create(SessionId(bot.sessionId), {
      provider: 'test',
      model: 'mock',
      cwd: workDir,
    })
    agents.set(bot.sessionId, agent)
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
        resolveAgent: async sessionId => ({ agent: agents.get(sessionId) ?? root.agents.get(sessionId) }),
        selectModel: async () => {},
        page: async () => ({ records: [], hasMore: false }),
        inspect: async sessionId => ({ events: (agents.get(sessionId) ?? root.agents.get(sessionId))?.session?.snapshotEvents?.() ?? [] }),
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
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener(session, event)
    }
  })

  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()

  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name)
    .execute(args, { agent: agents.get(sessionId) })

  return { rt, ctx, root, agents, tool }
}

test('S13-4 (a): coordWorkId delegation joining an aborted user turn redelivers with full generation fields and settles on dedicated turn', async (t) => {
  const { rt, agents, emit, tool } = await startHost(t)

  // Writer is running a user-opened Turn 1.
  emit('dm-b', 'turn/start', { turn: 1 })
  emit('dm-b', 'user/message', { content: textBlock('help me draft release notes'), source: { kind: 'user' } })

  // Chief delegates a coordDb-managed task to Writer while Turn 1 is active.
  await tool('delegate_work', { to: 'Writer', goal: 'audit schema migrations', when: 'now' }, 'dm-a')
  await settle(() => agents.get('dm-b').calls.length >= 1, 2000, 'delegation must dispatch to dm-b')

  const dispatched = agents.get('dm-b').calls[0][1]
  const workId = dispatched.source.coordWorkId
  const claimToken = dispatched.source.coordClaimToken
  const deliveryKey = dispatched.source.coordDeliveryKey
  assert.ok(workId && claimToken && deliveryKey, 'dispatched delegation must carry full coord claim fields')
  assert.equal(dispatched.source.idempotencyKey, deliveryKey)
  assert.equal(rt.coordDb.getWork(workId).status, 'running')

  // The steered delegation commits inside Turn 1 (`entry.joined`), then the user aborts Turn 1.
  emit('dm-b', 'user/message', { content: dispatched.content, source: dispatched.source })
  assert.equal(rt.live.get('dm-b').joined.length, 1, 'delegation must be tracked in entry.joined')

  emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })

  // Must NOT call legacy answer() to Chief and MUST redeliver as deferred followup with full generation fields.
  await settle(() => agents.get('dm-b').calls.length >= 2, 2000, 'joined coordWorkId delegation must redeliver after user turn abort')
  assert.equal(agents.get('dm-a').calls.length, 0, 'aborting unrelated user turn must never send legacy empty/aborted reply to Chief')
  assert.equal(rt.coordDb.getWork(workId).status, 'running', 'work must stay running until its dedicated turn settles')
  assert.equal(rt.hasActiveWorkClaim(workId, claimToken), true, 'active claim must survive until dedicated turn settles')

  const [, deferredMsg, deferredOpts] = agents.get('dm-b').calls[1]
  assert.equal(deferredMsg.source.deferred, true)
  assert.equal(deferredMsg.source.coordWorkId, workId)
  assert.equal(deferredMsg.source.coordClaimToken, claimToken)
  assert.equal(deferredMsg.source.coordDeliveryKey, deliveryKey)
  assert.equal(deferredMsg.source.idempotencyKey, deliveryKey)
  assert.equal(deferredMsg.source.coordThroughSeq, dispatched.source.coordThroughSeq)
  assert.equal(deferredOpts?.idempotencyKey, deliveryKey)

  // Dedicated Turn 2 runs with the deferred delivery and completes cleanly.
  emit('dm-b', 'turn/start', { turn: 2 })
  emit('dm-b', 'user/message', { content: deferredMsg.content, source: deferredMsg.source })
  emit('dm-b', 'assistant/message', assistantText('All schema migrations verified clean.'))
  emit('dm-b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })

  await settle(() => rt.coordDb.getWork(workId).status === 'done', 2000, 'dedicated Turn 2 must settle coordDb work done')
  assert.equal(rt.hasActiveSessionClaim('dm-b'), false, 'active session claim must clear after settlement')
  await settle(() => agents.get('dm-a').calls.some(([, msg]) => textOf(msg.content).includes('All schema migrations verified clean.')), 2000, 'Chief must receive the final delegation receipt')
})

test('S13-4 (a-real): real ReactLoopAgent redelivers joined coordWorkId delegation after user cancel and delivers receipt to caller', async (t) => {
  const toolEntered = Promise.withResolvers()
  const toolRelease = Promise.withResolvers()
  const step2Entered = Promise.withResolvers()
  let writerCall = 0
  const chiefReceived = []

  const rig = await createRealAgentRig(t, {
    extraTool: {
      name: 'hold_step',
      description: 'Test helper tool that holds step 1 open until released',
      parameters: {},
      output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(_args, exec) {
        toolEntered.resolve()
        await new Promise((resolve) => {
          if (exec?.signal?.aborted) { resolve(); return }
          const onAbort = () => resolve()
          exec?.signal?.addEventListener('abort', onAbort, { once: true })
          toolRelease.promise.then(() => {
            exec?.signal?.removeEventListener('abort', onAbort)
            resolve()
          })
        })
        return { ok: true }
      },
    },
    async *streamHandler(options) {
      if (options.sessionId === 'dm-b') {
        writerCall += 1
        if (writerCall === 1) {
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: 0, id: 'tc_hold', name: 'hold_step', argumentsDelta: '{}' }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'tc_hold', name: 'hold_step', arguments: '{}' } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        if (writerCall === 2) {
          // Step 2 of Turn 1: the steered delegation has just committed into Turn 1 (`entry.joined`).
          // Wait until the user cancels Turn 1.
          step2Entered.resolve()
          await new Promise((_, reject) => {
            if (options.signal?.aborted) reject(new Error('aborted'))
            options.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
          return
        }
        // Turn 2: dedicated deferred turn for the joined delegation.
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'Real loop audit passed.' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Real loop audit passed.' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      if (options.sessionId === 'dm-a') {
        chiefReceived.push(options.messages.filter(m => m.role === 'user').map(m => textOf(m.content)).join('\n'))
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: '[PASS]' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '[PASS]' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    },
  })

  const dmB = rig.agents.get('dm-b')
  dmB.followup(createUserMessage({ source: { kind: 'user' }, content: textBlock('user work in progress') }))
  await toolEntered.promise

  // Delegate while Writer's user turn is in step 1 tool execution, steering it into step 2.
  const created = rig.rt.openCall({
    workId: 'w-real-loop-steer',
    parentWorkId: 'fg:a',
    callerBotId: 'a',
    calleeBotId: 'b',
    returnAddr: 'fg:a',
    sessionId: 'dm-b',
    title: 'audit real loop',
    initialMessage: {
      dedupKey: 'call:w-real-loop-steer:request',
      senderAddress: 'fg:a',
      senderBotId: 'a',
      bodyPreview: 'audit real loop',
      payload: {
        role: 'request',
        fromId: 'a',
        fromName: 'Chief',
        toId: 'b',
        text: 'audit real loop',
        exchangeId: 'w-real-loop-steer',
        steer: true,
      },
    },
  })
  const workId = created.work.workId
  await rig.rt.kickScheduler({ botId: 'b', workId })
  await settle(() => dmB.inbox.nextStep.some(m => m?.source?.coordWorkId === workId), 2000, 'steered delegation must enter nextStep')
  const steered = dmB.inbox.nextStep.find(m => m?.source?.coordWorkId === workId)
  const origClaimToken = steered.source.coordClaimToken
  const origDeliveryKey = steered.source.coordDeliveryKey

  // Let step 1 finish so step 2 commits the steered delegation inside Turn 1 (`entry.joined`).
  toolRelease.resolve()
  await step2Entered.promise
  assert.equal(rig.rt.live.get('dm-b')?.joined?.length, 1, 'real DSH turn must record steered delegation in entry.joined')

  // User aborts Turn 1.
  dmB.cancel({ kind: 'user' })

  await settle(() => rig.rt.coordDb.getWork(workId).status === 'done', 5000, 'redelivered Turn 2 must complete and settle work done')
  await settle(() => chiefReceived.some(t => t.includes('Real loop audit passed.')), 4000, 'Chief must receive the real Turn 2 receipt')

  const deferredEvent = dmB.session.snapshotEvents()
    .find(ev => ev.type === 'user/message' && ev.data?.source?.deferred === true && ev.data?.source?.coordWorkId === workId)
  assert.ok(deferredEvent, 'real DSH session log must record deferred redelivery')
  assert.equal(deferredEvent.data.source.coordClaimToken, origClaimToken)
  assert.equal(deferredEvent.data.source.coordDeliveryKey, origDeliveryKey)
  assert.equal(deferredEvent.data.source.idempotencyKey, origDeliveryKey)
})

test('S13-4 (a-nonblocking): coordWorkId delegation joining a user turn with non-blocking failure redelivers and completes on dedicated turn', async (t) => {
  const { rt, agents, emit, tool } = await startHost(t)

  emit('dm-b', 'turn/start', { turn: 1 })
  emit('dm-b', 'user/message', { content: textBlock('summarize user link'), source: { kind: 'user' } })

  await tool('delegate_work', { to: 'Writer', goal: 'check api contract', when: 'now' }, 'dm-a')
  await settle(() => agents.get('dm-b').calls.length >= 1, 2000)
  const dispatched = agents.get('dm-b').calls[0][1]
  const workId = dispatched.source.coordWorkId

  emit('dm-b', 'user/message', { content: dispatched.content, source: dispatched.source })
  emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'SERVER', status: 502, message: 'Bad Gateway' } } })

  await settle(() => agents.get('dm-b').calls.length >= 2, 2000, 'non-blocking user turn failure must redeliver joined coordWorkId work')
  assert.equal(agents.get('dm-a').calls.length, 0, 'non-blocking failure on unrelated user turn must not send legacy failure notice')

  const deferredMsg = agents.get('dm-b').calls[1][1]
  assert.equal(deferredMsg.source.deferred, true)
  assert.equal(deferredMsg.source.coordWorkId, workId)
  assert.equal(deferredMsg.source.coordClaimToken, dispatched.source.coordClaimToken)
  assert.equal(deferredMsg.source.coordDeliveryKey, dispatched.source.coordDeliveryKey)
  assert.equal(deferredMsg.source.idempotencyKey, dispatched.source.coordDeliveryKey)

  emit('dm-b', 'turn/start', { turn: 2 })
  emit('dm-b', 'user/message', { content: deferredMsg.content, source: deferredMsg.source })
  emit('dm-b', 'assistant/message', assistantText('API contract checks out.'))
  emit('dm-b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })

  await settle(() => rt.coordDb.getWork(workId).status === 'done', 2000)
  await settle(() => agents.get('dm-a').calls.some(([, m]) => textOf(m.content).includes('API contract checks out.')), 2000)
})

test('S13-4 (b): completed user turn preserves full coord generation fields on both joined and later redeliveries and blocks stale generation hijack', async (t) => {
  const { rt, agents, emit, tool } = await startHost(t)

  // Real coordDb delegation for `joined` plus a separate `later` reply with coordExactSeq and custom idempotencyKey.
  emit('dm-b', 'turn/start', { turn: 1 })
  emit('dm-b', 'user/message', { content: textBlock('normal user turn'), source: { kind: 'user' } })

  await tool('delegate_work', { to: 'Writer', goal: 'inspect config', when: 'now' }, 'dm-a')
  await settle(() => agents.get('dm-b').calls.length >= 1, 2000)
  const dispatched = agents.get('dm-b').calls[0][1]
  const joinedWorkId = dispatched.source.coordWorkId
  const gen1ClaimToken = dispatched.source.coordClaimToken
  const gen1DeliveryKey = dispatched.source.coordDeliveryKey

  // Emit joined request (augmenting with coordExactSeq to verify passthrough of all 4 fields).
  emit('dm-b', 'user/message', {
    content: dispatched.content,
    source: { ...dispatched.source, coordExactSeq: 4 },
  })

  // Emit a coord-tracked `later` reply carrying coordClaimToken/coordDeliveryKey/idempotencyKey/coordExactSeq.
  const laterWork = rt.coordDb.createWork({
    workId: 'w-later-parent',
    botId: 'b',
    kind: 'task',
    originKind: 'bot',
    status: 'queued',
    sessionId: 'dm-b',
  }).work
  rt.coordDb.receiveMessage({ workId: laterWork.workId, kind: 'result', bodyPreview: 'child ok', wake: true })
  const laterClaim = rt.coordDb.claimReady({ owner: 'test', sessionId: 'dm-b', workId: laterWork.workId })
  const laterAttempt = rt.coordDb.beginDeliveryAttempt({
    workId: laterWork.workId,
    claimToken: laterClaim.claimToken,
    throughSeq: laterClaim.claimedInboxSeq,
    sessionId: 'dm-b',
  })
  emit('dm-b', 'user/message', {
    content: textBlock('[Work completed by Reviewer · closed]\nchild ok'),
    source: {
      kind: SOURCE_KIND,
      form: 'relay',
      role: 'reply',
      exchangeId: 'ex-later-reply-1',
      replyTo: 'w-child-1',
      work: laterWork.workId,
      senderSessionId: 'c',
      senderName: 'Reviewer',
      coordWorkId: laterWork.workId,
      coordThroughSeq: laterClaim.claimedInboxSeq,
      coordExactSeq: 9,
      coordClaimToken: laterClaim.claimToken,
      coordDeliveryKey: laterAttempt.deliveryKey,
      idempotencyKey: laterAttempt.deliveryKey,
    },
  })

  // Also emit a `later` ask_back carrying coordExactSeq + explicit idempotencyKey (without coordDeliveryKey, e.g. group clarification).
  const directWork = rt.coordDb.createWork({
    workId: 'w-later-direct',
    botId: 'b',
    kind: 'room_work',
    originKind: 'group',
    status: 'waiting',
    sessionId: 'dm-b',
  }).work
  emit('dm-b', 'user/message', {
    content: textBlock('[Work · Reviewer asks before continuing]\nNeed clarification'),
    source: {
      kind: SOURCE_KIND,
      form: 'relay',
      role: 'ask_back',
      exchangeId: 'ex-later-ask-1',
      work: directWork.workId,
      askWork: 'w-sub-ask',
      senderSessionId: 'c',
      senderName: 'Reviewer',
      coordWorkId: directWork.workId,
      coordExactSeq: 12,
      idempotencyKey: 'direct-clarify:w-later-direct:12',
    },
  })

  emit('dm-b', 'assistant/message', assistantText('Finished user turn.'))
  emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  await settle(() => agents.get('dm-b').calls.length >= 4, 2000, 'both later items and joined item must redeliver')

  const deferredCalls = agents.get('dm-b').calls.slice(1)
  const laterReplyEntry = deferredCalls.find(([, m]) => m.source?.exchangeId === 'ex-later-reply-1')
  const laterAskEntry = deferredCalls.find(([, m]) => m.source?.exchangeId === 'ex-later-ask-1')
  const joinedEntry = deferredCalls.find(([, m]) => m.source?.coordWorkId === joinedWorkId)

  assert.ok(laterReplyEntry, 'deferred later reply must be delivered')
  assert.equal(laterReplyEntry[1].source.deferred, true)
  assert.equal(laterReplyEntry[1].source.coordWorkId, laterWork.workId)
  assert.equal(laterReplyEntry[1].source.coordThroughSeq, laterClaim.claimedInboxSeq)
  assert.equal(laterReplyEntry[1].source.coordExactSeq, 9)
  assert.equal(laterReplyEntry[1].source.coordClaimToken, laterClaim.claimToken)
  assert.equal(laterReplyEntry[1].source.coordDeliveryKey, laterAttempt.deliveryKey)
  assert.equal(laterReplyEntry[1].source.idempotencyKey, laterAttempt.deliveryKey)
  assert.equal(laterReplyEntry[2]?.idempotencyKey, laterAttempt.deliveryKey)

  assert.ok(laterAskEntry, 'deferred later ask_back must be delivered')
  assert.equal(laterAskEntry[1].source.deferred, true)
  assert.equal(laterAskEntry[1].source.coordWorkId, directWork.workId)
  assert.equal(laterAskEntry[1].source.coordExactSeq, 12)
  assert.equal(laterAskEntry[1].source.idempotencyKey, 'direct-clarify:w-later-direct:12')
  assert.equal(laterAskEntry[2]?.idempotencyKey, 'direct-clarify:w-later-direct:12')

  assert.ok(joinedEntry, 'deferred joined request must be delivered')
  assert.equal(joinedEntry[1].source.deferred, true)
  assert.equal(joinedEntry[1].source.coordWorkId, joinedWorkId)
  assert.equal(joinedEntry[1].source.coordThroughSeq, dispatched.source.coordThroughSeq)
  assert.equal(joinedEntry[1].source.coordExactSeq, 4)
  assert.equal(joinedEntry[1].source.coordClaimToken, gen1ClaimToken)
  assert.equal(joinedEntry[1].source.coordDeliveryKey, gen1DeliveryKey)
  assert.equal(joinedEntry[1].source.idempotencyKey, gen1DeliveryKey)
  assert.equal(joinedEntry[2]?.idempotencyKey, gen1DeliveryKey)

  // Generation protection: if joinedWorkId is paused, resumed, and re-claimed as gen 2,
  // running the stale gen-1 deferred copy must NEVER settle gen 2!
  rt.coordDb.pauseWork(joinedWorkId, { reason: 'manual_pause' })
  rt.coordDb.resumeWork(joinedWorkId, { resumeChain: false })
  const gen2 = rt.coordDb.claimReady({ owner: 'test-gen2', sessionId: 'dm-b', workId: joinedWorkId })
  const gen2Attempt = rt.coordDb.beginDeliveryAttempt({
    workId: joinedWorkId,
    claimToken: gen2.claimToken,
    throughSeq: gen2.claimedInboxSeq,
    sessionId: 'dm-b',
  })
  assert.notEqual(gen2.claimToken, gen1ClaimToken)
  assert.notEqual(gen2Attempt.deliveryKey, gen1DeliveryKey)

  emit('dm-b', 'turn/start', { turn: 2 })
  emit('dm-b', 'user/message', { content: joinedEntry[1].content, source: joinedEntry[1].source })
  emit('dm-b', 'assistant/message', assistantText('stale gen1 answer'))
  emit('dm-b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })

  const afterStale = rt.coordDb.getWork(joinedWorkId)
  assert.equal(afterStale.status, 'running', 'gen-1 deferred copy carrying preserved claimToken/deliveryKey must never settle gen 2')
  assert.equal(afterStale.claimToken, gen2.claimToken)
  assert.equal(afterStale.activeDeliveryKey, gen2Attempt.deliveryKey)
})

test('S13-4 (c): non-coord legacy joined delegations preserve original abort, failure, and completion contracts', async (t) => {
  const { agents, emit } = await startHost(t)

  // 1) Aborted user turn with legacy joined request -> answers sender with stopped text, does NOT redeliver.
  emit('dm-b', 'turn/start', { turn: 1 })
  emit('dm-b', 'user/message', { content: textBlock('user chat 1'), source: { kind: 'user' } })
  emit('dm-b', 'user/message', {
    content: textBlock('[Work from Chief]\nlegacy abort check'),
    source: { kind: SOURCE_KIND, form: 'relay', role: 'request', exchangeId: 'legacy-abort-1', senderSessionId: 'a', senderName: 'Chief' },
  })
  emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })

  await settle(() => agents.get('dm-a').calls.some(([, m]) => m.source?.replyTo === 'legacy-abort-1'), 2000, 'legacy abort must answer sender')
  assert.equal(agents.get('dm-b').calls.some(([, m]) => m.source?.exchangeId === 'legacy-abort-1' && m.source?.deferred === true), false, 'legacy abort must not redeliver')
  const abortReply = agents.get('dm-a').calls.find(([, m]) => m.source?.replyTo === 'legacy-abort-1')[1]
  assert.match(textOf(abortReply.content), /was stopped before it could answer/)

  // 2) Failed user turn with legacy joined request -> answers sender with failure text, does NOT redeliver.
  emit('dm-b', 'turn/start', { turn: 2 })
  emit('dm-b', 'user/message', { content: textBlock('user chat 2'), source: { kind: 'user' } })
  emit('dm-b', 'user/message', {
    content: textBlock('[Work from Chief]\nlegacy fail check'),
    source: { kind: SOURCE_KIND, form: 'relay', role: 'request', exchangeId: 'legacy-fail-1', senderSessionId: 'a', senderName: 'Chief' },
  })
  emit('dm-b', 'turn/end', { turn: 2, reason: { kind: 'error', error: { code: 'SERVER', status: 500, message: 'boom' } } })

  await settle(() => agents.get('dm-a').calls.some(([, m]) => m.source?.replyTo === 'legacy-fail-1'), 2000, 'legacy fail must answer sender')
  assert.equal(agents.get('dm-b').calls.some(([, m]) => m.source?.exchangeId === 'legacy-fail-1' && m.source?.deferred === true), false, 'legacy fail must not redeliver')
  const failReply = agents.get('dm-a').calls.find(([, m]) => m.source?.replyTo === 'legacy-fail-1')[1]
  assert.match(textOf(failReply.content), /could not answer your message/)

  // 3) Completed user turn with legacy joined request -> redelivers without fabricating coord* fields.
  emit('dm-b', 'turn/start', { turn: 3 })
  emit('dm-b', 'user/message', { content: textBlock('user chat 3'), source: { kind: 'user' } })
  emit('dm-b', 'user/message', {
    content: textBlock('[Work from Chief]\nlegacy ok check'),
    source: { kind: SOURCE_KIND, form: 'relay', role: 'request', exchangeId: 'legacy-ok-1', senderSessionId: 'a', senderName: 'Chief' },
  })
  emit('dm-b', 'assistant/message', assistantText('done'))
  emit('dm-b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })

  await settle(() => agents.get('dm-b').calls.some(([, m]) => m.source?.exchangeId === 'legacy-ok-1' && m.source?.deferred === true), 2000, 'legacy complete must redeliver')
  const okRedeliver = agents.get('dm-b').calls.find(([, m]) => m.source?.exchangeId === 'legacy-ok-1' && m.source?.deferred === true)[1]
  assert.equal(okRedeliver.source.coordWorkId, undefined)
  assert.equal(okRedeliver.source.coordClaimToken, undefined)
  assert.equal(okRedeliver.source.coordDeliveryKey, undefined)
  assert.equal(okRedeliver.source.coordExactSeq, undefined)
  assert.equal(okRedeliver.source.idempotencyKey, 'legacy-ok-1')
})

test('S13-4 (d1): disposed turn does not redeliver joined/later coord works and releases in-memory claim cleanly without stopping coordDb work', async (t) => {
  const { rt, agents, emit, tool } = await startHost(t)

  emit('dm-b', 'turn/start', { turn: 1 })
  emit('dm-b', 'user/message', { content: textBlock('user turn before dispose'), source: { kind: 'user' } })

  await tool('delegate_work', { to: 'Writer', goal: 'work during dispose', when: 'now' }, 'dm-a')
  await settle(() => agents.get('dm-b').calls.length >= 1, 2000)
  const dispatched = agents.get('dm-b').calls[0][1]
  const workId = dispatched.source.coordWorkId

  emit('dm-b', 'user/message', { content: dispatched.content, source: dispatched.source })
  emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'disposed' } } })

  await realDelay(40)
  assert.equal(agents.get('dm-b').calls.length, 1, 'disposed turn must NOT redeliver joined coord work')
  assert.equal(agents.get('dm-a').calls.length, 0, 'disposed turn must NOT send legacy reply to caller')
  assert.equal(rt.hasActiveSessionClaim('dm-b'), false, 'disposed turn must release in-memory session claim')
  assert.equal(rt.hasActiveWorkClaim(workId), false, 'disposed turn must release in-memory work claim')
  assert.equal(rt.coordDb.getWork(workId).status, 'running', 'disposed turn must preserve durable running status for restart recovery')

  // Same boundary for `later` with coordWorkId on a disposed turn.
  const laterWork = rt.coordDb.createWork({
    workId: 'w-later-disposed',
    botId: 'c',
    kind: 'task',
    originKind: 'bot',
    status: 'queued',
    sessionId: 'dm-c',
  }).work
  rt.coordDb.receiveMessage({ workId: laterWork.workId, kind: 'result', bodyPreview: 'child res', wake: true })
  await rt.kickScheduler({ botId: 'c', workId: laterWork.workId })
  await settle(() => agents.get('dm-c').calls.length >= 1, 2000)
  const laterDispatched = agents.get('dm-c').calls[0][1]
  assert.equal(rt.hasActiveWorkClaim(laterWork.workId, laterDispatched.source.coordClaimToken), true)

  emit('dm-c', 'turn/start', { turn: 1 })
  emit('dm-c', 'user/message', { content: textBlock('user turn on c before dispose'), source: { kind: 'user' } })
  emit('dm-c', 'user/message', { content: laterDispatched.content, source: laterDispatched.source })
  assert.equal(rt.live.get('dm-c').later.length, 1)
  emit('dm-c', 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'disposed' } } })

  await realDelay(40)
  assert.equal(agents.get('dm-c').calls.length, 1, 'disposed turn must NOT redeliver later coord work')
  assert.equal(rt.hasActiveSessionClaim('dm-c'), false, 'disposed turn must release later coord active claim')
  assert.equal(rt.coordDb.getWork(laterWork.workId).status, 'running')
})

test('S13-4 (d2): blocking (AUTH) and paused (TURN_PAUSED_LOOP) user turn failures settle joined coord work without redelivery or orphan running claim', async (t) => {
  const { rt, agents, emit, tool } = await startHost(t)

  // Case 1: BLOCKING_CODES (AUTH)
  emit('dm-b', 'turn/start', { turn: 1 })
  emit('dm-b', 'user/message', { content: textBlock('user prompt hits auth'), source: { kind: 'user' } })
  await tool('delegate_work', { to: 'Writer', goal: 'blocked auth task', when: 'now' }, 'dm-a')
  await settle(() => agents.get('dm-b').calls.length >= 1, 2000)
  const authMsg = agents.get('dm-b').calls[0][1]
  const authWorkId = authMsg.source.coordWorkId

  emit('dm-b', 'user/message', { content: authMsg.content, source: authMsg.source })
  emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'AUTH', status: 401, message: 'invalid api key' } } })

  await settle(() => rt.coordDb.getWork(authWorkId).status === 'failed', 2000, 'blocking AUTH failure must settle joined coord work failed')
  assert.equal(rt.coordDb.getWork(authWorkId).error?.code, 'AUTH')
  assert.equal(rt.hasActiveSessionClaim('dm-b'), false, 'blocking failure must not leave orphan active session claim')
  assert.equal(rt.hasActiveWorkClaim(authWorkId), false, 'blocking failure must not leave orphan active work claim')
  await realDelay(30)
  assert.equal(agents.get('dm-b').calls.length, 1, 'blocking AUTH failure must NOT redeliver to blocked Bot')
  await settle(() => agents.get('dm-a').calls.some(([, m]) => textOf(m.content).includes('AUTH')), 2000, 'caller Bot A must be notified of AUTH failure')

  // Complete Chief's foreground turn for Case 1 so fg:a can receive Case 2's notice.
  const authNotice = agents.get('dm-a').calls.at(-1)[1]
  emit('dm-a', 'turn/start', { turn: 1 })
  emit('dm-a', 'user/message', { content: authNotice.content, source: authNotice.source })
  emit('dm-a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // Case 2: PAUSED_CODES (TURN_PAUSED_LOOP)
  const dmACallsBeforePause = agents.get('dm-a').calls.length
  const dmBCallsBeforePause = agents.get('dm-b').calls.length
  emit('dm-b', 'turn/start', { turn: 2 })
  emit('dm-b', 'user/message', { content: textBlock('user prompt hits loop pause'), source: { kind: 'user' } })
  await tool('delegate_work', { to: 'Writer', goal: 'loop pause task', when: 'now' }, 'dm-a')
  await settle(() => agents.get('dm-b').calls.length > dmBCallsBeforePause, 2000)
  const pauseMsg = agents.get('dm-b').calls.at(-1)[1]
  const pauseWorkId = pauseMsg.source.coordWorkId

  emit('dm-b', 'user/message', { content: pauseMsg.content, source: pauseMsg.source })
  emit('dm-b', 'turn/end', { turn: 2, reason: { kind: 'error', error: { code: 'TURN_PAUSED_LOOP', message: 'Paused after repeated tool errors' } } })

  await settle(() => rt.coordDb.getWork(pauseWorkId).status === 'failed', 2000, 'TURN_PAUSED_LOOP must settle joined coord work failed')
  assert.equal(rt.coordDb.getWork(pauseWorkId).error?.code, 'TURN_PAUSED_LOOP')
  assert.equal(rt.hasActiveSessionClaim('dm-b'), false, 'TURN_PAUSED_LOOP must not leave orphan active claim')
  await realDelay(30)
  assert.equal(agents.get('dm-b').calls.length, dmBCallsBeforePause + 1, 'TURN_PAUSED_LOOP must NOT auto-wake paused Bot')
  await settle(() => agents.get('dm-a').calls.length > dmACallsBeforePause, 2000, 'caller Bot A must receive failure notice')

  // Case 3: `later` coord work on a user turn failing with BLOCKING_CODES (LOCAL_AGENT_QUOTA)
  const laterQuotaWork = rt.coordDb.createWork({
    workId: 'w-later-quota',
    botId: 'c',
    kind: 'task',
    originKind: 'bot',
    status: 'queued',
    sessionId: 'dm-c',
  }).work
  rt.coordDb.receiveMessage({ workId: laterQuotaWork.workId, kind: 'result', bodyPreview: 'child done', wake: true })
  await rt.kickScheduler({ botId: 'c', workId: laterQuotaWork.workId })
  await settle(() => agents.get('dm-c').calls.length >= 1, 2000)
  const laterQuotaMsg = agents.get('dm-c').calls[0][1]

  emit('dm-c', 'turn/start', { turn: 1 })
  emit('dm-c', 'user/message', { content: textBlock('user turn hits quota'), source: { kind: 'user' } })
  emit('dm-c', 'user/message', { content: laterQuotaMsg.content, source: laterQuotaMsg.source })
  assert.equal(rt.live.get('dm-c').later.length, 1)
  emit('dm-c', 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'LOCAL_AGENT_QUOTA', message: 'quota exhausted' } } })

  await settle(() => rt.coordDb.getWork(laterQuotaWork.workId).status === 'failed', 2000, 'blocking quota failure must settle later coord work instead of stranding')
  assert.equal(rt.coordDb.getWork(laterQuotaWork.workId).error?.code, 'LOCAL_AGENT_QUOTA')
  assert.equal(rt.hasActiveSessionClaim('dm-c'), false, 'blocking failure must release later coord active claim')
  await realDelay(30)
  assert.equal(agents.get('dm-c').calls.length, 1, 'blocking failure must NOT redeliver later coord work to blocked Bot')
})

test('S13-4 (d3): cancelled/paused joined coord work is never redelivered, and pre-enqueue redelivery error settles claim instead of stranding', async (t) => {
  const { rt, agents, emit, tool } = await startHost(t)

  // 1) Cancelled work during user turn -> skipped on abort/complete (never redelivered).
  emit('dm-b', 'turn/start', { turn: 1 })
  emit('dm-b', 'user/message', { content: textBlock('user turn 1'), source: { kind: 'user' } })
  await tool('delegate_work', { to: 'Writer', goal: 'will be cancelled', when: 'now' }, 'dm-a')
  await settle(() => agents.get('dm-b').calls.length >= 1, 2000)
  const cancelledMsg = agents.get('dm-b').calls[0][1]
  const cancelledWorkId = cancelledMsg.source.coordWorkId
  emit('dm-b', 'user/message', { content: cancelledMsg.content, source: cancelledMsg.source })

  rt.coordDb.stopWork(cancelledWorkId, { reason: 'user cancelled', by: 'user' })
  emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  await realDelay(40)
  assert.equal(agents.get('dm-b').calls.length, 1, 'stopped coord work must not redeliver after turn abort')

  // 2) Paused work during user turn -> skipped on complete (never redelivered).
  const callsBeforePaused = agents.get('dm-b').calls.length
  emit('dm-b', 'turn/start', { turn: 2 })
  emit('dm-b', 'user/message', { content: textBlock('user turn 2'), source: { kind: 'user' } })
  await tool('delegate_work', { to: 'Writer', goal: 'will be paused', when: 'now' }, 'dm-a')
  await settle(() => agents.get('dm-b').calls.length > callsBeforePaused, 2000)
  const pausedMsg = agents.get('dm-b').calls.at(-1)[1]
  const pausedWorkId = pausedMsg.source.coordWorkId
  emit('dm-b', 'user/message', { content: pausedMsg.content, source: pausedMsg.source })

  rt.coordDb.pauseWork(pausedWorkId, { reason: 'manual_pause' })
  emit('dm-b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await realDelay(40)
  assert.equal(agents.get('dm-b').calls.length, callsBeforePaused + 1, 'paused coord work must not redeliver')

  // 3) Pre-enqueue failure during deferred redelivery -> releases activeClaims and settles coordDb instead of stranding.
  const callsBeforeErr = agents.get('dm-b').calls.length
  emit('dm-b', 'turn/start', { turn: 3 })
  emit('dm-b', 'user/message', { content: textBlock('user turn 3'), source: { kind: 'user' } })
  await tool('delegate_work', { to: 'Writer', goal: 'redelivery throws', when: 'now' }, 'dm-a')
  await settle(() => agents.get('dm-b').calls.length > callsBeforeErr, 2000)
  const errMsg = agents.get('dm-b').calls.at(-1)[1]
  const errWorkId = errMsg.source.coordWorkId
  emit('dm-b', 'user/message', { content: errMsg.content, source: errMsg.source })

  const origDeliver = rt.deliver
  rt.deliver = async (req) => {
    if (req?.deferred === true && req.coordWorkId === errWorkId) {
      throw Object.assign(new Error('session vanished'), { code: 'session/not-found', delivered: false })
    }
    return origDeliver(req)
  }
  try {
    emit('dm-b', 'turn/end', { turn: 3, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    await settle(() => rt.coordDb.getWork(errWorkId).status === 'failed', 2000, 'pre-enqueue redelivery error must settle work instead of stranding')
    assert.equal(rt.hasActiveSessionClaim('dm-b'), false, 'pre-enqueue redelivery error must release active claim')
  } finally {
    rt.deliver = origDeliver
  }
})

test('S13-4 (d4): preserved coordDeliveryKey/idempotencyKey grants abortWorkExecution cancel authority over the deferred Turn 2', async (t) => {
  const { rt, agents, emit, tool } = await startHost(t)

  emit('dm-b', 'turn/start', { turn: 1 })
  emit('dm-b', 'user/message', { content: textBlock('user turn before cancel'), source: { kind: 'user' } })
  await tool('delegate_work', { to: 'Writer', goal: 'cancellable deferred work', when: 'now' }, 'dm-a')
  await settle(() => agents.get('dm-b').calls.length >= 1, 2000)
  const dispatched = agents.get('dm-b').calls[0][1]
  const workId = dispatched.source.coordWorkId

  emit('dm-b', 'user/message', { content: dispatched.content, source: dispatched.source })
  emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })

  await settle(() => agents.get('dm-b').calls.length >= 2, 2000)
  const deferredMsg = agents.get('dm-b').calls[1][1]

  // Turn 2 commits the deferred delivery; cancelling the work MUST cancel Turn 2.
  emit('dm-b', 'turn/start', { turn: 2 })
  emit('dm-b', 'user/message', { content: deferredMsg.content, source: deferredMsg.source })
  const res = await rt.abortWorkExecution(workId, { reason: 'user cancelled on Turn 2', by: 'user' })
  assert.equal(rt.coordDb.getWork(workId).status, 'stopped')
  assert.deepEqual(res.cancelledTurns, [{ sessionId: 'dm-b', turn: 2 }], 'preserved delivery key must authorize cancelling deferred Turn 2')
  assert.equal(agents.get('dm-b').calls.some(([kind]) => kind === 'cancel'), true)
})

test('S13-4 (d5): unrecoverable failures do not silently drop room_work later items, claimless joined items, or cross-session claims', async (t) => {
  const { rt, agents, emit } = await startHost(t)

  // 1) A `room_work` later clarification (no claimToken, status waiting) on an AUTH-failing turn
  // must NOT be silently swallowed by `settleBlockedCoordDelivery`: it still falls back to redelivery.
  const roomWork = rt.coordDb.createWork({
    workId: 'w-room-clarify-1',
    botId: 'b',
    kind: 'room_work',
    originKind: 'group',
    status: 'waiting',
    sessionId: 'dm-b',
  }).work
  emit('dm-b', 'turn/start', { turn: 1 })
  emit('dm-b', 'user/message', { content: textBlock('user turn fails auth'), source: { kind: 'user' } })
  emit('dm-b', 'user/message', {
    content: textBlock('[Work · Reviewer asks]\nclarify room step'),
    source: {
      kind: SOURCE_KIND,
      form: 'relay',
      role: 'ask_back',
      exchangeId: 'ex-room-clarify-1',
      work: roomWork.workId,
      senderSessionId: 'c',
      senderName: 'Reviewer',
      coordWorkId: roomWork.workId,
      coordExactSeq: 5,
      idempotencyKey: 'room-clarify:5',
    },
  })
  // 2) A claimless waiting coord `joined` request on an AUTH-failing turn cannot be settled via
  // `settleUnadmittedDelivery`; it must fall back to legacy `answer()` instead of being dropped.
  const claimlessWork = rt.coordDb.createWork({
    workId: 'w-claimless-joined-1',
    botId: 'b',
    kind: 'task',
    originKind: 'bot',
    status: 'waiting',
    sessionId: 'dm-b',
  }).work
  emit('dm-b', 'user/message', {
    content: textBlock('[Work from Chief]\nclaimless follow-up'),
    source: {
      kind: SOURCE_KIND,
      form: 'relay',
      role: 'request',
      exchangeId: 'ex-claimless-joined-1',
      senderSessionId: 'a',
      senderName: 'Chief',
      coordWorkId: claimlessWork.workId,
      coordExactSeq: 7,
    },
  })
  // 3) A running coord work whose sessionId belongs to ANOTHER session (`dm-c`) must NOT be settled
  // when `dm-b` fails with AUTH (cross-session guard).
  const otherSessionWork = rt.coordDb.createWork({
    workId: 'w-other-session-1',
    botId: 'c',
    kind: 'task',
    originKind: 'bot',
    status: 'queued',
    sessionId: 'dm-c',
  }).work
  rt.coordDb.receiveMessage({ workId: otherSessionWork.workId, kind: 'result', bodyPreview: 'ok', wake: true })
  const otherClaim = rt.coordDb.claimReady({ owner: 'test', sessionId: 'dm-c', workId: otherSessionWork.workId })
  emit('dm-b', 'user/message', {
    content: textBlock('[Work · Reviewer]\nother session item'),
    source: {
      kind: SOURCE_KIND,
      form: 'relay',
      role: 'reply',
      exchangeId: 'ex-other-session-1',
      replyTo: 'w-sub',
      work: otherSessionWork.workId,
      senderSessionId: 'c',
      senderName: 'Reviewer',
      coordWorkId: otherSessionWork.workId,
      coordClaimToken: otherClaim.claimToken,
    },
  })

  emit('dm-b', 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'AUTH', status: 401, message: 'bad key' } } })

  // room_work later item was redelivered (not silently dropped).
  await settle(() => agents.get('dm-b').calls.some(([, m]) => m.source?.exchangeId === 'ex-room-clarify-1' && m.source?.deferred === true), 2000, 'room_work later item must redeliver instead of being dropped')
  // claimless joined item fell back to legacy answer() to Chief (not silently dropped).
  await settle(() => agents.get('dm-a').calls.some(([, m]) => m.source?.replyTo === 'ex-claimless-joined-1'), 2000, 'claimless joined item must fall back to legacy answer()')
  // cross-session work on dm-c was NOT settled failed by dm-b's failure.
  assert.equal(rt.coordDb.getWork(otherSessionWork.workId).status, 'running', 'other-session running work must not be settled by unrelated session failure')
})
