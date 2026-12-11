// Regression tests for #2694 (deferred handoffs sitting undelivered + premature `delivered`
// ledger records) and #2695 (foreground multi-delegation results held behind sibling waits +
// group-chat result wakes lost when a round closes).
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as jsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService from '@deepseek-ai/dsh-tools'
import * as nativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { install as installCoordDb } from '../src/host/coordination-db.js'
import { install as installAdapter } from '../src/host/dsh-adapter.js'
import { install as installDelivery } from '../src/host/delivery.js'
import { install as installHandoffs } from '../src/host/handoffs.js'
import { install as installTools } from '../src/host/tools.js'
import { install as installGroups } from '../src/host/groups.js'
import { install as installLedger } from '../src/host/ledger.js'
import { install as installResume } from '../src/host/resume.js'
import { roomResult } from '../src/host/room-message.js'
import { textOf } from '../src/host/text.js'

const tempDirs = []
function makeHome(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dsb-2694-2695-${tag}-`))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true, maxRetries: 5 })
  }
})

const DEFAULT_WAIT_MS = 15_000

async function waitUntil(predicate, timeoutMs = DEFAULT_WAIT_MS, intervalMs = 15, label) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() >= deadline) break
    await new Promise(r => setTimeout(r, intervalMs))
  }
  const detail = typeof label === 'function' ? label() : label
  throw new Error(detail ? `waitUntil timed out after ${timeoutMs}ms (${detail})` : `waitUntil timed out after ${timeoutMs}ms`)
}

function makeFakeAgent(sessionId, { status = 'idle' } = {}) {
  const followups = []
  let idleLatch = Promise.withResolvers()
  if (status === 'idle') idleLatch.resolve()
  return {
    id: sessionId,
    status,
    session: { id: sessionId, snapshotEvents: () => [] },
    inbox: { nextStep: [], nextTurn: [], remove: () => false },
    capabilities: { zeroWakeNote: false },
    followup(msg, opts) { followups.push({ msg, opts }) },
    steer(msg, opts) { followups.push({ msg, opts, steer: true }) },
    whenIdle() { return idleLatch.promise },
    setRunning() {
      this.status = 'running'
      idleLatch = Promise.withResolvers()
    },
    setIdle() {
      this.status = 'idle'
      idleLatch.resolve()
    },
    followups,
  }
}

function makeFakeCtx(agentsMap) {
  const cleanups = []
  return {
    sessionController: {
      capabilities: {},
      async resolveAgent(id) {
        const agent = agentsMap.get(id)
        return agent ? { agent } : { error: { code: 'session/not-found', message: `missing ${id}` } }
      },
    },
    sessions: { async flush() {} },
    tools: { guard: () => () => {} },
    on: () => () => {},
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => cleanup?.()
    },
    get(service) {
      if (service === 'agents') {
        return { get: id => agentsMap.get(id), list: () => [...agentsMap.values()] }
      }
      return undefined
    },
    dispose() {
      while (cleanups.length > 0) cleanups.pop()()
    },
  }
}

async function* textStream(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

async function* toolCallStream(id, name, args = {}) {
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield {
    type: 'block-end',
    index: 0,
    block: { type: 'tool-call', id, name, arguments: JSON.stringify(args) },
  }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

class RecordingStreamAdapter extends LlmAdapter {
  constructor(calls, handler) {
    super()
    this.calls = calls
    this.handler = handler
  }

  providerInfo(provider) {
    return { id: provider, name: provider }
  }

  async *stream(options) {
    const messages = options.messages ?? []
    const userTexts = messages.filter(m => m.role === 'user').map(m => textOf(m.content))
    const entry = {
      sessionId: options.sessionId,
      userTexts,
      callIndex: this.calls.filter(c => c.sessionId === options.sessionId).length + 1,
    }
    this.calls.push(entry)
    yield* this.handler(options, entry)
  }
}

class RealSessionQuery extends SessionQueryEngine {
  async searchSessions() { return { items: [], hasMore: false } }
  async searchEvents() { throw new Error('unused') }
}

describe('Bot-to-Bot handoff delivery and wakeup regressions (#2694, #2695)', () => {
  it('#2694: stale activeClaim is pruned and self-driving retry timer dispatches deferred work without an external kick', async () => {
    const home = makeHome('retry-timer')
    const agentB = makeFakeAgent('sess-b')
    const ctx = makeFakeCtx(new Map([['sess-b', agentB]]))
    const rt = {
      ctx,
      home,
      schedulerRetryInitialMs: 25,
      schedulerRetryMaxMs: 50,
      state: {
        bots: {
          a: { id: 'a', name: 'Chief', sessionId: 'sess-a', main: true },
          b: { id: 'b', name: 'Worker', sessionId: 'sess-b' },
        },
        rooms: {},
        exchanges: [],
      },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async id => ctx.get('agents').get(id),
    }
    installCoordDb(rt)
    installAdapter(rt)

    const fgA = rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'sess-a' }).work
    const w1 = rt.coordDb.createWork({ workId: 'w1', botId: 'b', kind: 'task', parentWorkId: fgA.workId, sessionId: 'sess-b' }).work
    const w2 = rt.coordDb.createWork({ workId: 'w2', botId: 'b', kind: 'task', parentWorkId: fgA.workId, sessionId: 'sess-b' }).work
    rt.coordDb.createCall({ parentWorkId: fgA.workId, childWorkId: w1.workId, callerBotId: 'a', calleeBotId: 'b', initialMessage: { bodyPreview: 'First task' } })
    rt.coordDb.createCall({ parentWorkId: fgA.workId, childWorkId: w2.workId, callerBotId: 'a', calleeBotId: 'b', initialMessage: { bodyPreview: 'Second task' } })

    // Dispatch w1; w2 stays queued because sess-b has w1's active claim.
    await rt.kickScheduler()
    assert.equal(agentB.followups.length, 1)
    assert.equal(agentB.followups[0].msg.source.coordWorkId, 'w1')
    assert.equal(rt.coordDb.getWork('w2').status, 'queued')

    // Simulate w1 leaving `running` outside `notifyTurnLifecycle` (e.g. paused/reconciled/yielded):
    // old `pruneStaleActiveClaim` only cleared terminal statuses and left sess-b wedged forever,
    // and the scheduler had no retry timer to re-pump w2.
    rt.coordDb.pauseWork('w1', { reason: 'external_pause' })

    // Without ANY external `kickScheduler()` call, the self-driving timer prunes the stale claim and dispatches w2.
    await waitUntil(() => agentB.followups.length === 2)
    assert.equal(agentB.followups[1].msg.source.coordWorkId, 'w2')
    assert.equal(rt.coordDb.getWork('w2').status, 'running')
    ctx.dispose()
  })

  it('#2694: busy live agent going idle triggers whenIdle() wakeup immediately without waiting for timer backoff', async () => {
    const home = makeHome('when-idle')
    const agentB = makeFakeAgent('sess-b', { status: 'running' })
    const ctx = makeFakeCtx(new Map([['sess-b', agentB]]))
    const rt = {
      ctx,
      home,
      schedulerRetryInitialMs: 60_000,
      schedulerRetryMaxMs: 60_000,
      state: {
        bots: {
          a: { id: 'a', name: 'Chief', sessionId: 'sess-a', main: true },
          b: { id: 'b', name: 'Worker', sessionId: 'sess-b' },
        },
        rooms: {},
        exchanges: [],
      },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async id => ctx.get('agents').get(id),
    }
    installCoordDb(rt)
    installAdapter(rt)

    const fgA = rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'sess-a' }).work
    const w1 = rt.coordDb.createWork({ workId: 'w1', botId: 'b', kind: 'task', parentWorkId: fgA.workId, sessionId: 'sess-b' }).work
    const w2 = rt.coordDb.createWork({ workId: 'w2', botId: 'b', kind: 'task', parentWorkId: fgA.workId, sessionId: 'sess-b' }).work
    rt.coordDb.createCall({ parentWorkId: fgA.workId, childWorkId: w1.workId, callerBotId: 'a', calleeBotId: 'b', initialMessage: { bodyPreview: 'First' } })
    rt.coordDb.createCall({ parentWorkId: fgA.workId, childWorkId: w2.workId, callerBotId: 'a', calleeBotId: 'b', initialMessage: { bodyPreview: 'Second' } })

    await rt.kickScheduler()
    assert.equal(agentB.followups.length, 1)
    assert.equal(rt.coordDb.getWork('w2').status, 'queued')

    // Pause w1 without calling notifyTurnLifecycle, then resolve agentB.whenIdle().
    // Even with a 60s timer backoff, `whenIdle()` must wake the scheduler and dispatch w2 promptly.
    rt.coordDb.pauseWork('w1', { reason: 'external_pause' })
    agentB.setIdle()
    await waitUntil(() => agentB.followups.length === 2, 10_000)
    assert.equal(agentB.followups[1].msg.source.coordWorkId, 'w2')
    ctx.dispose()
  })

  it('#2694: deferred work is NOT marked delivered in pair-*.jsonl until actually dispatched into target Session', async () => {
    const home = makeHome('delivered-truth')
    const agentA = makeFakeAgent('sess-a')
    const agentB = makeFakeAgent('sess-b')
    const ctx = makeFakeCtx(new Map([['sess-a', agentA], ['sess-b', agentB]]))
    const rt = {
      ctx,
      home,
      schedulerRetryInitialMs: 30,
      schedulerRetryMaxMs: 60,
      state: {
        bots: {
          a: { id: 'a', name: 'Chief', parts: ['sess-a'], sessionId: 'sess-a', main: true },
          b: { id: 'b', name: 'Worker', parts: ['sess-b'], sessionId: 'sess-b' },
        },
        rooms: {},
        exchanges: [],
        works: {},
        questions: {},
        views: {},
      },
      live: new Map(),
      teamTools: [],
      groupOwners: new Map(),
      taskOwners: new Map(),
      readOnly: () => undefined,
      warn: () => {},
      load: async () => {},
      save: async () => {},
      botOf: id => rt.state.bots[id],
      bots: () => Object.values(rt.state.bots),
      findBot: name => Object.values(rt.state.bots).find(b => b.name === name),
      roomOf: () => undefined,
      groupSessionsOf: () => [],
      isBotSession: () => true,
      selfOf: sid => (sid === 'sess-a' ? 'a' : sid === 'sess-b' ? 'b' : undefined),
      isMain: id => rt.state.bots[id]?.main === true,
      chatOf: id => rt.state.bots[id]?.sessionId,
      statusOf: () => 'idle',
      attachLong: async text => ({ text, files: [] }),
      resolveAgent: async id => ctx.get('agents').get(id),
      shouldSpawnPeerTask: () => false,
    }
    installLedger(rt)
    installCoordDb(rt)
    installAdapter(rt)
    installDelivery(rt)
    installHandoffs(rt)
    rt.resolveAgent = async id => ctx.get('agents').get(id)
    installTools(rt)

    const delegateTool = rt.teamTools.find(t => t.name === 'delegate_work')
    assert.ok(delegateTool)

    // First delegation lands immediately on idle Worker -> marked delivered right away.
    await delegateTool.execute({ to: 'Worker', goal: 'Task one' }, { agent: { id: 'sess-a' } })
    assert.equal(agentB.followups.length, 1)
    assert.equal(rt.exchangesOf('a', 'b').length, 1)
    assert.equal(rt.exchangesOf('a', 'b')[0].text, 'Task one')

    // Second delegation while Worker's sess-b already holds an active claim -> deferred (`delivery_attempt === 0`),
    // MUST NOT appear as delivered in pair-*.jsonl yet!
    await delegateTool.execute({ to: 'Worker', goal: 'Task two while busy' }, { agent: { id: 'sess-a' } })
    assert.equal(agentB.followups.length, 1)
    const deliveredBefore = rt.exchangesOf('a', 'b')
    assert.equal(deliveredBefore.length, 1, 'deferred second delegation must not be falsely recorded as delivered before dispatch')
    const rawRecordsBefore = rt.ledger.records('pair-a-b')
    assert.equal(rawRecordsBefore.filter(r => r.event === undefined).length, 2, 'queued request body is persisted in pair ledger')
    assert.equal(rawRecordsBefore.filter(r => r.event === 'delivered').length, 1, 'only the actually-dispatched request has a delivered event')

    // Finish first work -> scheduler dispatches second work -> NOW second request is marked delivered,
    // and first work's reply is marked delivered once Chief's session receives it!
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-b', turn: 1, source: agentB.followups[0].msg.source })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-b', turn: 1, reasonKind: 'completed', text: 'Done with task one' })
    await waitUntil(() => agentB.followups.length === 2 && agentA.followups.length === 1)

    const deliveredAfter = rt.exchangesOf('a', 'b')
    assert.ok(deliveredAfter.some(e => e.role === 'request' && e.text === 'Task two while busy'), 'second request marked delivered after actual dispatch')
    assert.ok(deliveredAfter.some(e => e.role === 'reply' && e.text.includes('Done with task one')), 'first reply marked delivered after reaching caller session')
    await rt.ledger.flush()
    ctx.dispose()
  })

  it('#2695: foreground parent wakes immediately on every completed child even while sibling waits stay open, while non-foreground work keeps the all-waits barrier', async () => {
    const home = makeHome('fg-partial-wake')
    const agentMain = makeFakeAgent('sess-main')
    const agentB1 = makeFakeAgent('sess-b1')
    const agentB2 = makeFakeAgent('sess-b2')
    const agentB3 = makeFakeAgent('sess-b3')
    const ctx = makeFakeCtx(new Map([
      ['sess-main', agentMain],
      ['sess-b1', agentB1],
      ['sess-b2', agentB2],
      ['sess-b3', agentB3],
    ]))
    const rt = {
      ctx,
      home,
      state: {
        bots: {
          main: { id: 'main', name: 'Chief', sessionId: 'sess-main', main: true },
          b1: { id: 'b1', name: 'Bot1', sessionId: 'sess-b1' },
          b2: { id: 'b2', name: 'Bot2', sessionId: 'sess-b2' },
          b3: { id: 'b3', name: 'Bot3', sessionId: 'sess-b3' },
        },
        rooms: {},
        exchanges: [],
      },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async id => ctx.get('agents').get(id),
    }
    installCoordDb(rt)
    installAdapter(rt)

    const fgMain = rt.coordDb.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' }).work
    const w1 = rt.coordDb.createWork({ workId: 'w-b1', workRef: 'W1', botId: 'b1', kind: 'task', parentWorkId: fgMain.workId, sessionId: 'sess-b1' }).work
    const w2 = rt.coordDb.createWork({ workId: 'w-b2', workRef: 'W2', botId: 'b2', kind: 'task', parentWorkId: fgMain.workId, sessionId: 'sess-b2' }).work
    const w3 = rt.coordDb.createWork({ workId: 'w-b3', workRef: 'W3', botId: 'b3', kind: 'task', parentWorkId: fgMain.workId, sessionId: 'sess-b3' }).work
    rt.coordDb.createCall({ parentWorkId: fgMain.workId, childWorkId: w1.workId, callerBotId: 'main', calleeBotId: 'b1', initialMessage: { bodyPreview: 'Check 1' } })
    rt.coordDb.createCall({ parentWorkId: fgMain.workId, childWorkId: w2.workId, callerBotId: 'main', calleeBotId: 'b2', initialMessage: { bodyPreview: 'Check 2' } })
    rt.coordDb.createCall({ parentWorkId: fgMain.workId, childWorkId: w3.workId, callerBotId: 'main', calleeBotId: 'b3', initialMessage: { bodyPreview: 'Check 3' } })
    await rt.kickScheduler()
    assert.equal(agentB1.followups.length, 1)
    assert.equal(agentB2.followups.length, 1)
    assert.equal(agentB3.followups.length, 1)

    // Bot1 finishes while Bot2 & Bot3 are still running -> Chief MUST wake immediately!
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-b1', turn: 1, source: agentB1.followups[0].msg.source })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-b1', turn: 1, reasonKind: 'completed', text: 'Answer from Bot1' })
    await waitUntil(() => agentMain.followups.length === 1)
    assert.equal(agentMain.followups[0].msg.source.replyTo, 'w-b1')
    assert.match(agentMain.followups[0].msg.content[0].text, /Answer from Bot1/)

    // While Chief is STILL running on Bot1's reply, Bot2 finishes (Bot3 STILL open!).
    // When Chief yields its turn, `yieldWork` MUST see Bot2's unread result and immediately requeue Chief!
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-b2', turn: 1, source: agentB2.followups[0].msg.source })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-b2', turn: 1, reasonKind: 'completed', text: 'Answer from Bot2' })
    await new Promise(r => setImmediate(r))
    assert.equal(agentMain.followups.length, 1, 'Chief stays serialized while its turn is active')
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-main', turn: 1, source: agentMain.followups[0].msg.source })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-main', turn: 1, reasonKind: 'completed', text: 'Reported Bot1' })
    await waitUntil(() => agentMain.followups.length === 2)
    assert.equal(agentMain.followups[1].msg.source.replyTo, 'w-b2')
    assert.match(agentMain.followups[1].msg.content[0].text, /Answer from Bot2/)

    // Contrast: a non-foreground child work (`kind: 'task'`) delegating 2 sub-works MUST still wait for both!
    const mid = rt.coordDb.createWork({ workId: 'w-mid', botId: 'b1', kind: 'task', status: 'waiting', sessionId: 'sess-b1' }).work
    const sub1 = rt.coordDb.createWork({ workId: 'w-sub1', botId: 'b2', kind: 'task', parentWorkId: mid.workId, sessionId: 'sess-b2' }).work
    const sub2 = rt.coordDb.createWork({ workId: 'w-sub2', botId: 'b3', kind: 'task', parentWorkId: mid.workId, sessionId: 'sess-b3' }).work
    rt.coordDb.createCall({ parentWorkId: mid.workId, childWorkId: sub1.workId, callerBotId: 'b1', calleeBotId: 'b2', initialMessage: { bodyPreview: 'Sub 1' } })
    rt.coordDb.createCall({ parentWorkId: mid.workId, childWorkId: sub2.workId, callerBotId: 'b1', calleeBotId: 'b3', initialMessage: { bodyPreview: 'Sub 2' } })
    rt.coordDb.settleWork({ workId: sub1.workId, outcome: 'done', force: true, summary: 'Sub 1 done' })
    assert.equal(rt.coordDb.getWork(mid.workId).status, 'waiting', 'non-foreground parent keeps all-waits barrier until all sub-works settle')
    rt.coordDb.settleWork({ workId: sub2.workId, outcome: 'done', force: true, summary: 'Sub 2 done' })
    assert.equal(rt.coordDb.getWork(mid.workId).status, 'queued', 'non-foreground parent wakes once all sub-works settle')
    ctx.dispose()
  })

  it('#2695 real DSH runtime contract: foreground delegator receives completed reply while slow sibling tool is still running', async () => {
    const home = makeHome('real-dsh-2695')
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(jsonlPersistence, { root: join(home, 'sessions'), compression: 'none' })
    await ctx.plugin(RealSessionQuery)
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false })
    await ctx.plugin(ToolsService)
    await ctx.plugin(nativeToolExecutor)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, { agents: [] })

    const slowLatch = Promise.withResolvers()
    ctx.tools.register({
      name: 'hold_slow',
      description: 'Holds until released',
      parameters: { type: 'object', properties: {} },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
        render: () => [{ type: 'text', text: 'released' }],
      },
      async execute(_args, exec) {
        exec.signal?.addEventListener('abort', () => slowLatch.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
        await slowLatch.promise
        return { ok: true }
      },
    })

    const llmCalls = []
    ctx.llm.registerAdapter(['mock'], new RecordingStreamAdapter(llmCalls, (options, entry) => {
      if (options.sessionId === 'sess-fast') return textStream('Fast bot finished cleanly')
      if (options.sessionId === 'sess-slow') {
        if (entry.callIndex === 1) return toolCallStream('call-slow-1', 'hold_slow', {})
        return textStream('Slow bot finally finished')
      }
      return textStream('Chief acknowledged reply')
    }))

    const state = {
      bots: {
        chief: { id: 'chief', name: 'Chief', parts: ['sess-chief'], sessionId: 'sess-chief', main: true },
        fast: { id: 'fast', name: 'FastBot', parts: ['sess-fast'], sessionId: 'sess-fast' },
        slow: { id: 'slow', name: 'SlowBot', parts: ['sess-slow'], sessionId: 'sess-slow' },
      },
      rooms: {},
      exchanges: [],
      works: {},
    }
    const rt = {
      ctx,
      home,
      state,
      readOnly: () => undefined,
      warn: () => {},
      load: async () => {},
      save: async () => {},
      botOf: id => state.bots[id],
      chatOf: id => state.bots[id]?.sessionId,
      resolveAgent: async (sessionId) => {
        const live = ctx.agents.get(sessionId)
        if (live) return live
        return (await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'mock', model: 'm' } })).agent
      },
    }
    installLedger(rt)
    installCoordDb(rt)
    installAdapter(rt)
    installDelivery(rt)
    installHandoffs(rt)
    rt.resolveAgent = async (sessionId) => {
      const live = ctx.agents.get(sessionId)
      if (live) return live
      return (await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'mock', model: 'm' } })).agent
    }

    const openTurn = new Map()
    const lastText = new Map()
    ctx.on('session/event', (session, event) => {
      const sid = session.id
      if (event.type === 'turn/start') {
        openTurn.set(sid, event.data.turn)
        lastText.delete(sid)
        rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sid, turn: event.data.turn })
      } else if (event.type === 'user/message') {
        rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sid, turn: openTurn.get(sid), source: event.data.source })
      } else if (event.type === 'assistant/message') {
        const text = textOf(event.data.message.content).trim()
        if (text !== '') lastText.set(sid, text)
      } else if (event.type === 'turn/end') {
        const text = lastText.get(sid) ?? ''
        openTurn.delete(sid)
        const kind = event.data.reason.kind
        rt.notifyTurnLifecycle({
          type: kind === 'yielded' ? 'turn/yielded' : kind === 'error' ? 'turn/failed' : kind === 'aborted' ? 'turn/aborted' : 'turn/ended',
          sessionId: sid,
          turn: event.data.turn,
          reasonKind: kind,
          text,
        })
      }
    })

    try {
      for (const sid of ['sess-chief', 'sess-fast', 'sess-slow']) {
        const h = await ctx.agents.create({ sessionId: sid, agentOptions: { provider: 'mock', model: 'm' } })
        await ctx.sessions.flush(h.agent.session)
      }

      const fgChief = rt.coordDb.ensureForegroundWork({ botId: 'chief', sessionId: 'sess-chief' }).work
      const wFast = rt.coordDb.createWork({ workId: 'w-fast', workRef: 'W1', botId: 'fast', kind: 'task', parentWorkId: fgChief.workId, sessionId: 'sess-fast' }).work
      const wSlow = rt.coordDb.createWork({ workId: 'w-slow', workRef: 'W2', botId: 'slow', kind: 'task', parentWorkId: fgChief.workId, sessionId: 'sess-slow' }).work
      rt.coordDb.createCall({ parentWorkId: fgChief.workId, childWorkId: wFast.workId, callerBotId: 'chief', calleeBotId: 'fast', initialMessage: { bodyPreview: 'Do fast job' } })
      rt.coordDb.createCall({ parentWorkId: fgChief.workId, childWorkId: wSlow.workId, callerBotId: 'chief', calleeBotId: 'slow', initialMessage: { bodyPreview: 'Do slow job' } })
      await rt.kickScheduler()

      // Chief MUST receive FastBot's real DSH turn while SlowBot is still blocked inside `hold_slow`!
      await waitUntil(() => llmCalls.some(c => c.sessionId === 'sess-chief' && c.userTexts.some(t => t.includes('Fast bot finished cleanly'))))
      assert.equal(rt.coordDb.getWork('w-fast').status, 'done')
      assert.equal(rt.coordDb.getWork('w-slow').status, 'running')
      await waitUntil(() => rt.exchangesOf('chief', 'fast').some(e => e.role === 'reply' && e.text.includes('Fast bot finished cleanly')))

      // Release slow bot -> Chief receives SlowBot's reply too!
      slowLatch.resolve()
      await waitUntil(() => llmCalls.some(c => c.sessionId === 'sess-chief' && c.userTexts.some(t => t.includes('Slow bot finally finished'))))
      assert.equal(rt.coordDb.getWork('w-slow').status, 'done')
    } finally {
      slowLatch.resolve()
      await Promise.allSettled(['sess-chief', 'sess-fast', 'sess-slow'].map(id => ctx.agents?.get?.(id)?.whenIdle?.()))
      await rt.ledger?.flush?.()
      rt.coordDb?.close?.()
      await ctx.fiber?.dispose?.()
      await ctx.scope?.dispose?.()
    }
  })

  it('#2695 group-chat variant: closed round does not burn deliveredResultWakes and re-queues result wake to laterPosts', async () => {
    const home = makeHome('group-result-wake')
    const ctx = makeFakeCtx(new Map())
    const warnings = []
    const room = {
      id: 'room-1',
      name: 'Ops',
      mode: 'admin',
      admin: 'admin',
      members: ['admin', 'worker'],
      seq: 1,
      seen: {},
      log: [],
    }
    const rt = {
      ctx,
      home,
      state: {
        bots: {
          admin: { id: 'admin', name: 'Admin', sessionId: 'sess-admin', main: true },
          worker: { id: 'worker', name: 'Worker', sessionId: 'sess-worker' },
        },
        rooms: { 'room-1': room },
        exchanges: [],
        questions: {},
        views: {},
      },
      roomProgress: new Map(),
      roomInbox: new Map(),
      roomWaiters: new Map(),
      groupOwners: new Map(),
      teamTools: [],
      live: new Map(),
      readOnly: () => undefined,
      warn: (...args) => warnings.push(args.join(' ')),
      load: async () => {},
      save: async () => {},
      botOf: id => rt.state.bots[id],
      roomOf: id => rt.state.rooms[id] ?? (id === 'sess-room-1' ? room : undefined),
      isAdminOf: (r, id) => r.admin === id,
      sessionOfRoom: () => 'sess-room-1',
      chatOf: id => rt.state.bots[id]?.sessionId,
      ensureCapabilities: async () => {},
      publishFeed: () => {},
    }
    installLedger(rt)
    installCoordDb(rt)
    installGroups(rt)

    const closedRound = {
      roomId: room.id,
      closed: true,
      abort: new AbortController(),
      slots: [],
      failed: [],
      passed: [],
      nudge: () => {},
    }
    const openRound = {
      roomId: room.id,
      closed: false,
      abort: new AbortController(),
      slots: [],
      failed: [],
      passed: [],
      nudge: () => {},
    }
    // Register `closedRound` as currently finishing (`postToRoom` with noticeOnly or race where round closes).
    // Calling `postToRoom` with a `result` while `running` has `closed: true` (via `joinRound` / closed round)
    // must NOT consume `deliveredResultWakes`.
    rt.roomProgress.set('r-closed', {
      ...closedRound,
      starting: false,
      // Simulate a round that closes right as `callPost` runs by exposing a getter toggling on second read.
      get closed() {
        this._reads = (this._reads ?? 0) + 1
        return this._reads > 1
      },
    })
    await rt.postToRoom(room, rt.botOf('worker'), 'Finished report', {
      done: true,
      askedBy: 'admin',
      parentWorkId: 'room-parent-1',
      route: roomResult('admin', 'room-parent-1'),
    })
    assert.equal(closedRound.slots.length, 0, 'closed round must not receive slots')
    assert.ok(warnings.some(w => w.includes('callPost skipped')), 'logs diagnostic warning when round closed before scheduling')

    // Now deliver the same `resultWorkId` onto an open round that aborts BEFORE `memberTurn` runs:
    // creating a `waiting` slot MUST NOT burn `deliveredResultWakes` either!
    rt.roomProgress.clear()
    rt.roomProgress.set('r-open', openRound)
    await rt.postToRoom(room, rt.botOf('worker'), 'Finished report', {
      done: true,
      askedBy: 'admin',
      parentWorkId: 'room-parent-1',
      route: roomResult('admin', 'room-parent-1'),
    })
    assert.equal(openRound.slots.length, 1, 'Admin is woken on the open round because closed round did not burn the dedup token')
    assert.equal(openRound.slots[0].id, 'admin')
    assert.equal(openRound.slots[0].status, 'waiting')
    openRound.abort.abort()

    // Because `openRound` aborted before `memberTurn` delivered the slot, a subsequent real round
    // MUST still wake Admin, and ONLY after `rt.deliver()` (`onDelivered`) succeeds should a
    // duplicate replay be deduplicated!
    rt.roomProgress.clear()
    const roomAgent = makeFakeAgent('sess-room-1')
    room.sessions = { admin: 'sess-room-admin', worker: 'sess-room-worker' }
    const adminSessionAgent = makeFakeAgent('sess-room-admin')
    const deliveredToRoom = []
    rt.resolveAgent = async (id) => (id === 'sess-room-1' ? roomAgent : id === 'sess-room-admin' ? adminSessionAgent : undefined)
    rt.deliver = async (opts) => {
      deliveredToRoom.push(opts)
      queueMicrotask(() => rt.roomWaiters.get(opts.exchangeId)?.resolve('Admin acknowledged report'))
    }
    const relayTool = rt.teamTools.find(t => t.name === 'group_relay')
    assert.ok(relayTool)
    rt.roomInbox.set(room.id, [{
      botId: 'worker',
      name: 'Worker',
      text: 'Finished report',
      done: true,
      logged: 1,
      askedBy: 'admin',
      parentWorkId: 'room-parent-1',
      route: roomResult('admin', 'room-parent-1'),
    }])
    await relayTool.execute({ roundId: 'round-real-1' }, { agent: roomAgent })
    await waitUntil(() => deliveredToRoom.length === 1 && !rt.roomActive(room.id))
    assert.equal(deliveredToRoom[0].toId, 'admin')

    // Now that `onDelivered` actually ran for `room-parent-1`, a duplicate replay IS deduplicated.
    const thirdRound = { ...openRound, abort: new AbortController(), slots: [] }
    rt.roomProgress.set('r-after', thirdRound)
    await rt.postToRoom(room, rt.botOf('worker'), 'Duplicate replay', {
      done: true,
      askedBy: 'admin',
      parentWorkId: 'room-parent-1',
      route: roomResult('admin', 'room-parent-1'),
    })
    assert.equal(thirdRound.slots.length, 0, 'duplicate replay after actual onDelivered stays deduplicated')
    await rt.ledger.flush()
    ctx.dispose()
  })

  it('#2694 P1 #1: pausing a running work while its DSH turn is still live preserves Session serialization until turn ends', async () => {
    const home = makeHome('paused-live-turn')
    const agentB = makeFakeAgent('sess-b', { status: 'running' })
    const ctx = makeFakeCtx(new Map([['sess-b', agentB]]))
    const rt = {
      ctx,
      home,
      schedulerRetryInitialMs: 20,
      schedulerRetryMaxMs: 40,
      state: {
        bots: {
          a: { id: 'a', name: 'Chief', sessionId: 'sess-a', main: true },
          b: { id: 'b', name: 'Worker', sessionId: 'sess-b' },
        },
        rooms: {},
        exchanges: [],
      },
      live: new Map([['sess-b', { turn: 1 }]]),
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async id => ctx.get('agents').get(id),
    }
    installCoordDb(rt)
    installAdapter(rt)

    const fgA = rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'sess-a' }).work
    const w1 = rt.coordDb.createWork({ workId: 'w1', botId: 'b', kind: 'task', parentWorkId: fgA.workId, sessionId: 'sess-b' }).work
    const w2 = rt.coordDb.createWork({ workId: 'w2', botId: 'b', kind: 'task', parentWorkId: fgA.workId, sessionId: 'sess-b' }).work
    rt.coordDb.createCall({ parentWorkId: fgA.workId, childWorkId: w1.workId, callerBotId: 'a', calleeBotId: 'b', initialMessage: { bodyPreview: 'First' } })
    rt.coordDb.createCall({ parentWorkId: fgA.workId, childWorkId: w2.workId, callerBotId: 'a', calleeBotId: 'b', initialMessage: { bodyPreview: 'Second' } })

    await rt.kickScheduler()
    assert.equal(agentB.followups.length, 1)
    assert.equal(agentB.followups[0].msg.source.coordWorkId, 'w1')

    // Pause w1 in SQLite while DSH turn 1 is STILL actively running on sess-b.
    rt.coordDb.pauseWork('w1', { reason: 'user_pause' })
    assert.equal(rt.coordDb.getWork('w1').status, 'paused')

    // Pump & let retry timer fire several times: w2 MUST NOT overwrite sess-b's activeClaim while turn 1 is live!
    await rt.kickScheduler()
    await new Promise(r => setTimeout(r, 80))
    assert.equal(agentB.followups.length, 1, 'w2 must wait while paused w1 still has a live DSH turn')
    assert.equal(rt.coordDb.getWork('w2').status, 'queued')

    // Now turn 1 of paused w1 finishes -> pause state of w1 MUST be preserved (not settled done),
    // activeClaim releases, and w2 dispatches cleanly!
    rt.live.delete('sess-b')
    agentB.setIdle()
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-b', turn: 1, reasonKind: 'completed', text: 'Partial before pause' })
    await waitUntil(
      () => agentB.followups.length === 2,
      DEFAULT_WAIT_MS,
      15,
      () => `followups=${agentB.followups.length} w1=${rt.coordDb.getWork('w1')?.status} w2=${rt.coordDb.getWork('w2')?.status}`,
    )
    assert.equal(rt.coordDb.getWork('w1').status, 'paused', 'ending a paused turn must keep w1 paused')
    assert.equal(agentB.followups[1].msg.source.coordWorkId, 'w2')
    assert.equal(rt.coordDb.getWork('w2').status, 'running')
    ctx.dispose()
  })

  it('#2694 P1 #3: room-call reply in pair-*.jsonl is NOT marked delivered until caller memberTurn onDelivered runs', async () => {
    const home = makeHome('room-reply-delivered')
    const roomAgent = makeFakeAgent('sess-room-1')
    const adminAgent = makeFakeAgent('sess-room-admin')
    const ctx = makeFakeCtx(new Map([
      ['sess-room-1', roomAgent],
      ['sess-room-admin', adminAgent],
    ]))
    const room = {
      id: 'room-1',
      name: 'Ops',
      mode: 'admin',
      admin: 'admin',
      members: ['admin', 'worker'],
      sessions: { admin: 'sess-room-admin', worker: 'sess-room-worker' },
      seq: 1,
      seen: {},
      log: [],
    }
    const rt = {
      ctx,
      home,
      state: {
        bots: {
          admin: { id: 'admin', name: 'Admin', sessionId: 'sess-admin', main: true },
          worker: { id: 'worker', name: 'Worker', sessionId: 'sess-worker' },
        },
        rooms: { 'room-1': room },
        exchanges: [],
        works: {},
        questions: {},
        views: {},
      },
      roomProgress: new Map(),
      roomInbox: new Map(),
      roomWaiters: new Map(),
      groupOwners: new Map(),
      teamTools: [],
      live: new Map(),
      readOnly: () => undefined,
      warn: () => {},
      load: async () => {},
      save: async () => {},
      botOf: id => rt.state.bots[id],
      roomOf: id => rt.state.rooms[id] ?? (id === 'sess-room-1' ? room : undefined),
      isAdminOf: (r, id) => r.admin === id,
      sessionOfRoom: () => 'sess-room-1',
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async id => ctx.get('agents').get(id),
      ensureCapabilities: async () => {},
      publishFeed: () => {},
    }
    installLedger(rt)
    installCoordDb(rt)
    installAdapter(rt)
    installDelivery(rt)
    installHandoffs(rt)
    installGroups(rt)
    rt.resolveAgent = async id => ctx.get('agents').get(id)

    // Create a room_work caller + child call and settle the child call via emitWorkSettled (same path as cross-surface / adapter settle).
    const parent = rt.coordDb.createWork({
      workId: 'rw-parent',
      botId: 'admin',
      kind: 'room_work',
      roomId: room.id,
      originKind: 'group',
      status: 'waiting',
      sessionId: 'sess-room-admin',
    }).work
    const child = rt.coordDb.createWork({
      workId: 'rw-child',
      workRef: 'W9',
      botId: 'worker',
      kind: 'room_work',
      roomId: room.id,
      originKind: 'group',
      parentWorkId: parent.workId,
      sessionId: 'sess-room-worker',
    }).work
    rt.coordDb.createCall({
      callId: 'c_rw_child',
      parentWorkId: parent.workId,
      childWorkId: child.workId,
      callerBotId: 'admin',
      calleeBotId: 'worker',
      roomId: room.id,
      initialMessage: { bodyPreview: 'Check room' },
    })
    const settled = rt.coordDb.settleWork({ workId: child.workId, outcome: 'done', force: true, summary: 'Room task completed' })
    rt.emitWorkSettled({ outcome: 'done', ...settled })

    // Before Admin's memberTurn delivers the result, pair-*.jsonl MUST hold the reply body WITHOUT a `delivered` mark!
    assert.equal(rt.exchangesOf('admin', 'worker').length, 0, 'room reply must not appear delivered before caller memberTurn runs')
    assert.equal(rt.ledger.records('pair-admin-worker').filter(r => r.event === undefined).length, 1)
    assert.equal(rt.ledger.records('pair-admin-worker').filter(r => r.event === 'delivered').length, 0)

    // Now run a real group round delivering the result to Admin via `rt.deliver` -> `onDelivered`!
    rt.deliver = async (opts) => {
      queueMicrotask(() => rt.roomWaiters.get(opts.exchangeId)?.resolve('Thanks Worker'))
    }
    const relayTool = rt.teamTools.find(t => t.name === 'group_relay')
    rt.roomInbox.set(room.id, [{
      botId: 'worker',
      name: 'Worker',
      text: 'Room task completed',
      done: true,
      logged: 1,
      askedBy: 'admin',
      parentWorkId: parent.workId,
      route: roomResult('admin', parent.workId),
    }])
    await relayTool.execute({ roundId: 'round-deliver-reply' }, { agent: roomAgent })
    await waitUntil(() => rt.exchangesOf('admin', 'worker').length === 1 && !rt.roomActive(room.id))

    const delivered = rt.exchangesOf('admin', 'worker')
    assert.equal(delivered.length, 1)
    assert.equal(delivered[0].role, 'reply')
    assert.equal(delivered[0].text, 'Room task completed')
    await rt.ledger.flush()
    ctx.dispose()
  })

  it('#2694 P1 #4: crash before ledger flush is recovered durably via resume/adopt without duplicating delivered marks', async () => {
    const home = makeHome('crash-ledger-recovery')
    const agentB = makeFakeAgent('sess-b', { status: 'idle' })
    const deliveryKey = 'work:w-crash:1'
    const ctx = makeFakeCtx(new Map([['sess-b', agentB]]))
    ctx.sessionController.deliveryStatus = async () => ({ status: 'completed', consumed: true, turn: 1, assistantText: 'Recovered answer' })
    const rt = {
      ctx,
      home,
      state: {
        bots: {
          a: { id: 'a', name: 'Chief', sessionId: 'sess-a', main: true },
          b: { id: 'b', name: 'Worker', sessionId: 'sess-b' },
        },
        rooms: {},
        exchanges: [],
        works: {},
      },
      readOnly: () => undefined,
      warn: () => {},
      load: async () => {},
      save: async () => {},
      botOf: id => rt.state.bots[id],
      bots: () => Object.values(rt.state.bots),
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async id => ctx.get('agents').get(id),
    }
    installLedger(rt)
    installCoordDb(rt)
    installAdapter(rt)
    installDelivery(rt)
    installHandoffs(rt)
    installResume(rt)
    rt.resolveAgent = async id => ctx.get('agents').get(id)

    // Simulate a crash right after DSH persisted the message (`deliveryStatus.consumed === true`)
    // and SQLite recorded `lastDeliveryKey` / `lastDeliveredSeq`, BEFORE `pair-*.jsonl` wrote `delivered`.
    const fgA = rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'sess-a' }).work
    const wCrash = rt.coordDb.createWork({ workId: 'w-crash', botId: 'b', kind: 'task', parentWorkId: fgA.workId, sessionId: 'sess-b' }).work
    rt.coordDb.createCall({
      parentWorkId: fgA.workId,
      childWorkId: wCrash.workId,
      callerBotId: 'a',
      calleeBotId: 'b',
      initialMessage: {
        bodyPreview: 'Recovered task',
        payload: {
          text: 'Recovered task',
          pairExchange: { id: 'ex-crash-1', from: 'a', to: 'b', work: 'w-crash' },
        },
      },
    })
    rt.recordPairExchange({
      id: 'ex-crash-1',
      from: 'a',
      to: 'b',
      role: 'request',
      text: 'Recovered task',
      sessionId: 'sess-b',
      work: 'w-crash',
      delivered: false,
    })
    const claimed = rt.coordDb.claimReady({ workId: 'w-crash', owner: 'old-process' })
    rt.coordDb.beginDeliveryAttempt({
      workId: 'w-crash',
      claimToken: claimed.claimToken,
      deliveryKey,
      throughSeq: claimed.claimedInboxSeq,
    })

    // Confirm pair-*.jsonl has no `delivered` mark yet.
    assert.equal(rt.exchangesOf('a', 'b').length, 0)

    // Startup recovery reconciles DSH deliveryStatus (`consumed: true`) and restores the `delivered` mark!
    await rt.adoptLiveWork({ lazy: false })
    await waitUntil(() => rt.exchangesOf('a', 'b').some(e => e.id === 'ex-crash-1'))
    assert.equal(rt.ledger.records('pair-a-b').filter(r => r.event === 'delivered' && r.id === 'ex-crash-1').length, 1)

    // Calling `markPairExchangeDelivered` again after simulated restart (`onAdopted` clears in-memory Set)
    // MUST check durable ledger records and NOT append a duplicate `delivered` event!
    rt.markPairExchangeDelivered({ id: 'ex-crash-1', from: 'a', to: 'b', sessionId: 'sess-b', work: 'w-crash' })
    rt.markWorkDeliveredPairs('w-crash', claimed.claimedInboxSeq, 'sess-b')
    assert.equal(rt.ledger.records('pair-a-b').filter(r => r.event === 'delivered' && r.id === 'ex-crash-1').length, 1, 'durable dedup prevents duplicate delivered marks across restarts')
    await rt.ledger.flush()
    ctx.dispose()
  })

  it('#2694 P2 #5: duplicate-merge revision records pair ledger entry and marks it delivered upon dispatch', async () => {
    const home = makeHome('duplicate-merge-ledger')
    const agentB = makeFakeAgent('sess-b', { status: 'running' })
    const ctx = makeFakeCtx(new Map([['sess-b', agentB]]))
    const rt = {
      ctx,
      home,
      state: {
        bots: {
          a: { id: 'a', name: 'Chief', sessionId: 'sess-a', main: true },
          b: { id: 'b', name: 'Worker', sessionId: 'sess-b' },
        },
        rooms: {},
        exchanges: [],
        works: {},
      },
      readOnly: () => undefined,
      warn: () => {},
      load: async () => {},
      save: async () => {},
      botOf: id => rt.state.bots[id],
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async id => ctx.get('agents').get(id),
    }
    installLedger(rt)
    installCoordDb(rt)
    installAdapter(rt)
    installDelivery(rt)
    installHandoffs(rt)
    rt.resolveAgent = async id => ctx.get('agents').get(id)

    const fgA = rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'sess-a' }).work
    const first = rt.openCall({
      workId: 'w-orig',
      parentWorkId: fgA.workId,
      callerBotId: 'a',
      calleeBotId: 'b',
      title: 'Generate quarterly finance report',
      sessionId: 'sess-b',
      initialMessage: {
        bodyPreview: 'Generate quarterly finance report',
        payload: {
          text: 'Generate quarterly finance report',
          pairExchange: { id: 'ex-orig', from: 'a', to: 'b', work: 'w-orig' },
        },
      },
    })
    rt.recordPairExchange({ id: 'ex-orig', from: 'a', to: 'b', role: 'request', text: 'Generate quarterly finance report', sessionId: 'sess-b', work: 'w-orig', delivered: false })
    await rt.kickScheduler()
    assert.equal(agentB.followups.length, 1)
    assert.equal(rt.exchangesOf('a', 'b').length, 1)

    // Duplicate call with same goal merges as a revision into `w-orig` while `w-orig` is running:
    // pair-*.jsonl gets the revision entry (`delivered: false` initially until dispatched).
    assert.throws(() => rt.openCall({
      workId: 'w-dup',
      parentWorkId: fgA.workId,
      callerBotId: 'a',
      calleeBotId: 'b',
      title: 'Generate quarterly finance report',
      sessionId: 'sess-b',
      initialMessage: {
        bodyPreview: 'Generate quarterly finance report with Q4 numbers',
        payload: {
          text: 'Generate quarterly finance report with Q4 numbers',
          pairExchange: { id: 'ex-dup-rev', from: 'a', to: 'b', work: 'w-dup' },
        },
      },
    }), err => err?.code === 'coordination/duplicate_goal' && /added as a revision/.test(err?.message ?? ''))

    assert.equal(rt.ledger.records('pair-a-b').filter(r => r.id === 'ex-dup-rev' && r.event === undefined).length, 1, 'merged revision recorded in pair ledger')
    assert.equal(rt.exchangesOf('a', 'b').some(e => e.id === 'ex-dup-rev'), false, 'merged revision not marked delivered while w-orig turn 1 still holds sess-b')

    // When turn 1 of `w-orig` ends, `w-orig` sees the unread revision, requeues, and dispatches turn 2 -> NOW `ex-dup-rev` is marked delivered!
    agentB.setIdle()
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-b', turn: 1, source: agentB.followups[0].msg.source })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-b', turn: 1, reasonKind: 'completed', text: 'Draft done' })
    await waitUntil(() => agentB.followups.length === 2 && rt.exchangesOf('a', 'b').some(e => e.id === 'ex-dup-rev'))
    assert.equal(first.workId, 'w-orig')
    await rt.ledger.flush()
    ctx.dispose()
  })

  it('#2694: instant-resolving whenIdle() stub while agent.status stays running never spins microtask queue', async () => {
    const home = makeHome('when-idle-stub')
    const stubAgent = makeFakeAgent('sess-b', { status: 'running' })
    let whenIdleCalls = 0
    stubAgent.whenIdle = async () => { whenIdleCalls += 1 }
    const ctx = makeFakeCtx(new Map([['sess-b', stubAgent]]))
    const rt = {
      ctx,
      home,
      schedulerRetryInitialMs: 40,
      schedulerRetryMaxMs: 80,
      state: {
        bots: {
          a: { id: 'a', name: 'Chief', sessionId: 'sess-a', main: true },
          b: { id: 'b', name: 'Worker', sessionId: 'sess-b' },
        },
        rooms: {},
        exchanges: [],
      },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async id => ctx.get('agents').get(id),
    }
    installCoordDb(rt)
    installAdapter(rt)

    const fgA = rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'sess-a' }).work
    const w1 = rt.coordDb.createWork({ workId: 'w1', botId: 'b', kind: 'task', parentWorkId: fgA.workId, sessionId: 'sess-b' }).work
    const w2 = rt.coordDb.createWork({ workId: 'w2', botId: 'b', kind: 'task', parentWorkId: fgA.workId, sessionId: 'sess-b' }).work
    rt.coordDb.createCall({ parentWorkId: fgA.workId, childWorkId: w1.workId, callerBotId: 'a', calleeBotId: 'b', initialMessage: { bodyPreview: 'First' } })
    rt.coordDb.createCall({ parentWorkId: fgA.workId, childWorkId: w2.workId, callerBotId: 'a', calleeBotId: 'b', initialMessage: { bodyPreview: 'Second' } })

    await rt.kickScheduler()
    await new Promise(r => setTimeout(r, 120))
    assert.ok(whenIdleCalls > 0 && whenIdleCalls < 10, `expected bounded retry checks, got ${whenIdleCalls}`)
    ctx.dispose()
  })

  it('#2695 Round 2 P1: nested room_call parent unread-results synthesis wake survives abort/close races without wedging synthesisWakeSeq', async () => {
    const home = makeHome('nested-unread-race')
    const roomAgent = makeFakeAgent('sess-room-1')
    const leadAgent = makeFakeAgent('sess-room-lead')
    const workerAgent = makeFakeAgent('sess-room-worker')
    const ctx = makeFakeCtx(new Map([
      ['sess-room-1', roomAgent],
      ['sess-room-lead', leadAgent],
      ['sess-room-worker', workerAgent],
    ]))
    const room = {
      id: 'room-nested',
      name: 'Ops',
      mode: 'admin',
      admin: 'admin',
      members: ['admin', 'lead', 'worker'],
      sessions: { admin: 'sess-room-admin', lead: 'sess-room-lead', worker: 'sess-room-worker' },
      seq: 2,
      seen: {},
      log: [
        { seq: 1, who: 'Admin', botId: 'admin', text: 'Lead handle this' },
        { seq: 2, who: 'Worker', botId: 'worker', text: 'Sub-result ready' },
      ],
    }
    const rt = {
      ctx,
      home,
      state: {
        bots: {
          admin: { id: 'admin', name: 'Admin', sessionId: 'sess-admin', main: true },
          lead: { id: 'lead', name: 'Lead', sessionId: 'sess-lead' },
          worker: { id: 'worker', name: 'Worker', sessionId: 'sess-worker' },
        },
        rooms: { 'room-nested': room },
        exchanges: [],
        works: {},
        questions: {},
        views: {},
      },
      roomProgress: new Map(),
      roomInbox: new Map(),
      roomWaiters: new Map(),
      groupOwners: new Map(),
      teamTools: [],
      live: new Map(),
      readOnly: () => undefined,
      warn: () => {},
      load: async () => {},
      save: async () => {},
      botOf: id => rt.state.bots[id],
      roomOf: id => rt.state.rooms[id] ?? (id === 'sess-room-1' ? room : undefined),
      isAdminOf: (r, id) => r.admin === id,
      sessionOfRoom: () => 'sess-room-1',
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async id => ctx.get('agents').get(id),
      ensureCapabilities: async () => {},
      publishFeed: () => {},
    }
    installLedger(rt)
    installCoordDb(rt)
    installGroups(rt)

    // Seed a nested `room_call` parent (`lead`) whose child (`worker`) settled with an unread `result` inbox row.
    const rootCaller = rt.coordDb.createWork({
      workId: 'rw-root-caller',
      botId: 'admin',
      kind: 'room_work',
      roomId: room.id,
      originKind: 'group',
      status: 'waiting',
      sessionId: 'sess-room-admin',
      meta: { kind: 'room_caller' },
    }).work
    const nestedLead = rt.coordDb.createWork({
      workId: 'rw-nested-lead',
      botId: 'lead',
      kind: 'room_work',
      roomId: room.id,
      originKind: 'group',
      status: 'waiting',
      parentWorkId: rootCaller.workId,
      sessionId: 'sess-room-lead',
      meta: { kind: 'room_call', callerBotId: 'admin', parentWorkId: rootCaller.workId },
    }).work
    rt.coordDb.updateApiMeta(nestedLead.workId, {
      done: ['Worker'],
      doneIds: ['worker'],
      results: [{ botId: 'worker', name: 'Worker', seq: 2, worked: true }],
      worked: true,
    })
    const childWorker = rt.coordDb.createWork({
      workId: 'rw-child-worker',
      botId: 'worker',
      kind: 'room_work',
      roomId: room.id,
      originKind: 'group',
      parentWorkId: nestedLead.workId,
      sessionId: 'sess-room-worker',
      meta: { kind: 'room_call', callerBotId: 'lead', parentWorkId: nestedLead.workId },
    }).work
    rt.coordDb.createCall({
      callId: 'c_nested_lead',
      parentWorkId: rootCaller.workId,
      childWorkId: nestedLead.workId,
      callerBotId: 'admin',
      calleeBotId: 'lead',
      roomId: room.id,
    })
    rt.coordDb.createCall({
      callId: 'c_child_worker',
      parentWorkId: nestedLead.workId,
      childWorkId: childWorker.workId,
      callerBotId: 'lead',
      calleeBotId: 'worker',
      roomId: room.id,
    })
    rt.coordDb.settleWork({ workId: childWorker.workId, outcome: 'done', force: true, summary: 'Sub-result ready' })
    rt.coordDb.parkWaiting(nestedLead.workId)

    // Round 1: `lead` is already speaking an unrelated turn; during it, `settleRoomBatches` runs
    // `resumeParentWithUnreadResults`, scheduling a waiting synthesis slot with `pendingResultPosts`
    // and claiming `synthesisWakeSeq`. Then Round 1 is aborted BEFORE the synthesis slot runs!
    const holdLead = Promise.withResolvers()
    const delivered = []
    rt.deliver = async (opts) => {
      delivered.push(opts)
      if (delivered.length === 1) {
        await holdLead.promise
        rt.roomWaiters.get(opts.exchangeId)?.resolve('[PASS]')
        return
      }
      queueMicrotask(() => rt.roomWaiters.get(opts.exchangeId)?.resolve('Lead synthesized sub-result'))
    }
    const relayTool = rt.teamTools.find(t => t.name === 'group_relay')
    rt.roomInbox.set(room.id, [{
      text: '@Lead quick check',
      logged: 2,
    }])
    const round1Promise = relayTool.execute({ roundId: 'round-nested-abort' }, { agent: roomAgent })
    await waitUntil(() => delivered.length === 1)

    // Trigger `resumeParentWithUnreadResults` while Round 1 is live -> adds waiting synthesis slot for `lead`
    await rt.settleRoomBatches(room.id)
    const activeRound = [...rt.roomProgress.values()].find(r => r.roomId === room.id)
    assert.ok(activeRound)
    const waitingSynth = activeRound.slots.find(s => s.id === 'lead' && s.status === 'waiting' && s.workId === nestedLead.workId)
    assert.ok(waitingSynth, 'resumeParentWithUnreadResults scheduled a waiting synthesis slot on the active round')
    assert.ok(Array.isArray(waitingSynth.pendingResultPosts) && waitingSynth.pendingResultPosts.length === 1, 'waiting synthesis slot carries pendingResultPosts recovery payload')

    // Abort Round 1 BEFORE `waitingSynth` can run: `startRound`'s finally MUST release `synthesisWakeSeq`!
    rt.stopRoomRound(room.id)
    holdLead.resolve()
    await round1Promise
    await waitUntil(() => !rt.roomActive(room.id))

    // Rescanning unread results via `settleRoomBatches` MUST NOT be suppressed by a stale `synthesisWakeSeq`!
    // It posts the synthesis wake to `roomAgent`, which feeds Round 2 via `group_relay` and delivers to `lead`!
    await rt.settleRoomBatches(room.id)
    assert.equal(roomAgent.followups.length, 1, 'rescan after aborted round queued a fresh synthesis wake instead of skipping')
    const wakeSource = roomAgent.followups[0].msg.source
    assert.equal(wakeSource.resumeWorkId, nestedLead.workId)
    rt.roomInbox.set(room.id, [{ ...wakeSource, botId: wakeSource.senderSessionId, name: wakeSource.senderName, text: '', logged: 2 }])
    await relayTool.execute({ roundId: 'round-nested-recover' }, { agent: roomAgent })
    await waitUntil(() => delivered.length >= 2 && !rt.roomActive(room.id))
    assert.equal(delivered[1].toId, 'lead')
    assert.equal(delivered[1].resumedUpstream, true)
    await rt.ledger.flush()
    ctx.dispose()
  })

  it('recordPairExchange persists displayLength to pair ledger and surfaces it via exchangesOf', async () => {
    const home = makeHome('pair-exchange-display-length')
    const ctx = makeFakeCtx(new Map())
    const rt = {
      ctx,
      home,
      state: {
        bots: {
          a: { id: 'a', name: 'Chief', sessionId: 'sess-a', main: true },
          b: { id: 'b', name: 'Worker', sessionId: 'sess-b' },
        },
        rooms: {},
        exchanges: [],
        works: {},
      },
      readOnly: () => undefined,
      warn: () => {},
      load: async () => {},
      save: async () => {},
      botOf: id => rt.state.bots[id],
      bots: () => Object.values(rt.state.bots),
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async id => ctx.get('agents').get(id),
    }
    installLedger(rt)
    installDelivery(rt)
    installHandoffs(rt)

    await rt.recordPairExchange({
      id: 'ex-display-len',
      from: 'a',
      to: 'b',
      role: 'request',
      text: 'Preview…',
      sessionId: 'sess-b',
      length: 4144,
      displayLength: 3758,
      files: [{ name: 'Post.txt', path: 'Post.txt' }],
      delivered: true,
    })

    const raw = rt.ledger.records('pair-a-b').find(r => r.id === 'ex-display-len' && r.event === undefined)
    assert.equal(raw?.length, 4144)
    assert.equal(raw?.displayLength, 3758)
    const exchanges = rt.exchangesOf('a', 'b')
    const hit = exchanges.find(e => e.id === 'ex-display-len')
    assert.equal(hit?.length, 4144)
    assert.equal(hit?.displayLength, 3758)
    await rt.ledger.flush()
    ctx.dispose()
  })
})
