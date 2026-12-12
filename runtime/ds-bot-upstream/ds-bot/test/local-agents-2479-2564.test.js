import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { AcpEngine, modelsFromProbe } from '../src/host/local-agents/acp.js'
import { probeSignIn } from '../src/host/local-agents/discover.js'
import { ENGINES } from '../src/host/local-agents/engines.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'

const FIXTURE_OPENCODE = fileURLToPath(new URL('./fixtures/fake-opencode-acp.mjs', import.meta.url))
const ROUTE = 'local-acp-opencodefake'

function makeOpencodeAdapter({ args = [], t } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-opencode-probe-'))
  t?.after(() => rmSync(dir, { recursive: true, force: true }))
  return new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [{ id: 'opencodefake', name: 'OpenCode Fake', command: 'x', args: [] }],
    findExecutable: path => path,
    spawnEngine: (_kind, route, spec) => new AcpEngine(route, {
      ...spec,
      command: process.execPath,
      args: [FIXTURE_OPENCODE, ...args],
    }, { findExecutable: path => path }),
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    cwdFor: async () => dir,
    probeCwd: () => dir,
    toolsFor: () => [],
  })
}

test('Antigravity reads its file-backed ACP token on Windows, Linux, and file-backed macOS setups (#2479)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-2479-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const tokenFile = join(home, '.gemini', 'antigravity-acp', 'acp_token.json')
  mkdirSync(dirname(tokenFile), { recursive: true })
  writeFileSync(tokenFile, JSON.stringify({ refresh_token: 'rt-antigravity', access_token: 'at-antigravity' }))

  const keychainMiss = (_file, _args, options) => spawn(process.execPath, ['-e', 'process.exit(44)'], options)
  const keychainHit = (_file, _args, options) => spawn(process.execPath, ['-e', 'process.exit(0)'], options)
  const { signedIn } = ENGINES['local-antigravity']
  assert.equal(await probeSignIn('/bench/bin/agy', signedIn, { home, platform: 'win32', spawnKeychain: keychainMiss }), true)
  assert.equal(await probeSignIn('/bench/bin/agy', signedIn, { home, platform: 'linux', spawnKeychain: keychainMiss }), true)
  assert.equal(await probeSignIn('/bench/bin/agy', signedIn, { home, platform: 'darwin', spawnKeychain: keychainMiss }), true)
  assert.equal(await probeSignIn('/bench/bin/agy', signedIn, { home, platform: 'darwin', spawnKeychain: keychainHit }), true)

  writeFileSync(tokenFile, JSON.stringify({ access_token: 'at-only' }))
  assert.equal(await probeSignIn('/bench/bin/agy', signedIn, { home, platform: 'win32', spawnKeychain: keychainMiss }), null)
})

test('an OpenCode-shaped cold probe discovers thought levels hidden behind the default model (#2564)', async (t) => {
  const adapter = makeOpencodeAdapter({ t })
  t.after(() => adapter.dispose())

  const catalog = await adapter.probeModels(ROUTE)
  const byId = Object.fromEntries(catalog.map(model => [model.id, model]))
  assert.deepEqual(byId['opencode-go/deepseek-v4.1-flash']?.reasoning?.efforts?.map(effort => effort.id), ['low', 'high', 'max'])
  assert.equal(byId['opencode/big-pickle']?.reasoning, undefined)
  assert.equal(byId['opencode-go/no-thinking']?.reasoning, undefined)
})


test("a cold probe does not flatten the default model's thought options onto every model (#2564)", async (t) => {
  const adapter = makeOpencodeAdapter({ args: ['--default-thoughts'], t })
  t.after(() => adapter.dispose())

  const catalog = await adapter.probeModels(ROUTE)
  const byId = Object.fromEntries(catalog.map(model => [model.id, model]))
  assert.deepEqual(byId['opencode-go/deepseek-v4.1-flash']?.reasoning?.efforts?.map(effort => effort.id), ['low', 'high', 'max'])
  assert.deepEqual(byId['opencode/big-pickle']?.reasoning?.efforts?.map(effort => effort.id), ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'default'])
  assert.equal(byId['opencode-go/no-thinking']?.reasoning, undefined)
})

test('cold-probe thought-level evidence is preserved in the engine catalog and live config evidence merges into it (#2564)', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-opencode-engine-'))
  const engine = new AcpEngine(ROUTE, {
    name: 'OpenCode Fake', kind: 'acp', command: process.execPath, args: [FIXTURE_OPENCODE],
  }, { findExecutable: path => path })
  t.after(async () => {
    await engine.close().catch(() => {})
    rmSync(cwd, { recursive: true, force: true })
  })

  const probed = await engine.listModels({ cwd, mcp: undefined })
  assert.deepEqual(probed.find(model => model.id === 'opencode-go/deepseek-v4.1-flash')?.reasoning?.efforts?.map(effort => effort.id), ['low', 'high', 'max'])

  const remembered = modelsFromProbe({ configOptions: engine.listed.configOptions, models: { availableModels: engine.listed.models } })
  const rememberedById = Object.fromEntries(remembered.map(model => [model.id, model]))
  assert.deepEqual(rememberedById['opencode-go/deepseek-v4.1-flash']?.reasoning?.efforts?.map(effort => effort.id), ['low', 'high', 'max'])
  assert.equal(rememberedById['opencode/big-pickle']?.reasoning, undefined)
  assert.equal(rememberedById['opencode-go/no-thinking']?.reasoning, undefined)

  engine.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'opencode-go/deepseek-v4.1-flash', options: [{ value: 'opencode-go/deepseek-v4.1-flash', name: 'DeepSeek v4.1 Flash' }] },
      { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'high', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }, { value: 'max', name: 'max' }] },
      { id: 'mode', category: 'mode', name: 'Mode', currentValue: 'build', options: [{ value: 'build', name: 'build' }] },
    ],
  })
  const afterLiveEvidence = modelsFromProbe({ configOptions: engine.listed.configOptions, models: { availableModels: engine.listed.models } })
  assert.deepEqual(afterLiveEvidence.find(model => model.id === 'opencode-go/deepseek-v4.1-flash')?.reasoning?.efforts?.map(effort => effort.id), ['low', 'high', 'max'])
})

test('a peer that dies mid-probe settles fast instead of hanging for the probe budget (#2564)', async (t) => {
  const adapter = makeOpencodeAdapter({ args: ['--exit-on-set-config'], t })
  t.after(() => adapter.dispose())

  const started = Date.now()
  await adapter.probeModels(ROUTE).catch(() => [])
  assert.ok(Date.now() - started < 2_000, `probe settled in ${Date.now() - started}ms`)
})

test('disposing the adapter mid-probe settles fast instead of hanging for the probe budget (#2564)', async (t) => {
  const adapter = makeOpencodeAdapter({ args: ['--slow-set-config'], t })

  const started = Date.now()
  const probing = adapter.probeModels(ROUTE).catch(() => [])
  await new Promise(resolve => setTimeout(resolve, 300))
  await adapter.dispose()
  await probing
  assert.ok(Date.now() - started < 2_000, `probe settled in ${Date.now() - started}ms`)
})

test('a probe stops after one request when set_config_option is not implemented or answers bare (#2564)', async (t) => {
  for (const flag of ['--refuse-set-config', '--bare-set-config']) {
    const countFile = join(mkdtempSync(join(tmpdir(), 'dsb-probe-count-')), 'count')
    const adapter = makeOpencodeAdapter({ args: [flag, '--count-file', countFile], t })
    await adapter.probeModels(ROUTE).catch(() => [])
    await adapter.dispose()
    const requests = readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean)
    assert.equal(requests.length, 1, `${flag} probe sent ${requests.length} requests`)
    rmSync(dirname(countFile), { recursive: true, force: true })
  }
})

test('an OpenCode catalog with foreign variant entries still runs the model walk (#2564)', async (t) => {
  const adapter = makeOpencodeAdapter({ args: ['--variants'], t })
  t.after(() => adapter.dispose())

  const catalog = await adapter.probeModels(ROUTE)
  const byId = Object.fromEntries(catalog.map(model => [model.id, model]))
  assert.deepEqual(byId['opencode-go/deepseek-v4.1-flash']?.reasoning?.efforts?.map(effort => effort.id), ['low', 'high', 'max'])
  assert.equal(byId['opencode-go/no-thinking']?.reasoning, undefined)
})

test("live thought_level evidence never clobbers the CLI's own per-model efforts and never synthesizes entries on a variant catalog (#2564)", () => {
  // Grok: availableModels carry authoritative per-model reasoningEfforts.
  const grok = new AcpEngine('local-grokfake', { name: 'Grok Fake', kind: 'acp', command: 'x', args: [] }, { findExecutable: path => path })
  grok.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] },
      { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] },
    ],
    models: { availableModels: [{ modelId: 'fake-small', name: 'Fake Small', _meta: { reasoningEfforts: [{ id: 'low', name: 'Low' }] } }] },
  })
  // A config_option_update-shaped remember carries no models, only config.
  grok.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] },
      { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'high', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }, { value: 'max', name: 'max' }] },
    ],
  })
  const small = grok.listed.models.find(entry => entry.modelId === 'fake-small')
  assert.deepEqual(small?._meta?.reasoningEfforts, [{ id: 'low', name: 'Low' }])

  // Antigravity: the catalog speaks in <base>-<tier> variants; live evidence must
  // not add a synthetic bare base entry next to them.
  const agy = new AcpEngine('local-agyfake', { name: 'Agy Fake', kind: 'acp', command: 'x', args: [] }, { findExecutable: path => path })
  agy.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'claude-sonnet', options: [{ value: 'claude-sonnet', name: 'Claude Sonnet' }] },
      { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] },
    ],
    models: { availableModels: [{ modelId: 'claude-sonnet-low', name: 'Claude Sonnet Low' }, { modelId: 'claude-sonnet-high', name: 'Claude Sonnet High' }] },
  })
  agy.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'claude-sonnet', options: [{ value: 'claude-sonnet', name: 'Claude Sonnet' }] },
      { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'high', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] },
    ],
  })
  assert.equal(agy.listed.models.some(entry => catalogIdOf(entry) === 'claude-sonnet'), false)
})

test('discoveredModels keeps per-model efforts after open and a model switch (#2564)', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-opencode-open-'))
  const engine = new AcpEngine(ROUTE, {
    name: 'OpenCode Fake', kind: 'acp', command: process.execPath, args: [FIXTURE_OPENCODE],
  }, { findExecutable: path => path })
  t.after(async () => {
    await engine.close().catch(() => {})
    rmSync(cwd, { recursive: true, force: true })
  })

  await engine.listModels({ cwd, mcp: undefined })
  const session = await engine.open('dsh-test-session', { cwd, mcp: undefined })
  await engine.setOption(session, 'model', 'opencode-go/deepseek-v4.1-flash')
  const discovered = engine.discoveredModels(session)
  const byId = Object.fromEntries(discovered.map(model => [model.id, model]))
  assert.deepEqual(byId['opencode-go/deepseek-v4.1-flash']?.reasoning?.efforts?.map(effort => effort.id), ['low', 'high', 'max'])
  assert.equal(byId['opencode-go/no-thinking']?.reasoning, undefined)
})

test("a bare switch late in the probe walk still counts the default model's empty levels as variation (#2564)", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-opencode-barewalk-'))
  const engine = new AcpEngine(ROUTE, {
    name: 'OpenCode Fake', kind: 'acp', command: process.execPath, args: [FIXTURE_OPENCODE, '--bare-after-first'],
  }, { findExecutable: path => path })
  t.after(async () => {
    await engine.close().catch(() => {})
    rmSync(cwd, { recursive: true, force: true })
  })

  await engine.listModels({ cwd, mcp: undefined })

  // The live session then switches to the reasoning model: its config carries
  // thought_level, which models without their own evidence would wrongly share.
  engine.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'opencode-go/deepseek-v4.1-flash', options: MODEL_OPTIONS },
      { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'high', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }, { value: 'max', name: 'max' }] },
      { id: 'mode', category: 'mode', name: 'Mode', currentValue: 'build', options: [{ value: 'build', name: 'build' }] },
    ],
  })
  const catalog = modelsFromProbe({ configOptions: engine.listed.configOptions, models: { availableModels: engine.listed.models } })
  const byId = Object.fromEntries(catalog.map(model => [model.id, model]))
  assert.deepEqual(byId['opencode-go/deepseek-v4.1-flash']?.reasoning?.efforts?.map(effort => effort.id), ['low', 'high', 'max'])
  // The default model (empty observed levels) and the model the walk never
  // reached (marked [] by the confirmed per-model variation) must not flatten
  // the reasoning model's tiers through the shared fallback.
  assert.equal(byId['opencode/big-pickle']?.reasoning, undefined)
  assert.equal(byId['opencode-go/no-thinking']?.reasoning, undefined)
})

test('observed or probed effort evidence never overwrites the CLI-native per-model efforts, in either merge order (#2564)', () => {
  const observed = modelId => ({ modelId, name: 'Fake Small', _meta: { reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], reasoningEffortsObserved: true } })
  const native = modelId => ({ modelId, name: 'Fake Small', _meta: { reasoningEfforts: [{ id: 'low', name: 'Low' }] } })

  // A reply that omits availableModels, then probed evidence merging over the
  // cached native entry: the native list must survive.
  const nativeThenObserved = new AcpEngine('local-mergefake', { name: 'Merge Fake', kind: 'acp', command: 'x', args: [] }, { findExecutable: path => path })
  nativeThenObserved.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] },
      { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }] },
    ],
    models: { availableModels: [native('fake-small')] },
  })
  nativeThenObserved.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] },
    ],
    models: { availableModels: [observed('fake-small')] },
  })
  assert.deepEqual(nativeThenObserved.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [{ id: 'low', name: 'Low' }])

  // Reverse order: probed evidence first, then the CLI's own listing refreshes
  // the same entry with its native per-model list.
  const observedThenNative = new AcpEngine('local-mergefake2', { name: 'Merge Fake 2', kind: 'acp', command: 'x', args: [] }, { findExecutable: path => path })
  observedThenNative.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] },
    ],
    models: { availableModels: [observed('fake-small')] },
  })
  observedThenNative.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] },
    ],
    models: { availableModels: [native('fake-small')] },
  })
  assert.deepEqual(observedThenNative.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [{ id: 'low', name: 'Low' }])
})

test('a late variant catalog prunes the synthetic observed base entry a live update added earlier (#2564)', () => {
  const agy = new AcpEngine('local-agyprune', { name: 'Agy Prune Fake', kind: 'acp', command: 'x', args: [] }, { findExecutable: path => path })
  // The live config update arrives before the variant catalog: the synthetic
  // bare base entry is the only evidence for the model and must be kept.
  agy.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'claude-sonnet', options: [{ value: 'claude-sonnet', name: 'Claude Sonnet' }] },
      { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] },
    ],
  })
  assert.equal(agy.listed.models.some(entry => catalogIdOf(entry) === 'claude-sonnet'), true)

  // Once `agy models` lists the <base>-<tier> variants, the synthetic bare base
  // entry is dropped: the variants themselves carry the tiers.
  agy.remember({
    models: { availableModels: [{ modelId: 'claude-sonnet-low', name: 'Claude Sonnet Low' }, { modelId: 'claude-sonnet-high', name: 'Claude Sonnet High' }] },
  })
  assert.equal(agy.listed.models.some(entry => catalogIdOf(entry) === 'claude-sonnet'), false)
  assert.equal(agy.listed.models.some(entry => catalogIdOf(entry) === 'claude-sonnet-low'), true)
  assert.equal(agy.listed.models.some(entry => catalogIdOf(entry) === 'claude-sonnet-high'), true)
})

test('a complete live config snapshot without thought_level clears stale observed efforts, but never native ones (#2564)', () => {
  const completeConfig = currentValue => [
    { id: 'model', category: 'model', name: 'Model', currentValue, options: [{ value: currentValue, name: 'Fake' }] },
    { id: 'mode', category: 'mode', name: 'Mode', currentValue: 'build', options: [{ value: 'build', name: 'build' }] },
  ]
  const observedEntry = { modelId: 'fake-small', name: 'Fake Small', _meta: { reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], reasoningEffortsObserved: true } }
  const nativeEntry = { modelId: 'fake-native', name: 'Fake Native', _meta: { reasoningEfforts: [{ id: 'low', name: 'Low' }] } }

  // Complete snapshot (model + mode, no thought_level): the observed evidence
  // is stale and clears to an explicit empty list, which still blocks sharing.
  const engine = new AcpEngine('local-clearfake', { name: 'Clear Fake', kind: 'acp', command: 'x', args: [] }, { findExecutable: path => path })
  engine.remember({ models: { availableModels: [observedEntry, nativeEntry] } })
  engine.remember({ configOptions: completeConfig('fake-small') })
  const cleared = engine.listed.models.find(entry => entry.modelId === 'fake-small')
  assert.deepEqual(cleared?._meta?.reasoningEfforts, [])
  assert.equal(cleared?._meta?.reasoningEffortsObserved, true)
  // The same complete snapshot for the native entry's model leaves it untouched.
  engine.remember({ configOptions: completeConfig('fake-native') })
  assert.deepEqual(engine.listed.models.find(entry => entry.modelId === 'fake-native')?._meta?.reasoningEfforts, [{ id: 'low', name: 'Low' }])

  // A partial update — model without mode — proves nothing and clears nothing.
  const partial = new AcpEngine('local-partialfake', { name: 'Partial Fake', kind: 'acp', command: 'x', args: [] }, { findExecutable: path => path })
  partial.remember({ models: { availableModels: [observedEntry] } })
  partial.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake' }] },
    ],
  })
  assert.deepEqual(partial.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }])
})

test('listModels returns the merged catalog: native per-model efforts survive the probe observation (#2564)', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-opencode-native-'))
  const engine = new AcpEngine(ROUTE, {
    name: 'OpenCode Fake', kind: 'acp', command: process.execPath, args: [FIXTURE_OPENCODE],
  }, { findExecutable: path => path })
  t.after(async () => {
    await engine.close().catch(() => {})
    rmSync(cwd, { recursive: true, force: true })
  })

  // The CLI's own listing already narrowed this model to 'low'.
  engine.remember({
    models: { availableModels: [{ modelId: 'opencode-go/deepseek-v4.1-flash', name: 'DeepSeek v4.1 Flash', _meta: { reasoningEfforts: [{ id: 'low', name: 'Low' }] } }] },
  })

  const probed = await engine.listModels({ cwd, mcp: undefined })
  // The probe walk observes ['low', 'high', 'max'] for the same model, but the
  // native list wins in the engine catalog AND in the catalog the adapter caches.
  assert.deepEqual(
    engine.listed.models.find(entry => entry.modelId === 'opencode-go/deepseek-v4.1-flash')?._meta?.reasoningEfforts,
    [{ id: 'low', name: 'Low' }],
  )
  assert.deepEqual(probed.find(model => model.id === 'opencode-go/deepseek-v4.1-flash')?.reasoning?.efforts?.map(effort => effort.id), ['low'])
})

test('a late native per-model effort list overrides earlier observed evidence even across a stale write (#2564)', () => {
  const config = [
    { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] },
  ]
  const observed = { modelId: 'fake-small', name: 'Fake Small', _meta: { reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], reasoningEffortsObserved: true } }
  const native = { modelId: 'fake-small', name: 'Fake Small', _meta: { reasoningEfforts: [{ id: 'low', name: 'Low' }] } }

  // Fresh order: observed evidence first, the CLI's own list afterwards.
  const fresh = new AcpEngine('local-latenative', { name: 'Late Native Fake', kind: 'acp', command: 'x', args: [] }, { findExecutable: path => path })
  fresh.remember({ configOptions: config, models: { availableModels: [observed] } })
  fresh.remember({ configOptions: config, models: { availableModels: [native] } })
  assert.deepEqual(fresh.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [{ id: 'low', name: 'Low' }])

  // Stale write: the write captured the catalog epoch before the observed
  // evidence landed, yet its late native listing must still win.
  const stale = new AcpEngine('local-latenative2', { name: 'Late Native Fake 2', kind: 'acp', command: 'x', args: [] }, { findExecutable: path => path })
  const epoch = stale.catalogEpoch()
  stale.remember({ configOptions: config, models: { availableModels: [observed] } })
  stale.remember({ configOptions: config, models: { availableModels: [native] } }, { epoch })
  assert.deepEqual(stale.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [{ id: 'low', name: 'Low' }])
})

test('a real CLI-listed model carrying observed efforts is never pruned when variants exist (#2564)', () => {
  const engine = new AcpEngine('local-keepreal', { name: 'Keep Real Fake', kind: 'acp', command: 'x', args: [] }, { findExecutable: path => path })
  const config = [
    { id: 'model', category: 'model', name: 'Model', currentValue: 'claude-sonnet', options: [{ value: 'claude-sonnet', name: 'Claude Sonnet' }] },
    { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] },
  ]
  // The CLI's own catalog lists the bare model, so live evidence attaches to a
  // real entry instead of inferring a synthetic one.
  engine.remember({
    configOptions: config,
    models: { availableModels: [{ modelId: 'claude-sonnet', name: 'Claude Sonnet' }] },
  })
  // Variant entries arrive later: they prune synthetic inferences only.
  engine.remember({
    models: { availableModels: [{ modelId: 'claude-sonnet-low', name: 'Claude Sonnet Low' }] },
  })
  const bare = engine.listed.models.find(entry => catalogIdOf(entry) === 'claude-sonnet')
  assert.ok(bare !== undefined, 'the CLI-listed model must survive pruning')
  assert.equal(bare?._meta?.syntheticBaseEntry, undefined)
})

test('a synthetic base entry is confirmed, not pruned, once the CLI lists the model itself (#2564)', () => {
  const engine = new AcpEngine('local-confirmsynth', { name: 'Confirm Synthetic Fake', kind: 'acp', command: 'x', args: [] }, { findExecutable: path => path })
  const config = [
    { id: 'model', category: 'model', name: 'Model', currentValue: 'claude-sonnet', options: [{ value: 'claude-sonnet', name: 'Claude Sonnet' }] },
    { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] },
  ]
  // A live update with no models catalog yet infers the synthetic base entry.
  engine.remember({ configOptions: config })
  assert.equal(engine.listed.models.find(entry => catalogIdOf(entry) === 'claude-sonnet')?._meta?.syntheticBaseEntry, true)

  // The CLI's own listing then confirms the bare model next to its variants:
  // the entry is real evidence now, so pruning must leave it alone.
  engine.remember({
    models: { availableModels: [{ modelId: 'claude-sonnet', name: 'Claude Sonnet' }, { modelId: 'claude-sonnet-low', name: 'Claude Sonnet Low' }] },
  })
  const bare = engine.listed.models.find(entry => catalogIdOf(entry) === 'claude-sonnet')
  assert.ok(bare !== undefined, 'the CLI-confirmed model must survive pruning')
  assert.equal(bare?._meta?.syntheticBaseEntry, undefined)
})

test('a stale session snapshot cannot resurrect a pruned synthetic base entry (#2564)', () => {
  const engine = new AcpEngine('local-resurrect', { name: 'Resurrect Fake', kind: 'acp', command: 'x', args: [] }, { findExecutable: path => path })
  const config = [
    { id: 'model', category: 'model', name: 'Model', currentValue: 'claude-sonnet', options: [{ value: 'claude-sonnet', name: 'Claude Sonnet' }] },
    { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] },
  ]
  engine.remember({ configOptions: config })
  // The session snapshot keeps pointing at the pre-prune array.
  const staleModels = engine.listed.models
  assert.equal(staleModels.some(entry => catalogIdOf(entry) === 'claude-sonnet'), true)

  // Once the variants are listed the CLI's own config no longer offers the bare
  // base (it serves concrete variant ids now), so the synthetic entry is pruned
  // and the fresher config carries no claude-sonnet base either.
  engine.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'claude-sonnet-low', options: [{ value: 'claude-sonnet-low', name: 'Claude Sonnet Low' }, { value: 'claude-sonnet-high', name: 'Claude Sonnet High' }] },
    ],
    models: { availableModels: [{ modelId: 'claude-sonnet-low', name: 'Claude Sonnet Low' }, { modelId: 'claude-sonnet-high', name: 'Claude Sonnet High' }] },
  })
  assert.equal(engine.listed.models.some(entry => catalogIdOf(entry) === 'claude-sonnet'), false)

  const discovered = engine.discoveredModels({ models: staleModels, configOptions: [] })
  assert.equal(discovered.some(model => model.id === 'claude-sonnet'), false, 'the pruned synthetic entry must not resurrect')
  assert.equal(discovered.some(model => model.id === 'claude-sonnet-low'), true)
})

test('a stale session config cannot resurrect the pruned synthetic base through the parse when the CLI carries no custom efforts (#2564)', () => {
  const engine = new AcpEngine('local-resurrectcfg', { name: 'Resurrect Config Fake', kind: 'acp', command: 'x', args: [] }, { findExecutable: path => path })
  // The stale session config still offers the bare base with thought levels.
  const staleConfig = [
    { id: 'model', category: 'model', name: 'Model', currentValue: 'claude-sonnet', options: [{ value: 'claude-sonnet', name: 'Claude Sonnet' }] },
    { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] },
  ]
  engine.remember({ configOptions: staleConfig })
  const staleModels = engine.listed.models
  // The variants arrive together with the CLI's fresher config, which no longer
  // offers the bare base. No catalog entry carries reasoningEfforts, so no
  // custom effort evidence exists beyond the standard vocabulary.
  engine.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'claude-sonnet-low', options: [{ value: 'claude-sonnet-low', name: 'Claude Sonnet Low' }, { value: 'claude-sonnet-high', name: 'Claude Sonnet High' }] },
    ],
    models: { availableModels: [{ modelId: 'claude-sonnet-low', name: 'Claude Sonnet Low' }, { modelId: 'claude-sonnet-high', name: 'Claude Sonnet High' }] },
  })
  assert.equal(engine.listed.models.some(entry => catalogIdOf(entry) === 'claude-sonnet'), false)

  // The session still holds its pre-prune snapshot AND its stale config: neither
  // may resurrect the base — not as a union entry and not through the parse.
  const discovered = engine.discoveredModels({ models: staleModels, configOptions: staleConfig })
  assert.equal(discovered.some(model => model.id === 'claude-sonnet'), false, 'the stale config must not resurrect the base through the parse')
  assert.equal(discovered.some(model => model.id === 'claude-sonnet-low'), true)
  assert.equal(discovered.some(model => model.id === 'claude-sonnet-high'), true)
})

test('a session-only synthetic entry the catalog never listed does not surface in discoveredModels (#2564)', () => {
  const engine = new AcpEngine('local-neverlisted', { name: 'Never Listed Fake', kind: 'acp', command: 'x', args: [] }, { findExecutable: path => path })
  engine.remember({
    models: { availableModels: [{ modelId: 'claude-sonnet-low', name: 'Claude Sonnet Low' }, { modelId: 'claude-sonnet-high', name: 'Claude Sonnet High' }] },
  })
  // The session snapshot alone carries a synthetic base entry: the catalog never
  // confirmed it, and the fresher catalog state must win over the stale snapshot.
  const staleModels = [
    { modelId: 'claude-sonnet', name: 'Claude Sonnet', _meta: { reasoningEfforts: [{ id: 'low', name: 'low' }], reasoningEffortsObserved: true, syntheticBaseEntry: true } },
  ]
  const discovered = engine.discoveredModels({ models: staleModels, configOptions: [] })
  assert.equal(discovered.some(model => model.id === 'claude-sonnet'), false, 'a synthetic inference the catalog never confirmed must not surface')
})

test('a catalog entry carrying native efforts alongside its <base>-<tier> variants keeps both (#2564)', () => {
  const entries = [
    { modelId: 'claude-sonnet', name: 'Claude Sonnet', _meta: { reasoningEfforts: [{ id: 'xhigh', name: 'Extra high' }] } },
    { modelId: 'claude-sonnet-low', name: 'Claude Sonnet Low' },
    { modelId: 'claude-sonnet-high', name: 'Claude Sonnet High' },
  ]
  const config = [
    { id: 'model', category: 'model', name: 'Model', currentValue: 'claude-sonnet', options: [{ value: 'claude-sonnet', name: 'Claude Sonnet' }] },
  ]
  const models = modelsFromProbe({ configOptions: config, models: { availableModels: entries } })
  const base = models.find(model => model.id === 'claude-sonnet')
  assert.deepEqual(base?.reasoning?.efforts?.map(effort => effort.id), ['low', 'high', 'xhigh'], 'variant tiers and native efforts union weak-to-strong')

  // A config base whose family has no variants keeps its native efforts in
  // variant mode too: without the fallback the mode would drop them entirely.
  const mixed = modelsFromProbe({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'other', options: [{ value: 'other', name: 'Other' }, { value: 'native-only', name: 'Native Only' }] },
    ],
    models: {
      availableModels: [
        { modelId: 'other-low', name: 'Other Low' },
        { modelId: 'other-high', name: 'Other High' },
        { modelId: 'native-only', name: 'Native Only', _meta: { reasoningEfforts: [{ id: 'high', name: 'High' }] } },
      ],
    },
  })
  assert.deepEqual(mixed.find(model => model.id === 'other')?.reasoning?.efforts?.map(effort => effort.id), ['low', 'high'])
  assert.deepEqual(mixed.find(model => model.id === 'native-only')?.reasoning?.efforts?.map(effort => effort.id), ['high'], 'native efforts survive variant mode on a variantless base')

  // A variant family the config does not list collapses to its base and keeps
  // the entry's native efforts as well.
  const family = modelsFromProbe({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'other', options: [{ value: 'other', name: 'Other' }] },
    ],
    models: {
      availableModels: [
        { modelId: 'other-low', name: 'Other Low' },
        { modelId: 'other-high', name: 'Other High' },
        ...entries,
      ],
    },
  })
  const collapsed = family.find(model => model.id === 'claude-sonnet')
  assert.deepEqual(collapsed?.reasoning?.efforts?.map(effort => effort.id), ['low', 'high', 'xhigh'], 'a collapsed family keeps native efforts beside its variant tiers')
})

test('a config reply whose request predates a newer complete notification cannot restore cleared observed efforts (#2564)', () => {
  const engine = new AcpEngine('local-stalereply', { name: 'Stale Reply Fake', kind: 'acp', command: 'x', args: [] }, { findExecutable: path => path })
  const modelOption = { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] }
  const modeOption = { id: 'mode', category: 'mode', name: 'Mode', currentValue: 'build', options: [{ value: 'build', name: 'build' }] }

  // A complete snapshot without thought_level clears the observed evidence.
  engine.remember({
    configOptions: [modelOption, modeOption],
    models: { availableModels: [{ modelId: 'fake-small', name: 'Fake Small', _meta: { reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], reasoningEffortsObserved: true } }] },
  })
  assert.deepEqual(engine.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [])

  // An RPC reply whose request went out before that notification lands late:
  // its older snapshot still carries thought_level, yet the cleared evidence
  // must not be restored.
  engine.remember({
    configOptions: [
      modelOption,
      { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] },
      modeOption,
    ],
  }, { configSeq: 0 })
  assert.deepEqual(engine.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [])

  // A reply that is not outdated may still refresh the observation.
  engine.remember({
    configOptions: [
      modelOption,
      { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }] },
      modeOption,
    ],
  })
  assert.deepEqual(engine.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [{ id: 'low', name: 'low' }])
})

const MODEL_OPTIONS = [
  { value: 'opencode/big-pickle', name: 'Big Pickle' },
  { value: 'opencode-go/deepseek-v4.1-flash', name: 'DeepSeek v4.1 Flash' },
  { value: 'opencode-go/no-thinking', name: 'No Thinking' },
]

const catalogIdOf = entry => String(entry?.modelId ?? entry?.id ?? '')

test('a family whose variants the config lists explicitly does not collapse into a synthetic base (#2564)', () => {
  // A mixed catalog: the config serves concrete <base>-<tier> ids as models of
  // their own, next to a plain base with its own variants. Folding the explicit
  // family would re-derive the pruned synthetic base `m` the catalog dropped.
  const models = modelsFromProbe({
    configOptions: [
      {
        id: 'model', category: 'model', name: 'Model', currentValue: 'm-low',
        options: [
          { value: 'other', name: 'Other' },
          { value: 'm-low', name: 'M (Low)' },
          { value: 'm-high', name: 'M (High)' },
        ],
      },
    ],
    models: {
      availableModels: [
        { modelId: 'other-low', name: 'Other Low' },
        { modelId: 'other-high', name: 'Other High' },
        { modelId: 'm-low', name: 'M (Low)' },
        { modelId: 'm-high', name: 'M (High)' },
      ],
    },
  })
  assert.equal(models.some(model => model.id === 'm'), false, 'the explicit-variant family must not re-derive the absent base m')
  assert.ok(models.some(model => model.id === 'm-low'), 'the concrete variant stays a model of its own')
  assert.ok(models.some(model => model.id === 'm-high'), 'the concrete variant stays a model of its own')
  assert.deepEqual(models.find(model => model.id === 'other')?.reasoning?.efforts?.map(effort => effort.id), ['low', 'high'], 'genuine unlisted families still collapse to their base')
})

test('folding a variant family keeps native efforts attached to a concrete variant entry (#2564)', () => {
  const parse = () => modelsFromProbe({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'other', options: [{ value: 'other', name: 'Other' }] },
    ],
    models: {
      availableModels: [
        { modelId: 'other-low', name: 'Other Low' },
        { modelId: 'other-high', name: 'Other High' },
        { modelId: 'm-low', name: 'M Low' },
        { modelId: 'm-high', name: 'M High', _meta: { reasoningEfforts: [{ id: 'xhigh', name: 'Extra high' }] } },
      ],
    },
  })
  const folded = parse().find(model => model.id === 'm')
  assert.deepEqual(
    folded?.reasoning?.efforts?.map(effort => effort.id),
    ['low', 'high', 'xhigh'],
    'the folded family unions the native efforts m-high itself carries, weak-to-strong',
  )

  // A base the config does list keeps the same native evidence from its variants.
  const listed = modelsFromProbe({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'm', options: [{ value: 'm', name: 'M' }] },
    ],
    models: {
      availableModels: [
        { modelId: 'm-low', name: 'M Low' },
        { modelId: 'm-high', name: 'M High', _meta: { reasoningEfforts: [{ id: 'xhigh', name: 'Extra high' }] } },
      ],
    },
  })
  assert.deepEqual(
    listed.find(model => model.id === 'm')?.reasoning?.efforts?.map(effort => effort.id),
    ['low', 'high', 'xhigh'],
    'a config-listed base keeps the native efforts attached to its variants too',
  )
})

test('probe-synthesized effort entries for separate config-only models never trigger suffix variant grouping (#2564)', async (t) => {
  const engine = new AcpEngine('local-suffix-separate', {
    name: 'Separate Suffix Fake', kind: 'acp', command: process.execPath,
  }, { findExecutable: path => path })
  t.after(() => engine.close())
  const modelOptions = [
    { value: 'example', name: 'Example' },
    { value: 'example-high', name: 'Example High' },
  ]
  const modeOption = { id: 'mode', category: 'mode', name: 'Mode', currentValue: 'build', options: [{ value: 'build', name: 'build' }] }
  const modelOf = currentValue => ({ id: 'model', category: 'model', name: 'Model', currentValue, options: modelOptions })
  const peer = {
    request: async (method, params) => {
      if (method === 'session/set_config_option' && params.configId === 'model' && params.value === 'example-high') {
        return {
          configOptions: [
            modelOf('example-high'),
            { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'max', options: [{ value: 'max', name: 'Max' }] },
            modeOption,
          ],
        }
      }
      return {}
    },
  }
  engine.peer = peer
  const initialReply = {
    sessionId: 'acp-probe-suffix',
    configOptions: [modelOf('example'), modeOption],
  }
  const enriched = await engine.probeModelEffortEvidence(peer, initialReply)
  const parsed = modelsFromProbe(enriched)
  const byId = Object.fromEntries(parsed.map(model => [model.id, model]))
  assert.equal(byId.example?.reasoning, undefined, 'example must not inherit invented high/max levels from separate model example-high')
  assert.deepEqual(byId['example-high']?.reasoning?.efforts?.map(effort => effort.id), ['max'], 'example-high keeps its exact-ID observed efforts')

  // Even alongside a real CLI-listed variant family (variantMode = true),
  // synthetic probe entries for example / example-high stay separate.
  const mixed = modelsFromProbe({
    configOptions: [
      {
        id: 'model', category: 'model', name: 'Model', currentValue: 'example',
        options: [{ value: 'other', name: 'Other' }, ...modelOptions],
      },
      modeOption,
    ],
    models: {
      availableModels: [
        { modelId: 'other-low', name: 'Other Low' },
        { modelId: 'other-high', name: 'Other High' },
        ...(enriched.models?.availableModels ?? []),
      ],
    },
  })
  const mixedById = Object.fromEntries(mixed.map(model => [model.id, model]))
  assert.deepEqual(mixedById.other?.reasoning?.efforts?.map(effort => effort.id), ['low', 'high'])
  assert.equal(mixedById.example?.reasoning, undefined, 'example stays without reasoning even in variantMode')
  assert.deepEqual(mixedById['example-high']?.reasoning?.efforts?.map(effort => effort.id), ['max'])
})

function effortWalk(t, outcomes) {
  const modelIds = ['default-model', 'first', 'second', 'third', 'fourth', 'named-target', 'last']
  const calls = []
  const modelOptions = value => ({
    id: 'model', category: 'model', currentValue: value,
    options: modelIds.map(id => ({ value: id, name: id })),
  })
  const engine = new AcpEngine(ROUTE, { name: 'Synthetic ACP', kind: 'acp' }, {})
  const peer = {
    async request(method, { value }) {
      assert.equal(method, 'session/set_config_option')
      calls.push(value)
      const outcome = outcomes.shift()
      if (typeof outcome === 'number') throw Object.assign(new Error('Synthetic switch error'), { code: outcome })
      return { configOptions: [modelOptions(outcome === 'mismatch' ? 'default-model' : value)] }
    },
  }
  engine.peer = peer
  t.after(() => { engine.peer = undefined })
  const reply = { sessionId: 'probe', configOptions: [modelOptions('default-model'), {
    id: 'thought_level', category: 'thought_level', currentValue: 'shared', options: [{ value: 'shared' }],
  }] }
  return { calls, reply, run: target => engine.probeModelEffortEvidence(peer, reply, target) }
}

test('a named target goes first and three internal errors stop the walk without model evidence', async t => {
  const { calls, reply, run } = effortWalk(t, [-32603, -32603, -32603])
  assert.equal(await run('named-target'), reply)
  assert.deepEqual(calls, ['named-target', 'first', 'second'])
})

test('a successful switch and a different error each reset the consecutive internal errors', async t => {
  for (const reset of [undefined, -32602]) {
    const { calls, run } = effortWalk(t, [-32603, -32603, reset, -32603, -32603])
    await run()
    assert.deepEqual(calls, ['first', 'second', 'third', 'fourth', 'named-target', 'last'])
  }
})

test('a mismatched model reply cannot establish per-model evidence before the walk fails', async t => {
  const { calls, reply, run } = effortWalk(t, ['mismatch', -32603, -32603, -32603])
  assert.equal(await run(), reply)
  assert.deepEqual(calls, ['first', 'second', 'third', 'fourth'])
})
