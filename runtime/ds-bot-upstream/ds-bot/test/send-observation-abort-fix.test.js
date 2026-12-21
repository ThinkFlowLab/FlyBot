import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { install as installBotTasks } from '../src/host/bot-tasks.js'
import { install as installChannel } from '../src/host/channel.js'
import { install as installDshAdapter } from '../src/host/dsh-adapter.js'
import { SESSION_OBSERVATION_ABORT_MESSAGE, errorCode, isSessionObservationAbort } from '../src/host/errors.js'
import { hostText, installLocale } from '../src/client/i18n.js'
import '../src/client/locales/all.js'
import { fakeContext } from './fake-ctx.js'

function makeBotTasksHarness({ home = '/tmp', bots = {}, rooms = {}, readSessionEvidence, agents, sessions } = {}) {
  const ctx = fakeContext({
    services: {
      ...(agents ? { agents } : {}),
      ...(sessions ? { sessions } : {}),
    },
  })
  const chatOwners = new Map()
  const roomOwners = new Map()
  const pastOwners = new Map()
  for (const bot of Object.values(bots)) {
    chatOwners.set(bot.sessionId ?? bot.id, bot.id)
    for (const seg of bot.segments ?? []) {
      if (seg?.sessionId) pastOwners.set(seg.sessionId, { botId: bot.id })
    }
  }
  for (const room of Object.values(rooms)) {
    roomOwners.set(room.sessionId ?? room.id, room.id)
    for (const part of room.parts ?? []) {
      const sid = typeof part === 'string' ? part : part?.sessionId
      if (sid) pastOwners.set(sid, { roomId: room.id })
    }
    if (room.segments && !Array.isArray(room.segments)) {
      for (const [botId, list] of Object.entries(room.segments)) {
        for (const seg of list ?? []) {
          if (seg?.sessionId) pastOwners.set(seg.sessionId, { botId, roomId: room.id })
        }
      }
    }
  }
  const rt = {
    ctx,
    home,
    state: { bots, rooms },
    chatOwners,
    roomOwners,
    groupOwners: new Map(),
    taskOwners: new Map(),
    pastOwners,
    botOf: id => bots[id],
    roomOf: id => rooms[id],
    chatOf: id => bots[id]?.sessionId ?? id,
    sessionOfRoom: room => room?.sessionId ?? room?.id,
    readSessionEvidence,
    warn: () => {},
  }
  installBotTasks(rt)
  return { ctx, rt }
}

test('findAdmittedForSend does not scan member private room.segments[botId] while still scanning room.parts', async () => {
  const scanned = []
  const room = {
    id: 'room-1',
    sessionId: 'room-1-cur',
    parts: [{ sessionId: 'room-1-part-1' }],
    segments: {
      botA: [{ sessionId: 'member-botA-seg-1' }, { sessionId: 'member-botA-seg-2' }],
      botB: [{ sessionId: 'member-botB-seg-1' }],
    },
  }
  const { ctx, rt } = makeBotTasksHarness({
    rooms: { 'room-1': room },
    readSessionEvidence: async (sid) => {
      scanned.push(sid)
      if (sid.startsWith('member-')) {
        throw new Error(`unexpected scan of private member segment ${sid}`)
      }
      return { status: 'ok', events: [], persisted: true, source: 'persisted' }
    },
  })

  const res = await rt.findAdmittedForSend({
    ref: 'room-1',
    sessionId: 'room-1-cur',
    requestId: 'req-retry-1',
    callerSupplied: true,
    freshAttempt: false,
  })
  assert.deepEqual(res, { admitted: false })
  assert.deepEqual(scanned, ['room-1-cur', 'room-1-part-1'])

  // Opt-in `includeMemberSegments: true` (used by IM stale card-action receipt lookup)
  // still finds receipts stored on a group member's active or rotated cold segment.
  const memberScanned = []
  const roomWithCardReceipt = {
    id: 'room-1',
    sessionId: 'room-1-cur',
    parts: [{ sessionId: 'room-1-part-1' }],
    sessions: { botA: 'member-botA-cur' },
    segments: {
      botA: [{ sessionId: 'member-botA-seg-1' }],
    },
  }
  const h2 = makeBotTasksHarness({
    rooms: { 'room-1': roomWithCardReceipt },
    readSessionEvidence: async (sid) => {
      memberScanned.push(sid)
      if (sid === 'member-botA-seg-1') {
        return {
          status: 'ok',
          persisted: true,
          source: 'persisted',
          events: [{ seq: 0, type: 'user/message', data: { source: { kind: 'user', rpcId: 'im:tg:card-1' } } }],
        }
      }
      return { status: 'ok', events: [], persisted: true, source: 'persisted' }
    },
  })
  const cardHit = await h2.rt.findAdmittedForSend({
    ref: 'room-1',
    refs: ['room-1'],
    requestId: 'im:tg:card-1',
    callerSupplied: true,
    targetOnly: true,
    includeMemberSegments: true,
  })
  assert.equal(cardHit.admitted, true)
  assert.equal(cardHit.durable, true)
  assert.equal(cardHit.sessionId, 'member-botA-seg-1')
  assert.ok(memberScanned.includes('member-botA-cur'))
  assert.ok(memberScanned.includes('member-botA-seg-1'))
  await h2.ctx.dispose()
  await ctx.dispose()
})

test('findAdmittedForSend skips cold disk scan on freshAttempt while preserving live dedupe and full retry/IM/API dedupe', async () => {
  const scanned = []
  const bot = {
    id: 'bot-1',
    sessionId: 'bot-1-cur',
    segments: [{ sessionId: 'bot-1-old-1' }, { sessionId: 'bot-1-old-2' }],
  }
  const abortErr = Object.assign(new Error('session observation was aborted'), { code: 'SESSION_QUERY_ABORTED' })
  const { ctx, rt } = makeBotTasksHarness({
    bots: { 'bot-1': bot },
    readSessionEvidence: async (sid) => {
      scanned.push(sid)
      if (sid === 'bot-1-old-2') return { status: 'error', error: abortErr }
      if (sid === 'bot-1-old-1') {
        return {
          status: 'ok',
          persisted: true,
          source: 'persisted',
          events: [{ seq: 0, type: 'user/message', data: { source: { kind: 'user', rpcId: 'req-on-disk' } } }],
        }
      }
      return { status: 'ok', events: [], persisted: true, source: 'persisted' }
    },
  })

  // 1. Brand-new first-attempt composer send does NOT scan cold historical segments on disk,
  //    so a slow/aborted historical segment cannot block or fail a fresh send.
  const freshRes = await rt.findAdmittedForSend({
    ref: 'bot-1',
    sessionId: 'bot-1-cur',
    requestId: 'req-brand-new',
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.deepEqual(freshRes, { admitted: false })
  assert.deepEqual(scanned, [])

  // 2. Live/in-memory duplicates are STILL caught even when freshAttempt is true.
  rt.noteAdmittedRpc?.('bot-1-cur', 'req-in-memory', { durable: true, userMessage: true })
  const dupRes = await rt.findAdmittedForSend({
    ref: 'bot-1',
    sessionId: 'bot-1-cur',
    requestId: 'req-in-memory',
    callerSupplied: true,
    freshAttempt: true,
  })
  assert.equal(dupRes.admitted, true)
  assert.deepEqual(scanned, [])

  // 3. A retry (`freshAttempt: false`) still runs cold dedupe and throws on transient scoped read error.
  await assert.rejects(
    () => rt.findAdmittedForSend({
      ref: 'bot-1',
      sessionId: 'bot-1-cur',
      requestId: 'req-missing',
      callerSupplied: true,
      freshAttempt: false,
    }),
    err => err === abortErr,
  )
  assert.ok(scanned.includes('bot-1-cur'))
  assert.ok(scanned.includes('bot-1-old-2'))

  // 4. IM and API requestIds NEVER skip cold dedupe even if `freshAttempt: true` is passed.
  scanned.length = 0
  await assert.rejects(
    () => rt.findAdmittedForSend({
      ref: 'bot-1',
      sessionId: 'bot-1-cur',
      requestId: 'im:telegram:123',
      callerSupplied: true,
      freshAttempt: true,
      targetOnly: true,
    }),
    err => err === abortErr,
  )
  assert.ok(scanned.length > 0)
  await ctx.dispose()
})

test('dsh-adapter readSessionEvidence coalesces concurrent cold observeSession calls and keeps flight alive while any waiter remains', async () => {
  let observeCalls = 0
  let disposedCount = 0
  let observedSignals = []
  let releaseObservation
  const gate = new Promise((resolve) => { releaseObservation = resolve })

  const ctx = fakeContext({
    services: {
      sessionQuery: {
        observeSession: async (sessionId, options) => {
          observeCalls += 1
          observedSignals.push(options.signal)
          await gate
          if (options.signal?.aborted) {
            throw Object.assign(new Error('session observation was aborted'), { code: 'SESSION_QUERY_ABORTED' })
          }
          return {
            source: 'prepared',
            header: { id: sessionId },
            events: [{ seq: 0, type: 'user/message', data: { content: 'hello' } }],
            [Symbol.dispose]() { disposedCount += 1 },
          }
        },
      },
    },
  })

  const rt = { ctx, config: {}, state: { bots: {}, rooms: {} }, warn: () => {} }
  installDshAdapter(rt)

  // Start two concurrent cold reads for the same session with independent AbortControllers.
  const c1 = new AbortController()
  const c2 = new AbortController()
  const p1 = rt.readSessionEvidence('cold-shared-1', c1.signal, { preferPersisted: true })
  const p2 = rt.readSessionEvidence('cold-shared-1', c2.signal, { preferPersisted: true })

  assert.equal(observeCalls, 1, 'concurrent cold reads must coalesce into a single observeSession call')

  // Waiter 1 times out / aborts; the shared underlying observation must stay alive for Waiter 2.
  c1.abort(new Error('short timeout'))
  const r1 = await p1
  assert.equal(r1.status, 'error')
  assert.equal(r1.error?.code, 'SESSION_QUERY_ABORTED')
  assert.equal(observedSignals[0].aborted, false, 'shared flight must not abort while Waiter 2 is still waiting')

  releaseObservation()
  const r2 = await p2
  assert.equal(r2.status, 'ok')
  assert.equal(r2.persisted, true)
  assert.equal(r2.events.length, 1)
  assert.equal(disposedCount, 1)

  // When the ONLY waiter aborts, the underlying flight aborts immediately.
  let releaseSecond
  const gate2 = new Promise((resolve) => { releaseSecond = resolve })
  ctx.get('sessionQuery').observeSession = async (sessionId, options) => {
    observeCalls += 1
    observedSignals.push(options.signal)
    await gate2
    if (options.signal?.aborted) {
      throw Object.assign(new Error('session observation was aborted'), { code: 'SESSION_QUERY_ABORTED' })
    }
    return { source: 'prepared', header: { id: sessionId }, events: [], [Symbol.dispose]() {} }
  }
  const c3 = new AbortController()
  const p3 = rt.readSessionEvidence('cold-shared-2', c3.signal, { preferPersisted: true })
  assert.equal(observeCalls, 2)
  c3.abort(new Error('sole waiter aborted'))
  const r3 = await p3
  assert.equal(r3.status, 'error')
  assert.equal(r3.error?.code, 'SESSION_QUERY_ABORTED')
  assert.equal(observedSignals[1].aborted, true, 'underlying flight must abort immediately once all waiters abort')
  releaseSecond()
  await ctx.dispose()
})

test('errors.js and i18n.js map SESSION_QUERY_ABORTED cleanly to bot/unavailable and localized user copy', async () => {
  const direct = Object.assign(new Error('session observation was aborted'), { code: 'SESSION_QUERY_ABORTED' })
  const wrapped = Object.assign(new Error('failed'), { cause: direct })
  const bare = new Error('session observation was aborted')

  assert.equal(isSessionObservationAbort(direct), true)
  assert.equal(isSessionObservationAbort(wrapped), true)
  assert.equal(isSessionObservationAbort(bare), true)
  assert.equal(errorCode(direct), 'bot/unavailable')
  assert.equal(errorCode(wrapped), 'bot/unavailable')
  assert.equal(errorCode(bare), 'bot/unavailable')

  let active = 'en'
  const listeners = new Set()
  const registered = new Map()
  const fakeLocale = {
    getLocale: () => ({ active, locales: [] }),
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    addLanguage: () => {},
    register: (ns, lang, dict) => {
      const key = `${String(lang).toLowerCase()}:${ns}`
      registered.set(key, { ...(registered.get(key) ?? {}), ...dict })
    },
    bind: (ns) => (key) => {
      const dict = registered.get(`${active.toLowerCase()}:${ns}`)
      return dict && Object.hasOwn(dict, key) ? dict[key] : key
    },
  }
  const uninstall = installLocale(fakeLocale)
  try {
    assert.equal(hostText('session observation was aborted'), SESSION_OBSERVATION_ABORT_MESSAGE)
    assert.equal(hostText(SESSION_OBSERVATION_ABORT_MESSAGE), SESSION_OBSERVATION_ABORT_MESSAGE)

    active = 'zh'
    assert.equal(hostText('session observation was aborted'), '读取会话历史超时，请重试。')
    assert.equal(hostText(SESSION_OBSERVATION_ABORT_MESSAGE), '读取会话历史超时，请重试。')

    for (const lang of ['ja', 'ko', 'es', 'fr', 'de']) {
      active = lang
      const translated = hostText('session observation was aborted')
      assert.notEqual(translated, 'session observation was aborted', `${lang} must translate raw observation abort`)
      assert.notEqual(translated, SESSION_OBSERVATION_ABORT_MESSAGE, `${lang} must localize timeout message`)
    }
  } finally {
    uninstall()
  }
})

test('channel.js threads freshAttempt on send and maps SESSION_QUERY_ABORTED to bot/unavailable with friendly copy', async () => {
  const ctx = fakeContext()
  const failures = []
  const calls = []
  let nextSendError = null
  const rt = {
    ctx,
    config: {},
    state: { bots: { b1: { id: 'b1', sessionId: 'b1-s1' } }, rooms: {} },
    chatOwners: new Map([['b1-s1', 'b1']]),
    roomOwners: new Map(),
    pastOwners: new Map(),
    live: new Map(),
    readOnly: () => undefined,
    botOf: id => (id === 'b1' ? rt.state.bots.b1 : undefined),
    roomOf: () => undefined,
    chatOf: () => 'b1-s1',
    load: async () => {},
    refresh: async () => {},
    snapshot: () => ({}),
    phoneServe: () => {},
    noteFailure: entry => failures.push(entry),
    ensureCapabilities: async () => {},
    findAdmittedForSend: async (args) => {
      calls.push(args)
      if (nextSendError) throw nextSendError
      return { admitted: false }
    },
    confirmSessionFlushed: async () => true,
    warn: () => {},
  }
  ctx.sessionController = {
    prompt: async () => ({ accepted: true }),
  }
  installChannel(rt)

  // 1. Fresh send threads freshAttempt: true
  const okRes = await rt.channelCall('send', { sessionId: 'b1', text: '重启了', requestId: 'req-fresh-1', fresh: true })
  assert.equal(okRes.ok, true, JSON.stringify(okRes))
  assert.equal(calls.at(-1).freshAttempt, true)

  // 2. Non-fresh retry keeps freshAttempt: false
  const retryRes = await rt.channelCall('send', { sessionId: 'b1', text: '重启了', requestId: 'req-retry-2' })
  assert.equal(retryRes.ok, true)
  assert.equal(calls.at(-1).freshAttempt, false)

  // 3. SESSION_QUERY_ABORTED maps cleanly to bot/unavailable + friendly message + warn diagnostic
  nextSendError = Object.assign(new Error('session observation was aborted'), { code: 'SESSION_QUERY_ABORTED' })
  const failRes = await rt.channelCall('send', { sessionId: 'b1', text: '重启了', requestId: 'req-fail-3' })
  assert.equal(failRes.ok, false)
  assert.equal(failRes.error.code, 'bot/unavailable')
  assert.equal(failRes.error.message, SESSION_OBSERVATION_ABORT_MESSAGE)
  assert.ok(failures.some(f => f.code === 'SESSION_QUERY_ABORTED' && f.level === 'warn'))

  await ctx.dispose()
})

test('replayed raw fresh:true send after segment rotation and host restart still deduplicates against historical segment without calling prompt', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-fresh-restart-'))
  try {
    const persistedBySession = new Map()
    const promptCalls = []

    const createHost = ({ currentSessionId, segments }) => {
      const bot = { id: 'b1', sessionId: currentSessionId, segments }
      const ctx = fakeContext()
      const chatOwners = new Map([[currentSessionId, 'b1']])
      const pastOwners = new Map()
      for (const seg of segments) {
        if (seg?.sessionId) pastOwners.set(seg.sessionId, { botId: 'b1' })
      }
      const rt = {
        ctx,
        home,
        config: {},
        state: { bots: { b1: bot }, rooms: {} },
        chatOwners,
        roomOwners: new Map(),
        groupOwners: new Map(),
        taskOwners: new Map(),
        pastOwners,
        live: new Map(),
        readOnly: () => undefined,
        botOf: id => (id === 'b1' ? bot : undefined),
        roomOf: () => undefined,
        chatOf: () => bot.sessionId,
        load: async () => {},
        refresh: async () => {},
        snapshot: () => ({}),
        phoneServe: () => {},
        noteFailure: () => {},
        ensureCapabilities: async () => {},
        confirmSessionFlushed: async () => true,
        readSessionEvidence: async (sid) => ({
          status: 'ok',
          persisted: true,
          source: 'persisted',
          events: persistedBySession.get(sid) ?? [],
        }),
        warn: () => {},
      }
      installBotTasks(rt)
      ctx.sessionController = {
        prompt: async ({ sessionId, requestId }) => {
          promptCalls.push({ sessionId, requestId })
          const list = persistedBySession.get(sessionId) ?? []
          list.push({ seq: list.length, type: 'user/message', data: { source: { kind: 'user', rpcId: requestId } } })
          persistedBySession.set(sessionId, list)
          return { accepted: true }
        },
      }
      installChannel(rt)
      return { ctx, rt }
    }

    // 1. Host 1 receives a fresh:true send on segment A; prompt runs and persists user/message.
    const host1 = createHost({ currentSessionId: 'seg-a', segments: [] })
    const res1 = await host1.rt.channelCall('send', {
      sessionId: 'b1',
      text: 'do once',
      requestId: 'req-once-1',
      fresh: true,
    })
    assert.equal(res1.ok, true, JSON.stringify(res1))
    assert.deepEqual(promptCalls, [{ sessionId: 'seg-a', requestId: 'req-once-1' }])
    await host1.ctx.dispose()

    // 2. Bot rotates A -> B (even beyond the recent-6 segment window), host restarts with empty memory.
    const filler = Array.from({ length: 7 }, (_, i) => ({ sessionId: `seg-filler-${i}` }))
    const host2 = createHost({ currentSessionId: 'seg-b', segments: [{ sessionId: 'seg-a' }, ...filler] })
    const scannedOnReplay = []
    const origRead = host2.rt.readSessionEvidence
    host2.rt.readSessionEvidence = async (sid, ...rest) => {
      scannedOnReplay.push(sid)
      return origRead(sid, ...rest)
    }

    // 3. Replaying raw fresh:true with the same requestId MUST scan seg-a and skip prompt().
    const res2 = await host2.rt.channelCall('send', {
      sessionId: 'b1',
      text: 'do once',
      requestId: 'req-once-1',
      fresh: true,
    })
    assert.equal(res2.ok, true, JSON.stringify(res2))
    assert.ok(scannedOnReplay.includes('seg-a'), `expected cold scan of seg-a, saw: ${scannedOnReplay.join(', ')}`)
    assert.equal(promptCalls.length, 1, 'replayed raw fresh:true request must never call prompt a second time')

    // 4. A brand-new UUID on host2 still performs 0 cold reads of historical segments
    //    (seg-b may be inspected only by confirmSendForHttp because it is not mocked as a live agent).
    scannedOnReplay.length = 0
    const res3 = await host2.rt.channelCall('send', {
      sessionId: 'b1',
      text: 'brand new',
      requestId: 'req-new-2',
      fresh: true,
    })
    assert.equal(res3.ok, true, JSON.stringify(res3))
    assert.deepEqual(
      scannedOnReplay.filter(sid => sid !== 'seg-b'),
      [],
      `brand-new fresh:true send must not read historical segments, saw: ${scannedOnReplay.join(', ')}`,
    )
    assert.equal(promptCalls.length, 2)
    await host2.ctx.dispose()

    // 5. Corrupt send-admissions index fails closed: fresh:true runs cold dedupe instead of bypassing.
    writeFileSync(join(home, 'send-admissions.jsonl'), '{not-valid-json\n', 'utf8')
    const host3 = createHost({ currentSessionId: 'seg-b', segments: [{ sessionId: 'seg-a' }] })
    const scannedOnCorrupt = []
    const origRead3 = host3.rt.readSessionEvidence
    host3.rt.readSessionEvidence = async (sid, ...rest) => {
      scannedOnCorrupt.push(sid)
      return origRead3(sid, ...rest)
    }
    const res4 = await host3.rt.channelCall('send', {
      sessionId: 'b1',
      text: 'do once',
      requestId: 'req-once-1',
      fresh: true,
    })
    assert.equal(res4.ok, true, JSON.stringify(res4))
    assert.ok(scannedOnCorrupt.includes('seg-a'), 'corrupt index must fail closed and scan historical segment seg-a')
    assert.equal(promptCalls.length, 2, 'corrupt index must never allow duplicate prompt')
    await host3.ctx.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('reissued prompt alias (R -> P) persists durably before prompt so post-restart fresh:true retry finds P without duplicating', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-reissue-restart-'))
  try {
    const persistedBySession = new Map()
    const promptCalls = []

    const createHost = ({ currentSessionId, segments, burnedIds = new Set(), failConfirmOnce = false }) => {
      const bot = { id: 'b1', sessionId: currentSessionId, segments }
      const ctx = fakeContext()
      const chatOwners = new Map([[currentSessionId, 'b1']])
      const pastOwners = new Map()
      for (const seg of segments) {
        if (seg?.sessionId) pastOwners.set(seg.sessionId, { botId: 'b1' })
      }
      const rt = {
        ctx,
        home,
        config: {},
        state: { bots: { b1: bot }, rooms: {} },
        chatOwners,
        roomOwners: new Map(),
        groupOwners: new Map(),
        taskOwners: new Map(),
        pastOwners,
        live: new Map(),
        readOnly: () => undefined,
        botOf: id => (id === 'b1' ? bot : undefined),
        roomOf: () => undefined,
        chatOf: () => bot.sessionId,
        load: async () => {},
        refresh: async () => {},
        snapshot: () => ({}),
        phoneServe: () => {},
        noteFailure: () => {},
        ensureCapabilities: async () => {},
        confirmSessionFlushed: async () => !failConfirmOnce,
        readSessionEvidence: async (sid) => ({
          status: 'ok',
          persisted: true,
          source: 'persisted',
          events: persistedBySession.get(sid) ?? [],
        }),
        warn: () => {},
      }
      installBotTasks(rt)
      if (burnedIds.size > 0) {
        const origInspect = rt.inspectBurnedPrompt
        rt.inspectBurnedPrompt = async (sid, reqId, opts) => {
          if (burnedIds.has(reqId)) return { burned: true }
          return origInspect(sid, reqId, opts)
        }
      }
      ctx.sessionController = {
        prompt: async ({ sessionId, requestId }) => {
          promptCalls.push({ sessionId, requestId })
          const list = persistedBySession.get(sessionId) ?? []
          list.push({ seq: list.length, type: 'user/message', data: { source: { kind: 'user', rpcId: requestId } } })
          persistedBySession.set(sessionId, list)
          return { accepted: true }
        },
      }
      installChannel(rt)
      return { ctx, rt }
    }

    // 1. Host 1 sees caller requestId R is burned, mints P, persists R -> P before prompt(P),
    //    and accepts P on seg-a. Simulate crash before client gets durable ack.
    const host1 = createHost({ currentSessionId: 'seg-a', segments: [], burnedIds: new Set(['req-burned-1']) })
    const res1 = await host1.rt.channelCall('send', {
      sessionId: 'b1',
      text: 'retry burned send',
      requestId: 'req-burned-1',
      fresh: true,
    })
    assert.equal(res1.ok, true, JSON.stringify(res1))
    assert.equal(promptCalls.length, 1)
    const reissuedId = promptCalls[0].requestId
    assert.notEqual(reissuedId, 'req-burned-1', 'burned prompt must mint a distinct internal requestId P')
    await host1.ctx.dispose()

    // 2. Rotate seg-a -> seg-b (past recent-6 window) and restart host with empty memory.
    const filler = Array.from({ length: 7 }, (_, i) => ({ sessionId: `seg-filler-${i}` }))
    const host2 = createHost({ currentSessionId: 'seg-b', segments: [{ sessionId: 'seg-a' }, ...filler] })

    // Verify reverse lookup hydrates across restart too.
    assert.deepEqual(host2.rt.collectReissuedSourceIds('seg-a', reissuedId), [reissuedId, 'req-burned-1'])

    // 3. Client retries R with fresh:true -> must resolve R -> P, find P on seg-a, and NOT call prompt again.
    const res2 = await host2.rt.channelCall('send', {
      sessionId: 'b1',
      text: 'retry burned send',
      requestId: 'req-burned-1',
      fresh: true,
    })
    assert.equal(res2.ok, true, JSON.stringify(res2))
    assert.equal(promptCalls.length, 1, 'post-restart retry of reissued R must find P and never duplicate prompt')
    await host2.ctx.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('findAdmittedForSend fails closed to cold scan for non-Bot/non-Room sessions even when freshAttempt is true', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-orphan-fresh-'))
  try {
    const scanned = []
    const { ctx, rt } = makeBotTasksHarness({
      home,
      bots: {},
      rooms: {},
      readSessionEvidence: async (sid) => {
        scanned.push(sid)
        if (sid === 'orphan-session-1') {
          return {
            status: 'ok',
            persisted: true,
            source: 'persisted',
            events: [{ seq: 0, type: 'user/message', data: { source: { kind: 'user', rpcId: 'req-orphan-1' } } }],
          }
        }
        return { status: 'ok', events: [], persisted: true, source: 'persisted' }
      },
    })

    const hit = await rt.findAdmittedForSend({
      ref: 'orphan-session-1',
      sessionId: 'orphan-session-1',
      requestId: 'req-orphan-1',
      callerSupplied: true,
      freshAttempt: true,
    })
    assert.deepEqual(scanned, ['orphan-session-1'], 'non-Bot/non-Room session must not skip cold scan')
    assert.equal(hit.admitted, true)
    assert.equal(hit.sessionId, 'orphan-session-1')
    assert.equal(hit.durable, true)
    assert.equal(hit.userMessage, true)
    await ctx.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('fresh:true DM send on cold session performs 0 readSessionEvidence calls in both findAdmittedForSend and inspectBurnedPrompt, while recorded burned retry still checks cold state and reissues', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-cold-dm-fresh-'))
  try {
    const persistedBySession = new Map()
    const coldReads = []
    let coldReadsBeforePrompt = []
    const promptCalls = []

    const createHost = ({ currentSessionId, failPrompt = false }) => {
      const bot = { id: 'b1', sessionId: currentSessionId, segments: [] }
      const ctx = fakeContext()
      const rt = {
        ctx,
        home,
        config: {},
        state: { bots: { b1: bot }, rooms: {} },
        chatOwners: new Map([[currentSessionId, 'b1']]),
        roomOwners: new Map(),
        groupOwners: new Map(),
        taskOwners: new Map(),
        pastOwners: new Map(),
        live: new Map(),
        readOnly: () => undefined,
        botOf: id => (id === 'b1' ? bot : undefined),
        roomOf: () => undefined,
        chatOf: () => bot.sessionId,
        load: async () => {},
        refresh: async () => {},
        snapshot: () => ({}),
        phoneServe: () => {},
        noteFailure: () => {},
        ensureCapabilities: async () => {},
        confirmSessionFlushed: async () => true,
        readSessionEvidence: async (sid) => {
          coldReads.push(sid)
          return {
            status: 'ok',
            persisted: true,
            source: 'persisted',
            events: persistedBySession.get(sid) ?? [],
          }
        },
        warn: () => {},
      }
      installBotTasks(rt)
      ctx.sessionController = {
        prompt: async ({ sessionId, requestId }) => {
          coldReadsBeforePrompt = [...coldReads]
          promptCalls.push({ sessionId, requestId })
          if (failPrompt) {
            throw Object.assign(new Error('pre-step failure'), { code: 'bot/unavailable' })
          }
          const list = persistedBySession.get(sessionId) ?? []
          list.push({ seq: list.length, type: 'user/message', data: { source: { kind: 'user', rpcId: requestId } } })
          persistedBySession.set(sessionId, list)
          return { accepted: true }
        },
      }
      installChannel(rt)
      return { ctx, rt }
    }

    // 1. Brand-new fresh:true DM send on a cold session must perform 0 cold reads before prompt()
    //    (neither in findAdmittedForSend nor in inspectBurnedPrompt).
    const host1 = createHost({ currentSessionId: 'seg-cold-1' })
    coldReads.length = 0
    coldReadsBeforePrompt = []
    const res1 = await host1.rt.channelCall('send', {
      sessionId: 'b1',
      text: 'cold dm hello',
      requestId: 'req-cold-fresh-1',
      fresh: true,
    })
    assert.equal(res1.ok, true, JSON.stringify(res1))
    assert.deepEqual(coldReadsBeforePrompt, [], `fresh:true DM send must not call readSessionEvidence before prompt(), saw: ${coldReadsBeforePrompt.join(', ')}`)

    // Direct inspectBurnedPrompt check for a genuinely unseen fresh requestId also skips cold read.
    coldReads.length = 0
    const unseenBurned = await host1.rt.inspectBurnedPrompt('seg-cold-1', 'req-never-seen-2', {
      checkCold: true,
      freshAttempt: true,
      ref: 'b1',
    })
    assert.deepEqual(unseenBurned, { burned: false })
    assert.deepEqual(coldReads, [], 'inspectBurnedPrompt must skip cold read for unseen fresh requestId')

    // 2. Record a burned requestId in send-admissions.jsonl and persist its burned inbox event on disk.
    const burnedReqId = 'req-cold-burned-3'
    host1.rt.recordSendAttempt({ ref: 'b1', sessionId: 'seg-cold-1', requestId: burnedReqId })
    persistedBySession.set('seg-cold-1', [
      { seq: 0, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'm1', source: { kind: 'user', rpcId: burnedReqId } }] } },
      { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } },
    ])
    await host1.ctx.dispose()

    // 3. After restart, retrying that recorded burned requestId (even with fresh:true)
    //    MUST still read cold burn state and reissue a distinct internal promptRequestId.
    const host2 = createHost({ currentSessionId: 'seg-cold-1' })
    coldReads.length = 0
    coldReadsBeforePrompt = []
    promptCalls.length = 0
    const res2 = await host2.rt.channelCall('send', {
      sessionId: 'b1',
      text: 'retry burned cold dm',
      requestId: burnedReqId,
      fresh: true,
    })
    assert.equal(res2.ok, true, JSON.stringify(res2))
    assert.ok(coldReadsBeforePrompt.includes('seg-cold-1'), 'recorded burned retry must still check cold burn state before prompt()')
    assert.equal(promptCalls.length, 1)
    assert.notEqual(promptCalls[0].requestId, burnedReqId, 'recorded burned retry must reissue a new internal promptRequestId')
    await host2.ctx.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
