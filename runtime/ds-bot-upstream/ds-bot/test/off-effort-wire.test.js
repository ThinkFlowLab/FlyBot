import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as PiAiPlugin from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import { install as installModels } from '../src/host/models.js'
import { offEffortRefusalOf } from '../src/host/overload.js'
import { install as installProviders } from '../src/host/providers.js'

// #4057 end-to-end wire proof: a custom anthropic-messages route whose endpoint
// accepts ONLY adaptive thinking. The recovery must (1) enable the route model's
// forceAdaptiveThinking compat through the real settings write path BEFORE stepping
// the refused 'off' selection up to a positive level, so that (2) the next request
// goes out as `thinking.type=adaptive` + `output_config.effort` on the actual wire —
// never the budget shape the endpoint just refused. Bodies are asserted as captured
// by the loopback server, not inferred from adapter state.

const GATEWAY_REFUSAL = 'custom/m requires adaptive thinking; omit thinking or use thinking.type=adaptive and output_config.effort'

function anthropicSuccess(res) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`)
  res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`)
  res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })}\n\n`)
  res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`)
  res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } })}\n\n`)
  res.end(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`)
}

function anthropicRefusal(res, message) {
  res.writeHead(400, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }))
}

// A settings service the way DSH's own behaves: leaf-wise layer merging with arrays
// replaced wholesale, revision-checked mutation, and propagation into the real pi-ai
// plugin fiber the way the loader's volatile update would (a full fiber restart,
// which re-resolves every route through the real catalog pipeline).
function fakeSettings(piAiFiber, initialProviders) {
  let revision = 0
  // The section document mirrors DSH's: the user layer is the whole llm-pi-ai
  // section, so route profiles live under its `providers` key.
  let user = { providers: structuredClone(initialProviders) }
  const leafMerge = (base, over) => {
    if (Array.isArray(over) || typeof over !== 'object' || over === null || typeof base !== 'object' || base === null || Array.isArray(base)) return over === undefined ? base : over
    const out = { ...base }
    for (const [key, value] of Object.entries(over)) out[key] = key in out ? leafMerge(out[key], value) : value
    return out
  }
  const merged = () => leafMerge({}, structuredClone(user))
  const applyOps = (target, ops) => {
    for (const op of ops) {
      const last = op.path[op.path.length - 1]
      const parent = op.path.slice(0, -1).reduce((node, key) => node?.[key], target)
      if (parent === undefined || parent === null) throw new Error(`settings path ${op.path.join('.')} does not exist`)
      if (op.op === 'set') parent[last] = op.value
      else if (op.op === 'unset') delete parent[last]
    }
    return target
  }
  const mutations = []
  return {
    mutations,
    configure: () => () => {},
    describe: () => [{
      ns: 'llm-pi-ai',
      revision,
      value: merged(),
      user: structuredClone(user),
      base: { providers: {} },
    }],
    mutate: async (ns, ops, expected) => {
      assert.equal(ns, 'llm-pi-ai')
      if (expected !== undefined && expected !== revision) throw Object.assign(new Error('settings conflict'), { code: 'settings/conflict' })
      const next = applyOps(structuredClone(user), ops)
      PiAiPlugin.Config({ providers: structuredClone(next.providers) })
      mutations.push(ops)
      await piAiFiber.update({ providers: structuredClone(next.providers) })
      user = next
      revision += 1
    },
    read: () => structuredClone(user.providers),
  }
}

async function bootWireRoute(t, respond) {
  const captured = []
  const server = createServer(async (req, res) => {
    req.setEncoding('utf8')
    let raw = ''
    for await (const chunk of req) raw += chunk
    captured.push({ url: req.url, body: JSON.parse(raw) })
    respond(captured.at(-1).body, res, captured.length)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const baseURL = `http://127.0.0.1:${server.address().port}`

  process.env.OFF_WIRE_TEST_KEY = 'wire-test-secret'
  const route = {
    api: 'anthropic-messages',
    baseURL,
    apiKeyEnv: 'OFF_WIRE_TEST_KEY',
    models: [{ id: 'm', reasoningEfforts: { off: null, low: 'low', medium: 'medium', high: 'high' } }],
  }
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const piAiFiber = ctx.plugin(PiAiPlugin, { providers: { custom: structuredClone(route) } })
  const settings = fakeSettings(piAiFiber, { custom: route })
  ctx.provide('settings', settings)
  ctx.provide('credentials', {
    resolve: async ref => (ref === 'OFF_WIRE_TEST_KEY' ? { value: process.env.OFF_WIRE_TEST_KEY } : undefined),
    describe: async ref => ({ configured: ref === 'OFF_WIRE_TEST_KEY', writable: true }),
  })
  const warnings = []
  const rt = {
    ctx,
    state: { bots: {} },
    isBotSession: () => true,
    warn: (...args) => warnings.push(args.map(String).join(' ')),
    save: async () => {},
    dropCatalog: () => {},
  }
  installModels(rt)
  installProviders(rt)
  await new Promise(resolve => ctx.inject(['llm'], resolve))
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(SessionId('wire-bot'), { provider: 'custom', model: 'm' })
  return { ctx, rt, agent, captured, settings, warnings }
}

async function waitFor(predicate, { timeout = 5_000, interval = 15 } = {}) {
  const started = Date.now()
  for (;;) {
    if (await predicate()) return true
    if (Date.now() - started > timeout) return false
    await new Promise(resolve => setTimeout(resolve, interval))
  }
}

test('#4057 wire: the off refusal recovery enables adaptive compat before stepping up, and the next request is adaptive-shaped', { timeout: 20_000 }, async (t) => {
  // The endpoint is adaptive-only: it refuses both `disabled` (what 'off' wires as)
  // and `enabled`/budget thinking (what a positive level wires as without the compat
  // switch), accepting omission and `adaptive` alone.
  const { agent, captured, settings } = await bootWireRoute(t, (body, res) => {
    const type = body.thinking?.type
    if (type === 'disabled' || type === 'enabled') return anthropicRefusal(res, GATEWAY_REFUSAL)
    return anthropicSuccess(res)
  })
  agent.model.select({ provider: 'custom', model: 'm', reasoningEffort: 'off' })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'first input' }], source: { kind: 'user' } }))
  await agent.whenIdle()

  assert.equal(captured.length, 1, 'the first turn reaches the wire exactly once')
  assert.deepEqual(captured[0].body.thinking, { type: 'disabled' }, 'the config-declared off level wires as disabled thinking')
  assert.equal(captured[0].body.output_config, undefined)

  // The recovery clears the dead level, writes the adaptive compat through the real
  // settings mutation, and only then steps up to the first positive level.
  assert.equal(await waitFor(() => agent.model.current()?.reasoningEffort === 'low'), true, 'the refused off level steps up to the first positive level')
  const written = settings.read().custom?.models?.[0]?.compat?.forceAdaptiveThinking
  assert.equal(written, true, 'the adaptive compat switch is written onto the route model entry')
  assert.ok(settings.mutations.length >= 1, 'the write goes through the settings mutation path')

  // The NEXT turn must prove the ordering on the actual wire: adaptive thinking plus
  // the output_config effort — never the budget shape the endpoint just refused.
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'second input' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  assert.equal(captured.length, 2, 'the recovered turn reaches the wire')
  assert.equal(captured[1].body.thinking?.type, 'adaptive', 'the positive level goes out adaptive-shaped')
  assert.deepEqual(captured[1].body.output_config, { effort: 'low' }, 'the effort travels in output_config')
})

test('#4057 wire: a refusal without adaptive evidence steps up in the budget shape and writes no compat', { timeout: 20_000 }, async (t) => {
  // The endpoint refuses only the `disabled` form (with thinking-switch wording but
  // no adaptive-only demand) and happily serves budget-shaped positive levels.
  const { agent, captured, settings } = await bootWireRoute(t, (body, res) => {
    if (body.thinking?.type === 'disabled') return anthropicRefusal(res, 'thinking type disabled is not supported by this endpoint; omit thinking or enable it')
    return anthropicSuccess(res)
  })
  agent.model.select({ provider: 'custom', model: 'm', reasoningEffort: 'off' })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'first input' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  assert.equal(captured.length, 1)
  assert.deepEqual(captured[0].body.thinking, { type: 'disabled' })

  assert.equal(await waitFor(() => agent.model.current()?.reasoningEffort === 'low'), true, 'the level still steps up')
  assert.equal(settings.mutations.length, 0, 'no compat write without the endpoint demanding adaptive thinking')

  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'second input' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  assert.equal(captured.length, 2)
  assert.equal(captured[1].body.thinking?.type, 'enabled', 'the positive level goes out budget-shaped on a route that accepts it')
  assert.equal(typeof captured[1].body.thinking?.budget_tokens, 'number')
})

test('#4057 wire: a tool-schema 400 never clears off nor writes compat, however its parameter is named', { timeout: 20_000 }, async (t) => {
  // The endpoint 400s every request over a TOOL SCHEMA parameter that happens to be
  // named `effort`: identical failure no matter the reasoning level, so the healthy
  // `off` selection must survive untouched (#4057 review P1-2).
  const { agent, captured, settings } = await bootWireRoute(t, (body, res) => anthropicRefusal(res, 'tools.0.input_schema.properties.effort: invalid enum value; the effort parameter must be one of fast/slow'))
  agent.model.select({ provider: 'custom', model: 'm', reasoningEffort: 'off' })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'first input' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.deepEqual(agent.model.current(), { provider: 'custom', model: 'm', reasoningEffort: 'off' }, 'a tool-parameter 400 must not clear the off level')
  assert.equal(captured.length, 1, 'no silent retry after the unrelated rejection')
  assert.equal(settings.mutations.length, 0, 'no compat write either')
})

test('#4057 wire: a historical thinking-block 400 inside messages[] never clears off', { timeout: 20_000 }, async (t) => {
  const { agent, captured, settings } = await bootWireRoute(t, (body, res) => {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', param: 'messages.1.content.0', message: 'messages.1.content.0.type: unexpected thinking block in conversation history' } }))
  })
  agent.model.select({ provider: 'custom', model: 'm', reasoningEffort: 'off' })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'first input' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.deepEqual(agent.model.current(), { provider: 'custom', model: 'm', reasoningEffort: 'off' }, 'a history-shape 400 must not clear the off level')
  assert.equal(captured.length, 1)
  assert.equal(settings.mutations.length, 0)
})

test('#4057 review P1-1/P1-2: offEffortRefusalOf extracts adaptive with param=thinking, narrows output_config to output_config.effort, and excludes RFC 6901 pointers', () => {
  // P1-1: structured param: "thinking" must NOT short-circuit before scanning text for adaptive evidence.
  assert.deepEqual(
    offEffortRefusalOf({
      code: 'INVALID_REQUEST',
      status: 400,
      param: 'thinking',
      message: GATEWAY_REFUSAL,
    }),
    { refusal: true, adaptive: true },
    'structured param=thinking with adaptive wording must preserve adaptive: true',
  )
  assert.deepEqual(
    offEffortRefusalOf({
      code: 'INVALID_REQUEST',
      status: 400,
      message: `400 ${JSON.stringify({ error: { type: 'invalid_request_error', param: 'thinking', message: GATEWAY_REFUSAL } })}`,
    }),
    { refusal: true, adaptive: true },
    'embedded JSON param=thinking with adaptive wording must preserve adaptive: true',
  )
  // Prefix exclusion must still beat positive param match.
  assert.deepEqual(
    offEffortRefusalOf({
      code: 'INVALID_REQUEST',
      status: 400,
      param: 'thinking',
      error: { pointer: '/messages/0/content/0' },
      message: GATEWAY_REFUSAL,
    }),
    { refusal: false, adaptive: false },
    'messages/tools prefix exclusion must override positive param match',
  )

  // P1-2: output_config matches ONLY output_config.effort, never output_config.format / output_config.schema / bare output_config.
  for (const param of ['output_config', 'output_config.format', 'output_config.schema', '/output_config/format']) {
    assert.deepEqual(
      offEffortRefusalOf({ code: 'INVALID_REQUEST', status: 400, param, message: 'invalid json schema' }),
      { refusal: false, adaptive: false },
      `param ${param} must not match as an off-effort refusal`,
    )
  }
  for (const param of ['output_config.effort', '/output_config/effort']) {
    assert.deepEqual(
      offEffortRefusalOf({ code: 'INVALID_REQUEST', status: 400, param, message: 'unsupported value' }),
      { refusal: true, adaptive: false },
      `param ${param} must still match as an off-effort refusal`,
    )
  }

  // P1-2: RFC 6901 JSON Pointer leading "/" for /messages/... and /tools/... must exclude before text negation matches.
  assert.deepEqual(
    offEffortRefusalOf({
      code: 'INVALID_REQUEST',
      status: 400,
      pointer: '/messages/0/content/0',
      message: 'invalid thinking block in conversation history',
    }),
    { refusal: false, adaptive: false },
    'JSON Pointer /messages/... must exclude before OFF_REFUSAL_NEGATED matches',
  )
  assert.deepEqual(
    offEffortRefusalOf({
      code: 'INVALID_REQUEST',
      status: 400,
      pointer: '/tools/0/input_schema',
      message: 'invalid reasoning parameter in schema',
    }),
    { refusal: false, adaptive: false },
    'JSON Pointer /tools/... must exclude before OFF_REFUSAL_NEGATED matches',
  )
})

test('#4057 wire P1-1: structured param=thinking + adaptive message still enables adaptive compat on the wire', { timeout: 20_000 }, async (t) => {
  const { agent, captured, settings } = await bootWireRoute(t, (body, res) => {
    const type = body.thinking?.type
    if (type === 'disabled' || type === 'enabled') {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', param: 'thinking', message: GATEWAY_REFUSAL } }))
      return
    }
    return anthropicSuccess(res)
  })
  agent.model.select({ provider: 'custom', model: 'm', reasoningEffort: 'off' })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'first input' }], source: { kind: 'user' } }))
  await agent.whenIdle()

  assert.equal(await waitFor(() => agent.model.current()?.reasoningEffort === 'low'), true, 'steps up to first positive level')
  assert.equal(settings.read().custom?.models?.[0]?.compat?.forceAdaptiveThinking, true, 'param=thinking + adaptive wording must write adaptive compat')

  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'second input' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  assert.equal(captured.length, 2)
  assert.equal(captured[1].body.thinking?.type, 'adaptive')
  assert.deepEqual(captured[1].body.output_config, { effort: 'low' })
})

test('#4057 wire P1-4: refusalFingerprint preserves record on transient unreadable settings and invalidates when settings omit route', { timeout: 20_000 }, async (t) => {
  const { rt, agent, settings } = await bootWireRoute(t, (body, res) => {
    const type = body.thinking?.type
    if (type === 'disabled' || type === 'enabled') return anthropicRefusal(res, GATEWAY_REFUSAL)
    return anthropicSuccess(res)
  })
  agent.model.select({ provider: 'custom', model: 'm', reasoningEffort: 'off' })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'first input' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  assert.equal(await waitFor(() => agent.model.current()?.reasoningEffort === 'low'), true)
  assert.ok(rt.state.effortRefusals?.['custom/m']?.fingerprint, 'recorded refusal carries a concrete settings fingerprint')

  // Transient unreadable settings (describe throws) must conservatively keep the record without deleting it.
  const originalDescribe = settings.describe
  settings.describe = () => { throw new Error('settings store temporarily unavailable') }
  try {
    assert.ok(rt.offRefusalOf('custom', 'm') !== undefined, 'transient settings error must keep stored refusal record')
    assert.ok(rt.state.effortRefusals?.['custom/m'] !== undefined, 'transient settings error must never delete stored refusal record')
  } finally {
    settings.describe = originalDescribe
  }

  // Readable settings that still describe the route still match.
  assert.ok(rt.offRefusalOf('custom', 'm') !== undefined)

  // Readable settings that no longer describe the route yield null and invalidate the stored record.
  settings.describe = () => [{ ns: 'llm-pi-ai', revision: 99, value: { providers: {} }, user: { providers: {} }, base: { providers: {} } }]
  try {
    assert.equal(rt.offRefusalOf('custom', 'm'), undefined, 'readable settings without the route must invalidate the old refusal')
    assert.equal(rt.state.effortRefusals?.['custom/m'], undefined)
  } finally {
    settings.describe = originalDescribe
  }
})
