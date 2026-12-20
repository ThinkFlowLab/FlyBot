// Regression test for #3778: a group round that stops with an error must end closed, retire
// from `roomProgress`, release `finalizing`, and leave the room able to run again. A round
// that reads as open after it stopped can never wake anyone again, so every later post is
// parked on it and the room stays silent until the host restarts.
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { install as installCoordDb } from '../src/host/coordination-db.js'
import { install as installGroups } from '../src/host/groups.js'
import { install as installLedger } from '../src/host/ledger.js'

const tempDirs = []
function makeHome(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dsb-3778-${tag}-`))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true, maxRetries: 5 })
  }
})

async function waitUntil(predicate, timeoutMs = 15_000, intervalMs = 15, label) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() >= deadline) break
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
  const detail = typeof label === 'function' ? label() : label
  throw new Error(detail ? `waitUntil timed out after ${timeoutMs}ms (${detail})` : `waitUntil timed out after ${timeoutMs}ms`)
}

function makeFakeAgent(sessionId) {
  const followups = []
  return {
    id: sessionId,
    status: 'idle',
    session: { id: sessionId, snapshotEvents: () => [] },
    inbox: { nextStep: [], nextTurn: [], remove: () => false },
    capabilities: { zeroWakeNote: false },
    followup(msg, opts) { followups.push({ msg, opts }) },
    steer(msg, opts) { followups.push({ msg, opts, steer: true }) },
    whenIdle() { return Promise.resolve() },
    followups,
  }
}

function makeFakeCtx(agentsMap) {
  const cleanups = []
  return {
    sessionController: {
      capabilities: {},
      async resolveAgent(id) {
        const agent = agentsMap.get(id)
        return agent ? { agent } : { error: { code: 'session/not-found', message: `missing ${id}` } }
      },
    },
    sessions: { async flush() {} },
    tools: { guard: () => () => {} },
    on: () => () => {},
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => cleanup?.()
    },
    get(service) {
      if (service === 'agents') return { get: id => agentsMap.get(id), list: () => [...agentsMap.values()] }
      return undefined
    },
    dispose() {
      while (cleanups.length > 0) cleanups.pop()()
    },
  }
}

// Runs one real round that fails inside its own loop: the first time the running round reads
// its slots it throws, which is what a host-side error mid-turn does to `runRound` — the loop
// never reaches its own close. Only the first round is armed, so every later round behaves
// normally. `failRoundRecord` also makes the ledger refuse the round's own retirement record,
// which is the second way a round can stop without releasing the room.
async function runRoundThatThrows(tag, { failRoundRecord = false } = {}) {
  const home = makeHome(tag)
  const roomAgent = makeFakeAgent('sess-room-1')
  const adminAgent = makeFakeAgent('sess-room-admin')
  const workerAgent = makeFakeAgent('sess-room-worker')
  const ctx = makeFakeCtx(new Map([
    ['sess-room-1', roomAgent],
    ['sess-room-admin', adminAgent],
    ['sess-room-worker', workerAgent],
  ]))
  const warnings = []
  const delivered = []
  const room = {
    id: 'room-1',
    name: 'Ops',
    mode: 'admin',
    admin: 'admin',
    members: ['admin', 'worker'],
    seq: 1,
    seen: {},
    log: [],
    sessions: { admin: 'sess-room-admin', worker: 'sess-room-worker' },
  }
  const rt = {
    ctx,
    home,
    state: {
      bots: {
        admin: { id: 'admin', name: 'Admin', sessionId: 'sess-admin', main: true },
        worker: { id: 'worker', name: 'Worker', sessionId: 'sess-worker' },
      },
      rooms: { 'room-1': room },
      exchanges: [],
      questions: {},
      views: {},
    },
    roomProgress: new Map(),
    roomInbox: new Map(),
    roomWaiters: new Map(),
    groupOwners: new Map(),
    teamTools: [],
    live: new Map(),
    readOnly: () => undefined,
    warn: (...args) => warnings.push(args.join(' ')),
    load: async () => {},
    save: async () => {},
    botOf: id => rt.state.bots[id],
    roomOf: id => rt.state.rooms[id] ?? (id === 'sess-room-1' ? room : undefined),
    isAdminOf: (target, id) => target.admin === id,
    sessionOfRoom: () => 'sess-room-1',
    chatOf: id => rt.state.bots[id]?.sessionId,
    ensureCapabilities: async () => {},
    publishFeed: () => {},
    resolveAgent: async id => (id === 'sess-room-1' ? roomAgent : id === 'sess-room-admin' ? adminAgent : id === 'sess-room-worker' ? workerAgent : undefined),
    deliver: async (opts) => {
      delivered.push(opts)
      queueMicrotask(() => rt.roomWaiters.get(opts.exchangeId)?.resolve(`${opts.toId} answered`))
    },
  }
  installLedger(rt)
  installCoordDb(rt)
  installGroups(rt)

  if (failRoundRecord) {
    const append = rt.ledger.append.bind(rt.ledger)
    let armed = true
    rt.ledger.append = (book, record) => {
      if (armed && record?.event === 'round') {
        armed = false
        throw new Error('the ledger refused the round record')
      }
      return append(book, record)
    }
  }

  const rounds = []
  let failedRound
  let armable = true
  const progress = rt.roomProgress
  const set = progress.set.bind(progress)
  progress.set = (key, value) => {
    const isRound = value !== null && typeof value === 'object' && value.starting !== true && Array.isArray(value.slots)
    if (isRound) {
      rounds.push(value)
      if (armable && value.nudge === undefined) {
        armable = false
        const slots = value.slots
        let armed = true
        Object.defineProperty(value, 'slots', {
          configurable: true,
          get() {
            if (armed && value.nudge !== undefined) {
              armed = false
              failedRound = value
              throw new Error('the model call failed mid-turn')
            }
            return slots
          },
        })
      }
    }
    return set(key, value)
  }

  const relayTool = rt.teamTools.find(tool => tool.name === 'group_relay')
  assert.ok(relayTool, 'group_relay is installed')
  rt.roomInbox.set(room.id, [{ text: 'Please look at this' }])
  await relayTool.execute({ roundId: `round-${tag}` }, { agent: roomAgent })
  await waitUntil(() => failedRound !== undefined, 15_000, 15, 'the round to hit the injected failure')
  // The round's own retirement can fail as well, so give it a bounded moment to settle either
  // way and let the test assert what the room looks like afterwards.
  const deadline = Date.now() + 2_000
  while (rt.roomActive(room.id) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  return { rt, ctx, room, roomAgent, round: failedRound, rounds, warnings, relayTool, delivered }
}

const entriesOf = (rt, room) => [...rt.roomProgress.values()].filter(entry => entry.roomId === room.id).length

// The recovery every one of these cases must reach: a later message opens a round of its own,
// wakes the member it names, and the room is idle again once that round retires.
async function assertRoomRunsAgain({ rt, room, roomAgent, round, rounds, relayTool, delivered }) {
  rt.roomInbox.set(room.id, [{ text: '@Worker please answer' }])
  await relayTool.execute({ roundId: 'round-after' }, { agent: roomAgent })
  await waitUntil(
    () => delivered.some(entry => entry.toId === 'worker') && !rt.roomActive(room.id),
    15_000,
    15,
    () => `delivered=${JSON.stringify(delivered.map(entry => entry.toId))} active=${rt.roomActive(room.id)} entries=${entriesOf(rt, room)}`,
  )
  const nextRound = rounds.at(-1)
  assert.notEqual(nextRound, round, 'the next message opens a round of its own')
  assert.ok(nextRound.slots.some(slot => slot.id === 'worker'), 'the new round arms the member the message named')
  assert.equal(entriesOf(rt, room), 0, 'the new round retires as well')
}

describe('#3778 a group round that stops with an error', () => {
  it('ends closed, so nothing treats it as an open round', async () => {
    const { round, warnings, ctx } = await runRoundThatThrows('closed')
    assert.equal(
      round.closed,
      true,
      `a round whose loop threw must still read as closed (warnings: ${JSON.stringify(warnings)})`,
    )
    assert.ok(
      warnings.some(entry => entry.includes('group round in') && entry.includes('stopped') && entry.includes('the model call failed mid-turn')),
      `the round reports that it stopped with an error (warnings: ${JSON.stringify(warnings)})`,
    )
    ctx.dispose()
  })

  it('retires, and the next message opens a new round that reaches the worker', async () => {
    const fixture = await runRoundThatThrows('recover')
    assert.equal(entriesOf(fixture.rt, fixture.room), 0, 'a round that stopped must not stay in roomProgress')
    assert.equal(fixture.rt.roomActive(fixture.room.id), false, 'the room is idle again after the round retired')
    await assertRoomRunsAgain(fixture)
    fixture.ctx.dispose()
  })

  it('retires even when writing its own round record fails', async () => {
    const fixture = await runRoundThatThrows('retire', { failRoundRecord: true })
    assert.equal(
      entriesOf(fixture.rt, fixture.room),
      0,
      `a round whose retirement write failed must not stay in roomProgress (warnings: ${JSON.stringify(fixture.warnings)})`,
    )
    assert.equal(
      fixture.rt.roomActive(fixture.room.id),
      false,
      `the room must not stay finalizing after a failed retirement write (warnings: ${JSON.stringify(fixture.warnings)})`,
    )
    await assertRoomRunsAgain(fixture)
    fixture.ctx.dispose()
  })

  it('does not open a second round while an errored round is draining in-flight turns, and resumes later posts after drain', async () => {
    const home = makeHome('drain-race')
    const roomAgent = makeFakeAgent('sess-room-1')
    const adminAgent = makeFakeAgent('sess-room-admin')
    const workerAgent = makeFakeAgent('sess-room-worker')
    const ctx = makeFakeCtx(new Map([
      ['sess-room-1', roomAgent],
      ['sess-room-admin', adminAgent],
      ['sess-room-worker', workerAgent],
    ]))
    const warnings = []
    const delivered = []
    const adminTurnStarted = Promise.withResolvers()
    const releaseAdminTurn = Promise.withResolvers()
    let heldAdminTurn = false
    const room = {
      id: 'room-1',
      name: 'Ops',
      mode: 'admin',
      admin: 'admin',
      members: ['admin', 'worker'],
      seq: 1,
      seen: {},
      log: [],
      sessions: { admin: 'sess-room-admin', worker: 'sess-room-worker' },
    }
    const rt = {
      ctx,
      home,
      state: {
        bots: {
          admin: { id: 'admin', name: 'Admin', sessionId: 'sess-admin', main: true },
          worker: { id: 'worker', name: 'Worker', sessionId: 'sess-worker' },
        },
        rooms: { 'room-1': room },
        exchanges: [],
        questions: {},
        views: {},
      },
      roomProgress: new Map(),
      roomInbox: new Map(),
      roomWaiters: new Map(),
      groupOwners: new Map(),
      teamTools: [],
      live: new Map(),
      readOnly: () => undefined,
      warn: (...args) => warnings.push(args.join(' ')),
      load: async () => {},
      save: async () => {},
      botOf: id => rt.state.bots[id],
      roomOf: id => rt.state.rooms[id] ?? (id === 'sess-room-1' ? room : undefined),
      isAdminOf: (target, id) => target.admin === id,
      sessionOfRoom: () => 'sess-room-1',
      chatOf: id => rt.state.bots[id]?.sessionId,
      ensureCapabilities: async () => {},
      publishFeed: () => {},
      resolveAgent: async id => (id === 'sess-room-1' ? roomAgent : id === 'sess-room-admin' ? adminAgent : id === 'sess-room-worker' ? workerAgent : undefined),
      deliver: async (opts) => {
        delivered.push(opts)
        if (!heldAdminTurn && opts.toId === 'admin') {
          heldAdminTurn = true
          adminTurnStarted.resolve(opts)
          void releaseAdminTurn.promise.then(() => {
            rt.roomWaiters.get(opts.exchangeId)?.resolve('admin answered')
          })
          return
        }
        queueMicrotask(() => rt.roomWaiters.get(opts.exchangeId)?.resolve(`${opts.toId} answered`))
      },
    }
    installLedger(rt)
    installCoordDb(rt)
    installGroups(rt)

    const rounds = []
    let throwOnNextSlotsRead = false
    let failedRound
    let armable = true
    const progress = rt.roomProgress
    const set = progress.set.bind(progress)
    progress.set = (key, value) => {
      const isRound = value !== null && typeof value === 'object' && value.starting !== true && Array.isArray(value.slots)
      if (isRound) {
        rounds.push(value)
        if (armable && value.nudge === undefined) {
          armable = false
          const slots = value.slots
          Object.defineProperty(value, 'slots', {
            configurable: true,
            get() {
              if (throwOnNextSlotsRead && value.nudge !== undefined) {
                throwOnNextSlotsRead = false
                failedRound = value
                throw new Error('the model call failed mid-turn')
              }
              return slots
            },
          })
        }
      }
      return set(key, value)
    }

    const relayTool = rt.teamTools.find(tool => tool.name === 'group_relay')
    assert.ok(relayTool, 'group_relay is installed')
    rt.roomInbox.set(room.id, [{ text: 'Please look at this' }])
    await relayTool.execute({ roundId: 'round-drain-race' }, { agent: roomAgent })
    await adminTurnStarted.promise
    const round1 = rounds[0]
    assert.ok(round1 && !round1.closed && typeof round1.nudge === 'function', 'first round is open with an in-flight admin turn')

    // Start a concurrent postToRoom that enters the active-round branch and pauses on ledger write.
    const writeEntered = Promise.withResolvers()
    const releaseWrite = Promise.withResolvers()
    const origWritten = rt.ledger.written.bind(rt.ledger)
    let holdNextWrite = true
    rt.ledger.written = (book) => {
      const pending = origWritten(book)
      if (holdNextWrite) {
        holdNextWrite = false
        writeEntered.resolve()
        return releaseWrite.promise.then(() => pending)
      }
      return pending
    }
    const postPromise = rt.postToRoom(room, rt.state.bots.admin, '@Worker please handle this', {
      mentions: { all: false, ids: ['worker'] },
    })
    await writeEntered.promise

    // While admin's memberTurn is still in flight (turns.size > 0), trigger the round loop error.
    throwOnNextSlotsRead = true
    round1.nudge()
    await waitUntil(
      () => failedRound === round1 && round1.closed === true,
      15_000,
      15,
      () => `failedRound=${failedRound === round1} closed=${round1.closed}`,
    )

    // Let postToRoom finish its write during round1's finally drain window.
    releaseWrite.resolve()
    await postPromise

    // Give any erroneous resolveAgent/startRound attempt time to fire while round1 is still draining.
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(round1.closed, true, 'errored round stays closed while draining')
    assert.equal(rounds.length, 1, 'no second round may start while the errored round is still draining in-flight turns')
    assert.equal(entriesOf(rt, room), 1, 'only the draining round may occupy roomProgress')
    assert.equal(
      delivered.some(entry => entry.toId === 'worker'),
      false,
      'worker must not be woken by a concurrent second round before the draining turn settles',
    )

    // Let the in-flight admin turn finish; the queued post must automatically open the follow-up round.
    releaseAdminTurn.resolve()
    await waitUntil(
      () => delivered.some(entry => entry.toId === 'worker') && !rt.roomActive(room.id),
      15_000,
      15,
      () => `rounds=${rounds.length} delivered=${JSON.stringify(delivered.map(e => e.toId))} active=${rt.roomActive(room.id)} entries=${entriesOf(rt, room)}`,
    )
    assert.equal(rounds.length, 2, 'exactly one follow-up round opens after drain completes')
    assert.notEqual(rounds[1], round1, 'the follow-up round is distinct from the errored round')
    assert.ok(rounds[1].slots.some(slot => slot.id === 'worker'), 'the follow-up round wakes worker for the queued post')
    assert.equal(entriesOf(rt, room), 0, 'the follow-up round retires cleanly')
    assert.equal(rt.roomActive(room.id), false, 'the room is idle after the follow-up round retires')

    // Confirm the room remains healthy for subsequent messages.
    const workerDeliveries = delivered.filter(entry => entry.toId === 'worker').length
    rt.roomInbox.set(room.id, [{ text: '@Worker confirm recovery' }])
    await relayTool.execute({ roundId: 'round-after-drain' }, { agent: roomAgent })
    await waitUntil(
      () => delivered.filter(entry => entry.toId === 'worker').length > workerDeliveries && !rt.roomActive(room.id),
      15_000,
      15,
      () => `rounds=${rounds.length} workerDeliveries=${delivered.filter(e => e.toId === 'worker').length} active=${rt.roomActive(room.id)}`,
    )
    assert.equal(rounds.length, 3, 'a subsequent message opens another clean round')
    assert.equal(entriesOf(rt, room), 0, 'subsequent round retires cleanly')
    ctx.dispose()
  })
})
