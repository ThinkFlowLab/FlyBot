import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { ToolResultPruner } from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { createUserMessage, LlmAdapter, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import * as llmRetry from '@deepseek-ai/dsh-llm-retry'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createRuntime } from '../index.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { output } from '../src/host/tools.js'
import { fakeContext } from './fake-ctx.js'

const NOTE_SECTIONS = ['Goals', 'Constraints and preferences', 'Progress', 'Decisions', 'Facts to keep', 'Open threads', 'Next step', 'Where to look']
const validNote = marker => NOTE_SECTIONS.map(name => `## ${name}\n- ${marker}`).join('\n\n')

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  return predicate()
}

async function bootRealDshBot(t, {
  contextWindow = 50_000,
  defaultMaxTokens = 4_000,
  checkRatio = 0.4,
  withPruner = true,
  withPersistence = false,
  withReasoning = true,
  effortsList,
  alwaysRetry = false,
  rooms = {},
  prunerConfig,
  onTurn,
  onSteward,
  onCheckpoint,
  onNote,
  toolExecute,
  config = {},
} = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-pr1-ctx-')))
  const root = new Context()
  if (withPersistence) {
    const sessionsDir = join(home, 'sessions')
    mkdirSync(sessionsDir, { recursive: true })
    await root.plugin(JsonlPersistence, { root: sessionsDir, compression: 'none' })
  }
  await mountAgentLoopTestDependencies(root)
  await root.plugin(TokenMeter)
  if (withPruner) await root.plugin(ToolResultPruner, prunerConfig ?? {})
  await root.plugin(BasicCompactionEngine)

  const calls = []
  const archived = []
  let partCounter = 0

  class RealContractAdapter extends LlmAdapter {
    providerInfo() { return { id: 'mock', name: 'mock' } }
    providerRetryPolicy(provider) {
      return alwaysRetry ? resolveRetryPolicy({ mode: 'always' }, provider) : super.providerRetryPolicy(provider)
    }
    async listModels() { return [{ id: 'm', name: 'm', inputModalities: ['text'] }] }
    async resolveModel(provider, id) {
      return {
        provider,
        id,
        name: id,
        inputModalities: ['text'],
        context: { contextWindow },
        defaultMaxTokens,
        ...(withReasoning ? { reasoning: {
          defaultEffort: 'high',
          efforts: effortsList ?? [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }],
        } } : {}),
      }
    }
    async *stream(req) {
      const sys = req.system ?? ''
      if (['compaction', 'handoff', 'steward'].includes(req.purpose)) {
        const lastText = (req.messages?.at(-1)?.content ?? []).map(b => b.text ?? '').join('\n')
        const isSteward = sys.includes('context steward')
        const isNote = !isSteward && /handoff note/i.test(lastText)
        const kind = isSteward ? 'steward' : isNote ? 'note' : 'checkpoint'
        const record = {
          kind,
          reasoningEffort: req.reasoningEffort,
          maxTokens: req.maxTokens,
          tools: req.tools,
          messages: req.messages,
        }
        calls.push(record)
        let reply
        if (isSteward && onSteward) reply = await onSteward(record, calls)
        else if (isNote && onNote) reply = await onNote(record, calls)
        else if (!isSteward && !isNote && onCheckpoint) reply = await onCheckpoint(record, calls)
        else if (isSteward) reply = { text: JSON.stringify({ action: 'compact', reason: 'continue' }) }
        else if (isNote) reply = { text: validNote('real-note') }
        else reply = { text: '- Done: earlier turns summarized cleanly\n- Remaining: continue active task' }

        if (reply?.error) {
          yield { type: 'finish', reason: { kind: 'error', failure: reply.error } }
          return
        }
        const text = reply?.text ?? ''
        yield { type: 'block-start', index: 0, blockType: 'text' }
        if (text !== '') yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        if (reply?.usage) yield { type: 'usage', usage: reply.usage }
        yield { type: 'finish', reason: { kind: reply?.finishKind ?? 'stop' } }
        return
      }
      const step = calls.filter(c => c.kind === 'turn').length + 1
      calls.push({ kind: 'turn', step, sessionId: req.sessionId, messages: req.messages })
      const plan = await onTurn(step, req)
      if (plan.error) {
        yield { type: 'finish', reason: { kind: 'error', failure: plan.error } }
        return
      }
      if (plan.toolCall) {
        yield { type: 'block-start', index: 0, blockType: 'tool-call', id: plan.toolCall.id, name: plan.toolCall.name }
        yield {
          type: 'block-end',
          index: 0,
          block: { type: 'tool-call', id: plan.toolCall.id, name: plan.toolCall.name, arguments: JSON.stringify(plan.toolCall.args ?? {}) },
        }
      } else {
        const text = plan.text ?? `reply ${step}`
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      }
      if (plan.usage) yield { type: 'usage', usage: plan.usage }
      yield { type: 'finish', reason: { kind: plan.toolCall ? 'tool-calls' : 'stop' } }
    }
  }

  root.llm.registerAdapter(['mock'], new RealContractAdapter())
  if (alwaysRetry) await root.plugin(llmRetry).await()
  await mountAgentLoopTestHarness(root)
  const { agents, tools } = await new Promise(resolve => root.inject(['agents', 'tools'], resolve))
  tools.register(defineTool({
    name: 'inspect_file',
    description: 'Inspect a file path',
    parameters: { path: { type: 'string', description: 'File path to inspect' } },
    output,
    execute: async args => (toolExecute ? toolExecute(args) : `inspected ${args.path}: ok`),
  }))

  root.provide('sessionTitle', { setTitle: async () => {}, rename: async () => {} })
  root.provide('workspaceRegistry', {
    archiveSession: async id => { archived.push(String(id)) },
    unarchiveSession: async () => {},
    resolveByPath: async () => ({ id: 'ws-1', path: home }),
    create: async () => ({ id: 'ws-1', path: home }),
    get: () => ({ id: 'ws-1', path: home }),
    list: () => [{ id: 'ws-1', path: home }],
    listAll: async () => [{ id: 'ws-1', path: home }],
  })
  root.provide('connection', { fetch: { register: () => () => {} } })
  root.provide('sessionController', {
    resolveAgent: async id => ({ agent: agents.get(id) }),
    selectModel: async () => {},
    page: async ({ address, beforeSeq, throughSeq, maxMessages = 200 }) => {
      const events = agents.get(address.sessionId)?.session?.snapshotEvents?.() ?? []
      const filtered = events.filter(ev =>
        (throughSeq === undefined || ev.seq <= throughSeq)
        && (beforeSeq === undefined || ev.seq < beforeSeq))
      const slice = filtered.slice(-maxMessages)
      return { records: slice.map(event => ({ event })), hasMore: filtered.length > slice.length }
    },
    create: async ({ cwd }) => {
      const id = `part-${++partCounter}`
      const created = await agents.create({
        sessionId: id,
        agentOptions: { provider: 'mock', model: 'm', maxTokens: defaultMaxTokens, reasoningEffort: 'high' },
        meta: { cwd: cwd ?? home },
      })
      return { sessionId: id, agent: created.agent }
    },
  })
  await new Promise(resolve => root.inject(['sessionTitle', 'workspaceRegistry', 'connection', 'sessionController'], resolve))

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['m1'],
    revision: 1,
    bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', instructions: '', createdAt: 1, model: 'mock/m' } },
    rooms,
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const rt = createRuntime(root, { home, checkRatio, scheduleAttachWaitMs: 0, ...config })
  await rt.load()
  const { agent } = await agents.create({
    sessionId: 'm1',
    agentOptions: { provider: 'mock', model: 'm', maxTokens: defaultMaxTokens, reasoningEffort: 'high' },
    meta: { cwd: home },
  })
  t.after(async () => {
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  const runTurn = async (text, targetAgent = agent, source = { kind: 'user' }) => {
    const done = new Promise((resolve) => {
      const off = root.on('agent/status', ({ agent: a, status }) => {
        if (a.id === targetAgent.id && status === 'idle') { off(); resolve() }
      })
    })
    targetAgent.followup(createUserMessage({ content: [{ type: 'text', text }], source }))
    await done
  }

  return { root, rt, agent, agents, calls, archived, runTurn, home }
}

for (const kind of ['chat', 'group', 'persistent provider failure']) {
  test(`real DSH repairs an unsupported explicit thinking level in ${kind}`, { timeout: 8_000 }, async (t) => {
    const group = kind === 'group'
    const persistent = kind === 'persistent provider failure'
    const failure = { code: 'UNSUPPORTED_REASONING_EFFORT', message: 'effort refused without an explicit selection' }
    const { root, rt, agent, agents, calls } = await bootRealDshBot(t, {
      withReasoning: false,
      alwaysRetry: persistent,
      withPersistence: true,
      rooms: group ? { room: { id: 'room', name: 'Team', members: ['m1'], sessions: { m1: 'member' }, log: [], seen: {}, seq: 0 } } : {},
      onTurn: async () => persistent ? { error: failure } : { text: 'recovered reply' },
    })
    const route = { provider: 'mock', model: 'm' }
    const target = group ? (await agents.create({ sessionId: 'member', agentOptions: route, meta: { cwd: agent.session.header.cwd } })).agent : agent
    const replies = []
    const failures = []
    const settled = []
    if (group) rt.roomWaiters.set('effort-room', {
      sessionId: target.id, touch() {}, say: value => replies.push(value), resolve: value => settled.push(value), fail: value => failures.push(value),
    })
    target.model.select({ ...route, reasoningEffort: 'high' })
    const message = createUserMessage({
      content: [{ type: 'text', text: 'original input' }],
      source: group ? { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'room', exchangeId: 'effort-room' } : { kind: 'user' },
    })
    target.followup(message)
    const queued = createUserMessage({ content: [{ type: 'text', text: 'queued for later' }], source: { kind: 'user' } })
    if (persistent) {
      assert.equal(root.llm.providerRetryPolicy(route.provider).mode, 'always')
      target.inbox.append('next-turn', queued)
    }
    await target.whenIdle()
    assert.equal(await waitFor(() => calls.some(call => call.kind === 'turn')), true, 'one repaired attempt reaches the adapter')
    await target.whenIdle()
    assert.deepEqual(target.model.current(), route)
    const events = target.session.snapshotEvents()
    const ends = events.filter(event => event.type === 'turn/end').map(event => event.data.reason)
    assert.deepEqual(ends.map(reason => reason.kind), ['error', persistent ? 'error' : 'completed'])
    assert.equal(ends[0].error.code, failure.code)
    assert.equal(calls.filter(call => call.kind === 'turn').length, 1)
    assert.equal(events.filter(event => event.type === 'user/message' && event.data.id === message.id).length, 1)
    assert.equal(events.filter(event => event.type === 'model/selection' && event.data.reasoningEffort === undefined).length, 1)
    if (group) {
      assert.deepEqual(failures, [])
      assert.equal(settled.length, 1)
      assert.deepEqual([...replies, ...settled].filter(Boolean), ['recovered reply'])
      assert.equal(rt.roomWaiters.has('effort-room'), false)
    }
    if (persistent) {
      assert.equal(rt.state.bots.m1.failures?.[target.id]?.code, failure.code)
      assert.deepEqual(target.inbox.nextTurn.map(item => item.id), [queued.id])
    }
    await root.sessions.flush(target.session)
    const disk = await root.sessionPersistence.open(target.id, 'read')
    try {
      const { events: recorded } = await disk.read()
      assert.deepEqual(recorded.findLast(event => event.type === 'model/selection').data, route)
    } finally {
      await disk.close()
    }
  })
}

for (const stop of ['pinned group Stop', 'ordinary cancellation', 'rejected replay']) {
  test(`real DSH ${stop} terminates an effort recovery without admitting the input`, { timeout: 8_000 }, async (t) => {
    const { root, rt, agent, agents, calls } = await bootRealDshBot(t, {
      withReasoning: false,
      rooms: { room: { id: 'room', name: 'Team', members: ['m1'], sessions: { m1: 'member' }, log: [], seen: {}, seq: 0 } },
      onTurn: async () => ({ text: 'unexpected reply after Stop' }),
    })
    const route = { provider: 'mock', model: 'm' }
    const { agent: member } = await agents.create({ sessionId: 'member', agentOptions: route, meta: { cwd: agent.session.header.cwd } })
    const terminals = []
    rt.roomWaiters.set('stopped-effort-room', {
      sessionId: member.id, touch() {}, say() {}, resolve: value => terminals.push(value), fail: value => terminals.push(value),
    })
    const unrelatedWaiter = { sessionId: member.id, touch() {}, resolve: () => assert.fail('unrelated waiter'), fail: () => assert.fail('unrelated waiter') }
    rt.roomWaiters.set('unrelated-effort-room', unrelatedWaiter)
    if (stop === 'rejected replay') {
      root.on('agent/pre-step', (payload, next) => (payload.agent.id === member.id && payload.turn === 2
        ? { kind: 'reject' } : next()))
    }
    const saving = Promise.withResolvers()
    const release = Promise.withResolvers()
    const save = rt.save
    let paused = false
    rt.save = async (...args) => {
      if (!paused && rt.state.sessionModelSelections?.member?.requested?.model === route.model) {
        paused = true
        saving.resolve()
        await release.promise
      }
      return save(...args)
    }
    const redrive = rt.redriveInbox
    const wakes = []
    rt.redriveInbox = target => { wakes.push(target.id); return redrive(target) }
    member.model.select({ ...route, reasoningEffort: 'high' })
    const message = createUserMessage({ content: [{ type: 'text', text: 'stop this input' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'room', exchangeId: 'stopped-effort-room' } })
    const queued = createUserMessage({ content: [{ type: 'text', text: 'keep this unrelated input' }], source: { kind: 'user' } })
    member.followup(message)
    member.inbox.append('next-turn', queued)
    try {
      await saving.promise
      await member.whenIdle()
      assert.deepEqual(member.inbox.nextTurn.map(item => item.id), [message.id, queued.id])
      if (stop === 'pinned group Stop') {
        const pinned = { sessionId: member.id, roomId: 'room', botId: 'm1', turn: 1 }
        const verify = () => assert.equal(rt.canStopRoomActivity(member.id, 1), true)
        assert.equal(await rt.stopRoomActivity(pinned, verify), true)
      } else if (stop === 'ordinary cancellation') {
        member.cancel({ kind: 'user' })
      }
    } finally {
      release.resolve()
    }
    assert.equal(await waitFor(() => terminals.length > 0), true, 'the original room waiter must settle')
    await member.whenIdle()
    assert.equal(terminals.length, 1)
    if (stop === 'rejected replay') assert.equal(terminals[0]?.code, 'UNSUPPORTED_REASONING_EFFORT')
    else assert.deepEqual(terminals, [null])
    assert.equal(rt.roomWaiters.has('stopped-effort-room'), false)
    assert.equal(rt.roomWaiters.get('unrelated-effort-room'), unrelatedWaiter)
    assert.deepEqual(wakes, stop === 'rejected replay' ? [member.id] : [])
    assert.deepEqual(calls.filter(call => call.kind === 'turn'), [])
    assert.deepEqual(member.inbox.nextTurn.map(item => item.id), stop === 'ordinary cancellation' ? [] : [queued.id])
  })
}

for (const scoped of ['round', 'pinned activity']) {
  test(`real DSH ${scoped} Stop can abort claimed effort replay before admission`, { timeout: 8_000 }, async (t) => {
    const { root, rt, agent, agents, calls } = await bootRealDshBot(t, {
      withReasoning: false,
      withPersistence: true,
      rooms: { room: { id: 'room', name: 'Team', members: ['m1'], sessions: { m1: 'member' }, log: [], seen: {}, seq: 0 } },
      onTurn: async () => ({ text: 'unexpected model call' }),
    })
    const route = { provider: 'mock', model: 'm' }
    const restoreWrite = Promise.withResolvers()
    const allowRestoreWrite = Promise.withResolvers()
    let restoreSeq = Infinity
    const create = root.sessionPersistence.create.bind(root.sessionPersistence)
    root.sessionPersistence.create = async (header, options) => {
      const handle = await create(header, options)
      if (header.id === 'member') {
        const persist = handle.persistContiguous.bind(handle)
        handle.persistContiguous = async batch => {
          if (batch.some(event => event.seq >= restoreSeq && event.type === 'agent/inbox/spliced'
            && event.data.inserted.some(input => input.id === steered.id))) {
            restoreWrite.resolve()
            await allowRestoreWrite.promise
          }
          return persist(batch)
        }
      }
      return handle
    }
    const { agent: member } = await agents.create({ sessionId: 'member', agentOptions: route, meta: { cwd: agent.session.header.cwd } })
    const exchangeId = 'claimed-effort-room'
    const terminals = []
    rt.roomWaiters.set(exchangeId, {
      sessionId: member.id, touch() {}, say() {}, resolve: value => terminals.push(value), fail: value => terminals.push(value),
    })
    const message = createUserMessage({ content: [{ type: 'text', text: 'stop this replay' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'room', exchangeId } })
    const steered = createUserMessage({ content: [{ type: 'text', text: 'keep this claimed steer' }], source: { kind: 'user' } })
    const queued = createUserMessage({ content: [{ type: 'text', text: 'keep this queued prompt' }], source: { kind: 'user' } })
    const preparing = Promise.withResolvers()
    const release = Promise.withResolvers()
    const claimed = []
    root.on('agent/status', ({ agent, status }) => {
      // DSH reserves the replacement driver before it claims the next-step batch.
      if (agent === member && status === 'running' && member.model.current().reasoningEffort === undefined) member.inject(steered)
    })
    root.on('agent/inbox/claimed', ({ agent, message, turn }) => {
      if (agent === member && turn === 2) claimed.push(message.id)
    })
    root.on('agent/request', async (payload, next) => {
      if (payload.agent === member && payload.turn === 2) {
        preparing.resolve(payload.signal)
        await release.promise
      }
      return next()
    })
    member.model.select({ ...route, reasoningEffort: 'high' })
    member.followup(message)
    member.inbox.append('next-turn', queued)
    try {
      const signal = await preparing.promise
      assert.deepEqual(claimed, [steered.id, message.id])
      assert.deepEqual(member.inbox.nextStep, [])
      assert.deepEqual(member.inbox.nextTurn.map(item => item.id), [queued.id])
      assert.equal(member.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.id === message.id), false)
      await root.sessions.flush(member.session)
      restoreSeq = member.session.seq
      const stopping = (async () => {
        if (scoped === 'round') return rt.stopRoomTurn(member.id, exchangeId)
        const pinned = { sessionId: member.id, roomId: 'room', botId: 'm1', turn: 1 }
        const verify = () => assert.equal(rt.canStopRoomActivity(member.id, 1), true)
        assert.equal(await rt.stopRoomActivity(pinned, verify), true)
      })()
      assert.equal(await Promise.race([restoreWrite.promise.then(() => 'writing'), stopping.then(() => 'returned')]),
        'writing', 'Stop must wait for the restored input to reach JSONL')
      assert.deepEqual(terminals, [], 'the waiter must not settle until the input is durable')
      allowRestoreWrite.resolve()
      await stopping
      const disk = await root.sessionPersistence.open(member.id, 'read')
      try {
        const { events } = await disk.read()
        const nextStep = []
        for (const event of events) if (event.type === 'agent/inbox/spliced' && event.data.target === 'next-step') {
          nextStep.splice(event.data.start, event.data.removedCount ?? 0, ...event.data.inserted)
        }
        assert.deepEqual(nextStep.map(input => input.id), [steered.id], 'a cold JSONL read must recover the unrelated steer before the driver exits')
      } finally {
        await disk.close()
      }
      assert.equal(signal.aborted, true, 'Stop must abort the driver that claimed the replay')
      assert.deepEqual(terminals, [null])
      assert.equal(rt.cancelEffortReplay(member.id, { exchangeId }), false, 'a stale Stop cannot settle the replay twice')
    } finally {
      allowRestoreWrite.resolve()
      release.resolve()
      await member.whenIdle()
    }
    assert.deepEqual(calls.filter(call => call.kind === 'turn'), [])
    assert.deepEqual(member.session.snapshotEvents().filter(event => event.type === 'turn/end').map(event => event.data.reason.kind), ['error', 'aborted'])
    assert.equal(rt.roomWaiters.has(exchangeId), false)
    assert.deepEqual(member.inbox.nextStep.map(item => item.id), [steered.id])
    assert.deepEqual(member.inbox.nextTurn.map(item => item.id), [queued.id])
  })
}

test('real DSH effortReplay finishEffortReplay preserves failure when inbox.remove emits agent/inbox/discarded', { timeout: 8_000 }, async (t) => {
  const { root, rt, agent, agents } = await bootRealDshBot(t, {
    withReasoning: false,
    rooms: { room: { id: 'room', name: 'Team', members: ['m1'], sessions: { m1: 'member' }, log: [], seen: {}, seq: 0 } },
    onTurn: async () => ({ text: 'unexpected reply' }),
  })
  const route = { provider: 'mock', model: 'm' }
  const { agent: member } = await agents.create({ sessionId: 'member', agentOptions: route, meta: { cwd: agent.session.header.cwd } })
  const exchangeId = 'effort-finish-discard-failure'
  const resolved = []
  const failed = []
  const settledUnadmitted = []
  const finishedLate = []
  const discardObservations = []
  rt.roomWaiters.set(exchangeId, {
    sessionId: member.id,
    touch() {},
    say() {},
    resolve: value => resolved.push(value),
    fail: value => failed.push(value),
  })
  const origSettle = rt.settleUnadmittedRoomCall
  const origFinish = rt.finishLateRoomExchange
  rt.settleUnadmittedRoomCall = (...args) => {
    settledUnadmitted.push(args)
    return origSettle?.(...args)
  }
  rt.finishLateRoomExchange = (...args) => {
    finishedLate.push(args)
    return origFinish?.(...args)
  }
  root.on('agent/inbox/discarded', ({ agent: a, message }) => {
    if (a?.id === member.id) {
      discardObservations.push({ id: message?.id, guarded: rt.isEffortReplayDiscard(message?.id) })
    }
  })
  // Simulate redrive failing while the restored input is still in inbox so finishEffortReplay
  // itself calls agent.inbox.remove(message.id) with `failure` and triggers synchronous discard.
  rt.redriveInbox = () => { throw new Error('redrive failed') }
  t.after(() => {
    rt.settleUnadmittedRoomCall = origSettle
    rt.finishLateRoomExchange = origFinish
  })

  member.model.select({ ...route, reasoningEffort: 'high' })
  const message = createUserMessage({
    content: [{ type: 'text', text: 'preserve replay failure' }],
    source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'room', exchangeId, work: 'rw-finish-fail', idempotencyKey: 'key-finish-fail' },
  })
  member.followup(message)

  assert.equal(await waitFor(() => failed.length > 0 || resolved.length > 0), true, 'waiter must settle')
  await member.whenIdle()
  assert.deepEqual(resolved, [], 'bot-tasks must not swallow the replay failure into resolve(null)')
  assert.equal(failed.length, 1, 'waiter must fail exactly once')
  assert.equal(failed[0]?.code, 'UNSUPPORTED_REASONING_EFFORT')
  assert.deepEqual(settledUnadmitted, [], 'bot-tasks must not double-settle through settleUnadmittedRoomCall')
  assert.deepEqual(finishedLate, [], 'bot-tasks must not call finishLateRoomExchange for waiter-owned replay')
  assert.deepEqual(discardObservations, [{ id: message.id, guarded: true }], 'agent.inbox.remove must emit agent/inbox/discarded under isEffortReplayDiscard')
  assert.equal(rt.isEffortReplayDiscard(message.id), false, 'discard guard must clean up after finishEffortReplay')
  assert.deepEqual(member.inbox.nextTurn, [])
})

test('real DSH effortReplay cancelEffortReplay holds flush barrier across synchronous agent/inbox/discarded', { timeout: 8_000 }, async (t) => {
  const { root, rt, agent, agents } = await bootRealDshBot(t, {
    withReasoning: false,
    withPersistence: true,
    rooms: { room: { id: 'room', name: 'Team', members: ['m1'], sessions: { m1: 'member' }, log: [], seen: {}, seq: 0 } },
    onTurn: async () => ({ text: 'unexpected reply' }),
  })
  const route = { provider: 'mock', model: 'm' }
  const { agent: member } = await agents.create({ sessionId: 'member', agentOptions: route, meta: { cwd: agent.session.header.cwd } })
  const exchangeId = 'effort-cancel-flush-barrier'
  const terminals = []
  const settledUnadmitted = []
  rt.roomWaiters.set(exchangeId, {
    sessionId: member.id,
    touch() {},
    say() {},
    resolve: value => terminals.push({ kind: 'resolve', value }),
    fail: value => terminals.push({ kind: 'fail', value }),
  })
  const origSettle = rt.settleUnadmittedRoomCall
  rt.settleUnadmittedRoomCall = (...args) => {
    settledUnadmitted.push(args)
    return origSettle?.(...args)
  }
  const saving = Promise.withResolvers()
  const releaseSave = Promise.withResolvers()
  const save = rt.save
  let pausedSave = false
  rt.save = async (...args) => {
    if (!pausedSave && rt.state.sessionModelSelections?.member?.requested?.model === route.model) {
      pausedSave = true
      saving.resolve()
      await releaseSave.promise
    }
    return save(...args)
  }
  const flushStarted = Promise.withResolvers()
  const allowFlush = Promise.withResolvers()
  let gateFlush = false
  const origFlush = root.sessions.flush.bind(root.sessions)
  root.sessions.flush = async (session, ...args) => {
    if (gateFlush && session === member.session) {
      gateFlush = false
      flushStarted.resolve()
      await allowFlush.promise
    }
    return origFlush(session, ...args)
  }
  t.after(() => {
    releaseSave.resolve()
    allowFlush.resolve()
    rt.settleUnadmittedRoomCall = origSettle
  })

  member.model.select({ ...route, reasoningEffort: 'high' })
  const message = createUserMessage({
    content: [{ type: 'text', text: 'hold flush barrier on cancel' }],
    source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'room', exchangeId, work: 'rw-cancel-barrier', idempotencyKey: 'key-cancel-barrier' },
  })
  member.followup(message)

  await saving.promise
  await member.whenIdle()
  assert.deepEqual(member.inbox.nextTurn.map(item => item.id), [message.id])

  gateFlush = true
  const completion = rt.cancelEffortReplay(member.id, { exchangeId })
  assert.ok(completion && typeof completion.then === 'function', 'cancelEffortReplay must await flush before settling')
  await flushStarted.promise
  assert.deepEqual(terminals, [], 'bot-tasks must not breach the sessions.flush barrier during synchronous inbox discard')
  assert.equal(rt.roomWaiters.has(exchangeId), true, 'roomWaiter must remain registered until flush completes')

  allowFlush.resolve()
  assert.equal(await completion, true)
  releaseSave.resolve()
  await member.whenIdle()

  assert.deepEqual(terminals, [{ kind: 'resolve', value: null }], 'waiter must settle exactly once after flush')
  assert.deepEqual(settledUnadmitted, [], 'bot-tasks must not double-settle cancelled replay')
  assert.equal(rt.isEffortReplayDiscard(message.id), false)
})

test('real DSH external member.cancel during effortReplay settles live room_call once without double-settlement', { timeout: 8_000 }, async (t) => {
  const { rt, agent, agents } = await bootRealDshBot(t, {
    withReasoning: false,
    rooms: { room: { id: 'room', name: 'Team', members: ['m1'], sessions: { m1: 'member' }, log: [], seen: {}, seq: 0 } },
    onTurn: async () => ({ text: 'unexpected reply' }),
  })
  const route = { provider: 'mock', model: 'm' }
  const { agent: member } = await agents.create({ sessionId: 'member', agentOptions: route, meta: { cwd: agent.session.header.cwd } })
  const exchangeId = 'effort-external-cancel-once'
  const terminals = []
  const settledUnadmitted = []
  const finishedLate = []
  rt.roomWaiters.set(exchangeId, {
    sessionId: member.id,
    touch() {},
    say() {},
    resolve: value => terminals.push(value),
    fail: value => terminals.push(value),
  })
  const origSettle = rt.settleUnadmittedRoomCall
  const origFinish = rt.finishLateRoomExchange
  rt.settleUnadmittedRoomCall = (...args) => {
    settledUnadmitted.push(args)
    return origSettle?.(...args)
  }
  rt.finishLateRoomExchange = (...args) => {
    finishedLate.push(args)
    return origFinish?.(...args)
  }
  const saving = Promise.withResolvers()
  const releaseSave = Promise.withResolvers()
  const save = rt.save
  let pausedSave = false
  rt.save = async (...args) => {
    if (!pausedSave && rt.state.sessionModelSelections?.member?.requested?.model === route.model) {
      pausedSave = true
      saving.resolve()
      await releaseSave.promise
    }
    return save(...args)
  }
  t.after(() => {
    releaseSave.resolve()
    rt.settleUnadmittedRoomCall = origSettle
    rt.finishLateRoomExchange = origFinish
  })

  member.model.select({ ...route, reasoningEffort: 'high' })
  const message = createUserMessage({
    content: [{ type: 'text', text: 'cancel externally during replay' }],
    source: { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'room', exchangeId, work: 'rw-ext-cancel', idempotencyKey: 'key-ext-cancel' },
  })
  member.followup(message)

  await saving.promise
  await member.whenIdle()
  assert.deepEqual(member.inbox.nextTurn.map(item => item.id), [message.id])

  member.cancel({ kind: 'user' })
  assert.equal(rt.isEffortReplayDiscard(message.id), true, 'external cancel must hold discard guard for the synchronous event dispatch')
  await Promise.resolve()
  assert.equal(rt.isEffortReplayDiscard(message.id), false, 'external cancel discard guard must clear in a microtask')

  releaseSave.resolve()
  await member.whenIdle()

  assert.deepEqual(terminals, [null], 'live roomWaiter must settle exactly once')
  assert.deepEqual(settledUnadmitted, [], 'bot-tasks must not fall through to settleUnadmittedRoomCall after models settles the waiter')
  assert.deepEqual(finishedLate, [], 'bot-tasks must not call finishLateRoomExchange after models settles the waiter')
})

// -----------------------------------------------------------------------------
// B1: Cache-safe pruning order — skip pruning before steward when it cannot drop
//     below check line so writeNote runs on the unmutated KV prefix cache.
// -----------------------------------------------------------------------------
test('B1: idle checkContext skips pruning when savings cannot drop below check line, preserving unmutated prefix for writeNote', async (t) => {
  const mediumToolOut = 'PREFIX_KEEP_MARKER '.repeat(600) // ~11,400 chars (>8192 threshold, saves ~1.5k tokens)
  const { rt, agent, calls, runTurn } = await bootRealDshBot(t, {
    contextWindow: 50_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.4, // usable=46k, check=18.4k
    withPruner: true,
    toolExecute: async () => mediumToolOut,
    onSteward: async () => ({ text: JSON.stringify({ action: 'switch', reason: 'done' }) }),
    onNote: async () => ({ text: validNote('cached-prefix-note') }),
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-b1', name: 'inspect_file', args: { path: 'spec.md' } }, usage: { inputTokens: 16_000, outputTokens: 100 } }
      return { text: 'DONE_B1', usage: { inputTokens: 25_000, outputTokens: 100 } }
    },
  })

  await runTurn('Read spec.md and summarize')
  assert.equal(await waitFor(() => rt.chatOf('m1') === 'part-1' && !rt.isSwitchingPart('m1')), true, 'should switch parts')

  // No compaction/prune event was written to the archived part!
  assert.equal(agent.session.snapshotEvents().some(ev => ev.type === 'compaction/prune'), false, 'must not mutate history with prune when switching')
  const noteCall = calls.find(c => c.kind === 'note')
  assert.ok(noteCall, 'handoff note must be written')
  const noteTextAll = noteCall.messages.map(m => (m.content ?? []).map(b => b.text ?? '').join('')).join('\n')
  assert.doesNotMatch(noteTextAll, /\[\.\.\. tool result middle pruned \.\.\.\]/, 'writeNote must see unpruned prefix for KV cache hit')
  assert.match(noteTextAll, /PREFIX_KEEP_MARKER/, 'original tool result stays intact in note prefix')
})

// -----------------------------------------------------------------------------
// B2: Mid-turn pruning protects current turn's tool outputs when pruning older
//     tool outputs already brings the session below hard line.
// -----------------------------------------------------------------------------
test('B2: mid-turn pruning prunes older oversized tool results first and leaves current turn tool output intact', async (t) => {
  // ~98,000 chars (~24.5k tokens). With the show_view schema in the tool header the
  // next pre-step stays under the check line (36.8k). A larger result crosses the
  // hard line (43.7k) before this turn ends, so the second turn never gets to prune.
  const oldHugeOutput = 'OLD_BUILD_LOG_CHUNK '.repeat(4_900)
  const freshOutput = `FRESH_HEAD ${'FRESH_MIDDLE_KEEP '.repeat(600)} FRESH_TAIL` // ~10,800 chars (>8192)
  const { rt, agent, calls, runTurn } = await bootRealDshBot(t, {
    contextWindow: 60_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.8, // usable=56k, check=44.8k, hard=53.2k
    withPruner: true,
    toolExecute: async ({ path }) => (path === 'old.log' ? oldHugeOutput : freshOutput),
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-old', name: 'inspect_file', args: { path: 'old.log' } }, usage: { inputTokens: 2_000, outputTokens: 100 } }
      if (step === 2) return { text: 'Checked old.log', usage: { inputTokens: 38_000, outputTokens: 100 } } // below check=44.8k
      if (step === 3) return { toolCall: { id: 'tc-fresh', name: 'inspect_file', args: { path: 'fresh.log' } }, usage: { inputTokens: 54_000, outputTokens: 100 } }
      return { text: 'USED_FRESH_LOG_INTACT', usage: { inputTokens: 25_000, outputTokens: 100 } }
    },
  })

  await runTurn('Inspect old.log')
  assert.equal(agent.session.snapshotEvents().some(ev => ev.type === 'compaction/prune'), false)

  await runTurn('Now inspect fresh.log')
  assert.equal(rt.chatOf('m1'), 'm1')
  assert.equal(calls.filter(c => c.kind === 'steward').length, 0, 'pruning older result avoided steward LLM call')

  const step4Messages = calls.filter(c => c.kind === 'turn')[3]?.messages ?? []
  const toolMessages = step4Messages.filter(m => m.role === 'tool')
  const oldToolText = toolMessages.find(m => m.source?.callId === 'tc-old' || m.toolCallId === 'tc-old' || (m.content?.[0]?.text ?? '').includes('OLD_BUILD_LOG_CHUNK'))?.content?.map(b => b.text ?? '').join('') ?? ''
  const freshToolText = toolMessages.find(m => (m.content?.[0]?.text ?? '').includes('FRESH_HEAD'))?.content?.map(b => b.text ?? '').join('') ?? ''
  assert.match(oldToolText, /\[\.\.\. tool result middle pruned \.\.\.\]/, 'older tool output must be pruned')
  assert.doesNotMatch(freshToolText, /\[\.\.\. tool result middle pruned \.\.\.\]/, 'current turn tool output must remain protected and unpruned')
  assert.match(freshToolText, /FRESH_MIDDLE_KEEP/, 'middle of current turn tool output must be intact')
})

// -----------------------------------------------------------------------------
// B11: Structured active-work signals short-circuit steward to compact and defer
//      non-hard switches while running shell jobs or subagents are active.
// -----------------------------------------------------------------------------
test('B11: active runningJobs short-circuit steward with 0 LLM calls and defer switch when compaction cannot clear check line', async (t) => {
  let jobs = [{ id: 'bg-shell-1' }]
  const { rt, calls, archived, runTurn } = await bootRealDshBot(t, {
    contextWindow: 50_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.4, // check=18.4k, hard=43.7k
    withPruner: false,
    onCheckpoint: async () => ({ error: { code: 'TRANSIENT', message: 'compaction skipped' } }),
    onTurn: () => ({ text: 'Started long build in background.', usage: { inputTokens: 25_000, outputTokens: 100 } }),
  })
  rt.runningJobs = () => jobs

  await runTurn('Start background build')
  await new Promise(resolve => setTimeout(resolve, 120))

  // Zero steward LLM calls (short-circuited), and NO switch / archive while bg job runs!
  assert.equal(calls.filter(c => c.kind === 'steward').length, 0, 'runningJobs must short-circuit steward without LLM call')
  assert.equal(rt.chatOf('m1'), 'm1', 'must defer switch below hard line while background job is running')
  assert.deepEqual(archived, [], 'must not archive session and kill active background job')

  // Once job finishes, next idle turn asks steward and switches cleanly.
  jobs = []
  await runTurn('Build finished')
  assert.equal(await waitFor(() => calls.filter(c => c.kind === 'steward').length >= 1), true)
})

// -----------------------------------------------------------------------------
// B12: Mid-turn steward failure defaults to tail-preserving compact, not switch.
// -----------------------------------------------------------------------------
test('B12: mid-turn steward failure defaults to in-place compact instead of tearing down active turn with a switch', async (t) => {
  const big = 'Active turn context block. '.repeat(1_500)
  const { rt, calls, runTurn } = await bootRealDshBot(t, {
    contextWindow: 50_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.4, // hard=43.7k
    withPruner: false,
    onSteward: async () => ({ error: { code: 'SERVER_ERROR', message: 'steward unavailable' } }),
    onCheckpoint: async () => ({ text: '- Done: compacted cleanly on steward failure' }),
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-b12', name: 'inspect_file', args: { path: 'a.js' } }, usage: { inputTokens: 44_500, outputTokens: 100 } }
      return { text: 'FINISHED_WITHOUT_SWITCH', usage: { inputTokens: 8_000, outputTokens: 100 } }
    },
  })

  await runTurn(`Continue work: ${big}`)
  assert.equal(rt.chatOf('m1'), 'm1', 'mid-turn steward failure should compact in-place rather than switch')
  assert.ok(calls.some(c => c.kind === 'checkpoint'), 'checkpoint condensation must run as mid-turn fallback')
  assert.equal(calls.filter(c => c.kind === 'note').length, 0)
})

// -----------------------------------------------------------------------------
// B7: Mid-turn compaction landing between check and hard forces one idle recheck
//     bypassing the C/4 growth gate when the turn ends.
// -----------------------------------------------------------------------------
test('B7: mid-turn compaction landing between check and hard triggers forced idle checkContext without waiting for C/4 growth', async (t) => {
  const big = 'Retained tail working context. '.repeat(2_200) // ~17k tokens
  let stewardCount = 0
  const { rt, calls, runTurn } = await bootRealDshBot(t, {
    contextWindow: 50_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.4, // usable=46k, check=18.4k (check/4=4.6k), hard=43.7k
    withPruner: false,
    onSteward: async () => {
      stewardCount += 1
      // Mid-turn says compact; end-of-turn forced recheck says switch.
      return { text: JSON.stringify({ action: stewardCount === 1 ? 'compact' : 'switch', reason: stewardCount === 1 ? 'mid-turn' : 'done' }) }
    },
    onCheckpoint: async () => ({ text: '- Done: condensed earlier prefix while keeping large active tail' }),
    onNote: async () => ({ text: validNote('post-midturn-recheck') }),
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-b7', name: 'inspect_file', args: { path: 'big.txt' } }, usage: { inputTokens: 44_500, outputTokens: 100 } }
      // After mid-turn compaction lands around ~22k (between check=18.4k and hard=43.7k),
      // step 2 reports 22,500 tokens — only +500 growth, far below C/4 (4,600)!
      return { text: 'TURN_DONE_BETWEEN_CHECK_AND_HARD', usage: { inputTokens: 22_500, outputTokens: 100 } }
    },
  })

  await runTurn(`Large active task:\n${big}`)
  assert.equal(await waitFor(() => rt.chatOf('m1') === 'part-1' && !rt.isSwitchingPart('m1')), true, 'end-of-turn forced recheck must run steward and switch even below C/4 growth')
  assert.equal(calls.filter(c => c.kind === 'steward').length, 2, 'steward called once mid-turn and once on forced idle recheck')
})

// -----------------------------------------------------------------------------
// B10: canMakeRoom returning false sets backoff so steward is not spammed every turn.
// -----------------------------------------------------------------------------
test('B10: repeated idle turns when canMakeRoom is false back off instead of calling steward every turn', async (t) => {
  const { rt, calls, runTurn } = await bootRealDshBot(t, {
    contextWindow: 50_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.4, // usable=46k, check=18.4k, hard=43.7k
    withPruner: false,
    onSteward: async () => ({ text: JSON.stringify({ action: 'switch', reason: 'done' }) }),
    onNote: async () => ({ text: validNote('k') }),
    onTurn: (step) => {
      if (step === 1) return { text: 'ok', usage: { inputTokens: 24_000, outputTokens: 5 } }
      return { text: 'ok', usage: { inputTokens: 40_000, outputTokens: 5 } }
    },
  })

  // First turn triggers normal switch to part-1 (which opens with a handoff message).
  await runTurn('hi')
  assert.equal(await waitFor(() => rt.chatOf('m1') === 'part-1' && !rt.isSwitchingPart('m1')), true)
  const part1Agent = rt.ctx.get('agents').get('part-1')
  await part1Agent.whenIdle()
  // Simulate an MCP-heavy Bot whose system prompt + tool definitions consume 40k of the 46k usable window
  // while conversation history is tiny (200 tokens), so replacement >= history -> canMakeRoom === false.
  const meter = rt.ctx.get('tokenMeter')
  const origMeasure = meter.measure.bind(meter)
  meter.measure = (session) => {
    if (session.id === 'part-1') {
      const nodes = [...session.surface.nodes]
      return {
        totalTokens: 40_200,
        nodes: nodes.map((seq, i) => ({ seq, tokens: i === 0 ? 40_000 : 10 })),
      }
    }
    return origMeasure(session)
  }
  const stewardsBefore = calls.filter(c => c.kind === 'steward').length

  await runTurn('p1', part1Agent)
  await new Promise(resolve => setTimeout(resolve, 120))
  const stewardsAfterFirst = calls.filter(c => c.kind === 'steward').length
  assert.equal(rt.chatOf('m1'), 'part-1', 'part-1 stays put when canMakeRoom is false')
  assert.equal(stewardsAfterFirst, stewardsBefore + 1, 'first turn past check asks steward once')

  await runTurn('p2', part1Agent)
  await new Promise(resolve => setTimeout(resolve, 120))
  const stewardsAfterSecond = calls.filter(c => c.kind === 'steward').length
  assert.equal(stewardsAfterSecond, stewardsAfterFirst, 'roomRetry cooldown must prevent spamming steward on consecutive turns')
})

// -----------------------------------------------------------------------------
// B18 + B19 + B20: Crash-safe switch durability (handoffPending recovery,
//                  durable pre-switch carry parking, automatic heldBack retry)
// -----------------------------------------------------------------------------
function makeSwitchFixture({ fail = {}, home: reuse } = {}) {
  const root = reuse === undefined
    ? realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-pr1-dur-')))
    : join(reuse, '..', '..')
  const home = reuse ?? join(root, 'dsh', 'bot')
  const team = join(home, 'workspace')
  const project = join(root, 'project')
  for (const dir of [team, project]) mkdirSync(dir, { recursive: true })
  if (reuse === undefined) {
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: ['a'],
      workspaceId: 'w1',
      bots: {
        a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
        b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2, workDir: project },
      },
      rooms: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
      prefs: {},
      revision: 0,
    }))
  }

  const inboxPath = join(home, 'fake-inbox.json')
  const readInbox = () => { try { return JSON.parse(readFileSync(inboxPath, 'utf8')) } catch { return {} } }
  const saved = readInbox()
  const persist = (agents) => {
    const all = { ...saved }
    for (const [id, agent] of agents) all[id] = { nextStep: agent.inbox.nextStep, nextTurn: agent.inbox.nextTurn }
    writeFileSync(inboxPath, JSON.stringify(all))
  }

  const ctx = fakeContext({
    services: {
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
      approval: { request: async () => 'allowed-once' },
    },
  })
  let flushes = 0
  const archived = []
  const cwds = new Map()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const nextStep = [...saved[sessionId]?.nextStep ?? []]
      const nextTurn = [...saved[sessionId]?.nextTurn ?? []]
      const tools = new Map()
      agents.set(sessionId, {
        id: sessionId,
        session: { id: sessionId, seq: 0, header: { cwd: cwds.get(sessionId) ?? team }, requestHeader: () => undefined, deriveMessages: () => [] },
        ctx: { tools: { register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name) } } },
        tools,
        calls,
        status: 'idle',
        followup(message) { calls.push(['followup', message]); nextTurn.push(message); persist(agents) },
        steer(message) { calls.push(['steer', message]); nextStep.push(message); persist(agents) },
        inject(message) { calls.push(['inject', message]); nextStep.push(message); persist(agents) },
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
              const at = list.findIndex(m => m.id === id)
              if (at !== -1) { list.splice(at, 1); persist(agents); return true }
            }
            return false
          },
        },
      })
    }
    return agents.get(sessionId)
  }

  let createdCount = 0
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      list: () => [{ id: 'w1', path: team }],
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w-new', path }),
      archiveSession: async (sessionId, options) => { archived.push([sessionId, options]) },
    },
    sessionController: {
      create: async (options) => {
        if (typeof fail.onCreate === 'function') await fail.onCreate()
        const sessionId = `s${++createdCount}`
        cwds.set(sessionId, options.cwd ?? team)
        return { sessionId }
      },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: {
      flush: async (session) => {
        flushes += 1
        if (typeof fail.onFlush === 'function') await fail.onFlush(session, flushes)
        if (fail.flush === true || fail.flush === flushes) throw new Error('transient flush error')
      },
    },
  })

  const rt = createRuntime(ctx, { home })
  const preStep = (sessionId, messages = [], step = 2) => ctx.listeners.get('agent/pre-step').at(-1)(
    { agent: agentOf(sessionId), messages, step, signal: AbortSignal.timeout(60_000) }, async () => 'next')
  const state = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  const stop = async ({ keep = false } = {}) => {
    await ctx.dispose()
    if (!keep) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
  return { ctx, rt, home, root, archived, agentOf, preStep, state, fail, stop }
}

test('B18: crash between pointer flip and handoff flush #1 recovers missing handoff package with original reply routing on restart', async (t) => {
  // Flush #1 checkpoints parked input on old part b; Flush #2 fails on s1 handoff after pointer flip.
  const fail = { flush: 2 }
  const host = makeSwitchFixture({ fail })
  await host.rt.load()
  const msg = { id: 'm-b18', role: 'user', content: [{ type: 'text', text: 'important task' }], source: { kind: 'user', exchangeId: 'ex-b18' } }
  const entry = host.rt.liveOf('b')
  entry.info = { kind: SOURCE_KIND, form: 'relay', role: 'request', exchangeId: 'ex-peer-route', rpcId: 'stale-rpc-1', senderName: 'Kai' }
  entry.joined = [{ info: { kind: SOURCE_KIND, role: 'request', exchangeId: 'ex-joined-1' }, text: 'also check this' }]
  host.agentOf('b').status = 'running'
  await host.preStep('b', [msg], 2)
  assert.equal(await waitFor(() => host.state().bots.b.sessionId === 's1'), true)
  await new Promise(resolve => setTimeout(resolve, 40))

  // Pointer flipped to s1, handoffPending remained true in state.switching!
  assert.equal(host.state().switching.b?.handoffPending, true, 'handoffPending must stay persisted when handoff flush fails')
  // Simulate crash where s1 lost its unflushed handoff message on disk before handoff flush completed.
  const inboxFile = join(host.home, 'fake-inbox.json')
  const onDisk = JSON.parse(readFileSync(inboxFile, 'utf8'))
  onDisk.s1 = { nextStep: [], nextTurn: [] }
  writeFileSync(inboxFile, JSON.stringify(onDisk))
  await host.stop({ keep: true })

  // Restart and run heldBack(): must reconstruct & deliver [Handoff · part 2] preserving
  // original reply routing (exchangeId, role, joined, no stale rpcId) BEFORE held user input.
  const second = makeSwitchFixture({ home: host.home })
  t.after(second.stop)
  await second.rt.load()
  await second.rt.heldBack()

  const followups = second.agentOf('s1').calls.filter(([kind]) => kind === 'followup').map(([, m]) => m)
  assert.ok(followups.length >= 2, 'must deliver reconstructed handoff AND held user message')
  assert.equal(followups[0].source?.handoff, true, 'first message on s1 must be reconstructed handoff package')
  assert.equal(followups[0].source?.exchangeId, 'ex-peer-route', 'recovered handoff must preserve original exchangeId for turn settlement')
  assert.equal(followups[0].source?.role, 'request', 'recovered handoff must preserve original reply role')
  assert.equal(followups[0].source?.rpcId, undefined, 'recovered handoff must strip stale rpcId')
  assert.equal(followups[0].source?.joined?.length, 1, 'recovered handoff must preserve joined requests')
  assert.match(followups[0].content[0].text, /^\[Handoff · part 2\]/)
  assert.equal(followups[1].content[0].text, 'important task', 'held user message must follow handoff')
  assert.deepEqual(second.archived, [['b', { stopActivity: true }]])
  assert.deepEqual(second.state().switching, {})
})

test('B19: claimed mid-turn step messages are durably parked AND flushed on old session before new part creation', async (t) => {
  const order = []
  let releaseCreate
  const createPaused = new Promise(resolve => { releaseCreate = resolve })
  let atCreateResolve
  const atCreate = new Promise(resolve => { atCreateResolve = resolve })
  const host = makeSwitchFixture({
    fail: {
      onFlush: (session) => { order.push(`flush:${session.id}`) },
      onCreate: async () => {
        order.push('create')
        atCreateResolve()
        await createPaused
      },
    },
  })
  t.after(async () => { releaseCreate(); await host.stop() })
  await host.rt.load()

  const claimed = { id: 'm-b19', role: 'user', content: [{ type: 'text', text: 'do not drop me mid-switch' }], source: { kind: 'user', exchangeId: 'ex-b19' } }
  host.agentOf('b').status = 'running'
  await host.preStep('b', [claimed], 2)
  await atCreate

  // Old session flush MUST complete before create() starts!
  assert.deepEqual(order, ['flush:b', 'create'], 'old session durability flush must precede new part creation')
  const persistedInbox = JSON.parse(readFileSync(join(host.home, 'fake-inbox.json'), 'utf8'))
  const texts = (persistedInbox.b?.nextTurn ?? []).map(m => m.content?.[0]?.text)
  assert.deepEqual(texts, ['do not drop me mid-switch'], 'claimed input must be durable in old inbox before switch completes')

  releaseCreate()
  assert.equal(await waitFor(() => host.state().bots.b.sessionId === 's1' && Object.keys(host.state().switching).length === 0), true)
  const userDeliveries = host.agentOf('s1').calls.filter(([kind, m]) => kind === 'followup' && m.content?.[0]?.text === 'do not drop me mid-switch')
  assert.equal(userDeliveries.length, 1, 'durably parked message must be forwarded exactly once')
})

test('B20: failed post-move forward retries automatically via backoff without duplicating prompts already claimed by target', async (t) => {
  const realSetTimeout = globalThis.setTimeout
  const waitReal = async (predicate, timeoutMs = 3_000) => {
    const deadline = performance.now() + timeoutMs
    while (performance.now() < deadline) {
      if (predicate()) return true
      await new Promise(resolve => realSetTimeout(resolve, 15))
    }
    return predicate()
  }
  t.mock.timers.enable({ apis: ['setTimeout'], now: Date.now() })
  t.after(() => t.mock.timers.reset())

  // Flush #1 (park on b) & Flush #2 (handoff on s1) succeed; Flush #3 (forward to s1) fails
  // AFTER s1 has already claimed the forwarded message out of its inbox into its session events!
  const targetEvents = []
  const fail = {
    flush: 3,
    onFlush: (session, n) => {
      if (n === 3 && session.id === 's1') {
        // Simulate target agent claiming the forwarded prompt out of s1.inbox right before flush fails.
        const s1 = host.agentOf('s1')
        const claimed = s1.inbox.nextTurn.splice(0).find(m => m.content?.[0]?.text === 'append line once')
        if (claimed) {
          targetEvents.push({ type: 'user/message', data: { id: claimed.id, source: claimed.source, content: claimed.content } })
        }
      }
    },
  }
  const host = makeSwitchFixture({ fail })
  t.after(host.stop)
  await host.rt.load()

  // Expose snapshotEvents on s1 once created so collectTargetSeenKeys sees admitted events.
  const origResolve = host.ctx.sessionController.resolveAgent
  host.ctx.sessionController.resolveAgent = async (sid) => {
    const res = await origResolve(sid)
    if (sid === 's1' && res.agent?.session) res.agent.session.snapshotEvents = () => targetEvents
    return res
  }

  // Prompt without exchangeId (only message.id) — must still deduplicate via transferId!
  const msg = { id: 'm-b20-no-exid', role: 'user', content: [{ type: 'text', text: 'append line once' }], source: { kind: 'user' } }
  host.agentOf('b').status = 'running'
  await host.preStep('b', [msg], 2)

  assert.equal(await waitReal(() => host.state().bots.b.sessionId === 's1' && host.state().switching.b !== undefined && targetEvents.length === 1 && !host.rt.isSwitchingPart('b')), true)
  // Yield one real microtask/tick so startSwitch.finally has registered the 5s retry timer.
  await new Promise(resolve => realSetTimeout(resolve, 10))
  assert.deepEqual(host.archived, [], 'old part stays unarchived after transient forward flush error')

  // Clear transient error and advance timer 5s: backoff retry runs heldBack() automatically,
  // sees the prompt was already admitted on s1, flushes s1, archives b, and NEVER duplicates it!
  fail.flush = false
  t.mock.timers.tick(5_000)

  assert.equal(await waitReal(() => host.archived.some(([id]) => id === 'b') && Object.keys(host.state().switching).length === 0), true, 'automatic backoff retry must settle and archive old part without restart')
  const sentToTarget = host.agentOf('s1').calls.filter(([kind, m]) => kind === 'followup' && m.content?.[0]?.text === 'append line once')
  assert.equal(sentToTarget.length, 1, 'already-claimed prompt must NOT be forwarded a second time on retry')
})

test('B2-steer: mid-turn pruning uses turn/start so a mid-turn steer does not expose earlier tool results of the same turn', async (t) => {
  const oldHugeOutput = 'TURN1_OLD_LOG '.repeat(5_000) // ~70k chars (~17.5k tokens)
  const turn2FirstOutput = `T2_FIRST_HEAD ${'T2_FIRST_KEEP '.repeat(700)} T2_FIRST_TAIL` // ~10k chars (>8192)
  const turn2SecondOutput = `T2_SECOND_HEAD ${'T2_SECOND_KEEP '.repeat(700)} T2_SECOND_TAIL` // ~10k chars (>8192)
  const { rt, agent, calls, runTurn } = await bootRealDshBot(t, {
    contextWindow: 50_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.7, // usable=46k, check=32.2k, hard=43.7k
    withPruner: true,
    toolExecute: async ({ path }) => {
      if (path === 't2-first.log') {
        // Steer while this call is in flight so maybeCut leaves the turn open
        // (`entry.calls` still holds it). The next step of the same turn claims
        // the user message; that is the case protectedPruneCutoff must not treat
        // as a new turn boundary. A steer after the call has ended would cut the
        // in-flight model, which is the restored between-step idle behavior.
        agent.steer(createUserMessage({ content: [{ type: 'text', text: 'also check t2-second.log' }], source: { kind: 'user' } }))
        return turn2FirstOutput
      }
      return path === 'old.log' ? oldHugeOutput : turn2SecondOutput
    },
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-t1', name: 'inspect_file', args: { path: 'old.log' } }, usage: { inputTokens: 2_000, outputTokens: 100 } }
      if (step === 2) return { text: 'Done turn 1', usage: { inputTokens: 20_000, outputTokens: 100 } }
      if (step === 3) return { toolCall: { id: 'tc-t2-a', name: 'inspect_file', args: { path: 't2-first.log' } }, usage: { inputTokens: 24_000, outputTokens: 100 } }
      if (step === 4) return { toolCall: { id: 'tc-t2-b', name: 'inspect_file', args: { path: 't2-second.log' } }, usage: { inputTokens: 44_500, outputTokens: 100 } }
      return { text: 'BOTH_TURN2_LOGS_INTACT', usage: { inputTokens: 20_000, outputTokens: 100 } }
    },
  })

  await runTurn('Inspect old.log')
  await runTurn('Inspect t2-first.log')
  assert.equal(rt.chatOf('m1'), 'm1')
  assert.equal(calls.filter(c => c.kind === 'steward').length, 0)
  assert.equal(
    agent.session.snapshotEvents().some(ev => ev.type === 'turn/end' && ev.data?.reason?.kind === 'aborted'),
    false,
    'steer during an in-flight tool must stay in the same turn',
  )

  const lastTurnMsgs = calls.filter(c => c.kind === 'turn').at(-1)?.messages ?? []
  const lastUsers = lastTurnMsgs.filter(m => m.role === 'user').map(m => (m.content ?? []).map(b => b.text ?? '').join(''))
  assert.equal(lastUsers.some(text => text.includes('also check t2-second.log')), true, 'mid-turn steer must be claimed into the same turn')
  const toolTexts = lastTurnMsgs.filter(m => m.role === 'tool').map(m => (m.content ?? []).map(b => b.text ?? '').join(''))
  const oldTxt = toolTexts.find(s => s.includes('TURN1_OLD_LOG')) ?? ''
  const firstTxt = toolTexts.find(s => s.includes('T2_FIRST_HEAD')) ?? ''
  const secondTxt = toolTexts.find(s => s.includes('T2_SECOND_HEAD')) ?? ''
  assert.match(oldTxt, /\[\.\.\. tool result middle pruned \.\.\.\]/, 'previous turn tool output must be pruned')
  assert.doesNotMatch(firstTxt, /\[\.\.\. tool result middle pruned \.\.\.\]/, 'current turn first tool output before mid-turn steer must stay protected')
  assert.match(firstTxt, /T2_FIRST_KEEP/)
  assert.doesNotMatch(secondTxt, /\[\.\.\. tool result middle pruned \.\.\.\]/, 'current turn second tool output must stay protected')
})

test('B6-nonbinding: an explicit checkTokens above the ratio-based check line does not lower the mid-turn threshold', async (t) => {
  // Window 100k, reserve 4k -> usable 96k, hard 91.2k; checkRatio 0.5 -> ratio check = 48k.
  // Explicit checkTokens=380k is nonbinding (380k > 48k), so mid-turn must NOT condense at 75k (< hard 91.2k).
  const { rt, calls, runTurn } = await bootRealDshBot(t, {
    contextWindow: 100_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.5,
    withPruner: false,
    config: { checkTokens: 380_000 },
    onSteward: async () => ({ text: JSON.stringify({ action: 'compact', reason: 'stay' }) }),
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-nb', name: 'inspect_file', args: { path: 'a.js' } }, usage: { inputTokens: 75_000, outputTokens: 100 } }
      return { text: 'FINISHED_WITHOUT_EARLY_MIDTURN_COMPACT', usage: { inputTokens: 30_000, outputTokens: 100 } }
    },
  })

  await runTurn('Run task under nonbinding checkTokens')
  assert.equal(rt.chatOf('m1'), 'm1')
  assert.equal(calls.filter(c => c.kind === 'checkpoint').length, 0, 'nonbinding checkTokens must not trigger early mid-turn compaction below hard line')
})

test('rollback after failed fresh-part creation still delivers PAUSE_NOTE when the original exchangeId is already in the old session history', async (t) => {
  const host = makeSwitchFixture({
    fail: {
      onCreate: async () => { throw new Error('disk full') },
    },
  })
  t.after(host.stop)
  await host.rt.load()

  // Old session already has the initiating peer-Bot request (exchangeId: 'ex-42', transferId: 'tr-orig-42') in its logged user/message history.
  const bAgent = host.agentOf('b')
  bAgent.session.snapshotEvents = () => [
    { type: 'user/message', data: { id: 'orig-req-42', source: { kind: SOURCE_KIND, form: 'relay', role: 'request', exchangeId: 'ex-42', transferId: 'tr-orig-42', senderName: 'Kai' }, content: [{ type: 'text', text: 'Finish ex-42' }] } },
  ]
  const entry = host.rt.liveOf('b')
  entry.info = { kind: SOURCE_KIND, form: 'relay', role: 'request', exchangeId: 'ex-42', transferId: 'tr-orig-42', senderName: 'Kai' }
  bAgent.status = 'running'

  await host.preStep('b', [], 2)
  assert.equal(await waitFor(() => bAgent.calls.some(([kind, m]) => (kind === 'send' || kind === 'followup') && (m.content?.[0]?.text ?? '').includes('DS Bot paused your turn'))), true, 'PAUSE_NOTE must not be dropped as a duplicate of the logged ex-42 request')

  const pauseMsg = bAgent.calls.find(([kind, m]) => (kind === 'send' || kind === 'followup') && (m.content?.[0]?.text ?? '').includes('DS Bot paused your turn'))[1]
  assert.equal(pauseMsg.source?.exchangeId, 'ex-42', 'PAUSE_NOTE keeps original exchangeId for reply routing')
  assert.ok(typeof pauseMsg.source?.transferId === 'string' && pauseMsg.source.transferId !== 'ex-42' && pauseMsg.source.transferId !== 'tr-orig-42', 'PAUSE_NOTE uses its own distinct transferId')
})

test('startup resend logged on successor before handOnHeld does not duplicate the held Bot request', async (t) => {
  const host = makeSwitchFixture()
  t.after(host.stop)
  await host.rt.load()

  // 1) Deliver a peer-Bot request through the real rt.deliver journal path into part 'b'.
  await host.rt.deliver({
    fromId: 'b',
    fromName: 'Kai',
    toId: 'b',
    sessionId: 'b',
    role: 'request',
    exchangeId: 'ex-dup-restart',
    text: 'Append one line to audit.log',
  })
  const bAgent = host.agentOf('b')
  const heldOriginal = bAgent.inbox.nextTurn.find(m => m?.source?.exchangeId === 'ex-dup-restart')
  assert.ok(heldOriginal, 'original Bot request must be queued in old part inbox')
  const stableTransferId = heldOriginal.source?.transferId
  assert.ok(typeof stableTransferId === 'string' && stableTransferId.length > 0, 'rt.deliver stamps a stable transferId')

  const journalEntry = (host.rt.unreadOf?.('b') ?? []).find(item => item?.exchangeId === 'ex-dup-restart')
  assert.equal(journalEntry?.transferId, stableTransferId, 'pending delivery journal preserves the exact same transferId')

  // 2) Simulate crash after saving pointer flip (b -> b-next) before moving b's inbox,
  // and startup resend delivering the journal entry to b-next (new message id, same transferId)
  // which b-next already claimed & logged into user/message before handOnHeld runs.
  const bot = host.rt.state.bots.b
  bot.sessionId = 'b-next'
  bot.parts = [{ sessionId: 'b', at: Date.now() - 1_000, reason: 'full' }, { sessionId: 'b-next', at: Date.now() }]
  host.rt.state.switching = { b: { botId: 'b', next: 'b-next' } }
  await host.rt.save()

  const nextAgent = host.agentOf('b-next')
  // Simulate startup resend calling deliver with the journaled transferId on the new part.
  await host.rt.deliver({
    fromId: 'b',
    fromName: 'Kai',
    toId: 'b',
    sessionId: 'b-next',
    role: 'request',
    exchangeId: 'ex-dup-restart',
    transferId: journalEntry.transferId,
    text: 'Append one line to audit.log',
    steer: false,
    resent: true,
  })
  const resentMsg = nextAgent.inbox.nextTurn.find(m => m?.source?.exchangeId === 'ex-dup-restart')
  assert.ok(resentMsg, 'startup resend reached new part inbox')
  assert.equal(resentMsg.source?.transferId, stableTransferId, 'startup resend carries the same stable transferId')
  assert.notEqual(resentMsg.id, heldOriginal.id, 'startup resend has a distinct message id')

  // Successor claims the resent message out of its inbox and logs it as user/message BEFORE handOnHeld runs.
  nextAgent.inbox.nextTurn.splice(0)
  nextAgent.session.snapshotEvents = () => [
    { type: 'user/message', data: { id: resentMsg.id, source: resentMsg.source, content: resentMsg.content } },
    // Also simulate a legacy pre-upgrade resend without transferId already logged on successor.
    { type: 'user/message', data: { id: 'legacy-resent-id', source: { kind: SOURCE_KIND, form: 'relay', role: 'request', exchangeId: 'ex-legacy-restart', senderName: 'Kai' }, content: [{ type: 'text', text: 'Legacy append' }] } },
  ]
  bAgent.inbox.nextTurn.push(createUserMessage({
    id: 'legacy-orig-id',
    content: [{ type: 'text', text: 'Legacy append' }],
    source: { kind: SOURCE_KIND, form: 'relay', role: 'request', exchangeId: 'ex-legacy-restart', senderName: 'Kai' },
  }))
  const followupsBefore = nextAgent.calls.filter(([kind]) => kind === 'followup').length

  await host.rt.heldBack()

  const followupsAfter = nextAgent.calls.filter(([kind]) => kind === 'followup').length
  assert.equal(followupsAfter, followupsBefore, 'handOnHeld must not duplicate either transferId-tagged or legacy exchangeId-only Bot requests already logged by startup resend')
  assert.equal(bAgent.inbox.nextTurn.length, 0, 'old part inbox is cleared after confirming target admission')
  assert.equal(host.rt.state.switching.b, undefined, 'switching marker cleared')
})

test('retrying a failed forward flush deduplicates admitted transferId while keeping separate follow-up delegations intact', async (t) => {
  // s1's flush is down from before the switching marker exists until the retry: on a slow
  // runner the startup pass (RESUME_DELAY_MS) and the retry timer call heldBack() alongside
  // the test, and none of them may get a forward through early.
  let s1FlushDown = false
  const host = makeSwitchFixture({
    fail: {
      onFlush: (session) => {
        if (s1FlushDown && session.id === 's1') throw new Error('transient forward flush failure')
      },
    },
  })
  t.after(host.stop)
  await host.rt.load()

  // Call real delegate_work tool as Chief ('a') to delegate "check invoice A" to Writer ('b').
  const delegateTool = host.rt.teamTools.find(d => d.name === 'delegate_work')
  assert.ok(delegateTool, 'delegate_work tool registered on runtime')

  await delegateTool.execute({ to: 'Writer', goal: 'check invoice A', when: 'queue' }, { agent: { id: 'a' } })
  const bAgent = host.agentOf('b')
  const original = bAgent.inbox.nextTurn.find(m => (m.content?.[0]?.text ?? '').includes('check invoice A'))
  assert.ok(original, 'original request queued on Writer old part')
  const origTransferId = original.source?.transferId
  assert.ok(typeof origTransferId === 'string' && origTransferId.length > 0, 'original request carries transferId')

  // Simulate pointer flip b -> s1 and a forward that queues on s1 before its flush fails,
  // leaving the original in b.inbox and state.switching.b pending for retry.
  s1FlushDown = true
  const bot = host.rt.state.bots.b
  bot.sessionId = 's1'
  bot.segments = [{ sessionId: 'b', endedAt: Date.now() - 1_000 }]
  host.rt.chatOwners.set('s1', 'b')
  host.rt.state.switching = { b: { botId: 'b' } }
  await host.rt.save()

  await host.rt.heldBack()
  const s1Agent = host.agentOf('s1')
  assert.equal(s1Agent.inbox.nextTurn.length, 1, 's1 received forwarded copy before flush failed')
  assert.equal(bAgent.inbox.nextTurn.length, 1, 'old part retained original after flush failure')
  assert.ok(host.rt.state.switching.b !== undefined, 'switching marker kept for retry')

  // Before retry runs, Chief queues a separate assignment for Writer and s1 claims invoice A.
  await delegateTool.execute({ to: 'Writer', goal: 'check invoice B', deliver_to: 'user', when: 'queue' }, { agent: { id: 'a' } })
  const forwardedA = s1Agent.inbox.nextTurn.find(m => m.source?.transferId === origTransferId)
  assert.ok(forwardedA, 's1 has forwarded invoice A with matching transferId')
  s1Agent.inbox.remove(forwardedA.id)
  s1Agent.session.snapshotEvents = () => [
    { type: 'user/message', data: { id: forwardedA.id, source: forwardedA.source, content: forwardedA.content } },
  ]
  const followupsBefore = s1Agent.calls.filter(([kind]) => kind === 'followup').length

  s1FlushDown = false
  await host.rt.heldBack()

  assert.equal(s1Agent.calls.filter(([kind]) => kind === 'followup').length, followupsBefore, 'heldBack retry must not re-queue already-admitted invoice A')
  assert.equal(bAgent.inbox.nextTurn.length, 0, 'old part inbox cleared after retry')
  assert.equal(host.rt.state.switching.b, undefined, 'switching marker cleared after retry')
  // A was already admitted before flush failed. B waits for its turn on s1.
  const invoiceB = () => s1Agent.inbox.nextTurn.filter(m => m.content?.[0]?.text?.includes('check invoice B'))
  assert.equal(invoiceB().length, 0)
  host.rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 's1', turn: 1, source: forwardedA.source })
  host.rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 's1', turn: 1, info: forwardedA.source, text: 'Invoice A checked' })
  await host.rt.kickScheduler()
  assert.equal(invoiceB().length, 1, 'the separate assignment reaches s1 once A finishes')
})

test('three-part recovery delivers the newest payload for a shared transferId once and never overwrites it with an older retained original', async (t) => {
  const host = makeSwitchFixture()
  t.after(host.stop)
  await host.rt.load()

  const sharedTransferId = 'tr-shared-3part'
  const sharedExchangeId = 'ex-shared-3part'
  const p1 = host.agentOf('b')
  const p2 = host.agentOf('s1')
  p1.inbox.nextTurn.push(createUserMessage({
    id: 'm-p1-orig',
    content: [{ type: 'text', text: 'check invoice A' }],
    source: { kind: SOURCE_KIND, form: 'relay', role: 'request', exchangeId: sharedExchangeId, transferId: sharedTransferId, senderName: 'Chief' },
  }))
  p2.inbox.nextTurn.push(createUserMessage({
    id: 'm-p2-updated',
    content: [{ type: 'text', text: 'check invoice A and check invoice B' }],
    source: { kind: SOURCE_KIND, form: 'relay', role: 'request', exchangeId: sharedExchangeId, transferId: sharedTransferId, senderName: 'Chief' },
  }))

  // Both b (older) and s1 (newer, with handoffPending) remain in state.switching targeting s2!
  const bot = host.rt.state.bots.b
  bot.sessionId = 's2'
  bot.segments = [
    { sessionId: 'b', endedAt: Date.now() - 2_000 },
    { sessionId: 's1', endedAt: Date.now() - 1_000 },
  ]
  host.rt.chatOwners.set('s1', 'b')
  host.rt.chatOwners.set('s2', 'b')
  host.rt.state.switching = {
    b: { botId: 'b' },
    s1: { botId: 'b', handoffPending: true, handoffMeta: { folder: true } },
  }
  await host.rt.save()

  // Recovery runs: must deliver part 2's handoff + part 2's newer payload ONCE on s2,
  // and never forward part 1's stale original ahead of it.
  await host.rt.heldBack()

  const p3 = host.agentOf('s2')
  const followups = p3.calls.filter(([kind]) => kind === 'followup').map(([, m]) => m)
  assert.equal(followups.length, 2, 'part 3 receives handoff followed by exactly one superseding request')
  assert.equal(followups[0].source?.handoff, true, 'newest handoff delivered first')
  assert.match(followups[1].content[0].text, /check invoice A/)
  assert.match(followups[1].content[0].text, /check invoice B/)
  assert.equal(p1.inbox.nextTurn.length, 0, 'part 1 inbox cleared')
  assert.equal(p2.inbox.nextTurn.length, 0, 'part 2 inbox cleared')
  assert.deepEqual(host.rt.state.switching, {}, 'both switching markers cleared')
})

test('undelivered resume handoff followed by non-resuming folder handoff preserves reply routing and joined requests on recovery', async (t) => {
  const host = makeSwitchFixture()
  t.after(host.stop)
  await host.rt.load()

  const bot = host.rt.state.bots.b
  bot.sessionId = 's2'
  bot.segments = [
    { sessionId: 'b', endedAt: Date.now() - 2_000 },
    { sessionId: 's1', endedAt: Date.now() - 1_000 },
  ]
  host.rt.chatOwners.set('s1', 'b')
  host.rt.chatOwners.set('s2', 'b')
  host.ctx.sessionController.page = async (query) => (
    query?.address?.sessionId === 'b'
      ? { records: [{ kind: 'event', event: { seq: 42, time: 1_700_000_000_000, type: 'user/message', data: { content: [{ type: 'text', text: 'Original Planner prompt in part 1' }], source: { kind: 'user' } } } }], hasMore: false }
      : { records: [], hasMore: false }
  )
  // Part 1 ('b') had an interrupted turn answering Planner ('ex-planner') with a joined request;
  // Part 2 ('s1') then hit an idle folder switch whose handoff was also interrupted.
  host.rt.state.switching = {
    b: {
      botId: 'b',
      handoffPending: true,
      handoffMeta: {
        resume: true,
        overflow: false,
        cutoff: false,
        folder: false,
        engine: false,
        bare: false,
        info: { kind: SOURCE_KIND, form: 'relay', role: 'request', exchangeId: 'ex-planner', senderName: 'Planner' },
        joined: [{ info: { kind: SOURCE_KIND, form: 'relay', role: 'request', exchangeId: 'ex-joined-2', senderName: 'Reviewer' }, text: 'check appendix' }],
      },
    },
    s1: {
      botId: 'b',
      handoffPending: true,
      handoffMeta: {
        resume: false,
        overflow: false,
        cutoff: false,
        folder: true,
        engine: false,
        bare: false,
      },
    },
  }
  await host.rt.save()

  await host.rt.heldBack()

  const p3 = host.agentOf('s2')
  const handoffs = p3.calls.filter(([kind, m]) => kind === 'followup' && m.source?.handoff === true).map(([, m]) => m)
  assert.equal(handoffs.length, 1, 'delivers one consolidated handoff package to part 3')
  assert.equal(handoffs[0].source?.resume, true, 'consolidated handoff preserves resume flag from earlier interrupted turn')
  assert.equal(handoffs[0].source?.exchangeId, 'ex-planner', 'consolidated handoff preserves original reply exchangeId')
  assert.equal(handoffs[0].source?.role, 'request', 'consolidated handoff preserves original reply role')
  assert.deepEqual(handoffs[0].source?.joined?.map(item => item.info?.exchangeId), ['ex-joined-2'], 'consolidated handoff preserves joined requests')
  assert.match(handoffs[0].content[0].text, /You were in the middle of a turn/)
  assert.match(handoffs[0].content[0].text, /\[part 1 #42/, 'borrowed fallback transcript from part 1 keeps part 1 anchor (not part 2)')
  assert.deepEqual(host.rt.state.switching, {}, 'both switching markers cleared only after consolidated handoff is durable')
})

test('handOnHeld re-checks destination after source resolution and never moves reminders onto a retiring part', async (t) => {
  const host = makeSwitchFixture()
  t.after(host.stop)
  await host.rt.load()

  const bot = host.rt.state.bots.b
  bot.sessionId = 's1'
  bot.segments = [{ sessionId: 'b', endedAt: Date.now() - 1_000 }]
  host.rt.chatOwners.set('s1', 'b')
  host.rt.state.switching = { b: { botId: 'b' } }
  await host.rt.save()

  const movedSchedules = []
  host.rt.moveSchedules = async (fromId, toId, opts) => {
    const resolved = typeof opts?.resolveTarget === 'function' ? opts.resolveTarget() : toId
    movedSchedules.push([fromId, resolved])
  }

  // While handOnHeld resolves source part 'b', a concurrent folder edit moves b's current part from s1 -> s2.
  let flippedDuringResolve = false
  const origResolve = host.ctx.sessionController.resolveAgent
  host.ctx.sessionController.resolveAgent = async (sid) => {
    const res = await origResolve(sid)
    if (sid === 'b' && !flippedDuringResolve) {
      flippedDuringResolve = true
      bot.sessionId = 's2'
      bot.segments.push({ sessionId: 's1', endedAt: Date.now() })
      host.rt.chatOwners.set('s2', 'b')
    }
    return res
  }

  await host.rt.heldBack()
  // First pass must defer cleanly instead of moving reminders onto retiring s1!
  assert.deepEqual(movedSchedules, [], 'must NOT move reminders onto retiring part s1 when destination changed mid-resolution')
  assert.ok(host.rt.state.switching.b !== undefined, 'old part remains marked for retry against new destination')

  // Next retry resolves s2 cleanly and moves reminders directly to s2.
  await host.rt.heldBack()
  assert.deepEqual(movedSchedules, [['b', 's2']], 'retry moves reminders directly onto live part s2')
  assert.deepEqual(host.rt.state.switching, {}, 'switching marker cleared after moving to s2')
})

test('same-part rollback after failed create keeps PAUSE_NOTE and claimed input ahead of messages queued in next-step and next-turn during the switch', async (t) => {
  const host = makeSwitchFixture({
    fail: {
      onCreate: async () => {
        // Simulate BOTH a steered next-step follow-up AND a next-turn message arriving while create() awaits.
        host.agentOf('b').inbox.nextStep.push(createUserMessage({
          id: 'm-steered-later',
          content: [{ type: 'text', text: 'steered task follow-up' }],
          source: { kind: SOURCE_KIND, form: 'relay', role: 'task-followup', exchangeId: 'ex-steered-later', senderName: 'Chief' },
        }))
        host.agentOf('b').inbox.nextTurn.push(createUserMessage({
          id: 'm-later-1',
          content: [{ type: 'text', text: 'later follow-up' }],
          source: { kind: 'user', exchangeId: 'ex-later-1' },
        }))
        throw new Error('disk full')
      },
    },
  })
  t.after(host.stop)
  await host.rt.load()

  const bAgent = host.agentOf('b')
  bAgent.status = 'running'
  const claimed = createUserMessage({
    id: 'm-claimed-1',
    content: [{ type: 'text', text: 'earlier claimed input' }],
    source: { kind: 'user', exchangeId: 'ex-claimed-1' },
  })
  await host.preStep('b', [claimed], 2)

  assert.equal(await waitFor(() => bAgent.inbox.nextTurn.length === 4 && !host.rt.isSwitchingPart('b')), true)
  const queuedTexts = bAgent.inbox.nextTurn.map(m => m.content?.[0]?.text ?? '')
  assert.match(queuedTexts[0], /DS Bot paused your turn/, 'PAUSE_NOTE must be first')
  assert.equal(queuedTexts[1], 'earlier claimed input', 'claimed input must precede messages queued during switch')
  assert.equal(queuedTexts[2], 'steered task follow-up', 'steered next-step follow-up must not overtake paused/claimed input')
  assert.equal(queuedTexts[3], 'later follow-up', 'later next-turn message stays behind rolled-back turn input')
})

test('same-part rollback keeps queued prompts durable on disk if host stops before waking', async (t) => {
  let atCapsResolve
  const atCaps = new Promise(resolve => { atCapsResolve = resolve })
  let releaseCaps
  const capsPaused = new Promise(resolve => { releaseCaps = resolve })
  const host = makeSwitchFixture({
    fail: {
      onCreate: async () => {
        host.agentOf('b').inbox.nextTurn.push(createUserMessage({
          id: 'm-later-crash',
          content: [{ type: 'text', text: 'Also check the totals' }],
          source: { kind: 'user', exchangeId: 'ex-later-crash' },
        }))
        throw new Error('disk full')
      },
    },
  })
  await host.rt.load()

  let pausedOnce = false
  const origEnsure = host.rt.ensureCapabilities
  host.rt.ensureCapabilities = async (sid) => {
    if (sid === 'b' && !pausedOnce) {
      pausedOnce = true
      atCapsResolve()
      await capsPaused
    }
    return origEnsure(sid)
  }

  const bAgent = host.agentOf('b')
  bAgent.status = 'running'
  await host.preStep('b', [createUserMessage({
    id: 'm-claimed-crash',
    content: [{ type: 'text', text: 'Finish current draft' }],
    source: { kind: 'user', exchangeId: 'ex-claimed-crash' },
  })], 2)

  // Pause right inside rollback's ensureCapabilities (before waking) and inspect persisted inbox on disk!
  await atCaps
  const persisted = JSON.parse(readFileSync(join(host.home, 'fake-inbox.json'), 'utf8'))
  const diskTexts = (persisted.b?.nextTurn ?? []).map(m => m.content?.[0]?.text ?? '')
  assert.equal(diskTexts.length, 3, 'all three prompts must remain in inbox on disk while rollback awaits')
  assert.match(diskTexts[0], /DS Bot paused your turn/)
  assert.equal(diskTexts[1], 'Finish current draft')
  assert.equal(diskTexts[2], 'Also check the totals')

  releaseCaps()
  await host.stop({ keep: true })

  // Reload from disk and verify handOnHeld wakes all three prompts in exact order.
  const second = makeSwitchFixture({ home: host.home })
  t.after(second.stop)
  await second.rt.load()
  await second.rt.heldBack()
  const wokenTexts = second.agentOf('b').calls.filter(([kind]) => kind === 'send').map(([, m]) => m.content?.[0]?.text ?? '')
  assert.equal(wokenTexts.length, 3)
  assert.match(wokenTexts[0], /DS Bot paused your turn/)
  assert.equal(wokenTexts[1], 'Finish current draft')
  assert.equal(wokenTexts[2], 'Also check the totals')
})

test('failed midTurnSoft compaction throttles further mid-turn retries without suppressing idle checkContext switch', async (t) => {
  // 100k usable (104k window, 4k reserve), explicit checkTokens: 40_000 (< 0.8*100k=80k), hard = 95_000, midTurnSoft = 60_000.
  const { rt, calls, runTurn } = await bootRealDshBot(t, {
    contextWindow: 104_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.8,
    withPruner: false,
    config: { checkTokens: 40_000 },
    // Compaction engine declines/fails (condense returns false).
    onCheckpoint: async () => { throw new Error('compaction unavailable') },
    onSteward: async () => ({ text: JSON.stringify({ action: 'switch', reason: 'move on after failed soft compact' }) }),
    onNote: async () => ({ text: validNote('SOFT_FALLBACK_SWITCH') }),
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-s1', name: 'inspect_file', args: { path: 'a.js' } }, usage: { inputTokens: 60_000, outputTokens: 100 } }
      if (step === 2) return { toolCall: { id: 'tc-s2', name: 'inspect_file', args: { path: 'b.js' } }, usage: { inputTokens: 61_000, outputTokens: 100 } }
      return { text: 'TURN_ENDED_AT_61K', usage: { inputTokens: 61_000, outputTokens: 100 } }
    },
  })

  await runTurn('Trigger binding soft line with uncondensable history')
  assert.equal(await waitFor(() => rt.chatOf('m1') !== 'm1', 5_000), true, 'idle checkContext must still run after failed midTurnSoft compaction and switch parts')
  assert.equal(calls.filter(c => c.kind === 'checkpoint').length, 1, 'midTurnSoft must not retry compaction on every subsequent mid-turn step')
  assert.equal(calls.filter(c => c.kind === 'steward').length, 1, 'idle steward must be asked once when turn ends')
})

test('recovery clears acknowledged originals after forward flush even when target switches before reminder cleanup, and keeps distinct pending primary handoffs with accurate part anchors', async (t) => {
  // 1) Acknowledged originals are removed immediately after forward flush succeeds, so if
  // target s1 flips to s2 right before reminder cleanup, retry moves reminders to s2 without
  // replaying prompts s1 already answered.
  {
    const host = makeSwitchFixture()
    t.after(host.stop)
    await host.rt.load()

    const bot = host.rt.state.bots.b
    bot.sessionId = 's1'
    bot.segments = [{ sessionId: 'b', endedAt: Date.now() - 1_000 }]
    host.rt.chatOwners.set('s1', 'b')
    host.rt.state.switching = { b: { botId: 'b' } }
    await host.rt.save()

    const orig = createUserMessage({
      id: 'm-answered-1',
      content: [{ type: 'text', text: 'already answered on s1' }],
      source: { kind: 'user', transferId: 'tr-answered-1' },
    })
    host.agentOf('b').inbox.nextTurn.push(orig)
    // s1 already answered the prompt (present in s1 session log).
    host.agentOf('s1').session.snapshotEvents = () => [
      { type: 'user/message', data: { id: 'm-answered-s1', source: orig.source, content: orig.content } },
    ]
    // During s1's forward confirmation flush, s1 flips to s2 so cleanup defers.
    const origFlush = host.ctx.sessions.flush
    let flippedOnFlush = false
    host.ctx.sessions.flush = async (session) => {
      await origFlush(session)
      if (session.id === 's1' && !flippedOnFlush) {
        flippedOnFlush = true
        bot.sessionId = 's2'
        bot.segments.push({ sessionId: 's1', endedAt: Date.now() })
        host.rt.chatOwners.set('s2', 'b')
      }
    }

    await host.rt.heldBack()
    assert.equal(host.agentOf('b').inbox.nextTurn.length, 0, 'acknowledged original removed immediately after forward flush')
    assert.ok(host.rt.state.switching.b !== undefined, 'marker kept until schedule/archive finishes on live s2')

    // Next recovery pass points at s2 (which has no transfer record of tr-answered-1) -> must NOT replay!
    await host.rt.heldBack()
    const s2Followups = host.agentOf('s2').calls.filter(([kind]) => kind === 'followup')
    assert.equal(s2Followups.length, 0, 'already-answered prompt must never replay on s2')
    assert.deepEqual(host.rt.state.switching, {}, 'switching marker cleared on s2')
  }

  // 2) Two distinct pending primary handoffs recover as separate full handoffs (no empty-text joined demotion),
  // and borrowing part 1's transcript stamps anchors with part 1 (not part 2).
  {
    const host = makeSwitchFixture()
    t.after(host.stop)
    await host.rt.load()

    const bot = host.rt.state.bots.b
    bot.sessionId = 's2'
    bot.segments = [
      { sessionId: 'b', endedAt: Date.now() - 2_000 },
      { sessionId: 's1', endedAt: Date.now() - 1_000 },
    ]
    host.rt.chatOwners.set('s1', 'b')
    host.rt.chatOwners.set('s2', 'b')
    host.ctx.sessionController.page = async (query) => {
      if (query?.address?.sessionId === 'b') {
        return {
          records: [
            { kind: 'event', event: { seq: 42, time: 1_700_000_000_000, type: 'user/message', data: { content: [{ type: 'text', text: 'Inspect attached report from part 1' }], source: { kind: 'user' } } } },
          ],
          hasMore: false,
        }
      }
      return { records: [], hasMore: false }
    }
    host.rt.state.switching = {
      b: {
        botId: 'b',
        handoffPending: true,
        handoffMeta: {
          resume: true,
          info: { kind: SOURCE_KIND, form: 'relay', role: 'request', exchangeId: 'ex-primary-1', senderName: 'Planner' },
        },
      },
      s1: {
        botId: 'b',
        handoffPending: true,
        handoffMeta: {
          resume: true,
          info: { kind: SOURCE_KIND, form: 'relay', role: 'request', exchangeId: 'ex-primary-2', senderName: 'Reviewer' },
        },
      },
    }
    await host.rt.save()

    await host.rt.heldBack()
    const p3Handoffs = host.agentOf('s2').calls.filter(([kind, m]) => kind === 'followup' && m.source?.handoff === true).map(([, m]) => m)
    assert.equal(p3Handoffs.length, 2, 'two distinct primary requests recover as separate handoffs without payload-less joined demotion')
    assert.equal(p3Handoffs[0].source?.exchangeId, 'ex-primary-1')
    assert.equal(p3Handoffs[0].source?.joined, undefined, 'primary 1 is not demoted to empty-text joined')
    assert.match(p3Handoffs[0].content[0].text, /\[part 1 #42/, 'anchors from part 1 use part 1 number')
    assert.equal(p3Handoffs[1].source?.exchangeId, 'ex-primary-2')
    assert.equal(p3Handoffs[1].source?.joined, undefined)
    assert.deepEqual(host.rt.state.switching, {}, 'both switching markers cleared')
  }
})

test('real DSH held recovery does not replay a logged legacy handoff across consecutive parts (#3349)', async (t) => {
  const { root, rt, calls, runTurn, archived } = await bootRealDshBot(t, {
    onTurn: async () => ({ text: 'received' }),
    withPersistence: true,
  })
  const exchangeId = 'legacy-exchange'
  const { agent: middle } = await root.sessionController.create({})
  const { agent: fresh } = await root.sessionController.create({})
  for (const [part, number] of [[middle, 2], [fresh, 3]]) {
    await runTurn(`[Handoff · part ${number}]\nResume the same request`, part, {
      kind: SOURCE_KIND, role: 'handoff', form: 'relay', handoff: true, resume: true, exchangeId,
    })
    assert.equal(await root.sessions.flush(part.session), true)
  }
  const receipts = () => fresh.session.snapshotEvents().filter(ev => ev.type === 'user/message'
    && ev.data.source?.handoff === true && ev.data.source.exchangeId === exchangeId).length
  const turns = () => calls.filter(call => call.kind === 'turn').length
  assert.deepEqual([turns(), receipts()], [2, 1])

  const bot = rt.state.bots.m1
  bot.sessionId = fresh.id
  bot.segments = [{ sessionId: 'm1', endedAt: 1 }, { sessionId: middle.id, endedAt: 2 }]
  rt.chatOwners.set(middle.id, bot.id)
  rt.chatOwners.set(fresh.id, bot.id)
  rt.state.switching = {
    m1: { botId: bot.id, handoffPending: true, handoffMeta: { resume: true, info: { exchangeId } } },
  }
  await rt.save()
  await rt.heldBack()
  await fresh.whenIdle()

  assert.deepEqual([turns(), receipts()], [2, 1], 'do not restart the model turn or log another handoff')
  assert.deepEqual(rt.state.switching, {})
  assert.deepEqual(archived, ['m1'])
})

for (const corrupt of [true, false]) {
  test(`held recovery confirms a saved handoff ${corrupt ? 'from a corrupt source part' : 'without an injected agents service'} (#3349)`, async (t) => {
    const flushed = []
    const host = makeSwitchFixture({ fail: { onFlush: session => { flushed.push(session.id) } } })
    t.after(host.stop)
    await host.rt.load()

    const bot = host.rt.state.bots.b
    bot.sessionId = 's1'
    bot.segments = [{ sessionId: 'b', endedAt: 1 }]
    host.rt.chatOwners.set('s1', 'b')
    const exchangeId = 'ex-corrupt-source'
    host.rt.state.switching = {
      b: { botId: 'b', handoffPending: true, toolHistoryRepair: true, handoffMeta: { resume: true, info: { exchangeId } } },
    }
    let loggedExchange = corrupt ? 'another-exchange' : exchangeId
    const fresh = host.agentOf('s1')
    fresh.session.snapshotEvents = () => [{
      type: 'user/message',
      data: {
        content: [{ type: 'text', text: '[Handoff · part 2]\nSaved context' }],
        source: { kind: SOURCE_KIND, form: 'handoff', handoff: true, exchangeId: loggedExchange },
      },
    }]
    let oldOpens = 0
    const resolve = host.ctx.sessionController.resolveAgent
    host.ctx.sessionController.resolveAgent = async (id) => {
      if (id === 'b') {
        oldOpens += 1
        if (corrupt) throw Object.assign(new Error('source cannot be read'), { name: 'SessionFormatError' })
      }
      return resolve(id)
    }
    Object.defineProperty(host.ctx, 'agents', {
      get() { throw new Error('cannot get property "agents" without inject') },
    })
    const warnings = []
    host.rt.warn = (...args) => warnings.push(args)
    await host.rt.save()

    if (corrupt) {
      await host.rt.heldBack()
      assert.equal(host.state().switching.b?.handoffPending, true, 'an unrelated handoff cannot settle recovery')
      assert.deepEqual(host.archived, [])
      assert.deepEqual(fresh.calls, [])
      loggedExchange = exchangeId
      const flush = host.ctx.sessions.flush
      let durable = false
      host.ctx.sessions.flush = async (session) => {
        await flush(session)
        return durable
      }
      await host.rt.heldBack()
      assert.equal(host.state().switching.b?.handoffPending, true, 'an unconfirmed flush cannot settle recovery')
      assert.deepEqual(host.archived, [])
      durable = true
      const archiveSession = host.ctx.workspaceRegistry.archiveSession
      let failArchive = true
      host.ctx.workspaceRegistry.archiveSession = async (...args) => {
        if (failArchive) {
          failArchive = false
          throw new Error('transient archive failure')
        }
        return archiveSession(...args)
      }
    }

    await host.rt.heldBack()
    await host.rt.heldBack()

    assert.deepEqual(flushed, corrupt ? ['s1', 's1'] : ['s1'], `confirm the saved handoff on the successor: ${warnings.flat().join(' ')}`)
    assert.equal(oldOpens, corrupt ? 3 : 1, 'do not reopen a corrupt source after verifying the handoff')
    assert.deepEqual(fresh.calls, [], 'do not enqueue another handoff')
    assert.deepEqual(host.archived, [['b', { stopActivity: true }]])
    assert.deepEqual(host.state().switching, {}, 'remove the persisted retry marker')
    assert.equal(warnings.some(([message]) => message.includes('remaining input') && message.includes('corrupt')), corrupt)
  })
}

async function makeCorruptHandoffChain(t) {
  const host = makeSwitchFixture()
  t.after(host.stop)
  await host.rt.load()
  const bot = host.rt.state.bots.b
  bot.sessionId = 's2'
  bot.segments = [{ sessionId: 'b', endedAt: 1 }, { sessionId: 's1', endedAt: 2 }]
  host.rt.chatOwners.set('s1', 'b')
  host.rt.chatOwners.set('s2', 'b')
  host.rt.state.switching = {
    b: { botId: 'b', handoffPending: true, handoffMeta: { resume: true, info: { exchangeId: 'ex-corrupt' } } },
    s1: { botId: 'b' },
  }
  const resolve = host.ctx.sessionController.resolveAgent
  host.ctx.sessionController.resolveAgent = async (id) => {
    if (id === 'b') throw Object.assign(new Error('source cannot be read'), { name: 'SessionFormatError' })
    return resolve(id)
  }
  const flush = host.ctx.sessions.flush
  host.ctx.sessions.flush = async (session) => {
    await flush(session)
    return true
  }
  return host
}

test('held recovery does not use an unrelated receipt for a corrupt part in a chain (#3349)', async (t) => {
  const host = await makeCorruptHandoffChain(t)
  Object.assign(host.rt.state.switching.s1, {
    handoffPending: true,
    handoffMeta: { resume: true, info: { kind: 'user' } },
  })
  host.agentOf('s2').session.snapshotEvents = () => [{
    type: 'user/message',
    data: { source: { kind: SOURCE_KIND, form: 'handoff', handoff: true, exchangeId: 'ex-unrelated' } },
  }]
  await host.rt.save()
  await host.rt.heldBack()

  assert.equal(host.state().switching.b?.handoffPending, true, 'keep the corrupt part pending without its own receipt')
  assert.equal(host.archived.some(([id]) => id === 'b'), false)
})

for (const immediate of [true, false]) {
  test(`held recovery handles an untagged same-exchange receipt ${immediate ? 'on the immediate successor' : 'across an intervening part'} (#3349)`, async (t) => {
    const host = await makeCorruptHandoffChain(t)
    const bot = host.rt.state.bots.b
    if (immediate) {
      bot.sessionId = 's1'
      bot.segments.pop()
      delete host.rt.state.switching.s1
    }
    const fresh = host.agentOf(bot.sessionId)
    fresh.session.snapshotEvents = () => [{
      type: 'user/message',
      data: {
        content: [{ type: 'text', text: `[Handoff · part ${immediate ? 2 : 3}]\nSaved context` }],
        source: { kind: SOURCE_KIND, handoff: true, resume: true, exchangeId: 'ex-corrupt' },
      },
    }]
    await host.rt.save()
    await host.rt.heldBack()

    assert.equal(host.state().switching.b?.handoffPending, immediate ? undefined : true)
    assert.equal(host.archived.some(([id]) => id === 'b'), immediate)
    assert.deepEqual(fresh.calls, [])
  })
}

test('held recovery rejects a corrupt part receipt tagged for another part of the same exchange (#3349)', async (t) => {
  const host = await makeCorruptHandoffChain(t)
  host.agentOf('s2').session.snapshotEvents = () => [{
    type: 'user/message',
    data: { source: { kind: SOURCE_KIND, handoff: true, exchangeId: 'ex-corrupt', handoffFrom: 's1' } },
  }]
  await host.rt.save()
  await host.rt.heldBack()

  assert.equal(host.state().switching.b?.handoffPending, true, 'a shared exchange does not identify the source part')
  assert.equal(host.archived.some(([id]) => id === 'b'), false)
})

for (const corrupt of [true, false]) {
  test(`held recovery recognizes a same-exchange continuation via a logged predecessor receipt (${corrupt ? 'corrupt' : 'readable'} source, #3349)`, async (t) => {
    const host = await makeCorruptHandoffChain(t)
    if (!corrupt) host.ctx.sessionController.resolveAgent = async id => ({ agent: host.agentOf(id) })
    delete host.rt.state.switching.s1
    for (const [id, from] of [['s1', 'b'], ['s2', 's1']]) {
      host.agentOf(id).session.snapshotEvents = () => [{
        type: 'user/message',
        data: { source: { kind: SOURCE_KIND, handoff: true, resume: true, exchangeId: 'ex-corrupt', handoffFrom: from } },
      }]
    }
    await host.rt.save()
    await host.rt.heldBack()

    assert.deepEqual(host.agentOf('s2').calls, [], 'do not replay the original handoff on the final part')
    assert.equal(host.state().switching.b, undefined)
    assert.ok(host.archived.some(([id]) => id === 'b'))
  })
}

for (const immediate of [true, false]) {
  test(`held recovery rejects a forwarded legacy package ${immediate ? 'on the immediate successor' : 'as a predecessor link'} (#3349)`, async (t) => {
    const host = await makeCorruptHandoffChain(t)
    const { rt } = host
    const bot = rt.state.bots.b
    bot.sessionId = 's1'
    bot.segments = [{ sessionId: 'prior', endedAt: 1 }, { sessionId: 'b', endedAt: 2 }]
    rt.chatOwners.delete('b')
    rt.pastOwners.set('b', { botId: 'b' })
    delete rt.state.switching.s1

    const legacyPackage = (number) => createUserMessage({
      content: [{ type: 'text', text: `[Handoff · part ${number}]\nResume the same request` }],
      source: { kind: SOURCE_KIND, role: 'handoff', form: 'relay', handoff: true, resume: true, exchangeId: 'ex-corrupt' },
    })
    const received = host.agentOf('s1')
    await host.preStep('b', [legacyPackage(2)])
    assert.equal(received.calls.length, 1, 'the retiring-part pre-step hook forwards the package')
    const forwarded = received.calls[0][1]
    assert.equal(forwarded.source.handoffFrom, undefined)
    assert.match(forwarded.content[0].text, /^\[Handoff · part 2\]/)
    received.inbox.remove(forwarded.id)
    received.session.snapshotEvents = () => [{ type: 'user/message', data: { message: forwarded } }]

    if (!immediate) {
      bot.sessionId = 's2'
      bot.segments.push({ sessionId: 's1', endedAt: 3 })
      host.agentOf('s2').session.snapshotEvents = () => [{ type: 'user/message', data: { message: legacyPackage(4) } }]
    }
    await rt.save()
    await rt.heldBack()

    assert.equal(host.state().switching.b?.handoffPending, true, 'part 2 still has no receipt for its own handoff')
    assert.equal(host.archived.some(([id]) => id === 'b'), false)
  })
}

for (const middleReceipt of ['logged', 'inherited', 'wrong exchange']) {
  test(`held recovery checks the ${middleReceipt} legacy link before settling a corrupt source (#3349)`, async (t) => {
    const host = await makeCorruptHandoffChain(t)
    const middle = host.agentOf('s1').session
    const fresh = host.agentOf('s2')
    const receipt = (number, exchangeId) => ({
      type: 'user/message',
      data: {
        content: [{ type: 'text', text: `[Handoff · part ${number}]\nSaved context` }],
        source: { kind: SOURCE_KIND, handoff: true, resume: true, exchangeId },
      },
    })
    middle.inheritedEventCount = middleReceipt === 'inherited' ? 1 : 0
    middle.snapshotEvents = (from = 0) => [receipt(2, middleReceipt === 'wrong exchange' ? 'other' : 'ex-corrupt')].slice(from)
    fresh.session.snapshotEvents = () => [receipt(3, 'ex-corrupt')]
    await host.rt.save()
    await host.rt.heldBack()

    const linked = middleReceipt === 'logged'
    assert.equal(host.state().switching.b?.handoffPending, linked ? undefined : true)
    assert.equal(host.archived.some(([id]) => id === 'b'), linked)
    assert.deepEqual(fresh.calls, [])
  })
}

test('held recovery settles a corrupt idle part using its tagged receipt without a pending exchange ID (#3349)', async (t) => {
  const host = await makeCorruptHandoffChain(t)
  host.rt.state.switching.b.handoffMeta = { resume: false }
  const fresh = host.agentOf('s2')
  fresh.session.snapshotEvents = () => [{
    type: 'user/message',
    data: { source: { kind: SOURCE_KIND, handoff: true, exchangeId: 'generated-for-idle', handoffFrom: 'b' } },
  }]
  await host.rt.save()
  await host.rt.heldBack()

  assert.equal(host.state().switching.b, undefined, 'the exact source receipt settles the idle handoff')
  assert.deepEqual(fresh.calls, [], 'do not enqueue another handoff')
  assert.ok(host.archived.some(([id]) => id === 'b'))
})

test('held recovery forwards newer saved input past an unconfirmed corrupt handoff (#3349)', async (t) => {
  const host = await makeCorruptHandoffChain(t)
  host.agentOf('s1').inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: 'newer saved request' }],
    source: { kind: 'user', transferId: 'newer-request' },
  }))
  await host.rt.save()
  await host.rt.heldBack()
  await host.rt.heldBack()

  assert.deepEqual(host.agentOf('s2').inbox.nextTurn.map(message => message.content[0].text), ['newer saved request'])
  assert.deepEqual(host.agentOf('s1').inbox.nextTurn, [])
  assert.equal(host.state().switching.b?.handoffPending, true)
  assert.deepEqual(host.archived.map(([id]) => id), ['s1'])
})

test('held recovery carries readable idle context despite an unrelated handoff receipt (#3349)', async (t) => {
  const host = await makeCorruptHandoffChain(t)
  Object.assign(host.rt.state.switching.s1, { handoffPending: true, handoffMeta: { resume: false } })
  const fresh = host.agentOf('s2')
  fresh.session.snapshotEvents = () => [{
    type: 'user/message',
    data: {
      content: [{ type: 'text', text: '[Handoff · part 2]\nContext from an earlier part' }],
      source: { kind: SOURCE_KIND, form: 'handoff', handoff: true, exchangeId: 'ex-unrelated' },
    },
  }]
  host.ctx.sessionController.page = async ({ address }) => ({
    records: address.sessionId === 's1' ? [{
      kind: 'event',
      event: { seq: 42, time: 1_700_000_000_000, type: 'user/message', data: {
        content: [{ type: 'text', text: 'Context from the readable idle part' }],
        source: { kind: 'user' },
      } },
    }] : [],
    hasMore: false,
  })
  const flush = host.ctx.sessions.flush
  let failOnce = true
  host.ctx.sessions.flush = async (session) => {
    if (session.id === 's2' && failOnce) {
      failOnce = false
      throw new Error('transient handoff flush failure')
    }
    return flush(session)
  }
  await host.rt.save()
  await host.rt.heldBack()

  const handoffs = () => fresh.calls.filter(([kind, message]) => kind === 'followup' && message.source?.handoff)
  assert.equal(handoffs().length, 1, 'write the idle handoff rather than accepting the unrelated receipt')
  assert.match(handoffs()[0][1].content[0].text, /Context from the readable idle part/)
  assert.equal(host.state().switching.s1?.handoffPending, true, 'wait for the idle handoff to flush before archiving')
  assert.deepEqual(host.archived, [])

  await host.rt.heldBack()
  assert.equal(handoffs().length, 1, 'retry flushes the same handoff without duplicating it')
  assert.equal(host.state().switching.b?.handoffPending, true)
  assert.deepEqual(host.archived.map(([id]) => id), ['s1'])
})

test('held recovery recognizes a legacy saved idle handoff without replaying it (#3349)', async (t) => {
  const host = await makeCorruptHandoffChain(t)
  Object.assign(host.rt.state.switching.s1, { handoffPending: true, handoffMeta: { resume: false } })
  const fresh = host.agentOf('s2')
  fresh.session.snapshotEvents = () => [{
    type: 'user/message',
    data: {
      content: [{ type: 'text', text: '[Handoff · part 3]\nPreviously saved idle context' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'handoff', handoff: true },
    },
  }]
  await host.rt.save()
  await host.rt.heldBack()

  assert.deepEqual(fresh.calls, [], 'do not replay the legacy idle handoff')
  assert.equal(host.state().switching.b?.handoffPending, true, 'the legacy handoff is not a receipt for the corrupt part')
  assert.deepEqual(host.archived.map(([id]) => id), ['s1'])
})

test('held recovery does not replay a saved non-resuming bare overflow handoff (#3349)', async (t) => {
  const host = await makeCorruptHandoffChain(t)
  Object.assign(host.rt.state.switching.s1, {
    handoffPending: true,
    handoffMeta: { resume: false, overflow: true, bare: true },
  })
  const fresh = host.agentOf('s2')
  fresh.session.snapshotEvents = () => [{
    type: 'user/message',
    data: {
      content: [{ type: 'text', text: '[Handoff · part 3]\nPreviously saved bare overflow context' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'handoff', handoff: true, exchangeId: 'legacy-generated-exchange' },
    },
  }]
  await host.rt.save()
  await host.rt.heldBack()

  assert.deepEqual(fresh.calls, [], 'do not replay the saved non-resuming handoff as active input')
  assert.equal(host.state().switching.b?.handoffPending, true)
  assert.deepEqual(host.archived.map(([id]) => id), ['s1'])
})

for (const { label, meta, source, state, replay = false, intervening = false, corruptWithoutExchange = false } of [
  { label: 'legacy receipt already in the live inbox without metadata', state: 'live' },
  { label: 'legacy resuming overflow queued in the journal', meta: { resume: true, overflow: true }, source: { resume: true }, state: 'queued' },
  { label: 'legacy runtime-lost receipt claimed before logging', meta: { resume: true, runtimeLost: true, runtimeLostHasUnread: true }, state: 'claimed' },
  { label: 'legacy receipt in derived messages', state: 'derived' },
  { label: 'canceled legacy receipt', state: 'canceled', replay: true },
  { label: 'same heading tagged for a different source part', source: { handoffFrom: 'b' }, state: 'logged', replay: true },
  { label: 'same heading without a handoff marker', source: { handoff: false }, state: 'logged', replay: true },
  { label: 'same heading across an intervening part', state: 'logged', intervening: true, replay: true },
  { label: 'legacy receipt beside a corrupt part without an exchange ID', state: 'logged', corruptWithoutExchange: true },
]) {
  test(`held recovery handles ${label} (#3349)`, async (t) => {
    const host = await makeCorruptHandoffChain(t)
    Object.assign(host.rt.state.switching.s1, { handoffPending: true, handoffMeta: meta })
    if (intervening) host.rt.state.bots.b.segments.push({ sessionId: 'intervening', endedAt: 3 })
    if (corruptWithoutExchange) delete host.rt.state.switching.b.handoffMeta.info
    const fresh = host.agentOf('s2')
    const receipt = createUserMessage({
      content: [{ type: 'text', text: `[Handoff · part ${intervening ? 4 : 3}]\nPreviously saved context` }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'handoff', handoff: true, ...source },
    })
    const events = []
    const logged = { type: 'user/message', data: { message: receipt } }
    if (state === 'live') fresh.inbox.append('next-turn', receipt)
    else if (state === 'derived') fresh.session.deriveMessages = () => [receipt]
    else {
      fresh.session.snapshotEvents = () => events
      if (state === 'logged') events.push(logged)
      else {
        events.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [receipt] } })
        if (state !== 'queued') {
          events.push({ type: 'agent/inbox/spliced', data: {
            target: 'next-turn', start: 0, removedCount: 1, inserted: [],
            ...(state === 'canceled' ? { outcome: 'canceled' } : {}),
          } })
        }
      }
    }
    await host.rt.save()
    await host.rt.heldBack()
    if (state === 'claimed') {
      assert.deepEqual(fresh.calls, [])
      assert.equal(host.state().switching.s1?.handoffPending, true)
      assert.deepEqual(host.archived, [])
      events.push(logged)
      await host.rt.heldBack()
    }
    const handoffs = fresh.calls.filter(([kind, message]) => kind === 'followup' && message.source?.handoff)
    assert.equal(handoffs.length, replay ? 1 : 0)
    assert.equal(host.state().switching.b?.handoffPending, true)
    assert.deepEqual(host.archived.map(([id]) => id), ['s1'])
  })
}

test('ensureHandoffDelivered still flushes fresh.session when handoff already exists in memory (inbox or deriveMessages) with no held input', async (t) => {
  // 1) Handoff sits in fresh.inbox after an initial flush failure, with ZERO held user input.
  {
    let s1Flushes = 0
    let failS1Flushes = 1
    const host = makeSwitchFixture({
      fail: {
        onFlush: (session) => {
          if (session.id !== 's1') return
          s1Flushes += 1
          if (failS1Flushes > 0) {
            failS1Flushes -= 1
            throw new Error('transient s1 handoff flush failure')
          }
        },
      },
    })
    t.after(host.stop)
    await host.rt.load()

    const bot = host.rt.state.bots.b
    bot.sessionId = 's1'
    bot.segments = [{ sessionId: 'b', endedAt: Date.now() - 1_000 }]
    host.rt.chatOwners.set('s1', 'b')
    host.rt.state.switching = {
      b: {
        botId: 'b',
        handoffPending: true,
        handoffMeta: {
          resume: false,
          overflow: false,
          cutoff: false,
          folder: true,
          engine: false,
          bare: false,
        },
      },
    }
    await host.rt.save()

    // Seed the unflushed handoff copy in s1.inbox (simulating a failed initial flush #1) with no held input in b.inbox.
    const s1 = host.agentOf('s1')
    s1.followup(createUserMessage({
      content: [{ type: 'text', text: '[Handoff · part 2]\nCarried context' }],
      source: { kind: SOURCE_KIND, form: 'handoff', handoff: true, handoffFrom: 'b' },
    }))
    const followupsBefore = s1.calls.filter(([kind]) => kind === 'followup').length

    // First retry fails flush on s1: must NOT clear handoffPending or archive old part b!
    await host.rt.heldBack()
    assert.equal(s1Flushes, 1, 'retry must attempt ctx.sessions.flush(fresh.session) even when handoff is in fresh.inbox')
    assert.equal(host.state().switching.b?.handoffPending, true, 'handoffPending stays persisted while flush fails')
    assert.deepEqual(host.archived, [], 'old part must not be archived before handoff flush succeeds')
    assert.equal(s1.calls.filter(([kind]) => kind === 'followup').length, followupsBefore, 'retry must not duplicate the handoff message')

    // Second retry succeeds flush on s1: clears handoffPending, archives old part b, still no duplicate handoff.
    await host.rt.heldBack()
    assert.equal(s1Flushes, 2, 'second retry flushes fresh.session to confirm durability')
    assert.equal(s1.calls.filter(([kind]) => kind === 'followup').length, followupsBefore, 'still no duplicate handoff message')
    assert.deepEqual(host.archived, [['b', { stopActivity: true }]], 'old part archived only after flush succeeds')
    assert.deepEqual(host.state().switching, {}, 'switching marker cleared only after flush succeeds')
  }

  // 2) Handoff already claimed into fresh.session.deriveMessages() while handoffPending is still true.
  {
    let s1Flushes = 0
    let failOnce = true
    const host = makeSwitchFixture({
      fail: {
        onFlush: (session) => {
          if (session.id !== 's1') return
          s1Flushes += 1
          if (failOnce) {
            failOnce = false
            throw new Error('transient s1 log flush failure')
          }
        },
      },
    })
    t.after(host.stop)
    await host.rt.load()

    const bot = host.rt.state.bots.b
    bot.sessionId = 's1'
    bot.segments = [{ sessionId: 'b', endedAt: Date.now() - 1_000 }]
    host.rt.chatOwners.set('s1', 'b')
    host.rt.state.switching = {
      b: {
        botId: 'b',
        handoffPending: true,
        handoffMeta: {
          resume: true,
          info: { kind: SOURCE_KIND, form: 'relay', role: 'request', exchangeId: 'ex-claimed-handoff', senderName: 'Chief' },
        },
      },
    }
    await host.rt.save()

    const s1 = host.agentOf('s1')
    s1.session.deriveMessages = () => [{
      role: 'user',
      content: [{ type: 'text', text: '[Handoff · part 2]\nClaimed but unflushed' }],
      source: { kind: SOURCE_KIND, form: 'handoff', handoff: true, exchangeId: 'ex-claimed-handoff' },
    }]

    await host.rt.heldBack()
    assert.equal(s1Flushes, 1, 'retry must flush fresh.session when handoff is in deriveMessages()')
    assert.equal(host.state().switching.b?.handoffPending, true, 'handoffPending stays set when flush fails')
    assert.deepEqual(host.archived, [])

    await host.rt.heldBack()
    assert.equal(s1Flushes, 2)
    assert.equal(s1.calls.filter(([kind]) => kind === 'followup').length, 0, 'must not inject duplicate handoff')
    assert.deepEqual(host.archived, [['b', { stopActivity: true }]])
    assert.deepEqual(host.state().switching, {})
  }

  // 3) Handoff already claimed out of fresh.inbox during preStep (logged as agent/inbox/spliced
  // removal before user/message is written) while handoffPending is still true:
  // recovery MUST defer (neither duplicate nor clear handoffPending) until user/message lands.
  {
    let s1Flushes = 0
    let failOnce = true
    const host = makeSwitchFixture({
      fail: {
        onFlush: (session) => {
          if (session.id !== 's1') return
          s1Flushes += 1
          if (failOnce) {
            failOnce = false
            throw new Error('transient s1 claimed-window flush failure')
          }
        },
      },
    })
    t.after(host.stop)
    await host.rt.load()

    const bot = host.rt.state.bots.b
    bot.sessionId = 's1'
    bot.segments = [{ sessionId: 'b', endedAt: Date.now() - 1_000 }]
    host.rt.chatOwners.set('s1', 'b')
    host.rt.state.switching = {
      b: {
        botId: 'b',
        handoffPending: true,
        handoffMeta: {
          resume: true,
          info: { kind: SOURCE_KIND, form: 'relay', role: 'request', exchangeId: 'ex-inflight-claim', senderName: 'Chief' },
        },
      },
    }
    await host.rt.save()

    const s1 = host.agentOf('s1')
    const claimedHandoff = createUserMessage({
      content: [{ type: 'text', text: '[Handoff · part 2]\nIn-flight claim window' }],
      source: { kind: SOURCE_KIND, form: 'handoff', handoff: true, exchangeId: 'ex-inflight-claim' },
    })
    const events = [
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [claimedHandoff] } },
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    ]
    s1.session.snapshotEvents = () => events

    // While only the claim exists (no user/message yet), heldBack MUST defer:
    // keep handoffPending=true, do not archive old part, do not inject a duplicate.
    await host.rt.heldBack()
    assert.equal(s1Flushes, 0, 'in-flight claim defers without treating removal flush as durable delivery')
    assert.equal(host.state().switching.b?.handoffPending, true, 'handoffPending must stay set while handoff is only claimed')
    assert.equal(s1.calls.filter(([kind]) => kind === 'followup').length, 0, 'must not inject duplicate handoff during preStep claim window')
    assert.deepEqual(host.archived, [], 'old part must stay unarchived while handoff is only claimed')

    // Once user/message lands, retry #1 (flush fails) still keeps handoffPending=true.
    events.push({ type: 'user/message', data: { message: claimedHandoff } })
    await host.rt.heldBack()
    assert.equal(s1Flushes, 1, 'retry after user/message lands must flush fresh.session')
    assert.equal(host.state().switching.b?.handoffPending, true)
    assert.deepEqual(host.archived, [])

    // Retry #2 (flush succeeds): clears handoffPending and archives old part with zero duplicates.
    await host.rt.heldBack()
    assert.equal(s1Flushes, 2)
    assert.equal(s1.calls.filter(([kind]) => kind === 'followup').length, 0, 'must not inject duplicate handoff')
    assert.deepEqual(host.archived, [['b', { stopActivity: true }]])
    assert.deepEqual(host.state().switching, {})
  }
})

test('real DSH JSONL persistence flushes buffered handoff out of drainPaused on retry before clearing handoffPending and archiving old part', async (t) => {
  const rootDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-pr1-jsonl-')))
  const home = join(rootDir, 'home')
  const sessionsDir = join(rootDir, 'sessions')
  mkdirSync(home, { recursive: true })
  mkdirSync(sessionsDir, { recursive: true })

  const root = new Context()
  await root.plugin(JsonlPersistence, { root: sessionsDir, compression: 'none' })
  await mountAgentLoopTestDependencies(root)
  await root.plugin(TokenMeter)
  await root.plugin(BasicCompactionEngine)

  class MinimalAdapter extends LlmAdapter {
    providerInfo() { return { id: 'mock', name: 'mock' } }
    async listModels() { return [{ id: 'm', name: 'm', inputModalities: ['text'] }] }
    async resolveModel(provider, id) {
      return {
        provider,
        id,
        name: id,
        inputModalities: ['text'],
        context: { contextWindow: 50_000 },
        defaultMaxTokens: 4_000,
      }
    }
    async *stream(req) {
      const text = ['compaction', 'handoff', 'steward'].includes(req.purpose)
        ? (req.system?.includes('context steward')
          ? JSON.stringify({ action: 'switch', reason: 'move on' })
          : validNote('jsonl-handoff-marker'))
        : 'reply ok'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'usage', usage: { inputTokens: 35_000, outputTokens: 100 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  root.llm.registerAdapter(['mock'], new MinimalAdapter())
  await mountAgentLoopTestHarness(root)
  const { agents, sessionPersistence } = await new Promise(resolve => root.inject(['agents', 'sessionPersistence'], resolve))

  // Inject real persistence write failures inside JsonlSessionHandle.persistContiguous for part-1's
  // handoff batch so JsonlSessionHandle enters genuine `drainPaused = true` and retains buffered events
  // without background 200ms auto-drain until explicit sessions.flush() succeeds.
  let handoffPersistAttempts = 0
  let failHandoffPersists = 2
  let part1Handle
  const origCreate = sessionPersistence.create.bind(sessionPersistence)
  sessionPersistence.create = async (header, options) => {
    const handle = await origCreate(header, options)
    if (header?.id === 'part-1') {
      part1Handle = handle
      const origPersist = handle.persistContiguous.bind(handle)
      handle.persistContiguous = async (batch) => {
        const hasHandoff = Array.isArray(batch) && batch.some(ev =>
          ev.type === 'agent/inbox/spliced'
          && Array.isArray(ev.data?.inserted)
          && ev.data.inserted.some(m => m?.source?.handoff === true))
        if (hasHandoff) {
          handoffPersistAttempts += 1
          if (failHandoffPersists > 0) {
            failHandoffPersists -= 1
            throw new Error('simulated JSONL disk write failure')
          }
        }
        return origPersist(batch)
      }
    }
    return handle
  }

  const readDiskHandoffInserts = async () => {
    const readHandle = await sessionPersistence.open('part-1', 'read')
    try {
      const { events } = await readHandle.read()
      return events.filter(ev =>
        ev.type === 'agent/inbox/spliced'
        && Array.isArray(ev.data?.inserted)
        && ev.data.inserted.some(m => m?.source?.handoff === true))
    } finally {
      await readHandle.close()
    }
  }

  const archived = []
  let partCounter = 0
  root.provide('sessionTitle', { setTitle: async () => {}, rename: async () => {} })
  root.provide('workspaceRegistry', {
    archiveSession: async id => { archived.push(String(id)) },
    unarchiveSession: async () => {},
    resolveByPath: async () => ({ id: 'ws-1', path: home }),
    create: async () => ({ id: 'ws-1', path: home }),
    get: () => ({ id: 'ws-1', path: home }),
    list: () => [{ id: 'ws-1', path: home }],
    listAll: async () => [{ id: 'ws-1', path: home }],
  })
  root.provide('connection', { fetch: { register: () => () => {} } })
  root.provide('sessionController', {
    resolveAgent: async id => ({ agent: agents.get(id) }),
    selectModel: async () => {},
    page: async ({ address, beforeSeq, throughSeq, maxMessages = 200 }) => {
      const events = agents.get(address.sessionId)?.session?.snapshotEvents?.() ?? []
      const filtered = events.filter(ev =>
        (throughSeq === undefined || ev.seq <= throughSeq)
        && (beforeSeq === undefined || ev.seq < beforeSeq))
      const slice = filtered.slice(-maxMessages)
      return { records: slice.map(event => ({ event })), hasMore: filtered.length > slice.length }
    },
    create: async ({ cwd }) => {
      const id = `part-${++partCounter}`
      const created = await agents.create({
        sessionId: id,
        agentOptions: { provider: 'mock', model: 'm', maxTokens: 4_000 },
        meta: { cwd: cwd ?? home },
      })
      return { sessionId: id, agent: created.agent }
    },
  })
  await new Promise(resolve => root.inject(['sessionTitle', 'workspaceRegistry', 'connection', 'sessionController'], resolve))

  t.after(async () => {
    await root.fiber.dispose()
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['m1'],
    revision: 1,
    bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', instructions: '', createdAt: 1, model: 'mock/m' } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const rt = createRuntime(root, { home, checkRatio: 0.4, scheduleAttachWaitMs: 0 })
  await rt.load()
  const { agent: oldAgent } = await agents.create({
    sessionId: 'm1',
    agentOptions: { provider: 'mock', model: 'm', maxTokens: 4_000 },
    meta: { cwd: home },
  })

  // Run one idle turn above check line so DS Bot switches m1 -> part-1 with zero held input.
  const turnDone = new Promise((resolve) => {
    const off = root.on('agent/status', ({ agent: a, status }) => {
      if (a.id === 'm1' && status === 'idle') { off(); resolve() }
    })
  })
  oldAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'Prepare release notes' }], source: { kind: 'user' } }))
  await turnDone

  // Wait for pointer flip m1 -> part-1, real persistContiguous failure #1, runSwitch cleanup,
  // and part-1 finishing its quick idle turn (so user/message is logged in memory, unflushed).
  assert.equal(await waitFor(() => rt.chatOf('m1') === 'part-1' && handoffPersistAttempts === 1 && !rt.isSwitchingPart('m1') && agents.get('part-1')?.status === 'idle', 5_000), true, 'switch must create part-1 and fail initial JSONL persist')
  assert.equal(part1Handle?.drainPaused, true, 'real JsonlSessionHandle must enter drainPaused=true after persistContiguous fails')
  assert.equal(rt.state.switching.m1?.handoffPending, true, 'handoffPending must remain set after initial JSONL flush failure')
  assert.deepEqual(archived, [], 'old part must not be archived after failed handoff flush')
  assert.equal((await readDiskHandoffInserts()).length, 0, 'disk JSONL must have 0 handoff events while drainPaused after failure #1')

  // Retry #1 (persist attempt #2 also fails): ensureHandoffDelivered MUST invoke sessions.flush(part-1)
  // rather than returning early because the handoff is already in part-1's memory.
  await rt.heldBack()
  assert.equal(handoffPersistAttempts, 2, 'heldBack retry #1 must drive drainBuffered/persistContiguous on part-1')
  assert.equal(part1Handle?.drainPaused, true, 'JsonlSessionHandle stays drainPaused=true after retry #1 fails')
  assert.equal(rt.state.switching.m1?.handoffPending, true, 'handoffPending must remain set while retry flush fails')
  assert.deepEqual(archived, [], 'old part must remain unarchived while retry flush fails')
  assert.equal((await readDiskHandoffInserts()).length, 0, 'disk JSONL must still have 0 handoff events after retry #1 fails')

  // Retry #2 (persist attempt #3 succeeds): drains buffered handoff out of drainPaused to disk,
  // clears handoffPending, archives old part, and persists exactly one handoff in the JSONL file.
  await rt.heldBack()
  assert.equal(handoffPersistAttempts, 3, 'heldBack retry #2 must flush buffered handoff to real JSONL storage')
  assert.equal(part1Handle?.drainPaused, false, 'JsonlSessionHandle leaves drainPaused after durable flush')
  assert.deepEqual(rt.state.switching, {}, 'switching marker cleared after durable JSONL flush')
  assert.deepEqual(archived, ['m1'], 'old part archived after durable JSONL flush')
  assert.equal((await readDiskHandoffInserts()).length, 1, 'real JSONL file on disk must durably persist exactly one handoff message')
})

test('real DSH agent-loop paused after inbox.claim() keeps handoffPending set until user/message is durably flushed', async (t) => {
  const rootDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-pr1-claim-')))
  const home = join(rootDir, 'home')
  const sessionsDir = join(rootDir, 'sessions')
  mkdirSync(home, { recursive: true })
  mkdirSync(sessionsDir, { recursive: true })

  const root = new Context()
  await root.plugin(JsonlPersistence, { root: sessionsDir, compression: 'none' })
  await mountAgentLoopTestDependencies(root)
  await root.plugin(TokenMeter)
  await root.plugin(BasicCompactionEngine)

  class MinimalAdapter extends LlmAdapter {
    providerInfo() { return { id: 'mock', name: 'mock' } }
    async listModels() { return [{ id: 'm', name: 'm', inputModalities: ['text'] }] }
    async resolveModel(provider, id) {
      return {
        provider,
        id,
        name: id,
        inputModalities: ['text'],
        context: { contextWindow: 50_000 },
        defaultMaxTokens: 4_000,
      }
    }
    async *stream(req) {
      const text = ['compaction', 'handoff', 'steward'].includes(req.purpose)
        ? (req.system?.includes('context steward')
          ? JSON.stringify({ action: 'switch', reason: 'move on' })
          : validNote('claim-window-marker'))
        : 'reply ok'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'usage', usage: { inputTokens: 35_000, outputTokens: 100 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  root.llm.registerAdapter(['mock'], new MinimalAdapter())
  await mountAgentLoopTestHarness(root)
  const { agents, sessionPersistence } = await new Promise(resolve => root.inject(['agents', 'sessionPersistence'], resolve))

  // Pause part-1 right inside real ReactLoopAgent preStep (AFTER inbox.claim() removes the
  // handoff from part-1.inbox and BEFORE step() appends user/message).
  let pausedAtPreStepResolve
  const pausedAtPreStep = new Promise(resolve => { pausedAtPreStepResolve = resolve })
  let releasePreStep
  const preStepGate = new Promise(resolve => { releasePreStep = resolve })
  let preStepPausedOnce = false
  root.on('agent/pre-step', async (payload, next) => {
    if (payload.agent?.id === 'part-1' && !preStepPausedOnce) {
      preStepPausedOnce = true
      pausedAtPreStepResolve()
      await preStepGate
    }
    return next()
  })

  // Block initial handoff persist while part-1 is still paused in preStep so handoffPending
  // stays set regardless of whether runSwitch's flush races ahead of or behind inbox.claim().
  let allowHandoffPersist = false
  const origCreate = sessionPersistence.create.bind(sessionPersistence)
  sessionPersistence.create = async (header, options) => {
    const handle = await origCreate(header, options)
    if (header?.id === 'part-1') {
      const origPersist = handle.persistContiguous.bind(handle)
      handle.persistContiguous = async (batch) => {
        const hasHandoff = Array.isArray(batch) && batch.some(ev =>
          ev.type === 'agent/inbox/spliced'
          && Array.isArray(ev.data?.inserted)
          && ev.data.inserted.some(m => m?.source?.handoff === true))
        if (hasHandoff && !allowHandoffPersist) {
          throw new Error('simulated initial handoff flush failure')
        }
        return origPersist(batch)
      }
    }
    return handle
  }

  const archived = []
  let partCounter = 0
  root.provide('sessionTitle', { setTitle: async () => {}, rename: async () => {} })
  root.provide('workspaceRegistry', {
    archiveSession: async id => { archived.push(String(id)) },
    unarchiveSession: async () => {},
    resolveByPath: async () => ({ id: 'ws-1', path: home }),
    create: async () => ({ id: 'ws-1', path: home }),
    get: () => ({ id: 'ws-1', path: home }),
    list: () => [{ id: 'ws-1', path: home }],
    listAll: async () => [{ id: 'ws-1', path: home }],
  })
  root.provide('connection', { fetch: { register: () => () => {} } })
  root.provide('sessionController', {
    resolveAgent: async id => ({ agent: agents.get(id) }),
    selectModel: async () => {},
    page: async ({ address, beforeSeq, throughSeq, maxMessages = 200 }) => {
      const events = agents.get(address.sessionId)?.session?.snapshotEvents?.() ?? []
      const filtered = events.filter(ev =>
        (throughSeq === undefined || ev.seq <= throughSeq)
        && (beforeSeq === undefined || ev.seq < beforeSeq))
      const slice = filtered.slice(-maxMessages)
      return { records: slice.map(event => ({ event })), hasMore: filtered.length > slice.length }
    },
    create: async ({ cwd }) => {
      const id = `part-${++partCounter}`
      const created = await agents.create({
        sessionId: id,
        agentOptions: { provider: 'mock', model: 'm', maxTokens: 4_000 },
        meta: { cwd: cwd ?? home },
      })
      return { sessionId: id, agent: created.agent }
    },
  })
  await new Promise(resolve => root.inject(['sessionTitle', 'workspaceRegistry', 'connection', 'sessionController'], resolve))

  t.after(async () => {
    releasePreStep()
    await root.fiber.dispose()
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['m1'],
    revision: 1,
    bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', instructions: '', createdAt: 1, model: 'mock/m' } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const rt = createRuntime(root, { home, checkRatio: 0.4, scheduleAttachWaitMs: 0 })
  await rt.load()
  const { agent: oldAgent } = await agents.create({
    sessionId: 'm1',
    agentOptions: { provider: 'mock', model: 'm', maxTokens: 4_000 },
    meta: { cwd: home },
  })

  const turnDone = new Promise((resolve) => {
    const off = root.on('agent/status', ({ agent: a, status }) => {
      if (a.id === 'm1' && status === 'idle') { off(); resolve() }
    })
  })
  oldAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'Trigger switch into paused preStep' }], source: { kind: 'user' } }))
  await turnDone

  // Wait until part-1 has claimed the handoff and paused in preStep (before user/message) and runSwitch settled.
  await pausedAtPreStep
  assert.equal(await waitFor(() => !rt.isSwitchingPart('m1'), 5_000), true)

  const part1 = agents.get('part-1')
  assert.equal(part1.inbox.nextTurn.length, 0, 'real DSH preStep already claimed handoff out of part-1.inbox')
  assert.equal(part1.session.snapshotEvents().some(ev => ev.type === 'user/message' && (ev.data?.source ?? ev.data?.message?.source)?.handoff === true), false, 'user/message is not logged yet while paused in preStep')
  assert.equal(rt.state.switching.m1?.handoffPending, true, 'handoffPending must remain set after initial flush failure')

  // Recovery runs while part-1 is paused after claim and before user/message:
  // MUST defer — keep handoffPending=true, keep m1 unarchived, and never duplicate handoff!
  await rt.heldBack()
  assert.equal(rt.state.switching.m1?.handoffPending, true, 'handoffPending must stay set while handoff is claimed but not logged as user/message')
  assert.deepEqual(archived, [], 'old part must not be archived before handoff user/message is durable')
  assert.equal(part1.inbox.nextTurn.length, 0, 'recovery must not inject a duplicate handoff during preStep claim window')

  // Release preStep and allow disk persistence so the real agent-loop appends user/message and finishes the turn.
  allowHandoffPersist = true
  const part1Idle = new Promise((resolve) => {
    const off = root.on('agent/status', ({ agent: a, status }) => {
      if (a.id === 'part-1' && status === 'idle') { off(); resolve() }
    })
  })
  releasePreStep()
  await part1Idle

  // Now retry heldBack(): flushes durable user/message to disk, clears handoffPending, archives m1.
  await rt.heldBack()
  assert.deepEqual(rt.state.switching, {}, 'switching marker cleared once user/message is durably flushed')
  assert.deepEqual(archived, ['m1'], 'old part archived once user/message is durably flushed')

  const readHandle = await sessionPersistence.open('part-1', 'read')
  try {
    const { events } = await readHandle.read()
    const handoffUserMsgs = events.filter(ev => ev.type === 'user/message' && (ev.data?.source ?? ev.data?.message?.source)?.handoff === true)
    const handoffInserts = events.filter(ev => ev.type === 'agent/inbox/spliced' && Array.isArray(ev.data?.inserted) && ev.data.inserted.some(m => m?.source?.handoff === true))
    assert.equal(handoffUserMsgs.length, 1, 'real JSONL file on disk durably stores exactly one handoff user/message')
    assert.equal(handoffInserts.length, 1, 'real JSONL file on disk records exactly one handoff insert (no duplicate)')
  } finally {
    await readHandle.close()
  }
})

test('immediate handoff claim during moveOn still forwards parked prompts ahead of newer prompts and preserves IM origin across deferred recovery', async (t) => {
  // 1) Immediate handoff claim on fresh part: moveOn keeps handoffPending=true and skips archive,
  //    yet forwards parked prompts immediately so a newer prompt sent directly to fresh cannot overtake them.
  {
    const host = makeSwitchFixture()
    t.after(host.stop)
    await host.rt.load()

    const s1 = host.agentOf('s1')
    const s1Events = []
    s1.session.snapshotEvents = () => s1Events
    const origFollowup = s1.followup.bind(s1)
    s1.followup = (msg) => {
      origFollowup(msg)
      s1Events.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [msg] } })
      if (msg?.source?.handoff === true) {
        // Simulate immediate inbox.claim() before confirmHandoffFlushed runs (no user/message yet).
        s1.inbox.remove(msg.id)
        s1Events.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } })
      }
    }

    const parked = createUserMessage({
      id: 'm-parked-first',
      content: [{ type: 'text', text: 'Read the release checklist' }],
      source: { kind: 'user', exchangeId: 'ex-parked-first' },
    })
    host.agentOf('b').status = 'running'
    await host.preStep('b', [parked], 2)
    assert.equal(await waitFor(() => host.state().bots.b.sessionId === 's1' && !host.rt.isSwitchingPart('b')), true)

    // handoffPending stays true and old part b is NOT archived while handoff is only claimed.
    assert.equal(host.state().switching.b?.handoffPending, true, 'handoffPending must stay set after immediate handoff claim')
    assert.deepEqual(host.archived, [], 'old part must stay unarchived until handoff user/message is durable')

    // A newer prompt arrives directly on s1 BEFORE heldBack() runs: parked prompt MUST already sit ahead of it!
    s1.followup(createUserMessage({
      id: 'm-newer-second',
      content: [{ type: 'text', text: 'Summarize what you found' }],
      source: { kind: 'user', exchangeId: 'ex-newer-second' },
    }))
    const queuedTexts = s1.inbox.nextTurn.map(m => m.content?.[0]?.text ?? '')
    assert.deepEqual(queuedTexts, ['Read the release checklist', 'Summarize what you found'], 'parked prompt must precede newer prompt sent directly to successor')

    // Once handoff user/message lands, heldBack() flushes it, clears handoffPending, and archives b.
    s1Events.push({ type: 'user/message', data: { message: s1Events[0].data.inserted[0] } })
    await host.rt.heldBack()
    assert.deepEqual(host.state().switching, {})
    assert.deepEqual(host.archived, [['b', { stopActivity: true }]])
  }

  // 2) Deferred recovery after initial flush failure preserves one-use IM origin token instead of dropping it in finally.
  {
    let failS1Once = true
    const host = makeSwitchFixture({
      fail: {
        onFlush: (session) => {
          if (session.id === 's1' && failS1Once) {
            failS1Once = false
            throw new Error('transient flush error before unread replay')
          }
        },
      },
    })
    t.after(host.stop)
    await host.rt.load()

    const droppedOrigins = []
    host.rt.holdImOrigin = () => 'im-origin-tok-42'
    host.rt.dropImOrigin = (tok) => { if (tok !== undefined) droppedOrigins.push(tok) }

    const bAgent = host.agentOf('b')
    bAgent.session.deriveMessages = () => [
      {
        id: 'u-im-1',
        role: 'user',
        content: [{ type: 'text', text: 'Answer me over IM' }],
        source: { kind: 'user', exchangeId: 'ex-im-1' },
      },
    ]
    host.rt.state.localAgents = { sessions: { b: { handedId: 'earlier-0' } } }
    const reqErrListeners = host.ctx.listeners.get('agent/request-error') ?? []
    const payload = { agent: bAgent, failure: { code: 'LOCAL_AGENT_SESSION_LOST', message: 'session lost' } }
    const dispatch = i => (i < reqErrListeners.length ? reqErrListeners[i](payload, () => dispatch(i + 1)) : Promise.resolve(undefined))
    await dispatch(0)

    assert.equal(await waitFor(() => host.state().bots.b.sessionId === 's1' && !host.rt.isSwitchingPart('b')), true)
    assert.equal(host.state().switching.b?.handoffPending, true)
    assert.equal(host.state().switching.b?.runtimeLostContext?.resumeOrigin, 'im-origin-tok-42')
    assert.deepEqual(droppedOrigins, [], 'switch finalizer must not drop IM origin token retained for deferred recovery')

    // Retry succeeds: forwarded unread request carries the intact IM origin token!
    await host.rt.heldBack()
    const s1 = host.agentOf('s1')
    const forwardedUnread = s1.calls
      .filter(([kind, m]) => kind === 'followup' && m?.source?.handoff !== true)
      .map(([, m]) => m)
    assert.equal(forwardedUnread.length, 1, 'deferred recovery forwards unread IM request once')
    assert.equal(forwardedUnread[0].source?.imOrigin, 'im-origin-tok-42', 'forwarded unread request preserves intact IM origin token')
    assert.deepEqual(droppedOrigins, [], 'IM origin token was consumed by replay, never dropped')
    assert.deepEqual(host.state().switching, {})
  }

  // 3) Unconfirmed handoff (immediate claim) keeps runtimeLost replay metadata intact so a clean
  //    shutdown that cancels the successor's queued unread request still replays prompt + attachment once on restart.
  {
    const host = makeSwitchFixture()
    await host.rt.load()

    const bAgent = host.agentOf('b')
    bAgent.session.deriveMessages = () => [
      {
        id: 'u-cli-photo-1',
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect this screenshot' },
          { type: 'image', attachment: { attachmentId: 'att-shot-9', mimeType: 'image/png' } },
        ],
        source: { kind: 'user', exchangeId: 'ex-cli-photo-1' },
      },
    ]
    const s1 = host.agentOf('s1')
    const s1Events = []
    s1.session.snapshotEvents = () => s1Events
    const origFollowup = s1.followup.bind(s1)
    s1.followup = (msg) => {
      origFollowup(msg)
      s1Events.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [msg] } })
      if (msg?.source?.handoff === true) {
        s1.inbox.remove(msg.id)
        s1Events.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } })
      }
    }

    host.rt.state.localAgents = { sessions: { b: { handedId: 'earlier-0' } } }
    const reqErrListeners = host.ctx.listeners.get('agent/request-error') ?? []
    const payload = { agent: bAgent, failure: { code: 'LOCAL_AGENT_SESSION_LOST', message: 'session lost' } }
    const dispatch = i => (i < reqErrListeners.length ? reqErrListeners[i](payload, () => dispatch(i + 1)) : Promise.resolve(undefined))
    await dispatch(0)

    assert.equal(await waitFor(() => host.state().bots.b.sessionId === 's1' && !host.rt.isSwitchingPart('b')), true)
    assert.equal(host.state().switching.b?.handoffPending, true)
    assert.equal(host.state().switching.b?.runtimeLost, true, 'runtimeLost replay metadata must stay persisted while handoff is unconfirmed')
    await host.stop({ keep: true })

    // Simulate clean shutdown canceling s1's queued unread request before s1 logged user/message,
    // while s1's handoff finished logging user/message.
    const inboxFile = join(host.home, 'fake-inbox.json')
    const onDisk = JSON.parse(readFileSync(inboxFile, 'utf8'))
    onDisk.s1 = { nextStep: [], nextTurn: [] }
    writeFileSync(inboxFile, JSON.stringify(onDisk))

    const second = makeSwitchFixture({ home: host.home })
    t.after(second.stop)
    await second.rt.load()
    second.agentOf('b').session.deriveMessages = () => [
      {
        id: 'u-cli-photo-1',
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect this screenshot' },
          { type: 'image', attachment: { attachmentId: 'att-shot-9', mimeType: 'image/png' } },
        ],
        source: { kind: 'user', exchangeId: 'ex-cli-photo-1' },
      },
    ]
    const handoffMsg = s1Events[0].data.inserted[0]
    const queuedUnread = s1Events.find(ev => ev.type === 'agent/inbox/spliced' && ev.data.inserted?.[0]?.source?.handoff !== true)?.data.inserted[0]
    second.agentOf('s1').session.snapshotEvents = () => [
      { type: 'user/message', data: { message: handoffMsg } },
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [queuedUnread] } },
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } },
    ]

    await second.rt.heldBack()
    const replayed = second.agentOf('s1').calls
      .filter(([kind, m]) => kind === 'followup' && m?.source?.handoff !== true)
      .map(([, m]) => m)
    assert.equal(replayed.length, 1, 'restart recovery must replay canceled unread local-agent request once')
    assert.equal(replayed[0].content[0].text, 'Inspect this screenshot')
    assert.equal(replayed[0].content[1].attachment.attachmentId, 'att-shot-9')
    assert.deepEqual(second.state().switching, {})
    assert.deepEqual(second.archived, [['b', { stopActivity: true }]])
  }
})

test('held recovery clears missing source sessions (byTarget and samePart) without infinite session/not-found retry loops', async (t) => {
  const host = makeSwitchFixture()
  t.after(host.stop)
  await host.rt.load()

  const warnings = []
  host.rt.warn = (...args) => warnings.push(args)
  let movedSilentNotes = 0
  let movedSchedules = 0
  const released = []
  const forgotten = []
  host.rt.moveSilentNotes = async () => { movedSilentNotes += 1 }
  host.rt.moveSchedules = async () => { movedSchedules += 1 }
  host.rt.releaseSession = (sid, info) => released.push([sid, info])
  host.rt.forgetLocalAgentSession = sid => forgotten.push(sid)

  // 1. byTarget: old part 'b' has moved to 's1', but 'b' no longer exists in DSH.
  host.rt.state.bots.b.sessionId = 's1'
  host.rt.state.bots.b.segments = [{ number: 1, sessionId: 'b', note: 'Saved handoff note.' }, { number: 2, sessionId: 's1' }]
  host.rt.state.switching.b = { botId: 'b', handoffPending: true, handoffMeta: { resume: false } }
  const origResolve = host.rt.resolveAgent
  host.rt.resolveAgent = async (sid, opts) => {
    if (sid === 'b' || sid === 'ghost-same') {
      throw Object.assign(new Error(`session "${sid}" not found`), { code: 'session/not-found' })
    }
    return origResolve(sid, opts)
  }
  await host.rt.save()
  await host.rt.heldBack()

  assert.equal(host.state().switching.b, undefined, 'missing byTarget source should settle and clear state.switching')
  assert.equal(movedSilentNotes, 1)
  assert.equal(movedSchedules, 1)
  assert.deepEqual(released, [['b', { reason: 'part-switched' }]])
  assert.deepEqual(forgotten, ['b'])
  assert.equal(warnings.length, 1, 'missing byTarget source should emit a single non-Error warning')
  assert.equal(warnings[0].some(arg => arg instanceof Error), false)

  // 2. samePart: switching entry points to itself, and that session is already gone.
  host.rt.state.bots.ghost = { id: 'ghost', name: 'Ghost', sessionId: 'ghost-same', segments: [{ number: 1, sessionId: 'ghost-same' }] }
  host.rt.state.switching['ghost-same'] = { botId: 'ghost' }
  await host.rt.save()
  await host.rt.heldBack()

  assert.equal(host.state().switching['ghost-same'], undefined, 'missing samePart source should clear state.switching')
  assert.deepEqual(released, [['b', { reason: 'part-switched' }], ['ghost-same', { reason: 'part-switched' }]])
  assert.deepEqual(forgotten, ['b', 'ghost-same'])
  assert.equal(warnings.length, 2, 'missing samePart source should emit a single non-Error warning')
  assert.equal(warnings[1].some(arg => arg instanceof Error), false)
})

test('held recovery cold-reads archived sources to forward queued inbox deliveries and runtimeLost unread prompts', async (t) => {
  const host = makeSwitchFixture()
  t.after(host.stop)
  await host.rt.load()

  const released = []
  host.rt.releaseSession = (sid, info) => released.push([sid, info])
  host.rt.state.bots.b.sessionId = 's1'
  host.rt.state.bots.b.segments = [{ number: 1, sessionId: 'b', note: 'Archived note.' }, { number: 2, sessionId: 's1' }]
  host.rt.state.switching.b = {
    botId: 'b',
    handoffPending: true,
    handoffMeta: { resume: false, runtimeLost: true, runtimeLostHasUnread: true },
    runtimeLost: true,
    runtimeLostContext: { info: { kind: 'user', exchangeId: 'ex-archived-rl' } },
  }

  const origResolve = host.rt.resolveAgent
  host.rt.resolveAgent = async (sid, opts) => {
    if (sid === 'b') {
      throw Object.assign(new Error('session "b" is no longer resumable'), { code: 'session/not-found', archived: true })
    }
    return origResolve(sid, opts)
  }
  const queuedCoordMsg = createUserMessage({
    content: [{ type: 'text', text: 'Queued coord delivery on archived part' }],
    source: { kind: SOURCE_KIND, coordWorkId: 'work-42', idempotencyKey: 'idem-42', transferId: 'tr-coord-42' },
  })
  host.rt.readSessionInbox = async (sid, opts) => {
    if (sid !== 'b') return undefined
    assert.equal(opts?.allowHydration, false, 'cold read must never recursively hydrate the archived agent')
    return { live: false, inboxPresent: true, nextStep: [], nextTurn: [queuedCoordMsg] }
  }
  host.rt.inspectSession = async (sid, read) => {
    if (sid !== 'b') return undefined
    return {
      ok: true,
      value: read({
        deriveMessages: () => [{
          id: 'u-archived-shot',
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect archived screenshot' },
            { type: 'image', attachment: { attachmentId: 'att-arch-1', mimeType: 'image/png' } },
          ],
          source: { kind: 'user', exchangeId: 'ex-archived-rl' },
        }],
      }),
    }
  }

  await host.rt.save()
  await host.rt.heldBack()

  const forwarded = host.agentOf('s1').calls
    .filter(([kind, msg]) => kind === 'followup' && msg?.source?.handoff !== true)
    .map(([, msg]) => msg)
  assert.equal(forwarded.length, 2, 'must recover both runtimeLost unread prompt and queued inbox delivery')
  const unread = forwarded.find(msg => msg.content[0]?.text === 'Inspect archived screenshot')
  const coord = forwarded.find(msg => msg.content[0]?.text === 'Queued coord delivery on archived part')
  assert.ok(unread, 'runtimeLost unread prompt with attachment must be forwarded')
  assert.equal(unread.content[1]?.attachment?.attachmentId, 'att-arch-1')
  assert.equal(unread.source?.exchangeId, 'ex-archived-rl')
  assert.ok(coord, 'queued coordWorkId inbox delivery must be forwarded')
  assert.equal(coord.source?.coordWorkId, 'work-42')
  assert.equal(coord.source?.idempotencyKey, 'idem-42')
  assert.equal(host.state().switching.b, undefined, 'switching record clears only after cold-read deliveries land')
  assert.deepEqual(released, [['b', { reason: 'part-switched' }]])
})

test('held recovery migrates group relay schedules when an earlier room-only relay session is missing', async (t) => {
  const host = makeSwitchFixture()
  t.after(host.stop)
  await host.rt.load()

  host.rt.state.rooms.room1 = {
    id: 'room1',
    name: 'Group 1',
    sessionId: 'relay-2',
    parts: [{ number: 1, sessionId: 'relay-1' }, { number: 2, sessionId: 'relay-2' }],
    members: ['b'],
    sessions: {},
  }
  host.rt.state.switching['relay-1'] = { roomId: 'room1' }
  const origResolve = host.rt.resolveAgent
  host.rt.resolveAgent = async (sid, opts) => {
    if (sid === 'relay-1') {
      throw Object.assign(new Error('session "relay-1" not found'), { code: 'session/not-found' })
    }
    return origResolve(sid, opts)
  }

  let scheduleAttempts = 0
  const moved = []
  host.rt.moveSchedules = async (fromId, toId) => {
    scheduleAttempts += 1
    if (scheduleAttempts === 1) {
      throw Object.assign(new Error('schedules still attaching'), { code: 'schedule/pending' })
    }
    moved.push([fromId, toId])
  }

  await host.rt.save()
  await host.rt.heldBack()
  assert.notEqual(host.state().switching['relay-1'], undefined, 'must retain switching record while schedule migration is pending')
  assert.deepEqual(moved, [])

  await host.rt.heldBack()
  assert.deepEqual(moved, [['relay-1', 'relay-2']], 'group relay schedules must migrate from missing relay-1 to relay-2')
  assert.equal(host.state().switching['relay-1'], undefined, 'switching record clears after group schedule migration succeeds')
})

test('#4057: a wire-level 400 rejection of the explicit off thinking level is repaired the same way', { timeout: process.platform === 'win32' ? 30_000 : 8_000 }, async (t) => {
  // claude-opus-5-5-style endpoint: `off` passes the adapter's level validation (the
  // model declares it), but the server rejects the wire form as a plain 400
  // INVALID_REQUEST. Without recovery every later turn fails the same way; the session
  // must drop the explicit effort and step up to a positive level — an input already
  // admitted is never replayed, only unadmitted input is redriven (#4057).
  const failure = { code: 'INVALID_REQUEST', status: 400, message: 'claude-opus-5-5 requires adaptive thinking; omit thinking or use thinking.type=adaptive and output_config.effort' }
  const efforts = []
  const { root, agent, calls } = await bootRealDshBot(t, {
    withReasoning: true,
    withPersistence: true,
    onTurn: async (_step, req) => {
      efforts.push(req.reasoningEffort)
      return req.reasoningEffort === 'off' ? { error: failure } : { text: 'recovered without off' }
    },
  })
  const route = { provider: 'mock', model: 'm' }
  agent.model.select({ ...route, reasoningEffort: 'off' })
  const message = createUserMessage({ content: [{ type: 'text', text: 'original input' }], source: { kind: 'user' } })
  agent.followup(message)
  await agent.whenIdle()
  assert.equal(await waitFor(() => calls.some(call => call.kind === 'turn')), true, 'the failing attempt reaches the adapter')
  await agent.whenIdle()
  // The input was already admitted into the conversation when the wire refused it, so
  // it is never silently duplicated; what heals is the selection itself.
  assert.deepEqual(efforts, ['off'], 'the failing off effort is never asked twice')
  const events = agent.session.snapshotEvents()
  const ends = events.filter(event => event.type === 'turn/end').map(event => event.data.reason)
  assert.deepEqual(ends.map(reason => reason.kind), ['error'])
  assert.equal(ends[0].error.code, failure.code)
  assert.equal(events.filter(event => event.type === 'user/message' && event.data.id === message.id).length, 1)
  assert.equal(events.filter(event => event.type === 'model/selection' && event.data.reasoningEffort === undefined).length, 1)
  // An unset effort is omission-on-the-wire again — byte-for-byte the refused request —
  // so the recovery must not stop at the clear: it steps up to the first positive level
  // the model declares before anything reruns input.
  assert.equal(await waitFor(() => agent.model.current()?.reasoningEffort === 'high'), true, 'the refused off level steps up to a declared positive level')
  assert.deepEqual(agent.model.current(), { ...route, reasoningEffort: 'high' })
  // The session no longer holds the dead level durably, so the next turn it runs on
  // answers at a positive level instead of repeating the same 400.
  await root.sessions.flush(agent.session)
  const disk = await root.sessionPersistence.open(agent.id, 'read')
  try {
    const { events: recorded } = await disk.read()
    assert.deepEqual(recorded.findLast(event => event.type === 'model/selection').data, { ...route, reasoningEffort: 'high' })
  } finally {
    await disk.close()
  }

  // A plain 400 on a positive effort is the user's own problem (endpoint shape, not the
  // level): it must NOT silently clear the effort the user picked.
  const failures2 = []
  const { root: root2, agent: agent2 } = await bootRealDshBot(t, {
    withReasoning: true,
    onTurn: async (_step, req) => {
      failures2.push(req.reasoningEffort)
      return req.reasoningEffort === 'high' ? { error: failure } : { text: 'would clear' }
    },
  })
  agent2.model.select({ ...route, reasoningEffort: 'high' })
  agent2.followup(createUserMessage({ content: [{ type: 'text', text: 'positive effort input' }], source: { kind: 'user' } }))
  await agent2.whenIdle()
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.deepEqual(failures2, ['high'], 'no silent retry on a positive effort rejection')
  assert.deepEqual(agent2.model.current(), { ...route, reasoningEffort: 'high' })
  await root2.fiber.dispose()

  // Nor does an unrelated 400 in off mode: rejections that name no thinking or
  // reasoning parameter never heal by dropping the level, so the selection must stay.
  for (const unrelated of [
    { code: 'INVALID_REQUEST', status: 400, message: '400 {"error":{"message":"invalid request body","type":"invalid_request_error"}}' },
    { code: 'INVALID_REQUEST', status: 400, message: "'url' field must be a base64 encoded image for effort analysis" },
    // Even when a content-moderation text happens to name the reasoning parameter,
    // moderation exclusions win over the keyword match: dropping the effort heals nothing there.
    { code: 'INVALID_REQUEST', status: 400, message: '400 input rejected by the content policy: reasoning output blocked by the safety system' },
    { code: 'INVALID_REQUEST', status: 400, message: 'max_tokens value is too large for this model' },
  ]) {
    const asked = []
    const { root: root3, agent: agent3 } = await bootRealDshBot(t, {
      withReasoning: true,
      onTurn: async (_step, req) => {
        asked.push(req.reasoningEffort)
        return { error: unrelated }
      },
    })
    agent3.model.select({ ...route, reasoningEffort: 'off' })
    agent3.followup(createUserMessage({ content: [{ type: 'text', text: 'unrelated bad input' }], source: { kind: 'user' } }))
    await agent3.whenIdle()
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.deepEqual(agent3.model.current(), { ...route, reasoningEffort: 'off' }, `an unrelated 400 must not clear off: ${unrelated.message.slice(0, 40)}`)
    assert.deepEqual(asked, ['off'], 'no silent retry after an unrelated rejection')
    await root3.fiber.dispose()
  }
})

// -----------------------------------------------------------------------------
// #4057: the steward asks once at 'off' (cheapest) and, when the wire rejects exactly
// that level with a shape error, retries once at a positive level — but a rejection
// of an ask that was never 'off' is not worth a byte-for-byte identical retry.
// -----------------------------------------------------------------------------
test('#4057: the steward retries only when its rejected ask actually carried off', async (t) => {
  const big = 'Steward test context block. '.repeat(1_500)
  const shape400 = { code: 'INVALID_REQUEST', status: 400, message: 'claude-opus-5-5 requires adaptive thinking; omit thinking or use thinking.type=adaptive and output_config.effort' }

  // Positive: the first ask carries 'off', the gateway rejects that level, and the
  // retry must land on a positive level and still answer — not default blind.
  const { rt, calls, runTurn } = await bootRealDshBot(t, {
    contextWindow: 50_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.4,
    withPruner: false,
    onSteward: async (record) => {
      if (record.reasoningEffort === 'off') return { error: shape400 }
      return { text: JSON.stringify({ action: 'compact', reason: 'continue' }) }
    },
    onCheckpoint: async () => ({ text: '- Done: compacted after steward retry' }),
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-s1', name: 'inspect_file', args: { path: 'a.js' } }, usage: { inputTokens: 44_500, outputTokens: 100 } }
      return { text: 'TURN_DONE', usage: { inputTokens: 8_000, outputTokens: 100 } }
    },
  })
  await runTurn(`Continue work: ${big}`)
  await rt.ctx.get('agents').get('m1').whenIdle()
  const steward = calls.filter(c => c.kind === 'steward')
  assert.deepEqual(steward.map(c => c.reasoningEffort), ['off', 'high'], 'the rejected off-level ask is retried exactly once at the first positive level')
  assert.ok(calls.some(c => c.kind === 'checkpoint'), 'the recovered steward answer compacts in place')

  // Negative: a model that offers no off level already asked at a positive level —
  // the identical retry would fail byte-for-byte, so the steward must fail once and
  // default the decision instead of asking twice.
  const asked2 = []
  const { rt: rt2, calls: calls2, runTurn: runTurn2 } = await bootRealDshBot(t, {
    contextWindow: 50_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.4,
    withPruner: false,
    effortsList: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
    onSteward: async (record) => {
      asked2.push(record.reasoningEffort)
      return { error: shape400 }
    },
    onCheckpoint: async () => ({ text: '- Done: compacted on steward failure' }),
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-s2', name: 'inspect_file', args: { path: 'a.js' } }, usage: { inputTokens: 44_500, outputTokens: 100 } }
      return { text: 'TURN_DONE', usage: { inputTokens: 8_000, outputTokens: 100 } }
    },
  })
  await runTurn2(`Continue work: ${big}`)
  await rt2.ctx.get('agents').get('m1').whenIdle()
  assert.deepEqual(asked2, ['low'], 'a positive-effort rejection is never retried with the identical ask')
  assert.equal(calls2.filter(c => c.kind === 'steward').length, 1)
  assert.ok(calls2.some(c => c.kind === 'checkpoint'), 'the blind fallback still compacts in place')
})

// -----------------------------------------------------------------------------
// #4057: a checkpoint chain whose first notePlan-asked 'off' is rejected mid-chain
// (after the full-prefix ask already degraded to tool-free) still recovers once at a
// positive level instead of dying on the same 400.
// -----------------------------------------------------------------------------
test('#4057: a degraded checkpoint chain recovers when its first off ask is rejected', async (t) => {
  const big = 'Checkpoint chain context block. '.repeat(1_500)
  const shape400 = { code: 'INVALID_REQUEST', status: 400, message: 'claude-opus-5-5 requires adaptive thinking; omit thinking or use thinking.type=adaptive and output_config.effort' }
  const checkpointEfforts = []
  const { rt, runTurn } = await bootRealDshBot(t, {
    contextWindow: 50_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.4,
    withPruner: false,
    onSteward: async () => ({ text: JSON.stringify({ action: 'compact', reason: 'continue' }) }),
    onCheckpoint: async (record) => {
      checkpointEfforts.push(record.reasoningEffort)
      // Call 1 keeps the session prefix verbatim (effort 'high' from the agent config)
      // and yields nothing usable, forcing the tool-free retry — the chain's first
      // notePlan-asked 'off'. That rejection must step down past 'off' once (#4057).
      if (record.reasoningEffort === 'high') return { text: '' }
      if (record.reasoningEffort === 'off') return { error: shape400 }
      return { text: '- Done: recovered at a positive level' }
    },
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-c1', name: 'inspect_file', args: { path: 'a.js' } }, usage: { inputTokens: 44_500, outputTokens: 100 } }
      return { text: 'TURN_DONE', usage: { inputTokens: 8_000, outputTokens: 100 } }
    },
  })
  await runTurn(`Continue work: ${big}`)
  await rt.ctx.get('agents').get('m1').whenIdle()
  assert.deepEqual(checkpointEfforts, ['high', 'off', 'high'], 'the rejected off ask steps up to a positive level exactly once')
})

// -----------------------------------------------------------------------------
// #4057 review: the wire-proven off refusal is durable per route — the desired-effort
// resolution every fresh part and the startup sync go through must not hand `off`
// back to the route that just refused it, until the user picks a level by hand again.
// -----------------------------------------------------------------------------
test('#4057 review: a proven off refusal suppresses the level durably until the user picks again', { timeout: 8_000 }, async (t) => {
  const failure = { code: 'INVALID_REQUEST', status: 400, message: 'claude-opus-5-5 requires adaptive thinking; omit thinking or use thinking.type=adaptive and output_config.effort' }
  const { rt, agent } = await bootRealDshBot(t, {
    withReasoning: true,
    onTurn: async (_step, req) => (req.reasoningEffort === 'off' ? { error: failure } : { text: 'recovered' }),
  })
  const route = { provider: 'mock', model: 'm' }
  agent.model.select({ ...route, reasoningEffort: 'off' })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'input' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  assert.equal(await waitFor(() => agent.model.current()?.reasoningEffort === 'high'), true, 'the recovery steps up')

  // The durable record exists and names the adaptive evidence the refusal carried.
  const record = rt.state.effortRefusals?.['mock/m']
  assert.ok(record !== undefined, 'the route-level refusal is recorded durably')
  assert.equal(record.adaptive, true)
  assert.equal(typeof record.at, 'number')

  // A Bot whose settings still say `off` never gets it handed back: desiredEffort —
  // the resolver applyModel and every fresh part go through — substitutes the first
  // positive level the model declares instead of writing the proven-dead one again.
  const bot = { workDir: '/tmp', effort: 'off' }
  assert.equal(await rt.desiredEffort(bot, 'mock/m'), 'high', 'the refused off level is suppressed in favor of the positive step-up')
  // A level that was never refused is handed through untouched.
  assert.equal(await rt.desiredEffort({ ...bot, effort: 'high' }, 'mock/m'), 'high')
  // And an explicit user pick of any level retires the record: the level — even off
  // itself — earns one fresh attempt, after which a genuine refusal re-records.
  rt.noteUserEffortEdit('mock/m')
  assert.equal(rt.state.effortRefusals?.['mock/m'], undefined, 'the user pick retires the durable record')
  assert.equal(await rt.desiredEffort(bot, 'mock/m'), 'off', 'off is honored again after the user re-picks it')
})

// -----------------------------------------------------------------------------
// #4057 review: the async step-up must not overwrite a selection the user made while
// the recovery waited — including re-picking a level byte-identical to the cleared
// default, which no equality check can see. The per-session write generation is the
// only witness.
// -----------------------------------------------------------------------------
test('#4057 review: a user selection during the recovery wait suppresses the step-up', { timeout: 12_000 }, async (t) => {
  const failure = { code: 'INVALID_REQUEST', status: 400, message: 'claude-opus-5-5 requires adaptive thinking; omit thinking or use thinking.type=adaptive and output_config.effort' }
  const route = { provider: 'mock', model: 'm' }

  // 1. User re-picks the byte-identical default `{ ...route }` (`reasoningEffort: undefined`)
  //    through `selectSessionModel` while recovery awaits compatWrite. Without generation
  //    tracking, `sameSelection(live, route)` is true and the recovery would overwrite it
  //    with 'low'; with generation tracking, it stays `{ ...route }` (#4057 review P2).
  {
    const { root, rt, agent } = await bootRealDshBot(t, {
      withReasoning: true,
      effortsList: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
      onTurn: async (_step, req) => (req.reasoningEffort === 'off' ? { error: failure } : { text: 'recovered' }),
    })
    let release
    const gate = new Promise(resolve => { release = resolve })
    rt.enableAdaptiveCompat = async () => { await gate; return true }
    agent.model.select({ ...route, reasoningEffort: 'off' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'input' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    assert.equal(await waitFor(() => agent.model.current()?.reasoningEffort === undefined), true, 'the refusal is cleared first')
    const originalListModels = root.llm.listModels
    root.llm.listModels = async provider => (provider === 'mock' ? [{ provider: 'mock', id: 'm', name: 'm', inputModalities: ['text'] }] : originalListModels(provider))
    try {
      await rt.selectSessionModel('m1', { ...route })
    } finally {
      root.llm.listModels = originalListModels
    }
    release()
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.deepEqual(agent.model.current(), { ...route }, 'byte-identical default re-pick owns the Session; the recovery must not step over it')
    await root.fiber.dispose()
  }

  // 2. DSH picker directly calls `agent.model.select(...)` (emitting `session/event`
  //    `model/selection` without going through `rt.selectSessionModel`) and lands back
  //    on the byte-identical default `{ ...route }`: generation still advances.
  {
    const { root, rt, agent } = await bootRealDshBot(t, {
      withReasoning: true,
      effortsList: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
      onTurn: async (_step, req) => (req.reasoningEffort === 'off' ? { error: failure } : { text: 'recovered' }),
    })
    let release
    const gate = new Promise(resolve => { release = resolve })
    rt.enableAdaptiveCompat = async () => { await gate; return true }
    agent.model.select({ ...route, reasoningEffort: 'off' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'input' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    assert.equal(await waitFor(() => agent.model.current()?.reasoningEffort === undefined), true)
    agent.model.select({ ...route, reasoningEffort: 'high' })
    agent.model.select({ ...route })
    release()
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.deepEqual(agent.model.current(), { ...route }, 'direct DSH model/selection landing on byte-identical default suppresses step-up')
    await root.fiber.dispose()
  }

  // 3. `selectOnAgent` in-flight awaiting `sessions.flush()` when `compatWrite` resolves:
  //    generation must already have advanced before `selectOnAgent` / `sessions.flush()`.
  {
    const { root, rt, agent } = await bootRealDshBot(t, {
      withReasoning: true,
      effortsList: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
      onTurn: async (_step, req) => (req.reasoningEffort === 'off' ? { error: failure } : { text: 'recovered' }),
    })
    let releaseCompat
    const compatGate = new Promise(resolve => { releaseCompat = resolve })
    rt.enableAdaptiveCompat = async () => { await compatGate; return true }
    agent.model.select({ ...route, reasoningEffort: 'off' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'input' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    assert.equal(await waitFor(() => agent.model.current()?.reasoningEffort === undefined), true)

    let flushEntered
    const flushEnteredPromise = new Promise(resolve => { flushEntered = resolve })
    let releaseFlush
    const flushGate = new Promise(resolve => { releaseFlush = resolve })
    const originalFlush = root.sessions.flush.bind(root.sessions)
    let holdNextFlush = true
    root.sessions.flush = async (session) => {
      if (holdNextFlush) {
        holdNextFlush = false
        flushEntered()
        await flushGate
      }
      return originalFlush(session)
    }
    const originalListModels = root.llm.listModels
    root.llm.listModels = async provider => (provider === 'mock' ? [{ provider: 'mock', id: 'm', name: 'm', inputModalities: ['text'] }] : originalListModels(provider))
    try {
      const pendingSelect = rt.selectSessionModel('m1', { ...route })
      await flushEnteredPromise
      // Compat write resolves WHILE `selectOnAgent` is still parked inside `sessions.flush()`.
      releaseCompat()
      await new Promise(resolve => setTimeout(resolve, 250))
      releaseFlush()
      await pendingSelect
    } finally {
      root.llm.listModels = originalListModels
      root.sessions.flush = originalFlush
    }
    await new Promise(resolve => setTimeout(resolve, 250))
    assert.deepEqual(agent.model.current(), { ...route }, 'in-flight selectOnAgent awaiting sessions.flush() must not be overwritten by recovery step-up')
    await root.fiber.dispose()
  }

  // 4. Undisturbed, the same recovery does step up.
  {
    const { rt: rt2, agent: agent2 } = await bootRealDshBot(t, {
      withReasoning: true,
      effortsList: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
      onTurn: async (_step, req) => (req.reasoningEffort === 'off' ? { error: failure } : { text: 'recovered' }),
    })
    let release2
    rt2.enableAdaptiveCompat = async () => { await new Promise(resolve => { release2 = resolve }); return true }
    agent2.model.select({ ...route, reasoningEffort: 'off' })
    agent2.followup(createUserMessage({ content: [{ type: 'text', text: 'input' }], source: { kind: 'user' } }))
    await agent2.whenIdle()
    assert.equal(await waitFor(() => agent2.model.current()?.reasoningEffort === undefined), true)
    release2()
    assert.equal(await waitFor(() => agent2.model.current()?.reasoningEffort === 'low'), true, 'undisturbed, the recovery steps up to the first positive level')
    await rt2.ctx.fiber.dispose()
  }
})

test('#4057 review P1-4: failed compatWrite never writes durable effortRefusals so desiredEffort cannot bypass compatReady', { timeout: 8_000 }, async (t) => {
  const failure = { code: 'INVALID_REQUEST', status: 400, message: 'claude-opus-5-5 requires adaptive thinking; omit thinking or use thinking.type=adaptive and output_config.effort' }
  const route = { provider: 'mock', model: 'm' }

  for (const mode of ['returns-false', 'throws']) {
    const { root, rt, agent } = await bootRealDshBot(t, {
      withReasoning: true,
      effortsList: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
      onTurn: async (_step, req) => (req.reasoningEffort === 'off' ? { error: failure } : { text: 'recovered' }),
    })
    rt.enableAdaptiveCompat = mode === 'returns-false'
      ? async () => false
      : async () => { throw new Error('settings conflict') }
    agent.model.select({ ...route, reasoningEffort: 'off' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'input' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    await new Promise(resolve => setTimeout(resolve, 300))

    assert.deepEqual(agent.model.current(), route, `${mode}: failed compatWrite keeps cleared selection`)
    assert.equal(rt.state.effortRefusals?.['mock/m'], undefined, `${mode}: failed compatWrite must never persist effortRefusals`)
    assert.equal(
      await rt.desiredEffort({ workDir: '/tmp', effort: 'off' }, 'mock/m'),
      'off',
      `${mode}: desiredEffort must not bypass compatReady after compatWrite failure`,
    )
    await root.fiber.dispose()
  }
})

test('#4057 review P1-3: summaryThrough splits offRetried from sizeRetried, and askSteward preserves structured fields & honors offRefusalOf', { timeout: 12_000 }, async (t) => {
  const big = 'Checkpoint off-then-size context block. '.repeat(1_500)
  const off400 = { code: 'INVALID_REQUEST', status: 400, message: 'claude-opus-5-5 requires adaptive thinking; omit thinking or use thinking.type=adaptive and output_config.effort' }
  const size413 = { code: 'REQUEST_TOO_LARGE', status: 413, message: 'request entity too large' }

  // 1. summaryThrough: call 1 carries 'off' -> fails with offRejection -> offRetried retries at 'high' ->
  //    fails with 413 sizeFailure -> sizeRetried MUST STILL fire (compacted/shorter at 'high') and succeed!
  {
    const checkpointEfforts = []
    let checkpointCall = 0
    const { root, rt, agent, runTurn } = await bootRealDshBot(t, {
      contextWindow: 50_000,
      defaultMaxTokens: 4_000,
      checkRatio: 0.4,
      withPruner: false,
      onSteward: async () => ({ text: JSON.stringify({ action: 'compact', reason: 'continue' }) }),
      onCheckpoint: async (record) => {
        checkpointCall += 1
        checkpointEfforts.push(record.reasoningEffort)
        if (checkpointCall === 1) return { error: off400 }
        if (checkpointCall === 2) return { error: size413 }
        return { text: '- Done: compacted after off then size retry' }
      },
      onTurn: (step) => {
        if (step === 1) return { toolCall: { id: 'tc-os1', name: 'inspect_file', args: { path: 'a.js' } }, usage: { inputTokens: 44_500, outputTokens: 100 } }
        return { text: 'TURN_DONE', usage: { inputTokens: 8_000, outputTokens: 100 } }
      },
    })
    agent.model.select({ provider: 'mock', model: 'm', reasoningEffort: 'off' })
    await runTurn(`Continue work: ${big}`)
    await rt.ctx.get('agents').get('m1').whenIdle()
    assert.deepEqual(checkpointEfforts, ['off', 'high', 'high'], 'first-round offRejection must not consume sizeFailure retry budget in summaryThrough')
    await root.fiber.dispose()
  }

  // 2. askSteward preserves structured param="thinking" (even with generic message) -> retries at 'high'
  {
    const stewardEfforts = []
    const { root, rt, calls, runTurn } = await bootRealDshBot(t, {
      contextWindow: 50_000,
      defaultMaxTokens: 4_000,
      checkRatio: 0.4,
      withPruner: false,
      onSteward: async (record) => {
        stewardEfforts.push(record.reasoningEffort)
        if (record.reasoningEffort === 'off') {
          return { error: { code: 'INVALID_REQUEST', status: 400, param: 'thinking', message: 'unsupported parameter value' } }
        }
        return { text: JSON.stringify({ action: 'compact', reason: 'continue' }) }
      },
      onCheckpoint: async () => ({ text: '- Done: compacted after structured param steward retry' }),
      onTurn: (step) => {
        if (step === 1) return { toolCall: { id: 'tc-sp1', name: 'inspect_file', args: { path: 'a.js' } }, usage: { inputTokens: 44_500, outputTokens: 100 } }
        return { text: 'TURN_DONE', usage: { inputTokens: 8_000, outputTokens: 100 } }
      },
    })
    await runTurn(`Continue work: ${big}`)
    await rt.ctx.get('agents').get('m1').whenIdle()
    assert.deepEqual(stewardEfforts, ['off', 'high'], 'askSteward must preserve structured param so off refusal retries at positive level')
    assert.ok(calls.some(c => c.kind === 'checkpoint'))
    await root.fiber.dispose()
  }

  // 3. askSteward preserves structured pointer="/messages/0/content/0" exclusion -> must NOT retry
  {
    const stewardEfforts = []
    const { root, rt, runTurn } = await bootRealDshBot(t, {
      contextWindow: 50_000,
      defaultMaxTokens: 4_000,
      checkRatio: 0.4,
      withPruner: false,
      onSteward: async (record) => {
        stewardEfforts.push(record.reasoningEffort)
        return { error: { code: 'INVALID_REQUEST', status: 400, pointer: '/messages/0/content/0', message: 'invalid thinking block' } }
      },
      onCheckpoint: async () => ({ text: '- Done: fallback' }),
      onTurn: (step) => {
        if (step === 1) return { toolCall: { id: 'tc-sp2', name: 'inspect_file', args: { path: 'a.js' } }, usage: { inputTokens: 44_500, outputTokens: 100 } }
        return { text: 'TURN_DONE', usage: { inputTokens: 8_000, outputTokens: 100 } }
      },
    })
    await runTurn(`Continue work: ${big}`)
    await rt.ctx.get('agents').get('m1').whenIdle()
    assert.deepEqual(stewardEfforts, ['off'], 'askSteward must preserve pointer exclusion and avoid false off retry')
    await root.fiber.dispose()
  }

  // 4. notePlan reads rt.offRefusalOf: when mock/m already has a recorded refusal, askSteward skips doomed 'off' hop directly
  {
    const stewardEfforts = []
    const { root, rt, runTurn } = await bootRealDshBot(t, {
      contextWindow: 50_000,
      defaultMaxTokens: 4_000,
      checkRatio: 0.4,
      withPruner: false,
      onSteward: async (record) => {
        stewardEfforts.push(record.reasoningEffort)
        return { text: JSON.stringify({ action: 'compact', reason: 'continue' }) }
      },
      onCheckpoint: async () => ({ text: '- Done: skipped doomed off' }),
      onTurn: (step) => {
        if (step === 1) return { toolCall: { id: 'tc-sp3', name: 'inspect_file', args: { path: 'a.js' } }, usage: { inputTokens: 44_500, outputTokens: 100 } }
        return { text: 'TURN_DONE', usage: { inputTokens: 8_000, outputTokens: 100 } }
      },
    })
    rt.state.effortRefusals = { 'mock/m': { at: Date.now(), adaptive: true, fingerprint: null } }
    await runTurn(`Continue work: ${big}`)
    await rt.ctx.get('agents').get('m1').whenIdle()
    assert.deepEqual(stewardEfforts, ['high'], 'known off-refusing route must skip doomed off first hop in askSteward via notePlan')
    await root.fiber.dispose()
  }
})
