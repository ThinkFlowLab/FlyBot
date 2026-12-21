import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createRealDshWebHost, settle } from './web-dm-send-durability-helpers.js'

test('findAdmittedForSend skips member room.segments and fresh:true avoids cold archive scans while retries still deduplicate', async (t) => {
  const host = await createRealDshWebHost(t)
  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterFreshScan', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', {
    name: 'RoomFreshScan',
    members: [chief.id, writer.id],
    admin: chief.id,
  })).body.value

  const liveRoom = host.rt.roomOf(room.id)
  const roomSid = host.rt.sessionOfRoom(liveRoom)

  // Seed historical room.parts AND per-member room.segments[botId] (which belong to member Bots,
  // never to the group room's own user-prompt session).
  const oldRoomPartSid = `room-old-part-${randomUUID()}`
  const memberSegChief = `member-seg-chief-${randomUUID()}`
  const memberSegWriter = `member-seg-writer-${randomUUID()}`
  liveRoom.parts = [{ sessionId: oldRoomPartSid, endedAt: Date.now() - 60_000 }]
  liveRoom.segments = {
    [chief.id]: [{ sessionId: memberSegChief, endedAt: Date.now() - 60_000 }],
    [writer.id]: [{ sessionId: memberSegWriter, endedAt: Date.now() - 60_000 }],
  }

  const coldReads = []
  const origRead = host.rt.readSessionEvidence
  host.rt.readSessionEvidence = async (sid, signal, options) => {
    coldReads.push(sid)
    if (sid === oldRoomPartSid) {
      return {
        status: 'ok',
        persisted: true,
        source: 'persisted',
        events: [
          {
            seq: 1,
            type: 'user/message',
            data: { id: 'old-msg-1', source: { kind: 'user', rpcId: 'retry-on-old-part' }, content: [{ type: 'text', text: 'earlier' }] },
          },
        ],
      }
    }
    return origRead(sid, signal, options)
  }
  t.after(() => { host.rt.readSessionEvidence = origRead })

  // 1) Non-fresh retry scan must NEVER touch member execution segments in room.segments[botId],
  //    while still checking room.parts for crash-restart idempotency.
  coldReads.length = 0
  const retryHit = await host.rt.findAdmittedForSend({
    ref: room.id,
    sessionId: roomSid,
    requestId: 'retry-on-old-part',
    callerSupplied: true,
    freshAttempt: false,
  })
  assert.equal(retryHit.admitted, true)
  assert.equal(retryHit.sessionId, oldRoomPartSid)
  assert.equal(retryHit.durable, true)
  assert.ok(!coldReads.includes(memberSegChief), 'must never read member room.segments[chief]')
  assert.ok(!coldReads.includes(memberSegWriter), 'must never read member room.segments[writer]')
  assert.ok(coldReads.includes(oldRoomPartSid), 'non-fresh retry must still inspect room.parts')

  // 2) Brand-new fresh:true send over HTTP skips ALL cold archive scans (0 cold readSessionEvidence calls)
  //    AND avoids a redundant cold recoverPendingRoomLedgerDispatches pre-read before prompt().
  coldReads.length = 0
  const freshReqId = randomUUID()
  const freshRes = await host.postBot('send', {
    sessionId: room.id,
    requestId: freshReqId,
    fresh: true,
    text: 'fresh group hello',
  })
  assert.deepEqual(freshRes.body, { ok: true, value: true })
  assert.equal(coldReads.length, 0, `fresh first-attempt send must perform 0 cold archive reads, saw: ${coldReads.join(', ')}`)

  // 3) Replaying the same requestId with fresh:true in the same host process is still deduplicated
  //    in O(1) via in-memory/live/ledger checks without issuing a second prompt.
  const { agent: roomAgent } = await host.root.sessionController.resolveAgent(roomSid)
  await settle(() => roomAgent.status === 'idle', 8000, 'room agent did not settle')
  const replayRes = await host.postBot('send', {
    sessionId: room.id,
    requestId: freshReqId,
    fresh: true,
    text: 'fresh group hello',
  })
  assert.deepEqual(replayRes.body, { ok: true, value: true })
  const landedCount = roomAgent.session.snapshotEvents()
    .filter(ev => ev.type === 'user/message' && ev.data?.source?.rpcId === freshReqId).length
  assert.equal(landedCount, 1, 'same-process duplicate with fresh:true must still be deduplicated')

  // 4) IM/API-prefixed requestIds ignore fresh:true and still run full cold-part deduplication.
  const oldImReqId = `im:test:${randomUUID()}`
  const oldRoomPartSid2 = `room-old-part-2-${randomUUID()}`
  liveRoom.parts = [{ sessionId: oldRoomPartSid2, endedAt: Date.now() - 60_000 }]
  host.rt.readSessionEvidence = async (sid, signal, options) => {
    coldReads.push(sid)
    if (sid === oldRoomPartSid2) {
      return {
        status: 'ok',
        persisted: true,
        source: 'persisted',
        events: [
          {
            seq: 1,
            type: 'user/message',
            data: { id: 'old-im-1', source: { kind: 'user', rpcId: oldImReqId }, content: [{ type: 'text', text: 'im earlier' }] },
          },
        ],
      }
    }
    return origRead(sid, signal, options)
  }
  coldReads.length = 0
  const imRes = await host.postBot('send', {
    sessionId: room.id,
    requestId: oldImReqId,
    fresh: true,
    text: 'im earlier',
  })
  assert.deepEqual(imRes.body, { ok: true, value: true })
  assert.ok(coldReads.includes(oldRoomPartSid2), 'im: requests must ignore fresh:true and still scan cold parts')
  await settle(() => roomAgent.status === 'idle' && !host.rt.roomActive(room.id), 10000, 'room did not settle before teardown')
})

test('room-chat projects pending room inbox user messages immediately, emits room feed on inbox splice, and dedupes on commit', async (t) => {
  const host = await createRealDshWebHost(t)
  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterPendingInbox', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', {
    name: 'RoomPendingInbox',
    members: [chief.id, writer.id],
    admin: chief.id,
  })).body.value

  const liveRoom = host.rt.roomOf(room.id)
  const roomSid = host.rt.sessionOfRoom(liveRoom)
  const { agent: roomAgent } = await host.root.sessionController.resolveAgent(roomSid)

  // Capture initial tip from room-chat before holding maintenance.
  const initialPage = (await host.postBot('room-chat', { roomId: room.id })).body.value
  assert.ok(initialPage.tip, 'initial room-chat must return tip')

  // Observe room feed signals to verify agent/inbox/spliced triggers roomChanged(room.id).
  const roomFeedEvents = []
  const origPublish = host.rt.publishFeed
  host.rt.publishFeed = (event, data) => {
    if (event === 'room' && data?.roomId === room.id) roomFeedEvents.push(data)
    return origPublish?.(event, data)
  }
  t.after(() => { host.rt.publishFeed = origPublish })

  // Hold the room agent in maintenance so POST /send confirms durable in agent.inbox
  // without yet committing a user/message event.
  const enteredMaint = Promise.withResolvers()
  const releaseMaint = Promise.withResolvers()
  const maintPromise = roomAgent.runMaintenance(async () => {
    enteredMaint.resolve()
    await releaseMaint.promise
  })
  t.after(() => { releaseMaint.resolve() })
  await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maintenance did not enter'))])

  const rid = randomUUID()
  const text = '测试消息不用管。'
  const sendRes = await host.postBot('send', {
    sessionId: room.id,
    requestId: rid,
    fresh: true,
    mode: 'queue',
    text,
  })
  assert.deepEqual(sendRes.body, { ok: true, value: true })

  // 1) agent/inbox/spliced must publish a `room` feed signal so clients refresh promptly.
  await settle(() => roomFeedEvents.length > 0, 5000, 'room feed signal not published on pending inbox splice')

  // 2) Incremental room-chat refresh (`after: initialPage.tip`) MUST NOT short-circuit to empty;
  //    it must fall through and expose the pending inbox user item in top-level `pendingInbox`
  //    (NOT mixed into paginated `items[]` so Mobile outbox reconciliation and rollover backfill
  //    never treat uncommitted inbox rows as durable/archived history).
  const whileQueued = (await host.postBot('room-chat', {
    roomId: room.id,
    after: initialPage.tip,
  })).body.value
  assert.notEqual(whileQueued.incremental, true, 'pending inbox change must fall through to full newest page')
  assert.equal(
    whileQueued.items.filter(item => item.kind === 'user' && item.requestId === rid).length,
    0,
    'uncommitted inbox message must stay out of paginated items[]',
  )
  const queuedMatches = (whileQueued.pendingInbox ?? []).filter(item => item.kind === 'user' && item.requestId === rid)
  assert.equal(queuedMatches.length, 1, 'pending inbox user message must appear in room-chat pendingInbox immediately')
  assert.equal(queuedMatches[0].text, text)
  assert.equal(queuedMatches[0].live, true)
  assert.equal(queuedMatches[0].durable, undefined, 'uncommitted inbox projection must not claim durable:true')
  assert.ok(whileQueued.tip?.pendingInboxSig, 'tip must carry pendingInboxSig while inbox has pending user messages')

  // 3) Release maintenance so the room agent commits the real user/message and clears inbox.
  releaseMaint.resolve()
  await maintPromise
  await settle(() => roomAgent.status === 'idle' && !host.rt.roomActive(room.id), 10000, 'room turn did not settle')

  // 4) Incremental refresh from `whileQueued.tip` (which had pendingInboxSig) must fall through,
  //    clear `pendingInbox`, and expose strictly one committed durable user item in `items[]`.
  const afterCommit = (await host.postBot('room-chat', {
    roomId: room.id,
    after: whileQueued.tip,
  })).body.value
  assert.notEqual(afterCommit.incremental, true, 'leaving pending inbox state must fall through to full newest page')
  assert.deepEqual(afterCommit.pendingInbox, [], 'committed room-chat must clear pendingInbox')
  const committedMatches = afterCommit.items.filter(item => item.kind === 'user' && item.requestId === rid)
  assert.equal(committedMatches.length, 1, 'committed room-chat must have strictly one row for the message')
  assert.equal(committedMatches[0].text, text)
  assert.equal(committedMatches[0].live, undefined)
  assert.equal(committedMatches[0].durable, true)
  assert.equal(afterCommit.tip?.pendingInboxSig, undefined)
})
