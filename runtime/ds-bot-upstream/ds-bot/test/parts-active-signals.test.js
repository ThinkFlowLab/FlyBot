import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { createRuntime } from '../index.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { install as installParts } from '../src/host/parts.js'
import { fakeContext } from './fake-ctx.js'

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  return predicate()
}

// -----------------------------------------------------------------------------
// Fix 4: activeWorkSignals protects pending approvals & open required coordDb waits
// -----------------------------------------------------------------------------

function buildActiveSignalsHost({ tokens = 38_000, waitsForApproval = () => false, coordDb = null, taskStatus } = {}) {
  let stewardCalls = 0
  let switchesStarted = 0
  let condenseCalls = 0
  const ctx = fakeContext({
    services: {
      tokenMeter: { measure: () => ({ totalTokens: tokens }) },
      compaction: {
        compactIfNeeded: async () => null,
        // Simulate compaction unavailable/returning null so checkContext would fall through to switch
        // unless activeWorkSignals.hasLiveActivity blocks archiving below lines.hard.
        compactNow: async () => { condenseCalls += 1; return null },
        compactRegion: async () => null,
        summarize: async () => ({ summary: [] }),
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

  const bot = {
    id: 'b1', name: 'Chief', sessionId: 's1', model: 'mock/m', segments: [],
    ...(taskStatus !== undefined ? { tasks: [{ id: 't1', sessionId: 's1', status: taskStatus }] } : {}),
  }
  const session = {
    id: 's1', seq: 2, header: { cwd: '/tmp/team' },
    requestHeader: () => ({ config: { provider: 'mock', model: 'm' } }),
    deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'run task' }], source: { kind: 'user' } }],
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
    ctx, home: '/unused', config: { checkRatio: 0.7 }, // usable=46k, check=32.2k, hard=43.7k
    state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
    warn: () => {}, load: async () => {}, save: async () => {}, readOnly: () => undefined,
    tagUsage: messages => messages,
    botOf: id => rt.state.bots[id], roomOf: () => undefined, selfOf: () => 'b1',
    chatOf: () => bot.sessionId, sessionOfRoom: () => undefined,
    isBotSession: id => id === 's1' || id === 's2', isLocalAgentRef: () => false, isLocalAgentRoute: () => false,
    chatOwners: new Map([['s1', 'b1']]), groupOwners: new Map(), pastOwners: new Map(), roomOwners: new Map(),
    live: new Map(), liveOf: () => ({}), teamTools: [], groupSessionsOf: () => [], unreadOf: () => [],
    waitsForApproval,
    existingCoordDb: () => coordDb,
    taskBySession: taskStatus !== undefined ? () => ({ bot, task: bot.tasks[0] }) : undefined,
    eventsBackwards: async function* (_sid, _sig, _pages, scan) {
      yield { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'run task' }], source: { kind: 'user' } } }
      if (scan) scan.complete = true
    },
    resolveAgent: async () => agent,
    createSession: async () => { switchesStarted += 1; return 's2' },
    desiredModel: async () => 'mock/m', desiredEffort: async () => undefined,
    selectSessionModel: async () => {}, applyPermission: async () => {}, ensureCapabilities: async () => {},
    renewMemory: () => {}, moveSchedules: async () => {}, deliver: async () => {},
    teamFolder: () => '/tmp/team', workDirOf: () => '/tmp/team', isFolder: async () => true,
    roomProgress: new Map(),
  }
  installParts(rt)
  for (const listener of ctx.listeners.get('agent/created') ?? []) listener({ agent })
  const triggerIdle = async () => {
    for (const listener of ctx.listeners.get('agent/status') ?? []) listener({ agent, status: 'idle' })
    await new Promise(resolve => setTimeout(resolve, 60))
  }
  return {
    rt,
    triggerIdle,
    counts: () => ({ stewardCalls, condenseCalls, switchesStarted }),
  }
}

test('activeWorkSignals protects pending approvals below lines.hard from steward switch and archiving', async () => {
  // Between check (32.2k) and hard (43.7k) with pending approval: must short-circuit to compact (0 steward calls) AND never switch.
  const waiting = buildActiveSignalsHost({ tokens: 38_000, waitsForApproval: id => id === 's1' })
  await waiting.triggerIdle()
  assert.equal(waiting.counts().stewardCalls, 0, 'pending approval must short-circuit steward to compact')
  assert.equal(waiting.counts().switchesStarted, 0, 'pending approval must block part switch/archive below lines.hard')

  // Above lines.hard (44,500 >= 43,700): emergency switch is still allowed so the part cannot wedge.
  const hard = buildActiveSignalsHost({ tokens: 44_500, waitsForApproval: id => id === 's1' })
  await hard.triggerIdle()
  assert.equal(hard.counts().switchesStarted, 1, 'above lines.hard emergency switch must still proceed')
})

test('activeWorkSignals protects open required coordDb waits (call/ask/need_input) and resumes switching once resolved', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-active-coord-'))
  const db = openCoordinationDb({ path: join(dir, 'coordination.sqlite') })
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  db.ensureForegroundWork({ botId: 'b1', sessionId: 's1' })
  const child = db.createWork({
    workId: 'w-child-1',
    botId: 'b2',
    kind: 'task',
    logicalAddress: 'task:b2:1',
    parentWorkId: 'fg:b1',
    title: 'Sub work',
    originKind: 'bot_call',
  })
  const { wait } = db.addWait({
    workId: 'fg:b1',
    kind: 'call',
    targetId: `call:${child.workId}`,
    targetWorkId: child.workId,
    required: true,
  })

  const host = buildActiveSignalsHost({ tokens: 38_000, coordDb: db })
  await host.triggerIdle()
  assert.equal(host.counts().stewardCalls, 0, 'open required coordDb wait must short-circuit steward')
  assert.equal(host.counts().switchesStarted, 0, 'open required coordDb wait must block part switch below lines.hard')

  // Also verify ask (need_input) wait blocks switching.
  db.resolveWait({ waitId: wait.waitId, outcome: 'done' })
  const askWait = db.addWait({
    workId: 'fg:b1',
    kind: 'ask',
    targetId: `ask:${child.workId}`,
    targetWorkId: child.workId,
    required: true,
  })
  await host.triggerIdle()
  assert.equal(host.counts().switchesStarted, 0, 'open required ask/need_input wait must block part switch below lines.hard')

  // Once all required waits resolve, the part is free to switch!
  db.resolveWait({ waitId: askWait.wait.waitId, outcome: 'answered' })
  await host.triggerIdle()
  assert.equal(host.counts().stewardCalls, 1, 'after waits resolve, steward is consulted normally')
  assert.equal(host.counts().switchesStarted, 1, 'after waits resolve, idle switch proceeds')
})

test('activeWorkSignals is re-checked AFTER await canMakeRoom() so an approval opened mid-check blocks below-hard switch', async () => {
  let approvalOpen = false
  let switchesStarted = 0
  let releaseCanMakeRoom
  let canMakeRoomWaiting = false
  const canMakeRoomGate = () => new Promise((resolve) => {
    canMakeRoomWaiting = true
    releaseCanMakeRoom = resolve
  })

  const ctx = fakeContext({
    services: {
      tokenMeter: {
        measure: () => ({ totalTokens: 38_000 }),
        estimateMessage: msg => Math.ceil((msg.content ?? []).map(b => b.text ?? '').join('').length / 4),
      },
      compaction: {
        compactIfNeeded: async () => null,
        compactNow: async () => null,
        compactRegion: async () => null,
        summarize: async () => ({ summary: [] }),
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
    stream: (req) => (async function* () {
      const isSteward = req?.system?.includes('context steward') === true
      const text = isSteward ? JSON.stringify({ action: 'switch', reason: 'done' }) : VALID_NOTE
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
  }

  const bot = { id: 'b1', name: 'Chief', sessionId: 's1', model: 'mock/m', segments: [] }
  const session = {
    id: 's1', seq: 2, header: { cwd: '/tmp/team' },
    requestHeader: () => ({ config: { provider: 'mock', model: 'm' } }),
    // Include a handoff message and large history so canMakeRoom() runs its async scan and returns true!
    deriveMessages: () => [
      { role: 'user', content: [{ type: 'text', text: '[Handoff]' }], source: { kind: 'ds-bot', handoff: true } },
      { role: 'user', content: [{ type: 'text', text: 'x'.repeat(120_000) }], source: { kind: 'user' } },
    ],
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
  let scanCalls = 0
  const rt = {
    ctx, home: '/unused', config: { checkRatio: 0.7 }, // usable=46k, check=32.2k, hard=43.7k
    state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
    warn: () => {}, load: async () => {}, save: async () => {}, readOnly: () => undefined,
    tagUsage: messages => messages,
    botOf: id => rt.state.bots[id], roomOf: () => undefined, selfOf: () => 'b1',
    chatOf: () => bot.sessionId, sessionOfRoom: () => undefined,
    isBotSession: id => id === 's1' || id === 's2', isLocalAgentRef: () => false, isLocalAgentRoute: () => false,
    chatOwners: new Map([['s1', 'b1']]), groupOwners: new Map(), pastOwners: new Map(), roomOwners: new Map(),
    live: new Map(), liveOf: () => ({}), teamTools: [], groupSessionsOf: () => [], unreadOf: () => [],
    waitsForApproval: id => approvalOpen && id === 's1',
    eventsBackwards: async function* (_sid, _sig, _pages, scan) {
      scanCalls += 1
      // First scan is askSteward; second scan is inside await canMakeRoom()!
      if (scanCalls === 2) await canMakeRoomGate()
      yield { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'run task' }], source: { kind: 'user' } } }
      if (scan) scan.complete = true
    },
    resolveAgent: async () => agent,
    createSession: async () => { switchesStarted += 1; return 's2' },
    desiredModel: async () => 'mock/m', desiredEffort: async () => undefined,
    selectSessionModel: async () => {}, applyPermission: async () => {}, ensureCapabilities: async () => {},
    renewMemory: () => {}, moveSchedules: async () => {}, deliver: async () => {},
    teamFolder: () => '/tmp/team', workDirOf: () => '/tmp/team', isFolder: async () => true,
    roomProgress: new Map(),
  }
  installParts(rt)
  for (const listener of ctx.listeners.get('agent/created') ?? []) listener({ agent })

  // Start idle check while approvalOpen is false; pause inside canMakeRoom().
  for (const listener of ctx.listeners.get('agent/status') ?? []) listener({ agent, status: 'idle' })
  assert.equal(await waitFor(() => canMakeRoomWaiting), true, 'reached async canMakeRoom()')

  // Approval opens BEFORE canMakeRoom() finishes!
  approvalOpen = true
  releaseCanMakeRoom()
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(switchesStarted, 0, 'approval opened during await canMakeRoom() must block below-hard idle switch')

  // Once approval closes, next idle check switches cleanly.
  approvalOpen = false
  for (const listener of ctx.listeners.get('agent/status') ?? []) listener({ agent, status: 'idle' })
  assert.equal(await waitFor(() => switchesStarted === 1), true, 'after approval clears, idle switch proceeds')
})

test('checkLocal condensedUnmeasured respects activeWorkSignals below lines.hard and resumes switching once activity clears', async () => {
  let approvalOpen = false
  let switchesStarted = 0
  let localContext = { size: 50_000, used: 38_000, compactions: 0 }

  const ctx = fakeContext()
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  ctx.llm = {
    resolveModelInfo: async () => ({ context: { contextWindow: 50_000 } }),
  }

  const bot = { id: 'b1', name: 'CliBot', sessionId: 's1', model: 'codex/gpt-5', segments: [] }
  const session = {
    id: 's1', seq: 2, header: { cwd: '/tmp/team' },
    requestHeader: () => ({ config: { provider: 'codex', model: 'gpt-5' } }),
    deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'run cli task' }], source: { kind: 'user' } }],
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
    ctx, home: '/unused', config: { checkRatio: 0.7 }, // window=50k, check=35k, hard=47.5k
    state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
    warn: () => {}, load: async () => {}, save: async () => {}, readOnly: () => undefined,
    botOf: id => rt.state.bots[id], roomOf: () => undefined, selfOf: () => 'b1',
    chatOf: () => bot.sessionId, sessionOfRoom: () => undefined,
    isBotSession: id => id === 's1' || id === 's2',
    isLocalAgentRef: ref => String(ref).startsWith('codex/'),
    isLocalAgentRoute: provider => provider === 'codex',
    localAgentContext: id => (id === 's1' ? localContext : undefined),
    localAgentAsk: async () => JSON.stringify({ action: 'compact', reason: 'still working' }),
    localAgentCompact: async () => {
      // Simulate CLI compaction whose post-compaction token size is temporarily unmeasured (undefined).
      localContext = { size: 50_000, used: undefined, compactions: 1 }
      return 'ok'
    },
    localAgentNote: async () => ['Goals', 'Constraints and preferences', 'Progress', 'Decisions', 'Facts to keep', 'Open threads', 'Next step', 'Where to look'].map(n => `## ${n}\n- ok`).join('\n\n'),
    chatOwners: new Map([['s1', 'b1']]), groupOwners: new Map(), pastOwners: new Map(), roomOwners: new Map(),
    live: new Map(), liveOf: () => ({}), teamTools: [], groupSessionsOf: () => [], unreadOf: () => [],
    waitsForApproval: id => approvalOpen && id === 's1',
    eventsBackwards: async function* (_sid, _sig, _pages, scan) {
      yield { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'run cli task' }], source: { kind: 'user' } } }
      if (scan) scan.complete = true
    },
    resolveAgent: async () => agent,
    createSession: async () => { switchesStarted += 1; return 's2' },
    desiredModel: async () => 'codex/gpt-5', desiredEffort: async () => undefined,
    selectSessionModel: async () => {}, applyPermission: async () => {}, ensureCapabilities: async () => {},
    renewMemory: () => {}, moveSchedules: async () => {}, deliver: async () => {},
    teamFolder: () => '/tmp/team', workDirOf: () => '/tmp/team', isFolder: async () => true,
    roomProgress: new Map(),
  }
  installParts(rt)

  // Step 1: idle check triggers CLI compaction which leaves `used: undefined` -> enters `condensedUnmeasured`.
  for (const listener of ctx.listeners.get('agent/status') ?? []) listener({ agent, status: 'idle' })
  assert.equal(await waitFor(() => localContext.compactions === 1), true, 'CLI compacted into condensedUnmeasured')
  assert.equal(switchesStarted, 0)

  // Step 2: CLI reports `used: 38_000` (>= check 35k, < hard 47.5k) WHILE approval is pending!
  localContext = { size: 50_000, used: 38_000, compactions: 1 }
  approvalOpen = true
  for (const listener of ctx.listeners.get('agent/status') ?? []) listener({ agent, status: 'idle' })
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(switchesStarted, 0, 'condensedUnmeasured must NOT switch below lines.hard while approval is pending')

  // Step 3: Approval clears -> condensedUnmeasured was preserved and now switches cleanly!
  approvalOpen = false
  for (const listener of ctx.listeners.get('agent/status') ?? []) listener({ agent, status: 'idle' })
  assert.equal(await waitFor(() => switchesStarted === 1), true, 'after approval clears, condensedUnmeasured switches cleanly')
})

// -----------------------------------------------------------------------------
// Fix 5a: writeCheckpoint shrinks oversized summary unconditionally (not only forSwitch)
// -----------------------------------------------------------------------------

test('writeCheckpoint shrinks an oversized model summary during normal steward compaction instead of failing DSH size check', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-ckpt-shrink-'))
  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  await root.plugin(TokenMeter)
  await root.plugin(BasicCompactionEngine)

  const warnings = []
  let checkpointCalls = 0
  let turnNum = 0
  class VerboseCheckpointAdapter extends LlmAdapter {
    providerInfo() { return { id: 'mock', name: 'mock' } }
    async listModels() { return [{ id: 'm', name: 'm', inputModalities: ['text'] }] }
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 20_000 }, defaultMaxTokens: 2_000 }
    }
    async *stream(req) {
      if (['compaction', 'handoff', 'steward'].includes(req.purpose)) {
        const sys = req.system ?? ''
        const isSteward = sys.includes('context steward')
        if (!isSteward) checkpointCalls += 1
        // Deliberately emit a summary MUCH larger than the shadowed history (~40k chars / ~10k tokens)!
        const text = isSteward
          ? JSON.stringify({ action: 'compact', reason: 'still working' })
          : `VERBOSE_SUMMARY_ITEM_${'details '.repeat(5_000)}`
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      turnNum += 1
      const reply = `ANSWER_${turnNum}_${'x'.repeat(6_000)}`
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      // Turn 1 stays below check (9k); Turn 2 crosses check while the shadowed region (~3k tokens)
      // is much smaller than the verbose ~10k-token summary emitted by the model.
      yield { type: 'usage', usage: { inputTokens: turnNum === 1 ? 2_000 : 10_000, outputTokens: 1_500 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  root.llm.registerAdapter(['mock'], new VerboseCheckpointAdapter())
  await mountAgentLoopTestHarness(root)
  const { agents } = await new Promise(resolve => root.inject(['agents'], resolve))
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
    create: async () => ({ sessionId: 'part-should-not-open' }),
  })
  await new Promise(resolve => root.inject(['sessionTitle', 'workspaceRegistry', 'connection', 'sessionController'], resolve))

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, workspaceId: 'ws-1', mainBotIds: ['m1'], revision: 1,
    bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', instructions: '', createdAt: 1, model: 'mock/m' } },
    rooms: {}, exchanges: [], exchangeTurns: {}, questions: {},
  }))

  const rt = createRuntime(root, { home, checkRatio: 0.5, scheduleAttachWaitMs: 0 })
  const origWarn = rt.warn
  rt.warn = (...args) => { warnings.push(args.map(String).join(' ')); return origWarn?.(...args) }
  await rt.load()
  const { agent } = await agents.create({
    sessionId: 'm1',
    agentOptions: { provider: 'mock', model: 'm', maxTokens: 2_000 },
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

  await runTurn(`Question 1 ${'q'.repeat(6_000)}`)
  await runTurn(`Question 2 ${'q'.repeat(2_000)}`)
  assert.equal(await waitFor(() => checkpointCalls >= 1), true, 'steward triggered normal checkpoint compaction')
  assert.equal(
    await waitFor(() => agent.session.snapshotEvents().some(ev => ev.type === 'compaction/summary')),
    true,
    'normal steward compaction must commit the shrunk checkpoint in-place',
  )

  // Must commit checkpoint cleanly without DSH rejecting `"summary is not smaller than the shadowed content"`.
  assert.equal(
    warnings.some(w => w.includes('not smaller than the shadowed content')),
    false,
    `normal compaction must shrink verbose summary instead of failing DSH size check: ${warnings.join(' | ')}`,
  )
  assert.equal(rt.chatOf('m1'), 'm1', 'must stay on m1 instead of failing over to a part switch')
})

// -----------------------------------------------------------------------------
// Fix 5b: applyHandoffBudget reserves resident memory snapshot bytes
// -----------------------------------------------------------------------------

test('applyHandoffBudget accounts for resident memory snapshot bytes (reported or derived) so Part N+1 does not overshoot on turn 1', async () => {
  const runSwitch = async ({ memorySnapshotBytes, derivedMemoryBytes = 0 }) => {
    const followed = []
    const historyEvents = [
      { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: `OLDER_HISTORY_${'H'.repeat(1_200)}` }], source: { kind: 'user' } } },
      { type: 'assistant/message', seq: 2, time: 2, data: { message: { content: [{ type: 'text', text: `OLDER_REPLY_${'R'.repeat(1_200)}` }] } } },
      { type: 'user/message', seq: 3, time: 3, data: { content: [{ type: 'text', text: 'LATEST_MUST_STAY' }], source: { kind: 'user' } } },
    ]
    const ctx = fakeContext({ services: { tokenMeter: { measure: () => ({ totalTokens: 50_000 }) } } })
    ctx.logger = { warn: () => {}, info: () => {} }
    ctx.sessions = { flush: async () => {} }
    ctx.workspaceRegistry = { archiveSession: async () => {} }
    ctx.llm = { resolveModelInfo: async () => ({ context: { contextWindow: 4_000 } }) }

    const bot = { id: 'b1', name: 'Kai', sessionId: 's1', model: 'small-provider/tiny', appliedModel: 'big-provider/large', segments: [] }
    const derived = derivedMemoryBytes > 0
      ? [{ role: 'user', content: [{ type: 'text', text: 'M'.repeat(derivedMemoryBytes) }], source: { kind: 'ds-bot-own-memory', form: 'snapshot' } }]
      : []
    const session = {
      id: 's1', header: { cwd: '/tmp/team' },
      requestHeader: () => ({ config: { provider: 'big-provider', model: 'large' } }),
      deriveMessages: () => derived,
      toolHistory: () => [],
    }
    const agent = {
      id: 's1', session, status: 'idle',
      whenIdle: async () => {},
      runMaintenance: async job => job(AbortSignal.timeout(5_000)),
      inbox: { nextStep: [], nextTurn: [] },
      followup: message => followed.push(message),
      send: async () => {},
    }
    const fresh = {
      id: 's2',
      session: { id: 's2', header: { cwd: '/tmp/team' }, requestHeader: () => ({ config: {} }), deriveMessages: () => [], toolHistory: () => [] },
      status: 'idle',
      whenIdle: async () => {},
      runMaintenance: async job => job(AbortSignal.timeout(5_000)),
      inbox: { nextStep: [], nextTurn: [] },
      followup: message => followed.push(message),
      send: async () => {},
    }
    const rt = {
      ctx, home: '/unused', config: {},
      state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
      warn: () => {}, load: async () => {}, save: async () => {}, readOnly: () => undefined,
      botOf: id => rt.state.bots[id], roomOf: () => undefined, selfOf: () => 'b1',
      chatOf: () => 's1', sessionOfRoom: () => undefined,
      isBotSession: id => ['s1', 's2'].includes(id), isLocalAgentRef: () => false, isLocalAgentRoute: () => false,
      engineOf: ref => (String(ref).startsWith('small-provider/') ? 'small-engine' : 'big-engine'),
      engineOfBot: subject => (String(subject?.model).startsWith('small-provider/') ? 'small-engine' : 'big-engine'),
      engineNameOf: ref => ref,
      chatOwners: new Map([['s1', 'b1']]), groupOwners: new Map(), pastOwners: new Map(), roomOwners: new Map(),
      teamTools: [], live: new Map(), groupSessionsOf: () => [], unreadOf: () => [],
      ...(memorySnapshotBytes !== undefined ? { memorySnapshotBytes } : {}),
      eventsBackwards: async function* () {
        for (const event of [...historyEvents].reverse()) yield event
      },
      resolveAgent: async id => (id === 's2' ? fresh : agent),
      createSession: async () => 's2',
      desiredModel: async subject => subject.model, desiredEffort: async () => undefined,
      selectSessionModel: async () => {}, applyPermission: async () => {}, ensureCapabilities: async () => {},
      renewMemory: () => {}, moveSchedules: async () => {}, deliver: async () => {},
      teamFolder: () => '/tmp/team', workDirOf: () => '/tmp/team', isFolder: async () => true,
      roomProgress: new Map(),
    }
    installParts(rt)
    await rt.followEngine('b1')
    assert.equal(await waitFor(() => bot.sessionId === 's2'), true)
    return followed.map(m => m.content.map(b => b.text).join('')).join('\n')
  }

  // Baseline (0 resident memory bytes): older history fits cleanly inside 4,000-token window.
  const light = await runSwitch({ memorySnapshotBytes: () => 0 })
  assert.ok(light.includes('OLDER_HISTORY_'), 'without heavy memory snapshot, older history fits')

  // Explicit rt.memorySnapshotBytes(session.id) returning 6,000 bytes tightens availableBytes so older history trims.
  const viaHook = await runSwitch({ memorySnapshotBytes: () => 6_000 })
  assert.equal(viaHook.includes('OLDER_HISTORY_'), false, 'rt.memorySnapshotBytes must reduce availableBytes to leave room for memory snapshot')
  assert.ok(viaHook.includes('LATEST_MUST_STAY'), 'latest message stays verbatim')

  // Derived resident memory message (ds-bot-own-memory) without rt.memorySnapshotBytes also tightens availableBytes.
  const viaDerived = await runSwitch({ derivedMemoryBytes: 6_000 })
  assert.equal(viaDerived.includes('OLDER_HISTORY_'), false, 'derived ds-bot-own-memory snapshot must reduce availableBytes')
  assert.ok(viaDerived.includes('LATEST_MUST_STAY'), 'latest message stays verbatim')
})

test('deferred idle switch after non-empty checkpoint above check line survives >20 non-required waits and recovers without waiting for C/4 growth', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-active-defer-'))
  const db = openCoordinationDb({ path: join(dir, 'coordination.sqlite') })
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  db.ensureForegroundWork({ botId: 'b1', sessionId: 's1' })
  // Create 25 open non-required waits BEFORE the 1 open required wait to prove listWaits does not truncate at 20.
  for (let i = 0; i < 25; i += 1) {
    db.addWait({
      workId: 'fg:b1',
      kind: 'call',
      targetId: `opt:${i}`,
      required: false,
    })
  }
  const { wait: requiredWait } = db.addWait({
    workId: 'fg:b1',
    kind: 'call',
    targetId: 'req:26',
    required: true,
  })

  let currentTokens = 38_000
  let stewardCalls = 0
  let condenseCalls = 0
  let switchesStarted = 0
  const ctx = fakeContext({
    services: {
      tokenMeter: { measure: () => ({ totalTokens: currentTokens }) },
      compaction: {
        compactIfNeeded: async () => null,
        // Real non-empty checkpoint commits and shrinks 38k -> 34k (still >= check 32.2k, sets partBase = 34k).
        compactNow: async () => {
          condenseCalls += 1
          currentTokens = 34_000
          return { summary: 'checkpoint' }
        },
        compactRegion: async () => null,
        summarize: async () => ({ summary: [] }),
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

  const bot = { id: 'b1', name: 'Chief', sessionId: 's1', model: 'mock/m', segments: [] }
  const session = {
    id: 's1', seq: 2, header: { cwd: '/tmp/team' },
    requestHeader: () => ({ config: { provider: 'mock', model: 'm' } }),
    deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'run task' }], source: { kind: 'user' } }],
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
    ctx, home: '/unused', config: { checkRatio: 0.7 }, // usable=46k, check=32.2k, hard=43.7k, C/4=8.05k
    state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
    warn: () => {}, load: async () => {}, save: async () => {}, readOnly: () => undefined,
    tagUsage: messages => messages,
    botOf: id => rt.state.bots[id], roomOf: () => undefined, selfOf: () => 'b1',
    chatOf: () => bot.sessionId, sessionOfRoom: () => undefined,
    isBotSession: id => id === 's1' || id === 's2', isLocalAgentRef: () => false, isLocalAgentRoute: () => false,
    chatOwners: new Map([['s1', 'b1']]), groupOwners: new Map(), pastOwners: new Map(), roomOwners: new Map(),
    live: new Map(), liveOf: () => ({}), teamTools: [], groupSessionsOf: () => [], unreadOf: () => [],
    existingCoordDb: () => db,
    eventsBackwards: async function* (_sid, _sig, _pages, scan) {
      yield { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'run task' }], source: { kind: 'user' } } }
      if (scan) scan.complete = true
    },
    resolveAgent: async () => agent,
    createSession: async () => { switchesStarted += 1; return 's2' },
    desiredModel: async () => 'mock/m', desiredEffort: async () => undefined,
    selectSessionModel: async () => {}, applyPermission: async () => {}, ensureCapabilities: async () => {},
    renewMemory: () => {}, moveSchedules: async () => {}, deliver: async () => {},
    teamFolder: () => '/tmp/team', workDirOf: () => '/tmp/team', isFolder: async () => true,
    roomProgress: new Map(),
  }
  installParts(rt)
  for (const listener of ctx.listeners.get('agent/created') ?? []) listener({ agent })
  const triggerIdle = async () => {
    for (const listener of ctx.listeners.get('agent/status') ?? []) listener({ agent, status: 'idle' })
    await new Promise(resolve => setTimeout(resolve, 60))
  }

  // 1) Idle at 38k with 25 optional + 1 required wait: short-circuits steward, commits checkpoint (38k -> 34k),
  // sets partBase = 34k, and defers the below-hard switch because wait #26 is required.
  await triggerIdle()
  assert.equal(stewardCalls, 0, 'required wait #26 beyond 20 optional waits must still short-circuit steward')
  assert.equal(condenseCalls, 1, 'checkpoint ran once')
  assert.equal(switchesStarted, 0, 'below-hard switch must be deferred while required wait is open')
  assert.equal(rt.contextRuntime.partBaseOf('s1'), 34_000, 'partBase moved up to post-checkpoint 34k')

  // 2) Another idle while the required wait is STILL open at 34.5k: must not waste another compactNow pass.
  currentTokens = 34_500
  await triggerIdle()
  assert.equal(condenseCalls, 1, 'must not burn another compactNow while wait is still active')
  assert.equal(switchesStarted, 0)

  // 3) Resolve the required wait and finish a tiny turn (+1k to 35k, well below C/4 = 8.05k):
  // deferredSwitch must bypass the C/4 growth gate and switch immediately!
  db.resolveWait({ waitId: requiredWait.waitId, outcome: 'done' })
  currentTokens = 35_000
  await triggerIdle()
  assert.equal(stewardCalls, 1, 'steward runs once live activity clears without waiting for C/4 growth')
  assert.equal(switchesStarted, 1, 'deferred idle switch proceeds immediately after wait resolves')
})

test('steward LLM error preserves failure.code and failure.status for diagnostics and telemetry', async () => {
  const host = buildActiveSignalsHost({ tokens: 38_000 })
  const warnings = []
  host.rt.warn = (...args) => warnings.push(args)
  host.rt.assembleLlm = async () => ({
    finish: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: 'Too many requests' } },
    blocks: () => [],
  })

  await host.triggerIdle()
  const stewardWarn = warnings.find(args => typeof args[0] === 'string' && args[0].includes('steward'))
  assert.ok(stewardWarn, 'expected steward failure warning')
  const err = stewardWarn.find(arg => arg instanceof Error)
  assert.ok(err, 'expected Error argument in steward warning')
  assert.equal(err.code, 'RATE_LIMIT')
  assert.equal(err.status, 429)
})
