import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'
import {
  CoordinationError,
  SCHEMA_VERSION,
  canonicalizeWorkspaceDir,
  computeProgressSignature,
  install,
  openCoordinationDb,
} from '../src/host/coordination-db.js'
import { createRuntime } from '../index.js'
import { install as installStore } from '../src/host/store.js'
import { fakeContext } from './fake-ctx.js'

const tempDirs = []
after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch {}
  }
})
function tempDir(prefix = 'dsb-coord-db-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeDb(t, opts = {}) {
  const dir = tempDir('dsb-coord-db-')
  let tick = 1_700_000_000_000
  const db = openCoordinationDb({
    home: dir,
    now: () => {
      tick += 10
      return tick
    },
    ...opts,
  })
  t.after(() => {
    db.close()
  })
  return { db, dir, path: join(dir, 'coordination.sqlite') }
}

test('schema initialization, WAL mode, foreground uniqueness, and logical address rebinding', (t) => {
  const { db, path } = makeDb(t)
  assert.equal(db.schemaVersion(), SCHEMA_VERSION)
  assert.equal(db.readonly, false)

  const raw = new DatabaseSync(path)
  t.after(() => raw.close())
  assert.equal(raw.prepare('PRAGMA journal_mode').get().journal_mode, process.platform === 'win32' ? 'delete' : 'wal')

  const fg1 = db.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-1' })
  assert.equal(fg1.created, true)
  assert.equal(fg1.work.kind, 'foreground')
  assert.equal(fg1.work.priority, 'foreground')
  assert.equal(fg1.work.logicalAddress, 'foreground:botA')
  assert.equal(fg1.work.sessionId, 'sess-1')

  const fg2 = db.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-other' })
  assert.equal(fg2.created, false)
  assert.equal(fg2.work.workId, fg1.work.workId)

  assert.throws(
    () => db.createWork({ botId: 'botA', kind: 'foreground', workId: 'fg-dup' }),
    err => err instanceof CoordinationError && err.code === 'coordination/foreground_exists',
  )

  // Part switch rebinds session_id without changing logicalAddress.
  const rebound = db.rebindSession(fg1.work.workId, 'sess-2')
  assert.equal(rebound.sessionId, 'sess-2')
  assert.equal(rebound.logicalAddress, 'foreground:botA')
  assert.equal(db.getWorkBySessionId('sess-2').workId, fg1.work.workId)
  assert.equal(db.getWorkByLogicalAddress('foreground:botA').workId, fg1.work.workId)

  // External API Run maps 1:1 to a work with idempotency key deduplication.
  const run1 = db.createWork({
    botId: 'botA',
    kind: 'task',
    originKind: 'api',
    apiRunId: 'run_abc123',
    apiIdempotencyKey: 'tok1:botA:req-42',
    apiMeta: { tokenName: 'ci-bot', mode: 'task' },
  })
  assert.equal(run1.created, true)
  const runDup = db.createWork({
    botId: 'botA',
    kind: 'task',
    originKind: 'api',
    apiRunId: 'run_should_ignore',
    apiIdempotencyKey: 'tok1:botA:req-42',
  })
  assert.equal(runDup.created, false)
  assert.equal(runDup.deduplicated, true)
  assert.equal(runDup.work.workId, run1.work.workId)
  assert.equal(db.getWorkByApiRunId('run_abc123').workId, run1.work.workId)
  assert.equal(db.getWorkByApiIdempotencyKey('tok1:botA:req-42').workId, run1.work.workId)
})

test('inbox ordering, dedupKey idempotency, ready deduplication, priority order, and zero-wake note invariant', (t) => {
  const { db } = makeDb(t)
  const fg = db.ensureForegroundWork({ botId: 'botA' }).work
  const bg = db.createWork({ botId: 'botA', kind: 'task', priority: 'background', title: 'bg' }).work
  const inter = db.createWork({ botId: 'botA', kind: 'task', priority: 'interactive', title: 'inter' }).work

  // 10 rapid revisions -> 10 ordered seq rows, revision bumped 10 times, strictly 1 ready card.
  for (let i = 1; i <= 10; i += 1) {
    const res = db.receiveMessage({
      workId: bg.workId,
      kind: 'revise',
      dedupKey: `rev-${i}`,
      bodyPreview: `update #${i}`,
    })
    assert.equal(res.accepted, true)
    assert.equal(res.deduplicated, false)
    assert.equal(res.message.seq, i)
  }
  const dup = db.receiveMessage({
    workId: bg.workId,
    kind: 'revise',
    dedupKey: 'rev-5',
    bodyPreview: 'update #5 retry',
  })
  assert.equal(dup.deduplicated, true)
  assert.equal(dup.message.seq, 5)

  const bgAfter = db.getWork(bg.workId)
  assert.equal(bgAfter.revision, 11)
  assert.equal(db.listInbox(bg.workId).length, 10)
  assert.equal(db.peekReady({ botId: 'botA' }).filter(r => r.workId === bg.workId).length, 1)

  // `note` NEVER sets ready and NEVER wakes an idle work (even if wake: true is mistakenly passed).
  const noteRes = db.receiveMessage({
    workId: fg.workId,
    kind: 'note',
    dedupKey: 'note-1',
    bodyPreview: 'FYI only',
    wake: true,
  })
  assert.equal(noteRes.accepted, true)
  assert.equal(noteRes.readyEnqueued, false)
  assert.equal(db.getWork(fg.workId).status, 'idle')
  assert.equal(db.peekReady({ botId: 'botA' }).some(r => r.workId === fg.workId), false)

  const bg2 = db.createWork({ botId: 'botA', kind: 'task', priority: 'background', title: 'bg2' }).work
  db.receiveMessage({ workId: bg2.workId, kind: 'request', bodyPreview: 'bg2 start' })
  db.receiveMessage({ workId: inter.workId, kind: 'request', bodyPreview: 'inter start' })
  db.receiveMessage({ workId: fg.workId, kind: 'request', bodyPreview: 'user chat' })

  const readyOrder = db.peekReady({ botId: 'botA' }).map(r => r.workId)
  assert.equal(readyOrder[0], fg.workId)
  assert.equal(readyOrder.at(-1), bg2.workId)

  const claimedFg = db.claimReady({ botId: 'botA' })
  assert.equal(claimedFg.work.workId, fg.workId)
  assert.equal(claimedFg.unreadMessages.length, 1)
  assert.equal(claimedFg.notes.length, 1)
  assert.equal(claimedFg.notes[0].kind, 'note')
})

test('claim/yield atomic race check: revision or new waking inbox blocks stale yield, silent note does not', (t) => {
  const { db } = makeDb(t)
  const w = db.createWork({ botId: 'botB', kind: 'task', title: 'pricing' }).work
  db.receiveMessage({ workId: w.workId, kind: 'request', bodyPreview: 'check price' })

  const claim1 = db.claimReady({ botId: 'botB' })
  assert.equal(claim1.claimedRevision, 1)
  assert.equal(claim1.claimedInboxSeq, 1)

  // A silent note arriving mid-run MUST NOT block yield or re-queue the work.
  db.receiveMessage({ workId: w.workId, kind: 'note', bodyPreview: 'FYI sibling update' })
  const cleanYield = db.yieldWork({
    workId: w.workId,
    claimToken: claim1.claimToken,
    nextStatus: 'idle',
    expectedRevision: claim1.claimedRevision,
    expectedInboxSeq: claim1.claimedInboxSeq,
    ackThroughSeq: 1,
  })
  assert.equal(cleanYield.yielded, true)
  assert.equal(cleanYield.work.status, 'idle')
  assert.equal(db.peekReady({ botId: 'botB' }).length, 0)

  db.receiveMessage({ workId: w.workId, kind: 'request', bodyPreview: 'round 2' })
  const claim2 = db.claimReady({ botId: 'botB' })
  db.receiveMessage({ workId: w.workId, kind: 'revise', bodyPreview: 'include tax' })

  const staleYield = db.yieldWork({
    workId: w.workId,
    claimToken: claim2.claimToken,
    nextStatus: 'idle',
    expectedRevision: claim2.claimedRevision,
    expectedInboxSeq: claim2.claimedInboxSeq,
  })
  assert.equal(staleYield.yielded, false)
  assert.equal(staleYield.conflict, true)
  assert.equal(staleYield.reason, 'revision_changed')
  assert.equal(staleYield.requeued, true)
  assert.equal(staleYield.currentRevision, 2)
  assert.equal(db.getWork(w.workId).status, 'queued')
  assert.equal(db.peekReady({ botId: 'botB' }).length, 1)

  const claim3 = db.claimReady({ botId: 'botB' })
  assert.equal(claim3.claimedRevision, 2)
  assert.ok(claim3.unreadMessages.some(m => m.kind === 'revise' && m.bodyPreview === 'include tax'))
})

test('three-way race ordering: revise vs settle(done) vs stopWork, plus late result archival', (t) => {
  const { db } = makeDb(t)
  const parent = db.createWork({ botId: 'botA', kind: 'task', title: 'quote' }).work

  // Case 1: Revise commits BEFORE settle(done) -> settle is rejected and work re-queued.
  const child1 = db.createWork({ botId: 'botB', kind: 'task', title: 'price' }).work
  const call1 = db.createCall({
    parentWorkId: parent.workId,
    childWorkId: child1.workId,
    callerBotId: 'botA',
    calleeBotId: 'botB',
    initialMessage: { bodyPreview: 'compute price' },
  }).call
  const c1Claim = db.claimReady({ workId: child1.workId })
  db.receiveMessage({ workId: child1.workId, kind: 'revise', bodyPreview: 'with VAT' })

  const staleSettle = db.settleWork({
    workId: child1.workId,
    outcome: 'done',
    claimToken: c1Claim.claimToken,
    expectedRevision: c1Claim.claimedRevision,
    expectedInboxSeq: c1Claim.claimedInboxSeq,
    summary: 'old price without VAT',
  })
  assert.equal(staleSettle.settled, false)
  assert.equal(staleSettle.conflict, true)
  assert.equal(staleSettle.reason, 'revision_changed')
  assert.equal(db.getCall(call1.callId).status, 'open')

  const c1Claim2 = db.claimReady({ workId: child1.workId })
  const okSettle = db.settleWork({
    workId: child1.workId,
    outcome: 'done',
    claimToken: c1Claim2.claimToken,
    expectedRevision: c1Claim2.claimedRevision,
    expectedInboxSeq: c1Claim2.claimedInboxSeq,
    summary: 'price with VAT = 120',
  })
  assert.equal(okSettle.settled, true)
  assert.equal(db.getCall(call1.callId).status, 'done')
  assert.equal(db.getCall(call1.callId).targetRevision, 2)

  // Case 2: Revise AFTER settle(done) -> rejected as work_terminal, never resurrects.
  const lateRevise = db.receiveMessage({ workId: child1.workId, kind: 'revise', bodyPreview: 'too late' })
  assert.equal(lateRevise.accepted, false)
  assert.equal(lateRevise.reason, 'work_terminal')
  assert.equal(db.getWork(child1.workId).status, 'done')
  assert.equal(db.peekReady({ botId: 'botB' }).some(r => r.workId === child1.workId), false)

  // Case 3: stopWork commits BEFORE old executor reports done -> stopped wins, late done archived only.
  const child2 = db.createWork({ botId: 'botC', kind: 'task', title: 'shipping' }).work
  const call2 = db.createCall({
    parentWorkId: parent.workId,
    childWorkId: child2.workId,
    callerBotId: 'botA',
    calleeBotId: 'botC',
    initialMessage: { bodyPreview: 'compute shipping' },
  }).call
  const c2Claim = db.claimReady({ workId: child2.workId })

  const stopped = db.stopWork(child2.workId, { reason: 'user cancelled', by: 'user' })
  assert.equal(stopped.settled, true)
  assert.equal(stopped.work.status, 'stopped')
  assert.equal(db.getCall(call2.callId).status, 'stopped')

  const lateDone = db.settleWork({
    workId: child2.workId,
    outcome: 'done',
    claimToken: c2Claim.claimToken,
    summary: 'late shipping result',
  })
  assert.equal(lateDone.settled, false)
  assert.equal(lateDone.alreadyTerminal, true)
  assert.equal(lateDone.status, 'stopped')
  assert.equal(lateDone.lateArchived, true)
  assert.equal(db.getWork(child2.workId).status, 'stopped')
  assert.equal(db.getCall(call2.callId).status, 'stopped')

  // Case 4: Cancelled parent receives late child result -> archived without resurrecting parent.
  const parentCancelled = db.createWork({ botId: 'botD', kind: 'task', title: 'cancelled parent' }).work
  const child3 = db.createWork({ botId: 'botE', kind: 'task', title: 'orphan child' }).work
  const call3 = db.createCall({
    parentWorkId: parentCancelled.workId,
    childWorkId: child3.workId,
    callerBotId: 'botD',
    calleeBotId: 'botE',
    initialMessage: { bodyPreview: 'run slow job' },
  }).call
  db.stopWork(parentCancelled.workId, { reason: 'parent stopped' })
  const lateChildSettle = db.settleWork({ workId: child3.workId, outcome: 'done', force: true, summary: 'done late' })
  assert.equal(lateChildSettle.settled, true)
  assert.deepEqual(lateChildSettle.wokenParents, [])
  assert.equal(db.getCall(call3.callId).deliveryStatus, 'archived')
  assert.equal(db.getWork(parentCancelled.workId).status, 'stopped')
  assert.equal(db.peekReady({ botId: 'botD' }).length, 0)
})

test('multi-child fan-out settlement wakes parent exactly once when all required waits resolve, with replay idempotency', (t) => {
  const { db } = makeDb(t)
  const parent = db.createWork({ botId: 'botA', kind: 'task', title: 'quote' }).work
  db.receiveMessage({ workId: parent.workId, kind: 'request', bodyPreview: 'build quote' })
  const pClaim = db.claimReady({ workId: parent.workId })

  const childB = db.createWork({ botId: 'botB', kind: 'task', title: 'price' }).work
  const childC = db.createWork({ botId: 'botC', kind: 'task', title: 'freight' }).work

  const callB = db.createCall({
    parentWorkId: parent.workId,
    childWorkId: childB.workId,
    callerBotId: 'botA',
    calleeBotId: 'botB',
    initialMessage: { bodyPreview: 'check price' },
  }).call
  const callC = db.createCall({
    parentWorkId: parent.workId,
    childWorkId: childC.workId,
    callerBotId: 'botA',
    calleeBotId: 'botC',
    initialMessage: { bodyPreview: 'check freight' },
  }).call

  const pYield = db.yieldWork({
    workId: parent.workId,
    claimToken: pClaim.claimToken,
    expectedRevision: pClaim.claimedRevision,
    expectedInboxSeq: pClaim.claimedInboxSeq,
    ackThroughSeq: pClaim.claimedInboxSeq,
  })
  assert.equal(pYield.yielded, true)
  assert.equal(pYield.work.status, 'waiting')

  const bClaim = db.claimReady({ workId: childB.workId })
  const bSettle = db.settleWork({
    workId: childB.workId,
    outcome: 'done',
    claimToken: bClaim.claimToken,
    expectedRevision: bClaim.claimedRevision,
    expectedInboxSeq: bClaim.claimedInboxSeq,
    summary: 'price=100',
  })
  assert.equal(bSettle.settled, true)
  assert.deepEqual(bSettle.wokenParents, [])
  assert.equal(db.getWork(parent.workId).status, 'waiting')
  assert.equal(db.peekReady({ botId: 'botA' }).length, 0)

  const bReplay = db.settleWork({ workId: childB.workId, outcome: 'done', force: true, summary: 'price=100' })
  assert.equal(bReplay.settled, false)
  assert.equal(bReplay.alreadyTerminal, true)
  assert.equal(db.listInbox(parent.workId).filter(m => m.kind === 'result').length, 1)

  const raw = new DatabaseSync(db.path)
  t.after(() => raw.close())
  assert.throws(
    () => raw.prepare("UPDATE calls SET return_address = 'foreground:hijack' WHERE call_id = ?").run(callB.callId),
    /calls routing fields are immutable/,
  )
  assert.throws(
    () => raw.prepare("UPDATE calls SET status = 'failed' WHERE call_id = ?").run(callB.callId),
    /call already settled/,
  )
  assert.equal(callC.returnAddress, parent.logicalAddress)

  const cClaim = db.claimReady({ workId: childC.workId })
  const cSettle = db.settleWork({
    workId: childC.workId,
    outcome: 'done',
    claimToken: cClaim.claimToken,
    expectedRevision: cClaim.claimedRevision,
    expectedInboxSeq: cClaim.claimedInboxSeq,
    summary: 'freight=20',
  })
  assert.equal(cSettle.settled, true)
  assert.deepEqual(cSettle.wokenParents, [parent.workId])
  assert.equal(db.getWork(parent.workId).status, 'queued')
  assert.equal(db.peekReady({ botId: 'botA' }).length, 1)
  assert.equal(db.listInbox(parent.workId, { unreadOnly: true }).length, 2)
})

test('settling the same child resolves both required calls from a parent and wakes it once', (t) => {
  const { db } = makeDb(t)
  const parent = db.ensureForegroundWork({ botId: 'botA' }).work
  db.receiveMessage({ workId: parent.workId, kind: 'request' })
  const parentClaim = db.claimReady({ workId: parent.workId })
  const child = db.createWork({ botId: 'botB', kind: 'task' }).work
  const callIds = ['first-call', 'second-call']
  for (const callId of callIds) {
    db.createCall({
      callId,
      parentWorkId: parent.workId,
      childWorkId: child.workId,
      callerBotId: 'botA',
      calleeBotId: 'botB',
      initialMessage: { bodyPreview: callId },
    })
  }
  const yielded = db.yieldWork({
    workId: parent.workId,
    claimToken: parentClaim.claimToken,
    expectedRevision: parentClaim.claimedRevision,
    expectedInboxSeq: parentClaim.claimedInboxSeq,
    ackThroughSeq: parentClaim.claimedInboxSeq,
  })
  assert.equal(yielded.work.status, 'waiting')

  const settled = db.settleWork({ workId: child.workId, outcome: 'done', force: true })
  assert.deepEqual(
    db.listWaits({ workId: parent.workId }).map(({ targetId, status }) => [targetId, status]),
    callIds.map(callId => [callId, 'resolved']),
  )
  assert.deepEqual(settled.wokenParents, [parent.workId])
  assert.deepEqual(settled.satisfiedParents, [parent.workId])
  const resultClaim = db.claimReady({ workId: parent.workId })
  assert.deepEqual(resultClaim.unreadMessages.map(({ callId }) => callId), callIds)
  assert.equal(db.claimReady({ workId: parent.workId }), undefined)
})

for (const source of ['direct result', 'child settlement', 'startup recovery']) {
  test(`a dead child's required wait does not block ${source}`, (t) => {
    const { db, path } = makeDb(t)
    const parent = db.ensureForegroundWork({ botId: 'botA' }).work
    db.receiveMessage({ workId: parent.workId, kind: 'request' })
    const claim = db.claimReady({ workId: parent.workId })
    const deadChild = db.createWork({ botId: 'botB', kind: 'task' }).work
    const stale = db.addWait({
      workId: parent.workId,
      kind: 'call',
      targetId: 'old-call',
      targetWorkId: deadChild.workId,
    }).wait
    db.yieldWork({
      workId: parent.workId,
      claimToken: claim.claimToken,
      expectedRevision: claim.claimedRevision,
      expectedInboxSeq: claim.claimedInboxSeq,
      ackThroughSeq: claim.claimedInboxSeq,
    })
    assert.equal(db.getWork(parent.workId).status, 'waiting')

    if (source === 'direct result') {
      const raw = new DatabaseSync(path, { enableForeignKeyConstraints: false })
      try {
        raw.prepare('DELETE FROM works WHERE work_id = ?').run(deadChild.workId)
      } finally {
        raw.close()
      }
      db.receiveMessage({ workId: parent.workId, kind: 'result', bodyPreview: 'new result', wake: true })
    } else {
      db.settleWork({ workId: deadChild.workId, outcome: 'failed', force: true })
      if (source === 'child settlement') {
        const nextChild = db.createWork({ botId: 'botB', kind: 'task' }).work
        db.createCall({
          parentWorkId: parent.workId,
          childWorkId: nextChild.workId,
          callerBotId: 'botA',
          calleeBotId: 'botB',
          initialMessage: { bodyPreview: 'new request' },
        })
        const nextClaim = db.claimReady({ workId: nextChild.workId })
        db.settleWork({
          workId: nextChild.workId,
          outcome: 'done',
          claimToken: nextClaim.claimToken,
          expectedRevision: nextClaim.claimedRevision,
          expectedInboxSeq: nextClaim.claimedInboxSeq,
          summary: 'new result',
        })
      } else {
        db.receiveMessage({ workId: parent.workId, kind: 'result', bodyPreview: 'new result', wake: false })
        assert.equal(db.getWork(parent.workId).status, 'waiting')
        db.sweepStarvedWaitingWorks()
      }
    }

    const resultClaim = db.claimReady({ workId: parent.workId })
    assert.deepEqual(resultClaim?.unreadMessages.map(({ bodyPreview }) => bodyPreview), ['new result'])
    assert.equal(db.listWaits({ workId: parent.workId, status: 'open' }).length, 0)
    assert.equal(db.listWaits({ workId: parent.workId, status: 'cancelled' })[0]?.waitId, stale.waitId)
  })
}

test('wait graph cycle detection (2-node and 3-node call cycles), ask_back while parent waits, and ask cycle escalation', (t) => {
  const { db } = makeDb(t)
  const wA = db.createWork({ botId: 'botA', kind: 'task', title: 'A' }).work
  const wB = db.createWork({ botId: 'botB', kind: 'task', title: 'B' }).work
  const wC = db.createWork({ botId: 'botC', kind: 'task', title: 'C' }).work

  db.createCall({ parentWorkId: wA.workId, childWorkId: wB.workId, callerBotId: 'botA', calleeBotId: 'botB' })
  db.createCall({ parentWorkId: wB.workId, childWorkId: wC.workId, callerBotId: 'botB', calleeBotId: 'botC' })

  assert.throws(
    () => db.createCall({ parentWorkId: wB.workId, childWorkId: wA.workId, callerBotId: 'botB', calleeBotId: 'botA' }),
    err => err instanceof CoordinationError
      && err.code === 'coordination/wait_cycle'
      && err.details.suggestedAction === 'ask'
      && err.details.cycle[0] === wB.workId
      && err.details.cycle.at(-1) === wB.workId,
  )

  assert.throws(
    () => db.createCall({ parentWorkId: wC.workId, childWorkId: wA.workId, callerBotId: 'botC', calleeBotId: 'botA' }),
    err => err instanceof CoordinationError
      && err.code === 'coordination/wait_cycle'
      && err.details.cycle.length === 4,
  )
  assert.equal(db.listCalls({ parentWorkId: wC.workId }).length, 0)

  db.receiveMessage({ workId: wA.workId, kind: 'request', bodyPreview: 'start A' })
  const claimA = db.claimReady({ workId: wA.workId })
  db.yieldWork({ workId: wA.workId, claimToken: claimA.claimToken, ackThroughSeq: claimA.claimedInboxSeq })
  assert.equal(db.getWork(wA.workId).status, 'waiting')

  const ask = db.askBack({
    askerWorkId: wB.workId,
    targetWorkId: wA.workId,
    bodyPreview: 'Do you want tax included?',
  })
  assert.equal(ask.wait.kind, 'ask')
  assert.equal(ask.readyEnqueued, true)
  assert.equal(db.getWork(wA.workId).status, 'queued')

  assert.throws(
    () => db.askBack({ askerWorkId: wA.workId, targetWorkId: wB.workId, bodyPreview: 'Ask you back?' }),
    err => err instanceof CoordinationError
      && err.code === 'coordination/ask_cycle'
      && err.details.suggestedAction === 'user_question',
  )

  const claimA2 = db.claimReady({ workId: wA.workId })
  db.receiveMessage({ workId: wB.workId, kind: 'request', bodyPreview: 'start B' })
  const claimB = db.claimReady({ workId: wB.workId })
  db.yieldWork({ workId: wB.workId, claimToken: claimB.claimToken, ackThroughSeq: claimB.claimedInboxSeq })
  assert.equal(db.getWork(wB.workId).status, 'waiting')

  const resolved = db.resolveWait({
    waitId: ask.wait.waitId,
    resolution: { answer: 'Yes, include tax' },
    inboxMessage: { kind: 'answer', bodyPreview: 'Yes, include tax', senderBotId: 'botA' },
  })
  assert.equal(resolved.resolved, true)
  assert.equal(resolved.remainingRequiredWaits, 1)
  assert.equal(resolved.workWoken, false)

  const yieldA2 = db.yieldWork({
    workId: wA.workId,
    claimToken: claimA2.claimToken,
    ackThroughSeq: claimA2.claimedInboxSeq,
  })
  assert.equal(yieldA2.yielded, true)
  assert.equal(yieldA2.work.status, 'waiting')
})

test('unified waits (approval, user_question, secret) and privacy boundary enforcement', (t) => {
  const { db } = makeDb(t)
  const w = db.createWork({ botId: 'botA', kind: 'task', title: 'deploy' }).work
  db.receiveMessage({ workId: w.workId, kind: 'request', bodyPreview: 'deploy app' })
  const claim = db.claimReady({ workId: w.workId })

  const appr = db.addWait({ workId: w.workId, kind: 'approval', targetId: 'appr-1' }).wait
  const uq = db.addWait({ workId: w.workId, kind: 'user_question', targetId: 'uq-1' }).wait
  const sec = db.addWait({ workId: w.workId, kind: 'secret', targetId: 'sec-1' }).wait
  db.yieldWork({ workId: w.workId, claimToken: claim.claimToken, ackThroughSeq: claim.claimedInboxSeq })
  assert.equal(db.getWork(w.workId).status, 'waiting')

  assert.equal(db.resolveWait({ waitId: appr.waitId }).workWoken, false)
  assert.equal(db.resolveWait({ waitId: uq.waitId }).workWoken, false)
  assert.equal(db.getWork(w.workId).status, 'waiting')

  const finalResolve = db.resolveWait({ waitId: sec.waitId })
  assert.equal(finalResolve.workWoken, true)
  assert.equal(db.getWork(w.workId).status, 'queued')
  assert.equal(db.peekReady({ botId: 'botA' }).length, 1)

  assert.equal(db.resolveWait({ waitId: sec.waitId }).alreadyClosed, true)

  assert.throws(
    () => db.createWork({ botId: 'botPriv', kind: 'room_work', roomId: 'room1', visibility: 'room', privacyScoped: true }),
    err => err instanceof CoordinationError && err.code === 'coordination/privacy_escalation',
  )
  const pubParent = db.createWork({ botId: 'botA', kind: 'room_work', roomId: 'room1', visibility: 'room' }).work
  const privChild = db.createWork({ botId: 'botPriv', kind: 'task', privacyScoped: true }).work
  assert.throws(
    () => db.createCall({
      parentWorkId: pubParent.workId,
      childWorkId: privChild.workId,
      callerBotId: 'botA',
      calleeBotId: 'botPriv',
      visibleScope: 'room',
      roomId: 'room1',
    }),
    err => err instanceof CoordinationError && err.code === 'coordination/privacy_escalation',
  )
  const explicitCall = db.createCall({
    parentWorkId: pubParent.workId,
    childWorkId: privChild.workId,
    callerBotId: 'botA',
    calleeBotId: 'botPriv',
    visibleScope: 'room',
    roomId: 'room1',
    explicitPublish: true,
  })
  assert.equal(explicitCall.created, true)
})

test('hard-signal no-progress detection: allows 1000 progressing steps, pauses only stagnant chain, and supports resume', (t) => {
  const { db } = makeDb(t)
  const chain1Root = db.createWork({ botId: 'botA', kind: 'task', title: 'chain1' }).work
  const chain1Child = db.createWork({
    botId: 'botB',
    kind: 'task',
    title: 'chain1-child',
    parentWorkId: chain1Root.workId,
  }).work
  const chain2Root = db.createWork({ botId: 'botC', kind: 'task', title: 'chain2-independent' }).work
  db.receiveMessage({ workId: chain1Root.workId, kind: 'request', bodyPreview: 'go 1' })
  db.receiveMessage({ workId: chain1Child.workId, kind: 'request', bodyPreview: 'go 1c' })
  db.receiveMessage({ workId: chain2Root.workId, kind: 'request', bodyPreview: 'go 2' })

  for (let step = 0; step < 1000; step += 1) {
    const check = db.recordProgressCheck({
      workId: chain1Root.workId,
      unresolvedKey: 'build-project',
      workspaceDigest: `sha-step-${step}`,
      outputDigest: `out-${step}`,
      threshold: 3,
    })
    assert.equal(check.progressed, true)
    assert.equal(check.paused, false)
  }
  assert.equal(db.getWork(chain1Root.workId).status, 'queued')

  const sigRev1 = computeProgressSignature({ revision: 1, workspaceDigest: 'same', outputDigest: 'same', errorSignature: 'E1' })
  const sigRev2 = computeProgressSignature({ revision: 2, workspaceDigest: 'same', outputDigest: 'same', errorSignature: 'E1' })
  assert.notEqual(sigRev1, sigRev2)

  const p1 = db.recordProgressCheck({
    workId: chain1Child.workId,
    unresolvedKey: 'test-failure:auth',
    workspaceDigest: 'ws-stuck',
    outputDigest: 'out-stuck',
    errorSignature: 'ERR_AUTH_401',
    threshold: 3,
  })
  assert.equal(p1.count, 1)
  assert.equal(p1.paused, false)

  const p2 = db.recordProgressCheck({
    workId: chain1Root.workId,
    unresolvedKey: 'test-failure:auth',
    workspaceDigest: 'ws-stuck',
    outputDigest: 'out-stuck',
    errorSignature: 'ERR_AUTH_401',
    threshold: 3,
  })
  assert.equal(p2.count, 2)
  assert.equal(p2.paused, false)

  const p3 = db.recordProgressCheck({
    workId: chain1Child.workId,
    unresolvedKey: 'test-failure:auth',
    workspaceDigest: 'ws-stuck',
    outputDigest: 'out-stuck',
    errorSignature: 'ERR_AUTH_401',
    threshold: 3,
  })
  assert.equal(p3.stagnant, true)
  assert.equal(p3.paused, true)
  assert.equal(db.getWork(chain1Root.workId).status, 'paused')
  assert.equal(db.getWork(chain1Child.workId).status, 'paused')
  assert.equal(db.getWork(chain1Root.workId).pauseReason, 'no_progress')
  assert.equal(db.getWork(chain2Root.workId).status, 'queued')
  assert.equal(db.peekReady({ botId: 'botC' }).length, 1)
  assert.equal(db.peekReady({ botId: 'botA' }).length, 0)

  const resumed = db.resumeWork(chain1Root.workId)
  assert.equal(resumed.resumed, true)
  assert.equal(db.getWork(chain1Root.workId).status, 'queued')
  assert.equal(db.getWork(chain1Child.workId).status, 'queued')
  assert.equal(db.getWork(chain1Root.workId).stagnationCount, 0)
  assert.equal(db.peekReady({ botId: 'botA' }).length, 1)
})

test('DSH D2 delivery attempt keys and crash reconciliation (not_found, interruptedTools, completed, yielded)', (t) => {
  const { db } = makeDb(t)
  const task1 = db.createWork({ botId: 'botA', kind: 'task', title: 't1', sessionId: 's-t1' }).work
  const task2 = db.createWork({ botId: 'botA', kind: 'task', title: 't2', sessionId: 's-t2' }).work
  const task3 = db.createWork({ botId: 'botA', kind: 'task', title: 't3', sessionId: 's-t3' }).work
  for (const w of [task1, task2, task3]) {
    db.receiveMessage({ workId: w.workId, kind: 'request', bodyPreview: 'go' })
  }

  // Task 1: crashed before DSH accepted -> not_found -> requeued to original task (never foreground).
  const c1 = db.claimReady({ workId: task1.workId })
  const d1 = db.beginDeliveryAttempt({ workId: task1.workId, claimToken: c1.claimToken, throughSeq: 1 })
  assert.match(d1.deliveryKey, /^coord:.*:a1$/)
  assert.equal(db.listInterruptedWorks().some(w => w.workId === task1.workId), true)
  const rec1 = db.reconcileDeliveryStatus({ workId: task1.workId, deliveryStatus: { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] } })
  assert.equal(rec1.action, 'requeue')
  assert.equal(rec1.work.status, 'queued')
  assert.equal(db.peekReady({ botId: 'botA' }).some(r => r.workId === task1.workId), true)

  // Task 2: crashed mid-tool -> aborted + consumed + interruptedTools -> needs_verification (not blindly re-run).
  const c2 = db.claimReady({ workId: task2.workId })
  db.beginDeliveryAttempt({ workId: task2.workId, claimToken: c2.claimToken, throughSeq: 1 })
  const rec2 = db.reconcileDeliveryStatus({
    workId: task2.workId,
    deliveryStatus: { status: 'aborted', consumed: true, turn: 4, toolCalls: 1, interruptedTools: ['bash'] },
  })
  assert.equal(rec2.action, 'needs_verification')
  assert.equal(rec2.work.status, 'needs_verification')
  assert.equal(rec2.work.pauseReason, 'interrupted_tools')
  assert.deepEqual(rec2.work.pauseDetail.interruptedTools, ['bash'])
  assert.equal(db.peekReady({ botId: 'botA' }).some(r => r.workId === task2.workId), false)

  // Task 3: completed before host ack -> autoSettle settles cleanly without duplicate turn.
  const c3 = db.claimReady({ workId: task3.workId })
  db.beginDeliveryAttempt({ workId: task3.workId, claimToken: c3.claimToken, throughSeq: 1 })
  const rec3 = db.reconcileDeliveryStatus({
    workId: task3.workId,
    deliveryStatus: { status: 'completed', consumed: true, turn: 2, assistantText: 'finished cleanly', toolCalls: 0, interruptedTools: [] },
    autoSettle: true,
  })
  assert.equal(rec3.action, 'settled')
  assert.equal(db.getWork(task3.workId).status, 'done')
  assert.equal(db.getWork(task3.workId).resultSummary, 'finished cleanly')

  // Paused work with aborted/!consumed must NOT be blindly requeued during restart reconciliation.
  const taskPaused = db.createWork({ botId: 'botA', kind: 'task', title: 'paused-t' }).work
  db.pauseWork(taskPaused.workId, { reason: 'user_paused' })
  const recPaused = db.reconcileDeliveryStatus({
    workId: taskPaused.workId,
    deliveryStatus: { status: 'aborted', consumed: false, toolCalls: 0, interruptedTools: [] },
  })
  assert.equal(recPaused.action, 'keep_paused')
  assert.equal(db.getWork(taskPaused.workId).status, 'paused')
  assert.equal(db.peekReady({ botId: 'botA' }).some(r => r.workId === taskPaused.workId), false)
})

test('works sharing the same workspaceDir claim concurrently without a folder-level write lock', (t) => {
  const { db } = makeDb(t)
  const repoDir = resolve('/repo')
  const wWrite1 = db.createWork({ botId: 'botA', kind: 'task', sessionId: 'sess-a', workspaceDir: repoDir, workspaceMode: 'write' }).work
  const wWrite2 = db.createWork({ botId: 'botB', kind: 'task', sessionId: 'sess-b', workspaceDir: repoDir, workspaceMode: 'write' }).work
  const wCli = db.createWork({ botId: 'botCli', kind: 'task', sessionId: 'sess-cli', executionKind: 'local_cli', workspaceDir: repoDir, workspaceMode: 'write' }).work
  const wRead = db.createWork({ botId: 'botC', kind: 'task', sessionId: 'sess-c', workspaceDir: repoDir, workspaceMode: 'read' }).work
  const wIso = db.createWork({ botId: 'botD', kind: 'task', sessionId: 'sess-d', workspaceDir: '/repo-wt', workspaceMode: 'isolated' }).work

  for (const w of [wWrite1, wWrite2, wCli, wRead, wIso]) {
    db.receiveMessage({ workId: w.workId, kind: 'request', bodyPreview: 'run' })
  }

  const claimed = []
  for (let i = 0; i < 5; i += 1) {
    const c = db.claimReady()
    assert.ok(c, `expected work #${i + 1} to claim concurrently`)
    claimed.push(c.work.workId)
  }
  assert.deepEqual(claimed, [wWrite1.workId, wWrite2.workId, wCli.workId, wRead.workId, wIso.workId])
  assert.equal(db.claimReady(), undefined)
})

test('excludeSessionIds serializes work on the same busy session while other sessions in the same folder run', (t) => {
  const { db } = makeDb(t)
  const repoDir = resolve('/repo')
  const busyFirst = db.createWork({ botId: 'botA', kind: 'task', sessionId: 'sess-a', workspaceDir: repoDir, workspaceMode: 'write' }).work
  const busySecond = db.createWork({ botId: 'botA', kind: 'task', sessionId: 'sess-a', workspaceDir: repoDir, workspaceMode: 'write' }).work
  const otherBot = db.createWork({ botId: 'botB', kind: 'task', sessionId: 'sess-b', workspaceDir: repoDir, workspaceMode: 'write' }).work
  for (const w of [busyFirst, busySecond, otherBot]) {
    db.receiveMessage({ workId: w.workId, kind: 'request', bodyPreview: 'run' })
  }

  const c1 = db.claimReady()
  assert.equal(c1.work.workId, busyFirst.workId)
  const c2 = db.claimReady({ excludeSessionIds: new Set(['sess-a']) })
  assert.equal(c2.work.workId, otherBot.workId, 'different session in the same folder runs immediately')
  assert.equal(db.claimReady({ excludeSessionIds: new Set(['sess-a']) }), undefined, 'same busy session waits')
  const c3 = db.claimReady()
  assert.equal(c3.work.workId, busySecond.workId, 'once session is free, queued work claims')
})

test('readonly mode safely reads WAL snapshot from active writer, blocks all mutations, and install(rt) upgrades on adopt', (t) => {
  const { db: writer, dir, path } = makeDb(t)
  const fg = writer.ensureForegroundWork({ botId: 'botA', sessionId: 's1' }).work
  writer.receiveMessage({ workId: fg.workId, kind: 'request', dedupKey: 'm1', bodyPreview: 'hello' })

  const reader = openCoordinationDb({ path, readonly: true })
  t.after(() => reader.close())
  assert.equal(reader.readonly, true)

  const snap = reader.getSnapshot({ botId: 'botA' })
  assert.equal(snap.works.length, 1)
  assert.equal(snap.ready.length, 1)
  assert.equal(reader.listInbox(fg.workId).length, 1)

  writer.receiveMessage({ workId: fg.workId, kind: 'revise', dedupKey: 'm2', bodyPreview: 'rev 2' })
  assert.equal(reader.getWork(fg.workId).revision, 2)
  assert.equal(reader.listInbox(fg.workId).length, 2)

  assert.throws(
    () => reader.receiveMessage({ workId: fg.workId, kind: 'note', bodyPreview: 'illegal' }),
    err => err instanceof CoordinationError && err.code === 'coordination/readonly',
  )
  assert.throws(
    () => reader.claimReady({ botId: 'botA' }),
    err => err instanceof CoordinationError && err.code === 'coordination/readonly',
  )
  assert.throws(
    () => reader.stopWork(fg.workId),
    err => err instanceof CoordinationError && err.code === 'coordination/readonly',
  )

  let roReason = 'locked by another host'
  const listeners = new Set()
  const disposes = []
  const rt = {
    home: dir,
    readOnly: () => roReason,
    onAdopted: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
    ctx: { effect: fn => disposes.push(fn()) },
    warn: (...args) => assert.fail(args.join(' ')),
  }
  install(rt)
  assert.equal(rt.coordDb.readonly, true)
  roReason = undefined
  for (const fn of listeners) fn()
  assert.equal(rt.coordDb.readonly, false)
  for (const fn of disposes) fn()
  assert.equal(rt.coordDb, null)
})

test('writeFence blocks every mutation path and rolls back a mid-transaction lease loss', (t) => {
  let leaseLost = false
  const leaseError = () => Object.assign(new Error('write lease lost'), { code: 'ELOCKLOST' })
  const writeFence = () => { if (leaseLost) throw leaseError() }
  const { db } = makeDb(t, { writeFence })
  const fg = db.ensureForegroundWork({ botId: 'botA', sessionId: 's-fence' }).work
  db.receiveMessage({ workId: fg.workId, kind: 'request', dedupKey: 'before-loss', bodyPreview: 'before loss' })

  assert.throws(
    () => db.transaction(() => {
      db.createWork({ workId: 'w-mid-loss', botId: 'botA', kind: 'task' })
      leaseLost = true
    }),
    err => err?.code === 'ELOCKLOST',
  )
  assert.equal(db.getWork('w-mid-loss'), undefined, 'mid-transaction lease loss must roll back before COMMIT')

  for (const write of [
    () => db.createWork({ workId: 'w-after-loss', botId: 'botA', kind: 'task' }),
    () => db.receiveMessage({ workId: fg.workId, kind: 'note', bodyPreview: 'after loss' }),
    () => db.noteForegroundTurn('botA', 's-fence', 1),
    () => db.replaceInboxDeliveryKey(fg.workId, 1, null, 'replacement-key'),
    () => db.transaction(() => db.updateWorkMeta(fg.workId, { afterLoss: true })),
  ]) {
    assert.throws(write, err => err?.code === 'ELOCKLOST')
  }

  assert.equal(db.getWork('w-after-loss'), undefined)
  assert.equal(db.listInbox(fg.workId).length, 1)
  assert.equal(db.listInbox(fg.workId)[0].dshIdempotencyKey, null)
  assert.equal(db.getWork(fg.workId).meta?.directTurn, undefined)
  assert.equal(db.getWork(fg.workId).meta?.afterLoss, undefined)
})

test('writeFence also gates schema initialization, while standalone memory and file databases stay writable without one', (t) => {
  const dir = tempDir('dsb-coord-fence-schema-')
  const fencedPath = join(dir, 'coordination.sqlite')
  const fenceError = Object.assign(new Error('lease lost before schema'), { code: 'ELOCKLOST' })
  assert.throws(
    () => openCoordinationDb({ path: fencedPath, writeFence: () => { throw fenceError } }),
    err => err === fenceError,
  )
  const raw = new DatabaseSync(fencedPath)
  t.after(() => raw.close())
  assert.equal(raw.prepare('PRAGMA user_version').get()?.user_version ?? 0, 0)

  const memory = openCoordinationDb({ path: ':memory:' })
  t.after(() => memory.close())
  const memoryFg = memory.ensureForegroundWork({ botId: 'memBot', sessionId: 'mem-s' }).work
  memory.receiveMessage({ workId: memoryFg.workId, kind: 'request', dedupKey: 'mem-1' })
  memory.noteForegroundTurn('memBot', 'mem-s', 2)
  assert.equal(memory.getForegroundWork('memBot').meta?.directTurn?.turn, 2)
  assert.equal(memory.replaceInboxDeliveryKey(memoryFg.workId, 1, null, 'mem-key'), true)
  assert.equal(memory.listInbox(memoryFg.workId)[0].dshIdempotencyKey, 'mem-key')

  const plain = makeDb(t)
  const plainFg = plain.db.ensureForegroundWork({ botId: 'fileBot', sessionId: 'file-s' }).work
  plain.db.receiveMessage({ workId: plainFg.workId, kind: 'request', dedupKey: 'file-1' })
  assert.equal(plain.db.getWork(plainFg.workId).workId, plainFg.workId)
})

test('writeFence prevents file creation and corrupt-database reset before any write', () => {
  const dir = tempDir('dsb-coord-fence-open-')
  const fenceError = Object.assign(new Error('write lease lost'), { code: 'ELOCKLOST' })

  const freshPath = join(dir, 'fresh', 'coordination.sqlite')
  assert.throws(
    () => openCoordinationDb({ path: freshPath, writeFence: () => { throw fenceError } }),
    err => err === fenceError,
  )
  assert.equal(existsSync(freshPath), false, 'a fenced-open failure must not create a zero-byte database')

  const corruptPath = join(dir, 'corrupt.sqlite')
  const corruptBytes = 'definitely not a valid sqlite database header!!!'
  writeFileSync(corruptPath, corruptBytes)
  let fenceCalls = 0
  assert.throws(
    () => openCoordinationDb({
      path: corruptPath,
      writeFence: () => {
        fenceCalls += 1
        if (fenceCalls === 4) throw fenceError
      },
    }),
    err => err === fenceError,
  )
  assert.equal(fenceCalls, 4)
  assert.equal(readFileSync(corruptPath, 'utf8'), corruptBytes, 'a lock-lost host must not reset another writer\'s database')
  assert.equal(readdirSync(dir).filter(name => name.startsWith('corrupt.sqlite.corrupt-')).length, 0)
})

test('transaction lease-loss rollback unwinds outer and nested depth', (t) => {
  let leaseLost = false
  const leaseError = () => Object.assign(new Error('write lease lost'), { code: 'ELOCKLOST' })
  const writeFence = () => { if (leaseLost) throw leaseError() }
  const { db } = makeDb(t, { writeFence })

  assert.throws(
    () => db.transaction(() => {
      db.createWork({ workId: 'w-outer-loss', botId: 'botA', kind: 'task' })
      db.transaction(() => {
        db.createWork({ workId: 'w-inner-loss', botId: 'botA', kind: 'task' })
        leaseLost = true
        db.createWork({ workId: 'w-inner-after-loss', botId: 'botA', kind: 'task' })
      })
    }),
    err => err?.code === 'ELOCKLOST',
  )
  assert.equal(db.getWork('w-outer-loss'), undefined)
  assert.equal(db.getWork('w-inner-loss'), undefined)
  assert.equal(db.getWork('w-inner-after-loss'), undefined)

  leaseLost = false
  db.transaction(() => {
    db.createWork({ workId: 'w-outer-after', botId: 'botA', kind: 'task' })
    db.transaction(() => db.createWork({ workId: 'w-inner-after', botId: 'botA', kind: 'task' }))
  })
  assert.equal(db.getWork('w-outer-after')?.workId, 'w-outer-after')
  assert.equal(db.getWork('w-inner-after')?.workId, 'w-inner-after')
})

test('rt.coordDb nested transaction re-read after lock loss keeps the original lease error', async (t) => {
  const dir = tempDir('dsb-coord-store-tx-loss-')
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ version: 1, revision: 1, bots: {}, rooms: {}, prefs: {} }))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home: dir })
  t.after(async () => { await ctx.dispose() })
  await rt.load()

  assert.throws(
    () => rt.coordDb.transaction(() => {
      rt.coordDb.createWork({ workId: 'w-before-lock-loss', botId: 'botA', kind: 'task' })
      rt.coordDb.transaction(() => {
        writeFileSync(join(dir, 'state.lock'), JSON.stringify({ pid: process.ppid, token: 'other-owner', since: Date.now() }))
        rt.coordDb.createWork({ workId: 'w-after-lock-loss', botId: 'botA', kind: 'task' })
      })
    }),
    err => err?.code !== 'ERR_INVALID_STATE'
      && (err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only' || err?.code === 'coordination/readonly'),
  )

  rmSync(join(dir, 'state.lock'))
  await rt.refresh()
  const reopened = rt.coordDb
  assert.equal(reopened.readonly, false)
  assert.equal(reopened.getWork('w-before-lock-loss'), undefined, 'the closed transaction must not commit partial writes')
  assert.equal(reopened.getWork('w-after-lock-loss'), undefined)
})

test('cached coordination lease stays dead when save reclaims the lock', async (t) => {
  const dir = tempDir('dsb-coord-save-reclaim-')
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ version: 1, revision: 1, bots: {}, rooms: {}, prefs: {} }))
  const ctx = fakeContext()
  const rt = {
    ctx,
    home: dir,
    statePath: join(dir, 'state.json'),
    autoRoomName: () => 'Room',
    retitleRoom: async () => {},
    warn: () => {},
  }
  installStore(rt)
  install(rt)
  t.after(async () => { await ctx.dispose() })
  await rt.load()

  const cached = rt.coordDb
  writeFileSync(join(dir, 'state.lock'), JSON.stringify({ pid: process.ppid, token: 'other-owner', since: Date.now() }))
  assert.equal(cached.isClosed(), false)
  assert.throws(
    () => cached.createWork({ workId: 'w-while-lock-lost', botId: 'botA', kind: 'task' }),
    err => err?.code === 'ELOCKLOST',
  )

  rmSync(join(dir, 'state.lock'))
  rt.state.prefs.marker = 'reclaimed'
  await rt.save({ required: true })
  assert.equal(cached.isClosed(), false, 'the lease failure itself must not close the cached handle')
  assert.throws(
    () => cached.createWork({ workId: 'w-after-lock-reclaimed', botId: 'botA', kind: 'task' }),
    err => err?.code === 'ELOCKLOST',
  )

  const reopened = rt.coordDb
  assert.notEqual(reopened, cached)
  assert.equal(reopened.readonly, false)
  assert.equal(reopened.getWork('w-while-lock-lost'), undefined)
  assert.equal(reopened.getWork('w-after-lock-reclaimed'), undefined)
})

test('install binds writes to the store write lease across lock takeover, reclaim, and cached handles', async (t) => {
  const dir = tempDir('dsb-coord-store-fence-')
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ version: 1, revision: 1, bots: {}, rooms: {}, prefs: {} }))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home: dir })
  t.after(async () => { await ctx.dispose() })
  await rt.load()

  const cached = rt.coordDb
  assert.equal(cached.readonly, false)
  const fg = cached.ensureForegroundWork({ botId: 'botA', sessionId: 's-real-lease' }).work
  cached.receiveMessage({ workId: fg.workId, kind: 'request', dedupKey: 'real-before-loss' })

  writeFileSync(join(dir, 'state.lock'), JSON.stringify({ pid: process.ppid, token: 'other-owner', since: Date.now() }))
  for (const write of [
    () => cached.createWork({ workId: 'w-real-after-loss', botId: 'botA', kind: 'task' }),
    () => cached.noteForegroundTurn('botA', 's-real-lease', 4),
    () => cached.replaceInboxDeliveryKey(fg.workId, 1, null, 'real-replacement-key'),
  ]) {
    assert.throws(write, err => err?.code === 'ELOCKLOST')
  }
  assert.equal(rt.coordDb.readonly, true, 'the lazy handle downgrades once the store lease is gone')

  rmSync(join(dir, 'state.lock'))
  await rt.refresh()
  const reopened = rt.coordDb
  assert.equal(reopened.readonly, false, 'a fresh writable handle is opened after the lock is reclaimed')
  assert.notEqual(reopened, cached)
  assert.equal(reopened.getWork('w-real-after-loss'), undefined)
  assert.equal(reopened.listInbox(fg.workId).length, 1)
  assert.equal(reopened.listInbox(fg.workId)[0].dshIdempotencyKey, null)
  assert.equal(reopened.getWork(fg.workId).meta?.directTurn, undefined)
})

test('corrupt recovery enforces exclusive recover.lock, writeFence, recovery-lock ownership, (dev, ino), and fails closed on ino === 0n', () => {
  // Helper: seed a valid SQLite file directly (simulating an external/bypassing writer) without touching recover.lock.
  const writeExternalHealthyDb = (targetPath, marker) => {
    const raw = new DatabaseSync(targetPath)
    raw.exec(`CREATE TABLE marker (val TEXT); INSERT INTO marker VALUES ('${marker}');`)
    raw.close()
  }
  const readExternalMarker = (targetPath) => {
    const raw = new DatabaseSync(targetPath, { readOnly: true })
    try {
      return raw.prepare('SELECT val FROM marker').get()?.val
    } finally {
      raw.close()
    }
  }

  // 1. Mutual exclusion: while Host A is inside corrupt recovery, a concurrent writable openCoordinationDb
  //    is blocked by `${dbPath}.recover.lock` and cannot recreate or race with `coordination.sqlite`.
  {
    const dir = tempDir('dsb-coord-corrupt-mutex-')
    const dbPath = join(dir, 'coordination.sqlite')
    writeFileSync(dbPath, 'corrupt header during mutual exclusion test!!!')
    let fenceCalls = 0
    let concurrentBlocked = false
    const recovered = openCoordinationDb({
      path: dbPath,
      writeFence: () => {
        fenceCalls += 1
        if (fenceCalls === 6) {
          assert.equal(existsSync(`${dbPath}.recover.lock`), true, 'recover.lock must be held during corrupt cleanup')
          assert.throws(
            () => openCoordinationDb({ path: dbPath }),
            err => err instanceof CoordinationError && err.code === 'coordination/recovery_in_progress',
          )
          concurrentBlocked = true
        }
      },
    })
    recovered.close()
    assert.equal(concurrentBlocked, true)
    assert.equal(existsSync(`${dbPath}.recover.lock`), false, 'recover.lock must be released after openCoordinationDb completes')
  }

  // 2. Live foreign recover.lock blocks writable open; stale dead-PID recover.lock is reclaimed cleanly.
  {
    const dir = tempDir('dsb-coord-recover-lock-foreign-')
    const dbPath = join(dir, 'coordination.sqlite')
    const lockPath = `${dbPath}.recover.lock`
    writeFileSync(dbPath, 'corrupt header behind foreign lock!!!')
    writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-holder', since: Date.now() }))
    assert.throws(
      () => openCoordinationDb({ path: dbPath }),
      err => err instanceof CoordinationError && err.code === 'coordination/recovery_in_progress',
    )
    assert.equal(readFileSync(dbPath, 'utf8'), 'corrupt header behind foreign lock!!!', 'foreign recover.lock must prevent modifying dbPath')

    // Replace with a dead-PID stale lock -> openCoordinationDb reclaims it and recovers cleanly.
    writeFileSync(lockPath, JSON.stringify({ pid: 99999999, host: hostname(), token: 'dead-holder', since: Date.now() - 120_000 }))
    const db = openCoordinationDb({ path: dbPath })
    db.close()
    assert.equal(existsSync(lockPath), false, 'reclaimed recover.lock must be removed on close of openAndInit')
  }

  // 3. Defense-in-depth: write-lease lost immediately before unlinkSync preserves an externally recreated DB.
  {
    const dirLease = tempDir('dsb-coord-corrupt-lease-mid-')
    const leaseDbPath = join(dirLease, 'coordination.sqlite')
    writeFileSync(leaseDbPath, 'corrupt header before takeover!!!')
    const fenceError = Object.assign(new Error('write lease lost before unlink'), { code: 'ELOCKLOST' })
    let leaseFenceCalls = 0
    let recreatedByTakeover = false
    assert.throws(
      () => openCoordinationDb({
        path: leaseDbPath,
        writeFence: () => {
          leaseFenceCalls += 1
          // Calls 1..5 cover open entry, openAndInit, PRAGMAs, pre-close snapshot, and post-close backup start.
          // Call 6 runs right before unlinking the original corrupt file.
          if (leaseFenceCalls === 6) {
            rmSync(leaseDbPath)
            writeExternalHealthyDb(leaseDbPath, 'healthy-takeover')
            recreatedByTakeover = true
            throw fenceError
          }
        },
      }),
      err => err === fenceError,
    )
    assert.equal(recreatedByTakeover, true)
    assert.equal(readExternalMarker(leaseDbPath), 'healthy-takeover', 'healthy DB recreated by takeover must survive lost-lease unlink guard')
    assert.equal(existsSync(`${leaseDbPath}.recover.lock`), false)
  }

  // 4. Defense-in-depth: file identity (dev, ino) changed mid-backup even when writeFence does not throw.
  {
    const dirInode = tempDir('dsb-coord-corrupt-inode-mid-')
    const inodeDbPath = join(dirInode, 'coordination.sqlite')
    writeFileSync(inodeDbPath, 'corrupt header before inode replacement!!!')
    let inodeFenceCalls = 0
    let replacedInode = false
    assert.throws(
      () => openCoordinationDb({
        path: inodeDbPath,
        writeFence: () => {
          inodeFenceCalls += 1
          if (inodeFenceCalls === 6) {
            // Create the replacement DB BEFORE removing the old file so filesystems
            // like Linux ext4 cannot immediately recycle the freed inode number.
            const replacementPath = `${inodeDbPath}.replacement`
            writeExternalHealthyDb(replacementPath, 'healthy-new-inode')
            renameSync(replacementPath, inodeDbPath)
            replacedInode = true
          }
        },
      }),
      err => err?.code === 'coordination/corrupt_reset_failed' && err?.details?.reason === 'identity_changed',
    )
    assert.equal(replacedInode, true)
    assert.equal(readExternalMarker(inodeDbPath), 'healthy-new-inode', 'healthy DB with new inode must not be unlinked')
  }

  // 5. Defense-in-depth: recovery lock replaced before unlink fails closed with recovery_lock_lost.
  {
    const dirLockLost = tempDir('dsb-coord-recover-lock-lost-')
    const dbPath = join(dirLockLost, 'coordination.sqlite')
    const lockPath = `${dbPath}.recover.lock`
    writeFileSync(dbPath, 'corrupt header with lost recover lock!!!')
    let calls = 0
    assert.throws(
      () => openCoordinationDb({
        path: dbPath,
        writeFence: () => {
          calls += 1
          if (calls === 6) {
            writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-lock', since: Date.now() }))
          }
        },
      }),
      err => err?.code === 'coordination/corrupt_reset_failed' && err?.details?.reason === 'recovery_lock_lost',
    )
    assert.equal(readFileSync(dbPath, 'utf8'), 'corrupt header with lost recover lock!!!', 'losing recover.lock must abort before unlink')
    rmSync(lockPath, { force: true })
  }

  // 6. Fail closed when filesystem reports ino === 0n (e.g. Windows/FAT/virtual FS where a same-size/same-mtime
  //    replacement file is indistinguishable by lstat): refuse to unlink and leave file intact!
  {
    const dirZeroIno = tempDir('dsb-coord-corrupt-zero-ino-')
    const dbPath = join(dirZeroIno, 'coordination.sqlite')
    const originalPayload = 'corrupt-payload-exact-32-bytes!!'
    writeFileSync(dbPath, originalPayload)
    const zeroInoLstat = (filePath, options) => {
      const real = lstatSync(filePath, options)
      return {
        dev: real.dev,
        ino: 0n,
        size: real.size,
        mtimeNs: real.mtimeNs,
        isFile: () => real.isFile(),
        isSymbolicLink: () => real.isSymbolicLink(),
      }
    }
    assert.throws(
      () => openCoordinationDb({ path: dbPath, lstat: zeroInoLstat }),
      err => err instanceof CoordinationError
        && err.code === 'coordination/corrupt_reset_failed'
        && err.details?.reason === 'unverifiable_identity',
    )
    assert.equal(readFileSync(dbPath, 'utf8'), originalPayload, 'file must not be unlinked when inode is 0n')
    assert.equal(readdirSync(dirZeroIno).some(name => name.startsWith('coordination.sqlite.corrupt-')), true, 'backup must still be preserved')
    assert.equal(existsSync(`${dbPath}.recover.lock`), false)
  }
})

test('real 2-process concurrent corrupt recovery behind stale recover.lock preserves single recovery and healthy DB', async () => {
  const dir = tempDir('dsb-coord-2proc-recover-')
  const dbPath = join(dir, 'coordination.sqlite')
  const lockPath = `${dbPath}.recover.lock`
  const coordModule = new URL('../src/host/coordination-db.js', import.meta.url).href

  writeFileSync(dbPath, 'not a valid sqlite file — corrupt payload for 2-proc race!!!')
  writeFileSync(lockPath, JSON.stringify({
    pid: 99999999,
    host: hostname(),
    token: 'dead-rec',
    since: Date.now() - 120_000,
  }))
  const old = new Date(Date.now() - 120_000)
  utimesSync(lockPath, old, old)

  const goAt = Date.now() + 150
  const runWorker = workerId => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { openCoordinationDb } from ${JSON.stringify(coordModule)}
      const goAt = ${goAt}
      while (Date.now() < goAt) {}
      let warnings = 0
      try {
        const db = openCoordinationDb({
          path: ${JSON.stringify(dbPath)},
          onWarn: () => { warnings += 1 },
        })
        db.createWork({ workId: ${JSON.stringify(`work-from-${workerId}`)}, botId: 'botA', kind: 'task' })
        db.close()
        process.stdout.write(JSON.stringify({ ok: true, workerId: ${JSON.stringify(workerId)}, warnings }))
      } catch (error) {
        process.stdout.write(JSON.stringify({ ok: false, workerId: ${JSON.stringify(workerId)}, code: error?.code ?? null, message: error?.message ?? String(error) }))
      }
    `], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('error', reject)
    child.once('exit', (code) => {
      if (code !== 0) reject(new Error(`worker ${workerId} exited ${code}: ${stderr}`))
      else resolve(JSON.parse(stdout))
    })
  })

  const results = await Promise.all([runWorker('A'), runWorker('B')])
  const succeeded = results.filter(r => r.ok)
  const failed = results.filter(r => !r.ok)
  assert.ok(succeeded.length >= 1, `at least one process must succeed: ${JSON.stringify(results)}`)
  for (const f of failed) {
    assert.equal(f.code, 'coordination/recovery_in_progress', `contending loser must fail cleanly with recovery_in_progress, got ${JSON.stringify(f)}`)
  }
  const recoverWarnings = succeeded.reduce((sum, r) => sum + r.warnings, 0)
  assert.equal(recoverWarnings, 1, `exactly one process may execute corrupt reset (warnings=${recoverWarnings}, results=${JSON.stringify(results)})`)

  const files = readdirSync(dir)
  const corruptBackups = files.filter(name => name.startsWith('coordination.sqlite.corrupt-'))
  assert.equal(corruptBackups.length, 1, `expected exactly 1 corrupt backup file, got ${JSON.stringify(corruptBackups)}`)
  assert.equal(existsSync(lockPath), false, 'recover.lock must be cleaned up')
  assert.deepEqual(files.filter(name => name.includes('.reclaim')), [], 'no leftover reclaim guard files')

  const verify = new DatabaseSync(dbPath, { readOnly: true })
  try {
    assert.equal(verify.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    const works = verify.prepare('SELECT work_id FROM works').all().map(r => r.work_id).sort()
    assert.deepEqual(works, succeeded.map(r => `work-from-${r.workerId}`).sort())
  } finally {
    verify.close()
  }
})

test('transaction guards COMMIT and RELEASE SAVEPOINT cleanly when callback closes handle and returns normally', async (t) => {
  // 1. Standalone handle closed inside outer transaction callback -> coordination/closed (not ERR_INVALID_STATE).
  const dir1 = tempDir('dsb-coord-tx-close-outer-')
  const db1 = openCoordinationDb({ home: dir1 })
  assert.throws(
    () => db1.transaction(() => {
      db1.createWork({ workId: 'w-outer-closed', botId: 'botA', kind: 'task' })
      db1.close()
      return 'normal-return'
    }),
    err => err?.code === 'coordination/closed' && err?.code !== 'ERR_INVALID_STATE',
  )
  const check1 = openCoordinationDb({ home: dir1, readonly: true })
  assert.equal(check1.getWork('w-outer-closed'), undefined)
  check1.close()

  // 2. Standalone handle closed inside nested savepoint callback -> coordination/closed (not ERR_INVALID_STATE).
  const dir2 = tempDir('dsb-coord-tx-close-nested-')
  const db2 = openCoordinationDb({ home: dir2 })
  assert.throws(
    () => db2.transaction(() => {
      db2.createWork({ workId: 'w-nested-outer', botId: 'botA', kind: 'task' })
      db2.transaction(() => {
        db2.createWork({ workId: 'w-nested-inner', botId: 'botA', kind: 'task' })
        db2.close()
        return 'normal-nested-return'
      })
    }),
    err => err?.code === 'coordination/closed' && err?.code !== 'ERR_INVALID_STATE',
  )
  const check2 = openCoordinationDb({ home: dir2, readonly: true })
  assert.equal(check2.getWork('w-nested-outer'), undefined)
  assert.equal(check2.getWork('w-nested-inner'), undefined)
  check2.close()

  // 3. Lock lost + inner rt.coordDb read closes handle during nested transaction, callback returns normally -> ELOCKLOST.
  const dir3 = tempDir('dsb-coord-tx-close-lockloss-')
  writeFileSync(join(dir3, 'state.json'), JSON.stringify({ version: 1, revision: 1, bots: {}, rooms: {}, prefs: {} }))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home: dir3 })
  t.after(async () => { await ctx.dispose() })
  await rt.load()

  assert.throws(
    () => rt.coordDb.transaction(() => {
      rt.coordDb.createWork({ workId: 'w-lockloss-outer', botId: 'botA', kind: 'task' })
      rt.coordDb.transaction(() => {
        writeFileSync(join(dir3, 'state.lock'), JSON.stringify({ pid: process.ppid, token: 'other-owner', since: Date.now() }))
        // Reading rt.coordDb downgrades and closes the active writable handle, then callback returns normally.
        assert.equal(rt.coordDb.readonly, true)
        return 'returned-after-close'
      })
    }),
    err => err?.code === 'ELOCKLOST' && err?.code !== 'ERR_INVALID_STATE',
  )
  rmSync(join(dir3, 'state.lock'))
  await rt.refresh()
  assert.equal(rt.coordDb.getWork('w-lockloss-outer'), undefined)
})

test('crash/restart persistence and idempotent replay across reopened database handles', (t) => {
  const dir = tempDir('dsb-coord-crash-')

  const db1 = openCoordinationDb({ home: dir })
  const parent = db1.createWork({ workId: 'w-parent', botId: 'botA', kind: 'task' }).work
  const child = db1.createWork({ workId: 'w-child', botId: 'botB', kind: 'task' }).work
  db1.receiveMessage({ workId: parent.workId, kind: 'request', dedupKey: 'req-p' })
  const pClaim = db1.claimReady({ workId: parent.workId })
  const call = db1.createCall({
    callId: 'c-1',
    parentWorkId: parent.workId,
    childWorkId: child.workId,
    callerBotId: 'botA',
    calleeBotId: 'botB',
    initialMessage: { dedupKey: 'req-c1', bodyPreview: 'work' },
  }).call
  db1.yieldWork({ workId: parent.workId, claimToken: pClaim.claimToken, ackThroughSeq: pClaim.claimedInboxSeq })
  db1.settleWork({ workId: child.workId, outcome: 'done', force: true, summary: 'result-once' })
  db1.close()

  const db2 = openCoordinationDb({ home: dir })
  t.after(() => db2.close())
  assert.equal(db2.getWork(parent.workId).status, 'queued')
  assert.equal(db2.getCall(call.callId).status, 'done')
  assert.equal(db2.peekReady({ botId: 'botA' }).length, 1)

  const replaySettle = db2.settleWork({ workId: child.workId, outcome: 'done', force: true, summary: 'result-once' })
  assert.equal(replaySettle.alreadyTerminal, true)
  assert.equal(db2.listInbox(parent.workId).filter(m => m.kind === 'result').length, 1)
  assert.equal(db2.peekReady({ botId: 'botA' }).length, 1)
})

test('idempotent migration from legacy state.json, inflight.json, and api-runs.json', (t) => {
  const { db } = makeDb(t)
  const legacyState = {
    version: 1,
    bots: {
      botA: {
        id: 'botA',
        name: 'Alice',
        sessionId: 'sess-a',
        workDir: '/ws/a',
        tasks: [
          { id: 'k_run', title: 'Build', status: 'running', sessionId: 'sess-task-1', origin: 'task' },
          { id: 'k_appr', title: 'Deploy', status: 'waiting_approval', sessionId: 'sess-task-2' },
          { id: 'k_done', title: 'Old', status: 'completed', sessionId: 'sess-task-old' },
        ],
      },
      botB: {
        id: 'botB',
        name: 'Bob',
        sessionId: 'sess-b',
        privacy: true,
        tasks: [],
      },
    },
    works: {
      w_open: { ref: 'W1', state: 'open', from: 'botA', to: 'botB', goal: 'Audit privacy', toSession: 'sess-b' },
      w_ask: { ref: 'W2', state: 'need_input', from: 'botA', to: 'botB', question: 'Which env?' },
      w_paused: { ref: 'W3', state: 'paused', from: 'botA', to: 'botB', paused: { reason: 'rework_limit' } },
    },
    roomBatches: {
      'room1:b1': { key: 'room1:b1', roomId: 'room1', botId: 'botA', pending: ['botB'], done: [], results: [] },
    },
    roomReports: {
      rep1: { id: 'rep1', roomId: 'room1', botId: 'botA', status: 'tracking', fromSeq: 5, imOrigin: { connId: 'tg1', chatKey: 'c1' } },
    },
    questions: {
      'sess-a': { text: 'Confirm region?' },
    },
    secretRequests: {
      botA: [{ id: 'sec_openai', name: 'OPENAI_KEY', status: 'pending', sessionId: 'sess-a' }],
    },
  }
  const legacyInflight = {
    turns: {
      'sess-task-1': { botId: 'botA', turn: 3, since: 1000 },
      'sess-task-2': { botId: 'botA', turn: 1, since: 1001, approval: { tool: 'bash', reason: 'rm' } },
    },
    queued: {
      'sess-a': [
        { at: 1002, args: { exchangeId: 'ex-1', toId: 'botA', fromId: 'botB', role: 'request', text: 'please review' } },
        { at: 1003, args: { exchangeId: 'ex-note', toId: 'botA', fromId: 'botB', role: 'note', wake: false, text: 'fyi' } },
      ],
      // Stale queued delivery for an already-settled task MUST NOT leak into fg:botA.
      'sess-task-old': [
        { at: 1004, args: { exchangeId: 'ex-stale-task', toId: 'botA', role: 'task', text: 'ghost task prompt' } },
      ],
    },
    silent: {
      'sess-b': [
        { message: { id: 'sil-1', source: { exchangeId: 'ex-sil-1', fromId: 'botA', toId: 'botB' } } },
      ],
    },
  }
  const legacyApiRuns = {
    version: 1,
    runs: [
      { runId: 'run_legacy_1', target: { kind: 'bot', id: 'botA', name: 'Alice' }, mode: 'task', status: 'completed' },
    ],
  }

  const first = db.importLegacyState({ state: legacyState, inflight: legacyInflight, apiRuns: legacyApiRuns })
  assert.ok(first.imported.works >= 8)
  assert.ok(first.imported.calls >= 4)
  assert.ok(first.imported.waits >= 6)
  assert.equal(first.imported.inbox, 3)

  assert.equal(db.getForegroundWork('botA').sessionId, 'sess-a')
  // Interrupted inflight turn is marked `running` with activeTurn (zero synthetic inbox request) for D2 reconciliation.
  const kRun = db.getWork('task:k_run')
  assert.equal(kRun.status, 'running')
  assert.equal(kRun.activeTurn, 3)
  assert.equal(db.listInbox('task:k_run').length, 0)
  assert.equal(db.getWork('task:k_done'), undefined)
  // Settled task's stale queued message never leaked into foreground inbox.
  const fgAInbox = db.listInbox('fg:botA')
  assert.equal(fgAInbox.length, 2)
  assert.equal(fgAInbox[0].dshIdempotencyKey, 'ex-1')
  assert.equal(fgAInbox.some(m => m.bodyPreview === 'ghost task prompt'), false)
  assert.equal(db.getWork('handoff:w_paused').status, 'paused')
  assert.equal(db.getWorkByApiRunId('run_legacy_1').status, 'done')
  assert.deepEqual(db.getWork('room-report:rep1').imOrigin, { connId: 'tg1', chatKey: 'c1' })

  const botBInbox = db.listInbox('fg:botB')
  assert.equal(botBInbox.length, 1)
  assert.equal(botBInbox[0].kind, 'note')
  assert.equal(db.getForegroundWork('botB').status, 'idle')

  assert.equal(db.getCall('call_batch:room1:b1:botB').visibleScope, 'private')

  const snapBefore = db.getSnapshot()
  const second = db.importLegacyState({ state: legacyState, inflight: legacyInflight, apiRuns: legacyApiRuns })
  assert.equal(second.imported.works, 0)
  assert.equal(second.imported.calls, 0)
  assert.equal(second.imported.inbox, 0)
  assert.equal(second.imported.waits, 0)
  assert.equal(second.imported.ready, 0)
  const snapAfter = db.getSnapshot()
  assert.equal(snapAfter.works.length, snapBefore.works.length)
  assert.equal(snapAfter.calls.length, snapBefore.calls.length)
  assert.equal(snapAfter.waits.length, snapBefore.waits.length)
  assert.equal(snapAfter.ready.length, snapBefore.ready.length)
})

test('verifier regressions: foreground chain isolation, reconcileDeliveryStatus edge cases, ask unblock on terminal target, chain revision stagnation, busy-session scan vs foreground, and readonly schema check', (t) => {
  const { db, path } = makeDb(t)

  // 1. P0 #1: Tasks spawned from foreground own independent causal chains; pausing task1 never pauses foreground or task2.
  const fg = db.ensureForegroundWork({ botId: 'botA', sessionId: 'fg-s', workspaceDir: '/ws' }).work
  const task1 = db.createWork({ botId: 'botA', kind: 'task', parentWorkId: fg.workId, workspaceDir: '/ws', workspaceMode: 'write' }).work
  const task1Sub = db.createWork({ botId: 'botB', kind: 'task', parentWorkId: task1.workId }).work
  const task2 = db.createWork({ botId: 'botA', kind: 'task', parentWorkId: fg.workId, workspaceDir: '/ws', workspaceMode: 'read' }).work
  assert.equal(task1.rootWorkId, task1.workId)
  assert.equal(task1Sub.rootWorkId, task1.workId)
  assert.equal(task2.rootWorkId, task2.workId)

  db.receiveMessage({ workId: fg.workId, kind: 'request', bodyPreview: 'quick question' })
  db.receiveMessage({ workId: task1.workId, kind: 'request', bodyPreview: 'long task 1' })
  db.receiveMessage({ workId: task2.workId, kind: 'request', bodyPreview: 'task 2' })

  // 6. P1 #6: Parent (revision=2) and child (revision=1) alternating identical hard signals still trigger stagnation.
  db.receiveMessage({ workId: task1.workId, kind: 'revise', bodyPreview: 'rev 2 on parent' })
  assert.equal(db.getWork(task1.workId).revision, 2)
  assert.equal(db.getWork(task1Sub.workId).revision, 1)
  db.recordProgressCheck({ workId: task1.workId, unresolvedKey: 'stuck-item', workspaceDigest: 'd1', outputDigest: 'o1', threshold: 3 })
  db.recordProgressCheck({ workId: task1Sub.workId, unresolvedKey: 'stuck-item', workspaceDigest: 'd1', outputDigest: 'o1', threshold: 3 })
  const stag3 = db.recordProgressCheck({ workId: task1.workId, unresolvedKey: 'stuck-item', workspaceDigest: 'd1', outputDigest: 'o1', threshold: 3 })
  assert.equal(stag3.paused, true)
  assert.equal(db.getWork(task1.workId).status, 'paused')
  assert.equal(db.getWork(task1Sub.workId).status, 'paused')
  // Foreground and sibling task2 MUST remain unaffected!
  assert.equal(db.getWork(fg.workId).status, 'queued')
  assert.equal(db.getWork(task2.workId).status, 'queued')

  // 4. P0 #4: Running background write task does NOT block foreground chat on same workspaceDir.
  const bgWrite = db.createWork({ botId: 'botA', kind: 'task', workspaceDir: '/ws', workspaceMode: 'write' }).work
  db.receiveMessage({ workId: bgWrite.workId, kind: 'request', bodyPreview: 'bg write' })
  const bgWriteClaim = db.claimReady({ workId: bgWrite.workId })
  assert.equal(bgWriteClaim.work.workId, bgWrite.workId)
  const fgClaim = db.claimReady({ botId: 'botA' })
  assert.equal(fgClaim.work.workId, fg.workId)

  // 2. P0 #2: reconcileDeliveryStatus on failed foreground releases claim (never sticks in running).
  db.beginDeliveryAttempt({ workId: fg.workId, claimToken: fgClaim.claimToken, throughSeq: 1 })
  const recFailedFg = db.reconcileDeliveryStatus({
    workId: fg.workId,
    deliveryStatus: { status: 'failed', consumed: true, error: { code: 'llm/500', message: 'boom' }, toolCalls: 0, interruptedTools: [] },
    autoSettle: true,
  })
  assert.equal(recFailedFg.action, 'failed')
  assert.equal(db.getWork(fg.workId).status, 'idle')
  assert.equal(db.getWork(fg.workId).claimToken, null)

  // P0 #2b: completed foreground with newly arrived unread waking message requeues instead of dropping wake.
  db.receiveMessage({ workId: fg.workId, kind: 'request', bodyPreview: 'msg 2' })
  const fgClaim2 = db.claimReady({ workId: fg.workId })
  db.beginDeliveryAttempt({ workId: fg.workId, claimToken: fgClaim2.claimToken, throughSeq: fgClaim2.claimedInboxSeq })
  db.receiveMessage({ workId: fg.workId, kind: 'request', bodyPreview: 'msg 3 arrived mid-turn' })
  const recCompletedFg = db.reconcileDeliveryStatus({
    workId: fg.workId,
    deliveryStatus: { status: 'completed', consumed: true, assistantText: 'reply 2', toolCalls: 0, interruptedTools: [] },
  })
  assert.equal(recCompletedFg.action, 'requeue')
  assert.equal(db.getWork(fg.workId).status, 'queued')

  // P0 #2c: completed background task with autoSettle:true does NOT swallow a pre-crash revision.
  db.beginDeliveryAttempt({ workId: bgWrite.workId, claimToken: bgWriteClaim.claimToken, throughSeq: bgWriteClaim.claimedInboxSeq })
  db.receiveMessage({ workId: bgWrite.workId, kind: 'revise', bodyPreview: 'must include tax' })
  const recCompletedStale = db.reconcileDeliveryStatus({
    workId: bgWrite.workId,
    deliveryStatus: { status: 'completed', consumed: true, assistantText: 'stale pre-tax draft', toolCalls: 0, interruptedTools: [] },
    autoSettle: true,
  })
  assert.equal(recCompletedStale.action, 'requeue')
  assert.equal(db.getWork(bgWrite.workId).status, 'queued')

  // 5. P1 #5: Terminating target work unblocks incoming `ask` waiter so asker never hangs.
  const targetA = db.createWork({ botId: 'botA', kind: 'task', title: 'targetA' }).work
  const askerB = db.createWork({ botId: 'botB', kind: 'task', title: 'askerB' }).work
  db.receiveMessage({ workId: askerB.workId, kind: 'request', bodyPreview: 'do work' })
  const bClaim = db.claimReady({ workId: askerB.workId })
  db.askBack({ askerWorkId: askerB.workId, targetWorkId: targetA.workId, bodyPreview: 'need clarify' })
  db.yieldWork({ workId: askerB.workId, claimToken: bClaim.claimToken, ackThroughSeq: bClaim.claimedInboxSeq })
  assert.equal(db.getWork(askerB.workId).status, 'waiting')
  const stopA = db.stopWork(targetA.workId, { reason: 'user stopped A' })
  assert.deepEqual(stopA.wokenAskers, [askerB.workId])
  assert.equal(db.getWork(askerB.workId).status, 'queued')
  assert.equal(db.listWaits({ workId: askerB.workId, status: 'open' }).length, 0)

  // 7. P1 #7: claimReady scans past >100 busy-session tasks to find a claimable task on another session,
  //    and readonly openCoordinationDb enforces PRAGMA user_version check.
  for (let i = 0; i < 105; i += 1) {
    const blocked = db.createWork({ botId: 'botX', kind: 'task', sessionId: 'busy-sess', workspaceDir: '/busy-ws', workspaceMode: 'write' }).work
    db.receiveMessage({ workId: blocked.workId, kind: 'request', bodyPreview: `blocked-${i}` })
  }
  const tailFree = db.createWork({ botId: 'botX', kind: 'task', sessionId: 'free-sess', workspaceDir: '/busy-ws', workspaceMode: 'write' }).work
  db.receiveMessage({ workId: tailFree.workId, kind: 'request', bodyPreview: 'free session tail' })
  const tailClaim = db.claimReady({ botId: 'botX', excludeSessionIds: new Set(['busy-sess']) })
  assert.equal(tailClaim.work.workId, tailFree.workId)

  // Readonly schema version guard: newer user_version throws structured coordination/schema_newer.
  const futureDir = tempDir('dsb-coord-future-')
  const futurePath = join(futureDir, 'coordination.sqlite')
  const rawFuture = new DatabaseSync(futurePath)
  rawFuture.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 5}`)
  rawFuture.close()
  assert.throws(
    () => openCoordinationDb({ path: futurePath, readonly: true }),
    err => err instanceof CoordinationError && err.code === 'coordination/schema_newer',
  )
  // Existing valid DB still opens readonly without error.
  const validRo = openCoordinationDb({ path, readonly: true })
  assert.equal(validRo.schemaVersion(), SCHEMA_VERSION)
  validRo.close()

  // 8. parkWaiting only transitions `running -> waiting` and never clobbers `paused` / `needs_verification`.
  const pVerify = db.createWork({ botId: 'botX', kind: 'room_work', status: 'running' }).work
  db.pauseWork(pVerify.workId, { status: 'needs_verification', reason: 'claimed_before_restart' })
  assert.equal(db.parkWaiting(pVerify.workId).status, 'needs_verification')
  const pPaused = db.createWork({ botId: 'botX', kind: 'room_work', status: 'running' }).work
  db.pauseWork(pPaused.workId, { status: 'paused', reason: 'no_progress' })
  assert.equal(db.parkWaiting(pPaused.workId).status, 'paused')
  const pRun = db.createWork({ botId: 'botX', kind: 'room_work', status: 'running' }).work
  assert.equal(db.parkWaiting(pRun.workId).status, 'waiting')

  // 9. P1-2: paused / needs_verification parents never enter `satisfiedParents` or `wokenParents`
  //    when a child settles, and `recordDirectDeliveryAttempt` refuses paused/needs_verification works.
  for (const blockedStatus of ['paused', 'needs_verification']) {
    const parent = db.createWork({ botId: 'botX', kind: 'room_work', status: 'running' }).work
    const child = db.createWork({ botId: 'botY', kind: 'room_work', status: 'running', parentWorkId: parent.workId }).work
    db.createCall({
      parentWorkId: parent.workId,
      childWorkId: child.workId,
      callerBotId: 'botX',
      calleeBotId: 'botY',
      returnAddress: parent.logicalAddress,
    })
    db.pauseWork(parent.workId, { status: blockedStatus, reason: 'explicit_hold' })
    const settleChild = db.settleWork({ workId: child.workId, outcome: 'done', force: true, summary: 'child finished' })
    assert.deepEqual(settleChild.wokenParents, [])
    assert.deepEqual(settleChild.satisfiedParents, [])
    assert.equal(db.getWork(parent.workId).status, blockedStatus)
    assert.equal(db.listInbox(parent.workId, { unreadOnly: true }).some(m => m.kind === 'result'), true)
    assert.throws(
      () => db.recordDirectDeliveryAttempt({ workId: parent.workId, idempotencyKey: `k-${blockedStatus}`, sessionId: 's-hold' }),
      err => err instanceof CoordinationError && err.code === 'coordination/work_paused',
    )
  }

  // 10. Clean single-track upgrade from prior sidecar coordination schema (`user_version = 2`)
  //     and corrupt SQLite quarantine/rebuild on writable open (readonly still fails closed).
  const legacyV2Path = join(futureDir, 'legacy-v2.sqlite')
  const legacyRaw = new DatabaseSync(legacyV2Path)
  legacyRaw.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE obligations (obligation_id TEXT PRIMARY KEY, kind TEXT NOT NULL);
    CREATE TABLE deliveries (exchange_id TEXT PRIMARY KEY);
    CREATE TABLE active_turns (session_id TEXT PRIMARY KEY);
    CREATE TABLE silent_notes (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE terminal_markers (kind TEXT NOT NULL, owner_id TEXT NOT NULL, PRIMARY KEY (kind, owner_id));
    PRAGMA user_version = 2;
  `)
  legacyRaw.close()
  const upgraded = openCoordinationDb({ path: legacyV2Path })
  assert.equal(upgraded.schemaVersion(), SCHEMA_VERSION)
  const wUp = upgraded.createWork({ botId: 'botUp', kind: 'task', title: 'after upgrade' }).work
  assert.equal(upgraded.getWork(wUp.workId).title, 'after upgrade')
  upgraded.close()
  const verifyUpgraded = new DatabaseSync(legacyV2Path, { readOnly: true })
  const remainingLegacy = verifyUpgraded
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('obligations','deliveries','active_turns','silent_notes','terminal_markers','meta')")
    .all()
  assert.deepEqual(remainingLegacy, [])
  verifyUpgraded.close()

  const corruptPath = join(futureDir, 'corrupt.sqlite')
  writeFileSync(corruptPath, 'definitely not a valid sqlite database header!!!')
  writeFileSync(`${corruptPath}-wal`, 'simulated-wal-bytes')
  assert.throws(() => openCoordinationDb({ path: corruptPath, readonly: true }))
  const warnings = []
  const recovered = openCoordinationDb({ path: corruptPath, onWarn: (...args) => warnings.push(args) })
  assert.equal(recovered.schemaVersion(), SCHEMA_VERSION)
  recovered.close()
  const preservedFiles = readdirSync(futureDir).filter(name => name.startsWith('corrupt.sqlite.corrupt-'))
  assert.equal(preservedFiles.length, 2, 'corrupt db and wal must be renamed to .corrupt-* backups instead of deleted')
  assert.ok(preservedFiles.some(name => !name.endsWith('-wal')), 'corrupt db backup preserved')
  assert.ok(preservedFiles.some(name => name.endsWith('-wal')), 'corrupt wal backup preserved')
  assert.equal(warnings.length, 1, 'corrupt reset must emit a diagnostic warning')

  // 11. Direct-delivery exact-key vs batch-throughSeq binding:
  //     (a) Single-message direct delivery (no `throughSeq`, e.g. `deliverToTask`) binds ONLY its
  //         own inbox row via `dsh_idempotency_key`, NEVER stamping or swallowing earlier unread rows;
  //     (b) Batch direct delivery (`throughSeq`, e.g. group `room_work` synthesis) stamps `<= throughSeq`
  //         and advances `lastDeliveredSeq`.
  const ddTask = db.createWork({ botId: 'botA', kind: 'task', logicalAddress: 'task:dd1', sessionId: 'sess-dd1' }).work
  const rev1 = db.receiveMessage({
    workId: ddTask.workId,
    kind: 'revise',
    bodyPreview: 'follow up 1',
    dshIdempotencyKey: 'task-send:dd1:k1',
    wake: false,
  })
  const afterAttempt = db.recordDirectDeliveryAttempt({
    workId: ddTask.workId,
    idempotencyKey: 'task-send:dd1:k1',
    sessionId: 'sess-dd1',
  })
  assert.equal(afterAttempt.lastDeliveredSeq, 0, 'single-message direct delivery must not advance batch lastDeliveredSeq')
  const recDone = db.reconcileDeliveryStatus({
    workId: ddTask.workId,
    deliveryStatus: { status: 'completed', consumed: true, idempotencyKey: 'task-send:dd1:k1', assistantText: 'done' },
    autoSettle: true,
  })
  assert.equal(recDone.action, 'settled')
  assert.equal(db.getWork(ddTask.workId).status, 'done')
  assert.equal(db.listInbox(ddTask.workId, { unreadOnly: true }).length, 0)
  assert.equal(db.getWork(ddTask.workId).lastConsumedSeq, rev1.message.seq)

  // Mixed inbox probe: unread seq=1 child result + direct seq=2 revise(key='k-follow') ->
  // consuming 'k-follow' marks ONLY seq=2 read, preserves seq=1 unread, and requeues work for seq=1!
  const ddMixed = db.createWork({ botId: 'botA', kind: 'task', logicalAddress: 'task:dd-mixed', sessionId: 'sess-dd-mixed' }).work
  db.receiveMessage({ workId: ddMixed.workId, kind: 'result', bodyPreview: 'child result 1', wake: false })
  db.receiveMessage({ workId: ddMixed.workId, kind: 'revise', bodyPreview: 'follow up 2', dshIdempotencyKey: 'k-follow', wake: false })
  db.recordDirectDeliveryAttempt({ workId: ddMixed.workId, idempotencyKey: 'k-follow', sessionId: 'sess-dd-mixed' })
  const beforeMixed = db.listInbox(ddMixed.workId)
  assert.equal(beforeMixed[0].dshIdempotencyKey, null, 'recordDirectDeliveryAttempt without throughSeq must NOT stamp earlier seq=1')
  assert.equal(beforeMixed[1].dshIdempotencyKey, 'k-follow')
  const recMixed = db.reconcileDeliveryStatus({
    workId: ddMixed.workId,
    deliveryStatus: { status: 'completed', consumed: true, idempotencyKey: 'k-follow', assistantText: 'follow-up done' },
    autoSettle: true,
  })
  assert.equal(recMixed.action, 'requeue', 'unread seq=1 result must prevent settling done')
  const afterMixed = db.listInbox(ddMixed.workId)
  assert.equal(afterMixed[0].readAt, null, 'seq=1 result must remain unread')
  assert.ok(afterMixed[1].readAt !== null, 'seq=2 revise must be marked read')
  assert.equal(db.getWork(ddMixed.workId).lastConsumedSeq, 0, 'contiguous watermark must stay at 0 while seq=1 is unread')
  const nextClaim = db.claimReady({ workId: ddMixed.workId })
  assert.deepEqual(nextClaim.unreadMessages.map(m => m.seq), [1], 'next claim delivers ONLY unread seq=1 result')

  // Group `room_work` batch direct delivery with explicit `throughSeq` binds unread child results up to throughSeq.
  const ddRoom = db.createWork({ botId: 'botB', kind: 'room_work', roomId: 'r1', originKind: 'group', sessionId: 'sess-r1-b' }).work
  const childRes = db.receiveMessage({
    workId: ddRoom.workId,
    kind: 'result',
    bodyPreview: 'child done',
    wake: false,
  })
  const roomAttempt = db.recordDirectDeliveryAttempt({
    workId: ddRoom.workId,
    idempotencyKey: 'room-call:r1:k1',
    sessionId: 'sess-r1-b',
    throughSeq: childRes.message.seq,
  })
  assert.equal(roomAttempt.lastDeliveredSeq, childRes.message.seq)
  const recRoom = db.reconcileDeliveryStatus({
    workId: ddRoom.workId,
    deliveryStatus: { status: 'completed', consumed: true, idempotencyKey: 'room-call:r1:k1', assistantText: 'synthesized' },
    autoSettle: true,
  })
  assert.equal(recRoom.action, 'settled')
  assert.equal(db.listInbox(ddRoom.workId, { unreadOnly: true }).length, 0)
})

test('direct card continuation reconciliation never uses an old delivered watermark to swallow unread inbox input', (t) => {
  const { db } = makeDb(t)
  const work = db.createWork({ workId: 'w-card-reconcile', botId: 'botA', kind: 'task', status: 'waiting', sessionId: 'sess-card-reconcile' }).work
  const first = db.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: 'unread request 1', wake: false })
  const second = db.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: 'unread request 2', wake: false })
  db.markDelivered(work.workId, second.message.seq)
  assert.equal(db.getWork(work.workId).lastDeliveredSeq, second.message.seq)

  const key = 'coord-direct:w-card-reconcile:question:card-1:test'
  const generation = 'continuation-test-1'
  db.updateWorkMeta(work.workId, meta => ({
    ...(meta ?? {}),
    pendingDirectContinuations: [{
      idempotencyKey: key,
      continuationToken: generation,
      sessionId: 'sess-card-reconcile',
      workId: work.workId,
      content: [{ type: 'text', text: 'card answer' }],
      source: {},
      createdAt: 1,
    }],
  }))
  const claim = db.claimDirectContinuation({
    workId: work.workId,
    owner: 'test',
    sessionId: 'sess-card-reconcile',
    idempotencyKey: key,
    continuationToken: generation,
  })
  assert.equal(claim.claimed, true)
  assert.equal(claim.throughSeq, 0, 'card continuation carries no inbox batch watermark')

  const rec = db.reconcileDeliveryStatus({
    workId: work.workId,
    deliveryStatus: { status: 'completed', consumed: true, idempotencyKey: key, assistantText: 'card turn done' },
    autoSettle: true,
  })
  assert.equal(rec.action, 'requeue', 'unread inbox input must keep the work alive')
  const rows = db.listInbox(work.workId, { unreadOnly: false })
  assert.deepEqual(rows.map(row => row.readAt ?? null), [null, null], 'both unread inbox rows remain unread')
  assert.equal(db.getWork(work.workId).lastConsumedSeq, 0)
  assert.equal(db.getWork(work.workId).status, 'queued')
  assert.equal(first.message.readAt, null)
})

test('terminal settlement clears activeDelivery-only delivery metadata for every terminal outcome', (t) => {
  const { db } = makeDb(t)
  for (const outcome of ['done', 'failed', 'stopped']) {
    const work = db.createWork({ workId: `w-terminal-active-delivery-${outcome}`, botId: 'botA', kind: 'task', status: 'running' }).work
    db.updateWorkMeta(work.workId, meta => ({
      ...(meta ?? {}),
      activeDelivery: { idempotencyKey: `delivery-${outcome}`, throughSeq: 0, consumesInbox: false },
    }))
    db.settleWork({ workId: work.workId, outcome, force: true, summary: outcome })
    assert.equal(db.getWork(work.workId).meta?.activeDelivery, undefined, `${outcome} must clear activeDelivery`)
  }
})

test('install(rt) keeps coordination.sqlite lazy until written and exposes existingCoordDb/hasExistingCoordDb', () => {
  const dir = tempDir('dsb-coord-lazy-')
  const dbPath = join(dir, 'coordination.sqlite')
  let roReason
  const disposes = []
  const rt = {
    home: dir,
    readOnly: () => roReason,
    hasLoaded: () => true,
    onAdopted: () => () => {},
    ctx: { effect: (fn) => { disposes.push(fn()) } },
  }
  install(rt)
  assert.equal(rt.hasExistingCoordDb(), false, 'fresh home has no coordination.sqlite yet')
  assert.equal(rt.existingCoordDb(), null, 'existingCoordDb does not create file on disk')
  assert.equal(existsSync(dbPath), false, 'coordination.sqlite stays uncreated after install + existingCoordDb')
  assert.equal(rt.refreshCoordDb(), null, 'refreshCoordDb stays lazy when no file exists')
  assert.equal(existsSync(dbPath), false, 'coordination.sqlite still uncreated after refreshCoordDb')

  // First explicit rt.coordDb access lazily creates and opens the DB.
  const db = rt.coordDb
  assert.ok(db && !db.isClosed())
  assert.equal(existsSync(dbPath), true)
  assert.equal(rt.hasExistingCoordDb(), true)
  assert.equal(rt.existingCoordDb(), db)

  // Clean disposal closes the handle so temp directories can be removed on Windows without EPERM.
  for (const fn of disposes) fn()
  assert.equal(db.isClosed(), true)
  assert.equal(rt.existingCoordDb(), null)
  assert.equal(rt.hasExistingCoordDb(), false)
})

test('createRuntime keeps coordination.sqlite uncreated on fresh/settled homes and deduplicates concurrent adoptLiveWork', async () => {
  for (const [label, seed] of [
    ['empty', null],
    ['bots-with-completed-task', {
      version: 1,
      mainBotIds: ['a'],
      bots: {
        a: {
          id: 'a',
          name: 'Chief',
          role: 'Lead',
          sessionId: 'a',
          createdAt: 1,
          tasks: [{ id: 'k1', title: 'Done', brief: 'Done', sessionId: 'a-k1', status: 'completed', startedAt: 1, endedAt: 2 }],
        },
      },
      rooms: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
      prefs: {},
      revision: 1,
    }],
  ]) {
    const home = tempDir(`dsb-coord-rt-lazy-${label}-`)
    if (seed) writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
    const ctx = fakeContext()
    try {
      const rt = createRuntime(ctx, { home })
      await rt.load()
      await new Promise(resolve => setTimeout(resolve, 120))
      assert.equal(existsSync(join(home, 'coordination.sqlite')), false, `${label}: startup must not eagerly create coordination.sqlite`)
      assert.equal(rt.hasExistingCoordDb(), false, `${label}: hasExistingCoordDb remains false`)
    } finally {
      await ctx.dispose()
    }
  }

  // When coordination.sqlite already exists, concurrent startup adoptLiveWork({ lazy: true })
  // and explicit adoptLiveWork() must run reconciliation once, not twice.
  const home = tempDir('dsb-coord-rt-dedup-')
  const seedDb = openCoordinationDb({ home })
  seedDb.ensureForegroundWork({ botId: 'a', sessionId: 'a' })
  seedDb.close()
  const ctx = fakeContext()
  try {
    const rt = createRuntime(ctx, { home })
    let reconcileCalls = 0
    const origReconcile = rt.reconcileLostWorks
    rt.reconcileLostWorks = (...args) => {
      reconcileCalls += 1
      return origReconcile?.(...args)
    }
    await rt.adoptLiveWork()
    assert.equal(reconcileCalls, 1, 'explicit adoptLiveWork joined with non-skipped lazy startup must not run recovery twice')
  } finally {
    await ctx.dispose()
  }

  // When an in-flight lazy adoptLiveWork skips early, multiple concurrent explicit
  // adoptLiveWork() callers must ALL wait for the single follow-up recovery run to finish.
  {
    const multiHome = tempDir('dsb-coord-rt-multi-wait-')
    const multiCtx = fakeContext()
    try {
      const rt = createRuntime(multiCtx, { home: multiHome })
      // Wait for initial startup lazy adopt to finish so we control exact concurrency.
      await rt.adoptLiveWork({ lazy: true })
      const loadGate = Promise.withResolvers()
      const recoveryGate = Promise.withResolvers()
      let loadCalls = 0
      let recoveryCalls = 0
      const origLoad = rt.load
      rt.load = async (...args) => {
        loadCalls += 1
        if (loadCalls === 1) await loadGate.promise
        return origLoad(...args)
      }
      const origReconcileTasks = rt.reconcileTasksAfterRestart
      rt.reconcileTasksAfterRestart = async (...args) => {
        recoveryCalls += 1
        await recoveryGate.promise
        return origReconcileTasks?.(...args)
      }

      const lazyRun = rt.adoptLiveWork({ lazy: true })
      let firstSettled = false
      let secondSettled = false
      const explicit1 = rt.adoptLiveWork().then(() => { firstSettled = true })
      const explicit2 = rt.adoptLiveWork().then(() => { secondSettled = true })

      // Release lazy load so lazyRun skips early and triggers ONE non-lazy follow-up.
      loadGate.resolve()
      await lazyRun
      await new Promise(resolve => setTimeout(resolve, 25))
      assert.equal(recoveryCalls, 1, 'exactly one follow-up non-lazy recovery run starts')
      assert.equal(firstSettled, false, 'first explicit caller must wait for follow-up recovery')
      assert.equal(secondSettled, false, 'second explicit caller must ALSO wait for follow-up recovery')

      recoveryGate.resolve()
      await Promise.all([explicit1, explicit2])
      assert.equal(firstSettled, true)
      assert.equal(secondSettled, true)
      assert.equal(loadCalls, 2, 'only lazy + one non-lazy follow-up load occurred')
      assert.equal(recoveryCalls, 1, 'recovery ran once for all concurrent explicit callers')
    } finally {
      await multiCtx.dispose()
    }
  }

  // End-to-end upgrade from legacy api-runs.json through startup adoptLiveWork must preserve
  // Idempotency-Key, output, taskId, and group target without stub rows shadowing them.
  {
    const upgradeHome = tempDir('dsb-coord-api-upgrade-')
    writeFileSync(join(upgradeHome, 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: ['a'],
      bots: { a: { id: 'a', name: 'Chief', role: 'Lead', sessionId: 'a', createdAt: 1 } },
      rooms: { r1: { id: 'r1', name: 'Ops', members: ['a'], admin: 'a', mode: 'admin', sessions: { a: 'r1-a' } } },
      exchanges: [],
      exchangeTurns: {},
      questions: {},
      prefs: {},
      revision: 1,
    }))
    writeFileSync(join(upgradeHome, 'api-runs.json'), JSON.stringify({
      version: 1,
      runs: [{
        runId: 'run_upg_1',
        tokenId: 'tok_1',
        tokenName: 'ci',
        target: { kind: 'group', id: 'r1', name: 'Ops' },
        mode: 'task',
        status: 'completed',
        createdAtMs: 1000,
        startedAtMs: 1001,
        finishedAtMs: 2000,
        sessionId: 'r1-a',
        taskId: 'k_api_1',
        output: { text: 'Full legacy API output', truncated: false, fullFileRef: null, messages: [], deliverables: [] },
        usage: { inputTokens: 10, cacheReadTokens: 0, outputTokens: 20, calls: 1 },
      }],
      idempotency: [['idem-key-upgrade-1', { runId: 'run_upg_1', fingerprint: 'fp-upgrade-1' }]],
    }))
    const upgCtx = fakeContext()
    try {
      const rt = createRuntime(upgCtx, { home: upgradeHome })
      await rt.adoptLiveWork()
      const byIdem = rt.coordDb.getWorkByApiIdempotencyKey('idem-key-upgrade-1')
      assert.ok(byIdem, 'legacy api-runs.json Idempotency-Key must survive startup migration')
      assert.equal(byIdem.apiRunId, 'run_upg_1')
      assert.equal(byIdem.kind, 'room_work')
      assert.equal(byIdem.roomId, 'r1')
      assert.equal(byIdem.apiMeta?.output?.text, 'Full legacy API output')
      assert.equal(byIdem.apiMeta?.taskId, 'k_api_1')
      assert.equal(byIdem.apiMeta?.idempotencyFingerprint, 'fp-upgrade-1')
      assert.equal(existsSync(join(upgradeHome, 'api-runs.json.migrated')), true)
    } finally {
      await upgCtx.dispose()
    }
  }
})

// Helper: creates a real SQLite database at `dbPath` with committed rows in `works` AND a
// corrupted `meta` btree page under `user_version = 2`, so `openCoordinationDb` hits a real
// SQLite `SQLITE_CORRUPT` ("database disk image is malformed") error during upgrade while
// `SELECT ... FROM works` on the preserved file still reads every original committed row.
function createPartiallyCorruptSqlite(dbPath, { withUncheckpointedWal = false } = {}) {
  const seedPath = withUncheckpointedWal ? `${dbPath}.seed-wal` : dbPath
  const raw = new DatabaseSync(seedPath)
  raw.exec(withUncheckpointedWal
    ? 'PRAGMA page_size = 4096; PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;'
    : 'PRAGMA page_size = 4096; PRAGMA journal_mode = DELETE;')
  raw.exec(`
    CREATE TABLE works (work_id TEXT PRIMARY KEY, title TEXT NOT NULL);
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `)
  raw.exec("INSERT INTO works (work_id, title) VALUES ('w1', 'Committed main row');")
  const insertMeta = raw.prepare('INSERT INTO meta (key, value) VALUES (?, ?)')
  for (let i = 0; i < 40; i += 1) {
    insertMeta.run(`k-${i}`, 'x'.repeat(300))
  }
  raw.exec('PRAGMA user_version = 2;')
  const metaRoot = raw.prepare("SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get()?.rootpage
  assert.ok(Number.isInteger(metaRoot) && metaRoot >= 2, 'meta table must live on its own page')

  if (withUncheckpointedWal) {
    raw.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    // Hold a concurrent read snapshot so committing `w2` stays inside `-wal` uncheckpointed,
    // then snapshot main + `-wal` into `dbPath` + `${dbPath}-wal` to simulate a real crash.
    const reader = new DatabaseSync(seedPath)
    reader.exec('BEGIN DEFERRED; SELECT COUNT(*) FROM works;')
    raw.exec("INSERT INTO works (work_id, title) VALUES ('w2', 'Committed WAL-only row');")
    assert.equal(existsSync(`${seedPath}-wal`), true, 'WAL sidecar must exist for uncheckpointed commit')
    copyFileSync(seedPath, dbPath)
    copyFileSync(`${seedPath}-wal`, `${dbPath}-wal`)
    reader.exec('ROLLBACK;')
    reader.close()
    raw.close()
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try { rmSync(`${seedPath}${suffix}`, { force: true }) } catch {}
    }
  } else {
    raw.exec("INSERT INTO works (work_id, title) VALUES ('w2', 'Second committed row');")
    raw.close()
  }

  // Corrupt ONLY `meta`'s root btree page inside the main DB file; `works` stays intact.
  const buf = readFileSync(dbPath)
  const pageOffset = (metaRoot - 1) * 4096
  buf.fill(0xff, pageOffset, pageOffset + 64)
  writeFileSync(dbPath, buf)
}

function readWorksFromRealSqlite(sqlitePath) {
  const raw = new DatabaseSync(sqlitePath)
  try {
    return raw.prepare('SELECT work_id, title FROM works ORDER BY work_id ASC').all()
      .map(row => ({ workId: row.work_id, title: row.title }))
  } finally {
    raw.close()
  }
}

test('corrupt recovery refuses to delete or replace DB when backup fails and preserves original committed SQLite rows', () => {
  const fixedNow = () => Date.UTC(2026, 5, 1, 12, 0, 0)
  const expectedTag = 'corrupt-2026-06-01T12-00-00-000Z-failback'

  // 1a. Backup failure on the main DB target (pre-existing non-empty directory at `${dbPath}.${tag}`),
  //     with an active `-wal` sidecar present: must throw `coordination/corrupt_backup_failed`,
  //     clean up the partial `.corrupt-*-wal` copy created in this attempt, keep the blocking dir
  //     untouched, NEVER unlink `dbPath`, and keep all original committed rows readable.
  {
    const dir = tempDir('dsb-coord-backup-fail-main-')
    const dbPath = join(dir, 'coordination.sqlite')
    createPartiallyCorruptSqlite(dbPath, { withUncheckpointedWal: true })
    const blockingDir = `${dbPath}.${expectedTag}`
    mkdirSync(blockingDir)
    writeFileSync(join(blockingDir, 'keep.txt'), 'blocker')

    const warnings = []
    assert.throws(
      () => openCoordinationDb({
        path: dbPath,
        now: fixedNow,
        idGenerator: () => 'failback-uuid',
        onWarn: (...args) => warnings.push(args),
      }),
      (err) => err instanceof CoordinationError
        && err.code === 'coordination/corrupt_backup_failed'
        && /malformed|corrupt/i.test(err.message)
        && /original files were left untouched/i.test(err.message)
        && err.details?.cause != null
        && err.details?.corruptCause != null,
    )

    assert.equal(warnings.length, 0, 'must not emit fresh-ledger warning when backup failed')
    assert.equal(existsSync(dbPath), true, 'original dbPath must still exist after backup failure')
    assert.equal(existsSync(`${blockingDir}-wal`), false, 'partial -wal backup created during failed attempt must be cleaned up')
    assert.equal(existsSync(join(blockingDir, 'keep.txt')), true, 'pre-existing blocking directory must not be modified')
    assert.deepEqual(readWorksFromRealSqlite(dbPath), [
      { workId: 'w1', title: 'Committed main row' },
      { workId: 'w2', title: 'Committed WAL-only row' },
    ], 'original SQLite DB must still open and return original committed rows')
  }

  // 1b. Backup failure on the `-wal` sidecar target (pre-close failure) in both default
  //     and Windows-style DELETE journal modes: must throw `coordination/corrupt_backup_failed`,
  //     create NO partial main backup, and keep original rows readable without checkpoint-deleting `-wal`.
  for (const journalMode of [undefined, 'DELETE']) {
    const dir = tempDir(`dsb-coord-backup-fail-wal-${journalMode ?? 'default'}-`)
    const dbPath = join(dir, 'coordination.sqlite')
    createPartiallyCorruptSqlite(dbPath, { withUncheckpointedWal: true })
    const blockingWalDir = `${dbPath}.${expectedTag}-wal`
    mkdirSync(blockingWalDir)
    writeFileSync(join(blockingWalDir, 'keep.txt'), 'blocker')

    assert.throws(
      () => openCoordinationDb({
        path: dbPath,
        journalMode,
        now: fixedNow,
        idGenerator: () => 'failback-uuid',
      }),
      err => err instanceof CoordinationError && err.code === 'coordination/corrupt_backup_failed',
    )

    assert.equal(existsSync(`${dbPath}.${expectedTag}`), false, 'main backup must not be created after -wal backup failed')
    assert.equal(existsSync(dbPath), true, 'original dbPath must remain untouched')
    assert.deepEqual(readWorksFromRealSqlite(dbPath), [
      { workId: 'w1', title: 'Committed main row' },
      { workId: 'w2', title: 'Committed WAL-only row' },
    ], 'original SQLite DB rows must stay readable after -wal backup failure')
  }

  // 1b-healthy. A healthy WAL-mode DB opened with journalMode='DELETE' still transitions
  //             cleanly to DELETE after schema initialization succeeds.
  {
    const dir = tempDir('dsb-coord-wal-to-delete-')
    const dbPath = join(dir, 'coordination.sqlite')
    const seed = new DatabaseSync(dbPath)
    seed.exec('PRAGMA journal_mode = WAL; CREATE TABLE dummy (id INTEGER PRIMARY KEY); INSERT INTO dummy VALUES (1);')
    seed.close()
    const coord = openCoordinationDb({ path: dbPath, journalMode: 'DELETE' })
    coord.close()
    const raw = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(raw.prepare('PRAGMA journal_mode').get().journal_mode, 'delete')
    } finally {
      raw.close()
    }
  }

  // 1c. Caller `install(rt)` propagates `coordination/corrupt_backup_failed` on `rt.coordDb`
  //     instead of silently swallowing it and running on an empty ledger.
  if (process.platform !== 'win32') {
    const dir = tempDir('dsb-coord-install-backup-fail-')
    const dbPath = join(dir, 'coordination.sqlite')
    writeFileSync(dbPath, 'definitely-corrupt-header-for-install-test')
    const warnings = []
    const disposes = []
    const rt = {
      home: dir,
      readOnly: () => undefined,
      hasLoaded: () => true,
      onAdopted: () => () => {},
      warn: (...args) => warnings.push(args),
      ctx: { effect: (fn) => { disposes.push(fn()) } },
    }
    chmodSync(dir, 0o555)
    try {
      install(rt)
      assert.equal(rt.coordDbError()?.code, 'coordination/corrupt_backup_failed')
      assert.equal(rt.existingCoordDb(), null, 'passive existingCoordDb returns null without creating an empty ledger')
      assert.throws(
        () => rt.coordDb,
        err => err instanceof CoordinationError && err.code === 'coordination/corrupt_backup_failed',
        'active rt.coordDb access must propagate backup failure instead of silently returning null or empty DB',
      )
      assert.equal(readFileSync(dbPath, 'utf8'), 'definitely-corrupt-header-for-install-test', 'original corrupt file stays untouched')
      assert.equal(warnings.length, 1, 'failure warning logged once without spamming on repeated getter accesses')
    } finally {
      chmodSync(dir, 0o755)
      for (const fn of disposes) fn()
    }
  }
})

test('createRuntime survives corrupt_backup_failed without crashing startup or passive views while preserving original SQLite rows', async () => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return
  const dir = tempDir('dsb-coord-rt-backup-fail-')
  const dbPath = join(dir, 'coordination.sqlite')
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: {
        id: 'a',
        name: 'Chief',
        role: 'Lead',
        sessionId: 'a',
        createdAt: 1,
        tasks: [{
          id: 'k_active1',
          title: 'Active task under corrupt backup failure',
          sessionId: 'task-k_active1',
          status: 'running',
          startedAt: 1,
          updatedAt: 1,
        }],
      },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 1,
  }))
  createPartiallyCorruptSqlite(dbPath, { withUncheckpointedWal: true })
  // Prime `-shm` in WAL mode so SQLite opens the existing WAL files in the 0o555 dir
  // and hits the real `SQLITE_CORRUPT` error on `DROP TABLE meta` rather than `SQLITE_READONLY`.
  const primer = new DatabaseSync(dbPath)
  primer.exec('SELECT COUNT(*) FROM works;')
  primer.close()
  // Re-create the uncheckpointed `-wal` + `-shm` state if closing checkpointed it.
  if (!existsSync(`${dbPath}-wal`)) {
    writeFileSync(`${dbPath}-wal`, '')
  }
  if (!existsSync(`${dbPath}-shm`)) {
    writeFileSync(`${dbPath}-shm`, '')
  }

  const ctx = fakeContext()
  chmodSync(dir, 0o555)
  try {
    const rt = createRuntime(ctx, { home: dir })
    await rt.load()
    assert.equal(rt.refreshCoordDb(), null, 'refreshCoordDb fails closed without throwing during startup')
    assert.equal(rt.coordDbError()?.code, 'coordination/corrupt_backup_failed')
    assert.deepEqual(rt.waitingView(), {}, 'passive waitingView succeeds without throwing')
    assert.deepEqual(rt.pausedWorksView(), [], 'passive pausedWorksView succeeds without throwing')
    assert.deepEqual(rt.activityView(), {}, 'passive activityView succeeds without throwing')
    assert.equal(rt.statusOf?.('a'), 'idle', 'passive statusOf succeeds without throwing')
    const taskView = rt.taskViewOf(rt.state.bots.a)
    assert.deepEqual(taskView, [], 'passive taskViewOf returns empty array cleanly without throwing')
    await rt.reconcileTasksAfterRestart()
    assert.equal(rt.state.bots.a.tasks[0].status, 'running', 'reconcileTasksAfterRestart preserves task state instead of crashing or clobbering when ledger backup failed')
    assert.equal(rt.existingCoordDb(), null, 'passive existingCoordDb returns null without creating an empty ledger')
    assert.throws(
      () => rt.coordDb,
      err => err instanceof CoordinationError && err.code === 'coordination/corrupt_backup_failed',
      'active rt.coordDb getter must still fail closed with coordination/corrupt_backup_failed',
    )
    assert.equal(
      readdirSync(dir).some(name => name.startsWith('coordination.sqlite.corrupt-')),
      false,
      'no partial backup file created in unwritable directory',
    )
  } finally {
    chmodSync(dir, 0o755)
    await ctx.dispose()
  }

  assert.deepEqual(readWorksFromRealSqlite(dbPath), [
    { workId: 'w1', title: 'Committed main row' },
    { workId: 'w2', title: 'Committed WAL-only row' },
  ], 'original SQLite DB rows must stay intact and readable after createRuntime backup failure')
})

test('corrupt recovery produces independently openable and readable real SQLite backups (main + WAL)', () => {
  for (const { label, withUncheckpointedWal, expectedRows } of [
    {
      label: 'delete-journal-main',
      withUncheckpointedWal: false,
      expectedRows: [
        { workId: 'w1', title: 'Committed main row' },
        { workId: 'w2', title: 'Second committed row' },
      ],
    },
    {
      label: 'wal-uncheckpointed',
      withUncheckpointedWal: true,
      expectedRows: [
        { workId: 'w1', title: 'Committed main row' },
        { workId: 'w2', title: 'Committed WAL-only row' },
      ],
    },
  ]) {
    const dir = tempDir(`dsb-coord-backup-ok-${label}-`)
    const dbPath = join(dir, 'coordination.sqlite')
    createPartiallyCorruptSqlite(dbPath, { withUncheckpointedWal })

    const warnings = []
    const recovered = openCoordinationDb({
      path: dbPath,
      now: () => Date.UTC(2026, 5, 2, 8, 30, 0),
      idGenerator: () => 'goodback-uuid',
      onWarn: (...args) => warnings.push(args),
    })
    try {
      assert.equal(recovered.schemaVersion(), SCHEMA_VERSION, `${label}: fresh ledger initialized at current schema`)
      assert.deepEqual(recovered.listWorks({ limit: 10 }), [], `${label}: fresh ledger starts empty`)
      const fresh = recovered.createWork({ botId: 'botA', kind: 'task', title: 'post-recovery work' }).work
      assert.equal(recovered.getWork(fresh.workId).title, 'post-recovery work')
    } finally {
      recovered.close()
    }

    assert.equal(warnings.length, 1, `${label}: emits one diagnostic warning`)
    const expectedBackup = `${dbPath}.corrupt-2026-06-02T08-30-00-000Z-goodback`
    assert.equal(existsSync(expectedBackup), true, `${label}: main .corrupt-* backup file exists`)
    if (withUncheckpointedWal && process.platform !== 'win32') {
      assert.equal(existsSync(`${expectedBackup}-wal`), true, `${label}: -wal .corrupt-* backup sidecar exists on POSIX`)
    }

    // Independently open the backup DB with real node:sqlite DatabaseSync and verify committed rows!
    assert.deepEqual(
      readWorksFromRealSqlite(expectedBackup),
      expectedRows,
      `${label}: opening .corrupt-* backup with DatabaseSync must return all original committed records`,
    )
  }
})

test('importLegacyState and addWait remain idempotent after deterministic legacy waits are resolved', (t) => {
  const { db } = makeDb(t)

  const legacyState = {
    bots: {
      botA: {
        id: 'botA',
        sessionId: 'sess-a',
        tasks: [
          { id: 'task-appr', status: 'waiting_approval', sessionId: 'sess-task-appr', title: 'Approve deploy' },
        ],
      },
      botB: {
        id: 'botB',
        sessionId: 'sess-b',
      },
    },
    works: {
      w_ask: { id: 'w_ask', from: 'botA', to: 'botB', state: 'need_input', question: 'Need info?' },
    },
    questions: {
      'sess-a': { text: 'Legacy question without id?' },
    },
    secretRequests: {
      botA: [{ id: 'sec_1', name: 'API_TOKEN', status: 'pending', sessionId: 'sess-a' }],
    },
  }

  const first = db.importLegacyState({ state: legacyState })
  assert.ok(first.imported.waits >= 4)

  // Resolve every imported deterministic wait (moving them out of status='open').
  db.resolveWait({ waitId: 'wt_legacy_q_sess-a', status: 'resolved', resolution: { answer: 'yes' } })
  db.resolveWait({ waitId: 'wt_legacy_sec_botA_sec_1', status: 'resolved', resolution: { granted: true } })
  db.resolveWait({ waitId: 'wt_legacy_appr_task_task-appr', status: 'resolved', resolution: { approved: true } })
  db.resolveWait({ waitId: 'wt_legacy_ask_w_ask', status: 'resolved', resolution: { reply: 'done' } })

  // Re-running importLegacyState after restart must NOT hit PRIMARY KEY constraint failures or re-open closed waits.
  const second = db.importLegacyState({ state: legacyState })
  assert.equal(second.imported.waits, 0)
  assert.equal(db.listWaits({ workId: 'fg:botA', kind: 'user_question', status: 'open' }).length, 0)
  assert.equal(db.listWaits({ workId: 'fg:botA', kind: 'secret', status: 'open' }).length, 0)
  assert.equal(db.listWaits({ workId: 'task:task-appr', kind: 'approval', status: 'open' }).length, 0)
  assert.equal(db.listWaits({ workId: 'handoff:w_ask', kind: 'ask', status: 'open' }).length, 0)

  // A later modern ask_user card (with UUID `id`) on the same session must import cleanly without colliding
  // with the historical closed `wt_legacy_q_sess-a`, and must not duplicate or resurrect once resolved.
  const withNewCard = {
    ...legacyState,
    questions: {
      'sess-a': { id: 'q-card-2', question: 'Second question on same session?' },
    },
  }
  const third = db.importLegacyState({ state: withNewCard })
  assert.equal(third.imported.waits, 1)
  const card2Waits = db.listWaits({ workId: 'fg:botA', kind: 'user_question', status: 'open' })
  assert.equal(card2Waits.length, 1)
  assert.equal(card2Waits[0].waitId, 'wt_legacy_q_q-card-2')
  assert.equal(card2Waits[0].targetId, 'question:q-card-2')

  db.resolveWait({ waitId: 'wt_legacy_q_q-card-2', status: 'resolved', resolution: { answer: 'ok' } })
  const fourth = db.importLegacyState({ state: withNewCard })
  assert.equal(fourth.imported.waits, 0)
  assert.equal(db.listWaits({ workId: 'fg:botA', kind: 'user_question', status: 'open' }).length, 0)

  // If tools.js already created a runtime wait keyed by `question:${card.id}`, importLegacyState must not duplicate it.
  const runtimeWait = db.addWait({
    workId: 'fg:botA',
    kind: 'user_question',
    targetId: 'question:q-card-3',
    meta: { questionId: 'q-card-3' },
  })
  assert.equal(runtimeWait.created, true)
  const fifth = db.importLegacyState({
    state: {
      ...legacyState,
      questions: {
        'sess-a': { id: 'q-card-3', question: 'Runtime-tracked question' },
      },
    },
  })
  assert.equal(fifth.imported.waits, 0)
  assert.equal(db.listWaits({ workId: 'fg:botA', kind: 'user_question', status: 'open' }).length, 1)

  // Direct addWait with an existing waitId: idempotent on same (workId, kind, targetId), CoordinationError on mismatch.
  const dupSame = db.addWait({
    waitId: 'wt_legacy_q_sess-a',
    workId: 'fg:botA',
    kind: 'user_question',
    targetId: 'question:sess-a',
  })
  assert.equal(dupSame.created, false)
  assert.equal(dupSame.wait.status, 'resolved')

  assert.throws(
    () => db.addWait({
      waitId: 'wt_legacy_q_sess-a',
      workId: 'fg:botB',
      kind: 'user_question',
      targetId: 'question:other',
    }),
    (err) => err instanceof CoordinationError && err.code === 'coordination/conflict',
  )

  // Exact v0.4.7 upgrade path: a card WITH `id` was previously imported by an older version under
  // `wt_legacy_q_${sid}` (target `question:${sid}`, card stored in `meta.question`) and then resolved.
  // Re-importing must match `meta.question.id` via findUserQuestionWaitsByCard and skip cleanly.
  const { db: db2 } = makeDb(t)
  db2.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-upgrade' })
  db2.addWait({
    waitId: 'wt_legacy_q_sess-upgrade',
    workId: 'fg:botA',
    kind: 'user_question',
    targetId: 'question:sess-upgrade',
    meta: { migratedFrom: 'state.questions', question: { id: 'q-old-v047', question: 'Old v0.4.7 card?' } },
  })
  db2.resolveWait({ waitId: 'wt_legacy_q_sess-upgrade', status: 'resolved', resolution: { answer: 'done' } })
  const upgradeRes = db2.importLegacyState({
    state: {
      bots: { botA: { id: 'botA', sessionId: 'sess-upgrade' } },
      questions: { 'sess-upgrade': { id: 'q-old-v047', question: 'Old v0.4.7 card?' } },
    },
  })
  assert.equal(upgradeRes.imported.waits, 0)
  assert.equal(db2.listWaits({ workId: 'fg:botA', kind: 'user_question', status: 'open' }).length, 0)

  // Secret request with an explicit `req.id` already tracked on another work must not create a duplicate wait.
  const taskWork = db2.createWork({ botId: 'botA', kind: 'task', title: 'Secret task' }).work
  db2.addWait({ workId: taskWork.workId, kind: 'secret', targetId: 'secret:sec_cross_work' })
  const crossWorkSecretRes = db2.importLegacyState({
    state: {
      bots: { botA: { id: 'botA', sessionId: 'sess-upgrade' } },
      secretRequests: {
        botA: [{ id: 'sec_cross_work', name: 'CROSS_KEY', status: 'pending', sessionId: 'sess-upgrade' }],
      },
    },
  })
  assert.equal(crossWorkSecretRes.imported.waits, 0)
  assert.equal(db2.listWaits({ kind: 'secret', targetId: 'secret:sec_cross_work', status: 'open' }).length, 1)
})

// #3965: when a report-back tracker (`post_to_group` with `report_back`) settles while its
// caller parent work is already terminal (stopped / done / failed), the result archives on
// the terminal work — correct history — AND is re-anchored onto the caller's live foreground
// work in the same transaction, so the caller chat wakes and consumes it. Report-back is a
// promise to the caller Bot (its foreground chat is permanent), unlike delegate_work results
// which belong to the parent work alone and correctly stay archived.
function setupReportCall(db, { reportBacked = true } = {}) {
  const fg = db.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-a' }).work
  const parent = db.createWork({ botId: 'botA', kind: 'task', logicalAddress: 'bot:botA:delegated', title: 'delegated turn' }).work
  const child = db.createWork({
    botId: 'botA',
    kind: 'room_work',
    logicalAddress: 'room-report:r1:rep-1',
    originKind: 'group_report',
    status: 'waiting',
    title: 'Group report',
    meta: { kind: 'room_report' },
  }).work
  db.createCall({
    callId: 'call-rep-1',
    parentWorkId: parent.workId,
    childWorkId: child.workId,
    callerBotId: 'botA',
    calleeBotId: 'botA',
    ...(reportBacked ? { meta: { kind: 'room_report', reportId: 'rep-1', roomId: 'r1', role: 'report' } } : {}),
  })
  return { fg, parent, child }
}

for (const terminalOutcome of ['stopped', 'done', 'failed']) {
  test(`#3965: a report-back result re-anchors onto the caller foreground work when the parent is terminal (${terminalOutcome})`, (t) => {
    const { db } = makeDb(t)
    const { fg, parent, child } = setupReportCall(db)
    db.settleWork({ workId: parent.workId, outcome: terminalOutcome, force: true, summary: `parent ${terminalOutcome}` })

    const settled = db.settleWork({
      workId: child.workId,
      outcome: 'done',
      force: true,
      summary: 'Group replies arrived',
      resultMeta: { role: 'report', renderedText: '[Group chat "Ops" · replies to your post]\nWriter: 文档没问题。' },
      reparentReportToForeground: true,
    })
    assert.equal(settled.settled, true)

    // The terminal parent keeps correct archived history and is never re-queued or re-run.
    const parentRows = db.listInbox(parent.workId)
    assert.equal(parentRows.length, 1)
    assert.equal(parentRows[0].kind, 'result')
    assert.equal(parentRows[0].archived, true)
    assert.equal(db.getWork(parent.workId).status, terminalOutcome)
    assert.equal(db.peekReady({}).some(row => row.workId === parent.workId), false)

    // The caller's foreground work holds a LIVE unread copy and is woken to consume it.
    const fgRows = db.listInbox(fg.workId)
    assert.equal(fgRows.length, 1)
    assert.equal(fgRows[0].kind, 'result')
    assert.equal(fgRows[0].archived, false)
    assert.equal(fgRows[0].readAt, null)
    assert.equal(fgRows[0].payload.renderedText, '[Group chat "Ops" · replies to your post]\nWriter: 文档没问题。')
    assert.equal(fgRows[0].payload.reparentedFrom, parent.workId)
    assert.equal(db.getWork(fg.workId).status, 'queued')
    assert.equal(db.peekReady({}).some(row => row.workId === fg.workId), true)
    assert.ok(settled.wokenParents.includes(fg.workId), 'settleWork reports the foreground wake so the caller can kick the scheduler')

    const call = db.listCalls({ childWorkId: child.workId })[0]
    assert.equal(call.deliveryStatus, 'archived', 'the terminal-parent call edge stays honestly archived')
  })
}

test('#3965: a live report-back parent keeps the original delivery untouched (no foreground copy)', (t) => {
  const { db } = makeDb(t)
  const { fg, parent, child } = setupReportCall(db)

  const settled = db.settleWork({
    workId: child.workId,
    outcome: 'done',
    force: true,
    summary: 'Group replies arrived',
    resultMeta: { role: 'report', renderedText: '[Group chat "Ops" · replies to your post]\nWriter: 文档没问题。' },
    reparentReportToForeground: true,
  })
  assert.equal(settled.settled, true)

  const parentRows = db.listInbox(parent.workId)
  assert.equal(parentRows.length, 1)
  assert.equal(parentRows[0].archived, false, 'a live parent receives the live unread result as before')
  assert.equal(db.listInbox(fg.workId).length, 0, 'no foreground copy exists while the parent consumes the result')
  assert.equal(db.getWork(parent.workId).status, 'queued')
  assert.ok(settled.wokenParents.includes(parent.workId))

  const call = db.listCalls({ childWorkId: child.workId })[0]
  assert.equal(call.deliveryStatus, 'delivered')
})

test('#3965: delegate_work results stay archived on a terminal parent with no foreground copy (scoped to report-back)', (t) => {
  const { db } = makeDb(t)
  const { fg, parent, child } = setupReportCall(db, { reportBacked: false })
  db.settleWork({ workId: parent.workId, outcome: 'stopped', force: true, summary: 'caller cancelled' })

  const settled = db.settleWork({ workId: child.workId, outcome: 'done', force: true, summary: 'worker finished', reparentReportToForeground: true })
  assert.equal(settled.settled, true)
  assert.equal(db.listInbox(parent.workId).length, 1)
  assert.equal(db.listInbox(parent.workId)[0].archived, true)
  assert.equal(db.listInbox(fg.workId).length, 0, 'a plain delegated result NEVER re-anchors: it belongs to the parent work alone')
})

test('#3965: a report-back result never re-anchors twice and a terminal caller bot re-anchors nowhere', (t) => {
  const { db } = makeDb(t)
  const { fg, parent, child } = setupReportCall(db)
  db.settleWork({ workId: parent.workId, outcome: 'stopped', force: true, summary: 'caller cancelled' })

  db.settleWork({ workId: child.workId, outcome: 'done', force: true, summary: 'Group replies arrived', reparentReportToForeground: true })
  // A replayed settlement attempt is alreadyTerminal, so nothing re-inserts.
  const replay = db.settleWork({ workId: child.workId, outcome: 'done', force: true, summary: 'Group replies arrived' })
  assert.equal(replay.alreadyTerminal, true)
  assert.equal(db.listInbox(fg.workId).length, 1, 'exactly one foreground copy ever exists')
  // And a manual re-delivery dedups on the same call key.
  db.receiveMessage({
    workId: fg.workId,
    kind: 'result',
    dedupKey: 'call:call-rep-1:result',
    senderAddress: 'room-report:r1:rep-1',
    senderBotId: 'botA',
    callId: 'call-rep-1',
    bodyPreview: 'duplicate',
    wake: true,
  })
  assert.equal(db.listInbox(fg.workId).length, 1, 'receiveMessage dedups the same result copy')
})

test('#3965: a report-back result re-anchors even when the terminal parent holds no open wait row', (t) => {
  const { db } = makeDb(t)
  const { fg, parent, child } = setupReportCall(db)
  db.settleWork({ workId: parent.workId, outcome: 'failed', force: true, summary: 'model failure' })
  // Resolve/remove every wait the parent may hold so no wait row exists at delivery.
  for (const wait of db.listWaits({ workId: parent.workId, status: 'open' })) {
    db.resolveWait({ waitId: wait.waitId, status: 'cancelled', resolution: { reason: 'test cleanup' } })
  }

  const settled = db.settleWork({
    workId: child.workId,
    outcome: 'done',
    force: true,
    summary: 'Group replies arrived',
    resultMeta: { role: 'report', renderedText: 'replies' },
    reparentReportToForeground: true,
  })
  assert.equal(settled.settled, true)
  assert.equal(db.listInbox(fg.workId).length, 1)
  assert.equal(db.listInbox(fg.workId)[0].archived, false)
  assert.equal(db.getWork(fg.workId).status, 'queued')
})

// #3975-R1 (Reviewer-Sec P1): reparenting must never mutate state before it is provably safe.
// `ensureForegroundWork` resurrects terminal `fg:<botId>` rows as a side effect, so the guard
// order is: read-only checks first, writes only for a proven-safe target. These three tests pin
// each forbidden mutation path.
test('#3975-R1: a report-back whose parent IS the terminal foreground work leaves that row stopped, unqueued, and unmodified', (t) => {
  const { db } = makeDb(t)
  const fg = db.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-a' }).work
  const child = db.createWork({
    botId: 'botA',
    kind: 'room_work',
    logicalAddress: 'room-report:r1:rep-fg',
    originKind: 'group_report',
    status: 'waiting',
    title: 'Group report',
    meta: { kind: 'room_report' },
  }).work
  db.createCall({
    callId: 'call-rep-fg',
    parentWorkId: fg.workId,
    childWorkId: child.workId,
    callerBotId: 'botA',
    calleeBotId: 'botA',
    meta: { kind: 'room_report', reportId: 'rep-fg', roomId: 'r1', role: 'report' },
  })
  db.settleWork({ workId: fg.workId, outcome: 'stopped', force: true, summary: 'user stopped the foreground work' })
  assert.equal(db.getWork(fg.workId).status, 'stopped')

  const settled = db.settleWork({
    workId: child.workId,
    outcome: 'done',
    force: true,
    summary: 'Group replies arrived',
    resultMeta: { role: 'report', renderedText: 'replies' },
    reparentReportToForeground: true,
  })
  assert.equal(settled.settled, true)

  const after = db.getWork(fg.workId)
  assert.equal(after.status, 'stopped', 'the terminal foreground row is NEVER resurrected')
  assert.ok(after.finishedAt !== null, 'the terminal row keeps its finished marker')
  assert.equal(db.peekReady({}).some(row => row.workId === fg.workId), false, 'nothing enters the scheduler queue')
  assert.equal(db.listInbox(fg.workId).filter(row => row.kind === 'result').length, 1, 'only the archived copy exists on the row itself')
  assert.equal(db.listInbox(fg.workId)[0].archived, true)
})

test('#3975-R1: a report-back never resurrects a DIFFERENT terminal foreground row for the same bot', (t) => {
  const { db } = makeDb(t)
  const { fg, parent, child } = setupReportCall(db)
  // The delegated parent ends terminal, AND the bot's own foreground row is already terminal
  // too (e.g. the user stopped the chat's work earlier).
  db.settleWork({ workId: parent.workId, outcome: 'stopped', force: true, summary: 'caller cancelled' })
  db.settleWork({ workId: fg.workId, outcome: 'stopped', force: true, summary: 'foreground stopped' })

  const settled = db.settleWork({
    workId: child.workId,
    outcome: 'done',
    force: true,
    summary: 'Group replies arrived',
    resultMeta: { role: 'report', renderedText: 'replies' },
    reparentReportToForeground: true,
  })
  assert.equal(settled.settled, true)

  const after = db.getWork(fg.workId)
  assert.equal(after.status, 'stopped', 'the pre-existing terminal foreground row is NEVER resurrected')
  assert.ok(after.finishedAt !== null, 'the terminal row keeps its finished marker')
  assert.equal(db.peekReady({}).some(row => row.workId === fg.workId), false, 'nothing enters the scheduler queue')
  assert.equal(db.listInbox(fg.workId).filter(row => row.kind === 'result' && row.payload?.reparentedFrom !== undefined).length, 0, 'no reparented copy is written onto a terminal row')
  // The result is still preserved: archived on the terminal parent as honest history.
  assert.equal(db.listInbox(parent.workId).length, 1)
  assert.equal(db.listInbox(parent.workId)[0].archived, true)
})

test('#3975-R1: a report-back never creates an orphan foreground row for an unverified caller (deleted/stopped bot path)', (t) => {
  const { db } = makeDb(t)
  // The caller bot never had a foreground row (deleted bots never reach deliverRoomReport,
  // and cascade stops carry no roster validity). The delegated parent is terminal.
  const parent = db.createWork({ botId: 'botGone', kind: 'task', logicalAddress: 'bot:botGone:delegated', title: 'delegated turn' }).work
  const child = db.createWork({
    botId: 'botGone',
    kind: 'room_work',
    logicalAddress: 'room-report:r1:rep-gone',
    originKind: 'group_report',
    status: 'waiting',
    title: 'Group report',
    meta: { kind: 'room_report' },
  }).work
  db.createCall({
    callId: 'call-rep-gone',
    parentWorkId: parent.workId,
    childWorkId: child.workId,
    callerBotId: 'botGone',
    calleeBotId: 'botGone',
    meta: { kind: 'room_report', reportId: 'rep-gone', roomId: 'r1', role: 'report' },
  })
  db.settleWork({ workId: parent.workId, outcome: 'stopped', force: true, summary: 'bot deleted' })

  // Cascade-stop settlement carries NO reparentReportToForeground evidence (as stopWork does).
  const settled = db.settleWork({
    workId: child.workId,
    outcome: 'stopped',
    force: true,
    summary: 'Report caller deleted',
  })
  assert.equal(settled.settled, true)

  assert.equal(db.getWork(`fg:botGone`), undefined, 'no orphan foreground row is ever created for an unverified caller')
  assert.equal(db.getForegroundWork('botGone'), undefined)
  assert.equal(db.peekReady({}).length, 0, 'nothing enters the scheduler queue')
  assert.equal(db.listInbox(parent.workId).length, 1, 'the archived copy on the terminal parent is preserved')
  assert.equal(db.listInbox(parent.workId)[0].archived, true)
})

test('#3975-R1: even WITH roster validity, a terminal deterministic foreground row blocks row creation but live rows still receive', (t) => {
  const { db } = makeDb(t)
  // Half of the guard: when the deterministic row exists terminal, even the validated path must skip.
  const { fg, parent, child } = setupReportCall(db)
  db.settleWork({ workId: parent.workId, outcome: 'stopped', force: true, summary: 'caller cancelled' })
  db.settleWork({ workId: fg.workId, outcome: 'stopped', force: true, summary: 'foreground stopped' })
  db.settleWork({
    workId: child.workId,
    outcome: 'done',
    force: true,
    summary: 'Group replies arrived',
    reparentReportToForeground: true,
  })
  assert.equal(db.getWork(fg.workId).status, 'stopped')

  // And the other half: a VALIDATED delivery with a live foreground row must still re-anchor.
  const db2 = makeDb(t).db
  const { fg: fg2, parent: parent2, child: child2 } = setupReportCall(db2)
  db2.settleWork({ workId: parent2.workId, outcome: 'stopped', force: true, summary: 'caller cancelled' })
  db2.settleWork({
    workId: child2.workId,
    outcome: 'done',
    force: true,
    summary: 'Group replies arrived',
    reparentReportToForeground: true,
  })
  assert.equal(db2.listInbox(fg2.workId).length, 1, 'live foreground rows still receive the reparented copy')
  assert.equal(db2.getWork(fg2.workId).status, 'queued')
})

test('#3975-R2: reparenting that creates the deterministic foreground row carries session, workspace, and privacy metadata', (t) => {
  const { db, dir } = makeDb(t)
  // The caller has NO existing foreground row. A reparented report must not materialize
  // `fg:botPriv` with blank session/workspace and `privacy_scoped = 0`; row creation must
  // consume the validated caller metadata the host proved immediately before settlement.
  const parent = db.createWork({ botId: 'botPriv', kind: 'task', logicalAddress: 'bot:botPriv:delegated', title: 'delegated turn' }).work
  const child = db.createWork({
    botId: 'botPriv',
    kind: 'room_work',
    logicalAddress: 'room-report:r1:rep-meta',
    originKind: 'group_report',
    status: 'waiting',
    title: 'Group report',
    meta: { kind: 'room_report' },
  }).work
  db.createCall({
    callId: 'call-rep-meta',
    parentWorkId: parent.workId,
    childWorkId: child.workId,
    callerBotId: 'botPriv',
    calleeBotId: 'botPriv',
    meta: { kind: 'room_report', reportId: 'rep-meta', roomId: 'r1', role: 'report' },
  })
  db.settleWork({ workId: parent.workId, outcome: 'stopped', force: true, summary: 'caller cancelled' })

  const workspace = join(dir, 'private workspace')
  mkdirSync(workspace, { recursive: true })
  const settled = db.settleWork({
    workId: child.workId,
    outcome: 'done',
    force: true,
    summary: 'Group replies arrived',
    resultMeta: { role: 'report', renderedText: 'replies' },
    reparentReportToForeground: true,
    reparentForegroundMeta: {
      sessionId: 'sess-private-caller',
      workspaceDir: workspace,
      privacyScoped: true,
    },
  })
  assert.equal(settled.settled, true)

  const fg = db.getWork('fg:botPriv')
  assert.ok(fg, 'the validated reparent creates the deterministic foreground row')
  assert.equal(fg.kind, 'foreground')
  assert.equal(fg.sessionId, 'sess-private-caller')
  assert.equal(fg.workspaceDir, canonicalizeWorkspaceDir(workspace))
  assert.equal(fg.privacyScoped, true, 'a private caller never loses its privacy scope on a newly created foreground row')
  assert.equal(fg.visibility, 'private')
  assert.equal(db.listInbox(fg.workId).length, 1)
  assert.equal(db.listInbox(fg.workId)[0].payload.reparentedFrom, parent.workId)
  assert.equal(db.getWork(fg.workId).status, 'queued')

  // An existing live foreground row is returned unchanged: the metadata is creation-only and
  // never overwrites the caller's real current session/workspace/privacy state.
  const settledAgain = db.settleWork({
    workId: child.workId,
    outcome: 'done',
    force: true,
    summary: 'replayed',
    reparentReportToForeground: true,
    reparentForegroundMeta: {
      sessionId: 'sess-must-not-overwrite',
      workspaceDir: join(dir, 'other workspace'),
      privacyScoped: false,
    },
  })
  assert.equal(settledAgain.alreadyTerminal, true)
  const after = db.getWork('fg:botPriv')
  assert.equal(after.sessionId, 'sess-private-caller')
  assert.equal(after.workspaceDir, canonicalizeWorkspaceDir(workspace))
  assert.equal(after.privacyScoped, true)
})

// #3975-R2/P1: the reparented copy on the caller's OWN foreground chat must be sanitized.
// `resultMeta.sessionId` names the room member session the report was posted from — never the
// foreground chat — so it must be stripped, and a stopped room parent's `imOrigin` must not
// leak into the Bot's own chat. The archived copy on the terminal parent keeps both.
test('#3975-R2: a reparented foreground copy strips room routing metadata while the archived parent copy keeps it', (t) => {
  const { db } = makeDb(t)
  const { fg, parent, child } = setupReportCall(db)
  db.settleWork({ workId: parent.workId, outcome: 'stopped', force: true, summary: 'caller cancelled' })

  const settled = db.settleWork({
    workId: child.workId,
    outcome: 'done',
    force: true,
    summary: 'Group replies arrived',
    resultMeta: {
      role: 'report',
      renderedText: 'replies',
      sessionId: 'sess-room-member-a',
      imOrigin: { kind: 'feishu', chatId: 'chat-room-a' },
    },
    reparentReportToForeground: true,
  })
  assert.equal(settled.settled, true)

  // The archived copy on the terminal parent keeps full routing metadata as honest history.
  const parentRows = db.listInbox(parent.workId)
  assert.equal(parentRows.length, 1)
  assert.equal(parentRows[0].payload.sessionId, 'sess-room-member-a')
  assert.deepEqual(parentRows[0].payload.imOrigin, { kind: 'feishu', chatId: 'chat-room-a' })

  // The live foreground copy is sanitized: no room session id, so the scheduler can never
  // deliver it back into a stopped group session or overwrite `fg:<botId>.session_id`.
  const fgRows = db.listInbox(fg.workId)
  assert.equal(fgRows.length, 1)
  assert.equal(fgRows[0].payload.sessionId, undefined, 'reparented copy never carries the room member session id')
  assert.equal(db.getWork(fg.workId).sessionId, 'sess-a', 'the foreground row session is never overwritten by room routing')
})

test('#3975-R2: a reparented copy strips imOrigin only when the dead parent was a room work', (t) => {
  const { db } = makeDb(t)
  const fg = db.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-a' }).work
  // The caller delegated from inside room r1: its parent work carries the room identity.
  const parent = db.createWork({
    botId: 'botA',
    kind: 'task',
    logicalAddress: 'bot:botA:delegated',
    roomId: 'r1',
    title: 'delegated turn from a group',
  }).work
  const child = db.createWork({
    botId: 'botA',
    kind: 'room_work',
    logicalAddress: 'room-report:r1:rep-room',
    originKind: 'group_report',
    status: 'waiting',
    title: 'Group report',
    meta: { kind: 'room_report' },
  }).work
  db.createCall({
    callId: 'call-rep-room',
    parentWorkId: parent.workId,
    childWorkId: child.workId,
    callerBotId: 'botA',
    calleeBotId: 'botA',
    meta: { kind: 'room_report', reportId: 'rep-room', roomId: 'r1', role: 'report' },
  })
  db.settleWork({ workId: parent.workId, outcome: 'stopped', force: true, summary: 'room stopped' })

  db.settleWork({
    workId: child.workId,
    outcome: 'done',
    force: true,
    summary: 'Group replies arrived',
    resultMeta: {
      role: 'report',
      renderedText: 'replies',
      sessionId: 'sess-room-member-a',
      imOrigin: { kind: 'weixin', chatId: 'wx-room-a' },
    },
    reparentReportToForeground: true,
  })

  const fgRows = db.listInbox(fg.workId)
  assert.equal(fgRows.length, 1)
  assert.equal(fgRows[0].payload.imOrigin, undefined, 'a stopped room parent never leaks its IM origin into the caller foreground chat')
  const parentRows = db.listInbox(parent.workId)
  assert.deepEqual(parentRows[0].payload.imOrigin, { kind: 'weixin', chatId: 'wx-room-a' }, 'the archived parent copy still keeps the honest origin')
})

// #3975-R2/P1-3 (reverse race): the report settles onto a LIVE parent first, then the parent
// is stopped before consuming it — the exact #3965 production interleaving. The terminal
// settlement must re-anchor every zombie report row onto the caller foreground work.
test('#3975-R2: a report result delivered live then orphaned by a parent stop re-anchors during the terminal settlement', (t) => {
  const { db } = makeDb(t)
  const { fg, parent, child } = setupReportCall(db)

  // Step 1: deliver live — the parent is still waiting, so no foreground copy exists yet.
  const first = db.settleWork({
    workId: child.workId,
    outcome: 'done',
    force: true,
    summary: 'Group replies arrived',
    resultMeta: { role: 'report', renderedText: 'live replies', sessionId: 'sess-room-member-a' },
    reparentReportToForeground: true,
  })
  assert.equal(first.settled, true)
  assert.equal(db.listInbox(parent.workId).length, 1)
  assert.equal(db.listInbox(parent.workId)[0].archived, false, 'live delivery is unarchived')
  assert.equal(db.listInbox(parent.workId)[0].readAt, null, 'live delivery is unread')
  assert.equal(db.listInbox(fg.workId).length, 0, 'no foreground copy while the parent is alive')
  const callsAfterDelivery = db.listCalls({ childWorkId: child.workId })
  assert.equal(callsAfterDelivery[0].deliveryStatus, 'delivered')

  // Step 2: the user stops the parent before it consumes the result.
  db.stopWork(parent.workId, { reason: 'user stopped the delegation' })
  assert.equal(db.getWork(parent.workId).status, 'stopped')

  // The zombie row is archived on the terminal parent (honest history) and re-anchored as a
  // LIVE unread copy onto the caller's foreground work, which is queued to consume it.
  const parentRows = db.listInbox(parent.workId)
  assert.equal(parentRows.length, 1)
  assert.equal(parentRows[0].archived, true, 'the zombie row is archived with the terminal parent')
  const fgRows = db.listInbox(fg.workId)
  assert.equal(fgRows.length, 1, 'exactly one foreground copy exists')
  assert.equal(fgRows[0].archived, false)
  assert.equal(fgRows[0].readAt, null)
  assert.equal(fgRows[0].payload.renderedText, 'live replies')
  assert.equal(fgRows[0].payload.reparentedFrom, parent.workId)
  assert.equal(fgRows[0].payload.reparentedParentStatus, 'stopped')
  assert.equal(fgRows[0].payload.sessionId, undefined, 'the re-anchored copy is sanitized of room routing')
  assert.equal(fgRows[0].dedupKey, 'call:call-rep-1:result', 'the copy keeps the original dedup key')
  assert.equal(db.getWork(fg.workId).status, 'queued', 'the foreground work is queued to consume it')
  assert.equal(db.peekReady({}).some(row => row.workId === fg.workId), true)
})

test('#3975-R2: the zombie scan never re-anchors plain delegate_work results or non-report rows', (t) => {
  const { db } = makeDb(t)
  const { fg, parent, child } = setupReportCall(db, { reportBacked: false })

  // A plain delegated child settles live onto the parent.
  db.settleWork({ workId: child.workId, outcome: 'done', force: true, summary: 'delegated answer' })
  assert.equal(db.listInbox(parent.workId).length, 1)
  assert.equal(db.listInbox(parent.workId)[0].archived, false)

  // Stopping the parent must NOT re-anchor a plain delegated result: it belongs to the
  // parent work alone, unlike a report-back promise to the caller Bot.
  db.stopWork(parent.workId, { reason: 'user stopped the delegation' })
  assert.equal(db.listInbox(fg.workId).length, 0, 'a delegated result never re-anchors')
  assert.equal(db.listInbox(parent.workId)[0].archived, false, 'the plain result keeps its live-delivery shape untouched by the report-only scan')
})

test('#3975-R3: a zombie scan skips exactly the DELETED bot\'s works while cascade-stopped children of living bots still re-anchor', (t) => {
  const { db } = makeDb(t)
  const { fg, parent, child } = setupReportCall(db)

  db.settleWork({
    workId: child.workId,
    outcome: 'done',
    force: true,
    summary: 'Group replies arrived',
    resultMeta: { role: 'report', renderedText: 'replies' },
    reparentReportToForeground: true,
  })
  assert.equal(db.listInbox(parent.workId).length, 1)

  // Simulate the deletion cascade: `roster:deleteBot`/`forgetBot` pass the DELETED bot's id
  // down every cascade stop, so the zombie scan must skip exactly this work's owner —
  // no copy is written and no wake is scheduled for a dead roster entry.
  db.stopWork(parent.workId, { reason: 'Bot was deleted', by: 'botA', deletingBotId: 'botA' })
  assert.equal(db.listInbox(fg.workId).length, 0, 'no reparenting onto a deleted bot\'s foreground')
  assert.equal(db.listInbox(parent.workId)[0].archived, false, 'the row is untouched: the scan never runs for the deleted bot at all')
  assert.equal(db.peekReady({}).some(row => row.workId === fg.workId), false, 'no wake is scheduled for the deleted bot')

  // Per-bot granularity: a cascade-stopped work owned by a DIFFERENT, living bot still
  // re-anchors its zombie reports — its caller is alive and expects the report back.
  const { db: db2 } = makeDb(t)
  const fgB = db2.ensureForegroundWork({ botId: 'botB', sessionId: 'sess-b' }).work
  const parentB = db2.createWork({ botId: 'botB', kind: 'task', logicalAddress: 'bot:botB:delegated', title: 'botB delegated turn' }).work
  const childB = db2.createWork({
    botId: 'botB',
    kind: 'room_work',
    logicalAddress: 'room-report:r1:rep-b',
    originKind: 'group_report',
    status: 'waiting',
    title: 'Group report',
    meta: { kind: 'room_report' },
  }).work
  db2.createCall({
    callId: 'call-rep-b',
    parentWorkId: parentB.workId,
    childWorkId: childB.workId,
    callerBotId: 'botB',
    calleeBotId: 'botB',
    meta: { kind: 'room_report', reportId: 'rep-b', roomId: 'r1', role: 'report' },
  })
  db2.settleWork({
    workId: childB.workId,
    outcome: 'done',
    force: true,
    summary: 'Group replies arrived',
    resultMeta: { role: 'report', renderedText: 'replies for botB' },
    reparentReportToForeground: true,
  })
  assert.equal(db2.listInbox(fgB.workId).length, 0, 'delivered live, no copy yet')
  // botA's deletion cascades through a child call and stops botB's work: botB is alive,
  // so its zombie report still re-anchors even though the cascade carries deletingBotId.
  db2.stopWork(parentB.workId, { reason: 'Bot was deleted', by: 'botA', cascadeChildren: true, deletingBotId: 'botA' })
  assert.equal(db2.listInbox(fgB.workId).length, 1, 'a living bot\'s report still re-anchors through a foreign deletion cascade')
  assert.equal(db2.listInbox(fgB.workId)[0].payload.renderedText, 'replies for botB')
})

test('#3975-R4: a true parentA -> childB cascade propagates a living bot\'s re-anchored wake to the outer caller', (t) => {
  const { db } = makeDb(t)
  // botA delegates to botB (parentA -> childB); botB's report-back tracker (childRB) hangs
  // under childB. The report settles live onto childB and parks unread — childB never consumed it.
  const fgB = db.ensureForegroundWork({ botId: 'botB', sessionId: 'sess-b' }).work
  const parentA = db.createWork({ botId: 'botA', kind: 'task', logicalAddress: 'bot:botA:delegated', title: 'botA delegated turn' }).work
  const childB = db.createWork({ botId: 'botB', kind: 'task', logicalAddress: 'bot:botB:delegated', title: 'botB delegated turn' }).work
  db.createCall({ callId: 'call-a-b', parentWorkId: parentA.workId, childWorkId: childB.workId, callerBotId: 'botA', calleeBotId: 'botB' })
  const childRB = db.createWork({
    botId: 'botB',
    kind: 'room_work',
    logicalAddress: 'room-report:r1:rep-rb',
    originKind: 'group_report',
    status: 'waiting',
    title: 'Group report',
    meta: { kind: 'room_report' },
  }).work
  db.createCall({
    callId: 'call-rep-rb',
    parentWorkId: childB.workId,
    childWorkId: childRB.workId,
    callerBotId: 'botB',
    calleeBotId: 'botB',
    meta: { kind: 'room_report', reportId: 'rep-rb', roomId: 'r1', role: 'report' },
  })
  db.settleWork({
    workId: childRB.workId,
    outcome: 'done',
    force: true,
    summary: 'Group replies arrived',
    resultMeta: { role: 'report', renderedText: 'replies for botB' },
    reparentReportToForeground: true,
  })
  assert.equal(db.listInbox(childB.workId).length, 1, 'the report delivered live onto the still-active childB')
  assert.equal(db.listInbox(childB.workId)[0].readAt, null, 'childB never consumed it — the zombie row is born')

  // #3975-R4/P1: botA cancels its delegation — the cascade settles childB terminal, the
  // zombie scan re-anchors the report onto fgB and queues it. The outer stopWork MUST
  // surface that wake so its caller kicks the scheduler; otherwise fg:botB sits unconsumed.
  const res = db.stopWork(parentA.workId, { reason: 'user cancelled', by: 'botA', cascadeChildren: true, suppressParentBotId: 'botA' })
  assert.equal(res.settled, true)
  assert.deepEqual(res.stoppedChildren, [childB.workId], 'the cascade settles childB (the report tracker was already terminal)')
  assert.equal(db.listInbox(fgB.workId).length, 1, 'the living bot\'s report re-anchored onto its foreground')
  assert.ok(Array.isArray(res.wokenParents) && res.wokenParents.includes(fgB.workId), 'the child cascade wake reaches the outer caller so kickScheduler fires')
  assert.equal(db.peekReady({}).some(row => row.workId === fgB.workId), true, 'fg:botB is genuinely queued to consume the report')
})

test('#3975-R2: a report settling onto a stopping parent re-anchors immediately instead of parking a zombie', (t) => {
  const { db } = makeDb(t)
  const fg = db.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-a' }).work
  // A parent mid-stop: `stopping` is non-terminal, so the old `parentLive` check treated it
  // as receivable — but `wakeWorkIfSchedulable` can never wake it and the unread result row
  // became a zombie the moment the work fell into `stopped`.
  const parent = db.createWork({
    botId: 'botA',
    kind: 'task',
    logicalAddress: 'bot:botA:delegated',
    status: 'stopping',
    title: 'delegated turn being stopped',
  }).work
  const child = db.createWork({
    botId: 'botA',
    kind: 'room_work',
    logicalAddress: 'room-report:r1:rep-stopping',
    originKind: 'group_report',
    status: 'waiting',
    title: 'Group report',
    meta: { kind: 'room_report' },
  }).work
  db.createCall({
    callId: 'call-rep-stopping',
    parentWorkId: parent.workId,
    childWorkId: child.workId,
    callerBotId: 'botA',
    calleeBotId: 'botA',
    meta: { kind: 'room_report', reportId: 'rep-stopping', roomId: 'r1', role: 'report' },
  })

  const settled = db.settleWork({
    workId: child.workId,
    outcome: 'done',
    force: true,
    summary: 'Group replies arrived',
    resultMeta: { role: 'report', renderedText: 'replies' },
    reparentReportToForeground: true,
  })
  assert.equal(settled.settled, true)

  // The foreground copy exists immediately — no zombie row is left behind for the scan.
  const fgRows = db.listInbox(fg.workId)
  assert.equal(fgRows.length, 1, 'a stopping parent is non-receivable: the report re-anchors at settle time')
  assert.equal(fgRows[0].payload.reparentedFrom, parent.workId)
  assert.equal(fgRows[0].payload.reparentedParentStatus, 'stopping')
  assert.equal(db.getWork(fg.workId).status, 'queued')

  // #3975-R3: `parentReceivable` uniformly downgrades the parent copy to archived history —
  // no live unread row is parked on the dying parent for the terminal scan to clean up.
  const parentRows = db.listInbox(parent.workId)
  assert.equal(parentRows.length, 1)
  assert.equal(parentRows[0].archived, true, 'the stopping parent copy is archived at insert time')
  assert.equal(parentRows[0].readAt !== null, true, 'the stopping parent copy is never unread')
  const callRow = db.listCalls({ childWorkId: child.workId })[0]
  assert.equal(callRow.deliveryStatus, 'archived', 'delivery is recorded as archived, not delivered')

  // When the parent lands terminal moments later, the terminal scan must NOT flip the idle
  // foreground back to queued: the copy was already consumed (dedup-hit inserts nothing).
  const claim = db.claimReady({ botId: 'botA' })
  const yielded = db.yieldWork({
    workId: fg.workId,
    claimToken: claim.claimToken,
    nextStatus: 'idle',
    expectedRevision: claim.claimedRevision,
    expectedInboxSeq: claim.claimedInboxSeq,
    ackThroughSeq: fgRows[0].seq,
  })
  assert.equal(yielded.yielded, true)
  assert.equal(db.getWork(fg.workId).status, 'idle')
  db.stopWork(parent.workId, { reason: 'the stop completes' })
  assert.equal(db.getWork(fg.workId).status, 'idle', 'no phantom second wake on a dedup-hit scan')
  assert.equal(db.listInbox(fg.workId).length, 1, 'still exactly one foreground copy')
  assert.equal(db.peekReady({}).some(row => row.workId === fg.workId), false)
})

test('#3975-R3: the zombie scan archives orphaned rows even with no foreground row, and never fabricates one from parent work fields', (t) => {
  const { db } = makeDb(t)
  // NO foreground row is ever created for botA: the bot's chat simply never opened. The scan
  // must not copy the delegated work's session/workspace/privacy fields into a fabricated
  // `fg:<botId>` row — a room work's session_id would bind the group session as `foreground`.
  const parent = db.createWork({
    botId: 'botA',
    kind: 'task',
    logicalAddress: 'bot:botA:delegated',
    title: 'delegated turn',
    sessionId: 'sess-room-member-a',
    workspaceDir: '/tmp/group-folder',
    privacyScoped: true,
  }).work
  const child = db.createWork({
    botId: 'botA',
    kind: 'room_work',
    logicalAddress: 'room-report:r1:rep-nofg',
    originKind: 'group_report',
    status: 'waiting',
    title: 'Group report',
    meta: { kind: 'room_report' },
  }).work
  db.createCall({
    callId: 'call-rep-nofg',
    parentWorkId: parent.workId,
    childWorkId: child.workId,
    callerBotId: 'botA',
    calleeBotId: 'botA',
    meta: { kind: 'room_report', reportId: 'rep-nofg', roomId: 'r1', role: 'report' },
  })
  db.settleWork({
    workId: child.workId,
    outcome: 'done',
    force: true,
    summary: 'Group replies arrived',
    resultMeta: { role: 'report', renderedText: 'replies', sessionId: 'sess-room-member-a' },
    reparentReportToForeground: true,
  })
  assert.equal(db.listInbox(parent.workId).length, 1)
  assert.equal(db.listInbox(parent.workId)[0].archived, false, 'live delivery is unarchived while the parent is alive')

  db.stopWork(parent.workId, { reason: 'user stopped the delegation' })

  // Nothing is fabricated: no `fg` row appears, nothing is queued, no session is polluted.
  assert.equal(db.getWork('fg:botA'), undefined, 'the scan never creates the deterministic foreground row')
  assert.equal(db.getForegroundWork('botA'), undefined)
  assert.equal(db.peekReady({}).some(row => row.botId === 'botA'), false)
  // The zombie row is still archived as honest terminal-parent history.
  const parentRows = db.listInbox(parent.workId)
  assert.equal(parentRows[0].archived, true, 'the zombie row is archived even without a re-anchor target')
})

test('#3975-R3: a dedup-hit zombie scan never phantom-wakes an idle foreground it inserted nothing into', (t) => {
  const { db } = makeDb(t)
  const { fg, parent, child } = setupReportCall(db)

  // Deliver live onto the waiting parent: an unread zombie row now exists.
  db.settleWork({
    workId: child.workId,
    outcome: 'done',
    force: true,
    summary: 'Group replies arrived',
    resultMeta: { role: 'report', renderedText: 'replies' },
    reparentReportToForeground: true,
  })
  assert.equal(db.listInbox(parent.workId)[0].archived, false)

  // Edge interleaving: the foreground ALREADY holds a copy under the same dedup key (e.g. an
  // earlier direct delivery). Its wake is then fully consumed, returning the row to idle.
  db.receiveMessage({
    workId: fg.workId,
    kind: 'result',
    dedupKey: 'call:call-rep-1:result',
    senderAddress: 'room-report:r1:rep-1',
    senderBotId: 'botA',
    bodyPreview: 'replies',
    payload: { role: 'report', renderedText: 'replies' },
    wake: true,
  })
  const claim = db.claimReady({ botId: 'botA' })
  assert.equal(claim?.work?.workId, fg.workId, 'the foreground work is claimed for its consumption turn')
  const consumed = db.yieldWork({
    workId: fg.workId,
    claimToken: claim.claimToken,
    nextStatus: 'idle',
    expectedRevision: claim.claimedRevision,
    expectedInboxSeq: claim.claimedInboxSeq,
    ackThroughSeq: claim.claimedInboxSeq,
  })
  assert.equal(consumed.yielded, true, `the consumption turn yields cleanly (got ${JSON.stringify({ reason: consumed.reason, conflict: consumed.conflict })})`)
  assert.equal(db.getWork(fg.workId).status, 'idle')

  // The parent now settles terminal. The scan archives the zombie but inserts NOTHING
  // (dedup hit) — so it must not flip the idle foreground back to queued.
  db.stopWork(parent.workId, { reason: 'user stopped the delegation' })
  assert.equal(db.listInbox(parent.workId)[0].archived, true, 'the zombie row is archived regardless')
  assert.equal(db.listInbox(fg.workId).length, 1, 'no duplicate copy is inserted on a dedup hit')
  assert.equal(db.getWork(fg.workId).status, 'idle', 'no phantom wake: nothing new was inserted')
  assert.equal(db.peekReady({}).some(row => row.workId === fg.workId), false)
})

test('#3975-R2: zombie reparenting dedups against a copy already re-anchored at delivery time', (t) => {
  const { db } = makeDb(t)
  const { fg, parent, child } = setupReportCall(db)

  // The parent was already terminal-adjacent (stopping-equivalent live delivery is simulated
  // by settling the parent first, then replaying the race backwards): deliver the report onto
  // a LIVE parent AND re-anchor through the terminal-settle path in the same shape.
  db.settleWork({
    workId: child.workId,
    outcome: 'done',
    force: true,
    summary: 'Group replies arrived',
    resultMeta: { role: 'report', renderedText: 'replies' },
    reparentReportToForeground: true,
  })
  // Simulate the wake never firing (running parent) then the stop: the scan inserts the copy.
  db.stopWork(parent.workId, { reason: 'user stopped' })
  assert.equal(db.listInbox(fg.workId).length, 1)

  // A second settlement replay on the child must be alreadyTerminal and insert nothing new.
  const replay = db.settleWork({ workId: child.workId, outcome: 'done', force: true, summary: 'replay' })
  assert.equal(replay.alreadyTerminal, true)
  assert.equal(db.listInbox(fg.workId).length, 1, 'exactly one foreground copy ever exists across delivery and scan paths')
})

test('reconcileDeliveryStatus skips scoped notes on plain key ack and watermarks never cross unread scoped notes', (t) => {
  const { db } = makeDb(t)
  const fg = db.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-fg-wm' }).work

  // seq=1 is a group-scoped note parked on fg; seq=2 is a plain DM row sharing the same idempotency key.
  const scoped = db.receiveMessage({
    workId: fg.workId,
    kind: 'note',
    dedupKey: 'scoped-k1',
    dshIdempotencyKey: 'shared-dm-key',
    bodyPreview: 'Group cancellation notice',
    payload: { renderedText: 'Group cancellation notice', targetSessionId: 'sess-group-1' },
    wake: false,
  }).message
  const plain = db.receiveMessage({
    workId: fg.workId,
    kind: 'revise',
    dedupKey: 'plain-k1',
    dshIdempotencyKey: 'shared-dm-key',
    bodyPreview: 'Plain DM follow-up',
    wake: false,
  }).message
  db.recordDirectDeliveryAttempt({ workId: fg.workId, idempotencyKey: 'shared-dm-key', sessionId: 'sess-fg-wm' })

  const recPlain = db.reconcileDeliveryStatus({
    workId: fg.workId,
    deliveryStatus: { status: 'completed', consumed: true, idempotencyKey: 'shared-dm-key' },
  })
  assert.equal(recPlain.action, 'yielded')
  assert.equal(db.getWork(fg.workId).status, 'idle')
  const afterPlain = db.listInbox(fg.workId)
  assert.equal(afterPlain.find(r => r.seq === scoped.seq).readAt, null, 'plain DM reconcile must not ack scoped note with same key')
  assert.ok(afterPlain.find(r => r.seq === plain.seq).readAt !== null, 'plain DM row with matching key must be acked')
  assert.equal(db.getWork(fg.workId).lastConsumedSeq, 0, 'contiguous watermark must not cross unread scoped note at seq=1')

  // Wrong explicit targetSessionId must leave the scoped note unread.
  db.reconcileDeliveryStatus({
    workId: fg.workId,
    targetSessionId: 'sess-group-other',
    deliveryStatus: { status: 'completed', consumed: true, idempotencyKey: 'shared-dm-key' },
  })
  assert.equal(db.listInbox(fg.workId).find(r => r.seq === scoped.seq).readAt, null)
  assert.equal(db.getWork(fg.workId).lastConsumedSeq, 0)

  // Matching explicit targetSessionId acks the scoped note and advances contiguous watermark past seq=2.
  db.reconcileDeliveryStatus({
    workId: fg.workId,
    targetSessionId: 'sess-group-1',
    deliveryStatus: { status: 'completed', consumed: true, idempotencyKey: 'shared-dm-key' },
  })
  assert.ok(db.listInbox(fg.workId).find(r => r.seq === scoped.seq).readAt !== null)
  assert.equal(db.getWork(fg.workId).lastConsumedSeq, plain.seq)

  // When only a scoped note holds the key, plain reconcile must not mark it read.
  const scopedOnly = db.receiveMessage({
    workId: fg.workId,
    kind: 'note',
    dedupKey: 'scoped-only-k',
    dshIdempotencyKey: 'only-scoped-key',
    bodyPreview: 'Scoped only',
    payload: { renderedText: 'Scoped only', targetSessionId: 'sess-group-2' },
    wake: false,
  }).message
  db.recordDirectDeliveryAttempt({ workId: fg.workId, idempotencyKey: 'only-scoped-key', sessionId: 'sess-fg-wm' })
  db.reconcileDeliveryStatus({
    workId: fg.workId,
    deliveryStatus: { status: 'completed', consumed: true, idempotencyKey: 'only-scoped-key' },
  })
  assert.equal(db.listInbox(fg.workId).find(r => r.seq === scopedOnly.seq).readAt, null)
  assert.equal(db.getWork(fg.workId).lastConsumedSeq, plain.seq)

  // Exact ackInboxSeq, range ackInbox, and dropUnreadInboxSeq must also stay below an earlier unread scoped note.
  const later1 = db.receiveMessage({
    workId: fg.workId,
    kind: 'note',
    dedupKey: 'later-1',
    bodyPreview: 'Later note 1',
    payload: { renderedText: 'Later note 1' },
    wake: false,
  }).message
  db.ackInboxSeq(fg.workId, later1.seq)
  assert.equal(db.getWork(fg.workId).lastConsumedSeq, plain.seq, 'ackInboxSeq on seq > unread scoped note must not cross it')

  const later2 = db.receiveMessage({
    workId: fg.workId,
    kind: 'request',
    dedupKey: 'later-2',
    bodyPreview: 'Later req 2',
    wake: false,
  }).message
  db.ackInbox(fg.workId, later2.seq)
  assert.equal(db.listInbox(fg.workId).find(r => r.seq === scopedOnly.seq).readAt, null)
  assert.ok(db.listInbox(fg.workId).find(r => r.seq === later2.seq).readAt !== null)
  assert.equal(db.getWork(fg.workId).lastConsumedSeq, plain.seq, 'ackInbox must not advance watermark past unread scoped note')

  // Acking the scoped note unlocks the contiguous watermark through later2.seq.
  db.ackInboxSeq(fg.workId, scopedOnly.seq)
  assert.equal(db.getWork(fg.workId).lastConsumedSeq, later2.seq)

  // dropUnreadInboxSeq, yieldWork, and fallback reconcileDeliveryStatus (via lastDeliveredSeq)
  // must also keep lastConsumedSeq below an earlier unread scoped note.
  const fgFb = db.ensureForegroundWork({ botId: 'botB', sessionId: 'sess-fg-wm-b' }).work
  const s1 = db.receiveMessage({
    workId: fgFb.workId,
    kind: 'note',
    dedupKey: 'fb-scoped-1',
    bodyPreview: 'Scoped 1',
    payload: { renderedText: 'Scoped 1', targetSessionId: 'sess-group-b' },
    wake: false,
  }).message
  const s2 = db.receiveMessage({
    workId: fgFb.workId,
    kind: 'request',
    dedupKey: 'fb-req-2',
    bodyPreview: 'Drop me',
    wake: false,
  }).message
  assert.equal(db.dropUnreadInboxSeq(fgFb.workId, s2.seq), true)
  assert.equal(db.getWork(fgFb.workId).lastConsumedSeq, 0, 'dropUnreadInboxSeq must not cross unread scoped note')
  const s3 = db.receiveMessage({
    workId: fgFb.workId,
    kind: 'result',
    dedupKey: 'fb-res-3',
    bodyPreview: 'Batch result',
    wake: true,
  }).message
  const claimFb = db.claimReady({ workId: fgFb.workId })
  const { deliveryKey } = db.beginDeliveryAttempt({ workId: fgFb.workId, claimToken: claimFb.claimToken, throughSeq: s3.seq, sessionId: 'sess-fg-wm-b' })
  db.reconcileDeliveryStatus({
    workId: fgFb.workId,
    deliveryStatus: { status: 'completed', consumed: true, idempotencyKey: deliveryKey },
  })
  assert.equal(db.listInbox(fgFb.workId).find(r => r.seq === s1.seq).readAt, null)
  assert.ok(db.listInbox(fgFb.workId).find(r => r.seq === s3.seq).readAt !== null)
  assert.equal(db.getWork(fgFb.workId).lastConsumedSeq, 0, 'fallback reconcileDeliveryStatus must not cross unread scoped note')
  db.ackInboxSeq(fgFb.workId, s1.seq)
  assert.equal(db.getWork(fgFb.workId).lastConsumedSeq, s3.seq)

  // Without scoped notes, exact ackInboxSeq still advances contiguous watermark normally.
  const plainWork = db.createWork({ botId: 'botA', kind: 'task', sessionId: 'sess-plain-wm' }).work
  const r1 = db.receiveMessage({ workId: plainWork.workId, kind: 'note', bodyPreview: 'n1', wake: false }).message
  const r2 = db.receiveMessage({ workId: plainWork.workId, kind: 'note', bodyPreview: 'n2', wake: false }).message
  db.ackInboxSeq(plainWork.workId, r2.seq)
  assert.equal(db.getWork(plainWork.workId).lastConsumedSeq, 0)
  db.ackInboxSeq(plainWork.workId, r1.seq)
  assert.equal(db.getWork(plainWork.workId).lastConsumedSeq, r2.seq)
})

test('listInbox filters by optional kind before ORDER BY and LIMIT', (t) => {
  const { db } = makeDb(t)
  const work = db.createWork({ workId: 'w-kind-filter', botId: 'botA', kind: 'task', sessionId: 'sess-kind-filter' }).work
  db.transaction(() => {
    for (let i = 0; i < 205; i += 1) {
      db.receiveMessage({
        workId: work.workId,
        kind: 'request',
        dedupKey: `req-${i}`,
        bodyPreview: `req ${i}`,
        wake: false,
      })
    }
    db.receiveMessage({
      workId: work.workId,
      kind: 'note',
      dedupKey: 'note-206',
      bodyPreview: 'Note behind 205 requests',
      payload: { renderedText: 'Note behind 205 requests' },
      wake: false,
    })
  })
  const notes = db.listInbox(work.workId, { unreadOnly: true, kind: 'note' })
  assert.equal(notes.length, 1)
  assert.equal(notes[0].seq, 206)
  assert.equal(notes[0].kind, 'note')
  assert.deepEqual(db.listInbox(work.workId, { unreadOnly: true, kind: 'note', includeNotes: false }), [])
})

test('recordDirectDeliveryAttempt excludes kind=note rows when stamping waking batch dsh_idempotency_key', (t) => {
  const { db } = makeDb(t)
  const work = db.createWork({ workId: 'w-begin-no-notes', botId: 'botA', kind: 'task', sessionId: 'sess-begin-no-notes' }).work
  const noteA = db.receiveMessage({
    workId: work.workId,
    kind: 'note',
    dedupKey: 'unscoped-note-a',
    bodyPreview: 'Silent note A without dshIdempotencyKey',
    payload: { renderedText: 'Silent note A without dshIdempotencyKey' },
    wake: false,
  }).message
  const noteB = db.receiveMessage({
    workId: work.workId,
    kind: 'note',
    dedupKey: 'unscoped-note-b',
    bodyPreview: 'Silent note B without dshIdempotencyKey',
    payload: { renderedText: 'Silent note B without dshIdempotencyKey' },
    wake: false,
  }).message
  const wakingReq = db.receiveMessage({
    workId: work.workId,
    kind: 'request',
    dedupKey: 'waking-req-1',
    bodyPreview: 'Waking request',
    wake: true,
  }).message

  assert.equal(noteA.dshIdempotencyKey, null)
  assert.equal(noteB.dshIdempotencyKey, null)
  assert.equal(wakingReq.dshIdempotencyKey, null)

  db.recordDirectDeliveryAttempt({
    workId: work.workId,
    idempotencyKey: 'wake-batch-key-1',
    sessionId: 'sess-begin-no-notes',
    throughSeq: wakingReq.seq,
  })

  const rows = db.listInbox(work.workId)
  assert.equal(rows.find(r => r.seq === noteA.seq)?.dshIdempotencyKey, null, 'unscoped note A must NOT receive waking batch dsh_idempotency_key')
  assert.equal(rows.find(r => r.seq === noteB.seq)?.dshIdempotencyKey, null, 'unscoped note B must NOT receive waking batch dsh_idempotency_key')
  assert.equal(rows.find(r => r.seq === wakingReq.seq)?.dshIdempotencyKey, 'wake-batch-key-1', 'waking request must still receive waking batch dsh_idempotency_key')
})

test('exactSeq delivery rotated via rotateDeliveryKey never falls back to ackInboxWaking in reconcileDeliveryStatus', (t) => {
  const { db, path: dbPath } = makeDb(t)

  // Case 1: seq=1 raised last_delivered_seq=1 without being consumed; seq=2 is delivered via exactSeq=2,
  // then rotated via rotateDeliveryKey, then reconciled after crash.
  const work = db.createWork({ workId: 'w-exact-rotate', botId: 'botA', kind: 'task', sessionId: 'sess-exact-rotate' }).work
  const msg1 = db.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: 'plain 1', wake: true }).message
  assert.equal(msg1.seq, 1)
  const claim1 = db.claimReady({ workId: work.workId })
  db.beginDeliveryAttempt({ workId: work.workId, claimToken: claim1.claimToken, throughSeq: 1, sessionId: 'sess-exact-rotate' })
  db.reconcileDeliveryStatus({ workId: work.workId, deliveryStatus: { status: 'not_found', consumed: false } })
  assert.equal(db.getWork(work.workId).lastDeliveredSeq, 1)
  assert.equal(db.getWork(work.workId).lastConsumedSeq, 0)

  const msg2 = db.receiveMessage({
    workId: work.workId,
    kind: 'request',
    bodyPreview: 'secret receipt',
    payload: { role: 'secret', callId: 'call-1', text: 'secret granted' },
    wake: true,
  }).message
  assert.equal(msg2.seq, 2)

  const claim2 = db.claimReady({ workId: work.workId })
  const { deliveryKey: key1 } = db.beginDeliveryAttempt({
    workId: work.workId,
    claimToken: claim2.claimToken,
    throughSeq: 0,
    exactSeq: 2,
    sessionId: 'sess-exact-rotate',
  })
  assert.equal(db.listInbox(work.workId).find(r => r.seq === 2)?.dshIdempotencyKey, key1)

  const rotated = db.rotateDeliveryKey({
    workId: work.workId,
    claimToken: claim2.claimToken,
    expectedDeliveryKey: key1,
    nextDeliveryKey: 'coord:w-exact-rotate:rotated-key2',
  })
  assert.equal(rotated.rotated, true)
  assert.equal(
    db.listInbox(work.workId).find(r => r.seq === 2)?.dshIdempotencyKey,
    'coord:w-exact-rotate:rotated-key2',
    'rotateDeliveryKey must sync inbox.dsh_idempotency_key for activeDelivery.exactSeq',
  )

  const rec1 = db.reconcileDeliveryStatus({
    workId: work.workId,
    deliveryStatus: { status: 'completed', consumed: true, idempotencyKey: 'coord:w-exact-rotate:rotated-key2' },
    autoSettle: true,
  })
  assert.equal(rec1.action, 'requeue', 'work with unread seq=1 must requeue rather than settle')
  const rows1 = db.listInbox(work.workId)
  assert.notEqual(rows1.find(r => r.seq === 2)?.readAt, null, 'exactSeq=2 must be acknowledged')
  assert.equal(rows1.find(r => r.seq === 1)?.readAt, null, 'unconsumed plain seq=1 must remain unread')
  assert.equal(db.getWork(work.workId).lastConsumedSeq, 0, 'last_consumed_seq must stay 0 while seq=1 is unread')

  // Case 2: activeDelivery.exactSeq matches deliveryKey even when inbox.dsh_idempotency_key is stale/missing
  // (e.g. crash recovery on a DB written before rotateDeliveryKey synced inbox rows).
  const work2 = db.createWork({ workId: 'w-exact-stale-key', botId: 'botA', kind: 'task', sessionId: 'sess-exact-stale' }).work
  db.receiveMessage({ workId: work2.workId, kind: 'request', bodyPreview: 'plain 1', wake: true })
  const c2a = db.claimReady({ workId: work2.workId })
  db.beginDeliveryAttempt({ workId: work2.workId, claimToken: c2a.claimToken, throughSeq: 1, sessionId: 'sess-exact-stale' })
  db.reconcileDeliveryStatus({ workId: work2.workId, deliveryStatus: { status: 'not_found', consumed: false } })
  db.receiveMessage({
    workId: work2.workId,
    kind: 'request',
    bodyPreview: 'secret receipt 2',
    payload: { role: 'secret', callId: 'call-2', text: 'secret granted' },
    wake: true,
  })
  const c2b = db.claimReady({ workId: work2.workId })
  const { deliveryKey: key2 } = db.beginDeliveryAttempt({
    workId: work2.workId,
    claimToken: c2b.claimToken,
    throughSeq: 0,
    exactSeq: 2,
    sessionId: 'sess-exact-stale',
  })
  // Simulate pre-fix rotated key where inbox.dsh_idempotency_key still holds the old key.
  const rawDb = new DatabaseSync(dbPath)
  try {
    rawDb.prepare('UPDATE inbox SET dsh_idempotency_key = ? WHERE work_id = ? AND seq = 2').run('stale-old-key', work2.workId)
  } finally {
    rawDb.close()
  }
  const rec2 = db.reconcileDeliveryStatus({
    workId: work2.workId,
    deliveryStatus: { status: 'completed', consumed: true, idempotencyKey: key2 },
    autoSettle: true,
  })
  assert.equal(rec2.action, 'requeue')
  const rows2 = db.listInbox(work2.workId)
  assert.notEqual(rows2.find(r => r.seq === 2)?.readAt, null, 'resolvedExactSeq from activeDelivery must ack seq=2')
  assert.equal(rows2.find(r => r.seq === 1)?.readAt, null, 'must never fall back to ackInboxWaking(last_delivered_seq=1)')
  assert.equal(db.getWork(work2.workId).lastConsumedSeq, 0)

  // Case 3: explicit deliveryStatus.exactSeq with no keyed row match must ack only exactSeq and never sweep seq<=bound.
  const work3 = db.createWork({ workId: 'w-exact-explicit', botId: 'botA', kind: 'task', sessionId: 'sess-exact-explicit' }).work
  db.receiveMessage({ workId: work3.workId, kind: 'request', bodyPreview: 'plain 1', wake: true })
  const c3a = db.claimReady({ workId: work3.workId })
  db.beginDeliveryAttempt({ workId: work3.workId, claimToken: c3a.claimToken, throughSeq: 1, sessionId: 'sess-exact-explicit' })
  db.reconcileDeliveryStatus({ workId: work3.workId, deliveryStatus: { status: 'not_found', consumed: false } })
  db.receiveMessage({
    workId: work3.workId,
    kind: 'request',
    bodyPreview: 'secret receipt 3',
    payload: { role: 'secret', callId: 'call-3', text: 'secret granted' },
    wake: true,
  })
  const c3b = db.claimReady({ workId: work3.workId })
  db.beginDeliveryAttempt({
    workId: work3.workId,
    claimToken: c3b.claimToken,
    throughSeq: 0,
    exactSeq: 2,
    sessionId: 'sess-exact-explicit',
  })
  const rec3 = db.reconcileDeliveryStatus({
    workId: work3.workId,
    deliveryStatus: { status: 'completed', consumed: true, idempotencyKey: 'coord:unmatched-explicit-key', exactSeq: 2 },
    autoSettle: true,
  })
  assert.equal(rec3.action, 'requeue')
  const rows3 = db.listInbox(work3.workId)
  assert.notEqual(rows3.find(r => r.seq === 2)?.readAt, null, 'explicit deliveryStatus.exactSeq=2 must be acknowledged')
  assert.equal(rows3.find(r => r.seq === 1)?.readAt, null, 'explicit deliveryStatus.exactSeq must never ack seq=1')
  assert.equal(db.getWork(work3.workId).lastConsumedSeq, 0)
})
