import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { JsonRpcPeer } from '../src/host/local-agents/jsonrpc.js'

const FAKE_CODEX = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))

function makeCodexEngine(args = [], command = process.execPath) {
  return new CodexEngine('local-codex-cli', {
    id: 'codex-cli',
    name: 'Codex CLI',
    kind: 'codex',
    command,
    args,
  }, { findExecutable: path => path })
}

function makeFakeClock() {
  let now = 0
  const pending = new Map()
  return {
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
}

async function flushPump() {
  for (let i = 0; i < 3; i += 1) await new Promise(resolve => setImmediate(resolve))
}

async function nextOrEmpty(thread) {
  return Promise.race([thread.next(), delay(15).then(() => 'empty')])
}

async function readEvents(thread, count) {
  const out = []
  for (let i = 0; i < count; i += 1) out.push(await thread.next())
  return out
}

function killPidQuiet(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return
  try { process.kill(pid, 'SIGKILL') } catch {}
}

// Helper script that speaks minimal Codex `initialize` JSON-RPC and spawns a
// long-lived grandchild inheriting stdout so the parent exits without closing stdout.
function writeGrandchildServerScript(dir, { ignoreSigterm = false } = {}) {
  const pidFile = join(dir, 'grandchild.pid')
  const scriptPath = join(dir, 'server.mjs')
  const source = [
    "import { spawn } from 'node:child_process'",
    "import { writeFileSync } from 'node:fs'",
    ignoreSigterm ? "process.on('SIGTERM', () => {})" : '',
    `const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true })`,
    `writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid))`,
    'grandchild.unref()',
    "let rest = ''",
    "process.stdin.setEncoding('utf8')",
    "process.stdin.on('data', (chunk) => {",
    '  rest += chunk',
    '  let at',
    "  while ((at = rest.indexOf('\\n')) !== -1) {",
    '    const line = rest.slice(0, at).trim()',
    '    rest = rest.slice(at + 1)',
    "    if (line === '') continue",
    '    let msg',
    '    try { msg = JSON.parse(line) } catch { continue }',
    "    if (msg.method === 'initialize' && msg.id !== undefined) {",
    "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'grandchild-codex' } }) + '\\n')",
    '    }',
    "    if (msg.method === 'model/list' && msg.id !== undefined) {",
    "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { data: [{ id: 'gpt-5.1-codex', displayName: 'GPT-5.1 Codex' }] } }) + '\\n')",
    '    }',
    '  }',
    '})',
    'const keepAlive = setInterval(() => {}, 1000)',
    "process.on('exit', () => clearInterval(keepAlive))",
  ].join('\n')
  writeFileSync(scriptPath, source)
  return { scriptPath, pidFile }
}

test('CodexEngine.close resolves promptly when a real grandchild keeps stdout open', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-codex-close-'))
  let grandchildPid
  t.after(() => {
    killPidQuiet(grandchildPid)
    rmSync(dir, { recursive: true, force: true })
  })

  const { scriptPath, pidFile } = writeGrandchildServerScript(dir)
  const engine = makeCodexEngine([scriptPath])
  const peer = await engine.ensure()
  const child = engine.child
  assert.ok(child !== undefined && child.exitCode === null && child.signalCode === null)
  grandchildPid = Number(readFileSync(pidFile, 'utf8').trim())
  assert.ok(Number.isSafeInteger(grandchildPid) && grandchildPid > 0)

  let closeEventFired = false
  child.once('close', () => { closeEventFired = true })

  // A pending JSON-RPC request must reject cleanly when close() runs.
  const inflight = peer.request('model/list', {}, { timeout: 30_000 })
  const inflightErr = inflight.catch(error => error)
  const started = Date.now()
  await engine.close({ forceKillAfterMs: 500 })
  const elapsed = Date.now() - started

  assert.ok(elapsed < 2_000, `close() took ${elapsed}ms instead of resolving promptly on exit`)
  assert.ok(child.exitCode !== null || child.signalCode !== null, 'child must have exited')
  assert.equal(child.stdout.destroyed, true, 'stdout must be destroyed so inherited FD cannot hang close')
  assert.equal(child.stdin.destroyed, true, 'stdin must be destroyed on close')
  if (process.platform !== 'win32') {
    assert.equal(closeEventFired, false, 'close event did not fire while grandchild still held stdout')
  }
  assert.match((await inflightErr)?.message ?? '', /closed/)

  // A second close() call must also resolve immediately.
  const secondStarted = Date.now()
  await engine.close({ forceKillAfterMs: 500 })
  assert.ok(Date.now() - secondStarted < 200)
})

test('CodexEngine.listModels returns promptly even when its temporary probe spawns a grandchild keeping stdout open', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-codex-models-close-'))
  let grandchildPid
  t.after(() => {
    killPidQuiet(grandchildPid)
    rmSync(dir, { recursive: true, force: true })
  })

  const { scriptPath, pidFile } = writeGrandchildServerScript(dir)
  const engine = makeCodexEngine([scriptPath])
  const started = Date.now()
  const models = await engine.listModels()
  const elapsed = Date.now() - started
  grandchildPid = Number(readFileSync(pidFile, 'utf8').trim())

  assert.deepEqual(models, [{ id: 'gpt-5.1-codex', name: 'GPT-5.1 Codex' }])
  assert.ok(elapsed < 2_000, `listModels() hung for ${elapsed}ms waiting on probe close`)
})

test('CodexEngine.close escalates to SIGKILL when child ignores SIGTERM and grandchild holds stdout', { skip: process.platform === 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-codex-sigkill-'))
  let grandchildPid
  t.after(() => {
    killPidQuiet(grandchildPid)
    rmSync(dir, { recursive: true, force: true })
  })

  const { scriptPath, pidFile } = writeGrandchildServerScript(dir, { ignoreSigterm: true })
  const engine = makeCodexEngine([scriptPath])
  await engine.ensure()
  const child = engine.child
  grandchildPid = Number(readFileSync(pidFile, 'utf8').trim())

  const started = Date.now()
  await engine.close({ forceKillAfterMs: 120 })
  const elapsed = Date.now() - started

  assert.ok(elapsed < 2_000, `close() took ${elapsed}ms after SIGKILL escalation`)
  assert.equal(child.signalCode, 'SIGKILL')
  assert.equal(child.stdout.destroyed, true)
})

test('CodexEngine.close resolves promptly on spawn error, synthetic error event, already-exited child, and stubborn timeout', async () => {
  // 1. Real spawn failure (ENOENT) racing with close() before 'error' fires.
  const missingEngine = makeCodexEngine([], join(tmpdir(), `dsb-nonexistent-${Date.now()}-${Math.random().toString(36).slice(2)}`))
  const startErr = missingEngine.ensure().catch(error => error)
  const closeStarted = Date.now()
  await missingEngine.close({ forceKillAfterMs: 200 })
  assert.ok(Date.now() - closeStarted < 1_000)
  assert.match((await startErr)?.message ?? '', /could not start|closed/)

  // 2. Synthetic child that emits 'error' (never 'exit' or 'close').
  const errEngine = makeCodexEngine([])
  const errChild = new EventEmitter()
  errChild.exitCode = null
  errChild.signalCode = null
  errChild.stdin = new PassThrough()
  errChild.stdout = new PassThrough()
  errChild.stderr = new PassThrough()
  const errPeer = new JsonRpcPeer(() => {})
  errEngine.child = errChild
  errEngine.peer = errPeer
  const pendingErr = errPeer.request('thread/start', {}, { timeout: 30_000 }).catch(error => error)
  const closingErr = errEngine.close({ forceKillAfterMs: 2_000 })
  setImmediate(() => errChild.emit('error', new Error('spawn ENOENT')))
  const t0 = Date.now()
  await closingErr
  assert.ok(Date.now() - t0 < 500)
  assert.equal(errChild.stdout.destroyed, true)
  assert.equal(errChild.stdin.destroyed, true)
  assert.equal(errChild.stderr.destroyed, true)
  assert.match((await pendingErr)?.message ?? '', /closed/)

  // 3. Already-exited child resolves immediately and destroys streams.
  const deadEngine = makeCodexEngine([])
  const deadChild = new EventEmitter()
  deadChild.exitCode = 0
  deadChild.signalCode = null
  deadChild.stdin = new PassThrough()
  deadChild.stdout = new PassThrough()
  deadEngine.child = deadChild
  await deadEngine.close({ forceKillAfterMs: 2_000 })
  assert.equal(deadChild.stdout.destroyed, true)
  assert.equal(deadChild.stdin.destroyed, true)

  // 4. Stubborn child that never emits exit/close/error hits the bounded safety timeout.
  const hungEngine = makeCodexEngine([])
  const hungChild = new EventEmitter()
  hungChild.pid = 999_999
  hungChild.exitCode = null
  hungChild.signalCode = null
  hungChild.kill = () => {}
  hungChild.stdin = new PassThrough()
  hungChild.stdout = new PassThrough()
  hungEngine.child = hungChild
  const t1 = Date.now()
  await hungEngine.close({ forceKillAfterMs: 50 })
  const hungElapsed = Date.now() - t1
  assert.ok(hungElapsed >= 250 && hungElapsed < 1_500, `expected bounded safety timeout ~300ms, got ${hungElapsed}ms`)
  assert.equal(hungChild.stdout.destroyed, true)
})

test('CodexEngine.toolRunning tracks tool items, emits idle on last completion, and ignores non-tool items', async () => {
  const engine = makeCodexEngine([])
  const thread = engine.threadFor('s1')
  thread.threadId = 'thr-1'

  assert.equal(engine.toolRunning(thread), false)
  assert.equal(engine.toolRunning('thr-1'), false)
  assert.equal(engine.toolRunning('s1'), false)
  assert.equal(engine.toolRunning('unknown'), false)
  assert.equal(engine.toolRunning(undefined), false)

  // Non-tool items (agentMessage, reasoning, contextCompaction, userMessage) never flip toolRunning.
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'u1', item: { id: 'm1', type: 'agentMessage', text: '' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'u1', item: { id: 'r1', type: 'reasoning', text: '' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'u1', item: { id: 'c1', type: 'contextCompaction' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'u1', item: { id: 'u1', type: 'userMessage' } })
  assert.equal(engine.toolRunning(thread), false)
  assert.equal(engine.toolRunning('thr-1'), false)
  await readEvents(thread, 1) // consume compaction started event

  // Parallel tool items: commandExecution, mcpToolCall, fileChange.
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'u1', item: { id: 'cmd-1', type: 'commandExecution', command: 'npm test' } })
  assert.equal(engine.toolRunning(thread), true)
  assert.equal(engine.toolRunning('thr-1'), true)
  assert.equal(engine.toolRunning('s1'), true)

  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'u1', item: { id: 'mcp-1', type: 'mcpToolCall', server: 'other', tool: 'query' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'u1', item: { id: 'edit-1', type: 'fileChange' } })
  assert.equal(engine.toolRunning('thr-1'), true)

  // Completing the first two keeps toolRunning true and emits no idle event yet.
  engine.onNotice('item/completed', { threadId: 'thr-1', turnId: 'u1', item: { id: 'cmd-1', type: 'commandExecution', exitCode: 0 } })
  assert.equal(engine.toolRunning('thr-1'), true)
  engine.onNotice('item/completed', { threadId: 'thr-1', turnId: 'u1', item: { id: 'mcp-1', type: 'mcpToolCall' } })
  assert.equal(engine.toolRunning('thr-1'), true)

  // Completing the last tool (even with item.type omitted) flips toolRunning false and emits idle.
  engine.onNotice('item/completed', { threadId: 'thr-1', turnId: 'u1', item: { id: 'edit-1' } })
  assert.equal(engine.toolRunning(thread), false)
  assert.equal(engine.toolRunning('thr-1'), false)
  assert.equal(engine.toolRunning('s1'), false)

  const events = await readEvents(thread, 4)
  assert.deepEqual(events.map(ev => ev.type), ['activity', 'activity', 'activity', 'idle'])
  assert.deepEqual(events[3], { type: 'idle', turnId: 'u1' })
  assert.equal(await nextOrEmpty(thread), 'empty')
})

test('CodexEngine.toolRunning clears on turn/completed, turn/failed, turn/cancelled, cancel, forget, close, and process death', async (t) => {
  const engine = makeCodexEngine([])
  const thread = engine.threadFor('s1')
  thread.threadId = 'thr-1'

  // 1. Missed item/completed cleared by turn/completed.
  engine.onNotice('turn/started', { threadId: 'thr-1', turn: { id: 'turn-1' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'turn-1', item: { id: 'missed-1', type: 'commandExecution', command: 'sleep 10' } })
  assert.equal(engine.toolRunning('thr-1'), true)
  engine.onNotice('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-1', status: 'completed' } })
  assert.equal(engine.toolRunning('thr-1'), false)
  assert.equal(engine.toolRunning(thread), false)

  // 2. Missed item/completed cleared by turn/failed and emits idle.
  engine.onNotice('turn/started', { threadId: 'thr-1', turn: { id: 'turn-2' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'turn-2', item: { id: 'missed-2', type: 'mcpToolCall', tool: 'run' } })
  assert.equal(engine.toolRunning('thr-1'), true)
  engine.onNotice('turn/failed', { threadId: 'thr-1', turnId: 'turn-2' })
  assert.equal(engine.toolRunning('thr-1'), false)

  // 3. Missed item/completed cleared by turn/cancelled.
  engine.onNotice('turn/started', { threadId: 'thr-1', turn: { id: 'turn-3' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'turn-3', item: { id: 'missed-3', type: 'fileChange' } })
  assert.equal(engine.toolRunning('thr-1'), true)
  engine.onNotice('turn/cancelled', { threadId: 'thr-1', turnId: 'turn-3' })
  assert.equal(engine.toolRunning('thr-1'), false)

  // 4. Stale turn/completed for an earlier turn must NOT clear an active tool of the live turn.
  engine.onNotice('turn/started', { threadId: 'thr-1', turn: { id: 'turn-live' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'turn-live', item: { id: 'live-cmd', type: 'commandExecution', command: 'make' } })
  engine.onNotice('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-stale', status: 'completed' } })
  assert.equal(engine.toolRunning('thr-1'), true)

  // 5. cancel(thread) clears active tools immediately.
  engine.cancel(thread)
  assert.equal(engine.toolRunning('thr-1'), false)

  // 6. forget() clears active tools.
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'turn-4', item: { id: 'cmd-forget', type: 'commandExecution', command: 'echo hi' } })
  assert.equal(engine.toolRunning(thread), true)
  engine.forget('s1')
  assert.equal(engine.toolRunning(thread), false)
  assert.equal(engine.toolRunning('thr-1'), false)

  // 7. engine.close() clears active tools even if caller kept thread ref.
  const thread2 = engine.threadFor('s2')
  thread2.threadId = 'thr-2'
  engine.onNotice('item/started', { threadId: 'thr-2', turnId: 'turn-5', item: { id: 'cmd-close', type: 'commandExecution', command: 'echo close' } })
  assert.equal(engine.toolRunning(thread2), true)
  assert.equal(engine.toolRunning('thr-2'), true)
  await engine.close()
  assert.equal(engine.toolRunning(thread2), false)
  assert.equal(engine.toolRunning('thr-2'), false)

  // 8. Real process death clears active tools and marks thread dead.
  const liveEngine = makeCodexEngine([FAKE_CODEX])
  t.after(() => liveEngine.close({ forceKillAfterMs: 500 }))
  const liveThread = await liveEngine.open('s-live', { cwd: tmpdir() })
  liveEngine.onNotice('item/started', { threadId: liveThread.threadId, turnId: 'turn-live', item: { id: 'cmd-crash', type: 'commandExecution', command: 'cargo build' } })
  assert.equal(liveEngine.toolRunning(liveThread), true)
  assert.equal(liveEngine.toolRunning(liveThread.threadId), true)
  const died = new Promise(resolve => liveEngine.child.once('exit', resolve))
  liveEngine.child.kill('SIGKILL')
  await died
  assert.equal(liveThread.dead, true)
  assert.equal(liveEngine.toolRunning(liveThread), false)
  assert.equal(liveEngine.toolRunning(liveThread.threadId), false)
})

test('CodexEngine.toolRunning isolates state across multiple threads', () => {
  const engine = makeCodexEngine([])
  const t1 = engine.threadFor('s1')
  t1.threadId = 'thr-a'
  const t2 = engine.threadFor('s2')
  t2.threadId = 'thr-b'

  // Start the same item id on both threads.
  engine.onNotice('item/started', { threadId: 'thr-a', turnId: 'ua', item: { id: 'shared-id', type: 'commandExecution', command: 'npm test' } })
  assert.equal(engine.toolRunning(t1), true)
  assert.equal(engine.toolRunning('thr-a'), true)
  assert.equal(engine.toolRunning(t2), false)
  assert.equal(engine.toolRunning('thr-b'), false)

  engine.onNotice('item/started', { threadId: 'thr-b', turnId: 'ub', item: { id: 'shared-id', type: 'mcpToolCall', tool: 'fetch' } })
  assert.equal(engine.toolRunning('thr-a'), true)
  assert.equal(engine.toolRunning('thr-b'), true)

  // Completing on thr-a must leave thr-b running.
  engine.onNotice('item/completed', { threadId: 'thr-a', turnId: 'ua', item: { id: 'shared-id', type: 'commandExecution' } })
  assert.equal(engine.toolRunning(t1), false)
  assert.equal(engine.toolRunning('thr-a'), false)
  assert.equal(engine.toolRunning(t2), true)
  assert.equal(engine.toolRunning('thr-b'), true)

  // turn/completed on thr-a must leave thr-b running.
  engine.onNotice('turn/completed', { threadId: 'thr-a', turn: { id: 'ua', status: 'completed' } })
  assert.equal(engine.toolRunning('thr-b'), true)

  engine.onNotice('turn/completed', { threadId: 'thr-b', turn: { id: 'ub', status: 'completed' } })
  assert.equal(engine.toolRunning('thr-b'), false)
})

test('codex watchdog: active tool extends silence timeout to activeToolCloseMs and item/completed restores idleCloseMs', async (t) => {
  const idleCloseMs = 500
  const activeToolCloseMs = 3_000
  const clock = makeFakeClock()
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-codex-watchdog-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))

  const records = {}
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    idleCloseMs,
    activeToolCloseMs,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    findExecutable: path => path,
    spawnEngine: (_kind, route, spec) => new CodexEngine(route, { ...spec, command: process.execPath, args: [FAKE_CODEX] }, { findExecutable: path => path }),
    record: id => records[id],
    saveRecord: (id, rec) => { records[id] = rec },
    presetFor: () => 'workspace-write',
    reviewFor: () => false,
    cwdFor: async () => cwd,
    probeCwd: () => cwd,
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  const makeReq = (sessionId, msgId) => ({
    sessionId,
    provider: 'local-codex-cli',
    model: 'gpt-5.1-codex',
    messages: [{ id: msgId, role: 'user', content: [{ type: 'text', text: 'hold' }], source: { kind: 'user' } }],
    tools: [],
  })

  // Case 1: Active commandExecution survives past idleCloseMs and stalls only at activeToolCloseMs.
  const outcome1 = (async () => {
    const chunks = []
    try {
      for await (const chunk of adapter.stream(makeReq('s-active', 'm1'))) chunks.push(chunk)
      return { chunks }
    } catch (error) {
      return { chunks, error }
    }
  })()

  for (let attempt = 0; adapter.live.get('s-active')?.engineSession?.turnId === undefined && attempt < 300; attempt += 1) await delay(10)
  const live1 = adapter.live.get('s-active')
  assert.ok(live1?.engineSession?.turnId !== undefined)
  live1.engine.onNotice('item/started', {
    threadId: live1.engineSession.threadId,
    turnId: live1.engineSession.turnId,
    item: { id: 'long-cmd', type: 'commandExecution', command: 'npm run build' },
  })
  await flushPump()
  assert.equal(live1.engine.toolRunning(live1.engineSession), true)

  clock.advance(activeToolCloseMs - 1)
  assert.equal(adapter.live.has('s-active'), true, 'active Codex tool must stay alive past idleCloseMs up to activeToolCloseMs')
  clock.advance(1)
  const err1 = (await outcome1).error
  assert.equal(err1?.code, 'LOCAL_AGENT_EXIT')
  assert.match(err1?.message ?? '', /stalled/)

  // Case 2: Completing the tool during grace restores idleCloseMs via { type: 'idle' }.
  const outcome2 = (async () => {
    const chunks = []
    try {
      for await (const chunk of adapter.stream(makeReq('s-restore', 'm2'))) chunks.push(chunk)
      return { chunks }
    } catch (error) {
      return { chunks, error }
    }
  })()

  for (let attempt = 0; adapter.live.get('s-restore')?.engineSession?.turnId === undefined && attempt < 300; attempt += 1) await delay(10)
  const live2 = adapter.live.get('s-restore')
  live2.engine.onNotice('item/started', {
    threadId: live2.engineSession.threadId,
    turnId: live2.engineSession.turnId,
    item: { id: 'long-mcp', type: 'mcpToolCall', server: 'ext', tool: 'deploy' },
  })
  await flushPump()

  clock.advance(idleCloseMs)
  assert.equal(adapter.live.has('s-restore'), true, 'must survive first idle window while tool is active')

  const completedAt = clock.now()
  live2.engine.onNotice('item/completed', {
    threadId: live2.engineSession.threadId,
    turnId: live2.engineSession.turnId,
    item: { id: 'long-mcp', type: 'mcpToolCall' },
  })
  await flushPump()
  assert.equal(live2.engine.toolRunning(live2.engineSession), false)

  clock.advance(idleCloseMs - 1)
  assert.equal(adapter.live.has('s-restore'), true, 'must remain alive for full idleCloseMs after item/completed')
  clock.advance(1)
  const err2 = (await outcome2).error
  assert.equal(err2?.code, 'LOCAL_AGENT_EXIT')
  assert.match(err2?.message ?? '', /stalled/)
  assert.equal(clock.now() - completedAt, idleCloseMs, 'watchdog must close exactly idleCloseMs after tool completion')
})
