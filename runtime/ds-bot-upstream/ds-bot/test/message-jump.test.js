import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cancelJumpToMountedMessage, findMessageRow, jumpToMountedMessage, messageAnchor, messageJumpTarget } from '../src/client/message-jump.js'
import { stackReplies } from '../src/shared/group-replies.js'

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
