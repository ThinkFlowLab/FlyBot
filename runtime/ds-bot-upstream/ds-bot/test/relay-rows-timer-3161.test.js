import assert from 'node:assert/strict'
import { test } from 'node:test'
import { afterRound } from './relay-rows.js'

// #3161 review: the quiet check used to start a 250 ms tick on every loop turn, including turns
// where there was no round to wait for — a busy room could pile up ~50 timers at 5 ms per turn.
// These count the timers the helper actually creates and clears.
const counting = async (run) => {
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  const counts = { created: 0, cleared: 0 }
  // `loopTurn` also uses setInterval and clearInterval; only the 250 ms quiet tick is this test's
  // subject, so its handles are tracked and only their clears are counted.
  const ticks = new Set()
  globalThis.setInterval = (fn, ms, ...rest) => {
    const handle = realSetInterval(fn, ms, ...rest)
    if (ms === 250) { counts.created += 1; ticks.add(handle) }
    return handle
  }
  globalThis.clearInterval = (handle) => {
    if (ticks.delete(handle)) counts.cleared += 1
    return realClearInterval(handle)
  }
  try {
    return { counts, value: await run().catch(error => ({ error })) }
  } finally {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  }
}

const room = (overrides = {}) => ({
  roomOf: () => ({ id: 'r1' }),
  roomProgress: new Map([['stuck', { roomId: 'r1' }]]),
  roomRounds: () => [],
  groupRows: () => [],
  ledger: { records: () => [] },
  ...overrides,
})

test('a busy room with nothing to wait for starts no tick at all (#3161)', async () => {
  const { counts, value } = await counting(() => afterRound(room(), 'r1', JSON.stringify({ from: 1, to: 2 }), 200))
  assert.match(String(value.error?.message), /did not go quiet within 200ms \(open rounds: 0, still progressing: 1\)/, 'the bound still reports the room')
  assert.equal(counts.created, 0, 'no timer is created when there is no round to wait for')
})

test('a tick that runs is cleared as soon as the race ends (#3161)', async () => {
  let pending = true
  const open = new Promise((resolve) => setTimeout(() => { pending = false; resolve() }, 30))
  const { counts, value } = await counting(() => afterRound(
    room({ roomRounds: () => (pending ? [open] : []), roomProgress: new Map() }),
    'r1',
    JSON.stringify({ from: 1, to: 2 }),
    5_000,
  ))
  assert.equal(value.error, undefined, 'the round settles and the wait ends')
  assert.equal(counts.created, 1, 'one tick for the round that was open')
  assert.equal(counts.cleared, 1, 'and it is cleared, not left to fire')
})
