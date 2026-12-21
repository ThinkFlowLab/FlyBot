import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { ToolResultPruner } from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { LocalJobRegistry } from '@deepseek-ai/dsh-jobs-local'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { KNOWN_SESSION_EVENT_TYPES } from '@deepseek-ai/dsh-session'
import { apply as applyJsonlPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl'
import { RELEASED_V3_EVENT_TYPES, releasedV4SessionFormatCodec, restoreReleasedV4Artifact } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import * as toolJobs from '@deepseek-ai/dsh-tool-jobs'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createRuntime } from '../index.js'
import { decompressZstdFrames } from '../bin/repair-session.mjs'
import { HANDOFF_ACK, REPLY_KIND, SOURCE_KIND } from '../src/host/constants.js'
import { FORWARDED_UNKNOWN_SOURCE_KIND } from '../src/host/context-messages.js'
import { isReplacementToolResult } from '../src/host/context-pack.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { install as installParts } from '../src/host/parts.js'
import { output } from '../src/host/tools.js'
import { fakeContext } from './fake-ctx.js'

const NOTE_SECTIONS = ['Goals', 'Constraints and preferences', 'Progress', 'Decisions', 'Facts to keep', 'Open threads', 'Next step', 'Where to look']
const validNote = marker => NOTE_SECTIONS.map(name => `## ${name}\n- ${marker}`).join('\n\n')

const WAIT_TIMEOUT_FLOOR_MS = process.platform === 'win32' ? 20_000 : 10_000

async function waitFor(predicate, timeoutMs = WAIT_TIMEOUT_FLOOR_MS) {
  const deadline = Date.now() + Math.max(timeoutMs, WAIT_TIMEOUT_FLOOR_MS)
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  return predicate()
}

async function bootRealDshBot(t, {
  contextWindow = 50_000,
  defaultMaxTokens = 4_000,
  checkRatio = 0.5,
  withPruner = true,
  prunerConfig,
  onTurn,
  onSteward,
  onCheckpoint,
  onNote,
  toolExecute,
  config = {},
  localCodex = false,
  resumeFrom,
} = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-ctx-switch-'))
  const workspace = localCodex ? realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-ctx-workspace-'))) : (resumeFrom?.workspace ?? home)
  const [provider, model] = localCodex ? ['local-codex-cli', 'default'] : ['mock', 'm']
  const agentOptions = localCodex ? { provider, model }
    : { provider, model, maxTokens: defaultMaxTokens, reasoningEffort: 'high', temperature: 0.3 }
  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  await root.plugin(TokenMeter)
  if (withPruner) await root.plugin(ToolResultPruner, prunerConfig ?? {})
  await root.plugin(BasicCompactionEngine)

  const calls = []
  const archived = []
  let partCounter = 0

  class RealContractAdapter extends LlmAdapter {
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
        reasoning: {
          defaultEffort: 'high',
          efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }],
        },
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
          temperature: req.temperature,
          maxTokens: req.maxTokens,
          tools: req.tools,
          messages: req.messages,
        }
        calls.push(record)
        let reply
        if (isSteward && onSteward) reply = await onSteward(record, calls, req)
        else if (isNote && onNote) reply = await onNote(record, calls, req)
        else if (!isSteward && !isNote && onCheckpoint) reply = await onCheckpoint(record, calls, req)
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
  if (localCodex) {
    const fixture = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))
    const register = root.llm.registerAdapter.bind(root.llm)
    t.mock.method(root.llm, 'registerAdapter', (routes, adapter) => {
      if (adapter instanceof LocalAgentAdapter) {
        const spawn = adapter.deps.spawnEngine
        adapter.deps.spawnEngine = (kind, route, spec) => kind === 'codex'
          ? new CodexEngine(route, { ...spec, command: process.execPath, args: [fixture, '--folder-handoff', '--record', join(home, 'codex.jsonl')] }, { findExecutable: path => path })
          : spawn(kind, route, spec)
      }
      return register(routes, adapter)
    })
  }
  if (resumeFrom !== undefined) await applyJsonlPersistence(root, { root: resumeFrom.storageRoot })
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
    resolveByPath: async path => (!localCodex || path === workspace ? { id: 'ws-1', path: workspace } : undefined),
    create: async () => ({ id: 'ws-1', path: workspace }),
    get: () => ({ id: 'ws-1', path: workspace }),
    list: () => [{ id: 'ws-1', path: workspace }],
    listAll: async () => [{ id: 'ws-1', path: workspace }],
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
        agentOptions,
        meta: { cwd: cwd ?? workspace },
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
    bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', instructions: '', createdAt: 1, model: `${provider}/${model}` } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const rt = createRuntime(root, { home, checkRatio, scheduleAttachWaitMs: 0, ...config })
  await rt.load()
  const { agent } = resumeFrom === undefined
    ? await agents.create({ sessionId: 'm1', agentOptions, meta: { cwd: workspace } })
    : await agents.resume({ resumeSessionId: 'm1', agentOptions })
  t.after(async () => {
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    if (localCodex) rmSync(workspace, { recursive: true, force: true, maxRetries: 5 })
  })

  const runTurn = async (text, targetAgent = agent) => {
    const done = new Promise((resolve) => {
      const off = root.on('agent/status', ({ agent: a, status }) => {
        if (a.id === targetAgent.id && status === 'idle') { off(); resolve() }
      })
    })
    targetAgent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await done
  }

  return { root, rt, agent, agents, calls, archived, runTurn, home, workspace }
}

test('Codex update_bot saves a handoff note after interrupting its own suspended turn', { timeout: process.platform === 'win32' ? 45_000 : 15_000 }, async (t) => {
  const { rt, runTurn, home, workspace, agents, archived } = await bootRealDshBot(t, { localCodex: true, withPruner: false })
  const folder = join(workspace, 'project-alpha')
  mkdirSync(folder)
  await runTurn(`move-work-dir ${folder}`)
  assert.equal(rt.botOf('m1').workDir, folder)
  assert.ok(await waitFor(() => archived.includes('m1')), 'old part was not archived')
  const bot = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).bots.m1
  const segment = bot.segments.find(part => part.sessionId === 'm1')
  assert.equal(segment.fallback, undefined)
  assert.equal(segment.hasNote, true)
  assert.equal(agents.get(bot.sessionId).session.header.cwd, folder)
  const requests = readFileSync(join(home, 'codex.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const move = requests.findIndex(entry => entry.method === 'turn/start' && entry.params.input.some(item => item.text?.includes('move-work-dir')))
  assert.ok(move >= 0, 'the folder-change prompt never reached Codex')
  const { threadId } = requests[move].params
  const interrupt = requests.findIndex(entry => entry.method === 'turn/interrupt' && entry.params.threadId === threadId)
  const note = requests.findIndex(entry => entry.method === 'turn/start' && entry.params.threadId === threadId
    && entry.params.input.some(item => item.text?.includes('You are now writing a handoff note to yourself.')))
  assert.ok(move < interrupt && interrupt < note, 'the interrupted Codex thread writes its own note')
})

// -----------------------------------------------------------------------------
// P0-1A: Async idle switch race must not kill an already-running turn mid-flight
// -----------------------------------------------------------------------------
test('P0-1: slow idle steward deciding switch while a new multi-step turn runs does not kill or drop the turn', async (t) => {
  let stewardCalls = 0
  let releaseSteward
  const stewardStarted = new Promise(resolve => { releaseSteward = resolve })
  let finishSteward
  const stewardGate = new Promise(resolve => { finishSteward = resolve })
  let toolStarted
  const toolEntered = new Promise(resolve => { toolStarted = resolve })
  let releaseTool
  const toolGate = new Promise(resolve => { releaseTool = resolve })

  const big = 'Background specification block. '.repeat(2_600) // ~20k tokens
  const { rt, agent, calls, runTurn } = await bootRealDshBot(t, {
    contextWindow: 100_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.25, // usable=96k, check=24k (fresh part opens well below check)
    withPruner: false,
    onSteward: async () => {
      stewardCalls += 1
      if (stewardCalls === 1) {
        releaseSteward()
        await stewardGate
      }
      return { text: JSON.stringify({ action: 'switch', reason: 'topic finished' }) }
    },
    toolExecute: async ({ path }) => {
      toolStarted()
      await toolGate
      return `inspected ${path}: complete`
    },
    onTurn: async (step) => {
      if (step === 1) return { text: `TURN1_DONE\n${big}`, usage: { inputTokens: 6_000, outputTokens: 20_000 } }
      if (step === 2) return { toolCall: { id: 'tc-race-1', name: 'inspect_file', args: { path: 'src/app.js' } }, usage: { inputTokens: 27_000, outputTokens: 200 } }
      return { text: 'TURN2_FINAL_ANSWER', usage: { inputTokens: 27_500, outputTokens: 200 } }
    },
  })

  await runTurn('Finish task 1')
  await stewardStarted

  // Start Turn 2 while Turn 1's idle steward call is still awaiting!
  const turn2Done = runTurn('Run step 2 tool work')
  await toolEntered

  // Steward finishes now with action:'switch' WHILE Turn 2 is executing its tool!
  finishSteward()
  await new Promise(resolve => setTimeout(resolve, 40))

  // Atomic idle guard in startSwitch must have refused to register a switch job mid-turn.
  assert.equal(rt.isSwitchingPart('m1'), false, 'idle switch must bail out while a turn is running')

  releaseTool()
  await turn2Done

  // Verify Turn 2 finished cleanly on m1 with its real answer (not rejected/blocked or dropped).
  const turnEnds = agent.session.snapshotEvents().filter(ev => ev.type === 'turn/end')
  assert.equal(turnEnds.length, 2)
  assert.equal(turnEnds[1].data.reason.kind, 'completed', 'Turn 2 must complete normally without being rejected mid-flight')
  const assistantTexts = agent.session.snapshotEvents()
    .filter(ev => ev.type === 'assistant/message')
    .map(ev => ev.data.message.content.map(b => b.text ?? '').join(''))
  assert.ok(assistantTexts.some(text => text.includes('TURN2_FINAL_ANSWER')), 'Turn 2 final answer must land intact')

  // After Turn 2 returns to idle, the next idle context check switches cleanly to part-1.
  assert.equal(await waitFor(() => rt.chatOf('m1') === 'part-1' && !rt.isSwitchingPart('m1')), true, 'subsequent idle check should switch cleanly after Turn 2 ends')
  assert.ok(calls.some(c => c.kind === 'note'), 'subsequent idle switch writes its handoff note cleanly')
  await new Promise(resolve => setTimeout(resolve, 30))
})

// -----------------------------------------------------------------------------
// P0-1B: takeOverStep marks entry.switched=true & joinSwitch promotes mid-turn jobs
// -----------------------------------------------------------------------------
test('P0-1: takeOverStep sets entry.switched=true on past/job takeovers so phantom turns never settle, and mid-turn joinSwitch promotes resume', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-takeover-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const ctx = fakeContext()
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  const live = new Map()
  const liveOf = id => {
    let entry = live.get(id)
    if (entry === undefined) live.set(id, entry = {})
    return entry
  }
  const forwarded = []
  const agents = new Map()
  const makeAgent = (id) => ({
    id,
    status: 'running',
    session: { id, header: { cwd: home }, requestHeader: () => ({ config: { provider: 'deepseek', model: 'v4' } }), deriveMessages: () => [] },
    inbox: { nextStep: [], nextTurn: [], remove() {}, prepend() {} },
    whenIdle: async () => {},
    runMaintenance: () => new Promise(() => {}), // hold switch job open
    followup: msg => forwarded.push([id, msg]),
    inject: msg => forwarded.push([id, msg]),
  })
  agents.set('s-old', makeAgent('s-old'))
  agents.set('s-cur', makeAgent('s-cur'))
  agents.set('s-sw', makeAgent('s-sw'))

  const rt = {
    ctx,
    home,
    config: {},
    state: {
      bots: {
        b1: { id: 'b1', name: 'Bot1', sessionId: 's-cur', segments: [{ sessionId: 's-old' }] },
        b2: { id: 'b2', name: 'Bot2', sessionId: 's-sw', segments: [] },
      },
      rooms: {},
      prefs: {},
      exchanges: [],
      capabilities: { items: {} },
      switching: {},
      questions: {},
      views: {},
    },
    live,
    liveOf,
    load: async () => {},
    save: async () => {},
    warn: () => {},
    readOnly: () => undefined,
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    selfOf: id => (id === 's-sw' ? 'b2' : 'b1'),
    chatOf: id => rt.state.bots[id]?.sessionId,
    sessionOfRoom: () => undefined,
    isBotSession: id => id === 's-cur' || id === 's-sw',
    isLocalAgentRef: () => false,
    isLocalAgentRoute: () => false,
    chatOwners: new Map([['s-cur', 'b1'], ['s-sw', 'b2']]),
    groupOwners: new Map(),
    pastOwners: new Map([['s-old', { botId: 'b1' }]]),
    roomOwners: new Map(),
    teamTools: [],
    groupSessionsOf: () => [],
    unreadOf: () => [],
    ensureCapabilities: async () => {},
    resolveAgent: async id => agents.get(id),
    workDirOf: () => home,
    teamFolder: () => home,
    isFolder: async () => true,
    holdImOrigin: id => `im-origin:${id}`,
    dropImOrigin: () => {},
  }
  installParts(rt)
  const preStep = ctx.listeners.get('agent/pre-step').at(-1)

  // 1) Past-owner takeover on step 1 sets entry.switched=true so turns.js ignores phantom turn/end.
  liveOf('s-old').switched = false
  const pastRes = await preStep({
    agent: agents.get('s-old'),
    step: 1,
    messages: [createUserMessage({ content: [{ type: 'text', text: 'late msg' }], source: { kind: 'user' } })],
    signal: AbortSignal.timeout(5_000),
  }, async () => 'next')
  assert.deepEqual(pastRes, { kind: 'enter', messages: [] })
  assert.equal(liveOf('s-old').switched, true, 'past takeover must set entry.switched=true')
  assert.equal(forwarded.length, 1)

  // 2) Active switch job takeover on step 1 sets entry.switched=true, and step 2 promotes job.resume=true + info/joined.
  const b2 = agents.get('s-sw')
  b2.status = 'idle'
  rt.workDirOf = () => join(home, 'new-dir')
  await rt.followFolder({ botId: 'b2' })
  assert.equal(rt.isSwitchingPart('s-sw'), true)

  liveOf('s-sw').switched = false
  const step1Res = await preStep({
    agent: b2,
    step: 1,
    messages: [createUserMessage({ content: [{ type: 'text', text: 'during switch' }], source: { kind: 'user' } })],
    signal: AbortSignal.timeout(5_000),
  }, async () => 'next')
  assert.deepEqual(step1Res, { kind: 'enter', messages: [] })
  assert.equal(liveOf('s-sw').switched, true, 'active switch job step-1 takeover must set entry.switched=true')

  const job = [...rt.switchJobs()].find(item => item.botId === 'b2')
  assert.equal(job.resume, false)

  // Now simulate a step-2 intercept on the same job: must promote resume=true & capture info/joined/resumeOrigin.
  liveOf('s-sw').switched = false
  liveOf('s-sw').info = { kind: SOURCE_KIND, role: 'request', exchangeId: 'ex-1' }
  liveOf('s-sw').joined = [{ info: { kind: SOURCE_KIND, role: 'request', exchangeId: 'ex-2' }, text: 'joined' }]
  const step2Res = await preStep({
    agent: b2,
    step: 2,
    messages: [],
    signal: AbortSignal.timeout(5_000),
  }, async () => 'next')
  assert.deepEqual(step2Res, { kind: 'reject' })
  assert.equal(liveOf('s-sw').switched, true, 'active switch job step-2 takeover must set entry.switched=true')
  assert.equal(job.resume, true, 'step > 1 intercept must promote job.resume to true')
  assert.equal(job.info?.exchangeId, 'ex-1')
  assert.equal(job.joined?.length, 1)
  assert.equal(job.resumeOrigin, 'im-origin:s-sw')
})

// -----------------------------------------------------------------------------
// P1-1: Checkpoint preserves KV prefix cache on attempt 1, steps down on max-tokens,
//       and mid-turn size-error condense avoids wasted full-history writeNote retries
// -----------------------------------------------------------------------------
test('P1-1: checkpoint preserves route config on attempt 1 and steps down effort on max-tokens retry', async (t) => {
  let ckptAttempts = 0
  const big = 'Specification context block. '.repeat(1_500)
  const { calls, runTurn } = await bootRealDshBot(t, {
    contextWindow: 50_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.4,
    withPruner: false,
    onCheckpoint: async () => {
      ckptAttempts += 1
      if (ckptAttempts === 1) return { text: 'cut off mid thought', finishKind: 'max-tokens' }
      return { text: '- Done: summarized cleanly after lowering effort' }
    },
    onTurn: (step) => {
      if (step === 1) return { text: `TURN1\n${big}`, usage: { inputTokens: 2_000, outputTokens: 12_000 } }
      return { text: `TURN2\n${big}`, usage: { inputTokens: 14_000, outputTokens: 12_000 } }
    },
  })

  await runTurn('First request')
  await runTurn('Second request')
  assert.equal(await waitFor(() => calls.filter(c => c.kind === 'checkpoint').length === 2), true)

  const ckpts = calls.filter(c => c.kind === 'checkpoint')
  assert.equal(ckpts[0].reasoningEffort, 'high', 'attempt 1 must keep route reasoningEffort for KV cache hit')
  assert.equal(ckpts[0].maxTokens, 4_000, 'attempt 1 must keep full route maxTokens')
  assert.ok(Array.isArray(ckpts[0].tools) && ckpts[0].tools.length > 0, 'attempt 1 must keep tools for KV cache hit')
  assert.equal(ckpts[1].reasoningEffort, 'off', 'max-tokens retry must step down reasoningEffort to off')
  await new Promise(resolve => setTimeout(resolve, 30))
})

test('P1-1: writeCheckpoint spreads extra route config fields (temperature, stop) on attempt 1 and drops them on lowered-effort retry', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-ckpt-cfg-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const llmCalls = []
  let attempt = 0
  const compaction = {
    compactIfNeeded: async () => null,
    compactNow: async function (agent, signal) {
      return this.summarize({ messages: agent.session.deriveMessages().slice(0, 2), tools: [{ name: 'inspect_file' }] }, agent, signal)
    },
    compactRegion: async () => null,
    summarize: async () => { throw new Error('must be intercepted') },
  }
  ctx = fakeContext({ services: { compaction } })
  Object.assign(ctx, {
    llm: {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } }),
      stream: (options) => {
        llmCalls.push(options)
        attempt += 1
        return (async function* () {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: attempt === 1 ? 'cut' : 'Summary ok' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: attempt === 1 ? 'cut' : 'Summary ok' } }
          yield { type: 'finish', reason: { kind: attempt === 1 ? 'max-tokens' : 'stop' } }
        })()
      },
    },
    sessions: { messageProjections: [], flush: async () => {} },
    sessionController: {
      resolveAgent: async id => ({ agent: { id, session: { id, seq: 0 } } }),
      page: async () => ({ records: [], hasMore: false }),
    },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  await rt.load()

  const agent = {
    id: 'm1',
    status: 'idle',
    session: {
      id: 'm1',
      seq: 0,
      requestHeader: () => ({ config: { provider: 'mock', model: 'm', reasoningEffort: 'high', maxTokens: 12_000, temperature: 0.25, stop: ['DONE'] } }),
      deriveMessages: () => [
        { role: 'system', content: [{ type: 'text', text: 'sys' }] },
        { role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } },
      ],
      toolHistory: () => [],
    },
  }
  ctx.listeners.get('agent/created').find(fn => /adoptCompaction/.test(String(fn)))({ agent })
  const originalNow = compaction[Symbol.for('ds-bot/compaction')].compactNow
  await originalNow.call(compaction, agent, new AbortController().signal)

  assert.equal(llmCalls.length, 2)
  assert.equal(llmCalls[0].reasoningEffort, 'high')
  assert.equal(llmCalls[0].temperature, 0.25)
  assert.deepEqual(llmCalls[0].stop, ['DONE'])
  assert.equal(llmCalls[0].maxTokens, 12_000)
  assert.equal(llmCalls[1].reasoningEffort, 'off')
  assert.equal(llmCalls[1].maxTokens, 12_000)
})

test('P1-1: mid-turn condense recovers via trimmed transcript on size error, and skips full-history writeNote if still overflowing', async (t) => {
  const big = 'Overflow payload block. '.repeat(2_000)

  // Case A: Full-history checkpoint hits CONTEXT_WINDOW_EXCEEDED -> trimmed retry succeeds in-place.
  let ckptCallsA = 0
  const caseA = await bootRealDshBot(t, {
    contextWindow: 50_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.4, // usable=46k, hard=43.7k
    withPruner: false,
    onCheckpoint: async () => {
      ckptCallsA += 1
      if (ckptCallsA === 1) return { error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'prompt is too long' } }
      return { text: '- Done: recovered via trimmed transcript' }
    },
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-a1', name: 'inspect_file', args: { path: 'a.js' } }, usage: { inputTokens: 44_500, outputTokens: 200 } }
      return { text: `DONE_A\n${big.slice(0, 100)}`, usage: { inputTokens: 5_000, outputTokens: 200 } }
    },
  })
  await caseA.runTurn(`Work on A: ${big}`)
  const ckptsA = caseA.calls.filter(c => c.kind === 'checkpoint')
  assert.equal(ckptsA.length, 2, 'mid-turn size error must retry once with trimmed transcript')
  assert.equal(ckptsA[1].tools, undefined, 'trimmed retry must omit tools')
  assert.equal(caseA.rt.chatOf('m1'), 'm1', 'recovered in-place without needing a part switch')

  // Case B: Even trimmed checkpoint hits CONTEXT_WINDOW_EXCEEDED -> switch moves on with overflow:true and 0 full-history writeNote calls.
  const caseB = await bootRealDshBot(t, {
    contextWindow: 50_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.4,
    withPruner: false,
    onCheckpoint: async () => ({ error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'prompt is too long' } }),
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-b1', name: 'inspect_file', args: { path: 'b.js' } }, usage: { inputTokens: 44_500, outputTokens: 200 } }
      return { text: 'DONE_B', usage: { inputTokens: 5_000, outputTokens: 200 } }
    },
  })
  await caseB.runTurn(`Work on B: ${big}`)
  assert.equal(await waitFor(() => caseB.rt.chatOf('m1') === 'part-1' && !caseB.rt.isSwitchingPart('m1')), true, 'must switch parts after size-error condense failure')
  assert.equal(caseB.calls.filter(c => c.kind === 'note').length, 0, 'overflow part switch must skip guaranteed-to-fail full-history writeNote calls')
  await new Promise(resolve => setTimeout(resolve, 30))
})

// -----------------------------------------------------------------------------
// P1-4: Model-free toolResultPruner reclaims oversized tool outputs past lines.check
//       and lines.hard with ZERO LLM compaction/steward calls
// -----------------------------------------------------------------------------
test('P1-4: an idle check defers tool-result pruning to the next turn instead of writing outside one', async (t) => {
  const hugeToolOutput = 'LOG_LINE_0123456789 '.repeat(5_000) // ~100,000 chars (~25k tokens)
  const { root, agent, calls, runTurn, rt } = await bootRealDshBot(t, {
    contextWindow: 50_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.4, // usable=46,000, check=18,400
    withPruner: true,
    toolExecute: async () => hugeToolOutput,
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-huge-1', name: 'inspect_file', args: { path: 'huge.log' } }, usage: { inputTokens: 1_500, outputTokens: 100 } }
      return { text: 'DIALOGUE_INTACT: Analyzed huge.log successfully.', usage: { inputTokens: 27_000, outputTokens: 100 } }
    },
  })
  const logs = captureInfo(root)

  await runTurn('Check huge.log')
  // The idle check must see a prunable size and say that it defers it, not prune it.
  assert.equal(await waitFor(() => logs.some(line => line.includes('deferring tool-result pruning'))), true, 'idle check must report the deferral')
  await new Promise(resolve => setTimeout(resolve, 100))

  assert.equal(agent.session.snapshotEvents().some(ev => ev.type === 'compaction/prune'), false, 'an idle check must not record a prune outside a turn')
  assert.equal(calls.filter(c => c.kind === 'steward').length, 0, 'a deferral must not spend a steward LLM call')
  assert.equal(calls.filter(c => c.kind === 'checkpoint').length, 0, 'a deferral must not spend a checkpoint LLM call')
  assert.equal(calls.filter(c => c.kind === 'note').length, 0, 'a deferral must not switch the part')
  assert.equal(rt.chatOf('m1'), 'm1')

  // The history is untouched: the tool output is still whole and the dialogue is there.
  const derived = agent.session.deriveMessages()
  const allText = derived.map(m => (m.content ?? []).map(b => b.text ?? '').join('\n')).join('\n')
  assert.doesNotMatch(allText, /\[\.\.\. tool result middle pruned \.\.\.\]/)
  assert.match(allText, /DIALOGUE_INTACT: Analyzed huge\.log successfully\./)
  assert.match(allText, /Check huge\.log/)
})

// The Session-format reader rejects a tool/result replacement recorded outside an open
// turn, and that rejection makes the whole log unloadable with no way to heal it. The
// idle check used to write exactly that; these two tests load the log through the shipped
// v4 reader and then prove the deferred prune still lands inside the next turn.
const loadThroughV4Reader = (agent, knownEventTypes = RELEASED_V3_EVENT_TYPES) => restoreReleasedV4Artifact({
  header: { version: 4, id: agent.session.id, createdAt: 1, isSeeded: false, delegationDepth: 0 },
  inheritedEventCount: 0,
  events: agent.session.snapshotEvents(),
}, knownEventTypes)

test('reported cancelled job_output and late settlement keep the real DSH log readable', { timeout: 10_000 }, async (t) => {
  let jobId
  const done = Promise.withResolvers()
  const { root, agent, runTurn } = await bootRealDshBot(t, {
    onTurn: step => {
      if (step === 1) return { toolCall: { id: 'tc-start-job', name: 'inspect_file', args: { path: 'input.log' } } }
      if (step === 3) return { toolCall: { id: 'tc-wait-job', name: 'job_output', args: { job_id: jobId, wait: true } } }
      return { text: 'turn complete' }
    },
    toolExecute() {
      jobId = root.jobs.start({
        owner: agent.id, kind: 'bash', label: 'slow work',
        toolCall: { callId: 'tc-start-job', rootCallId: 'tc-start-job' },
        run: () => ({ cancel: () => done.resolve({ status: 'killed' }), done: done.promise }),
      })
      return jobId
    },
  })
  await root.plugin(LocalJobRegistry)
  await root.plugin(toolJobs, { completionDelivery: 'wakeup' })
  await new Promise(resolve => root.inject(['jobs'], resolve))
  const wait = t.mock.method(root.jobs, 'wait')
  await runTurn('start work')
  const pendingRead = runTurn('collect background job output')
  assert.ok(await waitFor(() => wait.mock.callCount() === 1))
  agent.cancel({ kind: 'user' })
  await pendingRead
  const cancelled = agent.session.snapshotEvents().at(-1)
  assert.equal(cancelled.type, 'turn/end')
  assert.equal(cancelled.data.reason.kind, 'aborted')
  done.resolve({ status: 'completed', result: 'late result' })
  const wasWoken = await waitFor(() => agent.session.snapshotEvents().some(e => e.seq > cancelled.seq && e.type === 'turn/end'))
  assert.ok(wasWoken)
  const events = agent.session.snapshotEvents()
  assert.equal(events[cancelled.seq + 1].type, 'job/settled')
  assert.ok(events.some(e => e.seq > cancelled.seq && e.type === 'user/message' && e.data.source.kind === 'tool-jobs'))
  assert.doesNotThrow(() => loadThroughV4Reader(agent, KNOWN_SESSION_EVENT_TYPES))
  const result = events.find(e => e.type === 'tool/result' && e.data.message.toolCallId === 'tc-wait-job')
  assert.ok(result.seq < cancelled.seq)
  agent.session.append(result.type, result.data, { surfaceOp: 'append', sourceEventSeqs: result.sourceEventSeqs })
  assert.throws(() => loadThroughV4Reader(agent, KNOWN_SESSION_EVENT_TYPES), /tool\/result does not match an open turn and step/)
})

test('cold-loading a v4 log retains turns after a legacy idle prune', async (t) => {
  const { root, agent, home, runTurn } = await bootRealDshBot(t, {
    prunerConfig: { thresholdChars: 256, headChars: 64, tailChars: 64 },
    toolExecute: async () => 'large output '.repeat(100),
    onTurn: step => step === 1
      ? { toolCall: { id: 'tc-old-prune', name: 'inspect_file', args: { path: 'huge.log' } } }
      : { text: 'turn complete' },
  })
  await runTurn('before legacy prune')
  assert.ok(loadThroughV4Reader(agent))
  const prune = root.toolResultPruner.pruneSession(agent.session)
  assert.equal(prune.pruned.length, 1)
  await runTurn('later turn to preserve')
  const priorReplacement = agent.session.eventAt(prune.pruned[0].replacementSeq)
  const replacement = agent.session.append('tool/result', priorReplacement.data, {
    surfaceOp: { op: 'replace', startSeq: priorReplacement.seq, endSeq: priorReplacement.seq },
    sourceEventSeqs: [priorReplacement.seq],
  })
  await runTurn('latest turn to preserve')
  const storageRoot = join(home, 'cold-store')
  await applyJsonlPersistence(root, { root: storageRoot })
  const header = { version: 4, id: agent.id, createdAt: 1, cwd: home, isSeeded: false, delegationDepth: 0 }
  const handle = await root.sessionPersistence.create(header)
  await handle.flush()
  await handle.close()
  const { location } = await root.sessionPersistence.stat(agent.id)
  const codec = releasedV4SessionFormatCodec
  const frame = rows => zstdCompressSync(Buffer.from(rows.map(row => JSON.stringify(row) + '\n').join('')), {
    params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
  })
  const corrupted = Buffer.concat([
    frame([codec.encodeHeader(header, 0)]),
    frame(agent.session.snapshotEvents().map(event => codec.encodeEvent(event))),
  ])
  writeFileSync(location.path, corrupted)
  await assert.rejects(async () => {
    const cold = await root.sessionPersistence.open(agent.id, 'read')
    try {
      await cold.read()
    } finally {
      await cold.close()
    }
  }, /tool\/result is outside an open turn/)

  const repairedPath = join(home, 'repaired.zstd')
  const cli = fileURLToPath(new URL('../bin/ds-bot-cli.mjs', import.meta.url))
  const loader = new URL('./harness-resolve.mjs', import.meta.url).href
  const repair = (input, output) => spawnSync(process.execPath, ['--import', loader, cli, 'repair-session', input, output], { encoding: 'utf8' })
  const result = repair(location.path, repairedPath)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Repaired 2 out-of-turn block\(s\)/)
  assert.deepEqual(readFileSync(location.path), corrupted)
  renameSync(repairedPath, location.path)

  const resumed = await bootRealDshBot(t, {
    resumeFrom: { storageRoot, workspace: home },
    onTurn: () => ({ text: 'Bot woke after repair.' }),
  })
  assert.deepEqual(resumed.agent.session.deriveMessages(), agent.session.deriveMessages())
  const events = resumed.agent.session.snapshotEvents()
  assert.deepEqual(events.find(e => e.type === 'tool/result' && e.time === replacement.time && e.seq === replacement.seq - 1)?.sourceEventSeqs,
    [priorReplacement.seq - 1])
  const valid = repair(location.path, repairedPath)
  assert.equal(valid.status, 0, valid.stderr)
  assert.match(valid.stdout, /already loads/)
  assert.equal(existsSync(repairedPath), false)
  await resumed.runTurn('wake the repaired Bot')
  assert.ok(resumed.agent.session.deriveMessages().some(m => m.role === 'assistant' && m.content[0]?.text === 'Bot woke after repair.'))
})

test('decompressZstdFrames reads concatenated multi-frame streams and rejects truncated or corrupt frames', () => {
  const frame = (text, checksum = true) => zstdCompressSync(Buffer.from(text), checksum
    ? { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }
    : undefined)
  const skippable = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 0x03, 0x00, 0x00, 0x00, 0xaa, 0xbb, 0xcc])
  const rlePayload = 'A'.repeat(200_000) + '\n'
  const second = '{"seq":1,"type":"user/message"}\n'
  const third = '{"seq":2,"type":"turn/end"}\n'
  const combined = Buffer.concat([frame('{"version":4}\n'), frame(''), skippable, frame(rlePayload), frame(second, false), frame(third)])
  assert.equal(decompressZstdFrames(combined).toString('utf8'), '{"version":4}\n' + rlePayload + second + third)

  // Truncating inside a frame's 4-byte checksum or payload must fail closed on every Node version (including Node 22).
  const f = frame('{"seq":0}\n')
  assert.throws(() => decompressZstdFrames(Buffer.alloc(0)), /empty/)
  assert.throws(() => decompressZstdFrames(Buffer.concat([frame('{"version":4}\n'), f.subarray(0, f.length - 1)])), /Truncated Zstandard frame checksum/)
  assert.throws(() => decompressZstdFrames(Buffer.concat([frame('{"version":4}\n'), f.subarray(0, f.length - 6)])), /Truncated Zstandard/)
  assert.throws(() => decompressZstdFrames(Buffer.concat([frame('{"version":4}\n'), Buffer.from('garbage')])), /Invalid Zstandard frame magic/)
  const badChecksum = Buffer.from(f)
  badChecksum[badChecksum.length - 1] ^= 0xff
  assert.throws(() => decompressZstdFrames(Buffer.concat([frame('{"version":4}\n'), badChecksum])))
})

// Records the runtime's own info lines (the idle check reports its deferral there); the
// wrapped method keeps its `this` so the logger service still works.
const captureInfo = root => {
  const logs = []
  const origInfo = root.logger.info
  root.logger.info = function (...args) { logs.push(args.map(String).join(' ')); return origInfo.apply(this, args) }
  return logs
}

test('P1-4: a Session whose idle check ran still loads through the DSH v4 reader', async (t) => {
  const hugeToolOutput = 'LOG_LINE_0123456789 '.repeat(5_000)
  const { root, agent, runTurn } = await bootRealDshBot(t, {
    contextWindow: 50_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.4,
    withPruner: true,
    toolExecute: async () => hugeToolOutput,
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-load-1', name: 'inspect_file', args: { path: 'huge.log' } }, usage: { inputTokens: 1_500, outputTokens: 100 } }
      return { text: 'LOADED_OK', usage: { inputTokens: 27_000, outputTokens: 100 } }
    },
  })
  const logs = captureInfo(root)

  await runTurn('Check huge.log')
  // Wait for the idle check to act: on the fixed tree it defers, on the unfixed one it prunes.
  assert.equal(await waitFor(() => logs.some(line => line.includes('deferring tool-result pruning')) || agent.session.snapshotEvents().some(ev => ev.type === 'compaction/prune')), true, 'the idle check must run')
  await new Promise(resolve => setTimeout(resolve, 100))

  assert.doesNotThrow(() => loadThroughV4Reader(agent), 'the log an idle check touched must still load in DSH')
})

test('P1-4: the prune deferred by an idle check lands inside the next turn and the log still loads', async (t) => {
  const first = 'LOG_LINE_0123456789 '.repeat(5_000)
  const second = 'SECOND_CHUNK_9876543210 '.repeat(4_000)
  const { root, agent, runTurn } = await bootRealDshBot(t, {
    contextWindow: 50_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.4, // hard=43,700, so the second tool output pushes the part past it
    withPruner: true,
    toolExecute: async ({ path }) => (path === 'second.log' ? second : first),
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-reclaim-1', name: 'inspect_file', args: { path: 'huge.log' } }, usage: { inputTokens: 1_500, outputTokens: 100 } }
      if (step === 2) return { text: 'FIRST_DONE', usage: { inputTokens: 27_000, outputTokens: 100 } }
      if (step === 3) return { toolCall: { id: 'tc-reclaim-2', name: 'inspect_file', args: { path: 'second.log' } }, usage: { inputTokens: 27_000, outputTokens: 100 } }
      return { text: 'SECOND_DONE', usage: { inputTokens: 30_000, outputTokens: 100 } }
    },
  })
  const logs = captureInfo(root)

  await runTurn('Check huge.log')
  assert.equal(await waitFor(() => logs.some(line => line.includes('deferring tool-result pruning'))), true, 'first turn must leave the prune deferred')
  assert.equal(agent.session.snapshotEvents().some(ev => ev.type === 'compaction/prune'), false, 'nothing may be pruned while the turn is closed')

  await runTurn('Check second.log')
  assert.equal(await waitFor(() => agent.session.snapshotEvents().some(ev => ev.type === 'compaction/prune')), true, 'the next turn must reclaim the deferred prune inside the turn')
  // Any prune would satisfy the line above; this names the row that was deferred, so a
  // prune that only takes the second turn's own output cannot stand in for the reclaim.
  const events = agent.session.snapshotEvents()
  const deferred = events.find(ev => ev.type === 'tool/result' && ev.data?.message?.toolCallId === 'tc-reclaim-1')
  assert.ok(deferred, 'the first turn must record the oversized tool result')
  assert.equal(events.some(ev => isReplacementToolResult(ev) && (ev.sourceEventSeqs ?? []).includes(deferred.seq)), true, 'the deferred tool result itself must be replaced by the next turn')
  assert.doesNotThrow(() => loadThroughV4Reader(agent), 'a prune recorded inside a turn must keep the log loadable')
})

test('P1-4: real DSH ToolResultPruner reclaims oversized tool outputs mid-turn past hard line without triggering LLM compaction', async (t) => {
  const hugeToolOutput = 'BUILD_OUTPUT_LINE_9876543210 '.repeat(6_000) // ~174k chars (~43.5k tokens)
  const { agent, calls, runTurn, rt } = await bootRealDshBot(t, {
    contextWindow: 50_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.4, // usable=46,000, hard=43,700
    withPruner: true,
    toolExecute: async () => hugeToolOutput,
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-mid-1', name: 'inspect_file', args: { path: 'build.log' } }, usage: { inputTokens: 1_500, outputTokens: 100 } }
      return { text: 'MID_TURN_COMPLETED_CLEANLY', usage: { inputTokens: 4_000, outputTokens: 100 } }
    },
  })

  await runTurn('Inspect build.log')
  assert.equal(agent.session.snapshotEvents().some(ev => ev.type === 'compaction/prune'), true, 'mid-turn pre-step must prune oversized tool output')
  assert.equal(calls.filter(c => c.kind === 'steward').length, 0, 'mid-turn pruning below hard line must skip steward LLM call')
  assert.equal(calls.filter(c => c.kind === 'checkpoint').length, 0, 'mid-turn pruning below hard line must skip compaction LLM call')
  assert.equal(rt.chatOf('m1'), 'm1')
  const turn2Msg = calls.filter(c => c.kind === 'turn')[1]?.messages ?? []
  const toolText = turn2Msg.filter(m => m.role === 'tool').map(m => (m.content ?? []).map(b => b.text ?? '').join('')).join('\n')
  assert.match(toolText, /\[\.\.\. tool result middle pruned \.\.\.\]/)
})

test('P1-4: mid-turn condense prunes oversized tool result in retained tail before running a second overflow compaction', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-tail-prune-'))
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

  const events = [
    { seq: 0, type: 'system/message', data: { content: [{ type: 'text', text: 'sys' }] } },
    { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: 'u1' }], source: { kind: 'user' } } },
    { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'a1' }] } } },
    { seq: 3, type: 'user/message', data: { content: [{ type: 'text', text: 'u2' }], source: { kind: 'user' } } },
    { seq: 4, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'a2' }] } } },
    { seq: 5, type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 'tc-1', name: 'inspect_file', arguments: '{}' }] } } },
    { seq: 6, type: 'tool/result', data: { message: { toolCallId: 'tc-1', content: [{ type: 'text', text: 'huge' }] } } },
  ]
  let tokens = 48_000 // > hard line (43,700)
  let pruneCalls = 0
  let regionCalls = 0
  let overflowCalls = 0
  const compaction = {
    compactIfNeeded: async () => { overflowCalls += 1; return { ok: true } },
    compactNow: async () => null,
    compactRegion: async () => {
      regionCalls += 1
      tokens = 45_000 // still >= hard target (43,700) because of giant tool result in retained tail
      return { ok: true }
    },
    summarize: async () => ({ summary: [] }),
  }
  const toolResultPruner = {
    pruneSession: () => {
      pruneCalls += 1
      if (pruneCalls === 1) return { pruned: [], charsRemoved: 0 } // nothing prunable before compactRegion
      tokens = 12_000 // pruner shrinks retained tail below check line!
      return { pruned: [{ originalSeq: 6 }], charsRemoved: 60_000 }
    },
  }
  const tokenMeter = {
    measure: () => ({
      totalTokens: tokens,
      nodes: [
        { seq: 0, tokens: 1_000 },
        { seq: 1, tokens: 12_000 },
        { seq: 2, tokens: 12_000 },
        { seq: 3, tokens: 9_000 },
        { seq: 4, tokens: 9_000 },
        { seq: 5, tokens: 1_000 },
        { seq: 6, tokens: 4_000 },
      ],
    }),
  }
  ctx = fakeContext({ services: { compaction, toolResultPruner, tokenMeter } })
  Object.assign(ctx, {
    llm: {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async () => ({ context: { contextWindow: 50_000 }, defaultMaxTokens: 4_000 }),
      stream: () => (async function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ action: 'compact', reason: 'stay' }) }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify({ action: 'compact', reason: 'stay' }) } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })(),
    },
    sessions: { messageProjections: [], flush: async () => {} },
    sessionController: {
      resolveAgent: async id => ({ agent: { id, session: { id, seq: events.length } } }),
      page: async () => ({ records: events.map(event => ({ event })), hasMore: false }),
    },
    workspaceRegistry: {
      get: () => ({ id: 'ws-1', path: home }),
      list: () => [{ id: 'ws-1', path: home }],
      resolveByPath: async () => ({ id: 'ws-1', path: home }),
      archiveSession: async () => {},
    },
  })
  const rt = createRuntime(ctx, { home, checkRatio: 0.4 })
  await rt.load()

  const agent = {
    id: 'm1',
    status: 'running',
    inbox: { nextStep: [], nextTurn: [] },
    session: {
      id: 'm1',
      seq: events.length,
      header: { cwd: home },
      surface: { nodes: events.map(e => e.seq) },
      eventAt: seq => events[seq],
      requestHeader: () => ({ config: { provider: 'mock', model: 'm' } }),
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'u1' }] }],
      toolHistory: () => [],
    },
  }
  const preStep = ctx.listeners.get('agent/pre-step').find(fn => /adoptCompaction/.test(String(fn)))
  const decision = await preStep({ agent, step: 2, messages: [], signal: AbortSignal.timeout(5_000) }, async () => ({ kind: 'enter', messages: [] }))

  assert.deepEqual(decision, { kind: 'enter', messages: [] })
  assert.equal(regionCalls, 1, 'retained-tail compactRegion runs once')
  assert.equal(pruneCalls, 2, 'pruner runs again when retained tail remains above check line')
  assert.equal(overflowCalls, 0, 'pruning retained tail below check line must avoid a second LLM overflow compaction')
})

// -----------------------------------------------------------------------------
// G-05: Group's own Session preserves room.workDir across system-prompt/assemble
// -----------------------------------------------------------------------------
test('G-05: group own Session preserves configured room.workDir and only falls back to teamFolder when deleted', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-g05-')))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const team = join(root, 'team')
  const project = join(root, 'group-project')
  mkdirSync(team, { recursive: true })
  mkdirSync(project, { recursive: true })

  const sets = []
  const notices = []
  const workingDirectory = {
    get: session => session.header.cwd,
    set: async (agent, dir) => {
      sets.push([agent.id, dir])
      agent.session.header.cwd = dir
    },
  }
  const ctx = fakeContext({ services: { workingDirectory } })
  const room = { id: 'r1', name: 'Ops', members: ['a'], workDir: project }
  const roomAgent = { id: 'r1', session: { id: 'r1', header: { cwd: project } } }
  const rt = {
    ctx,
    home: root,
    config: {},
    state: { bots: {}, rooms: { r1: room }, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
    live: new Map(),
    liveOf: () => ({}),
    load: async () => {},
    save: async () => {},
    warn: () => {},
    readOnly: () => undefined,
    botOf: () => undefined,
    roomOf: id => (id === 'r1' ? room : undefined),
    selfOf: () => undefined,
    chatOf: () => undefined,
    sessionOfRoom: () => 'r1',
    isBotSession: () => false,
    chatOwners: new Map(),
    groupOwners: new Map(),
    pastOwners: new Map(),
    roomOwners: new Map([['r1', 'r1']]),
    teamTools: [],
    workDirOf: place => (place?.roomId === 'r1' ? room.workDir : undefined),
    teamFolder: () => team,
    keepTeamFolder: async () => { mkdirSync(team, { recursive: true }); return team },
    isFolder: async dir => {
      try {
        const { statSync } = await import('node:fs')
        return statSync(dir).isDirectory()
      } catch {
        return false
      }
    },
    roomFolderNotice: async (roomId, wanted) => { notices.push([roomId, wanted]) },
  }
  installParts(rt)
  const assemble = ctx.listeners.get('system-prompt/assemble').at(-1)

  // 1) Configured room.workDir exists: must NOT be overwritten with teamFolder!
  let nextCalled = false
  await assemble({ contexts: [] }, { agent: roomAgent, signal: AbortSignal.timeout(5_000) }, async () => { nextCalled = true })
  assert.equal(nextCalled, true)
  assert.deepEqual(sets, [], 'room.workDir must be preserved, not forced back to teamFolder')
  assert.equal(roomAgent.session.header.cwd, project)
  assert.deepEqual(notices, [])

  // 2) Configured room.workDir deleted on disk: emits notice and falls back to teamFolder.
  rmSync(project, { recursive: true, force: true })
  await assemble({ contexts: [] }, { agent: roomAgent, signal: AbortSignal.timeout(5_000) }, async () => {})
  assert.deepEqual(notices, [['r1', project]])
  assert.deepEqual(sets, [['r1', team]])
  assert.equal(roomAgent.session.header.cwd, team)
})

// -----------------------------------------------------------------------------
// G-06 (#2150): a group that gets a folder later moves its own Session there, so the
// right column's file tree and terminal root at the group's folder, not the team one.
// -----------------------------------------------------------------------------
test('G-06: group own Session moves to a room.workDir configured after the Session started', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-g06-')))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const team = join(root, 'team')
  const project = join(root, 'group-project')
  mkdirSync(team, { recursive: true })
  mkdirSync(project, { recursive: true })

  const sets = []
  const workingDirectory = {
    get: session => session.header.cwd,
    set: async (agent, dir) => {
      sets.push([agent.id, dir])
      agent.session.header.cwd = dir
    },
  }
  const ctx = fakeContext({ services: { workingDirectory } })
  const room = { id: 'r1', name: 'Ops', members: ['a'], workDir: project }
  // The group was made before it had a folder, so its own Session still runs in the team folder.
  const roomAgent = { id: 'r1', session: { id: 'r1', header: { cwd: team } } }
  const rt = {
    ctx,
    home: root,
    config: {},
    state: { bots: {}, rooms: { r1: room }, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
    live: new Map(),
    liveOf: () => ({}),
    load: async () => {},
    save: async () => {},
    warn: () => {},
    readOnly: () => undefined,
    botOf: () => undefined,
    roomOf: id => (id === 'r1' ? room : undefined),
    selfOf: () => undefined,
    chatOf: () => undefined,
    sessionOfRoom: () => 'r1',
    isBotSession: () => false,
    chatOwners: new Map(),
    groupOwners: new Map(),
    pastOwners: new Map(),
    roomOwners: new Map([['r1', 'r1']]),
    teamTools: [],
    workDirOf: place => (place?.roomId === 'r1' ? room.workDir : undefined),
    teamFolder: () => team,
    keepTeamFolder: async () => { mkdirSync(team, { recursive: true }); return team },
    isFolder: async dir => {
      try {
        const { statSync } = await import('node:fs')
        return statSync(dir).isDirectory()
      } catch {
        return false
      }
    },
    roomFolderNotice: async () => {},
  }
  installParts(rt)
  const assemble = ctx.listeners.get('system-prompt/assemble').at(-1)

  let nextCalled = false
  await assemble({ contexts: [] }, { agent: roomAgent, signal: AbortSignal.timeout(5_000) }, async () => { nextCalled = true })
  assert.equal(nextCalled, true)
  assert.deepEqual(sets, [['r1', project]], 'the group Session must move to its configured folder')
  assert.equal(roomAgent.session.header.cwd, project)
})

// -----------------------------------------------------------------------------
// F7: Unified isWakingSource in HANDOFF_ACK & forward(), plus schedulesPending()
// -----------------------------------------------------------------------------
test('F7: bare HANDOFF_ACK never swallows REPLY_KIND, schedule, tool-jobs, subagent-settled, or agent-message, handles null source, and forward() wakes them', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-f7-sources-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const ctx = fakeContext()
  ctx.sessions = { flush: async () => {} }
  const calls = []
  const currentAgent = {
    id: 's-cur',
    session: { id: 's-cur' },
    inbox: { nextStep: [], nextTurn: [] },
    followup: msg => calls.push(['followup', msg.source?.kind ?? null]),
    inject: msg => calls.push(['inject', msg.source?.kind ?? null]),
  }
  const rt = {
    ctx,
    home,
    config: {},
    state: { bots: { b1: { id: 'b1', name: 'Bot1', sessionId: 's-cur', segments: [{ sessionId: 's-old' }] } }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
    live: new Map(),
    liveOf: () => ({}),
    load: async () => {},
    save: async () => {},
    warn: () => {},
    readOnly: () => undefined,
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    selfOf: () => 'b1',
    chatOf: () => 's-cur',
    sessionOfRoom: () => undefined,
    isBotSession: id => id === 's-cur',
    ownRequest: () => false,
    chatOwners: new Map([['s-cur', 'b1']]),
    groupOwners: new Map(),
    pastOwners: new Map([['s-old', { botId: 'b1' }]]),
    roomOwners: new Map(),
    teamTools: [],
    ensureCapabilities: async () => {},
    resolveAgent: async () => currentAgent,
  }
  installParts(rt)

  // 1) Check llm/stream bare HANDOFF_ACK interceptor across all waking & non-waking source kinds.
  const llmStream = ctx.listeners.get('llm/stream').at(-1)
  const handoffMsg = { role: 'user', content: [{ type: 'text', text: '[Handoff · part 2]' }], source: { kind: SOURCE_KIND, handoff: true, resume: false } }

  for (const kind of [REPLY_KIND, 'schedule', 'tool-jobs', 'subagent-settled', 'agent-message']) {
    let realCalled = false
    await llmStream({
      sessionId: 's-cur',
      messages: [handoffMsg, { role: 'user', content: [{ type: 'text', text: 'payload' }], source: { kind } }],
    }, () => { realCalled = true; return 'real-stream' })
    assert.equal(realCalled, true, `bare HANDOFF_ACK must NOT swallow source.kind=${kind}`)
  }

  // Non-waking sources (time-context, silent note, forwarded-unknown, null) paired with a bare handoff still get HANDOFF_ACK without throwing.
  for (const extraSource of [{ kind: 'time-context' }, { kind: SOURCE_KIND, role: 'note', silent: true }, { kind: FORWARDED_UNKNOWN_SOURCE_KIND }, null]) {
    let realCalled = false
    const stream = llmStream({
      sessionId: 's-cur',
      messages: [handoffMsg, { role: 'user', content: [{ type: 'text', text: 'ctx' }], source: extraSource }],
    }, () => { realCalled = true; return 'real-stream' })
    assert.equal(realCalled, false, `bare handoff with ${extraSource?.kind ?? 'null'} must still short-circuit`)
    let ack = ''
    for await (const chunk of stream) if (chunk.type === 'text-delta') ack += chunk.text
    assert.equal(ack, HANDOFF_ACK)
  }

  // 2) Check forward() from pastOwners wakes current part via followup() for all waking kinds,
  // and keeps non-waking / null-source messages non-waking (inject) with a non-user v4 source.kind.
  const preStep = ctx.listeners.get('agent/pre-step').at(-1)
  await preStep({
    agent: { id: 's-old', session: { id: 's-old' } },
    step: 1,
    messages: [
      createUserMessage({ content: [{ type: 'text', text: 'due' }], source: { kind: 'schedule' } }),
      createUserMessage({ content: [{ type: 'text', text: 'ans' }], source: { kind: REPLY_KIND } }),
      createUserMessage({ content: [{ type: 'text', text: 'job' }], source: { kind: 'tool-jobs' } }),
      createUserMessage({ content: [{ type: 'text', text: 'sub' }], source: { kind: 'subagent-settled' } }),
      createUserMessage({ content: [{ type: 'text', text: 'relay' }], source: { kind: 'agent-message', form: 'relay', senderSessionId: 'sub-1' } }),
      createUserMessage({ content: [{ type: 'text', text: 'clk' }], source: { kind: 'time-context' } }),
      { role: 'user', content: [{ type: 'text', text: 'null-src' }], source: null },
    ],
    signal: AbortSignal.timeout(5_000),
  }, async () => 'next')

  assert.deepEqual(calls, [
    ['followup', 'schedule'],
    ['followup', REPLY_KIND],
    ['followup', 'tool-jobs'],
    ['followup', 'subagent-settled'],
    ['followup', 'agent-message'],
    ['inject', 'time-context'],
    ['inject', FORWARDED_UNKNOWN_SOURCE_KIND],
  ])
})

test('F7: part switch keeps state.switching and defers archiving while schedulesPending() until schedule attaches, then moves and archives', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-f7-sched-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const teamDir = join(home, 'workspace')
  const nextDir = join(home, 'next-folder')
  mkdirSync(teamDir, { recursive: true })
  mkdirSync(nextDir, { recursive: true })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: { b1: { id: 'b1', name: 'Chief', sessionId: 's1', createdAt: 1, workDir: nextDir } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  let attachSchedule
  const archived = []
  const moved = []
  const agents = new Map()
  const makeAgent = (id, cwd) => ({
    id,
    status: 'idle',
    session: { id, seq: 0, header: { cwd }, requestHeader: () => ({ config: {} }), deriveMessages: () => [] },
    inbox: { nextStep: [], nextTurn: [], remove() {}, prepend() {} },
    whenIdle: async () => {},
    runMaintenance: async fn => fn(AbortSignal.timeout(5_000)),
    followup: () => {},
    inject: () => {},
    send: () => {},
  })
  agents.set('s1', makeAgent('s1', teamDir))

  ctx = fakeContext()
  ctx.inject = (deps, cb) => {
    if (Array.isArray(deps) && deps.includes('schedule')) attachSchedule = cb
  }
  ctx.sessions = { flush: async () => {} }
  ctx.sessionTitle = { rename: async () => {} }
  ctx.llm = { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) }
  ctx.workspaceRegistry = {
    get: () => ({ id: 'w1', path: teamDir }),
    list: () => [{ id: 'w1', path: teamDir }],
    resolveByPath: async () => ({ id: 'w1', path: teamDir }),
    create: async path => ({ id: 'w2', path }),
    archiveSession: async id => { archived.push(id) },
  }
  ctx.sessionController = {
    create: async ({ cwd }) => {
      agents.set('s2', makeAgent('s2', cwd ?? nextDir))
      return { sessionId: 's2' }
    },
    resolveAgent: async id => ({ agent: agents.get(id) }),
    selectModel: async () => {},
    page: async () => ({ records: [], hasMore: false }),
  }

  const rt = createRuntime(ctx, { home, scheduleAttachWaitMs: 30_000 })
  await rt.load()
  assert.equal(rt.schedulesPending(), true)

  // Trigger a folder part switch BEFORE schedule attaches.
  await rt.followFolder({ botId: 'b1' })
  assert.equal(await waitFor(() => rt.chatOf('b1') === 's2'), true)
  await new Promise(resolve => setTimeout(resolve, 50))

  // Old part MUST NOT be archived yet and MUST remain marked in state.switching.
  assert.deepEqual(archived, [], 'old part must not be archived while schedule service is pending')
  assert.ok(rt.state.switching.s1 !== undefined, 'state.switching must keep old part until schedules move')

  // Now DSH injects the schedule service: attach() must trigger heldBack(), move tasks, archive s1, and clear switching.
  attachSchedule({
    schedule: {
      catalog: async () => [{ id: 'task-1', status: 'active', target: { kind: 'session', sessionId: 's1' } }],
      edit: async req => { moved.push([req.id, req.patch?.target?.sessionId]); return { id: req.id } },
      list: async () => [],
    },
    effect: () => {},
  })

  assert.equal(await waitFor(() => archived.includes('s1') && rt.state.switching.s1 === undefined), true, 'attaching schedule must move tasks and archive deferred part')
  assert.deepEqual(moved, [['task-1', 's2']])
})

test('F7: when schedule service never attaches (automation disabled), grace timer retires deferred part cleanly', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-f7-grace-'))
  let ctx
  t.after(async () => {
    t.mock.timers.reset()
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const teamDir = join(home, 'workspace')
  const nextDir = join(home, 'next-folder')
  mkdirSync(teamDir, { recursive: true })
  mkdirSync(nextDir, { recursive: true })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: { b1: { id: 'b1', name: 'Chief', sessionId: 's1', createdAt: 1, workDir: nextDir } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const archived = []
  const agents = new Map()
  const makeAgent = (id, cwd) => ({
    id,
    status: 'idle',
    session: { id, seq: 0, header: { cwd }, requestHeader: () => ({ config: {} }), deriveMessages: () => [] },
    inbox: { nextStep: [], nextTurn: [], remove() {}, prepend() {} },
    whenIdle: async () => {},
    runMaintenance: async fn => fn(AbortSignal.timeout(5_000)),
    followup: () => {},
    inject: () => {},
    send: () => {},
  })
  agents.set('s1', makeAgent('s1', teamDir))

  ctx = fakeContext()
  ctx.inject = () => {} // automation disabled: schedule never attaches
  ctx.sessions = { flush: async () => {} }
  ctx.sessionTitle = { rename: async () => {} }
  ctx.llm = { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) }
  ctx.workspaceRegistry = {
    get: () => ({ id: 'w1', path: teamDir }),
    list: () => [{ id: 'w1', path: teamDir }],
    resolveByPath: async () => ({ id: 'w1', path: teamDir }),
    create: async path => ({ id: 'w2', path }),
    archiveSession: async id => { archived.push(id) },
  }
  ctx.sessionController = {
    create: async ({ cwd }) => {
      agents.set('s2', makeAgent('s2', cwd ?? nextDir))
      return { sessionId: 's2' }
    },
    resolveAgent: async id => ({ agent: agents.get(id) }),
    selectModel: async () => {},
    page: async () => ({ records: [], hasMore: false }),
  }

  // Drive the grace window with fake Date + setTimeout so slow I/O on loaded CI runners
  // can never race past the attach window before the switch finishes.
  const realSetTimeout = globalThis.setTimeout
  const waitReal = async (predicate, timeoutMs = 5_000) => {
    const deadline = performance.now() + timeoutMs
    while (performance.now() < deadline) {
      if (predicate()) return true
      await new Promise(resolve => realSetTimeout(resolve, 15))
    }
    return predicate()
  }
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })

  const rt = createRuntime(ctx, { home, scheduleAttachWaitMs: 10_000 })
  await rt.load()
  assert.equal(rt.schedulesPending(), true, 'grace window must still be open after load')
  await rt.followFolder({ botId: 'b1' })
  assert.equal(await waitReal(() => rt.chatOf('b1') === 's2' && !rt.isSwitchingPart('b1')), true)
  assert.equal(rt.schedulesPending(), true, 'switch must finish inside grace window')
  assert.deepEqual(archived, [], 'must wait during grace window')
  assert.ok(rt.state.switching.s1 !== undefined, 'state.switching must retain deferred part during grace window')

  // Halfway through the grace window, the deferred part must still remain unarchived.
  t.mock.timers.tick(5_000)
  await new Promise(resolve => realSetTimeout(resolve, 25))
  assert.equal(rt.schedulesPending(), true)
  assert.deepEqual(archived, [])
  assert.ok(rt.state.switching.s1 !== undefined)

  // Once the 10s grace window expires, schedulesPending() flips false and the grace timer finishes retirement.
  t.mock.timers.tick(5_000)
  assert.equal(rt.schedulesPending(), false)
  assert.equal(await waitReal(() => archived.includes('s1') && rt.state.switching.s1 === undefined, 5_000), true, 'grace timer must archive deferred part once attach window expires')
})

// -----------------------------------------------------------------------------
// Review regression coverage: concurrency, joinSwitch failure, real-DSH overflow & busy
// -----------------------------------------------------------------------------
test('handOnHeld skips active switches (no duplicate forwards or premature archive) and finishes retirement after schedule attaches mid-switch', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-held-race-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const teamDir = join(home, 'workspace')
  const nextDir = join(home, 'next-folder')
  mkdirSync(teamDir, { recursive: true })
  mkdirSync(nextDir, { recursive: true })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: { b1: { id: 'b1', name: 'Chief', sessionId: 's1', createdAt: 1, workDir: nextDir } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  let attachSchedule
  let releaseCreate
  const createPaused = new Promise(resolve => { releaseCreate = resolve })
  let createReached
  const atCreate = new Promise(resolve => { createReached = resolve })

  const archived = []
  const moved = []
  const wakes = []
  const forwarded = []
  const agents = new Map()
  const heldMsg = createUserMessage({ id: 'm-held', content: [{ type: 'text', text: 'held user message' }], source: { kind: 'user' } })
  const makeAgent = (id, cwd, initialHeld = []) => ({
    id,
    status: 'idle',
    session: { id, seq: 0, header: { cwd }, requestHeader: () => ({ config: {} }), deriveMessages: () => [] },
    inbox: {
      nextStep: [],
      nextTurn: [...initialHeld],
      remove(msgId) { this.nextTurn = this.nextTurn.filter(m => m.id !== msgId) },
      prepend(target, msg) { (target === 'next-turn' ? this.nextTurn : this.nextStep).unshift(msg) },
    },
    whenIdle: async () => {},
    runMaintenance: async fn => fn(AbortSignal.timeout(5_000)),
    followup: msg => forwarded.push([id, msg.content?.[0]?.text]),
    inject: () => {},
    send: msg => wakes.push([id, msg.content?.[0]?.text]),
  })
  agents.set('s1', makeAgent('s1', teamDir, [heldMsg]))

  ctx = fakeContext()
  ctx.inject = (deps, cb) => {
    if (Array.isArray(deps) && deps.includes('schedule')) attachSchedule = cb
  }
  ctx.sessions = { flush: async () => {} }
  ctx.sessionTitle = { rename: async () => {} }
  ctx.llm = { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) }
  ctx.workspaceRegistry = {
    get: () => ({ id: 'w1', path: teamDir }),
    list: () => [{ id: 'w1', path: teamDir }],
    resolveByPath: async () => ({ id: 'w1', path: teamDir }),
    create: async path => ({ id: 'w2', path }),
    archiveSession: async id => { archived.push(id) },
  }
  ctx.sessionController = {
    create: async ({ cwd }) => {
      createReached()
      await createPaused
      agents.set('s2', makeAgent('s2', cwd ?? nextDir))
      return { sessionId: 's2' }
    },
    resolveAgent: async id => ({ agent: agents.get(id) }),
    selectModel: async () => {},
    page: async () => ({ records: [], hasMore: false }),
  }

  const rt = createRuntime(ctx, { home, scheduleAttachWaitMs: 30_000 })
  await rt.load()

  // Start folder switch: runSwitch marks state.switching.s1 and pauses inside create().
  const switchPromise = rt.followFolder({ botId: 'b1' })
  await atCreate
  assert.ok(rt.state.switching.s1 !== undefined, 'active switch must mark state.switching.s1')

  // Fire heldBack() directly while switch is still active: must skip s1 completely.
  await rt.heldBack()
  assert.deepEqual(wakes, [], 'handOnHeld must not wake a session with an active switch')
  assert.deepEqual(archived, [], 'handOnHeld must not archive an actively switching session')
  assert.ok(rt.state.switching.s1 !== undefined, 'handOnHeld must preserve state.switching for active switch')

  // Now attach schedule while switch is still paused inside create().
  attachSchedule({
    schedule: {
      catalog: async () => [{ id: 'task-race', status: 'active', target: { kind: 'session', sessionId: 's1' } }],
      edit: async req => { moved.push([req.id, req.patch?.target?.sessionId]); return { id: req.id } },
      list: async () => [],
    },
    effect: () => {},
  })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(wakes, [], 'attach()->heldBack() must not wake s1 mid-switch')
  assert.deepEqual(archived, [], 'attach()->heldBack() must not archive s1 mid-switch')

  // Release create(): the active switch finishes cleanly, forwards heldMsg ONCE, moves schedule, archives s1.
  releaseCreate()
  await switchPromise
  assert.equal(await waitFor(() => archived.includes('s1') && rt.state.switching.s1 === undefined), true)
  const userForwards = forwarded.filter(([sid, text]) => sid === 's2' && text === 'held user message')
  assert.equal(userForwards.length, 1, 'held user message must be forwarded exactly once without duplication')
  assert.deepEqual(moved, [['task-race', 's2']])
})

test('joinSwitch-promoted mid-turn job restores PAUSE_NOTE and routing metadata when the switch fails', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-join-fail-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const teamDir = join(home, 'workspace')
  const nextDir = join(home, 'next-folder')
  mkdirSync(teamDir, { recursive: true })
  mkdirSync(nextDir, { recursive: true })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: { b1: { id: 'b1', name: 'Chief', sessionId: 's1', createdAt: 1, workDir: nextDir } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  let failCreate
  const createPaused = new Promise((_, reject) => { failCreate = reject })
  let atCreateResolve
  const atCreate = new Promise(resolve => { atCreateResolve = resolve })
  const forwarded = []
  const s1 = {
    id: 's1',
    status: 'idle',
    session: { id: 's1', seq: 0, header: { cwd: teamDir }, requestHeader: () => ({ config: {} }), deriveMessages: () => [] },
    inbox: { nextStep: [], nextTurn: [], remove() {}, prepend() {} },
    whenIdle: async () => {},
    runMaintenance: async fn => fn(AbortSignal.timeout(5_000)),
    followup: msg => forwarded.push(msg),
    inject: msg => forwarded.push(msg),
    send: () => {},
  }

  ctx = fakeContext()
  ctx.sessions = { flush: async () => {} }
  ctx.sessionTitle = { rename: async () => {} }
  ctx.llm = { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) }
  ctx.workspaceRegistry = {
    get: () => ({ id: 'w1', path: teamDir }),
    list: () => [{ id: 'w1', path: teamDir }],
    resolveByPath: async () => ({ id: 'w1', path: teamDir }),
    create: async path => ({ id: 'w2', path }),
    archiveSession: async () => {},
  }
  ctx.sessionController = {
    create: async () => {
      atCreateResolve()
      return createPaused
    },
    resolveAgent: async () => ({ agent: s1 }),
    selectModel: async () => {},
    page: async () => ({ records: [], hasMore: false }),
  }

  const rt = createRuntime(ctx, { home })
  await rt.load()

  // Trigger a folder switch (starts with resume: false) and wait until it enters create().
  const switchPromise = rt.followFolder({ botId: 'b1' })
  await atCreate

  // Simulate an in-flight mid-turn step 2 joining the active switch job -> promotes job.resume = true.
  const entry = rt.liveOf('s1')
  entry.info = { kind: SOURCE_KIND, form: 'relay', role: 'ask', exchangeId: 'ex-join-fail', senderName: 'Peer' }
  entry.joined = ['ex-joined-1']
  const preStep = ctx.listeners.get('agent/pre-step').find(fn => /joinSwitch/.test(String(fn)))
  assert.ok(preStep, 'parts agent/pre-step listener must exist')
  const decision = await preStep({
    agent: s1,
    step: 2,
    messages: [],
    signal: AbortSignal.timeout(5_000),
  }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(decision.kind, 'reject')

  // Fail create() so !job.moved: .finally() must check job.resume (not stale closure resume) and restore PAUSE_NOTE.
  failCreate(new Error('disk full'))
  await switchPromise
  assert.equal(await waitFor(() => forwarded.length > 0), true, 'failed promoted switch must forward PAUSE_NOTE back to session')
  const pause = forwarded.find(m => (m.content?.[0]?.text ?? '').includes('DS Bot paused your turn for a context check'))
  assert.ok(pause, 'PAUSE_NOTE must be forwarded for joinSwitch-promoted job')
  assert.equal(pause.source?.exchangeId, 'ex-join-fail')
  assert.deepEqual(pause.source?.joined, ['ex-joined-1'])
})

test('startSwitch .finally kicks heldBack when schedule attaches right after schedule/pending before switches.delete', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-sched-window-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const teamDir = join(home, 'workspace')
  const nextDir = join(home, 'next-folder')
  mkdirSync(teamDir, { recursive: true })
  mkdirSync(nextDir, { recursive: true })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: { b1: { id: 'b1', name: 'Chief', sessionId: 's1', createdAt: 1, workDir: nextDir } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  let attachSchedule
  const archived = []
  const moved = []
  const agents = new Map()
  const makeAgent = (id, cwd) => ({
    id,
    status: 'idle',
    session: { id, seq: 0, header: { cwd }, requestHeader: () => ({ config: {} }), deriveMessages: () => [] },
    inbox: { nextStep: [], nextTurn: [], remove() {}, prepend() {} },
    whenIdle: async () => {},
    runMaintenance: async fn => fn(AbortSignal.timeout(5_000)),
    followup: () => {},
    inject: () => {},
    send: () => {},
  })
  agents.set('s1', makeAgent('s1', teamDir))

  ctx = fakeContext()
  ctx.inject = (deps, cb) => {
    if (Array.isArray(deps) && deps.includes('schedule')) attachSchedule = cb
  }
  ctx.sessions = { flush: async () => {} }
  ctx.sessionTitle = { rename: async () => {} }
  ctx.llm = { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) }
  ctx.workspaceRegistry = {
    get: () => ({ id: 'w1', path: teamDir }),
    list: () => [{ id: 'w1', path: teamDir }],
    resolveByPath: async () => ({ id: 'w1', path: teamDir }),
    create: async path => ({ id: 'w2', path }),
    archiveSession: async id => { archived.push(id) },
  }
  ctx.sessionController = {
    create: async ({ cwd }) => {
      agents.set('s2', makeAgent('s2', cwd ?? nextDir))
      return { sessionId: 's2' }
    },
    resolveAgent: async id => ({ agent: agents.get(id) }),
    selectModel: async () => {},
    page: async () => ({ records: [], hasMore: false }),
  }

  const rt = createRuntime(ctx, { home, scheduleAttachWaitMs: 30_000 })
  await rt.load()

  // Intercept moveSchedules so that on the very first schedule/pending throw (while s1 is STILL
  // inside `switches`), attachSchedule fires immediately — simulating the exact race window where
  // attach()->heldBack() skips s1 and only startSwitch's .finally() follow-up kick can retire it.
  const realMoveSchedules = rt.moveSchedules
  let firedMidThrow = false
  rt.moveSchedules = async (...args) => {
    try {
      return await realMoveSchedules(...args)
    } catch (error) {
      if (error?.code === 'schedule/pending' && !firedMidThrow) {
        firedMidThrow = true
        attachSchedule({
          schedule: {
            catalog: async () => [{ id: 'task-win', status: 'active', target: { kind: 'session', sessionId: 's1' } }],
            edit: async req => { moved.push([req.id, req.patch?.target?.sessionId]); return { id: req.id } },
            list: async () => [],
          },
          effect: () => {},
        })
      }
      throw error
    }
  }

  await rt.followFolder({ botId: 'b1' })
  assert.equal(await waitFor(() => firedMidThrow, 3_000), true, 'moveSchedules must throw schedule/pending and trigger mid-switch attach')
  assert.equal(await waitFor(() => archived.includes('s1') && rt.state.switching.s1 === undefined, 3_000), true, 'startSwitch .finally() must kick heldBack() so s1 is not stranded')
  assert.deepEqual(moved, [['task-win', 's2']])
})

test('real DSH runtime: idle compactNow overflow wraps cause in ManualCompactionError, isSizeError unwraps it and switches with 0 writeNote calls', async (t) => {
  const { rt, agent, calls, archived, runTurn } = await bootRealDshBot(t, {
    contextWindow: 64_000,
    defaultMaxTokens: 2_000,
    checkRatio: 0.45,
    withPruner: false,
    onTurn: async (step) => {
      if (step === 1) return { text: 'Initial answer.', usage: { inputTokens: 34_000, outputTokens: 200 } }
      return { text: 'Continued on fresh part.', usage: { inputTokens: 1_500, outputTokens: 100 } }
    },
    onSteward: async () => ({ text: JSON.stringify({ action: 'compact', reason: 'condense' }) }),
    onCheckpoint: async () => ({ error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'Prompt is too long for the model' } }),
  })

  const part1 = rt.chatOf('m1')
  await runTurn('Analyze this large spec.', agent)

  // Wait for checkContext -> steward(compact) -> real BasicCompactionEngine.compactNow() -> ManualCompactionError(cause: CONTEXT_WINDOW_EXCEEDED) -> overflow switch.
  assert.equal(await waitFor(() => rt.chatOf('m1') !== part1 && archived.includes(part1), 10_000), true, 'idle compactNow overflow must trigger part switch and archive part 1')
  const part2 = rt.chatOf('m1')
  const agent2 = rt.ctx.get('agents').get(part2)
  if (agent2) await agent2.whenIdle()
  const segment = rt.botOf('m1').segments.find(seg => seg.sessionId === part1)
  assert.ok(segment, 'part 1 must be archived in segments')
  assert.equal(segment.fallback, 'overflow', 'isSizeError must unwrap ManualCompactionError.cause and mark fallback as overflow')
  assert.equal(calls.filter(c => c.kind === 'note').length, 0, 'overflow switch must NOT invoke redundant writeNote LLM call')
})

test('real DSH runtime: consecutive idle overflow switches without user input are capped at AUTO_SWITCH_RESUME_LIMIT', async (t) => {
  const warnings = []
  const { rt, agent, calls, runTurn } = await bootRealDshBot(t, {
    contextWindow: 30_000,
    defaultMaxTokens: 2_000,
    checkRatio: 0.5,
    withPruner: false,
    onTurn: async (step) => {
      // Every fresh part reports high usage right inside [hard, usable] so canMakeRoom stays true
      // and learnWindowCeiling does not tighten past usable, verifying the autoSwitchChains cap stops the loop.
      if (step === 1) return { text: 'Initial answer.', usage: { inputTokens: 27_000, outputTokens: 200 } }
      return { text: 'Continued on fresh part.', usage: { inputTokens: 27_000, outputTokens: 200 } }
    },
    onSteward: async () => ({ text: JSON.stringify({ action: 'compact', reason: 'condense' }) }),
    onCheckpoint: async () => ({ error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'Prompt is too long for the model' } }),
  })
  const origWarn = rt.warn
  rt.warn = (...args) => { warnings.push(args.map(String).join(' ')); return origWarn?.(...args) }

  await runTurn('Trigger repeated idle overflow.', agent)
  assert.equal(
    await waitFor(() => warnings.some(w => w.includes('pausing idle overflow auto-switches')), 10_000),
    true,
    'repeated idle overflow switches must hit AUTO_SWITCH_RESUME_LIMIT and pause instead of looping infinitely',
  )
  const settledPart = rt.chatOf('m1')
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(rt.chatOf('m1'), settledPart, 'no further parts should be created after idle overflow cap triggers')
  assert.equal(calls.filter(c => c.kind === 'note').length, 0, 'overflow switches must not invoke writeNote')
})

test('real DSH runtime: pruneToolResults returns busy quietly without steward call when ReactLoopAgent is in maintenance', async (t) => {
  const warnings = []
  let holdMaintenance
  const maintenanceHeld = new Promise(resolve => { holdMaintenance = resolve })
  let releaseMaintenance
  const maintenanceGate = new Promise(resolve => { releaseMaintenance = resolve })

  const { rt, agent, calls, runTurn } = await bootRealDshBot(t, {
    contextWindow: 20_000,
    defaultMaxTokens: 2_000,
    checkRatio: 0.5,
    withPruner: true,
    prunerConfig: { thresholdChars: 100, headChars: 20, tailChars: 20 },
    toolExecute: async () => 'DATA '.repeat(600),
    onTurn: async (step) => {
      if (step === 1) return { toolCall: { id: 'tc-maint', name: 'inspect_file', args: { path: 'big.log' } }, usage: { inputTokens: 4_000, outputTokens: 50 } }
      return { text: 'Inspected.', usage: { inputTokens: 12_000, outputTokens: 100 } }
    },
  })

  const origWarn = rt.warn
  rt.warn = (...args) => { warnings.push(args.map(String).join(' ')); return origWarn?.(...args) }

  const part1 = rt.chatOf('m1')

  // Acquire real DSH maintenance lock in a prepend `agent/status` listener right when the turn
  // becomes idle, BEFORE parts.js's `agent/status` listener invokes checkContext(agent).
  // Real ReactLoopAgent.runMaintenance() synchronously enters phase.kind === 'maintenance'
  // (leaving agent.status === 'idle') and rejects concurrent runMaintenance with a plain Error.
  let lockStarted = false
  let maintenancePromise
  rt.ctx.on('agent/status', ({ agent: a, status }, next) => {
    if (!lockStarted && a.id === part1 && status === 'idle' && calls.filter(c => c.kind === 'turn').length >= 2) {
      lockStarted = true
      maintenancePromise = a.runMaintenance(async () => {
        holdMaintenance()
        await maintenanceGate
      })
    }
    return next()
  }, { prepend: true })

  await runTurn('Inspect big.log', agent)
  await maintenanceHeld
  // Give checkContext time to hit runMaintenance while phase.kind === 'maintenance' (agent.status === 'idle').
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(agent.status, 'idle', 'real DSH agent.status stays idle during maintenance')
  assert.equal(calls.filter(c => c.kind === 'steward').length, 0, 'checkContext must bail out on maintenance contention without calling steward')
  assert.equal(warnings.some(w => w.includes('pruning tool results')), false, 'synchronous runMaintenance busy rejection must not emit spurious warning')

  releaseMaintenance()
  await maintenancePromise
  await agent.whenIdle()
})

test('real DSH runtime: arriving user message cancels idle compactNow maintenance immediately and starts the user turn instead of stranding in next-turn', async (t) => {
  const warnings = []
  let checkpointStarted
  const checkpointActive = new Promise(resolve => { checkpointStarted = resolve })
  let checkpointAborted = false
  let turnCount = 0

  const { rt, agent, calls, archived, runTurn } = await bootRealDshBot(t, {
    contextWindow: 64_000,
    defaultMaxTokens: 2_000,
    checkRatio: 0.45,
    withPruner: false,
    onTurn: async () => {
      turnCount += 1
      if (turnCount === 1) return { text: 'Initial long reply.', usage: { inputTokens: 34_000, outputTokens: 200 } }
      return { text: 'Answered follow-up right away.', usage: { inputTokens: 20_000, outputTokens: 100 } }
    },
    onSteward: async () => ({ text: JSON.stringify({ action: 'compact', reason: 'condense' }) }),
    onCheckpoint: async (_record, _calls, req) => {
      checkpointStarted()
      return await new Promise((_resolve, reject) => {
        const abortNow = () => {
          checkpointAborted = true
          reject(req?.signal?.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }))
        }
        if (req?.signal?.aborted) { abortNow(); return }
        req?.signal?.addEventListener('abort', abortNow, { once: true })
      })
    },
  })

  const origWarn = rt.warn
  rt.warn = (...args) => { warnings.push(args.map(String).join(' ')); return origWarn?.(...args) }

  const part1 = rt.chatOf('m1')
  await runTurn('Generate a large summary.', agent)
  await checkpointActive

  // During idle compactNow, DSH keeps agent.status === 'idle' while phase.kind === 'maintenance'.
  assert.equal(agent.status, 'idle', 'agent.status stays idle during runMaintenance compaction')
  assert.equal(rt.isCompactingPart(part1), true, 'idle compaction is active')

  // User sends a follow-up while idle compaction is running: must abort compaction and run immediately!
  await runTurn('Convert to HD right now.', agent)

  assert.equal(checkpointAborted, true, 'arriving user input must abort opportunistic idle compaction')
  assert.equal(turnCount, 2, 'follow-up user turn must execute immediately once idle compaction aborts')
  assert.equal(agent.inbox.nextTurn.length, 0, 'follow-up user message must not remain stranded in next-turn')
  assert.equal(rt.chatOf('m1'), part1, 'aborted idle compaction must not trigger an unwanted part switch')
  assert.equal(archived.includes(part1), false, 'part 1 must stay active after cancelled idle compaction')
  assert.equal(warnings.some(w => w.includes('condensing')), false, 'cancelled idle compaction must not log a failure warning')
  assert.equal(calls.filter(c => c.kind === 'note').length, 0)
})

test('real DSH runtime: redriveInbox wakes stranded next-turn user input after keepInbox cancel and refuses deleted Bots', async (t) => {
  let holdFirst
  const firstStarted = new Promise(resolve => { holdFirst = resolve })
  let releaseFirst
  const firstGate = new Promise(resolve => { releaseFirst = resolve })
  const seenUsers = []
  let turnIndex = 0

  const { rt, agent } = await bootRealDshBot(t, {
    contextWindow: 64_000,
    defaultMaxTokens: 2_000,
    checkRatio: 0.8,
    withPruner: false,
    onTurn: async (_step, req) => {
      turnIndex += 1
      const userTexts = (req.messages ?? [])
        .filter(m => m.role === 'user')
        .map(m => (m.content ?? []).map(b => b.text ?? '').join(''))
      seenUsers.push(userTexts)
      if (turnIndex === 1) {
        holdFirst()
        await new Promise((_resolve, reject) => {
          const onAbort = () => reject(req.signal?.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }))
          if (req.signal?.aborted) { onAbort(); return }
          req.signal?.addEventListener('abort', onAbort, { once: true })
          firstGate.then(() => _resolve())
        })
      }
      return { text: `reply-${turnIndex}`, usage: { inputTokens: 1_000, outputTokens: 50 } }
    },
  })

  // Start turn 1 and queue a user follow-up while turn 1 is running.
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'first turn' }], source: { kind: 'user' } }))
  await firstStarted
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'queued behind cancelled turn' }], source: { kind: 'user' } }))
  assert.equal(agent.inbox.nextTurn.length, 1)

  // Cancel turn 1 with keepInbox: true (same as abortWorkExecution / sessionController.cancel):
  // DSH exits to idle with wakeRequested=false, leaving the user message stranded in next-turn.
  agent.cancel({ kind: 'hook', reason: 'ds-bot/stopped' }, { keepInbox: true })
  releaseFirst()
  await agent.whenIdle()
  assert.equal(agent.status, 'idle')
  assert.equal(agent.inbox.nextTurn.length, 1, 'keepInbox cancel leaves queued message stranded while idle')

  // Guard check: if the Bot is no longer owned (e.g. deleted), redriveInbox must refuse to wake it.
  const origIsBot = rt.isBotSession
  rt.isBotSession = () => false
  assert.equal(rt.redriveInbox(agent), false, 'redriveInbox must refuse unowned/deleted Bot sessions')
  assert.equal(agent.status, 'idle')
  rt.isBotSession = origIsBot

  // On an active owned Bot session, redriveInbox wakes the stranded next-turn message immediately.
  assert.equal(rt.redriveInbox(agent), true)
  await agent.whenIdle()
  assert.equal(agent.inbox.nextTurn.length, 0, 'redriveInbox drains stranded next-turn user message')
  assert.ok(seenUsers.some(list => list.some(text => text.includes('queued behind cancelled turn'))), 'stranded message executed in a fresh turn')
})
