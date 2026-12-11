import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { isContentModerationFailure, normalizeFailureCode } from '../src/host/overload.js'
import { turnFailure } from '../src/host/turns.js'

const claudeApiError = "API Error: Opus 4.6 can't help with this. Start a new session to continue."
const claudePolicyUrl = 'https://www.anthropic.com/legal/aup'

for (const [name, message] of [
  ['Claude Code refusal with a policy link on a following line', [claudeApiError, '', `Send feedback with /feedback or learn more: ${claudePolicyUrl}`].join('\n')],
  ['Claude Code refusal with an inline policy link', `${claudeApiError} Learn more: ${claudePolicyUrl}`],
  ['older Claude Code refusal', `Claude Code is unable to respond to this request, which appears to violate our Usage Policy (${claudePolicyUrl}).`],
  ['older refusal with a content or safety policy variant', 'Unable to respond to this request, which appears to violate the Safety Policy.'],
  ['input rejected due to a policy violation', 'Input blocked due to a violation of our usage policy.'],
  ['request refused due to a policy violation without an article', 'This request was refused due to violation of the acceptable use policy.'],
]) {
  test(`local CLI classifies ${name} as a content block`, () => {
    const error = { code: 'LOCAL_AGENT_ERROR', message }
    assert.equal(turnFailure(error).code, 'INPUT_CONTENT_BLOCKED')
    assert.equal(isContentModerationFailure(error), true)
  })
}

test('local CLI policy refusals report input blocks without matching ordinary CLI errors', () => {
  const local = error => ({ code: 'LOCAL_AGENT_ERROR', ...error })
  for (const error of [
    { message: 'This content was flagged for possible safety risk.' },
    { message: 'API Error: Your request was rejected as a result of our safety system.' },
    { message: 'Input refused due to the content moderation policy.' },
    { message: 'This request violates our acceptable use policy.' },
    { message: '该输入因内容安全策略被拒绝。' },
    { providerCode: 'usage_policy_violation' },
    { errorCode: 'content_filter' },
    { type: 'safety_violation' },
    { error: { type: 'moderation_blocked' } },
    { message: 'HTTP 400: {"error":{"code":"data_inspection_failed"}}' },
  ]) {
    assert.equal(turnFailure(local(error)).code, 'INPUT_CONTENT_BLOCKED', JSON.stringify(error))
    assert.equal(isContentModerationFailure(local(error)), true)
  }
  for (const error of [
    { message: 'Process crashed with a runtime exception' },
    { message: "API Error: helper can't help with this." },
    { message: claudeApiError },
    { message: `${claudeApiError} Learn more: https://www.anthropic.com/legal/aup-preview` },
    { message: `Process crashed with a runtime exception\nAssertionError: expected '${claudeApiError} ${claudePolicyUrl}'\n    at test (example.js:12:4)` },
    { message: 'Input blocked due to a violation of the sandbox policy.' },
    { message: 'Claude Code is unable to respond to this request, which appears to violate the approval policy.' },
    { message: 'Permission denied by sandbox policy: EACCES' },
    { message: 'Request rejected by security policy' },
    { message: 'Blocked by approval policy' },
    { message: 'Unsupported parameter content_filter', status: 400 },
    { message: 'Unknown flag --safety-policy' },
    { message: 'AssertionError: expected "This request was blocked by the safety system."' },
    { message: 'Context length exceeded. The request was rejected by the content filter.' },
    ...[401, 402, 403, 413, 429, 500].map(status => ({ status, message: 'This request was blocked by the safety system.' })),
  ]) {
    assert.equal(normalizeFailureCode(local(error)), 'LOCAL_AGENT_ERROR', JSON.stringify(error))
    assert.equal(isContentModerationFailure(local(error)), false)
  }
  for (const status of [503, 529]) {
    assert.equal(normalizeFailureCode(local({ status, providerCode: 'safety_violation' })), 'LOCAL_AGENT_BUSY')
  }
  for (const code of ['INVALID_REQUEST', 'LOCAL_AGENT_BUSY', 'TIMEOUT']) {
    assert.equal(normalizeFailureCode({ code, message: 'This request was blocked by the safety system.' }), code)
  }
})

test('local CLI ignores quoted refusal lines inside a multiline failure', () => {
  const refusal = 'Your prompt was blocked by the safety system.'
  for (const message of [
    `The command failed. Last output:\n${refusal}\nProcess exited with code 1.`,
    `Error:\n${refusal}`,
  ]) {
    const error = { code: 'LOCAL_AGENT_ERROR', message }
    assert.equal(normalizeFailureCode(error), 'LOCAL_AGENT_ERROR')
    assert.equal(isContentModerationFailure(error), false)
  }
  assert.equal(normalizeFailureCode({ code: 'LOCAL_AGENT_ERROR', message: `Internal error\r\n${refusal}` }), 'INPUT_CONTENT_BLOCKED')
})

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
  assert.equal(codeOf('422 {"code":"data_inspection_failed"}', 422), 'INVALID_REQUEST')
  assert.equal(codeOf('413 {"code":"data_inspection_failed"}', 413), 'REQUEST_TOO_LARGE')
  assert.equal(codeOf('400 {"code":"data_inspection_failed"}', 400, 'CONTENT_REFUSED'), 'CONTENT_REFUSED')
  assert.equal(codeOf('403 content_policy_violation', 403, 'AUTH'), 'CONTENT_POLICY')
})

test('turnFailure classifies common 400/413/404 provider errors into specific codes and extracts HTTP status', () => {
  const toolHistory = turnFailure({
    code: 'INVALID_REQUEST',
    message: '400 messages.11.1: `tool_use` ids were found without `tool_result` blocks immediately after: call_50fb',
  })
  assert.equal(toolHistory.code, 'TOOL_HISTORY_INVALID')
  assert.equal(toolHistory.status, 400)

  const anthropicOverflow = turnFailure({
    code: 'INVALID_REQUEST',
    message: '400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 210432 tokens > 200000 maximum"}}',
  })
  assert.equal(anthropicOverflow.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(anthropicOverflow.status, 400)

  const geminiOverflow = turnFailure({
    code: 'INVALID_REQUEST',
    message: '400 The input token count (1050000) exceeds the maximum number of tokens allowed (1048576).',
  })
  assert.equal(geminiOverflow.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(geminiOverflow.status, 400)

  const tooLarge = turnFailure({
    code: 'INVALID_REQUEST',
    message: '413 Payload Too Large: request body size exceeds limit',
  })
  assert.equal(tooLarge.code, 'REQUEST_TOO_LARGE')
  assert.equal(tooLarge.status, 413)

  const unsupportedImage = turnFailure({
    code: 'INVALID_REQUEST',
    status: 400,
    message: '{"error":{"message":"This model does not support image inputs."}}',
  })
  assert.equal(unsupportedImage.code, 'UNSUPPORTED_CONTENT')
  assert.equal(unsupportedImage.status, 400)

  const missingModel = turnFailure({
    code: 'HTTP_404',
    message: '{"error":{"code":"model_not_found","message":"The model `gpt-nope` does not exist"}}',
  })
  assert.equal(missingModel.code, 'UNKNOWN_MODEL')
  assert.equal(missingModel.status, 404)

  const rateLimitTokens = turnFailure({
    code: 'INVALID_REQUEST',
    status: 400,
    message: 'Rate limit exceeded: 10000 tokens per minute',
  })
  assert.equal(rateLimitTokens.code, 'INVALID_REQUEST')

  // Output-limit config errors mentioning maximum context length must stay INVALID_REQUEST, not CONTEXT_WINDOW_EXCEEDED.
  const maxTokensErr = turnFailure({
    code: 'INVALID_REQUEST',
    status: 400,
    message: '400 max_tokens is too large: maximum context length is 128000 tokens',
  })
  assert.equal(maxTokensErr.code, 'INVALID_REQUEST')
  const maxCompletionErr = turnFailure({
    code: 'INVALID_REQUEST',
    status: 400,
    message: '400 max_completion_tokens exceeds maximum context length',
  })
  assert.equal(maxCompletionErr.code, 'INVALID_REQUEST')
  // Real OpenAI overflow mentioning completion tokens in the breakdown and combined input+max_tokens still classify as CONTEXT_WINDOW_EXCEEDED.
  const realOpenAiOverflow = turnFailure({
    code: 'INVALID_REQUEST',
    status: 400,
    message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens (125000 in the messages, 5000 in the completion).",
  })
  assert.equal(realOpenAiOverflow.code, 'CONTEXT_WINDOW_EXCEEDED')
  for (const wording of [
    'input length and max_tokens exceed context limit: 200000',
    'max_tokens and input length exceed context limit: 200000',
    'input length plus max_tokens exceed context limit: 200000',
    'input length, combined with max_tokens, exceeds the context limit: 200000',
  ]) {
    const combinedOverflow = turnFailure({
      code: 'INVALID_REQUEST',
      status: 400,
      message: wording,
    })
    assert.equal(combinedOverflow.code, 'CONTEXT_WINDOW_EXCEEDED', wording)
  }

  // Auth-shaped HTTP_401 / HTTP_403 / UNKNOWN+401 (including embedded status text) normalize to AUTH and blank provider text (except 403 content policy).
  const http401 = turnFailure({ code: 'HTTP_401', message: '401 invalid key sk-secret-abc' })
  assert.equal(http401.code, 'AUTH')
  assert.equal(http401.status, 401)
  assert.equal(http401.message, '')

  const unknown403 = turnFailure({ code: 'UNKNOWN', status: 403, message: 'Forbidden for key sk-secret-xyz' })
  assert.equal(unknown403.code, 'AUTH')
  assert.equal(unknown403.message, '')

  const embedded401 = turnFailure({ code: 'UNKNOWN', message: 'Request failed with status code 401: invalid key custom-secret-token' })
  assert.equal(embedded401.code, 'AUTH')
  assert.equal(embedded401.status, 401)
  assert.equal(embedded401.message, '')

  const embedded403 = turnFailure({ code: 'UNKNOWN', message: 'Error code: 403 - forbidden custom-secret-token' })
  assert.equal(embedded403.code, 'AUTH')
  assert.equal(embedded403.status, 403)
  assert.equal(embedded403.message, '')

  const http401Prefix = turnFailure({ code: 'UNKNOWN', message: 'HTTP 401 Unauthorized: bad token custom-secret-token' })
  assert.equal(http401Prefix.code, 'AUTH')
  assert.equal(http401Prefix.status, 401)
  assert.equal(http401Prefix.message, '')

  const http403Policy = turnFailure({ code: 'HTTP_403', message: '403 content_policy_violation: blocked' })
  assert.equal(http403Policy.code, 'CONTENT_POLICY')
  assert.match(http403Policy.message, /content_policy_violation/)

  const http402 = turnFailure({ code: 'HTTP_402', message: 'Payment required' })
  assert.equal(http402.code, 'QUOTA')
  assert.equal(http402.status, 402)

  // Raw HTTP_400 and BAD_REQUEST (prefixed or bare JSON) normalize structured content blocks to INPUT_CONTENT_BLOCKED and generic 400 to INVALID_REQUEST.
  assert.equal(turnFailure({ code: 'HTTP_400', message: '400 ordinary invalid request' }).code, 'INVALID_REQUEST')
  assert.equal(turnFailure({ code: 'HTTP_400', message: '400 {"error":{"code":"content_policy_violation"}}' }).code, 'INPUT_CONTENT_BLOCKED')
  assert.equal(turnFailure({ code: 'BAD_REQUEST', message: '400 {"error":{"code":"content_policy_violation"}}' }).code, 'INPUT_CONTENT_BLOCKED')
  assert.equal(turnFailure({ code: 'BAD_REQUEST', message: '{"error":{"code":"content_policy_violation"}}' }).code, 'INPUT_CONTENT_BLOCKED')
  assert.equal(turnFailure({ code: 'BAD_REQUEST', message: '500 {"error":{"code":"content_policy_violation"}}' }).code, 'INVALID_REQUEST')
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
