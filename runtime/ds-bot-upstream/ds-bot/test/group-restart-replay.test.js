import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 4000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(15)
  }
  assert.fail(`timed out waiting for ${label}`)
}

const homeDisposers = new Map()

function makeHarness(t, { home: existingHome } = {}) {
  const home = existingHome ?? mkdtempSync(join(tmpdir(), 'ds-bot-3719-'))
  let disposers = homeDisposers.get(home)
  if (!existingHome) {
    disposers = new Set()
    homeDisposers.set(home, disposers)
  }

  const ctx = fakeContext()
  const workspaces = new Map()
  const agents = new Map()
  const sessions = new Map()
  const delivered = []
  let seqId = 0

  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-v4-flash' }],
      resolveModelInfo: async () => ({}),
    },
    workspaceRegistry: {
      get: id => workspaces.get(id),
      resolveByPath: async () => undefined,
      create: async (path) => {
        const ws = { id: `w${workspaces.size + 1}`, path }
        workspaces.set(ws.id, ws)
        return ws
      },
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++seqId}` }),
      resolveAgent: async (sessionId) => {
        let agent = agents.get(sessionId)
        if (!agent) {
          const evs = []
          const session = { id: sessionId, snapshotEvents: () => [...evs] }
          agent = {
            id: sessionId,
            status: 'idle',
            session,
            inbox: { nextTurn: [], nextStep: [], remove: () => false },
            followup: () => {},
            whenIdle: async () => {},
            _events: evs,
          }
          agents.set(sessionId, agent)
          sessions.set(sessionId, session)
        }
        return { agent }
      },
      selectModel: async () => {},
      prompt: async () => ({ accepted: true }),
      page: async () => ({ events: [] }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: {
      get: id => sessions.get(id),
      flush: async () => true,
    },
    agents,
    sessionPersistence: {
      open: async () => ({ read: async () => ({ events: [] }), close: async () => {} }),
    },
  })

  const rt = createRuntime(ctx, { home })
  rt.deliver = async (args) => {
    delivered.push(args)
    return { ok: true }
  }
  const disposeCtx = () => ctx.dispose()
  if (disposers) disposers.add(disposeCtx)
  else t.after(disposeCtx)
  if (!existingHome) {
    t.after(async () => {
      const fns = [...(homeDisposers.get(home) ?? [])]
      homeDisposers.delete(home)
      await Promise.allSettled(fns.map(fn => fn()))
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })
  }

  return { home, ctx, rt, agents, sessions, delivered }
}

function legacyRelayTurnEvents({ seqBase, rpcId, inboxId, text, from, anchor, time, content }) {
  const callId = `call-${rpcId}`
  const msgContent = content ?? [{ type: 'text', text }]
  return [
    {
      seq: seqBase,
      type: 'user/message',
      time,
      data: {
        id: inboxId,
        content: msgContent,
        source: { kind: 'user', rpcId },
      },
    },
    {
      seq: seqBase + 1,
      type: 'tool/call',
      time: time + 5,
      data: { callId, name: 'group_relay', arguments: JSON.stringify({ roundId: `r-${rpcId}` }) },
    },
    {
      seq: seqBase + 2,
      type: 'tool/result',
      time: time + 10,
      data: {
        callId,
        message: {
          toolCallId: callId,
          content: [{ type: 'text', text: JSON.stringify({ from, anchor }) }],
        },
      },
    },
    {
      seq: seqBase + 3,
      type: 'turn/end',
      time: time + 15,
      data: { reason: { kind: 'yielded' } },
    },
  ]
}

test('upgrade from v0.4.9 legacy ledger (round without userIdentities/anchor, session line without rpcId/messageId, redacted eventSeq, and pre-upgrade interrupted turn) never replays old messages (#3719)', async (t) => {
  const { rt, delivered } = makeHarness(t)
  await rt.load()

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  const worker = { id: 'b2', name: 'Writer', role: 'Writer', sessionId: 'b2-own' }
  rt.state.bots = { [admin.id]: admin, [worker.id]: worker }
  rt.state.mainBotId = admin.id

  const roomSid = 'room-s1'
  const room = {
    id: 'r1',
    name: 'LegacyRoom',
    sessionId: roomSid,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id, worker.id],
    sessions: { [admin.id]: 'm-b1-part3', [worker.id]: 'm-b2-part3' },
    segments: {
      [admin.id]: [{ sessionId: 'm-b1-part2', endedAt: 1_733_000_000_000 }],
    },
    seen: { [admin.id]: 6, [worker.id]: 6 },
    seq: 6,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const book = `group-${room.id}`
  const t1 = 1_732_357_200_000 // 11-23
  const t2 = 1_732_360_000_000 // 11-23
  const t3 = 1_732_500_000_000 // 11-25 interrupted in v0.4.9
  const t4 = 1_732_957_200_000 // 11-30

  // Exact v0.4.9 ledger records on disk:
  // - Round 1 (11-23): anchor + session:true user line with eventSeq (NO rpcId/messageId) + Bot reply + round (NO userIdentities/anchor)
  // - Round 2 (11-23): anchor + session:true user line whose eventSeq was stripped by vault redaction + Bot reply + round (NO userIdentities/anchor)
  // - Round 3 (11-30): anchor + session:true user line with eventSeq + Bot reply + round (NO userIdentities/anchor)
  const legacyRecords = [
    { event: 'anchor', id: 'anc-1123-a', from: 1, time: t1 + 10 },
    { seq: 1, who: 'User', text: '11-23 status question', eventSeq: 1, eventSession: roomSid, session: true, time: t1 + 20 },
    { seq: 2, who: 'Chief', botId: admin.id, text: 'Status answered on 11-23', time: t1 + 500 },
    { event: 'round', from: 1, to: 2, passed: [], failed: [], time: t1 + 600 },

    { event: 'anchor', id: 'anc-1123-b', from: 3, time: t2 + 10 },
    { seq: 3, who: 'User', text: '11-23 redacted formatting request', session: true, time: t2 + 20 },
    { seq: 4, who: 'Chief', botId: admin.id, text: 'Formatted on 11-23', time: t2 + 500 },
    { event: 'round', from: 3, to: 4, passed: [], failed: [], time: t2 + 600 },

    { event: 'anchor', id: 'anc-1130', from: 5, time: t4 + 10 },
    { seq: 5, who: 'User', text: '11-30 decision reply', eventSeq: 11, eventSession: roomSid, session: true, time: t4 + 20 },
    { seq: 6, who: 'Chief', botId: admin.id, text: 'Decision logged on 11-30', time: t4 + 500 },
    { event: 'round', from: 5, to: 6, passed: [], failed: [], time: t4 + 600 },
  ]
  for (const rec of legacyRecords) rt.ledger.append(book, rec)
  await rt.ledger.written(book)

  const roomEvents = [
    ...legacyRelayTurnEvents({ seqBase: 1, rpcId: 'rpc-1123-a', inboxId: 'msg-1123-a', text: '11-23 status question', from: 1, anchor: 'anc-1123-a', time: t1 }),
    ...legacyRelayTurnEvents({ seqBase: 5, rpcId: 'rpc-1123-b', inboxId: 'msg-1123-b', text: '11-23 redacted formatting request', from: 3, anchor: 'anc-1123-b', time: t2 }),
    // Historical interrupted turn from v0.4.9 before the 11-30 completed legacy round (v0.4.9 wrote no cancelled tombstone)
    { seq: 9, type: 'user/message', time: t3, data: { id: 'msg-1125-int', content: [{ type: 'text', text: '11-25 aborted prompt' }], source: { kind: 'user', rpcId: 'rpc-1125-int' } } },
    { seq: 10, type: 'turn/end', time: t3 + 50, data: { reason: { kind: 'interrupted' } } },
    ...legacyRelayTurnEvents({ seqBase: 11, rpcId: 'rpc-1130', inboxId: 'msg-1130', text: '11-30 decision reply', from: 5, anchor: 'anc-1130', time: t4 }),
  ]

  // Legacy member part 2 events (no roomMessageIdentities / no ledgerDispatchSeqs) and fresh part 3
  const memberPart2Events = [
    { seq: 1, type: 'user/message', time: t1 + 100, data: { content: [{ type: 'text', text: '11-23 status question' }], source: { kind: 'ds-bot', role: 'room', roomId: room.id } } },
  ]
  rt.readSessionEvidence = async (sid) => {
    if (sid === roomSid) return { status: 'ok', persisted: true, events: roomEvents }
    if (sid === 'm-b1-part2') return { status: 'ok', persisted: true, events: memberPart2Events }
    return { status: 'ok', persisted: true, events: [] }
  }

  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  await delay(60)

  const pendingCreated = rt.ledger.records(book).filter(r => r.dispatch === 'pending')
  assert.equal(opened, 0, 'legacy v0.4.9 completed rounds must not open recovery rounds on upgrade')
  assert.deepEqual(pendingCreated, [], 'must not reconstruct dispatch:pending rows for settled v0.4.9 turns')
  assert.equal(delivered.length, 0, 'must not replay historical v0.4.9 user messages to member bots')
})

test('stale cold-reconstructed dispatch:pending row left by buggy v0.4.10 for an already-completed legacy v0.4.9 round is skipped and not replayed (#3719)', async (t) => {
  const { rt, delivered } = makeHarness(t)
  await rt.load()

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const roomSid = 'room-s2'
  const room = {
    id: 'r2',
    name: 'UpgradedFromBuggy0410',
    sessionId: roomSid,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: 'm-b1-part3' },
    seen: { [admin.id]: 11 },
    seq: 409,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const book = `group-${room.id}`
  const tOld = 1_732_357_200_000
  rt.ledger.append(book, { event: 'anchor', id: 'anc-old', from: 10, time: tOld + 10 })
  rt.ledger.append(book, { seq: 10, who: 'User', text: 'Old 11-23 request', eventSeq: 1, eventSession: roomSid, session: true, time: tOld + 20 })
  rt.ledger.append(book, { seq: 11, who: 'Chief', botId: admin.id, text: 'Old reply', time: tOld + 200 })
  rt.ledger.append(book, { event: 'round', from: 10, to: 11, passed: [], failed: [], time: tOld + 300 })
  // Buggy 0.4.10 falsely appended #409 with originTime + eventSeq + eventSession
  rt.ledger.append(book, {
    seq: 409,
    who: 'User',
    text: 'Old 11-23 request',
    rpcId: 'rpc-old-1123',
    messageId: 'msg-old-1123',
    eventSeq: 1,
    eventSession: roomSid,
    originTime: tOld,
    dispatch: 'pending',
    time: 1_733_920_000_000,
  })
  await rt.ledger.written(book)

  const roomEvents = legacyRelayTurnEvents({
    seqBase: 1,
    rpcId: 'rpc-old-1123',
    inboxId: 'msg-old-1123',
    text: 'Old 11-23 request',
    from: 10,
    anchor: 'anc-old',
    time: tOld,
  })
  rt.readSessionEvidence = async (sid) => {
    if (sid === roomSid) return { status: 'ok', persisted: true, events: roomEvents }
    return { status: 'ok', persisted: true, events: [] }
  }

  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  await delay(60)

  assert.equal(opened, 0, 'stale cold-reconstructed pending row already covered by legacy completed round must not open a round')
  assert.equal(delivered.length, 0, 'stale #409 must not be replayed to member bot')
})

test('deleted/re-imported ledger from room.log tail without event:round records never replays historical room session turns (#3719 / #3742)', async (t) => {
  const { rt, delivered } = makeHarness(t)
  await rt.load()

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const roomSid = 'room-s3'
  const tOld = 1_732_357_200_000
  const tTail = 1_733_800_000_000
  const room = {
    id: 'r3',
    name: 'ReimportedLedgerRoom',
    sessionId: roomSid,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: 'm-b1-live' },
    seen: { [admin.id]: 196 },
    seq: 196,
    // Simulates moving bot/ledger/group-r3.jsonl out of ledger/ and restarting:
    // rt.ledger.importer('group-', ...) seeds only room.log tail (seq 195..196, zero event:round/anchor records).
    log: [
      { seq: 195, who: 'User', text: 'Recent answered question', eventSeq: 9, eventSession: roomSid, session: true, time: tTail },
      { seq: 196, who: 'Chief', botId: admin.id, text: 'Recent answer', time: tTail + 500 },
    ],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const roomEvents = [
    // Ancient turn with relayFrom=10 (< minLedgerSeq=195)
    ...legacyRelayTurnEvents({ seqBase: 1, rpcId: 'rpc-ancient', inboxId: 'msg-ancient', text: 'Ancient 11-23 prompt', from: 10, anchor: 'anc-ancient', time: tOld }),
    // Ancient aborted turn strictly before the settled tail turn
    { seq: 5, type: 'user/message', time: tOld + 1000, data: { id: 'msg-aborted', content: [{ type: 'text', text: 'Old aborted prompt' }], source: { kind: 'user', rpcId: 'rpc-aborted' } } },
    { seq: 6, type: 'turn/end', time: tOld + 1100, data: { reason: { kind: 'error' } } },
    // Tail turn with relayFrom=195 already answered in room.log (seq 196 Bot reply & room.seen=196)
    ...legacyRelayTurnEvents({ seqBase: 9, rpcId: 'rpc-tail', inboxId: 'msg-tail', text: 'Recent answered question', from: 195, anchor: 'anc-tail', time: tTail }),
  ]
  rt.readSessionEvidence = async (sid) => {
    if (sid === roomSid) return { status: 'ok', persisted: true, events: roomEvents }
    return { status: 'ok', persisted: true, events: [] }
  }

  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  await delay(60)

  const book = `group-${room.id}`
  assert.equal(opened, 0, 're-imported room.log ledger must not replay historical session turns')
  assert.deepEqual(rt.ledger.records(book).filter(r => r.dispatch === 'pending'), [], 'must not append dispatch:pending for historical turns after ledger reset')
  assert.equal(delivered.length, 0, 'must not deliver historical turns after ledger reset')
})

test('legitimate cold crash recovery of an unsettled image-bearing native turn preserves image and file attachments end-to-end (#3719)', async (t) => {
  const { rt, delivered } = makeHarness(t)
  await rt.load()

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const roomSid = 'room-s4'
  const room = {
    id: 'r4',
    name: 'ImageRecoveryRoom',
    sessionId: roomSid,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: 'm-b1-img' },
    seen: { [admin.id]: 2 },
    seq: 2,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const book = `group-${room.id}`
  const tOld = 1_732_357_200_000
  const tCrash = 1_733_920_000_000
  // Earlier completed modern v0.4.10 round (already covered by userIdentities)
  rt.ledger.append(book, { event: 'anchor', id: 'anc-done', from: 1, time: tOld + 10 })
  rt.ledger.append(book, { seq: 1, who: 'User', text: 'Old completed turn', rpcId: 'rpc-done', messageId: 'msg-done', eventSeq: 1, eventSession: roomSid, session: true, time: tOld + 20 })
  rt.ledger.append(book, { seq: 2, who: 'Chief', botId: admin.id, text: 'Old reply', time: tOld + 200 })
  rt.ledger.append(book, { event: 'round', from: 1, to: 2, anchor: 'anc-done', userIdentities: ['rpc:rpc-done', 'msg:msg-done'], passed: [], failed: [], time: tOld + 300 })
  await rt.ledger.written(book)

  const imgAttachment = { attachmentId: 'att-img-3719', mimeType: 'image/png', name: 'readability.png' }
  const offloadedImg = { attachmentId: 'att-img-offloaded', mimeType: 'image/png', name: 'old.png' }
  const fileAttachment = { attachmentId: 'att-file-3719', mimeType: 'text/plain', name: 'notes.txt' }

  const roomEvents = [
    ...legacyRelayTurnEvents({ seqBase: 1, rpcId: 'rpc-done', inboxId: 'msg-done', text: 'Old completed turn', from: 1, anchor: 'anc-done', time: tOld }),
    // Genuinely unsettled crashed turn carrying an image block + file block (crashed before group_relay ran)
    {
      seq: 5,
      type: 'user/message',
      time: tCrash,
      data: {
        id: 'msg-crash-img',
        content: [
          { type: 'text', text: 'Please inspect this screenshot' },
          { type: 'image', attachment: imgAttachment },
          { type: 'image', attachment: offloadedImg, offloaded: true },
          { type: 'file', attachment: fileAttachment },
        ],
        source: { kind: 'user', rpcId: 'rpc-crash-img' },
      },
    },
  ]
  rt.readSessionEvidence = async (sid) => {
    if (sid === roomSid) return { status: 'ok', persisted: true, events: roomEvents }
    return { status: 'ok', persisted: true, events: [] }
  }

  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened, 1, 'should recover strictly the 1 unsettled crashed turn')
  await waitFor(() => delivered.length >= 1, 3000, 'member delivery of recovered image turn')

  const pendingRecords = rt.ledger.records(book).filter(r => r.dispatch === 'pending')
  assert.equal(pendingRecords.length, 1, 'only the unsettled crashed turn should be reconstructed')
  assert.equal(pendingRecords[0].rpcId, 'rpc-crash-img')
  assert.deepEqual(pendingRecords[0].images, [imgAttachment], 'reconstructed ledger record must preserve non-offloaded image attachments')
  assert.deepEqual(pendingRecords[0].files, [fileAttachment], 'reconstructed ledger record must preserve file attachments')

  assert.equal(delivered.length, 1, 'member must receive strictly the unsettled turn, not the earlier legacy round')
  assert.ok(delivered[0].text.includes('Please inspect this screenshot'))
  assert.deepEqual(delivered[0].images, [imgAttachment], 'member delivery must receive preserved image attachment')
  assert.deepEqual(delivered[0].files, [fileAttachment], 'member delivery must receive preserved file attachment')
})

test('image-bearing pending ledger recovery does not join an already-running round and delivers images in its own round (#3719)', async (t) => {
  const { rt, delivered } = makeHarness(t)
  await rt.load()

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const roomSid = 'room-s5'
  const room = {
    id: 'r5',
    name: 'ImageIsolationRoom',
    sessionId: roomSid,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: 'm-b1-iso' },
    seen: {},
    seq: 1,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const book = `group-${room.id}`
  const imgAttachment = { attachmentId: 'att-img-iso', mimeType: 'image/png', name: 'chart.png' }
  rt.ledger.append(book, {
    seq: 1,
    who: 'User',
    text: 'Check this chart',
    images: [imgAttachment],
    rpcId: 'rpc-img-iso',
    messageId: 'msg-img-iso',
    dispatch: 'pending',
    time: Date.now(),
  })
  await rt.ledger.written(book)

  rt.readSessionEvidence = async () => ({ status: 'ok', persisted: true, events: [] })

  // Simulate an active running round on the room (not starting, not closed, not aborted)
  const runningRoundKey = `active-${randomUUID()}`
  const fakeActiveRound = {
    roomId: room.id,
    starting: false,
    closed: false,
    slots: [],
    started: [],
    abort: new AbortController(),
    nudge: () => {},
  }
  rt.roomProgress.set(runningRoundKey, fakeActiveRound)

  const joined = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(joined, 0, 'image-bearing pending ledger record must not join an already-running round')
  assert.equal(fakeActiveRound.slots.length, 0, 'running round must not receive image-bearing recovered slot')

  // Once the running round finishes, recovery opens its own round and delivers the image attachment
  rt.roomProgress.delete(runningRoundKey)
  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened, 1, 'image-bearing pending ledger record should open its own round once room is idle')
  await waitFor(() => delivered.length >= 1, 3000, 'member delivery of isolated image round')
  assert.deepEqual(delivered[0].images, [imgAttachment], 'isolated recovered round must deliver preserved image attachment')
})

test('cross-part eventSeq collision after /new-part never lets a sessionless legacy ledger row swallow a new-part turn or close its pending dispatch (#3719)', async (t) => {
  const { rt, delivered } = makeHarness(t)
  await rt.load()

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const newPartSid = 'room-s6-part2'
  const room = {
    id: 'r6',
    name: 'MixedPartRoom',
    sessionId: newPartSid,
    parts: [{ sessionId: 'room-s6-part1', endedAt: 1_733_000_000_000 }],
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: 'm-b1-p2' },
    seen: { [admin.id]: 4 },
    seq: 6,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const book = `group-${room.id}`
  const tOld = 1_732_357_200_000
  const tNew = 1_733_920_000_000

  // Old part 1 legacy v0.4.9 round (seq 1..2): session:true user row has eventSeq: 1 and NO eventSession / NO rpcId / NO messageId.
  rt.ledger.append(book, { event: 'anchor', id: 'anc-old-p1', from: 1, time: tOld + 10 })
  rt.ledger.append(book, { seq: 1, who: 'User', text: 'Part 1 legacy prompt', eventSeq: 1, session: true, time: tOld + 20 })
  rt.ledger.append(book, { seq: 2, who: 'Chief', botId: admin.id, text: 'Part 1 legacy reply', time: tOld + 200 })
  rt.ledger.append(book, { event: 'round', from: 1, to: 2, passed: [], failed: [], time: tOld + 300 })

  // Same-session legacy round in part 2 (seq 3..4) WITH matching eventSession: newPartSid (must stay covered).
  rt.ledger.append(book, { seq: 3, who: 'User', text: 'Part 2 already-settled legacy prompt', eventSeq: 9, eventSession: newPartSid, session: true, time: tOld + 1020 })
  rt.ledger.append(book, { seq: 4, who: 'Chief', botId: admin.id, text: 'Part 2 legacy reply', time: tOld + 1200 })
  rt.ledger.append(book, { event: 'round', from: 3, to: 4, passed: [], failed: [], time: tOld + 1300 })

  // Modern cold-reconstructed pending dispatch in part 2 whose eventSeq=2 collides with another sessionless legacy row if wildcarded;
  // here eventSeq=1 in newPartSid also collides directly with seq 1 above in pendingRoomLedgerDispatches!
  rt.ledger.append(book, {
    seq: 6,
    who: 'User',
    text: 'New part 2 pending dispatch at eventSeq 1',
    rpcId: 'rpc-p2-pending',
    messageId: 'msg-p2-pending',
    eventSeq: 1,
    eventSession: newPartSid,
    originTime: tNew + 5000,
    dispatch: 'pending',
    time: tNew + 5010,
  })
  await rt.ledger.written(book)

  const part2Events = [
    // Brand-new unsettled async relay turn in part 2 starting at ev.seq = 1 (collides with part 1's sessionless eventSeq: 1)
    ...legacyRelayTurnEvents({
      seqBase: 1,
      rpcId: 'rpc-p2-fresh',
      inboxId: 'msg-p2-fresh',
      text: 'Fresh part 2 unsettled turn at seq 1',
      from: 5,
      anchor: 'anc-p2-fresh',
      time: tNew,
    }),
    // Same-session legacy turn at ev.seq = 9 (matching eventSession: newPartSid, relayFrom intentionally outside 3..4 to pin eventSeq+eventSession match)
    ...legacyRelayTurnEvents({
      seqBase: 9,
      rpcId: 'rpc-p2-settled-legacy',
      inboxId: 'msg-p2-settled-legacy',
      text: 'Part 2 already-settled legacy prompt',
      from: 99,
      anchor: 'anc-unmatched',
      time: tOld + 1000,
    }),
  ]
  rt.readSessionEvidence = async (sid) => {
    if (sid === newPartSid) return { status: 'ok', persisted: true, events: part2Events }
    return { status: 'ok', persisted: true, events: [] }
  }

  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.ok(opened >= 1, 'new-part turn colliding with sessionless legacy eventSeq must still be recovered')
  await waitFor(() => delivered.some(d => d.text.includes('Fresh part 2 unsettled turn at seq 1')), 3000, 'delivery of fresh part 2 turn')

  const records = rt.ledger.records(book)
  const freshPending = records.find(r => r.dispatch === 'pending' && r.rpcId === 'rpc-p2-fresh')
  assert.ok(freshPending, 'fresh part 2 turn at ev.seq=1 must be reconstructed as dispatch:pending')
  const falselySkippedSeq6 = records.find(r => r.event === 'dispatched' && r.targetSeq === 6 && r.skipped === 'legacy-round-completed')
  assert.equal(falselySkippedSeq6, undefined, 'part 2 pending dispatch at eventSeq=1 must not be skipped by sessionless legacy row')
  const settledLegacyReconstructed = records.find(r => r.dispatch === 'pending' && r.rpcId === 'rpc-p2-settled-legacy')
  assert.equal(settledLegacyReconstructed, undefined, 'same-session legacy row with matching eventSession must remain covered')
})

test('persisted v0.4.10 cold-reconstructed pending rows (vault-redacted/sessionless legacy, interrupted pre-relay legacy, and #3742 room.log re-import with only cleanFloor) are pruned while modern post-floor crashes still recover (#3719)', async (t) => {
  // Part A: upgraded v0.4.10 ledger already has persisted originTime pending rows for
  // (1) vault-redacted eventSeq:undefined legacy round, (2) pre-relay interrupted v0.4.9 turn,
  // and (3) sessionless legacy round — plus (4) a genuinely unsettled modern post-floor crash.
  {
    const { rt, delivered } = makeHarness(t)
    await rt.load()

    const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
    rt.state.bots = { [admin.id]: admin }
    rt.state.mainBotId = admin.id

    const roomSid = 'room-s7a'
    const room = {
      id: 'r7a',
      name: 'PersistedDirty0410Room',
      sessionId: roomSid,
      admin: admin.id,
      mode: 'admin',
      members: [admin.id],
      sessions: { [admin.id]: 'm-b1-7a' },
      seen: { [admin.id]: 4 },
      seq: 53,
      log: [],
    }
    rt.state.rooms = { [room.id]: room }
    rt.indexSessions?.()

    const book = `group-${room.id}`
    const t1 = 1_732_357_200_000
    const t2 = 1_732_500_000_000
    const t3 = 1_732_957_200_000
    const t4 = 1_733_950_000_000

    // Legacy v0.4.9 rounds: Round 1 has vault-redacted session line (no eventSeq/eventSession);
    // Round 2 has sessionless session line (no eventSession).
    rt.ledger.append(book, { event: 'anchor', id: 'anc-vault', from: 1, time: t1 + 10 })
    rt.ledger.append(book, { seq: 1, who: 'User', text: 'Vault redacted prompt', session: true, time: t1 + 20 })
    rt.ledger.append(book, { seq: 2, who: 'Chief', botId: admin.id, text: 'Vault reply', time: t1 + 200 })
    rt.ledger.append(book, { event: 'round', from: 1, to: 2, passed: [], failed: [], time: t1 + 300 })

    rt.ledger.append(book, { event: 'anchor', id: 'anc-no-sid', from: 3, time: t3 + 10 })
    rt.ledger.append(book, { seq: 3, who: 'User', text: 'Early sessionless prompt', eventSeq: 9, session: true, time: t3 + 20 })
    rt.ledger.append(book, { seq: 4, who: 'Chief', botId: admin.id, text: 'Early reply', time: t3 + 200 })
    rt.ledger.append(book, { event: 'round', from: 3, to: 4, passed: [], failed: [], time: t3 + 300 })

    // Persisted v0.4.10 cold-reconstructed dirty pending rows (all carrying originTime)
    rt.ledger.append(book, {
      seq: 50,
      who: 'User',
      text: 'Vault redacted prompt',
      rpcId: 'rpc-vault',
      messageId: 'msg-vault',
      eventSeq: 1,
      eventSession: roomSid,
      originTime: t1,
      dispatch: 'pending',
      time: t4 - 300,
    })
    rt.ledger.append(book, {
      seq: 51,
      who: 'User',
      text: 'Interrupted pre-relay legacy prompt',
      rpcId: 'rpc-hist-abort',
      messageId: 'msg-hist-abort',
      eventSeq: 5,
      eventSession: roomSid,
      originTime: t2,
      dispatch: 'pending',
      time: t4 - 200,
    })
    rt.ledger.append(book, {
      seq: 52,
      who: 'User',
      text: 'Early sessionless prompt',
      rpcId: 'rpc-no-sid',
      messageId: 'msg-no-sid',
      eventSeq: 9,
      eventSession: roomSid,
      originTime: t3,
      dispatch: 'pending',
      time: t4 - 100,
    })
    // Legitimate modern post-floor crash (strictly after legacyFloor ev.seq=9)
    rt.ledger.append(book, {
      seq: 53,
      who: 'User',
      text: 'Modern unsettled crash after floor',
      rpcId: 'rpc-modern-crash',
      messageId: 'msg-modern-crash',
      eventSeq: 15,
      eventSession: roomSid,
      originTime: t4,
      dispatch: 'pending',
      time: t4 + 10,
    })
    await rt.ledger.written(book)

    const roomEvents = [
      ...legacyRelayTurnEvents({ seqBase: 1, rpcId: 'rpc-vault', inboxId: 'msg-vault', text: 'Vault redacted prompt', from: 1, anchor: 'anc-vault', time: t1 }),
      { seq: 5, type: 'user/message', time: t2, data: { id: 'msg-hist-abort', content: [{ type: 'text', text: 'Interrupted pre-relay legacy prompt' }], source: { kind: 'user', rpcId: 'rpc-hist-abort' } } },
      { seq: 6, type: 'turn/end', time: t2 + 50, data: { reason: { kind: 'interrupted' } } },
      ...legacyRelayTurnEvents({ seqBase: 9, rpcId: 'rpc-no-sid', inboxId: 'msg-no-sid', text: 'Early sessionless prompt', from: 3, anchor: 'anc-no-sid', time: t3 }),
      { seq: 15, type: 'user/message', time: t4, data: { id: 'msg-modern-crash', content: [{ type: 'text', text: 'Modern unsettled crash after floor' }], source: { kind: 'user', rpcId: 'rpc-modern-crash' } } },
    ]
    rt.readSessionEvidence = async (sid) => {
      if (sid === roomSid) return { status: 'ok', persisted: true, events: roomEvents }
      return { status: 'ok', persisted: true, events: [] }
    }

    const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(opened, 1, 'only the modern post-floor crash should open a recovery round')
    await waitFor(() => delivered.length >= 1, 3000, 'delivery of modern post-floor crash')
    await delay(50)

    assert.equal(delivered.length, 1, 'none of the three persisted legacy dirty rows may be replayed')
    assert.ok(delivered[0].text.includes('Modern unsettled crash after floor'))
    const records = rt.ledger.records(book)
    for (const seq of [50, 51, 52]) {
      const skipped = records.find(r => r.event === 'dispatched' && r.targetSeq === seq && r.all === true && r.skipped === 'legacy-round-completed')
      assert.ok(skipped, `persisted legacy dirty row seq ${seq} must be marked skipped: legacy-round-completed`)
    }
    const falselySkippedModern = records.find(r => r.event === 'dispatched' && r.targetSeq === 53 && r.skipped === 'legacy-round-completed')
    assert.equal(falselySkippedModern, undefined, 'modern post-floor crash must not be skipped')
  }

  // Part B: #3742 room.log re-import with NO event:round, room.seen cleared (retireGroupSession),
  // only room.cleanFloor preserved, and persisted v0.4.10 dirty pending + supersede rows already on disk.
  {
    const { rt, delivered } = makeHarness(t)
    await rt.load()

    const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
    rt.state.bots = { [admin.id]: admin }
    rt.state.mainBotId = admin.id

    const roomSid = 'room-s7b'
    const tOld = 1_732_357_200_000
    const tTail = 1_733_800_000_000
    const room = {
      id: 'r7b',
      name: 'CleanFloorReimportedRoom',
      sessionId: roomSid,
      admin: admin.id,
      mode: 'admin',
      members: [admin.id],
      sessions: { [admin.id]: 'm-b1-7b' },
      // Simulates retireGroupSession clearing room.seen while retaining room.cleanFloor.
      seen: {},
      cleanFloor: { [admin.id]: 196 },
      seq: 199,
      log: [
        { seq: 195, who: 'User', text: 'Tail answered prompt', eventSeq: 9, eventSession: roomSid, session: true, time: tTail },
      ],
    }
    rt.state.rooms = { [room.id]: room }
    rt.indexSessions?.()

    const book = `group-${room.id}`
    rt.ledger.append(book, { seq: 195, who: 'User', text: 'Tail answered prompt', eventSeq: 9, eventSession: roomSid, session: true, time: tTail })
    // Buggy v0.4.10 already persisted dirty cold-reconstructed rows + session-claimed supersedes.
    for (const [seq, rpcId, messageId, eventSeq, text, originTime] of [
      [197, 'rpc-cf-ancient', 'msg-cf-ancient', 1, 'Ancient prompt before minSeq', tOld],
      [198, 'rpc-cf-error', 'msg-cf-error', 5, 'Errored pre-relay prompt', tOld + 1000],
      [199, 'rpc-cf-tail', 'msg-cf-tail', 9, 'Tail answered prompt', tTail],
    ]) {
      rt.ledger.append(book, {
        seq,
        who: 'User',
        text,
        rpcId,
        messageId,
        eventSeq,
        eventSession: roomSid,
        originTime,
        dispatch: 'pending',
        time: tTail + 5000 + seq,
      })
      rt.ledger.append(book, { event: 'supersede', targetSeq: seq, reason: 'session-claimed', time: tTail + 5100 + seq })
    }
    await rt.ledger.written(book)

    const roomEvents = [
      ...legacyRelayTurnEvents({ seqBase: 1, rpcId: 'rpc-cf-ancient', inboxId: 'msg-cf-ancient', text: 'Ancient prompt before minSeq', from: 10, anchor: 'anc-cf-10', time: tOld }),
      { seq: 5, type: 'user/message', time: tOld + 1000, data: { id: 'msg-cf-error', content: [{ type: 'text', text: 'Errored pre-relay prompt' }], source: { kind: 'user', rpcId: 'rpc-cf-error' } } },
      { seq: 6, type: 'turn/end', time: tOld + 1100, data: { reason: { kind: 'error' } } },
      ...legacyRelayTurnEvents({ seqBase: 9, rpcId: 'rpc-cf-tail', inboxId: 'msg-cf-tail', text: 'Tail answered prompt', from: 195, anchor: 'anc-cf-195', time: tTail }),
    ]
    rt.readSessionEvidence = async (sid) => {
      if (sid === roomSid) return { status: 'ok', persisted: true, events: roomEvents }
      return { status: 'ok', persisted: true, events: [] }
    }

    const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
    await delay(60)

    assert.equal(opened, 0, 'cleanFloor-settled truncated ledger dirty rows must not open any recovery round')
    assert.equal(delivered.length, 0, 'cleanFloor-settled truncated ledger dirty rows must not replay')
    const records = rt.ledger.records(book)
    for (const seq of [197, 198, 199]) {
      const skipped = records.find(r => r.event === 'dispatched' && r.targetSeq === seq && r.all === true && r.skipped === 'legacy-round-completed')
      assert.ok(skipped, `cleanFloor truncated dirty row seq ${seq} must be marked skipped: legacy-round-completed`)
    }
  }
})

function attachDurableMemberDelivery(ctx, rt, delivered, { onDeliver } = {}) {
  const memberEvents = new Map()
  ctx.sessionPersistence = {
    open: async sid => ({
      read: async () => ({ events: [...(memberEvents.get(sid) ?? [])] }),
      close: async () => {},
    }),
  }
  rt.readSessionEvidence = async sid => ({ status: 'ok', persisted: true, events: [...(memberEvents.get(sid) ?? [])] })
  rt.deliver = async (args) => {
    delivered.push(args)
    const list = memberEvents.get(args.sessionId) ?? []
    const ev = {
      seq: list.length + 1,
      type: 'user/message',
      time: Date.now(),
      data: {
        content: [{ type: 'text', text: args.text }],
        source: {
          kind: 'bot',
          role: 'room',
          roomId: args.roomId,
          ledgerDispatchSeqs: args.ledgerDispatchSeqs,
          roomMessageIdentities: args.roomMessageIdentities,
        },
      },
    }
    list.push(ev)
    memberEvents.set(args.sessionId, list)
    const live = ctx.agents.get(args.sessionId)
    if (live?._events) live._events.push(ev)
    if (typeof onDeliver === 'function') await onDeliver(args)
    setImmediate(() => rt.roomWaiters.get(args.exchangeId)?.resolve('done'))
    return { ok: true }
  }
  return memberEvents
}

test('image-bearing recovery enforces FIFO prefix truncation, bidirectional isolation against running image rounds, and idle batch splitting (#3719)', async (t) => {
  // Part A: [imageA, plainB] without originTime:
  // 1) while a plain round is running, plainB must NOT jump ahead of head imageA;
  // 2) once idle, imageA starts in its own isolated round (not merged with plainB);
  // 3) while the imageA round is running, plainB cannot join it and neither leaks imageA to plainB.
  {
    const { ctx, rt, delivered } = makeHarness(t)
    await rt.load()

    const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
    const worker = { id: 'b2', name: 'Writer', role: 'Writer', sessionId: 'b2-own' }
    rt.state.bots = { [admin.id]: admin, [worker.id]: worker }
    rt.state.mainBotId = admin.id

    const roomSid = 'room-s8a'
    const room = {
      id: 'r8a',
      name: 'ImageFifoIsolationRoom',
      sessionId: roomSid,
      admin: admin.id,
      mode: 'admin',
      members: [admin.id, worker.id],
      sessions: { [admin.id]: 'm-b1-8a', [worker.id]: 'm-b2-8a' },
      seen: {},
      seq: 2,
      log: [],
    }
    rt.state.rooms = { [room.id]: room }
    rt.indexSessions?.()

    const book = `group-${room.id}`
    const imgA = { attachmentId: 'att-img-fifo-a', mimeType: 'image/png', name: 'secret-a.png' }
    const now = Date.now()
    // Neither record has originTime (e.g. written by reconstructOrphanedLedgerDispatch).
    rt.ledger.append(book, {
      seq: 1,
      who: 'User',
      text: '@Chief inspect secret image A',
      images: [imgA],
      rpcId: 'rpc-img-a',
      messageId: 'msg-img-a',
      dispatch: 'pending',
      time: now,
    })
    rt.ledger.append(book, {
      seq: 2,
      who: 'User',
      text: '@Writer plain follow-up B',
      rpcId: 'rpc-plain-b',
      messageId: 'msg-plain-b',
      dispatch: 'pending',
      time: now + 10,
    })
    await rt.ledger.written(book)

    let releaseImageDelivery
    let signalImageDeliveryStarted
    const imageDeliveryStarted = new Promise((resolve) => { signalImageDeliveryStarted = resolve })
    attachDurableMemberDelivery(ctx, rt, delivered, {
      onDeliver: async () => {
        if (delivered.length === 1) {
          signalImageDeliveryStarted()
          await new Promise((res) => { releaseImageDelivery = res })
        }
      },
    })

    // 1. Plain running round: head imageA must block plainB from overtaking it.
    const plainRoundKey = `plain-${randomUUID()}`
    const fakePlainRound = {
      roomId: room.id,
      starting: false,
      closed: false,
      slots: [],
      started: [],
      abort: new AbortController(),
      nudge: () => {},
    }
    rt.roomProgress.set(plainRoundKey, fakePlainRound)

    const joinedWhilePlainRunning = await rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(joinedWhilePlainRunning, 0, 'plainB behind head imageA must not overtake imageA into running plain round')
    assert.equal(fakePlainRound.slots.length, 0, 'running plain round must stay untouched')
    rt.roomProgress.delete(plainRoundKey)

    // 2. Idle room: start imageA alone and pause delivery inside the running image round.
    const openedFirst = await rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(openedFirst, 1, 'idle [imageA, plainB] must split so only imageA starts first')
    await imageDeliveryStarted

    // 3. While imageA round is active, plainB must not join it via recovery (reverse isolation).
    const activeRound = [...rt.roomProgress.values()].find(r => r.roomId === room.id)
    assert.equal(activeRound?.hasImages, true, 'running image round must record hasImages: true')
    const joinedIntoImageRound = await rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(joinedIntoImageRound, 0, 'plainB must not join a running image-bearing round')
    assert.equal(delivered.length, 1, 'plainB must not be delivered while imageA round is active')
    assert.deepEqual(delivered[0].images, [imgA])

    // Release imageA round, wait for seq 1 dispatch seal & round cleanup, then verify plainB runs cleanly without leaking imgA.
    releaseImageDelivery()
    await waitFor(
      () => ![...rt.roomProgress.values()].some(r => r.roomId === room.id)
        && rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === 1),
      3000,
      'imageA round completion and dispatch seal',
    )
    await delay(30)
    if (delivered.length < 2) {
      // Nudge recovery so the round opens without waiting out the retry backoff. No count is
      // asserted on the return value: the finalization of the imageA round re-schedules the
      // automatic pending-ledger retry (first fire ≈ 200ms later), and that pass may legitimately
      // claim plainB first — a concurrent recovery then correctly reports 0 because the item is
      // already in-flight, and the auto chain still completes the delivery. Slow CI workers widen
      // the round-finalization window enough to hit that interleaving; the hard failure signal
      // stays with the delivery and isolation assertions below.
      await rt.recoverPendingRoomLedgerDispatches(room.id)
    }
    await waitFor(() => delivered.length >= 2, 3000, 'delivery of plainB in separate round')
    await waitFor(() => ![...rt.roomProgress.values()].some(r => r.roomId === room.id), 3000, 'plainB round completion')
    assert.equal(delivered[1].toId, worker.id)
    const thisRoundIdx = delivered[1].text.indexOf('This round so far')
    assert.notEqual(thisRoundIdx, -1, 'plainB prompt should include current-round section')
    const currentRoundSlice = delivered[1].text.slice(thisRoundIdx)
    assert.ok(currentRoundSlice.includes('plain follow-up B'), 'plainB must run in its own round')
    assert.equal(currentRoundSlice.includes('inspect secret image A'), false, 'imageA must not be in plainB current round')
    await ctx.dispose()
  }

  // Part B: Idle [plainA, imageB] without originTime must also split into separate rounds.
  {
    const { ctx, rt, delivered } = makeHarness(t)
    await rt.load()
    attachDurableMemberDelivery(ctx, rt, delivered)

    const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
    const worker = { id: 'b2', name: 'Writer', role: 'Writer', sessionId: 'b2-own' }
    rt.state.bots = { [admin.id]: admin, [worker.id]: worker }
    rt.state.mainBotId = admin.id

    const roomSid = 'room-s8b'
    const room = {
      id: 'r8b',
      name: 'IdlePlainThenImageRoom',
      sessionId: roomSid,
      admin: admin.id,
      mode: 'admin',
      members: [admin.id, worker.id],
      sessions: { [admin.id]: 'm-b1-8b', [worker.id]: 'm-b2-8b' },
      seen: {},
      seq: 2,
      log: [],
    }
    rt.state.rooms = { [room.id]: room }
    rt.indexSessions?.()

    const book = `group-${room.id}`
    const imgB = { attachmentId: 'att-img-idle-b', mimeType: 'image/png', name: 'chart-b.png' }
    const now = Date.now()
    rt.ledger.append(book, {
      seq: 1,
      who: 'User',
      text: '@Writer plain first A',
      rpcId: 'rpc-plain-first',
      messageId: 'msg-plain-first',
      dispatch: 'pending',
      time: now,
    })
    rt.ledger.append(book, {
      seq: 2,
      who: 'User',
      text: '@Chief image second B',
      images: [imgB],
      rpcId: 'rpc-img-second',
      messageId: 'msg-img-second',
      dispatch: 'pending',
      time: now + 10,
    })
    await rt.ledger.written(book)

    const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(opened, 1, 'idle [plainA, imageB] must split so plainA runs without imageB')
    await waitFor(
      () => delivered.length >= 1
        && ![...rt.roomProgress.values()].some(r => r.roomId === room.id)
        && rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === 1),
      3000,
      'plainA delivery and finish',
    )
    assert.ok(delivered[0].text.includes('plain first A'))
    assert.deepEqual(delivered[0].images ?? [], [], 'plainA round must not include imageB')

    await delay(30)
    if (delivered.length < 2) {
      // Same reasoning as Part A above: this is a best-effort nudge only. The automatic
      // pending-ledger retry chain re-scheduled by the plainA round's finalization may claim
      // imageB first, in which case a concurrent nudge correctly returns 0 (the seq is already
      // in-flight) — asserting 1 here was a timing assumption that only holds when the test's
      // nudge wins the race against the retry chain, which slow Windows CI workers do not
      // guarantee. Delivery correctness and round isolation stay pinned by the assertions below.
      await rt.recoverPendingRoomLedgerDispatches(room.id)
    }
    await waitFor(() => delivered.length >= 2, 3000, 'delivery of imageB')
    await waitFor(() => ![...rt.roomProgress.values()].some(r => r.roomId === room.id), 3000, 'imageB round finish')
    assert.deepEqual(delivered[1].images, [imgB])
    await ctx.dispose()
  }
})

test('recovered logged image-only and file-bearing posts enrich room.log and member prompts with rt.imagesForGroup readings and fileLine summaries without duplicating existing text (#3719)', async (t) => {
  const { ctx, rt, delivered } = makeHarness(t)
  await rt.load()
  attachDurableMemberDelivery(ctx, rt, delivered)

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const roomSid = 'room-s9'
  const room = {
    id: 'r9',
    name: 'EnrichRecoveredMediaRoom',
    sessionId: roomSid,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: 'm-b1-9' },
    seen: {},
    seq: 2,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  let imagesForGroupCalls = 0
  rt.imagesForGroup = async (attachments) => {
    imagesForGroupCalls += 1
    return attachments.map(att => `[Image ${att.name}, read by vision-mock:]\nScreenshot text for ${att.name}\n[End of image ${att.name}]`)
  }

  const book = `group-${room.id}`
  const img1 = { attachmentId: 'att-img-only-1', mimeType: 'image/png', name: 'error-dialog.png' }
  const file1 = { attachmentId: 'att-file-only-1', mimeType: 'application/pdf', name: 'report.pdf', bytes: 2048 }
  // 1. Image-only + file-bearing recovered post with empty raw text (must be enriched).
  rt.ledger.append(book, {
    seq: 1,
    who: 'User',
    text: '',
    images: [img1],
    files: [file1],
    rpcId: 'rpc-empty-media',
    messageId: 'msg-empty-media',
    dispatch: 'pending',
    time: Date.now(),
  })
  await rt.ledger.written(book)

  const opened1 = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened1, 1)
  await waitFor(
    () => delivered.length >= 1
      && ![...rt.roomProgress.values()].some(r => r.roomId === room.id)
      && rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === 1),
    3000,
    'delivery and seal of enriched image-only/file post',
  )

  assert.equal(imagesForGroupCalls, 1, 'rt.imagesForGroup must run once for recovered image-only post')
  assert.ok(delivered[0].text.includes('Screenshot text for error-dialog.png'), 'member prompt must receive image reading')
  assert.ok(delivered[0].text.includes('[File "report.pdf" (2048 bytes) attached]'), 'member prompt must receive fileLine summary')
  const logLine1 = room.log.find(line => line.seq === 1)
  assert.ok(logLine1?.text.includes('Screenshot text for error-dialog.png'), 'in-memory room.log must be updated with image reading')
  assert.ok(logLine1?.text.includes('[File "report.pdf" (2048 bytes) attached]'), 'in-memory room.log must be updated with fileLine summary')

  // 2. Post whose logged text already carries image reading and fileLine summary must NOT duplicate or re-call imagesForGroup.
  const img2 = { attachmentId: 'att-img-dup-2', mimeType: 'image/png', name: 'already.png' }
  const file2 = { attachmentId: 'att-file-dup-2', mimeType: 'text/plain', name: 'already.txt', bytes: 128 }
  const alreadyText = 'Check this\n[Image already.png attached]\n[File "already.txt" (128 bytes) attached]'
  rt.ledger.append(book, {
    seq: 2,
    who: 'User',
    text: alreadyText,
    images: [img2],
    files: [file2],
    rpcId: 'rpc-already-enriched',
    messageId: 'msg-already-enriched',
    dispatch: 'pending',
    time: Date.now() + 100,
  })
  await rt.ledger.written(book)
  await delay(30)

  const opened2 = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened2, 1)
  await waitFor(() => delivered.length >= 2, 3000, 'delivery of already-enriched post')
  await waitFor(() => ![...rt.roomProgress.values()].some(r => r.roomId === room.id), 3000, 'round 2 finish')

  assert.equal(imagesForGroupCalls, 1, 'already-enriched logged post must not re-invoke rt.imagesForGroup')
  const logLine2 = room.log.find(line => line.seq === 2)
  assert.equal(logLine2?.text, alreadyText, 'already-enriched room.log text must not duplicate summaries')
  await ctx.dispose()
})

test('pre-0.4.10 ledger user rows without rpcId/messageId prove settlement by eventSeq+eventSession even without event:round or readable session, while modern session:true crashes still recover (#3760)', async (t) => {
  // Subcase A: no event:round at all — legacy session:true row, legacy drainRoomInbox row,
  // earlier pre-relay interrupted turn, and a modern v0.4.10+ session:true crash with rpcId/messageId.
  {
    const { ctx, rt, delivered } = makeHarness(t)
    await rt.load()
    attachDurableMemberDelivery(ctx, rt, delivered)

    const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
    rt.state.bots = { [admin.id]: admin }
    rt.state.mainBotId = admin.id

    const roomSid = 'room-s10a'
    const room = {
      id: 'r10a',
      name: 'LegacyNoRoundEventRoom',
      sessionId: roomSid,
      admin: admin.id,
      mode: 'admin',
      members: [admin.id],
      sessions: { [admin.id]: 'm-b1-10a' },
      seen: {},
      seq: 3,
      log: [],
    }
    rt.state.rooms = { [room.id]: room }
    rt.indexSessions?.()

    const book = `group-${room.id}`
    const tOld = 1_732_357_200_000
    const tNew = 1_733_920_000_000

    // Legacy runRoundFrom user row (session: true, eventSeq + eventSession, no rpcId / no messageId, no event:round).
    rt.ledger.append(book, {
      seq: 1,
      who: 'User',
      text: 'Legacy runRoundFrom without round record',
      eventSeq: 10,
      eventSession: roomSid,
      session: true,
      time: tOld + 100,
    })
    // Legacy drainRoomInbox user row (no session: true, eventSeq + eventSession, no rpcId / no messageId).
    rt.ledger.append(book, {
      seq: 2,
      who: 'User',
      text: 'Legacy drainRoomInbox without IDs',
      eventSeq: 20,
      eventSession: roomSid,
      time: tOld + 200,
    })
    // Modern v0.4.10+ session:true row written before member receipt (carries rpcId + messageId, no event:round -> MUST recover).
    rt.ledger.append(book, {
      seq: 3,
      who: 'User',
      text: 'Modern crash after session:true write',
      eventSeq: 30,
      eventSession: roomSid,
      rpcId: 'rpc-modern-30',
      messageId: 'msg-modern-30',
      session: true,
      time: tNew + 50,
    })
    await rt.ledger.written(book)

    const roomEvents = [
      // Pre-0.4.10 interrupted turn before legacy eventSeq=20 (no ledger row at all).
      {
        seq: 5,
        type: 'user/message',
        time: tOld,
        data: { id: 'msg-old-err-5', content: [{ type: 'text', text: 'Old pre-relay error turn' }], source: { kind: 'user', rpcId: 'rpc-old-err-5' } },
      },
      { seq: 6, type: 'turn/end', time: tOld + 10, data: { reason: { kind: 'error' } } },
      // Legacy runRoundFrom turn (eventSeq: 10, no event:round).
      ...legacyRelayTurnEvents({
        seqBase: 10,
        rpcId: 'rpc-old-10',
        inboxId: 'msg-old-10',
        text: 'Legacy runRoundFrom without round record',
        from: 1,
        anchor: 'anc-old-10',
        time: tOld + 90,
      }),
      // Legacy drainRoomInbox turn (eventSeq: 20).
      {
        seq: 20,
        type: 'user/message',
        time: tOld + 190,
        data: { id: 'msg-old-20', content: [{ type: 'text', text: 'Legacy drainRoomInbox without IDs' }], source: { kind: 'user', rpcId: 'rpc-old-20' } },
      },
      { seq: 21, type: 'turn/end', time: tOld + 205, data: { reason: { kind: 'interrupted' } } },
      // Modern unsettled crash (eventSeq: 30, session:true row carries rpcId + messageId).
      ...legacyRelayTurnEvents({
        seqBase: 30,
        rpcId: 'rpc-modern-30',
        inboxId: 'msg-modern-30',
        text: 'Modern crash after session:true write',
        from: 3,
        anchor: 'anc-modern-30',
        time: tNew,
      }),
    ]
    rt.readSessionEvidence = async (sid) => {
      if (sid === roomSid) return { status: 'ok', persisted: true, events: roomEvents }
      return { status: 'ok', persisted: true, events: [] }
    }

    const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(opened, 1, 'only the modern v0.4.10+ crash should recover')
    await waitFor(() => delivered.length >= 1, 3000, 'delivery of modern crash turn')
    await waitFor(() => ![...rt.roomProgress.values()].some(r => r.roomId === room.id), 3000, 'modern round finish')

    assert.equal(delivered.length, 1)
    assert.ok(delivered[0].text.includes('Modern crash after session:true write'))
    const pendingRows = rt.ledger.records(book).filter(r => r.dispatch === 'pending')
    assert.deepEqual(pendingRows.map(r => r.rpcId), ['rpc-modern-30'], 'no pre-0.4.10 turn may be reconstructed as pending')
    await ctx.dispose()
  }

  // Subcase B: persisted v0.4.11 cold-reconstructed duplicate is closed purely from the ledger
  // even when rt.readSessionEvidence aborts (no event:round needed).
  {
    const { ctx, rt, delivered } = makeHarness(t)
    await rt.load()
    attachDurableMemberDelivery(ctx, rt, delivered)

    const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
    rt.state.bots = { [admin.id]: admin }
    rt.state.mainBotId = admin.id

    const roomSid = 'room-s10b'
    const room = {
      id: 'r10b',
      name: 'OfflineLedgerDuplicateCloseRoom',
      sessionId: roomSid,
      admin: admin.id,
      mode: 'admin',
      members: [admin.id],
      sessions: { [admin.id]: 'm-b1-10b' },
      seen: {},
      seq: 2,
      log: [],
    }
    rt.state.rooms = { [room.id]: room }
    rt.indexSessions?.()

    const book = `group-${room.id}`
    const tOld = 1_732_357_200_000
    rt.ledger.append(book, {
      seq: 1,
      who: 'User',
      text: 'Legacy message without round record',
      eventSeq: 42,
      eventSession: roomSid,
      session: true,
      time: tOld + 10,
    })
    rt.ledger.append(book, {
      seq: 2,
      who: 'User',
      text: 'Legacy message without round record',
      rpcId: 'rpc-dup-42',
      messageId: 'msg-dup-42',
      eventSeq: 42,
      eventSession: roomSid,
      originTime: tOld,
      dispatch: 'pending',
      time: tOld + 86_400_000,
    })
    await rt.ledger.written(book)

    rt.readSessionEvidence = async () => ({ status: 'error', error: new Error('session observation was aborted') })

    const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(opened, 0)
    await delay(50)
    assert.equal(delivered.length, 0, 'duplicate must never be delivered while room session is unreadable')
    const skipped = rt.ledger.records(book).find(r => r.event === 'dispatched' && r.targetSeq === 2 && r.skipped === 'legacy-round-completed')
    assert.ok(skipped, 'persisted v0.4.11 duplicate must be closed purely from legacy eventSeq+eventSession match')
    await ctx.dispose()
  }
})

test('unclosed pre-0.4.10 asyncRelay turn before a later legacy completed round is never replayed even when eventSeq was vault-redacted (#3760 / #3719)', async (t) => {
  const { ctx, rt, delivered } = makeHarness(t)
  await rt.load()
  attachDurableMemberDelivery(ctx, rt, delivered)

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const roomSid = 'room-s11'
  const room = {
    id: 'r11',
    name: 'UnclosedLegacyAsyncRelayRoom',
    sessionId: roomSid,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: 'm-b1-11' },
    seen: { [admin.id]: 4 },
    seq: 5,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const book = `group-${room.id}`
  const tOld = 1_732_357_200_000
  const tNew = 1_733_920_000_000

  // Turn 1 (seq 1): v0.4.9 asyncRelay whose eventSeq was wiped by vault redaction AND crashed before writing event:round.
  rt.ledger.append(book, { event: 'anchor', id: 'anc-unclosed-1', from: 1, time: tOld + 5 })
  rt.ledger.append(book, { seq: 1, who: 'User', text: 'Redacted unclosed v0.4.9 turn [REDACTED]', session: true, time: tOld + 10 })
  // Turn 2 (seq 3..4): later completed v0.4.9 legacy round establishes maxLegacyRoundTo=4 and legacyFloor at ev.seq=20.
  rt.ledger.append(book, { event: 'anchor', id: 'anc-settled-2', from: 3, time: tOld + 505 })
  rt.ledger.append(book, { seq: 3, who: 'User', text: 'Later completed v0.4.9 turn', eventSeq: 20, eventSession: roomSid, session: true, time: tOld + 510 })
  rt.ledger.append(book, { seq: 4, who: 'Chief', botId: admin.id, text: 'Done.', time: tOld + 600 })
  rt.ledger.append(book, { event: 'round', from: 3, to: 4, passed: [], failed: [], time: tOld + 650 })
  // Dirty v0.4.11 pending row already persisted for Turn 1.
  rt.ledger.append(book, {
    seq: 5,
    who: 'User',
    text: 'Redacted unclosed v0.4.9 turn secret',
    rpcId: 'rpc-unclosed-1',
    messageId: 'msg-unclosed-1',
    eventSeq: 10,
    eventSession: roomSid,
    originTime: tOld,
    dispatch: 'pending',
    time: tOld + 86_400_000,
  })
  await rt.ledger.written(book)

  const roomEvents = [
    ...legacyRelayTurnEvents({
      seqBase: 10,
      rpcId: 'rpc-unclosed-1',
      inboxId: 'msg-unclosed-1',
      text: 'Redacted unclosed v0.4.9 turn secret',
      from: 1,
      anchor: 'anc-unclosed-1',
      time: tOld,
    }),
    ...legacyRelayTurnEvents({
      seqBase: 20,
      rpcId: 'rpc-settled-2',
      inboxId: 'msg-settled-2',
      text: 'Later completed v0.4.9 turn',
      from: 3,
      anchor: 'anc-settled-2',
      time: tOld + 500,
    }),
    // Post-legacy modern crash (relayFrom: 6 > maxLegacyRoundTo: 4 -> MUST still recover).
    ...legacyRelayTurnEvents({
      seqBase: 30,
      rpcId: 'rpc-modern-3',
      inboxId: 'msg-modern-3',
      text: 'Modern post-upgrade turn',
      from: 6,
      anchor: 'anc-modern-3',
      time: tNew,
    }),
  ]
  rt.readSessionEvidence = async (sid) => {
    if (sid === roomSid) return { status: 'ok', persisted: true, events: roomEvents }
    return { status: 'ok', persisted: true, events: [] }
  }

  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened, 1, 'only the post-legacy modern turn should recover')
  await waitFor(() => delivered.length >= 1, 3000, 'delivery of modern post-upgrade turn')
  await waitFor(() => ![...rt.roomProgress.values()].some(r => r.roomId === room.id), 3000, 'modern round finish')

  assert.equal(delivered.length, 1)
  assert.ok(delivered[0].text.includes('Modern post-upgrade turn'))
  const records = rt.ledger.records(book)
  assert.ok(
    records.some(r => r.event === 'dispatched' && r.targetSeq === 5 && r.skipped === 'legacy-round-completed'),
    'persisted dirty row for pre-floor unclosed asyncRelay must be pruned',
  )
  assert.equal(
    records.filter(r => r.dispatch === 'pending' && r.rpcId === 'rpc-unclosed-1').length,
    1,
    'unclosed pre-floor asyncRelay must not be reconstructed again',
  )
  await ctx.dispose()
})

test('active-room cold scan (includeAsyncRelayed === false) preserves legacyFloor so pre-0.4.10 interrupted turns are not appended to room.log (#3719 / #3760)', async (t) => {
  const { ctx, rt, delivered } = makeHarness(t)
  await rt.load()
  attachDurableMemberDelivery(ctx, rt, delivered)

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const roomSid = 'room-s12'
  const room = {
    id: 'r12',
    name: 'ActiveRoomLegacyFloor',
    sessionId: roomSid,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: 'm-b1-12' },
    seen: { [admin.id]: 2 },
    seq: 2,
    log: [
      { seq: 1, who: 'User', text: 'Completed legacy turn', eventSeq: 20, eventSession: roomSid, session: true, time: 1_732_357_200_100 },
      { seq: 2, who: 'Chief', botId: admin.id, text: 'Legacy reply', time: 1_732_357_200_200 },
    ],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const book = `group-${room.id}`
  const tOld = 1_732_357_200_000
  rt.ledger.append(book, { event: 'anchor', id: 'anc-active-1', from: 1, time: tOld + 50 })
  rt.ledger.append(book, { seq: 1, who: 'User', text: 'Completed legacy turn', eventSeq: 20, eventSession: roomSid, session: true, time: tOld + 100 })
  rt.ledger.append(book, { seq: 2, who: 'Chief', botId: admin.id, text: 'Legacy reply', time: tOld + 200 })
  rt.ledger.append(book, { event: 'round', from: 1, to: 2, passed: [], failed: [], time: tOld + 250 })
  await rt.ledger.written(book)

  const roomEvents = [
    // Historical pre-0.4.10 interrupted turn (non-asyncRelay) chronologically before the completed legacy round.
    {
      seq: 10,
      type: 'user/message',
      time: tOld,
      data: { id: 'msg-active-int-10', content: [{ type: 'text', text: 'Historical interrupted noise' }], source: { kind: 'user', rpcId: 'rpc-active-int-10' } },
    },
    { seq: 11, type: 'turn/end', time: tOld + 5, data: { reason: { kind: 'interrupted' } } },
    // Completed legacy asyncRelay turn at ev.seq=20.
    ...legacyRelayTurnEvents({
      seqBase: 20,
      rpcId: 'rpc-active-settled-20',
      inboxId: 'msg-active-settled-20',
      text: 'Completed legacy turn',
      from: 1,
      anchor: 'anc-active-1',
      time: tOld + 90,
    }),
  ]
  rt.readSessionEvidence = async (sid) => {
    if (sid === roomSid) return { status: 'ok', persisted: true, events: roomEvents }
    return { status: 'ok', persisted: true, events: [] }
  }

  // Simulate an active running round so `rt.roomActive(room.id) === true` -> `includeAsyncRelayed === false`.
  const activeKey = 'active-round-12'
  rt.roomProgress.set(activeKey, {
    roomId: room.id,
    starting: false,
    closed: false,
    abort: new AbortController(),
    slots: [{ id: admin.id, status: 'speaking', ledgerDispatchSeqs: new Set() }],
    userIdentities: new Set(),
  })

  try {
    const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(opened, 0)
    await delay(40)

    const reconstructed = rt.ledger.records(book).filter(r => r.dispatch === 'pending')
    assert.equal(reconstructed.length, 0, 'pre-floor interrupted turn must not be reconstructed while room is active')
    assert.equal(
      room.log.some(line => line.text === 'Historical interrupted noise'),
      false,
      'pre-floor interrupted turn must not pollute in-memory room.log while room is active',
    )
    assert.equal(room.seq, 2, 'room.seq must remain unchanged')
  } finally {
    rt.roomProgress.delete(activeKey)
  }
  await ctx.dispose()
})

test('transiently unreadable source room session defers persisted legacy originTime pending rows fail-closed instead of bypassing pruning (#3719 / #3760)', async (t) => {
  // Subcase A: multi-part room where part 2 is live & readable, part 1 transiently aborts.
  // Dirty rows from part 1 (both explicit eventSession=part1 and sessionless) must defer;
  // a modern crash row verified in part 2 is unaffected, and once part 1 becomes readable,
  // both part 1 dirty rows prune without ever delivering.
  {
    const { ctx, rt, delivered } = makeHarness(t)
    await rt.load()
    attachDurableMemberDelivery(ctx, rt, delivered)

    const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
    rt.state.bots = { [admin.id]: admin }
    rt.state.mainBotId = admin.id

    const part1Sid = 'room-s13-part1'
    const part2Sid = 'room-s13-part2'
    const room = {
      id: 'r13a',
      name: 'TransientUnreadablePartRoom',
      sessionId: part2Sid,
      parts: [{ sessionId: part1Sid, endedAt: 1_733_000_000_000 }],
      admin: admin.id,
      mode: 'admin',
      members: [admin.id],
      sessions: { [admin.id]: 'm-b1-13a' },
      seen: { [admin.id]: 2 },
      seq: 5,
      log: [],
    }
    rt.state.rooms = { [room.id]: room }
    rt.indexSessions?.()

    const book = `group-${room.id}`
    const tOld = 1_732_357_200_000
    // Legacy completed round in part 1 whose user row had eventSeq wiped by vault redaction (requires reading part 1 events to prune).
    rt.ledger.append(book, { event: 'anchor', id: 'anc-p1-redacted', from: 1, time: tOld + 5 })
    rt.ledger.append(book, { seq: 1, who: 'User', text: 'Part 1 secret [REDACTED]', session: true, time: tOld + 10 })
    rt.ledger.append(book, { seq: 2, who: 'Chief', botId: admin.id, text: 'Part 1 reply', time: tOld + 100 })
    rt.ledger.append(book, { event: 'round', from: 1, to: 2, passed: [], failed: [], time: tOld + 150 })
    // Dirty row 1: explicit eventSession = part1Sid, no eventSeq on original row.
    rt.ledger.append(book, {
      seq: 3,
      who: 'User',
      text: 'Part 1 secret raw',
      rpcId: 'rpc-p1-dirty',
      messageId: 'msg-p1-dirty',
      eventSeq: 10,
      eventSession: part1Sid,
      originTime: tOld,
      dispatch: 'pending',
      time: tOld + 86_400_000,
    })
    // Dirty row 2: sessionless originTime row from part 1 pre-relay interrupted turn.
    rt.ledger.append(book, {
      seq: 4,
      who: 'User',
      text: 'Part 1 pre-floor interrupted',
      rpcId: 'rpc-p1-int',
      messageId: 'msg-p1-int',
      originTime: tOld - 1000,
      dispatch: 'pending',
      time: tOld + 86_400_010,
    })
    await rt.ledger.written(book)

    const part1Events = [
      {
        seq: 5,
        type: 'user/message',
        time: tOld - 1000,
        data: { id: 'msg-p1-int', content: [{ type: 'text', text: 'Part 1 pre-floor interrupted' }], source: { kind: 'user', rpcId: 'rpc-p1-int' } },
      },
      { seq: 6, type: 'turn/end', time: tOld - 990, data: { reason: { kind: 'interrupted' } } },
      ...legacyRelayTurnEvents({
        seqBase: 10,
        rpcId: 'rpc-p1-dirty',
        inboxId: 'msg-p1-dirty',
        text: 'Part 1 secret raw',
        from: 1,
        anchor: 'anc-p1-redacted',
        time: tOld,
      }),
    ]
    let part1Readable = false
    rt.readSessionEvidence = async (sid) => {
      if (sid === part2Sid) return { status: 'ok', persisted: true, events: [] }
      if (sid === part1Sid) {
        if (!part1Readable) return { status: 'error', error: new Error('session observation was aborted') }
        return { status: 'ok', persisted: true, events: part1Events }
      }
      return { status: 'ok', persisted: true, events: [] }
    }

    // Pass 1: part 1 aborts -> must defer fail-closed and deliver NOTHING.
    const opened1 = await rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(opened1, 0, 'unreadable legacy part session must defer persisted originTime dirty rows')
    await delay(50)
    assert.equal(delivered.length, 0, 'legacy dirty rows must never bypass pruning when part 1 read aborts')

    // Pass 2: part 1 recovers -> both dirty rows prune cleanly with zero deliveries.
    part1Readable = true
    const opened2 = await rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(opened2, 0)
    await delay(50)
    assert.equal(delivered.length, 0, 'pruned legacy dirty rows must never be delivered after part 1 recovers')
    const records = rt.ledger.records(book)
    assert.ok(records.some(r => r.event === 'dispatched' && r.targetSeq === 3 && r.skipped === 'legacy-round-completed'))
    assert.ok(records.some(r => r.event === 'dispatched' && r.targetSeq === 4 && r.skipped === 'legacy-round-completed'))
    await ctx.dispose()
  }

  // Subcase B: single-part room whose current room session transiently returns unpersisted evidence
  // while durable reader is present -> defers fail-closed, then prunes once persisted evidence arrives.
  {
    const { ctx, rt, delivered } = makeHarness(t)
    await rt.load()
    attachDurableMemberDelivery(ctx, rt, delivered)

    const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
    rt.state.bots = { [admin.id]: admin }
    rt.state.mainBotId = admin.id

    const roomSid = 'room-s13b'
    const room = {
      id: 'r13b',
      name: 'UnpersistedCurrentSessionRoom',
      sessionId: roomSid,
      admin: admin.id,
      mode: 'admin',
      members: [admin.id],
      sessions: { [admin.id]: 'm-b1-13b' },
      seen: { [admin.id]: 2 },
      seq: 3,
      log: [],
    }
    rt.state.rooms = { [room.id]: room }
    rt.indexSessions?.()

    const prevGet = ctx.get
    ctx.get = name => (name === 'sessionPersistence' ? ctx.sessionPersistence : prevGet?.(name))
    const book = `group-${room.id}`
    const tOld = 1_732_357_200_000
    rt.ledger.append(book, { event: 'anchor', id: 'anc-13b', from: 1, time: tOld + 5 })
    rt.ledger.append(book, { seq: 1, who: 'User', text: 'Redacted [REDACTED]', session: true, time: tOld + 10 })
    rt.ledger.append(book, { seq: 2, who: 'Chief', botId: admin.id, text: 'Reply', time: tOld + 100 })
    rt.ledger.append(book, { event: 'round', from: 1, to: 2, passed: [], failed: [], time: tOld + 150 })
    rt.ledger.append(book, {
      seq: 3,
      who: 'User',
      text: 'Redacted raw',
      rpcId: 'rpc-13b-dirty',
      messageId: 'msg-13b-dirty',
      eventSeq: 10,
      eventSession: roomSid,
      originTime: tOld,
      dispatch: 'pending',
      time: tOld + 86_400_000,
    })
    await rt.ledger.written(book)

    const roomEvents = legacyRelayTurnEvents({
      seqBase: 10,
      rpcId: 'rpc-13b-dirty',
      inboxId: 'msg-13b-dirty',
      text: 'Redacted raw',
      from: 1,
      anchor: 'anc-13b',
      time: tOld,
    })
    let durableNow = false
    rt.readSessionEvidence = async (sid) => {
      if (sid === roomSid) {
        return durableNow
          ? { status: 'ok', persisted: true, events: roomEvents }
          : { status: 'ok', persisted: false, events: [] }
      }
      return { status: 'ok', persisted: true, events: [] }
    }

    const opened1 = await rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(opened1, 0, 'unpersisted room session evidence must defer legacy dirty row')
    await delay(50)
    assert.equal(delivered.length, 0)

    durableNow = true
    const opened2 = await rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(opened2, 0)
    await delay(50)
    assert.equal(delivered.length, 0)
    assert.ok(
      rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === 3 && r.skipped === 'legacy-round-completed'),
      'dirty row must prune cleanly once durable persisted evidence is readable',
    )
    await ctx.dispose()
  }
})

test('pruned/duplicate legacy cold-reconstructed rows and lifecycle events stay hidden across groupSearch, groupLinesAfter, groupLine, searchGroupLog, read_group_chat, groupRows, and room.log (#3760)', async (t) => {
  const { ctx, rt, delivered } = makeHarness(t)
  await rt.load()
  attachDurableMemberDelivery(ctx, rt, delivered)

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const roomSid = 'room-s14'
  const tOld = 1_732_357_200_000
  const room = {
    id: 'r14',
    name: 'ReadPathCleanupRoom',
    sessionId: roomSid,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: 'm-b1-14' },
    seen: { [admin.id]: 4 },
    seq: 9,
    // Simulate a state.json room.log whose tail was overwritten by v0.4.11 cold-reconstructed dirty rows.
    log: [
      { seq: 5, who: 'User', text: 'Legacy alpha token-needle', rpcId: 'rpc-dup-1', messageId: 'msg-dup-1', eventSeq: 10, eventSession: roomSid, originTime: tOld, dispatch: 'pending', time: tOld + 86_400_000 },
      { seq: 6, who: 'User', text: 'Legacy beta redacted-needle', rpcId: 'rpc-dup-2', messageId: 'msg-dup-2', eventSeq: 20, eventSession: roomSid, originTime: tOld + 500, dispatch: 'pending', time: tOld + 86_400_100 },
      { seq: 7, who: 'User', text: 'Legacy alpha already-replayed token-needle', rpcId: 'rpc-dup-3', messageId: 'msg-dup-3', eventSeq: 10, eventSession: roomSid, originTime: tOld, dispatch: 'pending', time: tOld + 86_400_200 },
    ],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const book = `group-${room.id}`
  // Real legacy v0.4.9 history (seq 1..4).
  rt.ledger.append(book, { event: 'anchor', id: 'anc-14-1', from: 1, time: tOld + 5 })
  rt.ledger.append(book, { seq: 1, who: 'User', text: 'Legacy alpha token-needle', eventSeq: 10, eventSession: roomSid, session: true, time: tOld + 10 })
  rt.ledger.append(book, { seq: 2, who: 'Chief', botId: admin.id, text: 'Alpha reply', time: tOld + 100 })
  rt.ledger.append(book, { event: 'round', from: 1, to: 2, passed: [], failed: [], time: tOld + 150 })
  rt.ledger.append(book, { event: 'anchor', id: 'anc-14-2', from: 3, time: tOld + 505 })
  rt.ledger.append(book, { seq: 3, who: 'User', text: 'Legacy beta redacted-needle', session: true, time: tOld + 510 })
  rt.ledger.append(book, { seq: 4, who: 'Chief', botId: admin.id, text: 'Beta reply', time: tOld + 600 })
  rt.ledger.append(book, { event: 'round', from: 3, to: 4, passed: [], failed: [], time: tOld + 650 })

  // Dirty v0.4.11 rows at tail (seq 5..7) + supersede records + a real modern message (seq 8).
  // seq 5: cold duplicate matching eventSeq=10 + eventSession, superseded by v0.4.11.
  rt.ledger.append(book, { seq: 5, who: 'User', text: 'Legacy alpha token-needle', rpcId: 'rpc-dup-1', messageId: 'msg-dup-1', eventSeq: 10, eventSession: roomSid, originTime: tOld, dispatch: 'pending', time: tOld + 86_400_000 })
  rt.ledger.append(book, { event: 'supersede', targetSeq: 5, reason: 'session-claimed', time: tOld + 86_400_001 })
  // seq 6: cold duplicate for vault-redacted seq 3 (no eventSeq on seq 3), superseded by v0.4.11.
  rt.ledger.append(book, { seq: 6, who: 'User', text: 'Legacy beta redacted-needle', rpcId: 'rpc-dup-2', messageId: 'msg-dup-2', eventSeq: 20, eventSession: roomSid, originTime: tOld + 500, dispatch: 'pending', time: tOld + 86_400_100 })
  rt.ledger.append(book, { event: 'supersede', targetSeq: 6, reason: 'session-claimed', time: tOld + 86_400_101 })
  // seq 7: cold duplicate that v0.4.11 ALREADY dispatched (dispatched without skipped) matching legacy eventSeq=10.
  rt.ledger.append(book, { seq: 7, who: 'User', text: 'Legacy alpha already-replayed token-needle', rpcId: 'rpc-dup-3', messageId: 'msg-dup-3', eventSeq: 10, eventSession: roomSid, originTime: tOld, dispatch: 'pending', time: tOld + 86_400_200 })
  rt.ledger.append(book, { event: 'dispatched', targetSeq: 7, all: true, time: tOld + 86_400_205 })
  // seq 8: genuine modern user message (must remain visible everywhere).
  rt.ledger.append(book, { seq: 8, who: 'User', text: 'Fresh modern token-needle', rpcId: 'rpc-mod-8', messageId: 'msg-mod-8', eventSeq: 30, eventSession: roomSid, session: true, time: tOld + 90_000_000 })
  // seq 9: structured goal notice carrying `event: 'start'` + `kind: 'notice'` (must NOT be mistaken for a ledger lifecycle event).
  rt.ledger.append(book, { seq: 9, who: 'DS Bot', kind: 'notice', reason: 'goal', event: 'start', title: 'Launch', stage: 1, count: 2, next: 'Build', text: 'Goal started', time: tOld + 90_000_100 })
  await rt.ledger.written(book)

  const roomEvents = [
    ...legacyRelayTurnEvents({ seqBase: 10, rpcId: 'rpc-dup-1', inboxId: 'msg-dup-1', text: 'Legacy alpha token-needle', from: 1, anchor: 'anc-14-1', time: tOld }),
    ...legacyRelayTurnEvents({ seqBase: 20, rpcId: 'rpc-dup-2', inboxId: 'msg-dup-2', text: 'Legacy beta redacted-needle', from: 3, anchor: 'anc-14-2', time: tOld + 500 }),
  ]
  rt.readSessionEvidence = async (sid) => {
    if (sid === roomSid) return { status: 'ok', persisted: true, events: roomEvents }
    return { status: 'ok', persisted: true, events: [] }
  }

  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened, 0)
  await delay(40)
  assert.equal(delivered.length, 0)

  // 1. UI groupSearch must only return original seq 1 + modern seq 8 for `token-needle`, and only seq 3 for `redacted-needle`.
  const searchToken = rt.groupSearch(room.id, 'token-needle')
  assert.deepEqual(searchToken.results.map(h => h.seq), [8, 1], 'groupSearch must exclude legacy skipped/duplicate cold rows')
  const searchRedacted = rt.groupSearch(room.id, 'redacted-needle')
  assert.deepEqual(searchRedacted.results.map(h => h.seq), [3], 'groupSearch must exclude superseded skipped redacted cold rows')

  // 2. groupLinesAfter(roomId) with undefined `since` (approval-review) must exclude all ledger lifecycle events and dirty rows (seq 5, 6, 7), while preserving structured goal notices (seq 9).
  const allAfter = await rt.groupLinesAfter(room.id)
  assert.equal(allAfter.some(line => !Number.isInteger(line.seq)), false, 'groupLinesAfter(undefined) must never return ledger lifecycle events')
  assert.deepEqual(allAfter.map(line => line.seq), [1, 2, 3, 4, 8, 9], 'groupLinesAfter(undefined) must hide legacy cold duplicates while keeping goal notices')

  // 3. groupLinesAfter(roomId, 4) (memory-review cursor after seq 4) must see ONLY seq 8 & 9, never seq 5..7.
  const deltaAfter = await rt.groupLinesAfter(room.id, 4)
  assert.deepEqual(deltaAfter.map(line => line.seq), [8, 9], 'memory-review cursor must not re-ingest legacy cold duplicates')

  // 4. groupLine must hide dirty seq 5, 6, 7 while still returning real seq 1, 3, 8, and goal notice seq 9.
  assert.equal(await rt.groupLine(room.id, 5), undefined)
  assert.equal(await rt.groupLine(room.id, 6), undefined)
  assert.equal(await rt.groupLine(room.id, 7), undefined)
  assert.equal((await rt.groupLine(room.id, 1))?.seq, 1)
  assert.equal((await rt.groupLine(room.id, 8))?.seq, 8)
  assert.equal((await rt.groupLine(room.id, 9))?.event, 'start')

  // 5. searchGroupLog (read_group_chat query) must hide dirty seq 5, 6, 7.
  const botSearchToken = await rt.searchGroupLog(room.id, 'token-needle')
  assert.deepEqual(botSearchToken.map(line => line.seq), [8, 1])
  const botSearchRedacted = await rt.searchGroupLog(room.id, 'redacted-needle')
  assert.deepEqual(botSearchRedacted.map(line => line.seq), [3])

  // 6. read_group_chat (before_seq and latest) + room.log must hide dirty seq 5, 6, 7 and restore real tail in room.log.
  const readTool = rt.teamTools.find(tool => tool.name === 'read_group_chat')
  assert.ok(readTool, 'read_group_chat tool should be registered')
  const beforeOut = await readTool.execute({ group: room.name, before_seq: 9 }, { agent: { id: admin.sessionId } })
  assert.ok(beforeOut.includes('#1 ') && beforeOut.includes('#3 ') && beforeOut.includes('#8 '), `read_group_chat(before_seq) should keep real lines: ${beforeOut}`)
  assert.equal(beforeOut.includes('#5 ') || beforeOut.includes('#6 ') || beforeOut.includes('#7 '), false, `read_group_chat(before_seq) must hide dirty duplicates: ${beforeOut}`)

  const latestOut = await readTool.execute({ group: room.name }, { agent: { id: admin.sessionId } })
  assert.ok(latestOut.includes('Alpha reply') && latestOut.includes('Fresh modern token-needle'), `read_group_chat latest should restore real room.log tail: ${latestOut}`)
  assert.equal(latestOut.includes('already-replayed'), false, `read_group_chat latest must not show dirty duplicate rows: ${latestOut}`)
  assert.deepEqual(room.log.map(line => line.seq), [1, 2, 3, 4, 8, 9], 'room.log must strip legacy cold duplicates and backfill real tail')

  // 7. rowsView / groupRows must also exclude un-superseded dirty duplicate seq 7.
  const rows = rt.groupRows(room.id, 1, 8)
  assert.equal(rows.some(r => r.seq === 5 || r.seq === 6 || r.seq === 7), false, 'groupRows must exclude legacy cold duplicate rows')
  await ctx.dispose()
})

test('empty pre-0.4.10 legacy round (to < from) never swallows a modern crashed turn starting at from (#3760)', async (t) => {
  const { ctx, rt, delivered } = makeHarness(t)
  await rt.load()
  attachDurableMemberDelivery(ctx, rt, delivered)

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const roomSid = 'room-s15'
  const room = {
    id: 'r15',
    name: 'EmptyLegacyRoundRoom',
    sessionId: roomSid,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: 'm-b1-15' },
    seen: { [admin.id]: 1 },
    seq: 2,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const book = `group-${room.id}`
  const tOld = 1_732_357_200_000
  const tNew = 1_733_920_000_000

  // Empty legacy round where v0.4.9 wrote `from: 2, to: 1` (all members failed/stopped before logging a line).
  rt.ledger.append(book, { event: 'round', from: 2, to: 1, passed: [], failed: ['Chief'], time: tOld + 100 })
  // Modern v0.4.10+ turn started at `from: 2` (`session: true` with rpcId+messageId) and crashed before member delivery.
  rt.ledger.append(book, {
    seq: 2,
    who: 'User',
    text: 'Modern crash at seq 2 right after empty legacy round',
    rpcId: 'rpc-modern-after-empty',
    messageId: 'msg-modern-after-empty',
    eventSeq: 10,
    eventSession: roomSid,
    session: true,
    time: tNew + 10,
  })
  await rt.ledger.written(book)

  const roomEvents = legacyRelayTurnEvents({
    seqBase: 10,
    rpcId: 'rpc-modern-after-empty',
    inboxId: 'msg-modern-after-empty',
    text: 'Modern crash at seq 2 right after empty legacy round',
    from: 2,
    anchor: 'anc-modern-after-empty',
    time: tNew,
  })
  rt.readSessionEvidence = async (sid) => {
    if (sid === roomSid) return { status: 'ok', persisted: true, events: roomEvents }
    return { status: 'ok', persisted: true, events: [] }
  }

  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened, 1, 'empty legacy round {from:2, to:1} must NOT mark modern turn at from:2 as settled')
  await waitFor(() => delivered.length >= 1, 3000, 'delivery of modern turn after empty legacy round')
  await waitFor(() => ![...rt.roomProgress.values()].some(r => r.roomId === room.id), 3000, 'round finish')

  assert.equal(delivered.length, 1)
  assert.ok(delivered[0].text.includes('Modern crash at seq 2 right after empty legacy round'))
  await ctx.dispose()
})

test('recovered media enrichment > TEXT_KEPT delivers full OCR text, ignores user literal [Image 1], and survives concurrent room.log shifts (#3719)', async (t) => {
  const { ctx, rt, delivered } = makeHarness(t)
  await rt.load()
  attachDurableMemberDelivery(ctx, rt, delivered)

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const roomSid = 'room-s16'
  const room = {
    id: 'r16',
    name: 'LongOcrEnrichmentRoom',
    sessionId: roomSid,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: 'm-b1-16' },
    seen: {},
    seq: 1,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const tailMarker = 'OCR_TAIL_MARKER_PAST_2000_CHARS'
  const longOcrBody = `${'A'.repeat(2300)} ${tailMarker}`
  let imagesForGroupCalls = 0
  rt.imagesForGroup = async (attachments) => {
    imagesForGroupCalls += 1
    // Mutate room.log during the async OCR call (shifting indices) to verify currentLogIndex re-lookup.
    room.log.unshift({ seq: 0, who: 'System', text: 'Concurrent shift sentinel', time: Date.now() - 1000 })
    return attachments.map(att => `[Image ${att.name}, read by vision-mock:]\n${longOcrBody}\n[End of image ${att.name}]`)
  }

  const book = `group-${room.id}`
  const img = { attachmentId: 'att-long-ocr-1', mimeType: 'image/png', name: 'long-doc.png' }
  const file = { attachmentId: 'att-long-file-1', mimeType: 'text/plain', name: 'notes.txt', bytes: 512 }
  // User prompt literally mentions "[Image 1]" — must NOT falsely skip OCR enrichment.
  rt.ledger.append(book, {
    seq: 1,
    who: 'User',
    text: 'Please compare [Image 1] with the attached notes',
    images: [img],
    files: [file],
    rpcId: 'rpc-long-ocr',
    messageId: 'msg-long-ocr',
    dispatch: 'pending',
    time: Date.now(),
  })
  await rt.ledger.written(book)

  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened, 1)
  await waitFor(
    () => delivered.length >= 1
      && ![...rt.roomProgress.values()].some(r => r.roomId === room.id)
      && rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === 1),
    3000,
    'delivery of long-OCR recovered post',
  )

  assert.equal(imagesForGroupCalls, 1, 'literal [Image 1] in user text must not suppress rt.imagesForGroup')
  assert.ok(
    delivered[0].text.includes(tailMarker),
    'member prompt must receive full enriched OCR past TEXT_KEPT instead of falling back to un-enriched ledger record',
  )
  assert.ok(
    delivered[0].text.includes('[File "notes.txt" (512 bytes) attached]'),
    'member prompt must include fileLine summary past TEXT_KEPT',
  )
  assert.equal(room.log[0]?.seq, 0, 'concurrent room.log shift sentinel must not be overwritten at stale index')
  assert.equal(room.log[0]?.text, 'Concurrent shift sentinel')
  const updatedLine = room.log.find(line => line.seq === 1)
  assert.ok(updatedLine !== undefined && updatedLine.length > 2000 && updatedLine.text.length <= 2000, 'room.log entry must remain bounded to TEXT_KEPT')
  await ctx.dispose()
})

test('unclosed pre-0.4.10 asyncRelay before a later legacy user row (with NO event:round) is settled via maxLegacySettledSeq (#3760)', async (t) => {
  const { ctx, rt, delivered } = makeHarness(t)
  await rt.load()
  attachDurableMemberDelivery(ctx, rt, delivered)

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const roomSid = 'room-s17'
  const room = {
    id: 'r17',
    name: 'NoRoundLegacyMaxSeqRoom',
    sessionId: roomSid,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: 'm-b1-17' },
    seen: { [admin.id]: 3 },
    seq: 4,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const book = `group-${room.id}`
  const tOld = 1_732_357_200_000
  const tNew = 1_733_920_000_000

  // Turn 1 (seq 1): unclosed pre-0.4.10 asyncRelay with vault-redacted eventSeq (NO event:round anywhere in book).
  rt.ledger.append(book, { event: 'anchor', id: 'anc-17-1', from: 1, time: tOld + 5 })
  rt.ledger.append(book, { seq: 1, who: 'User', text: 'Redacted unclosed [REDACTED]', session: true, time: tOld + 10 })
  // Turn 2 (seq 3): later pre-0.4.10 user row WITHOUT event:round establishes maxLegacySettledSeq = 3 and legacyFloor = ev.seq 20.
  rt.ledger.append(book, { seq: 3, who: 'User', text: 'Later legacy user row without round', eventSeq: 20, eventSession: roomSid, session: true, time: tOld + 500 })
  // Persisted dirty v0.4.11 pending row for Turn 1.
  rt.ledger.append(book, {
    seq: 4,
    who: 'User',
    text: 'Redacted unclosed raw',
    rpcId: 'rpc-17-unclosed',
    messageId: 'msg-17-unclosed',
    eventSeq: 10,
    eventSession: roomSid,
    originTime: tOld,
    dispatch: 'pending',
    time: tOld + 86_400_000,
  })
  await rt.ledger.written(book)

  const roomEvents = [
    ...legacyRelayTurnEvents({
      seqBase: 10,
      rpcId: 'rpc-17-unclosed',
      inboxId: 'msg-17-unclosed',
      text: 'Redacted unclosed raw',
      from: 1,
      anchor: 'anc-17-1',
      time: tOld,
    }),
    ...legacyRelayTurnEvents({
      seqBase: 20,
      rpcId: 'rpc-17-later',
      inboxId: 'msg-17-later',
      text: 'Later legacy user row without round',
      from: 3,
      anchor: 'anc-17-2',
      time: tOld + 490,
    }),
    // Modern post-upgrade crash (relayFrom: 5 > maxLegacySettledSeq: 3 -> must recover).
    ...legacyRelayTurnEvents({
      seqBase: 30,
      rpcId: 'rpc-17-modern',
      inboxId: 'msg-17-modern',
      text: 'Modern post-upgrade turn 17',
      from: 5,
      anchor: 'anc-17-3',
      time: tNew,
    }),
  ]
  rt.readSessionEvidence = async (sid) => {
    if (sid === roomSid) return { status: 'ok', persisted: true, events: roomEvents }
    return { status: 'ok', persisted: true, events: [] }
  }

  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened, 1, 'only the post-legacy modern turn should recover')
  await waitFor(() => delivered.length >= 1, 3000, 'delivery of modern turn 17')
  await waitFor(() => ![...rt.roomProgress.values()].some(r => r.roomId === room.id), 3000, 'round finish')

  assert.equal(delivered.length, 1)
  assert.ok(delivered[0].text.includes('Modern post-upgrade turn 17'))
  assert.ok(
    rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === 4 && r.skipped === 'legacy-round-completed'),
    'dirty row for unclosed asyncRelay before later legacy user row must be pruned without needing event:round',
  )
  await ctx.dispose()
})

test('read-only window skips per-row isPersisted checks and refreshes room.log when ledger later appends legacy-round-completed (#3760)', async (t) => {
  const { ctx, rt } = makeHarness(t)
  await rt.load()

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const roomSid = 'room-s18'
  const tOld = 1_732_357_200_000
  const room = {
    id: 'r18',
    name: 'ReadOnlyRefreshRoom',
    sessionId: roomSid,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: 'm-b1-18' },
    seen: { [admin.id]: 2 },
    seq: 3,
    log: [
      { seq: 3, who: 'User', text: 'Redacted cold dirty row', rpcId: 'rpc-18-dirty', messageId: 'msg-18-dirty', originTime: tOld, dispatch: 'pending', time: tOld + 86_400_000 },
    ],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const book = `group-${room.id}`
  rt.ledger.append(book, { seq: 1, who: 'User', text: 'Real legacy user msg', session: true, time: tOld + 10 })
  rt.ledger.append(book, { seq: 2, who: 'Chief', botId: admin.id, text: 'Real legacy reply', time: tOld + 100 })
  rt.ledger.append(book, { seq: 3, who: 'User', text: 'Redacted cold dirty row', rpcId: 'rpc-18-dirty', messageId: 'msg-18-dirty', originTime: tOld, dispatch: 'pending', time: tOld + 86_400_000 })
  await rt.ledger.written(book)

  // Put runtime into read-only mode and spy on `rt.ledger.isPersisted`.
  rt.readOnly = () => ({ pid: 99999 })
  let isPersistedCalls = 0
  const origIsPersisted = rt.ledger.isPersisted?.bind(rt.ledger)
  rt.ledger.isPersisted = (...args) => {
    isPersistedCalls += 1
    return origIsPersisted ? origIsPersisted(...args) : true
  }

  // First read-only ensureRoomLog: before writer prunes seq 3 (no eventSeq match), seq 3 is still present.
  rt.ensureRoomLog(room)
  assert.deepEqual(room.log.map(l => l.seq), [3])
  assert.equal(isPersistedCalls, 0, 'read-only ensureRoomLog must not call isPersisted per row')

  // Writer process appends `{ event: 'dispatched', targetSeq: 3, all: true, skipped: 'legacy-round-completed' }`.
  rt.ledger.append(book, { event: 'dispatched', targetSeq: 3, all: true, skipped: 'legacy-round-completed', time: tOld + 90_000_000 })
  await rt.ledger.written(book)

  // Next read-only ensureRoomLog (e.g., via groupSearch) detects ledger growth, strips seq 3, and backfills seq 1..2.
  const search = rt.groupSearch(room.id, 'Real legacy')
  assert.deepEqual(search.results.map(r => r.seq), [2, 1])
  assert.deepEqual(room.log.map(l => l.seq), [1, 2], 'read-only room.log must prune newly-skipped dirty row and backfill real tail')
  assert.equal(isPersistedCalls, 0, 'read-only refresh + groupSearch must never call isPersisted per row')
  await ctx.dispose()
})

test('truncated modern v0.4.10+ ledger never swallows an unsettled modern relay whose original row fell below minSeq (#3760 / #3719)', async (t) => {
  // Subcase A: modern v0.4.10+ room with modern user rows in room.log tail (minSeq = 51) +
  // later bot reply & seen = 52 + persisted cold-reconstructed pending row for Turn 1 (relayFrom = 10).
  {
    const { ctx, rt, delivered } = makeHarness(t)
    await rt.load()
    attachDurableMemberDelivery(ctx, rt, delivered)

    const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
    rt.state.bots = { [admin.id]: admin }
    rt.state.mainBotId = admin.id

    const roomSid = 'room-s19a'
    const tNew = 1_733_920_000_000
    const room = {
      id: 'r19a',
      name: 'TruncatedModernRoom',
      sessionId: roomSid,
      admin: admin.id,
      mode: 'admin',
      members: [admin.id],
      sessions: { [admin.id]: 'm-b1-19a' },
      seen: { [admin.id]: 52 },
      seq: 53,
      log: [
        { seq: 51, who: 'User', text: 'Later modern message', rpcId: 'rpc-mod-51', messageId: 'msg-mod-51', eventSeq: 20, eventSession: roomSid, session: true, time: tNew + 5000 },
        { seq: 52, who: 'Chief', botId: admin.id, text: 'Later modern reply', time: tNew + 5100 },
      ],
    }
    rt.state.rooms = { [room.id]: room }
    rt.indexSessions?.()

    const book = `group-${room.id}`
    rt.ledger.append(book, { seq: 51, who: 'User', text: 'Later modern message', rpcId: 'rpc-mod-51', messageId: 'msg-mod-51', eventSeq: 20, eventSession: roomSid, session: true, time: tNew + 5000 })
    rt.ledger.append(book, { seq: 52, who: 'Chief', botId: admin.id, text: 'Later modern reply', time: tNew + 5100 })
    // Persisted cold-reconstructed pending row for modern crashed Turn 1 (relayFrom: 10 < minSeq: 51).
    rt.ledger.append(book, {
      seq: 53,
      who: 'User',
      text: 'Modern turn 10 crashed before member receipt',
      rpcId: 'rpc-mod-10',
      messageId: 'msg-mod-10',
      eventSeq: 10,
      eventSession: roomSid,
      originTime: tNew,
      dispatch: 'pending',
      time: tNew + 6000,
    })
    await rt.ledger.written(book)

    const roomEvents = [
      ...legacyRelayTurnEvents({
        seqBase: 10,
        rpcId: 'rpc-mod-10',
        inboxId: 'msg-mod-10',
        text: 'Modern turn 10 crashed before member receipt',
        from: 10,
        anchor: 'anc-mod-10',
        time: tNew,
      }),
    ]
    rt.readSessionEvidence = async (sid) => {
      if (sid === roomSid) return { status: 'ok', persisted: true, events: roomEvents }
      return { status: 'ok', persisted: true, events: [] }
    }

    const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(opened, 1, 'truncated modern room must recover unsettled modern turn even when relayFrom < minSeq')
    await waitFor(() => delivered.length >= 1, 3000, 'delivery of truncated modern turn')
    await waitFor(() => ![...rt.roomProgress.values()].some(r => r.roomId === room.id), 3000, 'round finish')

    assert.equal(delivered.length, 1)
    assert.ok(delivered[0].text.includes('Modern turn 10 crashed before member receipt'))
    assert.equal(
      rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === 53 && r.skipped === 'legacy-round-completed'),
      false,
      'modern pending row must never be marked legacy-round-completed solely because relayFrom < minSeq',
    )
    await ctx.dispose()
  }

  // Subcase B: truncated ledger with NO completion progression evidence (seen={}, cleanFloor={}, no bot reply)
  // must never swallow an earlier asyncRelay turn.
  {
    const { ctx, rt, delivered } = makeHarness(t)
    await rt.load()
    attachDurableMemberDelivery(ctx, rt, delivered)

    const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
    rt.state.bots = { [admin.id]: admin }
    rt.state.mainBotId = admin.id

    const roomSid = 'room-s19b'
    const tNew = 1_733_920_000_000
    const room = {
      id: 'r19b',
      name: 'NoProgressionTruncatedRoom',
      sessionId: roomSid,
      admin: admin.id,
      mode: 'admin',
      members: [admin.id],
      sessions: { [admin.id]: 'm-b1-19b' },
      seen: {},
      seq: 51,
      log: [],
    }
    rt.state.rooms = { [room.id]: room }
    rt.indexSessions?.()

    const book = `group-${room.id}`
    rt.ledger.append(book, { seq: 51, who: 'DS Bot', kind: 'notice', text: 'System notice only', time: tNew + 1000 })
    await rt.ledger.written(book)

    const roomEvents = legacyRelayTurnEvents({
      seqBase: 10,
      rpcId: 'rpc-noprog-10',
      inboxId: 'msg-noprog-10',
      text: 'Unanswered turn before notice-only minSeq',
      from: 10,
      anchor: 'anc-noprog-10',
      time: tNew,
    })
    rt.readSessionEvidence = async (sid) => {
      if (sid === roomSid) return { status: 'ok', persisted: true, events: roomEvents }
      return { status: 'ok', persisted: true, events: [] }
    }

    const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(opened, 1, 'truncated ledger with zero progression evidence must not swallow earlier relay')
    await waitFor(() => delivered.length >= 1, 3000, 'delivery of unanswered turn')
    await waitFor(() => ![...rt.roomProgress.values()].some(r => r.roomId === room.id), 3000, 'round finish')
    assert.ok(delivered[0].text.includes('Unanswered turn before notice-only minSeq'))
    await ctx.dispose()
  }

  // Subcase C: truncated ledger tail containing ONLY later Bot replies (zero user rows, zero lifecycle
  // events, seen=52, maxBotReplySeq=52) has no positive legacy boundary and must NOT swallow a modern relay.
  {
    const { ctx, rt, delivered } = makeHarness(t)
    await rt.load()
    attachDurableMemberDelivery(ctx, rt, delivered)

    const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
    rt.state.bots = { [admin.id]: admin }
    rt.state.mainBotId = admin.id

    const roomSid = 'room-s19c'
    const tNew = 1_733_920_000_000
    const room = {
      id: 'r19c',
      name: 'BotReplyOnlyTailRoom',
      sessionId: roomSid,
      admin: admin.id,
      mode: 'admin',
      members: [admin.id],
      sessions: { [admin.id]: 'm-b1-19c' },
      seen: { [admin.id]: 52 },
      seq: 52,
      log: [
        { seq: 51, who: 'Chief', botId: admin.id, text: 'Bot update 1', time: tNew + 1000 },
        { seq: 52, who: 'Chief', botId: admin.id, text: 'Bot update 2', time: tNew + 2000 },
      ],
    }
    rt.state.rooms = { [room.id]: room }
    rt.indexSessions?.()

    const book = `group-${room.id}`
    rt.ledger.append(book, { seq: 51, who: 'Chief', botId: admin.id, text: 'Bot update 1', time: tNew + 1000 })
    rt.ledger.append(book, { seq: 52, who: 'Chief', botId: admin.id, text: 'Bot update 2', time: tNew + 2000 })
    await rt.ledger.written(book)

    const roomEvents = legacyRelayTurnEvents({
      seqBase: 10,
      rpcId: 'rpc-botonly-10',
      inboxId: 'msg-botonly-10',
      text: 'Modern relay before bot-reply-only tail',
      from: 10,
      anchor: 'anc-botonly-10',
      time: tNew,
    })
    rt.readSessionEvidence = async (sid) => {
      if (sid === roomSid) return { status: 'ok', persisted: true, events: roomEvents }
      return { status: 'ok', persisted: true, events: [] }
    }

    const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(opened, 1, 'bot-reply-only truncated tail without legacy boundary must not swallow earlier relay')
    await waitFor(() => delivered.length >= 1, 3000, 'delivery of modern relay before bot-only tail')
    await waitFor(() => ![...rt.roomProgress.values()].some(r => r.roomId === room.id), 3000, 'round finish')
    assert.ok(delivered[0].text.includes('Modern relay before bot-reply-only tail'))
    await ctx.dispose()
  }
})

test('deleted part session distinguishes unpersisted not_found (defer fail-closed) from confirmed not_found (hold without replay or FIFO deadlock) (#3760)', async (t) => {
  const { ctx, rt, delivered } = makeHarness(t)
  await rt.load()
  attachDurableMemberDelivery(ctx, rt, delivered)

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const part1Sid = 'room-s20-part1-deleted'
  const part2Sid = 'room-s20-part2-live'
  const room = {
    id: 'r20',
    name: 'DeletedPartSessionRoom',
    sessionId: part2Sid,
    parts: [{ sessionId: part1Sid, endedAt: 1_733_000_000_000 }],
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: 'm-b1-20' },
    seen: { [admin.id]: 2 },
    seq: 5,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const prevGet = ctx.get
  ctx.get = name => (name === 'sessionPersistence' ? ctx.sessionPersistence : prevGet?.(name))

  const book = `group-${room.id}`
  const tOld = 1_732_357_200_000
  const tNew = 1_733_920_000_000
  // Legacy round in part 1 whose original row was vault-redacted (no eventSeq).
  rt.ledger.append(book, { event: 'anchor', id: 'anc-20-p1', from: 1, time: tOld + 5 })
  rt.ledger.append(book, { seq: 1, who: 'User', text: 'Part 1 redacted [REDACTED]', session: true, time: tOld + 10 })
  rt.ledger.append(book, { seq: 2, who: 'Chief', botId: admin.id, text: 'Part 1 reply', time: tOld + 100 })
  rt.ledger.append(book, { event: 'round', from: 1, to: 2, passed: [], failed: [], time: tOld + 150 })
  // seq 3: ambiguous cold-reconstructed row from deleted part 1 (no hasReferences).
  rt.ledger.append(book, {
    seq: 3,
    who: 'User',
    text: 'Ambiguous part 1 row without refs',
    rpcId: 'rpc-20-p1-plain',
    messageId: 'msg-20-p1-plain',
    eventSeq: 10,
    eventSession: part1Sid,
    originTime: tOld,
    dispatch: 'pending',
    time: tOld + 86_400_000,
  })
  // seq 4: cold-reconstructed row from deleted part 1 WITH hasReferences: true.
  rt.ledger.append(book, {
    seq: 4,
    who: 'User',
    text: 'Ambiguous part 1 row with lost refs',
    hasReferences: true,
    rpcId: 'rpc-20-p1-ref',
    messageId: 'msg-20-p1-ref',
    eventSeq: 15,
    eventSession: part1Sid,
    originTime: tOld + 20,
    dispatch: 'pending',
    time: tOld + 86_400_010,
  })
  // seq 5: genuine modern unsettled crash in readable part 2 right behind seq 3..4.
  rt.ledger.append(book, {
    seq: 5,
    who: 'User',
    text: 'Genuine part 2 modern message',
    rpcId: 'rpc-20-p2-modern',
    messageId: 'msg-20-p2-modern',
    eventSeq: 10,
    eventSession: part2Sid,
    originTime: tNew,
    dispatch: 'pending',
    time: tNew + 50,
  })
  await rt.ledger.written(book)

  const part2Events = legacyRelayTurnEvents({
    seqBase: 10,
    rpcId: 'rpc-20-p2-modern',
    inboxId: 'msg-20-p2-modern',
    text: 'Genuine part 2 modern message',
    from: 5,
    anchor: 'anc-20-p2',
    time: tNew,
  })
  let part1Mode = 'unpersisted_not_found'
  rt.readSessionEvidence = async (sid) => {
    if (sid === part2Sid) return { status: 'ok', persisted: true, events: part2Events }
    if (sid === part1Sid) {
      if (part1Mode === 'unpersisted_not_found') return { status: 'not_found', persisted: false, events: [] }
      return { status: 'not_found', persisted: true, events: [] }
    }
    return { status: 'ok', persisted: true, events: [] }
  }

  // Pass 1: unpersisted not_found must defer fail-closed (neither replaying seq 3/4 nor skipping ahead to seq 5).
  const opened1 = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened1, 0, 'unpersisted not_found must defer fail-closed')
  await delay(40)
  assert.equal(delivered.length, 0)

  // Pass 2: confirmed persisted not_found holds seq 3 & seq 4 visible/pending WITHOUT auto-replay
  // and WITHOUT forging legacy-round-completed, while unblocking genuine part 2 seq 5!
  part1Mode = 'confirmed_not_found'
  const opened2 = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened2, 1, 'confirmed deleted part 1 rows must not deadlock part 2 modern turn')
  await waitFor(() => delivered.length >= 1, 3000, 'delivery of part 2 modern turn')
  await waitFor(() => ![...rt.roomProgress.values()].some(r => r.roomId === room.id), 3000, 'part 2 round finish')

  assert.equal(delivered.length, 1)
  assert.ok(delivered[0].text.includes('Genuine part 2 modern message'))
  const records = rt.ledger.records(book)
  assert.equal(records.some(r => r.event === 'dispatched' && (r.targetSeq === 3 || r.targetSeq === 4)), false, 'ambiguous deleted-part rows must stay untouched pending without forged completion')
  assert.ok(rt.groupSearch(room.id, 'Ambiguous part 1').results.some(r => r.seq === 3), 'held deleted-part pending row remains visible in search')
  await ctx.dispose()
})

test('suffix behind a blocked cold barrier never bypasses member receipt checks when the barrier clears mid-await (#3760)', async (t) => {
  const { ctx, rt, delivered } = makeHarness(t)
  await rt.load()
  const memberEvents = attachDurableMemberDelivery(ctx, rt, delivered)

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const part1Sid = 'room-s21-part1'
  const part2Sid = 'room-s21-part2'
  const memberSid = 'm-b1-21'
  const room = {
    id: 'r21',
    name: 'BarrierClearsMidAwaitRoom',
    sessionId: part2Sid,
    parts: [{ sessionId: part1Sid, endedAt: 1_733_000_000_000 }],
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: memberSid },
    seen: { [admin.id]: 2 },
    seq: 5,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const book = `group-${room.id}`
  const tOld = 1_732_357_200_000
  const tNew = 1_733_920_000_000
  // Legacy round in part 1 (redacted eventSeq).
  rt.ledger.append(book, { event: 'anchor', id: 'anc-21-p1', from: 1, time: tOld + 5 })
  rt.ledger.append(book, { seq: 1, who: 'User', text: 'Old part 1 [REDACTED]', session: true, time: tOld + 10 })
  rt.ledger.append(book, { seq: 2, who: 'Chief', botId: admin.id, text: 'Old reply', time: tOld + 100 })
  rt.ledger.append(book, { event: 'round', from: 1, to: 2, passed: [], failed: [], time: tOld + 150 })
  // seq 3: modern turn A (earliest originTime: before barrier seq 4 -> checked in Pass 1).
  rt.ledger.append(book, {
    seq: 3,
    who: 'User',
    text: 'Modern turn A before barrier',
    rpcId: 'rpc-21-a',
    messageId: 'msg-21-a',
    eventSeq: 10,
    eventSession: part2Sid,
    originTime: tOld - 500,
    dispatch: 'pending',
    time: tNew,
  })
  // seq 4: legacy dirty barrier from unreadable part 1 (`firstBlockedColdAt = 1`).
  rt.ledger.append(book, {
    seq: 4,
    who: 'User',
    text: 'Blocked dirty part 1 barrier',
    rpcId: 'rpc-21-barrier',
    messageId: 'msg-21-barrier',
    eventSeq: 10,
    eventSession: part1Sid,
    originTime: tOld,
    dispatch: 'pending',
    time: tNew + 10,
  })
  // seq 5: suffix turn C behind barrier seq 4 that ALREADY persisted durable member receipt before crash!
  rt.ledger.append(book, {
    seq: 5,
    who: 'User',
    text: 'Suffix turn C already received by member',
    rpcId: 'rpc-21-c',
    messageId: 'msg-21-c',
    eventSeq: 20,
    eventSession: part2Sid,
    originTime: tNew + 200,
    dispatch: 'pending',
    time: tNew + 20,
  })
  await rt.ledger.written(book)

  const part2Events = [
    ...legacyRelayTurnEvents({ seqBase: 10, rpcId: 'rpc-21-a', inboxId: 'msg-21-a', text: 'Modern turn A before barrier', from: 3, anchor: 'anc-21-a', time: tOld - 500 }),
    ...legacyRelayTurnEvents({ seqBase: 20, rpcId: 'rpc-21-c', inboxId: 'msg-21-c', text: 'Suffix turn C already received by member', from: 5, anchor: 'anc-21-c', time: tNew + 200 }),
  ]
  // Member session already holds durable receipt for seq 5 (`rpc-21-c`) from before the crash!
  const memberPreCrashEvents = [
    {
      seq: 1,
      type: 'user/message',
      time: tNew + 210,
      data: {
        content: [{ type: 'text', text: 'Suffix turn C already received by member' }],
        source: {
          kind: 'bot',
          role: 'room',
          roomId: room.id,
          ledgerDispatchSeqs: [5],
          roomMessageIdentities: ['rpc:rpc-21-c', 'msg:msg-21-c'],
        },
      },
    },
  ]
  const origResolveAgent = ctx.sessionController.resolveAgent
  memberEvents.set(memberSid, [...memberPreCrashEvents])
  ctx.sessionController.resolveAgent = async (sid) => {
    const res = await origResolveAgent(sid)
    if (sid === memberSid && res.agent._events.length === 0) {
      res.agent._events.push(...memberPreCrashEvents)
    }
    return res
  }
  let barrierCleared = false
  let memberReads = 0
  rt.readSessionEvidence = async (sid) => {
    if (sid === part2Sid) return { status: 'ok', persisted: true, events: part2Events }
    if (sid === part1Sid) return { status: 'error', error: new Error('transient abort') }
    if (sid === memberSid) {
      memberReads += 1
      if (!barrierCleared) {
        // Simulate a concurrent recovery clearing barrier seq 4 DURING Pass 1's member receipt check!
        barrierCleared = true
        rt.ledger.append(book, { event: 'dispatched', targetSeq: 4, all: true, skipped: 'legacy-round-completed', time: tNew + 300 })
        await rt.ledger.written(book)
      }
      const evs = memberEvents.get(memberSid) ?? memberPreCrashEvents
      return { status: 'ok', persisted: true, events: [...evs] }
    }
    return { status: 'ok', persisted: true, events: [] }
  }

  const opened1 = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened1, 1, 'Pass 1 must dispatch ONLY checked prefix seq 3, never unchecked suffix seq 5')
  await waitFor(() => delivered.length >= 1, 3000, 'delivery of seq 3')
  await waitFor(() => ![...rt.roomProgress.values()].some(r => r.roomId === room.id), 3000, 'round 1 finish')
  await delay(60)

  // Follow-up recovery inspects seq 5 against member session, sees pre-crash receipt, and seals seq 5 without redelivery.
  const opened2 = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened2, 0, 'seq 5 already received by member must be closed without redelivery')
  await delay(40)

  assert.equal(delivered.length, 1, 'seq 5 must NEVER bypass member receipt checks and double-deliver')
  assert.ok(delivered[0].text.includes('Modern turn A before barrier'))
  assert.ok(memberReads >= 1, 'member session must be checked before dispatching suffix seq 5')
  assert.ok(rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === 5 && r.all === true), 'seq 5 must be sealed as dispatched from member receipt proof')
  await ctx.dispose()
})

test('per-attachment OCR dedup enriches missing second image and ignores user [Image 1 attached] text, and filterGroupLines strips stale-snapshot dirty rows (#3719 / #3760)', async (t) => {
  const { ctx, rt, delivered } = makeHarness(t)
  await rt.load()
  attachDurableMemberDelivery(ctx, rt, delivered)

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const roomSid = 'room-s22'
  const room = {
    id: 'r22',
    name: 'PerAttachmentOcrAndFilterRoom',
    sessionId: roomSid,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: 'm-b1-22' },
    seen: {},
    seq: 4,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const ocrRequestedNames = []
  rt.imagesForGroup = async (attachments) => {
    ocrRequestedNames.push(...attachments.map(a => a.name))
    return attachments.map(att => `[Image "${att.name}", read by vision-mock:]\nOCR for ${att.name}\n[End of image "${att.name}"]`)
  }

  const book = `group-${room.id}`
  const imgA = { attachmentId: 'att-22-a', mimeType: 'image/png', name: 'first.png' }
  const imgB = { attachmentId: 'att-22-b', mimeType: 'image/png', name: 'second.png' }
  const partialBase = [
    'See below:',
    '[Image 1 attached]',
    '[Image "first.png", read by vision-mock:]',
    'Already read first image',
    '[End of image "first.png"]',
  ].join('\n')
  rt.ledger.append(book, {
    seq: 1,
    who: 'User',
    text: partialBase,
    images: [imgA, imgB],
    rpcId: 'rpc-22-multi',
    messageId: 'msg-22-multi',
    dispatch: 'pending',
    time: Date.now(),
  })
  // Also test rt.filterGroupLines against stale memory-review snapshot lines carrying a skipped cold duplicate.
  const tOld = 1_732_357_200_000
  rt.ledger.append(book, { seq: 2, who: 'User', text: 'Real old msg', eventSeq: 10, eventSession: roomSid, session: true, time: tOld })
  const dirtyRow = { seq: 3, who: 'User', text: 'Dirty duplicate from stale snapshot', rpcId: 'rpc-22-dup', messageId: 'msg-22-dup', eventSeq: 10, eventSession: roomSid, originTime: tOld, dispatch: 'pending', time: tOld + 86_400_000 }
  rt.ledger.append(book, dirtyRow)
  rt.ledger.append(book, { event: 'dispatched', targetSeq: 3, all: true, skipped: 'legacy-round-completed', time: tOld + 86_400_005 })
  const realModern = { seq: 4, who: 'User', text: 'Modern surviving line', rpcId: 'rpc-22-mod', messageId: 'msg-22-mod', session: true, time: tOld + 90_000_000 }
  rt.ledger.append(book, realModern)
  await rt.ledger.written(book)

  const filtered = rt.filterGroupLines(room.id, [
    { seq: 2, who: 'User', text: 'Real old msg', eventSeq: 10, eventSession: roomSid, session: true, time: tOld },
    dirtyRow,
    { event: 'dispatched', targetSeq: 3, all: true, skipped: 'legacy-round-completed', time: tOld + 86_400_005 },
    realModern,
  ])
  assert.deepEqual(filtered.map(l => l.seq), [2, 4], 'filterGroupLines must strip skipped cold duplicates and lifecycle events from merged snapshots')

  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened, 1)
  await waitFor(() => delivered.length >= 1, 3000, 'delivery of multi-image post')
  await waitFor(() => ![...rt.roomProgress.values()].some(r => r.roomId === room.id), 3000, 'round finish')

  assert.deepEqual(ocrRequestedNames, ['second.png'], 'only missing second.png should be sent to rt.imagesForGroup')
  assert.ok(delivered[0].text.includes('Already read first image'), 'existing OCR reading for first.png must remain')
  assert.ok(delivered[0].text.includes('OCR for second.png'), 'missing second.png must be enriched with OCR reading')
  await ctx.dispose()
})

test('hasReferences pending row whose masked mention matches an already-dispatched bot is never sealed early before references load (#3760)', async (t) => {
  const { ctx, rt, delivered } = makeHarness(t)
  await rt.load()
  attachDurableMemberDelivery(ctx, rt, delivered)

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  const worker = { id: 'b2', name: 'Writer', role: 'Writer', sessionId: 'b2-own' }
  rt.state.bots = { [admin.id]: admin, [worker.id]: worker }
  rt.state.mainBotId = admin.id

  const roomSid = 'room-s23'
  const room = {
    id: 'r23',
    name: 'MaskedMentionRefRoom',
    sessionId: roomSid,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id, worker.id],
    sessions: { [admin.id]: 'm-b1-23', [worker.id]: 'm-b2-23' },
    seen: {},
    seq: 1,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const book = `group-${room.id}`
  const now = Date.now()
  // Text contains `@Writer`, which is actually a reference label (`@Writer`) — once references are
  // loaded, `mentionsIn` masks `@Writer` so the true invite target is Admin (`b1`), NOT `Writer` (`b2`).
  rt.ledger.append(book, {
    seq: 1,
    who: 'User',
    text: 'Check @Writer please',
    hasReferences: true,
    rpcId: 'rpc-23-ref',
    messageId: 'msg-23-ref',
    eventSeq: 1,
    eventSession: roomSid,
    dispatch: 'pending',
    time: now,
  })
  // Even if `b2` (Writer) already has a dispatched record, `initial` scan without `resolveReferences`
  // MUST NOT seal seq 1 as `dispatched: { all: true }` before loading references for Admin (`b1`).
  rt.ledger.append(book, { event: 'dispatched', targetSeq: 1, botId: worker.id, time: now + 5 })
  await rt.ledger.written(book)

  const roomEvents = [
    {
      seq: 1,
      type: 'user/message',
      time: now,
      data: { id: 'msg-23-ref', content: [{ type: 'text', text: 'Check @Writer please' }], source: { kind: 'user', rpcId: 'rpc-23-ref' } },
    },
    {
      seq: 2,
      type: 'user/message',
      time: now + 1,
      data: {
        id: 'ref-23-1',
        content: [{ type: 'text', text: 'Quoted reference body from @Writer' }],
        source: { kind: 'session-reference', references: [{ label: 'Writer' }] },
      },
    },
  ]
  rt.readSessionEvidence = async (sid) => {
    if (sid === roomSid) return { status: 'ok', persisted: true, events: roomEvents }
    return { status: 'ok', persisted: true, events: [] }
  }

  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened, 1, 'initial scan without resolveReferences must not prematurely seal row as dispatched: all')
  await waitFor(() => delivered.length >= 1, 3000, 'delivery to real target Admin b1')
  await waitFor(() => ![...rt.roomProgress.values()].some(r => r.roomId === room.id), 3000, 'round finish')

  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].toId, admin.id, 'real target Admin must receive message after references mask @Writer')
  await ctx.dispose()
})

test('mid-await speaker expansion on the same seq checks the newly added bot receipt before dispatching (#3760)', async (t) => {
  const { ctx, rt, delivered } = makeHarness(t)
  await rt.load()
  const memberEvents = attachDurableMemberDelivery(ctx, rt, delivered)

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  const worker = { id: 'b2', name: 'Writer', role: 'Writer', sessionId: 'b2-own' }
  rt.state.bots = { [admin.id]: admin, [worker.id]: worker }
  rt.state.mainBotId = admin.id

  const roomSid = 'room-s24'
  const b1Sid = 'm-b1-24'
  const b2Sid = 'm-b2-24'
  const room = {
    id: 'r24',
    name: 'MidAwaitSpeakerChangeRoom',
    sessionId: roomSid,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id, worker.id],
    sessions: { [admin.id]: b1Sid, [worker.id]: b2Sid },
    seen: {},
    seq: 1,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const book = `group-${room.id}`
  const now = Date.now()
  rt.ledger.append(book, {
    seq: 1,
    who: 'User',
    text: 'Please review the design',
    rpcId: 'rpc-24-mode',
    messageId: 'msg-24-mode',
    dispatch: 'pending',
    time: now,
  })
  await rt.ledger.written(book)

  // Worker (`b2`) ALREADY persisted a durable receipt for seq 1 before crash!
  memberEvents.set(b2Sid, [
    {
      seq: 1,
      type: 'user/message',
      time: now + 10,
      data: {
        content: [{ type: 'text', text: 'Please review the design' }],
        source: {
          kind: 'bot',
          role: 'room',
          roomId: room.id,
          ledgerDispatchSeqs: [1],
          roomMessageIdentities: ['rpc:rpc-24-mode', 'msg:msg-24-mode'],
        },
      },
    },
  ])

  let flippedMode = false
  rt.readSessionEvidence = async (sid) => {
    if (sid === b1Sid && !flippedMode) {
      // Mid-await during member receipt check of b1: room mode changes from 'admin' -> 'everyone',
      // expanding seq 1's target speakers from [b1] to [b1, b2]!
      flippedMode = true
      room.mode = 'everyone'
    }
    return { status: 'ok', persisted: true, events: [...(memberEvents.get(sid) ?? [])] }
  }

  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened, 1, 'bounded re-entry must re-check b2 receipt and dispatch only to unchecked b1')
  await waitFor(() => delivered.length >= 1, 3000, 'delivery to b1 only')
  await waitFor(() => ![...rt.roomProgress.values()].some(r => r.roomId === room.id), 3000, 'round finish')
  await delay(40)

  assert.deepEqual(delivered.map(d => d.toId), [admin.id], 'newly added speaker b2 with persisted receipt must NOT double-deliver')
  assert.ok(rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === 1 && r.botId === worker.id), 'b2 receipt must be recorded as dispatched')
  await ctx.dispose()
})

test('restoring a previously deleted part session clears permanent hold on next recovery, and duplicate-named images each get OCR (#3719 / #3760)', async (t) => {
  // Subcase A: deleted part session held on Pass 1, then restored on Pass 2 -> prunes cleanly.
  {
    const { ctx, rt, delivered } = makeHarness(t)
    await rt.load()
    attachDurableMemberDelivery(ctx, rt, delivered)

    const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
    rt.state.bots = { [admin.id]: admin }
    rt.state.mainBotId = admin.id

    const part1Sid = 'room-s25-p1'
    const part2Sid = 'room-s25-p2'
    const room = {
      id: 'r25a',
      name: 'RestoredDeletedPartRoom',
      sessionId: part2Sid,
      parts: [{ sessionId: part1Sid, endedAt: 1_733_000_000_000 }],
      admin: admin.id,
      mode: 'admin',
      members: [admin.id],
      sessions: { [admin.id]: 'm-b1-25a' },
      seen: { [admin.id]: 2 },
      seq: 3,
      log: [],
    }
    rt.state.rooms = { [room.id]: room }
    rt.indexSessions?.()

    const prevGet = ctx.get
    ctx.get = name => (name === 'sessionPersistence' ? ctx.sessionPersistence : prevGet?.(name))

    const book = `group-${room.id}`
    const tOld = 1_732_357_200_000
    rt.ledger.append(book, { event: 'anchor', id: 'anc-25-p1', from: 1, time: tOld + 5 })
    rt.ledger.append(book, { seq: 1, who: 'User', text: 'Redacted [REDACTED]', session: true, time: tOld + 10 })
    rt.ledger.append(book, { seq: 2, who: 'Chief', botId: admin.id, text: 'Reply', time: tOld + 100 })
    rt.ledger.append(book, { event: 'round', from: 1, to: 2, passed: [], failed: [], time: tOld + 150 })
    rt.ledger.append(book, {
      seq: 3,
      who: 'User',
      text: 'Redacted raw',
      rpcId: 'rpc-25-p1',
      messageId: 'msg-25-p1',
      eventSeq: 10,
      eventSession: part1Sid,
      originTime: tOld,
      dispatch: 'pending',
      time: tOld + 86_400_000,
    })
    await rt.ledger.written(book)

    const part1Events = legacyRelayTurnEvents({ seqBase: 10, rpcId: 'rpc-25-p1', inboxId: 'msg-25-p1', text: 'Redacted raw', from: 1, anchor: 'anc-25-p1', time: tOld })
    let restored = false
    rt.readSessionEvidence = async (sid) => {
      if (sid === part1Sid) {
        return restored
          ? { status: 'ok', persisted: true, events: part1Events }
          : { status: 'not_found', persisted: true, events: [] }
      }
      return { status: 'ok', persisted: true, events: [] }
    }

    assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id), 0)
    assert.equal(rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === 3), false, 'Pass 1 holds seq 3 untouched while deleted')

    // Restore part 1 on disk -> Pass 2 re-probes part 1 and prunes seq 3 cleanly.
    restored = true
    assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id), 0)
    assert.ok(rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === 3 && r.skipped === 'legacy-round-completed'), 'Pass 2 must pick up restored evidence and prune seq 3')
    assert.equal(delivered.length, 0)
    await ctx.dispose()
  }

  // Subcase B: two distinct attachments with identical filename `image.png` must not skip the second image's OCR.
  {
    const { ctx, rt, delivered } = makeHarness(t)
    await rt.load()
    attachDurableMemberDelivery(ctx, rt, delivered)

    const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
    rt.state.bots = { [admin.id]: admin }
    rt.state.mainBotId = admin.id

    const roomSid = 'room-s25b'
    const room = {
      id: 'r25b',
      name: 'DuplicateImageNameOcrRoom',
      sessionId: roomSid,
      admin: admin.id,
      mode: 'admin',
      members: [admin.id],
      sessions: { [admin.id]: 'm-b1-25b' },
      seen: {},
      seq: 1,
      log: [],
    }
    rt.state.rooms = { [room.id]: room }
    rt.indexSessions?.()

    const requestedIds = []
    rt.imagesForGroup = async (attachments) => {
      requestedIds.push(...attachments.map(a => a.attachmentId))
      return attachments.map(att => `[Image "${att.name}", read by vision-mock:]\nOCR body for ${att.attachmentId}\n[End of image "${att.name}"]`)
    }

    const book = `group-${room.id}`
    const img1 = { attachmentId: 'att-same-1', mimeType: 'image/png', name: 'image.png' }
    const img2 = { attachmentId: 'att-same-2', mimeType: 'image/png', name: 'image.png' }
    // Reverse order: ONLY the SECOND same-named image's OCR was previously persisted.
    // Must still enrich the FIRST image without duplicating the second image's reading.
    rt.ledger.append(book, {
      seq: 1,
      who: 'User',
      text: '[Image "image.png", read by vision-mock:]\nOCR body for att-same-2\n[End of image "image.png"]',
      images: [img1, img2],
      rpcId: 'rpc-25-same-img',
      messageId: 'msg-25-same-img',
      dispatch: 'pending',
      time: Date.now(),
    })
    await rt.ledger.written(book)

    const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(opened, 1)
    await waitFor(() => delivered.length >= 1, 3000, 'delivery of duplicate-named images post')
    await waitFor(() => ![...rt.roomProgress.values()].some(r => r.roomId === room.id), 3000, 'round finish')

    assert.ok(requestedIds.includes('att-same-1'), 'missing first same-named image must be sent to rt.imagesForGroup')
    assert.ok(delivered[0].text.includes('OCR body for att-same-1'), 'missing first image OCR must be delivered')
    assert.equal(
      delivered[0].text.split('OCR body for att-same-2').length - 1,
      1,
      'already-present second image OCR must appear exactly once without duplication',
    )
    await ctx.dispose()
  }

  // Subcase C: OCR/filename containing `@Writer` must NEVER redirect a recovered post away from Admin.
  {
    const { ctx, rt, delivered } = makeHarness(t)
    await rt.load()
    attachDurableMemberDelivery(ctx, rt, delivered)

    const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
    const worker = { id: 'b2', name: 'Writer', role: 'Writer', sessionId: 'b2-own' }
    rt.state.bots = { [admin.id]: admin, [worker.id]: worker }
    rt.state.mainBotId = admin.id

    const roomSid = 'room-s25c'
    const room = {
      id: 'r25c',
      name: 'OcrMentionIsolationRoom',
      sessionId: roomSid,
      admin: admin.id,
      mode: 'admin',
      members: [admin.id, worker.id],
      sessions: { [admin.id]: 'm-b1-25c', [worker.id]: 'm-b2-25c' },
      seen: {},
      seq: 1,
      log: [],
    }
    rt.state.rooms = { [room.id]: room }
    rt.indexSessions?.()

    rt.imagesForGroup = async attachments => attachments.map(
      att => `[Image "${att.name}", read by vision-mock:]\nScreenshot mentions @Writer inside image\n[End of image "${att.name}"]`,
    )

    const book = `group-${room.id}`
    const img = { attachmentId: 'att-ocr-mention-1', mimeType: 'image/png', name: 'screenshot.png' }
    rt.ledger.append(book, {
      seq: 1,
      who: 'User',
      text: 'Please summarize this screenshot',
      images: [img],
      rpcId: 'rpc-25c-ocr',
      messageId: 'msg-25c-ocr',
      dispatch: 'pending',
      time: Date.now(),
    })
    await rt.ledger.written(book)

    const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(opened, 1)
    await waitFor(() => delivered.length >= 1, 3000, 'delivery to Admin despite @Writer in OCR')
    await waitFor(() => ![...rt.roomProgress.values()].some(r => r.roomId === room.id), 3000, 'round finish')

    assert.deepEqual(delivered.map(d => d.toId), [admin.id], 'OCR @Writer must not redirect recovered post away from Admin')
    assert.ok(delivered[0].text.includes('Screenshot mentions @Writer inside image'), 'Admin still receives full OCR text')
    await ctx.dispose()
  }
})

async function ledgerHistoryRoom(t) {
  const { ctx, rt, delivered } = makeHarness(t)
  await rt.load()
  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { b1: admin }
  rt.state.mainBotId = admin.id
  const room = {
    id: 'r1', name: 'History', sessionId: 'r1', admin: admin.id, mode: 'admin',
    members: [admin.id], sessions: { b1: 'm-b1' }, seen: { b1: 40 }, seq: 42, log: [],
  }
  rt.state.rooms = { [room.id]: room }

  const book = `group-${room.id}`
  const time = 1_732_357_200_000
  // Mix pre-0.4.10 history with modern rows: v0.3.x user rows have neither rpcId/messageId
  // nor eventSeq/eventSession, and v0.4.0–0.4.9 rows carry eventSeq + eventSession but still
  // lack rpcId/messageId. Both are common in upgraded group books.
  for (let seq = 1; seq <= 40; seq++) {
    let row
    if (seq % 4 === 1) row = { who: 'User', text: 'history-v0.3' }
    else if (seq % 4 === 3) row = { who: 'User', text: 'history-v0.4', eventSeq: 100 + seq, eventSession: room.sessionId }
    else row = { who: admin.name, botId: admin.id, text: 'history' }
    rt.ledger.append(book, { seq, ...row, time: time + seq })
  }
  rt.ledger.append(book, { seq: 41, who: 'User', rpcId: 'saved', text: 'saved', time: time + 41 })
  rt.ledger.append(book, { seq: 42, who: 'User', messageId: 'msg-writing', text: 'writing', time: time + 42 })
  await rt.ledger.written(book)

  const events = ['saved', 'writing', 'missing'].flatMap((rpcId, i) => [
    {
      seq: i * 2 + 1, type: 'user/message', time: time + 100 + i,
      data: { id: `msg-${rpcId}`, source: { kind: 'user', rpcId }, content: [{ type: 'text', text: rpcId }] },
    },
    { seq: i * 2 + 2, type: 'turn/end', data: { reason: { kind: 'interrupted' } } },
  ])
  const checks = { history: 0, total: 0, writing: true, snapshotChecks: 0, snapshotHistory: 0, leaseChecks: 0 }
  const isPersisted = rt.ledger.isPersisted.bind(rt.ledger)
  rt.ledger.isPersisted = (key, record) => {
    if (key === book) {
      checks.total++
      if (record?.seq <= 40) checks.history++
      if (record?.seq === 42 && checks.writing) return false
    }
    return isPersisted(key, record)
  }
  // The groups code uses the per-scan persistence snapshot; keep the unfinished seq 42 write
  // simulated there as well, and count real isPersisted probes separately from O(1) checks.
  if (typeof rt.ledger.persistedSnapshot === 'function') {
    const persistedSnapshot = rt.ledger.persistedSnapshot.bind(rt.ledger)
    rt.ledger.persistedSnapshot = key => {
      const check = persistedSnapshot(key)
      if (key !== book) return check
      return record => {
        checks.snapshotChecks++
        if (record?.seq <= 40) checks.snapshotHistory++
        if (record?.seq === 42 && checks.writing) return false
        return check(record)
      }
    }
  }
  // Every ledger open(book) resolves the real write-lease / lock state through
  // `teamWriteLease`; counting it proves per-scan opens stay O(1) on the writable host.
  if (typeof rt.teamWriteLease === 'function') {
    const lease = rt.teamWriteLease.bind(rt)
    rt.teamWriteLease = (...args) => {
      checks.leaseChecks++
      return lease(...args)
    }
  }
  return { ctx, rt, delivered, room, book, events, checks }
}

test('cold recovery skips persistence checks for unrelated room history (#4051)', async (t) => {
  const { rt, room, book, events, checks } = await ledgerHistoryRoom(t)
  rt.readSessionEvidence = async sid => ({ status: 'ok', persisted: true, events: sid === room.sessionId ? events : [] })

  rt.ledger.append(book, { seq: ++room.seq, who: 'User', text: 'later', rpcId: 'later', dispatch: 'pending', time: events.at(-2).time + 1 })
  await rt.ledger.written(book)
  checks.leaseChecks = 0
  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened, 0, 'the later post must wait behind the unfinished write')
  const records = rt.ledger.records(book)
  const superseded = records.filter(r => r.event === 'supersede').map(r => r.targetSeq)
  assert.ok(superseded.includes(41))
  assert.ok(!superseded.includes(42))
  assert.deepEqual(records.filter(r => r.dispatch === 'pending').map(r => r.rpcId), ['later', 'missing'])
  t.diagnostic(`cold recovery: isPersisted history=${checks.history} total=${checks.total}; snapshotChecks=${checks.snapshotChecks} history=${checks.snapshotHistory}; leaseChecks=${checks.leaseChecks}`)
  assert.equal(checks.history, 0)
  assert.ok(checks.leaseChecks > 0, 'cold recovery still validates the real write lease/lock')
  assert.ok(checks.leaseChecks <= 120, `cold recovery ledger opens/lease checks must stay bounded (not per legacy row), got ${checks.leaseChecks}`)
})

test('live group relay skips persistence checks for unrelated room history (#4051)', async (t) => {
  const { ctx, rt, delivered, room, events, checks } = await ledgerHistoryRoom(t)
  const prevGet = ctx.get
  ctx.get = name => name === 'agents' ? ctx.agents : prevGet(name)
  const { agent } = await ctx.sessionController.resolveAgent(room.sessionId)
  agent._events.push(...events.slice(0, 4))
  attachDurableMemberDelivery(ctx, rt, delivered)
  const relay = rt.teamTools.find(tool => tool.name === 'group_relay')
  rt.roomInbox.set(room.id, [{ text: 'later', rpcId: 'later' }])
  checks.leaseChecks = 0
  await relay.execute({ roundId: 'first' }, { agent })
  assert.equal(rt.roomActive(room.id), false, 'the unfinished write blocks relay')
  checks.writing = false
  await relay.execute({ roundId: 'second' }, { agent })
  assert.equal(rt.roomActive(room.id), true, 'the saved turns no longer block relay')
  await Promise.all(rt.roomRounds(room.id))
  assert.equal(delivered.length, 1)
  t.diagnostic(`group_relay: isPersisted history=${checks.history} total=${checks.total}; snapshotChecks=${checks.snapshotChecks} history=${checks.snapshotHistory}; leaseChecks=${checks.leaseChecks}`)
  assert.equal(checks.history, 0)
  assert.ok(checks.leaseChecks > 0, 'group_relay still validates the real write lease/lock')
  assert.ok(checks.leaseChecks <= 120, `group_relay ledger opens/lease checks must stay bounded (not per legacy row), got ${checks.leaseChecks}`)
})

test('writable rowsView reuses ledger snapshots for legacy history and stays O(1) (#4051)', async (t) => {
  const { rt, room, book, checks } = await ledgerHistoryRoom(t)
  assert.equal(rt.readOnly(), undefined, 'the real writable host path is covered')
  const records = rt.ledger.records(book)
  assert.ok(records.some(r => r.seq <= 40 && r.who === 'User' && r.rpcId === undefined && r.messageId === undefined && r.eventSeq === undefined), 'v0.3.x legacy user rows are present')
  assert.ok(records.some(r => r.seq <= 40 && r.who === 'User' && r.rpcId === undefined && Number.isInteger(r.eventSeq) && r.eventSeq >= 100 && r.eventSession === room.sessionId), 'v0.4.x legacy user rows are present')
  // Warm ensureRoomLog once, then measure one synchronous rowsView scan over the mixed book.
  assert.ok(rt.groupRowsView(room.id, 1, 42).rows.length > 0)
  checks.history = 0
  checks.total = 0
  checks.snapshotChecks = 0
  checks.snapshotHistory = 0
  checks.leaseChecks = 0
  const view = rt.groupRowsView(room.id, 1, 42)
  assert.ok(view.rows.length > 0)
  t.diagnostic(`rowsView: isPersisted total=${checks.total} history=${checks.history}; snapshotChecks=${checks.snapshotChecks} history=${checks.snapshotHistory}; leaseChecks=${checks.leaseChecks}`)
  assert.equal(checks.history, 0, 'legacy history rows must not trigger per-record isPersisted probes')
  assert.ok(checks.total <= 2, `rowsView must not linearly probe isPersisted (got ${checks.total})`)
  assert.ok(checks.leaseChecks > 0, 'rowsView still validates the real write lease/lock')
  assert.ok(checks.leaseChecks <= 12, `rowsView ledger opens/lease checks must stay O(1), got ${checks.leaseChecks}`)
  assert.ok(checks.snapshotChecks >= 1, 'persistence snapshot is used for the scan')
})
