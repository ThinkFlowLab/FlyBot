import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { deliverCodeModeNotice, installBotCodeMode } from '../src/host/bot-code-mode.js'
import {
  projectMessagesFromScriptRuns,
  projectScriptRunsAsDirectToolCalls,
} from '../src/host/code-mode/projection.js'

const toolCallIdOf = message => message.toolCallId ?? message.callId ?? message.source?.callId

function assertValidLlmHistory(messages) {
  const seenToolCallIds = new Set()
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.role === 'assistant') {
      assert.ok(Array.isArray(msg.content) && msg.content.length > 0, `assistant message at ${i} must not be empty`)
      const calls = msg.content.filter(block => block?.type === 'tool-call')
      for (const block of calls) {
        assert.notEqual(block.name, 'run_code', 'projected history must not contain run_code')
        assert.notEqual(block.name, 'wait_for_script', 'projected history must not contain wait_for_script')
        assert.ok(typeof block.id === 'string' && block.id.length > 0)
        seenToolCallIds.add(block.id)
      }
      if (calls.length > 0) {
        const expectedIds = calls.map(c => c.id)
        const actualIds = []
        for (let j = 1; j <= calls.length; j++) {
          const next = messages[i + j]
          assert.equal(next?.role, 'tool', `expected role: 'tool' at index ${i + j} for assistant at ${i}`)
          actualIds.push(toolCallIdOf(next))
        }
        assert.deepEqual(actualIds, expectedIds, `tool results must match tool calls immediately after assistant at ${i}`)
        i += calls.length
      }
    } else if (msg.role === 'tool') {
      assert.fail(`unexpected orphan role: 'tool' message at index ${i} (${toolCallIdOf(msg)})`)
    }
  }
  return seenToolCallIds
}

const makeUser = text => createUserMessage({
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
})

const makeAssistant = content => createAssistantMessage({
  content,
  source: { provider: 'mock', model: 'mock-model' },
})

const makeToolResult = (callId, text, isError = false) => createToolResultMessage({
  callId,
  content: [{ type: 'text', text }],
  isError,
})

test('deliverCodeModeNotice uses followup when idle, inject when running, and handles missing/disposed agents safely', async () => {
  const followups = []
  const injects = []
  const warnings = []

  const idleAgent = {
    status: 'idle',
    followup: msg => { followups.push(msg) },
    inject: msg => { injects.push(msg) },
  }
  assert.equal(deliverCodeModeNotice(idleAgent, 'Script finished'), true)
  assert.equal(followups.length, 1)
  assert.equal(injects.length, 0)
  assert.equal(followups[0].role, 'user')
  assert.equal(typeof followups[0].id, 'string')
  assert.deepEqual(followups[0].content, [{ type: 'text', text: 'Script finished' }])
  assert.deepEqual(followups[0].source, { kind: 'code-mode', internal: true })
  assert.equal(Object.isFrozen(followups[0]), true)

  const runningAgent = {
    status: 'running',
    followup: msg => { followups.push(msg) },
    inject: msg => { injects.push(msg) },
  }
  assert.equal(deliverCodeModeNotice(runningAgent, 'Progress ping'), true)
  assert.equal(injects.length, 1)
  assert.equal(followups.length, 1)
  assert.equal(injects[0].role, 'user')
  assert.deepEqual(injects[0].content, [{ type: 'text', text: 'Progress ping' }])
  assert.deepEqual(injects[0].source, { kind: 'code-mode', internal: true })

  // Fallback to followup when inject is absent on a running agent.
  const followupOnly = { status: 'running', followup: msg => { followups.push(msg) } }
  assert.equal(deliverCodeModeNotice(followupOnly, 'Fallback followup'), true)
  assert.equal(followups.length, 2)

  // Fallback to enqueue for minimal test stubs.
  const enqueued = []
  const stubAgent = { enqueue: msg => { enqueued.push(msg) } }
  assert.equal(deliverCodeModeNotice(stubAgent, 'Stub delivery'), true)
  assert.equal(enqueued.length, 1)
  assert.equal(enqueued[0].role, 'user')

  // Missing, disposed, or empty inputs do not crash.
  assert.equal(deliverCodeModeNotice(undefined, 'hello'), false)
  assert.equal(deliverCodeModeNotice(null, 'hello'), false)
  assert.equal(deliverCodeModeNotice({}, 'hello'), false)
  assert.equal(deliverCodeModeNotice({ status: 'idle', ctx: { fiber: { disposed: true } }, followup: () => assert.fail('must not call') }, 'hello'), false)
  assert.equal(deliverCodeModeNotice(idleAgent, ''), false)

  // Synchronous throw and async rejection are caught and reported via warn.
  const throwingAgent = { status: 'idle', followup: () => { throw new Error('sync boom') } }
  assert.equal(deliverCodeModeNotice(throwingAgent, 'boom', (...args) => warnings.push(args)), false)
  assert.equal(warnings.length, 1)

  const rejectingAgent = { status: 'running', inject: () => Promise.reject(new Error('async boom')) }
  assert.equal(deliverCodeModeNotice(rejectingAgent, 'boom', (...args) => warnings.push(args)), true)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(warnings.length, 2)
})

test('installBotCodeMode delivers background notices via followup/inject, ignores disposed agents, and wires rt.projectCodeModeHistory', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())

  let capturedOptions
  const fakePlugin = {
    apply(_scopeCtx, _config, options) {
      capturedOptions = options
      return { disposeSync() {} }
    },
  }

  const followups = []
  const injects = []
  const agent = {
    status: 'idle',
    session: { id: 'bot-notice-1' },
    followup: msg => followups.push(msg),
    inject: msg => injects.push(msg),
  }
  const agentScope = createScope(ctx, agent)
  agent.ctx = agentScope.ctx
  t.after(() => agentScope.dispose())

  let rt
  const fiber = ctx.plugin({
    name: 'test-code-mode-wakeup',
    apply(child) {
      rt = {
        ctx: child,
        isBotSession: id => id === 'bot-notice-1',
        onSaved: () => () => {},
        warn: () => {},
      }
      installBotCodeMode(rt, { ctx: child, plugin: fakePlugin, config: { mode: 'script' } })
    },
  })
  await fiber

  rt.scopeCodeMode(agent)
  assert.equal(typeof rt.projectCodeModeHistory, 'function')
  assert.ok(capturedOptions, 'plugin.apply must receive callbacks')

  // Idle agent wakes via followup.
  capturedOptions.onBackgroundComplete({
    sessionId: 'bot-notice-1',
    toolCallId: 'rc-bg-1',
    status: 'completed',
    blocks: [{ type: 'text', text: 'all green' }],
    closingLine: '[Script completed · 1.0 s · 1 call]',
  })
  assert.equal(followups.length, 1)
  assert.equal(injects.length, 0)
  assert.equal(followups[0].role, 'user')
  assert.deepEqual(followups[0].source, { kind: 'code-mode', internal: true })
  assert.match(followups[0].content[0].text, /\[Background script rc-bg-1 completed\]/)
  assert.match(followups[0].content[0].text, /all green/)

  // Running agent receives mid-turn notify via inject.
  agent.status = 'running'
  capturedOptions.onNotify({
    sessionId: 'bot-notice-1',
    toolCallId: 'rc-bg-1',
    message: '50% done',
  })
  assert.equal(injects.length, 1)
  assert.equal(followups.length, 1)
  assert.deepEqual(injects[0].source, { kind: 'code-mode', internal: true })
  assert.equal(injects[0].content[0].text, '[Script notify (rc-bg-1)]: 50% done')

  // Disposed agent receives no further notices and does not throw.
  ctx.emit('agent/disposed', { agent })
  capturedOptions.onNotify({
    sessionId: 'bot-notice-1',
    toolCallId: 'rc-bg-1',
    message: 'after dispose',
  })
  assert.equal(injects.length, 1)
  assert.equal(followups.length, 1)

  // Missing sessionId does not throw.
  assert.doesNotThrow(() => capturedOptions.onNotify({
    sessionId: 'unknown-session',
    toolCallId: 'rc-bg-2',
    message: 'nobody home',
  }))

  await fiber.dispose()
  assert.equal(rt.projectCodeModeHistory, undefined)
})

test('multi-tool run_code projects cleanly into 3 direct tool-call blocks and 3 matching role:tool results in exact start order', () => {
  const userMsg = makeUser('Inspect and update src/app.js')
  const assistantRun = makeAssistant([
    { type: 'text', text: 'Let me inspect and update the file.' },
    { type: 'tool-call', id: 'rc-1', name: 'run_code', arguments: JSON.stringify({ code: '/* multi-tool */' }) },
  ])
  const runResult = makeToolResult('rc-1', 'Updated 1 line\n[Script completed · 0.4 s · 3 calls]')
  const finalAssistant = makeAssistant([{ type: 'text', text: 'Done updating src/app.js.' }])

  // Note: grep completes before read in the event log; projection must keep start order (read, grep, edit).
  const events = [
    { seq: 1, type: 'user/message', data: userMsg },
    { seq: 2, type: 'assistant/message', data: { turn: 1, step: 1, message: assistantRun } },
    { seq: 3, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:1', name: 'read', arguments: { path: 'src/app.js' } } },
    { seq: 4, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:2', name: 'grep', arguments: { pattern: 'TODO' } } },
    { seq: 5, type: 'tool/ptc-dispatch', data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:2', name: 'grep', arguments: { pattern: 'TODO' }, isError: false, content: [{ type: 'text', text: 'src/app.js:4: // TODO' }] } },
    { seq: 6, type: 'tool/ptc-dispatch', data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:1', name: 'read', arguments: { path: 'src/app.js' }, isError: false, content: [{ type: 'text', text: 'const ok = false' }] } },
    { seq: 7, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:3', name: 'edit', arguments: { path: 'src/app.js', old: 'false', next: 'true' } } },
    { seq: 8, type: 'tool/ptc-dispatch', data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:3', name: 'edit', arguments: { path: 'src/app.js', old: 'false', next: 'true' }, isError: true, content: [{ type: 'text', text: 'conflict on line 1' }] } },
    { seq: 9, type: 'tool/result', data: { turn: 1, step: 1, message: runResult } },
    { seq: 10, type: 'assistant/message', data: { turn: 1, step: 2, message: finalAssistant } },
  ]

  const fromMessages = projectMessagesFromScriptRuns([userMsg, assistantRun, runResult, finalAssistant], events)
  const fromEvents = projectScriptRunsAsDirectToolCalls(events)

  for (const projected of [fromMessages, fromEvents]) {
    assertValidLlmHistory(projected)
    assert.equal(projected.length, 6)
    assert.deepEqual(projected[0], userMsg)
    assert.deepEqual(projected[5], finalAssistant)

    const rewrittenAssistant = projected[1]
    assert.equal(rewrittenAssistant.role, 'assistant')
    assert.equal(rewrittenAssistant.content[0].text, 'Let me inspect and update the file.')
    const calls = rewrittenAssistant.content.filter(b => b.type === 'tool-call')
    assert.deepEqual(calls, [
      { type: 'tool-call', id: 'rc-1:ptc:1', name: 'read', arguments: '{"path":"src/app.js"}' },
      { type: 'tool-call', id: 'rc-1:ptc:2', name: 'grep', arguments: '{"pattern":"TODO"}' },
      { type: 'tool-call', id: 'rc-1:ptc:3', name: 'edit', arguments: '{"path":"src/app.js","old":"false","next":"true"}' },
    ])

    assert.equal(projected[2].role, 'tool')
    assert.equal(projected[2].toolCallId, 'rc-1:ptc:1')
    assert.equal(projected[2].isError, false)
    assert.deepEqual(projected[2].content, [{ type: 'text', text: 'const ok = false' }])

    assert.equal(projected[3].role, 'tool')
    assert.equal(projected[3].toolCallId, 'rc-1:ptc:2')
    assert.equal(projected[3].isError, false)
    assert.deepEqual(projected[3].content, [{ type: 'text', text: 'src/app.js:4: // TODO' }])

    assert.equal(projected[4].role, 'tool')
    assert.equal(projected[4].toolCallId, 'rc-1:ptc:3')
    assert.equal(projected[4].isError, true)
    assert.deepEqual(projected[4].content, [{ type: 'text', text: 'conflict on line 1' }])
  }
})

test('mixed batch keeps direct message_bot intact and expands run_code inline with ordered tool results', () => {
  const userMsg = makeUser('Notify Bob and check two files')
  const assistantMixed = makeAssistant([
    { type: 'tool-call', id: 'mb-1', name: 'message_bot', arguments: '{"to":"bob","text":"checking now"}' },
    { type: 'tool-call', id: 'rc-2', name: 'run_code', arguments: '{"code":"/* 2 calls */"}' },
  ])
  // Intentionally put run_code tool result before message_bot tool result to verify reordering.
  const runResult = makeToolResult('rc-2', 'checked\n[Script completed · 0.2 s · 2 calls]')
  const directResult = makeToolResult('mb-1', 'Delivered to Bob')
  const finalAssistant = makeAssistant([{ type: 'text', text: 'Notified Bob and checked both files.' }])

  const events = [
    { seq: 1, type: 'tool/ptc-dispatch', data: { rootCallId: 'rc-2', parentCallId: 'rc-2', subCallId: 'rc-2:ptc:1', name: 'read', arguments: { path: 'a.txt' }, isError: false, content: [{ type: 'text', text: 'alpha' }] } },
    { seq: 2, type: 'tool/ptc-dispatch', data: { rootCallId: 'rc-2', parentCallId: 'rc-2', subCallId: 'rc-2:ptc:2', name: 'read', arguments: { path: 'b.txt' }, isError: false, content: [{ type: 'text', text: 'beta' }] } },
  ]

  const projected = projectMessagesFromScriptRuns([userMsg, assistantMixed, runResult, directResult, finalAssistant], events)
  assertValidLlmHistory(projected)
  assert.equal(projected.length, 6)

  const calls = projected[1].content.filter(b => b.type === 'tool-call')
  assert.deepEqual(calls.map(c => [c.id, c.name]), [
    ['mb-1', 'message_bot'],
    ['rc-2:ptc:1', 'read'],
    ['rc-2:ptc:2', 'read'],
  ])
  // Direct tool result is preserved verbatim as the first tool result.
  assert.equal(projected[2], directResult)
  assert.equal(projected[3].toolCallId, 'rc-2:ptc:1')
  assert.deepEqual(projected[3].content, [{ type: 'text', text: 'alpha' }])
  assert.equal(projected[4].toolCallId, 'rc-2:ptc:2')
  assert.deepEqual(projected[4].content, [{ type: 'text', text: 'beta' }])
  assert.equal(projected[5], finalAssistant)
})

test('wait_for_script calls and results are cleanly elided without empty turns or dangling callIds', () => {
  const userMsg = makeUser('Run long build')
  const bgStartAssistant = makeAssistant([
    { type: 'tool-call', id: 'rc-bg', name: 'run_code', arguments: '{"code":"// @script: {\\"startInBackground\\":true}\\nawait tools.bash({command:\\"npm test\\"})"}' },
  ])
  const bgStartResult = makeToolResult('rc-bg', '[Script running (rc-bg) · 0.1 s · 0/1 calls]\n{"toolCallId":"rc-bg","status":"running"}')

  // First wait: still running (should be completely dropped, leaving no empty assistant turn).
  const statusAssistant = makeAssistant([
    { type: 'tool-call', id: 'wait-1', name: 'wait_for_script', arguments: '{"toolCallId":"rc-bg","action":"status"}' },
  ])
  const statusResult = makeToolResult('wait-1', '[Script running (rc-bg) · 2.0 s · 0/1 calls]\n{"toolCallId":"rc-bg","status":"running"}')

  // Second wait: completed with completion text (folded into a short note, no dangling callId).
  const completeAssistant = makeAssistant([
    { type: 'tool-call', id: 'wait-2', name: 'wait_for_script', arguments: '{"toolCallId":"rc-bg","action":"wait"}' },
  ])
  const completeResult = makeToolResult('wait-2', '42 tests passed\n[Script completed · 4.5 s · 1 call]')

  // Third wait: completed with no output and only reasoning block (dropped cleanly).
  const emptyWaitAssistant = makeAssistant([
    { type: 'reasoning', text: 'Checking again' },
    { type: 'tool-call', id: 'wait-3', name: 'wait_for_script', arguments: '{"toolCallId":"rc-bg","action":"status"}' },
  ])
  const emptyWaitResult = makeToolResult('wait-3', '(script completed with no output)\n[Script completed · 4.5 s · 1 call]')

  const finalAssistant = makeAssistant([{ type: 'text', text: 'Build succeeded.' }])

  const events = [
    { seq: 1, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'rc-bg', parentCallId: 'rc-bg', subCallId: 'rc-bg:ptc:1', name: 'bash', arguments: { command: 'npm test' } } },
    { seq: 2, type: 'tool/ptc-dispatch', data: { rootCallId: 'rc-bg', parentCallId: 'rc-bg', subCallId: 'rc-bg:ptc:1', name: 'bash', arguments: { command: 'npm test' }, isError: false, content: [{ type: 'text', text: '42 passed' }] } },
  ]

  const projected = projectMessagesFromScriptRuns([
    userMsg,
    bgStartAssistant,
    bgStartResult,
    statusAssistant,
    statusResult,
    completeAssistant,
    completeResult,
    emptyWaitAssistant,
    emptyWaitResult,
    finalAssistant,
  ], events)

  assertValidLlmHistory(projected)
  // Expect: user, expanded bash assistant, bash tool result, folded wait-2 note assistant, final assistant.
  assert.equal(projected.length, 5)
  assert.equal(projected[0], userMsg)
  assert.deepEqual(projected[1].content, [
    { type: 'tool-call', id: 'rc-bg:ptc:1', name: 'bash', arguments: '{"command":"npm test"}' },
  ])
  assert.equal(projected[2].role, 'tool')
  assert.equal(projected[2].toolCallId, 'rc-bg:ptc:1')
  assert.equal(projected[3].role, 'assistant')
  assert.equal(projected[3].content.length, 1)
  assert.equal(projected[3].content[0].type, 'text')
  assert.match(projected[3].content[0].text, /42 tests passed/)
  assert.equal(projected[4], finalAssistant)
})

test('pure-JS run_code with 0 nested dispatches (output, preflight error, empty) leaves zero dangling pairs', () => {
  const userMsg = makeUser('Compute 6 * 7')

  // 1. Pure-JS computation with text output.
  const calcAssistant = makeAssistant([
    { type: 'tool-call', id: 'rc-calc', name: 'run_code', arguments: '{"code":"text(6 * 7)"}' },
  ])
  const calcResult = makeToolResult('rc-calc', '42\n[Script completed · 0.0 s · 0 calls]')

  // 2. Preflight failure (0 dispatches, isError: true).
  const preflightAssistant = makeAssistant([
    { type: 'tool-call', id: 'rc-pre', name: 'run_code', arguments: '{"code":"await tools.nope()"}' },
  ])
  const preflightResult = makeToolResult('rc-pre', 'Unknown tool tools.nope.\nThe script did not run; no tool was called.', true)

  // 3. Empty output (0 dispatches, no output -> dropped cleanly).
  const emptyAssistant = makeAssistant([
    { type: 'tool-call', id: 'rc-empty', name: 'run_code', arguments: '{"code":"const x = 1"}' },
  ])
  const emptyResult = makeToolResult('rc-empty', '(script completed with no output)\n[Script completed · 0.0 s · 0 calls]')

  const finalAssistant = makeAssistant([{ type: 'text', text: 'The answer is 42.' }])

  const projected = projectMessagesFromScriptRuns([
    userMsg,
    calcAssistant,
    calcResult,
    preflightAssistant,
    preflightResult,
    emptyAssistant,
    emptyResult,
    finalAssistant,
  ], [])

  assertValidLlmHistory(projected)
  assert.equal(projected.length, 4)
  assert.equal(projected[0], userMsg)
  assert.equal(projected[1].role, 'assistant')
  assert.match(projected[1].content[0].text, /\[Script output\] 42/)
  assert.equal(projected[2].role, 'assistant')
  assert.match(projected[2].content[0].text, /\[Script error\] Unknown tool tools\.nope/)
  assert.equal(projected[3], finalAssistant)
})

test('unsettled ptc-dispatch-start synthesizes an error tool result to preserve strict LLM pairing invariant', () => {
  const userMsg = makeUser('Run read')
  const runAssistant = makeAssistant([
    { type: 'tool-call', id: 'rc-abort', name: 'run_code', arguments: '{"code":"await tools.read({path:\\"a\\"})"}' },
  ])
  const runResult = makeToolResult('rc-abort', 'Cancelled', true)

  const events = [
    { seq: 1, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'rc-abort', parentCallId: 'rc-abort', subCallId: 'rc-abort:ptc:1', name: 'read', arguments: { path: 'a' } } },
  ]

  const projected = projectMessagesFromScriptRuns([userMsg, runAssistant, runResult], events)
  assertValidLlmHistory(projected)
  assert.equal(projected.length, 3)
  assert.equal(projected[2].role, 'tool')
  assert.equal(projected[2].toolCallId, 'rc-abort:ptc:1')
  assert.equal(projected[2].isError, true)
  assert.match(projected[2].content[0].text, /did not complete/)
})

test('session with no run_code or wait_for_script events returns messages unchanged', () => {
  const userMsg = makeUser('Hello')
  const assistantDirect = makeAssistant([
    { type: 'tool-call', id: 'read-1', name: 'read', arguments: '{"path":"README.md"}' },
  ])
  const directResult = makeToolResult('read-1', '# DS Bot')
  const finalAssistant = makeAssistant([{ type: 'text', text: 'Here is the README.' }])
  const messages = [userMsg, assistantDirect, directResult, finalAssistant]

  const projected = projectMessagesFromScriptRuns(messages, [])
  assert.strictEqual(projected, messages)
  assertValidLlmHistory(projected)

  const fromEvents = projectScriptRunsAsDirectToolCalls([
    { seq: 1, type: 'user/message', data: userMsg },
    { seq: 2, type: 'assistant/message', data: { message: assistantDirect } },
    { seq: 3, type: 'tool/result', data: { message: directResult } },
    { seq: 4, type: 'assistant/message', data: { message: finalAssistant } },
  ])
  assert.deepEqual(fromEvents, messages)
  assertValidLlmHistory(fromEvents)
})

test('installBotCodeMode wires rt.projectCodeModeHistory into llm/stream when a Bot switches back to off mode', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())

  const seenRequests = []
  const llmService = {
    stream(options) {
      return ctx.waterfall(llmService, 'llm/stream', options, () => {
        seenRequests.push(options)
        return (async function* () {
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      })
    },
  }
  ctx.provide('llm')
  ctx.set('llm', llmService)

  const userMsg = makeUser('Inspect README.md')
  const scriptAssistant = makeAssistant([
    { type: 'text', text: 'Reading via script.' },
    { type: 'tool-call', id: 'rc-off-1', name: 'run_code', arguments: '{"code":"await tools.read({path:\\"README.md\\"})"}' },
  ])
  const scriptResult = makeToolResult('rc-off-1', '[Script completed · 0.2 s · 1 call]')
  const waitAssistant = makeAssistant([
    { type: 'tool-call', id: 'wait-off-1', name: 'wait_for_script', arguments: '{"toolCallId":"rc-off-1"}' },
  ])
  const waitResult = makeToolResult('wait-off-1', '[Script completed · 0.2 s · 1 call]')
  const followUpUser = makeUser('Now summarize it')
  const history = [userMsg, scriptAssistant, scriptResult, waitAssistant, waitResult, followUpUser]

  const sessionEvents = [
    { seq: 0, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'rc-off-1', parentCallId: 'rc-off-1', subCallId: 'rc-off-1:ptc:1', name: 'read', arguments: { path: 'README.md' } } },
    { seq: 1, type: 'tool/ptc-dispatch', data: { rootCallId: 'rc-off-1', parentCallId: 'rc-off-1', subCallId: 'rc-off-1:ptc:1', name: 'read', arguments: { path: 'README.md' }, isError: false, content: [{ type: 'text', text: '# DS Bot' }] } },
  ]
  const session = {
    id: 'bot-off-proj',
    seq: sessionEvents.length,
    eventAt: seq => sessionEvents[seq],
  }
  ctx.provide('sessions')
  ctx.set('sessions', { get: id => (id === 'bot-off-proj' ? session : undefined) })

  const bot = { id: 'bot-off-proj', codeMode: 'script' }
  const fakePlugin = {
    apply() {
      return { disposeSync() {} }
    },
  }

  let rt
  const fiber = ctx.plugin({
    name: 'test-off-mode-projection',
    apply(child) {
      rt = {
        ctx: child,
        isBotSession: id => id === 'bot-off-proj',
        selfOf: id => id,
        botOf: id => (id === 'bot-off-proj' ? bot : undefined),
        onSaved: () => () => {},
        warn: () => {},
      }
      installBotCodeMode(rt, { ctx: child, plugin: fakePlugin, config: { mode: 'script' }, defaultEnabled: false })
    },
  })
  await fiber

  const drainStream = async options => {
    const chunks = []
    for await (const chunk of llmService.stream(options)) chunks.push(chunk)
    assert.ok(chunks.length > 0)
  }

  // 1. In `script` mode, history with run_code is NOT rewritten.
  await drainStream({ sessionId: 'bot-off-proj', messages: history, tools: [{ name: 'run_code' }] })
  assert.equal(seenRequests.length, 1)
  assert.strictEqual(seenRequests[0].messages, history)

  // 2. After switching to `off` mode, llm/stream projects run_code/wait_for_script via rt.projectCodeModeHistory.
  bot.codeMode = 'off'
  await drainStream({ sessionId: 'bot-off-proj', messages: history, tools: [{ name: 'read' }] })
  assert.equal(seenRequests.length, 2)
  const projected = seenRequests[1].messages
  assert.notStrictEqual(projected, history)
  assertValidLlmHistory(projected)
  const readCall = projected[1].content.find(b => b.type === 'tool-call')
  assert.deepEqual(readCall, { type: 'tool-call', id: 'rc-off-1:ptc:1', name: 'read', arguments: '{"path":"README.md"}' })
  assert.equal(projected[2].role, 'tool')
  assert.equal(projected[2].toolCallId, 'rc-off-1:ptc:1')
  assert.equal(projected[2].content[0].text, '# DS Bot')

  // 3. Plain non-script history in `off` mode passes through untouched with zero copy.
  const plainHistory = [userMsg, makeAssistant([{ type: 'text', text: 'Hi' }])]
  await drainStream({ sessionId: 'bot-off-proj', messages: plainHistory, tools: [{ name: 'read' }] })
  assert.equal(seenRequests.length, 3)
  assert.strictEqual(seenRequests[2].messages, plainHistory)

  await fiber.dispose()
})
