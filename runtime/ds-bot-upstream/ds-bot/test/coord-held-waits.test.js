import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { fakeContext } from './fake-ctx.js'

function makeDb(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-held-waits-'))
  const db = openCoordinationDb({ path: join(dir, 'coordination.sqlite') })
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  return db
}

async function startHost(t) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-held-waits-host-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Assistant', sessionId: 'b', createdAt: 2 },
      c: { id: 'c', name: 'Reviewer', role: 'Ops', sessionId: 'c', createdAt: 3 },
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }))
  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      agents.set(sessionId, {
        session: { id: sessionId, requestHeader: () => undefined, deriveMessages: () => [] },
        id: sessionId,
        calls,
        status: 'idle',
        followup(message) { calls.push(['followup', message]) },
        steer(message) { calls.push(['steer', message]) },
        inject(message) { calls.push(['inject', message]) },
        cancel(cause) { calls.push(['cancel', cause]) },
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
      })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {}, messageProjections: [], get: id => agentOf(id).session },
  })
  ctx.get = key => (key === 'agents' ? agents : undefined)
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  return { rt, agents, agentOf }
}

test('held child wait (paused / needs_verification) does not starve sibling results on foreground or task works', (t) => {
  const db = makeDb(t)
  for (const heldStatus of ['paused', 'needs_verification']) {
    const botId = heldStatus === 'paused' ? 'a' : 'd'
    const fg = db.ensureForegroundWork({ botId, workId: `fg:${botId}`, logicalAddress: `foreground:${botId}`, sessionId: botId }).work
    const heldChild = db.createWork({ workId: `w-held-${heldStatus}`, workRef: `W1-${heldStatus}`, botId: 'b', kind: 'task', logicalAddress: `task:w-held-${heldStatus}`, parentWorkId: fg.workId }).work
    const okChild = db.createWork({ workId: `w-ok-${heldStatus}`, workRef: `W2-${heldStatus}`, botId: 'c', kind: 'task', logicalAddress: `task:w-ok-${heldStatus}`, parentWorkId: fg.workId }).work

    db.createCall({ callId: `c-held-${heldStatus}`, parentWorkId: fg.workId, childWorkId: heldChild.workId, callerBotId: botId, calleeBotId: 'b', returnAddress: fg.logicalAddress })
    db.createCall({ callId: `c-ok-${heldStatus}`, parentWorkId: fg.workId, childWorkId: okChild.workId, callerBotId: botId, calleeBotId: 'c', returnAddress: fg.logicalAddress })
    db.parkWaiting(fg.workId)
    db.pauseWork(heldChild.workId, { status: heldStatus, reason: 'interrupted_tools' })

    // Sibling result settles while heldChild's required call wait is still open -> parent MUST wake immediately.
    const settled = db.settleWork({ workId: okChild.workId, outcome: 'done', force: true, summary: `Result despite ${heldStatus}` })
    assert.ok(settled.wokenParents.includes(fg.workId), `${heldStatus} child wait must not block sibling result wake`)
    assert.equal(db.getWork(fg.workId).status, 'queued')

    // Mid-turn sibling result arriving while fg is running must also requeue on yieldWork despite heldChild.
    const claim = db.claimReady({ workId: fg.workId })
    assert.equal(claim.unreadMessages[0].bodyPreview, `Result despite ${heldStatus}`)
    const midChild = db.createWork({ workId: `w-mid-${heldStatus}`, botId: 'c', kind: 'task', logicalAddress: `task:w-mid-${heldStatus}`, parentWorkId: fg.workId }).work
    db.createCall({ callId: `c-mid-${heldStatus}`, parentWorkId: fg.workId, childWorkId: midChild.workId, callerBotId: botId, calleeBotId: 'c', returnAddress: fg.logicalAddress })
    db.settleWork({ workId: midChild.workId, outcome: 'done', force: true, summary: 'Mid-turn sibling result' })

    const yielded = db.yieldWork({
      workId: fg.workId,
      claimToken: claim.claimToken,
      ackThroughSeq: claim.claimedInboxSeq,
      expectedRevision: claim.claimedRevision,
      expectedInboxSeq: claim.claimedInboxSeq,
    })
    assert.equal(yielded.conflict, true, `yieldWork must requeue unread sibling result when only ${heldStatus} wait remains`)
    assert.equal(yielded.reason, 'unread_inbox')
    assert.equal(db.getWork(fg.workId).status, 'queued')
  }
})

test('pausing the last live child immediately unblocks a waiting parent holding finished sibling results', (t) => {
  const db = makeDb(t)
  const parent = db.createWork({ workId: 'task:parent-1', botId: 'a', kind: 'task', logicalAddress: 'task:parent-1', status: 'waiting' }).work
  const child1 = db.createWork({ workId: 'task:child-1', botId: 'b', kind: 'task', logicalAddress: 'task:child-1', parentWorkId: parent.workId }).work
  const child2 = db.createWork({ workId: 'task:child-2', botId: 'c', kind: 'task', logicalAddress: 'task:child-2', parentWorkId: parent.workId }).work

  db.createCall({ callId: 'call-1', parentWorkId: parent.workId, childWorkId: child1.workId, callerBotId: 'a', calleeBotId: 'b', returnAddress: parent.logicalAddress })
  db.createCall({ callId: 'call-2', parentWorkId: parent.workId, childWorkId: child2.workId, callerBotId: 'a', calleeBotId: 'c', returnAddress: parent.logicalAddress })

  // child1 finishes while child2 is still live -> parent waits as normal fan-out barrier.
  const res1 = db.settleWork({ workId: child1.workId, outcome: 'done', force: true, summary: 'Part 1 done' })
  assert.deepEqual(res1.wokenParents, [])
  assert.equal(db.getWork(parent.workId).status, 'waiting')

  // child2 then pauses for manual verification -> parent is unblocked right away so Part 1 is not stranded.
  const pauseRes = db.pauseWork(child2.workId, { status: 'needs_verification', reason: 'delivery_status_unreadable' })
  assert.ok(pauseRes.wokenParents.includes(parent.workId))
  assert.equal(db.getWork(parent.workId).status, 'queued')
  const claimed = db.claimReady({ workId: parent.workId })
  assert.equal(claimed.unreadMessages.length, 1)
  assert.equal(claimed.unreadMessages[0].bodyPreview, 'Part 1 done')
})

test('sweepStarvedWaitingWorks heals stranded idle children, archives orphaned calls, and wakes parents with results held behind paused waits', (t) => {
  const db = makeDb(t)
  const fg = db.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'a' }).work

  // 1. Delegated child that already ran/consumed input yet fell stranded in `idle`.
  const stranded = db.createWork({ workId: 'task:stranded', workRef: 'W9', botId: 'b', kind: 'task', logicalAddress: 'task:stranded', parentWorkId: fg.workId }).work
  db.createCall({
    callId: 'c-stranded',
    parentWorkId: fg.workId,
    childWorkId: stranded.workId,
    callerBotId: 'a',
    calleeBotId: 'b',
    returnAddress: fg.logicalAddress,
    initialMessage: { bodyPreview: 'Run check' },
  })
  const strandedClaim = db.claimReady({ workId: stranded.workId })
  db.yieldWork({ workId: stranded.workId, claimToken: strandedClaim.claimToken, ackThroughSeq: strandedClaim.claimedInboxSeq, nextStatus: 'idle' })
  db.parkWaiting(fg.workId)

  // 2. Another foreground holding unread result behind a paused child (pre-fix persisted state).
  const fgHeld = db.ensureForegroundWork({ botId: 'c', workId: 'fg:c', logicalAddress: 'foreground:c', sessionId: 'c' }).work
  const pausedChild = db.createWork({ workId: 'task:paused-c', workRef: 'W10', botId: 'b', kind: 'task', logicalAddress: 'task:paused-c', parentWorkId: fgHeld.workId }).work
  db.createCall({ callId: 'c-paused-c', parentWorkId: fgHeld.workId, childWorkId: pausedChild.workId, callerBotId: 'c', calleeBotId: 'b', returnAddress: fgHeld.logicalAddress })
  db.pauseWork(pausedChild.workId, { reason: 'no_progress' })
  db.receiveMessage({ workId: fgHeld.workId, kind: 'result', senderBotId: 'a', bodyPreview: 'Held pre-upgrade result', wake: false })
  db.parkWaiting(fgHeld.workId)

  // 3. Open call whose child is already terminal without settling the call row.
  const parentOrphanCall = db.createWork({ workId: 'task:p-orphan', botId: 'a', kind: 'task', logicalAddress: 'task:p-orphan', status: 'waiting' }).work
  const deadChild = db.createWork({ workId: 'task:dead-c', botId: 'b', kind: 'task', logicalAddress: 'task:dead-c', status: 'idle', parentWorkId: parentOrphanCall.workId }).work
  db.createCall({ callId: 'c-orphan', parentWorkId: parentOrphanCall.workId, childWorkId: deadChild.workId, callerBotId: 'a', calleeBotId: 'b', returnAddress: parentOrphanCall.logicalAddress })
  db.settleWork({ workId: deadChild.workId, outcome: 'stopped', force: true, notifyParents: false })

  db.sweepStarvedWaitingWorks()

  assert.equal(db.getWork(stranded.workId).status, 'stopped', 'stranded idle child must settle on startup sweep')
  assert.equal(db.getWork(fg.workId).status, 'queued', 'foreground waiting on stranded child must wake')
  assert.equal(db.getWork(fgHeld.workId).status, 'queued', 'foreground holding unread result behind paused wait must wake on sweep')
  assert.equal(db.getCall('c-orphan').status, 'stopped', 'orphaned open call pointing at terminal child must archive')
})

test('statusOf preserves plain text for live waits while surfacing ref, stalled status, and blocked unread results for stuck waits', async (t) => {
  const { rt } = await startHost(t)

  // Live wait: keeps exact plain phrasing without extra noise, even when a sibling result is already queued in inbox.
  const liveParent = rt.coordDb.createWork({ workId: 'task:live-p', workRef: 'W1', botId: 'a', kind: 'task', logicalAddress: 'task:live-p', status: 'waiting' }).work
  const liveChild = rt.coordDb.createWork({ workId: 'task:live-c', workRef: 'W2', botId: 'b', kind: 'task', logicalAddress: 'task:live-c', status: 'running', parentWorkId: liveParent.workId }).work
  rt.coordDb.createCall({ callId: 'c-live', parentWorkId: liveParent.workId, childWorkId: liveChild.workId, callerBotId: 'a', calleeBotId: 'b', returnAddress: liveParent.logicalAddress })
  assert.equal(rt.statusOf('a'), 'waiting for Writer to hand back work')
  rt.coordDb.receiveMessage({ workId: liveParent.workId, kind: 'result', senderBotId: 'c', bodyPreview: 'Reviewer finished', wake: false })
  assert.equal(rt.statusOf('a'), 'waiting for Writer to hand back work')

  // Held wait with unread result: surfaces ref, paused status, and cancel_work recovery hint.
  rt.coordDb.pauseWork(liveChild.workId, { reason: 'no_progress' })
  const stuckStatus = rt.statusOf('a')
  assert.match(stuckStatus, /Writer #W2 \(paused\)/)
  assert.match(stuckStatus, /1 unread result held behind 1 stalled wait; use cancel_work/)
})

test('resumeWork queues parent with unread sibling result when child stays paused, but waits when child is resumed or inbox is empty', (t) => {
  const db = makeDb(t)

  // Case 1: resumeChain=false with unread sibling result behind a still-paused child -> parent must queue immediately.
  const p1 = db.createWork({ workId: 'task:res-p1', botId: 'a', kind: 'task', logicalAddress: 'task:res-p1', status: 'waiting' }).work
  const c1 = db.createWork({ workId: 'task:res-c1', botId: 'b', kind: 'task', logicalAddress: 'task:res-c1', parentWorkId: p1.workId }).work
  db.createCall({ callId: 'c-res-1', parentWorkId: p1.workId, childWorkId: c1.workId, callerBotId: 'a', calleeBotId: 'b', returnAddress: p1.logicalAddress })
  db.pauseWork(p1.workId, { pauseChain: true, reason: 'no_progress' })
  db.receiveMessage({ workId: p1.workId, kind: 'result', senderBotId: 'c', bodyPreview: 'Sibling result', wake: false })
  const r1 = db.resumeWork(p1.workId, { resumeChain: false })
  assert.equal(db.getWork(p1.workId).status, 'queued')
  assert.ok(r1.queuedWorkIds.includes(p1.workId))
  assert.equal(db.getWork(c1.workId).status, 'paused')

  // Case 2: resumeChain=true resumes both parent and child -> child is live again, so parent waits while child queues.
  const p2 = db.createWork({ workId: 'task:res-p2', botId: 'a', kind: 'task', logicalAddress: 'task:res-p2', status: 'waiting' }).work
  const c2 = db.createWork({ workId: 'task:res-c2', botId: 'b', kind: 'task', logicalAddress: 'task:res-c2', parentWorkId: p2.workId }).work
  db.createCall({ callId: 'c-res-2', parentWorkId: p2.workId, childWorkId: c2.workId, callerBotId: 'a', calleeBotId: 'b', returnAddress: p2.logicalAddress })
  db.pauseWork(p2.workId, { pauseChain: true, reason: 'no_progress' })
  db.receiveMessage({ workId: p2.workId, kind: 'result', senderBotId: 'c', bodyPreview: 'Sibling result 2', wake: false })
  const r2 = db.resumeWork(p2.workId, { resumeChain: true })
  assert.equal(db.getWork(p2.workId).status, 'waiting')
  assert.equal(db.getWork(c2.workId).status, 'queued')
  assert.deepEqual(r2.queuedWorkIds, [c2.workId])

  // Case 3: resumeChain=false with NO unread waking inbox -> parent stays waiting (no ghost turn).
  const p3 = db.createWork({ workId: 'task:res-p3', botId: 'a', kind: 'task', logicalAddress: 'task:res-p3', status: 'waiting' }).work
  const c3 = db.createWork({ workId: 'task:res-c3', botId: 'b', kind: 'task', logicalAddress: 'task:res-c3', parentWorkId: p3.workId }).work
  db.createCall({ callId: 'c-res-3', parentWorkId: p3.workId, childWorkId: c3.workId, callerBotId: 'a', calleeBotId: 'b', returnAddress: p3.logicalAddress })
  db.pauseWork(p3.workId, { pauseChain: true, reason: 'no_progress' })
  const r3 = db.resumeWork(p3.workId, { resumeChain: false })
  assert.equal(db.getWork(p3.workId).status, 'waiting')
  assert.deepEqual(r3.queuedWorkIds, [])
})

test('sweepStarvedWaitingWorks also wakes works holding an unread answer behind a paused child wait', (t) => {
  const db = makeDb(t)
  const parent = db.createWork({ workId: 'task:ans-p', botId: 'a', kind: 'task', logicalAddress: 'task:ans-p', status: 'waiting' }).work
  const pausedChild = db.createWork({ workId: 'task:ans-c', botId: 'b', kind: 'task', logicalAddress: 'task:ans-c', parentWorkId: parent.workId }).work
  db.createCall({ callId: 'c-ans', parentWorkId: parent.workId, childWorkId: pausedChild.workId, callerBotId: 'a', calleeBotId: 'b', returnAddress: parent.logicalAddress })
  db.pauseWork(pausedChild.workId, { reason: 'no_progress' })
  db.receiveMessage({ workId: parent.workId, kind: 'answer', senderBotId: 'c', bodyPreview: 'Yes, proceed', wake: false })
  db.parkWaiting(parent.workId)

  const swept = db.sweepStarvedWaitingWorks()
  assert.ok(swept.results.some(r => r.workId === parent.workId && r.reason === 'held_wait_unblocked'))
  assert.equal(db.getWork(parent.workId).status, 'queued')
})

test('sweepStarvedWaitingWorks excludes /v1 API tracking rows (api_run_id IS NOT NULL) while still sweeping linked API tasks', (t) => {
  const db = makeDb(t)

  // External /v1 API tracking row persisted as idle with wake:false request input.
  db.createWork({
    workId: 'api:run_live_1',
    kind: 'task',
    botId: 'a',
    sessionId: null,
    logicalAddress: 'api:run_live_1',
    status: 'idle',
    originKind: 'api',
    apiRunId: 'run_live_1',
  })
  db.receiveMessage({
    workId: 'api:run_live_1',
    kind: 'request',
    dedupKey: 'api-input:run_live_1',
    senderAddress: 'api:tok_1',
    bodyPreview: 'Run via API',
    wake: false,
  })

  // Separate scheduler-managed background task spawned by an API run (apiRunId: null, originKind: 'api').
  const linkedTask = db.createWork({
    workId: 'task:linked-api-1',
    kind: 'task',
    botId: 'a',
    logicalAddress: 'task:linked-api-1',
    status: 'waiting',
    originKind: 'api',
  }).work
  const pausedChild = db.createWork({
    workId: 'task:linked-api-child',
    kind: 'task',
    botId: 'b',
    logicalAddress: 'task:linked-api-child',
    parentWorkId: linkedTask.workId,
  }).work
  db.createCall({
    callId: 'c-linked-api',
    parentWorkId: linkedTask.workId,
    childWorkId: pausedChild.workId,
    callerBotId: 'a',
    calleeBotId: 'b',
    returnAddress: linkedTask.logicalAddress,
  })
  db.pauseWork(pausedChild.workId, { reason: 'no_progress' })
  db.receiveMessage({ workId: linkedTask.workId, kind: 'result', senderBotId: 'c', bodyPreview: 'Sibling ready', wake: false })
  db.parkWaiting(linkedTask.workId)

  const swept = db.sweepStarvedWaitingWorks()
  assert.equal(db.getWork('api:run_live_1').status, 'idle', 'API tracking row must never be queued by generic startup sweep')
  assert.equal(db.peekReady({ limit: 50 }).some(r => r.workId === 'api:run_live_1'), false)
  assert.equal(db.getWork(linkedTask.workId).status, 'queued', 'linked API background task with apiRunId=null must still be unblocked')
  assert.ok(swept.results.some(r => r.workId === linkedTask.workId && r.reason === 'held_wait_unblocked'))
})

test('live resolveWait and terminal-ask settleWork immediately wake a parent even when a sibling call child is paused', (t) => {
  const db = makeDb(t)

  // 1. Live resolveWait (clarification answer) while sibling call child is paused.
  const fgC = db.ensureForegroundWork({ botId: 'c', workId: 'fg:c', logicalAddress: 'foreground:c', sessionId: 'c' }).work
  const p1 = db.createWork({ workId: 'task:live-ask-p1', botId: 'a', kind: 'task', logicalAddress: 'task:live-ask-p1', status: 'waiting' }).work
  const paused1 = db.createWork({ workId: 'task:live-ask-paused1', botId: 'b', kind: 'task', logicalAddress: 'task:live-ask-paused1', parentWorkId: p1.workId }).work
  db.createCall({ callId: 'c-live-ask-1', parentWorkId: p1.workId, childWorkId: paused1.workId, callerBotId: 'a', calleeBotId: 'b', returnAddress: p1.logicalAddress })
  db.pauseWork(paused1.workId, { reason: 'no_progress' })
  const askWait = db.addWait({ workId: p1.workId, kind: 'ask', targetId: 'ask-1', targetWorkId: fgC.workId, required: true }).wait
  db.parkWaiting(p1.workId)

  const resolved = db.resolveWait({
    waitId: askWait.waitId,
    status: 'resolved',
    inboxMessage: { kind: 'answer', senderBotId: 'c', bodyPreview: 'Use option B' },
  })
  assert.equal(resolved.workWoken, true)
  assert.equal(db.getWork(p1.workId).status, 'queued')

  // 2. Terminal ask target settles while asker also holds a paused sibling call wait.
  const p2 = db.createWork({ workId: 'task:live-ask-p2', botId: 'a', kind: 'task', logicalAddress: 'task:live-ask-p2', status: 'waiting' }).work
  const paused2 = db.createWork({ workId: 'task:live-ask-paused2', botId: 'b', kind: 'task', logicalAddress: 'task:live-ask-paused2', parentWorkId: p2.workId }).work
  const askTarget = db.createWork({ workId: 'task:live-ask-target2', botId: 'c', kind: 'task', logicalAddress: 'task:live-ask-target2', status: 'running' }).work
  db.createCall({ callId: 'c-live-ask-2', parentWorkId: p2.workId, childWorkId: paused2.workId, callerBotId: 'a', calleeBotId: 'b', returnAddress: p2.logicalAddress })
  db.pauseWork(paused2.workId, { reason: 'no_progress' })
  db.addWait({ workId: p2.workId, kind: 'ask', targetId: 'ask-2', targetWorkId: askTarget.workId, required: true })
  db.parkWaiting(p2.workId)

  const settled = db.settleWork({ workId: askTarget.workId, outcome: 'stopped', force: true })
  assert.ok(settled.wokenAskers.includes(p2.workId))
  assert.equal(db.getWork(p2.workId).status, 'queued')
})

test('reconcileLostWorks abandons all lost works (open + paused) before kicking scheduler once for a single batched wake', async (t) => {
  const { rt } = await startHost(t)
  const fg = rt.coordDb.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'a' }).work

  // Create paused lost child first, then open lost child second so listWorks (DESC) sees the open child first.
  const lostPaused = rt.coordDb.createWork({ workId: 'task:lost-paused', workRef: 'WL1', botId: 'ghost-bot', kind: 'task', logicalAddress: 'task:lost-paused', parentWorkId: fg.workId }).work
  rt.coordDb.createCall({ callId: 'c-lost-paused', parentWorkId: fg.workId, childWorkId: lostPaused.workId, callerBotId: 'a', calleeBotId: 'ghost-bot', returnAddress: fg.logicalAddress })
  rt.coordDb.pauseWork(lostPaused.workId, { reason: 'no_progress' })

  const lostOpen = rt.coordDb.createWork({ workId: 'task:lost-open', workRef: 'WL2', botId: 'ghost-bot', kind: 'task', logicalAddress: 'task:lost-open', status: 'running', parentWorkId: fg.workId }).work
  rt.coordDb.createCall({ callId: 'c-lost-open', parentWorkId: fg.workId, childWorkId: lostOpen.workId, callerBotId: 'a', calleeBotId: 'ghost-bot', returnAddress: fg.logicalAddress })
  rt.coordDb.parkWaiting(fg.workId)

  let kicks = 0
  let unreadAtKick = 0
  rt.kickScheduler = async () => {
    kicks += 1
    unreadAtKick = rt.coordDb.listInbox(fg.workId, { unreadOnly: true, includeNotes: false, limit: 10 }).length
  }

  rt.reconcileLostWorks()
  assert.equal(kicks, 1, 'reconcileLostWorks must kick scheduler once after abandoning the full batch')
  assert.equal(unreadAtKick, 2, 'both open and paused lost works must already be settled into parent inbox when scheduler kicks')
  assert.equal(rt.coordDb.getWork(fg.workId).status, 'queued')

  // Abandoning an orphan lost work with no parent/asker must NOT kick the scheduler for unrelated queued works.
  const orphanLost = rt.coordDb.createWork({ workId: 'task:orphan-lost', workRef: 'WL3', botId: 'ghost-bot', kind: 'task', logicalAddress: 'task:orphan-lost', status: 'paused' }).work
  rt.coordDb.createWork({ workId: 'task:unrelated-queued', workRef: 'WL4', botId: 'b', kind: 'task', logicalAddress: 'task:unrelated-queued', status: 'queued' })
  rt.reconcileLostWorks()
  assert.equal(rt.coordDb.getWork(orphanLost.workId).status, 'stopped')
  assert.equal(kicks, 1, 'no-wake abandonment must not trigger a scheduler kick')

  // Passing { kick: false } (as startup adoptLiveWork does) defers kicking even when a parent wakes.
  const fg2 = rt.coordDb.ensureForegroundWork({ botId: 'c', workId: 'fg:c', logicalAddress: 'foreground:c', sessionId: 'c' }).work
  const lostDeferred = rt.coordDb.createWork({ workId: 'task:lost-deferred', workRef: 'WL5', botId: 'ghost-bot', kind: 'task', logicalAddress: 'task:lost-deferred', parentWorkId: fg2.workId }).work
  rt.coordDb.createCall({ callId: 'c-lost-deferred', parentWorkId: fg2.workId, childWorkId: lostDeferred.workId, callerBotId: 'c', calleeBotId: 'ghost-bot', returnAddress: fg2.logicalAddress })
  rt.coordDb.parkWaiting(fg2.workId)
  rt.reconcileLostWorks({ kick: false })
  assert.equal(rt.coordDb.getWork(fg2.workId).status, 'queued')
  assert.equal(kicks, 1, 'reconcileLostWorks({ kick: false }) must defer scheduling to caller')
})
test('#3975-R4: abandonWork(gone) on a plain bot work never re-anchors zombie reports onto the missing bot foreground', async (t) => {
  const { rt } = await startHost(t)
  // The ghost bot HAS a foreground row (it chatted before vanishing from the roster) — the
  // exact shape the reviewer flagged: `fg` rows are skipped by reconcileLostWorks, so the
  // row survives and a wrong scan would happily re-anchor into it.
  rt.coordDb.ensureForegroundWork({ botId: 'ghost-bot', workId: 'fg:ghost-bot', logicalAddress: 'foreground:ghost-bot', sessionId: 'ghost-bot' })
  const lost = rt.coordDb.createWork({ workId: 'task:lost-report', workRef: 'WL9', botId: 'ghost-bot', kind: 'task', logicalAddress: 'task:lost-report', status: 'running' }).work

  // An unread report-back zombie row sits in the lost work's inbox (delivered live onto it
  // while it was still running, never consumed).
  rt.coordDb.receiveMessage({
    workId: lost.workId,
    kind: 'result',
    dedupKey: 'call:rep-ghost:result',
    senderAddress: 'room-report:r1:rep-ghost',
    senderBotId: 'ghost-bot',
    bodyPreview: 'replies',
    payload: { role: 'report', renderedText: 'replies' },
    wake: false,
  })
  assert.equal(rt.botOf('ghost-bot'), undefined, 'the bot is already off the roster')

  rt.reconcileLostWorks()
  assert.equal(rt.coordDb.getWork(lost.workId).status, 'stopped', 'the lost work is abandoned as stopped')
  const fgRow = rt.coordDb.getWork('fg:ghost-bot')
  assert.equal(rt.coordDb.listInbox(fgRow.workId).filter(row => row.payload?.role === 'report').length, 0, 'no report copy is re-anchored onto the missing bot foreground')
  assert.equal(fgRow.status === 'queued', false, 'the dead foreground is never queued')
  assert.equal(rt.coordDb.peekReady({}).some(row => row.botId === 'ghost-bot'), false, 'nothing is scheduled for the missing bot')
  // The zombie row itself is also left untouched: the scan never runs for the missing bot.
  assert.equal(rt.coordDb.listInbox(lost.workId).find(row => row.payload?.role === 'report')?.archived, false, 'the original row is untouched when the scan is skipped')
})
