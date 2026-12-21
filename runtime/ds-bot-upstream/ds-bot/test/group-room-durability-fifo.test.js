import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { basename, join, sep } from 'node:path'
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

test('PR #3128 R28 P1: consecutive opening state.json EIOs preserve bound laterPosts FIFO across [P,D,E,F,Q], [P,D,Q1,E,Q2], concurrent joinRound during P opening EIO, and explicit stop', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  for (const mode of ['p-and-e-eio', 'interleaved-p-and-d-eio', 'join-during-p-eio', 'stop-after-e-eio']) {
    const host = await createRealDshWebHost(t, { withSessionReferences: true })
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(bot => bot.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR28', role: 'Writer' })).body.value
    const refSourceD = (await host.postBot('create-bot', { name: 'RefSourceR28D', role: 'Source' })).body.value
    const refSourceE = (await host.postBot('create-bot', { name: 'RefSourceR28E', role: 'Source' })).body.value
    const refSourceF = (await host.postBot('create-bot', { name: 'RefSourceR28F', role: 'Source' })).body.value
    const stateBots = (await host.postBot('state', {})).body.value.bots
    const refSidD = stateBots.find(b => b.id === refSourceD.id).sessionId
    const refSidE = stateBots.find(b => b.id === refSourceE.id).sessionId
    const refSidF = stateBots.find(b => b.id === refSourceF.id).sessionId
    const room = (await host.postBot('create-room', { name: 'R28MultiEioFifo', members: [chief.id, writer.id] })).body.value
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const book = `group-${room.id}`

    const tag = mode.replaceAll('-', '')
    const refD = `r28refd${tag}${randomUUID().replaceAll('-', '')}`
    const refE = `r28refe${tag}${randomUUID().replaceAll('-', '')}`
    const refF = `r28reff${tag}${randomUUID().replaceAll('-', '')}`
    for (const [targetRefSid, refText] of [[refSidD, refD], [refSidE, refE], [refSidF, refF]]) {
      assert.deepEqual((await host.postBot('send', { sessionId: targetRefSid, requestId: randomUUID(), text: refText })).body, { ok: true, value: true })
      const { agent: refAgent } = await host.root.sessionController.resolveAgent(targetRefSid)
      await refAgent.whenIdle()
      assert.equal(await host.root.sessions.flush(refAgent.session), true)
    }

    const ridB = randomUUID()
    const ridD = randomUUID()
    const ridE = randomUUID()
    const ridF = randomUUID()
    const markerB = `r28b${tag}${randomUUID().replaceAll('-', '')}`
    const markerP = `r28p${tag}${randomUUID().replaceAll('-', '')}`
    const markerD = `r28d${tag}${randomUUID().replaceAll('-', '')}`
    const markerE = `r28e${tag}${randomUUID().replaceAll('-', '')}`
    const markerF = `r28f${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ = `r28q${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ1 = `r28q1${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ2 = `r28q2${tag}${randomUUID().replaceAll('-', '')}`
    const textB = `@${writer.name} ${markerB}`
    const textD = `@${writer.name} ${markerD} ${formatSessionReferenceMention({ sessionId: refSidD, label: 'RefD' })}`
    const textE = `@${writer.name} ${markerE} ${formatSessionReferenceMention({ sessionId: refSidE, label: 'RefE' })}`
    const textF = `@${writer.name} ${markerF} ${formatSessionReferenceMention({ sessionId: refSidF, label: 'RefF' })}`

    const realDeliver = host.rt.deliver
    const realGoalDrive = host.rt.goalDrive
    const realSave = host.rt.save
    const realWriteFile = fsPromises.writeFile
    const atWriterB = Promise.withResolvers()
    const releaseWriterB = Promise.withResolvers()
    const atFinalizingB = Promise.withResolvers()
    const releaseFinalizingB = Promise.withResolvers()
    const atOpeningP = Promise.withResolvers()
    const releaseOpeningP = Promise.withResolvers()
    let pausedFinalizing = false
    let pausedOpeningP = false
    let armedTag = null
    const eioFired = new Set()
    const deliveryOrder = []

    host.rt.deliver = async function (args) {
      if (args.roomId === room.id) {
        if (args.toId === writer.id && args.text.includes(markerB)) {
          atWriterB.resolve()
          await releaseWriterB.promise
        }
        const currentSection = args.text.split('This round so far').at(-1) ?? args.text
        if (args.toId === writer.id && currentSection.includes(markerP)) deliveryOrder.push('P')
        if (args.toId === writer.id && currentSection.includes(markerD)) deliveryOrder.push('D')
        if (args.toId === writer.id && currentSection.includes(markerE)) deliveryOrder.push('E')
        if (args.toId === writer.id && currentSection.includes(markerF)) deliveryOrder.push('F')
        if (args.toId === chief.id && currentSection.includes(markerQ)) deliveryOrder.push('Q')
        if (args.toId === chief.id && currentSection.includes(markerQ1)) deliveryOrder.push('Q1')
        if (args.toId === chief.id && currentSection.includes(markerQ2)) deliveryOrder.push('Q2')
      }
      return realDeliver.call(this, args)
    }
    host.rt.goalDrive = async function (targetRoom, targetRound, ...rest) {
      if (targetRoom?.id === room.id && !pausedFinalizing && targetRound?.userIdentities?.has(`rpc:${ridB}`)) {
        pausedFinalizing = true
        atFinalizingB.resolve()
        await releaseFinalizingB.promise
      }
      return realGoalDrive?.call(this, targetRoom, targetRound, ...rest)
    }
    host.rt.save = async function (...args) {
      const active = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
      if (pausedFinalizing && active?.starting === true) {
        if (active.hasReferences !== true && active.userIdentities?.size === 0 && !eioFired.has('P')) {
          if (mode === 'join-during-p-eio' && !pausedOpeningP) {
            pausedOpeningP = true
            atOpeningP.resolve()
            await releaseOpeningP.promise
          }
          armedTag = 'P'
        } else if ((mode === 'p-and-e-eio' || mode === 'stop-after-e-eio') && active.userIdentities?.has(`rpc:${ridE}`) && !eioFired.has('E')) {
          armedTag = 'E'
        } else if (mode === 'interleaved-p-and-d-eio' && active.userIdentities?.has(`rpc:${ridD}`) && !eioFired.has('D')) {
          armedTag = 'D'
        }
      }
      try {
        return await realSave.apply(this, args)
      } finally {
        armedTag = null
      }
    }
    fsPromises.writeFile = async function (path, data, ...rest) {
      if (
        armedTag !== null
        && !eioFired.has(armedTag)
        && typeof path === 'string'
        && path.startsWith(join(host.baseDir, 'bot-home') + sep)
        && path.includes('state.json')
      ) {
        eioFired.add(armedTag)
        throw Object.assign(new Error(`R28 opening state.json EIO (${armedTag})`), { code: 'EIO' })
      }
      return realWriteFile.call(this, path, data, ...rest)
    }
    syncBuiltinESMExports()
    t.after(() => {
      releaseWriterB.resolve()
      releaseFinalizingB.resolve()
      releaseOpeningP.resolve()
      host.rt.deliver = realDeliver
      host.rt.goalDrive = realGoalDrive
      host.rt.save = realSave
      fsPromises.writeFile = realWriteFile
      syncBuiltinESMExports()
    })

    // Start round B, pause at Writer deliver, then release into `finalizing` (paused at `goalDrive`).
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    await Promise.race([atWriterB.promise, delay(6000).then(() => assert.fail('B deliver gate not reached'))])
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()
    releaseWriterB.resolve()
    await Promise.race([atFinalizingB.promise, delay(6000).then(() => assert.fail('B finalizing gate not reached'))])

    const waitRelay = async (fn, label) => {
      const before = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
      await fn()
      await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length >= before + 1, 6000, label)
      await agent.whenIdle()
    }

    if (mode === 'p-and-e-eio' || mode === 'stop-after-e-eio') {
      await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(chief.id), markerP, { externalPost: true, route: { kind: 'call', to: [writer.id] } }), 'P relay')
      await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true }), 'D relay')
      await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true }), 'E relay')
      await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF, text: textF })).body, { ok: true, value: true }), 'F relay')
      await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ, { externalPost: true, route: { kind: 'call', to: [chief.id] } }), 'Q relay')
      assert.equal(await host.root.sessions.flush(agent.session), true)
    } else if (mode === 'interleaved-p-and-d-eio') {
      await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(chief.id), markerP, { externalPost: true, route: { kind: 'call', to: [writer.id] } }), 'P relay')
      await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true }), 'D relay')
      await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ1, { externalPost: true, route: { kind: 'call', to: [chief.id] } }), 'Q1 relay')
      await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true }), 'E relay')
      await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ2, { externalPost: true, route: { kind: 'call', to: [chief.id] } }), 'Q2 relay')
      assert.equal(await host.root.sessions.flush(agent.session), true)
    } else {
      // `join-during-p-eio`: `[P, D, E]` sit in `laterPosts` during B finalizing; once P enters
      // opening `rt.save()`, a new Bot call `Q` arrives via `group_relay -> joinRound` and awaits
      // `P.ready`. When P throws EIO, `joinRound` must prepend `laterPosts` (`[D, E]`) before `Q`
      // so actual delivery & persisted rounds stay strictly `D -> E -> Q`.
      await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(chief.id), markerP, { externalPost: true, route: { kind: 'call', to: [writer.id] } }), 'P relay')
      await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true }), 'D relay')
      await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true }), 'E relay')
      assert.equal(await host.root.sessions.flush(agent.session), true)
      releaseFinalizingB.resolve()
      await Promise.race([atOpeningP.promise, delay(6000).then(() => assert.fail('P opening save gate not reached'))])
      const toolCallsBeforeQ = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/call').length
      const lateQPromise = host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ, { externalPost: true, route: { kind: 'call', to: [chief.id] } })
      await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/call').length >= toolCallsBeforeQ + 1, 6000, 'Q group_relay tool/call')
      await delay(50)
      releaseOpeningP.resolve()
      await lateQPromise
    }

    if (mode !== 'join-during-p-eio') releaseFinalizingB.resolve()

    if (mode === 'stop-after-e-eio') {
      await settle(() => eioFired.has('P') && eioFired.has('E'), 9000, 'P and E opening EIOs did not fire')
      assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })
      await delay(500)
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true })
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF, text: textF })).body, { ok: true, value: true })
      await delay(400)
      const wSid = host.rt.roomOf(room.id).sessions[writer.id]
      const wAgent = host.root.get('agents')?.get(wSid)
      if (wAgent) { await wAgent.whenIdle(); assert.equal(await host.root.sessions.flush(wAgent.session), true) }
      const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      const wEv = await witness.rt.readSessionEvidence(wSid, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(roomInputs(wEv.events).filter(ev => textOf(ev.data).includes(markerE) || textOf(ev.data).includes(markerF)).length, 0, 'stopped E/F must not revive after E opening EIO')
      continue
    }

    if (mode === 'p-and-e-eio') {
      await settle(() => (
        eioFired.has('P') && eioFired.has('E')
        && !host.rt.roomActive(room.id)
        && deliveryOrder.includes('D') && deliveryOrder.includes('E') && deliveryOrder.includes('F') && deliveryOrder.includes('Q')
      ), 12000, `p-and-e-eio did not finish (eio=${[...eioFired].join(',')}, seen=${deliveryOrder.join(',')})`)
    } else if (mode === 'interleaved-p-and-d-eio') {
      await settle(() => (
        eioFired.has('P') && eioFired.has('D')
        && !host.rt.roomActive(room.id)
        && deliveryOrder.includes('D') && deliveryOrder.includes('Q1') && deliveryOrder.includes('E') && deliveryOrder.includes('Q2')
      ), 12000, `interleaved-p-and-d-eio did not finish (eio=${[...eioFired].join(',')}, seen=${deliveryOrder.join(',')})`)
    } else {
      await settle(() => (
        eioFired.has('P')
        && !host.rt.roomActive(room.id)
        && deliveryOrder.includes('D') && deliveryOrder.includes('E') && deliveryOrder.includes('Q')
      ), 12000, `join-during-p-eio did not finish (eio=${[...eioFired].join(',')}, seen=${deliveryOrder.join(',')})`)
    }

    for (const bot of [chief, writer]) {
      const mSid = host.rt.roomOf(room.id).sessions[bot.id]
      const mAgent = host.root.get('agents')?.get(mSid)
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await host.root.sessions.flush(mAgent.session), true) }
    }
    await host.rt.ledger.flush()

    const records = host.rt.ledger.records(book)
    const rounds = records.filter(r => r.event === 'round')
    const roundForMarker = (marker) => {
      const line = records.find(r => r.event === undefined && Number.isInteger(r.seq) && typeof r.text === 'string' && r.text.includes(marker))
      assert.ok(line !== undefined, `${mode}: ledger line for ${marker} missing`)
      return rounds.findIndex(r => r.from <= line.seq && r.to >= line.seq && !(r.userIdentities?.length > 0))
    }

    if (mode === 'p-and-e-eio') {
      assert.deepEqual(deliveryOrder, ['D', 'E', 'F', 'Q'], 'P+E opening EIO must keep strict D -> E -> F -> Q order')
      const idxD = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridD}`))
      const idxE = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridE}`))
      const idxF = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridF}`))
      const idxQ = roundForMarker(markerQ)
      assert.ok(idxD >= 0 && idxE > idxD && idxF > idxE && idxQ > idxF, `p-and-e-eio: persisted rounds must order D < E < F < Q (${idxD}, ${idxE}, ${idxF}, ${idxQ})`)

      for (const [rid, text] of [[ridD, textD], [ridE, textE], [ridF, textF]]) {
        assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
      }
      await delay(300)

      const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      const wEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
      const cEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
      for (const [label, rid, marker, ownRef, otherRefs] of [
        ['D', ridD, markerD, refD, [refE, refF]],
        ['E', ridE, markerE, refE, [refD, refF]],
        ['F', ridF, markerF, refF, [refD, refE]],
      ]) {
        const inputs = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${rid}`) || textOf(ev.data).includes(marker))
        assert.equal(inputs.length, 1, `p-and-e-eio: Writer must receive ${label} strictly once`)
        assert.equal(copiesOf(textOf(inputs[0].data), marker), 1)
        assert.equal(textOf(inputs[0].data).includes(ownRef), true, `p-and-e-eio: Writer ${label} must preserve ${ownRef}`)
        for (const other of otherRefs) assert.equal(textOf(inputs[0].data).includes(other), false, `p-and-e-eio: Writer ${label} must isolate ${other}`)
      }
      const cInputsQ = roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQ))
      assert.equal(cInputsQ.length, 1)
      assert.equal(textOf(cInputsQ[0].data).includes('Conversations the user referenced in this round:'), false)
    } else if (mode === 'interleaved-p-and-d-eio') {
      assert.deepEqual(deliveryOrder, ['D', 'Q1', 'E', 'Q2'], 'P+D opening EIO must keep strict D -> Q1 -> E -> Q2 order')
      const idxD = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridD}`))
      const idxQ1 = roundForMarker(markerQ1)
      const idxE = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridE}`))
      const idxQ2 = roundForMarker(markerQ2)
      assert.ok(idxD >= 0 && idxQ1 > idxD && idxE > idxQ1 && idxQ2 > idxE, `interleaved-p-and-d-eio: persisted rounds must order D < Q1 < E < Q2 (${idxD}, ${idxQ1}, ${idxE}, ${idxQ2})`)

      for (const [rid, text] of [[ridD, textD], [ridE, textE]]) {
        assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
      }
      await delay(300)

      const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      const wEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
      const cEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
      const wD = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`) || textOf(ev.data).includes(markerD))
      const wE = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridE}`) || textOf(ev.data).includes(markerE))
      assert.equal(wD.length, 1)
      assert.equal(textOf(wD[0].data).includes(refD), true)
      assert.equal(textOf(wD[0].data).includes(refE), false)
      assert.equal(wE.length, 1)
      assert.equal(textOf(wE[0].data).includes(refE), true)
      assert.equal(textOf(wE[0].data).includes(refD), false)
      const cQ1 = roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQ1))
      const cQ2 = roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQ2))
      assert.equal(cQ1.length, 1, 'Chief must receive Q1 in its own persisted input')
      assert.equal(cQ2.length, 1, 'Chief must receive Q2 in its own persisted input')
      assert.notEqual(cQ1[0], cQ2[0], 'Q1 and Q2 must not merge into the same Chief input')
      assert.equal(textOf(cQ1[0].data).includes(markerQ2), false)
      assert.equal(textOf(cQ2[0].data).includes(markerQ1), false)
      assert.equal(textOf(cQ1[0].data).includes('Conversations the user referenced in this round:'), false)
      assert.equal(textOf(cQ2[0].data).includes('Conversations the user referenced in this round:'), false)
    } else {
      assert.deepEqual(deliveryOrder, ['D', 'E', 'Q'], 'joinRound during P opening EIO must prepend laterPosts [D, E] before Q')
      const idxD = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridD}`))
      const idxE = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridE}`))
      const idxQ = roundForMarker(markerQ)
      assert.ok(idxD >= 0 && idxE > idxD && idxQ > idxE, `join-during-p-eio: persisted rounds must order D < E < Q (${idxD}, ${idxE}, ${idxQ})`)

      for (const [rid, text] of [[ridD, textD], [ridE, textE]]) {
        assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
      }
      await delay(300)

      const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      const wEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
      const cEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
      const wD = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`) || textOf(ev.data).includes(markerD))
      const wE = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridE}`) || textOf(ev.data).includes(markerE))
      assert.equal(wD.length, 1)
      assert.equal(textOf(wD[0].data).includes(refD), true)
      assert.equal(textOf(wD[0].data).includes(refE), false)
      assert.equal(wE.length, 1)
      assert.equal(textOf(wE[0].data).includes(refE), true)
      assert.equal(textOf(wE[0].data).includes(refD), false)
      const cQ = roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQ))
      assert.equal(cQ.length, 1)
      assert.equal(textOf(cQ[0].data).includes('Conversations the user referenced in this round:'), false)
    }
  }
})

test('PR #3128 R29 P1-1: temporarily unready head D (appendFile EIO or timed cold receipt read error) preserves strict D -> Q1 -> E -> Q2 FIFO without E jumping ahead or merging Q1+Q2', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  for (const mode of ['d-append-eio', 'd-cold-receipt-unreadable-timed']) {
    const seedHost = await createRealDshWebHost(t, { withSessionReferences: true })
    const seedRoster = (await seedHost.postBot('state', {})).body.value
    const chief = seedRoster.bots.find(bot => bot.id === seedRoster.mainBotId)
    const writer = (await seedHost.postBot('create-bot', { name: 'WriterR29', role: 'Writer' })).body.value
    const reviewer = (await seedHost.postBot('create-bot', { name: 'ReviewerR29', role: 'Reviewer' })).body.value
    const refSourceD = (await seedHost.postBot('create-bot', { name: 'RefSourceR29D', role: 'Source' })).body.value
    const refSourceE = (await seedHost.postBot('create-bot', { name: 'RefSourceR29E', role: 'Source' })).body.value
    const seedBots = (await seedHost.postBot('state', {})).body.value.bots
    const refSidD = seedBots.find(b => b.id === refSourceD.id).sessionId
    const refSidE = seedBots.find(b => b.id === refSourceE.id).sessionId
    const room = (await seedHost.postBot('create-room', { name: 'R29HeadBlockedFifo', members: [chief.id, writer.id, reviewer.id] })).body.value
    const tag = mode.replaceAll('-', '')
    const refD = `r29refd${tag}${randomUUID().replaceAll('-', '')}`
    const refE = `r29refe${tag}${randomUUID().replaceAll('-', '')}`
    for (const [targetRefSid, refText] of [[refSidD, refD], [refSidE, refE]]) {
      assert.deepEqual((await seedHost.postBot('send', { sessionId: targetRefSid, requestId: randomUUID(), text: refText })).body, { ok: true, value: true })
      const { agent: refAgent } = await seedHost.root.sessionController.resolveAgent(targetRefSid)
      await refAgent.whenIdle()
      assert.equal(await seedHost.root.sessions.flush(refAgent.session), true)
    }

    let host = seedHost
    let coldWriterSid
    if (mode === 'd-cold-receipt-unreadable-timed') {
      // Establish a real persisted Writer group session on disk, then restart into a cold host
      // so Writer's member session is genuinely cold when reconciliation inspects it.
      const warmMarker = `r29warm${randomUUID().replaceAll('-', '')}`
      assert.deepEqual((await seedHost.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${writer.name} ${warmMarker}` })).body, { ok: true, value: true })
      await settle(() => !seedHost.rt.roomActive(room.id) && seedHost.rt.roomOf(room.id).sessions[writer.id] !== undefined, 6000, 'warm writer round')
      coldWriterSid = seedHost.rt.roomOf(room.id).sessions[writer.id]
      const wAgent = seedHost.root.get('agents')?.get(coldWriterSid)
      if (wAgent) { await wAgent.whenIdle(); assert.equal(await seedHost.root.sessions.flush(wAgent.session), true) }
      const rAgent = seedHost.root.get('agents')?.get(seedHost.rt.sessionOfRoom(seedHost.rt.roomOf(room.id)))
      if (rAgent) { await rAgent.whenIdle(); assert.equal(await seedHost.root.sessions.flush(rAgent.session), true) }
      await seedHost.rt.ledger.flush()
      host = await createRealDshWebHost(t, { baseDir: seedHost.snapshotCrashDisk(), withSessionReferences: true })
      assert.equal(host.root.get('agents')?.get(coldWriterSid), undefined, 'Writer session must be cold after restart')
    }

    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const book = `group-${room.id}`
    const ridB = randomUUID()
    const ridD = randomUUID()
    const ridE = randomUUID()
    const markerB = `r29b${tag}${randomUUID().replaceAll('-', '')}`
    const markerP = `r29p${tag}${randomUUID().replaceAll('-', '')}`
    const markerD = `r29d${tag}${randomUUID().replaceAll('-', '')}`
    const markerE = `r29e${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ1 = `r29q1${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ2 = `r29q2${tag}${randomUUID().replaceAll('-', '')}`
    // Target Chief in round B so Writer stays cold in `d-cold-receipt-unreadable-timed`.
    const textB = `@${chief.name} ${markerB}`
    const textD = `@${writer.name} ${markerD} ${formatSessionReferenceMention({ sessionId: refSidD, label: 'RefD' })}`
    const textE = `@${reviewer.name} ${markerE} ${formatSessionReferenceMention({ sessionId: refSidE, label: 'RefE' })}`

    const realDeliver = host.rt.deliver
    const realGoalDrive = host.rt.goalDrive
    const realSave = host.rt.save
    const realWriteFile = fsPromises.writeFile
    const realAppendFile = installLedgerAppendHook()
    const realReadEvidence = host.rt.readSessionEvidence
    const realQueryStatus = host.rt.queryDeliveryStatus
    const atChiefB = Promise.withResolvers()
    const releaseChiefB = Promise.withResolvers()
    const atFinalizingB = Promise.withResolvers()
    const releaseFinalizingB = Promise.withResolvers()
    let pausedFinalizing = false
    // Bind the opening EIO to holder identity, not to ambient timing, and raise it
    // at the real `writeFile` injection point — a genuine state.json EIO is a
    // serialized shared write failing inside the store (snapshotting, revision,
    // merge-queue and temp-write/rename semantics all in play), never a per-caller
    // pre-save throw (#3737 review). The chain below keeps the #3663 race closed:
    // the write the EIO lands on is provably the one P's opening save settles on.
    let armedPHolder = null
    let pOpeningSaveArmed = false
    let pOpeningSaveSettled = false
    let pEioCount = 0
    let dAppendEioCount = 0
    let readFaultActive = false
    let readFaultTimer = null
    let readFaultHits = 0
    const deliveryOrder = []

    host.rt.deliver = async function (args) {
      if (args.roomId === room.id) {
        if (args.toId === chief.id && args.text.includes(markerB)) {
          atChiefB.resolve()
          await releaseChiefB.promise
        }
        const currentSection = args.text.split('This round so far').at(-1) ?? args.text
        if (args.toId === writer.id && currentSection.includes(markerP)) deliveryOrder.push('P')
        if (args.toId === writer.id && currentSection.includes(markerD)) deliveryOrder.push('D')
        if (args.toId === reviewer.id && currentSection.includes(markerE)) deliveryOrder.push('E')
        if (args.toId === chief.id && currentSection.includes(markerQ1)) deliveryOrder.push('Q1')
        if (args.toId === chief.id && currentSection.includes(markerQ2)) deliveryOrder.push('Q2')
      }
      return realDeliver.call(this, args)
    }
    host.rt.goalDrive = async function (targetRoom, targetRound, ...rest) {
      if (targetRoom?.id === room.id && !pausedFinalizing && targetRound?.userIdentities?.has(`rpc:${ridB}`)) {
        pausedFinalizing = true
        atFinalizingB.resolve()
        await releaseFinalizingB.promise
      }
      return realGoalDrive?.call(this, targetRoom, targetRound, ...rest)
    }
    host.rt.save = async function (...args) {
      const active = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
      // Pin the exact P holder the first time a starting round is observed under
      // the finalizing gate. Saves that entered before P existed (already queued
      // in the store when the gate lifts) can never arm retroactively.
      if (
        armedPHolder === null
        && pausedFinalizing
        && active?.starting === true
        && active.hasReferences !== true
        && active.userIdentities?.size === 0
        && pEioCount === 0
      ) {
        armedPHolder = active
      }
      // The first save entered while the pinned holder is still the active
      // starting round is P's opening save: startRound registers the holder
      // synchronously and runRoundFrom reaches its opening `rt.save()` without
      // yielding to unrelated work, so no ambient save can slip in ahead of it.
      // The save itself is NOT where the failure is raised — it only opens the
      // fault window; the `writeFile` hook below fails the real serialized write.
      // Only the exact entry that opened the window may close it: a later ambient
      // save observed under the same holder must not disarm the hook mid-flight.
      let isPOpeningSave = false
      if (armedPHolder !== null && active === armedPHolder && armedPHolder.starting === true && !pOpeningSaveArmed && !pOpeningSaveSettled) {
        pOpeningSaveArmed = true
        isPOpeningSave = true
      }
      try {
        return await realSave.apply(this, args)
      } finally {
        if (isPOpeningSave) {
          pOpeningSaveArmed = false
          pOpeningSaveSettled = true
          // Arm the transient cold-receipt read fault only after P's opening
          // save settles with EIO, and leave its release timer unstarted until
          // D actually observes the fault below.
          if (pEioCount >= 1 && mode === 'd-cold-receipt-unreadable-timed') {
            readFaultActive = true
          }
        }
      }
    }
    // A real state.json EIO is a serialized shared write failing inside the store —
    // through snapshotting, `state.revision`, the merge queue and the temp
    // write/rename — not a per-caller pre-save throw. Fail exactly the write P's
    // opening save settles on: it provably carries P's opening mutation (markerP in
    // room.log), because store snapshots are taken when a write RUNS and the write
    // chain is strictly serialized. Any write that started before P mutated (the
    // straggler that consumed the shot in #3663) snapshotted markerP-free state and
    // is excluded by content, while every write P can settle on — the one it
    // created, a queued write it joined, or that write's join-retry — carries it.
    // The hook fires on every qualifying write until the opening save settles, so a
    // joined write's single retry fails too and the opening save rejects with EIO
    // in both the creator and the joiner case, exactly like consecutive real disk
    // failures of one save chain — never an unrelated caller's pre-save throw.
    fsPromises.writeFile = async function (path, data, ...rest) {
      if (
        pOpeningSaveArmed
        && typeof path === 'string'
        && path.startsWith(join(host.baseDir, 'bot-home') + sep)
        && path.includes('state.json')
        && typeof data === 'string'
        && data.includes(markerP)
      ) {
        pEioCount += 1
        throw Object.assign(new Error('R29 opening state.json EIO (P)'), { code: 'EIO' })
      }
      return realWriteFile.call(this, path, data, ...rest)
    }
    if (mode === 'd-append-eio') {
      realAppendFile.set(async (path, data, proceed) => {
        if (
          // `>= 1`, not exactly one: when P's opening save joined an already queued
          // write, the join-retry chain fails TWO writes before settling rejected —
          // the D reconstruction head must still arm after either chain shape.
          pEioCount >= 1
          && dAppendEioCount === 0
          && typeof path === 'string'
          && path.startsWith(join(host.baseDir, 'bot-home') + sep)
          && path.includes(book)
          && typeof data === 'string'
          && data.includes(ridD)
          && data.includes('"dispatch":"pending"')
        ) {
          dAppendEioCount += 1
          throw Object.assign(new Error('R29 D pending reconstruction appendFile EIO'), { code: 'EIO' })
        }
        return proceed()
      })
    } else {
      const ioErr = Object.assign(new Error('R29 transient cold writer receipt EIO'), { code: 'EIO' })
      // Start the 350ms release window only once D actually hits the cold-receipt
      // read fault: a delayed EIO return/retry (e.g. >350ms) must not let the
      // fault expire before D observes it, while both readSessionEvidence and its
      // immediate queryDeliveryStatus fallback still fail during the window.
      const startReadFaultRelease = () => {
        if (readFaultTimer === null) {
          readFaultTimer = setTimeout(() => { readFaultActive = false }, 350)
        }
      }
      host.rt.readSessionEvidence = async (targetSid, ...rest) => {
        if (readFaultActive && targetSid === coldWriterSid) {
          readFaultHits += 1
          startReadFaultRelease()
          return { status: 'error', error: ioErr }
        }
        return realReadEvidence(targetSid, ...rest)
      }
      host.rt.queryDeliveryStatus = async (targetSid, ...rest) => {
        if (readFaultActive && targetSid === coldWriterSid) {
          readFaultHits += 1
          startReadFaultRelease()
          throw ioErr
        }
        return realQueryStatus(targetSid, ...rest)
      }
    }
    syncBuiltinESMExports()
    t.after(() => {
      if (readFaultTimer !== null) clearTimeout(readFaultTimer)
      releaseChiefB.resolve()
      releaseFinalizingB.resolve()
      host.rt.deliver = realDeliver
      host.rt.goalDrive = realGoalDrive
      host.rt.save = realSave
      host.rt.readSessionEvidence = realReadEvidence
      host.rt.queryDeliveryStatus = realQueryStatus
      fsPromises.writeFile = realWriteFile
      realAppendFile.restore()
      syncBuiltinESMExports()
    })

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    await Promise.race([atChiefB.promise, delay(6000).then(() => assert.fail('B deliver gate not reached'))])
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()
    releaseChiefB.resolve()
    await Promise.race([atFinalizingB.promise, delay(6000).then(() => assert.fail('B finalizing gate not reached'))])

    const waitRelay = async (fn, label) => {
      const before = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
      await fn()
      await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length >= before + 1, 6000, label)
      await agent.whenIdle()
    }
    await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(chief.id), markerP, { externalPost: true, route: { kind: 'call', to: [writer.id] } }), 'P relay')
    await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true }), 'D relay')
    await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ1, { externalPost: true, route: { kind: 'call', to: [chief.id] } }), 'Q1 relay')
    await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true }), 'E relay')
    await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(reviewer.id), markerQ2, { externalPost: true, route: { kind: 'call', to: [chief.id] } }), 'Q2 relay')
    assert.equal(await host.root.sessions.flush(agent.session), true)

    releaseFinalizingB.resolve()
    await settle(() => (
      // Recovery must follow at least one injected opening write failure; the count
      // itself is chain-shape dependent (1 for a creator write, 2 for a joined
      // write plus its retry), so the gate checks occurrence, not an exact count.
      pEioCount >= 1
      && (mode === 'd-append-eio' ? dAppendEioCount === 1 : readFaultHits > 0 && !readFaultActive)
      && !host.rt.roomActive(room.id)
      && deliveryOrder.includes('D')
      && deliveryOrder.includes('Q1')
      && deliveryOrder.includes('E')
      && deliveryOrder.includes('Q2')
    ), 15000, `${mode}: automatic recovery did not complete (pEio=${pEioCount}, dEio=${dAppendEioCount}, readHits=${readFaultHits}, seen=${deliveryOrder.join(',')})`)

    for (const bot of [chief, writer, reviewer]) {
      const mSid = host.rt.roomOf(room.id).sessions[bot.id]
      const mAgent = host.root.get('agents')?.get(mSid)
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await host.root.sessions.flush(mAgent.session), true) }
    }
    await host.rt.ledger.flush()

    assert.deepEqual(deliveryOrder, ['D', 'Q1', 'E', 'Q2'], `${mode}: must preserve strict D -> Q1 -> E -> Q2 delivery order`)
    const records = host.rt.ledger.records(book)
    const rounds = records.filter(r => r.event === 'round')
    const roundForMarker = (marker) => {
      const line = records.find(r => r.event === undefined && Number.isInteger(r.seq) && typeof r.text === 'string' && r.text.includes(marker))
      assert.ok(line !== undefined, `${mode}: ledger line for ${marker} missing`)
      return rounds.findIndex(r => r.from <= line.seq && r.to >= line.seq && !(r.userIdentities?.length > 0))
    }
    const idxD = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridD}`))
    const idxQ1 = roundForMarker(markerQ1)
    const idxE = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridE}`))
    const idxQ2 = roundForMarker(markerQ2)
    assert.ok(idxD >= 0 && idxQ1 > idxD && idxE > idxQ1 && idxQ2 > idxE, `${mode}: persisted rounds must order D < Q1 < E < Q2 (${idxD}, ${idxQ1}, ${idxE}, ${idxQ2})`)

    // Same-ID retries remain idempotent.
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true })
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true })
    await delay(300)

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
    const wEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const rEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[reviewer.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const cEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const wD = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`) || textOf(ev.data).includes(markerD))
    const rE = roomInputs(rEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridE}`) || textOf(ev.data).includes(markerE))
    assert.equal(wD.length, 1, `${mode}: Writer must receive D once`)
    assert.equal(copiesOf(textOf(wD[0].data), markerD), 1)
    assert.equal(textOf(wD[0].data).includes(refD), true)
    assert.equal(textOf(wD[0].data).includes(refE), false)
    assert.equal(rE.length, 1, `${mode}: Reviewer must receive E once`)
    assert.equal(copiesOf(textOf(rE[0].data), markerE), 1)
    assert.equal(textOf(rE[0].data).includes(refE), true)
    assert.equal(textOf(rE[0].data).includes(refD), false)
    const cQ1 = roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQ1))
    const cQ2 = roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQ2))
    assert.equal(cQ1.length, 1, `${mode}: Chief must receive Q1 in its own persisted input`)
    assert.equal(cQ2.length, 1, `${mode}: Chief must receive Q2 in its own persisted input`)
    assert.notEqual(cQ1[0], cQ2[0], `${mode}: Q1 and Q2 must not merge into the same Chief input`)
    assert.equal(textOf(cQ1[0].data).includes(markerQ2), false)
    assert.equal(textOf(cQ2[0].data).includes(markerQ1), false)
    assert.equal(textOf(cQ1[0].data).includes('Conversations the user referenced in this round:'), false)
    assert.equal(textOf(cQ2[0].data).includes('Conversations the user referenced in this round:'), false)
  }
})

test('PR #3128 R29 P1-2: stop-room-work cancels a dequeued Bot call waiting in joinRound on a starting round even when the opening save then fails with EIO, while post-stop work still runs', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  const host = await createRealDshWebHost(t, { withSessionReferences: true })
  const roster = (await host.postBot('state', {})).body.value
  const chief = roster.bots.find(bot => bot.id === roster.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR29Stop', role: 'Writer' })).body.value
  const refSourceD = (await host.postBot('create-bot', { name: 'RefSourceR29StopD', role: 'Source' })).body.value
  const refSourceE = (await host.postBot('create-bot', { name: 'RefSourceR29StopE', role: 'Source' })).body.value
  const stateBots = (await host.postBot('state', {})).body.value.bots
  const refSidD = stateBots.find(b => b.id === refSourceD.id).sessionId
  const refSidE = stateBots.find(b => b.id === refSourceE.id).sessionId
  const room = (await host.postBot('create-room', { name: 'R29StopInflightBot', members: [chief.id, writer.id] })).body.value
  const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const book = `group-${room.id}`

  const refD = `r29stoprefd${randomUUID().replaceAll('-', '')}`
  const refE = `r29stoprefe${randomUUID().replaceAll('-', '')}`
  for (const [targetRefSid, refText] of [[refSidD, refD], [refSidE, refE]]) {
    assert.deepEqual((await host.postBot('send', { sessionId: targetRefSid, requestId: randomUUID(), text: refText })).body, { ok: true, value: true })
    const { agent: refAgent } = await host.root.sessionController.resolveAgent(targetRefSid)
    await refAgent.whenIdle()
    assert.equal(await host.root.sessions.flush(refAgent.session), true)
  }

  const ridB = randomUUID()
  const ridD = randomUUID()
  const ridE = randomUUID()
  const markerB = `r29sb${randomUUID().replaceAll('-', '')}`
  const markerP = `r29sp${randomUUID().replaceAll('-', '')}`
  const markerD = `r29sd${randomUUID().replaceAll('-', '')}`
  const markerE = `r29se${randomUUID().replaceAll('-', '')}`
  const markerQ = `r29sq${randomUUID().replaceAll('-', '')}`
  const markerPostStop = `r29spost${randomUUID().replaceAll('-', '')}`
  const textB = `@${writer.name} ${markerB}`
  const textD = `@${writer.name} ${markerD} ${formatSessionReferenceMention({ sessionId: refSidD, label: 'RefD' })}`
  const textE = `@${writer.name} ${markerE} ${formatSessionReferenceMention({ sessionId: refSidE, label: 'RefE' })}`

  const realDeliver = host.rt.deliver
  const realGoalDrive = host.rt.goalDrive
  const realSave = host.rt.save
  const realWriteFile = fsPromises.writeFile
  const atWriterB = Promise.withResolvers()
  const releaseWriterB = Promise.withResolvers()
  const atFinalizingB = Promise.withResolvers()
  const releaseFinalizingB = Promise.withResolvers()
  const atOpeningP = Promise.withResolvers()
  const releaseOpeningP = Promise.withResolvers()
  let pausedFinalizing = false
  let pausedOpeningP = false
  let armedPDepth = 0
  let pEioCount = 0

  host.rt.deliver = async function (args) {
    if (args.roomId === room.id && args.toId === writer.id && args.text.includes(markerB)) {
      atWriterB.resolve()
      await releaseWriterB.promise
    }
    return realDeliver.call(this, args)
  }
  host.rt.goalDrive = async function (targetRoom, targetRound, ...rest) {
    if (targetRoom?.id === room.id && !pausedFinalizing && targetRound?.userIdentities?.has(`rpc:${ridB}`)) {
      pausedFinalizing = true
      atFinalizingB.resolve()
      await releaseFinalizingB.promise
    }
    return realGoalDrive?.call(this, targetRoom, targetRound, ...rest)
  }
  host.rt.save = async function (...args) {
    const active = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
    let armHere = false
    if (pausedFinalizing && active?.starting === true && active.hasReferences !== true && active.userIdentities?.size === 0 && !pausedOpeningP) {
      pausedOpeningP = true
      atOpeningP.resolve()
      await releaseOpeningP.promise
      armHere = true
      armedPDepth += 1
    }
    try {
      return await realSave.apply(this, args)
    } finally {
      if (armHere) armedPDepth -= 1
    }
  }
  fsPromises.writeFile = async function (path, data, ...rest) {
    if (
      armedPDepth > 0
      && pEioCount === 0
      && typeof path === 'string'
      && path.startsWith(join(host.baseDir, 'bot-home') + sep)
      && path.includes('state.json')
    ) {
      pEioCount += 1
      throw Object.assign(new Error('R29 opening state.json EIO (P)'), { code: 'EIO' })
    }
    return realWriteFile.call(this, path, data, ...rest)
  }
  syncBuiltinESMExports()
  t.after(() => {
    releaseWriterB.resolve()
    releaseFinalizingB.resolve()
    releaseOpeningP.resolve()
    host.rt.deliver = realDeliver
    host.rt.goalDrive = realGoalDrive
    host.rt.save = realSave
    fsPromises.writeFile = realWriteFile
    syncBuiltinESMExports()
  })

  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
  await Promise.race([atWriterB.promise, delay(6000).then(() => assert.fail('B deliver gate not reached'))])
  const { agent } = await host.root.sessionController.resolveAgent(sid)
  await agent.whenIdle()
  releaseWriterB.resolve()
  await Promise.race([atFinalizingB.promise, delay(6000).then(() => assert.fail('B finalizing gate not reached'))])

  const waitRelay = async (fn, label) => {
    const before = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
    await fn()
    await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length >= before + 1, 6000, label)
    await agent.whenIdle()
  }
  await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(chief.id), markerP, { externalPost: true, route: { kind: 'call', to: [writer.id] } }), 'P relay')
  await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true }), 'D relay')
  await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true }), 'E relay')
  assert.equal(await host.root.sessions.flush(agent.session), true)

  releaseFinalizingB.resolve()
  await Promise.race([atOpeningP.promise, delay(6000).then(() => assert.fail('P opening save gate not reached'))])

  // Dispatch Bot call Q while P is still paused in opening save; wait until Q's group_relay writes
  // its anchor and drains roomInbox (so Q is waiting inside joinRound on P.ready, tool/result not yet written).
  const anchorsBeforeQ = host.rt.ledger.records(book).filter(r => r.event === 'anchor').length
  const toolResultsBeforeQ = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
  const lateQPromise = host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ, { externalPost: true, route: { kind: 'call', to: [chief.id] } })
  await settle(() => (
    host.rt.ledger.records(book).filter(r => r.event === 'anchor').length >= anchorsBeforeQ + 1
    && (host.rt.roomInbox.get(room.id)?.length ?? 0) === 0
  ), 6000, 'Q group_relay anchor written and roomInbox drained')
  assert.equal(agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length, toolResultsBeforeQ, 'Q group_relay must still be awaiting P.ready')

  // Stop the entire room BEFORE releasing P's opening save.
  assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })
  const cancelledAfterStop = host.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true)
  assert.ok(cancelledAfterStop.some(r => r.rpcId === ridD), 'D cancellation must be persisted after stop')
  assert.ok(cancelledAfterStop.some(r => r.rpcId === ridE), 'E cancellation must be persisted after stop')

  // Now release P so its opening save throws EIO; Q must NOT open a round or deliver to Chief!
  releaseOpeningP.resolve()
  await lateQPromise
  await settle(() => pEioCount === 1 && !host.rt.roomActive(room.id), 6000, 'P opening EIO settle')
  await delay(500)
  await host.rt.ledger.flush()

  const chiefSidBeforeNew = host.rt.roomOf(room.id).sessions[chief.id]
  if (chiefSidBeforeNew !== undefined) {
    const cAgent = host.root.get('agents')?.get(chiefSidBeforeNew)
    if (cAgent) { await cAgent.whenIdle(); assert.equal(await host.root.sessions.flush(cAgent.session), true) }
    const cEv = await host.rt.readSessionEvidence(chiefSidBeforeNew, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQ)).length, 0, 'stopped in-flight Bot call Q must not deliver to Chief')
  }
  const roundsAfterStop = host.rt.ledger.records(book).filter(r => r.event === 'round')
  assert.equal(roundsAfterStop.length, 1, 'only round B should have completed on disk after stop')

  // Cold restart + same-ID retries for D/E still yield 0 deliveries.
  const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
  assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true })
  assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true })
  await delay(400)
  const wEvCold = await cold.rt.readSessionEvidence(cold.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(roomInputs(wEvCold.events).filter(ev => textOf(ev.data).includes(markerD) || textOf(ev.data).includes(markerE)).length, 0, 'stopped D/E must not revive on cold same-ID retry')

  // An independent fresh request AFTER stop must still run normally.
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${chief.name} ${markerPostStop}` })).body, { ok: true, value: true })
  await settle(() => !host.rt.roomActive(room.id) && host.rt.roomOf(room.id).sessions[chief.id] !== undefined, 6000, 'post-stop fresh request')
  const cSidAfter = host.rt.roomOf(room.id).sessions[chief.id]
  const cAgentAfter = host.root.get('agents')?.get(cSidAfter)
  if (cAgentAfter) { await cAgentAfter.whenIdle(); assert.equal(await host.root.sessions.flush(cAgentAfter.session), true) }
  const cEvAfter = await host.rt.readSessionEvidence(cSidAfter, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(roomInputs(cEvAfter.events).filter(ev => textOf(ev.data).includes(markerPostStop)).length, 1, 'fresh post-stop request must execute normally')
  assert.equal(roomInputs(cEvAfter.events).filter(ev => textOf(ev.data).includes(markerQ)).length, 0, 'stopped Q must still remain absent after fresh post-stop request')
})

test('PR #3128 R30 P1-1: partial delivery of multi-target head D holds laterPosts until remaining unreadable target finishes so same member persists D before Q1', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  const seedHost = await createRealDshWebHost(t, { withSessionReferences: true })
  const seedRoster = (await seedHost.postBot('state', {})).body.value
  const chief = seedRoster.bots.find(bot => bot.id === seedRoster.mainBotId)
  const writer = (await seedHost.postBot('create-bot', { name: 'WriterR30', role: 'Writer' })).body.value
  const third = (await seedHost.postBot('create-bot', { name: 'ThirdR30', role: 'Tester' })).body.value
  const reviewer = (await seedHost.postBot('create-bot', { name: 'ReviewerR30', role: 'Reviewer' })).body.value
  const refSourceD = (await seedHost.postBot('create-bot', { name: 'RefSourceR30D', role: 'Source' })).body.value
  const refSourceE = (await seedHost.postBot('create-bot', { name: 'RefSourceR30E', role: 'Source' })).body.value
  const seedBots = (await seedHost.postBot('state', {})).body.value.bots
  const refSidD = seedBots.find(b => b.id === refSourceD.id).sessionId
  const refSidE = seedBots.find(b => b.id === refSourceE.id).sessionId
  const room = (await seedHost.postBot('create-room', { name: 'R30PartialHeadFifo', members: [chief.id, writer.id, third.id, reviewer.id] })).body.value
  const refD = `r30refd${randomUUID().replaceAll('-', '')}`
  const refE = `r30refe${randomUUID().replaceAll('-', '')}`
  for (const [targetRefSid, refText] of [[refSidD, refD], [refSidE, refE]]) {
    assert.deepEqual((await seedHost.postBot('send', { sessionId: targetRefSid, requestId: randomUUID(), text: refText })).body, { ok: true, value: true })
    const { agent: refAgent } = await seedHost.root.sessionController.resolveAgent(targetRefSid)
    await refAgent.whenIdle()
    assert.equal(await seedHost.root.sessions.flush(refAgent.session), true)
  }

  // Establish a cold persisted session on disk for Third so reconciliation hits readSessionEvidence.
  assert.deepEqual((await seedHost.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${third.name} r30warm${randomUUID().replaceAll('-', '')}` })).body, { ok: true, value: true })
  await settle(() => !seedHost.rt.roomActive(room.id) && seedHost.rt.roomOf(room.id).sessions[third.id] !== undefined, 6000, 'warm third round')
  const coldThirdSid = seedHost.rt.roomOf(room.id).sessions[third.id]
  for (const targetSid of [coldThirdSid, seedHost.rt.sessionOfRoom(seedHost.rt.roomOf(room.id))]) {
    const a = seedHost.root.get('agents')?.get(targetSid)
    if (a) { await a.whenIdle(); assert.equal(await seedHost.root.sessions.flush(a.session), true) }
  }
  await seedHost.rt.ledger.flush()

  const host = await createRealDshWebHost(t, { baseDir: seedHost.snapshotCrashDisk(), withSessionReferences: true })
  assert.equal(host.root.get('agents')?.get(coldThirdSid), undefined, 'Third session must be cold after restart')
  const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const book = `group-${room.id}`

  const ridB = randomUUID()
  const ridD = randomUUID()
  const ridE = randomUUID()
  const markerB = `r30b${randomUUID().replaceAll('-', '')}`
  const markerP = `r30p${randomUUID().replaceAll('-', '')}`
  const markerD = `r30d${randomUUID().replaceAll('-', '')}`
  const markerE = `r30e${randomUUID().replaceAll('-', '')}`
  const markerQ1 = `r30q1${randomUUID().replaceAll('-', '')}`
  const markerQ2 = `r30q2${randomUUID().replaceAll('-', '')}`
  const textB = `@${chief.name} ${markerB}`
  const textD = `@${writer.name} @${third.name} ${markerD} ${formatSessionReferenceMention({ sessionId: refSidD, label: 'RefD' })}`
  const textE = `@${reviewer.name} ${markerE} ${formatSessionReferenceMention({ sessionId: refSidE, label: 'RefE' })}`

  const realDeliver = host.rt.deliver
  const realGoalDrive = host.rt.goalDrive
  const realSave = host.rt.save
  const realWriteFile = fsPromises.writeFile
  const realReadEvidence = host.rt.readSessionEvidence
  const realQueryStatus = host.rt.queryDeliveryStatus
  const atChiefB = Promise.withResolvers()
  const releaseChiefB = Promise.withResolvers()
  const atFinalizingB = Promise.withResolvers()
  const releaseFinalizingB = Promise.withResolvers()
  let pausedFinalizing = false
  let armedPDepth = 0
  let pEioCount = 0
  let readFaultActive = false
  let readFaultTimer = null
  let readFaultHits = 0
  const deliveryOrder = []

  host.rt.deliver = async function (args) {
    if (args.roomId === room.id) {
      if (args.toId === chief.id && args.text.includes(markerB)) {
        atChiefB.resolve()
        await releaseChiefB.promise
      }
      const currentSection = args.text.split('This round so far').at(-1) ?? args.text
      if (args.toId === writer.id && currentSection.includes(markerD)) deliveryOrder.push('D_writer')
      if (args.toId === third.id && currentSection.includes(markerD)) deliveryOrder.push('D_third')
      if (args.toId === third.id && currentSection.includes(markerQ1)) deliveryOrder.push('Q1')
      if (args.toId === reviewer.id && currentSection.includes(markerE)) deliveryOrder.push('E')
      if (args.toId === chief.id && currentSection.includes(markerQ2)) deliveryOrder.push('Q2')
    }
    const res = await realDeliver.call(this, args)
    // Start a 500ms heal timer ONLY AFTER Writer's partial delivery of D has completed,
    // ensuring Third stays unreadable across the entire boundary of D(Writer)'s round close.
    if (args.roomId === room.id && args.toId === writer.id && args.text.includes(markerD) && readFaultActive && readFaultTimer === null) {
      readFaultTimer = setTimeout(() => { readFaultActive = false }, 500)
    }
    return res
  }
  host.rt.goalDrive = async function (targetRoom, targetRound, ...rest) {
    if (targetRoom?.id === room.id && !pausedFinalizing && targetRound?.userIdentities?.has(`rpc:${ridB}`)) {
      pausedFinalizing = true
      atFinalizingB.resolve()
      await releaseFinalizingB.promise
    }
    return realGoalDrive?.call(this, targetRoom, targetRound, ...rest)
  }
  host.rt.save = async function (...args) {
    const active = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
    const armHere = pausedFinalizing && active?.starting === true && active.hasReferences !== true && active.userIdentities?.size === 0 && pEioCount === 0
    if (armHere) armedPDepth += 1
    try {
      return await realSave.apply(this, args)
    } finally {
      if (armHere) armedPDepth -= 1
    }
  }
  fsPromises.writeFile = async function (path, data, ...rest) {
    if (
      armedPDepth > 0
      && pEioCount === 0
      && typeof path === 'string'
      && path.startsWith(join(host.baseDir, 'bot-home') + sep)
      && path.includes('state.json')
    ) {
      pEioCount += 1
      readFaultActive = true
      throw Object.assign(new Error('R30 opening state.json EIO (P)'), { code: 'EIO' })
    }
    return realWriteFile.call(this, path, data, ...rest)
  }
  const ioErr = Object.assign(new Error('R30 transient cold Third receipt EIO'), { code: 'EIO' })
  host.rt.readSessionEvidence = async (targetSid, ...rest) => {
    if (readFaultActive && targetSid === coldThirdSid) {
      readFaultHits += 1
      return { status: 'error', error: ioErr }
    }
    return realReadEvidence(targetSid, ...rest)
  }
  host.rt.queryDeliveryStatus = async (targetSid, ...rest) => {
    if (readFaultActive && targetSid === coldThirdSid) {
      readFaultHits += 1
      throw ioErr
    }
    return realQueryStatus(targetSid, ...rest)
  }
  syncBuiltinESMExports()
  t.after(() => {
    if (readFaultTimer !== null) clearTimeout(readFaultTimer)
    releaseChiefB.resolve()
    releaseFinalizingB.resolve()
    host.rt.deliver = realDeliver
    host.rt.goalDrive = realGoalDrive
    host.rt.save = realSave
    host.rt.readSessionEvidence = realReadEvidence
    host.rt.queryDeliveryStatus = realQueryStatus
    fsPromises.writeFile = realWriteFile
    syncBuiltinESMExports()
  })

  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
  await Promise.race([atChiefB.promise, delay(6000).then(() => assert.fail('B deliver gate not reached'))])
  const { agent } = await host.root.sessionController.resolveAgent(sid)
  await agent.whenIdle()
  releaseChiefB.resolve()
  await Promise.race([atFinalizingB.promise, delay(6000).then(() => assert.fail('B finalizing gate not reached'))])

  const waitRelay = async (fn, label) => {
    const before = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
    await fn()
    await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length >= before + 1, 6000, label)
    await agent.whenIdle()
  }
  await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(chief.id), markerP, { externalPost: true, route: { kind: 'call', to: [writer.id] } }), 'P relay')
  await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true }), 'D relay')
  await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ1, { externalPost: true, route: { kind: 'call', to: [third.id] } }), 'Q1 relay')
  await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true }), 'E relay')
  await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(reviewer.id), markerQ2, { externalPost: true, route: { kind: 'call', to: [chief.id] } }), 'Q2 relay')
  assert.equal(await host.root.sessions.flush(agent.session), true)

  releaseFinalizingB.resolve()
  await settle(() => (
    pEioCount === 1
    && readFaultHits > 0
    && !readFaultActive
    && !host.rt.roomActive(room.id)
    && deliveryOrder.includes('D_writer')
    && deliveryOrder.includes('D_third')
    && deliveryOrder.includes('Q1')
    && deliveryOrder.includes('E')
    && deliveryOrder.includes('Q2')
  ), 15000, `R30 P1-1 did not finish (readHits=${readFaultHits}, seen=${deliveryOrder.join(',')})`)

  for (const bot of [chief, writer, third, reviewer]) {
    const mSid = host.rt.roomOf(room.id).sessions[bot.id]
    const mAgent = host.root.get('agents')?.get(mSid)
    if (mAgent) { await mAgent.whenIdle(); assert.equal(await host.root.sessions.flush(mAgent.session), true) }
  }
  await host.rt.ledger.flush()

  assert.deepEqual(deliveryOrder, ['D_writer', 'D_third', 'Q1', 'E', 'Q2'], 'partial D must finish Third before Q1/E/Q2 drain')

  // Same-ID retries remain idempotent.
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true })
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true })
  await delay(300)

  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
  const wEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
  const tEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[third.id], AbortSignal.timeout(5000), { preferPersisted: true })
  const rEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[reviewer.id], AbortSignal.timeout(5000), { preferPersisted: true })
  const cEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
  const wD = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`))
  assert.equal(wD.length, 1, 'Writer must receive D strictly once with no duplicate on Third retry')
  assert.equal(textOf(wD[0].data).includes(refD), true)
  const tRoomInputs = roomInputs(tEv.events)
  const tIdxD = tRoomInputs.findIndex(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`))
  const tIdxQ1 = tRoomInputs.findIndex(ev => (textOf(ev.data).split('This round so far').at(-1) ?? '').includes(markerQ1))
  assert.ok(tIdxD >= 0 && tIdxQ1 > tIdxD, `Third persistent session must receive D before Q1 (D=${tIdxD}, Q1=${tIdxQ1})`)
  assert.equal(textOf(tRoomInputs[tIdxD].data).includes(refD), true)
  assert.equal(textOf(tRoomInputs[tIdxQ1].data).includes('Conversations the user referenced in this round:'), false)
  const rE = roomInputs(rEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridE}`))
  assert.equal(rE.length, 1)
  assert.equal(textOf(rE[0].data).includes(refE), true)
  assert.equal(textOf(rE[0].data).includes(refD), false)
  const cQ2 = roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQ2))
  assert.equal(cQ2.length, 1)
  assert.equal(textOf(cQ2[0].data).includes('Conversations the user referenced in this round:'), false)
  const records = host.rt.ledger.records(book)
  const rounds = records.filter(r => r.event === 'round')
  const lineQ1 = records.find(r => r.event === undefined && Number.isInteger(r.seq) && typeof r.text === 'string' && r.text.includes(markerQ1))
  const lineQ2 = records.find(r => r.event === undefined && Number.isInteger(r.seq) && typeof r.text === 'string' && r.text.includes(markerQ2))
  const idxDLast = rounds.findLastIndex(r => r.userIdentities?.includes(`rpc:${ridD}`))
  const idxQ1 = rounds.findIndex(r => lineQ1 && r.from <= lineQ1.seq && r.to >= lineQ1.seq && !(r.userIdentities?.length > 0))
  const idxE = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridE}`))
  const idxQ2 = rounds.findIndex(r => lineQ2 && r.from <= lineQ2.seq && r.to >= lineQ2.seq && !(r.userIdentities?.length > 0))
  assert.ok(idxDLast >= 0 && idxQ1 > idxDLast && idxE > idxQ1 && idxQ2 > idxE, `persisted rounds must order D(last) < Q1 < E < Q2 (${idxDLast}, ${idxQ1}, ${idxE}, ${idxQ2})`)
})

test('PR #3128 R30 P1-2 & P1-3: stopped opening save creates zero orphan works and fresh post-stop Bot/user requests survive across old save success or EIO', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  for (const mode of ['internal-opener-save-ok', 'fresh-bot-before-old-eio', 'fresh-bot-before-old-save-ok', 'fresh-user-before-old-save-ok']) {
    const host = await createRealDshWebHost(t, { withSessionReferences: true })
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(bot => bot.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR30S', role: 'Writer' })).body.value
    const refSource = (await host.postBot('create-bot', { name: 'RefSourceR30S', role: 'Source' })).body.value
    const stateBots = (await host.postBot('state', {})).body.value.bots
    const refSid = stateBots.find(b => b.id === refSource.id).sessionId
    const room = (await host.postBot('create-room', { name: 'R30StopPostGen', members: [chief.id, writer.id] })).body.value
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const book = `group-${room.id}`

    const tag = mode.replaceAll('-', '')
    const refF = `r30reff${tag}${randomUUID().replaceAll('-', '')}`
    assert.deepEqual((await host.postBot('send', { sessionId: refSid, requestId: randomUUID(), text: refF })).body, { ok: true, value: true })
    const { agent: refAgent } = await host.root.sessionController.resolveAgent(refSid)
    await refAgent.whenIdle()
    assert.equal(await host.root.sessions.flush(refAgent.session), true)

    const ridB = randomUUID()
    const ridD = randomUUID()
    const ridF = randomUUID()
    const markerB = `r30sb${tag}${randomUUID().replaceAll('-', '')}`
    const markerP = `r30sp${tag}${randomUUID().replaceAll('-', '')}`
    const markerD = `r30sd${tag}${randomUUID().replaceAll('-', '')}`
    const markerQBefore = `r30sqb${tag}${randomUUID().replaceAll('-', '')}`
    const markerQAfter = `r30sqa${tag}${randomUUID().replaceAll('-', '')}`
    const markerF = `r30sf${tag}${randomUUID().replaceAll('-', '')}`
    const textB = `@${writer.name} ${markerB}`
    const textD = `@${writer.name} ${markerD} ${formatSessionReferenceMention({ sessionId: refSid, label: 'RefD' })}`
    const textF = `@${chief.name} ${markerF} ${formatSessionReferenceMention({ sessionId: refSid, label: 'RefF' })}`

    const realDeliver = host.rt.deliver
    const realGoalDrive = host.rt.goalDrive
    const realSave = host.rt.save
    const realWriteFile = fsPromises.writeFile
    const atWriterB = Promise.withResolvers()
    const releaseWriterB = Promise.withResolvers()
    const atFinalizingB = Promise.withResolvers()
    const releaseFinalizingB = Promise.withResolvers()
    const atOpeningP = Promise.withResolvers()
    const releaseOpeningP = Promise.withResolvers()
    let pausedFinalizing = false
    let pausedOpeningP = false
    let armedPEioDepth = 0
    let pEioCount = 0

    host.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.text.includes(markerB)) {
        atWriterB.resolve()
        await releaseWriterB.promise
      }
      return realDeliver.call(this, args)
    }
    host.rt.goalDrive = async function (targetRoom, targetRound, ...rest) {
      if (targetRoom?.id === room.id && !pausedFinalizing && targetRound?.userIdentities?.has(`rpc:${ridB}`)) {
        pausedFinalizing = true
        atFinalizingB.resolve()
        await releaseFinalizingB.promise
      }
      return realGoalDrive?.call(this, targetRoom, targetRound, ...rest)
    }
    host.rt.save = async function (...args) {
      const active = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
      let armHere = false
      if (pausedFinalizing && active?.starting === true && active.hasReferences !== true && active.userIdentities?.size === 0 && !pausedOpeningP) {
        pausedOpeningP = true
        atOpeningP.resolve()
        await releaseOpeningP.promise
        if (mode === 'fresh-bot-before-old-eio') {
          armHere = true
          armedPEioDepth += 1
        }
      }
      try {
        return await realSave.apply(this, args)
      } finally {
        if (armHere) armedPEioDepth -= 1
      }
    }
    fsPromises.writeFile = async function (path, data, ...rest) {
      if (
        armedPEioDepth > 0
        && pEioCount === 0
        && typeof path === 'string'
        && path.startsWith(join(host.baseDir, 'bot-home') + sep)
        && path.includes('state.json')
      ) {
        pEioCount += 1
        throw Object.assign(new Error('R30 opening state.json EIO (P)'), { code: 'EIO' })
      }
      return realWriteFile.call(this, path, data, ...rest)
    }
    syncBuiltinESMExports()
    t.after(() => {
      releaseWriterB.resolve()
      releaseFinalizingB.resolve()
      releaseOpeningP.resolve()
      host.rt.deliver = realDeliver
      host.rt.goalDrive = realGoalDrive
      host.rt.save = realSave
      fsPromises.writeFile = realWriteFile
      syncBuiltinESMExports()
    })

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    await Promise.race([atWriterB.promise, delay(6000).then(() => assert.fail('B deliver gate not reached'))])
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()
    releaseWriterB.resolve()
    await Promise.race([atFinalizingB.promise, delay(6000).then(() => assert.fail('B finalizing gate not reached'))])

    const waitRelay = async (fn, label) => {
      const before = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
      await fn()
      await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length >= before + 1, 6000, label)
      await agent.whenIdle()
    }
    const pOpts = mode === 'internal-opener-save-ok'
      ? { route: { kind: 'call', to: [writer.id] } }
      : { externalPost: true, route: { kind: 'call', to: [writer.id] } }
    await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(chief.id), markerP, pOpts), 'P relay')
    await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true }), 'D relay')
    assert.equal(await host.root.sessions.flush(agent.session), true)

    releaseFinalizingB.resolve()
    await Promise.race([atOpeningP.promise, delay(6000).then(() => assert.fail('P opening save gate not reached'))])

    let qBeforePromise
    if (mode === 'internal-opener-save-ok' || mode === 'fresh-user-before-old-save-ok') {
      const anchorsBefore = host.rt.ledger.records(book).filter(r => r.event === 'anchor').length
      qBeforePromise = host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQBefore, { externalPost: true, route: { kind: 'call', to: [chief.id] } })
      await settle(() => host.rt.ledger.records(book).filter(r => r.event === 'anchor').length >= anchorsBefore + 1 && (host.rt.roomInbox.get(room.id)?.length ?? 0) === 0, 6000, 'pre-stop Q anchor')
    }

    assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })

    let qAfterPromise
    if (mode === 'fresh-bot-before-old-eio' || mode === 'fresh-bot-before-old-save-ok') {
      const anchorsAfterStop = host.rt.ledger.records(book).filter(r => r.event === 'anchor').length
      qAfterPromise = host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQAfter, { externalPost: true, route: { kind: 'call', to: [chief.id] } })
      await settle(() => host.rt.ledger.records(book).filter(r => r.event === 'anchor').length >= anchorsAfterStop + 1 && (host.rt.roomInbox.get(room.id)?.length ?? 0) === 0, 6000, 'post-stop Q anchor')
    } else if (mode === 'fresh-user-before-old-save-ok') {
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF, text: textF })).body, { ok: true, value: true })
    }

    releaseOpeningP.resolve()
    if (qBeforePromise) await qBeforePromise
    if (qAfterPromise) await qAfterPromise

    if (mode === 'internal-opener-save-ok') {
      await settle(() => !host.rt.roomActive(room.id), 6000, 'stopped opener exit')
      await delay(300)
      const activeCalls = host.rt.coordDb.listWorks({ roomId: room.id, kind: 'room_work', limit: 30 })
        .filter(w => w.workId.startsWith('rw_call_') && (w.status === 'running' || w.status === 'waiting'))
      assert.deepEqual(activeCalls, [], 'stopped internal opener must not create active rw_call works after save resolves')
      assert.equal(host.rt.roomBatchPending(room.id), false, 'roomBatchPending must remain false after stopped opener save resolves')
      const wSid = host.rt.roomOf(room.id).sessions[writer.id]
      const wEv = await host.rt.readSessionEvidence(wSid, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(roomInputs(wEv.events).filter(ev => textOf(ev.data).includes(markerP) || textOf(ev.data).includes(markerD)).length, 0)
      assert.equal(host.rt.roomOf(room.id).sessions[chief.id], undefined, 'stopped Q_before must not open Chief session')
    } else if (mode === 'fresh-bot-before-old-eio' || mode === 'fresh-bot-before-old-save-ok') {
      await settle(() => !host.rt.roomActive(room.id) && host.rt.roomOf(room.id).sessions[chief.id] !== undefined, 9000, `${mode}: post-stop Q_after did not deliver`)
      if (mode === 'fresh-bot-before-old-eio') assert.equal(pEioCount, 1)
      const cSid = host.rt.roomOf(room.id).sessions[chief.id]
      const cAgent = host.root.get('agents')?.get(cSid)
      if (cAgent) { await cAgent.whenIdle(); assert.equal(await host.root.sessions.flush(cAgent.session), true) }
      const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      const cEv = await witness.rt.readSessionEvidence(cSid, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQAfter)).length, 1, `${mode}: post-stop Bot call Q_after must deliver strictly once`)
    } else {
      await settle(() => !host.rt.roomActive(room.id) && host.rt.roomOf(room.id).sessions[chief.id] !== undefined, 9000, 'post-stop user F did not deliver')
      const cSid = host.rt.roomOf(room.id).sessions[chief.id]
      const cAgent = host.root.get('agents')?.get(cSid)
      if (cAgent) { await cAgent.whenIdle(); assert.equal(await host.root.sessions.flush(cAgent.session), true) }
      const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      const cEv = await witness.rt.readSessionEvidence(cSid, AbortSignal.timeout(5000), { preferPersisted: true })
      const cInputsF = roomInputs(cEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridF}`) || textOf(ev.data).includes(markerF))
      assert.equal(cInputsF.length, 1, 'post-stop user request F must deliver automatically once')
      assert.equal(textOf(cInputsF[0].data).includes(refF), true, 'post-stop user request F must preserve its session reference')
      assert.equal(roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQBefore)).length, 0, 'pre-stop Q_before must not deliver')
    }
  }
})

test('PR #3128 R31 P1-1 & P1-2: new relay/user during partial-head idle retry never jumps ahead of D(Third), and removing Third drains pure-Bot suffix automatically', { timeout: 120000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  for (const mode of ['new-bot-during-retry', 'new-user-during-retry', 'remove-remaining-member-drains-bot-suffix']) {
    const seedHost = await createRealDshWebHost(t, { withSessionReferences: true })
    const seedRoster = (await seedHost.postBot('state', {})).body.value
    const chief = seedRoster.bots.find(bot => bot.id === seedRoster.mainBotId)
    const writer = (await seedHost.postBot('create-bot', { name: 'WriterR31', role: 'Writer' })).body.value
    const third = (await seedHost.postBot('create-bot', { name: 'ThirdR31', role: 'Tester' })).body.value
    const reviewer = (await seedHost.postBot('create-bot', { name: 'ReviewerR31', role: 'Reviewer' })).body.value
    const refSourceD = (await seedHost.postBot('create-bot', { name: 'RefSourceR31D', role: 'Source' })).body.value
    const refSourceE = (await seedHost.postBot('create-bot', { name: 'RefSourceR31E', role: 'Source' })).body.value
    const refSourceF = (await seedHost.postBot('create-bot', { name: 'RefSourceR31F', role: 'Source' })).body.value
    const seedBots = (await seedHost.postBot('state', {})).body.value.bots
    const refSidD = seedBots.find(b => b.id === refSourceD.id).sessionId
    const refSidE = seedBots.find(b => b.id === refSourceE.id).sessionId
    const refSidF = seedBots.find(b => b.id === refSourceF.id).sessionId
    const room = (await seedHost.postBot('create-room', { name: 'R31RetryBarrier', members: [chief.id, writer.id, third.id, reviewer.id] })).body.value
    const tag = mode.replaceAll('-', '')
    const refD = `r31refd${tag}${randomUUID().replaceAll('-', '')}`
    const refE = `r31refe${tag}${randomUUID().replaceAll('-', '')}`
    const refF = `r31reff${tag}${randomUUID().replaceAll('-', '')}`
    for (const [targetRefSid, refText] of [[refSidD, refD], [refSidE, refE], [refSidF, refF]]) {
      assert.deepEqual((await seedHost.postBot('send', { sessionId: targetRefSid, requestId: randomUUID(), text: refText })).body, { ok: true, value: true })
      const { agent: refAgent } = await seedHost.root.sessionController.resolveAgent(targetRefSid)
      await refAgent.whenIdle()
      assert.equal(await seedHost.root.sessions.flush(refAgent.session), true)
    }

    assert.deepEqual((await seedHost.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${third.name} r31warm${randomUUID().replaceAll('-', '')}` })).body, { ok: true, value: true })
    await settle(() => !seedHost.rt.roomActive(room.id) && seedHost.rt.roomOf(room.id).sessions[third.id] !== undefined, 6000, 'warm third')
    const coldThirdSid = seedHost.rt.roomOf(room.id).sessions[third.id]
    for (const targetSid of [coldThirdSid, seedHost.rt.sessionOfRoom(seedHost.rt.roomOf(room.id))]) {
      const a = seedHost.root.get('agents')?.get(targetSid)
      if (a) { await a.whenIdle(); assert.equal(await seedHost.root.sessions.flush(a.session), true) }
    }
    await seedHost.rt.ledger.flush()

    const host = await createRealDshWebHost(t, { baseDir: seedHost.snapshotCrashDisk(), withSessionReferences: true })
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const book = `group-${room.id}`
    const ridB = randomUUID()
    const ridD = randomUUID()
    const ridE = randomUUID()
    const ridF = randomUUID()
    const markerB = `r31b${tag}${randomUUID().replaceAll('-', '')}`
    const markerP = `r31p${tag}${randomUUID().replaceAll('-', '')}`
    const markerD = `r31d${tag}${randomUUID().replaceAll('-', '')}`
    const markerE = `r31e${tag}${randomUUID().replaceAll('-', '')}`
    const markerF = `r31f${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ1 = `r31q1${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ2 = `r31q2${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ3 = `r31q3${tag}${randomUUID().replaceAll('-', '')}`
    const textB = `@${chief.name} ${markerB}`
    const textD = `@${writer.name} @${third.name} ${markerD} ${formatSessionReferenceMention({ sessionId: refSidD, label: 'RefD' })}`
    const textE = `@${reviewer.name} ${markerE} ${formatSessionReferenceMention({ sessionId: refSidE, label: 'RefE' })}`
    const textF = `@${reviewer.name} ${markerF} ${formatSessionReferenceMention({ sessionId: refSidF, label: 'RefF' })}`

    const realDeliver = host.rt.deliver
    const realGoalDrive = host.rt.goalDrive
    const realSave = host.rt.save
    const realWriteFile = fsPromises.writeFile
    const realReadEvidence = host.rt.readSessionEvidence
    const realQueryStatus = host.rt.queryDeliveryStatus
    const atChiefB = Promise.withResolvers()
    const releaseChiefB = Promise.withResolvers()
    const atFinalizingB = Promise.withResolvers()
    const releaseFinalizingB = Promise.withResolvers()
    const atDWriterDone = Promise.withResolvers()
    let pausedFinalizing = false
    let armedPDepth = 0
    let pEioCount = 0
    let readFaultActive = false
    let readFaultTimer = null
    let readFaultHits = 0
    const deliveryOrder = []

    host.rt.deliver = async function (args) {
      if (args.roomId === room.id) {
        if (args.toId === chief.id && args.text.includes(markerB)) {
          atChiefB.resolve()
          await releaseChiefB.promise
        }
        const currentSection = args.text.split('This round so far').at(-1) ?? args.text
        if (args.toId === writer.id && currentSection.includes(markerD)) deliveryOrder.push('D_writer')
        if (args.toId === third.id && currentSection.includes(markerD)) deliveryOrder.push('D_third')
        if ((args.toId === third.id || args.toId === chief.id) && currentSection.includes(markerQ1)) deliveryOrder.push('Q1')
        if (args.toId === reviewer.id && currentSection.includes(markerE)) deliveryOrder.push('E')
        if (args.toId === reviewer.id && currentSection.includes(markerF)) deliveryOrder.push('F')
        if (args.toId === chief.id && currentSection.includes(markerQ2)) deliveryOrder.push('Q2')
        if (args.toId === chief.id && currentSection.includes(markerQ3)) deliveryOrder.push('Q3')
      }
      const res = await realDeliver.call(this, args)
      if (args.roomId === room.id && args.toId === writer.id && args.text.includes(markerD)) {
        atDWriterDone.resolve()
        if (mode !== 'remove-remaining-member-drains-bot-suffix' && readFaultActive && readFaultTimer === null) {
          readFaultTimer = setTimeout(() => { readFaultActive = false }, 700)
        }
      }
      return res
    }
    host.rt.goalDrive = async function (targetRoom, targetRound, ...rest) {
      if (targetRoom?.id === room.id && !pausedFinalizing && targetRound?.userIdentities?.has(`rpc:${ridB}`)) {
        pausedFinalizing = true
        atFinalizingB.resolve()
        await releaseFinalizingB.promise
      }
      return realGoalDrive?.call(this, targetRoom, targetRound, ...rest)
    }
    host.rt.save = async function (...args) {
      const active = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
      const armHere = pausedFinalizing && active?.starting === true && active.hasReferences !== true && active.userIdentities?.size === 0 && pEioCount === 0
      if (armHere) armedPDepth += 1
      try {
        return await realSave.apply(this, args)
      } finally {
        if (armHere) armedPDepth -= 1
      }
    }
    fsPromises.writeFile = async function (path, data, ...rest) {
      if (
        armedPDepth > 0
        && pEioCount === 0
        && typeof path === 'string'
        && path.startsWith(join(host.baseDir, 'bot-home') + sep)
        && path.includes('state.json')
      ) {
        pEioCount += 1
        readFaultActive = true
        throw Object.assign(new Error('R31 opening state.json EIO (P)'), { code: 'EIO' })
      }
      return realWriteFile.call(this, path, data, ...rest)
    }
    const ioErr = Object.assign(new Error('R31 transient cold Third receipt EIO'), { code: 'EIO' })
    host.rt.readSessionEvidence = async (targetSid, ...rest) => {
      if (readFaultActive && targetSid === coldThirdSid) {
        readFaultHits += 1
        return { status: 'error', error: ioErr }
      }
      return realReadEvidence(targetSid, ...rest)
    }
    host.rt.queryDeliveryStatus = async (targetSid, ...rest) => {
      if (readFaultActive && targetSid === coldThirdSid) {
        readFaultHits += 1
        throw ioErr
      }
      return realQueryStatus(targetSid, ...rest)
    }
    syncBuiltinESMExports()
    t.after(() => {
      if (readFaultTimer !== null) clearTimeout(readFaultTimer)
      releaseChiefB.resolve()
      releaseFinalizingB.resolve()
      host.rt.deliver = realDeliver
      host.rt.goalDrive = realGoalDrive
      host.rt.save = realSave
      host.rt.readSessionEvidence = realReadEvidence
      host.rt.queryDeliveryStatus = realQueryStatus
      fsPromises.writeFile = realWriteFile
      syncBuiltinESMExports()
    })

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    await Promise.race([atChiefB.promise, delay(6000).then(() => assert.fail('B deliver gate not reached'))])
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()
    releaseChiefB.resolve()
    await Promise.race([atFinalizingB.promise, delay(6000).then(() => assert.fail('B finalizing gate not reached'))])

    const waitRelay = async (fn, label) => {
      const before = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
      await fn()
      await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length >= before + 1, 6000, label)
      await agent.whenIdle()
    }
    await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(chief.id), markerP, { externalPost: true, route: { kind: 'call', to: [writer.id] } }), 'P relay')
    await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true }), 'D relay')
    if (mode === 'remove-remaining-member-drains-bot-suffix') {
      await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ1, { externalPost: true, route: { kind: 'call', to: [chief.id] } }), 'Q1 relay')
    } else {
      await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ1, { externalPost: true, route: { kind: 'call', to: [third.id] } }), 'Q1 relay')
      await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true }), 'E relay')
      await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(reviewer.id), markerQ2, { externalPost: true, route: { kind: 'call', to: [chief.id] } }), 'Q2 relay')
    }
    assert.equal(await host.root.sessions.flush(agent.session), true)

    releaseFinalizingB.resolve()
    await Promise.race([atDWriterDone.promise, delay(8000).then(() => assert.fail('D(Writer) did not run'))])
    await settle(() => !host.rt.roomActive(room.id), 6000, 'D(Writer) round did not exit into idle retry gap')
    assert.equal(readFaultActive, true, 'Third must still be unreadable during idle retry gap')

    if (mode === 'new-bot-during-retry') {
      await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(reviewer.id), markerQ3, { externalPost: true, route: { kind: 'call', to: [chief.id] } }), 'Q3 relay during retry')
      await settle(() => !readFaultActive && !host.rt.roomActive(room.id) && deliveryOrder.includes('Q3') && deliveryOrder.includes('D_third'), 15000, `new-bot-during-retry did not finish (seen=${deliveryOrder.join(',')})`)
      assert.deepEqual(deliveryOrder, ['D_writer', 'D_third', 'Q1', 'E', 'Q2', 'Q3'])
    } else if (mode === 'new-user-during-retry') {
      await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF, text: textF })).body, { ok: true, value: true }), 'F relay during retry')
      await settle(() => !readFaultActive && !host.rt.roomActive(room.id) && deliveryOrder.includes('F') && deliveryOrder.includes('D_third'), 15000, `new-user-during-retry did not finish (seen=${deliveryOrder.join(',')})`)
      assert.deepEqual(deliveryOrder, ['D_writer', 'D_third', 'Q1', 'E', 'Q2', 'F'])
    } else {
      // Remove Third from room while D(Third) is still unreadable and only pure-Bot suffix [Q1] sits in laterPosts.
      assert.equal((await host.postBot('update-room', { id: room.id, members: [chief.id, writer.id, reviewer.id] })).body.ok, true)
      await settle(() => (
        !host.rt.roomActive(room.id)
        && host.rt.ledger.records(book).some(r => r.event === 'dispatched' && r.all === true)
        && deliveryOrder.includes('Q1')
      ), 12000, `remove-remaining-member did not auto-drain Q1 (seen=${deliveryOrder.join(',')})`)
      assert.deepEqual(deliveryOrder, ['D_writer', 'Q1'], 'pure-Bot suffix Q1 must drain automatically without external wake and without waking removed Third')
    }

    for (const bot of [chief, writer, third, reviewer]) {
      const mSid = host.rt.roomOf(room.id).sessions[bot.id]
      const mAgent = host.root.get('agents')?.get(mSid)
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await host.root.sessions.flush(mAgent.session), true) }
    }
    await host.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
    const wEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`)).length, 1, `${mode}: Writer must receive D strictly once`)
    if (mode !== 'remove-remaining-member-drains-bot-suffix') {
      const tEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[third.id], AbortSignal.timeout(5000), { preferPersisted: true })
      const tInputs = roomInputs(tEv.events)
      const tIdxD = tInputs.findIndex(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`))
      const tIdxQ1 = tInputs.findIndex(ev => (textOf(ev.data).split('This round so far').at(-1) ?? '').includes(markerQ1))
      assert.ok(tIdxD >= 0 && tIdxQ1 > tIdxD, `${mode}: Third must persist D before Q1 (D=${tIdxD}, Q1=${tIdxQ1})`)
      if (mode === 'new-user-during-retry') {
        const rEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[reviewer.id], AbortSignal.timeout(5000), { preferPersisted: true })
        const rInputsF = roomInputs(rEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridF}`) || textOf(ev.data).includes(markerF))
        assert.equal(rInputsF.length, 1)
        assert.equal(textOf(rInputsF[0].data).includes(refF), true)
        assert.equal(textOf(rInputsF[0].data).includes(refE), false)
      }
    } else {
      const cEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(roomInputs(cEv.events).filter(ev => (textOf(ev.data).split('This round so far').at(-1) ?? '').includes(markerQ1)).length, 1, 'Chief must persist Q1 once')
    }
    assert.ok(readFaultHits > 0, `${mode}: read fault must have been exercised`)
  }
})

test('PR #3128 R31 P1-3: second stop-room-work cancels confirmed user request still sitting in DSH native inbox during save-opening or image-opening while preserving post-second-stop work', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  const pngBase64 = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f80f00000101000518d84e0000000049454e44ae426082', 'hex').toString('base64')

  for (const stage of ['save-opening', 'image-opening']) {
    const host = await createRealDshWebHost(t, { withSessionReferences: true })
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(bot => bot.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR31S', role: 'Writer' })).body.value
    const refSource1 = (await host.postBot('create-bot', { name: 'RefR31S1', role: 'Source' })).body.value
    const refSource2 = (await host.postBot('create-bot', { name: 'RefR31S2', role: 'Source' })).body.value
    const stateBots = (await host.postBot('state', {})).body.value.bots
    const refSid1 = stateBots.find(b => b.id === refSource1.id).sessionId
    const refSid2 = stateBots.find(b => b.id === refSource2.id).sessionId
    const room = (await host.postBot('create-room', { name: 'R31DoubleStopInbox', members: [chief.id, writer.id] })).body.value
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const book = `group-${room.id}`

    const tag = stage.replaceAll('-', '')
    const ref1 = `r31sref1${tag}${randomUUID().replaceAll('-', '')}`
    const ref2 = `r31sref2${tag}${randomUUID().replaceAll('-', '')}`
    for (const [targetRefSid, refText] of [[refSid1, ref1], [refSid2, ref2]]) {
      assert.deepEqual((await host.postBot('send', { sessionId: targetRefSid, requestId: randomUUID(), text: refText })).body, { ok: true, value: true })
      const { agent: refAgent } = await host.root.sessionController.resolveAgent(targetRefSid)
      await refAgent.whenIdle()
      assert.equal(await host.root.sessions.flush(refAgent.session), true)
    }

    const ridP = randomUUID()
    const ridF1 = randomUUID()
    const ridF2 = randomUUID()
    const markerP = `r31sp${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ1 = `r31sq1${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ2 = `r31sq2${tag}${randomUUID().replaceAll('-', '')}`
    const markerF1 = `r31sf1${tag}${randomUUID().replaceAll('-', '')}`
    const markerF2 = `r31sf2${tag}${randomUUID().replaceAll('-', '')}`
    const textF1 = `@${writer.name} ${markerF1} ${formatSessionReferenceMention({ sessionId: refSid1, label: 'Ref1' })}`
    const textF2 = `@${writer.name} ${markerF2} ${formatSessionReferenceMention({ sessionId: refSid2, label: 'Ref2' })}`

    const realSave = host.rt.save
    const realImagesForGroup = host.rt.imagesForGroup
    const atOldOpening = Promise.withResolvers()
    const releaseOldOpening = Promise.withResolvers()
    let pausedOld = false

    if (stage === 'save-opening') {
      host.rt.save = async function (...args) {
        const active = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
        if (!pausedOld && active?.starting === true && active.userIdentities?.has(`rpc:${ridP}`)) {
          pausedOld = true
          atOldOpening.resolve()
          await releaseOldOpening.promise
        }
        return realSave.apply(this, args)
      }
    } else {
      host.rt.imagesForGroup = async function (images, targetSid) {
        if (!pausedOld && targetSid === sid) {
          pausedOld = true
          atOldOpening.resolve()
          await releaseOldOpening.promise
          return ['[image: test pixel]']
        }
        return realImagesForGroup.call(this, images, targetSid)
      }
    }
    t.after(() => {
      releaseOldOpening.resolve()
      host.rt.save = realSave
      host.rt.imagesForGroup = realImagesForGroup
    })

    // Start old round P and pause it inside opening save or image reading.
    let imgId
    if (stage === 'image-opening') {
      const staged = await host.postBot('stage-image', { mediaType: 'image/png', data: pngBase64, name: 'dot.png' })
      assert.equal(staged.body.ok, true)
      imgId = staged.body.value.id
    }
    const sendBodyP = { sessionId: room.id, requestId: ridP, text: `@${writer.name} ${markerP}`, ...(imgId === undefined ? {} : { images: [imgId] }) }
    assert.deepEqual((await host.postBot('send', sendBodyP)).body, { ok: true, value: true })
    await Promise.race([atOldOpening.promise, delay(6000).then(() => assert.fail(`${stage}: old opening gate not reached`))])
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()

    // First stop-room-work succeeds.
    assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })

    // Between stop #1 and stop #2: enqueue Bot Q1 (blocks roomAgent inside joinRound on old P.ready)
    // and then send user F1 (confirmed by DSH, sitting in roomAgent.inbox with no user/message yet).
    const anchorsBeforeQ1 = host.rt.ledger.records(book).filter(r => r.event === 'anchor').length
    const q1Promise = host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ1, { externalPost: true, route: { kind: 'call', to: [chief.id] } })
    await settle(() => host.rt.ledger.records(book).filter(r => r.event === 'anchor').length >= anchorsBeforeQ1 + 1 && (host.rt.roomInbox.get(room.id)?.length ?? 0) === 0, 6000, 'Q1 waiting on old P')
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF1, text: textF1 })).body, { ok: true, value: true })
    const inNativeInboxBeforeStop2 = [...(agent.inbox.nextStep ?? []), ...(agent.inbox.nextTurn ?? [])].some(m => m?.source?.rpcId === ridF1)
    assert.equal(inNativeInboxBeforeStop2, true, `${stage}: F1 must sit in DSH native inbox before stop #2`)

    // Second stop-room-work must cancel both Q1 and the inbox-resident F1 (persisting tombstone & pruning inbox).
    assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })
    const inNativeInboxAfterStop2 = [...(agent.inbox.nextStep ?? []), ...(agent.inbox.nextTurn ?? [])].some(m => m?.source?.rpcId === ridF1)
    assert.equal(inNativeInboxAfterStop2, false, `${stage}: F1 must be pruned from DSH native inbox after stop #2`)
    assert.equal(host.rt.ledger.records(book).some(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridF1), true, `${stage}: F1 cancellation must be persisted after stop #2`)

    // Submit fresh post-second-stop Bot Q2 and user F2, then release old P.
    const q2Promise = host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ2, { externalPost: true, route: { kind: 'call', to: [chief.id] } })
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF2, text: textF2 })).body, { ok: true, value: true })
    releaseOldOpening.resolve()
    await q1Promise
    await q2Promise

    await settle(() => (
      !host.rt.roomActive(room.id)
      && host.rt.roomOf(room.id).sessions[chief.id] !== undefined
      && host.rt.roomOf(room.id).sessions[writer.id] !== undefined
      && host.rt.ledger.records(book).some(r => r.event === 'round' && r.userIdentities?.includes(`rpc:${ridF2}`))
    ), 12000, `${stage}: post-second-stop Q2/F2 did not complete`)

    for (const bot of [chief, writer]) {
      const mSid = host.rt.roomOf(room.id).sessions[bot.id]
      const mAgent = host.root.get('agents')?.get(mSid)
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await host.root.sessions.flush(mAgent.session), true) }
    }
    await host.rt.ledger.flush()

    // Same-ID retry of cancelled F1 (live & cold) must still produce 0 deliveries.
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF1, text: textF1 })).body, { ok: true, value: true })
    await delay(300)
    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
    assert.deepEqual((await witness.postBot('send', { sessionId: room.id, requestId: ridF1, text: textF1 })).body, { ok: true, value: true })
    await delay(300)

    const cEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const wEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQ1)).length, 0, `${stage}: Q1 must be cancelled (0 deliveries)`)
    assert.equal(roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQ2)).length, 1, `${stage}: Q2 must deliver once`)
    assert.equal(roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridF1}`) || textOf(ev.data).includes(markerF1)).length, 0, `${stage}: F1 must be cancelled (0 deliveries)`)
    const wF2 = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridF2}`) || textOf(ev.data).includes(markerF2))
    assert.equal(wF2.length, 1, `${stage}: F2 must deliver once`)
    assert.equal(textOf(wF2[0].data).includes(ref2), true, `${stage}: F2 must preserve ref2`)
    assert.equal(textOf(wF2[0].data).includes(ref1), false, `${stage}: F2 must not leak ref1`)
  }
})

test('PR #3128 R32 P1-1: late external Bot postToRoom during partial head D cannot bypass D(Third) or Q1 whether its write settles before or after D closes', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  for (const mode of ['write-after-close', 'write-while-open']) {
    const host = await createRealDshWebHost(t, { withSessionReferences: true })
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(bot => bot.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR32P1', role: 'Writer' })).body.value
    const third = (await host.postBot('create-bot', { name: 'ThirdR32P1', role: 'Reader' })).body.value
    const refSource = (await host.postBot('create-bot', { name: 'RefR32P1', role: 'Source' })).body.value
    const refSid = (await host.postBot('state', {})).body.value.bots.find(b => b.id === refSource.id).sessionId
    const room = (await host.postBot('create-room', { name: 'R32LatePost', members: [chief.id, writer.id, third.id] })).body.value
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const book = `group-${room.id}`

    const tag = mode.replaceAll('-', '')
    const refD = `r32p1ref${tag}${randomUUID().replaceAll('-', '')}`
    assert.deepEqual((await host.postBot('send', { sessionId: refSid, requestId: randomUUID(), text: refD })).body, { ok: true, value: true })
    const { agent: refAgent } = await host.root.sessionController.resolveAgent(refSid)
    await refAgent.whenIdle()
    assert.equal(await host.root.sessions.flush(refAgent.session), true)

    // Warm Third's member session and evict it to cold storage so recovery uses cold receipt checks.
    const handles = new Map()
    const registry = host.root.get('agents')
    const origCreate = registry.create
    const origResume = registry.resume
    registry.create = async function (...args) {
      const handle = await origCreate.apply(this, args)
      handles.set(handle.agent.id, handle)
      return handle
    }
    registry.resume = async function (...args) {
      const handle = await origResume.apply(this, args)
      handles.set(handle.agent.id, handle)
      return handle
    }
    t.after(() => {
      registry.create = origCreate
      registry.resume = origResume
    })

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${third.name} warm-r32-${tag}` })).body, { ok: true, value: true })
    await settle(() => host.rt.roomOf(room.id).sessions?.[third.id] !== undefined && !host.rt.roomActive(room.id), 6000, 'warm Third')
    const thirdSid = host.rt.roomOf(room.id).sessions[third.id]
    const thirdHandle = handles.get(thirdSid)
    assert.ok(thirdHandle, 'captured Third handle')
    await thirdHandle.agent.whenIdle()
    assert.equal(await host.root.sessions.flush(thirdHandle.agent.session), true)
    await thirdHandle.dispose()

    const ridB = randomUUID()
    const ridD = randomUUID()
    const markerB = `r32b${tag}${randomUUID().replaceAll('-', '')}`
    const markerP = `r32p${tag}${randomUUID().replaceAll('-', '')}`
    const markerD = `r32d${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ1 = `r32q1${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ3 = `r32q3${tag}${randomUUID().replaceAll('-', '')}`
    const textD = `@${writer.name} @${third.name} ${markerD} ${formatSessionReferenceMention({ sessionId: refSid, label: 'RefD' })}`

    const atB = Promise.withResolvers()
    const goB = Promise.withResolvers()
    const atFinalB = Promise.withResolvers()
    const goFinalB = Promise.withResolvers()
    const atDWriter = Promise.withResolvers()
    const goDWriter = Promise.withResolvers()
    const atQ3Write = Promise.withResolvers()
    const goQ3Write = Promise.withResolvers()

    let afterB = false
    let failedP = false
    let readFaultActive = true
    let readFaultTimer
    let readFaultHits = 0
    let heldQ3Write = false
    const deliveryOrder = []
    const currentSection = text => text.split(/Earlier in the group, before this round \(context only\):|This round so far/).at(-1) ?? text

    const origDeliver = host.rt.deliver
    const origGoalDrive = host.rt.goalDrive
    const origSave = host.rt.save
    const origReadEvidence = host.rt.readSessionEvidence
    const origQueryDelivery = host.rt.queryDeliveryStatus
    const origWritten = host.rt.ledger.written

    host.rt.deliver = async function (args) {
      if (args.roomId === room.id) {
        if (!afterB && args.toId === writer.id && args.text.includes(markerB)) {
          atB.resolve()
          await goB.promise
        } else if (afterB) {
          const cur = currentSection(args.text)
          if (args.toId === writer.id && cur.includes(markerD)) {
            deliveryOrder.push('D_writer')
            atDWriter.resolve()
            await goDWriter.promise
          } else if (args.toId === third.id && cur.includes(markerD)) {
            deliveryOrder.push('D_third')
          } else if (args.toId === third.id && cur.includes(markerQ1)) {
            deliveryOrder.push('Q1')
          } else if (args.toId === chief.id && cur.includes(markerQ3)) {
            deliveryOrder.push('Q3')
          }
        }
      }
      return origDeliver.call(this, args)
    }
    host.rt.goalDrive = async function (r, turn, ...rest) {
      if (r.id === room.id && !afterB && turn.userIdentities?.has(`rpc:${ridB}`)) {
        afterB = true
        atFinalB.resolve()
        await goFinalB.promise
      }
      return origGoalDrive.call(this, r, turn, ...rest)
    }
    host.rt.save = async function (...args) {
      const starting = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id && r.starting)
      if (afterB && starting && !failedP && (starting.userIdentities?.size ?? 0) === 0) {
        failedP = true
        throw Object.assign(new Error('r32 opening EIO P'), { code: 'EIO' })
      }
      return origSave.apply(this, args)
    }
    if (mode === 'write-after-close') {
      host.rt.ledger.written = function (b) {
        const pending = origWritten.call(this, b)
        if (!heldQ3Write && b === book && host.rt.ledger.records(book).at(-1)?.text?.includes(markerQ3)) {
          heldQ3Write = true
          atQ3Write.resolve()
          return Promise.resolve(pending).then(() => goQ3Write.promise)
        }
        return pending
      }
    }
    const shouldFailThirdRead = (targetSid) => {
      if (!afterB || targetSid !== thirdSid || !readFaultActive) return false
      const dRec = host.rt.ledger.records(book).find(r => r.dispatch === 'pending' && r.rpcId === ridD)
      if (
        dRec !== undefined
        && readFaultTimer === undefined
        && host.rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === dRec.seq && r.botId === writer.id && r.proof === 'native' && host.rt.ledger.isPersisted(book, r))
      ) {
        readFaultTimer = setTimeout(() => { readFaultActive = false }, 700)
        readFaultTimer.unref?.()
      }
      return readFaultActive
    }
    host.rt.readSessionEvidence = async function (targetSid, ...rest) {
      if (shouldFailThirdRead(targetSid)) {
        readFaultHits += 1
        return { status: 'error', error: Object.assign(new Error('r32 unreadable third'), { code: 'EIO' }) }
      }
      return origReadEvidence.call(this, targetSid, ...rest)
    }
    host.rt.queryDeliveryStatus = async function (targetSid, ...rest) {
      if (shouldFailThirdRead(targetSid)) {
        readFaultHits += 1
        throw Object.assign(new Error('r32 unreadable third'), { code: 'EIO' })
      }
      return origQueryDelivery.call(this, targetSid, ...rest)
    }
    t.after(() => {
      clearTimeout(readFaultTimer)
      goB.resolve()
      goFinalB.resolve()
      goDWriter.resolve()
      goQ3Write.resolve()
      host.rt.deliver = origDeliver
      host.rt.goalDrive = origGoalDrive
      host.rt.save = origSave
      host.rt.readSessionEvidence = origReadEvidence
      host.rt.queryDeliveryStatus = origQueryDelivery
      host.rt.ledger.written = origWritten
    })

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: `@${writer.name} ${markerB}` })).body, { ok: true, value: true })
    await Promise.race([atB.promise, delay(6000).then(() => assert.fail(`${mode}: B deliver not reached`))])
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()
    goB.resolve()
    await Promise.race([atFinalB.promise, delay(6000).then(() => assert.fail(`${mode}: B finalizing not reached`))])

    const waitRelay = async (fn, label) => {
      const before = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
      await fn()
      await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length > before, 6000, label)
      await agent.whenIdle()
    }
    await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(chief.id), markerP, { externalPost: true, route: { kind: 'call', to: [writer.id] } }), 'P relay')
    await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true }), 'D relay')
    await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ1, { externalPost: true, route: { kind: 'call', to: [third.id] } }), 'Q1 relay')
    assert.equal(await host.root.sessions.flush(agent.session), true)

    goFinalB.resolve()
    await Promise.race([atDWriter.promise, delay(8000).then(() => assert.fail(`${mode}: D(Writer) did not start`))])

    const q3Promise = host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ3, { externalPost: true, route: { kind: 'call', to: [chief.id] } })
    if (mode === 'write-after-close') {
      await Promise.race([atQ3Write.promise, delay(6000).then(() => assert.fail('Q3 write pause not reached'))])
      goDWriter.resolve()
      await settle(() => readFaultTimer !== undefined && !host.rt.roomActive(room.id), 6000, 'partial D did not close')
      assert.equal(readFaultActive, true, 'Third must still be unreadable before Q3 resumes')
      goQ3Write.resolve()
      await q3Promise
    } else {
      await q3Promise
      assert.deepEqual(deliveryOrder, ['D_writer'], 'Q3 must not jump ahead while partial D is still running')
      goDWriter.resolve()
    }

    await settle(() => !readFaultActive && !host.rt.roomActive(room.id) && deliveryOrder.includes('Q3') && deliveryOrder.includes('Q1') && deliveryOrder.includes('D_third'), 15000, `${mode}: sequence did not finish (seen=${deliveryOrder.join(',')})`)
    assert.deepEqual(deliveryOrder, ['D_writer', 'D_third', 'Q1', 'Q3'], `${mode}: strict FIFO must hold Q3 behind D(Third) and Q1`)
    assert.ok(readFaultHits > 0, `${mode}: read fault must have been exercised`)

    for (const bot of [chief, writer, third]) {
      const mSid = host.rt.roomOf(room.id).sessions[bot.id]
      const mAgent = host.root.get('agents')?.get(mSid)
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await host.root.sessions.flush(mAgent.session), true) }
    }
    await host.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
    const wEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`)).length, 1, `${mode}: Writer must have 1 durable D`)
    const tEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[third.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const tInputs = roomInputs(tEv.events)
    const idxD = tInputs.findIndex(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`) && textOf(ev.data).includes(refD))
    const idxQ1 = tInputs.findIndex(ev => currentSection(textOf(ev.data)).includes(markerQ1))
    assert.ok(idxD >= 0 && idxQ1 > idxD, `${mode}: Third must persist D with ref before Q1 (D=${idxD}, Q1=${idxQ1})`)
    const cEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const cQ3 = roomInputs(cEv.events).filter(ev => currentSection(textOf(ev.data)).includes(markerQ3))
    assert.equal(cQ3.length, 1, `${mode}: Chief must persist Q3 once`)
    assert.equal(textOf(cQ3[0].data).includes(refD), false, `${mode}: Q3 must not leak D reference snapshot`)
  }
})

test('PR #3128 R32 P1-2: stop-room-work retries transient cancel EIO, reports persistent cancel EIO honestly without pruning unpersisted inbox proof, and never leaks cancelled peers', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  const inInbox = (agent, rid) => [...(agent.inbox.nextStep ?? []), ...(agent.inbox.nextTurn ?? [])].some(m => m?.source?.rpcId === rid)

  for (const mode of ['transient-first-eio', 'persistent-first-eio']) {
    const host = await createRealDshWebHost(t, { withSessionReferences: true })
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(bot => bot.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR32P2', role: 'Writer' })).body.value
    const room = (await host.postBot('create-room', { name: 'R32CancelEio', members: [chief.id, writer.id] })).body.value
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const book = `group-${room.id}`

    const ridOld = randomUUID()
    const ridF1 = randomUUID()
    const ridF2 = randomUUID()
    const textF1 = `@${chief.name} r32p2-f1-${mode}-${randomUUID()}`
    const textF2 = `@${chief.name} r32p2-f2-${mode}-${randomUUID()}`

    const atOld = Promise.withResolvers()
    const goOld = Promise.withResolvers()
    const realSave = host.rt.save
    let pausedOld = false
    host.rt.save = async function (...args) {
      if (!pausedOld && [...host.rt.roomProgress.values()].some(r => r.starting && r.userIdentities?.has(`rpc:${ridOld}`))) {
        pausedOld = true
        atOld.resolve()
        await goOld.promise
      }
      return realSave.apply(this, args)
    }
    const origAppendFile = installLedgerAppendHook()
    let failF1 = false
    let f1EioHits = 0
    origAppendFile.set(async (path, data, proceed) => {
      if (failF1 && basename(String(path)) === `${book}.jsonl` && String(data).includes(ridF1) && String(data).includes('"cancelled":true')) {
        f1EioHits += 1
        if (mode === 'transient-first-eio') failF1 = false
        throw Object.assign(new Error(`r32 cancel EIO ${mode}`), { code: 'EIO' })
      }
      return proceed()
    })
    t.after(() => {
      goOld.resolve()
      host.rt.save = realSave
      origAppendFile.restore()
    })

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridOld, text: `@${writer.name} old-r32p2` })).body, { ok: true, value: true })
    await Promise.race([atOld.promise, delay(6000).then(() => assert.fail('old opening not paused'))])
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()
    assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })

    const anchorsBefore = host.rt.ledger.records(book).filter(r => r.event === 'anchor').length
    const botWait = host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), `block-r32p2-${randomUUID()}`, { externalPost: true, route: { kind: 'call', to: [chief.id] } })
    await settle(() => host.rt.ledger.records(book).filter(r => r.event === 'anchor').length > anchorsBefore && (host.rt.roomInbox.get(room.id)?.length ?? 0) === 0, 6000, 'botWait blocks native relay')

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF1, text: textF1 })).body, { ok: true, value: true })
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF2, text: textF2 })).body, { ok: true, value: true })
    assert.equal(inInbox(agent, ridF1), true)
    assert.equal(inInbox(agent, ridF2), true)
    assert.equal(await host.root.sessions.flush(agent.session), true)

    failF1 = true
    const stop2 = await host.postBot('stop-room-work', { roomId: room.id })
    assert.ok(f1EioHits >= 1, `${mode}: F1 EIO must have fired`)

    if (mode === 'transient-first-eio') {
      assert.deepEqual(stop2.body, { ok: true, value: true }, 'transient first cancel EIO must self-heal via retry')
      assert.equal(inInbox(agent, ridF1), false, 'F1 pruned after retry persisted tombstone')
      assert.equal(inInbox(agent, ridF2), false, 'F2 pruned after persisted tombstone')
      goOld.resolve()
      await botWait
      await agent.whenIdle()
      await settle(() => !host.rt.roomActive(room.id), 6000)
      await host.rt.ledger.flush()
      const diskRows = readFileSync(join(host.home, 'ledger', `${book}.jsonl`), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
      for (const rid of [ridF1, ridF2]) {
        assert.equal(diskRows.filter(r => r.event === 'dispatched' && r.all === true && r.cancelled === true && r.rpcId === rid).length, 1, `durable tombstone for ${rid}`)
        assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text: rid === ridF1 ? textF1 : textF2 })).body, { ok: true, value: true })
      }
      const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      for (const rid of [ridF1, ridF2]) {
        assert.deepEqual((await witness.postBot('send', { sessionId: room.id, requestId: rid, text: rid === ridF1 ? textF1 : textF2 })).body, { ok: true, value: true })
      }
      const chiefSid = host.rt.roomOf(room.id).sessions?.[chief.id]
      if (chiefSid !== undefined) {
        const cEv = await witness.rt.readSessionEvidence(chiefSid, AbortSignal.timeout(5000), { preferPersisted: true })
        for (const rid of [ridF1, ridF2]) {
          assert.equal(roomInputs(cEv.events ?? []).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${rid}`)).length, 0)
        }
      }
    } else {
      // Persistent EIO on F1: stop must return error (F2 success never masks F1), F2 is pruned & tombstoned,
      // and F1 MUST remain in agent.inbox so its confirmation proof is never destroyed.
      assert.equal(stop2.body.ok, false, 'persistent F1 cancel EIO must fail stop-room-work honestly')
      assert.equal(inInbox(agent, ridF2), false, 'persisted F2 must still be pruned')
      assert.equal(inInbox(agent, ridF1), true, 'unpersisted F1 must remain in native inbox as confirmation proof')
      await host.rt.ledger.flush()
      assert.equal(await host.root.sessions.flush(agent.session), true)
      const diskRowsBeforeHeal = readFileSync(join(host.home, 'ledger', `${book}.jsonl`), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
      assert.equal(diskRowsBeforeHeal.filter(r => r.event === 'dispatched' && r.all === true && r.cancelled === true && r.rpcId === ridF2).length, 1)
      assert.equal(diskRowsBeforeHeal.filter(r => r.event === 'dispatched' && r.all === true && r.cancelled === true && r.rpcId === ridF1).length, 0)

      // Cold witness before disk heals: F1 same-ID retry MUST stay idempotent (NOT bot/unavailable), F2 stays cancelled.
      const witnessBeforeHeal = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      assert.deepEqual((await witnessBeforeHeal.postBot('send', { sessionId: room.id, requestId: ridF1, text: textF1 })).body, { ok: true, value: true })
      assert.deepEqual((await witnessBeforeHeal.postBot('send', { sessionId: room.id, requestId: ridF2, text: textF2 })).body, { ok: true, value: true })

      // Once disk heals, retrying stop-room-work persists F1's tombstone, prunes F1, and keeps 0 deliveries.
      failF1 = false
      assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })
      assert.equal(inInbox(agent, ridF1), false, 'F1 pruned once retried stop persists tombstone')
      goOld.resolve()
      await botWait
      await agent.whenIdle()
      await settle(() => !host.rt.roomActive(room.id), 6000)
      await host.rt.ledger.flush()
      const diskRowsAfterHeal = readFileSync(join(host.home, 'ledger', `${book}.jsonl`), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
      assert.equal(diskRowsAfterHeal.filter(r => r.event === 'dispatched' && r.all === true && r.cancelled === true && r.rpcId === ridF1).length, 1)
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF1, text: textF1 })).body, { ok: true, value: true })
      const chiefSid = host.rt.roomOf(room.id).sessions?.[chief.id]
      if (chiefSid !== undefined) {
        const cEv = await host.rt.readSessionEvidence(chiefSid, AbortSignal.timeout(5000), { preferPersisted: true })
        assert.equal(roomInputs(cEv.events ?? []).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridF1}`) || ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridF2}`)).length, 0)
      }
    }
  }
})

test('PR #3128 R32 P1-3: second stop-room-work cancels confirmed user message already claimed from DSH inbox while paused in prepended agent/pre-step and preserves post-stop deferred images (#1894)', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  const pngBase64 = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f80f00000101000518d84e0000000049454e44ae426082', 'hex').toString('base64')

  const host = await createRealDshWebHost(t, { withSessionReferences: true })
  const roster = (await host.postBot('state', {})).body.value
  const chief = roster.bots.find(bot => bot.id === roster.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR32P3', role: 'Writer' })).body.value
  const refSource = (await host.postBot('create-bot', { name: 'RefR32P3', role: 'Source' })).body.value
  const refSid = (await host.postBot('state', {})).body.value.bots.find(b => b.id === refSource.id).sessionId
  const room = (await host.postBot('create-room', { name: 'R32ClaimGap', members: [chief.id, writer.id] })).body.value
  const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const book = `group-${room.id}`

  const refMarker = `r32p3ref-${randomUUID()}`
  assert.deepEqual((await host.postBot('send', { sessionId: refSid, requestId: randomUUID(), text: refMarker })).body, { ok: true, value: true })
  const { agent: refAgent } = await host.root.sessionController.resolveAgent(refSid)
  await refAgent.whenIdle()
  assert.equal(await host.root.sessions.flush(refAgent.session), true)

  const ridOld = randomUUID()
  const ridF = randomUUID()
  const ridPost = randomUUID()
  const markerBot = `r32p3bot-${randomUUID()}`
  const markerF = `r32p3f-${randomUUID()}`
  const markerPost = `r32p3post-${randomUUID()}`
  const textF = `@${chief.name} ${markerF} ${formatSessionReferenceMention({ sessionId: refSid, label: 'Ref' })}`

  const atOld = Promise.withResolvers()
  const goOld = Promise.withResolvers()
  const atClaimed = Promise.withResolvers()
  const goClaimed = Promise.withResolvers()
  const atBotDeliver = Promise.withResolvers()
  const goBotDeliver = Promise.withResolvers()

  const realSave = host.rt.save
  const realDeliver = host.rt.deliver
  const realImages = host.rt.imagesForGroup
  let pausedOld = false
  let imageReadCount = 0
  host.rt.save = async function (...args) {
    if (!pausedOld && [...host.rt.roomProgress.values()].some(r => r.starting && r.userIdentities?.has(`rpc:${ridOld}`))) {
      pausedOld = true
      atOld.resolve()
      await goOld.promise
    }
    return realSave.apply(this, args)
  }
  host.rt.deliver = async function (args) {
    if (args.roomId === room.id && args.toId === chief.id && args.text.includes(markerBot) && !args.roomMessageIdentities?.includes(`rpc:${ridF}`)) {
      atBotDeliver.resolve()
      await goBotDeliver.promise
    }
    return realDeliver.call(this, args)
  }
  host.rt.imagesForGroup = async function (images, targetSid) {
    if (targetSid === sid) {
      imageReadCount += 1
      return ['[image: r32 deferred pixel]']
    }
    return realImages.call(this, images, targetSid)
  }
  const offPreStep = host.root.on('agent/pre-step', async (payload, next) => {
    if (payload.agent?.id === sid && payload.messages?.some(m => m?.source?.rpcId === ridF)) {
      atClaimed.resolve()
      await goClaimed.promise
    }
    return next()
  }, true)
  t.after(() => {
    goOld.resolve()
    goClaimed.resolve()
    goBotDeliver.resolve()
    offPreStep()
    host.rt.save = realSave
    host.rt.deliver = realDeliver
    host.rt.imagesForGroup = realImages
  })

  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridOld, text: `@${writer.name} old-r32p3` })).body, { ok: true, value: true })
  await Promise.race([atOld.promise, delay(6000).then(() => assert.fail('old opening not paused'))])
  const { agent } = await host.root.sessionController.resolveAgent(sid)
  await agent.whenIdle()
  assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })

  const anchorsBefore = host.rt.ledger.records(book).filter(r => r.event === 'anchor').length
  const botPost = host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerBot, { externalPost: true, route: { kind: 'call', to: [chief.id] } })
  await settle(() => host.rt.ledger.records(book).filter(r => r.event === 'anchor').length > anchorsBefore && (host.rt.roomInbox.get(room.id)?.length ?? 0) === 0, 6000, 'botPost waiting')
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF, text: textF })).body, { ok: true, value: true })

  goOld.resolve()
  await Promise.race([atClaimed.promise, delay(6000).then(() => assert.fail('F not claimed into prepended pre-step'))])
  await Promise.race([atBotDeliver.promise, delay(6000).then(() => assert.fail('bot round not active'))])

  // Verify F is in the claim gap: out of inbox, no user/message yet, not in roomInbox.
  assert.equal([...(agent.inbox.nextStep ?? []), ...(agent.inbox.nextTurn ?? [])].some(m => m?.source?.rpcId === ridF), false)
  assert.equal(agent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.rpcId === ridF), false)
  assert.equal((host.rt.roomInbox.get(room.id) ?? []).some(m => m?.rpcId === ridF), false)

  assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })
  const diskBeforeRelease = readFileSync(join(host.home, 'ledger', `${book}.jsonl`), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  assert.equal(diskBeforeRelease.filter(r => r.event === 'dispatched' && r.all === true && r.cancelled === true && r.rpcId === ridF).length, 1, 'stop must persist tombstone for claimed-not-yet-landed F')

  goBotDeliver.resolve()
  goClaimed.resolve()
  await botPost
  await agent.whenIdle()
  await settle(() => !host.rt.roomActive(room.id), 6000)

  assert.equal(agent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.rpcId === ridF), false, 'stripped F must never write user/message')

  // Fresh post-stop user request with a deferred image (#1894) must still execute normally once.
  const attachmentsSvc = host.root.get('attachments')
  const origAdmit = attachmentsSvc.admitPromptContent
  attachmentsSvc.admitPromptContent = async content => content.map(block => (
    block?.type === 'image'
      ? { type: 'image', attachment: { attachmentId: 'sha256:r32deferred', mediaType: block.mediaType ?? 'image/png', name: block.name ?? 'r32.png' } }
      : block
  ))
  t.after(() => { attachmentsSvc.admitPromptContent = origAdmit })
  const staged = await host.postBot('stage-image', { mediaType: 'image/png', data: pngBase64, name: 'r32.png' })
  assert.equal(staged.body.ok, true)
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridPost, text: `@${chief.name} ${markerPost}`, images: [staged.body.value.id] })).body, { ok: true, value: true })
  await settle(() => !host.rt.roomActive(room.id) && host.rt.ledger.records(book).some(r => r.event === 'round' && r.userIdentities?.includes(`rpc:${ridPost}`)), 8000, 'post-stop deferred image request did not complete')
  assert.equal(imageReadCount, 1, 'post-stop deferred image must still be read (#1894)')

  // Live and cold same-ID retries of cancelled F must stay idempotent with 0 deliveries.
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF, text: textF })).body, { ok: true, value: true })
  const chiefSid = host.rt.roomOf(room.id).sessions[chief.id]
  const chiefAgent = host.root.get('agents')?.get(chiefSid)
  if (chiefAgent) { await chiefAgent.whenIdle(); assert.equal(await host.root.sessions.flush(chiefAgent.session), true) }
  await host.rt.ledger.flush()

  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
  assert.deepEqual((await witness.postBot('send', { sessionId: room.id, requestId: ridF, text: textF })).body, { ok: true, value: true })
  const cEv = await witness.rt.readSessionEvidence(chiefSid, AbortSignal.timeout(5000), { preferPersisted: true })
  const cInputs = roomInputs(cEv.events ?? [])
  assert.equal(cInputs.filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridF}`) || textOf(ev.data).includes(markerF) || textOf(ev.data).includes(refMarker)).length, 0, 'cancelled claimed F must have 0 durable deliveries')
  assert.equal(cInputs.filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridPost}`) && textOf(ev.data).includes('[image: r32 deferred pixel]')).length, 1, 'post-stop request with deferred image must deliver once')
})

test('PR #3128 R33 P1-1: plain partially deliverable recovered head D (no references, no laterPosts suffix) blocks both external postToRoom and native send from waking ahead of D(Third)', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  const currentSection = text => text.split(/Earlier in the group, before this round \(context only\):|This round so far/).at(-1) ?? text

  for (const mode of ['postToRoom', 'native-user']) {
    const host = await createRealDshWebHost(t)
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(b => b.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR33P1', role: 'Writer' })).body.value
    const third = (await host.postBot('create-bot', { name: 'ThirdR33P1', role: 'Reader' })).body.value
    const room = (await host.postBot('create-room', { name: 'R33PlainFifo', members: [chief.id, writer.id, third.id] })).body.value
    const liveRoom = host.rt.roomOf(room.id)
    const sid = host.rt.sessionOfRoom(liveRoom)
    const book = `group-${room.id}`

    const registry = host.root.get('agents')
    const handles = new Map()
    const origCreate = registry.create
    const origResume = registry.resume
    registry.create = async function (...args) { const out = await origCreate.apply(this, args); handles.set(out.agent.id, out); return out }
    registry.resume = async function (...args) { const out = await origResume.apply(this, args); handles.set(out.agent.id, out); return out }
    t.after(() => { registry.create = origCreate; registry.resume = origResume })

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${third.name} warm-r33-${mode}` })).body, { ok: true, value: true })
    await settle(() => liveRoom.sessions?.[third.id] !== undefined && !host.rt.roomActive(room.id), 6000, 'warm Third')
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
    const markerD = `r33d-${mode}-${randomUUID()}`
    const markerQ = `r33q-${mode}-${randomUUID()}`
    const order = []
    let readHits = 0
    let unavailable = true
    const atWriter = Promise.withResolvers()
    const goWriter = Promise.withResolvers()

    const origDeliver = host.rt.deliver
    const origRead = host.rt.readSessionEvidence
    const origQuery = host.rt.queryDeliveryStatus
    host.rt.deliver = async function (args) {
      if (args.roomId === room.id) {
        if (args.toId === writer.id && args.roomMessageIdentities?.includes(`rpc:${ridD}`)) {
          order.push('D(Writer)')
          atWriter.resolve()
          await goWriter.promise
        } else if (args.toId === third.id && args.roomMessageIdentities?.includes(`rpc:${ridD}`)) {
          order.push('D(Third)')
        } else if (args.toId === chief.id && currentSection(args.text).includes(markerQ)) {
          order.push('Q')
        }
      }
      return origDeliver.call(this, args)
    }
    const ioErr = Object.assign(new Error('r33 cold third receipt EIO'), { code: 'EIO' })
    host.rt.readSessionEvidence = async function (targetSid, ...rest) {
      if (targetSid === thirdSid && unavailable) { readHits += 1; return { status: 'error', error: ioErr } }
      return origRead.call(this, targetSid, ...rest)
    }
    host.rt.queryDeliveryStatus = async function (targetSid, ...rest) {
      if (targetSid === thirdSid && unavailable) { readHits += 1; throw ioErr }
      return origQuery.call(this, targetSid, ...rest)
    }
    t.after(() => {
      goWriter.resolve()
      host.rt.deliver = origDeliver
      host.rt.readSessionEvidence = origRead
      host.rt.queryDeliveryStatus = origQuery
    })

    liveRoom.seq += 1
    host.rt.ledger.append(book, { who: 'User', text: `@${writer.name} @${third.name} ${markerD}`, seq: liveRoom.seq, dispatch: 'pending', rpcId: ridD, time: Date.now() })
    await host.rt.ledger.written(book)
    await host.rt.recoverPendingRoomLedgerDispatches(room.id, agent)
    await Promise.race([atWriter.promise, delay(6000).then(() => assert.fail(`${mode}: D(Writer) did not start`))])
    assert.ok(readHits > 0)

    if (mode === 'native-user') {
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridQ, text: `@${chief.name} ${markerQ}` })).body, { ok: true, value: true })
      await agent.whenIdle()
    } else {
      await host.rt.postToRoom(liveRoom, host.rt.botOf(writer.id), markerQ, { externalPost: true, route: { kind: 'call', to: [chief.id] } })
    }
    goWriter.resolve()
    await settle(() => !host.rt.roomActive(room.id), 6000, `${mode}: first partial round did not exit`)
    assert.deepEqual(order, ['D(Writer)'], `${mode}: Q must not wake before unreadable Third heals`)

    unavailable = false
    await settle(() => !host.rt.roomActive(room.id) && order.includes('D(Third)') && order.includes('Q'), 10000, `${mode}: recovery did not finish (order=${order.join(',')})`)
    assert.deepEqual(order, ['D(Writer)', 'D(Third)', 'Q'], `${mode}: strict FIFO required`)

    for (const bot of [chief, writer, third]) {
      const mAgent = registry.get(liveRoom.sessions[bot.id])
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await host.root.sessions.flush(mAgent.session), true) }
    }
    await host.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    for (const bot of [chief, writer, third]) {
      const ev = await witness.rt.readSessionEvidence(liveRoom.sessions[bot.id], AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(ev.persisted, true)
      const inputs = roomInputs(ev.events)
      if (bot.id === chief.id) assert.equal(inputs.filter(e => currentSection(textOf(e.data)).includes(markerQ)).length, 1)
      else assert.equal(inputs.filter(e => e.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`)).length, 1)
    }
  }
})

test('PR #3128 R33 P1-2: claimed pre-step stripped while cancel tombstone write is in-flight and later fails with EIO preserves live/cold same-ID confirmation and allows later stop recovery', { timeout: 45000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const host = await createRealDshWebHost(t)
  const roster = (await host.postBot('state', {})).body.value
  const chief = roster.bots.find(b => b.id === roster.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR33P2', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R33ClaimPendingWrite', members: [chief.id, writer.id] })).body.value
  const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const book = `group-${room.id}`
  const { agent } = await host.root.sessionController.resolveAgent(sid)

  const warmId = randomUUID()
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: warmId, text: `@${chief.name} warm-r33p2` })).body, { ok: true, value: true })
  await agent.whenIdle()
  await settle(() => !host.rt.roomActive(room.id) && host.rt.ledger.records(book).some(r => r.event === 'round' && r.userIdentities?.includes(`rpc:${warmId}`)), 6000)

  const maintAt = Promise.withResolvers()
  const maintGo = Promise.withResolvers()
  const maintenance = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
  const ridF = randomUUID()
  const sendBody = { sessionId: room.id, requestId: ridF, text: `@${writer.name} r33p2-claimed-${randomUUID()}` }

  const preAt = Promise.withResolvers()
  const preGo = Promise.withResolvers()
  const writeAt = Promise.withResolvers()
  const writeGo = Promise.withResolvers()
  const origAppendFile = installLedgerAppendHook()
  let failEnabled = true
  let eioHits = 0
  origAppendFile.set(async (path, data, proceed) => {
    if (failEnabled && basename(String(path)) === `${book}.jsonl` && String(data).includes(ridF) && String(data).includes('"cancelled":true')) {
      eioHits += 1
      writeAt.resolve()
      await writeGo.promise
      throw Object.assign(new Error('r33 persistent claimed cancel EIO'), { code: 'EIO' })
    }
    return proceed()
  })
  const offPre = host.root.on('agent/pre-step', async (payload, next) => {
    if (payload.agent?.id === sid && payload.messages?.some(m => m?.source?.rpcId === ridF)) {
      preAt.resolve()
      await preGo.promise
    }
    return next()
  }, true)
  t.after(() => {
    maintGo.resolve()
    preGo.resolve()
    writeGo.resolve()
    offPre()
    origAppendFile.restore()
  })

  await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
  assert.deepEqual((await host.postBot('send', sendBody)).body, { ok: true, value: true })
  assert.equal(await host.root.sessions.flush(agent.session), true)
  maintGo.resolve()
  await maintenance
  await Promise.race([preAt.promise, delay(6000).then(() => assert.fail('F not claimed into pre-step'))])

  const stopping = host.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([writeAt.promise, delay(6000).then(() => assert.fail('cancel write did not start'))])
  preGo.resolve()
  await Promise.race([agent.whenIdle(), delay(6000).then(() => assert.fail('agent did not exit after filtering F'))])
  assert.equal(await host.root.sessions.flush(agent.session), true)
  writeGo.resolve()

  const stopRes = await Promise.race([stopping, delay(6000).then(() => assert.fail('stop did not return'))])
  assert.equal(stopRes.body.ok, false, 'stop must report persistent cancel EIO')
  assert.ok(eioHits >= 2, 'stop must retry once before failing')
  assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridF).length, 0)

  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  assert.deepEqual((await host.postBot('send', sendBody)).body, { ok: true, value: true }, 'live same-ID retry must stay confirmable')
  assert.deepEqual((await witness.postBot('send', sendBody)).body, { ok: true, value: true }, 'cold same-ID retry must stay confirmable')

  failEnabled = false
  assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true }, 'later stop after disk heals must recover missed tombstone')
  await host.rt.ledger.flush()
  const diskRows = readFileSync(join(host.home, 'ledger', `${book}.jsonl`), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  assert.equal(diskRows.filter(r => r.event === 'dispatched' && r.all === true && r.cancelled === true && r.rpcId === ridF).length, 1)
})

test('PR #3128 R33 P2: stop-room-work during DSH agent/request prevents cancelled user and api: messages from writing room user/message while preserving post-stop sends', { timeout: 45000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  for (const prefix of ['', 'api:r33:']) {
    const host = await createRealDshWebHost(t, { withSessionReferences: true })
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(b => b.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR33Req', role: 'Writer' })).body.value
    const room = (await host.postBot('create-room', { name: 'R33RequestStop', members: [chief.id, writer.id] })).body.value
    const liveRoom = host.rt.roomOf(room.id)
    const sid = host.rt.sessionOfRoom(liveRoom)
    const book = `group-${room.id}`
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()

    const rid = `${prefix}${randomUUID()}`
    const marker = `r33req-${randomUUID()}`
    const freshId = randomUUID()
    const freshMarker = `r33fresh-${randomUUID()}`
    const reqAt = Promise.withResolvers()
    const reqGo = Promise.withResolvers()
    const maintAt = Promise.withResolvers()
    const maintGo = Promise.withResolvers()
    let armed = false

    const offReq = host.root.on('agent/request', async (payload, next) => {
      if (armed && payload.agent?.id === sid) {
        armed = false
        reqAt.resolve()
        await reqGo.promise
      }
      return next()
    }, true)
    t.after(() => { reqGo.resolve(); maintGo.resolve(); offReq() })

    const maintenance = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
    await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text: `@${writer.name} ${marker}` })).body, { ok: true, value: true })
    armed = true
    maintGo.resolve()
    await maintenance

    await Promise.race([reqAt.promise, delay(6000).then(() => assert.fail('agent/request gate not reached'))])
    assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })
    reqGo.resolve()
    await Promise.race([agent.whenIdle(), delay(6000).then(() => assert.fail('agent did not become idle'))])
    await settle(() => !host.rt.roomActive(room.id), 5000)

    assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === rid).length, 0, 'cancelled message paused in agent/request must not append room user/message')

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: freshId, text: `@${writer.name} ${freshMarker}` })).body, { ok: true, value: true })
    await settle(() => !host.rt.roomActive(room.id) && host.rt.ledger.records(book).some(r => r.event === 'round' && r.userIdentities?.includes(`rpc:${freshId}`)), 8000, 'post-stop fresh message did not complete')

    const writerSid = liveRoom.sessions[writer.id]
    const wAgent = host.root.get('agents').get(writerSid)
    if (wAgent) { await wAgent.whenIdle(); assert.equal(await host.root.sessions.flush(wAgent.session), true) }
    await host.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    const wEv = await witness.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(roomInputs(wEv.events).filter(e => e.data?.source?.roomMessageIdentities?.includes(`rpc:${rid}`) || textOf(e.data).includes(marker)).length, 0)
    assert.equal(roomInputs(wEv.events).filter(e => e.data?.source?.roomMessageIdentities?.includes(`rpc:${freshId}`)).length, 1)
  }
})
