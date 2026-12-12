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

const FIXTURE = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const FAKE_ACP = FIXTURE('fake-acp.mjs')

const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

// An adapter wired to the fake ACP CLI, minimal edition of the one in
// local-agents.test.js: every engine route spawns `node fake-acp.mjs`.
function makeAdapter({ idleCloseMs, activeToolCloseMs, turnIdleGraceMs, acpArgs = [], cwdFor, setTimeout, clearTimeout } = {}) {
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    idleCloseMs,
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
const GRACE_MS = 2 * MIN

// Start a turn whose CLI goes silent ('hang' never answers the prompt until
// session/cancel) and wait until its session/prompt is recorded as dispatched.
async function startHangingTurn(adapter, { provider = 'local-antigravity', dir } = {}) {
  const recordPath = join(dir, 'requests.jsonl')
  writeFileSync(recordPath, '')
  const prompts = () => readFileSync(recordPath, 'utf8').split('\n').filter(Boolean)
    .map(JSON.parse).filter(entry => entry.method === 'session/prompt')
  const pending = collect(adapter.stream(options('s1', [user('m1', 'hang')], { provider }))).catch(error => ({ error }))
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
      // The session is idle again: it closes at the plain idle deadline,
      // not at idle deadline + grace.
      clock.advance(IDLE_CLOSE_MS - 1)
      assert.equal(live.dead, false, 'an idle session must not close early')
      clock.advance(1)
      assert.equal(live.dead, true, 'a finished session still closes at the usual idle deadline')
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
