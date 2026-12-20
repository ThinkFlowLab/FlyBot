import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import repl from 'node:repl'
import { test } from 'node:test'
import { format } from 'node:util'
import * as repeatReminder from '@deepseek-ai/dsh-repeat-tool-reminder'
// Fei2411/DS-Bot#978: the real guard counts by tool name and canonical arguments;
// the group relay stream is synthesized, so that integration test does not need an LLM adapter.

import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

// Fei2411/DS-Bot#37: under DSH Desktop's default PTC preset a model may call only
// run_code, so the group_relay call made for a group chat's Session was turned down
// and no group message reached its Bots.

const TEAM = {
  version: 1,
  mainBotIds: ['chief'],
  revision: 1,
  whaleStored: true,
  bots: { chief: { id: 'chief', sessionId: 'chief', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 } },
  rooms: { room: { id: 'room', name: 'Desk', members: ['chief'], admin: 'chief', mode: 'everyone', sessions: {}, seq: 0, log: [] } },
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

function start({ presets, ptcRuntime, sessionPtcRuntime } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-agent-preset-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const agents = sessionPtcRuntime === undefined
    ? undefined
    : new Map([['room', { id: 'room', ctx: fakeContext({ services: { ptcRuntime: sessionPtcRuntime } }) }]])
  const services = {
    ...(presets === undefined ? {} : { agentPresets: { list: async () => presets } }),
    ...(ptcRuntime === undefined ? {} : { ptcRuntime }),
    ...(agents === undefined ? {} : { agents }),
  }
  const ctx = fakeContext({ services })
  // Match real Cordis: reading an un-injected service property throws unless accessed via ctx.get().
  Object.defineProperty(ctx, 'ptcRuntime', {
    get() { throw new Error('cannot get property "ptcRuntime" without inject') },
  })
  const created = []
  Object.assign(ctx, {
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id } : undefined),
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async (request) => {
        created.push(request)
        return { sessionId: `new${created.length}` }
      },
      resolveAgent: async id => ({ agent: { id, session: { id } } }),
    },
    sessionTitle: { rename: async () => {} },
  })
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  const relay = ctx.listeners.get('llm/stream').find(listener => /relayOrPass/.test(String(listener)))
  const warnings = []
  const warn = rt.warn
  rt.warn = (...args) => { warnings.push(format(...args)); return warn(...args) }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { rt, created, relay, warnings, stop }
}

async function drain(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

const userText = text => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const declared = (...names) => names.map(name => ({ name, description: '', parameters: {} }))
const relayCall = async (relay, tools) => {
  const chunks = await drain(relay({ provider: 'deepseek', model: 'v4', sessionId: 'room', messages: [userText('Hello team')], tools }, () => {
    throw new Error('a group round never reaches the model')
  }))
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
  return chunks.find(chunk => chunk.type === 'block-end').block
}

test('a new Bot Session is made with the standard preset when DSH serves it', async (t) => {
  const { rt, created, stop } = start({ presets: [{ id: 'ptc' }, { id: 'standard' }] })
  t.after(stop)
  await rt.load()
  await rt.createSession('Chief')
  assert.deepEqual(created, [{ workspaceId: 'w1', agentPreset: 'standard' }])
})

test('without a usable standard preset a Bot Session keeps DSH\'s default', async (t) => {
  for (const presets of [undefined, [{ id: 'ptc' }], [{ id: 'standard', broken: 'failed to start' }]]) {
    const { rt, created, stop } = start({ presets })
    t.after(stop)
    await rt.load()
    await rt.createSession('Chief')
    assert.deepEqual(created, [{ workspaceId: 'w1' }])
  }
})

test('a group round calls group_relay directly when the Session declares it', async (t) => {
  const { relay, stop } = start()
  t.after(stop)
  const rounds = []
  for (const tools of [declared('read', 'group_relay'), declared('run_code', 'group_relay'), declared('group_relay')]) {
    const block = await relayCall(relay, tools)
    assert.equal(block.name, 'group_relay')
    rounds.push(JSON.parse(block.arguments))
  }
  for (const args of rounds) {
    assert.match(args.roundId, /^\d+-[0-9a-f-]{36}$/)
    assert.deepEqual(validateJsonSchemaValue({ type: 'object', properties: { roundId: { type: 'string' } } }, args), [])
  }
  assert.equal(new Set(rounds.map(args => args.roundId)).size, rounds.length)
})

const runPtc = async (block, { inspect } = {}) => {
  const args = JSON.parse(block.arguments)
  let inner
  const tools = { group_relay: async input => { inner = input; return input } }
  const value = inspect === undefined
    ? await Function('tools', `return (async () => { ${args.code} })()`)(tools)
    : await Function('tools', 'inspect', `return (async () => { ${args.code} })()`)(tools, inspect)
  return { args, inner, value }
}

test('a group made under the PTC preset changes the run_code and inner relay arguments every round', async (t) => {
  const { relay, stop } = start()
  t.after(stop)
  const blocks = [await relayCall(relay, declared('run_code')), await relayCall(relay, declared('run_code'))]
  for (const block of blocks) {
    assert.equal(block.name, 'run_code')
    const { args, inner, value } = await runPtc(block)
    const roundId = args.description.match(/^Relay the group chat to its Bots \((\d+-[0-9a-f-]{36})\)$/)?.[1]
    assert.ok(roundId)
    assert.equal(
      args.code,
      `const r = await tools.group_relay({ roundId: ${JSON.stringify(roundId)} }); if (typeof inspect === 'function') { inspect(r); return } return r`,
    )
    assert.equal(args.timeoutMs, 600_000)
    assert.deepEqual(value, { roundId })
    assert.deepEqual(inner, { roundId })
    // DSH 0.2.3+ / 0.3.0 per-call mode (programFormat: 'function-body' with discardCompletion: true)
    // captures output via inspect(r) once without duplicating the return value.
    const inspected = []
    const perCall = await runPtc(block, { inspect: item => inspected.push(item) })
    assert.equal(perCall.value, undefined)
    assert.deepEqual(inspected, [{ roundId }])
  }
  assert.notEqual(blocks[0].arguments, blocks[1].arguments)
})

test('a group under a REPL PTC runtime (DSH 0.3.0) omits top-level return, works across stateful rounds, and emits inspect output (#4078)', async (t) => {
  const { relay, stop } = start({ ptcRuntime: { programFormat: 'repl' } })
  t.after(stop)
  const blocks = [await relayCall(relay, declared('run_code')), await relayCall(relay, declared('run_code'))]
  const replServer = repl.start({ prompt: '', terminal: false, useGlobal: false })
  t.after(() => replServer.close())
  const inspected = []
  const seen = []
  replServer.context.tools = {
    group_relay: async (input) => {
      seen.push(input)
      return JSON.stringify({ from: seen.length, anchor: input.roundId })
    },
  }
  replServer.context.inspect = (value) => { inspected.push(value) }
  for (const [index, block] of blocks.entries()) {
    assert.equal(block.name, 'run_code')
    const args = JSON.parse(block.arguments)
    const roundId = args.description.match(/^Relay the group chat to its Bots \((\d+-[0-9a-f-]{36})\)$/)?.[1]
    assert.ok(roundId)
    const outcome = await new Promise((resolve) => {
      replServer.eval(`${args.code}\n`, replServer.context, 'ptc-repl', (error, result) => {
        resolve(error ? { error } : { result })
      })
    })
    assert.equal(outcome.error, undefined, outcome.error?.message)
    assert.equal(outcome.result, undefined, 'inspect branch should not duplicate the completion value')
    assert.deepEqual({ ...seen[index] }, { roundId })
    assert.deepEqual(JSON.parse(inspected[index]), { from: index + 1, anchor: roundId })
  }
  // Without an inspect global (completion-value REPL), the expression evaluates to the relay result.
  delete replServer.context.inspect
  const third = await relayCall(relay, declared('run_code'))
  const thirdArgs = JSON.parse(third.arguments)
  const thirdRoundId = thirdArgs.description.match(/^Relay the group chat to its Bots \((\d+-[0-9a-f-]{36})\)$/)?.[1]
  const thirdOutcome = await new Promise((resolve) => {
    replServer.eval(`${thirdArgs.code}\n`, replServer.context, 'ptc-repl', (error, result) => {
      resolve(error ? { error } : { result })
    })
  })
  assert.equal(thirdOutcome.error, undefined, thirdOutcome.error?.message)
  assert.deepEqual(JSON.parse(thirdOutcome.result), { from: 3, anchor: thirdRoundId })
})

test('a group reads session-scoped agent.ctx ptcRuntime before falling back to root ctx (#4078)', async (t) => {
  const { relay, stop } = start({ sessionPtcRuntime: { programFormat: 'scoped-repl' } })
  t.after(stop)
  const block = await relayCall(relay, declared('run_code'))
  assert.equal(block.name, 'run_code')
  const args = JSON.parse(block.arguments)
  const roundId = args.description.match(/^Relay the group chat to its Bots \((\d+-[0-9a-f-]{36})\)$/)?.[1]
  assert.ok(roundId)
  assert.equal(
    args.code,
    `await (async () => { const r = await tools.group_relay({ roundId: ${JSON.stringify(roundId)} }); if (typeof inspect === 'function') { inspect(r); return } return r })()`,
  )
})

test('a legacy round without roundId returns the same result as a new one', async (t) => {
  const { rt, stop } = start()
  t.after(stop)
  await rt.load()
  const tool = rt.teamTools.find(def => def.name === 'group_relay')
  assert.deepEqual(validateJsonSchemaValue(tool.parameters, {}), [])
  const exec = { agent: { id: 'room' }, callId: 'legacy', signal: AbortSignal.abort() }
  // Each call names where its rows start in the group's book; the rest of the result is the same.
  const rest = (value) => {
    const { from, anchor, ...others } = JSON.parse(value)
    assert.ok(Number.isInteger(from) && typeof anchor === 'string')
    return others
  }
  const legacy = rest(await tool.execute({}, exec))
  const current = rest(await tool.execute({ roundId: `${Date.now()}-legacy` }, { ...exec, callId: 'current' }))
  assert.deepEqual(current, legacy)
  assert.deepEqual(current, {})
})

test('nine consecutive synthesized calls add no repeat-tool reminder', async (t) => {
  const { relay, stop } = start()
  t.after(stop)
  const listeners = []
  repeatReminder.apply({ on: (name, listener) => listeners.push([name, listener]) }, {
    thresholds: [3, 5, 8], include: [], exclude: [], argumentsPreviewChars: 500,
  })
  const observe = listeners.find(([name]) => name === 'tools/post-execute')[1]
  const agent = { id: 'room' }
  for (const tools of [declared('group_relay'), declared('run_code')]) {
    for (let round = 0; round < 9; round += 1) {
      const block = await relayCall(relay, tools)
      const args = JSON.parse(block.arguments)
      const exec = { name: block.name, arguments: args, agent }
      if (block.name === 'run_code') {
        const { inner } = await runPtc(block)
        exec.name = 'group_relay'
        exec.arguments = inner
        const nested = await observe(exec, {}, async () => ({ kind: 'continue' }))
        assert.equal(nested.additionalContexts, undefined, 'the inner relay stays distinct across varying run_code calls')
      }
      const decision = await observe(exec, {}, async () => ({ kind: 'continue' }))
      assert.equal(decision.additionalContexts, undefined)
    }
  }
})

test('a group Session without either relay tool ends visibly instead of calling nothing', async (t) => {
  // #826: the relay used to synthesize group_relay even when the Session did not
  // declare it, and the "unknown tool" failure left no trace.
  const { relay, warnings, stop } = start()
  t.after(stop)
  const chunks = await drain(relay({ provider: 'deepseek', model: 'v4', sessionId: 'room', messages: [userText('Hello team')], tools: declared('read', 'write') }, () => {
    throw new Error('a group round never reaches the model')
  }))
  assert.ok(!chunks.some(chunk => chunk.type === 'tool-call-delta' || chunk.block?.type === 'tool-call'))
  const text = chunks.find(chunk => chunk.type === 'text-delta')?.text
  assert.match(text ?? '', /relay tool is not available/)
  assert.equal(chunks.find(chunk => chunk.type === 'block-end')?.block?.type, 'text')
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.ok(warnings.some(line => line.includes('cannot relay')))
})
