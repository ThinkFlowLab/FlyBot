import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { LlmError } from '@deepseek-ai/dsh-llm'
import {
  createRealDshWebHost,
  readAllHistoryEvents,
  settle,
  textOf,
} from './web-dm-send-durability-helpers.js'

const MODEL_SWITCH_MSG = 'Cannot switch to small/mini: context compaction failed: target window too small.'

const chiefOf = async (host) => {
  const state = await host.postBot('state', {})
  assert.equal(state.status, 200)
  assert.equal(state.body.ok, true)
  const chief = state.body.value.bots.find(b => b.id === state.body.value.mainBotId)
  assert.ok(chief)
  return chief
}

const waitAgentIdle = async (host, sessionId) => {
  await settle(() => {
    const agent = host.root.get('agents')?.get(sessionId)
    return agent !== undefined && agent.status === 'idle' && host.rt.live.get(sessionId)?.turn === undefined
  }, 5000, `agent ${sessionId} did not return to idle`)
}

test('pre-step MODEL_SWITCH_COMPACTION_FAILED returns bot/error with turn details and no poisoned requestId', async (t) => {
  const host = await createRealDshWebHost(t)
  const chief = await chiefOf(host)

  const failMode = new Map()
  const off = host.root.on('agent/pre-step', async (payload, next) => {
    const matched = payload.messages?.find(msg => failMode.has(msg?.source?.rpcId))
    if (matched !== undefined) {
      const mode = failMode.get(matched.source.rpcId)
      if (mode === 'async') await delay(40)
      throw new LlmError(MODEL_SWITCH_MSG, 'MODEL_SWITCH_COMPACTION_FAILED')
    }
    return next()
  })
  t.after(off)

  const reqAsync = `req-prestep-async-${randomUUID()}`
  failMode.set(reqAsync, 'async')
  const asyncRes = await host.postBot('send', {
    sessionId: chief.id,
    requestId: reqAsync,
    text: 'Async pre-step failure check',
  })
  assert.equal(asyncRes.status, 200)
  assert.equal(asyncRes.body.ok, false)
  assert.equal(asyncRes.body.error.code, 'bot/error')
  assert.equal(asyncRes.body.error.details.requestId, undefined)
  assert.equal(asyncRes.body.error.details.turnErrorCode, 'MODEL_SWITCH_COMPACTION_FAILED')
  assert.match(asyncRes.body.error.message, /Cannot switch to small\/mini/)
  await waitAgentIdle(host, chief.sessionId)

  const reqImmediate = `req-prestep-sync-${randomUUID()}`
  failMode.set(reqImmediate, 'immediate')
  const syncRes = await host.postBot('send', {
    sessionId: chief.id,
    requestId: reqImmediate,
    text: 'Immediate pre-step failure check',
  })
  assert.equal(syncRes.status, 200)
  assert.equal(syncRes.body.ok, false)
  assert.equal(syncRes.body.error.code, 'bot/error')
  assert.equal(syncRes.body.error.details.requestId, undefined)
  assert.equal(syncRes.body.error.details.turnErrorCode, 'MODEL_SWITCH_COMPACTION_FAILED')
  assert.match(syncRes.body.error.message, /Cannot switch to small\/mini/)
})

test('retrying a burned requestId mints a fresh DSH prompt id on live and cold sessions and stays idempotent', async (t) => {
  const host1 = await createRealDshWebHost(t)
  const chief1 = await chiefOf(host1)

  const burnedIds = new Set()
  const off = host1.root.on('agent/pre-step', async (payload, next) => {
    if (payload.messages?.some(msg => burnedIds.has(msg?.source?.rpcId))) {
      await delay(30)
      throw new LlmError(MODEL_SWITCH_MSG, 'MODEL_SWITCH_COMPACTION_FAILED')
    }
    return next()
  })
  t.after(off)

  const reqLive = `req-burned-live-${randomUUID()}`
  const liveBody = `LIVE-RETRY-BODY-${randomUUID()}`
  burnedIds.add(reqLive)

  const fail1 = await host1.postBot('send', {
    sessionId: chief1.id,
    requestId: reqLive,
    text: liveBody,
  })
  assert.equal(fail1.body.ok, false)
  await waitAgentIdle(host1, chief1.sessionId)

  burnedIds.delete(reqLive)
  const retryLive = await host1.postBot('send', {
    sessionId: chief1.id,
    requestId: reqLive,
    text: liveBody,
  })
  assert.deepEqual(retryLive.body, { ok: true, value: true })
  await waitAgentIdle(host1, chief1.sessionId)

  const eventsAfterLive = await readAllHistoryEvents(host1, chief1.sessionId)
  const liveMatches = eventsAfterLive.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === liveBody)
  assert.equal(liveMatches.length, 1, 'retried burned prompt must land exactly once')
  assert.notEqual(liveMatches[0].data?.source?.rpcId, reqLive, 'burned requestId must be reissued under a fresh DSH rpcId')

  const duplicateAfterReissue = await host1.postBot('send', {
    sessionId: chief1.id,
    requestId: reqLive,
    text: liveBody,
  })
  assert.deepEqual(duplicateAfterReissue.body, { ok: true, value: true })
  await waitAgentIdle(host1, chief1.sessionId)
  const eventsAfterDup = await readAllHistoryEvents(host1, chief1.sessionId)
  assert.equal(
    eventsAfterDup.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === liveBody).length,
    1,
    'repeating the original requestId after a successful reissue must not duplicate the message',
  )

  const reqCold = `req-burned-cold-${randomUUID()}`
  const coldBody = `COLD-RETRY-BODY-${randomUUID()}`
  burnedIds.add(reqCold)
  const coldFail = await host1.postBot('send', {
    sessionId: chief1.id,
    requestId: reqCold,
    text: coldBody,
  })
  assert.equal(coldFail.body.ok, false)
  await waitAgentIdle(host1, chief1.sessionId)
  const liveSession = host1.root.sessions.get(chief1.sessionId)
  assert.ok(liveSession)
  await host1.root.sessions.flush(liveSession)

  const crashDir = host1.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const chief2 = await chiefOf(host2)
  assert.equal(chief2.sessionId, chief1.sessionId)

  const coldRetry = await host2.postBot('send', {
    sessionId: chief2.id,
    requestId: reqCold,
    text: coldBody,
  })
  assert.deepEqual(coldRetry.body, { ok: true, value: true })
  await waitAgentIdle(host2, chief2.sessionId)

  const eventsAfterCold = await readAllHistoryEvents(host2, chief2.sessionId)
  const coldMatches = eventsAfterCold.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === coldBody)
  assert.equal(coldMatches.length, 1, 'cold-session retry of a burned requestId must deliver the message once')
})

test('resumeBot re-delivers a lost pre-step user message and never double-sends after manual resend or post-write failure', async (t) => {
  const seenStreams = []
  let failStreamOnce = false
  const host = await createRealDshWebHost(t, {
    onStream: async (options) => {
      seenStreams.push(options.messages.filter(m => m.role === 'user').map(textOf))
      if (failStreamOnce) {
        failStreamOnce = false
        throw new LlmError('quota exhausted', 'QUOTA')
      }
    },
  })
  const chief = await chiefOf(host)

  let failPreStep = true
  const off = host.root.on('agent/pre-step', async (payload, next) => {
    if (failPreStep && payload.messages?.some(msg => msg?.source?.kind === 'user')) {
      await delay(30)
      throw new LlmError(MODEL_SWITCH_MSG, 'MODEL_SWITCH_COMPACTION_FAILED')
    }
    return next()
  })
  t.after(off)

  const lostReqId = `req-lost-${randomUUID()}`
  const lostQuestion = `What is the exact rollback command for staging? ${randomUUID()}`
  const confirmedEvents = []
  const offFeed = host.rt.subscribeFeed((event, data) => {
    if (event === 'send-confirmed' && typeof data?.requestId === 'string') confirmedEvents.push(data)
  })
  t.after(offFeed)
  const fail1 = await host.postBot('send', {
    sessionId: chief.id,
    requestId: lostReqId,
    text: lostQuestion,
  })
  assert.equal(fail1.body.ok, false)
  await waitAgentIdle(host, chief.sessionId)
  assert.equal(seenStreams.length, 0, 'model stream must not have run when pre-step failed')

  failPreStep = false
  const resumed = await host.postBot('resume', { botId: chief.id })
  assert.deepEqual(resumed.body, { ok: true, value: true })
  await settle(() => seenStreams.length >= 1, 5000, 'resumeBot did not trigger a model stream')
  await waitAgentIdle(host, chief.sessionId)
  const matchedConfirm = confirmedEvents.find(ev => ev.requestId === lostReqId)
  assert.ok(matchedConfirm, 'resumeBot must emit send-confirmed for the original requestId')
  assert.equal(matchedConfirm.recovered, true, 'resumeBot send-confirmed must mark recovered: true')

  const streamUserTexts = seenStreams[0]
  assert.ok(
    streamUserTexts.some(text => text.includes(lostQuestion)),
    `expected model to receive original user question, got ${JSON.stringify(streamUserTexts)}`,
  )
  assert.ok(
    streamUserTexts.every(text => !text.includes("Answer the user's last unanswered message.")),
    `resumeBot must not send blind continue prompt when original user message was lost, got ${JSON.stringify(streamUserTexts)}`,
  )
  const eventsAfterResume = await readAllHistoryEvents(host, chief.sessionId)
  const resumedUserMsgs = eventsAfterResume.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === lostQuestion)
  assert.equal(resumedUserMsgs.length, 1)
  assert.equal(resumedUserMsgs[0].data?.source?.kind, 'user')

  const retryOriginal = await host.postBot('send', {
    sessionId: chief.id,
    requestId: lostReqId,
    text: lostQuestion,
  })
  assert.deepEqual(retryOriginal.body, { ok: true, value: true })
  await waitAgentIdle(host, chief.sessionId)
  const eventsAfterOriginalRetry = await readAllHistoryEvents(host, chief.sessionId)
  assert.equal(
    eventsAfterOriginalRetry.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === lostQuestion).length,
    1,
    'FailedSendBar retry of the original requestId after resumeBot must not double-send',
  )

  failPreStep = true
  const manualQuestion = `Manual resend question ${randomUUID()}`
  const fail2 = await host.postBot('send', {
    sessionId: chief.id,
    requestId: `req-manual-${randomUUID()}`,
    text: manualQuestion,
  })
  assert.equal(fail2.body.ok, false)
  await waitAgentIdle(host, chief.sessionId)

  failPreStep = false
  const manualResend = await host.postBot('send', {
    sessionId: chief.id,
    requestId: `req-manual-fresh-${randomUUID()}`,
    text: manualQuestion,
  })
  assert.deepEqual(manualResend.body, { ok: true, value: true })
  await waitAgentIdle(host, chief.sessionId)

  const streamsBeforeExtraResume = seenStreams.length
  const extraResume = await host.postBot('resume', { botId: chief.id })
  assert.deepEqual(extraResume.body, { ok: true, value: true })
  await settle(() => seenStreams.length > streamsBeforeExtraResume, 5000)
  await waitAgentIdle(host, chief.sessionId)
  const eventsAfterManual = await readAllHistoryEvents(host, chief.sessionId)
  assert.equal(
    eventsAfterManual.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === manualQuestion).length,
    1,
    'resume after manual resend must never duplicate the user message',
  )

  failStreamOnce = true
  const postWriteQuestion = `Post-write failure question ${randomUUID()}`
  const postWriteSend = await host.postBot('send', {
    sessionId: chief.id,
    requestId: `req-postwrite-${randomUUID()}`,
    text: postWriteQuestion,
  })
  assert.deepEqual(postWriteSend.body, { ok: true, value: true })
  await waitAgentIdle(host, chief.sessionId)

  const streamsBeforePostResume = seenStreams.length
  const postResume = await host.postBot('resume', { botId: chief.id })
  assert.deepEqual(postResume.body, { ok: true, value: true })
  await settle(() => seenStreams.length > streamsBeforePostResume, 5000)
  await waitAgentIdle(host, chief.sessionId)

  const lastStreamTexts = seenStreams.at(-1)
  assert.ok(
    lastStreamTexts.some(text => text.includes("Answer the user's last unanswered message.")),
    `post-user/message failure retry should still use continue prompt, got ${JSON.stringify(lastStreamTexts)}`,
  )
  const eventsAfterPost = await readAllHistoryEvents(host, chief.sessionId)
  assert.equal(
    eventsAfterPost.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === postWriteQuestion).length,
    1,
    'post-user/message failure retry must not duplicate the persisted user message',
  )
})

test('already-admitted prompts still deduplicate and abort-without-turnError stays bot/unavailable then recovers on retry', async (t) => {
  const holdMarker = `HOLD-FOR-DEDUPE-${randomUUID()}`
  const host = await createRealDshWebHost(t, { holdStreamFor: holdMarker })
  const chief = await chiefOf(host)

  const origPrompt = host.root.sessionController.prompt.bind(host.root.sessionController)
  let promptCalls = 0
  host.root.sessionController.prompt = async (req, sig) => {
    promptCalls += 1
    return origPrompt(req, sig)
  }

  const admittedReqId = `req-admitted-${randomUUID()}`
  const admittedText = `ADMITTED-ONCE-${randomUUID()}`
  const first = await host.postBot('send', { sessionId: chief.id, requestId: admittedReqId, text: admittedText })
  assert.deepEqual(first.body, { ok: true, value: true })
  assert.equal(promptCalls, 1)
  await waitAgentIdle(host, chief.sessionId)

  const dupAdmitted = await host.postBot('send', { sessionId: chief.id, requestId: admittedReqId, text: admittedText })
  assert.deepEqual(dupAdmitted.body, { ok: true, value: true })
  assert.equal(promptCalls, 1, 'already persisted user/message must deduplicate without re-prompting DSH')

  const holdSend = await host.postBot('send', { sessionId: chief.id, requestId: `req-hold-${randomUUID()}`, text: holdMarker })
  assert.deepEqual(holdSend.body, { ok: true, value: true })
  await host.holdStarted.promise

  const pendingReqId = `req-pending-${randomUUID()}`
  const pendingText = `PENDING-ONCE-${randomUUID()}`
  const queued1 = await host.postBot('send', { sessionId: chief.id, requestId: pendingReqId, mode: 'queue', text: pendingText })
  assert.deepEqual(queued1.body, { ok: true, value: true })
  const callsAfterQueue = promptCalls

  const queued2 = await host.postBot('send', { sessionId: chief.id, requestId: pendingReqId, mode: 'queue', text: pendingText })
  assert.deepEqual(queued2.body, { ok: true, value: true })
  assert.equal(promptCalls, callsAfterQueue, 'pending inbox message must deduplicate without re-prompting DSH')

  host.holdGate.resolve()
  await waitAgentIdle(host, chief.sessionId)

  const abortReqId = `req-abort-prestep-${randomUUID()}`
  const abortText = `ABORTED-PRESTEP-${randomUUID()}`
  let abortOnce = true
  const off = host.root.on('agent/pre-step', async (payload, next) => {
    if (abortOnce && payload.messages?.some(msg => msg?.source?.rpcId === abortReqId)) {
      abortOnce = false
      await delay(30)
      payload.agent.cancel({ kind: 'user' })
      payload.signal.throwIfAborted()
    }
    return next()
  })
  t.after(off)

  const abortedRes = await host.postBot('send', { sessionId: chief.id, requestId: abortReqId, text: abortText })
  assert.equal(abortedRes.body.ok, false)
  assert.equal(abortedRes.body.error.code, 'bot/unavailable')
  assert.equal(abortedRes.body.error.details.requestId, abortReqId)
  await waitAgentIdle(host, chief.sessionId)

  const recoveredAfterAbort = await host.postBot('send', { sessionId: chief.id, requestId: abortReqId, text: abortText })
  assert.deepEqual(recoveredAfterAbort.body, { ok: true, value: true })
  await waitAgentIdle(host, chief.sessionId)

  const allEvents = await readAllHistoryEvents(host, chief.sessionId)
  assert.equal(allEvents.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === admittedText).length, 1)
  assert.equal(allEvents.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === pendingText).length, 1)
  assert.equal(allEvents.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === abortText).length, 1)
})

test('reissued burned send that then fails without turnError returns the caller requestId', async (t) => {
  const host = await createRealDshWebHost(t)
  const chief = await chiefOf(host)
  const callerId = `req-reissue-caller-${randomUUID()}`
  const bodyText = `REISSUE-UNCONFIRMED-${randomUUID()}`
  const promptedIds = []
  const origPrompt = host.root.sessionController.prompt.bind(host.root.sessionController)
  host.root.sessionController.prompt = async (req, sig) => {
    if (typeof req?.requestId === 'string') promptedIds.push(req.requestId)
    return origPrompt(req, sig)
  }

  let phase = 'burn'
  const off = host.root.on('agent/pre-step', async (payload, next) => {
    if (!payload.messages?.some(msg => msg?.source?.kind === 'user')) return next()
    if (phase === 'burn') {
      await delay(20)
      throw new LlmError(MODEL_SWITCH_MSG, 'MODEL_SWITCH_COMPACTION_FAILED')
    }
    if (phase === 'abort') {
      phase = 'done'
      await delay(20)
      payload.agent.cancel({ kind: 'user' })
      payload.signal.throwIfAborted()
    }
    return next()
  })
  t.after(off)

  const burnRes = await host.postBot('send', { sessionId: chief.id, requestId: callerId, text: bodyText })
  assert.equal(burnRes.body.ok, false)
  assert.equal(burnRes.body.error.code, 'bot/error')
  await waitAgentIdle(host, chief.sessionId)

  phase = 'abort'
  const retryRes = await host.postBot('send', { sessionId: chief.id, requestId: callerId, text: bodyText })
  assert.equal(retryRes.body.ok, false)
  assert.equal(retryRes.body.error.code, 'bot/unavailable')
  assert.equal(retryRes.body.error.details.requestId, callerId, 'bot/unavailable must keep the caller idempotency key')
  assert.ok(promptedIds.includes(callerId), 'first attempt must prompt with the caller id')
  assert.ok(
    promptedIds.some(id => id !== callerId),
    'retry of a burned caller id must mint a different internal prompt id',
  )
  assert.equal(retryRes.body.error.details.requestId === promptedIds.at(-1), false)
})

test('pre-step 401 without a code returns bot/error AUTH instead of bot/unavailable', async (t) => {
  const host = await createRealDshWebHost(t)
  const chief = await chiefOf(host)
  const reqId = `req-auth-${randomUUID()}`
  const off = host.root.on('agent/pre-step', async (payload, next) => {
    if (payload.messages?.some(msg => msg?.source?.rpcId === reqId)) {
      await delay(20)
      throw new LlmError('provider rejected the request', 'UNKNOWN', { status: 401 })
    }
    return next()
  })
  t.after(off)

  const res = await host.postBot('send', { sessionId: chief.id, requestId: reqId, text: `AUTH-401-${randomUUID()}` })
  assert.equal(res.body.ok, false)
  assert.equal(res.body.error.code, 'bot/error')
  assert.equal(res.body.error.details.requestId, undefined)
  assert.equal(res.body.error.details.turnErrorCode, 'AUTH')
  await waitAgentIdle(host, chief.sessionId)

  const burned = await host.rt.inspectBurnedPrompt(chief.sessionId, reqId)
  assert.equal(burned.burned, true)
  assert.equal(burned.turnError?.code, 'AUTH')
})

test('dismiss-blocked drops lostUserPrompts so resume does not resend the abandoned question', async (t) => {
  const seenStreams = []
  const host = await createRealDshWebHost(t, {
    onStream: async (options) => {
      seenStreams.push(options.messages.filter(m => m.role === 'user').map(textOf))
    },
  })
  const chief = await chiefOf(host)
  const abandoned = `ABANDONED-QUESTION-${randomUUID()}`
  const off = host.root.on('agent/pre-step', async (payload, next) => {
    if (payload.messages?.some(msg => msg?.source?.kind === 'user' && textOf(msg).includes(abandoned))) {
      await delay(20)
      throw new LlmError('quota exhausted', 'QUOTA')
    }
    return next()
  })
  t.after(off)

  const failRes = await host.postBot('send', {
    sessionId: chief.id,
    requestId: `req-abandon-${randomUUID()}`,
    text: abandoned,
  })
  assert.equal(failRes.body.ok, false)
  await waitAgentIdle(host, chief.sessionId)
  const afterFail = (await host.postBot('state', {})).body.value.bots.find(b => b.id === chief.id)
  assert.equal(afterFail.blocked?.code, 'QUOTA')

  const dismissed = await host.postBot('dismiss-blocked', { botId: chief.id })
  assert.deepEqual(dismissed.body, { ok: true, value: { dismissed: [chief.id] } })

  const resumed = await host.postBot('resume', { botId: chief.id })
  assert.deepEqual(resumed.body, { ok: true, value: true })
  await settle(() => seenStreams.length >= 1, 5000, 'resume after dismiss did not start a stream')
  await waitAgentIdle(host, chief.sessionId)

  assert.ok(
    seenStreams.every(texts => texts.every(text => !text.includes(abandoned))),
    `dismissed lost prompt must not be re-delivered, got ${JSON.stringify(seenStreams)}`,
  )
  const events = await readAllHistoryEvents(host, chief.sessionId)
  assert.equal(events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === abandoned).length, 0)
})

test('resumeBot does not send a prompt dismissed while capabilities are loading', async (t) => {
  const host = await createRealDshWebHost(t)
  const chief = await chiefOf(host)
  const abandoned = `DISMISS-DURING-WAIT-${randomUUID()}`
  const off = host.root.on('agent/pre-step', async (payload, next) => {
    if (payload.messages?.some(msg => msg?.source?.kind === 'user' && textOf(msg).includes(abandoned))) {
      await delay(20)
      throw new LlmError('quota exhausted', 'QUOTA')
    }
    return next()
  })
  t.after(off)

  const failRes = await host.postBot('send', {
    sessionId: chief.id,
    requestId: `req-dismiss-wait-${randomUUID()}`,
    text: abandoned,
  })
  assert.equal(failRes.body.ok, false)
  await waitAgentIdle(host, chief.sessionId)

  const origCap = host.rt.ensureCapabilities.bind(host.rt)
  let capCalls = 0
  let resolveCap
  const capGate = new Promise(resolve => { resolveCap = resolve })
  host.rt.ensureCapabilities = async (...args) => {
    capCalls += 1
    if (capCalls === 1) await capGate
    return origCap(...args)
  }
  t.after(() => { host.rt.ensureCapabilities = origCap })

  const resumed = host.postBot('resume', { botId: chief.id })
  await settle(() => capCalls >= 1, 5000, 'resume did not reach ensureCapabilities')
  const dismissed = await host.postBot('dismiss-blocked', { botId: chief.id })
  assert.deepEqual(dismissed.body, { ok: true, value: { dismissed: [chief.id] } })
  resolveCap()
  assert.deepEqual((await resumed).body, { ok: true, value: true })
  await waitAgentIdle(host, chief.sessionId)

  const events = await readAllHistoryEvents(host, chief.sessionId)
  assert.equal(events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === abandoned).length, 0)
})

test('sendUser and resumeBot do not both deliver one burned prompt', async (t) => {
  const host = await createRealDshWebHost(t)
  const chief = await chiefOf(host)
  const reqId = `req-cross-${randomUUID()}`
  const bodyText = `CROSS-ENTRY-${randomUUID()}`
  let failUserPreStep = true
  const off = host.root.on('agent/pre-step', async (payload, next) => {
    if (failUserPreStep && payload.messages?.some(msg => msg?.source?.kind === 'user')) {
      await delay(20)
      throw new LlmError(MODEL_SWITCH_MSG, 'MODEL_SWITCH_COMPACTION_FAILED')
    }
    return next()
  })
  t.after(off)

  const burned = await host.postBot('send', { sessionId: chief.id, requestId: reqId, text: bodyText })
  assert.equal(burned.body.ok, false)
  await waitAgentIdle(host, chief.sessionId)
  failUserPreStep = false

  const origCap = host.rt.ensureCapabilities.bind(host.rt)
  let capCalls = 0
  let resolveCap
  const capGate = new Promise(resolve => { resolveCap = resolve })
  host.rt.ensureCapabilities = async (...args) => {
    capCalls += 1
    if (capCalls === 1) await capGate
    return origCap(...args)
  }
  t.after(() => { host.rt.ensureCapabilities = origCap })

  const resumed = host.postBot('resume', { botId: chief.id })
  await settle(() => capCalls >= 1, 5000, 'resume did not reach ensureCapabilities')
  const sent = host.postBot('send', { sessionId: chief.id, requestId: reqId, text: bodyText })
  await delay(50)
  resolveCap()
  const [resumeRes, sendRes] = await Promise.all([resumed, sent])
  assert.equal(resumeRes.body.ok, true)
  assert.equal(sendRes.body.ok, true)
  await waitAgentIdle(host, chief.sessionId)

  const events = await readAllHistoryEvents(host, chief.sessionId)
  assert.equal(
    events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === bodyText).length,
    1,
    'resume and send of the same burned prompt must write it once',
  )
})

test('concurrent retries of the same burned private-chat requestId reissue once', async (t) => {
  const host = await createRealDshWebHost(t)
  const chief = await chiefOf(host)
  const reqId = `req-concurrent-${randomUUID()}`
  const bodyText = `CONCURRENT-REISSUE-${randomUUID()}`

  let failUserPreStep = true
  const off = host.root.on('agent/pre-step', async (payload, next) => {
    if (failUserPreStep && payload.messages?.some(msg => msg?.source?.kind === 'user')) {
      await delay(20)
      throw new LlmError(MODEL_SWITCH_MSG, 'MODEL_SWITCH_COMPACTION_FAILED')
    }
    return next()
  })
  t.after(off)

  const burned = await host.postBot('send', { sessionId: chief.id, requestId: reqId, text: bodyText })
  assert.equal(burned.body.ok, false)
  await waitAgentIdle(host, chief.sessionId)

  failUserPreStep = false
  const origCap = host.rt.ensureCapabilities.bind(host.rt)
  let capCalls = 0
  let resolveCap
  const capGate = new Promise(resolve => { resolveCap = resolve })
  host.rt.ensureCapabilities = async (...args) => {
    capCalls += 1
    if (capCalls === 1) await capGate
    return origCap(...args)
  }
  t.after(() => { host.rt.ensureCapabilities = origCap })

  const origPrompt = host.root.sessionController.prompt.bind(host.root.sessionController)
  let promptCalls = 0
  host.root.sessionController.prompt = async (req, sig) => {
    promptCalls += 1
    return origPrompt(req, sig)
  }

  const first = host.postBot('send', { sessionId: chief.id, requestId: reqId, text: bodyText })
  await settle(() => capCalls >= 1, 5000, 'first retry did not reach ensureCapabilities')
  const second = host.postBot('send', { sessionId: chief.id, requestId: reqId, text: bodyText })
  await delay(80)
  assert.equal(capCalls, 1, 'overlapping retry of the same requestId must wait for the in-flight sendUser')
  resolveCap()
  const [firstRes, secondRes] = await Promise.all([first, second])
  assert.deepEqual(firstRes.body, { ok: true, value: true })
  assert.deepEqual(secondRes.body, { ok: true, value: true })
  await waitAgentIdle(host, chief.sessionId)
  assert.equal(promptCalls, 1, 'the waiting retry must reuse the first reissue instead of prompting again')

  const events = await readAllHistoryEvents(host, chief.sessionId)
  assert.equal(
    events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === bodyText).length,
    1,
    'concurrent burned retries must write the user message once',
  )
})

test('resumeBot send-confirmed walks reissuedRpcIds back to the original requestId after user/message', async (t) => {
  const seenStreams = []
  const host = await createRealDshWebHost(t, {
    onStream: async (options) => {
      seenStreams.push(options.messages.filter(m => m.role === 'user').map(textOf))
    },
  })
  const chief = await chiefOf(host)
  const originalId = `req-alias-r0-${randomUUID()}`
  const question = `ALIAS-CHAIN-${randomUUID()}`

  let failUserPreStep = true
  const off = host.root.on('agent/pre-step', async (payload, next) => {
    if (failUserPreStep && payload.messages?.some(msg => msg?.source?.kind === 'user')) {
      await delay(20)
      throw new LlmError(MODEL_SWITCH_MSG, 'MODEL_SWITCH_COMPACTION_FAILED')
    }
    return next()
  })
  t.after(off)

  const burn = await host.postBot('send', { sessionId: chief.id, requestId: originalId, text: question })
  assert.equal(burn.body.ok, false)
  await waitAgentIdle(host, chief.sessionId)

  const retried = await host.postBot('send', { sessionId: chief.id, requestId: originalId, text: question })
  assert.equal(retried.body.ok, false)
  await waitAgentIdle(host, chief.sessionId)

  const confirmedIds = []
  const offFeed = host.rt.subscribeFeed((event, data) => {
    if (event === 'send-confirmed' && typeof data?.requestId === 'string') confirmedIds.push(data.requestId)
  })
  t.after(offFeed)

  failUserPreStep = false
  const resumed = await host.postBot('resume', { botId: chief.id })
  assert.deepEqual(resumed.body, { ok: true, value: true })
  await settle(() => seenStreams.length >= 1, 5000, 'resumeBot did not trigger a model stream')
  await waitAgentIdle(host, chief.sessionId)

  assert.ok(
    confirmedIds.includes(originalId),
    `send-confirmed must include original requestId ${originalId}, got ${JSON.stringify(confirmedIds)}`,
  )
  const events = await readAllHistoryEvents(host, chief.sessionId)
  assert.equal(events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === question).length, 1)
})

test('resumeBot does not broadcast send-confirmed when the retried prompt fails before user/message', async (t) => {
  const host = await createRealDshWebHost(t)
  const chief = await chiefOf(host)
  const originalId = `req-noconfirm-${randomUUID()}`
  const question = `NO-CONFIRM-${randomUUID()}`

  const off = host.root.on('agent/pre-step', async (payload, next) => {
    if (payload.messages?.some(msg => msg?.source?.kind === 'user')) {
      await delay(20)
      throw new LlmError(MODEL_SWITCH_MSG, 'MODEL_SWITCH_COMPACTION_FAILED')
    }
    return next()
  })
  t.after(off)

  const burn = await host.postBot('send', { sessionId: chief.id, requestId: originalId, text: question })
  assert.equal(burn.body.ok, false)
  await waitAgentIdle(host, chief.sessionId)

  const confirmedIds = []
  const offFeed = host.rt.subscribeFeed((event, data) => {
    if (event === 'send-confirmed' && typeof data?.requestId === 'string') confirmedIds.push(data.requestId)
  })
  t.after(offFeed)

  const resumed = await host.postBot('resume', { botId: chief.id })
  assert.deepEqual(resumed.body, { ok: true, value: true })
  await waitAgentIdle(host, chief.sessionId)

  assert.equal(
    confirmedIds.includes(originalId),
    false,
    `send-confirmed must not fire for a resume that dies before user/message, got ${JSON.stringify(confirmedIds)}`,
  )
  const events = await readAllHistoryEvents(host, chief.sessionId)
  assert.equal(events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === question).length, 0)
})

test('overlapping resumeBot keeps a lost prompt on the recovery lock and does not send a continue', async (t) => {
  const seenStreams = []
  const host = await createRealDshWebHost(t, {
    onStream: async (options) => {
      seenStreams.push(options.messages.filter(m => m.role === 'user').map(textOf))
    },
  })
  const chief = await chiefOf(host)
  const reqId = `req-double-resume-${randomUUID()}`
  const bodyText = `DOUBLE-RESUME-${randomUUID()}`
  let failUserPreStep = true
  const off = host.root.on('agent/pre-step', async (payload, next) => {
    if (failUserPreStep && payload.messages?.some(msg => msg?.source?.kind === 'user')) {
      await delay(20)
      throw new LlmError(MODEL_SWITCH_MSG, 'MODEL_SWITCH_COMPACTION_FAILED')
    }
    return next()
  })
  t.after(off)

  const burned = await host.postBot('send', { sessionId: chief.id, requestId: reqId, text: bodyText })
  assert.equal(burned.body.ok, false)
  await waitAgentIdle(host, chief.sessionId)
  failUserPreStep = false

  const origCap = host.rt.ensureCapabilities.bind(host.rt)
  let capCalls = 0
  let resolveCap
  const capGate = new Promise(resolve => { resolveCap = resolve })
  host.rt.ensureCapabilities = async (...args) => {
    capCalls += 1
    if (capCalls === 1) await capGate
    return origCap(...args)
  }
  t.after(() => { host.rt.ensureCapabilities = origCap })

  const first = host.postBot('resume', { botId: chief.id })
  await settle(() => capCalls >= 1, 5000, 'first resume did not reach ensureCapabilities')
  const second = host.postBot('resume', { botId: chief.id })
  await delay(80)
  assert.equal(capCalls, 1, 'second resume must wait on the recovery lock instead of loading capabilities on its own')
  resolveCap()
  const [firstRes, secondRes] = await Promise.all([first, second])
  assert.equal(firstRes.body.ok, true)
  assert.equal(secondRes.body.ok, true)
  await waitAgentIdle(host, chief.sessionId)

  const events = await readAllHistoryEvents(host, chief.sessionId)
  assert.equal(
    events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === bodyText).length,
    1,
    'overlapping resumeBot must write the lost user message once',
  )
  assert.ok(
    seenStreams.every(texts => texts.every(text => !text.includes("Answer the user's last unanswered message."))),
    `second resume must not inject a continue prompt, got ${JSON.stringify(seenStreams)}`,
  )
})

test('resumeBot replays every claimed lost user message and ignores its own user/message epoch bump', async (t) => {
  const host = await createRealDshWebHost(t)
  const chief = await chiefOf(host)
  const firstId = `req-batch-1-${randomUUID()}`
  const firstText = `BATCH-FIRST-${randomUUID()}`
  const secondId = `req-batch-2-${randomUUID()}`
  const secondText = `BATCH-SECOND-${randomUUID()}`

  let failUserPreStep = true
  const off = host.root.on('agent/pre-step', async (payload, next) => {
    if (failUserPreStep && payload.messages?.some(msg => msg?.source?.kind === 'user' && textOf(msg).includes(firstText))) {
      const entry = host.rt.liveOf(chief.sessionId)
      const list = entry.claimedUser ??= []
      if (!list.some(item => item.rpcId === secondId)) {
        list.push({ rpcId: secondId, content: [{ type: 'text', text: secondText }] })
      }
      await delay(20)
      throw new LlmError(MODEL_SWITCH_MSG, 'MODEL_SWITCH_COMPACTION_FAILED')
    }
    return next()
  })
  t.after(off)

  const burned = await host.postBot('send', { sessionId: chief.id, requestId: firstId, text: firstText })
  assert.equal(burned.body.ok, false)
  await waitAgentIdle(host, chief.sessionId)
  failUserPreStep = false

  const resumed = await host.postBot('resume', { botId: chief.id })
  assert.deepEqual(resumed.body, { ok: true, value: true })
  await waitAgentIdle(host, chief.sessionId)

  const events = await readAllHistoryEvents(host, chief.sessionId)
  assert.equal(
    events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === firstText).length,
    1,
    'first queued lost prompt must be replayed',
  )
  assert.equal(
    events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === secondText).length,
    1,
    'later queued lost prompts must not be dropped after the first user/message',
  )
})

test('resumeBot does not send a lost prompt dismissed while isAdmittedForSend is in flight', async (t) => {
  const host = await createRealDshWebHost(t)
  const chief = await chiefOf(host)
  const abandoned = `DISMISS-DURING-ADMIT-${randomUUID()}`
  const off = host.root.on('agent/pre-step', async (payload, next) => {
    if (payload.messages?.some(msg => msg?.source?.kind === 'user' && textOf(msg).includes(abandoned))) {
      await delay(20)
      throw new LlmError('quota exhausted', 'QUOTA')
    }
    return next()
  })
  t.after(off)

  const failRes = await host.postBot('send', {
    sessionId: chief.id,
    requestId: `req-dismiss-admit-${randomUUID()}`,
    text: abandoned,
  })
  assert.equal(failRes.body.ok, false)
  await waitAgentIdle(host, chief.sessionId)

  const origAdmit = host.rt.isAdmittedForSend.bind(host.rt)
  let admitCalls = 0
  let resolveAdmit
  const admitGate = new Promise(resolve => { resolveAdmit = resolve })
  host.rt.isAdmittedForSend = async (...args) => {
    admitCalls += 1
    if (admitCalls === 1) await admitGate
    return origAdmit(...args)
  }
  t.after(() => { host.rt.isAdmittedForSend = origAdmit })

  const resumed = host.postBot('resume', { botId: chief.id })
  await settle(() => admitCalls >= 1, 5000, 'resume did not reach isAdmittedForSend')
  const dismissed = await host.postBot('dismiss-blocked', { botId: chief.id })
  assert.deepEqual(dismissed.body, { ok: true, value: { dismissed: [chief.id] } })
  resolveAdmit()
  assert.deepEqual((await resumed).body, { ok: true, value: true })
  await waitAgentIdle(host, chief.sessionId)

  const events = await readAllHistoryEvents(host, chief.sessionId)
  assert.equal(events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === abandoned).length, 0)
})

test('im:, api:, handoff, and principal user prompts do not enter lostUserPrompts', async (t) => {
  const seenStreams = []
  const host = await createRealDshWebHost(t, {
    onStream: async (options) => {
      seenStreams.push(options.messages.filter(m => m.role === 'user').map(textOf))
    },
  })
  const chief = await chiefOf(host)

  let failPreStep = true
  const off = host.root.on('agent/pre-step', async (payload, next) => {
    if (failPreStep && payload.messages?.some(msg => msg?.source?.kind === 'user')) {
      throw new LlmError(MODEL_SWITCH_MSG, 'MODEL_SWITCH_COMPACTION_FAILED')
    }
    return next()
  })
  t.after(off)

  const cases = [
    { label: 'im', source: { kind: 'user', rpcId: `im:req-${randomUUID()}` }, text: `IM-PROMPT-${randomUUID()}` },
    { label: 'api', source: { kind: 'user', rpcId: `api:req-${randomUUID()}` }, text: `API-PROMPT-${randomUUID()}` },
    { label: 'handoff', source: { kind: 'user', rpcId: `req-handoff-${randomUUID()}`, handoff: true }, text: `HANDOFF-PROMPT-${randomUUID()}` },
    { label: 'principal', source: { kind: 'user', rpcId: `req-principal-${randomUUID()}`, principal: 'bot-other' }, text: `PRINCIPAL-PROMPT-${randomUUID()}` },
  ]

  const agent = await host.rt.resolveAgent(chief.sessionId)
  for (const tc of cases) {
    failPreStep = true
    const streamsBefore = seenStreams.length
    await Promise.resolve(agent.followup({
      role: 'user',
      content: [{ type: 'text', text: tc.text }],
      source: tc.source,
    }))
    await settle(() => host.rt.botOf(chief.id)?.failures?.[chief.sessionId] !== undefined, 5000, `${tc.label}: turn did not record failure`)
    await waitAgentIdle(host, chief.sessionId)

    failPreStep = false
    const resumed = await host.postBot('resume', { botId: chief.id })
    assert.deepEqual(resumed.body, { ok: true, value: true })
    await settle(() => seenStreams.length > streamsBefore, 5000, `${tc.label}: resume did not trigger stream`)
    await waitAgentIdle(host, chief.sessionId)

    const lastTexts = seenStreams.at(-1)
    assert.ok(
      lastTexts.some(text => text.includes("Answer the user's last unanswered message.")),
      `${tc.label}: resume must use continue prompt instead of replaying excluded source, got ${JSON.stringify(lastTexts)}`,
    )
    assert.ok(
      lastTexts.every(text => !text.includes(tc.text)),
      `${tc.label}: excluded prompt must not be replayed with a bare UUID`,
    )
    const events = await readAllHistoryEvents(host, chief.sessionId)
    assert.equal(
      events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === tc.text).length,
      0,
      `${tc.label}: excluded prompt must never be persisted by resumeBot`,
    )
  }
})

test('resumeBot batch replay records partial progress and only restores unsent tail when a later followup throws', async (t) => {
  const host = await createRealDshWebHost(t)
  const chief = await chiefOf(host)
  const firstId = `req-partial-1-${randomUUID()}`
  const firstText = `PARTIAL-FIRST-${randomUUID()}`
  const secondId = `req-partial-2-${randomUUID()}`
  const secondText = `PARTIAL-SECOND-${randomUUID()}`

  let failUserPreStep = true
  const off = host.root.on('agent/pre-step', async (payload, next) => {
    if (failUserPreStep && payload.messages?.some(msg => msg?.source?.kind === 'user' && textOf(msg).includes(firstText))) {
      const entry = host.rt.liveOf(chief.sessionId)
      const list = entry.claimedUser ??= []
      if (!list.some(item => item.rpcId === secondId)) {
        list.push({ rpcId: secondId, content: [{ type: 'text', text: secondText }] })
      }
      await delay(20)
      throw new LlmError(MODEL_SWITCH_MSG, 'MODEL_SWITCH_COMPACTION_FAILED')
    }
    return next()
  })
  t.after(off)

  const burned = await host.postBot('send', { sessionId: chief.id, requestId: firstId, text: firstText })
  assert.equal(burned.body.ok, false)
  await waitAgentIdle(host, chief.sessionId)
  failUserPreStep = false

  const agent = await host.rt.resolveAgent(chief.sessionId)
  const origFollowup = agent.followup.bind(agent)
  let followupCalls = 0
  agent.followup = (msg) => {
    followupCalls += 1
    if (followupCalls === 2) throw new Error('second followup boom')
    return origFollowup(msg)
  }
  t.after(() => { agent.followup = origFollowup })

  await assert.rejects(
    () => host.rt.resumeBot(host.rt.botOf(chief.id), { sessionId: chief.sessionId }),
    /second followup boom/,
  )
  await waitAgentIdle(host, chief.sessionId)

  // First item must already be recorded as admitted via immediate noteReissuedPrompt/noteSendPrompted.
  assert.equal(
    await host.rt.isAdmittedForSend({ ref: host.rt.botOf(chief.id), sessionId: chief.sessionId, requestId: firstId, callerSupplied: true }),
    true,
    'first item must be recorded as reissued/admitted immediately after its followup succeeds',
  )
  const eventsAfterPartial = await readAllHistoryEvents(host, chief.sessionId)
  assert.equal(eventsAfterPartial.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === firstText).length, 1)
  assert.equal(eventsAfterPartial.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === secondText).length, 0)

  // Restore followup and run resumeBot again: only the second item should be replayed, never the first.
  agent.followup = origFollowup
  const resumed2 = await host.postBot('resume', { botId: chief.id })
  assert.deepEqual(resumed2.body, { ok: true, value: true })
  await waitAgentIdle(host, chief.sessionId)

  const eventsAfterSecond = await readAllHistoryEvents(host, chief.sessionId)
  assert.equal(
    eventsAfterSecond.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === firstText).length,
    1,
    'first item must not be replayed a second time after partial batch failure',
  )
  assert.equal(
    eventsAfterSecond.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === secondText).length,
    1,
    'unsent second item must be replayed on retry',
  )
})

test('resumeBot waitForUserMessagePersisted returns immediately on synchronous pre-step failure without blocking 5s', async (t) => {
  const host = await createRealDshWebHost(t)
  const chief = await chiefOf(host)
  const originalId = `req-sync-fastfail-${randomUUID()}`
  const question = `SYNC-FASTFAIL-${randomUUID()}`

  const off = host.root.on('agent/pre-step', (payload, next) => {
    if (payload.messages?.some(msg => msg?.source?.kind === 'user')) {
      throw new LlmError(MODEL_SWITCH_MSG, 'MODEL_SWITCH_COMPACTION_FAILED')
    }
    return next()
  })
  t.after(off)

  const burn = await host.postBot('send', { sessionId: chief.id, requestId: originalId, text: question })
  assert.equal(burn.body.ok, false)
  await waitAgentIdle(host, chief.sessionId)

  const confirmedIds = []
  const offFeed = host.rt.subscribeFeed((event, data) => {
    if (event === 'send-confirmed' && typeof data?.requestId === 'string') confirmedIds.push(data.requestId)
  })
  t.after(offFeed)

  const startedAt = performance.now()
  const resumed = await host.postBot('resume', { botId: chief.id })
  const elapsedMs = performance.now() - startedAt
  assert.deepEqual(resumed.body, { ok: true, value: true })
  await waitAgentIdle(host, chief.sessionId)

  assert.ok(
    elapsedMs < 1000,
    `synchronous pre-step failure during resumeBot must return immediately (< 1000ms), took ${Math.round(elapsedMs)}ms`,
  )
  assert.equal(confirmedIds.includes(originalId), false)
})
