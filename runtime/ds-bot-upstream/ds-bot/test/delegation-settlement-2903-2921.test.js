// Regression & real-runtime contract tests for:
// - #2903: v0.4.5 delegate_work completion settlement & parent wakeup (Main->Member & Member->Main)
// - #2921: timely flush of completed/failed reports under 429/paused siblings and queued parents
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
import { install as installResume } from '../src/host/resume.js'
import { install as installTools } from '../src/host/tools.js'
import { install as installTurns } from '../src/host/turns.js'
import { install as installChannel } from '../src/host/channel.js'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { REPLY_KIND, SOURCE_KIND } from '../src/host/constants.js'
import { textOf } from '../src/host/text.js'

const tempDirs = []
const activeEnvs = []

function makeHome(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dsb-2903-2921-${tag}-`))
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

async function* heldTextStream(hold, text) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  await hold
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
    listeners: new Map(),
    on(event, fn) {
      const list = this.listeners.get(event) ?? []
      list.push(fn)
      this.listeners.set(event, list)
      return () => {
        const current = this.listeners.get(event) ?? []
        const at = current.indexOf(fn)
        if (at !== -1) current.splice(at, 1)
      }
    },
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
    groupOwners: new Map(),
    taskOwners: new Map(),
    chatOwners: new Map(Object.values(bots).map(bot => [bot.sessionId, bot.id])),
    readOnly: () => undefined,
    warn: warn ?? (() => {}),
    load: async () => {},
    save: async () => {},
    botOf: id => state.bots[id],
    bots: () => Object.values(state.bots),
    findBot: name => Object.values(state.bots).find(b => b.name === name || b.id === name),
    roomOf: () => undefined,
    groupSessionsOf: () => [],
    isBotSession: sid => Object.values(state.bots).some(b => b.sessionId === sid || b.parts?.includes(sid)),
    selfOf: sid => Object.values(state.bots).find(b => b.sessionId === sid || b.parts?.includes(sid))?.id,
    isMain: id => state.bots[id]?.main === true,
    chatOf: id => state.bots[id]?.sessionId,
    attachLong: async text => ({ text, files: [] }),
    shouldSpawnPeerTask: () => false,
    ensureCapabilities: async () => {},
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
  installTools(rt)

  for (const tool of rt.teamTools) {
    ctx.tools.register(tool)
  }

  // Forward real DSH session lifecycle events to `rt.live` and `rt.notifyTurnLifecycle`,
  // matching `turns.js` (`kind: 'direct'` for plain user messages, `coordWorkId` for coord turns).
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

  activeEnvs.push({ ctx, rt })
  return { home, ctx, rt, llmCalls }
}

describe('#2903 & #2921 delegation settlement and timely delivery wakeup', () => {
  it('#2903 real-runtime contract (Main -> Member): direct user turn with unrelated task work on Main session parents to fg:main and wakes Main automatically', async () => {
    const { ctx, rt, llmCalls } = await bootRealRuntime('main-to-member', {
      bots: {
        main: { id: 'main', name: 'Chief', parts: ['sess-main'], sessionId: 'sess-main', main: true },
        worker: { id: 'worker', name: 'Builder', parts: ['sess-worker'], sessionId: 'sess-worker' },
        helper: { id: 'helper', name: 'Helper', parts: ['sess-helper'], sessionId: 'sess-helper' },
      },
      llmHandler(options, entry) {
        if (options.sessionId === 'sess-main') {
          if (entry.callIndex === 1) {
            return toolCallStream('tc-delegate-1', 'delegate_work', {
              to: 'Builder',
              goal: 'Write the release summary file',
            })
          }
          if (entry.callIndex === 2) {
            return textStream('I delegated the release summary to Builder.')
          }
          return textStream('Got Builder completion report and closed the loop.')
        }
        if (options.sessionId === 'sess-worker') {
          return textStream('Release summary file written at /tmp/summary.md.')
        }
        return textStream('ok')
      },
    })

    // Reproduce the post-#2808 shared-session state: Main already has `fg:main` AND a newer
    // non-running incoming `task` work bound to Main's own chat session (`sess-main`).
    const fgMain = rt.coordDb.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' }).work
    const fgHelper = rt.coordDb.ensureForegroundWork({ botId: 'helper', sessionId: 'sess-helper' }).work
    const unrelatedTask = rt.coordDb.createWork({
      workId: 'w-unrelated-on-main',
      workRef: 'W99',
      botId: 'main',
      kind: 'task',
      status: 'waiting',
      parentWorkId: fgHelper.workId,
      sessionId: 'sess-main',
    }).work
    rt.coordDb.createCall({
      parentWorkId: fgHelper.workId,
      childWorkId: unrelatedTask.workId,
      callerBotId: 'helper',
      calleeBotId: 'main',
      initialMessage: { bodyPreview: 'Older waiting task on main' },
    })
    rt.coordDb.parkWaiting(unrelatedTask.workId)

    // User sends a direct message to Chief (source.kind === 'user', matching real user chat).
    const mainAgent = ctx.agents.get('sess-main')
    mainAgent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Ask Builder to write the release summary' }],
      source: { kind: 'user' },
    }))

    // Without ANY extra user message, Builder must finish, its work must settle to `done`,
    // and Chief must automatically wake with `[Work #... completed by Builder ...]`.
    await waitUntil(
      () => llmCalls.some(
        c => c.sessionId === 'sess-main'
          && c.userTexts.some(t => t.includes('completed by Builder') && t.includes('Release summary file written')),
      ),
      8_000,
    )

    const delegatedWorks = rt.coordDb.listWorks({ botId: 'worker', kind: 'task', limit: 10 })
    assert.equal(delegatedWorks.length, 1)
    assert.equal(delegatedWorks[0].parentWorkId, fgMain.workId, 'delegation during direct chat must parent to fg:main, not unrelated task work')
    assert.equal(delegatedWorks[0].status, 'done', 'completed delegated work must close instead of lingering in waiting')
    assert.equal(rt.coordDb.listWaits({ workId: unrelatedTask.workId, status: 'open' }).length, 0, 'unrelated task work must not receive a hijacked wait')
    assert.equal(ctx.agents.get('sess-worker').status, 'idle')
  })

  it('#2903 real-runtime contract (Member -> Main + foreground reply follow-up): reverse delegation settles and wakes Member automatically', async () => {
    let mainDelegationDone = false
    const { ctx, rt, llmCalls } = await bootRealRuntime('member-to-main', {
      bots: {
        main: { id: 'main', name: 'Chief', parts: ['sess-main'], sessionId: 'sess-main', main: true },
        worker: { id: 'worker', name: 'Builder', parts: ['sess-worker'], sessionId: 'sess-worker' },
        reviewer: { id: 'reviewer', name: 'Reviewer', parts: ['sess-reviewer'], sessionId: 'sess-reviewer' },
      },
      llmHandler(options, entry) {
        if (options.sessionId === 'sess-worker') {
          if (entry.callIndex === 1) {
            return toolCallStream('tc-rev-1', 'delegate_work', {
              to: 'Chief',
              goal: 'Approve the rollout checklist',
            })
          }
          if (entry.callIndex === 2) {
            return textStream('Sent checklist to Chief.')
          }
          return textStream('Received Chief approval.')
        }
        if (options.sessionId === 'sess-main') {
          const lastUser = entry.userTexts.at(-1) ?? ''
          if (lastUser.includes('Approve the rollout checklist')) {
            mainDelegationDone = true
            return textStream('Checklist approved by Chief.')
          }
          return textStream('Chief follow-up acknowledged.')
        }
        return textStream('ok')
      },
    })

    // Seed a paused task work on Builder's own chat session (`sess-worker`) so Builder's direct
    // user turn would previously have mis-resolved to the paused task instead of `fg:worker`.
    const fgWorker = rt.coordDb.ensureForegroundWork({ botId: 'worker', sessionId: 'sess-worker' }).work
    const fgReviewer = rt.coordDb.ensureForegroundWork({ botId: 'reviewer', sessionId: 'sess-reviewer' }).work
    const pausedOnWorker = rt.coordDb.createWork({
      workId: 'w-paused-on-worker',
      workRef: 'W77',
      botId: 'worker',
      kind: 'task',
      status: 'paused',
      parentWorkId: fgReviewer.workId,
      sessionId: 'sess-worker',
    }).work
    rt.coordDb.createCall({
      parentWorkId: fgReviewer.workId,
      childWorkId: pausedOnWorker.workId,
      callerBotId: 'reviewer',
      calleeBotId: 'worker',
      initialMessage: { bodyPreview: 'Paused unrelated work' },
    })

    // Direct user chat to Member Bot (Builder) -> Builder delegates to Main Bot (Chief).
    const workerAgent = ctx.agents.get('sess-worker')
    workerAgent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Have Chief approve the rollout checklist' }],
      source: { kind: 'user' },
    }))

    await waitUntil(
      () => mainDelegationDone && llmCalls.some(
        c => c.sessionId === 'sess-worker'
          && c.userTexts.some(t => t.includes('completed by Chief') && t.includes('Checklist approved by Chief')),
      ),
      8_000,
    )

    const chiefTasks = rt.coordDb.listWorks({ botId: 'main', kind: 'task', limit: 10 })
    assert.equal(chiefTasks.length, 1)
    assert.equal(chiefTasks[0].parentWorkId, fgWorker.workId, 'Member->Main delegation must parent to fg:worker')
    assert.equal(chiefTasks[0].status, 'done')

    // Foreground reply turn (`liveInfo.coordWorkId === 'fg:worker'`) must ALSO resolve to `fg:worker`
    // even while a non-running task work shares `sess-worker`.
    rt.live.set('sess-worker', { turn: 99, kind: 'reply', info: { role: 'reply', coordWorkId: fgWorker.workId } })
    const resolvedFg = rt.resolveWorkForSession('sess-worker')
    assert.equal(resolvedFg?.workId, fgWorker.workId, 'explicit fg: coordWorkId must not be stripped into an unrelated task work')
    rt.live.delete('sess-worker')
  })

  it('#2903 shared session work selection prefers running task work over newer queued task work', () => {
    const home = makeHome('running-over-queued')
    const agentMain = makeFakeAgent('sess-main')
    const agentWorker = makeFakeAgent('sess-worker')
    const ctx = makeFakeCtx(new Map([['sess-main', agentMain], ['sess-worker', agentWorker]]))
    const rt = {
      ctx,
      home,
      live: new Map(),
      groupOwners: new Map(),
      taskOwners: new Map(),
      state: {
        bots: {
          main: { id: 'main', name: 'Chief', parts: ['sess-main'], sessionId: 'sess-main', main: true },
          worker: { id: 'worker', name: 'Builder', parts: ['sess-worker'], sessionId: 'sess-worker' },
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
      selfOf: sid => (sid === 'sess-main' ? 'main' : sid === 'sess-worker' ? 'worker' : undefined),
      chatOf: id => rt.state.bots[id]?.sessionId,
      roomOf: () => undefined,
      resolveAgent: async id => ctx.get('agents').get(id),
    }
    installLedger(rt)
    installCoordDb(rt)
    installAdapter(rt)
    installDelivery(rt)
    installHandoffs(rt)
    activeEnvs.push({ ctx, rt })

    const fgMain = rt.coordDb.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' }).work
    const w1 = rt.coordDb.createWork({ workId: 'w-running-1', botId: 'worker', kind: 'task', parentWorkId: fgMain.workId, sessionId: 'sess-worker' }).work
    rt.coordDb.createCall({ parentWorkId: fgMain.workId, childWorkId: w1.workId, callerBotId: 'main', calleeBotId: 'worker', initialMessage: { bodyPreview: 'First' } })
    const claimed = rt.coordDb.claimReady({ workId: w1.workId, owner: 'test' })
    assert.ok(claimed?.claimToken, 'W1 should be claimed into running')

    // Second task arrives later (higher updated_at) on the SAME session while W1 is running.
    const w2 = rt.coordDb.createWork({ workId: 'w-queued-2', botId: 'worker', kind: 'task', parentWorkId: fgMain.workId, sessionId: 'sess-worker' }).work
    rt.coordDb.createCall({ parentWorkId: fgMain.workId, childWorkId: w2.workId, callerBotId: 'main', calleeBotId: 'worker', initialMessage: { bodyPreview: 'Second' } })

    assert.equal(rt.coordDb.getWorkBySessionId('sess-worker').workId, w1.workId, 'running work must take precedence over newer queued work')
    assert.equal(rt.resolveWorkForSession('sess-worker').workId, w1.workId)
    assert.deepEqual(
      rt.coordDb.listWorksBySessionId('sess-worker', { activeOnly: true }).map(w => w.workId),
      [w1.workId, w2.workId],
    )
  })

  it('#2903 runtime reconciler heals stranded consumed idle child without restart, while protecting busy and pendingSessionBind children', () => {
    const home = makeHome('runtime-reconcile-stranded')
    const agentMain = makeFakeAgent('sess-main')
    const ctx = makeFakeCtx(new Map([['sess-main', agentMain]]))
    const warnings = []
    const rt = {
      ctx,
      home,
      state: {
        bots: {
          main: { id: 'main', name: 'Chief', sessionId: 'sess-main', main: true },
          worker: { id: 'worker', name: 'Builder', sessionId: 'sess-worker' },
          busy: { id: 'busy', name: 'BusyBot', sessionId: 'sess-busy' },
        },
        rooms: {},
        exchanges: [],
      },
      readOnly: () => undefined,
      warn: (...args) => warnings.push(args),
      botOf: id => rt.state.bots[id],
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async id => ctx.get('agents').get(id),
    }
    installCoordDb(rt)
    activeEnvs.push({ ctx, rt })

    const fgMain = rt.coordDb.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' }).work
    const stranded = rt.coordDb.createWork({
      workId: 'w-stranded-idle',
      workRef: 'W11',
      botId: 'worker',
      kind: 'task',
      parentWorkId: fgMain.workId,
      sessionId: 'sess-worker',
    }).work
    rt.coordDb.createCall({ parentWorkId: fgMain.workId, childWorkId: stranded.workId, callerBotId: 'main', calleeBotId: 'worker', initialMessage: { bodyPreview: 'Stranded task' } })
    const claim1 = rt.coordDb.claimReady({ workId: stranded.workId, owner: 'test' })
    rt.coordDb.yieldWork({ workId: stranded.workId, claimToken: claim1.claimToken, nextStatus: 'idle', ackThroughSeq: claim1.claimedInboxSeq })
    assert.equal(rt.coordDb.getWork(stranded.workId).status, 'idle')

    const busyChild = rt.coordDb.createWork({
      workId: 'w-busy-idle',
      workRef: 'W12',
      botId: 'busy',
      kind: 'task',
      parentWorkId: fgMain.workId,
      sessionId: 'sess-busy',
    }).work
    rt.coordDb.createCall({ parentWorkId: fgMain.workId, childWorkId: busyChild.workId, callerBotId: 'main', calleeBotId: 'busy', initialMessage: { bodyPreview: 'Busy task' } })
    const claim2 = rt.coordDb.claimReady({ workId: busyChild.workId, owner: 'test' })
    rt.coordDb.yieldWork({ workId: busyChild.workId, claimToken: claim2.claimToken, nextStatus: 'idle', ackThroughSeq: claim2.claimedInboxSeq })

    const pendingBindChild = rt.coordDb.createWork({
      workId: 'w-pending-bind',
      workRef: 'W13',
      botId: 'worker',
      kind: 'task',
      parentWorkId: fgMain.workId,
      sessionId: 'sess-worker-new',
      meta: { pendingSessionBind: true },
    }).work
    rt.coordDb.createCall({ parentWorkId: fgMain.workId, childWorkId: pendingBindChild.workId, callerBotId: 'main', calleeBotId: 'worker', initialMessage: { bodyPreview: 'Binding' } })
    const claim3 = rt.coordDb.claimReady({ workId: pendingBindChild.workId, owner: 'test' })
    rt.coordDb.yieldWork({ workId: pendingBindChild.workId, claimToken: claim3.claimToken, nextStatus: 'idle', ackThroughSeq: claim3.claimedInboxSeq })

    // Runtime reconcile (NOT startup): settles stranded idle child (`outcome: 'stopped'`),
    // skips busy & pendingSessionBind children!
    const healed = rt.coordDb.reconcileRuntimeInvariants({ busySessionIds: new Set(['sess-busy']) })
    const settledStranded = healed.results.filter(r => r.action === 'settled_stranded_child').map(r => r.workId)
    assert.deepEqual(settledStranded, [stranded.workId])
    assert.equal(rt.coordDb.getWork(stranded.workId).status, 'stopped')
    assert.equal(rt.coordDb.getWork(busyChild.workId).status, 'idle', 'busy session must not be prematurely settled')
    assert.equal(rt.coordDb.getWork(pendingBindChild.workId).status, 'idle', 'pendingSessionBind child must not be prematurely settled')

    const parentInbox = rt.coordDb.listInbox(fgMain.workId, { unreadOnly: true })
    const reply = parentInbox.find(m => m.payload?.replyTo === stranded.workId)
    assert.ok(reply, 'parent must receive result inbox message from healed child')
    assert.match(reply.payload.renderedText, /\[Work #W11 stopped\]/, 'healed child must deliver canonical renderedText')
    assert.equal(rt.coordDb.getWork(fgMain.workId).status, 'queued')

    // Verify claim_mismatch warning diagnostic on settleWork.
    const wWarn = rt.coordDb.createWork({ workId: 'w-claim-warn', botId: 'worker', kind: 'task', sessionId: 'sess-worker' }).work
    rt.coordDb.receiveMessage({ workId: wWarn.workId, kind: 'request', bodyPreview: 'test', wake: true })
    rt.coordDb.claimReady({ workId: wWarn.workId, owner: 'test' })
    const mismatch = rt.coordDb.settleWork({ workId: wWarn.workId, outcome: 'done', claimToken: 'wrong-token' })
    assert.equal(mismatch.settled, false)
    assert.equal(mismatch.reason, 'claim_mismatch')
    assert.ok(warnings.some(args => String(args[0]).includes('claim_mismatch')), 'claim_mismatch must emit diagnostic warning')
  })

  it('#2903 closeWork delivers canonical resultMeta & kicks scheduler; statusOf surfaces stranded waiting child', async () => {
    const home = makeHome('closework-statusof')
    const agentMain = makeFakeAgent('sess-main')
    const agentWorker = makeFakeAgent('sess-worker')
    const ctx = makeFakeCtx(new Map([['sess-main', agentMain], ['sess-worker', agentWorker]]))
    const rt = {
      ctx,
      home,
      live: new Map(),
      groupOwners: new Map(),
      taskOwners: new Map(),
      state: {
        bots: {
          main: { id: 'main', name: 'Chief', parts: ['sess-main'], sessionId: 'sess-main', main: true },
          worker: { id: 'worker', name: 'Builder', parts: ['sess-worker'], sessionId: 'sess-worker' },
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
      selfOf: sid => (sid === 'sess-main' ? 'main' : sid === 'sess-worker' ? 'worker' : undefined),
      chatOf: id => rt.state.bots[id]?.sessionId,
      roomOf: () => undefined,
      resolveAgent: async id => ctx.get('agents').get(id),
    }
    installLedger(rt)
    installCoordDb(rt)
    installAdapter(rt)
    installDelivery(rt)
    installHandoffs(rt)
    installResume(rt)
    rt.resolveAgent = async id => ctx.get('agents').get(id)
    activeEnvs.push({ ctx, rt })

    const fgMain = rt.coordDb.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' }).work
    const wClose = rt.coordDb.createWork({
      workId: 'w-close-canonical',
      workRef: 'W21',
      botId: 'worker',
      kind: 'task',
      parentWorkId: fgMain.workId,
      sessionId: 'sess-worker',
    }).work
    rt.coordDb.createCall({
      parentWorkId: fgMain.workId,
      childWorkId: wClose.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      initialMessage: { bodyPreview: 'Produce report' },
    })

    // Closing via `rt.closeWork(id, name, text)` (non-direct) must synthesize canonical
    // `[Work #W21 completed ...]` and kick the scheduler so Chief receives the report immediately!
    rt.closeWork(wClose.workId, 'Builder', 'Final report ready.')
    await waitUntil(() => agentMain.followups.length === 1, 2_000)
    assert.match(agentMain.followups[0].msg.content[0].text, /\[Work #W21 completed by Builder/)
    assert.match(agentMain.followups[0].msg.content[0].text, /Final report ready\./)
    // Complete Chief's foreground turn so Chief returns to idle/waiting before checking `statusOf('main')`.
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-main', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-main', turn: 1, source: agentMain.followups[0].msg.source })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-main', turn: 1, reasonKind: 'completed', text: 'Noted.' })

    // Stranded `waiting` child with `lastConsumedSeq > 0`, `activeDeliveryKey: null`, and 0 open waits
    // must be surfaced as `'waiting'` by `statusOf` instead of silently showing `'idle'`.
    const wStrandedWait = rt.coordDb.createWork({
      workId: 'w-stranded-wait',
      workRef: 'W22',
      botId: 'worker',
      kind: 'task',
      parentWorkId: fgMain.workId,
      sessionId: 'sess-worker',
    }).work
    rt.coordDb.createCall({
      parentWorkId: fgMain.workId,
      childWorkId: wStrandedWait.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      initialMessage: { bodyPreview: 'Wait edge case' },
    })
    const c = rt.coordDb.claimReady({ workId: wStrandedWait.workId, owner: 'test' })
    rt.coordDb.yieldWork({ workId: wStrandedWait.workId, claimToken: c.claimToken, nextStatus: 'waiting', ackThroughSeq: c.claimedInboxSeq })
    assert.match(rt.statusOf('main'), /Builder #W22 \(waiting\)/, 'parent statusOf must surface stranded waiting child explicitly')
  })

  it('#2921 real-runtime contract: 429 transient retry pause on one child immediately unblocks parent holding a completed sibling report', async () => {
    const home = makeHome('429-sibling-unblock')
    const agentLead = makeFakeAgent('sess-lead')
    const agentOk = makeFakeAgent('sess-ok')
    const agent429 = makeFakeAgent('sess-429')
    const ctx = makeFakeCtx(new Map([
      ['sess-lead', agentLead],
      ['sess-ok', agentOk],
      ['sess-429', agent429],
    ]))
    const rt = {
      ctx,
      home,
      // Long retry backoff (60s) proves parent wakes IMMEDIATELY on 429 pause, not after retry finishes!
      coordinationTransientRetryBackoffMs: 60_000,
      state: {
        bots: {
          lead: { id: 'lead', name: 'Lead', sessionId: 'sess-lead', main: true },
          ok: { id: 'ok', name: 'OkBot', sessionId: 'sess-ok' },
          rate: { id: 'rate', name: 'RateBot', sessionId: 'sess-429' },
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
    activeEnvs.push({ ctx, rt })

    // Non-foreground parent work (`kind: 'task'`) delegates 2 required children (`w-ok` and `w-429`).
    const parent = rt.coordDb.createWork({
      workId: 'w-lead',
      workRef: 'W1',
      botId: 'lead',
      kind: 'task',
      status: 'waiting',
      sessionId: 'sess-lead',
    }).work
    const wOk = rt.coordDb.createWork({
      workId: 'w-ok',
      workRef: 'W2',
      botId: 'ok',
      kind: 'task',
      parentWorkId: parent.workId,
      sessionId: 'sess-ok',
    }).work
    const w429 = rt.coordDb.createWork({
      workId: 'w-429',
      workRef: 'W3',
      botId: 'rate',
      kind: 'task',
      parentWorkId: parent.workId,
      sessionId: 'sess-429',
    }).work
    rt.coordDb.createCall({ parentWorkId: parent.workId, childWorkId: wOk.workId, callerBotId: 'lead', calleeBotId: 'ok', initialMessage: { bodyPreview: 'Fast task' } })
    rt.coordDb.createCall({ parentWorkId: parent.workId, childWorkId: w429.workId, callerBotId: 'lead', calleeBotId: 'rate', initialMessage: { bodyPreview: 'Rate-limited task' } })

    await rt.kickScheduler()
    assert.equal(agentOk.followups.length, 1)
    assert.equal(agent429.followups.length, 1)

    // Step 1: `w-ok` completes while `w-429` is still running -> `w-lead` holds `w-ok`'s result in inbox and waits.
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-ok', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-ok', turn: 1, source: agentOk.followups[0].msg.source })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-ok', turn: 1, reasonKind: 'completed', text: 'OkBot finished part A' })
    await new Promise(r => setImmediate(r))
    assert.equal(rt.coordDb.getWork(wOk.workId).status, 'done')
    assert.equal(rt.coordDb.getWork(parent.workId).status, 'waiting', 'parent waits while w-429 is actively running')
    assert.equal(agentLead.followups.length, 0)

    // Step 2: `w-429` hits HTTP 429 -> `dsh-adapter.js` calls `yieldWork({ nextStatus: 'paused' })`.
    // Parent MUST unblock and receive `OkBot finished part A` IMMEDIATELY (not stalled for 60s or until user chat)!
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-429', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-429', turn: 1, source: agent429.followups[0].msg.source })
    rt.notifyTurnLifecycle({
      type: 'turn/failed',
      sessionId: 'sess-429',
      turn: 1,
      reasonKind: 'error',
      failure: { code: 'HTTP_429', status: 429, message: 'rate limited' },
      text: '',
      hadUserMessage: true,
      toolCount: 0,
    })

    assert.equal(rt.coordDb.getWork(w429.workId).status, 'paused')
    await waitUntil(() => agentLead.followups.length === 1, 1_500)
    assert.match(agentLead.followups[0].msg.content[0].text, /OkBot finished part A/)
  })

  it('#2921 already-queued parent with missing ready row, missing waitRow, and resumeWork stale delivery key cleanup', async () => {
    const home = makeHome('queued-and-resume-cleanup')
    const agentMain = makeFakeAgent('sess-main')
    const agentWorker = makeFakeAgent('sess-worker')
    const ctx = makeFakeCtx(new Map([['sess-main', agentMain], ['sess-worker', agentWorker]]))
    const rt = {
      ctx,
      home,
      state: {
        bots: {
          main: { id: 'main', name: 'Chief', sessionId: 'sess-main', main: true },
          worker: { id: 'worker', name: 'Builder', sessionId: 'sess-worker' },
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
    activeEnvs.push({ ctx, rt })

    // Open a direct SQLite handle to simulate corrupted/missing `ready` and `waits` rows.
    const rawDb = new DatabaseSync(rt.coordDb.path)
    try {
      // 1) Foreground parent is already `queued` with a missing `ready` row.
      // Settling a child MUST re-enqueue `ready` and include `fg:main` in `wokenParents` (deduplicated).
      const fgMain = rt.coordDb.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' }).work
      const w1 = rt.coordDb.createWork({ workId: 'w-q1', botId: 'worker', kind: 'task', parentWorkId: fgMain.workId, sessionId: 'sess-worker' }).work
      rt.coordDb.createCall({ parentWorkId: fgMain.workId, childWorkId: w1.workId, callerBotId: 'main', calleeBotId: 'worker', initialMessage: { bodyPreview: 'Q1' } })
      rawDb.prepare("UPDATE works SET status = 'queued' WHERE work_id = ?").run(fgMain.workId)
      rawDb.prepare('DELETE FROM ready WHERE work_id = ?').run(fgMain.workId)

      const settled1 = rt.coordDb.settleWork({ workId: w1.workId, outcome: 'done', force: true, summary: 'Q1 done' })
      assert.deepEqual(settled1.wokenParents, [fgMain.workId])
      assert.ok(rawDb.prepare('SELECT 1 FROM ready WHERE work_id = ?').get(fgMain.workId), 'ready row restored for already-queued parent')

      // 2) Non-foreground parent with missing `waitRow` on its open call still wakes when blocking waits == 0.
      const nonFg = rt.coordDb.createWork({ workId: 'w-nonfg', botId: 'main', kind: 'task', status: 'waiting', sessionId: 'sess-main' }).work
      const wChild = rt.coordDb.createWork({ workId: 'w-nonfg-child', botId: 'worker', kind: 'task', parentWorkId: nonFg.workId, sessionId: 'sess-worker' }).work
      const { wait: callWait } = rt.coordDb.createCall({ parentWorkId: nonFg.workId, childWorkId: wChild.workId, callerBotId: 'main', calleeBotId: 'worker', initialMessage: { bodyPreview: 'Child' } })
      rawDb.prepare('DELETE FROM waits WHERE wait_id = ?').run(callWait.waitId)

      const settled2 = rt.coordDb.settleWork({ workId: wChild.workId, outcome: 'done', force: true, summary: 'Child done' })
      assert.deepEqual(settled2.wokenParents, [nonFg.workId])
      assert.equal(rt.coordDb.getWork(nonFg.workId).status, 'queued')

      // 3) `pauseWork` -> `resumeWork` must clear stale `active_delivery_key` / `active_turn` / `claim_token`
      // so a resumed `waiting` work with unread results is visible to `reconcileRuntimeInvariants`.
      const wResume = rt.coordDb.createWork({ workId: 'w-resume-clean', botId: 'worker', kind: 'task', sessionId: 'sess-worker' }).work
      rt.coordDb.receiveMessage({ workId: wResume.workId, kind: 'request', bodyPreview: 'Initial', wake: true })
      const c = rt.coordDb.claimReady({ workId: wResume.workId, owner: 'test' })
      rt.coordDb.beginDeliveryAttempt({ workId: wResume.workId, claimToken: c.claimToken, deliveryKey: 'work:w-resume-clean:1', throughSeq: c.claimedInboxSeq })
      rt.coordDb.pauseWork(wResume.workId, { reason: 'manual_pause' })
      rt.coordDb.receiveMessage({ workId: wResume.workId, kind: 'result', bodyPreview: 'Result arrived', wake: false })
      rt.coordDb.resumeWork(wResume.workId)
      const afterResume = rt.coordDb.getWork(wResume.workId)
      assert.equal(afterResume.activeDeliveryKey, null, 'resumeWork must clear stale active_delivery_key')
      assert.equal(afterResume.activeTurn, null, 'resumeWork must clear stale active_turn')
      assert.equal(afterResume.claimToken, null, 'resumeWork must clear stale claim_token')
    } finally {
      rawDb.close()
    }
  })

  it('#2921 delivery.js skips ledger delivered mark when shouldEnqueue cancels, and resume.js scans all active works on a shared session with canonical auto-settle resultMeta', async () => {
    const home = makeHome('delivery-and-resume')
    const agentMain = makeFakeAgent('sess-main', { status: 'idle' })
    const agentWorker = makeFakeAgent('sess-worker', { status: 'idle' })
    const ctx = makeFakeCtx(new Map([['sess-main', agentMain], ['sess-worker', agentWorker]]))
    ctx.sessionController.deliveryStatus = async () => ({
      status: 'completed',
      consumed: true,
      turn: 1,
      assistantText: 'Crash-recovered deliverable',
    })
    const rt = {
      ctx,
      home,
      state: {
        bots: {
          main: { id: 'main', name: 'Chief', sessionId: 'sess-main', main: true },
          worker: { id: 'worker', name: 'Builder', sessionId: 'sess-worker' },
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
      roomOf: () => undefined,
      resolveAgent: async id => ctx.get('agents').get(id),
    }
    installLedger(rt)
    installCoordDb(rt)
    installAdapter(rt)
    installDelivery(rt)
    installHandoffs(rt)
    installResume(rt)
    rt.resolveAgent = async id => ctx.get('agents').get(id)
    activeEnvs.push({ ctx, rt })

    // 1) delivery.js: `shouldEnqueue: () => false` must NOT mark pair ledger delivered.
    const exId = 'ex-cancelled-deliver'
    rt.recordPairExchange({
      id: exId,
      from: 'main',
      to: 'worker',
      role: 'request',
      text: 'Should stay undelivered',
      sessionId: 'sess-worker',
      delivered: false,
    })
    const returnedId = await rt.deliver({
      fromId: 'main',
      toId: 'worker',
      sessionId: 'sess-worker',
      text: 'Should stay undelivered',
      exchangeId: exId,
      role: 'request',
      shouldEnqueue: () => false,
    })
    assert.equal(returnedId, exId)
    assert.equal(agentWorker.followups.length, 0)
    assert.equal(rt.exchangesOf('main', 'worker').some(e => e.id === exId), false, 'cancelled enqueue must not write a delivered ledger mark')

    // 2) resume.js: `hasPendingRecovery` & `unreadOf` scan ALL active works on `sess-main` (not only the single newest row).
    const fgMain = rt.coordDb.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' }).work
    rt.coordDb.receiveMessage({ workId: fgMain.workId, kind: 'result', bodyPreview: 'Unread on fg:main', payload: { text: 'Unread on fg:main' }, wake: true })
    // Create a newer idle task work on the SAME `sess-main` session so `getWorkBySessionId` would see the newer idle row first.
    rt.coordDb.createWork({ workId: 'w-newer-idle-on-main', botId: 'main', kind: 'task', status: 'idle', sessionId: 'sess-main' })
    assert.equal(rt.hasPendingRecovery('sess-main'), true, 'hasPendingRecovery must check all active works on sess-main')
    assert.equal(rt.unreadOf('sess-main').some(m => m.bodyPreview === 'Unread on fg:main'), true, 'unreadOf must include unread messages from fg:main despite newer idle task work')

    // 3) resume.js startup `adoptLiveWork`: auto-settle forwards canonical `[Work #W31 completed ...]` resultMeta to parent inbox!
    const wCrash = rt.coordDb.createWork({
      workId: 'w-crash-canonical',
      workRef: 'W31',
      botId: 'worker',
      kind: 'task',
      parentWorkId: fgMain.workId,
      sessionId: 'sess-worker',
    }).work
    rt.coordDb.createCall({
      parentWorkId: fgMain.workId,
      childWorkId: wCrash.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      initialMessage: { bodyPreview: 'Crash test' },
    })
    const claim = rt.coordDb.claimReady({ workId: wCrash.workId, owner: 'old-proc' })
    rt.coordDb.beginDeliveryAttempt({
      workId: wCrash.workId,
      claimToken: claim.claimToken,
      deliveryKey: 'work:w-crash-canonical:1',
      throughSeq: claim.claimedInboxSeq,
    })

    await rt.adoptLiveWork({ lazy: false })
    assert.equal(rt.coordDb.getWork(wCrash.workId).status, 'done')
    const inboxAfterAdopt = rt.coordDb.listInbox(fgMain.workId, { unreadOnly: false })
    const recoveredReply = inboxAfterAdopt.find(m => m.payload?.replyTo === wCrash.workId)
    assert.ok(recoveredReply, 'adoptLiveWork auto-settle must deliver result to parent inbox')
    assert.match(recoveredReply.payload.renderedText, /\[Work #W31 completed by Builder/)
    assert.match(recoveredReply.payload.renderedText, /Crash-recovered deliverable/)
  })

  it('#2921 real-runtime contract: child completes while parent is busy in a tool call, and post-tool 429 needs_verification unblocks sibling results', async () => {
    const parentHold = Promise.withResolvers()
    const { ctx, rt, llmCalls } = await bootRealRuntime('busy-parent-and-needs-verify', {
      bots: {
        main: { id: 'main', name: 'Chief', parts: ['sess-main'], sessionId: 'sess-main', main: true },
        worker: { id: 'worker', name: 'Builder', parts: ['sess-worker'], sessionId: 'sess-worker' },
      },
      llmHandler(options, entry) {
        if (options.sessionId === 'sess-main') {
          if (entry.callIndex === 1) {
            return toolCallStream('tc-del-busy', 'delegate_work', {
              to: 'Builder',
              goal: 'Compute metrics quickly',
            })
          }
          if (entry.callIndex === 2) {
            return toolCallStream('tc-hold-parent', 'hold_parent_busy', {})
          }
          if (entry.callIndex === 3) {
            return textStream('Done with my own slow work.')
          }
          return textStream('Chief immediately processed Builder metrics.')
        }
        if (options.sessionId === 'sess-worker') {
          return textStream('Metrics computed: latency=12ms.')
        }
        return textStream('ok')
      },
    })
    ctx.tools.register({
      name: 'hold_parent_busy',
      description: 'Holds parent turn busy until released',
      parameters: { type: 'object', properties: {} },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
        render: () => [{ type: 'text', text: 'released' }],
      },
      async execute() {
        await parentHold.promise
        return { ok: true }
      },
    })

    const mainAgent = ctx.agents.get('sess-main')
    mainAgent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Delegate metrics and keep working' }],
      source: { kind: 'user' },
    }))

    // Wait until Builder has ALREADY completed its work while Chief is STILL busy in `hold_parent_busy`!
    await waitUntil(() => {
      const works = rt.coordDb.listWorks({ botId: 'worker', kind: 'task', limit: 5 })
      return works.length === 1 && works[0].status === 'done'
    }, 5_000)
    assert.equal(mainAgent.status, 'running', 'Chief is still busy when Builder finishes')

    // Release Chief -> Chief finishes its turn and MUST wake IMMEDIATELY with Builder's report (no user message)!
    parentHold.resolve()
    await waitUntil(
      () => llmCalls.some(
        c => c.sessionId === 'sess-main'
          && c.userTexts.some(t => t.includes('completed by Builder') && t.includes('Metrics computed: latency=12ms')),
      ),
      5_000,
    )

    // Also verify post-tool 429 (`yieldWork({ nextStatus: 'needs_verification' })`) immediately unblocks
    // a non-foreground parent holding a finished sibling report.
    const parent = rt.coordDb.createWork({ workId: 'w-nv-parent', botId: 'main', kind: 'task', status: 'waiting', sessionId: 'sess-main' }).work
    const wDone = rt.coordDb.createWork({ workId: 'w-nv-done', botId: 'worker', kind: 'task', parentWorkId: parent.workId, sessionId: 'sess-worker' }).work
    const wNv = rt.coordDb.createWork({ workId: 'w-nv-429', botId: 'worker', kind: 'task', parentWorkId: parent.workId, sessionId: 'sess-worker' }).work
    rt.coordDb.createCall({ parentWorkId: parent.workId, childWorkId: wDone.workId, callerBotId: 'main', calleeBotId: 'worker', initialMessage: { bodyPreview: 'Done sibling' } })
    rt.coordDb.createCall({ parentWorkId: parent.workId, childWorkId: wNv.workId, callerBotId: 'main', calleeBotId: 'worker', initialMessage: { bodyPreview: 'Post-tool 429 sibling' } })
    rt.coordDb.settleWork({ workId: wDone.workId, outcome: 'done', force: true, summary: 'Done sibling report' })
    assert.equal(rt.coordDb.getWork(parent.workId).status, 'waiting')

    const cNv = rt.coordDb.claimReady({ workId: wNv.workId, owner: 'test' })
    const yielded = rt.coordDb.yieldWork({
      workId: wNv.workId,
      claimToken: cNv.claimToken,
      nextStatus: 'needs_verification',
      pauseReason: 'transient_failure_after_tool_execution',
    })
    assert.equal(yielded.yielded, true)
    assert.deepEqual(yielded.wokenParents, [parent.workId])
    assert.equal(rt.coordDb.getWork(parent.workId).status, 'queued')
  })

  it('R1/R2 hardening: flush failure keeps ledger undelivered for crash recovery, archived dispatchNote stays undelivered, empty callerMeta.renderedText is ignored, limit:null uncaps works, and orphan sweep protects active jobs & open child calls', async () => {
    const home = makeHome('r1-hardening')
    const agentMain = makeFakeAgent('sess-main', { status: 'idle' })
    const agentWorker = makeFakeAgent('sess-worker', { status: 'idle' })
    const ctx = makeFakeCtx(new Map([['sess-main', agentMain], ['sess-worker', agentWorker]]))
    const rt = {
      ctx,
      home,
      live: new Map(),
      groupOwners: new Map(),
      taskOwners: new Map(),
      state: {
        bots: {
          main: { id: 'main', name: 'Chief', parts: ['sess-main'], sessionId: 'sess-main', main: true },
          worker: { id: 'worker', name: 'Builder', parts: ['sess-worker'], sessionId: 'sess-worker' },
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
      selfOf: sid => (sid === 'sess-main' ? 'main' : sid === 'sess-worker' ? 'worker' : undefined),
      chatOf: id => rt.state.bots[id]?.sessionId,
      roomOf: () => undefined,
      resolveAgent: async id => ctx.get('agents').get(id),
    }
    installLedger(rt)
    installCoordDb(rt)
    installAdapter(rt)
    installDelivery(rt)
    installHandoffs(rt)
    installResume(rt)
    rt.resolveAgent = async id => ctx.get('agents').get(id)
    activeEnvs.push({ ctx, rt })

    // 1) Post-enqueue flush throws -> error.delivered === true, yet ledger stays UNDELIVERED until durable flush succeeds (crash recovery replays with same idempotency key).
    const origFlush = ctx.sessions.flush
    ctx.sessions.flush = async () => { throw new Error('disk flush boom') }
    const exFlush = 'ex-flush-fail'
    await assert.rejects(
      () => rt.deliver({ fromId: 'main', toId: 'worker', sessionId: 'sess-worker', text: 'Flush fail payload', exchangeId: exFlush, role: 'request' }),
      err => err.message === 'disk flush boom' && err.delivered === true,
    )
    ctx.sessions.flush = origFlush
    assert.equal(rt.exchangesOf('main', 'worker').some(e => e.id === exFlush), false, 'flush failure before durability must leave ledger undelivered for crash recovery')

    // 2) wake: false on a terminal work with no live agent archives the note (`queuedInDb: false`) -> must NOT mark ledger delivered,
    //    even after an earlier unread note is acked (advancing `last_consumed_seq`) and the archived note is retried with the same exchangeId.
    const wTerm = rt.coordDb.createWork({ workId: 'w-term-note', botId: 'worker', kind: 'task', sessionId: 'sess-gone' }).work
    const earlierNote = rt.coordDb.receiveMessage({ workId: wTerm.workId, kind: 'note', bodyPreview: 'Earlier unread note', wake: false }).message
    rt.coordDb.settleWork({ workId: wTerm.workId, outcome: 'done', force: true, summary: 'Already done' })
    const exNoteDrop = 'ex-note-archived-terminal'
    await rt.deliver({ fromId: 'main', toId: 'worker', sessionId: 'sess-gone', logicalAddress: wTerm.logicalAddress, text: 'Late note', exchangeId: exNoteDrop, role: 'note', wake: false })
    rt.coordDb.ackInboxSeq(wTerm.workId, earlierNote.seq)
    await rt.deliver({ fromId: 'main', toId: 'worker', sessionId: 'sess-gone', logicalAddress: wTerm.logicalAddress, text: 'Late note', exchangeId: exNoteDrop, role: 'note', wake: false })
    assert.equal(rt.exchangesOf('main', 'worker').some(e => e.id === exNoteDrop), false, 'archived note (and its dedup retry even after earlier note ack) must not mark ledger delivered')

    // 2b) Legacy v4 DB upgrade (pre-`inbox.archived` column) backfills existing terminal archived rows so dedup retries stay archived.
    {
      const legacyHome = makeHome('legacy-v4-archived-upgrade')
      const legacyDbPath = join(legacyHome, 'coordination.sqlite')
      const seed = openCoordinationDb({ path: legacyDbPath })
      const wLegacy = seed.createWork({ workId: 'w-leg-term', botId: 'worker', kind: 'task', sessionId: 'sess-leg' }).work
      seed.settleWork({ workId: wLegacy.workId, outcome: 'done', force: true, summary: 'Legacy done' })
      seed.receiveMessage({ workId: wLegacy.workId, kind: 'note', dedupKey: 'note:ex-leg-1', bodyPreview: 'Legacy late note', wake: false })
      seed.close()
      // Strip the `archived` column to recreate a pre-upgrade v4 table on disk.
      const rawLeg = new DatabaseSync(legacyDbPath)
      try {
        rawLeg.exec('ALTER TABLE inbox DROP COLUMN archived')
      } finally {
        rawLeg.close()
      }
      const upgraded = openCoordinationDb({ path: legacyDbPath })
      try {
        const retry = upgraded.receiveMessage({ workId: 'w-leg-term', kind: 'note', dedupKey: 'note:ex-leg-1', bodyPreview: 'Legacy late note', wake: false })
        assert.equal(retry.deduplicated, true)
        assert.equal(retry.archived, true, 'upgraded legacy v4 archived inbox row must retain archived=true on dedup retry')
      } finally {
        upgraded.close()
      }
    }

    // 3) closeWork with empty callerMeta.renderedText preserves canonical `[Work #W99 completed ...]` text.
    const fgMain = rt.coordDb.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' }).work
    const wEmpty = rt.coordDb.createWork({ workId: 'w-empty-meta', workRef: 'W99', botId: 'worker', kind: 'task', parentWorkId: fgMain.workId, sessionId: 'sess-worker' }).work
    rt.coordDb.createCall({ parentWorkId: fgMain.workId, childWorkId: wEmpty.workId, callerBotId: 'main', calleeBotId: 'worker', initialMessage: { bodyPreview: 'Empty meta test' } })
    rt.closeWork(wEmpty.workId, 'Builder', 'Canonical body', { resultMeta: { renderedText: '' } })
    const inboxRow = rt.coordDb.listInbox(fgMain.workId, { unreadOnly: false }).find(m => m.payload?.replyTo === wEmpty.workId)
    assert.ok(inboxRow)
    assert.match(inboxRow.payload.renderedText, /\[Work #W99 completed by Builder/)
    assert.match(inboxRow.payload.renderedText, /Canonical body/)

    // 4) listWorksBySessionId with limit: null returns >200 active works without silent truncation.
    for (let i = 0; i < 205; i += 1) {
      rt.coordDb.createWork({ workId: `w-many-${i}`, botId: 'worker', kind: 'task', status: 'idle', sessionId: 'sess-many' })
    }
    assert.equal(rt.coordDb.listWorksBySessionId('sess-many', { activeOnly: true, limit: null }).length, 205)

    // 5) Runtime orphan sweep must NOT close an idle work that still has an open child call (even if wait row is missing)
    //    or an idle work whose session has an active background job.
    const wMid = rt.coordDb.createWork({ workId: 'w-mid-parent', botId: 'worker', kind: 'task', parentWorkId: fgMain.workId, sessionId: 'sess-mid' }).work
    rt.coordDb.createCall({ parentWorkId: fgMain.workId, childWorkId: wMid.workId, callerBotId: 'main', calleeBotId: 'worker', initialMessage: { bodyPreview: 'Mid' } })
    const cMid = rt.coordDb.claimReady({ workId: wMid.workId, owner: 'test' })
    rt.coordDb.yieldWork({ workId: wMid.workId, claimToken: cMid.claimToken, nextStatus: 'idle', ackThroughSeq: cMid.claimedInboxSeq })
    const wLeaf = rt.coordDb.createWork({ workId: 'w-leaf-child', botId: 'worker', kind: 'task', parentWorkId: wMid.workId, sessionId: 'sess-leaf' }).work
    const { wait: leafWait } = rt.coordDb.createCall({ parentWorkId: wMid.workId, childWorkId: wLeaf.workId, callerBotId: 'worker', calleeBotId: 'worker', initialMessage: { bodyPreview: 'Leaf' } })
    const cLeaf = rt.coordDb.claimReady({ workId: wLeaf.workId, owner: 'test' })
    rt.coordDb.yieldWork({ workId: wLeaf.workId, claimToken: cLeaf.claimToken, nextStatus: 'idle', ackThroughSeq: cLeaf.claimedInboxSeq })
    const raw = new DatabaseSync(rt.coordDb.path)
    try { raw.prepare('DELETE FROM waits WHERE wait_id = ?').run(leafWait.waitId) } finally { raw.close() }
    // Protect leaf via runningJobs on `sess-leaf` across BOTH runtime reconcile AND startup adoptLiveWork!
    rt.runningJobs = sid => (sid === 'sess-leaf' ? [{ id: 'bg-1' }] : [])
    rt.reconcileScheduler({ reason: 'test_r2_protect', kick: false })
    assert.equal(rt.coordDb.getWork(wLeaf.workId).status, 'idle', 'idle child with active background job must not be force-stopped by runtime reconcile')
    assert.equal(rt.coordDb.getWork(wMid.workId).status, 'idle', 'idle parent with open child call must not be swept before its child')
    await rt.adoptLiveWork({ lazy: false })
    assert.equal(rt.coordDb.getWork(wLeaf.workId).status, 'idle', 'idle child with active background job must not be force-stopped by adoptLiveWork')
    assert.equal(rt.coordDb.getWork(wMid.workId).status, 'idle', 'idle parent with open child call must stay idle during adoptLiveWork')
    // Once leaf job stops and leaf is swept, wMid receives leaf's result (waking wMid) instead of archiving it!
    rt.runningJobs = () => []
    rt.reconcileScheduler({ reason: 'test_r2_sweep_leaf', kick: false })
    assert.equal(rt.coordDb.getWork(wLeaf.workId).status, 'stopped')
    assert.equal(rt.coordDb.getWork(wMid.workId).status, 'queued', 'parent stays alive to receive leaf result rather than archiving it')
  })

  it('card reply continuations rejoin delegated work, survive reconcile, and keep nested delegation on the task chain', async () => {
    const home = makeHome('card-reply-continuation')
    const agentMain = makeFakeAgent('sess-main')
    const agentWorker = makeFakeAgent('sess-worker')
    const agentHelper = makeFakeAgent('sess-helper')
    const ctx = makeFakeCtx(new Map([
      ['sess-main', agentMain],
      ['sess-worker', agentWorker],
      ['sess-helper', agentHelper],
    ]))
    const rt = {
      ctx,
      home,
      live: new Map(),
      groupOwners: new Map(),
      taskOwners: new Map(),
      state: {
        bots: {
          main: { id: 'main', name: 'Chief', parts: ['sess-main'], sessionId: 'sess-main', main: true },
          worker: { id: 'worker', name: 'Builder', parts: ['sess-worker'], sessionId: 'sess-worker' },
          helper: { id: 'helper', name: 'Helper', parts: ['sess-helper'], sessionId: 'sess-helper' },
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
      selfOf: sid => (sid === 'sess-main' ? 'main' : sid === 'sess-worker' ? 'worker' : sid === 'sess-helper' ? 'helper' : undefined),
      chatOf: id => rt.state.bots[id]?.sessionId,
      roomOf: () => undefined,
      resolveAgent: async id => ctx.get('agents').get(id),
    }
    installLedger(rt)
    installCoordDb(rt)
    installAdapter(rt)
    installDelivery(rt)
    installHandoffs(rt)
    activeEnvs.push({ ctx, rt })

    const fgMain = rt.coordDb.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' }).work
    const fgWorker = rt.coordDb.ensureForegroundWork({ botId: 'worker', sessionId: 'sess-worker' }).work
    const delegated = rt.coordDb.createWork({
      workId: 'w-card-delegated',
      workRef: 'W41',
      botId: 'worker',
      kind: 'task',
      parentWorkId: fgMain.workId,
      sessionId: 'sess-worker',
    }).work
    rt.coordDb.createCall({
      parentWorkId: fgMain.workId,
      childWorkId: delegated.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      initialMessage: { bodyPreview: 'Build the report' },
    })
    const firstClaim = rt.coordDb.claimReady({ workId: delegated.workId, owner: 'test' })
    rt.coordDb.yieldWork({
      workId: delegated.workId,
      claimToken: firstClaim.claimToken,
      nextStatus: 'waiting',
      ackThroughSeq: firstClaim.claimedInboxSeq,
    })
    rt.coordDb.addWait({
      workId: delegated.workId,
      kind: 'user_question',
      targetId: 'question:q-card-1',
      required: true,
      meta: { cardKind: 'question', sessionId: 'sess-worker', questionId: 'q-card-1', callId: 'ask-call-1' },
    })
    assert.equal(rt.coordDb.getWork(delegated.workId).status, 'waiting')

    // `answerQuestion` closes the card wait with `wake:false`; the direct reply itself
    // carries the owning work metadata into the continuation turn.
    rt.coordDb.resolveWait({
      workId: delegated.workId,
      kind: 'user_question',
      targetId: 'question:q-card-1',
      status: 'resolved',
      resolution: { answer: { selected: ['Yes'] } },
      wake: false,
    })
    assert.equal(rt.coordDb.getWork(delegated.workId).status, 'idle')

    // While the continuation is live but before/while its user message commits, runtime
    // reconciliation must treat the session as busy and never classify the work as stranded.
    agentWorker.setRunning()
    rt.reconcileScheduler({ reason: 'test_card_reply_mid_turn', kick: false })
    assert.equal(rt.coordDb.getWork(delegated.workId).status, 'idle')

    const replySource = {
      kind: REPLY_KIND,
      callId: 'ask-call-1',
      outcome: 'answered',
      coordWorkId: delegated.workId,
      coordWaitTarget: 'question:q-card-1',
      coordDirectContinuation: true,
      idempotencyKey: 'coord-direct:test:q-card-1',
    }
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-worker', turn: 2 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-worker', turn: 2, source: replySource })
    assert.equal(rt.coordDb.getWork(delegated.workId).status, 'running', 'committed card reply must re-claim the delegated work')
    rt.reconcileScheduler({ reason: 'test_card_reply_claimed', kick: false })
    assert.equal(rt.coordDb.getWork(delegated.workId).status, 'running')

    // A continuation reply is user input visually, but its explicit coordination metadata
    // still resolves back to the delegated task rather than to foreground work.
    rt.live.set('sess-worker', { turn: 2, userInput: true, info: replySource })
    assert.equal(rt.resolveWorkForSession('sess-worker').workId, delegated.workId)
    rt.live.set('sess-worker', { turn: 2, userInput: true })
    assert.equal(rt.resolveWorkForSession('sess-worker').workId, fgWorker.workId, 'fresh direct user input stays on foreground work')
    rt.live.set('sess-worker', { turn: 2, userInput: true, info: { kind: REPLY_KIND, coordWorkId: fgWorker.workId } })
    assert.equal(rt.resolveWorkForSession('sess-worker').workId, fgWorker.workId, 'foreground card replies stay on foreground work')
    rt.live.set('sess-worker', { turn: 2, userInput: true, info: replySource })

    // Nested delegation during the continuation binds to the delegated task work, and the
    // open child call makes the continuation wait instead of closing early.
    const nested = rt.coordDb.createWork({
      workId: 'w-card-nested',
      workRef: 'W42',
      botId: 'helper',
      kind: 'task',
      parentWorkId: rt.resolveWorkForSession('sess-worker').workId,
      sessionId: 'sess-helper',
    }).work
    rt.coordDb.createCall({
      parentWorkId: delegated.workId,
      childWorkId: nested.workId,
      callerBotId: 'worker',
      calleeBotId: 'helper',
      initialMessage: { bodyPreview: 'Nested helper step' },
    })
    assert.equal(nested.parentWorkId, delegated.workId)

    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-worker',
      turn: 2,
      reasonKind: 'completed',
      text: 'I asked Helper for the nested step.',
      info: replySource,
      hadUserMessage: true,
    })
    agentWorker.setIdle()
    assert.equal(rt.coordDb.getWork(delegated.workId).status, 'waiting', 'open nested child keeps the delegated work alive')
    rt.reconcileScheduler({ reason: 'test_card_reply_waiting_on_nested', kick: false })
    assert.equal(rt.coordDb.getWork(delegated.workId).status, 'waiting')

    rt.coordDb.settleWork({ workId: nested.workId, outcome: 'done', force: true, summary: 'Helper nested result' })
    await rt.kickScheduler({ workId: delegated.workId })
    assert.equal(agentWorker.followups.length, 1, 'nested result must wake the delegated worker')
    const wakeSource = agentWorker.followups[0].msg.source
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-worker', turn: 3 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-worker', turn: 3, source: wakeSource })
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-worker',
      turn: 3,
      reasonKind: 'completed',
      text: 'Final worker answer with Helper result',
      info: wakeSource,
      hadUserMessage: true,
    })
    await new Promise(r => setImmediate(r))

    assert.equal(rt.coordDb.getWork(delegated.workId).status, 'done', 'post-card continuation must settle cleanly as done')
    rt.reconcileScheduler({ reason: 'test_card_reply_after_done', kick: false })
    assert.equal(rt.coordDb.getWork(delegated.workId).status, 'done')
    const parentInbox = rt.coordDb.listInbox(fgMain.workId, { unreadOnly: false })
    const finalResult = parentInbox.find(m => m.payload?.replyTo === delegated.workId)
    assert.ok(finalResult, 'final delegated result must be delivered to the parent work')
    assert.match(finalResult.payload.renderedText, /\[Work #W41 completed by Builder/)
    assert.match(finalResult.payload.renderedText, /Final worker answer with Helper result/)
  })


  it('review regression real runtime: answering a delegated ask_user card re-claims the work and reconcile never strands it', async () => {
    const continuationHold = Promise.withResolvers()
    const { ctx, rt, llmCalls } = await bootRealRuntime('ask-user-card-continuation', {
      bots: {
        main: { id: 'main', name: 'Chief', parts: ['sess-main'], sessionId: 'sess-main', main: true },
        worker: { id: 'worker', name: 'Builder', parts: ['sess-worker'], sessionId: 'sess-worker' },
      },
      llmHandler(options, entry) {
        if (options.sessionId === 'sess-main') {
          if (entry.callIndex === 1) {
            return toolCallStream('tc-card-delegate', 'delegate_work', {
              to: 'Builder',
              goal: 'Ask the user before finishing the report',
            })
          }
          if (entry.callIndex === 2) return textStream('Delegated to Builder.')
          return textStream('Chief received the report.')
        }
        if (options.sessionId === 'sess-worker') {
          if (entry.callIndex === 1) {
            return toolCallStream('tc-card-ask', 'ask_user', {
              question: 'Should the report be short?',
              options: [{ label: 'Yes' }, { label: 'No' }],
            })
          }
          if (entry.callIndex === 2) return heldTextStream(continuationHold.promise, 'Final report after the user answer.')
        }
        return textStream('ok')
      },
    })

    ctx.connection ??= { fetch: { register: () => () => {} } }
    rt.pastOwners ??= new Map()
    rt.own ??= (owner, key) => owner?.[key]
    rt.ensureCapabilities ??= async () => {}
    rt.resolveAgent ??= async id => ctx.agents.get(id)
    rt.phoneServe ??= () => {}
    installChannel(rt)

    const mainAgent = ctx.agents.get('sess-main')
    mainAgent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Delegate the report' }],
      source: { kind: 'user' },
    }))

    await waitUntil(() => rt.state.questions?.['sess-worker'] !== undefined, 5_000)
    const question = rt.state.questions['sess-worker']
    const delegatedWork = await waitUntil(() => {
      const work = rt.coordDb.listWorks({ botId: 'worker', kind: 'task', limit: 5 })[0]
      return work?.status === 'waiting' ? work : undefined
    }, 5_000)

    await rt.answerQuestion('sess-worker', question.id, { selected: ['Yes'] })
    await waitUntil(() => llmCalls.filter(call => call.sessionId === 'sess-worker').length >= 2, 5_000)

    const workerEvents = ctx.agents.get('sess-worker').session.snapshotEvents()
    const answerEvent = workerEvents.find(ev => ev.type === 'user/message' && ev.data?.source?.kind === REPLY_KIND)
    assert.ok(answerEvent, 'card answer must enter the real DSH session as a reply message')
    assert.equal(answerEvent.data.source.coordWorkId, delegatedWork.workId)
    assert.equal(answerEvent.data.source.coordDirectContinuation, true)
    assert.equal(rt.coordDb.getWork(delegatedWork.workId).status, 'running', 'committed card answer must re-claim the delegated work')

    rt.reconcileScheduler({ reason: 'test_running_card_continuation', kick: false })
    assert.equal(rt.coordDb.getWork(delegatedWork.workId).status, 'running', 'mid-turn reconcile must not strand the card continuation')

    continuationHold.resolve()
    await waitUntil(() => rt.coordDb.getWork(delegatedWork.workId).status === 'done', 5_000)
    rt.reconcileScheduler({ reason: 'test_finished_card_continuation', kick: false })
    assert.equal(rt.coordDb.getWork(delegatedWork.workId).status, 'done', 'post-turn reconcile must not kill a cleanly settled card continuation')
    await waitUntil(
      () => llmCalls.some(call => call.sessionId === 'sess-main'
        && call.userTexts.some(text => text.includes('completed by Builder') && text.includes('Final report after the user answer.'))),
      5_000,
    )
  })


  it('review regression real runtime: nested delegate_work in a card continuation stays inside the delegated work chain', async () => {
    const { ctx, rt, llmCalls } = await bootRealRuntime('ask-user-nested-delegation', {
      bots: {
        main: { id: 'main', name: 'Chief', parts: ['sess-main'], sessionId: 'sess-main', main: true },
        worker: { id: 'worker', name: 'Builder', parts: ['sess-worker'], sessionId: 'sess-worker' },
        helper: { id: 'helper', name: 'Helper', parts: ['sess-helper'], sessionId: 'sess-helper' },
      },
      llmHandler(options, entry) {
        if (options.sessionId === 'sess-main') {
          if (entry.callIndex === 1) {
            return toolCallStream('tc-nested-root', 'delegate_work', {
              to: 'Builder',
              goal: 'Ask the user, then delegate one nested step',
            })
          }
          if (entry.callIndex === 2) return textStream('Delegated to Builder.')
          return textStream('Chief received the nested chain result.')
        }
        if (options.sessionId === 'sess-worker') {
          if (entry.callIndex === 1) {
            return toolCallStream('tc-nested-ask', 'ask_user', {
              question: 'May I ask Helper for one step?',
              options: [{ label: 'Yes' }, { label: 'No' }],
            })
          }
          if (entry.callIndex === 2) {
            return toolCallStream('tc-nested-child', 'delegate_work', {
              to: 'Helper',
              goal: 'Compute the nested helper step',
            })
          }
          if (entry.callIndex === 3) return textStream('I delegated the nested step to Helper.')
          return textStream('Final worker answer using the nested helper result.')
        }
        if (options.sessionId === 'sess-helper') return textStream('Nested helper result.')
        return textStream('ok')
      },
    })

    ctx.connection ??= { fetch: { register: () => () => {} } }
    rt.pastOwners ??= new Map()
    rt.own ??= (owner, key) => owner?.[key]
    rt.ensureCapabilities ??= async () => {}
    rt.resolveAgent ??= async id => ctx.agents.get(id)
    rt.phoneServe ??= () => {}
    installChannel(rt)

    ctx.agents.get('sess-main').followup(createUserMessage({
      content: [{ type: 'text', text: 'Start the nested delegation chain' }],
      source: { kind: 'user' },
    }))

    await waitUntil(() => rt.state.questions?.['sess-worker'] !== undefined, 5_000)
    const question = rt.state.questions['sess-worker']
    const delegatedWork = await waitUntil(() => {
      const work = rt.coordDb.listWorks({ botId: 'worker', kind: 'task', limit: 5 })[0]
      return work?.status === 'waiting' ? work : undefined
    }, 5_000)

    await rt.answerQuestion('sess-worker', question.id, { selected: ['Yes'] })
    const nestedWork = await waitUntil(() => rt.coordDb.listWorks({ botId: 'helper', kind: 'task', limit: 5 })[0], 5_000)
    assert.equal(nestedWork.parentWorkId, delegatedWork.workId, 'nested delegate_work must parent to the delegated task, not foreground work')
    assert.notEqual(nestedWork.parentWorkId, 'fg:worker')

    await waitUntil(() => rt.coordDb.getWork(nestedWork.workId).status === 'done', 5_000)
    await waitUntil(() => rt.coordDb.getWork(delegatedWork.workId).status === 'done', 5_000)
    rt.reconcileScheduler({ reason: 'test_nested_card_chain_done', kick: false })
    assert.equal(rt.coordDb.getWork(delegatedWork.workId).status, 'done')
    await waitUntil(
      () => llmCalls.some(call => call.sessionId === 'sess-main'
        && call.userTexts.some(text => text.includes('completed by Builder') && text.includes('Final worker answer using the nested helper result.'))),
      5_000,
    )
  })

})


describe('PR #2951 concurrency review regressions', () => {
  function bootFakeChannelHost(tag, sessionId = 'sess-worker', homeOverride) {
    const home = homeOverride ?? makeHome(tag)
    const agent = makeFakeAgent(sessionId)
    const ctx = makeFakeCtx(new Map([[sessionId, agent]]))
    ctx.connection ??= { fetch: { register: () => () => {} } }
    const rt = {
      ctx,
      home,
      live: new Map(),
      groupOwners: new Map(),
      taskOwners: new Map(),
      chatOwners: new Map([[sessionId, 'worker']]),
      pastOwners: new Map(),
      state: {
        bots: {
          main: { id: 'main', name: 'Chief', sessionId: 'sess-main', main: true },
          worker: { id: 'worker', name: 'Builder', sessionId },
        },
        rooms: {},
        exchanges: [],
        works: {},
        questions: {},
        views: {},
      },
      readOnly: () => undefined,
      warn: () => {},
      load: async () => {},
      save: async () => {},
      botOf: id => rt.state.bots[id],
      bots: () => Object.values(rt.state.bots),
      selfOf: sid => (sid === sessionId ? 'worker' : sid === 'sess-main' ? 'main' : undefined),
      chatOf: id => rt.state.bots[id]?.sessionId,
      roomOf: () => undefined,
      own: (owner, key) => owner?.[key],
      ensureCapabilities: async () => {},
      resolveAgent: async id => ctx.get('agents').get(id),
      phoneServe: () => {},
    }
    installLedger(rt)
    installCoordDb(rt)
    installAdapter(rt)
    installDelivery(rt)
    installHandoffs(rt)
    installChannel(rt)
    activeEnvs.push({ ctx, rt })
    return { home, ctx, rt, agent, sessionId }
  }

  function addCardWork(rt, { workId, sessionId, cardId, callId, status = 'waiting' }) {
    const work = rt.coordDb.createWork({
      workId,
      botId: 'worker',
      kind: 'task',
      status,
      sessionId,
    }).work
    rt.coordDb.addWait({
      workId,
      kind: 'user_question',
      targetId: `question:${cardId}`,
      required: true,
      meta: { cardKind: 'question', sessionId, questionId: cardId, callId },
    })
    return work
  }

  const waitOf = (rt, workId) => rt.coordDb.listWaits({ workId, kind: 'user_question', limit: 10 })[0]
  const pendingCount = work => work?.meta?.pendingDirectContinuations?.length ?? 0

  it('cross-card replies resolve only their exact wait, and an unpaired foreground card stays on fg work', async () => {
    const { rt, ctx, agent, sessionId } = bootFakeChannelHost('exact-card-isolation')
    const fg = rt.coordDb.ensureForegroundWork({ botId: 'worker', sessionId }).work
    const first = addCardWork(rt, { workId: 'w-card-one', sessionId, cardId: 'card-one', callId: 'call-one' })
    const second = addCardWork(rt, { workId: 'w-card-two', sessionId, cardId: 'card-two', callId: 'call-two' })

    rt.state.questions[sessionId] = {
      id: 'card-two',
      callId: 'call-two',
      question: 'Second card?',
      options: [{ label: 'Yes' }],
    }
    await rt.answerQuestion(sessionId, 'card-two', { selected: ['Yes'] })

    assert.equal(waitOf(rt, first.workId).status, 'open', 'first card wait must not be resolved by second card')
    assert.equal(waitOf(rt, second.workId).status, 'resolved')
    const delegatedReply = agent.followups.at(-1).msg.source
    assert.equal(delegatedReply.coordWorkId, second.workId)
    assert.equal(delegatedReply.coordDirectContinuation, true)

    rt.state.questions[sessionId] = {
      id: 'card-foreground',
      callId: 'call-foreground',
      question: 'Foreground card?',
      options: [{ label: 'Yes' }],
    }
    await rt.answerQuestion(sessionId, 'card-foreground', { selected: ['Yes'] })
    const foregroundMessage = agent.followups.at(-1).msg
    const foregroundReply = foregroundMessage.source
    assert.equal(foregroundReply.coordWorkId, fg.workId, 'foreground card must not bind to the older delegated wait')
    assert.notEqual(foregroundReply.coordWorkId, first.workId)
    assert.equal(waitOf(rt, first.workId).status, 'open')
    const preStep = ctx.listeners.get('agent/pre-step').find(fn => String(fn).includes('gateCoordinationStep'))
    const foregroundDecision = await preStep(
      { agent, step: 1, messages: [foregroundMessage], signal: AbortSignal.timeout(1000) },
      async () => ({ kind: 'enter', messages: [foregroundMessage] }),
    )
    assert.deepEqual(foregroundDecision, { kind: 'enter', messages: [foregroundMessage] }, 'foreground card replies need no coordination claim')

    const sharedOld = addCardWork(rt, { workId: 'w-card-shared-old', sessionId, cardId: 'card-shared-old', callId: 'call-shared' })
    const sharedCurrent = addCardWork(rt, { workId: 'w-card-shared-current', sessionId, cardId: 'card-shared-current', callId: 'call-shared' })
    rt.state.questions[sessionId] = {
      id: 'card-shared-current',
      callId: 'call-shared',
      question: 'Reused call id?',
      options: [{ label: 'Yes' }],
    }
    await rt.answerQuestion(sessionId, 'card-shared-current', { selected: ['Yes'] })
    assert.equal(waitOf(rt, sharedCurrent.workId).status, 'resolved')
    assert.equal(waitOf(rt, sharedOld.workId).status, 'open', 'a reused call id must not capture another exact card wait')
  })

  it('paused card continuations are preserved and resume before synthetic scheduler input; pre-model pause or cancel never executes them', async () => {
    const { rt, ctx, agent, sessionId } = bootFakeChannelHost('paused-card-race')
    const paused = addCardWork(rt, { workId: 'w-card-paused', sessionId, cardId: 'card-paused', callId: 'call-paused' })
    rt.coordDb.pauseWork(paused.workId, { reason: 'manual_pause' })
    rt.state.questions[sessionId] = {
      id: 'card-paused',
      callId: 'call-paused',
      question: 'Paused card?',
      options: [{ label: 'Yes' }],
    }
    await rt.answerQuestion(sessionId, 'card-paused', { selected: ['Yes'] })
    assert.equal(agent.followups.length, 0, 'paused work must not receive a live model turn')
    assert.equal(pendingCount(rt.coordDb.getWork(paused.workId)), 1, 'reply must be preserved while paused')

    rt.coordDb.resumeWork(paused.workId, { resumeChain: false })
    await rt.kickScheduler({ workId: paused.workId })
    assert.equal(agent.followups.length, 1, 'resumed continuation must be the first input dispatched')
    assert.equal(agent.followups[0].msg.source.coordWorkId, paused.workId)
    assert.match(agent.followups[0].msg.content[0].text, /answer_to_pending_question/)
    const firstSource = agent.followups[0].msg.source
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId, turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId, turn: 1, source: firstSource })
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId,
      turn: 1,
      reasonKind: 'completed',
      text: 'paused continuation done',
      info: firstSource,
      hadUserMessage: true,
    })

    // Pause after DSH enqueue but before the first model step: the pre-step gate consumes no
    // model call and re-persists the exact reply for the next resume.
    const latePaused = addCardWork(rt, { workId: 'w-card-late-pause', sessionId, cardId: 'card-late-pause', callId: 'call-late-pause' })
    rt.state.questions[sessionId] = {
      id: 'card-late-pause',
      callId: 'call-late-pause',
      question: 'Late pause?',
      options: [{ label: 'Yes' }],
    }
    await rt.answerQuestion(sessionId, 'card-late-pause', { selected: ['Yes'] })
    const lateMessage = agent.followups.at(-1).msg
    rt.coordDb.pauseWork(latePaused.workId, { reason: 'manual_pause' })
    const preStep = ctx.listeners.get('agent/pre-step').find(fn => String(fn).includes('gateCoordinationStep'))
    const pausedDecision = await preStep(
      { agent, step: 1, messages: [lateMessage], signal: AbortSignal.timeout(1000) },
      async () => ({ kind: 'enter', messages: [lateMessage] }),
    )
    assert.deepEqual(pausedDecision, { kind: 'enter', messages: [] })
    assert.equal(pendingCount(rt.coordDb.getWork(latePaused.workId)), 1, 'pre-model pause must preserve the claimed reply')

    // Terminal work is the opposite case: the stale reply is discarded rather than resurrecting it.
    const cancelled = addCardWork(rt, { workId: 'w-card-cancelled', sessionId, cardId: 'card-cancelled', callId: 'call-cancelled' })
    rt.state.questions[sessionId] = {
      id: 'card-cancelled',
      callId: 'call-cancelled',
      question: 'Cancelled card?',
      options: [{ label: 'Yes' }],
    }
    await rt.answerQuestion(sessionId, 'card-cancelled', { selected: ['Yes'] })
    const cancelledMessage = agent.followups.at(-1).msg
    rt.coordDb.stopWork(cancelled.workId, { reason: 'cancelled by test' })
    const cancelledDecision = await preStep(
      { agent, step: 1, messages: [cancelledMessage], signal: AbortSignal.timeout(1000) },
      async () => ({ kind: 'enter', messages: [cancelledMessage] }),
    )
    assert.deepEqual(cancelledDecision, { kind: 'enter', messages: [] })
    assert.equal(pendingCount(rt.coordDb.getWork(cancelled.workId)), 0, 'terminal work must drop the stale reply')
    assert.equal(rt.coordDb.getWork(cancelled.workId).status, 'stopped')
  })

  it('a continuation waits for another work\'s session claim, then owns the session and can settle done', async () => {
    const { rt, agent, sessionId } = bootFakeChannelHost('session-claim-contention')
    const busy = rt.coordDb.createWork({
      workId: 'w-session-busy',
      botId: 'worker',
      kind: 'task',
      status: 'queued',
      sessionId,
    }).work
    rt.coordDb.receiveMessage({ workId: busy.workId, kind: 'request', bodyPreview: 'busy work', wake: true })
    await rt.kickScheduler({ workId: busy.workId })
    assert.equal(agent.followups.length, 1)
    const busySource = agent.followups[0].msg.source

    const continuation = addCardWork(rt, { workId: 'w-card-contention', sessionId, cardId: 'card-contention', callId: 'call-contention' })
    rt.state.questions[sessionId] = {
      id: 'card-contention',
      callId: 'call-contention',
      question: 'Continue?',
      options: [{ label: 'Yes' }],
    }
    await rt.answerQuestion(sessionId, 'card-contention', { selected: ['Yes'] })
    assert.equal(agent.followups.length, 1, 'continuation must not bypass the busy session claim')
    assert.equal(pendingCount(rt.coordDb.getWork(continuation.workId)), 1)

    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId, turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId, turn: 1, source: busySource })
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId,
      turn: 1,
      reasonKind: 'completed',
      text: 'busy work done',
      info: busySource,
      hadUserMessage: true,
    })
    await waitUntil(() => agent.followups.length === 2, 2_000)
    const continuationSource = agent.followups[1].msg.source
    assert.equal(continuationSource.coordWorkId, continuation.workId)
    assert.equal(continuationSource.coordDirectContinuation, true)

    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId, turn: 2 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId, turn: 2, source: continuationSource })
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId,
      turn: 2,
      reasonKind: 'completed',
      text: 'continuation done',
      info: continuationSource,
      hadUserMessage: true,
    })
    await new Promise(r => setImmediate(r))
    assert.equal(rt.coordDb.getWork(continuation.workId).status, 'done')
  })


  it('cancelled card answers keep their terminal work binding and never fall back to the foreground model', async () => {
    const { rt, agent, sessionId } = bootFakeChannelHost('cancelled-card-terminal-binding')
    const foreground = rt.coordDb.ensureForegroundWork({ botId: 'worker', sessionId }).work
    const cancelled = addCardWork(rt, { workId: 'w-card-cancelled-submit', sessionId, cardId: 'card-cancelled-submit', callId: 'call-cancelled-submit' })
    rt.state.questions[sessionId] = {
      id: 'card-cancelled-submit',
      callId: 'call-cancelled-submit',
      question: 'Cancelled before answering?',
      options: [{ label: 'Yes' }],
    }
    rt.coordDb.stopWork(cancelled.workId, { reason: 'delegation cancelled' })

    const before = agent.followups.length
    await rt.answerQuestion(sessionId, 'card-cancelled-submit', { selected: ['Yes'] })

    assert.equal(agent.followups.length, before, 'cancelled card answer must not start a model turn')
    assert.equal(pendingCount(rt.coordDb.getWork(cancelled.workId)), 0, 'terminal discard leaves no pending continuation')
    assert.ok(!agent.followups.some(item => item.msg.source?.coordWorkId === foreground.workId), 'late card answer must never bind fg:<botId>')
  })

  it('continuation generations survive the pause race and a superseded delivery cannot execute twice', async () => {
    const { rt, ctx, agent, sessionId } = bootFakeChannelHost('continuation-generation-race')
    const work = addCardWork(rt, { workId: 'w-card-generation', sessionId, cardId: 'card-generation', callId: 'call-generation' })
    rt.state.questions[sessionId] = {
      id: 'card-generation',
      callId: 'call-generation',
      question: 'Continue?',
      options: [{ label: 'Yes' }],
    }

    await rt.answerQuestion(sessionId, 'card-generation', { selected: ['Yes'] })
    assert.equal(agent.followups.length, 1)
    const first = agent.followups[0].msg
    const firstToken = first.source.coordContinuationToken
    assert.ok(firstToken, 'first enqueue carries its continuation token')
    assert.equal((rt.coordDb.getWork(work.workId).meta?.pendingDirectContinuations ?? []).length, 1, 'enqueue alone must not delete the durable continuation')

    rt.coordDb.pauseWork(work.workId, { reason: 'manual_pause' })
    const preStep = ctx.listeners.get('agent/pre-step').find(fn => String(fn).includes('gateCoordinationStep'))
    const pausedDecision = await preStep(
      { agent, step: 1, messages: [first], signal: AbortSignal.timeout(1000) },
      async () => ({ kind: 'enter', messages: [first] }),
    )
    assert.deepEqual(pausedDecision, { kind: 'enter', messages: [] })
    const preserved = rt.coordDb.getWork(work.workId).meta?.pendingDirectContinuations ?? []
    assert.equal(preserved.length, 1, 'pre-step pause re-persists the answer')
    assert.notEqual(preserved[0].continuationToken, firstToken, 'pause preservation is a new generation')

    rt.coordDb.resumeWork(work.workId, { resumeChain: false })
    await rt.kickScheduler({ workId: work.workId })
    await waitUntil(() => agent.followups.length === 2, 1_000)
    const second = agent.followups[1].msg
    assert.equal(second.source.coordContinuationToken, preserved[0].continuationToken)

    const staleDecision = await preStep(
      { agent, step: 1, messages: [first], signal: AbortSignal.timeout(1000) },
      async () => ({ kind: 'enter', messages: [first] }),
    )
    assert.deepEqual(staleDecision, { kind: 'enter', messages: [] }, 'superseded first delivery is dropped, not requeued')
    assert.equal((rt.coordDb.getWork(work.workId).meta?.pendingDirectContinuations ?? []).length, 1)
    const afterStale = rt.coordDb.getWork(work.workId)
    assert.equal(afterStale.status, 'running', 'the superseded pre-step message must not release the new claim')
    assert.equal(afterStale.claimToken, second.source.coordClaimToken)
    assert.equal(afterStale.activeDeliveryKey, second.source.coordDeliveryKey)

    const currentDecision = await preStep(
      { agent, step: 1, messages: [second], signal: AbortSignal.timeout(1000) },
      async () => ({ kind: 'enter', messages: [second] }),
    )
    assert.deepEqual(currentDecision, { kind: 'enter', messages: [second] }, 'only the current generation may enter the model')
    assert.equal((rt.coordDb.getWork(work.workId).meta?.pendingDirectContinuations ?? []).length, 1, 'step/start must not retire the durable continuation before user/message is durable')

    const duplicateDecision = await preStep(
      { agent, step: 1, messages: [second], signal: AbortSignal.timeout(1000) },
      async () => ({ kind: 'enter', messages: [second] }),
    )
    assert.deepEqual(duplicateDecision, { kind: 'enter', messages: [] }, 'a duplicate pre-step copy never enters the model while the first copy is uncommitted')
    assert.equal((rt.coordDb.getWork(work.workId).meta?.pendingDirectContinuations ?? []).length, 1, 'the duplicate still leaves crash recovery evidence intact')
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId, turn: 7, source: second.source })
    await waitUntil(() => (rt.coordDb.getWork(work.workId).meta?.pendingDirectContinuations ?? []).length === 0, 1_000)
  })

  it('restart recovery repumps a continuation that was dequeued but never committed to a model step', async () => {
    const first = bootFakeChannelHost('continuation-restart-recovery')
    const { rt, agent, sessionId } = first
    const work = addCardWork(rt, { workId: 'w-card-restart-recovery', sessionId, cardId: 'card-restart-recovery', callId: 'call-restart-recovery' })
    rt.state.questions[sessionId] = {
      id: 'card-restart-recovery',
      callId: 'call-restart-recovery',
      question: 'Continue after restart?',
      options: [{ label: 'Yes' }],
    }
    await rt.answerQuestion(sessionId, 'card-restart-recovery', { selected: ['Yes'] })
    assert.equal(agent.followups.length, 1)
    const firstMessage = agent.followups[0].msg
    const token = firstMessage.source.coordContinuationToken
    const preStep = first.ctx.listeners.get('agent/pre-step').find(fn => String(fn).includes('gateCoordinationStep'))
    const stepDecision = await preStep(
      { agent, step: 1, messages: [firstMessage], signal: AbortSignal.timeout(1000) },
      async () => ({ kind: 'enter', messages: [firstMessage] }),
    )
    assert.deepEqual(stepDecision, { kind: 'enter', messages: [firstMessage] }, 'the first pre-step may enter the model')
    const durableBeforeRestart = rt.coordDb.getWork(work.workId).meta?.pendingDirectContinuations ?? []
    assert.equal(durableBeforeRestart.length, 1, 'step/start before user/message must leave the continuation durable for crash recovery')
    assert.equal(durableBeforeRestart[0].state, 'enqueued')
    rt.coordDb.close()

    const restarted = bootFakeChannelHost('continuation-restart-recovery-second', sessionId, first.home)
    await restarted.rt.scanPendingDirectContinuations()
    assert.equal(restarted.agent.followups.length, 1, 'fresh process repumps the durable continuation')
    assert.equal(restarted.agent.followups[0].msg.source.coordContinuationToken, token)
    assert.equal((restarted.rt.coordDb.getWork(work.workId).meta?.pendingDirectContinuations ?? []).length, 1)
  })

  it('late cancelled-card answers find their exact closed wait beyond 500 older card waits', async () => {
    const { rt, agent, sessionId } = bootFakeChannelHost('card-wait-history-over-500')
    const foreground = rt.coordDb.ensureForegroundWork({ botId: 'worker', sessionId }).work
    const filler = rt.coordDb.createWork({
      workId: 'w-card-history-filler',
      botId: 'worker',
      kind: 'task',
      status: 'waiting',
      sessionId,
    }).work
    for (let index = 0; index < 520; index += 1) {
      const oldCardId = `old-card-${index}`
      const added = rt.coordDb.addWait({
        workId: filler.workId,
        kind: 'user_question',
        targetId: `question:${oldCardId}`,
        required: false,
        meta: { cardKind: 'question', sessionId, questionId: oldCardId, callId: `old-call-${index}` },
      })
      rt.coordDb.resolveWait({ waitId: added.wait.waitId, status: 'cancelled', resolution: { reason: 'old' }, wake: false })
    }

    const cancelled = addCardWork(rt, { workId: 'w-card-history-target', sessionId, cardId: 'card-history-target', callId: 'call-history-target' })
    rt.state.questions[sessionId] = {
      id: 'card-history-target',
      callId: 'call-history-target',
      question: 'Cancelled after a long card history?',
      options: [{ label: 'Yes' }],
    }
    rt.coordDb.stopWork(cancelled.workId, { reason: 'delegation cancelled' })
    const exact = rt.coordDb.findUserQuestionWaitsByCard({
      cardKind: 'question',
      cardId: 'card-history-target',
      includeClosed: true,
      exactCardOnly: true,
    })
    assert.equal(exact[0]?.workId, cancelled.workId, 'SQL identity lookup must find the newest closed wait without a 500-row scan')

    const before = agent.followups.length
    await rt.answerQuestion(sessionId, 'card-history-target', { selected: ['Yes'] })
    assert.equal(agent.followups.length, before, 'the terminal card binding must discard the late answer instead of waking the foreground model')
    assert.ok(!agent.followups.some(item => item.msg.source?.coordWorkId === foreground.workId), 'the answer must never degrade to fg:<botId>')
  })

  it('startup adoption restores the continuation token so a queued card reply survives pre-step', async () => {
    const first = bootFakeChannelHost('startup-adopt-continuation-token')
    const { rt, agent, sessionId } = first
    const work = addCardWork(rt, { workId: 'w-card-adopt-token', sessionId, cardId: 'card-adopt-token', callId: 'call-adopt-token' })
    rt.state.questions[sessionId] = {
      id: 'card-adopt-token',
      callId: 'call-adopt-token',
      question: 'Restore me after restart?',
      options: [{ label: 'Yes' }],
    }
    await rt.answerQuestion(sessionId, 'card-adopt-token', { selected: ['Yes'] })
    assert.equal(agent.followups.length, 1)
    const parkedMessage = agent.followups[0].msg
    rt.coordDb.close()

    const restarted = bootFakeChannelHost('startup-adopt-continuation-token-second', sessionId, first.home)
    restarted.agent.inbox.nextTurn.push(parkedMessage)
    const recovered = restarted.rt.coordDb.getWork(work.workId)
    const adoption = await restarted.rt.adoptActiveDelivery(recovered, sessionId, { status: 'queued' })
    assert.equal(adoption.adopted, true)
    assert.equal(adoption.woken, true)
    assert.equal(restarted.agent.followups.length, 1)
    const adoptedMessage = restarted.agent.followups[0].msg
    const before = restarted.rt.coordDb.getWork(work.workId)
    const preStep = restarted.ctx.listeners.get('agent/pre-step').find(fn => String(fn).includes('gateCoordinationStep'))
    const decision = await preStep(
      { agent: restarted.agent, step: 1, messages: [adoptedMessage], signal: AbortSignal.timeout(1000) },
      async () => ({ kind: 'enter', messages: [adoptedMessage] }),
    )
    assert.deepEqual(decision, { kind: 'enter', messages: [adoptedMessage] }, 'the adopted continuation must keep its token binding and pass pre-step')
    const after = restarted.rt.coordDb.getWork(work.workId)
    assert.equal(after.status, 'running')
    assert.equal(after.claimToken, before.claimToken)
    assert.equal(after.activeDeliveryKey, before.activeDeliveryKey)
    assert.equal((after.meta?.pendingDirectContinuations ?? []).length, 1, 'pre-step still must not delete crash recovery evidence')
  })

  it('startup adoption of a pure card delivery keeps consumesInbox false and turn/yielded leaves unread inbox input unread', async () => {
    const first = bootFakeChannelHost('startup-adopt-card-consumes-inbox')
    const { rt, agent, sessionId } = first
    const work = addCardWork(rt, { workId: 'w-card-adopt-inbox-cursor', sessionId, cardId: 'card-adopt-inbox-cursor', callId: 'call-adopt-inbox-cursor' })
    const consumed = rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: 'already consumed input', wake: false })
    rt.coordDb.ackInbox(work.workId, consumed.message.seq)
    const unreadExchangeId = 'ex-card-adopt-unread-inbox'
    await rt.recordPairExchange({
      id: unreadExchangeId,
      from: 'main',
      to: 'worker',
      role: 'request',
      text: 'still unread input',
      sessionId,
      delivered: false,
    })
    const unread = rt.coordDb.receiveMessage({
      workId: work.workId,
      kind: 'request',
      bodyPreview: 'still unread input',
      wake: false,
      payload: { pairExchange: { id: unreadExchangeId, from: 'main', to: 'worker' } },
    })
    rt.coordDb.markDelivered(work.workId, unread.message.seq)
    rt.state.questions[sessionId] = {
      id: 'card-adopt-inbox-cursor',
      callId: 'call-adopt-inbox-cursor',
      question: 'Do not consume inbox input?',
      options: [{ label: 'Yes' }],
    }
    await rt.answerQuestion(sessionId, 'card-adopt-inbox-cursor', { selected: ['Yes'] })
    assert.equal((rt.ledger.records('pair-main-worker') ?? []).some(record => record.event === 'delivered' && record.id === unreadExchangeId), false, 'before restart')
    assert.equal(agent.followups.length, 1)
    const parkedMessage = agent.followups[0].msg
    assert.equal(rt.coordDb.getWork(work.workId).meta?.activeDelivery?.consumesInbox, false)
    rt.coordDb.close()

    const restarted = bootFakeChannelHost('startup-adopt-card-consumes-inbox-second', sessionId, first.home)
    assert.equal(restarted.rt.coordDb.getWork(work.workId).meta?.activeDelivery?.consumesInbox, false)
    assert.equal(restarted.rt.coordDb.getWork(work.workId).meta?.activeDelivery?.idempotencyKey, restarted.rt.coordDb.getWork(work.workId).activeDeliveryKey)
    restarted.agent.inbox.nextTurn.push(parkedMessage)
    const adoption = await restarted.rt.adoptActiveDelivery(restarted.rt.coordDb.getWork(work.workId), sessionId, { status: 'queued' })
    assert.equal(adoption.adopted, true)
    const adoptedMessage = restarted.agent.followups[0].msg
    restarted.rt.notifyTurnLifecycle({ type: 'turn/started', sessionId, turn: 3 })
    restarted.rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId, turn: 3, source: adoptedMessage.source })
    restarted.rt.notifyTurnLifecycle({
      type: 'turn/yielded',
      sessionId,
      turn: 3,
      reasonKind: 'yielded',
      text: 'waiting for more input',
      info: adoptedMessage.source,
      hadUserMessage: true,
    })
    await new Promise(resolve => setImmediate(resolve))
    const unreadRows = restarted.rt.coordDb.listInbox(work.workId, { unreadOnly: true, includeNotes: false })
    assert.deepEqual(unreadRows.map(row => row.seq), [unread.message.seq], 'a pure card continuation must never ack unread coordination inbox input')
    const directGuardExchangeId = 'ex-card-adopt-direct-ledger-guard'
    await restarted.rt.recordPairExchange({
      id: directGuardExchangeId,
      from: 'main',
      to: 'worker',
      role: 'request',
      text: 'direct ledger guard input',
      sessionId,
      delivered: false,
    })
    const directGuardUnread = restarted.rt.coordDb.receiveMessage({
      workId: work.workId,
      kind: 'request',
      bodyPreview: 'direct ledger guard input',
      wake: false,
      payload: { pairExchange: { id: directGuardExchangeId, from: 'main', to: 'worker' } },
    })
    restarted.rt.markWorkDeliveredPairs(restarted.rt.coordDb.getWork(work.workId), 0, sessionId)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((restarted.rt.ledger.records('pair-main-worker') ?? []).some(record => record.event === 'delivered' && record.id === directGuardExchangeId), false,
      'consumesInbox=false must not let a zero throughSeq fall back to the old delivered watermark')
    assert.equal(restarted.rt.coordDb.listInbox(work.workId, { unreadOnly: true, includeNotes: false }).some(row => row.seq === directGuardUnread.message.seq), true,
      'the guarded inbox row remains unread')
  })

  it('real DSH retires a direct continuation only after the session write checkpoint completes', async () => {
    const idempotencyKey = 'coord-direct:real-flush-checkpoint'
    const modelHold = Promise.withResolvers()
    let sawUserMessage = false
    let checkpointHeld = false
    const checkpointHold = Promise.withResolvers()
    const { ctx, rt } = await bootRealRuntime('direct-continuation-flush-checkpoint', {
      bots: {
        main: { id: 'main', name: 'Chief', parts: ['sess-main'], sessionId: 'sess-main', main: true },
        worker: { id: 'worker', name: 'Builder', parts: ['sess-worker'], sessionId: 'sess-worker' },
      },
      llmHandler: () => heldTextStream(modelHold.promise, 'continuation done'),
    })
    ctx.on('session/event', (session, event) => {
      if (session.id === 'sess-worker' && event.type === 'user/message' && event.data?.source?.idempotencyKey === idempotencyKey) {
        sawUserMessage = true
      }
    })
    ctx.on('session/flush', (session) => {
      if (session.id === 'sess-worker' && sawUserMessage && !checkpointHeld) {
        checkpointHeld = true
        return checkpointHold.promise
      }
    })
    const work = rt.coordDb.createWork({
      workId: 'w-card-real-flush-checkpoint',
      botId: 'worker',
      kind: 'task',
      status: 'waiting',
      sessionId: 'sess-worker',
    }).work
    await rt.sendDirectContinuation({
      sessionId: 'sess-worker',
      workId: work.workId,
      idempotencyKey,
      content: [{ type: 'text', text: 'Yes, continue' }],
      source: { kind: REPLY_KIND, coordWaitTarget: 'question:q-real-flush' },
    })

    await waitUntil(() => checkpointHeld, 2_000)
    assert.equal((rt.coordDb.getWork(work.workId).meta?.pendingDirectContinuations ?? []).length, 1,
      'user/message in memory must not retire SQLite recovery evidence before flush completion')
    checkpointHold.resolve()
    await waitUntil(() => (rt.coordDb.getWork(work.workId).meta?.pendingDirectContinuations ?? []).length === 0, 2_000)
    modelHold.resolve()
  })

  it('real DSH keeps direct continuation recovery evidence when the write checkpoint fails', async () => {
    const idempotencyKey = 'coord-direct:real-flush-failure'
    const modelHold = Promise.withResolvers()
    let sawUserMessage = false
    let flushFailed = false
    const { ctx, rt } = await bootRealRuntime('direct-continuation-flush-failure', {
      bots: {
        main: { id: 'main', name: 'Chief', parts: ['sess-main'], sessionId: 'sess-main', main: true },
        worker: { id: 'worker', name: 'Builder', parts: ['sess-worker'], sessionId: 'sess-worker' },
      },
      llmHandler: () => heldTextStream(modelHold.promise, 'continuation done'),
    })
    ctx.on('session/event', (session, event) => {
      if (session.id === 'sess-worker' && event.type === 'user/message' && event.data?.source?.idempotencyKey === idempotencyKey) {
        sawUserMessage = true
      }
    })
    ctx.on('session/flush', (session) => {
      if (session.id === 'sess-worker' && sawUserMessage && !flushFailed) {
        flushFailed = true
        throw new Error('test checkpoint failure')
      }
    })
    const work = rt.coordDb.createWork({
      workId: 'w-card-real-flush-failure',
      botId: 'worker',
      kind: 'task',
      status: 'waiting',
      sessionId: 'sess-worker',
    }).work
    await rt.sendDirectContinuation({
      sessionId: 'sess-worker',
      workId: work.workId,
      idempotencyKey,
      content: [{ type: 'text', text: 'Yes, continue' }],
      source: { kind: REPLY_KIND, coordWaitTarget: 'question:q-real-flush-failure' },
    })

    await waitUntil(() => flushFailed, 2_000)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((rt.coordDb.getWork(work.workId).meta?.pendingDirectContinuations ?? []).length, 1,
      'a failed durability checkpoint must keep the SQLite recovery row for replay')
    modelHold.resolve()
  })

  async function prepareSupersededContinuation(tag) {
    const { rt, ctx, agent, sessionId } = bootFakeChannelHost(tag)
    const work = addCardWork(rt, { workId: `w-card-${tag}`, sessionId, cardId: `card-${tag}`, callId: `call-${tag}` })
    rt.state.questions[sessionId] = {
      id: `card-${tag}`,
      callId: `call-${tag}`,
      question: 'Continue?',
      options: [{ label: 'Yes' }],
    }
    await rt.answerQuestion(sessionId, `card-${tag}`, { selected: ['Yes'] })
    const first = agent.followups[0].msg
    const preStep = ctx.listeners.get('agent/pre-step').find(fn => String(fn).includes('gateCoordinationStep'))
    rt.coordDb.pauseWork(work.workId, { reason: 'manual_pause' })
    await preStep(
      { agent, step: 1, messages: [first], signal: AbortSignal.timeout(1000) },
      async () => ({ kind: 'enter', messages: [first] }),
    )
    const preserved = rt.coordDb.getWork(work.workId).meta?.pendingDirectContinuations ?? []
    rt.coordDb.resumeWork(work.workId, { resumeChain: false })
    await rt.kickScheduler({ workId: work.workId })
    await waitUntil(() => agent.followups.length === 2, 1_000)
    const second = agent.followups[1].msg
    return { rt, ctx, agent, sessionId, work, first, second, preserved, preStep }
  }

  it('pre-step rejects an old continuation without overwriting the current SQLite generation', async () => {
    const { rt, agent, work, first, second, preserved, preStep } = await prepareSupersededContinuation('old-first-generation')
    const decision = await preStep(
      { agent, step: 1, messages: [first], signal: AbortSignal.timeout(1000) },
      async () => ({ kind: 'enter', messages: [first] }),
    )
    assert.deepEqual(decision, { kind: 'enter', messages: [] })
    const after = rt.coordDb.getWork(work.workId)
    assert.equal((after.meta?.pendingDirectContinuations ?? [])[0]?.continuationToken, preserved[0].continuationToken,
      'the old message must not replace the current pending continuation token')
    assert.equal(after.status, 'running')
    assert.equal(after.claimToken, second.source.coordClaimToken)
    assert.equal(after.activeDeliveryKey, second.source.coordDeliveryKey)
    assert.equal(rt.hasActiveWorkClaim(work.workId, second.source.coordClaimToken), true)
  })

  it('pre-step checks every batched continuation instead of letting stale copies hitchhike', async () => {
    const { rt, agent, work, first, second, preserved, preStep } = await prepareSupersededContinuation('batch-hitchhike')
    const decision = await preStep(
      { agent, step: 1, messages: [second, first], signal: AbortSignal.timeout(1000) },
      async () => ({ kind: 'enter', messages: [second, first] }),
    )
    assert.deepEqual(decision, { kind: 'enter', messages: [second] }, 'the current copy may enter but the old copy is filtered out')
    const after = rt.coordDb.getWork(work.workId)
    assert.equal((after.meta?.pendingDirectContinuations ?? [])[0]?.continuationToken, preserved[0].continuationToken)
    assert.equal(after.claimToken, second.source.coordClaimToken)
  })

  it('filtering a duplicate continuation never clears the accepted active claim', async () => {
    const { rt, agent, work, second, preStep } = await prepareSupersededContinuation('duplicate-keeps-claim')
    const firstDecision = await preStep(
      { agent, step: 1, messages: [second], signal: AbortSignal.timeout(1000) },
      async () => ({ kind: 'enter', messages: [second] }),
    )
    assert.deepEqual(firstDecision, { kind: 'enter', messages: [second] })
    const duplicateDecision = await preStep(
      { agent, step: 1, messages: [second], signal: AbortSignal.timeout(1000) },
      async () => ({ kind: 'enter', messages: [second] }),
    )
    assert.deepEqual(duplicateDecision, { kind: 'enter', messages: [] })
    const after = rt.coordDb.getWork(work.workId)
    assert.equal(after.status, 'running', 'the duplicate must not yield the running work')
    assert.equal(after.claimToken, second.source.coordClaimToken)
    assert.equal(after.activeDeliveryKey, second.source.coordDeliveryKey)
    assert.equal(rt.hasActiveWorkClaim(work.workId, second.source.coordClaimToken), true,
      'the accepted in-memory session claim must survive duplicate filtering')
  })

  it('terminal settlement clears pending direct continuations', async () => {
    const { rt, agent, sessionId } = bootFakeChannelHost('terminal-clears-pending-continuation')
    const work = addCardWork(rt, { workId: 'w-card-terminal-pending', sessionId, cardId: 'card-terminal-pending', callId: 'call-terminal-pending' })
    rt.coordDb.pauseWork(work.workId, { reason: 'manual_pause' })
    rt.state.questions[sessionId] = {
      id: 'card-terminal-pending',
      callId: 'call-terminal-pending',
      question: 'Held?',
      options: [{ label: 'Yes' }],
    }
    await rt.answerQuestion(sessionId, 'card-terminal-pending', { selected: ['Yes'] })
    assert.equal(pendingCount(rt.coordDb.getWork(work.workId)), 1)
    rt.coordDb.settleWork({ workId: work.workId, outcome: 'failed', force: true, error: { code: 'test/failed', message: 'terminal cleanup' } })
    assert.equal(pendingCount(rt.coordDb.getWork(work.workId)), 0)
    assert.equal(agent.followups.length, 0)
  })


  async function bootTurnsRetryHost(tag) {
    const home = makeHome(tag)
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: ['main'],
      bots: {
        main: { id: 'main', name: 'Chief', sessionId: 'sess-main', createdAt: 1 },
        worker: { id: 'worker', name: 'Builder', sessionId: 'sess-worker', createdAt: 2 },
      },
      rooms: {},
      agents: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
      prefs: {},
      revision: 0,
    }))
    const agents = new Map()
    const agentOf = (sessionId) => {
      if (!agents.has(sessionId)) {
        const calls = []
        agents.set(sessionId, {
          id: sessionId,
          session: { id: sessionId, requestHeader: () => undefined, snapshotEvents: () => [] },
          status: 'idle',
          calls,
          inbox: { nextStep: [], nextTurn: [], remove: () => false },
          followup(message) { calls.push(message); this.inbox.nextTurn.push(message) },
          steer(message) { calls.push(message); this.inbox.nextStep.push(message) },
          cancel() {},
        })
      }
      return agents.get(sessionId)
    }
    const ctx = fakeContext({ services: { agents } })
    Object.assign(ctx, {
      llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
      workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
      sessionController: {
        create: async () => ({ sessionId: 's1' }),
        resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
        selectModel: async () => {},
        page: async () => ({ records: [], hasMore: false }),
        inspect: async () => ({ events: [] }),
      },
      sessionTitle: { rename: async () => {} },
      sessions: { flush: async () => {} },
    })
    const rt = createRuntime(ctx, { home })
    await rt.adoptLiveWork()
    let seq = 0
    const emit = (sessionId, type, data) => {
      const session = agents.get(sessionId)?.session ?? { id: sessionId }
      for (const listener of ctx.listeners.get('session/event') ?? []) {
        if (listener.length >= 2) listener(session, { type, seq: ++seq, data })
      }
    }
    const run = (sessionId, turn, message) => {
      emit(sessionId, 'turn/start', { turn })
      emit(sessionId, 'user/message', { content: message.content, source: message.source })
    }
    activeEnvs.push({ ctx, rt })
    return { home, ctx, rt, agents, agentOf, emit, run }
  }

  async function startRetryableWork(host, workId) {
    const work = host.rt.coordDb.createWork({
      workId,
      botId: 'worker',
      kind: 'task',
      status: 'queued',
      sessionId: 'sess-worker',
    }).work
    host.rt.coordDb.receiveMessage({ workId, kind: 'request', bodyPreview: 'retryable work', wake: true })
    await host.rt.kickScheduler({ workId })
    const first = host.agentOf('sess-worker').calls[0]
    assert.ok(first, 'initial coordination delivery must be queued')
    host.run('sess-worker', 1, first)
    host.emit('sess-worker', 'assistant/message', {
      message: { content: [{ type: 'text', text: 'Checking now.\n<tool_call>\n<function=pwsh>\n<parameter=command>\nls\n</parameter>\n</function>\n</tool_call>' }] },
    })
    host.emit('sess-worker', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    await waitUntil(() => host.agentOf('sess-worker').calls.length === 2, 2_000)
    return { work, first, retry: host.agentOf('sess-worker').calls[1] }
  }

  it('auto-retry preserves coordination ownership and the retry turn settles the work done', async () => {
    const host = await bootTurnsRetryHost('auto-retry-claim-handoff')
    const { work, first, retry } = await startRetryableWork(host, 'w-retry-owned')
    assert.equal(retry.source.coordWorkId, work.workId)
    assert.equal(retry.source.coordThroughSeq, first.source.coordThroughSeq)
    assert.equal(retry.source.retried, true)

    host.run('sess-worker', 2, retry)
    host.emit('sess-worker', 'assistant/message', { message: { content: [{ type: 'text', text: 'Retry finished the work.' }] } })
    host.emit('sess-worker', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
    await waitUntil(() => host.rt.coordDb.getWork(work.workId).status === 'done', 2_000)
  })

  it('auto-retry dispatch failure fails the claimed work instead of stranding it running', async () => {
    const host = await bootTurnsRetryHost('auto-retry-dispatch-failure')
    const work = host.rt.coordDb.createWork({
      workId: 'w-retry-dispatch-fails',
      botId: 'worker',
      kind: 'task',
      status: 'queued',
      sessionId: 'sess-worker',
    }).work
    host.rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: 'retryable work', wake: true })
    await host.rt.kickScheduler({ workId: work.workId })
    const first = host.agentOf('sess-worker').calls[0]
    host.run('sess-worker', 1, first)
    host.rt.resolveAgent = async () => { throw Object.assign(new Error('agent offline'), { code: 'EIO' }) }
    host.emit('sess-worker', 'assistant/message', {
      message: { content: [{ type: 'text', text: 'Checking now.\n<tool_call>\n<function=pwsh>\n<parameter=command>\nls\n</parameter>\n</function>\n</tool_call>' }] },
    })
    host.emit('sess-worker', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    await waitUntil(() => host.rt.coordDb.getWork(work.workId).status === 'failed', 2_000)
    assert.notEqual(host.rt.coordDb.getWork(work.workId).status, 'running')
  })

  it('auto-retry dispatch failure never overwrites a user-paused work', async () => {
    const host = await bootTurnsRetryHost('auto-retry-user-pause-race')
    const work = host.rt.coordDb.createWork({
      workId: 'w-retry-paused-race',
      botId: 'worker',
      kind: 'task',
      status: 'queued',
      sessionId: 'sess-worker',
    }).work
    host.rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: 'retryable work', wake: true })
    await host.rt.kickScheduler({ workId: work.workId })
    const first = host.agentOf('sess-worker').calls[0]
    host.run('sess-worker', 1, first)

    const originalDeliver = host.rt.deliver
    let rejectRetry
    host.rt.deliver = (args) => {
      if (args?.retried === true) return new Promise((_, reject) => { rejectRetry = reject })
      return originalDeliver(args)
    }
    host.emit('sess-worker', 'assistant/message', {
      message: { content: [{ type: 'text', text: 'Checking now.\n<tool_call>\n<function=pwsh>\n<parameter=command>\nls\n</parameter>\n</function>\n</tool_call>' }] },
    })
    host.emit('sess-worker', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    await waitUntil(() => rejectRetry !== undefined, 2_000)

    host.rt.coordDb.pauseWork(work.workId, { reason: 'manual_pause' })
    rejectRetry(Object.assign(new Error('agent offline'), { code: 'EIO' }))
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))

    const latest = host.rt.coordDb.getWork(work.workId)
    assert.equal(latest.status, 'paused', 'late retry failure must not overwrite the user pause')
    assert.equal(latest.pauseReason, 'manual_pause')
  })

  it('superseded auto-retry failure never yields the replacement claim', async () => {
    const host = await bootTurnsRetryHost('superseded-retry-keeps-new-claim')
    const work = host.rt.coordDb.createWork({
      workId: 'w-retry-superseded-claim',
      botId: 'worker',
      kind: 'task',
      status: 'queued',
      sessionId: 'sess-worker',
    }).work
    host.rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: 'retryable work', wake: true })
    await host.rt.kickScheduler({ workId: work.workId })
    const first = host.agentOf('sess-worker').calls[0]
    host.run('sess-worker', 1, first)

    const originalDeliver = host.rt.deliver
    let rejectRetry
    host.rt.deliver = (args) => {
      if (args?.retried === true) return new Promise((_, reject) => { rejectRetry = reject })
      return originalDeliver(args)
    }
    host.emit('sess-worker', 'assistant/message', {
      message: { content: [{ type: 'text', text: 'Checking now.\n<tool_call>\n<function=pwsh>\n<parameter=command>\nls\n</parameter>\n</function>\n</tool_call>' }] },
    })
    host.emit('sess-worker', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    await waitUntil(() => rejectRetry !== undefined, 2_000)

    host.rt.coordDb.pauseWork(work.workId, { reason: 'manual_pause' })
    host.rt.coordDb.resumeWork(work.workId, { resumeChain: false })
    await host.rt.kickScheduler({ workId: work.workId })
    const replacement = host.agentOf('sess-worker').calls.at(-1)
    assert.ok(replacement, 'resuming must dispatch a replacement delivery')
    assert.notEqual(replacement.source.coordClaimToken, first.source.coordClaimToken)
    assert.notEqual(replacement.source.coordDeliveryKey, first.source.coordDeliveryKey)
    const protectedClaim = replacement.source.coordClaimToken
    const protectedDelivery = replacement.source.coordDeliveryKey

    rejectRetry(Object.assign(new Error('old retry dispatch offline'), { code: 'EIO' }))
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))

    const latest = host.rt.coordDb.getWork(work.workId)
    assert.equal(latest.status, 'running', 'the replacement generation must remain claimed and running')
    assert.equal(latest.claimToken, protectedClaim)
    assert.equal(latest.activeDeliveryKey, protectedDelivery)
  })

  it('batch provider failure builds each sibling result header and replyTo from that sibling work', async () => {
    const home = makeHome('batch-failure-attribution')
    const agentOne = makeFakeAgent('sess-w1')
    const ctx = makeFakeCtx(new Map([['sess-w1', agentOne]]))
    const rt = {
      ctx,
      home,
      live: new Map(),
      groupOwners: new Map(),
      taskOwners: new Map(),
      state: {
        bots: {
          main: { id: 'main', name: 'Chief', sessionId: 'sess-main', main: true },
          worker: { id: 'worker', name: 'Builder', sessionId: 'sess-w1' },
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
      roomOf: () => undefined,
      resolveAgent: async id => ctx.get('agents').get(id),
    }
    installLedger(rt)
    installCoordDb(rt)
    installAdapter(rt)
    installDelivery(rt)
    installHandoffs(rt)
    activeEnvs.push({ ctx, rt })

    const parent = rt.coordDb.createWork({ workId: 'w-batch-parent', botId: 'main', kind: 'task', status: 'waiting', sessionId: 'sess-main' }).work
    const active = rt.coordDb.createWork({ workId: 'w-batch-active', workRef: 'W101', botId: 'worker', kind: 'task', status: 'queued', parentWorkId: parent.workId, sessionId: 'sess-w1' }).work
    rt.coordDb.createCall({ parentWorkId: parent.workId, childWorkId: active.workId, callerBotId: 'main', calleeBotId: 'worker', initialMessage: { bodyPreview: 'active task' } })
    await rt.kickScheduler({ workId: active.workId })
    assert.equal(agentOne.followups.length, 1)
    const activeSource = agentOne.followups[0].msg.source

    const sibling = rt.coordDb.createWork({ workId: 'w-batch-sibling', workRef: 'W102', botId: 'worker', kind: 'task', status: 'queued', parentWorkId: parent.workId, sessionId: 'sess-w2' }).work
    rt.coordDb.createCall({ parentWorkId: parent.workId, childWorkId: sibling.workId, callerBotId: 'main', calleeBotId: 'worker', initialMessage: { bodyPreview: 'sibling task' } })

    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-w1', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-w1', turn: 1, source: activeSource })
    rt.notifyTurnLifecycle({
      type: 'turn/failed',
      sessionId: 'sess-w1',
      turn: 1,
      reasonKind: 'error',
      failure: { code: 'LOCAL_AGENT_QUOTA', message: 'quota exhausted' },
      text: '',
      info: activeSource,
      hadUserMessage: true,
      toolCount: 0,
    })

    assert.equal(rt.coordDb.getWork(sibling.workId).status, 'failed')
    const parentRows = rt.coordDb.listInbox(parent.workId, { unreadOnly: false })
    const siblingResult = parentRows.find(row => row.payload?.replyTo === sibling.workId)
    assert.ok(siblingResult, 'sibling failure result must reply to the sibling work itself')
    assert.equal(siblingResult.payload.source.replyTo, sibling.workId)
    assert.equal(siblingResult.payload.workRef, 'W102')
    assert.match(siblingResult.payload.renderedText, /\[Work #W102 failed/)
    assert.doesNotMatch(siblingResult.payload.renderedText, /\[Work #W101 failed/)
  })

  it('stale copy sharing the same continuationToken with an older claimToken never rotates SQLite or drops the resumed copy', async () => {
    const first = bootFakeChannelHost('stale-same-continuation-token-race')
    const { rt, agent, sessionId } = first
    const work = addCardWork(rt, { workId: 'w-card-same-cont-token', sessionId, cardId: 'card-same-cont-token', callId: 'call-same-cont-token' })
    rt.state.questions[sessionId] = {
      id: 'card-same-cont-token',
      callId: 'call-same-cont-token',
      question: 'Continue after restart?',
      options: [{ label: 'Proceed' }],
    }

    await rt.answerQuestion(sessionId, 'card-same-cont-token', { selected: ['Proceed'] })
    assert.equal(agent.followups.length, 1)
    const staleCopy = agent.followups[0].msg
    const sharedContToken = staleCopy.source.coordContinuationToken
    const oldClaimToken = staleCopy.source.coordClaimToken
    assert.ok(sharedContToken)
    assert.ok(oldClaimToken)

    // Pause before pre-step ever runs, then restart from the persisted SQLite snapshot
    // and resume: the fresh process reuses sharedContToken under a brand-new claimToken.
    rt.coordDb.pauseWork(work.workId, { reason: 'manual_pause_before_restart' })
    rt.coordDb.close()

    const restarted = bootFakeChannelHost('stale-same-continuation-token-race-second', sessionId, first.home)
    restarted.rt.coordDb.resumeWork(work.workId, { resumeChain: false })
    await restarted.rt.scanPendingDirectContinuations()
    assert.equal(restarted.agent.followups.length, 1, 'resumed process must repump the durable continuation')
    const currentCopy = restarted.agent.followups[0].msg
    assert.equal(currentCopy.source.coordContinuationToken, sharedContToken, 'resumed redispatch shares the persisted continuationToken')
    assert.notEqual(currentCopy.source.coordClaimToken, oldClaimToken, 'resumed redispatch holds a fresh claimToken')

    const preStep = restarted.ctx.listeners.get('agent/pre-step').find(fn => String(fn).includes('gateCoordinationStep'))
    const staleDecision = await preStep(
      { agent: restarted.agent, step: 1, messages: [staleCopy], signal: AbortSignal.timeout(1000) },
      async () => ({ kind: 'enter', messages: [staleCopy] }),
    )
    assert.deepEqual(staleDecision, { kind: 'enter', messages: [] }, 'stale copy with older claimToken must be dropped')
    const pendingAfterStale = restarted.rt.coordDb.getWork(work.workId).meta?.pendingDirectContinuations ?? []
    assert.equal(pendingAfterStale.length, 1)
    assert.equal(pendingAfterStale[0].continuationToken, sharedContToken, 'stale copy must not rotate the active pending continuationToken')
    assert.equal(restarted.rt.coordDb.getWork(work.workId).claimToken, currentCopy.source.coordClaimToken, 'stale copy must not disturb the active claim')

    const currentDecision = await preStep(
      { agent: restarted.agent, step: 1, messages: [currentCopy], signal: AbortSignal.timeout(1000) },
      async () => ({ kind: 'enter', messages: [currentCopy] }),
    )
    assert.deepEqual(currentDecision, { kind: 'enter', messages: [currentCopy] }, 'current copy with matching claimToken must still be accepted cleanly')
  })

  it('auto-retry post-enqueue flush error (error.delivered === true) retains the claim instead of settling failed', async () => {
    const host = await bootTurnsRetryHost('retry-post-enqueue-flush-error')
    const work = host.rt.coordDb.createWork({
      workId: 'w-retry-delivered-child',
      botId: 'worker',
      kind: 'task',
      status: 'queued',
      sessionId: 'sess-worker',
    }).work
    host.rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: 'run report', wake: true })

    await host.rt.kickScheduler({ workId: work.workId })
    const agent = host.agentOf('sess-worker')
    assert.equal(agent.calls.length, 1)
    const first = agent.calls[0]
    const activeClaimToken = first.source.coordClaimToken
    const activeDeliveryKey = first.source.coordDeliveryKey
    host.run('sess-worker', 1, first)

    // Simulate `deliver()` succeeding at enqueue but failing on the post-enqueue session flush
    // (`deliver` tags that rejection with `error.delivered = true`).
    const originalFlush = host.ctx.sessions.flush
    host.ctx.sessions.flush = async () => {
      throw Object.assign(new Error('disk flush timeout'), { code: 'EIO' })
    }
    try {
      host.emit('sess-worker', 'assistant/message', {
        message: { content: [{ type: 'text', text: 'Checking now.\n<tool_call>\n<function=pwsh>\n<parameter=command>\nls\n</parameter>\n</function>\n</tool_call>' }] },
      })
      host.emit('sess-worker', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
      await waitUntil(() => agent.calls.length === 2, 2_000)
      await new Promise(resolve => setImmediate(resolve))
      await new Promise(resolve => setImmediate(resolve))
    } finally {
      host.ctx.sessions.flush = originalFlush
    }

    const afterFlushErr = host.rt.coordDb.getWork(work.workId)
    const retryMsg = agent.calls[1]
    assert.equal(afterFlushErr.status, 'running', 'post-enqueue flush failure must not force-fail the work')
    assert.equal(afterFlushErr.claimToken, activeClaimToken)
    assert.notEqual(retryMsg.source.idempotencyKey, activeDeliveryKey)
    assert.equal(afterFlushErr.activeDeliveryKey, retryMsg.source.idempotencyKey, 'retry must rotate activeDeliveryKey to the queued retry key')

    // The already-queued retry turn still executes and settles the work as done.
    host.run('sess-worker', 2, retryMsg)
    host.emit('sess-worker', 'assistant/message', {
      message: { content: [{ type: 'text', text: 'Report complete' }] },
    })
    host.emit('sess-worker', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
    await waitUntil(() => host.rt.coordDb.getWork(work.workId).status === 'done', 2_000)
  })

  it('cancelling a delegated work aborts a running card-continuation retry turn, while a superseded retry never grants cancel authority', async () => {
    const host = await bootTurnsRetryHost('card-retry-cancel-authority')
    const sessionId = 'sess-worker'
    const agent = host.agentOf(sessionId)
    const work = addCardWork(host.rt, { workId: 'w-card-retry-cancel', sessionId, cardId: 'card-retry-cancel', callId: 'call-retry-cancel' })
    let cancelCalls = 0
    agent.cancel = () => { cancelCalls += 1 }

    // Resolve the question wait and claim via direct continuation (the same path answerQuestion uses).
    host.rt.coordDb.resolveWait({ waitId: waitOf(host.rt, work.workId).waitId, resolution: { selected: ['Yes'] } })
    const sent = await host.rt.sendDirectContinuation({
      sessionId,
      workId: work.workId,
      coordWaitTarget: 'question:card-retry-cancel',
      content: [{ type: 'text', text: 'User chose Yes' }],
      source: { kind: REPLY_KIND, cardId: 'card-retry-cancel' },
      idempotencyKey: 'card-answer:card-retry-cancel',
    })
    assert.equal(sent.sent, true)
    assert.equal(agent.calls.length, 1)
    const cardMsg = agent.calls[0]
    assert.equal(cardMsg.source.coordDeliveryKey, 'card-answer:card-retry-cancel')

    // Turn 1 writes a tool call as text -> triggers auto-retry with a fresh rotated deliveryKey
    // while carrying `coordClaimToken`.
    host.run(sessionId, 1, cardMsg)
    host.emit(sessionId, 'assistant/message', {
      message: { content: [{ type: 'text', text: 'Checking now.\n<tool_call>\n<function=pwsh>\n<parameter=command>\nls\n</parameter>\n</function>\n</tool_call>' }] },
    })
    host.emit(sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    await waitUntil(() => agent.calls.length === 2, 2_000)
    const retryMsg = agent.calls[1]
    assert.notEqual(retryMsg.source.idempotencyKey, cardMsg.source.coordDeliveryKey, 'card retry carries a fresh send idempotencyKey')
    assert.equal(retryMsg.source.coordDeliveryKey, retryMsg.source.idempotencyKey, 'retry rotates coordDeliveryKey to match the new delivery attempt')
    assert.equal(host.rt.coordDb.getWork(work.workId).activeDeliveryKey, retryMsg.source.idempotencyKey)
    assert.equal(retryMsg.source.coordClaimToken, cardMsg.source.coordClaimToken)

    // Turn 2 (the retry turn) starts and commits its user/message while the agent is actively running.
    agent.status = 'running'
    host.run(sessionId, 2, retryMsg)

    // Cancelling the work while Turn 2 is running MUST cancel the live agent turn.
    await host.rt.abortWorkExecution({ workId: work.workId, sessionId }, { reason: 'user cancelled' })
    assert.equal(cancelCalls, 1, 'cancelling must abort the running card-continuation retry turn')
    assert.equal(host.rt.coordDb.getWork(work.workId).status, 'stopped')
    host.emit(sessionId, 'turn/end', { turn: 2, reason: { kind: 'aborted' } })
    agent.status = 'idle'

    // Now verify that a superseded retry (stale coordClaimToken) committing on a newer turn
    // does NOT grant cancellation authority over a replacement claim on the same session.
    const work2 = host.rt.coordDb.createWork({ workId: 'w-card-retry-replacement', botId: 'worker', kind: 'task', status: 'queued', sessionId }).work
    host.rt.coordDb.receiveMessage({ workId: work2.workId, kind: 'request', bodyPreview: 'new task', wake: true })
    await host.rt.kickScheduler({ workId: work2.workId })
    const replacementMsg = agent.calls.at(-1)
    assert.equal(replacementMsg.source.coordWorkId, work2.workId)

    agent.status = 'running'
    host.run(sessionId, 3, {
      content: 'stale retry',
      source: {
        ...retryMsg.source,
        coordWorkId: work2.workId,
        coordDeliveryKey: replacementMsg.source.coordDeliveryKey,
        coordClaimToken: 'stale-claim-token',
      },
    })
    await host.rt.abortWorkExecution({ workId: work2.workId, sessionId }, { reason: 'user cancelled replacement' })
    assert.equal(cancelCalls, 1, 'superseded retry with mismatched claimToken must not grant cancel authority over the live turn')
  })

  it('real DSH reload during a running card-continuation retry keeps the work running instead of settling from turn 1', async () => {
    const retryModelHold = Promise.withResolvers()
    let callCount = 0
    const home = makeHome('card-retry-reload-running')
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
    ctx.llm.registerAdapter(['mock'], new RecordingStreamAdapter(llmCalls, () => {
      callCount += 1
      if (callCount === 1) {
        return textStream('Checking now.\n<tool_call>\n<function=pwsh>\n<parameter=command>\nls\n</parameter>\n</function>\n</tool_call>')
      }
      return heldTextStream(retryModelHold.promise, 'retry completed cleanly')
    }))

    const bots = {
      main: { id: 'main', name: 'Chief', parts: ['sess-main'], sessionId: 'sess-main', main: true },
      worker: { id: 'worker', name: 'Builder', parts: ['sess-worker'], sessionId: 'sess-worker' },
    }
    const state = { bots, rooms: {}, exchanges: [], works: {}, questions: {}, views: {}, switching: {} }
    const rt = {
      ctx,
      home,
      state,
      live: new Map(),
      teamTools: [],
      groupOwners: new Map(),
      taskOwners: new Map(),
      chatOwners: new Map(Object.values(bots).map(bot => [bot.sessionId, bot.id])),
      readOnly: () => undefined,
      warn: () => {},
      load: async () => {},
      save: async () => {},
      botOf: id => state.bots[id],
      bots: () => Object.values(state.bots),
      findBot: name => Object.values(state.bots).find(b => b.name === name || b.id === name),
      roomOf: () => undefined,
      groupSessionsOf: () => [],
      isBotSession: sid => Object.values(state.bots).some(b => b.sessionId === sid || b.parts?.includes(sid)),
      selfOf: sid => Object.values(state.bots).find(b => b.sessionId === sid || b.parts?.includes(sid))?.id,
      isMain: id => state.bots[id]?.main === true,
      chatOf: id => state.bots[id]?.sessionId,
      attachLong: async text => ({ text, files: [] }),
      shouldSpawnPeerTask: () => false,
      ensureCapabilities: async () => {},
      userWrote: () => {},
      userAnswered: () => {},
      publish: () => {},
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
    installTurns(rt)
    installResume(rt)
    rt.resolveAgent = async (sessionId) => {
      const live = ctx.agents.get(sessionId)
      if (live) return live
      return (await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'mock', model: 'm' } })).agent
    }
    for (const bot of Object.values(bots)) {
      const h = await ctx.agents.create({ sessionId: bot.sessionId, agentOptions: { provider: 'mock', model: 'm' } })
      await ctx.sessions.flush(h.agent.session)
    }
    activeEnvs.push({ ctx, rt })
    try {

    const work = rt.coordDb.createWork({
      workId: 'w-card-retry-real-reload',
      botId: 'worker',
      kind: 'task',
      status: 'waiting',
      sessionId: 'sess-worker',
    }).work
    const unread = rt.coordDb.receiveMessage({
      workId: work.workId,
      kind: 'request',
      bodyPreview: 'later unread inbox message',
      wake: false,
    }).message

    await rt.sendDirectContinuation({
      sessionId: 'sess-worker',
      workId: work.workId,
      idempotencyKey: 'card-answer:real-reload-1',
      content: [{ type: 'text', text: 'Yes, proceed' }],
      source: { kind: REPLY_KIND, coordWaitTarget: 'question:real-reload-1' },
    })

    // Wait until Turn 1 has completed with written tool call AND Turn 2 (auto-retry) is actively running in the model.
    await waitUntil(() => callCount === 2, 5_000)
    const duringRetry = rt.coordDb.getWork(work.workId)
    assert.equal(duringRetry.status, 'running')
    assert.notEqual(duringRetry.activeDeliveryKey, 'card-answer:real-reload-1', 'retry must have rotated activeDeliveryKey off the completed Turn 1 key')
    assert.equal(duringRetry.meta?.activeDelivery?.consumesInbox, false, 'card retry must preserve consumesInbox: false')

    // Simulate reload adoption (`adoptLiveWork`) querying DSH while Turn 2 is still running.
    // Force `hasActiveWorkClaim` false by clearing in-memory claim via a fresh query check + adoptLiveWork.
    const status = await rt.queryDeliveryStatus('sess-worker', { idempotencyKey: duringRetry.activeDeliveryKey })
    assert.equal(status.status, 'running', 'DSH must report the rotated retry key as running, not Turn 1 completed')
    const savedHasActive = rt.hasActiveWorkClaim
    rt.hasActiveWorkClaim = () => false
    try {
      await rt.adoptLiveWork()
    } finally {
      rt.hasActiveWorkClaim = savedHasActive
    }

    const afterAdopt = rt.coordDb.getWork(work.workId)
    assert.equal(afterAdopt.status, 'running', 'reload adoption must NOT prematurely settle a running card retry as done')
    assert.equal(afterAdopt.activeDeliveryKey, duringRetry.activeDeliveryKey)
    assert.equal(
      rt.coordDb.listInbox(work.workId, { unreadOnly: true, includeNotes: true }).some(m => m.seq === unread.seq),
      true,
      'adopting a card retry must not swallow unread inbox messages',
    )

    // Releasing Turn 2 finishes the card retry without swallowing the unread inbox request,
    // so the scheduler dispatches a 3rd turn for that unread request and then settles done.
    retryModelHold.resolve()
    await waitUntil(() => rt.coordDb.getWork(work.workId).status === 'done', 5_000)
    assert.equal(callCount, 3, 'card retry must not swallow the unread inbox request; it must run in its own turn before work settles done')
    } finally {
      retryModelHold.resolve()
    }
  })

  it('adoptActiveDelivery wakes a parked card-continuation retry by its rotated activeDeliveryKey', async () => {
    const host = await bootTurnsRetryHost('card-retry-adopt-queued')
    const sessionId = 'sess-worker'
    const agent = host.agentOf(sessionId)
    const work = addCardWork(host.rt, { workId: 'w-card-retry-queued', sessionId, cardId: 'card-retry-queued', callId: 'call-retry-queued' })
    host.rt.coordDb.resolveWait({ waitId: waitOf(host.rt, work.workId).waitId, resolution: { selected: ['Yes'] } })
    await host.rt.sendDirectContinuation({
      sessionId,
      workId: work.workId,
      coordWaitTarget: 'question:card-retry-queued',
      content: [{ type: 'text', text: 'Yes' }],
      source: { kind: REPLY_KIND, cardId: 'card-retry-queued' },
      idempotencyKey: 'card-answer:card-retry-queued',
    })
    const cardMsg = agent.calls[0]
    host.run(sessionId, 1, cardMsg)
    // Remove Turn 1 message from fake inbox so only the parked retry remains queued.
    agent.inbox.nextTurn.length = 0
    host.emit(sessionId, 'assistant/message', {
      message: { content: [{ type: 'text', text: 'Checking.\n<tool_call>\n<function=pwsh>\n<parameter=command>\nls\n</parameter>\n</function>\n</tool_call>' }] },
    })
    host.emit(sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    await waitUntil(() => agent.calls.length === 2, 2_000)

    const beforeAdopt = host.rt.coordDb.getWork(work.workId)
    const callsBeforeAdopt = agent.calls.length
    const adopted = await host.rt.adoptActiveDelivery(beforeAdopt, sessionId, { status: 'queued' })
    assert.equal(adopted.adopted, true)
    assert.equal(adopted.woken, true, 'adoptActiveDelivery must find and wake the parked retry via its rotated activeDeliveryKey')
    assert.equal(agent.calls.length, callsBeforeAdopt + 1)
    assert.equal(agent.calls.at(-1).source.idempotencyKey, beforeAdopt.activeDeliveryKey)
  })

  it('a delayed stale retry from an older claimToken never settles a resumed replacement claim of the same work', async () => {
    const host = await bootTurnsRetryHost('stale-retry-cannot-settle-new-claim')
    const sessionId = 'sess-worker'
    const agent = host.agentOf(sessionId)
    const { work, retry: staleRetry } = await startRetryableWork(host, 'w-stale-retry-same-work')
    const oldClaimToken = staleRetry.source.coordClaimToken

    // Pause and resume the SAME work, dispatching a brand-new claim generation.
    host.rt.coordDb.pauseWork(work.workId, { reason: 'manual_pause' })
    host.rt.coordDb.resumeWork(work.workId, { resumeChain: false })
    host.rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: 'resume work', wake: true })
    await host.rt.kickScheduler({ workId: work.workId })
    const replacementMsg = agent.calls.at(-1)
    const newClaimToken = replacementMsg.source.coordClaimToken
    const newDeliveryKey = replacementMsg.source.coordDeliveryKey
    assert.notEqual(newClaimToken, oldClaimToken)
    assert.notEqual(newDeliveryKey, staleRetry.source.coordDeliveryKey)

    // Delayed stale retry from the OLD claimToken executes and ends while the NEW claim is running.
    host.run(sessionId, 2, staleRetry)
    host.emit(sessionId, 'assistant/message', {
      message: { content: [{ type: 'text', text: 'Stale retry output' }] },
    })
    host.emit(sessionId, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))

    const afterStaleEnd = host.rt.coordDb.getWork(work.workId)
    assert.equal(afterStaleEnd.status, 'running', 'stale retry from an old claimToken must never settle the resumed claim as done')
    assert.equal(afterStaleEnd.claimToken, newClaimToken)
    assert.equal(afterStaleEnd.activeDeliveryKey, newDeliveryKey)

    // The replacement claim's own turn still settles the work done cleanly.
    host.run(sessionId, 3, replacementMsg)
    host.emit(sessionId, 'assistant/message', {
      message: { content: [{ type: 'text', text: 'Replacement finished' }] },
    })
    host.emit(sessionId, 'turn/end', { turn: 3, reason: { kind: 'completed' } })
    await waitUntil(() => host.rt.coordDb.getWork(work.workId).status === 'done', 2_000)
  })

  it('adoptLiveWork ignores a stale delayed queryDeliveryStatus once a newer claim/deliveryKey owns the work', async () => {
    const host = await bootTurnsRetryHost('adopt-stale-query-snapshot')
    const sessionId = 'sess-worker'
    const work = host.rt.coordDb.createWork({
      workId: 'w-adopt-stale-snapshot',
      botId: 'worker',
      kind: 'task',
      status: 'queued',
      sessionId,
    }).work
    host.rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: 'turn 1', wake: true })
    await host.rt.kickScheduler({ workId: work.workId })
    const gen1 = host.rt.coordDb.getWork(work.workId)
    assert.equal(gen1.status, 'running')

    // Hold `queryDeliveryStatus` for gen1 while the work transitions to a brand-new running claim (gen2).
    const queryHold = Promise.withResolvers()
    let queryStarted = false
    const origQuery = host.rt.queryDeliveryStatus
    const origHasActive = host.rt.hasActiveWorkClaim
    host.rt.hasActiveWorkClaim = () => false
    host.rt.queryDeliveryStatus = async () => {
      queryStarted = true
      await queryHold.promise
      return { status: 'completed', turn: 1, consumed: true, assistantText: 'gen1 done' }
    }
    try {
      const adoptPromise = host.rt.adoptLiveWork()
      await waitUntil(() => queryStarted, 2_000)

      // Advance the work to a brand-new running claim generation while the old query is in flight.
      host.rt.coordDb.pauseWork(work.workId, { reason: 'manual_pause' })
      host.rt.coordDb.resumeWork(work.workId, { resumeChain: false })
      host.rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: 'turn 2', wake: true })
      const gen2Claim = host.rt.coordDb.claimReady({ owner: 'test', sessionId, workId: work.workId })
      assert.ok(gen2Claim?.claimToken, 'gen2 must acquire a new claimToken')
      const gen2Attempt = host.rt.coordDb.beginDeliveryAttempt({
        workId: work.workId,
        claimToken: gen2Claim.claimToken,
        throughSeq: gen2Claim.claimedInboxSeq,
        sessionId,
      })
      assert.notEqual(gen2Claim.claimToken, gen1.claimToken)
      assert.notEqual(gen2Attempt.deliveryKey, gen1.activeDeliveryKey)

      queryHold.resolve()
      await adoptPromise

      const afterAdopt = host.rt.coordDb.getWork(work.workId)
      assert.equal(afterAdopt.status, 'running', 'delayed D2 completed result for gen1 must never settle gen2 as done')
      assert.equal(afterAdopt.claimToken, gen2Claim.claimToken)
      assert.equal(afterAdopt.activeDeliveryKey, gen2Attempt.deliveryKey)
    } finally {
      queryHold.resolve()
      host.rt.queryDeliveryStatus = origQuery
      host.rt.hasActiveWorkClaim = origHasActive
    }
  })

  it('a delayed stale retry never settles a paused-and-resumed queued work when activeClaims is empty', async () => {
    const host = await bootTurnsRetryHost('stale-retry-queued-no-active-claim')
    const sessionId = 'sess-worker'
    const { work, retry: staleRetry } = await startRetryableWork(host, 'w-stale-retry-queued')

    // Pause and resume without claiming yet: SQLite is `queued` with claimToken = null, activeDeliveryKey = null.
    // Also clear any in-memory active claim on the session (e.g. fresh adapter after restart).
    host.rt.coordDb.pauseWork(work.workId, { reason: 'manual_pause' })
    host.rt.coordDb.resumeWork(work.workId, { resumeChain: false })
    host.rt.pruneStaleActiveClaim?.(sessionId)
    // Ensure in-memory activeClaim is absent by triggering an unrelated empty turn end or direct check.
    const queuedRow = host.rt.coordDb.getWork(work.workId)
    assert.equal(queuedRow.status, 'queued')
    assert.equal(queuedRow.claimToken, null)
    assert.equal(queuedRow.activeDeliveryKey, null)

    // Delayed stale retry from the old claimToken arrives and completes with no live claim in memory.
    host.run(sessionId, 2, staleRetry)
    host.emit(sessionId, 'assistant/message', {
      message: { content: [{ type: 'text', text: 'Stale retry finished' }] },
    })
    host.emit(sessionId, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
    assert.equal(
      host.rt.coordDb.getWork(work.workId).status,
      'queued',
      'stale retry carrying an old claimToken must never synchronously settle a queued resumed work',
    )
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))

    const after = host.rt.coordDb.getWork(work.workId)
    assert.notEqual(after.status, 'done', 'stale retry must never settle the resumed work as done')
    assert.notEqual(after.claimToken, staleRetry.source.coordClaimToken, 'if scheduler re-claims it, it must use a new claimToken')

    // Also verify a non-retried original turn from before pause+resume cannot force-settle a queued resumed work.
    const hostOrig = await bootTurnsRetryHost('stale-orig-queued-no-active')
    const workOrig = hostOrig.rt.coordDb.createWork({
      workId: 'w-stale-orig-queued',
      botId: 'worker',
      kind: 'task',
      originKind: 'bot',
      status: 'queued',
      sessionId,
    }).work
    hostOrig.rt.coordDb.receiveMessage({ workId: workOrig.workId, kind: 'request', bodyPreview: 'orig work', wake: true })
    await hostOrig.rt.kickScheduler({ workId: workOrig.workId })
    const origMsg = hostOrig.agentOf(sessionId).calls.at(-1)
    assert.equal(origMsg.source.retried, undefined)
    hostOrig.rt.coordDb.pauseWork(workOrig.workId, { reason: 'manual_pause' })
    hostOrig.rt.coordDb.resumeWork(workOrig.workId, { resumeChain: false })
    assert.equal(hostOrig.rt.hasActiveSessionClaim(sessionId), false)
    assert.equal(hostOrig.rt.coordDb.getWork(workOrig.workId).status, 'queued')

    hostOrig.run(sessionId, 9, origMsg)
    hostOrig.emit(sessionId, 'assistant/message', {
      message: { content: [{ type: 'text', text: 'Pre-pause original turn finished late' }] },
    })
    hostOrig.emit(sessionId, 'turn/end', { turn: 9, reason: { kind: 'completed' } })
    assert.equal(
      hostOrig.rt.coordDb.getWork(workOrig.workId).status,
      'queued',
      'a non-retried pre-pause turn must never force-settle a manually resumed queued work',
    )

    // Sweep -> manual pause/resume -> new claim -> second sweep (BEFORE beginDeliveryAttempt,
    // so requeuedClaim.deliveryKey === null): the pre-pause original turn STILL must never settle it.
    const hostCycle = await bootTurnsRetryHost('sweep-pause-claim-sweep-null-key')
    const workCycle = hostCycle.rt.coordDb.createWork({
      workId: 'w-sweep-pause-claim-sweep',
      botId: 'worker',
      kind: 'task',
      originKind: 'bot',
      status: 'queued',
      sessionId,
    }).work
    hostCycle.rt.coordDb.receiveMessage({ workId: workCycle.workId, kind: 'request', bodyPreview: 'cycle 1', wake: true })
    await hostCycle.rt.kickScheduler({ workId: workCycle.workId })
    const gen1Orig = hostCycle.agentOf(sessionId).calls.at(-1)
    hostCycle.rt.coordDb.reconcileDeliveryStatus({ workId: workCycle.workId, deliveryStatus: { status: 'not_found' } })
    hostCycle.rt.coordDb.pauseWork(workCycle.workId, { reason: 'manual_pause' })
    hostCycle.rt.coordDb.resumeWork(workCycle.workId, { resumeChain: false })
    assert.equal(hostCycle.rt.hasActiveSessionClaim(sessionId), false)
    // Gen2 claimed and swept BEFORE beginDeliveryAttempt -> requeuedClaim.deliveryKey === null.
    const gen2Claim = hostCycle.rt.coordDb.claimReady({ owner: 'test', sessionId, workId: workCycle.workId })
    assert.ok(gen2Claim?.claimToken)
    hostCycle.rt.coordDb.reconcileDeliveryStatus({ workId: workCycle.workId, deliveryStatus: { status: 'not_found' } })
    assert.equal(hostCycle.rt.coordDb.getWork(workCycle.workId).meta?.requeuedClaim?.deliveryKey, null)

    // Even if gen1's turn carries only coordDeliveryKey (without coordClaimToken), null deliveryKey must NOT wildcard-match it.
    hostCycle.run(sessionId, 10, {
      content: gen1Orig.content,
      source: { ...gen1Orig.source, coordClaimToken: undefined },
    })
    hostCycle.emit(sessionId, 'assistant/message', {
      message: { content: [{ type: 'text', text: 'Gen1 key-only turn after gen2 null-key sweep' }] },
    })
    hostCycle.emit(sessionId, 'turn/end', { turn: 10, reason: { kind: 'completed' } })
    assert.equal(
      hostCycle.rt.coordDb.getWork(workCycle.workId).status,
      'queued',
      'null requeuedClaim.deliveryKey must never wildcard-match an older coordDeliveryKey',
    )

    // Long-answer upload (`attachLong`) after allowlist match: if the work is paused+resumed
    // while `attachLong` is in flight, `finalizeDone` must re-verify and abort settlement.
    const hostLong = await bootTurnsRetryHost('requeued-long-attach-revoke')
    const workLong = hostLong.rt.coordDb.createWork({
      workId: 'w-requeued-long-attach',
      botId: 'worker',
      kind: 'task',
      originKind: 'bot',
      status: 'queued',
      sessionId,
    }).work
    hostLong.rt.coordDb.receiveMessage({ workId: workLong.workId, kind: 'request', bodyPreview: 'long task', wake: true })
    await hostLong.rt.kickScheduler({ workId: workLong.workId })
    const longOrig = hostLong.agentOf(sessionId).calls.at(-1)
    hostLong.rt.coordDb.reconcileDeliveryStatus({ workId: workLong.workId, deliveryStatus: { status: 'not_found' } })
    assert.equal(hostLong.rt.hasActiveSessionClaim(sessionId), false)

    const attachHold = Promise.withResolvers()
    let attachStarted = false
    const origAttachLong = hostLong.rt.attachLong
    hostLong.rt.attachLong = async (text) => {
      attachStarted = true
      await attachHold.promise
      return { text: text.slice(0, 100), files: [], length: text.length }
    }
    try {
      hostLong.run(sessionId, 11, longOrig)
      hostLong.emit(sessionId, 'assistant/message', {
        message: { content: [{ type: 'text', text: 'L'.repeat(20_500) }] },
      })
      hostLong.emit(sessionId, 'turn/end', { turn: 11, reason: { kind: 'completed' } })
      await waitUntil(() => attachStarted, 2_000)

      // Pause and resume revokes `requeuedClaim` while `attachLong` is still pending.
      hostLong.rt.coordDb.pauseWork(workLong.workId, { reason: 'manual_pause' })
      hostLong.rt.coordDb.resumeWork(workLong.workId, { resumeChain: false })
      attachHold.resolve()
      await new Promise(resolve => setImmediate(resolve))
      await new Promise(resolve => setImmediate(resolve))

      assert.notEqual(
        hostLong.rt.coordDb.getWork(workLong.workId).status,
        'done',
        'revoking requeuedClaim while attachLong is pending must stop finalizeDone from settling done',
      )
    } finally {
      attachHold.resolve()
      hostLong.rt.attachLong = origAttachLong
    }

    // Deferred coordWorkId-only delivery (no coordClaimToken/coordDeliveryKey, no requeuedClaim)
    // uploading a long answer: if paused+resumed (and optionally re-claimed) while attachLong is
    // in flight, finalizeDone must NEVER settle the resumed/re-claimed work as done.
    const hostDeferred = await bootTurnsRetryHost('deferred-only-workid-long-attach')
    const workDeferred = hostDeferred.rt.coordDb.createWork({
      workId: 'w-deferred-long-attach',
      botId: 'worker',
      kind: 'task',
      originKind: 'bot',
      status: 'queued',
      sessionId,
    }).work
    hostDeferred.rt.coordDb.receiveMessage({ workId: workDeferred.workId, kind: 'request', bodyPreview: 'deferred task', wake: true })
    const defAttachHold = Promise.withResolvers()
    let defAttachStarted = false
    const origDefAttach = hostDeferred.rt.attachLong
    hostDeferred.rt.attachLong = async (text) => {
      defAttachStarted = true
      await defAttachHold.promise
      return { text: text.slice(0, 100), files: [], length: text.length }
    }
    try {
      hostDeferred.run(sessionId, 12, {
        content: [{ type: 'text', text: 'deferred handback' }],
        source: { kind: SOURCE_KIND, form: 'relay', role: 'request', exchangeId: 'ex-def-1', coordWorkId: workDeferred.workId },
      })
      hostDeferred.emit(sessionId, 'assistant/message', {
        message: { content: [{ type: 'text', text: 'D'.repeat(20_500) }] },
      })
      hostDeferred.emit(sessionId, 'turn/end', { turn: 12, reason: { kind: 'completed' } })
      await waitUntil(() => defAttachStarted, 2_000)

      // Pause, resume, and re-claim while attachLong is in flight.
      hostDeferred.rt.coordDb.pauseWork(workDeferred.workId, { reason: 'manual_pause' })
      hostDeferred.rt.coordDb.resumeWork(workDeferred.workId, { resumeChain: false })
      const reClaim = hostDeferred.rt.coordDb.claimReady({ owner: 'test', sessionId, workId: workDeferred.workId })
      assert.ok(reClaim?.claimToken)
      defAttachHold.resolve()
      await new Promise(resolve => setImmediate(resolve))
      await new Promise(resolve => setImmediate(resolve))

      const afterDef = hostDeferred.rt.coordDb.getWork(workDeferred.workId)
      assert.equal(afterDef.status, 'running', 'stale coordWorkId-only finalizeDone must never settle a re-claimed work as done')
      assert.equal(afterDef.claimToken, reClaim.claimToken)
    } finally {
      defAttachHold.resolve()
      hostDeferred.rt.attachLong = origDefAttach
    }

    // Requeued original turn must NOT discard a newer revision / unread waking update.
    const hostUpdated = await bootTurnsRetryHost('requeued-orig-respects-newer-update')
    const workUpdated = hostUpdated.rt.coordDb.createWork({
      workId: 'w-requeued-newer-update',
      botId: 'worker',
      kind: 'task',
      originKind: 'bot',
      status: 'queued',
      sessionId,
    }).work
    hostUpdated.rt.coordDb.receiveMessage({ workId: workUpdated.workId, kind: 'request', bodyPreview: 'use prod config', wake: true })
    await hostUpdated.rt.kickScheduler({ workId: workUpdated.workId })
    const origForUpdate = hostUpdated.agentOf(sessionId).calls.at(-1)
    hostUpdated.rt.coordDb.reconcileDeliveryStatus({ workId: workUpdated.workId, deliveryStatus: { status: 'not_found' } })
    assert.equal(hostUpdated.rt.hasActiveSessionClaim(sessionId), false)

    // Caller posts a newer waking update (revise) after recovery requeued the work.
    const updateMsg = hostUpdated.rt.coordDb.receiveMessage({
      workId: workUpdated.workId,
      kind: 'revise',
      bodyPreview: 'actually use the staging configuration',
      wake: true,
    }).message
    hostUpdated.run(sessionId, 13, origForUpdate)
    hostUpdated.emit(sessionId, 'assistant/message', {
      message: { content: [{ type: 'text', text: 'Done with prod config' }] },
    })
    hostUpdated.emit(sessionId, 'turn/end', { turn: 13, reason: { kind: 'completed' } })

    const afterUpdateTurn = hostUpdated.rt.coordDb.getWork(workUpdated.workId)
    assert.equal(afterUpdateTurn.status, 'queued', 'requeued original turn must not discard newer revision/update by settling done')
    assert.equal(
      hostUpdated.rt.coordDb.listInbox(workUpdated.workId, { unreadOnly: true, includeNotes: false }).some(m => m.seq === updateMsg.seq),
      true,
      'newer waking update must remain unread in inbox for the next turn',
    )

    // Same requeued + newer-revise scenario: old turn failure, transient failure, abort, or yield
    // must NOT fail/stop/pause/throw and must leave the work queued with unread update intact.
    hostUpdated.run(sessionId, 14, origForUpdate)
    hostUpdated.emit(sessionId, 'turn/end', { turn: 14, reason: { kind: 'error', error: { code: 'UNKNOWN', message: 'old turn error' } } })
    assert.equal(hostUpdated.rt.coordDb.getWork(workUpdated.workId).status, 'queued', 'requeued original turn permanent failure must not kill newer revision')

    hostUpdated.run(sessionId, 15, origForUpdate)
    hostUpdated.emit(sessionId, 'turn/end', { turn: 15, reason: { kind: 'error', error: { code: 'TIMEOUT', message: 'transient old turn error' } } })
    assert.equal(hostUpdated.rt.coordDb.getWork(workUpdated.workId).status, 'queued', 'requeued original turn transient failure must not pause/kill newer revision')

    hostUpdated.run(sessionId, 16, origForUpdate)
    hostUpdated.emit(sessionId, 'turn/end', { turn: 16, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    assert.equal(hostUpdated.rt.coordDb.getWork(workUpdated.workId).status, 'queued', 'requeued original turn abort must not stop newer revision')

    hostUpdated.run(sessionId, 17, origForUpdate)
    hostUpdated.emit(sessionId, 'turn/end', { turn: 17, reason: { kind: 'yielded' } })
    assert.equal(hostUpdated.rt.coordDb.getWork(workUpdated.workId).status, 'queued', 'requeued original turn yield must not park newer revision')

    // Requeued original turn WITHOUT newer input: yield parks cleanly, transient failure pauses cleanly (no null claimToken throw).
    const hostYield = await bootTurnsRetryHost('requeued-orig-yield-and-transient')
    const workYield = hostYield.rt.coordDb.createWork({
      workId: 'w-requeued-yield',
      botId: 'worker',
      kind: 'task',
      originKind: 'bot',
      status: 'queued',
      sessionId,
    }).work
    hostYield.rt.coordDb.receiveMessage({ workId: workYield.workId, kind: 'request', bodyPreview: 'park me', wake: true })
    await hostYield.rt.kickScheduler({ workId: workYield.workId })
    const origForYield = hostYield.agentOf(sessionId).calls.at(-1)
    hostYield.rt.coordDb.reconcileDeliveryStatus({ workId: workYield.workId, deliveryStatus: { status: 'not_found' } })
    hostYield.run(sessionId, 18, origForYield)
    hostYield.emit(sessionId, 'turn/end', { turn: 18, reason: { kind: 'yielded' } })
    assert.equal(hostYield.rt.coordDb.getWork(workYield.workId).status, 'idle', 'requeued original turn yield with no newer input should park to idle')

    const workTransient = hostYield.rt.coordDb.createWork({
      workId: 'w-requeued-transient',
      botId: 'worker',
      kind: 'task',
      originKind: 'bot',
      status: 'queued',
      sessionId,
    }).work
    hostYield.rt.coordDb.receiveMessage({ workId: workTransient.workId, kind: 'request', bodyPreview: 'transient retry me', wake: true })
    await hostYield.rt.kickScheduler({ workId: workTransient.workId })
    const origForTransient = hostYield.agentOf(sessionId).calls.at(-1)
    hostYield.rt.coordDb.reconcileDeliveryStatus({ workId: workTransient.workId, deliveryStatus: { status: 'not_found' } })
    hostYield.run(sessionId, 19, origForTransient)
    hostYield.emit(sessionId, 'turn/end', { turn: 19, reason: { kind: 'error', error: { code: 'TIMEOUT', message: 'temporary disconnect' } } })
    assert.equal(hostYield.rt.coordDb.getWork(workTransient.workId).status, 'paused', 'requeued original turn transient failure with no newer input should pause for retry')

    // Unhydrated running-claim fallback + rejected long answer must NOT poison keepResultFile cache
    // and must requeue work when a newer revision arrived.
    const hostRunningFallback = await bootTurnsRetryHost('running-fallback-and-keep-result-guard')
    const parentTask = hostRunningFallback.rt.coordDb.createWork({
      workId: 'w-parent-task-result-guard',
      botId: 'chief',
      kind: 'task',
      originKind: 'bot',
      status: 'running',
      sessionId: 'sess-chief',
    }).work
    const childTask = hostRunningFallback.rt.coordDb.createWork({
      workId: 'w-child-running-fallback',
      botId: 'worker',
      kind: 'task',
      originKind: 'bot',
      parentWorkId: parentTask.workId,
      status: 'queued',
      sessionId,
    }).work
    hostRunningFallback.rt.coordDb.receiveMessage({ workId: childTask.workId, kind: 'request', bodyPreview: 'initial run', wake: true })
    const claimed = hostRunningFallback.rt.coordDb.claimReady({ owner: 'test', sessionId, botId: 'worker' })
    assert.equal(claimed.work.workId, childTask.workId)
    const deliveryKey = hostRunningFallback.rt.coordDb.beginDeliveryAttempt({
      workId: childTask.workId,
      claimToken: claimed.claimToken,
      throughSeq: claimed.claimedInboxSeq,
      sessionId,
    }).deliveryKey
    assert.equal(hostRunningFallback.rt.hasActiveSessionClaim(sessionId), false, 'simulate unhydrated in-memory activeClaims while SQLite is running')
    // Caller posts a newer revision while SQLite row is still running.
    hostRunningFallback.rt.coordDb.receiveMessage({ workId: childTask.workId, kind: 'revise', bodyPreview: 'use short answer', wake: true })

    let keepResultCalls = 0
    const origKeepResult = hostRunningFallback.rt.keepResultFile
    hostRunningFallback.rt.keepResultFile = (id, body) => {
      keepResultCalls += 1
      return origKeepResult?.(id, body) ?? `${id}.txt`
    }
    try {
      hostRunningFallback.run(sessionId, 20, {
        content: [{ type: 'text', text: 'initial run' }],
        source: {
          kind: 'bot',
          form: 'relay',
          role: 'request',
          idempotencyKey: deliveryKey,
          coordWorkId: childTask.workId,
          coordClaimToken: claimed.claimToken,
          coordDeliveryKey: deliveryKey,
          coordThroughSeq: claimed.claimedInboxSeq,
        },
      })
      hostRunningFallback.emit(sessionId, 'assistant/message', {
        message: { content: [{ type: 'text', text: 'STALE_LONG_ANSWER_'.repeat(30) }] },
      })
      hostRunningFallback.emit(sessionId, 'turn/end', { turn: 20, reason: { kind: 'completed' } })
      assert.equal(hostRunningFallback.rt.coordDb.getWork(childTask.workId).status, 'queued', 'unhydrated running fallback must requeue instead of force-settling done over newer revision')
      assert.equal(keepResultCalls, 0, 'rejected settlement must not invoke keepResultFile and poison result cache')
    } finally {
      hostRunningFallback.rt.keepResultFile = origKeepResult
    }

    // Unhydrated running fallback + newer revision: permanent failure, transient failure, and abort
    // must ALL requeue to queued instead of failing/pausing/stopping and dropping the unread revision.
    for (const [idx, reason] of [
      { kind: 'error', error: { code: 'UNKNOWN', message: 'old running failure' } },
      { kind: 'error', error: { code: 'TIMEOUT', message: 'old running transient failure' } },
      { kind: 'aborted', reason: { kind: 'user' } },
    ].entries()) {
      const h = await bootTurnsRetryHost(`running-fallback-conflict-${idx}`)
      const w = h.rt.coordDb.createWork({
        workId: `w-running-fallback-conflict-${idx}`,
        botId: 'worker',
        kind: 'task',
        originKind: 'bot',
        status: 'queued',
        sessionId,
      }).work
      h.rt.coordDb.receiveMessage({ workId: w.workId, kind: 'request', bodyPreview: 'initial run', wake: true })
      const c = h.rt.coordDb.claimReady({ owner: 'test', sessionId, botId: 'worker' })
      const dk = h.rt.coordDb.beginDeliveryAttempt({
        workId: w.workId,
        claimToken: c.claimToken,
        throughSeq: c.claimedInboxSeq,
        sessionId,
      }).deliveryKey
      const revMsg = h.rt.coordDb.receiveMessage({ workId: w.workId, kind: 'revise', bodyPreview: 'newer revision', wake: true }).message
      h.run(sessionId, 21 + idx, {
        content: [{ type: 'text', text: 'initial run' }],
        source: {
          kind: 'bot',
          form: 'relay',
          role: 'request',
          idempotencyKey: dk,
          coordWorkId: w.workId,
          coordClaimToken: c.claimToken,
          coordDeliveryKey: dk,
          coordThroughSeq: c.claimedInboxSeq,
        },
      })
      h.emit(sessionId, 'turn/end', { turn: 21 + idx, reason })
      assert.equal(h.rt.coordDb.getWork(w.workId).status, 'queued', `unhydrated running fallback (${reason.kind}) must requeue on newer revision`)
      assert.equal(
        h.rt.coordDb.listInbox(w.workId, { unreadOnly: true, includeNotes: false }).some(m => m.seq === revMsg.seq),
        true,
        `newer revision must stay unread after unhydrated running fallback (${reason.kind})`,
      )
    }

    // Requeued work with stale in-memory activeClaims while DSH agent still reports status='running'
    // during turn/end: must prune stale claim and settle the valid completed answer as done.
    const hostLiveAgent = await bootTurnsRetryHost('requeued-stale-claim-while-agent-running')
    const workLiveAgent = hostLiveAgent.rt.coordDb.createWork({
      workId: 'w-requeued-agent-running',
      botId: 'worker',
      kind: 'task',
      originKind: 'bot',
      status: 'queued',
      sessionId,
    }).work
    hostLiveAgent.rt.coordDb.receiveMessage({ workId: workLiveAgent.workId, kind: 'request', bodyPreview: 'complete while agent running', wake: true })
    await hostLiveAgent.rt.kickScheduler({ workId: workLiveAgent.workId })
    const liveCall = hostLiveAgent.agentOf(sessionId).calls.at(-1)
    hostLiveAgent.rt.coordDb.reconcileDeliveryStatus({ workId: workLiveAgent.workId, deliveryStatus: { status: 'not_found' } })
    hostLiveAgent.agentOf(sessionId).status = 'running'
    hostLiveAgent.run(sessionId, 30, liveCall)
    hostLiveAgent.emit(sessionId, 'assistant/message', {
      message: { content: [{ type: 'text', text: 'Completed answer' }] },
    })
    hostLiveAgent.emit(sessionId, 'turn/end', { turn: 30, reason: { kind: 'completed' } })
    hostLiveAgent.agentOf(sessionId).status = 'idle'
    assert.equal(hostLiveAgent.rt.coordDb.getWork(workLiveAgent.workId).status, 'done', 'valid completed answer for requeued work must settle even when agent.status is still running during turn/end')

    // Recovered running turn with nonzero toolCount + unread child result hitting a transient failure
    // must enter needs_verification (not bypass verification via requeue), stay off ready queue,
    // ack only the committed batch, and keep the unread child result intact.
    const hostVerify = await bootTurnsRetryHost('running-fallback-after-tool-needs-verification')
    const workVerify = hostVerify.rt.coordDb.createWork({
      workId: 'w-running-after-tool-verify',
      botId: 'worker',
      kind: 'task',
      originKind: 'bot',
      status: 'queued',
      sessionId,
    }).work
    const initMsg = hostVerify.rt.coordDb.receiveMessage({ workId: workVerify.workId, kind: 'request', bodyPreview: 'create issue', wake: true }).message
    const claimedVerify = hostVerify.rt.coordDb.claimReady({ owner: 'test', sessionId, botId: 'worker' })
    const dkVerify = hostVerify.rt.coordDb.beginDeliveryAttempt({
      workId: workVerify.workId,
      claimToken: claimedVerify.claimToken,
      throughSeq: claimedVerify.claimedInboxSeq,
      sessionId,
    }).deliveryKey
    const childResultMsg = hostVerify.rt.coordDb.receiveMessage({
      workId: workVerify.workId,
      kind: 'result',
      bodyPreview: 'helper completed',
      wake: true,
    }).message
    hostVerify.run(sessionId, 31, {
      content: [{ type: 'text', text: 'create issue' }],
      source: {
        kind: 'bot',
        form: 'relay',
        role: 'request',
        idempotencyKey: dkVerify,
        coordWorkId: workVerify.workId,
        coordClaimToken: claimedVerify.claimToken,
        coordDeliveryKey: dkVerify,
        coordThroughSeq: claimedVerify.claimedInboxSeq,
      },
    })
    hostVerify.emit(sessionId, 'tool/call', { callId: 'call-1', name: 'bash', arguments: '{"command":"gh issue create"}' })
    hostVerify.emit(sessionId, 'turn/end', { turn: 31, reason: { kind: 'error', error: { code: 'TIMEOUT', message: 'provider timeout after tool' } } })

    const afterVerify = hostVerify.rt.coordDb.getWork(workVerify.workId)
    assert.equal(afterVerify.status, 'needs_verification', 'recovered running turn failing transiently after a tool call must enter needs_verification even with unread child result')
    assert.equal(
      hostVerify.rt.coordDb.peekReady().some(r => r.workId === workVerify.workId),
      false,
      'work held in needs_verification must not remain on ready queue',
    )
    const unreadAfterVerify = hostVerify.rt.coordDb.listInbox(workVerify.workId, { unreadOnly: true, includeNotes: false })
    assert.equal(unreadAfterVerify.some(m => m.seq === initMsg.seq), false, 'committed request batch should be acked')
    assert.equal(unreadAfterVerify.some(m => m.seq === childResultMsg.seq), true, 'newer unread child result must stay unread for resume after verification')

    // Same after-tool transient failure on attempt #3 (after 2 prior zero-tool timeouts):
    // must STILL enter needs_verification instead of falling through to failure-conflict requeue.
    const hostVerify3 = await bootTurnsRetryHost('running-fallback-after-tool-third-attempt-verify')
    const workVerify3 = hostVerify3.rt.coordDb.createWork({
      workId: 'w-running-after-tool-verify-3',
      botId: 'worker',
      kind: 'task',
      originKind: 'bot',
      status: 'queued',
      sessionId,
      apiMeta: { transientRetryCount: 2 },
    }).work
    hostVerify3.rt.coordDb.receiveMessage({ workId: workVerify3.workId, kind: 'request', bodyPreview: 'create issue attempt 3', wake: true })
    const claimedVerify3 = hostVerify3.rt.coordDb.claimReady({ owner: 'test', sessionId, botId: 'worker' })
    const dkVerify3 = hostVerify3.rt.coordDb.beginDeliveryAttempt({
      workId: workVerify3.workId,
      claimToken: claimedVerify3.claimToken,
      throughSeq: claimedVerify3.claimedInboxSeq,
      sessionId,
    }).deliveryKey
    const childResultMsg3 = hostVerify3.rt.coordDb.receiveMessage({
      workId: workVerify3.workId,
      kind: 'result',
      bodyPreview: 'helper completed attempt 3',
      wake: true,
    }).message
    hostVerify3.run(sessionId, 32, {
      content: [{ type: 'text', text: 'create issue attempt 3' }],
      source: {
        kind: 'bot',
        form: 'relay',
        role: 'request',
        idempotencyKey: dkVerify3,
        coordWorkId: workVerify3.workId,
        coordClaimToken: claimedVerify3.claimToken,
        coordDeliveryKey: dkVerify3,
        coordThroughSeq: claimedVerify3.claimedInboxSeq,
      },
    })
    hostVerify3.emit(sessionId, 'tool/call', { callId: 'call-3', name: 'bash', arguments: '{"command":"gh issue create"}' })
    hostVerify3.emit(sessionId, 'turn/end', { turn: 32, reason: { kind: 'error', error: { code: 'TIMEOUT', message: 'third timeout after tool' } } })

    assert.equal(hostVerify3.rt.coordDb.getWork(workVerify3.workId).status, 'needs_verification', '3rd-attempt transient failure after a tool call must still enter needs_verification even with unread child result')
    assert.equal(hostVerify3.rt.coordDb.peekReady().some(r => r.workId === workVerify3.workId), false, '3rd-attempt needs_verification work must stay off ready queue')
    assert.equal(
      hostVerify3.rt.coordDb.listInbox(workVerify3.workId, { unreadOnly: true, includeNotes: false }).some(m => m.seq === childResultMsg3.seq),
      true,
      '3rd-attempt unread child result must stay unread for resume after verification',
    )

    // Startup-requeued claim (`not_found`) whose original turn ran a tool call and hit a
    // transient failure while an unread child result arrived: must STILL enter needs_verification
    // (not bypass verification via requeue), stay off ready queue, and keep child result unread.
    const hostVerifyRequeued = await bootTurnsRetryHost('requeued-after-tool-needs-verification')
    const workVerifyRequeued = hostVerifyRequeued.rt.coordDb.createWork({
      workId: 'w-requeued-after-tool-verify',
      botId: 'worker',
      kind: 'task',
      originKind: 'bot',
      status: 'queued',
      sessionId,
    }).work
    const reqInit = hostVerifyRequeued.rt.coordDb.receiveMessage({ workId: workVerifyRequeued.workId, kind: 'request', bodyPreview: 'run mutating tool', wake: true }).message
    await hostVerifyRequeued.rt.kickScheduler({ workId: workVerifyRequeued.workId })
    const origRequeuedCall = hostVerifyRequeued.agentOf(sessionId).calls.at(-1)
    hostVerifyRequeued.rt.coordDb.reconcileDeliveryStatus({ workId: workVerifyRequeued.workId, deliveryStatus: { status: 'not_found' } })
    const childResultRequeued = hostVerifyRequeued.rt.coordDb.receiveMessage({
      workId: workVerifyRequeued.workId,
      kind: 'result',
      bodyPreview: 'helper completed while requeued',
      wake: true,
    }).message
    hostVerifyRequeued.run(sessionId, 33, origRequeuedCall)
    hostVerifyRequeued.emit(sessionId, 'tool/call', { callId: 'call-requeued-1', name: 'bash', arguments: '{"command":"gh issue create"}' })
    hostVerifyRequeued.emit(sessionId, 'turn/end', { turn: 33, reason: { kind: 'error', error: { code: 'TIMEOUT', message: 'timeout after tool on requeued claim' } } })

    assert.equal(hostVerifyRequeued.rt.coordDb.getWork(workVerifyRequeued.workId).status, 'needs_verification', 'requeued original turn failing transiently after tool call must enter needs_verification even with unread child result')
    assert.equal(hostVerifyRequeued.rt.coordDb.peekReady().some(r => r.workId === workVerifyRequeued.workId), false, 'requeued needs_verification work must leave ready queue')
    const unreadRequeuedVerify = hostVerifyRequeued.rt.coordDb.listInbox(workVerifyRequeued.workId, { unreadOnly: true, includeNotes: false })
    assert.equal(unreadRequeuedVerify.some(m => m.seq === reqInit.seq), false, 'committed request batch should be acked')
    assert.equal(unreadRequeuedVerify.some(m => m.seq === childResultRequeued.seq), true, 'unread child result must remain unread until verified and resumed')
  })

  it('unclaimed group ask_back carrying coordWorkId still enqueues auto-retry when work is queued', async () => {
    const host = await bootTurnsRetryHost('group-ask-back-unclaimed-retry')
    const sessionId = 'sess-worker'
    const agent = host.agentOf(sessionId)
    const work = host.rt.coordDb.createWork({
      workId: 'w-group-ask-back-queued',
      botId: 'worker',
      kind: 'task',
      status: 'queued',
      sessionId,
    }).work

    // Group direct clarification carries coordWorkId + askWork without a scheduler claim (no coordClaimToken/coordDeliveryKey).
    const directGroupAsk = {
      content: [{ type: 'text', text: 'Quick clarification in group' }],
      source: {
        kind: SOURCE_KIND,
        form: 'relay',
        role: 'ask_back',
        exchangeId: 'ex-group-clarify-1',
        idempotencyKey: 'ex-group-clarify-1',
        senderSessionId: 'sess-main',
        coordWorkId: work.workId,
        askWork: 'w-parent-asking',
      },
    }
    host.run(sessionId, 1, directGroupAsk)
    host.emit(sessionId, 'assistant/message', {
      message: { content: [{ type: 'text', text: 'Checking.\n<tool_call>\n<function=pwsh>\n<parameter=command>\nls\n</parameter>\n</function>\n</tool_call>' }] },
    })
    host.emit(sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })

    await waitUntil(() => agent.calls.length === 1, 2_000)
    const retryMsg = agent.calls[0]
    assert.equal(retryMsg.source.retried, true)
    assert.equal(retryMsg.source.role, 'ask_back', 'ask_back retry must keep role: ask_back so stopping it runs abortRoomClarification')
    assert.equal(retryMsg.source.askWork, 'w-parent-asking', 'ask_back retry must preserve askWork')
    assert.equal(retryMsg.source.exchangeId, 'ex-group-clarify-1', 'ask_back retry must keep exchangeId for routing')
    assert.notEqual(retryMsg.source.idempotencyKey, 'ex-group-clarify-1', 'ask_back retry must carry a fresh idempotencyKey so DSH does not deduplicate it')
    assert.equal(retryMsg.source.coordWorkId, work.workId)
    assert.equal(retryMsg.source.coordClaimToken, undefined)
    assert.equal(host.rt.coordDb.getWork(work.workId).status, 'queued')
  })

  it('delayed D2 errors and adoptActiveDelivery rechecks never overwrite a newer claim, while paused stale keys are still cleaned', async () => {
    const host = await bootTurnsRetryHost('adopt-error-and-recheck-guards')
    const sessionId = 'sess-worker'
    const work = host.rt.coordDb.createWork({
      workId: 'w-adopt-error-guard',
      botId: 'worker',
      kind: 'task',
      status: 'queued',
      sessionId,
    }).work
    host.rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: 'turn 1', wake: true })
    await host.rt.kickScheduler({ workId: work.workId })
    const gen1 = host.rt.coordDb.getWork(work.workId)

    // 1) Delayed D2 query error in adoptLiveWork must NOT pause a newer gen2 claim into needs_verification.
    const errHold = Promise.withResolvers()
    let queryStarted = false
    const origQuery = host.rt.queryDeliveryStatus
    const origHasActive = host.rt.hasActiveWorkClaim
    host.rt.hasActiveWorkClaim = () => false
    host.rt.queryDeliveryStatus = async () => {
      queryStarted = true
      await errHold.promise
      throw new Error('transient query timeout')
    }
    try {
      const adoptP = host.rt.adoptLiveWork()
      await waitUntil(() => queryStarted, 2_000)
      host.rt.coordDb.pauseWork(work.workId, { reason: 'manual_pause' })
      host.rt.coordDb.resumeWork(work.workId, { resumeChain: false })
      host.rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: 'turn 2', wake: true })
      const gen2Claim = host.rt.coordDb.claimReady({ owner: 'test', sessionId, workId: work.workId })
      const gen2Attempt = host.rt.coordDb.beginDeliveryAttempt({
        workId: work.workId,
        claimToken: gen2Claim.claimToken,
        throughSeq: gen2Claim.claimedInboxSeq,
        sessionId,
      })
      errHold.resolve()
      await adoptP
      const afterErr = host.rt.coordDb.getWork(work.workId)
      assert.equal(afterErr.status, 'running', 'delayed query error for gen1 must never pause gen2')
      assert.equal(afterErr.claimToken, gen2Claim.claimToken)
      assert.equal(afterErr.activeDeliveryKey, gen2Attempt.deliveryKey)

      // 2) Delayed adoptActiveDelivery recheck (message left inbox) for gen1 must NOT settle gen2 done.
      const origSnapshotEvents = host.agentOf(sessionId).session.snapshotEvents
      host.agentOf(sessionId).inbox.nextTurn.length = 0
      host.agentOf(sessionId).session.snapshotEvents = () => [
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'user/message', data: { content: [{ type: 'text', text: 'turn 1' }], source: { idempotencyKey: gen1.activeDeliveryKey } } },
        { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'gen1 late' }] } } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      ]
      try {
        const res = await host.rt.adoptActiveDelivery(gen1, sessionId, { status: 'queued' })
        assert.equal(res.adopted, false)
        assert.equal(res.reconciled?.action, 'stale_snapshot')
      } finally {
        host.agentOf(sessionId).session.snapshotEvents = origSnapshotEvents
      }
      const afterRecheck = host.rt.coordDb.getWork(work.workId)
      assert.equal(afterRecheck.status, 'running', 'stale adoptActiveDelivery recheck must never settle gen2 done')
      assert.equal(afterRecheck.claimToken, gen2Claim.claimToken)

      // 2b) Delayed adoptActiveDelivery recheck error for gen1 must NOT delete gen2's activeWorkClaims index.
      host.rt.hasActiveWorkClaim = origHasActive
      const gen2Live = host.rt.coordDb.getWork(work.workId)
      await host.rt.adoptActiveDelivery(gen2Live, sessionId, { status: 'running', turn: 2, consumed: true })
      assert.equal(host.rt.hasActiveWorkClaim(work.workId, gen2Claim.claimToken), true)
      const errRecheckHold = Promise.withResolvers()
      let errRecheckStarted = false
      const origDeliveryStatus = host.ctx.sessionController.deliveryStatus
      host.ctx.sessionController.deliveryStatus = async () => {
        errRecheckStarted = true
        await errRecheckHold.promise
        throw new Error('delayed recheck boom')
      }
      try {
        const staleAdoptErrP = host.rt.adoptActiveDelivery(gen1, sessionId, { status: 'queued' })
        await waitUntil(() => errRecheckStarted, 2_000)
        // Re-install gen2's live claim while gen1's recheck is in flight (mirroring a newer claim replacing gen1 before gen1 throws).
        await host.rt.adoptActiveDelivery(gen2Live, sessionId, { status: 'running', turn: 2, consumed: true })
        errRecheckHold.resolve()
        await staleAdoptErrP
        assert.equal(
          host.rt.hasActiveWorkClaim(work.workId, gen2Claim.claimToken),
          true,
          'stale adoptActiveDelivery catch must never delete the newer claim activeWorkClaims index',
        )
        assert.equal(host.rt.coordDb.getWork(work.workId).status, 'running')
      } finally {
        errRecheckHold.resolve()
        host.ctx.sessionController.deliveryStatus = origDeliveryStatus
      }

      // 3) A paused work carrying a stale active_delivery_key still gets its stale key cleaned on adoptLiveWork.
      host.rt.hasActiveWorkClaim = () => false
      const pausedWork = host.rt.coordDb.createWork({
        workId: 'w-paused-stale-key',
        botId: 'worker',
        kind: 'task',
        status: 'paused',
        sessionId,
      }).work
      const rawDb = new DatabaseSync(join(host.home, 'coordination.sqlite'))
      try {
        rawDb.prepare("UPDATE works SET active_delivery_key = 'stale-key-1', claim_token = 'stale-clm-1' WHERE work_id = ?").run(pausedWork.workId)
      } finally {
        rawDb.close()
      }
      host.rt.queryDeliveryStatus = async () => ({ status: 'not_found' })
      await host.rt.adoptLiveWork()
      const cleaned = host.rt.coordDb.getWork(pausedWork.workId)
      assert.equal(cleaned.status, 'paused')
      assert.equal(cleaned.activeDeliveryKey, null, 'paused work must still have its stale activeDeliveryKey cleaned on restart')
      assert.equal(cleaned.claimToken, null)
    } finally {
      errHold.resolve()
      host.rt.queryDeliveryStatus = origQuery
      host.rt.hasActiveWorkClaim = origHasActive
    }
  })
})
