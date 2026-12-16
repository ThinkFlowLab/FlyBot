// Regression tests for #2974:
// Ghost "waiting for ... to hand back work" waits after upgrade & coordination/work_terminal during legacy migration.
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { install as installCoordDb, openCoordinationDb } from '../src/host/coordination-db.js'
import { install as installHandoffs } from '../src/host/handoffs.js'
import { install as installBotTasks } from '../src/host/bot-tasks.js'

const tempDirs = []
const openDbs = []

function makeDbPath(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dsb-2974-${tag}-`))
  tempDirs.push(dir)
  return { dir, dbPath: join(dir, 'coordination.sqlite') }
}

afterEach(() => {
  while (openDbs.length > 0) {
    try { openDbs.pop().close() } catch {}
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true, maxRetries: 5 })
  }
})

describe('#2974 ghost waits and legacy migration terminal-work safety', () => {
  it('importLegacyState skips terminal task, parent/child work, question, secret, and batch rows without throwing coordination/work_terminal', () => {
    const { dbPath } = makeDbPath('legacy-terminal')
    const db = openCoordinationDb({ path: dbPath })
    openDbs.push(db)

    // Pre-populate terminal works as if an earlier upgrade/retirement already stopped them.
    db.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' })
    db.ensureForegroundWork({ botId: 'worker', sessionId: 'sess-worker' })
    db.createWork({
      workId: 'task:legacy-t1',
      botId: 'main',
      kind: 'task',
      logicalAddress: 'task:legacy-t1',
      sessionId: 'sess-t1',
      status: 'stopped',
    })
    db.createWork({
      workId: 'handoff:w-done',
      botId: 'worker',
      kind: 'task',
      logicalAddress: 'task:handoff:w-done',
      sessionId: 'sess-worker',
      status: 'done',
    })
    db.createWork({
      workId: 'room-batch:rb1',
      botId: 'main',
      kind: 'room_work',
      logicalAddress: 'room:r1:main',
      roomId: 'r1',
      originKind: 'group',
      status: 'stopped',
    })

    // Re-running importLegacyState with active-looking legacy state.json entries referencing
    // those already-terminal works must NOT throw coordination/work_terminal.
    const res = db.importLegacyState({
      state: {
        bots: {
          main: {
            id: 'main',
            sessionId: 'sess-main',
            tasks: [{ id: 'legacy-t1', status: 'waiting_approval', sessionId: 'sess-t1', title: 'Old task' }],
          },
          worker: { id: 'worker', sessionId: 'sess-worker' },
        },
        works: {
          'w-done': { id: 'w-done', from: 'main', to: 'worker', fromPart: 'sess-t1', state: 'need_input', question: 'Old q?' },
          'w-child-of-term': { id: 'w-child-of-term', from: 'main', to: 'worker', fromPart: 'sess-t1', state: 'open', worked: true },
        },
        roomBatches: {
          rb1: { roomId: 'r1', botId: 'main', pending: ['worker'] },
        },
        questions: {
          'sess-t1': { id: 'q1', question: 'Old question' },
        },
        secretRequests: {
          main: [{ id: 'sec1', name: 'API_KEY', status: 'pending', sessionId: 'sess-t1' }],
        },
      },
    })

    assert.ok(res)
    assert.equal(db.listWaits({ workId: 'task:legacy-t1', status: 'open' }).length, 0)
    assert.equal(db.listWaits({ workId: 'handoff:w-done', status: 'open' }).length, 0)
  })

  it('sweepStarvedWaitingWorks clears non-required/terminal-call ghost waits, orphaned ask waits, and legacy migrated idle children while preserving manual openWork shells', () => {
    const { dbPath } = makeDbPath('ghost-waits')
    const db = openCoordinationDb({ path: dbPath })
    openDbs.push(db)

    const fgMain = db.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' }).work
    db.ensureForegroundWork({ botId: 'worker', sessionId: 'sess-worker' })

    // 1. Parent work with a non-required (required = 0) call wait pointing to a terminal child.
    db.createWork({ workId: 'w-parent', botId: 'main', kind: 'task', logicalAddress: 'task:w-parent', sessionId: 'sess-main', status: 'waiting' })
    db.createWork({ workId: 'w-term-child', botId: 'worker', kind: 'task', logicalAddress: 'task:w-term-child', sessionId: 'sess-worker', status: 'done' })
    db.addWait({ waitId: 'wt-nonreq-dead', workId: 'w-parent', kind: 'call', targetId: 'c-dead', targetWorkId: 'w-term-child', required: false })

    // 2. Open call wait whose calls row is ALREADY terminal (`stopped`) even though child row wasn't updated.
    db.createWork({ workId: 'w-call-settled-child', botId: 'worker', kind: 'task', logicalAddress: 'task:w-call-settled-child', sessionId: 'sess-worker', status: 'waiting' })
    const cSettled = db.createCall({
      callId: 'c-already-stopped',
      parentWorkId: fgMain.workId,
      childWorkId: 'w-call-settled-child',
      callerBotId: 'main',
      calleeBotId: 'worker',
      returnAddress: 'foreground:main',
      waitId: 'wt-call-settled',
    })
    assert.ok(cSettled.created)
    const raw = new DatabaseSync(dbPath)
    raw.prepare("UPDATE calls SET status = 'stopped' WHERE call_id = ?").run('c-already-stopped')
    // 3. Open ask wait whose target work is already terminal.
    db.createWork({ workId: 'w-term-target', botId: 'main', kind: 'task', logicalAddress: 'task:w-term-target', sessionId: 'sess-main', status: 'stopped' })
    db.createWork({ workId: 'w-asker', botId: 'worker', kind: 'task', logicalAddress: 'task:w-asker', sessionId: 'sess-worker', status: 'waiting' })
    raw.prepare(`
      INSERT INTO waits (wait_id, work_id, kind, target_id, target_work_id, required, status, created_at, updated_at)
      VALUES ('wt-orphan-ask', 'w-asker', 'ask', 'ask-orphan', 'w-term-target', 1, 'open', 1, 1)
    `).run()
    raw.close()

    // 4. Legacy migrated ghost idle child (`migratedFrom: 'state.works'`, 0 consumed, 0 attempts).
    db.createWork({
      workId: 'handoff:legacy-ghost',
      botId: 'worker',
      kind: 'task',
      logicalAddress: 'task:handoff:legacy-ghost',
      sessionId: 'sess-worker',
      status: 'idle',
      meta: { migratedFrom: 'state.works', legacyWorkId: 'legacy-ghost' },
    })
    db.createCall({
      callId: 'call:legacy-ghost',
      parentWorkId: fgMain.workId,
      childWorkId: 'handoff:legacy-ghost',
      callerBotId: 'main',
      calleeBotId: 'worker',
      returnAddress: 'foreground:main',
    })

    // 5. Bare manual openWork shell (status=idle, 0 consumed, 0 attempts, 0 inbox, NOT migrated) must be preserved.
    db.createWork({
      workId: 'w-manual-shell',
      botId: 'worker',
      kind: 'task',
      logicalAddress: 'task:w-manual-shell',
      sessionId: 'sess-worker',
      status: 'idle',
    })
    db.createCall({
      callId: 'call:manual-shell',
      parentWorkId: fgMain.workId,
      childWorkId: 'w-manual-shell',
      callerBotId: 'main',
      calleeBotId: 'worker',
      returnAddress: 'foreground:main',
    })

    const swept = db.sweepStarvedWaitingWorks({ reason: 'test_upgrade_sweep' })
    assert.ok(swept.cancelledWaits >= 3)

    // Non-required dead call wait, terminal-call wait, and orphaned ask wait are all cancelled.
    assert.equal(db.listWaits({ workId: 'w-parent', status: 'open' }).length, 0)
    assert.equal(db.listWaits({ workId: 'w-asker', status: 'open' }).length, 0)
    assert.equal(db.listWaits({ workId: fgMain.workId, status: 'open' }).some(w => w.waitId === 'wt-call-settled'), false)

    // Legacy migrated ghost child is settled cleanly and its parent wait is closed.
    assert.equal(db.getWork('handoff:legacy-ghost').status, 'stopped')
    assert.equal(db.getCall('call:legacy-ghost').status, 'stopped')

    // Bare manual openWork shell AND a manual shell holding a read/archived deliverDirect result stay untouched.
    db.createWork({
      workId: 'w-manual-direct-child',
      botId: 'worker',
      kind: 'task',
      logicalAddress: 'task:w-manual-direct-child',
      sessionId: 'sess-worker',
      parentWorkId: 'w-manual-shell',
      status: 'idle',
    })
    db.createCall({
      callId: 'call:manual-direct-child',
      parentWorkId: 'w-manual-shell',
      childWorkId: 'w-manual-direct-child',
      callerBotId: 'worker',
      calleeBotId: 'worker',
      returnAddress: 'task:w-manual-shell',
    })
    db.settleWork({ workId: 'w-manual-direct-child', outcome: 'done', force: true, summary: 'direct ok', notifyParents: false })
    db.sweepStarvedWaitingWorks({ reason: 'test_upgrade_sweep_after_direct' })
    assert.equal(db.getWork('w-manual-shell').status, 'idle')
    assert.equal(db.getCall('call:manual-shell').status, 'open')

    // Orphaned ask cancellation left a waking synthetic answer so the asker (including foreground) knows why nobody answered.
    const askerInbox = db.listInbox('w-asker')
    assert.ok(askerInbox.some(m => m.kind === 'answer' && m.bodyPreview.includes('ended') && m.bodyPreview.includes('before answering')))
  })

  it('reconcileTasksAfterRestart unstarves waiting parents of retired task:* works and waitingView/statusOf ignore terminal calls', async () => {
    const { dir } = makeDbPath('reconcile-tasks')
    const state = {
      bots: {
        main: { id: 'main', name: 'Chief', role: 'main', sessionId: 'sess-main', tasks: [{ id: 'old-task', status: 'running', sessionId: 'sess-old-task' }] },
        worker: { id: 'worker', name: 'Builder', role: 'member', sessionId: 'sess-worker', tasks: [] },
      },
      rooms: {},
      exchanges: [],
      works: {},
      questions: {},
      views: {},
      switching: {},
    }
    const rt = {
      ctx: { effect: () => () => {}, on: () => () => {}, get: () => undefined },
      home: dir,
      state,
      live: new Map(),
      chatOwners: new Map([['sess-main', 'main'], ['sess-worker', 'worker']]),
      groupOwners: new Map(),
      taskOwners: new Map(),
      pastOwners: new Map(),
      botOf: id => state.bots[id],
      chatOf: id => state.bots[id]?.sessionId ?? id,
      roomOf: () => undefined,
      readOnly: () => undefined,
      save: async () => {},
      warn: () => {},
      kickScheduler: () => Promise.resolve(),
      runningJobs: () => [],
      hasSubagents: () => false,
      waitsForApproval: () => false,
    }
    installCoordDb(rt)
    openDbs.push(rt.coordDb)
    installHandoffs(rt)
    installBotTasks(rt)

    const fgMain = rt.ensureForegroundWorkForBot('main')
    rt.coordDb.createWork({
      workId: 'task:old-task',
      botId: 'worker',
      kind: 'task',
      logicalAddress: 'task:old-task',
      sessionId: 'sess-old-task',
      status: 'waiting',
    })
    rt.coordDb.createCall({
      callId: 'call:old-task',
      parentWorkId: fgMain.workId,
      childWorkId: 'task:old-task',
      callerBotId: 'main',
      calleeBotId: 'worker',
      returnAddress: 'foreground:main',
    })
    // Park fgMain in waiting on that legacy task.
    rt.coordDb.parkWaiting(fgMain.workId)
    assert.equal(rt.coordDb.getWork(fgMain.workId).status, 'waiting')

    await rt.reconcileTasksAfterRestart(new Set())

    assert.equal(rt.coordDb.getWork('task:old-task').status, 'stopped')
    assert.equal(rt.coordDb.getWork(fgMain.workId).status, 'idle')
    assert.equal(rt.statusOf('main'), 'idle')
    assert.deepEqual(rt.waitingView(), {})

    // Defense in depth: even before a sweep runs, a wait pointing at a terminal call row
    // must not render as a ghost wait in waitingView() or statusOf().
    rt.coordDb.createWork({ workId: 'w-live-parent', botId: 'main', kind: 'task', logicalAddress: 'task:w-live-parent', sessionId: 'sess-main', status: 'waiting' })
    rt.coordDb.createWork({ workId: 'w-live-child', botId: 'worker', kind: 'task', logicalAddress: 'task:w-live-child', sessionId: 'sess-worker', status: 'waiting' })
    rt.coordDb.createCall({
      callId: 'c-ghost-display',
      parentWorkId: 'w-live-parent',
      childWorkId: 'w-live-child',
      callerBotId: 'main',
      calleeBotId: 'worker',
      returnAddress: 'task:w-live-parent',
    })
    const raw = new DatabaseSync(join(dir, 'coordination.sqlite'))
    raw.prepare("UPDATE calls SET status = 'stopped' WHERE call_id = ?").run('c-ghost-display')
    raw.close()

    assert.equal(rt.waitingView().main, undefined)
    assert.equal(rt.statusOf('main'), 'idle')
  })

  it('importLegacyState retires newly imported handoffs whose legacy parent is already terminal instead of firing ghost turns', () => {
    const { dbPath } = makeDbPath('orphan-handoff')
    const db = openCoordinationDb({ path: dbPath })
    openDbs.push(db)
    db.createWork({
      workId: 'task:dead-parent',
      botId: 'main',
      kind: 'task',
      logicalAddress: 'task:dead-parent',
      sessionId: 'sess-dead-parent',
      status: 'stopped',
    })

    db.importLegacyState({
      state: {
        bots: {
          main: {
            id: 'main',
            name: 'Chief',
            sessionId: 'sess-main',
            tasks: [{ id: 'dead-parent', sessionId: 'sess-dead-parent', status: 'running', title: 'Dead parent' }],
          },
          worker: { id: 'worker', name: 'Builder', sessionId: 'sess-worker' },
          helper: { id: 'helper', name: 'Helper', sessionId: 'sess-helper' },
        },
        works: {
          'orphan-child': {
            id: 'orphan-child',
            from: 'main',
            to: 'worker',
            fromPart: 'sess-dead-parent',
            state: 'open',
            goal: 'Saved goal that must not spawn a ghost turn',
            open: ['orphan-grandchild'],
          },
          'orphan-grandchild': {
            id: 'orphan-grandchild',
            from: 'worker',
            to: 'helper',
            parent: 'orphan-child',
            state: 'open',
            goal: 'Nested child of orphaned handoff',
          },
        },
      },
    })

    assert.equal(db.getWork('handoff:orphan-child')?.status, 'stopped')
    assert.equal(db.getWork('handoff:orphan-grandchild')?.status, 'stopped')
    assert.equal(db.listCalls({ status: 'open', limit: 20 }).length, 0)
    assert.equal(db.listWaits({ status: 'open', limit: 20 }).length, 0)

    // Startup sweep must NOT requeue either retired handoff into ready.
    const swept = db.sweepStarvedWaitingWorks({ reason: 'boot_after_orphan_import' })
    assert.equal(swept.swept, 0)
    assert.equal(db.peekReady({ limit: 20 }).length, 0)

    // Terminal room-batch must not spawn orphan queued member shells on re-import.
    db.createWork({
      workId: 'room-batch:dead-batch',
      botId: 'main',
      kind: 'room_work',
      logicalAddress: 'room:r1:main',
      roomId: 'r1',
      originKind: 'group',
      status: 'stopped',
    })
    db.importLegacyState({
      state: {
        bots: {
          main: { id: 'main', name: 'Chief', sessionId: 'sess-main' },
          worker: { id: 'worker', name: 'Builder', sessionId: 'sess-worker' },
        },
        roomBatches: {
          'dead-batch': { botId: 'main', roomId: 'r1', pending: ['worker'] },
        },
      },
    })
    assert.equal(db.getWork('room-batch:dead-batch:member:worker'), undefined)
    assert.equal(db.peekReady({ limit: 20 }).length, 0)

    // R2 P1 #1: legacy handoff referencing a retired/stopped task session in state.json
    // (skipped by includeSettledTasks=false) must NOT fall back to fg:main or trigger a ghost turn.
    db.importLegacyState({
      state: {
        bots: {
          main: {
            id: 'main',
            name: 'Chief',
            sessionId: 'sess-main',
            retiredTaskSessions: ['sess-retired-only'],
            tasks: [{ id: 'settled-parent', sessionId: 'sess-settled-parent', status: 'stopped', title: 'Settled parent' }],
          },
          worker: { id: 'worker', name: 'Builder', sessionId: 'sess-worker' },
        },
        works: {
          'from-settled-task': {
            id: 'from-settled-task',
            from: 'main',
            to: 'worker',
            fromPart: 'sess-settled-parent',
            state: 'open',
            goal: 'Must not attach to fg:main',
          },
          'from-retired-list': {
            id: 'from-retired-list',
            from: 'main',
            to: 'worker',
            fromPart: 'sess-retired-only',
            state: 'open',
            goal: 'Must not attach to fg:main either',
          },
        },
      },
    })
    assert.equal(db.getWork('handoff:from-settled-task')?.status, 'stopped')
    assert.equal(db.getWork('handoff:from-retired-list')?.status, 'stopped')
    assert.equal(db.listCalls({ status: 'open', limit: 20 }).length, 0)
    assert.equal(db.sweepStarvedWaitingWorks({ reason: 'boot_after_retired_frompart' }).swept, 0)
    assert.equal(db.peekReady({ limit: 20 }).length, 0)

    // R2 P1 #2: retiring an orphan handoff must NEVER stop a child work that still has another live caller.
    const fgMain = db.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' }).work
    db.createWork({
      workId: 'handoff:shared-live-child',
      botId: 'helper',
      kind: 'task',
      logicalAddress: 'task:handoff:shared-live-child',
      sessionId: 'sess-helper',
      status: 'waiting',
    })
    db.createCall({
      callId: 'call:live-caller',
      parentWorkId: fgMain.workId,
      childWorkId: 'handoff:shared-live-child',
      callerBotId: 'main',
      calleeBotId: 'helper',
      returnAddress: 'foreground:main',
    })
    db.importLegacyState({
      state: {
        bots: {
          main: { id: 'main', name: 'Chief', sessionId: 'sess-main', retiredTaskSessions: ['sess-dead-root'] },
          worker: { id: 'worker', name: 'Builder', sessionId: 'sess-worker' },
          helper: { id: 'helper', name: 'Helper', sessionId: 'sess-helper' },
        },
        works: {
          'orphan-root-2': {
            id: 'orphan-root-2',
            from: 'main',
            to: 'worker',
            fromPart: 'sess-dead-root',
            state: 'open',
            goal: 'Orphan root',
            open: ['shared-live-child'],
          },
          'shared-live-child': {
            id: 'shared-live-child',
            from: 'worker',
            to: 'helper',
            parent: 'orphan-root-2',
            state: 'open',
            goal: 'Already owned by live caller',
          },
        },
      },
    })
    assert.equal(db.getWork('handoff:orphan-root-2')?.status, 'stopped')
    assert.equal(db.getWork('handoff:shared-live-child')?.status, 'waiting', 'child with live caller must stay active')
    assert.equal(db.getCall('call:live-caller')?.status, 'open', 'live caller call must stay open')
    assert.equal(db.getCall('call:shared-live-child')?.status, 'stopped', 'dead orphan outgoing call is archived')

    // R2 P2: foreground work waiting on a stale ask target wakes as queued with the synthetic answer.
    db.createWork({ workId: 'w-dead-ask-target', botId: 'worker', kind: 'task', logicalAddress: 'task:w-dead-ask-target', sessionId: 'sess-worker', status: 'stopped' })
    db.addWait({ waitId: 'wt-fg-stale-ask', workId: fgMain.workId, kind: 'ask', targetId: 'ask:fg-dead', targetWorkId: 'w-dead-ask-target', required: true })
    db.parkWaiting(fgMain.workId)
    db.sweepStarvedWaitingWorks({ reason: 'boot_stale_fg_ask' })
    assert.equal(db.getWork(fgMain.workId).status, 'queued')
    assert.ok(db.listInbox(fgMain.workId).some(m => m.kind === 'answer' && m.bodyPreview.includes('w-dead-ask-target')))

    // R3 P1: cross-version re-upgrade heals an ALREADY-migrated need_input handoff & call
    // that an older version erroneously attached to fg:main when fromPart belonged to a retired task.
    const { dbPath: reupgradeDbPath } = makeDbPath('reupgrade-migrated')
    const reDb = openCoordinationDb({ path: reupgradeDbPath })
    openDbs.push(reDb)
    const reFgMain = reDb.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' }).work
    reDb.createWork({
      workId: 'handoff:pre-migrated-need-input',
      botId: 'worker',
      kind: 'task',
      logicalAddress: 'task:handoff:pre-migrated-need-input',
      sessionId: 'sess-worker',
      status: 'waiting',
      title: 'Old need_input migrated by v0.4.6',
      meta: { migratedFrom: 'state.works', legacyWorkId: 'pre-migrated-need-input', legacyState: 'need_input' },
    })
    reDb.createCall({
      callId: 'call:pre-migrated-need-input',
      parentWorkId: reFgMain.workId,
      childWorkId: 'handoff:pre-migrated-need-input',
      callerBotId: 'main',
      calleeBotId: 'worker',
      returnAddress: 'foreground:main',
      waitId: 'wt_legacy_call_pre-migrated-need-input',
      meta: { migratedFrom: 'state.works' },
    })
    reDb.addWait({
      waitId: 'wt_legacy_ask_pre-migrated-need-input',
      workId: 'handoff:pre-migrated-need-input',
      kind: 'ask',
      targetId: 'legacy_ask:pre-migrated-need-input',
      targetWorkId: reFgMain.workId,
      meta: { question: 'Which option?', migratedFrom: 'state.works' },
    })
    reDb.parkWaiting(reFgMain.workId)

    // Re-running importLegacyState after upgrade must clean up the pre-migrated ghost call, ask wait, and handoff.
    reDb.importLegacyState({
      state: {
        bots: {
          main: {
            id: 'main',
            name: 'Chief',
            sessionId: 'sess-main',
            retiredTaskSessions: ['sess-retired-v046'],
          },
          worker: { id: 'worker', name: 'Builder', sessionId: 'sess-worker' },
        },
        works: {
          'pre-migrated-need-input': {
            id: 'pre-migrated-need-input',
            from: 'main',
            to: 'worker',
            fromPart: 'sess-retired-v046',
            state: 'need_input',
            question: 'Which option?',
            goal: 'Old need_input migrated by v0.4.6',
          },
        },
      },
    })
    reDb.sweepStarvedWaitingWorks({ reason: 'boot_after_reupgrade' })
    assert.equal(reDb.getWork('handoff:pre-migrated-need-input')?.status, 'stopped')
    assert.equal(reDb.getCall('call:pre-migrated-need-input')?.status, 'stopped')
    assert.equal(reDb.getWork(reFgMain.workId)?.status, 'idle')
    assert.equal(reDb.listWaits({ status: 'open', limit: 20 }).length, 0)
    assert.equal(reDb.peekReady({ limit: 20 }).length, 0)

    // R4 P1: also heal pre-migrated need_input handoffs when (a) retired sessionId equals bot.id
    // or (b) legacy work carries an unresolvable `parent` id alongside a retired `fromPart`.
    for (const [caseId, legacyWork, retiredIds] of [
      [
        'retired-equals-bot-id',
        { id: 'retired-equals-bot-id', from: 'main', to: 'worker', fromPart: 'main', state: 'need_input', question: 'Q1?', goal: 'G1' },
        ['main'],
      ],
      [
        'unresolvable-parent',
        { id: 'unresolvable-parent', from: 'main', to: 'worker', parent: 'gone-parent-id', fromPart: 'sess-retired-gone', state: 'need_input', question: 'Q2?', goal: 'G2' },
        ['sess-retired-gone'],
      ],
    ]) {
      reDb.createWork({
        workId: `handoff:${caseId}`,
        botId: 'worker',
        kind: 'task',
        logicalAddress: `task:handoff:${caseId}`,
        sessionId: 'sess-worker',
        status: 'waiting',
        title: legacyWork.goal,
        meta: { migratedFrom: 'state.works', legacyWorkId: caseId, legacyState: 'need_input' },
      })
      reDb.createCall({
        callId: `call:${caseId}`,
        parentWorkId: reFgMain.workId,
        childWorkId: `handoff:${caseId}`,
        callerBotId: 'main',
        calleeBotId: 'worker',
        returnAddress: 'foreground:main',
        waitId: `wt_legacy_call_${caseId}`,
        meta: { migratedFrom: 'state.works' },
      })
      reDb.addWait({
        waitId: `wt_legacy_ask_${caseId}`,
        workId: `handoff:${caseId}`,
        kind: 'ask',
        targetId: `legacy_ask:${caseId}`,
        targetWorkId: reFgMain.workId,
        meta: { question: legacyWork.question, migratedFrom: 'state.works' },
      })
      reDb.parkWaiting(reFgMain.workId)

      reDb.importLegacyState({
        state: {
          bots: {
            main: { id: 'main', name: 'Chief', sessionId: 'sess-main', retiredTaskSessions: retiredIds },
            worker: { id: 'worker', name: 'Builder', sessionId: 'sess-worker' },
          },
          works: { [caseId]: legacyWork },
        },
      })
      reDb.sweepStarvedWaitingWorks({ reason: `boot_${caseId}` })
      assert.equal(reDb.getWork(`handoff:${caseId}`)?.status, 'stopped', `${caseId}: handoff must be stopped`)
      assert.equal(reDb.getCall(`call:${caseId}`)?.status, 'stopped', `${caseId}: call must be stopped`)
      assert.equal(reDb.getWork(reFgMain.workId)?.status, 'idle', `${caseId}: fg:main must return to idle`)
      assert.equal(reDb.listWaits({ status: 'open', limit: 20 }).length, 0, `${caseId}: no open waits`)
    }
  })
})
