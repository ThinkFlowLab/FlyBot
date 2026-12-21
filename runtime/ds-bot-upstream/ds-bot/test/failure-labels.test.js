import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ZH } from '../src/client/locales/zh.js'
import { extractProviderReason, failureLabel, failureLabelWithStatus, knownFailure, shouldShowProviderReason } from '../src/client/diagnostics.js'

test('credential and account failures have short words, in both languages', () => {
  const labels = {
    MISSING_CREDENTIAL: 'The model has no API key',
    INVALID_CREDENTIAL: 'The API key is not in the right format',
    ACCOUNT_SIGN_IN_REQUIRED: 'The DeepSeek account needs a sign-in',
    ACCOUNT_SIGNED_OUT: 'The DeepSeek account is signed out',
    ACCOUNT_TOKEN_INVALID: 'The DeepSeek account sign-in has expired',
    INPUT_CONTENT_BLOCKED: 'The model service blocked this input',
    REQUEST_TOO_LARGE: 'The request is too large for the model service',
    TOOL_HISTORY_INVALID: 'The conversation history has an incomplete tool call',
    UNKNOWN_MODEL: 'This model is unavailable or not found',
    UNSUPPORTED_CONTENT: 'This model does not support part of the message',
    TURN_PAUSED_LOOP: 'Paused to prevent a repeating loop',
    TURN_PAUSED_SWITCH_LIMIT: 'Paused after repeated automatic part switches',
  }
  for (const [code, label] of Object.entries(labels)) {
    assert.equal(failureLabel(code, 'llm-deepseek: no API key for provider route'), label)
    assert.ok(Object.hasOwn(ZH, label), label)
  }
})

test('an unknown code has no short words, and its label falls back to the message', () => {
  assert.equal(knownFailure('SOMETHING_NEW'), undefined)
  assert.equal(knownFailure(undefined), undefined)
  assert.equal(knownFailure('toString'), undefined)
  assert.equal(failureLabel('SOMETHING_NEW', 'raw text'), 'raw text')
  assert.equal(failureLabel('SOMETHING_NEW', ''), 'SOMETHING_NEW')
})

test('extractProviderReason unwraps JSON, HTML, prefixes, strips request_id, hides AUTH, and skips bare noise', () => {
  assert.equal(
    extractProviderReason('400 {"error":{"type":"invalid_request_error","message":"messages.11.1: tool_use ids were found without tool_result blocks (request_id: req-123)"}}', 'INVALID_REQUEST'),
    'messages.11.1: tool_use ids were found without tool_result blocks',
  )
  assert.equal(
    extractProviderReason('INVALID_REQUEST 400: BadRequestError: Unknown parameter: reasoning_effort', 'INVALID_REQUEST'),
    'Unknown parameter: reasoning_effort',
  )
  assert.equal(
    extractProviderReason('502 <!doctype html><html><head><title>502 Bad Gateway</title></head><body>nginx</body></html>', 'SERVER'),
    '',
  )
  assert.equal(
    extractProviderReason('502 <!doctype html><html><head><title>Origin DNS error</title></head><body>cf</body></html>', 'SERVER'),
    'Origin DNS error',
  )
  assert.equal(extractProviderReason('400 status code (no body)', 'INVALID_REQUEST'), '')
  assert.equal(extractProviderReason('400 Bad Request', 'INVALID_REQUEST'), '')
  assert.equal(extractProviderReason('Invalid api key sk-secret-123', 'AUTH'), '')
  assert.equal(extractProviderReason('Invalid api key sk-secret-123', 'HTTP_401', 401), '')
  assert.equal(extractProviderReason('Forbidden sk-secret-123', 'UNKNOWN', 403), '')
  assert.equal(shouldShowProviderReason('AUTH'), false)
  assert.equal(shouldShowProviderReason('HTTP_401', 401), false)
  assert.equal(shouldShowProviderReason('UNKNOWN', 403), false)
  assert.equal(shouldShowProviderReason('INVALID_REQUEST'), true)
  assert.equal(shouldShowProviderReason('RATE_LIMIT'), false)
  assert.equal(failureLabel('HTTP_401', 'Bearer sk-secret-123'), 'The API key was rejected')
  assert.equal(failureLabel('UNKNOWN', 'Bearer sk-secret-123', 403), 'The API key was rejected')
  assert.equal(failureLabelWithStatus('HTTP_401', 401, 'Bearer sk-secret-123'), 'The API key was rejected (401)')
  assert.equal(failureLabelWithStatus('INVALID_REQUEST', 400), 'The model service refused the request (400)')
  assert.equal(failureLabelWithStatus('REQUEST_TOO_LARGE', 413), 'The request is too large for the model service (413)')
})

test('plain-text stderr keeps its source marker while structured payloads drop noise prefixes', () => {
  // A stderr source marker is information: stripping "CUDA:" would misattribute the
  // reason to the model service. Only a successfully unwrapped JSON/HTML payload or a
  // prefix carrying its HTTP status makes a screaming-snake token noise.
  assert.equal(
    extractProviderReason('CUDA: out of memory', 'LOCAL_AGENT_EXIT'),
    'CUDA: out of memory',
  )
  // (No Chinese locale is installed in this test, so the wrapper prints verbatim;
  // the localized forms are asserted in turn-error.test.js and the phone tests.)
  assert.equal(
    extractProviderReason('Claude Code exited with code 1: CUDA: out of memory', 'LOCAL_AGENT_EXIT'),
    'Claude Code exited with code 1: CUDA: out of memory',
  )
  assert.equal(
    extractProviderReason('CUDA: {"error":{"message":"out of memory"}}', 'LOCAL_AGENT_EXIT'),
    'out of memory',
  )
  assert.equal(
    extractProviderReason('INVALID_REQUEST 400: Unknown parameter: reasoning_effort', 'INVALID_REQUEST'),
    'Unknown parameter: reasoning_effort',
  )
  assert.equal(
    extractProviderReason('OOM Killer: process terminated', 'LOCAL_AGENT_EXIT'),
    'OOM Killer: process terminated',
  )
  // Bracketed CLI log prefixes (e.g. "[Errno 2]", "[ERROR]") are plain text, not JSON payloads.
  assert.equal(
    extractProviderReason("Antigravity did not switch to the model x: [Errno 2] No such file or directory. Pick another model in the Bot's settings.", 'LOCAL_AGENT_MODEL'),
    'Antigravity did not switch to the model x: [Errno 2] No such file or directory',
  )
  assert.equal(
    extractProviderReason('Codex could not start: [ERROR] binary missing', 'LOCAL_AGENT_EXIT'),
    'Codex could not start: [ERROR] binary missing',
  )
  // Empty/opaque JSON payloads still drop cleanly without a dangling colon.
  assert.equal(
    extractProviderReason('Antigravity did not switch to the model x: {"status":500,"extra":{}}', 'LOCAL_AGENT_MODEL'),
    'Antigravity did not switch to the model x',
  )
  assert.equal(
    extractProviderReason('Antigravity did not switch to the model x: []', 'LOCAL_AGENT_MODEL'),
    'Antigravity did not switch to the model x',
  )
})
