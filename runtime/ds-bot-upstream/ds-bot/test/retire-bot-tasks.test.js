// Tests for retiring per-Bot background task sub-sessions (L3) and live
// foreground-to-background handoff (L4) while keeping multi-Bot delegation,
// slow shell native background jobs, and safe legacy upgrade migration (#2808).
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '../index.js'
import { TEAM_TOOLS, BACKGROUND_WAIT_MS } from '../src/host/constants.js'
import { fakeContext } from './fake-ctx.js'

const tempDirs = []
const disposers = []

function makeHome(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dsb-retire-${tag}-`))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (disposers.length > 0) {
    try { await disposers.pop()() } catch {}
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true })
  }
})

describe('Retire per-Bot background task sub-sessions and fg-handoff (#2808)', () => {
  it('registers zero task_* tools while keeping delegate_work, cancel_work, note_bot, and slow shell background config', () => {
    const retired = ['task_start', 'task_send', 'task_stop', 'task_list', 'task_read']
    for (const name of retired) {
      assert.equal(TEAM_TOOLS.includes(name), false, `${name} must not remain in TEAM_TOOLS`)
    }
    assert.ok(TEAM_TOOLS.includes('delegate_work'))
    assert.ok(TEAM_TOOLS.includes('cancel_work'))
    assert.ok(TEAM_TOOLS.includes('note_bot'))
    assert.equal(BACKGROUND_WAIT_MS, 5_000)

    const home = makeHome('tools')
    const ctx = fakeContext()
    const rt = createRuntime(ctx, { home })
    disposers.push(() => ctx.dispose?.())
    const names = rt.teamTools.map(tool => tool.name)
    for (const name of retired) {
      assert.equal(names.includes(name), false, `${name} must not be registered in rt.teamTools`)
    }
  })

  it('refuses fg-handoff and per-Bot task creation with bot/unsupported and exposes empty task views', async () => {
    const home = makeHome('unsupported')
    const ctx = fakeContext()
    const rt = createRuntime(ctx, { home })
    disposers.push(() => ctx.dispose?.())

    assert.equal(rt.canMoveForeground(), false)
    assert.deepEqual(rt.canBackgroundView(), {})
    assert.equal(rt.shouldSpawnPeerTask(), false)
    assert.equal(rt.mustIsolateHiddenWork(), false)
    assert.deepEqual(rt.taskViewOf({ id: 'b1', tasks: [{ id: 't1', status: 'running' }] }), [])

    await assert.rejects(
      () => rt.moveForegroundToBackground({ botId: 'b1' }),
      err => err?.code === 'bot/unsupported',
    )
    await assert.rejects(
      () => rt.startTask('s1', { title: 'x', brief: 'y' }),
      err => err?.code === 'bot/unsupported',
    )
  })

  it('cleanly retires legacy active bot.tasks[] in state.json and task:* works in SQLite on startup without losing archived session ids', async () => {
    const home = makeHome('legacy-upgrade')
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotId: 'main',
      bots: {
        main: {
          id: 'main',
          name: 'Chief',
          sessionId: 'sess-main',
          createdAt: 1,
          segments: [],
          tasks: [
            { id: 't-active', title: 'Old running task', sessionId: 'sess-t-active', status: 'running', createdAt: 10, updatedAt: 10 },
            { id: 't-done', title: 'Old finished task', sessionId: 'sess-t-done', status: 'done', createdAt: 5, finishedAt: 8 },
          ],
        },
      },
      rooms: {},
      pendingHandoffInputs: [{ id: 'stale-1', botId: 'main' }],
    }), 'utf8')

    const ctx = fakeContext()
    const rt = createRuntime(ctx, { home })
    disposers.push(() => ctx.dispose?.())
    await rt.load()

    // Seed a legacy open `task:*` row in coordination.sqlite AND a live Bot-to-Bot delegation work
    // (which uses `logicalAddress: task:<exchangeId>` with a real request).
    const db = rt.coordDb
    db.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' })
    db.createWork({
      workId: 'task:t-active',
      botId: 'main',
      kind: 'task',
      logicalAddress: 'task:t-active',
      sessionId: 'sess-t-active',
    })
    db.createWork({
      workId: 'ex-live-delegation',
      botId: 'main',
      kind: 'task',
      logicalAddress: 'task:ex-live-delegation',
      sessionId: 'sess-main',
      title: 'Real multi-Bot delegation',
    })
    db.receiveMessage({
      workId: 'ex-live-delegation',
      kind: 'request',
      senderBotId: 'helper',
      bodyPreview: 'Please review PR',
    })

    const res = await rt.reconcileTasksAfterRestart()
    assert.ok(res.retiredStateTasks >= 1)
    assert.equal(res.retiredCoordWorks, 1)

    const bot = rt.botOf('main')
    const retired = bot.tasks.find(t => t.id === 't-active')
    assert.equal(retired.status, 'stopped')
    assert.equal(retired.retired, true)
    assert.equal(retired.sessionId, 'sess-t-active', 'historical sessionId must stay intact for archive recall')
    assert.equal(bot.tasks.find(t => t.id === 't-done').status, 'done')
    assert.equal(rt.state.pendingHandoffInputs, undefined)

    // Legacy `task:*` work is settled stopped; live Bot-to-Bot delegation (even with `task:*` logicalAddress) is untouched.
    assert.equal(db.getWork('task:t-active').status, 'stopped')
    assert.notEqual(db.getWork('ex-live-delegation').status, 'stopped')
  })

  it('preserves legacy bot.tasks session IDs in state.privateArchives when deleting a private Bot (P0 regression)', async () => {
    const home = makeHome('private-delete')
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotId: 'main',
      bots: {
        main: { id: 'main', name: 'Chief', sessionId: 'sess-main', createdAt: 1, segments: [] },
        priv: {
          id: 'priv',
          name: 'Vault',
          private: true,
          sessionId: 'sess-priv',
          createdAt: 2,
          segments: [],
          tasks: [
            {
              id: 't-priv-1',
              title: 'Secret audit',
              from: 'sess-priv',
              sessionId: 'sess-priv-task-cur',
              status: 'completed',
              startedAt: 10,
              updatedAt: 20,
              segments: [{ sessionId: 'sess-priv-task-seg0', endedAt: 15 }],
            },
          ],
        },
      },
      rooms: {},
    }), 'utf8')

    const ctx = fakeContext()
    ctx.workspaceRegistry = { archivedSessionIds: new Set(), archiveSession: async () => {} }
    const rt = createRuntime(ctx, { home })
    disposers.push(() => ctx.dispose?.())
    await rt.load()

    await rt.deleteBot('priv')

    const archive = (rt.state.privateArchives ?? []).find(entry => entry.id === 'priv')
    assert.ok(archive, 'deleted private Bot must keep a privateArchives entry')
    assert.ok(archive.sessionIds.includes('sess-priv-task-cur'), 'legacy task sessionId must remain protected in privateArchives')
    assert.ok(archive.sessionIds.includes('sess-priv-task-seg0'), 'legacy task segment sessionId must remain protected in privateArchives')
  })

  it('migrates legacy bot-handoff works (apiMeta.taskId), cascades task:* children, handles >1000 settled rows, and moves task_start schedules (P1 regression)', async () => {
    const home = makeHome('legacy-deep-upgrade')
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotId: 'caller',
      bots: {
        caller: { id: 'caller', name: 'Caller', sessionId: 'sess-caller', createdAt: 1, segments: [] },
        worker: {
          id: 'worker',
          name: 'Worker',
          sessionId: 'sess-worker',
          createdAt: 2,
          segments: [],
          tasks: [
            { id: 't-root', title: 'Legacy root task', origin: 'task-start', from: 'sess-worker', sessionId: 'sess-t-root', status: 'running', startedAt: 10, updatedAt: 10 },
            { id: 't-handoff-q', title: 'Queued handoff', origin: 'bot-handoff', from: 'sess-worker', sessionId: 'sess-t-handoff-q', status: 'running', startedAt: 11, updatedAt: 11 },
            { id: 't-handoff-run', title: 'In-flight handoff', origin: 'bot-handoff', from: 'sess-worker', sessionId: 'sess-t-handoff-run', status: 'running', startedAt: 12, updatedAt: 12 },
            { id: 't-sched', title: 'Old task_start with reminder', origin: 'task-start', from: 'sess-worker', sessionId: 'sess-t-sched', status: 'completed', startedAt: 5, updatedAt: 8, endedAt: 8 },
          ],
        },
      },
      rooms: {},
    }), 'utf8')

    const archived = []
    const movedSchedules = []
    const ctx = fakeContext()
    ctx.workspaceRegistry = {
      archivedSessionIds: new Set(),
      archiveSession: async (id) => {
        archived.push(id)
        ctx.workspaceRegistry.archivedSessionIds.add(id)
      },
    }
    const rt = createRuntime(ctx, { home })
    disposers.push(() => ctx.dispose?.())
    await rt.load()
    rt.moveSchedules = async (fromId, toId) => { movedSchedules.push([fromId, toId]) }

    const db = rt.coordDb
    db.ensureForegroundWork({ botId: 'caller', sessionId: 'sess-caller' })
    db.ensureForegroundWork({ botId: 'worker', sessionId: 'sess-worker' })

    // Seed >1,050 settled history rows so a `limit: 1000` scan would silently miss active legacy works.
    for (let i = 0; i < 1050; i += 1) {
      const id = `settled-hist-${i}`
      db.createWork({ workId: id, botId: 'worker', kind: 'task', logicalAddress: `hist:${id}`, sessionId: 'sess-worker', status: 'done' })
    }

    // 1) Legacy `task:t-root` with an active child delegation (`ex-child-of-task`).
    db.createWork({ workId: 'task:t-root', botId: 'worker', kind: 'task', logicalAddress: 'task:t-root', sessionId: 'sess-t-root', status: 'running' })
    rt.openCall({
      workId: 'ex-child-of-task',
      parentWorkId: 'task:t-root',
      callerBotId: 'worker',
      calleeBotId: 'caller',
      returnAddr: 'task:t-root',
      title: 'Child call spawned by retired task',
      sessionId: 'sess-caller',
      initialMessage: { dedupKey: 'req-child-1', senderAddress: 'task:t-root', senderBotId: 'worker', bodyPreview: 'Help' },
    })

    // 2) Queued unconsumed legacy `bot-handoff` delegation (`apiMeta.taskId = 't-handoff-q'`) -> rebound to `sess-worker`.
    rt.openCall({
      workId: 'ex-handoff-queued',
      parentWorkId: 'fg:caller',
      callerBotId: 'caller',
      calleeBotId: 'worker',
      returnAddr: 'fg:caller',
      title: 'Queued handoff work',
      sessionId: 'sess-t-handoff-q',
      initialMessage: { dedupKey: 'req-hq-1', senderAddress: 'fg:caller', senderBotId: 'caller', bodyPreview: 'Queued work' },
    })
    db.updateApiMeta('ex-handoff-queued', { taskId: 't-handoff-q', origin: 'bot-handoff' })

    // 3) In-flight legacy `bot-handoff` delegation (`apiMeta.taskId = 't-handoff-run'`) -> stopped & wakes caller parent.
    rt.openCall({
      workId: 'ex-handoff-running',
      parentWorkId: 'fg:caller',
      callerBotId: 'caller',
      calleeBotId: 'worker',
      returnAddr: 'fg:caller',
      title: 'In-flight handoff work',
      sessionId: 'sess-t-handoff-run',
      initialMessage: { dedupKey: 'req-hr-1', senderAddress: 'fg:caller', senderBotId: 'caller', bodyPreview: 'Running work' },
    })
    db.updateApiMeta('ex-handoff-running', { taskId: 't-handoff-run', origin: 'bot-handoff' })
    db.markDelivered('ex-handoff-running', 1)

    // The rebind is durable before any scheduler pass; keep that fire-and-forget
    // pass from racing the assertion of the intermediate queued state.
    const kickScheduler = rt.kickScheduler
    rt.kickScheduler = () => Promise.resolve()
    const res = await rt.reconcileTasksAfterRestart()
    rt.kickScheduler = kickScheduler
    assert.ok(res.retiredCoordWorks >= 3)

    // `task:t-root` AND its child `ex-child-of-task` are both cascaded to stopped.
    assert.equal(db.getWork('task:t-root').status, 'stopped')
    assert.equal(db.getWork('ex-child-of-task').status, 'stopped')

    // Unconsumed queued legacy `bot-handoff` is seamlessly rebound to `sess-worker` and stays idempotent across re-runs!
    const rebound = db.getWork('ex-handoff-queued')
    assert.equal(rebound.status, 'queued')
    assert.equal(rebound.sessionId, 'sess-worker')
    assert.equal(rebound.apiMeta?.taskId, undefined)
    await rt.reconcileTasksAfterRestart()
    assert.ok(['queued', 'running'].includes(db.getWork('ex-handoff-queued').status), 'second startup reconciliation must not stop already-rebound delegation')
    assert.equal(db.getWork('ex-handoff-queued').sessionId, 'sess-worker')

    // In-flight legacy `bot-handoff` is stopped AND notified parent `fg:caller`.
    assert.equal(db.getWork('ex-handoff-running').status, 'stopped')
    const callerInbox = db.listInbox('fg:caller')
    assert.ok(callerInbox.some(m => m.payload?.replyTo === 'ex-handoff-running'), 'caller parent must be notified when in-flight legacy bot-handoff is retired')

    // Ordinary legacy `task_start` session (<= 50) migrated its schedules to `sess-worker` and archived!
    assert.ok(movedSchedules.some(([from, to]) => from === 'sess-t-sched' && to === 'sess-worker'), 'ordinary task_start schedules must migrate to foreground chat')
    assert.ok(archived.includes('sess-t-sched'), 'ordinary task_start session must be archived on upgrade')
  })

  it('matches active legacy bot-handoff works strictly by sessionId fallback even when apiMeta/meta lack taskId (Round 2 P1 regression)', async () => {
    const home = makeHome('legacy-session-fallback')
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotId: 'caller',
      bots: {
        caller: { id: 'caller', name: 'Caller', sessionId: 'sess-caller', createdAt: 1, segments: [] },
        worker: {
          id: 'worker',
          name: 'Worker',
          sessionId: 'sess-worker',
          createdAt: 2,
          segments: [],
          tasks: [
            { id: 't-nometa-q', title: 'Queued no-meta handoff', origin: 'bot-handoff', from: 'sess-worker', sessionId: 'sess-nometa-q', status: 'running', startedAt: 10, updatedAt: 10 },
            { id: 't-nometa-run', title: 'In-flight no-meta handoff', origin: 'bot-handoff', from: 'sess-worker', sessionId: 'sess-nometa-run', status: 'running', startedAt: 11, updatedAt: 11 },
            // Legacy fg-handoff where the Bot's original session (`worker`, equal to `bot.id`)
            // was handed off to the task after `bot.sessionId` moved to `sess-worker`.
            { id: 't-nometa-botid', title: 'Handed-off bot.id session', origin: 'fg-handoff', from: 'sess-worker', sessionId: 'worker', status: 'running', startedAt: 12, updatedAt: 12 },
          ],
        },
      },
      rooms: {},
    }), 'utf8')

    const ctx = fakeContext()
    ctx.workspaceRegistry = { archivedSessionIds: new Set(), archiveSession: async () => {} }
    const rt = createRuntime(ctx, { home })
    disposers.push(() => ctx.dispose?.())
    await rt.load()

    // Confirm startup `store.js:indexSessions()` actually pre-indexed these active legacy task
    // sessions into `chatOwners`/`taskOwners` (the exact condition that broke the earlier check).
    assert.equal(rt.chatOwners.get('sess-nometa-q'), 'worker')
    assert.equal(rt.taskOwners.get('sess-nometa-q')?.taskId, 't-nometa-q')
    assert.equal(rt.chatOwners.get('sess-nometa-run'), 'worker')
    assert.equal(rt.taskOwners.get('sess-nometa-run')?.taskId, 't-nometa-run')

    const db = rt.coordDb
    db.ensureForegroundWork({ botId: 'caller', sessionId: 'sess-caller' })
    db.ensureForegroundWork({ botId: 'worker', sessionId: 'sess-worker' })

    // Seed BOTH handoff works with ZERO `apiMeta.taskId` and ZERO `meta.taskId` (matched ONLY via `sessionId`).
    rt.openCall({
      workId: 'ex-nometa-queued',
      parentWorkId: 'fg:caller',
      callerBotId: 'caller',
      calleeBotId: 'worker',
      returnAddr: 'fg:caller',
      title: 'Metadata-less queued handoff',
      sessionId: 'sess-nometa-q',
      initialMessage: { dedupKey: 'req-nmq-1', senderAddress: 'fg:caller', senderBotId: 'caller', bodyPreview: 'Queued no-meta' },
    })
    rt.openCall({
      workId: 'ex-nometa-running',
      parentWorkId: 'fg:caller',
      callerBotId: 'caller',
      calleeBotId: 'worker',
      returnAddr: 'fg:caller',
      title: 'Metadata-less in-flight handoff',
      sessionId: 'sess-nometa-run',
      initialMessage: { dedupKey: 'req-nmr-1', senderAddress: 'fg:caller', senderBotId: 'caller', bodyPreview: 'Running no-meta' },
    })
    db.markDelivered('ex-nometa-running', 1)

    // Metadata-less work bound to `worker` (= `bot.id`, now a retired fg-handoff task session, NOT `sess-worker`).
    rt.openCall({
      workId: 'ex-nometa-botid',
      parentWorkId: 'fg:caller',
      callerBotId: 'caller',
      calleeBotId: 'worker',
      returnAddr: 'fg:caller',
      title: 'Metadata-less work on retired bot.id session',
      sessionId: 'worker',
      initialMessage: { dedupKey: 'req-nmb-1', senderAddress: 'fg:caller', senderBotId: 'caller', bodyPreview: 'Running on bot.id' },
    })
    db.markDelivered('ex-nometa-botid', 1)

    assert.equal(db.getWork('ex-nometa-queued').apiMeta?.taskId, undefined)
    assert.equal(db.getWork('ex-nometa-queued').meta?.taskId, undefined)
    assert.equal(db.getWork('ex-nometa-running').apiMeta?.taskId, undefined)
    assert.equal(db.getWork('ex-nometa-running').meta?.taskId, undefined)
    assert.equal(db.getWork('ex-nometa-botid').apiMeta?.taskId, undefined)
    assert.equal(db.getWork('ex-nometa-botid').meta?.taskId, undefined)

    await rt.reconcileTasksAfterRestart()

    // Queued work was rebound to `sess-worker` strictly via `sessionId` fallback.
    const rebound = db.getWork('ex-nometa-queued')
    assert.equal(rebound.sessionId, 'sess-worker')
    assert.ok(['queued', 'running'].includes(rebound.status))

    // In-flight works (including one on retired `bot.id` session `'worker'`) were stopped and notified `fg:caller`.
    assert.equal(db.getWork('ex-nometa-running').status, 'stopped')
    assert.equal(db.getWork('ex-nometa-botid').status, 'stopped')
    assert.ok(db.listInbox('fg:caller').some(m => m.payload?.replyTo === 'ex-nometa-running'))
    assert.ok(db.listInbox('fg:caller').some(m => m.payload?.replyTo === 'ex-nometa-botid'))

    // Active legacy task sessions (including retired `bot.id`) were removed from live `chatOwners`/`taskOwners`.
    assert.equal(rt.chatOwners.has('sess-nometa-q'), false)
    assert.equal(rt.taskOwners.has('sess-nometa-q'), false)
    assert.equal(rt.pastOwners.get('sess-nometa-q')?.botId, 'worker')
    assert.equal(rt.chatOwners.has('worker'), false)
    assert.equal(rt.taskOwners.has('worker'), false)
    assert.equal(rt.pastOwners.get('worker')?.botId, 'worker')
  })

  it('degrades user steer to queue during a hidden peer delegation turn and prevents steerWaiters wake (P1 regression)', async () => {
    const home = makeHome('steer-hidden-peer')
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotId: 'chief',
      bots: {
        chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1, segments: [] },
      },
      rooms: {},
    }), 'utf8')

    const prompts = []
    const ctx = fakeContext()
    ctx.sessionController = {
      prompt: async (args) => { prompts.push(args) },
    }
    const rt = createRuntime(ctx, { home })
    disposers.push(() => ctx.dispose?.())
    await rt.load()

    // Simulate an active hidden peer delegation turn on Chief's chat session.
    rt.live.set('sess-chief', {
      turn: 1,
      info: { role: 'request', fromId: 'helper', exchangeId: 'ex-hidden-1', hidden: true },
      claimed: [{ role: 'request', fromId: 'helper', exchangeId: 'ex-hidden-1', hidden: true }],
    })
    assert.equal(rt.isHiddenBotWorkTurn('chief', rt.live.get('sess-chief').info), true)

    // User sends mode: 'steer' (e.g. IM /steer) -> must degrade cleanly to 'queue' so it never enters the hidden peer turn.
    await rt.sendUser({
      sessionId: 'chief',
      content: [{ type: 'text', text: 'User private message' }],
      mode: 'steer',
    })
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].mode, 'queue', 'user steer must degrade to queue while hidden peer delegation runs')

    // Clear hidden peer turn -> normal foreground user turn still accepts mode: 'steer'.
    rt.live.set('sess-chief', { turn: 2, info: undefined, claimed: [] })
    await rt.sendUser({
      sessionId: 'chief',
      content: [{ type: 'text', text: 'Steer normal turn' }],
      mode: 'steer',
    })
    assert.equal(prompts.length, 2)
    assert.equal(prompts[1].mode, 'steer')
  })
})
