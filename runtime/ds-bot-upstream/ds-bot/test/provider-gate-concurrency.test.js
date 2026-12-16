import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import * as llmRetry from '@deepseek-ai/dsh-llm-retry'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SOURCE_KIND } from '../src/host/constants.js'
import { install as installCoordDb } from '../src/host/coordination-db.js'
import { install as installAdapter } from '../src/host/dsh-adapter.js'
import { install as installModels } from '../src/host/models.js'
import { install as installProviderGate } from '../src/host/provider-gate.js'
import { install as installResume } from '../src/host/resume.js'
import { install as installSessionLifecycle } from '../src/host/session-lifecycle.js'
import { install as installTurns } from '../src/host/turns.js'

const fastBackoff = { initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 }

async function setupLoopRuntime(t, { adapter, providerId = 'custom-relay', config = {}, chatOwners = new Map(), groupOwners = new Map() } = {}) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  ctx.llm.registerAdapter([providerId], adapter)
  await ctx.plugin(llmRetry).await()
  const warnings = []
  const rt = {
    ctx,
    state: { bots: {}, rooms: {}, questions: {}, views: {}, exchangeTurns: {} },
    chatOwners,
    groupOwners,
    taskOwners: new Map(),
    isBotSession: id => chatOwners.has(id) || groupOwners.has(id),
    isLocalAgentRoute: () => false,
    ownRequest: () => false,
    warn: (...args) => warnings.push(args.join(' ')),
    config: { llmRetryBackoff: fastBackoff, ...config },
  }
  installModels(rt)
  installProviderGate(rt)
  const harness = await mountAgentLoopTestHarness(ctx)
  return { ctx, rt, harness, warnings }
}

test('healthy shared provider runs 6 concurrent group Bots in parallel with no artificial cap', async (t) => {
  const groupIds = Array.from({ length: 6 }, (_, i) => SessionId(`group-healthy-${i + 1}`))
  const groupOwners = new Map(groupIds.map((sid, i) => [sid, { roomId: 'room-1', botId: `bot-${i + 1}` }]))

  let current = 0
  let maxConcurrent = 0
  const releaseAll = Promise.withResolvers()

  class BarrierAdapter extends LlmAdapter {
    providerRetryPolicy = () => resolveRetryPolicy({ mode: 'normal', maxRetries: 2, backoff: fastBackoff }, 'custom-relay')
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream() {
      current += 1
      maxConcurrent = Math.max(maxConcurrent, current)
      if (current === groupIds.length) releaseAll.resolve()
      try {
        await releaseAll.promise
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'ok' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } finally {
        current -= 1
      }
    }
  }

  const { rt, harness } = await setupLoopRuntime(t, { adapter: new BarrierAdapter(), groupOwners })
  const agents = await Promise.all(groupIds.map(sid => harness.create(sid, { provider: 'custom-relay', model: 'relay-model' })))

  for (const agent of agents) {
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'do task' }], source: { kind: 'user' } }))
  }
  await Promise.all(agents.map(agent => agent.whenIdle()))

  assert.equal(maxConcurrent, 6, 'healthy provider must allow all 6 Bots concurrently without capping')
  assert.equal(rt.providerGateSnapshot()['custom-relay'].limit, Infinity)
})

test('6 Bots hitting a 2-slot relay that times out under concurrency adaptively pace and all recover (#2256)', async (t) => {
  const groupIds = Array.from({ length: 6 }, (_, i) => SessionId(`group-relay-${i + 1}`))
  const groupOwners = new Map(groupIds.map((sid, i) => [sid, { roomId: 'room-1', botId: `bot-${i + 1}` }]))

  let current = 0
  let peakBurst = 0
  let completed = 0
  let timedOut = 0
  const waveReady = Promise.withResolvers()

  class LimitedRelayAdapter extends LlmAdapter {
    providerRetryPolicy = () => resolveRetryPolicy({ mode: 'normal', maxRetries: 3, backoff: fastBackoff }, 'custom-relay')
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      current += 1
      peakBurst = Math.max(peakBurst, current)
      try {
        // Wait briefly on the initial 6-Bot burst so all 6 overlap on the relay.
        if (timedOut === 0 && peakBurst < 6) {
          await Promise.race([
            waveReady.promise,
            new Promise(resolve => setTimeout(resolve, 40)),
          ])
        }
        if (current >= 6) waveReady.resolve()
        if (current > 2) {
          timedOut += 1
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: { code: 'TIMEOUT', message: 'pi-ai stream idle timeout after 300000ms' },
            },
          }
          return
        }
        await new Promise(resolve => setTimeout(resolve, 5))
        completed += 1
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: `done:${options.sessionId}` }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: `done:${options.sessionId}` } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } finally {
        current -= 1
      }
    }
  }

  const { rt, harness } = await setupLoopRuntime(t, { adapter: new LimitedRelayAdapter(), groupOwners })
  const agents = await Promise.all(groupIds.map(sid => harness.create(sid, { provider: 'custom-relay', model: 'relay-model' })))

  for (const agent of agents) {
    agent.followup(createUserMessage({ content: [{ type: 'text', text: '@all work on this' }], source: { kind: 'user' } }))
  }
  await Promise.all(agents.map(agent => agent.whenIdle()))

  assert.equal(peakBurst, 6, 'initial burst reaches the relay concurrently before congestion is observed')
  assert.ok(timedOut > 0, 'initial burst triggered relay congestion timeouts')
  assert.equal(completed, 6, 'all 6 Bots must recover and complete after adaptive concurrency pacing')
  for (const agent of agents) {
    const ends = agent.session.snapshotEvents().filter(e => e.type === 'turn/end').map(e => e.data.reason.kind)
    assert.deepEqual(ends, ['completed'])
  }
  assert.equal(rt.providerGateSnapshot()['custom-relay'].inFlight, 0)
  assert.equal(rt.providerGateSnapshot()['custom-relay'].queued, 0)
})

test('interactive DM cuts ahead of queued group turns when a shared provider is congested', async (t) => {
  const dmId = SessionId('dm-main')
  const groupIds = Array.from({ length: 4 }, (_, i) => SessionId(`group-q-${i + 1}`))
  const chatOwners = new Map([[dmId, 'main']])
  const groupOwners = new Map(groupIds.map((sid, i) => [sid, { roomId: 'room-1', botId: `bot-${i + 1}` }]))

  let current = 0
  let waveCount = 0
  let dmTriggered = false
  const order = []
  const holdSlot = Promise.withResolvers()
  const waveOverlap = Promise.withResolvers()

  class PriorityAdapter extends LlmAdapter {
    providerRetryPolicy = () => resolveRetryPolicy({ mode: 'normal', maxRetries: 2, backoff: fastBackoff }, 'custom-relay')
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      current += 1
      try {
        // First wave of 2 concurrent group requests fails TIMEOUT -> clamps provider gate limit to 1.
        if (waveCount < 2) {
          waveCount += 1
          if (waveCount === 2) waveOverlap.resolve()
          await waveOverlap.promise
          yield {
            type: 'finish',
            reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'relay stalled' } },
          }
          return
        }
        order.push(options.sessionId)
        if (!dmTriggered) {
          // Hold the first serialized group retry so remaining group bots + fresh DM queue behind it.
          dmTriggered = true
          await holdSlot.promise
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'reply' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'reply' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } finally {
        current -= 1
      }
    }
  }

  const { rt, harness } = await setupLoopRuntime(t, { adapter: new PriorityAdapter(), chatOwners, groupOwners })
  const dmAgent = await harness.create(dmId, { provider: 'custom-relay', model: 'relay-model' })
  const groupAgents = await Promise.all(groupIds.map(sid => harness.create(sid, { provider: 'custom-relay', model: 'relay-model' })))

  // Trigger initial congestion with 2 overlapping group turns.
  groupAgents[0].followup(createUserMessage({ content: [{ type: 'text', text: 'g1' }], source: { kind: 'user' } }))
  groupAgents[1].followup(createUserMessage({ content: [{ type: 'text', text: 'g2' }], source: { kind: 'user' } }))

  // Wait until limit is clamped to 1 and slot 1 is held in-flight.
  const deadline = Date.now() + 2000
  while ((!dmTriggered || rt.providerGateSnapshot()['custom-relay']?.limit !== 1) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(dmTriggered, true)
  assert.equal(rt.providerGateSnapshot()['custom-relay'].limit, 1)

  // Queue 2 more group turns FIRST, then send an interactive DM AFTER them.
  groupAgents[2].followup(createUserMessage({ content: [{ type: 'text', text: 'g3' }], source: { kind: 'user' } }))
  groupAgents[3].followup(createUserMessage({ content: [{ type: 'text', text: 'g4' }], source: { kind: 'user' } }))
  await new Promise(resolve => setTimeout(resolve, 15))
  dmAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'urgent DM' }], source: { kind: 'user' } }))
  await new Promise(resolve => setTimeout(resolve, 15))

  // Release the held slot: DM MUST be next (index 1 in `order`), ahead of queued group turns!
  holdSlot.resolve()
  await Promise.all([dmAgent.whenIdle(), ...groupAgents.map(a => a.whenIdle())])

  assert.equal(order[1], dmId, `expected interactive DM to jump ahead of queued group turns, got order: ${order.join(', ')}`)
})

test('cancelling a hung stream settles promptly even when underlying iterator ignores AbortSignal and frees the slot', async (t) => {
  const hungId = SessionId('group-hung')
  const dmId = SessionId('dm-next')
  const chatOwners = new Map([[dmId, 'main']])
  const groupOwners = new Map([[hungId, { roomId: 'room-1', botId: 'bot-1' }]])

  const hungEntered = Promise.withResolvers()
  let streamCalls = 0

  class HungStreamAdapter extends LlmAdapter {
    providerRetryPolicy = () => resolveRetryPolicy({ mode: 'normal', maxRetries: 0, backoff: fastBackoff }, 'custom-relay')
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    stream(options) {
      streamCalls += 1
      if (options.sessionId === hungId) {
        return {
          [Symbol.asyncIterator]() {
            return {
              next() {
                hungEntered.resolve()
                // Simulates undici/HTTP body read hanging and ignoring abort.
                return new Promise(() => {})
              },
              return() {
                return new Promise(() => {})
              },
            }
          },
        }
      }
      return (async function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'dm ok' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'dm ok' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    }
  }

  const { rt, harness } = await setupLoopRuntime(t, { adapter: new HungStreamAdapter(), chatOwners, groupOwners })
  const hungAgent = await harness.create(hungId, { provider: 'custom-relay', model: 'relay-model' })
  const dmAgent = await harness.create(dmId, { provider: 'custom-relay', model: 'relay-model' })

  hungAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'hang forever' }], source: { kind: 'user' } }))
  await hungEntered.promise

  const start = Date.now()
  hungAgent.cancel({ kind: 'user' })
  await hungAgent.whenIdle()
  assert.ok(Date.now() - start < 1000, 'cancelling a hung stream must settle promptly')
  assert.equal(rt.providerGateSnapshot()['custom-relay'].inFlight, 0, 'aborted stream must release provider slot immediately')

  dmAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }))
  await dmAgent.whenIdle()
  assert.equal(streamCalls, 2)
  const dmEnds = dmAgent.session.snapshotEvents().filter(e => e.type === 'turn/end').map(e => e.data.reason.kind)
  assert.deepEqual(dmEnds, ['completed'])
})

test('sustained stream-stall TIMEOUT retries at most once instead of spinning through DSH + group retry loops', async (t) => {
  const sid = SessionId('group-stall-cap')
  const groupOwners = new Map([[sid, { roomId: 'room-1', botId: 'bot-1' }]])
  let stallAttempts = 0

  class SlowTimeoutAdapter extends LlmAdapter {
    providerRetryPolicy = () => resolveRetryPolicy({ mode: 'normal', maxRetries: 5, backoff: fastBackoff }, 'custom-relay')
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream() {
      stallAttempts += 1
      await new Promise(resolve => setTimeout(resolve, 35))
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'pi-ai stream idle timeout after 300000ms' } },
      }
    }
  }

  const { harness, warnings } = await setupLoopRuntime(t, {
    adapter: new SlowTimeoutAdapter(),
    groupOwners,
    config: { streamStallThresholdMs: 20 },
  })
  const agent = await harness.create(sid, { provider: 'custom-relay', model: 'relay-model' })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'work' }], source: { kind: 'user' } }))
  await agent.whenIdle()

  assert.equal(stallAttempts, 2, 'sustained silent TIMEOUT must stop after 1 retry instead of 5 DSH + 3 group retries')
  const ends = agent.session.snapshotEvents().filter(e => e.type === 'turn/end').map(e => e.data.reason.kind)
  assert.deepEqual(ends, ['error'])
  assert.ok(warnings.some(line => /Stopping repeated stream-stall timeout retries/.test(line)))

  // Fast TIMEOUT (< streamStallThresholdMs) retains normal retry budget.
  let fastAttempts = 0
  class FastTimeoutAdapter extends LlmAdapter {
    providerRetryPolicy = () => resolveRetryPolicy({ mode: 'normal', maxRetries: 2, backoff: fastBackoff }, 'fast-relay')
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream() {
      fastAttempts += 1
      if (fastAttempts <= 3) {
        yield {
          type: 'finish',
          reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'connect timed out' } },
        }
        return
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'recovered' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'recovered' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  const fastSid = SessionId('group-fast-timeout')
  const fastEnv = await setupLoopRuntime(t, {
    adapter: new FastTimeoutAdapter(),
    providerId: 'fast-relay',
    groupOwners: new Map([[fastSid, { roomId: 'room-1', botId: 'bot-1' }]]),
    config: { streamStallThresholdMs: 5000 },
  })
  const fastAgent = await fastEnv.harness.create(fastSid, { provider: 'fast-relay', model: 'm' })
  fastAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'work' }], source: { kind: 'user' } }))
  await fastAgent.whenIdle()
  assert.equal(fastAttempts, 4, 'fast TIMEOUT retains normal + group overload retry recovery')
})

test('turns.js touchRoomTurn ignores retry/bookkeeping events and responds to real progress and stream deltas', async () => {
  const listeners = new Map()
  const ctx = {
    on: (name, fn) => {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
      return () => {}
    },
    effect: () => {},
  }
  let touches = 0
  const rt = {
    ctx,
    state: { bots: {}, rooms: {}, questions: {}, views: {}, exchangeTurns: {} },
    chatOwners: new Map(),
    groupOwners: new Map([['g-1', { roomId: 'r-1', botId: 'b-1' }]]),
    roomOf: () => undefined,
    isBotSession: id => id === 'g-1',
    selfOf: () => 'b-1',
    botOf: () => ({ id: 'b-1', name: 'Dev' }),
    touchRoomTurn: () => { touches += 1 },
    save: async () => {},
    warn: () => {},
  }
  installTurns(rt)
  const emitSession = (type, data = {}) => {
    for (const fn of listeners.get('session/event') ?? []) fn({ id: 'g-1' }, { type, data })
  }
  const emitStream = (frame) => {
    for (const fn of listeners.get('agent/assistant-stream') ?? []) fn({ agent: { id: 'g-1' }, frame })
  }

  for (const nonProgress of ['turn/start', 'step/start', 'user/message', 'llm/retry', 'llm/retry-started', 'assistant/attempt', 'agent/inbox/spliced']) {
    emitSession(nonProgress, { turn: 1, step: 1 })
  }
  assert.equal(touches, 0, 'retry and bookkeeping events must not reset ROOM_REPLY_TIMEOUT_MS')

  emitSession('tool/call', { callId: 'c1', name: 'bash', arguments: '{}' })
  assert.equal(touches, 1)

  emitSession('assistant/message', { message: { content: [{ type: 'text', text: 'working' }] } })
  assert.equal(touches, 2)

  // Live reasoning/text stream chunks prove liveness (throttled within 5s window).
  emitStream({ type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: 'thinking...' } })
  emitStream({ type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: 'still thinking...' } })
  assert.equal(touches, 3)
})

test('restart-resumed turns pace 1-at-a-time per provider while fresh DMs run unblocked', async (t) => {
  const resumeIds = Array.from({ length: 4 }, (_, i) => SessionId(`resume-bot-${i + 1}`))
  const dmId = SessionId('fresh-dm-bot')
  const chatOwners = new Map([
    ...resumeIds.map((sid, i) => [sid, `bot-${i + 1}`]),
    [dmId, 'fresh-dm'],
  ])

  let activeResume = 0
  let maxConcurrentResume = 0
  let dmRanDuringResume = false
  const firstResumeEntered = Promise.withResolvers()
  const releaseFirstResume = Promise.withResolvers()

  class PacingAdapter extends LlmAdapter {
    providerRetryPolicy = () => resolveRetryPolicy({ mode: 'normal', maxRetries: 0, backoff: fastBackoff }, 'custom-relay')
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      const isResume = options.sessionId !== dmId
      if (isResume) {
        activeResume += 1
        maxConcurrentResume = Math.max(maxConcurrentResume, activeResume)
        if (options.sessionId === resumeIds[0]) {
          firstResumeEntered.resolve()
          await releaseFirstResume.promise
        } else {
          await new Promise(resolve => setTimeout(resolve, 10))
        }
      } else {
        if (activeResume === 1) dmRanDuringResume = true
      }
      try {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'ok' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } finally {
        if (isResume) activeResume -= 1
      }
    }
  }

  const { harness } = await setupLoopRuntime(t, { adapter: new PacingAdapter(), chatOwners })
  const resumeAgents = await Promise.all(resumeIds.map(sid => harness.create(sid, { provider: 'custom-relay', model: 'm' })))
  const dmAgent = await harness.create(dmId, { provider: 'custom-relay', model: 'm' })

  for (const agent of resumeAgents) {
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'DeepSeek Harness restarted while you were working.' }],
      source: { kind: SOURCE_KIND, role: 'resume', resumed: true },
    }))
  }
  await firstResumeEntered.promise
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(maxConcurrentResume, 1, 'restart-resumed turns must pace 1-at-a-time per provider')

  // Fresh interactive DM runs immediately even while resume-bot-1 is in flight.
  dmAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }))
  await dmAgent.whenIdle()
  assert.equal(dmRanDuringResume, true, 'fresh DM must not be blocked behind restart-resume pacing')

  releaseFirstResume.resolve()
  await Promise.all(resumeAgents.map(a => a.whenIdle()))
  assert.equal(maxConcurrentResume, 1)
})

test('repeated restart interruption breaks infinite auto-resume loop for foreground chats and tasks', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2256-resume-'))
  let coordDb
  t.after(() => {
    coordDb?.close?.()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const disposed = { kind: 'aborted', reason: { kind: 'disposed' } }
  const history = new Map([
    ['dm-repeat', [
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'user/message', data: { source: { kind: SOURCE_KIND, role: 'resume', resumed: true } } },
      { type: 'turn/end', data: { turn: 2, reason: disposed } },
    ]],
    ['dm-fresh-steer', [
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'user/message', data: { source: { kind: SOURCE_KIND, role: 'resume', resumed: true } } },
      { type: 'user/message', data: { source: { kind: 'user' } } },
      { type: 'turn/end', data: { turn: 2, reason: disposed } },
    ]],
    ['task-repeat', [
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'user/message', data: { source: { kind: SOURCE_KIND, idempotencyKey: 'task-resume-2', role: 'resume', resumed: true } } },
      { type: 'turn/end', data: { turn: 2, reason: disposed } },
    ]],
  ])
  const listeners = new Map()
  const ctx = {
    on: (name, fn) => {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
      return () => {}
    },
    effect: () => {},
    get: () => undefined,
    sessionController: {
      page: async () => ({ records: [], hasMore: false }),
    },
    sessions: { flush: async () => {} },
  }
  const bots = {
    'dm-repeat': { id: 'dm-repeat', name: 'RepeatBot', sessionId: 'dm-repeat' },
    'dm-fresh-steer': { id: 'dm-fresh-steer', name: 'SteerBot', sessionId: 'dm-fresh-steer' },
  }
  const failures = []
  const warnings = []
  const rt = {
    ctx,
    home,
    state: { bots, rooms: {} },
    load: async () => {},
    readOnly: () => undefined,
    chatOf: id => bots[id]?.sessionId,
    botOf: id => bots[id],
    noteFailure: item => failures.push(item),
    warn: (...args) => warnings.push(args.join(' ')),
    async *eventsBackwards(id) { yield* [...(history.get(id) ?? [])].reverse() },
  }
  installCoordDb(rt)
  coordDb = rt.coordDb
  installAdapter(rt)
  installResume(rt)
  rt.kickScheduler = async () => {}
  rt.queryDeliveryStatus = async (sessionId, query) => {
    const turn = query.turn ?? 2
    return { status: 'aborted', consumed: true, turn, cancelCause: 'disposed', interruptedTools: [] }
  }

  const db = rt.coordDb
  for (const botId of Object.keys(bots)) {
    db.ensureForegroundWork({ botId, sessionId: botId })
    db.noteForegroundTurn(botId, botId, 2)
  }
  const { work: task } = db.createWork({ kind: 'task', botId: 'dm-repeat', sessionId: 'task-repeat' })
  db.receiveMessage({
    workId: task.workId,
    kind: 'request',
    payload: { role: 'resume', text: 'resume', source: { resumed: true } },
  })
  db.recordDirectDeliveryAttempt({ workId: task.workId, sessionId: 'task-repeat', idempotencyKey: 'task-resume-2', throughSeq: 1 })

  await rt.adoptLiveWork()

  // dm-repeat had ONLY a restart continuation: must NOT enqueue another continuation, must clear directTurn and note failure.
  const repeatFg = db.getForegroundWork('dm-repeat')
  assert.equal(repeatFg.status, 'idle')
  assert.equal(db.listInbox(repeatFg.workId, { unreadOnly: true }).length, 0)
  assert.equal(repeatFg.meta?.directTurn, undefined)
  assert.ok(failures.some(f => f.code === 'RESTART_INTERRUPTED_AGAIN' && f.sessionId === 'dm-repeat'))

  // dm-fresh-steer received a new user message during the resumed turn: SHOULD still recover once.
  const steerFg = db.getForegroundWork('dm-fresh-steer')
  assert.equal(steerFg.status, 'queued')
  assert.equal(db.listInbox(steerFg.workId, { unreadOnly: true }).length, 1)

  // task-repeat was already a restart continuation: must pause as needs_verification instead of looping.
  const pausedTask = db.getWork(task.workId)
  assert.equal(pausedTask.status, 'needs_verification')
  assert.equal(pausedTask.pauseReason, 'repeated_restart_interruption')
})

test('provider-gate ignores non-congestion errors, aborts queued waiters promptly, and resets to unbounded after recovery window', async (t) => {
  const sids = Array.from({ length: 4 }, (_, i) => SessionId(`group-rec-${i + 1}`))
  const groupOwners = new Map(sids.map((sid, i) => [sid, { roomId: 'room-1', botId: `bot-${i + 1}` }]))

  let mode = 'auth-error'
  let streamStarts = 0
  const holdSlot = Promise.withResolvers()
  const authOverlap = Promise.withResolvers()
  let authHits = 0
  const rateOverlap = Promise.withResolvers()
  let rateHits = 0

  class EdgeAdapter extends LlmAdapter {
    providerRetryPolicy = () => resolveRetryPolicy({ mode: 'normal', maxRetries: 0, backoff: fastBackoff }, 'custom-relay')
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream() {
      streamStarts += 1
      if (mode === 'auth-error') {
        authHits += 1
        if (authHits === 2) authOverlap.resolve()
        await authOverlap.promise
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: '401 invalid key' } } }
        return
      }
      if (mode === 'rate-limit') {
        rateHits += 1
        if (rateHits === 4) rateOverlap.resolve()
        await rateOverlap.promise
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: '429 rate limited' } } }
        return
      }
      if (mode === 'hold-then-ok') {
        await holdSlot.promise
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  const { rt, harness } = await setupLoopRuntime(t, {
    adapter: new EdgeAdapter(),
    groupOwners,
    config: { providerGateRecoveryMs: 400 },
  })
  const agents = await Promise.all(sids.map(sid => harness.create(sid, { provider: 'custom-relay', model: 'm' })))

  // 1) Overlapping AUTH errors must NOT trigger concurrency throttling.
  agents[0].followup(createUserMessage({ content: [{ type: 'text', text: 'a1' }], source: { kind: 'user' } }))
  agents[1].followup(createUserMessage({ content: [{ type: 'text', text: 'a2' }], source: { kind: 'user' } }))
  await Promise.all([agents[0].whenIdle(), agents[1].whenIdle()])
  assert.equal(rt.providerGateSnapshot()['custom-relay'].limit, Infinity, 'AUTH must not throttle concurrency')

  // 2) Overlapping 4-way RATE_LIMIT halves limit once per wave (4 -> 2, not collapsed to 1 in one wave).
  mode = 'rate-limit'
  for (const agent of agents) {
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'r' }], source: { kind: 'user' } }))
  }
  await Promise.all(agents.map(a => a.whenIdle()))
  assert.equal(rt.providerGateSnapshot()['custom-relay'].limit, 2, '4-way fast RATE_LIMIT halves limit to 2')

  // 3) Queued waiter aborted before dispatch never invokes adapter.stream() and releases cleanly.
  mode = 'hold-then-ok'
  const startsBeforeHold = streamStarts
  agents[0].followup(createUserMessage({ content: [{ type: 'text', text: 'h0' }], source: { kind: 'user' } }))
  agents[1].followup(createUserMessage({ content: [{ type: 'text', text: 'h1' }], source: { kind: 'user' } }))
  await new Promise(resolve => setTimeout(resolve, 15))
  agents[2].followup(createUserMessage({ content: [{ type: 'text', text: 'h2-queued' }], source: { kind: 'user' } }))
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(rt.providerGateSnapshot()['custom-relay'].queued, 1)
  agents[2].cancel({ kind: 'user' })
  await agents[2].whenIdle()
  assert.equal(rt.providerGateSnapshot()['custom-relay'].queued, 0)
  assert.equal(streamStarts, startsBeforeHold + 2, 'aborted queued waiter must never reach adapter.stream()')

  holdSlot.resolve()
  await Promise.all([agents[0].whenIdle(), agents[1].whenIdle()])

  // 4) After recoveryWindowMs idle, limit resets back to Infinity.
  await new Promise(resolve => setTimeout(resolve, 450))
  assert.equal(rt.providerGateSnapshot()['custom-relay'].limit, Infinity, 'idle provider must reset back to unbounded')
})

test('session-lifecycle and dsh-adapter never throw when Cordis ctx.agents getter refuses uninjected access', async () => {
  const strictCtx = {
    on: () => () => {},
    effect: () => {},
    get: name => (name === 'agents' ? new Map() : undefined),
    get agents() {
      throw new Error('cannot get property "agents" without inject')
    },
    get sessions() {
      throw new Error('cannot get property "sessions" without inject')
    },
    get sessionQuery() {
      throw new Error('cannot get property "sessionQuery" without inject')
    },
  }
  const rt = {
    ctx: strictCtx,
    state: { bots: {}, rooms: {} },
    warn: () => {},
  }
  installSessionLifecycle(rt)
  installAdapter(rt)

  let released = false
  rt.onSessionReleased((sid, { agent }) => {
    assert.equal(sid, 'cold-session-1')
    assert.equal(agent, undefined)
    released = true
  })
  assert.equal(rt.releaseSession('cold-session-1', { force: true }), true)
  assert.equal(released, true)

  const evidence = await rt.readSessionEvidence('cold-session-1')
  assert.equal(evidence.status, 'unavailable')
})

test('restart pacing still serializes continuations after a silent interruption before any assistant reply, while fresh user input bypasses pacing', async (t) => {
  const resumeIds = [SessionId('silent-resume-1'), SessionId('silent-resume-2')]
  const freshRecoveryId = SessionId('fresh-in-recovery')
  const chatOwners = new Map([
    [resumeIds[0], 'bot-s1'],
    [resumeIds[1], 'bot-s2'],
    [freshRecoveryId, 'bot-fresh'],
  ])
  let phase = 'stall-turn-1'
  let activeResume = 0
  let maxConcurrentResume = 0
  let freshRanDuringResume = false
  let stallEnteredCount = 0
  const allStalled = Promise.withResolvers()
  const firstEntered = Promise.withResolvers()
  const releaseFirst = Promise.withResolvers()

  class SilentInterruptAdapter extends LlmAdapter {
    providerRetryPolicy = () => resolveRetryPolicy({ mode: 'normal', maxRetries: 0, backoff: fastBackoff }, 'custom-relay')
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      if (phase === 'stall-turn-1') {
        stallEnteredCount += 1
        if (stallEnteredCount === 3) allStalled.resolve()
        await new Promise((resolve) => {
          if (options.signal?.aborted) return resolve()
          options.signal?.addEventListener('abort', resolve, { once: true })
        })
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'restarted' } } }
        return
      }
      if (options.sessionId === freshRecoveryId) {
        if (activeResume > 0) freshRanDuringResume = true
        yield { type: 'text-delta', index: 0, text: 'fresh ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      activeResume += 1
      maxConcurrentResume = Math.max(maxConcurrentResume, activeResume)
      try {
        if (options.sessionId === resumeIds[0]) {
          firstEntered.resolve()
          await releaseFirst.promise
        } else {
          await new Promise(resolve => setTimeout(resolve, 10))
        }
        yield { type: 'text-delta', index: 0, text: 'resumed ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } finally {
        activeResume -= 1
      }
    }
  }

  const { harness } = await setupLoopRuntime(t, { adapter: new SilentInterruptAdapter(), chatOwners })
  const [a1, a2, aFresh] = await Promise.all([
    harness.create(resumeIds[0], { provider: 'custom-relay', model: 'relay-model' }),
    harness.create(resumeIds[1], { provider: 'custom-relay', model: 'relay-model' }),
    harness.create(freshRecoveryId, { provider: 'custom-relay', model: 'relay-model' }),
  ])

  // Real silently-interrupted turn 1: user prompts start streaming and get aborted before
  // any assistant message is persisted, leaving the original human prompt unanswered.
  for (const agent of [a1, a2, aFresh]) {
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'original prompt before stall' }], source: { kind: 'user' } }))
  }
  await allStalled.promise
  for (const agent of [a1, a2, aFresh]) agent.cancel({ kind: 'disposed' })
  await Promise.all([a1.whenIdle(), a2.whenIdle(), aFresh.whenIdle()])

  phase = 'recovery'
  const resumeMsg = createUserMessage({
    content: [{ type: 'text', text: 'Continue after restart.' }],
    source: { kind: SOURCE_KIND, role: 'resume', resumed: true },
  })
  a1.followup(resumeMsg)
  a2.followup(resumeMsg)
  await firstEntered.promise
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(maxConcurrentResume, 1, 'continuations after silent interruption must still pace 1-at-a-time')

  // Fresh user input after silent interruption must NOT be held behind resume pacing.
  aFresh.followup(createUserMessage({ content: [{ type: 'text', text: 'actually do this now' }], source: { kind: 'user' } }))
  await aFresh.whenIdle()
  assert.equal(freshRanDuringResume, true, 'fresh user input must bypass resume pacing')

  releaseFirst.resolve()
  await Promise.all([a1.whenIdle(), a2.whenIdle()])
  assert.equal(maxConcurrentResume, 1)
})

test('in-place plugin reload preserves active streams, queued waiters, and congestion limits without bursting', async () => {
  const sharedLlm = {}
  const makeHost = () => {
    let streamHandler
    let disposeEffect
    const dispatchedNotes = []
    const ctx = {
      llm: sharedLlm,
      on: (name, fn) => {
        if (name === 'llm/stream') streamHandler = fn
        return () => {}
      },
      effect: (fn) => {
        disposeEffect = fn()
      },
      get: name => (name === 'llm' ? sharedLlm : undefined),
    }
    const rt = {
      ctx,
      state: { bots: {}, rooms: {} },
      chatOwners: new Map(),
      groupOwners: new Map(),
      taskOwners: new Map(),
      isLocalAgentRoute: () => false,
      noteProviderStreamDispatch: sid => dispatchedNotes.push(sid),
      warn: () => {},
    }
    installProviderGate(rt)
    return { rt, getHandler: () => streamHandler, dispose: () => disposeEffect(), dispatchedNotes }
  }

  const host1 = makeHost()
  const collectAll = async (gen) => {
    const out = []
    for await (const chunk of gen) out.push(chunk)
    return out
  }

  // First trigger congestion (2 overlapping streams hit TIMEOUT) so limit tightens to 1.
  const overlapReady = Promise.withResolvers()
  let overlapHits = 0
  const triggerTimeout = id => host1.getHandler()(
    {
      provider: 'custom-relay',
      sessionId: id,
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
      signal: new AbortController().signal,
    },
    async function* () {
      overlapHits += 1
      if (overlapHits === 2) overlapReady.resolve()
      await overlapReady.promise
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'stalled' } } }
    },
  )
  await Promise.all([collectAll(triggerTimeout('warm-1')), collectAll(triggerTimeout('warm-2'))])
  assert.equal(host1.rt.providerGateSnapshot()['custom-relay'].limit, 1)

  const resumeMessage = createUserMessage({
    content: [{ type: 'text', text: 'Continue' }],
    source: { kind: SOURCE_KIND, role: 'resume', resumed: true },
  })

  let active = 0
  let maxConcurrent = 0
  const dispatched = []
  const gates = {
    a: { entered: Promise.withResolvers(), release: Promise.withResolvers() },
    c: { entered: Promise.withResolvers(), release: Promise.withResolvers() },
  }

  const makeStream = (handler, id, signal = new AbortController().signal) => handler(
    { provider: 'custom-relay', sessionId: id, messages: [resumeMessage], signal },
    async function* () {
      dispatched.push(id)
      active += 1
      maxConcurrent = Math.max(maxConcurrent, active)
      try {
        if (gates[id]) {
          gates[id].entered.resolve()
          await gates[id].release.promise
        }
        yield { type: 'text-delta', index: 0, text: `done:${id}` }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } finally {
        active -= 1
      }
    },
  )

  const acB = new AbortController()
  const pA = collectAll(makeStream(host1.getHandler(), 'a'))
  await gates.a.entered.promise
  const pB = collectAll(makeStream(host1.getHandler(), 'b', acB.signal))
  const pC = collectAll(makeStream(host1.getHandler(), 'c'))
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(host1.rt.providerGateSnapshot()['custom-relay'].queued, 2)

  // Dispose runtime 1 while Bot A is still in-flight: queued Bots B and C must NOT burst.
  host1.dispose()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(dispatched, ['a'], 'disposing plugin gate must not burst queued streams while A still occupies the provider')
  assert.equal(maxConcurrent, 1)

  // Replacement runtime 2 mounts on the same host and inherits active, queued, and limit state.
  const host2 = makeHost()
  const snapAfterReload = host2.rt.providerGateSnapshot()['custom-relay']
  assert.equal(snapAfterReload.limit, 1, 'learned congestion limit must survive in-place reload')
  assert.equal(snapAfterReload.inFlight, 1, 'in-flight count must survive in-place reload')
  assert.equal(snapAfterReload.resumeInFlight, 1, 'in-flight resume count must survive in-place reload')
  assert.equal(snapAfterReload.queued, 2, 'queued waiters must survive in-place reload')

  // Queue a new continuation D on runtime 2, and cancel queued Bot B using its original turn signal.
  const pD = collectAll(makeStream(host2.getHandler(), 'd'))
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(host2.rt.providerGateSnapshot()['custom-relay'].queued, 3)

  acB.abort()
  const chunksB = await pB
  assert.equal(chunksB.at(-1)?.reason?.kind, 'aborted', 'queued stream from pre-reload must still honor its original turn AbortSignal')
  assert.equal(host2.rt.providerGateSnapshot()['custom-relay'].queued, 2)
  assert.deepEqual(dispatched, ['a'])

  // Release A: ONLY C should dispatch (never C and D concurrently), and dispatch notice reaches runtime 2.
  gates.a.release.resolve()
  const chunksA = await pA
  assert.equal(chunksA.at(-1)?.reason?.kind, 'stop')
  await gates.c.entered.promise
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(dispatched, ['a', 'c'], 'only one queued stream may dispatch when capacity opens')
  assert.equal(maxConcurrent, 1)
  assert.ok(host2.dispatchedNotes.includes('c'), 'replacement runtime must receive post-reload dispatch notifications')

  // Release C: D now dispatches and finishes cleanly.
  gates.c.release.resolve()
  const [chunksC, chunksD] = await Promise.all([pC, pD])
  assert.equal(chunksC.at(-1)?.reason?.kind, 'stop')
  assert.equal(chunksD.at(-1)?.reason?.kind, 'stop')
  assert.deepEqual(dispatched, ['a', 'c', 'd'])
  assert.equal(maxConcurrent, 1)
  host2.dispose()
})

test('context-only snapshot messages in a recovery turn do not bypass restart pacing', async () => {
  let streamHandler
  const makeSession = (events) => ({
    seq: events.length,
    eventAt: i => events[i],
  })
  const sessions = new Map([
    ['s-ctx-1', makeSession([
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'user/message', data: { source: { kind: SOURCE_KIND, role: 'resume', resumed: true } } },
      { type: 'user/message', data: { source: { kind: 'runtime-context' } } },
      { type: 'user/message', data: { source: { kind: 'ds-bot-time-context', form: 'snapshot' } } },
    ])],
    ['s-ctx-2', makeSession([
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'user/message', data: { source: { kind: 'working-directory' } } },
      { type: 'user/message', data: { source: { kind: SOURCE_KIND, role: 'resume', resumed: true } } },
    ])],
    ['s-ctx-fresh', makeSession([
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'user/message', data: { source: { kind: SOURCE_KIND, role: 'resume', resumed: true } } },
      { type: 'user/message', data: { source: { kind: 'runtime-context' } } },
      { type: 'user/message', data: { source: { kind: 'user' } } },
    ])],
  ])
  const ctx = {
    on: (name, fn) => {
      if (name === 'llm/stream') streamHandler = fn
      return () => {}
    },
    effect: () => {},
    get: name => (name === 'sessions' ? sessions : undefined),
  }
  const rt = {
    ctx,
    state: { bots: {}, rooms: {} },
    chatOwners: new Map([['s-ctx-1', 'b1'], ['s-ctx-2', 'b2'], ['s-ctx-fresh', 'b3'], ['s-fallback', 'b4']]),
    groupOwners: new Map(),
    taskOwners: new Map(),
    isLocalAgentRoute: () => false,
    warn: () => {},
  }
  installProviderGate(rt)

  let activeResume = 0
  let maxConcurrentResume = 0
  let freshRanDuringResume = false
  const firstEntered = Promise.withResolvers()
  const releaseFirst = Promise.withResolvers()

  const resumeMsg = createUserMessage({
    content: [{ type: 'text', text: 'Continue after restart.' }],
    source: { kind: SOURCE_KIND, role: 'resume', resumed: true },
  })
  const runtimeCtxMsg = createUserMessage({
    content: [{ type: 'text', text: '<runtime-context />' }],
    source: { kind: 'runtime-context' },
  })
  const freshUserMsg = createUserMessage({
    content: [{ type: 'text', text: 'New user prompt' }],
    source: { kind: 'user' },
  })

  const collect = async (sessionId, messages, isResumeExpected) => {
    const gen = streamHandler(
      { provider: 'custom-relay', sessionId, messages, signal: new AbortController().signal },
      async function* () {
        if (!isResumeExpected) {
          if (activeResume > 0) freshRanDuringResume = true
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        activeResume += 1
        maxConcurrentResume = Math.max(maxConcurrentResume, activeResume)
        try {
          if (sessionId === 's-ctx-1') {
            firstEntered.resolve()
            await releaseFirst.promise
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        } finally {
          activeResume -= 1
        }
      },
    )
    const out = []
    for await (const chunk of gen) out.push(chunk)
    return out
  }

  // Live session with runtime-context + time-context snapshots, second live session with working-directory,
  // and fallback session (no session log) whose trailing user message is a runtime-context snapshot.
  const p1 = collect('s-ctx-1', [resumeMsg, runtimeCtxMsg], true)
  await firstEntered.promise
  const p2 = collect('s-ctx-2', [resumeMsg, runtimeCtxMsg], true)
  const pFallback = collect('s-fallback', [freshUserMsg, resumeMsg, runtimeCtxMsg], true)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(maxConcurrentResume, 1, 'context-only snapshot messages must not bypass restart pacing')
  assert.equal(rt.providerGateSnapshot()['custom-relay'].queued, 2)

  // Fresh user input alongside a runtime-context snapshot still bypasses resume pacing.
  await collect('s-ctx-fresh', [resumeMsg, runtimeCtxMsg, freshUserMsg], false)
  assert.equal(freshRanDuringResume, true, 'fresh user input must still bypass resume pacing even with context snapshots')

  releaseFirst.resolve()
  await Promise.all([p1, p2, pFallback])
  assert.equal(maxConcurrentResume, 1)
})
