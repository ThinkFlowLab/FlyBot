import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BLOCKING_CODES, install as installTurns, isOverloadFailure, normalizeFailureCode, turnFailure } from '../src/host/turns.js'

test('temporary overload codes are never in BLOCKING_CODES', () => {
  for (const code of ['LOCAL_AGENT_BUSY', 'SERVER', 'RATE_LIMIT', 'TRANSPORT', 'TIMEOUT']) {
    assert.equal(BLOCKING_CODES.has(code), false, `${code} must not block a Bot`)
  }
  assert.equal(BLOCKING_CODES.has('LOCAL_AGENT_QUOTA'), true)
  assert.equal(BLOCKING_CODES.has('LOCAL_AGENT_ERROR'), true)
})

test('isOverloadFailure and normalizeFailureCode prioritize structured signals and reject false positives', () => {
  assert.equal(isOverloadFailure({ code: 'PI_AI_ERROR', status: 503, message: 'Upstream failure' }), true)
  assert.equal(isOverloadFailure({ code: 'PI_AI_ERROR', status: 529, message: 'Upstream failure' }), true)
  assert.equal(isOverloadFailure({ code: 'PI_AI_ERROR', errorCode: 'overloaded_error', message: 'retry later' }), true)
  assert.equal(isOverloadFailure({ code: 'PI_AI_ERROR', errorCode: 'service_unavailable', message: 'retry later' }), true)
  assert.equal(isOverloadFailure({ code: 'PI_AI_ERROR', message: 'HTTP 503 Service Unavailable' }), true)
  assert.equal(isOverloadFailure({ code: 'PI_AI_ERROR', message: 'status 503 from provider' }), true)
  assert.equal(isOverloadFailure({ code: 'PI_AI_ERROR', message: 'status code: 503' }), true)
  assert.equal(isOverloadFailure({ code: 'PI_AI_ERROR', message: '503 Service Unavailable' }), true)
  assert.equal(isOverloadFailure({ code: 'PI_AI_ERROR', message: 'Service unavailable' }), true)
  assert.equal(isOverloadFailure({ code: 'LOCAL_AGENT_ERROR', message: 'Service unavailable, please retry' }), true)
  assert.equal(isOverloadFailure({ code: 'PI_AI_ERROR', message: 'Server is busy due to high demand' }), true)
  assert.equal(isOverloadFailure({ code: 'PI_AI_ERROR', message: 'Model temporarily overloaded' }), true)

  // Bare 503 inside file paths, path segments, line numbers, or request IDs must NEVER match.
  assert.equal(isOverloadFailure({ code: 'PI_AI_ERROR', message: '503/model.json not found' }), false)
  assert.equal(normalizeFailureCode({ code: 'PI_AI_ERROR', message: '503/model.json not found' }), 'PI_AI_ERROR')
  assert.equal(normalizeFailureCode({ code: 'LOCAL_AGENT_ERROR', message: '503/model.json not found' }), 'LOCAL_AGENT_ERROR')
  assert.equal(isOverloadFailure({ code: 'PI_AI_ERROR', message: 'error in /path/503/file.js' }), false)
  assert.equal(normalizeFailureCode({ code: 'PI_AI_ERROR', message: 'error in /path/503/file.js' }), 'PI_AI_ERROR')
  assert.equal(normalizeFailureCode({ code: 'LOCAL_AGENT_ERROR', message: 'error in /path/503/file.js' }), 'LOCAL_AGENT_ERROR')
  assert.equal(isOverloadFailure({ code: 'PI_AI_ERROR', message: 'Syntax error at line 503' }), false)
  assert.equal(isOverloadFailure({ code: 'PI_AI_ERROR', message: 'request-id: req-503-xyz failed' }), false)

  // Auth, quota, and billing indicators (including HTTP 401/402/403) ALWAYS take precedence over overload wording or status.
  for (const error of [
    { code: 'PI_AI_ERROR', message: 'quota exceeded: service temporarily unavailable' },
    { code: 'PI_AI_ERROR', status: 503, message: 'insufficient_quota: servers overloaded' },
    { code: 'PI_AI_ERROR', message: 'billing suspended: server is busy' },
    { code: 'PI_AI_ERROR', message: 'unauthorized: service_unavailable' },
    { code: 'PI_AI_ERROR', message: '402 payment required: model at capacity' },
    { code: 'PI_AI_ERROR', message: 'HTTP 401: service unavailable' },
    { code: 'PI_AI_ERROR', message: 'HTTP 402: model at capacity' },
    { code: 'PI_AI_ERROR', message: 'HTTP 403: server overloaded' },
    { code: 'LOCAL_AGENT_ERROR', message: 'HTTP 403: server overloaded' },
    { code: 'LOCAL_AGENT_ERROR', message: 'status 403: service unavailable' },
    { code: 'LOCAL_AGENT_ERROR', message: '403: server is busy' },
    { code: 'PI_AI_ERROR', message: 'invalid api key: temporarily overloaded' },
    { code: 'PI_AI_ERROR', status: 402, message: 'overloaded' },
    { code: 'LOCAL_AGENT_ERROR', message: 'quota exceeded: service temporarily unavailable' },
    { code: 'LOCAL_AGENT_ERROR', message: 'quota exceeded: service unavailable' },
  ]) {
    assert.equal(isOverloadFailure(error), false, `must not classify as overload: ${JSON.stringify(error)}`)
    assert.equal(normalizeFailureCode(error), error.code, `must preserve ${error.code}: ${JSON.stringify(error)}`)
  }
})

test('turnFailure classifies provider overload on PI_AI_ERROR as SERVER and on LOCAL_AGENT_ERROR as LOCAL_AGENT_BUSY', () => {
  assert.equal(
    turnFailure({ code: 'PI_AI_ERROR', message: 'The servers are currently overloaded, please try again.' }).code,
    'SERVER',
  )
  assert.equal(
    turnFailure({ code: 'LOCAL_AGENT_ERROR', message: 'Selected model is at capacity. Please try a different model.' }).code,
    'LOCAL_AGENT_BUSY',
  )
  assert.equal(
    turnFailure({ code: 'LOCAL_AGENT_ERROR', message: 'Service unavailable, please retry later.' }).code,
    'LOCAL_AGENT_BUSY',
  )
  assert.equal(
    turnFailure({ code: 'LOCAL_AGENT_ERROR', status: 503, message: 'Service error' }).code,
    'LOCAL_AGENT_BUSY',
  )
  assert.equal(
    turnFailure({ code: 'LOCAL_AGENT_ERROR', status: 529, message: 'Overloaded' }).code,
    'LOCAL_AGENT_BUSY',
  )
  assert.equal(
    turnFailure({ code: 'LOCAL_AGENT_BUSY', message: 'Provider busy' }).code,
    'LOCAL_AGENT_BUSY',
  )
  // Real quota and generic errors keep their original blocking codes.
  assert.equal(
    turnFailure({ code: 'LOCAL_AGENT_QUOTA', message: 'Usage limit exceeded' }).code,
    'LOCAL_AGENT_QUOTA',
  )
  assert.equal(
    turnFailure({ code: 'LOCAL_AGENT_ERROR', message: 'Unexpected binary crash' }).code,
    'LOCAL_AGENT_ERROR',
  )
})

test('a Bot turn ending with LOCAL_AGENT_BUSY or overload LOCAL_AGENT_ERROR does not set bot.blocked', () => {
  const listeners = new Map()
  const bot = { id: 'b1', name: 'Codex', appliedModel: 'local-codex/gpt-5.4' }
  const rt = {
    ctx: {
      on(name, fn) {
        const list = listeners.get(name) ?? []
        list.push(fn)
        listeners.set(name, list)
      },
      get: () => undefined,
    },
    state: { bots: { b1: bot }, rooms: {}, questions: {}, views: {}, exchangeTurns: {} },
    chatOwners: new Map([['b1', 'b1']]),
    groupOwners: new Map([['g1', { roomId: 'r1', botId: 'b1' }]]),
    isBotSession: id => id === 'b1' || id === 'g1',
    roomOf: id => id === 'r1' ? { id, members: ['b1'], sessions: { b1: 'g1' } } : undefined,
    selfOf: () => 'b1',
    botOf: id => (id === 'b1' ? bot : undefined),
    noteFailure: () => {},
    save: async () => {},
    warn: () => {},
    switchJobs: () => [],
  }
  installTurns(rt)
  const emitEvent = (session, event) => {
    for (const fn of listeners.get('session/event') ?? []) fn(session, event)
  }
  const session = { id: 'g1', requestHeader: () => ({ config: { provider: 'local-codex', model: 'gpt-5.4' } }) }

  // 1) Explicit LOCAL_AGENT_BUSY does not block the Bot.
  emitEvent(session, { type: 'turn/start', data: { turn: 1 } })
  emitEvent(session, {
    type: 'turn/end',
    data: { reason: { kind: 'error', error: { code: 'LOCAL_AGENT_BUSY', message: 'Selected model is at capacity.' } } },
  })
  assert.equal(bot.blocked, undefined)
  assert.equal(bot.failures?.g1?.code, 'LOCAL_AGENT_BUSY')

  // 2) Capacity LOCAL_AGENT_ERROR is normalized to LOCAL_AGENT_BUSY and does not block the Bot.
  emitEvent(session, { type: 'turn/start', data: { turn: 2 } })
  emitEvent(session, {
    type: 'turn/end',
    data: { reason: { kind: 'error', error: { code: 'LOCAL_AGENT_ERROR', message: 'Selected model is at capacity. Please try a different model.' } } },
  })
  assert.equal(bot.blocked, undefined)
  assert.equal(bot.failures?.g1?.code, 'LOCAL_AGENT_BUSY')

  // 3) Real quota failure still blocks the Bot.
  emitEvent(session, { type: 'turn/start', data: { turn: 3 } })
  emitEvent(session, {
    type: 'turn/end',
    data: { reason: { kind: 'error', error: { code: 'LOCAL_AGENT_QUOTA', message: 'Out of quota' } } },
  })
  assert.equal(bot.blocked?.code, 'LOCAL_AGENT_QUOTA')
})

test('isOverloadFailure reads nested upstream error bodies (error.error.type / error.error.code)', () => {
  assert.equal(isOverloadFailure({ code: 'LOCAL_AGENT_ERROR', error: { type: 'overloaded_error' } }), true)
  assert.equal(isOverloadFailure({ code: 'PI_AI_ERROR', error: { type: 'service_unavailable' } }), true)
  assert.equal(isOverloadFailure({ code: 'LOCAL_AGENT_ERROR', error: { code: 'overloaded_error' } }), true)
  assert.equal(isOverloadFailure({ code: 'PI_AI_ERROR', error: { code: 'service_unavailable', type: 'other' }, message: 'Upstream failure' }), true)
  assert.equal(
    normalizeFailureCode({ code: 'LOCAL_AGENT_ERROR', message: 'Upstream error', error: { type: 'overloaded_error' } }),
    'LOCAL_AGENT_BUSY',
  )
  // A nested non-overload body or explicit quota still takes no overload path.
  assert.equal(isOverloadFailure({ code: 'LOCAL_AGENT_ERROR', error: { type: 'invalid_request_error' } }), false)
  assert.equal(isOverloadFailure({ code: 'LOCAL_AGENT_ERROR', message: 'quota exceeded', error: { type: 'overloaded_error' } }), false)
})

test('wakeFailedTurnInbox normalizes raw codes: capacity LOCAL_AGENT_ERROR wakes queued input, true blocking codes do not (#2555)', async (t) => {
  const listeners = new Map()
  const ctx = {
    fiber: { uid: 1 },
    logger: { warn() {}, info() {} },
    on(name, listener) {
      listeners.set(name, [...(listeners.get(name) ?? []), listener])
      return () => {}
    },
    get: () => undefined,
    effect() {},
    emit(name, payload) {
      for (const listener of listeners.get(name) ?? []) {
        if (listener.length < 2) listener(payload)
      }
    },
  }
  const bot = { id: 'b1', sessionId: 's1', name: 'Codex' }
  const rt = {
    ctx,
    config: {},
    state: { bots: { b1: bot }, rooms: {}, switching: {} },
    chatOwners: new Map([['s1', 'b1']]),
    taskOwners: new Map(),
    groupOwners: new Map(),
    roomOwners: new Map(),
    readOnly: () => undefined,
    isBotSession: id => id === 's1',
    botOf: id => (id === 'b1' ? bot : undefined),
    warn: () => {},
    live: new Map(),
    contextRuntime: { isLocal: () => false, measure: () => ({}), linesForSession: async () => undefined, lowerPartBase() {} },
  }
  const { install } = await import('../src/host/parts.js')
  install(rt)
  t.after(() => { ctx.fiber.uid = null })

  const sent = []
  const inboxMessage = { id: 'm1', content: [{ type: 'text', text: 'queued question' }], source: { kind: 'user' } }
  let inbox
  let events
  const agent = {
    id: 's1',
    status: 'idle',
    inbox,
    session: {
      get seq() { return events.length },
      eventAt: seq => events[seq],
    },
    send(message, target, wake) {
      sent.push({ message, target, wake })
    },
  }

  const emitTurnEnd = (error) => {
    events = [{ type: 'turn/end', data: { reason: { kind: 'error', error } } }]
    inbox = {
      nextTurn: [inboxMessage],
      nextStep: [],
      prepend() {},
      remove() { return true },
    }
    agent.inbox = inbox
    ctx.emit('agent/status', { agent, status: 'idle' })
  }
  const flush = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve() }

  // Capacity overload written as raw LOCAL_AGENT_ERROR is normalized to LOCAL_AGENT_BUSY:
  // the queued inbox message is re-sent with wake enabled, exactly like an explicit busy.
  emitTurnEnd({ code: 'LOCAL_AGENT_ERROR', message: 'Selected model is at capacity. Please try a different model.' })
  await flush()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].message, inboxMessage)
  assert.equal(sent[0].target, 'next-turn')
  assert.equal(sent[0].wake, true)

  // An explicit LOCAL_AGENT_BUSY does not block either.
  emitTurnEnd({ code: 'LOCAL_AGENT_BUSY', message: 'the local agent is in the middle of a turn' })
  await flush()
  assert.equal(sent.length, 2)

  // A genuine non-overload LOCAL_AGENT_ERROR keeps blocking: nothing is woken.
  emitTurnEnd({ code: 'LOCAL_AGENT_ERROR', message: 'Unexpected binary crash' })
  await flush()
  assert.equal(sent.length, 2)

  // Real quota (LOCAL_AGENT_QUOTA) keeps blocking too.
  emitTurnEnd({ code: 'LOCAL_AGENT_QUOTA', message: 'usage limit exceeded' })
  await flush()
  assert.equal(sent.length, 2)
})

test('rememberFailure tracks consecutive failed turns, avoids double counting one turn, and resets after success', () => {
  const listeners = new Map()
  const bot = { id: 'b1', name: 'Helper', appliedModel: 'deepseek-official/deepseek-chat' }
  const rt = {
    ctx: {
      on(name, fn) {
        const list = listeners.get(name) ?? []
        list.push(fn)
        listeners.set(name, list)
      },
      get: () => undefined,
    },
    state: { bots: { b1: bot }, rooms: {}, questions: {}, views: {}, exchangeTurns: {} },
    chatOwners: new Map([['b1', 'b1']]),
    groupOwners: new Map(),
    isBotSession: id => id === 'b1',
    roomOf: () => undefined,
    selfOf: () => 'b1',
    botOf: id => (id === 'b1' ? bot : undefined),
    noteFailure: () => {},
    save: async () => {},
    warn: () => {},
    switchJobs: () => [],
    userAnswered: () => {},
  }
  installTurns(rt)
  const emitEvent = (session, event) => {
    for (const fn of listeners.get('session/event') ?? []) fn(session, event)
  }
  const session = { id: 'b1', requestHeader: () => ({ config: { provider: 'deepseek-official', model: 'deepseek-chat' } }) }

  // First failure on turn 1 -> consecutive = 1.
  emitEvent(session, { type: 'turn/start', data: { turn: 1 } })
  emitEvent(session, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'INVALID_REQUEST', message: '400 bad request' } } } })
  assert.equal(bot.failures?.b1?.turn, 1)
  assert.equal(bot.failures?.b1?.consecutive, 1)

  // Re-emitting error for the same turn 1 does not double count.
  emitEvent(session, { type: 'turn/start', data: { turn: 1 } })
  emitEvent(session, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'INVALID_REQUEST', message: '400 bad request' } } } })
  assert.equal(bot.failures?.b1?.turn, 1)
  assert.equal(bot.failures?.b1?.consecutive, 1)

  // Second consecutive failure on turn 2 -> consecutive = 2.
  emitEvent(session, { type: 'turn/start', data: { turn: 2 } })
  emitEvent(session, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER', message: '500 upstream error' } } } })
  assert.equal(bot.failures?.b1?.turn, 2)
  assert.equal(bot.failures?.b1?.consecutive, 2)

  // Third consecutive failure on turn 3 -> consecutive = 3.
  emitEvent(session, { type: 'turn/start', data: { turn: 3 } })
  emitEvent(session, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'CONTENT_POLICY', message: 'blocked' } } } })
  assert.equal(bot.failures?.b1?.turn, 3)
  assert.equal(bot.failures?.b1?.consecutive, 3)

  // Successful turn 4 clears bot.failures via forgetFailure.
  emitEvent(session, { type: 'turn/start', data: { turn: 4 } })
  emitEvent(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.equal(bot.failures, undefined)

  // Next failure on turn 5 starts back at consecutive = 1.
  emitEvent(session, { type: 'turn/start', data: { turn: 5 } })
  emitEvent(session, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER', message: '502 bad gateway' } } } })
  assert.equal(bot.failures?.b1?.turn, 5)
  assert.equal(bot.failures?.b1?.consecutive, 1)
})
