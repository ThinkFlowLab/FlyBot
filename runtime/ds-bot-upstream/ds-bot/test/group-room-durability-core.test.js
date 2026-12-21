import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmodSync, cpSync, lstatSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  clearFailedSends,
  finishInFlightSend,
  isSendConfirmed,
  pendingFailedByChat,
  reconcileFailedSends,
  trackInFlightSend,
} from '../src/client/team-core/drafts.js'
import { DELIVERY_PHASE } from '../src/client/rpc-error.js'
import {
  blockSessionDiskWrites,
  createRealDshWebHost,
  installLedgerAppendHook,
  interceptRoomLedgerWrite,
  ioTimeoutSignal,
  openSseReader,
  readAllHistoryEvents,
  reconstructedDiskInbox,
  replayDiskInboxMessages,
  settle,
  setupActiveGroupForR6,
  tempDirs,
  textOf,
  withTimeout,
} from './web-dm-send-durability-helpers.js'

const isContextOnlyUserMessage = m => (
  m?.source?.form === 'snapshot'
  || m?.source?.kind === 'runtime-context'
  || m?.source?.kind === 'time-context'
  || m?.source?.kind === 'ds-bot-time-context'
)
const lastNonContextUserMessage = options =>
  (options?.messages ?? []).findLast(m => m.role === 'user' && !isContextOnlyUserMessage(m))

test('PR #3128 R3 P1-1: live /api/bot/session SSE user/message before disk flush never suppresses or clears FailedSendBar on flush failure, while post-flush send-confirmed and persisted snapshot do', async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const host = await createRealDshWebHost(t)
  const state1 = await host.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)
  const sid = chief.sessionId

  const sessionRoute = host.routes.get('/api/bot/session')
  const feedRoute = host.routes.get('/api/bot/feed')
  assert.ok(sessionRoute && feedRoute)

  const sseAbort = new AbortController()
  const feedAbort = new AbortController()
  const sessionSse = await openSseReader(sessionRoute, `http://127.0.0.1/api/bot/session?id=${encodeURIComponent(sid)}`, sseAbort.signal)
  const feedSse = await openSseReader(feedRoute, 'http://127.0.0.1/api/bot/feed', feedAbort.signal)
  t.after(async () => {
    sseAbort.abort()
    feedAbort.abort()
    await sessionSse.close()
    await feedSse.close()
  })
  await settle(() => sessionSse.events.some(e => e.event === 'frame' && e.data?.type === 'snapshot'), 5000, 'opening snapshot')
  await settle(() => feedSse.events.some(e => e.event === 'hello'), 5000, 'feed hello')

  // Inject flush failure on real DSH host so memory emits live SSE user/message while disk has old snapshot.
  //
  // Failing `sessions.flush` alone is NOT enough to keep the message off disk:
  // the JSONL backend also auto-drains its live buffer on a 200ms batch timer
  // (`enqueueLive` -> `setTimeout(drainLive, 200)`), which never passes through
  // the `sessions.flush` service stubbed here. Vetoing the service-level drain
  // barriers (`sessionPersistence.flush()` / `tracker.flushAll()`) is equally
  // useless — they are not the path `drainLive()` writes through (Devin Review
  // on #3790, P2). On a slow/shared runner the test's remaining awaits
  // (second reconcile, SSE reopen) outlast that timer, the background drain
  // commits the event, and the crash snapshot then legitimately contains it —
  // the flake behind #3728/#3737 (S17-D).
  //
  // Deterministic gate instead: block this session's disk writes at the real
  // storage layer via the shared `blockSessionDiskWrites()` helper (POSIX:
  // real chmod EACCES; Windows/root: fs.open hook), BEFORE the failing send.
  // Every commit path — the explicit `sessions.flush` below and the 200ms
  // `drainLive()` timer — then fails at the filesystem no matter how long the
  // runner stalls, so the crash point is strictly before any possible commit
  // with no wall-clock window. The `sessions.flush` stub stays (returns false
  // while armed): it models "flush failed but the live wire already delivered"
  // for the `/api/bot/send` response, while the storage block is the only
  // thing trusted to keep bytes off disk; unblocking before Timing 3 lets the
  // recovery send persist for real.
  const origFlush = host.root.sessions.flush
  let failFlush = true
  host.root.sessions.flush = async (session) => {
    if (failFlush) return false
    return await origFlush.call(host.root.sessions, session)
  }
  const sessionWriteBlock = blockSessionDiskWrites(host.dshDir, sid)
  t.after(() => {
    sessionWriteBlock.unblock()
    host.root.sessions.flush = origFlush
  })

  const reqFail = `r3-flush-fail-${randomUUID()}`
  const bodyFail = `UNFLUSHED-${randomUUID()}`
  trackInFlightSend(chief.id, { requestId: reqFail, text: bodyFail, items: [], time: Date.now() })

  const sendPromise = host.postBot('send', { sessionId: chief.id, requestId: reqFail, text: bodyFail })
  await settle(
    () => sessionSse.events.some(e => e.event === 'frame' && e.data?.type === 'event' && e.data.event?.data?.source?.rpcId === reqFail),
    5000,
    'live SSE user/message did not arrive',
  )
  const liveFrame = sessionSse.events.find(e => e.event === 'frame' && e.data?.type === 'event' && e.data.event?.data?.source?.rpcId === reqFail)
  assert.notEqual(liveFrame.data.event.durable, true, 'live SSE user/message must not claim durable:true before flush')

  // Timing 1: HTTP response lost while live SSE frame already arrived -> MUST NOT confirm or skip FailedSendBar.
  assert.equal(reconcileFailedSends(chief.id, [{
    requestId: liveFrame.data.event.data.source.rpcId,
    durable: liveFrame.data.event.durable === true,
    text: bodyFail,
    time: liveFrame.data.event.time,
  }]), false)
  assert.equal(isSendConfirmed(chief.id, reqFail), false)
  assert.deepEqual(finishInFlightSend(chief.id, reqFail, { succeeded: false }), { confirmed: false })

  const resFail = await sendPromise
  assert.equal(resFail.body.ok, false)
  assert.equal(resFail.body.error.code, 'bot/unavailable')
  assert.equal(feedSse.events.some(e => e.event === 'send-confirmed' && e.data?.requestId === reqFail), false, 'failed flush must never emit send-confirmed')

  // Timing 2: bot/unavailable processed first, placing entry into FailedSendBar, then late live SSE arrives -> MUST NOT clear.
  pendingFailedByChat.set(chief.id, [{
    id: 'fail-unflushed',
    requestId: reqFail,
    text: bodyFail,
    items: [],
    phase: DELIVERY_PHASE.DELIVERED_UNKNOWN,
    time: Date.now(),
  }])
  assert.equal(reconcileFailedSends(chief.id, [{
    requestId: liveFrame.data.event.data.source.rpcId,
    durable: liveFrame.data.event.durable === true,
    text: bodyFail,
    time: liveFrame.data.event.time,
  }]), false)
  assert.equal(pendingFailedByChat.get(chief.id)?.length, 1)

  // Even reopening /api/bot/session while session is still live in memory must NOT stamp durable:true on the unflushed event!
  const reopenAbort = new AbortController()
  const reopened = await openSseReader(sessionRoute, `http://127.0.0.1/api/bot/session?id=${encodeURIComponent(sid)}`, reopenAbort.signal)
  try {
    await settle(() => reopened.events.some(e => e.event === 'frame' && e.data?.type === 'snapshot'), 5000, 'reopened snapshot')
    const snap = reopened.events.find(e => e.event === 'frame' && e.data?.type === 'snapshot').data
    const unflushedRec = (snap.records ?? []).find(r => r.event?.data?.source?.rpcId === reqFail)
    if (unflushedRec) {
      assert.notEqual(unflushedRec.event.durable, true, 'live-memory snapshot must not stamp durable:true on unflushed rpcId')
    }
  } finally {
    reopenAbort.abort()
    await reopened.close()
  }

  // Hold the crash point past the 200ms batch timer on purpose: with the
  // storage block armed, `drainLive()` fires during this wait and still cannot
  // land a byte — the absence asserted below is caused by the block, not by
  // winning a race against the timer. (Verified by hand: dropping the block
  // turns this exact wait into a deterministic red.)
  await delay(300)
  t.diagnostic(`R3 storage-blocked crash point held past the 200ms batch timer (active=${sessionWriteBlock.active})`)

  // Simulated restart from crash disk snapshot right now confirms the message is NOT on disk.
  const crashDir = host.snapshotCrashDisk()
  // The snapshot copy inherits the blocked (write-denied) modes on POSIX;
  // restore them on the copy only (the live dir stays blocked) so the cold
  // host can read it — on POSIX reads already work with write bits stripped,
  // so no live-dir change is needed. On Windows the open hook denies non-read
  // opens for this session id while armed; the cold host writes session/state
  // files on boot that the hook would EACCES, so lift the hook for the cold
  // read and rely on the snapshot modes (disk content itself is unchanged by
  // lifting the hook — the unflushed bytes never reached disk either way).
  // unblock() is idempotent, so the t.after/Timing 3 path below is unaffected.
  sessionWriteBlock.restoreSnapshotModes(crashDir, host.baseDir)
  sessionWriteBlock.unblock()
  const restarted = await createRealDshWebHost(t, { baseDir: crashDir })
  const diskEvents = await readAllHistoryEvents(restarted, sid)
  assert.equal(diskEvents.some(ev => ev?.data?.source?.rpcId === reqFail), false, 'unflushed message must be absent on disk after crash')
  assert.equal(pendingFailedByChat.get(chief.id)?.length, 1, 'FailedSendBar must still hold the unflushed send after restart')
  await restarted.dispose()

  // Timing 3: Now flush succeeds -> host emits send-confirmed AND reopened snapshot stamps durable:true -> FailedSendBar clears!
  // (The storage block is already lifted above for the cold read; Timing 3
  // writes must persist for real, so nothing to re-arm here.)
  failFlush = false
  const reqOk = `r3-flush-ok-${randomUUID()}`
  const bodyOk = `FLUSHED-${randomUUID()}`
  trackInFlightSend(chief.id, { requestId: reqOk, text: bodyOk, items: [], time: Date.now() })
  const resOk = await host.postBot('send', { sessionId: chief.id, requestId: reqOk, text: bodyOk })
  assert.deepEqual(resOk.body, { ok: true, value: true })
  await settle(
    () => feedSse.events.some(e => e.event === 'send-confirmed' && e.data?.requestId === reqOk),
    5000,
    'durable send must emit send-confirmed on feed',
  )
  const confirmedEv = feedSse.events.find(e => e.event === 'send-confirmed' && e.data?.requestId === reqOk)
  assert.equal(confirmedEv.data.chatId, chief.id)
  assert.equal(confirmedEv.data.sessionId, sid)
  reconcileFailedSends(chief.id, [{ requestId: confirmedEv.data.requestId, durable: true }])
  assert.deepEqual(finishInFlightSend(chief.id, reqOk, { succeeded: false }), { confirmed: true })

  // Reopening session after flush succeeded stamps durable:true on reqOk AND on restarted disk snapshot!
  const postFlushAbort = new AbortController()
  const postFlush = await openSseReader(sessionRoute, `http://127.0.0.1/api/bot/session?id=${encodeURIComponent(sid)}`, postFlushAbort.signal)
  try {
    await settle(() => postFlush.events.some(e => e.event === 'frame' && e.data?.type === 'snapshot'), 5000, 'post-flush snapshot')
    const snap = postFlush.events.find(e => e.event === 'frame' && e.data?.type === 'snapshot').data
    const durableRec = (snap.records ?? []).find(r => r.event?.data?.source?.rpcId === reqOk)
    assert.ok(durableRec)
    assert.equal(durableRec.event.durable, true, 'post-flush snapshot must stamp durable:true')
  } finally {
    postFlushAbort.abort()
    await postFlush.close()
  }
})


test('PR #3128 R4 P1: group drainRoomInbox persists ledger before removing inbox and never marks unpersisted ledger rows durable from prior inbox ack', async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const openerText = `OPEN-GROUP-P1-${randomUUID()}`
  const host = await createRealDshWebHost(t, { holdStreamFor: openerText })
  const state = await host.postBot('state', {})
  const chief = state.body.value.bots.find(b => b.id === state.body.value.mainBotId)
  assert.ok(chief)
  const writerRes = await host.postBot('create-bot', { name: 'WriterP1', role: 'Writer' })
  assert.equal(writerRes.body.ok, true)
  const writer = writerRes.body.value

  const roomRes = await host.postBot('create-room', { name: 'DurabilityP1', members: [chief.id, writer.id] })
  assert.equal(roomRes.body.ok, true)
  const room = roomRes.body.value
  const roomSid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  assert.ok(roomSid)

  // Start a real group round whose member turn is held open while `group_relay` already returned its tool/result.
  const openSent = await host.postBot('send', { sessionId: room.id, requestId: `open-${randomUUID()}`, text: openerText })
  assert.deepEqual(openSent.body, { ok: true, value: true })
  await host.holdStarted.promise
  await settle(
    () => [...host.rt.roomProgress.values()].some(r => r.roomId === room.id),
    5000,
    'running group round did not start',
  )
  const runningRound = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
  const { agent: roomAgent } = await host.root.sessionController.resolveAgent(roomSid)
  await settle(
    () => (roomAgent.session.snapshotEvents?.() ?? []).some(ev => ev?.type === 'tool/result'),
    5000,
    'group_relay tool/result did not land in room session',
  )

  // Pause the ledger write for our follow-up rpcId before inserting it into the room's DSH inbox.
  const reqId = `r4-p1-room-${randomUUID()}`
  const followText = `FOLLOWUP-P1-${randomUUID()}`
  const ledgerGate = interceptRoomLedgerWrite(host.rt, room.id, reqId)
  t.after(() => {
    ledgerGate.release()
    ledgerGate.restore()
    host.holdGate.resolve()
  })

  // Queue the follow-up message in the real DSH room inbox and confirm it via `/api/bot/send`
  // so DSH flushes the inbox entry to disk and records prior inbox durability.
  roomAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: followText }],
    source: { kind: 'user', rpcId: reqId },
  }))
  const ackSend = await host.postBot('send', { sessionId: room.id, requestId: reqId, text: followText })
  assert.deepEqual(ackSend.body, { ok: true, value: true })

  // Trigger the running round's drainRoomInbox and wait until the ledger append is paused mid-write.
  runningRound.nudge?.()
  await ledgerGate.pausedEntered
  await delay(40)

  // 1) While ledger write is pending: DSH inbox MUST STILL hold the message (write-ahead).
  const stillInInbox = [...(roomAgent.inbox?.nextStep ?? []), ...(roomAgent.inbox?.nextTurn ?? [])]
    .some(msg => msg?.source?.rpcId === reqId)
  assert.equal(stillInInbox, true, 'drainRoomInbox must not remove inbox entry before ledger write lands')

  // 2) While ledger write is pending: room-chat may project the in-memory ledger row, but MUST NOT stamp durable:true.
  const pendingChat = await host.postBot('room-chat', { roomId: room.id })
  assert.equal(pendingChat.body.ok, true)
  const pendingRow = pendingChat.body.value.items.find(it => it.kind === 'user' && it.requestId === reqId)
  assert.ok(pendingRow, 'in-memory ledger row should be projected during pending write')
  assert.ok(pendingRow.id.includes(':'), 'projected row must come from group_relay ledger range, not user/message')
  assert.notEqual(pendingRow.durable, true, 'unpersisted ledger row must never inherit durable:true from prior inbox ack')

  // Client failed-send bar with matching requestId must NOT be cleared while ledger write is unpersisted.
  pendingFailedByChat.set(room.id, [{
    id: 'fail-p1',
    requestId: reqId,
    text: followText,
    items: [],
    phase: DELIVERY_PHASE.DELIVERED_UNKNOWN,
    time: Date.now(),
  }])
  assert.equal(reconcileFailedSends(room.id, pendingChat.body.value.items), false)
  assert.equal(pendingFailedByChat.get(room.id)?.length, 1)

  // 3) Snapshot disk RIGHT NOW (ledger write still pending!) and restart an isolated host:
  //    the message MUST still survive on disk in the room session inbox (zero double-loss!).
  await host.root.sessions.flush(roomAgent.session)
  const midCrashDir = host.snapshotCrashDisk()
  const midHost = await createRealDshWebHost(t, { baseDir: midCrashDir })
  const midEvidence = await midHost.rt.readSessionEvidence(roomSid, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(midEvidence.status, 'ok')
  const pendingIds = new Set()
  const inboxLists = { 'next-turn': [], 'next-step': [] }
  for (const ev of midEvidence.events) {
    if (ev?.type === 'agent/inbox/spliced' && ev.data) {
      const box = inboxLists[ev.data.target]
      if (box) box.splice(ev.data.start, ev.data.removedCount ?? 0, ...(ev.data.inserted ?? []))
    }
  }
  for (const box of Object.values(inboxLists)) {
    for (const msg of box) if (msg?.source?.rpcId) pendingIds.add(msg.source.rpcId)
  }
  assert.equal(pendingIds.has(reqId), true, 'crash snapshot during pending ledger write must still retain message in persisted DSH inbox')
  await midHost.dispose()

  // 4) Release the ledger write -> ledger lands on disk, inbox entry is removed, and incremental room-chat flips to durable:true!
  ledgerGate.release()
  await settle(
    () => ![...(roomAgent.inbox?.nextStep ?? []), ...(roomAgent.inbox?.nextTurn ?? [])]
      .some(msg => msg?.source?.rpcId === reqId),
    5000,
    'inbox entry should be removed once ledger write lands',
  )
  ledgerGate.restore()

  const incrementalChat = await host.postBot('room-chat', { roomId: room.id, after: pendingChat.body.value.tip })
  assert.equal(incrementalChat.body.ok, true)
  const durableRow = incrementalChat.body.value.items.find(it => it.kind === 'user' && it.requestId === reqId)
  assert.ok(durableRow, 'room-chat with prior tip must refresh when ledger persistence completes')
  assert.equal(durableRow.durable, true, 'persisted ledger row must now carry durable:true')
  assert.equal(reconcileFailedSends(room.id, incrementalChat.body.value.items), true)
  assert.equal(pendingFailedByChat.has(room.id), false)

  // 5) Ledger write failure leaves inbox untouched and never deadlocks the round.
  const failReqId = `r4-p1-write-fail-${randomUUID()}`
  const failText = `FAIL-LEDGER-${randomUUID()}`
  const failGate = interceptRoomLedgerWrite(host.rt, room.id, failReqId)
  roomAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: failText }],
    source: { kind: 'user', rpcId: failReqId },
  }))
  runningRound.nudge?.()
  await failGate.pausedEntered
  failGate.failWith(new Error('simulated disk full'))
  await delay(50)
  failGate.restore()
  const failedStillInInbox = [...(roomAgent.inbox?.nextStep ?? []), ...(roomAgent.inbox?.nextTurn ?? [])]
    .some(msg => msg?.source?.rpcId === failReqId)
  assert.equal(failedStillInInbox, true, 'failed ledger write must keep message in DSH inbox')

  host.holdGate.resolve()
  await settle(
    () => ![...host.rt.roomProgress.values()].some(r => r.roomId === room.id),
    5000,
    'group round should finish cleanly even when one inbox line failed ledger write',
  )
})

test('PR #3128 R4 P2: group ledger persistence shares durable evidence between room-chat projection and same-requestId retry before and after restart', async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const openerText = `OPEN-GROUP-P2-${randomUUID()}`
  const host = await createRealDshWebHost(t, { holdStreamFor: openerText })
  const state = await host.postBot('state', {})
  const chief = state.body.value.bots.find(b => b.id === state.body.value.mainBotId)
  assert.ok(chief)
  const writerRes = await host.postBot('create-bot', { name: 'WriterP2', role: 'Writer' })
  assert.equal(writerRes.body.ok, true)
  const writer = writerRes.body.value

  const roomRes = await host.postBot('create-room', { name: 'DurabilityP2', members: [chief.id, writer.id] })
  assert.equal(roomRes.body.ok, true)
  const room = roomRes.body.value
  const roomSid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  assert.ok(roomSid)

  // Open an active group round and ensure `group_relay` tool/result is flushed on disk.
  const openSent = await host.postBot('send', { sessionId: room.id, requestId: `open-p2-${randomUUID()}`, text: openerText })
  assert.deepEqual(openSent.body, { ok: true, value: true })
  await host.holdStarted.promise
  await settle(
    () => [...host.rt.roomProgress.values()].some(r => r.roomId === room.id),
    5000,
    'running group round did not start',
  )
  const runningRound = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
  const { agent: roomAgent } = await host.root.sessionController.resolveAgent(roomSid)
  await settle(
    () => (roomAgent.session.snapshotEvents?.() ?? []).some(ev => ev?.type === 'tool/result'),
    5000,
    'group_relay tool/result did not land in room session',
  )
  await host.root.sessions.flush(roomAgent.session)

  // Inject DSH flush failure for the follow-up message.
  const origFlush = host.root.sessions.flush
  let failFlush = true
  host.root.sessions.flush = async (session) => {
    if (failFlush && session?.id === roomSid) return false
    return await origFlush.call(host.root.sessions, session)
  }
  t.after(() => {
    host.root.sessions.flush = origFlush
    host.holdGate.resolve()
  })

  const reqId = `r4-p2-room-${randomUUID()}`
  const followText = `FOLLOWUP-P2-${randomUUID()}`
  const ledgerGate = interceptRoomLedgerWrite(host.rt, room.id, reqId)
  t.after(() => {
    ledgerGate.release()
    ledgerGate.restore()
  })

  // Queue into real DSH inbox and send -> fails with bot/unavailable because DSH flush fails.
  roomAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: followText }],
    source: { kind: 'user', rpcId: reqId },
  }))
  const firstAttempt = await host.postBot('send', { sessionId: room.id, requestId: reqId, text: followText })
  assert.equal(firstAttempt.body.ok, false)
  assert.equal(firstAttempt.body.error.code, 'bot/unavailable')
  assert.equal(firstAttempt.body.error.details.requestId, reqId)

  // Trigger drainRoomInbox while ledger write is paused.
  runningRound.nudge?.()
  await ledgerGate.pausedEntered
  await delay(30)

  // Before ledger write lands: projection has NO durable:true and retry still returns bot/unavailable (never hangs).
  const preWriteChat = await host.postBot('room-chat', { roomId: room.id })
  const preRow = preWriteChat.body.value.items.find(it => it.kind === 'user' && it.requestId === reqId)
  assert.ok(preRow)
  assert.notEqual(preRow.durable, true, 'pre-write ledger row must not carry durable:true')
  const preRetry = await host.postBot('send', { sessionId: room.id, requestId: reqId, text: followText })
  assert.equal(preRetry.body.ok, false)
  assert.equal(preRetry.body.error.code, 'bot/unavailable')

  // Release ledger write -> message is now durably persisted in the room ledger!
  ledgerGate.release()
  await settle(
    () => ![...(roomAgent.inbox?.nextStep ?? []), ...(roomAgent.inbox?.nextTurn ?? [])]
      .some(msg => msg?.source?.rpcId === reqId),
    5000,
    'inbox entry should be dequeued after ledger write lands',
  )
  ledgerGate.restore()

  // Same host (even while DSH flush STILL fails!):
  // 1) room-chat projects durable:true;
  // 2) retrying with the same requestId succeeds idempotently with only 1 ledger row!
  const postWriteChat = await host.postBot('room-chat', { roomId: room.id })
  const postRows = postWriteChat.body.value.items.filter(it => it.kind === 'user' && it.requestId === reqId)
  assert.equal(postRows.length, 1)
  assert.ok(postRows[0].id.includes(':'), 'post-write row must be projected from group_relay ledger range')
  assert.equal(postRows[0].durable, true, 'persisted ledger row must project durable:true after earlier DSH flush failure')

  const postWriteRetry = await host.postBot('send', { sessionId: room.id, requestId: reqId, text: followText })
  assert.deepEqual(postWriteRetry.body, { ok: true, value: true })

  // Let the round finish cleanly and verify settled projection still carries durable:true.
  host.holdGate.resolve()
  await settle(
    () => ![...host.rt.roomProgress.values()].some(r => r.roomId === room.id),
    5000,
    'group round did not settle',
  )
  await host.rt.ledger.flush()
  failFlush = false
  await host.root.sessions.flush(roomAgent.session)
  await host.rt.save()

  const settledChat = await host.postBot('room-chat', { roomId: room.id })
  const settledRows = settledChat.body.value.items.filter(it => it.kind === 'user' && it.requestId === reqId)
  assert.equal(settledRows.length, 1)
  assert.equal(settledRows[0].durable, true, 'settled room-chat projection must carry durable:true')

  // Snapshot persisted disk and restart an isolated host (even with DSH flush failing on the restarted host):
  const crashDir = host.snapshotCrashDisk()
  await host.dispose()
  const restarted = await createRealDshWebHost(t, { baseDir: crashDir })
  const restartedOrigFlush = restarted.root.sessions.flush
  restarted.root.sessions.flush = async (session) => {
    if (session?.id === roomSid) return false
    return await restartedOrigFlush.call(restarted.root.sessions, session)
  }
  t.after(() => { restarted.root.sessions.flush = restartedOrigFlush })

  const restartedChat = await restarted.postBot('room-chat', { roomId: room.id })
  assert.equal(restartedChat.body.ok, true)
  const restartedRows = restartedChat.body.value.items.filter(it => it.kind === 'user' && it.requestId === reqId)
  assert.equal(restartedRows.length, 1)
  assert.ok(restartedRows[0].id.includes(':'), 'restarted row must come from persisted group_relay ledger')
  assert.equal(restartedRows[0].durable, true, 'restarted room-chat projection must carry durable:true from disk ledger')

  const restartedRetry = await restarted.postBot('send', { sessionId: room.id, requestId: reqId, text: followText })
  assert.deepEqual(restartedRetry.body, { ok: true, value: true }, 'same-requestId retry after restart must succeed idempotently from persisted ledger')

  const afterRetryChat = await restarted.postBot('room-chat', { roomId: room.id })
  assert.equal(
    afterRetryChat.body.value.items.filter(it => it.kind === 'user' && it.requestId === reqId).length,
    1,
    'idempotent retry after restart must not write a second copy to group history',
  )
})

test('PR #3128 R5 P1: same-host handover yields to DSH turn when DSH claims inbox during pending ledger append (1 row, single execution, survives restart)', async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const opener = `OPEN-OVERLAP-${randomUUID()}`
  const streamPrompts = []
  const host = await createRealDshWebHost(t, {
    holdStreamFor: opener,
    onStream: (options) => {
      const lastUser = lastNonContextUserMessage(options)
      streamPrompts.push({
        sessionId: options.sessionId,
        purpose: options.purpose,
        lastUserText: textOf(lastUser),
      })
    },
  })
  const chief = (await host.postBot('state', {})).body.value.bots[0]
  const member = (await host.postBot('create-bot', { name: 'WriterOverlap', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'OverlapR5', members: [chief.id, member.id] })).body.value
  const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))

  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: opener })).body,
    { ok: true, value: true },
  )
  await host.holdStarted.promise
  const { agent } = await host.root.sessionController.resolveAgent(sid)
  await settle(() => agent.session.snapshotEvents().some(ev => ev.type === 'tool/result'), 5000, 'initial relay result')
  await agent.whenIdle()
  await host.root.sessions.flush(agent.session)

  const round = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
  assert.ok(round)

  const rid = randomUUID()
  const text = `OVERLAP-R5-${randomUUID()}`
  const ledger = interceptRoomLedgerWrite(host.rt, room.id, rid)
  const maintenance = Promise.withResolvers()
  const enteredMaintenance = Promise.withResolvers()
  const maintained = agent.runMaintenance(async () => {
    enteredMaintenance.resolve()
    await maintenance.promise
  })
  t.after(() => {
    maintenance.resolve()
    ledger.release()
    ledger.restore()
    host.holdGate.resolve()
  })
  await enteredMaintenance.promise

  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()
  await withTimeout(ledger.pausedEntered, 5000, 'ledger not reached')

  // Release external maintenance while ledger append is still paused: DSH claims the inbox item
  // and runs its native turn (`user/message` -> `group_relay`).
  maintenance.resolve()
  await maintained
  await agent.whenIdle()
  assert.equal(
    agent.session.snapshotEvents().filter(ev => ev.type === 'user/message' && ev.data.source?.rpcId === rid).length,
    1,
    'DSH should claim the uncommitted inbox entry once maintenance ends',
  )

  // Even before the losing ledger write finishes, room-chat must show only 1 row for `rid`.
  const before = (await host.postBot('room-chat', { roomId: room.id })).body.value.items
    .filter(it => it.kind === 'user' && it.requestId === rid)
  assert.equal(before.length, 1, 'in-flight losing ledger row must not duplicate DSH user/message in room-chat')

  // Release the losing ledger write: drainRoomInbox must supersede it and MUST NOT drawLine or callIn again.
  ledger.release()
  await settle(() => !host.rt.findRoomLedgerRpc(room.id, rid).found, 5000, 'losing ledger record should be superseded')
  await host.rt.ledger.flush()
  ledger.restore()

  host.holdGate.resolve()
  await settle(
    () => streamPrompts.some(call => call.purpose === undefined && call.lastUserText.includes(text)) && !host.rt.roomActive(room.id),
    5000,
    'round did not finish',
  )
  await host.root.sessions.flush(agent.session)
  await host.rt.ledger.flush()
  await host.rt.save()

  const after = (await host.postBot('room-chat', { roomId: room.id })).body.value.items
    .filter(it => it.kind === 'user' && it.requestId === rid)
  assert.equal(after.length, 1, 'one send must produce exactly 1 visible user row after overlap settles')
  assert.equal(after[0].durable, true, 'settled native user/message row must carry durable:true')
  assert.equal(
    streamPrompts.filter(call => call.purpose === undefined && call.lastUserText.includes(text)).length,
    1,
    'overlap between drainRoomInbox and DSH turn must not schedule duplicate member execution',
  )

  // Restart from persisted disk snapshot: superseded ledger record must stay suppressed after restart too.
  const crashDir = host.snapshotCrashDisk()
  await host.dispose()
  const restarted = await createRealDshWebHost(t, { baseDir: crashDir })
  const restartedRows = (await restarted.postBot('room-chat', { roomId: room.id })).body.value.items
    .filter(it => it.kind === 'user' && it.requestId === rid)
  assert.equal(restartedRows.length, 1, 'restarted room-chat must still contain exactly 1 row for rid')
  assert.equal(restartedRows[0].durable, true)
  assert.deepEqual(
    (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
    'same-requestId retry after overlap restart must stay idempotent',
  )
  assert.equal(
    (await restarted.postBot('room-chat', { roomId: room.id })).body.value.items
      .filter(it => it.kind === 'user' && it.requestId === rid).length,
    1,
  )
})

test('PR #3128 R5 P1: disk snapshot with both persisted ledger and unremoved inbox prunes stale inbox on restart without duplicate row or replay', async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const opener = `OPEN-RESTART-${randomUUID()}`
  const host = await createRealDshWebHost(t, { holdStreamFor: opener })
  const chief = (await host.postBot('state', {})).body.value.bots[0]
  const member = (await host.postBot('create-bot', { name: 'WriterRestart', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'RestartR5', members: [chief.id, member.id] })).body.value
  const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))

  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: opener })).body,
    { ok: true, value: true },
  )
  await host.holdStarted.promise
  const { agent } = await host.root.sessionController.resolveAgent(sid)
  await settle(() => agent.session.snapshotEvents().some(ev => ev.type === 'tool/result'), 5000, 'initial relay result')
  await agent.whenIdle()
  await host.root.sessions.flush(agent.session)
  await host.rt.save()

  const round = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
  assert.ok(round)

  const rid = randomUUID()
  const text = `RESTART-R5-${randomUUID()}`
  const ledger = interceptRoomLedgerWrite(host.rt, room.id, rid)
  const beforeRemove = Promise.withResolvers()
  const origRemove = agent.inbox.remove
  const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } })
  agent.inbox.remove = function (id) {
    if (id === message.id) beforeRemove.resolve(host.snapshotCrashDisk())
    return origRemove.call(this, id)
  }
  t.after(() => {
    agent.inbox.remove = origRemove
    ledger.release()
    ledger.restore()
    host.holdGate.resolve()
  })

  agent.inbox.append('next-turn', message)
  round.nudge()
  await withTimeout(ledger.pausedEntered, 5000, 'ledger not reached')
  assert.equal(await host.root.sessions.flush(agent.session), true)
  ledger.release()
  const crashDir = await withTimeout(beforeRemove.promise, 5000, 'before removal not reached')
  agent.inbox.remove = origRemove
  ledger.restore()
  await host.dispose()

  // Fork the disk snapshot BEFORE starting any recovery host so both paths start from identical disk state.
  const crashDirCopy = mkdtempSync(join(tmpdir(), 'ds-bot-3035-crash-copy-'))
  tempDirs.push(crashDirCopy)
  cpSync(crashDir, crashDirCopy, { recursive: true })

  // Restart #1: same-ID retry followed by a brand-new message via /api/bot/send.
  const isRoomConsumptionFor = (ev, targetRid) => (
    ev.type === 'user/message'
    && ev.data?.source?.role === 'room'
    && ev.data?.source?.roomId === room.id
    && Array.isArray(ev.data?.source?.roomMessageIdentities)
    && ev.data.source.roomMessageIdentities.includes(`rpc:${targetRid}`)
  )
  const roomConsumptionsFor = (events, targetRid) => (events ?? []).filter(ev => isRoomConsumptionFor(ev, targetRid))
  const completedTurnRepliesFor = (events, targetRid) => {
    const list = events ?? []
    const replies = []
    for (let i = 0; i < list.length; i += 1) {
      const ev = list[i]
      if (!isRoomConsumptionFor(ev, targetRid)) continue
      let turn
      for (let j = i - 1; j >= 0; j -= 1) {
        if (list[j].type === 'turn/start' && Number.isSafeInteger(list[j].data?.turn)) {
          turn = list[j].data.turn
          break
        }
        if (list[j].type === 'turn/end') break
      }
      if (turn === undefined) continue
      let replyText = ''
      let ended = false
      for (let j = i + 1; j < list.length; j += 1) {
        const after = list[j]
        if (after.type === 'assistant/message' && after.data?.turn === turn) {
          const txt = textOf(after.data?.message).trim()
          if (txt !== '') replyText = replyText ? `${replyText}\n${txt}` : txt
        } else if (after.type === 'turn/end' && after.data?.turn === turn) {
          ended = true
          break
        }
      }
      if (ended && replyText !== '') replies.push({ userEvent: ev, turn, replyText })
    }
    return replies
  }
  const restartedStreams = []
  const restarted = await createRealDshWebHost(t, {
    baseDir: crashDir,
    onStream: (options) => {
      const lastUser = lastNonContextUserMessage(options)
      restartedStreams.push({
        sessionId: options.sessionId,
        purpose: options.purpose,
        lastUserText: textOf(lastUser),
        lastUserSource: lastUser?.source,
      })
    },
  })
  const restartedDisk = await restarted.rt.readSessionEvidence(sid, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(restartedDisk.status, 'ok')
  assert.equal(reconstructedDiskInbox(restartedDisk.events).some(m => m.id === message.id), true, 'crash snapshot must still contain unconsumed inbox item')
  const ridLedger = restarted.rt.findRoomLedgerRpc(room.id, rid)
  assert.equal(ridLedger.persisted, true, 'persisted ledger must be present on restart')
  const ridSeq = ridLedger.record?.seq
  assert.ok(Number.isInteger(ridSeq), 'persisted ledger record for rid must carry an integer seq')
  const beforeRows = (await restarted.postBot('room-chat', { roomId: room.id })).body.value.items
    .filter(it => it.kind === 'user' && it.requestId === rid)
  assert.equal(beforeRows.length, 1)
  assert.equal(beforeRows[0].durable, true)

  const liveTargetMember = () => {
    const memberSid = restarted.rt.roomOf(room.id)?.sessions?.[chief.id]
    return {
      memberSid,
      memberAgent: memberSid ? restarted.root.get('agents')?.get(memberSid) : undefined,
    }
  }
  const book = `group-${room.id}`
  const isLedgerSeqDispatched = seq => (restarted.rt.ledger.records(book) ?? [])
    .some(rec => rec?.event === 'dispatched' && rec.targetSeq === seq && rec.all === true)

  assert.deepEqual(
    (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  const { agent: restoredAgent } = await restarted.root.sessionController.resolveAgent(sid)
  await settle(
    () => {
      const { memberAgent } = liveTargetMember()
      const memberEvents = memberAgent?.session?.snapshotEvents?.() ?? []
      return (
        restoredAgent.status === 'idle'
        && memberAgent?.status === 'idle'
        && !restarted.rt.roomActive(room.id)
        && isLedgerSeqDispatched(ridSeq)
        && completedTurnRepliesFor(memberEvents, rid).length > 0
      )
    },
    10000,
    () => {
      const { memberSid, memberAgent } = liveTargetMember()
      const memberEvents = memberAgent?.session?.snapshotEvents?.() ?? []
      return `recovered rid did not settle (roomActive=${restarted.rt.roomActive(room.id)}, relay=${restoredAgent.status}, memberSid=${memberSid ?? 'missing'}, member=${memberAgent?.status ?? 'missing'}, ridDispatched=${isLedgerSeqDispatched(ridSeq)}, ridConsumptions=${roomConsumptionsFor(memberEvents, rid).length}, ridReplies=${completedTurnRepliesFor(memberEvents, rid).length}, streams=${restartedStreams.length})`
    },
  )
  await restoredAgent.whenIdle()
  const recoveredTargetSid = restarted.rt.roomOf(room.id)?.sessions?.[chief.id]
  assert.ok(recoveredTargetSid, 'target member room session must exist after rid recovery')
  const { agent: targetMemberAgent } = await restarted.root.sessionController.resolveAgent(recoveredTargetSid)
  await targetMemberAgent.whenIdle()

  const newRid = randomUUID()
  const newText = `NEW-PROMPT-R5-${randomUUID()}`
  assert.deepEqual(
    (await restarted.postBot('send', { sessionId: room.id, requestId: newRid, text: newText })).body,
    { ok: true, value: true },
  )
  await settle(
    () => {
      const { memberAgent } = liveTargetMember()
      const memberEvents = memberAgent?.session?.snapshotEvents?.() ?? []
      return (
        restoredAgent.status === 'idle'
        && memberAgent?.status === 'idle'
        && !restarted.rt.roomActive(room.id)
        && roomConsumptionsFor(memberEvents, newRid).length > 0
        && completedTurnRepliesFor(memberEvents, newRid).length > 0
      )
    },
    10000,
    () => {
      const { memberSid, memberAgent } = liveTargetMember()
      const memberEvents = memberAgent?.session?.snapshotEvents?.() ?? []
      return `new prompt after restart did not settle in target member session (roomActive=${restarted.rt.roomActive(room.id)}, relay=${restoredAgent.status}, memberSid=${memberSid ?? 'missing'}, member=${memberAgent?.status ?? 'missing'}, newConsumptions=${roomConsumptionsFor(memberEvents, newRid).length}, newReplies=${completedTurnRepliesFor(memberEvents, newRid).length}, streams=${restartedStreams.length})`
    },
  )
  await restoredAgent.whenIdle()
  const finalTargetSid = restarted.rt.roomOf(room.id)?.sessions?.[chief.id]
  assert.ok(finalTargetSid, 'target member room session must exist after newRid')
  const { agent: finalTargetAgent } = await restarted.root.sessionController.resolveAgent(finalTargetSid)
  await finalTargetAgent.whenIdle()
  assert.equal(await restarted.root.sessions.flush(restoredAgent.session), true)
  assert.equal(await restarted.root.sessions.flush(finalTargetAgent.session), true)

  // Stale inbox item must NOT have been replayed as a native DSH user/message.
  const replayedNative = restoredAgent.session.snapshotEvents()
    .filter(ev => ev.type === 'user/message' && ev.data.source?.rpcId === rid)
  assert.equal(replayedNative.length, 0, 'stale inbox copy of persisted ledger line must never become a DSH user/message')
  const leftoverInbox = [...(restoredAgent.inbox?.nextStep ?? []), ...(restoredAgent.inbox?.nextTurn ?? [])]
    .filter(msg => msg?.id === message.id || msg?.source?.rpcId === rid)
  assert.equal(leftoverInbox.length, 0, 'stale inbox copy must be pruned from restored room agent inbox')

  const afterItems = (await restarted.postBot('room-chat', { roomId: room.id })).body.value.items
  const afterRid = afterItems.filter(it => it.kind === 'user' && it.requestId === rid)
  const afterNew = afterItems.filter(it => it.kind === 'user' && it.requestId === newRid)
  assert.equal(afterRid.length, 1, 'persisted ledger + stale inbox after crash must produce exactly 1 row')
  assert.equal(afterRid[0].durable, true)
  assert.equal(afterNew.length, 1, 'new message after restart must be delivered normally')
  assert.equal(afterNew[0].durable, true)

  const targetDisk = await restarted.rt.readSessionEvidence(finalTargetSid, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(targetDisk.status, 'ok')
  const ridConsumptions = roomConsumptionsFor(targetDisk.events, rid)
  assert.equal(ridConsumptions.length, 1, 'recovered rid must be consumed exactly once by target member')
  const newConsumptions = roomConsumptionsFor(targetDisk.events, newRid)
  assert.equal(newConsumptions.length, 1, 'new prompt after restart must be consumed exactly once by target member')
  assert.equal(textOf(newConsumptions[0].data).includes(newText), true, 'persisted target member room message must contain new prompt text')
  const newReplies = completedTurnRepliesFor(targetDisk.events, newRid)
  assert.equal(newReplies.length, 1, 'new prompt after restart must land exactly one completed model response')
  assert.ok(newReplies[0].replyText.startsWith('Ack:'), 'new prompt model response must contain real model output')

  const newStreamCalls = restartedStreams.filter(call => call.purpose === undefined && call.lastUserText.includes(newText))
  assert.equal(
    newStreamCalls.length,
    1,
    'new prompt after restart must execute exactly once',
  )
  assert.equal(newStreamCalls[0].lastUserSource?.role, 'room')
  assert.equal(newStreamCalls[0].lastUserSource?.roomId, room.id)
  assert.equal(newStreamCalls[0].lastUserSource?.roomMessageIdentities?.includes(`rpc:${newRid}`), true)
  await restarted.dispose()

  // Restart #2 (from the pre-forked identical crash snapshot): direct DSH wake bypassing /api/bot/send
  // must ALSO prune/strip the stale inbox copy via agent/created + agent/pre-step.
  const directStreams = []
  const directHost = await createRealDshWebHost(t, {
    baseDir: crashDirCopy,
    onStream: (options) => {
      const lastUser = lastNonContextUserMessage(options)
      directStreams.push({
        sessionId: options.sessionId,
        purpose: options.purpose,
        lastUserText: textOf(lastUser),
        lastUserSource: lastUser?.source,
      })
    },
  })
  const directDisk = await directHost.rt.readSessionEvidence(sid, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(directDisk.status, 'ok')
  assert.equal(reconstructedDiskInbox(directDisk.events).some(m => m.id === message.id), true, 'direct wake snapshot must still contain unconsumed inbox item')
  const directRidSeq = directHost.rt.findRoomLedgerRpc(room.id, rid).record?.seq
  assert.ok(Number.isInteger(directRidSeq), 'direct wake persisted ledger record for rid must carry an integer seq')
  const liveDirectTargetMember = () => {
    const memberSid = directHost.rt.roomOf(room.id)?.sessions?.[chief.id]
    return {
      memberSid,
      memberAgent: memberSid ? directHost.root.get('agents')?.get(memberSid) : undefined,
    }
  }
  const directIsLedgerSeqDispatched = seq => (directHost.rt.ledger.records(book) ?? [])
    .some(rec => rec?.event === 'dispatched' && rec.targetSeq === seq && rec.all === true)

  const { agent: directAgent } = await directHost.root.sessionController.resolveAgent(sid)
  await settle(
    () => {
      const { memberAgent } = liveDirectTargetMember()
      const memberEvents = memberAgent?.session?.snapshotEvents?.() ?? []
      return (
        directAgent.status === 'idle'
        && memberAgent?.status === 'idle'
        && !directHost.rt.roomActive(room.id)
        && directIsLedgerSeqDispatched(directRidSeq)
        && completedTurnRepliesFor(memberEvents, rid).length > 0
      )
    },
    10000,
    () => {
      const { memberSid, memberAgent } = liveDirectTargetMember()
      const memberEvents = memberAgent?.session?.snapshotEvents?.() ?? []
      return `recovered direct wake rid did not settle (roomActive=${directHost.rt.roomActive(room.id)}, relay=${directAgent.status}, memberSid=${memberSid ?? 'missing'}, member=${memberAgent?.status ?? 'missing'}, ridDispatched=${directIsLedgerSeqDispatched(directRidSeq)}, ridConsumptions=${roomConsumptionsFor(memberEvents, rid).length}, ridReplies=${completedTurnRepliesFor(memberEvents, rid).length}, streams=${directStreams.length})`
    },
  )
  await directAgent.whenIdle()
  const directRecoveredTargetSid = directHost.rt.roomOf(room.id)?.sessions?.[chief.id]
  assert.ok(directRecoveredTargetSid, 'direct wake target member room session must exist after rid recovery')
  const { agent: directRecoveredTargetAgent } = await directHost.root.sessionController.resolveAgent(directRecoveredTargetSid)
  await directRecoveredTargetAgent.whenIdle()

  const directNewRid = randomUUID()
  const directNewText = `DIRECT-WAKE-${randomUUID()}`
  directAgent.followup(createUserMessage({
    content: [{ type: 'text', text: directNewText }],
    source: { kind: 'user', rpcId: directNewRid },
  }))
  await settle(
    () => {
      const { memberAgent } = liveDirectTargetMember()
      const memberEvents = memberAgent?.session?.snapshotEvents?.() ?? []
      const directNewLanded = directAgent.session.snapshotEvents()
        .some(ev => ev.type === 'user/message' && ev.data.source?.rpcId === directNewRid)
      return (
        directNewLanded
        && directAgent.status === 'idle'
        && memberAgent?.status === 'idle'
        && !directHost.rt.roomActive(room.id)
        && roomConsumptionsFor(memberEvents, directNewRid).length > 0
        && completedTurnRepliesFor(memberEvents, directNewRid).length > 0
      )
    },
    10000,
    () => {
      const { memberSid, memberAgent } = liveDirectTargetMember()
      const memberEvents = memberAgent?.session?.snapshotEvents?.() ?? []
      return `direct wake prompt did not settle (roomActive=${directHost.rt.roomActive(room.id)}, relay=${directAgent.status}, memberSid=${memberSid ?? 'missing'}, member=${memberAgent?.status ?? 'missing'}, newConsumptions=${roomConsumptionsFor(memberEvents, directNewRid).length}, newReplies=${completedTurnRepliesFor(memberEvents, directNewRid).length}, streams=${directStreams.length})`
    },
  )
  await directAgent.whenIdle()
  const directFinalTargetSid = directHost.rt.roomOf(room.id)?.sessions?.[chief.id]
  assert.ok(directFinalTargetSid)
  const { agent: directFinalTargetAgent } = await directHost.root.sessionController.resolveAgent(directFinalTargetSid)
  await directFinalTargetAgent.whenIdle()
  assert.equal(await directHost.root.sessions.flush(directAgent.session), true)
  assert.equal(await directHost.root.sessions.flush(directFinalTargetAgent.session), true)

  assert.equal(
    directAgent.session.snapshotEvents().filter(ev => ev.type === 'user/message' && ev.data.source?.rpcId === rid).length,
    0,
    'direct DSH wake after crash must never replay committed ledger inbox entry',
  )
  assert.equal(
    [...(directAgent.inbox?.nextStep ?? []), ...(directAgent.inbox?.nextTurn ?? [])]
      .filter(msg => msg?.id === message.id || msg?.source?.rpcId === rid).length,
    0,
    'direct DSH wake must prune stale inbox entry',
  )
  const directRows = (await directHost.postBot('room-chat', { roomId: room.id })).body.value.items
    .filter(it => it.kind === 'user' && it.requestId === rid)
  assert.equal(directRows.length, 1)
  assert.equal(directRows[0].durable, true)
  const directTargetDisk = await directHost.rt.readSessionEvidence(directFinalTargetSid, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(directTargetDisk.status, 'ok')
  assert.equal(roomConsumptionsFor(directTargetDisk.events, rid).length, 1, 'direct wake must consume recovered rid exactly once')
  assert.equal(roomConsumptionsFor(directTargetDisk.events, directNewRid).length, 1, 'direct wake new prompt must execute exactly once')
  assert.equal(
    directStreams.filter(call => call.purpose === undefined && call.lastUserText.includes(directNewText)).length,
    1,
    'direct wake new prompt must stream strictly once',
  )
})

test('PR #3128 R6 P1-1: slow DSH native step (>2s) never flips ownership to ledger and late native user/message supersedes ledger row on disk', async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const streamPrompts = []
  const { host, room, sid, agent, round } = await setupActiveGroupForR6(t, (options) => {
    const lastUser = lastNonContextUserMessage(options)
    streamPrompts.push({
      sid: options.sessionId,
      purpose: options.purpose,
      lastUserText: textOf(lastUser),
    })
  })
  const countNativeUser = (targetAgent, targetRid) => targetAgent.session.snapshotEvents()
    .filter(ev => ev.type === 'user/message' && ev.data.source?.rpcId === targetRid).length

  const rid = randomUUID()
  const text = `SLOW-DSH-R6-${randomUUID()}`
  const ledger = interceptRoomLedgerWrite(host.rt, room.id, rid)
  const maintenance = Promise.withResolvers()
  const enteredMaintenance = Promise.withResolvers()
  const nativeRequest = Promise.withResolvers()
  const allowNativeAppend = Promise.withResolvers()
  const off = host.root.on('agent/request', async (payload, next) => {
    if (payload?.agent?.id === sid) {
      nativeRequest.resolve()
      await allowNativeAppend.promise
    }
    return next()
  })
  const maintained = agent.runMaintenance(async () => {
    enteredMaintenance.resolve()
    await maintenance.promise
  })
  t.after(() => {
    maintenance.resolve()
    allowNativeAppend.resolve()
    ledger.release()
    ledger.restore()
    host.holdGate.resolve()
    off()
  })
  await enteredMaintenance.promise

  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()
  await withTimeout(ledger.pausedEntered, 5000, 'ledger not reached')

  // End maintenance so DSH enters pre-step and claims provisional ownership, then pause at agent/request
  // before DSH appends native user/message.
  maintenance.resolve()
  await maintained
  await withTimeout(nativeRequest.promise, 5000, 'native request not reached')
  assert.equal(countNativeUser(agent, rid), 0, 'native user/message append must still be gated')
  assert.equal(host.rt.findRoomLedgerRpc(room.id, rid).found, false, 'pre-step already took provisional ownership')

  // Release the ledger write and wait >2s while DSH is still paused at agent/request:
  // ownership MUST NOT flip back to ledger on a fixed timeout.
  ledger.release()
  await delay(2300)
  assert.equal(countNativeUser(agent, rid), 0, 'native user/message is still gated after >2s')
  assert.equal(host.rt.findRoomLedgerRpc(room.id, rid).found, false, 'fixed timeout must not flip DSH-claimed ownership back to ledger')

  // Now allow DSH to proceed and commit its native user/message.
  allowNativeAppend.resolve()
  await agent.whenIdle()
  host.holdGate.resolve()
  await settle(
    () => streamPrompts.some(entry => entry.purpose === undefined && entry.lastUserText.includes(text)) && !host.rt.roomActive(room.id),
    5000,
    'original room round should settle',
  )
  assert.equal(await host.root.sessions.flush(agent.session), true)
  await host.rt.ledger.flush()
  await host.rt.save()

  // Restart from a fresh persisted disk snapshot and assert raw store state BEFORE projection.
  const resumedSnap = host.snapshotCrashDisk()
  await host.dispose()
  const resumed = await createRealDshWebHost(t, { baseDir: resumedSnap })
  const evidence = await resumed.rt.readSessionEvidence(sid, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(evidence.status, 'ok')
  const nativeCount = evidence.events.filter(ev => ev.type === 'user/message' && ev.data.source?.rpcId === rid).length
  const ledgerLookup = resumed.rt.findRoomLedgerRpc(room.id, rid)
  const rawBook = resumed.rt.ledger.records(`group-${room.id}`)
  const originalLedgerRow = rawBook.find(rec => rec.rpcId === rid && rec.event === undefined)
  assert.ok(originalLedgerRow, 'write-ahead ledger row should exist in raw book before supersede')
  const supersedeCount = rawBook.filter(rec => rec.event === 'supersede' && rec.targetSeq === originalLedgerRow.seq).length
  const published = (await resumed.postBot('room-chat', { roomId: room.id })).body.value.items
    .filter(it => it.kind === 'user' && it.requestId === rid)

  assert.equal(nativeCount, 1, 'DSH native session must have exactly 1 user/message on disk')
  assert.equal(ledgerLookup.found, false, 'ledger row must not remain active after DSH committed')
  assert.equal(ledgerLookup.persisted, false, 'ledger row must not remain persisted-active after DSH committed')
  assert.equal(supersedeCount, 1, 'late native user/message must persist a supersede control record on disk')
  assert.equal(nativeCount + Number(ledgerLookup.persisted), 1, 'disk must retain strictly one active commit')
  assert.equal(published.length, 1, 'room-chat must project exactly 1 user row')
  assert.equal(published[0].durable, true)
  assert.equal(streamPrompts.filter(entry => entry.purpose === undefined && entry.lastUserText.includes(text)).length, 1, 'member execution must run strictly once')
})

test('PR #3128 R6 P1-2: crash after ledger write before callIn preserves targeted @Writer dispatch across HTTP retry and direct DSH wake', async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const promptText = options => (options.messages ?? []).filter(m => m.role === 'user').map(textOf).join('\n')
  const countNativeUser = (targetAgent, targetRid) => targetAgent.session.snapshotEvents()
    .filter(ev => ev.type === 'user/message' && ev.data.source?.rpcId === targetRid).length

  const originalStreams = []
  const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t, (options) => {
    originalStreams.push({ sid: options.sessionId, text: promptText(options) })
  })
  const rid = randomUUID()
  const marker = `TARGET-R6-${randomUUID()}`
  const text = `@${writer.name} ${marker}`
  const ledger = interceptRoomLedgerWrite(host.rt, room.id, rid)
  const beforeRemove = Promise.withResolvers()
  const origRemove = agent.inbox.remove
  const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } })
  agent.inbox.remove = function (id) {
    if (id === message.id) {
      assert.equal(host.rt.findRoomLedgerRpc(room.id, rid).persisted, true)
      assert.equal(round.slots.some(s => s.id === writer.id), false, 'crash must precede scheduling Writer')
      beforeRemove.resolve(host.snapshotCrashDisk())
    }
    return origRemove.call(this, id)
  }
  t.after(() => {
    ledger.release()
    ledger.restore()
    agent.inbox.remove = origRemove
  })
  agent.inbox.append('next-turn', message)
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()
  await withTimeout(ledger.pausedEntered, 5000, 'ledger not reached')
  ledger.release()
  const crashDir = await withTimeout(beforeRemove.promise, 5000, 'before removal not reached')

  // Fork BEFORE starting either recovery host so both paths start from the exact same disk cut.
  const directDir = mkdtempSync(join(tmpdir(), 'ds-bot-r6-p1-2-direct-'))
  tempDirs.push(directDir)
  cpSync(crashDir, directDir, { recursive: true })

  // Recovery Path A: HTTP same-ID retry followed by an unrelated non-@ message.
  const resumedStreams = []
  const restarted = await createRealDshWebHost(t, {
    baseDir: crashDir,
    onStream: options => resumedStreams.push({ sid: options.sessionId, text: promptText(options) }),
  })
  const state = await restarted.rt.readSessionEvidence(sid, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(state.status, 'ok')
  assert.equal(reconstructedDiskInbox(state.events).some(m => m.id === message.id), true, 'snapshot A must contain the unconsumed inbox item')
  assert.equal(state.events.filter(ev => ev.type === 'user/message' && ev.data.source?.rpcId === rid).length, 0)

  assert.deepEqual(
    (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  const { agent: recovered } = await restarted.root.sessionController.resolveAgent(sid)
  await recovered.whenIdle()
  await settle(
    () => restarted.rt.roomOf(room.id).sessions?.[writer.id] !== undefined && !restarted.rt.roomActive(room.id),
    5000,
    'retry should dispatch and settle recovered round',
  )

  const newRid = randomUUID()
  const newText = `UNRELATED-R6-${randomUUID()}`
  assert.deepEqual(
    (await restarted.postBot('send', { sessionId: room.id, requestId: newRid, text: newText })).body,
    { ok: true, value: true },
  )
  await recovered.whenIdle()
  await settle(
    () => resumedStreams.some(s => s.text.includes(newText)) && !restarted.rt.roomActive(room.id),
    5000,
    'new round should settle',
  )

  const countSessionPromptsWith = async (targetHost, targetSid, needle) => {
    const { agent: memberAgent } = await targetHost.root.sessionController.resolveAgent(targetSid)
    await memberAgent.whenIdle()
    return memberAgent.session.snapshotEvents()
      .filter(ev => ev.type === 'user/message' && textOf(ev.data).includes(needle)).length
  }

  const writerSid = restarted.rt.roomOf(room.id).sessions?.[writer.id]
  const recoveredRows = (await restarted.postBot('room-chat', { roomId: room.id })).body.value.items
    .filter(item => item.kind === 'user' && item.requestId === rid)
  assert.equal(recoveredRows.length, 1)
  assert.equal(recoveredRows[0].durable, true)
  assert.equal(countNativeUser(recovered, rid), 0, 'no DSH replay when ledger owns the message')
  assert.equal([...recovered.inbox.nextStep, ...recovered.inbox.nextTurn].some(m => m.id === message.id), false)
  assert.ok(writerSid, 'HTTP retry recovery must create and dispatch Writer room session')
  assert.equal(
    await countSessionPromptsWith(restarted, writerSid, marker),
    1,
    'HTTP retry recovery must dispatch targeted @Writer exactly once',
  )
  await restarted.dispose()

  // Uninterrupted control on the original host.
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'original uninterrupted round should settle')
  assert.equal(round.slots.filter(s => s.id === writer.id && s.status === 'posted' && s.note === 'the user mentioned you').length, 1)
  const originalWriterSid = host.rt.roomOf(room.id).sessions?.[writer.id]
  assert.ok(originalWriterSid)
  assert.equal(await countSessionPromptsWith(host, originalWriterSid, marker), 1)
  await host.dispose()

  // Recovery Path B: Direct DSH wake without HTTP send retry.
  const directStreams = []
  const direct = await createRealDshWebHost(t, {
    baseDir: directDir,
    onStream: options => directStreams.push({ sid: options.sessionId, text: promptText(options) }),
  })
  const directState = await direct.rt.readSessionEvidence(sid, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(directState.status, 'ok')
  assert.equal(reconstructedDiskInbox(directState.events).some(m => m.id === message.id), true, 'snapshot B must contain the unconsumed inbox item')
  const { agent: directAgent } = await direct.root.sessionController.resolveAgent(sid)
  assert.equal([...directAgent.inbox.nextStep, ...directAgent.inbox.nextTurn].some(m => m.id === message.id), false, 'agent/created prunes the original snapshot item')
  await settle(
    () => direct.rt.roomOf(room.id).sessions?.[writer.id] !== undefined && !direct.rt.roomActive(room.id),
    5000,
    'recovered direct wake dispatch should settle',
  )

  const directRid = randomUUID()
  const directText = `DIRECT-R6-${randomUUID()}`
  directAgent.followup(createUserMessage({ content: [{ type: 'text', text: directText }], source: { kind: 'user', rpcId: directRid } }))
  await directAgent.whenIdle()
  await settle(
    () => directStreams.some(s => s.text.includes(directText)) && !direct.rt.roomActive(room.id),
    5000,
    'direct wake round should settle',
  )

  assert.equal(countNativeUser(directAgent, rid), 0)
  assert.equal(countNativeUser(directAgent, directRid), 1)
  const directItems = (await direct.postBot('room-chat', { roomId: room.id })).body.value.items
    .filter(it => it.kind === 'user' && it.requestId === rid)
  assert.equal(directItems.length, 1)
  assert.equal(directItems[0].durable, true)
  const directWriterSid = direct.rt.roomOf(room.id).sessions?.[writer.id]
  assert.deepEqual([!!originalWriterSid, !!writerSid, !!directWriterSid], [true, true, true], 'all three paths must dispatch targeted @Writer')
  assert.equal(
    await countSessionPromptsWith(direct, directWriterSid, marker),
    1,
    'direct DSH wake recovery must dispatch targeted @Writer exactly once',
  )
})

test('PR #3128 R6 P2: pre-step stripping stale committed nextTurn head re-wakes fresh queued nextTurn input without stranding', async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const countNativeUser = (targetAgent, targetRid) => targetAgent.session.snapshotEvents()
    .filter(ev => ev.type === 'user/message' && ev.data.source?.rpcId === targetRid).length

  const { host, room, sid, agent, round } = await setupActiveGroupForR6(t)
  const staleRid = randomUUID()
  const stale = createUserMessage({ content: [{ type: 'text', text: `COMMITTED-R6-${randomUUID()}` }], source: { kind: 'user', rpcId: staleRid } })
  agent.inbox.append('next-turn', stale)
  round.nudge()
  await settle(
    () => host.rt.findRoomLedgerRpc(room.id, staleRid).persisted && !agent.inbox.nextTurn.some(m => m.id === stale.id),
    5000,
    'first committed ledger handoff',
  )
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'original round should settle')
  await agent.whenIdle()

  const observed = []
  const off = host.root.on('agent/pre-step', (payload, next) => {
    if (payload.agent.id === sid) observed.push(payload.messages.map(m => m.source?.rpcId))
    return next()
  }, true)
  t.after(off)

  // Replay residual stale committed item to nextTurn head, then wake with a fresh nextTurn message.
  agent.inbox.append('next-turn', stale)
  const freshRid = randomUUID()
  agent.followup(createUserMessage({ content: [{ type: 'text', text: `FRESH-R6-${randomUUID()}` }], source: { kind: 'user', rpcId: freshRid } }))
  await agent.whenIdle()
  assert.equal(observed[0]?.includes(staleRid), true, 'pre-step must have seen the stale head first')
  assert.equal(countNativeUser(agent, staleRid), 0, 'stale committed item must never land as native user/message')
  assert.equal(countNativeUser(agent, freshRid), 1, 'fresh queued input must execute immediately on the first wake before agent goes idle')
  assert.equal(agent.inbox.nextTurn.some(m => m.source?.rpcId === freshRid), false, 'fresh input must not remain stranded in nextTurn')
  await settle(() => !host.rt.roomActive(room.id), 5000, 'room round for fresh input should settle')
})

test('PR #3128 R7 P1-1: crash after member admission was flushed but before onDelivered persisted dispatched must not execute the same invite twice', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `ADMITTED-R7-${randomUUID()}`
  const text = `@${writer.name} ${marker}`
  const admitted = Promise.withResolvers()
  const release = Promise.withResolvers()
  const origDeliver = host.rt.deliver
  let latched = false
  host.rt.deliver = async function (args) {
    const result = await origDeliver.call(this, args)
    if (!latched && args.roomId === room.id && args.toId === writer.id && args.role === 'room' && args.text.includes(marker)) {
      latched = true
      try {
        const writerSid = args.sessionId
        const { agent: member } = await host.root.sessionController.resolveAgent(writerSid)
        await settle(
          () => member.session.snapshotEvents().some(ev => ev.type === 'user/message' && textOf(ev.data).includes(marker)),
          5000,
          'target native member receipt',
        )
        await member.whenIdle()
        assert.equal(await host.root.sessions.flush(member.session), true)
        await host.rt.save()
        const raw = host.rt.ledger.records(`group-${room.id}`)
        const target = raw.find(rec => rec.rpcId === rid && rec.event === undefined)
        assert.equal(target?.dispatch, 'pending')
        assert.equal(raw.some(rec => rec.event === 'dispatched' && rec.targetSeq === target.seq && rec.botId === writer.id), false)
        const expectedKey = `room-ledger:${room.id}:${target.seq}:${writer.id}`
        assert.equal(args.exchangeId, expectedKey, 'ledger user invite must derive deterministic exchangeId')
        assert.equal(args.idempotencyKey, expectedKey, 'ledger user invite must derive deterministic idempotencyKey')
        admitted.resolve({ writerSid, targetSeq: target.seq, expectedKey, snapshot: host.snapshotCrashDisk() })
      } catch (error) {
        admitted.reject(error)
      }
      await release.promise
    }
    return result
  }
  t.after(() => {
    release.resolve()
    host.rt.deliver = origDeliver
  })

  agent.inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } }))
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()
  const { writerSid, targetSeq, expectedKey, snapshot } = await withTimeout(
    admitted.promise,
    5000,
    'writer delivery boundary not reached',
  )
  release.resolve()
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'original host round should settle')
  await host.dispose()

  // Fork the exact pre-onDelivered crash snapshot to verify both HTTP same-ID retry and direct DSH wake.
  const directDir = mkdtempSync(join(tmpdir(), 'ds-bot-r7-p1-1-direct-'))
  tempDirs.push(directDir)
  cpSync(snapshot, directDir, { recursive: true })

  const receiptsOf = events => events.filter(ev => ev.type === 'user/message' && textOf(ev.data).includes(marker))

  // Path A: HTTP same-ID retry on restarted host.
  const restored = await createRealDshWebHost(t, { baseDir: snapshot })
  const beforeEvidence = await restored.rt.readSessionEvidence(writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(beforeEvidence.status, 'ok')
  const beforeReceipts = receiptsOf(beforeEvidence.events)
  assert.equal(beforeReceipts.length, 1, 'crash snapshot must already have 1 durable member execution')
  assert.equal(beforeReceipts[0].data?.source?.exchangeId, expectedKey)
  assert.equal(beforeReceipts[0].data?.source?.idempotencyKey, expectedKey)
  assert.deepEqual(beforeReceipts[0].data?.source?.ledgerDispatchSeqs, [targetSeq])
  assert.ok(beforeEvidence.events.some(ev => ev.seq > beforeReceipts[0].seq && ev.type === 'assistant/message'))

  const persistedRow = restored.rt.findRoomLedgerRpc(room.id, rid)
  assert.equal(persistedRow.persisted, true)
  assert.equal(persistedRow.record.dispatch, 'pending')
  assert.equal(
    restored.rt.ledger.records(`group-${room.id}`).some(rec => rec.event === 'dispatched' && rec.targetSeq === targetSeq),
    false,
  )

  assert.deepEqual(
    (await restored.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  await settle(() => !restored.rt.roomActive(room.id), 5000, 'recovery round should stay idle or finish')
  const { agent: targetAfterRetry } = await restored.root.sessionController.resolveAgent(writerSid)
  await targetAfterRetry.whenIdle()
  assert.equal(await restored.root.sessions.flush(targetAfterRetry.session), true)
  await restored.rt.ledger.flush()

  const afterRetry = await restored.rt.readSessionEvidence(writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(afterRetry.status, 'ok')
  const seenAfterRetry = receiptsOf(afterRetry.events)
  const repliesAfterRetry = afterRetry.events.filter(ev => ev.seq > beforeReceipts[0].seq && ev.type === 'assistant/message')
  assert.equal(seenAfterRetry.length, 1, 'HTTP retry must not repeat a member execution already on disk')
  assert.equal(repliesAfterRetry.length, 1, 'Writer must still have strictly 1 assistant reply')
  assert.equal(
    restored.rt.ledger.records(`group-${room.id}`).some(rec => rec.event === 'dispatched' && rec.targetSeq === targetSeq && rec.botId === writer.id),
    true,
    'recovery must backfill the missing dispatched marker on disk',
  )
  await restored.dispose()

  // Path B: Direct DSH room hydration (`agent/created`) without HTTP retry.
  const direct = await createRealDshWebHost(t, { baseDir: directDir })
  const { agent: directRoomAgent } = await direct.root.sessionController.resolveAgent(sid)
  await directRoomAgent.whenIdle()
  await settle(() => !direct.rt.roomActive(room.id), 5000, 'direct wake recovery should settle')
  const { agent: directWriter } = await direct.root.sessionController.resolveAgent(writerSid)
  await directWriter.whenIdle()
  assert.equal(await direct.root.sessions.flush(directWriter.session), true)
  const afterDirect = await direct.rt.readSessionEvidence(writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(afterDirect.status, 'ok')
  assert.equal(receiptsOf(afterDirect.events).length, 1, 'direct DSH wake must not repeat a member execution already on disk')
  assert.equal(
    direct.rt.ledger.records(`group-${room.id}`).some(rec => rec.event === 'dispatched' && rec.targetSeq === targetSeq && rec.botId === writer.id),
    true,
    'direct wake recovery must backfill the missing dispatched marker on disk',
  )
})

test('PR #3128 R7 P1-2: stop-room-work durably cancels waiting ledger-owned invite and same-ID retry or cold restart must not revive it', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, sid, agent, round, chief } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `CANCELLED-R7-${randomUUID()}`
  const text = `@${chief.name} ${marker}`

  agent.inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } }))
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()
  await settle(() => {
    const hit = host.rt.findRoomLedgerRpc(room.id, rid)
    return hit.persisted && round.slots.some(s => s.id === chief.id && s.status === 'waiting' && s.ledgerDispatchSeqs?.has(hit.record.seq))
  }, 5000, 'a ledger-owned invite waits behind the running admin')

  const targetSeq = host.rt.findRoomLedgerRpc(room.id, rid).record.seq
  const adminSid = host.rt.roomOf(room.id).sessions[chief.id]
  const { agent: member } = await host.root.sessionController.resolveAgent(adminSid)
  const countMemberReceipts = targetAgent => targetAgent.session.snapshotEvents()
    .filter(ev => ev.type === 'user/message' && textOf(ev.data).includes(marker)).length
  assert.equal(countMemberReceipts(member), 0)

  const stopped = await host.postBot('stop-room-work', { roomId: room.id })
  assert.deepEqual(stopped.body, { ok: true, value: true })
  await settle(() => !host.rt.roomActive(room.id), 5000, 'stop must close active round')
  assert.equal(
    host.rt.ledger.records(`group-${room.id}`).some(rec => rec.event === 'dispatched' && rec.targetSeq === targetSeq && rec.all === true && rec.cancelled === true),
    true,
    'stop-room-work must durably persist cancelled control record before returning',
  )
  assert.equal(countMemberReceipts(member), 0)

  // Same-ID retry on the same host must ack receipt without reviving stopped work.
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  await settle(() => !host.rt.roomActive(room.id), 5000, 'retry should not revive stopped work')
  await member.whenIdle()
  assert.equal(countMemberReceipts(member), 0, 'same-ID retry must not restart work the user stopped')

  // Cold restart from disk: neither direct wake nor same-ID retry may revive the stopped invite.
  assert.equal(await host.root.sessions.flush(member.session), true)
  await host.rt.save()
  const coldSnap = host.snapshotCrashDisk()
  await host.dispose()
  const restarted = await createRealDshWebHost(t, { baseDir: coldSnap })
  const { agent: coldRoom } = await restarted.root.sessionController.resolveAgent(sid)
  await coldRoom.whenIdle()
  assert.deepEqual(
    (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  await settle(() => !restarted.rt.roomActive(room.id), 5000, 'cold restart retry must not revive stopped work')
  const { agent: coldMember } = await restarted.root.sessionController.resolveAgent(adminSid)
  await coldMember.whenIdle()
  assert.equal(countMemberReceipts(coldMember), 0, 'cold restart must respect persisted cancelled marker')
})

test('PR #3128 R8 P1-1a: stop-room-work blocks an in-flight ledger invite paused in async deliver admission before enqueue and skips onDelivered', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, agent, round, writer } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `STOPPED-AT-ADMISSION-R8-${randomUUID()}`
  const text = `@${writer.name} ${marker}`

  const atAdmission = Promise.withResolvers()
  const proceed = Promise.withResolvers()
  const origDeliver = host.rt.deliver
  const origEnsure = host.rt.ensureCapabilities
  let writerSid
  host.rt.deliver = async function (args) {
    if (args.role === 'room' && args.roomId === room.id && args.toId === writer.id && args.text.includes(marker) && writerSid === undefined) {
      writerSid = args.sessionId
      host.rt.ensureCapabilities = async function (sid, ...rest) {
        if (sid === writerSid) {
          host.rt.ensureCapabilities = origEnsure
          atAdmission.resolve()
          await proceed.promise
        }
        return origEnsure.call(this, sid, ...rest)
      }
    }
    return origDeliver.call(this, args)
  }
  t.after(() => {
    proceed.resolve()
    host.rt.deliver = origDeliver
    host.rt.ensureCapabilities = origEnsure
  })

  agent.inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } }))
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()

  await withTimeout(
    atAdmission.promise,
    5000,
    'delivery must reach async capability admission before stop',
  )

  const { agent: target } = await host.root.sessionController.resolveAgent(writerSid)
  const countTargetReceipts = () => target.session.snapshotEvents()
    .filter(ev => ev.type === 'user/message' && textOf(ev.data).includes(marker)).length
  assert.equal(countTargetReceipts(), 0)
  assert.equal(target.status, 'idle')

  const seq = host.rt.findRoomLedgerRpc(room.id, rid).record.seq
  const stopped = await host.postBot('stop-room-work', { roomId: room.id })
  assert.deepEqual(stopped.body, { ok: true, value: true })

  const book = `group-${room.id}`
  const tombstone = host.rt.ledger.records(book).find(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.all === true && rec.cancelled === true)
  assert.ok(tombstone && host.rt.ledger.isPersisted(book, tombstone), 'stop-room-work must persist cancelled control record before returning')
  assert.equal(countTargetReceipts(), 0, 'target must not execute before stop returns')

  // Release the paused delivery without retrying or sending any new message.
  proceed.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'stopped round must settle')
  await target.whenIdle()
  assert.equal(await host.root.sessions.flush(target.session), true)

  assert.equal(countTargetReceipts(), 0, 'blocked delivery must never enqueue a member user/message after stop')
  assert.equal(
    host.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id && rec.cancelled !== true),
    false,
    'blocked delivery must never run onDelivered side effects',
  )
})

test('PR #3128 R8 P1-1b: stop-room-work cancels a parked member inbox recovery wake before waking and prunes the cancelled inbox entry', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, agent, round, writer } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `PARKED-STOP-R8-${randomUUID()}`
  const text = `@${writer.name} ${marker}`

  const diskCut = Promise.withResolvers()
  const release = Promise.withResolvers()
  const maintained = Promise.withResolvers()
  const origDeliver = host.rt.deliver
  let intercepted = false
  host.rt.deliver = async function (args) {
    if (intercepted || args.roomId !== room.id || args.toId !== writer.id || args.role !== 'room' || !args.text.includes(marker)) {
      return origDeliver.call(this, args)
    }
    intercepted = true
    try {
      const writerSid = args.sessionId
      const { agent: member } = await host.root.sessionController.resolveAgent(writerSid)
      assert.equal(member.status, 'idle')
      const gate = member.runMaintenance(() => maintained.promise)
      await origDeliver.call(this, args)
      assert.equal(member.session.snapshotEvents().filter(e => e.type === 'user/message' && textOf(e.data).includes(marker)).length, 0)
      assert.equal(member.inbox.nextTurn.filter(e => textOf(e).includes(marker)).length, 1)
      assert.equal(await host.root.sessions.flush(member.session), true)
      await host.rt.save()
      diskCut.resolve({ snapshot: host.snapshotCrashDisk(), writerSid, key: args.idempotencyKey })
      await release.promise
      maintained.resolve()
      await gate
      return args.exchangeId
    } catch (error) {
      diskCut.reject(error)
      throw error
    }
  }
  t.after(() => {
    release.resolve()
    maintained.resolve()
    host.rt.deliver = origDeliver
  })

  agent.inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } }))
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()
  const { snapshot, writerSid, key } = await withTimeout(
    diskCut.promise,
    5000,
    'parked inbox snapshot not reached',
  )
  release.resolve()
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'original host round should settle')
  await host.dispose()

  // Restart from the parked inbox-only snapshot, pause queued-recovery wake inside ensureCapabilities,
  // invoke stop-room-work, then release recovery wake: member must NOT wake and inbox entry must be pruned.
  const restored = await createRealDshWebHost(t, { baseDir: snapshot })
  const beforeDisk = await restored.rt.readSessionEvidence(writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(beforeDisk.status, 'ok')
  assert.equal(replayDiskInboxMessages(beforeDisk.events).filter(m => m.source?.idempotencyKey === key).length, 1)
  assert.equal(beforeDisk.events.filter(e => e.type === 'user/message' && e.data.source?.idempotencyKey === key).length, 0)

  const book = `group-${room.id}`
  const seq = restored.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
  const wakePaused = Promise.withResolvers()
  const releaseWake = Promise.withResolvers()
  const restoredEnsure = restored.rt.ensureCapabilities
  restored.rt.ensureCapabilities = async function (sid, ...rest) {
    if (sid === writerSid) {
      restored.rt.ensureCapabilities = restoredEnsure
      wakePaused.resolve()
      await releaseWake.promise
    }
    return restoredEnsure.call(this, sid, ...rest)
  }
  t.after(() => {
    releaseWake.resolve()
    restored.rt.ensureCapabilities = restoredEnsure
  })

  const retryPromise = restored.postBot('send', { sessionId: room.id, requestId: rid, text })
  await withTimeout(
    wakePaused.promise,
    5000,
    'queued recovery wake must pause in ensureCapabilities',
  )

  const stopped = await restored.postBot('stop-room-work', { roomId: room.id })
  assert.deepEqual(stopped.body, { ok: true, value: true })
  const tombstone = restored.rt.ledger.records(book).find(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.all === true && rec.cancelled === true)
  assert.ok(tombstone && restored.rt.ledger.isPersisted(book, tombstone), 'stop-room-work must persist cancelled tombstone')

  releaseWake.resolve()
  assert.deepEqual((await retryPromise).body, { ok: true, value: true })
  await settle(() => !restored.rt.roomActive(room.id), 5000, 'stopped recovery must remain idle')

  const { agent: target } = await restored.root.sessionController.resolveAgent(writerSid)
  await target.whenIdle()
  assert.equal(await restored.root.sessions.flush(target.session), true)
  const receipts = target.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data.source?.idempotencyKey === key)
  const remainingInbox = [...target.inbox.nextTurn, ...target.inbox.nextStep].filter(m => m.source?.idempotencyKey === key)
  assert.equal(receipts.length, 0, 'cancelled parked inbox entry must never wake or execute')
  assert.equal(remainingInbox.length, 0, 'cancelled parked inbox entry must be pruned from member inbox')
  assert.equal(
    restored.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id && rec.cancelled !== true),
    false,
    'cancelled queued recovery must not write non-cancelled dispatched marker',
  )
})

test('PR #3128 R8 P1-2: transient EIO on member receipt evidence fails closed as unknown, backfills after recovery, enforces live shouldEnqueue dedup, and executes once when truly unreceived', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, agent, round, writer } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `EIO-CONSUMED-R8-${randomUUID()}`
  const text = `@${writer.name} ${marker}`
  const receiptsOf = events => events.filter(e => e.type === 'user/message' && textOf(e.data).includes(marker))

  // Capture BOTH:
  // 1) `unreceivedSnapshot`: ledger persisted `dispatch: 'pending'` BEFORE writer ever received the invite
  // 2) `consumedSnapshot`: writer executed & flushed on disk BEFORE `onDelivered` wrote `dispatched`
  const unreceivedCut = Promise.withResolvers()
  const consumedCut = Promise.withResolvers()
  const release = Promise.withResolvers()
  const origDeliver = host.rt.deliver
  let intercepted = false
  host.rt.deliver = async function (args) {
    if (!intercepted && args.roomId === room.id && args.toId === writer.id && args.role === 'room' && args.text.includes(marker)) {
      intercepted = true
      const writerSid = args.sessionId
      await host.rt.save()
      unreceivedCut.resolve({ snapshot: host.snapshotCrashDisk(), writerSid, key: args.idempotencyKey })
      const result = await origDeliver.call(this, args)
      try {
        const { agent: member } = await host.root.sessionController.resolveAgent(writerSid)
        await settle(() => receiptsOf(member.session.snapshotEvents()).length === 1, 5000, 'writer receipt')
        await member.whenIdle()
        assert.equal(await host.root.sessions.flush(member.session), true)
        await host.rt.save()
        consumedCut.resolve({ snapshot: host.snapshotCrashDisk(), writerSid, key: args.idempotencyKey })
      } catch (error) {
        consumedCut.reject(error)
      }
      await release.promise
      return result
    }
    return origDeliver.call(this, args)
  }
  t.after(() => {
    release.resolve()
    host.rt.deliver = origDeliver
  })

  agent.inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } }))
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()

  const unreceived = await withTimeout(
    unreceivedCut.promise,
    5000,
    'unreceived snapshot not reached',
  )
  const consumed = await withTimeout(
    consumedCut.promise,
    5000,
    'consumed snapshot not reached',
  )
  release.resolve()
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'original host round should settle')
  await host.dispose()

  // Fork `consumed.snapshot` so we can also test defense-in-depth `shouldEnqueue(agent)` live dedup.
  const defenseDir = mkdtempSync(join(tmpdir(), 'ds-bot-r8-p1-2-defense-'))
  tempDirs.push(defenseDir)
  cpSync(consumed.snapshot, defenseDir, { recursive: true })

  // Part A: Consumed on disk + transient EIO -> fail closed (`unknown`, ledger stays pending, count stays 1)
  //         -> clear EIO -> re-check backfills `dispatched` and count stays strictly 1.
  const restored = await createRealDshWebHost(t, { baseDir: consumed.snapshot })
  const book = `group-${room.id}`
  const seq = restored.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
  assert.equal(restored.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq), false)
  assert.equal(restored.root.get('agents')?.get(consumed.writerSid), undefined)

  const origRead = restored.rt.readSessionEvidence
  const origQuery = restored.rt.queryDeliveryStatus
  const ioErr = Object.assign(new Error('transient member evidence EIO'), { code: 'EIO' })
  let readErrors = 0
  let queryErrors = 0
  restored.rt.readSessionEvidence = async (sid, ...rest) => (
    sid === consumed.writerSid ? (++readErrors, { status: 'error', error: ioErr }) : origRead(sid, ...rest)
  )
  restored.rt.queryDeliveryStatus = async (sid, ...rest) => {
    if (sid === consumed.writerSid) { ++queryErrors; throw ioErr }
    return origQuery(sid, ...rest)
  }
  t.after(() => {
    restored.rt.readSessionEvidence = origRead
    restored.rt.queryDeliveryStatus = origQuery
  })

  assert.deepEqual(
    (await restored.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  await settle(() => !restored.rt.roomActive(room.id), 5000, 'EIO retry should not start duplicate work')
  assert.ok(readErrors > 0 && queryErrors > 0, 'both member evidence readers must have been attempted')
  assert.equal(
    restored.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq),
    false,
    'unknown evidence must keep ledger dispatch pending without writing dispatched',
  )
  assert.equal(restored.root.get('agents')?.get(consumed.writerSid), undefined, 'EIO retry must not hydrate or enqueue onto member')

  // Clear EIO -> next reconciliation must backfill `dispatched` without executing a second time.
  restored.rt.readSessionEvidence = origRead
  restored.rt.queryDeliveryStatus = origQuery
  assert.deepEqual(
    (await restored.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  await settle(
    () => restored.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id)
      && !restored.rt.roomActive(room.id),
    5000,
    'post-EIO reconciliation should backfill dispatched and settle',
  )
  assert.equal(
    restored.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id),
    true,
    'after EIO clears, recovery must backfill dispatched on disk',
  )
  const { agent: targetAfterBackfill } = await restored.root.sessionController.resolveAgent(consumed.writerSid)
  await targetAfterBackfill.whenIdle()
  assert.equal(await restored.root.sessions.flush(targetAfterBackfill.session), true)
  const finalConsumed = receiptsOf(targetAfterBackfill.session.snapshotEvents())
  assert.equal(finalConsumed.length, 1, 'member user/message must stay strictly 1 after EIO and recovery backfill')
  assert.deepEqual(finalConsumed.map(e => e.data.source.idempotencyKey), [consumed.key])
  await restored.dispose()

  // Part B: Control case — genuinely UNRECEIVED on disk: EIO defers (0 receipts, pending),
  //         clearing EIO dispatches and executes strictly ONCE (1 receipt, dispatched).
  const unreceivedHost = await createRealDshWebHost(t, { baseDir: unreceived.snapshot })
  const unreceivedSeq = unreceivedHost.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
  const origUnrecvRead = unreceivedHost.rt.readSessionEvidence
  const origUnrecvQuery = unreceivedHost.rt.queryDeliveryStatus
  unreceivedHost.rt.readSessionEvidence = async (sid, ...rest) => (
    sid === unreceived.writerSid ? { status: 'error', error: ioErr } : origUnrecvRead(sid, ...rest)
  )
  unreceivedHost.rt.queryDeliveryStatus = async (sid, ...rest) => {
    if (sid === unreceived.writerSid) throw ioErr
    return origUnrecvQuery(sid, ...rest)
  }
  t.after(() => {
    unreceivedHost.rt.readSessionEvidence = origUnrecvRead
    unreceivedHost.rt.queryDeliveryStatus = origUnrecvQuery
  })

  assert.deepEqual(
    (await unreceivedHost.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  await settle(() => !unreceivedHost.rt.roomActive(room.id), 5000, 'EIO on unreceived should defer')
  assert.equal(
    unreceivedHost.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === unreceivedSeq),
    false,
    'unreceived invite must stay pending while EIO blocks verification',
  )

  unreceivedHost.rt.readSessionEvidence = origUnrecvRead
  unreceivedHost.rt.queryDeliveryStatus = origUnrecvQuery
  assert.deepEqual(
    (await unreceivedHost.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  await settle(
    () => unreceivedHost.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === unreceivedSeq && rec.botId === writer.id)
      && !unreceivedHost.rt.roomActive(room.id),
    5000,
    'recovery after EIO clears should run once, mark dispatched, and settle',
  )
  const { agent: unrecvTarget } = await unreceivedHost.root.sessionController.resolveAgent(unreceived.writerSid)
  await unrecvTarget.whenIdle()
  assert.equal(await unreceivedHost.root.sessions.flush(unrecvTarget.session), true)
  const unrecvReceipts = receiptsOf(unrecvTarget.session.snapshotEvents())
  assert.equal(unrecvReceipts.length, 1, 'genuinely unreceived invite must execute strictly once after EIO clears')
  assert.equal(
    unreceivedHost.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === unreceivedSeq && rec.botId === writer.id),
    true,
    'genuinely unreceived invite must mark dispatched after executing once',
  )
  await unreceivedHost.dispose()

  // Part C: Defense-in-depth `shouldEnqueue(agent)` boundary — even if pre-checks falsely report `not_found`,
  //         resolving the live target agent inside `deliver` catches the existing stable key and blocks duplicate enqueue.
  const defenseHost = await createRealDshWebHost(t, { baseDir: defenseDir })
  const defenseSeq = defenseHost.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
  const origDefenseRead = defenseHost.rt.readSessionEvidence
  const origDefenseQuery = defenseHost.rt.queryDeliveryStatus
  defenseHost.rt.readSessionEvidence = async (sid, ...rest) => (
    sid === consumed.writerSid ? { status: 'not_found', events: [], persisted: true, source: 'persisted' } : origDefenseRead(sid, ...rest)
  )
  defenseHost.rt.queryDeliveryStatus = async (sid, ...rest) => (
    sid === consumed.writerSid ? { status: 'not_found', consumed: false } : origDefenseQuery(sid, ...rest)
  )
  t.after(() => {
    defenseHost.rt.readSessionEvidence = origDefenseRead
    defenseHost.rt.queryDeliveryStatus = origDefenseQuery
  })

  assert.deepEqual(
    (await defenseHost.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  await settle(() => !defenseHost.rt.roomActive(room.id), 5000, 'defense-in-depth round should settle without re-executing')
  const { agent: defenseTarget } = await defenseHost.root.sessionController.resolveAgent(consumed.writerSid)
  await defenseTarget.whenIdle()
  assert.equal(await defenseHost.root.sessions.flush(defenseTarget.session), true)
  assert.equal(
    receiptsOf(defenseTarget.session.snapshotEvents()).length,
    1,
    'shouldEnqueue live-agent boundary must block duplicate enqueue even if cold pre-check missed the receipt',
  )
  await settle(
    () => defenseHost.rt.ledger.records(book).some(rec => (
      rec.event === 'dispatched'
      && rec.targetSeq === defenseSeq
      && rec.botId === writer.id
      && defenseHost.rt.ledger.isPersisted(book, rec) === true
    )),
    5000,
    'shouldEnqueue live-agent dedup must backfill dispatched on disk',
  )
})

test('PR #3128 R9 P1-1: late already-queued recovery rechecks live inbox/events synchronously and never re-enqueues a parked item already consumed before deliver returns', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, agent, round, writer } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `LATE-ALREADY-QUEUED-R9-${randomUUID()}`
  const text = `@${writer.name} ${marker}`
  const receiptsByKey = (events, key) => (events ?? []).filter(e => e?.type === 'user/message' && e.data?.source?.idempotencyKey === key)
  const inboxItemsOf = target => [...(target.inbox?.nextStep ?? []), ...(target.inbox?.nextTurn ?? [])]

  const diskCut = Promise.withResolvers()
  const release = Promise.withResolvers()
  const maintained = Promise.withResolvers()
  const origDeliver = host.rt.deliver
  let intercepted = false
  host.rt.deliver = async function (args) {
    if (intercepted || args.roomId !== room.id || args.toId !== writer.id || args.role !== 'room' || !args.text.includes(marker)) {
      return origDeliver.call(this, args)
    }
    intercepted = true
    try {
      const writerSid = args.sessionId
      const key = args.idempotencyKey
      const { agent: member } = await host.root.sessionController.resolveAgent(writerSid)
      assert.equal(member.status, 'idle')
      const gate = member.runMaintenance(() => maintained.promise)
      const result = await origDeliver.call(this, args)
      assert.equal(await host.root.sessions.flush(member.session), true)
      assert.equal(receiptsByKey(member.session.snapshotEvents(), key).length, 0)
      assert.equal(inboxItemsOf(member).filter(m => m.source?.idempotencyKey === key).length, 1)
      await host.rt.save()
      diskCut.resolve({ snapshot: host.snapshotCrashDisk(), writerSid, key })
      await release.promise
      maintained.resolve()
      await gate
      return result
    } catch (error) {
      diskCut.reject(error)
      throw error
    }
  }
  t.after(() => {
    release.resolve()
    maintained.resolve()
    host.rt.deliver = origDeliver
  })

  agent.inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } }))
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()

  const { snapshot, writerSid, key } = await withTimeout(
    diskCut.promise,
    5000,
    'parked inbox snapshot not reached',
  )
  release.resolve()
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'original host round should settle')
  await host.rt.ledger.flush()
  await host.dispose()

  const restarted = await createRealDshWebHost(t, { baseDir: snapshot })
  const book = `group-${room.id}`
  const seq = restarted.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
  assert.equal(restarted.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq), false)
  assert.equal(restarted.root.get('agents')?.get(writerSid), undefined)

  const beforeDisk = await restarted.rt.readSessionEvidence(writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(beforeDisk.status, 'ok')
  assert.equal(beforeDisk.persisted, true)
  assert.equal(receiptsByKey(beforeDisk.events, key).length, 0)
  assert.equal(replayDiskInboxMessages(beforeDisk.events).filter(m => m.source?.idempotencyKey === key).length, 1)

  // Force cold pre-check to return a stale `not_found` so `deliver`'s `shouldEnqueue(agent)`
  // has to catch the live parked inbox entry and enter the late `already-queued` wake path.
  const origRead = restarted.rt.readSessionEvidence
  restarted.rt.readSessionEvidence = async (sid, ...rest) => (
    sid === writerSid && restarted.root.get('agents')?.get(sid) === undefined
      ? { status: 'not_found', events: [], persisted: true, source: 'persisted' }
      : origRead(sid, ...rest)
  )
  const restartedDeliver = restarted.rt.deliver
  const skipped = Promise.withResolvers()
  const resume = Promise.withResolvers()
  restarted.rt.deliver = async function (args) {
    if (args.roomId !== room.id || args.toId !== writer.id || args.idempotencyKey !== key) {
      return restartedDeliver.call(this, args)
    }
    let decision
    let target
    try {
      const result = await restartedDeliver.call(this, {
        ...args,
        shouldEnqueue: (liveAgent) => {
          target = liveAgent
          decision = args.shouldEnqueue(liveAgent)
          return decision
        },
      })
      assert.equal(decision, false, 'shouldEnqueue must block duplicate enqueue when parked item exists in live inbox')
      const parked = inboxItemsOf(target).filter(m => m.source?.idempotencyKey === key)
      assert.equal(parked.length, 1)
      assert.equal(target.status, 'idle')
      assert.equal(restarted.rt.dshCapabilities(target).idempotency, false)
      skipped.resolve({ target, parked: parked[0] })
      await resume.promise
      return result
    } catch (error) {
      skipped.reject(error)
      throw error
    }
  }
  t.after(() => {
    resume.resolve()
    restarted.rt.readSessionEvidence = origRead
    restarted.rt.deliver = restartedDeliver
  })

  assert.deepEqual(
    (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  const { target, parked } = await withTimeout(
    skipped.promise,
    5000,
    'deliver did not reach shouldEnqueue with parked item',
  )

  // While the recovery caller is suspended before `deliver` returns, an independent normal
  // DSH input wakes `target` and natively consumes the original parked inbox item.
  target.followup(createUserMessage({ content: [{ type: 'text', text: 'independent ordinary input' }], source: { kind: 'user' } }))
  await settle(() => receiptsByKey(target.session.snapshotEvents(), key).length === 1, 5000, 'native wake must consume parked item')
  await target.whenIdle()
  assert.equal(await restarted.root.sessions.flush(target.session), true)
  assert.equal(target.status, 'idle')
  assert.equal(inboxItemsOf(target).some(m => m.id === parked.id), false)
  const firstReceipt = receiptsByKey(target.session.snapshotEvents(), key)
  assert.equal(firstReceipt.length, 1)
  const originalSeq = firstReceipt[0].seq

  // Release the original recovery call (no retry, no new message): stale parked item must NOT re-enqueue.
  resume.resolve()
  await settle(() => !restarted.rt.roomActive(room.id), 5000, 'recovery round should finish')
  await target.whenIdle()
  assert.equal(await restarted.root.sessions.flush(target.session), true)
  await restarted.rt.ledger.flush()

  const liveReceipts = receiptsByKey(target.session.snapshotEvents(), key)
  assert.equal(liveReceipts.length, 1, 'live member receipts for stable key must remain strictly 1')
  assert.equal(liveReceipts[0].seq, originalSeq)
  assert.equal(
    restarted.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id && rec.cancelled !== true),
    true,
    'already-consumed late recovery must still backfill dispatched in ledger',
  )

  // Flush and cold-read twice from a fresh host: persisted events for the same stable key stay strictly 1.
  const snap1 = restarted.snapshotCrashDisk()
  const snap2 = restarted.snapshotCrashDisk()
  await restarted.dispose()
  const coldHost1 = await createRealDshWebHost(t, { baseDir: snap1 })
  assert.equal(coldHost1.root.get('agents')?.get(writerSid), undefined)
  const coldRead1 = await coldHost1.rt.readSessionEvidence(writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(coldRead1.status, 'ok')
  assert.equal(coldRead1.persisted, true)
  assert.equal(receiptsByKey(coldRead1.events, key).length, 1)
  assert.equal(receiptsByKey(coldRead1.events, key)[0].seq, originalSeq)
  await coldHost1.dispose()

  const coldHost2 = await createRealDshWebHost(t, { baseDir: snap2 })
  assert.equal(coldHost2.root.get('agents')?.get(writerSid), undefined)
  const coldRead2 = await coldHost2.rt.readSessionEvidence(writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(coldRead2.status, 'ok')
  assert.equal(coldRead2.persisted, true)
  assert.equal(receiptsByKey(coldRead2.events, key).length, 1)
  assert.equal(receiptsByKey(coldRead2.events, key)[0].seq, originalSeq)
})

test('PR #3128 R9 P1-2: transient EIO schedules single-flight per-room backoff self-recovery that dispatches unreceived once, backfills consumed once, and respects stop-room-work', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, agent, round, writer } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `AUTO-RETRY-EIO-R9-${randomUUID()}`
  const text = `@${writer.name} ${marker}`
  const receiptsByKey = (events, key) => (events ?? []).filter(e => e?.type === 'user/message' && e.data?.source?.idempotencyKey === key)

  const unreceivedCut = Promise.withResolvers()
  const consumedCut = Promise.withResolvers()
  const release = Promise.withResolvers()
  const origDeliver = host.rt.deliver
  let intercepted = false
  host.rt.deliver = async function (args) {
    if (!intercepted && args.roomId === room.id && args.toId === writer.id && args.role === 'room' && args.text.includes(marker)) {
      intercepted = true
      const writerSid = args.sessionId
      const key = args.idempotencyKey
      await host.rt.save()
      unreceivedCut.resolve({ snapshot: host.snapshotCrashDisk(), writerSid, key })
      const result = await origDeliver.call(this, args)
      try {
        const { agent: member } = await host.root.sessionController.resolveAgent(writerSid)
        await settle(() => receiptsByKey(member.session.snapshotEvents(), key).length === 1, 5000, 'writer receipt')
        await member.whenIdle()
        assert.equal(await host.root.sessions.flush(member.session), true)
        await host.rt.save()
        consumedCut.resolve({ snapshot: host.snapshotCrashDisk(), writerSid, key })
      } catch (error) {
        consumedCut.reject(error)
      }
      await release.promise
      return result
    }
    return origDeliver.call(this, args)
  }
  t.after(() => {
    release.resolve()
    host.rt.deliver = origDeliver
  })

  agent.inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } }))
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()

  const unreceived = await withTimeout(
    unreceivedCut.promise,
    5000,
    'unreceived snapshot not reached',
  )
  const consumed = await withTimeout(
    consumedCut.promise,
    5000,
    'consumed snapshot not reached',
  )
  release.resolve()
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'original host round should settle')
  await host.dispose()

  const stopSnapshotDir = mkdtempSync(join(tmpdir(), 'ds-bot-r9-p1-2-stop-'))
  tempDirs.push(stopSnapshotDir)
  cpSync(unreceived.snapshot, stopSnapshotDir, { recursive: true })

  const book = `group-${room.id}`
  const ioErr = Object.assign(new Error('transient disk EIO'), { code: 'EIO' })

  // Case A: Unreceived snapshot + transient EIO -> same-ID send returns ok:true & clears failed UI bar
  //         -> clear EIO WITHOUT any further send or session open -> backoff timer self-recovers
  //         and executes target strictly ONCE with persisted `dispatched`.
  {
    const restarted = await createRealDshWebHost(t, { baseDir: unreceived.snapshot })
    const seq = restarted.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
    assert.equal(restarted.root.get('agents')?.get(unreceived.writerSid), undefined)

    const origRead = restarted.rt.readSessionEvidence
    const origQuery = restarted.rt.queryDeliveryStatus
    let readErrors = 0
    let queryErrors = 0
    restarted.rt.readSessionEvidence = async (sid, ...rest) => (
      sid === unreceived.writerSid ? (++readErrors, { status: 'error', error: ioErr }) : origRead(sid, ...rest)
    )
    restarted.rt.queryDeliveryStatus = async (sid, ...rest) => {
      if (sid === unreceived.writerSid) { ++queryErrors; throw ioErr }
      return origQuery(sid, ...rest)
    }
    t.after(() => {
      restarted.rt.readSessionEvidence = origRead
      restarted.rt.queryDeliveryStatus = origQuery
    })

    assert.deepEqual(
      (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
      { ok: true, value: true },
    )
    assert.ok(readErrors > 0 && queryErrors > 0)
    const isMarked = () => restarted.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id && rec.cancelled !== true)
    assert.equal(isMarked(), false, 'EIO must fail closed without marking dispatched')
    assert.equal(Boolean(restarted.rt.roomActive(room.id)), false)

    // Verify real UI reconciliation clears failed-send bar on the durable accepted row.
    const display = (await restarted.postBot('room-chat', { roomId: room.id })).body
    const row = display.value.items.find(item => item.requestId === rid)
    assert.equal(row?.durable, true)
    pendingFailedByChat.set(room.id, [{ id: 'r9-p1-2-failure', requestId: rid, text, phase: DELIVERY_PHASE.DELIVERED_UNKNOWN, items: [] }])
    assert.equal(reconcileFailedSends(room.id, display.value.items), true)
    assert.equal(pendingFailedByChat.has(room.id), false)

    // Clear EIO without calling any additional `send` or opening any session.
    restarted.rt.readSessionEvidence = origRead
    restarted.rt.queryDeliveryStatus = origQuery

    await settle(() => isMarked() && !restarted.rt.roomActive(room.id), 3500, 'backoff retry must auto-dispatch once after EIO clears')
    const target = restarted.root.get('agents')?.get(unreceived.writerSid)
    assert.ok(target, 'backoff self-recovery must hydrate and execute the unreceived member')
    await target.whenIdle()
    assert.equal(await restarted.root.sessions.flush(target.session), true)
    await restarted.rt.ledger.flush()

    assert.equal(receiptsByKey(target.session.snapshotEvents(), unreceived.key).length, 1, 'auto-recovery must execute strictly once')
    const persistedMark = restarted.rt.ledger.records(book).find(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id && rec.cancelled !== true)
    assert.ok(persistedMark && restarted.rt.ledger.isPersisted(book, persistedMark), 'auto-recovery must persist dispatched on disk')

    // A subsequent same-ID send must remain a no-op (still strictly 1 execution).
    assert.deepEqual(
      (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
      { ok: true, value: true },
    )
    await settle(() => !restarted.rt.roomActive(room.id), 3000)
    await target.whenIdle()
    assert.equal(receiptsByKey(target.session.snapshotEvents(), unreceived.key).length, 1)
    await restarted.dispose()
  }

  // Case B: Consumed snapshot + transient EIO -> clear EIO WITHOUT any further send ->
  //         backoff retry automatically backfills `dispatched` and keeps member receipts strictly 1.
  {
    const restarted = await createRealDshWebHost(t, { baseDir: consumed.snapshot })
    const seq = restarted.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
    assert.equal(restarted.root.get('agents')?.get(consumed.writerSid), undefined)

    const origRead = restarted.rt.readSessionEvidence
    const origQuery = restarted.rt.queryDeliveryStatus
    restarted.rt.readSessionEvidence = async (sid, ...rest) => (
      sid === consumed.writerSid ? { status: 'error', error: ioErr } : origRead(sid, ...rest)
    )
    restarted.rt.queryDeliveryStatus = async (sid, ...rest) => {
      if (sid === consumed.writerSid) throw ioErr
      return origQuery(sid, ...rest)
    }
    t.after(() => {
      restarted.rt.readSessionEvidence = origRead
      restarted.rt.queryDeliveryStatus = origQuery
    })

    assert.deepEqual(
      (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
      { ok: true, value: true },
    )
    const isMarked = () => restarted.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id && rec.cancelled !== true)
    assert.equal(isMarked(), false, 'EIO on consumed snapshot must fail closed without marking dispatched')

    // Clear EIO with no extra `send`: backoff retry must backfill `dispatched` without re-executing.
    restarted.rt.readSessionEvidence = origRead
    restarted.rt.queryDeliveryStatus = origQuery

    await settle(() => isMarked(), 3500, 'backoff retry must automatically backfill dispatched after EIO clears')
    await restarted.rt.ledger.flush()
    const persisted = await restarted.rt.readSessionEvidence(consumed.writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
    assert.equal(persisted.status, 'ok')
    assert.equal(receiptsByKey(persisted.events, consumed.key).length, 1, 'already-consumed branch must stay strictly 1 after automatic backfill')
    assert.equal(restarted.root.get('agents')?.get(consumed.writerSid), undefined, 'cold backfill must not needlessly hydrate or re-run member')
    await restarted.dispose()
  }

  // Case C: `stop-room-work` while backoff retry is armed clears the timer and cancels pending dispatch,
  //         so clearing EIO afterwards never revives stopped work.
  {
    const restarted = await createRealDshWebHost(t, { baseDir: stopSnapshotDir })
    const seq = restarted.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
    const origRead = restarted.rt.readSessionEvidence
    const origQuery = restarted.rt.queryDeliveryStatus
    restarted.rt.readSessionEvidence = async (sid, ...rest) => (
      sid === unreceived.writerSid ? { status: 'error', error: ioErr } : origRead(sid, ...rest)
    )
    restarted.rt.queryDeliveryStatus = async (sid, ...rest) => {
      if (sid === unreceived.writerSid) throw ioErr
      return origQuery(sid, ...rest)
    }
    t.after(() => {
      restarted.rt.readSessionEvidence = origRead
      restarted.rt.queryDeliveryStatus = origQuery
    })

    assert.deepEqual(
      (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
      { ok: true, value: true },
    )
    const stopped = await restarted.postBot('stop-room-work', { roomId: room.id })
    assert.deepEqual(stopped.body, { ok: true, value: true })

    restarted.rt.readSessionEvidence = origRead
    restarted.rt.queryDeliveryStatus = origQuery
    await delay(600)

    assert.equal(restarted.root.get('agents')?.get(unreceived.writerSid), undefined, 'stopped room must not auto-retry after EIO clears')
    const disk = await restarted.rt.readSessionEvidence(unreceived.writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
    assert.equal(receiptsByKey(disk.events, unreceived.key).length, 0)
    assert.equal(
      restarted.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id && rec.cancelled !== true),
      false,
    )
  }
})

test('PR #3128 R10 P1: failed opening rt.save() in auto-recovery releases recovery claim and retries to deliver strictly once (and respects stop-room-work)', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, agent, round, writer } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `OPEN-SAVE-FAIL-R10-${randomUUID()}`
  const text = `@${writer.name} ${marker}`
  const book = `group-${room.id}`

  const unreceivedCut = Promise.withResolvers()
  const release = Promise.withResolvers()
  const origDeliver = host.rt.deliver
  let intercepted = false
  host.rt.deliver = async function (args) {
    if (intercepted || args.roomId !== room.id || args.toId !== writer.id || args.role !== 'room' || !args.text.includes(marker)) {
      return origDeliver.call(this, args)
    }
    intercepted = true
    try {
      const writerSid = args.sessionId
      const key = args.idempotencyKey
      await host.rt.ledger.flush()
      await host.rt.save()
      const snapshot = host.snapshotCrashDisk()
      unreceivedCut.resolve({ snapshot, writerSid, key })
      await release.promise
      return origDeliver.call(this, args)
    } finally {
      host.rt.deliver = origDeliver
    }
  }
  t.after(() => {
    release.resolve()
    host.rt.deliver = origDeliver
  })

  agent.inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } }))
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()

  const unreceived = await withTimeout(
    unreceivedCut.promise,
    5000,
    'unreceived snapshot not reached',
  )
  release.resolve()
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'original host round should settle')
  await host.dispose()

  const stopSnapshotDir = mkdtempSync(join(tmpdir(), 'ds-bot-r10-open-save-stop-'))
  tempDirs.push(stopSnapshotDir)
  cpSync(unreceived.snapshot, stopSnapshotDir, { recursive: true })

  const receiptsByKey = (events, key) => (events ?? []).filter(
    ev => ev.type === 'user/message' && ev.data?.source?.idempotencyKey === key,
  )
  const ioErr = Object.assign(new Error('transient disk EIO'), { code: 'EIO' })

  // Case A: Two-path EIO clears -> automatic recovery opens round -> first opening rt.save() fails once
  //         -> write access recovers -> WITHOUT any extra send, session open, or restart, member receives
  //         strictly 1 durable message + persisted `dispatched`; subsequent same-ID send stays strictly 1.
  {
    const restarted = await createRealDshWebHost(t, { baseDir: unreceived.snapshot })
    const seq = restarted.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
    assert.equal(restarted.root.get('agents')?.get(unreceived.writerSid), undefined)

    const origRead = restarted.rt.readSessionEvidence
    const origQuery = restarted.rt.queryDeliveryStatus
    const origSave = restarted.rt.save
    let homeMode
    const restoreHomeMode = () => {
      if (homeMode === undefined) return
      try { chmodSync(restarted.home, homeMode) } catch {}
      homeMode = undefined
    }
    let failEvidence = true
    restarted.rt.readSessionEvidence = async (sid, ...rest) => (
      sid === unreceived.writerSid && failEvidence ? { status: 'error', error: ioErr } : origRead(sid, ...rest)
    )
    restarted.rt.queryDeliveryStatus = async (sid, ...rest) => {
      if (sid === unreceived.writerSid && failEvidence) throw ioErr
      return origQuery(sid, ...rest)
    }
    t.after(() => {
      restarted.rt.readSessionEvidence = origRead
      restarted.rt.queryDeliveryStatus = origQuery
      restarted.rt.save = origSave
      restoreHomeMode()
    })

    assert.deepEqual(
      (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
      { ok: true, value: true },
    )
    assert.equal(Boolean(restarted.rt.roomActive(room.id)), false)

    const firstOpenSaveFailed = Promise.withResolvers()
    let openingSaveFailures = 0
    const useRealEacces = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0
    restarted.rt.save = function (...args) {
      const starting = [...restarted.rt.roomProgress.values()].find(entry => entry.roomId === room.id && entry.starting)
      if (starting && openingSaveFailures === 0) {
        openingSaveFailures += 1
        restarted.rt.save = origSave
        if (!useRealEacces) {
          firstOpenSaveFailed.resolve('EIO')
          return Promise.reject(ioErr)
        }
        homeMode = lstatSync(restarted.home).mode & 0o777
        chmodSync(restarted.home, homeMode & ~0o222)
        return origSave.apply(this, args).then(
          () => { restoreHomeMode(); firstOpenSaveFailed.reject(new Error('expected real state write failure')) },
          (err) => {
            restoreHomeMode()
            firstOpenSaveFailed.resolve(err?.code ?? 'ERR')
            throw err
          },
        )
      }
      return origSave.apply(this, args)
    }

    failEvidence = false
    const saveErrCode = await withTimeout(
      firstOpenSaveFailed.promise,
      5000,
      'automatic recovery never attempted opening rt.save()',
    )
    assert.equal(openingSaveFailures, 1)
    if (useRealEacces) assert.equal(saveErrCode, 'EACCES')

    const isMarked = () => restarted.rt.ledger.records(book).some(
      rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id && rec.cancelled !== true,
    )
    await settle(() => isMarked() && !restarted.rt.roomActive(room.id), 5000, 'auto-recovery must release failed opening claim and complete dispatch without user retry')
    const target = restarted.root.get('agents')?.get(unreceived.writerSid)
    assert.ok(target, 'recovered dispatch must execute the target member')
    await target.whenIdle()
    assert.equal(await restarted.root.sessions.flush(target.session), true)
    await restarted.rt.ledger.flush()

    const cold = await createRealDshWebHost(t, { baseDir: restarted.snapshotCrashDisk() })
    const coldEvidence = await cold.rt.readSessionEvidence(unreceived.writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
    assert.equal(coldEvidence.status, 'ok')
    assert.equal(receiptsByKey(coldEvidence.events, unreceived.key).length, 1, 'member must have strictly 1 durable receipt on disk')
    const persistedMark = cold.rt.ledger.records(book).find(
      rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id && rec.cancelled !== true,
    )
    assert.ok(persistedMark && cold.rt.ledger.isPersisted(book, persistedMark), 'dispatched marker must be persisted on disk')
    await cold.dispose()

    // Subsequent same-ID send must stay strictly 1.
    assert.deepEqual(
      (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
      { ok: true, value: true },
    )
    await settle(() => !restarted.rt.roomActive(room.id), 3000)
    await target.whenIdle()
    assert.equal(receiptsByKey(target.session.snapshotEvents(), unreceived.key).length, 1)
    await restarted.dispose()
  }

  // Case B: stop-room-work while the opening save is failing cancels pending dispatch and prevents resurrection.
  {
    const restarted = await createRealDshWebHost(t, { baseDir: stopSnapshotDir })
    const seq = restarted.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
    const origRead = restarted.rt.readSessionEvidence
    const origQuery = restarted.rt.queryDeliveryStatus
    const origSave = restarted.rt.save
    let failEvidence = true
    restarted.rt.readSessionEvidence = async (sid, ...rest) => (
      sid === unreceived.writerSid && failEvidence ? { status: 'error', error: ioErr } : origRead(sid, ...rest)
    )
    restarted.rt.queryDeliveryStatus = async (sid, ...rest) => {
      if (sid === unreceived.writerSid && failEvidence) throw ioErr
      return origQuery(sid, ...rest)
    }
    const saveEntered = Promise.withResolvers()
    const releaseSave = Promise.withResolvers()
    let heldSave = false
    restarted.rt.save = function (...args) {
      const starting = [...restarted.rt.roomProgress.values()].find(entry => entry.roomId === room.id && entry.starting)
      if (starting && !heldSave) {
        heldSave = true
        restarted.rt.save = origSave
        saveEntered.resolve()
        return releaseSave.promise.then(() => Promise.reject(ioErr))
      }
      return origSave.apply(this, args)
    }
    t.after(() => {
      releaseSave.resolve()
      restarted.rt.readSessionEvidence = origRead
      restarted.rt.queryDeliveryStatus = origQuery
      restarted.rt.save = origSave
    })

    assert.deepEqual(
      (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
      { ok: true, value: true },
    )
    failEvidence = false
    await withTimeout(
      saveEntered.promise,
      5000,
      'opening save never started',
    )
    const stopPromise = restarted.postBot('stop-room-work', { roomId: room.id })
    releaseSave.resolve()
    assert.deepEqual((await stopPromise).body, { ok: true, value: true })
    await settle(() => !restarted.rt.roomActive(room.id), 5000)
    await delay(700)

    assert.equal(restarted.root.get('agents')?.get(unreceived.writerSid), undefined, 'stopped room must not revive after failed opening save')
    const disk = await restarted.rt.readSessionEvidence(unreceived.writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
    assert.equal(receiptsByKey(disk.events, unreceived.key).length, 0)
    assert.equal(
      restarted.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id && rec.cancelled !== true),
      false,
    )
  }
})

test('PR #3128 R11 P1: unpersisted live member receipt blocks duplicate enqueue without marking dispatched, flushes on write recovery, and stays recoverable after crash restart', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, agent, round, writer } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `MEMBER-WRITE-FAIL-R11-${randomUUID()}`
  const text = `@${writer.name} ${marker}`
  const book = `group-${room.id}`

  const unreceivedCut = Promise.withResolvers()
  const release = Promise.withResolvers()
  const origDeliver = host.rt.deliver
  let intercepted = false
  host.rt.deliver = async function (args) {
    if (intercepted || args.roomId !== room.id || args.toId !== writer.id || args.role !== 'room' || !args.text.includes(marker)) {
      return origDeliver.call(this, args)
    }
    intercepted = true
    try {
      const writerSid = args.sessionId
      const key = args.idempotencyKey
      await host.rt.ledger.flush()
      await host.rt.save()
      const snapshot = host.snapshotCrashDisk()
      unreceivedCut.resolve({ snapshot, writerSid, key })
      await release.promise
      return origDeliver.call(this, args)
    } finally {
      host.rt.deliver = origDeliver
    }
  }
  t.after(() => {
    release.resolve()
    host.rt.deliver = origDeliver
  })

  agent.inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } }))
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()

  const unreceived = await withTimeout(
    unreceivedCut.promise,
    5000,
    'unreceived snapshot not reached',
  )
  release.resolve()
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'original host round should settle')
  await host.dispose()

  const receiptsByKey = (events, key) => (events ?? []).filter(
    ev => ev.type === 'user/message' && ev.data?.source?.idempotencyKey === key,
  )
  // Boot from the unreceived snapshot, deny writes ONLY to the member's session file, and let delivery fail flush.
  const h1 = await createRealDshWebHost(t, { baseDir: unreceived.snapshot, holdStreamFor: marker })
  const seq = h1.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
  let sessionWriteBlock
  const unblock = () => {
    sessionWriteBlock?.unblock()
    sessionWriteBlock = undefined
  }
  const flushFailed = Promise.withResolvers()
  const origFlush = h1.root.sessions.flush
  const origDeliver1 = h1.rt.deliver
  let hooked = false
  h1.root.sessions.flush = async function (session, ...rest) {
    try {
      return await origFlush.call(this, session, ...rest)
    } catch (err) {
      if (session?.id === unreceived.writerSid && sessionWriteBlock?.active) flushFailed.resolve(err?.code ?? 'ERR')
      throw err
    }
  }
  h1.rt.deliver = async function (args) {
    if (args.roomId !== room.id || args.toId !== writer.id || args.idempotencyKey !== unreceived.key || hooked) {
      return origDeliver1.call(this, args)
    }
    hooked = true
    const { agent: target } = await h1.root.sessionController.resolveAgent(unreceived.writerSid)
    assert.equal(target.status, 'idle')
    assert.equal(await origFlush.call(h1.root.sessions, target.session), true)
    sessionWriteBlock = blockSessionDiskWrites(h1.dshDir, unreceived.writerSid)
    return origDeliver1.call(this, args)
  }
  t.after(() => {
    unblock()
    h1.holdGate.resolve()
    h1.root.sessions.flush = origFlush
    h1.rt.deliver = origDeliver1
  })

  const markedOf = hostInst => hostInst.rt.ledger.records(book).find(
    rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id && rec.cancelled !== true,
  )

  assert.deepEqual(
    (await h1.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  const errCode = await withTimeout(
    flushFailed.promise,
    5000,
    'member flush failure never occurred',
  )
  assert.equal(errCode, 'EACCES')

  const liveMember = h1.root.get('agents')?.get(unreceived.writerSid)
  assert.ok(liveMember)
  await settle(() => receiptsByKey(liveMember.session.snapshotEvents(), unreceived.key).length === 1, 4000, 'live member has 1 in-memory receipt')

  // Let backoff retries run while member persistence is still denied:
  // must NOT write `dispatched` and must NOT enqueue a duplicate copy onto the live member.
  await delay(900)
  assert.equal(markedOf(h1), undefined, 'unpersisted live receipt must NEVER write dispatched')
  assert.equal(receiptsByKey(liveMember.session.snapshotEvents(), unreceived.key).length, 1, 'live member must stay deduplicated at 1 in memory')

  // Take crash snapshot WHILE member write is still denied (for Path 2 cold restart verification).
  await h1.rt.ledger.flush()
  const crashCut = h1.snapshotCrashDisk()
  sessionWriteBlock?.restoreSnapshotModes(crashCut, h1.baseDir)

  // Path 1 (no restart): restore write permission and release model stream without any extra send.
  // Backoff retry must flush retained member receipt to disk and persist strictly 1 dispatched mark.
  unblock()
  h1.holdGate.resolve()
  await settle(() => markedOf(h1) !== undefined && !h1.rt.roomActive(room.id), 6000, 'after write recovery, backoff must flush and mark dispatched')
  await liveMember.whenIdle()
  await h1.rt.ledger.flush()

  // Cold-read verification of Path 1 (never rely on live memory alone).
  const coldPath1 = await createRealDshWebHost(t, { baseDir: h1.snapshotCrashDisk() })
  assert.equal(coldPath1.root.get('agents')?.get(unreceived.writerSid), undefined)
  const evPath1 = await coldPath1.rt.readSessionEvidence(unreceived.writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(evPath1.status, 'ok')
  assert.equal(evPath1.persisted, true)
  assert.equal(receiptsByKey(evPath1.events, unreceived.key).length, 1, 'Path 1 cold disk must contain strictly 1 durable receipt')
  assert.ok(markedOf(coldPath1) && coldPath1.rt.ledger.isPersisted(book, markedOf(coldPath1)), 'Path 1 cold disk must contain persisted dispatched mark')
  await coldPath1.dispose()

  // Subsequent same-ID send on h1 must stay strictly 1.
  assert.deepEqual(
    (await h1.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  await settle(() => !h1.rt.roomActive(room.id), 3000)
  assert.equal(receiptsByKey(liveMember.session.snapshotEvents(), unreceived.key).length, 1)
  await h1.dispose()

  // Path 2 (cold restart from the EACCES crash snapshot):
  // member disk starts with 0 receipts & no dispatched mark -> same-ID retry recovers and delivers strictly once.
  const coldPath2 = await createRealDshWebHost(t, { baseDir: crashCut })
  assert.equal(coldPath2.root.get('agents')?.get(unreceived.writerSid), undefined)
  assert.equal(markedOf(coldPath2), undefined, 'crash snapshot must NOT contain a premature dispatched mark')
  const beforePath2 = await coldPath2.rt.readSessionEvidence(unreceived.writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(beforePath2.status, 'ok')
  assert.equal(beforePath2.persisted, true)
  assert.equal(receiptsByKey(beforePath2.events, unreceived.key).length, 0, 'crash snapshot member disk starts at 0 receipts')

  assert.deepEqual(
    (await coldPath2.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  await settle(() => markedOf(coldPath2) !== undefined && !coldPath2.rt.roomActive(room.id), 5000, 'cold restart must recover and dispatch the unpersisted invite')
  const recoveredMember = coldPath2.root.get('agents')?.get(unreceived.writerSid)
  assert.ok(recoveredMember)
  await recoveredMember.whenIdle()
  assert.equal(await coldPath2.root.sessions.flush(recoveredMember.session), true)
  await coldPath2.rt.ledger.flush()

  // Cold-read verification of Path 2.
  const path2Snap = coldPath2.snapshotCrashDisk()
  await coldPath2.dispose()
  const coldPath2Verify = await createRealDshWebHost(t, { baseDir: path2Snap })
  assert.equal(coldPath2Verify.root.get('agents')?.get(unreceived.writerSid), undefined)
  const afterPath2 = await coldPath2Verify.rt.readSessionEvidence(unreceived.writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(afterPath2.status, 'ok')
  assert.equal(afterPath2.persisted, true)
  assert.equal(receiptsByKey(afterPath2.events, unreceived.key).length, 1, 'Path 2 cold disk must contain strictly 1 durable receipt')
  assert.ok(markedOf(coldPath2Verify) && coldPath2Verify.rt.ledger.isPersisted(book, markedOf(coldPath2Verify)), 'Path 2 cold disk must contain persisted dispatched mark')
})

test('PR #3128 R12 P1-1: room-side native handover never writes durable supersede before room user/message is persisted on disk', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `ROOM-SUPERSEDE-R12-${randomUUID()}`
  const text = `@${writer.name} ${marker}`
  const book = `group-${room.id}`

  const ledger = interceptRoomLedgerWrite(host.rt, room.id, rid)
  const maintenance = Promise.withResolvers()
  const enteredMaintenance = Promise.withResolvers()
  const nativeRequest = Promise.withResolvers()
  const allowNative = Promise.withResolvers()
  const offReq = host.root.on('agent/request', async (payload, next) => {
    if (payload?.agent?.id === sid) {
      nativeRequest.resolve()
      await allowNative.promise
    }
    return next()
  })
  const maintained = agent.runMaintenance(() => {
    enteredMaintenance.resolve()
    return maintenance.promise
  })
  let sessionWriteBlock
  const unblock = () => {
    sessionWriteBlock?.unblock()
    sessionWriteBlock = undefined
  }
  const origFlush = host.root.sessions.flush
  t.after(() => {
    unblock()
    offReq()
    maintenance.resolve()
    allowNative.resolve()
    ledger.release()
    ledger.restore()
    host.holdGate.resolve()
  })

  await withTimeout(enteredMaintenance.promise, 5000, 'maintenance not entered')
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  round.nudge()
  const record = await withTimeout(ledger.pausedEntered, 5000, 'pending ledger append not reached')
  assert.equal(record.dispatch, 'pending')

  // Let DSH claim from inbox and flush inbox removal while pausing native user/message append.
  maintenance.resolve()
  await maintained
  await withTimeout(nativeRequest.promise, 5000, 'native request never entered')
  assert.equal(await origFlush.call(host.root.sessions, agent.session), true)
  await host.rt.save()

  // Persist the room ledger row (now the sole durable copy on disk).
  ledger.release()
  await host.rt.ledger.written(book)
  assert.equal(host.rt.ledger.isPersisted(book, record), true)

  // Block writes ONLY on the room session file before releasing native user/message.
  sessionWriteBlock = blockSessionDiskWrites(host.dshDir, sid)

  allowNative.resolve()
  const countRoomUser = events => (events ?? []).filter(e => e.type === 'user/message' && e.data?.source?.rpcId === rid).length
  await settle(() => countRoomUser(agent.session.snapshotEvents()) === 1, 5000, 'native room user/message in memory')
  await assert.rejects(host.root.sessions.flush(agent.session), { code: 'EACCES' })

  const supersedesOf = h => h.rt.ledger.records(book).filter(e => e.event === 'supersede' && e.targetSeq === record.seq)
  await delay(800)
  assert.equal(supersedesOf(host).length, 0, 'unpersisted native room receipt must NEVER write durable supersede')
  await host.rt.ledger.flush()

  // Capture crash snapshot while room session was EACCES (for Branch A cold restart).
  const crashCut = host.snapshotCrashDisk()
  sessionWriteBlock?.restoreSnapshotModes(crashCut, host.baseDir)

  // Branch B (no restart; restore room session write permission right away):
  // Backoff flushes native room user/message and persists supersede -> cold disk has 1 native + 1 supersede, 1 displayed row, 0 duplicate dispatches.
  unblock()
  host.holdGate.resolve()
  await settle(() => supersedesOf(host).length === 1 && host.rt.ledger.isPersisted(book, supersedesOf(host)[0]), 6000, 'Branch B must persist supersede once room session becomes writable')
  await host.rt.ledger.flush()

  const snapB = host.snapshotCrashDisk()
  await host.dispose()
  const coldB = await createRealDshWebHost(t, { baseDir: snapB })
  const roomEvB = await coldB.rt.readSessionEvidence(sid, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(roomEvB.persisted, true)
  assert.equal(countRoomUser(roomEvB.events), 1, 'Branch B cold room session must have strictly 1 persisted native user/message')
  assert.equal(supersedesOf(coldB).length, 1, 'Branch B cold ledger must have persisted supersede')
  const displayB = (await coldB.postBot('room-chat', { roomId: room.id })).body
  assert.equal(displayB.value.items.filter(it => it.requestId === rid).length, 1, 'Branch B room-chat must display strictly 1 row (no duplicate)')
  assert.equal(await coldB.rt.recoverPendingRoomLedgerDispatches(coldB.rt.roomOf(room.id)), 0, 'Branch B must not re-dispatch superseded ledger row')
  await coldB.dispose()

  // Branch A (crash snapshot taken while room session was EACCES):
  // Cold restart must keep the ledger row visible (strictly 1 displayed) and recover target dispatch strictly once.
  const coldA = await createRealDshWebHost(t, { baseDir: crashCut })
  const roomEvA = await coldA.rt.readSessionEvidence(sid, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(roomEvA.status, 'ok')
  assert.equal(roomEvA.persisted, true)
  assert.equal(countRoomUser(roomEvA.events), 0)
  assert.equal(replayDiskInboxMessages(roomEvA.events).filter(e => e?.source?.rpcId === rid).length, 0)
  assert.equal(supersedesOf(coldA).length, 0)
  assert.equal(coldA.rt.findRoomLedgerRpc(room.id, rid).persisted, true)
  const displayA = (await coldA.postBot('room-chat', { roomId: room.id })).body
  assert.equal(displayA.value.items.filter(it => it.requestId === rid).length, 1, 'Branch A room-chat must show strictly 1 row')
  assert.equal(displayA.value.items.find(it => it.requestId === rid)?.durable, true)

  const writerSidA = coldA.rt.roomOf(room.id).sessions[writer.id]
  assert.deepEqual((await coldA.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  await settle(() => {
    const m = coldA.rt.ledger.records(book).find(e => e.event === 'dispatched' && e.targetSeq === record.seq && e.botId === writer.id && e.proof === 'native')
    return m !== undefined && !coldA.rt.roomActive(room.id)
  }, 5000, 'Branch A must recover and dispatch to target member once')
  const snapColdA = coldA.snapshotCrashDisk()
  await coldA.dispose()
  const coldAVerify = await createRealDshWebHost(t, { baseDir: snapColdA })
  const memberEvA = await coldAVerify.rt.readSessionEvidence(writerSidA, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(memberEvA.persisted, true)
  assert.equal(memberEvA.events.filter(e => e.type === 'user/message' && e.data?.source?.ledgerDispatchSeqs?.includes(record.seq)).length, 1)
})

test('PR #3128 R12 P1-2: member dispatched requires persisted native user/message (three-point crash cut, legacy marker guard, and stop guard)', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, agent, round, writer } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `MEMBER-CLAIM-CUT-R12-${randomUUID()}`
  const text = `@${writer.name} ${marker}`
  const book = `group-${room.id}`

  const unreceivedCut = Promise.withResolvers()
  const release = Promise.withResolvers()
  const origDeliver = host.rt.deliver
  let intercepted = false
  host.rt.deliver = async function (args) {
    if (intercepted || args.roomId !== room.id || args.toId !== writer.id || args.role !== 'room' || !args.text.includes(marker)) {
      return origDeliver.call(this, args)
    }
    intercepted = true
    try {
      const writerSid = args.sessionId
      const key = args.idempotencyKey
      await host.rt.ledger.flush()
      await host.rt.save()
      unreceivedCut.resolve({ snapshot: host.snapshotCrashDisk(), writerSid, key })
      await release.promise
      return origDeliver.call(this, args)
    } finally {
      host.rt.deliver = origDeliver
    }
  }
  t.after(() => {
    release.resolve()
    host.rt.deliver = origDeliver
  })

  agent.inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } }))
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  round.nudge()
  const unreceived = await withTimeout(unreceivedCut.promise, 5000, 'unreceived snapshot not reached')
  release.resolve()
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000)
  await host.dispose()

  const readColdState = async (h, seq) => {
    assert.equal(h.root.get('agents')?.get(unreceived.writerSid), undefined)
    const ev = await h.rt.readSessionEvidence(unreceived.writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
    assert.equal(ev.status, 'ok')
    assert.equal(ev.persisted, true)
    return {
      inbox: replayDiskInboxMessages(ev.events).filter(e => e?.source?.idempotencyKey === unreceived.key).length,
      native: ev.events.filter(e => e.type === 'user/message' && e.data?.source?.idempotencyKey === unreceived.key).length,
      nativeMarks: h.rt.ledger.records(book).filter(e => e.event === 'dispatched' && e.targetSeq === seq && e.botId === writer.id && e.cancelled !== true && e.proof === 'native' && h.rt.ledger.isPersisted(book, e)).length,
    }
  }

  // Run live host through: (1) queued in inbox on disk -> (2) claimed/removed before user/message -> (3) native user/message persisted.
  const live = await createRealDshWebHost(t, { baseDir: unreceived.snapshot })
  const seq = live.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
  const maintain = Promise.withResolvers()
  const reqEntered = Promise.withResolvers()
  const reqProceed = Promise.withResolvers()
  let inMaint = false
  const baseDeliver = live.rt.deliver
  live.rt.deliver = async function (args) {
    if (!inMaint && args.roomId === room.id && args.toId === writer.id && args.idempotencyKey === unreceived.key) {
      const { agent: m } = await live.root.sessionController.resolveAgent(unreceived.writerSid)
      void m.runMaintenance(() => { inMaint = true; return maintain.promise })
      assert.equal(inMaint, true)
    }
    return baseDeliver.call(this, args)
  }
  const offReq = live.root.on('agent/request', async (payload, next) => {
    if (payload?.agent?.id === unreceived.writerSid) {
      reqEntered.resolve()
      await reqProceed.promise
    }
    return next()
  })
  t.after(() => {
    offReq()
    maintain.resolve()
    reqProceed.resolve()
    live.rt.deliver = baseDeliver
  })

  assert.deepEqual((await live.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  await settle(() => inMaint, 5000, 'member entered maintenance')
  await delay(600)
  await live.rt.ledger.flush()

  // Snapshot 1: queued on disk (inbox=1, native=0) -> MUST NOT have dispatched mark yet!
  const cutQueued = live.snapshotCrashDisk()
  const cutQueuedForStop = mkdtempSync(join(tmpdir(), 'ds-bot-r12-queued-stop-'))
  tempDirs.push(cutQueuedForStop)
  cpSync(cutQueued, cutQueuedForStop, { recursive: true })
  const checkQueued = await createRealDshWebHost(t, { baseDir: cutQueued })
  assert.deepEqual(await readColdState(checkQueued, seq), { inbox: 1, native: 0, nativeMarks: 0 }, 'queued inbox alone must NOT seal dispatched')

  // Snapshot 2: release maintenance, pause before user/message, wait 500ms for real JSONL background flush (no forced flush).
  maintain.resolve()
  await withTimeout(reqEntered.promise, 5000, 'DSH never entered agent/request')
  await delay(500)
  await live.rt.ledger.flush()
  const cutClaimed = live.snapshotCrashDisk()
  const cutClaimedLegacy = mkdtempSync(join(tmpdir(), 'ds-bot-r12-claimed-legacy-'))
  tempDirs.push(cutClaimedLegacy)
  cpSync(cutClaimed, cutClaimedLegacy, { recursive: true })
  const checkClaimed = await createRealDshWebHost(t, { baseDir: cutClaimed })
  assert.deepEqual(await readColdState(checkClaimed, seq), { inbox: 0, native: 0, nativeMarks: 0 }, 'claimed-before-user/message must stay unsealed on disk')

  // Snapshot 3: release request -> member writes native user/message -> dispatched(proof=native) seals automatically.
  reqProceed.resolve()
  await settle(() => {
    const m = live.rt.ledger.records(book).find(e => e.event === 'dispatched' && e.targetSeq === seq && e.botId === writer.id && e.proof === 'native')
    return m !== undefined && !live.rt.roomActive(room.id)
  }, 5000, 'native user/message must seal proof=native dispatched automatically')
  await live.rt.ledger.flush()
  const cutNative = live.snapshotCrashDisk()
  await live.dispose()

  // Verify Point 1 recovery (queued on disk -> wakes once -> native=1, nativeMarks=1).
  assert.deepEqual((await checkQueued.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  await settle(() => checkQueued.rt.ledger.records(book).some(e => e.event === 'dispatched' && e.targetSeq === seq && e.botId === writer.id && e.proof === 'native') && !checkQueued.rt.roomActive(room.id), 5000)
  await checkQueued.rt.ledger.flush()
  const snapPoint1 = checkQueued.snapshotCrashDisk()
  await checkQueued.dispose()
  const verifyPoint1 = await createRealDshWebHost(t, { baseDir: snapPoint1 })
  assert.deepEqual(await readColdState(verifyPoint1, seq), { inbox: 0, native: 1, nativeMarks: 1 }, 'Point 1 (queued) must recover to strictly 1 native receipt')
  await verifyPoint1.dispose()

  // Verify Point 2 recovery (claimed & removed from inbox, no user/message -> re-dispatches once -> native=1, nativeMarks=1).
  assert.deepEqual((await checkClaimed.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  await settle(() => checkClaimed.rt.ledger.records(book).some(e => e.event === 'dispatched' && e.targetSeq === seq && e.botId === writer.id && e.proof === 'native') && !checkClaimed.rt.roomActive(room.id), 5000)
  await checkClaimed.rt.ledger.flush()
  const snapPoint2 = checkClaimed.snapshotCrashDisk()
  await checkClaimed.dispose()
  const verifyPoint2 = await createRealDshWebHost(t, { baseDir: snapPoint2 })
  assert.deepEqual(await readColdState(verifyPoint2, seq), { inbox: 0, native: 1, nativeMarks: 1 }, 'Point 2 (claimed-before-user/message) must recover to strictly 1 native receipt')
  await verifyPoint2.dispose()

  // Verify Point 3 (native already on disk -> same-ID retry does not re-enqueue or re-execute).
  const checkNative = await createRealDshWebHost(t, { baseDir: cutNative })
  assert.deepEqual(await readColdState(checkNative, seq), { inbox: 0, native: 1, nativeMarks: 1 })
  assert.deepEqual((await checkNative.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  await delay(500)
  assert.equal(checkNative.root.get('agents')?.get(unreceived.writerSid), undefined, 'Point 3 must not hydrate or re-run member')
  await checkNative.dispose()

  // Verify legacy inbox-only dispatched mark (missing `proof: 'native'`) does NOT suppress recovery on Point 2.
  const checkLegacy = await createRealDshWebHost(t, { baseDir: cutClaimedLegacy })
  checkLegacy.rt.ledger.append(book, { event: 'dispatched', targetSeq: seq, botId: writer.id, time: Date.now() })
  await checkLegacy.rt.ledger.written(book)
  assert.deepEqual((await checkLegacy.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  await settle(() => checkLegacy.rt.ledger.records(book).some(e => e.event === 'dispatched' && e.targetSeq === seq && e.botId === writer.id && e.proof === 'native') && !checkLegacy.rt.roomActive(room.id), 5000, 'legacy inbox-only mark must not block native recovery')
  await checkLegacy.rt.ledger.flush()
  const snapLegacy = checkLegacy.snapshotCrashDisk()
  await checkLegacy.dispose()
  const verifyLegacy = await createRealDshWebHost(t, { baseDir: snapLegacy })
  assert.deepEqual(await readColdState(verifyLegacy, seq), { inbox: 0, native: 1, nativeMarks: 1 })
  await verifyLegacy.dispose()

  // Verify stop-room-work on queued snapshot cancels and never revives on retry or restart.
  const checkStop = await createRealDshWebHost(t, { baseDir: cutQueuedForStop })
  assert.deepEqual((await checkStop.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })
  assert.deepEqual((await checkStop.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  await delay(500)
  const snapStop = checkStop.snapshotCrashDisk()
  await checkStop.dispose()
  const verifyStop = await createRealDshWebHost(t, { baseDir: snapStop })
  const stopEv = await verifyStop.rt.readSessionEvidence(unreceived.writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(stopEv.events.filter(e => e.type === 'user/message' && e.data?.source?.idempotencyKey === unreceived.key).length, 0, 'stopped queued invite must never execute')
})

test('PR #3128 R13 P1-1: unpersisted room-native handover shares ledgerDispatchSeq identity across unreceived, received-unreplied, and replied cuts', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const marker = `NATIVE-SHARED-ID-R13-${randomUUID()}`
  const memberStreamHold = Promise.withResolvers()
  const memberStreamEntered = Promise.withResolvers()
  const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t, async (options) => {
    if ((options?.messages ?? []).some(m => m.role === 'user' && textOf(m).includes(marker))) {
      memberStreamEntered.resolve()
      await memberStreamHold.promise
    }
  })
  const rid = randomUUID()
  const text = `@${writer.name} ${marker}`
  const book = `group-${room.id}`

  const ledger = interceptRoomLedgerWrite(host.rt, room.id, rid)
  const maintenance = Promise.withResolvers()
  const enteredMaintenance = Promise.withResolvers()
  const nativeRequest = Promise.withResolvers()
  const allowNative = Promise.withResolvers()
  const beforeMemberDeliver = Promise.withResolvers()
  const allowMemberDeliver = Promise.withResolvers()
  const offReq = host.root.on('agent/request', async (payload, next) => {
    if (payload?.agent?.id === sid) {
      nativeRequest.resolve()
      await allowNative.promise
    }
    return next()
  })
  const origDeliver = host.rt.deliver
  let seenNativeDeliver = false
  host.rt.deliver = async function (args) {
    if (!seenNativeDeliver && args.roomId === room.id && args.toId === writer.id && args.role === 'room' && args.text.includes(marker)) {
      seenNativeDeliver = true
      beforeMemberDeliver.resolve({ sessionId: args.sessionId, ledgerDispatchSeqs: args.ledgerDispatchSeqs, idempotencyKey: args.idempotencyKey })
      await allowMemberDeliver.promise
    }
    return origDeliver.call(this, args)
  }

  const maintained = agent.runMaintenance(() => {
    enteredMaintenance.resolve()
    return maintenance.promise
  })
  let sessionWriteBlock
  const unblock = () => {
    sessionWriteBlock?.unblock()
    sessionWriteBlock = undefined
  }
  const origFlush = host.root.sessions.flush
  t.after(() => {
    unblock()
    host.rt.deliver = origDeliver
    offReq()
    maintenance.resolve()
    allowNative.resolve()
    allowMemberDeliver.resolve()
    memberStreamHold.resolve()
    ledger.release()
    ledger.restore()
    host.holdGate.resolve()
  })

  await withTimeout(enteredMaintenance.promise, 5000, 'maintenance not entered')
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  round.nudge()
  const record = await withTimeout(ledger.pausedEntered, 5000, 'pending ledger append not reached')

  maintenance.resolve()
  await maintained
  await withTimeout(nativeRequest.promise, 5000, 'native request never entered')
  assert.equal(await origFlush.call(host.root.sessions, agent.session), true)
  await host.rt.save()
  ledger.release()
  await host.rt.ledger.written(book)

  sessionWriteBlock = blockSessionDiskWrites(host.dshDir, sid)

  allowNative.resolve()
  const deliverInfo = await withTimeout(
    beforeMemberDeliver.promise,
    5000,
    'native branch did not reach writer deliver',
  )
  assert.deepEqual(deliverInfo.ledgerDispatchSeqs, [record.seq], 'native branch during unpersisted room write must share ledgerDispatchSeq')
  const writerSid = deliverInfo.sessionId

  const takeCut = () => {
    const copy = host.snapshotCrashDisk()
    sessionWriteBlock?.restoreSnapshotModes(copy, host.baseDir)
    return copy
  }
  const roomReceivesOf = events => (events ?? []).filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  const repliesOf = events => (events ?? []).filter(e => e.type === 'assistant/message')

  // Cut 1: member has NOT received yet (still paused before deliver) while room session is EACCES.
  await host.rt.ledger.flush()
  const cut1 = takeCut()

  // Allow member deliver -> wait until member's user/message is flushed on disk while reply stream is held.
  allowMemberDeliver.resolve()
  await withTimeout(memberStreamEntered.promise, 5000, 'writer never reached llm stream')
  const writerAgent = host.root.get('agents')?.get(writerSid)
  assert.ok(writerAgent)
  assert.equal(await origFlush.call(host.root.sessions, writerAgent.session), true)
  await host.rt.ledger.flush()
  const cut2 = takeCut()

  // Cut 3: release writer reply stream & original host gate -> writer finishes and flushes reply while room session is STILL EACCES!
  memberStreamHold.resolve()
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'original round should finish while room session stays EACCES')
  await writerAgent.whenIdle()
  assert.equal(await origFlush.call(host.root.sessions, writerAgent.session), true)
  await host.rt.ledger.flush()
  const cut3 = takeCut()
  unblock()
  await host.dispose()

  // Verify Cut 1: unreceived -> cold same-ID retry recovers to strictly 1 input, 1 reply, 1 group row.
  {
    const cold1 = await createRealDshWebHost(t, { baseDir: cut1 })
    const before1 = await cold1.rt.readSessionEvidence(writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
    assert.equal(roomReceivesOf(before1.events).length, 0)
    assert.deepEqual((await cold1.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    await settle(() => !cold1.rt.roomActive(room.id) && cold1.rt.ledger.records(book).some(e => e.event === 'dispatched' && e.targetSeq === record.seq && e.botId === writer.id && e.proof === 'native'), 5000)
    const w1 = cold1.root.get('agents')?.get(writerSid)
    if (w1) { await w1.whenIdle(); await cold1.root.sessions.flush(w1.session) }
    await cold1.rt.ledger.flush()
    const snap1 = cold1.snapshotCrashDisk()
    await cold1.dispose()
    const verify1 = await createRealDshWebHost(t, { baseDir: snap1 })
    const after1 = await verify1.rt.readSessionEvidence(writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
    assert.equal(roomReceivesOf(after1.events).length, 1, 'Cut 1 cold disk must have strictly 1 member input')
    assert.equal(repliesOf(after1.events).length, 1, 'Cut 1 cold disk must have strictly 1 member reply')
    assert.equal((await verify1.postBot('room-chat', { roomId: room.id })).body.value.items.filter(it => it.requestId === rid).length, 1)
    await verify1.dispose()
  }

  // Verify Cut 2: received user/message on disk, unreplied -> cold same-ID retry must NOT re-deliver!
  {
    const cold2 = await createRealDshWebHost(t, { baseDir: cut2 })
    const before2 = await cold2.rt.readSessionEvidence(writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
    assert.equal(roomReceivesOf(before2.events).length, 1)
    assert.equal(repliesOf(before2.events).length, 0)
    let cold2Deliveries = 0
    const base2 = cold2.rt.deliver
    cold2.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.role === 'room') cold2Deliveries += 1
      return base2.call(this, args)
    }
    assert.deepEqual((await cold2.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    await delay(500)
    await settle(() => !cold2.rt.roomActive(room.id), 5000)
    await cold2.rt.ledger.flush()
    assert.equal(cold2Deliveries, 0, 'Cut 2 must NOT re-deliver when member already persisted user/message')
    const snap2 = cold2.snapshotCrashDisk()
    await cold2.dispose()
    const verify2 = await createRealDshWebHost(t, { baseDir: snap2 })
    const after2 = await verify2.rt.readSessionEvidence(writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
    assert.equal(roomReceivesOf(after2.events).length, 1, 'Cut 2 cold disk must remain strictly 1 member input')
    assert.equal((await verify2.postBot('room-chat', { roomId: room.id })).body.value.items.filter(it => it.requestId === rid).length, 1)
    await verify2.dispose()
  }

  // Verify Cut 3: completed & replied while room session still EACCES -> cold same-ID retry must stay 1 input & 1 reply!
  {
    const cold3 = await createRealDshWebHost(t, { baseDir: cut3 })
    const roomEv3 = await cold3.rt.readSessionEvidence(sid, ioTimeoutSignal(5000), { preferPersisted: true })
    assert.equal(roomEv3.events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === rid).length, 0)
    const before3 = await cold3.rt.readSessionEvidence(writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
    assert.equal(roomReceivesOf(before3.events).length, 1)
    assert.equal(repliesOf(before3.events).length, 1)
    let cold3Deliveries = 0
    const base3 = cold3.rt.deliver
    cold3.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.role === 'room') cold3Deliveries += 1
      return base3.call(this, args)
    }
    assert.deepEqual((await cold3.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    await delay(500)
    await settle(() => !cold3.rt.roomActive(room.id), 5000)
    await cold3.rt.ledger.flush()
    assert.equal(cold3Deliveries, 0, 'Cut 3 must NOT re-deliver an already completed member turn')
    const snap3 = cold3.snapshotCrashDisk()
    await cold3.dispose()
    const verify3 = await createRealDshWebHost(t, { baseDir: snap3 })
    const after3 = await verify3.rt.readSessionEvidence(writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
    assert.equal(roomReceivesOf(after3.events).length, 1, 'Cut 3 cold disk must remain strictly 1 member input')
    assert.equal(repliesOf(after3.events).length, 1, 'Cut 3 cold disk must remain strictly 1 member reply')
    assert.equal((await verify3.postBot('room-chat', { roomId: room.id })).body.value.items.filter(it => it.requestId === rid).length, 1)
    await verify3.dispose()
  }
})

test('PR #3128 R13 P1-2: stop-room-work during unpersisted room-native handover persists cancellation and blocks release, write-restore, and cold restart', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, sid, agent, round, chief } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `STOP-NATIVE-EACCES-R13-${randomUUID()}`
  const text = `@${chief.name} ${marker}`
  const book = `group-${room.id}`

  const ledger = interceptRoomLedgerWrite(host.rt, room.id, rid)
  const maintenance = Promise.withResolvers()
  const enteredMaintenance = Promise.withResolvers()
  const nativeRequest = Promise.withResolvers()
  const allowNative = Promise.withResolvers()
  const offReq = host.root.on('agent/request', async (payload, next) => {
    if (payload?.agent?.id === sid) {
      nativeRequest.resolve()
      await allowNative.promise
    }
    return next()
  })
  const maintained = agent.runMaintenance(() => {
    enteredMaintenance.resolve()
    return maintenance.promise
  })
  let sessionWriteBlock
  const unblock = () => {
    sessionWriteBlock?.unblock()
    sessionWriteBlock = undefined
  }
  const origFlush = host.root.sessions.flush
  let liveTargetDeliveries = 0
  const origDeliver = host.rt.deliver
  host.rt.deliver = async function (args) {
    if (args.roomId === room.id && args.toId === chief.id && args.text.includes(marker)) liveTargetDeliveries += 1
    return origDeliver.call(this, args)
  }
  t.after(() => {
    unblock()
    host.rt.deliver = origDeliver
    offReq()
    maintenance.resolve()
    allowNative.resolve()
    ledger.release()
    ledger.restore()
    host.holdGate.resolve()
  })

  await withTimeout(enteredMaintenance.promise, 5000, 'maintenance not entered')
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  round.nudge()
  const record = await withTimeout(ledger.pausedEntered, 5000, 'pending ledger append not reached')

  maintenance.resolve()
  await maintained
  await withTimeout(nativeRequest.promise, 5000, 'native request never entered')
  assert.equal(await origFlush.call(host.root.sessions, agent.session), true)
  await host.rt.save()
  ledger.release()
  await host.rt.ledger.written(book)

  sessionWriteBlock = blockSessionDiskWrites(host.dshDir, sid)

  allowNative.resolve()
  await settle(() => agent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.rpcId === rid), 5000, 'native room user/message in memory')
  await assert.rejects(host.root.sessions.flush(agent.session), { code: 'EACCES' })

  // Stop while native handover is provisional (unpersisted) and target member has NOT received yet.
  const stopped = await host.postBot('stop-room-work', { roomId: room.id })
  assert.deepEqual(stopped.body, { ok: true, value: true })
  const cancelledRec = host.rt.ledger.records(book).find(e => e.event === 'dispatched' && e.targetSeq === record.seq && e.cancelled === true)
  assert.ok(cancelledRec && host.rt.ledger.isPersisted(book, cancelledRec), 'stop-room-work must durably persist cancellation even while native handover is provisional')
  assert.equal(liveTargetDeliveries, 0)

  // Snapshot immediately BEFORE releasing holdGate or restoring room write permissions.
  const cutStopped = host.snapshotCrashDisk()
  sessionWriteBlock?.restoreSnapshotModes(cutStopped, host.baseDir)

  // Path 1 & 2: release pause AND restore room write permissions on original host -> still 0 deliveries, user row stays visible.
  host.holdGate.resolve()
  unblock()
  await settle(() => !host.rt.roomActive(room.id), 5000)
  await delay(600)
  assert.equal(liveTargetDeliveries, 0, 'releasing pause and restoring permissions must never deliver cancelled invite')
  assert.equal((await host.postBot('room-chat', { roomId: room.id })).body.value.items.filter(it => it.requestId === rid).length, 1, 'user original message stays visible on original host')
  await host.dispose()

  // Path 3: cold restart from stopped crash snapshot + same-ID send -> 0 deliveries, user row stays visible.
  const cold = await createRealDshWebHost(t, { baseDir: cutStopped })
  const chiefSid = cold.rt.roomOf(room.id).sessions[chief.id]
  let coldDeliveries = 0
  const baseColdDeliver = cold.rt.deliver
  cold.rt.deliver = async function (args) {
    if (args.roomId === room.id && args.toId === chief.id && args.ledgerDispatchSeqs?.includes(record.seq)) coldDeliveries += 1
    return baseColdDeliver.call(this, args)
  }
  assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  await delay(600)
  assert.equal(cold.rt.roomActive(room.id), false)
  assert.equal(coldDeliveries, 0, 'cold retry must never revive stopped provisional native handover')
  const coldEv = await cold.rt.readSessionEvidence(chiefSid, ioTimeoutSignal(5000), { preferPersisted: true })
  assert.equal(coldEv.events.filter(e => e.type === 'user/message' && textOf(e.data).includes(marker)).length, 0)
  assert.equal((await cold.postBot('room-chat', { roomId: room.id })).body.value.items.filter(it => it.requestId === rid).length, 1, 'user original message stays visible after cold restart')
})

test('PR #3128 R14 P1-1: native joinRound arms before delayed real appendFile commits; three cold cuts never duplicate completed member work', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const rid = randomUUID()
  const marker = `LATE-LEDGER-R14-${randomUUID()}`
  const memberStreamEntered = Promise.withResolvers()
  const memberStreamHold = Promise.withResolvers()
  const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t, async (options) => {
    const hasMarker = (options.messages ?? []).some(m => m.role === 'user' && textOf(m).includes(marker))
    if (hasMarker) {
      memberStreamEntered.resolve(options.sessionId)
      await memberStreamHold.promise
    }
  })
  const text = `@${writer.name} ${marker}`
  const book = `group-${room.id}`

  // Delay only the real fsPromises.appendFile call for this pending ledger row (no ledger API mocking).
  const realAppendFile = installLedgerAppendHook()
  const appendEntered = Promise.withResolvers()
  const releaseAppend = Promise.withResolvers()
  let intercepted = false
  realAppendFile.set(async (path, data, proceed) => {
    if (
      !intercepted
      && typeof path === 'string'
      && path.startsWith(host.baseDir + sep)
      && typeof data === 'string'
      && data.includes(rid)
      && data.includes('"dispatch":"pending"')
    ) {
      intercepted = true
      appendEntered.resolve()
      await releaseAppend.promise
    }
    return proceed()
  })

  const maintenance = Promise.withResolvers()
  const enteredMaintenance = Promise.withResolvers()
  const nativeRequest = Promise.withResolvers()
  const allowNative = Promise.withResolvers()
  const offReq = host.root.on('agent/request', async (payload, next) => {
    if (payload?.agent?.id === sid) {
      nativeRequest.resolve()
      await allowNative.promise
    }
    return next()
  })
  const maintained = agent.runMaintenance(() => {
    enteredMaintenance.resolve()
    return maintenance.promise
  })
  let sessionWriteBlock
  const unblock = () => {
    sessionWriteBlock?.unblock()
    sessionWriteBlock = undefined
  }
  const origFlush = host.root.sessions.flush
  const memberDeliverEntered = Promise.withResolvers()
  const allowMemberDeliver = Promise.withResolvers()
  const liveDeliveries = []
  const origDeliver = host.rt.deliver
  host.rt.deliver = async function (args) {
    if (args.roomId === room.id && args.toId === writer.id && args.role === 'room' && args.text.includes(marker)) {
      liveDeliveries.push({
        sid: args.sessionId,
        seqs: args.ledgerDispatchSeqs,
        key: args.idempotencyKey,
        exchange: args.exchangeId,
      })
      memberDeliverEntered.resolve(liveDeliveries.at(-1))
      await allowMemberDeliver.promise
    }
    return origDeliver.call(this, args)
  }
  t.after(() => {
    releaseAppend.resolve()
    realAppendFile.restore()
    unblock()
    host.rt.deliver = origDeliver
    offReq()
    maintenance.resolve()
    allowNative.resolve()
    allowMemberDeliver.resolve()
    memberStreamHold.resolve()
    host.holdGate.resolve()
  })

  await withTimeout(enteredMaintenance.promise, 5000, 'maintenance not entered')
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  round.nudge()
  await withTimeout(appendEntered.promise, 5000, 'real ledger appendFile not entered')
  const record = host.rt.ledger.records(book).find(r => r.rpcId === rid && r.dispatch === 'pending')
  assert.ok(record)
  assert.equal(host.rt.ledger.isPersisted(book, record), false)

  maintenance.resolve()
  await maintained
  await withTimeout(nativeRequest.promise, 5000, 'native request not reached')
  assert.equal(await origFlush.call(host.root.sessions, agent.session), true)
  await host.rt.save()

  sessionWriteBlock = blockSessionDiskWrites(host.dshDir, sid)

  allowNative.resolve()
  await settle(() => agent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.rpcId === rid), 5000)
  await assert.rejects(host.root.sessions.flush(agent.session), { code: 'EACCES' })

  // Confirm native joinRound armed writer's waiting slot BEFORE the delayed appendFile committed,
  // and ALREADY bound the in-memory ledger seq.
  let armedSlot
  await settle(() => {
    armedSlot = round.slots.find(s => s.id === writer.id && (s.status === 'waiting' || s.status === 'speaking'))
    return armedSlot !== undefined
  }, 5000, 'native joinRound did not arm writer while ledger appendFile was paused')
  assert.equal(host.rt.ledger.isPersisted(book, record), false)
  assert.equal(armedSlot.ledgerDispatchSeqs?.has(record.seq), true, 'waiting slot must bind stable ledger seq before appendFile finishes')

  // Now commit the delayed ledger appendFile -> member deliver must carry record.seq & stable exchangeId.
  releaseAppend.resolve()
  await host.rt.ledger.written(book)
  assert.equal(host.rt.ledger.isPersisted(book, record), true)

  const admitted = await withTimeout(memberDeliverEntered.promise, 5000, 'writer deliver not entered')
  assert.deepEqual(admitted.seqs, [record.seq])
  assert.equal(admitted.key, admitted.exchange)
  const writerSid = admitted.sid

  const takeCut = () => {
    const dir = host.snapshotCrashDisk()
    sessionWriteBlock?.restoreSnapshotModes(dir, host.baseDir)
    return dir
  }
  const roomReceivesOf = events => (events ?? []).filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  const repliesOf = events => (events ?? []).filter(e => e.type === 'assistant/message')

  await host.rt.ledger.flush()
  const cutUnreceived = takeCut()

  allowMemberDeliver.resolve()
  await withTimeout(memberStreamEntered.promise, 5000, 'writer stream not reached')
  const writerAgent = host.root.get('agents')?.get(writerSid)
  assert.ok(writerAgent)
  assert.equal(await origFlush.call(host.root.sessions, writerAgent.session), true)
  await host.rt.ledger.flush()
  const cutUnreplied = takeCut()

  memberStreamHold.resolve()
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000)
  await writerAgent.whenIdle()
  assert.equal(await origFlush.call(host.root.sessions, writerAgent.session), true)
  await host.rt.ledger.flush()
  const cutReplied = takeCut()
  assert.equal(liveDeliveries.length, 1)
  realAppendFile.restore()
  unblock()
  await host.dispose()

  const verifyColdCut = async (snap, label, expected) => {
    const cold = await createRealDshWebHost(t, { baseDir: snap })
    const before = await cold.rt.readSessionEvidence(writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
    assert.deepEqual([roomReceivesOf(before.events).length, repliesOf(before.events).length], expected.before, label)
    let calls = 0
    const base = cold.rt.deliver
    cold.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.role === 'room') calls += 1
      return base.call(this, args)
    }
    assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    if (expected.calls === 1) {
      await settle(() => calls === 1 && !cold.rt.roomActive(room.id), 6000, `${label}: recovery did not finish`)
    } else {
      await delay(600)
      await settle(() => !cold.rt.roomActive(room.id), 5000)
    }
    const coldWriter = cold.root.get('agents')?.get(writerSid)
    if (coldWriter) { await coldWriter.whenIdle(); await cold.root.sessions.flush(coldWriter.session) }
    await cold.rt.ledger.flush()
    assert.equal(calls, expected.calls, `${label}: unexpected delivery count`)
    const witnessSnap = cold.snapshotCrashDisk()
    await cold.dispose()
    const witness = await createRealDshWebHost(t, { baseDir: witnessSnap })
    const after = await witness.rt.readSessionEvidence(writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
    assert.deepEqual([roomReceivesOf(after.events).length, repliesOf(after.events).length], expected.after, label)
    assert.equal(witness.rt.ledger.records(book).filter(e => e.event === 'dispatched' && e.targetSeq === record.seq && e.botId === writer.id && e.proof === 'native').length, 1, label)
    assert.equal((await witness.postBot('room-chat', { roomId: room.id })).body.value.items.filter(it => it.requestId === rid).length, 1, label)
    await witness.dispose()
  }

  await verifyColdCut(cutUnreceived, 'late-ledger unreceived', { before: [0, 0], calls: 1, after: [1, 1] })
  await verifyColdCut(cutUnreplied, 'late-ledger unreplied', { before: [1, 0], calls: 0, after: [1, 0] })
  await verifyColdCut(cutReplied, 'late-ledger replied', { before: [1, 1], calls: 0, after: [1, 1] })
})

test('PR #3128 R14 P1-2: durable supersede before member receipt preserves member recovery across three cold cuts, live completion, and post-supersede stop', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const setupPostSupersedeHost = async () => {
    const rid = randomUUID()
    const marker = `POST-SUPERSEDE-R14-${randomUUID()}`
    const memberStreamEntered = Promise.withResolvers()
    const memberStreamHold = Promise.withResolvers()
    const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t, async (options) => {
      if ((options.messages ?? []).some(m => m.role === 'user' && textOf(m).includes(marker))) {
        memberStreamEntered.resolve(options.sessionId)
        await memberStreamHold.promise
      }
    })
    const text = `@${writer.name} ${marker}`
    const book = `group-${room.id}`
    const ledger = interceptRoomLedgerWrite(host.rt, room.id, rid)
    const maintenance = Promise.withResolvers()
    const enteredMaintenance = Promise.withResolvers()
    const nativeRequest = Promise.withResolvers()
    const allowNative = Promise.withResolvers()
    const offReq = host.root.on('agent/request', async (payload, next) => {
      if (payload?.agent?.id === sid) {
        nativeRequest.resolve()
        await allowNative.promise
      }
      return next()
    })
    const maintained = agent.runMaintenance(() => {
      enteredMaintenance.resolve()
      return maintenance.promise
    })
    let sessionWriteBlock
    const unblock = () => {
      sessionWriteBlock?.unblock()
      sessionWriteBlock = undefined
    }
    const origFlush = host.root.sessions.flush
    const deliverEntered = Promise.withResolvers()
    const allowDeliver = Promise.withResolvers()
    const origDeliver = host.rt.deliver
    host.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.role === 'room' && args.text.includes(marker)) {
        deliverEntered.resolve({ sid: args.sessionId, seqs: args.ledgerDispatchSeqs })
        await allowDeliver.promise
      }
      return origDeliver.call(this, args)
    }
    t.after(() => {
      unblock()
      host.rt.deliver = origDeliver
      offReq()
      maintenance.resolve()
      allowNative.resolve()
      allowDeliver.resolve()
      memberStreamHold.resolve()
      ledger.release()
      ledger.restore()
      host.holdGate.resolve()
    })

    await withTimeout(enteredMaintenance.promise, 5000, 'maintenance not entered')
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    round.nudge()
    const record = await withTimeout(ledger.pausedEntered, 5000, 'ledger append not reached')
    maintenance.resolve()
    await maintained
    await withTimeout(nativeRequest.promise, 5000, 'native request not reached')
    assert.equal(await origFlush.call(host.root.sessions, agent.session), true)
    await host.rt.save()
    ledger.release()
    await host.rt.ledger.written(book)

    sessionWriteBlock = blockSessionDiskWrites(host.dshDir, sid)

    allowNative.resolve()
    const admitted = await withTimeout(deliverEntered.promise, 5000, 'writer deliver not reached')
    assert.deepEqual(admitted.seqs, [record.seq])

    // Restore room write permissions and wait for durable supersede WHILE writer is still held before delivery!
    unblock()
    assert.equal(await origFlush.call(host.root.sessions, agent.session), true)
    const supersedesOf = h => h.rt.ledger.records(book).filter(e => e.event === 'supersede' && e.targetSeq === record.seq && h.rt.ledger.isPersisted(book, e))
    await settle(() => supersedesOf(host).length === 1, 6000, 'durable supersede did not persist')
    await host.rt.ledger.flush()

    return {
      host, room, sid, writer, writerSid: admitted.sid, rid, text, book, record,
      allowDeliver, memberStreamEntered, memberStreamHold, origFlush, supersedesOf,
    }
  }

  const roomReceivesOf = events => (events ?? []).filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  const repliesOf = events => (events ?? []).filter(e => e.type === 'assistant/message')

  // Part 1: post-supersede three cold cuts + live host completion control.
  {
    const s = await setupPostSupersedeHost()
    const cut1Unreceived = s.host.snapshotCrashDisk()

    s.allowDeliver.resolve()
    await withTimeout(s.memberStreamEntered.promise, 5000, 'writer stream not entered')
    const writerAgent = s.host.root.get('agents')?.get(s.writerSid)
    assert.ok(writerAgent)
    assert.equal(await s.origFlush.call(s.host.root.sessions, writerAgent.session), true)
    await s.host.rt.ledger.flush()
    const cut2Unreplied = s.host.snapshotCrashDisk()

    s.memberStreamHold.resolve()
    s.host.holdGate.resolve()
    await settle(() => !s.host.rt.roomActive(s.room.id), 5000)
    await writerAgent.whenIdle()
    assert.equal(await s.origFlush.call(s.host.root.sessions, writerAgent.session), true)
    await s.host.rt.ledger.flush()
    const cut3Replied = s.host.snapshotCrashDisk()
    await s.host.dispose()

    // Live uninterrupted control on cut3 must have strictly 1 input & 1 reply + durable native proof.
    const verifyCut = async (snap, label, expected) => {
      const cold = await createRealDshWebHost(t, { baseDir: snap })
      assert.equal(s.supersedesOf(cold).length, 1, `${label}: supersede must be durable on disk`)
      assert.equal((await cold.postBot('room-chat', { roomId: s.room.id })).body.value.items.filter(it => it.requestId === s.rid).length, 1, label)
      const before = await cold.rt.readSessionEvidence(s.writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
      assert.deepEqual([roomReceivesOf(before.events).length, repliesOf(before.events).length], expected.before, label)
      let calls = 0
      const base = cold.rt.deliver
      cold.rt.deliver = async function (args) {
        if (args.roomId === s.room.id && args.toId === s.writer.id && args.role === 'room') calls += 1
        return base.call(this, args)
      }
      assert.deepEqual((await cold.postBot('send', { sessionId: s.room.id, requestId: s.rid, text: s.text })).body, { ok: true, value: true })
      if (expected.calls === 1) {
        await settle(() => calls === 1 && !cold.rt.roomActive(s.room.id), 6000, `${label}: cold recovery did not deliver`)
      } else {
        await delay(600)
        await settle(() => !cold.rt.roomActive(s.room.id), 5000)
      }
      const coldWriter = cold.root.get('agents')?.get(s.writerSid)
      if (coldWriter) { await coldWriter.whenIdle(); await cold.root.sessions.flush(coldWriter.session) }
      await cold.rt.ledger.flush()
      assert.equal(calls, expected.calls, `${label}: unexpected delivery count`)
      const witnessSnap = cold.snapshotCrashDisk()
      await cold.dispose()
      const witness = await createRealDshWebHost(t, { baseDir: witnessSnap })
      const after = await witness.rt.readSessionEvidence(s.writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
      assert.deepEqual([roomReceivesOf(after.events).length, repliesOf(after.events).length], expected.after, label)
      assert.equal(witness.rt.ledger.records(s.book).filter(e => e.event === 'dispatched' && e.targetSeq === s.record.seq && e.botId === s.writer.id && e.proof === 'native').length, 1, label)
      assert.equal((await witness.postBot('room-chat', { roomId: s.room.id })).body.value.items.filter(it => it.requestId === s.rid).length, 1, label)
      await witness.dispose()
    }

    await verifyCut(cut1Unreceived, 'post-supersede unreceived', { before: [0, 0], calls: 1, after: [1, 1] })
    await verifyCut(cut2Unreplied, 'post-supersede unreplied', { before: [1, 0], calls: 0, after: [1, 0] })
    await verifyCut(cut3Replied, 'post-supersede replied', { before: [1, 1], calls: 0, after: [1, 1] })
  }

  // Part 2: stop-room-work AFTER durable supersede (before member receipt) persists cancellation and never revives.
  {
    const s = await setupPostSupersedeHost()
    assert.deepEqual((await s.host.postBot('stop-room-work', { roomId: s.room.id })).body, { ok: true, value: true })
    const cancelRec = s.host.rt.ledger.records(s.book).find(e => e.event === 'dispatched' && e.targetSeq === s.record.seq && e.cancelled === true)
    assert.ok(cancelRec && s.host.rt.ledger.isPersisted(s.book, cancelRec), 'stop after durable supersede must persist cancellation')
    const stoppedCut = s.host.snapshotCrashDisk()

    s.allowDeliver.resolve()
    s.memberStreamHold.resolve()
    s.host.holdGate.resolve()
    await settle(() => !s.host.rt.roomActive(s.room.id), 5000)
    await delay(500)
    const origWriter = s.host.root.get('agents')?.get(s.writerSid)
    if (origWriter) await s.origFlush.call(s.host.root.sessions, origWriter.session)
    const liveEv = await s.host.rt.readSessionEvidence(s.writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
    assert.equal(roomReceivesOf(liveEv.events).length, 0, 'releasing held deliver after post-supersede stop must not enqueue')
    await s.host.dispose()

    const cold = await createRealDshWebHost(t, { baseDir: stoppedCut })
    assert.equal(s.supersedesOf(cold).length, 1)
    let coldCalls = 0
    const base = cold.rt.deliver
    cold.rt.deliver = async function (args) {
      if (args.roomId === s.room.id && args.toId === s.writer.id && args.role === 'room') coldCalls += 1
      return base.call(this, args)
    }
    assert.deepEqual((await cold.postBot('send', { sessionId: s.room.id, requestId: s.rid, text: s.text })).body, { ok: true, value: true })
    await delay(600)
    assert.equal(cold.rt.roomActive(s.room.id), false)
    assert.equal(coldCalls, 0, 'cold retry must never revive post-supersede stopped invite')
    assert.equal((await cold.postBot('room-chat', { roomId: s.room.id })).body.value.items.filter(it => it.requestId === s.rid).length, 1)
  }
})

test('PR #3128 R15 P1: native room turn failing before group_relay hands orphaned roomInbox post to same-host ledger recovery (auto, concurrent retry, and stop guard)', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const roomReceivesOf = events => (events ?? []).filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  const repliesOf = events => (events ?? []).filter(e => e.type === 'assistant/message')

  const setupFailedNativeRelay = async () => {
    const rid = randomUUID()
    const marker = `FAIL-RELAY-R15-${randomUUID()}`
    const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
    const text = `@${writer.name} ${marker}`
    const book = `group-${room.id}`

    const realAppendFile = installLedgerAppendHook()
    const appendEntered = Promise.withResolvers()
    const releaseAppend = Promise.withResolvers()
    let intercepted = false
    realAppendFile.set(async (path, data, proceed) => {
      if (
        !intercepted
        && typeof path === 'string'
        && path.startsWith(host.baseDir + sep)
        && typeof data === 'string'
        && data.includes(rid)
        && data.includes('"dispatch":"pending"')
      ) {
        intercepted = true
        appendEntered.resolve()
        await releaseAppend.promise
      }
      return proceed()
    })

    const maintenance = Promise.withResolvers()
    const enteredMaintenance = Promise.withResolvers()
    const relayStreamReached = Promise.withResolvers()
    const releaseRelayError = Promise.withResolvers()
    const offStream = host.root.on('llm/stream', (options, next) => (
      options.sessionId === sid && (options.messages ?? []).some(m => m.source?.rpcId === rid || textOf(m).includes(marker))
        ? (async function* () {
            relayStreamReached.resolve()
            await releaseRelayError.promise
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', message: 'simulated room relay failure before group_relay' } } }
          })()
        : next()
    ), { prepend: true })
    const maintained = agent.runMaintenance(() => {
      enteredMaintenance.resolve()
      return maintenance.promise
    })

    const deliveries = []
    const origDeliver = host.rt.deliver
    host.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.role === 'room' && args.text.includes(marker)) {
        deliveries.push({ sid: args.sessionId, seqs: args.ledgerDispatchSeqs })
      }
      return origDeliver.call(this, args)
    }
    t.after(() => {
      releaseAppend.resolve()
      realAppendFile.restore()
      offStream()
      host.rt.deliver = origDeliver
      maintenance.resolve()
      releaseRelayError.resolve()
      host.holdGate.resolve()
    })

    await withTimeout(enteredMaintenance.promise, 5000, 'maintenance not entered')
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    round.nudge()
    await withTimeout(appendEntered.promise, 5000, 'real appendFile not entered')
    maintenance.resolve()
    await maintained
    await withTimeout(relayStreamReached.promise, 5000, 'relay stream not entered')
    const record = host.rt.ledger.records(book).find(r => r.rpcId === rid && r.dispatch === 'pending')
    assert.ok(record)
    assert.equal(host.rt.ledger.isPersisted(book, record), false)
    assert.equal(host.rt.roomInbox.get(room.id)?.filter(p => p.rpcId === rid).length, 1)
    assert.equal(await host.root.sessions.flush(agent.session), true)

    const toolCallsBefore = agent.session.snapshotEvents().filter(e => e.type === 'tool/call').length
    releaseRelayError.resolve()
    await agent.whenIdle()
    assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'tool/call').length, toolCallsBefore, 'group_relay must not have been called')
    assert.equal(host.rt.roomInbox.get(room.id)?.filter(p => p.rpcId === rid).length ?? 0, 1, 'uncommitted ledger row must keep orphaned roomInbox post until appendFile commits')

    return { host, room, sid, agent, writer, rid, marker, text, book, record, releaseAppend, deliveries }
  }

  // Branch A: automatic same-host recovery without retry + concurrent same-ID retry does not duplicate.
  {
    const s = await setupFailedNativeRelay()
    s.releaseAppend.resolve()
    await s.host.rt.ledger.written(s.book)
    const supersedesOf = h => h.rt.ledger.records(s.book).filter(e => e.event === 'supersede' && e.targetSeq === s.record.seq && h.rt.ledger.isPersisted(s.book, e))
    await settle(() => supersedesOf(s.host).length === 1, 5000, 'supersede must persist')
    assert.equal(s.host.rt.roomInbox.get(s.room.id)?.filter(p => p.rpcId === s.rid).length ?? 0, 0, 'persisted ledger commit must release orphaned roomInbox entry')
    s.host.holdGate.resolve()

    // Overlap with same-ID retry while automatic recovery is settling: must execute strictly once.
    const retryPromise = s.host.postBot('send', { sessionId: s.room.id, requestId: s.rid, text: s.text })
    await settle(() => s.deliveries.length >= 1 && !s.host.rt.roomActive(s.room.id), 6000, 'same-host recovery did not complete after failed native relay')
    assert.deepEqual((await retryPromise).body, { ok: true, value: true })
    assert.deepEqual((await s.host.postBot('send', { sessionId: s.room.id, requestId: s.rid, text: s.text })).body, { ok: true, value: true })
    await delay(400)

    const writerSid = s.host.rt.roomOf(s.room.id).sessions[s.writer.id]
    const liveWriter = s.host.root.get('agents')?.get(writerSid)
    if (liveWriter) { await liveWriter.whenIdle(); await s.host.root.sessions.flush(liveWriter.session) }
    await s.host.rt.ledger.flush()

    assert.equal(s.deliveries.length, 1, 'same-host recovery + overlapping same-ID retries must deliver strictly once')
    assert.deepEqual(s.deliveries[0].seqs, [s.record.seq])
    const witness = await createRealDshWebHost(t, { baseDir: s.host.snapshotCrashDisk() })
    const disk = await witness.rt.readSessionEvidence(writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
    assert.deepEqual([roomReceivesOf(disk.events).length, repliesOf(disk.events).length], [1, 1])
    assert.equal(witness.rt.ledger.records(s.book).filter(e => e.event === 'dispatched' && e.targetSeq === s.record.seq && e.botId === s.writer.id && e.proof === 'native').length, 1)
    assert.equal((await witness.postBot('room-chat', { roomId: s.room.id })).body.value.items.filter(it => it.requestId === s.rid).length, 1)
    assert.equal((await s.host.postBot('group-search', { roomId: s.room.id, query: s.marker })).body.value.results.length, 1, 'live group-search must find lone recovered message once')
    assert.equal((await witness.postBot('group-search', { roomId: s.room.id, query: s.marker })).body.value.results.length, 1, 'cold group-search must find lone recovered message once')
    await witness.dispose()
    await s.host.dispose()
  }

  // Branch B: stop-room-work after failed native relay persists cancellation and blocks live + cold revival.
  {
    const s = await setupFailedNativeRelay()
    const stopPromise = s.host.postBot('stop-room-work', { roomId: s.room.id })
    s.releaseAppend.resolve()
    await s.host.rt.ledger.written(s.book)
    assert.deepEqual((await stopPromise).body, { ok: true, value: true })
    const cancelRec = s.host.rt.ledger.records(s.book).find(e => e.event === 'dispatched' && e.targetSeq === s.record.seq && e.cancelled === true)
    assert.ok(cancelRec && s.host.rt.ledger.isPersisted(s.book, cancelRec), 'stop after failed relay must persist cancellation')
    s.host.holdGate.resolve()
    await settle(() => !s.host.rt.roomActive(s.room.id), 5000)
    await delay(600)
    assert.deepEqual((await s.host.postBot('send', { sessionId: s.room.id, requestId: s.rid, text: s.text })).body, { ok: true, value: true })
    await delay(400)
    assert.equal(s.deliveries.length, 0, 'same-host auto-recovery and retry must not revive stopped invite')

    const stopSnap = s.host.snapshotCrashDisk()
    await s.host.dispose()
    const cold = await createRealDshWebHost(t, { baseDir: stopSnap })
    let coldCalls = 0
    const base = cold.rt.deliver
    cold.rt.deliver = async function (args) {
      if (args.roomId === s.room.id && args.toId === s.writer.id && args.role === 'room') coldCalls += 1
      return base.call(this, args)
    }
    assert.deepEqual((await cold.postBot('send', { sessionId: s.room.id, requestId: s.rid, text: s.text })).body, { ok: true, value: true })
    await delay(500)
    assert.equal(coldCalls, 0, 'cold retry must not revive stopped failed-relay invite')
    assert.equal((await cold.postBot('room-chat', { roomId: s.room.id })).body.value.items.filter(it => it.requestId === s.rid).length, 1)
  }
})

test('PR #3128 R15 P2: native startRound opening save failure recovers once without duplicating user message in member prompt context', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const rid = randomUUID()
  const marker = `START-ROUND-DEDUP-R15-${randomUUID()}`
  const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
  const text = `@${writer.name} ${marker}`
  const book = `group-${room.id}`

  const realAppendFile = installLedgerAppendHook()
  const appendEntered = Promise.withResolvers()
  const releaseAppend = Promise.withResolvers()
  let intercepted = false
  realAppendFile.set(async (path, data, proceed) => {
    if (
      !intercepted
      && typeof path === 'string'
      && path.startsWith(host.baseDir + sep)
      && typeof data === 'string'
      && data.includes(rid)
      && data.includes('"dispatch":"pending"')
    ) {
      intercepted = true
      appendEntered.resolve()
      await releaseAppend.promise
    }
    return proceed()
  })

  const maintenance = Promise.withResolvers()
  const enteredMaintenance = Promise.withResolvers()
  const relayPaused = Promise.withResolvers()
  const allowRelay = Promise.withResolvers()
  const offStream = host.root.on('llm/stream', (options, next) => (
    options.sessionId === sid && (options.messages ?? []).some(m => m.source?.rpcId === rid || textOf(m).includes(marker))
      ? (async function* () {
          relayPaused.resolve()
          await allowRelay.promise
          yield* next()
        })()
      : next()
  ), { prepend: true })
  const maintained = agent.runMaintenance(() => {
    enteredMaintenance.resolve()
    return maintenance.promise
  })

  const deliveries = []
  const origDeliver = host.rt.deliver
  host.rt.deliver = async function (args) {
    if (args.roomId === room.id && args.toId === writer.id && args.role === 'room') {
      deliveries.push({ sid: args.sessionId, seqs: args.ledgerDispatchSeqs })
    }
    return origDeliver.call(this, args)
  }
  const origSave = host.rt.save
  let saveFailed = 0
  t.after(() => {
    releaseAppend.resolve()
    realAppendFile.restore()
    offStream()
    host.rt.deliver = origDeliver
    host.rt.save = origSave
    maintenance.resolve()
    allowRelay.resolve()
    host.holdGate.resolve()
  })

  await withTimeout(enteredMaintenance.promise, 5000, 'maintenance not entered')
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  round.nudge()
  await withTimeout(appendEntered.promise, 5000, 'real appendFile not entered')
  maintenance.resolve()
  await maintained
  await withTimeout(relayPaused.promise, 5000, 'relay stream not entered')
  const record = host.rt.ledger.records(book).find(r => r.rpcId === rid && r.dispatch === 'pending')
  assert.ok(record)
  assert.equal(await host.root.sessions.flush(agent.session), true)

  releaseAppend.resolve()
  await host.rt.ledger.written(book)
  const supersedesOf = h => h.rt.ledger.records(book).filter(e => e.event === 'supersede' && e.targetSeq === record.seq && h.rt.ledger.isPersisted(book, e))
  await settle(() => supersedesOf(host).length === 1, 5000, 'supersede must persist')

  // Let opener round end so group_relay enters startRound -> runRoundFrom (not joinRound).
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'opener round did not settle')
  await host.rt.save()

  // Inject one-shot EIO on the opening rt.save() of startRound before member slots are armed.
  host.rt.save = async function (...args) {
    const startingRound = [...host.rt.roomProgress.values()].find(p => p.roomId === room.id)
    if (saveFailed === 0 && startingRound?.starting && !host.rt.roomInbox.get(room.id)?.some(p => p.rpcId === rid)) {
      saveFailed += 1
      throw Object.assign(new Error('R15 P2 test: opening save EIO once'), { code: 'EIO' })
    }
    return origSave.apply(this, args)
  }

  allowRelay.resolve()
  await agent.whenIdle()
  assert.equal(saveFailed, 1)

  await settle(() => deliveries.length === 1 && !host.rt.roomActive(room.id), 6000, 'failed native startRound did not auto recover')
  const writerSid = host.rt.roomOf(room.id).sessions[writer.id]
  const liveWriter = host.root.get('agents')?.get(writerSid)
  assert.ok(liveWriter)
  await liveWriter.whenIdle()
  assert.equal(await host.root.sessions.flush(liveWriter.session), true)
  await host.rt.ledger.flush()

  const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  const disk = await cold.rt.readSessionEvidence(writerSid, ioTimeoutSignal(5000), { preferPersisted: true })
  const memberInputs = disk.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  const memberReplies = disk.events.filter(e => e.type === 'assistant/message')
  assert.deepEqual([memberInputs.length, memberReplies.length], [1, 1])
  assert.deepEqual(deliveries[0].seqs, [record.seq])
  const promptMarkerCount = String(textOf(memberInputs[0].data)).split(marker).length - 1
  assert.equal(promptMarkerCount, 1, 'recovered member prompt must contain the user message strictly once, never duplicated')
  const logCopies = host.rt.roomOf(room.id).log.filter(line => line.text?.includes(marker) && line.botId === undefined && line.event === undefined)
  assert.equal(logCopies.length, 1, 'room.log must contain strictly one copy of the user message')
  assert.equal(logCopies[0].session === true && (logCopies[0].rpcId === rid || typeof logCopies[0].messageId === 'string'), true)
  assert.equal((await cold.postBot('room-chat', { roomId: room.id })).body.value.items.filter(it => it.requestId === rid).length, 1)
  assert.equal((await host.postBot('group-search', { roomId: room.id, query: marker })).body.value.results.length, 1, 'live group-search must hit once after opening save recovery')
  assert.equal((await cold.postBot('group-search', { roomId: room.id, query: marker })).body.value.results.length, 1, 'cold group-search must hit once after opening save recovery')
})
