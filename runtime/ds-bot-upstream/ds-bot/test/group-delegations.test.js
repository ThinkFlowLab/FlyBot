import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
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

async function startHost(t) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-delegations-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed()))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home })
  await rt.load()
  t.after(async () => {
    await ctx.dispose?.()
    rt.coordDb?.close?.()
    rmSync(home, { recursive: true, force: true })
  })
  return { rt, ctx, home }
}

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
