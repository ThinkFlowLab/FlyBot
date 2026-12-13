import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install as installSessionPool } from '../src/host/session-pool.js'
import { fakeContext } from './fake-ctx.js'

function poolHarness({ observation, agent, loader, selectionFor } = {}) {
  const scopedListeners = []
  const resumeCalls = []
  const defaultSelection = { provider: 'default-provider', model: 'default-model', reasoningEffort: 'low' }
  const agents = {
    get: () => undefined,
    list: () => [],
    create: async () => { throw new Error('not exercised') },
    requireFactory: () => {},
    async resume(request) {
      resumeCalls.push(request)
      const agentCtx = {
        on(event, listener, options) {
          scopedListeners.push({ event, listener, options })
          return () => {}
        },
      }
      await request.setup?.(agentCtx, agent)
      return { agent, dispose: async () => {} }
    },
  }
  const sessionController = {
    agents: selectionFor === undefined ? {} : { selectionFor },
    prompt: async () => {},
    selectModel: async () => {},
    updateQueue: async () => {},
    rename: async () => {},
    async *follow() {},
  }
  const services = {
    agents,
    sessionController,
    sessionQuery: {
      async observeSession() {
        return {
          header: { id: 's1', cwd: '/tmp/team' },
          projections: { values: observation?.projections ?? {} },
          events: observation?.events ?? [],
          [Symbol.dispose]() {},
        }
      },
    },
    agentDefaultModel: { currentSelection: () => ({ ...defaultSelection }) },
    sessions: { get: () => undefined, list: () => [] },
    workspaceRegistry: { archivedSessionIds: [], get: () => undefined, list: () => [] },
    ...(loader === undefined ? {} : { loader }),
  }
  const ctx = fakeContext({ services })
  ctx.sessionController = sessionController
  const rt = {
    ctx,
    state: { bots: {}, rooms: {} },
    chatOwners: new Map(),
    groupOwners: new Map(),
    taskOwners: new Map(),
    pastOwners: new Map(),
    config: { idleUnloadMs: false },
    warn: () => {},
  }
  installSessionPool(rt)
  return { rt, resumeCalls, scopedListeners }
}

function legacyAgent() {
  return {
    id: 's1',
    session: {
      id: 's1',
      header: { id: 's1', cwd: '/tmp/team' },
      requestHeader: () => ({ config: { provider: 'deepseek', model: 'v4-pro' } }),
    },
    status: 'idle',
    inbox: { nextStep: [], nextTurn: [] },
  }
}

test('legacy resume carries the recorded session model in initial options without installing the modern pre-step hook', async () => {
  const { rt, resumeCalls, scopedListeners } = poolHarness({
    agent: legacyAgent(),
    observation: {
      projections: {
        modelSelection: { next: { provider: 'deepseek', model: 'v4-pro', reasoningEffort: 'high' } },
      },
    },
  })

  await rt.resolveAgent('s1')

  assert.equal(resumeCalls.length, 1)
  assert.equal(resumeCalls[0].agentOptions.provider, 'deepseek')
  assert.equal(resumeCalls[0].agentOptions.model, 'v4-pro')
  assert.equal(resumeCalls[0].agentOptions.reasoningEffort, 'high')
  assert.equal(scopedListeners.some(entry => entry.event === 'agent/pre-step'), false)
})

test('legacy resume delegates mutable selection installation to the SessionController agent owner', async () => {
  const agent = legacyAgent()
  const selected = []
  const { rt, scopedListeners } = poolHarness({
    agent,
    observation: {},
    selectionFor: (target) => {
      selected.push(target)
      return { current: undefined, assembled: undefined }
    },
  })

  await rt.resolveAgent('s1')

  assert.deepEqual(selected, [agent])
  assert.equal(scopedListeners.some(entry => entry.event === 'agent/pre-step'), false, 'the owner installs its own scoped hook')
})

test('legacy resume reconstructs the session model from the latest request header when projections are unavailable', async () => {
  const { rt, resumeCalls } = poolHarness({
    agent: legacyAgent(),
    observation: {
      events: [
        { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'v4-flash', reasoningEffort: 'medium' }, adapterDefaults: {} } } },
      ],
    },
  })

  await rt.resolveAgent('s1')

  assert.equal(resumeCalls[0].agentOptions.provider, 'deepseek')
  assert.equal(resumeCalls[0].agentOptions.model, 'v4-flash')
  assert.equal(resumeCalls[0].agentOptions.reasoningEffort, 'medium')
})

test('the fallback modern model-selection notice tolerates a legacy pre-step payload without modelSelection', async () => {
  const agent = {
    ...legacyAgent(),
    model: { current: () => undefined, select: () => {} },
  }
  const { rt, scopedListeners } = poolHarness({
    agent,
    observation: {},
    loader: { import: async () => ({}) },
  })

  await rt.resolveAgent('s1')
  const hook = scopedListeners.find(entry => entry.event === 'agent/pre-step')
  assert.ok(hook, 'modern-capable loop still receives the fallback notice hook')

  const messages = [{ role: 'user', content: [{ type: 'text', text: 'continue' }] }]
  const decision = await hook.listener(
    { agent, messages, step: 2, signal: AbortSignal.timeout(1000) },
    async () => ({ kind: 'enter', messages }),
  )
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.messages.length, 1, 'no model-switch notice is invented when the host contract has no captured selection')
})

test('a two-argument legacy installModelSelection is never invoked without its selection reference', async () => {
  const agent = {
    ...legacyAgent(),
    model: { current: () => undefined, select: () => {} },
  }
  let calls = 0
  const legacyInstall = (agentCtx, selection) => {
    void agentCtx
    void selection
    calls += 1
    return () => {}
  }
  const { rt, scopedListeners } = poolHarness({
    agent,
    observation: {},
    loader: {
      import: async () => ({ installModelSelection: legacyInstall }),
      unwrapExports: value => value,
    },
  })

  await rt.resolveAgent('s1')

  assert.equal(calls, 0)
  assert.equal(scopedListeners.some(entry => entry.event === 'agent/pre-step'), false)
})
