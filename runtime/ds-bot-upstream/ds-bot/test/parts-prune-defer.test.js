import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { ToolResultPruner } from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { RELEASED_V3_EVENT_TYPES, restoreReleasedV4Artifact } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createRuntime } from '../index.js'
import { isReplacementToolResult } from '../src/host/context-pack.js'
import { install as installParts } from '../src/host/parts.js'
import { output } from '../src/host/tools.js'
import { fakeContext } from './fake-ctx.js'

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  return predicate()
}

const loadThroughV4Reader = agent => restoreReleasedV4Artifact({
  header: { version: 4, id: agent.session.id, createdAt: 1, isSeeded: false, delegationDepth: 0 },
  inheritedEventCount: 0,
  events: agent.session.snapshotEvents(),
}, RELEASED_V3_EVENT_TYPES)

const captureInfo = (root) => {
  const logs = []
  const origInfo = root.logger.info
  root.logger.info = function (...args) {
    logs.push(args.map(String).join(' '))
    return origInfo.apply(this, args)
  }
  return logs
}

async function bootRealBot(t, { contextWindow = 50_000, defaultMaxTokens = 4_000, checkRatio = 0.8, toolExecute, onTurn } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-prune-defer-'))
  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  await root.plugin(TokenMeter)
  await root.plugin(ToolResultPruner, {})
  await root.plugin(BasicCompactionEngine)

  const calls = []
  class TestAdapter extends LlmAdapter {
    providerInfo() { return { id: 'mock', name: 'mock' } }
    async listModels() { return [{ id: 'm', name: 'm', inputModalities: ['text'] }] }
    async resolveModel(provider, id) {
      return {
        provider,
        id,
        name: id,
        inputModalities: ['text'],
        context: { contextWindow },
        defaultMaxTokens,
      }
    }
    async *stream(req) {
      if (['compaction', 'handoff', 'steward'].includes(req.purpose)) {
        const sys = req.system ?? ''
        const kind = sys.includes('context steward') ? 'steward' : 'compaction'
        calls.push({ kind, messages: req.messages })
        const text = kind === 'steward' ? JSON.stringify({ action: 'compact', reason: 'continue' }) : '- summary'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const step = calls.filter(c => c.kind === 'turn').length + 1
      calls.push({ kind: 'turn', step, sessionId: req.sessionId, messages: req.messages })
      const plan = await onTurn(step, req)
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

  root.llm.registerAdapter(['mock'], new TestAdapter())
  await mountAgentLoopTestHarness(root)
  const { agents, tools } = await new Promise(resolve => root.inject(['agents', 'tools'], resolve))
  tools.register(defineTool({
    name: 'inspect_file',
    description: 'Inspect a file path',
    parameters: { path: { type: 'string', description: 'File path to inspect' } },
    output,
    execute: async args => (toolExecute ? toolExecute(args) : `ok ${args.path}`),
  }))

  root.provide('sessionTitle', { setTitle: async () => {}, rename: async () => {} })
  root.provide('workspaceRegistry', {
    archiveSession: async () => {},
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
    page: async () => ({ records: [], hasMore: false }),
    create: async () => ({ sessionId: 'part-unused' }),
  })
  await new Promise(resolve => root.inject(['sessionTitle', 'workspaceRegistry', 'connection', 'sessionController'], resolve))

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

  // Deliberately omit config.checkTokens (the default for all users -> capIsBinding === false).
  const rt = createRuntime(root, { home, checkRatio, scheduleAttachWaitMs: 0 })
  await rt.load()
  const { agent } = await agents.create({
    sessionId: 'm1',
    agentOptions: { provider: 'mock', model: 'm', maxTokens: defaultMaxTokens },
    meta: { cwd: home },
  })
  t.after(async () => {
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const runTurn = async (text) => {
    const done = new Promise((resolve) => {
      const off = root.on('agent/status', ({ agent: a, status }) => {
        if (a.id === agent.id && status === 'idle') { off(); resolve() }
      })
    })
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await done
  }

  return { root, rt, agent, calls, runTurn }
}

test('deferred idle-prune fires inside next open turn in the 80%-94% dead-zone when checkTokens is unset', async (t) => {
  // usable = 50,000 - 4,000 = 46,000 -> check = 36,800 (80%), hard = 43,700 (95%).
  // Turn 1 tool output (~116k chars / ~29k tokens) + ~9k system/tools lands at ~38k–39k tokens
  // (~84% usable: strictly inside the 80%-94% dead-zone between lines.check and lines.hard).
  const hugeToolOutput = 'TRACE_LINE_0123456789_ABCDEF '.repeat(4_000)
  const { root, rt, agent, calls, runTurn } = await bootRealBot(t, {
    contextWindow: 50_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.8,
    toolExecute: async () => hugeToolOutput,
    onTurn: (step) => {
      if (step === 1) {
        return {
          toolCall: { id: 'tc-deadzone-1', name: 'inspect_file', args: { path: 'trace.log' } },
          usage: { inputTokens: 1_200, outputTokens: 80 },
        }
      }
      if (step === 2) {
        return { text: 'TURN1_ANALYZED', usage: { inputTokens: 32_000, outputTokens: 80 } }
      }
      return { text: 'TURN2_SHORT_REPLY', usage: { inputTokens: 3_000, outputTokens: 50 } }
    },
  })
  const logs = captureInfo(root)

  // Turn 1 ends at ~38.5k tokens (83.7% usable, below hard=43.7k).
  await runTurn('Inspect trace.log')
  assert.equal(await waitFor(() => logs.some(line => line.includes('deferring tool-result pruning'))), true, 'idle checkContext must defer pruning')
  assert.equal(agent.session.snapshotEvents().some(ev => ev.type === 'compaction/prune'), false, 'no prune while turn is closed')
  assert.doesNotThrow(() => loadThroughV4Reader(agent), 'session log stays v4-loadable after deferral')

  // Turn 2 is a tiny plain prompt — stays well below lines.hard (43,700)!
  // Without deferredPrune tracking, midTurnSoft === lines.hard and pruning NEVER fired here.
  await runTurn('Thanks, what is the next step?')

  const events = agent.session.snapshotEvents()
  const originalTool = events.find(ev => ev.type === 'tool/result' && ev.data?.message?.toolCallId === 'tc-deadzone-1')
  assert.ok(originalTool, 'original oversized tool result exists')
  assert.equal(events.some(ev => ev.type === 'compaction/prune'), true, 'deferred prune must execute inside Turn 2 pre-step')
  assert.equal(
    events.some(ev => isReplacementToolResult(ev) && (ev.sourceEventSeqs ?? []).includes(originalTool.seq)),
    true,
    'Turn 1 oversized tool result must be replaced inside Turn 2',
  )
  // The model call for Turn 2 (step 3) must already see the pruned tool output.
  const turn2Req = calls.find(c => c.kind === 'turn' && c.step === 3)
  assert.ok(turn2Req, 'Turn 2 LLM call executed')
  const toolText = turn2Req.messages.filter(m => m.role === 'tool').flatMap(m => m.content ?? []).map(b => b.text ?? '').join('\n')
  assert.match(toolText, /\[\.\.\. tool result middle pruned \.\.\.\]/)
  assert.equal(calls.filter(c => c.kind === 'steward' || c.kind === 'compaction').length, 0, 'zero LLM steward/compaction calls needed')
  assert.ok(rt.contextRuntime.partBaseOf('m1') < 36_800, 'partBase must be refreshed below lines.check after deferred prune')
  assert.doesNotThrow(() => loadThroughV4Reader(agent), 'v4 reader must load session cleanly after deferred prune inside open turn')
})

test('forgetSessionParts clears deferredPrune state cleanly on dispose/forget', async () => {
  const ctx = fakeContext({
    services: {
      toolResultPruner: {
        pruneContent: content => (content.some(b => (b.text?.length ?? 0) > 100) ? [{ type: 'text', text: '[pruned]' }] : null),
        pruneSession: () => { pruneCalls += 1; return { pruned: [{ originalSeq: 1 }], charsRemoved: 50_000 } },
      },
      tokenMeter: {
        measure: () => ({ totalTokens: 40_000 }),
        estimateMessage: msg => Math.ceil((msg.content ?? []).map(b => b.text ?? '').join('').length / 4),
      },
    },
  })
  ctx.sessions = { flush: async () => {} }
  ctx.llm = { resolveModelInfo: async () => ({ context: { contextWindow: 50_000 }, defaultMaxTokens: 4_000 }) }

  let pruneCalls = 0
  const toolEvent = { seq: 1, type: 'tool/result', data: { message: { role: 'tool', content: [{ type: 'text', text: 'X'.repeat(120_000) }] } } }
  const session = {
    id: 's1',
    seq: 2,
    header: { cwd: '/tmp' },
    surface: { nodes: [1] },
    eventAt: seq => (seq === 1 ? toolEvent : undefined),
    requestHeader: () => ({ config: { provider: 'mock', model: 'm' } }),
    deriveMessages: () => [{ role: 'tool', content: [{ type: 'text', text: 'X'.repeat(120_000) }] }],
  }
  const agent = { id: 's1', status: 'idle', session, inbox: { nextStep: [], nextTurn: [] } }
  const rt = {
    ctx, home: '/unused', config: {},
    state: { bots: { b1: { id: 'b1', name: 'Bot', sessionId: 's1', segments: [] } }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
    warn: () => {}, load: async () => {}, save: async () => {}, readOnly: () => undefined,
    botOf: id => rt.state.bots[id], roomOf: () => undefined, selfOf: () => 'b1', chatOf: () => 's1',
    sessionOfRoom: () => undefined, isBotSession: id => id === 's1', isLocalAgentRoute: () => false,
    chatOwners: new Map([['s1', 'b1']]), groupOwners: new Map(), pastOwners: new Map(), roomOwners: new Map(),
    live: new Map(), liveOf: () => ({}), teamTools: [], groupSessionsOf: () => [], unreadOf: () => [],
    workDirOf: () => '/tmp', teamFolder: () => '/tmp', isFolder: async () => true,
  }
  installParts(rt)

  // Trigger idle checkContext to mark s1 in deferredPrune.
  const statusListeners = ctx.listeners.get('agent/status') ?? []
  for (const listener of statusListeners) listener({ agent, status: 'idle' })
  await new Promise(resolve => setTimeout(resolve, 40))

  // Forget s1 before the next pre-step -> deferredPrune must be cleared.
  rt.forgetSessionParts('s1')
  const preStep = ctx.listeners.get('agent/pre-step').at(-1)
  await preStep({ agent, step: 1, messages: [], signal: AbortSignal.timeout(5_000) }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(pruneCalls, 0, 'forgetSessionParts must clear deferredPrune so no stale prune runs')
})

test('measureOf fallback counts text, reasoning, serialized tool-call args, and image tokens when tokenMeter is absent or throws', () => {
  const buildRt = (tokenMeter) => {
    const warnings = []
    const ctx = fakeContext(tokenMeter !== undefined ? { services: { tokenMeter } } : {})
    const rt = {
      ctx, home: '/unused', config: {},
      state: { bots: {}, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
      warn: (...args) => warnings.push(args.join(' ')),
      load: async () => {}, save: async () => {}, readOnly: () => undefined,
      botOf: () => undefined, roomOf: () => undefined, selfOf: () => undefined, chatOf: () => undefined,
      sessionOfRoom: () => undefined, isBotSession: () => false, isLocalAgentRoute: () => false,
      chatOwners: new Map(), groupOwners: new Map(), pastOwners: new Map(), roomOwners: new Map(),
      live: new Map(), teamTools: [], groupSessionsOf: () => [], unreadOf: () => [],
    }
    installParts(rt)
    return { rt, warnings }
  }

  const richMessages = [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Inspect these screenshots.' },
        { type: 'image', attachment: { attachmentId: 'img-1' } },
        { type: 'image', attachment: { attachmentId: 'img-2' } },
      ],
    },
    {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'R'.repeat(4_000) },
        { type: 'tool-call', id: 'tc1', name: 'write_file', arguments: { path: '/tmp/out.txt', content: 'A'.repeat(8_000) } },
      ],
    },
    {
      role: 'tool',
      content: [
        { type: 'text', text: 'ok' },
        { type: 'image', attachment: { attachmentId: 'img-3' } },
      ],
    },
  ]
  const session = { id: 's-rich', deriveMessages: () => richMessages }

  // 1) tokenMeter absent -> fallback estimates all block types (3 images = 4,800 + ~1,000 reasoning + ~2,000 tool-call args).
  const absent = buildRt(undefined)
  const absentTokens = absent.rt.sessionTokens(session)
  assert.ok(absentTokens >= 7_500, `absent tokenMeter must count images + reasoning + tool-call args, got ${absentTokens}`)

  // 2) tokenMeter throws -> warns once and produces the exact same rich fallback estimate.
  const broken = buildRt({ measure: () => { throw new Error('adapter boom') } })
  const brokenTokens = broken.rt.sessionTokens(session)
  const brokenTokens2 = broken.rt.sessionTokens(session)
  assert.equal(brokenTokens, absentTokens)
  assert.equal(brokenTokens2, absentTokens)
  assert.equal(broken.warnings.length, 1, 'broken tokenMeter warns only once')

  // 3) Compare against text-only session to prove non-text blocks materially contribute.
  const textOnlyTokens = absent.rt.sessionTokens({
    id: 's-text',
    deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'Inspect these screenshots.' }] }],
  })
  assert.ok(absentTokens - textOnlyTokens >= 7_000, 'images, reasoning, and tool-call args must add >= 7,000 tokens over text alone')
})

test('deferredPrune persists in state.contextParts across host restart and bypasses C/4 gate if post-prune tokens stay >= check', async () => {
  const sharedState = {
    bots: { b1: { id: 'b1', name: 'Bot', sessionId: 's1', segments: [] } },
    rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {},
  }
  let currentTokens = 40_000
  let stewardCalls = 0
  let switchesStarted = 0

  let prunable = true
  const makeHost = ({ pruneDropTo }) => {
    let pruneCalls = 0
    const ctx = fakeContext({
      services: {
        compaction: {
          compactIfNeeded: async () => null,
          compactNow: async () => null,
          compactRegion: async () => null,
          summarize: async () => ({ summary: [] }),
        },
        toolResultPruner: {
          pruneContent: () => (prunable && pruneDropTo !== undefined ? [{ type: 'text', text: '[pruned]' }] : null),
          pruneSession: () => {
            pruneCalls += 1
            if (pruneDropTo !== undefined) currentTokens = pruneDropTo
            return { pruned: [{ originalSeq: 1 }], charsRemoved: 20_000 }
          },
        },
        tokenMeter: {
          measure: () => ({ totalTokens: currentTokens }),
          estimateMessage: msg => Math.ceil((msg.content ?? []).map(b => b.text ?? '').join('').length / 4),
        },
      },
    })
    ctx.sessions = { flush: async () => {} }
    ctx.workspaceRegistry = { archiveSession: async () => {} }
    const VALID_NOTE = ['Goals', 'Constraints and preferences', 'Progress', 'Decisions', 'Facts to keep', 'Open threads', 'Next step', 'Where to look']
      .map(name => `## ${name}\n- ok`)
      .join('\n\n')
    ctx.llm = {
      resolveModelInfo: async () => ({ context: { contextWindow: 50_000 }, defaultMaxTokens: 4_000 }),
      stream: (req) => {
        const isSteward = req?.system?.includes('context steward') === true
        if (isSteward) stewardCalls += 1
        const text = isSteward ? JSON.stringify({ action: 'switch', reason: 'done' }) : VALID_NOTE
        return (async function* () {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    }
    const toolEvent = { seq: 1, type: 'tool/result', data: { message: { role: 'tool', content: [{ type: 'text', text: 'X'.repeat(120_000) }] } } }
    const session = {
      id: 's1',
      seq: 2,
      header: { cwd: '/tmp' },
      surface: { nodes: [1] },
      eventAt: seq => (seq === 1 ? toolEvent : undefined),
      append: (type) => {
        if (type === 'tool/result') {
          pruneCalls += 1
          if (pruneDropTo !== undefined) currentTokens = pruneDropTo
        }
        return { seq: 3 }
      },
      requestHeader: () => ({ config: { provider: 'mock', model: 'm' } }),
      deriveMessages: () => [{ role: 'tool', content: [{ type: 'text', text: 'X'.repeat(120_000) }] }],
      toolHistory: () => [],
    }
    const agent = {
      id: 's1', status: 'idle', session,
      whenIdle: async () => {},
      runMaintenance: async fn => fn(AbortSignal.timeout(5_000)),
      inbox: { nextStep: [], nextTurn: [] },
      followup: () => {},
      send: async () => {},
    }
    const rt = {
      ctx, home: '/unused', config: {},
      state: sharedState,
      warn: () => {}, load: async () => {}, save: async () => {}, readOnly: () => undefined,
      tagUsage: messages => messages,
      botOf: id => rt.state.bots[id], roomOf: () => undefined, selfOf: () => 'b1', chatOf: () => 's1',
      sessionOfRoom: () => undefined, isBotSession: id => id === 's1' || id === 's2', isLocalAgentRoute: () => false,
      chatOwners: new Map([['s1', 'b1']]), groupOwners: new Map(), pastOwners: new Map(), roomOwners: new Map(),
      live: new Map(), liveOf: () => ({}), teamTools: [], groupSessionsOf: () => [], unreadOf: () => [],
      eventsBackwards: async function* (_sid, _sig, _pages, scan) {
        yield { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } } }
        if (scan) scan.complete = true
      },
      resolveAgent: async () => agent,
      createSession: async () => { switchesStarted += 1; return 's2' },
      desiredModel: async () => 'mock/m', desiredEffort: async () => undefined,
      selectSessionModel: async () => {}, applyPermission: async () => {}, ensureCapabilities: async () => {},
      renewMemory: () => {}, moveSchedules: async () => {}, deliver: async () => {},
      workDirOf: () => '/tmp', teamFolder: () => '/tmp', isFolder: async () => true,
      roomProgress: new Map(),
    }
    installParts(rt)
    for (const listener of ctx.listeners.get('agent/created') ?? []) listener({ agent })
    return { ctx, rt, agent, pruneCalls: () => pruneCalls }
  }

  // 1) Host 1: idle checkContext at 40k (usable=46k, check=36.8k, hard=43.7k) defers pruning and persists flag in state.contextParts.
  const host1 = makeHost({ pruneDropTo: 38_000 })
  for (const listener of host1.ctx.listeners.get('agent/status') ?? []) listener({ agent: host1.agent, status: 'idle' })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(sharedState.contextParts?.s1?.deferredPrune, true, 'deferredPrune must persist in state.contextParts')

  // 2) Host 2 (simulated restart with same sharedState): set partBase = 38k (so C/4 gate would block small growth).
  // Deferred pruning runs at pre-step, drops 40k -> 38k (still >= check 36.8k), clears deferredPrune, and sets midTurnCondensed.
  const host2 = makeHost({ pruneDropTo: 38_000 })
  host2.rt.contextRuntime.setPartBase('s1', 38_000)
  const preStep = host2.ctx.listeners.get('agent/pre-step').at(-1)
  await preStep({ agent: host2.agent, step: 1, messages: [], signal: AbortSignal.timeout(5_000) }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(host2.pruneCalls(), 1, 'persisted deferredPrune must survive host restart and fire at next open pre-step')
  assert.equal(sharedState.contextParts?.s1?.deferredPrune, undefined, 'deferredPrune clears once executed')

  // 3) Turn ends at 38.5k (only +500 tokens above partBase 38k, far below C/4 = 9.2k) and no more prunable savings:
  // midTurnCondensed set during pre-step must bypass C/4 so turn-end checkContext switches cleanly!
  currentTokens = 38_500
  prunable = false
  for (const listener of host2.ctx.listeners.get('agent/status') ?? []) listener({ agent: host2.agent, status: 'idle' })
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(stewardCalls, 1, 'turn-end checkContext must not be blocked by C/4 when deferredPrune stayed >= check')
  assert.equal(switchesStarted, 1, 'steward switch must proceed at turn end')
})
