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

    // Acking note seq 2 via `turn/user-message` must mark ONLY seq 2 read, leaving seq 1 unread!
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-fg-1',
      turn: 1,
      source: wakingDecision.messages[0].source,
    })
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
    assert.equal(rt.coordDb.listInbox(work.workId, { unreadOnly: true }).length, 0)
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
    const waitUntil = async (fn, timeoutMs = 2000) => {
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

})
