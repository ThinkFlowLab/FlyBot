import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { formatSessionReferenceMention } from '@deepseek-ai/dsh-session-reference'
import { clearFailedSends } from '../src/client/team-core/drafts.js'
import {
  createRealDshWebHost,
  installLedgerAppendHook,
  settle,
  setupActiveGroupForR6,
  tempDirs,
  textOf,
  withTimeout,
} from './web-dm-send-durability-helpers.js'

test('PR #3128 R16 P1-1 & P2: two consecutive native turns (with/without idle and out-of-order room.seen cursor) deliver both texts once and keep group-search exact', { timeout: 40000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)

  for (const mode of ['with-idle', 'continuous', 'committed-before-end-seen-past']) {
    const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
    const book = `group-${room.id}`
    const ridA = randomUUID()
    const markerA = `r16first${randomUUID().replaceAll('-', '')}`
    const textA = `@${writer.name} ${markerA}`
    const ridB = randomUUID()
    const markerB = `r16second${randomUUID().replaceAll('-', '')}`
    const textB = `@${writer.name} ${markerB}`

    const realAppendFile = installLedgerAppendHook()
    const appendAEntered = Promise.withResolvers()
    const releaseAppendA = Promise.withResolvers()
    let interceptedA = false
    realAppendFile.set(async (path, data, proceed) => {
      if (
        !interceptedA
        && typeof path === 'string'
        && path.startsWith(host.baseDir + sep)
        && typeof data === 'string'
        && data.includes(ridA)
        && data.includes('"dispatch":"pending"')
      ) {
        interceptedA = true
        appendAEntered.resolve()
        await releaseAppendA.promise
      }
      return proceed()
    })

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const reachedA = Promise.withResolvers()
    const endA = Promise.withResolvers()
    const reachedB = Promise.withResolvers()
    const goB = Promise.withResolvers()
    let endedA = false
    const offStream = host.root.on('llm/stream', (options, next) => {
      if (options.sessionId !== sid) return next()
      const lastUser = (options.messages ?? []).findLast(m => m.role === 'user' && m.source?.kind === 'user')
      if (lastUser?.source?.rpcId === ridA && !endedA) {
        return (async function* () {
          reachedA.resolve()
          await endA.promise
          endedA = true
          if (mode === 'continuous') yield { type: 'finish', reason: { kind: 'stop' } }
          else yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', message: 'R16 P1-1 test pre-relay stop' } } }
        })()
      }
      if (lastUser?.source?.rpcId === ridB) {
        return (async function* () {
          reachedB.resolve()
          await goB.promise
          yield* next()
        })()
      }
      return next()
    }, { prepend: true })
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    t.after(() => {
      realAppendFile.restore()
      offStream()
      releaseMaint.resolve()
      endA.resolve()
      goB.resolve()
      releaseAppendA.resolve()
      host.holdGate.resolve()
    })

    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maintenance not entered'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, text: textA })).body, { ok: true, value: true })
    round.nudge()
    await Promise.race([appendAEntered.promise, delay(5000).then(() => assert.fail('appendA not reached'))])
    releaseMaint.resolve()
    await maint
    await Promise.race([reachedA.promise, delay(5000).then(() => assert.fail('turn A not reached'))])
    const rowA = host.rt.ledger.records(book).find(r => r.rpcId === ridA && r.dispatch === 'pending')
    assert.ok(rowA)
    assert.equal(await host.root.sessions.flush(agent.session), true)

    if (mode === 'committed-before-end-seen-past') {
      // Commit A's ledger row BEFORE turn A fails so turn A's exit hands A to ledger recovery,
      // then let B run FIRST and advance room.seen[writer] past rowA.seq before A recovers!
      releaseAppendA.resolve()
      await host.rt.ledger.written(book)
    }
    if (mode === 'continuous') {
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    }
    endA.resolve()
    if (mode === 'continuous') {
      await Promise.race([reachedB.promise, delay(5000).then(() => assert.fail('turn B did not follow A continuously'))])
    } else {
      await agent.whenIdle()
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
      await Promise.race([reachedB.promise, delay(5000).then(() => assert.fail('turn B not reached'))])
    }

    host.holdGate.resolve()
    releaseAppendA.resolve()
    const supersedesOf = h => h.rt.ledger.records(book).filter(e => e.event === 'supersede' && e.targetSeq === rowA.seq && h.rt.ledger.isPersisted(book, e))
    await settle(() => supersedesOf(host).length === 1 && !host.rt.roomActive(room.id), 6000, `${mode}: opener & supersede did not settle`)
    goB.resolve()
    await agent.whenIdle()

    const proofOf = h => h.rt.ledger.records(book).filter(e => e.event === 'dispatched' && e.targetSeq === rowA.seq && e.botId === writer.id && e.proof === 'native' && h.rt.ledger.isPersisted(book, e))
    await settle(() => proofOf(host).length === 1 && !host.rt.roomActive(room.id), 6000, `${mode}: A proof did not settle`)
    const writerSid = host.rt.roomOf(room.id).sessions[writer.id]
    const liveWriter = host.root.get('agents')?.get(writerSid)
    if (liveWriter) { await liveWriter.whenIdle(); await host.root.sessions.flush(liveWriter.session) }
    await host.root.sessions.flush(agent.session)
    await host.rt.ledger.flush()

    const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    const memberDisk = await cold.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    const received = memberDisk.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
    assert.deepEqual([allCopies(received, markerA), allCopies(received, markerB)], [1, 1], `${mode}: member must actually receive both A and B text strictly once`)
    assert.equal(proofOf(cold).length, 1, `${mode}: durable native proof for A must be 1`)
    assert.equal((await cold.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === ridA).length, 1, mode)
    assert.equal((await cold.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === ridB).length, 1, mode)
    assert.equal((await cold.postBot('group-search', { roomId: room.id, query: markerA })).body.value.results.length, 1, `${mode}: cold group-search A`)
    assert.equal((await cold.postBot('group-search', { roomId: room.id, query: markerB })).body.value.results.length, 1, `${mode}: cold group-search B`)
  }
})

test('PR #3128 R16 P1-2: failed pre-relay turn followed by pending ledger appendFile EIO preserves native handoff and delivers both without losing A', { timeout: 30000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)

  const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
  const book = `group-${room.id}`
  const ridA = randomUUID()
  const markerA = `r16eiofirst${randomUUID().replaceAll('-', '')}`
  const textA = `@${writer.name} ${markerA}`
  const ridB = randomUUID()
  const markerB = `r16eiosecond${randomUUID().replaceAll('-', '')}`
  const textB = `@${writer.name} ${markerB}`

  const realAppendFile = installLedgerAppendHook()
  const appendAEntered = Promise.withResolvers()
  const releaseAppendA = Promise.withResolvers()
  let eioCount = 0
  realAppendFile.set(async (path, data, proceed) => {
    if (
      typeof path === 'string'
      && path.startsWith(host.baseDir + sep)
      && typeof data === 'string'
      && data.includes(ridA)
      && data.includes('"dispatch":"pending"')
    ) {
      appendAEntered.resolve()
      await releaseAppendA.promise
      if (eioCount === 0) {
        eioCount += 1
        throw Object.assign(new Error('R16 P1-2 one-shot ledger appendFile EIO'), { code: 'EIO' })
      }
    }
    return proceed()
  })

  const enteredMaint = Promise.withResolvers()
  const releaseMaint = Promise.withResolvers()
  const reachedA = Promise.withResolvers()
  const failA = Promise.withResolvers()
  let failedA = false
  const offStream = host.root.on('llm/stream', (options, next) => {
    if (options.sessionId !== sid) return next()
    const lastUser = (options.messages ?? []).findLast(m => m.role === 'user' && m.source?.kind === 'user')
    if (lastUser?.source?.rpcId === ridA && !failedA) {
      return (async function* () {
        reachedA.resolve()
        await failA.promise
        failedA = true
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', message: 'R16 P1-2 pre-relay failure' } } }
      })()
    }
    return next()
  }, { prepend: true })
  const maint = agent.runMaintenance(() => {
    enteredMaint.resolve()
    return releaseMaint.promise
  })
  t.after(() => {
    realAppendFile.restore()
    offStream()
    releaseMaint.resolve()
    failA.resolve()
    releaseAppendA.resolve()
    host.holdGate.resolve()
  })

  await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maintenance not entered'))])
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, text: textA })).body, { ok: true, value: true })
  round.nudge()
  await Promise.race([appendAEntered.promise, delay(5000).then(() => assert.fail('appendA not reached'))])
  releaseMaint.resolve()
  await maint
  await Promise.race([reachedA.promise, delay(5000).then(() => assert.fail('turn A not reached'))])
  assert.equal(await host.root.sessions.flush(agent.session), true)

  failA.resolve()
  await agent.whenIdle()
  assert.equal(host.rt.roomInbox.get(room.id)?.filter(p => p.rpcId === ridA).length ?? 0, 1, 'A must remain in roomInbox while appendFile is uncommitted')

  releaseAppendA.resolve()
  host.holdGate.resolve()
  await settle(() => eioCount === 1 && !host.rt.roomActive(room.id), 6000, 'appendFile EIO and orphan recovery did not settle')
  assert.equal(host.rt.ledger.records(book).some(r => r.dispatch === 'pending' && r.rpcId === ridA), false, 'rolled-back ledger row must not exist')

  // Send B normally + retry A twice with same requestId: member must receive both A and B strictly once.
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
  await agent.whenIdle()
  await settle(() => !host.rt.roomActive(room.id), 6000)
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, text: textA })).body, { ok: true, value: true })
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, text: textA })).body, { ok: true, value: true })
  await delay(400)

  const writerSid = host.rt.roomOf(room.id).sessions[writer.id]
  const liveWriter = host.root.get('agents')?.get(writerSid)
  if (liveWriter) { await liveWriter.whenIdle(); await host.root.sessions.flush(liveWriter.session) }
  await host.root.sessions.flush(agent.session)
  await host.rt.ledger.flush()

  const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  const memberDisk = await cold.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
  const received = memberDisk.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  assert.deepEqual([allCopies(received, markerA), allCopies(received, markerB)], [1, 1], 'EIO rollback must never drop A or duplicate A/B')
  assert.equal((await cold.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === ridA).length, 1)
  assert.equal((await cold.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === ridB).length, 1)
})

test('PR #3128 R17 P1-1: solitary pre-relay failure with ledger EIO before or after turn exit reconstructs durable dispatch for live, cold, and group-search', { timeout: 40000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)

  const runSolitaryEio = async ({ failWriteFirst, takeColdCut = false, releaseOpenerAfterReconstruct = false }) => {
    const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
    const book = `group-${room.id}`
    const rid = randomUUID()
    const marker = `r17eio${randomUUID().replaceAll('-', '')}`
    const text = `@${writer.name} ${marker}`

    const realAppendFile = installLedgerAppendHook()
    const appendEntered = Promise.withResolvers()
    const releaseAppend = Promise.withResolvers()
    const reconstructEntered = Promise.withResolvers()
    let interceptedFirst = false
    let eioCount = 0
    realAppendFile.set(async (path, data, proceed) => {
      if (
        typeof path === 'string'
        && path.startsWith(host.baseDir + sep)
        && typeof data === 'string'
        && data.includes(rid)
        && data.includes('"dispatch":"pending"')
      ) {
        if (!interceptedFirst) {
          interceptedFirst = true
          appendEntered.resolve()
          await releaseAppend.promise
          eioCount += 1
          throw Object.assign(new Error('R17 P1-1 one-shot ledger appendFile EIO'), { code: 'EIO' })
        }
        reconstructEntered.resolve()
      }
      return proceed()
    })

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const reachedA = Promise.withResolvers()
    const failA = Promise.withResolvers()
    let failedA = false
    const offStream = host.root.on('llm/stream', (options, next) => {
      if (options.sessionId !== sid) return next()
      const lastUser = (options.messages ?? []).findLast(m => m.role === 'user' && m.source?.kind === 'user')
      if (lastUser?.source?.rpcId === rid && !failedA) {
        return (async function* () {
          reachedA.resolve()
          await failA.promise
          failedA = true
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', message: 'R17 P1-1 pre-relay error' } } }
        })()
      }
      return next()
    }, { prepend: true })
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    t.after(() => {
      realAppendFile.restore()
      offStream()
      releaseMaint.resolve()
      failA.resolve()
      releaseAppend.resolve()
      host.holdGate.resolve()
    })

    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maintenance not entered'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    round.nudge()
    await Promise.race([appendEntered.promise, delay(5000).then(() => assert.fail('appendFile not reached'))])
    const initialPending = host.rt.ledger.records(book).find(r => r.dispatch === 'pending' && r.rpcId === rid)
    assert.ok(initialPending && Number.isInteger(initialPending.seq), 'initial pending ledger row must exist before EIO rollback')
    releaseMaint.resolve()
    await maint
    await Promise.race([reachedA.promise, delay(5000).then(() => assert.fail('turn A not reached'))])
    assert.equal(await host.root.sessions.flush(agent.session), true)

    if (!failWriteFirst) {
      failA.resolve()
      await agent.whenIdle()
    }
    releaseAppend.resolve()
    if (releaseOpenerAfterReconstruct) {
      // Deterministic CI-load interleaving (#4207): keep the opener round active until the
      // host's 200ms backoff retry timer enters reconstruction for `rid`, proving EIO rollback
      // and durable auto-recovery settle cleanly even when reconstruction begins before the
      // opener round finishes.
      await withTimeout(
        reconstructEntered.promise,
        6000,
        'reconstructed pending ledger append did not start while opener was active',
      )
      assert.equal(host.rt.roomActive(room.id), true, 'opener round must still be active when retry starts reconstruction')
      assert.equal(
        host.rt.ledger.records(book).some(r => r === initialPending || r.seq === initialPending.seq),
        false,
        'rolled-back initial pending row must be removed before replacement append',
      )
    }
    host.holdGate.resolve()
    // Scope the rollback assertion to `initialPending` (unique object reference and monotonic
    // `seq`): when `failWriteFirst === false`, turn A has already exited (`agent.status === 'idle'`)
    // before EIO fires, so `drainRoomInbox` schedules the 200ms orphan-reconstruction retry right
    // away. Under CI load, opener teardown can exceed 200ms and let the host legitimately append a
    // brand-new durable replacement `dispatch: 'pending'` row (`seq > initialPending.seq`) before
    // `!roomActive(room.id)` is observed (#4207). Checking `!records.some(r => r.rpcId === rid)`
    // conflated that replacement with the rolled-back row and timed out forever. When
    // `failWriteFirst === true`, turn A is still running so NO pending row for `rid` may exist yet.
    await settle(
      () => eioCount === 1
        && !host.rt.ledger.records(book).some(r => r === initialPending || r.seq === initialPending.seq)
        && (!failWriteFirst || !host.rt.ledger.records(book).some(r => r.dispatch === 'pending' && r.rpcId === rid))
        && !host.rt.roomActive(room.id),
      6000,
      'EIO rollback and opener did not settle',
    )

    if (failWriteFirst) {
      assert.equal(agent.status, 'running')
      failA.resolve()
      await agent.whenIdle()
    }

    if (takeColdCut) {
      assert.equal(await host.root.sessions.flush(agent.session), true)
      await host.rt.ledger.flush()
      const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
      assert.equal((await cold.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, 1)
      await cold.root.sessionController.resolveAgent(sid)
      assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
      assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
      await settle(() => !cold.rt.roomActive(room.id) && cold.rt.roomOf(room.id).sessions[writer.id] !== undefined, 6000)
      const coldWriterSid = cold.rt.roomOf(room.id).sessions[writer.id]
      const coldWriter = cold.root.get('agents')?.get(coldWriterSid)
      if (coldWriter) { await coldWriter.whenIdle(); assert.equal(await cold.root.sessions.flush(coldWriter.session), true) }
      await cold.rt.ledger.flush()
      const coldWitness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
      const coldDisk = await coldWitness.rt.readSessionEvidence(coldWriterSid, AbortSignal.timeout(5000), { preferPersisted: true })
      const coldReceived = coldDisk.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
      assert.equal(allCopies(coldReceived, marker), 1, 'cold EIO cut must recover strictly 1 member input')
      assert.equal((await coldWitness.postBot('group-search', { roomId: room.id, query: marker })).body.value.results.length, 1, 'cold EIO cut must remain searchable')
      return
    }

    // Live host: NO retry and NO follow-up message -> must auto-reconstruct, deliver once, and stay searchable live & cold.
    await settle(() => {
      const rec = host.rt.ledger.records(book).find(r => r.rpcId === rid && r.dispatch === 'pending')
      return rec !== undefined
        && rec !== initialPending
        && rec.seq > initialPending.seq
        && host.rt.ledger.isPersisted(book, rec)
        && host.rt.ledger.records(book).some(e => e.event === 'dispatched' && e.targetSeq === rec.seq && e.botId === writer.id && e.proof === 'native' && host.rt.ledger.isPersisted(book, e))
        && !host.rt.roomActive(room.id)
    }, 6000, `failWriteFirst=${failWriteFirst}, releaseOpenerAfterReconstruct=${releaseOpenerAfterReconstruct}: solitary orphan did not auto-recover without retry`)

    const writerSid = host.rt.roomOf(room.id).sessions[writer.id]
    const liveWriter = host.root.get('agents')?.get(writerSid)
    if (liveWriter) { await liveWriter.whenIdle(); assert.equal(await host.root.sessions.flush(liveWriter.session), true) }
    await host.root.sessions.flush(agent.session)
    await host.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    const memberDisk = await witness.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    const received = memberDisk.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
    assert.equal(allCopies(received, marker), 1, `failWriteFirst=${failWriteFirst}, releaseOpenerAfterReconstruct=${releaseOpenerAfterReconstruct}: member must receive strictly 1 copy`)
    assert.equal((await host.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, 1)
    assert.equal((await witness.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, 1)
    assert.equal((await host.postBot('group-search', { roomId: room.id, query: marker })).body.value.results.length, 1)
    assert.equal((await witness.postBot('group-search', { roomId: room.id, query: marker })).body.value.results.length, 1)
  }

  await runSolitaryEio({ failWriteFirst: false })
  await runSolitaryEio({ failWriteFirst: false, releaseOpenerAfterReconstruct: true })
  await runSolitaryEio({ failWriteFirst: true })
  await runSolitaryEio({ failWriteFirst: true, takeColdCut: true })
})

test('PR #3128 R17 P1-2: stop-room-work after EIO rollback while native owner runs blocks same-ID and cold revival while allowing subsequent new requests', { timeout: 30000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)

  const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
  const book = `group-${room.id}`
  const rid = randomUUID()
  const marker = `r17stop${randomUUID().replaceAll('-', '')}`
  const text = `@${writer.name} ${marker}`

  const realAppendFile = installLedgerAppendHook()
  const appendEntered = Promise.withResolvers()
  const releaseAppend = Promise.withResolvers()
  let eioCount = 0
  realAppendFile.set(async (path, data, proceed) => {
    if (
      typeof path === 'string'
      && path.startsWith(host.baseDir + sep)
      && typeof data === 'string'
      && data.includes(rid)
      && data.includes('"dispatch":"pending"')
    ) {
      appendEntered.resolve()
      await releaseAppend.promise
      if (eioCount === 0) {
        eioCount += 1
        throw Object.assign(new Error('R17 P1-2 one-shot ledger appendFile EIO'), { code: 'EIO' })
      }
    }
    return proceed()
  })

  const enteredMaint = Promise.withResolvers()
  const releaseMaint = Promise.withResolvers()
  const reachedA = Promise.withResolvers()
  const failA = Promise.withResolvers()
  let failedA = false
  const offStream = host.root.on('llm/stream', (options, next) => {
    if (options.sessionId !== sid) return next()
    const lastUser = (options.messages ?? []).findLast(m => m.role === 'user' && m.source?.kind === 'user')
    if (lastUser?.source?.rpcId === rid && !failedA) {
      return (async function* () {
        reachedA.resolve()
        await failA.promise
        failedA = true
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', message: 'R17 P1-2 pre-relay error' } } }
      })()
    }
    return next()
  }, { prepend: true })
  const maint = agent.runMaintenance(() => {
    enteredMaint.resolve()
    return releaseMaint.promise
  })
  t.after(() => {
    realAppendFile.restore()
    offStream()
    releaseMaint.resolve()
    failA.resolve()
    releaseAppend.resolve()
    host.holdGate.resolve()
  })

  await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maintenance not entered'))])
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  round.nudge()
  await Promise.race([appendEntered.promise, delay(5000).then(() => assert.fail('appendFile not reached'))])
  releaseMaint.resolve()
  await maint
  await Promise.race([reachedA.promise, delay(5000).then(() => assert.fail('turn A not reached'))])
  assert.equal(await host.root.sessions.flush(agent.session), true)

  // Roll back candidate ledger row while native owner is STILL running and opener work is active.
  releaseAppend.resolve()
  await settle(() => eioCount === 1 && !host.rt.ledger.records(book).some(r => r.dispatch === 'pending' && r.rpcId === rid), 5000)
  assert.equal(agent.status, 'running')

  // Stop while native owner is still running and no ledger seq exists for rid.
  const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
  await settle(() => [...host.rt.roomProgress.values()].some(r => r.roomId === room.id && r.abort.signal.aborted) || !host.rt.roomActive(room.id), 5000)
  host.holdGate.resolve()
  assert.deepEqual((await stopPromise).body, { ok: true, value: true })
  assert.equal(host.rt.roomInbox.get(room.id)?.filter(p => p.rpcId === rid).length ?? 0, 0, 'stop must remove rolled-back native post even while owner runs')

  // Fail native turn, retry same ID on live host and on cold restart -> 0 member inputs for rid.
  failA.resolve()
  await agent.whenIdle()
  await settle(() => !host.rt.roomActive(room.id), 5000)
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  await delay(600)
  await host.rt.ledger.flush()

  const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  await cold.root.sessionController.resolveAgent(sid)
  assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  await delay(500)
  const writerSidBefore = cold.rt.roomOf(room.id).sessions[writer.id]
  if (writerSidBefore) {
    const beforeEv = await cold.rt.readSessionEvidence(writerSidBefore, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(allCopies(beforeEv.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room'), marker), 0)
  }
  assert.equal((await cold.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, 1)

  // A brand-new message after stop must still be received and delivered normally.
  const freshRid = randomUUID()
  const freshMarker = `r17fresh${randomUUID().replaceAll('-', '')}`
  const freshText = `@${writer.name} ${freshMarker}`
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: freshRid, text: freshText })).body, { ok: true, value: true })
  await agent.whenIdle()
  await settle(() => !host.rt.roomActive(room.id) && host.rt.roomOf(room.id).sessions[writer.id] !== undefined, 6000)
  const liveWriterSid = host.rt.roomOf(room.id).sessions[writer.id]
  const liveWriter = host.root.get('agents')?.get(liveWriterSid)
  if (liveWriter) { await liveWriter.whenIdle(); assert.equal(await host.root.sessions.flush(liveWriter.session), true) }
  await host.rt.ledger.flush()
  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  const freshDisk = await witness.rt.readSessionEvidence(liveWriterSid, AbortSignal.timeout(5000), { preferPersisted: true })
  const freshInputs = freshDisk.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  assert.equal(allCopies(freshInputs, marker), 0, 'cancelled message must stay 0 even after a fresh message runs')
  assert.equal(allCopies(freshInputs, freshMarker), 1, 'fresh message after stop must deliver normally')
  assert.equal((await witness.postBot('group-search', { roomId: room.id, query: freshMarker })).body.value.results.length, 1)
})

test('PR #3128 R18 P1-1: cold restart after EIO rollback and native turn exit BEFORE reconstructed ledger commits still recovers member delivery and group-search', { timeout: 30000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)

  const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
  const book = `group-${room.id}`
  const rid = randomUUID()
  const marker = `r18coldreconstruct${randomUUID().replaceAll('-', '')}`
  const text = `@${writer.name} ${marker}`

  const realAppendFile = installLedgerAppendHook()
  const firstAppendEntered = Promise.withResolvers()
  const releaseFirstAppend = Promise.withResolvers()
  const reconstructAppendEntered = Promise.withResolvers()
  const releaseReconstructAppend = Promise.withResolvers()
  let pendingAppendCount = 0
  realAppendFile.set(async (path, data, proceed) => {
    if (
      typeof path === 'string'
      && path.startsWith(host.baseDir + sep)
      && typeof data === 'string'
      && data.includes(rid)
      && data.includes('"dispatch":"pending"')
    ) {
      pendingAppendCount += 1
      if (pendingAppendCount === 1) {
        firstAppendEntered.resolve()
        await releaseFirstAppend.promise
        throw Object.assign(new Error('R18 P1-1 original ledger appendFile EIO'), { code: 'EIO' })
      }
      if (pendingAppendCount === 2) {
        reconstructAppendEntered.resolve()
        await releaseReconstructAppend.promise
      }
    }
    return proceed()
  })

  const enteredMaint = Promise.withResolvers()
  const releaseMaint = Promise.withResolvers()
  const reachedA = Promise.withResolvers()
  const failA = Promise.withResolvers()
  let failedA = false
  const offStream = host.root.on('llm/stream', (options, next) => {
    if (options.sessionId !== sid) return next()
    const lastUser = (options.messages ?? []).findLast(m => m.role === 'user' && m.source?.kind === 'user')
    if (lastUser?.source?.rpcId === rid && !failedA) {
      return (async function* () {
        reachedA.resolve()
        await failA.promise
        failedA = true
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', message: 'R18 P1-1 pre-relay error' } } }
      })()
    }
    return next()
  }, { prepend: true })
  const maint = agent.runMaintenance(() => {
    enteredMaint.resolve()
    return releaseMaint.promise
  })
  t.after(() => {
    releaseFirstAppend.resolve()
    releaseReconstructAppend.resolve()
    realAppendFile.restore()
    offStream()
    releaseMaint.resolve()
    failA.resolve()
    host.holdGate.resolve()
  })

  await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maintenance not entered'))])
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  round.nudge()
  await Promise.race([firstAppendEntered.promise, delay(5000).then(() => assert.fail('first appendFile not reached'))])
  releaseMaint.resolve()
  await maint
  await Promise.race([reachedA.promise, delay(5000).then(() => assert.fail('turn A not reached'))])
  assert.equal(await host.root.sessions.flush(agent.session), true)

  // Roll back the original ledger row while native turn is still active, then end opener round.
  releaseFirstAppend.resolve()
  host.holdGate.resolve()
  await settle(() => pendingAppendCount === 1 && !host.rt.ledger.records(book).some(r => r.dispatch === 'pending' && r.rpcId === rid) && !host.rt.roomActive(room.id), 6000)

  // Fail native turn and pause reconstructed ledger appendFile BEFORE it commits to disk.
  failA.resolve()
  await Promise.race([reconstructAppendEntered.promise, delay(5000).then(() => assert.fail('reconstruct appendFile not entered'))])
  await agent.whenIdle()
  assert.equal(await host.root.sessions.flush(agent.session), true)
  await host.rt.save()

  // Deliberately snapshot crash disk WITHOUT flushing the paused reconstructed ledger append!
  const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  assert.equal(cold.rt.ledger.records(book).filter(r => r.rpcId === rid && r.dispatch === 'pending').length, 0)
  assert.equal((await cold.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, 1)

  await cold.root.sessionController.resolveAgent(sid)
  assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  await settle(() => !cold.rt.roomActive(room.id) && cold.rt.roomOf(room.id).sessions[writer.id] !== undefined, 6000)
  const coldWriterSid = cold.rt.roomOf(room.id).sessions[writer.id]
  const coldWriter = cold.root.get('agents')?.get(coldWriterSid)
  if (coldWriter) { await coldWriter.whenIdle(); assert.equal(await cold.root.sessions.flush(coldWriter.session), true) }
  await cold.rt.ledger.flush()

  const coldWitness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
  const coldDisk = await coldWitness.rt.readSessionEvidence(coldWriterSid, AbortSignal.timeout(5000), { preferPersisted: true })
  const coldInputs = coldDisk.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  assert.equal(allCopies(coldInputs, marker), 1, 'cold crash before reconstructed append commits must still recover strictly 1 member input')
  assert.equal((await coldWitness.postBot('group-search', { roomId: room.id, query: marker })).body.value.results.length, 1, 'cold recovered message must be searchable')
  assert.equal((await coldWitness.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, 1)

  // Release original host's paused reconstruction as control -> must also recover strictly once.
  releaseReconstructAppend.resolve()
  await settle(() => {
    const rec = host.rt.ledger.records(book).find(r => r.rpcId === rid && r.dispatch === 'pending')
    return rec !== undefined
      && host.rt.ledger.records(book).some(e => e.event === 'dispatched' && e.targetSeq === rec.seq && e.botId === writer.id && e.proof === 'native' && host.rt.ledger.isPersisted(book, e))
      && !host.rt.roomActive(room.id)
  }, 6000)
})

test('PR #3128 R18 P1-2: stop-room-work while native claim is paused carries self-contained identity cancellation even if original append rolls back', { timeout: 35000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)

  for (const rollBack of [false, true]) {
    const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
    const book = `group-${room.id}`
    const rid = randomUUID()
    const marker = `r18stopclaim${randomUUID().replaceAll('-', '')}`
    const text = `@${writer.name} ${marker}`

    const realAppendFile = installLedgerAppendHook()
    const appendEntered = Promise.withResolvers()
    const releaseAppend = Promise.withResolvers()
    let eioCount = 0
    realAppendFile.set(async (path, data, proceed) => {
      if (
        typeof path === 'string'
        && path.startsWith(host.baseDir + sep)
        && typeof data === 'string'
        && data.includes(rid)
        && data.includes('"dispatch":"pending"')
        && eioCount === 0
      ) {
        appendEntered.resolve()
        await releaseAppend.promise
        if (rollBack) {
          eioCount += 1
          throw Object.assign(new Error('R18 P1-2 one-shot source ledger EIO'), { code: 'EIO' })
        }
      }
      return proceed()
    })

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const atRequest = Promise.withResolvers()
    const releaseNative = Promise.withResolvers()
    const offReq = host.root.on('agent/request', async (payload, next) => {
      if (payload?.agent?.id === sid) {
        atRequest.resolve()
        await releaseNative.promise
      }
      return next()
    })
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    t.after(() => {
      releaseAppend.resolve()
      releaseNative.resolve()
      releaseMaint.resolve()
      host.holdGate.resolve()
      offReq()
      realAppendFile.restore()
    })

    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maintenance not entered'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    round.nudge()
    await Promise.race([appendEntered.promise, delay(5000).then(() => assert.fail('first appendFile not reached'))])
    const original = host.rt.ledger.records(book).find(r => r.rpcId === rid && r.dispatch === 'pending')
    assert.ok(original)
    releaseMaint.resolve()
    await maint
    await Promise.race([atRequest.promise, delay(5000).then(() => assert.fail('native agent/request not reached'))])
    assert.equal(host.rt.roomInbox.get(room.id)?.filter(p => p.rpcId === rid).length ?? 0, 0)

    const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
    await settle(() => host.rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === original.seq && r.cancelled === true), 5000)
    host.holdGate.resolve()
    releaseAppend.resolve()
    assert.deepEqual((await stopPromise).body, { ok: true, value: true })

    // Persisted cancellation mark must carry self-contained rpcId even if original row rolled back.
    const cancelById = host.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === rid && host.rt.ledger.isPersisted(book, r))
    assert.equal(cancelById.length, 1, `rollBack=${rollBack}: cancellation mark must persist self-contained rpcId`)

    // Release the already-claimed native turn without any retry -> member must receive 0 copies.
    releaseNative.resolve()
    await agent.whenIdle()
    await settle(() => !host.rt.roomActive(room.id), 5000)
    await host.root.sessions.flush(agent.session)
    await host.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    const writerSid = witness.rt.roomOf(room.id).sessions[writer.id]
    if (writerSid) {
      const disk = await witness.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(allCopies(disk.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room'), marker), 0, `rollBack=${rollBack}: member must not receive cancelled message`)
    }
    assert.equal((await witness.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, rollBack ? 0 : 1)

    // Cold same-ID retry must also stay 0, while a brand-new message works normally.
    await witness.root.sessionController.resolveAgent(sid)
    assert.deepEqual((await witness.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    await delay(400)
    const freshRid = randomUUID()
    const freshMarker = `r18fresh${randomUUID().replaceAll('-', '')}`
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: freshRid, text: `@${writer.name} ${freshMarker}` })).body, { ok: true, value: true })
    await agent.whenIdle()
    await settle(() => !host.rt.roomActive(room.id) && host.rt.roomOf(room.id).sessions[writer.id] !== undefined, 6000)
    const liveWriterSid = host.rt.roomOf(room.id).sessions[writer.id]
    const liveWriter = host.root.get('agents')?.get(liveWriterSid)
    if (liveWriter) { await liveWriter.whenIdle(); assert.equal(await host.root.sessions.flush(liveWriter.session), true) }
    await host.rt.ledger.flush()
    const freshWitness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    const freshEv = await freshWitness.rt.readSessionEvidence(liveWriterSid, AbortSignal.timeout(5000), { preferPersisted: true })
    const freshInputs = freshEv.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
    assert.equal(allCopies(freshInputs, marker), 0)
    assert.equal(allCopies(freshInputs, freshMarker), 1, `rollBack=${rollBack}: fresh message after stop must deliver once`)
  }
})

test('PR #3128 R19 P1-1: cold crash after assistant relay request (TOOL_NOT_STARTED) or mid-relay (TOOL_OUTCOME_UNKNOWN) recovers unreceived work and dedups already-received work by message identity', { timeout: 45000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)
  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  // Case A: crash after assistant/message (tool-call) persisted, before tools.execute starts (TOOL_NOT_STARTED).
  {
    const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
    const book = `group-${room.id}`
    const rid = randomUUID()
    const marker = `r19notstarted${randomUUID().replaceAll('-', '')}`
    const text = `@${writer.name} ${marker}`

    const realAppendFile = installLedgerAppendHook()
    const atAppend = Promise.withResolvers()
    const releaseAppend = Promise.withResolvers()
    let writesFailed = 0
    realAppendFile.set(async (path, line, proceed) => {
      if (
        typeof path === 'string'
        && path.startsWith(host.baseDir + sep)
        && typeof line === 'string'
        && line.includes(rid)
        && line.includes('"dispatch":"pending"')
        && writesFailed === 0
      ) {
        atAppend.resolve()
        await releaseAppend.promise
        writesFailed += 1
        throw Object.assign(new Error('R19 P1-1a one-shot EIO'), { code: 'EIO' })
      }
      return proceed()
    })

    const realExecute = host.root.tools.execute
    const atExecute = Promise.withResolvers()
    const releaseExecute = Promise.withResolvers()
    host.root.tools.execute = async function (input) {
      if (input.agent?.id === sid && input.calls.some(c => c.name === 'group_relay' || c.name === 'run_code')) {
        atExecute.resolve()
        await releaseExecute.promise
      }
      return realExecute.call(this, input)
    }

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    t.after(() => {
      releaseMaint.resolve()
      releaseAppend.resolve()
      releaseExecute.resolve()
      host.holdGate.resolve()
      realAppendFile.restore()
      host.root.tools.execute = realExecute
    })

    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maint not entered'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    round.nudge()
    await Promise.race([atAppend.promise, delay(5000).then(() => assert.fail('append not reached'))])
    releaseMaint.resolve()
    await maint
    await Promise.race([atExecute.promise, delay(5000).then(() => assert.fail('tools.execute not reached'))])

    releaseAppend.resolve()
    host.holdGate.resolve()
    await settle(() => writesFailed === 1 && !host.rt.ledger.records(book).some(r => r.dispatch === 'pending' && r.rpcId === rid) && !host.rt.roomActive(room.id), 6000)
    assert.equal(await host.root.sessions.flush(agent.session), true)
    await host.rt.ledger.flush()
    await host.rt.save()

    const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    await cold.rt.load()
    const { agent: coldAgent } = await cold.root.sessionController.resolveAgent(sid)
    const tail = coldAgent.session.snapshotEvents().slice(coldAgent.session.snapshotEvents().findIndex(e => e.type === 'user/message' && e.data?.source?.rpcId === rid))
    assert.equal(tail.find(e => e.type === 'tool/result')?.data?.error?.code, 'TOOL_NOT_STARTED')
    assert.equal(tail.find(e => e.type === 'turn/end')?.data?.reason?.kind, 'interrupted')

    assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    await settle(() => !cold.rt.roomActive(room.id) && cold.rt.roomOf(room.id).sessions[writer.id] !== undefined, 6000)
    const coldWriterSid = cold.rt.roomOf(room.id).sessions[writer.id]
    const coldWriter = cold.root.get('agents')?.get(coldWriterSid)
    if (coldWriter) { await coldWriter.whenIdle(); assert.equal(await cold.root.sessions.flush(coldWriter.session), true) }
    await cold.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
    const diskEv = await witness.rt.readSessionEvidence(coldWriterSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(allCopies(roomInputs(diskEv.events), marker), 1, 'TOOL_NOT_STARTED crash must recover strictly 1 member input')
    assert.equal((await witness.postBot('group-search', { roomId: room.id, query: marker })).body.value.results.length, 1)
    assert.equal((await witness.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, 1)

    releaseExecute.resolve()
    await agent.whenIdle()
    await settle(() => !host.rt.roomActive(room.id), 5000)
  }

  // Case B1: crash mid-relay AFTER `tool/call` is on disk, BEFORE member receives (`TOOL_OUTCOME_UNKNOWN`) -> recovers strictly 1 member input.
  {
    const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
    const book = `group-${room.id}`
    const rid = randomUUID()
    const marker = `r19unknownunreceived${randomUUID().replaceAll('-', '')}`
    const text = `@${writer.name} ${marker}`

    const realAppendFile = installLedgerAppendHook()
    const atAppend = Promise.withResolvers()
    const releaseAppend = Promise.withResolvers()
    let writesFailed = 0
    realAppendFile.set(async (path, line, proceed) => {
      if (
        typeof path === 'string'
        && path.startsWith(host.baseDir + sep)
        && typeof line === 'string'
        && line.includes(rid)
        && line.includes('"dispatch":"pending"')
        && writesFailed === 0
      ) {
        atAppend.resolve()
        await releaseAppend.promise
        writesFailed += 1
        throw Object.assign(new Error('R19 P1-1b1 one-shot EIO'), { code: 'EIO' })
      }
      return proceed()
    })

    const realLoad = host.rt.load
    const inRelayLoad = Promise.withResolvers()
    const releaseRelayLoad = Promise.withResolvers()
    let armedRelayLoad = false
    let caughtRelayLoad = false
    host.rt.load = async function (...args) {
      if (armedRelayLoad && !caughtRelayLoad) {
        const evs = agent.session.snapshotEvents()
        const idx = evs.findIndex(e => e.type === 'user/message' && e.data?.source?.rpcId === rid)
        if (idx >= 0 && evs.slice(idx).some(e => e.type === 'tool/call' && (e.data?.name === 'group_relay' || e.data?.name === 'run_code'))) {
          caughtRelayLoad = true
          inRelayLoad.resolve()
          await releaseRelayLoad.promise
        }
      }
      return realLoad.apply(this, args)
    }

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    t.after(() => {
      releaseMaint.resolve()
      releaseAppend.resolve()
      releaseRelayLoad.resolve()
      host.holdGate.resolve()
      host.rt.load = realLoad
      realAppendFile.restore()
    })

    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maint not entered'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    round.nudge()
    await Promise.race([atAppend.promise, delay(5000).then(() => assert.fail('append not reached'))])
    releaseAppend.resolve()
    host.holdGate.resolve()
    await settle(() => writesFailed === 1 && !host.rt.ledger.records(book).some(r => r.dispatch === 'pending' && r.rpcId === rid) && !host.rt.roomActive(room.id), 6000)
    armedRelayLoad = true
    releaseMaint.resolve()
    await maint
    await Promise.race([inRelayLoad.promise, delay(6000).then(() => assert.fail('group_relay rt.load after tool/call not reached'))])
    assert.equal(await host.root.sessions.flush(agent.session), true)
    await host.rt.ledger.flush()
    await host.rt.save()

    const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    await cold.rt.load()
    const { agent: coldAgent } = await cold.root.sessionController.resolveAgent(sid)
    const tail = coldAgent.session.snapshotEvents().slice(coldAgent.session.snapshotEvents().findIndex(e => e.type === 'user/message' && e.data?.source?.rpcId === rid))
    assert.equal(tail.find(e => e.type === 'tool/result')?.data?.error?.code, 'TOOL_OUTCOME_UNKNOWN')

    assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    await settle(() => !cold.rt.roomActive(room.id) && cold.rt.roomOf(room.id).sessions[writer.id] !== undefined, 6000)
    const coldWriterSid = cold.rt.roomOf(room.id).sessions[writer.id]
    const coldWriter = cold.root.get('agents')?.get(coldWriterSid)
    if (coldWriter) { await coldWriter.whenIdle(); assert.equal(await cold.root.sessions.flush(coldWriter.session), true) }
    await cold.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
    const diskEv = await witness.rt.readSessionEvidence(coldWriterSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(allCopies(roomInputs(diskEv.events), marker), 1, 'TOOL_OUTCOME_UNKNOWN before member receipt must recover strictly 1 input')
    assert.equal((await witness.postBot('group-search', { roomId: room.id, query: marker })).body.value.results.length, 1)
    assert.equal((await witness.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, 1)

    releaseRelayLoad.resolve()
    await agent.whenIdle()
    await settle(() => !host.rt.roomActive(room.id), 5000)
  }

  // Case B2: crash mid-relay AFTER `tool/call` is on disk AND member already persisted `user/message`
  // (`TOOL_OUTCOME_UNKNOWN`, no `tool/result` on disk) -> must deduplicate by `roomMessageIdentities`.
  {
    const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
    const book = `group-${room.id}`
    const rid = randomUUID()
    const marker = `r19outcomeunknown${randomUUID().replaceAll('-', '')}`
    const text = `@${writer.name} ${marker}`

    const realAppendFile = installLedgerAppendHook()
    const atAppend = Promise.withResolvers()
    const releaseAppend = Promise.withResolvers()
    let writesFailed = 0
    realAppendFile.set(async (path, line, proceed) => {
      if (
        typeof path === 'string'
        && path.startsWith(host.baseDir + sep)
        && typeof line === 'string'
        && line.includes(rid)
        && line.includes('"dispatch":"pending"')
        && writesFailed === 0
      ) {
        atAppend.resolve()
        await releaseAppend.promise
        writesFailed += 1
        throw Object.assign(new Error('R19 P1-1b2 one-shot EIO'), { code: 'EIO' })
      }
      return proceed()
    })

    const realLoad = host.rt.load
    const inRelayLoad = Promise.withResolvers()
    const releaseRelayLoad = Promise.withResolvers()
    let armedRelayLoad = false
    let caughtRelayLoad = false
    host.rt.load = async function (...args) {
      if (armedRelayLoad && !caughtRelayLoad) {
        const evs = agent.session.snapshotEvents()
        const idx = evs.findIndex(e => e.type === 'user/message' && e.data?.source?.rpcId === rid)
        if (idx >= 0 && evs.slice(idx).some(e => e.type === 'tool/call' && (e.data?.name === 'group_relay' || e.data?.name === 'run_code'))) {
          caughtRelayLoad = true
          inRelayLoad.resolve()
          await releaseRelayLoad.promise
        }
      }
      return realLoad.apply(this, args)
    }

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    t.after(() => {
      releaseMaint.resolve()
      releaseAppend.resolve()
      releaseRelayLoad.resolve()
      host.holdGate.resolve()
      host.rt.load = realLoad
      realAppendFile.restore()
    })

    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maint not entered'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    round.nudge()
    await Promise.race([atAppend.promise, delay(5000).then(() => assert.fail('append not reached'))])
    releaseAppend.resolve()
    host.holdGate.resolve()
    await settle(() => writesFailed === 1 && !host.rt.ledger.records(book).some(r => r.dispatch === 'pending' && r.rpcId === rid) && !host.rt.roomActive(room.id), 6000)
    armedRelayLoad = true
    releaseMaint.resolve()
    await maint
    await Promise.race([inRelayLoad.promise, delay(6000).then(() => assert.fail('group_relay rt.load after tool/call not reached'))])
    assert.equal(await host.root.sessions.flush(agent.session), true)
    await host.rt.ledger.flush()
    await host.rt.save()

    // Snapshot 1: room session has `tool/call` persisted with NO `tool/result` yet, and 0 pending ledger rows.
    const crashDir = host.snapshotCrashDisk()

    // Now let the original host finish delivering to `writer`, so `writer`'s real DSH session
    // persists `user/message` (carrying `source.roomMessageIdentities`).
    releaseRelayLoad.resolve()
    await agent.whenIdle()
    await settle(() => !host.rt.roomActive(room.id) && host.rt.roomOf(room.id).sessions[writer.id] !== undefined, 6000)
    const writerSid = host.rt.roomOf(room.id).sessions[writer.id]
    const writerAgent = host.root.get('agents')?.get(writerSid)
    if (writerAgent) { await writerAgent.whenIdle(); assert.equal(await host.root.sessions.flush(writerAgent.session), true) }
    await host.rt.save()

    // Overlay ONLY `writer`'s persisted session + team state onto Snapshot 1, faithfully producing
    // the real crash cut where `writer` already received the message while room `tool/result` did not flush.
    const afterWriterDir = host.snapshotCrashDisk()
    const copyWriterSession = async (srcDir, dstDir) => {
      for (const entry of await fsPromises.readdir(srcDir, { withFileTypes: true })) {
        const s = join(srcDir, entry.name)
        const d = join(dstDir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name === writerSid) {
            await fsPromises.cp(s, d, { recursive: true, force: true })
          } else {
            await fsPromises.mkdir(d, { recursive: true })
            await copyWriterSession(s, d)
          }
        } else if (entry.name.includes(writerSid)) {
          await fsPromises.copyFile(s, d)
        }
      }
    }
    await copyWriterSession(join(afterWriterDir, 'dsh'), join(crashDir, 'dsh'))
    await fsPromises.copyFile(join(afterWriterDir, 'bot-home', 'state.json'), join(crashDir, 'bot-home', 'state.json'))

    const cold = await createRealDshWebHost(t, { baseDir: crashDir })
    await cold.rt.load()
    const { agent: coldAgent } = await cold.root.sessionController.resolveAgent(sid)
    const tail = coldAgent.session.snapshotEvents().slice(coldAgent.session.snapshotEvents().findIndex(e => e.type === 'user/message' && e.data?.source?.rpcId === rid))
    assert.equal(tail.find(e => e.type === 'tool/result')?.data?.error?.code, 'TOOL_OUTCOME_UNKNOWN')

    assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    await delay(600)
    await settle(() => !cold.rt.roomActive(room.id), 5000)
    const coldWriter = cold.root.get('agents')?.get(writerSid)
    if (coldWriter) { await coldWriter.whenIdle(); assert.equal(await cold.root.sessions.flush(coldWriter.session), true) }
    await cold.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
    const diskEv = await witness.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(allCopies(roomInputs(diskEv.events), marker), 1, 'TOOL_OUTCOME_UNKNOWN after member receipt must NOT duplicate delivery')
    assert.equal((await witness.postBot('group-search', { roomId: room.id, query: marker })).body.value.results.length, 1)
    assert.equal((await witness.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, 1)
  }
})

test('PR #3128 R19 P1-2: transient EIO during cold orphan reconstruction retains recovery obligation and self-recovers after disk heals without manual retry', { timeout: 30000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)
  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  // Released before ANY host dispose runs (node:test `t.after` is FIFO and the hosts'
  // dispose hooks are only registered inside `setupActiveGroupForR6`/`createRealDshWebHost`
  // below): if this test throws early, the warm host's paused reconstruction write must not
  // stay wedged behind this gate while `dispose` waits on the ledger write chain — that
  // exact ordering turned past failures into ~120s teardown stalls. Registering the release
  // first guarantees the write proceeds during teardown on every path.
  const releaseWarmReconstruct = Promise.withResolvers()
  t.after(() => releaseWarmReconstruct.resolve())

  const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
  const book = `group-${room.id}`
  const rid = randomUUID()
  const marker = `r19coldretry${randomUUID().replaceAll('-', '')}`
  const text = `@${writer.name} ${marker}`

  const realAppendFile = installLedgerAppendHook()
  const firstAppendEntered = Promise.withResolvers()
  const releaseFirstAppend = Promise.withResolvers()
  const warmReconstructEntered = Promise.withResolvers()
  let warmPendingCount = 0
  let coldBaseDir = ''
  let coldDiskDown = true
  let coldAttempts = 0
  let coldFailures = 0
  // Resolved on the 2nd transient cold EIO so the >= 2 contract below waits for the
  // host's OWN scheduled retry (200ms backoff timer in groups.js) instead of racing
  // `adoptLiveWork` against that timer. A slow CI runner can stretch the gap between
  // the cold host's first reconstruction attempt and its scheduled retry past a
  // fixed `ledger.flush()` await, which previously made the count read 1 (#3699).
  const secondColdFailure = Promise.withResolvers()

  realAppendFile.set(async (path, data, proceed) => {
    if (typeof path === 'string' && typeof data === 'string' && data.includes(rid) && data.includes('"dispatch":"pending"')) {
      if (path.startsWith(host.baseDir + sep)) {
        warmPendingCount += 1
        if (warmPendingCount === 1) {
          firstAppendEntered.resolve()
          await releaseFirstAppend.promise
          throw Object.assign(new Error('R19 P1-2 warm original EIO'), { code: 'EIO' })
        }
        if (warmPendingCount === 2) {
          warmReconstructEntered.resolve()
          await releaseWarmReconstruct.promise
        }
      } else if (coldBaseDir !== '' && path.startsWith(coldBaseDir + sep)) {
        coldAttempts += 1
        if (coldDiskDown) {
          coldFailures += 1
          if (coldFailures === 2) secondColdFailure.resolve()
          throw Object.assign(new Error('R19 P1-2 transient cold reconstruction EIO'), { code: 'EIO' })
        }
      }
    }
    return proceed()
  })

  const enteredMaint = Promise.withResolvers()
  const releaseMaint = Promise.withResolvers()
  const reachedA = Promise.withResolvers()
  const failA = Promise.withResolvers()
  let failedA = false
  const offStream = host.root.on('llm/stream', (options, next) => {
    if (options.sessionId !== sid) return next()
    const lastUser = (options.messages ?? []).findLast(m => m.role === 'user' && m.source?.kind === 'user')
    if (lastUser?.source?.rpcId === rid && !failedA) {
      return (async function* () {
        reachedA.resolve()
        await failA.promise
        failedA = true
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', message: 'R19 P1-2 pre-relay error' } } }
      })()
    }
    return next()
  }, { prepend: true })
  const maint = agent.runMaintenance(() => {
    enteredMaint.resolve()
    return releaseMaint.promise
  })
  t.after(() => {
    releaseFirstAppend.resolve()
    releaseWarmReconstruct.resolve()
    releaseMaint.resolve()
    failA.resolve()
    host.holdGate.resolve()
    offStream()
    realAppendFile.restore()
  })

  await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maint not entered'))])
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  round.nudge()
  await Promise.race([firstAppendEntered.promise, delay(5000).then(() => assert.fail('first append not reached'))])
  releaseMaint.resolve()
  await maint
  await Promise.race([reachedA.promise, delay(5000).then(() => assert.fail('turn A not reached'))])
  assert.equal(await host.root.sessions.flush(agent.session), true)
  releaseFirstAppend.resolve()
  host.holdGate.resolve()
  await settle(() => warmPendingCount === 1 && !host.rt.ledger.records(book).some(r => r.dispatch === 'pending' && r.rpcId === rid) && !host.rt.roomActive(room.id), 6000)

  failA.resolve()
  await Promise.race([warmReconstructEntered.promise, delay(5000).then(() => assert.fail('warm reconstruct not reached'))])
  await agent.whenIdle()
  assert.equal(await host.root.sessions.flush(agent.session), true)
  await host.rt.save()

  coldBaseDir = host.snapshotCrashDisk()
  const cold = await createRealDshWebHost(t, { baseDir: coldBaseDir })
  await cold.root.sessionController.resolveAgent(sid)
  await cold.rt.adoptLiveWork({ lazy: true })
  await cold.rt.ledger.flush().catch(() => {})
  // Event-driven gate: the 2nd cold failure only happens once the host's scheduled
  // retry timer fires and re-attempts reconstruction, so wait for that signal
  // (with a hard ceiling) instead of assuming it landed during the flush above.
  await Promise.race([secondColdFailure.promise, delay(8000).then(() => assert.fail(`second transient cold failure not reached (coldFailures=${coldFailures})`))])
  assert.ok(coldFailures >= 2, `expected transient cold failures >= 2, got ${coldFailures}`)
  // Bounded-poll bookkeeping observation, NOT an instant count: the failure write rejects
  // inside the reconstruction pass, but the ledger's in-memory rollback only completes
  // after the error path's real filesystem work (post-write stat / truncate-repair / close)
  // — macrotasks — while this test's continuation after `secondColdFailure` chains in
  // microtasks. Cold startup also fires several independent recovery triggers back to back
  // (before the 200ms backoff timer takes over), so every few milliseconds some retry
  // re-inserts the pending record and rolls it back again. A synchronous zero-count read
  // therefore races those legitimate windows and can observe 1 with perfectly correct
  // bookkeeping (Nightly ubuntu run 50067452715). What this poll establishes is exactly one
  // fact: within a write-chain quiet window the in-memory ledger is OBSERVED rolled back
  // to zero pending rows for `rid`. Quiet windows dominate quickly once the exponential
  // backoff engages (200ms → 400ms → …), so correct bookkeeping reaches that observation
  // fast; if the rollback is broken (record never filtered out of memory) or the identity
  // is re-appended without rollback (duplicate/stuck insert), zero can never be observed
  // in any window and this poll deterministically fails. The poll alone does NOT prove the
  // write chain fully drained or that the disk carries no residue — the durability
  // dimension is covered by the direct disk read right below and end-to-end by the
  // strict-once healing assertions further down.
  await settle(() => cold.rt.ledger.records(book).filter(r => r.rpcId === rid && r.dispatch === 'pending').length === 0, 8000, () => `cold reconstruction bookkeeping never converged to zero pending records (attempts=${coldAttempts}, failures=${coldFailures}, mem=${cold.rt.ledger.records(book).filter(r => r.rpcId === rid && r.dispatch === 'pending').length}) — rollback must complete in a write-chain quiet window`)

  // Direct disk cross-check while the disk is still "down": every cold write carrying the
  // `rid` pending row is rejected inside the hook BEFORE any bytes reach `fh.write`, so a
  // correct implementation cannot have persisted such a row. Reading the raw ledger file
  // directly proves no durable `dispatch:pending` residue exists for `rid` (torn
  // half-written lines are not valid JSON and are not records). Any durable regression
  // (a row landing on disk despite the injected failure, or a write path bypassing the
  // hook) fails here deterministically instead of relying on end-state inference.
  const coldLedgerFile = join(coldBaseDir, 'bot-home', 'ledger', `${book}.jsonl`)
  // Only a genuinely absent file reads as an empty ledger; any other read error
  // (EIO/EACCES/…) must surface instead of masquerading as a clean disk.
  const coldLedgerText = await fsPromises.readFile(coldLedgerFile, 'utf8').catch(err => {
    if (err?.code === 'ENOENT') return ''
    throw err
  })
  const durablePendingRows = coldLedgerText
    .split('\n')
    .filter(row => row !== '')
    .map(row => {
      try { return JSON.parse(row) } catch { return undefined }
    })
    .filter(row => row !== undefined && row.rpcId === rid && row.dispatch === 'pending' && row.event === undefined && row.session !== true)
  assert.equal(durablePendingRows.length, 0, `transient cold EIO must not persist durable pending rows for ${rid}, got ${durablePendingRows.length}`)

  // Restore disk health WITHOUT any manual retry, new send, or restart -> must auto-recover!
  coldDiskDown = false
  await settle(() => (
    coldAttempts - coldFailures >= 1
    && !cold.rt.roomActive(room.id)
    && cold.rt.roomOf(room.id).sessions[writer.id] !== undefined
  ), 8000, 'cold host did not spontaneously reconstruct and dispatch after disk healed')

  const coldWriterSid = cold.rt.roomOf(room.id).sessions[writer.id]
  const coldWriter = cold.root.get('agents')?.get(coldWriterSid)
  if (coldWriter) { await coldWriter.whenIdle(); assert.equal(await cold.root.sessions.flush(coldWriter.session), true) }
  await cold.rt.ledger.flush()

  const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
  const diskEv = await witness.rt.readSessionEvidence(coldWriterSid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(allCopies(roomInputs(diskEv.events), marker), 1, 'spontaneous cold recovery must deliver strictly once')
  assert.equal((await witness.postBot('group-search', { roomId: room.id, query: marker })).body.value.results.length, 1)
  assert.equal((await witness.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, 1)

  releaseWarmReconstruct.resolve()
})

test('PR #3128 R20 P1: cold restart after async group_relay succeeded with rolled-back ledger recovers unreceived/partial members without duplicating received members or completed rounds, and honors stop', { timeout: 45000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)
  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  const cutAfterSuccess = async ({ partial = false, stopBeforeCut = false } = {}) => {
    const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
    const chief = host.rt.botOf(host.rt.roomOf(room.id).admin)
    const book = `group-${room.id}`
    const rid = randomUUID()
    const marker = `r20aftersuccess${randomUUID().replaceAll('-', '')}`
    const text = `${partial ? `@${chief.name} ` : ''}@${writer.name} ${marker}`

    const realAppendFile = installLedgerAppendHook()
    const realDeliver = host.rt.deliver
    const atAppend = Promise.withResolvers()
    const releaseAppend = Promise.withResolvers()
    const atWriterDeliver = Promise.withResolvers()
    const releaseWriterDeliver = Promise.withResolvers()
    let writesFailed = 0
    realAppendFile.set(async (path, line, proceed) => {
      if (
        typeof path === 'string'
        && path.startsWith(host.baseDir + sep)
        && typeof line === 'string'
        && line.includes(rid)
        && line.includes('"dispatch":"pending"')
        && writesFailed === 0
      ) {
        atAppend.resolve()
        await releaseAppend.promise
        writesFailed += 1
        throw Object.assign(new Error('R20 P1 one-shot write-ahead EIO'), { code: 'EIO' })
      }
      return proceed()
    })
    host.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.text.includes(marker)) {
        atWriterDeliver.resolve()
        await releaseWriterDeliver.promise
      }
      return realDeliver.call(this, args)
    }

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    t.after(() => {
      releaseMaint.resolve()
      releaseAppend.resolve()
      releaseWriterDeliver.resolve()
      host.holdGate.resolve()
      host.rt.deliver = realDeliver
      realAppendFile.restore()
    })

    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maint not entered'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    round.nudge()
    await Promise.race([atAppend.promise, delay(5000).then(() => assert.fail('append not reached'))])
    releaseAppend.resolve()
    host.holdGate.resolve()
    await settle(() => writesFailed === 1 && !host.rt.ledger.records(book).some(r => r.dispatch === 'pending' && r.rpcId === rid) && !host.rt.roomActive(room.id), 6000)
    releaseMaint.resolve()
    await maint
    await Promise.race([atWriterDeliver.promise, delay(6000).then(() => assert.fail('writer deliver gate not reached'))])
    await agent.whenIdle()
    if (partial) {
      const chiefSid = host.rt.roomOf(room.id).sessions[chief.id]
      const chiefAgent = host.root.get('agents')?.get(chiefSid)
      assert.ok(chiefAgent)
      await chiefAgent.whenIdle()
      assert.equal(await host.root.sessions.flush(chiefAgent.session), true)
    }
    if (stopBeforeCut) {
      const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
      releaseWriterDeliver.resolve()
      assert.deepEqual((await stopPromise).body, { ok: true, value: true })
      await settle(() => !host.rt.roomActive(room.id), 5000)
    }
    assert.equal(await host.root.sessions.flush(agent.session), true)
    await host.rt.ledger.flush()
    await host.rt.save()

    // Confirm raw disk state before cold boot has 0 non-session rows for `rid` and a non-error `tool/result`.
    assert.equal(host.rt.ledger.records(book).filter(r => r.event === undefined && r.session !== true && r.rpcId === rid).length, 0)
    const rawTail = agent.session.snapshotEvents().slice(agent.session.snapshotEvents().findIndex(e => e.type === 'user/message' && e.data?.source?.rpcId === rid))
    const relayRes = rawTail.find(e => e.type === 'tool/result')
    assert.ok(relayRes && relayRes.data?.error === undefined && relayRes.data?.message?.isError !== true)

    const diskCut = host.snapshotCrashDisk()
    return { host, room, sid, agent, writer, chief, book, rid, marker, text, diskCut, releaseWriterDeliver }
  }

  // Case 1: single member, 0 received after successful async group_relay -> cold adopt recovers strictly 1/1/1.
  {
    const d = await cutAfterSuccess({ partial: false })
    const cold = await createRealDshWebHost(t, { baseDir: d.diskCut })
    await cold.rt.adoptLiveWork({ lazy: true })
    await settle(() => !cold.rt.roomActive(d.room.id) && cold.rt.roomOf(d.room.id).sessions[d.writer.id] !== undefined, 6500)
    assert.deepEqual((await cold.postBot('send', { sessionId: d.room.id, requestId: d.rid, text: d.text })).body, { ok: true, value: true })
    await delay(400)
    const writerSid = cold.rt.roomOf(d.room.id).sessions[d.writer.id]
    const coldWriter = cold.root.get('agents')?.get(writerSid)
    if (coldWriter) { await coldWriter.whenIdle(); assert.equal(await cold.root.sessions.flush(coldWriter.session), true) }
    await cold.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
    const diskEv = await witness.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(allCopies(roomInputs(diskEv.events), d.marker), 1, 'after-success single member must recover strictly 1 input')
    assert.equal((await witness.postBot('group-search', { roomId: d.room.id, query: d.marker })).body.value.results.length, 1)
    assert.equal((await witness.postBot('room-chat', { roomId: d.room.id })).body.value.items.filter(e => e.requestId === d.rid).length, 1)
    // Prior completed opener round must NOT be reconstructed as a synthetic dispatch:pending row.
    assert.equal(witness.rt.ledger.records(d.book).filter(r => r.dispatch === 'pending' && r.rpcId !== d.rid).length, 0)

    d.releaseWriterDeliver.resolve()
    await settle(() => !d.host.rt.roomActive(d.room.id), 6000)
  }

  // Case 2: two members, Chief already persisted receipt & Writer missed -> cold adopt delivers ONLY to Writer (1 / 1).
  {
    const d = await cutAfterSuccess({ partial: true })
    const cold = await createRealDshWebHost(t, { baseDir: d.diskCut })
    await cold.rt.adoptLiveWork({ lazy: true })
    await settle(() => !cold.rt.roomActive(d.room.id) && cold.rt.roomOf(d.room.id).sessions[d.writer.id] !== undefined, 6500)
    assert.deepEqual((await cold.postBot('send', { sessionId: d.room.id, requestId: d.rid, text: d.text })).body, { ok: true, value: true })
    await delay(400)
    for (const bot of [d.chief, d.writer]) {
      const mSid = cold.rt.roomOf(d.room.id).sessions[bot.id]
      const mAgent = cold.root.get('agents')?.get(mSid)
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await cold.root.sessions.flush(mAgent.session), true) }
    }
    await cold.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
    const chiefEv = await witness.rt.readSessionEvidence(cold.rt.roomOf(d.room.id).sessions[d.chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const writerEv = await witness.rt.readSessionEvidence(cold.rt.roomOf(d.room.id).sessions[d.writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(allCopies(roomInputs(chiefEv.events), d.marker), 1, 'already-received member must stay at 1 input')
    assert.equal(allCopies(roomInputs(writerEv.events), d.marker), 1, 'missing member must recover strictly 1 input')
    assert.equal((await witness.postBot('group-search', { roomId: d.room.id, query: d.marker })).body.value.results.length, 1)
    assert.equal((await witness.postBot('room-chat', { roomId: d.room.id })).body.value.items.filter(e => e.requestId === d.rid).length, 1)

    d.releaseWriterDeliver.resolve()
    await settle(() => !d.host.rt.roomActive(d.room.id), 6000)
  }

  // Case 3: stop-room-work after async group_relay succeeded with rolled-back ledger blocks cold revival and same-ID retry.
  {
    const d = await cutAfterSuccess({ partial: false, stopBeforeCut: true })
    const cold = await createRealDshWebHost(t, { baseDir: d.diskCut })
    await cold.rt.adoptLiveWork({ lazy: true })
    assert.deepEqual((await cold.postBot('send', { sessionId: d.room.id, requestId: d.rid, text: d.text })).body, { ok: true, value: true })
    await delay(500)
    const writerSid = cold.rt.roomOf(d.room.id).sessions[d.writer.id]
    if (writerSid) {
      const ev = await cold.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(allCopies(roomInputs(ev.events), d.marker), 0, 'stopped async relay must not revive on cold restart or retry')
    }
    assert.equal((await cold.postBot('room-chat', { roomId: d.room.id })).body.value.items.filter(e => e.requestId === d.rid).length, 1)
  }
})

test('PR #3128 R21 P1-1: sibling pending ledger dispatch never suppresses orphaned joinRound recovery and unrelated round [from,to] never marks missed message complete', { timeout: 45000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)
  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  for (const cBeforeB of [true, false]) {
    const { host, room, agent, round, writer } = await setupActiveGroupForR6(t)
    const chief = host.rt.botOf(host.rt.roomOf(room.id).admin)
    const book = `group-${room.id}`
    const ridB = randomUUID()
    const ridC = randomUUID()
    const markerB = `r21b${cBeforeB ? 'afterc' : 'beforec'}${randomUUID().replaceAll('-', '')}`
    const markerC = `r21c${cBeforeB ? 'beforeb' : 'afterb'}${randomUUID().replaceAll('-', '')}`
    const textB = `@${writer.name} ${markerB}`
    const textC = `@${chief.name} ${markerC}`

    const realAppendFile = installLedgerAppendHook()
    const realDeliver = host.rt.deliver
    const atAppendB = Promise.withResolvers()
    const releaseAppendB = Promise.withResolvers()
    const atWriterDeliverB = Promise.withResolvers()
    const releaseWriterDeliverB = Promise.withResolvers()
    let bWritesFailed = 0
    realAppendFile.set(async (path, line, proceed) => {
      if (
        typeof path === 'string'
        && path.startsWith(host.baseDir + sep)
        && typeof line === 'string'
        && line.includes(ridB)
        && line.includes('"dispatch":"pending"')
        && bWritesFailed === 0
      ) {
        atAppendB.resolve()
        await releaseAppendB.promise
        bWritesFailed += 1
        throw Object.assign(new Error('R21 P1-1 one-shot B write-ahead EIO'), { code: 'EIO' })
      }
      return proceed()
    })
    host.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.text.includes(markerB)) {
        atWriterDeliverB.resolve()
        await releaseWriterDeliverB.promise
      }
      return realDeliver.call(this, args)
    }

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    t.after(() => {
      releaseMaint.resolve()
      releaseAppendB.resolve()
      releaseWriterDeliverB.resolve()
      host.holdGate.resolve()
      host.rt.deliver = realDeliver
      realAppendFile.restore()
    })

    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maint not entered'))])

    // If cBeforeB, seed C's durable pending ledger record with a seq LOWER than B's session:true seq.
    const liveRoom = host.rt.roomOf(room.id)
    let seqC
    if (cBeforeB) {
      liveRoom.seq += 1
      seqC = liveRoom.seq
      host.rt.ledger.append(book, {
        seq: seqC,
        who: 'User',
        text: textC,
        rpcId: ridC,
        messageId: randomUUID(),
        dispatch: 'pending',
        time: Date.now(),
      })
      await host.rt.ledger.flush()
    }

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    round.nudge()
    await Promise.race([atAppendB.promise, delay(5000).then(() => assert.fail('B append not reached'))])
    releaseAppendB.resolve()
    await settle(() => bWritesFailed === 1 && !host.rt.ledger.records(book).some(r => r.rpcId === ridB && r.dispatch === 'pending'), 5000)

    // Keep opener round A active (`holdGate` still held) so B's `group_relay` joins A via `joinRound`.
    releaseMaint.resolve()
    await maint
    await Promise.race([atWriterDeliverB.promise, delay(6000).then(() => assert.fail('B joinRound deliver gate not reached'))])
    await agent.whenIdle()

    const bSessionRow = host.rt.ledger.records(book).find(r => r.event === undefined && r.session === true && r.rpcId === ridB)
    assert.ok(bSessionRow, 'B must have a persisted session:true row from joinRound')
    if (!cBeforeB) {
      liveRoom.seq += 1
      seqC = liveRoom.seq
      host.rt.ledger.append(book, {
        seq: seqC,
        who: 'User',
        text: textC,
        rpcId: ridC,
        messageId: randomUUID(),
        dispatch: 'pending',
        time: Date.now(),
      })
    }
    assert.equal(cBeforeB ? seqC < bSessionRow.seq : seqC > bSessionRow.seq, true)

    assert.equal(await host.root.sessions.flush(agent.session), true)
    await host.rt.ledger.flush()
    await host.rt.save()

    // Snapshot 1: C is persisted pending, B has NO non-session ledger row, Writer has 0 inputs for B.
    const diskCut = host.snapshotCrashDisk()
    assert.equal(host.rt.ledger.records(book).filter(r => r.event === undefined && r.session !== true && r.rpcId === ridB).length, 0)

    // Cold boot 1: adoptLiveWork must recover BOTH C (Chief) AND B (Writer) without any manual retry!
    const cold = await createRealDshWebHost(t, { baseDir: diskCut })
    await cold.rt.adoptLiveWork({ lazy: true })
    await settle(() => (
      !cold.rt.roomActive(room.id)
      && cold.rt.roomOf(room.id).sessions[writer.id] !== undefined
      && cold.rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === seqC && r.botId === chief.id && r.proof === 'native')
    ), 7000, `cBeforeB=${cBeforeB}: cold boot did not recover both C and B`)
    for (const bot of [chief, writer]) {
      const mSid = cold.rt.roomOf(room.id).sessions[bot.id]
      const mAgent = cold.root.get('agents')?.get(mSid)
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await cold.root.sessions.flush(mAgent.session), true) }
    }
    await cold.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
    const chiefEv = await witness.rt.readSessionEvidence(cold.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const writerEv = await witness.rt.readSessionEvidence(cold.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(allCopies(roomInputs(chiefEv.events), markerC), 1, `cBeforeB=${cBeforeB}: Chief must receive C once`)
    assert.equal(allCopies(roomInputs(writerEv.events), markerB), 1, `cBeforeB=${cBeforeB}: Writer must receive B once without manual retry`)
    assert.equal((await witness.postBot('group-search', { roomId: room.id, query: markerB })).body.value.results.length, 1)
    assert.equal((await witness.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === ridB).length, 1)

    // For cBeforeB, also verify directly that an already-completed unrelated recovery round for C whose
    // numeric [from, to] spans B's sessionSeq STILL does not suppress B on a subsequent cold restart!
    if (cBeforeB) {
      const spanCut = host.snapshotCrashDisk()
      const ledgerFile = join(spanCut, 'bot-home', 'ledger', `${book}.jsonl`)
      const syntheticCOnlyRound = JSON.stringify({
        event: 'round',
        from: seqC,
        to: bSessionRow.seq + 2,
        userIdentities: [`rpc:${ridC}`],
        passed: [],
        failed: [],
        time: Date.now(),
      })
      const syntheticCDispatched = JSON.stringify({
        event: 'dispatched',
        targetSeq: seqC,
        botId: chief.id,
        proof: 'native',
        time: Date.now(),
      })
      await fsPromises.appendFile(ledgerFile, `${syntheticCOnlyRound}\n${syntheticCDispatched}\n`)
      const cold2 = await createRealDshWebHost(t, { baseDir: spanCut })
      await cold2.rt.adoptLiveWork({ lazy: true })
      await settle(() => !cold2.rt.roomActive(room.id) && cold2.rt.roomOf(room.id).sessions[writer.id] !== undefined, 7000, 'second cold restart did not recover B past unrelated spanning round')
      const wSid2 = cold2.rt.roomOf(room.id).sessions[writer.id]
      const wAgent2 = cold2.root.get('agents')?.get(wSid2)
      if (wAgent2) { await wAgent2.whenIdle(); assert.equal(await cold2.root.sessions.flush(wAgent2.session), true) }
      await cold2.rt.ledger.flush()
      const witness2 = await createRealDshWebHost(t, { baseDir: cold2.snapshotCrashDisk() })
      const wEv2 = await witness2.rt.readSessionEvidence(wSid2, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(allCopies(roomInputs(wEv2.events), markerB), 1, 'unrelated round spanning B seq must never mark B complete')
    }

    // Release warm host opener round A + Writer delivery -> A finishes normally with B in round.anchors/userIdentities;
    // cold restart from THAT completed round must NOT re-deliver B!
    releaseWriterDeliverB.resolve()
    host.holdGate.resolve()
    await settle(() => !host.rt.roomActive(room.id) && host.rt.roomOf(room.id).sessions[writer.id] !== undefined, 6000)
    const warmWriterSid = host.rt.roomOf(room.id).sessions[writer.id]
    const warmWriter = host.root.get('agents')?.get(warmWriterSid)
    if (warmWriter) { await warmWriter.whenIdle(); assert.equal(await host.root.sessions.flush(warmWriter.session), true) }
    await host.rt.ledger.flush()
    await host.rt.save()
    const bCompletedRound = host.rt.ledger.records(book).find(r => r.event === 'round' && r.userIdentities?.includes(`rpc:${ridB}`))
    assert.ok(bCompletedRound, 'completed joinRound must record B identity')
    const afterComplete = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    await afterComplete.rt.adoptLiveWork({ lazy: true })
    await delay(400)
    assert.equal(afterComplete.rt.ledger.records(book).filter(r => r.dispatch === 'pending' && r.rpcId === ridB).length, 0, 'completed joinRound must not reconstruct B')
    const afterEv = await afterComplete.rt.readSessionEvidence(warmWriterSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(allCopies(roomInputs(afterEv.events), markerB), 1, 'completed joinRound must retain strictly 1 Writer input for B')
  }
})

test('PR #3128 R21 P1-2: IM-prefixed room messages preserve cold recovery across before-relay, after-success joinRound, and stop cancellation', { timeout: 45000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)
  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  for (const mode of ['before-relay', 'after-success-join', 'stop']) {
    const { host, room, agent, round, writer } = await setupActiveGroupForR6(t)
    const book = `group-${room.id}`
    const rid = `im:weixin:${randomUUID()}`
    const marker = `r21im${mode.replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`
    const text = `@${writer.name} ${marker}`

    const realAppendFile = installLedgerAppendHook()
    const realLoad = host.rt.load
    const realDeliver = host.rt.deliver
    const atAppend = Promise.withResolvers()
    const releaseAppend = Promise.withResolvers()
    const atToolLoad = Promise.withResolvers()
    const releaseToolLoad = Promise.withResolvers()
    const atWriterDeliver = Promise.withResolvers()
    const releaseWriterDeliver = Promise.withResolvers()
    let writesFailed = 0
    let armedLoad = false
    let caughtLoad = false

    realAppendFile.set(async (path, line, proceed) => {
      if (
        typeof path === 'string'
        && path.startsWith(host.baseDir + sep)
        && typeof line === 'string'
        && line.includes(rid)
        && line.includes('"dispatch":"pending"')
        && writesFailed === 0
      ) {
        atAppend.resolve()
        await releaseAppend.promise
        writesFailed += 1
        throw Object.assign(new Error('R21 P1-2 one-shot IM EIO'), { code: 'EIO' })
      }
      return proceed()
    })
    host.rt.load = async function (...args) {
      if (armedLoad && !caughtLoad) {
        const evs = agent.session.snapshotEvents()
        const idx = evs.findIndex(e => e.type === 'user/message' && e.data?.source?.rpcId === rid)
        if (idx >= 0 && evs.slice(idx).some(e => e.type === 'tool/call' && (e.data?.name === 'group_relay' || e.data?.name === 'run_code'))) {
          caughtLoad = true
          atToolLoad.resolve()
          await releaseToolLoad.promise
        }
      }
      return realLoad.apply(this, args)
    }
    host.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.text.includes(marker)) {
        atWriterDeliver.resolve()
        await releaseWriterDeliver.promise
      }
      return realDeliver.call(this, args)
    }

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    t.after(() => {
      releaseMaint.resolve()
      releaseAppend.resolve()
      releaseToolLoad.resolve()
      releaseWriterDeliver.resolve()
      host.holdGate.resolve()
      host.rt.load = realLoad
      host.rt.deliver = realDeliver
      realAppendFile.restore()
    })

    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maint not entered'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    round.nudge()
    await Promise.race([atAppend.promise, delay(5000).then(() => assert.fail('IM append not reached'))])
    releaseAppend.resolve()
    if (mode === 'before-relay') {
      host.holdGate.resolve()
      await settle(() => writesFailed === 1 && !host.rt.ledger.records(book).some(r => r.rpcId === rid && r.dispatch === 'pending') && !host.rt.roomActive(room.id), 6000)
      armedLoad = true
      releaseMaint.resolve()
      await maint
      await Promise.race([atToolLoad.promise, delay(6000).then(() => assert.fail('IM tool/call load gate not reached'))])
    } else {
      await settle(() => writesFailed === 1 && !host.rt.ledger.records(book).some(r => r.rpcId === rid && r.dispatch === 'pending'), 6000)
      releaseMaint.resolve()
      await maint
      await Promise.race([atWriterDeliver.promise, delay(6000).then(() => assert.fail('IM writer deliver gate not reached'))])
      await agent.whenIdle()
      if (mode === 'stop') {
        const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
        releaseWriterDeliver.resolve()
        host.holdGate.resolve()
        assert.deepEqual((await stopPromise).body, { ok: true, value: true })
        await settle(() => !host.rt.roomActive(room.id), 5000)
      }
    }
    assert.equal(await host.root.sessions.flush(agent.session), true)
    await host.rt.ledger.flush()
    await host.rt.save()

    const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    await cold.rt.adoptLiveWork({ lazy: true })
    if (mode === 'stop') {
      assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
      await delay(500)
      const wSid = cold.rt.roomOf(room.id).sessions[writer.id]
      if (wSid) {
        const ev = await cold.rt.readSessionEvidence(wSid, AbortSignal.timeout(5000), { preferPersisted: true })
        assert.equal(allCopies(roomInputs(ev.events), marker), 0, 'stopped IM message must not revive')
      }
    } else {
      await settle(() => !cold.rt.roomActive(room.id) && cold.rt.roomOf(room.id).sessions[writer.id] !== undefined, 6500, `IM ${mode}: cold adopt did not recover Writer`)
      assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
      await delay(400)
      const wSid = cold.rt.roomOf(room.id).sessions[writer.id]
      const wAgent = cold.root.get('agents')?.get(wSid)
      if (wAgent) { await wAgent.whenIdle(); assert.equal(await cold.root.sessions.flush(wAgent.session), true) }
      await cold.rt.ledger.flush()
      const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
      const wEv = await witness.rt.readSessionEvidence(wSid, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(allCopies(roomInputs(wEv.events), marker), 1, `IM ${mode}: must recover strictly 1 member input`)
      assert.equal((await witness.postBot('group-search', { roomId: room.id, query: marker })).body.value.results.length, 1)
      assert.equal((await witness.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, 1)
    }

    releaseToolLoad.resolve()
    releaseWriterDeliver.resolve()
    host.holdGate.resolve()
    await agent.whenIdle()
    await settle(() => !host.rt.roomActive(room.id), 6000)
  }
})

test('PR #3128 R22/R23 P1: shared group_relay anchor never masks laterPosts message and recovery preserves persisted session-reference content across cold restart, same-host opening EIO, completion, and stop', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)
  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  for (const mode of ['crash-and-complete', 'same-host-opening-eio', 'explicit-stop']) {
    const { host, room, agent, chief, writer } = await setupActiveGroupForR6(t, undefined, { withSessionReferences: true })
    const book = `group-${room.id}`

    // Create a real persisted reference session so SessionReferenceResolver injects a genuine
    // `session-reference` event onto message B, causing `joinRound` to bounce B to `laterPosts`.
    const refMarker = `r22ref${mode.replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`
    assert.deepEqual((await host.postBot('send', { sessionId: chief.sessionId, requestId: randomUUID(), text: refMarker })).body, { ok: true, value: true })
    const { agent: refAgent } = await host.root.sessionController.resolveAgent(chief.sessionId)
    await refAgent.whenIdle()
    assert.equal(await host.root.sessions.flush(refAgent.session), true)

    const ridB = randomUUID()
    const ridA = randomUUID()
    const markerB = `r22b${mode.replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`
    const markerA = `r22a${mode.replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`
    const textB = `@${writer.name} ${markerB} ${formatSessionReferenceMention({ sessionId: chief.sessionId, label: 'RefNotes' })}`
    const textA = `@${chief.name} ${markerA}`

    const realDeliver = host.rt.deliver
    const realWriteFile = fsPromises.writeFile
    const atWriterDeliverB = Promise.withResolvers()
    const releaseWriterDeliverB = Promise.withResolvers()
    let armOpeningSaveEio = false
    let openingSaveEioCount = 0
    if (mode === 'same-host-opening-eio') {
      fsPromises.writeFile = async function (path, data, ...rest) {
        if (
          armOpeningSaveEio
          && openingSaveEioCount === 0
          && typeof path === 'string'
          && path.startsWith(join(host.baseDir, 'bot-home') + sep)
          && path.includes('state.json')
        ) {
          openingSaveEioCount += 1
          throw Object.assign(new Error('R23 same-host Round 2 opening save EIO'), { code: 'EIO' })
        }
        return realWriteFile.call(this, path, data, ...rest)
      }
      syncBuiltinESMExports()
    } else {
      host.rt.deliver = async function (args) {
        if (args.roomId === room.id && args.toId === writer.id && args.text.includes(markerB)) {
          atWriterDeliverB.resolve()
          await releaseWriterDeliverB.promise
        }
        return realDeliver.call(this, args)
      }
    }

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    t.after(() => {
      releaseMaint.resolve()
      releaseWriterDeliverB.resolve()
      host.holdGate.resolve()
      host.rt.deliver = realDeliver
      fsPromises.writeFile = realWriteFile
      syncBuiltinESMExports()
    })

    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maint not entered'))])
    const relayResultsBefore = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length

    // Enqueue both B (with real session-reference) and A while the room agent is paused in maintenance,
    // then place B in DSH's `next-step` lane while A remains in `next-turn` so DSH's real `claim()`
    // genuinely claims BOTH B and A in one native step under one shared `group_relay` `{ from, anchor }`.
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, text: textA })).body, { ok: true, value: true })
    const bInboxEntry = agent.inbox.nextTurn.find(m => m?.source?.rpcId === ridB)
    assert.ok(bInboxEntry, 'B must be queued in room agent next-turn inbox')
    assert.equal(agent.inbox.remove(bInboxEntry.id), true)
    agent.inbox.append('next-step', bInboxEntry)
    releaseMaint.resolve()
    await maint
    await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length >= relayResultsBefore + 1, 6000, 'shared group_relay result')
    await agent.whenIdle()

    // Verify BOTH B and A (plus B's real session-reference containing refMarker) were claimed in the
    // exact same native step BEFORE the single `group_relay` tool call, with 0 ledger-drained rows.
    const roomEvents = agent.session.snapshotEvents()
    const relayResults = roomEvents.filter(ev => ev.type === 'tool/result')
    assert.equal(relayResults.length, relayResultsBefore + 1, 'B and A must share one group_relay result')
    const sharedResultIdx = roomEvents.indexOf(relayResults.at(-1))
    const idxB = roomEvents.findIndex(ev => ev.type === 'user/message' && ev.data?.source?.kind === 'user' && ev.data?.source?.rpcId === ridB)
    const idxRef = roomEvents.findIndex(ev => ev.type === 'user/message' && ev.data?.source?.kind === 'session-reference' && textOf(ev.data).includes(refMarker))
    const idxA = roomEvents.findIndex(ev => ev.type === 'user/message' && ev.data?.source?.kind === 'user' && ev.data?.source?.rpcId === ridA)
    assert.ok(idxB >= 0 && idxRef > idxB && idxA > idxRef && sharedResultIdx > idxA, 'B, its session-reference, and A must all land before the single shared group_relay result')
    assert.equal(host.rt.ledger.records(book).filter(r => r.event === undefined && r.session !== true && (r.rpcId === ridA || r.rpcId === ridB)).length, 0, 'neither A nor B may be ledger-drained')

    if (mode === 'same-host-opening-eio') {
      // Wait for Round 1 to finish its own `rt.save()` or arm EIO right as Round 2 starts (`starting: true` for B).
      const realSave = host.rt.save
      host.rt.save = async function (...args) {
        const active = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
        if (active?.starting === true && active?.userIdentities?.has(`rpc:${ridB}`)) {
          armOpeningSaveEio = true
        }
        return realSave.apply(this, args)
      }
      t.after(() => { host.rt.save = realSave })

      host.holdGate.resolve()
      await settle(() => openingSaveEioCount === 1, 6000, 'Round 2 opening state.json writeFile EIO did not fire')
      // Without any manual retry or new message, the live host must auto-recover B to Writer strictly once WITH refMarker!
      await settle(() => !host.rt.roomActive(room.id) && host.rt.roomOf(room.id).sessions[writer.id] !== undefined, 7000, 'same-host opening EIO did not auto-recover B')
      const wSid = host.rt.roomOf(room.id).sessions[writer.id]
      const wAgent = host.root.get('agents')?.get(wSid)
      if (wAgent) { await wAgent.whenIdle(); assert.equal(await host.root.sessions.flush(wAgent.session), true) }
      const cSid = host.rt.roomOf(room.id).sessions[chief.id]
      const cAgent = host.root.get('agents')?.get(cSid)
      if (cAgent) { await cAgent.whenIdle(); assert.equal(await host.root.sessions.flush(cAgent.session), true) }
      await host.rt.ledger.flush()

      // Same-ID retry must stay idempotent at 1 input with both markerB and refMarker.
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
      await delay(300)
      const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      const wEv = await witness.rt.readSessionEvidence(wSid, AbortSignal.timeout(5000), { preferPersisted: true })
      const wInputsForB = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridB}`) || textOf(ev.data).includes(markerB))
      assert.equal(wInputsForB.length, 1, 'same-host opening EIO must deliver B to Writer strictly once')
      assert.equal(copiesOf(textOf(wInputsForB[0].data), markerB), 1, 'Writer input must carry B text')
      assert.equal(copiesOf(textOf(wInputsForB[0].data), refMarker), 1, 'same-host opening EIO recovery must preserve persisted session-reference content')
      const cEv = await witness.rt.readSessionEvidence(cSid, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(allCopies(roomInputs(cEv.events), markerA), 1, 'Chief must receive A')
      assert.equal(allCopies(roomInputs(cEv.events), refMarker), 0, 'Round 1 A must NEVER receive B exclusive reference')
      continue
    }

    // Let Round 1 finish normally: it admits A (writing `userIdentities` containing A, NOT B), then
    // starts Round 2 from `laterPosts` for B, which writes B's `session:true` row and pauses at Writer deliver.
    host.holdGate.resolve()
    await Promise.race([atWriterDeliverB.promise, delay(6000).then(() => assert.fail('Round 2 Writer deliver gate not reached'))])
    assert.equal(await host.root.sessions.flush(agent.session), true)
    const cSidWarm = host.rt.roomOf(room.id).sessions[chief.id]
    const cAgentWarm = host.root.get('agents')?.get(cSidWarm)
    if (cAgentWarm) { await cAgentWarm.whenIdle(); assert.equal(await host.root.sessions.flush(cAgentWarm.session), true) }
    await host.rt.ledger.flush()
    await host.rt.save()

    const round1Rec = host.rt.ledger.records(book).find(r => r.event === 'round')
    assert.ok(round1Rec, 'Round 1 must have persisted event:round')
    assert.ok(round1Rec.userIdentities.includes(`rpc:${ridA}`), 'Round 1 must own A')
    assert.ok(!round1Rec.userIdentities.includes(`rpc:${ridB}`), 'Round 1 must NOT own bounced B')
    assert.ok(host.rt.ledger.records(book).some(r => r.event === undefined && r.session === true && r.rpcId === ridB), 'Round 2 must have persisted B session:true row')
    assert.equal(host.rt.ledger.records(book).filter(r => r.event === undefined && r.session !== true && r.rpcId === ridB).length, 0)

    if (mode === 'crash-and-complete') {
      // Cold boot 1: without any manual retry, B must recover and deliver to Writer strictly once WITH refMarker!
      const diskCut = host.snapshotCrashDisk()
      const cold1 = await createRealDshWebHost(t, { baseDir: diskCut, withSessionReferences: true })
      await cold1.rt.adoptLiveWork({ lazy: true })
      await settle(() => !cold1.rt.roomActive(room.id) && cold1.rt.roomOf(room.id).sessions[writer.id] !== undefined, 7000, 'cold1 did not recover B')
      const wSid1 = cold1.rt.roomOf(room.id).sessions[writer.id]
      const wAgent1 = cold1.root.get('agents')?.get(wSid1)
      if (wAgent1) { await wAgent1.whenIdle(); assert.equal(await cold1.root.sessions.flush(wAgent1.session), true) }
      await cold1.rt.ledger.flush()

      const witness1 = await createRealDshWebHost(t, { baseDir: cold1.snapshotCrashDisk(), withSessionReferences: true })
      const wEv1 = await witness1.rt.readSessionEvidence(wSid1, AbortSignal.timeout(5000), { preferPersisted: true })
      const wInputs1 = roomInputs(wEv1.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridB}`) || textOf(ev.data).includes(markerB))
      assert.equal(wInputs1.length, 1, 'cold1 must deliver bounced B to Writer once')
      assert.equal(copiesOf(textOf(wInputs1[0].data), markerB), 1, 'cold1 Writer input must carry B text')
      assert.equal(copiesOf(textOf(wInputs1[0].data), refMarker), 1, 'cold1 recovery must preserve persisted session-reference content')
      const cEv1 = await witness1.rt.readSessionEvidence(cSidWarm, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(allCopies(roomInputs(cEv1.events), markerA), 1, 'Chief must receive A')
      assert.equal(allCopies(roomInputs(cEv1.events), refMarker), 0, 'Round 1 A must NEVER receive B exclusive reference')
      assert.equal((await witness1.postBot('group-search', { roomId: room.id, query: markerB })).body.value.results.length, 1)
      assert.equal((await witness1.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === ridB).length, 1)

      // Same-ID retry + second cold boot must stay idempotent (still 1 copy with refMarker).
      assert.deepEqual((await cold1.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
      await delay(300)
      const cold2 = await createRealDshWebHost(t, { baseDir: cold1.snapshotCrashDisk(), withSessionReferences: true })
      await cold2.rt.adoptLiveWork({ lazy: true })
      await delay(400)
      const wEv2 = await cold2.rt.readSessionEvidence(wSid1, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(allCopies(roomInputs(wEv2.events), markerB), 1, 'same-ID retry + cold2 must keep strictly 1 copy of B')
      assert.equal(allCopies(roomInputs(wEv2.events), refMarker), 1, 'same-ID retry + cold2 must keep strictly 1 copy of refMarker')

      // Completed-both-rounds control: release warm Round 2 so both rounds finish cleanly; cold restart must NOT re-deliver B.
      releaseWriterDeliverB.resolve()
      await settle(() => !host.rt.roomActive(room.id) && host.rt.roomOf(room.id).sessions[writer.id] !== undefined, 6000)
      const warmWSid = host.rt.roomOf(room.id).sessions[writer.id]
      const warmWAgent = host.root.get('agents')?.get(warmWSid)
      if (warmWAgent) { await warmWAgent.whenIdle(); assert.equal(await host.root.sessions.flush(warmWAgent.session), true) }
      await host.rt.ledger.flush()
      await host.rt.save()
      const round2Rec = host.rt.ledger.records(book).findLast(r => r.event === 'round')
      assert.ok(round2Rec?.userIdentities?.includes(`rpc:${ridB}`), 'completed Round 2 must own B')
      const afterComplete = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      await afterComplete.rt.adoptLiveWork({ lazy: true })
      await delay(400)
      assert.equal(afterComplete.rt.ledger.records(book).filter(r => r.dispatch === 'pending' && r.rpcId === ridB).length, 0)
      const afterEv = await afterComplete.rt.readSessionEvidence(warmWSid, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(allCopies(roomInputs(afterEv.events), markerB), 1, 'completed Round 2 must not re-deliver B on cold boot')
      assert.equal(allCopies(roomInputs(afterEv.events), refMarker), 1, 'completed Round 2 must retain refMarker once')
    } else {
      // Explicit stop while Round 2 is paused before Writer receives B: must persist independent cancellation for B and never revive.
      const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
      releaseWriterDeliverB.resolve()
      assert.deepEqual((await stopPromise).body, { ok: true, value: true })
      await settle(() => !host.rt.roomActive(room.id), 6000)
      await host.rt.ledger.flush()
      await host.rt.save()
      assert.ok(
        host.rt.ledger.records(book).some(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridB),
        'explicit stop must persist independent cancellation for B despite Round 1 sharing its anchor',
      )
      const coldStopped = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      await coldStopped.rt.adoptLiveWork({ lazy: true })
      assert.deepEqual((await coldStopped.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
      await delay(400)
      const wSidStopped = coldStopped.rt.roomOf(room.id).sessions[writer.id]
      if (wSidStopped) {
        const wEvStopped = await coldStopped.rt.readSessionEvidence(wSidStopped, AbortSignal.timeout(5000), { preferPersisted: true })
        assert.equal(allCopies(roomInputs(wEvStopped.events), markerB), 0, 'stopped B must not revive on cold boot or same-ID retry')
      }
    }
  }
})

test('PR #3128 R24 P1: reference-bearing recovery round never admits plain C during retry, and segment switch recovers immutable snapshot from eventSession', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  // Helper: produce a crash snapshot where B (with real session-reference `refMarker`, addressed to Writer)
  // was bounced to Round 2 via a real shared-anchor `group_relay` and paused BEFORE Writer receives B.
  const prepareBouncedRefBCut = async (tag) => {
    const { host, room, agent, chief, writer } = await setupActiveGroupForR6(t, undefined, { withSessionReferences: true })
    const book = `group-${room.id}`
    const oldRoomSid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const refMarker = `r24ref${tag}${randomUUID().replaceAll('-', '')}`
    assert.deepEqual((await host.postBot('send', { sessionId: chief.sessionId, requestId: randomUUID(), text: refMarker })).body, { ok: true, value: true })
    const { agent: refAgent } = await host.root.sessionController.resolveAgent(chief.sessionId)
    await refAgent.whenIdle()
    assert.equal(await host.root.sessions.flush(refAgent.session), true)

    const ridB = randomUUID()
    const ridA = randomUUID()
    const markerB = `r24b${tag}${randomUUID().replaceAll('-', '')}`
    const markerA = `r24a${tag}${randomUUID().replaceAll('-', '')}`
    const textB = `@${writer.name} ${markerB} ${formatSessionReferenceMention({ sessionId: chief.sessionId, label: 'RefNotes' })}`
    const textA = `@${chief.name} ${markerA}`

    const realDeliver = host.rt.deliver
    const atWriterDeliverB = Promise.withResolvers()
    const releaseWriterDeliverB = Promise.withResolvers()
    host.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.text.includes(markerB)) {
        atWriterDeliverB.resolve()
        await releaseWriterDeliverB.promise
      }
      return realDeliver.call(this, args)
    }

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    t.after(() => {
      releaseMaint.resolve()
      releaseWriterDeliverB.resolve()
      host.holdGate.resolve()
      host.rt.deliver = realDeliver
    })

    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maint not entered'))])
    const relayResultsBefore = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, text: textA })).body, { ok: true, value: true })
    const bInboxEntry = agent.inbox.nextTurn.find(m => m?.source?.rpcId === ridB)
    assert.ok(bInboxEntry)
    assert.equal(agent.inbox.remove(bInboxEntry.id), true)
    agent.inbox.append('next-step', bInboxEntry)
    releaseMaint.resolve()
    await maint
    await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length >= relayResultsBefore + 1, 6000)
    await agent.whenIdle()

    host.holdGate.resolve()
    await Promise.race([atWriterDeliverB.promise, delay(6000).then(() => assert.fail('Round 2 Writer deliver gate not reached'))])
    assert.equal(await host.root.sessions.flush(agent.session), true)
    await host.rt.ledger.flush()
    await host.rt.save()
    return { host, room, book, oldRoomSid, chief, writer, ridB, markerB, textB, refMarker, releaseWriterDeliverB }
  }

  // Case 1 (R23 P1-1): B (with references) starts recovery round FIRST and pauses while plain C stays pending;
  // automatic recovery retry MUST NOT merge C into B's active reference round (Chief must NEVER see B's refMarker).
  {
    const { host, room, book, chief, writer, ridB, markerB, refMarker, releaseWriterDeliverB } = await prepareBouncedRefBCut('iso')
    const diskCut = host.snapshotCrashDisk()
    releaseWriterDeliverB.resolve()

    const cold = await createRealDshWebHost(t, { baseDir: diskCut, withSessionReferences: true })
    const realColdDeliver = cold.rt.deliver
    const atColdWriterB = Promise.withResolvers()
    const releaseColdWriterB = Promise.withResolvers()
    cold.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.text.includes(markerB)) {
        atColdWriterB.resolve()
        await releaseColdWriterB.promise
      }
      return realColdDeliver.call(this, args)
    }
    t.after(() => {
      releaseColdWriterB.resolve()
      cold.rt.deliver = realColdDeliver
    })

    // Boot cold host: B reconstructs and opens its isolated reference round, pausing before Writer delivers.
    await cold.rt.adoptLiveWork({ lazy: true })
    await Promise.race([atColdWriterB.promise, delay(6000).then(() => assert.fail('cold B recovery deliver gate not reached'))])

    // Seed plain C (`@Chief`) into ledger as `dispatch: 'pending'` with a higher seq than B, then wait past
    // the automatic retry window (or re-trigger adoptLiveWork) while B's reference round is STILL active!
    const ridC = randomUUID()
    const markerC = `r24ciso${randomUUID().replaceAll('-', '')}`
    const liveRoom = cold.rt.roomOf(room.id)
    liveRoom.seq += 1
    const seqC = liveRoom.seq
    cold.rt.ledger.append(book, {
      seq: seqC,
      who: 'User',
      text: `@${chief.name} ${markerC}`,
      rpcId: ridC,
      messageId: randomUUID(),
      dispatch: 'pending',
      time: Date.now(),
    })
    await cold.rt.ledger.flush()
    // Explicitly invoke public recovery path + allow automatic timer tick while B's round is open.
    await cold.rt.adoptLiveWork({ lazy: true })
    await delay(350)

    // Verify B's active round did NOT absorb C while B was open.
    const activeB = [...cold.rt.roomProgress.values()].find(r => r.roomId === room.id)
    assert.ok(activeB?.userIdentities?.has(`rpc:${ridB}`), 'active recovery round must own B')
    assert.ok(!activeB?.userIdentities?.has(`rpc:${ridC}`), 'active reference round for B must NEVER admit plain C')

    // Release B -> B finishes its round, then C runs in its OWN subsequent round.
    releaseColdWriterB.resolve()
    await settle(() => (
      !cold.rt.roomActive(room.id)
      && cold.rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === seqC && r.botId === chief.id && r.proof === 'native')
    ), 7000, 'C did not complete in its own round after B')

    for (const bot of [chief, writer]) {
      const mSid = cold.rt.roomOf(room.id).sessions[bot.id]
      const mAgent = cold.root.get('agents')?.get(mSid)
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await cold.root.sessions.flush(mAgent.session), true) }
    }
    await cold.rt.ledger.flush()

    const rounds = cold.rt.ledger.records(book).filter(r => r.event === 'round')
    const bRound = rounds.find(r => r.userIdentities?.includes(`rpc:${ridB}`))
    const cRound = rounds.find(r => r.userIdentities?.includes(`rpc:${ridC}`))
    assert.ok(bRound && cRound && bRound !== cRound, 'B and C must settle in strictly separate rounds')
    assert.ok(!bRound.userIdentities.includes(`rpc:${ridC}`), 'B round must not include C')
    assert.ok(!cRound.userIdentities.includes(`rpc:${ridB}`), 'C round must not include B')

    const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk(), withSessionReferences: true })
    const wEv = await witness.rt.readSessionEvidence(cold.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const cEv = await witness.rt.readSessionEvidence(cold.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const wInputsB = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridB}`) || textOf(ev.data).includes(markerB))
    const cInputsC = roomInputs(cEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridC}`) || textOf(ev.data).includes(markerC))
    assert.equal(wInputsB.length, 1, 'Writer must receive B once')
    assert.equal(copiesOf(textOf(wInputsB[0].data), refMarker), 1, 'Writer B input must include full refMarker')
    assert.equal(cInputsC.length, 1, 'Chief must receive C once')
    assert.equal(copiesOf(textOf(cInputsC[0].data), refMarker), 0, 'Chief C input must NEVER receive B reference snapshot')
  }

  // Case 2 (R23 P1-2): Pending B (`hasReferences: true`, `eventSession: oldRoomSid`) survives real `update-room`
  // folder rotation onto a new segment, defers fail-closed while oldRoomSid is unreadable (even though newRoomSid
  // is readable), and once oldRoomSid heals delivers B once with the IMMUTABLE original snapshot (not mutated ref).
  {
    const { host, room, book, oldRoomSid, chief, writer, ridB, markerB, textB, refMarker, releaseWriterDeliverB } = await prepareBouncedRefBCut('seg')
    const cutBeforeReconstruct = host.snapshotCrashDisk()
    releaseWriterDeliverB.resolve()

    // Cold boot 1: reconstruct B's durable `dispatch: 'pending'` row (`hasReferences: true`, `eventSession: oldRoomSid`),
    // pause before Writer receives B, then rotate the room to a new workDir/segment via real `update-room` RPC.
    const cold1 = await createRealDshWebHost(t, { baseDir: cutBeforeReconstruct, withSessionReferences: true })
    const realCold1Deliver = cold1.rt.deliver
    const atCold1WriterB = Promise.withResolvers()
    const releaseCold1WriterB = Promise.withResolvers()
    cold1.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.text.includes(markerB)) {
        atCold1WriterB.resolve()
        await releaseCold1WriterB.promise
      }
      return realCold1Deliver.call(this, args)
    }
    t.after(() => {
      releaseCold1WriterB.resolve()
      cold1.rt.deliver = realCold1Deliver
    })

    await cold1.rt.adoptLiveWork({ lazy: true })
    await Promise.race([atCold1WriterB.promise, delay(6000).then(() => assert.fail('cold1 B deliver gate not reached'))])
    const pendingB = cold1.rt.ledger.records(book).find(r => r.dispatch === 'pending' && r.rpcId === ridB)
    assert.ok(pendingB?.hasReferences === true && pendingB?.eventSession === oldRoomSid, 'reconstructed B must record hasReferences and old eventSession')

    // Mutate the original referenced session (Chief DM) after snapshot time so we prove recovery does NOT re-read it.
    const mutatedMarker = `r24mutated${randomUUID().replaceAll('-', '')}`
    assert.deepEqual((await cold1.postBot('send', { sessionId: chief.sessionId, requestId: randomUUID(), text: mutatedMarker })).body, { ok: true, value: true })
    const { agent: refAgent2 } = await cold1.root.sessionController.resolveAgent(chief.sessionId)
    await refAgent2.whenIdle()
    assert.equal(await cold1.root.sessions.flush(refAgent2.session), true)

    // Rotate the group folder via real `update-room` RPC while B is still undelivered.
    const newWorkDir = mkdtempSync(join(tmpdir(), 'ds-bot-r24-workdir-'))
    tempDirs.push(newWorkDir)
    const updated = await cold1.postBot('update-room', { id: room.id, workDir: newWorkDir })
    assert.equal(updated.body.ok, true, 'update-room must succeed')
    await settle(() => cold1.rt.sessionOfRoom(cold1.rt.roomOf(room.id)) !== oldRoomSid, 5000, 'update-room folder change did not rotate the room to a new segment')
    const newRoomSid = cold1.rt.sessionOfRoom(cold1.rt.roomOf(room.id))
    assert.notEqual(newRoomSid, oldRoomSid, 'update-room folder change must rotate the room to a new segment')
    await cold1.rt.ledger.flush()
    await cold1.rt.save()

    // Snapshot while B is pending in ledger (pointing to oldRoomSid), current room segment is newRoomSid,
    // and Writer has 0 inputs for B.
    const rotatedCut = cold1.snapshotCrashDisk()
    releaseCold1WriterB.resolve()

    // Cold boot 2: fail reads of oldRoomSid transiently (2 attempts) while newRoomSid is readable;
    // verify fail-closed deferral (0 dispatches, 0 Writer inputs), then heal and verify automatic recovery
    // delivers B once with original `refMarker` and 0 `mutatedMarker`.
    const cold2 = await createRealDshWebHost(t, { baseDir: rotatedCut, withSessionReferences: true })
    const realReadEvidence = cold2.rt.readSessionEvidence
    let oldSidFailCount = 0
    cold2.rt.readSessionEvidence = async function (targetSid, signal, opts) {
      if (targetSid === oldRoomSid && oldSidFailCount < 2) {
        oldSidFailCount += 1
        return { status: 'error', error: new Error('R24 transient old segment EIO') }
      }
      return realReadEvidence.call(this, targetSid, signal, opts)
    }
    t.after(() => { cold2.rt.readSessionEvidence = realReadEvidence })

    await cold2.rt.adoptLiveWork({ lazy: true })
    assert.equal(oldSidFailCount >= 1, true, 'cold2 must attempt to read oldRoomSid for B references')
    // While oldRoomSid failed, B must NOT have been dispatched or settled without its reference snapshot.
    assert.equal(
      cold2.rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === pendingB.seq && r.botId === writer.id),
      false,
      'unreadable old segment must fail closed without settling B',
    )

    // Wait for automatic retry to heal after 2 transient errors and complete delivery to Writer.
    await settle(() => (
      oldSidFailCount === 2
      && !cold2.rt.roomActive(room.id)
      && cold2.rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === pendingB.seq && r.botId === writer.id && r.proof === 'native')
    ), 7000, 'cold2 did not recover B after oldRoomSid healed')

    const wSid2 = cold2.rt.roomOf(room.id).sessions[writer.id]
    const wAgent2 = cold2.root.get('agents')?.get(wSid2)
    if (wAgent2) { await wAgent2.whenIdle(); assert.equal(await cold2.root.sessions.flush(wAgent2.session), true) }
    await cold2.rt.ledger.flush()

    // Same-ID retry must stay idempotent at 1 input with original immutable snapshot.
    assert.deepEqual((await cold2.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    await delay(300)

    const witness2 = await createRealDshWebHost(t, { baseDir: cold2.snapshotCrashDisk(), withSessionReferences: true })
    const wEv2 = await witness2.rt.readSessionEvidence(wSid2, AbortSignal.timeout(5000), { preferPersisted: true })
    const wInputs2 = roomInputs(wEv2.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridB}`) || textOf(ev.data).includes(markerB))
    assert.equal(wInputs2.length, 1, 'segment-switched cold recovery + same-ID retry must deliver B strictly once')
    assert.equal(copiesOf(textOf(wInputs2[0].data), markerB), 1, 'Writer input must carry B text')
    assert.equal(copiesOf(textOf(wInputs2[0].data), refMarker), 1, 'Writer input must carry immutable original refMarker from oldRoomSid')
    assert.equal(copiesOf(textOf(wInputs2[0].data), mutatedMarker), 0, 'Writer input must NOT re-read mutated reference session')
  }
})

test('PR #3128 R25 P1: inbox drain never pulls plain C into an open reference round, and startRound splits laterPosts at every reference-bearing post during finalizing', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  // Case 1 (R24 P1-1): plain C sent while room agent is in maintenance and reference round B is open
  // must NOT be drained into B's round; Chief must never receive B's reference snapshot.
  {
    const host = await createRealDshWebHost(t, { withSessionReferences: true })
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(bot => bot.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR25A', role: 'Writer' })).body.value
    const refSource = (await host.postBot('create-bot', { name: 'RefSourceR25A', role: 'Source' })).body.value
    const refSid = (await host.postBot('state', {})).body.value.bots.find(b => b.id === refSource.id).sessionId
    const room = (await host.postBot('create-room', { name: 'R25DrainIso', members: [chief.id, writer.id] })).body.value
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const book = `group-${room.id}`

    const refB = `r25refb${randomUUID().replaceAll('-', '')}`
    assert.deepEqual((await host.postBot('send', { sessionId: refSid, requestId: randomUUID(), text: refB })).body, { ok: true, value: true })
    const { agent: refAgent } = await host.root.sessionController.resolveAgent(refSid)
    await refAgent.whenIdle()
    assert.equal(await host.root.sessions.flush(refAgent.session), true)

    const ridB = randomUUID()
    const ridC = randomUUID()
    const markerB = `r25b${randomUUID().replaceAll('-', '')}`
    const markerC = `r25c${randomUUID().replaceAll('-', '')}`
    const textB = `@${writer.name} ${markerB} ${formatSessionReferenceMention({ sessionId: refSid, label: 'RefB' })}`
    const textC = `@${chief.name} ${markerC}`

    const realDeliver = host.rt.deliver
    const atWriterB = Promise.withResolvers()
    const releaseWriterB = Promise.withResolvers()
    host.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.text.includes(markerB)) {
        atWriterB.resolve()
        await releaseWriterB.promise
      }
      return realDeliver.call(this, args)
    }

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    t.after(() => {
      releaseMaint.resolve()
      releaseWriterB.resolve()
      host.rt.deliver = realDeliver
    })

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    await Promise.race([atWriterB.promise, delay(6000).then(() => assert.fail('B round deliver gate not reached'))])
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()

    const activeB = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
    assert.ok(activeB?.references?.length > 0 && activeB?.userIdentities?.has(`rpc:${ridB}`), 'B reference round must be active')

    // Hold room agent in maintenance, send plain C, and nudge B's active round to exercise `drainRoomInbox`.
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maint not entered'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridC, text: textC })).body, { ok: true, value: true })
    activeB.nudge?.()
    await delay(250)

    assert.ok(!activeB.userIdentities.has(`rpc:${ridC}`), 'inbox drain must NEVER merge plain C into open reference round B')
    assert.equal(host.rt.ledger.records(book).filter(r => r.dispatch === 'pending' && r.rpcId === ridC).length, 0, 'C must stay out of B round drain')

    releaseMaint.resolve()
    await maint
    await agent.whenIdle()
    releaseWriterB.resolve()
    await settle(() => !host.rt.roomActive(room.id) && host.rt.roomOf(room.id).sessions[chief.id] !== undefined && host.rt.roomOf(room.id).sessions[writer.id] !== undefined, process.platform === 'win32' ? 15000 : 7000, 'B and C rounds did not finish')

    for (const bot of [chief, writer]) {
      const mSid = host.rt.roomOf(room.id).sessions[bot.id]
      const mAgent = host.root.get('agents')?.get(mSid)
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await host.root.sessions.flush(mAgent.session), true) }
    }
    await host.rt.ledger.flush()

    const rounds = host.rt.ledger.records(book).filter(r => r.event === 'round')
    const bRound = rounds.find(r => r.userIdentities?.includes(`rpc:${ridB}`))
    const cRound = rounds.find(r => r.userIdentities?.includes(`rpc:${ridC}`))
    assert.ok(bRound && cRound && bRound !== cRound, 'B and C must settle in strictly separate rounds')

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
    const wEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const cEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const wInputsB = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridB}`) || textOf(ev.data).includes(markerB))
    const cInputsC = roomInputs(cEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridC}`) || textOf(ev.data).includes(markerC))
    assert.equal(wInputsB.length, 1, 'Writer must receive B once')
    assert.equal(textOf(wInputsB[0].data).includes(refB), true, 'Writer B input must include refB')
    assert.equal(cInputsC.length, 1, 'Chief must receive C once')
    assert.equal(copiesOf(textOf(cInputsC[0].data), refB), 0, 'Chief C input must NEVER contain B reference snapshot')
    assert.equal(textOf(cInputsC[0].data).includes('Conversations the user referenced in this round:'), false, 'Chief C input must have no reference block')
  }

  // Case 2 (R24 P1-2): during `finalizing` of round B, `laterPosts` already holds reference-bearing D;
  // native `group_relay` for plain C arrives during `finalizing`. `startRound` must split `[D, C]` so
  // D and C settle in separate rounds and Chief never sees D's reference snapshot.
  {
    const host = await createRealDshWebHost(t, { withSessionReferences: true })
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(bot => bot.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR25B', role: 'Writer' })).body.value
    const refSource = (await host.postBot('create-bot', { name: 'RefSourceR25B', role: 'Source' })).body.value
    const refSid = (await host.postBot('state', {})).body.value.bots.find(b => b.id === refSource.id).sessionId
    const room = (await host.postBot('create-room', { name: 'R25FinalizingIso', members: [chief.id, writer.id] })).body.value
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const book = `group-${room.id}`

    const refD = `r25refd${randomUUID().replaceAll('-', '')}`
    assert.deepEqual((await host.postBot('send', { sessionId: refSid, requestId: randomUUID(), text: refD })).body, { ok: true, value: true })
    const { agent: refAgent } = await host.root.sessionController.resolveAgent(refSid)
    await refAgent.whenIdle()
    assert.equal(await host.root.sessions.flush(refAgent.session), true)

    const ridB = randomUUID()
    const ridD = randomUUID()
    const ridC = randomUUID()
    const markerB = `r25fb${randomUUID().replaceAll('-', '')}`
    const markerD = `r25fd${randomUUID().replaceAll('-', '')}`
    const markerC = `r25fc${randomUUID().replaceAll('-', '')}`
    const textB = `@${writer.name} ${markerB}`
    const textD = `@${writer.name} ${markerD} ${formatSessionReferenceMention({ sessionId: refSid, label: 'RefD' })}`
    const textC = `@${chief.name} ${markerC}`

    const realDeliver = host.rt.deliver
    const realGoalDrive = host.rt.goalDrive
    const atWriterB = Promise.withResolvers()
    const releaseWriterB = Promise.withResolvers()
    const atFinalizingB = Promise.withResolvers()
    const releaseFinalizingB = Promise.withResolvers()
    let pausedFinalizing = false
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
    t.after(() => {
      releaseWriterB.resolve()
      releaseFinalizingB.resolve()
      host.rt.deliver = realDeliver
      host.rt.goalDrive = realGoalDrive
    })

    // Start plain round B and pause at Writer deliver.
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    await Promise.race([atWriterB.promise, delay(6000).then(() => assert.fail('B deliver gate not reached'))])
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()

    // While B is open, send reference-bearing D via native `group_relay` -> `joinRound` bounces D to `laterPosts`.
    const resultsBeforeD = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true })
    await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length >= resultsBeforeD + 1, 6000, 'D relay result')
    await agent.whenIdle()

    // Release B so it enters `finalizing` (paused inside `goalDrive`: `roomActive` true, no active `roomProgress`).
    releaseWriterB.resolve()
    await Promise.race([atFinalizingB.promise, delay(6000).then(() => assert.fail('B finalizing gate not reached'))])
    assert.equal(host.rt.roomActive(room.id), true, 'room must be active in finalizing')
    assert.equal([...host.rt.roomProgress.values()].some(r => r.roomId === room.id), false, 'roomProgress must be empty during finalizing')

    // Send plain C via native `group_relay` during `finalizing` -> queued after D in `laterPosts`.
    const resultsBeforeC = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridC, text: textC })).body, { ok: true, value: true })
    await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length >= resultsBeforeC + 1, 6000, 'C relay result during finalizing')
    await agent.whenIdle()

    // Release `finalizing` -> `startRound` must split `[D, C]` into two strictly separate rounds!
    releaseFinalizingB.resolve()
    await settle(() => !host.rt.roomActive(room.id) && host.rt.roomOf(room.id).sessions[chief.id] !== undefined, process.platform === 'win32' ? 15000 : 7000, 'D and C rounds did not finish')

    for (const bot of [chief, writer]) {
      const mSid = host.rt.roomOf(room.id).sessions[bot.id]
      const mAgent = host.root.get('agents')?.get(mSid)
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await host.root.sessions.flush(mAgent.session), true) }
    }
    await host.rt.ledger.flush()

    const rounds = host.rt.ledger.records(book).filter(r => r.event === 'round')
    const dRound = rounds.find(r => r.userIdentities?.includes(`rpc:${ridD}`))
    const cRound = rounds.find(r => r.userIdentities?.includes(`rpc:${ridC}`))
    assert.ok(dRound && cRound && dRound !== cRound, 'D and C must settle in strictly separate rounds after finalizing')
    assert.ok(!dRound.userIdentities.includes(`rpc:${ridC}`), 'D round must not include C')
    assert.ok(!cRound.userIdentities.includes(`rpc:${ridD}`), 'C round must not include D')

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
    const wEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const cEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const wInputsD = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`) || textOf(ev.data).includes(markerD))
    const cInputsC = roomInputs(cEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridC}`) || textOf(ev.data).includes(markerC))
    assert.equal(wInputsD.length, 1, 'Writer must receive D once')
    assert.equal(textOf(wInputsD[0].data).includes(refD), true, 'Writer D input must include refD')
    assert.equal(cInputsC.length, 1, 'Chief must receive C once')
    assert.equal(copiesOf(textOf(cInputsC[0].data), refD), 0, 'Chief C input must NEVER contain D reference snapshot')
    assert.equal(textOf(cInputsC[0].data).includes('Conversations the user referenced in this round:'), false, 'Chief C input must have no reference block')
  }
})

test('PR #3128 R26/R27 P1: splitRoundBatch opening state.json EIO on non-user Bot call P preserves strict D -> E -> Q FIFO order live without restart, with real route.to calls and stop', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  for (const mode of ['no-eio-control', 'live-recover-eio', 'stop-after-fail']) {
    const host = await createRealDshWebHost(t, { withSessionReferences: true })
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(bot => bot.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR26', role: 'Writer' })).body.value
    const refSourceD = (await host.postBot('create-bot', { name: 'RefSourceR26D', role: 'Source' })).body.value
    const refSourceE = (await host.postBot('create-bot', { name: 'RefSourceR26E', role: 'Source' })).body.value
    const stateBots = (await host.postBot('state', {})).body.value.bots
    const refSidD = stateBots.find(b => b.id === refSourceD.id).sessionId
    const refSidE = stateBots.find(b => b.id === refSourceE.id).sessionId
    const room = (await host.postBot('create-room', { name: 'R26SplitFifo', members: [chief.id, writer.id] })).body.value
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const book = `group-${room.id}`

    const tag = mode.replaceAll('-', '')
    const refD = `r26refd${tag}${randomUUID().replaceAll('-', '')}`
    const refE = `r26refe${tag}${randomUUID().replaceAll('-', '')}`
    for (const [targetRefSid, refText] of [[refSidD, refD], [refSidE, refE]]) {
      assert.deepEqual((await host.postBot('send', { sessionId: targetRefSid, requestId: randomUUID(), text: refText })).body, { ok: true, value: true })
      const { agent: refAgent } = await host.root.sessionController.resolveAgent(targetRefSid)
      await refAgent.whenIdle()
      assert.equal(await host.root.sessions.flush(refAgent.session), true)
    }

    const ridB = randomUUID()
    const ridD = randomUUID()
    const ridE = randomUUID()
    const markerB = `r26b${tag}${randomUUID().replaceAll('-', '')}`
    const markerP = `r26p${tag}${randomUUID().replaceAll('-', '')}`
    const markerD = `r26d${tag}${randomUUID().replaceAll('-', '')}`
    const markerE = `r26e${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ = `r26q${tag}${randomUUID().replaceAll('-', '')}`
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
    let pausedFinalizing = false
    let armPrefixEio = false
    let prefixEioCount = 0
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
        if (args.toId === chief.id && currentSection.includes(markerQ)) deliveryOrder.push('Q')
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
    if (mode !== 'no-eio-control') {
      host.rt.save = async function (...args) {
        const active = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
        if (pausedFinalizing && active?.starting === true && active?.hasReferences !== true && active?.userIdentities?.size === 0) {
          armPrefixEio = true
        }
        return realSave.apply(this, args)
      }
      fsPromises.writeFile = async function (path, data, ...rest) {
        if (
          armPrefixEio
          && prefixEioCount === 0
          && typeof path === 'string'
          && path.startsWith(join(host.baseDir, 'bot-home') + sep)
          && path.includes('state.json')
        ) {
          prefixEioCount += 1
          throw Object.assign(new Error('R26 split prefix opening state.json EIO'), { code: 'EIO' })
        }
        return realWriteFile.call(this, path, data, ...rest)
      }
      syncBuiltinESMExports()
    }
    t.after(() => {
      releaseWriterB.resolve()
      releaseFinalizingB.resolve()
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

    // During `finalizing`, enqueue `[Bot call P (to Writer), Ref D (to Writer), Ref E (to Writer), Bot call Q (to Chief)]`
    // using real `route: { kind: 'call', to: [...] }` and real `send` + native `group_relay`.
    const waitRelay = async (fn, label) => {
      const before = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
      await fn()
      await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length >= before + 1, 6000, label)
      await agent.whenIdle()
    }
    await waitRelay(
      () => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(chief.id), markerP, { externalPost: true, route: { kind: 'call', to: [writer.id] } }),
      'P relay result',
    )
    await waitRelay(
      async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true }),
      'D relay result',
    )
    await waitRelay(
      async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true }),
      'E relay result',
    )
    await waitRelay(
      () => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ, { externalPost: true, route: { kind: 'call', to: [chief.id] } }),
      'Q relay result',
    )
    assert.equal(await host.root.sessions.flush(agent.session), true)
    assert.equal(host.rt.ledger.records(book).filter(r => r.event === undefined && r.session !== true && (r.rpcId === ridD || r.rpcId === ridE)).length, 0)

    if (mode === 'stop-after-fail') {
      releaseFinalizingB.resolve()
      await settle(() => prefixEioCount === 1, 5000, 'prefix opening EIO did not fire')
      assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })
      await delay(500)
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true })
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true })
      await delay(400)
      const wSid = host.rt.roomOf(room.id).sessions[writer.id]
      const wAgent = host.root.get('agents')?.get(wSid)
      if (wAgent) { await wAgent.whenIdle(); assert.equal(await host.root.sessions.flush(wAgent.session), true) }
      const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      const wEv = await witness.rt.readSessionEvidence(wSid, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(roomInputs(wEv.events).filter(ev => textOf(ev.data).includes(markerD) || textOf(ev.data).includes(markerE)).length, 0, 'stopped split suffixes D/E must not revive')
      continue
    }

    releaseFinalizingB.resolve()
    if (mode === 'live-recover-eio') {
      await settle(() => prefixEioCount === 1, 5000, 'prefix opening EIO did not fire')
    }
    await settle(() => (
      !host.rt.roomActive(room.id)
      && host.rt.roomOf(room.id).sessions[chief.id] !== undefined
      && deliveryOrder.includes('D')
      && deliveryOrder.includes('E')
      && deliveryOrder.includes('Q')
    ), 9000, `${mode}: D, E, Q did not all complete (seen=${deliveryOrder.join(',')})`)

    for (const bot of [chief, writer]) {
      const mSid = host.rt.roomOf(room.id).sessions[bot.id]
      const mAgent = host.root.get('agents')?.get(mSid)
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await host.root.sessions.flush(mAgent.session), true) }
    }
    await host.rt.ledger.flush()

    // Verify exact FIFO delivery order and persisted round order!
    if (mode === 'no-eio-control') {
      assert.deepEqual(deliveryOrder, ['P', 'D', 'E', 'Q'], 'no-eio control must wake P and follow P -> D -> E -> Q')
    } else {
      assert.deepEqual(deliveryOrder, ['D', 'E', 'Q'], 'live recovery after P opening EIO must preserve strict D -> E -> Q FIFO order')
    }
    const rounds = host.rt.ledger.records(book).filter(r => r.event === 'round')
    const idxRoundD = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridD}`))
    const idxRoundE = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridE}`))
    const idxRoundQ = rounds.findIndex((r, i) => i > idxRoundD && !r.userIdentities?.includes(`rpc:${ridD}`) && !r.userIdentities?.includes(`rpc:${ridE}`))
    assert.ok(idxRoundD >= 0 && idxRoundE > idxRoundD && idxRoundQ > idxRoundE, `${mode}: persisted rounds must order D < E < Q (${idxRoundD}, ${idxRoundE}, ${idxRoundQ})`)

    // Same-ID retries must remain idempotent.
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true })
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true })
    await delay(300)

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
    const wEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const cEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const wInputsD = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`) || textOf(ev.data).includes(markerD))
    const wInputsE = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridE}`) || textOf(ev.data).includes(markerE))
    const cInputsQ = roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQ))
    assert.equal(wInputsD.length, 1, `${mode}: Writer must receive D strictly once`)
    assert.equal(copiesOf(textOf(wInputsD[0].data), markerD), 1)
    assert.equal(textOf(wInputsD[0].data).includes(refD), true, `${mode}: Writer D input must preserve refD`)
    assert.equal(textOf(wInputsD[0].data).includes(refE), false, `${mode}: Writer D input must not contain refE`)
    assert.equal(wInputsE.length, 1, `${mode}: Writer must receive E strictly once`)
    assert.equal(copiesOf(textOf(wInputsE[0].data), markerE), 1)
    assert.equal(textOf(wInputsE[0].data).includes(refE), true, `${mode}: Writer E input must preserve refE`)
    assert.equal(textOf(wInputsE[0].data).includes(refD), false, `${mode}: Writer E input must not contain refD`)
    assert.equal(cInputsQ.length, 1, `${mode}: Chief must receive Q strictly once`)
    assert.equal(textOf(cInputsQ[0].data).includes(refD), false, `${mode}: Chief Q must not contain refD`)
    assert.equal(textOf(cInputsQ[0].data).includes(refE), false, `${mode}: Chief Q must not contain refE`)
    assert.equal(textOf(cInputsQ[0].data).includes('Conversations the user referenced in this round:'), false, `${mode}: Chief Q must have no reference block`)
  }
})
