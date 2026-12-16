import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join, sep } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { clearFailedSends } from '../src/client/team-core/drafts.js'
import {
  createRealDshWebHost,
  installLedgerAppendHook,
  settle,
  textOf,
} from './web-dm-send-durability-helpers.js'

test('PR #3128 R42 P1-1: cold cancel failing twice consecutively fails stop explicitly and never writes a late tombstone after A lands in user/message', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const seed = await createRealDshWebHost(t)
  const st = (await seed.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await seed.postBot('create-bot', { name: 'WriterR42ColdFail', role: 'Writer' })).body.value
  const room = (await seed.postBot('create-room', { name: 'R42ColdDoubleEio', members: [chief.id, writer.id], admin: chief.id })).body.value
  const sid = seed.rt.sessionOfRoom(seed.rt.roomOf(room.id))
  const book = `group-${room.id}`

  const { agent: seedAgent } = await seed.root.sessionController.resolveAgent(sid)
  const seedMaintAt = Promise.withResolvers()
  const seedMaintGo = Promise.withResolvers()
  const seedMaint = seedAgent.runMaintenance(() => { seedMaintAt.resolve(); return seedMaintGo.promise })
  await Promise.race([seedMaintAt.promise, delay(5000).then(() => assert.fail('seed maintenance not started'))])
  const ridA = randomUUID()
  const markerA = `r42colda-${randomUUID()}`
  assert.deepEqual((await seed.postBot('send', { sessionId: room.id, requestId: ridA, mode: 'queue', text: `@${writer.name} ${markerA}` })).body, { ok: true, value: true })
  assert.equal(await seed.root.sessions.flush(seedAgent.session), true)
  const snapDisk = seed.snapshotCrashDisk()
  seedMaintGo.resolve()
  await seedMaint
  await seedAgent.whenIdle()

  const cold = await createRealDshWebHost(t, { baseDir: snapDisk })
  await cold.rt.load()
  assert.equal(cold.root.get('agents').get(sid), undefined)

  const atEvidence = Promise.withResolvers()
  const resumeEvidence = Promise.withResolvers()
  const origReadEvidence = cold.rt.readSessionEvidence
  let heldEvidence = false
  cold.rt.readSessionEvidence = async function (requested, ...args) {
    if (requested === sid && !heldEvidence) {
      heldEvidence = true
      atEvidence.resolve()
      await resumeEvidence.promise
    }
    return origReadEvidence.call(this, requested, ...args)
  }

  const origAppend = installLedgerAppendHook()
  let aCancelAttempts = 0
  origAppend.set(async (path, data, proceed) => {
    if (String(path).endsWith(`${book}.jsonl`) && String(data).includes(ridA) && String(data).includes('"cancelled":true')) {
      aCancelAttempts += 1
      if (aCancelAttempts <= 2) {
        throw Object.assign(new Error(`R42 cold cancel EIO #${aCancelAttempts}`), { code: 'EIO' })
      }
    }
    return proceed()
  })
  t.after(() => {
    resumeEvidence.resolve()
    cold.rt.readSessionEvidence = origReadEvidence
    origAppend.restore()
  })

  const stopPromise = cold.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([atEvidence.promise, delay(6000).then(() => assert.fail('stop did not reach readSessionEvidence'))])

  const ridC = randomUUID()
  const markerC = `r42coldc-${randomUUID()}`
  const { agent } = await cold.root.sessionController.resolveAgent(sid)
  const promptRes = await cold.root.sessionController.prompt(
    { requestId: ridC, sessionId: sid, mode: 'steer', content: [{ type: 'text', text: `@${writer.name} ${markerC}` }] },
    AbortSignal.timeout(5000),
  )
  assert.equal(promptRes.accepted, true)
  assert.equal(await cold.root.sessions.flush(agent.session), true)
  await delay(100)
  assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length, 0)

  resumeEvidence.resolve()
  const stopRes = await Promise.race([stopPromise, delay(8000).then(() => assert.fail('stop did not return'))])
  assert.equal(stopRes.body.ok, false, 'stop must fail explicitly when cold cancel fails twice consecutively')
  assert.equal(aCancelAttempts, 2, 'must NOT attempt a 3rd late cancel write after cold boundary was released')

  await settle(() => (
    agent.status === 'idle'
    && !cold.rt.roomActive(room.id)
    && agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length === 1
  ), 10000, 'room did not settle after failed cold cancel')

  const roomEvents = agent.session.snapshotEvents()
  const aLanded = roomEvents.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length
  const cLanded = roomEvents.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length
  const cancelsA = cold.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridA).length
  const cancelsC = cold.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridC).length
  assert.equal(aLanded, 1, 'uncancelled A must land in room transcript when its cancel failed twice')
  assert.equal(cancelsA, 0, 'A must have 0 cancel records when it was admitted to transcript')
  assert.equal(cLanded, 1, 'C must land strictly once')
  assert.equal(cancelsC, 0, 'C must have 0 cancel records')

  assert.equal(await cold.root.sessions.flush(agent.session), true)
  await cold.rt.ledger.flush()
  const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
  await witness.rt.load()
  const wEv = await witness.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(wEv.status, 'ok')
  assert.equal(wEv.events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length, 1)
  assert.equal(wEv.events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length, 1)
  assert.equal(witness.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridA).length, 0)
  assert.equal(witness.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridC).length, 0)
})

test('PR #3128 R42 P1-2: old stop resuming member resolveAgent after new round and turn already ended never kills background job from new round', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const markerA = `r42joba-${randomUUID()}`
  const markerC = `r42jobc-${randomUUID()}`
  const atOldChiefStream = Promise.withResolvers()
  const releaseOldChiefStream = Promise.withResolvers()
  const atStopMemberResolve = Promise.withResolvers()
  const releaseStopMemberResolve = Promise.withResolvers()
  const newJobDone = Promise.withResolvers()
  let sid
  let chiefSid
  let chiefId
  let roomId
  let hostRef
  let sawOldChief = false
  let startedNewJob = false
  let newJobId
  let newJobCancelCount = 0

  const host = await createRealDshWebHost(t, {
    withJobs: true,
    onStream: async (opts) => {
      const actualSid = hostRef?.rt.originalSessionId?.(opts) ?? opts.sessionId
      const currentChiefSid = hostRef?.rt.roomOf(roomId)?.sessions?.[chiefId]
      if (actualSid === sid || typeof currentChiefSid !== 'string' || actualSid !== currentChiefSid) return
      const joined = opts.messages.map(textOf).join('\n')
      if (!sawOldChief && joined.includes(markerA)) {
        sawOldChief = true
        chiefSid = actualSid
        atOldChiefStream.resolve()
        await releaseOldChiefStream.promise
      } else if (!startedNewJob && actualSid === chiefSid && joined.includes(markerC)) {
        startedNewJob = true
        const jobs = hostRef.root.get('jobs')
        assert.ok(jobs !== undefined, 'real DSH jobs service must exist')
        newJobId = jobs.start({
          kind: 'bash',
          label: 'R42 new round background job',
          owner: chiefSid,
          run: () => ({
            done: newJobDone.promise,
            cancel: () => {
              newJobCancelCount += 1
              newJobDone.resolve({ status: 'killed' })
            },
          }),
        })
      }
    },
  })

  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR42Job', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R42JobRace', members: [chief.id, writer.id], admin: chief.id })).body.value
  hostRef = host
  roomId = room.id
  chiefId = chief.id
  sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const book = `group-${room.id}`
  assert.equal((await host.postBot('update-room', { id: room.id, mode: 'everyone' })).body.ok, true)

  const origResolveAgent = host.rt.resolveAgent
  let armChiefResolve = false
  let heldChiefResolve = false
  host.rt.resolveAgent = async function (requested, ...args) {
    if (armChiefResolve && chiefSid !== undefined && requested === chiefSid && !heldChiefResolve) {
      heldChiefResolve = true
      atStopMemberResolve.resolve()
      await releaseStopMemberResolve.promise
    }
    return origResolveAgent.call(this, requested, ...args)
  }
  t.after(() => {
    releaseOldChiefStream.resolve()
    releaseStopMemberResolve.resolve()
    newJobDone.resolve({ status: 'completed', result: 'cleanup' })
    host.rt.resolveAgent = origResolveAgent
  })

  // 1. Open old round A and pause Chief streaming.
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: markerA })).body, { ok: true, value: true })
  await Promise.race([atOldChiefStream.promise, delay(8000).then(() => assert.fail('old Chief stream did not start'))])

  // 2. Start stop-room-work, pausing at stopMemberWork's resolveAgent(chiefSid).
  armChiefResolve = true
  const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([atStopMemberResolve.promise, delay(6000).then(() => assert.fail('stop did not reach stopMemberWork resolveAgent(chiefSid)'))])

  // 3. Let old Chief turn and old round finish completely.
  releaseOldChiefStream.resolve()
  const chiefAgent = host.root.get('agents').get(chiefSid)
  const { agent: roomAgent } = await host.root.sessionController.resolveAgent(sid)
  await settle(() => chiefAgent.status === 'idle' && roomAgent.status === 'idle' && !host.rt.roomActive(room.id), 8000, 'old round did not exit')

  // 4. Send C; Chief starts a real background job, AND BOTH C's Chief turn and C's room round finish while job stays running.
  const ridC = randomUUID()
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridC, text: markerC })).body, { ok: true, value: true })
  await settle(() => (
    startedNewJob
    && chiefAgent.status === 'idle'
    && roomAgent.status === 'idle'
    && !host.rt.roomActive(room.id)
  ), 10000, 'new round C did not finish while background job stayed running')
  assert.ok(host.rt.runningJobs(chiefSid).some(job => job.id === newJobId), 'new round background job must still be running before old stop resumes')

  // 5. Resume old stop; it MUST NOT kill the background job started by the newer round.
  releaseStopMemberResolve.resolve()
  assert.deepEqual((await Promise.race([stopPromise, delay(8000).then(() => assert.fail('old stop did not finish'))])).body, { ok: true, value: true })

  assert.equal(newJobCancelCount, 0, 'old stop must NOT call cancel on background job started by newer round')
  assert.ok(host.rt.runningJobs(chiefSid).some(job => job.id === newJobId), 'background job started by newer round must remain running after old stop finishes')
  assert.equal(host.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridC).length, 0)

  assert.equal(await host.root.sessions.flush(chiefAgent.session), true)
  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  await witness.rt.load()
  const cEv = await witness.rt.readSessionEvidence(chiefSid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(cEv.status, 'ok')
  const killedJobSettled = cEv.events.some(e => e.type === 'job/settled' && e.data?.jobId === newJobId && e.data?.status === 'killed')
  assert.equal(killedJobSettled, false, 'cold disk witness must have no killed job/settled for newer round job')
})

test('PR #3128 R42 P1-3: late-completing stop-room-work never re-parks an active group goal already woken by a post-stop Web send', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const markerC = `r42goalc-${randomUUID()}`
  const atNewChiefStream = Promise.withResolvers()
  const releaseNewChiefStream = Promise.withResolvers()
  const atCleanup = Promise.withResolvers()
  const releaseCleanup = Promise.withResolvers()
  let sid
  let chiefId
  let roomId
  let hostRef
  let sawC = false

  const host = await createRealDshWebHost(t, {
    onStream: async (opts) => {
      const actualSid = hostRef?.rt.originalSessionId?.(opts) ?? opts.sessionId
      const currentChiefSid = hostRef?.rt.roomOf(roomId)?.sessions?.[chiefId]
      if (actualSid === sid || typeof currentChiefSid !== 'string' || actualSid !== currentChiefSid) return
      if (!sawC && opts.messages.some(m => textOf(m).includes(markerC))) {
        sawC = true
        atNewChiefStream.resolve()
        await releaseNewChiefStream.promise
      }
    },
  })

  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR42Goal', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R42GoalWake', members: [chief.id, writer.id], admin: chief.id })).body.value
  hostRef = host
  roomId = room.id
  chiefId = chief.id
  sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const book = `group-${room.id}`

  // Start a real active group goal via the real `group_goal` tool.
  const liveRoom = host.rt.roomOf(room.id)
  const goalTool = host.rt.teamTools.find(entry => entry.name === 'group_goal')
  assert.ok(goalTool !== undefined, 'real group_goal tool must be registered')
  const startedGoal = await goalTool.execute(
    {
      action: 'start',
      group: room.name,
      title: 'Ship R42',
      objective: 'Keep goal awake after post-stop user message',
      acceptance: 'done',
      stages: [{ title: 'Work', acceptance: 'done', tasks: [{ bot: writer.name, task: 'work' }] }],
    },
    { agent: { id: host.rt.chatOf(chief.id) }, concludeTurn() {} },
  )
  assert.match(String(startedGoal), /Started\./, 'group_goal start must succeed')
  assert.equal(liveRoom.goal?.status, 'active')

  const { agent: roomAgent } = await host.root.sessionController.resolveAgent(sid)
  await roomAgent.whenIdle()

  const origResolveAgent = host.rt.resolveAgent
  let heldCleanup = false
  host.rt.resolveAgent = async function (requested, ...args) {
    if (requested === sid && !heldCleanup) {
      heldCleanup = true
      atCleanup.resolve()
      await releaseCleanup.promise
    }
    return origResolveAgent.call(this, requested, ...args)
  }
  t.after(() => {
    releaseCleanup.resolve()
    releaseNewChiefStream.resolve()
    host.rt.resolveAgent = origResolveAgent
  })

  // 1. Start stop-room-work and pause at cancelRoomQueues resolveAgent(sid).
  const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([atCleanup.promise, delay(6000).then(() => assert.fail('stop did not reach cancelRoomQueues resolveAgent'))])
  assert.equal(liveRoom.goal.idle, true, 'stop must park active goal synchronously at stop entry')

  // 2. Send fresh C via real Web send; C wakes the goal (`idle` cleared).
  const ridC = randomUUID()
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridC, text: `@${chief.name} ${markerC}` })).body, { ok: true, value: true })
  await Promise.race([atNewChiefStream.promise, delay(8000).then(() => assert.fail('C did not reach Chief stream'))])
  assert.notEqual(liveRoom.goal.idle, true, 'post-stop user message C must wake the parked goal')
  const revAfterWake = liveRoom.goal.revision

  // 3. Let old stop finish; it MUST NOT re-park the goal back to `idle: true`.
  releaseCleanup.resolve()
  assert.equal((await Promise.race([stopPromise, delay(8000).then(() => assert.fail('stop did not return'))])).body.ok, true)
  assert.notEqual(liveRoom.goal.idle, true, 'late-completing old stop must NOT re-park goal woken by C')
  assert.equal(liveRoom.goal.revision, revAfterWake, 'late-completing old stop must NOT bump goal revision')

  // Persist and verify cold disk witness while C's round is still awake (before goalDrive's
  // own idle-nudge ceiling parks it on empty mock replies).
  await host.rt.save()
  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  await witness.rt.load()
  assert.notEqual(witness.rt.roomOf(room.id)?.goal?.idle, true, 'cold disk witness must preserve awake goal state')

  // Release Chief's stream and verify `goalDrive` actually advances (nudges >= 1) instead of
  // staying silently stuck in `idle: true`.
  releaseNewChiefStream.resolve()
  await settle(() => roomAgent.status === 'idle' && !host.rt.roomActive(room.id) && liveRoom.goal.nudges >= 1, 10000, 'C round and goalDrive did not advance')
  assert.equal(host.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridC).length, 0)
})

test('PR #3128 R43 P1-1: late-completing stop-room-work preserves a post-stop goal check nudge already queued in room inbox so admin receives it once', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const markerC = `r43goalnudgec-${randomUUID()}`
  const atCleanup = Promise.withResolvers()
  const releaseCleanup = Promise.withResolvers()
  const atGoalMaint = Promise.withResolvers()
  const releaseGoalMaint = Promise.withResolvers()
  const host = await createRealDshWebHost(t)

  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR43Goal', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R43GoalNudge', members: [chief.id, writer.id], admin: chief.id })).body.value
  const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const liveRoom = host.rt.roomOf(room.id)

  const goalTool = host.rt.teamTools.find(entry => entry.name === 'group_goal')
  assert.ok(goalTool !== undefined)
  assert.match(String(await goalTool.execute(
    {
      action: 'start',
      group: room.name,
      title: 'Ship R43',
      objective: 'Preserve post-stop goal check nudge across late stop',
      acceptance: 'done',
      stages: [{ title: 'Work', acceptance: 'done', tasks: [{ bot: writer.name, task: 'work' }] }],
    },
    { agent: { id: host.rt.chatOf(chief.id) }, concludeTurn() {} },
  )), /Started\./)

  const { agent: roomAgent } = await host.root.sessionController.resolveAgent(sid)
  await roomAgent.whenIdle()

  const adminDeliveries = []
  const origDeliver = host.rt.deliver
  host.rt.deliver = function (args) {
    if (args.roomId === room.id && args.toId === chief.id && args.role === 'room') {
      adminDeliveries.push(String(args.text ?? ''))
    }
    return origDeliver.call(this, args)
  }

  let maintPromise
  const origGoalDrive = host.rt.goalDrive
  let armedGoalDrive = false
  host.rt.goalDrive = async function (targetRoom, targetRound, ...rest) {
    if (armedGoalDrive && targetRoom?.id === room.id && targetRound?.userMessage === true) {
      armedGoalDrive = false
      maintPromise = roomAgent.runMaintenance(() => {
        atGoalMaint.resolve()
        return releaseGoalMaint.promise
      })
      await Promise.race([atGoalMaint.promise, delay(5000).then(() => assert.fail('room maintenance did not start before goalDrive'))])
    }
    return origGoalDrive.call(this, targetRoom, targetRound, ...rest)
  }

  const origResolveAgent = host.rt.resolveAgent
  let heldCleanup = false
  host.rt.resolveAgent = async function (requested, ...args) {
    if (requested === sid && !heldCleanup && new Error().stack.includes('cancelRoomQueues')) {
      heldCleanup = true
      atCleanup.resolve()
      await releaseCleanup.promise
    }
    return origResolveAgent.call(this, requested, ...args)
  }
  t.after(() => {
    releaseCleanup.resolve()
    releaseGoalMaint.resolve()
    host.rt.deliver = origDeliver
    host.rt.goalDrive = origGoalDrive
    host.rt.resolveAgent = origResolveAgent
  })

  // 1. Start old stop-room-work and hold it at cancelRoomQueues.
  const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([atCleanup.promise, delay(6000).then(() => assert.fail('stop did not reach cancelRoomQueues'))])
  assert.equal(liveRoom.goal.idle, true)

  // 2. Send C via real Web send; hold roomAgent in maintenance so C's goalDrive nudge stays queued in inbox.
  armedGoalDrive = true
  const ridC = randomUUID()
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridC, text: `@${writer.name} ${markerC}` })).body, { ok: true, value: true })
  await settle(() => (
    liveRoom.goal.nudges >= 1
    && roomAgent.inbox.nextTurn.some(m => m?.source?.role === 'goal' && m?.source?.goal === 'nudge')
  ), 10000, 'post-stop goalDrive did not queue nudge into room inbox')
  const queuedNudge = roomAgent.inbox.nextTurn.find(m => m?.source?.role === 'goal' && m?.source?.goal === 'nudge')
  assert.ok(queuedNudge !== undefined)
  const nudgeMsgId = queuedNudge.id
  assert.equal(await host.root.sessions.flush(roomAgent.session), true)

  // 3. Let old stop-room-work finish; it MUST NOT delete the post-stop goal check nudge from inbox.
  releaseCleanup.resolve()
  assert.equal((await Promise.race([stopPromise, delay(8000).then(() => assert.fail('old stop did not finish'))])).body.ok, true)
  assert.notEqual(liveRoom.goal.idle, true, 'goal must remain awake')
  assert.equal(roomAgent.inbox.nextTurn.some(m => m.id === nudgeMsgId), true, 'old stop must NOT delete post-stop goal check nudge from inbox')

  // 4. Release maintenance and verify the goal check lands once in room transcript and reaches admin once.
  releaseGoalMaint.resolve()
  await maintPromise
  await settle(() => (
    roomAgent.status === 'idle'
    && !host.rt.roomActive(room.id)
    && roomAgent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.id === nudgeMsgId)
    && adminDeliveries.some(txt => txt.includes('Goal check from DS Bot:'))
  ), 10000, 'queued post-stop goal check nudge was not delivered to admin')

  assert.equal(roomAgent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.id === nudgeMsgId).length, 1)
  assert.equal(adminDeliveries.filter(txt => txt.includes('Goal check from DS Bot:')).length >= 1, true, 'admin must receive the post-stop goal check')

  assert.equal(await host.root.sessions.flush(roomAgent.session), true)
  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  await witness.rt.load()
  const wEv = await witness.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(wEv.status, 'ok')
  assert.equal(wEv.events.filter(e => e.type === 'user/message' && e.data?.id === nudgeMsgId).length, 1, 'cold witness must have 1 persisted user/message for post-stop goal check')
})

test('PR #3128 R43 P1-2: old stop resuming after newer round closes pre-stop direct secret card A while keeping post-stop direct secret card C actionable on live and cold disk', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const markerA = `r43seca-${randomUUID()}`
  const markerC = `r43secc-${randomUUID()}`
  const atOldChiefStream = Promise.withResolvers()
  const releaseOldChiefStream = Promise.withResolvers()
  const atStopMemberResolve = Promise.withResolvers()
  const releaseStopMemberResolve = Promise.withResolvers()
  let sid
  let chiefSid
  let chiefId
  let roomId
  let hostRef
  let sawOld = false
  let sawNew = false

  const host = await createRealDshWebHost(t, {
    onStream: async (opts) => {
      const actualSid = hostRef?.rt.originalSessionId?.(opts) ?? opts.sessionId
      const currentChiefSid = hostRef?.rt.roomOf(roomId)?.sessions?.[chiefId]
      if (actualSid === sid || typeof currentChiefSid !== 'string' || actualSid !== currentChiefSid) return
      const joined = opts.messages.map(textOf).join('\n')
      const reqSecretTool = hostRef.rt.teamTools.find(entry => entry.name === 'request_secret')
      if (!sawOld && joined.includes(markerA)) {
        sawOld = true
        chiefSid = actualSid
        await reqSecretTool.execute({ name: 'R43_KEY_OLD', purpose: 'Old secret A' }, { agent: { id: chiefSid }, concludeTurn() {} })
        atOldChiefStream.resolve()
        await releaseOldChiefStream.promise
      } else if (!sawNew && actualSid === chiefSid && joined.includes(markerC)) {
        sawNew = true
        await reqSecretTool.execute({ name: 'R43_KEY_NEW', purpose: 'New secret C' }, { agent: { id: chiefSid }, concludeTurn() {} })
      }
    },
  })

  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR43Sec', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R43SecretScope', members: [chief.id, writer.id], admin: chief.id })).body.value
  hostRef = host
  roomId = room.id
  chiefId = chief.id
  sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))

  const origResolveAgent = host.rt.resolveAgent
  let armChiefResolve = false
  let heldChiefResolve = false
  host.rt.resolveAgent = async function (requested, ...args) {
    if (armChiefResolve && chiefSid !== undefined && requested === chiefSid && !heldChiefResolve && new Error().stack.includes('stopMemberWork')) {
      heldChiefResolve = true
      atStopMemberResolve.resolve()
      await releaseStopMemberResolve.promise
    }
    return origResolveAgent.call(this, requested, ...args)
  }
  t.after(() => {
    releaseOldChiefStream.resolve()
    releaseStopMemberResolve.resolve()
    host.rt.resolveAgent = origResolveAgent
  })

  // 1. Send A -> Chief creates direct secret card A while streaming.
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${chief.name} ${markerA}` })).body, { ok: true, value: true })
  await Promise.race([atOldChiefStream.promise, delay(8000).then(() => assert.fail('old Chief stream did not start'))])
  const cardA = (host.rt.state.secretRequests[chief.id] ?? []).find(r => r.name === 'R43_KEY_OLD')
  assert.ok(cardA !== undefined && cardA.status === 'pending', 'card A must be pending at stop entry')

  // 2. Start stop-room-work, holding stopMemberWork at resolveAgent(chiefSid).
  armChiefResolve = true
  const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([atStopMemberResolve.promise, delay(6000).then(() => assert.fail('stop did not reach stopMemberWork resolveAgent(chiefSid)'))])

  // 3. Let old round exit, then send C -> Chief creates direct secret card C and finishes C's round.
  releaseOldChiefStream.resolve()
  const chiefAgent = host.root.get('agents').get(chiefSid)
  const { agent: roomAgent } = await host.root.sessionController.resolveAgent(sid)
  await settle(() => chiefAgent.status === 'idle' && roomAgent.status === 'idle' && !host.rt.roomActive(room.id), 8000, 'old round did not exit')

  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${chief.name} ${markerC}` })).body, { ok: true, value: true })
  await settle(() => sawNew && chiefAgent.status === 'idle' && roomAgent.status === 'idle' && !host.rt.roomActive(room.id), 10000, 'new round C did not finish')
  const cardC = (host.rt.state.secretRequests[chief.id] ?? []).find(r => r.name === 'R43_KEY_NEW')
  assert.ok(cardC !== undefined && cardC.status === 'pending', 'card C must be pending before old stop resumes')

  // 4. Resume old stop -> old card A MUST be canceled (and persisted), new card C MUST stay pending!
  releaseStopMemberResolve.resolve()
  assert.deepEqual((await Promise.race([stopPromise, delay(8000).then(() => assert.fail('old stop did not finish'))])).body, { ok: true, value: true })
  assert.equal(cardA.status, 'canceled', 'pre-stop direct secret card A must be canceled by old stop')
  assert.equal(cardA.closedByStop, true)
  assert.equal(cardC.status, 'pending', 'post-stop direct secret card C must stay pending')

  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  await witness.rt.load()
  const coldA = (witness.rt.state.secretRequests[chief.id] ?? []).find(r => r.id === cardA.id)
  const coldC = (witness.rt.state.secretRequests[chief.id] ?? []).find(r => r.id === cardC.id)
  assert.equal(coldA?.status, 'canceled', 'cold witness must persist card A as canceled')
  assert.equal(coldC?.status, 'pending', 'cold witness must persist card C as pending')
  const cancelARes = await witness.postBot('secret-cancel', { requestId: cardA.id })
  assert.equal(cancelARes.body.ok, false, 'cold canceled card A must no longer be actionable')
  const cancelCRes = await witness.postBot('secret-cancel', { requestId: cardC.id })
  assert.equal(cancelCRes.body.ok, true, 'cold pending card C must remain actionable')
})

test('PR #3128 R43 P2-1: old stop resuming after newer round clears queued real tool-jobs notice for pre-stop job A while preserving post-stop job C notice', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const markerA = `r43noticea-${randomUUID()}`
  const markerC = `r43noticec-${randomUUID()}`
  const atOldChiefStream = Promise.withResolvers()
  const releaseOldChiefStream = Promise.withResolvers()
  const atStopMemberResolve = Promise.withResolvers()
  const releaseStopMemberResolve = Promise.withResolvers()
  const atChiefMaint = Promise.withResolvers()
  const releaseChiefMaint = Promise.withResolvers()
  const jobADone = Promise.withResolvers()
  const jobCDone = Promise.withResolvers()
  let sid
  let chiefSid
  let chiefId
  let roomId
  let hostRef
  let jobAId
  let jobCId
  let sawOld = false
  let sawNew = false

  const host = await createRealDshWebHost(t, {
    withJobs: true,
    onStream: async (opts) => {
      const actualSid = hostRef?.rt.originalSessionId?.(opts) ?? opts.sessionId
      const currentChiefSid = hostRef?.rt.roomOf(roomId)?.sessions?.[chiefId]
      if (actualSid === sid || typeof currentChiefSid !== 'string' || actualSid !== currentChiefSid) return
      const joined = opts.messages.map(textOf).join('\n')
      if (!sawOld && joined.includes(markerA)) {
        sawOld = true
        chiefSid = actualSid
        jobAId = hostRef.root.jobs.start({
          kind: 'bash',
          label: 'Pre-stop job A',
          owner: chiefSid,
          run: () => ({ done: jobADone.promise, cancel: () => jobADone.resolve({ status: 'killed' }) }),
        })
        atOldChiefStream.resolve()
        await releaseOldChiefStream.promise
      } else if (!sawNew && actualSid === chiefSid && joined.includes(markerC)) {
        sawNew = true
        jobCId = hostRef.root.jobs.start({
          kind: 'bash',
          label: 'Post-stop job C',
          owner: chiefSid,
          run: () => ({ done: jobCDone.promise, cancel: () => jobCDone.resolve({ status: 'killed' }) }),
        })
      }
    },
  })

  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR43Notice', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R43JobNotice', members: [chief.id, writer.id], admin: chief.id })).body.value
  hostRef = host
  roomId = room.id
  chiefId = chief.id
  sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))

  const origResolveAgent = host.rt.resolveAgent
  let armChiefResolve = false
  let heldChiefResolve = false
  host.rt.resolveAgent = async function (requested, ...args) {
    if (armChiefResolve && chiefSid !== undefined && requested === chiefSid && !heldChiefResolve && new Error().stack.includes('stopMemberWork')) {
      heldChiefResolve = true
      atStopMemberResolve.resolve()
      await releaseStopMemberResolve.promise
    }
    return origResolveAgent.call(this, requested, ...args)
  }
  t.after(() => {
    releaseOldChiefStream.resolve()
    releaseStopMemberResolve.resolve()
    releaseChiefMaint.resolve()
    jobADone.resolve({ status: 'completed', result: 'cleanup-a' })
    jobCDone.resolve({ status: 'completed', result: 'cleanup-c' })
    host.rt.resolveAgent = origResolveAgent
  })

  // 1. Old round A starts real jobA (running at stop entry).
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${chief.name} ${markerA}` })).body, { ok: true, value: true })
  await Promise.race([atOldChiefStream.promise, delay(8000).then(() => assert.fail('old Chief stream did not start'))])
  assert.ok(host.rt.runningJobs(chiefSid).some(j => j.id === jobAId))

  // 2. Start stop-room-work pausing at stopMemberWork resolveAgent(chiefSid).
  armChiefResolve = true
  const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([atStopMemberResolve.promise, delay(6000).then(() => assert.fail('stop did not reach stopMemberWork resolveAgent(chiefSid)'))])

  // 3. Let old round exit, send C to start real jobC and finish C's round.
  releaseOldChiefStream.resolve()
  const chiefAgent = host.root.get('agents').get(chiefSid)
  const { agent: roomAgent } = await host.root.sessionController.resolveAgent(sid)
  await settle(() => chiefAgent.status === 'idle' && roomAgent.status === 'idle' && !host.rt.roomActive(room.id), 8000, 'old round did not exit')

  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${chief.name} ${markerC}` })).body, { ok: true, value: true })
  await settle(() => sawNew && chiefAgent.status === 'idle' && roomAgent.status === 'idle' && !host.rt.roomActive(room.id), 10000, 'new round C did not finish')

  // 4. Hold Chief in maintenance and settle BOTH jobA and jobC so both real tool-jobs notices queue in inbox.
  const chiefMaint = chiefAgent.runMaintenance(() => {
    atChiefMaint.resolve()
    return releaseChiefMaint.promise
  })
  await Promise.race([atChiefMaint.promise, delay(5000).then(() => assert.fail('Chief maintenance did not start'))])
  jobADone.resolve({ status: 'completed', result: 'old-job-a-output' })
  jobCDone.resolve({ status: 'completed', result: 'new-job-c-output' })
  const inboxNotices = () => [...(chiefAgent.inbox.nextStep ?? []), ...(chiefAgent.inbox.nextTurn ?? [])].filter(m => m?.source?.kind === 'tool-jobs')
  await settle(() => (
    inboxNotices().some(m => textOf(m).includes(jobAId))
    && inboxNotices().some(m => textOf(m).includes(jobCId))
  ), 6000, 'both real tool-jobs notices did not queue in Chief inbox')

  // 5. Release old stop: MUST remove jobA notice, flush removal to disk before returning, and preserve jobC notice.
  releaseStopMemberResolve.resolve()
  assert.deepEqual((await Promise.race([stopPromise, delay(8000).then(() => assert.fail('old stop did not finish'))])).body, { ok: true, value: true })
  assert.equal(inboxNotices().some(m => textOf(m).includes(jobAId)), false, 'old stop must remove queued tool-jobs notice for pre-stop job A')
  assert.equal(inboxNotices().some(m => textOf(m).includes(jobCId)), true, 'old stop must preserve queued tool-jobs notice for post-stop job C')

  // 5b. Immediately snapshot crash disk BEFORE releasing maintenance or calling any extra flush:
  // restarting from this exact cut point and waking Chief with a fresh Web message must NOT revive jobA.
  const immediateCutDisk = host.snapshotCrashDisk()
  const immediateCold = await createRealDshWebHost(t, { baseDir: immediateCutDisk })
  await immediateCold.rt.load()
  const { agent: coldChiefAgent } = await immediateCold.root.sessionController.resolveAgent(chiefSid)
  const coldInboxNotices = [...(coldChiefAgent.inbox.nextStep ?? []), ...(coldChiefAgent.inbox.nextTurn ?? [])].filter(m => m?.source?.kind === 'tool-jobs')
  assert.equal(coldInboxNotices.some(m => textOf(m).includes(jobAId)), false, 'immediate cold snapshot must NOT restore removed pre-stop job A notice')
  assert.equal(coldInboxNotices.some(m => textOf(m).includes(jobCId)), true, 'immediate cold snapshot must preserve post-stop job C notice')
  const wakeMarker = `r44wake-${randomUUID()}`
  assert.deepEqual((await immediateCold.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${chief.name} ${wakeMarker}` })).body, { ok: true, value: true })
  await settle(() => (
    coldChiefAgent.status === 'idle'
    && !immediateCold.rt.roomActive(room.id)
    && coldChiefAgent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.kind === 'tool-jobs' && textOf(e.data).includes(jobCId))
  ), 10000, 'immediate cold host did not process preserved job C notice')
  const coldCutEvents = coldChiefAgent.session.snapshotEvents()
  assert.equal(coldCutEvents.filter(e => e.type === 'user/message' && e.data?.source?.kind === 'tool-jobs' && textOf(e.data).includes(jobAId)).length, 0, 'immediate cold cut must have 0 user/message for pre-stop job A notice')
  assert.equal(coldCutEvents.filter(e => e.type === 'user/message' && e.data?.source?.kind === 'tool-jobs' && textOf(e.data).includes(jobCId)).length, 1, 'immediate cold cut must have 1 user/message for post-stop job C notice')

  // 6. Release maintenance on live host and verify cold witness sees ONLY jobC's notice in transcript (0 for jobA, 1 for jobC).
  releaseChiefMaint.resolve()
  await chiefMaint
  await settle(() => (
    chiefAgent.status === 'idle'
    && chiefAgent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.kind === 'tool-jobs' && textOf(e.data).includes(jobCId))
  ), 8000, 'post-stop job C notice did not land in Chief transcript')

  assert.equal(await host.root.sessions.flush(chiefAgent.session), true)
  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  await witness.rt.load()
  const cEv = await witness.rt.readSessionEvidence(chiefSid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(cEv.status, 'ok')
  const noticesA = cEv.events.filter(e => e.type === 'user/message' && e.data?.source?.kind === 'tool-jobs' && textOf(e.data).includes(jobAId))
  const noticesC = cEv.events.filter(e => e.type === 'user/message' && e.data?.source?.kind === 'tool-jobs' && textOf(e.data).includes(jobCId))
  assert.equal(noticesA.length, 0, 'cold witness must have 0 user/message for pre-stop job A notice')
  assert.equal(noticesC.length, 1, 'cold witness must have 1 user/message for post-stop job C notice')
})

test('PR #3128 R44 P1: pre-stop goal-control resume paused across rt.save() never borrows post-stop stopGen or wakes admin after stop succeeds', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const atResumeSave = Promise.withResolvers()
  const releaseResumeSave = Promise.withResolvers()
  const atCleanup = Promise.withResolvers()
  const releaseCleanup = Promise.withResolvers()
  const atMaint = Promise.withResolvers()
  const releaseMaint = Promise.withResolvers()
  const host = await createRealDshWebHost(t)

  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR44Resume', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R44ResumeStop', members: [chief.id, writer.id], admin: chief.id })).body.value
  const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const liveRoom = host.rt.roomOf(room.id)

  const goalTool = host.rt.teamTools.find(entry => entry.name === 'group_goal')
  assert.ok(goalTool !== undefined)
  assert.match(String(await goalTool.execute(
    {
      action: 'start',
      group: room.name,
      title: 'Ship R44',
      objective: 'Pre-stop resume must not survive newer stop',
      acceptance: 'done',
      stages: [{ title: 'Work', acceptance: 'done', tasks: [{ bot: writer.name, task: 'work' }] }],
    },
    { agent: { id: host.rt.chatOf(chief.id) }, concludeTurn() {} },
  )), /Started\./)
  const goalId = liveRoom.goal.id
  assert.equal((await host.postBot('goal-control', { roomId: room.id, goalId, action: 'pause' })).body.ok, true)
  assert.equal(liveRoom.goal.status, 'paused')

  const { agent: roomAgent } = await host.root.sessionController.resolveAgent(sid)
  await roomAgent.whenIdle()

  const adminDeliveries = []
  const origDeliver = host.rt.deliver
  host.rt.deliver = function (args) {
    if (args.roomId === room.id && args.toId === chief.id && args.role === 'room') {
      adminDeliveries.push(String(args.text ?? ''))
    }
    return origDeliver.call(this, args)
  }

  const origSave = host.rt.save
  let armResumeSave = false
  let heldResumeSave = false
  host.rt.save = async function (...args) {
    if (armResumeSave && !heldResumeSave && new Error().stack.includes('goalControl')) {
      heldResumeSave = true
      const out = await origSave.apply(this, args)
      atResumeSave.resolve()
      await releaseResumeSave.promise
      return out
    }
    return origSave.apply(this, args)
  }

  const origResolveAgent = host.rt.resolveAgent
  let heldCleanup = false
  host.rt.resolveAgent = async function (requested, ...args) {
    if (requested === sid && !heldCleanup && new Error().stack.includes('cancelRoomQueues')) {
      heldCleanup = true
      atCleanup.resolve()
      await releaseCleanup.promise
    }
    return origResolveAgent.call(this, requested, ...args)
  }
  t.after(() => {
    releaseResumeSave.resolve()
    releaseCleanup.resolve()
    releaseMaint.resolve()
    host.rt.deliver = origDeliver
    host.rt.save = origSave
    host.rt.resolveAgent = origResolveAgent
  })

  // Hold roomAgent in maintenance so any queued relay stays observable in inbox until stop returns.
  const maint = roomAgent.runMaintenance(() => { atMaint.resolve(); return releaseMaint.promise })
  await Promise.race([atMaint.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])

  // 1. Start pre-stop `goal-control` resume and pause right across its `rt.save()`.
  armResumeSave = true
  const resumePromise = host.postBot('goal-control', { roomId: room.id, goalId, action: 'resume' })
  await Promise.race([atResumeSave.promise, delay(6000).then(() => assert.fail('resume did not reach rt.save'))])

  // 2. User presses Stop AFTER resume was accepted; hold stop at cancelRoomQueues.
  const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([atCleanup.promise, delay(6000).then(() => assert.fail('stop did not reach cancelRoomQueues'))])
  assert.equal(liveRoom.goal.idle, true, 'stop must park the goal synchronously at stop entry')

  // 3. Resume's save returns while stop is in flight; resume must NOT borrow post-stop stopGen or enqueue.
  releaseResumeSave.resolve()
  assert.equal((await Promise.race([resumePromise, delay(6000).then(() => assert.fail('resume did not return'))])).body.ok, true)

  // 4. Finish stop and release maintenance: admin must NOT be woken and room must have 0 `[Goal resumed]` user/message.
  releaseCleanup.resolve()
  assert.equal((await Promise.race([stopPromise, delay(6000).then(() => assert.fail('stop did not return'))])).body.ok, true)
  assert.equal(roomAgent.inbox.nextTurn.some(m => m?.source?.role === 'goal' && m?.source?.goal === 'resume'), false, 'stale pre-stop resume must NOT remain in room inbox after stop')

  releaseMaint.resolve()
  await maint
  await settle(() => roomAgent.status === 'idle' && !host.rt.roomActive(room.id), 6000, 'room did not settle')
  await delay(150)

  assert.equal(liveRoom.goal.idle, true, 'goal must remain parked after stop')
  assert.equal(roomAgent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.role === 'goal' && e.data?.source?.goal === 'resume').length, 0, 'pre-stop resume must land 0 user/message in room transcript')
  assert.equal(adminDeliveries.length, 0, 'admin must NOT be woken by pre-stop resume after stop succeeded')

  assert.equal(await host.root.sessions.flush(roomAgent.session), true)
  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  await witness.rt.load()
  const wEv = await witness.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(wEv.status, 'ok')
  assert.equal(wEv.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'goal' && e.data?.source?.goal === 'resume').length, 0, 'cold witness must have 0 resume user/message')
  assert.equal(witness.rt.roomOf(room.id)?.goal?.idle, true, 'cold witness must keep goal parked')
})

test('PR #3128 R45 P1: stop-room-work flushes cancelled room goal resume before ACK so immediate cold restart + goal reactivation cannot revive it, and fails explicitly if flush returns false', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  for (const mode of ['durable-immediate-cut', 'flush-returns-false']) {
    const atMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const host = await createRealDshWebHost(t)

    const st = (await host.postBot('state', {})).body.value
    const chief = st.bots.find(b => b.id === st.mainBotId)
    const writer = (await host.postBot('create-bot', { name: `WriterR45${mode}`, role: 'Writer' })).body.value
    const room = (await host.postBot('create-room', { name: `R45ColdGoal${mode}`, members: [chief.id, writer.id], admin: chief.id })).body.value
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const liveRoom = host.rt.roomOf(room.id)

    const goalTool = host.rt.teamTools.find(entry => entry.name === 'group_goal')
    assert.ok(goalTool !== undefined)
    assert.match(String(await goalTool.execute(
      {
        action: 'start',
        group: room.name,
        title: `Ship R45 ${mode}`,
        objective: 'Flush cancelled room goal relay before stop ACK',
        acceptance: 'done',
        stages: [{ title: 'Work', acceptance: 'done', tasks: [{ bot: writer.name, task: 'work' }] }],
      },
      { agent: { id: host.rt.chatOf(chief.id) }, concludeTurn() {} },
    )), /Started\./)
    const goalId = liveRoom.goal.id
    assert.equal((await host.postBot('goal-control', { roomId: room.id, goalId, action: 'pause' })).body.ok, true)

    const { agent: roomAgent } = await host.root.sessionController.resolveAgent(sid)
    await roomAgent.whenIdle()

    // Hold roomAgent in maintenance so the pre-stop goal resume queues and flushes to disk without executing.
    const maint = roomAgent.runMaintenance(() => { atMaint.resolve(); return releaseMaint.promise })
    t.after(() => releaseMaint.resolve())
    await Promise.race([atMaint.promise, delay(5000).then(() => assert.fail(`${mode}: maintenance did not start`))])

    assert.equal((await host.postBot('goal-control', { roomId: room.id, goalId, action: 'resume' })).body.ok, true)
    const oldResume = roomAgent.inbox.nextTurn.find(m => m?.source?.role === 'goal' && m?.source?.goal === 'resume')
    assert.ok(oldResume !== undefined, `${mode}: pre-stop resume must be queued in room inbox`)
    const oldResumeId = oldResume.id
    const oldExchangeId = oldResume.source.exchangeId

    if (mode === 'flush-returns-false') {
      const origFlush = host.root.sessions.flush.bind(host.root.sessions)
      let tripped = false
      host.root.sessions.flush = async function (session, ...args) {
        if (!tripped && session?.id === sid) {
          tripped = true
          return false
        }
        return origFlush(session, ...args)
      }
      t.after(() => { host.root.sessions.flush = origFlush })
      const stopRes = await host.postBot('stop-room-work', { roomId: room.id })
      assert.equal(tripped, true, 'room session flush must have been invoked for removed relay')
      assert.equal(stopRes.body.ok, false, 'stop-room-work must fail explicitly when room inbox flush returns false')
      releaseMaint.resolve()
      await maint
      continue
    }

    // Stop room work; removal of oldResume MUST flush to disk before ACK.
    const stopRes = await host.postBot('stop-room-work', { roomId: room.id })
    assert.equal(stopRes.body.ok, true, 'stop-room-work must succeed')
    assert.equal(roomAgent.inbox.nextTurn.some(m => m.id === oldResumeId), false, 'live inbox must have removed old resume')

    // IMMEDIATELY snapshot crash disk BEFORE releasing maintenance or calling any extra flush.
    const immediateDisk = host.snapshotCrashDisk()
    releaseMaint.resolve()
    await maint

    // Independent cold Host: re-activate the exact same goal (holding the new resume at resolveAgent)
    // and send a normal Web message; oldResume MUST NOT exist in cold inbox, transcript, or admin deliveries.
    const cold = await createRealDshWebHost(t, { baseDir: immediateDisk })
    await cold.rt.load()
    assert.equal(cold.rt.roomOf(room.id)?.goal?.idle, true, 'cold host must retain goal.idle=true')

    const { agent: coldRoomAgent } = await cold.root.sessionController.resolveAgent(sid)
    assert.equal(
      [...(coldRoomAgent.inbox.nextStep ?? []), ...(coldRoomAgent.inbox.nextTurn ?? [])].some(m => m.id === oldResumeId || m?.source?.exchangeId === oldExchangeId),
      false,
      'immediate cold restart must NOT restore cancelled goal resume in room inbox',
    )

    const coldAdminDeliveries = []
    const origColdDeliver = cold.rt.deliver
    cold.rt.deliver = function (args) {
      if (args.roomId === room.id && args.toId === chief.id && args.role === 'room') {
        coldAdminDeliveries.push(String(args.text ?? ''))
      }
      return origColdDeliver.call(this, args)
    }
    const atNewResumeResolve = Promise.withResolvers()
    const releaseNewResumeResolve = Promise.withResolvers()
    const origColdResolve = cold.rt.resolveAgent
    let armNewResume = false
    let heldNewResume = false
    cold.rt.resolveAgent = async function (requested, ...args) {
      if (armNewResume && requested === sid && !heldNewResume && new Error().stack.includes('queueGoalRelay')) {
        heldNewResume = true
        atNewResumeResolve.resolve()
        await releaseNewResumeResolve.promise
      }
      return origColdResolve.call(this, requested, ...args)
    }
    t.after(() => {
      releaseNewResumeResolve.resolve()
      cold.rt.deliver = origColdDeliver
      cold.rt.resolveAgent = origColdResolve
    })

    assert.equal((await cold.postBot('goal-control', { roomId: room.id, goalId, action: 'pause' })).body.ok, true)
    armNewResume = true
    const newResumePromise = cold.postBot('goal-control', { roomId: room.id, goalId, action: 'resume' })
    await Promise.race([atNewResumeResolve.promise, delay(6000).then(() => assert.fail('new resume did not reach queueGoalRelay resolveAgent'))])

    // Send a normal Web message addressed only to Writer; oldResume must NOT revive or wake Chief (admin).
    const freshMarker = `r45fresh-${randomUUID()}`
    assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${writer.name} ${freshMarker}` })).body, { ok: true, value: true })
    await settle(() => (
      coldRoomAgent.status === 'idle'
      && !cold.rt.roomActive(room.id)
      && coldRoomAgent.session.snapshotEvents().some(e => e.type === 'user/message' && textOf(e.data).includes(freshMarker))
    ), 10000, 'cold fresh message did not settle')

    const coldRoomEvents = coldRoomAgent.session.snapshotEvents()
    assert.equal(
      coldRoomEvents.filter(e => e.type === 'user/message' && (e.data?.id === oldResumeId || e.data?.source?.exchangeId === oldExchangeId)).length,
      0,
      'old cancelled goal resume must have 0 user/message in cold room transcript',
    )
    assert.equal(
      coldAdminDeliveries.filter(txt => txt.includes('The user resumed the goal. Take the next step now.')).length,
      0,
      'old cancelled goal resume must NOT wake admin in cold host',
    )

    releaseNewResumeResolve.resolve()
    assert.equal((await Promise.race([newResumePromise, delay(6000).then(() => assert.fail('new resume did not finish'))])).body.ok, true)
  }
})

test('PR #3128 R46 P1-1: stop retry after JSONL EIO or false flush and overlapping stop during hung room flush wait for durable inbox removal before ACK', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const assertColdResumeGone = async (diskDir, roomId, sid, goalId, chiefId, writerName, oldResumeId, oldExchangeId, label) => {
    const cold = await createRealDshWebHost(t, { baseDir: diskDir })
    await cold.rt.load()
    assert.equal(cold.rt.roomOf(roomId)?.goal?.idle, true, `${label}: cold host must retain goal.idle=true`)

    const { agent: coldRoomAgent } = await cold.root.sessionController.resolveAgent(sid)
    assert.equal(
      [...(coldRoomAgent.inbox.nextStep ?? []), ...(coldRoomAgent.inbox.nextTurn ?? [])].some(m => m.id === oldResumeId || m?.source?.exchangeId === oldExchangeId),
      false,
      `${label}: immediate cold restart must NOT restore cancelled goal resume in room inbox`,
    )

    const coldAdminDeliveries = []
    const origColdDeliver = cold.rt.deliver
    cold.rt.deliver = function (args) {
      if (args.roomId === roomId && args.toId === chiefId && args.role === 'room') {
        coldAdminDeliveries.push(String(args.text ?? ''))
      }
      return origColdDeliver.call(this, args)
    }
    const atNewResumeResolve = Promise.withResolvers()
    const releaseNewResumeResolve = Promise.withResolvers()
    const origColdResolve = cold.rt.resolveAgent
    let armNewResume = false
    let heldNewResume = false
    cold.rt.resolveAgent = async function (requested, ...args) {
      if (armNewResume && requested === sid && !heldNewResume && new Error().stack.includes('queueGoalRelay')) {
        heldNewResume = true
        atNewResumeResolve.resolve()
        await releaseNewResumeResolve.promise
      }
      return origColdResolve.call(this, requested, ...args)
    }
    t.after(() => {
      releaseNewResumeResolve.resolve()
      cold.rt.deliver = origColdDeliver
      cold.rt.resolveAgent = origColdResolve
    })

    assert.equal((await cold.postBot('goal-control', { roomId, goalId, action: 'pause' })).body.ok, true)
    armNewResume = true
    const newResumePromise = cold.postBot('goal-control', { roomId, goalId, action: 'resume' })
    await Promise.race([atNewResumeResolve.promise, delay(6000).then(() => assert.fail(`${label}: new resume did not reach queueGoalRelay resolveAgent`))])

    const freshMarker = `r46p11fresh-${randomUUID()}`
    assert.deepEqual((await cold.postBot('send', { sessionId: roomId, requestId: randomUUID(), text: `@${writerName} ${freshMarker}` })).body, { ok: true, value: true })
    await settle(() => (
      coldRoomAgent.status === 'idle'
      && !cold.rt.roomActive(roomId)
      && coldRoomAgent.session.snapshotEvents().some(e => e.type === 'user/message' && textOf(e.data).includes(freshMarker))
    ), 10000, `${label}: cold fresh message did not settle`)

    const coldRoomEvents = coldRoomAgent.session.snapshotEvents()
    assert.equal(
      coldRoomEvents.filter(e => e.type === 'user/message' && (e.data?.id === oldResumeId || e.data?.source?.exchangeId === oldExchangeId)).length,
      0,
      `${label}: old cancelled goal resume must have 0 user/message in cold room transcript`,
    )
    assert.equal(
      coldAdminDeliveries.filter(txt => txt.includes('The user resumed the goal. Take the next step now.')).length,
      0,
      `${label}: old cancelled goal resume must NOT wake admin in cold host`,
    )
    releaseNewResumeResolve.resolve()
    assert.equal((await Promise.race([newResumePromise, delay(6000).then(() => assert.fail(`${label}: new resume did not finish`))])).body.ok, true)
  }

  for (const mode of ['eio-retry', 'false-retry', 'overlap-hang']) {
    const atMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const host = await createRealDshWebHost(t)

    const st = (await host.postBot('state', {})).body.value
    const chief = st.bots.find(b => b.id === st.mainBotId)
    const writer = (await host.postBot('create-bot', { name: `WriterR46P11${mode}`, role: 'Writer' })).body.value
    const room = (await host.postBot('create-room', { name: `R46P11Room${mode}`, members: [chief.id, writer.id], admin: chief.id })).body.value
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const liveRoom = host.rt.roomOf(room.id)

    const goalTool = host.rt.teamTools.find(entry => entry.name === 'group_goal')
    assert.ok(goalTool !== undefined)
    assert.match(String(await goalTool.execute(
      {
        action: 'start',
        group: room.name,
        title: `Ship R46 P1-1 ${mode}`,
        objective: 'Ensure stop retry and overlap wait for durable room inbox flush',
        acceptance: 'done',
        stages: [{ title: 'Work', acceptance: 'done', tasks: [{ bot: writer.name, task: 'work' }] }],
      },
      { agent: { id: host.rt.chatOf(chief.id) }, concludeTurn() {} },
    )), /Started\./)
    const goalId = liveRoom.goal.id
    assert.equal((await host.postBot('goal-control', { roomId: room.id, goalId, action: 'pause' })).body.ok, true)

    const { agent: roomAgent } = await host.root.sessionController.resolveAgent(sid)
    await roomAgent.whenIdle()

    const maint = roomAgent.runMaintenance(() => { atMaint.resolve(); return releaseMaint.promise })
    t.after(() => releaseMaint.resolve())
    await Promise.race([atMaint.promise, delay(5000).then(() => assert.fail(`${mode}: maintenance did not start`))])

    assert.equal((await host.postBot('goal-control', { roomId: room.id, goalId, action: 'resume' })).body.ok, true)
    const oldResume = roomAgent.inbox.nextTurn.find(m => m?.source?.role === 'goal' && m?.source?.goal === 'resume')
    assert.ok(oldResume !== undefined, `${mode}: pre-stop resume must be queued in room inbox`)
    const oldResumeId = oldResume.id
    const oldExchangeId = oldResume.source.exchangeId

    // Confirm oldResume is already durably on disk BEFORE stop starts.
    assert.equal(await host.root.sessions.flush(roomAgent.session), true)
    {
      const preWitness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
      const { agent: preAgent } = await preWitness.root.sessionController.resolveAgent(sid)
      assert.equal(preAgent.inbox.nextTurn.some(m => m.id === oldResumeId), true, `${mode}: pre-stop disk snapshot must contain old resume`)
    }

    if (mode === 'eio-retry') {
      const realOpen = fsPromises.open
      let eioCount = 0
      fsPromises.open = async function (path, flags, ...rest) {
        if (
          eioCount === 0
          && flags === 'a'
          && typeof path === 'string'
          && path.startsWith(host.baseDir + sep)
          && path.includes(sid)
          && path.includes('.jsonl')
        ) {
          eioCount += 1
          throw Object.assign(new Error('R46 P1-1 single-shot room JSONL append EIO'), { code: 'EIO' })
        }
        return realOpen.call(this, path, flags, ...rest)
      }
      syncBuiltinESMExports()
      t.after(() => {
        fsPromises.open = realOpen
        syncBuiltinESMExports()
      })

      const stop1 = await host.postBot('stop-room-work', { roomId: room.id })
      assert.equal(eioCount, 1, 'eio-retry: single-shot JSONL EIO must fire once')
      assert.equal(stop1.body.ok, false, 'eio-retry: first stop must fail explicitly on JSONL EIO')

      const stop2 = await host.postBot('stop-room-work', { roomId: room.id })
      assert.equal(stop2.body.ok, true, 'eio-retry: retry stop must retry flush and succeed')
      assert.equal(eioCount, 1, 'eio-retry: fault must only have fired once')

      const immediateDisk = host.snapshotCrashDisk()
      releaseMaint.resolve()
      await maint
      await assertColdResumeGone(immediateDisk, room.id, sid, goalId, chief.id, writer.name, oldResumeId, oldExchangeId, mode)
    } else if (mode === 'false-retry') {
      const origFlush = host.root.sessions.flush.bind(host.root.sessions)
      let flushCalls = 0
      host.root.sessions.flush = async function (session, ...args) {
        if (session?.id === sid) {
          flushCalls += 1
          if (flushCalls === 1) return false
        }
        return origFlush(session, ...args)
      }
      t.after(() => { host.root.sessions.flush = origFlush })

      const stop1 = await host.postBot('stop-room-work', { roomId: room.id })
      assert.equal(stop1.body.ok, false, 'false-retry: first stop must fail when flush returns false')
      assert.equal(flushCalls, 1)

      const stop2 = await host.postBot('stop-room-work', { roomId: room.id })
      assert.equal(stop2.body.ok, true, 'false-retry: retry stop must re-flush and succeed')
      assert.equal(flushCalls, 2, 'false-retry: retry stop must invoke a second flush')

      const immediateDisk = host.snapshotCrashDisk()
      releaseMaint.resolve()
      await maint
      await assertColdResumeGone(immediateDisk, room.id, sid, goalId, chief.id, writer.name, oldResumeId, oldExchangeId, mode)
    } else {
      const origFlush = host.root.sessions.flush.bind(host.root.sessions)
      const atFlush = Promise.withResolvers()
      const releaseFlush = Promise.withResolvers()
      let flushCalls = 0
      host.root.sessions.flush = async function (session, ...args) {
        if (session?.id === sid) {
          flushCalls += 1
          if (flushCalls === 1) {
            atFlush.resolve()
            await releaseFlush.promise
          }
        }
        return origFlush(session, ...args)
      }
      t.after(() => {
        releaseFlush.resolve()
        host.root.sessions.flush = origFlush
      })

      const stop1Promise = host.postBot('stop-room-work', { roomId: room.id })
      await Promise.race([atFlush.promise, delay(6000).then(() => assert.fail('overlap-hang: first stop did not reach flush'))])

      let stop2Settled = false
      const stop2Promise = host.postBot('stop-room-work', { roomId: room.id }).then((res) => {
        stop2Settled = true
        return res
      })
      await delay(200)
      assert.equal(stop2Settled, false, 'overlap-hang: overlapping stop must wait for in-flight room inbox flush')
      assert.equal(flushCalls, 1, 'overlap-hang: overlapping stop must join the single in-flight flush')

      releaseFlush.resolve()
      const [stop1, stop2] = await Promise.all([stop1Promise, stop2Promise])
      assert.equal(stop1.body.ok, true, 'overlap-hang: first stop must succeed once flush completes')
      assert.equal(stop2.body.ok, true, 'overlap-hang: overlapping stop must succeed once flush completes')
      assert.equal(flushCalls, 1, 'overlap-hang: total room flushes must remain 1')

      const immediateDisk = host.snapshotCrashDisk()
      releaseMaint.resolve()
      await maint
      await assertColdResumeGone(immediateDisk, room.id, sid, goalId, chief.id, writer.name, oldResumeId, oldExchangeId, mode)
    }
  }
})

test('PR #3128 R46 P1-2: goal park durability tracks unconfirmed state.json saves across stop retry, overlapping stop, direct member stop, and post-stop user wake', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const verifyColdGoalParked = async (diskDir, roomId, chiefId, label) => {
    const cold = await createRealDshWebHost(t, { baseDir: diskDir })
    await cold.rt.load()
    const coldRoom = cold.rt.roomOf(roomId)
    assert.equal(coldRoom?.goal?.status, 'active', `${label}: cold goal must remain active`)
    assert.equal(coldRoom?.goal?.idle, true, `${label}: cold goal must be durably parked (idle=true)`)

    const adminChecks = []
    const origDeliver = cold.rt.deliver
    cold.rt.deliver = function (args) {
      if (args.roomId === roomId && args.toId === chiefId) adminChecks.push(args)
      return origDeliver.call(this, args)
    }
    t.after(() => { cold.rt.deliver = origDeliver })

    await cold.rt.goalSettled(coldRoom)
    const { agent: coldRoomAgent } = await cold.root.sessionController.resolveAgent(cold.rt.sessionOfRoom(coldRoom))
    await coldRoomAgent.whenIdle()
    await delay(150)
    assert.equal(adminChecks.length, 0, `${label}: goalSettled on cold parked goal must NOT wake admin`)
  }

  for (const mode of ['state-eio-retry', 'state-overlap-hang', 'direct-member-eio-retry', 'late-stop-never-reparks']) {
    const host = await createRealDshWebHost(t)
    const st = (await host.postBot('state', {})).body.value
    const chief = st.bots.find(b => b.id === st.mainBotId)
    const writer = (await host.postBot('create-bot', { name: `WriterR46P12${mode}`, role: 'Writer' })).body.value
    const room = (await host.postBot('create-room', { name: `R46P12Room${mode}`, members: [chief.id, writer.id], admin: chief.id })).body.value
    const liveRoom = host.rt.roomOf(room.id)

    const goalTool = host.rt.teamTools.find(entry => entry.name === 'group_goal')
    assert.ok(goalTool !== undefined)
    assert.match(String(await goalTool.execute(
      {
        action: 'start',
        group: room.name,
        title: `Ship R46 P1-2 ${mode}`,
        objective: 'Persist goal idle park durably across retry and overlap',
        acceptance: 'done',
        stages: [{ title: 'Work', acceptance: 'done', tasks: [{ bot: writer.name, task: 'work' }] }],
      },
      { agent: { id: host.rt.chatOf(chief.id) }, concludeTurn() {} },
    )), /Started\./)
    assert.equal(liveRoom.goal.status, 'active')
    assert.equal(liveRoom.goal.idle, undefined)

    const realWriteFile = fsPromises.writeFile
    const isStateTmpWrite = (p, data) => typeof p === 'string'
      && p.startsWith(join(host.baseDir, 'bot-home') + sep)
      && p.includes('state.json')
      && /"idle"\s*:\s*true/.test(String(data ?? ''))

    if (mode === 'state-eio-retry' || mode === 'direct-member-eio-retry') {
      let eioCount = 0
      fsPromises.writeFile = async function (path, data, ...rest) {
        if (eioCount === 0 && isStateTmpWrite(path, data)) {
          eioCount += 1
          throw Object.assign(new Error(`R46 P1-2 ${mode} single-shot state.json tmp EIO`), { code: 'EIO' })
        }
        return realWriteFile.call(this, path, data, ...rest)
      }
      syncBuiltinESMExports()
      t.after(() => {
        fsPromises.writeFile = realWriteFile
        syncBuiltinESMExports()
      })

      const callStop = () => (
        mode === 'direct-member-eio-retry'
          ? host.postBot('stop-member-work', { roomId: room.id, botId: writer.id })
          : host.postBot('stop-room-work', { roomId: room.id })
      )

      const stop1 = await callStop()
      assert.equal(eioCount, 1, `${mode}: state.json tmp EIO must fire once`)
      assert.equal(stop1.body.ok, false, `${mode}: first stop must fail explicitly when state.json save fails`)

      const stop2 = await callStop()
      assert.equal(stop2.body.ok, true, `${mode}: retry stop must re-persist goal.idle=true and succeed`)
      assert.equal(eioCount, 1, `${mode}: fault must only have fired once`)

      await verifyColdGoalParked(host.snapshotCrashDisk(), room.id, chief.id, mode)
    } else if (mode === 'state-overlap-hang') {
      const atWrite = Promise.withResolvers()
      const releaseWrite = Promise.withResolvers()
      let writes = 0
      fsPromises.writeFile = async function (path, data, ...rest) {
        if (isStateTmpWrite(path, data)) {
          writes += 1
          if (writes === 1) {
            atWrite.resolve()
            await releaseWrite.promise
          }
        }
        return realWriteFile.call(this, path, data, ...rest)
      }
      syncBuiltinESMExports()
      t.after(() => {
        releaseWrite.resolve()
        fsPromises.writeFile = realWriteFile
        syncBuiltinESMExports()
      })

      const stop1Promise = host.postBot('stop-room-work', { roomId: room.id })
      await Promise.race([atWrite.promise, delay(6000).then(() => assert.fail('state-overlap-hang: first stop did not reach state.json write'))])

      let stop2Settled = false
      const stop2Promise = host.postBot('stop-room-work', { roomId: room.id }).then((res) => {
        stop2Settled = true
        return res
      })
      await delay(200)
      assert.equal(stop2Settled, false, 'state-overlap-hang: overlapping stop must wait for in-flight goal park save')
      assert.equal(writes, 1, 'state-overlap-hang: overlapping stop must join the single in-flight save')

      releaseWrite.resolve()
      const [stop1, stop2] = await Promise.all([stop1Promise, stop2Promise])
      assert.equal(stop1.body.ok, true, 'state-overlap-hang: first stop must succeed after save completes')
      assert.equal(stop2.body.ok, true, 'state-overlap-hang: overlapping stop must succeed after save completes')

      await verifyColdGoalParked(host.snapshotCrashDisk(), room.id, chief.id, mode)
    } else {
      // Hold Stop #1 in cancelRoomQueues after its goal park save fails with EIO, wake the goal via a
      // fresh post-stop user message while Stop #1 is still in flight, then let Stop #1 finish and
      // confirm it never re-parks the woken goal in memory or on disk.
      const sid = host.rt.sessionOfRoom(liveRoom)
      const atCancelQueues = Promise.withResolvers()
      const releaseCancelQueues = Promise.withResolvers()
      const origResolve = host.rt.resolveAgent
      let heldResolve = false
      host.rt.resolveAgent = async function (requested, ...args) {
        if (!heldResolve && requested === sid && new Error().stack.includes('cancelRoomQueues')) {
          heldResolve = true
          atCancelQueues.resolve()
          await releaseCancelQueues.promise
        }
        return origResolve.call(this, requested, ...args)
      }
      let eioCount = 0
      fsPromises.writeFile = async function (path, data, ...rest) {
        if (eioCount === 0 && isStateTmpWrite(path, data)) {
          eioCount += 1
          throw Object.assign(new Error('R46 P1-2 late-stop single-shot state.json tmp EIO'), { code: 'EIO' })
        }
        return realWriteFile.call(this, path, data, ...rest)
      }
      syncBuiltinESMExports()
      t.after(() => {
        releaseCancelQueues.resolve()
        host.rt.resolveAgent = origResolve
        fsPromises.writeFile = realWriteFile
        syncBuiltinESMExports()
      })

      // Hold Writer's post-stop turn so the room stays active and goalDrive does not auto-park after 2 synthetic replies.
      const writerEntered = Promise.withResolvers()
      const releaseWriter = Promise.withResolvers()
      const offWriterStream = host.root.on('llm/stream', (options, next) => {
        const origSid = host.rt.originalSessionId?.(options) ?? options.sessionId
        if (origSid !== sid && origSid === liveRoom.sessions[writer.id]) {
          return (async function* () {
            writerEntered.resolve()
            await releaseWriter.promise
            yield { type: 'text-delta', text: 'writer-done' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        }
        return next()
      }, { prepend: true })
      t.after(() => {
        releaseWriter.resolve()
        offWriterStream()
      })

      const stop1Promise = host.postBot('stop-room-work', { roomId: room.id })
      await Promise.race([atCancelQueues.promise, delay(6000).then(() => assert.fail('late-stop: stop1 did not reach cancelRoomQueues'))])
      assert.equal(liveRoom.goal.idle, true, 'late-stop: stop1 must park goal synchronously')

      // Post-stop user message wakes the goal while stop1 is still in flight (and its earlier park save failed).
      const wakeMarker = `r46wake-${randomUUID()}`
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${writer.name} ${wakeMarker}` })).body, { ok: true, value: true })
      await settle(() => liveRoom.goal.idle === undefined, 6000, 'late-stop: post-stop user message did not wake goal while stop1 was held')
      await Promise.race([writerEntered.promise, delay(6000).then(() => assert.fail('late-stop: post-stop writer turn did not start'))])

      releaseCancelQueues.resolve()
      const stop1Res = await stop1Promise
      assert.equal(stop1Res.body.ok, false, 'late-stop: stop1 must still surface its own failed state.json save')
      await host.rt.save({ required: true })

      assert.equal(liveRoom.goal.idle, undefined, 'late-stop: finishing old stop must NEVER re-park a woken goal')
      const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
      await cold.rt.load()
      assert.equal(cold.rt.roomOf(room.id)?.goal?.idle, undefined, 'late-stop: cold host must preserve woken goal')

      releaseWriter.resolve()
      await settle(() => !host.rt.roomActive(room.id), 8000, 'late-stop: room did not settle')
    }
  }
})

test('PR #3128 R47 P1: active member native cancel marks inbox dirty so room/member stop, retry, and overlap flush cleared tool-jobs notices before ACK', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { LocalJobRegistry } = await import('@deepseek-ai/dsh-jobs-local')
  assert.ok(LocalJobRegistry)

  for (const mode of ['room-stop-hang', 'member-stop-hang', 'room-stop-eio-retry', 'member-stop-overlap']) {
    const host = await createRealDshWebHost(t, { withJobs: true })
    const st = (await host.postBot('state', {})).body.value
    const chief = st.bots.find(b => b.id === st.mainBotId)
    const writer = (await host.postBot('create-bot', { name: `WriterR47${mode}`, role: 'Writer' })).body.value
    const room = (await host.postBot('create-room', { name: `R47MemberCancel${mode}`, members: [chief.id, writer.id], admin: chief.id })).body.value
    const liveRoom = host.rt.roomOf(room.id)
    const roomSid = host.rt.sessionOfRoom(liveRoom)

    const writerTurnEntered = Promise.withResolvers()
    const releaseWriterTurn = Promise.withResolvers()
    let holdWriterOnce = true
    const offStream = host.root.on('llm/stream', (options, next) => {
      const origSid = host.rt.originalSessionId?.(options) ?? options.sessionId
      if (holdWriterOnce && origSid !== roomSid && origSid === liveRoom.sessions[writer.id]) {
        holdWriterOnce = false
        return (async function* () {
          writerTurnEntered.resolve()
          await releaseWriterTurn.promise
          yield { type: 'text-delta', text: 'aborted' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      return next()
    }, { prepend: true })
    t.after(() => {
      releaseWriterTurn.resolve()
      offStream()
    })

    // Start a real group turn on Writer and pause mid-turn.
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${writer.name} start work ${mode}` })).body, { ok: true, value: true })
    await Promise.race([writerTurnEntered.promise, delay(8000).then(() => assert.fail(`${mode}: writer turn did not start`))])
    const writerSid = liveRoom.sessions[writer.id]
    assert.ok(writerSid)
    const writerAgent = host.root.get('agents').get(writerSid)
    assert.ok(writerAgent && writerAgent.status === 'running')

    // Complete a real in-memory job on writerSid so @deepseek-ai/dsh-tool-jobs enqueues a real
    // `tool-jobs` notice into writerAgent.inbox while Writer is still mid-turn!
    const jobs = host.root.get('jobs')
    const jobMarker = `r47job-${mode}-${randomUUID()}`
    const jobDone = Promise.withResolvers()
    jobs.start({
      owner: writerSid,
      kind: 'bash',
      label: jobMarker,
      run: () => ({ done: jobDone.promise, cancel: () => jobDone.resolve({ status: 'killed' }) }),
    })
    jobDone.resolve({ status: 'completed', summary: `Finished ${jobMarker}` })

    await settle(() => (
      [...(writerAgent.inbox.nextStep ?? []), ...(writerAgent.inbox.nextTurn ?? [])].some(m => m?.source?.kind === 'tool-jobs' && textOf(m).includes(jobMarker))
    ), 5000, `${mode}: real tool-jobs notice was not enqueued on running member`)

    // Flush before stop and verify via an independent cold Host that the notice is durably on disk.
    assert.equal(await host.root.sessions.flush(writerAgent.session), true)
    {
      const preCold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withJobs: true })
      const { agent: preWriter } = await preCold.root.sessionController.resolveAgent(writerSid)
      const preHits = [...(preWriter.inbox.nextStep ?? []), ...(preWriter.inbox.nextTurn ?? [])]
        .filter(m => m?.source?.kind === 'tool-jobs' && textOf(m).includes(jobMarker))
      assert.equal(preHits.length, 1, `${mode}: pre-stop disk snapshot must have exactly 1 tool-jobs notice`)
    }

    const realOpen = fsPromises.open
    const isWriterJsonlAppend = (p, flags) => (
      flags === 'a'
      && typeof p === 'string'
      && p.startsWith(host.baseDir + sep)
      && p.includes(writerSid)
      && p.includes('.jsonl')
    )

    if (mode === 'room-stop-hang' || mode === 'member-stop-hang' || mode === 'member-stop-overlap') {
      const atAppend = Promise.withResolvers()
      const releaseAppend = Promise.withResolvers()
      let appendHits = 0
      fsPromises.open = async function (path, flags, ...rest) {
        if (isWriterJsonlAppend(path, flags)) {
          appendHits += 1
          if (appendHits === 1) {
            atAppend.resolve()
            await releaseAppend.promise
          }
        }
        return realOpen.call(this, path, flags, ...rest)
      }
      syncBuiltinESMExports()
      t.after(() => {
        releaseAppend.resolve()
        fsPromises.open = realOpen
        syncBuiltinESMExports()
      })

      let stop1Settled = false
      const stop1Promise = (
        mode === 'room-stop-hang'
          ? host.postBot('stop-room-work', { roomId: room.id })
          : host.postBot('stop-member-work', { roomId: room.id, botId: writer.id })
      ).then((res) => {
        stop1Settled = true
        return res
      })

      await Promise.race([atAppend.promise, delay(6000).then(() => assert.fail(`${mode}: member JSONL append did not start`))])
      await delay(150)
      assert.equal(stop1Settled, false, `${mode}: stop must NOT ACK while member inbox clear JSONL append is hung`)

      let stop2Promise
      let stop2Settled = false
      if (mode === 'member-stop-overlap') {
        stop2Promise = host.postBot('stop-member-work', { roomId: room.id, botId: writer.id }).then((res) => {
          stop2Settled = true
          return res
        })
        await delay(150)
        assert.equal(stop2Settled, false, `${mode}: overlapping stop-member-work must wait for hung member inbox flush`)
      }

      releaseAppend.resolve()
      const stop1 = await stop1Promise
      assert.equal(stop1.body.ok, true, `${mode}: stop1 must succeed after member JSONL append completes`)
      if (stop2Promise !== undefined) {
        const stop2 = await stop2Promise
        assert.equal(stop2.body.ok, true, `${mode}: overlapping stop2 must succeed after member JSONL append completes`)
      }
    } else {
      // room-stop-eio-retry: single-shot EIO on member JSONL append -> stop1 fails, stop2 retries flush and succeeds.
      let eioCount = 0
      fsPromises.open = async function (path, flags, ...rest) {
        if (eioCount === 0 && isWriterJsonlAppend(path, flags)) {
          eioCount += 1
          throw Object.assign(new Error('R47 P1 single-shot member JSONL append EIO'), { code: 'EIO' })
        }
        return realOpen.call(this, path, flags, ...rest)
      }
      syncBuiltinESMExports()
      t.after(() => {
        fsPromises.open = realOpen
        syncBuiltinESMExports()
      })

      const stop1 = await host.postBot('stop-room-work', { roomId: room.id })
      assert.equal(eioCount, 1, 'room-stop-eio-retry: member JSONL EIO must fire once')
      assert.equal(stop1.body.ok, false, 'room-stop-eio-retry: first stop must fail on member JSONL EIO')

      const stop2 = await host.postBot('stop-room-work', { roomId: room.id })
      assert.equal(stop2.body.ok, true, 'room-stop-eio-retry: retry stop must flush member inbox and succeed')
      assert.equal(eioCount, 1, 'room-stop-eio-retry: fault must only have fired once')
    }

    // IMMEDIATELY snapshot crash disk BEFORE releasing old model turn or calling any extra flush.
    const immediateDisk = host.snapshotCrashDisk()
    const cold = await createRealDshWebHost(t, { baseDir: immediateDisk, withJobs: true })
    await cold.rt.load()
    const { agent: coldWriter } = await cold.root.sessionController.resolveAgent(writerSid)
    const coldInboxHits = [...(coldWriter.inbox.nextStep ?? []), ...(coldWriter.inbox.nextTurn ?? [])]
      .filter(m => m?.source?.kind === 'tool-jobs' && textOf(m).includes(jobMarker))
    assert.equal(coldInboxHits.length, 0, `${mode}: immediate cold restart must have 0 stale tool-jobs notice in member inbox`)

    // Wake the same member in cold host with a fresh normal group message; stale job notice must NEVER enter user/message!
    const freshMarker = `r47fresh-${mode}-${randomUUID()}`
    assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${writer.name} ${freshMarker}` })).body, { ok: true, value: true })
    await settle(() => (
      !cold.rt.roomActive(room.id)
      && coldWriter.status === 'idle'
      && coldWriter.session.snapshotEvents().some(e => e.type === 'user/message' && textOf(e.data).includes(freshMarker))
    ), 10000, `${mode}: cold fresh wake on member did not settle`)
    const coldJobUserMsgs = coldWriter.session.snapshotEvents()
      .filter(e => e.type === 'user/message' && (e.data?.source?.kind === 'tool-jobs' || textOf(e.data).includes(jobMarker)))
    assert.equal(coldJobUserMsgs.length, 0, `${mode}: stale tool-jobs notice must enter member user/message 0 times after cold wake`)

    releaseWriterTurn.resolve()
    await writerAgent.whenIdle()
  }
})

test('PR #3128 R47 P2: synchronous throws from sessions.flush and rt.save preserve original error without TDZ ReferenceError and recover on retry', async () => {
  const { ensureSessionInboxFlushed } = await import('../src/host/services.js')
  const { install: installGoals } = await import('../src/host/goals.js')

  // 1. ensureSessionInboxFlushed with synchronous throw from sessions.flush
  const session = { id: 'sync-throw-sess' }
  let flushCalls = 0
  const syncFlushErr = Object.assign(new Error('R47 P2 sync flush EIO'), { code: 'EIO' })
  const fakeCtx = {
    get(name) {
      if (name !== 'sessions') return undefined
      return {
        flush() {
          flushCalls += 1
          if (flushCalls === 1) throw syncFlushErr
          return Promise.resolve(true)
        },
      }
    },
  }
  await assert.rejects(
    () => ensureSessionInboxFlushed(fakeCtx, session, { markDirty: true, label: 'sync test' }),
    (err) => err === syncFlushErr && err.code === 'EIO' && !(err instanceof ReferenceError),
    'synchronous throw from sessions.flush must surface original EIO error without TDZ ReferenceError',
  )
  assert.equal(await ensureSessionInboxFlushed(fakeCtx, session, { markDirty: false, label: 'sync test' }), true)
  assert.equal(flushCalls, 2)

  // 2. goalUserStopped with synchronous throw from rt.save
  let saveCalls = 0
  const syncSaveErr = Object.assign(new Error('R47 P2 sync save EIO'), { code: 'EIO' })
  const room = { id: 'r-sync', name: 'SyncRoom', members: ['b1'], goal: { id: 'g1', status: 'active', revision: 1 } }
  const fakeRt = {
    ctx: { get: () => undefined },
    teamTools: [],
    roomOf: id => (id === room.id ? room : undefined),
    save() {
      saveCalls += 1
      if (saveCalls === 1) throw syncSaveErr
      return Promise.resolve()
    },
  }
  installGoals(fakeRt)
  const p1 = fakeRt.goalUserStopped(room.id)
  assert.ok(p1 !== undefined)
  await assert.rejects(
    () => p1,
    (err) => err === syncSaveErr && err.code === 'EIO' && !(err instanceof ReferenceError),
    'synchronous throw from rt.save must surface original EIO error without TDZ ReferenceError',
  )
  const p2 = fakeRt.goalUserStopped(room.id)
  assert.ok(p2 !== undefined, 'retry after failed sync save must re-attempt persistence')
  await p2
  assert.equal(saveCalls, 2)
  assert.equal(fakeRt.goalUserStopped(room.id), undefined, 'once persisted, same goal revision is a no-op')
})

test('PR #3128 R48 P1-1: whole-agent stopAgent freezes turn identities, cancels all sessions before waiting on flushes, preserves post-stop queued input, and isolates flush EIO across sessions', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const host = await createRealDshWebHost(t)
  const agent = (await host.postBot('add-agent', {})).body.value
  const s1 = agent.sessions[0]
  const s2 = (await host.postBot('agent-session', { agentId: agent.id })).body.value.sessionId
  assert.ok(s1 && s2 && s1 !== s2)

  const s1Entered = Promise.withResolvers()
  const releaseS1 = Promise.withResolvers()
  const s2OldEntered = Promise.withResolvers()
  const releaseS2Old = Promise.withResolvers()
  const s2NewEntered = Promise.withResolvers()
  const releaseS2New = Promise.withResolvers()
  let s1Count = 0
  let s2Count = 0
  const offStream = host.root.on('llm/stream', (options, next) => {
    const origSid = host.rt.originalSessionId?.(options) ?? options.sessionId
    if (origSid === s1) {
      s1Count += 1
      if (s1Count === 1) {
        return (async function* () {
          s1Entered.resolve()
          await releaseS1.promise
          yield { type: 'text-delta', text: 's1-done' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
    } else if (origSid === s2) {
      s2Count += 1
      if (s2Count === 1) {
        return (async function* () {
          s2OldEntered.resolve()
          await releaseS2Old.promise
          yield { type: 'text-delta', text: 's2-old-done' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      if (s2Count === 2) {
        return (async function* () {
          s2NewEntered.resolve()
          await releaseS2New.promise
          yield { type: 'text-delta', text: 's2-new-done' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
    }
    return next()
  }, { prepend: true })
  t.after(() => {
    releaseS1.resolve()
    releaseS2Old.resolve()
    releaseS2New.resolve()
    offStream()
  })

  // Start running turns on both s1 and s2, and queue an extra pre-stop message on s1 so cancelling s1 dirties s1 inbox.
  assert.deepEqual((await host.postBot('send', { sessionId: s1, requestId: randomUUID(), text: 's1-turn-1' })).body, { ok: true, value: true })
  assert.deepEqual((await host.postBot('send', { sessionId: s2, requestId: randomUUID(), text: 's2-turn-1' })).body, { ok: true, value: true })
  await Promise.race([Promise.all([s1Entered.promise, s2OldEntered.promise]), delay(8000).then(() => assert.fail('s1/s2 old turns did not start'))])
  assert.deepEqual((await host.postBot('send', { sessionId: s1, requestId: randomUUID(), text: 's1-queued-before-stop', mode: 'queue' })).body, { ok: true, value: true })

  const { agent: agentS1 } = await host.root.sessionController.resolveAgent(s1)
  const { agent: agentS2 } = await host.root.sessionController.resolveAgent(s2)
  assert.equal(await host.root.sessions.flush(agentS1.session), true)

  // Block s1's JSONL append when stop-agent flushes s1's cleared inbox.
  const realOpen = fsPromises.open
  const atS1Append = Promise.withResolvers()
  const releaseS1Append = Promise.withResolvers()
  let s1Appends = 0
  fsPromises.open = async function (path, flags, ...rest) {
    if (flags === 'a' && typeof path === 'string' && path.startsWith(host.baseDir + sep) && path.includes(s1) && path.includes('.jsonl')) {
      s1Appends += 1
      if (s1Appends === 1) {
        atS1Append.resolve()
        await releaseS1Append.promise
      }
    }
    return realOpen.call(this, path, flags, ...rest)
  }
  syncBuiltinESMExports()
  t.after(() => {
    releaseS1Append.resolve()
    fsPromises.open = realOpen
    syncBuiltinESMExports()
  })

  // Whole-agent stop (no sessionId): must cancel BOTH s1 and s2 BEFORE blocking on s1's flush!
  const stopPromise = host.postBot('stop-agent', { agentId: agent.id })
  await Promise.race([atS1Append.promise, delay(6000).then(() => assert.fail('stop-agent did not reach s1 JSONL flush'))])

  // Release s2's old turn stream so s2 finishes cancelling and becomes idle while s1 flush is STILL hung.
  releaseS2Old.resolve()
  await settle(() => agentS2.status === 'idle', 6000, 's2 old turn was not cancelled before s1 flush completed')

  // Start a brand-new post-stop turn on s2 AND queue a brand-new confirmed user message on s2 while s1 flush is STILL hung!
  const freshTurnMarker = `r48s2newturn-${randomUUID()}`
  const freshQueuedMarker = `r48s2queued-${randomUUID()}`
  const freshQueuedRid = randomUUID()
  assert.deepEqual((await host.postBot('send', { sessionId: s2, requestId: randomUUID(), text: freshTurnMarker })).body, { ok: true, value: true })
  await Promise.race([s2NewEntered.promise, delay(6000).then(() => assert.fail('s2 post-stop turn did not start'))])
  assert.deepEqual((await host.postBot('send', { sessionId: s2, requestId: freshQueuedRid, text: freshQueuedMarker, mode: 'queue' })).body, { ok: true, value: true })
  assert.equal(agentS2.inbox.nextTurn.some(m => m?.source?.rpcId === freshQueuedRid), true, 'post-stop queued message must be in s2 inbox')

  // Now release s1's flush: old stop-agent succeeds WITHOUT touching s2's new turn or queued message!
  releaseS1Append.resolve()
  assert.deepEqual((await stopPromise).body, { ok: true, value: true })
  assert.equal(agentS2.status, 'running', 'old stop-agent must NOT cancel s2 post-stop turn')
  assert.equal(agentS2.inbox.nextTurn.some(m => m?.source?.rpcId === freshQueuedRid), true, 'old stop-agent must NOT clear s2 post-stop queued message')

  // Immediate crash disk cut: post-stop queued message MUST survive on disk in cold host!
  const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  const { agent: coldS2 } = await cold.root.sessionController.resolveAgent(s2)
  const coldQueuedHits = [...(coldS2.inbox.nextStep ?? []), ...(coldS2.inbox.nextTurn ?? [])]
    .filter(m => m?.source?.rpcId === freshQueuedRid || textOf(m).includes(freshQueuedMarker))
  assert.equal(coldQueuedHits.length, 1, 'post-stop confirmed queued message on s2 must survive cold restart')

  releaseS1.resolve()
  releaseS2New.resolve()
  await Promise.all([agentS1.whenIdle(), agentS2.whenIdle()])
})

test('PR #3128 R48 P1-2: repeated stop-chat when only a subagent is running waits for hung subagent flush and retries failed subagent EIO before returning', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  for (const mode of ['overlap-hang', 'eio-retry']) {
    const host = await createRealDshWebHost(t, { withJobs: true })
    const st = (await host.postBot('state', {})).body.value
    const chief = st.bots.find(b => b.id === st.mainBotId)
    const dmSid = host.rt.chatOf(chief.id)
    assert.ok(dmSid)

    // Ensure parent DM session exists and is IDLE.
    const { agent: dmAgent } = await host.root.sessionController.resolveAgent(dmSid)
    await dmAgent.whenIdle()

    // Create a real DSH subagent session via AgentRegistry with persisted parentSession=dmSid and origin='subagent'.
    const childSid = `session-r48sub-${randomUUID()}`
    const childHandle = await host.root.agents.create({
      sessionId: childSid,
      meta: { cwd: host.baseDir, parentSession: dmSid, origin: 'subagent' },
      agentOptions: { provider: 'durability-test', model: 'm1' },
    })
    const childAgent = childHandle.agent
    assert.ok(childAgent !== undefined, `${mode}: childAgent must resolve`)

    const childEntered = Promise.withResolvers()
    const releaseChild = Promise.withResolvers()
    let holdChildOnce = true
    const offStream = host.root.on('llm/stream', (options, next) => {
      const origSid = host.rt.originalSessionId?.(options) ?? options.sessionId
      if (holdChildOnce && origSid === childSid) {
        holdChildOnce = false
        return (async function* () {
          childEntered.resolve()
          await releaseChild.promise
          yield { type: 'text-delta', text: 'child-done' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      return next()
    }, { prepend: true })
    t.after(() => {
      releaseChild.resolve()
      offStream()
    })

    // Start a running turn on the child subagent and adopt it into host live turn/subagent maps.
    childAgent.send(createUserMessage({ content: [{ type: 'text', text: `child-work-${mode}` }], source: { kind: 'user' } }), 'next-turn', true)
    await Promise.race([childEntered.promise, delay(8000).then(() => assert.fail(`${mode}: child turn did not start`))])
    await host.rt.adoptLiveTurnMaps()
    assert.equal(host.rt.hasSubagents(dmSid), true, `${mode}: host must recognize active subagent under idle DM`)

    // Enqueue and durably persist a real tool-jobs notice on the running child subagent.
    const jobs = host.root.get('jobs')
    const jobMarker = `r48subjob-${mode}-${randomUUID()}`
    const jobDone = Promise.withResolvers()
    jobs.start({
      owner: childSid,
      kind: 'bash',
      label: jobMarker,
      run: () => ({ done: jobDone.promise, cancel: () => jobDone.resolve({ status: 'killed' }) }),
    })
    jobDone.resolve({ status: 'completed', summary: `Finished ${jobMarker}` })

    await settle(() => (
      [...(childAgent.inbox.nextStep ?? []), ...(childAgent.inbox.nextTurn ?? [])].some(m => m?.source?.kind === 'tool-jobs' && textOf(m).includes(jobMarker))
    ), 5000, `${mode}: real tool-jobs notice did not reach child inbox`)
    assert.equal(await host.root.sessions.flush(childAgent.session), true)

    const realOpen = fsPromises.open
    const isChildJsonlAppend = (p, flags) => (
      flags === 'a'
      && typeof p === 'string'
      && p.startsWith(host.baseDir + sep)
      && p.includes(childSid)
      && p.includes('.jsonl')
    )

    if (mode === 'overlap-hang') {
      const atAppend = Promise.withResolvers()
      const releaseAppend = Promise.withResolvers()
      let hits = 0
      fsPromises.open = async function (path, flags, ...rest) {
        if (isChildJsonlAppend(path, flags)) {
          hits += 1
          if (hits === 1) {
            atAppend.resolve()
            await releaseAppend.promise
          }
        }
        return realOpen.call(this, path, flags, ...rest)
      }
      syncBuiltinESMExports()
      t.after(() => {
        releaseAppend.resolve()
        fsPromises.open = realOpen
        syncBuiltinESMExports()
      })

      let stop1Settled = false
      const stop1Promise = host.postBot('stop-chat', { botId: chief.id }).then((res) => { stop1Settled = true; return res })
      await Promise.race([atAppend.promise, delay(6000).then(() => assert.fail('overlap-hang: stop1 did not reach child JSONL append'))])

      let stop2Settled = false
      const stop2Promise = host.postBot('stop-chat', { botId: chief.id }).then((res) => { stop2Settled = true; return res })
      await delay(150)
      assert.equal(stop1Settled, false, 'overlap-hang: first stop-chat must wait for child JSONL append')
      assert.equal(stop2Settled, false, 'overlap-hang: overlapping stop-chat must NOT return early while child JSONL append is hung')

      releaseAppend.resolve()
      const [stop1, stop2] = await Promise.all([stop1Promise, stop2Promise])
      assert.equal(stop1.body.ok, true)
      assert.equal(stop2.body.ok, true)
    } else {
      let eioCount = 0
      fsPromises.open = async function (path, flags, ...rest) {
        if (eioCount === 0 && isChildJsonlAppend(path, flags)) {
          eioCount += 1
          throw Object.assign(new Error('R48 P1-2 single-shot child JSONL append EIO'), { code: 'EIO' })
        }
        return realOpen.call(this, path, flags, ...rest)
      }
      syncBuiltinESMExports()
      t.after(() => {
        fsPromises.open = realOpen
        syncBuiltinESMExports()
      })

      const stop1 = await host.postBot('stop-chat', { botId: chief.id })
      assert.equal(eioCount, 1, 'eio-retry: single-shot child JSONL EIO must fire once')
      assert.equal(stop1.body.ok, false, 'eio-retry: first stop-chat must fail explicitly on child JSONL EIO')

      const stop2 = await host.postBot('stop-chat', { botId: chief.id })
      assert.equal(stop2.body.ok, true, 'eio-retry: retry stop-chat must flush pending child inbox and succeed')
      assert.equal(eioCount, 1)
    }

    // Immediate cold cut -> waking child session must replay 0 stale tool-jobs notice!
    const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withJobs: true })
    const coldHandle = await cold.root.agents.resume({
      resumeSessionId: childSid,
      agentOptions: { provider: 'durability-test', model: 'm1' },
    })
    const coldChild = coldHandle.agent
    const coldInboxHits = [...(coldChild.inbox.nextStep ?? []), ...(coldChild.inbox.nextTurn ?? [])]
      .filter(m => m?.source?.kind === 'tool-jobs' && textOf(m).includes(jobMarker))
    assert.equal(coldInboxHits.length, 0, `${mode}: immediate cold restart must have 0 stale tool-jobs notice in child inbox`)

    const wakeMarker = `r48subwake-${mode}-${randomUUID()}`
    coldChild.send(createUserMessage({ content: [{ type: 'text', text: wakeMarker }], source: { kind: 'user' } }), 'next-turn', true)
    await settle(() => (
      coldChild.status === 'idle'
      && coldChild.session.snapshotEvents().some(e => e.type === 'user/message' && textOf(e.data).includes(wakeMarker))
    ), 10000, `${mode}: cold child wake did not settle`)
    const coldJobUserMsgs = coldChild.session.snapshotEvents()
      .filter(e => e.type === 'user/message' && (e.data?.source?.kind === 'tool-jobs' || textOf(e.data).includes(jobMarker)))
    assert.equal(coldJobUserMsgs.length, 0, `${mode}: stale tool-jobs notice must NOT replay into child user/message`)

    releaseChild.resolve()
    await childAgent.whenIdle()
  }
})

test('PR #3128 R49 P1: old stop-chat waiting on old subagent flush never deletes a post-stop new subagent settlement notice in parent inbox', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const host = await createRealDshWebHost(t, { withJobs: true })
  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const dmSid = host.rt.chatOf(chief.id)
  const { agent: dmAgent } = await host.root.sessionController.resolveAgent(dmSid)
  await dmAgent.whenIdle()

  // 1. Start old subagent under idle DM with a persisted tool-jobs notice.
  const oldChildSid = `session-r49old-${randomUUID()}`
  const oldChildHandle = await host.root.agents.create({
    sessionId: oldChildSid,
    meta: { cwd: host.baseDir, parentSession: dmSid, origin: 'subagent' },
    agentOptions: { provider: 'durability-test', model: 'm1' },
  })
  const oldChild = oldChildHandle.agent

  const oldChildEntered = Promise.withResolvers()
  const releaseOldChild = Promise.withResolvers()
  const newParentEntered = Promise.withResolvers()
  const releaseNewParent = Promise.withResolvers()
  let holdOldOnce = true
  let holdNewParentOnce = true
  const offStream = host.root.on('llm/stream', (options, next) => {
    const origSid = host.rt.originalSessionId?.(options) ?? options.sessionId
    if (holdOldOnce && origSid === oldChildSid) {
      holdOldOnce = false
      return (async function* () {
        oldChildEntered.resolve()
        await releaseOldChild.promise
        yield { type: 'text-delta', text: 'old-child-done' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    }
    if (holdNewParentOnce && origSid === dmSid) {
      holdNewParentOnce = false
      return (async function* () {
        newParentEntered.resolve()
        await releaseNewParent.promise
        yield { type: 'text-delta', text: 'new-parent-done' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    }
    return next()
  }, { prepend: true })
  t.after(() => {
    releaseOldChild.resolve()
    releaseNewParent.resolve()
    offStream()
  })

  oldChild.send(createUserMessage({ content: [{ type: 'text', text: 'old-subagent-work' }], source: { kind: 'user' } }), 'next-turn', true)
  await Promise.race([oldChildEntered.promise, delay(8000).then(() => assert.fail('old child turn did not start'))])
  await host.rt.adoptLiveTurnMaps()
  assert.equal(host.rt.hasSubagents(dmSid), true)

  const jobs = host.root.get('jobs')
  const oldJobMarker = `r49oldjob-${randomUUID()}`
  const oldJobDone = Promise.withResolvers()
  jobs.start({
    owner: oldChildSid,
    kind: 'bash',
    label: oldJobMarker,
    run: () => ({ done: oldJobDone.promise, cancel: () => oldJobDone.resolve({ status: 'killed' }) }),
  })
  oldJobDone.resolve({ status: 'completed', summary: `Finished ${oldJobMarker}` })
  await settle(() => (
    [...(oldChild.inbox.nextStep ?? []), ...(oldChild.inbox.nextTurn ?? [])].some(m => m?.source?.kind === 'tool-jobs' && textOf(m).includes(oldJobMarker))
  ), 5000, 'old child tool-jobs notice not enqueued')
  assert.equal(await host.root.sessions.flush(oldChild.session), true)

  // 2. Hang oldChild's JSONL append when stop-chat flushes oldChild's cleared inbox.
  const realOpen = fsPromises.open
  const atOldAppend = Promise.withResolvers()
  const releaseOldAppend = Promise.withResolvers()
  let oldAppendHits = 0
  fsPromises.open = async function (path, flags, ...rest) {
    if (flags === 'a' && typeof path === 'string' && path.startsWith(host.baseDir + sep) && path.includes(oldChildSid) && path.includes('.jsonl')) {
      oldAppendHits += 1
      if (oldAppendHits === 1) {
        atOldAppend.resolve()
        await releaseOldAppend.promise
      }
    }
    return realOpen.call(this, path, flags, ...rest)
  }
  syncBuiltinESMExports()
  t.after(() => {
    releaseOldAppend.resolve()
    fsPromises.open = realOpen
    syncBuiltinESMExports()
  })

  const stopPromise = host.postBot('stop-chat', { botId: chief.id })
  await Promise.race([atOldAppend.promise, delay(6000).then(() => assert.fail('stop-chat did not reach old child JSONL append'))])

  // 3. While old stop-chat is STILL blocked on oldChild's JSONL flush:
  //    start a brand-new post-stop DM turn AND deliver a brand-new post-stop subagent's
  //    `subagent-settled` notice into dmAgent.inbox, then persist dmAgent.session.
  const newParentMarker = `r49newparent-${randomUUID()}`
  assert.deepEqual((await host.postBot('send', { sessionId: dmSid, requestId: randomUUID(), text: newParentMarker })).body, { ok: true, value: true })
  await Promise.race([newParentEntered.promise, delay(6000).then(() => assert.fail('new parent turn did not start'))])

  const newChildSid = `session-r49new-${randomUUID()}`
  const newNoticeMarker = `r49newnotice-${randomUUID()}`
  dmAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: `Subagent result: ${newNoticeMarker}` }],
    source: { kind: 'subagent-settled', senderSessionId: newChildSid },
  }))
  assert.equal(await host.root.sessions.flush(dmAgent.session), true)

  // 4. Release oldChild's JSONL append and let old stop-chat finish!
  releaseOldAppend.resolve()
  assert.equal((await stopPromise).body.ok, true)

  // Old stop-chat MUST NOT have deleted newChild's `subagent-settled` notice from dmAgent.inbox!
  assert.equal(
    [...(dmAgent.inbox.nextStep ?? []), ...(dmAgent.inbox.nextTurn ?? [])].some(m => m?.source?.kind === 'subagent-settled' && m?.source?.senderSessionId === newChildSid && textOf(m).includes(newNoticeMarker)),
    true,
    'old stop-chat must preserve post-stop new subagent settlement notice in live parent inbox',
  )

  // 5. Immediately snapshot crash disk -> cold restart -> wake parent -> newNoticeMarker lands ONCE in parent user/message!
  const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withJobs: true })
  const { agent: coldDm } = await cold.root.sessionController.resolveAgent(dmSid)
  assert.equal(
    [...(coldDm.inbox.nextStep ?? []), ...(coldDm.inbox.nextTurn ?? [])].some(m => m?.source?.kind === 'subagent-settled' && m?.source?.senderSessionId === newChildSid && textOf(m).includes(newNoticeMarker)),
    true,
    'post-stop new subagent settlement notice must survive immediate cold restart in parent inbox',
  )
  const wakeMarker = `r49parentwake-${randomUUID()}`
  assert.deepEqual((await cold.postBot('send', { sessionId: dmSid, requestId: randomUUID(), text: wakeMarker })).body, { ok: true, value: true })
  await settle(() => (
    coldDm.status === 'idle'
    && coldDm.session.snapshotEvents().some(e => e.type === 'user/message' && textOf(e.data).includes(wakeMarker))
  ), 10000, 'cold parent wake did not settle')
  const coldNewNoticeHits = coldDm.session.snapshotEvents()
    .filter(e => e.type === 'user/message' && e.data?.source?.kind === 'subagent-settled' && textOf(e.data).includes(newNoticeMarker))
  assert.equal(coldNewNoticeHits.length, 1, 'post-stop new subagent settlement notice must enter parent user/message once after cold wake')

  releaseOldChild.resolve()
  releaseNewParent.resolve()
  await Promise.all([oldChild.whenIdle(), dmAgent.whenIdle()])
})

test('PR #3128 R50 P2-1: stopSubagents synchronously removes pre-stop subagent-settled notices from parent inbox BEFORE child JSONL flush so a post-stop DM turn never claims them', async (t) => {
  const host = await createRealDshWebHost(t, { withJobs: true })
  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const dmSid = host.rt.chatOf(chief.id)
  const { agent: dmAgent } = await host.root.sessionController.resolveAgent(dmSid)
  await dmAgent.whenIdle()

  // 1. Place a pre-stop `subagent-settled` notice from an already-settled subagent into
  //    the idle parent DM inbox and flush it to disk.
  const settledChildSid = `session-r50settled-${randomUUID()}`
  const preStopNoticeMarker = `r50prestopnotice-${randomUUID()}`
  dmAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: `Pre-stop subagent result: ${preStopNoticeMarker}` }],
    source: { kind: 'subagent-settled', senderSessionId: settledChildSid },
  }))
  assert.equal(await host.root.sessions.flush(dmAgent.session), true)

  // 2. Also start a second running subagent under the same idle DM with a persisted tool-jobs notice.
  const runningChildSid = `session-r50running-${randomUUID()}`
  const runningChildHandle = await host.root.agents.create({
    sessionId: runningChildSid,
    meta: { cwd: host.baseDir, parentSession: dmSid, origin: 'subagent' },
    agentOptions: { provider: 'durability-test', model: 'm1' },
  })
  const runningChild = runningChildHandle.agent

  const childEntered = Promise.withResolvers()
  const releaseChild = Promise.withResolvers()
  let holdChildOnce = true
  const offStream = host.root.on('llm/stream', (options, next) => {
    const origSid = host.rt.originalSessionId?.(options) ?? options.sessionId
    if (holdChildOnce && origSid === runningChildSid) {
      holdChildOnce = false
      return (async function* () {
        childEntered.resolve()
        await releaseChild.promise
        yield { type: 'text-delta', text: 'running-child-done' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    }
    return next()
  }, { prepend: true })
  t.after(() => {
    releaseChild.resolve()
    offStream()
  })

  runningChild.send(createUserMessage({ content: [{ type: 'text', text: 'running-child-work' }], source: { kind: 'user' } }), 'next-turn', true)
  await Promise.race([childEntered.promise, delay(8000).then(() => assert.fail('running child turn did not start'))])
  await host.rt.adoptLiveTurnMaps()
  assert.equal(host.rt.hasSubagents(dmSid), true)

  const jobs = host.root.get('jobs')
  const jobMarker = `r50job-${randomUUID()}`
  const jobDone = Promise.withResolvers()
  jobs.start({
    owner: runningChildSid,
    kind: 'bash',
    label: jobMarker,
    run: () => ({ done: jobDone.promise, cancel: () => jobDone.resolve({ status: 'killed' }) }),
  })
  jobDone.resolve({ status: 'completed', summary: `Finished ${jobMarker}` })
  await settle(() => (
    [...(runningChild.inbox.nextStep ?? []), ...(runningChild.inbox.nextTurn ?? [])].some(m => m?.source?.kind === 'tool-jobs' && textOf(m).includes(jobMarker))
  ), 5000, 'running child tool-jobs notice not enqueued')
  assert.equal(await host.root.sessions.flush(runningChild.session), true)

  // 3. Block runningChild's JSONL append when stop-chat flushes runningChild's cleared inbox.
  const realOpen = fsPromises.open
  const atChildAppend = Promise.withResolvers()
  const releaseChildAppend = Promise.withResolvers()
  let childAppendHits = 0
  fsPromises.open = async function (path, flags, ...rest) {
    if (flags === 'a' && typeof path === 'string' && path.startsWith(host.baseDir + sep) && path.includes(runningChildSid) && path.includes('.jsonl')) {
      childAppendHits += 1
      if (childAppendHits === 1) {
        atChildAppend.resolve()
        await releaseChildAppend.promise
      }
    }
    return realOpen.call(this, path, flags, ...rest)
  }
  syncBuiltinESMExports()
  t.after(() => {
    releaseChildAppend.resolve()
    fsPromises.open = realOpen
    syncBuiltinESMExports()
  })

  const stopPromise = host.postBot('stop-chat', { botId: chief.id })
  await Promise.race([atChildAppend.promise, delay(6000).then(() => assert.fail('stop-chat did not reach running child JSONL append'))])

  // 4. While old stop-chat is STILL blocked on runningChild's JSONL append, send a brand-new
  //    post-stop DM user message and let that turn run to completion!
  const newUserMarker = `r50newdm-${randomUUID()}`
  assert.deepEqual((await host.postBot('send', { sessionId: dmSid, requestId: randomUUID(), text: newUserMarker })).body, { ok: true, value: true })
  await settle(() => (
    dmAgent.status === 'idle'
    && dmAgent.session.snapshotEvents().some(e => e.type === 'user/message' && textOf(e.data).includes(newUserMarker))
  ), 10000, 'post-stop DM turn did not settle')

  // 5. Release runningChild's JSONL append and let old stop-chat succeed.
  releaseChildAppend.resolve()
  assert.equal((await stopPromise).body.ok, true)

  // Assert: newUserMarker landed ONCE, while preStopNoticeMarker entered user/message ZERO times!
  const dmEvents = dmAgent.session.snapshotEvents()
  assert.equal(dmEvents.filter(e => e.type === 'user/message' && textOf(e.data).includes(newUserMarker)).length, 1)
  assert.equal(
    dmEvents.filter(e => e.type === 'user/message' && textOf(e.data).includes(preStopNoticeMarker)).length,
    0,
    'pre-stop subagent-settled notice must never be claimed into a post-stop DM turn while child flush is blocked',
  )
  assert.equal(
    [...(dmAgent.inbox.nextStep ?? []), ...(dmAgent.inbox.nextTurn ?? [])].some(m => textOf(m).includes(preStopNoticeMarker)),
    false,
    'pre-stop subagent-settled notice must be removed from parent inbox',
  )

  // 6. Cold crash-restart + wake: preStopNoticeMarker must STILL be 0 in cold history!
  const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withJobs: true })
  const { agent: coldDm } = await cold.root.sessionController.resolveAgent(dmSid)
  const wakeMarker = `r50wake-${randomUUID()}`
  assert.deepEqual((await cold.postBot('send', { sessionId: dmSid, requestId: randomUUID(), text: wakeMarker })).body, { ok: true, value: true })
  await settle(() => (
    coldDm.status === 'idle'
    && coldDm.session.snapshotEvents().some(e => e.type === 'user/message' && textOf(e.data).includes(wakeMarker))
  ), 10000, 'cold wake did not settle')
  assert.equal(
    coldDm.session.snapshotEvents().filter(e => e.type === 'user/message' && textOf(e.data).includes(preStopNoticeMarker)).length,
    0,
    'pre-stop subagent-settled notice must not resurface after cold restart',
  )

  releaseChild.resolve()
  await runningChild.whenIdle()
})
