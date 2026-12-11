// Regression and contract tests for context steward open-thread/tool awareness,
// head-tail context packing, and per-epoch <group_goal> delta delivery.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { buildHandoffPack, clipHeadTail, extractToolTrail } from '../src/host/context-pack.js'
import { VAULT_SHELL_TOOL } from '../src/host/constants.js'
import { extractOpenThreads, parseDecision, stewardRequest } from '../src/host/steward.js'
import { fakeContext } from './fake-ctx.js'

test('steward extractOpenThreads, stewardRequest, and brace-safe parseDecision work cleanly', () => {
  const msgs = [
    {
      role: 'user',
      content: [{ type: 'text', text: '[Handoff · part 1]\n## Progress\n- Done: step 1\n## Open threads\n- Finish migration v4\n- Run e2e suite\n## Next step\n- Run script' }],
    },
  ]
  const threads = extractOpenThreads(msgs)
  assert.deepEqual(threads, ['- Finish migration v4', '- Run e2e suite'])

  const cpNone = [
    ...msgs,
    {
      role: 'user',
      content: [{ type: 'text', text: '<compacted-summary>\n[Checkpoint 1]\n- Done: all migrations\n- What remains: none\n- Exact data still needed: host=10.0.0.1\n\nYour own replies up to here are condensed above.\n</compacted-summary>' }],
    },
  ]
  assert.deepEqual(extractOpenThreads(cpNone), [], 'latest checkpoint with none must not fall through to older handoff or leak sibling bullet')

  const cpOpen = [
    {
      role: 'user',
      content: [{ type: 'text', text: '<compacted-summary>\n[Checkpoint 2]\n- What remains: finish v4 rollout\n  - verify metrics\n- Exact data still needed: host=10.0.0.1\n</compacted-summary>' }],
    },
    { role: 'user', content: [{ type: 'text', text: 'Does "[Handoff · part 1]" appear in logs?' }] },
  ]
  assert.deepEqual(extractOpenThreads(cpOpen), ['- finish v4 rollout', '- verify metrics'])

  const cpZh = [
    {
      role: 'user',
      content: [{ type: 'text', text: '[Handoff · part 2]\n## 未完成事项\n- 验证灰度指标\n## 下一步\n- 观察 15 分钟' }],
    },
  ]
  assert.deepEqual(extractOpenThreads(cpZh), ['- 验证灰度指标'])

  const req = stewardRequest({
    lines: [{ who: 'user', text: 'thanks' }],
    midTurn: false,
    checkpoints: 1,
    group: false,
    openThreads: threads,
    toolSummary: ['- [10:00] bash(npm test) -> error: 2 failed'],
  })
  assert.match(req, /Open threads carried from earlier/)
  assert.match(req, /Recent tool outcomes/)
  assert.equal(parseDecision('{"action":"compact","reason":"Code block {x: 1} still has failing tests"}'), 'compact')
  assert.equal(parseDecision('```json\n{"action":"switch","reason":"Done"}\n```'), 'switch')
  assert.equal(parseDecision('Earlier example:\n```json\n{"action":"switch"}\n```\nFinal answer: {"action":"compact","reason":"still running"}'), 'compact')
})

test('context-pack clipHeadTail preserves tail constraints and DEFAULT_TOOL_SKIP excludes VAULT_SHELL_TOOL', async () => {
  const longText = `HEAD_SPEC\n${'filler line '.repeat(400)}\nTAIL_CORRECTION_9443`
  const clipped = clipHeadTail(longText, 500, 'use read_own_chat')
  assert.match(clipped, /HEAD_SPEC/)
  assert.match(clipped, /TAIL_CORRECTION_9443/)

  const pack = await buildHandoffPack({
    lines: [{ seq: 1, time: 1000, who: 'user', text: `User: ${longText}` }],
    budget: 2000,
    listBudget: 500,
    recentLineMax: 600,
  })
  assert.match(pack.recent[0], /TAIL_CORRECTION_9443/)

  const trail = await extractToolTrail([
    { type: 'tool/call', time: 2, data: { callId: 'v1', name: VAULT_SHELL_TOOL, arguments: { command: 'secret' } } },
    { type: 'tool/call', time: 1, data: { callId: 'c1', name: 'bash', arguments: { command: 'npm test' } } },
  ])
  assert.equal(trail.length, 1)
  assert.match(trail[0], /bash\(npm test\)/)
})

test('group prompt sends full <group_goal> once per epoch, emits compact unchanged stub on steady rounds, re-sends on change or compaction, and keeps drafting full', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-hc-goal-delta-'))
  const ctx = fakeContext()
  let rt
  t.after(async () => {
    await rt?.ledger?.flush?.()
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const team = {
    version: 1, mainBotIds: ['m1'], revision: 1, whaleStored: true,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Lead', model: 'deepseek/v4', instructions: '', createdAt: 1 },
      b2: { id: 'b2', sessionId: 'b2', name: 'Coder', role: 'Coder', model: 'deepseek/v4', instructions: '', createdAt: 2 },
    },
    rooms: {
      r1: {
        id: 'r1', name: 'Ops', named: true, members: ['m1', 'b2'], admin: 'm1', mode: 'everyone', notice: '',
        sessions: { m1: 'gm1', b2: 'gb2' }, seq: 0, log: [],
      },
    },
    exchanges: [], exchangeTurns: {}, questions: {},
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({ contextWindow: 128_000, defaultMaxTokens: 8192 }),
      async *stream() { yield { type: 'text-delta', index: 0, text: 'ok' }; yield { type: 'finish', reason: { kind: 'stop' } } },
    },
    sessionController: {
      resolveAgent: async id => ({ agent: { id, session: { id, seq: 1, header: {} }, followup: () => {} } }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessions: { messageProjections: [], flush: async () => {} },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  rt = createRuntime(ctx, { home, memoryReview: false, memoryTidy: false })
  await rt.load()

  const delivered = []
  rt.deliver = async (args) => {
    delivered.push(args)
    setImmediate(() => rt.roomWaiters.get(args.exchangeId)?.resolve('Noted.'))
  }
  rt.ensureCapabilities = async () => {}

  const room = rt.roomOf('r1')
  const tool = (name, args, sessionId, extra = {}) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId }, ...extra })
  let eventSeq = 0
  const runRound = async (callId, userText) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: 'r1' }, { type: 'user/message', seq: ++eventSeq, data: { content: [{ type: 'text', text: userText }], source: { kind: 'user' } } })
    }
    await tool('group_relay', {}, 'r1', { callId, signal: AbortSignal.timeout(5_000) })
    const deadline = Date.now() + 3_000
    while ((delivered.length === 0 || rt.roomActive('r1')) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }

  const started = await tool('group_goal', {
    action: 'start',
    title: 'Zero-Downtime DB Cutover',
    objective: 'Migrate ledger without downtime; never drop tables.',
    acceptance: 'All checksums match and p99 < 80ms.',
    stages: [
      { title: 'Shadow Sync', acceptance: 'Lag < 100ms', tasks: [{ bot: 'Coder', task: 'Start logical replication' }] },
      { title: 'Cutover', acceptance: 'Zero errors', tasks: [{ bot: 'Coder', task: 'Switch read/write traffic' }] },
    ],
  }, 'gm1')
  assert.match(started, /Started\./)

  await runRound('gc1', 'Kick off shadow sync')
  const r1 = delivered.find(d => d.sessionId === 'gm1')?.text ?? ''
  assert.match(r1, /<group_goal status="active">/)
  assert.match(r1, /never drop tables/)
  assert.doesNotMatch(r1, /unchanged="true"/)

  delivered.length = 0
  await runRound('gc2', 'Any replication lag?')
  const r2 = delivered.find(d => d.sessionId === 'gm1')?.text ?? ''
  assert.match(r2, /<group_goal status="active" unchanged="true">Goal "Zero-Downtime DB Cutover" \(stage 1\/2\) is unchanged from earlier in this conversation\.<\/group_goal>/)
  assert.doesNotMatch(r2, /never drop tables/)

  const passed = await tool('group_goal', { action: 'pass', evidence: 'lag 12ms' }, 'gm1')
  assert.match(passed, /passed|Stage 2/i)
  delivered.length = 0
  await runRound('gc3', 'Ready for cutover?')
  const r3 = delivered.find(d => d.sessionId === 'gm1')?.text ?? ''
  assert.match(r3, /<group_goal status="active">/)
  assert.match(r3, /never drop tables/)
  assert.doesNotMatch(r3, /unchanged="true"/)

  delivered.length = 0
  await runRound('gc4', 'Double check cutover checklist')
  const r4 = delivered.find(d => d.sessionId === 'gm1')?.text ?? ''
  assert.match(r4, /unchanged="true">Goal "Zero-Downtime DB Cutover" \(stage 2\/2\)/)

  rt.contextRuntime.bumpEpoch('gm1', 'dsh-checkpoint')
  delivered.length = 0
  await runRound('gc5', 'Confirm final sign-off')
  const r5 = delivered.find(d => d.sessionId === 'gm1')?.text ?? ''
  assert.match(r5, /<group_goal status="active">/)
  assert.match(r5, /never drop tables/)
  assert.doesNotMatch(r5, /unchanged="true"/)

  room.goal = { id: 'g-draft', status: 'drafting', brief: 'Plan Q4 audit' }
  delivered.length = 0
  await runRound('gc6', 'First draft pass')
  delivered.length = 0
  await runRound('gc7', 'Second draft pass')
  const r7 = delivered.find(d => d.sessionId === 'gm1')?.text ?? ''
  assert.match(r7, /<group_goal status="drafting">/)
  assert.match(r7, /Plan Q4 audit/)
  assert.doesNotMatch(r7, /unchanged="true"/)
})
