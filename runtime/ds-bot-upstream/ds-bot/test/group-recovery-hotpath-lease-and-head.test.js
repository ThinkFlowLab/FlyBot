import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const SCAN_METHODS = new Set([
  'some', 'every', 'filter', 'forEach', 'map', 'find', 'findIndex', 'findLast', 'findLastIndex',
  'reduce', 'reduceRight', 'flatMap', 'indexOf', 'includes', 'join',
])

async function startHost(t, services = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-hotpath-'))
  const ctx = fakeContext({ services })
  const rt = createRuntime(ctx, { home })
  await rt.load()
  t.after(async () => {
    await ctx.dispose?.()
    rt.coordDb?.close?.()
    rmSync(home, { recursive: true, force: true })
  })
  return { ctx, rt, home }
}

function installRoom(rt, id, { sessionId }) {
  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  const writer = { id: 'b2', name: 'Writer', role: 'Writer', sessionId: 'b2-own' }
  rt.state.bots = { [admin.id]: admin, [writer.id]: writer }
  rt.state.mainBotId = admin.id
  rt.state.mainBotIds = [admin.id]
  const room = {
    id,
    name: `Hotpath ${id}`,
    sessionId,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id, writer.id],
    sessions: { [admin.id]: 'm-b1', [writer.id]: 'm-b2' },
    seen: {},
    seq: 0,
    log: [],
  }
  rt.state.rooms = { [id]: room }
  rt.roomOwners?.set?.(sessionId, id)
  rt.indexSessions?.()
  return { room, admin, writer }
}

function instrumentLedgerScans(rt, book) {
  const realRecords = rt.ledger.records
  const wrappers = new WeakMap()
  let scans = 0
  rt.ledger.records = function records(requested) {
    const arr = realRecords.call(this, requested)
    if (requested !== book) return arr
    let wrapped = wrappers.get(arr)
    if (wrapped === undefined) {
      wrapped = new Proxy(arr, {
        get(target, property, receiver) {
          if (property === Symbol.iterator) {
            return function* iterate() {
              scans += 1
              yield* target
            }
          }
          if (typeof property === 'string' && SCAN_METHODS.has(property)) {
            return (...args) => {
              scans += 1
              return Array.prototype[property].apply(target, args)
            }
          }
          return Reflect.get(target, property, receiver)
        },
      })
      wrappers.set(arr, wrapped)
    }
    return wrapped
  }
  return {
    scans: () => scans,
    reset: () => { scans = 0 },
    restore: () => { rt.ledger.records = realRecords },
  }
}

function instrumentLeaseChecks(rt) {
  let count = 0
  const orig = rt.teamWriteLease.bind(rt)
  rt.teamWriteLease = (...args) => {
    count += 1
    return orig(...args)
  }
  return {
    count: () => count,
    reset: () => { count = 0 },
    restore: () => { rt.teamWriteLease = orig },
  }
}

function attachDurableMemberDelivery(ctx, rt, delivered) {
  const memberEvents = new Map()
  ctx.sessionPersistence = {
    open: async sid => ({
      read: async () => ({ events: [...(memberEvents.get(sid) ?? [])] }),
      close: async () => {},
    }),
  }
  rt.readSessionEvidence = async sid => ({ status: 'ok', persisted: true, events: [...(memberEvents.get(sid) ?? [])] })
  const realDeliver = rt.deliver
  rt.deliver = async (args) => {
    delivered.push(args)
    const list = memberEvents.get(args.sessionId) ?? []
    list.push({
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
    })
    memberEvents.set(args.sessionId, list)
    setImmediate(() => rt.roomWaiters.get(args.exchangeId)?.resolve('done'))
    return { ok: true }
  }
  return () => { rt.deliver = realDeliver }
}

test('agent/created idle wakeup keeps write-lease checks O(1) and avoids double recovery on long history', async (t) => {
  const { ctx, rt } = await startHost(t)
  const { room, admin } = installRoom(rt, 'r-wakeup', { sessionId: 'room-s-wakeup' })
  const book = `group-${room.id}`
  const base = 1_733_500_000_000
  const turns = 200
  const events = []
  let seq = 0
  let evSeq = 0
  for (let i = 0; i < turns; i += 1) {
    const at = base + i * 1000
    const rpcId = `rpc-w-${i}`
    const inboxId = `msg-w-${i}`
    const anchor = `anc-w-${i}`
    const callId = `call-w-${i}`
    const from = seq + 1
    rt.ledger.append(book, { event: 'anchor', id: anchor, from, time: at })
    seq += 1
    rt.ledger.append(book, {
      seq, who: 'User', text: `Turn ${i}`, session: true, rpcId, messageId: inboxId, time: at + 1,
    })
    seq += 1
    rt.ledger.append(book, {
      seq, who: 'Chief', botId: admin.id, text: `Reply ${i}`, time: at + 2,
    })
    rt.ledger.append(book, {
      event: 'round',
      from,
      to: seq,
      anchor,
      userIdentities: [`inbox:${inboxId}`, `rpc:${rpcId}`],
      passed: [],
      failed: [],
      time: at + 3,
    })
    events.push({
      seq: ++evSeq,
      type: 'user/message',
      time: at,
      data: { id: inboxId, content: [{ type: 'text', text: `Turn ${i}` }], source: { kind: 'user', rpcId } },
    })
    events.push({
      seq: ++evSeq,
      type: 'tool/call',
      time: at + 1,
      data: { callId, name: 'group_relay', arguments: '{}' },
    })
    events.push({
      seq: ++evSeq,
      type: 'tool/result',
      time: at + 2,
      data: {
        callId,
        message: { toolCallId: callId, content: [{ type: 'text', text: JSON.stringify({ from, anchor, ok: true }) }] },
      },
    })
    events.push({ seq: ++evSeq, type: 'turn/end', time: at + 3, data: { reason: { kind: 'completed' } } })
  }
  room.seq = seq
  await rt.ledger.written(book)

  let snapshotCalls = 0
  const session = {
    id: room.sessionId,
    snapshotEvents() {
      snapshotCalls += 1
      return [...events]
    },
  }
  const agent = {
    id: room.sessionId,
    status: 'idle',
    session,
    inbox: { nextStep: [], nextTurn: [] },
    ctx: { effect: () => {} },
  }
  const agentsMap = new Map([[room.sessionId, agent]])
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))
  ctx.sessions = {
    ...ctx.sessions,
    get: sid => (sid === room.sessionId ? session : undefined),
    flush: async () => true,
  }

  const lease = instrumentLeaseChecks(rt)
  const scans = instrumentLedgerScans(rt, book)

  await ctx.emit('agent/created', { agent })
  // Wait for the async agent/created listener to finish recovery.
  await new Promise(resolve => setTimeout(resolve, 40))

  // Before the fix, 200 turns caused >800 synchronous lock-file lease reads (2x per turn x 2 passes).
  assert.ok(
    lease.count() > 0 && lease.count() <= 35,
    `agent/created lease checks must stay O(1) across ${turns} turns, got ${lease.count()}`,
  )
  assert.ok(
    snapshotCalls <= 2,
    `agent/created must not snapshot room events repeatedly, got ${snapshotCalls}`,
  )
  assert.ok(
    scans.scans() <= 10,
    `agent/created must not run two full ledger reconstruction passes, got ${scans.scans()} scans`,
  )

  // Immediate follow-up recovery must reuse the clean scan cached by agent/created.
  scans.reset()
  lease.reset()
  snapshotCalls = 0
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, agent), 0)
  assert.ok(scans.scans() <= 1, `follow-up recovery must hit clean cache, got ${scans.scans()} scans`)
  assert.ok(lease.count() <= 15, `follow-up recovery lease checks must stay O(1), got ${lease.count()}`)
})

test('hasBlockingPendingLedgerHead stays O(U + R) over historical plain turns and respects live persistence changes', async (t) => {
  const { ctx, rt } = await startHost(t)
  const { room, admin } = installRoom(rt, 'r-head', { sessionId: 'room-s-head' })
  const book = `group-${room.id}`
  const base = 1_733_600_000_000
  const historyTurns = 120
  const events = []
  let seq = 0
  let evSeq = 0
  for (let i = 0; i < historyTurns; i += 1) {
    const at = base + i * 1000
    const rpcId = `rpc-p-${i}`
    const inboxId = `msg-p-${i}`
    seq += 1
    // Persisted non-session user row (e.g. reconstructed/drained) paired with a plain interrupted turn.
    rt.ledger.append(book, {
      seq, who: 'User', text: `Plain ${i}`, rpcId, messageId: inboxId, time: at + 1,
    })
    seq += 1
    rt.ledger.append(book, {
      seq, who: 'Chief', botId: admin.id, text: `Reply ${i}`, time: at + 2,
    })
    events.push({
      seq: ++evSeq,
      type: 'user/message',
      time: at,
      data: { id: inboxId, content: [{ type: 'text', text: `Plain ${i}` }], source: { kind: 'user', rpcId } },
    })
    events.push({ seq: ++evSeq, type: 'turn/end', time: at + 3, data: { reason: { kind: 'interrupted' } } })
  }
  // One trailing turn whose ledger row starts unpersisted (simulating an in-flight disk write).
  const pendingSeq = seq + 1
  const pendingAt = base + historyTurns * 1000
  rt.ledger.append(book, {
    seq: pendingSeq, who: 'User', text: 'In flight', rpcId: 'rpc-inflight', messageId: 'msg-inflight', time: pendingAt + 1,
  })
  events.push({
    seq: ++evSeq,
    type: 'user/message',
    time: pendingAt,
    data: { id: 'msg-inflight', content: [{ type: 'text', text: 'In flight' }], source: { kind: 'user', rpcId: 'rpc-inflight' } },
  })
  events.push({ seq: ++evSeq, type: 'turn/end', time: pendingAt + 2, data: { reason: { kind: 'interrupted' } } })
  room.seq = pendingSeq
  await rt.ledger.written(book)

  let writing = true
  const realSnapshot = rt.ledger.persistedSnapshot.bind(rt.ledger)
  rt.ledger.persistedSnapshot = (key) => {
    const check = realSnapshot(key)
    if (key !== book) return check
    return record => (record?.seq === pendingSeq && writing ? false : check(record))
  }

  const session = { id: room.sessionId, snapshotEvents: () => [...events] }
  const agent = { id: room.sessionId, status: 'idle', session, inbox: { nextStep: [], nextTurn: [] } }
  const agentsMap = new Map([[room.sessionId, agent]])
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))
  ctx.sessions = {
    ...ctx.sessions,
    get: sid => (sid === room.sessionId ? session : undefined),
    flush: async () => true,
  }

  const delivered = []
  attachDurableMemberDelivery(ctx, rt, delivered)
  const relay = rt.teamTools.find(tool => tool.name === 'group_relay')
  const scans = instrumentLedgerScans(rt, book)
  const lease = instrumentLeaseChecks(rt)

  // First call: unpersisted trailing turn must block relay, without O(U * R) records.some scans.
  rt.roomInbox.set(room.id, [{ text: 'Next message', rpcId: 'rpc-next' }])
  await relay.execute({ roundId: 'head-blocked' }, { agent })
  assert.equal(rt.roomActive(room.id), false, 'unpersisted earlier turn must block group_relay')
  assert.ok(
    scans.scans() <= 12,
    `hasBlockingPendingLedgerHead must scan ledger O(1) times for ${historyTurns} plain turns, got ${scans.scans()}`,
  )
  assert.ok(
    lease.count() > 0 && lease.count() <= 35,
    `group_relay lease checks must stay O(1), got ${lease.count()}`,
  )

  // Once the write finishes persisting, relay must immediately unblock without stale cache hits.
  writing = false
  scans.reset()
  lease.reset()
  await relay.execute({ roundId: 'head-unblocked' }, { agent })
  assert.equal(rt.roomActive(room.id), true, 'once persisted, earlier turn must no longer block group_relay')
  assert.ok(
    scans.scans() <= 20,
    `unblocked group_relay must stay O(1) in ledger scans, got ${scans.scans()}`,
  )
  await Promise.all(rt.roomRounds(room.id))
  assert.ok(delivered.length >= 1)
})

test('incremental turn scan tracks appended events, resets on replacement, and preserves lazy references on reconstruction', async (t) => {
  const { ctx, rt } = await startHost(t)
  const { room, admin } = installRoom(rt, 'r-inc', { sessionId: 'room-s-inc' })
  const book = `group-${room.id}`
  const base = 1_733_700_000_000
  const events = []
  let seq = 0
  let evSeq = 0
  for (let i = 0; i < 40; i += 1) {
    const at = base + i * 1000
    const rpcId = `rpc-inc-${i}`
    const inboxId = `msg-inc-${i}`
    seq += 1
    rt.ledger.append(book, { seq, who: 'User', text: `Hist ${i}`, rpcId, messageId: inboxId, time: at })
    seq += 1
    rt.ledger.append(book, { seq, who: 'Chief', botId: admin.id, text: `Ans ${i}`, time: at + 1 })
    events.push({
      seq: ++evSeq,
      type: 'user/message',
      time: at,
      data: { id: inboxId, content: [{ type: 'text', text: `Hist ${i}` }], source: { kind: 'user', rpcId } },
    })
    events.push({ seq: ++evSeq, type: 'turn/end', time: at + 2, data: { reason: { kind: 'completed' } } })
  }
  room.seq = seq
  await rt.ledger.written(book)

  const session = { id: room.sessionId, snapshotEvents: () => [...events] }
  const agent = { id: room.sessionId, status: 'idle', session, inbox: { nextStep: [], nextTurn: [] } }
  rt.readSessionEvidence = async () => ({ status: 'ok', persisted: true, events: [...events] })
  rt.deliver = async () => ({ ok: true })

  // Warm the incremental turn scan cache on the clean history.
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, agent), 0)

  // Append an orphaned native turn carrying a reference snapshot.
  const orphanTime = Date.now()
  events.push({
    seq: ++evSeq,
    type: 'user/message',
    time: orphanTime,
    data: { id: 'msg-orphan-ref', content: [{ type: 'text', text: 'Check quoted note' }], source: { kind: 'user', rpcId: 'rpc-orphan-ref' } },
  })
  events.push({
    seq: ++evSeq,
    type: 'user/message',
    time: orphanTime + 1,
    data: {
      content: [{ type: 'text', text: 'Referenced body text' }],
      source: { kind: 'session-reference', references: [{ label: 'Note #1' }] },
    },
  })
  events.push({ seq: ++evSeq, type: 'turn/end', time: orphanTime + 2, data: { reason: { kind: 'interrupted' } } })

  await rt.recoverPendingRoomLedgerDispatches(room.id, agent)
  const reconstructed = rt.ledger.records(book).find(rec => rec.rpcId === 'rpc-orphan-ref')
  assert.ok(reconstructed, 'appended orphan turn must be detected by incremental scan')
  assert.equal(reconstructed.hasReferences, true, 'lazy collectRoomSessionReferences must still populate references')

  // Concurrent event append while an earlier reconstruction is awaiting persistence must not
  // mutate or corrupt the snapshot already being iterated, and the subsequent recovery sees it.
  const midTime = Date.now()
  let injectedMidAwait = false
  events.push({
    seq: ++evSeq,
    type: 'user/message',
    time: midTime,
    data: { id: 'msg-mid-1', content: [{ type: 'text', text: 'Mid await 1' }], source: { kind: 'user', rpcId: 'rpc-mid-1' } },
  })
  events.push({ seq: ++evSeq, type: 'turn/end', time: midTime + 1, data: { reason: { kind: 'interrupted' } } })
  const agentsMap = new Map([[room.sessionId, agent]])
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))
  ctx.sessions = { ...ctx.sessions, get: sid => (sid === room.sessionId ? session : undefined), flush: async () => true }
  const relay = rt.teamTools.find(tool => tool.name === 'group_relay')
  rt.readSessionEvidence = async () => {
    if (!injectedMidAwait) {
      injectedMidAwait = true
      events.push({
        seq: ++evSeq,
        type: 'user/message',
        time: midTime + 10,
        data: { id: 'msg-mid-2', content: [{ type: 'text', text: 'Mid await 2' }], source: { kind: 'user', rpcId: 'rpc-mid-2' } },
      })
      events.push({ seq: ++evSeq, type: 'turn/end', time: midTime + 11, data: { reason: { kind: 'interrupted' } } })
      // Trigger hasBlockingPendingLedgerHead on the same session while reconstruct is mid-await.
      rt.roomInbox.set(room.id, [{ text: 'Concurrent relay', rpcId: 'rpc-mid-relay' }])
      await relay.execute({ roundId: 'mid-await-check' }, { agent })
    }
    return { status: 'ok', persisted: true, events: [...events] }
  }
  await rt.recoverPendingRoomLedgerDispatches(room.id, agent)
  await rt.recoverPendingRoomLedgerDispatches(room.id, agent)
  assert.ok(rt.ledger.records(book).find(rec => rec.rpcId === 'rpc-mid-1'), 'first mid-await orphan must be reconstructed')
  assert.ok(rt.ledger.records(book).find(rec => rec.rpcId === 'rpc-mid-2'), 'second mid-await orphan must be reconstructed cleanly without cache corruption')

  // Replace the event array with a shorter history (simulating compaction/replacement) and verify reset.
  events.length = 0
  events.push({
    seq: 1,
    type: 'user/message',
    time: orphanTime + 1000,
    data: { id: 'msg-after-reset', content: [{ type: 'text', text: 'After reset' }], source: { kind: 'user', rpcId: 'rpc-after-reset' } },
  })
  events.push({ seq: 2, type: 'turn/end', time: orphanTime + 1001, data: { reason: { kind: 'interrupted' } } })
  await rt.recoverPendingRoomLedgerDispatches(room.id, agent)
  const afterReset = rt.ledger.records(book).find(rec => rec.rpcId === 'rpc-after-reset')
  assert.ok(afterReset, 'prefix mismatch must reset incremental scan cache and detect new turns')

  ctx.emit('agent/disposed', { agent })
  await rt.ledger.written(book)
})

test('multi-row reconcile keeps supersededSeqsOf scans incremental instead of O(K * R)', async (t) => {
  const { ctx, rt } = await startHost(t)
  const { room } = installRoom(rt, 'r-reconcile', { sessionId: 'room-s-reconcile' })
  const book = `group-${room.id}`
  const base = 1_733_800_000_000
  const rows = 40
  const events = []
  let seq = 0
  let evSeq = 0
  for (let i = 0; i < rows; i += 1) {
    const at = base + i * 1000
    const rpcId = `rpc-rec-${i}`
    const inboxId = `msg-rec-${i}`
    seq += 1
    // Non-session user row that matches a native user/message in events and will be superseded.
    rt.ledger.append(book, { seq, who: 'User', text: `Msg ${i}`, rpcId, messageId: inboxId, time: at })
    events.push({
      seq: ++evSeq,
      type: 'user/message',
      time: at,
      data: { id: inboxId, content: [{ type: 'text', text: `Msg ${i}` }], source: { kind: 'user', rpcId } },
    })
    events.push({ seq: ++evSeq, type: 'turn/end', time: at + 1, data: { reason: { kind: 'completed' } } })
  }
  room.seq = seq
  await rt.ledger.written(book)

  const session = { id: room.sessionId, snapshotEvents: () => [...events] }
  const agent = {
    id: room.sessionId,
    status: 'idle',
    session,
    inbox: { nextStep: [], nextTurn: [] },
    ctx: { effect: () => {} },
  }
  const agentsMap = new Map([[room.sessionId, agent]])
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))
  ctx.sessions = {
    ...ctx.sessions,
    get: sid => (sid === room.sessionId ? session : undefined),
    flush: async () => true,
  }
  rt.readSessionEvidence = async () => ({ status: 'ok', persisted: true, events: [...events] })

  const rawRecords = rt.ledger.records.bind(rt.ledger)
  const scans = instrumentLedgerScans(rt, book)
  await ctx.emit('agent/created', { agent })
  // Wait for all 40 async supersedeRoomLedgerLine writes in agent/created to finish
  // without polling through the instrumented proxy.
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const supersededCount = rawRecords(book).filter(r => r.event === 'supersede').length
    if (supersededCount >= rows) break
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  const supersededCount = rawRecords(book).filter(r => r.event === 'supersede').length
  assert.equal(supersededCount, rows, 'all matching non-session user rows must be superseded')
  // Before incremental supersededSeqsCache + pendingLedgerStateCache, 40 supersedes did >= 120 full scans.
  assert.ok(
    scans.scans() <= 20,
    `reconciling ${rows} rows must not rescan the ledger per supersede, got ${scans.scans()} scans`,
  )
})

test('agent/created never caches a clean scan when aborted stopped-claim restore fails to prepend', async (t) => {
  const { ctx, rt } = await startHost(t)
  const { room } = installRoom(rt, 'r-aborted-claim', { sessionId: 'room-s-aborted-claim' })
  const message = {
    id: 'msg-owed-created',
    source: { kind: 'user', rpcId: 'rpc-owed-created' },
    content: [{ type: 'text', text: 'Still owed after stop' }],
  }
  const events = [
    { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [message] } },
    { seq: 2, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    { seq: 3, type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'ds-bot/stopped' } } } },
  ]
  const session = { id: room.sessionId, snapshotEvents: () => [...events] }
  // First agent has no inbox.prepend so restoreAbortedStoppedRoomClaims returns 0 even though a claim is owed.
  const brokenAgent = {
    id: room.sessionId,
    status: 'idle',
    session,
    inbox: { nextStep: [], nextTurn: [] },
    ctx: { effect: () => {} },
  }
  const agentsMap = new Map([[room.sessionId, brokenAgent]])
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))
  ctx.sessions = { ...ctx.sessions, get: sid => (sid === room.sessionId ? session : undefined), flush: async () => true }

  await ctx.emit('agent/created', { agent: brokenAgent })
  await new Promise(resolve => setTimeout(resolve, 40))

  // A subsequent recovery with a working inbox.prepend must not hit a stale clean cache and must restore the claim.
  const prepended = []
  const workingAgent = {
    id: room.sessionId,
    status: 'idle',
    session,
    inbox: {
      nextStep: [],
      nextTurn: [],
      prepend(lane, msg) {
        prepended.push({ lane, id: msg.id })
        events.push({ seq: events.length + 1, type: 'agent/inbox/spliced', data: { target: lane, start: 0, removedCount: 0, inserted: [msg] } })
      },
    },
  }
  agentsMap.set(room.sessionId, workingAgent)
  await rt.recoverPendingRoomLedgerDispatches(room.id, workingAgent)
  assert.deepEqual(prepended, [{ lane: 'next-turn', id: 'msg-owed-created' }], 'owed stopped claim must be restored when prepend becomes available')
})

test('incremental pendingLedgerState resolves targetSeq-only cancellations appended across batches in hasBlockingPendingLedgerHead', async (t) => {
  const { ctx, rt } = await startHost(t)
  const { room } = installRoom(rt, 'r-cancel-targetseq', { sessionId: 'room-s-cancel-targetseq' })
  const book = `group-${room.id}`
  const base = 1_733_900_000_000
  const events = [
    {
      seq: 1,
      type: 'user/message',
      time: base,
      data: { id: 'msg-cancel-1', content: [{ type: 'text', text: 'Cancel me' }], source: { kind: 'user', rpcId: 'rpc-cancel-1' } },
    },
    { seq: 2, type: 'turn/end', time: base + 1, data: { reason: { kind: 'interrupted' } } },
  ]
  rt.ledger.append(book, {
    seq: 1, who: 'User', text: 'Cancel me', rpcId: 'rpc-cancel-1', messageId: 'msg-cancel-1', time: base,
  })
  room.seq = 1
  await rt.ledger.written(book)

  // Simulate seq 1 still unpersisted so only cancellation can unblock hasBlockingPendingLedgerHead.
  const realSnapshot = rt.ledger.persistedSnapshot.bind(rt.ledger)
  rt.ledger.persistedSnapshot = (key) => {
    const check = realSnapshot(key)
    if (key !== book) return check
    return record => (record?.seq === 1 ? false : check(record))
  }

  const session = { id: room.sessionId, snapshotEvents: () => [...events] }
  const agent = { id: room.sessionId, status: 'idle', session, inbox: { nextStep: [], nextTurn: [] } }
  const agentsMap = new Map([[room.sessionId, agent]])
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))
  ctx.sessions = { ...ctx.sessions, get: sid => (sid === room.sessionId ? session : undefined), flush: async () => true }

  const delivered = []
  attachDurableMemberDelivery(ctx, rt, delivered)
  const relay = rt.teamTools.find(tool => tool.name === 'group_relay')

  // Warm incremental pendingLedgerStateCache before the cancellation event is appended: must stay blocked.
  rt.roomInbox.set(room.id, [{ text: 'Follow-up', rpcId: 'rpc-follow-cancel' }])
  await relay.execute({ roundId: 'before-cancel' }, { agent })
  assert.equal(rt.roomActive(room.id), false, 'unpersisted uncanceled turn must block relay')

  // Append a targetSeq-only cancellation marker (no rpcId/messageId on the marker itself).
  rt.ledger.append(book, { event: 'dispatched', targetSeq: 1, all: true, cancelled: true, time: base + 10 })
  await rt.ledger.written(book)

  await relay.execute({ roundId: 'after-cancel' }, { agent })
  assert.equal(rt.roomActive(room.id), true, 'targetSeq-only cancellation appended in a later batch must unblock relay')
  await Promise.all(rt.roomRounds(room.id))
  assert.ok(delivered.length >= 1)
})
