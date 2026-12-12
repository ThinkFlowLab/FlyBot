// The inbox page drawn from a real host's answer: the host's list in three groups,
// every waiting item directly actionable as one flat card with no nested boxes, and
// answers going to the host through the client's real actions (team-actions.js).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSource } from '../src/client/sources.js'
import { teamActions } from '../src/client/team-actions.js'
import { openHost, team } from './inbox-team.js'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function load() {
  const code = await loadClientBundle("export { InboxPane, InboxEntry } from './src/client/inbox.js'\nexport { waitsOf } from './src/client/inbox-summary.js'")
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (id === 'react-dom' ? { createPortal: el => el } : harness.React))
  return { harness, ...mod.exports }
}

// A window and document for the listeners the cards add; it goes after what was drawn
// has unmounted.
function withDom() {
  const before = { window: globalThis.window, document: globalThis.document, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame }
  const noop = () => {}
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = noop
  const listens = { addEventListener: noop, removeEventListener: noop }
  globalThis.window = { ...listens, matchMedia: () => ({ matches: false, ...listens }) }
  globalThis.document = { ...listens, body: { dataset: {}, hasAttribute: () => false }, documentElement: { hasAttribute: () => false }, activeElement: null, querySelector: () => null, hasFocus: () => true }
  return () => Object.assign(globalThis, before)
}

const all = (tree, match, out = []) => {
  if (Array.isArray(tree)) { for (const child of tree) all(child, match, out); return out }
  if (!tree || typeof tree !== 'object') return out
  if (match(tree)) out.push(tree)
  all(tree.children ?? [], match, out)
  return out
}
const textOf = node => (node === null || node === undefined || typeof node === 'boolean' ? ''
  : typeof node !== 'object' ? String(node)
    : Array.isArray(node) ? node.map(textOf).join('') : textOf(node.children ?? []))
const hasClass = (node, name) => String(node.props?.className ?? '').split(/\s+/).includes(name)
const rows = tree => all(tree, node => hasClass(node, 'bt-ib-row'))
const rowOf = (tree, id) => all(tree, node => hasClass(node, 'bt-ib-row') && node.props['data-item-id'] === id)[0]
const button = (tree, label) => all(tree, node => node.type === 'button' && textOf(node) === label)[0]

// The page over a real host: the roster is the host's state answer, the actions the
// client's own, each request going to that host.
async function openPage(t, state) {
  const restore = withDom()
  const host = openHost(t, state)
  await host.rt.load()
  const page = await load()
  const read = async () => {
    const answer = await host.call('state', {})
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const value = answer.value
    return {
      ...value,
      byId: Object.fromEntries(value.bots.map(bot => [bot.id, bot])),
      roomsById: Object.fromEntries(value.rooms.map(room => [room.id, room])),
    }
  }
  const roster = createSource(await read())
  const ui = createSource({ inbox: true })
  const opened = []
  const call = async (endpoint, payload) => {
    const answer = await host.call(endpoint, payload)
    if (answer.ok !== true) throw new Error(answer.error?.message ?? endpoint)
    return answer.value
  }
  const actions = {
    ...teamActions({ call, after: async promise => { const value = await promise; roster.set(await read()); return value }, partFor: id => id, roster, ui, live: createSource({}), cards: createSource({}), heldCards: createSource({}) }),
    openSession: id => opened.push(id),
    reportError: (error) => { throw error },
  }
  const completions = createSource({})
  const draw = () => {
    const snap = roster.getSnapshot()
    return page.harness.render(page.harness.React.createElement(page.InboxPane, {
      paneLeft: 280, roster: snap, actions,
      useWork: pick => pick(snap.work), useComputer: pick => pick(snap.computerLive),
      useBrowserHolds: pick => pick(snap.browserHolds ?? {}), useSessionStatus: pick => pick(new Map()),
      useBotCompletions: pick => pick(completions.getSnapshot()),
    }))
  }
  t.after(() => { page.harness.unmount(); restore() })
  const refresh = async () => roster.set(await read())
  return { ...host, page, roster, ui, actions, opened, completions, draw, refresh }
}

test('the page shows the host\'s list in its three groups, directly actionable without expanding', async (t) => {
  const { draw } = await openPage(t)
  const tree = draw()
  const sections = all(tree, node => hasClass(node, 'bt-ib-sec'))
  assert.deepEqual(sections.map(section => textOf(all(section, node => node.type === 'h3')[0])), ['Your call6', 'Needs a fix2'])
  assert.deepEqual(rows(tree).map(row => row.props['data-item-id']), [
    'connector:con-1', 'secret:sec-1', 'question:q-own', 'question:q-group', 'goal:goal-1', 'mail:mail-1',
    'room-paused:desk', 'blocked:coder',
  ])
  const headerOf = (id) => {
    const row = rowOf(tree, id)
    return [
      textOf(all(row, node => hasClass(node, 'bt-ib-name'))[0]),
      textOf(all(row, node => hasClass(node, 'bt-ib-kind'))[0]),
    ].join(' | ')
  }
  assert.equal(headerOf('question:q-group'), 'Writer · Desk | Question')
  assert.equal(headerOf('secret:sec-1'), 'Writer | Secret')
  assert.equal(headerOf('mail:mail-1'), 'Chief | Email')
  assert.equal(headerOf('room-paused:desk'), 'Desk | Paused')
  assert.equal(rowOf(tree, 'paused:work-1'), undefined)
  assert.equal(headerOf('blocked:coder'), 'Coder | Stopped')
  // Every item's own card or action is already rendered directly in the list.
  assert.match(textOf(rowOf(tree, 'question:q-group')), /Which branch\?/)
  assert.match(textOf(rowOf(tree, 'secret:sec-1')), /XHS_COOKIE/)
  assert.match(textOf(rowOf(tree, 'room-paused:desk')), /Paused after 40 relays/)
  assert.match(textOf(rowOf(tree, 'blocked:coder')), /RATE_LIMIT 429/)
  assert.ok(button(rowOf(tree, 'question:q-group'), 'Open in chat'))
  // The tabs count what waits; the filter pills list every Bot and group something waits in.
  const tabBar = all(tree, node => hasClass(node, 'bt-ib-seg'))[0]
  assert.deepEqual(all(tabBar, node => node.type === 'button' && node.props['aria-pressed'] !== undefined).map(textOf), ['Waiting for you8', 'New replies'])
  assert.deepEqual(all(tree, node => hasClass(node, 'bt-ib-pill')).map(textOf), ['All', 'Chief', 'Writer', 'Desk', 'Coder'])
})

test('group failures open the group and Retry forwards the member Session', async (t) => {
  const state = team()
  state.bots.writer.blocked = { code: 'LOCAL_AGENT_ERROR', at: 50, roomId: 'desk', sessionId: 'desk-writer' }
  delete state.questions.writer
  delete state.secretRequests.writer
  const { rt, page, roster, draw, opened } = await openPage(t, state)
  const delivered = []
  rt.deliver = async target => { delivered.push([target.toId, target.roomId, target.sessionId]) }
  const row = rowOf(draw(), 'blocked:writer')
  assert.ok(row)
  const snap = roster.getSnapshot()
  assert.equal(page.waitsOf({ inbox: { items: snap.inbox.items.filter(item => item.kind === 'blocked') } }, { botId: 'writer' }).any, false)
  assert.equal(page.waitsOf(snap, { roomId: 'desk' }).any, true)
  button(row, 'Open in chat').props.onClick()
  assert.deepEqual(opened, ['desk'])
  button(row, 'Retry').props.onClick()
  for (let i = 0; i < 100 && delivered.length === 0; i += 1) await sleep(5)
  assert.deepEqual(delivered, [['writer', 'desk', 'desk-writer']])
})

test('dismissing a blocked item clears it from Inbox, updates the badge, and batch Dismiss all appears for 2+ blocked items', async (t) => {
  const { draw, rt, roster, refresh } = await openPage(t)
  assert.equal(roster.getSnapshot().inbox.count, 8)
  let tree = draw()
  const blockedRow = rowOf(tree, 'blocked:coder')
  assert.ok(button(blockedRow, 'Dismiss'), 'blocked card renders a Dismiss button')
  assert.ok(button(blockedRow, 'Retry'), 'blocked card keeps its Retry button')
  assert.equal(button(tree, 'Dismiss all'), undefined, 'Dismiss all stays hidden for a single blocked item')

  // Clicking Dismiss clears blocked:coder immediately in host & client roster.
  button(blockedRow, 'Dismiss').props.onClick()
  for (let tries = 0; roster.getSnapshot().inbox.items.some(item => item.id === 'blocked:coder'); tries += 1) {
    assert.ok(tries < 200, 'the client roster settled the dismissed blocked item')
    await sleep(10)
  }
  assert.equal(rt.state.bots.coder.blocked, undefined)
  assert.equal(roster.getSnapshot().inbox.count, 7)
  tree = draw()
  tree = draw()
  assert.equal(rowOf(tree, 'blocked:coder')?.props['data-gone'], true)
  assert.match(textOf(rowOf(tree, 'blocked:coder')), /Handled/)

  // When 2+ Bots are blocked, Dismiss all appears in the Needs a fix header and clears only blocked items.
  rt.state.bots.coder.blocked = { code: 'LOCAL_AGENT_ERROR', provider: 'codex', at: 110 }
  rt.state.bots.writer.blocked = { code: 'QUOTA', status: 402, provider: 'deepseek', at: 120 }
  await rt.save()
  await refresh()
  tree = draw()
  const sections = all(tree, node => hasClass(node, 'bt-ib-sec'))
  assert.deepEqual(sections.map(section => textOf(all(section, node => node.type === 'h3')[0])), ['Your call6', 'Needs a fix3'])
  const dismissAllBtn = button(tree, 'Dismiss all')
  assert.ok(dismissAllBtn, 'Dismiss all renders when 2+ blocked items are visible')

  dismissAllBtn.props.onClick()
  for (let tries = 0; roster.getSnapshot().inbox.items.some(item => item.kind === 'blocked'); tries += 1) {
    assert.ok(tries < 200, 'Dismiss all cleared all blocked items')
    await sleep(10)
  }
  const remaining = roster.getSnapshot().inbox.items.map(item => item.id)
  assert.equal(remaining.includes('blocked:coder'), false)
  assert.equal(remaining.includes('blocked:writer'), false)
  assert.equal(remaining.includes('room-paused:desk'), true, 'Dismiss all leaves room-paused untouched')
  assert.equal(remaining.includes('paused:work-1'), false, 'paused work is no inbox item at all')
})

test('read-only windows disable blocked Dismiss, Retry, Continue, and Dismiss all actions', async (t) => {
  const restore = withDom()
  const { harness, InboxPane } = await load()
  t.after(() => { harness.unmount(); restore() })
  const called = []
  const roster = {
    readOnly: 'Opened in another window',
    bots: [
      { id: 'chief', name: 'Chief', sessionId: 'chief', createdAt: 1 },
      { id: 'coder', name: 'Coder', sessionId: 'coder', createdAt: 2 },
    ],
    rooms: [{ id: 'desk', name: 'Desk', sessionId: 'desk', members: ['chief'] }],
    byId: {
      chief: { id: 'chief', name: 'Chief', sessionId: 'chief', createdAt: 1 },
      coder: { id: 'coder', name: 'Coder', sessionId: 'coder', createdAt: 2 },
    },
    roomsById: { desk: { id: 'desk', name: 'Desk', sessionId: 'desk', members: ['chief'] } },
    inbox: {
      count: 3,
      counts: { decide: 0, fix: 3, suggest: 0 },
      items: [
        { id: 'room-paused:desk', kind: 'room-paused', group: 'fix', ref: 'desk', at: 10, roomId: 'desk', count: 40, limit: 40 },
        { id: 'blocked:chief', kind: 'blocked', group: 'fix', ref: 'chief', at: 20, botId: 'chief', sessionId: 'chief', text: 'QUOTA' },
        { id: 'blocked:coder', kind: 'blocked', group: 'fix', ref: 'coder', at: 30, botId: 'coder', sessionId: 'coder', text: 'LOCAL_AGENT_ERROR' },
      ],
    },
  }
  const actions = {
    closeInbox: () => {},
    openSession: () => {},
    resume: id => called.push(`resume:${id}`),
    dismissBlocked: arg => called.push(['dismiss', arg]),
    resumeRoomPause: id => called.push(`room:${id}`),
    reportError: (err) => { throw err },
  }
  const tree = harness.render(harness.React.createElement(InboxPane, {
    paneLeft: 280, roster, actions,
    useWork: pick => pick({ approvals: [], paused: [] }),
    useComputer: pick => pick({ asks: {}, holds: {} }),
    useBrowserHolds: pick => pick({}),
    useSessionStatus: pick => pick(new Map()),
    useBotCompletions: pick => pick({}),
  }))
  const dismissBtn = button(rowOf(tree, 'blocked:chief'), 'Dismiss')
  const retryBtn = button(rowOf(tree, 'blocked:chief'), 'Retry')
  const continueBtn = button(rowOf(tree, 'room-paused:desk'), 'Continue')
  const dismissAllBtn = button(tree, 'Dismiss all')
  assert.equal(dismissBtn.props.disabled, true)
  assert.equal(retryBtn.props.disabled, true)
  assert.equal(continueBtn.props.disabled, true)
  assert.equal(dismissAllBtn.props.disabled, true)
  dismissBtn.props.onClick()
  retryBtn.props.onClick()
  continueBtn.props.onClick()
  dismissAllBtn.props.onClick()
  assert.deepEqual(called, [])
})

test('the private Inbox renders and counts a secret from a group', async (t) => {
  const state = team()
  state.secretRequests.writer.push({
    id: 'sec-group', roomId: 'desk', sessionId: 'desk-writer',
    name: 'GROUP_DEMO_TOKEN', purpose: 'Private group request', kind: 'fill', status: 'pending', askedAt: 25,
  })
  const { draw, roster } = await openPage(t, state)
  assert.equal(roster.getSnapshot().inbox.count, 9)
  const tree = draw()
  const row = rowOf(tree, 'secret:sec-group')
  assert.ok(row)
  assert.match(textOf(row), /GROUP_DEMO_TOKEN.*Private group request/)
  assert.equal(button(row, 'Open in chat'), undefined)
  assert.ok(button(rowOf(tree, 'secret:sec-1'), 'Open in chat'))
})

test('answering an item directly in the list settles it in the host and leaves after the grace period', async (t) => {
  const { draw, rt, roster, refresh } = await openPage(t)
  let tree = draw()
  // The paused group's Continue button is immediately clickable without opening any detail view.
  button(rowOf(tree, 'room-paused:desk'), 'Continue').props.onClick()
  for (let tries = 0; roster.getSnapshot().inbox.items.some(item => item.id === 'room-paused:desk'); tries += 1) {
    assert.ok(tries < 200, 'the client roster settled the resumed group')
    await sleep(10)
  }
  tree = draw()
  tree = draw()
  // It says it is handled for a moment, then leaves.
  assert.match(textOf(rowOf(tree, 'room-paused:desk')), /Handled/)
  assert.equal(rowOf(tree, 'room-paused:desk').props['data-gone'], true)
  // The list comes again meanwhile (each save sends it); the row still leaves on time.
  await refresh()
  draw()
  for (let tries = 0; rowOf(tree, 'room-paused:desk') !== undefined; tries += 1) {
    assert.ok(tries < 60, 'the handled row left after the grace period')
    await sleep(50)
    tree = draw()
  }
  assert.equal(rowOf(tree, 'room-paused:desk'), undefined)
  assert.equal(rt.inboxView().items.some(item => item.id === 'room-paused:desk'), false)
})

test('an approval is answered directly in the list without opening a second view', async (t) => {
  const { ctx, roster, draw, refresh } = await openPage(t)
  const request = ctx.listeners.get('approval/request')[0]
  void request({ agent: { id: 'writer', session: { id: 'writer' } }, toolName: 'bash', reason: 'Requires approval', callId: 'call-1', signal: new AbortController().signal }, () => new Promise(() => {}))
  await sleep(0)
  await refresh()
  let tree = draw()
  const approval = rows(tree).find(row => row.props['data-item-id'].startsWith('approval:'))
  assert.ok(approval, 'the approval is listed')
  assert.match(textOf(approval), /Writer·Approval/)
  button(approval, 'Allow once').props.onClick()
  for (let tries = 0; roster.getSnapshot().inbox.items.some(item => item.kind === 'approval'); tries += 1) {
    assert.ok(tries < 200, 'the client roster settled the approval')
    await sleep(10)
  }
  tree = draw()
  assert.equal(rows(tree).filter(row => row.props['data-item-id'].startsWith('approval:') && row.props['data-gone'] !== true).length, 0)
})

test('New replies lists the chats with a reply not read yet; opening one leaves the inbox', async (t) => {
  const { draw, completions, ui, opened } = await openPage(t)
  let tree = draw()
  all(tree, node => node.type === 'button' && textOf(node).startsWith('New replies'))[0].props.onClick()
  tree = draw()
  assert.match(textOf(tree), /No new replies/)
  completions.set({ writer: true })
  tree = draw()
  const [reply] = rows(tree)
  assert.equal(textOf(all(reply, node => hasClass(node, 'bt-ib-name'))[0]), 'Writer')
  reply.props.onClick()
  assert.deepEqual(opened, ['writer'])
  assert.equal(ui.getSnapshot().inbox, false)
})

test('the sidebar entry counts what waits and opens or closes the page', async (t) => {
  const restore = withDom()
  const { harness, InboxEntry } = await load()
  t.after(() => { harness.unmount(); restore() })
  const calls = []
  const actions = { openInbox: () => calls.push('open'), closeInbox: () => calls.push('close') }
  const draw = (count, open, rail = false) => harness.render(harness.React.createElement(InboxEntry, { roster: { inbox: { count, counts: {}, items: [] } }, open, rail, actions }))
  let entry = draw(0, false)
  assert.equal(entry.props['aria-label'], 'Inbox')
  assert.equal(all(entry, node => hasClass(node, 'bt-ib-badge')).length, 0)
  entry = draw(3, false)
  assert.equal(entry.props['aria-label'], 'Inbox, 3 waiting for you')
  assert.equal(textOf(all(entry, node => hasClass(node, 'bt-ib-badge'))[0]), '3')
  entry.props.onClick()
  draw(3, true).props.onClick()
  assert.deepEqual(calls, ['open', 'close'])
  assert.equal(textOf(all(draw(120, false, true), node => hasClass(node, 'bt-ib-badge'))[0]), '99+')
})

test('Take over on a handoff card closes the inbox and focuses the Bot panel; approval buttons guard double clicks', async (t) => {
  const restore = withDom()
  const { harness, InboxPane } = await load()
  t.after(() => { harness.unmount(); restore() })
  const events = []
  let answerCalls = 0
  let resolveAnswer
  let rejectAnswer
  const reported = []
  const roster = {
    bots: [{ id: 'writer', name: 'Writer', sessionId: 'writer', createdAt: 1 }],
    rooms: [],
    byId: { writer: { id: 'writer', name: 'Writer', sessionId: 'writer', createdAt: 1 } },
    roomsById: {},
    inbox: {
      count: 2,
      counts: { decide: 2, fix: 0, suggest: 0 },
      items: [
        { id: 'handoff:bh-1', kind: 'handoff', group: 'decide', ref: 'bh-1', at: 10, botId: 'writer', sessionId: 'writer', surface: 'browser', text: 'Sign in' },
        { id: 'approval:ap-1', kind: 'approval', group: 'decide', ref: 'ap-1', at: 20, botId: 'writer', sessionId: 'writer', tool: 'bash', text: 'ls' },
      ],
    },
  }
  const actions = {
    closeInbox: () => events.push('closeInbox'),
    openSession: id => events.push(`openSession:${id}`),
    openBrowser: id => events.push(`openBrowser:${id}`),
    browserTakeover: async id => { events.push(`takeover:${id}`) },
    answerApproval: () => { answerCalls += 1; return new Promise((resolve, reject) => { resolveAnswer = resolve; rejectAnswer = reject }) },
    reportError: (err) => { reported.push(err) },
  }
  const draw = () => harness.render(harness.React.createElement(InboxPane, {
    paneLeft: 280, roster, actions,
    useWork: pick => pick({ approvals: [{ id: 'ap-1', botId: 'writer', tool: 'bash', detail: { code: 'ls' }, answerable: true }], paused: [] }),
    useComputer: pick => pick({ asks: {}, holds: {} }),
    useBrowserHolds: pick => pick({ writer: { by: 'bot', reason: 'login', note: 'Sign in', callId: 'bh-1' } }),
    useSessionStatus: pick => pick(new Map()),
    useBotCompletions: pick => pick({}),
  }))

  let tree = draw()
  // Double-clicking Allow once returns the same in-flight promise so the button stays disabled until settled.
  const apRow = rowOf(tree, 'approval:ap-1')
  button(apRow, 'Allow once').props.onClick()
  tree = draw()
  assert.equal(button(rowOf(tree, 'approval:ap-1'), 'Allow once').props.disabled, true)
  button(apRow, 'Allow once').props.onClick()
  await sleep(0)
  assert.equal(answerCalls, 1)
  tree = draw()
  assert.equal(button(rowOf(tree, 'approval:ap-1'), 'Allow once').props.disabled, true, 'duplicate click does not clear busy before request resolves')
  // A failed answer frees the card's buttons and shows the error on it, so the user can retry.
  rejectAnswer(new Error('host offline'))
  await sleep(0)
  await sleep(0)
  tree = draw()
  const failedRow = rowOf(tree, 'approval:ap-1')
  assert.equal(button(failedRow, 'Allow once').props.disabled, false, 'a failed answer frees the buttons')
  assert.match(textOf(failedRow), /host offline/)
  assert.equal(reported.length, 0, 'the card shows the failure; no second toast')
  button(failedRow, 'Allow once').props.onClick()
  await sleep(0)
  assert.equal(answerCalls, 2)
  resolveAnswer()
  await sleep(0)

  // Clicking Take over directly on the browser handoff card closes inbox before opening browser.
  button(rowOf(tree, 'handoff:bh-1'), 'Take over').props.onClick()
  await sleep(10)
  assert.deepEqual(events, ['takeover:writer', 'openSession:writer', 'closeInbox', 'openBrowser:writer'])
})

test('Inbox suppresses bare option letter shortcuts across mixed question/view cards and respects defaultPrevented arrow keys', async (t) => {
  const keyListeners = new Set()
  const before = {
    window: globalThis.window, document: globalThis.document,
    requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame,
    HTMLInputElement: globalThis.HTMLInputElement, HTMLTextAreaElement: globalThis.HTMLTextAreaElement,
    HTMLSelectElement: globalThis.HTMLSelectElement, HTMLElement: globalThis.HTMLElement,
  }
  class FakeElement {}
  globalThis.HTMLElement = FakeElement
  globalThis.HTMLInputElement = class extends FakeElement {}
  globalThis.HTMLTextAreaElement = class extends FakeElement {}
  globalThis.HTMLSelectElement = class extends FakeElement {}
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  const add = (type, fn) => { if (type === 'keydown') keyListeners.add(fn) }
  const remove = (type, fn) => { if (type === 'keydown') keyListeners.delete(fn) }
  globalThis.window = { addEventListener: add, removeEventListener: remove, matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }) }
  globalThis.document = { addEventListener: add, removeEventListener: remove, body: { dataset: {}, hasAttribute: () => false }, documentElement: { hasAttribute: () => false }, activeElement: null, querySelector: () => null, hasFocus: () => true }
  const code = await loadClientBundle("export { InboxPane } from './src/client/inbox.js'; export { PendingQuestion } from './src/client/questions.js'")
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (id === 'react-dom' ? { createPortal: el => el } : harness.React))
  t.after(() => { harness.unmount(); Object.assign(globalThis, before) })

  const answered = []
  const roster = {
    bots: [
      { id: 'alpha', name: 'Alpha', sessionId: 'alpha', createdAt: 1 },
      { id: 'beta', name: 'Beta', sessionId: 'beta', createdAt: 2 },
    ],
    rooms: [],
    byId: {
      alpha: { id: 'alpha', name: 'Alpha', sessionId: 'alpha', createdAt: 1 },
      beta: { id: 'beta', name: 'Beta', sessionId: 'beta', createdAt: 2 },
    },
    roomsById: {},
    questions: { alpha: { id: 'q-a', question: 'Use staging?', options: [{ label: 'Yes' }, { label: 'No' }] } },
    views: { beta: { id: 'v-b', title: 'Pick a lane', view: { type: 'options', id: 'lane', options: [{ label: 'Fast' }, { label: 'Safe' }] } } },
    inbox: {
      count: 3,
      counts: { decide: 3, fix: 0, suggest: 0 },
      items: [
        { id: 'question:q-a', kind: 'question', group: 'decide', ref: 'q-a', at: 10, botId: 'alpha', sessionId: 'alpha', text: 'Use staging?' },
        { id: 'view:v-b', kind: 'view', group: 'decide', ref: 'v-b', at: 20, botId: 'beta', sessionId: 'beta', text: 'Pick a lane' },
        { id: 'approval:missing', kind: 'approval', group: 'decide', ref: 'missing', at: 30, botId: 'alpha', sessionId: 'alpha', tool: 'bash', text: 'ls' },
      ],
    },
  }
  const actions = {
    closeInbox: () => {},
    openSession: () => {},
    answerQuestion: (sid, id, ans) => { answered.push(['q', sid, id, ans]); return Promise.resolve() },
    answerView: (sid, id, ans) => { answered.push(['v', sid, id, ans]); return Promise.resolve() },
    reportError: (err) => { throw err },
  }
  const draw = (showInbox) => harness.render(harness.React.createElement('div', null,
    // Covered chat behind the inbox holding a question card.
    harness.React.createElement(mod.exports.PendingQuestion, { sessionId: 'alpha', question: roster.questions.alpha, actions, inline: false }),
    showInbox ? harness.React.createElement(mod.exports.InboxPane, {
      paneLeft: 280, roster, actions,
      useWork: pick => pick({ approvals: [], paused: [] }),
      useComputer: pick => pick({ asks: {}, holds: {} }),
      useBrowserHolds: pick => pick({}),
      useSessionStatus: pick => pick(new Map()),
      useBotCompletions: pick => pick({}),
    }) : null))

  const tree = draw(true)
  // Missing approval detail falls back to one Open in chat button (no duplicate in header).
  const missingRow = rowOf(tree, 'approval:missing')
  assert.equal(all(missingRow, node => node.type === 'button' && textOf(node) === 'Open in chat').length, 1)

  // Re-render after OptionKeyGuard effects settle: no card displays misleading A/B letter hints while Inbox is open.
  const settledTree = draw(true)
  assert.equal(all(settledTree, node => hasClass(node, 'bt-key') || hasClass(node, 'dv-key')).length, 0)

  // While Inbox is open with mixed question + view + covered chat card, pressing bare 'a' answers none and does not preventDefault.
  const letterA = { key: 'a', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, target: null, defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
  for (const fn of [...keyListeners]) fn(letterA)
  assert.equal(letterA.defaultPrevented, false)
  assert.deepEqual(answered, [])

  // ArrowDown already handled by a child widget (e.g. a chart calling preventDefault) must not pull focus away.
  const page = all(settledTree, node => hasClass(node, 'bt-ib-page'))[0]
  let focused = 0
  const fakeRow = { focus() { focused += 1 }, scrollIntoView() {}, contains: () => false }
  rowOf(settledTree, 'question:q-a').props.ref?.(fakeRow)
  page.props.onKeyDown({ key: 'ArrowDown', defaultPrevented: true, metaKey: false, ctrlKey: false, altKey: false, target: null, preventDefault() {} })
  assert.equal(focused, 0, 'handled ArrowDown does not move Inbox focus')
  page.props.onKeyDown({ key: 'ArrowDown', defaultPrevented: false, metaKey: false, ctrlKey: false, altKey: false, target: null, preventDefault() {} })
  assert.equal(focused, 1, 'unhandled ArrowDown steps focus to the first card')

  // Unmounting Inbox releases the guard so the lone revealed chat question answers 'a' again.
  draw(false)
  const aloneA = { key: 'a', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, target: null, defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
  for (const fn of [...keyListeners]) fn(aloneA)
  await sleep(0)
  assert.equal(aloneA.defaultPrevented, true)
  assert.equal(answered.length, 1)
  assert.deepEqual(answered[0].slice(0, 3), ['q', 'alpha', 'q-a'])
})

test('Escape closes the inbox on the first press, and filtering holds steady during leave grace', async (t) => {
  const keyListeners = new Set()
  const before = { window: globalThis.window, document: globalThis.document, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame }
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  const add = (type, fn) => { if (type === 'keydown') keyListeners.add(fn) }
  const remove = (type, fn) => { if (type === 'keydown') keyListeners.delete(fn) }
  globalThis.window = { addEventListener: add, removeEventListener: remove, matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }) }
  globalThis.document = { addEventListener: add, removeEventListener: remove, body: { dataset: {}, hasAttribute: () => false }, documentElement: { hasAttribute: () => false }, activeElement: null, querySelector: () => null, hasFocus: () => true }
  const { harness, InboxPane } = await load()
  t.after(() => { harness.unmount(); Object.assign(globalThis, before) })

  let closed = 0
  const baseRoster = {
    bots: [
      { id: 'chief', name: 'Chief', sessionId: 'chief', createdAt: 1 },
      { id: 'writer', name: 'Writer', sessionId: 'writer', createdAt: 2 },
    ],
    rooms: [],
    byId: {
      chief: { id: 'chief', name: 'Chief', sessionId: 'chief', createdAt: 1 },
      writer: { id: 'writer', name: 'Writer', sessionId: 'writer', createdAt: 2 },
    },
    roomsById: {},
    questions: { writer: { id: 'q1', question: 'Ready?', options: [{ label: 'Yes' }] } },
    inbox: {
      count: 2,
      counts: { decide: 1, fix: 1, suggest: 0 },
      items: [
        { id: 'question:q1', kind: 'question', group: 'decide', ref: 'q1', at: 10, botId: 'writer', sessionId: 'writer', text: 'Ready?' },
        { id: 'blocked:chief', kind: 'blocked', group: 'fix', ref: 'chief', at: 20, botId: 'chief', sessionId: 'chief', text: 'RATE_LIMIT' },
      ],
    },
  }
  let currentRoster = baseRoster
  const actions = { closeInbox: () => { closed += 1 }, openSession: () => {}, reportError: (err) => { throw err } }
  const draw = () => harness.render(harness.React.createElement(InboxPane, {
    paneLeft: 280, roster: currentRoster, actions,
    useWork: pick => pick({ approvals: [], paused: [] }),
    useComputer: pick => pick({ asks: {}, holds: {} }),
    useBrowserHolds: pick => pick({}),
    useSessionStatus: pick => pick(new Map()),
    useBotCompletions: pick => pick({}),
  }))

  let tree = draw()
  // Filter to Writer, then settle Writer's only item.
  all(tree, node => hasClass(node, 'bt-ib-pill') && textOf(node) === 'Writer')[0].props.onClick()
  tree = draw()
  assert.ok(rowOf(tree, 'question:q1'))
  assert.equal(rowOf(tree, 'blocked:chief'), undefined)

  // Settle Writer's item: during the leave grace, filter stays on Writer (Chief does not flash in).
  currentRoster = {
    ...baseRoster,
    inbox: { count: 1, counts: { decide: 0, fix: 1, suggest: 0 }, items: [baseRoster.inbox.items[1]] },
  }
  tree = draw()
  tree = draw()
  assert.equal(rowOf(tree, 'question:q1')?.props['data-gone'], true)
  assert.equal(rowOf(tree, 'blocked:chief'), undefined, 'other Bot does not jump in while Writer item leaves')

  // A single Escape closes the inbox immediately.
  const esc = { key: 'Escape', isComposing: false, keyCode: 27, defaultPrevented: false, preventDefault() { this.defaultPrevented = true }, stopPropagation() {} }
  for (const fn of [...keyListeners]) fn(esc)
  assert.equal(closed, 1, 'single Escape closes inbox')
})

test('watchBotCompletions marks replies on a covered active chat unread until it is revealed', async () => {
  const { watchBotCompletions } = await import('../src/client/bot-completions.js')
  const makeStore = (initial) => {
    let value = initial
    const listeners = new Set()
    return {
      getSnapshot: () => value,
      subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
      set: next => { value = typeof next === 'function' ? next(value) : next; for (const fn of [...listeners]) fn() },
    }
  }
  const roster = makeStore({
    bots: [
      { id: 'w1', sessionId: 'w1', parts: ['w1'] },
      { id: 'w2', sessionId: 'w2', parts: ['w2'] },
    ],
    exchangeTurns: {},
  })
  const sessions = makeStore({
    ids: ['w1', 'w2'],
    byId: {
      w1: { retainedBy: { mainView: 1 }, projectionValues: { turnOutline: [{ turn: 1, response: 'hi' }] } },
      w2: { retainedBy: { mainView: 0 }, projectionValues: { turnOutline: [{ turn: 1, response: 'hello' }] } },
    },
  })
  const statuses = makeStore(new Map([
    ['w1', { running: false, completionUnread: false }],
    ['w2', { running: false, completionUnread: false }],
  ]))
  const unread = makeStore({})
  const ui = makeStore({ inbox: false, inboxTarget: null })

  const stop = watchBotCompletions({ roster, sessions, statuses, unread, ui })
  assert.deepEqual(unread.getSnapshot(), {}, 'visible chat starts read')

  // Open Inbox while w1 stays retained in mainView, then replies arrive on both w1 and w2.
  ui.set({ inbox: true, inboxTarget: null })
  sessions.set({
    ids: ['w1', 'w2'],
    byId: {
      w1: { retainedBy: { mainView: 1 }, projectionValues: { turnOutline: [{ turn: 1, response: 'hi' }, { turn: 2, response: 'done' }] } },
      w2: { retainedBy: { mainView: 0 }, projectionValues: { turnOutline: [{ turn: 1, response: 'hello' }, { turn: 2, response: 'ready' }] } },
    },
  })
  assert.equal(unread.getSnapshot().w1, true, 'reply while Inbox covers active chat is marked unread')
  assert.equal(unread.getSnapshot().w2, true, 'reply on background chat is marked unread')

  // Navigating from Inbox to w2 closes Inbox before mainView moves: w1 must stay unread!
  ui.set({ inbox: false, inboxTarget: 'w2' })
  assert.equal(unread.getSnapshot().w1, true, 'navigating to w2 does not clear w1 unread')
  assert.equal(unread.getSnapshot().w2, true, 'w2 stays unread until mainView switches to it')
  sessions.set({
    ids: ['w1', 'w2'],
    byId: {
      w1: { retainedBy: { mainView: 0 }, projectionValues: { turnOutline: [{ turn: 1, response: 'hi' }, { turn: 2, response: 'done' }] } },
      w2: { retainedBy: { mainView: 1 }, projectionValues: { turnOutline: [{ turn: 1, response: 'hello' }, { turn: 2, response: 'ready' }] } },
    },
  })
  assert.deepEqual(unread.getSnapshot(), { w1: true }, 'switching mainView to w2 clears w2 while keeping w1 unread')

  // Part rotation on w2 (without a new Inbox click) must not re-arm the consumed inboxTarget.
  roster.set({
    bots: [
      { id: 'w1', sessionId: 'w1', parts: ['w1'] },
      { id: 'w2', sessionId: 'w2-2', parts: ['w2', 'w2-2'] },
    ],
    exchangeTurns: {},
  })
  sessions.set({
    ids: ['w1', 'w2', 'w2-2'],
    byId: {
      w1: { retainedBy: { mainView: 0 }, projectionValues: { turnOutline: [{ turn: 1, response: 'hi' }, { turn: 2, response: 'done' }] } },
      w2: { retainedBy: { mainView: 0 }, projectionValues: { turnOutline: [{ turn: 1, response: 'hello' }, { turn: 2, response: 'ready' }] } },
      'w2-2': { retainedBy: { mainView: 1 }, projectionValues: { turnOutline: [{ turn: 1, response: 'rotated' }] } },
    },
  })
  assert.deepEqual(unread.getSnapshot(), { w1: true }, 'reply in rotated active part stays read')
  // Restore w2 as active part for the direct Inbox dismissal check below.
  roster.set({
    bots: [
      { id: 'w1', sessionId: 'w1', parts: ['w1'] },
      { id: 'w2', sessionId: 'w2', parts: ['w2'] },
    ],
    exchangeTurns: {},
  })
  sessions.set({
    ids: ['w1', 'w2'],
    byId: {
      w1: { retainedBy: { mainView: 0 }, projectionValues: { turnOutline: [{ turn: 1, response: 'hi' }, { turn: 2, response: 'done' }] } },
      w2: { retainedBy: { mainView: 1 }, projectionValues: { turnOutline: [{ turn: 1, response: 'hello' }, { turn: 2, response: 'ready' }] } },
    },
  })

  // Closing Inbox directly without navigating clears the revealed active chat (w2).
  ui.set({ inbox: true, inboxTarget: null })
  sessions.set({
    ids: ['w1', 'w2'],
    byId: {
      w1: { retainedBy: { mainView: 0 }, projectionValues: { turnOutline: [{ turn: 1, response: 'hi' }, { turn: 2, response: 'done' }] } },
      w2: { retainedBy: { mainView: 1 }, projectionValues: { turnOutline: [{ turn: 1, response: 'hello' }, { turn: 2, response: 'ready' }, { turn: 3, response: 'again' }] } },
    },
  })
  assert.equal(unread.getSnapshot().w2, true)
  ui.set({ inbox: false, inboxTarget: null })
  assert.deepEqual(unread.getSnapshot(), { w1: true }, 'closing Inbox without navigating clears the revealed chat')

  ui.set({ inbox: false, inboxTarget: null, chatCovered: true })
  sessions.set(({ ids, byId }) => ({
    ids,
    byId: {
      ...byId,
      w2: {
        ...byId.w2,
        projectionValues: { turnOutline: [...byId.w2.projectionValues.turnOutline, { turn: 4, response: 'while covered' }] },
      },
    },
  }))
  assert.deepEqual(unread.getSnapshot(), { w1: true, w2: true }, 'plugin panel keeps a retained chat unread')
  ui.set({ inbox: false, inboxTarget: null, chatCovered: false })
  assert.deepEqual(unread.getSnapshot(), { w1: true }, 'closing the plugin panel reveals the chat and clears its unread flag')
  stop()
})

test('New replies falls back to sessions preview and timestamp for unread groups', async (t) => {
  const before = { window: globalThis.window, document: globalThis.document, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame }
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  globalThis.window = { addEventListener: () => {}, removeEventListener: () => {}, matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }) }
  globalThis.document = { addEventListener: () => {}, removeEventListener: () => {}, body: { dataset: {}, hasAttribute: () => false }, documentElement: { hasAttribute: () => false }, activeElement: null, querySelector: () => null, hasFocus: () => true }
  const { harness, InboxPane } = await load()
  t.after(() => { harness.unmount(); Object.assign(globalThis, before) })
  const roster = {
    bots: [{ id: 'chief', name: 'Chief', sessionId: 'chief', lastAt: 100, preview: 'Older bot reply', createdAt: 1 }],
    rooms: [{ id: 'ops', name: 'Ops', sessionId: 'ops', members: ['chief'] }],
    byId: { chief: { id: 'chief', name: 'Chief', sessionId: 'chief', lastAt: 100, preview: 'Older bot reply', createdAt: 1 } },
    roomsById: { ops: { id: 'ops', name: 'Ops', sessionId: 'ops', members: ['chief'] } },
    inbox: { count: 0, counts: { decide: 0, fix: 0, suggest: 0 }, items: [] },
  }
  const sessions = {
    ids: ['ops'],
    byId: { ops: { updatedAt: 500, projectionValues: { turnOutline: [{ turn: -1, response: 'Group finished deploying' }] } } },
  }
  const draw = () => harness.render(harness.React.createElement(InboxPane, {
    paneLeft: 280, roster, actions: { closeInbox: () => {}, openSession: () => {} },
    useSessions: pick => pick(sessions),
    useWork: pick => pick({ approvals: [], paused: [] }),
    useComputer: pick => pick({ asks: {}, holds: {} }),
    useBrowserHolds: pick => pick({}),
    useSessionStatus: pick => pick(new Map([['ops', { completionUnread: true }]])),
    useBotCompletions: pick => pick({ chief: true }),
  }))
  let tree = draw()
  all(tree, node => node.type === 'button' && textOf(node).startsWith('New replies'))[0].props.onClick()
  tree = draw()
  const rows = all(tree, node => hasClass(node, 'bt-ib-row'))
  assert.equal(rows.length, 2)
  assert.match(textOf(rows[0]), /Ops/)
  assert.match(textOf(rows[0]), /Group finished deploying/)
  assert.match(textOf(rows[1]), /Chief/)
})

test('Inbox preserves approval body snapshot across async work/roster updates, shows semantic outcome pills, and glides out in two phases', async (t) => {
  const restore = withDom()
  const { harness, InboxPane } = await load()
  t.after(() => { harness.unmount(); restore() })

  const bot = { id: 'writer', name: 'Writer', sessionId: 'writer', createdAt: 1 }
  const makeApproval = (id, code, alwaysAllow = { scope: 'bot', label: 'bash' }) => ({
    id, botId: 'writer', tool: 'bash', detail: { code }, answerable: true, alwaysAllow,
  })
  let currentApprovals = [
    makeApproval('ap-1', 'git status'),
    makeApproval('ap-2', 'rm -rf tmp'),
  ]
  let currentItems = [
    { id: 'approval:ap-1', kind: 'approval', group: 'decide', ref: 'ap-1', at: 10, botId: 'writer', sessionId: 'writer', tool: 'bash', text: 'git status' },
    { id: 'approval:ap-2', kind: 'approval', group: 'decide', ref: 'ap-2', at: 20, botId: 'writer', sessionId: 'writer', tool: 'bash', text: 'rm -rf tmp' },
  ]
  let failOnce = true
  const actions = {
    closeInbox: () => {},
    openSession: () => {},
    reportError: (err) => { throw err },
    answerApproval: async (id) => {
      if (id === 'ap-1' && failOnce) {
        failOnce = false
        throw new Error('temporary hiccup')
      }
    },
  }
  const draw = () => harness.render(harness.React.createElement(InboxPane, {
    paneLeft: 280,
    roster: {
      bots: [bot], rooms: [], byId: { writer: bot }, roomsById: {},
      inbox: { count: currentItems.length, counts: { decide: currentItems.length, fix: 0, suggest: 0 }, items: currentItems },
    },
    actions,
    useWork: pick => pick({ approvals: currentApprovals, paused: [] }),
    useComputer: pick => pick({ asks: {}, holds: {} }),
    useBrowserHolds: pick => pick({}),
    useSessionStatus: pick => pick(new Map()),
    useBotCompletions: pick => pick({}),
  }))

  let tree = draw()
  // Track focus handoff from ap-1 to ap-2 once ap-1 settles.
  const ap1Button = {}
  const focused = []
  rowOf(tree, 'approval:ap-1').props.ref?.({ contains: node => node === ap1Button, focus() { focused.push('ap-1') } })
  rowOf(tree, 'approval:ap-2').props.ref?.({ contains: () => false, focus(opts) { focused.push(['ap-2', opts]) } })
  globalThis.document.activeElement = ap1Button

  // A failed Reject clears the stale reject outcome so retrying with Allow once shows Approved once.
  button(rowOf(tree, 'approval:ap-1'), 'Reject').props.onClick()
  await sleep(0)
  await sleep(0)
  tree = draw()
  assert.match(textOf(rowOf(tree, 'approval:ap-1')), /temporary hiccup/)
  button(rowOf(tree, 'approval:ap-1'), 'Allow once').props.onClick()
  await sleep(0)

  // Simulate pull.js updating useWork before roster.inbox drops approval:ap-1.
  currentApprovals = [currentApprovals[1]]
  tree = draw()
  const racing = rowOf(tree, 'approval:ap-1')
  assert.equal(button(racing, 'Open in chat'), undefined, 'does not flash Open in chat during work/roster race')
  assert.match(textOf(racing), /git status/, 'keeps full approval command visible')
  assert.ok(button(racing, 'Always allow'), 'keeps Always allow mounted so card height stays unchanged')
  assert.match(textOf(racing), /Approved once/)
  assert.equal(racing.props['data-settled'], true)
  assert.equal(racing.props['data-tone'], 'ok')
  assert.equal(all(racing, node => hasClass(node, 'bt-ib-detail'))[0].props['data-locked'], true)

  // Now roster drops ap-1: enters settled phase and shifts focus to ap-2 without scrolling.
  currentItems = [currentItems[1]]
  tree = draw()
  tree = draw()
  const settled = rowOf(tree, 'approval:ap-1')
  assert.equal(settled.props['data-gone'], true)
  assert.equal(settled.props['data-exiting'], undefined)
  assert.match(textOf(settled), /git status/)
  assert.match(textOf(settled), /Approved once/)
  assert.deepEqual(focused, [['ap-2', { preventScroll: true }]])

  // Also reject ap-2 to verify negative tone pill and section-level exit collapse.
  button(rowOf(tree, 'approval:ap-2'), 'Reject').props.onClick()
  await sleep(0)
  currentApprovals = []
  currentItems = []
  tree = draw()
  const rejected = rowOf(tree, 'approval:ap-2')
  assert.equal(rejected.props['data-tone'], 'reject')
  assert.match(textOf(rejected), /Rejected/)

  // Wait for exiting phase on both rows + section wrapper.
  let sawExiting = false
  let sawSectionExiting = false
  for (let tries = 0; tries < 60; tries += 1) {
    await sleep(30)
    tree = draw()
    const r1 = rowOf(tree, 'approval:ap-1')
    const r2 = rowOf(tree, 'approval:ap-2')
    if (r1?.props['data-exiting'] === true) sawExiting = true
    const sec = all(tree, node => hasClass(node, 'bt-ib-sec'))[0]
    if (sec?.props['data-exiting'] === true) sawSectionExiting = true
    if (!r1 && !r2) break
  }
  assert.equal(sawExiting, true, 'settled card enters exiting collapse phase before unmount')
  assert.equal(sawSectionExiting, true, 'section collapses together with its last exiting card')
  assert.equal(rowOf(tree, 'approval:ap-1'), undefined)
  assert.equal(rowOf(tree, 'approval:ap-2'), undefined)
  assert.equal(all(tree, node => hasClass(node, 'bt-ib-empty'))[0]?.props['data-soft'], true, 'empty state fades in softly after last item leaves')
})

test('Inbox resets a depleted Bot filter synchronously on unmount and skips exit glide under reduced motion', async (t) => {
  const restore = withDom()
  globalThis.window.matchMedia = () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} })
  const { harness, InboxPane } = await load()
  t.after(() => { harness.unmount(); restore() })

  const chief = { id: 'chief', name: 'Chief', sessionId: 'chief', createdAt: 1 }
  const writer = { id: 'writer', name: 'Writer', sessionId: 'writer', createdAt: 2 }
  let currentItems = [
    { id: 'room-paused:writer', kind: 'room-paused', group: 'fix', ref: 'writer', at: 10, botId: 'writer', roomId: 'writer', count: 5 },
    { id: 'blocked:chief', kind: 'blocked', group: 'fix', ref: 'chief', at: 20, botId: 'chief', sessionId: 'chief', text: 'RATE_LIMIT' },
  ]
  const draw = () => harness.render(harness.React.createElement(InboxPane, {
    paneLeft: 280,
    roster: {
      bots: [chief, writer],
      rooms: [{ id: 'writer', name: 'Writer', members: ['writer'] }],
      byId: { chief, writer },
      roomsById: { writer: { id: 'writer', name: 'Writer', members: ['writer'] } },
      inbox: { count: currentItems.length, counts: { decide: 0, fix: currentItems.length, suggest: 0 }, items: currentItems },
    },
    actions: { closeInbox: () => {}, openSession: () => {}, reportError: (err) => { throw err } },
    useWork: pick => pick({ approvals: [], paused: [] }),
    useComputer: pick => pick({ asks: {}, holds: {} }),
    useBrowserHolds: pick => pick({}),
    useSessionStatus: pick => pick(new Map()),
    useBotCompletions: pick => pick({}),
  }))

  let tree = draw()
  all(tree, node => hasClass(node, 'bt-ib-pill') && textOf(node) === 'Writer')[0].props.onClick()
  tree = draw()
  currentItems = [currentItems[1]]
  tree = draw()
  tree = draw()
  assert.equal(rowOf(tree, 'room-paused:writer')?.props['data-gone'], true)
  assert.equal(rowOf(tree, 'blocked:chief'), undefined)

  let sawExiting = false
  let sawEmptyFlash = false
  for (let tries = 0; tries < 40; tries += 1) {
    await sleep(25)
    tree = draw()
    const w = rowOf(tree, 'room-paused:writer')
    if (w?.props['data-exiting'] === true) sawExiting = true
    if (all(tree, node => hasClass(node, 'bt-ib-empty')).length > 0) sawEmptyFlash = true
    if (!w) break
  }
  assert.equal(sawExiting, false, 'reduced motion skips exiting collapse animation')
  assert.equal(sawEmptyFlash, false, 'depleted filter switches straight to All without flashing empty state')
  assert.ok(rowOf(tree, 'blocked:chief'), 'remaining item appears once filtered item exits')
})

test('Inbox scrubs SecretCard on settle, keeps cards mounted across filter switches, remounts restored ids, and preserves focus fixup', async (t) => {
  const restore = withDom()
  const { harness, InboxPane } = await load()
  t.after(() => { harness.unmount(); restore() })

  const writer = { id: 'writer', name: 'Writer', sessionId: 'writer', createdAt: 1 }
  const chief = { id: 'chief', name: 'Chief', sessionId: 'chief', createdAt: 2 }
  let approvals = [
    { id: 'ap-1', botId: 'writer', tool: 'bash', detail: { code: 'echo one' }, answerable: true },
    { id: 'ap-2', botId: 'writer', tool: 'bash', detail: { code: 'echo two' }, answerable: true },
  ]
  let questions = { chief: { id: 'q-1', question: 'Old question?', options: [{ label: 'Yes' }] } }
  let secrets = {
    writer: [{ id: 'sec-1', sessionId: 'writer', name: 'API_SECRET', purpose: 'Deploy', kind: 'fill', status: 'pending', askedAt: 5 }],
  }
  let items = [
    { id: 'secret:sec-1', kind: 'secret', group: 'decide', ref: 'sec-1', at: 5, botId: 'writer', sessionId: 'writer', text: 'API_SECRET', need: 'fill' },
    { id: 'approval:ap-1', kind: 'approval', group: 'decide', ref: 'ap-1', at: 10, botId: 'writer', sessionId: 'writer', tool: 'bash', text: 'echo one' },
    { id: 'approval:ap-2', kind: 'approval', group: 'decide', ref: 'ap-2', at: 20, botId: 'writer', sessionId: 'writer', tool: 'bash', text: 'echo two' },
    { id: 'question:q-1', kind: 'question', group: 'decide', ref: 'q-1', at: 30, botId: 'chief', sessionId: 'chief', text: 'Old question?' },
  ]
  let answerCalls = 0
  let resolveAp1
  const actions = {
    closeInbox: () => {},
    openSession: () => {},
    reportError: (err) => { throw err },
    answerApproval: () => {
      answerCalls += 1
      return new Promise((resolve) => { resolveAp1 = resolve })
    },
  }
  const draw = () => harness.render(harness.React.createElement(InboxPane, {
    paneLeft: 280,
    roster: {
      bots: [writer, chief], rooms: [], byId: { writer, chief }, roomsById: {},
      questions, secretRequests: secrets,
      inbox: { count: items.length, counts: { decide: items.length, fix: 0, suggest: 0 }, items },
    },
    actions,
    useWork: pick => pick({ approvals, paused: [] }),
    useComputer: pick => pick({ asks: {}, holds: {} }),
    useBrowserHolds: pick => pick({}),
    useSessionStatus: pick => pick(new Map()),
    useBotCompletions: pick => pick({}),
  }))

  let tree = draw()
  // 1. SecretCard renders input while pending, then immediately unmounts it when settled.
  assert.ok(all(rowOf(tree, 'secret:sec-1'), node => node.type === 'input' || node.type === 'textarea').length > 0)
  secrets = { writer: [] }
  items = items.filter(item => item.id !== 'secret:sec-1')
  tree = draw()
  const settledSec = rowOf(tree, 'secret:sec-1')
  assert.equal(settledSec.props['data-gone'], true)
  assert.equal(all(settledSec, node => node.type === 'input' || node.type === 'textarea').length, 0, 'SecretCard unmounts immediately on settle')
  assert.match(textOf(settledSec), /API_SECRET/, 'scrubbed summary remains visible')

  // 2. Switching who filter keeps mounted approval cards intact (in-flight double-click guard survives).
  button(rowOf(tree, 'approval:ap-1'), 'Allow once').props.onClick()
  tree = draw()
  assert.equal(button(rowOf(tree, 'approval:ap-1'), 'Allow once').props.disabled, true)
  all(tree, node => hasClass(node, 'bt-ib-pill') && textOf(node) === 'Writer')[0].props.onClick()
  tree = draw()
  assert.equal(button(rowOf(tree, 'approval:ap-1'), 'Allow once').props.disabled, true, 'in-flight busy state survives filter switch')
  button(rowOf(tree, 'approval:ap-1'), 'Allow once').props.onClick()
  await sleep(0)
  assert.equal(answerCalls, 1, 'duplicate click stays guarded after filter switch')
  // Also switch back to All.
  all(tree, node => hasClass(node, 'bt-ib-pill') && textOf(node) === 'All')[0].props.onClick()
  tree = draw()
  // Filter pill order stays stable (Writer still precedes Chief while secret:sec-1 is leaving).
  assert.deepEqual(all(tree, node => hasClass(node, 'bt-ib-pill')).map(textOf), ['All', 'Writer', 'Chief'])

  // 3. Real-browser focus fixup: focus recorded via onFocusCapture, then activeElement drops to document.body during work race.
  const focused = []
  rowOf(tree, 'approval:ap-2').props.ref?.({ contains: () => false, focus(opts) { focused.push(['ap-2', opts]) } })
  const page = all(tree, node => hasClass(node, 'bt-ib-page'))[0]
  page.props.onFocusCapture({ target: { closest: () => ({ getAttribute: () => 'approval:ap-1' }) } })
  globalThis.document.activeElement = globalThis.document.body
  resolveAp1()
  await sleep(0)
  approvals = [approvals[1]]
  tree = draw()
  assert.deepEqual(focused, [['ap-2', { preventScroll: true }]], 'focus hands off even when browser reset activeElement to document.body during useWork race')

  // Settle ap-1, verify polite live region announces Bot name + outcome, then restore ap-1 within grace window.
  const ap1Item = items.find(item => item.id === 'approval:ap-1')
  items = items.filter(item => item.id !== 'approval:ap-1')
  tree = draw()
  tree = draw()
  const live = all(tree, node => node.props?.role === 'status')
  assert.equal(live.length, 1, 'exactly one persistent live status region is rendered')
  assert.match(textOf(live[0]), /Writer · Approved once/)

  // 4. Restoring ap-1 mid-grace remounts ItemBody so Allow once is re-enabled and does NOT replay data-entering.
  approvals = [{ id: 'ap-1', botId: 'writer', tool: 'bash', detail: { code: 'echo one' }, answerable: true }, ...approvals]
  items = [ap1Item, ...items]
  tree = draw()
  tree = draw()
  assert.equal(button(rowOf(tree, 'approval:ap-1'), 'Allow once').props.disabled, false, 'restored card remounts ItemBody so buttons are enabled again')
  const ap1Slot = all(tree, node => hasClass(node, 'bt-ib-slot') && rowOf(node, 'approval:ap-1'))[0]
  assert.equal(ap1Slot.props['data-entering'], undefined, 'restored card does not flicker with data-entering')

  // 5. Replacing question:q-1 with question:q-2 on the same session never overwrites leaving q-1.
  questions = { chief: { id: 'q-2', question: 'Brand new question?', options: [{ label: 'Go' }] } }
  items = [
    ...items.filter(item => item.id !== 'question:q-1'),
    { id: 'question:q-2', kind: 'question', group: 'decide', ref: 'q-2', at: 40, botId: 'chief', sessionId: 'chief', text: 'Brand new question?' },
  ]
  tree = draw()
  assert.match(textOf(rowOf(tree, 'question:q-1')), /Old question\?/)
  assert.doesNotMatch(textOf(rowOf(tree, 'question:q-1')), /Brand new question\?/)
  assert.match(textOf(rowOf(tree, 'question:q-2')), /Brand new question\?/)

  // 6. body[data-bt-effects=off] also skips exiting collapse phase.
  globalThis.document.body.dataset.btEffects = 'off'
  items = items.filter(item => item.id !== 'question:q-2')
  tree = draw()
  let sawQ2Exiting = false
  for (let i = 0; i < 30; i += 1) {
    await sleep(25)
    tree = draw()
    const row = rowOf(tree, 'question:q-2')
    if (row?.props['data-exiting'] === true) sawQ2Exiting = true
    if (!row) break
  }
  assert.equal(sawQ2Exiting, false, 'data-bt-effects=off skips exiting phase')

  // 7. Manual browser takeover (callId === undefined) never matches a bot handoff item.
  const manualTree = harness.render(harness.React.createElement(InboxPane, {
    paneLeft: 280,
    roster: {
      bots: [writer], rooms: [], byId: { writer }, roomsById: {},
      inbox: {
        count: 1, counts: { decide: 1, fix: 0, suggest: 0 },
        items: [{ id: 'handoff:bh-9', kind: 'handoff', group: 'decide', ref: 'bh-9', at: 50, botId: 'writer', sessionId: 'writer', surface: 'browser', text: 'Sign in' }],
      },
    },
    actions,
    useWork: pick => pick({ approvals: [], paused: [] }),
    useComputer: pick => pick({ asks: {}, holds: {} }),
    useBrowserHolds: pick => pick({ writer: { by: 'user', reason: 'takeover' } }),
    useSessionStatus: pick => pick(new Map()),
    useBotCompletions: pick => pick({}),
  }))
  const manualRow = rowOf(manualTree, 'handoff:bh-9')
  assert.equal(all(manualRow, node => node.type === 'button' && textOf(node) === 'Open in chat').length, 1, 'manual hold without callId falls back to single Open in chat card')
})
