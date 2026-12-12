import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  isSessionPrefixWarm,
  noteSentRequest,
  observeCacheRetention,
  releaseSentRequests,
  sentRequestFootprint,
  settleSentRequests,
} from '../src/host/cache-prefix.js'
import { install as installParts } from '../src/host/parts.js'
import { install as installUsage } from '../src/host/usage.js'
import { fakeContext } from './fake-ctx.js'

// Tracked byte costs, mirroring cache-prefix.js: one flat Uint8Array of packed
// 12-byte digests per send (position i covers the first i messages, so a request
// of `count` messages stores count + 1 digests), plus the fixed per-record,
// per-entry, and per-baseline overheads.
const SEND_BYTES = count => (count + 1) * 12 + 256
const ENTRY_BYTES = 256
const BASELINE_BYTES = 192

// Every test tracks byte accounting as a delta from the footprint before it ran:
// the module-level evidence is shared, so each test cleans up exactly what it noted.
const request = (provider, model, count) => ({
  provider,
  model,
  messages: Array.from({ length: count }, (_, index) => ({ role: 'user', content: [{ type: 'text', text: `request ${index}` }] })),
})

// The real wiring: installParts feeds answers into the retention evidence,
// installUsage notes each request as the last llm/stream listener and settles the
// sends of ended steps and turns.
function wiredHarness(t) {
  const ctx = fakeContext()
  const home = mkdtempSync(join(tmpdir(), 'dsb-sends-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const releaseListeners = []
  const rt = {
    ctx,
    home,
    config: {},
    warn: () => {},
    load: async () => {},
    save: async () => {},
    readOnly: () => undefined,
    isBotSession: () => false,
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    onSessionReleased: (listener) => { releaseListeners.push(listener); return () => {} },
    state: { bots: {}, rooms: {}, agents: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
  }
  installParts(rt)
  installUsage(rt)
  return { ctx, rt, releaseListeners }
}

test('a request whose step or turn ends without an answer reclaims its pending digests', () => {
  const before = sentRequestFootprint()
  noteSentRequest('sends-settle-a', request('p', 'm', 3), { now: 1_000 })
  noteSentRequest('sends-settle-a', request('p', 'm', 4), { now: 2_000 })
  const noted = sentRequestFootprint()
  assert.equal(noted.sends - before.sends, 2)
  assert.equal(noted.bytes - before.bytes, ENTRY_BYTES + SEND_BYTES(3) + SEND_BYTES(4))
  // Both requests settled as failures when their turn ended: tracked counts and
  // byte accounting return to what they were, and the empty session entry goes away.
  settleSentRequests('sends-settle-a', 3_000)
  assert.deepEqual(sentRequestFootprint(), before)

  // Settlement is causal, not wall-clock: a step closes only after its requests
  // settle, so every send still pending when the closer fires belongs to the
  // closed step — even one stamped AFTER the closer's time because the clock
  // stepped backwards. The future-stamped send leaves with the rest.
  noteSentRequest('sends-settle-b', request('p', 'm', 2), { now: 4_000 })
  noteSentRequest('sends-settle-b', request('p', 'm', 2), { now: 9_000 })
  settleSentRequests('sends-settle-b', 5_000)
  assert.deepEqual(sentRequestFootprint(), before)

  // Even a missing closer time cannot strand digests: the lifecycle of the closed
  // step, not the wall clock, decides what is reclaimed.
  noteSentRequest('sends-settle-c', request('p', 'm', 1), { now: 6_000 })
  settleSentRequests('sends-settle-c', undefined)
  assert.deepEqual(sentRequestFootprint(), before)
})

test('releasing a session drops all its pending digests and leaves other sessions intact', () => {
  const before = sentRequestFootprint()
  noteSentRequest('sends-release', request('p', 'm', 5), { now: 1_000 })
  noteSentRequest('sends-release', request('p', 'm', 6), { now: 2_000 })
  noteSentRequest('sends-keep', request('p', 'm', 5), { now: 1_500 })
  releaseSentRequests('sends-release')
  const after = sentRequestFootprint()
  assert.equal(after.sends - before.sends, 1)
  assert.equal(after.bytes - before.bytes, ENTRY_BYTES + SEND_BYTES(5))
  // Releasing again, or a session that never sent anything, is a no-op.
  releaseSentRequests('sends-release')
  releaseSentRequests('sends-never-noted')
  releaseSentRequests('')
  assert.deepEqual(sentRequestFootprint(), after)
  releaseSentRequests('sends-keep')
  assert.deepEqual(sentRequestFootprint(), before)
})

test('the session release and deletion hooks drop everything for permanent removals', (t) => {
  const { ctx, releaseListeners } = wiredHarness(t)
  const before = sentRequestFootprint()
  noteSentRequest('sends-hook-archived', request('p', 'm', 2), { now: 1_000 })
  noteSentRequest('sends-hook-deleted', request('p', 'm', 2), { now: 1_000 })
  noteSentRequest('sends-hook-alive', request('p', 'm', 2), { now: 1_000 })
  assert.ok(releaseListeners.length >= 1, 'usage subscribes to the session release hook')
  for (const listener of releaseListeners) listener('sends-hook-archived', { reason: 'archived' })
  ctx.emit('session-manager/session-deleted', { sessionId: 'sends-hook-deleted' })
  const after = sentRequestFootprint()
  assert.equal(after.sends - before.sends, 1, 'only the live session keeps its send')
  assert.equal(after.bytes - before.bytes, ENTRY_BYTES + SEND_BYTES(2))
  releaseSentRequests('sends-hook-alive')
  assert.deepEqual(sentRequestFootprint(), before)
})

test('a recoverable unload clears only pending sends and keeps the answered baseline', (t) => {
  const { ctx, releaseListeners } = wiredHarness(t)
  const before = sentRequestFootprint()
  const provider = 'sends-unload-hook'
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'request 0' }] }]
  // An answered send becomes the session's baseline; a later failed send stays pending.
  noteSentRequest('sends-unload-idle', { provider, model: 'm', messages }, { now: 1_000 })
  observeCacheRetention({
    id: 'sends-unload-idle',
    seq: 1,
    eventAt: seq => (seq === 0 ? { seq, type: 'assistant/message', time: 1_500, data: { message: { source: { provider, model: 'm' } }, usage: { inputTokens: 100_000, cacheReadTokens: 0 } } } : undefined),
  })
  noteSentRequest('sends-unload-idle', { provider, model: 'm', messages: [...messages, { role: 'user', content: [{ type: 'text', text: 'request 1' }] }] }, { now: 2_000 })
  const pending = sentRequestFootprint()
  assert.equal(pending.sends - before.sends, 1, 'the unanswered send is still pending')
  // An idle unload disposes only the in-memory copy: the pending digest leaves,
  // but the tiny answered baseline stays for the reloaded Session's next answer.
  for (const listener of releaseListeners) listener('sends-unload-idle', { reason: 'idle-unload' })
  const unloaded = sentRequestFootprint()
  assert.equal(unloaded.sends - before.sends, 0)
  assert.equal(unloaded.bytes - before.bytes, ENTRY_BYTES + BASELINE_BYTES, 'baseline plus its entry is all that stays')
  // DSH's own disposal events behave the same: the log survives on disk, so the
  // baseline survives the in-memory teardown.
  noteSentRequest('sends-unload-dsh', { provider, model: 'm', messages }, { now: 3_000 })
  ctx.emit('session/disposed', { id: 'sends-unload-dsh' })
  assert.equal(sentRequestFootprint().sends - before.sends, 0)
  noteSentRequest('sends-unload-dsh', { provider, model: 'm', messages }, { now: 4_000 })
  ctx.emit('agent/disposed', { agent: { id: 'sends-unload-dsh' } })
  assert.equal(sentRequestFootprint().sends - before.sends, 0)
  // The same paths drop nothing of other sessions, and the baseline-only entry
  // leaves whole on a permanent deletion.
  ctx.emit('session-manager/session-deleted', { sessionId: 'sends-unload-idle' })
  ctx.emit('session-manager/session-deleted', { sessionId: 'sends-unload-dsh' })
  assert.deepEqual(sentRequestFootprint(), before)
})

test('the byte budget converts the oldest sends to tombstones and stays bounded', () => {
  const before = sentRequestFootprint()
  const oneCost = SEND_BYTES(4)
  // Fits the entry plus two tombstones and one real send, but not three real sends.
  const maxBytes = ENTRY_BYTES + 256 + 256 + oneCost
  noteSentRequest('sends-budget', request('p', 'm', 4), { now: 1_000, maxBytes })
  noteSentRequest('sends-budget', request('p', 'm', 4), { now: 2_000, maxBytes })
  assert.equal(sentRequestFootprint().bytes - before.bytes, ENTRY_BYTES + oneCost * 2)
  // The third send overflows the budget: the two oldest become tombstones in place
  // (fixed cost only, no digest bytes), keeping their causal positions.
  noteSentRequest('sends-budget', request('p', 'm', 4), { now: 3_000, maxBytes })
  const evicted = sentRequestFootprint()
  assert.ok(evicted.bytes - before.bytes <= maxBytes, 'the tracked total stays within the budget')
  assert.equal(evicted.bytes - before.bytes, ENTRY_BYTES + 256 * 2 + oneCost)
  assert.equal(evicted.sends - before.sends, 3)
  assert.equal(evicted.stones - before.stones, 2)
  // Everything settles exactly back to zero delta — tombstones included.
  settleSentRequests('sends-budget', 3_500)
  assert.deepEqual(sentRequestFootprint(), before)
})

test('an over-budget request is never hashed and leaves only a tiny tombstone', () => {
  const before = sentRequestFootprint()
  // The digest cost of 200 messages alone (201 * 12 bytes) already exceeds this
  // budget, so the pre-check rejects the request before reading or hashing a single
  // message: the byte accounting moves by exactly the fixed tombstone cost and not
  // one digest byte, content getters are never touched, and nothing throws.
  let contentReads = 0
  const messages = Array.from({ length: 200 }, (_, index) => {
    const msg = { role: 'user' }
    Object.defineProperty(msg, 'content', {
      enumerable: true,
      get() {
        contentReads += 1
        return [{ type: 'text', text: `message ${index}` }]
      },
    })
    return msg
  })
  const maxBytes = 2_000
  assert.ok((messages.length + 1) * 12 + 256 > maxBytes, 'the digests alone would exceed the budget')
  assert.doesNotThrow(() => noteSentRequest('sends-budget-big', { provider: 'p', model: 'm', messages }, { now: 4_000, maxBytes }))
  assert.equal(contentReads, 0, 'over-budget pre-check must not read or serialize message contents')
  const noted = sentRequestFootprint()
  assert.equal(noted.sends - before.sends, 1)
  assert.equal(noted.stones - before.stones, 1)
  assert.equal(noted.bytes - before.bytes, ENTRY_BYTES + 256, 'no digest bytes were ever allocated')
  settleSentRequests('sends-budget-big', 4_500)
  assert.deepEqual(sentRequestFootprint(), before)
})

test('an over-budget retry after a failed shorter send cannot vote the route cold', () => {
  const MIN = 60_000
  const t0 = 1_700_000_000_000
  // One message chain every send shares, so each later request really does repeat
  // the previous request's prefix: without tombstones both misses would vote.
  const chain = count => Array.from({ length: count }, (_, index) => ({ role: 'user', content: [{ type: 'text', text: `request ${index}` }] }))
  // Budget 1,500 (single-send digest cap = 750) holds entry (256) + baseline (192)
  // + count-2 send (292) + tombstone (256) = 996 bytes, while a count-65 retry's
  // digests (66 * 12 = 792 > 750) become a tombstone IN THE SAME QUEUE behind count-2.
  // Crucially, step 3 (`chain(3)`, 48 digest bytes) FITS the budget and extends
  // `chain(2)`: if `takeSend` ever skipped the tombstone and fell back to `chain(2)`,
  // BOTH step 2 and step 3 would vote cold and fail this test!
  const maxBytes = 1_500
  assert.ok(ENTRY_BYTES + BASELINE_BYTES + SEND_BYTES(2) + 256 <= maxBytes)
  assert.ok((65 + 1) * 12 > Math.floor(maxBytes / 2))
  const run = (provider, budget, { retryCount, step3Count, expectTombstoneInQueue }) => {
    const id = `sends-obr-${provider}`
    const events = []
    const session = { id, get seq() { return events.length }, eventAt: seq => events[seq] && { seq, ...events[seq] } }
    const write = (type, minutes, data = {}) => {
      events.push({ type, time: t0 + Math.round(minutes * MIN), data })
    }
    const answer = (minutes, inputTokens) => write('assistant/message', minutes, { message: { source: { provider, model: 'm' } }, usage: { inputTokens, cacheReadTokens: 0 } })
    const step = minutes => {
      write('user/message', minutes)
      write('turn/start', minutes)
      write('step/start', minutes)
    }
    const close = minutes => {
      write('step/end', minutes)
      write('turn/end', minutes, { reason: { kind: 'completed' } })
    }
    // First answer: baseline of the pair chain.
    noteSentRequest(id, { provider, model: 'm', messages: chain(1) }, { now: t0, maxBytes: budget })
    answer(0.1, 100_000)
    close(0.2)
    observeCacheRetention(session)
    // One step whose first (shorter) request failed silently and whose over-budget
    // retry answered with a miss: both the shorter send AND the tombstone coexist in
    // the queue so the answer MUST hit the tombstone rather than falling back.
    step(9)
    const beforeStep = sentRequestFootprint()
    noteSentRequest(id, { provider, model: 'm', messages: chain(2) }, { now: t0 + 9 * MIN + 1_000, maxBytes: budget })
    noteSentRequest(id, { provider, model: 'm', messages: chain(retryCount) }, { now: t0 + 9 * MIN + 3_000, maxBytes: budget })
    if (expectTombstoneInQueue) {
      const queued = sentRequestFootprint()
      assert.equal(queued.sends - beforeStep.sends, 2, 'both the earlier shorter send and the over-budget tombstone stay queued')
      assert.equal(queued.stones - beforeStep.stones, 1, 'the over-budget retry is queued as a tombstone')
    }
    answer(9.1, 100_400)
    close(9.2)
    observeCacheRetention(session)
    // A second clean miss that FITS the budget: with the baseline destroyed by the
    // tombstone it must not vote either, even though `chain(3)` extends `chain(2)`.
    step(19.1)
    noteSentRequest(id, { provider, model: 'm', messages: chain(step3Count) }, { now: t0 + 19.1 * MIN + 1_000, maxBytes: budget })
    answer(19.2, 100_800)
    close(19.3)
    observeCacheRetention(session)
  }
  // Control: everything fits the budget, so both misses prove the prefix was
  // unchanged and two expiries teach the route its short retention.
  run('sends-obr-control', 100_000, { retryCount: 3, step3Count: 4, expectTombstoneInQueue: false })
  const controlReader = {
    id: 'sends-obr-control-reader',
    seq: 1,
    eventAt: seq => (seq === 0 ? { seq, type: 'assistant/message', time: t0 + 30 * MIN, data: { message: { source: { provider: 'sends-obr-control', model: 'm' } }, usage: { inputTokens: 120_000 } } } : undefined),
  }
  assert.equal(isSessionPrefixWarm(controlReader, { now: t0 + 45 * MIN }), false, 'control: two unchanged misses vote the route cold')
  // Tombstoned: the retry's answer matches the tombstone, never the failed shorter
  // send — no baseline, no unchanged proof, no expiry vote, and the route stays warm.
  run('sends-obr-tombstoned', maxBytes, { retryCount: 65, step3Count: 3, expectTombstoneInQueue: true })
  const reader = {
    id: 'sends-obr-tombstoned-reader',
    seq: 1,
    eventAt: seq => (seq === 0 ? { seq, type: 'assistant/message', time: t0 + 30 * MIN, data: { message: { source: { provider: 'sends-obr-tombstoned', model: 'm' } }, usage: { inputTokens: 120_000 } } } : undefined),
  }
  assert.equal(isSessionPrefixWarm(reader, { now: t0 + 45 * MIN }), true, 'a miss whose request is unknown never votes cold')
  releaseSentRequests('sends-obr-sends-obr-control')
  releaseSentRequests('sends-obr-sends-obr-tombstoned')
})

test('the per-session send cap and repeated settles never drift the byte accounting negative', () => {
  const before = sentRequestFootprint()
  // 18 sends into a cap of 16: the two oldest are trimmed and their bytes subtracted.
  for (let index = 0; index < 18; index += 1) {
    noteSentRequest('sends-cap', request('p', 'm', 1), { now: 1_000 + index })
  }
  const capped = sentRequestFootprint()
  assert.equal(capped.sends - before.sends, 16)
  assert.equal(capped.bytes - before.bytes, ENTRY_BYTES + 16 * SEND_BYTES(1))
  // Settling and releasing twice in a row cannot subtract anything twice.
  settleSentRequests('sends-cap', 1_010)
  settleSentRequests('sends-cap', 1_010)
  settleSentRequests('sends-cap', 2_000)
  releaseSentRequests('sends-cap')
  releaseSentRequests('sends-cap')
  assert.deepEqual(sentRequestFootprint(), before)
  assert.ok(sentRequestFootprint().bytes >= 0)
})

test('clock rollback cannot strand sends: step and turn closers settle causally', (t) => {
  const MIN = 60_000
  const t0 = Date.now() - 60 * MIN
  t.mock.timers.enable({ apis: ['Date'], now: t0 })
  const { ctx } = wiredHarness(t)
  const before = sentRequestFootprint()
  const sent = ctx.listeners.get('llm/stream').at(-1)
  const written = ctx.listeners.get('session/event') ?? []
  const events = []
  const session = { id: 'sends-rollback', get seq() { return events.length }, eventAt: seq => events[seq] }
  const write = (type, data = {}) => {
    events.push({ seq: events.length, type, time: Date.now(), data })
    for (const listener of written) listener(session, events.at(-1))
  }
  // A request goes out at minute 10, then the clock steps back to minute 5 before
  // the step closes: stamped in the future relative to the closer, a time-based
  // sweep would strand it; the causal sweep reclaims it with the closed step.
  t.mock.timers.setTime(t0 + 10 * MIN)
  write('step/start')
  sent({ provider: 'p', model: 'm', sessionId: session.id, messages: [{ role: 'user', content: [{ type: 'text', text: 'request 0' }] }] }, () => (async function* () {})())
  t.mock.timers.setTime(t0 + 5 * MIN)
  write('step/end')
  write('turn/end', { reason: { kind: 'error' } })
  assert.deepEqual(sentRequestFootprint(), before, 'the future-stamped send settled with its step')
  // An answer stamped BEFORE its send (the clock stepped back between them) simply
  // yields no evidence: nothing is consumed, nothing throws, and the send still
  // settles when the step closes.
  t.mock.timers.setTime(t0 + 20 * MIN)
  write('step/start')
  sent({ provider: 'p', model: 'm', sessionId: session.id, messages: [{ role: 'user', content: [{ type: 'text', text: 'request 1' }] }] }, () => (async function* () {})())
  t.mock.timers.setTime(t0 + 15 * MIN)
  write('assistant/message', { message: { source: { provider: 'p', model: 'm' } }, usage: { inputTokens: 100_000, cacheReadTokens: 0 } })
  assert.equal(sentRequestFootprint().sends - before.sends, 1, 'the rolled-back answer consumed nothing')
  write('step/end')
  write('turn/end', { reason: { kind: 'completed' } })
  assert.deepEqual(sentRequestFootprint(), before)
})

test('an idle unload mid-evidence keeps the baseline so expiry votes still fire after a reload', (t) => {
  const MIN = 60_000
  const t0 = Date.now() - 60 * MIN
  t.mock.timers.enable({ apis: ['Date'], now: t0 })
  const { ctx, releaseListeners } = wiredHarness(t)
  const before = sentRequestFootprint()
  const sent = ctx.listeners.get('llm/stream').at(-1)
  const written = ctx.listeners.get('session/event') ?? []
  const provider = 'sends-unload-route'
  const events = []
  const session = { id: 'sends-unload-writer', get seq() { return events.length }, eventAt: seq => events[seq] }
  const write = (type, data = {}) => {
    events.push({ seq: events.length, type, time: Date.now(), data })
    for (const listener of written) listener(session, events.at(-1))
  }
  const source = { provider, model: 'm' }
  const history = []
  // [minutes, inputTokens] for an answered step, or [minutes, 'orphan'] for a bare
  // request outside any step that never answers.
  const run = (steps) => {
    for (const [minutes, inputTokens] of steps) {
      if (inputTokens === 'orphan') {
        t.mock.timers.setTime(t0 + minutes * MIN)
        history.push({ role: 'user', content: [{ type: 'text', text: `request ${history.length}` }] })
        sent({ provider, model: 'm', sessionId: session.id, messages: [...history] }, () => (async function* () {})())
        continue
      }
      t.mock.timers.setTime(t0 + minutes * MIN)
      write('step/start')
      history.push({ role: 'user', content: [{ type: 'text', text: `request ${history.length}` }] })
      sent({ provider, model: 'm', sessionId: session.id, messages: [...history] }, () => (async function* () {})())
      t.mock.timers.setTime(t0 + minutes * MIN + 6_000)
      write('assistant/message', { message: { source }, usage: { inputTokens, cacheReadTokens: 0 } })
      write('step/end')
      write('turn/end', { reason: { kind: 'completed' } })
    }
  }
  run([[0, 100_000]])
  // A stray unanswered send sits pending when the Session goes idle and the pool
  // disposes its in-memory copy: the pending digest leaves, the baseline stays.
  run([[5, 'orphan']])
  assert.equal(sentRequestFootprint().sends - before.sends, 1)
  for (const listener of releaseListeners) listener(session.id, { reason: 'idle-unload' })
  assert.equal(sentRequestFootprint().sends - before.sends, 0, 'the orphaned send is gone')
  assert.equal(sentRequestFootprint().bytes - before.bytes, ENTRY_BYTES + BASELINE_BYTES, 'only the baseline remains')
  // The reloaded Session answers again past the warm floor; both misses vote
  // because the first request after the reload still matches the kept baseline.
  run([[9, 100_400], [19.1, 100_800]])
  const reader = {
    id: 'sends-unload-reader',
    seq: 1,
    eventAt: seq => (seq === 0 ? { seq, type: 'assistant/message', time: t0 + 30 * MIN, data: { message: { source }, usage: { inputTokens: 120_000 } } } : undefined),
  }
  assert.equal(isSessionPrefixWarm(reader, { now: t0 + 45 * MIN }), false, 'both expiry votes fired across the idle unload')
  releaseSentRequests(session.id)
  assert.deepEqual(sentRequestFootprint(), before)
})

test('a permanent release drops the baseline too, so a reloaded session cannot vote on stale evidence', (t) => {
  const MIN = 60_000
  const t0 = Date.now() - 60 * MIN
  t.mock.timers.enable({ apis: ['Date'], now: t0 })
  const { ctx, releaseListeners } = wiredHarness(t)
  const sent = ctx.listeners.get('llm/stream').at(-1)
  const written = ctx.listeners.get('session/event') ?? []
  const provider = 'sends-release-route'
  const events = []
  const session = { id: 'sends-release-writer', get seq() { return events.length }, eventAt: seq => events[seq] }
  const write = (type, data = {}) => {
    events.push({ seq: events.length, type, time: Date.now(), data })
    for (const listener of written) listener(session, events.at(-1))
  }
  const source = { provider, model: 'm' }
  const history = []
  const run = (steps) => {
    for (const [minutes, inputTokens] of steps) {
      t.mock.timers.setTime(t0 + minutes * MIN)
      write('step/start')
      history.push({ role: 'user', content: [{ type: 'text', text: `request ${history.length}` }] })
      sent({ provider, model: 'm', sessionId: session.id, messages: [...history] }, () => (async function* () {})())
      t.mock.timers.setTime(t0 + minutes * MIN + 6_000)
      write('assistant/message', { message: { source }, usage: { inputTokens, cacheReadTokens: 0 } })
      write('step/end')
      write('turn/end', { reason: { kind: 'completed' } })
    }
  }
  run([[0, 100_000]])
  for (const listener of releaseListeners) listener(session.id, { reason: 'archived' })
  // The first miss after the release cannot vote — its baseline is gone — so at
  // most one expiry ever lands on the route, and one is never enough for cold.
  run([[9, 100_400], [19.1, 100_800]])
  const reader = {
    id: 'sends-release-reader',
    seq: 1,
    eventAt: seq => (seq === 0 ? { seq, type: 'assistant/message', time: t0 + 30 * MIN, data: { message: { source }, usage: { inputTokens: 120_000 } } } : undefined),
  }
  assert.equal(isSessionPrefixWarm(reader, { now: t0 + 45 * MIN }), true, 'one vote short of cold: the stale baseline did not vote')
  releaseSentRequests(session.id)
})

test('healthy steps keep their voting evidence while failed turns lose their digests through the real wiring', (t) => {
  const MIN = 60_000
  const t0 = Date.now() - 60 * MIN
  t.mock.timers.enable({ apis: ['Date'], now: t0 })
  const { ctx } = wiredHarness(t)
  const before = sentRequestFootprint()
  const sent = ctx.listeners.get('llm/stream').at(-1)
  const written = ctx.listeners.get('session/event') ?? []
  const provider = 'sends-wired'
  // One Session whose requests really go through the last llm/stream listener and
  // whose events fire the real session/event listeners, in DSH's log order: the
  // answer before the step/end and turn/end that close its step.
  const events = []
  const session = { id: 'sends-wired-writer', get seq() { return events.length }, eventAt: seq => events[seq] }
  const write = (type, data = {}) => {
    events.push({ seq: events.length, type, time: Date.now(), data })
    for (const listener of written) listener(session, events.at(-1))
  }
  const source = { provider, model: 'm' }
  const history = []
  // [minutes, inputTokens] for an answered step, or [minutes, 'fail'] for one that
  // sends its request and then ends without an answer.
  const run = (steps) => {
    for (const [minutes, inputTokens] of steps) {
      t.mock.timers.setTime(t0 + minutes * MIN)
      write('step/start')
      history.push({ role: 'user', content: [{ type: 'text', text: `request ${history.length}` }] })
      sent({ provider, model: 'm', sessionId: session.id, messages: [...history] }, () => (async function* () {})())
      t.mock.timers.setTime(t0 + minutes * MIN + 6_000)
      if (inputTokens !== 'fail') {
        write('assistant/message', { message: { source }, usage: { inputTokens, cacheReadTokens: 0 } })
      }
      write('step/end')
      write('turn/end', { reason: { kind: inputTokens === 'fail' ? 'error' : 'completed' } })
    }
  }
  // Two clean unanswered-miss pairs teach the route its short retention, exactly as
  // the long-standing retention test drives it, now with the step/turn closers a
  // real log writes: the sweep must not eat the evidence those pairs need.
  run([[0, 100_000], [9, 100_400], [19.1, 100_800]])
  // A turn whose request never answers: its send is the pending-digest leak.
  run([[25, 'fail']])
  const footprint = sentRequestFootprint()
  assert.equal(footprint.sends - before.sends, 0, 'answered sends are consumed and the failed one is swept at step end')
  // The digests are all reclaimed; what stays is only the tiny answered baseline
  // (plus its entry) that the next request of this Session will be compared against.
  assert.equal(footprint.bytes - before.bytes, ENTRY_BYTES + BASELINE_BYTES)
  // Another Session on the route reads the evidence the writer left: two expiries
  // after unchanged prefixes make the route cold 15 minutes past the warm floor.
  const reader = {
    id: 'sends-wired-reader',
    seq: 1,
    eventAt: seq => (seq === 0
      ? { seq, type: 'assistant/message', time: t0 + 30 * MIN, data: { message: { source }, usage: { inputTokens: 120_000 } } }
      : undefined),
  }
  assert.equal(isSessionPrefixWarm(reader, { now: t0 + 45 * MIN }), false, 'voting evidence survived the sweep intact')
  releaseSentRequests(session.id)
  assert.deepEqual(sentRequestFootprint(), before)
})

test('peak budget evicts older digests before allocating the next request, caps single sends at half budget, and preserves UTF-16 surrogate pairs across chunk boundaries', () => {
  const before = sentRequestFootprint()
  // Each send has 100 messages -> 1,212 digest bytes (<= 1,600 = 3,200/2) + 256 = 1,468 bytes.
  // Budget 3,200 fits two entries (512) + one tombstone (256) + one real send (1,468) = 2,236,
  // NOT two simultaneous real sends (3,448).
  const maxBytes = before.bytes + 3_200
  const msgs1 = Array.from({ length: 100 }, (_, i) => ({ role: 'user', content: `m1-${i}` }))
  noteSentRequest('sends-peak-1', { provider: 'p', model: 'm', messages: msgs1 }, { now: 1_000, maxBytes })

  let footprintDuringHash
  const msgs2 = Array.from({ length: 100 }, (_, i) => {
    const msg = { role: 'user' }
    Object.defineProperty(msg, 'content', {
      enumerable: true,
      get() {
        if (i === 0) footprintDuringHash = sentRequestFootprint()
        return `m2-${i}`
      },
    })
    return msg
  })
  noteSentRequest('sends-peak-2', { provider: 'p', model: 'm', messages: msgs2 }, { now: 2_000, maxBytes })
  assert.ok(footprintDuringHash !== undefined, 'second send was hashed')
  assert.equal(footprintDuringHash.stones - before.stones, 1, 'first send was already tombstoned BEFORE hashing/allocating the second send')
  assert.ok(footprintDuringHash.bytes - before.bytes + SEND_BYTES(100) <= maxBytes, 'peak digest bytes stayed within maxBytes')

  // Single send whose digests alone exceed half the budget (> 1,600 bytes) is tombstoned
  // without allocating so GC lag on an evicted buffer can never spike peak > maxBytes.
  const hugeMsgs = Array.from({ length: 150 }, (_, i) => ({ role: 'user', content: `big-${i}` }))
  noteSentRequest('sends-peak-half', { provider: 'p', model: 'm', messages: hugeMsgs }, { now: 2_500, maxBytes })
  assert.equal(sentRequestFootprint().stones - before.stones, 2, 'single send > 50% of budget becomes a tombstone without allocating')

  // Streaming hasher handles 5 MiB of control characters without allocating ~30 MiB of escaped JSON.
  const controlPayload = '\u0000'.repeat(5 * 1024 * 1024)
  assert.doesNotThrow(() => noteSentRequest('sends-stream-ctrl', {
    provider: 'p',
    model: 'm',
    messages: [{ role: 'user', content: controlPayload }],
  }, { now: 3_000 }))

  // Distinct UTF-16 surrogate pairs straddling the 65,536-char chunk boundary must produce
  // distinct digests (never split into lone surrogates that collapse to U+FFFD).
  const MIN = 60_000
  const t0 = 1_700_000_000_000
  const boundaryPad = 'a'.repeat(65_535)
  const provider = 'sends-surrogate-boundary'
  const sid = 'sends-surrogate-session'
  const events = []
  const session = { id: sid, get seq() { return events.length }, eventAt: seq => events[seq] && { seq, ...events[seq] } }
  const push = (type, minutes, data = {}) => { events.push({ type, time: t0 + Math.round(minutes * MIN), data }) }
  for (const [idx, emoji] of ['😀', '😁', '😂'].entries()) {
    const mins = idx * 10
    if (idx > 0) {
      push('user/message', mins)
      push('turn/start', mins)
      push('step/start', mins)
    }
    noteSentRequest(sid, { provider, model: 'm', messages: [{ role: 'user', content: boundaryPad + emoji }] }, { now: t0 + mins * MIN + 1_000, atSeq: events.length })
    push('assistant/message', mins + 0.1, { message: { source: { provider, model: 'm' } }, usage: { inputTokens: 100_000 + idx * 100, cacheReadTokens: 0 } })
    push('step/end', mins + 0.2)
    push('turn/end', mins + 0.2, { reason: { kind: 'completed' } })
    observeCacheRetention(session)
  }
  const reader = {
    id: 'sends-surrogate-reader',
    seq: 1,
    eventAt: seq => (seq === 0
      ? { seq, type: 'assistant/message', time: t0 + 35 * MIN, data: { message: { source: { provider, model: 'm' } }, usage: { inputTokens: 120_000 } } }
      : undefined),
  }
  assert.equal(isSessionPrefixWarm(reader, { now: t0 + 50 * MIN }), true, 'distinct emoji across chunk boundary must not collide into false cold votes')

  // Distinct lone UTF-16 surrogates (`\uD800`, `\uD801`, `\uFFFD`) must also stay distinct.
  const loneProvider = 'sends-lone-surrogate'
  const loneSid = 'sends-lone-surrogate-session'
  const loneEvents = []
  const loneSession = { id: loneSid, get seq() { return loneEvents.length }, eventAt: seq => loneEvents[seq] && { seq, ...loneEvents[seq] } }
  const pushLone = (type, minutes, data = {}) => { loneEvents.push({ type, time: t0 + Math.round(minutes * MIN), data }) }
  for (const [idx, text] of ['\uD800', '\uD801', '\uFFFD'].entries()) {
    const mins = idx * 10
    if (idx > 0) {
      pushLone('user/message', mins)
      pushLone('turn/start', mins)
      pushLone('step/start', mins)
    }
    noteSentRequest(loneSid, { provider: loneProvider, model: 'm', messages: [{ role: 'user', content: text }] }, { now: t0 + mins * MIN + 1_000, atSeq: loneEvents.length })
    pushLone('assistant/message', mins + 0.1, { message: { source: { provider: loneProvider, model: 'm' } }, usage: { inputTokens: 100_000 + idx * 100, cacheReadTokens: 0 } })
    pushLone('step/end', mins + 0.2)
    pushLone('turn/end', mins + 0.2, { reason: { kind: 'completed' } })
    observeCacheRetention(loneSession)
  }
  const loneReader = {
    id: 'sends-lone-surrogate-reader',
    seq: 1,
    eventAt: seq => (seq === 0
      ? { seq, type: 'assistant/message', time: t0 + 35 * MIN, data: { message: { source: { provider: loneProvider, model: 'm' } }, usage: { inputTokens: 120_000 } } }
      : undefined),
  }
  assert.equal(isSessionPrefixWarm(loneReader, { now: t0 + 50 * MIN }), true, 'distinct lone surrogates must never collide into false cold votes')

  // Real `process.memoryUsage().arrayBuffers` peak bound without GC:
  // 1) A 5 MiB string hashes through a fixed reusable UTF-16LE scratch buffer (zero per-chunk Buffers).
  // 2) 4 x 210k-message sends (~2.52 MB each) sampled every 512 messages stay strictly <= 8 MiB
  //    (zero per-message Buffer-pool slabs from digest(), plus synchronous ArrayBuffer.transfer(0) on eviction).
  // 3) Mid-hashing throw synchronously detaches the partially filled digest buffer and leaves only a tombstone.
  releaseSentRequests('sends-peak-1')
  releaseSentRequests('sends-peak-2')
  releaseSentRequests('sends-peak-half')
  releaseSentRequests('sends-stream-ctrl')
  releaseSentRequests(sid)
  releaseSentRequests(loneSid)
  const abBaseline = process.memoryUsage().arrayBuffers

  // 1) 5 MiB ASCII string must not allocate temporary per-chunk UTF-16LE ArrayBuffers.
  let fiveMibPeak = 0
  const fiveMibProbe = { role: 'user' }
  Object.defineProperty(fiveMibProbe, 'content', {
    enumerable: true,
    get() {
      fiveMibPeak = process.memoryUsage().arrayBuffers - abBaseline
      return 'after-5mib'
    },
  })
  noteSentRequest('sends-ab-5mib', {
    provider: 'p',
    model: 'm',
    messages: [{ role: 'user', content: 'a'.repeat(5 * 1024 * 1024) }, fiveMibProbe],
  }, { now: 9_999 })
  assert.ok(fiveMibPeak <= 1024 * 1024, `5 MiB string hashing must not spike arrayBuffers (${fiveMibPeak} B)`)
  releaseSentRequests('sends-ab-5mib')

  // 2) 4 batches of 210,000 messages sampled every 512 messages without GC.
  let peakAbDelta = 0
  const sampledBatch = Array.from({ length: 210_000 }, (_, idx) => {
    if (idx % 512 !== 0) return { role: 'user', content: 'x' }
    const msg = { role: 'user' }
    Object.defineProperty(msg, 'content', {
      enumerable: true,
      get() {
        const delta = process.memoryUsage().arrayBuffers - abBaseline
        if (delta > peakAbDelta) peakAbDelta = delta
        return 'x'
      },
    })
    return msg
  })
  for (let i = 0; i < 4; i += 1) {
    noteSentRequest(`sends-ab-peak-${i}`, { provider: 'p', model: 'm', messages: sampledBatch }, { now: 10_000 + i })
  }
  const afterFourthDelta = process.memoryUsage().arrayBuffers - abBaseline
  assert.ok(peakAbDelta <= 8 * 1024 * 1024, `real arrayBuffers peak across 4x210k sends (${peakAbDelta}) must stay <= 8 MiB`)
  assert.ok(afterFourthDelta <= 8 * 1024 * 1024, `real arrayBuffers after 4th send (${afterFourthDelta}) must stay <= 8 MiB`)
  for (let i = 0; i < 4; i += 1) releaseSentRequests(`sends-ab-peak-${i}`)

  // 3) Near-cap boundary: two 349,479-message requests (~4.19 MB each) cannot
  //    exceed 8 MiB even when adding the fixed 64 KiB hash scratch buffer.
  const HASH_SCRATCH_BYTES = 65_536
  const nearCapBatch = Array.from({ length: 349_479 }, () => ({ role: 'user', content: 'x' }))
  const abNearCapBase = process.memoryUsage().arrayBuffers
  noteSentRequest('sends-ab-nearcap-1', { provider: 'p', model: 'm', messages: nearCapBatch }, { now: 10_005 })
  noteSentRequest('sends-ab-nearcap-2', { provider: 'p', model: 'm', messages: nearCapBatch }, { now: 10_006 })
  const nearCapFootprint = sentRequestFootprint()
  const nearCapAbDelta = process.memoryUsage().arrayBuffers - abNearCapBase
  assert.ok(nearCapFootprint.bytes - before.bytes + HASH_SCRATCH_BYTES <= 8 * 1024 * 1024, `tracked bytes (${nearCapFootprint.bytes - before.bytes}) + 64 KiB scratch must stay <= 8 MiB`)
  assert.ok(nearCapAbDelta + HASH_SCRATCH_BYTES <= 8 * 1024 * 1024, `real arrayBuffers (${nearCapAbDelta}) + 64 KiB scratch must stay <= 8 MiB`)
  releaseSentRequests('sends-ab-nearcap-1')
  releaseSentRequests('sends-ab-nearcap-2')

  // 4) Mid-hash exception synchronously releases the pre-allocated digest ArrayBuffer.
  const circular = {}
  circular.self = circular
  const throwingBatch = Array.from({ length: 100_000 }, (_, i) => (
    i === 99_999 ? { role: 'user', content: circular } : { role: 'user', content: 'x' }
  ))
  const abBeforeThrow = process.memoryUsage().arrayBuffers
  noteSentRequest('sends-ab-throw', { provider: 'p', model: 'm', messages: throwingBatch }, { now: 10_010 })
  const abAfterThrowDelta = process.memoryUsage().arrayBuffers - abBeforeThrow
  assert.ok(abAfterThrowDelta <= 64 * 1024, `mid-hash throw must detach digest buffer immediately (${abAfterThrowDelta} B)`)
  assert.equal(sentRequestFootprint().stones - before.stones, 1, 'mid-hash throw leaves only a tombstone')
  releaseSentRequests('sends-ab-throw')
  assert.deepEqual(sentRequestFootprint(), before)
})

test('ordinary session/disposed releases the full entry (including baseline), while idle-unload survives a fresh reloaded Session object and plugin dispose blocks post-dispose writes', async (t) => {
  const { ctx, releaseListeners } = wiredHarness(t)
  const before = sentRequestFootprint()
  const sent = ctx.listeners.get('llm/stream').at(-1)
  const disposedListeners = ctx.listeners.get('session/disposed') ?? []

  // 1. Ordinary session/disposed (NOT preceded by idle-unload): baseline + entry are fully released.
  const sidOrdinary = 'sends-ordinary-disposed'
  sent({ provider: 'p', model: 'm', sessionId: sidOrdinary, messages: [{ role: 'user', content: 'hi' }] }, () => (async function* () {})())
  observeCacheRetention({
    id: sidOrdinary,
    seq: 1,
    eventAt: () => ({ seq: 0, type: 'assistant/message', time: Date.now() + 100, data: { message: { source: { provider: 'p', model: 'm' } }, usage: { inputTokens: 100_000, cacheReadTokens: 0 } } }),
  })
  assert.equal(sentRequestFootprint().bytes - before.bytes, ENTRY_BYTES + BASELINE_BYTES)
  for (const listener of disposedListeners) listener({ id: sidOrdinary })
  assert.deepEqual(sentRequestFootprint(), before, 'ordinary session/disposed must free the full entry including baseline')

  // 2. idle-unload followed by session/disposed AND a brand-new reloaded Session object:
  //    replaying historical seq 0 must NOT wipe the preserved baseline, so two post-reload misses vote cold.
  const MIN = 60_000
  const t0 = 1_700_000_000_000
  const provider = 'sends-idle-reload-fresh'
  const sidIdle = 'sends-idle-disposed'
  const log = []
  const push = (type, minutes, data = {}) => { log.push({ type, time: t0 + Math.round(minutes * MIN), data }) }
  const firstSession = { id: sidIdle, get seq() { return log.length }, eventAt: seq => log[seq] && { seq, ...log[seq] } }
  noteSentRequest(sidIdle, { provider, model: 'm', messages: [{ role: 'user', content: 'turn-0' }] }, { now: t0, atSeq: log.length })
  push('assistant/message', 0.1, { message: { source: { provider, model: 'm' } }, usage: { inputTokens: 100_000, cacheReadTokens: 0 } })
  push('step/end', 0.2)
  push('turn/end', 0.2, { reason: { kind: 'completed' } })
  observeCacheRetention(firstSession)

  // Unload via idle-unload + session/disposed.
  for (const listener of releaseListeners) listener(sidIdle, { reason: 'idle-unload' })
  for (const listener of disposedListeners) listener({ id: sidIdle })
  assert.equal(sentRequestFootprint().bytes - before.bytes, ENTRY_BYTES + BASELINE_BYTES, 'idle-unload keeps answered baseline across session/disposed')

  // Reload into a BRAND NEW Session object (triggers full log replay from seq 0 on first scan).
  const reloadedSession = { id: sidIdle, get seq() { return log.length }, eventAt: seq => log[seq] && { seq, ...log[seq] } }
  for (const [mins, msg] of [[9, 'turn-1'], [19.1, 'turn-2']]) {
    push('user/message', mins)
    push('turn/start', mins)
    push('step/start', mins)
    const msgs = [{ role: 'user', content: 'turn-0' }, { role: 'user', content: 'turn-1' }]
    if (msg === 'turn-2') msgs.push({ role: 'user', content: 'turn-2' })
    noteSentRequest(sidIdle, { provider, model: 'm', messages: msgs }, { now: t0 + mins * MIN + 1_000, atSeq: log.length })
    push('assistant/message', mins + 0.1, { message: { source: { provider, model: 'm' } }, usage: { inputTokens: 100_500, cacheReadTokens: 0 } })
    push('step/end', mins + 0.2)
    push('turn/end', mins + 0.2, { reason: { kind: 'completed' } })
    observeCacheRetention(reloadedSession)
  }
  const reloadReader = {
    id: 'sends-idle-reload-reader',
    seq: 1,
    eventAt: seq => (seq === 0
      ? { seq, type: 'assistant/message', time: t0 + 30 * MIN, data: { message: { source: { provider, model: 'm' } }, usage: { inputTokens: 120_000 } } }
      : undefined),
  }
  assert.equal(isSessionPrefixWarm(reloadReader, { now: t0 + 45 * MIN }), false, 'baseline preserved across idle-unload survived fresh Session object replay and voted cold')
  releaseSentRequests(sidIdle)

  // 3. Plugin dispose clears every pending send owned by this usage instance (even after
  //    interleaved `step/end` settlements, re-sends on s0, and 512+ session FIFO evictions,
  //    while leaving other owners' sends untouched), AND a previously captured llm/stream
  //    listener resuming after dispose cannot write new sends.
  sent({ provider: 'p', model: 'm', sessionId: 'sends-fifo-0', messages: [{ role: 'user', content: 'pre-settle' }] }, () => (async function* () {})())
  assert.equal(sentRequestFootprint().sessions - before.sessions, 1)
  for (const listener of ctx.listeners.get('session/event') ?? []) {
    listener({ id: 'sends-fifo-0' }, { type: 'step/end', time: Date.now() })
  }
  assert.deepEqual(sentRequestFootprint(), before, 'step/end listener must settle and clear sends-fifo-0 before re-send')
  for (let i = 0; i < 512; i += 1) {
    sent({ provider: 'p', model: 'm', sessionId: `sends-fifo-${i}`, messages: [{ role: 'user', content: 'x' }] }, () => (async function* () {})())
  }
  sent({ provider: 'p', model: 'm', sessionId: 'sends-fifo-0', messages: [{ role: 'user', content: 'x2' }] }, () => (async function* () {})())
  sent({ provider: 'p', model: 'm', sessionId: 'sends-fifo-512', messages: [{ role: 'user', content: 'x' }] }, () => (async function* () {})())
  assert.equal(sentRequestFootprint().sessions - before.sessions, 512)
  await ctx.dispose()
  assert.deepEqual(sentRequestFootprint(), before, 'plugin dispose must reclaim all 512 pending sessions even after step/end + re-send + eviction')
  sent({ provider: 'p', model: 'm', sessionId: 'sends-after-dispose', messages: [{ role: 'user', content: 'late' }] }, () => (async function* () {})())
  assert.deepEqual(sentRequestFootprint(), before, 'post-dispose llm/stream invocation must not record pending sends')
})

test('wall-clock step-back with same-step retry matches by causal atSeq (not stale earlier send) and without atSeq clears stale baseline', () => {
  const MIN = 60_000
  const t0 = 1_700_000_000_000
  const prefixA = [{ role: 'user', content: 'prefix-A' }]
  const prefixB = [{ role: 'user', content: 'prefix-B' }]

  // Part 1: Real DSH causal `atSeq` path — A answers, then same-step retry sends A (fails)
  // and B (t=+5s) while clock steps back so Answer(B) lands at t=+2s. Causal `atSeq`
  // matches B (NOT stale A), so subsequent A -> A has only 1 vote and route stays warm!
  const providerSeq = 'sends-clock-retry-seq'
  const idSeq = 'sends-clock-retry-seq-session'
  const evSeq = []
  const sesSeq = { id: idSeq, get seq() { return evSeq.length }, eventAt: seq => evSeq[seq] && { seq, ...evSeq[seq] } }
  const pushSeq = (type, time, data = {}) => { evSeq.push({ type, time, data }) }
  noteSentRequest(idSeq, { provider: providerSeq, model: 'm', messages: prefixA }, { now: t0, atSeq: evSeq.length })
  pushSeq('assistant/message', t0 + 1_000, { message: { source: { provider: providerSeq, model: 'm' } }, usage: { inputTokens: 100_000, cacheReadTokens: 0 } })
  pushSeq('step/end', t0 + 2_000)
  pushSeq('turn/end', t0 + 2_000, { reason: { kind: 'completed' } })
  observeCacheRetention(sesSeq)

  pushSeq('user/message', t0 + 9 * MIN)
  pushSeq('turn/start', t0 + 9 * MIN)
  pushSeq('step/start', t0 + 9 * MIN)
  noteSentRequest(idSeq, { provider: providerSeq, model: 'm', messages: prefixA }, { now: t0 + 9 * MIN + 1_000, atSeq: evSeq.length })
  pushSeq('llm/retry', t0 + 9 * MIN + 1_500)
  noteSentRequest(idSeq, { provider: providerSeq, model: 'm', messages: prefixB }, { now: t0 + 9 * MIN + 5_000, atSeq: evSeq.length })
  // Clock steps back so Answer(B) is stamped at +2s (< B's +5s, > A's +1s).
  pushSeq('assistant/message', t0 + 9 * MIN + 2_000, { message: { source: { provider: providerSeq, model: 'm' } }, usage: { inputTokens: 100_200, cacheReadTokens: 0 } })
  pushSeq('step/end', t0 + 9 * MIN + 2_500)
  pushSeq('turn/end', t0 + 9 * MIN + 2_500, { reason: { kind: 'completed' } })
  observeCacheRetention(sesSeq)

  for (const [mins, tokens] of [[19, 100_400], [29, 100_600]]) {
    pushSeq('user/message', t0 + mins * MIN)
    pushSeq('turn/start', t0 + mins * MIN)
    pushSeq('step/start', t0 + mins * MIN)
    noteSentRequest(idSeq, { provider: providerSeq, model: 'm', messages: prefixA }, { now: t0 + mins * MIN + 1_000, atSeq: evSeq.length })
    pushSeq('assistant/message', t0 + mins * MIN + 2_000, { message: { source: { provider: providerSeq, model: 'm' } }, usage: { inputTokens: tokens, cacheReadTokens: 0 } })
    pushSeq('step/end', t0 + mins * MIN + 3_000)
    pushSeq('turn/end', t0 + mins * MIN + 3_000, { reason: { kind: 'completed' } })
    observeCacheRetention(sesSeq)
  }
  const readerSeq = {
    id: 'sends-clock-retry-seq-reader',
    seq: 1,
    eventAt: seq => (seq === 0
      ? { seq, type: 'assistant/message', time: t0 + 35 * MIN, data: { message: { source: { provider: providerSeq, model: 'm' } }, usage: { inputTokens: 120_000 } } }
      : undefined),
  }
  assert.equal(isSessionPrefixWarm(readerSeq, { now: t0 + 50 * MIN }), true, 'causal atSeq matched B across clock step-back so only one A->A miss voted')
  releaseSentRequests(idSeq)

  // Part 2: Without `atSeq`, wall-clock step-back leaves consumed empty and clears stale baseline A.
  const provider = 'sends-clock-stepback'
  const id = 'sends-clock-stepback-session'
  const events = []
  const session = { id, get seq() { return events.length }, eventAt: seq => events[seq] && { seq, ...events[seq] } }
  const write = (type, time, data = {}) => { events.push({ type, time, data }) }
  const answer = (time, inputTokens) => write('assistant/message', time, {
    message: { source: { provider, model: 'm' } },
    usage: { inputTokens, cacheReadTokens: 0 },
  })
  const step = (time) => {
    write('user/message', time)
    write('turn/start', time)
    write('step/start', time)
  }
  const close = (time) => {
    write('step/end', time)
    write('turn/end', time, { reason: { kind: 'completed' } })
  }

  noteSentRequest(id, { provider, model: 'm', messages: prefixA }, { now: t0 })
  answer(t0 + 1_000, 100_000)
  close(t0 + 2_000)
  observeCacheRetention(session)

  step(t0 + 9 * MIN)
  noteSentRequest(id, { provider, model: 'm', messages: prefixB }, { now: t0 + 9 * MIN + 5_000 })
  answer(t0 + 9 * MIN + 1_000, 100_200)
  close(t0 + 9 * MIN + 2_000)
  observeCacheRetention(session)

  step(t0 + 19 * MIN)
  noteSentRequest(id, { provider, model: 'm', messages: prefixA }, { now: t0 + 19 * MIN + 1_000 })
  answer(t0 + 19 * MIN + 2_000, 100_400)
  close(t0 + 19 * MIN + 3_000)
  observeCacheRetention(session)

  step(t0 + 29 * MIN)
  noteSentRequest(id, { provider, model: 'm', messages: prefixA }, { now: t0 + 29 * MIN + 1_000 })
  answer(t0 + 29 * MIN + 2_000, 100_600)
  close(t0 + 29 * MIN + 3_000)
  observeCacheRetention(session)

  const reader = {
    id: 'sends-clock-stepback-reader',
    seq: 1,
    eventAt: seq => (seq === 0
      ? { seq, type: 'assistant/message', time: t0 + 35 * MIN, data: { message: { source: { provider, model: 'm' } }, usage: { inputTokens: 120_000 } } }
      : undefined),
  }
  assert.equal(isSessionPrefixWarm(reader, { now: t0 + 50 * MIN }), true, 'clock step-back cleared stale A baseline so only one genuine A->A miss voted')
  releaseSentRequests(id)
})
