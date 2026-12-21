import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { createRealDshWebHost } from './web-dm-send-durability-helpers.js'

async function setup(t) {
  const host = await createRealDshWebHost(t)
  const roster = (await host.postBot('state', {})).body.value
  const bot = roster.bots.find(b => b.id === roster.mainBotId)
  return { host, bot, db: host.rt.coordDb }
}

function pendingWait(db, bot, id) {
  const { workId } = db.ensureForegroundWork({ botId: bot.id, sessionId: bot.sessionId }).work
  db.addWait({
    workId, kind: 'secret', targetId: `secret:${id}`, waitId: `wt_legacy_sec_${bot.id}_${id}`,
    meta: { migratedFrom: 'state.secretRequests' },
  })
  db.parkWaiting(workId)
  return workId
}

async function newPart(host, bot) {
  return (await host.postBot('new-part', { botId: bot.id, sessionId: bot.sessionId, manual: true, clean: true })).body
}

async function duplicateRequest(t) {
  const { host, bot, db } = await setup(t)
  const { rt } = host
  const { agent } = await host.root.sessionController.resolveAgent(bot.sessionId)
  const tool = rt.teamTools.find(item => item.name === 'request_secret')
  const ask = async () => {
    await tool.execute({ name: 'EXAMPLE', purpose: 'Test cancellation' }, { agent })
    return rt.state.secretRequests[bot.id].find(req => req.status === 'pending').id
  }
  // A migrated profile can have the same target on two works, never twice on one work.
  const task = db.createWork({ botId: bot.id, kind: 'task', sessionId: bot.sessionId, status: 'running' }).work
  const id = await ask()
  db.parkWaiting(task.workId)
  const fg = pendingWait(db, bot, id)
  const open = () => db.listWaits({ kind: 'secret', targetId: `secret:${id}`, status: 'open' })
  assert.equal(open().length, 2)
  rt.deliver = async () => ({ ok: true })
  return { host, bot, db, task, fg, id, open, ask }
}

test('cancel closes both secret waits and releases manual new-part (#4054)', async t => {
  const { host, bot, db, task, fg, id, open } = await duplicateRequest(t)
  assert.match((await newPart(host, bot)).error.message, /Wait for the current turn/)
  assert.equal((await host.postBot('secret-cancel', { requestId: id })).body.ok, true)
  t.diagnostic(`after cancel: open=${open().length}, foreground=${db.getWork(fg).status}`)
  const moved = await newPart(host, bot)
  assert.equal(moved.ok, true, moved.error?.message)
  assert.notEqual(moved.value.sessionId, bot.sessionId)
  assert.equal(open().length, 0)
  assert.equal(db.getWork(fg).status, 'idle')
  assert.equal(db.getWork(task.workId).status, 'idle')
  const fgAnswers = db.listInbox(fg, { kind: 'answer' })
  assert.equal(fgAnswers.length, 1)
  assert.ok(fgAnswers[0].readAt != null)
  assert.equal(db.listInbox(task.workId, { kind: 'answer' }).length, 0)
})

test('failed delivery queues answer on foreground and keeps empty duplicate task idle (#4054)', async t => {
  const { host, db, task, fg, id, open } = await duplicateRequest(t)
  // An unread silent note on the duplicate task must not trigger a wake either.
  db.receiveMessage({ workId: task.workId, kind: 'note', bodyPreview: 'fyi', wake: false })
  const wakes = []
  host.rt.deliver = async () => { throw new Error('delivery unavailable') }
  host.rt.kickScheduler = ({ workId } = {}) => { if (workId) wakes.push(workId) }
  assert.equal((await host.postBot('secret-cancel', { requestId: id })).body.ok, true)
  assert.equal(open().length, 0)
  assert.deepEqual(wakes, [fg])
  assert.equal(db.getWork(task.workId).status, 'idle')
  assert.equal(db.listInbox(fg, { unreadOnly: true, kind: 'answer' }).length, 1)
  assert.equal(db.listInbox(task.workId, { unreadOnly: true, kind: 'answer' }).length, 0)
})

test('failed delivery still wakes a duplicate task that has unread non-note inbox messages (#4054)', async t => {
  const { host, db, task, fg, id, open } = await duplicateRequest(t)
  db.receiveMessage({ workId: task.workId, kind: 'revise', bodyPreview: 'follow up', wake: false })
  const wakes = []
  host.rt.deliver = async () => { throw new Error('delivery unavailable') }
  host.rt.kickScheduler = ({ workId } = {}) => { if (workId) wakes.push(workId) }
  assert.equal((await host.postBot('secret-cancel', { requestId: id })).body.ok, true)
  assert.equal(open().length, 0)
  assert.deepEqual(wakes.sort(), [fg, task.workId].sort())
  assert.equal(db.getWork(task.workId).status, 'queued')
  assert.equal(db.listInbox(fg, { unreadOnly: true, kind: 'answer' }).length, 1)
  assert.equal(db.listInbox(task.workId, { unreadOnly: true, kind: 'answer' }).length, 0)
})

test('superseding a secret request closes only the replaced waits (#4054)', async t => {
  const { db, id, open, ask } = await duplicateRequest(t)
  const next = await ask()
  assert.notEqual(next, id)
  assert.equal(db.listWaits({ status: 'open', targetId: `secret:${next}` }).length, 1)
  assert.equal(open().length, 0)
})

test('superseding a legacy card without id closes only that bot wait (#4054)', async t => {
  const { host, bot, db } = await setup(t)
  const other = (await host.postBot('create-bot', { name: 'Writer', role: 'Writer' })).body.value
  const fg = pendingWait(db, bot, 'LEGACY')
  const otherFg = pendingWait(db, other, 'LEGACY')
  host.rt.state.secretRequests = {
    [bot.id]: [{ name: 'LEGACY', status: 'pending' }],
    [other.id]: [{ name: 'LEGACY', status: 'pending' }],
  }
  host.rt.deliver = async () => ({ ok: true })

  const { agent } = await host.root.sessionController.resolveAgent(bot.sessionId)
  const tool = host.rt.teamTools.find(item => item.name === 'request_secret')
  await tool.execute({ name: 'LEGACY', purpose: 'Replace legacy card' }, { agent })

  const botCards = host.rt.state.secretRequests[bot.id]
  assert.equal(botCards[0].status, 'canceled')
  const replacement = botCards.find(req => req.status === 'pending')
  assert.ok(typeof replacement?.id === 'string' && replacement.id !== '')
  assert.deepEqual(
    db.listWaits({ kind: 'secret', targetId: 'secret:LEGACY', status: 'open' }).map(w => w.workId),
    [otherFg],
  )
  assert.equal(db.getWork(otherFg).status, 'waiting')

  assert.equal((await host.postBot('secret-cancel', { requestId: replacement.id })).body.ok, true)
  assert.equal(db.getWork(fg).status, 'idle')
  const moved = await newPart(host, bot)
  assert.equal(moved.ok, true, moved.error?.message)
  assert.deepEqual(
    db.listWaits({ kind: 'secret', targetId: 'secret:LEGACY', status: 'open' }).map(w => w.workId),
    [otherFg],
  )
  assert.equal(db.getWork(otherFg).status, 'waiting')
})

test('reconciling a legacy card without id via settings save closes only that bot wait (#4054)', async t => {
  const { host, bot, db } = await setup(t)
  const other = (await host.postBot('create-bot', { name: 'Writer', role: 'Writer' })).body.value
  const fg = pendingWait(db, bot, 'LEGACY')
  const otherFg = pendingWait(db, other, 'LEGACY')
  host.rt.state.secretRequests = {
    [bot.id]: [{ name: 'LEGACY', status: 'pending' }],
    [other.id]: [{ name: 'LEGACY', status: 'pending' }],
  }
  host.rt.deliver = async () => ({ ok: true })

  const saved = (await host.postBot('secret-set', {
    name: 'LEGACY',
    value: 'legacy-secret-value',
    scope: [bot.id],
  })).body
  assert.equal(saved.ok, true, saved.error?.message)
  assert.equal(host.rt.state.secretRequests[bot.id][0].status, 'saved')
  assert.equal(host.rt.state.secretRequests[other.id][0].status, 'pending')
  assert.deepEqual(
    db.listWaits({ kind: 'secret', targetId: 'secret:LEGACY', status: 'open' }).map(w => w.workId),
    [otherFg],
  )
  assert.equal(db.getWork(fg).status, 'idle')
  assert.equal(db.getWork(otherFg).status, 'waiting')
  assert.equal(db.listInbox(fg, { kind: 'answer' }).length, 1)
  assert.equal(db.listInbox(otherFg, { kind: 'answer' }).length, 0)

  const moved = await newPart(host, bot)
  assert.equal(moved.ok, true, moved.error?.message)
  assert.match((await newPart(host, other)).error.message, /Wait for the current turn/)
})

test('sweep repairs a legacy secret wait with a settled sibling (#4054)', t => {
  const db = openCoordinationDb({ path: ':memory:' })
  t.after(() => db.close())
  const task = db.createWork({ botId: 'a', kind: 'task' }).work
  db.addWait({ workId: task.workId, kind: 'secret', targetId: 'secret:old', waitId: 'wt_sec_old' })
  const fg = pendingWait(db, { id: 'a' }, 'old')
  const live = pendingWait(db, { id: 'b' }, 'live')
  db.resolveWait({ waitId: 'wt_sec_old', status: 'cancelled', wake: false })
  assert.equal(db.sweepStarvedWaitingWorks().cancelledWaits, 1)
  assert.equal(db.getWork(fg).status, 'idle')
  assert.equal(db.getWork(live).status, 'waiting')
  assert.deepEqual(db.listWaits({ status: 'open' }).map(w => w.targetId), ['secret:live'])
})

test('restart clears orphan secret waits but preserves pending cards and answers (#4054)', async t => {
  const { host, bot, db } = await setup(t)
  const other = (await host.postBot('create-bot', { name: 'Writer', role: 'Writer' })).body.value
  const fg = pendingWait(db, bot, 'gone')
  pendingWait(db, bot, 'settled')
  const live = pendingWait(db, other, 'live')
  pendingWait(db, other, 'answer')
  pendingWait(db, other, 'LEGACY')
  // Legacy cards without an ID can share a name across Bots.
  db.addWait({ workId: fg, kind: 'secret', targetId: 'secret:LEGACY', waitId: 'old-name' })
  db.resolveWait({ waitId: 'old-name', wake: false })
  host.rt.state.secretRequests = {
    [bot.id]: [{ id: 'settled', status: 'canceled' }],
    [other.id]: [{ id: 'live', status: 'pending' }, { id: 'answer', status: 'canceled', answerPending: true }, { name: 'LEGACY', status: 'pending' }],
  }
  await host.rt.save({ required: true })
  const baseDir = host.snapshotCrashDisk()
  await host.dispose()
  const restarted = await createRealDshWebHost(t, { baseDir })
  await restarted.rt.adoptLiveWork()
  const restored = restarted.rt.coordDb
  assert.equal(restored.getWork(fg).status, 'idle')
  assert.equal(restored.getWork(live).status, 'waiting')
  assert.deepEqual(restored.listWaits({ status: 'open', kind: 'secret' }).map(w => w.targetId).sort(), ['secret:LEGACY', 'secret:answer', 'secret:live'])
  const moved = await newPart(restarted, bot)
  assert.equal(moved.ok, true, moved.error?.message)
  assert.notEqual(moved.value.sessionId, bot.sessionId)
})
