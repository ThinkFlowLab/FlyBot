import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { isContentModerationFailure } from '../src/host/overload.js'
import { turnFailure } from '../src/host/turns.js'

test('the pinned OpenAI-compatible adapter exposes a content inspection block, not a generic repairable 400', async t => {
  const gateway = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    if (body.includes('historical test marker')) {
      response.writeHead(400, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { code: 'data_inspection_failed', message: 'Input text data may contain inappropriate content' } }))
      return
    }
    if (body.includes('generic error marker')) {
      response.writeHead(400, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { code: 'invalid_request_error', message: 'Unknown parameter' } }))
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end([
      { choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n')
  })
  gateway.listen(0, '127.0.0.1')
  t.after(() => { gateway.closeAllConnections(); gateway.close() })
  await once(gateway, 'listening')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(PiAi, {
    providers: { fixture: {
      api: 'openai-completions',
      baseURL: `http://127.0.0.1:${gateway.address().port}/v1`,
      headers: { Authorization: 'Bearer fixture-key' },
      models: [{ id: 'fixture-model' }],
    } },
  })
  const finish = async (...texts) => {
    const messages = texts.map(text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    for await (const chunk of ctx.llm.stream({ provider: 'fixture', model: 'fixture-model', messages })) {
      if (chunk.type === 'finish') return chunk.reason
    }
    assert.fail('expected a terminal chunk')
  }
  const ordinary = 'A new ordinary question'
  assert.equal((await finish(ordinary)).kind, 'stop')
  const failed = await finish('historical test marker', ordinary)
  assert.equal(failed.kind, 'error')
  assert.equal(failed.failure.code, 'INVALID_REQUEST')
  assert.match(failed.failure.message, /data_inspection_failed/)
  assert.equal(turnFailure(failed.failure).code, 'INPUT_CONTENT_BLOCKED', JSON.stringify(failed.failure))
  assert.equal(turnFailure((await finish('generic error marker')).failure).code, 'INVALID_REQUEST')
  assert.equal((await finish(ordinary)).kind, 'stop')
})

test('only an explicit provider inspection code identifies a rejected request', () => {
  const codeOf = (message, status, code = 'INVALID_REQUEST') => turnFailure({ message, status, code }).code
  assert.equal(codeOf('400 {"code":"data_inspection_failed","message":"blocked"}'), 'INPUT_CONTENT_BLOCKED')
  assert.equal(codeOf('{"error":{"type":"data_inspection_failed","message":"blocked"}}', 400), 'INPUT_CONTENT_BLOCKED')
  assert.equal(codeOf('400 Bad Request'), 'INVALID_REQUEST')
  assert.equal(codeOf('400 {"error":{"code":"invalid_request_error","message":"Unknown value data_inspection_failed"}}'), 'INVALID_REQUEST')
  assert.equal(codeOf('400 {"error":{"code":"invalid_request_error","message":"\\"code\\":\\"data_inspection_failed\\""}}'), 'INVALID_REQUEST')
  assert.equal(codeOf('413 {"code":"data_inspection_failed"}', 413), 'INVALID_REQUEST')
  assert.equal(codeOf('400 {"code":"data_inspection_failed"}', 400, 'CONTENT_REFUSED'), 'CONTENT_REFUSED')
  assert.equal(codeOf('403 content_policy_violation', 403, 'AUTH'), 'CONTENT_POLICY')
})

test('inputContentBlocked recognizes explicit 400 structured moderation codes including embedded JSON without over-matching plain messages', () => {
  const codeOf = (message, status, code = 'INVALID_REQUEST') => turnFailure({ message, status, code }).code

  for (const modCode of ['data_inspection_failed', 'content_filter', 'content_policy_violation', 'sensitive_words_detected', 'input_content_blocked']) {
    assert.equal(codeOf(`400 {"error":{"code":"${modCode}","message":"blocked"}}`), 'INPUT_CONTENT_BLOCKED', modCode)
    assert.equal(codeOf(`400 Bad Request: {"error":{"type":"${modCode.toUpperCase()}","message":"blocked"}} (req-1)`), 'INPUT_CONTENT_BLOCKED', `${modCode} embedded uppercase`)
    assert.equal(codeOf(`openai-completions API error (400): {"error":{"code":"${modCode}"}}`, 400), 'INPUT_CONTENT_BLOCKED', `${modCode} api error prefix`)
  }

  // Ordinary 400 errors that merely mention moderation codes inside message text must stay INVALID_REQUEST.
  assert.equal(codeOf('400 {"error":{"code":"invalid_request_error","message":"Unsupported parameter content_filter"}}'), 'INVALID_REQUEST')
  assert.equal(codeOf('400 Bad Request: {"error":{"code":"invalid_request_error","message":"\\"code\\":\\"sensitive_words_detected\\""}}'), 'INVALID_REQUEST')
  // HTTP 403 keeps CONTENT_POLICY (never rewritten to INPUT_CONTENT_BLOCKED).
  assert.equal(codeOf('403 {"error":{"code":"content_policy_violation"}}', 403, 'AUTH'), 'CONTENT_POLICY')
  assert.equal(codeOf('403 {"error":{"code":"content_policy_violation"}}', 403, 'INVALID_REQUEST'), 'INVALID_REQUEST')
})

test('isContentModerationFailure identifies structured and 400/403 policy rejections while excluding overflows and ordinary errors', () => {
  assert.equal(isContentModerationFailure({ code: 'INVALID_REQUEST', status: 400, message: '400 {"error":{"code":"data_inspection_failed"}}' }), true)
  assert.equal(isContentModerationFailure({ code: 'INVALID_REQUEST', status: 400, message: '400 Bad Request: {"error":{"code":"content_filter"}}' }), true)
  assert.equal(isContentModerationFailure({ code: 'AUTH', status: 403, message: '403 content_policy_violation' }), true)
  assert.equal(isContentModerationFailure({ code: 'CONTENT_REFUSED', message: 'model refused' }), true)
  assert.equal(isContentModerationFailure({ code: 'INVALID_REQUEST', status: 400, message: '请求触发内容安全风险规则' }), true)
  assert.equal(isContentModerationFailure({ code: 'INVALID_REQUEST', status: 403, message: 'Blocked by content policy' }), true)
  assert.equal(isContentModerationFailure({ code: 'INVALID_REQUEST', message: '400 内容审计未通过' }), true)

  assert.equal(isContentModerationFailure({ code: 'INVALID_REQUEST', status: 400, message: '400 {"error":{"code":"invalid_request_error","message":"Unknown parameter"}}' }), false)
  assert.equal(isContentModerationFailure({ code: 'INVALID_REQUEST', status: 500, message: 'content_policy_violation' }), false)
  assert.equal(isContentModerationFailure({ code: 'INVALID_REQUEST', status: 413, message: '413 Payload Too Large' }), false)
  assert.equal(isContentModerationFailure({ code: 'INVALID_REQUEST', message: 'content_policy_violation' }), false)
  assert.equal(isContentModerationFailure({ code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: 'maximum context length is 128000 tokens' }), false)
  assert.equal(isContentModerationFailure({ code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: '400 content_filter echoed inside overflow error' }), false)
  assert.equal(isContentModerationFailure({ code: 'INVALID_REQUEST', status: 400, message: '400 {"error":{"code":"invalid_request_error","message":"Unsupported parameter content_filter"}}' }), false)
  assert.equal(isContentModerationFailure({ code: 'INVALID_REQUEST', status: 400, message: '413 content_policy_violation' }), false)
  assert.equal(isContentModerationFailure(null), false)
  assert.equal(isContentModerationFailure(undefined), false)
})

test('parseEmbeddedJsonObject handles pathological malformed braces in linear time and ignores truncated outer JSON', () => {
  const codeOf = (message, status = 400) => turnFailure({ message, status, code: 'INVALID_REQUEST' }).code
  const started = performance.now()
  assert.equal(codeOf(`400 ${'{'.repeat(100_000)}`), 'INVALID_REQUEST')
  assert.equal(codeOf(`400 ${'{'.repeat(5_000)}${'}'.repeat(5_000)}`), 'INVALID_REQUEST')
  const elapsedMs = performance.now() - started
  assert.ok(elapsedMs < 1000, `malformed brace payloads must scan linearly, took ${elapsedMs.toFixed(1)}ms`)

  // A truncated outer JSON error must not slide into an inner quoted `{"code":"content_filter"}` fragment.
  const truncated = '400 {"error":{"code":"invalid_request_error","message":"echoed {\\"code\\":\\"content_filter\\"} and {\"code\":\"content_filter\"} ...[truncated'
  assert.equal(codeOf(truncated), 'INVALID_REQUEST')
})
