import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { stdioBridgePath } from '../src/host/local-agents/mcp-bridge.js'
import { CodexEngine, unwrapShellCommand } from '../src/host/local-agents/codex.js'
import { JsonRpcPeer, wireProcess } from '../src/host/local-agents/jsonrpc.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'
import { LoopbackMcp, flattenSchema } from '../src/host/local-agents/mcp.js'
import { cleanEnv, refreshSearchDirs } from '../src/host/local-agents/discover.js'
import { ENGINES, validateCustom, isLocalAgentRoute, cliMode, acpMode, sortEfforts, isMetaToolCall, localTeamCall } from '../src/host/local-agents/engines.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { AGENT_BADGES, agentAvatar, badgeOf, isLocalRoute } from '../src/client/agent-routes.js'
import { INKS } from '../src/client/inks.js'
import { install as partsInstall } from '../src/host/parts.js'
import { install as modelsInstall } from '../src/host/models.js'
import { install as rosterInstall } from '../src/host/roster.js'
import { fakeContext } from './fake-ctx.js'

const FIXTURE = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const FIXTURES = { acp: FIXTURE('fake-acp.mjs'), codex: FIXTURE('fake-codex.mjs'), claude: FIXTURE('fake-claude.mjs') }

const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const system = (id, text) => ({ id, role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } })
const toolResult = (id, callId, text, isError = false) => ({ id, role: 'tool', content: [{ type: 'text', text }], toolCallId: callId, isError, source: { kind: 'tool', callId } })

// An adapter wired to the fake CLIs: every engine route spawns `node fixture`.
function makeAdapter({ records = {}, preset = 'workspace-write', review = false, acp = FIXTURES.acp, acpArgs = [], cancelAckTimeoutMs, codex = FIXTURES.codex, codexArgs = [], claude = FIXTURES.claude, claudeArgs = [], cwdFor, attachments, fs, rt, freshMemoryView, secretEnvForSession, idleCloseMs, activeToolCloseMs, toolsFor, switchOnResumeLost, setTimeout, clearTimeout } = {}) {
  const files = { acp, codex, claude }
  const spawned = []
  const adapter = new LocalAgentAdapter({
    rt: rt ?? { warn: () => {} },
    attachments,
    fs,
    freshMemoryView,
    secretEnvForSession,
    idleCloseMs,
    activeToolCloseMs,
    ...(switchOnResumeLost !== undefined ? { switchOnResumeLost } : {}),
    setTimeout,
    clearTimeout,
    customAgents: () => [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }, { id: 'fake2', name: 'Fake ACP 2', command: 'x', args: [] }],
    findExecutable: path => path,
    spawnEngine: (kind, route, spec) => {
      const engine = kind === 'acp' ? new AcpEngine(route, { ...spec, command: process.execPath, args: [files.acp, ...acpArgs] }, { findExecutable: path => path, cancelAckTimeoutMs })
        : kind === 'codex' ? new CodexEngine(route, { ...spec, command: process.execPath, args: [files.codex, ...codexArgs] }, { findExecutable: path => path })
          : new ClaudeEngine(route, { ...spec, command: process.execPath, args: [files.claude, ...claudeArgs] }, { findExecutable: path => path })
      spawned.push(engine)
      return engine
    },
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, record) => { records[sessionId] = record },
    presetFor: typeof preset === 'function' ? preset : () => preset,
    reviewFor: () => review,
    cwdFor: cwdFor ?? (async () => mkdtempSync(join(tmpdir(), 'dsb-cwd-'))),
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: toolsFor ?? (() => [{ name: 'message_bot', description: 'Message another Bot', parameters: { type: 'object', properties: { bot: { type: 'string' }, text: { type: 'string' } } } }]),
  })
  adapter._spawned = spawned
  return adapter
}

// A manually stepped clock for a Session's idle watchdog (#2716): the adapter
// takes setTimeout/clearTimeout deps for the watchdog, so a test can fire the
// watchdog in exact steps instead of racing wall-clock timers against the CPU
// jitter of a loaded CI runner. Only the watchdog's timers ride this clock;
// everything else (the CLI child, IPC, the stream) stays real.
function makeFakeClock() {
  let now = 0
  // A Map keeps insertion order, so timers due at the same time fire in the
  // order they were armed — like the real event loop.
  const pending = new Map() // handle -> {at, fn}
  const clock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const handle = {}
      pending.set(handle, { at: now + ms, fn })
      return handle
    },
    clearTimeout: (handle) => { pending.delete(handle) },
    // Step the clock and fire every timer due up to `now + ms`.
    advance(ms) {
      const target = now + ms
      for (;;) {
        let due
        for (const [handle, entry] of pending) {
          if (entry.at <= target && (due === undefined || entry.at < pending.get(due).at)) due = handle
        }
        if (due === undefined) break
        const entry = pending.get(due)
        pending.delete(due)
        now = Math.max(now, entry.at)
        entry.fn()
      }
      now = target
    },
  }
  return clock
}

// Delivering one injected CLI line to live.push() is a chain of promise
// continuations in the session pump (the waiter resolves, the pump loop turns,
// the event lands); it never needs a real timer, so flushing the microtask
// queue a few times is a deterministic hand-off, unlike any wall-clock delay.
async function flushPump() {
  for (let i = 0; i < 3; i += 1) await new Promise(resolve => setImmediate(resolve))
}

// Collect the stream of a turn whose CLI goes silent inside a tool call,
// flagging when the tool activity first reaches the stream consumer.
function watchStall(stream) {
  const flag = { toolStarted: false }
  const outcome = (async () => {
    try {
      for await (const chunk of stream) {
        if (chunk.type === 'reasoning-delta' && chunk.text.includes('▸ Bash')) flag.toolStarted = true
      }
      return {}
    } catch (error) {
      return { error }
    }
  })()
  return { flag, outcome }
}

// Wait for the agent process behind a live session to exit.
async function waitForDead(adapter, sessionId = 's1') {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (adapter.live.get(sessionId)?.engineSession?.dead === true) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('the agent process did not exit')
}

// Collect a stream into {text, thinking, calls, finish} for assertions.
async function collect(stream) {
  const out = { text: '', thinking: '', calls: [], finish: undefined, usage: undefined }
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') out.text += chunk.text
    else if (chunk.type === 'reasoning-delta') out.thinking += chunk.text
    else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') out.calls.push(chunk.block)
    else if (chunk.type === 'usage') out.usage = chunk.usage
    else if (chunk.type === 'finish') out.finish = chunk.reason
  }
  return out
}

const options = (sessionId, messages, extra = {}) => ({ provider: 'local-acp-fake', model: 'default', sessionId, messages, tools: [{ name: 'message_bot' }], signal: AbortSignal.timeout(60_000), ...extra })

test('session-title and compaction stay deterministic, no CLI is started', async () => {
  const adapter = makeAdapter()
  const title = await collect(adapter.stream(options('s1', [user('m1', 'Please review the auth changes')], { purpose: 'session-title' })))
  assert.equal(title.text, 'Please review the auth changes')
  assert.equal(title.finish.kind, 'stop')

  const framedArray = await collect(adapter.stream(options('s1', [
    user('m1', 'Generate the session title from this JSON array of human messages:\n[{"seq":10,"text":"Fix perfesclist loading issue\\nmore details"}]'),
  ], { purpose: 'session-title' })))
  assert.equal(framedArray.text, 'Fix perfesclist loading issue')

  const framedObject = await collect(adapter.stream(options('s1', [
    user('m1', 'Update the session title from this JSON object:\n{"currentTitle":"Old title","messages":[{"seq":10,"text":"Refactor login flow"}]}'),
  ], { purpose: 'session-title' })))
  assert.equal(framedObject.text, 'Refactor login flow')

  const framedFallbackCurrent = await collect(adapter.stream(options('s1', [
    user('m1', 'Update the session title from this JSON object:\n{"currentTitle":"Keep existing title","messages":[]}'),
  ], { purpose: 'session-title' })))
  assert.equal(framedFallbackCurrent.text, 'Keep existing title')

  const framedMalformed = await collect(adapter.stream(options('s1', [
    user('m1', 'Generate the session title from this JSON array of human messages:\n{bad json'),
  ], { purpose: 'session-title' })))
  assert.equal(framedMalformed.text, 'Chat')

  const digest = await collect(adapter.stream(options('s1', [user('m1', 'hello')], { purpose: 'compaction' })))
  assert.match(digest.text, /condensed/)
  assert.equal(adapter.engines.size, 0)
  await adapter.dispose()
})

test('a first turn replays the conversation, a later one sends only the delta', async (t) => {
  const records = {}
  const adapter = makeAdapter({ records })
  t.after(() => adapter.dispose())
  const first = await collect(adapter.stream(options('s1', [system('sys', 'You are Kai, a coder.'), user('m1', 'hello')])))
  assert.match(first.text, /^ok: /)
  assert.match(first.thinking, /thought about/)
  assert.equal(first.finish.kind, 'stop')
  // The record remembers the CLI session and how far it was handed.
  assert.ok(records.s1.cliSessionId?.startsWith('acp-'))
  assert.equal(records.s1.handedId, 'm1')
  const second = await collect(adapter.stream(options('s1', [system('sys', 'You are Kai, a coder.'), user('m1', 'hello'), user('m2', 'again')])))
  assert.match(second.text, /ok: again/)
  assert.equal(records.s1.handedId, 'm2')
})

test('ACP prompts omit the DSH skill catalog and runtime context on replay and deltas', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-cli-prompt-'))
  const recordPath = join(dir, 'record.jsonl')
  const adapter = makeAdapter({ acpArgs: ['--record', recordPath], cwdFor: async () => dir })
  t.after(async () => {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const context = (id, kind, text) => ({ ...user(id, text), source: { kind, form: 'snapshot' } })
  const privateContext = suffix => [
    context(`skill-${suffix}`, 'skill-catalog', `<available_skills>Call the DSH skill tool ${'skills '.repeat(400)}</available_skills>`),
    context(`runtime-${suffix}`, 'runtime-context', 'Current DSH file policy: workspace-write.'),
  ]
  const send = messages => collect(adapter.stream(options('s1', messages)))
  const [firstCatalog, firstRuntime] = privateContext('first')
  const firstMessages = [
    system('sys', 'Bot identity and team rules'),
    firstCatalog,
    user('m1', 'first user request'),
    firstRuntime,
  ]
  await send(firstMessages)
  await send([
    ...firstMessages,
    ...privateContext('next'),
    context('time', 'ds-bot-time-context', 'Current local time: noon'),
    context('update', 'ds-bot-memory-update', 'Remember the release checklist'),
    user('m2', 'follow-up user request'),
  ])
  const prompts = readFileSync(recordPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(entry => entry.method === 'session/prompt')
    .map(entry => entry.params.prompt.map(block => block.text).join('\n'))
  assert.equal(prompts.length, 2)
  const [replay, delta] = prompts
  assert.match(replay, /Bot identity and team rules/)
  assert.match(replay, /first user request/)
  assert.match(delta, /Current local time: noon/)
  assert.match(delta, /Remember the release checklist/)
  assert.match(delta, /follow-up user request/)
  assert.deepEqual(prompts.map(prompt => prompt.match(/available_skills|Current DSH file policy/g) ?? []), [[], []])

  const digest = await collect(adapter.stream(options('s1', firstMessages, { purpose: 'compaction' })))
  assert.match(digest.text, /first user request/)
  assert.doesNotMatch(digest.text, /available_skills|Current DSH file policy/)
})

test('ACP resumes from an older cursor without sending staged DSH-only context', async (t) => {
  const records = {
    s1: {
      cliSessionId: 'old-acp-session',
      handedId: 'runtime',
      pendingContext: [
        { id: 'runtime', kind: 'runtime-context', key: 'runtime-context', text: 'staged DSH runtime' },
        { id: 'catalog', kind: 'skill-catalog', key: 'skill-catalog', text: 'staged DSH catalog' },
        { id: 'memory', kind: 'ds-bot-memory-update', text: 'DS Bot memory' },
      ],
    },
  }
  const adapter = makeAdapter({ records })
  t.after(() => adapter.dispose())
  const out = await collect(adapter.stream(options('s1', [
    user('m1', 'already delivered'),
    { ...user('runtime', 'old DSH runtime'), source: { kind: 'runtime-context' } },
    user('m2', 'new input'),
  ])))
  assert.match(out.text, /^ok: DS Bot memory\s+new input$/)
})

test('each DS Bot Session maps to its own CLI session', async (t) => {
  const records = {}
  const adapter = makeAdapter({ records })
  t.after(() => adapter.dispose())
  await collect(adapter.stream(options('own', [user('m1', 'one')])))
  await collect(adapter.stream(options('group', [user('m1', 'two')])))
  assert.notEqual(records.own.cliSessionId, records.group.cliSessionId)
})

test('the MCP bridge suspends the turn and the next stream answers it', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const first = await collect(adapter.stream(options('s1', [user('m1', 'please call-tool now')])))
  assert.equal(first.finish.kind, 'tool-calls')
  assert.equal(first.calls.length, 1)
  assert.equal(first.calls[0].name, 'message_bot')
  const second = await collect(adapter.stream(options('s1', [user('m1', 'please call-tool now'), toolResult('m2', first.calls[0].id, 'Kai says hi back')])))
  assert.equal(second.finish.kind, 'stop')
  assert.match(second.text, /tool said: Kai says hi back/)
})

// #1170: the real Claude CLI never reads stdin while it waits for a tool result,
// so input the adapter steers or prompts into that window vanishes (observed on
// ask_user answers: the conclusion tool result and the user's answer ride the
// same step, so stdin is written microseconds before the CLI even receives the
// HTTP response that unblocks it). Input that arrives in that window must queue
// and go out once the turn closes. The fixture runs in drop mode — a faithful
// model of the observed CLI — so the answer only survives if the adapter never
// writes it during the wait.
test('claude: input arriving while the CLI waits on a bridged tool result is queued, not dropped (#1170)', async (t) => {
  const adapter = makeAdapter({ claudeArgs: ['--drop-mid-tool-input'] })
  t.after(() => adapter.dispose())
  const claudeOptions = (messages) => options('s1170', messages, { provider: 'local-claude-code' })
  const first = await collect(adapter.stream(claudeOptions([user('m1', 'please call-tool now')])))
  assert.equal(first.finish.kind, 'tool-calls')
  assert.equal(first.calls[0]?.name, 'message_bot')
  // The conclusion tool result and the user's answer land in one step — the
  // exact shape ask_user produces once the card is answered.
  const second = await collect(adapter.stream(claudeOptions([
    user('m1', 'please call-tool now'),
    toolResult('m2', first.calls[0].id, 'The card is on screen. The turn ended; the answer arrives as a new message'),
    user('m3', 'blue'),
  ])))
  assert.equal(second.finish.kind, 'stop')
  assert.match(second.text, /tool said: The card is on screen/)
  assert.match(second.text, /ok: blue/, 'the answer that arrived during the wait must survive: queued and delivered after the turn closes')
})

// #1170 companion: with a CLI that consumes mid-turn input the queue path must
// behave identically — the answer lands as the next prompt in the same step,
// per the steering design ("when it supports it, else as the next prompt").
test('claude: queued input is delivered as the next prompt inside the same step (#1170)', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const claudeOptions = (messages) => options('s1170b', messages, { provider: 'local-claude-code' })
  const first = await collect(adapter.stream(claudeOptions([user('m1', 'please call-tool now')])))
  assert.equal(first.finish.kind, 'tool-calls')
  const second = await collect(adapter.stream(claudeOptions([
    user('m1', 'please call-tool now'),
    toolResult('m2', first.calls[0].id, 'done hanging'),
    user('m3', 'blue'),
  ])))
  assert.equal(second.finish.kind, 'stop')
  assert.match(second.text, /tool said: done hanging/)
  assert.match(second.text, /ok: blue/)
})

// #1170 settled/queue interleaving: when the answer rides the open bridged
// call (no conclusion tool result in the step) and further input arrives in
// the same step, the answer must reach the CLI exactly once — as that call's
// tool result — and the input exactly once, after it, as the next prompt. The
// settled continuation must not fire a second copy: the CLI produces output
// for the answered call, so the drain's continuation path (index === 0) never
// triggers and is discarded instead.
test('claude: a settled answer and simultaneous input during the wait each arrive exactly once, in order (#1170)', async (t) => {
  const adapter = makeAdapter({ claudeArgs: ['--drop-mid-tool-input'] })
  t.after(() => adapter.dispose())
  const claudeOptions = (messages) => options('s1170d', messages, { provider: 'local-claude-code' })
  const first = await collect(adapter.stream(claudeOptions([user('m1', 'please call-tool now')])))
  assert.equal(first.finish.kind, 'tool-calls')
  assert.equal(first.calls[0]?.name, 'message_bot')
  // No tool result in this step: the user's answer is consumed as the open
  // bridged call's answer (settled), and the extra input must queue.
  const second = await collect(adapter.stream(claudeOptions([
    user('m1', 'please call-tool now'),
    user('m2', 'blue'),
    user('m3', 'and then green'),
  ])))
  assert.equal(second.finish.kind, 'stop')
  // The answer reaches the CLI once, as the tool result it was waiting on.
  assert.equal(second.text.split('tool said: blue').length - 1, 1, `answer must arrive exactly once: ${second.text}`)
  // The extra input reaches it once, as the next prompt after the turn closes.
  assert.equal(second.text.split('ok: and then green').length - 1, 1, `input must arrive exactly once: ${second.text}`)
  // In order: the tool result continuation first, the queued input after.
  assert.ok(
    second.text.indexOf('tool said: blue') < second.text.indexOf('ok: and then green'),
    `order must be answer-then-input: ${second.text}`,
  )
  // The settled continuation text never reaches the CLI as a duplicate copy.
  assert.ok(!second.text.includes('The calls that were waiting on the user are settled'), `continuation must not duplicate the answer: ${second.text}`)
})

// #1170 normal path must not regress: input after the turn settled goes out
// straight away, no queue involved.
test('claude: input after the bridged turn ended starts its own turn (#1170)', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const claudeOptions = (messages) => options('s1170c', messages, { provider: 'local-claude-code' })
  const first = await collect(adapter.stream(claudeOptions([user('m1', 'please call-tool now')])))
  assert.equal(first.finish.kind, 'tool-calls')
  const second = await collect(adapter.stream(claudeOptions([
    user('m1', 'please call-tool now'),
    toolResult('m2', first.calls[0].id, 'done'),
  ])))
  assert.equal(second.finish.kind, 'stop')
  assert.match(second.text, /tool said: done/)
  const third = await collect(adapter.stream(claudeOptions([
    user('m1', 'please call-tool now'),
    toolResult('m2', first.calls[0].id, 'done'),
    user('m3', 'plain follow-up'),
  ])))
  assert.equal(third.finish.kind, 'stop')
  assert.match(third.text, /ok: plain follow-up/)
})

test('Devin idle resume reconnects team tools without interrupting a session in the same workspace', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-devin-resume-'))
  const records = {}
  const adapter = makeAdapter({ records, cwdFor: async () => cwd, acpArgs: ['--keep-loaded-mcp'] })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (sessionId, messages) => collect(adapter.stream(options(sessionId, messages, { provider: 'local-devin-cli' })))
  const first = [user('m1', 'hello')]
  await send('a', first)
  await send('b', first)
  const a = adapter.live.get('a')
  const b = adapter.live.get('b')
  const savedId = records.a.cliSessionId
  const childOf = live => (live.engine.workerOf(live.engineSession) ?? live.engine).child
  const bProcess = childOf(b)

  await adapter.closeLive(a, { idle: true })
  assert.equal(a.mcp.server.listening, false)
  for (const id of ['a', 'b']) {
    const messages = [...first, user('m2', 'call-tool')]
    const call = await send(id, messages)
    assert.equal(call.calls[0]?.name, 'message_bot', call.text)
    const result = await send(id, [...messages, toolResult('m3', call.calls[0].id, `reply for ${id}`)])
    assert.equal(result.text, `tool said: reply for ${id}`)
  }
  assert.equal(records.a.cliSessionId, savedId)
  assert.equal(adapter.live.get('a').engineSession.resumed, true)
  assert.equal(childOf(adapter.live.get('b')), bProcess)
})

test('Kimi ACP uses a process per session', () => {
  assert.equal(ENGINES['local-kimi-cli'].sessionPerProcess, true)
  assert.notEqual(ENGINES['local-kimi-cli'].cwdPerProcess, true)
})

for (const transport of ['HTTP', 'stdio']) {
  test(`Kimi idle resume reconnects ${transport} team tools without interrupting another session (#3119)`, async t => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsb-kimi-resume-'))
    const records = {}
    const acpArgs = ['--keep-loaded-mcp', ...(transport === 'stdio' ? ['--no-http-mcp'] : [])]
    const adapter = makeAdapter({ records, cwdFor: async () => cwd, acpArgs })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages, { provider: 'local-kimi-cli' })))
    const useTool = async (id, messages, replyId, result) => {
      const call = await send(id, messages)
      assert.equal(call.calls[0]?.name, 'message_bot', call.text)
      const reply = toolResult(replyId, call.calls[0].id, result)
      const answer = await send(id, [...messages, reply])
      assert.equal(answer.text, `tool said: ${result}`)
      return [...messages, reply]
    }
    const exited = async (child) => {
      if (child.exitCode === null && child.signalCode === null) {
        await once(child, 'exit', { signal: AbortSignal.timeout(5000) })
      }
    }
    const closeIdle = async (live) => {
      const closed = once(live.mcp.server, 'close', { signal: AbortSignal.timeout(5000) })
      await adapter.closeLive(live, { idle: true })
      await closed
      assert.equal(live.mcp.server.listening, false)
    }

    const first = [user('m1', 'call-tool')]
    const [aHistory, bHistory] = await Promise.all([
      useTool('a', first, 'm2', 'first result A'),
      useTool('b', first, 'm2', 'first result B'),
    ])
    const a = adapter.live.get('a')
    const b = adapter.live.get('b')
    const engine = a.engine
    const aWorker = engine.workerOf(a.engineSession) ?? engine
    const bWorker = engine.workerOf(b.engineSession) ?? engine
    const aChild = aWorker.child
    const bChild = bWorker.child
    const savedId = records.a.cliSessionId
    assert.equal(b.engine, engine)
    assert.notEqual(a.mcp.url, b.mcp.url)
    const foreignToken = await fetch(b.mcp.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${a.mcp.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      signal: AbortSignal.timeout(5000),
    })
    assert.equal(foreignToken.status, 401)
    await foreignToken.arrayBuffer()

    await closeIdle(a)
    await useTool('b', [...bHistory, user('m3', 'call-tool')], 'm4', 'B while A is idle')
    await useTool('a', [...aHistory, user('m3', 'call-tool')], 'm4', 'A after resume')
    const resumed = adapter.live.get('a')
    const resumedWorker = engine.workerOf(resumed.engineSession)
    const resumedChild = resumedWorker.child
    assert.notEqual(aChild.pid, bChild.pid)
    await exited(aChild)
    assert.notEqual(resumedChild.pid, aChild.pid)
    assert.equal(resumed.engineSession.resumed, true)
    assert.equal(records.a.cliSessionId, savedId)
    assert.notEqual(resumed.mcp.url, a.mcp.url)
    assert.equal(engine.workerOf(b.engineSession), bWorker)
    assert.equal(bWorker.child, bChild)
    assert.equal(bChild.exitCode, null)
    assert.equal(bChild.signalCode, null)

    const side = await engine.open('side', { cwd, ephemeral: true })
    const sideChild = engine.workerOf(side).child
    assert.ok(![resumedChild.pid, bChild.pid].includes(sideChild.pid))
    assert.equal(engine.workers.size, 3)
    await engine.closeSession(side)
    await exited(sideChild)
    assert.equal(engine.workers.size, 2)

    const listing = engine.listModels({ cwd })
    assert.equal(engine.probeWorkers.size, 1)
    const probe = [...engine.probeWorkers][0]
    const probeChild = probe.child
    assert.ok(![resumedChild.pid, bChild.pid].includes(probeChild.pid))
    assert.ok((await listing).length > 0)
    await exited(probeChild)
    assert.equal(engine.probeWorkers.size, 0)
    assert.equal(engine.workers.size, 2)
    assert.equal(engine.workerOf(resumed.engineSession).child, resumedChild)
    assert.equal(engine.workerOf(b.engineSession).child, bChild)

    await closeIdle(resumed)
    await closeIdle(b)
    await Promise.all([exited(resumedChild), exited(bChild)])
    assert.equal(engine.workers.size, 0)
  })
}

for (const busy of ['once', 'always']) {
  test(`Devin ACP retries the same session and bridge when the saved session is busy: ${busy}`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'dsb-devin-busy-'))
    const record = join(dir, 'calls.jsonl')
    const engine = new AcpEngine('local-devin-cli', {
      ...ENGINES['local-devin-cli'], command: process.execPath,
      args: [FIXTURES.acp, `--load-busy-${busy}`, '--record', record],
    }, { findExecutable: path => path })
    t.after(async () => {
      await engine.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const mcp = { url: 'http://127.0.0.1:4321/mcp', token: 'fixture' }
    const resumeId = 'saved-devin-session'
    const opening = engine.open('s1', { cwd: dir, resumeId, mcp })
    if (busy === 'always') await assert.rejects(opening, /already open/i)
    else assert.equal((await opening).resumed, true)

    const calls = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.ok(calls.length >= 2)
    assert.equal(calls[0].params.mcpServers[0].url, mcp.url)
    for (const { method, params } of calls) {
      assert.equal(method, 'session/load')
      assert.equal(params.sessionId, resumeId)
      assert.deepEqual(params.mcpServers, calls[0].params.mcpServers)
    }
  })
}

for (const [variant, helpOutput, launchArgs] of [
  ['legacy', 'Usage: devin acp', ['acp']],
  ['process model supported', 'Options: --process-model <model>', ['acp', '--process-model=in-process']],
  ['help command fails', null, null],
]) {
  test(`Devin ACP startup negotiates compatible arguments: ${variant}`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'dsb-devin-cli-'))
    const record = join(dir, 'argv.jsonl')
    const script = join(dir, 'devin.mjs')
    writeFileSync(script, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(record)}, JSON.stringify(args) + '\\n')
if (args.includes('--help')) {
  const help = ${JSON.stringify(helpOutput)}
  if (help === null) process.exit(1)
  console.log(help)
} else await import(${JSON.stringify(new URL('./fixtures/fake-acp.mjs', import.meta.url).href)})
`, { mode: 0o755 })
    const bin = process.platform === 'win32' ? join(dir, 'devin.cmd') : script
    if (process.platform === 'win32') writeFileSync(bin, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`)
    const engine = new AcpEngine('local-devin-cli', ENGINES['local-devin-cli'], { findExecutable: () => bin })
    t.after(async () => {
      await engine.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const opening = engine.open('test', { cwd: dir })
    if (launchArgs === null) await assert.rejects(opening, /Could not check Devin ACP options/)
    else await opening
    const calls = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const expected = [['acp', '--help']]
    if (launchArgs !== null) expected.push(launchArgs)
    assert.deepEqual(calls, expected)
  })
}

test('queued calls finish later streams', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const first = await collect(adapter.stream(options('s1', [user('m1', 'two-calls')])))
  assert.equal(first.finish.kind, 'tool-calls')
  assert.ok(first.calls.length === 1 || first.calls.length === 2, JSON.stringify(first.calls))
  const seen = [
    user('m1', 'two-calls'),
    ...first.calls.map((call, index) => toolResult(`m${index + 2}`, call.id, index === 0 ? 'one back' : 'two back')),
  ]
  const second = await collect(adapter.stream(options('s1', seen)))
  // Either both parallel calls were batched in one step and finished here, or the second queued call is emitted now.
  assert.ok(second.finish.kind === 'tool-calls' || /tool said/.test(second.text), JSON.stringify(second))
})

test('a permission prompt bridges to approve_agent_action and fails closed', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const ask = await collect(adapter.stream(options('s1', [user('m1', 'ask-permission')])))
  assert.equal(ask.finish.kind, 'tool-calls')
  assert.equal(ask.calls[0].name, 'approve_agent_action')
  // The request named the call only by id; the card still says what it runs.
  const asked = JSON.parse(ask.calls[0].arguments ?? JSON.stringify(ask.calls[0].args))
  assert.equal(asked.action, 'Run `rm -rf /tmp/x`')
  assert.equal(asked.detail ?? '', '')
  assert.equal(JSON.parse(asked.evidence).rawInput.command, 'rm -rf /tmp/x')
  // An allowed answer picks the agent's allow option: the tool returns its
  // structured decision, and only {"decision":"allow"} counts.
  const allowed = await collect(adapter.stream(options('s1', [user('m1', 'ask-permission'), toolResult('m2', ask.calls[0].id, JSON.stringify({ decision: 'allow' }))])))
  assert.match(allowed.text, /allowed via allow-once/)
})
test('a call to the dsbot server is allowed once without asking; other servers still ask', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const team = await collect(adapter.stream(options('s1', [user('m1', 'team-permission')])))
  // The MCP call itself reaches DS Bot's tools; no approval card in between.
  assert.equal(team.calls[0]?.name, 'message_bot', JSON.stringify(team))
  const done = await collect(adapter.stream(options('s1', [user('m1', 'team-permission'), toolResult('m2', team.calls[0].id, 'River: pong')])))
  assert.match(done.text, /allowed via allow-once; tool said: River: pong/)
  const other = await collect(adapter.stream(options('s2', [user('m1', 'other-permission')])))
  assert.equal(other.calls[0]?.name, 'approve_agent_action')
})
test('a permission answer that is not the structured allow fails closed', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const ask = await collect(adapter.stream(options('s1', [user('m1', 'ask-permission')])))
  // Free text that reads like an approval is not an approval.
  const loose = await collect(adapter.stream(options('s1', [user('m1', 'ask-permission'), toolResult('m2', ask.calls[0].id, 'yes, allow it')])))
  assert.match(loose.text, /denied/)
})
test('a denied answer rejects the agent\'s action', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const ask = await collect(adapter.stream(options('s1', [user('m1', 'ask-permission')])))
  const denied = await collect(adapter.stream(options('s1', [user('m1', 'ask-permission'), toolResult('m2', ask.calls[0].id, 'denied', true)])))
  assert.match(denied.text, /denied/)
})

test('abort cancels the turn and the pending calls', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const control = new AbortController()
  const stream = collect(adapter.stream(options('s1', [user('m1', 'hang')], { signal: control.signal })))
  setTimeout(() => control.abort(), 300)
  const out = await stream
  assert.equal(out.finish.kind, 'aborted')
})

test('acp: a stalled prompt fails instead of ending normally or being replayed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-acp-stall-'))
  const record = join(dir, 'requests.jsonl')
  const adapter = makeAdapter({ acpArgs: ['--record', record] })
  t.after(() => adapter.dispose())
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  await collect(adapter.stream(options('s1', [user('m0', 'hello')])))
  const engine = adapter.engine('local-acp-fake')
  const exited = once(engine.child, 'exit')
  const live = adapter.live.get('s1')
  clearTimeout(live.idle)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  live.push({ type: 'status' })
  const prompts = () => readFileSync(record, 'utf8').trim().split('\n').map(JSON.parse).filter(entry => entry.method === 'session/prompt')
  const pending = collect(adapter.stream(options('s1', [user('m0', 'hello'), user('m1', 'hang')]))).catch(error => ({ error }))
  for (let attempt = 0; prompts().length < 2 && attempt < 300; attempt++) await delay(10)
  assert.equal(prompts().length, 2)
  assert.equal(live.engineSession.running, true)
  t.mock.timers.tick(10 * 60_000)
  const outcome = await pending
  assert.equal(outcome.error?.code ?? outcome.finish?.kind, 'LOCAL_AGENT_EXIT')
  assert.match(outcome.error.message, /stalled/)
  await exited
  assert.equal(adapter.live.has('s1'), false)
  assert.equal(prompts().length, 2)
  assert.equal(adapter.providerRetryPolicy().maxRetries, 0)
})

test('acp: tool output without a label or status change keeps the turn alive', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = collect(adapter.stream(options('s1', [user('m1', 'hang')]))).catch(error => ({ error }))
  for (let attempt = 0; !adapter.live.get('s1')?.engineSession?.running && attempt < 300; attempt++) await delay(10)
  const live = adapter.live.get('s1')
  assert.equal(live?.engineSession?.running, true)
  const { peer } = adapter.engine('local-acp-fake')
  const promptId = peer.nextId
  const tool = { toolCallId: 'tool', kind: 'execute', title: 'Run tests', status: 'in_progress' }
  const update = (sessionUpdate, content) => peer.handleLine(JSON.stringify({
    jsonrpc: '2.0', method: 'session/update',
    params: { sessionId: live.engineSession.acpSessionId, update: { sessionUpdate, ...tool, content } },
  }))
  update('tool_call')
  await delay(0)
  t.mock.timers.tick(9 * 60_000)
  update('tool_call_update', [{ type: 'content', content: { type: 'text', text: 'More tests passed' } }])
  await delay(0)
  t.mock.timers.tick(60_000)
  peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } }))
  const outcome = await pending
  assert.equal(outcome.error?.code ?? outcome.finish?.kind, 'stop')
  assert.equal(outcome.thinking.trim().split('\n').length, 1)
  assert.match(outcome.thinking, /Run tests/)
})

// #2414: a tool call still running is not a stall; only one silent past the
// longer tool timeout is.
test('acp: a tool call running past the idle timeout keeps the turn alive', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = collect(adapter.stream(options('s1', [user('m1', 'hang')]))).catch(error => ({ error }))
  for (let attempt = 0; !adapter.live.get('s1')?.engineSession?.running && attempt < 300; attempt++) await delay(10)
  const live = adapter.live.get('s1')
  assert.equal(live?.engineSession?.running, true)
  const { peer } = adapter.engine('local-acp-fake')
  const promptId = peer.nextId
  const update = (sessionUpdate, fields) => peer.handleLine(JSON.stringify({
    jsonrpc: '2.0', method: 'session/update',
    params: { sessionId: live.engineSession.acpSessionId, update: { sessionUpdate, toolCallId: 'sleep', ...fields } },
  }))
  update('tool_call', { kind: 'execute', title: 'sleep 660 && echo done', status: 'in_progress' })
  await delay(0)
  t.mock.timers.tick(11 * 60_000)
  await delay(0)
  assert.equal(adapter.live.has('s1'), true)
  assert.equal(live.engineSession.running, true)
  update('tool_call_update', { status: 'completed' })
  peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } }))
  const outcome = await pending
  assert.equal(outcome.error?.code ?? outcome.finish?.kind, 'stop')
  t.mock.timers.reset()
})

test('acp: output after a tool call completed does not reopen it', async (t) => {
  const adapter = makeAdapter({ idleCloseMs: 500, activeToolCloseMs: 5_000 })
  t.after(() => adapter.dispose())
  const pending = collect(adapter.stream(options('s1', [user('m1', 'hang')]))).catch(error => ({ error }))
  for (let attempt = 0; !adapter.live.get('s1')?.engineSession?.running && attempt < 300; attempt++) await delay(10)
  const live = adapter.live.get('s1')
  assert.equal(live?.engineSession?.running, true)
  const { peer } = adapter.engine('local-acp-fake')
  const update = (sessionUpdate, fields) => peer.handleLine(JSON.stringify({
    jsonrpc: '2.0', method: 'session/update',
    params: { sessionId: live.engineSession.acpSessionId, update: { sessionUpdate, toolCallId: 'build', ...fields } },
  }))
  update('tool_call', { kind: 'execute', title: 'npm run build', status: 'in_progress' })
  update('tool_call_update', { status: 'completed' })
  update('tool_call_update', { content: [{ type: 'content', content: { type: 'text', text: 'built' } }] })
  const sent = Date.now()
  const outcome = await pending
  assert.ok(Date.now() - sent < 3_000, `closed after ${Date.now() - sent} ms`)
  assert.equal(outcome.error?.code, 'LOCAL_AGENT_EXIT')
})

test('acp: Stop during a long tool call restores the idle timeout', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const control = new AbortController()
  const pending = collect(adapter.stream(options('s1', [user('m1', 'hang')], { signal: control.signal }))).catch(error => ({ error }))
  for (let attempt = 0; !adapter.live.get('s1')?.engineSession?.running && attempt < 300; attempt++) await delay(10)
  const live = adapter.live.get('s1')
  assert.equal(live?.engineSession?.running, true)
  const { peer } = adapter.engine('local-acp-fake')
  peer.handleLine(JSON.stringify({
    jsonrpc: '2.0', method: 'session/update',
    params: { sessionId: live.engineSession.acpSessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'sleep', kind: 'execute', title: 'sleep 3600', status: 'in_progress' } },
  }))
  await delay(0)
  t.mock.timers.tick(11 * 60_000)
  await delay(0)
  assert.equal(adapter.live.has('s1'), true)
  control.abort()
  assert.equal((await pending).finish?.kind, 'aborted')
  let minutes = 0
  for (; adapter.live.has('s1') && minutes < 60; minutes++) {
    t.mock.timers.tick(60_000)
    await delay(10)
  }
  assert.ok(minutes >= 45 && minutes <= 47, `closed ${minutes} minutes after Stop (expected 45m idle-session deadline)`)
  t.mock.timers.reset()
})

test('acp: a tool call silent past the tool timeout still fails as stalled', async (t) => {
  const adapter = makeAdapter({ idleCloseMs: 500, activeToolCloseMs: 3_000 })
  t.after(() => adapter.dispose())
  const pending = collect(adapter.stream(options('s1', [user('m1', 'hang')]))).catch(error => ({ error }))
  for (let attempt = 0; !adapter.live.get('s1')?.engineSession?.running && attempt < 300; attempt++) await delay(10)
  const live = adapter.live.get('s1')
  assert.equal(live?.engineSession?.running, true)
  const { peer } = adapter.engine('local-acp-fake')
  peer.handleLine(JSON.stringify({
    jsonrpc: '2.0', method: 'session/update',
    params: { sessionId: live.engineSession.acpSessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'stuck', kind: 'execute', title: 'Run build', status: 'in_progress' } },
  }))
  const sent = Date.now()
  await delay(1_000)
  assert.equal(adapter.live.has('s1'), true)
  const outcome = await pending
  assert.ok(Date.now() - sent >= 2_900, `closed after ${Date.now() - sent} ms`)
  assert.equal(outcome.error?.code, 'LOCAL_AGENT_EXIT')
  assert.match(outcome.error.message, /stalled/)
})

// #2556: Claude Code turns with an open tool_use (or API retry) keep the longer
// active-tool deadline instead of being killed at idleCloseMs, and close at
// idleCloseMs once the tool_result arrives or api_retry clears.
test('claude: open tool_use stays alive past idleCloseMs and stalls only after activeToolCloseMs (#2556)', async (t) => {
  const adapter = makeAdapter({ idleCloseMs: 400, activeToolCloseMs: 1_800 })
  t.after(() => adapter.dispose())
  const started = Date.now()
  const pending = collect(adapter.stream(options('s-claude-tool-hang', [user('m1', 'hang-tool-use')], { provider: 'local-claude-code' }))).catch(error => ({ error }))
  await delay(800)
  assert.equal(adapter.live.has('s-claude-tool-hang'), true, 'turn with open tool_use must stay alive past idleCloseMs')
  const outcome = await pending
  assert.ok(Date.now() - started >= 1_700, `closed after ${Date.now() - started} ms`)
  assert.equal(outcome.error?.code, 'LOCAL_AGENT_EXIT')
  assert.match(outcome.error.message, /stalled/)
})

test('claude: long tool_use that completes after idleCloseMs finishes cleanly (#2556)', async (t) => {
  const adapter = makeAdapter({ idleCloseMs: 400, activeToolCloseMs: 2_500 })
  t.after(() => adapter.dispose())
  const outcome = await collect(adapter.stream(options('s-claude-tool-late-ok', [user('m1', 'tool-result-complete-late')], { provider: 'local-claude-code' })))
  assert.equal(outcome.finish?.kind, 'stop')
  assert.match(outcome.text, /done after long tool/)
})

test('claude: late tool_result resets idle timer via idle event so model reply finishes cleanly (#2556)', async (t) => {
  const adapter = makeAdapter({ idleCloseMs: 400, activeToolCloseMs: 2_500 })
  t.after(() => adapter.dispose())
  // tool_result arrives at 300ms (near idleCloseMs=400ms) and reply lands at 550ms
  // (250ms after tool_result, past the initial 400ms deadline): without the {type:'idle'}
  // reset on tool_result, the original 400ms watchdog would prematurely kill the turn.
  const nearOut = await collect(adapter.stream(options('s-claude-tool-near-idle', [user('m1', 'tool-result-near-idle-then-finish')], { provider: 'local-claude-code' })))
  assert.equal(nearOut.finish?.kind, 'stop')
  assert.match(nearOut.text, /done after idle reset/)

  // tool_result arrives past idleCloseMs (550ms) and reply lands 200ms later (750ms).
  const pastOut = await collect(adapter.stream(options('s-claude-tool-past-idle', [user('m1', 'tool-result-past-idle-then-finish')], { provider: 'local-claude-code' })))
  assert.equal(pastOut.finish?.kind, 'stop')
  assert.match(pastOut.text, /done after late tool_result/)
})

test('claude: silence after tool_result closes at idleCloseMs instead of activeToolCloseMs (#2556)', async (t) => {
  const adapter = makeAdapter({ idleCloseMs: 400, activeToolCloseMs: 3_000 })
  t.after(() => adapter.dispose())
  const started = Date.now()
  const outcome = await collect(adapter.stream(options('s-claude-tool-res-hang', [user('m1', 'tool-result-then-hang')], { provider: 'local-claude-code' }))).catch(error => ({ error }))
  assert.ok(Date.now() - started < 1_800, `closed after ${Date.now() - started} ms`)
  assert.equal(outcome.error?.code, 'LOCAL_AGENT_EXIT')
  assert.match(outcome.error.message, /stalled/)
})

test('claude: system/api_retry gets bounded activeToolCloseMs grace and clears on next stream_event/assistant (#2556)', async (t) => {
  const adapter = makeAdapter({ idleCloseMs: 400, activeToolCloseMs: 1_800 })
  t.after(() => adapter.dispose())
  // Repeated api_retry events keep the turn alive past idleCloseMs, without resetting
  // quietMs infinitely, so it still hits activeToolCloseMs.
  const retryStart = Date.now()
  const retryPending = collect(adapter.stream(options('s-claude-retry-hang', [user('m1', 'hang-api-retry')], { provider: 'local-claude-code' }))).catch(error => ({ error }))
  await delay(800)
  assert.equal(adapter.live.has('s-claude-retry-hang'), true, 'api_retry must stay alive past idleCloseMs')
  const retryOut = await retryPending
  assert.ok(Date.now() - retryStart >= 1_700, `closed after ${Date.now() - retryStart} ms`)
  assert.equal(retryOut.error?.code, 'LOCAL_AGENT_EXIT')

  // Once a top-level stream_event/assistant arrives, retryingApi clears and silence closes at idleCloseMs.
  const clearedStart = Date.now()
  const clearedOut = await collect(adapter.stream(options('s-claude-retry-clear', [user('m1', 'api-retry-then-hang-after-stream')], { provider: 'local-claude-code' }))).catch(error => ({ error }))
  assert.ok(Date.now() - clearedStart < 1_400, `closed after ${Date.now() - clearedStart} ms`)
  assert.equal(clearedOut.error?.code, 'LOCAL_AGENT_EXIT')
})

test('claude: clearing api_retry after idleCloseMs resets extended watchdog back to idleCloseMs (#2556)', async (t) => {
  const adapter = makeAdapter({ idleCloseMs: 300, activeToolCloseMs: 3_000 })
  t.after(() => adapter.dispose())
  const started = Date.now()
  // api_retry stays active past idleCloseMs (300ms) so watchdog extends to 3000ms;
  // at 500ms, stream_event(message_start) clears retryingApi and then hangs with no
  // assistant text. Emitting {type:'idle'} must reset the watchdog back to ~300ms
  // after clear (~800ms total), NOT leave it at activeToolCloseMs (3000ms).
  const pending = collect(adapter.stream(options('s-claude-retry-late-clear', [user('m1', 'api-retry-clear-after-idle-then-hang')], { provider: 'local-claude-code' }))).catch(error => ({ error }))
  await delay(400)
  assert.equal(adapter.live.has('s-claude-retry-late-clear'), true, 'api_retry must survive past idleCloseMs before clearing')
  const outcome = await pending
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 750 && elapsed < 1_800, `expected stall ~idleCloseMs after 500ms clear, closed after ${elapsed} ms`)
  assert.equal(outcome.error?.code, 'LOCAL_AGENT_EXIT')
  assert.match(outcome.error.message, /stalled/)
})

test('claude: result with subtype success and is_error true fails the turn instead of completing (#2555)', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  await assert.rejects(
    () => collect(adapter.stream(options('s-claude-is-error', [user('m1', 'result-success-is-error')], { provider: 'local-claude-code' }))),
    /API Error: 529 overloaded_error/,
  )
})

test('acp: a stall after approval leaves the queued follow-up for explicit retry', async (t) => {
  const records = {}
  const adapter = makeAdapter({ records, review: true, acpArgs: ['--stall-after-permission'] })
  t.after(() => adapter.dispose())
  const first = user('m1', 'ask-permission')
  const ask = await collect(adapter.stream(options('s1', [first])))
  assert.equal(ask.finish.kind, 'tool-calls')
  const approval = toolResult('m2', ask.calls[0].id, JSON.stringify({ decision: 'allow' }))
  const followup = user('m3', 'also check the logs')
  const live = adapter.live.get('s1')
  const cliSessionId = records.s1.cliSessionId
  clearTimeout(live.idle)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stalled = assert.rejects(collect(adapter.stream(options('s1', [first, approval, followup]))), error => error.code === 'LOCAL_AGENT_EXIT')
  for (let attempt = 0; live.state !== 'running' && attempt < 300; attempt++) await delay(10)
  assert.equal(live.state, 'running')
  assert.equal(live.engineSession.running, true)
  assert.equal(live.queue.length, 1)
  assert.equal(records.s1.handedId, 'm1')
  // The approved call is still open, so only the longer tool timeout ends the turn.
  t.mock.timers.tick(10 * 60_000)
  for (let interval = 0; interval < 5; interval += 1) t.mock.timers.tick(10 * 60_000)
  await stalled
  t.mock.timers.reset()
  const retry = { ...user('m4', 'Answer the last unanswered message.'), source: { kind: 'bot', form: 'relay', role: 'continue' } }
  const out = await collect(adapter.stream(options('s1', [first, approval, followup, retry])))
  assert.equal(adapter.live.get('s1').engineSession.resumed, true)
  assert.equal(records.s1.cliSessionId, cliSessionId)
  assert.match(out.text, /also check the logs/)
  assert.equal(records.s1.handedId, 'm4')
})

test('acp: a queued follow-up without instructions does not undo compaction invalidation', async (t) => {
  const records = {}
  const adapter = makeAdapter({ records, review: true, acpArgs: ['--compact-after-permission'] })
  t.after(() => adapter.dispose())
  const messages = [system('sys', 'Brief.'), user('m1', 'ask-permission')]
  const ask = await collect(adapter.stream(options('s1', messages)))
  assert.equal(ask.finish.kind, 'tool-calls')
  assert.notEqual(records.s1.promptHash, undefined)
  messages.push(toolResult('m2', ask.calls[0].id, JSON.stringify({ decision: 'allow' })), user('m3', 'also check the logs'))
  const followed = await collect(adapter.stream(options('s1', messages)))
  assert.match(followed.text, /also check the logs/)
  assert.doesNotMatch(followed.text, /Updated team instructions/)
  assert.equal(records.s1.compactions, 1)
  messages.push(user('m4', 'what did you find?'))
  const next = await collect(adapter.stream(options('s1', messages)))
  assert.match(next.text, /Updated team instructions.*\n\nBrief\./)
})

test('acp: a forgotten stalled prompt releases its RPC without closing a shared peer', async (t) => {
  const adapter = makeAdapter({ acpArgs: ['--no-cancel-ack'] })
  t.after(() => adapter.dispose())
  await collect(adapter.stream(options('other', [user('other1', 'hello')])))
  const engine = adapter.engine('local-acp-fake')
  const peer = engine.peer
  const child = engine.child
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stalled = assert.rejects(collect(adapter.stream(options('s1', [user('m1', 'hang')]))), error => error.code === 'LOCAL_AGENT_EXIT')
  for (let attempt = 0; !adapter.live.get('s1')?.engineSession?.running && attempt < 300; attempt++) await delay(10)
  assert.equal(adapter.live.get('s1')?.engineSession?.running, true)
  const promptId = peer.nextId
  assert.equal(peer.pending.has(promptId), true)
  t.mock.timers.tick(10 * 60_000)
  await stalled
  t.mock.timers.reset()
  assert.equal(engine.peer, peer)
  assert.equal(engine.child, child)
  assert.equal(peer.pending.has(promptId), false)
  const next = await collect(adapter.stream(options('other', [user('other1', 'hello'), user('other2', 'still here')])))
  assert.equal(next.text, 'ok: still here')
})

test('acp: a stopped prompt cannot fail or finish the following turns', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const control = new AbortController()
  const engine = adapter.engine('local-acp-fake')
  const prompt = engine.prompt.bind(engine)
  let started
  const ready = new Promise(resolve => { started = resolve })
  engine.prompt = async (...args) => {
    const result = prompt(...args)
    // ensure() and the write happen before the test stops this turn.
    await new Promise(resolve => setImmediate(resolve))
    started()
    return result
  }
  const stopped = collect(adapter.stream(options('s1', [user('m1', 'hang')], { signal: control.signal })))
  await ready
  control.abort()
  assert.equal((await stopped).finish.kind, 'aborted')
  const messages = [user('m1', 'hang')]
  for (const text of ['second', 'third']) {
    messages.push(user(text, text))
    const out = await collect(adapter.stream(options('s1', messages)))
    assert.equal(out.text, `ok: ${text}`)
    assert.equal(out.finish.kind, 'stop')
  }
})

test('acp: a missing cancel acknowledgement cannot freeze subsequent turns', async (t) => {
  for (const late of [false, true]) await t.test(late ? 'late reply is ignored' : 'no reply', async (t) => {
    const adapter = makeAdapter({ acpArgs: ['--no-cancel-ack', ...(late ? ['--late-cancel-reply'] : [])], cancelAckTimeoutMs: 20 })
    t.after(() => adapter.dispose())
    await collect(adapter.stream(options('s1', [user('m0', 'hello')])))
    const engine = adapter.engine('local-acp-fake')
    const peer = engine.peer
    const control = new AbortController()
    const stopped = collect(adapter.stream(options('s1', [user('m0', 'hello'), user('m1', 'hang')], { signal: control.signal })))
    // The fake CLI has received the hung prompt before Stop is pressed.
    const request = peer.request.bind(peer)
    let sent
    const ready = new Promise(resolve => { sent = resolve })
    peer.request = (...args) => {
      const result = request(...args)
      if (args[0] === 'session/prompt') sent()
      return result
    }
    await ready
    const oldId = peer.nextId
    control.abort()
    assert.equal((await stopped).finish.kind, 'aborted')
    const messages = [user('m0', 'hello'), user('m1', 'hang'), user('m2', 'second')]
    const next = await collect(adapter.stream(options('s1', messages, { signal: AbortSignal.timeout(1000) })))
    assert.equal(next.finish.kind, 'stop')
    assert.equal(next.text, 'ok: second')
    assert.equal(peer.pending.has(oldId), false)
    messages.push(user('m3', 'third'))
    const third = await collect(adapter.stream(options('s1', messages)))
    assert.equal(third.text, 'ok: third')
    assert.equal(third.finish.kind, 'stop')
  })
})

test('acp: Stop interrupts a new prompt waiting for a missing cancel acknowledgement', async (t) => {
  const adapter = makeAdapter({ acpArgs: ['--no-cancel-ack'], cancelAckTimeoutMs: 10_000 })
  t.after(() => adapter.dispose())
  await collect(adapter.stream(options('s1', [user('m0', 'hello')])))
  const engine = adapter.engine('local-acp-fake')
  const session = adapter.live.get('s1').engineSession
  const control = new AbortController()
  const first = engine.prompt(session, [{ type: 'text', text: 'hang' }], { signal: control.signal })
  await new Promise(resolve => setImmediate(resolve))
  const oldId = engine.peer.nextId
  control.abort()
  engine.cancel(session)
  const nextControl = new AbortController()
  const second = engine.prompt(session, [{ type: 'text', text: 'must not send' }], { signal: nextControl.signal })
  const rejected = assert.rejects(second, { name: 'AbortError' })
  await new Promise(resolve => setImmediate(resolve))
  nextControl.abort()
  await Promise.race([rejected, new Promise((_, reject) => setTimeout(() => reject(new Error('Stop did not release the waiting prompt')), 200))])
  assert.equal(engine.peer.nextId, oldId)
  await adapter.dispose()
  await first
})

test('after Stop the next turn receives its first text or permission event', async (t) => {
  for (const type of ['text', 'permission']) await t.test(type, async (t) => {
    const adapter = makeAdapter()
    t.after(() => adapter.dispose())
    const live = await adapter.liveFor(options('s1', []), 'workspace-write')
    live.engineSession = {}
    live.engine.prompt = async () => {}
    live.engine.cancel = () => {}
    const control = new AbortController()
    await adapter.startTurn(live, 'first', control.signal)
    const first = collect(adapter.drain(live, { signal: control.signal }))
    await new Promise(resolve => setImmediate(resolve))
    control.abort()
    assert.equal((await first).finish.kind, 'aborted')
    await adapter.startTurn(live, 'second')
    live.push(type === 'text' ? { type, text: 'first reply' } : {
      type, id: 'first-permission', action: 'Run a command', changes: false,
      options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }], reply: () => {},
    })
    live.push({ type: 'done', reason: 'end_turn' })
    const second = await collect(adapter.drain(live, {}))
    if (type === 'text') assert.equal(second.text, 'first reply')
    else {
      assert.equal(second.finish.kind, 'tool-calls')
      assert.equal(second.calls[0]?.id, 'first-permission')
    }
    assert.equal(live.waiters.length, 0)
  })
})

test('acp: cancelled wire replies and notices are isolated until the next prompt', async (t) => {
  for (const fails of [false, true]) await t.test(fails ? 'late error' : 'late success', async () => {
    const engine = new AcpEngine('local-acp-fake', {}, {})
    const sent = []
    const peer = new JsonRpcPeer(message => sent.push(message))
    engine.ensure = async () => peer
    engine.peer = peer
    const session = engine.sessionFor('s1')
    session.acpSessionId = 'acp-1'
    const events = []
    session.push = event => events.push(event)
    const notice = text => engine.onNotice('session/update', { sessionId: 'acp-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } })
    const control = new AbortController()
    const first = engine.prompt(session, [{ type: 'text', text: 'first' }], { signal: control.signal }).catch(error => error)
    await new Promise(resolve => setImmediate(resolve))
    control.abort()
    engine.cancel(session)
    const second = engine.prompt(session, [{ type: 'text', text: 'second' }])
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(sent.filter(message => message.method === 'session/prompt').length, 1)
    notice('late output')
    peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: sent[0].id, ...(fails ? { error: { code: -32603, message: 'cancelled' } } : { result: { stopReason: 'cancelled' } }) }))
    await first
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(events, [])
    const request = sent.filter(message => message.method === 'session/prompt').at(-1)
    notice('second answer')
    peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { stopReason: 'end_turn' } }))
    await second
    assert.deepEqual(events, [{ type: 'text', text: 'second answer' }, { type: 'done', reason: 'end_turn' }])
    const count = sent.length
    await assert.rejects(engine.prompt(session, [], { signal: control.signal }), { name: 'AbortError' })
    assert.equal(sent.length, count)
  })
})

test('env sanitization drops agent and key variables', () => {
  process.env.ACP_BACKEND = 'windsurf'
  process.env.OPENAI_API_KEY = 'sk-test'
  process.env.DS_BOT_HOME = '/x'
  const env = cleanEnv({ EXTRA: '1' })
  assert.equal(env.ACP_BACKEND, undefined)
  assert.equal(env.OPENAI_API_KEY, undefined)
  assert.equal(env.DS_BOT_HOME, undefined)
  assert.equal(env.EXTRA, '1')
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH')
  assert.ok(pathKey)
  assert.ok(env[pathKey].startsWith(process.env[pathKey]))
})

test('env sanitization matches the explicit denylist and host prefixes case-insensitively', () => {
  const keys = ['openai_api_key', 'anthropic_auth_token', 'acp_backend', 'ds_bot_fixture_variable', 'dsh_fixture_variable', 'antigravity_fixture_variable', 'agy_fixture_variable', 'deepseek_fixture_variable']
  const before = keys.map(key => [key, process.env[key]])
  try {
    for (const key of keys) process.env[key] = 'fake-env-value'
    const env = cleanEnv({ OPENAI_API_KEY: 'fake-explicit-value', DSH_FIXTURE_VARIABLE: 'fake-explicit-host-value' })
    for (const key of keys) assert.equal(Object.hasOwn(env, key), false, key)
    // An engine's explicit environment is passed in, not inherited, so it stays.
    assert.equal(env.OPENAI_API_KEY, 'fake-explicit-value')
    assert.equal(env.DSH_FIXTURE_VARIABLE, 'fake-explicit-host-value')
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

// A Dock-launched app has PATH=/usr/bin:/bin:…; a CLI found in ~/.local/bin or
// Homebrew must also find its `#!/usr/bin/env node` there.
test('agent env PATH includes the folders CLIs are found in', { skip: process.platform === 'win32' }, () => {
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH }
  const home = mkdtempSync(join(tmpdir(), 'dsbot-home-'))
  mkdirSync(join(home, '.local', 'bin'), { recursive: true })
  process.env.HOME = home
  process.env.PATH = '/usr/bin:/bin'
  try {
    const dirs = cleanEnv().PATH.split(':')
    assert.deepEqual(dirs.slice(0, 2), ['/usr/bin', '/bin'])
    assert.ok(dirs.includes(join(home, '.local', 'bin')))
    assert.equal(cleanEnv({ PATH: '/only' }).PATH, '/only')
  } finally {
    Object.assign(process.env, saved)
  }
})

test('custom agent validation', () => {
  assert.deepEqual(validateCustom({ name: 'Mine', command: 'my-agent', args: ['acp', '--fast'] }), { name: 'Mine', command: 'my-agent', args: ['acp', '--fast'] })
  assert.throws(() => validateCustom({ name: 'X', command: 'a b' }))
  assert.throws(() => validateCustom({ name: 'X', command: 'agent; rm -rf /' }))
  assert.throws(() => validateCustom({ name: '', command: 'a' }))
})

test('routes and modes', () => {
  assert.equal(isLocalAgentRoute('local-devin-cli'), true)
  assert.equal(isLocalAgentRoute('local-acp-custom'), true)
  assert.equal(isLocalAgentRoute('deepseek'), false)
  assert.equal(acpMode('read-only', [{ id: 'ask' }, { id: 'bypass' }]), 'ask')
  assert.equal(acpMode('danger-full-access', [{ id: 'ask' }, { id: 'bypass' }]), 'bypass')
  // Config options name a mode by `value`; an agent without a match keeps its own.
  assert.equal(acpMode('read-only', [{ value: 'agent' }, { value: 'plan' }, { value: 'ask' }]), 'ask')
  assert.equal(acpMode('workspace-write', [{ value: 'agent' }, { value: 'plan' }, { value: 'ask' }]), undefined)
  assert.equal(cliMode('claude', 'workspace-write'), 'acceptEdits')
  assert.equal(cliMode('acp', 'workspace-write'), undefined)
})

test('ACP selects full_access only for the full-access preset', () => {
  const modes = [{ id: 'full_access' }]
  assert.equal(acpMode('read-only', modes), undefined)
  assert.equal(acpMode('workspace-write', modes), undefined)
  assert.equal(acpMode('danger-full-access', modes), 'full_access')
})

test('acp: a resumed session that lists no modes keeps the ones its CLI listed', async (t) => {
  const records = { s2: { route: 'local-acp-fake', cliSessionId: 'acp-old', model: 'default' } }
  const adapter = makeAdapter({ records, preset: 'workspace-write', acpArgs: ['--cursor-modes'] })
  t.after(() => adapter.dispose())
  await collect(adapter.stream(options('s1', [user('m1', 'show-mode')])))
  // session/load lists nothing; without what session/new listed, the guess
  // accept-edits would be sent and refused twice.
  const resumed = await collect(adapter.stream(options('s2', [user('m1', 'show-mode')])))
  assert.match(resumed.text, /mode: agent; refused: 0/)
})

test('acp: full access allows and read-only refuses a change without a card', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-denied-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const record = join(dir, 'prompts.jsonl')
  const full = makeAdapter({ preset: 'danger-full-access', acpArgs: ['--cursor-modes'] })
  const readOnly = makeAdapter({ preset: 'read-only', acpArgs: ['--cursor-modes', '--record', record] })
  t.after(() => Promise.all([full, readOnly].map(adapter => adapter.dispose())))
  // Cursor has no bypass mode: the preset is kept by DS Bot's own answer.
  const allowed = await collect(full.stream(options('s1', [user('m1', 'ask-permission')])))
  assert.equal(allowed.calls.length, 0)
  assert.match(allowed.text, /allowed via allow-once/)
  assert.doesNotMatch(allowed.thinking, /Blocked in read-only mode/)
  const refused = await collect(readOnly.stream(options('s1', [user('m1', 'ask-permission')])))
  assert.equal(refused.calls.length, 0)
  assert.equal(refused.text, 'denied')
  assert.doesNotMatch(refused.text, /ended the turn without replying/)
  assert.match(refused.thinking, /Blocked in read-only mode/)
  assert.equal(readFileSync(record, 'utf8').trim().split('\n').map(JSON.parse).filter(row => row.method === 'session/prompt').length, 1)
})

test('acp: read-only auto-refusal surfaces a diagnostic when the CLI ends without replying', async (t) => {
  const reported = []
  const readOnly = makeAdapter({
    preset: 'read-only',
    acpArgs: ['--cursor-modes'],
    rt: { noteLocalAgentEvent: (_id, event) => reported.push(event) },
  })
  t.after(() => readOnly.dispose())
  const silent = await collect(readOnly.stream(options('s1', [user('m1', 'ask-permission silent-on-deny')])))
  assert.equal(silent.calls.length, 0)
  assert.match(silent.thinking, /Blocked in read-only mode: Run `rm -rf \/tmp\/x`/)
  assert.match(silent.text, /Blocked in read-only mode \(Run `rm -rf \/tmp\/x`\); the local agent ended the turn without replying\./)
  assert.ok(reported.some(event => event.type === 'activity' && event.failed === true && /Blocked in read-only mode/.test(event.text)))
  // A preamble emitted before the refusal must not suppress the post-refusal diagnostic.
  const preamble = await collect(readOnly.stream(options('s2', [user('m1', 'ask-permission preamble silent-on-deny')])))
  assert.equal(preamble.calls.length, 0)
  assert.match(preamble.text, /Checking files now\./)
  assert.match(preamble.text, /Blocked in read-only mode \(Run `rm -rf \/tmp\/x`\); the local agent ended the turn without replying\./)
})

test('acp: read-only auto-refusal state survives a bridged team-tool suspension across drains', async (t) => {
  const readOnly = makeAdapter({ preset: 'read-only', acpArgs: ['--cursor-modes'] })
  t.after(() => readOnly.dispose())
  const first = await collect(readOnly.stream(options('s1', [user('m1', 'ask-permission silent-on-deny then-team-call')])))
  assert.equal(first.finish.kind, 'tool-calls')
  assert.match(first.thinking, /Blocked in read-only mode: Run `rm -rf \/tmp\/x`/)
  assert.equal(first.calls.length, 1)
  assert.equal(first.calls[0]?.name, 'message_bot')
  const done = await collect(readOnly.stream(options('s1', [user('m1', 'ask-permission silent-on-deny then-team-call'), toolResult('m2', first.calls[0].id, 'River: pong')])))
  assert.equal(done.calls.length, 0)
  assert.equal(done.finish.kind, 'stop')
  assert.match(done.thinking, /Team result: River: pong/)
  assert.match(done.text, /Blocked in read-only mode \(Run `rm -rf \/tmp\/x`\); the local agent ended the turn without replying\./)
})

test('acp: a silent read-only refusal continues once and preserves output and usage', async (t) => {
  for (const preamble of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), 'dsb-retry-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const record = join(dir, 'prompts.jsonl')
    const adapter = makeAdapter({ preset: 'read-only', acpArgs: ['--cursor-modes', '--record', record] })
    t.after(() => adapter.dispose())
    const chunks = []
    async function* capture(stream) { for await (const chunk of stream) { chunks.push(chunk); yield chunk } }
    const input = `ask-permission silent-on-deny retry-success${preamble ? ' preamble' : ''}`
    const out = await collect(capture(adapter.stream(options('s1', [user('m1', input)]))))
    const prompts = readFileSync(record, 'utf8').trim().split('\n').map(JSON.parse).filter(row => row.method === 'session/prompt')
    assert.equal(prompts.length, 2)
    assert.match(JSON.stringify(prompts[1].params.prompt), /Read-only mode blocked these actions/)
    assert.equal(out.calls.length, 0)
    assert.match(out.thinking, /Blocked in read-only mode/)
    assert.match(out.text, /Read-only continuation succeeded\./)
    if (preamble) assert.match(out.text, /Checking files now\./)
    assert.doesNotMatch(out.text, /ended the turn without replying/)
    assert.equal(out.usage.inputTokens, 30)
    assert.equal(out.usage.outputTokens, 7)
    assert.equal(out.usage.calls, 2)
    const indices = chunks.filter(chunk => chunk.type === 'block-start').map(chunk => chunk.index)
    assert.deepEqual(indices, indices.map((_, i) => i))
  }
})

test('acp: a silent retry stops after one continuation and reports the refusal', async (t) => {
  for (const variant of ['retry-again', 'retry-silent']) {
    const dir = mkdtempSync(join(tmpdir(), 'dsb-retry-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const record = join(dir, 'prompts.jsonl')
    const adapter = makeAdapter({ preset: 'read-only', acpArgs: ['--cursor-modes', '--record', record] })
    t.after(() => adapter.dispose())
    const out = await collect(adapter.stream(options('s1', [user('m1', `ask-permission silent-on-deny ${variant}`)])))
    const prompts = readFileSync(record, 'utf8').trim().split('\n').map(JSON.parse).filter(row => row.method === 'session/prompt')
    assert.equal(prompts.length, 2)
    assert.equal(out.calls.length, 0)
    assert.match(out.text, /Blocked in read-only mode \(Run `rm -rf \/tmp\/x`\); the local agent ended the turn without replying\./)
    assert.equal(out.finish.kind, 'stop')
  }
})

test('acp: read-only retry stays limited after a bridged call suspends the retry', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-retry-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const record = join(dir, 'prompts.jsonl')
  const adapter = makeAdapter({ preset: 'read-only', acpArgs: ['--cursor-modes', '--record', record] })
  t.after(() => adapter.dispose())
  const messages = [user('m1', 'ask-permission silent-on-deny retry-team')]
  const first = await collect(adapter.stream(options('s1', messages)))
  assert.equal(first.finish.kind, 'tool-calls')
  assert.equal(first.calls[0]?.name, 'message_bot')
  const done = await collect(adapter.stream(options('s1', [...messages, toolResult('m2', first.calls[0].id, 'River: pong')])))
  assert.match(done.thinking, /Team result: River: pong/)
  assert.match(done.text, /Blocked in read-only mode .*ended the turn without replying/)
  assert.equal(done.finish.kind, 'stop')
  const prompts = readFileSync(record, 'utf8').trim().split('\n').map(JSON.parse).filter(row => row.method === 'session/prompt')
  assert.equal(prompts.length, 2)
})

test('model review preserves read-only denials and suppresses full-access preset grants', async t => {
  for (const preset of ['read-only', 'danger-full-access']) {
    const adapter = makeAdapter({ preset, review: true, acpArgs: ['--cursor-modes'] })
    t.after(() => adapter.dispose())
    const result = await collect(adapter.stream(options('s1', [user('m1', 'ask-permission')])))
    if (preset === 'read-only') {
      assert.equal(result.calls.length, 0)
      assert.match(result.text, /denied/)
    } else assert.equal(result.calls[0]?.name, 'approve_agent_action')
  }
})

test('devin: a call to the dsbot server is allowed once without asking; other servers still ask', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const team = await collect(adapter.stream(options('s1', [user('m1', 'devin-team')])))
  assert.equal(team.calls[0]?.name, 'message_bot', JSON.stringify(team))
  const done = await collect(adapter.stream(options('s1', [user('m1', 'devin-team'), toolResult('m2', team.calls[0].id, 'River: pong')])))
  assert.match(done.text, /allowed via allow_once; tool said: River: pong/)
  const other = await collect(adapter.stream(options('s2', [user('m1', 'devin-other')])))
  assert.equal(other.calls[0]?.name, 'approve_agent_action')
})

test('acp: a request with no one-time allow is refused without a misleading approval card', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const denied = await collect(adapter.stream(options('s1', [user('m1', 'team-permission always-only')])))
  assert.equal(denied.calls.length, 0)
  assert.match(denied.text, /denied/)
})

test('acp: the preset picks among the modes the session lists', async (t) => {
  const plain = makeAdapter({ preset: 'workspace-write' })
  const readOnly = makeAdapter({ preset: 'read-only', acpArgs: ['--cursor-modes'] })
  const write = makeAdapter({ preset: 'workspace-write', acpArgs: ['--cursor-modes'] })
  t.after(() => Promise.all([plain, readOnly, write].map(adapter => adapter.dispose())))
  assert.match((await collect(plain.stream(options('s1', [user('m1', 'show-mode')])))).text, /mode: accept-edits; refused: 0/)
  assert.match((await collect(readOnly.stream(options('s1', [user('m1', 'show-mode')])))).text, /mode: ask; refused: 0/)
  // Cursor has no accept-edits: it stays in its own agent mode and asks before acting.
  assert.match((await collect(write.stream(options('s1', [user('m1', 'show-mode')])))).text, /mode: agent; refused: 0/)
})

// #1503: a live CLI keeps the permission mode it opened with. Changing the
// Bot's preset must reopen the CLI for the next turn, not wait for a restart.
test('a changed permission preset reopens the local agent for the next turn', async () => {
  let preset = 'workspace-write'
  const adapter = makeAdapter({ preset: () => preset })
  try {
    const first = await collect(adapter.stream(options('s1', [user('m1', 'show-mode')])))
    assert.match(first.text, /mode: accept-edits/)
    preset = 'danger-full-access'
    const second = await collect(adapter.stream(options('s1', [user('m2', 'show-mode')])))
    assert.match(second.text, /mode: bypass/)
  } finally {
    await adapter.dispose()
  }
})

test('codex: a changed permission preset resumes the thread with the new sandbox and approval', async () => {
  let preset = 'workspace-write'
  const record = join(mkdtempSync(join(tmpdir(), 'dsb-codex-preset-')), 'params.jsonl')
  const records = {}
  const adapter = makeAdapter({ preset: () => preset, records, codexArgs: ['--record', record] })
  try {
    const request = (id, text) => options('s1', [user(id, text)], { provider: 'local-codex-cli', model: 'gpt-5.1-codex' })
    await collect(adapter.stream(request('m1', 'hello')))
    preset = 'danger-full-access'
    await collect(adapter.stream(request('m2', 'again')))
  } finally {
    await adapter.dispose()
  }
  const calls = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const resumed = calls.filter(call => call.method === 'thread/resume')
  assert.equal(resumed.length, 1)
  assert.equal(resumed[0].params.sandbox, 'danger-full-access')
  assert.equal(resumed[0].params.approvalPolicy, 'never')
})

test('probeModels reports the probe session\'s model options plus CLI default', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const models = await adapter.probeModels('local-acp-fake')
  assert.deepEqual(models.map(model => model.id), ['default', 'fake-large', 'fake-small'])
  assert.equal(models[0].name, 'CLI default')
})

test('codex app-server: thread per session, models from model/list', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const models = await adapter.probeModels('local-codex-cli')
  assert.deepEqual(models.map(model => model.id), ['default', 'gpt-5.1-codex'])
  const out = await collect(adapter.stream(options('s1', [user('m1', 'fix it')], { provider: 'local-codex-cli' })))
  assert.match(out.text, /fix it/)
  assert.match(out.thinking, /▸/)
})

test('codex: a read-only refusal never picks a grant Codex lists before cancel (#2466)', async (t) => {
  const adapter = makeAdapter({ preset: 'read-only' })
  t.after(() => adapter.dispose())
  const out = await collect(adapter.stream(options('s1', [user('m1', 'amend-ask')], { provider: 'local-codex-cli' })))
  assert.match(out.text, /decision: "cancel"/)
})

test('codex gives only the authorized session its shell secret and drops it after revocation', async (t) => {
  const inherited = { DSH_SECRET_ENV_PROBE: process.env.DSH_SECRET_ENV_PROBE, DSH_CODEX_INTERNAL_PROBE: process.env.DSH_CODEX_INTERNAL_PROBE }
  t.after(() => {
    for (const [key, value] of Object.entries(inherited)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.DSH_SECRET_ENV_PROBE = 'unscoped-test-value'
  process.env.DSH_CODEX_INTERNAL_PROBE = 'host-test-value'
  let granted = true
  const adapter = makeAdapter({
    secretEnvForSession: sessionId => granted && sessionId === 'authorized' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {},
  })
  t.after(() => adapter.dispose())
  const probe = async (sessionId, messageId) => {
    const out = await collect(adapter.stream(options(sessionId, [user(messageId, 'show-shell-env')], { provider: 'local-codex-cli' })))
    return JSON.parse(out.text)
  }
  assert.deepEqual(await probe('denied', 'm1'), { granted: false, inherited: false, internal: false })
  assert.deepEqual(await probe('authorized', 'm2'), { granted: true, inherited: false, internal: false })
  assert.deepEqual(await probe('another', 'm3'), { granted: false, inherited: false, internal: false })
  granted = false
  const note = await adapter.note('authorized', 'show-shell-env', AbortSignal.timeout(30_000))
  assert.deepEqual(JSON.parse(note), { granted: false, inherited: false, internal: false })
  assert.deepEqual(await probe('authorized', 'm4'), { granted: false, inherited: false, internal: false })
})

test('codex replaces its process cleanly when secrets change while suspended on a bridged call', async (t) => {
  let granted = true
  const records = {}
  const adapter = makeAdapter({
    records,
    secretEnvForSession: sessionId => granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {},
  })
  t.after(() => adapter.dispose())
  const messages = [user('m1', 'hold-ask')]
  const first = await collect(adapter.stream(options('s1', messages, { provider: 'local-codex-cli' })))
  const call = first.calls.find(entry => entry.name === 'approve_agent_action')
  assert.ok(call, 'the approval came as a card')
  const firstLive = adapter.live.get('s1')
  const firstChild = firstLive.engine.child
  assert.equal(firstLive.state, 'suspended')

  // Revoke the secret while the Codex turn is suspended, then resume with only the tool result.
  granted = false
  const resumed = await collect(adapter.stream(options(
    's1',
    [...messages, toolResult('t1', call.id, '{"decision":"allow"}', false)],
    { provider: 'local-codex-cli', signal: AbortSignal.timeout(30_000) },
  )))
  assert.equal(resumed.finish?.kind, 'stop')
  assert.match(resumed.text, /ok: The calls that were waiting on the user are settled/, JSON.stringify(resumed))
  assert.ok(firstChild.exitCode !== null || firstChild.signalCode !== null, 'old Codex app-server exited')
  assert.notEqual(adapter.live.get('s1').engine.child, firstChild, 'a fresh Codex app-server replaced it')

  const envCheck = await collect(adapter.stream(options(
    's1',
    [...messages, toolResult('t1', call.id, '{"decision":"allow"}', false), user('m2', 'show-shell-env')],
    { provider: 'local-codex-cli', signal: AbortSignal.timeout(30_000) },
  )))
  assert.deepEqual(JSON.parse(envCheck.text), { granted: false, inherited: false, internal: false })
})

test('codex rechecks secret access after interrupting the previous turn', async (t) => {
  let secrets = {}
  const adapter = makeAdapter({ secretEnvForSession: () => secrets })
  t.after(() => adapter.dispose())
  const messages = [user('m1', 'hold-ask')]
  const first = await collect(adapter.stream(options('s1', messages, { provider: 'local-codex-cli' })))
  const call = first.calls.find(entry => entry.name === 'approve_agent_action')
  assert.ok(call)
  const live = adapter.live.get('s1')
  const cancel = live.engine.cancel.bind(live.engine)
  const interrupting = Promise.withResolvers()
  const interrupted = Promise.withResolvers()
  live.engine.cancel = async (thread) => {
    interrupting.resolve()
    await interrupted.promise
    return cancel(thread)
  }
  secrets = { DSH_SECRET_ENV_PROBE: 'scoped-test-value' }
  const next = collect(adapter.stream(options(
    's1',
    [...messages, toolResult('t1', call.id, '{"decision":"allow"}'), user('m2', 'show-shell-env')],
    { provider: 'local-codex-cli', signal: AbortSignal.timeout(30_000) },
  )))
  await interrupting.promise
  secrets = {}
  interrupted.resolve()
  assert.deepEqual(JSON.parse((await next).text), { granted: false, inherited: false, internal: false })
})

test('codex secretsChanged closes idle sessions whose secrets changed without disturbing others', async (t) => {
  let granted = true
  const records = {}
  const adapter = makeAdapter({
    records,
    secretEnvForSession: sessionId => granted && sessionId === 'authorized' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {},
  })
  t.after(() => adapter.dispose())
  await collect(adapter.stream(options('authorized', [user('m1', 'show-shell-env')], { provider: 'local-codex-cli' })))
  await collect(adapter.stream(options('other', [user('m1', 'show-shell-env')], { provider: 'local-codex-cli' })))
  const authChild = adapter.live.get('authorized').engine.child
  const otherChild = adapter.live.get('other').engine.child

  granted = false
  await adapter.secretsChanged()
  assert.ok(authChild.exitCode !== null || authChild.signalCode !== null, 'revoked idle Codex process closed immediately')
  assert.equal(adapter.live.has('authorized'), false)
  assert.equal(adapter.live.get('other').engine.child, otherChild, 'unaffected Codex process stayed live')
  assert.equal(otherChild.exitCode, null)
})

test('codex app-server: failed thread start closes the bridge so the same session can retry', async (t) => {
  const codexArgs = ['--fail-start']
  const adapter = makeAdapter({ codexArgs })
  t.after(() => adapter.dispose())
  const request = options('s1', [user('m1', 'list-team-tools')], { provider: 'local-codex-cli' })
  const live = await adapter.liveFor(request, adapter.deps.presetFor('s1'))
  await live.engine.ensure()
  const child = live.engine.child

  await assert.rejects(collect(adapter.stream(request)), /thread start failed/)
  assert.equal(live.mcp.server.listening, false)
  assert.ok(child.exitCode !== null || child.signalCode !== null)
  assert.equal(adapter.live.has('s1'), false)

  codexArgs.length = 0
  const out = await collect(adapter.stream(request))
  assert.equal(out.text, 'message_bot')
  assert.equal(out.finish.kind, 'stop')
})

test('codex app-server: team tools load with a proxy that rejects loopback MCP (#2891)', async (t) => {
  const proxyRequests = []
  const proxy = createServer((request, response) => {
    proxyRequests.push(request.url)
    response.writeHead(502).end()
  })
  proxy.on('connect', (request, socket) => {
    proxyRequests.push(request.url)
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  t.after(() => { proxy.close(); proxy.closeAllConnections() })
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`
  const mcp = new LoopbackMcp(() => [{ name: 'delegate_work', description: 'Delegate work' }])
  await mcp.listen()
  t.after(() => mcp.close())
  const engine = new CodexEngine('local-codex-cli', {
    name: 'Codex CLI', command: process.execPath, args: [FIXTURES.codex, '--cache-mcp-tools'],
    env: { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, NO_PROXY: 'existing.example' },
  }, { findExecutable: path => path })
  t.after(() => engine.close())
  const thread = await engine.open('proxy-test', { cwd: process.cwd(), mcp })
  const { tools } = await engine.peer.request('mcpServerStatus/list', { threadId: thread.threadId })
  assert.deepEqual(tools, ['delegate_work'])
  assert.deepEqual(proxyRequests, [])
})

test('codex app-server: idle resume reconnects team tools without disturbing another conversation', async (t) => {
  const records = {}
  const adapter = makeAdapter({ records })
  t.after(() => adapter.dispose())
  const listTools = async (sessionId, ...ids) => (await collect(adapter.stream(options(
    sessionId, ids.map(id => user(id, 'list-team-tools')), { provider: 'local-codex-cli' },
  )))).text
  assert.equal(await listTools('a', 'm1'), 'message_bot')
  assert.equal(await listTools('b', 'm1'), 'message_bot')
  const a = adapter.live.get('a')
  const b = adapter.live.get('b')
  const threadId = records.a.cliSessionId
  const aProcess = a.engine.child
  const bProcess = b.engine.child

  await adapter.closeLive(a, { idle: true })
  assert.equal(a.mcp.server.listening, false)
  assert.equal(await listTools('a', 'm1', 'm2'), 'message_bot')
  assert.ok(aProcess.exitCode !== null || aProcess.signalCode !== null)
  assert.equal(records.a.cliSessionId, threadId)
  assert.equal(adapter.live.get('a').engineSession.resumed, true)
  assert.equal(await listTools('b', 'm1', 'm2'), 'message_bot')
  assert.equal(adapter.live.get('b').engine.child, bProcess)
})

// #2565: codex app-server opens 0 GET /mcp SSE streams and caches tools/list per
// loaded thread, so notifications/tools/list_changed over SSE reaches nobody.
// When the tool scope changes (e.g. create_group unlocks update_group), the next
// idle turn recycles the Codex app-server and cold-resumes the saved thread so
// Codex re-fetches tools/list without losing conversation continuity.
test('codex app-server: non-SSE client refreshes tools/list on next turn after create_group while preserving thread continuity (#2565)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-codex-2565-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const recordPath = join(dir, 'rpc.jsonl')
  const records = {}
  let hasGroup = false
  const makeTool = name => ({ name, description: name, parameters: { type: 'object', properties: {} } })
  const adapter = makeAdapter({
    records,
    codexArgs: ['--cache-mcp-tools', '--record', recordPath],
    toolsFor: () => (hasGroup ? [makeTool('create_group'), makeTool('update_group')] : [makeTool('create_group')]),
  })
  t.after(() => adapter.dispose())

  // Turn 1: starts with 0 groups (only create_group); calls create_group over MCP.
  const turn1Msgs = [user('m1', 'call-team-tool create_group')]
  const callStep = await collect(adapter.stream(options('s1', turn1Msgs, { provider: 'local-codex-cli' })))
  assert.equal(callStep.finish.kind, 'tool-calls')
  assert.equal(callStep.calls[0]?.name, 'create_group')
  const live1 = adapter.live.get('s1')
  const firstChild = live1.engine.child
  const threadId = records.s1.cliSessionId
  assert.ok(threadId, 'Turn 1 recorded a Codex threadId')
  assert.equal(live1.mcp.streams.size, 0, 'codex app-server opens 0 GET /mcp SSE streams')

  // Executing create_group unlocks update_group and notifies the adapter mid-turn.
  hasGroup = true
  adapter.notifyToolsChanged('s1')
  turn1Msgs.push(toolResult('m2', callStep.calls[0].id, 'Created group Demo Project'))
  const turn1Done = await collect(adapter.stream(options('s1', turn1Msgs, { provider: 'local-codex-cli' })))
  assert.equal(turn1Done.finish.kind, 'stop')
  assert.match(turn1Done.text, /called:create_group:Created group Demo Project/)
  assert.equal(adapter.live.get('s1').engine.child, firstChild, 'mid-turn scope change does not interrupt Turn 1')

  // Turn 2: fresh user turn recycles the idle non-SSE Codex process, cold-resumes the
  // exact saved threadId, and re-fetches tools/list so update_group is now visible.
  turn1Msgs.push(user('m3', 'cached-team-tools'))
  const turn2 = await collect(adapter.stream(options('s1', turn1Msgs, { provider: 'local-codex-cli' })))
  assert.equal(turn2.finish.kind, 'stop')
  assert.equal(turn2.text, 'create_group, update_group')
  assert.equal(records.s1.cliSessionId, threadId, 'Codex threadId preserved across tool refresh')
  const live2 = adapter.live.get('s1')
  assert.equal(live2.engineSession.resumed, true, 'Turn 2 resumed the existing Codex thread')
  assert.notEqual(live2.engine.child, firstChild, 'Turn 2 spawned a fresh Codex process to re-fetch MCP tools/list')
  assert.ok(firstChild.exitCode !== null || firstChild.signalCode !== null, 'stale Codex process exited cleanly')

  // Verify RPC trace: 1 thread/start, 1 thread/resume with the same threadId, and Turn 2 sent only delta.
  const calls = readFileSync(recordPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(calls.filter(c => c.method === 'thread/start').length, 1)
  const resumes = calls.filter(c => c.method === 'thread/resume')
  assert.equal(resumes.length, 1)
  assert.equal(resumes[0].params.threadId, threadId)
  const turnStarts = calls.filter(c => c.method === 'turn/start')
  assert.equal(turnStarts.length, 2)
  assert.equal(turnStarts[1].params.input.map(i => i.text).join('\n'), 'cached-team-tools')

  // Turn 3: with no further tool scope change, the same Codex process is reused without restart.
  const secondChild = live2.engine.child
  turn1Msgs.push(user('m4', 'cached-team-tools'))
  const turn3 = await collect(adapter.stream(options('s1', turn1Msgs, { provider: 'local-codex-cli' })))
  assert.equal(turn3.text, 'create_group, update_group')
  assert.equal(adapter.live.get('s1').engine.child, secondChild)
})

test('codex app-server: idle tool scope change without notifyToolsChanged still refreshes tools/list on next turn (#2565)', async (t) => {
  const records = {}
  let tools = [{ name: 'message_bot', description: 'msg', parameters: { type: 'object', properties: {} } }]
  const adapter = makeAdapter({
    records,
    codexArgs: ['--cache-mcp-tools'],
    toolsFor: () => tools,
  })
  t.after(() => adapter.dispose())

  const t1 = await collect(adapter.stream(options('s1', [user('m1', 'cached-team-tools')], { provider: 'local-codex-cli' })))
  assert.equal(t1.text, 'message_bot')
  const threadId = records.s1.cliSessionId

  // Scope changes between turns (e.g. plugin/pack attached) without calling notifyToolsChanged().
  tools = [
    { name: 'message_bot', description: 'msg', parameters: { type: 'object', properties: {} } },
    { name: 'update_group', description: 'upd', parameters: { type: 'object', properties: {} } },
  ]
  const t2 = await collect(adapter.stream(options('s1', [user('m1', 'cached-team-tools'), user('m2', 'cached-team-tools')], { provider: 'local-codex-cli' })))
  assert.equal(t2.text, 'message_bot, update_group')
  assert.equal(records.s1.cliSessionId, threadId)
  assert.equal(adapter.live.get('s1').engineSession.resumed, true)
})

test('codex app-server: active GET /mcp SSE listener receives list_changed without recycling the process (#2565)', async (t) => {
  const records = {}
  let tools = [{ name: 'create_group', description: 'create', parameters: { type: 'object', properties: {} } }]
  const adapter = makeAdapter({
    records,
    codexArgs: ['--cache-mcp-tools'],
    toolsFor: () => tools,
  })
  t.after(() => adapter.dispose())

  const t1 = await collect(adapter.stream(options('s1', [user('m1', 'cached-team-tools')], { provider: 'local-codex-cli' })))
  assert.equal(t1.text, 'create_group')
  const live = adapter.live.get('s1')
  const firstChild = live.engine.child

  // Simulate an MCP client that DOES keep an open GET /mcp SSE stream.
  const sseAbort = new AbortController()
  t.after(() => sseAbort.abort())
  const sseResponse = await fetch(live.mcp.url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${live.mcp.token}`, Accept: 'text/event-stream' },
    signal: sseAbort.signal,
  })
  assert.equal(sseResponse.status, 200)
  const reader = sseResponse.body.getReader()
  const decoder = new TextDecoder()
  assert.equal(live.mcp.streams.size, 1)

  tools = [
    { name: 'create_group', description: 'create', parameters: { type: 'object', properties: {} } },
    { name: 'update_group', description: 'update', parameters: { type: 'object', properties: {} } },
  ]
  adapter.notifyToolsChanged('s1')
  const chunk = await reader.read()
  assert.match(decoder.decode(chunk.value), /notifications\/tools\/list_changed/)

  // Because SSE delivered the notification, Turn 2 does NOT recycle the Codex process.
  await collect(adapter.stream(options('s1', [user('m1', 'cached-team-tools'), user('m2', 'cached-team-tools')], { provider: 'local-codex-cli' })))
  assert.equal(adapter.live.get('s1').engine.child, firstChild)
  sseAbort.abort()
  await reader.cancel().catch(() => {})
})

test('codex app-server: SSE disconnect before tools/list still recycles on next non-SSE turn, while fetched tools/list does not (#2565)', async (t) => {
  const records = {}
  const makeTool = name => ({ name, description: name, parameters: { type: 'object', properties: {} } })
  let tools = [makeTool('create_group')]
  const adapter = makeAdapter({
    records,
    codexArgs: ['--cache-mcp-tools'],
    toolsFor: () => tools,
  })
  t.after(() => adapter.dispose())

  const t1 = await collect(adapter.stream(options('s1', [user('m1', 'cached-team-tools')], { provider: 'local-codex-cli' })))
  assert.equal(t1.text, 'create_group')
  const live1 = adapter.live.get('s1')
  const firstChild = live1.engine.child
  const threadId = records.s1.cliSessionId

  // Open an SSE stream, push notifications/tools/list_changed, then disconnect BEFORE
  // the client calls tools/list. servedToolSig must stay stale so the next non-SSE turn recycles.
  const sse1Abort = new AbortController()
  t.after(() => sse1Abort.abort())
  const sse1Res = await fetch(live1.mcp.url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${live1.mcp.token}`, Accept: 'text/event-stream' },
    signal: sse1Abort.signal,
  })
  const reader1 = sse1Res.body.getReader()
  const decoder = new TextDecoder()
  assert.equal(live1.mcp.streams.size, 1)

  tools = [makeTool('create_group'), makeTool('update_group')]
  adapter.notifyToolsChanged('s1')
  const chunk1 = await reader1.read()
  assert.match(decoder.decode(chunk1.value), /notifications\/tools\/list_changed/)

  sse1Abort.abort()
  await reader1.cancel().catch(() => {})
  for (let i = 0; live1.mcp.streams.size > 0 && i < 100; i += 1) await delay(10)
  assert.equal(live1.mcp.streams.size, 0)

  const t2 = await collect(adapter.stream(options('s1', [user('m1', 'cached-team-tools'), user('m2', 'cached-team-tools')], { provider: 'local-codex-cli' })))
  assert.equal(t2.text, 'create_group, update_group')
  assert.equal(records.s1.cliSessionId, threadId)
  const live2 = adapter.live.get('s1')
  const secondChild = live2.engine.child
  assert.notEqual(secondChild, firstChild, 'dropping SSE before tools/list must still trigger recycle on next non-SSE turn')

  // Now open SSE, notify, actually fetch tools/list, then close SSE: the next turn
  // sees servedToolSig === currentSig and must NOT spuriously recycle.
  const sse2Abort = new AbortController()
  t.after(() => sse2Abort.abort())
  const sse2Res = await fetch(live2.mcp.url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${live2.mcp.token}`, Accept: 'text/event-stream' },
    signal: sse2Abort.signal,
  })
  const reader2 = sse2Res.body.getReader()
  assert.equal(live2.mcp.streams.size, 1)

  tools = [makeTool('create_group'), makeTool('update_group'), makeTool('delete_group')]
  adapter.notifyToolsChanged('s1')
  const chunk2 = await reader2.read()
  assert.match(decoder.decode(chunk2.value), /notifications\/tools\/list_changed/)

  const listRes = await fetch(live2.mcp.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${live2.mcp.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }),
  }).then(r => r.json())
  assert.deepEqual(listRes.result.tools.map(tool => tool.name), ['create_group', 'update_group', 'delete_group'])

  sse2Abort.abort()
  await reader2.cancel().catch(() => {})
  for (let i = 0; live2.mcp.streams.size > 0 && i < 100; i += 1) await delay(10)
  assert.equal(live2.mcp.streams.size, 0)

  await collect(adapter.stream(options('s1', [user('m1', 'cached-team-tools'), user('m2', 'cached-team-tools'), user('m3', 'cached-team-tools')], { provider: 'local-codex-cli' })))
  assert.equal(adapter.live.get('s1').engine.child, secondChild, 'once tools/list ran, closing SSE must not spuriously recycle')
})

test('codex app-server: permission downgrade during mid-recycle closeLive spawns replacement with tightened read-only policy (#2565)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-codex-perm-race-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const recordPath = join(dir, 'rpc.jsonl')
  const records = {}
  const makeTool = name => ({ name, description: name, parameters: { type: 'object', properties: {} } })
  let preset = 'danger-full-access'
  let tools = [makeTool('create_group')]
  const adapter = makeAdapter({
    records,
    preset: () => preset,
    codexArgs: ['--cache-mcp-tools', '--record', recordPath],
    toolsFor: () => tools,
  })
  t.after(() => adapter.dispose())

  // Turn 1: open idle Codex bridge under danger-full-access.
  const t1 = await collect(adapter.stream(options('s1', [user('m1', 'cached-team-tools')], { provider: 'local-codex-cli' })))
  assert.equal(t1.text, 'create_group')
  const live1 = adapter.live.get('s1')
  const firstChild = live1.engine.child
  const threadId = records.s1.cliSessionId

  // Pause live1.engine.close() so closeLive(live1) deletes live1 from adapter.live
  // and suspends mid-recycle.
  const origClose = live1.engine.close.bind(live1.engine)
  const closeEntered = Promise.withResolvers()
  const releaseClose = Promise.withResolvers()
  live1.engine.close = async (...args) => {
    closeEntered.resolve()
    await releaseClose.promise
    return origClose(...args)
  }

  // Trigger an idle tool-refresh recycle on Turn 2 while preset is still danger-full-access.
  tools = [makeTool('create_group'), makeTool('update_group')]
  const turn2Pending = collect(adapter.stream(options('s1', [user('m1', 'cached-team-tools'), user('m2', 'cached-team-tools')], { provider: 'local-codex-cli' })))

  await closeEntered.promise
  assert.equal(adapter.live.has('s1'), false, 'old live bridge is already removed from adapter.live mid-recycle')

  // Tighten permissions mid-recycle and invoke closeSession as the host permission handler does.
  preset = 'read-only'
  const closeSessionPending = adapter.closeSession('s1', 'the permission mode changed')

  releaseClose.resolve()
  const [, t2] = await Promise.all([closeSessionPending, turn2Pending])
  assert.equal(t2.finish?.kind, 'stop')
  assert.equal(t2.text, 'create_group, update_group')
  assert.equal(records.s1.cliSessionId, threadId)

  const live2 = adapter.live.get('s1')
  assert.notEqual(live2.engine.child, firstChild)
  assert.equal(live2.preset, 'read-only')

  const calls = readFileSync(recordPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const starts = calls.filter(c => c.method === 'thread/start')
  const resumes = calls.filter(c => c.method === 'thread/resume')
  assert.equal(starts.length, 1)
  assert.equal(starts[0].params.sandbox, 'danger-full-access')
  assert.equal(starts[0].params.approvalPolicy, 'never')
  assert.equal(resumes.length, 1)
  assert.equal(resumes[0].params.threadId, threadId)
  assert.equal(resumes[0].params.sandbox, 'read-only', 'replacement Codex process must launch with tightened read-only sandbox, never stale danger-full-access')
  assert.equal(resumes[0].params.approvalPolicy, 'on-request', 'replacement Codex process must launch with on-request approvalPolicy, never stale never')
})

test('codex app-server: permission downgrade during maintain()/openFor() reopens with tightened policy before turn/start (#2565)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-codex-maint-perm-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const recordPath = join(dir, 'rpc.jsonl')
  const records = {}
  let preset = 'danger-full-access'
  const adapter = makeAdapter({
    records,
    preset: () => preset,
    codexArgs: ['--record', recordPath],
  })
  t.after(() => adapter.dispose())

  // Establish a saved Codex thread under danger-full-access, then close it so
  // maintain() / note() must open a fresh bridge through openFor().
  await collect(adapter.stream(options('s1', [user('m1', 'hello')], { provider: 'local-codex-cli' })))
  const threadId = records.s1.cliSessionId
  assert.ok(threadId)
  await adapter.closeSession('s1')
  assert.equal(adapter.live.size, 0)

  const openPresets = []
  const origSpawnEngine = adapter.deps.spawnEngine
  let downgradeOnFirstOpen = true
  adapter.deps.spawnEngine = (...args) => {
    const engine = origSpawnEngine(...args)
    const origOpen = engine.open.bind(engine)
    engine.open = async (sessionId, openArgs) => {
      openPresets.push(openArgs.preset)
      const session = await origOpen(sessionId, openArgs)
      if (downgradeOnFirstOpen) {
        downgradeOnFirstOpen = false
        // Simulate a permission downgrade landing while openFor() awaits engine.open(),
        // before closeSession() reaches this maintenance bridge.
        preset = 'read-only'
      }
      return session
    }
    return engine
  }

  const reply = await adapter.note('s1', 'Write a handoff note', AbortSignal.timeout(10_000))
  assert.match(reply, /Write a handoff note/)
  assert.deepEqual(openPresets, ['danger-full-access', 'read-only'])
  assert.equal(adapter.live.size, 0)

  const calls = readFileSync(recordPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const resumes = calls.filter(c => c.method === 'thread/resume')
  assert.equal(resumes.length, 2, 'stale open must be discarded and reopened with tightened policy')
  assert.equal(resumes[0].params.threadId, threadId)
  assert.equal(resumes[0].params.sandbox, 'danger-full-access')
  assert.equal(resumes[0].params.approvalPolicy, 'never')
  assert.equal(resumes[1].params.threadId, threadId)
  assert.equal(resumes[1].params.sandbox, 'read-only')
  assert.equal(resumes[1].params.approvalPolicy, 'on-request')

  const lastResumeIndex = calls.findLastIndex(c => c.method === 'thread/resume')
  const lastTurnIndex = calls.findLastIndex(c => c.method === 'turn/start')
  assert.ok(lastTurnIndex > lastResumeIndex, 'maintain() must only send turn/start after reopening under read-only')
  assert.equal(calls.filter(c => c.method === 'turn/start').length, 2, 'no turn/start may run on the discarded danger-full-access open')

  // If closeSession() marks live dead while openFor() is awaiting engine.open(),
  // maintain() must abort cleanly without dispatching turn/start.
  preset = 'danger-full-access'
  adapter.deps.spawnEngine = (...args) => {
    const engine = origSpawnEngine(...args)
    const origOpen = engine.open.bind(engine)
    engine.open = async (sessionId, openArgs) => {
      const session = await origOpen(sessionId, openArgs)
      preset = 'read-only'
      await adapter.closeSession(sessionId, 'the permission mode changed')
      return session
    }
    return engine
  }

  await assert.rejects(
    () => adapter.note('s1', 'Should not run', AbortSignal.timeout(10_000)),
    err => err.code === 'LOCAL_AGENT_EXIT',
  )
  assert.equal(adapter.live.size, 0)
  const afterAbortCalls = readFileSync(recordPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(afterAbortCalls.filter(c => c.method === 'turn/start').length, 2, 'aborted maintenance open must not issue turn/start')
})

// #1144: Codex 0.166 reads ThreadStartParams at the top level and the MCP servers from
// `config`; keys it does not know are dropped silently. With the old snake_case shape
// the team tools never registered and the permission preset never applied.
test('codex app-server: thread start and resume send the fields Codex reads', async () => {
  for (const [preset, sandbox, approvalPolicy] of [
    ['read-only', 'read-only', 'on-request'],
    ['workspace-write', 'workspace-write', 'on-request'],
    ['danger-full-access', 'danger-full-access', 'never'],
  ]) {
    const record = join(mkdtempSync(join(tmpdir(), 'dsb-codex-params-')), 'params.jsonl')
    const records = {}
    const messages = [system('sys', 'You are Kai, a coder.'), user('m1', 'hello')]
    // A Session's folder is stable; the helper's default makes a new one on every call.
    const cwd = mkdtempSync(join(tmpdir(), 'dsb-codex-cwd-'))
    const first = makeAdapter({ preset, records, codexArgs: ['--record', record], cwdFor: async () => cwd })
    try {
      await collect(first.stream(options('s1', messages, { provider: 'local-codex-cli', model: 'gpt-5.1-codex' })))
    } finally {
      await first.dispose()
    }
    // A new host resumes the thread the first one saved.
    const second = makeAdapter({ preset, records, codexArgs: ['--record', record], cwdFor: async () => cwd })
    try {
      await collect(second.stream(options('s1', [...messages, user('m2', 'again')], { provider: 'local-codex-cli', model: 'gpt-5.1-codex' })))
    } finally {
      await second.dispose()
    }
    const calls = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const start = calls.find(call => call.method === 'thread/start')?.params
    const resume = calls.find(call => call.method === 'thread/resume')?.params
    assert.ok(start !== undefined, `${preset}: a thread starts`)
    assert.ok(resume !== undefined, `${preset}: the saved thread resumes`)
    // The team instructions travel on the new thread; a resumed one keeps its own.
    // Codex reads them through its native channel: they pass through verbatim, with
    // no bridge rules — those belong to the ACP prompt assembly, not a channel that
    // duplicates what the replay/delta prompts already carry.
    assert.ok(start.developerInstructions.startsWith('You are Kai, a coder.'), `${preset} start: team instructions first`)
    assert.equal(start.developerInstructions, 'You are Kai, a coder.', `${preset} start: the native channel carries the team's words verbatim`)
    assert.doesNotMatch(start.developerInstructions, /## Working inside DS Bot/, `${preset} start: no bridge rules on the native channel`)
    assert.doesNotMatch(start.developerInstructions, /schedule_create/, `${preset} start: no scheduler bridge on the native channel`)
    assert.equal(resume.developerInstructions, undefined, `${preset} resume: keeps the instructions it started with`)
    assert.equal(resume.threadId, records.s1.cliSessionId, `${preset} resume: resumes the saved thread`)
    assert.equal('threadId' in start, false, `${preset} start: no thread id`)
    for (const [phase, params] of [['start', start], ['resume', resume]]) {
      assert.equal(params.sandbox, sandbox, `${preset} ${phase}: sandbox`)
      assert.equal(params.approvalPolicy, approvalPolicy, `${preset} ${phase}: approvalPolicy`)
      assert.equal(params.cwd, records.s1.cwd, `${preset} ${phase}: cwd`)
      assert.equal(params.model, 'gpt-5.1-codex', `${preset} ${phase}: model`)
      const server = params.config?.mcp_servers?.dsbot
      assert.equal(server?.command, process.execPath, `${preset} ${phase}: MCP command`)
      assert.match(server?.env?.DSBOT_MCP_URL ?? '', /^http:\/\/127\.0\.0\.1:\d+\//, `${preset} ${phase}: MCP url`)
      assert.match(server?.env?.DSBOT_MCP_TOKEN ?? '', /^\S+$/, `${preset} ${phase}: MCP auth`)
      for (const wrong of ['sandbox_mode', 'approval_policy', 'developer_instructions', 'mcp_servers']) {
        assert.equal(wrong in params, false, `${preset} ${phase}: ${wrong} must not be sent`)
      }
    }
  }
})

// Codex 0.166 takes camelCase fields on thread/start and drops any other one
// without a word: the Bot's permission preset, the team instructions and DS
// Bot's tool server must arrive in the fields it reads.
test('codex: a thread opens with the permission preset, instructions and tool server it reads', async (t) => {
  const adapter = makeAdapter({ preset: 'read-only' })
  t.after(() => adapter.dispose())
  const out = await collect(adapter.stream(options('s1', [system('p1', 'Team rule: be brief.'), user('m1', 'show-thread')], { provider: 'local-codex-cli' })))
  const params = JSON.parse(out.text)
  assert.equal(params.sandbox, 'read-only')
  assert.equal(params.approvalPolicy, 'on-request')
  assert.match(params.developerInstructions, /be brief/)
  const server = params.config.mcp_servers.dsbot
  assert.equal(server.command, process.execPath)
  assert.match(server.env.DSBOT_MCP_URL, /^http:\/\/127\.0\.0\.1:/)
  assert.match(server.env.DSBOT_MCP_TOKEN, /^\S+$/)
})

// The level goes on the request that starts the turn, so a Bot's choice travels
// with every turn and a Bot without one keeps the CLI's own default.
test('codex: the chosen thinking level reaches the turn', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const chosen = await collect(adapter.stream(options('s1', [user('m1', 'fix it')], { provider: 'local-codex-cli', reasoningEffort: 'high' })))
  assert.match(chosen.text, /effort=high/)
  const none = await collect(adapter.stream(options('s2', [user('m1', 'fix it')], { provider: 'local-codex-cli' })))
  assert.match(none.text, /effort=none/)
})

// What the model catalog shows for a codex ref is what model/list advertises.
test('the catalog carries the thinking levels a codex model serves', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  // The menu lists a CLI's models once it has been asked for them.
  await adapter.probeModels('local-codex-cli')
  const rt = {
    ctx: {
      llm: {
        listProviders: () => [{ id: 'local-codex-cli' }],
        listModels: async () => adapter.listModels('local-codex-cli'),
        resolveModelInfo: (provider, model) => adapter.resolveModel(provider, model),
      },
    },
    state: { bots: { b1: { model: 'local-codex-cli/gpt-5.1-codex' } } },
  }
  modelsInstall(rt)
  const entry = (await rt.catalog()).find(candidate => candidate.ref === 'local-codex-cli/gpt-5.1-codex')
  assert.deepEqual(entry.reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high'])
  // The CLI's own default is not advertised: a Bot without a level keeps the
  // one the user set in their Codex config.
  assert.equal(entry.reasoning.defaultEffort, undefined)
})

// An engine that advertises no level keeps today's behaviour: none, no error.
test('an engine without levels reports none', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  assert.equal((await adapter.resolveModel('local-claude-code', 'default')).reasoning, undefined)
  assert.equal((await adapter.resolveModel('local-acp-fake', 'default')).reasoning, undefined)
})

// Codex 0.153+ asks before every MCP tool call under on-request (#1089).
test('codex app-server: approves tool calls on DS Bot\'s own MCP server, refuses others', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const answer = async (sessionId, text) => JSON.parse((await collect(adapter.stream(options(sessionId, [user('m1', text)], { provider: 'local-codex-cli' })))).text)
  assert.deepEqual(await answer('s1', 'elicit dsbot mcp_tool_call'), { action: 'accept', content: null, _meta: null })
  assert.deepEqual(await answer('s2', 'elicit github mcp_tool_call'), { error: -32601 })
  assert.deepEqual(await answer('s3', 'elicit dsbot form'), { error: -32601 })
})

test('claude stream-json: thinking, activity line, usage', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const out = await collect(adapter.stream(options('s1', [user('m1', 'fix it')], { provider: 'local-claude-code' })))
  assert.match(out.text, /fix it/)
  assert.match(out.thinking, /thought about/)
  assert.match(out.thinking, /▸ Read/)
  assert.ok(out.usage.inputTokens === 10)
})

for (const hasResult of [false, true]) {
  test(`claude watchdog: silence ${hasResult ? 'after a tool result uses the idle timeout' : 'with a pending tool uses the tool timeout'}`, async (t) => {
    const idleCloseMs = 500
    const activeToolCloseMs = 3_000
    const clock = makeFakeClock()
    const adapter = makeAdapter({ idleCloseMs, activeToolCloseMs, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout })
    t.after(() => adapter.dispose())
    const text = hasResult ? 'stall-claude-tool after-result' : 'stall-claude-tool'
    const { flag, outcome } = watchStall(adapter.stream(options('s1', [user('m1', text)], { provider: 'local-claude-code' })))
    // The fixture writes the tool_use and (for after-result) the tool_result
    // with separate writes that IPC may deliver in one chunk or two; under CPU
    // load they split. toolRunning flips synchronously inside the engine's own
    // onLine — never inside a pump microtask — so once it reads false the
    // tool_result has been processed no matter how the pipe chunked the lines,
    // and the {type:'idle'} it emitted is already queued for the pump.
    const resultProcessed = () => {
      if (!flag.toolStarted) return false
      if (!hasResult) return true
      const live = adapter.live.get('s1')
      return live !== undefined && live.engine.toolRunning(live.engineSession) === false
    }
    for (let attempt = 0; !resultProcessed() && attempt < 1_500; attempt++) await delay(10)
    assert.equal(flag.toolStarted, true, 'Claude reported the tool before stalling')
    assert.equal(resultProcessed(), true, 'the tool result reached the engine before the clock steps')
    await flushPump()
    const deadline = hasResult ? idleCloseMs : activeToolCloseMs
    clock.advance(deadline - 1)
    assert.equal(adapter.live.has('s1'), true, 'silence just short of the deadline must not close the turn')
    clock.advance(1)
    const outcomeError = (await outcome).error
    assert.equal(outcomeError?.code, 'LOCAL_AGENT_EXIT')
    assert.match(outcomeError?.message ?? '', /stalled/)
    assert.equal(clock.now(), deadline, 'the watchdog closed the turn at its deadline')
  })
}

test('claude watchdog: a tool result during grace restores the idle timeout', async (t) => {
  const idleCloseMs = 500
  const activeToolCloseMs = 3_000
  const clock = makeFakeClock()
  const adapter = makeAdapter({ idleCloseMs, activeToolCloseMs, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout })
  t.after(() => adapter.dispose())
  const { flag, outcome } = watchStall(adapter.stream(options('s1', [user('m1', 'stall-claude-tool')], { provider: 'local-claude-code' })))
  for (let attempt = 0; !flag.toolStarted && attempt < 1_500; attempt++) await delay(10)
  assert.equal(flag.toolStarted, true, 'Claude reported the tool before stalling')
  // A tool result arrives just as the first idle window lapses: the turn must
  // neither close at the window nor inherit the remaining tool timeout — it
  // closes exactly idleCloseMs after the result.
  clock.advance(idleCloseMs)
  assert.equal(adapter.live.has('s1'), true, 'a turn mid-grace must survive the first idle window')
  const at = clock.now()
  adapter.live.get('s1').engineSession.onLine(JSON.stringify({
    type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'done' }] },
  }))
  await flushPump()
  clock.advance(idleCloseMs - 1)
  assert.equal(adapter.live.has('s1'), true, 'silence short of idleCloseMs after the tool result must not close the turn')
  clock.advance(1)
  const outcomeError = (await outcome).error
  assert.equal(outcomeError?.code, 'LOCAL_AGENT_EXIT')
  assert.match(outcomeError?.message ?? '', /stalled/)
  assert.equal(clock.now() - at, idleCloseMs, 'the watchdog closed idleCloseMs after the tool result')
})

// The grace branch itself: the tool result is already processed when the
// watchdog fires, but its {type:'idle'} event has not been pumped yet. The
// watchdog must extend one idle window rather than kill the turn as stalled,
// then the pumped idle resets it — so the close lands idleCloseMs after that
// fire, never at the fire itself.
test('claude watchdog: the engine still finishing a tool result at the idle deadline extends one idle window', async (t) => {
  const idleCloseMs = 500
  const activeToolCloseMs = 3_000
  const clock = makeFakeClock()
  const adapter = makeAdapter({ idleCloseMs, activeToolCloseMs, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout })
  t.after(() => adapter.dispose())
  const { flag, outcome } = watchStall(adapter.stream(options('s1', [user('m1', 'stall-claude-tool')], { provider: 'local-claude-code' })))
  for (let attempt = 0; !flag.toolStarted && attempt < 1_500; attempt++) await delay(10)
  assert.equal(flag.toolStarted, true, 'Claude reported the tool before stalling')
  // Two idle windows lapse with the tool still open, so the watchdog is deep
  // into the tool timeout and remembers a tool was running.
  clock.advance(idleCloseMs * 2)
  adapter.live.get('s1').engineSession.onLine(JSON.stringify({
    type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'done' }] },
  }))
  // No await between the injection and the next fire: the pump cannot deliver
  // the tool result's idle event first, so the fire sees a finished tool whose
  // result it has not heard of and re-arms one idle window instead of
  // stalling the turn.
  clock.advance(idleCloseMs)
  assert.equal(adapter.live.has('s1'), true, 'the grace fire must not close the turn')
  await flushPump()
  const rearmedAt = clock.now()
  clock.advance(idleCloseMs - 1)
  assert.equal(adapter.live.has('s1'), true, 'silence short of the extended window must not close the turn')
  clock.advance(1)
  const outcomeError = (await outcome).error
  assert.equal(outcomeError?.code, 'LOCAL_AGENT_EXIT')
  assert.match(outcomeError?.message ?? '', /stalled/)
  assert.equal(clock.now() - rearmedAt, idleCloseMs, 'the extended idle window ran its full length after the grace fire')
})

test('a write to a CLI that has exited does not throw out of DS Bot', async () => {
  const unheard = []
  const hear = error => unheard.push(error)
  process.on('uncaughtException', hear)
  try {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: ['pipe', 'pipe', 'inherit'] })
    const peer = new JsonRpcPeer(line => child.stdin.write(`${JSON.stringify(line)}\n`))
    wireProcess(child, peer)
    // A cancel that goes out as the process is let go of, as closing a Session does.
    child.kill('SIGTERM')
    for (let i = 0; i < 20; i += 1) peer.notify('session/cancel', { sessionId: 'x'.repeat(65536) })
    await new Promise(resolve => child.on('exit', resolve))
    const claude = new ClaudeEngine('local-claude-code', { name: 'Claude Code', command: process.execPath, args: [FIXTURES.claude] }, { findExecutable: path => path })
    const session = await claude.open('s1', { cwd: tmpdir() })
    const cli = session.child
    cli.kill('SIGTERM')
    for (let i = 0; i < 20; i += 1) session.write({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'x'.repeat(65536) }] } })
    await new Promise(resolve => cli.on('exit', resolve))
    await new Promise(resolve => setTimeout(resolve, 200))
  } finally {
    process.off('uncaughtException', hear)
  }
  assert.deepEqual(unheard.map(error => error.code), [])
})

// A CLI that exists but cannot run (a broken install, a missing interpreter)
// fails spawn with 'error', not 'exit'; unheard it took the whole host down.
test('a CLI that cannot start fails its probe as a typed error, not the host', async () => {
  const broken = join(mkdtempSync(join(tmpdir(), 'dsb-broken-')), 'broken-cli')
  writeFileSync(broken, '#!/missing/interpreter/never\nexit 1\n', { mode: 0o755 })
  const unheard = []
  const hear = error => unheard.push(error)
  process.on('uncaughtException', hear)
  try {
    for (const Engine of [AcpEngine, CodexEngine]) {
      const engine = new Engine('local-broken', { name: 'Broken CLI', command: broken, args: [] }, { findExecutable: () => broken })
      await assert.rejects(() => engine.ensure(), error => error.code === 'LOCAL_AGENT_EXIT' && /could not start/.test(error.message))
      // The failed process is let go of: the next ensure() tries a fresh one.
      assert.equal(engine.peer, undefined)
      assert.equal(engine.child, undefined)
    }
  } finally {
    process.off('uncaughtException', hear)
  }
  assert.deepEqual(unheard, [])
})

test('claude: another model restarts only that conversation\'s process, with its new tool server', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const claude = (id, messages, extra = {}) => adapter.stream(options(id, messages, { provider: 'local-claude-code', ...extra }))
  await collect(claude('s1', [user('m1', 'one')]))
  await collect(claude('s2', [user('m1', 'two')]))
  const engine = adapter.engines.get('local-claude-code')
  const [first, other] = [engine.sessions.get('s1').child, engine.sessions.get('s2').child]
  const out = await collect(claude('s1', [user('m1', 'one'), user('m2', 'again')], { model: 'sonnet' }))
  assert.match(out.text, /again/)
  const args = engine.sessions.get('s1').child.spawnargs
  assert.notEqual(engine.sessions.get('s1').child, first)
  assert.equal(args[args.indexOf('--model') + 1], 'sonnet')
  assert.match(args[args.indexOf('--mcp-config') + 1], new RegExp(adapter.live.get('s1').mcp.url))
  assert.equal(engine.sessions.get('s2').child, other)
  assert.equal(other.killed, false)
})

// Claude Code 2.1.302 sends `system/init` only once the first message arrives,
// so waiting for it before the first prompt would deadlock every turn.
test('claude: a CLI that sends init only after the first prompt still starts', async (t) => {
  const engine = new ClaudeEngine('local-claude-code', { name: 'Claude Code', kind: 'claude', command: process.execPath, args: [FIXTURE('fake-claude-lazy-init.mjs')] }, { findExecutable: path => path })
  t.after(() => engine.close())
  const session = await Promise.race([
    engine.open('s-lazy', { cwd: mkdtempSync(join(tmpdir(), 'dsb-cwd-')), mode: 'acceptEdits' }),
    new Promise((_, reject) => { setTimeout(() => reject(new Error('start() waited for system/init')), 10_000).unref() }),
  ])
  await session.prompt([{ type: 'text', text: 'hello' }])
  const seen = []
  for (;;) {
    const event = await session.next()
    seen.push(event.type)
    if (event.type === 'done') break
  }
  assert.deepEqual(seen, ['text', 'done'])
  assert.match(session.cliSessionId, /^claude-/)
})

// The id arrives with init, after the adapter has already saved its record: the
// saved record is what a restarted host resumes from.
test('claude: the session id from init is saved and the next host resumes it', async (t) => {
  const records = {}
  const lazy = FIXTURE('fake-claude-lazy-init.mjs')
  const first = makeAdapter({ records, claude: lazy })
  t.after(() => first.dispose())
  const out = await collect(first.stream(options('s1', [user('m1', 'hello')], { provider: 'local-claude-code' })))
  assert.match(out.text, /hello/)
  assert.match(records.s1.cliSessionId, /^claude-/)
  // A new adapter is a host restart: the saved record is all it has.
  const second = makeAdapter({ records, claude: lazy })
  t.after(() => second.dispose())
  const resumed = await collect(second.stream(options('s1', [user('m2', 'again')], { provider: 'local-claude-code' })))
  assert.match(resumed.text, new RegExp(`resume=${records.s1.cliSessionId}`))
})

// A write to a CLI that dies while it starts fails asynchronously on stdin; an
// unhandled stream error takes the whole host down instead of failing one turn.
test('claude: a prompt written as the CLI dies becomes a typed error', async (t) => {
  const engine = new ClaudeEngine('local-claude-code', { name: 'Claude Code', kind: 'claude', command: process.execPath, args: [FIXTURE('fake-claude-dead.mjs')] }, { findExecutable: path => path })
  t.after(() => engine.close())
  const session = await engine.open('s-dead', { cwd: mkdtempSync(join(tmpdir(), 'dsb-cwd-')), mode: 'acceptEdits' })
  // Larger than the pipe buffer and written while the CLI is still starting, so
  // the write is pending when the process goes away.
  await session.prompt([{ type: 'text', text: 'x'.repeat(200_000) }])
  const failure = await Promise.race([
    (async () => {
      for (;;) {
        const event = await session.next()
        if (event.type === 'error' && /stopped reading input/.test(event.error.message)) return event
      }
    })(),
    new Promise((_, reject) => { setTimeout(() => reject(new Error('the stdin failure never reached the queue')), 10_000).unref() }),
  ])
  assert.equal(failure.error.code, 'LOCAL_AGENT_EXIT')
})

// A resume that dies before init must not erase the id the record already has:
// the next host would have nothing to resume and would send only the delta.
test('claude: a failed resume keeps the saved session id', async (t) => {
  const runs = join(mkdtempSync(join(tmpdir(), 'dsb-claude-')), 'runs')
  const records = {}
  const claude = FIXTURE('fake-claude-flaky.mjs')
  const host = () => {
    const adapter = makeAdapter({ records, claude, claudeArgs: [runs, '2'] })
    t.after(() => adapter.dispose())
    return adapter
  }
  const first = await collect(host().stream(options('s1', [user('m1', 'hello')], { provider: 'local-claude-code' })))
  assert.match(first.text, /hello/)
  const saved = records.s1.cliSessionId
  assert.match(saved, /^claude-/)
  // The second host resumes, and this CLI run dies before `system/init`.
  await assert.rejects(collect(host().stream(options('s1', [user('m2', 'again')], { provider: 'local-claude-code' }))), error => error.code === 'LOCAL_AGENT_EXIT')
  assert.equal(records.s1.cliSessionId, saved)
  // The third host still resumes the conversation the first one started.
  const third = await collect(host().stream(options('s1', [user('m3', 'third')], { provider: 'local-claude-code' })))
  assert.match(third.text, new RegExp(`resume=${saved}`))
})

// Claude Code deletes old conversations. Resuming one that is gone fails at
// once; the turn must start a new conversation with the history, not fail on
// the same id every time.
test('claude: a saved conversation the CLI no longer has starts over with the history', async (t) => {
  const runs = join(mkdtempSync(join(tmpdir(), 'dsb-claude-')), 'runs')
  const records = { s1: { route: 'local-claude-code', cliSessionId: 'claude-gone', cwd: tmpdir(), handedId: 'm1' } }
  const adapter = makeAdapter({ records, claude: FIXTURE('fake-claude-flaky.mjs'), claudeArgs: [runs, '', 'claude-gone'] })
  t.after(() => adapter.dispose())
  const history = [user('m1', 'fix the login'), user('m2', 'and the logout')]
  const out = await collect(adapter.stream(options('s1', history, { provider: 'local-claude-code', signal: AbortSignal.timeout(15_000) })))
  assert.equal(out.finish.kind, 'stop')
  assert.match(out.text, /resume=none/)
  assert.equal(readFileSync(runs, 'utf8'), '2')
  const prompts = readFileSync(`${runs}.prompts`, 'utf8')
  assert.match(prompts, /fix the login/, 'the new conversation gets the history')
  assert.match(prompts, /and the logout/)
  for (let i = 0; i < 40 && records.s1.cliSessionId === 'claude-gone'; i += 1) await new Promise(resolve => setTimeout(resolve, 25))
  assert.match(records.s1.cliSessionId, /^claude-(?!gone)/)
})

// A CLI that exits before init for another reason keeps its id (above); only a
// conversation the CLI reports missing is dropped.
test('claude: print mode asks DS Bot for permission and lets team tools through', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  await collect(adapter.stream(options('s1', [user('m1', 'hello')], { provider: 'local-claude-code' })))
  const args = adapter.engines.get('local-claude-code').sessions.get('s1').child.spawnargs
  assert.equal(args[args.indexOf('--permission-prompt-tool') + 1], 'stdio')
  assert.equal(args[args.indexOf('--allowedTools') + 1], 'mcp__dsbot')
})

// A CLI that exits before init leaves a dead bridge: the retry must start a
// new process instead of writing into the one that is gone.
test('claude: a retry after a pre-init exit starts a new CLI', async (t) => {
  const runs = join(mkdtempSync(join(tmpdir(), 'dsb-claude-')), 'runs')
  const adapter = makeAdapter({ claude: FIXTURE('fake-claude-flaky.mjs'), claudeArgs: [runs, '1'] })
  t.after(() => adapter.dispose())
  await assert.rejects(collect(adapter.stream(options('s1', [user('m1', 'hello')], { provider: 'local-claude-code' }))), error => error.code === 'LOCAL_AGENT_EXIT')
  const out = await collect(adapter.stream(options('s1', [user('m2', 'again')], { provider: 'local-claude-code', signal: AbortSignal.timeout(15_000) })))
  assert.equal(out.finish.kind, 'stop')
  assert.match(out.text, /again/)
  assert.equal(readFileSync(runs, 'utf8'), '2')
})

// The failed prompt was handed but never read: the retry must send it again,
// not only what came after it.
test('claude: the retry replays the input the dead CLI never read', async (t) => {
  const runs = join(mkdtempSync(join(tmpdir(), 'dsb-claude-')), 'runs')
  const adapter = makeAdapter({ claude: FIXTURE('fake-claude-flaky.mjs'), claudeArgs: [runs, '1'] })
  t.after(() => adapter.dispose())
  const history = [user('m1', 'fix the login')]
  await assert.rejects(collect(adapter.stream(options('s1', history, { provider: 'local-claude-code' }))), error => error.code === 'LOCAL_AGENT_EXIT')
  // The same full history comes back, as DS Bot resends the conversation.
  const out = await collect(adapter.stream(options('s1', history, { provider: 'local-claude-code', signal: AbortSignal.timeout(15_000) })))
  assert.equal(out.finish.kind, 'stop')
  assert.match(readFileSync(`${runs}.prompts`, 'utf8'), /User: fix the login\n\n\[Current input\]/)
})

// The repair card's Retry adds a `continue` message; the new CLI must still see
// the user message that never got an answer.
test('claude: the retry flow replays the unanswered message', async (t) => {
  const runs = join(mkdtempSync(join(tmpdir(), 'dsb-claude-')), 'runs')
  const adapter = makeAdapter({ claude: FIXTURE('fake-claude-flaky.mjs'), claudeArgs: [runs, '1'] })
  t.after(() => adapter.dispose())
  const asked = user('m1', 'fix the login')
  await assert.rejects(collect(adapter.stream(options('s1', [asked], { provider: 'local-claude-code' }))), error => error.code === 'LOCAL_AGENT_EXIT')
  const retry = {
    id: 'm2',
    role: 'user',
    content: [{ type: 'text', text: "[Retry after a failed turn]\nYour last turn failed (LOCAL_AGENT_EXIT) and the user has fixed it. Answer the user's last unanswered message." }],
    source: { kind: 'bot', form: 'relay', role: 'continue' },
  }
  const out = await collect(adapter.stream(options('s1', [asked, retry], { provider: 'local-claude-code', signal: AbortSignal.timeout(15_000) })))
  assert.equal(out.finish.kind, 'stop')
  const prompts = readFileSync(`${runs}.prompts`, 'utf8')
  assert.match(prompts, /fix the login/)
  assert.match(prompts, /last unanswered message/)
})

test('claude: an explicit retry includes the message from a pre-init stall', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-claude-stall-'))
  const runs = join(dir, 'runs')
  const records = {}
  const adapter = makeAdapter({ records, claude: FIXTURE('fake-claude-flaky.mjs'), claudeArgs: [runs, '', '', '--stall-first'] })
  t.after(() => adapter.dispose())
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const asked = user('m1', 'fix the login')
  const request = messages => options('s1', messages, { provider: 'local-claude-code' })
  const stalled = assert.rejects(collect(adapter.stream(request([asked]))), error => error.code === 'LOCAL_AGENT_EXIT' && /stalled/.test(error.message))
  for (let attempt = 0; statSync(runs, { throwIfNoEntry: false })?.size !== 1 && attempt < 300; attempt++) await delay(10)
  assert.equal(readFileSync(runs, 'utf8'), '1')
  assert.equal(adapter.live.get('s1')?.engineSession?.running, true)
  assert.equal(records.s1.handedId, 'm1')
  t.mock.timers.tick(10 * 60_000)
  await stalled
  t.mock.timers.reset()
  const retry = { ...user('m2', 'Answer the last unanswered message.'), source: { kind: 'bot', form: 'relay', role: 'continue' } }
  assert.equal((await collect(adapter.stream(request([asked, retry])))).finish.kind, 'stop')
  assert.match(readFileSync(`${runs}.prompts`, 'utf8'), /fix the login/)
})

// The rollback is saved, not only kept in memory: a host that restarts after a
// failed start rebuilds its live state from the record.
test('claude: a host restart after a failed start still replays the unread input', async (t) => {
  const runs = join(mkdtempSync(join(tmpdir(), 'dsb-claude-')), 'runs')
  const records = {}
  const claude = FIXTURE('fake-claude-flaky.mjs')
  const host = () => {
    const adapter = makeAdapter({ records, claude, claudeArgs: [runs, '1'] })
    t.after(() => adapter.dispose())
    return adapter
  }
  const history = [user('m1', 'fix the login')]
  await assert.rejects(collect(host().stream(options('s1', history, { provider: 'local-claude-code' }))), error => error.code === 'LOCAL_AGENT_EXIT')
  // The first host is gone: the saved record is all the new one has.
  const out = await collect(host().stream(options('s1', history, { provider: 'local-claude-code', signal: AbortSignal.timeout(15_000) })))
  assert.equal(out.finish.kind, 'stop')
  assert.match(readFileSync(`${runs}.prompts`, 'utf8'), /fix the login/)
})

// ACP and Codex create their session before the prompt, so a process that exits
// after a turn did read it: reopening sends only the new input, not a replay.
test('acp: a reopen after the process exits sends only the new input', async (t) => {
  const adapter = makeAdapter({ acpArgs: ['--exit-after-turn'] })
  t.after(() => adapter.dispose())
  const first = await collect(adapter.stream(options('s1', [user('m1', 'alpha-one')])))
  assert.match(first.text, /alpha-one/)
  await waitForDead(adapter)
  const second = await collect(adapter.stream(options('s1', [user('m1', 'alpha-one'), user('m2', 'beta-two')])))
  assert.match(second.text, /beta-two/)
  assert.doesNotMatch(second.text, /alpha-one/)
})

// A reopened Codex thread needs its own queue: a pump still waiting on the dead
// one takes the first event of the new turn, and the reply arrives empty.
test('codex: a resume after the process exits still delivers the reply text', async (t) => {
  const adapter = makeAdapter({ codexArgs: ['--exit-after-turn', '--text-only'] })
  t.after(() => adapter.dispose())
  const first = await collect(adapter.stream(options('s1', [user('m1', 'alpha-one')], { provider: 'local-codex-cli' })))
  assert.match(first.text, /alpha-one/)
  await waitForDead(adapter)
  const second = await collect(adapter.stream(options('s1', [user('m1', 'alpha-one'), user('m2', 'beta-two')], { provider: 'local-codex-cli' })))
  assert.match(second.text, /beta-two/)
  assert.doesNotMatch(second.text, /alpha-one/)
})

test('MCP: bad token gets 401, tools/list flattens schemas', async () => {
  const mcp = new LoopbackMcp(() => [{ name: 'message_bot', description: 'd', parameters: { type: 'object', properties: { x: { anyOf: [{ type: 'string' }, { type: 'number' }] } }, required: ['x'] } }], async () => ({ text: 'done' }))
  await mcp.listen()
  const url = mcp.url
  const bad = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' }, body: '{}' })
  assert.equal(bad.status, 401)
  const good = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${mcp.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) })
  const list = (await good.json()).result
  assert.equal(list.tools[0].name, 'message_bot')
  assert.equal(list.tools[0].inputSchema.properties.x.type, 'string')
  mcp.close()
})

test('the adapter\'s MCP server lists the current turn\'s tools (#1061)', async () => {
  const adapter = makeAdapter()
  const live = { pending: new Map(), push: () => {} }
  const list = async (mcp) => {
    const response = await fetch(mcp.url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${mcp.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) })
    assert.equal(response.status, 200)
    return (await response.json()).result.tools.map(tool => tool.name)
  }
  const mcp = await adapter.ensureMcp(live, () => [{ name: 'message_bot', parameters: { type: 'object', properties: {} } }])
  try {
    assert.deepEqual(await list(mcp), ['message_bot'])
    const again = await adapter.ensureMcp(live, () => [{ name: 'post_to_group', parameters: { type: 'object', properties: {} } }])
    assert.equal(again, mcp, 'one server per live session')
    assert.deepEqual(await list(mcp), ['post_to_group'])
  } finally {
    mcp.close()
    // fetch keeps the socket alive; on Windows a forced exit with it still
    // closing trips a libuv assertion.
    mcp.server.closeAllConnections()
  }
})

test('flattenSchema removes unions, refs and const', () => {
  const flat = flattenSchema({ type: 'object', $defs: { a: { type: 'string' } }, properties: { p: { $ref: '#/$defs/a' }, q: { const: 'x' }, r: { oneOf: [{ type: 'null' }, { type: 'number' }] } } })
  assert.equal(flat.$defs, undefined)
  assert.equal(flat.properties.p.$ref, undefined)
  assert.equal(flat.properties.q.const, undefined)
  assert.equal(flat.properties.r.type, 'number')
})

// The steward must never touch an abot's Session: the pre-step listener returns
// early for a local-agent Bot, and checkContext leaves too.
// A CLI condenses on its own inside a running turn: its part is checked when the turn
// ends (test/local-agent-context.test.js), never before a step.
test('a running turn of a local-agent part is not checked before its steps', async () => {
  const ctx = fakeContext()
  const bot = { id: 'b1', name: 'Kai', sessionId: 's1', model: 'local-acp-fake/default' }
  const rt = {
    ctx,
    config: {},
    state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [] },
    warnings: [],
    warn() {},
    async save() {},
    async load() {},
    readOnly: () => undefined,
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    selfOf: () => 'b1',
    chatOf: () => 's1',
    isBotSession: id => id === 's1',
    isLocalAgentRef: ref => typeof ref === 'string' && ref.startsWith('local-acp-'),
    engineOf: ref => (typeof ref === 'string' && ref.startsWith('local-acp-') ? 'local-acp-fake' : 'dsh'),
    engineOfBot: target => (typeof target?.model === 'string' && target.model.startsWith('local-acp-') ? 'local-acp-fake' : 'dsh'),
    isLocalAgentRoute: route => route.startsWith('local-acp-'),
    localAgentContext: () => ({ used: 999_999, size: 200_000, compactions: 0 }),
    chatOwners: new Map([['s1', 'b1']]),
    groupOwners: new Map(),
    pastOwners: new Map(),
    roomOwners: new Map(),
    partsOf: () => [],
    resolveAgent: async id => ({ id, session: { id, deriveMessages: () => [] }, status: 'idle' }),
    teamTools: [],
  }
  partsInstall(rt)
  const listener = ctx.listeners.get('agent/pre-step')?.[0]
  assert.ok(listener !== undefined)
  const agent = { id: 's1', session: { id: 's1', deriveMessages: () => [], requestHeader: () => ({ config: { provider: 'local-acp-fake', model: 'default' } }) }, status: 'idle' }
  const next = async () => 'next-called'
  const result = await listener({ agent, messages: [] }, next)
  assert.equal(result, 'next-called')
})

// A run-mode change on a local agent gives the deterministic handoff: verbatim tail +
// anchors + the read_own_chat line, with no model call.
test('a run-mode change on a local agent carries the deterministic handoff', async () => {
  const ctx = fakeContext()
  ctx.workspaceRegistry = { archiveSession: async () => {}, unarchiveSession: async () => {} }
  ctx.sessions = { flush: async () => {} }
  const messages = Array.from({ length: 14 }, (_, i) => ({ seq: i + 1, who: i % 2 ? 'you' : 'user', text: `line ${i + 1}` }))
  const bot = { id: 'b1', name: 'Kai', sessionId: 's1', model: 'local-acp-fake/default', segments: [] }
  const followed = []
  const delivered = []
  const rt = {
    ctx,
    config: {},
    state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
    warn: (...args) => rt.warnings.push(args.join(' ')),
    warnings: [],
    async save() {},
    async load() {},
    readOnly: () => undefined,
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    selfOf: () => 'b1',
    isMain: () => false,
    chatOf: () => 's1',
    sessionOfRoom: () => undefined,
    isBotSession: id => ['s1', 's2'].includes(id),
    isLocalAgentRef: ref => typeof ref === 'string' && ref.startsWith('local-acp-'),
    engineOf: ref => (typeof ref === 'string' && ref.startsWith('local-acp-') ? 'local-acp-fake' : 'dsh'),
    engineOfBot: target => (typeof target?.model === 'string' && target.model.startsWith('local-acp-') ? 'local-acp-fake' : 'dsh'),
    chatOwners: new Map([['s1', 'b1']]),
    groupOwners: new Map(),
    pastOwners: new Map(),
    roomOwners: new Map(),
    teamTools: [],
    live: new Map(),
    groupSessionsOf: () => [],
    unreadOf: () => [],
    clock: () => 'now',
    partsOf: () => (bot.segments ?? []).map(segment => segment.sessionId),
    partLines: async function* () { for (const line of messages) yield line },
    eventsBackwards: async function* () {
      for (const line of [...messages].reverse()) {
        yield line.who === 'user'
          ? { type: 'user/message', time: line.seq, seq: line.seq, data: { content: [{ type: 'text', text: line.text }], source: { kind: 'user' } } }
          : { type: 'assistant/message', time: line.seq, seq: line.seq, data: { message: { content: [{ type: 'text', text: line.text }] } } }
      }
    },
    historyEntry: () => undefined,
    displayItems: async () => [],
    earlierPage: async () => ({}),
    chatPage: async () => ({}),
    noteText: () => '',
    followFolder: async () => {},
    heldBack: () => [],
    resolveAgent: async id => ({ id, session: { id, requestHeader: () => ({ config: { provider: 'deepseek', model: 'v4' } }), deriveMessages: () => messages.map(line => ({ role: line.who === 'user' ? 'user' : 'assistant', content: [{ type: 'text', text: line.text }] })) }, status: 'idle', followup: (message) => followed.push(message), whenIdle: async () => {}, runMaintenance: async fn => fn(AbortSignal.timeout(5_000)), inbox: { nextStep: [], nextTurn: [] }, send: async () => {} }),
    createSession: async () => 's2',
    desiredModel: async bot => bot.model,
    desiredEffort: async () => undefined,
    selectSessionModel: async () => {},
    applyModel: async () => {},
    applyPermission: async () => {},
    ensureCapabilities: async () => {},
    renewMemory: () => {},
    moveSchedules: async () => {},
    sessionTitle: { rename: async () => {} },
    deliver: async (message) => delivered.push(message),
    teamFolder: () => '/tmp/team',
    workDirOf: () => '/tmp/team',
    isFolder: async () => true,
    uiLanguage: () => 'en',
    roomProgress: new Map(),
    resolveModelInfo: async () => ({}),
    llmRequests: new Map(),
  }
  partsInstall(rt)
  assert.equal(rt.newPart, undefined)
  assert.equal(rt.switchPart, undefined)
  await rt.followEngine('b1')
  // The switch runs as a job; the Bot lands on s2 with s1 kept as an earlier part.
  for (let i = 0; i < 50 && bot.sessionId !== 's2'; i += 1) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(bot.sessionId, 's2', rt.warnings.join(' | '))
  assert.equal(bot.segments.length, 1)
  assert.equal(bot.segments[0].sessionId, 's1')
  const text = [...followed, ...delivered].map(message => message?.content?.map?.(block => block.text).join('') ?? message?.text ?? String(message)).join('\n')
  assert.match(text, /run mode|previous part|read_own_chat/i)
})

test('an open-ended request outlives the default deadline', async () => {
  const peer = new JsonRpcPeer(() => {})
  const open = peer.request('session/prompt', {}, { timeout: 0 })
  const deadline = peer.request('session/load', {}, { timeout: 40 })
  const settled = deadline.then(() => 'ok', () => 'timeout')
  await new Promise(resolve => setTimeout(resolve, 90))
  assert.equal(await settled, 'timeout', 'a positive timeout still fires')
  peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } }))
  assert.deepEqual(await open, { stopReason: 'end_turn' }, 'a 0 timeout never expires')
})

test('an aborted JSON-RPC request is removed and its late reply is ignored', async () => {
  const peer = new JsonRpcPeer(() => {})
  const control = new AbortController()
  const first = peer.request('session/prompt', {}, { signal: control.signal, timeout: 0 })
  control.abort()
  await assert.rejects(first, { name: 'AbortError' })
  assert.equal(peer.pending.size, 0)
  const second = peer.request('session/prompt', {}, { timeout: 0 })
  peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { stopReason: 'cancelled' } }))
  peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'late failure' } }))
  assert.equal(peer.pending.size, 1)
  peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } }))
  assert.deepEqual(await second, { stopReason: 'end_turn' })
  assert.equal(peer.pending.size, 0)
})

// #1513: a card that suspends the stream can outlive the CLI's turn. The answer must
// start a turn of its own, and the finished turn's leftover events must not answer it.
test('codex app-server: an answer whose turn already ended starts a new turn', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const messages = [user('m1', 'late-ask')]
  const first = await collect(adapter.stream(options('s1', messages, { provider: 'local-codex-cli' })))
  const call = first.calls.find(entry => entry.name === 'approve_agent_action')
  assert.ok(call, 'the approval came as a card')
  // The CLI's turn completed while the card was open: its `done` is still queued.
  await new Promise(resolve => setTimeout(resolve, 100))
  const second = await collect(adapter.stream(options('s1', [...messages, toolResult('t1', call.id, '{"decision":"allow"}', false)], { provider: 'local-codex-cli' })))
  // The answer opened a turn of its own, and the stream says what that turn said.
  assert.match(second.text, /ok: /, JSON.stringify(second))
  assert.equal(second.finish?.kind, 'stop')
})

test('codex app-server: a steer refused while the turn ends still gets a turn of its own', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const messages = [user('m1', 'hold-ask')]
  const first = await collect(adapter.stream(options('s1', messages, { provider: 'local-codex-cli' })))
  assert.ok(first.calls.some(entry => entry.name === 'approve_agent_action'), 'the card came through')
  // The CLI refuses the steer and completes the turn in the same breath.
  const second = await collect(adapter.stream(options('s1', [...messages, user('m2', 'race')], { provider: 'local-codex-cli' })))
  assert.match(second.text, /ok: race/, JSON.stringify(second))
})

test('codex app-server: text answering a bridged call after the turn ended starts one', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const messages = [user('m1', 'late-ask')]
  const first = await collect(adapter.stream(options('s1', messages, { provider: 'local-codex-cli' })))
  assert.ok(first.calls.some(entry => entry.name === 'approve_agent_action'), 'the card came through')
  // A loopback call is still open — browser_handoff and friends look like this — and
  // the user answers it with plain text after the CLI's turn already ended.
  const live = adapter.live.get('s1')
  const answered = []
  live.pending.set('bridged-1', { name: 'browser_handoff', resolve: result => answered.push(result) })
  const second = await collect(adapter.stream(options('s1', [...messages, user('m2', 'yes, go ahead')], { provider: 'local-codex-cli' })))
  assert.deepEqual(answered, [{ text: 'yes, go ahead' }], 'the answer reached the bridged call')
  assert.match(second.text, /ok: The calls that were waiting on the user are settled/, JSON.stringify(second))
})

test('codex app-server: a late notice for an earlier turn keeps the running turn steerable', async (t) => {
  const recordPath = join(mkdtempSync(join(tmpdir(), 'dsb-late-')), 'record.jsonl')
  const engine = new CodexEngine('local-codex-cli', { name: 'Codex', command: process.execPath, args: [FIXTURES.codex, '--record', recordPath] }, { findExecutable: path => path })
  t.after(() => { engine.close?.() })
  const thread = await engine.open('s1', { cwd: mkdtempSync(join(tmpdir(), 'dsb-late-cwd-')), mode: 'workspace-write' })
  const first = await engine.prompt(thread, [{ type: 'text', text: 'hold' }], {})
  const second = await engine.prompt(thread, [{ type: 'text', text: 'hold' }], {})
  assert.notEqual(first, second)
  // The turn a steer replaced finishes late: its notice must not clear the live turn.
  await engine.steer(thread, `emit-stale ${first}`)
  assert.equal(engine.canSteer(thread), true, 'the running turn stays steerable')
  await engine.steer(thread, 'next input')
  const lines = readFileSync(recordPath, 'utf8').trim().split('\n').filter(line => line !== '').map(line => JSON.parse(line))
  const starts = lines.filter(entry => entry.method === 'turn/start')
  assert.equal(starts.length, 2, 'no turn was started to replace the live one')
  const steer = lines.filter(entry => entry.method === 'turn/steer').at(-1)
  assert.equal(steer.params.expectedTurnId, second, 'the next input steers the running turn')
})

test('codex app-server: the approval answer rides along with Bot context in the new turn', async (t) => {
  const recordPath = join(mkdtempSync(join(tmpdir(), 'dsb-settled-')), 'record.jsonl')
  const adapter = makeAdapter({ codexArgs: ['--record', recordPath] })
  t.after(() => adapter.dispose())
  const messages = [user('m1', 'late-ask')]
  const first = await collect(adapter.stream(options('s1', messages, { provider: 'local-codex-cli' })))
  const call = first.calls.find(entry => entry.name === 'approve_agent_action')
  assert.ok(call, 'the approval came as a card')
  // The CLI's turn is over. The answer arrives in the same call as Bot context, which
  // used to become the whole prompt and leave the decision behind.
  const context = { id: 'c1', role: 'user', content: [{ type: 'text', text: 'workspace note: the folder is /team' }], source: { kind: 'ds-bot-memory-update' } }
  await collect(adapter.stream(options('s1', [...messages, toolResult('t1', call.id, '{"decision":"allow"}', false), context], { provider: 'local-codex-cli' })))
  const lines = readFileSync(recordPath, 'utf8').trim().split('\n').filter(line => line !== '').map(line => JSON.parse(line))
  const starts = lines.filter(entry => entry.method === 'turn/start')
  const last = starts.at(-1)
  const text = (last?.params?.input ?? []).map(item => item.text ?? '').join('\n')
  assert.match(text, /\{"decision":"allow"\}/, `the decision reached the turn: ${text}`)
  assert.match(text, /workspace note: the folder is \/team/, `the context reached the turn: ${text}`)
})

test('codex app-server: a steer names the turn it steers, and a finished turn cannot be steered', async (t) => {
  const recordPath = join(mkdtempSync(join(tmpdir(), 'dsb-steer-')), 'record.jsonl')
  const engine = new CodexEngine('local-codex-cli', { name: 'Codex', command: process.execPath, args: [FIXTURES.codex, '--record', recordPath] }, { findExecutable: path => path })
  t.after(() => { engine.close?.() })
  const thread = await engine.open('s1', { cwd: mkdtempSync(join(tmpdir(), 'dsb-steer-cwd-')), mode: 'workspace-write' })
  const turnId = await engine.prompt(thread, [{ type: 'text', text: 'hold' }], {})
  assert.equal(engine.canSteer(thread), true, 'the turn is live')
  await engine.steer(thread, 'steer me')
  const lines = readFileSync(recordPath, 'utf8').trim().split('\n').filter(line => line !== '').map(line => JSON.parse(line))
  const steer = lines.find(entry => entry.method === 'turn/steer')
  assert.ok(steer, 'a steer was sent')
  assert.equal(steer.params.expectedTurnId, turnId, 'the steer names the turn it steers')
  assert.equal(steer.params.input[0].text, 'steer me')
  // A turn the CLI ends has nothing to steer: it says so instead of dropping the input.
  await engine.prompt(thread, [{ type: 'text', text: 'bye' }], {})
  // The CLI's own turn/completed is the signal: read until it arrives, not for a clock.
  const deadline = Date.now() + 30_000
  for (;;) {
    const event = await Promise.race([
      thread.next(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('no turn/completed')), 30_000)),
    ])
    if (event.type === 'done') break
    if (Date.now() > deadline) throw new Error(`no turn/completed: ${JSON.stringify(event)}`)
  }
  // The engine clears its turn off the same notice; poll that, never wait for a second
  // event that will not come.
  for (let attempt = 0; attempt < 300 && engine.canSteer(thread); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(engine.canSteer(thread), false, 'turn/completed cleared the live turn')
  await assert.rejects(() => engine.steer(thread, 'too late'), /already ended/)
})


test('Codex completion in the same JSON-RPC batch cannot resurrect a live turn', async () => {
  const engine = new CodexEngine('local-codex-cli', {}, { findExecutable: value => value })
  const thread = engine.threadFor('s1')
  thread.threadId = 'thread'
  const peer = new JsonRpcPeer(message => {
    peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { turn: { id: 'completed' } } }))
    peer.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'completed', status: 'completed' } } }))
  })
  peer.notificationHandler = (method, params) => engine.onNotice(method, params)
  engine.ensure = async () => peer
  assert.equal(await engine.prompt(thread, [{ type: 'text', text: 'go' }], {}), 'completed')
  assert.equal(engine.canSteer(thread), false)
})

test('a late ACP decision discards old output and drains a continuation that asks again', { timeout: 5000 }, async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const messages = [user('m1', 'late-permission')]
  const first = await collect(adapter.stream(options('s1', messages)))
  await new Promise(resolve => setTimeout(resolve, 50))
  messages.push(toolResult('m2', first.calls[0].id, '{"decision":"allow"}'))
  const second = await collect(adapter.stream(options('s1', messages)))
  assert.equal(second.finish.kind, 'tool-calls')
  assert.equal(second.calls[0].name, 'approve_agent_action')
  assert.doesNotMatch(second.text, /old output/)
  messages.push(toolResult('m3', second.calls[0].id, '{"decision":"allow"}'))
  const third = await collect(adapter.stream(options('s1', messages)))
  assert.match(third.text, /allowed via allow-once/)
})

test('replacing a completed Codex turn retains another queued approval', { timeout: 5000 }, async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const messages = [user('m1', 'late-double')]
  const first = await collect(adapter.stream(options('s1', messages, { provider: 'local-codex-cli' })))
  await new Promise(resolve => setTimeout(resolve, 50))
  messages.push(toolResult('m2', first.calls[0].id, '{"decision":"allow"}'))
  const second = await collect(adapter.stream(options('s1', messages, { provider: 'local-codex-cli' })))
  assert.equal(second.calls[0].name, 'approve_agent_action')
  assert.notEqual(second.calls[0].id, first.calls[0].id)
})

test('antigravity route, badge, avatar, modes, sign-in hint, and env stripping', async (t) => {
  const spec = ENGINES['local-antigravity']
  assert.equal(spec.command, 'agy')
  assert.deepEqual(spec.args, ['acp'])
  assert.equal(spec.signIn, 'agy acp --login')
  assert.equal(spec.cwdPerProcess, true)
  assert.equal(spec.sessionPerProcess, true)
  const listedModes = ['default', 'accept-edits', 'auto', 'plan'].map(id => ({ id }))
  assert.equal(acpMode('read-only', listedModes, spec.modes), 'default')
  assert.equal(acpMode('workspace-write', listedModes, spec.modes), 'accept-edits')
  assert.equal(acpMode('danger-full-access', listedModes, spec.modes), 'auto')
  assert.equal(isLocalRoute('local-antigravity/gemini-4-carbon'), true)
  assert.deepEqual(badgeOf('local-antigravity'), ['AG', 'sky'])
  assert.match(agentAvatar('local-antigravity').image, /^data:image\/png;base64,/)

  const prevAlias = process.env.ANTIGRAVITY_CLI_ALIAS
  const prevAcc = process.env.AGY_ACCOUNT
  process.env.ANTIGRAVITY_CLI_ALIAS = 'custom'
  process.env.AGY_ACCOUNT = 'secret'
  t.after(() => {
    if (prevAlias === undefined) delete process.env.ANTIGRAVITY_CLI_ALIAS; else process.env.ANTIGRAVITY_CLI_ALIAS = prevAlias
    if (prevAcc === undefined) delete process.env.AGY_ACCOUNT; else process.env.AGY_ACCOUNT = prevAcc
  })
  const cleaned = cleanEnv()
  assert.equal(cleaned.ANTIGRAVITY_CLI_ALIAS, undefined)
  assert.equal(cleaned.AGY_ACCOUNT, undefined)

  const adapter = makeAdapter({ acpArgs: ['--omit-mcp-caps', '--auth-required'] })
  t.after(() => adapter.dispose())
  await assert.rejects(
    collect(adapter.stream(options('s1', [user('m1', 'hi')], { provider: 'local-antigravity' }))),
    err => err.code === 'LOCAL_AGENT_SIGNIN' && /agy acp --login/.test(err.message),
  )
})

test('acp tries HTTP MCP when mcpCapabilities is omitted (#1073), bridges stdio MCP when HTTP is unsupported/rejected, and falls back to plain on total rejection (#1463)', async (t) => {
  const omit = makeAdapter({ acpArgs: ['--omit-mcp-caps'] })
  t.after(() => omit.dispose())
  const call = await collect(omit.stream(options('s1', [user('m1', 'call-tool')])))
  assert.equal(call.calls[0]?.name, 'message_bot')
  const withTool = await collect(omit.stream(options('s1', [user('m1', 'call-tool'), toolResult('m2', call.calls[0].id, 'delivered to Chief')])))
  assert.match(withTool.text, /tool said: delivered to Chief/)

  const stdioOnly = makeAdapter({ acpArgs: ['--no-http-mcp'] })
  t.after(() => stdioOnly.dispose())
  const stdio1 = await collect(stdioOnly.stream(options('s-stdio', [user('m1', 'two-calls')])))
  assert.ok(stdio1.calls.length === 1 || stdio1.calls.length === 2, JSON.stringify(stdio1.calls))
  assert.equal(stdio1.calls[0]?.name, 'message_bot')
  const replyFor = (call) => (JSON.parse(call.arguments).message === 'hi 0' ? 'zero' : 'one')
  let stdioDone
  if (stdio1.calls.length === 2) {
    assert.notEqual(JSON.parse(stdio1.calls[0].arguments).message, JSON.parse(stdio1.calls[1].arguments).message)
    stdioDone = await collect(stdioOnly.stream(options('s-stdio', [
      user('m1', 'two-calls'),
      toolResult('m2', stdio1.calls[0].id, replyFor(stdio1.calls[0])),
      toolResult('m3', stdio1.calls[1].id, replyFor(stdio1.calls[1])),
    ])))
  } else {
    const msg1 = JSON.parse(stdio1.calls[0].arguments).message
    const reply1 = replyFor(stdio1.calls[0])
    const stdio2 = await collect(stdioOnly.stream(options('s-stdio', [
      user('m1', 'two-calls'),
      toolResult('m2', stdio1.calls[0].id, reply1),
    ])))
    assert.equal(stdio2.calls.length, 1)
    const msg2 = JSON.parse(stdio2.calls[0].arguments).message
    assert.notEqual(msg1, msg2)
    stdioDone = await collect(stdioOnly.stream(options('s-stdio', [
      user('m1', 'two-calls'),
      toolResult('m2', stdio1.calls[0].id, reply1),
      toolResult('m3', stdio2.calls[0].id, replyFor(stdio2.calls[0])),
    ])))
  }
  assert.match(stdioDone.text, /tool said: zero \| one/)

  const records = {}
  const httpRejected1 = makeAdapter({ records, acpArgs: ['--omit-mcp-caps', '--reject-http-mcp'] })
  t.after(() => httpRejected1.dispose())
  const fbCall = await collect(httpRejected1.stream(options('s-fb', [user('m1', 'call-tool')])))
  assert.equal(fbCall.calls[0]?.name, 'message_bot')
  const fbDone = await collect(httpRejected1.stream(options('s-fb', [user('m1', 'call-tool'), toolResult('m2', fbCall.calls[0].id, 'via stdio fallback')])))
  assert.match(fbDone.text, /tool said: via stdio fallback/)
  await httpRejected1.dispose()

  const httpRejected2 = makeAdapter({ records, acpArgs: ['--omit-mcp-caps', '--reject-http-mcp'] })
  t.after(() => httpRejected2.dispose())
  const resumedCall = await collect(httpRejected2.stream(options('s-fb', [
    user('m1', 'call-tool'),
    toolResult('m2', fbCall.calls[0].id, 'via stdio fallback'),
    user('m3', 'call-tool'),
  ])))
  assert.equal(resumedCall.calls[0]?.name, 'message_bot')
  const resumedDone = await collect(httpRejected2.stream(options('s-fb', [
    user('m1', 'call-tool'),
    toolResult('m2', fbCall.calls[0].id, 'via stdio fallback'),
    user('m3', 'call-tool'),
    toolResult('m4', resumedCall.calls[0].id, 'resumed stdio'),
  ])))
  assert.match(resumedDone.text, /tool said: resumed stdio/)

  const rejected = makeAdapter({ acpArgs: ['--omit-mcp-caps', '--reject-mcp'] })
  t.after(() => rejected.dispose())
  const fallback = await collect(rejected.stream(options('s2', [user('m1', 'hello')])))
  assert.match(fallback.text, /^ok: [\s\S]*hello/)
})

test('LoopbackMcp answers JSON-RPC notifications with 202 and an empty body', async (t) => {
  const mcp = new LoopbackMcp(() => [], async () => ({ text: 'ok' }))
  await mcp.listen()
  t.after(() => mcp.close())
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${mcp.token}` }
  for (const payload of [
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', method: 'notifications/roots/list_changed' },
    [{ jsonrpc: '2.0', method: 'notifications/initialized' }],
  ]) {
    const res = await fetch(mcp.url, { method: 'POST', headers, body: JSON.stringify(payload) })
    assert.equal(res.status, 202)
    assert.equal(await res.text(), '')
  }
})

test('acp exposes per-model thought_level efforts, maps Antigravity presets, and switches/restores them per turn', async (t) => {
  let currentPreset = 'workspace-write'
  const adapter = makeAdapter({ acpArgs: ['--agy-modes', '--thought-levels'], preset: () => currentPreset })
  t.after(() => adapter.dispose())
  const catalog = await adapter.probeModels('local-antigravity')
  const large = catalog.find(m => m.id === 'fake-large')
  const small = catalog.find(m => m.id === 'fake-small')
  assert.deepEqual(large.reasoning.efforts.map(e => e.id), ['low', 'medium', 'high', 'xhigh'])
  assert.equal(large.reasoning.defaultEffort, undefined)
  assert.equal(small.reasoning, undefined)

  const modeWrite = await collect(adapter.stream(options('m0', [user('m1', 'show-mode')], { provider: 'local-antigravity', model: 'fake-large' })))
  assert.match(modeWrite.text, /mode: accept-edits; refused: 0/)
  currentPreset = 'read-only'
  const modeRead = await collect(adapter.stream(options('m0', [user('m1', 'show-mode'), user('m2', 'show-mode')], { provider: 'local-antigravity', model: 'fake-large' })))
  assert.match(modeRead.text, /mode: default; refused: 0/)
  currentPreset = 'danger-full-access'
  const modeAuto = await collect(adapter.stream(options('m0', [user('m1', 'show-mode'), user('m2', 'show-mode'), user('m3', 'show-mode')], { provider: 'local-antigravity', model: 'fake-large' })))
  assert.match(modeAuto.text, /mode: auto; refused: 0/)

  const high = await collect(adapter.stream(options('s1', [user('m1', 'show-state')], {
    provider: 'local-antigravity',
    model: 'fake-large',
    reasoningEffort: 'high',
  })))
  assert.match(high.text, /effort: high/)

  const restored = await collect(adapter.stream(options('s1', [user('m1', 'show-state'), user('m2', 'show-state')], {
    provider: 'local-antigravity',
    model: 'fake-large',
    reasoningEffort: undefined,
  })))
  assert.match(restored.text, /effort: medium/)
})

test('Antigravity isolates each ACP session while preserving its cwd and closing probe workers', async (t) => {
  const dirA = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-agy-a-')))
  const dirB = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-agy-b-')))
  const cwds = { sA1: dirA, sA2: dirA, sB: dirB }
  const spawned = []
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [],
    findExecutable: path => path,
    spawnEngine: (_kind, route, spec) => {
      const engine = new AcpEngine(route, { ...spec, command: process.execPath, args: [FIXTURES.acp, '--agy-modes', '--thought-levels'] }, { findExecutable: path => path })
      spawned.push(engine)
      return engine
    },
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    cwdFor: async sessionId => cwds[sessionId] ?? dirA,
    probeCwd: () => dirA,
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  // Probe creates a temporary worker and closes it once models are read.
  const models = await adapter.probeModels('local-antigravity')
  assert.ok(models.length >= 2)
  assert.equal(spawned[0].workers.size, 0)
  assert.equal(spawned[0].probeWorkers.size, 0)

  const outA1 = await collect(adapter.stream(options('sA1', [user('m1', 'show-state')], { provider: 'local-antigravity', model: 'fake-large' })))
  const outB = await collect(adapter.stream(options('sB', [user('m1', 'show-state')], { provider: 'local-antigravity', model: 'fake-large' })))
  const outA2 = await collect(adapter.stream(options('sA2', [user('m1', 'show-state')], { provider: 'local-antigravity', model: 'fake-large' })))
  assert.match(outA1.text, new RegExp(`cwd: ${dirA.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  assert.match(outB.text, new RegExp(`cwd: ${dirB.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  assert.match(outA2.text, new RegExp(`cwd: ${dirA.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  const engine = spawned[0]
  const a1 = adapter.live.get('sA1')
  const a2 = adapter.live.get('sA2')
  const b = adapter.live.get('sB')
  const workers = [a1, a2, b].map(live => engine.workerOf(live.engineSession))
  assert.equal(engine.workers.size, 3)
  assert.equal(new Set(workers.map(worker => worker.child.pid)).size, 3)
  assert.equal(workers[0].engine.spawnCwd, dirA)
  assert.equal(workers[1].engine.spawnCwd, dirA)
  assert.equal(workers[2].engine.spawnCwd, dirB)
  assert.ok(workers.every(worker => worker.keepWarm === false))
  assert.notEqual(a1.mcp.url, a2.mcp.url)
})

test('Antigravity retires per-session and ephemeral workers and reconnects its own bridge', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-agy-isolation-')))
  const records = {}
  const adapter = makeAdapter({ records, cwdFor: async () => cwd, acpArgs: ['--agy-modes', '--keep-loaded-mcp'] })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const send = (id, messages) => collect(adapter.stream(options(id, messages, { provider: 'local-antigravity' })))
  const first = [user('m1', 'call-tool')]
  const [callA, callB] = await Promise.all([send('a', first), send('b', first)])
  assert.equal(callA.calls[0]?.name, 'message_bot')
  assert.equal(callB.calls[0]?.name, 'message_bot')
  const a = adapter.live.get('a')
  const b = adapter.live.get('b')
  const engine = a.engine
  const workerA = engine.workerOf(a.engineSession)
  const workerB = engine.workerOf(b.engineSession)
  assert.notEqual(workerA.child.pid, workerB.child.pid)
  assert.notEqual(a.mcp.url, b.mcp.url)
  assert.equal(workerA.engine.spawnCwd, cwd)
  assert.equal(workerB.engine.spawnCwd, cwd)
  assert.equal(workerA.keepWarm, false)
  assert.equal(workerB.keepWarm, false)
  assert.match((await send('a', [...first, toolResult('m2', callA.calls[0].id, 'result A')])).text, /result A/)
  assert.match((await send('b', [...first, toolResult('m2', callB.calls[0].id, 'result B')])).text, /result B/)

  const side = await engine.open('side', { cwd, ephemeral: true })
  const sideWorker = engine.workerOf(side)
  assert.notEqual(sideWorker, workerA)
  assert.notEqual(sideWorker, workerB)
  assert.equal(sideWorker.engine.spawnCwd, cwd)
  const sideChild = sideWorker.child
  await engine.closeSession(side)
  assert.equal(engine.workers.size, 2)
  if (sideChild.exitCode === null && sideChild.signalCode === null) await once(sideChild, 'exit', { signal: AbortSignal.timeout(2000) })

  const probes = [workerA, workerB].map(worker => worker.probeOnOwnPeer)
  for (const worker of [workerA, workerB]) worker.probeOnOwnPeer = () => { throw new Error('probe reused a conversation worker') }
  try {
    await engine.listModels({ cwd })
  } finally {
    workerA.probeOnOwnPeer = probes[0]
    workerB.probeOnOwnPeer = probes[1]
  }
  assert.equal(engine.workers.size, 2)

  const saved = records.a.cliSessionId
  const oldUrl = a.mcp.url
  const childA = workerA.child
  await adapter.closeLive(a, { idle: true })
  if (childA.exitCode === null && childA.signalCode === null) await once(childA, 'exit', { signal: AbortSignal.timeout(2000) })
  assert.equal(engine.workers.size, 1)
  const resumedMessages = [...first, toolResult('m2', callA.calls[0].id, 'result A'), user('m3', 'call-tool')]
  const again = await send('a', resumedMessages)
  assert.equal(again.calls[0]?.name, 'message_bot')
  const nextA = adapter.live.get('a')
  assert.equal(nextA.engineSession.resumed, true)
  assert.equal(records.a.cliSessionId, saved)
  assert.notEqual(nextA.mcp.url, oldUrl)
  assert.notEqual(engine.workerOf(nextA.engineSession).child.pid, childA.pid)
  assert.equal(engine.workerOf(b.engineSession), workerB)
  assert.match((await send('a', [...resumedMessages, toolResult('m4', again.calls[0].id, 'new bridge A')])).text, /new bridge A/)
  await adapter.closeLive(nextA, { idle: true })
  await adapter.closeLive(b, { idle: true })
  assert.equal(engine.workers.size, 0)
})

test('every built-in CLI in ENGINES has valid metadata, badge, valid ink, avatar, and mode mapping', () => {
  const routes = Object.keys(ENGINES)
  assert.ok(routes.length >= 24)
  for (const route of routes) {
    const spec = ENGINES[route]
    const cli = route.replace(/^local-/, '')
    assert.ok(['acp', 'claude', 'codex'].includes(spec.kind), `${route} kind`)
    assert.ok(typeof spec.name === 'string' && spec.name.length > 0, `${route} name`)
    assert.ok(typeof spec.command === 'string' && spec.command.length > 0, `${route} command`)
    assert.ok(typeof spec.signIn === 'string' && spec.signIn.length > 0, `${route} signIn`)
    const badge = AGENT_BADGES[cli]
    assert.ok(Array.isArray(badge) && badge.length === 2, `${route} AGENT_BADGES`)
    assert.ok(INKS[badge[1]] !== undefined, `${route} ink ${badge[1]}`)
    assert.ok(isLocalRoute(route), `${route} isLocalRoute`)
    assert.deepEqual(badgeOf(route), badge, `${route} badgeOf`)
    const avatar = agentAvatar(route)
    assert.ok(avatar?.image?.startsWith('data:image/'), `${route} agentAvatar`)
    if (spec.kind === 'acp') {
      assert.equal(typeof acpMode('workspace-write', spec.modes?.['workspace-write'] ?? ['accept-edits'], spec.modes), 'string')
    } else {
      assert.equal(typeof cliMode(spec.kind, 'workspace-write'), 'string')
    }
  }
})

test('AcpEngine.ensure deduplicates concurrent startups and cleans up after failed initialize', async (t) => {
  let findCalls = 0
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP',
    kind: 'acp',
    command: process.execPath,
    args: [FIXTURES.acp, '--fail-first-init'],
  }, {
    findExecutable: (name) => { findCalls += 1; return name },
  })
  t.after(() => engine.close())

  await assert.rejects(() => Promise.all([engine.ensure(), engine.ensure()]), /init boom/)
  assert.equal(findCalls, 1)
  assert.equal(engine.child, undefined)
  assert.equal(engine.peer, undefined)
  assert.equal(engine.starting, undefined)

  engine.engine = { ...engine.engine, args: [FIXTURES.acp] }
  const [peerA, peerB] = await Promise.all([engine.ensure(), engine.ensure()])
  assert.equal(peerA, peerB)
  assert.equal(findCalls, 2)
})

test('ownToolCall auto-approves generic mcp__dsbot__ and dsbot: calls without leaking to unrelated names', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())

  for (const trigger of ['generic-mcp-team', 'generic-mcp-team-colon']) {
    const step1 = await collect(adapter.stream(options(`team-${trigger}`, [user('m1', trigger)])))
    assert.equal(step1.calls[0]?.name, 'message_bot', JSON.stringify(step1))
    const step2 = await collect(adapter.stream(options(`team-${trigger}`, [
      user('m1', trigger),
      toolResult('m2', step1.calls[0].id, 'delivered'),
    ])))
    assert.match(step2.text, /allowed via allow_once; tool said: delivered/)
  }

  for (const trigger of ['generic-mcp-other-github', 'generic-mcp-other-prefix']) {
    const asked = await collect(adapter.stream(options(`other-${trigger}`, [user('m1', trigger)])))
    assert.equal(asked.calls[0]?.name, 'approve_agent_action', JSON.stringify(asked))
  }
})

test('ClaudeEngine can_use_tool deny sends required message string (#1539)', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const ask = await collect(adapter.stream(options('c1', [user('m1', 'ask-claude-perm')], { provider: 'local-claude-code' })))
  assert.equal(ask.calls[0]?.name, 'approve_agent_action')
  const denied = await collect(adapter.stream(options('c1', [
    user('m1', 'ask-claude-perm'),
    toolResult('m2', ask.calls[0].id, JSON.stringify({ decision: 'deny' })),
  ], { provider: 'local-claude-code' })))
  assert.equal(denied.text, 'perm:{"behavior":"deny","message":"The user denied this action."}')
})


test('stdioBridgePath extracts .asar bridges into a private directory and leaves unpacked files alone', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-asar-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const asarDir = join(dir, 'app.asar')
  const unpackedDir = join(dir, 'app.asar.unpacked')
  mkdirSync(asarDir, { recursive: true })
  mkdirSync(unpackedDir, { recursive: true })
  const asarSource = join(asarDir, 'mcp-stdio.js')
  const unpackedSource = join(unpackedDir, 'mcp-stdio.js')
  writeFileSync(asarSource, '// bridge\n')
  writeFileSync(unpackedSource, '// unpacked\n')

  const extracted = stdioBridgePath(asarSource)
  t.after(() => rmSync(dirname(extracted), { recursive: true, force: true }))
  assert.notEqual(extracted, asarSource)
  assert.equal(stdioBridgePath(asarSource), extracted)
  assert.equal(readFileSync(extracted, 'utf8'), '// bridge\n')
  if (process.platform !== 'win32') {
    assert.equal(statSync(dirname(extracted)).mode & 0o777, 0o700)
    assert.equal(statSync(extracted).mode & 0o777, 0o600)
  }
  assert.equal(stdioBridgePath(unpackedSource), unpackedSource)
})

test('ACP session/load falls back to stdio or plain sessions without dropping cliSessionId', async (t) => {
  for (const flag of ['--reject-http-mcp', '--reject-mcp']) {
    const records = {}
    const first = makeAdapter({ records, acpArgs: [flag] })
    const second = makeAdapter({ records, acpArgs: [flag] })
    t.after(async () => {
      await first.dispose()
      await second.dispose()
    })

    const turn1 = await collect(first.stream(options('s1', [user('m1', 'first')])))
    assert.equal(turn1.finish.kind, 'stop')
    const cliId = records.s1?.cliSessionId
    assert.ok(cliId)
    await first.dispose()

    const turn2 = await collect(second.stream(options('s1', [user('m1', 'first'), user('m2', 'second')])))
    assert.equal(turn2.finish.kind, 'stop')
    assert.equal(records.s1?.cliSessionId, cliId)
  }
})

// --- Grok-shaped regressions: effort order, meta-tool noise, team-call duplication ---

test('sortEfforts normalizes the weak-to-strong ladder without trusting CLI order', () => {
  const pick = list => sortEfforts(list).map(effort => effort.id)
  assert.deepEqual(pick([{ id: 'xhigh' }, { id: 'high' }, { id: 'medium' }, { id: 'low' }]), ['low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(pick([{ id: 'max' }, { id: 'off' }, { id: 'low' }, { id: 'none' }, { id: 'minimal' }, { id: 'high' }, { id: 'xhigh' }, { id: 'medium' }]), ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
  // Unknown levels keep their relative order behind every known one.
  assert.deepEqual(pick([{ id: 'zebra' }, { id: 'high' }, { id: 'apple' }, { id: 'low' }]), ['low', 'high', 'zebra', 'apple'])
  // Case and surrounding whitespace are normalized, the input is not mutated, junk survives as unknown.
  const source = [{ id: 'HIGH' }, { id: ' low ' }]
  assert.deepEqual(pick(source), [' low ', 'HIGH'])
  assert.deepEqual(source.map(effort => effort.id), ['HIGH', ' low '])
  assert.deepEqual(sortEfforts(undefined), [])
})

test('isMetaToolCall matches discovery plumbing in every naming shape, sparing real work', () => {
  for (const call of [
    { name: 'search_tool' },
    { name: 'use_tool' },
    { name: 'mcp__grok__search_tool' },
    { name: 'grok:use_tool' },
    { name: 'grok/search_tool' },
    { toolName: 'list_tools' },
    { name: 'tool_search' },
    { name: 'search_tools' },
    { name: 'load_tool' },
    { name: 'discover_tool' },
    { name: 'discover_tools' },
    { name: 'toolsearch' },
    { name: 'ToolSearch' },
    { title: 'search_tool dsbot schedule_create' },
    { title: 'search_tool(query: dsbot)' },
    { title: 'ToolSearch(query: dsbot)' },
    { title: 'grok:use_tool(name: dsbot__schedule_create)' },
    { title: 'use_tool' },
  ]) assert.equal(isMetaToolCall(call), true, JSON.stringify(call))
  for (const call of [
    { name: 'Read' },
    { name: 'scheduler_create' },
    { name: 'mcp__dsbot__schedule_create' },
    { name: 'read_file' },
    { title: 'Searching the repository' },
    { title: 'Read src/host/acp.js' },
    { title: 'Read search_tool notes' },
    undefined,
    {},
  ]) assert.equal(isMetaToolCall(call), false, JSON.stringify(call))
})

test('localTeamCall only marks lines whose leading tool is the dsbot server', () => {
  for (const text of ['mcp__dsbot__message_bot(x)', 'dsbot:message_bot ping', 'dsbot_schedule_create', 'mcp_dsbot_list_bots']) {
    assert.equal(localTeamCall(text), true, text)
  }
  // A dsbot-looking path inside a shell command is not a team call.
  assert.equal(localTeamCall('pwsh dsbot/file.js'), false)
  assert.equal(localTeamCall('mcp__github__issue open'), false)
  assert.equal(localTeamCall('search_tool(query: x)'), false)
  assert.equal(localTeamCall(''), false)
})

test('a CLI reporting thought levels in reverse order exposes them weak-to-strong, per model', async (t) => {
  // Grok: the shared thought_level descends xhigh → low, and each model's own
  // _meta.reasoningEfforts descends too — fake-small having no xhigh, like grok-4.5.
  const adapter = makeAdapter({ acpArgs: ['--grok-thoughts'] })
  t.after(() => adapter.dispose())
  const catalog = await adapter.probeModels('local-acp-fake')
  const large = catalog.find(model => model.id === 'fake-large')
  const small = catalog.find(model => model.id === 'fake-small')
  assert.deepEqual(large.reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh'])
  // The per-model list wins over the session-wide one: no xhigh leaks in.
  assert.deepEqual(small.reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high'])
  // The CLI's own default stays unadvertised, so a Bot without a level keeps it.
  assert.equal(large.reasoning.defaultEffort, undefined)
  // Names ride along with the sorted ids.
  assert.deepEqual(large.reasoning.efforts.map(effort => effort.name), ['Low', 'Medium', 'High', 'XHigh'])
})

test('a config_option_update without models never widens a model\'s own effort list', async (t) => {
  // P1: the update carries configOptions but no models. Recomputing the model list
  // from it alone dropped the per-model _meta.reasoningEfforts the handshake
  // carried — grok-4.5 got the shared option list back, xhigh included.
  const adapter = makeAdapter({ acpArgs: ['--grok-thoughts'] })
  t.after(() => adapter.dispose())
  await adapter.probeModels('local-acp-fake')
  assert.deepEqual((await adapter.resolveModel('local-acp-fake', 'fake-small')).reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high'])
  // The update must travel the production path: a live turn wires the pump that
  // feeds engine events into adapter.observe() — reading them off the raw session
  // queue would assert nothing about the cache the catalog resolves against.
  const first = await collect(adapter.stream(options('s1', [user('m1', 'show-state')], { model: 'fake-large' })))
  assert.equal(first.finish.kind, 'stop')
  const before = (await adapter.listModels('local-acp-fake')).find(model => model.id === 'fake-small')
  const engine = adapter.engine('local-acp-fake')
  const session = [...engine.sessions.values()][0]
  assert.ok(session !== undefined, 'the turn left a live CLI session')
  engine.onNotice('session/update', {
    sessionId: session.acpSessionId,
    update: {
      sessionUpdate: 'config_option_update',
      configOptions: [
        { id: 'model', category: 'model', name: 'Model', options: [{ id: 'fake-large', name: 'Fake Large' }, { id: 'fake-small', name: 'Fake Small' }] },
        { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'high', options: [{ value: 'xhigh', name: 'XHigh' }, { value: 'high', name: 'High' }, { value: 'medium', name: 'Medium' }, { value: 'low', name: 'Low' }] },
      ],
    },
  })
  // The pump relays the models event asynchronously; wait until the recorded
  // models changed (the update republishes them) instead of asserting on a race.
  let republished
  for (let attempt = 0; attempt < 100; attempt += 1) {
    republished = (await adapter.listModels('local-acp-fake')).find(model => model.id === 'fake-small')
    if (republished !== undefined && republished.reasoning.efforts !== before.reasoning.efforts) break
    await delay(20)
  }
  assert.ok(republished !== undefined && republished.reasoning.efforts !== before.reasoning.efforts, 'the update reached the adapter cache through the pump')
  // fake-small keeps its own three levels: no xhigh is resurrected from the
  // session-wide thought_level options.
  assert.deepEqual(republished.reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high'])
  assert.deepEqual((await adapter.resolveModel('local-acp-fake', 'fake-small')).reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high'])
  // And the shared list still normalizes to weak-to-strong for the model that has it.
  assert.deepEqual((await adapter.resolveModel('local-acp-fake', 'fake-large')).reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh'])
})

test('recordDiscoveredModels normalizes any reverse-ordered reasoning list at the intake', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const reversed = {
    provider: 'local-acp-fake', id: 'm1', name: 'M1',
    reasoning: { efforts: [{ id: 'xhigh', name: 'XHigh' }, { id: 'high', name: 'High' }, { id: 'low', name: 'Low' }] },
  }
  assert.equal(adapter.recordDiscoveredModels('local-acp-fake', [reversed]), true)
  const listed = (await adapter.listModels('local-acp-fake')).find(model => model.id === 'm1')
  assert.deepEqual(listed.reasoning.efforts.map(effort => effort.id), ['low', 'high', 'xhigh'])
  // The cheapest-level contract: the first entry of a normalized list is the weakest.
  const resolved = await adapter.resolveModel('local-acp-fake', 'm1')
  assert.deepEqual(resolved.reasoning.efforts.map(effort => effort.id), ['low', 'high', 'xhigh'])
})

test('acp: meta tools stay out of the reasoning stream, real work and failures stay in', async (t) => {
  const events = []
  const adapter = makeAdapter({ rt: { warn: () => {}, noteLocalAgentEvent: (sessionId, payload) => events.push(payload) } })
  t.after(() => adapter.dispose())
  const out = await collect(adapter.stream(options('s1', [user('m1', 'meta-tools')])))
  assert.equal(out.finish.kind, 'stop')
  // The working action stays visible as an activity line.
  assert.match(out.thinking, /▸ scheduler_create/)
  // Neither meta call is narrated: the successful search_tool and the in-progress
  // use_tool. The failed use_tool keeps exactly one diagnostic line.
  assert.doesNotMatch(out.thinking, /▸ search_tool/)
  assert.equal((out.thinking.match(/use_tool/g) ?? []).length, 1)
  assert.match(out.thinking, /▸ use_tool.*— failed/)
  // The meta calls still reach the live status feed as transient status events,
  // so the activity indicator can whisper without polluting the transcript — but
  // the transient is generic: the query and target a meta call names are the
  // leak this demotion exists to hide, so they stay out of the status feed too.
  const statuses = events.filter(event => event.type === 'status').map(event => event.text)
  assert.ok(statuses.some(text => text === 'Working…'), JSON.stringify(statuses))
  assert.ok(!statuses.some(text => /search_tool|use_tool|schedule_create|dsbot/.test(text ?? '')), JSON.stringify(statuses))
  const activities = events.filter(event => event.type === 'activity').map(event => event.text)
  assert.ok(!activities.some(text => text.startsWith('▸ search_tool')), JSON.stringify(activities))
  // A terminal tool batch resets the live action before answer text or the end of
  // the turn; the only end-of-drain idle report cannot be the first reset.
  const types = events.map(event => event.type)
  const firstIdle = types.indexOf('idle')
  assert.ok(firstIdle !== -1 && firstIdle < types.indexOf('text'), JSON.stringify(events.map(event => [event.type, event.text])))
  assert.ok(types.filter(type => type === 'idle').length >= 2, JSON.stringify(types))
})

test('acp: a team tool call through the dsbot server never doubles into the reasoning stream', async (t) => {
  const events = []
  const adapter = makeAdapter({ rt: { warn: () => {}, noteLocalAgentEvent: (sessionId, payload) => events.push(payload) } })
  t.after(() => adapter.dispose())
  const first = await collect(adapter.stream(options('s1', [user('m1', 'please call-tool now')])))
  assert.equal(first.calls[0]?.name, 'message_bot')
  // The CLI narrated its MCP call (`mcp dsbot message_bot`); the reasoning must not
  // carry it: the real call is already the stream's own tool-call.
  assert.doesNotMatch(first.thinking, /message_bot/)
  // The narration still reaches the live status feed, marked as the team's own.
  const teamLines = events.filter(event => event.type === 'activity' && event.team === true)
  assert.ok(teamLines.length > 0, JSON.stringify(events.map(event => [event.type, event.text])))
  assert.match(teamLines[0].text, /message_bot/)
})

test('resolveModel probes a named model before answering, so a saved effort survives a restart', async (t) => {
  // Before this, the first validation after a restart read no levels at all and
  // DSH refused the Bot's saved effort as unsupported (UNSUPPORTED_REASONING_EFFORT).
  const adapter = makeAdapter({ acpArgs: ['--grok-thoughts'] })
  t.after(() => adapter.dispose())
  assert.equal(adapter.modelCache.has('local-acp-fake'), false)
  const resolved = await adapter.resolveModel('local-acp-fake', 'fake-small')
  assert.ok(resolved.reasoning !== undefined, 'the probe fills the levels before answering')
  assert.deepEqual(resolved.reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high'])
  // 'default' stays lazy: asking for it must not start a CLI.
  const lazy = makeAdapter({ acpArgs: ['--grok-thoughts'] })
  t.after(() => lazy.dispose())
  const plain = await lazy.resolveModel('local-acp-fake', 'default')
  assert.equal(plain.reasoning, undefined)
  assert.equal(lazy.engines.size, 0, 'no CLI starts for the default model card')
})

test('an OpenCode Bot accepts a cold model and thinking level update without a turn', async (t) => {
  const adapter = makeAdapter({ acpArgs: ['--opencode-thoughts'] })
  t.after(() => adapter.dispose())
  const route = 'local-opencode'
  const target = `${route}/fake-large`
  const bot = { id: 'b1', name: 'ProbeBot', model: `${route}/default` }
  const applied = []
  const rt = {
    ctx: { llm: {
      listModels: provider => adapter.listModels(provider),
      resolveModelInfo: (provider, model) => adapter.resolveModel(provider, model),
    } },
    state: { bots: { b1: bot } },
    botOf: id => id === bot.id ? bot : undefined,
    isLocalAgentRef: ref => ref?.startsWith(`${route}/`) === true,
    localAgentModels: provider => adapter.probeModels(provider),
    onLocalAgent: () => true,
    checkPrivacyChange: async () => {},
    chatOf: () => 's1',
    save: async () => {},
  }
  modelsInstall(rt)
  rosterInstall(rt)
  rt.applyModel = async ({ model, effort }) => { applied.push({ model, effort }) }

  await rt.updateBot(bot.id, { model: target, effort: 'high' })
  assert.deepEqual(applied, [{ model: target, effort: 'high' }])
  const catalog = await adapter.probeModels(route)
  assert.deepEqual(catalog.find(entry => entry.id === 'fake-large').reasoning.efforts.map(effort => effort.id), ['low', 'high', 'max'])
  assert.equal(catalog.find(entry => entry.id === 'fake-small').reasoning, undefined)
  await assert.rejects(rt.updateBot(bot.id, { model: `${route}/fake-small`, effort: 'high' }), /has no thinking levels/)
  assert.deepEqual({ model: bot.model, effort: bot.effort }, { model: target, effort: 'high' })
  assert.equal(adapter.live.size, 0)
})

test('an OpenCode live catalog still probes levels for unselected models', async (t) => {
  const adapter = makeAdapter({ acpArgs: ['--opencode-thoughts'] })
  t.after(() => adapter.dispose())
  const provider = 'local-opencode'
  await collect(adapter.stream(options('s1', [user('m1', 'Hello')], { provider })))
  const engine = adapter.live.get('s1').engine
  const peer = engine.peer
  assert.ok(peer)
  assert.equal((await adapter.listModels(provider)).find(entry => entry.id === 'fake-large').reasoning, undefined)
  const model = await adapter.resolveModel(provider, 'fake-large')
  assert.deepEqual(model.reasoning.efforts.map(effort => effort.id), ['low', 'high', 'max'])
  assert.equal(engine.peer, peer)
  assert.equal(engine.sessions.size, 1)
})

test('the OpenCode picker keeps workspace models from the live catalog', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-opencode-workspace-'))
  const adapter = makeAdapter({ cwdFor: async () => cwd, acpArgs: ['--opencode-thoughts', `--opencode-workspace=${cwd}`] })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const provider = 'local-opencode'
  await collect(adapter.stream(options('s1', [user('m1', 'Hello')], { provider })))
  assert.ok((await adapter.listModels(provider)).some(model => model.id === 'project/model'))
  const projectModel = (await adapter.probeModels(provider)).find(model => model.id === 'project/model')
  assert.ok(projectModel, 'the picker must not replace the workspace catalog with the global catalog')
  assert.deepEqual(projectModel.reasoning.efforts.map(effort => effort.id), ['low', 'high', 'max'])
})

test('OpenCode can list workspace models while using CLI default', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-opencode-workspace-'))
  const other = mkdtempSync(join(tmpdir(), 'dsb-opencode-workspace-'))
  const adapter = makeAdapter({ cwdFor: async () => cwd, acpArgs: ['--opencode-thoughts', `--opencode-workspace=${cwd}`] })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true })
    rmSync(other, { recursive: true, force: true })
  })
  const provider = 'local-opencode'
  await collect(adapter.stream(options('s1', [user('m1', 'Hello')], { provider })))
  assert.ok((await adapter.listModels(provider)).some(model => model.id === 'project/model'))
  assert.deepEqual(await adapter.modelsInWorkspace(provider, 'default', cwd), [{ id: 'default' }])
  const listing = await adapter.modelsInWorkspace(provider, 'default', cwd, { discoverDefault: true })
  assert.ok(listing.some(model => model.id === 'project/model'), 'include models advertised by the caller\'s workspace')
  const otherListing = await adapter.modelsInWorkspace(provider, 'default', other, { discoverDefault: true })
  assert.ok(otherListing.some(model => model.id === 'fake-small'))
  assert.ok(!otherListing.some(model => model.id === 'project/model'), 'do not inherit another workspace\'s models')
})

test('OpenCode does not reuse unselected model thinking levels in another workspace', async (t) => {
  const first = mkdtempSync(join(tmpdir(), 'dsb-opencode-workspace-'))
  const second = mkdtempSync(join(tmpdir(), 'dsb-opencode-workspace-'))
  const adapter = makeAdapter({ cwdFor: async id => id === 's1' ? first : second, acpArgs: ['--opencode-thoughts', `--opencode-workspace=${second}`] })
  t.after(async () => {
    await adapter.dispose()
    rmSync(first, { recursive: true, force: true })
    rmSync(second, { recursive: true, force: true })
  })
  const provider = 'local-opencode'
  await collect(adapter.stream(options('s1', [user('m1', 'Hello')], { provider })))
  const firstModel = await adapter.resolveModel(provider, 'fake-large')
  assert.deepEqual(firstModel.reasoning?.efforts.map(effort => effort.id), ['low', 'high', 'max'])

  await collect(adapter.stream(options('s2', [user('m2', 'Hello')], { provider })))
  const secondModel = await adapter.resolveModel(provider, 'fake-large')
  assert.deepEqual(secondModel.reasoning?.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'max'])
})

test('OpenCode CLI-default workspace listings refresh after a live catalog update', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  const provider = 'local-opencode'
  const first = join(tmpdir(), 'first')
  const other = join(tmpdir(), 'other')
  const options = { discoverDefault: true }
  const before = [{ id: 'first/old-model' }]
  const after = [{ id: 'first/new-model' }]
  const unchanged = [{ id: 'other/model' }]
  let current = before
  const probe = t.mock.method(adapter, 'askModels', async (_route, _epoch, cwd, _target, { publishWorkspaceModels }) => {
    const entries = cwd === first ? current : unchanged
    publishWorkspaceModels(new Map([[entries[0].id, []]]))
    return entries
  })

  assert.deepEqual(await adapter.modelsInWorkspace(provider, 'default', first, options), before)
  assert.deepEqual(await adapter.modelsInWorkspace(provider, 'default', other, options), unchanged)
  current = after
  adapter.recordDiscoveredModels(provider, after, { cwd: first, liveModel: after[0].id })
  assert.deepEqual(await adapter.modelsInWorkspace(provider, 'default', first, options), after)
  assert.deepEqual(await adapter.modelsInWorkspace(provider, 'default', other, options), unchanged)
  assert.equal(probe.mock.callCount(), 3)
})

test('a reopened OpenCode Session refreshes probed levels only in its workspace', async (t) => {
  const first = mkdtempSync(join(tmpdir(), 'dsb-opencode-workspace-'))
  const second = mkdtempSync(join(tmpdir(), 'dsb-opencode-workspace-'))
  const marker = join(first, 'extra-level')
  const provider = 'local-opencode'
  const model = 'fake-large'
  const adapter = makeAdapter({ cwdFor: async () => first, acpArgs: [
    '--opencode-thoughts', `--opencode-workspace=${first}`, `--opencode-extra-level-file=${marker}`,
  ] })
  t.after(async () => {
    await adapter.dispose()
    rmSync(first, { recursive: true, force: true })
    rmSync(second, { recursive: true, force: true })
  })
  const efforts = models => models.find(entry => entry.id === model)?.reasoning?.efforts.map(effort => effort.id)
  const original = ['low', 'high', 'max']
  const updated = ['low', 'medium', 'high', 'max']
  assert.deepEqual(efforts(await adapter.modelsInWorkspace(provider, model, first)), original)
  assert.deepEqual(efforts(await adapter.modelsInWorkspace(provider, model, second)), original)
  await collect(adapter.stream(options('s1', [user('m1', 'Hello')], { provider, model })))
  await adapter.closeSession('s1')
  writeFileSync(marker, '')
  await collect(adapter.stream(options('s1', [user('m2', 'Hello again')], { provider, model })))
  assert.deepEqual(efforts(await adapter.listModels(provider)), updated)
  assert.deepEqual(efforts(await adapter.modelsInWorkspace(provider, model, first)), updated)
  assert.deepEqual(efforts(await adapter.modelsInWorkspace(provider, model, second)), original)
})

test('updateBot validates OpenCode thinking levels in the Bot’s own workspace', async (t) => {
  const first = mkdtempSync(join(tmpdir(), 'dsb-opencode-workspace-'))
  const second = mkdtempSync(join(tmpdir(), 'dsb-opencode-workspace-'))
  const provider = 'local-opencode'
  const model = `${provider}/fake-large`
  const a = { id: 'a', sessionId: 'a', name: 'First', workDir: first, model }
  const b = { id: 'b', sessionId: 'b', name: 'Second', workDir: second, model }
  const bots = { a, b }
  const adapter = makeAdapter({ cwdFor: async id => bots[id].workDir, acpArgs: ['--opencode-thoughts', `--opencode-workspace=${second}`] })
  t.after(async () => {
    await adapter.dispose()
    rmSync(first, { recursive: true, force: true })
    rmSync(second, { recursive: true, force: true })
  })
  await collect(adapter.stream(options('a', [user('m1', 'Hello')], { provider })))
  await collect(adapter.stream(options('b', [user('m2', 'Hello')], { provider })))
  const last = await adapter.resolveModel(provider, 'fake-large')
  assert.ok(last.reasoning?.efforts.some(effort => effort.id === 'medium'))
  const selected = []
  const rt = {
    ctx: {
      llm: {
        listModels: route => adapter.listModels(route),
        resolveModelInfo: (route, id) => adapter.resolveModel(route, id),
      },
      sessionController: {
        async selectModel({ sessionId, provider, model, reasoningEffort }) {
          assert.ok((await adapter.listModels(provider)).some(entry => entry.id === model))
          const info = await adapter.resolveModel(provider, model)
          assert.ok(info.reasoning?.efforts.some(effort => effort.id === reasoningEffort))
          selected.push({ sessionId, reasoningEffort })
        },
      },
    },
    state: { bots },
    botOf: id => bots[id],
    isLocalAgentRef: ref => ref?.startsWith(`${provider}/`) === true,
    localAgentWorkspaceModels: (route, id, cwd) => adapter.modelsInWorkspace(route, id, cwd),
    withLocalAgentWorkspaceModels: (...args) => adapter.withWorkspaceModels(...args),
    onLocalAgent: () => true,
    checkPrivacyChange: async () => {},
    chatOf: id => id,
    groupSessionsOf: () => [],
    save: async () => {},
  }
  modelsInstall(rt)
  rosterInstall(rt)
  await assert.rejects(rt.updateBot(a.id, { effort: 'medium' }), /Thinking level medium is not available/)
  assert.equal(a.effort, undefined)
  const { engine, engineSession } = adapter.live.get('a')
  adapter.recordDiscoveredModels(provider, engine.discoveredModels(engineSession), { cwd: first })
  await rt.updateBot(b.id, { model, effort: 'medium' })
  assert.equal(b.effort, 'medium')
  assert.deepEqual(selected, [{ sessionId: 'b', reasoningEffort: 'medium' }])
  assert.equal(await rt.desiredEffort(b, model), 'medium')
})

test('updateBot can move to a folder and select its workspace-only OpenCode model', async (t) => {
  const first = mkdtempSync(join(tmpdir(), 'dsb-opencode-workspace-'))
  const second = mkdtempSync(join(tmpdir(), 'dsb-opencode-workspace-'))
  const provider = 'local-opencode'
  const bot = { id: 'a', sessionId: 'a', name: 'First', workDir: first, model: `${provider}/fake-large` }
  const adapter = makeAdapter({ cwdFor: async () => first, acpArgs: ['--opencode-thoughts', `--opencode-workspace=${second}`] })
  t.after(async () => {
    await adapter.dispose()
    rmSync(first, { recursive: true, force: true })
    rmSync(second, { recursive: true, force: true })
  })
  await collect(adapter.stream(options('a', [user('m1', 'Hello')], { provider, model: 'fake-large' })))
  const applied = []
  const handoffs = []
  const saves = []
  const rt = {
    ctx: {
      llm: { listModels: route => adapter.listModels(route) },
      sessionController: {
        async selectModel({ sessionId, provider, model, reasoningEffort }) {
          assert.ok((await adapter.listModels(provider)).some(entry => entry.id === model), `${model} is missing from the Session workspace`)
          applied.push({ sessionId, model, reasoningEffort })
        },
      },
    },
    state: { bots: { a: bot } },
    botOf: () => bot,
    isLocalAgentRef: ref => ref?.startsWith(`${provider}/`) === true,
    localAgentWorkspaceModels: (route, id, cwd) => adapter.modelsInWorkspace(route, id, cwd),
    localAgentSessionCwd: (id, route) => adapter.sessionCwd(id, route),
    withLocalAgentWorkspaceModels: (...args) => adapter.withWorkspaceModels(...args),
    onLocalAgent: () => true,
    checkPrivacyChange: async () => {},
    cleanWorkDir: async dir => dir,
    chatOf: id => id,
    groupSessionsOf: () => [],
    save: async () => { saves.push({ ...bot }) },
    followFolder: async owner => { handoffs.push(owner) },
  }
  modelsInstall(rt)
  rosterInstall(rt)
  const model = `${provider}/project/model`
  await assert.rejects(rt.updateBot(bot.id, { workDir: second, model, effort: 'medium' }), /Thinking level medium is not available/)
  assert.equal(bot.workDir, first)
  assert.equal(bot.model, `${provider}/fake-large`)
  assert.deepEqual(saves, [])
  await rt.updateBot(bot.id, { workDir: second, model, effort: 'high' })
  assert.equal(saves[0].workDir, second)
  assert.equal(saves[0].model, model)
  assert.equal(saves[0].effort, 'high')
  assert.deepEqual(applied, [])
  assert.deepEqual(handoffs, [{ botId: bot.id }])
})

test('OpenCode retries a model probe discarded after a workspace race', async (t) => {
  const first = mkdtempSync(join(tmpdir(), 'dsb-opencode-workspace-'))
  const second = mkdtempSync(join(tmpdir(), 'dsb-opencode-workspace-'))
  const adapter = makeAdapter({ cwdFor: async () => first, acpArgs: ['--opencode-thoughts'] })
  t.after(async () => {
    await adapter.dispose()
    rmSync(first, { recursive: true, force: true })
    rmSync(second, { recursive: true, force: true })
  })
  const provider = 'local-opencode'
  await collect(adapter.stream(options('s1', [user('m1', 'Hello')], { provider })))
  const { engine, engineSession } = adapter.live.get('s1')
  const listed = engine.discoveredModels(engineSession)
  const add = engine.probeWorkers.add.bind(engine.probeWorkers)
  let race = true
  t.mock.method(engine.probeWorkers, 'add', worker => {
    if (race) {
      race = false
      const probe = worker.probeOnOwnPeer.bind(worker)
      t.mock.method(worker, 'probeOnOwnPeer', async args => {
        const reply = await probe(args)
        adapter.recordDiscoveredModels(provider, listed, { cwd: second })
        adapter.recordDiscoveredModels(provider, listed, { cwd: first })
        return reply
      })
    }
    return add(worker)
  })
  await adapter.resolveModel(provider, 'fake-large')
  const model = await adapter.resolveModel(provider, 'fake-large')
  assert.deepEqual(model.reasoning?.efforts.map(effort => effort.id), ['low', 'high', 'max'])
})

test('OpenCode probes an uninspected model after the catalog probe times out', async (t) => {
  const adapter = makeAdapter({ acpArgs: ['--opencode-thoughts', '--opencode-probe-timeout'] })
  t.after(() => adapter.dispose())
  const provider = 'local-opencode'
  const catalog = await adapter.probeModels(provider)
  assert.equal(catalog.find(entry => entry.id === 'fake-large').reasoning, undefined)
  const model = await adapter.resolveModel(provider, 'fake-large')
  assert.deepEqual(model.reasoning?.efforts.map(effort => effort.id), ['low', 'high', 'max'])
  adapter.dropModelCache(provider)
  const [, concurrent] = await Promise.all([adapter.probeModels(provider), adapter.resolveModel(provider, 'fake-large')])
  assert.deepEqual(concurrent.reasoning?.efforts.map(effort => effort.id), ['low', 'high', 'max'])
})

test('the loopback bridge carries the DSH schedule tools alongside the team tools', async (t) => {
  const ctx = fakeContext()
  // A custom agent holds its route whether or not a CLI is on this machine, so the
  // adapter registers synchronously regardless of what the scan finds.
  const rt = {
    ctx,
    state: { bots: {}, localAgents: { custom: [{ id: 'x', name: 'X', command: process.execPath, args: [] }], sessions: {} } },
    teamTools: [{ name: 'message_bot' }, { name: 'bot_remember' }, { name: 'group_schedule_create' }],
    warn() {},
    save: async () => {},
  }
  installLocalAgents(rt)
  t.after(() => ctx.dispose())
  const adapter = ctx.adapters?.[0]?.adapter
  assert.ok(adapter !== undefined, 'the local-agent adapter registered')
  const given = ['message_bot', 'group_schedule_create', 'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit', 'bash', 'read_file', 'delegate_work']
    .map(name => ({ name, description: name, parameters: { type: 'object', properties: {} } }))
  const bridged = adapter.deps.toolsFor({ tools: given }).map(tool => tool.name)
  // DSH's schedule tools cross: without them the CLI only has its native scheduler.
  for (const name of ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']) {
    assert.ok(bridged.includes(name), `${name} bridged`)
  }
  assert.ok(bridged.includes('message_bot'), 'team tools cross')
  assert.ok(bridged.includes('group_schedule_create'), 'the scoped group schedule tool crosses as a team tool')
  assert.ok(!adapter.deps.toolsFor({ tools: given.filter(tool => tool.name !== 'group_schedule_create') })
    .some(tool => tool.name === 'group_schedule_create'), 'a CLI outside the group does not get the tool')
  // The harness's own tools and unlisted Bot-side tools stay out.
  for (const name of ['bash', 'read_file', 'delegate_work']) {
    assert.ok(!bridged.includes(name), `${name} stays out`)
  }
})

test('clearing reasoningEffort restores ACP thought_level after session/load and Host restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-effort-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  for (const [tag, extra] of [['bare', []], ['with-options', ['--load-thought-level']]]) {
    const records = {}
    const stateFile = join(dir, `${tag}.json`)
    const args = ['--thought-levels', `--state-file=${stateFile}`, ...extra]
    const first = makeAdapter({ records, acpArgs: args })
    const second = makeAdapter({ records, acpArgs: args })
    t.after(async () => {
      await first.dispose()
      await second.dispose()
    })

    const t1 = await collect(first.stream(options('s1', [user('m1', 'show-state')], { reasoningEffort: 'high' })))
    assert.match(t1.text, /effort: high/)
    assert.equal(records.s1?.defaultEffort, 'medium')
    assert.equal(records.s1?.effort, 'high')
    await first.dispose()

    const t2 = await collect(second.stream(options('s1', [user('m1', 'show-state'), user('m2', 'show-state')])))
    assert.match(t2.text, /effort: medium/)
    assert.equal(records.s1?.defaultEffort, 'medium')
    assert.equal(records.s1?.effort, undefined)

    const t3 = await collect(second.stream(options('s1', [user('m1', 'show-state'), user('m2', 'show-state'), user('m3', 'show-state')], { reasoningEffort: 'low' })))
    assert.match(t3.text, /effort: low/)
    await second.closeSession('s1')

    const t4 = await collect(second.stream(options('s1', [user('m1', 'show-state'), user('m2', 'show-state'), user('m3', 'show-state'), user('m4', 'show-state')])))
    assert.match(t4.text, /effort: medium/)
    assert.equal(records.s1?.effort, undefined)
  }
})

test('legacy ACP agents switch models via session/set_model and fail on unknown models', async (t) => {
  const records = {}
  const adapter = makeAdapter({ records, acpArgs: ['--legacy-models'] })
  t.after(() => adapter.dispose())

  const probed = await adapter.probeModels('local-acp-fake')
  assert.ok(probed.some(model => model.id === 'legacy-fast'))

  const turn1 = await collect(adapter.stream(options('s1', [user('m1', 'show-state')], { model: 'legacy-fast' })))
  assert.match(turn1.text, /model: legacy-fast/)

  await adapter.closeSession('s1')
  const turn2 = await collect(adapter.stream(options('s1', [user('m1', 'show-state'), user('m2', 'show-state')], { model: 'legacy-fast' })))
  assert.match(turn2.text, /model: legacy-fast/)

  await assert.rejects(
    collect(adapter.stream(options('s2', [user('m1', 'show-state')], { model: 'legacy-missing' }))),
    err => err?.code === 'LOCAL_AGENT_MODEL',
  )
})

function catalogRetryEngine(t, { reply = { configOptions: [], models: { availableModels: [] } }, switchError, retryDelay } = {}) {
  const engine = new AcpEngine('local-acp-fake', { name: 'Fake ACP', sessionPerProcess: true }, { catalogRetryDelayMs: retryDelay ?? 0 })
  const workers = []
  const spawnWorker = engine.spawnWorker.bind(engine)
  t.mock.method(engine, 'spawnWorker', (...args) => {
    const worker = spawnWorker(...args)
    const requests = []
    const peer = new JsonRpcPeer(request => {
      requests.push(request)
      const { id, method, params } = request
      let response
      if (method === 'session/new') response = { result: { ...reply, sessionId: 'fresh' } }
      else if (method === 'session/load') response = { result: { ...reply, sessionId: params.sessionId } }
      else if (method === 'session/set_config_option' || method === 'session/set_model') {
        response = switchError === undefined ? { result: {} } : { error: switchError }
      } else throw new Error(`Unexpected ACP request: ${method}`)
      peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id, ...response }))
    })
    worker.caps.mcpMode = 'http'
    worker.peer = peer
    worker.ensure = async () => peer
    workers.push({ requests, peer })
    return worker
  })
  t.after(() => engine.close())
  return { engine, workers }
}

const unknownCatalogModel = { code: -32602, message: 'Unknown model ID: alpha' }

test('ACP empty catalog recovery respects peer and retained-entry pins', async (t) => {
  const { engine, workers } = catalogRetryEngine(t, { switchError: unknownCatalogModel })
  await engine.open('session', { cwd: tmpdir() })

  for (const pin of [{ expectedPeer: workers[0].peer }, { expectedRetainedEntry: {} }]) {
    await assert.rejects(engine.open('session', { cwd: tmpdir(), model: 'alpha', ...pin }), { code: 'LOCAL_AGENT_PEER_MISMATCH' })
  }
  assert.equal(workers.length, 1)
  assert.equal(workers[0].peer.closeError, undefined)
})

for (const action of ['abort', 'forget', 'close']) {
  test(`ACP empty catalog backoff is cancelled by ${action}`, { timeout: 5_000 }, async (t) => {
    const { engine, workers } = catalogRetryEngine(t, { switchError: unknownCatalogModel, retryDelay: 30_000 })
    const controller = new AbortController()
    const cancelled = new Error('Opening cancelled')
    const { promise: detached, resolve: markDetached } = Promise.withResolvers()
    const opening = engine.open('session', {
      cwd: tmpdir(), model: 'alpha', signal: controller.signal,
      mcp: { url: 'http://127.0.0.1:1/mcp', token: 'fixture' },
      onAttach: meta => { if (meta === undefined) markDetached() },
    })
    const rejected = assert.rejects(opening, action === 'abort' ? cancelled : { code: 'LOCAL_AGENT_EXIT' })
    await Promise.race([detached, opening])
    assert.ok(workers[0].peer.closeError, 'the rejected worker is closed before backoff')
    if (action === 'abort') controller.abort(cancelled)
    if (action === 'forget') engine.forget('session')
    if (action === 'close') await engine.close()
    await rejected
    assert.equal(workers.length, 1)
  })
}

test('ACP empty catalog preserves model-switch authentication errors without a legacy fallback', async (t) => {
  for (const switchError of [
    { code: -32602, message: 'Login required' },
    { code: -32602, message: 'Request refused', data: { error: { code: 'auth_failed' } } },
  ]) {
    const { engine, workers } = catalogRetryEngine(t, { switchError })
    await assert.rejects(engine.open('session', { cwd: tmpdir(), model: 'alpha' }), switchError)
    assert.equal(workers.length, 1)
    assert.deepEqual(workers[0].requests.map(request => request.method), ['session/new', 'session/set_config_option'])
  }
})

test('ACP session/load can omit its catalog and still accept a model switch', async (t) => {
  const { engine, workers } = catalogRetryEngine(t, { reply: {} })
  const resumed = await engine.open('session', { cwd: tmpdir(), model: 'alpha', resumeId: 'previous', resumeOnly: true })
  assert.equal(resumed.resumed, true)
  assert.equal(resumed.acpSessionId, 'previous')
  assert.equal(workers.length, 1)
  assert.deepEqual(workers[0].requests.map(({ method, params }) => [method, params.sessionId, params.value]), [
    ['session/load', 'previous', undefined],
    ['session/set_config_option', 'previous', 'alpha'],
  ])
})

test('ACP advertised model catalog keeps an unknown-model refusal without retry', async (t) => {
  const { engine, workers } = catalogRetryEngine(t, {
    reply: { models: { availableModels: [{ modelId: 'beta', name: 'Beta' }] } },
    switchError: unknownCatalogModel,
  })
  await assert.rejects(engine.open('session', { cwd: tmpdir(), model: 'alpha' }), { code: 'LOCAL_AGENT_MODEL', message: /pick another model/i })
  assert.equal(workers.length, 1)
})

test('ACP worker keeps the model config protocol after a rejected switch with no known variants', async (t) => {
  const { engine, workers } = catalogRetryEngine(t, {
    reply: { configOptions: [{ id: 'mode', category: 'mode', currentValue: 'ask' }] },
    switchError: unknownCatalogModel,
  })
  engine.remember({ configOptions: [{ id: 'model', category: 'model', currentValue: 'beta' }] })
  const session = await engine.open('session', { cwd: tmpdir() })
  await assert.rejects(engine.workerOf(session).setOption(session, 'model', 'alpha'), unknownCatalogModel)
  assert.deepEqual(workers[0].requests.map(request => request.method), ['session/new', 'session/set_config_option'])
})

test('switching ACP models resets effort tracking cleanly and ignores unapplied efforts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-model-effort-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const records = {}
  const stateFile = join(dir, 'state.json')
  const adapter = makeAdapter({ records, acpArgs: ['--thought-levels', '--load-thought-level', '--model-resets-thought', `--state-file=${stateFile}`] })
  t.after(() => adapter.dispose())

  const t1 = await collect(adapter.stream(options('s1', [user('m1', 'show-state')], { model: 'fake-large', reasoningEffort: 'high' })))
  assert.match(t1.text, /effort: high/)
  assert.equal(records.s1?.defaultEffort, 'medium')
  assert.equal(records.s1?.effort, 'high')

  const t2 = await collect(adapter.stream(options('s1', [user('m1', 'show-state'), user('m2', 'show-state')], { model: 'fake-small', reasoningEffort: 'high' })))
  assert.match(t2.text, /effort: high/)
  assert.equal(records.s1?.defaultEffort, 'low')
  assert.equal(records.s1?.effort, 'high')

  const t3 = await collect(adapter.stream(options('s1', [user('m1', 'show-state'), user('m2', 'show-state'), user('m3', 'show-state')], { model: 'fake-small' })))
  assert.match(t3.text, /effort: low/)
  assert.equal(records.s1?.defaultEffort, 'low')
  assert.equal(records.s1?.effort, undefined)

  const t4 = await collect(adapter.stream(options('s1', [user('m1', 'show-state'), user('m2', 'show-state'), user('m3', 'show-state'), user('m4', 'show-state')], { model: 'fake-small', reasoningEffort: 'bogus' })))
  assert.match(t4.text, /effort: low/)
  assert.equal(records.s1?.effort, undefined)
})

test('ACP compaction clears persisted effort so Host restart reapplies reasoningEffort cleanly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-compact-effort-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const records = {}
  const stateFile = join(dir, 'state.json')
  const args = ['--thought-levels', `--state-file=${stateFile}`]
  const first = makeAdapter({ records, acpArgs: args })
  const second = makeAdapter({ records, acpArgs: args })
  t.after(async () => {
    await first.dispose()
    await second.dispose()
  })

  const t1 = await collect(first.stream(options('s1', [user('m1', 'show-state')], { reasoningEffort: 'high' })))
  assert.match(t1.text, /effort: high/)
  assert.equal(records.s1?.effort, 'high')

  const compacted = await first.compact('s1')
  assert.equal(compacted, 'done')
  assert.equal(records.s1?.effort, undefined)
  await first.dispose()

  const t2 = await collect(second.stream(options('s1', [user('m1', 'show-state'), user('m2', 'show-state')], { reasoningEffort: 'high' })))
  assert.match(t2.text, /effort: high/)
  assert.equal(records.s1?.effort, 'high')
})

test('resuming an ACP session keeps its saved defaultEffort over another workspace default for the same model', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-ws-effort-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const lowWs = join(dir, 'low-ws')
  const normalWs = join(dir, 'normal-ws')
  mkdirSync(lowWs, { recursive: true })
  mkdirSync(normalWs, { recursive: true })
  const records = {}
  const stateFile = join(dir, 'state.json')
  const args = ['--thought-levels', '--load-thought-level', '--preserve-thought-on-model', `--state-file=${stateFile}`]
  const cwdFor = async id => (id === 'sA' ? lowWs : normalWs)
  const first = makeAdapter({ records, acpArgs: args, cwdFor })
  const second = makeAdapter({ records, acpArgs: args, cwdFor })
  t.after(async () => {
    await first.dispose()
    await second.dispose()
  })

  const a1 = await collect(first.stream(options('sA', [user('m1', 'show-state')], { model: 'fake-large', reasoningEffort: 'high' })))
  assert.match(a1.text, /effort: high/)
  assert.equal(records.sA?.defaultEffort, 'low')
  assert.equal(records.sA?.effort, 'high')
  await first.dispose()

  const b1 = await collect(second.stream(options('sB', [user('m1', 'show-state')], { model: 'fake-large' })))
  assert.match(b1.text, /effort: medium/)
  assert.equal(records.sB?.defaultEffort, 'medium')

  const a2 = await collect(second.stream(options('sA', [user('m1', 'show-state'), user('m2', 'show-state')], { model: 'fake-large' })))
  assert.match(a2.text, /effort: low/)
  assert.equal(records.sA?.defaultEffort, 'low')
  assert.equal(records.sA?.effort, undefined)
})

function makeMemoryAttachments(entries = {}) {
  return {
    async readImage(ref) {
      const entry = entries[ref.attachmentId]
      if (entry === undefined) throw new Error(`missing image ${ref.attachmentId}`)
      if (entry instanceof Error) throw entry
      return { ref: { ...ref, mediaType: entry.mediaType ?? ref.mediaType }, data: entry.data }
    },
    imageHostPath(ref) {
      return entries[ref.attachmentId]?.hostPath
    },
  }
}

const imageMsg = (id, text, ref, { offloaded = false } = {}) => ({
  id,
  role: 'user',
  content: [
    ...(text === undefined ? [] : [{ type: 'text', text }]),
    { type: 'image', attachment: ref, ...(offloaded ? { offloaded: true } : {}) },
  ],
  source: { kind: 'user' },
})

test('codex receives image blocks on first replay turn, delta turn, and image-only turns', async (t) => {
  const pngBytes = Buffer.from([137, 80, 78, 71, 1, 2, 3, 4])
  const jpgBytes = Buffer.from([255, 216, 255, 5, 6, 7])
  const pngRef = { attachmentId: 'att-png', mediaType: 'image/png', bytes: pngBytes.length, width: 1, height: 1, name: 'photo.png' }
  const jpgRef = { attachmentId: 'att-jpg', mediaType: 'image/jpeg', bytes: jpgBytes.length, width: 2, height: 2 }
  const adapter = makeAdapter({
    attachments: makeMemoryAttachments({
      'att-png': { mediaType: 'image/png', data: pngBytes },
      'att-jpg': { mediaType: 'image/jpeg', data: jpgBytes },
    }),
  })
  t.after(() => adapter.dispose())

  const first = await collect(adapter.stream(options('s1', [imageMsg('m1', 'describe this', pngRef)], { provider: 'local-codex-cli', model: 'gpt-5.1-codex' })))
  assert.equal(first.finish?.kind, 'stop')
  assert.match(first.text, new RegExp(`data:image/png;base64,${pngBytes.toString('base64')}`))

  const second = await collect(adapter.stream(options('s1', [imageMsg('m1', 'describe this', pngRef), imageMsg('m2', undefined, jpgRef)], { provider: 'local-codex-cli', model: 'gpt-5.1-codex' })))
  assert.equal(second.finish?.kind, 'stop')
  assert.match(second.text, new RegExp(`data:image/jpeg;base64,${jpgBytes.toString('base64')}`))
})

test('codex retries an unsent image prompt after a secret change closes the bridge', async (t) => {
  const records = {}
  const reading = Promise.withResolvers()
  const image = Promise.withResolvers()
  const bytes = Buffer.from([137, 80, 78, 71, 1, 2, 3, 4])
  const ref = { attachmentId: 'att-secret-change', mediaType: 'image/png', bytes: bytes.length, width: 1, height: 1 }
  let secrets = { DSH_SECRET_ENV_PROBE: 'scoped-test-value' }
  const adapter = makeAdapter({
    records,
    attachments: { readImage: () => { reading.resolve(); return image.promise } },
    secretEnvForSession: () => secrets,
  })
  t.after(() => adapter.dispose())
  const route = { provider: 'local-codex-cli' }
  const messages = [user('m1', 'hello')]
  await collect(adapter.stream(options('s1', messages, route)))
  const request = options('s1', [...messages, imageMsg('m2', 'describe this', ref)], route)
  const pending = collect(adapter.stream(request))
  const rejected = assert.rejects(pending, { code: 'LOCAL_AGENT_EXIT' })
  await reading.promise
  secrets = {}
  await adapter.secretsChanged()
  image.resolve({ ref, data: bytes })
  await rejected
  assert.equal(records.s1.handedId, 'm1')

  const retried = await collect(adapter.stream(request))
  assert.match(retried.text, new RegExp(`data:image/png;base64,${bytes.toString('base64')}`))
  assert.equal(records.s1.handedId, 'm2')
})

test('claude receives Anthropic base64 image blocks for text+image and image-only turns', async (t) => {
  const pngBytes = Buffer.from([137, 80, 78, 71, 9, 8, 7, 6])
  const pngRef = { attachmentId: 'att-c1', mediaType: 'image/png', bytes: pngBytes.length, width: 1, height: 1 }
  const adapter = makeAdapter({
    attachments: makeMemoryAttachments({ 'att-c1': { mediaType: 'image/png', data: pngBytes } }),
  })
  t.after(() => adapter.dispose())

  const first = await collect(adapter.stream(options('s1', [imageMsg('m1', 'check screenshot', pngRef)], { provider: 'local-claude-code', model: 'sonnet' })))
  assert.equal(first.finish?.kind, 'stop')
  assert.match(first.text, new RegExp(`"mediaType":"image/png".*"data":"${pngBytes.toString('base64')}"`))

  const second = await collect(adapter.stream(options('s1', [imageMsg('m1', 'check screenshot', pngRef), imageMsg('m2', undefined, pngRef)], { provider: 'local-claude-code', model: 'sonnet' })))
  assert.equal(second.finish?.kind, 'stop')
  assert.match(second.text, new RegExp(`"data":"${pngBytes.toString('base64')}"`))
})

test('ClaudeEngine.steer unwraps block arrays and strings without double-wrapping', async (t) => {
  const pngBytes = Buffer.from([137, 80, 78, 71, 9, 8, 7, 6])
  const pngRef = { attachmentId: 'att-c-steer', mediaType: 'image/png', bytes: pngBytes.length, width: 1, height: 1 }
  const adapter = makeAdapter({
    attachments: makeMemoryAttachments({ 'att-c-steer': { mediaType: 'image/png', data: pngBytes } }),
  })
  t.after(() => adapter.dispose())

  // Put Claude into a running/suspended turn (`session.running === true`) via permission wait,
  // then send a text+image follow-up so sendInput steers via ClaudeEngine.steer(session, blocks).
  const first = await collect(adapter.stream(options('c-steer-img', [user('m1', 'ask-claude-perm')], { provider: 'local-claude-code', model: 'sonnet' })))
  assert.equal(first.finish?.kind, 'tool-calls')
  const steeredImg = await collect(adapter.stream(options('c-steer-img', [
    user('m1', 'ask-claude-perm'),
    imageMsg('m2', 'steer with image', pngRef),
  ], { provider: 'local-claude-code', model: 'sonnet' })))
  assert.equal(steeredImg.finish?.kind, 'stop')
  assert.match(steeredImg.text, /^ok: steer with image/)
  assert.match(steeredImg.text, new RegExp(`"mediaType":"image/png".*"data":"${pngBytes.toString('base64')}"`))

  // Plain-text follow-up while suspended/running also passes blocks through sendInput.
  const askText = await collect(adapter.stream(options('c-steer-txt', [user('m1', 'ask-claude-perm')], { provider: 'local-claude-code', model: 'sonnet' })))
  assert.equal(askText.finish?.kind, 'tool-calls')
  const steeredText = await collect(adapter.stream(options('c-steer-txt', [
    user('m1', 'ask-claude-perm'),
    user('m2', 'steer text only'),
  ], { provider: 'local-claude-code', model: 'sonnet' })))
  assert.equal(steeredText.finish?.kind, 'stop')
  assert.equal(steeredText.text, 'ok: steer text only')

  // Direct string steer via ClaudeEngine.steer keeps working as well.
  const live = adapter.live.get('c-steer-txt')
  await live.engine.steer(live.engineSession, 'direct string steer')
  const evs = []
  while (true) {
    const ev = await live.next()
    evs.push(ev)
    if (ev.type === 'done' || ev.type === 'error') break
  }
  assert.equal(evs.filter(ev => ev.type === 'text').map(ev => ev.text).join(''), 'ok: direct string steer')
})

test('acp receives {type:"image", mimeType, data} when promptCapabilities.image is true', async (t) => {
  const webpBytes = Buffer.from([82, 73, 70, 70, 1, 2, 3])
  const ref = { attachmentId: 'att-a1', mediaType: 'image/webp', bytes: webpBytes.length, width: 1, height: 1 }
  const adapter = makeAdapter({
    attachments: makeMemoryAttachments({ 'att-a1': { mediaType: 'image/webp', data: webpBytes } }),
  })
  t.after(() => adapter.dispose())

  const first = await collect(adapter.stream(options('s1', [imageMsg('m1', 'look', ref)])))
  assert.equal(first.finish?.kind, 'stop')
  assert.match(first.text, new RegExp(`"mimeType":"image/webp","data":"${webpBytes.toString('base64')}"`))

  const second = await collect(adapter.stream(options('s1', [imageMsg('m1', 'look', ref), imageMsg('m2', undefined, ref)])))
  assert.equal(second.finish?.kind, 'stop')
  assert.match(second.text, new RegExp(`"mimeType":"image/webp","data":"${webpBytes.toString('base64')}"`))
})

test('acp without image capability degrades image to text and updates resolveModel inputModalities', async (t) => {
  const pngBytes = Buffer.from([137, 80, 78, 71, 4, 5, 6])
  const ref = { attachmentId: 'att-noimg', mediaType: 'image/png', bytes: pngBytes.length, width: 10, height: 20, name: 'shot.png' }
  const adapter = makeAdapter({
    acpArgs: ['--no-image'],
    attachments: makeMemoryAttachments({
      'att-noimg': { mediaType: 'image/png', data: pngBytes, hostPath: '/tmp/host-shot.png' },
    }),
    fs: { processPathFromHostPath: p => p.replace('/tmp/', '/guest/') },
  })
  t.after(() => adapter.dispose())

  // Before any CLI starts, resolveModel must stay fast/lazy and optimistic.
  const before = await adapter.resolveModel('local-acp-fake', 'default')
  assert.deepEqual(before.inputModalities, ['text', 'image'])
  assert.equal(adapter._spawned.length, 0)

  // First turn sees promptCapabilities.image === false and must degrade instead of sending an invalid image block (-32602).
  const first = await collect(adapter.stream(options('s1', [imageMsg('m1', 'what is this?', ref)])))
  assert.equal(first.finish?.kind, 'stop')
  assert.doesNotMatch(first.text, /"mimeType"/)
  assert.match(first.text, /what is this\?/)

  // Once known, resolveModel excludes 'image' so host OCR takes over on subsequent turns.
  const after = await adapter.resolveModel('local-acp-fake', 'default')
  assert.deepEqual(after.inputModalities, ['text'])
})

test('offloaded or unreadable images degrade cleanly without calling readImage on offloaded blocks', async (t) => {
  let reads = 0
  const ref1 = { attachmentId: 'att-off', mediaType: 'image/png', bytes: 12, width: 2, height: 2, name: 'old.png' }
  const ref2 = { attachmentId: 'att-err', mediaType: 'image/png', bytes: 12, width: 2, height: 2, name: 'broken.png' }
  const adapter = makeAdapter({
    attachments: {
      async readImage(ref) {
        reads += 1
        throw new Error(`read failed for ${ref.attachmentId}`)
      },
    },
  })
  t.after(() => adapter.dispose())

  const out = await collect(adapter.stream(options('s1', [
    imageMsg('m1', 'check both', ref1, { offloaded: true }),
    imageMsg('m2', 'and this', ref2),
  ], { provider: 'local-codex-cli', model: 'gpt-5.1-codex' })))
  assert.equal(out.finish?.kind, 'stop')
  assert.equal(reads, 1)
  assert.doesNotMatch(out.text, /images=/)
})

test('replay drops images outside the replay window without reading their attachments', async (t) => {
  const readIds = []
  const pngBytes = Buffer.from([137, 80, 78, 71, 1, 2, 3])
  const oldRef = { attachmentId: 'att-too-old', mediaType: 'image/png', bytes: pngBytes.length, width: 1, height: 1 }
  const recentRef = { attachmentId: 'att-recent', mediaType: 'image/png', bytes: pngBytes.length, width: 1, height: 1 }
  const adapter = makeAdapter({
    attachments: {
      async readImage(ref) {
        readIds.push(ref.attachmentId)
        return { ref, data: pngBytes }
      },
    },
  })
  t.after(() => adapter.dispose())

  const msgs = [
    imageMsg('m0', 'ancient image', oldRef),
    ...Array.from({ length: 13 }, (_, i) => user(`m${i + 1}`, `turn ${i + 1}`)),
    { id: 'answered', role: 'assistant', content: [{ type: 'text', text: 'Earlier requests completed.' }] },
    imageMsg('m14', 'latest image', recentRef),
  ]
  const out = await collect(adapter.stream(options('s1', msgs, { provider: 'local-codex-cli', model: 'gpt-5.1-codex' })))
  assert.equal(out.finish?.kind, 'stop')
  assert.deepEqual(readIds, ['att-recent'])
})

test('AcpEngine cwdPerProcess does not close a worker while another open is in-flight or a non-ephemeral session shared it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-acp-worker-'))
  const dirA = join(dir, 'ws-a')
  const dirHold = join(dir, 'ws-hold')
  const dirRace = join(dir, 'ws-race')
  const dirFailOne = join(dir, 'ws-fail-one')
  const dirFailBoth = join(dir, 'ws-fail-both')
  for (const d of [dirA, dirHold, dirRace, dirFailOne, dirFailBoth]) mkdirSync(d, { recursive: true })

  const script = `
    let buf = '', next = 0
    const held = [], race = [], failBoth = []
    const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => {
      buf += chunk
      let i
      while ((i = buf.indexOf('\\n')) !== -1) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
        if (!line) continue
        const { id, method, params = {} } = JSON.parse(line)
        if (method === 'initialize') {
          send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } }, authMethods: [] } })
        } else if (method === 'session/new') {
          const cwd = String(params.cwd || '')
          if (cwd.endsWith('ws-hold')) { held.push(id); continue }
          if (cwd.endsWith('ws-fail-one')) {
            send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'not signed in' } })
            continue
          }
          if (cwd.endsWith('ws-fail-both')) {
            failBoth.push(id)
            if (failBoth.length === 2) {
              for (const reqId of failBoth.splice(0)) {
                send({ jsonrpc: '2.0', id: reqId, error: { code: -32000, message: 'both failed' } })
              }
            }
            continue
          }
          if (cwd.endsWith('ws-race')) {
            race.push(id)
            if (race.length === 2) {
              const [firstId, secondId] = race
              send({ jsonrpc: '2.0', id: firstId, error: { code: -32000, message: 'first failed' } })
              setTimeout(() => send({ jsonrpc: '2.0', id: secondId, result: { sessionId: 'acp-race-2', configOptions: [] } }), 30)
            }
            continue
          }
          send({ jsonrpc: '2.0', id, result: { sessionId: 'acp-' + (++next), configOptions: [] } })
        } else if (method === 'session/close') {
          send({ jsonrpc: '2.0', id, result: {} })
          if (held.length > 0) {
            const heldId = held.shift()
            setTimeout(() => send({ jsonrpc: '2.0', id: heldId, result: { sessionId: 'acp-' + (++next), configOptions: [] } }), 250)
          }
        } else if (id !== undefined) {
          send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } })
        }
      }
    })
  `
  const engine = new AcpEngine('local-cursor-agent', {
    name: 'Cursor',
    kind: 'acp',
    cwdPerProcess: true,
    command: process.execPath,
    args: ['-e', script],
  }, { findExecutable: p => p })
  const children = new Set()
  const waitExited = child => (child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('worker child did not exit')), 2_000)
      child.once('close', () => { clearTimeout(timer); resolve() })
    }))
  const origSpawnWorker = engine.spawnWorker.bind(engine)
  engine.spawnWorker = (key) => {
    const worker = origSpawnWorker(key)
    const origEnsure = worker.ensure.bind(worker)
    worker.ensure = async () => {
      try {
        return await origEnsure()
      } finally {
        if (worker.child) children.add(worker.child)
      }
    }
    return worker
  }
  t.after(async () => {
    await engine.close()
    await Promise.all([...children].map(child => waitExited(child).catch(() => {})))
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  // Case 1: first ephemeral session closes while a second ephemeral open on the same worker is still pending.
  const s1 = await engine.open('side-1', { cwd: dirA, ephemeral: true })
  const worker = engine.workerOf(s1)
  const p2 = engine.open('side-2', { cwd: dirHold, ephemeral: true })
  while ((worker.peer?.pending?.size ?? 0) < 1) await new Promise(resolve => setTimeout(resolve, 10))
  await engine.closeSession(s1)
  const s2 = await p2
  assert.ok(s2.acpSessionId)
  await engine.closeSession(s2)
  assert.equal(engine.workers.size, 0)

  // Case 2: a non-ephemeral session shares an existing ephemeral worker and keeps it reusable after closing.
  const s3 = await engine.open('side-3', { cwd: dirA, ephemeral: true })
  const sharedWorker = engine.workerOf(s3)
  const p4 = engine.open('main-4', { cwd: dirA, ephemeral: false })
  await engine.closeSession(s3)
  const s4 = await p4
  assert.equal(engine.workerOf(s4), sharedWorker)
  await engine.closeSession(s4)
  assert.equal(engine.workers.size, 1)

  // Case 3: concurrent opens on a fresh cwd worker where the first fails must not kill the second in-flight open.
  const pFail = engine.open('race-1', { cwd: dirRace })
  const pOk = engine.open('race-2', { cwd: dirRace })
  await assert.rejects(pFail, /first failed/)
  const sOk = await pOk
  assert.equal(sOk.acpSessionId, 'acp-race-2')

  // Case 4: a single failed session/new cleans up the placeholder, removes the worker, and terminates its child.
  const beforeFailOne = new Set(children)
  await assert.rejects(engine.open('fail-1', { cwd: dirFailOne }), /not signed in/)
  assert.equal(engine.workers.has(dirFailOne), false)
  engine.forget('fail-1')
  const failOneChildren = [...children].filter(child => !beforeFailOne.has(child))
  assert.equal(failOneChildren.length, 1)
  await waitExited(failOneChildren[0])

  // Case 5: concurrent opens on a fresh worker that all fail clean up the worker and terminate its child.
  const beforeFailBoth = new Set(children)
  const [rA, rB] = await Promise.allSettled([
    engine.open('fail-both-1', { cwd: dirFailBoth }),
    engine.open('fail-both-2', { cwd: dirFailBoth }),
  ])
  assert.equal(rA.status, 'rejected')
  assert.equal(rB.status, 'rejected')
  assert.equal(engine.workers.has(dirFailBoth), false)
  const failBothChildren = [...children].filter(child => !beforeFailBoth.has(child))
  assert.equal(failBothChildren.length, 1)
  await waitExited(failBothChildren[0])
})

test('AcpEngine cwdPerProcess retires workers when concurrent opens fail after forget or ephemeral close', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-acp-retire-'))
  const dirForget = join(dir, 'ws-forget')
  const dirEph = join(dir, 'ws-eph')
  const dirInFlightForget = join(dir, 'ws-inflight-forget')
  for (const d of [dirForget, dirEph, dirInFlightForget]) mkdirSync(d, { recursive: true })

  // Deterministic fake ACP worker controlled via session/new order per workspace:
  // - ws-forget: 1st session/new succeeds; 2nd session/new delays 80ms then fails.
  // - ws-eph: 1st session/new succeeds; 2nd session/new holds until session/close completes, then fails.
  // - ws-inflight-forget: 1st session/new delays 80ms then succeeds (caller forgets while in flight).
  const script = `
    let buf = '', next = 0
    const counts = Object.create(null)
    let heldEphFail
    const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => {
      buf += chunk
      let i
      while ((i = buf.indexOf('\\n')) !== -1) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
        if (!line) continue
        const { id, method, params = {} } = JSON.parse(line)
        if (method === 'initialize') {
          send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } }, authMethods: [] } })
        } else if (method === 'session/new') {
          const cwd = String(params.cwd || '')
          counts[cwd] = (counts[cwd] || 0) + 1
          const n = counts[cwd]
          if (cwd.endsWith('ws-forget')) {
            if (n === 1) send({ jsonrpc: '2.0', id, result: { sessionId: 'acp-f-' + (++next), configOptions: [] } })
            else setTimeout(() => send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'second open failed' } }), 80)
          } else if (cwd.endsWith('ws-eph')) {
            if (n === 1) send({ jsonrpc: '2.0', id, result: { sessionId: 'acp-e-' + (++next), configOptions: [] } })
            else heldEphFail = id
          } else if (cwd.endsWith('ws-inflight-forget')) {
            setTimeout(() => send({ jsonrpc: '2.0', id, result: { sessionId: 'acp-i-' + (++next), configOptions: [] } }), 80)
          } else {
            send({ jsonrpc: '2.0', id, result: { sessionId: 'acp-' + (++next), configOptions: [] } })
          }
        } else if (method === 'session/close') {
          send({ jsonrpc: '2.0', id, result: {} })
          if (heldEphFail !== undefined) {
            const failId = heldEphFail
            heldEphFail = undefined
            setTimeout(() => send({ jsonrpc: '2.0', id: failId, error: { code: -32000, message: 'promoted open failed' } }), 30)
          }
        } else if (id !== undefined) {
          send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } })
        }
      }
    })
  `
  const engine = new AcpEngine('local-cursor-agent', {
    name: 'Cursor',
    kind: 'acp',
    cwdPerProcess: true,
    command: process.execPath,
    args: ['-e', script],
  }, { findExecutable: p => p })
  const children = new Set()
  const waitExited = child => (child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('worker child did not exit')), 2_000)
      child.once('close', () => { clearTimeout(timer); resolve() })
    }))
  const origSpawnWorker = engine.spawnWorker.bind(engine)
  engine.spawnWorker = (key) => {
    const worker = origSpawnWorker(key)
    const origEnsure = worker.ensure.bind(worker)
    worker.ensure = async () => {
      try {
        return await origEnsure()
      } finally {
        if (worker.child) children.add(worker.child)
      }
    }
    return worker
  }
  t.after(async () => {
    await engine.close()
    await Promise.all([...children].map(child => waitExited(child).catch(() => {})))
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  // Case A: persistent s1 is forgotten while s2's newSession is in-flight; when s2 then fails,
  // the now-empty worker must retire and exit rather than leaking forever.
  const s1 = await engine.open('persist-1', { cwd: dirForget, ephemeral: false })
  const workerA = engine.workerOf(s1)
  const childA = workerA.child
  const p2 = engine.open('persist-2', { cwd: dirForget, ephemeral: false })
  while ((workerA.peer?.pending?.size ?? 0) < 1) await new Promise(resolve => setTimeout(resolve, 10))
  engine.forget('persist-1')
  assert.equal(engine.workers.has(dirForget), true, 'worker stays alive while s2 is still opening')
  await assert.rejects(p2, /second open failed/)
  assert.equal(engine.workers.has(dirForget), false, 'worker is removed once the last in-flight open fails')
  await waitExited(childA)

  // Case B: ephemeral s1 creates a worker, non-ephemeral s2 shares it and starts opening,
  // s1 closes before s2 settles, and s2 then fails; keepWarm must not have been set prematurely.
  const e1 = await engine.open('eph-1', { cwd: dirEph, ephemeral: true })
  const workerB = engine.workerOf(e1)
  const childB = workerB.child
  const pPromoted = engine.open('main-promote', { cwd: dirEph, ephemeral: false })
  while ((workerB.peer?.pending?.size ?? 0) < 1) await new Promise(resolve => setTimeout(resolve, 10))
  await engine.closeSession(e1)
  await assert.rejects(pPromoted, /promoted open failed/)
  assert.equal(engine.workers.has(dirEph), false, 'ephemeral worker is removed when the non-ephemeral open fails')
  await waitExited(childB)

  // Case C: forgetting a session while its only open is still in-flight rejects that open
  // and retires the worker without leaking the process.
  const beforeC = new Set(children)
  const pForgotten = engine.open('inflight-1', { cwd: dirInFlightForget, ephemeral: false })
  while (engine.workers.get(dirInFlightForget)?.peer?.pending?.size !== 1) await new Promise(resolve => setTimeout(resolve, 10))
  engine.forget('inflight-1')
  await assert.rejects(pForgotten, /session closed while opening/)
  assert.equal(engine.workers.has(dirInFlightForget), false)
  const childC = [...children].find(child => !beforeC.has(child))
  assert.ok(childC)
  await waitExited(childC)
})

test('desktop CLI sign-in errors include the executable used by each running engine', { skip: process.platform !== 'win32' }, async (t) => {
  // The test engines start the fake CLI scripts with Node.
  await refreshSearchDirs({ force: true, scanBundled: () => ({ claude: process.execPath, codex: process.execPath }) })
  t.after(() => refreshSearchDirs({ force: true, scanBundled: () => ({}) }))
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  for (const [provider, driver, suffix] of [['local-claude-code', ClaudeEngine, ''], ['local-codex-cli', CodexEngine, ' login']]) {
    t.mock.method(driver.prototype, 'prompt', () => { throw new Error('Login required') })
    const command = `& '${process.execPath.replaceAll("'", "''")}'${suffix}`
    await assert.rejects(collect(adapter.stream(options(provider, [user('m1', 'hello')], { provider }))), err => {
      assert.equal(err.code, 'LOCAL_AGENT_SIGNIN')
      assert.ok(err.message.includes(`Sign in with: ${command}.`), err.message)
      return true
    })
  }
})

test('Claude reports a local agent exit when closed during executable discovery', async () => {
  const lookup = Promise.withResolvers()
  const engine = new ClaudeEngine('local-claude-code', ENGINES['local-claude-code'], { findExecutable: () => lookup.promise })
  const opening = engine.open('s1', {})
  await engine.close()
  lookup.resolve(process.execPath)
  await assert.rejects(opening, { code: 'LOCAL_AGENT_EXIT' })
})

test('Codex reports a local agent exit when closed during executable discovery', async (t) => {
  const lookup = Promise.withResolvers()
  const engine = new CodexEngine('local-codex-cli', {
    name: 'Codex', command: process.execPath, args: [FIXTURES.codex],
  }, { findExecutable: () => lookup.promise })
  t.after(() => engine.close())
  const starting = engine.ensure()
  await engine.close()
  lookup.resolve(process.execPath)
  await assert.rejects(starting, { code: 'LOCAL_AGENT_EXIT' })
  assert.equal(engine.child, undefined)
  assert.equal(engine.peer, undefined)
})

for (const [label, detail, code, status] of [
  ['policy enum', { message: 'Request declined', codexErrorInfo: 'usagePolicyViolation' }, 'INPUT_CONTENT_BLOCKED'],
  ['tagged policy enum', { message: 'Request declined', codexErrorInfo: { usagePolicyViolation: {} } }, 'INPUT_CONTENT_BLOCKED'],
  ['documented policy enum', { message: 'Request declined', codexErrorInfo: 'misalignmentPolicyViolation' }, 'INPUT_CONTENT_BLOCKED'],
  ['non-refusal policy enum', { message: 'Request declined', codexErrorInfo: 'policyCapacityUnavailable' }, 'LOCAL_AGENT_ERROR'],
  ['nested code', { message: 'Request declined', error: { code: 'usage_policy_violation' } }, 'INPUT_CONTENT_BLOCKED'],
  ['additional details', { message: 'Request declined', additionalDetails: 'Your prompt was rejected due to our content policy.' }, 'INPUT_CONTENT_BLOCKED'],
  ['nested 403', { message: 'Your prompt was rejected due to our content policy.', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 403 } } }, 'LOCAL_AGENT_ERROR', 403],
  ['direct 500', { message: 'Your prompt was rejected due to our content policy.', httpStatusCode: 500 }, 'LOCAL_AGENT_ERROR', 500],
]) {
  test(`Codex completed failure preserves ${label}`, async (t) => {
    const adapter = makeAdapter({ codexArgs: ['--turn-error', JSON.stringify(detail)] })
    t.after(() => adapter.dispose())
    const stream = adapter.stream(options('s1', [user('m1', 'hello')], { provider: 'local-codex-cli' }))
    await assert.rejects(collect(stream), error => {
      assert.equal(error.code, code)
      assert.equal(error.failure?.status, status)
      return true
    })
  })
}

test('ACP classifies a definite input policy block at the source', async (t) => {
  const text = 'Your prompt was rejected due to our content policy.'
  for (const [detail, code] of [
    [{ message: text }, 'INPUT_CONTENT_BLOCKED'],
    [{ message: text, code: 'invalid_request_error', status: 400 }, 'INPUT_CONTENT_BLOCKED'],
    [{ error: { type: 'usage_policy_violation', message: 'Request refused' } }, 'INPUT_CONTENT_BLOCKED'],
    [{ code: 'content_filter', message: 'Request refused', status: 400 }, 'INPUT_CONTENT_BLOCKED'],
    [{ code: 'content_filter', message: text, status: 403 }, 'content_filter'],
    [{ code: 'invalid_request_error', message: 'Unsupported parameter content_filter', status: 400 }, 'invalid_request_error'],
  ]) {
    const adapter = makeAdapter()
    t.after(() => adapter.dispose())
    const peer = new JsonRpcPeer(request => peer.handleLine(JSON.stringify({
      jsonrpc: '2.0', id: request.id, error: { code: -32603, message: 'Internal error', data: detail },
    })))
    adapter.engine('local-acp-fake').prompt = () => peer.request('session/prompt', {})
    await assert.rejects(collect(adapter.stream(options('s1', [user('m1', 'hello')]))), { code })
  }
})

test('ACP upstream error data preserves code, detail and status (#1806)', async (t) => {
  const detail = "This request was blocked by Factory's usage policy check."
  const generic = 'The worker could not finish this request.'
  const cases = [
    { data: { status: 403, code: 'content_policy_rejected', detail }, code: 'content_policy_rejected', text: detail, status: 403 },
    { data: { status: 403, error: { code: 'content_policy_rejected', message: detail } }, code: 'content_policy_rejected', text: detail, status: 403 },
    { data: { error: { status: 403, code: 'content_policy_rejected', message: 'Request rejected', detail } }, code: 'content_policy_rejected', text: detail, status: 403 },
    { data: { message: 'Login required', code: 'auth_failed', status: 401 }, code: 'LOCAL_AGENT_SIGNIN', text: 'Login required', status: 401 },
    { data: { detail: 'Rate limit reached', code: 'rate_limit_exceeded', status: 429 }, code: 'LOCAL_AGENT_QUOTA', text: 'Rate limit reached', status: 429 },
    ...['This request exceeded the allowed usage policy limits.', 'This request contains too many tokens prohibited by policy.', 'Unauthorized content was rejected.'].flatMap(text => ['detail', 'message'].map(field => ({
      data: { status: 403, code: 'content_policy_rejected', [field]: text }, code: 'content_policy_rejected', text, status: 403,
    }))),
    { data: { code: 'context_length_exceeded', detail: 'Request rejected' }, code: 'CONTEXT_WINDOW_EXCEEDED', text: 'Request rejected' },
    { outerCode: 'auth_failed', code: 'LOCAL_AGENT_SIGNIN', text: 'Internal error' },
    { outerCode: 'rate_limit_exceeded', code: 'LOCAL_AGENT_QUOTA', text: 'Internal error' },
    { outerCode: 'NO_ADAPTER', code: 'LOCAL_AGENT_MISSING', text: 'Internal error' },
    { outerCode: 'auth_failed', data: { code: 'upstream_failure', detail }, code: 'upstream_failure', text: detail },
    { outerCode: 'rate_limit_exceeded', data: { code: 'upstream_failure', detail }, code: 'upstream_failure', text: detail },
    { message: 'Unauthorized content was rejected.', data: { status: 403, code: 'content_policy_rejected' }, code: 'content_policy_rejected', text: 'Unauthorized content was rejected.', status: 403 },
    { data: { status: 504, code: 'deadline_exceeded', detail: 'The upstream service timed out.' }, code: 'deadline_exceeded', text: 'The upstream service timed out.', status: 504 },
    { outerCode: 'deadline_exceeded', code: 'deadline_exceeded', text: 'Internal error' },
    ...['auth_failed', 'unauthorized', 'unauthenticated', 'authentication_failed', 'not_logged_in'].map(code => ({
      data: { code }, code: 'LOCAL_AGENT_SIGNIN', text: 'Internal error',
    })),
    ...['rate_limit_exceeded', 'quota_exceeded', 'insufficient_quota', 'usage_limit_exceeded'].map(code => ({
      data: { code }, code: 'LOCAL_AGENT_QUOTA', text: 'Internal error',
    })),
    ...[
      ['Prompt is too long', 'CONTEXT_WINDOW_EXCEEDED'],
      ['Login required', 'LOCAL_AGENT_SIGNIN'],
      ['Rate limit reached', 'LOCAL_AGENT_QUOTA'],
    ].flatMap(([text, code]) => [
      { data: { detail: text }, code, text },
      { data: { error: { message: text } }, code, text },
    ]),
    ...[
      ['Login required', 'LOCAL_AGENT_SIGNIN'],
      ['Rate limit reached', 'LOCAL_AGENT_QUOTA'],
      ['Prompt is too long', 'CONTEXT_WINDOW_EXCEEDED'],
    ].map(([message, code]) => ({ message, data: { detail }, code, text: detail })),
    { data: { code: '', detail: generic }, code: 'LOCAL_AGENT_ERROR', text: generic },
    { data: { code: 403, detail: generic }, code: 'LOCAL_AGENT_ERROR', text: generic },
    { data: { code: '  ', detail: generic, status: 999 }, code: 'LOCAL_AGENT_ERROR', text: generic },
    { data: null, code: 'LOCAL_AGENT_ERROR', text: 'Internal error (JSON-RPC -32603)' },
    { data: {}, code: 'LOCAL_AGENT_ERROR', text: 'Internal error (JSON-RPC -32603)' },
  ]
  for (const [index, entry] of cases.entries()) {
    await t.test(`upstream data case ${index + 1}`, async (t) => {
      const adapter = makeAdapter()
      t.after(() => adapter.dispose())
      const peer = new JsonRpcPeer(request => peer.handleLine(JSON.stringify({
        jsonrpc: '2.0', id: request.id,
        error: { code: entry.outerCode ?? -32603, message: entry.message ?? 'Internal error', data: entry.data },
      })))
      adapter.engine('local-acp-fake').prompt = () => peer.request('session/prompt', {})
      await assert.rejects(collect(adapter.stream(options('s1', [user('m1', 'hello')]))), err => {
        assert.equal(err.code, entry.code)
        assert.ok(err.message.includes(entry.text), err.message)
        assert.equal(err.failure.status, entry.status)
        return true
      })
    })
  }
})

test('ACP errors with numeric, empty or object codes keep their message and get a string code (#1777)', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  await assert.rejects(
    collect(adapter.stream(options('s1', [user('m1', 'rpc-error-number')]))),
    err => err.code === 'LOCAL_AGENT_ERROR' && /approval was cancelled \(JSON-RPC -32603\)/.test(err.message),
  )
  await assert.rejects(
    collect(adapter.stream(options('s2', [user('m1', 'rpc-error-empty')]))),
    err => err.code === 'LOCAL_AGENT_ERROR' && /empty code/.test(err.message),
  )
  await assert.rejects(
    collect(adapter.stream(options('s3', [user('m1', 'rpc-error-object')]))),
    err => err.code === 'LOCAL_AGENT_ERROR' && /"reason":"stopped"/.test(err.message) && !/\[object Object\]/.test(err.message),
  )
})


test('stream reports live thoughts, tool activities and end-of-stream idle to the turn tracker', async (t) => {
  const seen = []
  const records = {}
  const adapter = makeAdapter({
    records,
    rt: { warn: () => {}, noteLocalAgentEvent: (sessionId, event) => seen.push([sessionId, event.type, event.text ?? null, event.team === true]) },
  })
  t.after(() => adapter.dispose())
  const out = await collect(adapter.stream(options('s1', [user('m1', 'inspect files')])))
  assert.equal(out.finish.kind, 'stop')
  assert.deepEqual(seen, [
    ['s1', 'thought', 'thought about: The conversation so far (oldest first):\n', false],
    ['s1', 'activity', '▸ Read src/a.js', false],
    ['s1', 'activity', '▸ Run `npm test`', false],
    ['s1', 'text', 'ok: The conversation so far (oldest first):\n\nUser: inspect files', false],
    ['s1', 'idle', null, false],
  ])
  // A request DS Bot makes for itself never reports live turn activity.
  seen.length = 0
  assert.equal(await adapter.compact('s1'), 'done')
  assert.deepEqual(seen, [])
})

test('stream reports idle in finally when a consumer terminates the generator early', async (t) => {
  const seen = []
  const adapter = makeAdapter({
    rt: { warn: () => {}, noteLocalAgentEvent: (sessionId, event) => seen.push([sessionId, event.type, event.text ?? null]) },
  })
  t.after(() => adapter.dispose())
  const gen = adapter.stream(options('s1', [user('m1', 'inspect files')]))
  for await (const chunk of gen) {
    if (chunk.type === 'reasoning-delta' && chunk.text.includes('Read src/a.js')) break
  }
  assert.equal(seen.some(([, type, text]) => type === 'activity' && text === '▸ Read src/a.js'), true)
  assert.deepEqual(seen.at(-1), ['s1', 'idle', null])
})

test('Devin and Cursor recorded ACP team-MCP streams emit only team-marked activities', async (t) => {
  const seen = []
  const adapter = makeAdapter({
    rt: { warn: () => {}, noteLocalAgentEvent: (sessionId, event) => seen.push([sessionId, event.type, event.text ?? null, event.team === true]) },
  })
  t.after(() => adapter.dispose())
  const devin = await collect(adapter.stream(options('s1', [user('m1', 'devin-team')])))
  assert.equal(devin.calls[0]?.name, 'message_bot')
  assert.deepEqual(seen.filter(([, type]) => type === 'activity' || type === 'status'), [
    ['s1', 'activity', '▸ Calling message_bot from dsbot', true],
  ])
  assert.deepEqual(seen.at(-1), ['s1', 'idle', null, false])

  seen.length = 0
  const cursor = await collect(adapter.stream(options('s2', [user('m1', 'team-permission')])))
  assert.equal(cursor.calls[0]?.name, 'message_bot')
  assert.deepEqual(seen.filter(([, type]) => type === 'activity' || type === 'status'), [
    ['s2', 'activity', '▸ dsbot: message_bot', true],
  ])
  assert.deepEqual(seen.at(-1), ['s2', 'idle', null, false])
})

test('codex app-server ignores non-tool items and unwraps shell -lc wrappers', () => {
  assert.equal(unwrapShellCommand('/bin/zsh -lc pwd'), 'pwd')
  assert.equal(unwrapShellCommand('/bin/zsh -lc "python3 -c \'print(\\"hi\\")\'"'), 'python3 -c \'print("hi")\'')
  assert.equal(unwrapShellCommand(['/bin/bash', '-lc', 'git status -sb']), 'git status -sb')
  const engine = new CodexEngine('local-codex-cli', { name: 'Codex' }, { findExecutable: () => undefined })
  const thread = engine.threadFor('s1')
  thread.threadId = 't1'
  const pushed = []
  thread.push = event => pushed.push(event)
  engine.onNotice('item/started', { threadId: 't1', turnId: 'u1', item: { type: 'userMessage', text: 'hi' } })
  engine.onNotice('item/started', { threadId: 't1', turnId: 'u1', item: { type: 'developerMessage', text: 'sys' } })
  engine.onNotice('item/started', { threadId: 't1', turnId: 'u1', item: { type: 'agentMessage', text: '' } })
  engine.onNotice('item/started', { threadId: 't1', turnId: 'u1', item: { type: 'commandExecution', command: '/bin/zsh -lc pwd' } })
  engine.onNotice('item/completed', { threadId: 't1', turnId: 'u1', item: { type: 'agentMessage', text: 'done' } })
  assert.deepEqual(pushed, [
    { type: 'activity', text: '▸ pwd', turnId: 'u1' },
    { type: 'text', text: 'done', turnId: 'u1' },
  ])
})

test('claude: meta tools stay out of the reasoning stream, real work stays visible', async (t) => {
  const events = []
  const adapter = makeAdapter({ rt: { warn: () => {}, noteLocalAgentEvent: (sessionId, payload) => events.push(payload) } })
  t.after(() => adapter.dispose())
  const out = await collect(adapter.stream(options('c1', [user('m1', 'meta-claude')], { provider: 'local-claude-code' })))
  assert.equal(out.finish.kind, 'stop')
  assert.doesNotMatch(out.thinking, /search_tool/)
  assert.doesNotMatch(out.thinking, /use_tool/)
  assert.match(out.thinking, /▸ Read/)
  assert.match(out.thinking, /▸ Write/)
  // Demoted meta calls whisper a generic transient: the raw tool name and the
  // query it ran are exactly what this demotion exists to hide.
  const statuses = events.filter(event => event.type === 'status').map(event => event.text)
  assert.ok(statuses.some(text => text === 'Working…'), JSON.stringify(statuses))
  assert.ok(!statuses.some(text => /search_tool|use_tool/.test(text ?? '')), JSON.stringify(statuses))
})

test('codex app-server: discovery items become transient status, dsbot calls keep the team mark', () => {
  const engine = new CodexEngine('local-codex-cli', { name: 'Codex' }, { findExecutable: () => undefined })
  const thread = engine.threadFor('s1')
  thread.threadId = 't1'
  const pushed = []
  thread.push = event => pushed.push(event)
  // A meta tool on another server is discovery plumbing: transient, no activity line.
  engine.onNotice('item/started', { threadId: 't1', turnId: 'u1', item: { type: 'mcpToolCall', server: 'grok', tool: 'search_tool' } })
  engine.onNotice('item/started', { threadId: 't1', turnId: 'u1', item: { type: 'mcpToolCall', server: 'grok', tool: 'use_tool' } })
  // A call on the team's own server keeps the team mark so the drain never doubles it.
  engine.onNotice('item/started', { threadId: 't1', turnId: 'u1', item: { type: 'mcpToolCall', server: 'dsbot', tool: 'schedule_create' } })
  // Real work stays a visible activity line.
  engine.onNotice('item/started', { threadId: 't1', turnId: 'u1', item: { type: 'mcpToolCall', server: 'grok', tool: 'read_file' } })
  assert.deepEqual(pushed, [
    { type: 'status', text: 'Working…', turnId: 'u1' },
    { type: 'status', text: 'Working…', turnId: 'u1' },
    { type: 'activity', text: '▸ schedule_create', turnId: 'u1', team: true },
    { type: 'activity', text: '▸ read_file', turnId: 'u1' },
  ])
})

test('acp: when session/load fails and falls back to session/new, adapter replays history and instructions and resets stale context', async (t) => {
  const record = join(mkdtempSync(join(tmpdir(), 'dsb-acp-resume-drop-')), 'prompts.jsonl')
  t.after(() => rmSync(dirname(record), { recursive: true, force: true }))
  const records = {}
  const messages = [
    system('sys', 'You are Kai. Team memory: user prefers pnpm.'),
    user('m1', 'Earlier task: fix auth token refresh'),
    { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Checked src/auth.js and found the expiry check.' }] },
  ]
  const first = makeAdapter({ records })
  try {
    await collect(first.stream(options('s1', messages)))
  } finally {
    await first.dispose()
  }
  const priorId = records.s1.cliSessionId
  assert.ok(priorId?.startsWith('acp-'))
  // Simulate stale compaction count / context from the previous CLI session.
  records.s1 = { ...records.s1, compactions: 3, context: { used: 140_000, size: 200_000 } }

  const warnings = []
  const second = makeAdapter({
    records,
    acpArgs: ['--fail-load', '--record', record],
    rt: { warn: (...args) => warnings.push(args.join(' ')) },
  })
  t.after(() => second.dispose())
  const out = await collect(second.stream(options('s1', [...messages, user('m2', 'Now update the test too')])))
  assert.equal(out.finish?.kind, 'stop')
  const calls = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const promptText = calls.at(-1).params.prompt.map(block => block.text ?? '').join('\n')
  assert.match(promptText, /The team instructions for this conversation:\nYou are Kai\. Team memory: user prefers pnpm\./)
  // The ACP prompt is where the bridge rules live: the team instructions gain the
  // DS Bot working rules exactly once — never duplicated by replay assembly, and
  // only because ACP has no native system channel of its own.
  assert.match(promptText, /## Working inside DS Bot/, 'ACP prompt: bridge rules ride inside the prompt')
  assert.match(promptText, /schedule_create \/ schedule_list \/ schedule_view \/ schedule_edit/, 'ACP prompt: the dsbot schedule tools are named')
  const ruleOccurrences = promptText.split('## Working inside DS Bot').length - 1
  assert.equal(ruleOccurrences, 1, 'ACP prompt: bridge rules appear exactly once, never doubled by replay')
  assert.match(promptText, /The conversation so far \(oldest first\):/)
  assert.match(promptText, /User: Earlier task: fix auth token refresh/)
  assert.match(promptText, /You: Checked src\/auth\.js and found the expiry check\./)
  assert.match(promptText, /User: Now update the test too\n\n\[Current input\]/)
  assert.doesNotMatch(promptText, /User: Earlier task[^\n]*\n\n\[Current input\]/)
  assert.equal(records.s1.handedId, 'm2')
  assert.equal(records.s1.compactions ?? 0, 0)
  assert.ok(warnings.some(line => line.includes('did not resume session')), warnings.join('\n'))
})

test('codex: when thread/resume fails and falls back to thread/start, adapter sends developerInstructions and replays history', async (t) => {
  const record = join(mkdtempSync(join(tmpdir(), 'dsb-codex-resume-drop-')), 'params.jsonl')
  t.after(() => rmSync(dirname(record), { recursive: true, force: true }))
  const records = {}
  const messages = [
    system('sys', 'You are Kai. Team memory: always run lint.'),
    user('m1', 'We are refactoring src/cache.js'),
    { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Proposed option A and option B.' }] },
  ]
  const first = makeAdapter({ records, codexArgs: ['--record', record] })
  try {
    await collect(first.stream(options('s1', messages, { provider: 'local-codex-cli', model: 'gpt-5.1-codex' })))
  } finally {
    await first.dispose()
  }
  const priorThreadId = records.s1.cliSessionId
  assert.ok(priorThreadId)

  const second = makeAdapter({ records, codexArgs: ['--fail-resume', '--record', record] })
  t.after(() => second.dispose())
  const out = await collect(second.stream(options('s1', [...messages, user('m2', 'Go with option B')], { provider: 'local-codex-cli', model: 'gpt-5.1-codex' })))
  assert.equal(out.finish?.kind, 'stop')

  const calls = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const starts = calls.filter(call => call.method === 'thread/start')
  const resumes = calls.filter(call => call.method === 'thread/resume')
  const turns = calls.filter(call => call.method === 'turn/start')
  assert.equal(resumes.length, 1, 'must attempt thread/resume first')
  assert.equal(starts.length, 2, 'must fall back to a new thread/start')
  assert.ok(starts[1].params.developerInstructions.startsWith('You are Kai. Team memory: always run lint.'), 'fallback thread/start must carry developerInstructions')
  const secondInput = turns.at(-1).params.input.map(block => block.text ?? '').join('\n')
  assert.match(secondInput, /The conversation so far \(oldest first\):/)
  assert.match(secondInput, /We are refactoring src\/cache\.js/)
  assert.match(secondInput, /Proposed option A and option B\./)
  assert.match(secondInput, /User: Go with option B\n\n\[Current input\]/)
  assert.doesNotMatch(secondInput, /User: We are refactoring[^\n]*\n\n\[Current input\]/)
  assert.equal(records.s1.handedId, 'm2')
})

test('replay keeps full group memory snapshot and assistant tool-call markers, and digest keeps newest messages', async (t) => {
  const record = join(mkdtempSync(join(tmpdir(), 'dsb-acp-replay-')), 'prompts.jsonl')
  t.after(() => rmSync(dirname(record), { recursive: true, force: true }))
  const adapter = makeAdapter({ acpArgs: ['--record', record] })
  t.after(() => adapter.dispose())
  const longGroupMem = `## Group memory\n${'Remember project milestone detail. '.repeat(120)}TAIL_MARKER`
  assert.ok(longGroupMem.length > 3_500)
  const msgs = [
    system('sys', 'You are Kai.'),
    { id: 'gm', role: 'user', content: [{ type: 'text', text: longGroupMem }], source: { kind: 'ds-bot-group-memory' } },
    user('u1', 'Inspect auth.js'),
    { id: 'a1', role: 'assistant', content: [{ type: 'tool-call', id: 'tc1', name: 'read_file', arguments: { path: 'src/auth.js' } }] },
    toolResult('t1', 'tc1', 'file contents here'),
    { id: 'clock', role: 'user', content: [{ type: 'text', text: 'Current time: 10:00' }], source: { kind: 'runtime-context' } },
    user('u2', 'What did we read?'),
  ]
  const out = await collect(adapter.stream(options('s1', msgs)))
  assert.equal(out.finish?.kind, 'stop')
  const calls = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const promptText = calls.at(-1).params.prompt.map(block => block.text ?? '').join('\n')
  assert.match(promptText, /TAIL_MARKER/, 'group memory snapshot must not be clipped at 2,000 chars')
  assert.match(promptText, /\[tool: read_file\(src\/auth\.js\)\]/, 'assistant tool calls must appear in replay')
  assert.doesNotMatch(promptText, /Current time: 10:00/, 'stale runtime-context clock messages should not waste replay budget')

  const many = Array.from({ length: 60 }, (_, i) => user(`d${i}`, `msg-${i} ${'x'.repeat(250)}`))
  const digest = await collect(adapter.stream(options('s2', many, { purpose: 'compaction' })))
  assert.match(digest.text, /msg-59/, 'compaction digest must keep newest messages')
  assert.doesNotMatch(digest.text, /msg-0 /, 'compaction digest should drop oldest messages past 8KB budget')
})

test('failed CLI resume preserves a >2000-char request followed by a clock message, bounds memory updates, and rejects dropped resume during maintenance', async (t) => {
  const record = join(mkdtempSync(join(tmpdir(), 'dsb-acp-clock-replay-')), 'prompts.jsonl')
  t.after(() => rmSync(dirname(record), { recursive: true, force: true }))
  const records = {}
  const first = makeAdapter({ records })
  try {
    await collect(first.stream(options('s1', [system('sys', 'You are Kai.'), user('m1', 'hello')])))
  } finally {
    await first.dispose()
  }

  const longReq = `${'Detailed change request. '.repeat(110)}DO_NOT_TOUCH_PROD_TAIL`
  assert.ok(longReq.length > 2_500)
  const manyUpdates = Array.from({ length: 30 }, (_, i) => ({
    id: `mu-${i}`,
    role: 'user',
    content: [{ type: 'text', text: `Memory update #${i}: ${'m'.repeat(1_500)}` }],
    source: { kind: 'ds-bot-memory-update' },
  }))
  const second = makeAdapter({ records, acpArgs: ['--fail-load', '--record', record] })
  t.after(() => second.dispose())
  const out = await collect(second.stream(options('s1', [
    system('sys', 'You are Kai.'),
    user('m1', 'hello'),
    ...manyUpdates,
    user('m2', longReq),
    { id: 'clk', role: 'user', content: [{ type: 'text', text: 'Current time: 14:30' }], source: { kind: 'runtime-context' } },
  ])))
  assert.equal(out.finish?.kind, 'stop')
  const calls = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const promptText = calls.at(-1).params.prompt.map(block => block.text ?? '').join('\n')
  assert.match(promptText, /DO_NOT_TOUCH_PROD_TAIL/, 'long unread request followed by clock must not be clipped at 2,000 chars')
  assert.match(promptText, /Memory update #29:/, 'newest memory updates must be kept')
  assert.doesNotMatch(promptText, /Memory update #0:/, 'old memory updates must be bounded instead of growing replay without limit')

  // Maintenance (`note()`) on a dropped resume must fail without creating an orphan blank CLI session,
  // and must clean up both the live entry and the spawned engine session/process without leaking.
  const maintAcpRecord = join(mkdtempSync(join(tmpdir(), 'dsb-acp-maint-fail-')), 'rpc.jsonl')
  t.after(() => rmSync(dirname(maintAcpRecord), { recursive: true, force: true }))
  const third = makeAdapter({ records, acpArgs: ['--fail-load', '--record', maintAcpRecord] })
  t.after(() => third.dispose())
  await assert.rejects(
    () => third.note('s1', 'Write a handoff note', AbortSignal.timeout(5_000)),
    /could not be resumed/,
  )
  assert.equal(third.live.size, 0, 'failed maintenance resume must remove live entry')
  assert.equal(third._spawned[0].sessions.size, 0, 'failed maintenance resume must forget engine session')
  const maintAcpCalls = readFileSync(maintAcpRecord, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(maintAcpCalls.filter(call => call.method === 'session/load').length, 1, 'maintenance must attempt session/load')
  assert.equal(maintAcpCalls.filter(call => call.method === 'session/new').length, 0, 'failed maintenance resume must not spawn an orphan session/new')

  // When freshMemoryView is available on a dropped CLI resume, replay refreshes the
  // authorized memory snapshot instead of replaying a bounded suffix of deltas over a
  // stale frozen snapshot, so older deleted entries never resurrect.
  const freshRecord = join(mkdtempSync(join(tmpdir(), 'dsb-acp-fresh-mem-')), 'prompts.jsonl')
  t.after(() => rmSync(dirname(freshRecord), { recursive: true, force: true }))
  const staleSnap = '# Your memory\n\n## Your memory (MEMORY.md)\n- Deploy to staging\n- Keep logs short'
  const currentSnap = '# Your memory\n\n## Your memory (MEMORY.md)\n- Keep logs short\n- Always run lint\n- Keep literal $& and $$100 intact'
  const freshAdapter = makeAdapter({
    records,
    acpArgs: ['--fail-load', '--record', freshRecord],
    freshMemoryView: () => ({ previous: staleSnap, own: currentSnap, group: '# Group memory\n- Active release: v2' }),
  })
  t.after(() => freshAdapter.dispose())
  const freshOut = await collect(freshAdapter.stream(options('s1', [
    system('sys', `You are Kai.\n\n${staleSnap}`),
    user('m1', 'hello'),
    { id: 'gm-old', role: 'user', content: [{ type: 'text', text: '# Group memory\n- Old deleted group note' }], source: { kind: 'ds-bot-group-memory' } },
    { id: 'mu-del', role: 'user', content: [{ type: 'text', text: 'Memory update: removed Deploy to staging' }], source: { kind: 'ds-bot-memory-update' } },
    ...manyUpdates.slice(0, 6),
    user('m2', 'What is our deployment plan?'),
  ])))
  assert.equal(freshOut.finish?.kind, 'stop')
  const freshCalls = readFileSync(freshRecord, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const freshPrompt = freshCalls.at(-1).params.prompt.map(block => block.text ?? '').join('\n')
  assert.doesNotMatch(freshPrompt, /Deploy to staging/, 'deleted memory from stale frozen snapshot must not resurrect after failed resume')
  assert.doesNotMatch(freshPrompt, /Old deleted group note/, 'stale group memory snapshot must be replaced with current authorized group memory')
  assert.match(freshPrompt, /Always run lint/, 'current memory entries must appear in replacement CLI replay')
  assert.ok(freshPrompt.includes('Keep literal $& and $$100 intact'), 'dollar-sign tokens in memory must stay literal without expanding stale snapshot')
  assert.match(freshPrompt, /Active release: v2/, 'current group memory must appear in replacement CLI replay')
  assert.doesNotMatch(freshPrompt, /Memory update #0:/, 'historical memory delta messages must not be replayed when fresh snapshot was applied')

  // The memory refresh rebuilds the instructions in place: the bridge rules must
  // still arrive exactly once in what the prompt actually carried, and the recorded
  // hash must cover that refreshed shape — recomputed here byte for byte, so a
  // doubled injection or a hash over the pre-refresh system both fail.
  assert.equal(freshPrompt.split('## Working inside DS Bot').length - 1, 1, 'bridge rules appear exactly once after the memory refresh')
  assert.equal(freshPrompt.split('schedule_create / schedule_list / schedule_view / schedule_edit').length - 1, 1, 'the schedule bridge line is not duplicated after the memory refresh')
  const refreshedInstructions = `You are Kai.\n\n${currentSnap}\n## Working inside DS Bot\n- The tools of the user's team reach you through the MCP server named "dsbot". If they are not listed up front, discover and activate them with your tool-search facilities (such as search_tool/use_tool) before assuming they are missing.\n- Scheduled tasks, reminders and recurring automation for the user are created ONLY with the dsbot tools schedule_create / schedule_list / schedule_view / schedule_edit, or group_schedule_create to post to the current group. Never use your own built-in scheduler, cron, reminder, tasks or automation tools for them: those run outside the user's team, and the user can neither see nor manage what they create.`
  assert.equal(records.s1.promptHash, createHash('sha256').update(refreshedInstructions).digest('hex'), 'promptHash covers the refreshed instructions exactly once')

  // On Codex fallback thread/start (after thread/resume fails), startup developerInstructions
  // itself must already carry the refreshed memory (excluding deleted entries and preserving $&/$$).
  const codexRecord = join(mkdtempSync(join(tmpdir(), 'dsb-codex-fresh-mem-')), 'params.jsonl')
  t.after(() => rmSync(dirname(codexRecord), { recursive: true, force: true }))
  const codexRecords = {}
  const codexFirst = makeAdapter({ records: codexRecords, codexArgs: ['--record', codexRecord] })
  try {
    await collect(codexFirst.stream(options('c1', [system('sys', `You are Kai.\n\n${staleSnap}`), user('m1', 'hello')], { provider: 'local-codex-cli', model: 'gpt-5.1-codex' })))
  } finally {
    await codexFirst.dispose()
  }
  const codexSecond = makeAdapter({
    records: codexRecords,
    codexArgs: ['--fail-resume', '--record', codexRecord],
    freshMemoryView: () => ({ previous: staleSnap, own: currentSnap }),
  })
  t.after(() => codexSecond.dispose())
  const codexOut = await collect(codexSecond.stream(options('c1', [
    system('sys', `You are Kai.\n\n${staleSnap}`),
    user('m1', 'hello'),
    user('m2', 'status?'),
  ], { provider: 'local-codex-cli', model: 'gpt-5.1-codex' })))
  assert.equal(codexOut.finish?.kind, 'stop')
  const codexCalls = readFileSync(codexRecord, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const fallbackStart = codexCalls.filter(call => call.method === 'thread/start').at(-1)
  assert.doesNotMatch(fallbackStart.params.developerInstructions, /Deploy to staging/, 'fallback Codex thread/start developerInstructions must not carry deleted memory')
  assert.ok(fallbackStart.params.developerInstructions.includes('Keep literal $& and $$100 intact'), 'fallback Codex developerInstructions must carry refreshed memory literally')
  assert.doesNotMatch(fallbackStart.params.developerInstructions, /## Working inside DS Bot/, 'refreshed memory instructions stay verbatim on the native channel — no bridge rules')

  // Codex maintenance (`note()`) on a failed resume must reject without calling thread/start
  // (no orphan blank thread created) and clean up live + engine thread entries.
  const maintCodexRecord = join(mkdtempSync(join(tmpdir(), 'dsb-codex-maint-fail-')), 'rpc.jsonl')
  t.after(() => rmSync(dirname(maintCodexRecord), { recursive: true, force: true }))
  const codexMaint = makeAdapter({ records: codexRecords, codexArgs: ['--fail-resume', '--record', maintCodexRecord] })
  t.after(() => codexMaint.dispose())
  await assert.rejects(
    () => codexMaint.note('c1', 'Write a handoff note', AbortSignal.timeout(5_000)),
    /could not be resumed/,
  )
  assert.equal(codexMaint.live.size, 0, 'failed Codex maintenance resume must remove live entry')
  assert.equal(codexMaint._spawned[0].threads.size, 0, 'failed Codex maintenance resume must forget engine thread')
  const maintCodexCalls = readFileSync(maintCodexRecord, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(maintCodexCalls.filter(call => call.method === 'thread/resume').length, 1, 'Codex maintenance must attempt thread/resume')
  assert.equal(maintCodexCalls.filter(call => call.method === 'thread/start').length, 0, 'failed Codex maintenance resume must not spawn an orphan thread/start')
})

// The bridge rules belong to the ACP prompt assembly alone: exactly once in the
// prompt, hashed once into the recorded promptHash, and never on Codex's or
// Claude's native channels — even after a memory refresh rebuilds the instructions.
test('bridge rules reach ACP prompts exactly once with a matching promptHash, and never the native channels', async (t) => {
  const sysText = 'You are Kai. Follow the team.'
  const record = join(mkdtempSync(join(tmpdir(), 'dsb-bridge-scope-')), 'prompts.jsonl')
  t.after(() => rmSync(dirname(record), { recursive: true, force: true }))
  const records = {}
  const adapter = makeAdapter({ records, acpArgs: ['--record', record] })
  t.after(() => adapter.dispose())
  const out = await collect(adapter.stream(options('s1', [system('sys', sysText), user('m1', 'hello')])))
  assert.equal(out.finish?.kind, 'stop')

  const calls = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const prompt = calls.at(-1).params.prompt.map(block => block.text ?? '').join('\n')
  assert.match(prompt, /## Working inside DS Bot/, 'ACP prompt carries the bridge rules')
  assert.match(prompt, /schedule_create \/ schedule_list \/ schedule_view \/ schedule_edit/, 'the dsbot schedule tools are named for the CLI')
  assert.equal(prompt.split('## Working inside DS Bot').length - 1, 1, 'bridge rules appear exactly once in the prompt')
  assert.equal(prompt.split('schedule_create / schedule_list / schedule_view / schedule_edit').length - 1, 1, 'the schedule bridge line is not duplicated')

  // The recorded hash describes exactly what the prompt carried: the team's words
  // plus one copy of the rules — recomputed here byte for byte, so a doubled
  // injection or a hash over different content both fail.
  const expectedInstructions = `${sysText}\n## Working inside DS Bot\n- The tools of the user's team reach you through the MCP server named "dsbot". If they are not listed up front, discover and activate them with your tool-search facilities (such as search_tool/use_tool) before assuming they are missing.\n- Scheduled tasks, reminders and recurring automation for the user are created ONLY with the dsbot tools schedule_create / schedule_list / schedule_view / schedule_edit, or group_schedule_create to post to the current group. Never use your own built-in scheduler, cron, reminder, tasks or automation tools for them: those run outside the user's team, and the user can neither see nor manage what they create.`
  assert.equal(records.s1.promptHash, createHash('sha256').update(expectedInstructions).digest('hex'), 'promptHash covers the instructions exactly once')

  // Codex and Claude native channels stay verbatim after the same instructions.
  const codexRecord = join(mkdtempSync(join(tmpdir(), 'dsb-bridge-codex-')), 'params.jsonl')
  t.after(() => rmSync(dirname(codexRecord), { recursive: true, force: true }))
  const codexAdapter = makeAdapter({ records: {}, codexArgs: ['--record', codexRecord] })
  t.after(() => codexAdapter.dispose())
  await collect(codexAdapter.stream(options('c1', [system('sys', sysText), user('m1', 'hello')], { provider: 'local-codex-cli', model: 'gpt-5.1-codex' })))
  const codexCalls = readFileSync(codexRecord, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const start = codexCalls.find(call => call.method === 'thread/start')
  assert.equal(start.params.developerInstructions, sysText, 'Codex developerInstructions carry the team words verbatim')
  const turnInput = codexCalls.find(call => call.method === 'turn/start').params.input.map(block => block.text ?? '').join('\n')
  assert.doesNotMatch(turnInput, /## Working inside DS Bot/, 'no bridge rules in the Codex replay prompt either')
})

test('ClaudeEngine forwards extraDirs via --add-dir, deduplicates cwd, and falls back when --add-dir is unsupported', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-claude-adddir-'))
  const engines = []
  t.after(async () => {
    await Promise.allSettled(engines.map(e => e.close()))
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const mainDir = join(base, 'main')
  const projA = join(base, 'proj-a')
  const projB = join(base, 'proj-b')
  mkdirSync(mainDir)
  mkdirSync(projA)
  mkdirSync(projB)

  const echoArgsScript = join(base, 'fake-claude-args.mjs')
  writeFileSync(echoArgsScript, `
const args = process.argv.slice(2)
if (process.env.REJECT_ADD_DIR === '1' && args.includes('--add-dir')) {
  process.stderr.write("error: unknown option '--add-dir'\\n")
  process.exit(1)
}
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-adddir' }) + '\\n')
process.stdin.setEncoding('utf8')
process.stdin.on('data', () => {
  process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: JSON.stringify(args) }] } }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'sid-adddir', result: JSON.stringify(args) }) + '\\n')
})
`)

  const engine = new ClaudeEngine('local-claude-code', {
    name: 'Claude Code',
    kind: 'claude',
    command: process.execPath,
    args: [echoArgsScript],
  }, { findExecutable: path => path })
  engines.push(engine)

  const session = await engine.open('s-add', {
    cwd: mainDir,
    extraDirs: [mainDir, projA, projB, projA],
  })
  const received = []
  await engine.prompt(session, [{ type: 'text', text: 'check' }])
  for (;;) {
    const event = await session.next()
    received.push(event)
    if (event.type === 'done' || event.type === 'error') break
  }
  const textEvent = received.find(e => e.type === 'text')
  assert.ok(textEvent, 'received args text')
  const passedArgs = JSON.parse(textEvent.text)
  const addDirValues = []
  for (let i = 0; i < passedArgs.length; i += 1) {
    if (passedArgs[i] === '--add-dir') addDirValues.push(passedArgs[i + 1])
  }
  assert.deepEqual(addDirValues, [projA, projB])

  // Older Claude builds that reject `--add-dir` set `noAddDir` and `cliFlagUnsupported`.
  const oldEngine = new ClaudeEngine('local-claude-code', {
    name: 'Claude Code',
    kind: 'claude',
    command: process.execPath,
    args: [echoArgsScript],
    env: { REJECT_ADD_DIR: '1' },
  }, { findExecutable: path => path })
  engines.push(oldEngine)

  const rejectedSession = await oldEngine.open('s-old', { cwd: mainDir, extraDirs: [projA] })
  let exitEvent
  for (;;) {
    const event = await rejectedSession.next()
    if (event.type === 'error') { exitEvent = event; break }
  }
  assert.ok(exitEvent)
  assert.equal(oldEngine.noAddDir, true)
  assert.equal(rejectedSession.cliFlagUnsupported, true)
})

test('acp: mid-turn exit(1) drains and scrubs stderr without replaying confirmed work, while stdout before exit(1) settles cleanly (#3013)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-agy-exit-'))
  const record = join(dir, 'record.jsonl')
  const adapter = makeAdapter({
    cwdFor: async () => dir,
    acpArgs: ['--agy-modes', '--agy-catalog', '--record', record],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  // Unterminated final stdout JSON-RPC line written right before exit(1) flushes on
  // stdout end / child close instead of losing the race against child exit.
  const clean = await collect(adapter.stream(options('s-flush', [user('m1', 'reply-then-exit1')], { provider: 'local-antigravity' })))
  assert.equal(clean.finish?.kind, 'stop')
  assert.equal(clean.text, 'completed before exit')

  // Mid-turn exit(1) after emitting thought/activity surfaces scrubbed, VT-stripped
  // stderr diagnostics and does NOT auto-replay confirmed turn progress.
  let failed
  await assert.rejects(
    async () => {
      await collect(adapter.stream(options('s-mid', [user('m1', 'crash-stderr:secret')], { provider: 'local-antigravity' })))
    },
    (err) => {
      failed = err
      return true
    },
  )
  assert.equal(failed.code, 'LOCAL_AGENT_EXIT')
  assert.match(failed.message, /^Antigravity exited \(1\): Error: gRPC stream reset/)
  assert.doesNotMatch(failed.message, /spinner 10%/)
  assert.equal(failed.message.includes('\u001B'), false)
  assert.doesNotMatch(failed.message, /sk-fake-secret-token-1234567890/)

  const promptCalls = readFileSync(record, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
    .filter(entry => entry.method === 'session/prompt')
  assert.equal(promptCalls.length, 2, 'mid-turn crash after confirming output must not auto-retry')
})

test('acp: stderr causes classify Antigravity exit(1) into sign-in, quota, overload, and non-destructive load exit (#3013)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-agy-classify-'))
  const adapter = makeAdapter({
    cwdFor: async () => dir,
    acpArgs: ['--agy-modes', '--agy-catalog'],
  })
  const coldRecords = {
    's-load': { route: 'local-antigravity', cliSessionId: 'acp-saved-1', cwd: dir },
  }
  const coldLoadAdapter = makeAdapter({
    records: coldRecords,
    cwdFor: async () => dir,
    acpArgs: ['--agy-modes', '--agy-catalog', '--crash-load'],
    switchOnResumeLost: () => true,
  })
  t.after(async () => {
    await adapter.dispose()
    await coldLoadAdapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  await assert.rejects(
    () => collect(adapter.stream(options('s-auth', [user('m1', 'crash-stderr:unauthenticated')], { provider: 'local-antigravity' }))),
    err => err.code === 'LOCAL_AGENT_SIGNIN' && /OAuth token has expired/.test(err.message) && /Sign in with: agy acp --login\./.test(err.message),
  )

  await assert.rejects(
    () => collect(adapter.stream(options('s-quota', [user('m1', 'crash-stderr:quota')], { provider: 'local-antigravity' }))),
    err => err.code === 'LOCAL_AGENT_QUOTA' && /exhausted your capacity/.test(err.message),
  )

  await assert.rejects(
    () => collect(adapter.stream(options('s-overload', [user('m1', 'crash-stderr:overload')], { provider: 'local-antigravity' }))),
    err => err.code === 'LOCAL_AGENT_BUSY' && err.failure?.status === 503 && /temporarily overloaded/.test(err.message),
  )

  // A cold process exit during session/load must report LOCAL_AGENT_EXIT rather than
  // misclassifying the crash as LOCAL_AGENT_SESSION_LOST and wiping the saved session.
  await assert.rejects(
    () => collect(coldLoadAdapter.stream(options('s-load', [user('m1', 'hello'), user('m2', 'next turn')], { provider: 'local-antigravity' }))),
    err => err.code === 'LOCAL_AGENT_EXIT' && /database locked while loading session/.test(err.message),
  )
  assert.equal(coldRecords['s-load']?.cliSessionId, 'acp-saved-1', 'saved cliSessionId must survive transient session/load crash')
})

test('acp: warm Antigravity worker exit(1) before turn confirmation or after bridged tool settlement reconnects once (#3013)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-agy-warm-retry-'))
  const secondPromptMarker = join(dir, 'second-prompt-crashed')
  const afterToolMarker = join(dir, 'after-tool-crashed')
  const stateFile = join(dir, 'sessions.json')
  const warnings = []
  const records = {}
  const adapter = makeAdapter({
    records,
    cwdFor: async () => dir,
    rt: { warn: (...args) => warnings.push(args.join(' ')) },
    acpArgs: [
      '--agy-modes',
      '--agy-catalog',
      `--state-file=${stateFile}`,
      `--crash-second-prompt-once=${secondPromptMarker}`,
      `--crash-after-tool-once=${afterToolMarker}`,
    ],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  // 1) Warm worker dies immediately on receiving the second prompt before any confirming event.
  const turn1 = await collect(adapter.stream(options('s-warm', [user('m1', 'first turn')], { provider: 'local-antigravity' })))
  assert.equal(turn1.finish?.kind, 'stop')
  const warmCliId = records['s-warm']?.cliSessionId
  assert.ok(warmCliId)

  const turn2 = await collect(adapter.stream(options('s-warm', [user('m1', 'first turn'), user('m2', 'second turn')], { provider: 'local-antigravity' })))
  assert.equal(turn2.finish?.kind, 'stop')
  assert.match(turn2.text, /ok: second turn/)
  assert.equal(records['s-warm']?.cliSessionId, warmCliId)
  assert.ok(warnings.some(line => line.includes('reconnecting once')), JSON.stringify(warnings))

  // 2) Warm worker dies right after receiving a settled bridged MCP tool result before confirming continuation.
  const toolStep1 = await collect(adapter.stream(options('s-tool', [user('t1', 'call-tool-exit-once')], { provider: 'local-antigravity' })))
  assert.equal(toolStep1.finish?.kind, 'tool-calls')
  assert.equal(toolStep1.calls.length, 1)
  const callId = toolStep1.calls[0].id

  const toolStep2 = await collect(adapter.stream(options('s-tool', [
    user('t1', 'call-tool-exit-once'),
    { id: 'a1', role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'message_bot', arguments: '{}' }] },
    toolResult('tr1', callId, 'pong from Chief'),
  ], { provider: 'local-antigravity' })))
  assert.equal(toolStep2.finish?.kind, 'stop')
  assert.match(toolStep2.text, /resumed after tool crash: pong from Chief/)
})

// ---------------------------------------------------------------------------
// #2976: offloaded image placeholders name what happened instead of saying
// "omitted", so a replayed CLI transcript never talks the agent into denying
// it saw an image it already described. The fake Codex only echoes 60 chars of
// a prompt, so these tests read the full turn/start input it records to disk.

function recordBench(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-offload-rec-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const recordPath = join(dir, 'record.jsonl')
  const readInput = () => {
    const lines = readFileSync(recordPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const turnStart = lines.filter(entry => entry.method === 'turn/start').at(-1)
    return (turnStart?.params.input ?? []).filter(item => item.type === 'text').map(item => item.text ?? '').join('\n')
  }
  return { recordPath, readInput }
}

const neverRead = () => ({ async readImage() { throw new Error('readImage must never run for an offloaded block') } })

test('a replayed offloaded image reads as delivered on its original turn, never as omitted', async (t) => {
  const bench = recordBench(t)
  const ref = { attachmentId: 'att-replay-off', mediaType: 'image/png', bytes: 12, width: 2, height: 2, name: 'panel.png' }
  const adapter = makeAdapter({
    codexArgs: ['--record', bench.recordPath],
    attachments: { ...neverRead(), imageHostPath: () => '/host/normalized/panel.png' },
    fs: { processPathFromHostPath: p => `/guest${p.slice('/host'.length)}` },
  })
  t.after(() => adapter.dispose())

  // Fresh session: the whole history replays, including the answered position
  // whose image was offloaded after the reply it produced.
  const out = await collect(adapter.stream(options('s1', [
    imageMsg('m1', 'what does the panel show?', ref, { offloaded: true }),
    { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'It shows three tabs.' }], source: { kind: 'assistant' } },
    user('m2', 'and the leftmost one?'),
  ], { provider: 'local-codex-cli', model: 'gpt-5.1-codex' })))
  assert.equal(out.finish?.kind, 'stop')
  const input = bench.readInput()
  const line = input.match(/\[Image[^\n]*\]/)?.[0] ?? ''
  assert.notEqual(line, '', 'the replay carries the offloaded placeholder')
  assert.match(line, /"panel\.png" \(att-replay-off\) was delivered to you as an image on its original turn/)
  assert.match(line, /really seen and stays valid/)
  assert.match(line, /"\/guest\/normalized\/panel\.png" \(2x2px, image\/png\)/)
  assert.match(line, /ending in \.png before editing/)
  assert.match(line, /read that copy with your file or image reading tools\./)
  assert.doesNotMatch(line, /omitted/i)
  assert.doesNotMatch(line, /read_image/)
})

test('an offloaded image of the unanswered trailing input says it is not in this request', async (t) => {
  const bench = recordBench(t)
  const ref = { attachmentId: 'att-fresh-off', mediaType: 'image/png', bytes: 4, width: 1, height: 1, name: 'now.png' }
  const adapter = makeAdapter({
    codexArgs: ['--record', bench.recordPath],
    attachments: { ...neverRead(), imageHostPath: () => '/host/now.png' },
    fs: { processPathFromHostPath: p => p },
  })
  t.after(() => adapter.dispose())

  const out = await collect(adapter.stream(options('s1', [
    imageMsg('m1', 'inspect this right now', ref, { offloaded: true }),
  ], { provider: 'local-codex-cli', model: 'gpt-5.1-codex' })))
  assert.equal(out.finish?.kind, 'stop')
  const line = bench.readInput().match(/\[Image[^\n]*\]/)?.[0] ?? ''
  assert.match(line, /is not included in this request: it was removed to fit request image limits/)
  assert.doesNotMatch(line, /delivered to you as an image/)
  assert.doesNotMatch(line, /omitted/i)
})

test('an offloaded image without a resolvable path asks for a re-attach and leaks nothing', async (t) => {
  const bench = recordBench(t)
  const ref = { attachmentId: 'att-no-path', mediaType: 'image/png', bytes: 4, width: 1, height: 1, name: 'lost.png' }
  const adapter = makeAdapter({
    codexArgs: ['--record', bench.recordPath],
    attachments: { ...neverRead(), imageHostPath: () => undefined },
  })
  t.after(() => adapter.dispose())

  const out = await collect(adapter.stream(options('s1', [
    imageMsg('m1', 'look', ref, { offloaded: true }),
  ], { provider: 'local-codex-cli', model: 'gpt-5.1-codex' })))
  assert.equal(out.finish?.kind, 'stop')
  const line = bench.readInput().match(/\[Image[^\n]*\]/)?.[0] ?? ''
  assert.match(line, /No readable copy of it is available here/)
  assert.match(line, /ask the user to attach the image again if it is needed/)
  assert.doesNotMatch(line, /undefined/)
})

test('offloaded wording in a live delta turn matches the position of the full history', async (t) => {
  const bench = recordBench(t)
  const ref = { attachmentId: 'att-delta-off', mediaType: 'image/png', bytes: 6, width: 2, height: 2, name: 'later.png' }
  const adapter = makeAdapter({
    codexArgs: ['--record', bench.recordPath],
    attachments: { ...neverRead(), imageHostPath: () => '/host/later.png' },
    fs: { processPathFromHostPath: p => p },
  })
  t.after(() => adapter.dispose())

  // First turn hands m1 over. The second turn renders only the delta (m2),
  // whose image was offloaded before its turn was ever answered: the wording
  // must say it is not in this request, even though it replays nowhere.
  await collect(adapter.stream(options('s1', [user('m1', 'start')], { provider: 'local-codex-cli', model: 'gpt-5.1-codex' })))
  const second = await collect(adapter.stream(options('s1', [
    user('m1', 'start'),
    imageMsg('m2', 'now this one', ref, { offloaded: true }),
  ], { provider: 'local-codex-cli', model: 'gpt-5.1-codex' })))
  assert.equal(second.finish?.kind, 'stop')
  const line = bench.readInput().match(/\[Image[^\n]*\]/)?.[0] ?? ''
  assert.match(line, /is not included in this request/)
  assert.doesNotMatch(line, /omitted/i)
})

test('an answered offloaded position in a delta-bearing history keeps the delivered wording through the replay', async (t) => {
  const bench = recordBench(t)
  const ref = { attachmentId: 'att-pos-off', mediaType: 'image/png', bytes: 6, width: 2, height: 2, name: 'pos.png' }
  const adapter = makeAdapter({
    codexArgs: ['--record', bench.recordPath],
    attachments: { ...neverRead(), imageHostPath: () => '/host/pos.png' },
    fs: { processPathFromHostPath: p => p },
  })
  t.after(() => adapter.dispose())

  // The CLI session is fresh for a second time (record cleared): a full replay
  // walks both the answered offloaded position and the trailing input.
  const out = await collect(adapter.stream(options('s1', [
    imageMsg('m1', 'first look', ref, { offloaded: true }),
    { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'I see the chart.' }], source: { kind: 'assistant' } },
    user('m2', 'one more detail?'),
  ], { provider: 'local-codex-cli', model: 'gpt-5.1-codex' })))
  assert.equal(out.finish?.kind, 'stop')
  const input = bench.readInput()
  assert.match(input, /was delivered to you as an image on its original turn/, 'the answered position keeps the delivered wording')
  assert.doesNotMatch(input, /omitted/i)
})
