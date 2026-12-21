// High-fidelity repro for #1656 on the REAL DSH agent loop: a delegated Bot whose turn
// fails TRANSPORT mid-turn must not leave the caller's other delegated work stranded.
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
import { install as installCoordDb } from '../src/host/coordination-db.js'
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
  const dir = mkdtempSync(join(tmpdir(), `dsb-1656-real-${tag}-`))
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

// Positive-wait floor: every waitUntil below waits for forward progress the host
// must eventually deliver (writer starts, work B queued, statuses settle). Under
// windows-latest load the real DSH round-trips behind the 8s default can overrun
// it even though nothing is stranded (#3767); the same floor pattern as #3745.
// Negative-shaped waits must never use the floor: they assert something does NOT
// happen within a window, so a platform-inflated window would weaken them.
const WAIT_TIMEOUT_FLOOR_MS = process.platform === 'win32' ? 30_000 : 8_000

async function waitUntil(predicate, timeoutMs = WAIT_TIMEOUT_FLOOR_MS, intervalMs = 15) {
  const effectiveTimeoutMs = Math.max(timeoutMs, WAIT_TIMEOUT_FLOOR_MS)
  // A string in the interval slot is the caller's label (12s calls below pass it
  // positionally); keep it in the timeout error instead of feeding a string
  // into setTimeout as the delay.
  const label = typeof intervalMs === 'string' ? intervalMs : undefined
  const stepMs = typeof intervalMs === 'number' ? intervalMs : 15
  const deadline = Date.now() + effectiveTimeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await new Promise(r => setTimeout(r, stepMs))
  }
  throw new Error(`waitUntil timed out after ${effectiveTimeoutMs}ms${label ? ` (${label})` : ''}`)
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

// A stream that starts, then hangs on `hold`; when released with an error the model
// call fails mid-turn the way a dropped connection does.
async function* heldThenFailStream(hold, failure) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text: 'Working on it…' }
  await hold
  yield { type: 'finish', reason: { kind: 'error', failure } }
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
    schedulerReconcileIntervalMs: 250,
    schedulerRetryInitialMs: 40,
    coordinationTransientRetryBackoffMs: 60,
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

  const openTurn = new Map()
  const lastText = new Map()
  const turnTools = new Map()
  ctx.on('session/event', (session, event) => {
    const sid = session.id
    if (event.type === 'turn/start') {
      openTurn.set(sid, event.data.turn)
      lastText.delete(sid)
      turnTools.set(sid, [])
      rt.live.set(sid, { turn: event.data.turn, kind: 'direct' })
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sid, turn: event.data.turn })
    } else if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
      const name = String(event.data?.name ?? '')
      if (name !== '') (turnTools.get(sid) ?? turnTools.set(sid, []).get(sid)).push(name)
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
        failure: event.data.reason.error,
        hadUserMessage: true,
        toolCount: (turnTools.get(sid) ?? []).length,
        toolNames: turnTools.get(sid) ?? [],
      })
      turnTools.delete(sid)
    }
  })

  for (const bot of Object.values(state.bots)) {
    const h = await ctx.agents.create({ sessionId: bot.sessionId, agentOptions: { provider: 'mock', model: 'm' } })
    await ctx.sessions.flush(h.agent.session)
  }

  activeEnvs.push({ ctx, rt })
  return { home, ctx, rt, llmCalls }
}

describe('#1656 real-runtime: interrupted delegated bot must not strand sibling work', () => {
  it('repro C: queued second work after TRANSPORT mid-turn failure', async () => {
    const holdA = Promise.withResolvers()
    let bDelegated = false
    const { ctx, rt, llmCalls } = await bootRealRuntime('repro-c', {
      bots: {
        main: { id: 'main', name: 'Chief', parts: ['sess-main'], sessionId: 'sess-main', main: true },
        worker: { id: 'worker', name: 'Writer', parts: ['sess-worker'], sessionId: 'sess-worker' },
      },
      llmHandler(options, entry) {
        if (options.sessionId === 'sess-main') {
          if (entry.callIndex === 1) {
            return toolCallStream('tc-a', 'delegate_work', { to: 'Writer', goal: 'Slow task A' })
          }
          if (entry.callIndex === 2) {
            return textStream('Delegated A.')
          }
          if (entry.callIndex === 3) {
            return toolCallStream('tc-b', 'delegate_work', { to: 'Writer', goal: 'Follow-up task B', when: 'queue' })
          }
          return textStream('ok')
        }
        if (options.sessionId === 'sess-worker') {
          if (!bDelegated) {
            if (!entry.hasToolResults) {
              // Work A: first run a real tool, then the follow-up model call hangs until
              // released and fails TRANSPORT mid-turn — interrupted AFTER tool execution.
              return toolCallStream('tc-writer-a', 'writer_tool', {})
            }
            return heldThenFailStream(holdA.promise, { code: 'TRANSPORT', message: 'network socket closed mid-turn' })
          }
          return textStream('Writer finished its work.')
        }
        return textStream('ok')
      },
    })

    ctx.tools.register({
      name: 'writer_tool',
      description: 'Test tool for the writer',
      parameters: { type: 'object', properties: {} },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
        render: () => [{ type: 'text', text: 'done' }],
      },
      async execute() { return { ok: true } },
    })

    // User asks Chief: delegate task A to Writer.
    const mainAgent = ctx.agents.get('sess-main')
    mainAgent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Delegate slow task A to Writer' }],
      source: { kind: 'user' },
    }))

    // Writer must start work A and hang mid-turn.
    await waitUntil(() => llmCalls.some(c => c.sessionId === 'sess-worker'), WAIT_TIMEOUT_FLOOR_MS)
    const worksA = rt.coordDb.listWorks({ botId: 'worker', kind: 'task', limit: 10 })
    assert.equal(worksA.length, 1)
    const workA = worksA[0]
    assert.equal(workA.status, 'running')
    assert.equal(ctx.agents.get('sess-worker').status, 'running', 'writer mid-turn')

    // While Writer is working, Chief gets a second user message and delegates B queued.
    mainAgent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Also queue follow-up task B for Writer' }],
      source: { kind: 'user' },
    }))
    await waitUntil(() => rt.coordDb.listWorks({ botId: 'worker', kind: 'task', limit: 10 }).length === 2, WAIT_TIMEOUT_FLOOR_MS)
    const workB = rt.coordDb.listWorks({ botId: 'worker', kind: 'task', limit: 10 }).find(w => w.workId !== workA.workId)
    bDelegated = true

    // The network drops: Writer's in-flight model call fails TRANSPORT.
    holdA.resolve()

    // Observe the end state of both works.
    const statuses = () => ({
      a: rt.coordDb.getWork(workA.workId)?.status,
      b: rt.coordDb.getWork(workB.workId)?.status,
    })
    await new Promise(r => setTimeout(r, 4000))
    console.log('after failure, statuses:', JSON.stringify(statuses()))

    // Work A interrupted after tool execution is held fail-closed — never auto-settled,
    // never auto-retried — while the caller is told exactly once what happened and what
    // to do, and the unrelated queued work B completes normally.
    const terminal = s => ['done', 'failed', 'stopped'].includes(s)
    await waitUntil(() => rt.coordDb.getWork(workA.workId)?.status === 'needs_verification', 12_000, 'work A held in needs_verification')
    await waitUntil(() => terminal(rt.coordDb.getWork(workB.workId)?.status), 12_000, 'work B terminal')

    const parentWork = rt.coordDb.listWorks({ botId: 'main', limit: 20 }).find(w => w.kind === 'foreground')
    assert.ok(parentWork, 'caller foreground work exists')
    await waitUntil(() => {
      const rows = rt.coordDb.listInbox(parentWork.workId, { unreadOnly: false, includeNotes: true, limit: 100 })
      return rows.some(row => row.kind === 'result' && typeof row.payload?.renderedText === 'string' && row.payload.interrupted === true)
    }, 12_000, 'caller interruption notice delivered')
    const notice = rt.coordDb.listInbox(parentWork.workId, { unreadOnly: false, includeNotes: true, limit: 100 })
      .find(row => row.kind === 'result' && row.payload?.interrupted === true)
    assert.match(notice.payload.renderedText, new RegExp(workA.workRef ?? workA.workId), 'notice names the interrupted work')
    assert.match(notice.payload.renderedText, /writer_tool/, 'notice summarizes executed tools')
    assert.match(notice.payload.renderedText, /cancel_work/, 'notice gives the cancel action')
    assert.match(notice.payload.renderedText, /delegate_work/, 'notice gives the re-delegate action')
    await new Promise(r => setTimeout(r, 400))
    const noticeCount = rt.coordDb.listInbox(parentWork.workId, { unreadOnly: false, includeNotes: true, limit: 100 })
      .filter(row => row.kind === 'result' && row.payload?.interrupted === true).length
    assert.equal(noticeCount, 1, 'exactly one notice — no repeated spam')
    assert.equal(rt.coordDb.getWork(workA.workId).status, 'needs_verification', 'fail-closed hold preserved; nothing auto-settled or resumed')
  })
})
