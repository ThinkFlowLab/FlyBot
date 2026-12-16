import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AcpEngine, modelsFromProbe } from '../src/host/local-agents/acp.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'

const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

async function waitFor(condition) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail('condition did not become true')
}

function sharedWorker() {
  const cwd = process.cwd()
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP', kind: 'acp', cwdPerProcess: true, command: process.execPath,
  }, { findExecutable: path => path })
  const worker = engine.spawnWorker(cwd)
  engine.workers.set(cwd, worker)
  worker.keepWarm = true
  worker.committed.set('other', { session: worker.createSession('other'), ephemeral: false })
  return { engine, worker, cwd }
}

for (const order of ['old-first', 'replacement-first']) {
  test(`a forgotten ACP open cannot unregister its replacement (${order})`, async t => {
    const { engine, worker, cwd } = sharedWorker()
    t.after(() => engine.close())
    const peer = {}
    worker.ensure = async () => peer
    const opens = []
    worker.newSession = () => {
      const pending = deferred()
      opens.push(pending)
      return pending.promise
    }
    const args = { cwd, preset: undefined, model: 'default', ephemeral: false }
    const first = engine.open('target', args)
    const firstRejected = assert.rejects(first, /session closed while opening/)
    await waitFor(() => opens.length === 1)
    engine.forget('target')
    const replacement = engine.open('target', args)
    await waitFor(() => opens.length === 2)
    if (order === 'old-first') {
      opens[0].resolve({ sessionId: 'acp-old', configOptions: [] })
      await firstRejected
      opens[1].resolve({ sessionId: 'acp-new', configOptions: [] })
    } else {
      opens[1].resolve({ sessionId: 'acp-new', configOptions: [] })
      await replacement
      opens[0].resolve({ sessionId: 'acp-old', configOptions: [] })
      await firstRejected
    }
    const session = await replacement
    assert.equal(session.acpSessionId, 'acp-new')
    assert.equal(worker.sessions.get('target'), session)
    assert.equal(engine.workerOf(session), worker)
    assert.notEqual(session.acpSessionId, 'acp-old')
  })
}

test('parallel opens keep their own per-session config instead of stealing or discarding each other\'s replies (#2564)', async t => {
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP', kind: 'acp', command: process.execPath,
  }, { findExecutable: path => path })
  t.after(() => engine.close())
  const peer = {}
  engine.ensure = async () => peer
  const opens = []
  engine.newSession = () => {
    const pending = deferred()
    opens.push(pending)
    return pending.promise
  }
  const configFor = model => [{
    id: 'model', category: 'model', name: 'Model', currentValue: model,
    options: [{ value: 'model-a', name: 'Model A' }, { value: 'model-b', name: 'Model B' }],
  }]
  const cwd = process.cwd()
  const openA = engine.open('session-a', { cwd, preset: undefined, model: 'default' })
  const openB = engine.open('session-b', { cwd, preset: undefined, model: 'default' })
  await waitFor(() => opens.length === 2)
  // Both replies carry different configs; session A's reply lands first and
  // writes the catalog, session B's lands second. With one shared generation
  // counter B's valid reply would be discarded and B would end up with A's
  // config; per-session ordering keeps each reply valid for its own session.
  opens[0].resolve({ sessionId: 'acp-a', configOptions: configFor('model-a') })
  const sessionA = await openA
  opens[1].resolve({ sessionId: 'acp-b', configOptions: configFor('model-b') })
  const sessionB = await openB
  assert.equal(sessionA.configOptions?.[0]?.currentValue, 'model-a', 'session A keeps its own config')
  assert.equal(sessionB.configOptions?.[0]?.currentValue, 'model-b', 'session B keeps its own config, not a copy of A\'s')
  assert.equal(engine.listed.configOptions?.[0]?.currentValue, 'model-b', 'the last-arriving valid reply still reaches the catalog')
})

test('a late setOption reply can overwrite neither the session config nor the cleared catalog evidence (#2564)', async t => {
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP', kind: 'acp', command: process.execPath,
  }, { findExecutable: path => path })
  t.after(() => engine.close())
  const peer = { request: async () => ({}) }
  engine.ensure = async () => peer
  const session = engine.createSession('target')
  session.acpSessionId = 'acp-target'
  engine.sessions.set('target', session)
  const modelOption = { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] }
  const modeOption = { id: 'mode', category: 'mode', name: 'Mode', currentValue: 'build', options: [{ value: 'build', name: 'build' }] }
  const thoughtOption = { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] }
  // The session's config and the catalog's config are separate arrays: real
  // notice handling replaces the session array rather than mutating it.
  session.configOptions = [modelOption, thoughtOption, modeOption]
  engine.remember({
    configOptions: [modelOption, thoughtOption, modeOption],
    models: { availableModels: [{ modelId: 'fake-small', name: 'Fake Small', _meta: { reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], reasoningEffortsObserved: true } }] },
  })

  // The model switch goes out; while it is in flight a complete notification
  // without thought_level arrives: the observed evidence clears, and the
  // notification is semantically newer than the pending reply.
  const pending = deferred()
  peer.request = async (method) => {
    if (method === 'session/set_config_option') return pending.promise
    return {}
  }
  const switching = engine.setOption(session, 'model', 'fake-small')
  session.configOptions = [modelOption, modeOption]
  session.configGeneration = (session.configGeneration ?? 0) + 1
  engine.remember({ configOptions: [modelOption, modeOption] })
  assert.deepEqual(engine.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [])

  // The late reply still carries the pre-notification snapshot: it must roll
  // back neither the session's config nor the catalog's cleared evidence. Its
  // config is its own array, distinct from the session's current one.
  pending.resolve({ configOptions: [modelOption, thoughtOption, modeOption] })
  await switching
  assert.equal(configOptionsOfTest(session.configOptions, 'thought_level'), undefined, 'the session config keeps the newer notification state')
  assert.deepEqual(engine.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [], 'the cleared evidence stays cleared')
  assert.equal(configOptionsOfTest(engine.listed.configOptions, 'thought_level'), undefined, 'the catalog config keeps the newer notification state')
})

test('a stale setOption reply cannot pin the default tier a newer notification already moved past (#2564)', async t => {
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP', kind: 'acp', command: process.execPath,
  }, { findExecutable: path => path })
  t.after(() => engine.close())
  const modelOption = { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] }
  const modeOption = { id: 'mode', category: 'mode', name: 'Mode', currentValue: 'build', options: [{ value: 'build', name: 'build' }] }
  const thoughtAt = currentValue => ({ id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue, options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] })
  const switching = deferred()
  let switchRequests = 0
  const peer = {
    request: async (method) => {
      if (method === 'session/new') return { sessionId: 'acp-1', configOptions: [modelOption, thoughtAt('low'), modeOption] }
      if (method === 'session/set_config_option') { switchRequests += 1; return switching.promise }
      if (method === 'session/prompt') return { stopReason: 'end_turn' }
      return {}
    },
  }
  engine.ensure = async () => peer
  const opening = engine.open('target', { cwd: process.cwd(), preset: undefined, model: 'fake-small' })
  await waitFor(() => switchRequests === 1)

  // While the model switch is in flight, the CLI's own notification reports the
  // session now sits at high: semantically newer than the pending reply.
  engine.onNotice('session/update', {
    sessionId: 'acp-1',
    update: { sessionUpdate: 'config_option_update', configOptions: [modelOption, thoughtAt('high'), modeOption] },
  })
  // The late reply still carries the pre-notification snapshot at low.
  switching.resolve({ configOptions: [modelOption, thoughtAt('low'), modeOption] })
  const session = await opening
  assert.equal(session.defaultEffort, 'high', 'the stale reply must not record its outdated tier as the session default')

  // The next turn asking for low must actually switch: the session sits at high.
  const sent = []
  peer.request = async (method, params) => {
    if (method === 'session/set_config_option') { sent.push(params); return { configOptions: [modelOption, thoughtAt(params.value), modeOption] } }
    if (method === 'session/prompt') return { stopReason: 'end_turn' }
    return {}
  }
  await engine.prompt(session, [{ type: 'text', text: 'hi' }], { effort: 'low' })
  assert.ok(
    sent.some(params => params.configId === 'thought_level' && params.value === 'low'),
    'a turn requesting low must send the thought_level switch instead of trusting the stale default',
  )
})

test('one session\'s late reply cannot restore shared catalog efforts another session already cleared (#2564)', async t => {
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP', kind: 'acp', command: process.execPath,
  }, { findExecutable: path => path })
  t.after(() => engine.close())
  const peer = { request: async () => ({}) }
  engine.ensure = async () => peer
  const modelOption = { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] }
  const modeOption = { id: 'mode', category: 'mode', name: 'Mode', currentValue: 'build', options: [{ value: 'build', name: 'build' }] }
  const thoughtOption = { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] }
  engine.remember({
    configOptions: [modelOption, thoughtOption, modeOption],
    models: { availableModels: [{ modelId: 'fake-small', name: 'Fake Small', _meta: { reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], reasoningEffortsObserved: true } }] },
  })
  const sessionA = engine.createSession('session-a')
  sessionA.acpSessionId = 'acp-a'
  sessionA.configOptions = [modelOption, thoughtOption, modeOption]
  engine.sessions.set('session-a', sessionA)
  const sessionB = engine.createSession('session-b')
  sessionB.acpSessionId = 'acp-b'
  sessionB.configOptions = [modelOption, thoughtOption, modeOption]
  engine.sessions.set('session-b', sessionB)

  // Session A's model switch goes out; while it is in flight, session B's
  // complete notification without thought_level clears the shared evidence.
  const pending = deferred()
  let switchRequests = 0
  peer.request = async (method) => {
    if (method === 'session/set_config_option') { switchRequests += 1; return pending.promise }
    return {}
  }
  const switching = engine.setOption(sessionA, 'model', 'fake-small')
  await waitFor(() => switchRequests === 1)
  engine.onNotice('session/update', {
    sessionId: 'acp-b',
    update: { sessionUpdate: 'config_option_update', configOptions: [modelOption, modeOption] },
  })
  assert.deepEqual(engine.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [])

  // Session A's late reply still carries the pre-clear snapshot: session A's
  // own per-session ordering does not see session B's notification as newer,
  // yet the shared per-model catalog ordering must refuse the restore.
  pending.resolve({ configOptions: [modelOption, thoughtOption, modeOption] })
  await switching
  assert.deepEqual(
    engine.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts,
    [],
    'the efforts session B cleared must not be restored by session A\'s older in-flight reply',
  )

  // Per-model ordering is not a global freeze: the very same stale generation
  // may still contribute evidence for a model nobody touched since.
  engine.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-large', options: [{ value: 'fake-large', name: 'Fake Large' }] },
      { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] },
      modeOption,
    ],
  }, { configSeq: 0 })
  assert.deepEqual(
    engine.listed.models.find(entry => entry.modelId === 'fake-large')?._meta?.reasoningEfforts?.map(effort => effort.id),
    ['low', 'high'],
    'evidence for a different, untouched model still applies',
  )
})

test('a notification that clears a never-listed model keeps a late in-flight reply from resurrecting its efforts through the shared fallback (#2564)', async t => {
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP', kind: 'acp', command: process.execPath,
  }, { findExecutable: path => path })
  t.after(() => engine.close())
  const peer = { request: async () => ({}) }
  engine.ensure = async () => peer
  const modelOption = { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] }
  const modeOption = { id: 'mode', category: 'mode', name: 'Mode', currentValue: 'build', options: [{ value: 'build', name: 'build' }] }
  const thoughtOption = { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }] }
  const sessionA = engine.createSession('session-a')
  sessionA.acpSessionId = 'acp-a'
  sessionA.configOptions = [modelOption, thoughtOption, modeOption]
  engine.sessions.set('session-a', sessionA)
  const sessionB = engine.createSession('session-b')
  sessionB.acpSessionId = 'acp-b'
  sessionB.configOptions = [modelOption, thoughtOption, modeOption]
  engine.sessions.set('session-b', sessionB)

  // Session A's model switch goes out while the catalog holds NO entry for
  // fake-small at all. Session B's complete notification without thought_level
  // then confirms the model has no efforts: it must record an explicit empty
  // list even though no prior evidence existed to clear.
  const pending = deferred()
  let switchRequests = 0
  peer.request = async (method) => {
    if (method === 'session/set_config_option') { switchRequests += 1; return pending.promise }
    return {}
  }
  const switching = engine.setOption(sessionA, 'model', 'fake-small')
  await waitFor(() => switchRequests === 1)
  assert.equal(engine.listed.models.some(entry => entry.modelId === 'fake-small'), false, 'no catalog entry exists before the notification')
  engine.onNotice('session/update', {
    sessionId: 'acp-b',
    update: { sessionUpdate: 'config_option_update', configOptions: [modelOption, modeOption] },
  })
  assert.deepEqual(engine.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [], 'the clearing notification records an explicit empty list for a never-listed model')

  // Session A's late reply still carries the pre-notification snapshot with
  // thought_level: its older send-time sequence must lose to the notification,
  // so it can neither overwrite the explicit empty list nor roll the shared
  // config slot back to a snapshot whose session-wide thought_level would
  // resurrect low for fake-small.
  pending.resolve({ configOptions: [modelOption, thoughtOption, modeOption] })
  await switching
  assert.deepEqual(engine.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [], 'the explicit empty list survives the late reply')
  assert.equal(configOptionsOfTest(engine.listed.configOptions, 'thought_level'), undefined, 'the shared config slot is not rolled back to the stale snapshot')
  const discovered = engine.discoveredModels({})
  assert.equal(discovered.find(model => model.id === 'fake-small')?.reasoning, undefined, 'discoveredModels shows no efforts for fake-small')
  // Even against a config that still carries a session-wide thought_level, the
  // explicit empty list blocks the shared fallback.
  const parsed = modelsFromProbe({ configOptions: [modelOption, thoughtOption, modeOption], models: { availableModels: engine.listed.models } })
  assert.equal(parsed.find(model => model.id === 'fake-small')?.reasoning, undefined, 'the explicit empty list blocks the shared thought_level fallback')
})

test('a later concurrent request wins over an earlier one even when the earlier reply lands first (#2564)', async t => {
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP', kind: 'acp', command: process.execPath,
  }, { findExecutable: path => path })
  t.after(() => engine.close())
  const peer = { request: async () => ({}) }
  engine.ensure = async () => peer
  const modelOption = { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] }
  const modeOption = { id: 'mode', category: 'mode', name: 'Mode', currentValue: 'build', options: [{ value: 'build', name: 'build' }] }
  const thoughtOption = { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] }
  const sessionA = engine.createSession('session-a')
  sessionA.acpSessionId = 'acp-a'
  sessionA.configOptions = [modelOption, thoughtOption, modeOption]
  engine.sessions.set('session-a', sessionA)
  const sessionB = engine.createSession('session-b')
  sessionB.acpSessionId = 'acp-b'
  sessionB.configOptions = [modelOption, thoughtOption, modeOption]
  engine.sessions.set('session-b', sessionB)

  // A's request goes out first, B's second; both target the same model. With a
  // captured-at-apply generation both read the same value, so the first reply
  // to land would win and the semantically newer request would be rejected.
  const pendingA = deferred()
  const pendingB = deferred()
  const calls = []
  peer.request = async (method, params) => {
    if (method !== 'session/set_config_option') return {}
    calls.push(params)
    return calls.length === 1 ? pendingA.promise : pendingB.promise
  }
  const switchingA = engine.setOption(sessionA, 'model', 'fake-small')
  const switchingB = engine.setOption(sessionB, 'model', 'fake-small')
  await waitFor(() => calls.length === 2)

  // A replies first with thought_level evidence; B replies second with a
  // complete empty-efforts snapshot. B's send-time sequence is strictly newer,
  // so B must clear what A just applied — first-reply-wins must not happen.
  pendingA.resolve({ configOptions: [modelOption, thoughtOption, modeOption] })
  await switchingA
  assert.deepEqual(engine.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts?.map(effort => effort.id), ['low', 'high'], 'A\'s earlier reply applies first')
  pendingB.resolve({ configOptions: [modelOption, modeOption] })
  await switchingB
  assert.deepEqual(engine.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [], 'B\'s newer complete snapshot clears A\'s efforts')
  assert.equal(configOptionsOfTest(engine.listed.configOptions, 'thought_level'), undefined, 'the shared config slot ends on B\'s newer snapshot')
  const discovered = engine.discoveredModels({})
  assert.equal(discovered.find(model => model.id === 'fake-small')?.reasoning, undefined, 'discoveredModels shows no efforts for fake-small')
})

const configOptionsOfTest = (options, category) => (Array.isArray(options) ? options : []).find(option => option?.category === category)

test('closing a coordinator during mode setup cannot spawn a replacement worker for model setup', async t => {
  const { engine, worker, cwd } = sharedWorker()
  t.after(() => engine.close())
  const mode = deferred()
  let starts = 0
  let modelRequests = 0
  const peer = {
    async request(method, params) {
      if (method === 'session/set_config_option' && params.configId === 'mode') return mode.promise
      if (method === 'session/set_model' || (method === 'session/set_config_option' && params.configId === 'model')) {
        modelRequests += 1
        return {}
      }
      return {}
    },
  }
  worker.peer = peer
  worker.startPeer = async () => { starts += 1; return peer }
  worker.newSession = async () => ({
    sessionId: 'acp-target', configOptions: [],
    modes: { availableModes: [{ id: 'ask' }, { id: 'accept-edits' }] },
  })
  const opening = engine.open('target', { cwd, preset: 'workspace-write', model: 'named', ephemeral: true })
  const rejected = assert.rejects(opening, /worker is closed|did not switch to the model/)
  await waitFor(() => worker.sessions.has('target'))
  await engine.close()
  assert.equal(worker.retired, true)
  mode.reject(new Error('the old process exited'))
  await rejected
  assert.equal(starts, 0, 'a retired worker never starts a new child')
  assert.equal(modelRequests, 0, 'model setup never reaches a replacement peer')
  assert.equal(engine.workers.size, 0)
})

test('modelScopedThoughtLevels engines keep each session\'s own config in discoveredModels across concurrent out-of-order model switches (#2564)', async t => {
  const cwd = process.cwd()
  const modelOptions = [
    { value: 'model-default', name: 'Default' },
    { value: 'model-alpha', name: 'Model Alpha' },
    { value: 'model-beta', name: 'Model Beta' },
  ]
  const modeOption = { id: 'mode', category: 'mode', name: 'Mode', currentValue: 'build', options: [{ value: 'build', name: 'build' }] }
  const modelOf = currentValue => ({ id: 'model', category: 'model', name: 'Model', currentValue, options: modelOptions })
  const alphaThoughts = {
    id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'high',
    options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
  }

  let nextSession = 0
  const pendingSwitches = new Map()
  const peer = {
    request: async (method, params) => {
      if (method === 'session/new') {
        nextSession += 1
        return { sessionId: `acp-${nextSession}`, configOptions: [modelOf('model-default'), modeOption] }
      }
      if (method === 'session/set_config_option' && params.configId === 'model') {
        const p = deferred()
        pendingSwitches.set(params.value, p)
        return p.promise
      }
      return {}
    },
  }
  const engine = new AcpEngine('local-opencode', {
    name: 'OpenCode', kind: 'acp', modelScopedThoughtLevels: true, command: process.execPath,
  }, { findExecutable: path => path })
  engine.ensure = async () => peer
  t.after(() => engine.close())

  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    findExecutable: path => path,
    spawnEngine: () => engine,
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    cwdFor: async () => cwd,
    probeCwd: () => cwd,
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  // Bot A requests Alpha first, Bot B requests Beta second — both on a workspace
  // with no prior probe evidence.
  const openA = engine.open('bot-a', { cwd, preset: undefined, model: 'model-alpha' })
  await waitFor(() => pendingSwitches.has('model-alpha'))
  const openB = engine.open('bot-b', { cwd, preset: undefined, model: 'model-beta' })
  await waitFor(() => pendingSwitches.has('model-beta'))

  // Reverse resolution order: Beta lands first (writing Beta's config to the
  // shared catalog slot with a newer configSeq), then Alpha lands second (so
  // remember() rejects Alpha for the shared catalog slot and leaves Alpha's
  // sessionConfig unstamped).
  pendingSwitches.get('model-beta').resolve({ configOptions: [modelOf('model-beta'), modeOption] })
  const sessionB = await openB
  const discoveredB = engine.discoveredModels(sessionB)
  adapter.recordDiscoveredModels('local-opencode', discoveredB, { cwd, liveModel: sessionB.liveModel })

  pendingSwitches.get('model-alpha').resolve({ configOptions: [modelOf('model-alpha'), alphaThoughts, modeOption] })
  const sessionA = await openA
  const discoveredA = engine.discoveredModels(sessionA)
  assert.deepEqual(
    discoveredA.find(model => model.id === 'model-alpha')?.reasoning?.efforts?.map(effort => effort.id),
    ['low', 'high'],
    'discoveredModels must read session A\'s own config, not session B\'s shared catalogConfig',
  )

  adapter.recordDiscoveredModels('local-opencode', discoveredA, { cwd, liveModel: sessionA.liveModel })
  const cachedAlpha = await adapter.modelsInWorkspace('local-opencode', 'model-alpha', cwd)
  assert.deepEqual(
    cachedAlpha.find(model => model.id === 'model-alpha')?.reasoning?.efforts?.map(effort => effort.id),
    ['low', 'high'],
    'workspace model cache preserves Alpha\'s thinking levels instead of caching an empty list',
  )
  const cachedBeta = await adapter.modelsInWorkspace('local-opencode', 'model-beta', cwd)
  assert.equal(cachedBeta.find(model => model.id === 'model-beta')?.reasoning, undefined)

  // Also verify in-order resolution where another session stamps a newer
  // catalogConfig before discoveredModels(sessionA) runs again.
  engine.remember({ configOptions: [modelOf('model-beta'), modeOption] })
  const discoveredAAgain = engine.discoveredModels(sessionA)
  assert.deepEqual(
    discoveredAAgain.find(model => model.id === 'model-alpha')?.reasoning?.efforts?.map(effort => effort.id),
    ['low', 'high'],
    'a newer catalogConfig from another session still cannot override session A\'s own config',
  )
})

test('a mode-only config_option_update during an in-flight model switch preserves mode while accepting the reply\'s model and thought_level (#2564)', async t => {
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP', kind: 'acp', command: process.execPath,
  }, { findExecutable: path => path })
  t.after(() => engine.close())
  const modelOf = currentValue => ({
    id: 'model', category: 'model', name: 'Model', currentValue,
    options: [{ value: 'model-a', name: 'Model A' }, { value: 'model-b', name: 'Model B' }, { value: 'model-c', name: 'Model C' }],
  })
  const modeOf = currentValue => ({
    id: 'mode', category: 'mode', name: 'Mode', currentValue,
    options: [{ value: 'ask', name: 'Ask' }, { value: 'accept-edits', name: 'Accept edits' }],
  })
  const thoughtAt = currentValue => ({
    id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue,
    options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
  })

  const switchToB = deferred()
  let switchRequests = 0
  const peer = {
    request: async (method, params) => {
      if (method === 'session/new') {
        return { sessionId: 'acp-mode-race', configOptions: [modelOf('model-a'), thoughtAt('low'), modeOf('ask')] }
      }
      if (method === 'session/set_config_option' && params.configId === 'model') {
        switchRequests += 1
        return switchToB.promise
      }
      return {}
    },
  }
  engine.ensure = async () => peer

  const opening = engine.open('target', { cwd: process.cwd(), preset: undefined, model: 'model-b' })
  await waitFor(() => switchRequests === 1)

  // A partial mode-only notice arrives while switching from model A (low) to model B (high).
  engine.onNotice('session/update', {
    sessionId: 'acp-mode-race',
    update: { sessionUpdate: 'config_option_update', configOptions: [modeOf('accept-edits')] },
  })
  // The model switch reply confirms model B at high (with the older mode).
  switchToB.resolve({ configOptions: [modelOf('model-b'), thoughtAt('high'), modeOf('ask')] })
  const session = await opening

  assert.equal(configOptionsOfTest(session.configOptions, 'mode')?.currentValue, 'accept-edits', 'the notice\'s newer mode is kept')
  assert.equal(configOptionsOfTest(session.configOptions, 'model')?.currentValue, 'model-b', 'the reply\'s model is accepted')
  assert.equal(configOptionsOfTest(session.configOptions, 'thought_level')?.currentValue, 'high', 'the reply\'s thought_level is accepted')
  assert.equal(session.defaultEffort, 'high', 'open() learns model B\'s default effort instead of falling back to model A\'s low')

  // A turn requesting low must actually send the thought_level switch to the peer.
  const sent = []
  peer.request = async (method, params) => {
    if (method === 'session/set_config_option') {
      sent.push(params)
      return { configOptions: [modelOf('model-b'), thoughtAt(params.value), modeOf('accept-edits')] }
    }
    if (method === 'session/prompt') return { stopReason: 'end_turn' }
    return {}
  }
  await engine.prompt(session, [{ type: 'text', text: 'hi' }], { effort: 'low' })
  assert.ok(
    sent.some(params => params.configId === 'thought_level' && params.value === 'low'),
    'the subsequent prompt must send the thought_level switch because the session runs at high',
  )

  // A complete reply that explicitly omits thought_level still clears thought_level
  // even when a mode-only notice intervenes.
  const switchToC = deferred()
  peer.request = async (method, params) => {
    if (method === 'session/set_config_option' && params.configId === 'model') return switchToC.promise
    return {}
  }
  const switchingC = engine.setOption(session, 'model', 'model-c')
  engine.onNotice('session/update', {
    sessionId: 'acp-mode-race',
    update: { sessionUpdate: 'config_option_update', configOptions: [modeOf('ask')] },
  })
  switchToC.resolve({ configOptions: [modelOf('model-c'), modeOf('accept-edits')] })
  await switchingC
  assert.equal(configOptionsOfTest(session.configOptions, 'mode')?.currentValue, 'ask', 'the newer mode notice still wins')
  assert.equal(configOptionsOfTest(session.configOptions, 'thought_level'), undefined, 'a complete reply without thought_level still clears it')
  assert.deepEqual(engine.listed.models.find(entry => entry.modelId === 'model-c')?._meta?.reasoningEfforts, [])
})

test('a model-only partial reply switching from a reasoning model to a tierless model drops the old thought_level (#2564)', async t => {
  const cwd = process.cwd()
  const modelOptions = [
    { value: 'model-a', name: 'Model A' },
    { value: 'model-b', name: 'Model B' },
  ]
  const modelOf = currentValue => ({ id: 'model', category: 'model', name: 'Model', currentValue, options: modelOptions })
  const thoughtAt = currentValue => ({
    id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue,
    options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
  })

  for (const modelScopedThoughtLevels of [false, true]) {
    const route = modelScopedThoughtLevels ? 'local-opencode' : 'local-test'
    const peer = {
      request: async (method, params) => {
        // Peer has no mode selector and starts on reasoning model A.
        if (method === 'session/new') return { sessionId: `acp-${route}`, configOptions: [modelOf('model-a'), thoughtAt('high')] }
        if (method === 'session/set_config_option' && params.configId === 'model') {
          // Model-only partial reply: switching to tierless model B omits thought_level,
          // while staying on model A also returns only the model selector.
          return { configOptions: [modelOf(params.value)] }
        }
        return {}
      },
    }
    const engine = new AcpEngine(route, {
      name: 'Test ACP', kind: 'acp', modelScopedThoughtLevels, command: process.execPath,
    }, { findExecutable: path => path })
    engine.ensure = async () => peer
    t.after(() => engine.close())

    const adapter = new LocalAgentAdapter({
      rt: { warn: () => {} },
      findExecutable: path => path,
      spawnEngine: () => engine,
      record: () => undefined,
      saveRecord: () => {},
      presetFor: () => 'workspace-write',
      cwdFor: async () => cwd,
      probeCwd: () => cwd,
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    // Staying on the same model A with a model-only reply keeps model A's thought_level.
    const sameSession = await engine.open('same-model', { cwd, preset: undefined, model: 'model-a' })
    assert.equal(configOptionsOfTest(sameSession.configOptions, 'thought_level')?.currentValue, 'high', 'same-model partial reply preserves thought_level')

    // Switching from model A to tierless model B with a model-only reply must drop model A's thought_level.
    const session = await engine.open('switch-tierless', { cwd, preset: undefined, model: 'model-b' })
    assert.equal(configOptionsOfTest(session.configOptions, 'model')?.currentValue, 'model-b')
    assert.equal(configOptionsOfTest(session.configOptions, 'thought_level'), undefined, 'session config drops model A\'s thought_level')
    assert.equal(configOptionsOfTest(engine.listed.configOptions, 'thought_level'), undefined, 'shared catalog config drops model A\'s thought_level')
    assert.equal(engine.defaultEfforts.get('model-b'), undefined, 'open() does not record model A\'s effort onto model B')
    assert.equal(session.defaultEffort, undefined, 'tierless model B does not inherit model A\'s defaultEffort')

    const discovered = engine.discoveredModels(session)
    assert.equal(discovered.find(model => model.id === 'model-b')?.reasoning, undefined, 'discoveredModels publishes no reasoning tiers for tierless model B')
    if (!modelScopedThoughtLevels) {
      assert.deepEqual(discovered.find(model => model.id === 'model-a')?.reasoning?.efforts?.map(e => e.id), ['low', 'high'], 'model A keeps its own observed tiers')
    }

    adapter.recordDiscoveredModels(route, discovered, { cwd, liveModel: session.liveModel })
    if (modelScopedThoughtLevels) {
      const cached = await adapter.modelsInWorkspace(route, 'model-b', cwd)
      assert.equal(cached.find(model => model.id === 'model-b')?.reasoning, undefined, 'workspace cache stores no tiers for tierless model B')
    } else {
      const cached = await adapter.listModels(route)
      assert.equal(cached.find(model => model.id === 'model-b')?.reasoning, undefined, 'adapter model cache stores no tiers for tierless model B')
    }
  }
})

test('a model-only partial notice switching to a tierless model drops the old thought_level while keeping mode independent (#2564)', async t => {
  const cwd = process.cwd()
  const modelOptions = [
    { value: 'model-a', name: 'Model A' },
    { value: 'model-b', name: 'Model B' },
  ]
  const modelOf = currentValue => ({ id: 'model', category: 'model', name: 'Model', currentValue, options: modelOptions })
  const modeOf = currentValue => ({
    id: 'mode', category: 'mode', name: 'Mode', currentValue,
    options: [{ value: 'ask', name: 'Ask' }, { value: 'accept-edits', name: 'Accept edits' }],
  })
  const thoughtAt = currentValue => ({
    id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue,
    options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
  })

  for (const modelScopedThoughtLevels of [false, true]) {
    const engine = new AcpEngine(modelScopedThoughtLevels ? 'local-opencode' : 'local-test', {
      name: 'Test ACP', kind: 'acp', modelScopedThoughtLevels, command: process.execPath,
    }, { findExecutable: path => path })
    t.after(() => engine.close())
    const session = engine.createSession('target')
    session.acpSessionId = 'acp-notice'
    session.cwd = cwd
    session.configOptions = [modelOf('model-a'), thoughtAt('high'), modeOf('ask')]
    engine.sessions.set('target', session)
    engine.remember({ configOptions: [modelOf('model-a'), thoughtAt('high'), modeOf('ask')] })

    // Mode-only notice keeps model A and its thought_level intact.
    engine.onNotice('session/update', {
      sessionId: 'acp-notice',
      update: { sessionUpdate: 'config_option_update', configOptions: [modeOf('accept-edits')] },
    })
    assert.equal(configOptionsOfTest(session.configOptions, 'mode')?.currentValue, 'accept-edits')
    assert.equal(configOptionsOfTest(session.configOptions, 'thought_level')?.currentValue, 'high')

    // Same-model notice keeps model A's thought_level intact.
    engine.onNotice('session/update', {
      sessionId: 'acp-notice',
      update: { sessionUpdate: 'config_option_update', configOptions: [modelOf('model-a')] },
    })
    assert.equal(configOptionsOfTest(session.configOptions, 'thought_level')?.currentValue, 'high')
    // Drain the same-model event so the next read sees the tierless switch event.
    await session.next()

    // Model-only partial notice switching to tierless model B drops model A's thought_level
    // while keeping the updated mode.
    engine.onNotice('session/update', {
      sessionId: 'acp-notice',
      update: { sessionUpdate: 'config_option_update', configOptions: [modelOf('model-b')] },
    })
    assert.equal(configOptionsOfTest(session.configOptions, 'model')?.currentValue, 'model-b')
    assert.equal(configOptionsOfTest(session.configOptions, 'mode')?.currentValue, 'accept-edits', 'mode stays independent across model-only notices')
    assert.equal(configOptionsOfTest(session.configOptions, 'thought_level'), undefined, 'session config drops old thought_level on model-only notice')
    assert.equal(configOptionsOfTest(engine.listed.configOptions, 'thought_level'), undefined, 'shared catalog config drops old thought_level on model-only notice')

    const event = await session.next()
    assert.equal(event.type, 'models')
    assert.equal(event.models.find(model => model.id === 'model-b')?.reasoning, undefined, 'pushed models event carries no tiers for model B')
    const discovered = engine.discoveredModels(session)
    assert.equal(discovered.find(model => model.id === 'model-b')?.reasoning, undefined, 'discoveredModels carries no tiers for model B')
    if (!modelScopedThoughtLevels) {
      assert.deepEqual(discovered.find(model => model.id === 'model-a')?.reasoning?.efforts?.map(e => e.id), ['low', 'high'])
    }
  }
})

test('an in-flight reply with stale model and fresh thought_level never leaks old tiers onto a newer model (#2564)', async t => {
  const cwd = process.cwd()
  const modelOptions = [
    { value: 'model-a', name: 'Model A' },
    { value: 'model-b', name: 'Model B' },
    { value: 'model-c', name: 'Model C' },
  ]
  const modelOf = currentValue => ({ id: 'model', category: 'model', name: 'Model', currentValue, options: modelOptions })
  const modeOf = currentValue => ({
    id: 'mode', category: 'mode', name: 'Mode', currentValue,
    options: [{ value: 'ask', name: 'Ask' }, { value: 'accept-edits', name: 'Accept edits' }],
  })
  const thoughtAt = currentValue => ({
    id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue,
    options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
  })

  // Case 1: Model-only notice switches session to tierless model C while a reply for model A is in flight
  // (complete reply, partial model+thought reply, and thought-only reply).
  for (const replyKind of ['complete', 'partial-model-thought', 'partial-thought-only', 'unbumped-thought-gen']) {
    const engine = new AcpEngine('local-test', {
      name: 'Test ACP', kind: 'acp', command: process.execPath,
    }, { findExecutable: path => path })
    t.after(() => engine.close())
    const pending = deferred()
    let requests = 0
    const peer = {
      request: async (method) => {
        if (method === 'session/set_config_option') { requests += 1; return pending.promise }
        return {}
      },
    }
    engine.ensure = async () => peer
    const session = engine.createSession('target')
    session.acpSessionId = 'acp-inflight'
    session.cwd = cwd
    session.configOptions = [modelOf('model-a'), thoughtAt('low'), modeOf('ask')]
    engine.sessions.set('target', session)
    engine.remember({ configOptions: [modelOf('model-a'), thoughtAt('low'), modeOf('ask')] })

    const switching = engine.setOption(session, 'thought_level', 'high')
    await waitFor(() => requests === 1)

    if (replyKind === 'unbumped-thought-gen') {
      // Simulate a state where only `model` generation advanced (leaving `thought_level` generation fresh).
      session.configOptions = [modelOf('model-c'), modeOf('ask')]
      session.configGenerations.set('model', (session.configGenerations.get('model') ?? 0) + 1)
      engine.remember({ configOptions: [modelOf('model-c')] })
    } else {
      engine.onNotice('session/update', {
        sessionId: 'acp-inflight',
        update: { sessionUpdate: 'config_option_update', configOptions: [modelOf('model-c')] },
      })
    }

    const lateConfig = replyKind === 'complete'
      ? [modelOf('model-a'), thoughtAt('high'), modeOf('accept-edits')]
      : replyKind === 'partial-thought-only'
        ? [thoughtAt('high')]
        : [modelOf('model-a'), thoughtAt('high')]
    pending.resolve({ configOptions: lateConfig })
    const result = await switching

    assert.equal(configOptionsOfTest(session.configOptions, 'model')?.currentValue, 'model-c', `${replyKind}: session stays on model C`)
    assert.equal(configOptionsOfTest(session.configOptions, 'thought_level'), undefined, `${replyKind}: session config does not leak model A's thought_level onto model C`)
    assert.equal(configOptionsOfTest(result?.configOptions, 'thought_level'), undefined, `${replyKind}: returned reply does not leak model A's thought_level`)
    assert.equal(configOptionsOfTest(engine.listed.configOptions, 'thought_level'), undefined, `${replyKind}: shared catalog config does not leak model A's thought_level`)
    assert.equal(
      engine.discoveredModels(session).find(model => model.id === 'model-c')?.reasoning,
      undefined,
      `${replyKind}: discoveredModels publishes no tiers for tierless model C`,
    )
    if (replyKind === 'complete') {
      assert.equal(configOptionsOfTest(session.configOptions, 'mode')?.currentValue, 'accept-edits', 'fresh mode from complete reply still applies')
    }
  }

  // Case 2: An intervening partial thought_level notice for old model A must not backfill into
  // a complete model-switch reply for tierless model B via keptStale.
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP', kind: 'acp', command: process.execPath,
  }, { findExecutable: path => path })
  t.after(() => engine.close())
  const pendingSwitch = deferred()
  let switchCalls = 0
  engine.ensure = async () => ({
    request: async (method) => {
      if (method === 'session/set_config_option') { switchCalls += 1; return pendingSwitch.promise }
      return {}
    },
  })
  const session = engine.createSession('switch-thought-race')
  session.acpSessionId = 'acp-thought-race'
  session.cwd = cwd
  session.configOptions = [modelOf('model-a'), thoughtAt('low'), modeOf('ask')]
  engine.sessions.set('switch-thought-race', session)
  engine.remember({ configOptions: [modelOf('model-a'), thoughtAt('low'), modeOf('ask')] })

  const switchingB = engine.setOption(session, 'model', 'model-b')
  await waitFor(() => switchCalls === 1)
  engine.onNotice('session/update', {
    sessionId: 'acp-thought-race',
    update: { sessionUpdate: 'config_option_update', configOptions: [thoughtAt('high')] },
  })
  pendingSwitch.resolve({ configOptions: [modelOf('model-b'), modeOf('ask')] })
  const replyB = await switchingB

  assert.equal(configOptionsOfTest(session.configOptions, 'model')?.currentValue, 'model-b')
  assert.equal(configOptionsOfTest(session.configOptions, 'thought_level'), undefined, 'old model A thought_level notice must not backfill onto tierless model B')
  assert.equal(configOptionsOfTest(replyB?.configOptions, 'thought_level'), undefined)
  assert.equal(configOptionsOfTest(engine.listed.configOptions, 'thought_level'), undefined)
  assert.equal(engine.discoveredModels(session).find(model => model.id === 'model-b')?.reasoning, undefined)
})

test('a model-only notice confirming model B before the switch reply preserves B\'s thinking levels so the next prompt switches effort (#2564)', async t => {
  const cwd = process.cwd()
  const modelOptions = [
    { value: 'model-a', name: 'Model A' },
    { value: 'model-b', name: 'Model B' },
  ]
  const modelOf = currentValue => ({ id: 'model', category: 'model', name: 'Model', currentValue, options: modelOptions })
  const modeOf = currentValue => ({
    id: 'mode', category: 'mode', name: 'Mode', currentValue,
    options: [{ value: 'ask', name: 'Ask' }, { value: 'accept-edits', name: 'Accept edits' }],
  })
  const thoughtAt = currentValue => ({
    id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue,
    options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
  })

  for (const variant of ['complete-reply', 'partial-reply', 'prior-model-thought-then-model-notice']) {
    const engine = new AcpEngine('local-test', {
      name: 'Test ACP', kind: 'acp', command: process.execPath,
    }, { findExecutable: path => path })
    t.after(() => engine.close())
    const switchToB = deferred()
    let switchRequests = 0
    const peer = {
      request: async (method, params) => {
        if (method === 'session/new') {
          return { sessionId: `acp-${variant}`, configOptions: [modelOf('model-a'), thoughtAt('low'), modeOf('ask')] }
        }
        if (method === 'session/set_config_option' && params.configId === 'model') {
          switchRequests += 1
          return switchToB.promise
        }
        if (method === 'session/prompt') return { stopReason: 'end_turn' }
        return {}
      },
    }
    engine.ensure = async () => peer

    const opening = engine.open('target', { cwd, preset: undefined, model: 'model-b' })
    await waitFor(() => switchRequests === 1)

    if (variant === 'prior-model-thought-then-model-notice') {
      // An explicit thought_level notice for the old model A must not mark B's
      // reply thought_level stale after the model-only notice switches to B.
      engine.onNotice('session/update', {
        sessionId: `acp-${variant}`,
        update: { sessionUpdate: 'config_option_update', configOptions: [thoughtAt('high')] },
      })
    }
    // Model-only notice confirms the switch to model B without supplying B's thought_level.
    engine.onNotice('session/update', {
      sessionId: `acp-${variant}`,
      update: { sessionUpdate: 'config_option_update', configOptions: [modelOf('model-b')] },
    })

    const replyConfig = variant === 'partial-reply'
      ? [modelOf('model-b'), thoughtAt('high')]
      : [modelOf('model-b'), thoughtAt('high'), modeOf('ask')]
    switchToB.resolve({ configOptions: replyConfig })
    const session = await opening

    assert.equal(configOptionsOfTest(session.configOptions, 'model')?.currentValue, 'model-b', `${variant}: session selects model B`)
    assert.equal(configOptionsOfTest(session.configOptions, 'thought_level')?.currentValue, 'high', `${variant}: reply's thought_level for B is preserved`)
    assert.equal(session.defaultEffort, 'high', `${variant}: open() learns model B's High default`)

    const sent = []
    peer.request = async (method, params) => {
      if (method === 'session/set_config_option') {
        sent.push(params)
        return { configOptions: [modelOf('model-b'), thoughtAt(params.value), modeOf('ask')] }
      }
      if (method === 'session/prompt') return { stopReason: 'end_turn' }
      return {}
    }
    await engine.prompt(session, [{ type: 'text', text: 'hi' }], { effort: 'low' })
    assert.ok(
      sent.some(params => params.configId === 'thought_level' && params.value === 'low'),
      `${variant}: prompt requesting Low actually sends thought_level=low`,
    )
  }

  // Converse: when a newer notice explicitly updates thought_level FOR model B
  // before the switch reply arrives, that explicit notice still wins over the reply.
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP', kind: 'acp', command: process.execPath,
  }, { findExecutable: path => path })
  t.after(() => engine.close())
  const switchToB = deferred()
  let switchRequests = 0
  engine.ensure = async () => ({
    request: async (method, params) => {
      if (method === 'session/new') {
        return { sessionId: 'acp-explicit-b', configOptions: [modelOf('model-a'), thoughtAt('low'), modeOf('ask')] }
      }
      if (method === 'session/set_config_option' && params.configId === 'model') {
        switchRequests += 1
        return switchToB.promise
      }
      return {}
    },
  })
  const opening = engine.open('explicit-b', { cwd, preset: undefined, model: 'model-b' })
  await waitFor(() => switchRequests === 1)
  engine.onNotice('session/update', {
    sessionId: 'acp-explicit-b',
    update: { sessionUpdate: 'config_option_update', configOptions: [modelOf('model-b')] },
  })
  engine.onNotice('session/update', {
    sessionId: 'acp-explicit-b',
    update: { sessionUpdate: 'config_option_update', configOptions: [thoughtAt('low')] },
  })
  switchToB.resolve({ configOptions: [modelOf('model-b'), thoughtAt('high'), modeOf('ask')] })
  const session = await opening
  assert.equal(configOptionsOfTest(session.configOptions, 'thought_level')?.currentValue, 'low', 'explicit thought_level notice for B wins over the reply')
  assert.equal(session.defaultEffort, 'low')
})

test('a thinking-only reply from an older session never reverts newly discovered models in the shared catalog (#2564)', async t => {
  const cwd = process.cwd()
  const modelsAB = [
    { value: 'model-a', name: 'Model A' },
    { value: 'model-b', name: 'Model B' },
  ]
  const modelsABC = [
    ...modelsAB,
    { value: 'model-c', name: 'Model C' },
  ]
  const modelOf = (currentValue, options) => ({ id: 'model', category: 'model', name: 'Model', currentValue, options })
  const modeOf = currentValue => ({
    id: 'mode', category: 'mode', name: 'Mode', currentValue,
    options: [{ value: 'ask', name: 'Ask' }],
  })
  const thoughtAt = currentValue => ({
    id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue,
    options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
  })

  // Case 1: Session 2 discovers [A, B, C] while also on model A; session 1's
  // thinking-only reply keeps [A, B, C] and updates thought_level on shared config.
  // Case 2: Session 2 discovers [A, B, C] on tierless model C; session 1's
  // thinking-only reply keeps [A, B, C], does not attach model A's thought_level
  // onto model C in shared config, and still records model A's per-model efforts.
  for (const session2Model of ['model-a', 'model-c']) {
    const engine = new AcpEngine('local-test', {
      name: 'Test ACP', kind: 'acp', command: process.execPath,
    }, { findExecutable: path => path })
    t.after(() => engine.close())

    let newCount = 0
    const peer = {
      request: async (method, params) => {
        if (method === 'session/new') {
          newCount += 1
          if (newCount === 1) {
            return { sessionId: 'acp-s1', configOptions: [modelOf('model-a', modelsAB), thoughtAt('low'), modeOf('ask')] }
          }
          const s2Config = session2Model === 'model-a'
            ? [modelOf('model-a', modelsABC), thoughtAt('low'), modeOf('ask')]
            : [modelOf('model-c', modelsABC), modeOf('ask')]
          return { sessionId: 'acp-s2', configOptions: s2Config }
        }
        if (method === 'session/set_config_option' && params.configId === 'thought_level') {
          return { configOptions: [thoughtAt(params.value)] }
        }
        if (method === 'session/load') {
          return { sessionId: params.sessionId }
        }
        return {}
      },
    }
    engine.ensure = async () => peer

    const session1 = await engine.open('session-1', { cwd, preset: undefined, model: 'default' })
    await engine.open('session-2', { cwd, preset: undefined, model: 'default' })
    assert.deepEqual(
      configOptionsOfTest(engine.listed.configOptions, 'model')?.options?.map(entry => entry.value),
      ['model-a', 'model-b', 'model-c'],
      `${session2Model}: session 2 populates [A, B, C] in the shared catalog`,
    )

    // Session 1 changes thinking level and gets a thinking-only reply.
    await engine.setOption(session1, 'thought_level', 'high')

    assert.deepEqual(
      configOptionsOfTest(engine.listed.configOptions, 'model')?.options?.map(entry => entry.value),
      ['model-a', 'model-b', 'model-c'],
      `${session2Model}: thinking-only reply from session 1 does not revert shared model choices to [A, B]`,
    )
    assert.equal(
      configOptionsOfTest(engine.listed.configOptions, 'model')?.currentValue,
      session2Model,
      `${session2Model}: shared catalog keeps session 2's selected model`,
    )
    if (session2Model === 'model-a') {
      assert.equal(configOptionsOfTest(engine.listed.configOptions, 'thought_level')?.currentValue, 'high', 'matching contextual model updates shared thought_level')
    } else {
      assert.equal(configOptionsOfTest(engine.listed.configOptions, 'thought_level'), undefined, 'mismatched contextual model does not leak thought_level onto tierless model C')
      assert.deepEqual(
        engine.listed.models.find(entry => entry.modelId === 'model-a')?._meta?.reasoningEfforts?.map(effort => effort.id),
        ['low', 'high'],
        'mismatched contextual model still records per-model effort evidence for model A',
      )
    }

    // A thinking-only notice from session 1 must also keep [A, B, C] intact.
    engine.onNotice('session/update', {
      sessionId: 'acp-s1',
      update: { sessionUpdate: 'config_option_update', configOptions: [thoughtAt('low')] },
    })
    assert.deepEqual(
      configOptionsOfTest(engine.listed.configOptions, 'model')?.options?.map(entry => entry.value),
      ['model-a', 'model-b', 'model-c'],
      `${session2Model}: thinking-only notice from session 1 does not revert shared model choices to [A, B]`,
    )
    assert.equal(
      configOptionsOfTest(engine.listed.configOptions, 'model')?.currentValue,
      session2Model,
      `${session2Model}: thinking-only notice keeps session 2's selected model`,
    )
    if (session2Model === 'model-a') {
      assert.equal(configOptionsOfTest(engine.listed.configOptions, 'thought_level')?.currentValue, 'low')
    } else {
      assert.equal(configOptionsOfTest(engine.listed.configOptions, 'thought_level'), undefined)
    }

    // A subsequent config-less resume inherits the shared catalog and publishes [A, B, C].
    const resumed = await engine.open('session-resumed', { cwd, preset: undefined, model: 'default', resumeId: 'acp-resumed' })
    const discovered = engine.discoveredModels(resumed)
    assert.deepEqual(
      discovered.map(model => model.id),
      ['model-a', 'model-b', 'model-c'],
      `${session2Model}: config-less resume publishes [A, B, C] without losing C`,
    )
    assert.deepEqual(
      discovered.find(model => model.id === 'model-a')?.reasoning?.efforts?.map(effort => effort.id),
      ['low', 'high'],
      `${session2Model}: model A retains its reasoning efforts`,
    )
    if (session2Model === 'model-c') {
      assert.equal(discovered.find(model => model.id === 'model-c')?.reasoning, undefined, 'tierless model C remains tierless after resume')
    }
  }
})
