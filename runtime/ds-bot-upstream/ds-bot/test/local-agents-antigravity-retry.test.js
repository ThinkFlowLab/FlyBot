// #3351: Antigravity CLI retries its model stream after a silent ten minutes
// without an ACP update, so a quiet running prompt on `local-antigravity` gets a
// bounded grace window past the idle deadline instead of being cancelled mid-retry.
// The harness glue (fake-CLI adapter, stepped watchdog clock) mirrors
// local-agents.test.js; it lives here so the two files never conflict.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'

const FIXTURE = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const FAKE_ACP = FIXTURE('fake-acp.mjs')

const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

// An adapter wired to the fake ACP CLI, minimal edition of the one in
// local-agents.test.js: every engine route spawns `node fake-acp.mjs`.
function makeAdapter({ idleCloseMs, idleSessionCloseMs, activeToolCloseMs, turnIdleGraceMs, acpArgs = [], cwdFor, setTimeout, clearTimeout } = {}) {
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    idleCloseMs,
    idleSessionCloseMs,
    activeToolCloseMs,
    turnIdleGraceMs,
    setTimeout,
    clearTimeout,
    customAgents: () => [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
    findExecutable: path => path,
    spawnEngine: (kind, route, spec) => {
      assert.equal(kind, 'acp', 'these tests only run ACP engines')
      return new AcpEngine(route, { ...spec, command: process.execPath, args: [FAKE_ACP, ...acpArgs] }, { findExecutable: path => path })
    },
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    cwdFor: cwdFor ?? (async () => mkdtempSync(join(tmpdir(), 'dsb-cwd-'))),
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })
  return adapter
}

// A manually stepped clock for the Session's idle watchdog, the same contract
// as in local-agents.test.js (#2716): timers due at the same time fire in the
// order they were armed.
function makeFakeClock() {
  let now = 0
  const pending = new Map() // handle -> {at, fn}
  const clock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const handle = {}
      pending.set(handle, { at: now + ms, fn })
      return handle
    },
    clearTimeout: (handle) => { pending.delete(handle) },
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

// Node's own rmSync retries are nearly useless on Windows: the C++ retry loop
// computes its sleep as `Sleep(i * retryDelay / 1000)` — integer math in whole
// seconds, so every retry under ~20 attempts x 50ms sleeps ZERO milliseconds.
// Meanwhile adapter.dispose() only ASKS the CLI child to die (taskkill on
// Windows): the process still holds the temp directory briefly after dispose
// resolves, and a recursive delete hits EPERM. A real asynchronous backoff
// loop is the only retry that actually waits the process out.
const RM_RETRY_MS = 5_000
async function rmrf(path) {
  const deadline = Date.now() + RM_RETRY_MS
  for (;;) {
    try {
      rmSync(path, { recursive: true, force: true })
      return
    } catch (error) {
      if (!['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES'].includes(error?.code) || Date.now() >= deadline) throw error
      await delay(50)
    }
  }
}

async function teardown(dispose, dir) {
  let firstError
  try {
    await dispose()
  } catch (error) {
    firstError = error
  }
  try {
    await rmrf(dir)
  } catch (error) {
    firstError ??= error
  }
  if (firstError !== undefined) throw firstError
}

// Delivering one injected CLI line to live.push() is a chain of promise
// continuations in the session pump; flushing the microtask queue a few times
// is a deterministic hand-off.
async function flushPump() {
  for (let i = 0; i < 3; i += 1) await new Promise(resolve => setImmediate(resolve))
}

// Collect a stream into {text, calls, finish} for assertions.
async function collect(stream) {
  const out = { text: '', calls: [], finish: undefined }
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') out.text += chunk.text
    else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') out.calls.push(chunk.block)
    else if (chunk.type === 'finish') out.finish = chunk.reason
  }
  return out
}

const options = (sessionId, messages, extra = {}) => ({ provider: 'local-antigravity', model: 'default', sessionId, messages, tools: [], signal: AbortSignal.timeout(60_000), ...extra })

const MIN = 60_000
// The production deadlines the adapter falls back to when no test injects them.
const IDLE_CLOSE_MS = 10 * MIN
const IDLE_SESSION_CLOSE_MS = 45 * MIN
const GRACE_MS = 2 * MIN

// Start a turn whose CLI goes silent ('hang' never answers the prompt until
// session/cancel) and wait until its session/prompt is recorded as dispatched.
async function startHangingTurn(adapter, { provider = 'local-antigravity', dir, signal } = {}) {
  const recordPath = join(dir, 'requests.jsonl')
  writeFileSync(recordPath, '')
  const prompts = () => readFileSync(recordPath, 'utf8').split('\n').filter(Boolean)
    .map(JSON.parse).filter(entry => entry.method === 'session/prompt')
  const pending = collect(adapter.stream(options('s1', [user('m1', 'hang')], { provider, ...(signal ? { signal } : {}) }))).catch(error => ({ error }))
  for (let attempt = 0; !prompts().length && attempt < 300; attempt++) await delay(10)
  assert.equal(prompts().length, 1, 'exactly one session/prompt is dispatched')
  return { pending, prompts }
}

function wireAdapter(t, { turnIdleGraceMs } = {}) {
  const clock = makeFakeClock()
  const dir = mkdtempSync(join(tmpdir(), 'dsb-stream-retry-'))
  const adapter = makeAdapter({
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    turnIdleGraceMs,
    acpArgs: ['--record', join(dir, 'requests.jsonl')],
    cwdFor: async () => dir,
  })
  t.after(() => teardown(() => adapter.dispose(), dir))
  return { clock, dir, adapter }
}

// The fixture holds one real ACP prompt open. Only the host watchdog clock
// advances while the CLI's model stream is quiet — what agy looks like while it
// sits out its own stream timeout and backs off for the retry.
for (const recovers of [true, false]) {
  test(`antigravity: a quiet stream ${recovers ? 'can finish during the CLI retry grace window' : 'still times out when the retry stays silent past the grace'}`, async (t) => {
    const { clock, dir, adapter } = wireAdapter(t)
    const { pending, prompts } = await startHangingTurn(adapter, { dir })
    const live = adapter.live.get('s1')
    const { _peer: peer, acpSessionId } = live.engineSession
    const promptId = peer.nextId
    // Ten minutes and twenty seconds of silence: past the plain idle deadline,
    // inside the retry grace window. The turn and the session must survive.
    clock.advance(IDLE_CLOSE_MS + 20_000)
    assert.equal(live.dead, false, 'the host must leave time for the CLI to retry')
    assert.equal(adapter.live.has('s1'), true)
    if (recovers) {
      // The retried stream finally answers: chunks arrive, the turn ends normally.
      const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered' } }
      peer.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: acpSessionId, update } }))
      peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } }))
      const outcome = await pending
      assert.equal(outcome.text, 'recovered')
      assert.equal(outcome.finish?.kind, 'stop')
      // The session is idle again: it stays warm past the 10m running-turn
      // stall deadline (and grace) and closes at the 45m idle-session deadline,
      // not at idle-session deadline + grace.
      clock.advance(IDLE_CLOSE_MS + GRACE_MS)
      assert.equal(live.dead, false, 'a finished idle session must stay warm past the 10m running-turn stall deadline')
      clock.advance(IDLE_SESSION_CLOSE_MS - IDLE_CLOSE_MS - GRACE_MS - 1)
      assert.equal(live.dead, false, 'an idle session must not close early')
      clock.advance(1)
      assert.equal(live.dead, true, 'a finished session closes at the 45m idle-session deadline')
    } else {
      // The retry never speaks: the remaining grace runs out and the turn fails.
      clock.advance(GRACE_MS - 20_000 - 1)
      assert.equal(live.dead, false, 'silence inside the grace window must not close the turn')
      clock.advance(1)
      const outcome = await pending
      assert.equal(outcome.error?.code, 'LOCAL_AGENT_EXIT')
      assert.match(outcome.error?.message ?? '', /stalled/)
    }
    assert.equal(prompts().length, 1, 'the host never re-sends the prompt')
  })
}

test('non-antigravity engines get no retry grace: a quiet stream fails at the idle deadline', async (t) => {
  for (const provider of ['local-gemini-cli', 'local-acp-fake']) {
    const { clock, dir, adapter } = wireAdapter(t)
    const { pending } = await startHangingTurn(adapter, { provider, dir })
    const live = adapter.live.get('s1')
    clock.advance(IDLE_CLOSE_MS - 1)
    assert.equal(live.dead, false, `${provider} survives just short of the idle deadline`)
    clock.advance(1)
    const outcome = await pending
    assert.equal(outcome.error?.code, 'LOCAL_AGENT_EXIT', `${provider} stalls at the exact idle deadline`)
    assert.match(outcome.error?.message ?? '', /stalled/)
    await adapter.dispose()
    await rmrf(dir)
  }
})

test('antigravity: a completed tool re-arms the idle window and the quiet stream after it still gets the grace', async (t) => {
  const { clock, dir, adapter } = wireAdapter(t)
  const { pending } = await startHangingTurn(adapter, { dir })
  const live = adapter.live.get('s1')
  const { _peer: peer, acpSessionId } = live.engineSession
  const update = (sessionUpdate, fields) => peer.handleLine(JSON.stringify({
    jsonrpc: '2.0', method: 'session/update',
    params: { sessionId: acpSessionId, update: { sessionUpdate, toolCallId: 'build', ...fields } },
  }))
  // A tool runs for five minutes (well under the one-hour active-tool deadline),
  // then completes. Its completion re-arms the plain idle window.
  update('tool_call', { kind: 'execute', title: 'npm run build', status: 'in_progress' })
  await flushPump()
  clock.advance(5 * MIN)
  assert.equal(live.dead, false, 'a running tool is never stalled')
  const toolDoneAt = clock.now()
  update('tool_call_update', { status: 'completed' })
  await flushPump()
  // Silence after the tool: still alive past the plain idle deadline (grace),
  // then stalled exactly idleCloseMs + grace after the tool completed — no
  // negative or overflowing re-arm on the way.
  clock.advance(IDLE_CLOSE_MS - 1)
  assert.equal(live.dead, false, 'silence short of the idle deadline after the tool must not close the turn')
  clock.advance(1 + GRACE_MS - 1)
  assert.equal(live.dead, false, 'the quiet model stream keeps its grace window after the tool')
  clock.advance(1)
  const outcome = await pending
  assert.equal(outcome.error?.code, 'LOCAL_AGENT_EXIT')
  assert.match(outcome.error?.message ?? '', /stalled/)
  assert.equal(clock.now() - toolDoneAt, IDLE_CLOSE_MS + GRACE_MS, 'the stall lands exactly idleCloseMs + grace after the tool finished')
})

test('an injected idleCloseMs drops the spec grace unless turnIdleGraceMs is injected too', async (t) => {
  // Tests that scale the timeline with a small idleCloseMs must not silently
  // wait two extra minutes: the antigravity spec grace applies only at the
  // production idle deadline. An explicit turnIdleGraceMs always wins.
  for (const turnIdleGraceMs of [undefined, 200]) {
    const clock = makeFakeClock()
    const dir = mkdtempSync(join(tmpdir(), 'dsb-stream-retry-'))
    const adapter = makeAdapter({
      idleCloseMs: 400,
      activeToolCloseMs: 3_000,
      turnIdleGraceMs,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      acpArgs: ['--record', join(dir, 'requests.jsonl')],
      cwdFor: async () => dir,
    })
    t.after(() => teardown(() => adapter.dispose(), dir))
    const { pending } = await startHangingTurn(adapter, { dir })
    const live = adapter.live.get('s1')
    const deadline = 400 + (turnIdleGraceMs ?? 0)
    clock.advance(deadline - 1)
    assert.equal(live.dead, false, `alive short of the deadline (turnIdleGraceMs: ${turnIdleGraceMs})`)
    clock.advance(1)
    const outcome = await pending
    assert.equal(outcome.error?.code, 'LOCAL_AGENT_EXIT')
    assert.match(outcome.error?.message ?? '', /stalled/)
    assert.equal(clock.now(), deadline, `the watchdog closed at its deadline (turnIdleGraceMs: ${turnIdleGraceMs})`)
    await adapter.dispose()
    await rmrf(dir)
  }
})

test('invalid injected turnIdleGraceMs values fall back instead of corrupting the watchdog', async (t) => {
  for (const turnIdleGraceMs of [NaN, -1, Infinity, '120000']) {
    const clock = makeFakeClock()
    const dir = mkdtempSync(join(tmpdir(), 'dsb-stream-retry-'))
    const adapter = makeAdapter({
      idleCloseMs: 400,
      activeToolCloseMs: 3_000,
      turnIdleGraceMs,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      acpArgs: ['--record', join(dir, 'requests.jsonl')],
      cwdFor: async () => dir,
    })
    t.after(() => teardown(() => adapter.dispose(), dir))
    const { pending } = await startHangingTurn(adapter, { dir })
    const live = adapter.live.get('s1')
    // An invalid value validates out, so no grace applies over the injected
    // idle deadline: the turn stalls exactly at it.
    clock.advance(400 - 1)
    assert.equal(live.dead, false, `alive short of the deadline (turnIdleGraceMs: ${String(turnIdleGraceMs)})`)
    clock.advance(1)
    const outcome = await pending
    assert.equal(outcome.error?.code, 'LOCAL_AGENT_EXIT')
    assert.match(outcome.error?.message ?? '', /stalled/)
    assert.equal(clock.now(), 400, `the watchdog closed at the plain deadline (turnIdleGraceMs: ${String(turnIdleGraceMs)})`)
    await adapter.dispose()
    await rmrf(dir)
  }
})

test('an injected turnIdleGraceMs of zero disables the grace at the production idle deadline', async (t) => {
  const { clock, dir, adapter } = wireAdapter(t, { turnIdleGraceMs: 0 })
  const { pending } = await startHangingTurn(adapter, { dir })
  const live = adapter.live.get('s1')
  clock.advance(IDLE_CLOSE_MS - 1)
  assert.equal(live.dead, false)
  clock.advance(1)
  const outcome = await pending
  assert.equal(outcome.error?.code, 'LOCAL_AGENT_EXIT')
  assert.match(outcome.error?.message ?? '', /stalled/)
})

test('idle warm session survives past 10 minutes and re-arms the 10m stall deadline on the next turn', async (t) => {
  const { clock, dir, adapter } = wireAdapter(t)
  const { pending: turn1 } = await startHangingTurn(adapter, { dir })
  const live = adapter.live.get('s1')
  const { _peer: peer, acpSessionId } = live.engineSession
  const prompt1Id = peer.nextId
  peer.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: acpSessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'first' } } } }))
  peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: prompt1Id, result: { stopReason: 'end_turn' } }))
  const firstOutcome = await turn1
  assert.equal(firstOutcome.text, 'first')

  // Twenty-five minutes between turns: past 10m stall deadline, well under 45m
  // idle-session keepalive. The warm ACP process stays alive and is reused.
  assert.equal(adapter.hasWarmSession('s1'), true)
  clock.advance(25 * MIN)
  assert.equal(live.dead, false)
  assert.equal(adapter.hasWarmSession('s1'), true)
  assert.equal(adapter.live.get('s1'), live)
  const recordPath = join(dir, 'requests.jsonl')
  const prompts = () => readFileSync(recordPath, 'utf8').split('\n').filter(Boolean)
    .map(JSON.parse).filter(entry => entry.method === 'session/prompt')
  const turn2 = collect(adapter.stream(options('s1', [user('m1', 'hang'), user('m2', 'hang')]))).catch(error => ({ error }))
  for (let attempt = 0; prompts().length < 2 && attempt < 300; attempt++) await delay(10)
  assert.equal(prompts().length, 2, 'the second turn reuses the warm session without restarting')
  assert.equal(adapter.live.get('s1')?.engineSession?.acpSessionId, acpSessionId)

  // Starting the next turn must restore the shorter running-turn stall deadline
  // (10m + 2m grace for Antigravity), not keep the 45m idle keepalive.
  clock.advance(IDLE_CLOSE_MS + GRACE_MS - 1)
  assert.equal(live.dead, false)
  clock.advance(1)
  const secondOutcome = await turn2
  assert.equal(secondOutcome.error?.code, 'LOCAL_AGENT_EXIT')
  assert.match(secondOutcome.error?.message ?? '', /stalled/)
})

test('injected idleSessionCloseMs controls idle keepalive independently of running-turn idleCloseMs', async (t) => {
  const clock = makeFakeClock()
  const dir = mkdtempSync(join(tmpdir(), 'dsb-stream-retry-'))
  const adapter = makeAdapter({
    idleCloseMs: 400,
    idleSessionCloseMs: 2_000,
    activeToolCloseMs: 3_000,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    acpArgs: ['--record', join(dir, 'requests.jsonl')],
    cwdFor: async () => dir,
  })
  t.after(() => teardown(() => adapter.dispose(), dir))

  const { pending } = await startHangingTurn(adapter, { dir })
  const live = adapter.live.get('s1')
  const { _peer: peer } = live.engineSession
  const promptId = peer.nextId
  peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: promptId, error: { code: -32000, message: 'temporary turn failure' } }))
  const outcome = await pending
  assert.ok(outcome.error)
  assert.equal(live.state, 'idle')

  // Even after a failed turn, the idle session obeys idleSessionCloseMs (2000ms),
  // not the shorter running-turn stall deadline (400ms), and stray idle telemetry
  // must not keep extending the deadline.
  clock.advance(400)
  assert.equal(live.dead, false)
  live.push({ type: 'context', size: 1234 })
  clock.advance(1_599)
  assert.equal(live.dead, false)
  assert.equal(adapter.hasWarmSession('s1'), true)
  clock.advance(1)
  assert.equal(live.dead, true)
  assert.equal(adapter.hasWarmSession('s1'), false)
})

test('an unacknowledged ACP Stop does not get 45m warm keepalive or SessionPool warm exemption', async (t) => {
  const clock = makeFakeClock()
  const dir = mkdtempSync(join(tmpdir(), 'dsb-unacked-stop-'))
  const adapter = makeAdapter({
    idleCloseMs: 400,
    idleSessionCloseMs: 2_000,
    activeToolCloseMs: 3_000,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    acpArgs: ['--no-cancel-ack', '--record', join(dir, 'requests.jsonl')],
    cwdFor: async () => dir,
  })
  t.after(() => teardown(() => adapter.dispose(), dir))

  const stop = new AbortController()
  const { pending } = await startHangingTurn(adapter, { dir, signal: stop.signal })
  const live = adapter.live.get('s1')
  stop.abort(new Error('user clicked stop'))
  await pending

  assert.equal(live.state, 'idle')
  assert.equal(live.dead, false)
  assert.equal(adapter.hasWarmSession('s1'), false, 'unacknowledged cancel must not report warm to SessionPool')

  // Must close at the shorter idleCloseMs (400ms), NOT idleSessionCloseMs (2000ms).
  clock.advance(399)
  assert.equal(live.dead, false)
  clock.advance(1)
  assert.equal(live.dead, true)
})

test('unacknowledged Stop on Claude Code and Codex also withholds 45m keepalive and warm exemption', async (t) => {
  const claudeEngine = new ClaudeEngine('local-claude', { name: 'Claude Code', kind: 'claude' })
  const codexEngine = new CodexEngine('local-codex', { name: 'Codex', kind: 'codex' })
  t.after(async () => {
    await claudeEngine.close()
    await codexEngine.close()
  })

  for (const { route, spec, engine, makePendingSession, settleCancel } of [
    {
      route: 'local-claude',
      spec: { name: 'Claude Code', kind: 'claude' },
      engine: claudeEngine,
      makePendingSession: () => ({ dead: false, pendingCancel: Promise.withResolvers(), cancelledPrompts: 1 }),
      settleCancel: (session) => { session.pendingCancel = undefined; session.cancelledPrompts = 0 },
    },
    {
      route: 'local-codex',
      spec: { name: 'Codex', kind: 'codex' },
      engine: codexEngine,
      makePendingSession: () => ({ dead: false, interruptFailed: true, pendingInterrupt: undefined }),
      settleCancel: (session) => { session.interruptFailed = false },
    },
  ]) {
    const clock = makeFakeClock()
    const adapter = new LocalAgentAdapter({
      rt: { warn: () => {} },
      idleCloseMs: 400,
      idleSessionCloseMs: 2_000,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      spawnEngine: () => engine,
    })
    t.after(() => adapter.dispose())

    const session = makePendingSession()
    const live = adapter.createLive({
      sessionId: `s-${spec.kind}`,
      route,
      spec,
      engine,
      model: 'default',
      effectivePreset: 'workspace-write',
    })
    live.engineSession = session
    live.state = 'idle'
    adapter.live.set(live.sessionId, live)
    live.scheduleIdle()

    assert.equal(engine.hasPendingCancel(session), true, `${spec.name} reports pending cancel`)
    assert.equal(adapter.hasWarmSession(live.sessionId), false, `${spec.name} with unacked cancel must not report warm`)

    clock.advance(399)
    assert.equal(live.dead, false)
    clock.advance(1)
    assert.equal(live.dead, true, `${spec.name} with unacked cancel must close at idleCloseMs (400ms), not 2000ms`)

    // Control: once cancel settles, the idle session gets full idleSessionCloseMs and reports warm.
    const cleanSession = makePendingSession()
    settleCancel(cleanSession)
    const cleanLive = adapter.createLive({
      sessionId: `s-${spec.kind}-clean`,
      route,
      spec,
      engine,
      model: 'default',
      effectivePreset: 'workspace-write',
    })
    cleanLive.engineSession = cleanSession
    cleanLive.state = 'idle'
    adapter.live.set(cleanLive.sessionId, cleanLive)
    cleanLive.scheduleIdle()

    assert.equal(engine.hasPendingCancel(cleanSession), false)
    assert.equal(adapter.hasWarmSession(cleanLive.sessionId), true)
    clock.advance(400)
    assert.equal(cleanLive.dead, false)
    clock.advance(1_600)
    assert.equal(cleanLive.dead, true)
  }
})
