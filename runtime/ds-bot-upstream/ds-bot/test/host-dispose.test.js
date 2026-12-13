import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

// #1545: a model listing that a Bot's startup started can still be in flight when its
// host is disposed. It must then stop quietly: reading an injected service on the
// disposed context throws ("cannot get property "llm" without inject"), which used to
// surface as an unhandled rejection and fail whatever test happened to be running.
// The same code once seeded the test state with a Bot that already has a model.

const tick = ms => new Promise(resolve => setTimeout(resolve, ms))

function stateWithModel(model = 'deepseek/deepseek-v4-flash') {
  return {
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', sessionId: 'b1', name: 'Writer', role: 'Writer', instructions: '', createdAt: 1, model },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
}

async function startHost(t, { listDelayMs, model, llm } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-host-dispose-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(stateWithModel(model)))
  const root = new Context()
  t.after(async () => {
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  const fake = fakeContext()
  root.provide('events', fake.events)
  root.provide('tools', fake.tools)
  root.provide('systemPrompt', fake.systemPrompt)
  root.provide('connection', fake.connection)
  root.provide('llm', llm ?? {
    listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
    listModels: async () => { await tick(listDelayMs); return [{ id: 'deepseek-v4-flash' }] },
    resolveModelInfo: async () => ({}),
  })
  root.provide('workspaceRegistry', { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} })
  root.provide('sessionController', {
    create: async () => ({ sessionId: 's1' }),
    resolveAgent: async id => ({ agent: { session: { id, seq: 1 }, followup() {}, status: 'idle' } }),
    selectModel: async () => {},
    prompt: async () => {},
    page: async () => ({ records: [], hasMore: false }),
  })
  root.provide('sessionTitle', { rename: async () => {} })
  root.provide('sessions', { flush: async () => {} })
  let rt
  const fork = await root.plugin((sub) => { rt = createRuntime(sub, { home }) })
  return { root, fork, rt, home }
}

test('a model listing that outlives its host stops quietly instead of touching disposed services', async (t) => {
  const leaks = []
  const onRejection = error => leaks.push(error)
  process.on('unhandledRejection', onRejection)
  t.after(() => process.off('unhandledRejection', onRejection))

  const { root, rt } = await startHost(t, { listDelayMs: 80 })
  // Bootstrap starts a model sync in the background; its listing is still in flight.
  const reply = await rt.channelCall('state', {})
  assert.equal(reply.ok, true, JSON.stringify(reply))
  await root.fiber.dispose()
  // Let the in-flight listing finish after the host is gone.
  await tick(250)
  assert.deepEqual(leaks.map(error => error?.message ?? String(error)), [])
})

test('a Bot created with a model does not greet through a disposed host', async (t) => {
  const leaks = []
  const onRejection = error => leaks.push(error)
  process.on('unhandledRejection', onRejection)
  t.after(() => process.off('unhandledRejection', onRejection))

  const { root, rt } = await startHost(t, { listDelayMs: 300 })
  // A Bot made from inside the running host starts waiting for its model; the listing
  // is still in flight when the host goes away.
  const bot = await rt.createBot({ name: 'Coder', role: 'Engineer', instructions: '', model: 'deepseek/deepseek-v4-flash' })
  assert.equal(bot.model, 'deepseek/deepseek-v4-flash')
  const warnings = []
  rt.warn = (...args) => { warnings.push(args.join(' ')) }
  await root.fiber.dispose()
  await tick(600)
  assert.deepEqual(leaks.map(error => error?.message ?? String(error)), [])
  // The work that outlives the host stops instead of reaching for a service that is gone.
  assert.deepEqual(warnings.filter(line => line.includes('without inject')), [])
})

test('a model catalog asked for after the host is gone returns its last answer', async (t) => {
  const { root, rt } = await startHost(t, { listDelayMs: 1 })
  await rt.channelCall('state', {})
  await root.fiber.dispose()
  // Fresh would list providers again; a disposed host reads no service for it.
  await assert.doesNotReject(() => rt.catalog({ fresh: true }))
})


test('unloading only DS Bot stops its model work while the parent LLM stays available', async (t) => {
  const { root, fork, rt } = await startHost(t, { listDelayMs: 80 })
  await rt.channelCall('state', {})
  await fork.dispose()
  assert.ok(root.get('llm'), 'the parent service is still live')
  assert.equal(rt.hostClosing(), true)
  await assert.doesNotReject(() => rt.catalog({ fresh: true }))
})

const LOCAL_PROVIDER = 'local-acp-synthetic'
const LOCAL_REF = `${LOCAL_PROVIDER}/named`
const listedReasoning = id => ({ efforts: [{ id, name: id }] })

async function startCatalogHost(t) {
  const reads = []
  const starts = [Promise.withResolvers(), Promise.withResolvers()]
  const llm = {
    listProviders: () => [{ id: LOCAL_PROVIDER }],
    listModels: async () => [{ id: 'named' }],
    resolveModelInfo: async () => {
      const read = Promise.withResolvers()
      reads.push(read)
      starts[reads.length - 1]?.resolve()
      return read.promise
    },
  }
  const host = await startHost(t, { llm, model: LOCAL_REF })
  host.rt.isLocalAgentRef = ref => ref.startsWith(`${LOCAL_PROVIDER}/`)
  host.rt.isLocalAgentAvailable = () => true
  t.after(() => { for (const read of reads) read.resolve({}) })
  return { ...host, reads, started: index => givenTime(starts[index].promise) }
}

async function givenTime(promise) {
  const timeout = Promise.withResolvers()
  const timer = setTimeout(() => timeout.reject(new Error('state waited for the local model probe')), 750)
  try {
    return await Promise.race([promise, timeout.promise])
  } finally {
    clearTimeout(timer)
  }
}

test('cold state serves listed models while one local probe warms the reasoning cache', async t => {
  const { rt, reads, started } = await startCatalogHost(t)
  const cold = () => rt.channelCall('state', {})
  const [first, second] = await givenTime(Promise.all([cold(), cold()]))
  for (const reply of [first, second]) {
    assert.equal(reply.ok, true, JSON.stringify(reply))
    assert.equal(reply.value.models.find(entry => entry.ref === LOCAL_REF)?.ref, LOCAL_REF)
    assert.equal(reply.value.models.find(entry => entry.ref === LOCAL_REF).reasoning, undefined)
  }
  assert.equal(rt.isUsable(LOCAL_REF), true)
  await started(0)
  assert.equal(reads.length, 1)
  const during = await givenTime(cold())
  assert.equal(during.value.modelsKey, first.value.modelsKey)
  const known = { since: during.value.revision, models: during.value.modelsKey }
  assert.equal(reads.length, 1)

  const reasoning = listedReasoning('high')
  reads[0].resolve({ reasoning })
  await rt.catalog()
  const warm = await rt.channelCall('state', known)
  assert.equal(warm.value.revision, known.since)
  assert.notEqual(warm.value.modelsKey, known.models)
  assert.deepEqual(warm.value.models.find(entry => entry.ref === LOCAL_REF).reasoning, reasoning)
  assert.deepEqual((await rt.channelCall('efforts', { ref: LOCAL_REF })).value, reasoning)

  const toolsList = await rt.catalog({ fresh: true, localReasoning: false })
  assert.equal(toolsList.find(entry => entry.ref === LOCAL_REF).reasoning, undefined)
  assert.deepEqual(rt.cachedCatalog().find(entry => entry.ref === LOCAL_REF).reasoning, reasoning)
  assert.equal((await rt.channelCall('models', {})).value.modelsKey, warm.value.modelsKey)
  assert.equal(reads.length, 1)
})

test('dropping a catalog allows a new state warmup without keeping the old reasoning', async t => {
  const { rt, reads, started } = await startCatalogHost(t)
  assert.equal((await givenTime(rt.channelCall('state', {}))).ok, true)
  await started(0)
  assert.equal(reads.length, 1)
  const oldCatalog = rt.catalog()
  rt.dropCatalog()
  assert.equal((await givenTime(rt.channelCall('state', {}))).ok, true)
  await started(1)
  assert.equal(reads.length, 2)

  reads[0].resolve({ reasoning: listedReasoning('obsolete') })
  await oldCatalog
  assert.equal(rt.cachedCatalog().find(entry => entry.ref === LOCAL_REF).reasoning, undefined)
  const reasoning = listedReasoning('current')
  reads[1].resolve({ reasoning })
  await rt.catalog()
  assert.deepEqual(rt.cachedCatalog().find(entry => entry.ref === LOCAL_REF).reasoning, reasoning)
})

test('a pending cold state warmup cannot publish after the host is disposed', async t => {
  const { root, rt, reads, started } = await startCatalogHost(t)
  assert.equal((await givenTime(rt.channelCall('state', {}))).ok, true)
  await started(0)
  assert.equal(reads.length, 1)
  const pendingCatalog = rt.catalog()
  await root.fiber.dispose()
  reads[0].resolve({ reasoning: listedReasoning('obsolete') })
  await pendingCatalog
  assert.equal(rt.cachedCatalog().find(entry => entry.ref === LOCAL_REF)?.reasoning, undefined)
})
