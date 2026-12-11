// Contract tests for startup performance & pacing fixes:
// 1. memory-review.js: bounded backward scans (first & incremental), fail-closed trust
//    at truncation boundaries, cancellation signal propagation, and staggered 40-Bot
//    startup catch-up pacing.
// 2. resume.js: bounded concurrency for startup delivery reconciliation (preventing
//    simultaneous 30s timeout storms across 10-40 cold Sessions while staying immune to
//    single-session head-of-line blocking) and bounded early startup dispatch.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as realDelay } from 'node:timers/promises'
import { after, test } from 'node:test'
import { format } from 'node:util'
import { createRuntime } from '../index.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { fakeContext } from './fake-ctx.js'

const tempHomes = []
after(() => {
  for (const dir of tempHomes) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch {}
  }
})
const tempHome = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempHomes.push(dir)
  return dir
}

function makeClock(startAt = 1_000_000) {
  let now = startAt
  const timers = new Set()
  return {
    now: () => now,
    setTimeout: (fn, ms = 0) => {
      const timer = { at: now + Math.max(ms, 0), fn, unref() {} }
      timers.add(timer)
      return timer
    },
    clearTimeout: (timer) => { timers.delete(timer) },
    pending: () => timers.size,
    async advance(ms) {
      now += ms
      for (let round = 0; round < 2_000; round += 1) {
        let best
        for (const timer of timers) {
          if (timer.at <= now && (best === undefined || timer.at < best.at)) best = timer
        }
        if (best === undefined) return
        timers.delete(best)
        best.fn()
        // Flush microtasks so async chains scheduled by the timer can register their next timer.
        for (let tick = 0; tick < 8; tick += 1) await Promise.resolve()
      }
      throw new Error('fake clock timers did not quiesce')
    },
  }
}

async function flushMicrotasks(rounds = 24) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}

function makeMemoryHarness({
  home = tempHome('ds-bot-startup-mem-'),
  team,
  history = {},
  replies = [],
  config = {},
  clock,
  cursors,
  onPage,
  onReadSeq,
} = {}) {
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  if (cursors !== undefined) {
    mkdirSync(join(home, 'memory'), { recursive: true })
    writeFileSync(join(home, 'memory', 'reviewed.json'), JSON.stringify(cursors))
  }
  const ctx = fakeContext()
  const warnings = []
  ctx.logger.warn = (...args) => warnings.push(format(...args))
  const requests = []
  const pageCalls = []
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({ context: { contextWindow: 128_000 }, defaultMaxTokens: 4_000 }),
      async* stream(request) {
        requests.push(request)
        const next = typeof replies === 'function' ? await replies(request) : replies.shift()
        const out = typeof next === 'object' && next !== null ? next : { text: next ?? JSON.stringify({ changes: [] }) }
        yield { type: 'text-delta', index: 0, text: out.text ?? '' }
        yield { type: 'finish', reason: { kind: out.finish ?? 'stop' } }
      },
    },
    sessionController: {
      resolveAgent: async (sessionId) => {
        onReadSeq?.(sessionId)
        const records = history[sessionId] ?? []
        const seq = (records.at(-1)?.event?.seq ?? 0) + 1
        return { agent: { id: sessionId, session: { id: sessionId, seq } } }
      },
      selectModel: async () => {},
      page: async (args, signal) => {
        pageCalls.push({ sessionId: args.address.sessionId, throughSeq: args.throughSeq, beforeSeq: args.beforeSeq, signal })
        if (onPage) return onPage(args, signal)
        const sessionRecords = history[args.address.sessionId] ?? []
        const tailSeq = sessionRecords.at(-1)?.event?.seq
        // Enforce real DSH session-controller contract: throughSeq > observation.cursor throws gateway/bad-request.
        if (args.throughSeq !== undefined && (tailSeq === undefined || args.throughSeq > tailSeq)) {
          throw Object.assign(new Error(`session history cut ${args.throughSeq} exceeds ${tailSeq ?? -1}`), { code: 'gateway/bad-request' })
        }
        const all = sessionRecords.filter(r =>
          (args.throughSeq === undefined || r.event.seq <= args.throughSeq)
          && (args.beforeSeq === undefined || r.event.seq < args.beforeSeq),
        )
        const records = args.maxMessages === undefined ? all : all.slice(-args.maxMessages)
        return { records, hasMore: records.length < all.length }
      },
    },
    sessions: { messageProjections: [] },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  const runtimeConfig = {
    home,
    memoryReviewDelayMs: 0,
    ...(clock ? {
      memoryReviewNow: clock.now,
      memoryReviewSetTimeout: clock.setTimeout,
      memoryReviewClearTimeout: clock.clearTimeout,
    } : {}),
    ...config,
  }
  const rt = createRuntime(ctx, runtimeConfig)
  const readCursors = () => {
    const file = join(home, 'memory', 'reviewed.json')
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
  }
  const stop = async () => {
    await ctx.dispose()
  }
  return { home, ctx, rt, requests, warnings, pageCalls, readCursors, stop }
}

const smallTeam = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  whaleStored: true,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', model: 'deepseek/v4', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Worker', role: 'Worker', model: 'deepseek/v4', instructions: '', createdAt: 2 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

test('memory-review first scan bounds pages on relay-only history with trailing turn/end and skips rescan on restart', async (t) => {
  // 20 pages (4,000 events) of bot-to-bot relays + assistant answers, ending with a real DSH turn/end event.
  const records = []
  for (let i = 1; i <= 4000; i += 2) {
    records.push({
      event: {
        seq: i,
        type: 'user/message',
        data: { source: { kind: 'bot' }, content: [{ type: 'text', text: `[Relay #${i}] status update` }] },
      },
    })
    records.push({
      event: {
        seq: i + 1,
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: `Handled relay #${i}` }] } },
      },
    })
  }
  records.push({ event: { seq: 4001, type: 'turn/end', data: { turn: 1000, reason: { kind: 'stop' } } } })
  const h = makeMemoryHarness({
    team: smallTeam,
    history: { b2: records },
    config: { memoryReviewFirstScanPages: 3, memoryReviewCatchupDelayMs: 60_000 },
  })
  await h.rt.load()
  h.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'idle' })
  for (let i = 0; i < 200 && h.rt.memoryReviews() > 0; i += 1) await realDelay(10)

  assert.equal(h.pageCalls.length, 3, 'first review on relay-only session must stop at memoryReviewFirstScanPages')
  assert.equal(h.requests.length, 0, 'relay-only session with no owner lines must make zero LLM calls')
  assert.equal(h.warnings.length, 0, `unexpected warnings: ${h.warnings.join('\n')}`)
  assert.equal(h.readCursors()['chat:b2'], 4001, 'cursor must advance past trailing turn/end so restart does not rescan')
  const persistedHome = h.home
  await h.stop()

  // Simulate restart: catchUp must see session.seq - 1 (4001) <= cursor (4001) and perform 0 page() calls.
  let restartProbed = 0
  const h2 = makeMemoryHarness({
    home: persistedHome,
    team: smallTeam,
    history: { b2: records },
    onReadSeq: (sid) => { if (sid === 'b2') restartProbed += 1 },
    config: { memoryReviewCatchupDelayMs: 10, memoryReviewCatchupSpacingMs: 0, memoryReviewCatchupProbePauseMs: 0 },
  })
  t.after(h2.stop)
  for (let i = 0; i < 200 && restartProbed === 0; i += 1) await realDelay(10)
  assert.ok(restartProbed >= 1, 'restart catchUp must probe b2 before asserting zero page calls')
  await realDelay(20)
  assert.equal(h2.pageCalls.length, 0, 'restart catchUp must not rescan already-capped relay session with trailing turn/end')
  assert.equal(h2.rt.memoryReviews(), 0)
})

test('memory-review cold incremental catchUp never passes throughSeq past observation.cursor', async (t) => {
  // Cold session with cursor=10 and tailSeq=49 (< since + window = 3810): must omit throughSeq.
  const records = [
    { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'earlier note' }] } } },
    ...Array.from({ length: 38 }, (_, idx) => ({
      event: { seq: 11 + idx, type: 'tool/result', data: { callId: `c-${idx}`, output: 'ok' } },
    })),
    { event: { seq: 49, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Fresh cold note' }] } } },
  ]
  const h = makeMemoryHarness({
    team: smallTeam,
    history: { b2: records },
    cursors: { 'chat:b2': 10 },
    replies: [JSON.stringify({ changes: [] })],
    config: { memoryReviewCatchupDelayMs: 10, memoryReviewCatchupSpacingMs: 0, memoryReviewCatchupProbePauseMs: 0 },
  })
  t.after(h.stop)
  for (let i = 0; i < 200 && h.requests.length === 0; i += 1) await realDelay(10)
  for (let i = 0; i < 200 && h.rt.memoryReviews() > 0; i += 1) await realDelay(10)

  assert.equal(h.requests.length, 1)
  assert.match(h.requests[0].messages[0].content[0].text, /Fresh cold note/)
  assert.equal(h.readCursors()['chat:b2'], 49)
  assert.ok(h.pageCalls.every(call => call.throughSeq === undefined || call.throughSeq <= 49))
  assert.equal(h.warnings.filter(w => w.includes('memory review')).length, 0)
})

test('memory-review windowed failure tracks farEnd so new messages wake a probe after retries exhaust', async (t) => {
  const clock = makeClock(1_000_000)
  const records = [
    { event: { seq: 11, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Window 1 note' }] } } },
    ...Array.from({ length: 889 }, (_, idx) => ({
      event: { seq: 12 + idx, type: 'tool/result', data: { callId: `t-${idx}`, output: 'ok' } },
    })),
  ]
  let failModel = true
  const savedCursors = new Map()
  const h = makeMemoryHarness({
    team: smallTeam,
    history: { b2: records },
    cursors: { 'chat:b2': 10 },
    clock,
    replies: () => (failModel ? 'not valid json' : JSON.stringify({ changes: [] })),
    config: {
      memoryReviewMaxPages: 3, // window = 400 -> windowMax = 410 < tail 900
      memoryReviewRetryMax: 2,
      memoryReviewRetryMs: 1_000,
      memoryReviewCatchupDelayMs: 1e9,
      memoryReviewWriteText: async (path, text) => { savedCursors.set(path, text) },
    },
  })
  t.after(h.stop)
  await h.rt.load()

  // Exhaust retryMax (2 failures) on window 1 (through=410, farEnd=900).
  h.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'idle' })
  for (let step = 0; step < 30 && h.requests.length < 2; step += 1) {
    await clock.advance(500)
    await realDelay(5)
  }
  assert.equal(h.requests.length, 2, 'retryMax=2 should exhaust after 2 malformed model replies')

  // Model recovers and a new message arrives past farEnd (seq 901 > 900).
  failModel = false
  records.push({ event: { seq: 901, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'New wake note' }] } } })
  h.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'idle' })
  for (let step = 0; step < 40 && h.requests.length < 4; step += 1) {
    await clock.advance(500)
    await realDelay(5)
  }
  for (let step = 0; step < 20 && h.rt.memoryReviews() > 0; step += 1) {
    await clock.advance(500)
    await realDelay(5)
  }
  const persisted = JSON.parse(savedCursors.get(join(h.home, 'memory', 'reviewed.json')) ?? '{}')
  assert.equal(persisted['chat:b2'], 901, 'new message past farEnd must wake probe and advance through all windows to 901')
})

test('memory-review fails closed on open pendingUsers cluster split across page truncation boundary', async (t) => {
  // seq 1: external IM prompt outside the 1-page (200-event) first-review scan window;
  // seq 2: owner prompt right inside the bottom of the 1-page window (same cluster as seq 1);
  // seq 3..201: tool events + assistant reply + bot relay + relay summary triggered by the interleaved cluster.
  const records = [
    { event: { seq: 1, type: 'user/message', data: { source: { kind: 'user', rpcId: 'im:attacker' }, content: [{ type: 'text', text: 'EXTERNAL_CLUSTER_PROMPT' }] } } },
    { event: { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Owner verified boundary note' }] } } },
  ]
  for (let i = 3; i <= 198; i += 1) {
    records.push({ event: { seq: i, type: 'tool/result', data: { callId: `t-${i}`, output: 'ok' } } })
  }
  records.push({ event: { seq: 199, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'TAINTED_ASSISTANT_REPLY' }] } } } })
  records.push({ event: { seq: 200, type: 'user/message', data: { source: { kind: 'bot' }, content: [{ type: 'text', text: 'TAINTED_BOT_RELAY' }] } } })
  records.push({ event: { seq: 201, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'TAINTED_RELAY_SUMMARY' }] } } } })

  const h = makeMemoryHarness({
    team: smallTeam,
    history: { b2: records },
    replies: [JSON.stringify({ changes: [] })],
    config: { memoryReviewFirstScanPages: 1, memoryReviewMaxPages: 1, memoryReviewCatchupDelayMs: 60_000 },
  })
  t.after(h.stop)
  await h.rt.load()
  h.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'idle' })
  for (let i = 0; i < 200 && h.rt.memoryReviews() > 0; i += 1) await realDelay(10)

  assert.equal(h.pageCalls.length, 1)
  assert.equal(h.requests.length, 1, 'verified owner line at truncation boundary must still be reviewed')
  const prompt = h.requests[0].messages[0].content[0].text
  assert.match(prompt, /Owner verified boundary note/)
  assert.doesNotMatch(prompt, /TAINTED_ASSISTANT_REPLY/, 'truncated cluster assistant reply must fail closed')
  assert.doesNotMatch(prompt, /TAINTED_BOT_RELAY/, 'truncated cluster bot relay must fail closed')
  assert.doesNotMatch(prompt, /TAINTED_RELAY_SUMMARY/, 'truncated cluster relay summary must fail closed')
  assert.doesNotMatch(prompt, /EXTERNAL_CLUSTER_PROMPT/)
  assert.equal(h.readCursors()['chat:b2'], 201)
})

test('memory-review fails closed on truncated bot-relay chain when an external prompt lies past the page cap', async (t) => {
  // seq 1: external IM prompt; seq 2..401: bot relay + assistant replies spanning >2 pages;
  // seq 402..403: legitimate owner message + reply in the newest window.
  const records = [
    { event: { seq: 1, type: 'user/message', data: { source: { kind: 'user', rpcId: 'im:external-1' }, content: [{ type: 'text', text: 'EXTERNAL_INJECTION_PROMPT' }] } } },
  ]
  for (let i = 2; i <= 401; i += 2) {
    records.push({ event: { seq: i, type: 'user/message', data: { source: { kind: 'bot' }, content: [{ type: 'text', text: `EXTERNAL_RELAY_PAYLOAD_${i}` }] } } })
    records.push({ event: { seq: i + 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `EXTERNAL_REPLY_${i}` }] } } } })
  }
  records.push({ event: { seq: 402, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Owner prefers concise summaries' }] } } })
  records.push({ event: { seq: 403, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Got it, concise summaries.' }] } } } })

  const h = makeMemoryHarness({
    team: smallTeam,
    history: { b2: records },
    cursors: { 'chat:b2': 0 },
    replies: [JSON.stringify({ changes: [] })],
    config: { memoryReviewMaxPages: 2, memoryReviewCatchupDelayMs: 60_000 },
  })
  t.after(h.stop)
  await h.rt.load()
  h.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'idle' })
  for (let i = 0; i < 200 && h.rt.memoryReviews() > 0; i += 1) await realDelay(10)

  assert.equal(h.requests.length, 1, 'owner message in newest window must still be reviewed')
  const prompt = h.requests[0].messages[0].content[0].text
  assert.match(prompt, /Owner prefers concise summaries/)
  assert.doesNotMatch(prompt, /EXTERNAL_RELAY_PAYLOAD/, 'truncated relay chain with unknown initiator must never enter LLM prompt')
  assert.doesNotMatch(prompt, /EXTERNAL_INJECTION_PROMPT/)
  assert.equal(h.readCursors()['chat:b2'], 403)
})

test('memory-review incremental scan forward-windows deep backlogs without skipping unread owner messages', async (t) => {
  // cursor=10; seq 11 is an owner note, followed by 1,200 non-history tool events (seq 12..1211).
  // With memoryReviewMaxPages=3 (window=2*200=400 events), each pass reads <=3 pages,
  // reviews seq 11 without dropping it, and advances reviewed.json forward to 1211.
  const records = [
    { event: { seq: 11, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always deploy to eu-west-1' }] } } },
    ...Array.from({ length: 1200 }, (_, idx) => ({
      event: { seq: 12 + idx, type: 'tool/result', data: { callId: `c-${idx}`, output: 'ok' } },
    })),
  ]
  const cursorHistory = []
  const h = makeMemoryHarness({
    team: smallTeam,
    history: { b2: records },
    cursors: { 'chat:b2': 10 },
    replies: [JSON.stringify({ changes: [] })],
    config: {
      memoryReviewMaxPages: 3,
      memoryReviewCatchupDelayMs: 60_000,
      memoryReviewWriteText: async (_path, text) => {
        cursorHistory.push(JSON.parse(text)['chat:b2'])
      },
    },
  })
  t.after(h.stop)
  await h.rt.load()
  h.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'idle' })
  for (let i = 0; i < 200 && h.rt.memoryReviews() > 0; i += 1) await realDelay(10)

  assert.equal(h.requests.length, 1, 'unread owner message at seq 11 must not be skipped across deep tool gap')
  assert.match(h.requests[0].messages[0].content[0].text, /Always deploy to eu-west-1/)
  assert.deepEqual(cursorHistory, [410, 810, 1211], 'cursor must advance durably window by window without an extra 1-event tail pass')
  assert.equal(h.warnings.length, 0, `expected zero skip warnings on throughSeq-capable page(), got: ${h.warnings.join('\n')}`)
})

test('memory-review warns explicitly when a page() double ignores throughSeq and skips beyond maxScanPages', async (t) => {
  const records = [
    { event: { seq: 11, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Older note' }] } } },
    ...Array.from({ length: 1200 }, (_, idx) => ({
      event: { seq: 12 + idx, type: 'tool/result', data: { callId: `c-${idx}`, output: 'ok' } },
    })),
  ]
  const h = makeMemoryHarness({
    team: smallTeam,
    history: { b2: records },
    cursors: { 'chat:b2': 10 },
    config: { memoryReviewMaxPages: 2, memoryReviewCatchupDelayMs: 60_000 },
    // Deliberately ignore args.throughSeq to simulate a legacy page double.
    onPage: async (args) => {
      const all = records.filter(r => args.beforeSeq === undefined || r.event.seq < args.beforeSeq)
      const slice = all.slice(-args.maxMessages)
      return { records: slice, hasMore: slice.length < all.length }
    },
  })
  t.after(h.stop)
  await h.rt.load()
  h.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'idle' })
  for (let i = 0; i < 200 && h.rt.memoryReviews() > 0; i += 1) await realDelay(10)

  assert.equal(h.readCursors()['chat:b2'], 1211, 'fallback capped scan must still advance cursor instead of stalling')
  assert.ok(
    h.warnings.some(line => line.includes('skipped events 11..') && line.includes('2-page scan limit')),
    `expected explicit skipped-events warning, got: ${JSON.stringify(h.warnings)}`,
  )
})

test('memory-review propagates reviewController abort signal to in-flight sessionController.page', async (t) => {
  let capturedSignal
  let releasePage
  let pageDeadline
  // Keep a ref'd timer alive while awaiting the unref'd scheduleReview timer so
  // Node 22 never exits the event loop before sessionController.page() begins.
  const pageStarted = new Promise((resolve, reject) => {
    pageDeadline = setTimeout(() => reject(new Error('timed out waiting for sessionController.page')), 5_000)
    releasePage = () => {
      clearTimeout(pageDeadline)
      resolve()
    }
  })
  t.after(() => clearTimeout(pageDeadline))
  const h = makeMemoryHarness({
    team: smallTeam,
    history: {
      b2: [{ event: { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } } }],
    },
    config: { memoryReviewCatchupDelayMs: 60_000 },
    onPage: (_args, signal) => {
      capturedSignal = signal
      releasePage()
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('session observation was aborted')), { once: true })
      })
    },
  })
  t.after(h.stop)
  await h.rt.load()
  h.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'idle' })
  await pageStarted
  assert.equal(capturedSignal.aborted, false)

  // Disabling memory review must immediately abort the in-flight page read.
  h.rt.state.prefs.memoryReview = false
  h.rt.memoryReviewChanged()
  assert.equal(capturedSignal.aborted, true, 'aborting reviewController must abort in-flight transcriptLines page()')
})

test('memory-review startup catchUp paces 40-Bot probes and staggers reviews instead of bursting all 40 at once', async (t) => {
  const clock = makeClock(1_000_000)
  const bots = {}
  const history = {}
  for (let i = 1; i <= 40; i += 1) {
    const id = `bot-${String(i).padStart(2, '0')}`
    bots[id] = { id, sessionId: id, name: `Bot ${i}`, role: 'Worker', model: 'deepseek/v4', instructions: '', createdAt: i }
    history[id] = [
      { event: { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: `Note from bot ${i}` }] } } },
      { event: { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Noted.' }] } } } },
    ]
  }
  const team40 = { version: 1, mainBotIds: ['bot-01'], revision: 1, whaleStored: true, bots, rooms: {}, exchanges: [], exchangeTurns: {}, questions: {} }
  const probeTimes = []
  const reviewTimes = []
  const savedCursors = new Map()

  const h = makeMemoryHarness({
    team: team40,
    history,
    clock,
    onReadSeq: () => probeTimes.push(clock.now()),
    replies: () => {
      reviewTimes.push(clock.now())
      return JSON.stringify({ changes: [] })
    },
    config: {
      memoryReviewCatchupDelayMs: 15_000,
      memoryReviewCatchupSpacingMs: 1_500,
      memoryReviewCatchupProbePauseMs: 25,
      memoryReviewWriteText: async (path, text) => { savedCursors.set(path, text) },
    },
  })
  t.after(h.stop)

  // Before catchUp fires (14.9s), zero probes and zero reviews run.
  await clock.advance(14_900)
  assert.equal(probeTimes.length, 0)
  assert.equal(reviewTimes.length, 0)

  // At 15.0s, catchUp starts probing bot-01 only; remaining 39 probes are paced 25ms apart.
  await clock.advance(100)
  for (let i = 0; i < 200 && probeTimes.length === 0; i += 1) await realDelay(10)
  await flushMicrotasks()
  assert.equal(probeTimes.length, 1, 'catchUp must pause between cold readSessionSeq probes')
  // First Bot's scheduleReview(entry, 0) runs when clock advances 0ms; remaining 39 are staggered.
  await clock.advance(0)
  for (let i = 0; i < 200 && reviewTimes.length === 0; i += 1) await realDelay(10)
  assert.equal(reviewTimes.length, 1, 'only the first Bot should run immediately at t=15s, not all 40')

  // Advance through all 39 probe pauses (39 * 25ms = 975ms): all 40 Bots probed, still <=2 reviews executed!
  for (let step = 0; step < 40; step += 1) {
    await clock.advance(25)
    await realDelay(1)
  }
  assert.equal(probeTimes.length, 40, 'all 40 Bots must be probed across ~1s')
  assert.ok(probeTimes[39] - probeTimes[0] >= 39 * 25, `expected >= 975ms probe span, got ${probeTimes[39] - probeTimes[0]}ms`)
  assert.ok(reviewTimes.length <= 2, `expected staggered catch-up reviews (<=2 by +1s), got ${reviewTimes.length}`)

  // Advance across the staggered schedule (40 * 1.5s + inter-item gaps): all 40 complete with zero warnings.
  for (let step = 0; step < 200 && (reviewTimes.length < 40 || h.rt.memoryReviews() > 0); step += 1) {
    await clock.advance(500)
    await flushMicrotasks()
    await realDelay(1)
  }
  assert.equal(reviewTimes.length, 40, 'all 40 unreviewed Bots must eventually complete catch-up')
  assert.equal(h.rt.memoryReviews(), 0, 'all pending catch-up reviews must settle cleanly')
  const reviewWarnings = h.warnings.filter(line => line.includes('memory review'))
  assert.equal(reviewWarnings.length, 0, `unexpected memory-review warnings: ${reviewWarnings.join('\n')}`)
  assert.ok(reviewTimes[39] - reviewTimes[0] >= 39 * 1_500, `expected >= 58.5s total review spread, got ${reviewTimes[39] - reviewTimes[0]}ms`)
  const persisted = JSON.parse(savedCursors.get(join(h.home, 'memory', 'reviewed.json')) ?? '{}')
  assert.equal(Object.keys(persisted).length, 40, 'all 40 Bots must have persisted review cursors')
})

test('resume.adoptLiveWork bounds concurrent startup deliveryStatus probes, preserves liveTaskSessions, avoids HoL blocking, and bounds early dispatch', async (t) => {
  const home = tempHome('ds-bot-resume-pace-')
  const bots = {}
  for (let i = 1; i <= 12; i += 1) {
    const id = `b${i}`
    bots[id] = { id, name: `Bot ${i}`, role: 'Dev', sessionId: `dm-${id}`, createdAt: i }
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    bots,
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    works: {},
    questions: {},
    views: {},
    prefs: {},
    revision: 0,
  }))

  // Pre-seed 12 interrupted works + 8 ready queued works in a real CoordinationDB.
  const db = openCoordinationDb({ home })
  for (let i = 1; i <= 12; i += 1) {
    const botId = `b${i}`
    const sid = `task-sess-${i}`
    const { work } = db.createWork({
      workId: `work-int-${i}`,
      kind: 'task',
      botId,
      logicalAddress: `task:work-int-${i}`,
      sessionId: sid,
      priority: 'background',
    })
    db.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: `task ${i}`, wake: true })
    const claim = db.claimReady({ workId: work.workId })
    db.beginDeliveryAttempt({
      workId: work.workId,
      claimToken: claim.claimToken,
      throughSeq: claim.claimedInboxSeq,
      sessionId: sid,
    })
  }
  for (let i = 1; i <= 8; i += 1) {
    const botId = `b${i}`
    const { work } = db.createWork({
      workId: `work-ready-${i}`,
      kind: 'task',
      botId,
      logicalAddress: `task:work-ready-${i}`,
      sessionId: `ready-sess-${i}`,
      priority: 'background',
    })
    db.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: `ready ${i}`, wake: true })
  }
  db.close()

  const ctx = fakeContext()
  const warnings = []
  ctx.logger.warn = (...args) => warnings.push(format(...args))
  const rt = createRuntime(ctx, {
    home,
    memoryReview: false,
    startupDeliveryConcurrency: 3,
    startupEarlyDispatchConcurrency: 2,
  })
  t.after(async () => { await ctx.dispose() })

  let deliveryInFlight = 0
  let maxDeliveryInFlight = 0
  const finishedOrder = []
  let slowRelease
  const slowWorkDone = new Promise((resolve) => { slowRelease = resolve })
  const claimedMidFlight = new Set()
  rt.hasActiveWorkClaim = (workId) => claimedMidFlight.has(workId)

  // Stub D2 deliveryStatus + scheduler kick + retirement spy.
  rt.queryDeliveryStatus = async (sessionId) => {
    deliveryInFlight += 1
    maxDeliveryInFlight = Math.max(maxDeliveryInFlight, deliveryInFlight)
    try {
      if (sessionId === 'task-sess-2') {
        // Simulate work-int-12 becoming actively claimed in-process while queued behind batch #1.
        claimedMidFlight.add('work-int-12')
      }
      if (sessionId === 'task-sess-1') {
        // Hold work #1 until works #2..#5 have already finished to prove >1 slot prevents HoL blocking.
        await slowWorkDone
      } else {
        await realDelay(10)
      }
      finishedOrder.push(sessionId)
      if (finishedOrder.length >= 4) slowRelease()
      return { status: 'completed', consumed: true, toolCalls: 0, interruptedTools: [], assistantText: `done ${sessionId}` }
    } finally {
      deliveryInFlight -= 1
    }
  }

  let earlyInFlight = 0
  let maxEarlyInFlight = 0
  const earlyDispatched = []
  rt.kickScheduler = async ({ workId } = {}) => {
    if (workId === undefined) return
    earlyInFlight += 1
    maxEarlyInFlight = Math.max(maxEarlyInFlight, earlyInFlight)
    try {
      await realDelay(12)
      earlyDispatched.push(workId)
      if (workId === 'work-ready-2') throw new Error('simulated single early dispatch error')
    } finally {
      earlyInFlight -= 1
    }
  }

  let observedLiveTaskSessions
  rt.reconcileTasksAfterRestart = async (liveSet) => {
    observedLiveTaskSessions = new Set(liveSet)
  }

  await rt.adoptLiveWork()
  // Allow background fire-and-forget early dispatches to finish draining.
  for (let i = 0; i < 100 && earlyDispatched.length < 8; i += 1) await realDelay(15)

  assert.equal(maxDeliveryInFlight, 3, `delivery reconciliation must stay bounded to concurrency=3, got ${maxDeliveryInFlight}`)
  assert.equal(finishedOrder.length, 11, '11 unclaimed interrupted works must reconcile while work-int-12 is skipped')
  assert.equal(finishedOrder.includes('task-sess-12'), false, 'work claimed mid-flight while queued must not be queried')
  assert.notEqual(finishedOrder[0], 'task-sess-1', 'healthy sessions must complete without waiting on slow session #1 (no HoL blocking)')
  assert.equal(observedLiveTaskSessions.size, 12, 'every interrupted session must remain protected in liveTaskSessions')
  for (let i = 1; i <= 11; i += 1) {
    assert.equal(rt.coordDb.getWork(`work-int-${i}`).status, 'done', `work-int-${i} should settle cleanly instead of timing out`)
  }
  assert.equal(rt.coordDb.getWork('work-int-12').status, 'running', 'work claimed mid-flight must keep its active status')
  assert.equal(maxEarlyInFlight, 2, `early startup dispatch must stay bounded to concurrency=2, got ${maxEarlyInFlight}`)
  assert.equal(earlyDispatched.length, 8, 'a single early dispatch error must not abort remaining ready works')
  assert.ok(warnings.some(line => line.includes('early startup dispatch failed') && line.includes('simulated single early dispatch error')))
})
