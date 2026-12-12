// Regression & real-runtime contract tests for #2947:
// `answer_work` returns ok on waiting work, but target Bot drops to idle without resuming.
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as jsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService from '@deepseek-ai/dsh-tools'
import * as nativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { install as installCoordDb, openCoordinationDb } from '../src/host/coordination-db.js'
import { install as installAdapter } from '../src/host/dsh-adapter.js'
import { install as installDelivery } from '../src/host/delivery.js'
import { install as installHandoffs } from '../src/host/handoffs.js'
import { install as installLedger } from '../src/host/ledger.js'
import { install as installTools } from '../src/host/tools.js'
import { REPLY_KIND, SOURCE_KIND } from '../src/host/constants.js'
import { textOf } from '../src/host/text.js'

const tempDirs = []
const activeEnvs = []

function makeHome(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dsb-2947-${tag}-`))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop()
    try { await env.rt?.ledger?.flush?.() } catch {}
    try { env.rt?.coordDb?.close?.() } catch {}
    try { await env.ctx?.fiber?.dispose?.() } catch {}
    try { await env.ctx?.scope?.dispose?.() } catch {}
    try { env.ctx?.dispose?.() } catch {}
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true, maxRetries: 5 })
  }
})

async function waitUntil(predicate, timeoutMs = 6_000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await new Promise(r => setTimeout(r, intervalMs))
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`)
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
    const hasToolResults = messages.some(m => m.role === 'tool')
    const entry = {
      sessionId: options.sessionId,
      userTexts,
      hasToolResults,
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

async function bootRealRuntime(tag, { bots, llmHandler, warn } = {}) {
  const home = makeHome(tag)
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

  const llmCalls = []
  ctx.llm.registerAdapter(['mock'], new RecordingStreamAdapter(llmCalls, llmHandler))

  const state = {
    bots,
    rooms: {},
    exchanges: [],
    works: {},
    questions: {},
    views: {},
    switching: {},
  }
  const rt = {
    ctx,
    home,
    state,
    live: new Map(),
    teamTools: [],
    chatOwners: new Map(),
    groupOwners: new Map(),
    taskOwners: new Map(),
    pastOwners: new Map(),
    schedulerReconcileIntervalMs: 0,
    schedulerRetryInitialMs: 40,
    schedulerRetryMaxMs: 120,
    botOf: id => state.bots[id],
    bots: () => Object.values(state.bots),
    findBot: name => Object.values(state.bots).find(b => b.name === name || b.id === name),
    isMain: id => state.bots[id]?.role === 'main',
    isBotSession: sid => rt.chatOwners.has(sid),
    chatOf: id => state.bots[id]?.sessionId ?? id,
    roomOf: id => state.rooms[id],
    roomsOf: () => [],
    groupSessionsOf: () => [],
    ensureCapabilities: async () => {},
    shouldSpawnPeerTask: () => false,
    selfOf: (sid) => {
      for (const b of Object.values(state.bots)) {
        if (b.sessionId === sid || b.id === sid) return b.id
      }
      return undefined
    },
    readOnly: () => undefined,
    load: async () => {},
    save: async () => {},
    ensureReady: async () => {},
    touch: () => {},
    warn: warn ?? (() => {}),
    teamFolder: () => home,
    sessionFolder: () => home,
    attachLong: async text => ({ text }),
    runningJobs: () => [],
    hasSubagents: () => false,
    waitsForApproval: () => false,
    resolveLogicalSession: (addr) => {
      if (typeof addr !== 'string') return undefined
      if (addr.startsWith('foreground:')) return rt.chatOf(addr.slice('foreground:'.length))
      if (addr.startsWith('task:')) {
        const w = rt.coordDb?.getWorkByLogicalAddress?.(addr) ?? rt.coordDb?.getWork?.(addr.slice('task:'.length))
        return w?.sessionId ?? (w?.botId ? rt.chatOf(w.botId) : undefined)
      }
      return undefined
    },
    returnAddress: ({ botId, workId }) => {
      if (workId && !workId.startsWith('fg:')) return `task:${workId}`
      return `foreground:${botId}`
    },
  }
  for (const b of Object.values(state.bots)) {
    rt.chatOwners.set(b.sessionId, b.id)
  }

  installCoordDb(rt)
  installLedger(rt)
  installAdapter(rt)
  installDelivery(rt)
  installHandoffs(rt)
  rt.resolveAgent = async (sessionId) => {
    const live = ctx.agents.get(sessionId)
    if (live) return live
    return (await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'mock', model: 'm' } })).agent
  }
  installTools(rt)
  for (const tool of rt.teamTools) {
    ctx.tools.register(tool)
  }

  const openTurn = new Map()
  const lastText = new Map()
  ctx.on('session/event', (session, event) => {
    const sid = session.id
    if (event.type === 'turn/start') {
      openTurn.set(sid, event.data.turn)
      lastText.delete(sid)
      rt.live.set(sid, { turn: event.data.turn, kind: 'direct' })
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sid, turn: event.data.turn })
    } else if (event.type === 'user/message') {
      const src = event.data.source
      const entry = rt.live.get(sid)
      if (entry) {
        if (src?.kind === SOURCE_KIND) {
          entry.info = src
          entry.kind = src.role === 'reply' ? 'reply' : 'request'
        } else if (src?.kind === REPLY_KIND && src.coordDirectContinuation === true) {
          entry.info = src
          entry.userInput = true
        } else if (src?.kind === 'user') {
          entry.kind = 'direct'
          entry.userInput = true
        }
      }
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sid, turn: openTurn.get(sid), source: src })
    } else if (event.type === 'assistant/message') {
      const text = textOf(event.data.message.content).trim()
      if (text !== '') lastText.set(sid, text)
    } else if (event.type === 'turn/end') {
      const text = lastText.get(sid) ?? ''
      openTurn.delete(sid)
      rt.live.delete(sid)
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

  for (const bot of Object.values(state.bots)) {
    const h = await ctx.agents.create({ sessionId: bot.sessionId, agentOptions: { provider: 'mock', model: 'm' } })
    await ctx.sessions.flush(h.agent.session)
  }

  const env = { ctx, rt, home, state, llmCalls }
  activeEnvs.push(env)
  return env
}

function makeFakeAgent(sessionId, { status = 'idle' } = {}) {
  const followups = []
  return {
    id: sessionId,
    status,
    session: { id: sessionId, snapshotEvents: () => [] },
    inbox: { nextStep: [], nextTurn: [], remove: () => false },
    capabilities: { zeroWakeNote: false },
    followup(msg, opts) { followups.push({ msg, opts }) },
    steer(msg, opts) { followups.push({ msg, opts, steer: true }) },
    whenIdle: () => Promise.resolve(),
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
    on() { return () => {} },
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

function makeHostStub(tag, { bots, agentsMap, resolveAgentOverride } = {}) {
  const home = makeHome(tag)
  const ctx = makeFakeCtx(agentsMap)
  const state = { bots, rooms: {}, exchanges: [], works: {}, questions: {}, views: {}, switching: {} }
  const rt = {
    ctx,
    home,
    state,
    live: new Map(),
    teamTools: [],
    chatOwners: new Map(Object.values(bots).map(b => [b.sessionId, b.id])),
    groupOwners: new Map(),
    taskOwners: new Map(),
    pastOwners: new Map(),
    schedulerReconcileIntervalMs: 0,
    schedulerRetryInitialMs: 40,
    schedulerRetryMaxMs: 120,
    botOf: id => state.bots[id],
    bots: () => Object.values(state.bots),
    findBot: name => Object.values(state.bots).find(b => b.name === name || b.id === name),
    isMain: id => state.bots[id]?.role === 'main',
    isBotSession: sid => rt.chatOwners.has(sid),
    chatOf: id => state.bots[id]?.sessionId ?? id,
    roomOf: id => state.rooms[id],
    roomsOf: () => [],
    groupSessionsOf: () => [],
    ensureCapabilities: async () => {},
    shouldSpawnPeerTask: () => false,
    selfOf: sid => Object.values(state.bots).find(b => b.sessionId === sid || b.id === sid)?.id,
    readOnly: () => undefined,
    load: async () => {},
    save: async () => {},
    ensureReady: async () => {},
    touch: () => {},
    warn: () => {},
    teamFolder: () => home,
    sessionFolder: () => home,
    attachLong: async text => ({ text }),
    runningJobs: () => [],
    hasSubagents: () => false,
    waitsForApproval: () => false,
    resolveLogicalSession: (addr) => {
      if (typeof addr !== 'string') return undefined
      if (addr.startsWith('foreground:')) return rt.chatOf(addr.slice('foreground:'.length))
      if (addr.startsWith('task:')) {
        const w = rt.coordDb?.getWorkByLogicalAddress?.(addr) ?? rt.coordDb?.getWork?.(addr.slice('task:'.length))
        return w?.sessionId ?? (w?.botId ? rt.chatOf(w.botId) : undefined)
      }
      return undefined
    },
    returnAddress: ({ botId, workId }) => (workId && !workId.startsWith('fg:') ? `task:${workId}` : `foreground:${botId}`),
    resolveAgent: resolveAgentOverride ?? (async (sid) => {
      const a = agentsMap.get(sid)
      if (!a) {
        const err = new Error(`Session not found: ${sid}`)
        err.code = 'session/not-found'
        throw err
      }
      return a
    }),
  }
  installCoordDb(rt)
  installLedger(rt)
  installAdapter(rt)
  installDelivery(rt)
  installHandoffs(rt)
  installTools(rt)
  const env = { ctx, rt, home, state, agentsMap }
  activeEnvs.push(env)
  return env
}

describe('#2947 answer_work reliable resume and stranded running work recovery', () => {
  it('real-runtime contract: ask_back -> answer_work resumes worker and delivers final result even with stale fallback yield marker', async () => {
    let workerPhase = 0
    let mainPhase = 0
    let injectedStaleFallback = false
    let envRef

    const env = await bootRealRuntime('real-ask-answer', {
      bots: {
        main: { id: 'main', name: 'Chief', role: 'main', sessionId: 'sess-main' },
        worker: { id: 'worker', name: 'Builder', role: 'member', sessionId: 'sess-worker' },
      },
      llmHandler: async function* (options, entry) {
        if (options.sessionId === 'sess-main') {
          const lastUser = entry.userTexts.at(-1) ?? ''
          if (mainPhase === 0) {
            mainPhase = 1
            yield* toolCallStream('tc-del-1', 'delegate_work', { to: 'Builder', goal: 'Ship feature X' })
            return
          }
          if (mainPhase === 1 && entry.hasToolResults) {
            mainPhase = 2
            yield* textStream('Delegated to Builder.')
            return
          }
          if (lastUser.includes('asks before continuing')) {
            if (mainPhase === 2) {
              mainPhase = 3
              // Simulate a stale fallbackYieldedSessions marker left on sess-worker
              // before answer_work wakes Builder's resumed turn.
              if (!injectedStaleFallback) {
                injectedStaleFallback = true
                envRef.rt.yieldToolTurn({ sessionId: 'sess-worker' }, 'stale_prior_yield')
              }
              yield* toolCallStream('tc-ans-1', 'answer_work', { answer: 'Use PostgreSQL.' })
              return
            }
            yield* textStream('[PASS]')
            return
          }
          if (lastUser.includes('FINAL_REPORT_2947')) {
            yield* textStream('Main received FINAL_REPORT_2947.')
            return
          }
          yield* textStream('Main idle.')
          return
        }

        if (options.sessionId === 'sess-worker') {
          const lastUser = entry.userTexts.at(-1) ?? ''
          if (workerPhase === 0) {
            workerPhase = 1
            yield* toolCallStream('tc-ask-1', 'ask_back', { question: 'Which DB should I use?' })
            return
          }
          if (lastUser.includes('Use PostgreSQL.')) {
            // Exercise a multi-step tool call after answer_work so a stale fallback yield
            // marker at step > 1 would have aborted this turn without settling if not cleared.
            if (workerPhase === 1) {
              workerPhase = 2
              yield* toolCallStream('tc-list-1', 'list_bots', {})
              return
            }
            workerPhase = 3
            yield* textStream('FINAL_REPORT_2947: shipped with PostgreSQL.')
            return
          }
          yield* textStream('Unexpected worker turn.')
        }
      },
    })
    envRef = env

    const mainAgent = env.ctx.agents.get('sess-main')
    mainAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'Ask Builder to ship feature X' }], source: { kind: 'user' } }))

    await waitUntil(() => {
      const works = env.rt.coordDb.listWorks({ botId: 'worker', limit: 10 }).filter(w => w.kind !== 'foreground')
      return works.length === 1 && works[0].status === 'done'
    })

    const workerWork = env.rt.coordDb.listWorks({ botId: 'worker', limit: 10 }).find(w => w.kind !== 'foreground')
    assert.equal(workerWork.status, 'done')
    assert.match(workerWork.resultSummary ?? '', /FINAL_REPORT_2947/)

    await waitUntil(() => env.llmCalls.some(c => c.sessionId === 'sess-main' && c.userTexts.some(t => t.includes('FINAL_REPORT_2947'))))
  })

  it('recovers a work stranded in running with an open ask wait when answer_work runs', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerAgent = makeFakeAgent('sess-worker')
    const workerAgentSuperseded = makeFakeAgent('sess-worker-superseded')
    const workerAgentRebound = makeFakeAgent('sess-worker-rebound')
    const workerAgentRecheck = makeFakeAgent('sess-worker-recheck')
    const workerAgentErr = makeFakeAgent('sess-worker-err')
    const agentsMap = new Map([
      ['sess-main', mainAgent],
      ['sess-worker', workerAgent],
      ['sess-worker-superseded', workerAgentSuperseded],
      ['sess-worker-rebound', workerAgentRebound],
      ['sess-worker-recheck', workerAgentRecheck],
      ['sess-worker-err', workerAgentErr],
    ])
    const env = makeHostStub('stranded-running-answer', {
      bots: {
        main: { id: 'main', name: 'Chief', role: 'main', sessionId: 'sess-main' },
        worker: { id: 'worker', name: 'Builder', role: 'member', sessionId: 'sess-worker' },
      },
      agentsMap,
    })

    const fgMain = env.rt.ensureForegroundWorkForBot('main')
    const delegated = env.rt.createCall({
      workId: 'w-2947-stranded',
      parentWorkId: fgMain.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      sessionId: 'sess-worker',
      title: 'Investigate bug',
      initialMessage: { text: 'Investigate bug', payload: { role: 'request', text: 'Investigate bug' } },
    })
    const work = { id: delegated.childWork.workId }

    // Worker claims work (status = 'running', claimed_inbox_seq = 1) and calls ask_back,
    // but suppose turn/end missed so status stayed `running` even though worker session is idle.
    const claim = env.rt.coordDb.claimReady({ workId: work.id })
    assert.ok(claim)
    env.rt.coordDb.beginDeliveryAttempt({ workId: work.id, claimToken: claim.claimToken, throughSeq: claim.claimedInboxSeq, sessionId: 'sess-worker' })
    const asked = env.rt.askBackWork(work.id, 'Need confirmation?')
    assert.equal(asked.status, 'asked')
    assert.equal(env.rt.coordDb.getWork(work.id).status, 'running')

    const answerTool = env.rt.teamTools.find(t => t.name === 'answer_work')
    const reply = await answerTool.execute(
      { work_id: work.id, answer: 'Confirmed, proceed.' },
      { agent: { id: 'sess-main', session: { id: 'sess-main' } } },
    )

    assert.match(reply, /will resume and return the result when done/)
    assert.equal(workerAgent.followups.length, 1, 'answer must be dispatched immediately to worker')
    assert.match(textOf(workerAgent.followups[0].msg.content), /Confirmed, proceed\./)
    assert.equal(env.rt.coordDb.getWork(work.id).status, 'running')
  })

  it('resolveWait directly wakes a running work whose claim_token is already null', () => {
    const dbPath = join(makeHome('null-claim'), 'coordination.sqlite')
    const db = openCoordinationDb({ path: dbPath })
    try {
      const fg = db.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' }).work
      db.createWork({ workId: 'w-null-claim', botId: 'worker', kind: 'task', logicalAddress: 'task:w-null-claim', sessionId: 'sess-worker', status: 'queued' })
      db.createCall({ parentWorkId: fg.workId, childWorkId: 'w-null-claim', callerBotId: 'main', calleeBotId: 'worker', returnAddress: 'foreground:main', initialMessage: { text: 'go' } })
      const claim = db.claimReady({ workId: 'w-null-claim' })
      assert.ok(claim)
      const ask = db.askBack({ askerWorkId: 'w-null-claim', targetWorkId: fg.workId, bodyPreview: 'q?' })
      // Simulate corrupted/cleared claim_token while status stayed `running`.
      const raw = new DatabaseSync(dbPath)
      raw.prepare('UPDATE works SET claim_token = NULL, active_delivery_key = NULL WHERE work_id = ?').run('w-null-claim')
      raw.close()

      const res = db.resolveWait({
        waitId: ask.wait.waitId,
        status: 'resolved',
        inboxMessage: { kind: 'answer', bodyPreview: 'yes', payload: { role: 'answer', text: 'yes' } },
      })
      assert.equal(res.resolved, true)
      assert.equal(res.workWoken, true)
      assert.equal(res.work.status, 'queued')
      assert.equal(db.peekReady({ botId: 'worker' }).some(r => r.workId === 'w-null-claim'), true)
    } finally {
      db.close()
    }
  })

  it('reconcileScheduler recovers stranded running work with unread answer while protecting live turns', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerAgent = makeFakeAgent('sess-worker', { status: 'running' })
    const agentsMap = new Map([['sess-main', mainAgent], ['sess-worker', workerAgent]])
    const env = makeHostStub('reconcile-running-guard', {
      bots: {
        main: { id: 'main', name: 'Chief', role: 'main', sessionId: 'sess-main' },
        worker: { id: 'worker', name: 'Builder', role: 'member', sessionId: 'sess-worker' },
      },
      agentsMap,
    })

    const fgMain = env.rt.ensureForegroundWorkForBot('main')
    const delegated = env.rt.createCall({
      workId: 'w-2947-reconcile',
      parentWorkId: fgMain.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      sessionId: 'sess-worker',
      title: 'Check reconcile',
      initialMessage: { text: 'Check reconcile', payload: { role: 'request', text: 'Check reconcile' } },
    })
    const work = { id: delegated.childWork.workId }
    const claim = env.rt.coordDb.claimReady({ workId: work.id })
    env.rt.coordDb.beginDeliveryAttempt({ workId: work.id, claimToken: claim.claimToken, throughSeq: claim.claimedInboxSeq, sessionId: 'sess-worker' })
    env.rt.askBackWork(work.id, 'Question?')
    env.rt.answerWork(work.id, 'Answer!')
    assert.equal(env.rt.coordDb.getWork(work.id).status, 'running')

    // While worker agent is still running a live turn, reconcileScheduler must NOT touch it.
    const whileLive = env.rt.reconcileScheduler({ reason: 'test_live', kick: false })
    assert.equal(whileLive.swept, 0)
    assert.equal(env.rt.coordDb.getWork(work.id).status, 'running')

    // Once the live turn is gone (session idle, inbox empty), reconcileScheduler heals and wakes it.
    workerAgent.status = 'idle'
    const afterIdle = env.rt.reconcileScheduler({ reason: 'test_idle', kick: false })
    assert.ok(afterIdle.swept >= 1)
    assert.equal(env.rt.coordDb.getWork(work.id).status, 'queued')
    assert.equal(env.rt.coordDb.peekReady({ botId: 'worker' }).some(r => r.workId === work.id), true)
  })

  it('reconcileScheduler requeues a stranded running work with an unread answer when its Session is cold', async () => {
    // The worker's Session is not in the agent registry, so recovery cannot see a live
    // agent and asks the delivery status instead. Its turn already completed; the answer
    // that arrived after it must still wake the work.
    const agentsMap = new Map([['sess-main', makeFakeAgent('sess-main')]])
    const env = makeHostStub('reconcile-cold-session', {
      bots: {
        main: { id: 'main', name: 'Chief', role: 'main', sessionId: 'sess-main' },
        worker: { id: 'worker', name: 'Builder', role: 'member', sessionId: 'sess-worker' },
      },
      agentsMap,
    })
    let statusQueries = 0
    env.ctx.sessionController.deliveryStatus = async () => {
      statusQueries += 1
      return { status: 'completed', consumed: true, toolCalls: 1, interruptedTools: [] }
    }

    const fgMain = env.rt.ensureForegroundWorkForBot('main')
    const delegated = env.rt.createCall({
      workId: 'w-2947-cold',
      parentWorkId: fgMain.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      sessionId: 'sess-worker',
      title: 'Cold session',
      initialMessage: { text: 'Cold session', payload: { role: 'request', text: 'Cold session' } },
    })
    const workId = delegated.childWork.workId
    const claim = env.rt.coordDb.claimReady({ workId })
    env.rt.coordDb.beginDeliveryAttempt({ workId, claimToken: claim.claimToken, throughSeq: claim.claimedInboxSeq, sessionId: 'sess-worker' })
    env.rt.askBackWork(workId, 'Question?')
    env.rt.answerWork(workId, 'Answer!')
    assert.equal(env.rt.coordDb.getWork(workId).status, 'running')

    env.rt.reconcileScheduler({ reason: 'test_cold', kick: false })
    await waitUntil(() => statusQueries > 0 && env.rt.coordDb.getWork(workId).status === 'queued', 2_000)
    assert.equal(env.rt.coordDb.peekReady({ botId: 'worker' }).some(r => r.workId === workId), true)
  })

  it('reconcileScheduler leaves a cold Session\'s still-queued delivery alone even after an answer arrives', async () => {
    const agentsMap = new Map([['sess-main', makeFakeAgent('sess-main')]])
    const env = makeHostStub('reconcile-cold-queued', {
      bots: {
        main: { id: 'main', name: 'Chief', role: 'main', sessionId: 'sess-main' },
        worker: { id: 'worker', name: 'Builder', role: 'member', sessionId: 'sess-worker' },
      },
      agentsMap,
    })
    let statusQueries = 0
    env.ctx.sessionController.deliveryStatus = async () => {
      statusQueries += 1
      return { status: 'queued', consumed: false, toolCalls: 0, interruptedTools: [] }
    }

    const fgMain = env.rt.ensureForegroundWorkForBot('main')
    const delegated = env.rt.createCall({
      workId: 'w-2947-cold-queued',
      parentWorkId: fgMain.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      sessionId: 'sess-worker',
      title: 'Cold parked',
      initialMessage: { text: 'Cold parked', payload: { role: 'request', text: 'Cold parked' } },
    })
    const workId = delegated.childWork.workId
    const claim = env.rt.coordDb.claimReady({ workId })
    env.rt.coordDb.beginDeliveryAttempt({ workId, claimToken: claim.claimToken, throughSeq: claim.claimedInboxSeq, sessionId: 'sess-worker' })
    env.rt.askBackWork(workId, 'Question?')
    env.rt.answerWork(workId, 'Answer!')

    env.rt.reconcileScheduler({ reason: 'test_cold_queued', kick: false })
    await waitUntil(() => statusQueries > 0, 2_000)
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(env.rt.coordDb.getWork(workId).status, 'running')
    assert.ok(env.rt.coordDb.getWork(workId).activeDeliveryKey)
  })

  it('answer_work reports dispatch failure honestly instead of returning ok, and statusOf surfaces queued works instead of idle', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerAgent = makeFakeAgent('sess-worker')
    const agentsMap = new Map([['sess-main', mainAgent], ['sess-worker', workerAgent]])
    const env = makeHostStub('honest-answer-outcome', {
      bots: {
        main: { id: 'main', name: 'Chief', role: 'main', sessionId: 'sess-main' },
        worker: { id: 'worker', name: 'Builder', role: 'member', sessionId: 'sess-worker' },
      },
      agentsMap,
    })

    const fgMain = env.rt.ensureForegroundWorkForBot('main')
    const delegated = env.rt.createCall({
      workId: 'w-2947-fail',
      parentWorkId: fgMain.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      sessionId: 'sess-worker',
      title: 'Fail resume test',
      initialMessage: { text: 'Fail resume test', payload: { role: 'request', text: 'Fail resume test' } },
    })
    const work = { id: delegated.childWork.workId }
    const claim = env.rt.coordDb.claimReady({ workId: work.id })
    env.rt.askBackWork(work.id, 'Need input')
    env.rt.coordDb.yieldWork({ workId: work.id, claimToken: claim.claimToken, expectedRevision: claim.claimedRevision, expectedInboxSeq: claim.claimedInboxSeq })
    assert.equal(env.rt.coordDb.getWork(work.id).status, 'waiting')

    // Remove worker session so dispatch fails with session/not-found.
    agentsMap.delete('sess-worker')
    const answerTool = env.rt.teamTools.find(t => t.name === 'answer_work')
    await assert.rejects(
      () => answerTool.execute(
        { work_id: work.id, answer: 'Go ahead' },
        { agent: { id: 'sess-main', session: { id: 'sess-main' } } },
      ),
      /resuming failed|could not wake/i,
    )
    assert.equal(env.rt.coordDb.getWork(work.id).status, 'failed')

    // Verify statusOf surfaces a queued delegated work instead of reporting `idle`.
    const queuedDelegated = env.rt.createCall({
      workId: 'w-2947-queued',
      parentWorkId: fgMain.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      sessionId: 'sess-worker',
      title: 'Queued task',
      initialMessage: { text: 'Queued task', payload: { role: 'request', text: 'Queued task' } },
    })
    assert.equal(env.rt.coordDb.getWork(queuedDelegated.childWork.workId).status, 'queued')
    assert.match(env.rt.statusOf('worker'), /queued work .*waiting to run/)
  })

  it('review P1 #1: resolveWait never mutates running group-relay room_work with null claim_token', () => {
    const db = openCoordinationDb({ path: join(makeHome('group-null-claim'), 'coordination.sqlite') })
    try {
      const caller = db.createWork({
        workId: 'room-caller',
        botId: 'main',
        kind: 'room_work',
        originKind: 'group',
        roomId: 'r1',
        logicalAddress: 'room:r1:main',
        sessionId: 'sess-r1-main',
        status: 'waiting',
      }).work
      db.createWork({
        workId: 'room-member',
        botId: 'worker',
        kind: 'room_work',
        originKind: 'group',
        roomId: 'r1',
        logicalAddress: 'room:r1:worker',
        sessionId: 'sess-r1-worker',
        status: 'waiting',
      })
      db.recordDirectDeliveryAttempt({ workId: 'room-member', idempotencyKey: 'del-room-1', sessionId: 'sess-r1-worker' })
      const ask = db.askBack({ askerWorkId: 'room-member', targetWorkId: caller.workId, bodyPreview: 'group q?' })
      const res = db.resolveWait({
        waitId: ask.wait.waitId,
        status: 'resolved',
        inboxMessage: { kind: 'answer', bodyPreview: 'group a', payload: { role: 'answer', text: 'group a' } },
      })
      assert.equal(res.resolved, true)
      assert.equal(res.workWoken, false)
      assert.equal(res.work.status, 'running')
      assert.equal(res.work.activeDeliveryKey, 'del-room-1')
    } finally {
      db.close()
    }
  })

  it('review P1 #2: recoverStrandedRunningWork protects live old-part claims and in-flight direct continuations', async () => {
    const oldWorkerAgent = makeFakeAgent('sess-worker-old', { status: 'running' })
    const newWorkerAgent = makeFakeAgent('sess-worker-new', { status: 'idle' })
    const mainAgent = makeFakeAgent('sess-main', { status: 'idle' })
    const agentsMap = new Map([
      ['sess-main', mainAgent],
      ['sess-worker-old', oldWorkerAgent],
      ['sess-worker-new', newWorkerAgent],
    ])
    const env = makeHostStub('protect-old-part-and-direct', {
      bots: {
        main: { id: 'main', name: 'Chief', role: 'main', sessionId: 'sess-main' },
        worker: { id: 'worker', name: 'Builder', role: 'member', sessionId: 'sess-worker-old' },
      },
      agentsMap,
    })

    const fgMain = env.rt.ensureForegroundWorkForBot('main')
    const delegated = env.rt.createCall({
      workId: 'w-part-switch',
      parentWorkId: fgMain.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      sessionId: 'sess-worker-old',
      title: 'Part switch task',
      initialMessage: { text: 'Part switch task', payload: { role: 'request', text: 'Part switch task' } },
    })
    await env.rt.kickScheduler({ workId: delegated.childWork.workId })
    assert.equal(env.rt.hasActiveWorkClaim(delegated.childWork.workId), true)

    // Switch worker's session to a new idle part while old part's turn is STILL running.
    env.state.bots.worker.sessionId = 'sess-worker-new'
    env.rt.coordDb.rebindSession(delegated.childWork.workId, 'sess-worker-new')
    env.rt.askBackWork(delegated.childWork.workId, 'Still running on old part?')
    env.rt.answerWork(delegated.childWork.workId, 'Wait for old part')

    const rec = env.rt.recoverStrandedRunningWork(delegated.childWork.workId, { reason: 'test_part_switch' })
    assert.equal(rec.requeued, false)
    assert.equal(rec.reason, 'session_active')
    assert.equal(env.rt.coordDb.getWork(delegated.childWork.workId).status, 'running')

    // Now test in-flight sendDirectContinuation paused inside ensureCapabilities.
    oldWorkerAgent.status = 'idle'
    const capGate = Promise.withResolvers()
    env.rt.ensureCapabilities = () => capGate.promise
    const cardDelegated = env.rt.createCall({
      workId: 'w-direct-cont',
      parentWorkId: fgMain.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      sessionId: 'sess-worker-new',
      title: 'Card task',
      initialMessage: { text: 'Card task', payload: { role: 'request', text: 'Card task' } },
    })
    const cardClaim = env.rt.coordDb.claimReady({ workId: cardDelegated.childWork.workId })
    env.rt.coordDb.yieldWork({
      workId: cardDelegated.childWork.workId,
      claimToken: cardClaim.claimToken,
      expectedRevision: cardClaim.claimedRevision,
      expectedInboxSeq: cardClaim.claimedInboxSeq,
      nextStatus: 'waiting',
    })
    env.rt.coordDb.receiveMessage({
      workId: cardDelegated.childWork.workId,
      kind: 'answer',
      bodyPreview: 'later answer',
      payload: { role: 'answer', text: 'later answer' },
      wake: false,
    })

    const sendPromise = env.rt.sendDirectContinuation({
      sessionId: 'sess-worker-new',
      workId: cardDelegated.childWork.workId,
      content: [{ type: 'text', text: 'Card reply' }],
      source: { kind: REPLY_KIND },
    })
    await Promise.resolve()
    const whileDispatching = env.rt.recoverStrandedRunningWork(cardDelegated.childWork.workId, { reason: 'test_direct' })
    assert.equal(whileDispatching.requeued, false)
    assert.equal(whileDispatching.reason, 'in_flight')
    capGate.resolve()
    await sendPromise
  })

  it('review P1 #3: recoverStrandedRunningWorkAsync recovers claimed-but-unconsumed aborted delivery via D2', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerAgent = makeFakeAgent('sess-worker')
    const agentsMap = new Map([['sess-main', mainAgent], ['sess-worker', workerAgent]])
    const env = makeHostStub('d2-aborted-unconsumed', {
      bots: {
        main: { id: 'main', name: 'Chief', role: 'main', sessionId: 'sess-main' },
        worker: { id: 'worker', name: 'Builder', role: 'member', sessionId: 'sess-worker' },
      },
      agentsMap,
    })

    const fgMain = env.rt.ensureForegroundWorkForBot('main')
    const delegated = env.rt.createCall({
      workId: 'w-d2-aborted',
      parentWorkId: fgMain.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      sessionId: 'sess-worker',
      title: 'D2 aborted answer',
      initialMessage: { text: 'D2 aborted answer', payload: { role: 'request', text: 'D2 aborted answer' } },
    })
    // Dispatch the request so activeClaims holds the live claim on sess-worker (seq 1 claimed, unread).
    await env.rt.kickScheduler({ workId: delegated.childWork.workId })
    assert.equal(env.rt.hasActiveWorkClaim(delegated.childWork.workId), true)
    const activeKey = env.rt.coordDb.getWork(delegated.childWork.workId).activeDeliveryKey
    assert.ok(activeKey)

    // Stub native D2 deliveryStatus with the real `(req, signal)` object signature
    // and assert it hits the `aborted / consumed: false` branch (not `not_found`).
    const seenRequests = []
    env.ctx.sessionController.deliveryStatus = async (req) => {
      seenRequests.push(req)
      if (req?.sessionId === 'sess-worker' && req?.idempotencyKey === activeKey) {
        return { status: 'aborted', consumed: false }
      }
      throw new Error(`Unexpected deliveryStatus query: ${JSON.stringify(req)}`)
    }

    const res = await env.rt.recoverStrandedRunningWorkAsync(delegated.childWork.workId, { reason: 'test_d2_recover' })
    assert.equal(seenRequests.length, 1)
    assert.equal(seenRequests[0].sessionId, 'sess-worker')
    assert.equal(seenRequests[0].idempotencyKey, activeKey)
    assert.equal(res.requeued, true)
    assert.equal(env.rt.coordDb.getWork(delegated.childWork.workId).status, 'queued')
    assert.equal(env.rt.hasActiveWorkClaim(delegated.childWork.workId), false)
    assert.equal(env.rt.coordDb.peekReady({ botId: 'worker' }).some(r => r.workId === delegated.childWork.workId), true)
  })

  it('review R2 P1 #1: DSH 0.2.2-rc.5 event-log fallback recovers claimed-but-unconsumed aborted delivery on both answer_work and reconcileScheduler', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerEvents = []
    const workerAgent = makeFakeAgent('sess-worker')
    workerAgent.session = {
      id: 'sess-worker',
      snapshotEvents: () => workerEvents.map((event, idx) => ({ seq: idx + 1, ...event })),
    }
    const agentsMap = new Map([['sess-main', mainAgent], ['sess-worker', workerAgent]])
    const env = makeHostStub('rc5-fallback-aborted', {
      bots: {
        main: { id: 'main', name: 'Chief', role: 'main', sessionId: 'sess-main' },
        worker: { id: 'worker', name: 'Builder', role: 'member', sessionId: 'sess-worker' },
      },
      agentsMap,
    })
    // Confirm native D2 APIs are absent (DSH 0.2.2-rc.5 environment).
    assert.equal(env.ctx.sessionController.deliveryStatus, undefined)

    const fgMain = env.rt.ensureForegroundWorkForBot('main')
    const delegated = env.rt.createCall({
      workId: 'w-rc5-aborted',
      parentWorkId: fgMain.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      sessionId: 'sess-worker',
      title: 'RC5 aborted answer',
      initialMessage: { text: 'RC5 aborted answer', payload: { role: 'request', text: 'RC5 aborted answer' } },
    })
    await env.rt.kickScheduler({ workId: delegated.childWork.workId })
    const activeKey = env.rt.coordDb.getWork(delegated.childWork.workId).activeDeliveryKey
    assert.ok(activeKey)

    // Record DSH 0.2.2-rc.5 inbox splice: message queued then cancelled before consumption.
    const splicedMsg = { id: 'msg-rc5-1', source: { kind: 'bot', idempotencyKey: activeKey } }
    workerEvents.push(
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [splicedMsg] } },
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'cancelled' } },
    )

    // First verify periodic reconcileScheduler triggers async fallback recovery and re-dispatches.
    const beforeCalls = workerAgent.followups.length
    env.rt.reconcileScheduler({ reason: 'test_periodic_rc5', kick: true })
    await waitUntil(() => workerAgent.followups.length === beforeCalls + 1, 2000)
    const secondKey = env.rt.coordDb.getWork(delegated.childWork.workId).activeDeliveryKey
    assert.ok(secondKey && secondKey !== activeKey)

    // Now simulate the second delivery also aborting before consumption, and verify direct recoverStrandedRunningWorkAsync.
    const splicedMsg2 = { id: 'msg-rc5-2', source: { kind: 'bot', idempotencyKey: secondKey } }
    workerEvents.push(
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [splicedMsg2] } },
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } },
    )
    const directRes = await env.rt.recoverStrandedRunningWorkAsync(delegated.childWork.workId, { reason: 'test_direct_rc5' })
    assert.equal(directRes.requeued, true)
    assert.equal(env.rt.coordDb.getWork(delegated.childWork.workId).status, 'queued')
    assert.equal(env.rt.hasActiveWorkClaim(delegated.childWork.workId), false)
  })

  it('review R2 P1 #2: adoptActiveDelivery holds dispatch guard during session hydration and aborts if claim changes concurrently', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerAgent = makeFakeAgent('sess-worker')
    const workerAgentSuperseded = makeFakeAgent('sess-worker-superseded')
    const workerAgentRebound = makeFakeAgent('sess-worker-rebound')
    const workerAgentRecheck = makeFakeAgent('sess-worker-recheck')
    const workerAgentErr = makeFakeAgent('sess-worker-err')
    const agentsMap = new Map([
      ['sess-main', mainAgent],
      ['sess-worker', workerAgent],
      ['sess-worker-superseded', workerAgentSuperseded],
      ['sess-worker-rebound', workerAgentRebound],
      ['sess-worker-recheck', workerAgentRecheck],
      ['sess-worker-err', workerAgentErr],
    ])
    const env = makeHostStub('adopt-race', {
      bots: {
        main: { id: 'main', name: 'Chief', role: 'main', sessionId: 'sess-main' },
        worker: { id: 'worker', name: 'Builder', role: 'member', sessionId: 'sess-worker' },
      },
      agentsMap,
    })

    const fgMain = env.rt.ensureForegroundWorkForBot('main')
    const delegated = env.rt.createCall({
      workId: 'w-adopt-race',
      parentWorkId: fgMain.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      sessionId: 'sess-worker',
      title: 'Adopt race',
      initialMessage: { text: 'Original prompt', payload: { role: 'request', text: 'Original prompt' } },
    })
    const claimed = env.rt.coordDb.claimReady({ workId: delegated.childWork.workId })
    env.rt.coordDb.beginDeliveryAttempt({
      workId: delegated.childWork.workId,
      claimToken: claimed.claimToken,
      throughSeq: claimed.claimedInboxSeq,
      idempotencyKey: 'dk-adopt-orig',
      sessionId: 'sess-worker',
    })
    // Park the original delivery in the worker's DSH inbox (simulating restart hydration).
    workerAgent.inbox.nextTurn.push({
      id: 'parked-orig',
      content: [{ type: 'text', text: 'Original prompt' }],
      source: { kind: 'bot', idempotencyKey: 'dk-adopt-orig', coordWorkId: delegated.childWork.workId },
    })
    const workSnap = env.rt.coordDb.getWork(delegated.childWork.workId)

    // Pause adoptActiveDelivery inside ensureCapabilities, then invoke answer_work concurrently.
    const capGate = Promise.withResolvers()
    const origEnsure = env.rt.ensureCapabilities
    env.rt.ensureCapabilities = async (sid) => {
      if (sid === 'sess-worker') await capGate.promise
      return origEnsure?.(sid)
    }
    const adoptPromise = env.rt.adoptActiveDelivery(workSnap, 'sess-worker', { status: 'queued' })
    await Promise.resolve()

    // Enqueue an answer_work reply while adoptActiveDelivery is hydrating sess-worker.
    env.rt.coordDb.receiveMessage({
      workId: delegated.childWork.workId,
      kind: 'answer',
      senderAddress: 'foreground:main',
      senderBotId: 'main',
      dedupKey: 'ans-during-adopt',
      bodyPreview: 'Late answer',
      payload: { role: 'answer', text: 'Late answer' },
    })
    const midRecover = env.rt.recoverStrandedRunningWork(delegated.childWork.workId, { reason: 'concurrent_answer' })
    assert.equal(midRecover.requeued, false)
    assert.equal(midRecover.reason, 'in_flight')
    assert.equal(env.rt.coordDb.getWork(delegated.childWork.workId).claimToken, claimed.claimToken)

    capGate.resolve()
    const adopted = await adoptPromise
    assert.equal(adopted.adopted, true)
    assert.equal(adopted.woken, true)
    // Original delivery was woken exactly once (no duplicate dispatch of Original prompt).
    assert.equal(workerAgent.followups.length, 1)
    // Second scenario: claim is superseded externally while adoptActiveDelivery awaits resolveAgent.
    const delegated2 = env.rt.createCall({
      workId: 'w-adopt-superseded',
      parentWorkId: fgMain.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      sessionId: 'sess-worker-superseded',
      title: 'Adopt superseded',
      initialMessage: { text: 'Stale prompt', payload: { role: 'request', text: 'Stale prompt' } },
    })
    const claimed2 = env.rt.coordDb.claimReady({ workId: delegated2.childWork.workId })
    env.rt.coordDb.beginDeliveryAttempt({
      workId: delegated2.childWork.workId,
      claimToken: claimed2.claimToken,
      throughSeq: claimed2.claimedInboxSeq,
      idempotencyKey: 'dk-adopt-stale',
      sessionId: 'sess-worker-superseded',
    })
    workerAgentSuperseded.inbox.nextTurn.push({
      id: 'parked-stale',
      content: [{ type: 'text', text: 'Stale prompt' }],
      source: { kind: 'bot', idempotencyKey: 'dk-adopt-stale', coordWorkId: delegated2.childWork.workId },
    })
    const workSnap2 = env.rt.coordDb.getWork(delegated2.childWork.workId)
    const capGate2 = Promise.withResolvers()
    env.rt.ensureCapabilities = async (sid) => {
      if (sid === 'sess-worker-superseded') await capGate2.promise
      return origEnsure?.(sid)
    }
    const adoptPromise2 = env.rt.adoptActiveDelivery(workSnap2, 'sess-worker-superseded', { status: 'queued' })
    await Promise.resolve()
    // External stop/cancellation changes DB status while hydration is suspended.
    env.rt.coordDb.stopWork(delegated2.childWork.workId, { reason: 'cancelled_mid_adopt', notifyParents: false })
    capGate2.resolve()
    const adopted2 = await adoptPromise2
    assert.equal(adopted2.adopted, false)
    assert.equal(adopted2.woken, false)
    assert.equal(adopted2.reconciled?.action, 'stale_snapshot')
    assert.equal(workerAgent.followups.length, 1, 'superseded parked delivery must never be sent')
    // Third scenario (R3 P1 #2): part switch rebinds work to a new session while adoptActiveDelivery awaits hydration.
    const delegated3 = env.rt.createCall({
      workId: 'w-adopt-rebound',
      parentWorkId: fgMain.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      sessionId: 'sess-worker-rebound',
      title: 'Adopt rebound',
      initialMessage: { text: 'Old part prompt', payload: { role: 'request', text: 'Old part prompt' } },
    })
    const claimed3 = env.rt.coordDb.claimReady({ workId: delegated3.childWork.workId })
    env.rt.coordDb.beginDeliveryAttempt({
      workId: delegated3.childWork.workId,
      claimToken: claimed3.claimToken,
      throughSeq: claimed3.claimedInboxSeq,
      idempotencyKey: 'dk-adopt-old-part',
      sessionId: 'sess-worker-rebound',
    })
    workerAgentRebound.inbox.nextTurn.push({
      id: 'parked-old-part',
      content: [{ type: 'text', text: 'Old part prompt' }],
      source: { kind: 'bot', idempotencyKey: 'dk-adopt-old-part', coordWorkId: delegated3.childWork.workId },
    })
    const workSnap3 = env.rt.coordDb.getWork(delegated3.childWork.workId)
    const capGate3 = Promise.withResolvers()
    env.rt.ensureCapabilities = async (sid) => {
      if (sid === 'sess-worker-rebound') await capGate3.promise
      return origEnsure?.(sid)
    }
    const adoptPromise3 = env.rt.adoptActiveDelivery(workSnap3, 'sess-worker-rebound', { status: 'queued' })
    await Promise.resolve()
    // Rebind work to the new part session while hydration of the old session is in flight.
    env.rt.coordDb.rebindSession(delegated3.childWork.workId, 'sess-worker-part2')
    capGate3.resolve()
    const adopted3 = await adoptPromise3
    assert.equal(adopted3.adopted, false)
    assert.equal(adopted3.woken, false)
    assert.equal(adopted3.reconciled?.action, 'stale_snapshot')
    assert.equal(workerAgent.followups.length, 1, 'old session must never be woken after session rebind')

    // Fourth scenario (R4 P1 #2): parked message already left old inbox, and old session log shows completed,
    // while work was rebound to a new part session -> recheck must return stale_snapshot and NEVER settle done.
    const delegated4 = env.rt.createCall({
      workId: 'w-adopt-recheck-rebound',
      parentWorkId: fgMain.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      sessionId: 'sess-worker-recheck',
      title: 'Adopt recheck rebound',
      initialMessage: { text: 'Old part recheck prompt', payload: { role: 'request', text: 'Old part recheck prompt' } },
    })
    const claimed4 = env.rt.coordDb.claimReady({ workId: delegated4.childWork.workId })
    env.rt.coordDb.beginDeliveryAttempt({
      workId: delegated4.childWork.workId,
      claimToken: claimed4.claimToken,
      throughSeq: claimed4.claimedInboxSeq,
      idempotencyKey: 'dk-adopt-recheck-old',
      sessionId: 'sess-worker-recheck',
    })
    const origSnapEvents = workerAgentRecheck.session.snapshotEvents
    workerAgentRecheck.session.snapshotEvents = () => [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: { content: [{ type: 'text', text: 'Old part recheck prompt' }], source: { idempotencyKey: 'dk-adopt-recheck-old' } } },
      { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Old part done' }] } } },
      { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const workSnap4 = env.rt.coordDb.getWork(delegated4.childWork.workId)
    const capGate4 = Promise.withResolvers()
    env.rt.ensureCapabilities = async (sid) => {
      if (sid === 'sess-worker-recheck') await capGate4.promise
      return origEnsure?.(sid)
    }
    try {
      const adoptPromise4 = env.rt.adoptActiveDelivery(workSnap4, 'sess-worker-recheck', { status: 'queued' })
      await Promise.resolve()
      env.rt.coordDb.rebindSession(delegated4.childWork.workId, 'sess-worker-part2')
      capGate4.resolve()
      const adopted4 = await adoptPromise4
      assert.equal(adopted4.adopted, false)
      assert.equal(adopted4.woken, false)
      assert.equal(adopted4.reconciled?.action, 'stale_snapshot')
      assert.equal(env.rt.coordDb.getWork(delegated4.childWork.workId).status, 'running')
      assert.equal(env.rt.coordDb.getWork(delegated4.childWork.workId).sessionId, 'sess-worker-part2')
    } finally {
      workerAgentRecheck.session.snapshotEvents = origSnapEvents
    }

    // Fifth scenario (R5 P1): catch branch errors (session/not-found or EIO) after session rebind
    // must NEVER fail or pause the rebound work on the new part.
    for (const [tag, errFactory] of [
      ['not-found', () => Object.assign(new Error('old part archived'), { code: 'session/not-found' })],
      ['eio', () => Object.assign(new Error('transient EIO'), { code: 'EIO' })],
    ]) {
      const delErr = env.rt.createCall({
        workId: `w-adopt-err-rebound-${tag}`,
        parentWorkId: fgMain.workId,
        callerBotId: 'main',
        calleeBotId: 'worker',
        sessionId: 'sess-worker-err',
        title: `Adopt err rebound ${tag}`,
        initialMessage: { text: `Err rebound ${tag}`, payload: { role: 'request', text: `Err rebound ${tag}` } },
      })
      const clmErr = env.rt.coordDb.claimReady({ workId: delErr.childWork.workId })
      env.rt.coordDb.beginDeliveryAttempt({
        workId: delErr.childWork.workId,
        claimToken: clmErr.claimToken,
        throughSeq: clmErr.claimedInboxSeq,
        idempotencyKey: `dk-adopt-err-${tag}`,
        sessionId: 'sess-worker-err',
      })
      const snapErr = env.rt.coordDb.getWork(delErr.childWork.workId)
      const errGate = Promise.withResolvers()
      env.rt.ensureCapabilities = async (sid) => {
        if (sid === 'sess-worker-err') {
          await errGate.promise
          throw errFactory()
        }
        return origEnsure?.(sid)
      }
      const errAdoptP = env.rt.adoptActiveDelivery(snapErr, 'sess-worker-err', { status: 'queued' })
      await Promise.resolve()
      env.rt.coordDb.rebindSession(delErr.childWork.workId, 'sess-worker-part2')
      errGate.resolve()
      const errRes = await errAdoptP
      assert.equal(errRes.adopted, false)
      assert.equal(env.rt.coordDb.getWork(delErr.childWork.workId).status, 'running', `${tag} error on old session must not fail/pause rebound work`)
      assert.equal(env.rt.coordDb.getWork(delErr.childWork.workId).sessionId, 'sess-worker-part2')
    }
    env.rt.ensureCapabilities = origEnsure
  })

  it('review R3 P1 #1: page-only fallback passes AbortSignal and refuses to requeue when 20-page history is truncated', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerAgent = makeFakeAgent('sess-worker')
    // Remove snapshotEvents so queryDeliveryStatus must use sessionController.page fallback (cold session / rc.5).
    workerAgent.session = { id: 'sess-worker' }
    const agentsMap = new Map([['sess-main', mainAgent], ['sess-worker', workerAgent]])
    const env = makeHostStub('page-only-fallback', {
      bots: {
        main: { id: 'main', name: 'Chief', role: 'main', sessionId: 'sess-main' },
        worker: { id: 'worker', name: 'Builder', role: 'member', sessionId: 'sess-worker' },
      },
      agentsMap,
    })

    const fgMain = env.rt.ensureForegroundWorkForBot('main')
    const delegated = env.rt.createCall({
      workId: 'w-page-abort',
      parentWorkId: fgMain.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      sessionId: 'sess-worker',
      title: 'Page fallback aborted',
      initialMessage: { text: 'Page fallback aborted', payload: { role: 'request', text: 'Page fallback aborted' } },
    })
    await env.rt.kickScheduler({ workId: delegated.childWork.workId })
    const key1 = env.rt.coordDb.getWork(delegated.childWork.workId).activeDeliveryKey
    assert.ok(key1)

    // Case 1: strict DSH rc.5 page() requiring an AbortSignal returns aborted / consumed: false.
    let signalCount = 0
    env.ctx.sessionController.page = async (_req, signal) => {
      assert.ok(signal instanceof AbortSignal, 'page() must receive a real AbortSignal')
      signalCount += 1
      const msg = { id: 'm-page-1', source: { kind: 'bot', idempotencyKey: key1 } }
      return {
        records: [
          { event: { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [msg] } } },
          { event: { seq: 2, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'cancelled' } } },
        ],
        hasMore: false,
      }
    }
    const res1 = await env.rt.recoverStrandedRunningWorkAsync(delegated.childWork.workId, { reason: 'test_page_abort' })
    assert.equal(signalCount, 1)
    assert.equal(res1.requeued, true)

    // Case 2: re-dispatch, then simulate >20 pages of newer events where delivery is older than page 20.
    await env.rt.kickScheduler({ workId: delegated.childWork.workId })
    const key2 = env.rt.coordDb.getWork(delegated.childWork.workId).activeDeliveryKey
    assert.ok(key2 && key2 !== key1)
    let pageCalls = 0
    env.ctx.sessionController.page = async ({ beforeSeq }, signal) => {
      assert.ok(signal instanceof AbortSignal, 'page() must receive a real AbortSignal')
      pageCalls += 1
      const top = beforeSeq !== undefined ? beforeSeq - 1 : 5000
      return {
        records: [{ event: { seq: top, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `older-${top}` }] } } } }],
        hasMore: true,
      }
    }
    const res2 = await env.rt.recoverStrandedRunningWorkAsync(delegated.childWork.workId, { reason: 'test_page_truncated' })
    assert.equal(pageCalls, 20)
    assert.equal(res2.requeued, false)
    assert.equal(res2.reason, 'delivery_history_truncated')
    assert.equal(env.rt.coordDb.getWork(delegated.childWork.workId).status, 'running')
    assert.equal(env.rt.hasActiveWorkClaim(delegated.childWork.workId), true)

    // Case 3 (R4 P1 #1): startup recovery reconcileDeliveryStatus also fails closed to needs_verification
    // on truncated page history instead of requeuing with a fresh key and duplicating delivery.
    const queriedStatus = await env.rt.queryDeliveryStatus('sess-worker', { idempotencyKey: key2 })
    assert.equal(queriedStatus.status, 'not_found')
    assert.equal(queriedStatus.truncated, true)
    const reconciled = env.rt.coordDb.reconcileDeliveryStatus({
      workId: delegated.childWork.workId,
      deliveryStatus: queriedStatus,
      autoSettle: true,
      expectedClaimToken: env.rt.coordDb.getWork(delegated.childWork.workId).claimToken,
      expectedDeliveryKey: key2,
    })
    assert.equal(reconciled.action, 'needs_verification')
    assert.equal(env.rt.coordDb.getWork(delegated.childWork.workId).status, 'needs_verification')
    assert.equal(env.rt.coordDb.getWork(delegated.childWork.workId).pauseReason, 'delivery_history_truncated')
    assert.equal(env.rt.coordDb.peekReady({ botId: 'worker' }).some(r => r.workId === delegated.childWork.workId), false)
  })

  it('review P1 #4 & P2: cross-session answer_work preserves parent failure notice, and transient EIO reports queued retry instead of throwing', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerAgent = makeFakeAgent('sess-worker')
    const agentsMap = new Map([['sess-main', mainAgent], ['sess-worker', workerAgent]])
    let resolveErr = null
    const env = makeHostStub('cross-session-and-eio', {
      bots: {
        main: { id: 'main', name: 'Chief', role: 'main', sessionId: 'sess-main' },
        worker: { id: 'worker', name: 'Builder', role: 'member', sessionId: 'sess-worker' },
      },
      agentsMap,
      resolveAgentOverride: async (sid) => {
        if (sid === 'sess-worker' && resolveErr) throw resolveErr
        const a = agentsMap.get(sid)
        if (!a) {
          const err = new Error(`Session not found: ${sid}`)
          err.code = 'session/not-found'
          throw err
        }
        return a
      },
    })

    // Parent task work on main (distinct from fg:main foreground turn that calls answer_work).
    const fgMain = env.rt.ensureForegroundWorkForBot('main')
    const parentTask = env.rt.createCall({
      workId: 'w-parent-task',
      parentWorkId: fgMain.workId,
      callerBotId: 'main',
      calleeBotId: 'main',
      sessionId: 'sess-main',
      title: 'Parent task',
      initialMessage: { text: 'Parent task', payload: { role: 'request', text: 'Parent task' } },
    }).childWork
    const parentClaim = env.rt.coordDb.claimReady({ workId: parentTask.workId })
    const child = env.rt.createCall({
      workId: 'w-child-fail-notify',
      parentWorkId: parentTask.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      sessionId: 'sess-worker',
      title: 'Child task',
      initialMessage: { text: 'Child task', payload: { role: 'request', text: 'Child task' } },
    }).childWork
    env.rt.coordDb.yieldWork({
      workId: parentTask.workId,
      claimToken: parentClaim.claimToken,
      expectedRevision: parentClaim.claimedRevision,
      expectedInboxSeq: parentClaim.claimedInboxSeq,
      nextStatus: 'waiting',
    })
    const childClaim = env.rt.coordDb.claimReady({ workId: child.workId })
    env.rt.askBackWork(child.workId, 'Need clarification')
    env.rt.coordDb.yieldWork({
      workId: child.workId,
      claimToken: childClaim.claimToken,
      expectedRevision: childClaim.claimedRevision,
      expectedInboxSeq: childClaim.claimedInboxSeq,
    })

    // Hard not-found error on worker when answering from main's chat must STILL notify parentTask!
    resolveErr = Object.assign(new Error('Session not found: sess-worker'), { code: 'session/not-found' })
    const answerTool = env.rt.teamTools.find(t => t.name === 'answer_work')
    await assert.rejects(
      () => answerTool.execute(
        { work_id: child.workId, answer: 'Proceed' },
        { agent: { id: 'sess-main', session: { id: 'sess-main' } } },
      ),
      /resuming failed/i,
    )
    const parentUnread = env.rt.coordDb.listInbox(parentTask.workId, { unreadOnly: true, includeNotes: false })
    assert.equal(parentUnread.some(m => m.kind === 'result'), true, 'original parent task must still receive unread failure result')
    assert.ok(['queued', 'running'].includes(env.rt.coordDb.getWork(parentTask.workId).status), 'original parent task must wake after child failure')
    assert.equal(mainAgent.followups.some(f => textOf(f.msg.content).includes('Session not found')), true, 'parent task failure notice must be dispatched to parent')

    // Finish parentTask before exercising the next standalone child dispatch.
    env.rt.coordDb.stopWork(parentTask.workId, { reason: 'done', notifyParents: false })

    // P2: transient EIO reconciles work to queued -> answer_work returns honest queued retry notice (not a tool error).
    const child2 = env.rt.createCall({
      workId: 'w-child-eio-retry',
      parentWorkId: fgMain.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      sessionId: 'sess-worker',
      title: 'Child EIO',
      initialMessage: { text: 'Child EIO', payload: { role: 'request', text: 'Child EIO' } },
    }).childWork
    const c2Claim = env.rt.coordDb.claimReady({ workId: child2.workId })
    env.rt.askBackWork(child2.workId, 'Need input 2')
    env.rt.coordDb.yieldWork({
      workId: child2.workId,
      claimToken: c2Claim.claimToken,
      expectedRevision: c2Claim.claimedRevision,
      expectedInboxSeq: c2Claim.claimedInboxSeq,
    })
    env.ctx.sessionController.deliveryStatus = async () => ({ status: 'not_found', consumed: false })
    resolveErr = Object.assign(new Error('EIO: transient busy'), { code: 'EIO' })
    const eioReply = await answerTool.execute(
      { work_id: child2.workId, answer: 'Use v2' },
      { agent: { id: 'sess-main', session: { id: 'sess-main' } } },
    )
    assert.match(eioReply, /queued and will retry automatically/i)
    assert.equal(env.rt.coordDb.getWork(child2.workId).status, 'queued')
  })
})
