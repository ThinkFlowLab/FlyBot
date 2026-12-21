import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { fakeContext } from './fake-ctx.js'
import { afterRound, loopTurn } from './relay-rows.js'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const seed = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Admin', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Writer', sessionId: 'b', createdAt: 2 },
    c: { id: 'c', name: 'Tester', role: 'Tester', sessionId: 'c', createdAt: 3 },
    p: { id: 'p', name: 'SecretBot', role: 'Private', sessionId: 'p', private: true, createdAt: 4 },
  },
  rooms: {
    r1: {
      id: 'r1',
      name: 'Ops',
      members: ['a', 'b', 'c', 'p'],
      mode: 'admin',
      admin: 'a',
      named: true,
      sessions: { a: 'ga', b: 'gb', c: 'gc', p: 'gp' },
      log: [],
      seq: 0,
      seen: {},
    },
  },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

async function startHost(t, configure) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-delegations-'))
  const state = seed()
  const ctx = fakeContext()
  configure?.(state, ctx, home)
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const rt = createRuntime(ctx, { home })
  await rt.load()
  t.after(async () => {
    await ctx.dispose?.()
    rt.coordDb?.close?.()
    rmSync(home, { recursive: true, force: true })
  })
  return { rt, ctx, home }
}

async function startExternalHost(t) {
  const agents = new Map()
  const agent = (id) => {
    if (!agents.has(id)) {
      const nextTurn = []
      const nextStep = []
      const inbox = { nextTurn, nextStep, remove: id => [nextStep, nextTurn].some(list => {
        const i = list.findIndex(message => message.id === id)
        if (i === -1) return false
        list.splice(i, 1)
        return true
      }) }
      agents.set(id, { session: { id }, inbox, followup: message => nextTurn.push(message), steer: message => nextStep.push(message), cancel() {} })
    }
    return agents.get(id)
  }
  const { rt, ctx } = await startHost(t, (state, ctx) => {
    state.mainBotIds.push('d')
    state.bots.d = { id: 'd', name: 'Outside', role: 'Admin', sessionId: 'd', createdAt: 5 }
    Object.assign(ctx, {
      llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
      workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
      sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async id => ({ agent: agent(id) }), selectModel: async () => {} },
      sessionTitle: { rename: async () => {} },
      sessions: { flush: async () => {} },
    })
  })
  let seq = 0
  let round = 0
  const emit = (id, type, data) => {
    const event = { type, seq: ++seq, data }
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, event)
    }
  }
  const tool = (name, args, id, extra) => rt.teamTools.find(tool => tool.name === name).execute(args, { agent: { id }, ...extra })
  const next = id => agent(id).inbox.nextStep[0] ?? agent(id).inbox.nextTurn[0]
  const post = (message, options) => tool('post_to_group', { group: 'Ops', message, ...options }, 'd')
  const run = (message = next('r1')) => {
    assert.ok(message, 'a group post was queued')
    agent('r1').inbox.remove(message.id)
    emit('r1', 'user/message', message)
    return tool('group_relay', {}, 'r1', { callId: `round-${++round}`, signal: new AbortController().signal })
      .then(value => afterRound(rt, 'r1', value))
  }
  const begin = id => {
    const message = next(id)
    assert.ok(message, `expected a delivery to ${id}`)
    agent(id).inbox.remove(message.id)
    emit(id, 'turn/start', { turn: 1 })
    emit(id, 'user/message', message)
  }
  const finish = (id, reply) => {
    if (typeof reply === 'string') emit(id, 'assistant/message', { message: { content: [{ type: 'text', text: reply }] } })
    const reason = typeof reply === 'string' ? { kind: 'completed' } : reply
    emit(id, 'turn/end', { turn: 1, reason })
  }
  return { rt, tool, next, post, run, begin, finish }
}

const waitFor = async (ready) => {
  for (let i = 0; i < 200; i += 1) {
    if (ready()) return
    await loopTurn()
  }
  assert.fail('Timed out waiting for group delivery')
}

for (const report_back of [true, false]) {
  test(`named external requests project each admitted target (report_back: ${report_back})`, async (t) => {
    const host = await startExternalHost(t)
    const { rt } = host
    await host.post('@Writer @Tester Review the release notes.', { report_back })
    const round = host.run()
    await waitFor(() => host.next('gb') && host.next('gc'))
    const running = rt.roomDelegationsView().r1
    assert.deepEqual(running.map(row => [row.botId, row.status]).sort(), [['b', 'running'], ['c', 'running']])
    for (const row of running) assert.deepEqual(Object.keys(row).sort(), ['botId', 'id', 'startedAt', 'status'])

    for (const [sid, reply] of [['gb', 'Draft reviewed.'], ['gc', 'Checks passed.']]) {
      host.begin(sid)
      host.finish(sid, reply)
    }
    await round
    const done = rt.roomDelegationsView().r1
    assert.deepEqual(done.map(row => row.id).sort(), running.map(row => row.id).sort())
    for (const [botId, reply] of [['b', 'Draft reviewed.'], ['c', 'Checks passed.']]) {
      const row = done.find(row => row.botId === botId)
      assert.equal(row.status, 'done')
      assert.ok(row.finishedAt >= row.startedAt)
      assert.equal(rt.groupRows('r1', 1).find(line => line.roomSeq === row.resultSeq)?.text, reply)
    }
    const reports = rt.coordDb.listWorks({ roomId: 'r1' }).filter(work => work.workId.startsWith('room-report:'))
    assert.equal(reports.length, report_back ? 1 : 0)
    assert.ok(reports.every(work => work.visibility !== 'room'))
  })
}

test('external request failure and group stop settle rows without jump targets', async (t) => {
  const host = await startExternalHost(t)
  const { rt } = host
  await host.post('@Writer @Tester Check the release.', { report_back: false })
  const round = host.run()
  await waitFor(() => host.next('gb') && host.next('gc'))
  host.begin('gb')
  host.begin('gc')
  host.finish('gb', { kind: 'error', error: { code: 'API_ERROR', message: 'Could not connect' } })
  await waitFor(() => rt.roomDelegationsView().r1.find(row => row.botId === 'b')?.status === 'failed')
  assert.equal(await rt.stopRoomWork('r1'), true)
  await round
  assert.deepEqual(rt.roomDelegationsView().r1.map(row => [row.botId, row.status, row.resultSeq]).sort(), [
    ['b', 'failed', undefined], ['c', 'stopped', undefined],
  ])
})

test('hot external named requests coexist with native delegations without duplication', async (t) => {
  const host = await startExternalHost(t)
  const { rt } = host
  const round = host.run({ content: [{ type: 'text', text: 'Start the release review.' }], source: { kind: 'user' } })
  await waitFor(() => host.next('ga'))
  host.begin('ga')
  await host.post('@Writer Review the release.', { report_back: true })
  await waitFor(() => host.next('gb'))
  host.begin('gb')
  await host.tool('delegate_work', { to: 'Tester', goal: 'Check the release notes.' }, 'gb')
  await waitFor(() => host.next('gc'))
  const visible = rt.roomDelegationsView().r1
  assert.deepEqual(visible.map(row => [row.botId, row.status]).sort(), [['b', 'running'], ['c', 'running']])
  assert.match(visible.find(row => row.botId === 'b').id, /^room-invite:/)
  assert.equal(rt.coordDb.getWork(visible.find(row => row.botId === 'c').id)?.meta.kind, 'room_call')
  await rt.stopRoomWork('r1')
  await round
})

async function yieldExternalInvite(t) {
  const host = await startExternalHost(t)
  const { rt } = host
  await host.post('@Writer Wait for the release input.', { report_back: true })
  const round = host.run()
  await waitFor(() => host.next('gb'))
  host.begin('gb')
  const [waiter] = rt.roomWaiters.values()
  waiter.resolve({ working: true })
  await round
  assert.equal(rt.roomDelegationsView().r1[0].status, 'running')
  return host
}

test('an external named request stays running after yielding and links one public late reply', async (t) => {
  const host = await yieldExternalInvite(t)
  const { rt } = host
  host.finish('gb', 'The release reply is ready.')
  await waitFor(() => host.next('r1'))
  const relay = host.next('r1')
  await host.run(relay)
  await waitFor(() => rt.roomDelegationsView().r1[0].status === 'done')
  const [row] = rt.roomDelegationsView().r1
  assert.ok(Number.isInteger(row.resultSeq))
  assert.equal(relay.source.logged, row.resultSeq)
  assert.equal(rt.groupRows('r1', row.resultSeq, row.resultSeq)[0]?.text, 'The release reply is ready.')
  assert.equal(rt.ledger.records('group-r1').filter(record => record.text === 'The release reply is ready.').length, 1)
  await waitFor(() => host.next('d'))
  assert.match(host.next('d').content[0].text, /Writer: The release reply is ready\./)
})

test('a changes-only late reply has a public result anchor', async (t) => {
  const host = await yieldExternalInvite(t)
  const { rt } = host
  const changes = { sessionId: 'gb', turn: 1, files: [{ path: 'notes.md', status: 'modified' }] }
  rt.turnChanges = async () => changes
  host.finish('gb', '[PASS]')
  await waitFor(() => host.next('r1'))
  const relay = host.next('r1')
  await host.run(relay)
  await waitFor(() => rt.roomDelegationsView().r1[0].status === 'done')
  const [{ resultSeq }] = rt.roomDelegationsView().r1
  assert.ok(Number.isInteger(resultSeq))
  assert.equal(relay.source.logged, resultSeq)
  const [result] = rt.groupRows('r1', resultSeq, resultSeq)
  assert.equal(result.roomSeq, resultSeq)
  assert.deepEqual(result.changes, changes)
})

test('an in-round or late pass completes an external invite without a result anchor', async (t) => {
  const host = await startExternalHost(t)
  const { rt } = host
  await host.post('@Writer Check the release.', { report_back: false })
  const round = host.run()
  await waitFor(() => host.next('gb'))
  host.begin('gb')
  host.finish('gb', '[PASS]')
  await round
  assert.equal(rt.roomDelegationsView().r1[0].status, 'done')
  assert.equal(rt.roomDelegationsView().r1[0].resultSeq, undefined)

  const late = await yieldExternalInvite(t)
  late.finish('gb', '[PASS]')
  await waitFor(() => late.rt.roomDelegationsView().r1[0].status !== 'running')
  assert.equal(late.rt.roomDelegationsView().r1[0].status, 'done')
  assert.equal(late.rt.roomDelegationsView().r1[0].resultSeq, undefined)
})

test('a late reply the ledger refuses fails the external invite', async (t) => {
  const host = await yieldExternalInvite(t)
  const { rt } = host
  const append = rt.ledger.append.bind(rt.ledger)
  const reply = 'The release reply cannot be saved.'
  t.mock.method(rt.ledger, 'append', (book, record) => {
    if (book === 'group-r1' && record.text === reply) throw new Error('Ledger unavailable')
    return append(book, record)
  })
  host.finish('gb', reply)
  await waitFor(() => rt.roomDelegationsView().r1[0].status !== 'running')
  assert.equal(rt.roomDelegationsView().r1[0].status, 'failed')
  assert.equal(rt.roomDelegationsView().r1[0].resultSeq, undefined)
})

test('an external invite stops when its member leaves before the late reply', async (t) => {
  const host = await yieldExternalInvite(t)
  const { rt } = host
  const room = rt.roomOf('r1')
  room.members = room.members.filter(id => id !== 'b')
  host.finish('gb', 'This reply should not land.')
  await waitFor(() => rt.roomDelegationsView().r1[0].status === 'stopped')
  assert.equal(rt.roomDelegationsView().r1[0].resultSeq, undefined)
  assert.equal(host.next('r1'), undefined)
})

test('startup stops orphaned external invites, and room stop catches untracked rows', async (t) => {
  const { rt } = await startHost(t, (_state, _ctx, home) => {
    const db = openCoordinationDb({ home })
    db.addExternalGroupInvite('r1', 1, 'a', 'b')
    db.addExternalGroupInvite('r1', 2, 'a', 'c')
    db.settleExternalGroupInvite('r1', 2, 'c', 'done', 3)
    db.close()
  })
  const db = rt.coordDb
  const list = (roomId, active) => db.listExternalGroupInvites(roomId, { active, limit: 10 })
  assert.deepEqual(list('r1', true), [])
  assert.equal(list('r1', false).find(row => row.postSeq === 1).status, 'stopped')
  db.addExternalGroupInvite('r1', 1, 'a', 'b')
  db.addExternalGroupInvite('r1', 2, 'a', 'c')
  db.addExternalGroupInvite('r2', 1, 'a', 'b')
  assert.deepEqual(list('r1', true).map(row => row.postSeq), [1])
  await rt.stopRoomWork('r1')
  assert.deepEqual(list('r1', true), [])
  assert.equal(list('r1', false).find(row => row.postSeq === 2).resultSeq, 3)
  assert.equal(list('r2', true)[0].status, 'running')
})

test('notices, unnamed requests and private invite targets never appear in the group delegations', async (t) => {
  const host = await startExternalHost(t)
  await host.post('@Writer FYI.', { intent: 'notice' })
  await host.run()
  await host.post('Open discussion.', { intent: 'request', report_back: false })
  const round = host.run()
  await waitFor(() => host.next('ga'))
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await round
  await host.post('@SecretBot Check privately.', { report_back: false })
  const privateRound = host.run()
  await waitFor(() => host.next('gp'))
  host.begin('gp')
  host.finish('gp', '[PASS]')
  await privateRound
  assert.deepEqual(host.rt.roomDelegationsView(), {})
})

const all = (tree, match, out = []) => {
  if (Array.isArray(tree)) {
    for (const child of tree) all(child, match, out)
    return out
  }
  if (!tree || typeof tree !== 'object') return out
  if (match(tree)) out.push(tree)
  all(tree.children ?? [], match, out)
  return out
}

const textOf = (tree) => {
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree)
  if (Array.isArray(tree)) return tree.map(textOf).join('')
  if (!tree || typeof tree !== 'object') return ''
  return textOf(tree.children ?? [])
}

async function loadDelegationsComponent() {
  const code = await loadClientBundle("export { GroupDelegations } from './src/client/group-delegations.js'")
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, () => harness.React)
  return { harness, ...mod.exports }
}

test('roomDelegationsView projects only room-visible active and recent settled call works with verified resultSeq', async (t) => {
  const { rt } = await startHost(t)
  const db = rt.coordDb
  assert.ok(db, 'coordination db should be open')

  // Write visible group posts and a notice into the group's ledger.
  rt.ledger.open('group-r1')
  rt.ledger.append('group-r1', { seq: 10, botId: 'b', who: 'Writer', text: 'Draft is ready.', time: 10_000 })
  rt.ledger.append('group-r1', { seq: 11, botId: 'c', who: 'Tester', text: 'Checks passed.', time: 11_000 })
  rt.ledger.append('group-r1', { seq: 12, kind: 'notice', reason: 'failed', botId: 'c', text: 'Failed notice', time: 12_000 })

  // Internal caller anchor — must be excluded.
  db.createWork({
    workId: 'caller-1',
    kind: 'room_work',
    botId: 'a',
    roomId: 'r1',
    originKind: 'group',
    visibility: 'room',
    status: 'waiting',
    title: 'secret caller title',
    meta: { kind: 'room_caller' },
  })

  // Chain anchor — must be excluded.
  db.createWork({
    workId: 'chain-1',
    kind: 'room_work',
    botId: 'a',
    roomId: 'r1',
    originKind: 'group',
    visibility: 'room',
    status: 'running',
    title: 'chain anchor',
    meta: { kind: 'room_chain' },
  })

  // Report work — must be excluded.
  db.createWork({
    workId: 'room-report:r1:b',
    kind: 'room_work',
    botId: 'b',
    roomId: 'r1',
    originKind: 'group',
    visibility: 'room',
    status: 'running',
    meta: { kind: 'room_report' },
  })

  // Private target Bot work — must be excluded.
  db.createWork({
    workId: 'priv-target',
    kind: 'room_work',
    botId: 'p',
    roomId: 'r1',
    originKind: 'group',
    visibility: 'room',
    status: 'running',
    meta: { kind: 'room_call', callerBotId: 'a' },
  })

  // Private caller Bot work — must be excluded.
  db.createWork({
    workId: 'priv-caller',
    kind: 'room_work',
    botId: 'b',
    roomId: 'r1',
    originKind: 'group',
    visibility: 'room',
    status: 'running',
    meta: { kind: 'room_call', callerBotId: 'p' },
  })

  // Visibility private / privacyScoped work — must be excluded.
  db.createWork({
    workId: 'priv-scope',
    kind: 'room_work',
    botId: 'b',
    roomId: 'r1',
    originKind: 'group',
    visibility: 'private',
    privacyScoped: true,
    status: 'running',
    meta: { kind: 'room_call', callerBotId: 'a' },
  })

  // Visibility private on its own (no privacyScoped) — must be excluded too.
  db.createWork({
    workId: 'priv-visibility-only',
    kind: 'room_work',
    botId: 'b',
    roomId: 'r1',
    originKind: 'group',
    visibility: 'private',
    status: 'running',
    meta: { kind: 'room_call', callerBotId: 'a' },
  })

  // A private Bot's own work — must be excluded.
  db.createWork({
    workId: 'priv-bot-own',
    kind: 'room_work',
    botId: 'p',
    roomId: 'r1',
    originKind: 'group',
    visibility: 'room',
    status: 'running',
    meta: { kind: 'room_call', callerBotId: 'a' },
  })

  // Dedup work — must be excluded.
  db.createWork({
    workId: 'dedup-1',
    kind: 'room_work',
    botId: 'b',
    roomId: 'r1',
    originKind: 'request_dedup',
    visibility: 'room',
    status: 'running',
    meta: { kind: 'room_call', callerBotId: 'a' },
  })

  // Active visible call work (running).
  db.createWork({
    workId: 'call-active',
    kind: 'room_work',
    botId: 'b',
    roomId: 'r1',
    originKind: 'group',
    visibility: 'room',
    status: 'running',
    title: 'Private goal payload should not leak',
    meta: { kind: 'room_call', callerBotId: 'a', goalKey: 'secret-goal' },
  })

  // Settled visible call work with a valid visible group result (G10 by Writer 'b').
  db.createWork({
    workId: 'call-done-valid',
    kind: 'room_work',
    botId: 'b',
    roomId: 'r1',
    originKind: 'group',
    visibility: 'room',
    status: 'running',
    title: 'Another private prompt',
    meta: { kind: 'room_call', callerBotId: 'a' },
  })
  db.settleWork({
    workId: 'call-done-valid',
    outcome: 'done',
    force: true,
    summary: 'Sensitive summary should not leak',
    resultRef: 'G10',
  })

  // Settled visible call work whose resultRef points to a notice line (G12) — resultSeq must be omitted.
  db.createWork({
    workId: 'call-failed-notice',
    kind: 'room_work',
    botId: 'c',
    roomId: 'r1',
    originKind: 'group',
    visibility: 'room',
    status: 'running',
    meta: { kind: 'room_call', callerBotId: 'a' },
  })
  db.settleWork({
    workId: 'call-failed-notice',
    outcome: 'failed',
    force: true,
    resultRef: 'G12',
  })

  // Settled visible call work whose resultRef points to another Bot's post (G10 is Writer 'b', not Tester 'c') — resultSeq must be omitted.
  db.createWork({
    workId: 'call-done-wrong-bot',
    kind: 'room_work',
    botId: 'c',
    roomId: 'r1',
    originKind: 'group',
    visibility: 'room',
    status: 'running',
    meta: { kind: 'room_call', callerBotId: 'a' },
  })
  db.settleWork({
    workId: 'call-done-wrong-bot',
    outcome: 'done',
    force: true,
    resultRef: 'G10',
  })

  const view = rt.roomDelegationsView()
  const rows = view.r1
  assert.ok(Array.isArray(rows))
  assert.equal(rows.length, 4)

  // Active row comes first.
  assert.equal(rows[0].id, 'call-active')
  assert.equal(rows[0].botId, 'b')
  assert.equal(rows[0].status, 'running')
  assert.equal('title' in rows[0], false)
  assert.equal('resultSummary' in rows[0], false)
  assert.equal('meta' in rows[0], false)
  assert.equal('finishedAt' in rows[0], false)
  assert.equal('resultSeq' in rows[0], false)

  const byId = Object.fromEntries(rows.map(row => [row.id, row]))
  assert.equal(byId['call-done-valid'].status, 'done')
  assert.equal(byId['call-done-valid'].resultSeq, 10)
  assert.equal(typeof byId['call-done-valid'].finishedAt, 'number')
  assert.equal('title' in byId['call-done-valid'], false)
  assert.equal('resultSummary' in byId['call-done-valid'], false)

  assert.equal(byId['call-failed-notice'].status, 'failed')
  assert.equal('resultSeq' in byId['call-failed-notice'], false)

  assert.equal(byId['call-done-wrong-bot'].status, 'done')
  assert.equal('resultSeq' in byId['call-done-wrong-bot'], false)

  // The private cases are hidden by the visibility and private-Bot checks alone; the removed
  // `rt.privacy?.isPrivacyScopedWork` branch never decided anything here.
  assert.equal(byId['priv-scope'], undefined, 'a private, privacy-scoped work stays out')
  assert.equal(byId['priv-visibility-only'], undefined, 'visibility private alone keeps it out')
  assert.equal(byId['priv-bot-own'], undefined, "a private Bot's own work stays out")
})

test('roomDelegationsView caps recent settled rows at 12 per room', async (t) => {
  const { rt } = await startHost(t)
  const db = rt.coordDb
  for (let i = 1; i <= 15; i += 1) {
    const id = `settled-${String(i).padStart(2, '0')}`
    db.createWork({
      workId: id,
      kind: 'room_work',
      botId: 'b',
      roomId: 'r1',
      originKind: 'group',
      visibility: 'room',
      status: 'running',
      meta: { kind: 'room_call', callerBotId: 'a' },
    })
    db.settleWork({ workId: id, outcome: 'done', force: true })
  }
  const rows = rt.roomDelegationsView().r1
  assert.equal(rows.length, 12)
})

test('GroupDelegations renders read-only rows, jumps to visible results, and toggles long settled lists', async () => {
  const { harness, GroupDelegations } = await loadDelegationsComponent()
  const roster = {
    byId: {
      b: { id: 'b', name: 'Writer', color: 'blue' },
      c: { id: 'c', name: 'Tester', color: 'green' },
    },
  }
  const room = { id: 'r1', sessionId: 'r1-part-2', ownParts: ['r1-part-1'], name: 'Ops', members: ['b', 'c'] }
  const opened = []
  const actions = {
    openSession: (id, target) => opened.push({ id, target }),
    closeOverlay: () => {},
  }

  const render = props => harness.render(harness.React.createElement(GroupDelegations, props))

  // Empty room renders nothing.
  const emptyTree = render({
    room,
    roster,
    actions,
    useWork: select => select({ delegations: {} }),
  })
  assert.equal(emptyTree, null)

  // Active + 6 settled rows: shows active + 5 settled initially, plus a Show all toggle.
  const now = Date.now()
  const entries = [
    { id: 'w-active', botId: 'b', status: 'running', startedAt: now - 15_000 },
    { id: 'w-done-1', botId: 'c', status: 'done', startedAt: now - 90_000, finishedAt: now - 60_000, resultSeq: 42 },
    { id: 'w-done-2', botId: 'b', status: 'failed', startedAt: now - 80_000, finishedAt: now - 70_000 },
    { id: 'w-done-3', botId: 'b', status: 'stopped', startedAt: now - 70_000, finishedAt: now - 65_000 },
    { id: 'w-done-4', botId: 'c', status: 'done', startedAt: now - 60_000, finishedAt: now - 55_000 },
    { id: 'w-done-5', botId: 'c', status: 'done', startedAt: now - 50_000, finishedAt: now - 45_000 },
    { id: 'w-done-6', botId: 'b', status: 'done', startedAt: now - 40_000, finishedAt: now - 35_000 },
  ]
  const tree = render({
    room,
    roster,
    actions,
    useWork: select => select({ delegations: { r1: entries } }),
  })

  const items = all(tree, node => node.props?.className === 'bt-delegation')
  assert.equal(items.length, 6) // 1 active + 5 recent settled

  const countBadge = all(tree, node => node.props?.className === 'bt-delegations-count')
  assert.equal(countBadge.length, 1)
  assert.equal(textOf(countBadge[0]), '1')

  // Strictly read-only: only result-link and Show-all buttons exist (no stop/cancel/steps).
  const buttons = all(tree, node => node.type === 'button')
  assert.deepEqual(buttons.map(btn => textOf(btn)), ['View result', 'Show all (6)'])

  // Clicking View result jumps to the room's current session at line:42, including earlier room parts.
  buttons[0].props.onClick()
  assert.deepEqual(opened, [{
    id: 'r1-part-2',
    target: {
      group: true,
      role: 'response',
      messageId: 'line:42',
      sessionIds: ['r1-part-2', 'r1', 'r1-part-1'],
    },
  }])

  // Clicking Show all (6) expands to all 7 rows (1 active + 6 settled).
  buttons[1].props.onClick()
  const expanded = render({
    room,
    roster,
    actions,
    useWork: select => select({ delegations: { r1: entries } }),
  })
  assert.equal(all(expanded, node => node.props?.className === 'bt-delegation').length, 7)
  const toggleBtn = all(expanded, node => node.props?.className === 'bt-more')[0]
  assert.equal(textOf(toggleBtn), 'Show less')
  harness.unmount()
})

test('View result closes the covering panel while keeping wide and DSH layouts intact', async (t) => {
  const { harness, GroupDelegations } = await loadDelegationsComponent()
  const original = globalThis.document
  t.after(() => {
    if (original === undefined) delete globalThis.document
    else globalThis.document = original
    harness.unmount()
  })
  const room = { id: 'r1', sessionId: 'r1-current', ownParts: ['r1-old'] }
  const roster = { byId: { b: { id: 'b', name: 'Writer', color: 'blue' } } }
  const entries = [{ id: 'work', botId: 'b', status: 'done', resultSeq: 42 }]
  for (const scenario of [
    { name: 'desktop overlay', selectors: ['.bt-panel[data-overlay]'], expected: ['open', 'panel'] },
    { name: 'wide desktop', selectors: ['.bt-panel'], expected: ['open'] },
    { name: 'DSH fullscreen', selectors: ['[data-rightbar-fullscreen]'], expected: ['open', 'overlay'] },
  ]) {
    globalThis.document = { querySelector: selector => scenario.selectors.includes(selector) ? {} : null }
    const calls = []
    const actions = {
      openSession: () => calls.push('open'),
      closePanel: () => calls.push('panel'),
      closeOverlay: () => calls.push('overlay'),
    }
    const tree = harness.render(harness.React.createElement(GroupDelegations, {
      room, roster, actions, useWork: select => select({ delegations: { r1: entries } }),
    }))
    const [button] = all(tree, node => node.type === 'button' && textOf(node) === 'View result')
    assert.ok(button, scenario.name)
    button.props.onClick()
    assert.deepEqual(calls, scenario.expected, scenario.name)
  }
})
