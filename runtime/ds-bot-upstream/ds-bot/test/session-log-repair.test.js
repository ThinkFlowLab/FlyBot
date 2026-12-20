import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolResultPruner } from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { imageOffloadProjection } from '@deepseek-ai/dsh-compaction-image-offload/projection'
import { LocalJobRegistry } from '@deepseek-ai/dsh-jobs-local'
import { createToolResultMessage, createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import { SessionId } from '@deepseek-ai/dsh-session'
import { releasedV4SessionFormatCodec } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { SessionPersistenceCorruptionError } from '@deepseek-ai/dsh-session-persistence'
import { apply as applyJsonlPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { defineTool } from '@deepseek-ai/dsh-tools'
import * as toolJobs from '@deepseek-ai/dsh-tool-jobs'
import { createRuntime } from '../index.js'
import { CodeModeExecutor } from '../src/host/code-mode.js'
import { mountBrowserPlugin } from '../src/host/browser/mount.js'
import {
  diagnoseV4Log,
  parseSessionLogBuffer,
  planSessionLogRepair,
} from '../src/host/session-log-repair.js'
import { checkSessionLog, repairSessionDetailed } from '../bin/repair-session.mjs'
import { fakeContext } from './fake-ctx.js'

const CLI_PATH = fileURLToPath(new URL('../bin/ds-bot-cli.mjs', import.meta.url))
const HARNESS_LOADER = new URL('./harness-resolve.mjs', import.meta.url).href

function runCli(...args) {
  return spawnSync(process.execPath, ['--import', HARNESS_LOADER, CLI_PATH, ...args], { encoding: 'utf8' })
}

test('plugin CLI without the format catalog points to strict offline repair', (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'ds-bot-plugin-repair-')))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const plugin = join(cwd, 'node_modules', 'ds-bot')
  for (const file of ['package.json', 'bin/ds-bot-cli.mjs', 'bin/repair-session.mjs', 'src/host/api/auth.js', 'src/host/files.js', 'src/host/session-log-repair.js', 'src/shared/session-corruption.js']) {
    const target = join(plugin, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(new URL(`../${file}`, import.meta.url), target)
  }
  const env = { ...process.env, NODE_OPTIONS: '' }
  const input = 'log $archive\'s copy.v4.jsonl.zstd'
  const runPlugin = (...args) => spawnSync(
    process.execPath, [join(plugin, 'bin', 'ds-bot-cli.mjs'), 'repair-session', ...args],
    { encoding: 'utf8', cwd, env },
  )
  const text = runPlugin('--check', input)
  const json = runPlugin('--check', input, '--json')
  assert.equal(text.status, 1, text.stderr)
  assert.equal(json.status, 1, json.stderr)
  assert.match(text.stderr, /Quit DS Bot and .*DSH/)
  assert.match(text.stderr, /empty (folder|directory)/)
  assert.match(text.stderr, /docs\/known-issues\.md#/)
  assert.match(text.stderr, /npm exec/)
  const report = JSON.parse(json.stdout)
  assert.equal(report.repaired, false)
  assert.deepEqual(report.violations, [])
  assert.match(report.error, /Cannot find package '@deepseek-ai\/dsh-session-format-catalog'/)
  assert.match(report.guidance, /Quit DS Bot and .*DSH/)
  assert.ok(text.stderr.includes(report.guidance.replace(' --json ', ' ')))
  if (process.platform !== 'win32') {
    assert.match(report.guidance, /--package=@deepseek-ai\/dsh-session-format-catalog@\S+ -- ds-bot repair-session --check /)
    assert.ok(report.guidance.includes(`'${join(cwd, input).replaceAll("'", "'\\''")}'`))

    mkdirSync(join(cwd, 'sessions', 'nested'), { recursive: true })
    symlinkSync('sessions/nested', join(cwd, 'linked'), 'dir')
    const relative = 'linked/../session.v4.jsonl.zstd'
    const absolute = `${cwd}/${relative}`
    writeFileSync(join(cwd, 'sessions', 'session.v4.jsonl.zstd'), 'intended session')
    assert.equal(readFileSync(absolute, 'utf8'), 'intended session')
    for (const path of [relative, absolute]) {
      const repair = runPlugin('--in-place', path, '--json')
      assert.equal(repair.status, 1, repair.stderr)
      assert.ok(JSON.parse(repair.stdout).guidance.endsWith(`--in-place --json '${absolute}'`))
    }

    const removedCwd = join(cwd, 'removed-cwd')
    for (const path of [relative, absolute]) {
      mkdirSync(removedCwd)
      const repair = spawnSync('/bin/sh', [
        '-c', 'cd "$1" && rmdir "$1" && shift && exec "$@"', 'sh', removedCwd,
        process.execPath, join(plugin, 'bin', 'ds-bot-cli.mjs'), 'repair-session', '--check', path, '--json',
      ], { encoding: 'utf8', cwd, env })
      assert.equal(repair.status, 1, repair.stderr)
      assert.equal(repair.stderr, '')
      const { guidance, ...failure } = JSON.parse(repair.stdout)
      assert.deepEqual(failure, { repaired: false, error: report.error, violations: [] })
      assert.match(guidance, /docs\/known-issues\.md#/)
      if (path === relative) assert.doesNotMatch(guidance, /--package=/)
      else assert.ok(guidance.endsWith(`--check --json '${absolute}'`))
    }
  }

  rmSync(join(plugin, 'bin', 'repair-session.mjs'))
  const missingModule = runPlugin('--check', input, '--json')
  assert.equal(missingModule.status, 1, missingModule.stderr)
  const missingModuleReport = JSON.parse(missingModule.stdout)
  assert.match(missingModuleReport.error, /Cannot find module .*repair-session\.mjs/)
  assert.equal(missingModuleReport.guidance, undefined)
})

function zstdFrame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), {
    params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
  })
}

function writeV4ZstdLog(filePath, header, rawRows) {
  const headerLine = `${JSON.stringify(releasedV4SessionFormatCodec.encodeHeader(header, 0))}\n`
  const encodedRows = rawRows.map(ev => JSON.stringify(releasedV4SessionFormatCodec.encodeEvent(ev))).join('\n') + '\n'
  writeFileSync(filePath, Buffer.concat([zstdFrame(headerLine), zstdFrame(encodedRows)]))
}

async function bootRealSessionRuntime(t, { storageRoot, workspace, onTurn }) {
  const root = new Context()
  t.after(async () => {
    try { await root.fiber.dispose() } catch { /* ignore */ }
  })
  await mountAgentLoopTestDependencies(root)
  await root.plugin(TokenMeter)
  await root.plugin(ToolResultPruner, { thresholdChars: 128, headChars: 32, tailChars: 32 })
  await root.plugin(LocalJobRegistry)
  await root.plugin(toolJobs, { completionDelivery: 'wakeup' })

  let step = 0
  class TestAdapter extends LlmAdapter {
    providerInfo() { return { id: 'mock', name: 'mock' } }
    async listModels() { return [{ id: 'm', name: 'm', inputModalities: ['text', 'image'] }] }
    async resolveModel(provider, id) {
      return {
        provider,
        id,
        name: id,
        inputModalities: ['text', 'image'],
        context: { contextWindow: 50_000 },
        defaultMaxTokens: 4_000,
      }
    }
    async *stream(req) {
      step += 1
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
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } }
      yield { type: 'finish', reason: { kind: plan.toolCall ? 'tool-calls' : 'stop' } }
    }
  }
  root.llm.registerAdapter(['mock'], new TestAdapter())
  await applyJsonlPersistence(root, { root: storageRoot })
  await mountAgentLoopTestHarness(root)
  root.sessions.registerMessageProjection(imageOffloadProjection)
  const { agents, tools } = await new Promise(resolve => root.inject(['agents', 'tools'], resolve))
  return { root, agents, tools, workspace }
}

test('#2666 exact shape: repair-session drops 7 post-turn/end orphan tool/results, remaps sourceEventSeqs/image/offload/shadowedSeqs/delivery watermark, and cold-resumes cleanly', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2666-orphan-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const storageRoot = join(home, 'sessions')
  mkdirSync(storageRoot, { recursive: true })

  const { root, agents, tools } = await bootRealSessionRuntime(t, {
    storageRoot,
    workspace: home,
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-1', name: 'inspect_item', args: { id: 'a' } } }
      if (step === 2) return { text: 'Turn 1 finished.' }
      if (step === 3) return { toolCall: { id: 'tc-2', name: 'inspect_item', args: { id: 'b' } } }
      return { text: 'Turn 2 finished.' }
    },
  })

  tools.register(defineTool({
    name: 'inspect_item',
    description: 'Inspect an item',
    parameters: { id: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async ({ id }) => `item-${id} ` + 'x'.repeat(240),
  }))

  const sessionId = SessionId('bot-2666-orphan')
  const { agent } = await agents.create({
    sessionId,
    agentOptions: { provider: 'mock', model: 'm' },
    meta: { cwd: home },
  })
  const session = agent.session

  // Turn 1: produces a valid tool call + tool result and closes cleanly.
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'Run turn 1' }],
    source: { kind: 'user' },
  }))
  await agent.whenIdle()
  const turn1End = session.snapshotEvents().findLast(e => e.type === 'turn/end')
  assert.ok(turn1End, 'turn 1 must end cleanly')
  const validToolResult = session.snapshotEvents().find(e => e.type === 'tool/result')
  assert.ok(validToolResult, 'turn 1 must have a valid tool/result')

  // Inject the exact #2666 failure pattern: 7 late job tool/result rows (`surfaceOp: 'append'`)
  // written right after turn/end before the next turn/start.
  const orphanSeqs = []
  for (let i = 1; i <= 7; i += 1) {
    const appended = session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: `tc-late-job-${i}`,
        content: [{ type: 'text', text: `late background job output ${i}` }],
        isError: false,
      }),
    }, { surfaceOp: 'append', sourceEventSeqs: [validToolResult.sourceEventSeqs[0]] })
    orphanSeqs.push(appended.seq)
  }

  // Turn 2: runs after the 7 orphan rows, produces another tool/result and a user image message.
  const u2Msg = createUserMessage({
    content: [
      { type: 'text', text: 'Turn 2 with screenshot' },
      { type: 'image', mediaType: 'image/png', data: 'AAAA' },
    ],
    source: { kind: 'user' },
  })
  agent.followup(u2Msg)
  await agent.whenIdle()

  const eventsAfterTurn2 = session.snapshotEvents()
  const turn2UserImg = eventsAfterTurn2.find(e => e.type === 'user/message' && e.data?.id === u2Msg.id)
  const turn2ToolRes = eventsAfterTurn2.find(e => e.type === 'tool/result' && e.data?.message?.toolCallId === 'tc-2')
  assert.ok(turn2UserImg && turn2ToolRes)

  // Add an image/offload referencing the surviving user/message (whose seq will shift by -7)
  // AND a delivery-accepted watermark pointing at the last orphan seq (must clamp safely!).
  session.append('image/offload', {
    targets: [{ seq: turn2UserImg.seq, imageIndexes: [0] }],
  })
  session.append('session-log-deepseek/delivery-accepted', {
    sessionId,
    sessionFormatVersion: 4,
    throughSeq: orphanSeqs[6],
  })

  // Also add an idle compaction/summary + compact-checkpoint whose shadowed span includes
  // both surviving Turn 1 nodes AND the 7 orphan rows, simulating live compaction after orphans.
  const preCompactSurface = [...session.surface.nodes]
  const spanStartIdx = preCompactSurface.findIndex(seq => seq === validToolResult.seq)
  const spanEndIdx = preCompactSurface.findIndex(seq => seq === orphanSeqs[6])
  assert.ok(spanStartIdx >= 0 && spanEndIdx > spanStartIdx)
  const shadowedSeqs = preCompactSurface.slice(spanStartIdx, spanEndIdx + 1)
  session.append('compaction/start', { compactionId: 'cmp-1', turn: null })
  session.append('compaction/summary', {
    compactionId: 'cmp-1',
    summary: [{ type: 'text', text: 'Compacted summary' }],
    shadowedRange: { start: shadowedSeqs[0], end: shadowedSeqs.at(-1) },
    shadowedSeqs,
    shadowedTokenCount: 500,
    provider: 'mock',
    model: 'm',
  })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Compacted summary' }],
    source: { kind: 'compact-checkpoint', compactionId: 'cmp-1' },
  }), {
    surfaceOp: { op: 'replace', startSeq: shadowedSeqs[0], endSeq: shadowedSeqs.at(-1) },
    sourceEventSeqs: shadowedSeqs,
  })
  session.append('compaction/end', { compactionId: 'cmp-1', turn: null })

  await root.sessions.flush(session)
  const { location } = await root.sessionPersistence.stat(sessionId)
  assert.ok(location?.path, 'persisted log path must exist')
  const originalCorruptBytes = readFileSync(location.path)

  // Dispose live runtime so we test true cold-load rejection and cold-resume.
  await root.fiber.dispose()

  // 1) Fail-all `--check --json` must list all 7 orphan violations at once (not fail-fast).
  const checkRes = runCli('repair-session', '--check', '--json', location.path)
  assert.equal(checkRes.status, 1, 'corrupt log --check must exit 1')
  const checkReport = JSON.parse(checkRes.stdout)
  assert.equal(checkReport.valid, false)
  assert.equal(checkReport.repairable, true)
  assert.equal(checkReport.strategy, 'drop-orphan-tool-results')
  assert.equal(checkReport.droppedOrphanToolResults, 7)
  const orphanViolations = checkReport.violations.filter(v => v.code === 'tool-result-outside-step')
  assert.equal(orphanViolations.length, 7, 'fail-all diagnostics must report all 7 orphan tool/result violations')

  // 2) Offline 2-arg repair writes a validated copy without mutating the original file.
  const repairedPath = join(home, 'repaired.v4.jsonl.zstd')
  const repairRes = runCli('repair-session', location.path, repairedPath)
  assert.equal(repairRes.status, 0, repairRes.stderr)
  assert.match(repairRes.stdout, /Dropped 7 orphan tool\/result row\(s\)/)
  assert.deepEqual(readFileSync(location.path), originalCorruptBytes, '2-arg repair must never modify original')

  // Verify repaired log has valid multi-frame Zstd (Frame 0 = single header line) & 0 violations.
  const parsedRepaired = parseSessionLogBuffer(readFileSync(repairedPath))
  assert.equal(parsedRepaired.frameIssues.length, 0)
  assert.ok(parsedRepaired.frameCount >= 2, 'header and events must occupy separate Zstd frames')
  assert.equal(diagnoseV4Log(parsedRepaired.header, parsedRepaired.events).valid, true)

  // Verify remapped image/offload, compaction/summary, and clamped delivery-accepted watermark.
  const repairedImgOffload = parsedRepaired.events.find(e => e.type === 'image/offload')
  const repairedTurn2User = parsedRepaired.events.find(e => e.type === 'user/message' && e.data?.id === u2Msg.id)
  assert.equal(repairedImgOffload.data.targets[0].seq, repairedTurn2User.seq)
  const repairedWatermark = parsedRepaired.events.find(e => e.type === 'session-log-deepseek/delivery-accepted')
  assert.ok(repairedWatermark.data.throughSeq < repairedWatermark.seq)
  assert.equal(parsedRepaired.events.some(e => e.type === 'tool/result' && (e.data?.message?.toolCallId ?? '').startsWith('tc-late-job-')), false)

  // 3) Replace on disk, cold-resume a live DSH Agent on a brand-new runtime, and wake it!
  renameSync(repairedPath, location.path)
  const resumed = await bootRealSessionRuntime(t, {
    storageRoot,
    workspace: home,
    onTurn: () => ({ text: 'Awake after orphan repair!' }),
  })
  const { agent: resumedAgent } = await resumed.agents.resume({
    resumeSessionId: sessionId,
    agentOptions: { provider: 'mock', model: 'm' },
  })
  assert.ok(resumedAgent.session.snapshotEvents().length >= parsedRepaired.events.length)
  assert.ok(resumedAgent.session.deriveMessages().some(m => m.role === 'assistant' && m.content[0]?.text === 'Turn 2 finished.'))

  // Re-running repair-session on the valid log reports "already loads" and writes nothing.
  const again = runCli('repair-session', location.path, join(home, 'should-not-exist.zstd'))
  assert.equal(again.status, 0, again.stderr)
  assert.match(again.stdout, /already loads/)
  assert.equal(existsSync(join(home, 'should-not-exist.zstd')), false)

  // Wake the repaired Bot with a new prompt and verify it answers cleanly.
  resumedAgent.followup(createUserMessage({
    content: [{ type: 'text', text: 'Are you awake?' }],
    source: { kind: 'user' },
  }))
  await resumedAgent.whenIdle()
  assert.ok(resumedAgent.session.deriveMessages().some(m => m.role === 'assistant' && m.content[0]?.text === 'Awake after orphan repair!'))
})

test('repair-session moves out-of-turn replacement blocks across interleaved inter-turn events and --in-place preserves SHA-256-verified backup', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2666-interleaved-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const storageRoot = join(home, 'sessions')
  mkdirSync(storageRoot, { recursive: true })

  const { root, agents, tools } = await bootRealSessionRuntime(t, {
    storageRoot,
    workspace: home,
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-big', name: 'big_tool', args: {} } }
      return { text: 'Done.' }
    },
  })
  tools.register(defineTool({
    name: 'big_tool',
    description: 'Returns large output',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => 'BIG_PAYLOAD '.repeat(60),
  }))

  const sessionId = SessionId('bot-interleaved-replace')
  const { agent } = await agents.create({
    sessionId,
    agentOptions: { provider: 'mock', model: 'm' },
    meta: { cwd: home },
  })
  const session = agent.session

  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'Run big tool' }],
    source: { kind: 'user' },
  }))
  await agent.whenIdle()

  // Interleave an unrelated inter-turn event (model/selection) between turn/end and the
  // legacy out-of-turn prune replacement block.
  session.append('model/selection', { provider: 'mock', model: 'm' })
  const prune = root.toolResultPruner.pruneSession(session)
  assert.equal(prune.pruned.length, 1)

  const expectedMessages = session.deriveMessages()
  await root.sessions.flush(session)
  const { location } = await root.sessionPersistence.stat(sessionId)
  const originalBytes = readFileSync(location.path)
  await root.fiber.dispose()

  const details = repairSessionDetailed(location.path, undefined, { inPlace: true })
  assert.equal(details.repaired, true)
  assert.equal(details.movedBlocks, 1)
  assert.ok(details.backupPath && existsSync(details.backupPath), 'in-place repair must create verified backup')
  assert.deepEqual(readFileSync(details.backupPath), originalBytes, 'backup bytes must match original exactly')

  const checkAfter = checkSessionLog(location.path)
  assert.equal(checkAfter.valid, true)

  // Cold-resume through real DSH AgentService and verify exact message equivalence.
  const resumed = await bootRealSessionRuntime(t, { storageRoot, workspace: home, onTurn: () => ({ text: 'ok' }) })
  const { agent: resumedAgent } = await resumed.agents.resume({
    resumeSessionId: sessionId,
    agentOptions: { provider: 'mock', model: 'm' },
  })
  assert.deepEqual(resumedAgent.session.deriveMessages(), expectedMessages)
})

test('fail-all diagnostics report multiple distinct violations in one pass and refuse unsafe structural references', () => {
  const header = { type: 'session', version: 4, id: 'diag-multi', createdAt: 1, isSeeded: false, delegationDepth: 0 }
  const events = [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'step/start', time: 2, data: { turn: 1, step: 1 } },
    { seq: 2, type: 'user/message', time: 3, surfaceOp: 'append', data: createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }) },
    { seq: 3, type: 'step/end', time: 4, data: { turn: 1, step: 1 } },
    { seq: 4, type: 'turn/end', time: 5, data: { turn: 1, reason: { kind: 'completed' } } },
    // Violation 1: seq gap (jumps from 4 to 6) + Violation 2: orphan tool/result outside step
    { seq: 6, type: 'tool/result', time: 6, surfaceOp: 'append', data: { turn: 1, step: 1, message: createToolResultMessage({ callId: 'tc-orphan', content: [{ type: 'text', text: 'late' }] }) } },
    // Violation 3: image/offload targeting a non-surface seq (turn/end at seq 4)
    { seq: 7, type: 'image/offload', time: 7, data: { targets: [{ seq: 4, imageIndexes: [0] }] } },
    // Violation 4: command/done referencing the orphan seq 6 (unrepairable structural ref)
    { seq: 8, type: 'command/run', time: 8, data: { commandId: 'cmd-1', name: 'x', source: { kind: 'user' } } },
    { seq: 9, type: 'command/done', time: 9, data: { commandId: 'cmd-1', kind: 'success', sourceEventSeq: 6 } },
  ]
  const frameIssues = [{ code: 'zstd-header-frame-multi-line', seq: -1, type: 'session', message: 'first Zstandard frame must contain only the single header line' }]
  const diag = diagnoseV4Log(header, events, { frameIssues })
  assert.equal(diag.valid, false)
  const codes = new Set(diag.violations.map(v => v.code))
  assert.ok(codes.has('zstd-header-frame-multi-line'))
  assert.ok(codes.has('seq-gap'))
  assert.ok(codes.has('tool-result-outside-step'))
  assert.ok(codes.has('image-offload-not-on-surface'))

  // Repair must fail closed because command/done structurally cites orphan seq 6.
  const plan = planSessionLogRepair(header, events, { frameIssues })
  assert.equal(plan.status, 'unrepairable')
  assert.equal(plan.repaired, false)
})

test('host prevention: CodeModeExecutor refuses tool/call and tool/result appends when turn or step is closed', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  class InlinePtcRuntime extends PtcRuntime {
    language = 'typescript'
    isolation = 'test'
    resolve(req) { return { ...req, cwd: process.cwd(), timeoutMs: 30_000 } }
    async run() { return { logs: [], value: 'done' } }
  }
  await ctx.plugin(InlinePtcRuntime)
  await provideWorkingDirectoryFixture(ctx)

  const executor = new CodeModeExecutor(ctx, { mode: 'hybrid' })
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 2, type: 'step/end', data: { turn: 1, step: 1 } },
    { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } },
  ]
  const agent = {
    ctx,
    session: {
      id: 's-closed',
      get seq() { return events.length },
      eventAt: seq => events[seq],
      header: { cwd: process.cwd() },
      append(type, data) {
        const ev = { seq: events.length, type, data }
        events.push(ev)
        return ev
      },
    },
  }

  await assert.rejects(
    () => executor.execute({
      calls: [{ type: 'tool-call', id: 'tc-code', name: 'run_code', arguments: JSON.stringify({ code: 'return 1', description: 'test' }) }],
      agent,
      log: { turn: 1, step: 1 },
      signal: new AbortController().signal,
    }),
    err => err?.code === 'CODE_MODE_CLOSED_TURN',
  )
  assert.equal(events.length, 4, 'must not append tool/call or tool/result after turn/end')
})

test('host prevention: browser/mount pre-step aborts screenshot replacement when turn closes across async await', async () => {
  const listeners = new Map()
  let turnOpen = true
  const appended = []
  const ctx = {
    on(event, fn) {
      listeners.set(event, fn)
      return () => listeners.delete(event)
    },
    get(name) {
      if (name === 'agents') {
        return { turnBoundaryOf: () => ({ openTurnStartSeq: turnOpen ? 0 : null }) }
      }
      return undefined
    },
    sessions: { flush: async () => {} },
    tools: { register() { return () => {} } },
    effect() {},
  }
  mountBrowserPlugin(ctx, {
    toolDefs: [{ name: 'browser_screenshot' }],
    defineTool: d => d,
    keyOf: async () => {
      // Simulate the turn closing while awaiting browser ownership resolution.
      turnOpen = false
      return 'bot-1'
    },
    profileRootOf: () => tmpdir(),
    attachmentsOf: () => ({}),
  })
  const preStep = listeners.get('agent/pre-step')
  assert.ok(typeof preStep === 'function')
  const toolCallEv = { seq: 1, type: 'tool/call', data: { name: 'browser_screenshot' } }
  const toolResEv = {
    seq: 2,
    type: 'tool/result',
    sourceEventSeqs: [1],
    data: {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: 'tc-shot',
        content: [{ type: 'image', mediaType: 'image/png', data: 'AAAA' }],
      }),
    },
  }
  const session = {
    seq: 3,
    surface: { nodes: [2], replaceGeneration: 0, contentGeneration: 0 },
    eventAt: seq => (seq === 1 ? toolCallEv : toolResEv),
    deriveEventMessage: ev => ev.data.message,
    append(type, data, opts) {
      appended.push({ type, data, opts })
      return { seq: 3 }
    },
  }
  let nextCalled = false
  await preStep({ agent: { session }, signal: new AbortController().signal }, async () => { nextCalled = true })
  assert.equal(nextCalled, true)
  assert.equal(appended.length, 0, 'must not append replacement tool/result after turn closed')
})

test('host quarantine & guidance: corrupt session is quarantined read-only with fail-all summary and cleared after offline repair', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2666-host-quarantine-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  // Create a real corrupt v4 log file with 2 orphan tool/result rows after turn/end.
  const logPath = join(home, 'session.v4.jsonl.zstd')
  const header = { version: 4, id: 's-corrupt', createdAt: 1, cwd: home, isSeeded: false, delegationDepth: 0 }
  const rows = [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'step/start', time: 2, data: { turn: 1, step: 1 } },
    { seq: 2, type: 'user/message', time: 3, surfaceOp: 'append', data: createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }) },
    { seq: 3, type: 'step/end', time: 4, data: { turn: 1, step: 1 } },
    { seq: 4, type: 'turn/end', time: 5, data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 5, type: 'tool/result', time: 6, surfaceOp: 'append', data: { turn: 1, step: 1, message: createToolResultMessage({ callId: 'tc-late-1', content: [{ type: 'text', text: 'late 1' }] }) } },
    { seq: 6, type: 'tool/result', time: 7, surfaceOp: 'append', data: { turn: 1, step: 1, message: createToolResultMessage({ callId: 'tc-late-2', content: [{ type: 'text', text: 'late 2' }] }) } },
  ]
  writeV4ZstdLog(logPath, header, rows)
  const originalBytes = readFileSync(logPath)

  let repairedOnDisk = false
  const warnings = []
  ctx = fakeContext()
  ctx.sessionPersistence = {
    stat: async (id) => (id === 's-corrupt' ? { header, location: { kind: 'jsonl', path: logPath } } : undefined),
  }
  ctx.sessionController = {
    resolveAgent: async (id) => {
      if (id === 's-corrupt' && !repairedOnDisk) {
        const err = new SessionPersistenceCorruptionError(`session "${id}": stored log is corrupt: SessionFormatError: tool/result does not match an open turn and step (raw log: ${logPath})`)
        err.code = 'session/log_unreadable'
        return { error: err }
      }
      return { agent: { id, session: { id } } }
    },
  }

  const rt = createRuntime(ctx, { home })
  rt.warn = (...args) => warnings.push(args.map(String).join(' '))

  // 1) First resolveAgent hits corruption -> quarantines read-only with actionable guidance.
  await assert.rejects(
    () => rt.resolveAgent('s-corrupt'),
    (error) => {
      assert.equal(error.code, 'session/log_unreadable')
      assert.match(error.message, /ds-bot repair-session/)
      assert.equal(error.corruptSession?.repairable, true)
      assert.equal(error.corruptSession?.droppedOrphanToolResults, 2)
      assert.equal(error.corruptSession?.violations?.length, 2)
      return true
    },
  )
  assert.deepEqual(readFileSync(logPath), originalBytes, 'host quarantine must never mutate user log on disk')
  assert.equal(warnings.length, 1, 'quarantine warning must be logged once')

  // Second attempt does not spam duplicate warnings.
  await assert.rejects(() => rt.resolveAgent('s-corrupt'), /ds-bot repair-session/)
  assert.equal(warnings.length, 1, 'repeated attempts must not spam quarantine warnings')
  assert.equal(rt.corruptSessionOf('s-corrupt')?.logPath, logPath)

  // 2) After offline repair, resolveAgent succeeds and clears the quarantine entry.
  const repaired = repairSessionDetailed(logPath, undefined, { inPlace: true })
  assert.equal(repaired.repaired, true)
  assert.equal(repaired.droppedOrphanToolResults, 2)
  repairedOnDisk = true

  const agent = await rt.resolveAgent('s-corrupt')
  assert.equal(agent.id, 's-corrupt')
  assert.equal(rt.corruptSessionOf('s-corrupt'), undefined, 'quarantine entry must clear once session loads cleanly')
})

test('live DSH runtime contract: cancelling an in-flight background job wait and delivering a late settlement cold-resumes with 0 violations', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2666-live-cancel-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const storageRoot = join(home, 'sessions')
  mkdirSync(storageRoot, { recursive: true })

  let jobDone
  let spawnedJobId
  const { root, agents, tools } = await bootRealSessionRuntime(t, {
    storageRoot,
    workspace: home,
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-spawn', name: 'spawn_bg_job', args: {} } }
      if (step === 2) return { text: 'Job started.' }
      if (step === 3) return { toolCall: { id: 'tc-wait', name: 'job_output', args: { job_id: spawnedJobId, wait: true } } }
      return { text: 'Late job handled cleanly.' }
    },
  })

  tools.register(defineTool({
    name: 'spawn_bg_job',
    description: 'Start a background job',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async (_args, exec) => {
      const done = Promise.withResolvers()
      jobDone = done
      spawnedJobId = root.jobs.start({
        kind: 'bash',
        label: 'slow background work',
        owner: exec.agent.id,
        toolCall: { callId: 'tc-spawn', rootCallId: 'tc-spawn' },
        run: () => ({ cancel: () => done.resolve({ status: 'killed' }), done: done.promise }),
      })
      return spawnedJobId
    },
  }))

  const waitSpy = t.mock.method(root.jobs, 'wait')
  const sessionId = SessionId('bot-2666-live-cancel')
  const { agent } = await agents.create({
    sessionId,
    agentOptions: { provider: 'mock', model: 'm' },
    meta: { cwd: home },
  })

  // Turn 1 starts the background job.
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Start background job' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  assert.ok(spawnedJobId)

  // Turn 2 blocks on job_output(wait: true), then user clicks Cancel mid-flight.
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Wait for background job' }], source: { kind: 'user' } }))
  const deadline = Date.now() + 5_000
  while (waitSpy.mock.callCount() === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.equal(waitSpy.mock.callCount(), 1)
  agent.cancel({ kind: 'user' })
  await agent.whenIdle()

  const cancelledEnd = agent.session.snapshotEvents().at(-1)
  assert.equal(cancelledEnd.type, 'turn/end')
  assert.equal(cancelledEnd.data.reason.kind, 'aborted')

  // Now the background job settles AFTER turn/end -> wakes a new turn via user/message notice,
  // never writing an orphan tool/result outside an open turn.
  jobDone.resolve({ status: 'completed', result: 'late result payload' })
  const wakeDeadline = Date.now() + 5_000
  while (!agent.session.snapshotEvents().some(e => e.seq > cancelledEnd.seq && e.type === 'turn/end') && Date.now() < wakeDeadline) {
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  await agent.whenIdle()
  await root.sessions.flush(agent.session)
  const { location } = await root.sessionPersistence.stat(sessionId)
  await root.fiber.dispose()

  const report = checkSessionLog(location.path)
  assert.equal(report.valid, true, `expected 0 violations, got: ${JSON.stringify(report.violations)}`)

  const resumed = await bootRealSessionRuntime(t, { storageRoot, workspace: home, onTurn: () => ({ text: 'Still healthy.' }) })
  const { agent: coldAgent } = await resumed.agents.resume({
    resumeSessionId: sessionId,
    agentOptions: { provider: 'mock', model: 'm' },
  })
  assert.ok(coldAgent.session.deriveMessages().some(m => m.role === 'assistant' && m.content[0]?.text === 'Late job handled cleanly.'))
})

test('host prevention: parts.js pre-step skips mid-turn pruning when signal is aborted or turn is closed', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2666-parts-abort-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['m1'],
    revision: 1,
    bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  let pruneCalls = 0
  const toolResultPruner = {
    pruneSession: () => {
      pruneCalls += 1
      return { pruned: [{ originalSeq: 2 }], charsRemoved: 1000 }
    },
  }
  const tokenMeter = {
    measure: () => ({ totalTokens: 48_000, nodes: [{ seq: 0, tokens: 1_000 }, { seq: 1, tokens: 47_000 }] }),
  }
  ctx = fakeContext({
    services: {
      toolResultPruner,
      tokenMeter,
      agents: { turnBoundaryOf: () => ({ openTurnStartSeq: null }) },
    },
  })
  ctx.llm = {
    listProviders: () => ['mock'],
    listModels: async () => [{ id: 'm', context: { contextWindow: 50_000 }, defaultMaxTokens: 4_000 }],
    resolveModelInfo: async () => ({ context: { contextWindow: 50_000 }, defaultMaxTokens: 4_000 }),
  }
  ctx.workspaceRegistry = {
    get: () => ({ id: 'ws-1', path: home }),
    list: () => [{ id: 'ws-1', path: home }],
  }
  const rt = createRuntime(ctx, { home })
  await rt.load()

  const preStep = ctx.listeners.get('agent/pre-step').find(fn => /adoptCompaction/.test(String(fn)))
  assert.ok(typeof preStep === 'function')
  const session = {
    id: 'm1',
    seq: 2,
    header: { cwd: home },
    surface: { nodes: [0, 1] },
    eventAt: () => undefined,
    requestHeader: () => ({ config: { provider: 'mock', model: 'm' } }),
    deriveMessages: () => [],
  }
  const aborted = AbortSignal.abort(new Error('cancelled'))
  await preStep({
    agent: {
      id: 'm1',
      session,
      inbox: { nextStep: [], nextTurn: [], remove() {}, prepend() {} },
      whenIdle: async () => {},
    },
    step: 2,
    messages: [],
    signal: aborted,
  }, async () => ({ kind: 'continue' }))
  assert.equal(pruneCalls, 0, 'aborted/closed pre-step must never invoke pruneSession')
})

test('malformed image/offload targets never crash repair planner or host noteCorruptSession, and checkSessionLog preserves manual-title and native DSH errors', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-repair-malformed-'))
  let ctx
  // Node 24 runs t.after hooks FIFO: dispose the runtime before removing `dir` so background
  // writes and SQLite handles never race rmSync (ENOTEMPTY / Windows EPERM).
  t.after(async () => {
    await ctx?.dispose()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const header = { type: 'session', version: 4, id: 's-malformed', createdAt: 1000, isSeeded: false, delegationDepth: 0 }
  const events = [
    { seq: 0, time: 1001, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 1002, type: 'user/message', surfaceOp: 'append', data: { turn: 1, source: { kind: 'user' }, message: createUserMessage('hi') } },
    { seq: 2, time: 1003, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 3, time: 1004, type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{}' } },
    { seq: 4, time: 1005, type: 'tool/result', surfaceOp: 'append', sourceEventSeqs: [3], data: { turn: 1, step: 1, message: createToolResultMessage({ callId: 'c1', content: [{ type: 'text', text: 'ok' }], isError: false }) } },
    { seq: 5, time: 1006, type: 'step/end', data: { turn: 1, step: 1 } },
    { seq: 6, time: 1007, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 7, time: 1008, type: 'session/title', data: { title: 'Manual', source: { kind: 'user' }, messageSeqs: [1] } },
    { seq: 8, time: 1009, type: 'image/offload', data: { targets: [null] } },
    { seq: 9, time: 1010, type: 'tool/result', surfaceOp: { op: 'replace', startSeq: 4, endSeq: 4 }, sourceEventSeqs: [4], data: { turn: 1, step: 1, message: createToolResultMessage({ callId: 'c1', content: [{ type: 'text', text: '[pruned]' }], isError: false }) } },
  ]
  const plan = planSessionLogRepair(header, events)
  assert.equal(plan.status, 'unrepairable')
  const codes = new Set(plan.violations.map(v => v.code))
  assert.ok(codes.has('image-offload-invalid'))
  assert.ok(codes.has('title-manual-message-seqs'))

  // Also verify the reverse iff direction: non-user title with empty messageSeqs is flagged.
  const autoTitleDiag = diagnoseV4Log(header, [
    ...events.slice(0, 7),
    { seq: 7, time: 1008, type: 'session/title', data: { title: 'Auto', source: { kind: 'llm' }, messageSeqs: [] } },
  ])
  assert.ok(autoTitleDiag.violations.some(v => v.code === 'title-manual-message-seqs'))

  const logPath = join(dir, 's-malformed.v4.jsonl.zstd')
  const raw = [JSON.stringify(header), ...events.map(ev => JSON.stringify(ev))].join('\n') + '\n'
  writeFileSync(logPath, zstdCompressSync(Buffer.from(raw, 'utf8')))
  const checked = checkSessionLog(logPath)
  assert.equal(checked.valid, false)
  assert.ok(checked.violations.some(v => v.code === 'title-manual-message-seqs'))
  assert.ok(checked.violations.some(v => v.code === 'image-offload-invalid'))

  ctx = fakeContext()
  ctx.sessionPersistence = { stat: async () => ({ location: { path: logPath } }) }
  const rt = createRuntime(ctx, { home: dir })
  const record = await rt.noteCorruptSession('s-malformed', new Error('SessionFormatError: corrupt'))
  assert.equal(record.status, 'unrepairable')
  assert.ok(record.violations.length >= 2)
})
