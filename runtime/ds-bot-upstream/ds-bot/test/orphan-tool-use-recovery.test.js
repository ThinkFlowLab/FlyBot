import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createAssistantMessage, createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import * as LlmRetry from '@deepseek-ai/dsh-llm-retry'
import { SessionId } from '@deepseek-ai/dsh-session'
import { releasedV4SessionFormatCodec } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { apply as applyJsonlPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createRuntime, inject as dsBotInject } from '../index.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { findMalformedToolHistory, isOrphanToolUseError, resolveHeldBackStartupDelayMs } from '../src/host/parts.js'
import { RESUME_DELAY_MS } from '../src/host/resume.js'
import {
  deriveVisibleMessages,
  diagnoseV4Log,
  isCorruptSessionError,
  parseSessionLogBuffer,
  planSessionLogRepair,
} from '../src/host/session-log-repair.js'
import { output } from '../src/host/tools.js'
import { checkSessionLog, repairSessionDetailed } from '../bin/repair-session.mjs'
import { fakeContext } from './fake-ctx.js'

const NOTE_SECTIONS = [
  'Goals',
  'Constraints and preferences',
  'Progress',
  'Decisions',
  'Facts to keep',
  'Open threads',
  'Next step',
  'Where to look',
]
const validNote = marker => NOTE_SECTIONS.map(name => `## ${name}\n- ${marker}`).join('\n\n')

const WAIT_TIMEOUT_FLOOR_MS = process.platform === 'win32' ? 25_000 : 10_000

async function waitFor(predicate, timeoutMs = WAIT_TIMEOUT_FLOOR_MS) {
  const deadline = Date.now() + Math.max(timeoutMs, WAIT_TIMEOUT_FLOOR_MS)
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  return predicate()
}

function zstdFrame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), {
    params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
  })
}

function writeV4ZstdLog(filePath, header, rawRows) {
  const headerLine = `${JSON.stringify(releasedV4SessionFormatCodec.encodeHeader(header, 0))}\n`
  const encodedRows = rawRows.map(ev => JSON.stringify(releasedV4SessionFormatCodec.encodeEvent(ev))).join('\n') + '\n'
  writeFileSync(filePath, Buffer.concat([zstdFrame(headerLine), zstdFrame(encodedRows)]))
}

async function bootRealBotRuntime(t, {
  withGroup = false,
  withRetryPlugin = false,
  retryPolicy,
  heldBackStartupDelayMs,
  asPluginFiber = false,
  onTurn,
  onNote,
  onCreate,
} = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-2841-')))
  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  await root.plugin(TokenMeter)

  const calls = []
  const noteCalls = []
  const archived = []
  const warnings = []
  const originalSessionByRequest = new WeakMap()
  let partCounter = 0

  root.on('llm/stream', (options, next) => {
    if (options?.messages && typeof options.sessionId === 'string' && !originalSessionByRequest.has(options.messages)) {
      originalSessionByRequest.set(options.messages, options.sessionId)
    }
    return next()
  }, { prepend: true })

  class ContractAdapter extends LlmAdapter {
    providerInfo() { return { id: 'mock', name: 'mock' } }
    async listModels(provider) { return [{ provider: provider ?? 'mock', id: 'm', name: 'm', inputModalities: ['text'] }] }
    async resolveModel(provider, id) {
      return {
        provider,
        id,
        name: id,
        inputModalities: ['text'],
        context: { contextWindow: 100_000 },
        defaultMaxTokens: 4_000,
      }
    }
    async *stream(req) {
      const logicalSessionId = originalSessionByRequest.get(req.messages) ?? req.sessionId
      if (req.purpose === 'handoff') {
        const record = { sessionId: logicalSessionId, tools: req.tools, messages: req.messages }
        noteCalls.push(record)
        const reply = onNote ? await onNote(record, noteCalls) : { text: validNote('recovered-note') }
        if (reply?.error) {
          yield { type: 'finish', reason: { kind: 'error', failure: reply.error } }
          return
        }
        const text = reply?.text ?? validNote('recovered-note')
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 60 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const turnCallIndex = calls.length + 1
      calls.push({ index: turnCallIndex, sessionId: logicalSessionId, messages: req.messages })
      const plan = await onTurn(turnCallIndex, { ...req, logicalSessionId })
      if (plan.error) {
        yield { type: 'finish', reason: { kind: 'error', failure: plan.error } }
        return
      }
      if (plan.toolCall) {
        yield { type: 'block-start', index: 0, blockType: 'tool-call', id: plan.toolCall.id, name: plan.toolCall.name }
        yield {
          type: 'block-end',
          index: 0,
          block: {
            type: 'tool-call',
            id: plan.toolCall.id,
            name: plan.toolCall.name,
            arguments: JSON.stringify(plan.toolCall.args ?? {}),
          },
        }
      } else {
        const text = plan.text ?? `reply ${turnCallIndex}`
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      }
      yield { type: 'usage', usage: { inputTokens: 200, outputTokens: 30 } }
      yield { type: 'finish', reason: { kind: plan.finishKind ?? (plan.toolCall ? 'tool-calls' : 'stop') } }
    }
  }

  root.llm.registerAdapter(['mock'], new ContractAdapter(), retryPolicy ? { retryPolicy } : undefined)
  await mountAgentLoopTestHarness(root)
  if (withRetryPlugin) await root.plugin(LlmRetry)

  const { agents, tools } = await new Promise(resolve => root.inject(['agents', 'tools'], resolve))
  tools.register(defineTool({
    name: 'inspect_status',
    description: 'Inspect current status',
    parameters: { target: { type: 'string', description: 'Target to inspect' } },
    output,
    execute: async args => `status(${args.target ?? 'all'}): green`,
  }))

  root.provide('sessionTitle', { setTitle: async () => {}, rename: async () => {} })
  root.provide('workspaceRegistry', {
    archiveSession: async id => { archived.push(String(id)) },
    unarchiveSession: async () => {},
    resolveByPath: async () => ({ id: 'ws-1', path: home }),
    create: async () => ({ id: 'ws-1', path: home }),
    get: () => ({ id: 'ws-1', path: home }),
    list: () => [{ id: 'ws-1', path: home }],
    listAll: async () => [{ id: 'ws-1', path: home }],
  })
  root.provide('connection', { fetch: { register: () => () => {} } })
  root.provide('sessionController', {
    resolveAgent: async id => ({ agent: agents.get(id) }),
    selectModel: async () => {},
    page: async ({ address, beforeSeq, throughSeq, maxMessages = 200 }) => {
      const events = agents.get(address.sessionId)?.session?.snapshotEvents?.() ?? []
      const filtered = events.filter(ev =>
        (throughSeq === undefined || ev.seq <= throughSeq)
        && (beforeSeq === undefined || ev.seq < beforeSeq))
      const slice = filtered.slice(-maxMessages)
      return { records: slice.map(event => ({ event })), hasMore: filtered.length > slice.length }
    },
    create: async ({ cwd }) => {
      if (onCreate) await onCreate({ attempt: partCounter + 1, cwd })
      const id = `part-${++partCounter}`
      const created = await agents.create({
        sessionId: id,
        agentOptions: { provider: 'mock', model: 'm', maxTokens: 4_000 },
        meta: { cwd: cwd ?? home },
      })
      return { sessionId: id, agent: created.agent }
    },
  })
  await new Promise(resolve => root.inject(['sessionTitle', 'workspaceRegistry', 'connection', 'sessionController'], resolve))

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', sessionId: 'dm-b1', name: 'Alpha', role: 'Helper', instructions: '', createdAt: 1, model: 'mock/m' },
    },
    rooms: withGroup
      ? {
          r1: {
            id: 'r1',
            name: 'Team Room',
            sessionId: 'room-r1',
            members: ['b1'],
            sessions: { b1: 'grp-b1' },
            seen: {},
            log: [],
            seq: 1,
            createdAt: 1,
          },
        }
      : {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const runtimeConfig = {
    home,
    memory: false,
    scheduleAttachWaitMs: 0,
    ...(heldBackStartupDelayMs !== undefined ? { heldBackStartupDelayMs } : {}),
  }
  let rt
  let pluginFiber
  if (asPluginFiber) {
    pluginFiber = root.plugin({
      name: 'ds-bot',
      inject: dsBotInject,
      apply(pluginCtx) {
        rt = createRuntime(pluginCtx, runtimeConfig)
      },
    })
    await pluginFiber
  } else {
    rt = createRuntime(root, runtimeConfig)
  }
  const origWarn = rt.warn
  rt.warn = (...args) => {
    warnings.push(args.map(String).join(' '))
    return origWarn?.(...args)
  }
  await rt.load()

  const { agent: dmAgent } = await agents.create({
    sessionId: 'dm-b1',
    agentOptions: { provider: 'mock', model: 'm', maxTokens: 4_000 },
    meta: { cwd: home },
  })
  let groupAgent
  if (withGroup) {
    ;({ agent: groupAgent } = await agents.create({
      sessionId: 'grp-b1',
      agentOptions: { provider: 'mock', model: 'm', maxTokens: 4_000 },
      meta: { cwd: home },
    }))
  }

  let disposePromise
  const dispose = () => (disposePromise ??= (async () => {
    try {
      await pluginFiber?.dispose?.()
      await root.fiber.dispose()
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })())
  t.after(dispose)

  return { root, rt, pluginFiber, agents, dmAgent, groupAgent, calls, noteCalls, archived, warnings, home, dispose }
}

test('isOrphanToolUseError matches Anthropic, OpenAI, DeepSeek, Bedrock, and Gemini pairing 400s without false positives', () => {
  // Positive cases across providers
  const positives = [
    { code: 'INVALID_REQUEST', status: 400, message: '400 INVALID_REQUEST: messages.11.1: tool_use ids were found without tool_result blocks immediately after: call_01ABC' },
    { code: 'INVALID_REQUEST', status: 400, message: 'messages.11: `tool_use` ids were found without `tool_result` blocks immediately after: toolu_01XYZ. Each `tool_use` block must have a corresponding `tool_result` block in the next message.' },
    { code: 'INVALID_REQUEST', status: 400, message: 'messages.12.content.0: unexpected `tool_use_id` found in `tool_result` blocks: toolu_01XYZ.' },
    { code: 'INVALID_REQUEST', status: 400, message: 'An assistant message with \'tool_calls\' must be followed by tool messages responding to each \'tool_call_id\'. The following tool_call_ids did not have response messages: call_abc' },
    { code: 'INVALID_REQUEST', status: 400, message: 'Invalid parameter: messages with role \'tool\' must be a response to a preceeding message with \'tool_calls\'.' },
    { code: 'INVALID_REQUEST', status: 400, message: 'Insufficient tool messages following tool_calls message' },
    { code: 'INVALID_REQUEST', status: 400, message: 'No tool output found for function call call_123' },
    { code: 'INVALID_REQUEST', status: 400, message: 'No tool call found for function call output with call_id call_123' },
    { code: 'INVALID_REQUEST', message: 'DeepSeek Messages tool calls need immediate results' },
    { code: 'INVALID_REQUEST', message: 'DeepSeek Messages history ends with unresolved tools' },
    { code: 'INVALID_REQUEST', message: 'DeepSeek Messages tool result has no matching call' },
    { code: 'INVALID_REQUEST', message: 'DeepSeek Messages duplicate tool call id' },
    { code: 'INVALID_REQUEST', status: 400, message: 'Expected toolResult blocks at messages.4 for the following Ids: call_7' },
    { code: 'INVALID_REQUEST', status: 400, message: 'Please ensure that the number of function response parts is equal to the number of function call parts of the function call turn.' },
    { code: 'PI_AI_ERROR', message: '400 messages.7.1: tool_use ids were found without tool_result blocks immediately after: call_9' },
    { failure: { code: 'BAD_REQUEST', status: 400, message: 'tool_use ids were found without tool_result blocks' } },
  ]
  for (const err of positives) {
    assert.equal(isOrphanToolUseError(err), true, `expected positive match for: ${JSON.stringify(err)}`)
  }

  // Negative cases: generic 400s, content-inspection blocks, auth/quota/overload/overflow
  const negatives = [
    undefined,
    null,
    { code: 'INVALID_REQUEST', status: 400, message: '400 Bad Request' },
    { code: 'INVALID_REQUEST', status: 400, message: 'Unknown parameter: foo' },
    { code: 'INVALID_REQUEST', status: 400, message: '400 {"error":{"code":"data_inspection_failed","message":"tool_use ids were found without tool_result"}}' },
    { code: 'AUTH', status: 401, message: 'tool_use ids were found without tool_result' },
    { code: 'QUOTA', status: 402, message: 'tool_use ids were found without tool_result' },
    { code: 'RATE_LIMIT', status: 429, message: 'tool_use ids were found without tool_result' },
    { code: 'SERVER', status: 500, message: 'tool_use ids were found without tool_result' },
    { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: 'tool_use ids were found without tool_result' },
    { code: 'INVALID_REQUEST', status: 413, message: 'Payload Too Large' },
    { code: 'INVALID_REQUEST', status: 400, message: 'Invalid tool schema for tool_use parameter' },
  ]
  for (const err of negatives) {
    assert.equal(isOrphanToolUseError(err), false, `expected negative match for: ${JSON.stringify(err)}`)
  }
})

test('findMalformedToolHistory accepts healthy multi-step tool histories untouched and flags orphan tool_use/tool_result', () => {
  const healthy = [
    { role: 'system', content: [{ type: 'text', text: 'System prompt' }] },
    { role: 'user', content: [{ type: 'text', text: 'Check A and B' }] },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Checking both.' },
        { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' },
        { type: 'tool-call', id: 'c2', name: 'read', arguments: '{}' },
      ],
    },
    // Out-of-order parallel tool results are valid as long as all IDs immediately follow.
    { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: 'ok2' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok1' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    { role: 'user', content: [{ type: 'text', text: 'Next question' }] },
  ]
  assert.equal(findMalformedToolHistory(healthy), undefined)

  // Orphan tool_use followed by user message (#2841 exact shape)
  const orphanBeforeUser = [
    { role: 'user', content: [{ type: 'text', text: 'List bots' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'list_bots', arguments: '{}' }] },
    { role: 'user', content: [{ type: 'text', text: 'Are you there?' }] },
  ]
  assert.deepEqual(findMalformedToolHistory(orphanBeforeUser), {
    kind: 'missing-tool-result',
    messageIndex: 1,
    callIds: ['call_1'],
  })

  // Partial missing tool_result at end of history
  const partialTail = [
    { role: 'user', content: [{ type: 'text', text: 'Check two' }] },
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', id: 'call_a', name: 'a', arguments: '{}' },
        { type: 'tool-call', id: 'call_b', name: 'b', arguments: '{}' },
      ],
    },
    { role: 'tool', toolCallId: 'call_a', content: [{ type: 'text', text: 'ok' }] },
  ]
  assert.deepEqual(findMalformedToolHistory(partialTail), {
    kind: 'missing-tool-result',
    messageIndex: 1,
    callIds: ['call_b'],
  })

  // Orphan tool_result without preceding tool_use
  const orphanResult = [
    { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
    { role: 'tool', toolCallId: 'call_ghost', content: [{ type: 'text', text: 'ghost' }] },
  ]
  assert.deepEqual(findMalformedToolHistory(orphanResult), {
    kind: 'orphan-tool-result',
    messageIndex: 1,
    callIds: ['call_ghost'],
  })

  // Duplicate tool-call ID
  const duplicateId = [
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', id: 'dup_1', name: 'a', arguments: '{}' },
        { type: 'tool-call', id: 'dup_1', name: 'b', arguments: '{}' },
      ],
    },
  ]
  assert.deepEqual(findMalformedToolHistory(duplicateId), {
    kind: 'duplicate-tool-call-id',
    messageIndex: 0,
    callIds: ['dup_1'],
  })
})

test('Layer 1 real-runtime contract (DM): orphan tool_use in session history proactively rotates at pre-step with stripped handoff note and healthy multi-step turns keep Prompt Cache untouched', async (t) => {
  const { rt, agents, dmAgent, calls, noteCalls, warnings } = await bootRealBotRuntime(t, {
    onTurn: (index, req) => {
      // Turn 1: establishes route header normally.
      if (index === 1) return { text: 'Initial healthy turn.' }
      // Assert no subsequent request EVER reaches the provider with an orphan tool_use!
      const malformed = findMalformedToolHistory(req.messages)
      assert.equal(malformed, undefined, `provider must never receive malformed tool history, got: ${JSON.stringify(malformed)}`)
      // Turn 2 on clean fresh part: verify a healthy multi-step tool call runs without false-positive rotation.
      if (index === 2) {
        return { toolCall: { id: 'call_healthy_1', name: 'inspect_status', args: { target: 'api' } } }
      }
      return { text: 'All systems recovered and green.' }
    },
  })

  // Turn 1 runs cleanly so the session has a real request header & route.
  dmAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'Warm up' }], source: { kind: 'user' } }))
  await dmAgent.whenIdle()

  // Simulate an interrupted/broken closed turn that left an assistant tool-call without any tool/result (#2841).
  dmAgent.session.append('turn/start', { turn: 2 })
  dmAgent.session.append('step/start', { turn: 2, step: 1 })
  dmAgent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Check cluster status' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  dmAgent.session.append('assistant/message', {
    turn: 2,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'tool-call', id: 'call_cut_1', name: 'inspect_status', arguments: '{"target":"cluster"}' }],
      source: { provider: 'mock', model: 'm' },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
  dmAgent.session.append('step/end', { turn: 2, step: 1 })
  dmAgent.session.append('turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } })

  const brokenDiag = findMalformedToolHistory(dmAgent.session.deriveMessages())
  assert.equal(brokenDiag?.kind, 'missing-tool-result')
  assert.deepEqual(brokenDiag?.callIds, ['call_cut_1'])

  // Turn 3: user sends a normal message; Layer 1 detects orphan tool_use before hitting the provider.
  dmAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'Check API status now' }], source: { kind: 'user' } }))
  const rotated = await waitFor(() => rt.chatOf('b1') !== 'dm-b1')
  assert.equal(
    rotated,
    true,
    `Bot must proactively rotate off broken DM part (chat=${rt.chatOf('b1')}, dmStatus=${dmAgent.status}, switching=${rt.isSwitchingPart('dm-b1')}, calls=${calls.length}, noteCalls=${noteCalls.length}, warnings=${JSON.stringify(warnings)})`,
  )
  const freshId = rt.chatOf('b1')
  const freshAgent = agents.get(freshId)
  assert.ok(freshAgent, 'fresh part agent must exist')

  const answered = await waitFor(() => freshAgent.session.deriveMessages().some(
    m => m.role === 'assistant' && m.content.some(b => b.type === 'text' && b.text.includes('All systems recovered and green.')),
  ))
  assert.equal(
    answered,
    true,
    `fresh part must complete the user turn cleanly (freshStatus=${freshAgent.status}, calls=${calls.length}, warnings=${JSON.stringify(warnings)})`,
  )
  await freshAgent.whenIdle()

  // Old broken part was NEVER sent to the LLM on Turn 3 (only Turn 1 ran on dm-b1).
  assert.equal(calls.filter(c => c.sessionId === 'dm-b1').length, 1, 'broken part must not send malformed history to provider')

  // Handoff note was generated with stripped tool blocks (zero raw tool-call/tool messages).
  assert.equal(noteCalls.length, 1, 'handoff note must be attempted once using stripped history')
  assert.equal(noteCalls[0].tools, undefined, 'repair handoff note must omit tool schemas')
  assert.equal(
    noteCalls[0].messages.some(m => m.role === 'tool' || (Array.isArray(m.content) && m.content.some(b => b.type === 'tool-call' || b.type === 'tool_use'))),
    false,
    'repair handoff note must strip all raw tool_use/tool blocks',
  )
  assert.ok(warnings.some(w => w.includes('malformed tool history')), 'must log clear diagnostic warning')

  // Healthy multi-step tool turn on freshId did NOT trigger another rotation AND preserved exact message prefix identity!
  assert.equal(rt.chatOf('b1'), freshId, 'healthy multi-step tool turn must stay on the same part')
  const freshTurnCalls = calls.filter(c => c.sessionId === freshId)
  assert.equal(freshTurnCalls.length, 2, 'healthy 2-step tool turn must run cleanly on fresh part')
  const step1Msgs = freshTurnCalls[0].messages
  const step2Msgs = freshTurnCalls[1].messages
  assert.ok(step2Msgs.length > step1Msgs.length)
  for (let i = 0; i < step1Msgs.length; i += 1) {
    assert.strictEqual(step2Msgs[i], step1Msgs[i], `Prompt Cache prefix message ${i} must remain strictly identical`)
  }
})

test('Layer 2 real-runtime contract (Group chat): 400 orphan tool_use bypasses retry loop, rotates cleanly, and resolves live group waiter', async (t) => {
  const { rt, agents, calls, noteCalls, warnings } = await bootRealBotRuntime(t, {
    withGroup: true,
    withRetryPlugin: true,
    // Even an aggressive `always` retry policy must NEVER spin 20x on orphan tool_use 400!
    retryPolicy: { mode: 'always', initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 },
    onTurn: (_index, req) => {
      if (req.logicalSessionId === 'grp-b1') {
        return {
          error: {
            code: 'INVALID_REQUEST',
            status: 400,
            message: '400 INVALID_REQUEST: messages.11.1: tool_use ids were found without tool_result blocks immediately after: call_list_bots_42',
          },
        }
      }
      return { text: 'Group answer delivered from clean part!' }
    },
  })

  // Register a live group waiter exactly as groups.js does during a group round.
  const exchangeId = 'ex-group-2841'
  let waiterResult
  let waiterFailure
  const waiterDone = new Promise((resolve) => {
    rt.roomWaiters.set(exchangeId, {
      sessionId: 'grp-b1',
      botId: 'b1',
      roomId: 'r1',
      resolve: (value) => { waiterResult = value; resolve() },
      fail: (failure) => { waiterFailure = failure; resolve() },
      touch: () => {},
      approval: () => {},
    })
  })

  await rt.deliver({
    toId: 'b1',
    sessionId: 'grp-b1',
    role: 'room',
    roomId: 'r1',
    exchangeId,
    text: 'Alpha, summarize the team status.',
  })

  await waiterDone
  assert.equal(waiterFailure, undefined, `group waiter must not fail; got ${JSON.stringify(waiterFailure)}`)
  assert.equal(waiterResult, 'Group answer delivered from clean part!')

  // Old broken part was called ONCE (never retried 20x by dsh-llm-retry!).
  const oldCalls = calls.filter(c => c.sessionId === 'grp-b1')
  assert.equal(oldCalls.length, 1, 'broken group part must fail fast on attempt 1 without retry storm')

  // Group session rotated cleanly to a fresh part and handoff note used stripped history.
  const freshGroupId = rt.roomOf('r1').sessions.b1
  assert.notEqual(freshGroupId, 'grp-b1')
  assert.ok(agents.get(freshGroupId))
  assert.equal(noteCalls.length, 1)
  assert.ok(warnings.some(w => w.includes('orphan tool_use / mismatched tool_result')))
})

test('Layer 2 real-runtime contract (DM): bounded to 1 recovery attempt per turn when upstream permanently rejects with orphan tool_use 400', async (t) => {
  const { rt, agents, dmAgent, calls, warnings } = await bootRealBotRuntime(t, {
    withRetryPlugin: true,
    retryPolicy: { mode: 'always', initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 },
    onTurn: () => ({
      error: {
        code: 'INVALID_REQUEST',
        status: 400,
        message: '400 INVALID_REQUEST: messages.11.1: tool_use ids were found without tool_result blocks immediately after: call_forever',
      },
    }),
  })

  dmAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'Hello after corruption' }], source: { kind: 'user' } }))
  const rotated = await waitFor(() => rt.chatOf('b1') !== 'dm-b1', 5_000)
  assert.equal(rotated, true, 'must attempt 1 clean-part recovery')
  const freshId = rt.chatOf('b1')
  const freshAgent = agents.get(freshId)

  // Wait for the fresh part's resumed turn to run and settle with the surfaced error.
  const freshFailed = await waitFor(() => freshAgent.session.snapshotEvents().some(
    e => e.type === 'turn/end' && e.data?.reason?.kind === 'error',
  ), 5_000)
  assert.equal(freshFailed, true, 'fresh part must fail cleanly when upstream keeps rejecting')
  await freshAgent.whenIdle()
  await new Promise(resolve => setTimeout(resolve, 60))

  // Strictly bounded: NO second rotation (still on freshId) and exactly 1 call per part (no retry storm)!
  assert.equal(rt.chatOf('b1'), freshId, 'must NOT rotate a second time on the same turn')
  assert.equal(calls.filter(c => c.sessionId === 'dm-b1').length, 1)
  assert.equal(calls.filter(c => c.sessionId === freshId).length, 1)
  assert.ok(warnings.some(w => w.includes('stopping recovery to avoid a loop')))
})

test('Layer 1 + Layer 2 combined loop guard: proactive step-1 switch followed by broken proxy 400 on forwarded turn does NOT rotate a second time', async (t) => {
  const { rt, agents, dmAgent, calls, warnings } = await bootRealBotRuntime(t, {
    onTurn: (index) => {
      if (index === 1) return { text: 'Healthy turn 1.' }
      // Broken proxy STILL returns 400 on the clean fresh part's forwarded turn!
      return {
        error: {
          code: 'INVALID_REQUEST',
          status: 400,
          message: '400 INVALID_REQUEST: messages.2.1: tool_use ids were found without tool_result blocks immediately after: call_proxy_bug',
        },
      }
    },
  })

  dmAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'First turn' }], source: { kind: 'user' } }))
  await dmAgent.whenIdle()

  // Inject orphan tool_use into dm-b1 so Turn 3 triggers Layer 1 proactive step-1 switch.
  dmAgent.session.append('turn/start', { turn: 2 })
  dmAgent.session.append('step/start', { turn: 2, step: 1 })
  dmAgent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Broken turn' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  dmAgent.session.append('assistant/message', {
    turn: 2,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'tool-call', id: 'call_orphan_combo', name: 'inspect_status', arguments: '{"target":"x"}' }],
      source: { provider: 'mock', model: 'm' },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
  dmAgent.session.append('step/end', { turn: 2, step: 1 })
  dmAgent.session.append('turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } })

  // Turn 3 triggers Layer 1 (proactive step-1 rotation dm-b1 -> part-1), then part-1 runs Turn 1 (HANDOFF_ACK) + Turn 2 (forwarded user prompt).
  dmAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'Second turn' }], source: { kind: 'user' } }))
  const rotated = await waitFor(() => rt.chatOf('b1') !== 'dm-b1', 5_000)
  assert.equal(rotated, true)
  const freshId = rt.chatOf('b1')
  const freshAgent = agents.get(freshId)

  const settled = await waitFor(() => freshAgent.session.snapshotEvents().some(
    e => e.type === 'turn/end' && e.data?.reason?.kind === 'error',
  ), 5_000)
  assert.equal(settled, true)
  await freshAgent.whenIdle()
  await new Promise(resolve => setTimeout(resolve, 60))

  // Must stay on part-1 (NO second rotation to part-2) because skipHandoffTurn kept the recovery guard armed across HANDOFF_ACK!
  assert.equal(rt.chatOf('b1'), freshId, 'combined Layer 1 + Layer 2 must stay bounded to 1 recovery switch')
  assert.equal(calls.filter(c => c.sessionId === 'dm-b1').length, 1, 'dm-b1 must have rotated proactively without calling provider on Turn 3')
  assert.equal(calls.filter(c => c.sessionId === freshId).length, 1)
  assert.ok(warnings.some(w => w.includes('malformed tool history')))
  assert.ok(warnings.some(w => w.includes('stopping recovery to avoid a loop')))
})

test('session-log-repair Class C: closes unresolved tool calls in closed steps (both started and not-started), updates compaction spans, passes DSH strict v4 restore, and cold-resumes cleanly', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2841-repair-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  assert.equal(isCorruptSessionError(new Error('step/end leaves unresolved tool call call_1')), true)

  const header = { version: 4, id: 's-unresolved-2841', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  const u1 = createUserMessage({ content: [{ type: 'text', text: 'Run two tools' }], source: { kind: 'user' } })
  const a1 = createAssistantMessage({
    content: [
      { type: 'tool-call', id: 'call_started', name: 'inspect_status', arguments: '{"target":"a"}' },
      { type: 'tool-call', id: 'call_not_started', name: 'inspect_status', arguments: '{"target":"b"}' },
    ],
    source: { provider: 'mock', model: 'm' },
  })
  const u2 = createUserMessage({ content: [{ type: 'text', text: 'Continue' }], source: { kind: 'user' } })
  const a2 = createAssistantMessage({
    content: [{ type: 'text', text: 'All done.' }],
    source: { provider: 'mock', model: 'm' },
  })

  const rawRows = [
    { seq: 0, type: 'turn/start', time: 1001, data: { turn: 1 } },
    { seq: 1, type: 'step/start', time: 1002, data: { turn: 1, step: 1 } },
    { seq: 2, type: 'user/message', time: 1003, surfaceOp: 'append', data: u1 },
    { seq: 3, type: 'assistant/message', time: 1004, surfaceOp: 'append', data: { turn: 1, step: 1, message: a1, stream: [] } },
    { seq: 4, type: 'tool/call', time: 1005, data: { turn: 1, step: 1, callId: 'call_started', name: 'inspect_status', arguments: '{"target":"a"}' } },
    // Missing tool/result for both call_started and call_not_started before step/end!
    { seq: 5, type: 'step/end', time: 1006, data: { turn: 1, step: 1 } },
    { seq: 6, type: 'turn/end', time: 1007, data: { turn: 1, reason: { kind: 'max-tokens' } } },
    { seq: 7, type: 'turn/start', time: 1008, data: { turn: 2 } },
    { seq: 8, type: 'step/start', time: 1009, data: { turn: 2, step: 1 } },
    { seq: 9, type: 'user/message', time: 1010, surfaceOp: 'append', data: u2 },
    { seq: 10, type: 'assistant/message', time: 1011, surfaceOp: 'append', data: { turn: 2, step: 1, message: a2, stream: [] } },
    { seq: 11, type: 'step/end', time: 1012, data: { turn: 2, step: 1 } },
    { seq: 12, type: 'turn/end', time: 1013, data: { turn: 2, reason: { kind: 'completed' } } },
    // Compaction shadowing across the broken step (seqs 2 and 3)
    { seq: 13, type: 'compaction/start', time: 1014, data: { compactionId: 'cmp-1', turn: null } },
    {
      seq: 14,
      type: 'compaction/summary',
      time: 1015,
      data: {
        compactionId: 'cmp-1',
        summary: [{ type: 'text', text: 'Summary of turn 1' }],
        shadowedRange: { start: 2, end: 3 },
        shadowedSeqs: [2, 3],
        shadowedTokenCount: 100,
        provider: 'mock',
        model: 'm',
      },
    },
    {
      seq: 15,
      type: 'user/message',
      time: 1016,
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 },
      sourceEventSeqs: [2, 3],
      data: createUserMessage({
        content: [{ type: 'text', text: 'Summary of turn 1' }],
        source: { kind: 'compact-checkpoint', compactionId: 'cmp-1' },
      }),
    },
    { seq: 16, type: 'compaction/end', time: 1017, data: { compactionId: 'cmp-1', turn: null } },
  ]

  const logPath = join(home, 'session.v4.jsonl.zstd')
  writeV4ZstdLog(logPath, header, rawRows)

  // 1) Pure planner detects unresolved-tool-call and produces a valid Class C repair plan.
  const parsed = parseSessionLogBuffer(readFileSync(logPath))
  const diag = diagnoseV4Log(parsed.header, parsed.events)
  assert.equal(diag.valid, false)
  assert.ok(diag.violations.some(v => v.code === 'unresolved-tool-call'))

  const plan = planSessionLogRepair(parsed.header, parsed.events)
  assert.equal(plan.status, 'repairable')
  assert.equal(plan.strategy, 'close-unresolved-tool-calls')
  assert.equal(plan.repairedUnresolvedToolCalls, 2)
  assert.equal(diagnoseV4Log(parsed.header, plan.events).valid, true)

  const synthResults = plan.events.filter(e => e.type === 'tool/result')
  assert.equal(synthResults.length, 2)
  assert.equal(synthResults[0].data.error.code, 'TOOL_OUTCOME_UNKNOWN')
  assert.deepEqual(synthResults[0].sourceEventSeqs, [4])
  assert.equal(synthResults[1].data.error.code, 'TOOL_NOT_STARTED')
  assert.equal(synthResults[1].sourceEventSeqs, undefined)

  // 2) CLI check & repair pass DSH's own strict v4 restore validator.
  const checked = checkSessionLog(logPath)
  assert.equal(checked.valid, false)
  assert.equal(checked.repairable, true)
  assert.equal(checked.strategy, 'close-unresolved-tool-calls')

  const repairedPath = join(home, 'repaired.v4.jsonl.zstd')
  const repaired = repairSessionDetailed(logPath, repairedPath)
  assert.equal(repaired.repaired, true)
  assert.equal(checkSessionLog(repairedPath).valid, true)

  // 3) Host quarantine metadata exposes repairedUnresolvedToolCalls.
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  ctx.sessionPersistence = { stat: async () => ({ location: { path: logPath } }) }
  const rt = createRuntime(ctx, { home })
  const record = await rt.noteCorruptSession('s-unresolved-2841', new Error('step/end leaves unresolved tool call call_started'))
  assert.equal(record.repairable, true)
  assert.equal(record.repairedUnresolvedToolCalls, 2)

  // 4) Cold-resume the repaired log in a real DSH runtime!
  const storageRoot = join(home, 'sessions')
  mkdirSync(storageRoot, { recursive: true })
  const seedRoot = new Context()
  await mountAgentLoopTestDependencies(seedRoot)
  await applyJsonlPersistence(seedRoot, { root: storageRoot })
  await mountAgentLoopTestHarness(seedRoot)
  const { agents: seedAgents } = await new Promise(resolve => seedRoot.inject(['agents'], resolve))
  const { agent: seeded } = await seedAgents.create({
    sessionId: SessionId('s-unresolved-2841'),
    agentOptions: { provider: 'mock', model: 'm' },
    meta: { cwd: home },
  })
  await seedRoot.sessions.flush(seeded.session)
  const { location } = await seedRoot.sessionPersistence.stat(SessionId('s-unresolved-2841'))
  await seedRoot.fiber.dispose()
  writeFileSync(location.path, readFileSync(repairedPath))

  const coldRoot = new Context()
  t.after(() => coldRoot.fiber.dispose())
  await mountAgentLoopTestDependencies(coldRoot)
  await applyJsonlPersistence(coldRoot, { root: storageRoot })
  await mountAgentLoopTestHarness(coldRoot)
  const { agents: coldAgents } = await new Promise(resolve => coldRoot.inject(['agents'], resolve))
  const { agent: resumed } = await coldAgents.resume({
    resumeSessionId: SessionId('s-unresolved-2841'),
    agentOptions: { provider: 'mock', model: 'm' },
  })
  assert.equal(findMalformedToolHistory(resumed.session.deriveMessages()), undefined)
})

test('Layer 1 real-runtime contract (Group chat): orphan tool_use in group member history proactively rotates before hitting provider and resolves live group waiter', async (t) => {
  const { rt, agents, groupAgent, calls, noteCalls, warnings } = await bootRealBotRuntime(t, {
    withGroup: true,
    onTurn: (index, req) => {
      if (index === 1) return { text: 'Warm up group turn.' }
      assert.equal(findMalformedToolHistory(req.messages), undefined, 'provider must never receive orphan tool_use in group turn')
      return { text: 'Recovered group reply via Layer 1!' }
    },
  })

  // Warm up grp-b1 so it has a route header.
  await rt.deliver({ toId: 'b1', sessionId: 'grp-b1', role: 'room', roomId: 'r1', exchangeId: 'ex-warm', text: 'Warm up' })
  await waitFor(() => calls.length >= 1, 5_000)
  await groupAgent.whenIdle()

  // Inject orphan tool_use into grp-b1 (e.g. interrupted list_bots call in group history).
  groupAgent.session.append('turn/start', { turn: 2 })
  groupAgent.session.append('step/start', { turn: 2, step: 1 })
  groupAgent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Check bots' }], source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1', exchangeId: 'ex-broken' } }), { surfaceOp: 'append' })
  groupAgent.session.append('assistant/message', {
    turn: 2,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'tool-call', id: 'call_grp_orphan', name: 'list_bots', arguments: '{}' }],
      source: { provider: 'mock', model: 'm' },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
  groupAgent.session.append('step/end', { turn: 2, step: 1 })
  groupAgent.session.append('turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } })

  // Next group turn with a live roomWaiter: Layer 1 rotates grp-b1 -> fresh part proactively!
  const exchangeId = 'ex-group-layer1'
  let waiterResult
  let waiterFailure
  const waiterDone = new Promise((resolve) => {
    rt.roomWaiters.set(exchangeId, {
      sessionId: 'grp-b1',
      botId: 'b1',
      roomId: 'r1',
      resolve: (value) => { waiterResult = value; resolve() },
      fail: (failure) => { waiterFailure = failure; resolve() },
      touch: () => {},
      approval: () => {},
    })
  })

  await rt.deliver({
    toId: 'b1',
    sessionId: 'grp-b1',
    role: 'room',
    roomId: 'r1',
    exchangeId,
    text: 'Alpha, report status now.',
  })

  await waiterDone
  assert.equal(waiterFailure, undefined)
  assert.equal(waiterResult, 'Recovered group reply via Layer 1!')
  const freshGroupId = rt.roomOf('r1').sessions.b1
  assert.notEqual(freshGroupId, 'grp-b1')
  assert.ok(agents.get(freshGroupId))
  assert.equal(calls.filter(c => c.sessionId === 'grp-b1').length, 1, 'grp-b1 must not call provider again after corruption')
  assert.equal(noteCalls.length, 1)
  assert.ok(warnings.some(w => w.includes('malformed tool history')))
})

test('session-log-repair Class C (P1-1): migrates anchor through compaction/prune replacement so later compaction shadows synthetic tool/result without leaving orphan-tool-result', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2841-p1-prune-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const header = { version: 4, id: 's-p1-prune-2841', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  const u1 = createUserMessage({ content: [{ type: 'text', text: 'Run two tools' }], source: { kind: 'user' } })
  const a1 = createAssistantMessage({
    content: [
      { type: 'tool-call', id: 'call_A', name: 'inspect_status', arguments: '{"target":"a"}' },
      { type: 'tool-call', id: 'call_B', name: 'inspect_status', arguments: '{"target":"b"}' },
    ],
    source: { provider: 'mock', model: 'm' },
  })
  const toolResultA = {
    id: 'tr-call-a',
    role: 'tool',
    toolCallId: 'call_A',
    isError: false,
    source: { kind: 'tool', callId: 'call_A' },
    content: [{ type: 'text', text: 'Huge original output for call_A '.repeat(20) }],
  }
  const toolResultAPruned = {
    id: 'tr-call-a',
    role: 'tool',
    toolCallId: 'call_A',
    isError: false,
    source: { kind: 'tool', callId: 'call_A' },
    content: [{ type: 'text', text: '[pruned]' }],
  }
  const u2 = createUserMessage({ content: [{ type: 'text', text: 'Continue after prune' }], source: { kind: 'user' } })
  const a2 = createAssistantMessage({
    content: [{ type: 'text', text: 'Continued cleanly.' }],
    source: { provider: 'mock', model: 'm' },
  })

  const rawRows = [
    // Turn 1: call_A completes (seq 5), call_B starts (seq 6) but has NO tool/result before step/end!
    { seq: 0, type: 'turn/start', time: 1001, data: { turn: 1 } },
    { seq: 1, type: 'step/start', time: 1002, data: { turn: 1, step: 1 } },
    { seq: 2, type: 'user/message', time: 1003, surfaceOp: 'append', data: u1 },
    { seq: 3, type: 'assistant/message', time: 1004, surfaceOp: 'append', data: { turn: 1, step: 1, message: a1, stream: [] } },
    { seq: 4, type: 'tool/call', time: 1005, data: { turn: 1, step: 1, callId: 'call_A', name: 'inspect_status', arguments: '{"target":"a"}' } },
    { seq: 5, type: 'tool/result', time: 1006, surfaceOp: 'append', sourceEventSeqs: [4], data: { turn: 1, step: 1, message: toolResultA } },
    { seq: 6, type: 'tool/call', time: 1007, data: { turn: 1, step: 1, callId: 'call_B', name: 'inspect_status', arguments: '{"target":"b"}' } },
    { seq: 7, type: 'step/end', time: 1008, data: { turn: 1, step: 1 } },
    { seq: 8, type: 'turn/end', time: 1009, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
    // Turn 2: compaction/prune + replacement tool/result rewrites the broken step's anchor (seq 5 -> seq 11)!
    { seq: 9, type: 'turn/start', time: 1010, data: { turn: 2 } },
    { seq: 10, type: 'compaction/prune', time: 1011, data: { shadowedRange: { start: 5, end: 5 }, shadowedSeqs: [5], shadowedTokenCount: 80 } },
    { seq: 11, type: 'tool/result', time: 1012, surfaceOp: { op: 'replace', startSeq: 5, endSeq: 5 }, sourceEventSeqs: [5], data: { turn: 1, step: 1, message: toolResultAPruned } },
    { seq: 12, type: 'step/start', time: 1013, data: { turn: 2, step: 1 } },
    { seq: 13, type: 'user/message', time: 1014, surfaceOp: 'append', data: u2 },
    { seq: 14, type: 'assistant/message', time: 1015, surfaceOp: 'append', data: { turn: 2, step: 1, message: a2, stream: [] } },
    { seq: 15, type: 'step/end', time: 1016, data: { turn: 2, step: 1 } },
    { seq: 16, type: 'turn/end', time: 1017, data: { turn: 2, reason: { kind: 'completed' } } },
    // Later compaction shadows [2, 3, 11] — referencing the prune-replacement seq 11 instead of original seq 5!
    { seq: 17, type: 'compaction/start', time: 1018, data: { compactionId: 'cmp-prune-1', turn: null } },
    {
      seq: 18,
      type: 'compaction/summary',
      time: 1019,
      data: {
        compactionId: 'cmp-prune-1',
        summary: [{ type: 'text', text: 'Summary of pruned turn 1' }],
        shadowedRange: { start: 2, end: 11 },
        shadowedSeqs: [2, 3, 11],
        shadowedTokenCount: 120,
        provider: 'mock',
        model: 'm',
      },
    },
    {
      seq: 19,
      type: 'user/message',
      time: 1020,
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 11 },
      sourceEventSeqs: [2, 3, 11],
      data: createUserMessage({
        content: [{ type: 'text', text: 'Summary of pruned turn 1' }],
        source: { kind: 'compact-checkpoint', compactionId: 'cmp-prune-1' },
      }),
    },
    { seq: 20, type: 'compaction/end', time: 1021, data: { compactionId: 'cmp-prune-1', turn: null } },
  ]

  const logPath = join(home, 'session.v4.jsonl.zstd')
  writeV4ZstdLog(logPath, header, rawRows)

  const parsed = parseSessionLogBuffer(readFileSync(logPath))
  const plan = planSessionLogRepair(parsed.header, parsed.events)
  assert.equal(plan.status, 'repairable', `expected repairable, got: ${JSON.stringify(plan)}`)
  assert.equal(plan.strategy, 'close-unresolved-tool-calls')
  assert.equal(plan.repairedUnresolvedToolCalls, 1)
  assert.equal(diagnoseV4Log(parsed.header, plan.events).valid, true)
  const visible = deriveVisibleMessages(plan.events)
  assert.equal(findMalformedToolHistory(visible), undefined, `derived visible messages must have zero malformed tool history, got: ${JSON.stringify(findMalformedToolHistory(visible))}`)
  assert.equal(visible.some(m => m?.role === 'tool'), false, 'synthetic tool/result must be shadowed by the later compaction')

  const repairedPath = join(home, 'repaired-p1.v4.jsonl.zstd')
  const repaired = repairSessionDetailed(logPath, repairedPath)
  assert.equal(repaired.repaired, true)
  assert.equal(checkSessionLog(repairedPath).valid, true)

  // Cold-resume in a real DSH runtime to verify full strict restore + message derivation.
  const storageRoot = join(home, 'sessions')
  mkdirSync(storageRoot, { recursive: true })
  const seedRoot = new Context()
  await mountAgentLoopTestDependencies(seedRoot)
  await applyJsonlPersistence(seedRoot, { root: storageRoot })
  await mountAgentLoopTestHarness(seedRoot)
  const { agents: seedAgents } = await new Promise(resolve => seedRoot.inject(['agents'], resolve))
  const { agent: seeded } = await seedAgents.create({
    sessionId: SessionId('s-p1-prune-2841'),
    agentOptions: { provider: 'mock', model: 'm' },
    meta: { cwd: home },
  })
  await seedRoot.sessions.flush(seeded.session)
  const { location } = await seedRoot.sessionPersistence.stat(SessionId('s-p1-prune-2841'))
  await seedRoot.fiber.dispose()
  writeFileSync(location.path, readFileSync(repairedPath))

  const coldRoot = new Context()
  t.after(() => coldRoot.fiber.dispose())
  await mountAgentLoopTestDependencies(coldRoot)
  await applyJsonlPersistence(coldRoot, { root: storageRoot })
  await mountAgentLoopTestHarness(coldRoot)
  const { agents: coldAgents } = await new Promise(resolve => coldRoot.inject(['agents'], resolve))
  const { agent: resumed } = await coldAgents.resume({
    resumeSessionId: SessionId('s-p1-prune-2841'),
    agentOptions: { provider: 'mock', model: 'm' },
  })
  assert.equal(findMalformedToolHistory(resumed.session.deriveMessages()), undefined)
})

test('session-log-repair Class C defense-in-depth (P1-1): refuses to emit a pairing-broken log when derived visible messages still have malformed tool pairing', () => {
  const header = { type: 'session', version: 4, id: 's-p1-defense', createdAt: 1000, isSeeded: false, delegationDepth: 0 }
  const u1 = createUserMessage({ content: [{ type: 'text', text: 'Run two tools' }], source: { kind: 'user' } })
  const a1 = createAssistantMessage({
    content: [
      { type: 'tool-call', id: 'call_A', name: 'inspect_status', arguments: '{"target":"a"}' },
      { type: 'tool-call', id: 'call_B', name: 'inspect_status', arguments: '{"target":"b"}' },
    ],
    source: { provider: 'mock', model: 'm' },
  })
  const toolResultA = {
    id: 'tr-a',
    role: 'tool',
    toolCallId: 'call_A',
    isError: false,
    source: { kind: 'tool', callId: 'call_A' },
    content: [{ type: 'text', text: 'ok' }],
  }

  // Compaction shadows ONLY [2, 3] (the assistant/message), leaving seq 5 (tool/result call_A)
  // and the synthesized call_B stranded on the surface as orphan-tool-results even though
  // structural v4 rules alone would accept the compaction span.
  const events = [
    { seq: 0, type: 'turn/start', time: 1001, data: { turn: 1 } },
    { seq: 1, type: 'step/start', time: 1002, data: { turn: 1, step: 1 } },
    { seq: 2, type: 'user/message', time: 1003, surfaceOp: 'append', data: u1 },
    { seq: 3, type: 'assistant/message', time: 1004, surfaceOp: 'append', data: { turn: 1, step: 1, message: a1, stream: [] } },
    { seq: 4, type: 'tool/call', time: 1005, data: { turn: 1, step: 1, callId: 'call_A', name: 'inspect_status', arguments: '{"target":"a"}' } },
    { seq: 5, type: 'tool/result', time: 1006, surfaceOp: 'append', sourceEventSeqs: [4], data: { turn: 1, step: 1, message: toolResultA } },
    { seq: 6, type: 'step/end', time: 1007, data: { turn: 1, step: 1 } },
    { seq: 7, type: 'turn/end', time: 1008, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
    { seq: 8, type: 'compaction/start', time: 1009, data: { compactionId: 'cmp-bad', turn: null } },
    {
      seq: 9,
      type: 'compaction/summary',
      time: 1010,
      data: {
        compactionId: 'cmp-bad',
        summary: [{ type: 'text', text: 'Bad partial compaction' }],
        shadowedRange: { start: 2, end: 3 },
        shadowedSeqs: [2, 3],
        shadowedTokenCount: 50,
        provider: 'mock',
        model: 'm',
      },
    },
    {
      seq: 10,
      type: 'user/message',
      time: 1011,
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 },
      sourceEventSeqs: [2, 3],
      data: createUserMessage({
        content: [{ type: 'text', text: 'Bad partial compaction' }],
        source: { kind: 'compact-checkpoint', compactionId: 'cmp-bad' },
      }),
    },
    { seq: 11, type: 'compaction/end', time: 1012, data: { compactionId: 'cmp-bad', turn: null } },
  ]

  const plan = planSessionLogRepair(header, events)
  assert.equal(plan.status, 'unrepairable')
  assert.match(plan.reason ?? '', /malformed tool pairing.*orphan-tool-result/)
})

test('Layer 2 concurrent switch (P2-1): orphan tool_use 400 while a switch is already in flight marks entry.switched and avoids spurious turnFailure', async (t) => {
  let switchCreated
  const switchInFlight = new Promise((resolve) => {
    switchCreated = resolve
  })
  let releaseCreate
  const createGate = new Promise((resolve) => {
    releaseCreate = resolve
  })
  let gatedOnce = false

  const { root, rt, agents, dmAgent, home } = await bootRealBotRuntime(t, {
    onCreate: async () => {
      if (!gatedOnce) {
        gatedOnce = true
        switchCreated()
        await createGate
      }
    },
    onTurn: async (index) => {
      if (index === 1) return { text: 'Initial warm-up reply.' }
      return { text: 'Resumed cleanly on switched part!' }
    },
  })

  // Warm up dm-b1 cleanly so it has a route header and is idle.
  dmAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'Warm up' }], source: { kind: 'user' } }))
  await dmAgent.whenIdle()

  // Start an in-flight folder switch (without resume/toolHistoryRepair) and pause it before job.moved.
  const bot = rt.botOf('b1')
  const nextWorkDir = join(home, 'next-folder')
  mkdirSync(nextWorkDir, { recursive: true })
  bot.workDir = nextWorkDir
  const folderSwitch = rt.followFolder({ botId: 'b1' })
  await switchInFlight
  assert.equal(rt.isSwitchingPart('dm-b1'), true, 'concurrent switch must be in flight before 400 arrives')

  // Simulate an orphan tool_use 400 arriving while switches.has('dm-b1') is already true and entry.switched is false.
  const entry = rt.liveOf('dm-b1')
  entry.switched = false
  const orphanFailure = {
    code: 'INVALID_REQUEST',
    status: 400,
    message: '400 INVALID_REQUEST: messages.5.1: tool_use ids were found without tool_result blocks immediately after: call_concurrent',
  }
  try {
    const decision = await root.waterfall('agent/request-error', { agent: dmAgent, failure: orphanFailure }, () => undefined)
    assert.equal(decision, undefined, 'must short-circuit without retrying when a switch is already in flight')
    assert.equal(entry.switched, true, 'must mark entry.switched = true so turns.js suppresses spurious turnFailure')

    const [activeJob] = [...rt.switchJobs()]
    assert.ok(activeJob, 'active switch job must exist')
    assert.equal(activeJob.resume, true, 'active switch job must promote to resume')
    assert.equal(activeJob.toolHistoryRepair, true, 'active switch job must promote to toolHistoryRepair')
    assert.equal(activeJob.hard, true, 'active switch job must promote to hard')
  } finally {
    releaseCreate()
  }
  await folderSwitch

  const rotated = await waitFor(() => rt.chatOf('b1') !== 'dm-b1', 5_000)
  assert.equal(rotated, true)
  const freshId = rt.chatOf('b1')
  const freshAgent = agents.get(freshId)
  assert.ok(freshAgent)

  const answered = await waitFor(() => freshAgent.session.deriveMessages().some(
    m => m.role === 'assistant' && m.content.some(b => b.type === 'text' && b.text.includes('Resumed cleanly on switched part!')),
  ), 5_000)
  assert.equal(answered, true, 'in-flight switch must promote to resume and answer on fresh part')
  await freshAgent.whenIdle()

  assert.equal(bot.failures?.['dm-b1'], undefined, 'must not surface spurious turnFailure on dm-b1 during concurrent switch')
  assert.equal(bot.blocked, undefined, 'bot must not be marked blocked by switched error turn')
})

test('R2 P1-1 rollback loop guard: failed new-part creation arms rollback guard on old part (stops after 1 attempt) and clears on new human input or resumeBot', async (t) => {
  // Part A: persistent create failure stops at 1 attempt; new human input re-arms and recovers once create succeeds.
  {
    let createAttempts = 0
    let failCreate = true
    const { rt, agents, dmAgent, calls, warnings, dispose } = await bootRealBotRuntime(t, {
      onCreate: async () => {
        createAttempts += 1
        if (failCreate) throw new Error('persistent sessionController.create failure')
      },
      onTurn: (_index, req) => {
        if (req.logicalSessionId === 'dm-b1') {
          return {
            error: {
              code: 'INVALID_REQUEST',
              status: 400,
              message: '400 INVALID_REQUEST: messages.3.1: tool_use ids were found without tool_result blocks immediately after: call_rollback_loop',
            },
          }
        }
        return { text: 'Recovered after new human input!' }
      },
    })
    try {
      dmAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'First prompt with failing create' }], source: { kind: 'user' } }))
      const stoppedOnOldPart = await waitFor(() => warnings.some(w => w.includes('stopping recovery to avoid a loop')))
      assert.equal(stoppedOnOldPart, true, 'rolled-back old part must hit rollback guard and stop looping')
      await dmAgent.whenIdle()
      await new Promise(resolve => setTimeout(resolve, 80))

      assert.equal(createAttempts, 1, `must stop after exactly 1 failed create attempt instead of looping; got ${createAttempts}`)
      assert.equal(rt.chatOf('b1'), 'dm-b1', 'session must remain on old part after failed create')
      assert.equal(calls.filter(c => c.sessionId === 'dm-b1').length, 2, 'old part runs initial failed turn + 1 rolled-back turn, then stops')

      // Once create recovers, a fresh human message clears the rollback guard and rotates cleanly.
      failCreate = false
      dmAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'Fresh human follow-up after rollback' }], source: { kind: 'user' } }))
      const rotated = await waitFor(() => rt.chatOf('b1') !== 'dm-b1')
      assert.equal(rotated, true, 'fresh human input must clear rollback guard and rotate to a clean part')
      assert.equal(createAttempts, 2)
      const freshId = rt.chatOf('b1')
      const freshAgent = agents.get(freshId)
      const answered = await waitFor(() => freshAgent.session.deriveMessages().some(
        m => m.role === 'assistant' && m.content.some(b => b.type === 'text' && b.text.includes('Recovered after new human input!')),
      ))
      assert.equal(answered, true)
      await freshAgent.whenIdle()
    } finally {
      await dispose()
    }
  }

  // Part B: resumeBot also clears the rollback guard and recovers cleanly.
  {
    let createAttempts = 0
    let failCreate = true
    const { rt, agents, dmAgent, warnings } = await bootRealBotRuntime(t, {
      onCreate: async () => {
        createAttempts += 1
        if (failCreate) throw new Error('persistent sessionController.create failure')
      },
      onTurn: (_index, req) => {
        if (req.logicalSessionId === 'dm-b1') {
          return {
            error: {
              code: 'INVALID_REQUEST',
              status: 400,
              message: '400 INVALID_REQUEST: messages.3.1: tool_use ids were found without tool_result blocks immediately after: call_rollback_resume',
            },
          }
        }
        return { text: 'Recovered after resumeBot!' }
      },
    })

    dmAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'Prompt before resumeBot' }], source: { kind: 'user' } }))
    assert.equal(await waitFor(() => warnings.some(w => w.includes('stopping recovery to avoid a loop')), 5_000), true)
    await dmAgent.whenIdle()
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(createAttempts, 1, 'must stop after 1 failed create attempt before resumeBot')

    failCreate = false
    await rt.resumeBot(rt.botOf('b1'))
    const rotated = await waitFor(() => rt.chatOf('b1') !== 'dm-b1', 5_000)
    assert.equal(rotated, true, 'resumeBot must clear rollback guard and rotate cleanly')
    assert.equal(createAttempts, 2)
    const freshAgent = agents.get(rt.chatOf('b1'))
    const answered = await waitFor(() => freshAgent.session.deriveMessages().some(
      m => m.role === 'assistant' && m.content.some(b => b.type === 'text' && b.text.includes('Recovered after resumeBot!')),
    ), 5_000)
    assert.equal(answered, true)
    await freshAgent.whenIdle()
  }
})

test('R2 P1-2 Class C remapSequence: updates subsequent compaction/prune replacement IDs for remapped interrupted-tool-result rows and passes DSH strict restore', async (t) => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-2841-p1-2-')))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

  const header = { version: 4, id: 's-p1-2-interrupted-prune', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  const u1 = createUserMessage({ content: [{ type: 'text', text: 'Turn 1 unresolved call' }], source: { kind: 'user' } })
  const a1 = createAssistantMessage({
    content: [{ type: 'tool-call', id: 'call_earlier_unresolved', name: 'inspect_status', arguments: '{"target":"one"}' }],
    source: { provider: 'mock', model: 'm' },
  })
  const u2 = createUserMessage({ content: [{ type: 'text', text: 'Turn 2 interrupted tool later pruned' }], source: { kind: 'user' } })
  const a2 = createAssistantMessage({
    content: [{ type: 'tool-call', id: 'call_interrupted', name: 'inspect_status', arguments: '{"target":"two"}' }],
    source: { provider: 'mock', model: 'm' },
  })
  // Existing interrupted-tool-result at old seq 12 (will shift to seq 13 after Class C inserts synthetic result in Turn 1).
  const interruptedOrig = {
    id: 'interrupted-tool-result-call_interrupted-12',
    role: 'tool',
    toolCallId: 'call_interrupted',
    isError: true,
    source: { kind: 'tool', callId: 'call_interrupted' },
    content: [{ type: 'text', text: 'The tool call was interrupted after it was recorded, but no result was durably recorded. Its outcome is unknown. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.' }],
  }
  const interruptedPruned1 = {
    ...interruptedOrig,
    content: [{ type: 'text', text: '[pruned once]' }],
  }
  const interruptedPruned2 = {
    ...interruptedOrig,
    content: [{ type: 'text', text: '[pruned twice]' }],
  }
  const interruptedError = { name: 'ToolOutcomeUnknownError', code: 'TOOL_OUTCOME_UNKNOWN' }
  const u3 = createUserMessage({ content: [{ type: 'text', text: 'Turn 3 prune and reply' }], source: { kind: 'user' } })
  const a3 = createAssistantMessage({
    content: [{ type: 'text', text: 'Done after prune.' }],
    source: { provider: 'mock', model: 'm' },
  })

  const rawRows = [
    // Turn 1: call_earlier_unresolved has NO tool/result before step/end -> Class C prepends 1 row (+1 seq shift).
    { seq: 0, type: 'turn/start', time: 1001, data: { turn: 1 } },
    { seq: 1, type: 'step/start', time: 1002, data: { turn: 1, step: 1 } },
    { seq: 2, type: 'user/message', time: 1003, surfaceOp: 'append', data: u1 },
    { seq: 3, type: 'assistant/message', time: 1004, surfaceOp: 'append', data: { turn: 1, step: 1, message: a1, stream: [] } },
    { seq: 4, type: 'tool/call', time: 1005, data: { turn: 1, step: 1, callId: 'call_earlier_unresolved', name: 'inspect_status', arguments: '{"target":"one"}' } },
    { seq: 5, type: 'step/end', time: 1006, data: { turn: 1, step: 1 } },
    { seq: 6, type: 'turn/end', time: 1007, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
    // Turn 2: existing interrupted-tool-result at seq 12.
    { seq: 7, type: 'turn/start', time: 1008, data: { turn: 2 } },
    { seq: 8, type: 'step/start', time: 1009, data: { turn: 2, step: 1 } },
    { seq: 9, type: 'user/message', time: 1010, surfaceOp: 'append', data: u2 },
    { seq: 10, type: 'assistant/message', time: 1011, surfaceOp: 'append', data: { turn: 2, step: 1, message: a2, stream: [] } },
    { seq: 11, type: 'tool/call', time: 1012, data: { turn: 2, step: 1, callId: 'call_interrupted', name: 'inspect_status', arguments: '{"target":"two"}' } },
    { seq: 12, type: 'tool/result', time: 1013, surfaceOp: 'append', sourceEventSeqs: [11], data: { turn: 2, step: 1, message: interruptedOrig, error: interruptedError } },
    { seq: 13, type: 'step/end', time: 1014, data: { turn: 2, step: 1 } },
    { seq: 14, type: 'turn/end', time: 1015, data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
    // Turn 3: compaction/prune replacement (and a chained second prune replacement) referencing seq 12's interrupted-tool-result ID!
    { seq: 15, type: 'turn/start', time: 1016, data: { turn: 3 } },
    { seq: 16, type: 'compaction/prune', time: 1017, data: { shadowedRange: { start: 12, end: 12 }, shadowedSeqs: [12], shadowedTokenCount: 60 } },
    { seq: 17, type: 'tool/result', time: 1018, surfaceOp: { op: 'replace', startSeq: 12, endSeq: 12 }, sourceEventSeqs: [12], data: { turn: 2, step: 1, message: interruptedPruned1, error: interruptedError } },
    { seq: 18, type: 'compaction/prune', time: 1019, data: { shadowedRange: { start: 17, end: 17 }, shadowedSeqs: [17], shadowedTokenCount: 15 } },
    { seq: 19, type: 'tool/result', time: 1020, surfaceOp: { op: 'replace', startSeq: 17, endSeq: 17 }, sourceEventSeqs: [17], data: { turn: 2, step: 1, message: interruptedPruned2, error: interruptedError } },
    { seq: 20, type: 'step/start', time: 1021, data: { turn: 3, step: 1 } },
    { seq: 21, type: 'user/message', time: 1022, surfaceOp: 'append', data: u3 },
    { seq: 22, type: 'assistant/message', time: 1023, surfaceOp: 'append', data: { turn: 3, step: 1, message: a3, stream: [] } },
    { seq: 23, type: 'step/end', time: 1024, data: { turn: 3, step: 1 } },
    { seq: 24, type: 'turn/end', time: 1025, data: { turn: 3, reason: { kind: 'completed' } } },
  ]

  const logPath = join(home, 'session.v4.jsonl.zstd')
  writeV4ZstdLog(logPath, header, rawRows)

  const parsed = parseSessionLogBuffer(readFileSync(logPath))
  const plan = planSessionLogRepair(parsed.header, parsed.events)
  assert.equal(plan.status, 'repairable', `expected repairable, got: ${JSON.stringify(plan)}`)
  assert.equal(plan.repairedUnresolvedToolCalls, 1)

  const interruptedEvents = plan.events.filter(ev => ev.type === 'tool/result' && ev.data?.message?.toolCallId === 'call_interrupted')
  assert.equal(interruptedEvents.length, 3, 'expected original append + 2 chained compaction/prune replacements')
  assert.equal(interruptedEvents[0].seq, 13)
  assert.equal(interruptedEvents[0].data.message.id, 'interrupted-tool-result-call_interrupted-13')
  assert.equal(interruptedEvents[1].data.message.id, 'interrupted-tool-result-call_interrupted-13', 'first prune replacement must match remapped original ID')
  assert.equal(interruptedEvents[2].data.message.id, 'interrupted-tool-result-call_interrupted-13', 'chained prune replacement must also match remapped original ID')

  // CLI repair & check must pass DSH's own strict v4 restore validator.
  const repairedPath = join(home, 'repaired-p1-2.v4.jsonl.zstd')
  const repaired = repairSessionDetailed(logPath, repairedPath)
  assert.equal(repaired.repaired, true, `CLI repair must succeed; got ${JSON.stringify(repaired)}`)
  assert.equal(checkSessionLog(repairedPath).valid, true)

  // Cold-resume in a real DSH runtime to verify full strict restore (`assertToolResultRewrite`).
  const storageRoot = join(home, 'sessions')
  mkdirSync(storageRoot, { recursive: true })
  const seedRoot = new Context()
  await mountAgentLoopTestDependencies(seedRoot)
  await applyJsonlPersistence(seedRoot, { root: storageRoot })
  await mountAgentLoopTestHarness(seedRoot)
  const { agents: seedAgents } = await new Promise(resolve => seedRoot.inject(['agents'], resolve))
  const { agent: seeded } = await seedAgents.create({
    sessionId: SessionId('s-p1-2-interrupted-prune'),
    agentOptions: { provider: 'mock', model: 'm' },
    meta: { cwd: home },
  })
  await seedRoot.sessions.flush(seeded.session)
  const { location } = await seedRoot.sessionPersistence.stat(SessionId('s-p1-2-interrupted-prune'))
  await seedRoot.fiber.dispose()
  writeFileSync(location.path, readFileSync(repairedPath))

  const coldRoot = new Context()
  t.after(() => coldRoot.fiber.dispose())
  await mountAgentLoopTestDependencies(coldRoot)
  await applyJsonlPersistence(coldRoot, { root: storageRoot })
  await mountAgentLoopTestHarness(coldRoot)
  const { agents: coldAgents } = await new Promise(resolve => coldRoot.inject(['agents'], resolve))
  const { agent: resumed } = await coldAgents.resume({
    resumeSessionId: SessionId('s-p1-2-interrupted-prune'),
    agentOptions: { provider: 'mock', model: 'm' },
  })
  assert.equal(findMalformedToolHistory(resumed.session.deriveMessages()), undefined)
})

test('R2 P2 group chat reset: fresh user-originated bot/room messages clear toolHistoryRecovered while automated room retries/forwards do not', async (t) => {
  let allowPart2Success = false
  const { rt, agents, calls } = await bootRealBotRuntime(t, {
    withGroup: true,
    onTurn: (_index, req) => {
      if (req.logicalSessionId === 'grp-b1') {
        return {
          error: {
            code: 'INVALID_REQUEST',
            status: 400,
            message: '400 INVALID_REQUEST: messages.3.1: tool_use ids were found without tool_result blocks immediately after: call_grp_1',
          },
        }
      }
      if (req.logicalSessionId === 'part-1') {
        return {
          error: {
            code: 'INVALID_REQUEST',
            status: 400,
            message: '400 INVALID_REQUEST: messages.4.1: tool_use ids were found without tool_result blocks immediately after: call_grp_2',
          },
        }
      }
      if (allowPart2Success) return { text: 'Group member recovered cleanly on part-2!' }
      return { text: 'Unexpected recovery' }
    },
  })

  // Create the room's own session and trigger real groups.js rounds via group_relay
  // so fresh user messages flow through groups.js:3244 -> rt.deliver(role: 'room', userOriginated: true).
  const { agent: roomAgent } = await agents.create({
    sessionId: 'room-r1',
    agentOptions: { provider: 'mock', model: 'm', maxTokens: 4_000 },
    meta: { cwd: rt.teamFolder() },
  })
  const groupRelay = rt.teamTools.find(tool => tool.name === 'group_relay')
  assert.ok(groupRelay, 'expected real group_relay tool registered by groups.js')
  const postUserToGroup = async (text, roundId) => {
    rt.roomInbox.set('r1', [{ text }])
    await groupRelay.execute(
      { roundId },
      { agent: { id: 'room-r1', session: roomAgent.session, inbox: roomAgent.inbox }, callId: roundId, concludeTurn: () => {} },
    )
  }

  // Round 1: User posts in the group -> grp-b1 fails 400, rotates to part-1, part-1 also fails 400 and stops (bounded to 1 recovery).
  await postUserToGroup('Alpha, first group question', 'round-p2-1')
  assert.equal(await waitFor(() => rt.roomOf('r1').sessions.b1 === 'part-1', 5_000), true, 'must rotate grp-b1 to part-1 on first 400')
  const part1 = agents.get('part-1')
  assert.equal(await waitFor(() => part1.session.snapshotEvents().some(
    e => e.type === 'turn/end' && e.data?.reason?.kind === 'error',
  ), 5_000), true, 'part-1 must settle with error after 1 recovery attempt')
  await part1.whenIdle()
  assert.equal(await waitFor(() => rt.roomProgress.size === 0, 5_000), true, 'round 1 must finish cleanly')
  assert.equal(rt.roomOf('r1').sessions.b1, 'part-1', 'must stay on part-1 after hitting 1-attempt bound')

  // Automated/non-user bot/room deliveries (e.g. deferred retry or bot-to-bot call without userOriginated) must NOT reset toolHistoryRecovered.
  const callsBeforeAutomated = calls.filter(c => c.sessionId === 'part-1').length
  await rt.deliver({
    toId: 'b1',
    sessionId: 'part-1',
    role: 'room',
    roomId: 'r1',
    exchangeId: 'ex-auto-deferred',
    deferred: true,
    userOriginated: true,
    text: 'Deferred retry delivery',
  })
  assert.equal(await waitFor(() => calls.filter(c => c.sessionId === 'part-1').length > callsBeforeAutomated, 5_000), true)
  await part1.whenIdle()
  assert.equal(rt.roomOf('r1').sessions.b1, 'part-1', 'deferred bot/room retry must NOT reset toolHistoryRecovered')

  const callsBeforeBotCall = calls.filter(c => c.sessionId === 'part-1').length
  await rt.deliver({
    toId: 'b1',
    sessionId: 'part-1',
    role: 'room',
    roomId: 'r1',
    exchangeId: 'ex-bot-delegation',
    askedBy: 'b2',
    text: 'Automated peer delegation without userOriginated',
  })
  assert.equal(await waitFor(() => calls.filter(c => c.sessionId === 'part-1').length > callsBeforeBotCall, 5_000), true)
  await part1.whenIdle()
  assert.equal(rt.roomOf('r1').sessions.b1, 'part-1', 'non-user bot/room delegation must NOT reset toolHistoryRecovered')

  // Round 2: Fresh user message in the group flows through groups.js (userOriginated: true) -> resets toolHistoryRecovered -> rotates to part-2 and answers!
  allowPart2Success = true
  await postUserToGroup('Alpha, fresh user message for round 2', 'round-p2-2')
  assert.equal(await waitFor(() => rt.roomOf('r1').sessions.b1 === 'part-2', 5_000), true, 'fresh user group message must reset toolHistoryRecovered and rotate to part-2')
  const part2 = agents.get('part-2')
  assert.equal(await waitFor(() => part2.session.deriveMessages().some(
    m => m.role === 'assistant' && m.content.some(b => b.type === 'text' && b.text.includes('Group member recovered cleanly on part-2!')),
  ), 5_000), true)
  await part2.whenIdle()
  assert.equal(await waitFor(() => rt.roomProgress.size === 0, 5_000), true, 'round 2 must finish cleanly')
  assert.ok(rt.roomOf('r1').log.some(line => line.text?.includes('Group member recovered cleanly on part-2!')), 'group chat log must receive the recovered reply')
})

test('P2-2 user-input clearing: new human user input clears toolHistoryRecovered and re-arms one clean recovery attempt', async (t) => {
  let failFreshFirstTurn = true
  const { rt, agents, dmAgent, calls } = await bootRealBotRuntime(t, {
    onTurn: (_index, req) => {
      if (req.logicalSessionId === 'dm-b1') {
        return {
          error: {
            code: 'INVALID_REQUEST',
            status: 400,
            message: '400 INVALID_REQUEST: messages.3.1: tool_use ids were found without tool_result blocks immediately after: call_initial',
          },
        }
      }
      if (req.logicalSessionId === 'part-1') {
        if (failFreshFirstTurn) {
          return {
            error: {
              code: 'INVALID_REQUEST',
              status: 400,
              message: '400 INVALID_REQUEST: messages.4.1: tool_use ids were found without tool_result blocks immediately after: call_still_broken',
            },
          }
        }
        return {
          error: {
            code: 'INVALID_REQUEST',
            status: 400,
            message: '400 INVALID_REQUEST: messages.5.1: tool_use ids were found without tool_result blocks immediately after: call_new_turn',
          },
        }
      }
      return { text: 'Recovered on part-2 after new human input!' }
    },
  })

  // Turn 1: dm-b1 rotates to part-1, then part-1 fails once and stops (bounded to 1 recovery per turn).
  dmAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'First human prompt' }], source: { kind: 'user' } }))
  assert.equal(await waitFor(() => rt.chatOf('b1') === 'part-1', 5_000), true)
  const part1 = agents.get('part-1')
  assert.equal(await waitFor(() => part1.session.snapshotEvents().some(
    e => e.type === 'turn/end' && e.data?.reason?.kind === 'error',
  ), 5_000), true)
  await part1.whenIdle()
  assert.equal(rt.chatOf('b1'), 'part-1', 'must stop at part-1 on the same turn')

  // Turn 2: human sends a brand-new message -> clears toolHistoryRecovered and re-arms 1 recovery attempt!
  failFreshFirstTurn = false
  part1.followup(createUserMessage({ content: [{ type: 'text', text: 'Fresh human follow-up' }], source: { kind: 'user' } }))
  assert.equal(await waitFor(() => rt.chatOf('b1') === 'part-2', 5_000), true, 'new human input must re-arm recovery and rotate to part-2')
  const part2 = agents.get('part-2')
  assert.equal(await waitFor(() => part2.session.deriveMessages().some(
    m => m.role === 'assistant' && m.content.some(b => b.type === 'text' && b.text.includes('Recovered on part-2 after new human input!')),
  ), 5_000), true)
  await part2.whenIdle()
  assert.equal(calls.filter(c => c.sessionId === 'part-2').length, 1)
})

test('R3 P1-1 heldBack() re-enqueue: new-part init failure re-enqueues original message without clearing recovery guard or rolling over to part-2', async (t) => {
  for (const simulateRestartBeforeHeldBack of [false, true]) {
    let failFirstPart1Init = true
    let allowPart2Success = false
    const { rt, agents, dmAgent, calls, warnings, dispose } = await bootRealBotRuntime(t, {
      // Disable the unrelated 3s startup heldBack() timer so slow CI never runs heldBack()
      // before pre-recovery assertions or simulateRestartBeforeHeldBack clears the guard.
      heldBackStartupDelayMs: null,
      onTurn: (_index, req) => {
        const lastMsg = req.messages.at(-1)
        const isHandoffAckTurn = lastMsg?.role === 'user'
          && Array.isArray(lastMsg.content)
          && lastMsg.content.some(b => b.type === 'text' && b.text.includes('Part 2 starts'))
        if (req.logicalSessionId === 'part-1') {
          if (isHandoffAckTurn) return { text: 'Ready.' }
          return {
            error: {
              code: 'INVALID_REQUEST',
              status: 400,
              message: '400 INVALID_REQUEST: messages.3.1: tool_use ids were found without tool_result blocks immediately after: call_heldback_loop',
            },
          }
        }
        if (req.logicalSessionId === 'part-2' && allowPart2Success) {
          return { text: 'Recovered on part-2 after fresh human message!' }
        }
        return { text: 'Unexpected reply' }
      },
    })

    try {
      // Fail new-part initialization once AFTER bot.sessionId moves to part-1 so moveOn
      // keeps the original user message in dm-b1's inbox and defers forwarding to heldBack().
      const origEnsureCapabilities = rt.ensureCapabilities
      rt.ensureCapabilities = async (sessionId, ...rest) => {
        if (sessionId === 'part-1' && failFirstPart1Init) {
          failFirstPart1Init = false
          throw new Error('simulated transient part-1 init failure')
        }
        return origEnsureCapabilities(sessionId, ...rest)
      }

      // Seed dm-b1 with an orphan tool-call in history so Layer 1 pre-step parks the user
      // message in dm-b1's inbox and triggers a toolHistoryRepair rotation to part-1.
      const orphanAssistant = createAssistantMessage({
        content: [{ type: 'tool-call', id: 'call_seed_orphan', name: 'inspect_status', arguments: '{}' }],
        source: { provider: 'mock', model: 'm' },
      })
      dmAgent.session.append('turn/start', { turn: 1 })
      dmAgent.session.append('step/start', { turn: 1, step: 1 })
      dmAgent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Earlier turn' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      dmAgent.session.append('assistant/message', { turn: 1, step: 1, message: orphanAssistant, stream: [] }, { surfaceOp: 'append' })
      dmAgent.session.append('step/end', { turn: 1, step: 1 })
      dmAgent.session.append('turn/end', { turn: 1, reason: { kind: 'aborted' } })

      // Send the user prompt that triggers Layer 1 rotation; moveOn creates part-1, flips
      // bot.sessionId to part-1, then fails inside new-part init (ensureCapabilities('part-1')),
      // leaving the original prompt held in dm-b1's inbox for heldBack().
      dmAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'Original user prompt before init failure' }], source: { kind: 'user' } }))
      assert.equal(await waitFor(() => rt.chatOf('b1') === 'part-1'), true, 'must move pointer to part-1')
      assert.equal(
        await waitFor(() => warnings.some(w => w.includes('simulated transient part-1 init failure')) && !rt.isSwitchingPart('dm-b1')),
        true,
        'must observe simulated new-part init failure and finish switch cleanup',
      )
      await dmAgent.whenIdle()
      assert.equal(
        [...dmAgent.inbox.nextStep, ...dmAgent.inbox.nextTurn].some(m => m.content?.some(b => b.text?.includes('Original user prompt before init failure'))),
        true,
        'original prompt must remain parked in dm-b1 inbox for heldBack()',
      )

      // Optionally clear in-memory guard to simulate a host restart before heldBack() runs.
      if (simulateRestartBeforeHeldBack) {
        rt.clearToolHistoryRecovery('part-1')
      }

      // Now run heldBack(): even when part-1 immediately claims HANDOFF_ACK mid-flush,
      // parts.js re-runs heldBack() as soon as part-1 returns to idle (without stalling
      // on HELD_RETRY_MS = 5s) and forwards the original message with its recovery guard intact.
      await rt.heldBack()
      const part1 = agents.get('part-1')
      assert.ok(part1, 'part-1 agent must exist')
      assert.equal(
        await waitFor(() => warnings.some(w => w.includes('stopping recovery to avoid a loop'))),
        true,
        `heldBack() re-enqueued prompt must NOT clear guard or roll over to part-2 (restart=${simulateRestartBeforeHeldBack}, chat=${rt.chatOf('b1')}, part1Status=${part1.status}, dmInbox=${dmAgent.inbox.nextTurn.length}, switching=${JSON.stringify(rt.state.switching)}, warnings=${JSON.stringify(warnings)})`,
      )
      await part1.whenIdle()
      await new Promise(resolve => setTimeout(resolve, 60))

      assert.equal(rt.chatOf('b1'), 'part-1', `must stay on part-1 without rolling over to part-2 (restart=${simulateRestartBeforeHeldBack})`)
      assert.equal(agents.get('part-2'), undefined, `part-2 must not be created by re-enqueued original prompt (restart=${simulateRestartBeforeHeldBack})`)
      assert.equal(
        part1.session.deriveMessages().some(
          m => m.role === 'user' && m.content.some(b => b.type === 'text' && b.text.includes('an interrupted tool call in the previous part left the history incomplete')),
        ),
        true,
        'planPendingHandoffs must preserve toolHistoryRepair handoff reason',
      )

      // A genuinely fresh user message sent afterwards must still clear the guard and recover cleanly on part-2.
      allowPart2Success = true
      part1.followup(createUserMessage({ content: [{ type: 'text', text: 'Brand-new user prompt after heldBack stop' }], source: { kind: 'user' } }))
      assert.equal(await waitFor(() => rt.chatOf('b1') === 'part-2'), true, 'fresh user prompt must clear guard and rotate to part-2')
      const part2 = agents.get('part-2')
      assert.equal(await waitFor(() => part2.session.deriveMessages().some(
        m => m.role === 'assistant' && m.content.some(b => b.type === 'text' && b.text.includes('Recovered on part-2 after fresh human message!')),
      )), true)
      await part2.whenIdle()
      assert.ok(calls.some(c => c.sessionId === 'part-2'))
    } finally {
      await dispose()
    }
  }
})

test('R3 P1-2 late tool/result rehoming: uniquely matched late tool/result is moved back before step/end, preserves real output, and passes DSH strict recovery', async (t) => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-2841-p1-2-rehome-')))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

  // Subcase A: single orphan tool/call with a uniquely matched late tool/result right after turn/end + a later Turn 2.
  const header = { version: 4, id: 's-p1-2-rehome-real', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  const u1 = createUserMessage({ content: [{ type: 'text', text: 'Write report file' }], source: { kind: 'user' } })
  const a1 = createAssistantMessage({
    content: [{ type: 'tool-call', id: 'call_real_1', name: 'inspect_status', arguments: '{"target":"prod"}' }],
    source: { provider: 'mock', model: 'm' },
  })
  const realToolResult = {
    id: 'real-tool-res-1',
    role: 'tool',
    toolCallId: 'call_real_1',
    isError: false,
    source: { kind: 'tool', callId: 'call_real_1' },
    content: [{ type: 'text', text: 'REAL_PERSISTED_TOOL_OUTPUT_42: report written successfully' }],
  }
  const u2 = createUserMessage({ content: [{ type: 'text', text: 'Follow-up after late result' }], source: { kind: 'user' } })
  const a2 = createAssistantMessage({
    content: [{ type: 'text', text: 'Turn 2 answer.' }],
    source: { provider: 'mock', model: 'm' },
  })

  const rawRows = [
    { seq: 0, type: 'turn/start', time: 1001, data: { turn: 1 } },
    { seq: 1, type: 'step/start', time: 1002, data: { turn: 1, step: 1 } },
    { seq: 2, type: 'user/message', time: 1003, surfaceOp: 'append', data: u1 },
    { seq: 3, type: 'assistant/message', time: 1004, surfaceOp: 'append', data: { turn: 1, step: 1, message: a1, stream: [] } },
    { seq: 4, type: 'tool/call', time: 1005, data: { turn: 1, step: 1, callId: 'call_real_1', name: 'inspect_status', arguments: '{"target":"prod"}' } },
    { seq: 5, type: 'step/end', time: 1006, data: { turn: 1, step: 1 } },
    { seq: 6, type: 'turn/end', time: 1007, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
    // Late real tool/result persisted after turn/end, explicitly referencing seq 4 (tool/call call_real_1).
    { seq: 7, type: 'tool/result', time: 1008, surfaceOp: 'append', sourceEventSeqs: [4], data: { turn: 1, step: 1, message: realToolResult } },
    // Subsequent healthy Turn 2.
    { seq: 8, type: 'turn/start', time: 1009, data: { turn: 2 } },
    { seq: 9, type: 'step/start', time: 1010, data: { turn: 2, step: 1 } },
    { seq: 10, type: 'user/message', time: 1011, surfaceOp: 'append', data: u2 },
    { seq: 11, type: 'assistant/message', time: 1012, surfaceOp: 'append', data: { turn: 2, step: 1, message: a2, stream: [] } },
    { seq: 12, type: 'step/end', time: 1013, data: { turn: 2, step: 1 } },
    { seq: 13, type: 'turn/end', time: 1014, data: { turn: 2, reason: { kind: 'completed' } } },
  ]

  const logPath = join(home, 'rehome.v4.jsonl.zstd')
  writeV4ZstdLog(logPath, header, rawRows)

  const parsed = parseSessionLogBuffer(readFileSync(logPath))
  const plan = planSessionLogRepair(parsed.header, parsed.events)
  assert.equal(plan.status, 'repairable', `expected repairable, got: ${JSON.stringify(plan)}`)
  assert.equal(plan.rehomedToolResults, 1)
  assert.equal(plan.droppedOrphanToolResults, 0, 'must NOT drop the real late tool/result')
  assert.equal(plan.repairedUnresolvedToolCalls, 0, 'must NOT overwrite real result with synthetic TOOL_OUTCOME_UNKNOWN')

  const movedResult = plan.events.find(ev => ev.type === 'tool/result' && ev.data?.message?.toolCallId === 'call_real_1')
  const turn1StepEnd = plan.events.find(ev => ev.type === 'step/end' && ev.data?.turn === 1 && ev.data?.step === 1)
  assert.ok(movedResult && turn1StepEnd)
  assert.equal(movedResult.seq, 5, 'late tool/result must move directly before step/end')
  assert.ok(movedResult.seq < turn1StepEnd.seq, 'moved tool/result must precede step/end')
  assert.deepEqual(movedResult.sourceEventSeqs, [4])
  assert.equal(movedResult.data.message.id, 'real-tool-res-1', 'original message id must be preserved')
  assert.equal(movedResult.data.message.content[0].text, 'REAL_PERSISTED_TOOL_OUTPUT_42: report written successfully', 'real persisted tool result must be preserved verbatim')
  assert.equal(movedResult.data.error, undefined, 'must NOT synthesize TOOL_OUTCOME_UNKNOWN error')

  // CLI check & repair must pass DSH's own strict v4 restore validator.
  const preCheck = checkSessionLog(logPath)
  assert.equal(preCheck.valid, false)
  assert.equal(preCheck.repairable, true)
  assert.equal(preCheck.rehomedToolResults, 1)

  const repairedPath = join(home, 'rehome-repaired.v4.jsonl.zstd')
  const repaired = repairSessionDetailed(logPath, repairedPath)
  assert.equal(repaired.repaired, true)
  assert.equal(repaired.rehomedToolResults, 1)
  assert.equal(checkSessionLog(repairedPath).valid, true)

  // Cold-resume in a real DSH runtime to verify strict v4 recovery preserves the real result.
  const storageRoot = join(home, 'sessions')
  mkdirSync(storageRoot, { recursive: true })
  const seedRoot = new Context()
  await mountAgentLoopTestDependencies(seedRoot)
  await applyJsonlPersistence(seedRoot, { root: storageRoot })
  await mountAgentLoopTestHarness(seedRoot)
  const { agents: seedAgents } = await new Promise(resolve => seedRoot.inject(['agents'], resolve))
  const { agent: seeded } = await seedAgents.create({
    sessionId: SessionId('s-p1-2-rehome-real'),
    agentOptions: { provider: 'mock', model: 'm' },
    meta: { cwd: home },
  })
  await seedRoot.sessions.flush(seeded.session)
  const { location } = await seedRoot.sessionPersistence.stat(SessionId('s-p1-2-rehome-real'))
  await seedRoot.fiber.dispose()
  writeFileSync(location.path, readFileSync(repairedPath))

  const coldRoot = new Context()
  t.after(() => coldRoot.fiber.dispose())
  await mountAgentLoopTestDependencies(coldRoot)
  await applyJsonlPersistence(coldRoot, { root: storageRoot })
  await mountAgentLoopTestHarness(coldRoot)
  const { agents: coldAgents } = await new Promise(resolve => coldRoot.inject(['agents'], resolve))
  const { agent: resumed } = await coldAgents.resume({
    resumeSessionId: SessionId('s-p1-2-rehome-real'),
    agentOptions: { provider: 'mock', model: 'm' },
  })
  const derived = resumed.session.deriveMessages()
  assert.equal(findMalformedToolHistory(derived), undefined)
  assert.equal(
    derived.some(m => m.role === 'tool' && m.toolCallId === 'call_real_1' && m.content?.[0]?.text === 'REAL_PERSISTED_TOOL_OUTPUT_42: report written successfully'),
    true,
    'cold-resumed DSH session must preserve the real persisted tool result',
  )

  // Subcase B: parallel calls where call_real_1 has a verifiable late result and call_missing_2 genuinely has none.
  // Rehome must preserve call_real_1's real output while Class C closes ONLY call_missing_2 with TOOL_OUTCOME_UNKNOWN.
  const headerParallel = { version: 4, id: 's-p1-2-rehome-parallel', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  const aParallel = createAssistantMessage({
    content: [
      { type: 'tool-call', id: 'call_real_1', name: 'inspect_status', arguments: '{"target":"one"}' },
      { type: 'tool-call', id: 'call_missing_2', name: 'inspect_status', arguments: '{"target":"two"}' },
    ],
    source: { provider: 'mock', model: 'm' },
  })
  const parallelRows = [
    { seq: 0, type: 'turn/start', time: 1001, data: { turn: 1 } },
    { seq: 1, type: 'step/start', time: 1002, data: { turn: 1, step: 1 } },
    { seq: 2, type: 'user/message', time: 1003, surfaceOp: 'append', data: u1 },
    { seq: 3, type: 'assistant/message', time: 1004, surfaceOp: 'append', data: { turn: 1, step: 1, message: aParallel, stream: [] } },
    { seq: 4, type: 'tool/call', time: 1005, data: { turn: 1, step: 1, callId: 'call_real_1', name: 'inspect_status', arguments: '{"target":"one"}' } },
    { seq: 5, type: 'tool/call', time: 1006, data: { turn: 1, step: 1, callId: 'call_missing_2', name: 'inspect_status', arguments: '{"target":"two"}' } },
    { seq: 6, type: 'step/end', time: 1007, data: { turn: 1, step: 1 } },
    { seq: 7, type: 'turn/end', time: 1008, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
    { seq: 8, type: 'tool/result', time: 1009, surfaceOp: 'append', sourceEventSeqs: [4], data: { turn: 1, step: 1, message: realToolResult } },
  ]
  const parallelLogPath = join(home, 'rehome-parallel.v4.jsonl.zstd')
  writeV4ZstdLog(parallelLogPath, headerParallel, parallelRows)
  const parallelParsed = parseSessionLogBuffer(readFileSync(parallelLogPath))
  const parallelPlan = planSessionLogRepair(parallelParsed.header, parallelParsed.events)
  assert.equal(parallelPlan.status, 'repairable', `expected parallel repairable, got: ${JSON.stringify(parallelPlan)}`)
  assert.equal(parallelPlan.rehomedToolResults, 1)
  assert.equal(parallelPlan.repairedUnresolvedToolCalls, 1)
  const realAfter = parallelPlan.events.find(ev => ev.type === 'tool/result' && ev.data?.message?.toolCallId === 'call_real_1')
  const synthAfter = parallelPlan.events.find(ev => ev.type === 'tool/result' && ev.data?.message?.toolCallId === 'call_missing_2')
  assert.equal(realAfter?.data?.message?.content?.[0]?.text, 'REAL_PERSISTED_TOOL_OUTPUT_42: report written successfully')
  assert.equal(synthAfter?.data?.error?.code, 'TOOL_OUTCOME_UNKNOWN')
  const parallelRepairedPath = join(home, 'rehome-parallel-repaired.v4.jsonl.zstd')
  assert.equal(repairSessionDetailed(parallelLogPath, parallelRepairedPath).repaired, true)
  assert.equal(checkSessionLog(parallelRepairedPath).valid, true)
})

test('R3 P1-2 late tool/result rehoming: ambiguous or unverifiable late tool/result rejects auto-repair rather than silently overwriting real output', async (t) => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-2841-p1-2-reject-')))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

  const u1 = createUserMessage({ content: [{ type: 'text', text: 'Run command' }], source: { kind: 'user' } })
  const makeCallAssistant = callId => createAssistantMessage({
    content: [{ type: 'tool-call', id: callId, name: 'inspect_status', arguments: '{"target":"prod"}' }],
    source: { provider: 'mock', model: 'm' },
  })
  const makeRealResult = (id, callId, text) => ({
    id,
    role: 'tool',
    toolCallId: callId,
    isError: false,
    source: { kind: 'tool', callId },
    content: [{ type: 'text', text }],
  })
  const baseHeader = (id, isSeeded = false) => ({
    type: 'session',
    version: 4,
    id,
    createdAt: 1000,
    cwd: home,
    isSeeded,
    delegationDepth: 0,
  })

  // Case 1: Ambiguous — two competing late tool/result rows reference the same orphan tool/call.
  {
    const header = baseHeader('s-ambig-dup-late')
    const events = [
      { seq: 0, type: 'turn/start', time: 1001, data: { turn: 1 } },
      { seq: 1, type: 'step/start', time: 1002, data: { turn: 1, step: 1 } },
      { seq: 2, type: 'user/message', time: 1003, surfaceOp: 'append', data: u1 },
      { seq: 3, type: 'assistant/message', time: 1004, surfaceOp: 'append', data: { turn: 1, step: 1, message: makeCallAssistant('call_ambig'), stream: [] } },
      { seq: 4, type: 'tool/call', time: 1005, data: { turn: 1, step: 1, callId: 'call_ambig', name: 'inspect_status', arguments: '{"target":"prod"}' } },
      { seq: 5, type: 'step/end', time: 1006, data: { turn: 1, step: 1 } },
      { seq: 6, type: 'turn/end', time: 1007, data: { turn: 1, reason: { kind: 'aborted' } } },
      { seq: 7, type: 'tool/result', time: 1008, surfaceOp: 'append', sourceEventSeqs: [4], data: { turn: 1, step: 1, message: makeRealResult('r1', 'call_ambig', 'REAL OUTPUT A') } },
      { seq: 8, type: 'tool/result', time: 1009, surfaceOp: 'append', sourceEventSeqs: [4], data: { turn: 1, step: 1, message: makeRealResult('r2', 'call_ambig', 'REAL OUTPUT B') } },
    ]
    const plan = planSessionLogRepair(header, events)
    assert.equal(plan.status, 'unrepairable', 'duplicate late tool/results for one orphan call must reject auto-repair')
    assert.equal(plan.repaired, false)
    assert.match(plan.reason, /ambiguous|multiple/i)

    const logPath = join(home, 'ambig-dup.v4.jsonl.zstd')
    writeV4ZstdLog(logPath, { version: 4, id: header.id, createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }, events)
    assert.equal(checkSessionLog(logPath).repairable, false)
    assert.throws(() => repairSessionDetailed(logPath, join(home, 'should-not-write.zstd')), /ambiguous|multiple/i)
  }

  // Case 2: Unverifiable reference — late tool/result matches callId but omits sourceEventSeqs.
  {
    const header = baseHeader('s-unverifiable-no-ref')
    const events = [
      { seq: 0, type: 'turn/start', time: 1001, data: { turn: 1 } },
      { seq: 1, type: 'step/start', time: 1002, data: { turn: 1, step: 1 } },
      { seq: 2, type: 'user/message', time: 1003, surfaceOp: 'append', data: u1 },
      { seq: 3, type: 'assistant/message', time: 1004, surfaceOp: 'append', data: { turn: 1, step: 1, message: makeCallAssistant('call_no_ref'), stream: [] } },
      { seq: 4, type: 'tool/call', time: 1005, data: { turn: 1, step: 1, callId: 'call_no_ref', name: 'inspect_status', arguments: '{"target":"prod"}' } },
      { seq: 5, type: 'step/end', time: 1006, data: { turn: 1, step: 1 } },
      { seq: 6, type: 'turn/end', time: 1007, data: { turn: 1, reason: { kind: 'aborted' } } },
      { seq: 7, type: 'tool/result', time: 1008, surfaceOp: 'append', data: { turn: 1, step: 1, message: makeRealResult('r-noref', 'call_no_ref', 'REAL OUTPUT WITHOUT REF') } },
    ]
    const plan = planSessionLogRepair(header, events)
    assert.equal(plan.status, 'unrepairable', 'late tool/result missing sourceEventSeqs must reject auto-repair rather than dropping real output')
    assert.equal(plan.repaired, false)
  }

  // Case 3: Unverifiable turn/step mismatch — sourceEventSeqs cites tool/call seq 4, but turn/step disagrees.
  {
    const header = baseHeader('s-unverifiable-turn-step')
    const events = [
      { seq: 0, type: 'turn/start', time: 1001, data: { turn: 1 } },
      { seq: 1, type: 'step/start', time: 1002, data: { turn: 1, step: 1 } },
      { seq: 2, type: 'user/message', time: 1003, surfaceOp: 'append', data: u1 },
      { seq: 3, type: 'assistant/message', time: 1004, surfaceOp: 'append', data: { turn: 1, step: 1, message: makeCallAssistant('call_bad_step'), stream: [] } },
      { seq: 4, type: 'tool/call', time: 1005, data: { turn: 1, step: 1, callId: 'call_bad_step', name: 'inspect_status', arguments: '{"target":"prod"}' } },
      { seq: 5, type: 'step/end', time: 1006, data: { turn: 1, step: 1 } },
      { seq: 6, type: 'turn/end', time: 1007, data: { turn: 1, reason: { kind: 'aborted' } } },
      { seq: 7, type: 'tool/result', time: 1008, surfaceOp: 'append', sourceEventSeqs: [4], data: { turn: 2, step: 1, message: makeRealResult('r-badstep', 'call_bad_step', 'REAL OUTPUT BAD STEP') } },
    ]
    const plan = planSessionLogRepair(header, events)
    assert.equal(plan.status, 'unrepairable', 'late tool/result with mismatched turn/step must reject auto-repair')
    assert.equal(plan.repaired, false)
  }

  // Case 4: Unverifiable event order — a later turn already produced an assistant reply before the late tool/result arrived.
  {
    const header = baseHeader('s-unverifiable-order')
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'Next turn' }], source: { kind: 'user' } })
    const a2 = createAssistantMessage({ content: [{ type: 'text', text: 'Replied without tool result' }], source: { provider: 'mock', model: 'm' } })
    const events = [
      { seq: 0, type: 'turn/start', time: 1001, data: { turn: 1 } },
      { seq: 1, type: 'step/start', time: 1002, data: { turn: 1, step: 1 } },
      { seq: 2, type: 'user/message', time: 1003, surfaceOp: 'append', data: u1 },
      { seq: 3, type: 'assistant/message', time: 1004, surfaceOp: 'append', data: { turn: 1, step: 1, message: makeCallAssistant('call_late_order'), stream: [] } },
      { seq: 4, type: 'tool/call', time: 1005, data: { turn: 1, step: 1, callId: 'call_late_order', name: 'inspect_status', arguments: '{"target":"prod"}' } },
      { seq: 5, type: 'step/end', time: 1006, data: { turn: 1, step: 1 } },
      { seq: 6, type: 'turn/end', time: 1007, data: { turn: 1, reason: { kind: 'aborted' } } },
      { seq: 7, type: 'turn/start', time: 1008, data: { turn: 2 } },
      { seq: 8, type: 'step/start', time: 1009, data: { turn: 2, step: 1 } },
      { seq: 9, type: 'user/message', time: 1010, surfaceOp: 'append', data: u2 },
      { seq: 10, type: 'assistant/message', time: 1011, surfaceOp: 'append', data: { turn: 2, step: 1, message: a2, stream: [] } },
      { seq: 11, type: 'step/end', time: 1012, data: { turn: 2, step: 1 } },
      { seq: 12, type: 'turn/end', time: 1013, data: { turn: 2, reason: { kind: 'completed' } } },
      { seq: 13, type: 'tool/result', time: 1014, surfaceOp: 'append', sourceEventSeqs: [4], data: { turn: 1, step: 1, message: makeRealResult('r-lateorder', 'call_late_order', 'REAL OUTPUT AFTER TURN 2') } },
    ]
    const plan = planSessionLogRepair(header, events)
    assert.equal(plan.status, 'unrepairable', 'late tool/result arriving after a subsequent assistant reply/turn must reject auto-repair')
    assert.equal(plan.repaired, false)
  }

  // Case 5: Cross-segment boundary — late tool/result appears after session/end-seed.
  {
    const header = baseHeader('s-unverifiable-cross-segment', true)
    const events = [
      { seq: 0, type: 'turn/start', time: 1001, data: { turn: 1 } },
      { seq: 1, type: 'step/start', time: 1002, data: { turn: 1, step: 1 } },
      { seq: 2, type: 'user/message', time: 1003, surfaceOp: 'append', data: u1 },
      { seq: 3, type: 'assistant/message', time: 1004, surfaceOp: 'append', data: { turn: 1, step: 1, message: makeCallAssistant('call_cross_seg'), stream: [] } },
      { seq: 4, type: 'tool/call', time: 1005, data: { turn: 1, step: 1, callId: 'call_cross_seg', name: 'inspect_status', arguments: '{"target":"prod"}' } },
      { seq: 5, type: 'step/end', time: 1006, data: { turn: 1, step: 1 } },
      { seq: 6, type: 'turn/end', time: 1007, data: { turn: 1, reason: { kind: 'aborted' } } },
      { seq: 7, type: 'session/end-seed', time: 1008, data: { inherited: true } },
      { seq: 8, type: 'tool/result', time: 1009, surfaceOp: 'append', sourceEventSeqs: [4], data: { turn: 1, step: 1, message: makeRealResult('r-crossseg', 'call_cross_seg', 'REAL OUTPUT ACROSS SEED') } },
    ]
    const plan = planSessionLogRepair(header, events)
    assert.equal(plan.status, 'unrepairable', 'late tool/result crossing session/end-seed boundary must reject auto-repair')
    assert.equal(plan.repaired, false)
  }

  // Case 6: Ambiguous — two unresolved steps in the same segment share the same callId.
  {
    const header = baseHeader('s-ambig-same-callid')
    const events = [
      { seq: 0, type: 'turn/start', time: 1001, data: { turn: 1 } },
      { seq: 1, type: 'step/start', time: 1002, data: { turn: 1, step: 1 } },
      { seq: 2, type: 'user/message', time: 1003, surfaceOp: 'append', data: u1 },
      { seq: 3, type: 'assistant/message', time: 1004, surfaceOp: 'append', data: { turn: 1, step: 1, message: makeCallAssistant('call_dup'), stream: [] } },
      { seq: 4, type: 'tool/call', time: 1005, data: { turn: 1, step: 1, callId: 'call_dup', name: 'inspect_status', arguments: '{"target":"prod"}' } },
      { seq: 5, type: 'step/end', time: 1006, data: { turn: 1, step: 1 } },
      { seq: 6, type: 'turn/end', time: 1007, data: { turn: 1, reason: { kind: 'aborted' } } },
      { seq: 7, type: 'turn/start', time: 1008, data: { turn: 2 } },
      { seq: 8, type: 'step/start', time: 1009, data: { turn: 2, step: 1 } },
      { seq: 9, type: 'assistant/message', time: 1010, surfaceOp: 'append', data: { turn: 2, step: 1, message: makeCallAssistant('call_dup'), stream: [] } },
      { seq: 10, type: 'tool/call', time: 1011, data: { turn: 2, step: 1, callId: 'call_dup', name: 'inspect_status', arguments: '{"target":"prod"}' } },
      { seq: 11, type: 'step/end', time: 1012, data: { turn: 2, step: 1 } },
      { seq: 12, type: 'turn/end', time: 1013, data: { turn: 2, reason: { kind: 'aborted' } } },
      { seq: 13, type: 'tool/result', time: 1014, surfaceOp: 'append', sourceEventSeqs: [10], data: { turn: 2, step: 1, message: makeRealResult('r-dup', 'call_dup', 'REAL OUTPUT DUP CALLID') } },
    ]
    const plan = planSessionLogRepair(header, events)
    assert.equal(plan.status, 'unrepairable', 'late tool/result matching duplicate callId across multiple unresolved steps must reject auto-repair')
    assert.equal(plan.repaired, false)
  }
})

test('R4 P1-1 pastOwners restore after reload: HANDOFF_ACK turn 1 must not clear recovery guard before forwarded original message hits 400', async (t) => {
  let failFirstPart1Init = true
  let holdPastOwnersForward = false
  let releasePastOwnersForward
  let pastOwnersForwardPaused
  const pastOwnersForwardReached = new Promise(resolve => { pastOwnersForwardPaused = resolve })
  let allowPart2Success = false

  const { rt, agents, dmAgent, calls, warnings } = await bootRealBotRuntime(t, {
    heldBackStartupDelayMs: null,
    onTurn: (_index, req) => {
      if (req.logicalSessionId === 'part-1') {
        return {
          error: {
            code: 'INVALID_REQUEST',
            status: 400,
            message: '400 INVALID_REQUEST: messages.3.1: tool_use ids were found without tool_result blocks immediately after: call_past_owners_reload',
          },
        }
      }
      if (req.logicalSessionId === 'part-2' && allowPart2Success) {
        return { text: 'Recovered on part-2 after fresh human message!' }
      }
      return { text: 'Unexpected reply' }
    },
  })

  const origEnsureCapabilities = rt.ensureCapabilities
  rt.ensureCapabilities = async (sessionId, ...rest) => {
    if (sessionId === 'part-1' && failFirstPart1Init) {
      failFirstPart1Init = false
      throw new Error('simulated transient part-1 init failure')
    }
    if (sessionId === 'part-1' && holdPastOwnersForward) {
      holdPastOwnersForward = false
      pastOwnersForwardPaused()
      await new Promise(resolve => { releasePastOwnersForward = resolve })
    }
    return origEnsureCapabilities(sessionId, ...rest)
  }

  // Seed dm-b1 with an orphan tool-call so Layer 1 pre-step rotates (resume: false) to part-1.
  const orphanAssistant = createAssistantMessage({
    content: [{ type: 'tool-call', id: 'call_seed_past_owners', name: 'inspect_status', arguments: '{}' }],
    source: { provider: 'mock', model: 'm' },
  })
  dmAgent.session.append('turn/start', { turn: 1 })
  dmAgent.session.append('step/start', { turn: 1, step: 1 })
  dmAgent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Earlier turn' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  dmAgent.session.append('assistant/message', { turn: 1, step: 1, message: orphanAssistant, stream: [] }, { surfaceOp: 'append' })
  dmAgent.session.append('step/end', { turn: 1, step: 1 })
  dmAgent.session.append('turn/end', { turn: 1, reason: { kind: 'aborted' } })

  const originalPrompt = createUserMessage({
    content: [{ type: 'text', text: 'Original user prompt before host reload' }],
    source: { kind: 'user' },
  })
  dmAgent.followup(originalPrompt)
  assert.equal(await waitFor(() => rt.chatOf('b1') === 'part-1', 5_000), true, 'must move pointer to part-1')
  assert.equal(
    await waitFor(() => warnings.some(w => w.includes('simulated transient part-1 init failure')) && !rt.isSwitchingPart('dm-b1'), 5_000),
    true,
    'must observe simulated new-part init failure and finish switch cleanup',
  )
  await dmAgent.whenIdle()

  // Simulate host reload clearing in-memory toolHistoryRecovered while state.switching['dm-b1'] remains persisted.
  rt.clearToolHistoryRecovery('part-1')

  // Trigger pastOwners pre-step on dm-b1 FIRST (re-waking the parked original prompt),
  // pausing its forward() right after armToolHistoryRecovery so heldBack() delivers HANDOFF_ACK
  // and completes Turn 1 on part-1 before the forwarded original prompt runs as Turn 2.
  const parked = [...dmAgent.inbox.nextStep, ...dmAgent.inbox.nextTurn]
    .find(m => m.content?.some(b => b.text?.includes('Original user prompt before host reload')))
  assert.ok(parked, 'original prompt must remain parked in dm-b1 inbox')
  holdPastOwnersForward = true
  dmAgent.inbox.remove?.(parked.id)
  dmAgent.followup(parked)
  await pastOwnersForwardReached

  // Now heldBack() delivers HANDOFF_ACK to part-1 and Turn 1 finishes cleanly.
  await rt.heldBack()
  const part1 = agents.get('part-1')
  assert.ok(part1, 'part-1 agent must exist')
  assert.equal(
    await waitFor(() => part1.session.snapshotEvents().some(e => e.type === 'turn/end' && e.data?.turn === 1 && e.data?.reason?.kind !== 'error'), 5_000),
    true,
    'HANDOFF_ACK turn 1 must complete cleanly on part-1',
  )
  await part1.whenIdle()

  // Resume pastOwners's forward(): original prompt runs as Turn 2 on part-1 and hits 400.
  releasePastOwnersForward()
  assert.equal(
    await waitFor(() => warnings.some(w => w.includes('stopping recovery to avoid a loop')), 5_000),
    true,
    'pastOwners-restored guard must survive HANDOFF_ACK turn 1 and stop recovery on Turn 2 400',
  )
  await part1.whenIdle()
  await new Promise(resolve => setTimeout(resolve, 60))

  assert.equal(rt.chatOf('b1'), 'part-1', 'must NOT roll over to part-2 after HANDOFF_ACK turn 1 + forwarded Turn 2 400')
  assert.equal(agents.get('part-2'), undefined, 'part-2 must not be created by forwarded original prompt')

  // Fresh human input afterwards must still clear the guard and recover cleanly on part-2.
  allowPart2Success = true
  part1.followup(createUserMessage({ content: [{ type: 'text', text: 'Fresh user prompt after pastOwners stop' }], source: { kind: 'user' } }))
  assert.equal(await waitFor(() => rt.chatOf('b1') === 'part-2', 5_000), true, 'fresh user prompt must clear guard and rotate to part-2')
  const part2 = agents.get('part-2')
  assert.equal(await waitFor(() => part2.session.deriveMessages().some(
    m => m.role === 'assistant' && m.content.some(b => b.type === 'text' && b.text.includes('Recovered on part-2 after fresh human message!')),
  ), 5_000), true)
  await part2.whenIdle()
  assert.ok(calls.some(c => c.sessionId === 'part-2'))
})

test('R4 P1-2 late real tool/result after synthetic TOOL_OUTCOME_UNKNOWN or prior result refuses auto-repair instead of silently deleting real output', async (t) => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-2841-r4-p1-2-')))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

  const u1 = createUserMessage({ content: [{ type: 'text', text: 'Deploy artifact' }], source: { kind: 'user' } })
  const makeCallAssistant = callId => createAssistantMessage({
    content: [{ type: 'tool-call', id: callId, name: 'inspect_status', arguments: '{"target":"prod"}' }],
    source: { provider: 'mock', model: 'm' },
  })
  const makeUnknownResult = (seq, callId) => ({
    id: `interrupted-tool-result-${callId}-${seq}`,
    role: 'tool',
    toolCallId: callId,
    isError: true,
    source: { kind: 'tool', callId },
    content: [{ type: 'text', text: 'The tool call was interrupted after it was recorded, but no result was durably recorded. Its outcome is unknown. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.' }],
  })
  const makeRealResult = (id, callId, text) => ({
    id,
    role: 'tool',
    toolCallId: callId,
    isError: false,
    source: { kind: 'tool', callId },
    content: [{ type: 'text', text }],
  })
  const baseHeader = id => ({
    type: 'session',
    version: 4,
    id,
    createdAt: 1000,
    cwd: home,
    isSeeded: false,
    delegationDepth: 0,
  })

  // Case A: DSH already wrote synthetic TOOL_OUTCOME_UNKNOWN for call_unknown_real,
  // and a late real tool/result referencing that same tool/call arrives after turn/end.
  {
    const header = baseHeader('s-unknown-then-late-real')
    const events = [
      { seq: 0, type: 'turn/start', time: 1001, data: { turn: 1 } },
      { seq: 1, type: 'step/start', time: 1002, data: { turn: 1, step: 1 } },
      { seq: 2, type: 'user/message', time: 1003, surfaceOp: 'append', data: u1 },
      { seq: 3, type: 'assistant/message', time: 1004, surfaceOp: 'append', data: { turn: 1, step: 1, message: makeCallAssistant('call_unknown_real'), stream: [] } },
      { seq: 4, type: 'tool/call', time: 1005, data: { turn: 1, step: 1, callId: 'call_unknown_real', name: 'inspect_status', arguments: '{"target":"prod"}' } },
      {
        seq: 5,
        type: 'tool/result',
        time: 1006,
        surfaceOp: 'append',
        sourceEventSeqs: [4],
        data: {
          turn: 1,
          step: 1,
          message: makeUnknownResult(5, 'call_unknown_real'),
          error: { name: 'ToolOutcomeUnknownError', code: 'TOOL_OUTCOME_UNKNOWN' },
        },
      },
      { seq: 6, type: 'step/end', time: 1007, data: { turn: 1, step: 1 } },
      { seq: 7, type: 'turn/end', time: 1008, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
      {
        seq: 8,
        type: 'tool/result',
        time: 1009,
        surfaceOp: 'append',
        sourceEventSeqs: [4],
        data: { turn: 1, step: 1, message: makeRealResult('real-after-unknown', 'call_unknown_real', 'REAL_DEPLOY_SUCCEEDED_ID_999') },
      },
    ]
    const plan = planSessionLogRepair(header, events)
    assert.equal(plan.status, 'unrepairable', `must refuse auto-repair rather than dropping real output after TOOL_OUTCOME_UNKNOWN; got ${JSON.stringify(plan)}`)
    assert.equal(plan.repaired, false)
    assert.match(plan.reason, /TOOL_OUTCOME_UNKNOWN/)

    const logPath = join(home, 'unknown-then-real.v4.jsonl.zstd')
    writeV4ZstdLog(logPath, { version: 4, id: header.id, createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }, events)
    assert.equal(checkSessionLog(logPath).repairable, false)
    assert.throws(() => repairSessionDetailed(logPath, join(home, 'should-not-write-unknown.zstd')), /TOOL_OUTCOME_UNKNOWN/)
  }

  // Case B: Late real tool/result after TOOL_OUTCOME_UNKNOWN that omits sourceEventSeqs
  // (matches only by toolCallId) must also fail closed.
  {
    const header = baseHeader('s-unknown-then-late-real-noref')
    const events = [
      { seq: 0, type: 'turn/start', time: 1001, data: { turn: 1 } },
      { seq: 1, type: 'step/start', time: 1002, data: { turn: 1, step: 1 } },
      { seq: 2, type: 'user/message', time: 1003, surfaceOp: 'append', data: u1 },
      { seq: 3, type: 'assistant/message', time: 1004, surfaceOp: 'append', data: { turn: 1, step: 1, message: makeCallAssistant('call_unknown_noref'), stream: [] } },
      { seq: 4, type: 'tool/call', time: 1005, data: { turn: 1, step: 1, callId: 'call_unknown_noref', name: 'inspect_status', arguments: '{"target":"prod"}' } },
      {
        seq: 5,
        type: 'tool/result',
        time: 1006,
        surfaceOp: 'append',
        sourceEventSeqs: [4],
        data: {
          turn: 1,
          step: 1,
          message: makeUnknownResult(5, 'call_unknown_noref'),
          error: { name: 'ToolOutcomeUnknownError', code: 'TOOL_OUTCOME_UNKNOWN' },
        },
      },
      { seq: 6, type: 'step/end', time: 1007, data: { turn: 1, step: 1 } },
      { seq: 7, type: 'turn/end', time: 1008, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
      {
        seq: 8,
        type: 'tool/result',
        time: 1009,
        surfaceOp: 'append',
        data: { turn: 1, step: 1, message: makeRealResult('real-after-unknown-noref', 'call_unknown_noref', 'REAL_OUTPUT_NO_SEQ_REF') },
      },
    ]
    const plan = planSessionLogRepair(header, events)
    assert.equal(plan.status, 'unrepairable', 'late real tool/result matching callId after TOOL_OUTCOME_UNKNOWN must fail closed even without sourceEventSeqs')
    assert.equal(plan.repaired, false)
    assert.match(plan.reason, /TOOL_OUTCOME_UNKNOWN/)
  }

  // Case C: Duplicate/conflicting late tool/result referencing a call that already received a prior real tool/result must also fail closed.
  {
    const header = baseHeader('s-prior-real-then-late-dup')
    const events = [
      { seq: 0, type: 'turn/start', time: 1001, data: { turn: 1 } },
      { seq: 1, type: 'step/start', time: 1002, data: { turn: 1, step: 1 } },
      { seq: 2, type: 'user/message', time: 1003, surfaceOp: 'append', data: u1 },
      { seq: 3, type: 'assistant/message', time: 1004, surfaceOp: 'append', data: { turn: 1, step: 1, message: makeCallAssistant('call_prior_real'), stream: [] } },
      { seq: 4, type: 'tool/call', time: 1005, data: { turn: 1, step: 1, callId: 'call_prior_real', name: 'inspect_status', arguments: '{"target":"prod"}' } },
      {
        seq: 5,
        type: 'tool/result',
        time: 1006,
        surfaceOp: 'append',
        sourceEventSeqs: [4],
        data: { turn: 1, step: 1, message: makeRealResult('real-first', 'call_prior_real', 'FIRST_REAL_OUTPUT') },
      },
      { seq: 6, type: 'step/end', time: 1007, data: { turn: 1, step: 1 } },
      { seq: 7, type: 'turn/end', time: 1008, data: { turn: 1, reason: { kind: 'completed' } } },
      {
        seq: 8,
        type: 'tool/result',
        time: 1009,
        surfaceOp: 'append',
        sourceEventSeqs: [4],
        data: { turn: 1, step: 1, message: makeRealResult('real-second', 'call_prior_real', 'SECOND_REAL_OUTPUT') },
      },
    ]
    const plan = planSessionLogRepair(header, events)
    assert.equal(plan.status, 'unrepairable', 'conflicting late tool/result for a callId that already received a prior tool/result must fail closed')
    assert.equal(plan.repaired, false)
  }

  // Case D (R5 P1): Real tool/result with surfaceOp: 'replace' arriving out-of-turn after TOOL_OUTCOME_UNKNOWN and session/end-seed must NOT be dropped by Class B.
  {
    const header = baseHeader('s-unknown-end-seed-then-replace-real')
    const events = [
      { seq: 0, type: 'turn/start', time: 1001, data: { turn: 1 } },
      { seq: 1, type: 'step/start', time: 1002, data: { turn: 1, step: 1 } },
      { seq: 2, type: 'user/message', time: 1003, surfaceOp: 'append', data: u1 },
      { seq: 3, type: 'assistant/message', time: 1004, surfaceOp: 'append', data: { turn: 1, step: 1, message: makeCallAssistant('call_replace_after_seed'), stream: [] } },
      { seq: 4, type: 'tool/call', time: 1005, data: { turn: 1, step: 1, callId: 'call_replace_after_seed', name: 'inspect_status', arguments: '{"target":"prod"}' } },
      {
        seq: 5,
        type: 'tool/result',
        time: 1006,
        surfaceOp: 'append',
        sourceEventSeqs: [4],
        data: {
          turn: 1,
          step: 1,
          message: makeUnknownResult(5, 'call_replace_after_seed'),
          error: { name: 'ToolOutcomeUnknownError', code: 'TOOL_OUTCOME_UNKNOWN' },
        },
      },
      { seq: 6, type: 'step/end', time: 1007, data: { turn: 1, step: 1 } },
      { seq: 7, type: 'turn/end', time: 1008, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
      { seq: 8, type: 'session/end-seed', time: 1009, data: {} },
      {
        seq: 9,
        type: 'tool/result',
        time: 1010,
        surfaceOp: { op: 'replace', startSeq: 5, endSeq: 5 },
        sourceEventSeqs: [5],
        data: { turn: 1, step: 1, message: makeRealResult('real-replace-after-seed', 'call_replace_after_seed', 'REAL_REPLACE_OUTPUT_AFTER_SEED') },
      },
    ]
    const plan = planSessionLogRepair(header, events)
    assert.equal(plan.status, 'unrepairable', 'out-of-turn replace tool/result after TOOL_OUTCOME_UNKNOWN + session/end-seed must fail closed instead of being dropped by Class B')
    assert.equal(plan.repaired, false)
    assert.match(plan.reason, /TOOL_OUTCOME_UNKNOWN/)
  }

  // Case E (R6 P1): Out-of-turn replace tool/result whose sourceEventSeqs references a normally closed tool/call (even with mismatched callId and targeting an earlier replacement) must fail closed.
  {
    const header = baseHeader('s-normal-call-then-post-seed-replace-by-callseq')
    const events = [
      { seq: 0, type: 'turn/start', time: 1001, data: { turn: 1 } },
      { seq: 1, type: 'step/start', time: 1002, data: { turn: 1, step: 1 } },
      { seq: 2, type: 'user/message', time: 1003, surfaceOp: 'append', data: u1 },
      { seq: 3, type: 'assistant/message', time: 1004, surfaceOp: 'append', data: { turn: 1, step: 1, message: makeCallAssistant('call_normal_1'), stream: [] } },
      { seq: 4, type: 'tool/call', time: 1005, data: { turn: 1, step: 1, callId: 'call_normal_1', name: 'inspect_status', arguments: '{"target":"prod"}' } },
      {
        seq: 5,
        type: 'tool/result',
        time: 1006,
        surfaceOp: 'append',
        sourceEventSeqs: [4],
        data: { turn: 1, step: 1, message: makeRealResult('res-1', 'call_normal_1', 'FIRST_OUTPUT') },
      },
      { seq: 6, type: 'step/end', time: 1007, data: { turn: 1, step: 1 } },
      { seq: 7, type: 'turn/end', time: 1008, data: { turn: 1, reason: { kind: 'completed' } } },
      { seq: 8, type: 'session/end-seed', time: 1009, data: {} },
      {
        seq: 9,
        type: 'tool/result',
        time: 1010,
        surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
        sourceEventSeqs: [4],
        data: { turn: 1, step: 1, message: makeRealResult('res-2', 'other_id', 'LATEST_OUTPUT_BY_CALLSEQ') },
      },
    ]
    const plan = planSessionLogRepair(header, events)
    assert.equal(plan.status, 'unrepairable', 'out-of-turn replace referencing a normally closed tool/call via sourceEventSeqs must fail closed')
    assert.equal(plan.repaired, false)
  }
})

test('heldBackStartupDelayMs validates edge values without Node Timeout*Warning or 1ms collapse', async (t) => {
  // Pure normalization contract
  assert.equal(resolveHeldBackStartupDelayMs(null), null)
  assert.equal(resolveHeldBackStartupDelayMs(Infinity), null)
  assert.equal(resolveHeldBackStartupDelayMs(-Infinity), RESUME_DELAY_MS)
  assert.equal(resolveHeldBackStartupDelayMs(undefined), RESUME_DELAY_MS)
  assert.equal(resolveHeldBackStartupDelayMs(-1), RESUME_DELAY_MS)
  assert.equal(resolveHeldBackStartupDelayMs(Number.NaN), RESUME_DELAY_MS)
  assert.equal(resolveHeldBackStartupDelayMs('0'), RESUME_DELAY_MS)
  assert.equal(resolveHeldBackStartupDelayMs(false), RESUME_DELAY_MS)
  assert.equal(resolveHeldBackStartupDelayMs({}), RESUME_DELAY_MS)
  assert.equal(Object.is(resolveHeldBackStartupDelayMs(0), 0), true)
  assert.equal(Object.is(resolveHeldBackStartupDelayMs(-0), 0), true)
  assert.equal(resolveHeldBackStartupDelayMs(250), 250)
  assert.equal(resolveHeldBackStartupDelayMs(2_147_483_647), 2_147_483_647)
  assert.equal(resolveHeldBackStartupDelayMs(2_147_483_648), 2_147_483_647)

  const timeoutWarnings = []
  const onWarning = (warning) => {
    if (/Timeout.*Warning/i.test(warning?.name ?? '') || /Timeout/i.test(warning?.message ?? '')) {
      timeoutWarnings.push(`${warning?.name}: ${warning?.message}`)
    }
  }
  process.on('warning', onWarning)
  t.after(() => process.off('warning', onWarning))

  const tempHomes = []
  const disposers = []
  t.after(async () => {
    for (const dispose of disposers.splice(0)) await dispose()
    for (const dir of tempHomes.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  const fired = []
  const bootLight = (label, delay) => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-delay-')))
    tempHomes.push(home)
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      workspaceId: 'ws-1',
      mainBotIds: ['b1'],
      revision: 1,
      bots: { b1: { id: 'b1', sessionId: 'part-1', name: 'Alpha', role: 'Helper', instructions: '', createdAt: 1, model: 'mock/m' } },
      rooms: {},
      switching: { 'old-part': { botId: 'b1', archiveOnly: true } },
      exchanges: [],
      exchangeTurns: {},
      questions: {},
    }))
    const ctx = fakeContext()
    ctx.fiber = { uid: 1 }
    ctx.workspaceRegistry = {
      archiveSession: async () => { fired.push(label) },
      unarchiveSession: async () => {},
    }
    const rtWarnings = []
    const rt = createRuntime(ctx, { home, memory: false, heldBackStartupDelayMs: delay })
    rt.warn = (...args) => { rtWarnings.push(args.map(String).join(' ')) }
    disposers.push(() => ctx.dispose())
    return { ctx, rt, rtWarnings }
  }

  const edgeCases = [
    ['neg', -1],
    ['nan', Number.NaN],
    ['inf', Infinity],
    ['null', null],
    ['overflow', 2_147_483_648],
    ['str', '1'],
  ]
  for (const [label, value] of edgeCases) bootLight(label, value)

  // Wait long enough that a 1ms Node setTimeout collapse would have fired and flushed warnings.
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.deepEqual(timeoutWarnings, [], 'edge values must not emit Node Timeout*Warning')
  assert.deepEqual(fired, [], 'disabled/invalid heldBackStartupDelayMs values must not collapse to 1ms')

  // Positive control: a valid finite non-negative delay fires startup heldBack().
  bootLight('valid-5ms', 5)
  assert.equal(await waitFor(() => fired.includes('valid-5ms'), 2_000), true, 'valid finite heldBackStartupDelayMs must fire startup heldBack()')

  // Startup timer must skip heldBack() if ctx.fiber became inactive before firing.
  const inactive = bootLight('inactive-fiber', 15)
  inactive.ctx.fiber.uid = null
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(fired.includes('inactive-fiber'), false, 'startup timer must not invoke heldBack() after ctx.fiber becomes inactive')
  assert.deepEqual(inactive.rtWarnings, [], 'inactive startup timer must emit no warnings')
})

test('handoffClaimedTargets cleans up on settlement, session release, empty switching, and inactive disposal', async (t) => {
  const { root, rt, agents, warnings, home, dispose } = await bootRealBotRuntime(t, {
    heldBackStartupDelayMs: null,
    onTurn: () => ({ text: 'ok' }),
  })

  const { agent: part1 } = await agents.create({
    sessionId: 'part-1',
    agentOptions: { provider: 'mock', model: 'm', maxTokens: 4_000 },
    meta: { cwd: home },
  })
  await agents.create({
    sessionId: 'dm-b2',
    agentOptions: { provider: 'mock', model: 'm', maxTokens: 4_000 },
    meta: { cwd: home },
  })
  const { agent: part2 } = await agents.create({
    sessionId: 'part-2',
    agentOptions: { provider: 'mock', model: 'm', maxTokens: 4_000 },
    meta: { cwd: home },
  })

  const handoff1 = createUserMessage({
    content: [{ type: 'text', text: 'Part 2 starts' }],
    source: { handoff: true, handoffFrom: 'dm-b1', exchangeId: 'ex-claimed-1' },
  })
  const handoff2 = createUserMessage({
    content: [{ type: 'text', text: 'Part 2 starts' }],
    source: { handoff: true, handoffFrom: 'dm-b2', exchangeId: 'ex-claimed-2' },
  })
  const seedClaimed = (agent, message) => {
    agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 0, inserted: [message] })
    agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
  }
  seedClaimed(part1, handoff1)
  seedClaimed(part2, handoff2)

  rt.state.bots.b1.sessionId = 'part-1'
  rt.state.bots.b1.segments = [{ number: 1, sessionId: 'dm-b1' }, { number: 2, sessionId: 'part-1' }]
  rt.state.bots.b2 = {
    id: 'b2',
    sessionId: 'part-2',
    name: 'Beta',
    role: 'Helper',
    instructions: '',
    createdAt: 2,
    model: 'mock/m',
    segments: [{ number: 1, sessionId: 'dm-b2' }, { number: 2, sessionId: 'part-2' }],
  }
  rt.state.switching = {
    'dm-b1': { botId: 'b1', handoffPending: true, handoffMeta: { info: { exchangeId: 'ex-claimed-1' } } },
    'dm-b2': { botId: 'b2', handoffPending: true, handoffMeta: { info: { exchangeId: 'ex-claimed-2' } } },
  }
  await rt.save()

  const heldBackCalls = []
  const origEnsureCapabilities = rt.ensureCapabilities
  rt.ensureCapabilities = (...args) => {
    heldBackCalls.push(`ensure:${args[0]}`)
    return origEnsureCapabilities(...args)
  }
  const origResolveAgent = rt.resolveAgent
  rt.resolveAgent = (...args) => {
    if (args[0] === 'dm-b1' || args[0] === 'dm-b2') heldBackCalls.push(`source:${args[0]}`)
    return origResolveAgent(...args)
  }

  // Positive control: claimed target records in handoffClaimedTargets and idle triggers heldBack().
  await rt.heldBack()
  heldBackCalls.length = 0
  root.emit('agent/status', { agent: part1, status: 'idle' })
  assert.equal(await waitFor(() => heldBackCalls.includes('ensure:part-1'), 2_000), true, 'positive control: claimed target idle must re-trigger heldBack()')
  await new Promise(resolve => setTimeout(resolve, 25))

  // 1) Settlement via confirmHandoffFlushed === true removes part-1 even while state.switching stays non-empty (dm-b2 still pending).
  part1.session.append('user/message', handoff1, { surfaceOp: 'append' })
  await rt.heldBack()
  assert.equal(rt.state.switching['dm-b1'], undefined, 'dm-b1 must settle once handoff is logged')
  assert.ok(rt.state.switching['dm-b2'], 'dm-b2 must stay pending so state.switching remains non-empty')
  heldBackCalls.length = 0
  root.emit('agent/status', { agent: part1, status: 'idle' })
  await new Promise(resolve => setTimeout(resolve, 35))
  assert.deepEqual(heldBackCalls, [], 'settled target must not retain stale handoffClaimedTargets entry')

  // 2) Volatile unload (`idle-unload`) removes part-2 from handoffClaimedTargets.
  assert.equal(rt.releaseSession('part-2', { reason: 'idle-unload', force: true }), true)
  heldBackCalls.length = 0
  root.emit('agent/status', { agent: part2, status: 'idle' })
  await new Promise(resolve => setTimeout(resolve, 35))
  assert.deepEqual(heldBackCalls, [], 'idle-unloaded target must not trigger stale heldBack()')

  // 3) Permanent forget (`part-switched`) removes part-2 from handoffClaimedTargets.
  await rt.heldBack()
  assert.equal(rt.releaseSession('part-2', { reason: 'part-switched', force: true }), true)
  heldBackCalls.length = 0
  root.emit('agent/status', { agent: part2, status: 'idle' })
  await new Promise(resolve => setTimeout(resolve, 35))
  assert.deepEqual(heldBackCalls, [], 'permanently forgotten target must not trigger stale heldBack()')

  // 4) Draining state.switching to empty in handOnHeld clears remaining handoffClaimedTargets.
  await rt.heldBack()
  rt.state.switching['dm-b2'] = { botId: 'b2', archiveOnly: true }
  await rt.save()
  await rt.heldBack()
  assert.equal(Object.keys(rt.state.switching ?? {}).length, 0)
  rt.state.switching['dm-b2'] = { botId: 'b2', handoffPending: true, handoffMeta: { info: { exchangeId: 'ex-claimed-2' } } }
  await rt.save()
  heldBackCalls.length = 0
  root.emit('agent/status', { agent: part2, status: 'idle' })
  await new Promise(resolve => setTimeout(resolve, 35))
  assert.deepEqual(heldBackCalls, [], 'draining state.switching to empty must clear stale handoffClaimedTargets')

  // 5) Root-context disposal racing a mid-flight idle->heldBack() pass must suppress "Plugin context is inactive" warnings.
  await rt.heldBack()
  root.emit('agent/status', { agent: part2, status: 'idle' })
  await dispose()
  await new Promise(resolve => setTimeout(resolve, 35))
  assert.deepEqual(
    warnings.filter(w => /Plugin context is inactive|handing on input kept in earlier parts failed/i.test(w)),
    [],
    `root dispose race must not warn Plugin context is inactive; got ${JSON.stringify(warnings)}`,
  )

  // 6) Plugin child-fiber disposal immediately after idle sets ctx.fiber.uid = null synchronously:
  //    the queued microtask must skip heldBack() completely and emit no warnings.
  const child = await bootRealBotRuntime(t, {
    heldBackStartupDelayMs: null,
    asPluginFiber: true,
    onTurn: () => ({ text: 'ok' }),
  })
  const { agent: childPart1 } = await child.agents.create({
    sessionId: 'part-1',
    agentOptions: { provider: 'mock', model: 'm', maxTokens: 4_000 },
    meta: { cwd: child.home },
  })
  seedClaimed(childPart1, handoff1)
  child.rt.state.bots.b1.sessionId = 'part-1'
  child.rt.state.bots.b1.segments = [{ number: 1, sessionId: 'dm-b1' }, { number: 2, sessionId: 'part-1' }]
  child.rt.state.switching = {
    'dm-b1': { botId: 'b1', handoffPending: true, handoffMeta: { info: { exchangeId: 'ex-claimed-1' } } },
  }
  await child.rt.save()

  const childHeldBackCalls = []
  const origChildEnsure = child.rt.ensureCapabilities
  child.rt.ensureCapabilities = (...args) => {
    childHeldBackCalls.push(`ensure:${args[0]}`)
    return origChildEnsure(...args)
  }
  await child.rt.heldBack()
  childHeldBackCalls.length = 0
  child.root.emit('agent/status', { agent: childPart1, status: 'idle' })
  await child.pluginFiber.dispose()
  await new Promise(resolve => setTimeout(resolve, 35))
  assert.deepEqual(childHeldBackCalls, [], 'queued idle microtask must not invoke heldBack() after plugin fiber dispose()')
  assert.deepEqual(
    child.warnings.filter(w => /Plugin context is inactive|handing on input kept in earlier parts failed/i.test(w)),
    [],
    `plugin fiber dispose race must not warn Plugin context is inactive; got ${JSON.stringify(child.warnings)}`,
  )
  await child.dispose()
})
