import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmError, createToolResultMessage, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import * as llmRetry from '@deepseek-ai/dsh-llm-retry'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createRuntime } from '../index.js'
import {
  ALWAYS_AUX_RETRY_MAX,
  ALWAYS_RETRY_MAX,
  CONSECUTIVE_TOOL_ERROR_PAUSE,
  GOAL_STAGE_REWORK_LIMIT,
  REPEAT_TOOL_CALL_PAUSE,
  REPEAT_TOOL_CYCLE_PAUSE,
} from '../src/host/constants.js'
import { resumeGoal, reworkGoal, startGoal } from '../src/host/goals.js'
import { assembleLlmStream, install as installModels } from '../src/host/models.js'
import { redactor } from '../src/host/secrets.js'
import weixinPlatform from '../src/host/im/platforms/weixin.js'
import { failureText } from '../src/client/turn-error.js'
import { fakeContext } from './fake-ctx.js'

// Matches the real DSH `@deepseek-ai/dsh-tool-executor-ptc` `tool/ptc-dispatch` event
// contract: `{ rootCallId, parentCallId, subCallId, name, arguments, isError,
// error?: info, content }` — `error` is the durable `{name, code}` info of the child
// call's failure, exactly as `tool/result` carries it.
function ptcDispatchEvent({ parentCallId, subCallId, name = 'cua', isError = false, text = isError ? 'boom' : 'ok', error, rootCallId = parentCallId } = {}) {
  return {
    type: 'tool/ptc-dispatch',
    data: {
      rootCallId,
      parentCallId,
      subCallId,
      name,
      arguments: {},
      isError,
      ...(error === undefined ? {} : { error }),
      content: [{ type: 'text', text }],
    },
  }
}

// Matches real DSH `@deepseek-ai/dsh-tools` `tool/result` event contract:
// `{ turn, step, message: createToolResultMessage({ callId, content, isError }), error?: info }`.
// `error` is the durable structured error info (`{name, code}`) DSH unwraps from
// `result.error.info` — approval rejections, aborts and DS Bot's own refusal envelopes.
function toolResultEvent(callId, { isError = false, turn = 1, step = 1, text = isError ? 'boom' : 'ok', surfaceOp, error } = {}) {
  return {
    type: 'tool/result',
    ...(surfaceOp ? { surfaceOp } : {}),
    data: {
      turn,
      step,
      message: createToolResultMessage({
        callId,
        content: [{ type: 'text', text }],
        isError,
      }),
      ...(error === undefined ? {} : { error }),
    },
  }
}

function createBotHarness(t) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-runaway-'))
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  const delivered = []
  let sessions = 0
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-chat' }],
      resolveModelInfo: async () => ({}),
    },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async (path) => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({
        agent: {
          id: sessionId,
          status: 'idle',
          session: { id: sessionId, header: { cwd: home }, seq: 0, eventAt: () => undefined },
          inbox: { nextTurn: [], nextStep: [], remove: () => false },
          followup: message => delivered.push({ sessionId, message }),
          send: message => delivered.push({ sessionId, message }),
        },
      }),
      selectModel: async () => {},
      prompt: async () => ({ accepted: true }),
      page: async () => ({ records: [] }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const emit = async (sessionId, event) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      await listener({ id: sessionId }, event)
    }
  }
  const runPreStep = async (sessionId, { turn = 1, step = 1 } = {}) => {
    const agent = {
      id: sessionId,
      session: { id: sessionId, header: { cwd: rt.teamFolder() }, seq: 0, eventAt: () => undefined, requestHeader: () => undefined },
      inbox: { nextTurn: [], nextStep: [] },
    }
    const payload = { agent, turn, step, messages: [], signal: new AbortController().signal }
    const listeners = ctx.listeners.get('agent/pre-step') ?? []
    let idx = 0
    const next = async () => {
      if (idx >= listeners.length) return { kind: 'enter', messages: [] }
      return listeners[idx++](payload, next)
    }
    return next()
  }
  return { ctx, rt, call, emit, runPreStep, delivered, home }
}

test('real DSH tool/result contract: consecutive tool-error steps pause via parts agent/pre-step, reset on success, and carry across part switches', async (t) => {
  const { rt, call, emit, runPreStep, delivered } = createBotHarness(t)
  const botId = (await call('state', {})).value.mainBotId
  const sid = rt.chatOf(botId)

  await emit(sid, { type: 'turn/start', data: { turn: 1 } })
  // 4 error steps followed by 1 success resets the streak.
  for (let step = 1; step <= 4; step += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `ok-reset-e${step}`, name: 'bash', arguments: JSON.stringify({ command: `cmd-${step}` }) } })
    await emit(sid, toolResultEvent(`ok-reset-e${step}`, { isError: true, turn: 1, step }))
    await runPreStep(sid, { turn: 1, step: step + 1 })
  }
  await emit(sid, { type: 'tool/call', data: { callId: 'ok-1', name: 'bash', arguments: JSON.stringify({ command: 'echo ok' }) } })
  await emit(sid, toolResultEvent('ok-1', { isError: false, turn: 1, step: 5 }))
  // A pruned replacement `tool/result` with surfaceOp replace must be ignored.
  await emit(sid, toolResultEvent('ok-1', { isError: true, turn: 1, step: 5, surfaceOp: { op: 'replace' } }))
  await runPreStep(sid, { turn: 1, step: 6 })
  assert.equal(rt.live.get(sid).workToolCount, 1, 'real createToolResultMessage success increments workToolCount')

  // Run CONSECUTIVE_TOOL_ERROR_PAUSE - 2 error steps on old part, carry across part switch,
  // and hit the final 2 error steps on the fresh part through real `agent/pre-step`.
  for (let i = 1; i <= CONSECUTIVE_TOOL_ERROR_PAUSE - 2; i += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `err-${i}`, name: 'bash', arguments: JSON.stringify({ command: `bad-${i}` }) } })
    await emit(sid, toolResultEvent(`err-${i}`, { isError: true, turn: 1, step: 5 + i }))
    await runPreStep(sid, { turn: 1, step: 6 + i })
  }
  const freshSid = 's-fresh-part'
  rt.chatOwners.set(freshSid, botId)
  rt.carryRunawayGuard(sid, freshSid)

  await emit(freshSid, { type: 'tool/call', data: { callId: 'err-prev', name: 'bash', arguments: JSON.stringify({ command: 'bad-prev' }) } })
  await emit(freshSid, toolResultEvent('err-prev', { isError: true, turn: 2, step: 1 }))
  await runPreStep(freshSid, { turn: 2, step: 2 })

  await emit(freshSid, { type: 'tool/call', data: { callId: 'err-last', name: 'bash', arguments: JSON.stringify({ command: 'bad-last' }) } })
  await emit(freshSid, toolResultEvent('err-last', { isError: true, turn: 2, step: 2, text: 'Error: permission denied for bad-last' }))
  const paused = await pauseErrorOf(runPreStep(freshSid, { turn: 2, step: 3 }))
  assert.match(paused.message, /"bash"/, 'the user-facing pause message names the failing tool')
  assert.match(paused.message, /most recently: permission denied for bad-last/, 'the pause message carries the concise last error')

  // resumeBot clears the guard and sends a loop-aware Continue prompt that names the
  // failing tool and the last error, so the model steers away instead of ping-ponging.
  // A committed part switch re-points the Bot's own Session (parts.js), so the resume
  // reads the pause note the carry moved to the fresh part.
  const bot = rt.botOf(botId)
  bot.sessionId = freshSid
  bot.failures = { [freshSid]: { turn: 1, code: 'TURN_PAUSED_LOOP', message: 'paused' } }
  rt.live.get(freshSid).turn = undefined
  await rt.resumeBot(bot)
  assert.equal(delivered.length, 1)
  const continued = delivered[0].message.content[0].text
  assert.match(continued, /automatically paused/i)
  assert.match(continued, /"bash"/, 'the Continue prompt names the failing tool from the pause note')
  assert.match(continued, /permission denied for bad-last/, 'the Continue prompt names the concise last error')
  assert.match(continued, /Do not repeat that approach/i)
})

test('repeating identical calls, 2-step cycles, and failing run_code programs pause with TURN_PAUSED_LOOP', async (t) => {
  const { rt, call, emit, runPreStep } = createBotHarness(t)
  const botId = (await call('state', {})).value.mainBotId
  const sid = rt.chatOf(botId)

  await emit(sid, { type: 'turn/start', data: { turn: 1 } })
  for (let i = 1; i <= REPEAT_TOOL_CALL_PAUSE - 1; i += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `same-${i}`, name: 'read_file', arguments: '{"path":"a.txt"}' } })
    await emit(sid, toolResultEvent(`same-${i}`, { isError: false, turn: 1, step: i }))
    await runPreStep(sid, { turn: 1, step: i + 1 })
  }
  await emit(sid, { type: 'tool/call', data: { callId: 'same-last', name: 'read_file', arguments: '{"path":"a.txt"}' } })
  await emit(sid, toolResultEvent('same-last', { isError: false, turn: 1, step: REPEAT_TOOL_CALL_PAUSE }))
  await assert.rejects(
    () => runPreStep(sid, { turn: 1, step: REPEAT_TOOL_CALL_PAUSE + 1 }),
    err => err instanceof LlmError && err.code === 'TURN_PAUSED_LOOP',
  )

  // 2-step alternating loop: A -> B -> A -> B ...
  for (let pair = 1; pair <= REPEAT_TOOL_CYCLE_PAUSE; pair += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `a-${pair}`, name: 'screenshot', arguments: '{}' } })
    await emit(sid, toolResultEvent(`a-${pair}`, { isError: false, turn: 2, step: pair }))
    await emit(sid, { type: 'tool/call', data: { callId: `b-${pair}`, name: 'click', arguments: '{"x":10,"y":20}' } })
    await emit(sid, toolResultEvent(`b-${pair}`, { isError: false, turn: 2, step: pair }))
    if (pair < REPEAT_TOOL_CYCLE_PAUSE) {
      await runPreStep(sid, { turn: 2, step: pair + 1 })
    }
  }
  await assert.rejects(
    () => runPreStep(sid, { turn: 2, step: REPEAT_TOOL_CYCLE_PAUSE + 1 }),
    err => err instanceof LlmError && err.code === 'TURN_PAUSED_LOOP',
    '2-step alternating tool cycle must trigger TURN_PAUSED_LOOP',
  )

  // Repeated failing `run_code` programs (with no sub-calls) must also pause without counting as workToolCount.
  await emit(sid, { type: 'turn/start', data: { turn: 3 } })
  for (let step = 1; step <= CONSECUTIVE_TOOL_ERROR_PAUSE; step += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `ptc-${step}`, name: 'run_code', arguments: `{"code":"bad(${step})"}` } })
    await emit(sid, toolResultEvent(`ptc-${step}`, { isError: true, turn: 3, step }))
    if (step < CONSECUTIVE_TOOL_ERROR_PAUSE) {
      await runPreStep(sid, { turn: 3, step: step + 1 })
    }
  }
  assert.equal(rt.live.get(sid).workToolCount, 0, 'failing run_code must not count as workToolCount')
  await assert.rejects(
    () => runPreStep(sid, { turn: 3, step: CONSECUTIVE_TOOL_ERROR_PAUSE + 1 }),
    err => err instanceof LlmError && err.code === 'TURN_PAUSED_LOOP',
    'repeated failing run_code programs must trigger TURN_PAUSED_LOOP',
  )

  // A single `run_code` step executing many identical `tool/ptc-dispatch` sub-calls must NOT
  // trigger cross-step TURN_PAUSED_LOOP; repeating identical top-level `run_code` across steps DOES.
  await emit(sid, { type: 'turn/start', data: { turn: 4 } })
  await emit(sid, { type: 'tool/call', data: { callId: 'ptc-batch', name: 'run_code', arguments: '{"code":"for (let i=0;i<14;i++) scroll()"}' } })
  for (let i = 1; i <= REPEAT_TOOL_CALL_PAUSE + 2; i += 1) {
    await emit(sid, { type: 'tool/ptc-dispatch-start', data: { subCallId: `sub-${i}`, name: 'scroll', arguments: { deltaY: 200 } } })
    await emit(sid, { type: 'tool/ptc-dispatch', data: { subCallId: `sub-${i}`, ok: true } })
  }
  await emit(sid, toolResultEvent('ptc-batch', { isError: false, turn: 4, step: 1 }))
  await runPreStep(sid, { turn: 4, step: 2 })

  // Long tool arguments (>2000 chars) differing only past char 2000 must not collide.
  const prefix = 'x'.repeat(2100)
  for (let i = 1; i <= REPEAT_TOOL_CALL_PAUSE + 1; i += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `long-${i}`, name: 'write_file', arguments: JSON.stringify({ content: `${prefix}-${i}` }) } })
    await emit(sid, toolResultEvent(`long-${i}`, { isError: false, turn: 4, step: i + 2 }))
    await runPreStep(sid, { turn: 4, step: i + 3 })
  }

  // Carried runaway guard must survive an automatic handoff message with `role: 'continue', handoff: true`.
  const nextPart = `${sid}-part2`
  rt.chatOwners.set(nextPart, botId)
  rt.carryRunawayGuard(sid, nextPart)
  for (let i = 1; i <= REPEAT_TOOL_CALL_PAUSE; i += 1) {
    await emit(nextPart, { type: 'tool/call', data: { callId: `carry-${i}`, name: 'read_file', arguments: '{"path":"same.txt"}' } })
    await emit(nextPart, toolResultEvent(`carry-${i}`, { isError: false, turn: 5, step: i }))
    if (i < REPEAT_TOOL_CALL_PAUSE) await runPreStep(nextPart, { turn: 5, step: i + 1 })
  }
  await emit(nextPart, { type: 'user/message', data: { source: { kind: 'ds-bot', role: 'continue', handoff: true } } })
  await assert.rejects(
    () => runPreStep(nextPart, { turn: 5, step: REPEAT_TOOL_CALL_PAUSE + 1 }),
    err => err instanceof LlmError && err.code === 'TURN_PAUSED_LOOP',
    'handoff user/message carrying continue role must not reset runaway guard',
  )
})

test('failed work tool calls do not mark workToolCount; succeeded real tool/result calls do', async (t) => {
  const { rt, call, emit } = createBotHarness(t)
  const botId = (await call('state', {})).value.mainBotId
  const sid = rt.chatOf(botId)

  await emit(sid, { type: 'turn/start', data: { turn: 1 } })
  await emit(sid, { type: 'tool/call', data: { callId: 'fail-bash', name: 'bash', arguments: '{"command":"false"}' } })
  assert.equal(rt.live.get(sid).workToolCount, 0, 'tool/call alone must not increment workToolCount before result')
  await emit(sid, toolResultEvent('fail-bash', { isError: true }))
  assert.equal(rt.live.get(sid).workToolCount, 0, 'errored tool/result must not increment workToolCount')

  await emit(sid, { type: 'tool/call', data: { callId: 'ok-bash', name: 'bash', arguments: '{"command":"true"}' } })
  await emit(sid, toolResultEvent('ok-bash', { isError: false }))
  assert.equal(rt.live.get(sid).workToolCount, 1, 'successful work tool/result must increment workToolCount')
})

test('retryPolicy.mode=always short-circuits fatal codes, isolates MALFORMED_RESPONSE retries, and caps transient + auxiliary retries', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const alwaysPolicy = { ...resolveRetryPolicy({ mode: 'always' }, 'mock'), initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 }
  ctx.plugin(llmRetry)
  installModels({ ctx, state: { bots: {} }, isBotSession: () => true, warn() {} })
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(SessionId('retry-always'), { provider: 'mock', model: 'mock' })
  const signal = new AbortController().signal

  for (const fatalCode of ['QUOTA', 'AUTH', 'LOCAL_AGENT_SESSION_LOST', 'IMAGE_OFFLOAD_REQUIRED', 'INVALID_REQUEST']) {
    const res = await ctx.waterfall('agent/request-error', {
      agent,
      turn: 1,
      step: 1,
      signal,
      provider: 'mock',
      retryPolicy: alwaysPolicy,
      failure: { code: fatalCode, message: `fatal ${fatalCode}` },
    }, () => undefined)
    assert.equal(res, undefined, `fatal ${fatalCode} under mode=always must not retry`)
  }

  let retried = 0
  for (let i = 0; i < ALWAYS_RETRY_MAX + 5; i += 1) {
    const decision = await ctx.waterfall('agent/request-error', {
      agent,
      turn: 1,
      step: 2,
      signal,
      provider: 'mock',
      retryPolicy: alwaysPolicy,
      failure: { code: 'SERVER', message: 'upstream 500' },
    }, () => undefined)
    if (decision?.kind === 'retry') retried += 1
    else break
  }
  assert.equal(retried, ALWAYS_RETRY_MAX, `transient errors under mode=always must cap at ${ALWAYS_RETRY_MAX}`)

  // On the SAME step after SERVER retries exhausted, MALFORMED_RESPONSE still gets its own
  // independent 2-retry budget and never loops infinitely.
  let malformedRetried = 0
  for (let i = 0; i < 5; i += 1) {
    const decision = await ctx.waterfall('agent/request-error', {
      agent,
      turn: 1,
      step: 2,
      signal,
      provider: 'mock',
      retryPolicy: alwaysPolicy,
      failure: { code: 'MALFORMED_RESPONSE', message: 'Tool call "bash" had invalid JSON' },
    }, () => undefined)
    if (decision?.kind === 'retry') malformedRetried += 1
    else break
  }
  assert.equal(malformedRetried, 2, 'MALFORMED_RESPONSE under mode=always keeps its own independent 2-retry cap')

  // Gemini PI_AI_ERROR malformed stop on a fresh step after SERVER retries exhausted also gets the 2-retry malformed cap.
  let geminiRetried = 0
  for (let i = 0; i < 5; i += 1) {
    const decision = await ctx.waterfall('agent/request-error', {
      agent,
      turn: 1,
      step: 3,
      signal,
      provider: 'mock',
      retryPolicy: alwaysPolicy,
      failure: { code: 'PI_AI_ERROR', message: 'Provider stopped with: MALFORMED_FUNCTION_CALL' },
    }, () => undefined)
    if (decision?.kind === 'retry') geminiRetried += 1
    else break
  }
  assert.equal(geminiRetried, 2, 'Gemini PI_AI_ERROR malformed stop under mode=always must cap at 2 malformed retries')

  // Auxiliary stream helper `assembleLlmStream` must also cap retries under mode=always.
  let streamAttempts = 0
  const fakeLlmCtx = {
    get: name => (name === 'llm' ? {
      providerRetryPolicy: () => alwaysPolicy,
      stream: async function* () {
        streamAttempts += 1
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'socket hangup' } } }
      },
    } : undefined),
  }
  const assembler = await assembleLlmStream(fakeLlmCtx, { provider: 'mock', model: 'mock', messages: [] }, {
    backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
    random: () => 0.5,
  })
  assert.equal(assembler.finish.kind, 'error')
  assert.equal(streamAttempts, ALWAYS_AUX_RETRY_MAX + 1, `assembleLlmStream under mode=always must stop after ${ALWAYS_AUX_RETRY_MAX} retries`)
})

test('reworkGoal auto-pauses after GOAL_STAGE_REWORK_LIMIT reworks, refuses Bot self-resume, and resets on user resume', () => {
  const room = { id: 'r1', name: 'Team', members: ['b1', 'b2'], admin: 'b1' }
  const members = { Alice: { id: 'b1', name: 'Alice' }, Bob: { id: 'b2', name: 'Bob' } }
  const memberOf = name => members[name]
  const memberNames = Object.keys(members)
  const created = startGoal(room, {
    title: 'Ship fix',
    objective: 'Fix all bugs',
    acceptance: 'Tests pass',
    stages: [{ title: 'Implement', acceptance: 'Green', tasks: [{ bot: 'Bob', task: 'Fix bug' }] }],
  }, 'b1', memberOf, memberNames)
  assert.equal(created.error, undefined)

  for (let i = 1; i < GOAL_STAGE_REWORK_LIMIT; i += 1) {
    const res = reworkGoal(room, { reason: `Try ${i}` }, 'b1', memberOf, memberNames)
    assert.equal(res.error, undefined)
    assert.equal(res.autoPaused, undefined)
    assert.equal(room.goal.status, 'active')
  }
  const paused = reworkGoal(room, { reason: 'Still broken' }, 'b1', memberOf, memberNames)
  assert.equal(paused.autoPaused, true)
  assert.equal(room.goal.status, 'paused')
  assert.equal(room.goal.pausedBy, 'system')
  assert.equal(paused.reply.event, 'pause')

  // A Bot must NOT be able to bypass the system auto-pause via group_goal resume.
  const botResume = resumeGoal(room, 'b1')
  assert.match(botResume.error ?? '', /must be resumed by the user/i)
  assert.equal(room.goal.status, 'paused')

  // User resume lifts the pause and resets reworksSinceResume.
  const resumed = resumeGoal(room, 'user')
  assert.equal(resumed.error, undefined)
  assert.equal(room.goal.status, 'active')
  assert.equal(room.goal.stages[0].reworksSinceResume, 0)

  const afterResume = reworkGoal(room, { reason: 'Fresh rework after user resume' }, 'b1', memberOf, memberNames)
  assert.equal(afterResume.autoPaused, undefined)
  assert.equal(room.goal.status, 'active')
})

test('weixin adapter preserves non-empty sync_buf over empty get_updates_buf and distinguishes duplicate same-batch messages', async () => {
  const received = []
  let pollCount = 0
  let runtime = {}
  const adapter = weixinPlatform.connect(
    { token: 'tok', base: 'https://ilinkai.weixin.qq.com/' },
    {
      runtime: {
        get: () => runtime,
        set: patch => { runtime = { ...runtime, ...patch } },
      },
      config: { pollRetryMs: 1, startRetryDelaysMs: [1] },
      fetch: async (url) => {
        if (String(url).includes('getupdates')) {
          pollCount += 1
          if (pollCount === 1) {
            return new Response(JSON.stringify({
              ret: 0,
              get_updates_buf: '',
              sync_buf: 'cursor-from-sync-buf',
              msgs: [
                { from_user_id: 'u-1', item_list: [{ type: 1, text_item: { text: '1' } }] },
                { from_user_id: 'u-1', item_list: [{ type: 1, text_item: { text: '1' } }] },
              ],
            }), { status: 200, headers: { 'content-type': 'application/json' } })
          }
          if (pollCount === 2) {
            // Empty get_updates_buf on an idle poll must NOT wipe the persisted cursor.
            return new Response(JSON.stringify({ ret: 0, get_updates_buf: '', msgs: [] }), { status: 200 })
          }
          await new Promise(resolve => setTimeout(resolve, 200))
          return new Response(JSON.stringify({ ret: 0, msgs: [] }), { status: 200 })
        }
        return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
      },
      log: { warn() {} },
    },
    {
      onMessage: async msg => { received.push(msg) },
      onStatus() {},
    },
  )
  await adapter.start?.()
  for (let i = 0; i < 40 && pollCount < 2; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  await adapter.stop?.()
  assert.equal(received.length, 2)
  assert.match(received[0].messageId, /^wx:[0-9a-f]{24}$/)
  assert.match(received[1].messageId, /^wx:[0-9a-f]{24}$/)
  assert.notEqual(received[0].messageId, received[1].messageId, 'two identical messages in the same batch must get distinct fallback IDs')
  assert.equal(runtime.cursor, 'cursor-from-sync-buf', 'non-empty sync_buf wins over empty get_updates_buf and is not wiped by later empty responses')
})

test('turn-error renders dedicated copy for TURN_PAUSED_LOOP and TURN_PAUSED_SWITCH_LIMIT', () => {
  const loopText = failureText('TURN_PAUSED_LOOP', { name: 'Chief', provider: 'DeepSeek' })
  const switchText = failureText('TURN_PAUSED_SWITCH_LIMIT', { name: 'Chief', provider: 'DeepSeek' })
  assert.match(loopText, /Chief/)
  assert.match(loopText, /Continue/)
  assert.match(switchText, /Chief/)
  assert.match(switchText, /Continue/)
})

test('wakeFailedTurnInbox does not auto-wake queued messages after paused, blocking, or overflow failures', async (t) => {
  const { ctx, rt, call } = createBotHarness(t)
  const botId = (await call('state', {})).value.mainBotId
  const sid = rt.chatOf(botId)

  for (const [code, shouldWake] of [
    ['TURN_PAUSED_LOOP', false],
    ['TURN_PAUSED_SWITCH_LIMIT', false],
    ['QUOTA', false],
    ['AUTH', false],
    ['LOCAL_AGENT_SESSION_LOST', false],
    ['CONTEXT_WINDOW_EXCEEDED', false],
    ['TRANSPORT', true],
  ]) {
    const endEvent = { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code, message: 'err' } } } }
    const queuedMsg = { id: `m-${code}`, role: 'user', content: [{ type: 'text', text: 'queued' }], source: { kind: 'user' } }
    const sent = []
    const agent = {
      id: sid,
      status: 'idle',
      session: { id: sid, seq: 1, eventAt: seq => (seq === 0 ? endEvent : undefined) },
      inbox: {
        nextTurn: [queuedMsg],
        nextStep: [],
        remove(id) {
          const i = this.nextTurn.findIndex(m => m.id === id)
          if (i === -1) return false
          this.nextTurn.splice(i, 1)
          return true
        },
      },
      send(msg, target, wake) { sent.push({ msg, target, wake }) },
    }
    for (const listener of ctx.listeners.get('agent/status') ?? []) {
      await listener({ agent, status: 'idle' })
    }
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(sent.length > 0, shouldWake, `code=${code} expected wake=${shouldWake}`)
  }
})

// A completed or failed turn end with the minimal durable event shape.
const turnEndEvent = (turn, kind = 'completed', error) => ({
  type: 'turn/end',
  data: { turn, reason: kind === 'error' ? { kind, error } : { kind } },
})

// assert.rejects resolves to undefined; this both requires the pause and returns it.
const pauseErrorOf = async (promise) => {
  try {
    await promise
  } catch (error) {
    assert.ok(error instanceof LlmError && error.code === 'TURN_PAUSED_LOOP', `expected TURN_PAUSED_LOOP, got ${error}`)
    return error
  }
  assert.fail('expected the step to pause with TURN_PAUSED_LOOP')
}

test('#3003: user-driven refusals, aborts and host self-heals are neutral for the consecutive-error streak', async (t) => {
  const { rt, call, emit, runPreStep } = createBotHarness(t)
  const botId = (await call('state', {})).value.mainBotId
  const sid = rt.chatOf(botId)

  await emit(sid, { type: 'turn/start', data: { turn: 1 } })
  const guardedErrorCodes = [
    'CUA_USER_DENIED', // the user did not allow the app (computer/index.js envelope)
    'CUA_SESSION_RESTARTED', // the host restarted the driver session itself
    'APPROVAL_REJECTED', // the user rejected the approval card
    'APPROVAL_CANCELLED', // the approval card was cancelled
    'ABORTED', // the call died mid-flight (user Stop / revoke)
    'ABORTED_BEFORE_DISPATCH', // the call never started
  ]
  let step = 1
  // More steps of pure excluded outcomes than the pause threshold: never a pause.
  for (let round = 0; round < 2; round += 1) {
    for (const code of guardedErrorCodes) {
      const callId = `excl-${round}-${code}`
      await emit(sid, { type: 'tool/call', data: { callId, name: 'cua', arguments: JSON.stringify({ method: 'click', n: `${round}-${code}` }) } })
      await emit(sid, toolResultEvent(callId, { isError: true, turn: 1, step, error: { name: 'TestError', code } }))
      await runPreStep(sid, { turn: 1, step: step + 1 })
      step += 1
    }
  }

  // Excluded outcomes interleaved with real errors neither count nor reset the streak.
  await emit(sid, { type: 'tool/call', data: { callId: 'mix-e1', name: 'bash', arguments: '{"command":"bad-1"}' } })
  await emit(sid, toolResultEvent('mix-e1', { isError: true, turn: 1, step, text: 'Error: no such file or directory' }))
  await runPreStep(sid, { turn: 1, step: step + 1 })
  step += 1
  await emit(sid, { type: 'tool/call', data: { callId: 'mix-e2', name: 'bash', arguments: '{"command":"bad-2"}' } })
  await emit(sid, toolResultEvent('mix-e2', { isError: true, turn: 1, step, text: 'Error: no such file or directory' }))
  await runPreStep(sid, { turn: 1, step: step + 1 })
  step += 1
  await emit(sid, { type: 'tool/call', data: { callId: 'mix-x1', name: 'cua', arguments: '{"method":"click","n":"mix"}' } })
  await emit(sid, toolResultEvent('mix-x1', { isError: true, turn: 1, step, error: { name: 'ComputerUseDenied', code: 'CUA_USER_DENIED' } }))
  await runPreStep(sid, { turn: 1, step: step + 1 })
  step += 1
  // The neutral step did not reset the streak: six more real errors pause at exactly 8.
  for (let i = 3; i <= 8; i += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `mix-e${i}`, name: 'bash', arguments: `{"command":"bad-${i}"}` } })
    await emit(sid, toolResultEvent(`mix-e${i}`, { isError: true, turn: 1, step, text: 'Error: no such file or directory' }))
    if (i < 8) await runPreStep(sid, { turn: 1, step: step + 1 })
    step += 1
  }
  const paused = await pauseErrorOf(runPreStep(sid, { turn: 1, step: step + 1 }))
  assert.match(paused.message, /8 consecutive tool-error steps/)
  assert.match(paused.message, /"bash"/)
  assert.match(paused.message, /most recently: no such file or directory/)
  assert.doesNotMatch(paused.message, /Error: Error/, 'the concise reason strips the Error: prefix once')
})

test('#3003: distinct user refusals never error-pause, but identical refusals still hit the repeat guard', async (t) => {
  const { rt, call, emit, runPreStep } = createBotHarness(t)
  const botId = (await call('state', {})).value.mainBotId
  const sid = rt.chatOf(botId)

  await emit(sid, { type: 'turn/start', data: { turn: 1 } })
  // 3x the error threshold of distinct-arg refusals: no TURN_PAUSED_LOOP, no pause at all.
  for (let i = 1; i <= CONSECUTIVE_TOOL_ERROR_PAUSE * 3; i += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `deny-${i}`, name: 'cua', arguments: `{"method":"click","x":${i}}` } })
    await emit(sid, toolResultEvent(`deny-${i}`, { isError: true, turn: 1, step: i, error: { name: 'ComputerUseDenied', code: 'CUA_USER_DENIED' } }))
    await runPreStep(sid, { turn: 1, step: i + 1 })
  }

  // The same refusal with identical arguments is a real loop and still pauses by signature.
  for (let i = 1; i <= REPEAT_TOOL_CALL_PAUSE; i += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `same-deny-${i}`, name: 'cua', arguments: '{"method":"click","x":1}' } })
    await emit(sid, toolResultEvent(`same-deny-${i}`, { isError: true, turn: 2, step: i, error: { name: 'ComputerUseDenied', code: 'CUA_USER_DENIED' } }))
    if (i < REPEAT_TOOL_CALL_PAUSE) await runPreStep(sid, { turn: 2, step: i + 1 })
  }
  const paused = await pauseErrorOf(runPreStep(sid, { turn: 2, step: REPEAT_TOOL_CALL_PAUSE + 1 }))
  assert.match(paused.message, /"cua" 12 times in a row with identical arguments/)

  // run_code top-level results honor the same exclusion for step counting.
  await emit(sid, { type: 'turn/start', data: { turn: 3 } })
  for (let i = 1; i <= CONSECUTIVE_TOOL_ERROR_PAUSE + 2; i += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `ptc-excl-${i}`, name: 'run_code', arguments: `{"code":"call(${i})"}` } })
    await emit(sid, toolResultEvent(`ptc-excl-${i}`, { isError: true, turn: 3, step: i, error: { name: 'ComputerUseSessionRestarted', code: 'CUA_SESSION_RESTARTED' } }))
    await runPreStep(sid, { turn: 3, step: i + 1 })
  }
})

test('#3003: separate human turns calling the same tool are not falsely paused', async (t) => {
  const { rt, call, emit, runPreStep } = createBotHarness(t)
  const botId = (await call('state', {})).value.mainBotId
  const sid = rt.chatOf(botId)

  // Each turn ends completed (clearing the guard) and the next starts with a fresh user
  // message — the guard must never accumulate identical calls across such turns.
  for (let turn = 1; turn <= 4; turn += 1) {
    await emit(sid, { type: 'user/message', data: { source: { kind: 'user' } } })
    await emit(sid, { type: 'turn/start', data: { turn } })
    for (let i = 1; i <= REPEAT_TOOL_CALL_PAUSE / 2; i += 1) {
      await emit(sid, { type: 'tool/call', data: { callId: `check-${turn}-${i}`, name: 'read_file', arguments: '{"path":"status.txt"}' } })
      await emit(sid, toolResultEvent(`check-${turn}-${i}`, { isError: false, turn, step: i }))
      await runPreStep(sid, { turn, step: i + 1 })
    }
    await emit(sid, turnEndEvent(turn))
  }

  // Even without the fresh user message, a completed turn end alone resets the streak:
  // more identical successful calls in the next turn never reach the repeat threshold.
  await emit(sid, { type: 'turn/start', data: { turn: 5 } })
  for (let i = 1; i <= REPEAT_TOOL_CALL_PAUSE / 2; i += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `end-${i}`, name: 'read_file', arguments: '{"path":"endless.txt"}' } })
    await emit(sid, toolResultEvent(`end-${i}`, { isError: false, turn: 5, step: i }))
    await runPreStep(sid, { turn: 5, step: i + 1 })
  }
  await emit(sid, turnEndEvent(5))
  await emit(sid, { type: 'turn/start', data: { turn: 6 } })
  for (let i = 1; i <= REPEAT_TOOL_CALL_PAUSE / 2; i += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `end2-${i}`, name: 'read_file', arguments: '{"path":"endless.txt"}' } })
    await emit(sid, toolResultEvent(`end2-${i}`, { isError: false, turn: 6, step: i }))
    await runPreStep(sid, { turn: 6, step: i + 1 })
  }

  // A turn that fails without pausing keeps its guard until fresh input: a fresh user
  // message clears it on its own, even when nothing completed.
  await emit(sid, turnEndEvent(6, 'error', { code: 'TRANSPORT', message: 'socket hangup' }))
  await emit(sid, { type: 'turn/start', data: { turn: 7 } })
  for (let i = 1; i <= REPEAT_TOOL_CALL_PAUSE - 2; i += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `pre-${i}`, name: 'read_file', arguments: '{"path":"fresh.txt"}' } })
    await emit(sid, toolResultEvent(`pre-${i}`, { isError: false, turn: 7, step: i }))
    await runPreStep(sid, { turn: 7, step: i + 1 })
  }
  await emit(sid, turnEndEvent(7, 'error', { code: 'TRANSPORT', message: 'socket hangup' }))
  await emit(sid, { type: 'user/message', data: { source: { kind: 'user' } } })
  await emit(sid, { type: 'turn/start', data: { turn: 8 } })
  for (let i = 1; i <= REPEAT_TOOL_CALL_PAUSE / 2; i += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `post-${i}`, name: 'read_file', arguments: '{"path":"fresh.txt"}' } })
    await emit(sid, toolResultEvent(`post-${i}`, { isError: false, turn: 8, step: i }))
    await runPreStep(sid, { turn: 8, step: i + 1 })
  }
})

test('#3003: Continue after a repeat-pause names the repeated call; fallback stays generic', async (t) => {
  const { rt, call, emit, runPreStep, delivered } = createBotHarness(t)
  const botId = (await call('state', {})).value.mainBotId
  const sid = rt.chatOf(botId)

  await emit(sid, { type: 'turn/start', data: { turn: 1 } })
  for (let i = 1; i <= REPEAT_TOOL_CALL_PAUSE; i += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `loop-${i}`, name: 'read_file', arguments: '{"path":"a.txt"}' } })
    await emit(sid, toolResultEvent(`loop-${i}`, { isError: false, turn: 1, step: i }))
    if (i < REPEAT_TOOL_CALL_PAUSE) await runPreStep(sid, { turn: 1, step: i + 1 })
  }
  await assert.rejects(
    () => runPreStep(sid, { turn: 1, step: REPEAT_TOOL_CALL_PAUSE + 1 }),
    err => err instanceof LlmError && err.code === 'TURN_PAUSED_LOOP',
  )

  const bot = rt.botOf(botId)
  bot.failures = { [sid]: { turn: 1, code: 'TURN_PAUSED_LOOP', message: 'paused' } }
  rt.live.get(sid).turn = undefined
  await rt.resumeBot(bot)
  assert.equal(delivered.length, 1)
  const continued = delivered[0].message.content[0].text
  assert.match(continued, /"read_file" was called 12 times in a row with identical arguments/)
  assert.match(continued, /Do not repeat that approach/)
  assert.match(continued, /explain to the user what is blocking you/)

  // Without a pause note (cleared guard, or the switch-limit pause) the text stays generic.
  delivered.length = 0
  await rt.resumeBot(bot)
  assert.equal(delivered.length, 1)
  const fallback = delivered[0].message.content[0].text
  assert.match(fallback, /automatically paused/)
  assert.match(fallback, /Re-evaluate your approach before repeating the same tool calls/)
  assert.doesNotMatch(fallback, /"read_file" was called/)

  // A loop-pause note never steers the resume of a different pause kind.
  bot.failures = { [sid]: { turn: 1, code: 'TURN_PAUSED_SWITCH_LIMIT', message: 'paused' } }
  delivered.length = 0
  for (let i = 1; i <= REPEAT_TOOL_CALL_PAUSE; i += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `loop1x-${i}`, name: 'read_file', arguments: '{"path":"x.txt"}' } })
    await emit(sid, toolResultEvent(`loop1x-${i}`, { isError: false, turn: 1, step: i }))
    if (i < REPEAT_TOOL_CALL_PAUSE) await runPreStep(sid, { turn: 1, step: i + 1 })
  }
  await assert.rejects(
    () => runPreStep(sid, { turn: 1, step: REPEAT_TOOL_CALL_PAUSE + 1 }),
    err => err instanceof LlmError && err.code === 'TURN_PAUSED_LOOP',
  )
  rt.live.get(sid).turn = undefined
  await rt.resumeBot(bot)
  assert.equal(delivered.length, 1)
  assert.match(delivered[0].message.content[0].text, /Re-evaluate your approach before repeating the same tool calls/, 'a switch-limit resume ignores the loop pause note')
  assert.doesNotMatch(delivered[0].message.content[0].text, /x\.txt|"read_file" was called/)

  // A fresh user message discards a stale pause note with the whole guard.
  for (let i = 1; i <= REPEAT_TOOL_CALL_PAUSE; i += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `loop2-${i}`, name: 'read_file', arguments: '{"path":"b.txt"}' } })
    await emit(sid, toolResultEvent(`loop2-${i}`, { isError: false, turn: 2, step: i }))
    if (i < REPEAT_TOOL_CALL_PAUSE) await runPreStep(sid, { turn: 2, step: i + 1 })
  }
  await assert.rejects(
    () => runPreStep(sid, { turn: 2, step: REPEAT_TOOL_CALL_PAUSE + 1 }),
    err => err instanceof LlmError && err.code === 'TURN_PAUSED_LOOP',
  )
  await emit(sid, { type: 'user/message', data: { source: { kind: 'user' } } })
  delivered.length = 0
  bot.failures = { [sid]: { turn: 2, code: 'TURN_PAUSED_LOOP', message: 'paused' } }
  rt.live.get(sid).turn = undefined
  await rt.resumeBot(bot)
  assert.equal(delivered.length, 1)
  assert.match(delivered[0].message.content[0].text, /Re-evaluate your approach before repeating the same tool calls/)
})

test('#3003: release and part-switch handoff discard or carry the pause note cleanly', async (t) => {
  const { rt, call, emit, runPreStep, delivered } = createBotHarness(t)
  const botId = (await call('state', {})).value.mainBotId
  const sid = rt.chatOf(botId)

  // A pause carried across an automatic part switch keeps its note for the resume.
  await emit(sid, { type: 'turn/start', data: { turn: 1 } })
  for (let i = 1; i <= CONSECUTIVE_TOOL_ERROR_PAUSE; i += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `carry-err-${i}`, name: 'bash', arguments: `{"command":"carried-${i}"}` } })
    await emit(sid, toolResultEvent(`carry-err-${i}`, { isError: true, turn: 1, step: i, text: `Error: carried failure ${i}` }))
    if (i < CONSECUTIVE_TOOL_ERROR_PAUSE) await runPreStep(sid, { turn: 1, step: i + 1 })
  }
  await assert.rejects(
    () => runPreStep(sid, { turn: 1, step: CONSECUTIVE_TOOL_ERROR_PAUSE + 1 }),
    err => err instanceof LlmError && err.code === 'TURN_PAUSED_LOOP',
  )
  const nextPart = `${sid}-switched`
  rt.chatOwners.set(nextPart, botId)
  rt.carryRunawayGuard(sid, nextPart)
  rt.chatOwners.delete(sid)
  rt.chatOwners.set(nextPart, botId)

  const bot = rt.botOf(botId)
  bot.sessionId = nextPart
  bot.failures = { [nextPart]: { turn: 1, code: 'TURN_PAUSED_LOOP', message: 'paused' } }
  rt.liveOf(nextPart).turn = undefined
  await rt.resumeBot(bot)
  assert.equal(delivered.length, 1)
  assert.match(delivered[0].message.content[0].text, /carried failure/, 'the pause note must survive the automatic part switch')

  // Releasing the session forgets the guard: a later Continue falls back to generic text.
  for (let i = 1; i <= CONSECUTIVE_TOOL_ERROR_PAUSE; i += 1) {
    await emit(nextPart, { type: 'tool/call', data: { callId: `gone-err-${i}`, name: 'bash', arguments: `{"command":"gone-${i}"}` } })
    await emit(nextPart, toolResultEvent(`gone-err-${i}`, { isError: true, turn: 2, step: i, text: `Error: gone failure ${i}` }))
    if (i < CONSECUTIVE_TOOL_ERROR_PAUSE) await runPreStep(nextPart, { turn: 2, step: i + 1 })
  }
  await assert.rejects(
    () => runPreStep(nextPart, { turn: 2, step: CONSECUTIVE_TOOL_ERROR_PAUSE + 1 }),
    err => err instanceof LlmError && err.code === 'TURN_PAUSED_LOOP',
  )
  rt.forgetSessionTurn(nextPart)
  delivered.length = 0
  bot.failures = { [nextPart]: { turn: 2, code: 'TURN_PAUSED_LOOP', message: 'paused' } }
  rt.liveOf(nextPart).turn = undefined
  await rt.resumeBot(bot)
  assert.equal(delivered.length, 1)
  assert.match(delivered[0].message.content[0].text, /Re-evaluate your approach before repeating the same tool calls/)
  assert.doesNotMatch(delivered[0].message.content[0].text, /gone failure/)
})

test('#3003: a run_code CODE_RUN_FAILED echoing child user refusals stays neutral; a real child error still counts', async (t) => {
  const { rt, call, emit, runPreStep } = createBotHarness(t)
  const botId = (await call('state', {})).value.mainBotId
  const sid = rt.chatOf(botId)

  // Real contract (@deepseek-ai/dsh-tool-executor-ptc): a child refusal inside the
  // script is thrown back into it, so the outer run_code tool/result then fails with
  // code CODE_RUN_FAILED. The refusal was the user's decision, not the program's
  // failure: the outer result must stay neutral like its child.
  await emit(sid, { type: 'turn/start', data: { turn: 1 } })
  for (let i = 1; i <= CONSECUTIVE_TOOL_ERROR_PAUSE + 2; i += 1) {
    const callId = `ptc-echo-${i}`
    await emit(sid, { type: 'tool/call', data: { callId, name: 'run_code', arguments: `{"code":"echo(${i})"}` } })
    await emit(sid, { type: 'tool/ptc-dispatch-start', data: { rootCallId: callId, parentCallId: callId, subCallId: `echo-sub-${i}`, name: 'cua', arguments: { method: 'click' } } })
    await emit(sid, ptcDispatchEvent({
      parentCallId: callId, subCallId: `echo-sub-${i}`, isError: true,
      error: { name: 'ComputerUseDenied', code: 'CUA_USER_DENIED' },
      text: 'Error: The user did not allow Chief to use Notes.',
    }))
    await emit(sid, toolResultEvent(callId, {
      isError: true, turn: 1, step: i,
      error: { name: 'HarnessError', code: 'CODE_RUN_FAILED' },
      text: 'Error: code run failed (error): The user did not allow Chief to use Notes. Do not retry or use another tool to bypass this decision.',
    }))
    await runPreStep(sid, { turn: 1, step: i + 1 })
  }
  // Two real errors after the neutral echo steps land on a fresh streak of 2, never
  // on a streak the echoes would have built: the preStep after them must not pause.
  for (const i of [1, 2]) {
    await emit(sid, { type: 'tool/call', data: { callId: `echo-proof-${i}`, name: 'bash', arguments: `{"command":"proof-${i}"}` } })
    await emit(sid, toolResultEvent(`echo-proof-${i}`, { isError: true, turn: 1, step: 100 + i }))
    await runPreStep(sid, { turn: 1, step: 101 + i })
  }

  // A real child failure makes the outer CODE_RUN_FAILED a real error step even when
  // the last failing child was a neutral refusal: the script genuinely broke. The
  // completed turn end clears the proof streak so the count below starts fresh.
  await emit(sid, turnEndEvent(1))
  await emit(sid, { type: 'turn/start', data: { turn: 2 } })
  for (let i = 1; i <= CONSECUTIVE_TOOL_ERROR_PAUSE; i += 1) {
    const callId = `ptc-real-${i}`
    await emit(sid, { type: 'tool/call', data: { callId, name: 'run_code', arguments: `{"code":"real(${i})"}` } })
    await emit(sid, { type: 'tool/ptc-dispatch-start', data: { rootCallId: callId, parentCallId: callId, subCallId: `real-sub-a-${i}`, name: 'bash', arguments: { command: `bad-${i}` } } })
    await emit(sid, ptcDispatchEvent({ parentCallId: callId, subCallId: `real-sub-a-${i}`, name: 'bash', isError: true, text: 'Error: child exploded' }))
    await emit(sid, { type: 'tool/ptc-dispatch-start', data: { rootCallId: callId, parentCallId: callId, subCallId: `real-sub-b-${i}`, name: 'cua', arguments: { method: 'click' } } })
    await emit(sid, ptcDispatchEvent({
      parentCallId: callId, subCallId: `real-sub-b-${i}`, isError: true,
      error: { name: 'ComputerUseDenied', code: 'CUA_USER_DENIED' },
      text: 'Error: The user did not allow Chief to use Notes.',
    }))
    await emit(sid, toolResultEvent(callId, {
      isError: true, turn: 2, step: i,
      error: { name: 'HarnessError', code: 'CODE_RUN_FAILED' },
      text: 'Error: code run failed (error): child exploded',
    }))
    if (i < CONSECUTIVE_TOOL_ERROR_PAUSE) await runPreStep(sid, { turn: 2, step: i + 1 })
  }
  const paused = await pauseErrorOf(runPreStep(sid, { turn: 2, step: CONSECUTIVE_TOOL_ERROR_PAUSE + 1 }))
  assert.match(paused.message, /8 consecutive tool-error steps/)
  assert.match(paused.message, /"run_code"/, 'the outer run_code failure counts as an error of its own step')
  assert.match(paused.message, /code run failed/, 'the pause note carries the program failure, not only the child refusal')
})

test('#3003: a mixed step with any real failure counts; a success mixed with an excluded refusal resets the streak', async (t) => {
  const { rt, call, emit, runPreStep } = createBotHarness(t)
  const botId = (await call('state', {})).value.mainBotId
  const sid = rt.chatOf(botId)
  const deny = { name: 'ComputerUseDenied', code: 'CUA_USER_DENIED' }

  await emit(sid, { type: 'turn/start', data: { turn: 1 } })
  // Build a streak of 7 pure error steps.
  for (let i = 1; i <= CONSECUTIVE_TOOL_ERROR_PAUSE - 1; i += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `streak-${i}`, name: 'bash', arguments: `{"command":"streak-${i}"}` } })
    await emit(sid, toolResultEvent(`streak-${i}`, { isError: true, turn: 1, step: i }))
    await runPreStep(sid, { turn: 1, step: i + 1 })
  }
  // Step 8 holds one real error and one user refusal: still an all-error step,
  // because the refusal is neutral and never dilutes the count either way.
  await emit(sid, { type: 'tool/call', data: { callId: 'mixed-err', name: 'bash', arguments: '{"command":"mixed-err"}' } })
  await emit(sid, toolResultEvent('mixed-err', { isError: true, turn: 1, step: 8 }))
  await emit(sid, { type: 'tool/call', data: { callId: 'mixed-deny', name: 'cua', arguments: '{"method":"click","x":8}' } })
  await emit(sid, toolResultEvent('mixed-deny', { isError: true, turn: 1, step: 8, error: deny }))
  const paused = await pauseErrorOf(runPreStep(sid, { turn: 1, step: 9 }))
  assert.match(paused.message, /8 consecutive tool-error steps/, 'a refusal mixed into an error step must not dilute it')

  // Rebuild a streak of 7, then break it with a step holding one success and one
  // refusal: the success makes it a real non-error step and the streak resets.
  for (let i = 1; i <= CONSECUTIVE_TOOL_ERROR_PAUSE - 1; i += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `rebuild-${i}`, name: 'bash', arguments: `{"command":"rebuild-${i}"}` } })
    await emit(sid, toolResultEvent(`rebuild-${i}`, { isError: true, turn: 2, step: i }))
    await runPreStep(sid, { turn: 2, step: i + 1 })
  }
  await emit(sid, { type: 'tool/call', data: { callId: 'mixed-ok', name: 'bash', arguments: '{"command":"echo hi"}' } })
  await emit(sid, toolResultEvent('mixed-ok', { isError: false, turn: 2, step: 8 }))
  await emit(sid, { type: 'tool/call', data: { callId: 'mixed-ok-deny', name: 'cua', arguments: '{"method":"click","x":9}' } })
  await emit(sid, toolResultEvent('mixed-ok-deny', { isError: true, turn: 2, step: 8, error: deny }))
  await runPreStep(sid, { turn: 2, step: 9 })
  // If the success had not reset the streak, the next preStep would pause at 8.
  // Instead 6 fresh errors follow without pausing.
  for (let i = 1; i <= 6; i += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `after-reset-${i}`, name: 'bash', arguments: `{"command":"after-reset-${i}"}` } })
    await emit(sid, toolResultEvent(`after-reset-${i}`, { isError: true, turn: 2, step: 10 + i }))
    await runPreStep(sid, { turn: 2, step: 11 + i })
  }
  // Two more reach exactly 8 and pause: proof the mixed success step reset the count.
  for (const i of [7, 8]) {
    await emit(sid, { type: 'tool/call', data: { callId: `final-${i}`, name: 'bash', arguments: `{"command":"final-${i}"}` } })
    await emit(sid, toolResultEvent(`final-${i}`, { isError: true, turn: 2, step: 10 + i }))
    if (i === 7) await runPreStep(sid, { turn: 2, step: 11 + i })
  }
  const repaused = await pauseErrorOf(runPreStep(sid, { turn: 2, step: 19 }))
  assert.match(repaused.message, /8 consecutive tool-error steps/)
})

test('#3003: pause note and Continue prompt redact secrets and home paths from tool error text', async (t) => {
  const { rt, call, emit, runPreStep, delivered } = createBotHarness(t)
  const botId = (await call('state', {})).value.mainBotId
  const sid = rt.chatOf(botId)
  // Split so the clean-archive scan never reads the test fixture as a real credential.
  const secret = `sk-${'abc123def456'}${'ghi789'}`
  const homePath = join(homedir(), 'private', 'notes.txt')

  await emit(sid, { type: 'turn/start', data: { turn: 1 } })
  for (let i = 1; i <= CONSECUTIVE_TOOL_ERROR_PAUSE; i += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `leak-${i}`, name: 'bash', arguments: `{"command":"leak-${i}"}` } })
    await emit(sid, toolResultEvent(`leak-${i}`, { isError: true, turn: 1, step: i, text: `Error: key ${secret} rejected reading ${homePath}` }))
    if (i < CONSECUTIVE_TOOL_ERROR_PAUSE) await runPreStep(sid, { turn: 1, step: i + 1 })
  }
  const paused = await pauseErrorOf(runPreStep(sid, { turn: 1, step: CONSECUTIVE_TOOL_ERROR_PAUSE + 1 }))
  assert.ok(!paused.message.includes(secret), 'the pause message must not carry the raw credential')
  assert.ok(!paused.message.includes(homePath), 'the pause message must not carry the raw home path')
  assert.match(paused.message, /sk-\[hidden\]/)

  const bot = rt.botOf(botId)
  bot.failures = { [sid]: { turn: 1, code: 'TURN_PAUSED_LOOP', message: 'paused' } }
  rt.live.get(sid).turn = undefined
  await rt.resumeBot(bot)
  assert.equal(delivered.length, 1)
  const continued = delivered[0].message.content[0].text
  assert.ok(!continued.includes(secret), 'the Continue prompt must not carry the raw credential')
  assert.ok(!continued.includes(homePath), 'the Continue prompt must not carry the raw home path')
  assert.match(continued, /sk-\[hidden\]/, 'the redacted reason survives into the Continue guidance')
  // The untrusted reason rides as a JSON string literal inside the prompt, so quotes
  // or imperative wording inside it cannot masquerade as instructions.
  assert.match(continued, /most recently: "key/)
})

test('#3003: toolErrorReason strips the Error: prefix even behind leading whitespace', async (t) => {
  const { rt, call, emit, runPreStep } = createBotHarness(t)
  const botId = (await call('state', {})).value.mainBotId
  const sid = rt.chatOf(botId)

  await emit(sid, { type: 'turn/start', data: { turn: 1 } })
  for (let i = 1; i <= CONSECUTIVE_TOOL_ERROR_PAUSE; i += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `ws-${i}`, name: 'bash', arguments: `{"command":"ws-${i}"}` } })
    await emit(sid, toolResultEvent(`ws-${i}`, { isError: true, turn: 1, step: i, text: '  Error: the disk is full' }))
    if (i < CONSECUTIVE_TOOL_ERROR_PAUSE) await runPreStep(sid, { turn: 1, step: i + 1 })
  }
  const paused = await pauseErrorOf(runPreStep(sid, { turn: 1, step: CONSECUTIVE_TOOL_ERROR_PAUSE + 1 }))
  assert.match(paused.message, /most recently: the disk is full/)
  assert.doesNotMatch(paused.message, /most recently: Error:/i, 'the prefix comes off even when whitespace precedes it')
})

test('#3080: run_code catching a child refusal then failing with an independent ReferenceError still counts as an error step', async (t) => {
  const { rt, call, emit, runPreStep } = createBotHarness(t)
  const botId = (await call('state', {})).value.mainBotId
  const sid = rt.chatOf(botId)

  // First prove a real ToolCallError echo (as emitted by dsh-ptc-runtime-node) stays neutral.
  await emit(sid, { type: 'turn/start', data: { turn: 1 } })
  for (let i = 1; i <= CONSECUTIVE_TOOL_ERROR_PAUSE + 1; i += 1) {
    const callId = `ptc-tc-echo-${i}`
    await emit(sid, { type: 'tool/call', data: { callId, name: 'run_code', arguments: `{"code":"tcEcho(${i})"}` } })
    await emit(sid, { type: 'tool/ptc-dispatch-start', data: { rootCallId: callId, parentCallId: callId, subCallId: `tc-sub-${i}`, name: 'bash', arguments: { command: 'rm -rf /tmp/x' } } })
    await emit(sid, ptcDispatchEvent({
      parentCallId: callId, subCallId: `tc-sub-${i}`, name: 'bash', isError: true,
      error: { name: 'ApprovalError', code: 'APPROVAL_REJECTED' },
      text: 'Error: The user rejected the tool call.',
    }))
    await emit(sid, toolResultEvent(callId, {
      isError: true, turn: 1, step: i,
      error: { name: 'CodeRunFailedError', code: 'CODE_RUN_FAILED' },
      text: 'Error: code run failed (exception): ToolCallError: The user rejected the tool call.\n    at eval (<anonymous>:1:15)',
    }))
    await runPreStep(sid, { turn: 1, step: i + 1 })
  }

  // An aborted turn clears any unfinished ptcChildren tracking cleanly.
  await emit(sid, { type: 'tool/call', data: { callId: 'ptc-aborted', name: 'run_code', arguments: '{"code":"aborted()"}' } })
  await emit(sid, { type: 'tool/ptc-dispatch-start', data: { rootCallId: 'ptc-aborted', parentCallId: 'ptc-aborted', subCallId: 'aborted-sub', name: 'bash', arguments: {} } })
  await emit(sid, ptcDispatchEvent({
    parentCallId: 'ptc-aborted', subCallId: 'aborted-sub', name: 'bash', isError: true,
    error: { name: 'ApprovalError', code: 'APPROVAL_REJECTED' },
    text: 'Error: The user rejected the tool call.',
  }))
  await emit(sid, turnEndEvent(1, 'aborted'))

  // Now the script catches the non-runaway refusal (even logging it to Captured output)
  // and then fails with an independent ReferenceError: every step MUST count as an error.
  await emit(sid, { type: 'turn/start', data: { turn: 2 } })
  for (let i = 1; i <= CONSECUTIVE_TOOL_ERROR_PAUSE; i += 1) {
    const callId = `ptc-ref-${i}`
    await emit(sid, { type: 'tool/call', data: { callId, name: 'run_code', arguments: `{"code":"catchThenRef(${i})"}` } })
    await emit(sid, { type: 'tool/ptc-dispatch-start', data: { rootCallId: callId, parentCallId: callId, subCallId: `ref-sub-${i}`, name: 'bash', arguments: { command: `op-${i}` } } })
    await emit(sid, ptcDispatchEvent({
      parentCallId: callId, subCallId: `ref-sub-${i}`, name: 'bash', isError: true,
      error: { name: 'ApprovalError', code: 'APPROVAL_REJECTED' },
      text: 'Error: The user rejected the tool call.',
    }))
    await emit(sid, toolResultEvent(callId, {
      isError: true, turn: 2, step: i,
      error: { name: 'CodeRunFailedError', code: 'CODE_RUN_FAILED' },
      text: 'Error: code run failed (exception): ReferenceError: foo is not defined\n    at eval (<anonymous>:4:5)\nCaptured output:\nThe user rejected the tool call.',
    }))
    if (i < CONSECUTIVE_TOOL_ERROR_PAUSE) await runPreStep(sid, { turn: 2, step: i + 1 })
  }
  const paused = await pauseErrorOf(runPreStep(sid, { turn: 2, step: CONSECUTIVE_TOOL_ERROR_PAUSE + 1 }))
  assert.match(paused.message, /8 consecutive tool-error steps/)
  assert.match(paused.message, /"run_code"/)
  assert.match(paused.message, /ReferenceError: foo is not defined/)
})

test('#3080: pause note and Continue prompt redact secrets containing consecutive spaces before whitespace normalization', async (t) => {
  const { rt, call, emit, runPreStep, delivered } = createBotHarness(t)
  const botId = (await call('state', {})).value.mainBotId
  const sid = rt.chatOf(botId)
  // Build a synthetic secret containing consecutive spaces and wire the real repo redactor.
  const spaceSecret = ['alpha', '  ', 'bravo', '  ', 'charlie99'].join('')
  const collapsedSecret = spaceSecret.replace(/\s+/g, ' ')
  rt.redactSecrets = redactor([{ name: 'SPACED_CRED', value: spaceSecret }])
  // Sanity check: the repo redactor matches the raw form and would miss the collapsed form.
  assert.equal(rt.redactSecrets(spaceSecret), '[secret:SPACED_CRED]')
  assert.equal(rt.redactSecrets(collapsedSecret), collapsedSecret)

  await emit(sid, { type: 'turn/start', data: { turn: 1 } })
  for (let i = 1; i <= CONSECUTIVE_TOOL_ERROR_PAUSE; i += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `sp-${i}`, name: 'bash', arguments: `{"command":"sp-${i}"}` } })
    await emit(sid, toolResultEvent(`sp-${i}`, {
      isError: true, turn: 1, step: i,
      text: `  Error: auth failed for   ${spaceSecret}   on host`,
    }))
    if (i < CONSECUTIVE_TOOL_ERROR_PAUSE) await runPreStep(sid, { turn: 1, step: i + 1 })
  }
  const paused = await pauseErrorOf(runPreStep(sid, { turn: 1, step: CONSECUTIVE_TOOL_ERROR_PAUSE + 1 }))
  assert.ok(!paused.message.includes(spaceSecret), 'pause message must not leak the raw spaced secret')
  assert.ok(!paused.message.includes(collapsedSecret), 'pause message must not leak a whitespace-collapsed copy of the secret')
  assert.match(paused.message, /most recently: auth failed for \[secret:SPACED_CRED\] on host/)

  const bot = rt.botOf(botId)
  bot.failures = { [sid]: { turn: 1, code: 'TURN_PAUSED_LOOP', message: 'paused' } }
  rt.live.get(sid).turn = undefined
  await rt.resumeBot(bot)
  assert.equal(delivered.length, 1)
  const continued = delivered[0].message.content[0].text
  assert.ok(!continued.includes(spaceSecret), 'Continue prompt must not leak the raw spaced secret')
  assert.ok(!continued.includes(collapsedSecret), 'Continue prompt must not leak a whitespace-collapsed copy of the secret')
  assert.match(continued, /\[secret:SPACED_CRED\]/, 'the redacted placeholder reaches the Continue prompt')
})

test('#3080: multi-block secret split across text parts and truncated long-tool-name PTC refusal', async (t) => {
  const { rt, call, emit, runPreStep, delivered } = createBotHarness(t)
  const botId = (await call('state', {})).value.mainBotId
  const sid = rt.chatOf(botId)

  // 1. A space-containing secret split across two content text blocks (joined by `\n`
  // before whitespace collapse) must still be redacted after collapsing whitespace.
  const splitSecret = ['gamma', ' ', 'delta88'].join('')
  rt.redactSecrets = redactor([{ name: 'SPLIT_CRED', value: splitSecret }])
  await emit(sid, { type: 'turn/start', data: { turn: 1 } })
  for (let i = 1; i <= CONSECUTIVE_TOOL_ERROR_PAUSE; i += 1) {
    await emit(sid, { type: 'tool/call', data: { callId: `mb-${i}`, name: 'bash', arguments: `{"command":"mb-${i}"}` } })
    await emit(sid, {
      type: 'tool/result',
      data: {
        turn: 1,
        step: i,
        callId: `mb-${i}`,
        isError: true,
        message: {
          role: 'tool',
          toolCallId: `mb-${i}`,
          isError: true,
          content: [
            { type: 'text', text: 'Error: auth failed for gamma' },
            { type: 'text', text: 'delta88 on host' },
          ],
        },
      },
    })
    if (i < CONSECUTIVE_TOOL_ERROR_PAUSE) await runPreStep(sid, { turn: 1, step: i + 1 })
  }
  const paused = await pauseErrorOf(runPreStep(sid, { turn: 1, step: CONSECUTIVE_TOOL_ERROR_PAUSE + 1 }))
  assert.ok(!paused.message.includes(splitSecret), 'pause message must not leak secret reassembled across text blocks')
  assert.match(paused.message, /\[secret:SPLIT_CRED\]/)

  const bot = rt.botOf(botId)
  bot.failures = { [sid]: { turn: 1, code: 'TURN_PAUSED_LOOP', message: 'paused' } }
  rt.live.get(sid).turn = undefined
  await rt.resumeBot(bot)
  const continued = delivered.at(-1).message.content[0].text
  assert.ok(!continued.includes(splitSecret), 'Continue prompt must not leak secret reassembled across text blocks')
  assert.match(continued, /\[secret:SPLIT_CRED\]/)

  // 2. Under tight maxResultChars=256 using the real `capResultText` `[code-mode: ... characters omitted]`
  // marker, a long MCP tool name truncating the ToolCallError refusal/restart body must stay neutral.
  const { capResultText } = await import('../src/host/code-mode.js')
  await emit(sid, turnEndEvent(1, 'completed'))
  await emit(sid, { type: 'turn/start', data: { turn: 2 } })
  const longTool = 'mcp__enterprise_workspace_connector__execute_protected_admin_workflow_action_v2'
  const childRefusalText = 'The desktop session was restarted while applying permissions; retry the action.'
  for (let i = 1; i <= CONSECUTIVE_TOOL_ERROR_PAUSE + 2; i += 1) {
    const callId = `ptc-trunc-${i}`
    await emit(sid, { type: 'tool/call', data: { callId, name: 'run_code', arguments: `{"code":"callLong(${i})"}` } })
    await emit(sid, { type: 'tool/ptc-dispatch-start', data: { rootCallId: callId, parentCallId: callId, subCallId: `trunc-sub-${i}`, name: longTool, arguments: { n: i } } })
    await emit(sid, ptcDispatchEvent({
      parentCallId: callId, subCallId: `trunc-sub-${i}`, name: longTool, isError: true,
      error: { name: 'ComputerUseError', code: 'CUA_SESSION_RESTARTED' },
      text: `Error: ${childRefusalText}`,
    }))
    const rawOuter = `Error: code run failed (exception): ToolCallError: ${longTool}: ${childRefusalText}\n    at async eval (<anonymous>:1:1)\n    at async runScript (<anonymous>:12:5)`
    await emit(sid, toolResultEvent(callId, {
      isError: true, turn: 2, step: i,
      error: { name: 'CodeRunFailedError', code: 'CODE_RUN_FAILED' },
      text: capResultText(rawOuter, 256),
    }))
    await runPreStep(sid, { turn: 2, step: i + 1 })
  }

  // 3. Conversely, if the script catches the refusal and throws an untruncated ToolCallError
  // carrying the same tool name with a DIFFERENT reason, it MUST count as a real error step.
  await emit(sid, turnEndEvent(2, 'completed'))
  await emit(sid, { type: 'turn/start', data: { turn: 3 } })
  for (let i = 1; i <= CONSECUTIVE_TOOL_ERROR_PAUSE; i += 1) {
    const callId = `ptc-diff-tce-${i}`
    await emit(sid, { type: 'tool/call', data: { callId, name: 'run_code', arguments: `{"code":"catchAndThrowTce(${i})"}` } })
    await emit(sid, { type: 'tool/ptc-dispatch-start', data: { rootCallId: callId, parentCallId: callId, subCallId: `diff-sub-${i}`, name: 'mcp_demo', arguments: { n: i } } })
    await emit(sid, ptcDispatchEvent({
      parentCallId: callId, subCallId: `diff-sub-${i}`, name: 'mcp_demo', isError: true,
      error: { name: 'ApprovalError', code: 'APPROVAL_REJECTED' },
      text: 'Error: The user rejected the tool call.',
    }))
    await emit(sid, toolResultEvent(callId, {
      isError: true, turn: 3, step: i,
      error: { name: 'CodeRunFailedError', code: 'CODE_RUN_FAILED' },
      text: `Error: code run failed (exception): ToolCallError: mcp_demo: synthetic script bug #${i}`,
    }))
    if (i < CONSECUTIVE_TOOL_ERROR_PAUSE) await runPreStep(sid, { turn: 3, step: i + 1 })
  }
  const tcePaused = await pauseErrorOf(runPreStep(sid, { turn: 3, step: CONSECUTIVE_TOOL_ERROR_PAUSE + 1 }))
  assert.match(tcePaused.message, /8 consecutive tool-error steps/)
  assert.match(tcePaused.message, /synthetic script bug/)
})
