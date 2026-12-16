import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import * as llmRetry from '@deepseek-ai/dsh-llm-retry'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ALWAYS_RETRY_MAX } from '../src/host/constants.js'
import { install as installModels } from '../src/host/models.js'

const fastBackoff = { initialDelayMs: 1, maxDelayMs: 4, jitterRatio: 0 }

async function runGroupTurn(t, {
  code = 'SERVER',
  message = 'Provider overloaded',
  status,
  errorCode,
  providerRetryAfterMs,
  failures = 2,
  policyConfig = { mode: 'normal', maxRetries: 1, backoff: fastBackoff },
  group = true,
  scheduled = false,
  localRoute = false,
  emitOutputBeforeError = false,
  emitToolCallBeforeError = false,
  emitOutputOnAttempt,
  emitToolCallOnAttempt,
  backoff = fastBackoff,
  stopAtAttempt,
  providerId = 'mock',
} = {}) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const policy = policyConfig.mode === 'off' ? policyConfig : resolveRetryPolicy(policyConfig, providerId)
  let attempts = 0
  const warnings = []
  let touched = 0
  class MockAdapter extends LlmAdapter {
    providerRetryPolicy = () => policy
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100000 } }
    }
    async *stream() {
      const attempt = ++attempts
      if (attempt <= failures) {
        if (emitOutputBeforeError || emitOutputOnAttempt?.(attempt)) {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: 'Partial answer before error' }
        }
        if (emitToolCallBeforeError || emitToolCallOnAttempt?.(attempt)) {
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: 0, id: 'call_1', name: 'bash', argumentsDelta: '{"command":"ls"}' }
        }
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              code,
              message,
              ...(status === undefined ? {} : { status }),
              ...(errorCode === undefined ? {} : { errorCode }),
              ...(providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs }),
            },
          },
        }
        return
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'Group reply recovered' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Group reply recovered' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter([providerId], new MockAdapter())
  await ctx.plugin(llmRetry).await()
  const sessionId = SessionId('group-overload-test')
  installModels({
    ctx,
    state: { bots: {} },
    chatOwners: scheduled ? new Map([[sessionId, 'bot-1']]) : new Map(),
    groupOwners: group ? new Map([[sessionId, { roomId: 'room-1', botId: 'bot-1' }]]) : new Map(),
    isBotSession: () => true,
    isLocalAgentRoute: p => localRoute && p === providerId,
    touchRoomTurn: () => { touched += 1 },
    warn: (...args) => warnings.push(args.join(' ')),
    config: backoff === null ? {} : { llmRetryBackoff: backoff },
  })
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(sessionId, { provider: providerId, model: 'mock' })
  // Production retry logic must never call deprecated `session.snapshotEvents()`.
  let snapshotCalls = 0
  const originalSnapshotEvents = agent.session.snapshotEvents.bind(agent.session)
  agent.session.snapshotEvents = () => {
    snapshotCalls += 1
    return originalSnapshotEvents()
  }
  if (stopAtAttempt !== undefined) {
    ctx.on('agent/request-error', (_, next) => {
      if (attempts === stopAtAttempt) setImmediate(() => agent.cancel({ kind: 'user' }))
      return next()
    }, { prepend: true })
  }
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Please answer in group' }], source: { kind: scheduled ? 'schedule' : 'user' } }))
  await agent.whenIdle()
  assert.equal(snapshotCalls, 0, 'production models.js retry path must not call deprecated session.snapshotEvents()')
  const events = originalSnapshotEvents()
  return {
    attempts,
    events,
    warnings,
    touched,
    ends: events.filter(event => event.type === 'turn/end').map(event => event.data.reason.kind),
  }
}

for (const spec of [
  { label: 'servers overloaded', message: 'The servers are currently overloaded, please try again later.' },
  { label: 'at capacity', message: 'Selected model is at capacity. Please try a different model.' },
  { label: '503 status prefix', message: '503 Service Unavailable' },
  { label: 'HTTP 503 prefix', message: 'HTTP 503 from upstream gateway' },
  { label: 'status 503 prefix', message: 'Upstream returned status 503' },
  { label: 'server is busy', message: 'The server is busy right now, please retry' },
  { label: 'high demand', message: 'Model is experiencing high demand' },
  { label: '529 overloaded_error', message: 'Anthropic returned 529 overloaded_error' },
  { label: 'service unavailable', message: 'Service unavailable, please retry later' },
  { label: 'structured status 503', status: 503, message: 'Upstream failure' },
  { label: 'structured status 529', status: 529, message: 'Upstream failure' },
  { label: 'structured service_unavailable code', errorCode: 'service_unavailable', message: 'Upstream failure' },
]) {
  test(`group turn classifies PI_AI_ERROR (${spec.label}) as SERVER and retries to recovery`, async (t) => {
    // DSH llm-retry does NOT retry PI_AI_ERROR; ds-bot group overload retry handles it.
    const { attempts, ends, touched } = await runGroupTurn(t, {
      code: 'PI_AI_ERROR',
      message: spec.message,
      status: spec.status,
      errorCode: spec.errorCode,
      failures: 2,
    })
    assert.deepEqual(ends, ['completed'])
    assert.equal(attempts, 3)
    assert.ok(touched >= 2)
  })
}

for (const message of [
  'Invalid parameter: temperature out of range',
  '503/model.json not found',
  'error in /path/503/file.js',
  'line 503: unexpected token',
  'request-id: req-503-abc failed',
  'quota exceeded: service temporarily unavailable',
  'insufficient_quota: servers are currently overloaded',
  'billing account suspended: server is busy',
  'unauthorized: service_unavailable',
  'HTTP 401: service unavailable',
  'HTTP 402 payment required: model at capacity',
  'HTTP 403: server overloaded',
  'invalid api key (temporarily overloaded)',
]) {
  test(`group turn does not misclassify "${message}" as overload`, async (t) => {
    const { attempts, ends } = await runGroupTurn(t, {
      code: 'PI_AI_ERROR',
      message,
      failures: 2,
    })
    assert.deepEqual(ends, ['error'])
    assert.equal(attempts, 1)
  })
}

test('group turn retries SERVER up to 3 extra times after DSH normal policy exhausts, then fails cleanly', async (t) => {
  // policy maxRetries=1 -> 2 attempts by DSH (1 initial + 1 retry), then 3 group retries = 5 total attempts.
  const { attempts, ends } = await runGroupTurn(t, {
    code: 'SERVER',
    failures: 10,
  })
  assert.deepEqual(ends, ['error'])
  assert.equal(attempts, 5)
})

test('group turn retries RATE_LIMIT and recovers', async (t) => {
  const { attempts, ends } = await runGroupTurn(t, {
    code: 'RATE_LIMIT',
    message: 'Too many requests',
    failures: 3,
  })
  assert.deepEqual(ends, ['completed'])
  assert.equal(attempts, 4)
})

test('group turn does not retry when failed request already produced partial text or tool calls', async (t) => {
  const textPartial = await runGroupTurn(t, {
    code: 'PI_AI_ERROR',
    message: 'servers are currently overloaded',
    failures: 2,
    emitOutputBeforeError: true,
  })
  assert.deepEqual(textPartial.ends, ['error'])
  assert.equal(textPartial.attempts, 1)

  const toolPartial = await runGroupTurn(t, {
    code: 'PI_AI_ERROR',
    message: 'servers are currently overloaded',
    failures: 2,
    emitToolCallBeforeError: true,
  })
  assert.deepEqual(toolPartial.ends, ['error'])
  assert.equal(toolPartial.attempts, 1)
})

test('group turn does not fire a 3rd retry when Attempt 1 emitted output and DSH short retry (Attempt 2) failed with 0 output', async (t) => {
  // Attempt 1 emits text + fails SERVER -> DSH built-in retry (maxRetries=1) runs Attempt 2
  // with 0 output + fails SERVER -> DS Bot must remember Attempt 1 output for this step and
  // NOT fire Attempt 3.
  const textThenZero = await runGroupTurn(t, {
    code: 'SERVER',
    message: 'Provider overloaded',
    failures: 5,
    policyConfig: { mode: 'normal', maxRetries: 1, backoff: fastBackoff },
    emitOutputOnAttempt: attempt => attempt === 1,
  })
  assert.deepEqual(textThenZero.ends, ['error'])
  assert.equal(textThenZero.attempts, 2)

  const toolThenZero = await runGroupTurn(t, {
    code: 'SERVER',
    message: 'Provider overloaded',
    failures: 5,
    policyConfig: { mode: 'normal', maxRetries: 1, backoff: fastBackoff },
    emitToolCallOnAttempt: attempt => attempt === 1,
  })
  assert.deepEqual(toolThenZero.ends, ['error'])
  assert.equal(toolThenZero.attempts, 2)
})

test('group turn retry honors Retry-After up to 120s and cancels immediately on abort', async (t) => {
  // With default group backoff (10s..120s), a 45s Retry-After is honored and aborted promptly on cancel.
  const start = Date.now()
  const { attempts, ends, warnings } = await runGroupTurn(t, {
    code: 'PI_AI_ERROR',
    message: 'servers are currently overloaded',
    providerRetryAfterMs: 45_000,
    failures: 5,
    backoff: null,
    stopAtAttempt: 1,
  })
  assert.deepEqual(ends, ['aborted'])
  assert.equal(attempts, 1)
  assert.ok(warnings.some(line => /wait 45000ms/.test(line)), warnings.join('\n'))
  assert.ok(Date.now() - start < 2000, 'abort must interrupt the 45s Retry-After wait promptly')

  // Retry-After exceeding 120s under normal mode is not waited on.
  const tooLong = await runGroupTurn(t, {
    code: 'PI_AI_ERROR',
    message: 'servers are currently overloaded',
    providerRetryAfterMs: 180_000,
    failures: 2,
    backoff: null,
  })
  assert.deepEqual(tooLong.ends, ['error'])
  assert.equal(tooLong.attempts, 1)
})

test('a recognized input-content block is not retried even when the provider opts into invalid-request retries', async () => {
  const listeners = new Map()
  installModels({
    ctx: { on: (name, fn) => listeners.set(name, fn) },
    state: { bots: {} },
    isBotSession: () => true,
  })
  const run = listeners.get('agent/request-error')
  const retryPolicy = resolveRetryPolicy({ mode: 'normal', retryableCodes: ['INVALID_REQUEST'] }, 'mock')
  const request = {
    agent: { id: 's1' }, turn: 1, step: 1, provider: 'mock', retryPolicy,
    signal: new AbortController().signal,
  }
  const failure = { code: 'INVALID_REQUEST', message: '400: {"code":"data_inspection_failed"}' }
  const retry = async () => ({ kind: 'retry' })
  assert.deepEqual(await run({ ...request, failure: { code: 'INVALID_REQUEST', message: '400: ordinary request error' } }, retry), { kind: 'retry' })
  assert.equal(await run({ ...request, failure }, retry), undefined)
  assert.equal(await run({ ...request, failure: { code: 'BAD_REQUEST', message: '{"error":{"code":"content_policy_violation"}}' } }, retry), undefined)

  // Fatal HTTP-shaped failures normalize before the `always` retry policy gate.
  const alwaysPolicy = resolveRetryPolicy({ mode: 'always' }, 'mock')
  const alwaysReq = { ...request, retryPolicy: alwaysPolicy }
  const fatalHttpFailures = [
    { code: 'HTTP_401', message: '401 Unauthorized' },
    { code: 'HTTP_413', message: '413 Payload Too Large' },
    { code: 'HTTP_400', message: '400 ordinary invalid request' },
    { code: 'HTTP_400', message: '400 {"error":{"code":"content_policy_violation"}}' },
    { code: 'BAD_REQUEST', message: '{"error":{"code":"content_policy_violation"}}' },
    { code: 'HTTP_400', message: '400 messages.2: tool_use ids were found without tool_result blocks' },
    { code: 'HTTP_400', message: '400 prompt is too long: 210000 tokens > 200000 maximum' },
  ]
  for (const fatal of fatalHttpFailures) {
    assert.equal(await run({ ...alwaysReq, failure: fatal }, async () => undefined), undefined, fatal.code)
  }
})

test('group overload retries count toward ALWAYS_RETRY_MAX per step', async () => {
  const listeners = new Map()
  const warnings = []
  installModels({
    ctx: {
      on: (name, fn) => listeners.set(name, fn),
      llm: { providerRetryPolicy: () => resolveRetryPolicy({ mode: 'normal', maxRetries: 1, backoff: fastBackoff }, 'mock') },
    },
    state: { bots: {} },
    groupOwners: new Map([['g1', { roomId: 'r1', botId: 'b1' }]]),
    isBotSession: () => true,
    config: { llmRetryBackoff: fastBackoff },
    warn: (...args) => warnings.push(args.join(' ')),
  })
  const run = listeners.get('agent/request-error')
  const agent = {
    id: 'g1',
    session: {
      snapshotEvents: () => { throw new Error('deprecated snapshotEvents() must not be called') },
    },
  }
  const signal = new AbortController().signal
  const policy = resolveRetryPolicy({ mode: 'normal', maxRetries: ALWAYS_RETRY_MAX - 1, backoff: fastBackoff }, 'mock')

  // Simulate ALWAYS_RETRY_MAX - 1 retries already granted by DSH downstream on the same step.
  for (let i = 0; i < ALWAYS_RETRY_MAX - 1; i += 1) {
    assert.deepEqual(
      await run({ agent, turn: 1, step: 1, provider: 'mock', failure: { code: 'SERVER', message: 'overloaded' }, retryPolicy: policy, signal }, async () => ({ kind: 'retry' })),
      { kind: 'retry' },
    )
  }
  // Only 1 budget slot remains before ALWAYS_RETRY_MAX (10) is hit.
  assert.deepEqual(
    await run({ agent, turn: 1, step: 1, provider: 'mock', failure: { code: 'SERVER', message: 'overloaded' }, retryPolicy: policy, signal }, async () => undefined),
    { kind: 'retry' },
  )
  assert.equal(
    await run({ agent, turn: 1, step: 1, provider: 'mock', failure: { code: 'SERVER', message: 'overloaded' }, retryPolicy: policy, signal }, async () => undefined),
    undefined,
  )
})

test('local-agent routes, retryPolicy mode=off, and non-group user turns do not get group overload retries', async (t) => {
  const local = await runGroupTurn(t, {
    code: 'SERVER',
    message: 'overloaded',
    failures: 2,
    localRoute: true,
    policyConfig: { mode: 'normal', maxRetries: 0, backoff: fastBackoff },
  })
  assert.deepEqual(local.ends, ['error'])
  assert.equal(local.attempts, 1)

  const off = await runGroupTurn(t, {
    code: 'SERVER',
    message: 'overloaded',
    failures: 2,
    policyConfig: { mode: 'off' },
  })
  assert.deepEqual(off.ends, ['error'])
  assert.equal(off.attempts, 1)

  const nonGroup = await runGroupTurn(t, {
    code: 'PI_AI_ERROR',
    message: 'servers are currently overloaded',
    failures: 2,
    group: false,
  })
  assert.deepEqual(nonGroup.ends, ['error'])
  assert.equal(nonGroup.attempts, 1)
})

test('group turn respects policy.retryableCodes exclusions for the normalized overload code', async (t) => {
  // The user unchecked SERVER and RATE_LIMIT in the retry editor: DSH's own short retry
  // declines, and the group overload fallback must not treat that exclusion as exhausted
  // budget — the turn fails on the first attempt.
  const excludedServer = await runGroupTurn(t, {
    code: 'SERVER',
    message: 'Provider overloaded',
    failures: 3,
    policyConfig: { mode: 'normal', maxRetries: 1, backoff: fastBackoff, retryableCodes: ['TIMEOUT', 'TRANSPORT'] },
  })
  assert.deepEqual(excludedServer.ends, ['error'])
  assert.equal(excludedServer.attempts, 1)

  // pi-ai capacity overload normalizes to SERVER, so unchecking SERVER rules it out too.
  const excludedPiAi = await runGroupTurn(t, {
    code: 'PI_AI_ERROR',
    message: 'The servers are currently overloaded, please try again later.',
    failures: 3,
    policyConfig: { mode: 'normal', maxRetries: 1, backoff: fastBackoff, retryableCodes: ['TIMEOUT', 'TRANSPORT'] },
  })
  assert.deepEqual(excludedPiAi.ends, ['error'])
  assert.equal(excludedPiAi.attempts, 1)

  // SERVER still checked: the group overload fallback retries exactly as before.
  const includedServer = await runGroupTurn(t, {
    code: 'SERVER',
    message: 'Provider overloaded',
    failures: 2,
    policyConfig: { mode: 'normal', maxRetries: 1, backoff: fastBackoff, retryableCodes: ['SERVER', 'TIMEOUT'] },
  })
  assert.deepEqual(includedServer.ends, ['completed'])
  assert.equal(includedServer.attempts, 3)
})

test('group turn honors Retry-After even when the user set a small llmRetryBackoff.maxDelayMs', async (t) => {
  // fastBackoff.maxDelayMs is 4ms. Without the GROUP_OVERLOAD_BACKOFF window floor, a 45s
  // Retry-After exceeds it, retryDelayMs returns undefined, and the overload retry is
  // silently skipped. With the floor the wait is honored (and abortable).
  const start = Date.now()
  const { attempts, ends, warnings } = await runGroupTurn(t, {
    code: 'PI_AI_ERROR',
    message: 'servers are currently overloaded',
    providerRetryAfterMs: 45_000,
    failures: 5,
    stopAtAttempt: 1,
  })
  assert.deepEqual(ends, ['aborted'])
  assert.equal(attempts, 1)
  assert.ok(warnings.some(line => /wait 45000ms/.test(line)), `Retry-After must be honored, got: ${warnings.join('\n')}`)
  assert.ok(Date.now() - start < 2000, 'abort must interrupt the honored Retry-After wait promptly')
})
