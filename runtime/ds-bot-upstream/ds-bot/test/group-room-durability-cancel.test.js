import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join, sep } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { formatSessionReferenceMention } from '@deepseek-ai/dsh-session-reference'
import { clearFailedSends } from '../src/client/team-core/drafts.js'
import {
  createRealDshWebHost,
  installLedgerAppendHook,
  settle,
  textOf,
} from './web-dm-send-durability-helpers.js'

test('PR #3128 R34 P1-1: completed handoff takeover on superseded room part does not confirm replacement pre-step failure', { timeout: 30000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const host = await createRealDshWebHost(t)
  const roster = (await host.postBot('state', {})).body.value
  const chief = roster.bots.find(b => b.id === roster.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR34Handoff', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R34HandoffRoom', members: [chief.id, writer.id] })).body.value
  const liveRoom = host.rt.roomOf(room.id)
  const oldSid = host.rt.sessionOfRoom(liveRoom)
  const book = `group-${room.id}`
  const { agent: oldAgent } = await host.root.sessionController.resolveAgent(oldSid)

  const warmId = randomUUID()
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: warmId, text: `@${chief.name} warm-${warmId}` })).body, { ok: true, value: true })
  await oldAgent.whenIdle()
  await settle(() => !host.rt.roomActive(room.id) && host.rt.ledger.records(book).some(r => r.event === 'round' && r.userIdentities?.includes(`rpc:${warmId}`)), 6000)

  const rid = randomUUID()
  const sendBody = { sessionId: room.id, requestId: rid, text: `@${writer.name} handoff-${rid}` }
  const maintAt = Promise.withResolvers()
  const maintGo = Promise.withResolvers()
  const oldAt = Promise.withResolvers()
  const oldGo = Promise.withResolvers()
  const newAt = Promise.withResolvers()
  const newGo = Promise.withResolvers()

  const offPre = host.root.on('agent/pre-step', async (payload, next) => {
    if (payload.messages.some(m => m.source?.rpcId === rid)) {
      if (payload.agent.id === oldSid) {
        oldAt.resolve()
        await oldGo.promise
      } else {
        newAt.resolve(payload.agent.id)
        await newGo.promise
        throw new Error('R34 isolated replacement pre-step failure')
      }
    }
    return next()
  }, true)
  t.after(() => { maintGo.resolve(); oldGo.resolve(); newGo.resolve(); offPre() })

  const maintenance = oldAgent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
  await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('old maintenance did not start'))])
  assert.deepEqual((await host.postBot('send', sendBody)).body, { ok: true, value: true })
  maintGo.resolve()
  await maintenance
  await Promise.race([oldAt.promise, delay(5000).then(() => assert.fail('old part did not claim'))])

  const nextFolder = join(host.baseDir, 'r34-replacement-folder')
  mkdirSync(nextFolder, { recursive: true })
  assert.equal((await host.postBot('update-room', { id: room.id, workDir: nextFolder })).body.ok, true)
  oldGo.resolve()

  const newSid = await Promise.race([newAt.promise, delay(6000).then(() => assert.fail('replacement part did not claim'))])
  assert.notEqual(newSid, oldSid)
  const newAgent = host.root.get('agents').get(newSid)
  newGo.resolve()
  await Promise.race([Promise.all([oldAgent.whenIdle(), newAgent.whenIdle()]), delay(6000).then(() => assert.fail('parts did not settle'))])
  assert.equal(await host.root.sessions.flush(oldAgent.session), true)
  assert.equal(await host.root.sessions.flush(newAgent.session), true)
  await host.rt.ledger.flush()

  const oldEvents = oldAgent.session.snapshotEvents()
  const newEvents = newAgent.session.snapshotEvents()
  assert.equal(oldEvents.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === rid).length, 0)
  assert.equal(newEvents.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === rid).length, 0)
  assert.equal(oldEvents.filter(e => e.type === 'turn/end').at(-1)?.data?.reason?.kind, 'completed')
  assert.equal(newEvents.filter(e => e.type === 'turn/end').at(-1)?.data?.reason?.kind, 'error')

  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  await witness.rt.load()
  const proof = await witness.rt.findAdmittedForSend({ ref: room.id, sessionId: newSid, requestId: rid })
  assert.equal(proof.admitted, false, 'superseded old part completed takeover must not confirm failed replacement')
  const retry = await witness.postBot('send', sendBody)
  assert.equal(retry.body.ok, false, 'same-ID retry must report unavailable rather than false success')
})

test('PR #3128 R34 P1-2a: durable suffix Q waits behind partially deliverable D while remaining target receipt is unreadable', { timeout: 30000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const host = await createRealDshWebHost(t)
  const roster = (await host.postBot('state', {})).body.value
  const chief = roster.bots.find(b => b.id === roster.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR34Fifo', role: 'Writer' })).body.value
  const third = (await host.postBot('create-bot', { name: 'ThirdR34Fifo', role: 'Reader' })).body.value
  const room = (await host.postBot('create-room', { name: 'R34DurableSuffix', members: [chief.id, writer.id, third.id] })).body.value
  const liveRoom = host.rt.roomOf(room.id)
  const sid = host.rt.sessionOfRoom(liveRoom)
  const book = `group-${room.id}`
  const registry = host.root.get('agents')
  const handles = new Map()
  for (const method of ['create', 'resume']) {
    const orig = registry[method]
    registry[method] = async function (...args) {
      const out = await orig.apply(this, args)
      handles.set(out.agent.id, out)
      return out
    }
    t.after(() => { registry[method] = orig })
  }

  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${third.name} warm-${randomUUID()}` })).body, { ok: true, value: true })
  await settle(() => liveRoom.sessions?.[third.id] !== undefined && !host.rt.roomActive(room.id), 6000)
  const thirdSid = liveRoom.sessions[third.id]
  const thirdHandle = handles.get(thirdSid)
  assert.ok(thirdHandle)
  await thirdHandle.agent.whenIdle()
  assert.equal(await host.root.sessions.flush(thirdHandle.agent.session), true)
  await thirdHandle.dispose()

  const { agent } = await host.root.sessionController.resolveAgent(sid)
  await agent.whenIdle()
  const ridD = randomUUID()
  const ridQ = randomUUID()
  const markerD = `r34head-${randomUUID()}`
  const markerQ = `r34tail-${randomUUID()}`
  const order = []
  const writerAt = Promise.withResolvers()
  const writerGo = Promise.withResolvers()
  let thirdBroken = true
  let coldReads = 0
  const err = Object.assign(new Error('R34 isolated cold member EIO'), { code: 'EIO' })
  const origDeliver = host.rt.deliver
  const origQuery = host.rt.queryDeliveryStatus
  const origRead = host.rt.readSessionEvidence
  host.rt.deliver = async function (args) {
    if (args.roomId === room.id) {
      if (args.toId === writer.id && args.roomMessageIdentities?.includes(`rpc:${ridD}`)) {
        order.push('D(Writer)')
        writerAt.resolve()
        await writerGo.promise
      }
      if (args.toId === third.id && args.roomMessageIdentities?.includes(`rpc:${ridD}`)) order.push('D(Third)')
      if (args.toId === chief.id && args.roomMessageIdentities?.includes(`rpc:${ridQ}`)) order.push('Q')
    }
    return origDeliver.call(this, args)
  }
  host.rt.queryDeliveryStatus = async function (target, ...args) {
    if (target === thirdSid && thirdBroken) { coldReads += 1; throw err }
    return origQuery.call(this, target, ...args)
  }
  host.rt.readSessionEvidence = async function (target, ...args) {
    if (target === thirdSid && thirdBroken) { coldReads += 1; return { status: 'error', error: err } }
    return origRead.call(this, target, ...args)
  }
  t.after(() => {
    writerGo.resolve()
    host.rt.deliver = origDeliver
    host.rt.queryDeliveryStatus = origQuery
    host.rt.readSessionEvidence = origRead
  })

  liveRoom.seq += 1
  host.rt.ledger.append(book, { who: 'User', text: `@${writer.name} @${third.name} ${markerD}`, seq: liveRoom.seq, dispatch: 'pending', rpcId: ridD, time: Date.now() })
  liveRoom.seq += 1
  host.rt.ledger.append(book, { who: 'User', text: `@${chief.name} ${markerQ}`, seq: liveRoom.seq, dispatch: 'pending', rpcId: ridQ, time: Date.now() })
  await host.rt.ledger.written(book)

  await host.rt.recoverPendingRoomLedgerDispatches(room.id, agent)
  await Promise.race([writerAt.promise, delay(5000).then(() => assert.fail('D(Writer) did not start'))])
  assert.ok(coldReads > 0)
  writerGo.resolve()
  await settle(() => !host.rt.roomActive(room.id), 6000)
  assert.deepEqual(order, ['D(Writer)'], 'durable Q must not jump ahead while D(Third) is unreadable')

  thirdBroken = false
  await settle(() => !host.rt.roomActive(room.id) && order.includes('D(Third)') && order.includes('Q'), 8000, 'D(Third) and Q did not finish after heal')
  assert.deepEqual(order, ['D(Writer)', 'D(Third)', 'Q'])
})

test('PR #3128 R34 P1-2b: cold unreadable or non-persisted room session blocks newer durable Q and preserves original FIFO order after heal', { timeout: 35000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  for (const mode of ['io', 'nonpersisted']) {
    const first = await createRealDshWebHost(t)
    const roster = (await first.postBot('state', {})).body.value
    const chief = roster.bots.find(b => b.id === roster.mainBotId)
    const writer = (await first.postBot('create-bot', { name: 'WriterR34Cold', role: 'Writer' })).body.value
    const room = (await first.postBot('create-room', { name: `R34Cold-${mode}`, members: [chief.id, writer.id] })).body.value
    const firstRoom = first.rt.roomOf(room.id)
    const roomSid = first.rt.sessionOfRoom(firstRoom)
    const book = `group-${room.id}`
    const { agent } = await first.root.sessionController.resolveAgent(roomSid)
    await agent.whenIdle()

    const ridD = randomUUID()
    const markerD = `r34coldD-${randomUUID()}`
    const maintAt = Promise.withResolvers()
    const maintGo = Promise.withResolvers()
    const relayAt = Promise.withResolvers()
    const relayGo = Promise.withResolvers()
    const origAppend = installLedgerAppendHook()
    let failedPendingAppend = false
    origAppend.set(async (path, data, proceed) => {
      if (!failedPendingAppend && String(path).startsWith(first.baseDir + sep) && String(data).includes(ridD) && String(data).includes('"dispatch":"pending"')) {
        failedPendingAppend = true
        throw Object.assign(new Error('R34 original write-ahead EIO'), { code: 'EIO' })
      }
      return proceed()
    })
    const origLoad = first.rt.load
    first.rt.load = async function (...args) {
      if (agent.session.snapshotEvents().some(e => e.type === 'tool/call' && e.data?.name === 'group_relay')
        && agent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.rpcId === ridD)) {
        relayAt.resolve()
        await relayGo.promise
      }
      return origLoad.apply(this, args)
    }
    t.after(() => {
      maintGo.resolve()
      relayGo.resolve()
      origAppend.restore()
      first.rt.load = origLoad
    })

    const maint = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
    await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
    assert.deepEqual((await first.postBot('send', { sessionId: room.id, requestId: ridD, text: `@${writer.name} ${markerD}` })).body, { ok: true, value: true })
    maintGo.resolve()
    await maint
    await Promise.race([relayAt.promise, delay(6000).then(() => assert.fail('native relay did not pause before cut'))])
    assert.equal(await first.root.sessions.flush(agent.session), true)
    await first.rt.ledger.flush()
    const diskCut = first.snapshotCrashDisk()
    origAppend.restore()
    first.rt.load = origLoad
    relayGo.resolve()

    const cold = await createRealDshWebHost(t, { baseDir: diskCut })
    await cold.rt.load()
    const liveRoom = cold.rt.roomOf(room.id)
    const origRead = cold.rt.readSessionEvidence
    const origDeliver = cold.rt.deliver
    let broken = true
    let reads = 0
    const order = []
    const ridQ = randomUUID()
    const markerQ = `r34coldQ-${randomUUID()}`
    cold.rt.readSessionEvidence = async function (sid, ...args) {
      if (sid === roomSid && broken) {
        reads += 1
        if (mode === 'io') return { status: 'error', error: Object.assign(new Error('R34 cold EIO'), { code: 'EIO' }) }
        const r = await origRead.call(this, sid, ...args)
        return r.status === 'ok' ? { ...r, persisted: false } : r
      }
      return origRead.call(this, sid, ...args)
    }
    cold.rt.deliver = async function (args) {
      if (args.roomId === room.id) {
        if (args.roomMessageIdentities?.includes(`rpc:${ridD}`)) order.push('D')
        if (args.roomMessageIdentities?.includes(`rpc:${ridQ}`)) order.push('Q')
      }
      return origDeliver.call(this, args)
    }
    t.after(() => { cold.rt.readSessionEvidence = origRead; cold.rt.deliver = origDeliver })

    liveRoom.seq = (liveRoom.seq ?? 0) + 1
    cold.rt.ledger.append(book, { who: 'User', text: `@${chief.name} ${markerQ}`, seq: liveRoom.seq, dispatch: 'pending', rpcId: ridQ, time: Date.now() })
    await cold.rt.ledger.written(book)

    const opened = await cold.rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(opened, 0, `${mode}: must not open Q while cold room evidence is unreadable/non-persisted`)
    assert.ok(reads >= 2)
    assert.deepEqual(order, [], `${mode}: no premature delivery before cold read heals`)

    broken = false
    await cold.rt.recoverPendingRoomLedgerDispatches(room.id)
    await settle(() => order.includes('D') && order.includes('Q') && !cold.rt.roomActive(room.id), 8000, `${mode}: both did not deliver after heal`)
    assert.deepEqual(order, ['D', 'Q'], `${mode}: reconstructed native D must precede newer durable Q`)
  }
})

test('PR #3128 R34 P2: stop-room-work while DSH llm.prepareCall awaits aborts before user/message is written', { timeout: 30000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const host = await createRealDshWebHost(t)
  const roster = (await host.postBot('state', {})).body.value
  const chief = roster.bots.find(b => b.id === roster.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR34Prepare', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R34PrepareTail', members: [chief.id, writer.id] })).body.value
  const liveRoom = host.rt.roomOf(room.id)
  const sid = host.rt.sessionOfRoom(liveRoom)
  const book = `group-${room.id}`
  const { agent } = await host.root.sessionController.resolveAgent(sid)
  await agent.whenIdle()

  const prepAt = Promise.withResolvers()
  const prepGo = Promise.withResolvers()
  const maintAt = Promise.withResolvers()
  const maintGo = Promise.withResolvers()
  let armed = false
  const llmProto = Object.getPrototypeOf(host.root.llm)
  const origPrepare = llmProto.prepareCall
  assert.equal(typeof origPrepare, 'function')
  llmProto.prepareCall = async function (...args) {
    if (armed) {
      armed = false
      prepAt.resolve()
      await prepGo.promise
    }
    return origPrepare.apply(this, args)
  }
  t.after(() => { prepGo.resolve(); maintGo.resolve(); llmProto.prepareCall = origPrepare })

  const rid = randomUUID()
  const marker = `r34prep-${randomUUID()}`
  const freshId = randomUUID()
  const freshMarker = `r34prep-fresh-${randomUUID()}`
  const maintenance = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
  await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text: `@${writer.name} ${marker}` })).body, { ok: true, value: true })
  armed = true
  maintGo.resolve()
  await maintenance
  await Promise.race([prepAt.promise, delay(6000).then(() => assert.fail('llm.prepareCall gate not reached'))])
  assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === rid).length, 0)

  assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })
  assert.equal(host.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === rid && host.rt.ledger.isPersisted(book, r)).length, 1)
  prepGo.resolve()
  await Promise.race([agent.whenIdle(), delay(6000).then(() => assert.fail('agent did not settle after stop'))])
  assert.equal(await host.root.sessions.flush(agent.session), true)

  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: freshId, text: `@${writer.name} ${freshMarker}` })).body, { ok: true, value: true })
  await settle(() => !host.rt.roomActive(room.id) && host.rt.ledger.records(book).some(r => r.event === 'round' && r.userIdentities?.includes(`rpc:${freshId}`)), 8000, 'post-stop fresh send did not complete')
  const writerSid = liveRoom.sessions[writer.id]
  const wAgent = host.root.get('agents').get(writerSid)
  if (wAgent) { await wAgent.whenIdle(); assert.equal(await host.root.sessions.flush(wAgent.session), true) }

  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  await witness.rt.load()
  const [coldRoom, coldWriter] = await Promise.all([
    witness.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true }),
    witness.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true }),
  ])
  assert.equal(coldRoom.persisted, true)
  assert.equal(coldWriter.persisted, true)
  assert.equal(coldRoom.events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === rid).length, 0, 'cancelled message paused in llm.prepareCall must not write room user/message')
  assert.equal(coldWriter.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room' && textOf(e.data).includes(marker)).length, 0)
  assert.equal(coldWriter.events.filter(e => e.type === 'user/message' && e.data?.source?.roomMessageIdentities?.includes(`rpc:${freshId}`)).length, 1)
})

test('PR #3128 R35 P1-1: same-ID retry of durable suffix Q during in-flight partial head D never overtakes D(Third) for disjoint or shared targets', { timeout: 35000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  for (const shared of [false, true]) {
    const host = await createRealDshWebHost(t)
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(b => b.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR35Retry', role: 'Writer' })).body.value
    const third = (await host.postBot('create-bot', { name: 'ThirdR35Retry', role: 'Reader' })).body.value
    const room = (await host.postBot('create-room', { name: `R35Retry-${shared ? 'shared' : 'disjoint'}`, members: [chief.id, writer.id, third.id] })).body.value
    const liveRoom = host.rt.roomOf(room.id)
    const sid = host.rt.sessionOfRoom(liveRoom)
    const book = `group-${room.id}`
    const registry = host.root.get('agents')
    const handles = new Map()
    for (const method of ['create', 'resume']) {
      const orig = registry[method]
      registry[method] = async function (...args) {
        const out = await orig.apply(this, args)
        handles.set(out.agent.id, out)
        return out
      }
      t.after(() => { registry[method] = orig })
    }

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${third.name} warm-${randomUUID()}` })).body, { ok: true, value: true })
    await settle(() => liveRoom.sessions?.[third.id] !== undefined && !host.rt.roomActive(room.id), 6000)
    const thirdSid = liveRoom.sessions[third.id]
    const thirdHandle = handles.get(thirdSid)
    assert.ok(thirdHandle)
    await thirdHandle.agent.whenIdle()
    assert.equal(await host.root.sessions.flush(thirdHandle.agent.session), true)
    await thirdHandle.dispose()

    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()
    const laterTarget = shared ? third : chief
    const ridD = randomUUID()
    const ridQ = randomUUID()
    const markerD = `r35head-${randomUUID()}`
    const markerQ = `r35tail-${randomUUID()}`
    const order = []
    const writerAt = Promise.withResolvers()
    const writerGo = Promise.withResolvers()
    let thirdBroken = true
    const err = Object.assign(new Error('R35 isolated cold member EIO'), { code: 'EIO' })
    const origDeliver = host.rt.deliver
    const origQuery = host.rt.queryDeliveryStatus
    const origRead = host.rt.readSessionEvidence
    host.rt.deliver = async function (args) {
      if (args.roomId === room.id) {
        if (args.toId === writer.id && args.roomMessageIdentities?.includes(`rpc:${ridD}`)) {
          order.push('D(Writer)')
          writerAt.resolve()
          await writerGo.promise
        }
        if (args.toId === third.id && args.roomMessageIdentities?.includes(`rpc:${ridD}`)) order.push('D(Third)')
        if (args.toId === laterTarget.id && args.roomMessageIdentities?.includes(`rpc:${ridQ}`)) order.push('Q')
      }
      return origDeliver.call(this, args)
    }
    host.rt.queryDeliveryStatus = async function (target, ...args) {
      if (target === thirdSid && thirdBroken) throw err
      return origQuery.call(this, target, ...args)
    }
    host.rt.readSessionEvidence = async function (target, ...args) {
      if (target === thirdSid && thirdBroken) return { status: 'error', error: err }
      return origRead.call(this, target, ...args)
    }
    t.after(() => {
      writerGo.resolve()
      host.rt.deliver = origDeliver
      host.rt.queryDeliveryStatus = origQuery
      host.rt.readSessionEvidence = origRead
    })

    liveRoom.seq = (liveRoom.seq ?? 0) + 1
    host.rt.ledger.append(book, { who: 'User', text: `@${writer.name} @${third.name} ${markerD}`, seq: liveRoom.seq, dispatch: 'pending', rpcId: ridD, time: Date.now() })
    liveRoom.seq += 1
    host.rt.ledger.append(book, { who: 'User', text: `@${laterTarget.name} ${markerQ}`, seq: liveRoom.seq, dispatch: 'pending', rpcId: ridQ, time: Date.now() })
    await host.rt.ledger.written(book)

    await host.rt.recoverPendingRoomLedgerDispatches(room.id, agent)
    await Promise.race([writerAt.promise, delay(5000).then(() => assert.fail('D(Writer) did not start'))])
    assert.equal(host.rt.roomActive(room.id), true)

    // Real same-ID retry of Q while D(Writer) is in-flight and D(Third) is still unreadable.
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridQ, text: `@${laterTarget.name} ${markerQ}` })).body, { ok: true, value: true })
    assert.deepEqual(order, ['D(Writer)'], `shared=${shared}: retry recovery must not wake Q while D is partial`)

    writerGo.resolve()
    await settle(() => !host.rt.roomActive(room.id), 6000)
    assert.deepEqual(order, ['D(Writer)'], `shared=${shared}: Q must remain blocked until D(Third) heals`)

    thirdBroken = false
    await settle(() => !host.rt.roomActive(room.id) && order.includes('D(Third)') && order.includes('Q'), 8000, 'D(Third) and Q did not finish after heal')
    assert.deepEqual(order, ['D(Writer)', 'D(Third)', 'Q'])
  }
})

test('PR #3128 R35 P1-2: cold room read success with rebuild ledger append EIO blocks newer durable Q across direct and automatic retries', { timeout: 35000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const first = await createRealDshWebHost(t)
  const roster = (await first.postBot('state', {})).body.value
  const chief = roster.bots.find(b => b.id === roster.mainBotId)
  const writer = (await first.postBot('create-bot', { name: 'WriterR35Rebuild', role: 'Writer' })).body.value
  const room = (await first.postBot('create-room', { name: 'R35RebuildEio', members: [chief.id, writer.id] })).body.value
  const firstRoom = first.rt.roomOf(room.id)
  const roomSid = first.rt.sessionOfRoom(firstRoom)
  const book = `group-${room.id}`
  const { agent } = await first.root.sessionController.resolveAgent(roomSid)
  await agent.whenIdle()

  const ridD = randomUUID()
  const markerD = `r35rebuildD-${randomUUID()}`
  const maintAt = Promise.withResolvers()
  const maintGo = Promise.withResolvers()
  const relayAt = Promise.withResolvers()
  const relayGo = Promise.withResolvers()
  const origAppend = installLedgerAppendHook()
  let failedOriginalAppend = false
  origAppend.set(async (path, data, proceed) => {
    if (!failedOriginalAppend && String(path).startsWith(first.baseDir + sep) && String(data).includes(ridD) && String(data).includes('"dispatch":"pending"')) {
      failedOriginalAppend = true
      throw Object.assign(new Error('R35 original write-ahead EIO'), { code: 'EIO' })
    }
    return proceed()
  })
  const origLoad = first.rt.load
  first.rt.load = async function (...args) {
    if (agent.session.snapshotEvents().some(e => e.type === 'tool/call' && e.data?.name === 'group_relay')
      && agent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.rpcId === ridD)) {
      relayAt.resolve()
      await relayGo.promise
    }
    return origLoad.apply(this, args)
  }
  t.after(() => {
    maintGo.resolve()
    relayGo.resolve()
    origAppend.restore()
    first.rt.load = origLoad
  })

  const maint = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
  await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
  assert.deepEqual((await first.postBot('send', { sessionId: room.id, requestId: ridD, text: `@${writer.name} ${markerD}` })).body, { ok: true, value: true })
  maintGo.resolve()
  await maint
  await Promise.race([relayAt.promise, delay(6000).then(() => assert.fail('native relay did not pause before cut'))])
  assert.equal(await first.root.sessions.flush(agent.session), true)
  await first.rt.ledger.flush()
  const diskCut = first.snapshotCrashDisk()
  first.rt.load = origLoad
  relayGo.resolve()

  const cold = await createRealDshWebHost(t, { baseDir: diskCut })
  await cold.rt.load()
  const liveRoom = cold.rt.roomOf(room.id)
  let rebuildBroken = true
  let rebuildAttempts = 0
  const order = []
  const ridQ = randomUUID()
  const markerQ = `r35rebuildQ-${randomUUID()}`
  origAppend.set(async (path, data, proceed) => {
    if (rebuildBroken && String(path).startsWith(cold.baseDir + sep) && String(path).endsWith(`${book}.jsonl`) && String(data).includes(ridD) && String(data).includes('"dispatch":"pending"')) {
      rebuildAttempts += 1
      throw Object.assign(new Error('R35 cold rebuild ledger EIO'), { code: 'EIO' })
    }
    return proceed()
  })
  const origDeliver = cold.rt.deliver
  cold.rt.deliver = async function (args) {
    if (args.roomId === room.id) {
      if (args.roomMessageIdentities?.includes(`rpc:${ridD}`)) order.push('D')
      if (args.roomMessageIdentities?.includes(`rpc:${ridQ}`)) order.push('Q')
    }
    return origDeliver.call(this, args)
  }
  t.after(() => { cold.rt.deliver = origDeliver })

  liveRoom.seq = (liveRoom.seq ?? 0) + 1
  cold.rt.ledger.append(book, { who: 'User', text: `@${chief.name} ${markerQ}`, seq: liveRoom.seq, dispatch: 'pending', rpcId: ridQ, time: Date.now() })
  await cold.rt.ledger.written(book)

  const opened = await cold.rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened, 0, 'direct recovery must not dispatch Q when earlier native D rebuild append hits EIO')
  await settle(() => rebuildAttempts >= 2, 4000, 'automatic retry did not attempt D rebuild')
  assert.deepEqual(order, [], 'automatic retry must also keep Q blocked while D rebuild append hits EIO')

  rebuildBroken = false
  await cold.rt.recoverPendingRoomLedgerDispatches(room.id)
  await settle(() => order.includes('D') && order.includes('Q') && !cold.rt.roomActive(room.id), 8000, 'D and Q did not finish after EIO healed')
  assert.deepEqual(order, ['D', 'Q'])
})

test('PR #3128 R35 P1-3: mixed cancel EIO (A) and durable cancel (B) in one claimed batch excludes B from transcript/LLM while preserving A and post-stop FIFO order', { timeout: 45000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  for (const windowName of ['agent/request', 'llm.prepareCall']) {
    const host = await createRealDshWebHost(t)
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(b => b.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR35Mixed', role: 'Writer' })).body.value
    const room = (await host.postBot('create-room', { name: `R35Mixed-${windowName}`, members: [chief.id, writer.id] })).body.value
    const liveRoom = host.rt.roomOf(room.id)
    const sid = host.rt.sessionOfRoom(liveRoom)
    const book = `group-${room.id}`
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()

    const ridA = randomUUID()
    const ridB = randomUUID()
    const ridC = randomUUID()
    const markerA = `r35keepA-${randomUUID()}`
    const markerB = `r35stopB-${randomUUID()}`
    const markerC = `r35postC-${randomUUID()}`
    const maintAt = Promise.withResolvers()
    const maintGo = Promise.withResolvers()
    const paused = Promise.withResolvers()
    const release = Promise.withResolvers()
    let armed = false
    const pause = async () => {
      if (armed) {
        armed = false
        paused.resolve()
        await release.promise
      }
    }

    const llmProto = Object.getPrototypeOf(host.root.llm)
    const origPrepare = llmProto.prepareCall
    const offReq = windowName === 'agent/request'
      ? host.root.on('agent/request', async (payload, next) => {
          if (payload.agent?.id === sid) await pause()
          return next()
        }, true)
      : () => {}
    if (windowName === 'llm.prepareCall') {
      llmProto.prepareCall = async function (...args) {
        await pause()
        return origPrepare.apply(this, args)
      }
    }

    const requestsWithB = []
    const deliveredOrder = []
    const offStream = host.root.on('llm/stream', (opts, next) => {
      if (opts.sessionId === sid && opts.messages?.some(m => textOf(m).includes(markerB))) requestsWithB.push(true)
      return next()
    }, true)
    const origDeliver = host.rt.deliver
    host.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id) {
        if (args.text.includes(markerA)) deliveredOrder.push('A')
        if (args.text.includes(markerB)) deliveredOrder.push('B')
        if (args.text.includes(markerC)) deliveredOrder.push('C')
      }
      return origDeliver.call(this, args)
    }
    const origAppend = installLedgerAppendHook()
    t.after(() => {
      release.resolve()
      maintGo.resolve()
      offReq()
      offStream()
      llmProto.prepareCall = origPrepare
      origAppend.restore()
      host.rt.deliver = origDeliver
    })

    const maint = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
    await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, mode: 'steer', text: `@${writer.name} ${markerA}` })).body, { ok: true, value: true })
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: `@${writer.name} ${markerB}` })).body, { ok: true, value: true })
    armed = true
    maintGo.resolve()
    await maint
    await Promise.race([paused.promise, delay(6000).then(() => assert.fail(`${windowName} gate not reached`))])

    let failA = 0
    origAppend.set(async (path, data, proceed) => {
      if (String(path).endsWith(`${book}.jsonl`) && String(data).includes(ridA) && String(data).includes('"cancelled":true')) {
        failA += 1
        throw Object.assign(new Error('R35 isolated cancel EIO for A only'), { code: 'EIO' })
      }
      return proceed()
    })

    const stopRes = await host.postBot('stop-room-work', { roomId: room.id })
    assert.equal(stopRes.body.ok, false, `${windowName}: stop must report persistent EIO for A`)
    assert.ok(failA >= 2)
    origAppend.restore()

    // Post-stop new send C arrives before the paused aborted turn releases.
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridC, text: `@${writer.name} ${markerC}` })).body, { ok: true, value: true })

    release.resolve()
    await Promise.race([agent.whenIdle(), delay(6000).then(() => assert.fail('room agent did not settle'))])
    await settle(() => !host.rt.roomActive(room.id) && deliveredOrder.includes('A') && deliveredOrder.includes('C'), 8000, `${windowName}: A and C did not complete`)
    assert.equal(await host.root.sessions.flush(agent.session), true)
    const writerSid = liveRoom.sessions[writer.id]
    const wAgent = host.root.get('agents').get(writerSid)
    if (wAgent) { await wAgent.whenIdle(); assert.equal(await host.root.sessions.flush(wAgent.session), true) }

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    await witness.rt.load()
    const [coldRoom, coldWriter] = await Promise.all([
      witness.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true }),
      witness.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true }),
    ])
    assert.equal(coldRoom.persisted, true)
    assert.equal(coldWriter.persisted, true)
    const roomUsers = id => coldRoom.events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === id).length
    const memberCopies = marker => coldWriter.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room' && textOf(e.data).includes(marker)).length
    assert.equal(requestsWithB.length, 0, `${windowName}: durably cancelled B must never reach LLM request`)
    assert.equal(roomUsers(ridB), 0, `${windowName}: durably cancelled B must never enter room transcript`)
    assert.equal(memberCopies(markerB), 0, `${windowName}: durably cancelled B must never reach member`)
    assert.equal(roomUsers(ridA), 1, `${windowName}: uncancelled A must be preserved once`)
    assert.equal(roomUsers(ridC), 1, `${windowName}: post-stop C must run once`)
    assert.equal(memberCopies(markerA), 1)
    assert.equal(memberCopies(markerC), 1)
    assert.deepEqual(deliveredOrder, ['A', 'C'], `${windowName}: restored A must precede post-stop C`)
  }
})

test('PR #3128 R36 P1-1: concurrent cold recovery while first native D rebuild append is still unpersisted in memory never supersedes or lets Q overtake D', { timeout: 35000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const first = await createRealDshWebHost(t)
  const roster = (await first.postBot('state', {})).body.value
  const chief = roster.bots.find(b => b.id === roster.mainBotId)
  const writer = (await first.postBot('create-bot', { name: 'WriterR36Conc', role: 'Writer' })).body.value
  const room = (await first.postBot('create-room', { name: 'R36ConcurrentRebuild', members: [chief.id, writer.id] })).body.value
  const firstRoom = first.rt.roomOf(room.id)
  const roomSid = first.rt.sessionOfRoom(firstRoom)
  const book = `group-${room.id}`
  const { agent } = await first.root.sessionController.resolveAgent(roomSid)
  await agent.whenIdle()

  const ridD = randomUUID()
  const markerD = `r36concD-${randomUUID()}`
  const maintAt = Promise.withResolvers()
  const maintGo = Promise.withResolvers()
  const relayAt = Promise.withResolvers()
  const relayGo = Promise.withResolvers()
  const origAppend = installLedgerAppendHook()
  let failedOriginal = false
  origAppend.set(async (path, data, proceed) => {
    if (!failedOriginal && String(path).startsWith(first.baseDir + sep) && String(data).includes(ridD) && String(data).includes('"dispatch":"pending"')) {
      failedOriginal = true
      throw Object.assign(new Error('R36 original write-ahead EIO'), { code: 'EIO' })
    }
    return proceed()
  })
  const origLoad = first.rt.load
  first.rt.load = async function (...args) {
    if (agent.session.snapshotEvents().some(e => e.type === 'tool/call' && e.data?.name === 'group_relay')
      && agent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.rpcId === ridD)) {
      relayAt.resolve()
      await relayGo.promise
    }
    return origLoad.apply(this, args)
  }
  t.after(() => {
    maintGo.resolve()
    relayGo.resolve()
    origAppend.restore()
    first.rt.load = origLoad
  })

  const maint = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
  await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
  assert.deepEqual((await first.postBot('send', { sessionId: room.id, requestId: ridD, text: `@${writer.name} ${markerD}` })).body, { ok: true, value: true })
  maintGo.resolve()
  await maint
  await Promise.race([relayAt.promise, delay(6000).then(() => assert.fail('native relay did not pause before cut'))])
  assert.equal(await first.root.sessions.flush(agent.session), true)
  await first.rt.ledger.flush()
  const diskCut = first.snapshotCrashDisk()
  first.rt.load = origLoad
  relayGo.resolve()

  const cold = await createRealDshWebHost(t, { baseDir: diskCut })
  await cold.rt.load()
  const liveRoom = cold.rt.roomOf(room.id)
  const ridQ = randomUUID()
  const markerQ = `r36concQ-${randomUUID()}`
  const order = []
  let broken = true
  let rebuildWrites = 0
  let blockedSeq
  let phantomSupersedes = 0
  const entered = Promise.withResolvers()
  const resumeWrite = Promise.withResolvers()
  const origLedgerAppend = cold.rt.ledger.append
  cold.rt.ledger.append = function (b, rec) {
    if (b === book && rec?.event === 'supersede' && rec.targetSeq === blockedSeq) phantomSupersedes += 1
    return origLedgerAppend.call(this, b, rec)
  }
  origAppend.set(async (path, data, proceed) => {
    if (broken && String(path).startsWith(cold.baseDir + sep) && String(path).endsWith(`${book}.jsonl`) && String(data).includes(ridD) && String(data).includes('"dispatch":"pending"')) {
      rebuildWrites += 1
      if (rebuildWrites === 1) {
        blockedSeq = JSON.parse(String(data).trim()).seq
        entered.resolve()
        await resumeWrite.promise
      }
      throw Object.assign(new Error('R36 concurrent rebuild EIO'), { code: 'EIO' })
    }
    return proceed()
  })
  const origDeliver = cold.rt.deliver
  cold.rt.deliver = async function (args) {
    if (args.roomId === room.id) {
      if (args.roomMessageIdentities?.includes(`rpc:${ridD}`)) order.push('D')
      if (args.roomMessageIdentities?.includes(`rpc:${ridQ}`)) order.push('Q')
    }
    return origDeliver.call(this, args)
  }
  t.after(() => {
    resumeWrite.resolve()
    cold.rt.ledger.append = origLedgerAppend
    cold.rt.deliver = origDeliver
  })

  liveRoom.seq = (liveRoom.seq ?? 0) + 1
  cold.rt.ledger.append(book, { who: 'User', text: `@${chief.name} ${markerQ}`, seq: liveRoom.seq, dispatch: 'pending', rpcId: ridQ, time: Date.now() })
  await cold.rt.ledger.written(book)

  const rec1 = cold.rt.recoverPendingRoomLedgerDispatches(room.id)
  await Promise.race([entered.promise, delay(5000).then(() => assert.fail('first rebuild append did not pause'))])
  const inMemoryD = cold.rt.ledger.records(book).find(r => r.seq === blockedSeq)
  assert.equal(inMemoryD?.rpcId, ridD)
  assert.equal(cold.rt.ledger.isPersisted(book, inMemoryD), false)

  const rec2 = cold.rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(await Promise.race([rec2, delay(5000).then(() => assert.fail('second recovery did not finish'))]), 0)
  assert.equal(phantomSupersedes, 0, 'concurrent recovery must not supersede unpersisted D')
  resumeWrite.resolve()
  assert.equal(await Promise.race([rec1, delay(5000).then(() => assert.fail('first recovery did not finish'))]), 0)
  assert.deepEqual(order, [], 'Q must stay blocked during concurrent rebuild EIO')

  broken = false
  await cold.rt.recoverPendingRoomLedgerDispatches(room.id)
  await settle(() => order.includes('D') && order.includes('Q') && !cold.rt.roomActive(room.id), 8000, 'D and Q did not finish after heal')
  assert.deepEqual(order, ['D', 'Q'])
})

test('PR #3128 R36 P1-2: mixed cancel aborts old turn before restore flush so B never enters user/message or LLM even when old turn resumes first or flush returns false', { timeout: 45000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  for (const scenario of [
    { windowName: 'agent/request', flushReturnsFalse: false },
    { windowName: 'llm.prepareCall', flushReturnsFalse: false },
    { windowName: 'agent/request', flushReturnsFalse: true },
  ]) {
    const { windowName, flushReturnsFalse } = scenario
    const host = await createRealDshWebHost(t)
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(b => b.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR36Flush', role: 'Writer' })).body.value
    const room = (await host.postBot('create-room', { name: `R36Flush-${windowName}-${flushReturnsFalse}`, members: [chief.id, writer.id] })).body.value
    const liveRoom = host.rt.roomOf(room.id)
    const sid = host.rt.sessionOfRoom(liveRoom)
    const book = `group-${room.id}`
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()

    const ridA = randomUUID()
    const ridB = randomUUID()
    const markerA = `r36keepA-${randomUUID()}`
    const markerB = `r36stopB-${randomUUID()}`
    const maintAt = Promise.withResolvers()
    const maintGo = Promise.withResolvers()
    const paused = Promise.withResolvers()
    const release = Promise.withResolvers()
    const restoreFlushAt = Promise.withResolvers()
    const restoreFlushGo = Promise.withResolvers()
    let armed = false
    const pause = async () => {
      if (armed) {
        armed = false
        paused.resolve()
        await release.promise
      }
    }

    const llmProto = Object.getPrototypeOf(host.root.llm)
    const origPrepare = llmProto.prepareCall
    const offReq = windowName === 'agent/request'
      ? host.root.on('agent/request', async (payload, next) => {
          if (payload.agent?.id === sid) await pause()
          return next()
        }, true)
      : () => {}
    if (windowName === 'llm.prepareCall') {
      llmProto.prepareCall = async function (...args) {
        await pause()
        return origPrepare.apply(this, args)
      }
    }

    const requestsWithB = []
    const offStream = host.root.on('llm/stream', (opts, next) => {
      if (opts.sessionId === sid && opts.messages?.some(m => textOf(m).includes(markerB))) requestsWithB.push(true)
      return next()
    }, true)
    const origAppend = installLedgerAppendHook()
    const origFlush = host.root.sessions.flush
    t.after(() => {
      release.resolve()
      maintGo.resolve()
      restoreFlushGo.resolve()
      offReq()
      offStream()
      llmProto.prepareCall = origPrepare
      origAppend.restore()
      host.root.sessions.flush = origFlush
    })

    const maint = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
    await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, mode: 'steer', text: `@${writer.name} ${markerA}` })).body, { ok: true, value: true })
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: `@${writer.name} ${markerB}` })).body, { ok: true, value: true })
    armed = true
    maintGo.resolve()
    await maint
    await Promise.race([paused.promise, delay(6000).then(() => assert.fail(`${windowName} gate not reached`))])

    origAppend.set(async (path, data, proceed) => {
      if (String(path).endsWith(`${book}.jsonl`) && String(data).includes(ridA) && String(data).includes('"cancelled":true')) {
        throw Object.assign(new Error('R36 isolated cancel EIO for A only'), { code: 'EIO' })
      }
      return proceed()
    })

    let interceptedFlush = false
    host.root.sessions.flush = async function (s, ...args) {
      if (!interceptedFlush && s === agent.session && agent.inbox.nextStep.some(m => m.source?.rpcId === ridA)) {
        interceptedFlush = true
        restoreFlushAt.resolve()
        await restoreFlushGo.promise
        if (flushReturnsFalse) return false
      }
      return origFlush.call(this, s, ...args)
    }

    const stopping = host.postBot('stop-room-work', { roomId: room.id })
    await Promise.race([restoreFlushAt.promise, delay(6000).then(() => assert.fail('restore flush gate not reached'))])

    // Release the paused old turn BEFORE restore flush completes.
    release.resolve()
    await settle(() => agent.status !== 'running', 6000, 'aborted old turn did not exit before flush completed')
    const usersNow = id => agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === id).length
    assert.equal(usersNow(ridB), 0, `${windowName}/${flushReturnsFalse}: B must not cross admission while restore flush awaits`)
    assert.equal(usersNow(ridA), 0, `${windowName}/${flushReturnsFalse}: A must wait until restore flush settles`)

    restoreFlushGo.resolve()
    const stopRes = await Promise.race([stopping, delay(6000).then(() => assert.fail('stop did not return'))])
    assert.equal(stopRes.body.ok, false)
    origAppend.restore()
    host.root.sessions.flush = origFlush

    await settle(() => agent.status === 'idle' && !host.rt.roomActive(room.id) && usersNow(ridA) === 1, 8000, `${windowName}/${flushReturnsFalse}: restored A did not finish`)
    assert.equal(await host.root.sessions.flush(agent.session), true)
    const writerSid = liveRoom.sessions[writer.id]
    const wAgent = host.root.get('agents').get(writerSid)
    if (wAgent) { await wAgent.whenIdle(); assert.equal(await host.root.sessions.flush(wAgent.session), true) }

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    await witness.rt.load()
    const [coldRoom, coldWriter] = await Promise.all([
      witness.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true }),
      witness.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true }),
    ])
    assert.equal(coldRoom.persisted, true)
    assert.equal(coldWriter.persisted, true)
    assert.equal(requestsWithB.length, 0)
    assert.equal(coldRoom.events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridB).length, 0)
    assert.equal(coldRoom.events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length, 1)
    assert.equal(coldWriter.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room' && textOf(e.data).includes(markerB)).length, 0)
    assert.equal(coldWriter.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room' && textOf(e.data).includes(markerA)).length, 1)
  }
})

test('PR #3128 R37 P1-1: fresh Web send Q during cold native D rebuild append stays blocked behind unpersisted D and executes strictly D then Q after heal', { timeout: 35000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const first = await createRealDshWebHost(t)
  const roster = (await first.postBot('state', {})).body.value
  const chief = roster.bots.find(b => b.id === roster.mainBotId)
  const writer = (await first.postBot('create-bot', { name: 'WriterR37LiveSend', role: 'Writer' })).body.value
  const room = (await first.postBot('create-room', { name: 'R37LiveSendBarrier', members: [chief.id, writer.id] })).body.value
  const firstRoom = first.rt.roomOf(room.id)
  const roomSid = first.rt.sessionOfRoom(firstRoom)
  const book = `group-${room.id}`
  const { agent } = await first.root.sessionController.resolveAgent(roomSid)
  await agent.whenIdle()

  // Warm Chief so Chief's group session already exists before cold cut (warmer than cold Writer).
  const warmId = randomUUID()
  assert.deepEqual((await first.postBot('send', { sessionId: room.id, requestId: warmId, text: `@${chief.name} warm-${warmId}` })).body, { ok: true, value: true })
  await agent.whenIdle()
  await settle(() => !first.rt.roomActive(room.id) && first.rt.ledger.records(book).some(r => r.event === 'round' && r.userIdentities?.includes(`rpc:${warmId}`)), 6000)

  const ridD = randomUUID()
  const markerD = `r37liveD-${randomUUID()}`
  const maintAt = Promise.withResolvers()
  const maintGo = Promise.withResolvers()
  const relayAt = Promise.withResolvers()
  const relayGo = Promise.withResolvers()
  const origAppend = installLedgerAppendHook()
  let failedOriginal = false
  origAppend.set(async (path, data, proceed) => {
    if (!failedOriginal && String(path).startsWith(first.baseDir + sep) && String(data).includes(ridD) && String(data).includes('"dispatch":"pending"')) {
      failedOriginal = true
      throw Object.assign(new Error('R37 original write-ahead EIO'), { code: 'EIO' })
    }
    return proceed()
  })
  const origLoad = first.rt.load
  first.rt.load = async function (...args) {
    if (agent.session.snapshotEvents().some(e => e.type === 'tool/call' && e.data?.name === 'group_relay')
      && agent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.rpcId === ridD)) {
      relayAt.resolve()
      await relayGo.promise
    }
    return origLoad.apply(this, args)
  }
  t.after(() => {
    maintGo.resolve()
    relayGo.resolve()
    origAppend.restore()
    first.rt.load = origLoad
  })

  const maint = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
  await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
  assert.deepEqual((await first.postBot('send', { sessionId: room.id, requestId: ridD, text: `@${writer.name} ${markerD}` })).body, { ok: true, value: true })
  maintGo.resolve()
  await maint
  await Promise.race([relayAt.promise, delay(6000).then(() => assert.fail('native relay did not pause before cut'))])
  assert.equal(await first.root.sessions.flush(agent.session), true)
  await first.rt.ledger.flush()
  const diskCut = first.snapshotCrashDisk()
  first.rt.load = origLoad
  relayGo.resolve()

  const cold = await createRealDshWebHost(t, { baseDir: diskCut })
  await cold.rt.load()
  const ridQ = randomUUID()
  const markerQ = `r37liveQ-${randomUUID()}`
  const order = []
  let broken = true
  let writes = 0
  const atD = Promise.withResolvers()
  const releaseD = Promise.withResolvers()
  origAppend.set(async (path, data, proceed) => {
    if (broken && String(path).startsWith(cold.baseDir + sep) && String(path).endsWith(`${book}.jsonl`) && String(data).includes(ridD) && String(data).includes('"dispatch":"pending"')) {
      writes += 1
      if (writes === 1) {
        atD.resolve()
        await releaseD.promise
      }
      throw Object.assign(new Error('R37 cold rebuild EIO'), { code: 'EIO' })
    }
    return proceed()
  })
  const origDeliver = cold.rt.deliver
  cold.rt.deliver = async function (args) {
    if (args.roomId === room.id) {
      if (args.roomMessageIdentities?.includes(`rpc:${ridD}`)) order.push('D')
      if (args.roomMessageIdentities?.includes(`rpc:${ridQ}`)) order.push('Q')
    }
    return origDeliver.call(this, args)
  }
  t.after(() => { releaseD.resolve(); cold.rt.deliver = origDeliver })

  const recovering = cold.rt.recoverPendingRoomLedgerDispatches(room.id)
  await Promise.race([atD.promise, delay(5000).then(() => assert.fail('D rebuild append did not pause'))])
  const sending = cold.postBot('send', { sessionId: room.id, requestId: ridQ, text: `@${chief.name} ${markerQ}` })
  const sendRes = await Promise.race([sending, delay(5000).then(() => assert.fail('live send Q did not return'))])
  assert.deepEqual(sendRes.body, { ok: true, value: true })
  await delay(250)
  releaseD.resolve()
  await Promise.race([recovering, delay(5000).then(() => assert.fail('initial recovery did not settle'))])
  await settle(() => !cold.rt.roomActive(room.id), 5000)
  assert.deepEqual(order, [], 'fresh Web send Q must not deliver while native D rebuild is unpersisted or failing')

  broken = false
  await cold.rt.recoverPendingRoomLedgerDispatches(room.id)
  await settle(() => order.includes('D') && order.includes('Q') && !cold.rt.roomActive(room.id), 8000, 'D and Q did not finish after heal')
  assert.deepEqual(order, ['D', 'Q'], 'cold-reconstructed D must deliver strictly before warmer Chief Q')
})

test('PR #3128 R37 P1-2: mixed cancel aborts old turn before cancel-write retry so durably cancelled B cannot enter transcript or LLM during A retry wait', { timeout: 45000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  for (const windowName of ['agent/request', 'llm.prepareCall']) {
    const host = await createRealDshWebHost(t)
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(b => b.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR37Retry', role: 'Writer' })).body.value
    const room = (await host.postBot('create-room', { name: `R37Retry-${windowName}`, members: [chief.id, writer.id] })).body.value
    const liveRoom = host.rt.roomOf(room.id)
    const sid = host.rt.sessionOfRoom(liveRoom)
    const book = `group-${room.id}`
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()

    const ridA = randomUUID()
    const ridB = randomUUID()
    const markerA = `r37keepA-${randomUUID()}`
    const markerB = `r37stopB-${randomUUID()}`
    const maintAt = Promise.withResolvers()
    const maintGo = Promise.withResolvers()
    const paused = Promise.withResolvers()
    const release = Promise.withResolvers()
    const retryAt = Promise.withResolvers()
    const retryGo = Promise.withResolvers()
    let armed = false
    const pause = async () => {
      if (armed) {
        armed = false
        paused.resolve()
        await release.promise
      }
    }

    const llmProto = Object.getPrototypeOf(host.root.llm)
    const origPrepare = llmProto.prepareCall
    const offReq = windowName === 'agent/request'
      ? host.root.on('agent/request', async (payload, next) => {
          if (payload.agent?.id === sid) await pause()
          return next()
        }, true)
      : () => {}
    if (windowName === 'llm.prepareCall') {
      llmProto.prepareCall = async function (...args) {
        await pause()
        return origPrepare.apply(this, args)
      }
    }

    const requestsWithB = []
    const offStream = host.root.on('llm/stream', (opts, next) => {
      if (opts.sessionId === sid && opts.messages?.some(m => textOf(m).includes(markerB))) requestsWithB.push(true)
      return next()
    }, true)
    const origAppend = installLedgerAppendHook()
    t.after(() => {
      release.resolve()
      maintGo.resolve()
      retryGo.resolve()
      offReq()
      offStream()
      llmProto.prepareCall = origPrepare
      origAppend.restore()
    })

    const maint = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
    await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, mode: 'steer', text: `@${writer.name} ${markerA}` })).body, { ok: true, value: true })
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: `@${writer.name} ${markerB}` })).body, { ok: true, value: true })
    armed = true
    maintGo.resolve()
    await maint
    await Promise.race([paused.promise, delay(6000).then(() => assert.fail(`${windowName} gate not reached`))])

    let failA = 0
    origAppend.set(async (path, data, proceed) => {
      if (String(path).endsWith(`${book}.jsonl`) && String(data).includes(ridA) && String(data).includes('"cancelled":true')) {
        failA += 1
        if (failA === 2) {
          retryAt.resolve()
          await retryGo.promise
        }
        throw Object.assign(new Error('R37 isolated cancel EIO for A only'), { code: 'EIO' })
      }
      return proceed()
    })

    const stopping = host.postBot('stop-room-work', { roomId: room.id })
    await Promise.race([retryAt.promise, delay(6000).then(() => assert.fail('A cancel retry gate not reached'))])
    assert.equal(host.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridB && host.rt.ledger.isPersisted(book, r)).length, 1)

    // Resume the paused old turn WHILE A's cancel retry write is still paused.
    release.resolve()
    await settle(() => agent.status === 'idle', 6000, 'aborted old turn did not exit while A cancel retry awaited')
    const usersNow = id => agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === id).length
    assert.equal(usersNow(ridB), 0, `${windowName}: B must not enter room transcript while A cancel retries`)
    assert.equal(requestsWithB.length, 0, `${windowName}: B must not enter LLM stream while A cancel retries`)

    retryGo.resolve()
    const stopRes = await Promise.race([stopping, delay(6000).then(() => assert.fail('stop did not return'))])
    assert.equal(stopRes.body.ok, false)
    origAppend.restore()

    await settle(() => agent.status === 'idle' && !host.rt.roomActive(room.id) && usersNow(ridA) === 1, 8000, `${windowName}: restored A did not finish`)
    assert.equal(await host.root.sessions.flush(agent.session), true)
    const writerSid = liveRoom.sessions[writer.id]
    const wAgent = host.root.get('agents').get(writerSid)
    if (wAgent) { await wAgent.whenIdle(); assert.equal(await host.root.sessions.flush(wAgent.session), true) }

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    await witness.rt.load()
    const [coldRoom, coldWriter] = await Promise.all([
      witness.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true }),
      witness.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true }),
    ])
    assert.equal(coldRoom.persisted, true)
    assert.equal(coldWriter.persisted, true)
    assert.equal(requestsWithB.length, 0)
    assert.equal(coldRoom.events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridB).length, 0)
    assert.equal(coldRoom.events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length, 1)
    assert.equal(coldWriter.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room' && textOf(e.data).includes(markerB)).length, 0)
    assert.equal(coldWriter.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room' && textOf(e.data).includes(markerA)).length, 1)
  }
})


test('PR #3128 R38 P1-1: fresh Web send Q and external Bot post cannot join or overtake an active cold-reconstructed opener D while D deliver is paused', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const seed = await createRealDshWebHost(t)
  const st = (await seed.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await seed.postBot('create-bot', { name: 'WriterR38P1', role: 'Writer' })).body.value
  const room = (await seed.postBot('create-room', { name: 'R38ColdOpenDeliver', members: [chief.id, writer.id] })).body.value
  const sid = seed.rt.sessionOfRoom(seed.rt.roomOf(room.id))
  const book = `group-${room.id}`

  // Warm Chief so Chief has an existing session while Writer stays cold.
  const warmMarker = `r38warm${randomUUID().replaceAll('-', '')}`
  assert.deepEqual((await seed.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${chief.name} ${warmMarker}` })).body, { ok: true, value: true })
  await settle(() => !seed.rt.roomActive(room.id) && seed.rt.roomOf(room.id).sessions[chief.id] !== undefined, 8000, 'warm chief')
  for (const targetSid of [sid, seed.rt.roomOf(room.id).sessions[chief.id]]) {
    const a = seed.root.get('agents').get(targetSid)
    if (a) { await a.whenIdle(); assert.equal(await seed.root.sessions.flush(a.session), true) }
  }
  await seed.rt.ledger.flush()

  // Seed persisted native user/message D in room session via real DSH flow, cutting before group_relay completes.
  const ridD = randomUUID()
  const markerD = `r38d${randomUUID().replaceAll('-', '')}`
  const { agent: seedAgent } = await seed.root.sessionController.resolveAgent(sid)
  const maintAt = Promise.withResolvers()
  const maintGo = Promise.withResolvers()
  const relayAt = Promise.withResolvers()
  const relayGo = Promise.withResolvers()
  const origSeedAppend = installLedgerAppendHook()
  let failedSeedOriginal = false
  origSeedAppend.set(async (path, data, proceed) => {
    if (!failedSeedOriginal && String(path).startsWith(seed.baseDir + sep) && String(data).includes(ridD) && String(data).includes('"dispatch":"pending"')) {
      failedSeedOriginal = true
      throw Object.assign(new Error('R38 original write-ahead EIO'), { code: 'EIO' })
    }
    return proceed()
  })
  const origSeedLoad = seed.rt.load
  seed.rt.load = async function (...args) {
    if (seedAgent.session.snapshotEvents().some(e => e.type === 'tool/call' && e.data?.name === 'group_relay')
      && seedAgent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.rpcId === ridD)) {
      relayAt.resolve()
      await relayGo.promise
    }
    return origSeedLoad.apply(this, args)
  }
  t.after(() => {
    maintGo.resolve()
    relayGo.resolve()
    origSeedAppend.restore()
    seed.rt.load = origSeedLoad
  })

  const maint = seedAgent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
  await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
  assert.deepEqual((await seed.postBot('send', { sessionId: room.id, requestId: ridD, text: `@${writer.name} ${markerD}` })).body, { ok: true, value: true })
  maintGo.resolve()
  await maint
  await Promise.race([relayAt.promise, delay(6000).then(() => assert.fail('native relay did not pause before cut'))])
  assert.equal(await seed.root.sessions.flush(seedAgent.session), true)
  await seed.rt.ledger.flush()
  const disk = seed.snapshotCrashDisk()
  seed.rt.load = origSeedLoad
  origSeedAppend.restore()
  relayGo.resolve()

  const host = await createRealDshWebHost(t, { baseDir: disk })
  await host.rt.load()
  const chiefSid = host.rt.roomOf(room.id).sessions[chief.id]
  const atDeliverD = Promise.withResolvers()
  const releaseDeliverD = Promise.withResolvers()
  const deliveryOrder = []
  const origDeliver = host.rt.deliver
  host.rt.deliver = async function (args) {
    if (args.roomId === room.id && args.toId === writer.id && args.text?.includes(markerD)) {
      atDeliverD.resolve()
      await releaseDeliverD.promise
    }
    const res = await origDeliver.call(this, args)
    if (args.roomId === room.id) {
      const currentSection = args.text?.split('This round so far').at(-1) ?? args.text ?? ''
      if (args.toId === writer.id && currentSection.includes(markerD)) deliveryOrder.push('D')
      if (args.toId === chief.id && currentSection.includes(markerQ)) deliveryOrder.push('Q')
      if (args.toId === chief.id && currentSection.includes(markerBot)) deliveryOrder.push('BOT')
    }
    return res
  }
  t.after(() => {
    releaseDeliverD.resolve()
    host.rt.deliver = origDeliver
  })

  const ridQ = randomUUID()
  const markerQ = `r38q${randomUUID().replaceAll('-', '')}`
  const markerBot = `r38bot${randomUUID().replaceAll('-', '')}`

  const recP = host.rt.recoverPendingRoomLedgerDispatches(room.id)
  await Promise.race([atDeliverD.promise, delay(8000).then(() => assert.fail('cold-reconstructed D did not reach paused deliver'))])

  // While D's round is active and D -> Writer is paused BEFORE delivery, submit fresh Web send Q
  // and an external Bot call targeting warm Chief. Neither may join D's round or deliver ahead of D.
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridQ, text: `@${chief.name} ${markerQ}` })).body, { ok: true, value: true })
  const { agent: roomAgent } = await host.root.sessionController.resolveAgent(sid)
  await roomAgent.whenIdle()
  await host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerBot, { externalPost: true, route: { kind: 'call', to: [chief.id] } })
  await delay(150)

  const activeRound = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
  assert.ok(activeRound, 'D round must still be active while deliver is paused')
  assert.equal(activeRound.userIdentities.has(`rpc:${ridD}`), true, 'active round must own D')
  assert.equal(activeRound.userIdentities.has(`rpc:${ridQ}`), false, 'active round must NOT admit Q while D is undelivered')
  assert.deepEqual(deliveryOrder, [], 'neither Q nor external Bot post may deliver before D')

  const [chiefEvBefore, writerEvBefore] = await Promise.all([
    host.rt.readSessionEvidence(chiefSid, AbortSignal.timeout(5000), { preferPersisted: true }),
    host.rt.roomOf(room.id).sessions[writer.id]
      ? host.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
      : Promise.resolve({ status: 'not_found', events: [] }),
  ])
  assert.equal((chiefEvBefore.events ?? []).filter(e => e.type === 'user/message' && e.data?.source?.role === 'room' && textOf(e.data).includes(markerQ)).length, 0, 'Chief must have 0 Q before D delivers')
  assert.equal((chiefEvBefore.events ?? []).filter(e => e.type === 'user/message' && e.data?.source?.role === 'room' && textOf(e.data).includes(markerBot)).length, 0, 'Chief must have 0 external Bot post before D delivers')
  assert.equal((writerEvBefore.events ?? []).filter(e => e.type === 'user/message' && e.data?.source?.role === 'room' && textOf(e.data).includes(markerD)).length, 0, 'Writer must have 0 D while deliver is paused')

  releaseDeliverD.resolve()
  await recP
  await settle(() => (
    !host.rt.roomActive(room.id)
    && deliveryOrder.includes('D')
    && deliveryOrder.includes('Q')
    && deliveryOrder.includes('BOT')
  ), 12000, `D/Q/BOT did not complete after releasing D (order=${deliveryOrder.join(',')})`)

  assert.equal(deliveryOrder[0], 'D', `D must deliver strictly first (got ${deliveryOrder.join(',')})`)
  assert.equal(deliveryOrder.filter(x => x === 'D').length, 1, 'D must deliver strictly once')
  assert.equal(deliveryOrder.filter(x => x === 'Q').length, 1, 'Q must deliver strictly once')
  assert.equal(deliveryOrder.filter(x => x === 'BOT').length, 1, 'BOT must deliver strictly once')
  assert.ok(host.rt.ledger.records(book).some(r => r.event === 'dispatched' && r.botId === writer.id))
})

test('PR #3128 R38 P1-2: cold restart after pre-stop abort while cancel write is unpersisted recovers uncancelled A (preserving refs/order) and excludes durably cancelled B', { timeout: 120000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  for (const mode of ['single-all-fail', 'mixed-with-durable-B']) {
    const host = await createRealDshWebHost(t, { withSessionReferences: true })
    const st = (await host.postBot('state', {})).body.value
    const chief = st.bots.find(b => b.id === st.mainBotId)
    const writer = (await host.postBot('create-bot', { name: `WriterR38P2${mode.slice(0, 3)}`, role: 'Writer' })).body.value
    const refBot = (await host.postBot('create-bot', { name: `RefR38P2${mode.slice(0, 3)}`, role: 'Source' })).body.value
    const refSid = (await host.postBot('state', {})).body.value.bots.find(b => b.id === refBot.id).sessionId
    const refText = `r38ref${randomUUID().replaceAll('-', '')}`
    assert.deepEqual((await host.postBot('send', { sessionId: refSid, requestId: randomUUID(), text: refText })).body, { ok: true, value: true })
    const { agent: refAgent } = await host.root.sessionController.resolveAgent(refSid)
    await refAgent.whenIdle()
    assert.equal(await host.root.sessions.flush(refAgent.session), true)

    const room = (await host.postBot('create-room', { name: `R38CrashStop-${mode}`, members: [chief.id, writer.id] })).body.value
    const liveRoom = host.rt.roomOf(room.id)
    const sid = host.rt.sessionOfRoom(liveRoom)
    const book = `group-${room.id}`
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    const ridA = randomUUID()
    const ridB = randomUUID()
    const markerA = `r38a${randomUUID().replaceAll('-', '')}`
    const markerB = `r38b${randomUUID().replaceAll('-', '')}`
    const textA = `@${writer.name} ${markerA} ${formatSessionReferenceMention({ sessionId: refSid, label: 'RefA' })}`

    const maintAt = Promise.withResolvers()
    const maintGo = Promise.withResolvers()
    const paused = Promise.withResolvers()
    const release = Promise.withResolvers()
    let armed = false
    const offReq = host.root.on('agent/request', async (payload, next) => {
      if (payload?.agent?.id === sid && armed) {
        armed = false
        paused.resolve()
        await release.promise
      }
      return next()
    }, true)

    const origAppend = installLedgerAppendHook()
    let aAttempts = 0
    const retryHit = Promise.withResolvers()
    const retryGo = Promise.withResolvers()
    t.after(() => {
      maintGo.resolve()
      release.resolve()
      retryGo.resolve()
      offReq()
      origAppend.restore()
    })

    const maint = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
    await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail(`${mode}: maintenance did not start`))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, mode: 'steer', text: textA })).body, { ok: true, value: true })
    if (mode === 'mixed-with-durable-B') {
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: `@${writer.name} ${markerB}` })).body, { ok: true, value: true })
    }
    armed = true
    maintGo.resolve()
    await maint
    await Promise.race([paused.promise, delay(6000).then(() => assert.fail(`${mode}: turn did not pause at agent/request`))])

    origAppend.set(async (path, data, proceed) => {
      if (String(path).endsWith(`${book}.jsonl`) && String(data).includes(ridA) && String(data).includes('"cancelled":true')) {
        aAttempts += 1
        if (aAttempts === 2) {
          retryHit.resolve()
          await retryGo.promise
        }
        throw Object.assign(new Error('R38 isolated cancel EIO for A'), { code: 'EIO' })
      }
      return proceed()
    })

    const stopping = host.postBot('stop-room-work', { roomId: room.id })
    await Promise.race([retryHit.promise, delay(6000).then(() => assert.fail(`${mode}: A cancel retry did not pause`))])

    // Release the synchronously aborted old turn and flush BEFORE stopRoomWork restores A,
    // then capture the crash disk snapshot at this exact window!
    release.resolve()
    await settle(() => agent.status === 'idle', 6000, `${mode}: aborted old turn did not exit`)
    assert.equal(await host.root.sessions.flush(agent.session), true)

    const preCrashEvents = agent.session.snapshotEvents()
    assert.ok(preCrashEvents.some(e => e.type === 'turn/end' && e.data?.reason?.kind === 'aborted' && e.data?.reason?.reason?.reason === 'ds-bot/stopped'), `${mode}: aborted turn/end must be on disk`)
    assert.equal(preCrashEvents.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length, 0, `${mode}: A must have 0 user/message at crash point`)
    if (mode === 'mixed-with-durable-B') {
      assert.equal(host.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridB && host.rt.ledger.isPersisted(book, r)).length, 1, `${mode}: B cancel must be persisted at crash point`)
    }
    const crashDisk1 = host.snapshotCrashDisk()
    const crashDisk2 = host.snapshotCrashDisk()

    // Let original host finish cleanly before testing cold restarts.
    retryGo.resolve()
    const stopRes = await Promise.race([stopping, delay(6000).then(() => assert.fail('stop did not return'))])
    assert.equal(stopRes.body.ok, false)
    origAppend.restore()

    // Cold Host 1: same-ID retry of A confirms ok:true (never bot/unavailable) AND startup recovery runs A once (B=0).
    const cold1 = await createRealDshWebHost(t, { baseDir: crashDisk1, withSessionReferences: true })
    await cold1.rt.load()
    const retryARes = await cold1.postBot('send', { sessionId: room.id, requestId: ridA, text: textA })
    assert.deepEqual(retryARes.body, { ok: true, value: true }, `${mode}: cold same-ID retry of A must confirm ok:true`)
    await cold1.rt.recoverPendingRoomLedgerDispatches(room.id)
    const { agent: cold1Agent } = await cold1.root.sessionController.resolveAgent(sid)
    await settle(() => (
      cold1Agent.status === 'idle'
      && !cold1.rt.roomActive(room.id)
      && cold1Agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length === 1
    ), 10000, `${mode}: cold1 did not recover A`)
    const cold1Events = cold1Agent.session.snapshotEvents()
    assert.equal(cold1Events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length, 1, `${mode}: cold1 A user/message must be 1`)
    assert.equal(cold1Events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridB).length, 0, `${mode}: cold1 B user/message must be 0`)
    assert.ok(cold1Events.some(e => e.type === 'user/message' && e.data?.source?.kind === 'session-reference'), `${mode}: cold1 must preserve A companion reference message`)

    // Cold Host 2: fresh Web send C on cold restart restores A ahead of C (A then C, B=0).
    const cold2 = await createRealDshWebHost(t, { baseDir: crashDisk2, withSessionReferences: true })
    await cold2.rt.load()
    const ridC = randomUUID()
    const markerC = `r38c${randomUUID().replaceAll('-', '')}`
    assert.deepEqual((await cold2.postBot('send', { sessionId: room.id, requestId: ridC, text: `@${chief.name} ${markerC}` })).body, { ok: true, value: true })
    const { agent: cold2Agent } = await cold2.root.sessionController.resolveAgent(sid)
    await settle(() => (
      cold2Agent.status === 'idle'
      && !cold2.rt.roomActive(room.id)
      && cold2Agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length === 1
      && cold2Agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length === 1
    ), 10000, `${mode}: cold2 did not run A and C`)
    const cold2Users = cold2Agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.kind === 'user')
    const idxA = cold2Users.findIndex(e => e.data?.source?.rpcId === ridA)
    const idxC = cold2Users.findIndex(e => e.data?.source?.rpcId === ridC)
    assert.ok(idxA >= 0 && idxC > idxA, `${mode}: cold2 must execute restored A before fresh C (idxA=${idxA}, idxC=${idxC})`)
    assert.equal(cold2Users.filter(e => e.data?.source?.rpcId === ridB).length, 0, `${mode}: cold2 B must remain 0`)
  }
})

test('PR #3128 R38 P2: fresh post-stop message C arriving during full-cancel-failure retry is never aborted or parked', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const host = await createRealDshWebHost(t)
  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR38P2C', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R38ScopeC', members: [chief.id, writer.id] })).body.value
  const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const book = `group-${room.id}`
  const { agent } = await host.root.sessionController.resolveAgent(sid)

  const ridA = randomUUID()
  const ridC = randomUUID()
  const markerA = `r38p2a${randomUUID().replaceAll('-', '')}`
  const markerC = `r38p2c${randomUUID().replaceAll('-', '')}`

  const maintAt = Promise.withResolvers()
  const maintGo = Promise.withResolvers()
  const pausedA = Promise.withResolvers()
  const releaseA = Promise.withResolvers()
  const pausedC = Promise.withResolvers()
  const releaseC = Promise.withResolvers()
  let pauseStage = 0
  const offReq = host.root.on('agent/request', async (payload, next) => {
    if (payload?.agent?.id === sid) {
      if (pauseStage === 1) {
        pauseStage = 2
        pausedA.resolve()
        await releaseA.promise
      } else if (pauseStage === 3) {
        pauseStage = 4
        pausedC.resolve()
        await releaseC.promise
      }
    }
    return next()
  }, true)

  const origAppend = installLedgerAppendHook()
  let aAttempts = 0
  const retryHit = Promise.withResolvers()
  const retryGo = Promise.withResolvers()
  t.after(() => {
    maintGo.resolve()
    releaseA.resolve()
    releaseC.resolve()
    retryGo.resolve()
    offReq()
    origAppend.restore()
  })

  const maint = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
  await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, mode: 'steer', text: `@${writer.name} ${markerA}` })).body, { ok: true, value: true })
  pauseStage = 1
  maintGo.resolve()
  await maint
  await Promise.race([pausedA.promise, delay(6000).then(() => assert.fail('A did not pause at agent/request'))])

  origAppend.set(async (path, data, proceed) => {
    if (String(path).endsWith(`${book}.jsonl`) && String(data).includes(ridA) && String(data).includes('"cancelled":true')) {
      aAttempts += 1
      if (aAttempts === 2) {
        retryHit.resolve()
        await retryGo.promise
      }
      throw Object.assign(new Error('R38 P2 cancel EIO for A'), { code: 'EIO' })
    }
    return proceed()
  })

  const stopping = host.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([retryHit.promise, delay(6000).then(() => assert.fail('A cancel retry did not pause'))])
  releaseA.resolve()
  await settle(() => agent.status === 'idle', 6000, 'old turn A did not exit')

  // Submit fresh Web send C while A's cancel retry is still hanging; pause C's new turn at agent/request.
  pauseStage = 3
  const sendC = host.postBot('send', { sessionId: room.id, requestId: ridC, text: `@${chief.name} ${markerC}` })
  await Promise.race([pausedC.promise, delay(6000).then(() => assert.fail('C new turn did not reach agent/request'))])

  // Complete A's failed cancel retry and release C's new turn.
  retryGo.resolve()
  const stopRes = await Promise.race([stopping, delay(6000).then(() => assert.fail('stop did not finish'))])
  assert.equal(stopRes.body.ok, false)
  origAppend.restore()
  releaseC.resolve()

  const sendCRes = await Promise.race([sendC, delay(6000).then(() => assert.fail('send C did not finish'))])
  assert.deepEqual(sendCRes.body, { ok: true, value: true }, 'first Web send of C must confirm ok:true (never bot/unavailable)')
  await settle(() => (
    agent.status === 'idle'
    && !host.rt.roomActive(room.id)
    && agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length === 1
  ), 10000, 'C must execute cleanly without being aborted or parked')
  const cCancelCount = host.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridC).length
  assert.equal(cCancelCount, 0, 'C must never be swept into stop cancel records')
})


test('PR #3128 R39 P1-1: fresh Web or native prompt C arriving during cancelRoomQueues resolveAgent after old turn exits is never cancelled or dropped', { timeout: 120000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  for (const mode of ['web-queued', 'native-queued', 'web-running', 'native-running']) {
    const host = await createRealDshWebHost(t)
    const st = (await host.postBot('state', {})).body.value
    const chief = st.bots.find(b => b.id === st.mainBotId)
    const writer = (await host.postBot('create-bot', { name: `WriterR39${mode.replaceAll('-', '')}`, role: 'Writer' })).body.value
    const room = (await host.postBot('create-room', { name: `R39StopScope-${mode}`, members: [chief.id, writer.id] })).body.value
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const book = `group-${room.id}`
    const { agent } = await host.root.sessionController.resolveAgent(sid)

    const ridA = randomUUID()
    const ridC = randomUUID()
    const markerA = `r39a${randomUUID().replaceAll('-', '')}`
    const markerC = `r39c${randomUUID().replaceAll('-', '')}`

    const maintAt = Promise.withResolvers()
    const maintGo = Promise.withResolvers()
    const pausedA = Promise.withResolvers()
    const releaseA = Promise.withResolvers()
    const pausedC = Promise.withResolvers()
    const releaseC = Promise.withResolvers()
    const resolvePauseAt = Promise.withResolvers()
    const resolvePauseGo = Promise.withResolvers()
    let stage = 0
    const offReq = host.root.on('agent/request', async (payload, next) => {
      if (payload?.agent?.id === sid) {
        if (stage === 1) {
          stage = 2
          pausedA.resolve()
          await releaseA.promise
        } else if (stage === 3) {
          stage = 4
          pausedC.resolve()
          await releaseC.promise
        }
      }
      return next()
    }, true)

    const origAppend = installLedgerAppendHook()
    const origResolveAgent = host.rt.resolveAgent
    let holdCancelQueuesResolve = false
    let heldOnce = false
    host.rt.resolveAgent = async function (targetSid, ...rest) {
      if (holdCancelQueuesResolve && !heldOnce && targetSid === sid) {
        heldOnce = true
        resolvePauseAt.resolve()
        await resolvePauseGo.promise
      }
      return origResolveAgent.call(this, targetSid, ...rest)
    }
    t.after(() => {
      maintGo.resolve()
      releaseA.resolve()
      releaseC.resolve()
      resolvePauseGo.resolve()
      offReq()
      host.rt.resolveAgent = origResolveAgent
      origAppend.restore()
    })

    const maint = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
    await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail(`${mode}: maint not started`))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, mode: 'steer', text: `@${writer.name} ${markerA}` })).body, { ok: true, value: true })
    stage = 1
    maintGo.resolve()
    await maint
    await Promise.race([pausedA.promise, delay(6000).then(() => assert.fail(`${mode}: A did not pause at agent/request`))])

    // Fail A's cancel writes (both pass 1 and retry) while allowing any other record to persist.
    origAppend.set(async (path, data, proceed) => {
      if (String(path).endsWith(`${book}.jsonl`) && String(data).includes(ridA) && String(data).includes('"cancelled":true')) {
        throw Object.assign(new Error('R39 isolated cancel EIO for A'), { code: 'EIO' })
      }
      return proceed()
    })

    holdCancelQueuesResolve = true
    const stopping = host.postBot('stop-room-work', { roomId: room.id })
    await Promise.race([resolvePauseAt.promise, delay(6000).then(() => assert.fail(`${mode}: cancelRoomQueues resolveAgent pause not reached`))])

    // Let A's synchronously aborted old turn exit BEFORE C arrives.
    releaseA.resolve()
    await settle(() => agent.status === 'idle', 6000, `${mode}: old turn A did not exit`)

    let sendCPromise
    let maintC
    let maintCGo
    if (mode.endsWith('-queued')) {
      // Hold maintenance briefly so C is confirmed in `next-turn` (flushed) while stop's second scan runs.
      const maintCAt = Promise.withResolvers()
      maintCGo = Promise.withResolvers()
      t.after(() => maintCGo.resolve())
      maintC = agent.runMaintenance(() => { maintCAt.resolve(); return maintCGo.promise })
      await Promise.race([maintCAt.promise, delay(5000).then(() => assert.fail(`${mode}: maintC not entered`))])
    } else {
      stage = 3
    }

    if (mode.startsWith('web-')) {
      sendCPromise = host.postBot('send', { sessionId: room.id, requestId: ridC, text: `@${chief.name} ${markerC}` })
    } else {
      const msgC = {
        id: `native-${ridC}`,
        content: [{ type: 'text', text: `@${chief.name} ${markerC}` }],
        source: { kind: 'user', rpcId: ridC },
      }
      agent.followup(msgC)
      assert.equal(await host.root.sessions.flush(agent.session), true)
      sendCPromise = Promise.resolve({ body: { ok: true, value: true } })
    }

    if (mode.endsWith('-queued')) {
      assert.deepEqual((await sendCPromise).body, { ok: true, value: true }, `${mode}: queued C must confirm ok:true`)
      assert.ok(agent.inbox.nextTurn.some(m => m?.source?.rpcId === ridC), `${mode}: C must sit in next-turn before second scan`)
    } else {
      await Promise.race([pausedC.promise, delay(6000).then(() => assert.fail(`${mode}: running C did not reach agent/request`))])
    }

    // Resume cancelRoomQueues (triggering stop's second scan) and let stop finish.
    resolvePauseGo.resolve()
    const stopRes = await Promise.race([stopping, delay(6000).then(() => assert.fail(`${mode}: stop did not return`))])
    assert.equal(stopRes.body.ok, false)
    origAppend.restore()

    if (mode.endsWith('-queued')) {
      maintCGo.resolve()
      await maintC
    } else {
      releaseC.resolve()
      assert.deepEqual((await sendCPromise).body, { ok: true, value: true }, `${mode}: running C must confirm ok:true`)
    }

    await settle(() => (
      agent.status === 'idle'
      && !host.rt.roomActive(room.id)
      && agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length === 1
    ), 10000, `${mode}: C did not land 1 user/message`)

    const cCancels = host.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridC)
    assert.equal(cCancels.length, 0, `${mode}: C must have 0 persisted cancel records`)
    assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length, 1, `${mode}: C must land exactly 1 user/message`)
  }
})

test('PR #3128 R39 P1-2: if restored A fails on second claim before user/message, second cold restart does not falsely confirm A from stale stop-abort', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const host = await createRealDshWebHost(t)
  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR39Cold2', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R39SecondCold', members: [chief.id, writer.id] })).body.value
  const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const book = `group-${room.id}`
  const { agent } = await host.root.sessionController.resolveAgent(sid)

  const ridA = randomUUID()
  const markerA = `r39cold2a${randomUUID().replaceAll('-', '')}`
  const textA = `@${writer.name} ${markerA}`

  const maintAt = Promise.withResolvers()
  const maintGo = Promise.withResolvers()
  const paused = Promise.withResolvers()
  const release = Promise.withResolvers()
  let armed = false
  const offReq = host.root.on('agent/request', async (payload, next) => {
    if (payload?.agent?.id === sid && armed) {
      armed = false
      paused.resolve()
      await release.promise
    }
    return next()
  }, true)

  const origAppend = installLedgerAppendHook()
  let aAttempts = 0
  const retryHit = Promise.withResolvers()
  const retryGo = Promise.withResolvers()
  t.after(() => {
    maintGo.resolve()
    release.resolve()
    retryGo.resolve()
    offReq()
    origAppend.restore()
  })

  const maint = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
  await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maint not started'))])
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, mode: 'steer', text: textA })).body, { ok: true, value: true })
  armed = true
  maintGo.resolve()
  await maint
  await Promise.race([paused.promise, delay(6000).then(() => assert.fail('A did not pause at agent/request'))])

  origAppend.set(async (path, data, proceed) => {
    if (String(path).endsWith(`${book}.jsonl`) && String(data).includes(ridA) && String(data).includes('"cancelled":true')) {
      aAttempts += 1
      if (aAttempts === 2) {
        retryHit.resolve()
        await retryGo.promise
      }
      throw Object.assign(new Error('R39 P1-2 cancel EIO for A'), { code: 'EIO' })
    }
    return proceed()
  })

  const stopping = host.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([retryHit.promise, delay(6000).then(() => assert.fail('A cancel retry did not pause'))])
  release.resolve()
  await settle(() => agent.status === 'idle', 6000, 'old turn A did not exit')
  assert.equal(await host.root.sessions.flush(agent.session), true)
  const crashDisk1 = host.snapshotCrashDisk()

  retryGo.resolve()
  assert.equal((await Promise.race([stopping, delay(6000).then(() => assert.fail('stop did not return'))])).body.ok, false)
  origAppend.restore()

  // Cold Host 1: auto-restores A, then fails A's second claim in agent/pre-step before user/message.
  const cold1 = await createRealDshWebHost(t, { baseDir: crashDisk1 })
  await cold1.rt.load()
  let trippedSecondClaim = false
  const offPreStep = cold1.root.on('agent/pre-step', async (payload, next) => {
    if (payload?.agent?.id === sid && !trippedSecondClaim && (payload.messages ?? []).some(m => m?.source?.rpcId === ridA)) {
      trippedSecondClaim = true
      throw new Error('R39 simulated second claim failure before user/message')
    }
    return next()
  }, true)
  t.after(() => offPreStep())

  await cold1.rt.recoverPendingRoomLedgerDispatches(room.id)
  const { agent: cold1Agent } = await cold1.root.sessionController.resolveAgent(sid)
  await settle(() => trippedSecondClaim && cold1Agent.status === 'idle', 8000, 'second claim did not fail and go idle')
  assert.equal(await cold1.root.sessions.flush(cold1Agent.session), true)
  await cold1.rt.ledger.flush()

  const cold1Events = cold1Agent.session.snapshotEvents()
  assert.equal(cold1Events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length, 0, 'cold1 must have 0 user/message for A')
  assert.equal(cold1Agent.inbox.nextStep.length + cold1Agent.inbox.nextTurn.length, 0, 'cold1 inbox must be empty after failed second claim')
  const crashDisk2 = cold1.snapshotCrashDisk()

  // Cold Host 2: stale first ds-bot/stopped abort must NOT falsely confirm A when there is no
  // recovery path left (either A lands 1 user/message on retry, or same-ID retry explicitly
  // returns bot/unavailable — never ok:true with 0 user/message).
  const cold2 = await createRealDshWebHost(t, { baseDir: crashDisk2 })
  await cold2.rt.load()
  const preRetryEvidence = await cold2.rt.findAdmittedForSend({ ref: room.id, sessionId: sid, requestId: ridA, callerSupplied: true })
  assert.equal(preRetryEvidence.admitted, false, 'stale ds-bot/stopped abort must NOT report admitted:true after restored claim failed with error')

  const retryRes = await cold2.postBot('send', { sessionId: room.id, requestId: ridA, text: textA })
  const { agent: cold2Agent } = await cold2.root.sessionController.resolveAgent(sid)
  await settle(() => cold2Agent.status === 'idle' && !cold2.rt.roomActive(room.id), 10000, 'cold2 did not settle')
  const aLanded = cold2Agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length
  if (retryRes.body.ok === true) {
    assert.equal(aLanded, 1, 'if same-ID retry confirms ok:true, A must land 1 user/message')
  } else {
    assert.equal(retryRes.body.error?.code, 'bot/unavailable', 'when DSH dedups previously-errored requestId, host must return bot/unavailable instead of false ok:true')
    assert.equal(aLanded, 0)
  }
})

test('PR #3128 R40 P1-1: cold room stop awaiting readSessionEvidence preserves subsequently confirmed Web & native prompts while still cancelling pre-stop cold pending input', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  for (const mode of ['web', 'native', 'web-with-prestop-cold']) {
    const seed = await createRealDshWebHost(t)
    const st = (await seed.postBot('state', {})).body.value
    const chief = st.bots.find(b => b.id === st.mainBotId)
    const writer = (await seed.postBot('create-bot', { name: `WriterR40Cold${mode}`, role: 'Writer' })).body.value
    const room = (await seed.postBot('create-room', { name: `R40Cold${mode}`, members: [chief.id, writer.id], admin: chief.id })).body.value
    const sid = seed.rt.sessionOfRoom(seed.rt.roomOf(room.id))
    const book = `group-${room.id}`

    let ridA
    let coldBaseDir
    if (mode === 'web-with-prestop-cold') {
      const { agent: seedAgent } = await seed.root.sessionController.resolveAgent(sid)
      const seedMaintAt = Promise.withResolvers()
      const seedMaintGo = Promise.withResolvers()
      const seedMaint = seedAgent.runMaintenance(() => { seedMaintAt.resolve(); return seedMaintGo.promise })
      await Promise.race([seedMaintAt.promise, delay(5000).then(() => assert.fail(`${mode}: seed maintenance not started`))])
      ridA = randomUUID()
      assert.deepEqual((await seed.postBot('send', { sessionId: room.id, requestId: ridA, mode: 'queue', text: `@${chief.name} prestop-${ridA}` })).body, { ok: true, value: true })
      assert.equal(await seed.root.sessions.flush(seedAgent.session), true)
      const snapDisk = seed.snapshotCrashDisk()
      seedMaintGo.resolve()
      await seedMaint
      await seedAgent.whenIdle()
      coldBaseDir = snapDisk
    } else {
      coldBaseDir = seed.snapshotCrashDisk()
    }

    const cold = await createRealDshWebHost(t, { baseDir: coldBaseDir })
    await cold.rt.load()
    assert.equal(cold.root.get('agents').get(sid), undefined, `${mode}: room agent must start cold`)

    const atEvidence = Promise.withResolvers()
    const resumeEvidence = Promise.withResolvers()
    const atMaint = Promise.withResolvers()
    const resumeMaint = Promise.withResolvers()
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
    t.after(() => {
      resumeEvidence.resolve()
      resumeMaint.resolve()
      cold.rt.readSessionEvidence = origReadEvidence
    })

    const stopPromise = cold.postBot('stop-room-work', { roomId: room.id })
    await Promise.race([atEvidence.promise, delay(6000).then(() => assert.fail(`${mode}: stop did not reach readSessionEvidence`))])

    const { agent } = await cold.root.sessionController.resolveAgent(sid)
    const maint = agent.runMaintenance(() => { atMaint.resolve(); return resumeMaint.promise })
    await Promise.race([atMaint.promise, delay(5000).then(() => assert.fail(`${mode}: cold maintenance not started`))])

    const ridC = randomUUID()
    const textC = `@${chief.name} poststop-${ridC}`
    if (mode === 'native') {
      const promptRes = await cold.root.sessionController.prompt(
        { requestId: ridC, sessionId: sid, mode: 'queue', content: [{ type: 'text', text: textC }] },
        AbortSignal.timeout(5000),
      )
      assert.equal(promptRes.accepted, true, `${mode}: native prompt must be accepted`)
    } else {
      assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: ridC, text: textC })).body, { ok: true, value: true })
    }
    assert.equal(await cold.root.sessions.flush(agent.session), true)
    assert.ok(agent.inbox.nextTurn.some(m => m.source?.rpcId === ridC), `${mode}: C must be queued in nextTurn`)

    resumeEvidence.resolve()
    assert.equal((await Promise.race([stopPromise, delay(8000).then(() => assert.fail(`${mode}: stop did not return`))])).body.ok, true)

    const cCancels = cold.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridC)
    assert.equal(cCancels.length, 0, `${mode}: post-stop C must have 0 cancel records`)
    assert.equal(agent.inbox.nextTurn.some(m => m.source?.rpcId === ridC), true, `${mode}: post-stop C must stay queued`)
    if (ridA !== undefined) {
      const aCancels = cold.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridA)
      assert.equal(aCancels.length, 1, `${mode}: pre-stop cold A must be durably cancelled`)
      assert.equal(cold.rt.ledger.isPersisted(book, aCancels[0]), true, `${mode}: A cancel record must be persisted`)
    }

    resumeMaint.resolve()
    await maint
    await settle(() => (
      agent.status === 'idle'
      && !cold.rt.roomActive(room.id)
      && agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length === 1
    ), 10000, `${mode}: C did not land 1 user/message`)

    assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length, 1, `${mode}: C must land strictly once`)
    if (ridA !== undefined) {
      assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length, 0, `${mode}: pre-stop cold A must land 0 user/message`)
    }
  }
})

test('PR #3128 R40 P1-2: stop second scan preserves waiting members of a brand-new post-stop everyone round', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const onFirstMemberStream = Promise.withResolvers()
  const resumeFirstMember = Promise.withResolvers()
  const atCleanup = Promise.withResolvers()
  const resumeCleanup = Promise.withResolvers()
  const marker = `r40ordered-${randomUUID()}`
  let firstMemberHit = false
  let sid
  const memberStreamSessions = []

  const host = await createRealDshWebHost(t, {
    onStream: async (opts) => {
      if (opts.sessionId === sid || !opts.messages.some(m => textOf(m).includes(marker))) return
      memberStreamSessions.push(opts.sessionId)
      if (firstMemberHit) return
      firstMemberHit = true
      onFirstMemberStream.resolve()
      await resumeFirstMember.promise
    },
  })

  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR40Ord', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R40Ordered', members: [chief.id, writer.id], admin: chief.id })).body.value
  sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const book = `group-${room.id}`
  assert.equal((await host.postBot('update-room', { id: room.id, mode: 'everyone' })).body.ok, true)

  const { agent } = await host.root.sessionController.resolveAgent(sid)
  await agent.whenIdle()

  const directed = []
  const origDeliver = host.rt.deliver
  host.rt.deliver = function (args) {
    if (args.roomId === room.id && args.role === 'room') directed.push(args.toId)
    return origDeliver.call(this, args)
  }
  const origResolveAgent = host.rt.resolveAgent
  let heldCleanup = false
  host.rt.resolveAgent = async function (requested, ...args) {
    if (requested === sid && !heldCleanup) {
      heldCleanup = true
      atCleanup.resolve()
      await resumeCleanup.promise
    }
    return origResolveAgent.call(this, requested, ...args)
  }
  t.after(() => {
    resumeCleanup.resolve()
    resumeFirstMember.resolve()
    host.rt.deliver = origDeliver
    host.rt.resolveAgent = origResolveAgent
  })

  const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([atCleanup.promise, delay(6000).then(() => assert.fail('stop did not reach cancelRoomQueues resolveAgent'))])

  const rid = randomUUID()
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text: marker })).body, { ok: true, value: true })
  await Promise.race([onFirstMemberStream.promise, delay(8000).then(() => assert.fail('post-stop ordered round did not reach first member'))])

  const round = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
  assert.ok(round !== undefined, 'fresh post-stop round must be running')
  const statuses = () => Object.fromEntries(round.slots.map(slot => [slot.id, slot.status]))
  assert.equal(statuses()[chief.id], 'speaking', 'first member must be speaking before stop resumes')
  assert.equal(statuses()[writer.id], 'waiting', 'second member must be waiting before stop resumes')

  resumeCleanup.resolve()
  assert.equal((await Promise.race([stopPromise, delay(8000).then(() => assert.fail('stop did not return'))])).body.ok, true)
  assert.equal(statuses()[writer.id], 'waiting', 'second scan of older stop must NOT cancel waiting slot of brand-new round')

  resumeFirstMember.resolve()
  await settle(() => agent.status === 'idle' && !host.rt.roomActive(room.id), 10000, 'fresh ordered round did not complete')

  assert.deepEqual(directed, [chief.id, writer.id], 'both Chief and Writer must be delivered strictly once in order')
  assert.equal(memberStreamSessions.length, 2, 'both member streams must observe the message')
  const cancels = host.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === rid)
  assert.equal(cancels.length, 0, 'fresh post-stop round must have 0 cancel records')
  assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === rid).length, 1)

  assert.equal(await host.root.sessions.flush(agent.session), true)
  await host.rt.ledger.flush()
  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  await witness.rt.load()
  const witnessRoom = witness.rt.roomOf(room.id)
  for (const bot of [chief, writer]) {
    const mSid = witnessRoom.sessions[bot.id]
    assert.ok(mSid !== undefined, `witness must have persisted session for ${bot.name}`)
    const mEv = await witness.rt.readSessionEvidence(mSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(mEv.status, 'ok')
    const landed = mEv.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room' && textOf(e.data).includes(marker))
    assert.equal(landed.length, 1, `witness ${bot.name} must have persisted C strictly once`)
  }
})

test('PR #3128 R41 P1-1: cold room stop awaiting readSessionEvidence blocks unpaused pre-stop A across queue and steer claims while preserving post-stop C', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  for (const mode of ['queue', 'steer']) {
    const seed = await createRealDshWebHost(t)
    const st = (await seed.postBot('state', {})).body.value
    const chief = st.bots.find(b => b.id === st.mainBotId)
    const writer = (await seed.postBot('create-bot', { name: `WriterR41Cold${mode}`, role: 'Writer' })).body.value
    const room = (await seed.postBot('create-room', { name: `R41Cold${mode}`, members: [chief.id, writer.id], admin: chief.id })).body.value
    const sid = seed.rt.sessionOfRoom(seed.rt.roomOf(room.id))
    const book = `group-${room.id}`

    const { agent: seedAgent } = await seed.root.sessionController.resolveAgent(sid)
    const seedMaintAt = Promise.withResolvers()
    const seedMaintGo = Promise.withResolvers()
    const seedMaint = seedAgent.runMaintenance(() => { seedMaintAt.resolve(); return seedMaintGo.promise })
    await Promise.race([seedMaintAt.promise, delay(5000).then(() => assert.fail(`${mode}: seed maintenance not started`))])
    const ridA = randomUUID()
    const markerA = `r41colda-${mode}-${randomUUID()}`
    assert.deepEqual((await seed.postBot('send', { sessionId: room.id, requestId: ridA, mode: 'queue', text: `@${writer.name} ${markerA}` })).body, { ok: true, value: true })
    assert.equal(await seed.root.sessions.flush(seedAgent.session), true)
    assert.equal(seed.rt.ledger.records(book).filter(r => r.rpcId === ridA).length, 0, `${mode}: A must have no ledger row on seed disk`)
    const snapDisk = seed.snapshotCrashDisk()
    seedMaintGo.resolve()
    await seedMaint
    await seedAgent.whenIdle()

    const cold = await createRealDshWebHost(t, { baseDir: snapDisk })
    await cold.rt.load()
    assert.equal(cold.root.get('agents').get(sid), undefined, `${mode}: room agent must start cold`)

    const deliveredTexts = []
    const origDeliver = cold.rt.deliver
    cold.rt.deliver = function (args) {
      if (args.roomId === room.id && args.role === 'room') deliveredTexts.push(String(args.text ?? ''))
      return origDeliver.call(this, args)
    }
    const atEvidence = Promise.withResolvers()
    const resumeEvidence = Promise.withResolvers()
    const origReadEvidence = cold.rt.readSessionEvidence
    let heldEvidence = false
    let readSawC = false
    const ridC = randomUUID()
    const markerC = `r41coldc-${mode}-${randomUUID()}`
    cold.rt.readSessionEvidence = async function (requested, ...args) {
      if (requested === sid && !heldEvidence) {
        heldEvidence = true
        atEvidence.resolve()
        await resumeEvidence.promise
        const res = await origReadEvidence.call(this, requested, ...args)
        readSawC = Array.isArray(res?.events) && res.events.some(e => JSON.stringify(e).includes(ridC))
        return res
      }
      return origReadEvidence.call(this, requested, ...args)
    }
    t.after(() => {
      resumeEvidence.resolve()
      cold.rt.deliver = origDeliver
      cold.rt.readSessionEvidence = origReadEvidence
    })

    const stopPromise = cold.postBot('stop-room-work', { roomId: room.id })
    await Promise.race([atEvidence.promise, delay(6000).then(() => assert.fail(`${mode}: stop did not reach readSessionEvidence`))])

    // Open room agent and send C via native sessionController.prompt WITHOUT pausing A in agent/pre-step.
    const { agent } = await cold.root.sessionController.resolveAgent(sid)
    const promptRes = await cold.root.sessionController.prompt(
      { requestId: ridC, sessionId: sid, mode, content: [{ type: 'text', text: `@${writer.name} ${markerC}` }] },
      AbortSignal.timeout(5000),
    )
    assert.equal(promptRes.accepted, true, `${mode}: native C must be accepted`)
    assert.equal(await cold.root.sessions.flush(agent.session), true, `${mode}: C must flush to disk before cold evidence read`)

    // Give DSH a brief window to attempt claiming/running unpaused A while stop is still paused on cold read.
    await delay(120)
    assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length, 0, `${mode}: A must be gated before user/message while cold evidence read is in flight`)

    resumeEvidence.resolve()
    const stopRes = await Promise.race([stopPromise, delay(8000).then(() => assert.fail(`${mode}: stop did not return`))])
    assert.deepEqual(stopRes.body, { ok: true, value: true }, `${mode}: stop must report true because pre-stop cold A was cancelled`)
    assert.equal(readSawC, true, `${mode}: cold evidence read must have observed flushed C on disk`)

    await settle(() => (
      agent.status === 'idle'
      && !cold.rt.roomActive(room.id)
      && agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length === 1
    ), 10000, `${mode}: post-stop C did not finish`)

    const roomEvents = agent.session.snapshotEvents()
    assert.equal(roomEvents.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length, 0, `${mode}: pre-stop A must land 0 user/message`)
    assert.equal(roomEvents.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length, 1, `${mode}: post-stop C must land 1 user/message`)
    assert.equal(deliveredTexts.filter(txt => txt.includes(markerA)).length, 0, `${mode}: pre-stop A must have 0 member deliveries`)
    assert.equal(deliveredTexts.filter(txt => txt.includes(markerC)).length, 1, `${mode}: post-stop C must have 1 member delivery`)

    const cancelsA = cold.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridA)
    const cancelsC = cold.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridC)
    assert.equal(cancelsA.length, 1, `${mode}: pre-stop A must have 1 cancel record`)
    assert.equal(cold.rt.ledger.isPersisted(book, cancelsA[0]), true, `${mode}: A cancel record must be persisted`)
    assert.equal(cancelsC.length, 0, `${mode}: post-stop C must have 0 cancel records`)

    assert.equal(await cold.root.sessions.flush(agent.session), true)
    await cold.rt.ledger.flush()
    const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
    await witness.rt.load()
    const wEv = await witness.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(wEv.status, 'ok')
    assert.equal(wEv.events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length, 0, `${mode}: witness A must have 0 user/message`)
    assert.equal(wEv.events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length, 1, `${mode}: witness C must have 1 user/message`)
    assert.equal(witness.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridA).length, 1)
    assert.equal(witness.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridC).length, 0)
  }
})

test('PR #3128 R41 P1-2: old round stop resuming member resolveAgent after old turn exits never cancels brand-new post-stop round member turn', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const markerA = `r41olda-${randomUUID()}`
  const markerC = `r41newc-${randomUUID()}`
  const atOldChiefStream = Promise.withResolvers()
  const releaseOldChiefStream = Promise.withResolvers()
  const atNewChiefStream = Promise.withResolvers()
  const releaseNewChiefStream = Promise.withResolvers()
  const atStopMemberResolve = Promise.withResolvers()
  const releaseStopMemberResolve = Promise.withResolvers()
  let sid
  let chiefSid
  let chiefId
  let roomId
  let hostRef
  let freshSignal
  let sawOldChief = false
  let sawNewChief = false

  const host = await createRealDshWebHost(t, {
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
      } else if (!sawNewChief && actualSid === chiefSid && joined.includes(markerC)) {
        sawNewChief = true
        freshSignal = opts.signal
        atNewChiefStream.resolve()
        await releaseNewChiefStream.promise
      }
    },
  })

  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR41Member', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R41OldMemberStop', members: [chief.id, writer.id], admin: chief.id })).body.value
  hostRef = host
  roomId = room.id
  chiefId = chief.id
  sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const book = `group-${room.id}`
  assert.equal((await host.postBot('update-room', { id: room.id, mode: 'everyone' })).body.ok, true)

  const directedC = []
  const origDeliver = host.rt.deliver
  host.rt.deliver = function (args) {
    if (args.roomId === room.id && args.role === 'room' && String(args.text ?? '').includes(markerC)) {
      directedC.push(args.toId)
    }
    return origDeliver.call(this, args)
  }
  const origResolveAgent = host.rt.resolveAgent
  let heldChiefResolve = false
  let armChiefResolve = false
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
    releaseNewChiefStream.resolve()
    releaseStopMemberResolve.resolve()
    host.rt.deliver = origDeliver
    host.rt.resolveAgent = origResolveAgent
  })

  // 1. Open old round A; Chief is streaming, Writer is waiting.
  const ridA = randomUUID()
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, text: markerA })).body, { ok: true, value: true })
  await Promise.race([atOldChiefStream.promise, delay(8000).then(() => assert.fail('old Chief stream did not start'))])
  const oldRound = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
  assert.ok(oldRound !== undefined, 'old round must be active')
  assert.equal(oldRound.slots.find(s => s.id === chief.id)?.status, 'speaking')
  assert.equal(oldRound.slots.find(s => s.id === writer.id)?.status, 'waiting')

  // 2. Start stop-room-work and pause ONLY stopMemberWork's resolveAgent(chiefSid).
  armChiefResolve = true
  const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([atStopMemberResolve.promise, delay(6000).then(() => assert.fail('stop did not reach stopMemberWork resolveAgent(chiefSid)'))])
  assert.equal(oldRound.abort.signal.aborted, true, 'old round must already be aborted synchronously')

  // 3. Let old Chief turn and old round exit completely, then send fresh C to start a brand-new round.
  releaseOldChiefStream.resolve()
  const chiefAgent = host.root.get('agents').get(chiefSid)
  await settle(() => chiefAgent.status === 'idle' && !host.rt.roomActive(room.id), 8000, 'old Chief turn and old round did not exit')

  const ridC = randomUUID()
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridC, text: markerC })).body, { ok: true, value: true })
  await Promise.race([atNewChiefStream.promise, delay(8000).then(() => assert.fail('new Chief stream for C did not start'))])
  const newRound = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
  assert.ok(newRound !== undefined && newRound !== oldRound, 'new round must be a distinct round instance')
  assert.equal(newRound.abort.signal.aborted, false, 'new round must not be aborted')
  assert.equal(newRound.slots.find(s => s.id === chief.id)?.status, 'speaking')
  assert.equal(newRound.slots.find(s => s.id === writer.id)?.status, 'waiting')

  // 4. Release old stop's resolveAgent(chiefSid) while Chief is streaming C in the brand-new round.
  assert.equal(freshSignal?.aborted, false, 'new Chief stream signal must be live before old stop resumes')
  releaseStopMemberResolve.resolve()
  assert.deepEqual((await Promise.race([stopPromise, delay(8000).then(() => assert.fail('old stop did not finish'))])).body, { ok: true, value: true })
  assert.equal(freshSignal?.aborted, false, 'old stop must NOT abort new Chief stream signal')
  assert.equal(newRound.abort.signal.aborted, false, 'new round must stay un-aborted after old stop finishes')
  assert.equal(chiefAgent.status, 'running', 'new Chief turn must stay running after old stop finishes')

  // 5. Release new Chief stream and wait for the entire new round (Chief + Writer) to complete.
  releaseNewChiefStream.resolve()
  const { agent: roomAgent } = await host.root.sessionController.resolveAgent(sid)
  await settle(() => roomAgent.status === 'idle' && !host.rt.roomActive(room.id) && chiefAgent.status === 'idle', 10000, 'new round did not finish')

  assert.deepEqual(directedC, [chief.id, writer.id], 'both Chief and Writer must receive C once in order')
  assert.equal(host.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridC).length, 0, 'C must have 0 cancel records')

  const writerSid = host.rt.roomOf(room.id).sessions[writer.id]
  const writerAgent = host.root.get('agents').get(writerSid)
  assert.ok(writerAgent !== undefined, 'Writer agent must have run')
  await writerAgent.whenIdle()
  assert.equal(await host.root.sessions.flush(chiefAgent.session), true)
  assert.equal(await host.root.sessions.flush(writerAgent.session), true)
  assert.equal(await host.root.sessions.flush(roomAgent.session), true)
  await host.rt.ledger.flush()

  // Verify Chief's C turn completed normally (not aborted) and produced a real reply on both live and cold witness.
  const verifyMemberTurnCompleted = (events, label) => {
    const idxUser = events.findIndex(e => e.type === 'user/message' && textOf(e.data).includes(markerC))
    assert.ok(idxUser >= 0, `${label}: must have user/message for C`)
    const after = events.slice(idxUser + 1)
    const turnEnd = after.find(e => e.type === 'turn/end')
    assert.ok(turnEnd !== undefined, `${label}: must have turn/end after C`)
    assert.notEqual(turnEnd.data?.reason?.kind, 'aborted', `${label}: C turn must NOT be aborted (${JSON.stringify(turnEnd.data?.reason)})`)
    const assistantAfter = after.slice(0, after.indexOf(turnEnd)).some(e => e.type === 'assistant/message')
    assert.equal(assistantAfter, true, `${label}: must have produced an assistant reply for C`)
  }
  verifyMemberTurnCompleted(chiefAgent.session.snapshotEvents(), 'live Chief')
  verifyMemberTurnCompleted(writerAgent.session.snapshotEvents(), 'live Writer')

  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  await witness.rt.load()
  const cEv = await witness.rt.readSessionEvidence(chiefSid, AbortSignal.timeout(5000), { preferPersisted: true })
  const wEv = await witness.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(cEv.status, 'ok')
  assert.equal(wEv.status, 'ok')
  verifyMemberTurnCompleted(cEv.events, 'cold witness Chief')
  verifyMemberTurnCompleted(wEv.events, 'cold witness Writer')
})
