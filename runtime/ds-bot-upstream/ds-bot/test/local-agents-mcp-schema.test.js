import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LoopbackMcp, META_CALL_TOOL, META_LIST_TOOLS, flattenSchema, packMcpTools } from '../src/host/local-agents/mcp.js'
import { ENGINES, engineOf, localTeamCall } from '../src/host/local-agents/engines.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { fakeContext } from './fake-ctx.js'
import { createRuntime } from '../index.js'

// Issue #2261: antigravity-acp's Go runtime unmarshals a schema `type` into a Go
// string field, so a type union in array form ("type": ["string", "null"]) crashes
// the first tool call. The loopback server answers tools/list with the flattened
// inputSchema; this test walks every schema node of the real HTTP answer and proves
// no array type survives anywhere in it.

const arrayTypePaths = (node, path = 'root') => {
  const found = []
  if (Array.isArray(node)) {
    node.forEach((item, index) => found.push(...arrayTypePaths(item, `${path}[${index}]`)))
    return found
  }
  if (node === null || typeof node !== 'object') return found
  if (Array.isArray(node.type)) found.push(`${path}.type`)
  for (const [key, value] of Object.entries(node)) found.push(...arrayTypePaths(value, `${path}.${key}`))
  return found
}

const post = async (mcp, method, params = {}) => {
  const response = await fetch(mcp.url, {
    method: 'POST',
    headers: { authorization: `Bearer ${mcp.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  assert.equal(response.status, 200)
  return response.json()
}

test('tools/list over HTTP carries no array type union anywhere in the inputSchema (#2261)', async () => {
  const parameters = {
    type: 'object',
    properties: {
      text: { type: ['string', 'null'], enum: ['a', 'b', null], description: 'nullable text' },
      count: { type: ['null', 'integer'] },
      choice: { type: ['string', 'number'] },
      priority: { type: ['string', 'integer'], enum: [1, 2] },
      nonNull: { not: { type: ['null'] } },
      rows: { type: 'array', items: { type: ['null', 'string'] } },
      tuple: { type: 'array', prefixItems: [{ type: ['null', 'boolean'] }], items: { type: ['null', 'number'] } },
      map: { type: 'object', additionalProperties: { type: ['null', 'string'] } },
      union: { anyOf: [{ type: ['null', 'integer'] }, { type: 'null' }], default: 3 },
      type: { type: ['null', 'string'], description: 'a parameter literally called type' },
      const: { type: ['null', 'string'] },
      oneOf: { type: ['null', 'string'] },
      encoded: { type: 'string', contentSchema: { type: ['null', 'object'], properties: { k: { type: ['null', 'string'] } } } },
    },
    dependentSchemas: {
      text: {
        properties: {
          extra: { oneOf: [{ type: 'null' }, { type: ['null', 'string'] }] },
          legacy: { $ref: '#/$defs/x', const: 'v' },
        },
      },
    },
    unevaluatedProperties: { type: ['null', 'string'] },
    propertyNames: { type: ['null', 'string'] },
    required: ['text', 'type'],
  }
  const tools = [{ name: 'probe_tool', description: 'd', parameters }]
  const mcp = new LoopbackMcp(() => tools, async () => ({ text: 'done' }))
  await mcp.listen()
  try {
    const list = (await post(mcp, 'tools/list')).result
    assert.equal(list.tools.length, 1)
    const schema = list.tools[0].inputSchema

    // The Go unmarshal constraint, recursively: wherever a type is present it is one string.
    assert.deepEqual(arrayTypePaths(schema), [])

    // The first non-null type of each union is the one that survives.
    assert.equal(schema.properties.text.type, 'string')
    assert.equal(schema.properties.count.type, 'integer')
    assert.equal(schema.properties.choice.type, 'string')
    assert.equal(schema.properties.rows.items.type, 'string')
    assert.equal(schema.properties.tuple.prefixItems[0].type, 'boolean')
    assert.equal(schema.properties.tuple.items.type, 'number')
    assert.equal(schema.properties.map.additionalProperties.type, 'string')
    assert.equal(schema.properties.union.type, 'integer')
    assert.equal(schema.properties.encoded.contentSchema.type, 'object')
    assert.equal(schema.properties.encoded.contentSchema.properties.k.type, 'string')
    assert.equal(schema.dependentSchemas.text.type, 'object')
    assert.equal(schema.dependentSchemas.text.properties.extra.type, 'string')
    assert.deepEqual(schema.dependentSchemas.text.properties.legacy, {})
    assert.equal(schema.unevaluatedProperties.type, 'string')
    assert.equal(schema.propertyNames.type, 'string')

    // Null leaves a scalar enum once the type is one string; data values stay data.
    assert.deepEqual(schema.properties.text.enum, ['a', 'b'])
    assert.deepEqual(schema.properties.priority, { type: 'integer', enum: [1, 2] })
    assert.deepEqual(schema.properties.nonNull, { not: { type: 'null' } })
    assert.equal(schema.properties.text.description, 'nullable text')
    assert.equal(schema.properties.union.default, 3)
    assert.deepEqual(schema.required, ['text', 'type'])

    // Parameters named after schema keywords are data, never dropped or merged away.
    assert.equal(schema.properties.type.type, 'string')
    assert.equal(schema.properties.type.description, 'a parameter literally called type')
    assert.equal(schema.properties.const.type, 'string')
    assert.equal(schema.properties.oneOf.type, 'string')

    // The schema the server was given is never changed: another client may use it.
    assert.deepEqual(parameters.properties.text.type, ['string', 'null'])
    assert.deepEqual(parameters.properties.text.enum, ['a', 'b', null])
  } finally {
    mcp.close()
    // fetch keeps the socket alive; on Windows a forced exit with it still
    // closing trips a libuv assertion.
    mcp.server.closeAllConnections()
  }
})

test('flattenSchema keeps its primitive and array passthrough while objects go through plainToolSchema', () => {
  assert.equal(flattenSchema(null), null)
  assert.equal(flattenSchema(undefined), undefined)
  assert.equal(flattenSchema('x'), 'x')
  assert.equal(flattenSchema(3), 3)
  assert.equal(flattenSchema(true), true)
  assert.deepEqual(flattenSchema([]), [])
  assert.deepEqual(flattenSchema([{ type: ['null', 'string'] }]), [{ type: 'string' }])
  const flat = flattenSchema({ type: 'object', properties: { v: { oneOf: [{ type: 'null' }, { type: ['null', 'number'] }] } } })
  assert.equal(flat.properties.v.type, 'number')
})

const postCall = async (mcp, name, args) => {
  const response = await fetch(mcp.url, {
    method: 'POST',
    headers: { authorization: `Bearer ${mcp.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, ...(args === undefined ? {} : { arguments: args }) } }),
  })
  assert.equal(response.status, 200)
  const raw = await response.text()
  const events = raw.split(/\r?\n\r?\n/u)
    .map(block => block.split(/\r?\n/u).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n'))
    .filter(Boolean)
    .map(json => JSON.parse(json))
  const final = events.find(event => event.id === 2)
  assert.ok(final, 'tools/call returned a JSON-RPC reply over SSE')
  return final.result
}

const makeSizedTool = (name, descBytes, extraProp = 'input') => ({
  name,
  description: `${name}: ${'x'.repeat(Math.max(0, descBytes))}`,
  parameters: {
    type: 'object',
    properties: {
      [extraProp]: { type: ['string', 'null'], description: `arg for ${name}` },
    },
  },
})

test('LoopbackMcp without schemaBudget returns all tools verbatim with no meta-tools (#2212)', async () => {
  const tools = Array.from({ length: 20 }, (_, i) => makeSizedTool(`big_tool_${i}`, 1_200))
  const calls = []
  const mcp = new LoopbackMcp(() => tools, async (call) => {
    calls.push(call)
    return { text: `ran:${call.name}` }
  })
  await mcp.listen()
  try {
    const list = (await post(mcp, 'tools/list')).result.tools
    assert.equal(list.length, 20)
    assert.ok(!list.some(t => t.name === META_LIST_TOOLS || t.name === META_CALL_TOOL))

    // Without schemaBudget, meta-tool names are not intercepted.
    const reply = await postCall(mcp, META_LIST_TOOLS, {})
    assert.equal(reply.content[0].text, `ran:${META_LIST_TOOLS}`)
    assert.equal(calls.length, 1)
  } finally {
    mcp.close()
    mcp.server.closeAllConnections()
  }
})

test('LoopbackMcp progressive disclosure stays within schemaBudget, prioritizes core tools, and enforces live authorization (#2212)', async () => {
  let activeTools = [
    makeSizedTool('delegate_work', 1_200),
    makeSizedTool('bot_remember', 1_200),
    makeSizedTool('list_bots', 300),
    makeSizedTool('tiny_helper', 100),
    makeSizedTool('group_goal', 2_400),
    makeSizedTool('show_view', 2_400),
    makeSizedTool('admin_secret_op', 2_400),
  ]
  const listedSnapshots = []
  const calls = []
  const budget = 5_200
  const mcp = new LoopbackMcp(() => activeTools, async (call) => {
    calls.push(call)
    return { text: JSON.stringify({ ok: true, name: call.name, args: call.arguments }) }
  }, {
    schemaBudget: budget,
    onToolsListed: (listed) => listedSnapshots.push(listed.map(t => t.name)),
  })
  await mcp.listen()
  try {
    const list = (await post(mcp, 'tools/list')).result.tools
    const totalBytes = list.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool), 'utf8'), 0)
    assert.ok(totalBytes <= budget, `expected tools/list (${totalBytes} B) <= budget (${budget} B)`)
    assert.deepEqual(arrayTypePaths(list), [], 'all listed schemas including meta-tools have no array type unions')

    // onToolsListed still receives the complete underlying tool catalog for signature tracking.
    assert.deepEqual(listedSnapshots[0], activeTools.map(t => t.name))

    const exposedNames = new Set(list.map(t => t.name))
    assert.ok(exposedNames.has('delegate_work'), 'core tool delegate_work stays directly exposed')
    assert.ok(exposedNames.has('bot_remember'), 'core tool bot_remember stays directly exposed')
    assert.ok(exposedNames.has('list_bots'), 'core tool list_bots stays directly exposed')
    assert.ok(exposedNames.has(META_LIST_TOOLS), 'meta list tool exposed on overflow')
    assert.ok(exposedNames.has(META_CALL_TOOL), 'meta call tool exposed on overflow')
    assert.ok(!exposedNames.has('group_goal'), 'large non-core tool deferred')
    assert.ok(!exposedNames.has('admin_secret_op'), 'large non-core tool deferred')

    const listTool = list.find(t => t.name === META_LIST_TOOLS)
    assert.match(listTool.description, /group_goal/, 'dsbot_list_tools advertises deferred tool names')
    assert.match(listTool.description, /admin_secret_op/, 'dsbot_list_tools advertises deferred tool names')

    // 1. dsbot_list_tools with no args lists deferred tools without invoking onCall.
    const catalogRes = await postCall(mcp, META_LIST_TOOLS, {})
    assert.equal(catalogRes.isError, false)
    const catalog = JSON.parse(catalogRes.content[0].text)
    assert.ok(catalog.tools.some(t => t.name === 'group_goal'))
    assert.equal(calls.length, 0)

    // 2. dsbot_list_tools({ name }) returns full flattened inputSchema on demand.
    const detailRes = await postCall(mcp, META_LIST_TOOLS, { name: 'group_goal' })
    assert.equal(detailRes.isError, false)
    const detail = JSON.parse(detailRes.content[0].text)
    assert.equal(detail.name, 'group_goal')
    assert.equal(detail.inputSchema.properties.input.type, 'string')
    assert.deepEqual(arrayTypePaths(detail.inputSchema), [])

    // 3. dsbot_list_tools({ query }) filters matching tools.
    const queryRes = await postCall(mcp, META_LIST_TOOLS, { query: 'show_view' })
    assert.equal(queryRes.isError, false)
    const queried = JSON.parse(queryRes.content[0].text)
    assert.deepEqual(queried.tools.map(t => t.name), ['show_view'])

    // 4. dsbot_call_tool forwards real name and arguments to onCall.
    const callRes = await postCall(mcp, META_CALL_TOOL, { name: 'group_goal', arguments: { input: 'show' } })
    assert.equal(callRes.isError, false)
    assert.deepEqual(JSON.parse(callRes.content[0].text), { ok: true, name: 'group_goal', args: { input: 'show' } })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].name, 'group_goal')
    assert.deepEqual(calls[0].arguments, { input: 'show' })

    // 5. dsbot_call_tool supports omitted arguments and JSON-encoded object strings.
    const emptyArgsRes = await postCall(mcp, META_CALL_TOOL, { name: 'show_view' })
    assert.equal(emptyArgsRes.isError, false)
    assert.deepEqual(JSON.parse(emptyArgsRes.content[0].text).args, {})

    const stringArgsRes = await postCall(mcp, META_CALL_TOOL, { name: 'group_goal', arguments: '{"input":"draft"}' })
    assert.equal(stringArgsRes.isError, false)
    assert.deepEqual(JSON.parse(stringArgsRes.content[0].text).args, { input: 'draft' })

    // 6. Malformed or recursive dsbot_call_tool calls are rejected without calling onCall.
    const beforeReject = calls.length
    for (const badArgs of [
      {},
      { name: '' },
      { name: META_CALL_TOOL, arguments: { name: 'group_goal' } },
      { name: META_LIST_TOOLS, arguments: {} },
      { name: 'group_goal', arguments: ['not-an-object'] },
      { name: 'group_goal', arguments: 'not-json' },
      { name: 'group_goal', arguments: 42 },
      { name: 'never_existed', arguments: {} },
    ]) {
      const rejected = await postCall(mcp, META_CALL_TOOL, badArgs)
      assert.equal(rejected.isError, true, `expected rejection for ${JSON.stringify(badArgs)}`)
    }
    assert.equal(calls.length, beforeReject, 'rejected calls must never reach onCall')

    // 7. Live authorization: revoking a tool immediately blocks dsbot_call_tool and dsbot_list_tools.
    activeTools = activeTools.filter(t => t.name !== 'admin_secret_op')
    const revokedList = await postCall(mcp, META_LIST_TOOLS, { name: 'admin_secret_op' })
    assert.equal(revokedList.isError, true)
    const revokedCall = await postCall(mcp, META_CALL_TOOL, { name: 'admin_secret_op', arguments: { input: 'x' } })
    assert.equal(revokedCall.isError, true)
    assert.equal(calls.length, beforeReject, 'revoked tool call must never reach onCall')

    // 8. When the active set shrinks back under budget, tools/list drops the meta-tools.
    activeTools = [makeSizedTool('list_bots', 200), makeSizedTool('group_goal', 300)]
    const smallList = (await post(mcp, 'tools/list')).result.tools
    assert.deepEqual(smallList.map(t => t.name), ['list_bots', 'group_goal'])
  } finally {
    mcp.close()
    mcp.server.closeAllConnections()
  }
})

test('packMcpTools keeps full DS Bot teamTools safely under agy 16 KiB cap and stays bounded with 100+ deferred tools (#2212)', () => {
  const budget = ENGINES['local-antigravity'].mcpSchemaBudget
  assert.ok(Number.isSafeInteger(budget) && budget > 0 && budget < 16_384, 'Antigravity declares a schema budget strictly under 16 KiB')
  assert.equal(ENGINES['local-codex-cli'].mcpSchemaBudget, undefined)
  assert.equal(ENGINES['local-claude-code'].mcpSchemaBudget, undefined)
  assert.equal(localTeamCall(META_LIST_TOOLS), true)
  assert.equal(localTeamCall(META_CALL_TOOL), true)

  assert.equal(engineOf('local-antigravity')?.mcpSchemaBudget, budget)

  // Real rt.teamTools packing check.
  const home = mkdtempSync(join(tmpdir(), 'dsb-mcp-budget-'))
  try {
    const ctx = fakeContext()
    const rt = createRuntime(ctx, { home })
    const { tools, deferred } = packMcpTools([...rt.teamTools, makeSizedTool('present', 900)], { schemaBudget: budget })
    const totalBytes = tools.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool), 'utf8'), 0)
    assert.ok(totalBytes <= budget, `real rt.teamTools packed (${totalBytes} B) <= budget (${budget} B)`)
    assert.ok(deferred.length > 0, 'full 40+ tool catalog activates progressive disclosure')
    const names = new Set(tools.map(t => t.name))
    assert.ok(names.has('delegate_work'), 'delegate_work stays directly exposed')
    assert.ok(names.has('bot_remember'), 'bot_remember stays directly exposed')
    assert.ok(names.has('present'), 'the native file delivery tool stays directly exposed')
    assert.ok(names.has(META_LIST_TOOLS))
    assert.ok(names.has(META_CALL_TOOL))
    ctx.dispose?.()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }

  // Stress check: 120 deferred tools still stay strictly within budget thanks to inline-list capping.
  const many = Array.from({ length: 120 }, (_, i) => makeSizedTool(`custom_plugin_tool_number_${i}`, 800))
  const { tools: packedMany } = packMcpTools(many, { schemaBudget: budget })
  const manyBytes = packedMany.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool), 'utf8'), 0)
  assert.ok(manyBytes <= budget, `120-tool catalog (${manyBytes} B) <= budget (${budget} B)`)
  const listDesc = packedMany.find(t => t.name === META_LIST_TOOLS)?.description ?? ''
  assert.match(listDesc, /\(\+\d+ more\)/, 'truncated inline deferred list reports remaining count')
})

test('LocalAgentAdapter.ensureMcp wires spec.mcpSchemaBudget into LoopbackMcp (#2212)', async () => {
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    findExecutable: path => path,
    spawnEngine: () => ({ close: async () => {} }),
    record: () => undefined,
    saveRecord: () => {},
    cwdFor: async () => tmpdir(),
    probeCwd: () => tmpdir(),
  })
  const live = { spec: ENGINES['local-antigravity'], pending: new Map(), push: () => {} }
  const mcp = await adapter.ensureMcp(live, () => [])
  try {
    assert.equal(mcp.schemaBudget, ENGINES['local-antigravity'].mcpSchemaBudget)
  } finally {
    mcp.close()
    mcp.server.closeAllConnections()
    await adapter.dispose()
  }
})
