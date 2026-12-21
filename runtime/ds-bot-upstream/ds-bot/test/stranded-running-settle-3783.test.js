// Regression & concurrency tests for #3783:
// Stranded `running` delegated work whose DSH turn already finished/failed/aborted
// after consuming its delivery batch (missing live `turn/end`) must settle via
// `reconcileDeliveryStatus({ autoSettle: true })`, release claims, emit `workSettled`,
// and wake its parent Bot — while strictly protecting external waits, `yielded` turns,
// concurrent claim changes, write-lease loss, and group-relay works.
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { install as installCoordDb } from '../src/host/coordination-db.js'
import { install as installAdapter } from '../src/host/dsh-adapter.js'
import { install as installDelivery } from '../src/host/delivery.js'
import { install as installHandoffs } from '../src/host/handoffs.js'
import { install as installLedger } from '../src/host/ledger.js'
import { textOf } from '../src/host/text.js'

const tempDirs = []
const activeEnvs = []

function makeHome(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dsb-3783-${tag}-`))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop()
    try { await env.rt?.ledger?.flush?.() } catch {}
    try { env.rt?.coordDb?.close?.() } catch {}
    try { env.ctx?.dispose?.() } catch {}
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true, maxRetries: 5 })
  }
})

async function waitUntil(predicate, timeoutMs = 4_000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await new Promise(r => setTimeout(r, intervalMs))
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`)
}

function makeFakeAgent(sessionId, { status = 'idle', events } = {}) {
  const followups = []
  const sessionEvents = Array.isArray(events) ? events : []
  return {
    id: sessionId,
    status,
    session: {
      id: sessionId,
      events: sessionEvents,
      snapshotEvents: () => sessionEvents.map((ev, idx) => ({ seq: idx + 1, ...ev })),
    },
    inbox: { nextStep: [], nextTurn: [], remove: () => false },
    capabilities: { zeroWakeNote: false },
    followup(msg, opts) { followups.push({ msg, opts }) },
    steer(msg, opts) { followups.push({ msg, opts, steer: true }) },
    whenIdle: () => Promise.resolve(),
    followups,
  }
}

function makeFakeCtx(agentsMap) {
  const cleanups = []
  return {
    sessionController: {
      capabilities: {},
      async resolveAgent(id) {
        const agent = agentsMap.get(id)
        return agent ? { agent } : { error: { code: 'session/not-found', message: `missing ${id}` } }
      },
    },
    sessions: { async flush() {} },
    tools: { guard: () => () => {} },
    on() { return () => {} },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => cleanup?.()
    },
    get(service) {
      if (service === 'agents') {
        return { get: id => agentsMap.get(id), list: () => [...agentsMap.values()] }
      }
      return undefined
    },
    dispose() {
      while (cleanups.length > 0) cleanups.pop()()
    },
  }
}

function makeHostStub(tag, { bots, agentsMap, withHandoffs = true, writeLease } = {}) {
  const home = makeHome(tag)
  const ctx = makeFakeCtx(agentsMap)
  const state = { bots, rooms: {}, exchanges: [], works: {}, questions: {}, views: {}, switching: {} }
  const deliveredPairs = []
  const warnings = []
  const rt = {
    ctx,
    home,
    state,
    live: new Map(),
    teamTools: [],
    chatOwners: new Map(Object.values(bots).map(b => [b.sessionId, b.id])),
    groupOwners: new Map(),
    taskOwners: new Map(),
    pastOwners: new Map(),
    schedulerReconcileIntervalMs: 0,
    schedulerRetryInitialMs: 30,
    schedulerRetryMaxMs: 100,
    botOf: id => state.bots[id],
    bots: () => Object.values(state.bots),
    findBot: name => Object.values(state.bots).find(b => b.name === name || b.id === name),
    isMain: id => state.bots[id]?.role === 'main',
    isBotSession: sid => rt.chatOwners.has(sid),
    chatOf: id => state.bots[id]?.sessionId ?? id,
    roomOf: id => state.rooms[id],
    roomsOf: () => [],
    groupSessionsOf: () => [],
    ensureCapabilities: async () => {},
    shouldSpawnPeerTask: () => false,
    selfOf: sid => Object.values(state.bots).find(b => b.sessionId === sid || b.id === sid)?.id,
    readOnly: () => undefined,
    load: async () => {},
    save: async () => {},
    ensureReady: async () => {},
    touch: () => {},
    warn: (...args) => warnings.push(args),
    markPairExchangeDelivered: (entry) => { deliveredPairs.push(entry) },
    resolveAgent: async (id) => {
      const a = agentsMap.get(id)
      if (!a) {
        const err = new Error(`Session not found: ${id}`)
        err.code = 'session/not-found'
        throw err
      }
      return a
    },
    ...writeLease,
  }
  installLedger(rt)
  installCoordDb(rt)
  installAdapter(rt)
  installDelivery(rt)
  if (withHandoffs) installHandoffs(rt)
  const env = { ctx, rt, home, state, deliveredPairs, warnings }
  activeEnvs.push(env)
  return env
}

const defaultBots = () => ({
  main: { id: 'main', name: 'Chief', role: 'main', sessionId: 'sess-main' },
  worker: { id: 'worker', name: 'Builder', role: 'member', sessionId: 'sess-worker' },
})

async function delegateAndDispatch(env, { workId, workRef = 'W1', text = 'Ship the patch', pairId } = {}) {
  const fgMain = env.rt.ensureForegroundWorkForBot('main')
  const delegated = env.rt.createCall({
    workId,
    workRef,
    parentWorkId: fgMain.workId,
    callerBotId: 'main',
    calleeBotId: 'worker',
    sessionId: 'sess-worker',
    title: text,
    initialMessage: {
      text,
      payload: {
        role: 'request',
        text,
        ...(pairId ? { pairExchange: { id: pairId, from: 'main', to: 'worker', work: workId } } : {}),
      },
    },
  })
  await env.rt.kickScheduler({ workId: delegated.childWork.workId })
  const work = env.rt.coordDb.getWork(delegated.childWork.workId)
  assert.equal(work.status, 'running')
  assert.ok(work.activeDeliveryKey)
  assert.equal(env.rt.hasActiveWorkClaim(work.workId), true)
  return { fgMain, work }
}

describe('#3783 stranded running work settlement via D2 reconciliation', () => {
  it('settles a completed running child work that missed turn/end with no newer unread input and wakes parent', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerAgent = makeFakeAgent('sess-worker')
    const agentsMap = new Map([['sess-main', mainAgent], ['sess-worker', workerAgent]])
    const env = makeHostStub('completed-missed-turn-end', { bots: defaultBots(), agentsMap })

    const settledEvents = []
    env.rt.onWorkSettled(ev => settledEvents.push(ev))

    const { fgMain, work } = await delegateAndDispatch(env, {
      workId: 'w-3783-completed',
      workRef: 'W10',
      text: 'Edit code, build, commit, push',
      pairId: 'pair-3783-1',
    })
    env.deliveredPairs.length = 0

    // Turn finished cleanly in DSH with final text, but host missed live `turn/end`.
    env.ctx.sessionController.deliveryStatus = async (req) => {
      assert.equal(req.sessionId, 'sess-worker')
      assert.equal(req.idempotencyKey, work.activeDeliveryKey)
      return {
        status: 'completed',
        consumed: true,
        turn: 1,
        assistantText: 'All commits pushed and tests pass.',
        toolCalls: 18,
        interruptedTools: [],
      }
    }

    const res = await env.rt.recoverStrandedRunningWorkAsync(work.workId, { reason: 'periodic_reconcile', kick: true })
    assert.equal(res.settled, true)
    assert.equal(res.outcome, 'done')
    assert.equal(env.rt.coordDb.getWork(work.workId).status, 'done')
    assert.equal(env.rt.coordDb.getWork(work.workId).resultSummary, 'All commits pushed and tests pass.')
    assert.equal(env.rt.hasActiveWorkClaim(work.workId), false, 'work claim must be released on settlement')
    assert.equal(settledEvents.length, 1, 'emitWorkSettled must fire exactly once')
    assert.equal(settledEvents[0].outcome, 'done')
    assert.equal(settledEvents[0].work.workId, work.workId)
    assert.equal(env.deliveredPairs.some(p => p.id === 'pair-3783-1'), true, 'consumed pair exchange must be marked delivered')

    const parentInbox = env.rt.coordDb.listInbox(fgMain.workId, { unreadOnly: false, includeNotes: false })
    const reply = parentInbox.find(m => m.payload?.replyTo === work.workId)
    assert.ok(reply, 'parent must receive canonical completion result')
    assert.match(reply.payload.renderedText, new RegExp(`\\[Work #${work.workRef} completed by Builder`))
    assert.match(reply.payload.renderedText, /All commits pushed and tests pass\./)

    await waitUntil(() => mainAgent.followups.length === 1, 2_000)
    assert.match(textOf(mainAgent.followups[0].msg.content), /All commits pushed and tests pass\./)
  })

  it('settles a tool-only completed turn with empty assistantText using handoff fallback text via reconcileScheduler', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerAgent = makeFakeAgent('sess-worker')
    const agentsMap = new Map([['sess-main', mainAgent], ['sess-worker', workerAgent]])
    const env = makeHostStub('completed-empty-text', { bots: defaultBots(), agentsMap })

    const { fgMain, work } = await delegateAndDispatch(env, {
      workId: 'w-3783-empty-text',
      workRef: 'W11',
      text: 'Run 20 tools and exit without final text',
    })

    env.ctx.sessionController.deliveryStatus = async () => ({
      status: 'completed',
      consumed: true,
      turn: 1,
      assistantText: '',
      toolCalls: 20,
      interruptedTools: [],
    })

    env.rt.reconcileScheduler({ reason: 'periodic_reconcile', kick: true })
    await waitUntil(() => env.rt.coordDb.getWork(work.workId).status === 'done', 2_000)
    await waitUntil(() => mainAgent.followups.length === 1, 2_000)

    const doneWork = env.rt.coordDb.getWork(work.workId)
    assert.equal(doneWork.status, 'done')
    assert.match(doneWork.resultSummary ?? '', /Builder finished without a reply\./)
    assert.equal(env.rt.hasActiveWorkClaim(work.workId), false)

    const reply = env.rt.coordDb.listInbox(fgMain.workId, { unreadOnly: false }).find(m => m.payload?.replyTo === work.workId)
    assert.ok(reply)
    assert.match(reply.payload.renderedText, new RegExp(`\\[Work #${work.workRef} completed by Builder`))
    assert.match(reply.payload.renderedText, /Builder finished without a reply\./)
    assert.match(textOf(mainAgent.followups[0].msg.content), /Builder finished without a reply\./)

    // With rt.attachLong enabled and a held reply staged via holdWork, attachment precheck
    // must NOT consume the held answer before settlement.
    env.rt.attachLong = async () => { throw new Error('attachLong must not run for short held replies') }
    const { work: wHeld } = await delegateAndDispatch(env, {
      workId: 'w-3783-held-answer',
      workRef: 'W11B',
      text: 'Run checks and report via upstream refusal',
    })
    env.rt.holdWork(wHeld.workId, 'All 12 checks passed')
    const heldRes = await env.rt.recoverStrandedRunningWorkAsync(wHeld.workId, { reason: 'periodic_reconcile', kick: false })
    assert.equal(heldRes.settled, true)
    assert.equal(env.rt.hasHeldWork(wHeld.workId), false, 'held answer is cleared once settlement succeeds')
    const heldReply = env.rt.coordDb.listInbox(fgMain.workId, { unreadOnly: false }).find(m => m.payload?.replyTo === wHeld.workId)
    assert.ok(heldReply)
    assert.match(heldReply.payload.renderedText, /All 12 checks passed/)
    assert.doesNotMatch(heldReply.payload.renderedText, /finished without a reply/)
  })

  it('recovers and settles via DSH 0.2.2-rc.5 event-log fallback (snapshotEvents) when native D2 is absent', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerEvents = []
    const workerAgent = makeFakeAgent('sess-worker', { events: workerEvents })
    const agentsMap = new Map([['sess-main', mainAgent], ['sess-worker', workerAgent]])
    const env = makeHostStub('rc5-completed-fallback', { bots: defaultBots(), agentsMap })
    assert.equal(env.ctx.sessionController.deliveryStatus, undefined)

    const { work } = await delegateAndDispatch(env, { workId: 'w-3783-rc5', workRef: 'W12' })

    // Append a completed turn to the DSH session log without firing notifyTurnLifecycle.
    workerEvents.push(
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { source: { kind: 'bot', idempotencyKey: work.activeDeliveryKey } } },
      { type: 'tool/call', data: { callId: 'tc-1', name: 'bash' } },
      { type: 'tool/result', data: { callId: 'tc-1', name: 'bash' } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Built and verified.' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    )

    env.rt.reconcileScheduler({ reason: 'periodic_reconcile', kick: true })
    await waitUntil(() => env.rt.coordDb.getWork(work.workId).status === 'done', 2_000)
    await waitUntil(() => mainAgent.followups.length === 1, 2_000)

    assert.equal(env.rt.coordDb.getWork(work.workId).resultSummary, 'Built and verified.')
    assert.equal(env.rt.hasActiveWorkClaim(work.workId), false)
  })

  it('does not blindly replay an already-completed delivery when activeClaims was already dropped', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerAgent = makeFakeAgent('sess-worker')
    const agentsMap = new Map([['sess-main', mainAgent], ['sess-worker', workerAgent]])
    const env = makeHostStub('dropped-claim-completed', { bots: defaultBots(), agentsMap })

    const fgMain = env.rt.ensureForegroundWorkForBot('main')
    const delegated = env.rt.createCall({
      workId: 'w-3783-no-mem-claim',
      workRef: 'W13',
      parentWorkId: fgMain.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      sessionId: 'sess-worker',
      title: 'Already completed without memory claim',
      initialMessage: { text: 'Already completed', payload: { role: 'request', text: 'Already completed' } },
    })
    const workId = delegated.childWork.workId
    // Running in SQLite with activeDeliveryKey and unacked seq=1, but NO in-memory activeClaims.
    const claim = env.rt.coordDb.claimReady({ workId })
    env.rt.coordDb.beginDeliveryAttempt({ workId, claimToken: claim.claimToken, throughSeq: claim.claimedInboxSeq, sessionId: 'sess-worker' })
    assert.equal(env.rt.hasActiveWorkClaim(workId), false)

    env.ctx.sessionController.deliveryStatus = async () => ({
      status: 'completed',
      consumed: true,
      turn: 1,
      assistantText: 'Finished before claim drop.',
      toolCalls: 2,
      interruptedTools: [],
    })

    const syncRes = env.rt.recoverStrandedRunningWork(workId, { reason: 'periodic_reconcile' })
    assert.equal(syncRes.requeued, false, 'must not blindly requeue claimed seq=1 when D2 backend can verify')
    assert.equal(syncRes.reason, 'no_unread_waking')

    env.rt.reconcileScheduler({ reason: 'periodic_reconcile', kick: true })
    await waitUntil(() => env.rt.coordDb.getWork(workId).status === 'done', 2_000)
    assert.equal(workerAgent.followups.length, 0, 'completed turn must never be replayed')
    assert.equal(env.rt.coordDb.getWork(workId).resultSummary, 'Finished before claim drop.')
  })

  it('settles a failed running child work and wakes parent; releases failed foreground work without terminating it', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerAgent = makeFakeAgent('sess-worker')
    const agentsMap = new Map([['sess-main', mainAgent], ['sess-worker', workerAgent]])
    const env = makeHostStub('failed-after-consuming', { bots: defaultBots(), agentsMap })

    const settledEvents = []
    env.rt.onWorkSettled(ev => settledEvents.push(ev))

    const { fgMain, work } = await delegateAndDispatch(env, { workId: 'w-3783-failed', workRef: 'W14' })
    env.ctx.sessionController.deliveryStatus = async () => ({
      status: 'failed',
      consumed: true,
      turn: 1,
      error: { code: 'PROVIDER_ERROR', message: 'upstream model crashed' },
      toolCalls: 3,
      interruptedTools: [],
    })

    const res = await env.rt.recoverStrandedRunningWorkAsync(work.workId, { reason: 'periodic_reconcile', kick: true })
    assert.equal(res.settled, true)
    assert.equal(res.outcome, 'failed')
    assert.equal(env.rt.coordDb.getWork(work.workId).status, 'failed')
    assert.equal(env.rt.hasActiveWorkClaim(work.workId), false)
    assert.equal(settledEvents.length, 1)
    assert.equal(settledEvents[0].outcome, 'failed')

    const parentReply = env.rt.coordDb.listInbox(fgMain.workId, { unreadOnly: false }).find(m => m.payload?.replyTo === work.workId)
    assert.ok(parentReply)
    assert.match(parentReply.payload.renderedText, new RegExp(`\\[Work #${work.workRef} failed · Builder\\]`))
    assert.match(parentReply.payload.renderedText, /PROVIDER_ERROR/)
    await waitUntil(() => mainAgent.followups.length === 1, 2_000)

    // Foreground work failing after consuming releases its claim and returns to idle (no unread), never terminal.
    const fgMainRunning = env.rt.coordDb.getWork(fgMain.workId)
    assert.equal(fgMainRunning.status, 'running')
    const fgMainRes = await env.rt.recoverStrandedRunningWorkAsync(fgMain.workId, { reason: 'periodic_reconcile', kick: false })
    assert.equal(fgMainRes.settled, false)
    assert.equal(env.rt.coordDb.getWork(fgMain.workId).status, 'idle')
    assert.equal(env.rt.hasActiveWorkClaim(fgMain.workId), false)

    // Foreground work failing after consuming with newer unread waking input requeues instead of sticking in running.
    const fgWorker = env.rt.ensureForegroundWorkForBot('worker')
    env.rt.coordDb.receiveMessage({ workId: fgWorker.workId, kind: 'request', bodyPreview: 'fg msg 1', payload: { role: 'request', text: 'fg msg 1' } })
    await env.rt.kickScheduler({ workId: fgWorker.workId })
    assert.equal(env.rt.coordDb.getWork(fgWorker.workId).status, 'running')
    env.rt.coordDb.receiveMessage({ workId: fgWorker.workId, kind: 'request', bodyPreview: 'fg msg 2', payload: { role: 'request', text: 'fg msg 2' } })
    const fgWorkerRes = await env.rt.recoverStrandedRunningWorkAsync(fgWorker.workId, { reason: 'periodic_reconcile', kick: false })
    assert.equal(fgWorkerRes.requeued, true)
    assert.equal(env.rt.coordDb.getWork(fgWorker.workId).status, 'queued')
    assert.equal(env.rt.hasActiveWorkClaim(fgWorker.workId), false)
  })

  it('handles aborted consumed deliveries according to reconcileDeliveryStatus (needs_verification with interruptedTools, requeue without)', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerAgent = makeFakeAgent('sess-worker')
    const agentsMap = new Map([['sess-main', mainAgent], ['sess-worker', workerAgent]])
    const env = makeHostStub('aborted-after-consuming', { bots: defaultBots(), agentsMap })

    // Case 1: aborted with interruptedTools -> fail-closed needs_verification (never re-run or falsely settle done).
    const { work: wTools } = await delegateAndDispatch(env, { workId: 'w-3783-aborted-tools', text: 'Run build script with tools' })
    env.ctx.sessionController.deliveryStatus = async () => ({
      status: 'aborted',
      consumed: true,
      turn: 1,
      cancelCause: 'interrupted',
      toolCalls: 1,
      interruptedTools: ['bash'],
    })
    const resTools = await env.rt.recoverStrandedRunningWorkAsync(wTools.workId, { reason: 'periodic_reconcile', kick: true })
    assert.equal(resTools.requeued, false)
    assert.equal(resTools.action, 'needs_verification')
    assert.equal(env.rt.coordDb.getWork(wTools.workId).status, 'needs_verification')
    assert.equal(env.rt.coordDb.getWork(wTools.workId).pauseReason, 'interrupted_tools')
    assert.equal(env.rt.hasActiveWorkClaim(wTools.workId), false)

    // Case 2: aborted without interruptedTools -> acks batch, requeues, releases claim, kicks scheduler.
    const { work: wClean } = await delegateAndDispatch(env, { workId: 'w-3783-aborted-clean', text: 'Draft summary without tools' })
    const followupsBefore = workerAgent.followups.length
    env.ctx.sessionController.deliveryStatus = async () => ({
      status: 'aborted',
      consumed: true,
      turn: 2,
      cancelCause: 'interrupted',
      toolCalls: 0,
      interruptedTools: [],
    })
    const resClean = await env.rt.recoverStrandedRunningWorkAsync(wClean.workId, { reason: 'periodic_reconcile', kick: true })
    assert.equal(resClean.requeued, true)
    assert.equal(resClean.action, 'requeue')
    await waitUntil(() => workerAgent.followups.length === followupsBefore + 1, 2_000)
  })

  it('protects external waits (runningJobs, subagents, approvals, cards, yielded turns, pending continuations) and unread-conflict requeues', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerAgent = makeFakeAgent('sess-worker')
    const agentsMap = new Map([['sess-main', mainAgent], ['sess-worker', workerAgent]])
    const env = makeHostStub('external-wait-guards', { bots: defaultBots(), agentsMap })

    const { work } = await delegateAndDispatch(env, { workId: 'w-3783-guards', workRef: 'W17' })
    let d2Calls = 0
    env.ctx.sessionController.deliveryStatus = async () => {
      d2Calls += 1
      return { status: 'completed', consumed: true, turn: 1, assistantText: 'Should not settle yet', toolCalls: 1, interruptedTools: [] }
    }

    // 1) runningJobs active
    env.rt.runningJobs = sid => (sid === 'sess-worker' ? [{ id: 'job-1' }] : [])
    assert.equal((await env.rt.recoverStrandedRunningWorkAsync(work.workId)).reason, 'session_active')
    assert.equal(env.rt.coordDb.getWork(work.workId).status, 'running')
    env.rt.runningJobs = () => []

    // 2) hasSubagents active
    env.rt.hasSubagents = sid => sid === 'sess-worker'
    assert.equal((await env.rt.recoverStrandedRunningWorkAsync(work.workId)).reason, 'session_active')
    assert.equal(env.rt.coordDb.getWork(work.workId).status, 'running')
    env.rt.hasSubagents = () => false

    // 3) waitsForApproval & hasPendingApproval active
    env.rt.waitsForApproval = sid => sid === 'sess-worker'
    assert.equal((await env.rt.recoverStrandedRunningWorkAsync(work.workId)).reason, 'session_active')
    env.rt.waitsForApproval = () => false
    env.rt.hasPendingApproval = sid => sid === 'sess-worker'
    assert.equal((await env.rt.recoverStrandedRunningWorkAsync(work.workId)).reason, 'session_active')
    env.rt.hasPendingApproval = () => false

    // 4) Pending question / view card on session (unlinked card -> conservatively protected)
    env.state.questions['sess-worker'] = { id: 'q-3783-1', question: 'Confirm?' }
    assert.equal((await env.rt.recoverStrandedRunningWorkAsync(work.workId)).reason, 'session_active')
    assert.equal(env.rt.coordDb.getWork(work.workId).status, 'running')
    delete env.state.questions['sess-worker']

    env.state.views['sess-worker'] = { id: 'v-3783-1', title: 'Form' }
    assert.equal((await env.rt.recoverStrandedRunningWorkAsync(work.workId)).reason, 'session_active')
    assert.equal(env.rt.coordDb.getWork(work.workId).status, 'running')
    delete env.state.views['sess-worker']
    assert.equal(d2Calls, 0, 'pre-query guards should avoid unnecessary D2 calls')

    // 5) status.yielded === true with open required user_question wait -> transitions to waiting (never settled done, never killed by abandoned_idle_child)
    env.rt.coordDb.addWait({
      workId: work.workId,
      kind: 'user_question',
      targetId: 'question:q-yield-1',
      required: true,
      meta: { cardKind: 'question', sessionId: 'sess-worker', questionId: 'q-yield-1' },
    })
    // Confirm sync recovery sees still_blocked while open required wait exists.
    const blockedRes = await env.rt.recoverStrandedRunningWorkAsync(work.workId)
    assert.equal(blockedRes.reason, 'still_blocked')
    assert.equal(env.rt.coordDb.getWork(work.workId).status, 'running')
    env.rt.coordDb.resolveWait({ workId: work.workId, kind: 'user_question', targetId: 'question:q-yield-1', status: 'cancelled', wake: false })

    // 6) Pending direct card continuation on work -> yields instead of settling done, pumps the continuation,
    //    and direct runtime invariant sweeps never sweep an idle work carrying pendingDirectContinuations.
    env.rt.coordDb.updateWorkMeta(work.workId, meta => ({
      ...meta,
      pendingDirectContinuations: [{
        idempotencyKey: 'coord-direct:w-3783-guards:next',
        continuationToken: 'tok-next',
        sessionId: 'sess-worker',
        workId: work.workId,
        content: [{ type: 'text', text: 'User clicked Yes' }],
        source: {},
        createdAt: Date.now(),
      }],
    }))
    const yieldedRes = await env.rt.recoverStrandedRunningWorkAsync(work.workId, { kick: false })
    assert.equal(yieldedRes.action, 'yielded')
    assert.equal(yieldedRes.work.status, 'idle', 'reconcileDeliveryStatus must yield instead of settling done while another direct continuation is pending')
    // Pumping the pending continuation immediately re-claims work for the card reply instead of terminating it.
    await waitUntil(() => env.rt.coordDb.getWork(work.workId).activeDeliveryKey === 'coord-direct:w-3783-guards:next', 2_000)
    assert.equal(env.rt.coordDb.getWork(work.workId).status, 'running')

    // Also verify an idle child with pendingDirectContinuations is never killed by reconcileRuntimeInvariants directly.
    const fgMain = env.rt.ensureForegroundWorkForBot('main')
    const idleWithPending = env.rt.coordDb.createWork({
      workId: 'w-3783-idle-pending-cont',
      botId: 'worker',
      kind: 'task',
      parentWorkId: fgMain.workId,
      sessionId: 'sess-worker',
    }).work
    env.rt.coordDb.createCall({
      parentWorkId: fgMain.workId,
      childWorkId: idleWithPending.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      initialMessage: { bodyPreview: 'Card pending task' },
    })
    const cIdle = env.rt.coordDb.claimReady({ workId: idleWithPending.workId, owner: 'test' })
    env.rt.coordDb.yieldWork({ workId: idleWithPending.workId, claimToken: cIdle.claimToken, nextStatus: 'idle', ackThroughSeq: cIdle.claimedInboxSeq })
    env.rt.coordDb.updateWorkMeta(idleWithPending.workId, meta => ({
      ...meta,
      pendingDirectContinuations: [{
        idempotencyKey: 'coord-direct:idle-pending:1',
        continuationToken: 'tok-idle-1',
        sessionId: 'sess-worker',
        workId: idleWithPending.workId,
        content: [{ type: 'text', text: 'Card answer' }],
        source: {},
        createdAt: Date.now(),
      }],
    }))
    env.rt.coordDb.reconcileRuntimeInvariants({ reason: 'test_pending_cont_guard', busySessionIds: new Set() })
    assert.equal(env.rt.coordDb.getWork(idleWithPending.workId).status, 'idle', 'SQLite sweeper must not kill an idle child with pendingDirectContinuations')
    env.rt.coordDb.stopWork(idleWithPending.workId, { reason: 'cleanup', notifyParents: false })

    // 7) D2 `status.yielded === true` with no open waits -> yields (not settled done), releases claim,
    //    and retires any unretired pendingDirectContinuations entry matching the already-consumed deliveryKey.
    env.rt.coordDb.stopWork(work.workId, { reason: 'cleanup', notifyParents: false })
    const { work: wYield } = await delegateAndDispatch(env, { workId: 'w-3783-yielded-flag', text: 'Yielded turn check' })
    env.rt.coordDb.updateWorkMeta(wYield.workId, meta => ({
      ...meta,
      pendingDirectContinuations: [{
        idempotencyKey: wYield.activeDeliveryKey,
        continuationToken: 'tok-consumed-self',
        sessionId: 'sess-worker',
        workId: wYield.workId,
        content: [{ type: 'text', text: 'Already consumed card answer' }],
        source: {},
        createdAt: Date.now(),
      }],
    }))
    env.ctx.sessionController.deliveryStatus = async () => ({
      status: 'completed',
      consumed: true,
      yielded: true,
      turn: 1,
      assistantText: 'Waiting for external callback',
      toolCalls: 1,
      interruptedTools: [],
    })
    const yieldFlagRes = await env.rt.recoverStrandedRunningWorkAsync(wYield.workId, { kick: false })
    assert.equal(yieldFlagRes.action, 'yielded')
    assert.equal(env.rt.coordDb.getWork(wYield.workId).status, 'idle')
    assert.equal((env.rt.coordDb.getWork(wYield.workId).meta?.pendingDirectContinuations ?? []).length, 0, 'consumed delivery key must be retired from pendingDirectContinuations')
    assert.equal(env.rt.hasActiveWorkClaim(wYield.workId), false)
    // With a pending question card open on the session, subsequent reconcileScheduler must NOT sweep it as abandoned_idle_child.
    env.state.questions['sess-worker'] = { id: 'q-protect-idle', question: 'Still waiting?' }
    env.rt.reconcileScheduler({ reason: 'protect_idle_with_card', kick: false })
    assert.equal(env.rt.coordDb.getWork(wYield.workId).status, 'idle')
    delete env.state.questions['sess-worker']
    env.rt.coordDb.stopWork(wYield.workId, { reason: 'cleanup', notifyParents: false })

    // 8) Completed delivery with newer unread `revise` input conflicts cleanly -> requeues instead of settling stale output.
    const { work: wConflict } = await delegateAndDispatch(env, { workId: 'w-3783-conflict-requeue', text: 'Draft initial spec' })
    env.rt.coordDb.receiveMessage({ workId: wConflict.workId, kind: 'revise', bodyPreview: 'Add section 2', payload: { role: 'request', text: 'Add section 2' } })
    env.ctx.sessionController.deliveryStatus = async () => ({
      status: 'completed',
      consumed: true,
      turn: 1,
      assistantText: 'Draft v1 without section 2',
      toolCalls: 0,
      interruptedTools: [],
    })
    // Cold session forces async D2 verification path even when newer unread exists.
    agentsMap.delete('sess-worker')
    const conflictRes = await env.rt.recoverStrandedRunningWorkAsync(wConflict.workId, { kick: false })
    assert.equal(conflictRes.requeued, true)
    assert.equal(env.rt.coordDb.getWork(wConflict.workId).status, 'queued')
    assert.equal(env.rt.hasActiveWorkClaim(wConflict.workId), false)
    const conflictInbox = env.rt.coordDb.listInbox(wConflict.workId, { unreadOnly: false, includeNotes: false })
    assert.ok(conflictInbox[0].readAt !== null, 'consumed seq=1 request must be acknowledged')
    assert.equal(conflictInbox[1].readAt, null, 'newer seq=2 revise must remain unread for next turn')
    agentsMap.set('sess-worker', workerAgent)
    env.rt.coordDb.stopWork(wConflict.workId, { reason: 'cleanup', notifyParents: false })

    // 9) Unrelated foreground-owned card does NOT block a delegated work from settling.
    const fgWorker = env.rt.ensureForegroundWorkForBot('worker')
    env.state.questions['sess-worker'] = { id: 'q-fg-only', question: 'FG question' }
    env.rt.coordDb.addWait({ workId: fgWorker.workId, kind: 'user_question', targetId: 'question:q-fg-only', required: true })
    const { work: wUnrelated } = await delegateAndDispatch(env, { workId: 'w-3783-unrelated-card', text: 'Independent delegated job' })
    const unrelatedRes = await env.rt.recoverStrandedRunningWorkAsync(wUnrelated.workId, { kick: false })
    assert.equal(unrelatedRes.settled, true, 'card owned by foreground work must not block unrelated delegated work')
    assert.equal(env.rt.coordDb.getWork(wUnrelated.workId).status, 'done')
  })

  it('protects against concurrent claimToken change, live turn start, write-lease loss, and group-relay exclusion', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerAgent = makeFakeAgent('sess-worker')
    const agentsMap = new Map([['sess-main', mainAgent], ['sess-worker', workerAgent]])
    let leaseLost = false
    const env = makeHostStub('concurrency-guards', {
      bots: defaultBots(),
      agentsMap,
      writeLease: {
        teamWriteLease: () => ({ id: 'lease-1' }),
        assertTeamWriteLease: () => {
          if (leaseLost) throw Object.assign(new Error('write lease lost'), { code: 'ELOCKLOST' })
        },
      },
    })

    // 1) claimToken changes while D2 query is in flight -> claim_changed, newer claim preserved.
    const { work: wRace } = await delegateAndDispatch(env, { workId: 'w-3783-race', workRef: 'W19' })
    const gate1 = Promise.withResolvers()
    env.ctx.sessionController.deliveryStatus = async () => {
      await gate1.promise
      return { status: 'completed', consumed: true, turn: 1, assistantText: 'Stale completion', toolCalls: 0, interruptedTools: [] }
    }
    const p1 = env.rt.recoverStrandedRunningWorkAsync(wRace.workId, { kick: true })
    await Promise.resolve()
    // Stop and replace or stop the work while D2 query is awaiting.
    env.rt.coordDb.stopWork(wRace.workId, { reason: 'cancelled_mid_probe', notifyParents: false })
    gate1.resolve()
    const r1 = await p1
    assert.equal(r1.reason, 'claim_changed')
    assert.equal(env.rt.coordDb.getWork(wRace.workId).status, 'stopped')

    // 2) Live turn starts while D2 query is in flight -> session_active, not settled.
    const { work: wLive } = await delegateAndDispatch(env, { workId: 'w-3783-live-race', workRef: 'W20' })
    const gate2 = Promise.withResolvers()
    env.ctx.sessionController.deliveryStatus = async () => {
      await gate2.promise
      return { status: 'completed', consumed: true, turn: 1, assistantText: 'Late D2 response', toolCalls: 0, interruptedTools: [] }
    }
    const p2 = env.rt.recoverStrandedRunningWorkAsync(wLive.workId, { kick: true })
    await Promise.resolve()
    workerAgent.status = 'running'
    gate2.resolve()
    const r2 = await p2
    assert.equal(r2.reason, 'session_active')
    assert.equal(env.rt.coordDb.getWork(wLive.workId).status, 'running')
    assert.equal(env.rt.hasActiveWorkClaim(wLive.workId), true)
    workerAgent.status = 'idle'
    env.rt.coordDb.stopWork(wLive.workId, { reason: 'cleanup', notifyParents: false })

    // 3) Write-lease loss while D2 query is in flight -> stopped, no DB write, no emitWorkSettled.
    const { work: wLease } = await delegateAndDispatch(env, { workId: 'w-3783-lease', workRef: 'W21' })
    const settledAfterLoss = []
    env.rt.onWorkSettled(ev => settledAfterLoss.push(ev))
    const gate3 = Promise.withResolvers()
    env.ctx.sessionController.deliveryStatus = async () => {
      await gate3.promise
      return { status: 'completed', consumed: true, turn: 1, assistantText: 'Should not commit after lease loss', toolCalls: 0, interruptedTools: [] }
    }
    const p3 = env.rt.recoverStrandedRunningWorkAsync(wLease.workId, { kick: true })
    await Promise.resolve()
    leaseLost = true
    gate3.resolve()
    const r3 = await p3
    assert.equal(r3.reason, 'stopped')
    assert.equal(settledAfterLoss.length, 0)
    leaseLost = false
    assert.equal(env.rt.coordDb.getWork(wLease.workId).status, 'running')
    env.rt.coordDb.stopWork(wLease.workId, { reason: 'cleanup', notifyParents: false })

    // 4) Cold group-relay room_work is never settled by recoverStrandedRunningWorkAsync.
    const groupWork = env.rt.coordDb.createWork({
      workId: 'w-3783-group-cold',
      botId: 'worker',
      kind: 'room_work',
      originKind: 'group',
      roomId: 'room-1',
      sessionId: 'sess-cold-group',
      status: 'waiting',
    }).work
    env.rt.coordDb.recordDirectDeliveryAttempt({
      workId: groupWork.workId,
      idempotencyKey: 'room-call:room-1:k1',
      sessionId: 'sess-cold-group',
    })
    env.ctx.sessionController.deliveryStatus = async () => ({
      status: 'completed',
      consumed: true,
      turn: 1,
      assistantText: 'Group reply',
      toolCalls: 0,
      interruptedTools: [],
    })
    const rGroup = await env.rt.recoverStrandedRunningWorkAsync(groupWork.workId, { kick: true })
    assert.equal(rGroup.requeued, false)
    assert.equal(rGroup.reason, 'relay_managed')
    assert.equal(env.rt.coordDb.getWork(groupWork.workId).status, 'running')
  })

  it('reconcileScheduler abandoned_idle_child path emits emitWorkSettled exactly once (both wired and fallback)', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerAgent = makeFakeAgent('sess-worker')
    const agentsMap = new Map([['sess-main', mainAgent], ['sess-worker', workerAgent]])
    const env = makeHostStub('abandoned-idle-emit', { bots: defaultBots(), agentsMap })

    const settledEvents = []
    env.rt.onWorkSettled(ev => settledEvents.push(ev))

    const fgMain = env.rt.ensureForegroundWorkForBot('main')
    const child = env.rt.coordDb.createWork({
      workId: 'w-3783-idle-child',
      workRef: 'W22',
      botId: 'worker',
      kind: 'task',
      parentWorkId: fgMain.workId,
      sessionId: 'sess-worker',
    }).work
    env.rt.coordDb.createCall({
      parentWorkId: fgMain.workId,
      childWorkId: child.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      initialMessage: { bodyPreview: 'Idle task' },
    })
    const claim = env.rt.coordDb.claimReady({ workId: child.workId, owner: 'test' })
    env.rt.coordDb.yieldWork({ workId: child.workId, claimToken: claim.claimToken, nextStatus: 'idle', ackThroughSeq: claim.claimedInboxSeq })
    assert.equal(env.rt.coordDb.getWork(child.workId).status, 'idle')

    const healed = env.rt.reconcileScheduler({ reason: 'periodic_reconcile', kick: false })
    assert.equal(env.rt.coordDb.getWork(child.workId).status, 'stopped')
    assert.equal(settledEvents.length, 1, 'abandoned_idle_child must emit workSettled exactly once (never duplicated)')
    assert.equal(settledEvents[0].outcome, 'stopped')
    assert.equal(settledEvents[0].work.workId, child.workId)
    const entry = healed.results.find(r => r.workId === child.workId)
    assert.equal(entry?.action, 'settled_stranded_child')
    assert.equal(entry?.settled, true)

    // Also verify fallback emission when a coordDb stub returns settled_stranded_child without firing onWorkSettled.
    const fakeWork = { workId: 'w-stub-idle', status: 'stopped' }
    const origReconcile = env.rt.coordDb.reconcileRuntimeInvariants
    env.rt.coordDb.reconcileRuntimeInvariants = () => ({
      swept: 1,
      cancelledWaits: 0,
      archivedCalls: 0,
      results: [{ workId: fakeWork.workId, action: 'settled_stranded_child', reason: 'stub', outcome: 'stopped', settled: true, work: fakeWork, settledCalls: [], wokenParents: [] }],
    })
    try {
      env.rt.reconcileScheduler({ reason: 'stub_reconcile', kick: false })
    } finally {
      env.rt.coordDb.reconcileRuntimeInvariants = origReconcile
    }
    assert.equal(settledEvents.length, 2, 'reconcileScheduler must emit workSettled for settled_stranded_child results even without coordDb listener')
    assert.equal(settledEvents[1].work, fakeWork)
    assert.equal(settledEvents[1].outcome, 'stopped')
  })

  it('requeues newer accepted revisions instead of force-failing on a consumed failed delivery in a cold session', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerAgent = makeFakeAgent('sess-worker')
    const agentsMap = new Map([['sess-main', mainAgent], ['sess-worker', workerAgent]])
    const env = makeHostStub('failed-cold-revision-conflict', { bots: defaultBots(), agentsMap })

    const { work } = await delegateAndDispatch(env, { workId: 'w-3783-failed-rev', workRef: 'W23', text: 'Draft v1' })
    // Simulate a cold session (no live agent currently loaded for worker) while a newer
    // accepted revision arrives after the initial delivery was dispatched.
    agentsMap.delete('sess-worker')
    const revMsg = env.rt.coordDb.receiveMessage({
      workId: work.workId,
      kind: 'revise',
      bodyPreview: 'Add required section v2',
      payload: { role: 'request', text: 'Add required section v2' },
    })
    assert.ok(revMsg.message)

    env.ctx.sessionController.deliveryStatus = async () => ({
      status: 'failed',
      consumed: true,
      turn: 1,
      error: { code: 'PROVIDER_ERROR', message: 'upstream model crashed on v1' },
      toolCalls: 0,
      interruptedTools: [],
    })

    const res = await env.rt.recoverStrandedRunningWorkAsync(work.workId, { reason: 'periodic_reconcile', kick: false })
    assert.equal(res.requeued, true, 'consumed failure must requeue when a newer revision arrived')
    assert.equal(res.action, 'requeue')
    const after = env.rt.coordDb.getWork(work.workId)
    assert.equal(after.status, 'queued', 'work must return to queued rather than force-failing')
    assert.equal(env.rt.hasActiveWorkClaim(work.workId), false)

    const unread = env.rt.coordDb.listInbox(work.workId, { unreadOnly: true })
    assert.equal(unread.length, 1, 'only the newer revision must remain unread while the failed v1 batch is acked')
    assert.equal(unread[0].seq, revMsg.message.seq)
  })

  it('holds delegated work in needs_verification when a consumed turn hits a transient failure after tool execution or with unavailable tool evidence', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerAgent = makeFakeAgent('sess-worker')
    const agentsMap = new Map([['sess-main', mainAgent], ['sess-worker', workerAgent]])
    const env = makeHostStub('failed-transient-post-tool', { bots: defaultBots(), agentsMap })

    // Case 1: transient failure (TIMEOUT) after tool execution (toolCalls: 2) -> needs_verification
    const { work: wTool } = await delegateAndDispatch(env, { workId: 'w-3783-transient-tool', workRef: 'W24', text: 'Write artifact' })
    env.ctx.sessionController.deliveryStatus = async () => ({
      status: 'failed',
      consumed: true,
      turn: 1,
      error: { code: 'TIMEOUT', message: 'provider timed out after tool call' },
      toolCalls: 2,
      toolNames: ['write_file'],
      interruptedTools: [],
    })
    const resTool = await env.rt.recoverStrandedRunningWorkAsync(wTool.workId, { reason: 'periodic_reconcile', kick: false })
    assert.equal(resTool.action, 'needs_verification')
    assert.equal(resTool.paused, true)
    assert.equal(resTool.requeued, false)
    const afterTool = env.rt.coordDb.getWork(wTool.workId)
    assert.equal(afterTool.status, 'needs_verification')
    assert.equal(afterTool.pauseReason, 'transient_failure_after_tool_execution')
    assert.equal(afterTool.pauseDetail?.toolCalls, 2)
    assert.equal(afterTool.pauseDetail?.evidence, 'turn_tool_calls')
    assert.equal(env.rt.hasActiveWorkClaim(wTool.workId), false)
    env.rt.coordDb.stopWork(wTool.workId, { reason: 'cleanup', notifyParents: false })

    // Case 2: transient failure with unavailable tool count (toolCalls omitted) -> fail-closed needs_verification
    const { work: wUnknown } = await delegateAndDispatch(env, { workId: 'w-3783-transient-unknown', workRef: 'W25', text: 'Run deploy' })
    env.ctx.sessionController.deliveryStatus = async () => ({
      status: 'failed',
      consumed: true,
      turn: 1,
      error: { code: 'SERVER', message: '503 upstream failure' },
    })
    const resUnknown = await env.rt.recoverStrandedRunningWorkAsync(wUnknown.workId, { reason: 'periodic_reconcile', kick: false })
    assert.equal(resUnknown.action, 'needs_verification')
    assert.equal(env.rt.coordDb.getWork(wUnknown.workId).status, 'needs_verification')
    assert.equal(env.rt.coordDb.getWork(wUnknown.workId).pauseReason, 'transient_failure_after_tool_execution')
    assert.equal(env.rt.coordDb.getWork(wUnknown.workId).pauseDetail?.evidence, 'unavailable')
    env.rt.coordDb.stopWork(wUnknown.workId, { reason: 'cleanup', notifyParents: false })

    // Case 3: non-transient failure with interruptedTools -> fail-closed needs_verification (failed_with_interrupted_tools)
    // and delivers an interruption notice to the waiting parent instead of leaving it silent.
    const { fgMain: fgInterrupted, work: wInterrupted } = await delegateAndDispatch(env, { workId: 'w-3783-failed-interrupted', workRef: 'W26', text: 'Migrate DB' })
    env.ctx.sessionController.deliveryStatus = async () => ({
      status: 'failed',
      consumed: true,
      turn: 1,
      error: { code: 'PROVIDER_ERROR', message: 'fatal stream break' },
      toolCalls: 1,
      interruptedTools: ['bash'],
    })
    const resInterrupted = await env.rt.recoverStrandedRunningWorkAsync(wInterrupted.workId, { reason: 'periodic_reconcile', kick: false })
    assert.equal(resInterrupted.action, 'needs_verification')
    assert.equal(env.rt.coordDb.getWork(wInterrupted.workId).status, 'needs_verification')
    assert.equal(env.rt.coordDb.getWork(wInterrupted.workId).pauseReason, 'failed_with_interrupted_tools')
    const interruptedNotices = env.rt.coordDb.listInbox(fgInterrupted.workId, { unreadOnly: true }).filter(m => m.payload?.replyTo === wInterrupted.workId && m.payload?.interrupted === true)
    assert.equal(interruptedNotices.length, 1, 'non-transient failed delivery with interruptedTools must notify caller once')
    assert.match(interruptedNotices[0].payload.renderedText, /bash/)
    env.rt.coordDb.stopWork(wInterrupted.workId, { reason: 'cleanup', notifyParents: false })

    // Case 4: transient failure with explicit toolCalls: 0 and no newer revision still settles failed cleanly
    const { work: wZero } = await delegateAndDispatch(env, { workId: 'w-3783-transient-zero', workRef: 'W27', text: 'Pure text answer' })
    env.ctx.sessionController.deliveryStatus = async () => ({
      status: 'failed',
      consumed: true,
      turn: 1,
      error: { code: 'TIMEOUT', message: 'timed out before any tool call' },
      toolCalls: 0,
      interruptedTools: [],
    })
    const resZero = await env.rt.recoverStrandedRunningWorkAsync(wZero.workId, { reason: 'periodic_reconcile', kick: false })
    assert.equal(resZero.settled, true)
    assert.equal(resZero.outcome, 'failed')
    assert.equal(env.rt.coordDb.getWork(wZero.workId).status, 'failed')

    // Case 5: raw reconcileDeliveryStatus (as called by startup resume.js / adoptLiveRunningWork)
    // with interruptedTools + a newer unread revision MUST pause in needs_verification rather than requeuing,
    // AND notify the waiting parent so it becomes runnable rather than staying silent.
    const { fgMain: fgStartup, work: wStartup } = await delegateAndDispatch(env, { workId: 'w-3783-startup-interrupted', workRef: 'W28', text: 'Write config v1' })
    env.rt.coordDb.parkWaiting(fgStartup.workId)
    const startupRev = env.rt.coordDb.receiveMessage({
      workId: wStartup.workId,
      kind: 'revise',
      bodyPreview: 'Update config v2',
      payload: { role: 'request', text: 'Update config v2' },
    })
    assert.ok(startupRev.message)
    const rawReconciled = env.rt.coordDb.reconcileDeliveryStatus({
      workId: wStartup.workId,
      deliveryStatus: {
        status: 'failed',
        consumed: true,
        turn: 1,
        error: { code: 'PROVIDER_ERROR', message: 'stream died mid-tool' },
        toolCalls: 1,
        interruptedTools: ['write_file'],
      },
      autoSettle: true,
      expectedClaimToken: wStartup.claimToken,
      expectedDeliveryKey: wStartup.activeDeliveryKey,
    })
    assert.equal(rawReconciled.action, 'needs_verification', 'raw startup/adoption reconcile must pause on interruptedTools before revision requeue')
    assert.equal(env.rt.coordDb.getWork(wStartup.workId).status, 'needs_verification')
    assert.equal(env.rt.coordDb.getWork(wStartup.workId).pauseReason, 'failed_with_interrupted_tools')
    const startupUnread = env.rt.coordDb.listInbox(wStartup.workId, { unreadOnly: true })
    assert.equal(startupUnread.length, 1, 'newer revision stays preserved in inbox while awaiting verification')
    assert.equal(startupUnread[0].seq, startupRev.message.seq)
    const startupNotices = env.rt.coordDb.listInbox(fgStartup.workId, { unreadOnly: true }).filter(m => m.payload?.replyTo === wStartup.workId && m.payload?.interrupted === true)
    assert.equal(startupNotices.length, 1, 'waiting parent must receive one interruption notice on startup failed_with_interrupted_tools hold')
    assert.match(startupNotices[0].payload.renderedText, /write_file/)
    assert.equal(env.rt.coordDb.getWork(fgStartup.workId).status, 'queued', 'waiting parent must become runnable after interruption notice')
  })

  it('skips stranded recovery while a candidate session is switching parts, checking context, or handing off (except archiveOnly)', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerAgent = makeFakeAgent('sess-worker')
    const agentsMap = new Map([['sess-main', mainAgent], ['sess-worker', workerAgent]])
    const env = makeHostStub('part-switch-guard', { bots: defaultBots(), agentsMap })

    const { work } = await delegateAndDispatch(env, { workId: 'w-3783-part-switch', workRef: 'W29', text: 'Long multi-tool task' })
    let d2Calls = 0
    env.ctx.sessionController.deliveryStatus = async () => {
      d2Calls += 1
      return { status: 'failed', consumed: true, turn: 1, error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'part full' }, toolCalls: 0 }
    }

    // 1. isSwitchingPart
    env.rt.isSwitchingPart = sid => sid === 'sess-worker'
    let res = await env.rt.recoverStrandedRunningWorkAsync(work.workId, { reason: 'periodic_reconcile', kick: false })
    assert.equal(res.reason, 'session_active')
    assert.equal(d2Calls, 0)
    assert.equal(env.rt.coordDb.getWork(work.workId).status, 'running')
    env.rt.isSwitchingPart = () => false

    // 2. isCheckingContext
    env.rt.isCheckingContext = sid => sid === 'sess-worker'
    res = await env.rt.recoverStrandedRunningWorkAsync(work.workId, { reason: 'periodic_reconcile', kick: false })
    assert.equal(res.reason, 'session_active')
    assert.equal(d2Calls, 0)
    env.rt.isCheckingContext = () => false

    // 3. isHandingOff
    env.rt.isHandingOff = sid => sid === 'sess-worker'
    res = await env.rt.recoverStrandedRunningWorkAsync(work.workId, { reason: 'periodic_reconcile', kick: false })
    assert.equal(res.reason, 'session_active')
    assert.equal(d2Calls, 0)
    env.rt.isHandingOff = () => false

    // 4. rt.state.switching[sid] (active part switch, archiveOnly !== true)
    env.rt.state = { switching: { 'sess-worker': { target: 'sess-worker-2' } } }
    res = await env.rt.recoverStrandedRunningWorkAsync(work.workId, { reason: 'periodic_reconcile', kick: false })
    assert.equal(res.reason, 'session_active')
    assert.equal(d2Calls, 0)

    // 5. archiveOnly: true does NOT block recovery once the real switch is finished
    env.rt.state = { switching: { 'sess-worker': { archiveOnly: true } } }
    res = await env.rt.recoverStrandedRunningWorkAsync(work.workId, { reason: 'periodic_reconcile', kick: false })
    assert.equal(d2Calls, 1)
    assert.equal(res.settled, true)
    assert.equal(res.outcome, 'failed')
    assert.equal(env.rt.coordDb.getWork(work.workId).status, 'failed')
  })

  it('persists keepResultFile, resultLength, and attachLong metadata when recovering a long completed nested delegation', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const midAgent = makeFakeAgent('sess-mid')
    const workerAgent = makeFakeAgent('sess-worker')
    const agentsMap = new Map([['sess-main', mainAgent], ['sess-mid', midAgent], ['sess-worker', workerAgent]])
    const bots = {
      main: { id: 'main', name: 'Main', role: 'main', sessionId: 'sess-main' },
      mid: { id: 'mid', name: 'Lead', role: 'member', sessionId: 'sess-mid' },
      worker: { id: 'worker', name: 'Worker', role: 'member', sessionId: 'sess-worker' },
    }
    const env = makeHostStub('long-nested-result', { bots, agentsMap })

    const keptFiles = []
    const attachedCalls = []
    env.rt.keepResultFile = (wid, text) => {
      keptFiles.push({ wid, length: text.length })
      return `results/${wid}.txt`
    }
    env.rt.attachLong = async (text, name) => {
      attachedCalls.push({ name, length: text.length })
      return {
        text: `${text.slice(0, 120)}... [attached]`,
        files: [{ name, path: `/tmp/${name}` }],
        length: text.length,
        displayLength: 120,
      }
    }

    // Create a non-foreground parent task (Lead) delegating a child task (Worker).
    const fgMain = env.rt.coordDb.ensureForegroundWork({
      botId: 'main', workId: 'fg:main', logicalAddress: 'foreground:main', sessionId: 'sess-main',
    }).work
    const parentTask = env.rt.coordDb.createWork({
      workId: 'w-3783-parent-task',
      workRef: 'W30',
      botId: 'mid',
      kind: 'task',
      logicalAddress: 'task:w-3783-parent-task',
      sessionId: 'sess-mid',
      parentWorkId: fgMain.workId,
      status: 'waiting',
    }).work
    const childWork = env.rt.coordDb.createWork({
      workId: 'w-3783-child-long',
      workRef: 'W31',
      botId: 'worker',
      kind: 'task',
      logicalAddress: 'task:w-3783-child-long',
      sessionId: 'sess-worker',
      parentWorkId: parentTask.workId,
      goal: 'Produce full long report',
    }).work
    env.rt.coordDb.createCall({
      callId: 'c-3783-nested-long',
      parentWorkId: parentTask.workId,
      childWorkId: childWork.workId,
      callerBotId: 'mid',
      calleeBotId: 'worker',
      returnAddress: parentTask.logicalAddress,
    })
    env.rt.coordDb.receiveMessage({
      workId: childWork.workId,
      kind: 'request',
      bodyPreview: 'Produce full long report',
      payload: { role: 'request', text: 'Produce full long report', from: 'mid' },
    })
    await env.rt.kickScheduler({ workId: childWork.workId })
    assert.equal(env.rt.coordDb.getWork(childWork.workId).status, 'running')

    const longBody = 'Long nested analysis line.\n'.repeat(1200) // ~32,400 chars (> TEXT_KEPT 2000 and > MESSAGE_INLINE_MAX 16000)
    env.ctx.sessionController.deliveryStatus = async () => ({
      status: 'completed',
      consumed: true,
      turn: 1,
      assistantText: longBody,
    })

    const res = await env.rt.recoverStrandedRunningWorkAsync(childWork.workId, { reason: 'periodic_reconcile', kick: false })
    assert.equal(res.settled, true)
    assert.equal(res.outcome, 'done')
    assert.equal(keptFiles.length, 1, 'nested non-foreground parent must persist full result file via rt.keepResultFile')
    assert.equal(keptFiles[0].wid, childWork.workId)
    assert.equal(keptFiles[0].length, longBody.length)
    assert.equal(attachedCalls.length, 1, 'reply exceeding MESSAGE_INLINE_MAX must offload via rt.attachLong')
    assert.equal(attachedCalls[0].length, longBody.length)

    const settledCalls = env.rt.coordDb.listCalls({ parentWorkId: parentTask.workId })
    const nestedCall = settledCalls.find(c => c.childWorkId === childWork.workId)
    assert.equal(nestedCall.resultRef, `results/${childWork.workId}.txt`)
    assert.equal(nestedCall.resultSummary.length, 2000)

    const parentInbox = env.rt.coordDb.listInbox(parentTask.workId, { unreadOnly: true })
    assert.equal(parentInbox.length, 1)
    assert.equal(parentInbox[0].payload.resultLength, longBody.length)
    assert.equal(parentInbox[0].payload.length, longBody.length)
    assert.equal(parentInbox[0].payload.files?.[0]?.name, 'Answer from Worker.txt')
    assert.ok(parentInbox[0].payload.renderedText.length < longBody.length, 'inlined renderedText must use the offloaded attachLong summary')
  })
})
