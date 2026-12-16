// Regression tests for the unbounded memory-review retry loop: a write that keeps
// failing must stay bounded by memoryReviewRetryMax, new messages arriving while
// the cursor is stuck must neither reset the failure count nor bypass the backoff
// cooldown, one coalesced wake must fire when the cooldown ends, and once the
// failure heals the review must recover, persist the cursor, and clear the failure
// state for good — the next batch gets its own fresh retry budget.
//
// All fault injection is deterministic and platform-independent: cursor writes go
// through the memoryReviewWriteText test seam (chmod(0555) does not block writes on
// Windows or for root), and all retry/backoff timing runs on a fake clock injected
// through memoryReviewNow/memoryReviewSetTimeout, so no test races wall-clock time.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { format } from 'node:util'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  whaleStored: true,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', model: 'deepseek/v4', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Writer', role: 'Writer', model: 'deepseek/v4', instructions: '', createdAt: 2 },
    b3: { id: 'b3', sessionId: 'b3', name: 'Coder', role: 'Coder', model: 'deepseek/v4', instructions: '', createdAt: 3 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

const TEAM_GROUP = {
  ...TEAM,
  rooms: {
    r1: {
      id: 'r1', name: 'Launch', named: true, members: ['b2', 'b3'], admin: 'b3', mode: 'everyone', notice: '',
      sessions: { b2: 'g2', b3: 'g3' },
      seq: 4,
      log: [
        { who: 'User', text: 'Ship Launch v2 on Friday', seq: 1 },
        { who: 'Writer', botId: 'b2', text: 'Noted.', seq: 2 },
        { who: 'Coder', botId: 'b3', text: 'Will prepare the build.', seq: 3 },
        { who: 'User', text: 'The launch needs a rollback plan', seq: 4 },
      ],
    },
  },
}

// A controllable clock: time only moves when the test says so, so a cooldown is
// active exactly as long as the test has not advanced past it — no wall-clock races.
function makeClock(startAt = 1_000_000) {
  let now = startAt
  const timers = new Set()
  return {
    now: () => now,
    setTimeout: (fn, ms = 0) => {
      const timer = { at: now + Math.max(ms, 0), fn }
      timers.add(timer)
      return timer
    },
    clearTimeout: (timer) => { timers.delete(timer) },
    pending: () => timers.size,
    advance(ms) {
      now += ms
      for (let round = 0; round < 1_000; round += 1) {
        let best
        for (const timer of timers) {
          if (timer.at <= now && (best === undefined || timer.at < best.at)) best = timer
        }
        if (best === undefined) return
        timers.delete(best)
        best.fn()
      }
      throw new Error('fake clock timers did not quiesce')
    },
  }
}

function start({
  home = mkdtempSync(join(tmpdir(), 'ds-bot-mem-retry-')),
  replies = [],
  history = {},
  config = {},
  team = TEAM,
  clock = makeClock(),
  cursors,
  writeCursor,
} = {}) {
  if (!existsSync(join(home, 'state.json'))) writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  if (cursors !== undefined) {
    mkdirSync(join(home, 'memory'), { recursive: true })
    writeFileSync(join(home, 'memory', 'reviewed.json'), JSON.stringify(cursors))
  }
  const ctx = fakeContext()
  const warnings = []
  ctx.logger.warn = (...args) => warnings.push(format(...args))
  const requests = []
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({ context: { contextWindow: 128_000 }, defaultMaxTokens: 4_000 }),
      async* stream(request) {
        requests.push(request)
        const next = typeof replies === 'function' ? await replies(request) : await replies.shift()
        if (next instanceof Error) throw next
        const out = typeof next === 'object' && next !== null ? next : { text: next ?? '' }
        yield { type: 'text-delta', index: 0, text: out.text ?? '' }
        yield { type: 'finish', reason: { kind: out.finish ?? 'stop' } }
      },
    },
    sessionController: {
      resolveAgent: async (sessionId) => {
        const records = history[sessionId] ?? []
        const seq = (records.at(-1)?.event?.seq ?? 0) + 1
        return { agent: { id: sessionId, session: { id: sessionId, seq } } }
      },
      selectModel: async () => {},
      page: async ({ address, beforeSeq, maxMessages }) => {
        const all = (history[address.sessionId] ?? []).filter(record => beforeSeq === undefined || record.event.seq < beforeSeq)
        const records = maxMessages === undefined ? all : all.slice(-maxMessages)
        return { records, hasMore: records.length < all.length }
      },
    },
    sessions: { messageProjections: [] },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  // The cursor-write seam: the hook decides whether the write fails (by throwing)
  // or is held (by awaiting); the file is only written once the hook allows it.
  const writeTextReal = async (path, text) => {
    await writeCursor?.(path, text)
    // Same contract as the host's writeText: the folder is made when missing, so
    // the first anchor write of a group with no reviewed.json yet does not fail
    // with ENOENT before the review even reaches the model.
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  const rt = createRuntime(ctx, {
    home,
    memoryReview: true,
    memoryReviewDelayMs: 0,
    memoryReviewCatchupDelayMs: 1e9,
    memoryReviewNow: clock.now,
    memoryReviewSetTimeout: clock.setTimeout,
    memoryReviewClearTimeout: clock.clearTimeout,
    memoryReviewWriteText: writeTextReal,
    ...config,
  })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const read = (...path) => readFileSync(join(home, 'memory', ...path), 'utf8')
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, home, rt, call, read, requests, warnings, clock, stop }
}

const settle = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms))

// All three wait loops share one contract: the retry/backoff timers run on the
// injected fake clock (fired deterministically by clock.advance), but the review
// work itself — model stream consumption, one WAL commit per kept change, and
// the cursor write — is real asynchronous I/O that takes real wall-clock time.
// That cost is platform-dependent: Windows file flushes and temp-file renames
// can stall for hundreds of milliseconds each under antivirus scanning, so a
// fixed ITERATION budget (whose wall-clock value varies with event-loop lag)
// flakes in either direction on a slow or loaded machine. A wall-clock deadline
// with a real yield per round tracks the work instead: generous enough for a
// slow CI runner, bounded enough that a genuinely stuck review still fails fast.
const SETTLE_DEADLINE_MS = 30_000

async function reviewed(r) {
  const deadline = Date.now() + SETTLE_DEADLINE_MS
  for (;;) {
    r.clock.advance(0)
    if ((await r.call('state', {})).value.memoryReviews === 0) return
    if (Date.now() >= deadline) throw new Error('memory review did not settle')
    await settle(15)
  }
}

// Every failed review logs exactly one `memory review of <key> failed` warning,
// which makes it a precise sync point: the failure record (count, cooldown) is in
// place once it appears.
async function failuresReached(r, count) {
  const failures = () => r.warnings.filter(line => line.includes('memory review of') && line.includes(' failed: ')).length
  const deadline = Date.now() + SETTLE_DEADLINE_MS
  while (failures() < count) {
    r.clock.advance(0)
    if (failures() >= count) break
    assert.ok(Date.now() < deadline, `timed out waiting for ${count} recorded failures, saw ${failures()}: ${r.warnings.join('\n')}`)
    await settle(15)
  }
  assert.equal(failures(), count, `expected ${count} recorded failures, saw ${failures()}: ${r.warnings.join('\n')}`)
}

async function requestsReached(r, count) {
  const deadline = Date.now() + SETTLE_DEADLINE_MS
  while (r.requests.length < count) {
    r.clock.advance(0)
    if (r.requests.length >= count) break
    assert.ok(Date.now() < deadline, `timed out waiting for ${count} model calls, saw ${r.requests.length}`)
    await settle(15)
  }
  assert.equal(r.requests.length, count, `expected ${count} model calls, saw ${r.requests.length}`)
}

function chatLog() {
  return [
    { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Please remember my deployment preference' }] } } },
    { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Saved.' }] } } } },
  ]
}

function pushMessages(log, userSeq, text) {
  log.push(
    { event: { seq: userSeq, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } } },
    { event: { seq: userSeq + 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Noted.' }] } } } },
  )
}

const idleOf = (id) => ({ agent: { id }, status: 'idle' })

const RETRY_MS = 250

// A cursor write failure that is fully deterministic on every platform and for
// every user: the injected memoryReviewWriteText seam throws until `fault.on`
// flips off. The memory writes themselves succeed, so every retry reaches the
// model and the LLM-call count IS the attempt count. The cursor is pre-seeded so
// no write has to succeed before the injection is in place.
function cursorFault() {
  const fault = { on: true }
  const writeCursor = async () => {
    if (fault.on) throw new Error('injected cursor write failure')
  }
  return { fault, writeCursor }
}

const uniqueAdds = (prefix) => {
  let counter = 0
  return () => {
    counter += 1
    return JSON.stringify({ changes: [{ op: 'add', text: `${prefix} note ${counter}` }] })
  }
}

// A persistently failing write must burn at most memoryReviewRetryMax model calls
// in total. New messages arriving during the cooldown are suppressed, but exactly
// one coalesced wake fires when the cooldown ends — without any further idle. Once
// the failure heals, the recovery probe reads the whole backlog (the prompt must
// contain the backlogged user lines), persists memory and cursor, and clears the
// failure state so the NEXT failing batch gets a fresh independent retryMax budget.
test('a persistently failing write is bounded by memoryReviewRetryMax, wakes once after cooldown, and recovers with a fresh budget', async (t) => {
  const log = chatLog()
  const { fault, writeCursor } = cursorFault()
  const r = start({
    cursors: { 'chat:b2': 9 },
    writeCursor,
    replies: uniqueAdds('Deploy on Fridays only'),
    history: { b2: log },
    config: { memoryReviewRetryMs: RETRY_MS, memoryReviewRetryMax: 3 },
  })
  t.after(() => r.stop())

  await r.call('state', {})
  r.ctx.emit('agent/status', idleOf('b2'))
  await failuresReached(r, 1)
  assert.equal(r.requests.length, 1)
  // The failing batch must NOT advance the cursor past the pre-seeded position.
  assert.deepEqual(JSON.parse(r.read('reviewed.json')), { 'chat:b2': 9 })

  // Automatic backoff retries fire once per cooldown and stop at retryMax = 3 total.
  r.clock.advance(RETRY_MS)
  await failuresReached(r, 2)
  assert.equal(r.requests.length, 2)
  r.clock.advance(RETRY_MS)
  await failuresReached(r, 3)
  assert.equal(r.requests.length, 3, 'retries must stop at memoryReviewRetryMax; no infinite LLM loop')

  // New messages arriving while the cursor is stuck must NOT reset the failure
  // count or bypass the cooldown: failure 3 just landed (the fake clock has not
  // moved since), so its cooldown is still active and this ONE idle is suppressed.
  pushMessages(log, 12, 'Also remember I hate Mondays')
  r.ctx.emit('agent/status', idleOf('b2'))
  await reviewed(r)
  assert.equal(r.requests.length, 3, 'new messages during the backoff cooldown must not bypass it')

  // No further idle is sent: the single coalesced wake fires on its own when the
  // cooldown ends, and the probe runs exactly once for the new messages.
  r.clock.advance(RETRY_MS + 100)
  await failuresReached(r, 4)
  assert.equal(r.requests.length, 4, 'the coalesced wake must run one probe when the cooldown ends, with no further idle')
  // The probe's prompt must carry the backlogged new user lines, not just the old batch.
  const probePrompt = JSON.stringify(r.requests.at(-1))
  assert.match(probePrompt, /Also remember I hate Mondays/, 'the probe prompt must contain the backlogged new user line')
  assert.match(probePrompt, /deployment preference/, 'the probe prompt must still contain the original stuck batch')
  // The probe failed too: count is past retryMax, so nothing re-arms.
  r.clock.advance(RETRY_MS * 3)
  await reviewed(r)
  assert.equal(r.requests.length, 4, 'no retry timer may be re-armed once retryMax is hit')

  // An unchanged batch past retryMax does not probe again on its own, even after
  // the cooldown expired.
  r.ctx.emit('agent/status', idleOf('b2'))
  await reviewed(r)
  assert.equal(r.requests.length, 4, 'an unchanged batch past retryMax must not probe again on its own')

  // Once the failure heals, the next probe succeeds, persists both memory and
  // cursor, and the failure state clears.
  pushMessages(log, 14, 'One more thing: prefer concise answers')
  fault.on = false
  r.ctx.emit('agent/status', idleOf('b2'))
  await requestsReached(r, 5)
  await reviewed(r)
  assert.equal(r.requests.length, 5, 'the healed probe reviews the accumulated batch exactly once')
  const recoveryPrompt = JSON.stringify(r.requests.at(-1))
  assert.match(recoveryPrompt, /prefer concise answers/, 'the recovery prompt must contain the newest user line')
  assert.match(recoveryPrompt, /I hate Mondays/, 'the recovery prompt must contain the backlogged user lines')
  assert.match(r.read('bots', 'b2', 'MEMORY.md'), /Deploy on Fridays only/)
  assert.deepEqual(JSON.parse(r.read('reviewed.json')), { 'chat:b2': 15 }, 'cursor advances past everything once recovered')
  r.clock.advance(RETRY_MS * 2)
  r.ctx.emit('agent/status', idleOf('b2'))
  await reviewed(r)
  assert.equal(r.requests.length, 5, 'success clears the failure state for good')

  // A failure on the NEXT batch after recovery must get a fresh independent
  // retryMax budget — proof that the old failure state was genuinely cleared, not
  // carried over at or past the cap.
  fault.on = true
  pushMessages(log, 16, 'Remember my editor is vim')
  r.ctx.emit('agent/status', idleOf('b2'))
  await failuresReached(r, 5)
  assert.equal(r.requests.length, 6, 'the next batch starts a fresh budget with its first failure')
  r.clock.advance(RETRY_MS)
  await failuresReached(r, 6)
  assert.equal(r.requests.length, 7, 'fresh budget: first automatic retry')
  r.clock.advance(RETRY_MS)
  await failuresReached(r, 7)
  assert.equal(r.requests.length, 8, 'fresh budget: the new batch burns its own full retryMax of 3 model calls')
  r.clock.advance(RETRY_MS * 4)
  await reviewed(r)
  assert.equal(r.requests.length, 8, 'the fresh budget is bounded too')
  assert.deepEqual(JSON.parse(r.read('reviewed.json')), { 'chat:b2': 15 }, 'the cursor never advanced past the recovered position')
})

// While retries are still below retryMax, new messages must not reset the failure
// count either: continuity keys on the stuck cursor position, not on how far the
// unread batch reaches.
test('new messages during active retries never reset the failure count below retryMax', async (t) => {
  const log = chatLog()
  const { writeCursor } = cursorFault()
  const r = start({
    cursors: { 'chat:b2': 9 },
    writeCursor,
    replies: uniqueAdds('Deploy on Fridays only'),
    history: { b2: log },
    config: { memoryReviewRetryMs: RETRY_MS, memoryReviewRetryMax: 3 },
  })
  t.after(() => r.stop())

  await r.call('state', {})
  r.ctx.emit('agent/status', idleOf('b2'))
  await failuresReached(r, 1)
  assert.equal(r.requests.length, 1)

  // Feed new messages right after the first failure. Under the count-reset bug
  // each new message restarted count at 1, granting three fresh automatic retries
  // per message forever; here the total must stay capped at retryMax = 3.
  pushMessages(log, 12, 'Also remember I hate Mondays')
  r.ctx.emit('agent/status', idleOf('b2'))
  pushMessages(log, 14, 'And I prefer concise answers')
  r.ctx.emit('agent/status', idleOf('b2'))
  await reviewed(r)
  r.clock.advance(RETRY_MS)
  await failuresReached(r, 2)
  r.clock.advance(RETRY_MS)
  await failuresReached(r, 3)
  r.clock.advance(RETRY_MS * 3)
  await reviewed(r)
  assert.equal(r.requests.length, 3, 'new messages must not reset the count: the total stays bounded by retryMax')
})

// P1-1: a multi-pass overflow review whose final pass keeps failing the cursor
// write must stay bounded. The passes used to reset the failure count in passes
// 1..3 (whose "cursor write" never advances past `since`), so pass 4's failing
// write restarted from pass 1 forever. The overflow position must survive until
// the final cursor write lands, so retries re-enter directly at the final pass.
test('P1-1: multi-pass overflow with a failing cursor write is bounded and resumes at the final pass', async (t) => {
  const log = chatLog()
  const { fault, writeCursor } = cursorFault()
  let replyCounter = 0
  const r = start({
    cursors: { 'chat:b2': 9 },
    writeCursor,
    replies: () => {
      replyCounter += 1
      return JSON.stringify({
        changes: Array.from({ length: 8 }, (_, i) => ({ op: 'add', text: `Overflow fact ${replyCounter}-${i}` })),
      })
    },
    history: { b2: log },
    config: { memoryReviewRetryMs: RETRY_MS, memoryReviewRetryMax: 3 },
  })
  t.after(() => r.stop())

  await r.call('state', {})
  r.ctx.emit('agent/status', idleOf('b2'))
  // Passes 1..3 apply 8 changes each and hold the cursor; pass 4 is forced final
  // by REVIEW_PASSES_MAX, its cursor write fails. That is 4 model calls for the
  // first failure — not a reset count of 1 per pass.
  await failuresReached(r, 1)
  assert.equal(r.requests.length, 4, 'the first failure lands at the forced-final pass 4, after exactly 4 model calls')
  assert.deepEqual(JSON.parse(r.read('reviewed.json')), { 'chat:b2': 9 }, 'the cursor never moved while writes fail')

  // Each backoff retry re-enters at the FINAL pass (the overflow position was
  // kept), so each retry costs exactly 1 model call, and the total stays bounded
  // at 4 + (retryMax - 1) instead of restarting the multi-pass loop forever.
  r.clock.advance(RETRY_MS)
  await failuresReached(r, 2)
  assert.equal(r.requests.length, 5, 'retry re-enters at the final pass, not pass 1')
  r.clock.advance(RETRY_MS)
  await failuresReached(r, 3)
  assert.equal(r.requests.length, 6, 'retries stop at retryMax even for overflow reviews')
  r.clock.advance(RETRY_MS * 4)
  await reviewed(r)
  assert.equal(r.requests.length, 6, 'no further model calls once retryMax is hit')

  // Healing plus new messages lets one probe finish the batch: the final cursor
  // write lands, the overflow position clears, and the failure state is gone.
  pushMessages(log, 12, 'One more overflow fact')
  fault.on = false
  r.ctx.emit('agent/status', idleOf('b2'))
  await requestsReached(r, 7)
  await reviewed(r)
  assert.equal(r.requests.length, 7, 'the healed probe finishes the batch in its final pass')
  assert.deepEqual(JSON.parse(r.read('reviewed.json')), { 'chat:b2': 13 }, 'cursor advances past everything once the write heals')
  assert.match(r.read('bots', 'b2', 'MEMORY.md'), /Overflow fact 1-0/)
  r.clock.advance(RETRY_MS * 2)
  r.ctx.emit('agent/status', idleOf('b2'))
  await reviewed(r)
  assert.equal(r.requests.length, 7, 'success clears both the overflow position and the failure state')
})

// P1-3: every reviewed.json mutation — cursor advance and archive-time key
// deletion — goes through one serialized chain. An archive of bot b3 whose write
// is slow must never overwrite the newer cursor of bot b2's concurrent review.
test('P1-3: a slow archive write cannot regress a concurrent cursor advance', async (t) => {
  const log = chatLog()
  // Explicit deferred barriers instead of any wall-clock settling:
  // - `archiveWriteHeld` proves the archive's delete write is genuinely in flight
  //   before the review even starts;
  // - the journal row and the vanished pending file prove the review's memory
  //   publish is complete, after which nothing but microtasks stands before its
  //   cursor-write enqueue — so releasing the gate there guarantees the two writes
  //   genuinely overlap inside the one chain.
  let releaseWrite
  let archiveWriteHeld
  let secondEnqueue
  const held = new Promise(resolve => { archiveWriteHeld = resolve })
  const gate = new Promise(resolve => { releaseWrite = resolve })
  const cursorEnqueued = new Promise(resolve => { secondEnqueue = resolve })
  const writeOrder = []
  let writes = 0
  let enqueues = 0
  const writeCursor = async (path, text) => {
    writes += 1
    writeOrder.push(JSON.parse(text))
    // The archive's delete write is the first one through the chain; holding it
    // reproduces the race in which it used to land AFTER the review's advance.
    if (writes === 1) {
      archiveWriteHeld()
      await gate
    }
  }
  const r = start({
    cursors: { 'chat:b2': 9, 'chat:b3': 5 },
    writeCursor,
    replies: uniqueAdds('Deploy on Fridays only'),
    history: { b2: log },
    config: {
      memoryReviewRetryMs: RETRY_MS,
      memoryReviewRetryMax: 3,
      memoryReviewOnCursorEnqueue: () => {
        enqueues += 1
        if (enqueues === 2) secondEnqueue()
      },
    },
  })
  t.after(() => r.stop())
  await r.call('state', {})

  // Archive b3 first: its key deletion enters the serialized chain first, with the
  // stale snapshot { 'chat:b2': 9 } — and is held inside the write.
  const archiving = r.rt.archiveBotMemory('b3')
  await held
  // b2's review runs meanwhile and advances 9 -> 11 behind the archive write.
  r.ctx.emit('agent/status', idleOf('b2'))
  r.clock.advance(0)
  await requestsReached(r, 1)
  // Wait on the explicit enqueue barrier: proves the review's cursor write has
  // entered cursorChain behind the held archive write before the gate opens.
  await cursorEnqueued
  releaseWrite()
  await archiving
  await reviewed(r)
  // Serialization means the archive's older snapshot can never land after the
  // review's newer one: the disk must hold the advanced cursor without chat:b3.
  assert.deepEqual(JSON.parse(r.read('reviewed.json')), { 'chat:b2': 11 }, 'the archive write must not regress the concurrent cursor advance')
  // Deterministic write ordering: exactly two writes, the archive's stale snapshot
  // strictly before the review's advance — and the review's snapshot itself proves
  // the chain wrote the newest map, not a stale one.
  assert.deepEqual(writeOrder, [{ 'chat:b2': 9 }, { 'chat:b2': 11 }], 'the archive write must land strictly before the cursor advance, both through the one chain')
  assert.match(r.read('bots', 'b2', 'MEMORY.md'), /Deploy on Fridays only/)
  assert.equal(existsSync(join(r.home, 'memory', 'bots', 'b3', 'MEMORY.md')), false, 'b3 memory is archived away')
})

// P1-4: a group review's failure continuity keys on the EFFECTIVE since
// (max(cursor, memoryReviewBlockedThrough)), and a pre-batch failure — the group
// ledger unreadable — must neither clobber the model failure's record nor reset
// its count. With retryMax = 2 the reset would re-arm a fresh retry timer, so a
// single extra automatic model call proves the bug; none may happen here.
test('P1-4: a group ledger read failure during cooldown keeps the failure record intact', async (t) => {
  const replies = [
    new Error('model is down'),
    JSON.stringify({ changes: [{ op: 'add', text: 'The launch needs a rollback plan' }] }),
  ]
  const r = start({
    team: TEAM_GROUP,
    replies,
    config: { memoryReviewRetryMs: RETRY_MS, memoryReviewRetryMax: 2 },
  })
  t.after(() => r.stop())
  await r.call('state', {})
  // The group has blocked lines through seq 2, so the effective since is 2 even
  // though no cursor exists: continuity must key on 2, not on undefined.
  r.rt.state.rooms.r1.memoryReviewBlockedThrough = 2

  r.ctx.emit('agent/status', idleOf('g3'))
  await failuresReached(r, 1)
  assert.equal(r.requests.length, 1, 'the first failure is the model call itself')

  // The retry fires once the backoff passes, but now the group ledger cannot be
  // read: the review fails BEFORE any batch is read. This must not overwrite the
  // failure entry with the raw (undefined) cursor — which would reset the count —
  // and must not clobber the recorded far end either.
  const originalLinesAfter = r.rt.groupLinesAfter
  r.rt.groupLinesAfter = async () => { throw new Error('disk ledger read failed') }
  r.clock.advance(RETRY_MS)
  await failuresReached(r, 2)

  // count is now 2 = retryMax, so NO further retry timer may exist. Heal the
  // ledger and advance well past every backoff: nothing may call the model again.
  r.rt.groupLinesAfter = originalLinesAfter
  r.clock.advance(RETRY_MS * 10)
  await reviewed(r)
  assert.equal(r.requests.length, 1, 'a pre-batch failure must not reset the count: no fresh retry timer may fire')

  // With the ledger healed, an idle carrying the UNCHANGED batch must still not
  // call the model: this only holds when the failed batch's far end `through`
  // survived the pre-batch failure — had it been clobbered, the unchanged batch
  // would look new and probe on its own here.
  r.ctx.emit('agent/status', idleOf('g3'))
  await reviewed(r)
  r.clock.advance(0)
  await settle(20)
  assert.equal(r.requests.length, 1, 'the unchanged batch past retryMax must not probe: the preserved failure horizon still covers it')

  // A new user line past the preserved failure horizon may probe once. The probe
  // only runs because `through` survived the ledger failure — and it succeeds,
  // advancing the cursor past everything.
  const room = r.rt.state.rooms.r1
  room.log.push({ who: 'User', text: 'The rollback plan must cover the database', seq: 5 })
  room.seq = 5
  r.ctx.emit('agent/status', idleOf('g3'))
  await requestsReached(r, 2)
  await reviewed(r)
  assert.equal(r.requests.length, 2, 'one probe runs for the genuinely new line past the failed batch')
  const probePrompt = JSON.stringify(r.requests.at(-1))
  assert.match(probePrompt, /rollback plan must cover the database/, 'the probe prompt contains the new user line')
  assert.match(probePrompt, /needs a rollback plan/, 'the probe prompt contains the backlogged user line')
  assert.deepEqual(JSON.parse(r.read('reviewed.json')), { 'group:r1': 5 }, 'cursor advances past everything once recovered')
  assert.match(r.read('groups', 'r1', 'MEMORY.md'), /rollback plan/)
})

// R3 P1-1: after retryMax, new messages during the cooldown arm exactly one
// coalesced probe wake. A transient pre-batch failure — the ledger unreadable —
// triggered by a further idle before the cooldown ends must NOT cancel that armed
// probe: the probe stands for the new messages, not for the failed attempt, and
// with the count at retryMax nothing would ever re-arm it, so cancelling it would
// lose the wake for good.
test('R3 P1-1: a transient pre-batch ledger failure does not cancel an armed cooldown probe', async (t) => {
  const replies = [
    new Error('model is down'),
    new Error('model is down'),
    JSON.stringify({ changes: [{ op: 'add', text: 'The launch needs a rollback plan' }] }),
  ]
  const r = start({
    team: TEAM_GROUP,
    replies,
    config: { memoryReviewRetryMs: RETRY_MS, memoryReviewRetryMax: 2 },
  })
  t.after(() => r.stop())
  await r.call('state', {})

  // Two failing model calls burn the full retry budget of 2.
  r.ctx.emit('agent/status', idleOf('g3'))
  await failuresReached(r, 1)
  r.clock.advance(RETRY_MS)
  await failuresReached(r, 2)
  assert.equal(r.requests.length, 2, 'retry budget exhausted at retryMax = 2')

  // A new user line arrives during the cooldown: the idle itself is suppressed,
  // but it arms the single coalesced probe wake.
  const room = r.rt.state.rooms.r1
  room.log.push({ who: 'User', text: 'The rollback plan must cover the database', seq: 5 })
  room.seq = 5
  r.ctx.emit('agent/status', idleOf('g3'))
  await reviewed(r)
  assert.equal(r.requests.length, 2, 'the idle during the cooldown is suppressed')

  // Before the cooldown ends, another idle hits a transient ledger read failure —
  // a failure BEFORE any batch is read. It must leave the armed probe wake in
  // place.
  const originalLinesAfter = r.rt.groupLinesAfter
  r.rt.groupLinesAfter = async () => { throw new Error('transient disk ledger read failed') }
  r.ctx.emit('agent/status', idleOf('g3'))
  await failuresReached(r, 3)
  assert.equal(r.requests.length, 2, 'the pre-batch failure reaches no model call')
  r.rt.groupLinesAfter = originalLinesAfter

  // The probe wake fires at its original time although the failure count is at
  // retryMax: exactly one probe runs, reads the backlogged lines, succeeds, and
  // clears the failure state.
  r.clock.advance(RETRY_MS + 50)
  await requestsReached(r, 3)
  await reviewed(r)
  assert.equal(r.requests.length, 3, 'the armed probe wake must survive the pre-batch failure and fire once the cooldown ends')
  const probePrompt = JSON.stringify(r.requests.at(-1))
  assert.match(probePrompt, /rollback plan must cover the database/, 'the probe prompt contains the new user line')
  assert.deepEqual(JSON.parse(r.read('reviewed.json')), { 'group:r1': 5 }, 'the probe advances the cursor past everything')
  assert.match(r.read('groups', 'r1', 'MEMORY.md'), /rollback plan/)
  r.clock.advance(RETRY_MS * 3)
  r.ctx.emit('agent/status', idleOf('g3'))
  await reviewed(r)
  assert.equal(r.requests.length, 3, 'the successful probe clears the failure state for good')
})

// R3 P1-2: a timed wake — backoff retry or cooldown probe — must never bypass the
// busy check a normal idle applies. When a member starts a new turn before the
// cooldown expires, the wake must NOT review mid-turn (reading in-flight lines
// and passing the cursor over them before the turn settles); the review waits for
// the turn's own idle and runs then.
test('R3 P1-2: a timed wake defers to a busy member turn instead of reviewing mid-turn', async (t) => {
  const replies = [
    new Error('model is down'),
    new Error('model is down'),
    JSON.stringify({ changes: [{ op: 'add', text: 'The launch needs a rollback plan' }] }),
  ]
  const r = start({
    team: TEAM_GROUP,
    replies,
    config: { memoryReviewRetryMs: RETRY_MS, memoryReviewRetryMax: 2 },
  })
  t.after(() => r.stop())
  await r.call('state', {})

  // The first failure arms a backoff retry timer.
  r.ctx.emit('agent/status', idleOf('g3'))
  await failuresReached(r, 1)
  assert.equal(r.requests.length, 1)

  // A member starts a new turn before the backoff ends. When the retry timer
  // fires mid-turn it must NOT queue the review — and because the wake still ends
  // the cooldown, the turn's own idle picks the review up at once when it finishes.
  r.ctx.emit('agent/status', { agent: { id: 'g2' }, status: 'running' })
  r.clock.advance(RETRY_MS + 50)
  await reviewed(r)
  r.clock.advance(0)
  await settle(20)
  assert.equal(r.requests.length, 1, 'the retry wake must not review while a member turn is running')
  r.ctx.emit('agent/status', idleOf('g2'))
  await failuresReached(r, 2)
  assert.equal(r.requests.length, 2, 'the review runs as soon as the member turn goes idle')

  // The retry budget is now exhausted. New messages during the cooldown arm the
  // coalesced probe — but the member turn starts again before the cooldown ends,
  // so the probe wake must defer exactly the same way.
  const room = r.rt.state.rooms.r1
  room.log.push({ who: 'User', text: 'The rollback plan must cover the database', seq: 5 })
  room.seq = 5
  r.ctx.emit('agent/status', idleOf('g3'))
  await reviewed(r)
  assert.equal(r.requests.length, 2, 'the idle during the cooldown only arms the probe')
  r.ctx.emit('agent/status', { agent: { id: 'g2' }, status: 'running' })
  r.clock.advance(RETRY_MS + 50)
  await reviewed(r)
  r.clock.advance(0)
  await settle(20)
  assert.equal(r.requests.length, 2, 'the probe wake must not review while a member turn is running')
  assert.deepEqual(JSON.parse(readFileSync(join(r.home, 'memory', 'reviewed.json'), 'utf8')), { 'group:r1': 0 }, 'the cursor never passed any in-flight line: only the first review anchor is on disk')

  // The member turn ends: its idle schedules the review, the cooldown has ended,
  // and the probe reads the backlog — the same lines, after the turn, not inside it.
  r.ctx.emit('agent/status', idleOf('g2'))
  await requestsReached(r, 3)
  await reviewed(r)
  assert.equal(r.requests.length, 3, 'the deferred probe runs once the group is idle')
  const probePrompt = JSON.stringify(r.requests.at(-1))
  assert.match(probePrompt, /rollback plan must cover the database/, 'the deferred probe reads the backlogged user line')
  assert.deepEqual(JSON.parse(r.read('reviewed.json')), { 'group:r1': 5 }, 'cursor advances past everything once reviewed')
})

// R4 P1-1: when a group is only in its wrap-up phase (`roomActive(roomId) === true`
// with no active members), wrap-up completion does not guarantee another member
// `idle` event. A timed retry/probe wake (or a queued review) must therefore keep
// polling via the normal group wait mechanism instead of dropping the wake.
test('R4 P1-1: timed wake during group wrap-up polls until wrap-up finishes without requiring another member idle', async (t) => {
  let wrappingUp = false
  const replies = [
    new Error('model is down'),
    JSON.stringify({ changes: [{ op: 'add', text: 'Wrap-up memory survives without extra idle' }] }),
  ]
  const r = start({
    team: TEAM_GROUP,
    replies,
    config: { memoryReviewRetryMs: RETRY_MS, memoryReviewRetryMax: 2, memoryReviewGroupWaitMs: 100 },
  })
  t.after(() => r.stop())
  await r.call('state', {})
  r.rt.roomActive = (roomId) => roomId === 'r1' && wrappingUp

  // First attempt fails and arms the backoff retry timer.
  r.ctx.emit('agent/status', idleOf('g3'))
  await failuresReached(r, 1)
  assert.equal(r.requests.length, 1)

  // Group enters wrap-up only (no active member sessions) before the retry fires.
  wrappingUp = true
  r.clock.advance(RETRY_MS + 50)
  await settle(20)
  assert.equal(r.requests.length, 1, 'must not review while group wrap-up is active')

  // Wrap-up finishes without emitting any member idle event: the group poll must
  // pick up the wake and complete the review.
  wrappingUp = false
  r.clock.advance(500)
  await requestsReached(r, 2)
  await reviewed(r)
  assert.equal(r.requests.length, 2, 'group poll must preserve the timed wake across wrap-up')
  assert.deepEqual(JSON.parse(r.read('reviewed.json')), { 'group:r1': 4 })
  assert.match(r.read('groups', 'r1', 'MEMORY.md'), /Wrap-up memory survives/)
})

// R4 P1-2: if a group member starts a new turn while `groupLinesAfter` is awaiting,
// the review must re-check busyness before merging `live.log` so in-flight lines are
// never read by the model or skipped past in `reviewed.json` before the turn settles.
test('R4 P1-2: group review aborts before merging live log if a member starts a turn during ledger read', async (t) => {
  const replies = [
    JSON.stringify({ changes: [{ op: 'add', text: 'Settled turn line captured cleanly' }] }),
  ]
  const r = start({
    team: TEAM_GROUP,
    replies,
    config: { memoryReviewRetryMs: RETRY_MS, memoryReviewRetryMax: 2 },
  })
  t.after(() => r.stop())
  await r.call('state', {})

  const originalLinesAfter = r.rt.groupLinesAfter
  let ledgerEntered
  let releaseLedger
  const entered = new Promise(resolve => { ledgerEntered = resolve })
  const gate = new Promise(resolve => { releaseLedger = resolve })
  let pausedOnce = false
  r.rt.groupLinesAfter = async (roomId, since) => {
    const res = await originalLinesAfter(roomId, since)
    if (!pausedOnce) {
      pausedOnce = true
      ledgerEntered()
      await gate
    }
    return res
  }

  r.ctx.emit('agent/status', idleOf('g3'))
  r.clock.advance(0)
  await entered

  // While the ledger read is in flight, g2 begins a new turn and appends a live line.
  r.ctx.emit('agent/status', { agent: { id: 'g2' }, status: 'running' })
  r.rt.state.rooms.r1.log.push({ who: 'User', text: 'In-flight turn must not be reviewed mid-turn', seq: 5 })
  r.rt.state.rooms.r1.seq = 5
  releaseLedger()
  await reviewed(r)
  await settle(20)
  assert.equal(r.requests.length, 0, 'must not call the model with in-flight turn lines')
  assert.equal(existsSync(join(r.home, 'memory', 'reviewed.json')), false, 'must not advance cursor while member turn is running')

  // Once g2 finishes its turn and goes idle, the review runs and captures everything.
  r.ctx.emit('agent/status', idleOf('g2'))
  r.clock.advance(0)
  await requestsReached(r, 1)
  await reviewed(r)
  assert.equal(r.requests.length, 1)
  assert.match(JSON.stringify(r.requests[0]), /In-flight turn must not be reviewed mid-turn/)
  assert.deepEqual(JSON.parse(r.read('reviewed.json')), { 'group:r1': 5 })
})

// R5 P1: if a new message arrives during cooldown while a `retry` timer is already
// armed (count = retryMax - 1), and a subsequent idle hits a transient pre-batch
// ledger failure (pushing count to retryMax), the upgraded timer must NOT be
// cancelled — once the ledger heals and cooldown expires, the model must still be
// called without requiring another idle.
test('R5 P1: new message during backoff upgrades retry timer so a pre-batch ledger failure at retryMax keeps the wake', async (t) => {
  const replies = [
    new Error('model is down'),
    JSON.stringify({ changes: [{ op: 'add', text: 'Upgraded retry timer kept the wake' }] }),
  ]
  const r = start({
    team: TEAM_GROUP,
    replies,
    config: { memoryReviewRetryMs: RETRY_MS, memoryReviewRetryMax: 2 },
  })
  t.after(() => r.stop())
  await r.call('state', {})

  // First model failure sets count = 1 (< retryMax = 2) and arms a 'retry' timer.
  r.ctx.emit('agent/status', idleOf('g3'))
  await failuresReached(r, 1)
  assert.equal(r.requests.length, 1)

  // A new message arrives during the cooldown: upgrades the existing 'retry' timer to 'probe'.
  const room = r.rt.state.rooms.r1
  room.log.push({ who: 'User', text: 'Critical message during retry backoff', seq: 5 })
  room.seq = 5
  r.ctx.emit('agent/status', idleOf('g3'))
  await reviewed(r)
  assert.equal(r.requests.length, 1)

  // Another idle hits a transient pre-batch ledger failure, pushing count to retryMax (2).
  const originalLinesAfter = r.rt.groupLinesAfter
  r.rt.groupLinesAfter = async () => { throw new Error('transient ledger error') }
  r.ctx.emit('agent/status', idleOf('g3'))
  await failuresReached(r, 2)
  assert.equal(r.requests.length, 1)

  // Ledger recovers; cooldown expires with NO further idle event.
  r.rt.groupLinesAfter = originalLinesAfter
  r.clock.advance(RETRY_MS + 50)
  await requestsReached(r, 2)
  await reviewed(r)
  assert.equal(r.requests.length, 2, 'upgraded wake must survive pre-batch failure at retryMax')
  assert.match(JSON.stringify(r.requests.at(-1)), /Critical message during retry backoff/)
  assert.deepEqual(JSON.parse(r.read('reviewed.json')), { 'group:r1': 5 })
})

// R5 P2: an already-queued group review that encounters wrap-up (`roomActive` with
// no active members) when `runNext` executes must re-schedule via group poll rather
// than staying stranded in `reviewQueue`.
test('R5 P2: queued group review encountering wrap-up inside runNext polls until wrap-up ends', async (t) => {
  let wrappingUp = false
  let firstWriteEntered
  let releaseFirstWrite
  const writeStarted = new Promise(resolve => { firstWriteEntered = resolve })
  const writeGate = new Promise(resolve => { releaseFirstWrite = resolve })
  let cursorWrites = 0
  const writeCursor = async () => {
    cursorWrites += 1
    if (cursorWrites === 1) {
      firstWriteEntered()
      await writeGate
    }
  }
  const replies = [
    JSON.stringify({ changes: [] }),
    JSON.stringify({ changes: [{ op: 'add', text: 'Queued group review survived wrap-up' }] }),
  ]
  const r = start({
    team: TEAM_GROUP,
    replies,
    writeCursor,
    cursors: { 'chat:b2': 9 },
    history: { b2: chatLog() },
    config: { memoryReviewRetryMs: RETRY_MS, memoryReviewRetryMax: 2, memoryReviewGroupWaitMs: 100 },
  })
  t.after(() => r.stop())
  await r.call('state', {})
  r.rt.roomActive = (roomId) => roomId === 'r1' && wrappingUp

  // Occupy reviewChain with b2's chat review, paused inside its cursor write.
  r.ctx.emit('agent/status', idleOf('b2'))
  r.clock.advance(0)
  await writeStarted

  // Queue group r1's review while wrappingUp is false so it enters reviewQueue behind b2.
  r.ctx.emit('agent/status', idleOf('g3'))
  r.clock.advance(0)
  await settle(20)

  // Now wrap-up begins BEFORE b2 finishes, so runNext for r1 sees roomActive === true!
  wrappingUp = true
  releaseFirstWrite()
  await settle(20)
  assert.equal(r.requests.length, 1, 'r1 must not review while wrap-up is active')

  // Wrap-up ends without any member idle: group poll must run r1's review.
  wrappingUp = false
  r.clock.advance(500)
  await requestsReached(r, 2)
  await reviewed(r)
  assert.equal(r.requests.length, 2)
  assert.equal(JSON.parse(r.read('reviewed.json'))['group:r1'], 4)
  assert.match(r.read('groups', 'r1', 'MEMORY.md'), /Queued group review survived wrap-up/)
})
