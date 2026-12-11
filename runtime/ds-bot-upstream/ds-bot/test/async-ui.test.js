import assert from 'node:assert/strict'
import { test } from 'node:test'
import { panelHasStrip, stripMenuKeys } from '../src/client/side-model.js'
import { teamActions } from '../src/client/team-actions.js'

function fakeSource(initial) {
  let state = initial
  return {
    getSnapshot: () => state,
    set: (updater) => { state = typeof updater === 'function' ? updater(state) : updater },
  }
}

test('teamActions task deck, right-panel read-only task viewer, stopTask, sendTask, readTask, and panelHasStrip', async () => {
  const calls = []
  const ui = fakeSource({ details: null, view: 'details', task: null, taskDeck: null, approvalOpen: 'a', goalOpen: 'r1', goalCompose: null, menu: null, palette: null })
  const roster = fakeSource({ byId: { a: { id: 'a' } }, roomsById: {}, sideChats: {} })
  const actions = teamActions({
    call: async (name, body) => { calls.push([name, body]); return { ok: true } },
    after: p => p,
    partFor: id => id,
    roster,
    ui,
    live: fakeSource({}),
    cards: fakeSource({}),
    heldCards: fakeSource({}),
    turnClock: fakeSource({}),
  })

  assert.equal(panelHasStrip(false, 0, 0, true), true)
  assert.equal(panelHasStrip(false, 0, 0, false), false)
  assert.deepEqual(stripMenuKeys({ canBrowse: false, canSide: false, canTerminal: true, canFiles: false }), ['terminal'])
  assert.deepEqual(stripMenuKeys({ canBrowse: false, canSide: false, canTerminal: false, canFiles: false }), [])
  assert.deepEqual(stripMenuKeys({ canBrowse: true, canSide: true, canTerminal: true, canFiles: false }), ['new-tab', 'side', 'sep', 'terminal'])

  actions.openTaskDeck('a', 'k_1')
  assert.equal(ui.getSnapshot().taskDeck.targetId, 'a')
  assert.equal(ui.getSnapshot().taskDeck.taskId, 'k_1')
  assert.equal(ui.getSnapshot().approvalOpen, null)
  actions.openApproval('r1')
  assert.equal(ui.getSnapshot().approvalOpen, 'r1')
  assert.equal(ui.getSnapshot().taskDeck, null)
  actions.openTaskDeck('a', 'k_1')
  actions.toggleTaskDeck('a')
  assert.equal(ui.getSnapshot().taskDeck, null)
  actions.toggleTaskDeck('a')
  assert.equal(ui.getSnapshot().taskDeck.targetId, 'a')
  actions.toggleGoal('r1')
  assert.equal(ui.getSnapshot().taskDeck, null)
  assert.equal(ui.getSnapshot().goalOpen, 'r1')
  actions.closeTaskDeck()
  assert.equal(ui.getSnapshot().taskDeck, null)

  actions.openTask('dm-a', 'a', 'k_1')
  assert.equal(ui.getSnapshot().details, 'dm-a')
  assert.equal(ui.getSnapshot().view, 'task')
  assert.deepEqual(ui.getSnapshot().task, { botId: 'a', taskId: 'k_1' })

  // Returning to details tab without closing task, then switching chat via followPanel must clear task.
  actions.setPanelView('details')
  assert.equal(ui.getSnapshot().view, 'details')
  assert.deepEqual(ui.getSnapshot().task, { botId: 'a', taskId: 'k_1' })
  actions.followPanel('dm-b')
  assert.equal(ui.getSnapshot().details, 'dm-b')
  assert.equal(ui.getSnapshot().task, null)

  actions.openTask('dm-a', 'a', 'k_1')
  actions.closeTask()
  assert.equal(ui.getSnapshot().view, 'details')
  assert.equal(ui.getSnapshot().task, null)
  assert.equal(ui.getSnapshot().tab, null)

  await actions.stopTask('a', 'k_1')
  await actions.sendTask('a', 'k_1', 'Focus on API tests')
  await actions.readTask('a', 'k_1', null, true)
  assert.deepEqual(calls, [
    ['bot-stop-task', { botId: 'a', taskId: 'k_1' }],
    ['bot-task-send', { botId: 'a', taskId: 'k_1', text: 'Focus on API tests' }],
    ['bot-task-read', { botId: 'a', taskId: 'k_1', steps: true }],
  ])
})
