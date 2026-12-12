import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { cancelJumpToMountedMessage, createEarlierContinuation, findMessageRow, hasInlineEarlierParts, jumpToMountedMessage, jumpToMessageThroughHistory, messageAnchor, messageJumpTarget, sessionHistoryPaging } from '../src/client/message-jump.js'
import { teamActions } from '../src/client/team-core/actions.js'
import { stackReplies } from '../src/shared/group-replies.js'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

test('a palette response hit prefers the reply when its prompt has the same text', () => {
  const snippet = 'Repeat this phrase'
  const row = role => ({
    textContent: snippet,
    getAttribute: name => name === 'data-bt-message-session' ? 'session' : role,
  })
  const prompt = row('prompt')
  const reply = row('response')
  const root = { querySelectorAll: () => [prompt, reply] }
  const target = messageJumpTarget('session', { turn: 6, snippet, role: 'response' })
  assert.equal(findMessageRow(root, target), reply)
  assert.equal(findMessageRow(root, { ...target, synthetic: true }), reply)
  assert.equal(findMessageRow(root, { ...target, role: 'prompt' }), prompt)
  assert.equal(findMessageRow({ querySelectorAll: () => [prompt] }, target, false), undefined)
  assert.equal(findMessageRow(root, { ...target, snippet: 'not rendered' }), reply)
  assert.equal(findMessageRow(root, { ...target, role: undefined, snippet: 'not rendered' }), prompt)
  assert.equal(findMessageRow(root, { ...target, snippet: 'not rendered' }, false), undefined)
})

test('a response hit matches text across adjacent DOM paragraphs', () => {
  const text = (value, role) => ({
    textContent: value,
    getAttribute: name => name === 'data-bt-message-session' ? 'session' : role,
  })
  const prompt = text('What happened?', 'prompt')
  const reply = text('It happened here.还有更多。', 'response')
  const root = { querySelectorAll: () => [prompt, reply] }
  const target = messageJumpTarget('session', { turn: 6, snippet: '…here. 还有', role: 'response' })
  assert.equal(findMessageRow(root, target, false), reply)
  assert.equal(findMessageRow(root, { ...target, synthetic: true }), reply)
})

test('a synthetic DM hit finds a unique response even when its guessed turn differs', () => {
  const reply = (sessionId, turn) => ({
    textContent: 'Background work is done.',
    getAttribute: name => ({
      'data-bt-message-session': sessionId, 'data-bt-message-turn': String(turn), 'data-bt-message-role': 'response',
    })[name],
  })
  const match = reply('dm', 2)
  const rows = [reply('other', 7), match]
  const root = { querySelectorAll: selector => selector === '[data-bt-message-session]' ? rows : rows.filter(row => selector === `[data-bt-message-turn="${row.getAttribute('data-bt-message-turn')}"]`) }
  const target = messageJumpTarget('dm', { turn: 7, snippet: 'Background work is done.', role: 'response', synthetic: true })
  assert.equal(findMessageRow(root, target), match)
  rows.pop()
  assert.equal(findMessageRow(root, target), undefined)
  rows.push(match, reply('dm', 3))
  assert.equal(findMessageRow(root, target), undefined)
  assert.equal(messageJumpTarget('group', { ...target, group: true }), null)
})

test('a group result jump matches by messageId alone, including stacked roomSeqs', () => {
  const target = messageJumpTarget('room-1', { group: true, role: 'response', messageId: 'line:12' })
  assert.deepEqual(target, {
    sessionId: 'room-1',
    snippet: undefined,
    synthetic: false,
    role: 'response',
    group: true,
    messageId: 'line:12',
  })
  const attrs = messageAnchor('room-1', undefined, 'response', 'line:11', ['line:11', 'line:12'])
  assert.equal(attrs['data-bt-message-id'], 'line:11')
  assert.equal(attrs['data-bt-message-ids'], 'line:11 line:12')
  const row = { getAttribute: name => attrs[name] }
  const root = { querySelectorAll: selector => (selector === '[data-bt-message-id]' ? [row] : []) }
  assert.equal(findMessageRow(root, target), row)
  assert.equal(findMessageRow(root, { ...target, messageId: 'line:11' }), row)
  assert.equal(findMessageRow(root, { ...target, messageId: 'line:13' }), undefined)
})

test('a group result jump matches across earlier room parts via sessionIds', () => {
  const target = messageJumpTarget('room-part-2', {
    group: true,
    role: 'response',
    messageId: 'line:12',
    sessionIds: ['room-part-2', 'room-1', 'room-part-1'],
  })
  const earlierAttrs = messageAnchor('room-part-1', undefined, 'response', 'line:12')
  const unrelatedAttrs = messageAnchor('other-room', undefined, 'response', 'line:12')
  const earlierRow = { getAttribute: name => earlierAttrs[name] }
  const unrelatedRow = { getAttribute: name => unrelatedAttrs[name] }
  const root = { querySelectorAll: selector => (selector === '[data-bt-message-id]' ? [unrelatedRow, earlierRow] : []) }
  assert.equal(findMessageRow(root, target), earlierRow)
  assert.equal(findMessageRow(root, messageJumpTarget('room-part-2', { group: true, role: 'response', messageId: 'line:12' })), undefined)
})

test('stackReplies collects all roomSeqs across stacked posts from the same Bot', () => {
  const stacked = stackReplies([
    { botId: 'b', text: 'First update', roomSeq: 11, time: 100 },
    { botId: 'b', text: 'Final result', roomSeq: 12, time: 200 },
    { botId: 'c', text: 'Another bot', roomSeq: 13, time: 300 },
  ])
  assert.equal(stacked.length, 2)
  assert.deepEqual(stacked[0].roomSeqs, [11, 12])
  assert.deepEqual(stacked[1].roomSeqs, [13])
})


test('jumpToMountedMessage cancels a prior jump and its cancel stops later DOM queries', (t) => {
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  const timers = new Map()
  let nextId = 0
  globalThis.setTimeout = (fn, ms) => {
    const id = ++nextId
    timers.set(id, { fn, ms })
    return id
  }
  globalThis.clearTimeout = (id) => { timers.delete(id) }
  t.after(() => {
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
  })
  const fire = (id) => {
    const timer = timers.get(id)
    timers.delete(id)
    timer.fn()
  }

  let queries = 0
  const root = { querySelectorAll: () => { queries += 1; return [] } }
  const target = messageJumpTarget('session', { turn: 6, snippet: 'hello' })
  const first = jumpToMountedMessage(root, target, () => 'session', () => true)
  assert.equal(timers.size, 1)
  const second = jumpToMountedMessage(root, target, () => 'session', () => true)
  assert.equal(timers.size, 1, 'the newer jump cancels the older one before either polls')

  const [id] = timers.keys()
  fire(id)
  assert.equal(queries, 1)
  assert.equal(timers.size, 1, 'a missing row schedules the next poll')
  second()
  assert.equal(timers.size, 0, 'the returned cancel clears the next poll')
  assert.equal(queries, 1, 'no detached DOM query runs after cancellation')

  jumpToMountedMessage(root, target, () => 'session', () => true)
  assert.equal(timers.size, 1)
  cancelJumpToMountedMessage(root)
  assert.equal(timers.size, 0, 'the root-level cancel path clears the in-flight jump')

  let cancelDuringQuery
  const cancellingRoot = { querySelectorAll: () => { cancelDuringQuery?.(); return [] } }
  cancelDuringQuery = jumpToMountedMessage(cancellingRoot, target, () => 'session', () => true)
  assert.equal(timers.size, 1)
  const [cancelId] = timers.keys()
  fire(cancelId)
  assert.equal(timers.size, 0, 'a cancel during the DOM query does not schedule another poll')
  first()
  second()
})

function createOutcomeWaiter(timeoutMs = 5_000) {
  const outcomes = []
  let settled = false
  let resolveWait
  let rejectWait
  const promise = new Promise((resolve, reject) => {
    resolveWait = resolve
    rejectWait = reject
  })
  const timer = setTimeout(() => {
    if (settled) return
    settled = true
    rejectWait(new Error(`jumpToMessageThroughHistory did not finish within ${timeoutMs}ms`))
  }, timeoutMs)
  const onFinished = (outcome) => {
    outcomes.push(outcome)
    if (settled) return
    settled = true
    clearTimeout(timer)
    resolveWait(outcome)
  }
  return {
    outcomes,
    onFinished,
    wait: () => promise,
    cleanup: () => clearTimeout(timer),
  }
}

test('jumpToMessageThroughHistory pages older history until the row mounts', async () => {
  const attrs = messageAnchor('room-1', undefined, 'response', 'line:12')
  const mounted = []
  const row = { getAttribute: name => attrs[name], scrollIntoView() {}, classList: { add() {}, remove() {} } }
  const root = { querySelectorAll: selector => (selector === '[data-bt-message-id]' ? [...mounted] : []) }
  const target = messageJumpTarget('room-1', { group: true, role: 'response', messageId: 'line:12' })
  let pages = 0
  let more = true
  const waiter = createOutcomeWaiter()
  const paging = {
    ready: () => true,
    hasMore: () => more,
    loading: () => false,
    loadOlder: () => {
      pages += 1
      if (pages === 3) { mounted.push(row); more = false }
    },
  }
  const cancel = jumpToMessageThroughHistory(root, target, () => 'room-1', () => true, paging, {
    settleMs: 0,
    onFinished: waiter.onFinished,
  })
  try {
    await waiter.wait()
  } finally {
    cancel()
    waiter.cleanup()
  }
  assert.equal(waiter.outcomes[0], 'found')
  assert.ok(pages >= 1 && pages <= 3, `pages ${pages} between 1 and 3`)
})

test('jumpToMessageThroughHistory reports exhaustion when history ends without the row', async () => {
  const root = { querySelectorAll: () => [] }
  const target = messageJumpTarget('room-1', { group: true, role: 'response', messageId: 'line:12' })
  const waiter = createOutcomeWaiter()
  const paging = {
    ready: () => true,
    hasMore: () => false,
    loading: () => false,
    loadOlder: () => { throw new Error('must not be called when nothing is left') },
  }
  const cancel = jumpToMessageThroughHistory(root, target, () => 'room-1', () => true, paging, {
    settleMs: 0,
    onFinished: waiter.onFinished,
  })
  try {
    await waiter.wait()
  } finally {
    cancel()
    waiter.cleanup()
  }
  assert.deepEqual(waiter.outcomes, ['exhausted'])
})

test('jumpToMessageThroughHistory caps automatic paging and reports limited', async () => {
  const root = { querySelectorAll: () => [] }
  const target = messageJumpTarget('room-1', { group: true, role: 'response', messageId: 'line:12' })
  const waiter = createOutcomeWaiter()
  let pages = 0
  const paging = {
    ready: () => true,
    hasMore: () => true,
    loading: () => false,
    loadOlder: () => { pages += 1 },
  }
  const cancel = jumpToMessageThroughHistory(root, target, () => 'room-1', () => true, paging, {
    settleMs: 0,
    maxPages: 3,
    onFinished: waiter.onFinished,
  })
  try {
    await waiter.wait()
  } finally {
    cancel()
    waiter.cleanup()
  }
  assert.deepEqual(waiter.outcomes, ['limited'])
  assert.equal(pages, 3)
})

test('jumpToMessageThroughHistory without paging support ends unavailable after the settle window', async () => {
  const root = { querySelectorAll: () => [] }
  const target = messageJumpTarget('room-1', { group: true, role: 'response', messageId: 'line:12' })
  const waiter = createOutcomeWaiter()
  const cancel = jumpToMessageThroughHistory(root, target, () => 'room-1', () => true, null, {
    settleMs: 100,
    onFinished: waiter.onFinished,
  })
  try {
    await waiter.wait()
  } finally {
    cancel()
    waiter.cleanup()
  }
  assert.deepEqual(waiter.outcomes, ['unavailable'])
})

test('jumpToMessageThroughHistory never reports after cancel or supersede', async () => {
  const root = { querySelectorAll: () => [] }
  const target = messageJumpTarget('room-1', { group: true, role: 'response', messageId: 'line:12' })
  const outcomes = []
  const paging = { ready: () => true, hasMore: () => true, loading: () => false, loadOlder: () => {} }
  const cancel = jumpToMessageThroughHistory(root, target, () => 'room-1', () => true, paging, {
    settleMs: 0, maxPages: 5,
    onFinished: outcome => outcomes.push(['first', outcome]),
  })
  // Superseded by a newer jump on the same root: the first must stay silent.
  jumpToMessageThroughHistory(root, target, () => 'room-1', () => true, paging, {
    settleMs: 0, maxPages: 5,
    onFinished: outcome => outcomes.push(['second', outcome]),
  })
  cancel()
  await new Promise(resolve => setTimeout(resolve, 1200))
  assert.equal(outcomes.filter(([which]) => which === 'first').length, 0)
  assert.equal(outcomes.filter(([which]) => which === 'second').length, 1)
  assert.equal(outcomes.find(([which]) => which === 'second')[1], 'limited')
})

test('sessionHistoryPaging adapts the session-controller object shape', () => {
  const session = {
    openState: 'cold', hasMore: false, loadingOlder: false, historyLoadStatus: 'idle',
    loadOlder() { this.loadOlderCalls = (this.loadOlderCalls ?? 0) + 1 },
  }
  const paging = sessionHistoryPaging(session)
  assert.equal(paging.ready(), false)
  assert.equal(paging.hasMore(), false)
  assert.equal(paging.loading(), false)
  assert.equal(paging.failed(), false)
  paging.loadOlder()
  assert.equal(session.loadOlderCalls, 1)
  session.openState = 'open'
  session.hasMore = true
  session.loadingOlder = true
  assert.equal(paging.ready(), true)
  assert.equal(paging.hasMore(), true)
  assert.equal(paging.loading(), true)
  session.loadingOlder = false
  session.historyLoadStatus = 'error'
  assert.equal(paging.failed(), true)
  assert.equal(sessionHistoryPaging(undefined), null)
})

test('jumpToMessageThroughHistory stops retrying a failing page instead of burning the budget', async () => {
  const root = { querySelectorAll: () => [] }
  const target = messageJumpTarget('room-1', { group: true, role: 'response', messageId: 'line:12' })
  const waiter = createOutcomeWaiter()
  let pages = 0
  const paging = {
    ready: () => true,
    hasMore: () => true,
    loading: () => false,
    failed: () => true,
    loadOlder: () => { pages += 1 },
  }
  const cancel = jumpToMessageThroughHistory(root, target, () => 'room-1', () => true, paging, {
    settleMs: 0, maxPages: 20,
    onFinished: waiter.onFinished,
  })
  try {
    await waiter.wait()
  } finally {
    cancel()
    waiter.cleanup()
  }
  assert.deepEqual(waiter.outcomes, ['unavailable'])
  assert.ok(pages <= 3, `failing pages retried at most a couple of times, got ${pages}`)
})

test('jumpToMessageThroughHistory resolves a stream lost mid-paging instead of polling forever', async () => {
  const root = { querySelectorAll: () => [] }
  const target = messageJumpTarget('room-1', { group: true, role: 'response', messageId: 'line:12' })
  const outcomes = []
  let open = true
  let pages = 0
  const paging = {
    ready: () => open,
    hasMore: () => true,
    loading: () => false,
    loadOlder: () => {
      pages += 1
      if (pages === 1) open = false
    },
  }
  jumpToMessageThroughHistory(root, target, () => 'room-1', () => true, paging, {
    settleMs: 0, maxPages: 20,
    onFinished: outcome => outcomes.push(outcome),
  })
  await new Promise(resolve => setTimeout(resolve, 6500))
  assert.deepEqual(outcomes, ['unavailable'])
})

test('jumpToMessageThroughHistory starts the earlier-parts continuation when the session stream runs out', async () => {
  const attrs = messageAnchor('room-part-1', undefined, 'response', 'line:42')
  const mounted = []
  const row = { getAttribute: name => attrs[name], scrollIntoView() {}, classList: { add() {}, remove() {} } }
  const root = { querySelectorAll: selector => (selector === '[data-bt-message-id]' ? [...mounted] : []) }
  const target = messageJumpTarget('room-part-2', {
    group: true, role: 'response', messageId: 'line:42',
    sessionIds: ['room-part-2', 'room-part-1'],
  })
  const outcomes = []
  let started = 0
  const continuation = {
    start: () => { started += 1 },
    done: () => false,
    failed: () => false,
  }
  // The session stream is already exhausted: without the continuation this is the old
  // false "exhausted". The continuation starts instead, the earlier part mounts the
  // row, and the jump is found.
  const paging = { ready: () => true, hasMore: () => false, loading: () => false, loadOlder: () => { throw new Error('must not page') } }
  jumpToMessageThroughHistory(root, target, () => 'room-part-2', () => true, paging, {
    settleMs: 0,
    continuation,
    onFinished: outcome => outcomes.push(outcome),
  })
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.ok(started >= 1, `continuation started, got ${started}`)
  assert.equal(outcomes.length, 0, 'no verdict while earlier parts still load')
  mounted.push(row)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.deepEqual(outcomes, ['found'])
})

test('jumpToMessageThroughHistory reports exhausted only once the continuation is done too', async () => {
  const root = { querySelectorAll: () => [] }
  const target = messageJumpTarget('room-part-2', { group: true, role: 'response', messageId: 'line:42' })
  const outcomes = []
  let done = false
  const continuation = {
    start: () => { setTimeout(() => { done = true }, 100) },
    done: () => done,
    failed: () => false,
  }
  const paging = { ready: () => true, hasMore: () => false, loading: () => false, loadOlder: () => { throw new Error('must not page') } }
  jumpToMessageThroughHistory(root, target, () => 'room-part-2', () => true, paging, {
    settleMs: 0,
    continuation,
    onFinished: outcome => outcomes.push(outcome),
  })
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(outcomes.length, 0, 'not exhausted while the earlier parts still walk')
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.deepEqual(outcomes, ['exhausted'])
})

test('jumpToMessageThroughHistory reports a failed continuation as unavailable', async () => {
  const root = { querySelectorAll: () => [] }
  const target = messageJumpTarget('room-part-2', { group: true, role: 'response', messageId: 'line:42' })
  const outcomes = []
  const continuation = { start: () => {}, done: () => false, failed: () => true }
  const paging = { ready: () => true, hasMore: () => false, loading: () => false, loadOlder: () => { throw new Error('must not page') } }
  jumpToMessageThroughHistory(root, target, () => 'room-part-2', () => true, paging, {
    settleMs: 0,
    continuation,
    onFinished: outcome => outcomes.push(outcome),
  })
  await new Promise(resolve => setTimeout(resolve, 400))
  assert.deepEqual(outcomes, ['unavailable'])
})

function makeUiStore(initial = {}) {
  let state = initial
  const listeners = new Set()
  return {
    getSnapshot: () => state,
    set: (next) => {
      state = typeof next === 'function' ? next(state) : next
      for (const fn of listeners) fn()
    },
    subscribe: (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    useUi: pick => pick(state),
  }
}

test('P1 #1: single-part and clean-part groups skip earlierContinuation, unmounted handoff ends unavailable quickly, and capped reports limited immediately', async () => {
  const ui = makeUiStore({})
  const singlePartRoom = { id: 'r1', sessionId: 'r1', ownParts: [] }
  const cleanPartRoom = { id: 'r2', sessionId: 'r2-p2', ownParts: ['r2'], cleanParts: ['r2'] }
  const handoffRoom = { id: 'r3', sessionId: 'r3-p2', ownParts: ['r3'], cleanParts: [] }
  const mixedHandoffRoom = { id: 'r4', sessionId: 'r4-p3', ownParts: ['r4', 'r4-p2'], cleanParts: ['r4'] }

  assert.equal(hasInlineEarlierParts(singlePartRoom, 'r1'), false)
  assert.equal(hasInlineEarlierParts(cleanPartRoom, 'r2-p2'), false)
  assert.equal(hasInlineEarlierParts(handoffRoom, 'r3'), false, 'oldest part itself has no earlier part before it')
  assert.equal(hasInlineEarlierParts(handoffRoom, 'r3-p2'), true)
  assert.equal(hasInlineEarlierParts(mixedHandoffRoom, 'r4-p3'), true)

  assert.equal(createEarlierContinuation({ sessionId: 'r1', messageId: 'line:1', room: singlePartRoom, ui }), undefined)
  assert.equal(createEarlierContinuation({ sessionId: 'r2-p2', messageId: 'line:1', room: cleanPartRoom, ui }), undefined)

  // Single-part / clean-part group resolves 'exhausted' immediately (no 45s hang or false 'limited')
  const pagingDone = { ready: () => true, hasMore: () => false, loading: () => false, loadOlder: () => {} }
  const singleOutcomes = []
  jumpToMessageThroughHistory({ querySelectorAll: () => [] }, messageJumpTarget('r1', { group: true, role: 'response', messageId: 'line:1' }), () => 'r1', () => true, pagingDone, {
    settleMs: 0,
    maxDurationMs: 45_000,
    continuation: createEarlierContinuation({ sessionId: 'r1', messageId: 'line:1', room: singlePartRoom, ui }),
    onFinished: outcome => singleOutcomes.push(outcome),
  })
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.deepEqual(singleOutcomes, ['exhausted'])
  assert.equal(ui.getSnapshot().jumpEarlier, undefined)

  // Handoff group whose EarlierParts never mounts exits 'unavailable' after mount grace
  // timeout: nothing was searched in the collapsed parts, so 'exhausted' would be a lie —
  // only an explicit done() verdict earns 'exhausted'.
  const unmountedOutcomes = []
  const unmountedCont = createEarlierContinuation({
    sessionId: 'r3-p2',
    messageId: 'line:9',
    room: handoffRoom,
    ui,
    isMounted: () => false,
  })
  jumpToMessageThroughHistory({ querySelectorAll: () => [] }, messageJumpTarget('r3-p2', { group: true, role: 'response', messageId: 'line:9' }), () => 'r3-p2', () => true, pagingDone, {
    settleMs: 0,
    maxDurationMs: 45_000,
    continuationMountTimeoutMs: 120,
    continuation: unmountedCont,
    onFinished: outcome => unmountedOutcomes.push(outcome),
  })
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.deepEqual(unmountedOutcomes, ['unavailable'])
  assert.equal(ui.getSnapshot().jumpEarlier, null, 'unmounted fallback cleans up ui.jumpEarlier')

  // Explicit 'limited' status from EarlierParts (20-page cap) resolves 'limited' immediately instead of waiting 45s
  const cappedOutcomes = []
  const cappedCont = createEarlierContinuation({
    sessionId: 'r3-p2',
    messageId: 'line:99',
    room: handoffRoom,
    ui,
    isMounted: () => true,
  })
  jumpToMessageThroughHistory({ querySelectorAll: () => [] }, messageJumpTarget('r3-p2', { group: true, role: 'response', messageId: 'line:99' }), () => 'r3-p2', () => true, pagingDone, {
    settleMs: 0,
    maxDurationMs: 45_000,
    continuation: cappedCont,
    onFinished: outcome => cappedOutcomes.push(outcome),
  })
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(ui.getSnapshot().jumpEarlier?.status, 'loading')
  const { finishEarlierJump } = teamActions({ call: async () => {}, after: p => p, partFor: id => id, roster: { getSnapshot: () => ({}) }, ui })
  finishEarlierJump('limited', ui.getSnapshot().jumpEarlier.id)
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.deepEqual(cappedOutcomes, ['limited'])
  assert.equal(ui.getSnapshot().jumpEarlier, null)
})

test('P2: a delayed-mount earlier-parts surface is not falsely reported unavailable', async () => {
  const ui = makeUiStore({})
  const room = { id: 'r3', sessionId: 'r3-p2', ownParts: ['r3'], cleanParts: [] }
  const pagingDone = { ready: () => true, hasMore: () => false, loading: () => false, loadOlder: () => {} }
  let mounted = false
  // The surface mounts 100ms after start — delayed (React render latency) but inside the
  // 200ms grace. The mount check must not fire before the deadline: the walk proceeds and
  // its explicit 'done' verdict earns 'exhausted'.
  const delayedCont = createEarlierContinuation({
    sessionId: 'r3-p2',
    messageId: 'line:9',
    room,
    ui,
    isMounted: () => mounted,
  })
  const outcomes = []
  const { finishEarlierJump } = teamActions({ call: async () => {}, after: p => p, partFor: id => id, roster: { getSnapshot: () => ({}) }, ui })
  jumpToMessageThroughHistory({ querySelectorAll: () => [] }, messageJumpTarget('r3-p2', { group: true, role: 'response', messageId: 'line:9' }), () => 'r3-p2', () => true, pagingDone, {
    settleMs: 0,
    maxDurationMs: 45_000,
    continuationMountTimeoutMs: 200,
    continuation: delayedCont,
    onFinished: outcome => outcomes.push(outcome),
  })
  setTimeout(() => { mounted = true }, 100)
  setTimeout(() => finishEarlierJump('done', ui.getSnapshot().jumpEarlier?.id), 350)
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.deepEqual(outcomes, [], 'no verdict while the surface is still mounting within the grace window')
  assert.equal(ui.getSnapshot().jumpEarlier?.status, 'loading')
  await new Promise(resolve => setTimeout(resolve, 450))
  assert.deepEqual(outcomes, ['exhausted'], 'grace-mounted walk that completes reports exhausted, not unavailable')
})

test('P2: finishEarlierJump with a stale id must not pollute a newer jump', async () => {
  const ui = makeUiStore({})
  const { finishEarlierJump } = teamActions({ call: async () => {}, after: p => p, partFor: id => id, roster: { getSnapshot: () => ({}) }, ui })
  // A stale verdict for jump 1 arrives after jump 2 already owns ui.jumpEarlier: ignored.
  ui.set(state => ({ ...state, jumpEarlier: { id: 2, sessionId: 'r1-p2', messageId: 'line:5', status: 'loading' } }))
  finishEarlierJump('done', 1)
  assert.deepEqual(ui.getSnapshot().jumpEarlier, { id: 2, sessionId: 'r1-p2', messageId: 'line:5', status: 'loading' }, 'stale id must not overwrite the newer jump')
  finishEarlierJump(null, 1)
  assert.deepEqual(ui.getSnapshot().jumpEarlier, { id: 2, sessionId: 'r1-p2', messageId: 'line:5', status: 'loading' }, 'stale id must not clear the newer jump')
  // The matching id lands its verdict.
  finishEarlierJump('done', 2)
  assert.equal(ui.getSnapshot().jumpEarlier?.status, 'done')
  // Without an id (legacy callers) the verdict still applies.
  ui.set(state => ({ ...state, jumpEarlier: { id: 3, sessionId: 'r1-p2', messageId: 'line:6', status: 'loading' } }))
  finishEarlierJump('limited')
  assert.equal(ui.getSnapshot().jumpEarlier?.status, 'limited')
})

test('P1 #2: cancel(), !isCurrent(), openAgentSession, and plugin dispose never leave ui.jumpEarlier stuck on loading', async () => {
  const ui = makeUiStore({})
  const room = { id: 'r1', sessionId: 'r1-p2', ownParts: ['r1'], cleanParts: [] }
  const pagingDone = { ready: () => true, hasMore: () => false, loading: () => false, loadOlder: () => {} }
  const target = messageJumpTarget('r1-p2', { group: true, role: 'response', messageId: 'line:10' })

  // 1. Direct cancel() clears ui.jumpEarlier
  const outcomes1 = []
  const cont1 = createEarlierContinuation({ sessionId: 'r1-p2', messageId: 'line:10', room, ui, isMounted: () => true })
  const cancel1 = jumpToMessageThroughHistory({ querySelectorAll: () => [] }, target, () => 'r1-p2', () => true, pagingDone, {
    settleMs: 0,
    continuation: cont1,
    onFinished: outcome => outcomes1.push(outcome),
  })
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(ui.getSnapshot().jumpEarlier?.status, 'loading')
  cancel1()
  assert.equal(ui.getSnapshot().jumpEarlier, null, 'cancel() must clear ui.jumpEarlier')
  assert.deepEqual(outcomes1, [])

  // 2. Switching away (!isCurrent()) clears ui.jumpEarlier without firing onFinished
  let current = true
  const outcomes2 = []
  const cont2 = createEarlierContinuation({ sessionId: 'r1-p2', messageId: 'line:10', room, ui, isMounted: () => true })
  jumpToMessageThroughHistory({ querySelectorAll: () => [] }, target, () => 'r1-p2', () => current, pagingDone, {
    settleMs: 0,
    continuation: cont2,
    onFinished: outcome => outcomes2.push(outcome),
  })
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(ui.getSnapshot().jumpEarlier?.status, 'loading')
  current = false
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(ui.getSnapshot().jumpEarlier, null, '!isCurrent() finish must clear ui.jumpEarlier')
  assert.deepEqual(outcomes2, [], 'stale jump must not fire onFinished after navigation moved away')

  // 3. Stale jump cancel must never clobber a newer jump's ui.jumpEarlier
  const contA = createEarlierContinuation({ sessionId: 'r1-p2', messageId: 'line:11', room, ui, isMounted: () => true })
  const contB = createEarlierContinuation({ sessionId: 'r1-p2', messageId: 'line:12', room, ui, isMounted: () => true })
  contA.start()
  contB.start()
  contA.cancel()
  assert.equal(ui.getSnapshot().jumpEarlier?.messageId, 'line:12', 'old continuation cancel must not clear newer jump')
  contB.cancel()
  assert.equal(ui.getSnapshot().jumpEarlier, null)

  // 4. index.js disposes and openAgentSession both call clearEarlierJump()
  const indexSrc = readFileSync(new URL('../src/client/index.js', import.meta.url), 'utf8')
  assert.match(indexSrc, /ctx\.effect\(\(\) => \(\) => \{\s*cancelMessageJump\?\.\(\)\s*cancelMessageJump = null\s*clearEarlierJump\(\)/)
  assert.match(indexSrc, /openAgentSession: \(sessionId\) => \{\s*nav\.bumpNavSeq\(\)\s*cancelMessageJump\?\.\(\)\s*cancelMessageJump = null\s*clearEarlierJump\(\)/)
})

test('P1 #4: sessionHistoryPaging uses SessionFace.getSnapshot() and lazy binding resolution waits for async session binding', async () => {
  // Strict SessionFace contract: lifecycle fields live ONLY in private fields exposed via getSnapshot()
  class StrictSessionFace {
    #openState = 'cold'
    #hasMore = false
    #loadingOlder = false
    #historyLoadStatus = 'idle'
    loadOlderCalls = 0

    constructor(onLoadOlder) {
      this._onLoadOlder = onLoadOlder
    }

    setState(patch) {
      if ('openState' in patch) this.#openState = patch.openState
      if ('hasMore' in patch) this.#hasMore = patch.hasMore
      if ('loadingOlder' in patch) this.#loadingOlder = patch.loadingOlder
      if ('historyLoadStatus' in patch) this.#historyLoadStatus = patch.historyLoadStatus
    }

    getSnapshot() {
      return {
        openState: this.#openState,
        hasMore: this.#hasMore,
        loadingOlder: this.#loadingOlder,
        historyLoadStatus: this.#historyLoadStatus,
      }
    }

    async loadOlder() {
      this.loadOlderCalls += 1
      return this._onLoadOlder?.(this)
    }
  }

  let liveBinding
  const mounted = []
  const attrs = messageAnchor('s-lazy', undefined, 'response', 'line:77')
  const targetRow = { getAttribute: name => attrs[name], scrollIntoView() {}, classList: { add() {}, remove() {} } }
  const root = { querySelectorAll: selector => (selector === '[data-bt-message-id]' ? mounted.slice() : []) }

  const face = new StrictSessionFace((self) => {
    self.setState({ loadingOlder: true })
    setTimeout(() => {
      mounted.push(targetRow)
      self.setState({ loadingOlder: false, hasMore: false, historyLoadStatus: 'idle' })
    }, 30)
  })
  // Verify private fields are NOT directly readable on the SessionFace instance
  assert.equal(face.openState, undefined)
  assert.equal(face.hasMore, undefined)
  assert.equal(face.loadingOlder, undefined)
  assert.equal(face.historyLoadStatus, undefined)

  const lazyPaging = sessionHistoryPaging(() => liveBinding?.session)
  assert.equal(lazyPaging.ready(), false)

  // Binding arrives asynchronously 120ms later (simulating show(target) running async ctx.sessions.refresh())
  setTimeout(() => {
    face.setState({ openState: 'open', hasMore: true })
    liveBinding = { session: face }
  }, 120)

  const outcomes = []
  const target = messageJumpTarget('s-lazy', { group: true, role: 'response', messageId: 'line:77' })
  jumpToMessageThroughHistory(root, target, () => 's-lazy', () => true, lazyPaging, {
    settleMs: 0,
    notReadyTimeoutMs: 1000,
    onFinished: outcome => outcomes.push(outcome),
  })
  await new Promise(resolve => setTimeout(resolve, 450))
  assert.deepEqual(outcomes, ['found'])
  assert.equal(face.loadOlderCalls, 1)

  // Verify index.js historyPaging resolves ctx.sessions.binding lazily inside a getter
  const indexSrc = readFileSync(new URL('../src/client/index.js', import.meta.url), 'utf8')
  assert.match(indexSrc, /const historyPaging = \(sessionId\) => \{\s*if \(typeof ctx\.sessions\?\.binding !== 'function'\) return null\s*return sessionHistoryPaging\(\(\) => \{/)
})

test('P2 #1: a fast failure (< PAGE_GAP_MS) still gets one real retry instead of double-counting failure across the gap', async () => {
  const attrs = messageAnchor('room-fast', undefined, 'response', 'line:55')
  const mounted = []
  const row = { getAttribute: name => attrs[name], scrollIntoView() {}, classList: { add() {}, remove() {} } }
  const root = { querySelectorAll: selector => (selector === '[data-bt-message-id]' ? mounted.slice() : []) }
  const target = messageJumpTarget('room-fast', { group: true, role: 'response', messageId: 'line:55' })

  // Case 1: Page 1 fails synchronously (< 150ms), Page 2 (retry) succeeds and mounts the row
  let calls = 0
  let failed = false
  const pagingRecover = {
    ready: () => true,
    hasMore: () => true,
    loading: () => false,
    failed: () => failed,
    loadOlder: () => {
      calls += 1
      if (calls === 1) {
        failed = true
      } else {
        failed = false
        mounted.push(row)
      }
    },
  }
  const recoverOutcomes = []
  jumpToMessageThroughHistory(root, target, () => 'room-fast', () => true, pagingRecover, {
    settleMs: 0,
    onFinished: outcome => recoverOutcomes.push(outcome),
  })
  await new Promise(resolve => setTimeout(resolve, 450))
  assert.equal(calls, 2, 'fast failure must wait PAGE_GAP_MS and perform 1 real retry')
  assert.deepEqual(recoverOutcomes, ['found'])

  // Case 2: Both initial call and retry fail fast -> exactly 2 calls then 'unavailable'
  let failCalls = 0
  const pagingAlwaysFail = {
    ready: () => true,
    hasMore: () => true,
    loading: () => false,
    failed: () => failCalls > 0,
    loadOlder: () => { failCalls += 1 },
  }
  const failOutcomes = []
  jumpToMessageThroughHistory({ querySelectorAll: () => [] }, target, () => 'room-fast', () => true, pagingAlwaysFail, {
    settleMs: 0,
    onFinished: outcome => failOutcomes.push(outcome),
  })
  await new Promise(resolve => setTimeout(resolve, 450))
  assert.equal(failCalls, 2, 'two consecutive fast failures must perform 1 initial + 1 retry before giving up')
  assert.deepEqual(failOutcomes, ['unavailable'])
})

test('P1 #1 + #3 linkage: EarlierParts ignores stale previous-session view on switch/rollover, drives hit to found, and reports capped as limited immediately', async () => {
  const code = await loadClientBundle("export { EarlierParts } from './src/client/cells.js'")
  const { React, render, unmount } = makeStatefulReact()
  const mod = { exports: {} }
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    require: name => (name === 'react' ? React : name === 'react-dom' ? { createPortal: node => node } : {}),
    window: { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
    document: { body: {}, documentElement: { hasAttribute: () => false }, addEventListener() {}, removeEventListener() {} },
    setTimeout,
    clearTimeout,
    queueMicrotask,
  })
  const { EarlierParts } = mod.exports

  const roomA = { id: 'room-a', sessionId: 'room-a-p2', name: 'Room A', ownParts: ['room-a-p1'], cleanParts: [] }
  const roomB = { id: 'room-b', sessionId: 'room-b-p3', name: 'Room B', ownParts: ['room-b-p1', 'room-b-p2'], cleanParts: [] }
  const roster = {
    byId: {},
    roomsById: {
      'room-a': roomA, 'room-a-p1': roomA, 'room-a-p2': roomA,
      'room-b': roomB, 'room-b-p1': roomB, 'room-b-p2': roomB, 'room-b-p3': roomB,
    },
    bots: [],
    rooms: [roomA, roomB],
    exchangeTurns: {},
  }

  const ui = makeUiStore({})
  const mountedCounts = new Map()
  const { finishEarlierJump, noteEarlierMounted } = teamActions({ call: async () => {}, after: p => p, partFor: id => id, roster: { getSnapshot: () => roster }, ui, earlierMounted: mountedCounts })
  const finishedCalls = []

  // Helper to collect rendered [data-bt-message-id] nodes from the virtual tree for jumpToMessageThroughHistory
  let latestTree = null
  const findRowsInTree = (node, out = []) => {
    if (Array.isArray(node)) { for (const child of node) findRowsInTree(child, out); return out }
    if (!node || typeof node !== 'object') return out
    if (typeof node.props?.['data-bt-message-id'] === 'string') {
      out.push({
        getAttribute: name => node.props[name],
        scrollIntoView() {},
        classList: { add() {}, remove() {} },
      })
    }
    for (const child of node.children ?? []) findRowsInTree(child, out)
    return out
  }
  const domRoot = {
    querySelectorAll: selector => (selector === '[data-bt-message-id]' ? findRowsInTree(latestTree) : []),
  }

  let resolveRoomBFirstPage
  let resolveRoomBPart3
  let roomBPagesRequested = 0
  const actions = {
    noteEarlierMounted,
    finishEarlierJump: (status) => { finishedCalls.push(status); finishEarlierJump(status) },
    earlier: async (sid, cursor) => {
      if (sid === 'room-a-p2') return { items: [], btw: [], cursor: null, startedAt: 1 }
      if (sid === 'room-b-p2') {
        roomBPagesRequested += 1
        if (cursor === undefined) {
          return await new Promise((resolve) => { resolveRoomBFirstPage = resolve })
        }
        return {
          items: [{ kind: 'post', botId: 'b1', seq: 99, messageId: 'line:99', text: 'Found across parts', time: 100 }],
          btw: [],
          cursor: null,
          startedAt: 1,
        }
      }
      if (sid === 'room-b-p3') {
        return await new Promise((resolve) => { resolveRoomBPart3 = resolve })
      }
      return { items: [], btw: [], cursor: null, startedAt: 1 }
    },
  }

  const draw = (sid) => {
    latestTree = render(React.createElement(EarlierParts, { sessionId: sid, roster, actions, useUi: ui.useUi }))
    return latestTree
  }

  try {
    // 1. Mount on Room A and let its earlier history settle with cursor: null
    draw('room-a-p2')
    await new Promise(resolve => setImmediate(resolve))
    draw('room-a-p2')
    assert.equal(mountedCounts.get('room-a-p2'), 1)

    // 2. Switch to Room B AND immediately start a jump to line:99 via jumpToMessageThroughHistory
    const contB = createEarlierContinuation({
      sessionId: 'room-b-p2',
      messageId: 'line:99',
      room: roomB,
      ui,
      isMounted: sid => (mountedCounts.get(sid) ?? 0) > 0,
    })
    const jumpOutcomes = []
    const targetB = messageJumpTarget('room-b-p2', {
      group: true,
      role: 'response',
      messageId: 'line:99',
      sessionIds: ['room-b-p2', 'room-b-p1'],
    })
    const pagingDone = { ready: () => true, hasMore: () => false, loading: () => false, loadOlder: () => {} }
    jumpToMessageThroughHistory(domRoot, targetB, () => 'room-b-p2', () => true, pagingDone, {
      settleMs: 0,
      continuation: contB,
      onFinished: outcome => jumpOutcomes.push(outcome),
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(ui.getSnapshot().jumpEarlier?.status, 'loading')

    // First render after switching sessionId from room-a-p2 -> room-b-p2 still has stale room-a-p2 view (cursor: null, loading: false).
    // Reset effect runs first and jump effect checks view.sessionId !== sessionId || busy.current -> MUST NOT report 'done'!
    draw('room-b-p2')
    assert.deepEqual(finishedCalls, [], 'switching sessions with stale cursor:null view must NOT falsely finishEarlierJump("done")')
    assert.equal(mountedCounts.get('room-b-p2'), 1)
    assert.equal(roomBPagesRequested, 1)

    // Resolve Room B page 0 (no hit yet, returns cursor for page 1)
    resolveRoomBFirstPage({ items: [{ kind: 'post', botId: 'b1', seq: 105, messageId: 'line:105', text: 'Newer', time: 200 }], btw: [], cursor: { part: 0, before: 105 }, startedAt: 2 })
    await new Promise(resolve => setImmediate(resolve))
    // Re-render commits page 0 -> jump effect automatically triggers page 1!
    draw('room-b-p2')
    await new Promise(resolve => setImmediate(resolve))
    // Re-render mounts page 1 containing line:99 into DOM!
    draw('room-b-p2')
    assert.equal(roomBPagesRequested, 2, 'jump effect automatically paged into page 1')
    assert.deepEqual(finishedCalls, [], 'hit stops steering without falsely reporting exhausted/error')

    // Wait for jumpToMessageThroughHistory DOM poll to find line:99 and finish 'found'
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.deepEqual(jumpOutcomes, ['found'])
    assert.equal(ui.getSnapshot().jumpEarlier, null, 'found jump clears ui.jumpEarlier')

    // 2b. Same-owner part rollover (room-b-p2 -> room-b-p3) runs silent reload (busy.current === true while view.loading === false):
    // jump effect must wait instead of calling finishEarlierJump('done') on stale room-b-p2 view (cursor: null)
    ui.set(state => ({ ...state, jumpEarlier: { id: 999, sessionId: 'room-b-p3', messageId: 'line:88', status: 'loading' } }))
    draw('room-b-p3')
    assert.deepEqual(finishedCalls, [], 'same-owner silent rollover must not falsely finishEarlierJump while busy.current is true')
    resolveRoomBPart3({ items: [], btw: [], cursor: null, startedAt: 3 })
    await new Promise(resolve => setImmediate(resolve))
    draw('room-b-p3')
    assert.deepEqual(finishedCalls, ['done'], 'once silent rollover completes with no match and null cursor, finishEarlierJump("done") runs')
  } finally {
    unmount()
  }

  // 3. End-to-end 20-page cap in EarlierParts explicitly reports 'limited' so jumpToMessageThroughHistory exits immediately
  const uiCap = makeUiStore({})
  const mountedCap = new Map()
  const capFinished = []
  const { finishEarlierJump: finishCap, noteEarlierMounted: noteCapMounted } = teamActions({ call: async () => {}, after: p => p, partFor: id => id, roster: { getSnapshot: () => roster }, ui: uiCap, earlierMounted: mountedCap })
  let capPageNum = 0
  const capActions = {
    noteEarlierMounted: noteCapMounted,
    finishEarlierJump: (status) => { capFinished.push(status); finishCap(status) },
    earlier: async () => {
      capPageNum += 1
      return {
        items: [{ kind: 'post', botId: 'b1', seq: 1000 - capPageNum, messageId: `line:${1000 - capPageNum}`, text: 'Older', time: 1000 - capPageNum }],
        btw: [],
        cursor: { part: 0, before: 1000 - capPageNum },
        startedAt: 1,
      }
    },
  }
  const { React: ReactCap, render: renderCap, unmount: unmountCap } = makeStatefulReact()
  const modCap = { exports: {} }
  runInNewContext(code, {
    module: modCap,
    exports: modCap.exports,
    require: name => (name === 'react' ? ReactCap : name === 'react-dom' ? { createPortal: node => node } : {}),
    window: { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
    document: { body: {}, documentElement: { hasAttribute: () => false }, addEventListener() {}, removeEventListener() {} },
    setTimeout,
    clearTimeout,
    queueMicrotask,
  })
  const drawCap = () => renderCap(ReactCap.createElement(modCap.exports.EarlierParts, { sessionId: 'room-b-p2', roster, actions: capActions, useUi: uiCap.useUi }))
  try {
    drawCap()
    await new Promise(resolve => setImmediate(resolve))
    drawCap()
    const contCap = createEarlierContinuation({
      sessionId: 'room-b-p2',
      messageId: 'line:1',
      room: roomB,
      ui: uiCap,
      isMounted: sid => (mountedCap.get(sid) ?? 0) > 0,
    })
    const capOutcomes = []
    const pagingDone = { ready: () => true, hasMore: () => false, loading: () => false, loadOlder: () => {} }
    jumpToMessageThroughHistory({ querySelectorAll: () => [] }, messageJumpTarget('room-b-p2', { group: true, role: 'response', messageId: 'line:1' }), () => 'room-b-p2', () => true, pagingDone, {
      settleMs: 0,
      maxDurationMs: 45_000,
      continuation: contCap,
      onFinished: outcome => capOutcomes.push(outcome),
    })
    await new Promise(resolve => setTimeout(resolve, 40))
    // Pump 21 React render/resolve cycles so EarlierParts hits EARLIER_JUMP_MAX_PAGES (20) and calls finishEarlierJump('limited')
    for (let i = 0; i < 22 && capFinished.length === 0; i += 1) {
      drawCap()
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.deepEqual(capFinished, ['limited'], 'EarlierParts must call finishEarlierJump("limited") at 20-page cap')
    await new Promise(resolve => setTimeout(resolve, 180))
    assert.deepEqual(capOutcomes, ['limited'], 'jumpToMessageThroughHistory must resolve limited immediately instead of waiting 45s')
    assert.equal(uiCap.getSnapshot().jumpEarlier, null)
  } finally {
    unmountCap()
  }
})
