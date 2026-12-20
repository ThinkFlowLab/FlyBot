// Deterministic seeded chaos & invariant tests for the async coordination core (#2808).
//
// Exercises REAL `coordination-db.js` (SQLite WAL) + REAL `dsh-adapter.js` scheduler and
// level-triggered reconciler under randomized concurrent interleavings:
//   - multi-child delegations, direct results/answers, notes (zero-wake)
//   - non-call foreground waits (approval, user_question, secret, ask)
//   - async parked-to-running inbox transitions + parked-delivery adoption
//   - child completion / failure / abort / pause / resume / cancel
//   - session part rollover (`rebindSession`) and unresolvable/closed child sessions
//   - transient dispatch EIO failures and post-enqueue flush failures (`delivered=true`)
//   - dropped `ready` rows and mid-flight host crash/restart (wiping all in-memory state)
//
// Enforces 5 hard invariants after every seed:
//   1. Liveness (no starved waits, missing ready tokens, or stuck unread waking inbox)
//   2. Foreground non-blocking (call/ask/approval/user_question/secret waits never starve foreground results)
//   3. Honest delivery (every `delivered` pair-ledger entry matches a real dispatch covering its exact inbox seq on that session)
//   4. No cross-chat leak (closed/unresolvable/pending-bind child works never fall back to foreground)
//   5. Zero-wake note invariant & crash/restart convergence
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { install as installAdapter } from '../src/host/dsh-adapter.js'

const tempDirs = []
const openDbs = []
const cleanups = []

function makeHome(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dsb-chaos-${tag}-`))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()() } catch {}
  }
  while (openDbs.length > 0) {
    try { openDbs.pop().close() } catch {}
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true })
  }
})

// Mulberry32 deterministic PRNG so any failing seed reproduces identically via CHAOS_SEED.
function createRng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function createMockRuntime(db, { reconcileIntervalMs = 0, asyncQueueChance = 0, rng = () => 1 } = {}) {
  const disposeFns = []
  const sessions = new Map()
  const logicalToSession = new Map()
  const deliveredPairs = []
  const runningJobsBySession = new Map()
  const subagentsBySession = new Set()
  let adoptingLiveWork = false
  let seqCounter = 0

  const ensureSession = (sessionId) => {
    let s = sessions.get(sessionId)
    if (!s) {
      s = {
        id: sessionId,
        status: 'idle',
        events: [],
        dispatches: [],
        notes: [],
        nextTurnInbox: [],
        turn: 0,
        failNextDispatch: null,
        failNextFlush: null,
        idleResolvers: [],
      }
      sessions.set(sessionId, s)
    }
    return s
  }

  const startParkedMessage = (sessionId) => {
    const s = sessions.get(sessionId)
    if (!s || s.status === 'running' || s.nextTurnInbox.length === 0) return false
    const msg = s.nextTurnInbox.shift()
    s.status = 'running'
    s.turn += 1
    s.events.push({ type: 'turn/start', seq: ++seqCounter, data: { turn: s.turn } })
    s.events.push({ type: 'agent/inbox/spliced', seq: ++seqCounter, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } })
    s.events.push({ type: 'user/message', seq: ++seqCounter, data: { turn: s.turn, source: msg.source, message: msg } })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId,
      turn: s.turn,
      source: msg.source,
    })
    return true
  }

  const makeAgent = (sessionId) => {
    const s = ensureSession(sessionId)
    return {
      session: {
        id: sessionId,
        snapshotEvents: () => [...s.events],
      },
      get status() { return s.status },
      whenIdle() {
        if (s.status !== 'running') return Promise.resolve()
        return new Promise((resolve) => s.idleResolvers.push(resolve))
      },
      appendNote(msg, opts) {
        s.notes.push({ msg, opts })
        s.events.push({ type: 'agent/inbox/spliced', seq: ++seqCounter, data: { target: 'note', start: 0, removedCount: 0, inserted: [msg] } })
      },
      followup(msg, opts) {
        if (s.failNextDispatch) {
          const err = s.failNextDispatch
          s.failNextDispatch = null
          throw err
        }
        const entry = { ...msg, id: msg.id ?? `m-${++seqCounter}` }
        s.dispatches.push({ msg: entry, opts, mode: 'followup' })
        s.nextTurnInbox.push(entry)
        s.events.push({ type: 'agent/inbox/spliced', seq: ++seqCounter, data: { target: 'next-turn', start: s.nextTurnInbox.length - 1, removedCount: 0, inserted: [entry] } })
        // Model both immediate turn start and genuinely asynchronous parked-in-inbox transitions.
        if (s.status !== 'running' && rng() >= asyncQueueChance) {
          startParkedMessage(sessionId)
        }
      },
      steer(msg, opts) {
        return this.followup(msg, opts)
      },
      cancel() {
        if (s.status === 'running') {
          s.status = 'idle'
          const resolvers = s.idleResolvers.splice(0)
          for (const r of resolvers) r()
        }
      },
      inbox: {
        get nextStep() { return [] },
        get nextTurn() { return s.nextTurnInbox },
        remove(id) {
          const idx = s.nextTurnInbox.findIndex(m => m.id === id)
          if (idx >= 0) {
            s.nextTurnInbox.splice(idx, 1)
            return true
          }
          return false
        },
      },
    }
  }

  const completeTurn = (sessionId, { kind = 'completed', assistantText = 'ok', error } = {}) => {
    const s = sessions.get(sessionId)
    if (!s || s.status !== 'running') return false
    s.status = 'idle'
    const turn = s.turn
    if (kind === 'completed') {
      s.events.push({ type: 'assistant/message', seq: ++seqCounter, data: { turn, message: { content: [{ type: 'text', text: assistantText }] } } })
      s.events.push({ type: 'turn/end', seq: ++seqCounter, data: { turn, reason: { kind: 'completed' } } })
      rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId, turn, assistantText })
    } else if (kind === 'failed') {
      const errObj = error ?? { code: 'turn/failed', message: 'simulated failure' }
      s.events.push({ type: 'turn/end', seq: ++seqCounter, data: { turn, reason: { kind: 'error', error: errObj } } })
      rt.notifyTurnLifecycle({ type: 'turn/failed', sessionId, turn, error: errObj })
    } else if (kind === 'aborted') {
      s.events.push({ type: 'turn/end', seq: ++seqCounter, data: { turn, reason: { kind: 'aborted' } } })
      rt.notifyTurnLifecycle({ type: 'turn/aborted', sessionId, turn })
    } else if (kind === 'yielded') {
      s.events.push({ type: 'turn/end', seq: ++seqCounter, data: { turn, reason: { kind: 'yielded' } } })
      rt.notifyTurnLifecycle({ type: 'turn/yielded', sessionId, turn })
    }
    const resolvers = s.idleResolvers.splice(0)
    for (const r of resolvers) r()
    return true
  }

  const ctx = {
    on() {
      return () => {}
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposeFns.push(cleanup)
    },
    get(name) {
      if (name === 'agents') {
        return {
          get(sid) {
            const s = sessions.get(sid)
            return s ? makeAgent(sid) : undefined
          },
        }
      }
      if (name === 'sessions') {
        return {
          get(sid) {
            const s = sessions.get(sid)
            return s ? { id: sid, snapshotEvents: () => [...s.events] } : undefined
          },
        }
      }
      return undefined
    },
    sessions: {
      async flush(session) {
        const s = sessions.get(session?.id)
        if (s?.failNextFlush) {
          const err = s.failNextFlush
          s.failNextFlush = null
          throw err
        }
      },
    },
  }

  const rt = {
    ctx,
    coordDb: db,
    existingCoordDb: () => db,
    schedulerRetryInitialMs: 15,
    schedulerRetryMaxMs: 40,
    schedulerReconcileIntervalMs: reconcileIntervalMs,
    readOnly: () => undefined,
    warn: () => {},
    botOf: id => ({ id, name: id }),
    runningJobs: sid => runningJobsBySession.get(sid) ?? [],
    hasSubagents: sid => subagentsBySession.has(sid),
    isAdoptingLiveWork: () => adoptingLiveWork,
    resolveLogicalSession: addr => logicalToSession.get(addr),
    async resolveAgent(sessionId) {
      if (!sessions.has(sessionId)) {
        const err = new Error(`Session ${sessionId} not found`)
        err.code = 'session/not-found'
        throw err
      }
      return makeAgent(sessionId)
    },
    markPairExchangeDelivered(entry) {
      deliveredPairs.push(entry)
    },
  }

  installAdapter(rt)
  const dispose = () => {
    while (disposeFns.length > 0) {
      try { disposeFns.pop()() } catch {}
    }
  }
  cleanups.push(dispose)

  return {
    rt,
    sessions,
    logicalToSession,
    ensureSession,
    startParkedMessage,
    completeTurn,
    deliveredPairs,
    runningJobsBySession,
    subagentsBySession,
    setAdoptingLiveWork: (v) => { adoptingLiveWork = Boolean(v) },
    dispose,
  }
}

function assertHardInvariants(db, { foregroundSessions, deliveredPairs, allSessions }) {
  const works = db.listWorks({ limit: 500 })
  const readyIds = new Set(db.peekReady({ limit: 500 }).map(r => r.workId))

  for (const w of works) {
    const unreadWaking = db.listInbox(w.workId, { unreadOnly: true, includeNotes: false, limit: 200 })
    const openWaits = db.listWaits({ workId: w.workId, status: 'open' })
    const openRequired = openWaits.filter(wt => wt.required)

    // Invariant 1a: no queued work without a ready token
    if (w.status === 'queued') {
      assert.ok(readyIds.has(w.workId), `Invariant 1a violated: queued work ${w.workId} missing ready row`)
    }
    // Invariant 1b: no waiting work with zero open required waits
    if (w.status === 'waiting') {
      assert.ok(openRequired.length > 0, `Invariant 1b violated: waiting work ${w.workId} has 0 open required waits`)
    }
    // Invariant 1c/2: no idle/waiting foreground work with unread waking inbox
    if (w.kind === 'foreground' && (w.status === 'idle' || w.status === 'waiting')) {
      assert.equal(unreadWaking.length, 0, `Invariant 1c/2 violated: foreground ${w.workId} (${w.status}) has ${unreadWaking.length} unread waking messages`)
    }
    // Invariant 1d: no stale required call wait pointing to a terminal child
    for (const wt of openRequired) {
      if (wt.kind === 'call' && wt.targetWorkId) {
        const target = db.getWork(wt.targetWorkId)
        assert.ok(
          target && target.status !== 'done' && target.status !== 'failed' && target.status !== 'stopped',
          `Invariant 1d violated: ${w.workId} holds open required call wait ${wt.waitId} on terminal/missing child ${wt.targetWorkId} (${target?.status})`,
        )
      }
    }
  }

  // Invariant 3: Honest delivery — every delivered pair exchange entry must correlate with
  // a real session dispatch on `pair.sessionId` whose `(coordWorkId, coordThroughSeq)` covers
  // the exact inbox row for that `pair.id` (not merely "some unrelated dispatch on that session").
  const maxDispatchedSeqBySessionWork = new Map() // `${sessionId}\0${workId}` -> max coordThroughSeq
  for (const [sid, s] of allSessions.entries()) {
    for (const d of s.dispatches) {
      const src = d.msg?.source
      if (typeof src?.coordWorkId === 'string' && Number.isInteger(src?.coordThroughSeq)) {
        const key = `${sid}\0${src.coordWorkId}`
        const prev = maxDispatchedSeqBySessionWork.get(key) ?? 0
        if (src.coordThroughSeq > prev) maxDispatchedSeqBySessionWork.set(key, src.coordThroughSeq)
      }
    }
  }
  const inboxRowsByWork = new Map()
  for (const w of works) {
    inboxRowsByWork.set(w.workId, db.listInbox(w.workId, { unreadOnly: false, includeNotes: false, limit: 500 }))
  }
  for (const pair of deliveredPairs) {
    assert.ok(
      typeof pair.sessionId === 'string' && allSessions.has(pair.sessionId),
      `Invariant 3 violated: pair exchange ${pair.id} has unknown sessionId ${pair.sessionId}`,
    )
    const targetWorkId = pair.work
    const rows = targetWorkId ? (inboxRowsByWork.get(targetWorkId) ?? []) : []
    const matchedRow = rows.find((row) => {
      if (row.payload?.pairExchange?.id === pair.id) return true
      if (pair.id.startsWith('reply:') && row.kind === 'result') {
        const expected = pair.id.slice('reply:'.length)
        return row.callId === expected || row.payload?.replyTo === expected
      }
      return false
    })
    assert.ok(
      matchedRow !== undefined,
      `Invariant 3 violated: pair exchange ${pair.id} (work=${targetWorkId}) has no backing inbox row`,
    )
    const maxSeq = maxDispatchedSeqBySessionWork.get(`${pair.sessionId}\0${targetWorkId}`) ?? 0
    assert.ok(
      maxSeq >= matchedRow.seq,
      `Invariant 3 violated: pair exchange ${pair.id} (work=${targetWorkId}, seq=${matchedRow.seq}) marked delivered on ${pair.sessionId}, but max dispatched coordThroughSeq for that work on that session is ${maxSeq}`,
    )
  }

  // Invariant 4: No cross-chat leak — foreground sessions never receive a non-foreground child work's request.
  for (const fgSid of foregroundSessions) {
    const s = allSessions.get(fgSid)
    if (!s) continue
    for (const d of s.dispatches) {
      const workId = d.msg?.source?.coordWorkId
      if (workId) {
        const w = db.getWork(workId)
        if (w) {
          assert.equal(
            w.kind,
            'foreground',
            `Invariant 4 violated: non-foreground work ${workId} (${w.kind}) leaked into foreground session ${fgSid}`,
          )
        }
      }
    }
  }
}

describe('Coordination core stabilization & seeded chaos invariants (#2808)', () => {
  it('foreground receiveMessage(result/answer) and reconciler wake uniformly across all wait kinds (call, ask, approval, user_question, secret)', () => {
    for (const waitKind of ['call', 'ask', 'approval', 'user_question', 'secret']) {
      const home = makeHome(`fg-nonblock-${waitKind}`)
      const db = openCoordinationDb({ home })
      openDbs.push(db)

      const { work: fg } = db.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' })
      if (waitKind === 'call') {
        const { work: child } = db.createWork({
          workId: 'task:sibling',
          botId: 'worker-a',
          kind: 'task',
          logicalAddress: 'task:sibling',
          sessionId: 'sess-a',
        })
        db.createCall({
          parentWorkId: fg.workId,
          childWorkId: child.workId,
          callerBotId: 'main',
          calleeBotId: 'worker-a',
          required: true,
        })
      } else {
        db.addWait({
          workId: fg.workId,
          kind: waitKind,
          targetId: `${waitKind}:open-1`,
          required: true,
        })
      }

      // Direct result arriving for foreground must wake immediately despite open wait of any kind.
      const res = db.receiveMessage({
        workId: fg.workId,
        kind: 'result',
        senderBotId: 'worker-b',
        bodyPreview: `Result alongside ${waitKind} wait`,
        wake: true,
      })
      assert.equal(res.readyEnqueued, true, `receiveMessage(result) blocked by foreground ${waitKind} wait`)
      assert.equal(db.getWork(fg.workId).status, 'queued')

      // Claim & yield back to waiting, then persist a missed-wake result and verify reconciler heals it too.
      const claim = db.claimReady({ workId: fg.workId })
      db.yieldWork({
        workId: fg.workId,
        claimToken: claim.claimToken,
        ackThroughSeq: claim.claimedInboxSeq,
        expectedRevision: claim.claimedRevision,
        expectedInboxSeq: claim.claimedInboxSeq,
      })
      assert.equal(db.getWork(fg.workId).status, 'waiting', `foreground with open ${waitKind} wait and no unread inbox stays waiting`)

      db.receiveMessage({
        workId: fg.workId,
        kind: 'answer',
        senderBotId: 'worker-c',
        bodyPreview: `Missed-wake answer alongside ${waitKind} wait`,
        wake: false,
      })
      const healed = db.reconcileRuntimeInvariants({ reason: `test_${waitKind}` })
      assert.ok(healed.swept >= 1, `reconcileRuntimeInvariants failed to heal unread foreground answer behind ${waitKind} wait`)
      assert.equal(db.getWork(fg.workId).status, 'queued')
    }
  })

  it('reconcileRuntimeInvariants skips works reserved with pendingSessionBind until atomic bind+enqueue', async () => {
    const home = makeHome('pending-session-bind')
    const db = openCoordinationDb({ home })
    openDbs.push(db)

    const env = createMockRuntime(db, { reconcileIntervalMs: 0 })
    env.ensureSession('sess-fg-callee')
    env.ensureSession('sess-dedicated-bg')
    env.logicalToSession.set('foreground:callee', 'sess-fg-callee')

    const { work: callerFg } = db.ensureForegroundWork({ botId: 'caller', sessionId: 'sess-fg-caller' })
    const { work: child } = db.createWork({
      workId: 'task:handoff-1',
      botId: 'callee',
      kind: 'task',
      logicalAddress: 'task:handoff-1',
      meta: { pendingSessionBind: true },
    })
    db.createCall({
      parentWorkId: callerFg.workId,
      childWorkId: child.workId,
      callerBotId: 'caller',
      calleeBotId: 'callee',
      initialMessage: {
        bodyPreview: 'Busy bot handoff request',
        wake: false,
      },
    })

    // Periodic runtime reconciliation while dedicated session is still opening MUST NOT wake or dispatch it.
    const duringBind = env.rt.reconcileScheduler({ reason: 'periodic_reconcile' })
    assert.equal(duringBind.swept, 0)
    assert.equal(db.getWork(child.workId).status, 'idle')
    assert.equal(db.peekReady({ botId: 'callee' }).length, 0)
    assert.equal(env.sessions.get('sess-fg-callee').dispatches.length, 0)

    // Once dedicated session is created, atomic rebindSession(..., { enqueue: true }) binds & dispatches ONCE.
    env.logicalToSession.set('task:handoff-1', 'sess-dedicated-bg')
    db.rebindSession(child.workId, 'sess-dedicated-bg', { enqueue: true, reason: 'bot_handoff_bound' })
    assert.equal(db.getWork(child.workId).meta?.pendingSessionBind, undefined)
    await env.rt.kickScheduler()

    assert.equal(env.sessions.get('sess-fg-callee').dispatches.length, 0, 'handoff must never leak into foreground chat')
    assert.equal(env.sessions.get('sess-dedicated-bg').dispatches.length, 1, 'handoff must dispatch exactly once to dedicated session')
  })

  it('startup recovery binds pendingSessionBind delegations interrupted by crash instead of failing them as unresolvable', async () => {
    const home = makeHome('restart-pending-bind')
    const db = openCoordinationDb({ home })
    openDbs.push(db)

    const env = createMockRuntime(db, { reconcileIntervalMs: 0 })
    env.ensureSession('sess-fg-callee')
    env.logicalToSession.set('foreground:callee', 'sess-fg-callee')

    const { work: callerFg } = db.ensureForegroundWork({ botId: 'caller', sessionId: 'sess-fg-caller' })
    const { work: child } = db.createWork({
      workId: 'task:crashed-bind',
      botId: 'callee',
      kind: 'task',
      logicalAddress: 'task:crashed-bind',
      meta: { pendingSessionBind: true },
    })
    db.createCall({
      parentWorkId: callerFg.workId,
      childWorkId: child.workId,
      callerBotId: 'caller',
      calleeBotId: 'callee',
      initialMessage: { bodyPreview: 'Interrupted before session bind', wake: false },
    })

    // Simulate boot recovery binding unbound pendingSessionBind work to callee's idle chat session.
    const pendingBinds = db.listWorks({ limit: null }).filter(w =>
      w && !['done', 'failed', 'stopped'].includes(w.status) && w.meta?.pendingSessionBind === true && !w.sessionId
    )
    assert.equal(pendingBinds.length, 1)
    db.rebindSession(pendingBinds[0].workId, 'sess-fg-callee', { enqueue: true, reason: 'restart_pending_bind_recovered' })
    db.sweepStarvedWaitingWorks({ reason: 'startup_invariant_sweep' })
    await env.rt.kickScheduler()

    assert.equal(env.sessions.get('sess-fg-callee').dispatches.length, 1)
    assert.notEqual(db.getWork(child.workId).status, 'failed')
  })

  it('reconcileScheduler does not spin waiting non-foreground works that have active DSH runningJobs or subagents', async () => {
    const home = makeHome('external-wait-skip')
    const db = openCoordinationDb({ home })
    openDbs.push(db)

    const env = createMockRuntime(db, { reconcileIntervalMs: 0 })
    env.ensureSession('sess-bg-job')
    env.logicalToSession.set('task:bg-job', 'sess-bg-job')

    db.createWork({
      workId: 'task:bg-job',
      botId: 'worker-1',
      kind: 'task',
      logicalAddress: 'task:bg-job',
      status: 'waiting',
      sessionId: 'sess-bg-job',
    })

    // Active DSH background shell job on sess-bg-job: reconciler must NOT unstarve into "(continue work)" loop.
    env.runningJobsBySession.set('sess-bg-job', [{ id: 'job-1' }])
    const whileJob = env.rt.reconcileScheduler({ reason: 'periodic_reconcile' })
    assert.equal(whileJob.swept, 0)
    assert.equal(db.getWork('task:bg-job').status, 'waiting')
    assert.equal(env.sessions.get('sess-bg-job').dispatches.length, 0)

    // Active subagent on sess-bg-job: still skipped.
    env.runningJobsBySession.delete('sess-bg-job')
    env.subagentsBySession.add('sess-bg-job')
    const whileSub = env.rt.reconcileScheduler({ reason: 'periodic_reconcile' })
    assert.equal(whileSub.swept, 0)
    assert.equal(db.getWork('task:bg-job').status, 'waiting')

    // Once both jobs and subagents finish, if the work is genuinely stranded in `waiting`, reconciler heals it.
    env.subagentsBySession.delete('sess-bg-job')
    const afterDone = env.rt.reconcileScheduler({ reason: 'periodic_reconcile', kick: false })
    assert.equal(afterDone.swept, 1)
    assert.equal(db.getWork('task:bg-job').status, 'queued')
  })

  it('reconcileRuntimeInvariants cancels stale required call waits on idle foreground works and wakes unread results', () => {
    const home = makeHome('idle-stale-wait')
    const db = openCoordinationDb({ home })
    openDbs.push(db)

    const { work: fg } = db.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' })
    const { work: child } = db.createWork({
      workId: 'task:dead',
      botId: 'worker-dead',
      kind: 'task',
      logicalAddress: 'task:dead',
      sessionId: 'sess-dead',
    })
    const { wait } = db.createCall({
      parentWorkId: fg.workId,
      childWorkId: child.workId,
      callerBotId: 'main',
      calleeBotId: 'worker-dead',
      required: true,
    })
    // Simulate terminal child whose parent wait was left behind while parent remained `idle`.
    const raw = new DatabaseSync(db.path)
    try {
      raw.prepare("UPDATE works SET status = 'failed', finished_at = ? WHERE work_id = ?").run(Date.now(), child.workId)
      raw.prepare("UPDATE works SET status = 'idle' WHERE work_id = ?").run(fg.workId)
    } finally {
      raw.close()
    }
    db.receiveMessage({
      workId: fg.workId,
      kind: 'result',
      senderBotId: 'worker-other',
      bodyPreview: 'Result waiting for pickup',
      wake: false, // simulate unread inbox row whose wakeup was missed
    })

    const healed = db.reconcileRuntimeInvariants({ reason: 'test_runtime_reconcile' })
    assert.ok(healed.cancelledWaits >= 1)
    assert.equal(db.listWaits({ workId: fg.workId, status: 'open' }).find(w => w.waitId === wait.waitId), undefined)
    assert.equal(db.getWork(fg.workId).status, 'queued')
    assert.ok(db.peekReady({ botId: 'main' }).some(r => r.workId === fg.workId))
  })

  it('level-triggered periodic reconciler gates on startup adoption and heals missing ready tokens afterwards', async () => {
    const home = makeHome('periodic-reconcile')
    const db = openCoordinationDb({ home })
    openDbs.push(db)

    const env = createMockRuntime(db, { reconcileIntervalMs: 50 })
    env.ensureSession('sess-main')
    env.logicalToSession.set('foreground:main', 'sess-main')

    const { work: fg } = db.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' })
    // Arm the adapter once so periodic reconciliation timer is running while ready is empty.
    await env.rt.kickScheduler()

    // While startup adoption is in flight, periodic timer must stay idle.
    env.setAdoptingLiveWork(true)
    db.receiveMessage({
      workId: fg.workId,
      kind: 'result',
      senderBotId: 'worker-x',
      bodyPreview: 'Recover me via periodic reconcile',
      wake: true,
    })
    const raw = new DatabaseSync(db.path)
    try {
      raw.prepare('DELETE FROM ready WHERE work_id = ?').run(fg.workId)
    } finally {
      raw.close()
    }
    assert.equal(db.peekReady({ limit: 5 }).length, 0)
    await new Promise(r => setTimeout(r, 120))
    assert.equal(env.sessions.get('sess-main').dispatches.length, 0, 'periodic reconcile must wait for startup adoption')

    // Once adoption completes, periodic reconciler heals & dispatches without any manual kickScheduler.
    env.setAdoptingLiveWork(false)
    const deadline = Date.now() + 1500
    while (Date.now() < deadline && env.sessions.get('sess-main').dispatches.length === 0) {
      await new Promise(r => setTimeout(r, 25))
    }
    assert.equal(env.sessions.get('sess-main').dispatches.length, 1)
    env.completeTurn('sess-main')
    assert.equal(db.getWork(fg.workId).status, 'idle')
  })

  it('adoptActiveDelivery fails closed to needs_verification (without deadlock or duplicate key) when parked message vanished from live inbox', async () => {
    const home = makeHome('adopt-vanished-parked')
    const db = openCoordinationDb({ home })
    openDbs.push(db)

    const env = createMockRuntime(db, { reconcileIntervalMs: 0 })
    const s = env.ensureSession('sess-w1')
    env.ensureSession('sess-parent')
    env.logicalToSession.set('task:w1', 'sess-w1')
    env.logicalToSession.set('task:parent', 'sess-parent')

    const { work: parent } = db.createWork({
      workId: 'task:parent',
      botId: 'lead',
      kind: 'task',
      logicalAddress: 'task:parent',
      status: 'waiting',
      sessionId: 'sess-parent',
    })
    db.createWork({
      workId: 'task:w1',
      botId: 'worker-1',
      kind: 'task',
      logicalAddress: 'task:w1',
      parentWorkId: parent.workId,
      sessionId: 'sess-w1',
    })
    db.createCall({
      parentWorkId: parent.workId,
      childWorkId: 'task:w1',
      callerBotId: 'lead',
      calleeBotId: 'worker-1',
      initialMessage: { bodyPreview: 'Do work' },
    })
    // Parent also holds an unread sibling result waiting behind task:w1.
    db.receiveMessage({
      workId: parent.workId,
      kind: 'result',
      senderBotId: 'worker-2',
      bodyPreview: 'Sibling result ready',
      wake: false,
    })

    const claim = db.claimReady({ workId: 'task:w1' })
    const { deliveryKey } = db.beginDeliveryAttempt({
      workId: 'task:w1',
      claimToken: claim.claimToken,
      throughSeq: claim.claimedInboxSeq,
      sessionId: 'sess-w1',
    })
    // Cold event log shows the message was spliced into next-turn, yet live agent is idle with an empty inbox.
    s.events.push({
      type: 'agent/inbox/spliced',
      seq: 1,
      data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'm1', source: { idempotencyKey: deliveryKey } }] },
    })

    const res = await env.rt.adoptActiveDelivery(db.getWork('task:w1'), 'sess-w1', { status: 'queued', idempotencyKey: deliveryKey })
    assert.equal(res.adopted, false)
    assert.equal(env.rt.hasActiveWorkClaim('task:w1'), false, 'must not leave dead activeClaim behind')
    const after = db.getWork('task:w1')
    assert.equal(after.status, 'needs_verification', 'must fail closed instead of minting a duplicate delivery key')
    assert.equal(after.pauseReason, 'parked_delivery_missing_from_inbox')
    assert.equal(after.activeDeliveryKey, deliveryKey, 'original contested deliveryKey stays preserved for audit')
    // Waiting parent with unread sibling result is immediately unblocked and dispatched.
    assert.ok(res.paused?.wokenParents?.includes(parent.workId))
    await env.rt.kickScheduler()
    assert.equal(env.sessions.get('sess-parent').dispatches.length, 1)
  })

  it('seeded chaos interleaving & crash-restart fuzz suite preserves all 5 hard invariants', async () => {
    const forcedSeed = process.env.CHAOS_SEED ? Number(process.env.CHAOS_SEED) : undefined
    const seeds = Number.isInteger(forcedSeed)
      ? [forcedSeed]
      : Array.from({ length: 24 }, (_, idx) => 280800 + idx)

    for (const seed of seeds) {
      const rng = createRng(seed)
      const home = makeHome(`seed-${seed}`)
      let db = openCoordinationDb({ home })
      openDbs.push(db)

      let env = createMockRuntime(db, { reconcileIntervalMs: 0, asyncQueueChance: 0.35, rng })
      const foregroundSessions = new Set(['sess-fg-main'])
      const fgAddr = 'foreground:main'
      let fgSessionCounter = 0
      env.ensureSession('sess-fg-main')
      env.logicalToSession.set(fgAddr, 'sess-fg-main')
      const { work: fg } = db.ensureForegroundWork({ botId: 'main', sessionId: 'sess-fg-main' })

      const childIds = []
      const fgNonCallWaits = []
      let childSeq = 0
      let noteCount = 0
      let waitSeq = 0

      const steps = 46
      for (let step = 0; step < steps; step += 1) {
        const roll = rng()

        if (roll < 0.20) {
          // Spawn a delegated child work + call + required wait on foreground (or an active child)
          childSeq += 1
          const wid = `task:c${childSeq}`
          const botId = `worker-${(childSeq % 3) + 1}`
          const sid = `sess-c${childSeq}`
          const unresolvable = rng() < 0.12
          if (!unresolvable) {
            env.ensureSession(sid)
            env.logicalToSession.set(wid, sid)
          }
          db.createWork({
            workId: wid,
            botId,
            kind: 'task',
            logicalAddress: wid,
            sessionId: unresolvable ? undefined : sid,
          })
          const liveParents = [fg.workId, ...childIds.filter(id => {
            const w = db.getWork(id)
            return w && !['done', 'failed', 'stopped', 'paused', 'needs_verification'].includes(w.status)
          })]
          const parentId = rng() < 0.72 ? fg.workId : liveParents[Math.floor(rng() * liveParents.length)]
          try {
            db.createCall({
              parentWorkId: parentId,
              childWorkId: wid,
              callerBotId: parentId === fg.workId ? 'main' : db.getWork(parentId).botId,
              calleeBotId: botId,
              required: true,
              initialMessage: {
                bodyPreview: `Step ${step} work ${wid}`,
                payload: {
                  pairExchange: { id: `req:${wid}`, from: 'main', to: botId, work: wid },
                },
              },
            })
            childIds.push(wid)
          } catch {
            // Cycle or terminal parent is valid rejection.
          }
          if (rng() < 0.75) await env.rt.kickScheduler()
        } else if (roll < 0.34) {
          // Progress an asynchronously parked inbox entry to running
          const parkedSessions = [...env.sessions.values()].filter(s => s.status !== 'running' && s.nextTurnInbox.length > 0)
          if (parkedSessions.length > 0) {
            const picked = parkedSessions[Math.floor(rng() * parkedSessions.length)]
            env.startParkedMessage(picked.id)
          }
        } else if (roll < 0.50) {
          // Complete / fail / abort a currently running session turn
          const running = [...env.sessions.values()].filter(s => s.status === 'running')
          if (running.length > 0) {
            const picked = running[Math.floor(rng() * running.length)]
            const modeRoll = rng()
            const kind = modeRoll < 0.72 ? 'completed' : modeRoll < 0.88 ? 'failed' : 'aborted'
            env.completeTurn(picked.id, { kind, assistantText: `done:${picked.id}:${step}` })
            await env.rt.kickScheduler()
          }
        } else if (roll < 0.60) {
          // Open or resolve a non-call foreground wait (`approval`, `user_question`, `secret`, `ask`)
          const waitKinds = ['approval', 'user_question', 'secret', 'ask']
          if (fgNonCallWaits.length > 0 && rng() < 0.5) {
            const wid = fgNonCallWaits.shift()
            db.resolveWait({ waitId: wid, status: 'resolved', resolution: { ok: true }, wake: false })
          } else {
            waitSeq += 1
            const kind = waitKinds[Math.floor(rng() * waitKinds.length)]
            const created = db.addWait({
              workId: fg.workId,
              kind,
              targetId: `${kind}:chaos-${waitSeq}`,
              required: true,
            })
            fgNonCallWaits.push(created.wait.waitId)
          }
        } else if (roll < 0.70) {
          // Pause, resume, or cancel a random live child work
          const active = childIds.filter(id => {
            const w = db.getWork(id)
            return w && !['done', 'failed', 'stopped'].includes(w.status)
          })
          if (active.length > 0) {
            const cid = active[Math.floor(rng() * active.length)]
            const w = db.getWork(cid)
            const act = rng()
            if (act < 0.35 && (w.status === 'paused' || w.status === 'needs_verification')) {
              db.resumeWork(cid, { resumeChain: false })
              await env.rt.kickScheduler()
            } else if (act < 0.68 && w.status !== 'paused') {
              db.pauseWork(cid, { reason: 'chaos_pause' })
              await env.rt.kickScheduler()
            } else {
              await env.rt.abortWorkExecution(cid, { reason: 'chaos_cancel' })
            }
          }
        } else if (roll < 0.77) {
          // Zero-wake note_bot on foreground: must never wake an idle work alone
          const beforeStatus = db.getWork(fg.workId).status
          const beforeReady = db.peekReady({ botId: 'main' }).some(r => r.workId === fg.workId)
          noteCount += 1
          db.receiveMessage({
            workId: fg.workId,
            kind: 'note',
            senderBotId: 'worker-note',
            bodyPreview: `Silent note #${noteCount}`,
          })
          if (beforeStatus === 'idle' && !beforeReady) {
            assert.equal(db.getWork(fg.workId).status, 'idle', `Seed ${seed}: note woke idle foreground`)
            assert.equal(db.peekReady({ botId: 'main' }).some(r => r.workId === fg.workId), false, `Seed ${seed}: note enqueued ready`)
          }
        } else if (roll < 0.84) {
          // Foreground part rollover (`rebindSession`) mid-flight
          fgSessionCounter += 1
          const nextSid = `sess-fg-main-p${fgSessionCounter}`
          foregroundSessions.add(nextSid)
          env.ensureSession(nextSid)
          env.logicalToSession.set(fgAddr, nextSid)
          db.rebindSession(fg.workId, nextSid)
        } else if (roll < 0.92) {
          // Fault injection: transient EIO dispatch error, post-enqueue flush error, or dropped ready row
          const fault = rng()
          if (fault < 0.35) {
            const targetSid = env.logicalToSession.get(fgAddr)
            const err = new Error('transient EIO')
            err.code = 'EIO'
            env.sessions.get(targetSid).failNextDispatch = err
          } else if (fault < 0.68) {
            const targetSid = env.logicalToSession.get(fgAddr)
            const err = new Error('flush failed after enqueue')
            err.code = 'EIO'
            env.sessions.get(targetSid).failNextFlush = err
          } else {
            const raw = new DatabaseSync(db.path)
            try {
              raw.prepare("DELETE FROM ready WHERE work_id IN (SELECT work_id FROM works WHERE status = 'queued' LIMIT 1)").run()
            } finally {
              raw.close()
            }
          }
          await env.rt.kickScheduler()
        } else {
          // Mid-flight host crash & restart: wipe ALL in-memory state (`activeClaims`, maps, timers)
          // while preserving durable session events + parked inbox items (reconstructed from JSONL),
          // reopen SQLite from disk, and run boot recovery + reconciler!
          const savedSessions = env.sessions
          const savedLogical = env.logicalToSession
          const savedPairs = env.deliveredPairs
          env.dispose()
          db.close()

          db = openCoordinationDb({ home })
          openDbs.push(db)
          env = createMockRuntime(db, { reconcileIntervalMs: 0, asyncQueueChance: 0.35, rng })
          for (const [k, v] of savedSessions) {
            v.status = 'idle'
            v.failNextDispatch = null
            v.failNextFlush = null
            v.idleResolvers.length = 0
            env.sessions.set(k, v)
          }
          for (const [k, v] of savedLogical) env.logicalToSession.set(k, v)
          for (const p of savedPairs) env.deliveredPairs.push(p)

          for (const w of db.listWorks({ limit: 500 })) {
            if (w.status === 'running') {
              const sid = w.sessionId ?? env.logicalToSession.get(w.logicalAddress)
              const st = sid && env.sessions.has(sid)
                ? await env.rt.queryDeliveryStatus(sid, { idempotencyKey: w.activeDeliveryKey })
                : { status: 'not_found' }
              if (st.status === 'running') {
                db.requeueInterruptedWork(w.workId, { reason: 'chaos_restart_interrupted' })
              } else if (st.status === 'queued') {
                await env.rt.adoptActiveDelivery(w, sid, st)
              } else {
                db.reconcileDeliveryStatus({ workId: w.workId, deliveryStatus: st })
              }
            }
          }
          db.sweepStarvedWaitingWorks({ reason: 'chaos_restart_sweep' })
          env.rt.reconcileScheduler({ reason: 'chaos_restart_reconcile' })
          await env.rt.kickScheduler()
        }
      }

      // Final convergence drain: resolve open test non-call waits, unpause paused works,
      // start any parked inbox turns, finish live turns, and reconcile until quiescent.
      while (fgNonCallWaits.length > 0) {
        const wid = fgNonCallWaits.shift()
        db.resolveWait({ waitId: wid, status: 'resolved', resolution: { drained: true }, wake: false })
      }
      for (const w of db.listWorks({ limit: 500 })) {
        if (w.status === 'paused' || w.status === 'needs_verification') {
          db.resumeWork(w.workId, { resumeChain: false })
        }
      }
      for (let tick = 0; tick < 100; tick += 1) {
        env.rt.reconcileScheduler({ reason: 'chaos_drain' })
        await env.rt.kickScheduler()
        let progressed = false
        for (const s of env.sessions.values()) {
          if (s.status !== 'running' && s.nextTurnInbox.length > 0) {
            if (env.startParkedMessage(s.id)) progressed = true
          }
          if (s.status === 'running') {
            env.completeTurn(s.id, { kind: 'completed', assistantText: `drain:${s.id}:${tick}` })
            progressed = true
          }
        }
        await env.rt.kickScheduler()
        if (!progressed && db.peekReady({ limit: 1 }).length === 0) {
          const swept = env.rt.reconcileScheduler({ reason: 'chaos_drain_verify' })
          if (swept.swept === 0 && !swept.hasReady) break
        }
      }

      assertHardInvariants(db, {
        foregroundSessions,
        deliveredPairs: env.deliveredPairs,
        allSessions: env.sessions,
      })

      for (const cid of childIds) {
        const cw = db.getWork(cid)
        if (!['done', 'failed', 'stopped'].includes(cw.status)) {
          const sess = cw.sessionId ? env.sessions.get(cw.sessionId) : undefined
          assert.fail(
            `Seed ${seed}: child ${cid} failed to converge to terminal status (stuck at ${cw.status}, `
            + `session=${cw.sessionId}, sessStatus=${sess?.status}, activeClaim=${env.rt.hasActiveWorkClaim(cid)}, `
            + `deliveryKey=${cw.activeDeliveryKey}, unread=${db.listInbox(cid, { unreadOnly: true }).length}, `
            + `waits=${db.listWaits({ workId: cid, status: 'open' }).length})`,
          )
        }
      }
      assert.equal(db.getWork(fg.workId).status, 'idle', `Seed ${seed}: foreground did not converge to idle`)
    }
  })
})
