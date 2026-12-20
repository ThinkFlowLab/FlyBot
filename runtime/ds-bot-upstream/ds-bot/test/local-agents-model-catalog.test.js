// Contract tests for local-agent model catalog parsing (#2145). The recorded
// fixture is what agy acp 1.5.17 actually answers: session/new with the full
// catalog, the set_config_option(model) reply, the config_option_update notices
// it emits (config only, no models key), and the matching `agy models` stdout.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { AcpEngine, modelsFromProbe, parseModelListing } from '../src/host/local-agents/acp.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { JsonRpcPeer } from '../src/host/local-agents/jsonrpc.js'

const fixture = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/recorded/antigravity-models-1.5.17.json', import.meta.url)), 'utf8'))
const FIXTURE_ACP = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))

const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

async function collect(stream) {
  const out = { text: '', thinking: '', calls: [], finish: undefined }
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') out.text += chunk.text
    else if (chunk.type === 'reasoning-delta') out.thinking += chunk.text
    else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') out.calls.push(chunk.block)
    else if (chunk.type === 'finish') out.finish = chunk.reason
  }
  return out
}

test('parseModelListing reads the recorded `agy models` output into all 27 concrete entries', () => {
  const entries = parseModelListing(fixture.modelsOutput)
  assert.equal(entries.length, 27)
  assert.deepEqual(entries.slice(0, 4).map(entry => entry.modelId), [
    'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-medium', 'gemini-4-neon-low',
  ])
  assert.equal(entries.find(entry => entry.modelId === 'gemini-4-carbon-low')?.name, 'Gemini 4 Carbon (Low)')
  assert.ok(entries.some(entry => entry.modelId === 'gpt-oss-120b-medium'))
  assert.ok(entries.some(entry => entry.modelId === 'gemini-pro-orchestrator'))
})

test('parseModelListing drops headers, progress lines and noise', () => {
  const entries = parseModelListing([
    'Fetching available models...',
    'Available models',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'claude-opus-5-5-high  Claude Opus 5.5 (High)',
    'plainword',
    'some sentence about models',
    'gpt-oss-120b-medium',
    'gemini-4-neon-high\tduplicate id',
    '',
  ].join('\n'))
  assert.deepEqual(entries, [
    { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
    { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
    { modelId: 'gpt-oss-120b-medium', name: 'gpt-oss-120b-medium' },
  ])
})

test('parseModelListing strips ANSI color codes before reading ids', () => {
  const entries = parseModelListing([
    '\x1b[32mgemini-4-neon-high\x1b[0m\t\x1b[1mGemini 4 Neon (High)\x1b[0m',
    'gpt-oss-120b-medium',
  ].join('\n'))
  assert.deepEqual(entries, [
    { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
    { modelId: 'gpt-oss-120b-medium', name: 'gpt-oss-120b-medium' },
  ])
})

test('the full recorded session/new parses into per-model thinking levels, carbon and hydrogen included', () => {
  const models = modelsFromProbe(fixture.sessionNew)
  assert.deepEqual(models.map(model => model.id), [
    'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon', 'gemini-4-hydrogen',
    'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon',
    'gemini-3.8-flash', 'claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-oss-120b-medium',
  ])
  const byId = Object.fromEntries(models.map(model => [model.id, model]))
  // #2145 symptom 2: carbon and hydrogen lost their levels while neon/argon kept theirs.
  assert.deepEqual(byId['gemini-4-neon'].reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(byId['gemini-4-carbon'].reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high'])
  assert.deepEqual(byId['gemini-4-hydrogen'].reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(byId['gemini-4-argon'].reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high'])
  assert.deepEqual(byId['gemini-3.8-flash'].reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high'])
  assert.deepEqual(byId['claude-opus-5-5'].reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high'])
  assert.deepEqual(byId['claude-sonnet-5-5'].reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high'])
  // Models the catalog lists once, without variants, stay untiered — including
  // gpt-oss-120b-medium, whose id ends in a level word it is not a variant of.
  assert.equal(byId['gpt-oss-120b-medium'].reasoning, undefined)
  assert.equal(byId['gemini-pro-orchestrator'].reasoning, undefined)
  assert.equal(byId['gemini-pro-orchestrator-neon'].reasoning, undefined)
  assert.equal(models.some(model => model.id === 'gpt-oss-120b'), false, 'no synthetic base for a level-word id')
})

test('every advertised thinking level maps back to the exact concrete variant id the CLI takes', () => {
  // agy accepts both the bare base id and the concrete `<base>-<level>` variant as
  // session/set_config_option model values (verified against agy acp 1.5.17). The
  // parse must only derive levels whose variant id exists in the evidence, so a
  // picked level always names a model the CLI knows.
  const evidence = new Set((fixture.sessionNew.models?.availableModels ?? []).map(entry => entry.modelId))
  for (const model of modelsFromProbe(fixture.sessionNew)) {
    for (const effort of model.reasoning?.efforts ?? []) {
      assert.ok(evidence.has(`${model.id}-${effort.id}`), `${model.id}-${effort.id} must be a real variant id`)
    }
  }
})

test('variant parsing keeps canonical level order however the catalog orders its entries', () => {
  // The recorded catalog lists carbon as medium, high, low; the picker order is canonical.
  const models = modelsFromProbe(fixture.sessionNew)
  const carbon = models.find(model => model.id === 'gemini-4-carbon')
  assert.deepEqual(carbon.reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high'])
})

test('a config_option_update notice parsed against remembered variants does not flatten the levels', () => {
  // #2145 mechanism: agy's notice after a model switch carries the config (thought
  // levels narrowed to the switched model's three) but no models key. Parsed alone
  // it would drop every per-model tier set; parsed against the remembered variants
  // (what the engine now does) the per-model levels survive exactly.
  const update = fixture.configOptionUpdates[0]
  assert.equal(update.models, undefined, 'the recorded notice carries no models key')
  const narrowed = update.configOptions.find(option => (option.category ?? option.id) === 'thought_level')
  assert.deepEqual((narrowed?.options ?? []).map(entry => entry.value), ['low', 'medium', 'high'])

  const variants = fixture.sessionNew.models
  const models = modelsFromProbe({ configOptions: update.configOptions, models: variants })
  const byId = Object.fromEntries(models.map(model => [model.id, model]))
  assert.deepEqual(byId['gemini-4-neon'].reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(byId['gemini-4-carbon'].reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high'])
  assert.deepEqual(byId['gpt-oss-120b-medium'].reasoning, undefined)
  assert.equal(models.length, 11)

  // The regression this guards against: parsing the notice bare flattens every
  // model to the switched model's three levels — neon loses xhigh, and even the
  // untiered gpt-oss-120b-medium picks up levels the CLI never offered it.
  const bare = modelsFromProbe({ configOptions: update.configOptions })
  const bareById = Object.fromEntries(bare.map(model => [model.id, model]))
  assert.deepEqual(bareById['gemini-4-neon'].reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high'], 'bare parse wrongly flattens neon')
  assert.deepEqual(bareById['gpt-oss-120b-medium'].reasoning?.efforts?.map(effort => effort.id), ['low', 'medium', 'high'], 'bare parse wrongly tiers an untiered model')
})

test('a degraded session/new reply merged with the `agy models` listing yields the full catalog', () => {
  // #2145 symptom 1: the probe answer was a partial snapshot — two bases in the
  // config and only their variants — and the picker showed a tierless subset.
  // Merging the CLI's own listing restores the complete catalog: the missing
  // bases come back through their variant families, tiers included.
  const degraded = JSON.parse(JSON.stringify(fixture.sessionNew))
  const modelOption = degraded.configOptions.find(option => (option.category ?? option.id) === 'model')
  modelOption.options = modelOption.options.filter(entry => ['gemini-4-neon', 'gemini-4-argon'].includes(entry.value))
  degraded.models.availableModels = degraded.models.availableModels.filter(entry => entry.modelId.startsWith('gemini-4-neon') || entry.modelId.startsWith('gemini-4-argon'))

  // Control: the degraded reply alone shows exactly the reported symptom.
  const bare = modelsFromProbe(degraded)
  assert.deepEqual(bare.map(model => model.id), ['gemini-4-neon', 'gemini-4-argon'])
  assert.ok(bare.every(model => (model.reasoning?.efforts?.length ?? 0) > 0), 'the variant families present still tier')

  const listing = parseModelListing(fixture.modelsOutput)
  const seen = new Set(degraded.models.availableModels.map(entry => entry.modelId))
  const merged = {
    ...degraded,
    models: {
      ...degraded.models,
      availableModels: [...degraded.models.availableModels, ...listing.filter(entry => !seen.has(entry.modelId))],
    },
  }
  const models = modelsFromProbe(merged)
  const byId = Object.fromEntries(models.map(model => [model.id, model]))
  assert.deepEqual(byId['gemini-4-carbon'].reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high'])
  assert.deepEqual(byId['gemini-4-hydrogen'].reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(byId['gemini-3.8-flash'].reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high'])
  assert.deepEqual(byId['claude-opus-5-5'].reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high'])
  assert.ok(byId['gemini-pro-orchestrator'] !== undefined)
  assert.equal(byId['gpt-oss-120b-medium'].reasoning, undefined)
  assert.equal(byId['gemini-4-carbon'].name, 'Gemini 4 Carbon')
  assert.equal(models.filter(model => model.id === 'gpt-oss-120b-medium').length, 1, 'no duplicate concrete entry')
})

test('an empty-models reply merged with the listing still yields the full catalog', () => {
  const degraded = JSON.parse(JSON.stringify(fixture.sessionNew))
  delete degraded.models
  const merged = { ...degraded, models: { availableModels: parseModelListing(fixture.modelsOutput) } }
  const models = modelsFromProbe(merged)
  assert.equal(models.length, 11)
  const byId = Object.fromEntries(models.map(model => [model.id, model]))
  assert.deepEqual(byId['gemini-4-carbon'].reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high'])
  assert.equal(byId['gemini-pro-orchestrator'].reasoning, undefined)
})

test('agents without a variant map keep the flat thinking-level fallback', () => {
  const models = modelsFromProbe({
    configOptions: [
      { id: 'model', category: 'model', options: [{ value: 'alpha', name: 'Alpha' }, { value: 'beta', name: 'Beta' }] },
      { id: 'thought_level', category: 'thought_level', options: [{ value: 'low' }, { value: 'high' }] },
    ],
    models: { availableModels: [{ modelId: 'alpha', name: 'Alpha' }, { modelId: 'beta', name: 'Beta' }] },
  })
  assert.deepEqual(models.map(model => model.id), ['alpha', 'beta'])
  assert.deepEqual(models[0].reasoning.efforts.map(effort => effort.id), ['low', 'high'])
})

test('an explicit empty per-model effort list means no reasoning levels, not the shared fallback', () => {
  const models = modelsFromProbe({
    configOptions: [
      { id: 'model', category: 'model', options: [{ value: 'alpha', name: 'Alpha' }, { value: 'beta', name: 'Beta' }] },
      { id: 'thought_level', category: 'thought_level', options: [{ value: 'low' }, { value: 'high' }] },
    ],
    models: {
      availableModels: [
        { modelId: 'alpha', name: 'Alpha', _meta: { reasoningEfforts: [] } },
        { modelId: 'beta', name: 'Beta' },
      ],
    },
  })
  const byId = Object.fromEntries(models.map(model => [model.id, model]))
  assert.equal(byId.alpha.reasoning, undefined)
  assert.deepEqual(byId.beta.reasoning.efforts.map(effort => effort.id), ['low', 'high'])
})

test('per-model effort entries normalize strings and object ids, skipping empty ids', () => {
  const [model] = modelsFromProbe({
    configOptions: [{ id: 'model', category: 'model', options: [{ value: 'alpha', name: 'Alpha' }] }],
    models: {
      availableModels: [{
        modelId: 'alpha',
        name: 'Alpha',
        _meta: {
          reasoningEfforts: [
            ' high ',
            { value: 'low', label: 'Low' },
            { name: 'medium' },
            { id: '  ' },
            {},
            'xhigh',
          ],
        },
      }],
    },
  })
  assert.deepEqual(model.reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh'])
})

test('legacy agents without a model config list their entries verbatim', () => {
  const models = modelsFromProbe({
    models: { availableModels: [{ modelId: 'legacy-std', name: 'Legacy Standard' }, { modelId: 'legacy-fast', name: 'Legacy Fast' }] },
  })
  assert.deepEqual(models.map(model => model.id), ['legacy-std', 'legacy-fast'])
  assert.ok(models.every(model => model.reasoning === undefined))
})

// --- integration: the fake CLI serving agy's shapes ----------------------------

function makeAgyAdapter({ args = [], cwdPerProcess = false, records = {}, dirs } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-agy-cwd-'))
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [{ id: 'agyfake', name: 'Agy Fake', command: 'x', args: [] }],
    findExecutable: path => path,
    spawnEngine: (_kind, route, spec) => new AcpEngine(route, {
      ...spec,
      command: process.execPath,
      args: [FIXTURE_ACP, '--agy-catalog', ...args],
      modelsArgs: [FIXTURE_ACP, 'models'],
      ...(cwdPerProcess ? { cwdPerProcess: true } : {}),
    }, { findExecutable: path => path }),
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, record) => { records[sessionId] = record },
    presetFor: () => 'workspace-write',
    cwdFor: async sessionId => dirs?.[sessionId] ?? dir,
    probeCwd: () => dir,
    toolsFor: () => [],
  })
  return adapter
}

const catalogOf = async (adapter) => Object.fromEntries((await adapter.listModels('local-acp-agyfake')).map(model => [model.id, model]))

function assertFullCatalog(byId) {
  assert.deepEqual(byId['fake-large'].reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(byId['fake-carbon'].reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high'])
  assert.equal(byId['fake-small'].reasoning, undefined)
  assert.equal(byId['fake-gpt-medium'].reasoning, undefined)
}

// The catalog-cache epoch once it has advanced `count` writes past `epoch`.
// The flattened overwrite of #2145 lands, if at all, in the cache write the
// config_option_update notice triggers, so waiting for the exact number of
// writes an open plus its notice produce is the precise race the tests guard —
// no fixed sleeps.
async function cacheWritesSince(adapter, epoch, count, timeoutMs = 3_000) {
  const cacheEpoch = () => Math.max(adapter.nextModelEpoch, adapter.modelEpochs.get('local-acp-agyfake') ?? 0)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cacheEpoch() >= epoch + count) return
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  throw new Error('the config_option_update notice never reached the catalog cache')
}

for (const cwdPerProcess of [false, true]) {
  test(`a degraded ACP probe merged with the CLI listing restores the full catalog (cwdPerProcess=${cwdPerProcess})`, async (t) => {
    const adapter = makeAgyAdapter({ args: ['--degraded-catalog'], cwdPerProcess })
    t.after(() => adapter.dispose())

    const catalog = await adapter.probeModels('local-acp-agyfake')
    const ids = catalog.map(model => model.id)
    assert.deepEqual(ids, ['default', 'fake-large', 'fake-small', 'fake-carbon', 'fake-gpt-medium'])
    const byId = Object.fromEntries(catalog.map(model => [model.id, model]))
    assert.deepEqual(byId['fake-large'].reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh'])
    assert.deepEqual(byId['fake-carbon'].reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high'])
    assert.equal(byId['fake-carbon'].name, 'Fake Carbon')
    assert.equal(byId['fake-small'].reasoning, undefined)
    assert.equal(byId['fake-gpt-medium'].reasoning, undefined)
  })
}

test('without the listing command the same degraded probe still shows only the subset (control)', async (t) => {
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [{ id: 'agyfake', name: 'Agy Fake', command: 'x', args: [] }],
    findExecutable: path => path,
    spawnEngine: (_kind, route, spec) => new AcpEngine(route, {
      ...spec,
      command: process.execPath,
      args: [FIXTURE_ACP, '--agy-catalog', '--degraded-catalog'],
    }, { findExecutable: path => path }),
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    cwdFor: async () => mkdtempSync(join(tmpdir(), 'dsb-agy-cwd-')),
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-agy-probe-')),
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  const catalog = await adapter.probeModels('local-acp-agyfake')
  assert.deepEqual(catalog.map(model => model.id), ['default', 'fake-large', 'fake-small'], 'documents what the listing merge repairs')
})

test('a model switch notice does not flatten the cached catalog levels', async (t) => {
  const adapter = makeAgyAdapter({ args: ['--emit-config-update'] })
  t.after(() => adapter.dispose())

  const probed = await adapter.probeModels('local-acp-agyfake')
  assert.deepEqual(probed.find(model => model.id === 'fake-large')?.reasoning?.efforts?.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh'])

  // The open() writes the catalog once and the notice it emits once more; the
  // flattened-overwrite regression of #2145 lands, if at all, in the second.
  const epochBefore = Math.max(adapter.nextModelEpoch, adapter.modelEpochs.get('local-acp-agyfake') ?? 0)
  const turn = await collect(adapter.stream({
    provider: 'local-acp-agyfake',
    model: 'fake-carbon',
    sessionId: 's1',
    messages: [user('m1', 'hello')],
    tools: [],
    signal: AbortSignal.timeout(30_000),
  }))
  assert.match(turn.text, /ok:/)
  await cacheWritesSince(adapter, epochBefore, 2)
  assertFullCatalog(await catalogOf(adapter))
})

test('cwdPerProcess workers share the probe evidence: a live notice in any folder keeps the full catalog', async (t) => {
  const dirA = mkdtempSync(join(tmpdir(), 'dsb-agy-a-'))
  const dirB = mkdtempSync(join(tmpdir(), 'dsb-agy-b-'))
  const adapter = makeAgyAdapter({
    args: ['--degraded-catalog', '--emit-config-update'],
    cwdPerProcess: true,
    dirs: { s1: dirA, s2: dirB },
  })
  // Dispose workers before removing their cwd directories — on Windows a running
  // child process holds a handle on its cwd and rmSync fails with EPERM.
  t.after(async () => {
    await adapter.dispose()
    rmSync(dirA, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    rmSync(dirB, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  // The probe runs against a temporary worker in dirA; the listing merge repairs
  // the degraded reply. This is the state the regression wiped at the first notice.
  assert.deepEqual((await adapter.probeModels('local-acp-agyfake')).map(model => model.id), ['default', 'fake-large', 'fake-small', 'fake-carbon', 'fake-gpt-medium'])
  assertFullCatalog(await catalogOf(adapter))

  // A live session in dirA: its worker shares the family's catalog, so the notice
  // its model switch emits parses against the merged evidence, not an empty list.
  // The open writes the catalog once and the notice once more: wait for both.
  const epochA = Math.max(adapter.nextModelEpoch, adapter.modelEpochs.get('local-acp-agyfake') ?? 0)
  const turnA = await collect(adapter.stream({
    provider: 'local-acp-agyfake',
    model: 'fake-large',
    sessionId: 's1',
    messages: [user('m1', 'hello')],
    tools: [],
    signal: AbortSignal.timeout(30_000),
  }))
  assert.match(turnA.text, /ok:/)
  await cacheWritesSince(adapter, epochA, 2)
  assertFullCatalog(await catalogOf(adapter))

  // A second folder spawns a fresh worker whose own process never probed: before
  // the fix its empty `listed` dropped carbon and gpt-medium at the first notice.
  const epochB = Math.max(adapter.nextModelEpoch, adapter.modelEpochs.get('local-acp-agyfake') ?? 0)
  const turnB = await collect(adapter.stream({
    provider: 'local-acp-agyfake',
    model: 'fake-large',
    sessionId: 's2',
    messages: [user('m1', 'hello again')],
    tools: [],
    signal: AbortSignal.timeout(30_000),
  }))
  assert.match(turnB.text, /ok:/)
  await cacheWritesSince(adapter, epochB, 2)
  assertFullCatalog(await catalogOf(adapter))
})

test('invalidateListed resets the shared catalog for the whole family and a re-probe repopulates it', async (t) => {
  const adapter = makeAgyAdapter({ args: [], cwdPerProcess: true })
  t.after(() => adapter.dispose())

  await adapter.probeModels('local-acp-agyfake')
  const engine = adapter.engines.get('local-acp-agyfake')
  assert.ok(engine.listed.models.length > 0)
  engine.invalidateListed()
  assert.equal(engine.listed.models.length, 0)
  for (const worker of engine.workers.values()) assert.equal(worker.listed.models.length, 0)

  // A fresh probe after invalidation is not mistaken for pre-refresh evidence.
  const catalog = await adapter.probeModels('local-acp-agyfake')
  assert.deepEqual(catalog.map(model => model.id), ['default', 'fake-large', 'fake-small', 'fake-carbon', 'fake-gpt-medium'])
})

const catalogModel = { id: 'alpha', name: 'Alpha' }
const catalogModeOption = { id: 'mode', category: 'mode', currentValue: 'ask', options: [{ value: 'ask' }] }
const catalogModelOption = { id: 'model', category: 'model', currentValue: catalogModel.id, options: [{ value: catalogModel.id, name: catalogModel.name }] }

function wireCatalogPeer(engine, { name, advertisesModel, acceptsModel, holdNewSession }, calls) {
  let sessions = 0
  const peer = new JsonRpcPeer(({ id, method, params }) => {
    calls.push({ method, params })
    const respond = response => peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id, ...response }))
    switch (method) {
      case 'session/new': {
        const reply = () => respond({ result: {
          sessionId: `${name}-${++sessions}`,
          configOptions: advertisesModel ? [catalogModeOption, catalogModelOption] : [catalogModeOption],
          models: { availableModels: advertisesModel ? [{ modelId: catalogModel.id, name: catalogModel.name }] : [] },
        } })
        if (holdNewSession !== undefined) void holdNewSession.then(reply)
        else reply()
        break
      }
      case 'session/set_config_option':
      case 'session/set_model':
        respond(acceptsModel
          ? { result: { configOptions: [catalogModeOption, catalogModelOption] } }
          : { error: { code: -32602, message: `Unknown model ID: ${params.value ?? params.modelId}` } })
        break
      case 'session/prompt':
        respond({ result: { stopReason: 'end_turn' } })
        break
      default:
        throw new Error(`Unexpected ACP request: ${method}`)
    }
  })
  engine.caps.mcpMode = 'http'
  engine.peer = peer
  engine.ensure = async () => peer
  return peer
}

function catalogWorkerEngine(t, replies, engineOptions) {
  const engine = new AcpEngine('local-acp-catalog', { name: 'Catalog ACP', sessionPerProcess: true }, engineOptions)
  const peers = []
  const calls = replies.map(() => [])
  const spawnWorker = engine.spawnWorker.bind(engine)
  t.mock.method(engine, 'spawnWorker', (...args) => {
    const index = peers.length
    assert.ok(replies[index], `Unexpected worker ${index + 1}`)
    const worker = spawnWorker(...args)
    peers.push(wireCatalogPeer(worker, replies[index], calls[index]))
    return worker
  })
  t.after(() => engine.close())
  return { engine, peers, calls }
}

test('ACP empty catalog retries on a fresh worker and replaces the failed attachment', async (t) => {
  const { engine, peers } = catalogWorkerEngine(t, [
    { name: 'empty', advertisesModel: false, acceptsModel: false },
    { name: 'recovered', advertisesModel: true, acceptsModel: true },
  ], { catalogRetryDelaysMs: [0, 0] })
  const attachments = []
  const mcp = { url: 'http://127.0.0.1:1/mcp', token: 'fixture' }
  let session
  await assert.doesNotReject(async () => {
    session = await engine.open('session', { cwd: tmpdir(), model: catalogModel.id, mcp, onAttach: meta => attachments.push(meta) })
  }, 'a fresh worker with a recovered catalog should open the requested model')
  assert.equal(peers.length, 2)
  assert.ok(peers[0].closeError, 'the failed worker should be closed')
  assert.equal(peers[1].closeError, undefined)
  assert.deepEqual(attachments.map(meta => meta?.peer), [peers[0], undefined, peers[1]])
  assert.equal(session.acpSessionId, 'recovered-1')
  assert.equal(attachments.at(-1)?.cliSessionId, session.acpSessionId)
})

test('ACP empty catalog recovers on the second graduated retry after two consecutive empty catalogs', async (t) => {
  const { engine, peers } = catalogWorkerEngine(t, [
    { name: 'empty-1', advertisesModel: false, acceptsModel: false },
    { name: 'empty-2', advertisesModel: false, acceptsModel: false },
    { name: 'recovered', advertisesModel: true, acceptsModel: true },
  ], { catalogRetryDelaysMs: [0, 0] })
  const attachments = []
  const mcp = { url: 'http://127.0.0.1:1/mcp', token: 'fixture' }
  const session = await engine.open('session', { cwd: tmpdir(), model: catalogModel.id, mcp, onAttach: meta => attachments.push(meta) })
  assert.equal(peers.length, 3)
  assert.ok(peers[0].closeError, 'first failed worker should be closed')
  assert.ok(peers[1].closeError, 'second failed worker should be closed')
  assert.equal(peers[2].closeError, undefined)
  assert.deepEqual(attachments.map(meta => meta?.peer), [peers[0], undefined, peers[1], undefined, peers[2]])
  assert.equal(session.acpSessionId, 'recovered-1')
})

test('ACP repeated empty catalog reports a transient failure after default graduated retries', async (t) => {
  const { engine, peers, calls } = catalogWorkerEngine(t, [
    { name: 'empty-first', advertisesModel: false, acceptsModel: false },
    { name: 'empty-second', advertisesModel: false, acceptsModel: false },
    { name: 'empty-third', advertisesModel: false, acceptsModel: false },
  ])
  assert.deepEqual(engine.catalogRetryDelaysMs, [500, 1_500])
  engine.catalogRetryDelaysMs = [0, 0]
  await assert.rejects(engine.open('session', { cwd: tmpdir(), model: catalogModel.id }), error => {
    assert.equal(error.code, 'LOCAL_AGENT_BUSY')
    assert.doesNotMatch(error.message, /pick another model|settings/i)
    return true
  })
  assert.equal(peers.length, 3)
  assert.ok(peers.every(peer => peer.closeError !== undefined))
  assert.deepEqual(calls.map(requests => requests.filter(call => call.method === 'session/new').length), [1, 1, 1])

  // A model-switch RPC timeout must surface as non-blocking LOCAL_AGENT_BUSY
  // without falling back to legacy session/set_model or spawning extra workers.
  const { engine: timeoutEngine, peers: timeoutPeers, calls: timeoutCalls } = catalogWorkerEngine(t, [
    { name: 'timeout-worker', advertisesModel: false, acceptsModel: false },
    { name: 'unexpected-retry', advertisesModel: true, acceptsModel: true },
  ], { catalogRetryDelaysMs: [0, 0] })
  const origSpawn = timeoutEngine.spawnWorker.bind(timeoutEngine)
  t.mock.method(timeoutEngine, 'spawnWorker', (...args) => {
    const worker = origSpawn(...args)
    const origRequest = worker.peer.request.bind(worker.peer)
    worker.peer.request = (method, params, opts) => {
      if (method === 'session/set_config_option' && params?.configId === 'model') {
        timeoutCalls[0].push({ method, params })
        return Promise.reject(new Error('ACP request session/set_config_option timed out after 15000ms'))
      }
      return origRequest(method, params, opts)
    }
    return worker
  })
  await assert.rejects(timeoutEngine.open('timeout-session', { cwd: tmpdir(), model: catalogModel.id }), error => {
    assert.equal(error.code, 'LOCAL_AGENT_BUSY')
    assert.match(error.message, /timed out/)
    return true
  })
  assert.equal(timeoutPeers.length, 1, 'model-switch timeout must not trigger empty-catalog worker retries')
  assert.equal(timeoutCalls[0].some(call => call.method === 'session/set_model'), false, 'model-switch timeout must not fall back to session/set_model')
})

function makeFakeClock() {
  let now = 0
  const pending = new Map()
  return {
    setTimeout: (fn, ms) => {
      const handle = {}
      pending.set(handle, { at: now + ms, fn })
      return handle
    },
    clearTimeout: (handle) => { pending.delete(handle) },
    advance(ms) {
      const target = now + ms
      for (;;) {
        let due
        for (const [handle, entry] of pending) {
          if (entry.at <= target && (due === undefined || entry.at < pending.get(due).at)) due = handle
        }
        if (due === undefined) break
        const entry = pending.get(due)
        pending.delete(due)
        now = Math.max(now, entry.at)
        entry.fn()
      }
      now = target
    },
  }
}

test('aborting main chat or ask() during the second empty-catalog backoff does not spawn a third worker and reclaims idle live', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-abort-backoff-'))
  const clock = makeFakeClock()
  const { engine: streamEngine, peers: streamPeers } = catalogWorkerEngine(t, [
    { name: 'empty-1', advertisesModel: false, acceptsModel: false },
    { name: 'empty-2', advertisesModel: false, acceptsModel: false },
    { name: 'unexpected-3', advertisesModel: true, acceptsModel: true },
  ], { catalogRetryDelaysMs: [0, 5_000] })
  const streamAdapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    idleCloseMs: 400,
    idleSessionCloseMs: 2_000,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    findExecutable: path => path,
    spawnEngine: () => streamEngine,
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    cwdFor: async () => dir,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-abort-probe-')),
    toolsFor: () => [],
  })
  t.after(async () => {
    await streamAdapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  const streamStop = new AbortController()
  const streaming = collect(streamAdapter.stream({
    provider: 'local-antigravity',
    model: catalogModel.id,
    sessionId: 's1',
    messages: [user('m1', 'hello')],
    tools: [],
    signal: streamStop.signal,
  }))
  for (let i = 0; (streamPeers.length < 2 || streamPeers[1].closeError === undefined) && i < 200; i += 1) {
    await delay(10)
  }
  assert.equal(streamPeers.length, 2, 'second worker should have failed before abort')
  streamStop.abort(new Error('user stopped stream'))
  await assert.rejects(streaming, /user stopped stream/)
  await delay(50)
  assert.equal(streamPeers.length, 2, 'aborting during backoff must not spawn a third worker')
  const live = streamAdapter.live.get('s1')
  assert.equal(live?.dead, false)
  clock.advance(1_999)
  assert.equal(live?.dead, false)
  clock.advance(1)
  await delay(20)
  assert.equal(live?.dead, true, 'cancelled cold start must reclaim live and MCP at idleSessionCloseMs')

  const { engine: askEngine, peers: askPeers } = catalogWorkerEngine(t, [
    { name: 'ask-empty-1', advertisesModel: false, acceptsModel: false },
    { name: 'ask-empty-2', advertisesModel: false, acceptsModel: false },
    { name: 'ask-unexpected-3', advertisesModel: true, acceptsModel: true },
  ], { catalogRetryDelaysMs: [0, 5_000] })
  const askAdapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    findExecutable: path => path,
    spawnEngine: () => askEngine,
    record: () => ({ route: 'local-antigravity', model: catalogModel.id }),
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    cwdFor: async () => dir,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-abort-ask-probe-')),
    toolsFor: () => [],
  })
  t.after(() => askAdapter.dispose())

  const askStop = new AbortController()
  const asking = askAdapter.ask('s2', {
    system: 'sys',
    prompt: 'hi',
    signal: askStop.signal,
    route: 'local-antigravity',
    model: catalogModel.id,
  })
  for (let i = 0; (askPeers.length < 2 || askPeers[1].closeError === undefined) && i < 200; i += 1) {
    await delay(10)
  }
  assert.equal(askPeers.length, 2, 'second ask worker should have failed before abort')
  askStop.abort(new Error('user stopped ask'))
  await assert.rejects(asking, /user stopped ask/)
  await delay(50)
  assert.equal(askPeers.length, 2, 'aborting ask() during backoff must not spawn a third worker')

  // Aborting ask() while session/new is still in flight must close the worker
  // and surface the caller's abort reason rather than a generic worker close error.
  const holdAskOpen = Promise.withResolvers()
  const { engine: inflightAskEngine, peers: inflightAskPeers } = catalogWorkerEngine(t, [
    { name: 'ask-inflight', advertisesModel: true, acceptsModel: true, holdNewSession: holdAskOpen.promise },
  ])
  const inflightAskAdapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    findExecutable: path => path,
    spawnEngine: () => inflightAskEngine,
    record: () => ({ route: 'local-antigravity', model: catalogModel.id }),
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    cwdFor: async () => dir,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-abort-ask-inflight-')),
    toolsFor: () => [],
  })
  t.after(async () => {
    holdAskOpen.resolve()
    await inflightAskAdapter.dispose()
  })

  const inflightStop = new AbortController()
  const inflightAsking = inflightAskAdapter.ask('s3', {
    system: 'sys',
    prompt: 'hi',
    signal: inflightStop.signal,
    route: 'local-antigravity',
    model: catalogModel.id,
  })
  for (let i = 0; inflightAskPeers.length < 1 && i < 200; i += 1) await delay(10)
  inflightStop.abort(new Error('caller timeout reason'))
  await assert.rejects(inflightAsking, /caller timeout reason/)
  assert.ok(inflightAskPeers[0].closeError, 'in-flight ask worker should be closed on abort')

  // Aborting before engine.open starts (e.g. while ensureMcp is finishing) must
  // still arm the idle timer on the unopened live so its MCP bridge is reclaimed.
  const preAbortClock = makeFakeClock()
  const { engine: preAbortEngine, peers: preAbortPeers } = catalogWorkerEngine(t, [
    { name: 'never-spawned', advertisesModel: true, acceptsModel: true },
  ])
  const preStopped = new AbortController()
  const preAbortAdapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    idleCloseMs: 400,
    idleSessionCloseMs: 2_000,
    setTimeout: preAbortClock.setTimeout,
    clearTimeout: preAbortClock.clearTimeout,
    findExecutable: path => path,
    spawnEngine: () => preAbortEngine,
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    cwdFor: async () => dir,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-preabort-probe-')),
    toolsFor: () => {
      if (!preStopped.signal.aborted) preStopped.abort(new Error('stopped before open'))
      return []
    },
  })
  t.after(() => preAbortAdapter.dispose())

  await assert.rejects(collect(preAbortAdapter.stream({
    provider: 'local-antigravity',
    model: catalogModel.id,
    sessionId: 's-preabort',
    messages: [user('m1', 'hello')],
    tools: [],
    signal: preStopped.signal,
  })), /stopped before open/)
  assert.equal(preAbortPeers.length, 0, 'pre-aborted stream must not spawn any worker')
  const preAbortLive = preAbortAdapter.live.get('s-preabort')
  assert.equal(preAbortLive?.dead, false)
  assert.ok(preAbortLive?.mcp !== undefined, 'MCP bridge was started before openEngineSession saw the abort')
  preAbortClock.advance(2_000)
  await delay(20)
  assert.equal(preAbortLive?.dead, true, 'pre-open abort must arm idle timer to reclaim live and MCP')
})

test('stale idle timer after cancelled cold start does not kill a subsequent pending open, and exhausted retries reclaim MCP', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-open-idle-'))
  const clock = makeFakeClock()
  const holdOpen = Promise.withResolvers()
  const { engine, peers } = catalogWorkerEngine(t, [
    { name: 'empty-1', advertisesModel: false, acceptsModel: false },
    { name: 'slow-open', advertisesModel: true, acceptsModel: true, holdNewSession: holdOpen.promise },
  ], { catalogRetryDelaysMs: [5_000] })
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    idleCloseMs: 400,
    idleSessionCloseMs: 2_000,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    findExecutable: path => path,
    spawnEngine: () => engine,
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    cwdFor: async () => dir,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-open-idle-probe-')),
    toolsFor: () => [],
  })
  t.after(async () => {
    holdOpen.resolve()
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  // First stream aborts during backoff, arming the 2000ms idle timer on `live`.
  const stop1 = new AbortController()
  const first = collect(adapter.stream({
    provider: 'local-antigravity',
    model: catalogModel.id,
    sessionId: 's1',
    messages: [user('m1', 'first')],
    tools: [],
    signal: stop1.signal,
  }))
  for (let i = 0; (peers.length < 1 || peers[0].closeError === undefined) && i < 200; i += 1) {
    await delay(10)
  }
  stop1.abort(new Error('cancelled'))
  await assert.rejects(first, /cancelled/)

  // Start a second stream on the same `live` whose `session/new` stays pending
  // past the previous 2000ms idle deadline.
  const second = collect(adapter.stream({
    provider: 'local-antigravity',
    model: catalogModel.id,
    sessionId: 's1',
    messages: [user('m1', 'first'), user('m2', 'second')],
    tools: [],
    signal: AbortSignal.timeout(10_000),
  }))
  for (let i = 0; peers.length < 2 && i < 200; i += 1) await delay(10)
  clock.advance(5_000)
  await delay(20)
  assert.equal(adapter.live.get('s1')?.dead, false, 'stale idle timer must not close a pending open')
  assert.equal(peers[1].closeError, undefined, 'pending open worker must stay alive past old idle deadline')
  holdOpen.resolve()
  const outcome = await second
  assert.equal(outcome.finish?.kind, 'stop')

  // Exhausted empty-catalog retries on a separate session must still arm the
  // idle timer so the live bridge and MCP server are reclaimed.
  const { engine: busyEngine } = catalogWorkerEngine(t, [
    { name: 'busy-1', advertisesModel: false, acceptsModel: false },
    { name: 'busy-2', advertisesModel: false, acceptsModel: false },
    { name: 'busy-3', advertisesModel: false, acceptsModel: false },
  ], { catalogRetryDelaysMs: [0, 0] })
  const busyClock = makeFakeClock()
  const busyAdapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    idleCloseMs: 400,
    idleSessionCloseMs: 2_000,
    setTimeout: busyClock.setTimeout,
    clearTimeout: busyClock.clearTimeout,
    findExecutable: path => path,
    spawnEngine: () => busyEngine,
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    cwdFor: async () => dir,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-busy-idle-probe-')),
    toolsFor: () => [],
  })
  t.after(() => busyAdapter.dispose())

  await assert.rejects(collect(busyAdapter.stream({
    provider: 'local-antigravity',
    model: catalogModel.id,
    sessionId: 's-busy',
    messages: [user('m1', 'busy')],
    tools: [],
    signal: AbortSignal.timeout(10_000),
  })), { code: 'LOCAL_AGENT_BUSY' })
  const busyLive = busyAdapter.live.get('s-busy')
  assert.equal(busyLive?.dead, false)
  busyClock.advance(2_000)
  await delay(20)
  assert.equal(busyLive?.dead, true, 'exhausted catalog retries must reclaim live and MCP at idleSessionCloseMs')
})

test('ACP shared peer reports an empty catalog as transient and keeps other sessions usable', async (t) => {
  const engine = new AcpEngine('local-acp-catalog', { name: 'Catalog ACP' })
  const calls = []
  const peer = wireCatalogPeer(engine, { name: 'shared', advertisesModel: false, acceptsModel: false }, calls)
  t.after(() => engine.close())
  const existing = await engine.open('existing', { cwd: tmpdir() })

  const opening = engine.open('new', { cwd: tmpdir(), model: catalogModel.id })
  await assert.rejects(opening)
  assert.equal(peer.closeError, undefined)
  await engine.prompt(existing, [{ type: 'text', text: 'still available' }])
  assert.equal(calls.find(call => call.method === 'session/prompt')?.params.sessionId, existing.acpSessionId)
  await assert.rejects(opening, { code: 'LOCAL_AGENT_BUSY' })
})

test('ACP fresh worker uses the model config method learned by its family', async (t) => {
  const { engine, calls } = catalogWorkerEngine(t, [
    { name: 'full', advertisesModel: true, acceptsModel: true },
    { name: 'partial', advertisesModel: false, acceptsModel: true },
  ])
  await engine.open('first', { cwd: tmpdir() })
  await engine.open('second', { cwd: tmpdir(), model: catalogModel.id })
  assert.deepEqual(calls[1].filter(call => call.method.startsWith('session/set_')), [
    { method: 'session/set_config_option', params: { sessionId: 'partial-1', configId: 'model', value: catalogModel.id } },
  ])
})

test('empty adapter probes preserve a warm catalog and probe again after a cold empty reply', async (t) => {
  const warmRoute = 'local-opencode'
  const coldRoute = 'local-acp-catalog'
  let coldProbes = 0
  let warmProbes = 0
  const adapter = new LocalAgentAdapter({
    customAgents: () => [{ id: 'catalog', name: 'Catalog ACP', command: 'fixture', args: [] }],
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-empty-catalog-')),
    spawnEngine: (_kind, route) => ({
      async listModels({ publishModels }) {
        if (route === warmRoute) {
          warmProbes += 1
          publishModels([])
          return []
        }
        coldProbes += 1
        return coldProbes === 1 ? [] : [catalogModel]
      },
      async close() {},
      hasProbedThoughtOptions: () => false,
    }),
  })
  t.after(() => adapter.dispose())
  adapter.recordDiscoveredModels(warmRoute, [catalogModel])

  const warm = await adapter.probeModels(warmRoute)
  const empty = await adapter.probeModels(coldRoute)
  const recovered = await adapter.probeModels(coldRoute)
  assert.deepEqual({
    warm: warm.map(model => model.id),
    empty: empty.map(model => model.id),
    recovered: recovered.map(model => model.id),
    warmProbes,
    coldProbes,
  }, {
    warm: ['default', catalogModel.id],
    empty: ['default'],
    recovered: ['default', catalogModel.id],
    warmProbes: 1,
    coldProbes: 2,
  })
})
