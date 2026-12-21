import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, chmodSync, readdirSync, readFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { install as installCoordDb } from '../src/host/coordination-db.js'
import { install as installStore } from '../src/host/store.js'
import { install as installAdapter, inspectDeliveryStatusFromEvents, createPersistedSessionFileProbe } from '../src/host/dsh-adapter.js'
import { install as installResume } from '../src/host/resume.js'
import { install as installBotTasks } from '../src/host/bot-tasks.js'
import { install as installDelivery } from '../src/host/delivery.js'
import { SOURCE_KIND } from '../src/host/constants.js'

const tempDirs = []
function makeHome() {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-w2a-test-'))
  tempDirs.push(dir)
  return dir
}

function makeFakeCtx({
  capabilities = {},
  agentsMap = new Map(),
  sessionEvents = new Map(),
  sessionErrors = new Map(),
  remoteAllowed = true,
  nativeDeliveryStatus,
  admitPromptContent,
} = {}) {
  const listeners = new Map()
  const cleanups = []
  const promptCalls = []
  const disposedObservations = []

  const sessionController = {
    capabilities,
    async prompt(request) {
      promptCalls.push(request)
      return { accepted: true, sessionId: request.sessionId }
    },
    async resolveAgent(sessionId) {
      const agent = agentsMap.get(sessionId)
      if (!agent) return { error: { code: 'session/not-found', message: `missing ${sessionId}` } }
      return { agent }
    },
  }
  if (typeof nativeDeliveryStatus === 'function') {
    sessionController.deliveryStatus = nativeDeliveryStatus
  }

  const ctx = {
    sessionController,
    sessions: {
      async flush() {},
    },
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {
        const arr = listeners.get(event)
        if (arr) {
          const idx = arr.indexOf(handler)
          if (idx !== -1) arr.splice(idx, 1)
        }
      }
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => cleanup?.()
    },
    get(service) {
      if (service === 'agents') {
        return {
          get: id => agentsMap.get(id),
          list: () => [...agentsMap.values()],
        }
      }
      if (service === 'sessionQuery') {
        return {
          async observeSession(sessionId) {
            if (sessionErrors.has(sessionId)) throw sessionErrors.get(sessionId)
            const events = sessionEvents.get(sessionId)
            if (!events) throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
            return {
              events,
              inheritedEventCount: 0,
              [Symbol.dispose]() {
                disposedObservations.push(sessionId)
              },
            }
          },
        }
      }
      if (service === 'attachments' && typeof admitPromptContent === 'function') {
        return { admitPromptContent }
      }
      if (service === 'remoteAccess') {
        return {
          async allows({ id }) {
            return typeof remoteAllowed === 'function' ? remoteAllowed(id) : remoteAllowed
          },
        }
      }
      return undefined
    },
    async runHook(event, payload, terminalNext) {
      const handlers = listeners.get(event) ?? []
      let idx = 0
      const next = async () => {
        if (idx < handlers.length) {
          const fn = handlers[idx++]
          return fn(payload, next)
        }
        return terminalNext()
      }
      return next()
    },
    dispose() {
      while (cleanups.length > 0) cleanups.pop()()
    },
    promptCalls,
    disposedObservations,
  }
  return ctx
}

function makeFakeAgent(sessionId, { zeroWakeNote = false, status = 'idle' } = {}) {
  const followups = []
  const steers = []
  const notes = []
  const cancelled = []
  const events = []
  let eventSeq = 0
  let msgSeq = 0
  const queueLengths = { 'next-turn': 0, 'next-step': 0, note: 0 }
  const recordSplice = (target, msg) => {
    // Mirror real DSH ReactLoop.send() -> inbox.splice() so D2 event-log queries
    // (`inspectDeliveryStatusFromEvents`) observe enqueued deliveries as `queued`
    // rather than `not_found` if periodic reconcile fires under slow CI load (#3340).
    const entry = msg?.id !== undefined ? msg : { ...msg, id: `fake-${sessionId}-${++msgSeq}` }
    const start = queueLengths[target] ?? 0
    queueLengths[target] = start + 1
    events.push({
      seq: ++eventSeq,
      type: 'agent/inbox/spliced',
      data: { target, start, removedCount: 0, inserted: [entry] },
    })
  }
  const agent = {
    id: sessionId,
    status,
    session: { id: sessionId, snapshotEvents: () => [...events] },
    inbox: {
      nextStep: [],
      nextTurn: [],
      remove(id) {
        for (const list of [this.nextStep, this.nextTurn]) {
          const at = list.findIndex(m => m.id === id)
          if (at !== -1) {
            list.splice(at, 1)
            return true
          }
        }
        return false
      },
    },
    capabilities: { zeroWakeNote },
    followup(msg, opts) {
      recordSplice('next-turn', msg)
      followups.push({ msg, opts })
    },
    steer(msg, opts) {
      recordSplice('next-step', msg)
      steers.push({ msg, opts })
    },
    cancel(reason) { cancelled.push(reason) },
    followups,
    steers,
    notes,
    cancelled,
  }
  if (zeroWakeNote) {
    agent.appendNote = (msg, opts) => {
      recordSplice('note', msg)
      notes.push({ msg, opts })
    }
  }
  return agent
}

const eventually = async (check, ms = 1000) => {
  const deadline = Date.now() + ms
  while (!check() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  return check()
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true })
  }
})

describe('W2-A dsh-adapter + delivery + resume', () => {
  it('D2 inspectDeliveryStatusFromEvents replays real DSH inbox splices, fork boundary, and tool/result error codes', () => {
    const events = [
      // Inherited parent events (indices 0..3)
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'agent/inbox/spliced', data: { target: 'note', start: 0, removedCount: 0, inserted: [{ id: 'n0', source: { idempotencyKey: 'inherited-note' } }] } },
      { seq: 3, type: 'user/message', data: { source: { idempotencyKey: 'inherited-key' } } },
      { seq: 4, type: 'turn/end', data: { reason: { kind: 'completed' } } },
      // Fork boundary at index 4 (`inheritedEventCount = 4`)
      { seq: 5, type: 'session/end-seed', data: { inherited: true } },
      { seq: 6, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'm1', source: { idempotencyKey: 'b3-key' } }] } },
      { seq: 7, type: 'turn/start', data: { turn: 2 } },
      // Real DSH claim splice: `{ target, start, removedCount, inserted: [], outcome: 'claimed' }`
      { seq: 8, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'claimed' } },
      { seq: 9, type: 'tool/call', data: { callId: 'c1', name: 'read_file' } },
      { seq: 10, type: 'tool/result', data: { message: { source: { callId: 'c1', toolName: 'read_file' } } } },
      { seq: 11, type: 'tool/call', data: { callId: 'c2', name: 'bash' } },
      { seq: 12, type: 'tool/result', data: { message: { source: { callId: 'c2', toolName: 'bash' } }, error: { code: 'TOOL_OUTCOME_UNKNOWN' } } },
      { seq: 13, type: 'tool/call', data: { callId: 'c3', name: 'write_file' } },
    ]

    const inherited = inspectDeliveryStatusFromEvents(events, { idempotencyKey: 'inherited-key' }, { inheritedEventCount: 4, liveStatus: 'idle' })
    assert.equal(inherited.status, 'not_found')

    // B3/B4 crash window: claimed via splice before user/message, host is idle -> aborted with c2 (TOOL_OUTCOME_UNKNOWN) + c3 (still open), NOT c1 (completed cleanly).
    const crashed = inspectDeliveryStatusFromEvents(events, { idempotencyKey: 'b3-key' }, { inheritedEventCount: 4, liveStatus: 'idle' })
    assert.equal(crashed.status, 'aborted')
    assert.equal(crashed.consumed, false)
    assert.equal(crashed.cancelCause, 'interrupted')
    assert.deepEqual(crashed.interruptedTools, ['bash', 'write_file'])

    const live = inspectDeliveryStatusFromEvents(events, { idempotencyKey: 'b3-key' }, { inheritedEventCount: 4, liveStatus: 'running' })
    assert.equal(live.status, 'running')
    assert.equal(live.turn, 2)

    // Canceled splice before consumption -> aborted, consumed: false
    const canceledEvents = [
      { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'm9', source: { idempotencyKey: 'cancel-key' } }] } },
      { seq: 2, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } },
    ]
    const canceled = inspectDeliveryStatusFromEvents(canceledEvents, { idempotencyKey: 'cancel-key' }, { liveStatus: 'idle' })
    assert.equal(canceled.status, 'aborted')
    assert.equal(canceled.consumed, false)
  })

  it('D2 native deliveryStatus uses flat { sessionId, ...query }, disposes observeSession, and propagates I/O errors', async () => {
    const home = makeHome()
    const seenReqs = []
    const ctxNative = makeFakeCtx({
      sessionEvents: new Map([['sess-valid-b1', []]]),
      nativeDeliveryStatus: async (req) => {
        seenReqs.push(req)
        if (req.sessionId === 'sess-native') {
          return { status: 'completed', consumed: true, toolCalls: 0, interruptedTools: [] }
        }
        return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
      },
    })
    const rtNative = { ctx: ctxNative, home, readOnly: () => undefined, warn: () => {} }
    installCoordDb(rtNative)
    installAdapter(rtNative)

    const res = await rtNative.queryDeliveryStatus('sess-native', { idempotencyKey: 'k1' })
    assert.equal(res.status, 'completed')
    assert.deepEqual(seenReqs[0], { sessionId: 'sess-native', idempotencyKey: 'k1' })

    // Native D2 returning `not_found` for a valid indexed session on disk (B1) stays `not_found` (and disposes probe lease).
    const validDir = join(home, 'sessions', 'cwd1', 'sess-valid-b1')
    mkdirSync(validDir, { recursive: true })
    writeFileSync(join(validDir, 'session.v4.jsonl'), '{"type":"header"}\n', 'utf8')
    const b1Res = await rtNative.queryDeliveryStatus('sess-valid-b1', { idempotencyKey: 'unsent' })
    assert.equal(b1Res.status, 'not_found')
    assert.deepEqual(ctxNative.disposedObservations, ['sess-valid-b1'])

    // Native D2 returning `not_found` when persisted file exists on disk but observeSession throws not-found (B6a corrupt header) -> fails closed!
    const corruptDir = join(home, 'sessions', 'cwd1', 'sess-native-corrupt')
    mkdirSync(corruptDir, { recursive: true })
    writeFileSync(join(corruptDir, 'session.v4.jsonl'), '{corrupt-header\n', 'utf8')
    await assert.rejects(
      () => rtNative.queryDeliveryStatus('sess-native-corrupt', { idempotencyKey: 'k-corrupt' }),
      err => err.code === 'session/log_unreadable',
    )
    ctxNative.dispose()

    // Fallback observeSession disposes lease and propagates non-not-found errors.
    const ctxFallback = makeFakeCtx({
      sessionEvents: new Map([['sess-ok', []]]),
      sessionErrors: new Map([['sess-io-err', Object.assign(new Error('EIO disk error'), { code: 'EIO' })]]),
    })
    const rtFallback = { ctx: ctxFallback, home: makeHome(), readOnly: () => undefined, warn: () => {} }
    installCoordDb(rtFallback)
    installAdapter(rtFallback)

    const okStatus = await rtFallback.queryDeliveryStatus('sess-ok', { idempotencyKey: 'missing' })
    assert.equal(okStatus.status, 'not_found')
    assert.deepEqual(ctxFallback.disposedObservations, ['sess-ok'])

    const notFoundStatus = await rtFallback.queryDeliveryStatus('sess-absent', { idempotencyKey: 'missing' })
    assert.equal(notFoundStatus.status, 'not_found')
    const lateDir = join(rtFallback.home, 'sessions', 'cwd-late', 'sess-absent')
    mkdirSync(lateDir, { recursive: true })
    writeFileSync(join(lateDir, 'session.v4.jsonl'), '{corrupt-header\n', 'utf8')
    await assert.rejects(
      () => rtFallback.queryDeliveryStatus('sess-absent', { idempotencyKey: 'missing' }),
      err => err.code === 'session/log_unreadable',
    )

    await assert.rejects(
      () => rtFallback.queryDeliveryStatus('sess-io-err', { idempotencyKey: 'k2' }),
      err => err.code === 'EIO',
    )

    // B6 corrupt-header case: DSH skipped indexing and threw SESSION_QUERY_SESSION_NOT_FOUND,
    // while the persisted `.jsonl` file exists on disk (both real nested `<cwdKey>/<sessionId>/session.v4.jsonl`
    // and flat `<sessionId>.jsonl` layouts) -> MUST throw `session/log_unreadable`!
    const sessionsDir = join(rtFallback.home, 'sessions')
    mkdirSync(sessionsDir, { recursive: true })
    writeFileSync(join(sessionsDir, 'sess-corrupt-hdr.jsonl'), '{corrupt-header\n', 'utf8')
    await assert.rejects(
      () => rtFallback.queryDeliveryStatus('sess-corrupt-hdr', { idempotencyKey: 'k3' }),
      err => err.code === 'session/log_unreadable',
    )
    const nestedDir = join(sessionsDir, 'cwd-hash-1', 'sess-nested-corrupt')
    mkdirSync(nestedDir, { recursive: true })
    writeFileSync(join(nestedDir, 'session.v4.jsonl'), '{corrupt-header\n', 'utf8')
    await assert.rejects(
      () => rtFallback.queryDeliveryStatus('sess-nested-corrupt', { idempotencyKey: 'k3b' }),
      err => err.code === 'session/log_unreadable',
    )
    // Short/prefix sessionId must NOT falsely match sibling file or directory names.
    const shortNotFound = await rtFallback.queryDeliveryStatus('sess', { idempotencyKey: 'k4' })
    assert.equal(shortNotFound.status, 'not_found')
    ctxFallback.dispose()
  })

  it('async persisted-session probe scans exact files across roots to depth 3 and tolerates filesystem errors', async () => {
    const baseA = makeHome()
    const baseB = makeHome()
    const rootA = join(baseA, 'sessions')
    const rootB = join(baseB, 'sessions')
    const probe = createPersistedSessionFileProbe(() => [rootA, rootB, join(baseA, 'missing-root')])

    assert.equal(await probe(''), false)
    assert.equal(await probe(123), false)
    assert.equal(await probe('absent-session'), false)

    const depth3 = join(rootA, 'one', 'two', 'three')
    mkdirSync(depth3, { recursive: true })
    writeFileSync(join(depth3, 'depth-three.jsonl'), '{}\n', 'utf8')
    assert.equal(await probe('depth-three'), true)
    assert.equal(await probe('depth'), false)

    const depth4 = join(depth3, 'four')
    mkdirSync(depth4, { recursive: true })
    writeFileSync(join(depth4, 'depth-four.jsonl'), '{}\n', 'utf8')
    assert.equal(await probe('depth-four'), false)

    const realLayout = join(rootB, 'cwd-key', 'real-layout')
    mkdirSync(realLayout, { recursive: true })
    writeFileSync(join(realLayout, 'session.v4.jsonl.zst'), 'compressed\n', 'utf8')
    assert.equal(await probe('real-layout'), true)

    const rotatedDir = join(rootB, 'rot', 'one', 'two')
    mkdirSync(rotatedDir, { recursive: true })
    writeFileSync(join(rotatedDir, 'prefix-rotated-session.jsonl.1'), '{}\n', 'utf8')
    assert.equal(await probe('rotated-session'), true)

    const errorBase = makeHome()
    const errorRoot = join(errorBase, 'sessions')
    const blocked = join(errorRoot, 'blocked')
    mkdirSync(blocked, { recursive: true })
    writeFileSync(join(blocked, 'blocked-session.jsonl'), '{}\n', 'utf8')
    const errorProbe = createPersistedSessionFileProbe(() => [errorRoot, join(errorBase, 'missing-root')])
    if (process.platform !== 'win32') {
      chmodSync(blocked, 0)
      try {
        const blockedResult = await errorProbe('blocked-session')
        if (process.getuid?.() !== 0) assert.equal(blockedResult, false)
      } finally {
        chmodSync(blocked, 0o700)
      }
    }
    assert.equal(await errorProbe('still-absent'), false)
  })

  it('async persisted-session probe coalesces concurrent true scans, never caches a miss, and re-probes when a file appears mid-scan', async () => {
    const base = makeHome()
    const root = join(base, 'sessions')
    mkdirSync(join(root, 'one', 'two', 'three'), { recursive: true })
    const probe = createPersistedSessionFileProbe(() => [root])

    const first = probe('late-session')
    let settled = false
    void first.then(() => { settled = true }, () => { settled = true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(settled, false)
    assert.equal(await first, false)

    const sessionDir = join(root, 'one', 'late-session')
    mkdirSync(sessionDir, { recursive: true })
    writeFileSync(join(sessionDir, 'session.v4.jsonl'), '{}\n', 'utf8')
    assert.equal(await probe('late-session'), true)

    // Deterministic mid-probe race: scan #1 starts before the file appears and pauses;
    // the file is created; callers #2 and #3 join scan #1 while in-flight.
    // Scan #1 returns false, while callers #2 and #3 share ONE fresh follow-up scan and both return true.
    let releaseFirstScan
    let filePresent = false
    let scanCalls = 0
    const controlledProbe = createPersistedSessionFileProbe(() => [root], {
      scan: async () => {
        const call = ++scanCalls
        const seenAtStart = filePresent
        if (call === 1) {
          await new Promise(resolve => { releaseFirstScan = resolve })
        }
        return seenAtStart
      },
    })

    const caller1 = controlledProbe('mid-race-session')
    filePresent = true
    const caller2 = controlledProbe('mid-race-session')
    const caller3 = controlledProbe('mid-race-session')
    assert.equal(scanCalls, 1, 'callers #2 and #3 must join scan #1 while it is still in-flight')

    releaseFirstScan()
    const [r1, r2, r3] = await Promise.all([caller1, caller2, caller3])
    assert.equal(r1, false, 'caller #1 started before the file existed')
    assert.equal(r2, true, 'caller #2 must re-probe after joining a stale false scan')
    assert.equal(r3, true, 'caller #3 must also observe the file via the shared follow-up scan')
    assert.equal(scanCalls, 2, 'concurrent joiners share a single fresh follow-up scan')

    // Concurrent true scans coalesce into a single scan without re-probing.
    let releaseTrueScan
    let trueScanCalls = 0
    const coalescedTrueProbe = createPersistedSessionFileProbe(() => [root], {
      scan: async () => {
        trueScanCalls += 1
        await new Promise(resolve => { releaseTrueScan = resolve })
        return true
      },
    })
    const hit1 = coalescedTrueProbe('hit-session')
    const hit2 = coalescedTrueProbe('hit-session')
    releaseTrueScan()
    assert.deepEqual(await Promise.all([hit1, hit2]), [true, true])
    assert.equal(trueScanCalls, 1, 'concurrent true probes must coalesce into one scan')
  })

  it('D1 fallback buffers note without waking and acks ONLY note seq without touching earlier unread request', async () => {
    const home = makeHome()
    const agent = makeFakeAgent('sess-fg-1', { zeroWakeNote: false })
    const ctx = makeFakeCtx({ agentsMap: new Map([['sess-fg-1', agent]]) })
    const rt = {
      ctx,
      home,
      state: { bots: { botA: { id: 'botA', name: 'Alpha', sessionId: 'sess-fg-1' } }, rooms: {}, exchanges: [] },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      roomOf: () => undefined,
      chatOf: id => rt.state.bots[id]?.sessionId,
      ledger: { importer() {}, records: () => [], append() {}, written: async () => {}, drop() {} },
    }
    installCoordDb(rt)
    installAdapter(rt)
    installDelivery(rt)

    const { work } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-fg-1' })

    // Insert seq 1 unread waking request first, then seq 2 silent note.
    rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: 'Important task', wake: true })
    await rt.deliver({
      fromId: 'botA',
      toId: 'botA',
      sessionId: 'sess-fg-1',
      role: 'note',
      text: 'FYI background status update',
      wake: false,
    })
    assert.equal(agent.followups.length, 0)
    assert.equal(rt.coordDb.listInbox(work.workId, { unreadOnly: true }).length, 2)

    // Pre-step with only non-waking context does NOT attach note.
    const nonWakingDecision = await ctx.runHook('agent/pre-step', {
      agent,
      step: 1,
      messages: [{ source: { kind: 'time-context' } }],
    }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'time-context' } }] }))
    assert.equal(nonWakingDecision.messages.length, 1)

    // Pre-step with waking user message prepends note without marking SQLite read yet.
    const wakingDecision = await ctx.runHook('agent/pre-step', {
      agent,
      step: 1,
      messages: [{ source: { kind: 'user' } }],
    }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' } }] }))
    assert.equal(wakingDecision.messages.length, 2)
    assert.equal(wakingDecision.messages[0].source.coordNoteSeq, 2)
    assert.equal(rt.coordDb.listInbox(work.workId, { unreadOnly: true }).length, 2)

    // The saved generation takes effect even before old notes are acknowledged.
    rt.state.bots.botA.foregroundNoteGeneration = 'clean-part'
    await rt.dispatchNote(work.workId, 'New note', { idempotencyKey: 'new-note' })
    const afterRecovery = await ctx.runHook('agent/pre-step', {
      agent,
      step: 1,
      messages: [{ source: { kind: 'user' } }],
    }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' } }] }))
    assert.deepEqual(afterRecovery.messages[0].content, [{ type: 'text', text: 'New note' }])
    assert.equal(afterRecovery.messages.length, 2)

    // Acking note seq 2 via `turn/user-message` must wait for persistence and mark ONLY seq 2 read, leaving seq 1 unread!
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-fg-1',
      turn: 1,
      source: wakingDecision.messages[0].source,
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    const remaining = rt.coordDb.listInbox(work.workId, { unreadOnly: true })
    assert.deepEqual(remaining.map(row => [row.seq, row.kind]), [[1, 'request'], [3, 'note']])
    ctx.dispose()
  })

  it('D1 native appendNote delivers immediately with coordNoteSeq for clean ack', async () => {
    const home = makeHome()
    const agent = makeFakeAgent('sess-fg-2', { zeroWakeNote: true })
    const ctx = makeFakeCtx({ capabilities: { zeroWakeNote: true }, agentsMap: new Map([['sess-fg-2', agent]]) })
    const rt = {
      ctx,
      home,
      state: { bots: { botA: { id: 'botA', name: 'Alpha', sessionId: 'sess-fg-2' } }, rooms: {}, exchanges: [] },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      roomOf: () => undefined,
      chatOf: id => rt.state.bots[id]?.sessionId,
      ledger: { importer() {}, records: () => [], append() {}, written: async () => {}, drop() {} },
    }
    installCoordDb(rt)
    installAdapter(rt)
    installDelivery(rt)

    const { work } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-fg-2' })
    rt.state.bots.botA.foregroundNoteGeneration = 'clean-part'
    const res = await rt.dispatchNote(work.workId, 'Native zero-wake note', { idempotencyKey: 'note-1' })
    assert.equal(res.delivered, true)
    assert.equal(res.queuedInDb, true)
    assert.equal(agent.notes.length, 1)
    assert.equal(agent.notes[0].msg.source.coordWorkId, work.workId)
    assert.equal(agent.notes[0].msg.source.coordNoteSeq, 1)

    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-fg-2',
      turn: 1,
      source: agent.notes[0].msg.source,
    })
    assert.equal(rt.coordDb.listInbox(work.workId, { unreadOnly: true }).length, 1, 'coordNoteSeq ack must wait for flush checkpoint')
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(rt.coordDb.listInbox(work.workId, { unreadOnly: true }).length, 0)
    ctx.dispose()
  })

  it('D1 explicit task-session cancellation note stays unread in fgWork when task is terminal, rebinds when active, and never bleeds into foreground drain', async () => {
    const home = makeHome()
    const fgSession = 'sess-fg-cancel-target'
    const taskSession = 'sess-task-cancel-target'
    const activeTaskSession = 'sess-task-active-target'
    const fgAgent = makeFakeAgent(fgSession, { zeroWakeNote: true })
    const taskAgent = makeFakeAgent(taskSession, { zeroWakeNote: true })
    const activeTaskAgent = makeFakeAgent(activeTaskSession, { zeroWakeNote: true })
    const ctx = makeFakeCtx({
      capabilities: { zeroWakeNote: true },
      agentsMap: new Map([[fgSession, fgAgent], [taskSession, taskAgent], [activeTaskSession, activeTaskAgent]]),
    })
    const rt = {
      ctx,
      home,
      state: { bots: { botA: { id: 'botA', name: 'Alpha', sessionId: fgSession, tasks: [] } }, rooms: {}, exchanges: [] },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      roomOf: () => undefined,
      chatOf: id => rt.state.bots[id]?.sessionId,
      ledger: { importer() {}, records: () => [], append() {}, written: async () => {}, drop() {} },
    }
    installCoordDb(rt)
    installAdapter(rt)

    const { work: fgWork } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: fgSession })
    const { work: taskWork } = rt.coordDb.createWork({
      workId: 'task-cancelled-1',
      botId: 'botA',
      kind: 'task',
      status: 'running',
      sessionId: taskSession,
    })
    rt.coordDb.stopWork(taskWork.workId, { reason: 'Cancelled by the user.', by: 'user' })

    const cancelText = '[Work #W1 cancelled by The user · no reply needed]\nCancelled by the user.'
    const res = await rt.dispatchNote('foreground:botA', cancelText, {
      workId: fgWork.workId,
      sessionId: taskSession,
      dedupKey: 'cancel:task-cancelled-1',
      idempotencyKey: 'cancel:task-cancelled-1',
      payload: { renderedText: cancelText, role: 'cancelled' },
    })
    assert.equal(res.delivered, true)
    assert.equal(res.queuedInDb, true)
    assert.equal(taskAgent.notes.length, 1)
    assert.equal(fgAgent.notes.length, 0)
    assert.equal(taskAgent.notes[0].msg.source.coordWorkId, fgWork.workId)
    assert.equal(rt.coordDb.listInbox(taskWork.workId).filter(row => row.kind === 'note').length, 0, 'must not archive onto terminal work')
    const fgScopedNotes = rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).filter(row => row.kind === 'note')
    assert.equal(fgScopedNotes.length, 1)
    assert.equal(fgScopedNotes[0].archived, false)
    assert.equal(fgScopedNotes[0].readAt, null)
    assert.equal(fgScopedNotes[0].payload.targetSessionId, taskSession)

    // Non-terminal task work still rebinds directly without touching fgWork.
    const { work: activeWork } = rt.coordDb.createWork({
      workId: 'task-active-1',
      botId: 'botA',
      kind: 'task',
      status: 'running',
      sessionId: activeTaskSession,
    })
    const activeRes = await rt.dispatchNote('foreground:botA', 'Active task FYI', {
      workId: fgWork.workId,
      sessionId: activeTaskSession,
      dedupKey: 'active-task-note',
      idempotencyKey: 'active-task-note',
    })
    assert.equal(activeRes.delivered, true)
    assert.equal(activeRes.queuedInDb, true)
    assert.equal(activeTaskAgent.notes.length, 1)
    assert.equal(activeTaskAgent.notes[0].msg.source.coordWorkId, activeWork.workId)
    assert.equal(rt.coordDb.listInbox(activeWork.workId, { unreadOnly: true }).filter(row => row.kind === 'note').length, 1)
    assert.equal(rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).filter(row => row.kind === 'note').length, 1)

    const foreign = await rt.dispatchNote('foreground:botA', 'Must not cross session scope', {
      workId: fgWork.workId,
      sessionId: 'sess-not-owned-by-botA',
      dedupKey: 'foreign-session-note',
      idempotencyKey: 'foreign-session-note',
    })
    assert.equal(foreign.delivered, false)
    assert.equal(foreign.queuedInDb, false)
    assert.equal(rt.coordDb.listInbox(fgWork.workId).filter(row => row.kind === 'note').length, 1)

    assert.equal(await rt.drainPendingNotes(fgSession), 0, 'a note scoped to the task session must not drain into the foreground DM')
    assert.equal(fgAgent.notes.length, 0)

    rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'ordinary-foreground-note',
      bodyPreview: 'Ordinary foreground note',
      payload: { renderedText: 'Ordinary foreground note' },
      wake: false,
    })
    assert.equal(await rt.drainPendingNotes(fgSession), 1, 'ordinary foreground notes must still drain')
    assert.equal(fgAgent.notes.length, 1)
    assert.equal(fgAgent.notes[0].msg.content[0].text, 'Ordinary foreground note')
    ctx.dispose()
  })

  it('D1 retired /new-part foreground segment with historical task work stays foreground and never appends to oldFg', async () => {
    const home = makeHome()
    const oldFg = 'sess-fg-old-part'
    const freshFg = 'sess-fg-fresh-part'
    const oldAgent = makeFakeAgent(oldFg, { zeroWakeNote: true })
    const freshAgent = makeFakeAgent(freshFg, { zeroWakeNote: true })
    let resolvedOld = false
    const ctx = makeFakeCtx({
      capabilities: { zeroWakeNote: true },
      agentsMap: new Map([[oldFg, oldAgent], [freshFg, freshAgent]]),
    })
    const rt = {
      ctx,
      home,
      state: {
        bots: {
          botA: {
            id: 'botA',
            name: 'Alpha',
            sessionId: freshFg,
            foregroundNoteGeneration: freshFg,
            segments: [{ sessionId: oldFg }],
            tasks: [],
          },
        },
        rooms: {},
        exchanges: [],
      },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      roomOf: () => undefined,
      chatOf: id => rt.state.bots[id]?.sessionId,
      selfOf: id => (id === oldFg || id === freshFg ? 'botA' : undefined),
      resolveAgent: async (sid) => {
        if (sid === oldFg) resolvedOld = true
        return sid === oldFg ? oldAgent : freshAgent
      },
      ledger: { importer() {}, records: () => [], append() {}, written: async () => {}, drop() {} },
    }
    installCoordDb(rt)
    installAdapter(rt)

    const { work: fgWork } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: freshFg })
    const { work: historicalTask } = rt.coordDb.createWork({
      workId: 'hist-task-on-old-fg',
      botId: 'botA',
      kind: 'task',
      status: 'running',
      sessionId: oldFg,
    })

    const res = await rt.dispatchNote('foreground:botA', 'Note targeting stale oldFg', {
      workId: fgWork.workId,
      sessionId: oldFg,
      dedupKey: 'stale-old-fg-note',
      idempotencyKey: 'stale-old-fg-note',
    })
    assert.equal(res.delivered, false)
    assert.equal(res.queuedInDb, true)
    assert.equal(resolvedOld, false)
    assert.equal(oldAgent.notes.length, 0, 'must not append into retired foreground segment')
    assert.equal(rt.coordDb.listInbox(historicalTask.workId).filter(row => row.kind === 'note').length, 0)
    const stored = rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).filter(row => row.kind === 'note')
    assert.equal(stored.length, 1)
    assert.equal(stored[0].payload.targetSessionId, undefined)
    assert.equal(stored[0].payload.foregroundGeneration, freshFg)

    assert.equal(await rt.drainPendingNotes(oldFg), 0, 'retired foreground segment must not drain fgWork notes')
    assert.equal(oldAgent.notes.length, 0)
    assert.equal(await rt.drainPendingNotes(freshFg), 1, 'live foreground segment drains the queued note')
    assert.equal(freshAgent.notes.length, 1)
    assert.equal(freshAgent.notes[0].msg.content[0].text, 'Note targeting stale oldFg')
    ctx.dispose()
  })

  it('D1 dispatchNote without workId validates opts.sessionId before creating fgWork and never pollutes fgWork.sessionId', async () => {
    const home = makeHome()
    const fgA = 'sess-fg-a-clean'
    const taskA = 'sess-task-a-nowork'
    const fgB = 'sess-fg-b-clean'
    const taskB = 'sess-task-b-stopped'
    const fgC = 'sess-fg-c-clean'
    const taskC = 'sess-task-c-running'
    const foreignSession = 'sess-foreign-unowned'
    const agentsMap = new Map([
      [fgA, makeFakeAgent(fgA, { zeroWakeNote: true })],
      [taskA, makeFakeAgent(taskA, { zeroWakeNote: true })],
      [fgB, makeFakeAgent(fgB, { zeroWakeNote: true })],
      [taskB, makeFakeAgent(taskB, { zeroWakeNote: true })],
      [fgC, makeFakeAgent(fgC, { zeroWakeNote: true })],
      [taskC, makeFakeAgent(taskC, { zeroWakeNote: true })],
      [foreignSession, makeFakeAgent(foreignSession, { zeroWakeNote: true })],
    ])
    const ctx = makeFakeCtx({ capabilities: { zeroWakeNote: true }, agentsMap })
    const rt = {
      ctx,
      home,
      state: {
        bots: {
          botA: { id: 'botA', name: 'A', sessionId: fgA, tasks: [{ id: 'ta', sessionId: taskA, status: 'stopped' }] },
          botB: { id: 'botB', name: 'B', sessionId: fgB, tasks: [] },
          botC: { id: 'botC', name: 'C', sessionId: fgC, tasks: [] },
        },
        rooms: {},
        exchanges: [],
      },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      roomOf: () => undefined,
      chatOf: id => rt.state.bots[id]?.sessionId,
      ledger: { importer() {}, records: () => [], append() {}, written: async () => {}, drop() {} },
    }
    installCoordDb(rt)
    installAdapter(rt)

    const rejected = await rt.dispatchNote('foreground:botA', 'Injected foreign note', {
      sessionId: foreignSession,
      dedupKey: 'foreign-init-1',
      idempotencyKey: 'foreign-init-1',
    })
    assert.equal(rejected.delivered, false)
    assert.equal(rejected.queuedInDb, false)
    assert.equal(rt.coordDb.getForegroundWork('botA'), undefined, 'foreign session must not create fgWork')
    assert.equal(agentsMap.get(foreignSession).notes.length, 0)

    const ownedNoWork = await rt.dispatchNote('foreground:botA', 'Scoped note without task work row', {
      sessionId: taskA,
      dedupKey: 'owned-nowork-1',
      idempotencyKey: 'owned-nowork-1',
    })
    assert.equal(ownedNoWork.delivered, true)
    assert.equal(ownedNoWork.queuedInDb, true)
    const createdFgA = rt.coordDb.getForegroundWork('botA')
    assert.equal(createdFgA.sessionId, fgA, 'fgWork.sessionId must use rt.chatOf, never caller opts.sessionId')
    assert.equal(rt.coordDb.listInbox(createdFgA.workId, { unreadOnly: true })[0]?.payload.targetSessionId, taskA)
    assert.equal(agentsMap.get(taskA).notes.length, 1)
    assert.equal(agentsMap.get(fgA).notes.length, 0)

    const { work: stoppedB } = rt.coordDb.createWork({
      workId: 'task-b-stopped-1',
      botId: 'botB',
      kind: 'task',
      status: 'running',
      sessionId: taskB,
    })
    rt.coordDb.stopWork(stoppedB.workId, { reason: 'done', by: 'user' })
    const ownedStopped = await rt.dispatchNote('fg:botB', 'Cancel note for stopped taskB', {
      sessionId: taskB,
      dedupKey: 'owned-stopped-b',
      idempotencyKey: 'owned-stopped-b',
    })
    assert.equal(ownedStopped.delivered, true)
    assert.equal(ownedStopped.queuedInDb, true)
    const createdFgB = rt.coordDb.getForegroundWork('botB')
    assert.equal(createdFgB.sessionId, fgB)
    assert.equal(rt.coordDb.listInbox(createdFgB.workId, { unreadOnly: true })[0]?.payload.targetSessionId, taskB)

    const { work: runningC } = rt.coordDb.createWork({
      workId: 'task-c-running-1',
      botId: 'botC',
      kind: 'task',
      status: 'running',
      sessionId: taskC,
    })
    const ownedRunning = await rt.dispatchNote('fg:botC', 'FYI for running taskC', {
      sessionId: taskC,
      dedupKey: 'owned-running-c',
      idempotencyKey: 'owned-running-c',
    })
    assert.equal(ownedRunning.delivered, true)
    assert.equal(ownedRunning.queuedInDb, true)
    assert.equal(rt.coordDb.getForegroundWork('botC'), undefined, 'active task work rebinds without creating fgWork')
    assert.equal(rt.coordDb.listInbox(runningC.workId, { unreadOnly: true })[0]?.payload.targetSessionId, taskC)
    ctx.dispose()
  })

  it('D1 scheduler dispatchClaimedWork, ackInbox, yieldWork, and retireForegroundNotes never leak or consume another session scoped note', async () => {
    const home = makeHome()
    const fgSession = 'sess-fg-sched'
    const groupSession = 'sess-group-sched'
    const fgAgent = makeFakeAgent(fgSession, { zeroWakeNote: true })
    const groupAgent = makeFakeAgent(groupSession, { zeroWakeNote: true })
    const agentsMap = new Map([[fgSession, fgAgent], [groupSession, groupAgent]])
    const ctx = makeFakeCtx({ capabilities: { zeroWakeNote: true }, agentsMap })
    const rt = {
      ctx,
      home,
      state: { bots: { botA: { id: 'botA', name: 'Alpha', sessionId: fgSession, tasks: [] } }, rooms: {}, exchanges: [] },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      roomOf: () => undefined,
      chatOf: id => rt.state.bots[id]?.sessionId,
      groupOwners: new Map([[groupSession, { botId: 'botA', roomId: 'r1' }]]),
      selfOf: id => (id === fgSession ? 'botA' : rt.groupOwners.get(id)?.botId),
      resolveLogicalSession: addr => (addr === 'foreground:botA' ? fgSession : undefined),
      resolveAgent: async sid => agentsMap.get(sid),
      ledger: { importer() {}, records: () => [], append() {}, written: async () => {}, drop() {} },
    }
    installCoordDb(rt)
    installAdapter(rt)

    const { work: fgWork } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: fgSession })
    const scoped = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'scoped-grp-1',
      bodyPreview: 'Group cancellation notice',
      payload: { renderedText: 'Group cancellation notice', targetSessionId: groupSession },
      wake: false,
    }).message
    const fgNote = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'unscoped-fg-1',
      bodyPreview: 'Foreground FYI',
      payload: { renderedText: 'Foreground FYI' },
      wake: false,
    }).message
    const waking = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'result',
      dedupKey: 'fg-result-1',
      bodyPreview: 'Foreground result',
      payload: { renderedText: 'Foreground result' },
      wake: true,
    }).message

    await rt.kickScheduler({ workId: fgWork.workId })
    assert.equal(fgAgent.followups.length, 1)
    assert.equal(fgAgent.followups[0].msg.source.coordThroughSeq, waking.seq)
    assert.equal(fgAgent.notes.length, 1, 'scoped group note must not leak into foreground DM')
    assert.equal(fgAgent.notes[0].msg.content[0].text, 'Foreground FYI')

    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: fgSession,
      turn: 2,
      source: fgAgent.followups[0].msg.source,
    })
    assert.deepEqual(
      rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).map(r => r.seq),
      [scoped.seq, fgNote.seq],
      'waking coordThroughSeq ackInbox must exclude notes until their own note commit persists',
    )
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: fgSession,
      turn: 2,
      source: fgAgent.notes[0].msg.source,
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.deepEqual(
      rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).map(r => r.seq),
      [scoped.seq],
      'persisted note commit must ack fgNote while leaving scoped note unread',
    )
    assert.ok(rt.coordDb.listInbox(fgWork.workId).find(r => r.seq === fgNote.seq).readAt !== null)

    // Committing the scoped note on the group session must not clobber fgWork.activeTurn.
    assert.equal(rt.coordDb.getWork(fgWork.workId).activeTurn, 2)
    assert.equal(await rt.drainPendingNotes(groupSession), 1)
    assert.equal(groupAgent.notes.length, 1)
    assert.equal(groupAgent.notes[0].msg.content[0].text, 'Group cancellation notice')

    // End the foreground turn first (yieldWork with ackThroughSeq) and verify scoped note stays unread until group commits.
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: fgSession, turn: 2, reasonKind: 'completed', text: 'ok' })
    assert.equal(rt.coordDb.getWork(fgWork.workId).status, 'idle')
    assert.deepEqual(rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).map(r => r.seq), [scoped.seq])

    // Rolling the foreground part must not retire unread non-foreground scoped notes.
    rt.state.bots.botA.foregroundNoteGeneration = 'fg-gen-2'
    rt.state.bots.botA.sessionId = 'fg-gen-2'
    rt.retireForegroundNotes('botA', 'fg-gen-2')
    assert.deepEqual(rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).map(r => r.seq), [scoped.seq])

    // Re-open activeTurn=4 on fgWork and confirm group session note commit leaves it intact.
    rt.coordDb.recordActiveTurn(fgWork.workId, 4)
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: groupSession,
      turn: 99,
      source: groupAgent.notes[0].msg.source,
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(rt.coordDb.getWork(fgWork.workId).activeTurn, 4)
    assert.equal(rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).length, 0)

    // A non-foreground work dispatched by the scheduler on groupSession also appends parked scoped notes.
    const parked = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'scoped-grp-2',
      bodyPreview: 'Second group notice',
      payload: { renderedText: 'Second group notice', targetSessionId: groupSession },
      wake: false,
    }).message
    const { work: nextGroupWork } = rt.coordDb.createWork({
      workId: 'grp-task-2',
      botId: 'botA',
      kind: 'task',
      status: 'idle',
      sessionId: groupSession,
    })
    rt.coordDb.receiveMessage({
      workId: nextGroupWork.workId,
      kind: 'request',
      dedupKey: 'grp-req-2',
      bodyPreview: 'Run next group task',
      payload: { renderedText: 'Run next group task' },
      wake: true,
    })
    await rt.kickScheduler({ workId: nextGroupWork.workId })
    assert.equal(groupAgent.notes.length, 2)
    assert.equal(groupAgent.notes[1].msg.source.coordWorkId, fgWork.workId)
    assert.equal(groupAgent.notes[1].msg.source.coordNoteSeq, parked.seq)
    ctx.dispose()
  })

  it('D1 cancelled group delegation note survives 0.2.2-rc.5 pre-step fallback on group session without leaking to foreground DM', async () => {
    const home = makeHome()
    const fgSession = 'sess-fg-022'
    const groupSession = 'sess-grp-022'
    const fgAgent = makeFakeAgent(fgSession, { zeroWakeNote: false })
    const groupAgent = makeFakeAgent(groupSession, { zeroWakeNote: false })
    const ctx = makeFakeCtx({
      capabilities: { zeroWakeNote: false },
      agentsMap: new Map([[fgSession, fgAgent], [groupSession, groupAgent]]),
    })
    const rt = {
      ctx,
      home,
      state: {
        bots: { botA: { id: 'botA', name: 'Alpha', sessionId: fgSession, foregroundNoteGeneration: 'gen-1', tasks: [] } },
        rooms: {},
        exchanges: [],
      },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      roomOf: () => undefined,
      chatOf: id => rt.state.bots[id]?.sessionId,
      groupOwners: new Map([[groupSession, { botId: 'botA', roomId: 'r1' }]]),
      selfOf: id => (id === fgSession ? 'botA' : rt.groupOwners.get(id)?.botId),
      ledger: { importer() {}, records: () => [], append() {}, written: async () => {}, drop() {} },
    }
    installCoordDb(rt)
    installAdapter(rt)

    const { work: fgWork } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: fgSession })
    const { work: groupWork } = rt.coordDb.createWork({
      workId: 'room-work-cancel-1',
      botId: 'botA',
      kind: 'room_work',
      roomId: 'r1',
      status: 'running',
      sessionId: groupSession,
    })
    // Mirrors cancel_work: stop the assignment first, then send silent note to snapshot.toSession.
    rt.coordDb.stopWork(groupWork.workId, { reason: 'No longer needed', by: 'lead' })

    const res = await rt.dispatchNote('foreground:botA', 'Cancelled: no longer needed', {
      workId: fgWork.workId,
      sessionId: groupSession,
      dedupKey: 'cancel:room-work-cancel-1',
      idempotencyKey: 'cancel:room-work-cancel-1',
      payload: { role: 'cancelled' },
    })
    assert.equal(res.delivered, false)
    assert.equal(res.queuedInDb, true)
    assert.equal(rt.coordDb.getWork(fgWork.workId).status, 'idle', 'silent note must never wake fgWork')
    assert.equal(rt.coordDb.listInbox(groupWork.workId).filter(r => r.kind === 'note').length, 0)
    const fgNotes = rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true })
    assert.equal(fgNotes.length, 1)
    assert.equal(fgNotes[0].archived, false)
    assert.equal(fgNotes[0].payload.targetSessionId, groupSession)
    assert.equal(fgNotes[0].payload.foregroundGeneration, undefined)

    const fgDecision = await ctx.runHook('agent/pre-step', {
      agent: fgAgent,
      step: 1,
      messages: [{ source: { kind: 'user' } }],
    }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' } }] }))
    assert.equal(fgDecision.messages.length, 1, 'foreground DM must not receive group cancellation note')

    const grpDecision = await ctx.runHook('agent/pre-step', {
      agent: groupAgent,
      step: 1,
      messages: [{ source: { kind: 'user' } }],
    }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' } }] }))
    assert.equal(grpDecision.messages.length, 2, 'group session must receive its cancellation note on next turn')
    assert.equal(grpDecision.messages[0].content[0].text, 'Cancelled: no longer needed')
    assert.equal(grpDecision.messages[0].source.coordWorkId, fgWork.workId)
    assert.equal(grpDecision.messages[0].source.coordNoteSeq, fgNotes[0].seq)

    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: groupSession,
      turn: 1,
      source: grpDecision.messages[0].source,
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).length, 0)

    const grpSecond = await ctx.runHook('agent/pre-step', {
      agent: groupAgent,
      step: 1,
      messages: [{ source: { kind: 'user' } }],
    }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' } }] }))
    assert.equal(grpSecond.messages.length, 1)
    ctx.dispose()
  })

  it('D1 task session without a work row recovers scoped note on cold-activation timeout replay and drainPendingNotes', async () => {
    const home = makeHome()
    const fgSession = 'sess-fg-cold'
    const taskSession = 'sess-task-cold-nowork'
    const fgAgent = makeFakeAgent(fgSession, { zeroWakeNote: true })
    const taskAgent = makeFakeAgent(taskSession, { zeroWakeNote: true })
    const agentsMap = new Map([[fgSession, fgAgent]])
    const gate = Promise.withResolvers()
    const ctx = makeFakeCtx({ capabilities: { zeroWakeNote: true }, agentsMap })
    const rt = {
      ctx,
      home,
      dispatchActivationTimeoutMs: 25,
      state: {
        bots: { botA: { id: 'botA', name: 'Alpha', sessionId: fgSession, tasks: [{ id: 't-cold', sessionId: taskSession, status: 'stopped' }] } },
        rooms: {},
        exchanges: [],
      },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      roomOf: () => undefined,
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async (sid) => {
        if (sid === taskSession) {
          await gate.promise
          agentsMap.set(taskSession, taskAgent)
          return taskAgent
        }
        return fgAgent
      },
      ledger: { importer() {}, records: () => [], append() {}, written: async () => {}, drop() {} },
    }
    installCoordDb(rt)
    installAdapter(rt)

    const { work: fgWork } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: fgSession })
    const res = await rt.dispatchNote('foreground:botA', 'Cold task notice', {
      workId: fgWork.workId,
      sessionId: taskSession,
      dedupKey: 'cold-task-1',
      idempotencyKey: 'cold-task-1',
    })
    assert.equal(res.delivered, false)
    assert.equal(res.queuedInDb, true)
    assert.equal(await rt.drainPendingNotes(fgSession), 0)
    assert.equal(fgAgent.notes.length, 0)

    gate.resolve()
    assert.equal(await eventually(() => taskAgent.notes.length === 1), true, 'onLateSettle must replay scoped note to cold task session')
    assert.equal(taskAgent.notes[0].msg.content[0].text, 'Cold task notice')

    // Drain without hintWorkId (e.g. after restart) still discovers the scoped note via bot task ownership.
    rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'cold-task-2',
      bodyPreview: 'Second cold task notice',
      payload: { renderedText: 'Second cold task notice', targetSessionId: taskSession },
      wake: false,
    })
    assert.equal(await rt.drainPendingNotes(taskSession), 1)
    assert.equal(taskAgent.notes.length, 2)
    assert.equal(taskAgent.notes[1].msg.content[0].text, 'Second cold task notice')
    ctx.dispose()
  })

  it('D1 active scoped note consumed before activation completes is never double-delivered and archived delivery requires note.archived === true', async () => {
    const home = makeHome()
    const fgSession = 'sess-fg-dedup-race'
    const taskSession = 'sess-task-dedup-race'
    const fgAgent = makeFakeAgent(fgSession, { zeroWakeNote: true })
    const freshTaskAgent = makeFakeAgent(taskSession, { zeroWakeNote: true })
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    const agentsMap = new Map([[fgSession, fgAgent]])
    const ctx = makeFakeCtx({ capabilities: { zeroWakeNote: true }, agentsMap })
    const rt = {
      ctx,
      home,
      state: {
        bots: { botA: { id: 'botA', name: 'Alpha', sessionId: fgSession, tasks: [{ id: 'tr', sessionId: taskSession, status: 'stopped' }] } },
        rooms: {},
        exchanges: [],
      },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      roomOf: () => undefined,
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async (sid) => {
        if (sid === taskSession) {
          entered.resolve()
          await release.promise
          return freshTaskAgent
        }
        return fgAgent
      },
      ledger: { importer() {}, records: () => [], append() {}, written: async () => {}, drop() {} },
    }
    installCoordDb(rt)
    installAdapter(rt)

    const { work: fgWork } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: fgSession })
    const pending = rt.dispatchNote('foreground:botA', 'Deliver at most once', {
      workId: fgWork.workId,
      sessionId: taskSession,
      dedupKey: 'race-scoped-1',
      idempotencyKey: 'race-scoped-1',
    })
    await entered.promise
    const row = rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true })[0]
    assert.ok(row)
    rt.coordDb.ackInboxSeq(fgWork.workId, row.seq)
    release.resolve()

    const res = await pending
    assert.equal(res.delivered, false, 'already-consumed active scoped note must not double-deliver')
    assert.equal(res.queuedInDb, true)
    assert.equal(freshTaskAgent.notes.length, 0)

    // Repeat deduplicated dispatch against the already-read row on a fresh agent also must not deliver.
    const repeat = await rt.dispatchNote('foreground:botA', 'Deliver at most once', {
      workId: fgWork.workId,
      sessionId: taskSession,
      dedupKey: 'race-scoped-1',
      idempotencyKey: 'race-scoped-1',
    })
    assert.equal(repeat.delivered, false)
    assert.equal(freshTaskAgent.notes.length, 0)

    // Archived path must reject a non-archived read row even if receiveMessage reports archived: true.
    const realReceive = rt.coordDb.receiveMessage
    rt.coordDb.receiveMessage = (args) => {
      const out = realReceive(args)
      rt.coordDb.ackInboxSeq(fgWork.workId, out.message.seq)
      return { ...out, archived: true, message: { ...out.message, archived: false, readAt: Date.now() } }
    }
    const spoofed = await rt.dispatchNote('foreground:botA', 'Must require note.archived', {
      workId: fgWork.workId,
      sessionId: taskSession,
      dedupKey: 'race-scoped-spoof',
      idempotencyKey: 'race-scoped-spoof',
    })
    assert.equal(spoofed.delivered, false)
    assert.equal(spoofed.queuedInDb, false)
    assert.equal(freshTaskAgent.notes.length, 0)
    rt.coordDb.receiveMessage = realReceive
    ctx.dispose()
  })

  it('D1 raw sessionId and workId dispatchNote enforce retired foreground protection and park terminal or stopping non-foreground works onto fgWork', async () => {
    const home = makeHome()
    const oldFg = 'sess-fg-old-raw'
    const freshFg = 'sess-fg-fresh-raw'
    const oldFgNoWork = 'sess-fg-old-nowork'
    const otherOldFg = 'sess-fg-other-old'
    const otherFreshFg = 'sess-fg-other-fresh'
    const stoppedGroupSession = 'sess-grp-stopped-raw'
    const stoppingGroupSession = 'sess-grp-stopping-raw'
    const doneTaskSession = 'sess-task-done-raw'
    const activeTaskSession = 'sess-task-active-raw'
    const foreignSession = 'sess-foreign-raw'
    const oldAgent = makeFakeAgent(oldFg, { zeroWakeNote: true })
    const oldNoWorkAgent = makeFakeAgent(oldFgNoWork, { zeroWakeNote: true })
    const freshAgent = makeFakeAgent(freshFg, { zeroWakeNote: true })
    const stoppedGroupAgent = makeFakeAgent(stoppedGroupSession, { zeroWakeNote: true })
    const stoppingGroupAgent = makeFakeAgent(stoppingGroupSession, { zeroWakeNote: true })
    const doneTaskAgent = makeFakeAgent(doneTaskSession, { zeroWakeNote: true })
    const agentsMap = new Map([
      [oldFg, oldAgent],
      [freshFg, freshAgent],
      [stoppedGroupSession, stoppedGroupAgent],
      [stoppingGroupSession, stoppingGroupAgent],
      [doneTaskSession, doneTaskAgent],
    ])
    const resolvedSessions = []
    const ctx = makeFakeCtx({ capabilities: { zeroWakeNote: true }, agentsMap })
    const rt = {
      ctx,
      home,
      state: {
        bots: {
          botA: {
            id: 'botA',
            name: 'Alpha',
            sessionId: freshFg,
            foregroundNoteGeneration: freshFg,
            segments: [{ sessionId: oldFg }, { sessionId: oldFgNoWork }],
            tasks: [],
          },
          botB: {
            id: 'botB',
            name: 'Beta',
            sessionId: otherFreshFg,
            foregroundNoteGeneration: otherFreshFg,
            segments: [{ sessionId: otherOldFg }],
            tasks: [],
          },
        },
        rooms: {},
        exchanges: [],
      },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      roomOf: () => undefined,
      chatOf: id => rt.state.bots[id]?.sessionId,
      groupOwners: new Map([
        [stoppedGroupSession, { botId: 'botA', roomId: 'r1' }],
        [stoppingGroupSession, { botId: 'botA', roomId: 'r2' }],
      ]),
      resolveAgent: async (sid) => {
        resolvedSessions.push(sid)
        return sid === oldFgNoWork ? oldNoWorkAgent : agentsMap.get(sid)
      },
      ledger: { importer() {}, records: () => [], append() {}, written: async () => {}, drop() {} },
    }
    installCoordDb(rt)
    installAdapter(rt)

    const { work: historicalTask } = rt.coordDb.createWork({
      workId: 'hist-task-raw-old-fg',
      botId: 'botA',
      kind: 'task',
      status: 'running',
      sessionId: oldFg,
    })

    // Raw sessionId (with and without opts.sessionId) and direct workId referencing a retired
    // DM segment must park on fg:botA with current generation and never touch oldFg or cold-activate it.
    const rawRetired = await rt.dispatchNote(oldFg, 'Raw retired note', {
      sessionId: oldFg,
      dedupKey: 'raw-retired-1',
      idempotencyKey: 'raw-retired-1',
    })
    assert.equal(rawRetired.delivered, false)
    assert.equal(rawRetired.queuedInDb, true)

    const rawRetiredNoOpt = await rt.dispatchNote(oldFg, 'Raw retired note no opt', {
      dedupKey: 'raw-retired-2',
      idempotencyKey: 'raw-retired-2',
    })
    assert.equal(rawRetiredNoOpt.delivered, false)
    assert.equal(rawRetiredNoOpt.queuedInDb, true)

    const byWorkRetired = await rt.dispatchNote(historicalTask.workId, 'WorkId retired note', {
      workId: historicalTask.workId,
      sessionId: oldFg,
      dedupKey: 'raw-retired-3',
      idempotencyKey: 'raw-retired-3',
    })
    assert.equal(byWorkRetired.delivered, false)
    assert.equal(byWorkRetired.queuedInDb, true)

    const byWorkRetiredNoOpt = await rt.dispatchNote(historicalTask.workId, 'WorkId retired note no opt', {
      dedupKey: 'raw-retired-4',
      idempotencyKey: 'raw-retired-4',
    })
    assert.equal(byWorkRetiredNoOpt.delivered, false)
    assert.equal(byWorkRetiredNoOpt.queuedInDb, true)

    const coldRetiredNoWork = await rt.dispatchNote(oldFgNoWork, 'Cold retired note without work', {
      sessionId: oldFgNoWork,
      dedupKey: 'raw-retired-5',
      idempotencyKey: 'raw-retired-5',
    })
    assert.equal(coldRetiredNoWork.delivered, false)
    assert.equal(coldRetiredNoWork.queuedInDb, true)

    assert.equal(oldAgent.notes.length, 0)
    assert.equal(oldNoWorkAgent.notes.length, 0)
    assert.equal(freshAgent.notes.length, 0)
    assert.equal(resolvedSessions.includes(oldFg), false)
    assert.equal(resolvedSessions.includes(oldFgNoWork), false)
    assert.equal(rt.coordDb.listInbox(historicalTask.workId).filter(r => r.kind === 'note').length, 0)

    const fgA = rt.coordDb.getForegroundWork('botA')
    assert.ok(fgA)
    const fgRetiredNotes = rt.coordDb.listInbox(fgA.workId, { unreadOnly: true }).filter(r => r.kind === 'note')
    assert.equal(fgRetiredNotes.length, 5)
    for (const row of fgRetiredNotes) {
      assert.equal(row.payload.targetSessionId, undefined)
      assert.equal(row.payload.foregroundGeneration, freshFg)
    }

    // Another Bot's retired foreground segment is foreign and must be rejected without writing to either Bot.
    const crossBotRetired = await rt.dispatchNote('foreground:botA', 'Cross-bot retired', {
      workId: fgA.workId,
      sessionId: otherOldFg,
      dedupKey: 'cross-bot-retired-1',
      idempotencyKey: 'cross-bot-retired-1',
    })
    assert.equal(crossBotRetired.delivered, false)
    assert.equal(crossBotRetired.queuedInDb, false)
    assert.equal(rt.coordDb.getForegroundWork('botB'), undefined)

    // Foreign sessionId passed with an active non-foreground workId must also be rejected.
    const { work: activeTask } = rt.coordDb.createWork({
      workId: 'active-task-raw-1',
      botId: 'botA',
      kind: 'task',
      status: 'running',
      sessionId: activeTaskSession,
    })
    const crossActive = await rt.dispatchNote(activeTask.workId, 'Cross-bot active', {
      workId: activeTask.workId,
      sessionId: foreignSession,
      dedupKey: 'cross-active-1',
      idempotencyKey: 'cross-active-1',
    })
    assert.equal(crossActive.delivered, false)
    assert.equal(crossActive.queuedInDb, false)
    assert.equal(rt.coordDb.listInbox(activeTask.workId).length, 0)

    // Direct addressing (raw sessionId or workId) of terminal or stopping non-foreground works
    // must park an unread scoped note on fg:botA without foregroundGeneration instead of archiving.
    const { work: stoppedRoom } = rt.coordDb.createWork({
      workId: 'rw-stopped-raw',
      botId: 'botA',
      kind: 'room_work',
      roomId: 'r1',
      status: 'running',
      sessionId: stoppedGroupSession,
    })
    rt.coordDb.stopWork(stoppedRoom.workId, { reason: 'done', by: 'lead' })
    const parkedStopped = await rt.dispatchNote(stoppedGroupSession, 'Stopped group notice', {
      sessionId: stoppedGroupSession,
      dedupKey: 'park-stopped-1',
      idempotencyKey: 'park-stopped-1',
    })
    assert.equal(parkedStopped.queuedInDb, true)
    assert.equal(parkedStopped.delivered, true)
    assert.equal(rt.coordDb.listInbox(stoppedRoom.workId).filter(r => r.kind === 'note').length, 0)
    assert.equal(stoppedGroupAgent.notes.length, 1)
    assert.equal(stoppedGroupAgent.notes[0].msg.source.coordWorkId, fgA.workId)

    const { work: stoppingRoom } = rt.coordDb.createWork({
      workId: 'rw-stopping-raw',
      botId: 'botA',
      kind: 'room_work',
      roomId: 'r2',
      status: 'stopping',
      sessionId: stoppingGroupSession,
    })
    const parkedStopping = await rt.dispatchNote(stoppingRoom.workId, 'Stopping group notice', {
      dedupKey: 'park-stopping-1',
      idempotencyKey: 'park-stopping-1',
    })
    assert.equal(parkedStopping.queuedInDb, true)
    assert.equal(parkedStopping.delivered, true)
    assert.equal(rt.coordDb.listInbox(stoppingRoom.workId).filter(r => r.kind === 'note').length, 0)
    assert.equal(stoppingGroupAgent.notes.length, 1)
    assert.equal(stoppingGroupAgent.notes[0].msg.source.coordWorkId, fgA.workId)
    assert.equal(freshAgent.notes.length, 0, 'stopping non-foreground note must not deliver to foreground DM')

    const { work: doneTask } = rt.coordDb.createWork({
      workId: 'task-done-raw',
      botId: 'botA',
      kind: 'task',
      status: 'done',
      sessionId: doneTaskSession,
    })
    const parkedDone = await rt.dispatchNote(doneTask.workId, 'Done task notice', {
      workId: doneTask.workId,
      sessionId: doneTaskSession,
      dedupKey: 'park-done-1',
      idempotencyKey: 'park-done-1',
    })
    assert.equal(parkedDone.queuedInDb, true)
    assert.equal(parkedDone.delivered, true)
    assert.equal(rt.coordDb.listInbox(doneTask.workId).filter(r => r.kind === 'note').length, 0)
    assert.equal(doneTaskAgent.notes.length, 1)
    assert.equal(doneTaskAgent.notes[0].msg.source.coordWorkId, fgA.workId)

    const scopedRows = rt.coordDb.listInbox(fgA.workId, { unreadOnly: true }).filter(r => r.payload?.targetSessionId)
    assert.equal(scopedRows.length, 3)
    for (const row of scopedRows) {
      assert.equal(row.archived, false)
      assert.equal(row.payload.foregroundGeneration, undefined)
    }
    assert.deepEqual(
      scopedRows.map(r => r.payload.targetSessionId).sort(),
      [doneTaskSession, stoppedGroupSession, stoppingGroupSession].sort(),
    )

    // Cold stopped task still registered in bot.tasks also parks onto fg:botA when addressed by workId.
    const coldRegisteredTaskSession = 'sess-task-cold-registered'
    rt.state.bots.botA.tasks.push({ id: 't-cold-reg', sessionId: coldRegisteredTaskSession, status: 'stopped' })
    const { work: coldStoppedTask } = rt.coordDb.createWork({
      workId: 'task-cold-stopped-raw',
      botId: 'botA',
      kind: 'task',
      status: 'done',
      sessionId: coldRegisteredTaskSession,
    })
    const parkedColdTask = await rt.dispatchNote(coldStoppedTask.workId, 'Cold registered task notice', {
      dedupKey: 'park-cold-task-1',
      idempotencyKey: 'park-cold-task-1',
    })
    assert.equal(parkedColdTask.queuedInDb, true)
    assert.equal(parkedColdTask.delivered, false)
    assert.equal(rt.coordDb.listInbox(coldStoppedTask.workId).filter(r => r.kind === 'note').length, 0)
    assert.equal(
      rt.coordDb.listInbox(fgA.workId, { unreadOnly: true, targetSessionId: coldRegisteredTaskSession }).length,
      1,
    )

    // Explicitly addressed terminal work for a truly gone session (no live agent, active work,
    // or Bot/room ownership record) keeps archiving without parking an unreachable scoped note.
    const { work: goneTask } = rt.coordDb.createWork({
      workId: 'task-truly-gone-raw',
      botId: 'botA',
      kind: 'task',
      status: 'done',
      sessionId: 'sess-truly-gone',
    })
    const archivedGone = await rt.dispatchNote(goneTask.workId, 'Late note for gone session', {
      workId: goneTask.workId,
      sessionId: 'sess-truly-gone',
      dedupKey: 'archive-gone-1',
      idempotencyKey: 'archive-gone-1',
    })
    assert.equal(archivedGone.queuedInDb, false)
    assert.equal(archivedGone.delivered, false)
    assert.equal(
      rt.coordDb.listInbox(fgA.workId, { unreadOnly: true, targetSessionId: 'sess-truly-gone' }).length,
      0,
    )

    // Draining freshFg delivers only the 5 retired-DM notes, leaving the 3 scoped notes untouched.
    assert.equal(await rt.drainPendingNotes(freshFg), 5)
    assert.equal(freshAgent.notes.length, 5)
    ctx.dispose()
  })

  it('D1 unread notes left on settled work A drain and ack by workId after newer work B opens on the same session without bleeding retired DM notes', async () => {
    const home = makeHome()
    const oldFg = 'sess-fg-old-carry'
    const freshFg = 'sess-fg-fresh-carry'
    const groupSession = 'sess-grp-carry'
    const fallbackGroupSession = 'sess-grp-carry-022'
    const oldAgent = makeFakeAgent(oldFg, { zeroWakeNote: true })
    const freshAgent = makeFakeAgent(freshFg, { zeroWakeNote: true })
    const groupAgent = makeFakeAgent(groupSession, { zeroWakeNote: true })
    const fallbackAgent = makeFakeAgent(fallbackGroupSession, { zeroWakeNote: false })
    const agentsMap = new Map([
      [freshFg, freshAgent],
      [groupSession, groupAgent],
      [fallbackGroupSession, fallbackAgent],
    ])
    let resolvedOld = false
    const ctx = makeFakeCtx({ capabilities: { zeroWakeNote: true }, agentsMap })
    const rt = {
      ctx,
      home,
      state: {
        bots: {
          botA: {
            id: 'botA',
            name: 'Alpha',
            sessionId: freshFg,
            foregroundNoteGeneration: freshFg,
            segments: [{ sessionId: oldFg }],
            tasks: [],
          },
        },
        rooms: {},
        exchanges: [],
      },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      roomOf: () => undefined,
      chatOf: id => rt.state.bots[id]?.sessionId,
      groupOwners: new Map([
        [groupSession, { botId: 'botA', roomId: 'r1' }],
        [fallbackGroupSession, { botId: 'botA', roomId: 'r2' }],
      ]),
      resolveAgent: async (sid) => {
        if (sid === oldFg) resolvedOld = true
        return sid === oldFg ? oldAgent : agentsMap.get(sid)
      },
      ledger: { importer() {}, records: () => [], append() {}, written: async () => {}, drop() {} },
    }
    installCoordDb(rt)
    installAdapter(rt)

    const { work: fgWork } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: freshFg })
    rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'fg-only-note',
      bodyPreview: 'FG only',
      payload: { renderedText: 'FG only', foregroundGeneration: freshFg },
      wake: false,
    })

    // Historical work A on a retired DM segment holds an unread note; must never bleed into oldFg or freshFg.
    const { work: retiredWork } = rt.coordDb.createWork({
      workId: 'task-retired-dm-note',
      botId: 'botA',
      kind: 'task',
      status: 'done',
      sessionId: oldFg,
    })
    rt.coordDb.receiveMessage({
      workId: retiredWork.workId,
      kind: 'note',
      dedupKey: 'retired-dm-note-1',
      bodyPreview: 'Retired DM note',
      payload: { renderedText: 'Retired DM note' },
      wake: false,
    })
    // Also insert an unread note directly by creating running then settling to simulate mid-dispatch settle.
    const { work: retiredWorkUnread } = rt.coordDb.createWork({
      workId: 'task-retired-dm-unread',
      botId: 'botA',
      kind: 'task',
      status: 'running',
      sessionId: oldFg,
    })
    rt.coordDb.receiveMessage({
      workId: retiredWorkUnread.workId,
      kind: 'note',
      dedupKey: 'retired-dm-unread-1',
      bodyPreview: 'Retired DM unread',
      payload: { renderedText: 'Retired DM unread' },
      wake: false,
    })
    rt.coordDb.stopWork(retiredWorkUnread.workId, { reason: 'done', by: 'user' })

    // Work A on groupSession receives an unread note while active, then settles.
    const { work: workA } = rt.coordDb.createWork({
      workId: 'rw-carry-a',
      botId: 'botA',
      kind: 'room_work',
      roomId: 'r1',
      status: 'running',
      sessionId: groupSession,
    })
    const noteA = rt.coordDb.receiveMessage({
      workId: workA.workId,
      kind: 'note',
      dedupKey: 'carry-note-a',
      bodyPreview: 'Leftover note on work A',
      payload: { renderedText: 'Leftover note on work A' },
      wake: false,
    }).message
    rt.coordDb.settleWork({ workId: workA.workId, outcome: 'done', force: true, summary: 'done' })

    // Insert > 200 intervening settled works without unread notes to verify bounded EXISTS query
    // does not drop older work A behind a naive `LIMIT 200` on works.
    rt.coordDb.transaction(() => {
      for (let i = 0; i < 210; i += 1) {
        rt.coordDb.createWork({
          workId: `rw-filler-${i}`,
          botId: 'botA',
          kind: 'room_work',
          roomId: 'r1',
          status: 'done',
          sessionId: groupSession,
        })
      }
    })

    // Newer work B opens on the same groupSession.
    const { work: workB } = rt.coordDb.createWork({
      workId: 'rw-carry-b',
      botId: 'botA',
      kind: 'room_work',
      roomId: 'r1',
      status: 'running',
      sessionId: groupSession,
    })
    assert.equal(rt.coordDb.getWorkBySessionId(groupSession).workId, workB.workId)

    // 1. drainPendingNotes discovers workA's unread note even behind 210 filler works and newer workB.
    assert.equal(await rt.drainPendingNotes(groupSession), 1)
    assert.equal(groupAgent.notes.length, 1)
    assert.equal(groupAgent.notes[0].msg.content[0].text, 'Leftover note on work A')
    assert.equal(groupAgent.notes[0].msg.source.coordWorkId, workA.workId)
    assert.equal(groupAgent.notes[0].msg.source.coordNoteSeq, noteA.seq)

    // Committing acks workA's exact row without stamping workB's turn onto terminal workA.
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: groupSession,
      turn: 12,
      source: groupAgent.notes[0].msg.source,
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(rt.coordDb.listInbox(workA.workId, { unreadOnly: true }).length, 0)
    assert.equal(rt.coordDb.getWork(workA.workId).activeTurn, null)

    // 2. dispatchClaimedWork on a newer work C also picks up an unread note from settled work B.
    const noteB = rt.coordDb.receiveMessage({
      workId: workB.workId,
      kind: 'note',
      dedupKey: 'carry-note-b',
      bodyPreview: 'Leftover note on work B',
      payload: { renderedText: 'Leftover note on work B' },
      wake: false,
    }).message
    rt.coordDb.stopWork(workB.workId, { reason: 'superseded', by: 'lead' })
    const { work: workC } = rt.coordDb.createWork({
      workId: 'task-carry-c',
      botId: 'botA',
      kind: 'task',
      status: 'idle',
      sessionId: groupSession,
    })
    rt.coordDb.receiveMessage({
      workId: workC.workId,
      kind: 'request',
      dedupKey: 'carry-req-c',
      bodyPreview: 'Run work C',
      payload: { renderedText: 'Run work C' },
      wake: true,
    })
    await rt.kickScheduler({ workId: workC.workId })
    assert.equal(groupAgent.notes.length, 2)
    assert.equal(groupAgent.notes[1].msg.content[0].text, 'Leftover note on work B')
    assert.equal(groupAgent.notes[1].msg.source.coordWorkId, workB.workId)
    assert.equal(groupAgent.notes[1].msg.source.coordNoteSeq, noteB.seq)

    // 3. 0.2.2-rc.5 agent/pre-step fallback also picks up unread notes from settled historical work.
    const { work: fbOld } = rt.coordDb.createWork({
      workId: 'rw-fb-old',
      botId: 'botA',
      kind: 'room_work',
      roomId: 'r2',
      status: 'running',
      sessionId: fallbackGroupSession,
    })
    rt.coordDb.receiveMessage({
      workId: fbOld.workId,
      kind: 'note',
      dedupKey: 'fb-old-note',
      bodyPreview: 'Fallback leftover note',
      payload: { renderedText: 'Fallback leftover note' },
      wake: false,
    })
    rt.coordDb.stopWork(fbOld.workId, { reason: 'done', by: 'lead' })
    rt.coordDb.createWork({
      workId: 'rw-fb-new',
      botId: 'botA',
      kind: 'room_work',
      roomId: 'r2',
      status: 'running',
      sessionId: fallbackGroupSession,
    })
    const fbDecision = await ctx.runHook('agent/pre-step', {
      agent: fallbackAgent,
      step: 1,
      messages: [{ source: { kind: 'user' } }],
    }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' } }] }))
    assert.equal(fbDecision.messages.length, 2)
    assert.equal(fbDecision.messages[0].content[0].text, 'Fallback leftover note')
    assert.equal(fbDecision.messages[0].source.coordWorkId, fbOld.workId)

    // 4. Retired DM segment neither drains nor cold-activates, and freshFg never receives oldFg's task notes.
    assert.equal(await rt.drainPendingNotes(oldFg), 0)
    assert.equal(resolvedOld, false)
    assert.equal(oldAgent.notes.length, 0)
    assert.equal(await rt.drainPendingNotes(freshFg), 1)
    assert.equal(freshAgent.notes[0].msg.content[0].text, 'FG only')

    // 5. Settled work containing >200 unread waking requests still drains an unread note at seq 201+.
    const backlogSession = 'sess-grp-note-backlog'
    const backlogAgent = makeFakeAgent(backlogSession, { zeroWakeNote: true })
    agentsMap.set(backlogSession, backlogAgent)
    rt.groupOwners.set(backlogSession, { botId: 'botA', roomId: 'r-backlog' })
    const { work: backlogWork } = rt.coordDb.createWork({
      workId: 'rw-note-backlog',
      botId: 'botA',
      kind: 'room_work',
      roomId: 'r-backlog',
      status: 'running',
      sessionId: backlogSession,
    })
    rt.coordDb.transaction(() => {
      for (let i = 0; i < 205; i += 1) {
        rt.coordDb.receiveMessage({
          workId: backlogWork.workId,
          kind: 'request',
          dedupKey: `backlog-req-${i}`,
          bodyPreview: `Unconsumed waking request ${i}`,
          wake: false,
        })
      }
      rt.coordDb.receiveMessage({
        workId: backlogWork.workId,
        kind: 'note',
        dedupKey: 'backlog-note-206',
        bodyPreview: 'Note past 200 unread requests',
        payload: { renderedText: 'Note past 200 unread requests' },
        wake: false,
      })
    })
    rt.coordDb.stopWork(backlogWork.workId, { reason: 'stopped', by: 'user' })
    assert.equal(await rt.drainPendingNotes(backlogSession), 1, 'kind=note SQL filter must run before LIMIT 200')
    assert.equal(backlogAgent.notes.length, 1)
    assert.equal(backlogAgent.notes[0].msg.content[0].text, 'Note past 200 unread requests')
    ctx.dispose()
  })

  it('D1 same-key retry after consumption on terminal work leaves no unread scoped note on fg and advances watermark', async () => {
    const home = makeHome()
    const fgSession = 'sess-fg-idem-retry'
    const taskSession = 'sess-task-idem-retry'
    const fgAgent = makeFakeAgent(fgSession, { zeroWakeNote: true })
    const taskAgent = makeFakeAgent(taskSession, { zeroWakeNote: true })
    const committedEvents = []
    const origSnapshot = taskAgent.session.snapshotEvents
    taskAgent.session.snapshotEvents = () => [...origSnapshot(), ...committedEvents]
    const agentsMap = new Map([[fgSession, fgAgent], [taskSession, taskAgent]])
    const ctx = makeFakeCtx({ capabilities: { zeroWakeNote: true }, agentsMap })
    const rt = {
      ctx,
      home,
      state: {
        bots: {
          botA: {
            id: 'botA',
            name: 'Alpha',
            sessionId: fgSession,
            tasks: [{ id: 't-idem', sessionId: taskSession, status: 'running' }],
          },
        },
        rooms: {},
        exchanges: [],
      },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      roomOf: () => undefined,
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async sid => agentsMap.get(sid),
      ledger: { importer() {}, records: () => [], append() {}, written: async () => {}, drop() {} },
    }
    installCoordDb(rt)
    installAdapter(rt)

    const { work: fgWork } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: fgSession })
    const { work: workA } = rt.coordDb.createWork({
      workId: 'task-idem-a',
      botId: 'botA',
      kind: 'task',
      status: 'running',
      sessionId: taskSession,
    })

    // 1. Dispatch note k1 while workA is active, commit it on taskSession, then settle workA.
    const first = await rt.dispatchNote(workA.workId, 'Consumed on workA', {
      workId: workA.workId,
      sessionId: taskSession,
      dedupKey: 'idem-k1',
      idempotencyKey: 'idem-k1',
    })
    assert.equal(first.delivered, true)
    assert.equal(first.queuedInDb, true)
    assert.equal(taskAgent.notes.length, 1)
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: taskSession,
      turn: 1,
      source: taskAgent.notes[0].msg.source,
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    committedEvents.push({ type: 'user/message', data: { source: taskAgent.notes[0].msg.source } })
    rt.coordDb.settleWork({ workId: workA.workId, outcome: 'done', force: true, summary: 'done' })

    // Retry k1 against terminal workA: must not park an unread scoped copy on fgWork or re-append.
    const retryA = await rt.dispatchNote(workA.workId, 'Consumed on workA', {
      workId: workA.workId,
      sessionId: taskSession,
      dedupKey: 'idem-k1',
      idempotencyKey: 'idem-k1',
    })
    assert.equal(retryA.queuedInDb, true)
    assert.equal(taskAgent.notes.length, 1)
    assert.equal(rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).length, 0)
    assert.equal(rt.coordDb.listInbox(fgWork.workId).length, 0)

    // 2. When DSH already committed k2 without a matching SQLite row on workA, runNative's
    //    idempotency hit must immediately ack the newly parked fg scoped row.
    committedEvents.push({ type: 'user/message', data: { source: { idempotencyKey: 'idem-k2', coordWorkId: 'task-older', coordNoteSeq: 9 } } })
    const retryDsh = await rt.dispatchNote(workA.workId, 'Already committed in DSH', {
      workId: workA.workId,
      sessionId: taskSession,
      dedupKey: 'idem-k2',
      idempotencyKey: 'idem-k2',
    })
    assert.equal(retryDsh.delivered, true)
    assert.equal(taskAgent.notes.length, 1)
    assert.equal(rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).length, 0)
    const k2Row = rt.coordDb.listInbox(fgWork.workId).find(r => r.dshIdempotencyKey === 'idem-k2')
    assert.ok(k2Row && k2Row.readAt !== null, 'parked fg scoped copy must be acked immediately on DSH duplicate hit')

    // 3. When appendNote reports alreadyDelivered WITHOUT commit evidence for this note
    //    (e.g. cross-upgrade transport key collision), the parked fg row must NOT be falsely acked.
    const origAppend = taskAgent.appendNote
    taskAgent.appendNote = () => ({ alreadyDelivered: true })
    const retryUnbacked = await rt.dispatchNote(workA.workId, 'Unbacked alreadyDelivered collision', {
      workId: workA.workId,
      sessionId: taskSession,
      dedupKey: 'idem-k3-unbacked',
      idempotencyKey: 'idem-k3-unbacked',
    })
    assert.equal(retryUnbacked.delivered, false)
    assert.equal(retryUnbacked.queuedInDb, true)
    const unbackedRow = rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).find(r => r.dshIdempotencyKey === 'idem-k3-unbacked')
    assert.ok(unbackedRow, 'unbacked alreadyDelivered must keep the parked fg row unread')
    rt.coordDb.ackInboxSeq(fgWork.workId, unbackedRow.seq)

    // 3b. When appendNote reports alreadyDelivered AND matching committed user/message evidence exists
    //     in the session (with flush confirmation), the parked fg row IS acked immediately.
    taskAgent.appendNote = (msg) => {
      committedEvents.push({ type: 'user/message', data: { source: msg.source } })
      return { alreadyDelivered: true }
    }
    const retryExplicit = await rt.dispatchNote(workA.workId, 'Already delivered return', {
      workId: workA.workId,
      sessionId: taskSession,
      dedupKey: 'idem-k3',
      idempotencyKey: 'idem-k3',
    })
    assert.equal(retryExplicit.delivered, true)
    assert.equal(rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).length, 0)
    taskAgent.appendNote = origAppend

    // A subsequent foreground request acks and advances lastConsumedSeq cleanly (not pinned).
    const fgReq = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'request',
      dedupKey: 'fg-after-idem',
      bodyPreview: 'Follow-up DM',
      wake: false,
    }).message
    rt.coordDb.ackInbox(fgWork.workId, fgReq.seq)
    assert.equal(rt.coordDb.getWork(fgWork.workId).lastConsumedSeq, fgReq.seq)

    // 4. Negative guard: retrying an uncommitted note on the same active row must NOT prematurely ack it.
    const { work: activeWork } = rt.coordDb.createWork({
      workId: 'task-idem-active',
      botId: 'botA',
      kind: 'task',
      status: 'running',
      sessionId: taskSession,
    })
    const activeFirst = await rt.dispatchNote(activeWork.workId, 'Not yet committed', {
      workId: activeWork.workId,
      sessionId: taskSession,
      dedupKey: 'idem-uncommitted',
      idempotencyKey: 'idem-uncommitted',
    })
    assert.equal(activeFirst.delivered, true)
    const activeRetry = await rt.dispatchNote(activeWork.workId, 'Not yet committed', {
      workId: activeWork.workId,
      sessionId: taskSession,
      dedupKey: 'idem-uncommitted',
      idempotencyKey: 'idem-uncommitted',
    })
    assert.equal(activeRetry.delivered, true)
    assert.equal(rt.coordDb.listInbox(activeWork.workId, { unreadOnly: true }).length, 1, 'same-row uncommitted retry must preserve unread durability')
    ctx.dispose()
  })

  it('D1 uncommitted raw-session retry parked on fg stays unread until commit and replays after agent restart', async () => {
    const home = makeHome()
    const fgSession = 'sess-fg-uncommitted-parked'
    const taskSession = 'sess-task-uncommitted-parked'
    const fgAgent = makeFakeAgent(fgSession, { zeroWakeNote: true })
    const taskAgent = makeFakeAgent(taskSession, { zeroWakeNote: true })
    const agentsMap = new Map([[fgSession, fgAgent], [taskSession, taskAgent]])
    const ctx = makeFakeCtx({ capabilities: { zeroWakeNote: true }, agentsMap })
    ctx.sessions.flush = async () => { throw new Error('simulated flush failure') }
    const rt = {
      ctx,
      home,
      state: {
        bots: {
          botA: {
            id: 'botA',
            name: 'Alpha',
            sessionId: fgSession,
            tasks: [{ id: 't-uncommitted', sessionId: taskSession, status: 'running' }],
          },
        },
        rooms: {},
        exchanges: [],
      },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      roomOf: () => undefined,
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async sid => agentsMap.get(sid),
      ledger: { importer() {}, records: () => [], append() {}, written: async () => {}, drop() {} },
    }
    installCoordDb(rt)
    installAdapter(rt)

    // 1. First dispatch targets raw taskSession when no work exists yet: only enters DSH in-memory queue and flush fails.
    const initial = await rt.dispatchNote(taskSession, 'Queued before work existed', {
      sessionId: taskSession,
      dedupKey: 'uncommitted-k1',
      idempotencyKey: 'uncommitted-k1',
    })
    assert.equal(initial.delivered, true)
    assert.equal(initial.queuedInDb, false)
    assert.equal(taskAgent.notes.length, 1)

    // 2. Same session later gains a terminal work; same-key retry parks the sole SQLite copy on fg:<botA>.
    const { work: fgWork } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: fgSession })
    const { work: terminalWork } = rt.coordDb.createWork({
      workId: 'task-uncommitted-terminal',
      botId: 'botA',
      kind: 'task',
      status: 'done',
      sessionId: taskSession,
    })
    const retry = await rt.dispatchNote(terminalWork.workId, 'Queued before work existed', {
      workId: terminalWork.workId,
      sessionId: taskSession,
      dedupKey: 'uncommitted-k1',
      idempotencyKey: 'uncommitted-k1',
    })
    assert.equal(retry.delivered, true)
    assert.equal(retry.queuedInDb, true)
    assert.equal(taskAgent.notes.length, 1, 'queue hit must still suppress duplicate appendNote')
    assert.equal(
      rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).length,
      1,
      'uncommitted in-memory queue hit must NOT prematurely ack the sole SQLite copy on fg',
    )

    // 3. Simulated crash/restart: fresh agent has no persisted event -> drainPendingNotes must replay the parked copy.
    const freshAgent = makeFakeAgent(taskSession, { zeroWakeNote: true })
    agentsMap.set(taskSession, freshAgent)
    const replayed = await rt.drainPendingNotes(taskSession)
    assert.equal(replayed, 1, 'fresh agent after crash must replay the unacked parked SQLite copy')
    assert.equal(freshAgent.notes.length, 1)
    assert.equal(freshAgent.notes[0].msg.content[0].text, 'Queued before work existed')

    // 4. Unflushed in-memory `turn/user-message` (while flush is still failing) must NOT ack
    //    the sole SQLite copy so a crash before persistence can still replay it.
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: taskSession,
      turn: 1,
      source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, idempotencyKey: 'uncommitted-k1' },
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(
      rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).length,
      1,
      'unflushed turn/user-message must leave parked fg row unread until persistence succeeds',
    )
    const afterCrashAgent = makeFakeAgent(taskSession, { zeroWakeNote: true })
    agentsMap.set(taskSession, afterCrashAgent)
    assert.equal(await rt.drainPendingNotes(taskSession), 1, 'crash after unflushed user/message must still replay note')

    // 5. Once session flush succeeds, `turn/user-message` yields before flushing and acks the
    //    matching parked fg row so fg lastConsumedSeq advances cleanly.
    let flushCount = 0
    ctx.sessions.flush = async () => {
      flushCount += 1
      return true
    }
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: taskSession,
      turn: 2,
      source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, idempotencyKey: 'uncommitted-k1' },
    })
    // Must not ack synchronously inside session/event dispatch before yielding and flushing.
    assert.equal(flushCount, 0, 'turn/user-message durability checkpoint must yield before starting flush')
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(flushCount, 1)
    assert.equal(rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).length, 0)
    const fgReq = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'request',
      dedupKey: 'fg-after-uncommitted-commit',
      bodyPreview: 'Follow-up DM',
      wake: false,
    }).message
    rt.coordDb.ackInbox(fgWork.workId, fgReq.seq)
    assert.equal(rt.coordDb.getWork(fgWork.workId).lastConsumedSeq, fgReq.seq)
    ctx.dispose()
  })

  it('D1 cold-session drain and pre-step ack committed fg copies while keeping queued-only notes unread', async () => {
    const home = makeHome()
    const fgSession = 'sess-fg-cold-commit-ack'
    const taskSession = 'sess-task-cold-commit-ack'
    const fgAgent = makeFakeAgent(fgSession, { zeroWakeNote: true })
    const agentsMap = new Map([[fgSession, fgAgent]])
    const ctx = makeFakeCtx({ capabilities: { zeroWakeNote: true }, agentsMap })
    const rt = {
      ctx,
      home,
      state: {
        bots: {
          botA: {
            id: 'botA',
            name: 'Alpha',
            sessionId: fgSession,
            tasks: [{ id: 't-cold', sessionId: taskSession, status: 'running' }],
          },
        },
        rooms: {},
        exchanges: [],
      },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      roomOf: () => undefined,
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async sid => agentsMap.get(sid),
      ledger: { importer() {}, records: () => [], append() {}, written: async () => {}, drop() {} },
    }
    installCoordDb(rt)
    installAdapter(rt)

    const { work: fgWork } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: fgSession })
    const { work: terminalWork } = rt.coordDb.createWork({
      workId: 'task-cold-terminal',
      botId: 'botA',
      kind: 'task',
      status: 'done',
      sessionId: taskSession,
    })

    // Cold retry parks two notes onto fg:<botA> while taskSession has no available agent.
    const coldDrainNote = await rt.dispatchNote(terminalWork.workId, 'Already committed before cold drain', {
      workId: terminalWork.workId,
      sessionId: taskSession,
      dedupKey: 'cold-committed-drain',
      idempotencyKey: 'cold-committed-drain',
    })
    assert.equal(coldDrainNote.delivered, false)
    assert.equal(coldDrainNote.queuedInDb, true)

    const coldPreStepNote = await rt.dispatchNote(terminalWork.workId, 'Already committed before pre-step', {
      workId: terminalWork.workId,
      sessionId: taskSession,
      dedupKey: 'cold-committed-prestep',
      idempotencyKey: 'cold-committed-prestep',
    })
    assert.equal(coldPreStepNote.delivered, false)
    assert.equal(coldPreStepNote.queuedInDb, true)

    const queuedOnlyNote = await rt.dispatchNote(terminalWork.workId, 'Only queued in memory', {
      workId: terminalWork.workId,
      sessionId: taskSession,
      dedupKey: 'cold-queued-only',
      idempotencyKey: 'cold-queued-only',
    })
    assert.equal(queuedOnlyNote.delivered, false)
    assert.equal(queuedOnlyNote.queuedInDb, true)

    // 1. Agent comes back with `cold-committed-drain` committed in user/message and `cold-queued-only` only in inbox.note.
    const drainAgent = makeFakeAgent(taskSession, { zeroWakeNote: true })
    drainAgent.inbox.note = [{ source: { idempotencyKey: 'cold-queued-only' } }]
    const origDrainSnap = drainAgent.session.snapshotEvents
    drainAgent.session.snapshotEvents = () => [
      ...origDrainSnap(),
      { type: 'user/message', data: { source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, idempotencyKey: 'cold-committed-drain' } } },
    ]
    agentsMap.set(taskSession, drainAgent)

    // Temporarily narrow drain check to drainAgent: `cold-committed-drain` must be acked without re-append,
    // `cold-queued-only` must stay unread without re-append, and `cold-committed-prestep` is untouched until pre-step.
    const prestepRow = rt.coordDb.listInbox(fgWork.workId).find(r => r.dshIdempotencyKey === 'cold-committed-prestep')
    assert.ok(prestepRow)
    // Mark `cold-committed-prestep` present only in inbox.note during drain so drain skips it and leaves it unread for pre-step check.
    drainAgent.inbox.note.push({ source: { idempotencyKey: 'cold-committed-prestep' } })
    const drained = await rt.drainPendingNotes(taskSession)
    assert.equal(drained, 0)
    assert.equal(drainAgent.notes.length, 0)

    const afterDrain = new Map(rt.coordDb.listInbox(fgWork.workId).map(r => [r.dshIdempotencyKey, r]))
    assert.notEqual(afterDrain.get('cold-committed-drain')?.readAt, null, 'drain must ack committed duplicate on fg')
    assert.equal(afterDrain.get('cold-queued-only')?.readAt, null, 'drain must keep queued-only uncommitted note unread')
    assert.equal(afterDrain.get('cold-committed-prestep')?.readAt, null, 'pre-step note still unread while only queued')

    // 2. Now run agent/pre-step with `cold-committed-prestep` durably committed in user/message and `cold-queued-only` still queued-only.
    const preStepAgent = makeFakeAgent(taskSession, { zeroWakeNote: true })
    preStepAgent.inbox.note = [{ source: { idempotencyKey: 'cold-queued-only' } }]
    const origPreStepSnap = preStepAgent.session.snapshotEvents
    preStepAgent.session.snapshotEvents = () => [
      ...origPreStepSnap(),
      { type: 'user/message', data: { source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, idempotencyKey: 'cold-committed-prestep' } } },
    ]
    agentsMap.set(taskSession, preStepAgent)
    const decision = await ctx.runHook('agent/pre-step', {
      agent: preStepAgent,
      step: 1,
      messages: [{ source: { kind: 'user' } }],
    }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' } }] }))
    assert.equal(decision.messages.length, 1, 'pre-step must not prepend committed or queued-only notes')

    const afterPreStep = new Map(rt.coordDb.listInbox(fgWork.workId).map(r => [r.dshIdempotencyKey, r]))
    assert.notEqual(afterPreStep.get('cold-committed-prestep')?.readAt, null, 'pre-step must ack committed duplicate on fg')
    assert.equal(afterPreStep.get('cold-queued-only')?.readAt, null, 'pre-step must keep queued-only uncommitted note unread')

    // 3. Once `cold-queued-only` also commits, drain acks it and fgWork.lastConsumedSeq advances past all parked notes.
    preStepAgent.session.snapshotEvents = () => [
      ...origPreStepSnap(),
      { type: 'user/message', data: { source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, idempotencyKey: 'cold-committed-prestep' } } },
      { type: 'user/message', data: { source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, idempotencyKey: 'cold-queued-only' } } },
    ]
    assert.equal(await rt.drainPendingNotes(taskSession), 0)
    assert.equal(rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).length, 0)
    const fgReq = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'request',
      dedupKey: 'fg-after-cold-drain-prestep',
      bodyPreview: 'Follow-up DM',
      wake: false,
    }).message
    rt.coordDb.ackInbox(fgWork.workId, fgReq.seq)
    assert.equal(rt.coordDb.getWork(fgWork.workId).lastConsumedSeq, fgReq.seq)
    ctx.dispose()
  })

  it('D1 durable note ack enforces persisted evidence, ignores non-note waking relays sharing exchangeId, and finds note #201+', async () => {
    const home = makeHome()
    const fgSession = 'sess-fg-r13-durability'
    const taskSession = 'sess-task-r13-durability'
    const fgAgent = makeFakeAgent(fgSession, { zeroWakeNote: true })
    const taskAgent = makeFakeAgent(taskSession, { zeroWakeNote: true })
    const agentsMap = new Map([[fgSession, fgAgent], [taskSession, taskAgent]])
    const persistedEvents = new Map()
    const ctx = makeFakeCtx({ capabilities: { zeroWakeNote: true }, agentsMap })
    const origGet = ctx.get
    ctx.get = (service) => {
      if (service === 'sessionQuery') {
        return {
          async observeSession(sid) {
            const events = persistedEvents.get(sid)
            if (!events) throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
            return {
              source: 'prepared',
              events,
              inheritedEventCount: 0,
              [Symbol.dispose]() {},
            }
          },
        }
      }
      return origGet(service)
    }
    let flushMode = 'fail'
    ctx.sessions.flush = async () => {
      if (flushMode === 'fail') return false
      if (flushMode === 'throw') throw new Error('disk unavailable')
      return true
    }
    const rt = {
      ctx,
      home,
      state: {
        bots: {
          botA: {
            id: 'botA',
            name: 'Alpha',
            sessionId: fgSession,
            tasks: [{ id: 't-r13', sessionId: taskSession, status: 'running' }],
          },
        },
        rooms: {},
        exchanges: [],
      },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      roomOf: () => undefined,
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async sid => agentsMap.get(sid),
      ledger: { importer() {}, records: () => [], append() {}, written: async () => {}, drop() {} },
    }
    installCoordDb(rt)
    installAdapter(rt)

    const { work: fgWork } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: fgSession })
    const { work: taskWork } = rt.coordDb.createWork({
      workId: 'task-r13-terminal',
      botId: 'botA',
      kind: 'task',
      status: 'done',
      sessionId: taskSession,
    })

    // 1. Live snapshot has `user/message` for `r13-mem-only`, but flush returns false and persisted log lacks it:
    //    drain and pre-step must suppress duplicate append/prepend WITHOUT acking the SQLite copy.
    const liveOnlySnap = taskAgent.session.snapshotEvents
    taskAgent.session.snapshotEvents = () => [
      ...liveOnlySnap(),
      { type: 'user/message', data: { source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, idempotencyKey: 'r13-mem-only' } } },
    ]
    await rt.dispatchNote(taskWork.workId, 'Unflushed live snapshot note', {
      workId: taskWork.workId,
      sessionId: taskSession,
      dedupKey: 'r13-mem-only',
      idempotencyKey: 'r13-mem-only',
    })
    assert.equal(taskAgent.notes.length, 0, 'live snapshot match still suppresses duplicate append')
    assert.equal(rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).length, 1, 'runNative must not ack when flush fails and persisted log lacks event')
    assert.equal(await rt.drainPendingNotes(taskSession), 0)
    assert.equal(rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).length, 1, 'drain must not ack when flush fails and persisted log lacks event')
    const preStepUnflushed = await ctx.runHook('agent/pre-step', {
      agent: taskAgent,
      step: 1,
      messages: [{ source: { kind: 'user' } }],
    }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' } }] }))
    assert.equal(preStepUnflushed.messages.length, 1)
    assert.equal(rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).length, 1, 'pre-step must not ack when flush fails and persisted log lacks event')

    // Once persisted log confirms the note `user/message` (even while flush still returns false), drain acks it.
    persistedEvents.set(taskSession, [
      { type: 'user/message', data: { source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, idempotencyKey: 'r13-mem-only' } } },
    ])
    assert.equal(await rt.drainPendingNotes(taskSession), 0)
    assert.equal(rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).length, 0, 'persisted log evidence must ack parked fg row')

    // 2. Normal waking relay (not silent, not role:'note', no coordNoteSeq/coordThroughSeq) sharing `exchangeId`
    //    with a different-key note must NOT suppress or ack that note via snapshot OR turn/user-message.
    flushMode = 'ok'
    const sharedExNote = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'note-distinct-key',
      dshIdempotencyKey: 'note-distinct-key',
      bodyPreview: 'Distinct silent note sharing exchangeId',
      payload: {
        renderedText: 'Distinct silent note sharing exchangeId',
        targetSessionId: taskSession,
        exchangeId: 'shared-ex-r13',
      },
      wake: false,
    }).message
    const relayAgent = makeFakeAgent(taskSession, { zeroWakeNote: true })
    const origRelaySnap = relayAgent.session.snapshotEvents
    relayAgent.session.snapshotEvents = () => [
      ...origRelaySnap(),
      { type: 'user/message', data: { source: { kind: SOURCE_KIND, form: 'relay', role: 'request', idempotencyKey: 'waking-req-99', exchangeId: 'shared-ex-r13' } } },
    ]
    agentsMap.set(taskSession, relayAgent)
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: taskSession,
      turn: 3,
      source: { kind: SOURCE_KIND, form: 'relay', role: 'request', idempotencyKey: 'waking-req-99', exchangeId: 'shared-ex-r13' },
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    const stillUnread = rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).find(r => r.seq === sharedExNote.seq)
    assert.ok(stillUnread, 'waking relay sharing exchangeId must NOT ack a note')
    assert.equal(await rt.drainPendingNotes(taskSession), 1, 'waking relay sharing exchangeId must NOT suppress note replay')
    assert.equal(relayAgent.notes[0].msg.content[0].text, 'Distinct silent note sharing exchangeId')
    rt.coordDb.ackInboxSeq(fgWork.workId, sharedExNote.seq)

    // 3. Key-based ack via turn/user-message must find and ack note #206 even when 205 unread notes sit ahead of it.
    let note206Seq
    rt.coordDb.transaction(() => {
      for (let i = 0; i < 205; i += 1) {
        rt.coordDb.receiveMessage({
          workId: fgWork.workId,
          kind: 'note',
          dedupKey: `r13-backlog-note-${i}`,
          dshIdempotencyKey: `r13-backlog-note-${i}`,
          bodyPreview: `Backlog note ${i}`,
          payload: { renderedText: `Backlog note ${i}`, targetSessionId: taskSession },
          wake: false,
        })
      }
      note206Seq = rt.coordDb.receiveMessage({
        workId: fgWork.workId,
        kind: 'note',
        dedupKey: 'r13-note-206',
        dshIdempotencyKey: 'r13-note-206',
        bodyPreview: 'Note past 200 unread notes',
        payload: { renderedText: 'Note past 200 unread notes', targetSessionId: taskSession },
        wake: false,
      }).message.seq
    })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: taskSession,
      turn: 4,
      source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, idempotencyKey: 'r13-note-206' },
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    const row206 = rt.coordDb.listInbox(fgWork.workId, { afterSeq: note206Seq - 1, limit: 1 })[0]
    assert.ok(row206 && row206.seq === note206Seq && row206.readAt !== null, 'key-based ack must find and ack note #206 past 200 unread notes')

    // 4. Write-lease loss during async flush must prevent acking the note.
    const leaseNote = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'r13-lease-loss',
      dshIdempotencyKey: 'r13-lease-loss',
      bodyPreview: 'Lease loss note',
      payload: { renderedText: 'Lease loss note', targetSessionId: taskSession },
      wake: false,
    }).message
    let leaseValid = true
    let releaseFlush
    rt.teamWriteLease = () => ({ id: 'lease-1' })
    rt.assertTeamWriteLease = () => {
      if (!leaseValid) throw Object.assign(new Error('lock lost'), { code: 'store/lock-lost' })
    }
    ctx.sessions.flush = () => new Promise((resolve) => {
      releaseFlush = () => resolve(true)
    })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: taskSession,
      turn: 5,
      source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, idempotencyKey: 'r13-lease-loss' },
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    leaseValid = false
    releaseFlush?.()
    await new Promise(resolve => setTimeout(resolve, 10))
    const leaseRow = rt.coordDb.listInbox(fgWork.workId, { afterSeq: leaseNote.seq - 1, limit: 1 })[0]
    assert.equal(leaseRow?.readAt, null, 'losing write lease during flush must abort SQLite note ack')
    ctx.dispose()
  })

  it('D1 R14 guards: coordNoteSeq waits for persist, coordThroughSeq excludes notes, shared exchangeId respects strong keys, and persisted evidence is direct and bounded', async () => {
    const home = makeHome()
    const fgSession = 'sess-fg-r14-guards'
    const taskSession = 'sess-task-r14-guards'
    const fgAgent = makeFakeAgent(fgSession, { zeroWakeNote: true })
    const taskAgent = makeFakeAgent(taskSession, { zeroWakeNote: true })
    const agentsMap = new Map([[fgSession, fgAgent], [taskSession, taskAgent]])
    let persistedDiskEvents = new Map()
    let persistenceDelayMs = 0
    let usePersistenceService = true
    let readSessionCalled = false
    const ctx = makeFakeCtx({ capabilities: { zeroWakeNote: true }, agentsMap })
    const origGet = ctx.get
    ctx.get = (service) => {
      if (service === 'sessionPersistence' && usePersistenceService) {
        return {
          async open(sid) {
            if (persistenceDelayMs > 0) {
              // Intentionally ignore signal to verify boundedDispatchStage enforces hard deadline.
              await new Promise(resolve => setTimeout(resolve, persistenceDelayMs))
            }
            const events = persistedDiskEvents.get(sid)
            if (!events) throw Object.assign(new Error('not found'), { name: 'SessionPersistenceNotFoundError' })
            return {
              async read() { return { events } },
              async close() {},
            }
          },
        }
      }
      if (service === 'sessionQuery') {
        return {
          async observeSession() {
            // Live-preferred observeSession returns source:'live' even when disk has persisted events.
            return { source: 'live', events: [], [Symbol.dispose]() {} }
          },
          async readSession() {
            readSessionCalled = true
            return new Promise(() => {})
          },
        }
      }
      return origGet(service)
    }
    let flushOk = false
    ctx.sessions.flush = async () => flushOk
    const rt = {
      ctx,
      home,
      dispatchFlushTimeoutMs: 15,
      state: {
        bots: {
          botA: {
            id: 'botA',
            name: 'Alpha',
            sessionId: fgSession,
            tasks: [{ id: 't-r14', sessionId: taskSession, status: 'running' }],
          },
        },
        rooms: {},
        exchanges: [],
      },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      roomOf: () => undefined,
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async sid => agentsMap.get(sid),
      ledger: { importer() {}, records: () => [], append() {}, written: async () => {}, drop() {} },
    }
    installCoordDb(rt)
    installAdapter(rt)

    const { work: fgWork } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: fgSession })

    // 1. coordNoteSeq single-row ack must NOT ack before persistence succeeds; crash replays it.
    const directRes = await rt.dispatchNote(fgWork.workId, 'Direct note pending persist', { idempotencyKey: 'r14-direct-1' })
    assert.equal(directRes.delivered, true)
    assert.equal(fgAgent.notes.length, 1)
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: fgSession,
      turn: 1,
      source: fgAgent.notes[0].msg.source,
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).length, 1, 'unflushed coordNoteSeq must remain unread')
    const crashedFg = makeFakeAgent(fgSession, { zeroWakeNote: true })
    agentsMap.set(fgSession, crashedFg)
    assert.equal(await rt.drainPendingNotes(fgSession), 1, 'fresh agent after crash must replay unflushed coordNoteSeq note')

    // 2. Waking coordThroughSeq must NOT batch-ack an unscoped foreground note ahead of it.
    const wakingReq = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'request',
      dedupKey: 'r14-wake-req',
      bodyPreview: 'Wake foreground',
      wake: true,
    }).message
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: fgSession,
      turn: 2,
      source: { kind: SOURCE_KIND, form: 'relay', role: 'request', coordWorkId: fgWork.workId, coordThroughSeq: wakingReq.seq },
    })
    const afterWake = rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true })
    assert.deepEqual(afterWake.map(r => r.dshIdempotencyKey), ['r14-direct-1'], 'coordThroughSeq must ack waking row only, never notes')
    flushOk = true
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: fgSession,
      turn: 2,
      source: crashedFg.notes[0].msg.source,
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).length, 0)

    // 3. Two notes sharing `exchangeId` with distinct strong `idempotencyKey`s: committing note A must NOT ack note B.
    const noteA = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'r14-kA',
      dshIdempotencyKey: 'r14-kA',
      bodyPreview: 'Note A',
      payload: { renderedText: 'Note A', targetSessionId: taskSession, exchangeId: 'r14-shared-ex' },
      wake: false,
    }).message
    const noteB = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'r14-kB',
      dshIdempotencyKey: 'r14-kB',
      bodyPreview: 'Note B',
      payload: { renderedText: 'Note B', targetSessionId: taskSession, exchangeId: 'r14-shared-ex' },
      wake: false,
    }).message
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: taskSession,
      turn: 3,
      source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, idempotencyKey: 'r14-kA', exchangeId: 'r14-shared-ex' },
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    const unreadAfterA = rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).map(r => r.seq)
    assert.deepEqual(unreadAfterA, [noteB.seq], 'committing note A must ack only note A, never distinct-key note B sharing exchangeId')
    assert.ok(rt.coordDb.listInbox(fgWork.workId).find(r => r.seq === noteA.seq).readAt !== null)

    // Persisted-evidence matching via sessionPersistence.open bypasses live observeSession and still respects strong keys.
    flushOk = false
    const noteC = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'r14-kC',
      dshIdempotencyKey: 'r14-kC',
      bodyPreview: 'Note C persisted on disk',
      payload: { renderedText: 'Note C persisted on disk', targetSessionId: taskSession, exchangeId: 'r14-shared-ex' },
      wake: false,
    }).message
    const origTaskSnap = taskAgent.session.snapshotEvents
    const diskEventC = { type: 'user/message', data: { source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, idempotencyKey: 'r14-kC', exchangeId: 'r14-shared-ex' } } }
    taskAgent.session.snapshotEvents = () => [...origTaskSnap(), diskEventC]
    persistedDiskEvents.set(taskSession, [diskEventC])
    const replayedB = await rt.drainPendingNotes(taskSession)
    assert.equal(replayedB, 1, 'note B must still replay while note C is suppressed and acked via disk persistence')
    assert.equal(taskAgent.notes.length, 1)
    assert.equal(taskAgent.notes[0].msg.content[0].text, 'Note B')
    assert.notEqual(rt.coordDb.listInbox(fgWork.workId).find(r => r.seq === noteC.seq)?.readAt, null, 'sessionPersistence.open must bypass live observeSession and ack persisted note C')
    assert.equal(rt.coordDb.listInbox(fgWork.workId).find(r => r.seq === noteB.seq)?.readAt, null, 'persisted evidence for kC must never ack kB sharing exchangeId')

    // 4. Hard deadline & no non-persisted readSession fallback:
    // 4a. Hung sessionPersistence.open (>120ms, ignores signal) must release agent/pre-step at ~15ms budget.
    const noteD = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'r14-kD-hung',
      dshIdempotencyKey: 'r14-kD-hung',
      bodyPreview: 'Note D hung disk read',
      payload: { renderedText: 'Note D hung disk read', targetSessionId: taskSession },
      wake: false,
    }).message
    const diskEventD = { type: 'user/message', data: { source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, idempotencyKey: 'r14-kD-hung' } } }
    taskAgent.session.snapshotEvents = () => [...origTaskSnap(), diskEventC, diskEventD]
    persistenceDelayMs = 150
    const startedAt = performance.now()
    const boundedDecision = await ctx.runHook('agent/pre-step', {
      agent: taskAgent,
      step: 1,
      messages: [{ source: { kind: 'user' } }],
    }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' } }] }))
    const elapsedMs = performance.now() - startedAt
    assert.equal(boundedDecision.messages.length, 1)
    assert.ok(elapsedMs < 80, `agent/pre-step persisted read must enforce hard deadline, took ${Math.round(elapsedMs)}ms`)
    assert.equal(rt.coordDb.listInbox(fgWork.workId).find(r => r.seq === noteD.seq)?.readAt, null, 'timed-out persisted read must leave note D unread')

    // 4b. When sessionPersistence is absent and observeSession is live, non-persisted readSession must NEVER be called.
    usePersistenceService = false
    persistenceDelayMs = 0
    const startNoPersist = performance.now()
    await ctx.runHook('agent/pre-step', {
      agent: taskAgent,
      step: 1,
      messages: [{ source: { kind: 'user' } }],
    }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' } }] }))
    assert.equal(readSessionCalled, false, 'persisted-only mode must never fall back to non-persisted readSession')
    assert.ok(performance.now() - startNoPersist < 50)
    ctx.dispose()
  })

  it('D1 R15 guards: turn/ended yieldWork excludes notes, exact row coords and coord-note: keys never cross-ack via exchangeId, timed-out read closes handle immediately, and delayed note ack never clobbers activeTurn', async () => {
    const home = makeHome()
    const fgSession = 'sess-fg-r15-guards'
    const taskSession = 'sess-task-r15-guards'
    const fgAgent = makeFakeAgent(fgSession, { zeroWakeNote: true })
    const taskAgent = makeFakeAgent(taskSession, { zeroWakeNote: true })
    const agentsMap = new Map([[fgSession, fgAgent], [taskSession, taskAgent]])
    const persistedDiskEvents = new Map()
    let persistenceMode = 'normal'
    let hungReadCloseCalls = 0
    let lateOpenCloseCalls = 0
    let releaseLateOpen
    const ctx = makeFakeCtx({ capabilities: { zeroWakeNote: true }, agentsMap })
    const origGet = ctx.get
    ctx.get = (service) => {
      if (service === 'sessionPersistence') {
        return {
          async open(sid) {
            if (persistenceMode === 'hung-read') {
              return {
                async read() { return new Promise(() => {}) },
                async close() { hungReadCloseCalls += 1 },
              }
            }
            if (persistenceMode === 'late-open') {
              await new Promise((resolve) => { releaseLateOpen = resolve })
              return {
                async read() { return { events: [] } },
                async close() { lateOpenCloseCalls += 1 },
              }
            }
            const events = persistedDiskEvents.get(sid)
            if (!events) throw Object.assign(new Error('not found'), { name: 'SessionPersistenceNotFoundError' })
            return {
              async read() { return { events } },
              async close() {},
            }
          },
        }
      }
      return origGet(service)
    }
    let flushFn = async () => true
    ctx.sessions.flush = (...args) => flushFn(...args)
    const rt = {
      ctx,
      home,
      dispatchFlushTimeoutMs: 12,
      state: {
        bots: {
          botA: {
            id: 'botA',
            name: 'Alpha',
            sessionId: fgSession,
            tasks: [{ id: 't-r15', sessionId: taskSession, status: 'running' }],
          },
        },
        rooms: {},
        exchanges: [],
      },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      roomOf: () => undefined,
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async sid => agentsMap.get(sid),
      ledger: { importer() {}, records: () => [], append() {}, written: async () => {}, drop() {} },
    }
    installCoordDb(rt)
    installAdapter(rt)

    const { work: fgWork } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: fgSession })

    // 1. P1: turn/ended (yieldWork with ackThroughSeq) must NOT ack an uncommitted note ahead of waking seq.
    const unreadNote1 = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'r15-uncommitted-note',
      dshIdempotencyKey: 'r15-uncommitted-note',
      bodyPreview: 'Uncommitted foreground note',
      payload: { renderedText: 'Uncommitted foreground note' },
      wake: false,
    }).message
    const wakeReq2 = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'result',
      dedupKey: 'r15-wake-2',
      bodyPreview: 'Waking foreground result',
      payload: { renderedText: 'Waking foreground result' },
      wake: true,
    }).message
    await rt.kickScheduler({ workId: fgWork.workId })
    assert.equal(fgAgent.followups.length, 1)
    assert.equal(fgAgent.followups[0].msg.source.coordThroughSeq, wakeReq2.seq)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: fgSession, turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: fgSession, turn: 1, source: fgAgent.followups[0].msg.source })
    // Never emit turn/user-message for the note; end the waking turn so yieldWork(ackThroughSeq=wakeReq2.seq) runs.
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: fgSession, turn: 1, reasonKind: 'completed', text: 'done' })
    assert.equal(rt.coordDb.getWork(fgWork.workId).status, 'idle')
    const unreadAfterYield = rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true }).map(r => r.seq)
    assert.deepEqual(unreadAfterYield, [unreadNote1.seq], 'yieldWork(ackThroughSeq) must exclude uncommitted notes')
    const freshFg = makeFakeAgent(fgSession, { zeroWakeNote: true })
    agentsMap.set(fgSession, freshFg)
    assert.equal(await rt.drainPendingNotes(fgSession), 1, 'fresh agent after waking turn end must still replay uncommitted note')
    rt.coordDb.ackInboxSeq(fgWork.workId, unreadNote1.seq)
    // Also verify settleWork(ackThroughSeq) excludes unread notes on a non-foreground work.
    const { work: taskWork } = rt.coordDb.createWork({
      workId: 'task-r15-settle',
      botId: 'botA',
      kind: 'task',
      status: 'running',
      sessionId: taskSession,
    })
    const taskNote = rt.coordDb.receiveMessage({
      workId: taskWork.workId,
      kind: 'note',
      dedupKey: 'r15-task-note',
      dshIdempotencyKey: 'r15-task-note',
      bodyPreview: 'Task note',
      payload: { renderedText: 'Task note' },
      wake: false,
    }).message
    const taskReq = rt.coordDb.receiveMessage({
      workId: taskWork.workId,
      kind: 'request',
      dedupKey: 'r15-task-req',
      bodyPreview: 'Task request',
      wake: true,
    }).message
    rt.coordDb.settleWork({ workId: taskWork.workId, outcome: 'done', force: true, summary: 'ok', ackThroughSeq: taskReq.seq })
    assert.deepEqual(
      rt.coordDb.listInbox(taskWork.workId, { unreadOnly: true }).map(r => r.seq),
      [taskNote.seq],
      'settleWork(ackThroughSeq) must exclude unread notes',
    )
    rt.coordDb.ackInboxSeq(taskWork.workId, taskNote.seq)

    // 2. P1: Shared exchangeId must NEVER cross-ack when event has exact (workId, seq) without idempotencyKey
    //    OR when a note carries an explicit `coord-note:` prefixed strong key.
    // 2a. Exact (workId, seq) without idempotencyKey: flush path & persisted disk path.
    const rowCoordA = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      bodyPreview: 'Row coord A',
      payload: { renderedText: 'Row coord A', targetSessionId: taskSession, exchangeId: 'r15-shared-coord' },
      wake: false,
    }).message
    const rowCoordB = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      bodyPreview: 'Row coord B',
      payload: { renderedText: 'Row coord B', targetSessionId: taskSession, exchangeId: 'r15-shared-coord' },
      wake: false,
    }).message
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: taskSession,
      turn: 2,
      source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, coordWorkId: fgWork.workId, coordNoteSeq: rowCoordA.seq, exchangeId: 'r15-shared-coord' },
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.notEqual(rt.coordDb.listInbox(fgWork.workId).find(r => r.seq === rowCoordA.seq)?.readAt, null)
    assert.equal(rt.coordDb.listInbox(fgWork.workId).find(r => r.seq === rowCoordB.seq)?.readAt, null, 'exact (workId, seq) commit without idempotencyKey must not cross-ack sibling row sharing exchangeId')

    // Persisted disk path for exact (workId, seq) without idempotencyKey.
    flushFn = async () => false
    const rowCoordC = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      bodyPreview: 'Row coord C',
      payload: { renderedText: 'Row coord C', targetSessionId: taskSession, exchangeId: 'r15-shared-coord' },
      wake: false,
    }).message
    const diskCoordEventC = {
      type: 'user/message',
      data: { source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, coordWorkId: fgWork.workId, coordNoteSeq: rowCoordC.seq, exchangeId: 'r15-shared-coord' } },
    }
    const diskAgent = makeFakeAgent(taskSession, { zeroWakeNote: true })
    const origDiskSnap = diskAgent.session.snapshotEvents
    diskAgent.session.snapshotEvents = () => [...origDiskSnap(), diskCoordEventC]
    persistedDiskEvents.set(taskSession, [diskCoordEventC])
    agentsMap.set(taskSession, diskAgent)
    const drainedCoord = await rt.drainPendingNotes(taskSession)
    assert.equal(drainedCoord, 1, 'rowCoordB must still replay; rowCoordC is suppressed and acked via disk')
    assert.equal(diskAgent.notes[0].msg.content[0].text, 'Row coord B')
    assert.notEqual(rt.coordDb.listInbox(fgWork.workId).find(r => r.seq === rowCoordC.seq)?.readAt, null)
    assert.equal(rt.coordDb.listInbox(fgWork.workId).find(r => r.seq === rowCoordB.seq)?.readAt, null)
    rt.coordDb.ackInboxSeq(fgWork.workId, rowCoordB.seq)

    // 2b. Explicit `coord-note:` prefixed strong key must NOT be treated as weak identity.
    const prefixNoteA = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'coord-note:explicit-A',
      dshIdempotencyKey: 'coord-note:explicit-A',
      bodyPreview: 'Explicit prefix A',
      payload: { renderedText: 'Explicit prefix A', targetSessionId: taskSession, exchangeId: 'r15-shared-prefix' },
      wake: false,
    }).message
    const prefixNoteB = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'coord-note:explicit-B',
      dshIdempotencyKey: 'coord-note:explicit-B',
      bodyPreview: 'Explicit prefix B',
      payload: { renderedText: 'Explicit prefix B', targetSessionId: taskSession, exchangeId: 'r15-shared-prefix' },
      wake: false,
    }).message
    const prefixEventA = {
      type: 'user/message',
      data: { source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, idempotencyKey: 'coord-note:explicit-A', exchangeId: 'r15-shared-prefix' } },
    }
    const prefixAgent = makeFakeAgent(taskSession, { zeroWakeNote: true })
    const origPrefixSnap = prefixAgent.session.snapshotEvents
    prefixAgent.session.snapshotEvents = () => [...origPrefixSnap(), prefixEventA]
    persistedDiskEvents.set(taskSession, [prefixEventA])
    agentsMap.set(taskSession, prefixAgent)
    const drainedPrefix = await rt.drainPendingNotes(taskSession)
    assert.equal(drainedPrefix, 1, 'explicit coord-note: key A must not suppress or ack distinct key B sharing exchangeId')
    assert.equal(prefixAgent.notes[0].msg.content[0].text, 'Explicit prefix B')
    assert.notEqual(rt.coordDb.listInbox(fgWork.workId).find(r => r.seq === prefixNoteA.seq)?.readAt, null)
    assert.equal(rt.coordDb.listInbox(fgWork.workId).find(r => r.seq === prefixNoteB.seq)?.readAt, null)
    rt.coordDb.ackInboxSeq(fgWork.workId, prefixNoteB.seq)

    // 3. P2: Timed-out handle.read() must actively invoke handle.close() immediately on deadline,
    //    and a late-resolving open() must also invoke close() once it settles.
    const hungNote = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'r15-hung-read-note',
      dshIdempotencyKey: 'r15-hung-read-note',
      bodyPreview: 'Hung read note',
      payload: { renderedText: 'Hung read note', targetSessionId: taskSession },
      wake: false,
    }).message
    const hungEvent = { type: 'user/message', data: { source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, idempotencyKey: 'r15-hung-read-note' } } }
    const hungAgent = makeFakeAgent(taskSession, { zeroWakeNote: true })
    const origHungSnap = hungAgent.session.snapshotEvents
    hungAgent.session.snapshotEvents = () => [...origHungSnap(), hungEvent]
    agentsMap.set(taskSession, hungAgent)
    persistenceMode = 'hung-read'
    const startHung = performance.now()
    await ctx.runHook('agent/pre-step', {
      agent: hungAgent,
      step: 1,
      messages: [{ source: { kind: 'user' } }],
    }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' } }] }))
    assert.ok(performance.now() - startHung < 60, 'hung read must return at deadline')
    assert.equal(hungReadCloseCalls, 1, 'handle.close() must be invoked immediately on hard timeout even while read() stays pending')

    persistenceMode = 'late-open'
    await ctx.runHook('agent/pre-step', {
      agent: hungAgent,
      step: 1,
      messages: [{ source: { kind: 'user' } }],
    }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' } }] }))
    assert.equal(lateOpenCloseCalls, 0)
    releaseLateOpen?.()
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.equal(lateOpenCloseCalls, 1, 'late-resolving open() after timeout must still close its handle')
    rt.coordDb.ackInboxSeq(fgWork.workId, hungNote.seq)

    // 4. P2 + Devin 🟡: Delayed note flush must NEVER restore a finished activeTurn or overwrite a newer activeTurn.
    persistenceMode = 'normal'
    flushFn = async () => true
    const delayedNote1 = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'r15-delayed-turn-1',
      dshIdempotencyKey: 'r15-delayed-turn-1',
      bodyPreview: 'Delayed flush turn 1 note',
      payload: { renderedText: 'Delayed flush turn 1 note' },
      wake: false,
    }).message
    // 4a. Foreground turn 1 consumes note -> turn/ended yields (activeTurn cleared to null) -> delayed flush completes -> activeTurn stays null.
    rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'result',
      dedupKey: 'r15-delayed-turn-1-wake',
      bodyPreview: 'Wake turn 1',
      payload: { renderedText: 'Wake turn 1' },
      wake: true,
    })
    await rt.kickScheduler({ workId: fgWork.workId })
    assert.equal(freshFg.followups.length, 1)
    let releaseFlush1
    flushFn = () => new Promise((resolve) => { releaseFlush1 = () => resolve(true) })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: fgSession, turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: fgSession, turn: 1, source: freshFg.followups[0].msg.source })
    assert.equal(rt.coordDb.getWork(fgWork.workId).activeTurn, 1)
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: fgSession,
      turn: 1,
      source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, coordWorkId: fgWork.workId, coordNoteSeq: delayedNote1.seq, idempotencyKey: 'r15-delayed-turn-1' },
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: fgSession, turn: 1, reasonKind: 'completed', text: 'done' })
    assert.equal(rt.coordDb.getWork(fgWork.workId).status, 'idle')
    assert.equal(rt.coordDb.getWork(fgWork.workId).activeTurn, null)
    releaseFlush1?.()
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.notEqual(rt.coordDb.listInbox(fgWork.workId).find(r => r.seq === delayedNote1.seq)?.readAt, null)
    assert.equal(rt.coordDb.getWork(fgWork.workId).activeTurn, null, 'delayed note ack must not restore cleared activeTurn after yieldWork')

    // 4b. Turn 1 consumes note -> Turn 2 starts (activeTurn=2) -> delayed Turn 1 flush completes -> activeTurn stays 2.
    const delayedNote2 = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'r15-delayed-turn-2',
      dshIdempotencyKey: 'r15-delayed-turn-2',
      bodyPreview: 'Delayed flush turn 1 vs turn 2 note',
      payload: { renderedText: 'Delayed flush turn 1 vs turn 2 note' },
      wake: false,
    }).message
    let releaseFlush2
    flushFn = () => new Promise((resolve) => { releaseFlush2 = () => resolve(true) })
    rt.coordDb.recordActiveTurn(fgWork.workId, 1)
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: fgSession,
      turn: 1,
      source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, coordWorkId: fgWork.workId, coordNoteSeq: delayedNote2.seq, idempotencyKey: 'r15-delayed-turn-2' },
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    rt.coordDb.recordActiveTurn(fgWork.workId, 2)
    assert.equal(rt.coordDb.getWork(fgWork.workId).activeTurn, 2)
    releaseFlush2?.()
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.notEqual(rt.coordDb.listInbox(fgWork.workId).find(r => r.seq === delayedNote2.seq)?.readAt, null)
    assert.equal(rt.coordDb.getWork(fgWork.workId).activeTurn, 2, 'delayed Turn 1 note ack must not clobber Turn 2 activeTurn')
    ctx.dispose()
  })

  it('D1 R16 guards: keyed reconcileDeliveryStatus excludes notes, explicit strong key never cross-matches unkeyed note exchangeId, and frozen handles/observations close cleanly on timeout', async () => {
    const home = makeHome()
    const fgSession = 'sess-fg-r16-guards'
    const taskSession = 'sess-task-r16-guards'
    const fgAgent = makeFakeAgent(fgSession, { zeroWakeNote: true })
    const taskAgent = makeFakeAgent(taskSession, { zeroWakeNote: true })
    const agentsMap = new Map([[fgSession, fgAgent], [taskSession, taskAgent]])
    const persistedDiskEvents = new Map()
    let serviceMode = 'normal'
    let frozenHandleCloses = 0
    let frozenObsDisposes = 0
    const ctx = makeFakeCtx({ capabilities: { zeroWakeNote: true }, agentsMap })
    const origGet = ctx.get
    ctx.get = (service) => {
      if (service === 'sessionPersistence' && serviceMode !== 'frozen-obs') {
        return {
          async open(sid) {
            if (serviceMode === 'frozen-handle') {
              return Object.freeze({
                async read() { return new Promise(() => {}) },
                async close() { frozenHandleCloses += 1 },
              })
            }
            const events = persistedDiskEvents.get(sid)
            if (!events) throw Object.assign(new Error('not found'), { name: 'SessionPersistenceNotFoundError' })
            return {
              async read() { return { events } },
              async close() {},
            }
          },
        }
      }
      if (service === 'sessionQuery' && serviceMode === 'frozen-obs') {
        return {
          async observeSession() {
            const frozen = Object.freeze({
              source: 'prepared',
              events: [],
              [Symbol.dispose]() { frozenObsDisposes += 1 },
            })
            await new Promise(resolve => setTimeout(resolve, 35))
            return frozen
          },
        }
      }
      return origGet(service)
    }
    let flushOk = true
    ctx.sessions.flush = async () => flushOk
    const rt = {
      ctx,
      home,
      dispatchFlushTimeoutMs: 12,
      state: {
        bots: {
          botA: {
            id: 'botA',
            name: 'Alpha',
            sessionId: fgSession,
            tasks: [{ id: 't-r16', sessionId: taskSession, status: 'running' }],
          },
        },
        rooms: {},
        exchanges: [],
      },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      roomOf: () => undefined,
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async sid => agentsMap.get(sid),
      ledger: { importer() {}, records: () => [], append() {}, written: async () => {}, drop() {} },
    }
    installCoordDb(rt)
    installAdapter(rt)

    const { work: fgWork } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: fgSession })

    // 1. P1: Keyed reconcileDeliveryStatus must exclude unscoped notes even if sharing deliveryKey with a waking row.
    const sharedKeyNote = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dshIdempotencyKey: 'r16-shared-dlv-key',
      bodyPreview: 'Uncommitted note with shared key',
      payload: { renderedText: 'Uncommitted note with shared key' },
      wake: false,
    }).message
    const sharedKeyWake = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'result',
      dshIdempotencyKey: 'r16-shared-dlv-key',
      bodyPreview: 'Waking result with shared key',
      payload: { renderedText: 'Waking result with shared key' },
      wake: true,
    }).message
    rt.coordDb.reconcileDeliveryStatus({
      workId: fgWork.workId,
      deliveryStatus: { status: 'completed', consumed: true, idempotencyKey: 'r16-shared-dlv-key' },
    })
    assert.notEqual(rt.coordDb.listInbox(fgWork.workId).find(r => r.seq === sharedKeyWake.seq)?.readAt, null, 'waking row must be acked')
    assert.equal(rt.coordDb.listInbox(fgWork.workId).find(r => r.seq === sharedKeyNote.seq)?.readAt, null, 'keyed waking reconcile must never ack unscoped note row')
    rt.coordDb.ackInboxSeq(fgWork.workId, sharedKeyNote.seq)

    // 2. P1: Explicit strong key A equal to shared `exchangeId` must NOT ack or suppress unkeyed note B sharing that `exchangeId`.
    const keyedA = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'r16-ex-collision',
      dshIdempotencyKey: 'r16-ex-collision',
      bodyPreview: 'Keyed note A',
      payload: { renderedText: 'Keyed note A', targetSessionId: taskSession, exchangeId: 'r16-ex-collision' },
      wake: false,
    }).message
    const unkeyedB = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      bodyPreview: 'Unkeyed note B sharing exchangeId',
      payload: { renderedText: 'Unkeyed note B sharing exchangeId', targetSessionId: taskSession, exchangeId: 'r16-ex-collision' },
      wake: false,
    }).message
    // 2a. Flush path via turn/user-message.
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: taskSession,
      turn: 1,
      source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, idempotencyKey: 'r16-ex-collision', exchangeId: 'r16-ex-collision' },
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.notEqual(rt.coordDb.listInbox(fgWork.workId).find(r => r.seq === keyedA.seq)?.readAt, null)
    assert.equal(rt.coordDb.listInbox(fgWork.workId).find(r => r.seq === unkeyedB.seq)?.readAt, null, 'explicit strong key A equal to shared exchangeId must not ack unkeyed note B via flush')

    // 2b. Persisted disk evidence + drainPendingNotes replay path.
    flushOk = false
    const keyedA2 = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'r16-ex-collision-2',
      dshIdempotencyKey: 'r16-ex-collision-2',
      bodyPreview: 'Keyed note A2',
      payload: { renderedText: 'Keyed note A2', targetSessionId: taskSession, exchangeId: 'r16-ex-collision-2' },
      wake: false,
    }).message
    const unkeyedB2 = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      bodyPreview: 'Unkeyed note B2',
      payload: { renderedText: 'Unkeyed note B2', targetSessionId: taskSession, exchangeId: 'r16-ex-collision-2' },
      wake: false,
    }).message
    const diskEventA2 = {
      type: 'user/message',
      data: { source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, idempotencyKey: 'r16-ex-collision-2', exchangeId: 'r16-ex-collision-2' } },
    }
    const origSnap = taskAgent.session.snapshotEvents
    taskAgent.session.snapshotEvents = () => [...origSnap(), diskEventA2]
    persistedDiskEvents.set(taskSession, [diskEventA2])
    const replayed = await rt.drainPendingNotes(taskSession)
    assert.equal(replayed, 2, 'both unkeyedB and unkeyedB2 must replay without suppression from explicit key A2')
    assert.notEqual(rt.coordDb.listInbox(fgWork.workId).find(r => r.seq === keyedA2.seq)?.readAt, null)
    assert.equal(rt.coordDb.listInbox(fgWork.workId).find(r => r.seq === unkeyedB2.seq)?.readAt, null, 'persisted evidence for explicit key A2 must not ack unkeyed note B2')
    rt.coordDb.ackInboxSeq(fgWork.workId, unkeyedB.seq)
    rt.coordDb.ackInboxSeq(fgWork.workId, unkeyedB2.seq)

    // 3. P2: Frozen handles and frozen observations must close/dispose cleanly on timeout without mutating host objects.
    const frozenNote = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'r16-frozen-note',
      dshIdempotencyKey: 'r16-frozen-note',
      bodyPreview: 'Frozen handle test note',
      payload: { renderedText: 'Frozen handle test note', targetSessionId: taskSession },
      wake: false,
    }).message
    const frozenEvent = { type: 'user/message', data: { source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, idempotencyKey: 'r16-frozen-note' } } }
    const frozenAgent = makeFakeAgent(taskSession, { zeroWakeNote: true })
    const origFrozenSnap = frozenAgent.session.snapshotEvents
    frozenAgent.session.snapshotEvents = () => [...origFrozenSnap(), frozenEvent]
    agentsMap.set(taskSession, frozenAgent)

    serviceMode = 'frozen-handle'
    await ctx.runHook('agent/pre-step', {
      agent: frozenAgent,
      step: 1,
      messages: [{ source: { kind: 'user' } }],
    }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' } }] }))
    assert.equal(frozenHandleCloses, 1, 'frozen handle must close on timeout without throwing TypeError')

    serviceMode = 'frozen-obs'
    await ctx.runHook('agent/pre-step', {
      agent: frozenAgent,
      step: 1,
      messages: [{ source: { kind: 'user' } }],
    }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' } }] }))
    await new Promise(resolve => setTimeout(resolve, 45))
    assert.equal(frozenObsDisposes, 1, 'late-resolving frozen observation must dispose cleanly without throwing TypeError')
    rt.coordDb.ackInboxSeq(fgWork.workId, frozenNote.seq)

    // 4. R17 P1: Synthetic transport key `coord-note:<workId>:<seq>` is strictly isolated from explicit stored keys
    //    in BOTH directions (keyed A === synthetic key of unkeyed B, AND unkeyed B committed vs keyed A).
    serviceMode = 'normal'
    const synthTestWork = rt.coordDb.createWork({
      workId: 'task-r17-synth',
      botId: 'botA',
      kind: 'task',
      status: 'running',
      sessionId: 'sess-r17-synth',
    }).work
    const synthSession = 'sess-r17-synth'
    const syntheticTargetKey = `coord-note:${synthTestWork.workId}:2`
    // Row 1 has explicit stored key equal to row 2's synthetic transport key AND shared exchangeId.
    const synthRowA = rt.coordDb.receiveMessage({
      workId: synthTestWork.workId,
      kind: 'note',
      dedupKey: syntheticTargetKey,
      dshIdempotencyKey: syntheticTargetKey,
      bodyPreview: 'Explicit key matching row 2 synthetic key',
      payload: { renderedText: 'Explicit key matching row 2 synthetic key', exchangeId: syntheticTargetKey },
      wake: false,
    }).message
    // Row 2 has NO stored key (dshIdempotencyKey=null, dedupKey=null), seq=2.
    const synthRowB = rt.coordDb.receiveMessage({
      workId: synthTestWork.workId,
      kind: 'note',
      bodyPreview: 'Unkeyed row 2',
      payload: { renderedText: 'Unkeyed row 2', exchangeId: syntheticTargetKey },
      wake: false,
    }).message
    assert.equal(synthRowB.seq, 2)

    // 4a. Forward direction (flush AND persisted disk paths): committing row A must ack ONLY row A and replay row B.
    const synthEventA = {
      type: 'user/message',
      data: {
        source: {
          kind: SOURCE_KIND,
          form: 'relay',
          role: 'note',
          silent: true,
          coordWorkId: synthTestWork.workId,
          coordNoteSeq: synthRowA.seq,
          idempotencyKey: syntheticTargetKey,
          exchangeId: syntheticTargetKey,
        },
      },
    }
    const synthAgentFlush = makeFakeAgent(synthSession, { zeroWakeNote: true })
    const origSynthFlushSnap = synthAgentFlush.session.snapshotEvents
    synthAgentFlush.session.snapshotEvents = () => [...origSynthFlushSnap(), synthEventA]
    agentsMap.set(synthSession, synthAgentFlush)
    flushOk = true
    assert.equal(await rt.drainPendingNotes(synthSession), 1, 'flush path: committing row A must replay unkeyed row B')
    assert.equal(synthAgentFlush.notes[0].msg.content[0].text, 'Unkeyed row 2')
    assert.equal(synthAgentFlush.notes[0].msg.source.coordSyntheticKey, true)
    assert.notEqual(rt.coordDb.listInbox(synthTestWork.workId).find(r => r.seq === synthRowA.seq)?.readAt, null)
    assert.equal(rt.coordDb.listInbox(synthTestWork.workId).find(r => r.seq === synthRowB.seq)?.readAt, null, 'flush path: row A must never ack unkeyed row B via synthetic key collision')

    // Persisted disk path (fresh row C at seq=3 with explicit key matching unkeyed row D at seq=4).
    const syntheticTargetKey2 = `coord-note:${synthTestWork.workId}:4`
    const synthRowC = rt.coordDb.receiveMessage({
      workId: synthTestWork.workId,
      kind: 'note',
      dedupKey: syntheticTargetKey2,
      dshIdempotencyKey: syntheticTargetKey2,
      bodyPreview: 'Explicit key matching row 4 synthetic key',
      payload: { renderedText: 'Explicit key matching row 4 synthetic key', exchangeId: syntheticTargetKey2 },
      wake: false,
    }).message
    const synthRowD = rt.coordDb.receiveMessage({
      workId: synthTestWork.workId,
      kind: 'note',
      bodyPreview: 'Unkeyed row 4',
      payload: { renderedText: 'Unkeyed row 4', exchangeId: syntheticTargetKey2 },
      wake: false,
    }).message
    assert.equal(synthRowD.seq, 4)
    rt.coordDb.ackInboxSeq(synthTestWork.workId, synthRowB.seq)
    const synthEventC = {
      type: 'user/message',
      data: {
        source: {
          kind: SOURCE_KIND,
          form: 'relay',
          role: 'note',
          silent: true,
          coordWorkId: synthTestWork.workId,
          coordNoteSeq: synthRowC.seq,
          idempotencyKey: syntheticTargetKey2,
          exchangeId: syntheticTargetKey2,
        },
      },
    }
    const synthAgentDisk = makeFakeAgent(synthSession, { zeroWakeNote: true })
    const origSynthDiskSnap = synthAgentDisk.session.snapshotEvents
    synthAgentDisk.session.snapshotEvents = () => [...origSynthDiskSnap(), synthEventC]
    persistedDiskEvents.set(synthSession, [synthEventC])
    agentsMap.set(synthSession, synthAgentDisk)
    flushOk = false
    assert.equal(await rt.drainPendingNotes(synthSession), 1, 'disk path: committing row C must replay unkeyed row D')
    assert.equal(synthAgentDisk.notes[0].msg.content[0].text, 'Unkeyed row 4')
    assert.notEqual(rt.coordDb.listInbox(synthTestWork.workId).find(r => r.seq === synthRowC.seq)?.readAt, null)
    assert.equal(rt.coordDb.listInbox(synthTestWork.workId).find(r => r.seq === synthRowD.seq)?.readAt, null, 'disk path: row C must never ack unkeyed row D via synthetic key collision')

    // 4b. Reverse direction: committing unkeyed row D (coordSyntheticKey: true) must NOT ack or suppress a keyed row whose explicit key equals D's synthetic key.
    const synthRowE = rt.coordDb.receiveMessage({
      workId: synthTestWork.workId,
      kind: 'note',
      dedupKey: 'r17-synth-rev-E',
      dshIdempotencyKey: syntheticTargetKey2,
      bodyPreview: 'Later explicit key equal to row 4 synthetic key',
      payload: { renderedText: 'Later explicit key equal to row 4 synthetic key', exchangeId: syntheticTargetKey2 },
      wake: false,
    }).message
    const synthAgentRev = makeFakeAgent(synthSession, { zeroWakeNote: true })
    const origRevSnap = synthAgentRev.session.snapshotEvents
    const synthEventD = { type: 'user/message', data: { source: synthAgentDisk.notes[0].msg.source } }
    synthAgentRev.session.snapshotEvents = () => [...origRevSnap(), synthEventD]
    persistedDiskEvents.set(synthSession, [synthEventD])
    agentsMap.set(synthSession, synthAgentRev)
    assert.equal(await rt.drainPendingNotes(synthSession), 1, 'reverse path: unkeyed row D commit must replay keyed row E')
    assert.equal(synthAgentRev.notes[0].msg.content[0].text, 'Later explicit key equal to row 4 synthetic key')
    assert.notEqual(rt.coordDb.listInbox(synthTestWork.workId).find(r => r.seq === synthRowD.seq)?.readAt, null)
    assert.equal(rt.coordDb.listInbox(synthTestWork.workId).find(r => r.seq === synthRowE.seq)?.readAt, null)

    // 5. R18 P1: Key-deduping DSH appendNote must get strictly disjoint transport keys for unkeyed rows vs explicit keys
    //    (even when explicit key equals `coord-note:row:<workId>:<seq>`), and pre-upgrade v0.4.12 legacy synthetic logs
    //    without `coordSyntheticKey` must never collide with explicit keys.
    const r18Work = rt.coordDb.createWork({
      workId: 'task-r18-disjoint',
      botId: 'botA',
      kind: 'task',
      status: 'running',
      sessionId: 'sess-r18-disjoint',
    }).work
    const r18Session = 'sess-r18-disjoint'
    const unkeyedR18 = rt.coordDb.receiveMessage({
      workId: r18Work.workId,
      kind: 'note',
      bodyPreview: 'Unkeyed row 1',
      payload: { renderedText: 'Unkeyed row 1' },
      wake: false,
    }).message
    assert.equal(unkeyedR18.seq, 1)
    const collidingRowKey = `coord-note:row:${encodeURIComponent(r18Work.workId)}:1`
    const explicitRowColliding = rt.coordDb.receiveMessage({
      workId: r18Work.workId,
      kind: 'note',
      dedupKey: collidingRowKey,
      dshIdempotencyKey: collidingRowKey,
      bodyPreview: 'Explicit key matching synthetic transport format',
      payload: { renderedText: 'Explicit key matching synthetic transport format' },
      wake: false,
    }).message
    const dedupingAgent = makeFakeAgent(r18Session, { zeroWakeNote: true })
    const seenTransportKeys = new Set()
    const origDedupAppend = dedupingAgent.appendNote
    dedupingAgent.appendNote = (msg, opts) => {
      if (opts?.idempotencyKey && seenTransportKeys.has(opts.idempotencyKey)) {
        return { alreadyDelivered: true }
      }
      if (opts?.idempotencyKey) seenTransportKeys.add(opts.idempotencyKey)
      return origDedupAppend(msg, opts)
    }
    agentsMap.set(r18Session, dedupingAgent)
    flushOk = true
    assert.equal(await rt.drainPendingNotes(r18Session), 2, 'deduping appendNote must deliver both unkeyed row and explicit colliding-format key without alreadyDelivered collision')
    assert.equal(seenTransportKeys.size, 2)
    assert.equal(rt.coordDb.listInbox(r18Work.workId, { unreadOnly: true }).length, 2, 'neither row may be falsely acked as alreadyDelivered')
    rt.coordDb.ackInboxSeq(r18Work.workId, unkeyedR18.seq)
    rt.coordDb.ackInboxSeq(r18Work.workId, explicitRowColliding.seq)

    // 5b. Pre-upgrade v0.4.12 persisted log: unflagged `coord-note:<workId>:<seq>` on row 3 must ack ONLY row 3 and replay row 4.
    const legacyUnkeyed = rt.coordDb.receiveMessage({
      workId: r18Work.workId,
      kind: 'note',
      bodyPreview: 'Legacy unkeyed row 3',
      payload: { renderedText: 'Legacy unkeyed row 3' },
      wake: false,
    }).message
    assert.equal(legacyUnkeyed.seq, 3)
    const legacyKeyStr = `coord-note:${r18Work.workId}:3`
    const postUpgradeKeyed = rt.coordDb.receiveMessage({
      workId: r18Work.workId,
      kind: 'note',
      dedupKey: legacyKeyStr,
      dshIdempotencyKey: legacyKeyStr,
      bodyPreview: 'Post-upgrade explicit key matching legacy row 3 synthetic string',
      payload: { renderedText: 'Post-upgrade explicit key matching legacy row 3 synthetic string' },
      wake: false,
    }).message
    const legacyEvent = {
      type: 'user/message',
      data: {
        source: {
          kind: SOURCE_KIND,
          form: 'relay',
          role: 'note',
          silent: true,
          coordWorkId: r18Work.workId,
          coordNoteSeq: legacyUnkeyed.seq,
          idempotencyKey: legacyKeyStr,
        },
      },
    }
    const upgradeAgent = makeFakeAgent(r18Session, { zeroWakeNote: true })
    const origUpgradeSnap = upgradeAgent.session.snapshotEvents
    upgradeAgent.session.snapshotEvents = () => [...origUpgradeSnap(), legacyEvent]
    persistedDiskEvents.set(r18Session, [legacyEvent])
    agentsMap.set(r18Session, upgradeAgent)
    flushOk = false
    assert.equal(await rt.drainPendingNotes(r18Session), 1, 'v0.4.12 legacy synthetic log for row 3 must replay explicit keyed row 4')
    assert.equal(upgradeAgent.notes[0].msg.content[0].text, 'Post-upgrade explicit key matching legacy row 3 synthetic string')
    assert.notEqual(rt.coordDb.listInbox(r18Work.workId).find(r => r.seq === legacyUnkeyed.seq)?.readAt, null)
    assert.equal(rt.coordDb.listInbox(r18Work.workId).find(r => r.seq === postUpgradeKeyed.seq)?.readAt, null, 'v0.4.12 legacy synthetic log for row 3 must never ack explicit keyed row 4')

    // 5c. R19 P1 Variant 1 & 2: Pre-upgrade v0.4.12 verbatim explicit keys preserved in DSH dedup
    //     registry can collide with post-upgrade `coord-note:row:...` or `coord-note:key:...`
    //     transport keys. Neither drainPendingNotes nor direct dispatchNote may falsely ack SQLite
    //     or poison appendedNativeNotes when no matching user/message commit exists; agent/pre-step
    //     must still deliver those notes on the next waking turn.
    const r19Session = 'sess-r19-upgrade-collision'
    const r19Work = rt.coordDb.createWork({
      workId: 'task-r19-upgrade',
      botId: 'botA',
      kind: 'task',
      status: 'running',
      sessionId: r19Session,
    }).work
    const r19Unkeyed = rt.coordDb.receiveMessage({
      workId: r19Work.workId,
      kind: 'note',
      bodyPreview: 'Post-upgrade unkeyed row 1 colliding with v0.4.12 row key',
      payload: { renderedText: 'Post-upgrade unkeyed row 1 colliding with v0.4.12 row key' },
      wake: false,
    }).message
    assert.equal(r19Unkeyed.seq, 1)
    const r19KeyedReplay = rt.coordDb.receiveMessage({
      workId: r19Work.workId,
      kind: 'note',
      dedupKey: 'coord-note:r19-replay',
      dshIdempotencyKey: 'coord-note:r19-replay',
      bodyPreview: 'Post-upgrade keyed replay colliding with v0.4.12 escaped key',
      payload: { renderedText: 'Post-upgrade keyed replay colliding with v0.4.12 escaped key' },
      wake: false,
    }).message
    const preUpgradeRowKey = `coord-note:row:${encodeURIComponent(r19Work.workId)}:1`
    const preUpgradeEscapedReplayKey = 'coord-note:key:coord-note:r19-replay'
    const preUpgradeEscapedDirectKey = 'coord-note:key:coord-note:r19-direct'
    const preservedLegacyDedupKeys = new Set([
      preUpgradeRowKey,
      preUpgradeEscapedReplayKey,
      preUpgradeEscapedDirectKey,
    ])
    const legacyCollisionEvents = [
      { type: 'user/message', data: { source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, coordWorkId: 'legacy-old', coordNoteSeq: 1, idempotencyKey: preUpgradeRowKey } } },
      { type: 'user/message', data: { source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, coordWorkId: 'legacy-old', coordNoteSeq: 2, idempotencyKey: preUpgradeEscapedReplayKey } } },
      { type: 'user/message', data: { source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, coordWorkId: 'legacy-old', coordNoteSeq: 3, idempotencyKey: preUpgradeEscapedDirectKey } } },
    ]
    const r19Agent = makeFakeAgent(r19Session, { zeroWakeNote: true })
    const origR19Snap = r19Agent.session.snapshotEvents
    r19Agent.session.snapshotEvents = () => [...origR19Snap(), ...legacyCollisionEvents]
    const origR19Append = r19Agent.appendNote
    r19Agent.appendNote = (msg, opts) => {
      if (opts?.idempotencyKey && preservedLegacyDedupKeys.has(opts.idempotencyKey)) {
        return { alreadyDelivered: true }
      }
      if (opts?.idempotencyKey) preservedLegacyDedupKeys.add(opts.idempotencyKey)
      return origR19Append(msg, opts)
    }
    persistedDiskEvents.set(r19Session, [...legacyCollisionEvents])
    agentsMap.set(r19Session, r19Agent)
    flushOk = true

    assert.equal(await rt.drainPendingNotes(r19Session), 0, 'colliding pre-upgrade dedup keys drop appendNote calls')
    assert.equal(
      rt.coordDb.listInbox(r19Work.workId).find(r => r.seq === r19Unkeyed.seq)?.readAt,
      null,
      'Variant 1 (coord-note:row:...) collision during drainPendingNotes must NEVER ack SQLite row even when flush succeeds',
    )
    assert.equal(
      rt.coordDb.listInbox(r19Work.workId).find(r => r.seq === r19KeyedReplay.seq)?.readAt,
      null,
      'Variant 2 (coord-note:key:...) collision during drainPendingNotes must NEVER ack SQLite row even when flush succeeds',
    )

    const r19DirectRes = await rt.dispatchNote(r19Work.workId, 'Post-upgrade direct dispatch colliding with v0.4.12 escaped key', {
      workId: r19Work.workId,
      sessionId: r19Session,
      dedupKey: 'coord-note:r19-direct',
      idempotencyKey: 'coord-note:r19-direct',
    })
    assert.equal(r19DirectRes.queuedInDb, true)
    assert.equal(r19DirectRes.delivered, false, 'direct dispatchNote collision without commit evidence must report delivered: false')
    const r19DirectRow = rt.coordDb.listInbox(r19Work.workId).find(r => r.dshIdempotencyKey === 'coord-note:r19-direct')
    assert.ok(r19DirectRow && r19DirectRow.readAt === null, 'Variant 2 (coord-note:key:...) collision during direct dispatchNote must NEVER ack SQLite row')

    // Because appendedNativeNotes was NOT poisoned on false-positive alreadyDelivered, the next waking
    // turn's agent/pre-step MUST prepend all 3 colliding notes so none are silently lost.
    const r19PreStep = await ctx.runHook('agent/pre-step', {
      agent: r19Agent,
      step: 1,
      messages: [{ source: { kind: 'user' } }],
    }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' } }] }))
    const r19DeliveredTexts = r19PreStep.messages.map(m => m.content?.[0]?.text).filter(Boolean)
    assert.ok(r19DeliveredTexts.includes('Post-upgrade unkeyed row 1 colliding with v0.4.12 row key'), 'agent/pre-step must recover colliding unkeyed row')
    assert.ok(r19DeliveredTexts.includes('Post-upgrade keyed replay colliding with v0.4.12 escaped key'), 'agent/pre-step must recover colliding keyed replay row')
    assert.ok(r19DeliveredTexts.includes('Post-upgrade direct dispatch colliding with v0.4.12 escaped key'), 'agent/pre-step must recover colliding direct dispatch row')

    // Positive control: once THIS note's matching user/message IS committed + flushed, alreadyDelivered DOES ack it.
    const realCommitForDirect = {
      type: 'user/message',
      data: {
        source: {
          kind: SOURCE_KIND,
          form: 'relay',
          role: 'note',
          silent: true,
          coordWorkId: r19Work.workId,
          coordNoteSeq: r19DirectRow.seq,
          idempotencyKey: 'coord-note:r19-direct',
        },
      },
    }
    legacyCollisionEvents.push(realCommitForDirect)
    persistedDiskEvents.set(r19Session, [...legacyCollisionEvents])
    await rt.drainPendingNotes(r19Session)
    assert.notEqual(
      rt.coordDb.listInbox(r19Work.workId).find(r => r.seq === r19DirectRow.seq)?.readAt,
      null,
      'once matching commit evidence exists and flush succeeds, row must be acked',
    )
    assert.equal(
      rt.coordDb.listInbox(r19Work.workId).find(r => r.seq === r19Unkeyed.seq)?.readAt,
      null,
      'unrelated colliding rows without commit evidence must still remain unread',
    )

    // 5d. Devin Review 🟡: Pre-upgrade v0.4.12 explicit plugin request ID matching its own original
    //     row coordinates (`coord-note:<workId>:<seq>`) without `coordExplicitKey` must be preserved
    //     via the original SQLite row so post-upgrade retries routed to `fg:<botId>` on the same
    //     session deduplicate instead of delivering twice (both native dispatchNote and agent/pre-step).
    const devinSession = fgSession
    const legacyExplicitWork = rt.coordDb.createWork({
      workId: 'task-devin-legacy-42',
      botId: 'botA',
      kind: 'task',
      status: 'running',
      sessionId: devinSession,
    }).work
    const legacyExplicitKey = `coord-note:${legacyExplicitWork.workId}:1`
    const legacyExplicitRow = rt.coordDb.receiveMessage({
      workId: legacyExplicitWork.workId,
      kind: 'note',
      dedupKey: legacyExplicitKey,
      dshIdempotencyKey: legacyExplicitKey,
      bodyPreview: 'Legacy plugin note with self-referential explicit request ID',
      payload: { renderedText: 'Legacy plugin note with self-referential explicit request ID' },
      wake: false,
    }).message
    assert.equal(legacyExplicitRow.seq, 1)
    rt.coordDb.ackInboxSeq(legacyExplicitWork.workId, legacyExplicitRow.seq)
    rt.coordDb.settleWork({ workId: legacyExplicitWork.workId, outcome: 'done', force: true, summary: 'done' })

    const legacyExplicitCommit = {
      type: 'user/message',
      data: {
        source: {
          kind: SOURCE_KIND,
          form: 'relay',
          role: 'note',
          silent: true,
          coordWorkId: legacyExplicitWork.workId,
          coordNoteSeq: legacyExplicitRow.seq,
          idempotencyKey: legacyExplicitKey,
        },
      },
    }
    const devinFgAgent = makeFakeAgent(devinSession, { zeroWakeNote: true })
    const origDevinSnap = devinFgAgent.session.snapshotEvents
    devinFgAgent.session.snapshotEvents = () => [...origDevinSnap(), legacyExplicitCommit]
    persistedDiskEvents.set(devinSession, [legacyExplicitCommit])
    agentsMap.set(devinSession, devinFgAgent)
    flushOk = true

    // Post-upgrade retry now lands on fg:botA (same session) with the same explicit request ID,
    // alongside an unrelated unread foreground note to prove agent/pre-step actively scans fgWork.
    const fgRetryRow = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: legacyExplicitKey,
      dshIdempotencyKey: legacyExplicitKey,
      bodyPreview: 'Retry of legacy plugin note on foreground work',
      payload: { renderedText: 'Retry of legacy plugin note on foreground work' },
      wake: false,
    }).message
    const fgControlRow = rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'devin-control-fresh-fg-note',
      dshIdempotencyKey: 'devin-control-fresh-fg-note',
      bodyPreview: 'Fresh unrelated foreground note',
      payload: { renderedText: 'Fresh unrelated foreground note' },
      wake: false,
    }).message
    const devinPreStep = await ctx.runHook('agent/pre-step', {
      agent: devinFgAgent,
      step: 1,
      messages: [{ source: { kind: 'user' } }],
    }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' } }] }))
    const devinTexts = devinPreStep.messages.map(m => m.content?.[0]?.text).filter(Boolean)
    assert.equal(
      devinTexts.includes('Fresh unrelated foreground note'),
      true,
      'control: agent/pre-step must actively prepend unrelated unread foreground notes',
    )
    assert.equal(
      devinTexts.includes('Retry of legacy plugin note on foreground work'),
      false,
      'agent/pre-step must deduplicate retry matching legacy explicit key stored on original SQLite row',
    )
    assert.notEqual(
      rt.coordDb.listInbox(fgWork.workId).find(r => r.seq === fgRetryRow.seq)?.readAt,
      null,
      'confirmed legacy explicit commit + flush must ack the duplicate foreground retry row',
    )
    assert.equal(
      rt.coordDb.listInbox(fgWork.workId).find(r => r.seq === fgControlRow.seq)?.readAt,
      null,
      'unrelated prepended control note must stay unread until committed',
    )
    assert.equal(devinFgAgent.notes.length, 0)
    rt.coordDb.ackInboxSeq(fgWork.workId, fgControlRow.seq)

    // 5e. R20 P2: Batch replay of 100 pending notes against 500 legacy self-referential events
    //     must scan snapshots once and bound original-row SQLite lookups to O(|matching needed keys|)
    //     instead of O(candidates * events) synchronous queries.
    const r20Session = 'sess-r20-batch-index'
    const r20Work = rt.coordDb.createWork({
      workId: 'task-r20-batch',
      botId: 'botA',
      kind: 'task',
      status: 'running',
      sessionId: r20Session,
    }).work
    for (let i = 1; i <= 100; i += 1) {
      rt.coordDb.receiveMessage({
        workId: r20Work.workId,
        kind: 'note',
        bodyPreview: `R20 pending note ${i}`,
        payload: { renderedText: `R20 pending note ${i}` },
        wake: false,
      })
    }
    const r20LegacyEvents = Array.from({ length: 500 }, (_, idx) => ({
      type: 'user/message',
      data: {
        source: {
          kind: SOURCE_KIND,
          form: 'relay',
          role: 'note',
          silent: true,
          coordWorkId: 'legacy-noise',
          coordNoteSeq: idx + 1,
          idempotencyKey: `coord-note:legacy-noise:${idx + 1}`,
        },
      },
    }))
    const r20Agent = makeFakeAgent(r20Session, { zeroWakeNote: true })
    const origR20Snap = r20Agent.session.snapshotEvents
    r20Agent.session.snapshotEvents = () => [...origR20Snap(), ...r20LegacyEvents]
    r20Agent.appendNote = () => ({ alreadyDelivered: true })
    persistedDiskEvents.set(r20Session, r20LegacyEvents)
    agentsMap.set(r20Session, r20Agent)
    flushOk = true

    let legacyRowLookups = 0
    const origListInbox = rt.coordDb.listInbox
    rt.coordDb.listInbox = (wid, opts) => {
      if (wid === 'legacy-noise') legacyRowLookups += 1
      return origListInbox(wid, opts)
    }
    try {
      await rt.drainPendingNotes(r20Session)
    } finally {
      rt.coordDb.listInbox = origListInbox
    }
    assert.equal(legacyRowLookups, 0, 'unrelated legacy self-referential events must incur 0 SQLite original-row lookups during batch replay')
    assert.equal(rt.coordDb.listInbox(r20Work.workId, { unreadOnly: true }).length, 100, 'none of the 100 colliding rows may be falsely acked')

    // Also verify when 2 pending notes actually carry explicit keys matching legacy self-referential events,
    // each distinct coordinate is queried at most once across both live and persisted scans (cache reuse).
    rt.coordDb.receiveMessage({
      workId: r20Work.workId,
      kind: 'note',
      dedupKey: 'coord-note:legacy-noise:1',
      dshIdempotencyKey: 'coord-note:legacy-noise:1',
      bodyPreview: 'Matches legacy-noise:1',
      payload: { renderedText: 'Matches legacy-noise:1' },
      wake: false,
    })
    rt.coordDb.receiveMessage({
      workId: r20Work.workId,
      kind: 'note',
      dedupKey: 'coord-note:legacy-noise:2',
      dshIdempotencyKey: 'coord-note:legacy-noise:2',
      bodyPreview: 'Matches legacy-noise:2',
      payload: { renderedText: 'Matches legacy-noise:2' },
      wake: false,
    })
    legacyRowLookups = 0
    rt.coordDb.listInbox = (wid, opts) => {
      if (wid === 'legacy-noise') legacyRowLookups += 1
      return origListInbox(wid, opts)
    }
    try {
      await rt.drainPendingNotes(r20Session)
    } finally {
      rt.coordDb.listInbox = origListInbox
    }
    // At most 2 lookups in collectAlreadyPresentNoteIdentities + at most 2 shared across live+persisted in ackCommittedNotesAfterPersist = <= 4 total.
    assert.ok(legacyRowLookups <= 4, `expected <= 4 memoized SQLite lookups across 102 notes x 500 legacy events, got ${legacyRowLookups}`)

    // 5f. R21 P2 #1: A transient SQLite read error during the live scan must NOT be cached as null
    //     in legacyKeyCache, so the subsequent persisted scan still confirms and acks the row.
    const r21Session = 'sess-r21-transient-read'
    const r21OrigWork = rt.coordDb.createWork({
      workId: 'task-r21-orig',
      botId: 'botA',
      kind: 'task',
      status: 'running',
      sessionId: r21Session,
    }).work
    const r21Key = `coord-note:${r21OrigWork.workId}:1`
    const r21OrigRow = rt.coordDb.receiveMessage({
      workId: r21OrigWork.workId,
      kind: 'note',
      dedupKey: r21Key,
      dshIdempotencyKey: r21Key,
      bodyPreview: 'Original legacy explicit row',
      payload: { renderedText: 'Original legacy explicit row' },
      wake: false,
    }).message
    rt.coordDb.ackInboxSeq(r21OrigWork.workId, r21OrigRow.seq)
    rt.coordDb.settleWork({ workId: r21OrigWork.workId, outcome: 'done', force: true, summary: 'done' })
    const r21RetryWork = rt.coordDb.createWork({
      workId: 'task-r21-retry',
      botId: 'botA',
      kind: 'task',
      status: 'running',
      sessionId: r21Session,
    }).work
    const r21RetryRow = rt.coordDb.receiveMessage({
      workId: r21RetryWork.workId,
      kind: 'note',
      dedupKey: r21Key,
      dshIdempotencyKey: r21Key,
      bodyPreview: 'Retry row awaiting confirmation',
      payload: { renderedText: 'Retry row awaiting confirmation' },
      wake: false,
    }).message
    const r21LegacyCommit = {
      type: 'user/message',
      data: {
        source: {
          kind: SOURCE_KIND,
          form: 'relay',
          role: 'note',
          silent: true,
          coordWorkId: r21OrigWork.workId,
          coordNoteSeq: r21OrigRow.seq,
          idempotencyKey: r21Key,
        },
      },
    }
    const r21Agent = makeFakeAgent(r21Session, { zeroWakeNote: true })
    const origR21Snap = r21Agent.session.snapshotEvents
    r21Agent.session.snapshotEvents = () => [...origR21Snap(), r21LegacyCommit]
    r21Agent.appendNote = () => ({ alreadyDelivered: true })
    persistedDiskEvents.set(r21Session, [r21LegacyCommit])
    agentsMap.set(r21Session, r21Agent)
    flushOk = true

    // Fail the first 2 original-row reads (collectAlreadyPresentNoteIdentities + liveIndex),
    // then allow the persistedIndex read to succeed.
    let r21OrigAttempts = 0
    rt.coordDb.listInbox = (wid, opts) => {
      if (wid === r21OrigWork.workId) {
        r21OrigAttempts += 1
        if (r21OrigAttempts <= 2) throw new Error('SQLITE_BUSY transient')
      }
      return origListInbox(wid, opts)
    }
    try {
      await rt.drainPendingNotes(r21Session)
    } finally {
      rt.coordDb.listInbox = origListInbox
    }
    assert.ok(r21OrigAttempts >= 3, `transient error must not be cached across live->persisted scans (attempts=${r21OrigAttempts})`)
    assert.notEqual(
      rt.coordDb.listInbox(r21RetryWork.workId).find(r => r.seq === r21RetryRow.seq)?.readAt,
      null,
      'persisted scan must still ack the row after transient live-scan SQLite read failure recovers',
    )

    // 5g. R21 P2 #2: retireCommittedNoteCopiesAfterFlush with hasDirectNote=true must ack the
    //     direct row exactly once (not twice) and still ack it if sibling copy lookup throws.
    const r21DirectRow = rt.coordDb.receiveMessage({
      workId: r21RetryWork.workId,
      kind: 'note',
      dedupKey: 'r21-direct-once',
      dshIdempotencyKey: 'r21-direct-once',
      bodyPreview: 'Direct row acked once',
      payload: { renderedText: 'Direct row acked once' },
      wake: false,
    }).message
    let ackCountForDirect = 0
    const origAckSeq = rt.coordDb.ackInboxSeq
    const origFindByKey = rt.coordDb.findUnreadNotesByKey
    rt.coordDb.ackInboxSeq = (wid, seq, opts) => {
      if (wid === r21RetryWork.workId && seq === r21DirectRow.seq) ackCountForDirect += 1
      return origAckSeq(wid, seq, opts)
    }
    try {
      rt.notifyTurnLifecycle({
        type: 'turn/user-message',
        sessionId: r21Session,
        turn: 1,
        source: {
          kind: SOURCE_KIND,
          form: 'relay',
          role: 'note',
          silent: true,
          coordWorkId: r21RetryWork.workId,
          coordNoteSeq: r21DirectRow.seq,
          idempotencyKey: 'r21-direct-once',
        },
      })
      await new Promise(resolve => setTimeout(resolve, 25))
      assert.equal(ackCountForDirect, 1, 'direct row must be acked exactly once, never duplicated by sibling copy query')

      const r21DirectOnErr = rt.coordDb.receiveMessage({
        workId: r21RetryWork.workId,
        kind: 'note',
        dedupKey: 'r21-direct-copy-err',
        dshIdempotencyKey: 'r21-direct-copy-err',
        bodyPreview: 'Direct row survives sibling copy lookup failure',
        payload: { renderedText: 'Direct row survives sibling copy lookup failure' },
        wake: false,
      }).message
      let preFlushCalls = 0
      rt.coordDb.findUnreadNotesByKey = (q) => {
        preFlushCalls += 1
        // Allow initial pre-flush check, fail post-flush sibling lookup.
        if (preFlushCalls > 2) throw new Error('post-flush copy lookup failed')
        return origFindByKey(q)
      }
      rt.notifyTurnLifecycle({
        type: 'turn/user-message',
        sessionId: r21Session,
        turn: 2,
        source: {
          kind: SOURCE_KIND,
          form: 'relay',
          role: 'note',
          silent: true,
          coordWorkId: r21RetryWork.workId,
          coordNoteSeq: r21DirectOnErr.seq,
          idempotencyKey: 'r21-direct-copy-err',
        },
      })
      await new Promise(resolve => setTimeout(resolve, 25))
      assert.notEqual(
        rt.coordDb.listInbox(r21RetryWork.workId).find(r => r.seq === r21DirectOnErr.seq)?.readAt,
        null,
        'direct row must still be acked even when post-flush sibling copy lookup throws',
      )
    } finally {
      rt.coordDb.ackInboxSeq = origAckSeq
      rt.coordDb.findUnreadNotesByKey = origFindByKey
    }
    ctx.dispose()
  })

  it('D1 unreachable terminal sess-gone work archives consistently across workId, logicalAddress, raw sessionId, and fg addressing', async () => {
    const home = makeHome()
    const fgSession = 'sess-fg-gone-check'
    const fgAgent = makeFakeAgent(fgSession, { zeroWakeNote: true })
    const agentsMap = new Map([[fgSession, fgAgent]])
    const ctx = makeFakeCtx({ capabilities: { zeroWakeNote: true }, agentsMap })
    const rt = {
      ctx,
      home,
      state: { bots: { botA: { id: 'botA', name: 'Alpha', sessionId: fgSession, tasks: [] } }, rooms: {}, exchanges: [] },
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      roomOf: () => undefined,
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async () => {
        resolveAgentCalls += 1
        return undefined
      },
      withSessionLease: async (_sid, fn) => {
        leaseCalls += 1
        return fn()
      },
      ledger: { importer() {}, records: () => [], append() {}, written: async () => {}, drop() {} },
    }
    let resolveAgentCalls = 0
    let leaseCalls = 0
    installCoordDb(rt)
    installAdapter(rt)

    const { work: goneWork } = rt.coordDb.createWork({
      workId: 'task-sess-gone',
      botId: 'botA',
      kind: 'task',
      logicalAddress: 'task:sess-gone',
      status: 'done',
      sessionId: 'sess-gone',
    })

    const cases = [
      ['logicalAddress', goneWork.logicalAddress, { sessionId: 'sess-gone', dedupKey: 'gone-addr', idempotencyKey: 'gone-addr' }],
      ['workId', goneWork.workId, { workId: goneWork.workId, sessionId: 'sess-gone', dedupKey: 'gone-wid', idempotencyKey: 'gone-wid' }],
      ['rawSessionWithOpt', 'sess-gone', { sessionId: 'sess-gone', dedupKey: 'gone-raw-1', idempotencyKey: 'gone-raw-1' }],
      ['rawSessionOnly', 'sess-gone', { dedupKey: 'gone-raw-2', idempotencyKey: 'gone-raw-2' }],
      ['fgBeforeCreate', 'fg:botA', { sessionId: 'sess-gone', dedupKey: 'gone-fg-1', idempotencyKey: 'gone-fg-1' }],
    ]
    for (const [label, target, opts] of cases) {
      const res = await rt.dispatchNote(target, `Late note ${label}`, opts)
      assert.equal(res.delivered, false, `${label}: delivered`)
      assert.equal(res.queuedInDb, false, `${label}: queuedInDb must be false when archived`)
    }
    assert.equal(rt.coordDb.getForegroundWork('botA'), undefined, 'unreachable sess-gone must not lazily create fgWork')

    const { work: fgWork } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: fgSession })
    const fgAfter = await rt.dispatchNote('foreground:botA', 'Late note fgAfter', {
      workId: fgWork.workId,
      sessionId: 'sess-gone',
      dedupKey: 'gone-fg-2',
      idempotencyKey: 'gone-fg-2',
    })
    assert.equal(fgAfter.delivered, false)
    assert.equal(fgAfter.queuedInDb, false)
    assert.equal(rt.coordDb.listInbox(fgWork.workId, { unreadOnly: true, targetSessionId: 'sess-gone' }).length, 0)
    const archivedRows = rt.coordDb.listInbox(goneWork.workId).filter(r => r.kind === 'note')
    assert.equal(archivedRows.length, cases.length + 1)
    assert.ok(archivedRows.every(r => r.archived === true))
    assert.equal(leaseCalls, 0, 'archived non-scoped notes must short-circuit before withSessionLease')
    assert.equal(resolveAgentCalls, 0, 'archived non-scoped notes must short-circuit before cold resolveAgent')

    // Deduplicated already-read note on a cold active work must ALSO short-circuit before withSessionLease/resolveAgent.
    const { work: coldActiveWork } = rt.coordDb.createWork({
      workId: 'task-cold-read-dedup',
      botId: 'botA',
      kind: 'task',
      status: 'running',
      sessionId: 'sess-cold-read-dedup',
    })
    const alreadyReadRow = rt.coordDb.receiveMessage({
      workId: coldActiveWork.workId,
      kind: 'note',
      dedupKey: 'cold-already-read-key',
      bodyPreview: 'Already consumed note',
      payload: { renderedText: 'Already consumed note' },
      wake: false,
    }).message
    rt.coordDb.ackInboxSeq(coldActiveWork.workId, alreadyReadRow.seq)
    const dedupReadRes = await rt.dispatchNote(coldActiveWork.workId, 'Retry already read note', {
      workId: coldActiveWork.workId,
      sessionId: 'sess-cold-read-dedup',
      dedupKey: 'cold-already-read-key',
      idempotencyKey: 'cold-already-read-key',
    })
    assert.equal(dedupReadRes.delivered, false)
    assert.equal(dedupReadRes.queuedInDb, true)
    assert.equal(leaseCalls, 0, 'receiveMessage dedup hit on already-read note must short-circuit before withSessionLease')
    assert.equal(resolveAgentCalls, 0, 'receiveMessage dedup hit on already-read note must short-circuit before cold resolveAgent')

    // End-to-end check for recordDirectDeliveryAttempt: waking batch key must never overwrite NULL dsh_idempotency_key
    // on unread unscoped notes, so drainPendingNotes delivers both distinct notes and committing A never acks B.
    const batchSession = 'sess-begin-batch-isolation'
    const batchAgent = makeFakeAgent(batchSession, { zeroWakeNote: true })
    agentsMap.set(batchSession, batchAgent)
    const { work: batchWork } = rt.coordDb.createWork({
      workId: 'task-begin-batch-isolation',
      botId: 'botA',
      kind: 'task',
      status: 'running',
      sessionId: batchSession,
    })
    const batchNoteA = rt.coordDb.receiveMessage({
      workId: batchWork.workId,
      kind: 'note',
      dedupKey: 'batch-note-a',
      bodyPreview: 'Unscoped note A',
      payload: { renderedText: 'Unscoped note A' },
      wake: false,
    }).message
    const batchNoteB = rt.coordDb.receiveMessage({
      workId: batchWork.workId,
      kind: 'note',
      dedupKey: 'batch-note-b',
      bodyPreview: 'Unscoped note B',
      payload: { renderedText: 'Unscoped note B' },
      wake: false,
    }).message
    const batchWake = rt.coordDb.receiveMessage({
      workId: batchWork.workId,
      kind: 'request',
      dedupKey: 'batch-wake-req',
      bodyPreview: 'Wake request',
      wake: true,
    }).message
    rt.coordDb.recordDirectDeliveryAttempt({
      workId: batchWork.workId,
      idempotencyKey: 'shared-wake-batch-key',
      sessionId: batchSession,
      throughSeq: batchWake.seq,
    })
    assert.equal(await rt.drainPendingNotes(batchSession), 2, 'both distinct unscoped notes must replay without folding onto waking batch key')
    assert.equal(batchAgent.notes.length, 2)
    assert.notEqual(batchAgent.notes[0].msg.source.idempotencyKey, batchAgent.notes[1].msg.source.idempotencyKey)
    assert.notEqual(batchAgent.notes[0].msg.source.idempotencyKey, 'shared-wake-batch-key')
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: batchSession,
      turn: 1,
      source: batchAgent.notes[0].msg.source,
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.notEqual(rt.coordDb.listInbox(batchWork.workId).find(r => r.seq === batchNoteA.seq)?.readAt, null)
    assert.equal(rt.coordDb.listInbox(batchWork.workId).find(r => r.seq === batchNoteB.seq)?.readAt, null, 'committing note A must never ack distinct note B')
    ctx.dispose()
  })

  it('D3 native session/before-prompt gate supports handled, redirect, and reject, while 0.2.2-rc.5 never wraps sessionController.prompt', async () => {
    const home = makeHome()
    let admittedCalled = false
    const ctxNative = makeFakeCtx({
      capabilities: { beforePrompt: true },
      admitPromptContent: async content => {
        admittedCalled = true
        return [...content, { type: 'admitted' }]
      },
    })
    const rtNative = { ctx: ctxNative, home, readOnly: () => undefined, warn: () => {} }
    installCoordDb(rtNative)
    installAdapter(rtNative)

    rtNative.registerPromptGate(async ({ sessionId, admitContent }) => {
      if (sessionId === 'sess-handled') {
        const blocks = await admitContent()
        assert.equal(blocks.at(-1).type, 'admitted')
        return { kind: 'handled' }
      }
      if (sessionId === 'sess-redirect-ok') return { kind: 'redirect', sessionId: 'sess-allowed', mode: 'followup' }
      if (sessionId === 'sess-reject') return { kind: 'reject', code: 'bot/stale', message: 'rejected' }
      return { kind: 'pass' }
    })

    const r1 = await ctxNative.runHook('session/before-prompt', {
      request: { sessionId: 'sess-handled', content: [{ type: 'text', text: 'hi' }] },
      admitContent: async () => {
        admittedCalled = true
        return [{ type: 'text', text: 'hi' }, { type: 'admitted' }]
      },
    }, async () => ({ kind: 'pass' }))
    assert.deepEqual(r1, { kind: 'handled' })
    assert.equal(admittedCalled, true)

    const r2 = await ctxNative.runHook('session/before-prompt', {
      request: { sessionId: 'sess-redirect-ok', content: [] },
    }, async () => ({ kind: 'pass' }))
    assert.deepEqual(r2, { kind: 'redirect', sessionId: 'sess-allowed', mode: 'followup' })

    const r3 = await ctxNative.runHook('session/before-prompt', {
      request: { sessionId: 'sess-reject', content: [] },
    }, async () => ({ kind: 'pass' }))
    assert.equal(r3.kind, 'reject')
    ctxNative.dispose()

    // Official 0.2.2-rc.5 (beforePrompt: false): never monkey-patches sessionController.prompt.
    const ctxFallback = makeFakeCtx({ capabilities: { beforePrompt: false } })
    const originalPrompt = ctxFallback.sessionController.prompt
    const rtFallback = { ctx: ctxFallback, home, readOnly: () => undefined, warn: () => {} }
    installCoordDb(rtFallback)
    installAdapter(rtFallback)
    assert.equal(ctxFallback.sessionController.prompt, originalPrompt)
    ctxFallback.dispose()
  })

  it('D4 fallback yieldToolTurn concludes turn and breaks step > 1 cleanly with enter []', async () => {
    const home = makeHome()
    const agent = makeFakeAgent('sess-yield')
    const ctx = makeFakeCtx({ agentsMap: new Map([['sess-yield', agent]]) })
    const rt = { ctx, home, readOnly: () => undefined, warn: () => {} }
    installCoordDb(rt)
    installAdapter(rt)

    let concluded = false
    rt.yieldToolTurn({ sessionId: 'sess-yield', concludeTurn: () => { concluded = true } }, 'waiting_child')
    assert.equal(concluded, true)

    const step2 = await ctx.runHook('agent/pre-step', {
      agent,
      step: 2,
      messages: [],
    }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' } }] }))
    assert.deepEqual(step2, { kind: 'enter', messages: [] })
    ctx.dispose()
  })

  it('kickScheduler dispatches ready work, does not prematurely ack on turn/started, and settles parent on turn/ended', async () => {
    const home = makeHome()
    const fgAgent = makeFakeAgent('sess-fg')
    const taskAgent = makeFakeAgent('sess-task-1')
    const ctx = makeFakeCtx({
      agentsMap: new Map([
        ['sess-fg', fgAgent],
        ['sess-task-1', taskAgent],
      ]),
    })
    const rt = {
      ctx,
      home,
      readOnly: () => undefined,
      warn: () => {},
      resolveAgent: async id => ctx.get('agents').get(id),
      localAgentCapability: () => ({ isLocalAgent: false, supportsSteer: true, serialPerSession: false, exclusiveWorkspace: false }),
    }
    installCoordDb(rt)
    installAdapter(rt)

    const { work: parent } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-fg' })
    const { work: childWork } = rt.coordDb.createWork({
      botId: 'botB',
      kind: 'task',
      parentWorkId: parent.workId,
      sessionId: 'sess-task-1',
    })
    rt.coordDb.createCall({
      parentWorkId: parent.workId,
      childWorkId: childWork.workId,
      callerBotId: 'botA',
      calleeBotId: 'botB',
      returnAddress: parent.logicalAddress,
      initialMessage: { bodyPreview: 'Build report' },
      required: true,
    })

    const settledEvents = []
    rt.onWorkSettled(ev => settledEvents.push(ev))

    await rt.kickScheduler()
    assert.equal(taskAgent.followups.length, 1)
    const sentMsg = taskAgent.followups[0].msg
    assert.equal(sentMsg.source.coordWorkId, childWork.workId)
    assert.equal(taskAgent.followups[0].opts.idempotencyKey, sentMsg.source.idempotencyKey)

    // `turn/started` records activeTurn WITHOUT prematurely marking inbox rows read!
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-task-1', turn: 1 })
    assert.equal(rt.coordDb.getWork(childWork.workId).activeTurn, 1)
    assert.equal(rt.coordDb.listInbox(childWork.workId, { unreadOnly: true }).length, 1)

    // Only `turn/user-message` commits inbox read watermark.
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-task-1', turn: 1, source: sentMsg.source })
    assert.equal(rt.coordDb.listInbox(childWork.workId, { unreadOnly: true }).length, 0)

    // Turn completion settles child and wakes parent.
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-task-1', turn: 1, reasonKind: 'completed', text: 'Report ready' })
    await new Promise(resolve => setImmediate(resolve))
    await rt.kickScheduler()

    assert.equal(rt.coordDb.getWork(childWork.workId).status, 'done')
    assert.equal(settledEvents.length, 1)
    assert.equal(fgAgent.followups.length, 1)
    assert.match(fgAgent.followups[0].msg.content[0].text, /Report ready/)
    ctx.dispose()
  })

  it('coordination re-delivery dispatches a card receipt first as a single exact-seq turn without prematurely acking the mixed plain message', async () => {
    const home = makeHome()
    const fgAgent = makeFakeAgent('sess-fg')
    const ctx = makeFakeCtx({ agentsMap: new Map([['sess-fg', fgAgent]]) })
    const rt = {
      ctx,
      home,
      readOnly: () => undefined,
      warn: () => {},
      resolveAgent: async id => ctx.get('agents').get(id),
      localAgentCapability: () => ({ isLocalAgent: false, supportsSteer: true, serialPerSession: false, exclusiveWorkspace: false }),
    }
    installCoordDb(rt)
    installAdapter(rt)

    const { work: fg } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-fg' })
    // Two wakes on the same work: an ordinary note first (seq 1), then the secret card
    // receipt (seq 2). In the real DSH ReactLoopInbox, followup() claims only one
    // next-turn message per turn, so the receipt must go first in Turn 1 while seq 1
    // stays unread until Turn 2.
    rt.coordDb.addWait({ workId: fg.workId, kind: 'secret', targetId: 'plain:1', required: false })
    rt.coordDb.resolveWait({
      workId: fg.workId,
      kind: 'secret',
      targetId: 'plain:1',
      inboxMessage: {
        kind: 'answer',
        senderAddress: 'user',
        bodyPreview: 'Unrelated teammate note',
        payload: {
          text: 'Unrelated teammate note',
          renderedText: '[Note]\nUnrelated teammate note',
          role: 'secret',
        },
      },
      wake: false,
    })
    rt.coordDb.addWait({ workId: fg.workId, kind: 'secret', targetId: 'secret:req-1', required: false })
    const receiptRes = rt.coordDb.resolveWait({
      workId: fg.workId,
      kind: 'secret',
      targetId: 'secret:req-1',
      inboxMessage: {
        kind: 'answer',
        senderAddress: 'user',
        dedupKey: 'secret:req-1',
        bodyPreview: '[Secret card]\nThe user provided KEY in a private file',
        payload: {
          text: 'The user provided KEY in a private temporary file (0600): /tmp/key',
          renderedText: '[Secret card]\nThe user provided KEY in a private temporary file (0600): /tmp/key',
          role: 'secret',
          callId: 'dsbot-mcp-abc:ptc:1',
          rootCallId: 'dsbot-mcp-abc',
        },
      },
      wake: true,
    })
    const receiptSeq = receiptRes.message.seq

    await rt.kickScheduler()

    assert.equal(fgAgent.followups.length, 1, 'Turn 1 dispatches only the prioritized card receipt so DSH claims it immediately')
    const receiptEntry = fgAgent.followups[0]
    const receiptMsg = receiptEntry.msg
    assert.equal(receiptMsg.source.callId, 'dsbot-mcp-abc:ptc:1', 'the receipt keeps the sub-call id it answers')
    assert.equal(receiptMsg.source.rootCallId, 'dsbot-mcp-abc', 'the receipt keeps the outer run_code call id for bridge matching')
    assert.equal(receiptMsg.source.role, 'secret')
    assert.match(receiptMsg.content[0].text, /private temporary file/)
    assert.doesNotMatch(receiptMsg.content[0].text, /Unrelated teammate note/)
    assert.equal(receiptMsg.source.coordExactSeq, receiptSeq, 'partial delivery must carry coordExactSeq for its own row')
    assert.equal(receiptMsg.source.coordThroughSeq, undefined, 'partial delivery must not carry coordThroughSeq that would ack earlier unread rows')
    assert.equal(receiptMsg.source.idempotencyKey, receiptEntry.opts?.idempotencyKey)
    assert.equal(receiptMsg.source.idempotencyKey.includes('#'), false)

    // Committing Turn 1's receipt acknowledges ONLY the receipt row; seq 1 stays unread.
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-fg', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-fg', turn: 1, source: receiptMsg.source })
    const unreadAfterCommit = rt.coordDb.listInbox(fg.workId, { unreadOnly: true, includeNotes: false })
    assert.equal(unreadAfterCommit.length, 1, 'earlier plain message must remain unread after receipt commits')
    assert.match(unreadAfterCommit[0].bodyPreview, /Unrelated teammate note/)

    // Finishing Turn 1 requeues the work so Turn 2 delivers the remaining plain message.
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-fg', turn: 1, info: receiptMsg.source, hadUserMessage: true })
    await new Promise(resolve => setImmediate(resolve))
    await rt.kickScheduler()

    assert.equal(fgAgent.followups.length, 2, 'Turn 2 dispatches the remaining plain message once Turn 1 ends')
    const batchMsg = fgAgent.followups[1].msg
    assert.match(batchMsg.content[0].text, /Unrelated teammate note/)
    assert.doesNotMatch(batchMsg.content[0].text, /private temporary file/)
    assert.equal(batchMsg.source.callId, undefined, 'the unrelated batch must not carry the receipt call identity')

    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-fg', turn: 2 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-fg', turn: 2, source: batchMsg.source })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-fg', turn: 2, info: batchMsg.source, hadUserMessage: true })
    assert.equal(rt.coordDb.listInbox(fg.workId, { unreadOnly: true, includeNotes: false }).length, 0)
    assert.equal(rt.coordDb.getWork(fg.workId).status, 'idle')
    ctx.dispose()
  })

  it('coordination delivery keeps a delegated request carrying its coordination callId batched with the answer that follows it', async () => {
    const home = makeHome()
    const fgAgent = makeFakeAgent('sess-fg')
    const ctx = makeFakeCtx({ agentsMap: new Map([['sess-fg', fgAgent]]) })
    const rt = {
      ctx,
      home,
      readOnly: () => undefined,
      warn: () => {},
      resolveAgent: async id => ctx.get('agents').get(id),
      localAgentCapability: () => ({ isLocalAgent: false, supportsSteer: true, serialPerSession: false, exclusiveWorkspace: false }),
    }
    installCoordDb(rt)
    installAdapter(rt)

    const { work: fg } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-fg' })
    // A delegated request names its coordination call (`c_<workId>`) in
    // `payload.callId`, and the answer to its ask_back follows it. Neither is a
    // card receipt: the call id of a delegation is not a card tool call, so both
    // rows must reach the Bot together in one ordinary batch.
    rt.coordDb.addWait({ workId: fg.workId, kind: 'secret', targetId: 'plain:req', required: false })
    rt.coordDb.resolveWait({
      workId: fg.workId,
      kind: 'secret',
      targetId: 'plain:req',
      inboxMessage: {
        kind: 'request',
        senderAddress: 'user',
        bodyPreview: 'Investigate bug',
        payload: { role: 'request', text: 'Investigate bug', renderedText: '[Work]\nInvestigate bug', callId: 'c_w-delegated' },
      },
      wake: false,
    })
    rt.coordDb.addWait({ workId: fg.workId, kind: 'secret', targetId: 'plain:answer', required: false })
    rt.coordDb.resolveWait({
      workId: fg.workId,
      kind: 'secret',
      targetId: 'plain:answer',
      inboxMessage: {
        kind: 'answer',
        senderAddress: 'user',
        bodyPreview: 'Confirmed, proceed.',
        payload: { role: 'answer', text: 'Confirmed, proceed.', renderedText: '[Answer]\nConfirmed, proceed.' },
      },
      wake: true,
    })

    await rt.kickScheduler()

    assert.equal(fgAgent.followups.length, 1, 'the request and its answer are one ordinary batch')
    const msg = fgAgent.followups[0].msg
    assert.match(msg.content[0].text, /Investigate bug/)
    assert.match(msg.content[0].text, /Confirmed, proceed\./)
    assert.equal(msg.source.coordExactSeq, undefined, 'an ordinary batch is never an exact-seq partial delivery')
    assert.equal(Number.isInteger(msg.source.coordThroughSeq), true)
    ctx.dispose()
  })

  it('coordination re-delivery keeps plain-message images and files off the secret card receipt', async () => {
    const home = makeHome()
    const fgAgent = makeFakeAgent('sess-fg')
    const ctx = makeFakeCtx({ agentsMap: new Map([['sess-fg', fgAgent]]) })
    const rt = {
      ctx,
      home,
      readOnly: () => undefined,
      warn: () => {},
      resolveAgent: async id => ctx.get('agents').get(id),
      localAgentCapability: () => ({ isLocalAgent: false, supportsSteer: true, serialPerSession: false, exclusiveWorkspace: false }),
    }
    installCoordDb(rt)
    installAdapter(rt)

    const { work: fg } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-fg' })
    const imgAttachment = { id: 'img-plain-1', mimeType: 'image/png', bytes: 42 }
    const fileAttachment = { id: 'file-plain-1', name: 'notes.txt' }

    // Receipt first (seq 1) and plain message with image/file second (seq 2):
    // attachments from the plain message must never leak onto the card receipt
    // (which would make matchCardAnswerTarget reject it via hasImageBlock).
    rt.coordDb.addWait({ workId: fg.workId, kind: 'secret', targetId: 'secret:req-img', required: false })
    rt.coordDb.resolveWait({
      workId: fg.workId,
      kind: 'secret',
      targetId: 'secret:req-img',
      inboxMessage: {
        kind: 'answer',
        senderAddress: 'user',
        dedupKey: 'secret:req-img',
        bodyPreview: '[Secret card]\nThe user provided API_KEY',
        payload: {
          text: 'The user provided API_KEY in a private temporary file (0600): /tmp/api-key',
          renderedText: '[Secret card]\nThe user provided API_KEY in a private temporary file (0600): /tmp/api-key',
          role: 'secret',
          callId: 'dsbot-mcp-img-1',
        },
      },
      wake: false,
    })
    rt.coordDb.addWait({ workId: fg.workId, kind: 'secret', targetId: 'plain:img', required: false })
    rt.coordDb.resolveWait({
      workId: fg.workId,
      kind: 'secret',
      targetId: 'plain:img',
      inboxMessage: {
        kind: 'answer',
        senderAddress: 'user',
        bodyPreview: 'Screenshot from teammate',
        payload: {
          text: 'Screenshot from teammate',
          renderedText: '[Note]\nScreenshot from teammate',
          images: [imgAttachment],
          files: [fileAttachment],
        },
      },
      wake: true,
    })

    await rt.kickScheduler()

    assert.equal(fgAgent.followups.length, 1)
    const receiptMsg = fgAgent.followups[0].msg
    assert.equal(receiptMsg.source.callId, 'dsbot-mcp-img-1')
    assert.equal(receiptMsg.content.some(block => block.type === 'image'), false, 'plain-message image must not attach to the secret card receipt')
    assert.equal(receiptMsg.content.some(block => block.type === 'file'), false, 'plain-message file must not attach to the secret card receipt')

    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-fg', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-fg', turn: 1, source: receiptMsg.source })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-fg', turn: 1, info: receiptMsg.source, hadUserMessage: true })
    await new Promise(resolve => setImmediate(resolve))
    await rt.kickScheduler()

    assert.equal(fgAgent.followups.length, 2)
    const plainMsg = fgAgent.followups[1].msg
    assert.match(plainMsg.content[0].text, /Screenshot from teammate/)
    assert.deepEqual(plainMsg.content.filter(block => block.type === 'image').map(block => block.attachment), [imgAttachment], 'plain message keeps its own image')
    assert.deepEqual(plainMsg.content.filter(block => block.type === 'file').map(block => block.attachment), [fileAttachment], 'plain message keeps its own file')
    ctx.dispose()
  })

  it('a lone card receipt re-delivery rides the primary delivery key', async () => {
    const home = makeHome()
    const fgAgent = makeFakeAgent('sess-fg')
    const ctx = makeFakeCtx({ agentsMap: new Map([['sess-fg', fgAgent]]) })
    const rt = {
      ctx,
      home,
      readOnly: () => undefined,
      warn: () => {},
      resolveAgent: async id => ctx.get('agents').get(id),
      localAgentCapability: () => ({ isLocalAgent: false, supportsSteer: true, serialPerSession: false, exclusiveWorkspace: false }),
    }
    installCoordDb(rt)
    installAdapter(rt)

    const { work: fg } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-fg' })
    rt.coordDb.addWait({ workId: fg.workId, kind: 'secret', targetId: 'secret:req-only', required: false })
    rt.coordDb.resolveWait({
      workId: fg.workId,
      kind: 'secret',
      targetId: 'secret:req-only',
      inboxMessage: {
        kind: 'answer',
        senderAddress: 'user',
        dedupKey: 'secret:req-only',
        bodyPreview: '[Secret card]\nThe user provided KEY',
        payload: {
          text: 'The user provided KEY in a private temporary file (0600): /tmp/key',
          renderedText: '[Secret card]\nThe user provided KEY',
          role: 'secret',
          callId: 'dsbot-mcp-solo',
        },
      },
      wake: true,
    })

    await rt.kickScheduler()

    assert.equal(fgAgent.followups.length, 1, 'a lone receipt still dispatches as a single message')
    const only = fgAgent.followups[0]
    assert.equal(only.msg.source.callId, 'dsbot-mcp-solo')
    assert.equal(only.msg.source.idempotencyKey, only.opts?.idempotencyKey, 'the lone receipt keeps the primary delivery key so status queries track it')
    assert.equal(only.msg.source.idempotencyKey.includes('#'), false)
    ctx.dispose()
  })

  it('kickScheduler stops cleanly on write lease loss errors', async () => {
    for (const code of ['ELOCKLOST', 'bot/read-only', 'coordination/readonly']) {
      const home = makeHome()
      const ctx = makeFakeCtx()
      const warnings = []
      const leaseError = Object.assign(new Error(`write lease lost: ${code}`), { code })
      const coordDb = {
        readonly: false,
        isClosed: () => false,
        claimReady() { throw leaseError },
        listWorks: () => [],
        peekReady: () => [],
      }
      const rt = {
        ctx,
        home,
        coordDb,
        readOnly: () => undefined,
        warn: (...args) => warnings.push(args),
      }
      installAdapter(rt)

      await rt.kickScheduler()
      assert.deepEqual(warnings, [], `${code} is a clean scheduler stop, not a dispatch warning`)
      ctx.dispose()
    }
  })

  it('kickScheduler serializes same-session CLI works without livelock while concurrent CLI Bots share the same folder', async () => {
    const home = makeHome()
    const cliAgent1 = makeFakeAgent('sess-cli-1')
    const cliAgent2 = makeFakeAgent('sess-cli-2')
    const otherAgent = makeFakeAgent('sess-other')
    const ctx = makeFakeCtx({
      agentsMap: new Map([
        ['sess-cli-1', cliAgent1],
        ['sess-cli-2', cliAgent2],
        ['sess-other', otherAgent],
      ]),
    })

    let resolveSlowFirst
    const slowFirstPromise = new Promise(resolve => { resolveSlowFirst = resolve })

    const rt = {
      ctx,
      home,
      readOnly: () => undefined,
      warn: () => {},
      resolveAgent: async (id) => {
        if (id === 'sess-cli-1') await slowFirstPromise
        return ctx.get('agents').get(id)
      },
      localAgentCapability: (botId) => (botId === 'botCli1' || botId === 'botCli2'
        ? { isLocalAgent: true, supportsSteer: false, serialPerSession: true, exclusiveWorkspace: false }
        : { isLocalAgent: false, supportsSteer: true, serialPerSession: false, exclusiveWorkspace: false }),
    }
    installCoordDb(rt)
    installAdapter(rt)

    const { work: wCli1 } = rt.coordDb.createWork({ botId: 'botCli1', kind: 'task', sessionId: 'sess-cli-1', executionKind: 'local_cli', workspaceDir: '/repo', workspaceMode: 'write' })
    const { work: wCli1Queued } = rt.coordDb.createWork({ botId: 'botCli1', kind: 'task', sessionId: 'sess-cli-1', executionKind: 'local_cli', workspaceDir: '/repo', workspaceMode: 'write' })
    const { work: wCli2 } = rt.coordDb.createWork({ botId: 'botCli2', kind: 'task', sessionId: 'sess-cli-2', executionKind: 'local_cli', workspaceDir: '/repo', workspaceMode: 'write' })
    const { work: wOther } = rt.coordDb.createWork({ botId: 'botOther', kind: 'task', sessionId: 'sess-other', workspaceDir: '/repo', workspaceMode: 'write' })
    rt.coordDb.receiveMessage({ workId: wCli1.workId, kind: 'request', bodyPreview: 'CLI 1 task 1', wake: true })
    rt.coordDb.receiveMessage({ workId: wCli1Queued.workId, kind: 'request', bodyPreview: 'CLI 1 task 2 (same session)', wake: true })
    rt.coordDb.receiveMessage({ workId: wCli2.workId, kind: 'request', bodyPreview: 'CLI 2 task in shared repo', wake: true })
    rt.coordDb.receiveMessage({ workId: wOther.workId, kind: 'request', bodyPreview: 'Hosted Bot task in shared repo', wake: true })

    // Kick targeted wCli1 first, then while pumping concurrently kick all (must not lose wCli2 or wOther!).
    const p1 = rt.kickScheduler({ workId: wCli1.workId })
    const p2 = rt.kickScheduler()
    resolveSlowFirst()
    await Promise.all([p1, p2])

    // Same session (sess-cli-1) stays strictly 1:1 serialized, while the second CLI Bot and hosted Bot
    // sharing `/repo` both dispatch concurrently with zero folder-lock blocking.
    assert.equal(cliAgent1.followups.length, 1)
    assert.equal(rt.coordDb.getWork(wCli1Queued.workId).status, 'queued')
    assert.equal(cliAgent2.followups.length, 1)
    assert.equal(otherAgent.followups.length, 1)
    ctx.dispose()
  })

  it('resume.js adoptLiveWork migrates legacy inflight.json once, reconciles cold via D2, and pauses on unreadable log', async () => {
    const home = makeHome()
    writeFileSync(join(home, 'inflight.json'), JSON.stringify({
      version: 1,
      turns: {},
      queued: {},
    }), 'utf8')

    const sessionEvents = new Map([
      ['sess-task-cold', [
        { seq: 1, type: 'turn/start', data: { turn: 1 } },
        { seq: 2, type: 'user/message', data: { source: { kind: SOURCE_KIND, idempotencyKey: 'dlv-cold-1' } } },
        { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Finished before crash' }] } } },
        { seq: 4, type: 'turn/end', data: { reason: { kind: 'completed' } } },
      ]],
    ])
    const sessionErrors = new Map([
      ['sess-task-corrupt', Object.assign(new Error('corrupt jsonl'), { code: 'EIO' })],
    ])
    const fgAgent = makeFakeAgent('sess-fg')
    const ctx = makeFakeCtx({
      agentsMap: new Map([['sess-fg', fgAgent]]),
      sessionEvents,
      sessionErrors,
    })
    let hydratedCold = false
    const rt = {
      ctx,
      home,
      state: {
        bots: { botA: { id: 'botA', name: 'Alpha', sessionId: 'sess-fg' } },
        rooms: {},
        works: {},
      },
      load: async () => {},
      readOnly: () => undefined,
      warn: () => {},
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async (id) => {
        if (id === 'sess-task-cold' || id === 'sess-task-corrupt') hydratedCold = true
        return ctx.get('agents').get(id)
      },
    }
    installCoordDb(rt)
    installAdapter(rt)
    installResume(rt)

    const { work: parent } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-fg' })
    const { work: childWork } = rt.coordDb.createWork({
      botId: 'botA',
      kind: 'task',
      parentWorkId: parent.workId,
      sessionId: 'sess-task-cold',
    })
    rt.coordDb.createCall({
      parentWorkId: parent.workId,
      childWorkId: childWork.workId,
      callerBotId: 'botA',
      calleeBotId: 'botA',
      returnAddress: parent.logicalAddress,
      initialMessage: { bodyPreview: 'Cold task' },
    })
    const claim1 = rt.coordDb.claimReady({ workId: childWork.workId })
    rt.coordDb.beginDeliveryAttempt({
      workId: childWork.workId,
      claimToken: claim1.claimToken,
      throughSeq: claim1.claimedInboxSeq,
      sessionId: 'sess-task-cold',
      idempotencyKey: 'dlv-cold-1',
    })

    // Second interrupted work whose session log throws EIO -> MUST pause as needs_verification, NOT requeue blindly!
    const { work: corruptWork } = rt.coordDb.createWork({
      botId: 'botA',
      kind: 'task',
      sessionId: 'sess-task-corrupt',
    })
    rt.coordDb.receiveMessage({ workId: corruptWork.workId, kind: 'request', bodyPreview: 'Corrupt log task', wake: true })
    const claim2 = rt.coordDb.claimReady({ workId: corruptWork.workId })
    rt.coordDb.beginDeliveryAttempt({
      workId: corruptWork.workId,
      claimToken: claim2.claimToken,
      throughSeq: claim2.claimedInboxSeq,
      sessionId: 'sess-task-corrupt',
      idempotencyKey: 'dlv-corrupt-1',
    })

    await rt.adoptLiveWork()

    assert.equal(hydratedCold, false)
    assert.equal(existsSync(join(home, 'inflight.json')), false)
    assert.equal(existsSync(join(home, 'inflight.json.migrated')), true)
    assert.equal(rt.coordDb.getWork(childWork.workId).status, 'done')
    assert.equal(rt.coordDb.getWork(corruptWork.workId).status, 'needs_verification')
    assert.equal(rt.coordDb.getWork(corruptWork.workId).pauseReason, 'delivery_status_unreadable')
    assert.equal(fgAgent.followups.length, 1)
    assert.match(fgAgent.followups[0].msg.content[0].text, /Finished before crash/)
    assert.deepEqual(ctx.disposedObservations, ['sess-task-cold'])
    ctx.dispose()
  })

  it('startup queues continuations for interrupted chats and tasks without replaying stopped turns or uncertain tools', async () => {
    const disposed = { kind: 'aborted', reason: { kind: 'disposed' } }
    const userTurn = (reason, steps = []) => [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { source: { kind: 'user' } } },
      ...steps,
      ...(reason === undefined ? [] : [{ type: 'turn/end', data: { turn: 1, reason } }]),
    ]
    const history = new Map([
      ['chat', userTurn(undefined)],
      ['stopped', userTurn({ kind: 'aborted', reason: { kind: 'user' } })],
      ['uncertain', userTurn(disposed, [{ type: 'tool/call', data: { callId: 'write', name: 'write_file' } }])],
      ['task', [
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'user/message', data: { source: { kind: SOURCE_KIND, idempotencyKey: 'task-open' } } },
        { type: 'turn/end', data: { turn: 1, reason: disposed } },
      ]],
    ])
    const ctx = makeFakeCtx({ sessionEvents: history })
    ctx.sessionController.page = async () => ({ records: [], hasMore: false })
    const bots = Object.fromEntries(['chat', 'stopped', 'uncertain'].map(id => [id, { id, sessionId: id }]))
    const rt = {
      ctx,
      home: makeHome(),
      state: { bots, rooms: {} },
      load: async () => {},
      readOnly: () => undefined,
      chatOf: id => bots[id]?.sessionId,
      async *eventsBackwards(id) { yield* [...history.get(id)].reverse() },
    }
    installCoordDb(rt)
    installAdapter(rt)
    installResume(rt)
    rt.kickScheduler = async () => {}
    const db = rt.coordDb
    for (const botId of Object.keys(bots)) {
      db.ensureForegroundWork({ botId, sessionId: botId })
      db.noteForegroundTurn(botId, botId, 1)
    }
    const { work: task } = db.createWork({ kind: 'task', botId: 'chat', sessionId: 'task' })
    db.recordDirectDeliveryAttempt({ workId: task.workId, sessionId: 'task', idempotencyKey: 'task-open' })

    await rt.adoptLiveWork()
    await rt.adoptLiveWork()

    for (const work of [db.getForegroundWork('chat'), db.getWork(task.workId)]) {
      assert.equal(work.status, 'queued')
      const inbox = db.listInbox(work.workId, { unreadOnly: true })
      assert.equal(inbox.length, 1)
      assert.equal(inbox[0].payload.role, 'resume')
      assert.match(inbox[0].payload.text, /last turn stopped before it finished/)
    }
    for (const id of ['stopped', 'uncertain']) {
      assert.equal(db.getForegroundWork(id).status, 'idle')
    }
    assert.equal(db.getForegroundWork('chat').meta?.directTurn, undefined)
    ctx.dispose()
  })

  it('B2a adoptLiveWork wakes parked queued delivery without duplicating and settles on turn/ended (native & fallback)', async () => {
    // 1. Native D2 mode (`agent.send` with `idempotencyKey`)
    {
      const home = makeHome()
      const fgAgent = makeFakeAgent('sess-fg-b2a')
      const parkedAgent = makeFakeAgent('sess-b2a-native', { status: 'idle' })
      const sentNative = []
      parkedAgent.capabilities = { idempotency: true }
      parkedAgent.send = (msg, target, wake, opts) => { sentNative.push({ msg, target, wake, opts }) }
      parkedAgent.inbox.nextTurn.push({
        id: 'm-parked-1',
        content: [{ type: 'text', text: 'Parked native task' }],
        source: { kind: SOURCE_KIND, idempotencyKey: 'dlv-b2a-native', coordWorkId: 'w-b2a-native' },
      })
      const ctx = makeFakeCtx({
        capabilities: { idempotency: true },
        agentsMap: new Map([
          ['sess-fg-b2a', fgAgent],
          ['sess-b2a-native', parkedAgent],
        ]),
        nativeDeliveryStatus: async () => ({ status: 'queued', consumed: false, messageId: 'm-parked-1', toolCalls: 0, interruptedTools: [] }),
      })
      const rt = {
        ctx,
        home,
        state: { bots: { botA: { id: 'botA', name: 'Alpha', sessionId: 'sess-fg-b2a' } }, rooms: {}, works: {} },
        load: async () => {},
        readOnly: () => undefined,
        warn: () => {},
        chatOf: id => rt.state.bots[id]?.sessionId,
        resolveAgent: async id => ctx.get('agents').get(id),
      }
      installCoordDb(rt)
      installAdapter(rt)
      installResume(rt)

      const { work: parent } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-fg-b2a' })
      const { work: childWork } = rt.coordDb.createWork({ workId: 'w-b2a-native', botId: 'botA', kind: 'task', parentWorkId: parent.workId, sessionId: 'sess-b2a-native' })
      rt.coordDb.createCall({ parentWorkId: parent.workId, childWorkId: childWork.workId, callerBotId: 'botA', calleeBotId: 'botA', returnAddress: parent.logicalAddress, initialMessage: { bodyPreview: 'Parked native task' } })
      const claim = rt.coordDb.claimReady({ workId: childWork.workId })
      rt.coordDb.beginDeliveryAttempt({ workId: childWork.workId, claimToken: claim.claimToken, throughSeq: claim.claimedInboxSeq, sessionId: 'sess-b2a-native', idempotencyKey: 'dlv-b2a-native' })

      await rt.adoptLiveWork()
      assert.equal(await eventually(() => sentNative.length === 1), true, 'background adoption wakes the parked native delivery')

      assert.equal(sentNative.length, 1)
      assert.equal(sentNative[0].target, 'next-turn')
      assert.equal(sentNative[0].wake, true)
      assert.equal(sentNative[0].opts.idempotencyKey, 'dlv-b2a-native')
      assert.equal(parkedAgent.followups.length, 0)

      // Claim was re-registered so turn/ended settles child and wakes parent!
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-b2a-native', turn: 1, source: sentNative[0].msg.source })
      rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-b2a-native', turn: 1, reasonKind: 'completed', text: 'B2a native done' })
      await new Promise(resolve => setImmediate(resolve))
      await rt.kickScheduler()
      assert.equal(rt.coordDb.getWork(childWork.workId).status, 'done')
      assert.equal(fgAgent.followups.length, 1)
      assert.match(fgAgent.followups[0].msg.content[0].text, /B2a native done/)
      ctx.dispose()
    }

    // 2. Fallback 0.2.2-rc.5 mode (removes parked inbox entry then re-enqueues once via followup)
    {
      const home = makeHome()
      const fgAgent = makeFakeAgent('sess-fg-b2a-fb')
      const parkedAgent = makeFakeAgent('sess-b2a-fb', { status: 'idle' })
      parkedAgent.inbox.nextTurn.push({
        id: 'm-parked-fb',
        content: [{ type: 'text', text: 'Parked fallback task' }],
        source: { kind: SOURCE_KIND, idempotencyKey: 'dlv-b2a-fb', coordWorkId: 'w-b2a-fb' },
      })
      const sessionEvents = new Map([
        ['sess-b2a-fb', [
          { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'm-parked-fb', source: { kind: SOURCE_KIND, idempotencyKey: 'dlv-b2a-fb' } }] } },
        ]],
      ])
      const ctx = makeFakeCtx({
        capabilities: {},
        agentsMap: new Map([['sess-fg-b2a-fb', fgAgent]]),
        sessionEvents,
      })
      const rt = {
        ctx,
        home,
        state: { bots: { botA: { id: 'botA', name: 'Alpha', sessionId: 'sess-fg-b2a-fb' } }, rooms: {}, works: {} },
        load: async () => {},
        readOnly: () => undefined,
        warn: () => {},
        chatOf: id => rt.state.bots[id]?.sessionId,
        resolveAgent: async id => (id === 'sess-b2a-fb' ? parkedAgent : ctx.get('agents').get(id)),
      }
      installCoordDb(rt)
      installAdapter(rt)
      installResume(rt)

      const { work: parent } = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-fg-b2a-fb' })
      const { work: childWork } = rt.coordDb.createWork({ workId: 'w-b2a-fb', botId: 'botA', kind: 'task', parentWorkId: parent.workId, sessionId: 'sess-b2a-fb' })
      rt.coordDb.createCall({ parentWorkId: parent.workId, childWorkId: childWork.workId, callerBotId: 'botA', calleeBotId: 'botA', returnAddress: parent.logicalAddress, initialMessage: { bodyPreview: 'Parked fallback task' } })
      const claim = rt.coordDb.claimReady({ workId: childWork.workId })
      rt.coordDb.beginDeliveryAttempt({ workId: childWork.workId, claimToken: claim.claimToken, throughSeq: claim.claimedInboxSeq, sessionId: 'sess-b2a-fb', idempotencyKey: 'dlv-b2a-fb' })

      await rt.adoptLiveWork()
      assert.equal(await eventually(() => parkedAgent.followups.length === 1), true, 'background adoption wakes the parked fallback delivery')

      assert.equal(parkedAgent.inbox.nextTurn.length, 0)
      assert.equal(parkedAgent.followups.length, 1)
      assert.equal(parkedAgent.followups[0].msg.source.idempotencyKey, 'dlv-b2a-fb')

      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-b2a-fb', turn: 1, source: parkedAgent.followups[0].msg.source })
      rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-b2a-fb', turn: 1, reasonKind: 'completed', text: 'B2a fallback done' })
      await new Promise(resolve => setImmediate(resolve))
      await rt.kickScheduler()
      assert.equal(rt.coordDb.getWork(childWork.workId).status, 'done')
      assert.equal(fgAgent.followups.length, 1)
      assert.match(fgAgent.followups[0].msg.content[0].text, /B2a fallback done/)
      ctx.dispose()
    }
  })

  it('W2-A cross-module guards: bot.private privacyScoped, universal session mutex, runningJobs yield, and rich resultMeta', async () => {
    const home = makeHome()
    const sharedAgent = makeFakeAgent('sess-shared')
    const parentAgent = makeFakeAgent('sess-parent')
    const ctx = makeFakeCtx({
      agentsMap: new Map([
        ['sess-shared', sharedAgent],
        ['sess-parent', parentAgent],
      ]),
    })
    let activeJobs = [{ id: 'job-1' }]
    const rt = {
      ctx,
      home,
      state: {
        bots: {
          botP: { id: 'botP', name: 'Parent', sessionId: 'sess-parent', private: true },
          botW: { id: 'botW', name: 'Worker', sessionId: 'sess-shared' },
        },
        rooms: {},
        works: {},
      },
      load: async () => {},
      readOnly: () => undefined,
      warn: () => {},
      botOf: id => rt.state.bots[id],
      chatOf: id => rt.state.bots[id]?.sessionId,
      resolveAgent: async id => ctx.get('agents').get(id),
      runningJobs: sid => (sid === 'sess-shared' ? activeJobs : []),
    }
    installCoordDb(rt)
    installAdapter(rt)
    installResume(rt)

    // 1. `bot.private === true` sets `privacyScoped: true` on resume + legacy import!
    await rt.adoptLiveWork()
    const fgP = rt.coordDb.getForegroundWork('botP')
    assert.equal(fgP.privacyScoped, true)
    assert.equal(fgP.visibility, 'private')

    // 2. Two works sharing one normal DSH session: second is deferred (universal activeClaims mutex), NOT overwritten!
    const { work: w1 } = rt.coordDb.createWork({ workId: 'w_shared_1', workRef: 'W-7', botId: 'botW', kind: 'task', parentWorkId: fgP.workId, sessionId: 'sess-shared' })
    const { work: w2 } = rt.coordDb.createWork({ workId: 'w_shared_2', workRef: 'W-8', botId: 'botW', kind: 'task', parentWorkId: fgP.workId, sessionId: 'sess-shared' })
    rt.coordDb.createCall({ parentWorkId: fgP.workId, childWorkId: w1.workId, callerBotId: 'botP', calleeBotId: 'botW', returnAddress: fgP.logicalAddress, initialMessage: { bodyPreview: 'First' } })
    rt.coordDb.createCall({ parentWorkId: fgP.workId, childWorkId: w2.workId, callerBotId: 'botP', calleeBotId: 'botW', returnAddress: fgP.logicalAddress, initialMessage: { bodyPreview: 'Second' } })

    await rt.kickScheduler()
    assert.equal(sharedAgent.followups.length, 1)
    assert.equal(sharedAgent.followups[0].msg.source.coordWorkId, w1.workId)
    assert.equal(rt.coordDb.getWork(w2.workId).status, 'queued')

    // Stop w2 silently so steps 3 & 4 isolate w1's slow-job yield and parent wakeup cleanly.
    rt.coordDb.stopWork(w2.workId, { reason: 'test_cleanup', notifyParents: false })

    // 3. `turn/ended` while `runningJobs(sessionId)` is non-empty -> yields to `waiting`, does NOT prematurely settle `done`!
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-shared', turn: 1, source: sharedAgent.followups[0].msg.source })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-shared', turn: 1, reasonKind: 'completed', text: 'Waiting on slow job' })
    assert.equal(rt.coordDb.getWork(w1.workId).status, 'waiting')

    // 4. Once jobs finish and w1 resumes & completes, `settleWork` forwards rich `resultMeta` (`replyTo`, `workRef`, `senderName`, protocol header)!
    activeJobs = []
    rt.coordDb.receiveMessage({ workId: w1.workId, kind: 'answer', bodyPreview: 'Job done', wake: true })
    await rt.kickScheduler({ workId: w1.workId })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-shared', turn: 2, source: sharedAgent.followups[1].msg.source })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-shared', turn: 2, reasonKind: 'completed', text: 'Final verified answer' })
    await new Promise(resolve => setImmediate(resolve))
    // Regression (#3340): a periodic reconcile tick firing before the parent's turn starts
    // (e.g. >10s Windows CI runner stall) must observe the queued delivery splice and never re-send.
    rt.reconcileScheduler({ reason: 'periodic_reconcile', kick: true })
    await new Promise(resolve => setImmediate(resolve))
    await rt.kickScheduler()

    assert.equal(rt.coordDb.getWork(w1.workId).status, 'done')
    assert.equal(parentAgent.followups.length, 1)
    const delivered = parentAgent.followups[0].msg
    assert.equal(delivered.source.role, 'reply')
    assert.equal(delivered.source.replyTo, w1.workId)
    assert.equal(delivered.source.workRef, 'W-7')
    assert.equal(delivered.source.senderName, 'Worker')
    assert.match(delivered.content[0].text, /\[Work #W-7 completed by Worker/)
    assert.match(delivered.content[0].text, /Final verified answer/)

    // Finish parent's turn so fgP returns to idle before testing wait resolution guards.
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-parent', turn: 1, source: parentAgent.followups[0].msg.source })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-parent', turn: 1, reasonKind: 'completed', text: 'Ack' })
    assert.equal(rt.coordDb.getWork(fgP.workId).status, 'idle')

    // 5. Resolving a foreground wait without inboxMessage (or with wake: false) never emits a ghost `(continue work)` turn,
    // and `room_work(originKind='group')` is never raw-dispatched.
    rt.coordDb.addWait({ workId: fgP.workId, kind: 'user_question', targetId: 'question:q1', required: true })
    rt.coordDb.resolveWait({ workId: fgP.workId, kind: 'user_question', targetId: 'question:q1', wake: false })
    assert.equal(rt.coordDb.peekReady({ botId: 'botP' }).length, 0)
    // Even if a foreground wait is resolved with default wake: true and empty inbox, dsh-adapter yields back to idle instead of sending ghost text!
    rt.coordDb.addWait({ workId: fgP.workId, kind: 'user_question', targetId: 'question:q2', required: true })
    rt.coordDb.resolveWait({ workId: fgP.workId, kind: 'user_question', targetId: 'question:q2' })
    const { work: grpWork } = rt.coordDb.createWork({ botId: 'botW', kind: 'room_work', originKind: 'group', roomId: 'room-1', sessionId: 'sess-shared', status: 'queued' })
    await rt.kickScheduler()
    assert.equal(parentAgent.followups.length, 1)
    assert.equal(rt.coordDb.getWork(fgP.workId).status, 'idle')
    assert.equal(rt.coordDb.getWork(grpWork.workId).status, 'waiting')
    ctx.dispose()
  })

  it('write-lease loss during await resolveAgent blocks followup, steer, and adoptActiveDelivery even if a newer lease is later reclaimed', async () => {
    const makeStoreRt = async ({ resolveAgent }) => {
      const home = makeHome()
      writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, revision: 1, bots: {}, rooms: {}, prefs: {} }))
      const agent = makeFakeAgent('sess-lease')
      const sent = []
      agent.send = (msg, target, wake, opts) => { sent.push({ msg, target, wake, opts }) }
      agent.capabilities = { zeroWakeNote: false, idempotency: true }
      const ctx = makeFakeCtx({ agentsMap: new Map([['sess-lease', agent]]) })
      const rt = {
        ctx,
        home,
        statePath: join(home, 'state.json'),
        autoRoomName: () => 'Room',
        retitleRoom: async () => {},
        warn: () => {},
        resolveAgent,
      }
      installStore(rt)
      installCoordDb(rt)
      installAdapter(rt)
      await rt.load()
      return { home, agent, sent, ctx, rt }
    }

    // 1. Followup blocked when lock is stolen during resolveAgent AND even after a newer lease is reclaimed via save().
    let releaseFollowupAgent
    let followupResolving
    const followupReady = new Promise(resolve => { followupResolving = resolve })
    const s1 = await makeStoreRt({
      resolveAgent: async (id) => {
        followupResolving()
        await new Promise(resolve => { releaseFollowupAgent = resolve })
        return s1.ctx.get('agents').get(id)
      },
    })
    const { work: wFollowup } = s1.rt.coordDb.createWork({ botId: 'botA', kind: 'task', sessionId: 'sess-lease' })
    s1.rt.coordDb.receiveMessage({ workId: wFollowup.workId, kind: 'request', bodyPreview: 'Run task', wake: true })
    const kickFollowup = s1.rt.kickScheduler({ workId: wFollowup.workId })
    await followupReady
    // Another process steals state.lock, then releases it and this host reclaims a NEW lease via save().
    writeFileSync(join(s1.home, 'state.lock'), JSON.stringify({ pid: process.ppid, token: 'other-host', since: Date.now() }))
    rmSync(join(s1.home, 'state.lock'))
    s1.rt.state.prefs.marker = 'reclaimed-mid-dispatch'
    await s1.rt.save({ required: true })
    releaseFollowupAgent()
    await kickFollowup
    assert.equal(s1.agent.followups.length, 0, 'original dispatch must not call followup after its write lease was lost and replaced')
    assert.equal(s1.rt.hasActiveWorkClaim(wFollowup.workId), false)
    s1.ctx.dispose()

    // 2. Steer blocked when lock is stolen during resolveAgent.
    let releaseSteerAgent
    let steerResolving
    const steerReady = new Promise(resolve => { steerResolving = resolve })
    const s2 = await makeStoreRt({
      resolveAgent: async (id) => {
        steerResolving()
        await new Promise(resolve => { releaseSteerAgent = resolve })
        return s2.ctx.get('agents').get(id)
      },
    })
    const { work: wSteer } = s2.rt.coordDb.createWork({ botId: 'botA', kind: 'task', sessionId: 'sess-lease' })
    s2.rt.coordDb.receiveMessage({ workId: wSteer.workId, kind: 'request', bodyPreview: 'Steer task', payload: { steer: true }, wake: true })
    const kickSteer = s2.rt.kickScheduler({ workId: wSteer.workId })
    await steerReady
    writeFileSync(join(s2.home, 'state.lock'), JSON.stringify({ pid: process.ppid, token: 'other-host', since: Date.now() }))
    releaseSteerAgent()
    await kickSteer
    assert.equal(s2.agent.steers.length, 0, 'lost write lease must block agent.steer')
    assert.equal(s2.agent.followups.length, 0)
    assert.equal(s2.rt.hasActiveWorkClaim(wSteer.workId), false)
    s2.ctx.dispose()

    // 3. adoptActiveDelivery wake blocked when lock is stolen during resolveAgent.
    let releaseAdoptAgent
    let adoptResolving
    const adoptReady = new Promise(resolve => { adoptResolving = resolve })
    const s3 = await makeStoreRt({
      resolveAgent: async (id) => {
        adoptResolving()
        await new Promise(resolve => { releaseAdoptAgent = resolve })
        return s3.ctx.get('agents').get(id)
      },
    })
    const { work: wAdopt } = s3.rt.coordDb.createWork({ botId: 'botA', kind: 'task', sessionId: 'sess-lease' })
    s3.rt.coordDb.receiveMessage({ workId: wAdopt.workId, kind: 'request', bodyPreview: 'Parked delivery', wake: true })
    const claimed = s3.rt.coordDb.claimReady({ workId: wAdopt.workId })
    const { deliveryKey } = s3.rt.coordDb.beginDeliveryAttempt({
      workId: wAdopt.workId,
      claimToken: claimed.claimToken,
      throughSeq: claimed.claimedInboxSeq,
      sessionId: 'sess-lease',
    })
    s3.agent.inbox.nextTurn.push({
      id: 'parked-1',
      content: [{ type: 'text', text: 'Parked delivery' }],
      source: { kind: SOURCE_KIND, idempotencyKey: deliveryKey, coordWorkId: wAdopt.workId },
    })
    const adoptPromise = s3.rt.adoptActiveDelivery(s3.rt.coordDb.getWork(wAdopt.workId), 'sess-lease', { status: 'queued' })
    await adoptReady
    writeFileSync(join(s3.home, 'state.lock'), JSON.stringify({ pid: process.ppid, token: 'other-host', since: Date.now() }))
    releaseAdoptAgent()
    const adoptRes = await adoptPromise
    assert.deepEqual(adoptRes, { adopted: false, woken: false })
    assert.equal(s3.sent.length, 0, 'lost write lease must block adoptActiveDelivery agent.send wake')
    assert.equal(s3.agent.followups.length, 0)
    assert.equal(s3.agent.steers.length, 0)
    assert.equal(s3.agent.inbox.nextTurn.length, 1, 'parked inbox message must stay untouched on lease loss')
    assert.equal(s3.rt.hasActiveWorkClaim(wAdopt.workId), false)
    s3.ctx.dispose()
  })

  it('read-only to writable recovery restores paused transient retry timers after handle close and after skipped timer firing', async () => {
    const waitUntil = async (fn, timeoutMs = 10000) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (fn()) return
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      throw new Error('Timed out waiting for condition')
    }

    // Scenario A: handle closes on read-only downgrade (clearing retry timer), then becomes writable again.
    {
      const home = makeHome()
      writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, revision: 1, bots: {}, rooms: {}, prefs: {} }))
      const agent = makeFakeAgent('sess-retry-a')
      const ctx = makeFakeCtx({ agentsMap: new Map([['sess-retry-a', agent]]) })
      const rt = {
        ctx,
        home,
        statePath: join(home, 'state.json'),
        autoRoomName: () => 'Room',
        retitleRoom: async () => {},
        warn: () => {},
        resolveAgent: async id => ctx.get('agents').get(id),
        coordinationTransientRetryBackoffMs: 25,
      }
      installStore(rt)
      installCoordDb(rt)
      installAdapter(rt)
      await rt.load()

      const { work } = rt.coordDb.createWork({ botId: 'botA', kind: 'task', sessionId: 'sess-retry-a' })
      rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: 'Retry after downgrade', wake: true })
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 1)

      // Trigger transient 503 failure -> pauses work and arms transient retry timer.
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-retry-a', turn: 1 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-retry-a', turn: 1, source: agent.followups[0].msg.source })
      rt.notifyTurnLifecycle({
        type: 'turn/failed',
        sessionId: 'sess-retry-a',
        turn: 1,
        reasonKind: 'error',
        failure: { code: 'SERVER', status: 503, message: 'temporary unavailable' },
        text: '',
        hadUserMessage: true,
        toolCount: 0,
      })
      assert.equal(rt.coordDb.getWork(work.workId).status, 'paused')
      assert.equal(rt.coordDb.getWork(work.workId).pauseReason, 'transient_failure_retry')

      // Steal lock and force coordDb handle downgrade/close -> clears active retry timer.
      writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, token: 'other-host', since: Date.now() }))
      assert.equal(rt.coordDb.readonly, true)
      await new Promise(resolve => setTimeout(resolve, 60))
      assert.equal(agent.followups.length, 1, 'read-only host must not retry while lock is lost')

      // Release lock and recover writable state -> paused transient retry must restore and dispatch!
      rmSync(join(home, 'state.lock'))
      await rt.refresh()
      await rt.kickScheduler()
      await waitUntil(() => agent.followups.length === 2)
      assert.equal(agent.followups.length, 2, 'paused transient retry must re-arm and dispatch after read-only -> writable recovery')
      ctx.dispose()
    }

    // Scenario B: retry timer fires DURING read-only window (without closing handle) and skips early;
    // becoming writable again and kicking scheduler restores and dispatches the paused retry.
    {
      const home = makeHome()
      const agent = makeFakeAgent('sess-retry-b')
      const ctx = makeFakeCtx({ agentsMap: new Map([['sess-retry-b', agent]]) })
      let readOnlyReason
      const rt = {
        ctx,
        home,
        readOnly: () => readOnlyReason,
        warn: () => {},
        resolveAgent: async id => ctx.get('agents').get(id),
        coordinationTransientRetryBackoffMs: 20,
      }
      installCoordDb(rt)
      installAdapter(rt)

      const { work } = rt.coordDb.createWork({ botId: 'botA', kind: 'task', sessionId: 'sess-retry-b' })
      rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: 'Retry skipped during RO', wake: true })
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 1)

      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-retry-b', turn: 1 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-retry-b', turn: 1, source: agent.followups[0].msg.source })
      rt.notifyTurnLifecycle({
        type: 'turn/failed',
        sessionId: 'sess-retry-b',
        turn: 1,
        reasonKind: 'error',
        failure: { code: 'SERVER', status: 503, message: 'temporary unavailable' },
        text: '',
        hadUserMessage: true,
        toolCount: 0,
      })
      assert.equal(rt.coordDb.getWork(work.workId).status, 'paused')

      // Flip readOnly BEFORE the 20ms timer fires so the timer fires during read-only and skips early.
      readOnlyReason = 'locked by another host'
      await new Promise(resolve => setTimeout(resolve, 60))
      assert.equal(agent.followups.length, 1, 'timer firing during read-only must skip without dispatching')

      // Become writable again and kick scheduler -> restoreTransientRetries must re-arm and dispatch!
      readOnlyReason = undefined
      await rt.kickScheduler()
      await waitUntil(() => agent.followups.length === 2)
      assert.equal(agent.followups.length, 2, 'skipped transient retry must be restored once host becomes writable again')
      ctx.dispose()
    }
  })

  it('adoptActiveDelivery catch handles concurrent ELOCKLOST in fallback transaction cleanly', async () => {
    const home = makeHome()
    const ctx = makeFakeCtx()
    let throwLeaseOnTx = false
    const coordDb = {
      readonly: false,
      isClosed: () => false,
      assertWritable: () => {},
      getWork: () => ({
        workId: 'w-adopt-catch',
        kind: 'task',
        status: 'running',
        claimToken: 'ct-1',
        activeDeliveryKey: 'dk-1',
        sessionId: 'sess-adopt-catch',
      }),
      transaction: () => {
        if (throwLeaseOnTx) throw Object.assign(new Error('ds-bot lost the state lock'), { code: 'ELOCKLOST' })
      },
    }
    const rt = {
      ctx,
      home,
      coordDb,
      readOnly: () => undefined,
      warn: () => {},
      resolveAgent: async () => {
        // Non-lease error inside try; lease is then lost concurrently right when catch opens fallback transaction.
        throwLeaseOnTx = true
        throw new Error('hydration transport error')
      },
    }
    installAdapter(rt)

    const result = await rt.adoptActiveDelivery(
      {
        workId: 'w-adopt-catch',
        kind: 'task',
        status: 'running',
        claimToken: 'ct-1',
        activeDeliveryKey: 'dk-1',
        sessionId: 'sess-adopt-catch',
        logicalAddress: 'task:w-adopt-catch',
      },
      'sess-adopt-catch',
      { status: 'queued' },
    )
    assert.deepEqual(result, { adopted: false, woken: false })
    assert.equal(rt.hasActiveWorkClaim('w-adopt-catch'), false)
    ctx.dispose()
  })

  it('dispatchNote refuses to write silent notes on a read-only host, read-only coordDb handle, or after mid-resolveAgent lease loss', async () => {
    // 1. Real store + SQLite on a read-only host (another live process holds state.lock).
    {
      const home = makeHome()
      writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, revision: 1, bots: {}, rooms: {}, prefs: {} }))
      // Seed a coordination.sqlite first so the read-only host opens a real readonly SQLite handle.
      const seedCtx = makeFakeCtx()
      const seedRt = { ctx: seedCtx, home, readOnly: () => undefined, warn: () => {} }
      installCoordDb(seedRt)
      const { work } = seedRt.coordDb.createWork({ botId: 'botA', kind: 'task', sessionId: 'sess-ro-note' })
      seedCtx.dispose()

      writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, token: 'other-writer', since: Date.now() }))
      const agent = makeFakeAgent('sess-ro-note', { zeroWakeNote: true })
      const ctx = makeFakeCtx({ capabilities: { zeroWakeNote: true }, agentsMap: new Map([['sess-ro-note', agent]]) })
      const rt = {
        ctx,
        home,
        statePath: join(home, 'state.json'),
        autoRoomName: () => 'Room',
        retitleRoom: async () => {},
        warn: () => {},
        resolveAgent: async id => ctx.get('agents').get(id),
      }
      installStore(rt)
      installCoordDb(rt)
      installAdapter(rt)
      await rt.load()
      assert.notEqual(rt.readOnly(), undefined, 'host must be in read-only mode')
      assert.equal(rt.coordDb.readonly, true, 'coordDb must be readonly')

      const res = await rt.dispatchNote(work.workId, 'Read-only host must never deliver silent note', { idempotencyKey: 'ro-note-1' })
      assert.equal(res.delivered, false)
      assert.equal(res.queuedInDb, false)
      assert.equal(agent.notes.length, 0, 'read-only host must never call agent.appendNote')
      assert.equal(rt.coordDb.listInbox(work.workId, { unreadOnly: true }).length, 0)
      ctx.dispose()
    }

    // 2. Standalone readonly coordDb handle (even without installStore) still blocks appendNote.
    {
      const home = makeHome()
      const seedCtx = makeFakeCtx()
      const seedRt = { ctx: seedCtx, home, readOnly: () => undefined, warn: () => {} }
      installCoordDb(seedRt)
      const { work } = seedRt.coordDb.createWork({ botId: 'botA', kind: 'task', sessionId: 'sess-ro-handle' })
      seedCtx.dispose()

      const agent = makeFakeAgent('sess-ro-handle', { zeroWakeNote: true })
      const ctx = makeFakeCtx({ capabilities: { zeroWakeNote: true }, agentsMap: new Map([['sess-ro-handle', agent]]) })
      let roReason = 'external lock'
      const rt = {
        ctx,
        home,
        readOnly: () => roReason,
        warn: () => {},
        resolveAgent: async id => ctx.get('agents').get(id),
      }
      installCoordDb(rt)
      const roHandle = rt.coordDb
      assert.equal(roHandle.readonly, true)
      // Simulate caller with a cached readonly handle even if rt.readOnly() is omitted/undefined.
      roReason = undefined
      rt.coordDb = roHandle
      installAdapter(rt)

      const res = await rt.dispatchNote(work.workId, 'Cached readonly handle must never appendNote', { idempotencyKey: 'ro-note-2' })
      assert.equal(res.delivered, false)
      assert.equal(res.queuedInDb, false)
      assert.equal(agent.notes.length, 0)
      ctx.dispose()
    }

    // 3. Writable host loses state.lock while awaiting resolveAgent -> refuses to call appendNote.
    {
      const home = makeHome()
      writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, revision: 1, bots: {}, rooms: {}, prefs: {} }))
      const agent = makeFakeAgent('sess-note-race', { zeroWakeNote: true })
      let releaseResolve
      let resolveEntered
      const resolveReady = new Promise(resolve => { resolveEntered = resolve })
      // Not in live agents map so dispatchNote awaits rt.resolveAgent(sessionId).
      const ctx = makeFakeCtx({ capabilities: { zeroWakeNote: true }, agentsMap: new Map() })
      const rt = {
        ctx,
        home,
        statePath: join(home, 'state.json'),
        autoRoomName: () => 'Room',
        retitleRoom: async () => {},
        warn: () => {},
        resolveAgent: async () => {
          resolveEntered()
          await new Promise(resolve => { releaseResolve = resolve })
          return agent
        },
      }
      installStore(rt)
      installCoordDb(rt)
      installAdapter(rt)
      await rt.load()

      const { work } = rt.coordDb.createWork({ botId: 'botA', kind: 'task', sessionId: 'sess-note-race' })
      const notePromise = rt.dispatchNote(work.workId, 'Note racing lease loss', { idempotencyKey: 'race-note-1' })
      await resolveReady
      writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, token: 'other-writer', since: Date.now() }))
      releaseResolve()
      const res = await notePromise
      assert.equal(res.delivered, false)
      assert.equal(agent.notes.length, 0, 'losing write lease during resolveAgent must block appendNote')
      ctx.dispose()
    }
  })

  it('post-flush lock switch aborts delivered marks and SQLite updates in dispatchClaimedWork, adoptActiveDelivery, and pumpDirectContinuation', async () => {
    const makeFlushStoreRt = async ({ onFlush }) => {
      const home = makeHome()
      writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, revision: 1, bots: {}, rooms: {}, prefs: {} }))
      const agent = makeFakeAgent('sess-flush')
      const sent = []
      agent.send = (msg, target, wake, opts) => { sent.push({ msg, target, wake, opts }) }
      agent.capabilities = { zeroWakeNote: false, idempotency: true }
      const ctx = makeFakeCtx({ agentsMap: new Map([['sess-flush', agent]]) })
      ctx.sessions.flush = onFlush
      const deliveredMarks = []
      const rt = {
        ctx,
        home,
        statePath: join(home, 'state.json'),
        autoRoomName: () => 'Room',
        retitleRoom: async () => {},
        warn: () => {},
        resolveAgent: async id => ctx.get('agents').get(id),
        markPairExchangeDelivered: (entry) => { deliveredMarks.push(entry) },
      }
      installStore(rt)
      installCoordDb(rt)
      installAdapter(rt)
      await rt.load()
      return { home, agent, sent, ctx, rt, deliveredMarks }
    }

    // 1. dispatchClaimedWork: lock is stolen and even reclaimed under a NEW lease during flush() ->
    //    must abort cleanly without calling markPairExchangeDelivered.
    {
      let releaseFlush
      let flushEntered
      const flushReady = new Promise(resolve => { flushEntered = resolve })
      const s = await makeFlushStoreRt({
        onFlush: async () => {
          flushEntered()
          await new Promise(resolve => { releaseFlush = resolve })
        },
      })
      const { work } = s.rt.coordDb.createWork({ botId: 'botB', kind: 'task', sessionId: 'sess-flush' })
      s.rt.coordDb.receiveMessage({
        workId: work.workId,
        kind: 'request',
        senderBotId: 'botA',
        bodyPreview: 'Deliver with pairExchange',
        payload: { pairExchange: { id: 'pe-flush-ok', from: 'botA', to: 'botB', work: work.workId } },
        wake: true,
      })
      const kick = s.rt.kickScheduler({ workId: work.workId })
      await flushReady
      // Steal lock, then release & reclaim a NEW lease via save() while flush is still awaiting.
      writeFileSync(join(s.home, 'state.lock'), JSON.stringify({ pid: process.ppid, token: 'other-host', since: Date.now() }))
      rmSync(join(s.home, 'state.lock'))
      s.rt.state.prefs.reclaimed = true
      await s.rt.save({ required: true })
      releaseFlush()
      await kick
      assert.equal(s.deliveredMarks.length, 0, 'original dispatch must not record delivered after lock switched during flush')
      assert.equal(s.rt.hasActiveWorkClaim(work.workId), false)
      s.ctx.dispose()
    }

    // 2. dispatchClaimedWork: lock is stolen AND flush() rejects -> must NOT call markPairExchangeDelivered.
    {
      let rejectFlush
      let flushEntered
      const flushReady = new Promise(resolve => { flushEntered = resolve })
      const s = await makeFlushStoreRt({
        onFlush: async () => {
          flushEntered()
          await new Promise((_, reject) => { rejectFlush = reject })
        },
      })
      const { work } = s.rt.coordDb.createWork({ botId: 'botB', kind: 'task', sessionId: 'sess-flush' })
      s.rt.coordDb.receiveMessage({
        workId: work.workId,
        kind: 'request',
        senderBotId: 'botA',
        bodyPreview: 'Deliver with rejecting flush',
        payload: { pairExchange: { id: 'pe-flush-err', from: 'botA', to: 'botB', work: work.workId } },
        wake: true,
      })
      const kick = s.rt.kickScheduler({ workId: work.workId })
      await flushReady
      writeFileSync(join(s.home, 'state.lock'), JSON.stringify({ pid: process.ppid, token: 'other-host', since: Date.now() }))
      rejectFlush(new Error('flush IO error after lock loss'))
      await kick
      assert.equal(s.deliveredMarks.length, 0, 'post-enqueue flush error after lock loss must not record delivered')
      assert.equal(s.rt.hasActiveWorkClaim(work.workId), false)
      s.ctx.dispose()
    }

    // 3. adoptActiveDelivery: lock switches during post-wake flush() -> must return adopted:false and skip delivered marks.
    {
      let releaseFlush
      let flushEntered
      const flushReady = new Promise(resolve => { flushEntered = resolve })
      const s = await makeFlushStoreRt({
        onFlush: async () => {
          flushEntered()
          await new Promise(resolve => { releaseFlush = resolve })
        },
      })
      const { work } = s.rt.coordDb.createWork({ botId: 'botB', kind: 'task', sessionId: 'sess-flush' })
      s.rt.coordDb.receiveMessage({
        workId: work.workId,
        kind: 'request',
        senderBotId: 'botA',
        bodyPreview: 'Parked delivery for adopt flush race',
        payload: { pairExchange: { id: 'pe-adopt-flush', from: 'botA', to: 'botB', work: work.workId } },
        wake: true,
      })
      const claimed = s.rt.coordDb.claimReady({ workId: work.workId })
      const { deliveryKey } = s.rt.coordDb.beginDeliveryAttempt({
        workId: work.workId,
        claimToken: claimed.claimToken,
        throughSeq: claimed.claimedInboxSeq,
        sessionId: 'sess-flush',
      })
      s.agent.inbox.nextTurn.push({
        id: 'parked-flush-1',
        content: [{ type: 'text', text: 'Parked delivery for adopt flush race' }],
        source: { kind: SOURCE_KIND, idempotencyKey: deliveryKey, coordWorkId: work.workId },
      })
      const adoptPromise = s.rt.adoptActiveDelivery(s.rt.coordDb.getWork(work.workId), 'sess-flush', { status: 'queued' })
      await flushReady
      writeFileSync(join(s.home, 'state.lock'), JSON.stringify({ pid: process.ppid, token: 'other-host', since: Date.now() }))
      releaseFlush()
      const res = await adoptPromise
      assert.deepEqual(res, { adopted: false, woken: false })
      assert.equal(s.deliveredMarks.length, 0, 'adoptActiveDelivery must not mark delivered after lock switched during flush')
      assert.equal(s.rt.hasActiveWorkClaim(work.workId), false)
      s.ctx.dispose()
    }

    // 4. pumpDirectContinuation: lock switches during flush() -> must NOT mark continuation enqueued in SQLite.
    {
      let releaseFlush
      let flushEntered
      const flushReady = new Promise(resolve => { flushEntered = resolve })
      const s = await makeFlushStoreRt({
        onFlush: async () => {
          flushEntered()
          await new Promise(resolve => { releaseFlush = resolve })
        },
      })
      const { work } = s.rt.coordDb.createWork({ botId: 'botB', kind: 'task', sessionId: 'sess-flush' })
      s.rt.coordDb.updateWorkMeta(work.workId, meta => ({
        ...meta,
        pendingDirectContinuations: [{
          workId: work.workId,
          sessionId: 'sess-flush',
          idempotencyKey: 'cont-flush-1',
          continuationToken: 'tok-flush-1',
          state: 'pending',
          content: [{ type: 'text', text: 'Continue after card' }],
          source: { kind: SOURCE_KIND, idempotencyKey: 'cont-flush-1' },
        }],
      }))
      const pump = s.rt.kickScheduler({ workId: work.workId })
      await flushReady
      // Another host takes over state.lock while flush is awaiting.
      writeFileSync(join(s.home, 'state.lock'), JSON.stringify({ pid: process.ppid, token: 'other-host', since: Date.now() }))
      releaseFlush()
      await pump
      const pending = s.rt.coordDb.getWork(work.workId).meta?.pendingDirectContinuations
      assert.equal(pending?.[0]?.state, 'pending', 'old host must not write enqueued state to SQLite after lease switched during flush')
      assert.equal(await eventually(() => s.rt.hasActiveWorkClaim(work.workId) === false), true, 'old host releases the continuation claim after the lease check completes')
      assert.equal(s.rt.hasActiveWorkClaim(work.workId), false)
      s.ctx.dispose()
    }
  })

  it('createPersistedSessionFileProbe coalesces 30 concurrent waiters into ONE shared follow-up scan at 512-entry map capacity', async () => {
    const base = makeHome()
    const root = join(base, 'sessions')
    const fillerResolvers = []
    let releaseTargetFirst
    let targetFilePresent = false
    let targetScanCalls = 0
    let contenderScanCalls = 0

    const probe = createPersistedSessionFileProbe(() => [root], {
      scan: async (sessionId) => {
        if (sessionId === 'target-at-512') {
          const call = ++targetScanCalls
          const seenAtStart = targetFilePresent
          if (call === 1) {
            await new Promise(resolve => { releaseTargetFirst = resolve })
          }
          return seenAtStart
        }
        if (sessionId === 'contender-513') {
          contenderScanCalls += 1
          return false
        }
        return new Promise(resolve => { fillerResolvers.push(resolve) })
      },
    })

    // Fill 511 unrelated keys + 1 target key = 512 entries (PERSISTED_SESSION_PROBE_MAX_IN_FLIGHT).
    const fillers = Array.from({ length: 511 }, (_, i) => probe(`filler-${i}`))
    const initialCaller = probe('target-at-512')
    assert.equal(targetScanCalls, 1)

    // File appears while scan #1 is in flight; 30 concurrent waiters join the target key.
    targetFilePresent = true
    const waiters = Array.from({ length: 30 }, () => probe('target-at-512'))
    assert.equal(targetScanCalls, 1, 'all 30 waiters must attach to scan #1 while in-flight')

    // Release scan #1 (returns false) and immediately race an extra key trying to claim slot 512.
    releaseTargetFirst()
    const contender = probe('contender-513')

    const [initialResult, waiterResults, contenderResult] = await Promise.all([
      initialCaller,
      Promise.all(waiters),
      contender,
    ])
    assert.equal(initialResult, false, 'initial caller started before the file existed')
    assert.equal(waiterResults.every(res => res === true), true, 'all 30 waiters must observe true from the shared follow-up scan')
    assert.equal(targetScanCalls, 2, '30 concurrent waiters at 512-entry capacity must share exactly ONE follow-up re-probe')
    assert.equal(contenderResult, false)
    assert.equal(contenderScanCalls, 1)

    for (const resolve of fillerResolvers) resolve(false)
    await Promise.all(fillers)
  })

  it('note_bot honors dispatchNote lease refusal and never appends notes or records delivered:true after state.lock token swap', async () => {
    const startTeam = async ({ resolveWriterAgent } = {}) => {
      const home = makeHome()
      writeFileSync(join(home, 'state.json'), JSON.stringify({
        version: 1,
        mainBotIds: ['chief'],
        bots: {
          chief: { id: 'chief', sessionId: 'chief', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 },
          writer: { id: 'writer', sessionId: 'writer', name: 'Writer', role: 'Writer', instructions: '', createdAt: 2 },
        },
        rooms: {},
        exchanges: [],
        exchangeTurns: {},
        questions: {},
      }))
      const writerAgent = makeFakeAgent('writer', { zeroWakeNote: true })
      const chiefAgent = makeFakeAgent('chief', { zeroWakeNote: true })
      const agentsMap = new Map(resolveWriterAgent ? [['chief', chiefAgent]] : [['chief', chiefAgent], ['writer', writerAgent]])
      const ctx = fakeContext()
      Object.assign(ctx, {
        llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
        workspaceRegistry: {
          get: () => undefined,
          resolveByPath: async () => undefined,
          create: async path => ({ id: 'w1', path }),
          archiveSession: async () => {},
        },
        sessionController: {
          capabilities: { zeroWakeNote: true },
          create: async () => ({ sessionId: 's1' }),
          resolveAgent: async (sessionId) => {
            if (sessionId === 'writer' && resolveWriterAgent) return { agent: await resolveWriterAgent(writerAgent) }
            return { agent: agentsMap.get(sessionId) ?? makeFakeAgent(sessionId, { zeroWakeNote: true }) }
          },
          selectModel: async () => {},
          page: async () => ({ records: [], hasMore: false }),
        },
        sessionTitle: { rename: async () => {} },
        sessions: { flush: async () => {}, messageProjections: [], get: id => agentsMap.get(id)?.session },
      })
      ctx.get = key => (key === 'agents' ? agentsMap : undefined)
      const rt = createRuntime(ctx, { home })
      await rt.load()
      // Seed fg:writer ahead of time so ensureForegroundWorkForBot takes the read-only SELECT path.
      rt.ensureForegroundWorkForBot('writer')
      const noteBot = rt.teamTools.find(d => d.name === 'note_bot')
      return { home, ctx, rt, writerAgent, noteBot }
    }

    // 1. state.lock token swapped BEFORE note_bot (without refresh -> rt.readOnly() is still undefined).
    {
      const { home, ctx, rt, writerAgent, noteBot } = await startTeam()
      try {
        writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-writer', since: Date.now() }))
        assert.equal(rt.readOnly(), undefined, 'cached readOnly() is still undefined right after external lock swap')
        await assert.rejects(
          () => noteBot.execute({ to: 'Writer', note: 'Must not be delivered after lock swap' }, { agent: { id: 'chief' } }),
          err => err?.code === 'ELOCKLOST' && err?.delivered === false,
        )
        assert.equal(writerAgent.notes.length, 0, 'appendNote must never be called after lock swap')
        assert.equal(rt.coordDb.listInbox('fg:writer', { unreadOnly: true }).length, 0, 'SQLite inbox must remain empty')
        assert.deepEqual(rt.exchangesOf('chief', 'writer'), [], 'pair exchanges must not record an undelivered note')
        const ledgerDir = join(home, 'ledger')
        const ledgerFiles = existsSync(ledgerDir) ? readdirSync(ledgerDir).filter(f => f.startsWith('pair-')) : []
        assert.deepEqual(ledgerFiles, [], 'no pair-*.jsonl delivered record may be written on disk')
      } finally {
        await ctx.dispose()
      }
    }

    // 2. state.lock token swapped MID-resolveAgent (after SQLite enqueue, before appendNote).
    {
      let enteredResolve
      let releaseResolve
      const resolveReady = new Promise(resolve => { enteredResolve = resolve })
      const { home, ctx, rt, writerAgent, noteBot } = await startTeam({
        resolveWriterAgent: async (agent) => {
          enteredResolve()
          await new Promise(resolve => { releaseResolve = resolve })
          return agent
        },
      })
      try {
        const pending = noteBot.execute({ to: 'Writer', note: 'Note racing mid-resolveAgent lock swap' }, { agent: { id: 'chief' } })
        await resolveReady
        writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-writer', since: Date.now() }))
        releaseResolve()
        await assert.rejects(
          () => pending,
          err => err?.code === 'ELOCKLOST' && err?.delivered === false,
        )
        assert.equal(writerAgent.notes.length, 0, 'appendNote must be blocked after mid-resolveAgent lock loss')
        assert.deepEqual(rt.exchangesOf('chief', 'writer'), [], 'old host must not record delivered:true in pair ledger after losing lease')
        const ledgerDir = join(home, 'ledger')
        const pairLines = existsSync(ledgerDir)
          ? readdirSync(ledgerDir)
              .filter(f => f.startsWith('pair-'))
              .flatMap(f => readFileSync(join(ledgerDir, f), 'utf8').trim().split('\n').filter(Boolean))
          : []
        assert.deepEqual(pairLines, [], 'no delivered event may be written to pair-*.jsonl after mid-dispatch lock loss')
      } finally {
        await ctx.dispose()
      }
    }

    // 3. Explicit { delivered: false, queuedInDb: false } refusal from dispatchNote fails honestly without recording delivered.
    {
      const { home, ctx, rt, writerAgent, noteBot } = await startTeam()
      try {
        rt.dispatchNote = async () => ({ delivered: false, queuedInDb: false, idempotencyKey: 'refused-note' })
        await assert.rejects(
          () => noteBot.execute({ to: 'Writer', note: 'Refused silent note' }, { agent: { id: 'chief' } }),
          err => err?.code === 'bot/note-not-delivered' && err?.delivered === false,
        )
        assert.equal(writerAgent.notes.length, 0)
        assert.deepEqual(rt.exchangesOf('chief', 'writer'), [])
        const ledgerDir = join(home, 'ledger')
        const pairFiles = existsSync(ledgerDir) ? readdirSync(ledgerDir).filter(f => f.startsWith('pair-')) : []
        assert.deepEqual(pairFiles, [])
      } finally {
        await ctx.dispose()
      }
    }
  })

  it('serializes same-session startup adoption without overwriting the first active claim', async () => {
    const home = makeHome()
    const agent = makeFakeAgent('sess-shared')
    const baseFollowup = agent.followup
    agent.followup = (msg, opts) => { agent.status = 'running'; baseFollowup(msg, opts) }
    for (const [id, key, text] of [['m-shared-1', 'dk-shared-1', 'first'], ['m-shared-2', 'dk-shared-2', 'second']]) {
      agent.inbox.nextTurn.push({ id, content: [{ type: 'text', text }], source: { kind: SOURCE_KIND, idempotencyKey: key } })
    }
    const ctx = makeFakeCtx({ agentsMap: new Map([['sess-shared', agent]]) })
    const rt = { ctx, home, state: { bots: {}, rooms: {}, works: {} }, readOnly: () => undefined, warn: () => {} }
    installCoordDb(rt)
    installAdapter(rt)
    const works = []
    for (const [workId, key] of [['w-shared-1', 'dk-shared-1'], ['w-shared-2', 'dk-shared-2']]) {
      rt.coordDb.createWork({ workId, botId: 'botA', kind: 'task', sessionId: 'sess-shared' })
      rt.coordDb.receiveMessage({ workId, kind: 'request', bodyPreview: workId, payload: { role: 'request', text: workId }, wake: true })
      const claim = rt.coordDb.claimReady({ workId })
      rt.coordDb.beginDeliveryAttempt({ workId, claimToken: claim.claimToken, throughSeq: claim.claimedInboxSeq, sessionId: 'sess-shared', idempotencyKey: key })
      works.push(rt.coordDb.getWork(workId))
    }
    const gate = Promise.withResolvers()
    let resolveCalls = 0
    rt.resolveAgent = async () => {
      resolveCalls += 1
      if (resolveCalls === 1) await gate.promise
      return agent
    }
    const first = rt.adoptActiveDelivery(works[0], 'sess-shared', { status: 'queued' })
    await new Promise(resolve => setImmediate(resolve))
    const second = rt.adoptActiveDelivery(works[1], 'sess-shared', { status: 'queued' })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(resolveCalls, 1, 'second adoption for the same Session queues behind the first activation')
    gate.resolve()
    assert.equal((await first).woken, true)
    const secondResult = await second
    assert.equal(secondResult.held, true, 'second parked delivery never overwrites the first active claim')
    assert.equal(agent.followups.length, 1, 'only the first parked delivery was woken while the first turn is active')

    agent.status = 'idle'
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-shared',
      turn: 1,
      reasonKind: 'completed',
      text: 'first done',
      hadUserMessage: true,
      info: agent.followups[0].msg.source,
    })
    assert.equal(
      await eventually(() => agent.followups.length === 2),
      true,
      'the held same-session adoption resumes after the first turn releases the Session claim',
    )
    assert.equal(agent.inbox.nextTurn.length, 0, 'both parked deliveries were admitted exactly once')
    assert.equal(rt.hasActiveWorkClaim('w-shared-2'), true, 'the second delivery now owns the Session claim')
    const deliverySource = work => ({ coordWorkId: work.workId, coordClaimToken: work.claimToken, coordDeliveryKey: work.activeDeliveryKey })
    rt.settleUnadmittedDelivery('sess-shared', 1, deliverySource(works[0]))
    assert.equal(rt.hasActiveWorkClaim('w-shared-2'), true, 'a late cancellation cannot release the replacement Session claim')
    rt.settleUnadmittedDelivery('sess-shared', 2, deliverySource(works[1]))
    assert.equal(rt.coordDb.getWork('w-shared-2').status, 'stopped', 'the exact unadmitted work reaches its terminal outcome')
    ctx.dispose()
  })

  it('keeps the active claim when an adopted queued delivery wakes but flush times out', async () => {
    const home = makeHome()
    const agent = makeFakeAgent('sess-flush-timeout')
    agent.inbox.nextTurn.push({ id: 'm-flush-timeout', content: [{ type: 'text', text: 'wake me' }], source: { kind: SOURCE_KIND, idempotencyKey: 'dk-flush-timeout' } })
    const ctx = makeFakeCtx({ agentsMap: new Map([['sess-flush-timeout', agent]]) })
    ctx.sessions.flush = () => new Promise(() => {})
    const rt = { ctx, home, state: { bots: {}, rooms: {}, works: {} }, readOnly: () => undefined, warn: () => {}, dispatchFlushTimeoutMs: 20 }
    installCoordDb(rt)
    installAdapter(rt)
    rt.resolveAgent = async () => agent
    rt.coordDb.createWork({ workId: 'w-flush-timeout', botId: 'botA', kind: 'task', sessionId: 'sess-flush-timeout' })
    rt.coordDb.receiveMessage({ workId: 'w-flush-timeout', kind: 'request', bodyPreview: 'wake me', payload: { role: 'request', text: 'wake me' }, wake: true })
    const claim = rt.coordDb.claimReady({ workId: 'w-flush-timeout' })
    rt.coordDb.beginDeliveryAttempt({ workId: 'w-flush-timeout', claimToken: claim.claimToken, throughSeq: claim.claimedInboxSeq, sessionId: 'sess-flush-timeout', idempotencyKey: 'dk-flush-timeout' })
    const result = await rt.adoptActiveDelivery(rt.coordDb.getWork('w-flush-timeout'), 'sess-flush-timeout', { status: 'queued' })
    assert.equal(result.adopted, true)
    assert.equal(result.woken, true)
    assert.equal(rt.hasActiveWorkClaim('w-flush-timeout'), true, 'post-wake flush timeout preserves the settlement claim')
    assert.equal(rt.coordDb.getWork('w-flush-timeout').status, 'running', 'post-wake flush timeout is not mispaused as needs_verification')
    ctx.dispose()
  })


  it('retries a pre-wake startup adoption activation timeout instead of pausing for verification', async () => {
    const home = makeHome()
    const agent = makeFakeAgent('sess-adopt-timeout')
    agent.inbox.nextTurn.push({ id: 'm-adopt-timeout', content: [{ type: 'text', text: 'wake me' }], source: { kind: SOURCE_KIND, idempotencyKey: 'dk-adopt-timeout' } })
    const ctx = makeFakeCtx({ agentsMap: new Map([['sess-adopt-timeout', agent]]) })
    const rt = {
      ctx,
      home,
      state: { bots: {}, rooms: {}, works: {} },
      readOnly: () => undefined,
      warn: () => {},
      dispatchActivationTimeoutMs: 20,
      schedulerRetryInitialMs: 10,
      schedulerRetryMaxMs: 20,
    }
    installCoordDb(rt)
    installAdapter(rt)
    rt.coordDb.createWork({ workId: 'w-adopt-timeout', botId: 'botA', kind: 'task', sessionId: 'sess-adopt-timeout' })
    rt.coordDb.receiveMessage({ workId: 'w-adopt-timeout', kind: 'request', bodyPreview: 'wake me', payload: { role: 'request', text: 'wake me' }, wake: true })
    const claim = rt.coordDb.claimReady({ workId: 'w-adopt-timeout' })
    rt.coordDb.beginDeliveryAttempt({ workId: 'w-adopt-timeout', claimToken: claim.claimToken, throughSeq: claim.claimedInboxSeq, sessionId: 'sess-adopt-timeout', idempotencyKey: 'dk-adopt-timeout' })

    const activationGate = Promise.withResolvers()
    let resolveCalls = 0
    rt.resolveAgent = async () => {
      resolveCalls += 1
      await activationGate.promise
      return agent
    }
    const first = await rt.adoptActiveDelivery(rt.coordDb.getWork('w-adopt-timeout'), 'sess-adopt-timeout', { status: 'queued' })
    assert.equal(first.retrying, true)
    assert.equal(rt.coordDb.getWork('w-adopt-timeout').status, 'running', 'pre-wake timeout must not pause as needs_verification')
    assert.equal(await eventually(() => resolveCalls >= 2), true, 'held adoption retry starts without an external event')
    activationGate.resolve()
    assert.equal(await eventually(() => agent.followups.length === 1), true, 'retry wakes the parked delivery exactly once')
    assert.equal(rt.coordDb.getWork('w-adopt-timeout').status, 'running')
    ctx.dispose()
  })


  it('protects a held startup adoption across its backoff so runtime reconcile cannot replay the parked request', async () => {
    const home = makeHome()
    const agentsMap = new Map()
    const agent = makeFakeAgent('sess-held-backoff')
    agent.inbox.nextTurn.push({ id: 'm-held-backoff', content: [{ type: 'text', text: 'wake me' }], source: { kind: SOURCE_KIND, idempotencyKey: 'dk-held-backoff' } })
    const ctx = makeFakeCtx({ agentsMap })
    const rt = {
      ctx,
      home,
      state: { bots: {}, rooms: {}, works: {} },
      readOnly: () => undefined,
      warn: () => {},
      dispatchActivationTimeoutMs: 20,
      schedulerRetryInitialMs: 10,
      schedulerRetryMaxMs: 20,
    }
    installCoordDb(rt)
    installAdapter(rt)
    rt.coordDb.createWork({ workId: 'w-held-backoff', botId: 'botA', kind: 'task', sessionId: 'sess-held-backoff' })
    rt.coordDb.receiveMessage({ workId: 'w-held-backoff', kind: 'request', bodyPreview: 'wake me', payload: { role: 'request', text: 'wake me' }, wake: true })
    const claim = rt.coordDb.claimReady({ workId: 'w-held-backoff' })
    rt.coordDb.beginDeliveryAttempt({ workId: 'w-held-backoff', claimToken: claim.claimToken, throughSeq: claim.claimedInboxSeq, sessionId: 'sess-held-backoff', idempotencyKey: 'dk-held-backoff' })

    const activationGate = Promise.withResolvers()
    let resolveCalls = 0
    rt.resolveAgent = async () => {
      resolveCalls += 1
      await activationGate.promise
      agentsMap.set('sess-held-backoff', agent)
      return agent
    }
    const first = await rt.adoptActiveDelivery(rt.coordDb.getWork('w-held-backoff'), 'sess-held-backoff', { status: 'queued' })
    assert.equal(first.retrying, true)

    const reconciled = rt.reconcileScheduler({ reason: 'test_held_backoff', kick: true })
    assert.equal(reconciled.swept, 0, 'held adoption ownership blocks synchronous stranded-running requeue')
    const protectedWork = rt.coordDb.getWork('w-held-backoff')
    assert.equal(protectedWork.status, 'running')
    assert.equal(protectedWork.activeDeliveryKey, 'dk-held-backoff')

    assert.equal(await eventually(() => resolveCalls >= 2), true, 'held adoption retry starts after its backoff')
    activationGate.resolve()
    assert.equal(await eventually(() => agent.followups.length === 1), true, 'the parked request is woken exactly once')
    assert.equal(agent.followups[0].msg.source?.idempotencyKey, 'dk-held-backoff')
    assert.equal(rt.coordDb.getWork('w-held-backoff').activeDeliveryKey, 'dk-held-backoff')
    ctx.dispose()
  })

  it('does not let an old adoption recheck overwrite a newer claim on the same session', async () => {
    const home = makeHome()
    const agent = makeFakeAgent('sess-adopt-overwrite')
    const statusEntered = Promise.withResolvers()
    const releaseStatus = Promise.withResolvers()
    const ctx = makeFakeCtx({
      agentsMap: new Map([['sess-adopt-overwrite', agent]]),
      nativeDeliveryStatus: async ({ idempotencyKey }) => {
        if (idempotencyKey === 'dk-old-overwrite') {
          statusEntered.resolve()
          await releaseStatus.promise
          return { status: 'queued', consumed: false, toolCalls: 0, interruptedTools: [] }
        }
        return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
      },
    })
    const rt = {
      ctx,
      home,
      state: { bots: {}, rooms: {}, works: {} },
      readOnly: () => undefined,
      warn: () => {},
      resolveAgent: async () => agent,
      dispatchActivationTimeoutMs: 1000,
    }
    installCoordDb(rt)
    installAdapter(rt)

    rt.coordDb.createWork({ workId: 'w-old-overwrite', botId: 'botA', kind: 'task', sessionId: 'sess-adopt-overwrite' })
    rt.coordDb.receiveMessage({ workId: 'w-old-overwrite', kind: 'request', bodyPreview: 'old', payload: { role: 'request', text: 'old' }, wake: true })
    const oldClaim = rt.coordDb.claimReady({ workId: 'w-old-overwrite' })
    rt.coordDb.beginDeliveryAttempt({ workId: 'w-old-overwrite', claimToken: oldClaim.claimToken, throughSeq: oldClaim.claimedInboxSeq, sessionId: 'sess-adopt-overwrite', idempotencyKey: 'dk-old-overwrite' })

    const adoption = rt.adoptActiveDelivery(rt.coordDb.getWork('w-old-overwrite'), 'sess-adopt-overwrite', { status: 'queued' })
    await statusEntered.promise

    rt.coordDb.createWork({ workId: 'w-new-overwrite', botId: 'botA', kind: 'task', sessionId: 'sess-adopt-overwrite' })
    rt.coordDb.receiveMessage({ workId: 'w-new-overwrite', kind: 'request', bodyPreview: 'new', payload: { role: 'request', text: 'new' }, wake: true })
    await rt.kickScheduler({ workId: 'w-new-overwrite' })
    assert.equal(agent.followups.length, 1, 'new work legally takes the released session claim')
    assert.equal(rt.hasActiveWorkClaim('w-new-overwrite'), true)
    agent.status = 'running'

    releaseStatus.resolve()
    const result = await adoption
    assert.equal(result.reconciled?.action, 'session_claim_occupied')
    assert.equal(rt.hasActiveWorkClaim('w-new-overwrite'), true, 'new work keeps the session slot')
    assert.equal(rt.hasActiveWorkClaim('w-old-overwrite'), false, 'old recheck does not write its claim back')
    assert.equal(rt.coordDb.getWork('w-new-overwrite').status, 'running')
    rt.reconcileScheduler({ reason: 'test_claim_occupied', kick: false })
    assert.equal(rt.coordDb.getWork('w-old-overwrite').status, 'running', 'occupied old delivery keeps recovery ownership')
    assert.equal(rt.coordDb.getWork('w-old-overwrite').activeDeliveryKey, 'dk-old-overwrite')

    agent.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-adopt-overwrite', turn: 1, source: agent.followups[0].msg.source })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-adopt-overwrite', turn: 1, reasonKind: 'completed', text: 'new done', hadUserMessage: true, info: agent.followups[0].msg.source })
    assert.equal(await eventually(() => rt.coordDb.getWork('w-new-overwrite').status === 'done'), true)
    assert.equal(await eventually(() => rt.coordDb.getWork('w-old-overwrite').status === 'needs_verification'), true, 'old key is exactly rechecked after the newer turn releases the slot')
    rt.reconcileScheduler({ reason: 'test_claim_occupied_after_turn', kick: true })
    assert.equal(rt.coordDb.getWork('w-old-overwrite').activeDeliveryKey, 'dk-old-overwrite', 'old key is never cleared for a re-send without proof of absence')
    assert.equal(agent.followups.length, 1, 'no replacement delivery is minted for the old work')
    ctx.dispose()
  })


  it('startup early dispatch skips pending session binds and group room work', async () => {
    const home = makeHome()
    const healthyAgent = makeFakeAgent('sess-healthy-startup-kick')
    const stuckStatusEntered = Promise.withResolvers()
    const releaseStatus = Promise.withResolvers()
    const ctx = makeFakeCtx({
      agentsMap: new Map([['sess-healthy-startup-kick', healthyAgent]]),
      nativeDeliveryStatus: async ({ sessionId }) => {
        if (sessionId === 'sess-stuck-bind-test') {
          stuckStatusEntered.resolve()
          await releaseStatus.promise
        }
        return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
      },
    })
    let legacyMarkerBuilds = 0
    const rt = {
      ctx,
      home,
      state: { bots: {}, rooms: {}, works: {} },
      load: async () => {},
      readOnly: () => undefined,
      warn: () => {},
      resolveAgent: async id => ctx.get('agents').get(id),
      resolveLogicalSession: () => undefined,
      chatOf: botId => (botId === 'botBind' ? 'sess-bot-bind' : undefined),
      startupLegacyTaskWorkMatcher: () => {
        legacyMarkerBuilds += 1
        return () => false
      },
    }
    installCoordDb(rt)
    installAdapter(rt)
    installResume(rt)
    rt.reconcileTasksAfterRestart = async () => {}
    rt.settleRoomBatches = async () => {}
    rt.reconcileApiRuns = async () => {}

    rt.coordDb.createWork({ workId: 'w-pending-bind-startup', botId: 'botBind', kind: 'task', logicalAddress: 'task:pending-bind-startup', meta: { pendingSessionBind: true } })
    rt.coordDb.receiveMessage({ workId: 'w-pending-bind-startup', kind: 'request', bodyPreview: 'bind later', payload: { role: 'request', text: 'bind later' }, wake: true })
    rt.coordDb.createWork({ workId: 'w-group-room-startup', botId: 'botGroup', kind: 'room_work', logicalAddress: 'room:room-1:botGroup', sessionId: 'sess-group-room', roomId: 'room-1', originKind: 'group' })
    rt.coordDb.receiveMessage({ workId: 'w-group-room-startup', kind: 'request', bodyPreview: 'group relay', payload: { role: 'request', text: 'group relay' }, wake: true })
    rt.coordDb.createWork({ workId: 'w-slow-interrupted-startup', botId: 'botSlow', kind: 'task', logicalAddress: 'task:slow-startup', sessionId: 'sess-stuck-bind-test' })
    rt.coordDb.receiveMessage({ workId: 'w-slow-interrupted-startup', kind: 'request', bodyPreview: 'slow', payload: { role: 'request', text: 'slow' }, wake: true })
    const claim = rt.coordDb.claimReady({ workId: 'w-slow-interrupted-startup' })
    rt.coordDb.beginDeliveryAttempt({ workId: 'w-slow-interrupted-startup', claimToken: claim.claimToken, throughSeq: claim.claimedInboxSeq, sessionId: 'sess-stuck-bind-test', idempotencyKey: 'dk-slow-startup' })
    rt.coordDb.createWork({ workId: 'w-healthy-startup-kick', botId: 'botHealthy', kind: 'task', sessionId: 'sess-healthy-startup-kick' })
    rt.coordDb.receiveMessage({ workId: 'w-healthy-startup-kick', kind: 'request', bodyPreview: 'healthy', payload: { role: 'request', text: 'healthy' }, wake: true })

    const originalYield = rt.coordDb.yieldWork
    let groupRawYielded = false
    rt.coordDb.yieldWork = (args) => {
      if (args?.workId === 'w-group-room-startup' && args?.nextStatus === 'waiting') groupRawYielded = true
      return originalYield(args)
    }

    const startup = rt.adoptLiveWork()
    await stuckStatusEntered.promise
    assert.equal(await eventually(() => healthyAgent.followups.length === 1), true, 'independent healthy work still dispatches during startup')
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-healthy-startup-kick', turn: 1, source: healthyAgent.followups[0].msg.source })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-healthy-startup-kick', turn: 1, reasonKind: 'completed', text: 'healthy done', hadUserMessage: true, info: healthyAgent.followups[0].msg.source })
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.notEqual(rt.coordDb.getWork('w-pending-bind-startup').status, 'failed', 'pendingSessionBind work is not force-failed before binding recovery')
    assert.equal(groupRawYielded, false, 'group room_work is not raw-claimed before group relay reconciliation')
    assert.equal(rt.coordDb.getWork('w-pending-bind-startup').status, 'queued', 'full scheduler kick leaves the unbound delegation recoverable')
    assert.equal(rt.coordDb.getWork('w-group-room-startup').status, 'queued', 'full scheduler kick leaves relay-managed room work untouched')
    releaseStatus.resolve()
    await startup
    assert.equal(rt.coordDb.getWork('w-pending-bind-startup').sessionId, 'sess-bot-bind', 'binding recovery binds the interrupted delegation')
    assert.equal(legacyMarkerBuilds, 1, 'startup legacy markers are built once outside the queued-work loop')
    ctx.dispose()
  })


  it('isolates the startup first delivery-status query so a hung work cannot starve a healthy dispatch', async () => {
    const home = makeHome()
    const healthyAgent = makeFakeAgent('sess-healthy')
    const stuckStatusEntered = Promise.withResolvers()
    const ctx = makeFakeCtx({
      agentsMap: new Map([['sess-healthy', healthyAgent]]),
      nativeDeliveryStatus: async ({ sessionId }) => {
        if (sessionId === 'sess-stuck') {
          stuckStatusEntered.resolve()
          return new Promise(() => {})
        }
        return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
      },
    })
    const rt = {
      ctx,
      home,
      state: { bots: {}, rooms: {}, works: {} },
      load: async () => {},
      readOnly: () => undefined,
      warn: () => {},
      dispatchActivationTimeoutMs: 160,
      resolveAgent: async id => ctx.get('agents').get(id),
    }
    installCoordDb(rt)
    installAdapter(rt)
    installResume(rt)
    let startupKeepSessions
    rt.reconcileTasksAfterRestart = async (keepSessions) => {
      startupKeepSessions = new Set(keepSessions)
    }

    rt.coordDb.createWork({ workId: 'w-stuck-startup', botId: 'botStuck', kind: 'task', sessionId: 'sess-stuck' })
    rt.coordDb.receiveMessage({ workId: 'w-stuck-startup', kind: 'request', bodyPreview: 'stuck', payload: { role: 'request', text: 'stuck' }, wake: true })
    const stuckClaim = rt.coordDb.claimReady({ workId: 'w-stuck-startup' })
    rt.coordDb.beginDeliveryAttempt({ workId: 'w-stuck-startup', claimToken: stuckClaim.claimToken, throughSeq: stuckClaim.claimedInboxSeq, sessionId: 'sess-stuck', idempotencyKey: 'dk-stuck-startup' })

    rt.coordDb.createWork({ workId: 'w-healthy-startup', botId: 'botHealthy', kind: 'task', sessionId: 'sess-healthy' })
    rt.coordDb.receiveMessage({ workId: 'w-healthy-startup', kind: 'request', bodyPreview: 'healthy', payload: { role: 'request', text: 'healthy' }, wake: true })

    const adoption = rt.adoptLiveWork()
    await stuckStatusEntered.promise
    const deadline = Date.now() + 100
    while (healthyAgent.followups.length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.equal(healthyAgent.followups.length, 1, 'healthy ready work dispatches while the first D2 query is still hung')
    assert.equal(startupKeepSessions, undefined, 'task retirement waits for interrupted-delivery reconciliation')
    await adoption
    assert.equal(startupKeepSessions?.has('sess-stuck'), true, 'task retirement keeps a Session whose delivery adoption is still in progress')
    assert.equal(rt.coordDb.getWork('w-stuck-startup').status, 'needs_verification', 'the hung first query is bounded and isolated')
    ctx.dispose()
  })


  it('startup dispatch barrier fails closed before the legacy task matcher is installed', async () => {
    const home = makeHome()
    const agent = makeFakeAgent('sess-legacy-early')
    const gate = Promise.withResolvers()
    const entered = Promise.withResolvers()
    const ctx = makeFakeCtx({ agentsMap: new Map([['sess-legacy-early', agent]]) })
    const rt = {
      ctx,
      home,
      state: { bots: {}, rooms: {}, works: {} },
      load: async () => {},
      readOnly: () => undefined,
      warn: () => {},
      resolveAgent: async id => ctx.get('agents').get(id),
      adoptLiveTurnMaps: async () => { entered.resolve(); await gate.promise },
      startupLegacyTaskWorkMatcher: () => work => work.workId.startsWith('task:'),
    }
    installCoordDb(rt)
    installAdapter(rt)
    installResume(rt)
    rt.reconcileTasksAfterRestart = async () => {}
    rt.settleRoomBatches = async () => {}
    rt.reconcileApiRuns = async () => {}

    rt.coordDb.createWork({ workId: 'task:legacy-fail-closed', botId: 'botA', kind: 'task', logicalAddress: 'task:legacy-fail-closed', sessionId: 'sess-legacy-early' })
    rt.coordDb.receiveMessage({ workId: 'task:legacy-fail-closed', kind: 'request', bodyPreview: 'legacy', payload: { role: 'request', text: 'legacy' }, wake: true })
    const startup = rt.adoptLiveWork()
    await entered.promise
    assert.equal(rt.isAdoptingLiveWork(), true)
    await rt.kickScheduler()
    assert.equal(await eventually(() => agent.followups.length > 0, 80), false, 'full scheduler kick cannot race before startup classification exists')
    assert.equal(rt.coordDb.getWork('task:legacy-fail-closed').status, 'queued')
    gate.resolve()
    await startup
    ctx.dispose()
  })

  it('startup dispatch barrier also holds persistent card continuations through full and periodic scans', async () => {
    const home = makeHome()
    const agent = makeFakeAgent('sess-legacy-card-startup')
    const gate = Promise.withResolvers()
    const entered = Promise.withResolvers()
    const ctx = makeFakeCtx({ agentsMap: new Map([['sess-legacy-card-startup', agent]]) })
    const rt = {
      ctx,
      home,
      state: { bots: {}, rooms: {}, works: {} },
      load: async () => {},
      readOnly: () => undefined,
      warn: () => {},
      resolveAgent: async id => ctx.get('agents').get(id),
      adoptLiveTurnMaps: async () => { entered.resolve(); await gate.promise },
    }
    installCoordDb(rt)
    installAdapter(rt)
    installResume(rt)
    installBotTasks(rt)
    rt.settleRoomBatches = async () => {}
    rt.reconcileApiRuns = async () => {}

    const workId = 'task:legacy-card-startup'
    rt.coordDb.createWork({ workId, botId: 'botA', kind: 'task', logicalAddress: workId, sessionId: agent.id })
    rt.coordDb.receiveMessage({ workId, kind: 'request', bodyPreview: 'legacy', payload: { role: 'request', text: 'legacy' }, wake: true })
    rt.coordDb.updateWorkMeta(workId, meta => ({
      ...(meta ?? {}),
      pendingDirectContinuations: [{
        workId,
        sessionId: agent.id,
        idempotencyKey: 'coord-direct:legacy-card-startup',
        continuationToken: 'legacy-card-startup-token',
        state: 'pending',
        content: [{ type: 'text', text: 'Legacy card reply' }],
        source: { kind: 'user-question-reply' },
      }],
    }))

    const startup = rt.adoptLiveWork()
    await entered.promise
    assert.equal(rt.startupDispatchHoldReason(rt.coordDb.getWork(workId)), 'startup_recovery_classifier_pending')
    await rt.kickScheduler()
    assert.equal(agent.followups.length, 0, 'full scheduler scan must not claim the persistent card continuation before classification')
    assert.equal(rt.coordDb.getWork(workId).status, 'queued')
    rt.reconcileScheduler({ reason: 'test_startup_card_scan', kick: false })
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(agent.followups.length, 0, 'periodic reconcile scan uses the same startup barrier')
    assert.equal(rt.coordDb.getWork(workId).status, 'queued')
    gate.resolve()
    await startup
    assert.equal(agent.followups.length, 0, 'upgrade migration stops the legacy task before the continuation can commit')
    assert.equal(rt.coordDb.getWork(workId).status, 'stopped')
    ctx.dispose()
  })

  it('partial foreground receipt delivery does not inherit payload.sessionId from unselected unread messages', async () => {
    const home = makeHome()
    const oldAgent = makeFakeAgent('sess-old-part')
    const currentAgent = makeFakeAgent('sess-current-part')
    const ctx = makeFakeCtx({
      agentsMap: new Map([
        ['sess-old-part', oldAgent],
        ['sess-current-part', currentAgent],
      ]),
    })
    const rt = {
      ctx,
      home,
      state: { bots: { botA: { id: 'botA', name: 'BotA', sessionId: 'sess-current-part' } }, rooms: {}, works: {} },
      load: async () => {},
      readOnly: () => undefined,
      warn: () => {},
      resolveLogicalSession: address => (address === 'fg:botA' ? 'sess-current-part' : undefined),
      resolveAgent: async id => ctx.get('agents').get(id),
    }
    installCoordDb(rt)
    installAdapter(rt)

    const fg = rt.coordDb.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-current-part' }).work
    rt.coordDb.receiveMessage({
      workId: fg.workId,
      kind: 'request',
      bodyPreview: 'plain message targeting old session',
      payload: { role: 'request', text: 'plain message targeting old session', sessionId: 'sess-old-part' },
      wake: true,
    })
    rt.coordDb.receiveMessage({
      workId: fg.workId,
      kind: 'request',
      bodyPreview: 'secret card receipt without sessionId',
      payload: { role: 'secret', callId: 'call-sec-partial', text: 'Saved API_KEY' },
      wake: true,
    })

    await rt.kickScheduler()
    assert.equal(currentAgent.followups.length, 1, 'foreground receipt must dispatch to current foreground session, not unselected message sessionId')
    assert.equal(oldAgent.followups.length, 0, 'old session from unselected plain message must not receive the card receipt')
    assert.equal(currentAgent.followups[0].msg.source.role, 'secret')
    assert.equal(currentAgent.followups[0].msg.source.coordExactSeq, 2)
    ctx.dispose()
  })

  it('markWorkDeliveredPairs in exactSeq mode marks only exactSeq and never falls back to lastDeliveredSeq', async () => {
    const home = makeHome()
    const agent = makeFakeAgent('sess-exact-pairs')
    const ctx = makeFakeCtx({ agentsMap: new Map([['sess-exact-pairs', agent]]) })
    const marked = []
    const rt = {
      ctx,
      home,
      state: { bots: {}, rooms: {}, works: {} },
      load: async () => {},
      readOnly: () => undefined,
      warn: () => {},
      resolveAgent: async id => ctx.get('agents').get(id),
      markPairExchangeDelivered: (entry) => { marked.push(entry) },
    }
    installCoordDb(rt)
    installAdapter(rt)

    const work = rt.coordDb.createWork({ workId: 'w-exact-pairs', botId: 'botA', kind: 'task', sessionId: 'sess-exact-pairs' }).work
    rt.coordDb.receiveMessage({
      workId: work.workId,
      kind: 'request',
      bodyPreview: 'plain 1',
      payload: {
        role: 'request',
        text: 'plain 1',
        pairExchange: { id: 'ex-plain-1', from: 'main', to: 'botA' },
      },
      wake: true,
    })
    // Push lastDeliveredSeq to 1 without consuming seq=1.
    const claim1 = rt.coordDb.claimReady({ workId: work.workId })
    rt.coordDb.beginDeliveryAttempt({ workId: work.workId, claimToken: claim1.claimToken, throughSeq: 1, sessionId: 'sess-exact-pairs' })
    rt.coordDb.reconcileDeliveryStatus({ workId: work.workId, deliveryStatus: { status: 'not_found', consumed: false } })
    assert.equal(rt.coordDb.getWork(work.workId).lastDeliveredSeq, 1)
    assert.equal(rt.coordDb.getWork(work.workId).lastConsumedSeq, 0)

    rt.coordDb.receiveMessage({
      workId: work.workId,
      kind: 'request',
      bodyPreview: 'secret receipt 2',
      payload: {
        role: 'secret',
        callId: 'call-pair-2',
        text: 'secret 2',
        pairExchange: { id: 'ex-receipt-2', from: 'main', to: 'botA' },
      },
      wake: true,
    })
    const claim2 = rt.coordDb.claimReady({ workId: work.workId })
    rt.coordDb.beginDeliveryAttempt({
      workId: work.workId,
      claimToken: claim2.claimToken,
      throughSeq: 0,
      exactSeq: 2,
      sessionId: 'sess-exact-pairs',
    })

    const runningWork = rt.coordDb.getWork(work.workId)
    await rt.adoptActiveDelivery(runningWork, 'sess-exact-pairs', { status: 'running', consumed: true, turn: 1 })
    assert.equal(marked.some(e => e.id === 'ex-plain-1'), false, 'exactSeq delivery adoption must NOT mark undelivered seq=1 pair-exchange delivered')
    assert.equal(marked.some(e => e.id === 'ex-receipt-2'), true, 'exactSeq delivery adoption must mark exactSeq=2 pair-exchange delivered')

    marked.length = 0
    rt.markWorkDeliveredPairs(runningWork, 0, 'sess-exact-pairs', { consumesInbox: true })
    assert.equal(marked.some(e => e.id === 'ex-plain-1'), false, 'direct markWorkDeliveredPairs(throughSeq=0) must NOT fall back to lastDeliveredSeq=1 in exactSeq mode')
    assert.equal(marked.some(e => e.id === 'ex-receipt-2'), true, 'direct markWorkDeliveredPairs must mark exactSeq=2')
    ctx.dispose()
  })

})
