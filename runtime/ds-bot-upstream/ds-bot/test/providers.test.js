import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime, createUserMessage } from '@deepseek-ai/dsh-llm'
import * as PiAiPlugin from '@deepseek-ai/dsh-llm-pi-ai'
import { Config as PiAiConfig } from '@deepseek-ai/dsh-llm-pi-ai'
import { install as installModels } from '../src/host/models.js'
import { builtinPresets } from '../src/host/provider-presets.js'
import { checkKey, install, keyRefFor } from '../src/host/providers.js'

// A DSH with the official DeepSeek route, an account route, and the pi-ai adapter: its
// directory offers catalog providers, and its settings take path writes the way DSH's
// do, under a revision. Routes come and go with the pi-ai section.
function dsh({ keys = {}, readOnly = [], user = {}, base = {}, catalog = { anthropic: ['claude-a', 'claude-b'], moonshotai: ['kimi-k3'] }, resolveModelInfo } = {}) {
  const store = { ...keys }
  const writes = []
  const listeners = new Map()
  let revision = 0
  let pi = { user: structuredClone(user), base: structuredClone(base) }
  const piValue = () => ({ providers: { ...pi.base.providers, ...pi.user.providers } })
  const routes = () => Object.keys(piValue().providers)
  const services = {
    settings: {
      describe: () => [
        { ns: 'llm-deepseek', revision: 0, value: { apiKeyEnv: 'DEEPSEEK_API_KEY' }, user: {}, base: { apiKeyEnv: 'DEEPSEEK_API_KEY' } },
        { ns: 'llm-deepseek-account', revision: 0, value: {}, user: {}, base: {} },
        { ns: 'llm-pi-ai', revision, value: piValue(), user: structuredClone(pi.user), base: structuredClone(pi.base) },
      ],
      mutate: async (ns, ops, expected) => {
        if (expected !== revision) throw new Error(`settings namespace "${ns}" changed since it was read`)
        const next = structuredClone(pi.user)
        for (const op of ops) {
          const parent = op.path.slice(0, -1).reduce((value, key) => (value[key] ??= {}), next)
          if (op.op === 'set') parent[op.path.at(-1)] = op.value
          else delete parent[op.path.at(-1)]
        }
        for (const [id, profile] of Object.entries(next.providers ?? {})) {
          if (!(id in catalog) && !(profile.models?.length > 0)) throw new Error(`llm-pi-ai: provider "${id}" resolves no models`)
        }
        writes.push([ns, ops])
        pi = { ...pi, user: next }
        revision += 1
      },
    },
    credentials: {
      describe: async ref => ({ configured: ref in store, writable: !readOnly.includes(ref) }),
      set: async (ref, value) => { writes.push(['set', ref]); store[ref] = value },
      unset: async (ref) => { writes.push(['unset', ref]); delete store[ref] },
    },
  }
  const discovered = []
  const ctx = {
    on(name, listener) { listeners.set(name, listener); return () => listeners.delete(name) },
    get: name => services[name],
    llm: {
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }, { id: 'deepseek-account', name: 'DeepSeek Account' }, ...routes().map(id => ({ id, name: piValue().providers[id].displayName ?? id }))],
      listModels: async (id) => {
        if (id === 'deepseek-official') return [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }]
        if (id === 'deepseek-account') return []
        const profile = piValue().providers[id]
        return profile.models ?? (catalog[id] ?? []).map(model => ({ id: model }))
      },
      listConfigurableProviders: () => [
        { provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: 'llm-deepseek', settingsPath: [] },
        { provider: 'deepseek-account', displayName: 'DeepSeek Account', settingsNs: 'llm-deepseek-account', settingsPath: [] },
        ...Object.keys(catalog).map(id => ({ provider: id, displayName: id, settingsNs: 'llm-pi-ai', settingsPath: ['providers', id], declared: false })),
        ...routes().filter(id => !(id in catalog)).map(id => ({ provider: id, displayName: piValue().providers[id].displayName ?? id, settingsNs: 'llm-pi-ai', settingsPath: ['providers', id], declared: true })),
      ],
      discoverModels: async (ns, request) => { discovered.push([ns, request]); return request?.provider && catalog[request.provider] ? catalog[request.provider].map(id => ({ id, name: id, contextWindow: 200000, inputModalities: ['text', 'image'] })) : [{ id: 'relay-1', name: 'Relay One', contextWindow: 128000, inputModalities: ['text'] }, { id: 'relay-2' }] },
      ...(resolveModelInfo ? { resolveModelInfo } : {}),
    },
  }
  const rt = { ctx, state: { bots: {} } }
  installModels(rt)
  install(rt)
  return { rt, store, writes, listeners, discovered }
}

const needing = async rt => (await rt.catalog({ fresh: true })).filter(entry => entry.needsKey).map(entry => entry.provider)
const row = (view, id) => view.providers.find(provider => provider.id === id)

test('models of a provider whose API key is set nowhere need the key', async () => {
  const user = { providers: { moonshotai: { apiKeyEnv: 'MOONSHOTAI_API_KEY' }, bedrock: {} } }
  const catalog = { moonshotai: ['kimi-k3'], bedrock: ['nova'] }
  assert.deepEqual(await needing(dsh({ user, catalog }).rt), ['deepseek-official', 'moonshotai'])
  assert.deepEqual(await needing(dsh({ user, catalog, keys: { DEEPSEEK_API_KEY: 'k' } }).rt), ['moonshotai'])
  // A route without a key reference authenticates some other way.
  assert.ok((await dsh({ user, catalog }).rt.catalog()).some(entry => entry.provider === 'bedrock' && !entry.needsKey))
})

test('without DSH settings or credentials no model needs a key, and there is no Models page', async () => {
  const { rt } = dsh()
  rt.ctx.get = () => undefined
  assert.deepEqual(await needing(rt), [])
  assert.deepEqual(await rt.providersView(), { available: false })
})

test('the page lists the providers set up and the ones DSH can add', async () => {
  const { rt } = dsh({ keys: { DEEPSEEK_API_KEY: 'k' }, user: { providers: { moonshotai: { apiKeyEnv: 'MOONSHOTAI_API_KEY' } } } })
  const view = await rt.providersView()
  assert.deepEqual(view.providers.map(provider => [provider.id, provider.key, provider.removable, provider.models.length]), [
    ['deepseek-official', { configured: true, writable: true }, false, 1],
    ['moonshotai', { configured: false, writable: true }, true, 1],
  ])
  // The account route has no key and no models before a sign-in.
  assert.equal(row(view, 'deepseek-account'), undefined)
  const anthropic = view.addable.find(entry => entry.id === 'anthropic')
  assert.deepEqual({ id: anthropic?.id, name: anthropic?.name, billing: anthropic?.billing, region: anthropic?.region }, { id: 'anthropic', name: 'Anthropic', billing: 'api', region: 'global' })
  const modelgo = view.addable.find(entry => entry.id === 'modelgo')
  assert.equal(modelgo?.name, 'ModelGo')
  assert.equal(modelgo?.preset, true)
  assert.equal(modelgo?.sponsored, true)
  assert.equal(typeof modelgo?.popular, 'number')
  for (const presetId of ['stepfun', 'stepfun-cn', 'stepfun-plan', 'stepfun-plan-cn', 'minimax-token-plan', 'minimax-token-plan-cn', 'zai-api', 'zai-api-cn', 'kimi-coding-global', 'qwen', 'qwen-cn', 'volcengine-cn', 'volcengine-coding-cn', 'byteplus', 'byteplus-coding', 'siliconflow', 'siliconflow-cn']) {
    assert.ok(view.addable.some(entry => entry.id === presetId && entry.preset === true), `expected preset ${presetId} in addable`)
  }
  assert.deepEqual(view.protocols, ['openai-completions', 'openai-responses', 'anthropic-messages'])
})

test('a saved API key goes to the provider\'s reference and frees its models', async () => {
  const { rt, store, writes } = dsh()
  await rt.setProviderKey('deepseek-official', '  sk-test  ')
  assert.deepEqual(writes, [['set', 'DEEPSEEK_API_KEY']])
  assert.equal(store.DEEPSEEK_API_KEY, 'sk-test')
  assert.deepEqual(await needing(rt), [])
  await rt.clearProviderKey('deepseek-official')
  assert.equal('DEEPSEEK_API_KEY' in store, false)
  await assert.rejects(rt.setProviderKey('deepseek-account', 'sk-test'), /deepseek-account takes no API key here/)
})

test('a key set outside DS Bot is not overwritten or removed', async () => {
  const { rt, writes } = dsh({ keys: { DEEPSEEK_API_KEY: 'k' }, readOnly: ['DEEPSEEK_API_KEY'] })
  await assert.rejects(rt.setProviderKey('deepseek-official', 'sk-test'), /set outside DS Bot/)
  await assert.rejects(rt.clearProviderKey('deepseek-official'), /set outside DS Bot/)
  assert.deepEqual(writes, [])
  assert.deepEqual(row(await rt.providersView(), 'deepseek-official').key, { configured: true, writable: false })
})

test('a provider from DSH\'s list goes in with the key DSH\'s own page would name', async () => {
  const { rt, store, writes } = dsh()
  const view = await rt.addProvider({ provider: 'moonshotai', key: 'sk-kimi' })
  assert.deepEqual(writes, [['llm-pi-ai', [{ op: 'set', path: ['providers', 'moonshotai'], value: { apiKeyEnv: 'MOONSHOTAI_API_KEY' } }]], ['set', 'MOONSHOTAI_API_KEY']])
  assert.equal(store.MOONSHOTAI_API_KEY, 'sk-kimi')
  assert.deepEqual(row(view, 'moonshotai').models.map(model => model.ref), ['moonshotai/kimi-k3'])
  assert.equal(view.addable.some(entry => entry.id === 'moonshotai'), false)
  await assert.rejects(rt.addProvider({ provider: 'moonshotai', key: 'sk-kimi' }), /moonshotai is already set up/)
  await assert.rejects(rt.addProvider({ provider: 'deepseek-official' }), /already set up/)
  await assert.rejects(rt.addProvider({ provider: 'nowhere' }), /DSH offers no provider nowhere/)
})

test('a blank key keeps a key that is already there, else leaves the route without one', async () => {
  const { rt, writes } = dsh({ keys: { ANTHROPIC_API_KEY: 'k' } })
  await rt.addProvider({ provider: 'anthropic', key: '' })
  await rt.addProvider({ provider: 'moonshotai' })
  assert.deepEqual(writes.map(([, ops]) => ops[0].value), [{ apiKeyEnv: 'ANTHROPIC_API_KEY' }, {}])
})

test('a custom API goes in with its endpoint, protocol, compatibility switches and the models picked', async () => {
  const { rt, store, writes } = dsh()
  await rt.addProvider({
    custom: true, provider: 'relay', name: ' My relay ', api: 'openai-completions', baseURL: ' https://relay.example/v1 ', key: 'sk-relay',
    models: [{ id: 'relay-1', name: 'Relay One', contextWindow: 128000, inputModalities: ['text'] }, 'relay-2'],
  })
  assert.deepEqual(writes[0], ['llm-pi-ai', [{ op: 'set', path: ['providers', 'relay'], value: {
    displayName: 'My relay', api: 'openai-completions', baseURL: 'https://relay.example/v1', apiKeyEnv: 'RELAY_API_KEY',
    compat: { supportsDeveloperRole: false, supportsStore: false, maxTokensField: 'max_tokens', requiresReasoningContentOnAssistantMessages: true },
    models: [{ id: 'relay-1', name: 'Relay One', contextWindow: 128000, input: ['text'] }, { id: 'relay-2' }],
  } }]])
  assert.equal(store.RELAY_API_KEY, 'sk-relay')
  const view = await rt.providersView()
  assert.deepEqual([row(view, 'relay').name, row(view, 'relay').custom, row(view, 'relay').removable], ['My relay', true, true])
  // OpenAI Responses takes supportsDeveloperRole alone; Anthropic Messages takes no OpenAI compat switch.
  await rt.addProvider({ custom: true, provider: 'resp-gw', api: 'openai-responses', baseURL: 'https://resp.example/v1', models: ['m'] })
  assert.deepEqual(writes.at(-1)[1][0].value.compat, { supportsDeveloperRole: false })
  await rt.addProvider({ custom: true, provider: 'anth-gw', api: 'anthropic-messages', baseURL: 'https://anth.example', models: ['m'] })
  assert.equal(writes.at(-1)[1][0].value.compat, undefined)
})

test('when DSH advertises google-generative-ai in llm-pi-ai schema, Gemini custom routes and discovery are admitted without OpenAI compat switches', async () => {
  const { rt, writes, discovered } = dsh()
  const origDescribe = rt.ctx.get('settings').describe
  // Start from the real Schemastery JSON shape that settings.describe() produces, and
  // ensure google-generative-ai is present in the api union (0.2.2-rc.1 lacks it; rc.2 ships it).
  const realJson = PiAiConfig.toJSON()
  const refs = structuredClone(realJson.refs)
  const apiUnion = Object.values(refs).find(node => node?.type === 'union' && Array.isArray(node.list) && node.list.some(id => refs[String(id)]?.value === 'openai-completions'))
  assert.ok(apiUnion, 'found the api union in real PiAiConfig.toJSON()')
  if (!apiUnion.list.some(id => refs[String(id)]?.value === 'google-generative-ai')) {
    refs.geminiConst = { type: 'const', meta: {}, value: 'google-generative-ai' }
    apiUnion.list.push('geminiConst')
  }
  const geminiSchema = { uid: realJson.uid, refs }
  rt.ctx.get('settings').describe = () => origDescribe().map(section => (section.ns === 'llm-pi-ai' ? { ...section, schema: geminiSchema } : section))
  const view = await rt.providersView()
  assert.deepEqual(view.protocols, ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'])
  await rt.discoverModels({ baseURL: 'https://generativelanguage.googleapis.com/v1beta', api: 'google-generative-ai', key: 'sk-gem' })
  assert.deepEqual(discovered.at(-1), ['llm-pi-ai', { baseURL: 'https://generativelanguage.googleapis.com/v1beta', api: 'google-generative-ai', apiKey: 'sk-gem' }])
  await rt.addProvider({ custom: true, provider: 'gemini-gw', api: 'google-generative-ai', baseURL: 'https://generativelanguage.googleapis.com/v1beta', models: ['gemini-2.5-pro'] })
  assert.equal(writes.at(-1)[1][0].value.api, 'google-generative-ai')
  assert.equal(writes.at(-1)[1][0].value.compat, undefined)
})

test('existing custom routes and custom-endpoint catalog routes backfill missing compatibility switches without overwriting explicit ones', async () => {
  const user = {
    providers: {
      moonshotai: { apiKeyEnv: 'MOONSHOTAI_API_KEY' },
      openai: { apiKeyEnv: 'OPENAI_API_KEY', baseURL: 'https://gateway.example/v1', models: [{ id: 'k3.1-pro' }] },
      relay: { api: 'openai-completions', baseURL: 'https://gateway.example/v1', compat: { supportsStore: true }, models: [{ id: 'k3.1-pro' }] },
    },
  }
  const { rt, writes } = dsh({ user, catalog: { moonshotai: ['kimi-k3'], openai: ['gpt-5'] } })
  await rt.providersView()
  assert.deepEqual(writes, [['llm-pi-ai', [
    { op: 'set', path: ['providers', 'openai', 'compat'], value: { supportsDeveloperRole: false } },
    { op: 'set', path: ['providers', 'relay', 'compat'], value: { supportsDeveloperRole: false, supportsStore: true, maxTokensField: 'max_tokens', requiresReasoningContentOnAssistantMessages: true } },
  ]]])
  // A second read sees every switch in place and writes nothing again.
  writes.length = 0
  await rt.providersView()
  assert.deepEqual(writes, [])
})

test('a custom gateway model whose id matches a built-in catalog model inherits its context window and image support when the endpoint omits them', async () => {
  const { rt, writes } = dsh({ catalog: { 'kimi-coding': ['k3.1-pro'] } })
  const origList = rt.ctx.llm.listConfigurableProviders
  rt.ctx.llm.listConfigurableProviders = () => origList().map(entry => (entry.provider === 'kimi-coding' ? { ...entry, defaultBaseURL: 'https://api.kimi.com/coding/v1' } : entry))
  rt.ctx.llm.discoverModels = async (_ns, request) => {
    if (request.provider === 'kimi-coding') {
      return [{ id: 'k3.1-pro', name: 'Kimi K3.1 Pro', contextWindow: 1048576, maxTokens: 131072, inputModalities: ['text', 'image'] }]
    }
    return [{ id: 'k3.1-pro', name: 'k3.1-pro' }, { id: 'custom-only', name: 'custom-only' }]
  }
  const discovered = await rt.discoverModels({ baseURL: 'https://gateway.example/v1', api: 'openai-completions', key: 'sk-gw' })
  assert.deepEqual(discovered, [
    { id: 'k3.1-pro', name: 'k3.1-pro', contextWindow: 1048576, inputModalities: ['text', 'image'] },
    { id: 'custom-only', name: 'custom-only' },
  ])
  await rt.addProvider({ custom: true, provider: 'my-gateway', api: 'openai-completions', baseURL: 'https://gateway.example/v1', models: ['moonshotai/k3.1-pro'] })
  assert.deepEqual(writes[0][1][0].value.models, [
    { id: 'moonshotai/k3.1-pro', contextWindow: 1048576, input: ['text', 'image'] },
  ])
  // Verify the written profile against the real dsh-llm-pi-ai schema.
  const validated = PiAiConfig({ providers: { 'my-gateway': writes[0][1][0].value } }).providers.get()['my-gateway']
  assert.equal(validated.models[0].id, 'moonshotai/k3.1-pro')
  assert.equal(validated.models[0].contextWindow, 1048576)
  assert.deepEqual(validated.models[0].input, ['text', 'image'])
  assert.equal(validated.compat.supportsDeveloperRole, false)
  assert.equal(validated.compat.supportsStore, false)
  assert.equal(validated.compat.maxTokensField, 'max_tokens')
  assert.equal(validated.compat.requiresReasoningContentOnAssistantMessages, true)
})

test('a custom API is refused before anything is written when it cannot serve', async () => {
  const { rt, writes } = dsh()
  const custom = { custom: true, provider: 'relay', api: 'openai-completions', baseURL: 'https://relay.example/v1', models: ['m'] }
  await assert.rejects(rt.addProvider({ ...custom, provider: 'My Relay' }), /lowercase letters, digits and dashes/)
  await assert.rejects(rt.addProvider({ ...custom, provider: 'anthropic' }), /DSH already offers anthropic/)
  await assert.rejects(rt.addProvider({ ...custom, api: 'grpc' }), /protocol must be one of/)
  await assert.rejects(rt.addProvider({ ...custom, baseURL: 'relay.example' }), /http or https/)
  await assert.rejects(rt.addProvider({ ...custom, baseURL: 'ftp://relay.example' }), /http or https/)
  await assert.rejects(rt.addProvider({ ...custom, models: [] }), /at least one model/)
  await assert.rejects(rt.addProvider({ ...custom, models: ['m', ' m '] }), /same id/)
  await assert.rejects(rt.addProvider({ ...custom, key: 'KEY=sk' }), /NAME=value/)
  assert.deepEqual(writes, [])
})

test('fetching models asks DSH about the endpoint, with the typed key for that question only', async () => {
  const { rt, discovered, store } = dsh()
  const models = await rt.discoverModels({ baseURL: 'https://relay.example/v1', api: 'openai-completions', key: 'sk-relay' })
  assert.deepEqual(discovered, [['llm-pi-ai', { baseURL: 'https://relay.example/v1', api: 'openai-completions', apiKey: 'sk-relay' }]])
  assert.deepEqual(models, [{ id: 'relay-1', name: 'Relay One', contextWindow: 128000, inputModalities: ['text'] }, { id: 'relay-2' }])
  assert.deepEqual(store, {})
  // A provider DSH ships is answered from its own catalog.
  await rt.discoverModels({ provider: 'anthropic' })
  assert.deepEqual(discovered.at(-1), ['llm-pi-ai', { provider: 'anthropic' }])
})

test('removing a provider takes its key along unless another provider names it', async () => {
  const user = { providers: { moonshotai: { apiKeyEnv: 'MOONSHOTAI_API_KEY' }, kimi: { apiKeyEnv: 'MOONSHOTAI_API_KEY', api: 'openai-completions', baseURL: 'https://k.example/v1', models: [{ id: 'k' }] }, relay: { apiKeyEnv: 'RELAY_API_KEY', api: 'openai-completions', baseURL: 'https://r.example/v1', models: [{ id: 'r' }] } } }
  const { rt, store } = dsh({ user, keys: { MOONSHOTAI_API_KEY: 'a', RELAY_API_KEY: 'b' } })
  await rt.removeProvider('moonshotai')
  assert.equal(store.MOONSHOTAI_API_KEY, 'a')
  const view = await rt.removeProvider('relay')
  assert.equal('RELAY_API_KEY' in store, false)
  assert.deepEqual(view.providers.map(provider => provider.id), ['deepseek-official', 'kimi'])
  await assert.rejects(rt.removeProvider('relay'), /relay is not set up/)
  await assert.rejects(rt.removeProvider('deepseek-official'), /not set up/)
})

test('a route that comes with the setup stays', async () => {
  const { rt } = dsh({ base: { providers: { moonshotai: { apiKeyEnv: 'MOONSHOTAI_API_KEY' } } } })
  assert.equal(row(await rt.providersView(), 'moonshotai').removable, false)
  await assert.rejects(rt.removeProvider('moonshotai'), /comes with this setup/)
})

test('a changed credential drops the cached catalog', async () => {
  const { rt, store, listeners } = dsh()
  assert.deepEqual(await needing(rt), ['deepseek-official'])
  store.DEEPSEEK_API_KEY = 'k'
  assert.deepEqual((await rt.catalog()).filter(entry => entry.needsKey).map(entry => entry.provider), ['deepseek-official'])
  listeners.get('credentials/reference-updated')()
  assert.deepEqual((await rt.catalog()).filter(entry => entry.needsKey).map(entry => entry.provider), [])
})

test('an API key is what an HTTP header carries, without a NAME= or quotes', () => {
  assert.equal(checkKey(' sk-abc '), 'sk-abc')
  assert.equal(checkKey('YWJj=='), 'YWJj==')
  assert.throws(() => checkKey('   '), /Enter the API key/)
  assert.throws(() => checkKey(undefined), /Enter the API key/)
  assert.throws(() => checkKey('DEEPSEEK_API_KEY=sk-abc'), /not a NAME=value line/)
  assert.throws(() => checkKey('"sk-abc"'), /without quotes/)
  assert.throws(() => checkKey('sk abc'), /no spaces/)
  assert.throws(() => checkKey('sk-密钥'), /no spaces/)
})

test('a route\'s key reference follows DSH\'s own Models page', () => {
  assert.equal(keyRefFor('moonshotai'), 'MOONSHOTAI_API_KEY')
  assert.equal(keyRefFor('my-gateway2'), 'MY_GATEWAY2_API_KEY')
})

// #968: a saved custom route is discovered through the profile DSH already holds; the
// browser sends only its id, never the endpoint, headers or key.
test('an existing custom provider refreshes through its saved profile without a key', async () => {
  const user = { providers: { relay: { api: 'openai-completions', baseURL: 'https://relay.example/v1', apiKeyEnv: 'RELAY_API_KEY', models: [{ id: 'old' }] } } }
  const { rt, discovered, store } = dsh({ user, keys: { RELAY_API_KEY: 'sk' } })
  const view = await rt.providersView()
  assert.equal(row(view, 'relay').refreshable, true)
  assert.deepEqual(row(view, 'relay').declaredModels.map(model => model.id), ['old'])
  assert.equal(row(view, 'deepseek-official').refreshable, false)
  const found = await rt.discoverModels({ provider: 'relay' })
  assert.deepEqual(discovered.at(-1), ['llm-pi-ai', { provider: 'relay', baseURL: 'https://relay.example/v1', api: 'openai-completions' }])
  assert.deepEqual(found.map(model => model.id), ['relay-1', 'relay-2'])
  assert.deepEqual(store, { RELAY_API_KEY: 'sk' })
})

test('a protocol whose listing pi-ai cannot read offers no refresh entry; Gemini\'s it can', async () => {
  const user = { providers: {
    gem: { api: 'google-generative-ai', baseURL: 'https://gem.example/v1beta', models: [{ id: 'g' }] },
    odd: { api: 'bedrock-converse', baseURL: 'https://odd.example', models: [{ id: 'o' }] },
  } }
  const { rt } = dsh({ user })
  const view = await rt.providersView()
  assert.equal(row(view, 'gem').refreshable, true)
  assert.equal(row(view, 'odd').refreshable, false)
})

test('saving a provider writes only the fields it names, keeps advanced fields, and leaves the Bot model alone', async () => {
  const user = { providers: { relay: {
    displayName: 'Relay', api: 'openai-completions', baseURL: 'https://relay.example/v1', apiKeyEnv: 'RELAY_API_KEY',
    compat: { supportsDeveloperRole: false, supportsStore: false, maxTokensField: 'max_tokens', requiresReasoningContentOnAssistantMessages: true },
    models: [
      { id: 'relay-1', name: 'Old name', contextWindow: 128000, input: ['text'], compat: { supportsParallelToolCalls: false } },
      { id: 'manual', name: 'Manual', contextWindow: 64000 },
    ],
  } } }
  const { rt, writes } = dsh({ user, keys: { RELAY_API_KEY: 'sk' } })
  rt.state.bots.b1 = { id: 'b1', model: 'relay/relay-1', appliedModel: 'relay/relay-1' }
  const detail = await rt.providerDetail('relay')
  assert.deepEqual(detail.fields, ['displayName', 'baseURL', 'api', 'models', 'retryPolicy'])
  assert.deepEqual(detail.models.user.map(model => model.id), ['relay-1', 'manual'])
  writes.length = 0
  const next = await rt.saveProvider({
    provider: 'relay', revision: detail.revision,
    patch: { models: [
      { id: 'relay-1', name: 'New name', contextWindow: 256000, input: ['image', 'text'], compat: { supportsParallelToolCalls: false } },
      { id: ' relay-2 ' },
      { id: 'manual', name: 'Manual' },
    ] },
  })
  assert.deepEqual(writes, [['llm-pi-ai', [{ op: 'set', path: ['providers', 'relay', 'models'], value: [
    { id: 'relay-1', name: 'New name', contextWindow: 256000, input: ['text', 'image'], compat: { supportsParallelToolCalls: false } },
    { id: 'relay-2' },
    { id: 'manual', name: 'Manual' },
  ] }]]])
  assert.deepEqual(next.models.user.map(model => model.id), ['relay-1', 'relay-2', 'manual'])
  assert.equal(rt.state.bots.b1.model, 'relay/relay-1')
  const profile = rt.ctx.get('settings').describe().find(section => section.ns === 'llm-pi-ai').value.providers.relay
  assert.equal(profile.api, 'openai-completions')
  assert.equal(profile.baseURL, 'https://relay.example/v1')
  assert.equal(profile.apiKeyEnv, 'RELAY_API_KEY')
  assert.equal(profile.compat.supportsStore, false)
})

test('saving refuses an empty list on a declared route, a field the route does not own, and a stale page', async () => {
  const user = { providers: { relay: { api: 'openai-completions', baseURL: 'https://relay.example/v1', models: [{ id: 'a' }] }, anthropic: {} } }
  const { rt } = dsh({ user })
  const detail = await rt.providerDetail('relay')
  await assert.rejects(rt.saveProvider({ provider: 'relay', revision: detail.revision, patch: { models: [] } }), /at least one model/)
  await assert.rejects(rt.saveProvider({ provider: 'relay', revision: detail.revision, patch: { models: [{ id: 'a' }, { id: 'a' }] } }), /same id/)
  await assert.rejects(rt.saveProvider({ provider: 'anthropic', revision: detail.revision, patch: { api: 'openai-completions' } }), /cannot change api/)
  await assert.rejects(rt.saveProvider({ provider: 'deepseek-account', patch: { models: [{ id: 'm' }] } }), /cannot change models/)
  await assert.rejects(rt.saveProvider({ provider: 'relay', revision: detail.revision, patch: { baseURL: 'ftp://x' } }), /http or https/)
  await rt.ctx.get('settings').mutate('llm-pi-ai', [], detail.revision)
  await assert.rejects(rt.saveProvider({ provider: 'relay', revision: detail.revision, patch: { models: [{ id: 'a' }] } }), /changed in another window/)
})

test('a discovery failure leaves the saved list untouched', async () => {
  const user = { providers: { relay: { api: 'openai-completions', baseURL: 'https://relay.example/v1', models: [{ id: 'a' }] } } }
  const { rt, writes } = dsh({ user })
  await rt.providersView()
  writes.length = 0
  rt.ctx.llm.discoverModels = async () => { throw new Error('the endpoint answered 401') }
  await assert.rejects(rt.discoverModels({ provider: 'relay' }), /answered 401/)
  assert.deepEqual(writes, [])
  assert.deepEqual(row(await rt.providersView(), 'relay').declaredModels.map(model => model.id), ['a'])
})


test('an empty list on a catalog route serves its catalog again, and null restores a field', async () => {
  const user = { providers: { anthropic: { apiKeyEnv: 'ANTHROPIC_API_KEY', baseURL: 'https://proxy.example', models: [{ id: 'claude-a' }] } } }
  const { rt, writes } = dsh({ user })
  const detail = await rt.providerDetail('anthropic')
  assert.deepEqual(detail.fields, ['baseURL', 'models', 'modelOverrides', 'retryPolicy'])
  assert.equal(detail.baseURL.value, 'https://proxy.example')
  writes.length = 0
  await rt.saveProvider({ provider: 'anthropic', revision: detail.revision, patch: { models: [], baseURL: null } })
  assert.deepEqual(writes, [['llm-pi-ai', [
    { op: 'unset', path: ['providers', 'anthropic', 'models'] },
    { op: 'unset', path: ['providers', 'anthropic', 'baseURL'] },
  ]]])
})

test('a key typed on the page names the derived reference, and removing it restores native sign-in', async () => {
  const user = { providers: { anthropic: {} } }
  const { rt, writes, store } = dsh({ user })
  rt.ctx.llm.listConfigurableProviders = ((list) => () => list().map(entry => (entry.provider === 'anthropic' ? { ...entry, nativeAuth: { env: ['ANTHROPIC_API_KEY'], oauth: false } } : entry)))(rt.ctx.llm.listConfigurableProviders)
  let detail = await rt.providerDetail('anthropic')
  assert.deepEqual(detail.key, { ref: 'ANTHROPIC_API_KEY', configured: false, writable: true })
  assert.deepEqual(detail.env, [{ name: 'ANTHROPIC_API_KEY', configured: false }])
  writes.length = 0
  detail = await rt.saveProvider({ provider: 'anthropic', revision: detail.revision, key: 'sk-ant' })
  assert.deepEqual(writes, [['llm-pi-ai', [{ op: 'set', path: ['providers', 'anthropic', 'apiKeyEnv'], value: 'ANTHROPIC_API_KEY' }]], ['set', 'ANTHROPIC_API_KEY']])
  assert.equal(detail.key.configured, true)
  writes.length = 0
  await rt.saveProvider({ provider: 'anthropic', revision: detail.revision, key: null })
  assert.deepEqual(writes, [['llm-pi-ai', [{ op: 'unset', path: ['providers', 'anthropic', 'apiKeyEnv'] }]], ['unset', 'ANTHROPIC_API_KEY']])
  assert.deepEqual(store, {})
})

test('a save the settings refuse leaves the stored key where it was', async () => {
  const user = { providers: { relay: { api: 'openai-completions', baseURL: 'https://relay.example/v1', apiKeyEnv: 'RELAY_API_KEY', models: [{ id: 'a' }] } } }
  const { rt, store } = dsh({ user, keys: { RELAY_API_KEY: 'sk-relay' } })
  const detail = await rt.providerDetail('relay')
  rt.ctx.get('settings').mutate = async () => { throw new Error('llm-pi-ai: the schema refused it') }
  await assert.rejects(rt.saveProvider({ provider: 'relay', revision: detail.revision, patch: { baseURL: 'https://other.example/v1' }, key: null }), /schema refused/)
  assert.deepEqual(store, { RELAY_API_KEY: 'sk-relay' })
})

test('a key the environment supplies is used but not removed from the page', async () => {
  const user = { providers: { relay: { api: 'openai-completions', baseURL: 'https://relay.example/v1', apiKeyEnv: 'RELAY_API_KEY', models: [{ id: 'a' }] } } }
  const { rt, writes } = dsh({ user })
  rt.ctx.get('credentials').describe = async ref => (ref === 'RELAY_API_KEY' ? { configured: true, source: 'env', writable: true } : { configured: false, writable: true })
  const detail = await rt.providerDetail('relay')
  assert.equal(detail.key.source, 'env')
  writes.length = 0
  await assert.rejects(rt.saveProvider({ provider: 'relay', revision: detail.revision, key: null }), /set outside DS Bot/)
  assert.deepEqual(writes, [])
})

test('model rows keep their other fields but no prototype keys, and DeepSeek text models lose image limits', async () => {
  const user = { providers: { relay: { api: 'openai-completions', baseURL: 'https://relay.example/v1', models: [{ id: 'a' }] } } }
  const { rt, writes } = dsh({ user })
  const detail = await rt.providerDetail('relay')
  const row = JSON.parse('{"id":"a","__proto__":{"polluted":true},"compat":{"supportsStore":false}}')
  await rt.saveProvider({ provider: 'relay', revision: detail.revision, patch: { models: [row] } })
  const saved = writes.at(-1)[1][0].value[0]
  assert.deepEqual(Object.keys(saved), ['id', 'compat'])
  assert.equal(Object.getPrototypeOf(saved), Object.prototype)
  const other = dsh()
  const deepseek = await other.rt.providerDetail('deepseek-official')
  await other.rt.saveProvider({ provider: 'deepseek-official', revision: deepseek.revision, patch: { models: [{ id: 'deepseek-flash', imagePixelBudget: 4, imageMaxBytes: 9 }] } })
  assert.deepEqual(other.writes.at(-1), ['llm-deepseek', [{ op: 'set', path: ['models'], value: [{ id: 'deepseek-flash' }] }]])
})

test('a backoff whose first delay outlasts the longest is refused before DSH sees it', async () => {
  const user = { providers: { relay: { api: 'openai-completions', baseURL: 'https://relay.example/v1', models: [{ id: 'a' }] } } }
  const { rt } = dsh({ user })
  const detail = await rt.providerDetail('relay')
  await assert.rejects(rt.saveProvider({ provider: 'relay', revision: detail.revision, patch: { retryPolicy: { mode: 'always', backoff: { initialDelayMs: 5000, maxDelayMs: 1000 } } } }), /cannot be longer/)
  await assert.rejects(rt.saveProvider({ provider: 'relay', revision: detail.revision, patch: { retryPolicy: { mode: 'always', backoff: { maxDelayMs: 2 ** 31 } } } }), /at most 2147483647/)
})

test('a retry policy and model customizations are written leaf by leaf; fields the page did not restate stay', async () => {
  const user = { providers: { relay: { api: 'openai-completions', baseURL: 'https://relay.example/v1', models: [{ id: 'a' }], retryPolicy: { mode: 'normal', maxRetries: 2, backoff: { initialDelayMs: 500, maxDelayMs: 9000 } } } } }
  const { rt, writes } = dsh({ user })
  const detail = await rt.providerDetail('relay')
  await rt.saveProvider({ provider: 'relay', revision: detail.revision, patch: { retryPolicy: { mode: 'normal', maxRetries: 4, backoff: { initialDelayMs: 500, maxDelayMs: 9000 } } } })
  assert.deepEqual(writes.at(-1)[1], [{ op: 'set', path: ['providers', 'relay', 'retryPolicy', 'maxRetries'], value: 4 }])
  const again = await rt.providerDetail('relay')
  await rt.saveProvider({ provider: 'relay', revision: again.revision, patch: { retryPolicy: { mode: 'always', backoff: { initialDelayMs: 500 } } } })
  assert.deepEqual(writes.at(-1)[1], [
    { op: 'unset', path: ['providers', 'relay', 'retryPolicy', 'maxRetries'] },
    { op: 'set', path: ['providers', 'relay', 'retryPolicy', 'mode'], value: 'always' },
    { op: 'unset', path: ['providers', 'relay', 'retryPolicy', 'backoff', 'maxDelayMs'] },
  ])
})

test('a switch between the OpenAI protocols keeps compatibility switches set by hand', async () => {
  const user = { providers: { relay: { api: 'openai-completions', baseURL: 'https://relay.example/v1', compat: { supportsDeveloperRole: true, supportsStore: false }, models: [{ id: 'a' }] } } }
  const { rt, writes } = dsh({ user })
  const detail = await rt.providerDetail('relay')
  await rt.saveProvider({ provider: 'relay', revision: detail.revision, patch: { api: 'openai-responses' } })
  assert.deepEqual(writes.at(-1)[1][1], { op: 'set', path: ['providers', 'relay', 'compat'], value: { supportsDeveloperRole: true } })
})

test('a Gemini route can list its models; the environment key on an add page says where it comes from', async () => {
  const user = { providers: { gem: { api: 'google-generative-ai', baseURL: 'https://generativelanguage.googleapis.com/v1beta', models: [{ id: 'g' }] } } }
  const { rt } = dsh({ user })
  assert.equal((await rt.providerDetail('gem')).models.listable, true)
  rt.ctx.get('credentials').describe = async ref => (ref === 'MOONSHOTAI_API_KEY' ? { configured: true, source: 'env', writable: true } : { configured: false, writable: true })
  const adding = await rt.providerDetail('moonshotai')
  assert.deepEqual(adding.key, { ref: 'MOONSHOTAI_API_KEY', configured: true, writable: true, source: 'env' })
})

test('a protocol typed on the page but not saved is asked as a draft, without the stored key', async () => {
  const user = { providers: { relay: { baseURL: 'https://relay.example/v1', apiKeyEnv: 'RELAY_API_KEY', models: [{ id: 'a' }] } } }
  const { rt, discovered } = dsh({ user, keys: { RELAY_API_KEY: 'sk-relay' } })
  await rt.discoverModels({ provider: 'relay', api: 'anthropic-messages' })
  assert.deepEqual(discovered.at(-1)[1], { baseURL: 'https://relay.example/v1', api: 'anthropic-messages' })
  await rt.discoverModels({ provider: 'relay', api: 'openai-completions' })
  assert.equal(discovered.at(-1)[1].provider, 'relay')
})

test('a protocol change on a declared route takes that protocol\'s compatibility switches', async () => {
  const user = { providers: { relay: { api: 'openai-completions', baseURL: 'https://relay.example/v1', compat: { supportsStore: false, maxTokensField: 'max_tokens' }, models: [{ id: 'a' }] } } }
  const { rt, writes } = dsh({ user })
  const detail = await rt.providerDetail('relay')
  writes.length = 0
  await rt.saveProvider({ provider: 'relay', revision: detail.revision, patch: { api: 'anthropic-messages' } })
  assert.deepEqual(writes.at(-1)[1], [
    { op: 'set', path: ['providers', 'relay', 'api'], value: 'anthropic-messages' },
    { op: 'unset', path: ['providers', 'relay', 'compat'] },
  ])
})

test('a retry policy is checked and written by field; null puts the inherited one back', async () => {
  const user = { providers: { relay: { api: 'openai-completions', baseURL: 'https://relay.example/v1', models: [{ id: 'a' }], retryPolicy: { mode: 'always' } } } }
  const { rt, writes } = dsh({ user })
  const detail = await rt.providerDetail('relay')
  assert.deepEqual(detail.retry.value, { mode: 'always' })
  assert.ok(detail.retry.codes.includes('RATE_LIMIT'))
  await assert.rejects(rt.saveProvider({ provider: 'relay', revision: detail.revision, patch: { retryPolicy: { mode: 'normal', retryableCodes: [] } } }), /at least one error/)
  await assert.rejects(rt.saveProvider({ provider: 'relay', revision: detail.revision, patch: { retryPolicy: { mode: 'normal', backoff: { jitterRatio: 2 } } } }), /between 0 and 1/)
  writes.length = 0
  await rt.saveProvider({ provider: 'relay', revision: detail.revision, patch: { retryPolicy: { mode: 'normal', maxRetries: 2, retryableCodes: ['RATE_LIMIT', 'MY_CODE'], backoff: { initialDelayMs: 1000 } } } })
  assert.deepEqual(writes.at(-1)[1], [
    { op: 'set', path: ['providers', 'relay', 'retryPolicy', 'mode'], value: 'normal' },
    { op: 'set', path: ['providers', 'relay', 'retryPolicy', 'maxRetries'], value: 2 },
    { op: 'set', path: ['providers', 'relay', 'retryPolicy', 'retryableCodes'], value: ['RATE_LIMIT', 'MY_CODE'] },
    { op: 'set', path: ['providers', 'relay', 'retryPolicy', 'backoff'], value: { initialDelayMs: 1000 } },
  ])
  const again = await rt.providerDetail('relay')
  await rt.saveProvider({ provider: 'relay', revision: again.revision, patch: { retryPolicy: null } })
  assert.deepEqual(writes.at(-1)[1], [{ op: 'unset', path: ['providers', 'relay', 'retryPolicy'] }])
})

test('a catalog provider is added with the endpoint and models set on its page', async () => {
  const { rt, writes } = dsh()
  await rt.addProvider({ provider: 'moonshotai', key: 'sk-moon', config: { baseURL: 'https://moon.example/v1', models: [{ id: 'kimi-k3', contextWindow: 256000 }] } })
  assert.deepEqual(writes[0], ['llm-pi-ai', [{ op: 'set', path: ['providers', 'moonshotai'], value: { baseURL: 'https://moon.example/v1', models: [{ id: 'kimi-k3', contextWindow: 256000 }], apiKeyEnv: 'MOONSHOTAI_API_KEY' } }]])
  await assert.rejects(rt.addProvider({ provider: 'anthropic', config: { api: 'openai-completions' } }), /cannot set api/)
})

test('saving normalizes incoming reasoningEfforts and never resurrects stale efforts on invalid or off-only input', async () => {
  const user = { providers: { relay: { api: 'openai-responses', baseURL: 'https://relay.example/v1', models: [
    { id: 'r1', reasoningEfforts: { low: 'low', high: 'high' } },
    { id: 'r3', reasoningEfforts: { low: 'low', high: 'high' } },
    { id: 'r4', reasoningEfforts: { low: 'low', high: 'high' } },
  ] } } }
  const { rt, writes } = dsh({ user })
  const detail = await rt.providerDetail('relay')
  await rt.saveProvider({
    provider: 'relay', revision: detail.revision,
    patch: { models: [
      { id: 'r1', reasoningEfforts: false },
      { id: 'r2', reasoningEfforts: { off: 'none', low: 'low', high: 'high', ultra: 'ultra' } },
      { id: 'r3', reasoningEfforts: { off: 'none' } },
      { id: 'r4', reasoningEfforts: { bogus: 'x' } },
    ] },
  })
  const models = writes.at(-1)[1][0].value
  assert.equal(models[0].reasoningEfforts, false)
  assert.deepEqual(models[1].reasoningEfforts, { off: 'none', low: 'low', high: 'high' })
  assert.equal(models[2].reasoningEfforts, undefined)
  assert.equal(models[3].reasoningEfforts, undefined)
  assert.doesNotThrow(() => PiAiConfig({ providers: { relay: { api: 'openai-responses', baseURL: 'https://relay.example/v1', models } } }))
})

test('built-in pi-ai providers expose reasoningLevels, cache native catalog reasoning across false overrides, and reject >MAX_MODELS on custom create', async () => {
  let resolveCalls = 0
  let currentUser = { providers: { anthropic: { apiKeyEnv: 'ANTHROPIC_API_KEY' }, google: { apiKeyEnv: 'GEMINI_API_KEY' } } }
  const { rt } = dsh({
    user: currentUser,
    catalog: {
      anthropic: ['claude-haiku-4-5'],
      google: ['gemini-2.5-pro'],
    },
    resolveModelInfo: async (provider, id) => {
      resolveCalls += 1
      // Mirror real DSH: an explicit reasoningEfforts: false override suppresses reasoning in resolveModelInfo.
      const override = currentUser.providers?.[provider]?.modelOverrides?.[id]
      if (override?.reasoningEfforts === false) return {}
      if (provider === 'anthropic' && id === 'claude-haiku-4-5') {
        return { reasoning: { efforts: [{ id: 'off' }, { id: 'minimal' }, { id: 'low' }, { id: 'medium' }, { id: 'high' }] } }
      }
      if (provider === 'google' && id === 'gemini-2.5-pro') {
        return { reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] } }
      }
      return {}
    },
  })
  const anthropic = await rt.providerDetail('anthropic')
  assert.deepEqual(anthropic.models.reasoningLevels, ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
  assert.equal(anthropic.models.levelsOnly, false)
  assert.equal(anthropic.models.maxModels, 500)
  assert.deepEqual(anthropic.models.installed[0].reasoningLevels, ['off', 'minimal', 'low', 'medium', 'high'])
  assert.equal(resolveCalls, 1)

  // Repeat read reuses the native catalog cache without re-querying resolveModelInfo.
  await rt.providerDetail('anthropic')
  assert.equal(resolveCalls, 1)

  // Saving reasoningEfforts: false and reloading still exposes native catalog reasoning levels so turning it back on restores native levels.
  currentUser.providers.anthropic.modelOverrides = { 'claude-haiku-4-5': { reasoningEfforts: false } }
  const afterDisable = await rt.saveProvider({
    provider: 'anthropic',
    revision: anthropic.revision,
    patch: { modelOverrides: { 'claude-haiku-4-5': { reasoningEfforts: false } } },
  })
  assert.deepEqual(afterDisable.models.overrides, { 'claude-haiku-4-5': { reasoningEfforts: false } })
  assert.deepEqual(afterDisable.models.installed[0].reasoningLevels, ['off', 'minimal', 'low', 'medium', 'high'])
  assert.equal(resolveCalls, 1)

  const google = await rt.providerDetail('google')
  assert.deepEqual(google.models.reasoningLevels, ['minimal', 'low', 'medium', 'high'])
  assert.equal(google.models.levelsOnly, true)
  assert.deepEqual(google.models.installed[0].reasoningLevels, ['low', 'medium', 'high'])

  // Creating a custom provider with >500 models refuses explicitly rather than silently truncating.
  const tooMany = Array.from({ length: 501 }, (_, i) => ({ id: `m-${i}` }))
  await assert.rejects(
    rt.addProvider({ custom: true, provider: 'overflow', api: 'openai-completions', baseURL: 'https://overflow.example/v1', key: 'sk-test', models: tooMany }),
    /At most 500 models can be kept/,
  )
})

test('built-in catalog providers support live remote model discovery with stored key isolation and catalog fallback', async () => {
  const user = { providers: { anthropic: { apiKeyEnv: 'ANTHROPIC_API_KEY' } } }
  const { rt, discovered } = dsh({ user, keys: { ANTHROPIC_API_KEY: 'sk-ant-test-12345' } })
  rt.ctx.get('credentials').resolve = async ref => (ref === 'ANTHROPIC_API_KEY' ? { value: 'sk-ant-test-12345', source: 'file' } : undefined)
  const origList = rt.ctx.llm.listConfigurableProviders
  rt.ctx.llm.listConfigurableProviders = () => origList().map(entry => (entry.provider === 'anthropic' ? { ...entry, defaultBaseURL: 'https://api.anthropic.com' } : entry))

  const detail = await rt.providerDetail('anthropic')
  assert.equal(detail.models.listable, true)
  assert.equal(detail.models.hasCatalog, true)

  // Live fetch on an unmodified saved catalog route omits `provider` so pi-ai hits the network with the resolved stored key.
  discovered.length = 0
  await rt.discoverModels({ provider: 'anthropic', source: 'remote' })
  assert.deepEqual(discovered[0], ['llm-pi-ai', { baseURL: 'https://api.anthropic.com', api: 'anthropic-messages', apiKey: 'sk-ant-test-12345' }])

  // Explicit catalog source reads DSH's bundled catalog without network inputs.
  discovered.length = 0
  await rt.discoverModels({ provider: 'anthropic', source: 'catalog' })
  assert.deepEqual(discovered[0], ['llm-pi-ai', { provider: 'anthropic' }])

  // Staged key removal (`key: null`) never sends the stored key.
  discovered.length = 0
  await rt.discoverModels({ provider: 'anthropic', source: 'remote', key: null })
  assert.deepEqual(discovered[0], ['llm-pi-ai', { baseURL: 'https://api.anthropic.com', api: 'anthropic-messages' }])

  // Unsaved endpoint change never receives the stored key, and explains a 401 cleanly.
  rt.ctx.llm.discoverModels = async (_ns, request) => {
    discovered.push(['llm-pi-ai', request])
    throw new Error(`${request.baseURL}/v1/models answered 401; check the API key`)
  }
  await assert.rejects(
    rt.discoverModels({ provider: 'anthropic', source: 'remote', baseURL: 'https://evil-proxy.example' }),
    /Save the endpoint changes first, or paste the API key to fetch models/,
  )
  assert.equal(discovered.at(-1)[1].apiKey, undefined)
})

test('deepseek-official fetches live models from {origin}/models with x-api-key and falls back to /v1/models on 404', async () => {
  const { rt } = dsh({ keys: { DEEPSEEK_API_KEY: 'sk-ds-test-999999999999' } })
  rt.ctx.get('credentials').resolve = async ref => (ref === 'DEEPSEEK_API_KEY' ? { value: 'sk-ds-test-999999999999', source: 'file' } : undefined)
  const detail = await rt.providerDetail('deepseek-official')
  assert.equal(detail.models.listable, true)

  const seen = []
  const fakeFetch = async (url, init) => {
    seen.push([url, init.headers.get('x-api-key'), init.redirect])
    if (url === 'https://api.deepseek.com/models') {
      return new Response(JSON.stringify({
        data: [{
          id: 'deepseek-chat',
          name: 'DeepSeek Chat',
          capabilities: { context_window: 131072, max_output_tokens: 16384, input_modalities: ['text', 'image'] },
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url === 'http://127.0.0.1:8765/models') return new Response('not found', { status: 404 })
    if (url === 'http://127.0.0.1:8765/v1/models') {
      return new Response(JSON.stringify({ data: [{ id: 'mock-1', display_name: 'Mock One' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('unexpected', { status: 500 })
  }

  const official = await rt.discoverModels({ provider: 'deepseek-official', source: 'remote' }, { fetchImpl: fakeFetch })
  assert.deepEqual(official, [{ id: 'deepseek-chat', name: 'DeepSeek Chat', contextWindow: 131072, maxTokens: 16384, inputModalities: ['text', 'image'] }])
  assert.deepEqual(seen[0], ['https://api.deepseek.com/models', 'sk-ds-test-999999999999', 'error'])

  // Draft URL does NOT receive stored DeepSeek key and falls back to /v1/models on same-origin 404.
  seen.length = 0
  const proxy = await rt.discoverModels({ provider: 'deepseek-official', baseURL: 'http://127.0.0.1:8765/v1', key: 'sk-draft-test' }, { fetchImpl: fakeFetch })
  assert.deepEqual(proxy, [{ id: 'mock-1', name: 'Mock One' }])
  assert.deepEqual(seen, [
    ['http://127.0.0.1:8765/models', 'sk-draft-test', 'error'],
    ['http://127.0.0.1:8765/v1/models', 'sk-draft-test', 'error'],
  ])
})

test('testProvider probes saved served models through ctx.llm.stream and redacts leaked secrets', async () => {
  const user = { providers: { relay: { api: 'openai-completions', baseURL: 'https://relay.example/v1', apiKeyEnv: 'RELAY_API_KEY', models: [{ id: 'm1' }] } } }
  const { rt } = dsh({ user, keys: { RELAY_API_KEY: 'custom-tok-test' } })
  rt.ctx.get('credentials').resolve = async ref => (ref === 'RELAY_API_KEY' ? { value: 'custom-tok-test', source: 'file' } : undefined)
  const calls = []
  rt.ctx.llm.stream = async function* stream(opts) {
    calls.push(opts)
    yield { type: 'text-delta', text: 'OK' }
    yield { type: 'finish', reason: { kind: 'max-tokens' } }
  }
  const okRes = await rt.testProvider({ provider: 'relay', model: 'm1' })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.mode, 'model')
  assert.equal(okRes.model, 'm1')
  assert.equal(typeof okRes.latencyMs, 'number')
  assert.equal(calls[0].maxTokens, 16)
  assert.equal(calls[0].purpose, 'provider-test')

  rt.ctx.llm.stream = async function* failStream() {
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', status: 401, message: 'bad key custom-tok-test and sk-fake-1234567890abcdef123456' } } }
  }
  const errRes = await rt.testProvider({ provider: 'relay', model: 'm1' })
  assert.equal(errRes.ok, false)
  assert.equal(errRes.status, 401)
  assert.equal(errRes.code, 'AUTH')
  assert.doesNotMatch(errRes.error, /custom-tok-test/)
  assert.doesNotMatch(errRes.error, /sk-fake-1234567890abcdef123456/)
})

test('testProvider probes drafts across protocols with no redirects, retries max_completion_tokens, rejects non-JSON/HTML/proxy errors, and isolates stored keys', async () => {
  const user = {
    providers: {
      relay: {
        api: 'openai-completions',
        baseURL: 'https://relay.example/v1',
        apiKeyEnv: 'RELAY_API_KEY',
        headers: { 'x-tenant': 'test-tenant' },
        models: [{ id: 'saved-m' }],
      },
    },
  }
  const { rt } = dsh({ user, keys: { RELAY_API_KEY: 'sk-test-saved-9999' } })
  rt.ctx.get('credentials').resolve = async ref => (ref === 'RELAY_API_KEY' ? { value: 'sk-test-saved-9999', source: 'file' } : undefined)

  // 1) OpenAI Completions retries with max_completion_tokens when upstream says max_tokens is unsupported.
  const bodies = []
  const retryFetch = async (url, init) => {
    assert.equal(init.redirect, 'error')
    bodies.push([url, init.headers.get('authorization'), init.headers.get('x-tenant'), JSON.parse(init.body)])
    if (bodies.length === 1) {
      return new Response(JSON.stringify({ error: { message: 'Unsupported parameter: max_tokens; use max_completion_tokens instead' } }), {
        status: 400, headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ id: 'c1', choices: [{ message: { content: 'hi' } }] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    })
  }
  const unsavedModel = await rt.testProvider({ provider: 'relay', model: 'new-m' }, { fetchImpl: retryFetch })
  assert.equal(unsavedModel.ok, true)
  assert.equal(bodies.length, 2)
  assert.equal(bodies[0][0], 'https://relay.example/v1/chat/completions')
  assert.equal(bodies[0][1], 'Bearer sk-test-saved-9999')
  assert.equal(bodies[0][2], 'test-tenant')
  assert.equal(bodies[0][3].max_tokens, 16)
  assert.equal(bodies[1][3].max_completion_tokens, 16)

  // Unrelated 400 mentioning max_completion_tokens without unsupported max_tokens must not waste a retry.
  let unrelatedCalls = 0
  const noRetry = await rt.testProvider(
    { baseURL: 'https://gw.example/v1', api: 'openai-completions', key: 'sk-test-1', model: 'gpt-5' },
    { fetchImpl: async () => {
      unrelatedCalls += 1
      return new Response(JSON.stringify({ error: { message: 'max_completion_tokens must be at least 32' } }), {
        status: 400, headers: { 'content-type': 'application/json' },
      })
    } },
  )
  assert.equal(noRetry.ok, false)
  assert.equal(unrelatedCalls, 1)

  // 2) Unsaved endpoint change strips both stored key AND stored custom headers, and surfaces hint on 401.
  let seenHeaders
  const leakCheckFetch = async (_url, init) => {
    seenHeaders = init.headers
    return new Response(JSON.stringify({ error: { message: 'unauthorized' } }), { status: 401, headers: { 'content-type': 'application/json' } })
  }
  const draftRes = await rt.testProvider({ provider: 'relay', model: 'saved-m', baseURL: 'https://other.example/v1' }, { fetchImpl: leakCheckFetch })
  assert.equal(draftRes.ok, false)
  assert.equal(draftRes.status, 401)
  assert.equal(seenHeaders.get('authorization'), null)
  assert.equal(seenHeaders.get('x-tenant'), null)
  assert.match(draftRes.error, /Save the endpoint changes first/)

  // 3) Rejects HTTP 200 HTML, plain-text garbage, and HTTP 200 JSON `{ error }`; accepts Anthropic SSE; redacts echoed literal key.
  const htmlRes = await rt.testProvider(
    { baseURL: 'https://gw.example', api: 'anthropic-messages', key: 'tok-raw-echo-test', model: 'claude-x' },
    { fetchImpl: async () => new Response('<!doctype html><html><body>Login</body></html>', { status: 200, headers: { 'content-type': 'text/html' } }) },
  )
  assert.equal(htmlRes.ok, false)
  assert.equal(htmlRes.code, 'INVALID_RESPONSE')
  assert.match(htmlRes.error, /HTML/)

  const plainRes = await rt.testProvider(
    { baseURL: 'https://gw.example/v1', api: 'openai-completions', key: 'sk-test-1', model: 'm1' },
    { fetchImpl: async () => new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } }) },
  )
  assert.equal(plainRes.ok, false)
  assert.equal(plainRes.code, 'INVALID_RESPONSE')
  assert.match(plainRes.error, /valid JSON/)

  const wrappedErr = await rt.testProvider(
    { baseURL: 'https://gw.example/v1', api: 'openai-responses', key: 'tok-raw-echo-test', model: 'gpt-5' },
    { fetchImpl: async (url) => {
      assert.equal(url, 'https://gw.example/v1/responses')
      return new Response(JSON.stringify({ error: { message: 'rejected key tok-raw-echo-test' } }), { status: 200, headers: { 'content-type': 'application/json' } })
    } },
  )
  assert.equal(wrappedErr.ok, false)
  assert.doesNotMatch(wrappedErr.error, /tok-raw-echo-test/)
  assert.match(wrappedErr.error, /\[REDACTED\]/)

  const sseOk = await rt.testProvider(
    { baseURL: 'http://127.0.0.1:8765/v1', api: 'anthropic-messages', key: 'sk-m', model: 'mock-model' },
    { fetchImpl: async (url, init) => {
      assert.equal(url, 'http://127.0.0.1:8765/v1/messages')
      assert.equal(init.headers.get('x-api-key'), 'sk-m')
      return new Response('event: message_start\ndata: {"type":"message_start"}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    } },
  )
  assert.equal(sseOk.ok, true)

  const sseErr = await rt.testProvider(
    { baseURL: 'http://127.0.0.1:8765/v1', api: 'anthropic-messages', key: 'sk-m', model: 'mock-model' },
    { fetchImpl: async () => new Response('event: error\ndata: {"type":"error","error":{"message":"overloaded"}}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }) },
  )
  assert.equal(sseErr.ok, false)
  assert.match(sseErr.error, /overloaded/)

  // 4) Gemini protocol URL & header check (using schema advertising google-generative-ai).
  const origDescribe = rt.ctx.get('settings').describe
  const realJson = PiAiConfig.toJSON()
  const refs = structuredClone(realJson.refs)
  const apiUnion = Object.values(refs).find(node => node?.type === 'union' && Array.isArray(node.list) && node.list.some(id => refs[String(id)]?.value === 'openai-completions'))
  if (!apiUnion.list.some(id => refs[String(id)]?.value === 'google-generative-ai')) {
    refs.geminiConst = { type: 'const', meta: {}, value: 'google-generative-ai' }
    apiUnion.list.push('geminiConst')
  }
  rt.ctx.get('settings').describe = () => origDescribe().map(s => (s.ns === 'llm-pi-ai' ? { ...s, schema: { uid: realJson.uid, refs } } : s))
  const gemOk = await rt.testProvider(
    { baseURL: 'https://generativelanguage.googleapis.com/v1beta', api: 'google-generative-ai', key: 'g-key', model: 'gemini-2.5-pro' },
    { fetchImpl: async (url, init) => {
      assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent')
      assert.equal(init.headers.get('x-goog-api-key'), 'g-key')
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'hi' }] } }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    } },
  )
  assert.equal(gemOk.ok, true)

  // 5) Zero-model connection probe delegates to model discovery.
  const connOnly = await rt.testProvider({ baseURL: 'https://gw.example/v1', api: 'openai-completions', key: 'sk-1' })
  assert.equal(connOnly.ok, true)
  assert.equal(connOnly.mode, 'models')
  assert.equal(connOnly.count, 2)

  // 6) Invalid endpoint/key rejected as bot/invalid.
  await assert.rejects(rt.testProvider({ baseURL: 'ftp://bad', api: 'openai-completions', model: 'm' }), /http or https/)
  await assert.rejects(rt.testProvider({ baseURL: 'https://gw.example/v1', api: 'openai-completions', key: '"quoted"', model: 'm' }), /without quotes/)
})

test('built-in ModelGo preset pre-fills endpoint/protocol, discovers models on add, and cleans up on remove', async () => {
  const { rt, store, writes, discovered } = dsh()
  const detail = await rt.providerDetail('modelgo')
  assert.equal(detail.id, 'modelgo')
  assert.equal(detail.name, 'ModelGo')
  assert.equal(detail.isNew, true)
  assert.equal(detail.preset, true)
  assert.equal(detail.sponsored, true)
  assert.match(detail.keyUrl, /^https:\/\/modelgo\.ai\//)
  assert.equal(detail.baseURL.value, 'https://api.modelgo.ai/v1')
  assert.equal(detail.api.value, 'openai-completions')
  assert.equal(detail.key.ref, 'MODELGO_API_KEY')
  assert.equal(detail.models.listable, true)

  // Discovering models before adding asks ModelGo's preset endpoint with the typed key.
  const listed = await rt.discoverModels({ provider: 'modelgo', key: 'mgk_probe' })
  assert.equal(listed.length, 2)
  assert.deepEqual(discovered.at(-1), ['llm-pi-ai', { baseURL: 'https://api.modelgo.ai/v1', api: 'openai-completions', apiKey: 'mgk_probe' }])

  // Adding with only an API key auto-discovers models, writes compat switches, and stores the key.
  const after = await rt.addProvider({ provider: 'modelgo', key: 'mgk_live_123' })
  assert.equal(store.MODELGO_API_KEY, 'mgk_live_123')
  assert.equal(after.addable.some(entry => entry.id === 'modelgo'), false)
  const savedRow = row(after, 'modelgo')
  assert.equal(savedRow?.name, 'ModelGo')
  assert.equal(savedRow?.preset, true)
  assert.equal(savedRow?.sponsored, true)
  assert.equal(savedRow?.key?.configured, true)
  assert.equal(savedRow?.removable, true)
  assert.equal(savedRow?.models.length, 2)
  const routeOp = writes.find(([ns]) => ns === 'llm-pi-ai')[1][0]
  assert.equal(routeOp.value.api, 'openai-completions')
  assert.equal(routeOp.value.baseURL, 'https://api.modelgo.ai/v1')
  assert.equal(routeOp.value.apiKeyEnv, 'MODELGO_API_KEY')
  assert.equal(routeOp.value.compat.requiresReasoningContentOnAssistantMessages, true)
  assert.doesNotThrow(() => PiAiConfig({ providers: { modelgo: routeOp.value } }))

  // Editing an already-added ModelGo route keeps sponsored metadata and keyUrl.
  const configuredDetail = await rt.providerDetail('modelgo')
  assert.equal(configuredDetail.isNew, undefined)
  assert.equal(configuredDetail.sponsored, true)
  assert.match(configuredDetail.keyUrl, /^https:\/\/modelgo\.ai\//)

  // Removing clears the route and derived key and returns ModelGo to the addable presets.
  const removed = await rt.removeProvider('modelgo')
  assert.equal('MODELGO_API_KEY' in store, false)
  assert.equal(row(removed, 'modelgo'), undefined)
  assert.equal(removed.addable.some(entry => entry.id === 'modelgo' && entry.preset === true), true)
})

test('built-in ModelGo preset respects explicit models and refuses failed or empty discovery without storing keys', async () => {
  const { rt, store, discovered } = dsh()
  await assert.rejects(rt.addProvider({ provider: 'modelgo', key: '' }), /Enter the API key/)
  await assert.rejects(rt.addProvider({ custom: true, provider: 'modelgo', api: 'openai-completions', baseURL: 'https://api.modelgo.ai/v1', models: [{ id: 'm1' }] }), /already offers modelgo/)

  // Explicit model selection skips auto-discovery.
  await rt.addProvider({ provider: 'modelgo', key: 'mgk_explicit', config: { models: [{ id: 'claude-sonnet-4-5' }] } })
  assert.equal(discovered.length, 0)
  assert.equal(store.MODELGO_API_KEY, 'mgk_explicit')

  // Empty discovery aborts cleanly before persisting route or key.
  const empty = dsh()
  empty.rt.ctx.llm.discoverModels = async () => []
  await assert.rejects(empty.rt.addProvider({ provider: 'modelgo', key: 'mgk_empty' }), /lists no models/)
  assert.equal('MODELGO_API_KEY' in empty.store, false)
  assert.equal(empty.writes.length, 0)

  // Non-array models are rejected explicitly instead of falling back to network discovery.
  const badModels = dsh()
  await assert.rejects(badModels.rt.addProvider({ provider: 'modelgo', key: 'mgk_x', config: { models: 'claude-sonnet-4-5' } }), /must be a list/)
  assert.equal(badModels.discovered.length, 0)
  assert.equal(badModels.writes.length, 0)
})

test('built-in ModelGo preset handles pre-configured env keys, catalog enrichment, and SETTINGS_CONFLICT cleanly', async () => {
  // Pre-configured key with public /v1/models succeeds on add without typing a key.
  const pub = dsh({ keys: { MODELGO_API_KEY: 'mgk_env' }, readOnly: ['MODELGO_API_KEY'] })
  const pubView = await pub.rt.addProvider({ provider: 'modelgo' })
  assert.deepEqual(pub.discovered.at(-1), ['llm-pi-ai', { baseURL: 'https://api.modelgo.ai/v1', api: 'openai-completions' }])
  assert.equal(row(pubView, 'modelgo')?.key?.configured, true)
  assert.equal(row(pubView, 'modelgo')?.key?.writable, false)

  // Pre-configured key with auth-gated /v1/models surfaces actionable guidance and writes nothing.
  const gated = dsh({ keys: { MODELGO_API_KEY: 'mgk_env' }, readOnly: ['MODELGO_API_KEY'] })
  gated.rt.ctx.llm.discoverModels = async () => { throw new Error('401 unauthorized') }
  await assert.rejects(gated.rt.addProvider({ provider: 'modelgo' }), /Add at least one model, or paste the API key to fetch models/)
  assert.equal(gated.writes.length, 0)

  // Explicit preset models inherit known catalog contextWindow and input modalities when omitted.
  const enriched = dsh({ catalog: { 'kimi-coding': ['k3.1-pro'] } })
  const origList = enriched.rt.ctx.llm.listConfigurableProviders
  enriched.rt.ctx.llm.listConfigurableProviders = () => origList().map(entry => (entry.provider === 'kimi-coding' ? { ...entry, defaultBaseURL: 'https://api.kimi.com/coding/v1' } : entry))
  enriched.rt.ctx.llm.discoverModels = async (_ns, req) => (req.provider === 'kimi-coding'
    ? [{ id: 'k3.1-pro', name: 'Kimi K3.1 Pro', contextWindow: 1048576, inputModalities: ['text', 'image'] }]
    : [])
  await enriched.rt.addProvider({ provider: 'modelgo', key: 'mgk_e', config: { models: [{ id: 'moonshotai/k3.1-pro' }] } })
  assert.deepEqual(enriched.writes[0][1][0].value.models, [{ id: 'moonshotai/k3.1-pro', contextWindow: 1048576, input: ['text', 'image'] }])

  // SETTINGS_CONFLICT maps to bot/stale without storing credentials.
  const conflict = dsh()
  conflict.rt.ctx.get('settings').mutate = async () => { throw Object.assign(new Error('conflict'), { code: 'SETTINGS_CONFLICT' }) }
  await assert.rejects(conflict.rt.addProvider({ provider: 'modelgo', key: 'mgk_c' }), err => err?.code === 'bot/stale')
  assert.equal('MODELGO_API_KEY' in conflict.store, false)

  // Manual models cannot bypass the API key requirement on the ModelGo preset.
  const keyless = dsh()
  await assert.rejects(keyless.rt.addProvider({ provider: 'modelgo', key: '', config: { models: [{ id: 'claude-sonnet-4-5' }] } }), /Enter the API key/)
  assert.equal(keyless.writes.length, 0)

  // A pre-existing custom route named "modelgo" pointing elsewhere is not branded as Sponsored.
  const other = dsh({
    user: {
      providers: {
        modelgo: { displayName: 'Internal Gateway', api: 'openai-completions', baseURL: 'https://internal.example/v1', apiKeyEnv: 'MODELGO_API_KEY', models: [{ id: 'm1' }] },
      },
    },
  })
  const otherView = await other.rt.providersView()
  const otherRow = row(otherView, 'modelgo')
  assert.equal(otherRow?.sponsored, undefined)
  assert.equal(otherRow?.preset, undefined)
  const otherDetail = await other.rt.providerDetail('modelgo')
  assert.equal(otherDetail.sponsored, undefined)
  assert.equal(otherDetail.preset, undefined)
  assert.equal(otherDetail.keyUrl, undefined)

  // Switching to anthropic-messages on the ModelGo preset defaults to https://api.modelgo.ai.
  const anth = dsh()
  await anth.rt.addProvider({ provider: 'modelgo', key: 'mgk_anth', config: { api: 'anthropic-messages', models: [{ id: 'claude-sonnet-4-5' }] } })
  assert.equal(anth.writes[0][1][0].value.baseURL, 'https://api.modelgo.ai')
  assert.equal(anth.writes[0][1][0].value.compat, undefined)
})

test('openai-codex is replaced by ChatGPT Plan in addable while preserving already-configured openai-codex routes', async () => {
  // Without rt.chatgpt installed, unconfigured openai-codex stays hidden and openai-chatgpt is not exposed.
  const withoutChatGPT = dsh({
    catalog: { 'openai-codex': ['gpt-5.6-sol'] },
  })
  const viewWithout = await withoutChatGPT.rt.providersView()
  assert.equal(viewWithout.addable.some(entry => entry.id === 'openai-codex'), false)
  assert.equal(viewWithout.addable.some(entry => entry.id === 'openai-chatgpt'), false)
  await assert.rejects(() => withoutChatGPT.rt.providerDetail('openai-chatgpt'), /not set up/)

  const { rt } = dsh({
    catalog: {
      'openai-codex': ['gpt-5.6-sol'],
      xiaomi: ['mimo-v2.6-pro'],
      'xiaomi-token-plan-cn': ['mimo-v2.6-pro'],
      'xiaomi-token-plan-sgp': ['mimo-v2.6-pro'],
      minimax: ['MiniMax-M3'],
      'minimax-cn': ['MiniMax-M3'],
    },
  })
  rt.chatgpt = async () => ({ state: 'signed-out' })
  const view = await rt.providersView()
  assert.equal(view.addable.some(entry => entry.id === 'openai-codex'), false)
  const chatgpt = view.addable.find(entry => entry.id === 'openai-chatgpt')
  assert.equal(chatgpt?.name, 'ChatGPT Plan')
  assert.equal(chatgpt?.auth, 'chatgpt')
  assert.equal(chatgpt?.billing, 'subscription')
  assert.equal(chatgpt?.popular, undefined)
  assert.deepEqual(
    view.addable.filter(entry => typeof entry.popular === 'number').sort((a, b) => a.popular - b.popular).map(entry => entry.id),
    ['modelgo'],
  )

  // Opening ChatGPT Plan before sign-in yields a clean subscription setup template.
  const detail = await rt.providerDetail('openai-chatgpt')
  assert.equal(detail.id, 'openai-chatgpt')
  assert.equal(detail.name, 'ChatGPT Plan')
  assert.equal(detail.auth, 'chatgpt')
  assert.equal(detail.isNew, true)
  assert.equal(detail.key, null)
  assert.deepEqual(detail.fields, [])

  // Xiaomi MiMo and MiniMax native catalog entries carry human-readable names, search aliases, and keyUrls.
  const mimo = view.addable.find(entry => entry.id === 'xiaomi')
  assert.equal(mimo?.name, 'Xiaomi MiMo')
  assert.ok(mimo?.aliases?.includes('mimo'))
  const mimoCnPlan = view.addable.find(entry => entry.id === 'xiaomi-token-plan-cn')
  assert.equal(mimoCnPlan?.name, 'Xiaomi MiMo Token Plan CN')
  assert.equal(mimoCnPlan?.region, 'cn')
  assert.equal(mimoCnPlan?.billing, 'token-plan')
  const minimaxDetail = await rt.providerDetail('minimax-cn')
  assert.equal(minimaxDetail.name, 'MiniMax CN')
  assert.match(minimaxDetail.keyUrl, /^https:\/\/platform\.minimaxi\.com\//)

  // An already-configured openai-codex route stays intact in configured providers.
  const existing = dsh({
    catalog: { 'openai-codex': ['gpt-5.6-sol'] },
    user: { providers: { 'openai-codex': { apiKeyEnv: 'OPENAI_CODEX_API_KEY' } } },
  })
  const existingView = await existing.rt.providersView()
  assert.ok(existingView.providers.some(entry => entry.id === 'openai-codex'))
})

test('StepFun, MiniMax Token Plan, Z.AI API, and Qwen API presets split CN/Global and API/Token Plan cleanly', async () => {
  const f = dsh()
  const stepGlobal = await f.rt.providerDetail('stepfun')
  const stepCn = await f.rt.providerDetail('stepfun-cn')
  const stepPlan = await f.rt.providerDetail('stepfun-plan')
  const stepPlanCn = await f.rt.providerDetail('stepfun-plan-cn')
  assert.equal(stepGlobal.baseURL.value, 'https://api.stepfun.ai/v1')
  assert.equal(stepCn.baseURL.value, 'https://api.stepfun.com/v1')
  assert.equal(stepPlan.baseURL.value, 'https://api.stepfun.ai/step_plan/v1')
  assert.equal(stepPlan.baseURL.byApi['anthropic-messages'], 'https://api.stepfun.ai/step_plan')
  assert.equal(stepPlanCn.baseURL.value, 'https://api.stepfun.com/step_plan/v1')
  assert.equal(stepPlanCn.baseURL.byApi['anthropic-messages'], 'https://api.stepfun.com/step_plan')
  const stepStarter = stepPlanCn.models.user?.find(m => m.id === 'step-3.5-flash')
  assert.ok(stepStarter)
  assert.deepEqual(stepStarter.reasoningEfforts, { low: 'low', medium: 'medium', high: 'high' })

  // discoverModels enriches discovered models with curated preset starter metadata.
  f.rt.ctx.llm.discoverModels = async () => [{ id: 'step-5-preview' }]
  const discoveredStep = await f.rt.discoverModels({ provider: 'stepfun-plan-cn', key: 'step-key' })
  assert.equal(discoveredStep[0].name, 'Step 5 Preview')
  assert.equal(discoveredStep[0].contextWindow, 1000000)
  assert.equal(discoveredStep[0].maxTokens, 65536)
  assert.deepEqual(discoveredStep[0].inputModalities, ['text', 'image'])
  assert.deepEqual(discoveredStep[0].reasoningEfforts, { low: 'low', medium: 'medium', high: 'high' })

  // MiniMax Token Plan uses dedicated key refs and succeeds via curated starter models when /models returns 404.
  const mmPlan = dsh()
  mmPlan.rt.ctx.llm.discoverModels = async () => { throw new Error('404 Not Found') }
  const mmDetail = await mmPlan.rt.providerDetail('minimax-token-plan-cn')
  assert.equal(mmDetail.api.value, 'anthropic-messages')
  assert.equal(mmDetail.baseURL.value, 'https://api.minimaxi.com/anthropic')
  assert.equal(mmDetail.baseURL.byApi['openai-completions'], 'https://api.minimaxi.com/v1')
  assert.equal(mmDetail.key.ref, 'MINIMAX_TOKEN_PLAN_CN_API_KEY')
  await mmPlan.rt.addProvider({ provider: 'minimax-token-plan-cn', key: 'sk-cp-test-123' })
  assert.equal(mmPlan.store.MINIMAX_TOKEN_PLAN_CN_API_KEY, 'sk-cp-test-123')
  assert.equal(mmPlan.writes[0][1][0].value.api, 'anthropic-messages')
  assert.equal(mmPlan.writes[0][1][0].value.compat, undefined)
  const m31 = mmPlan.writes[0][1][0].value.models.find(m => m.id === 'MiniMax-M3.1-Flash')
  assert.ok(m31)
  assert.deepEqual(m31.reasoningEfforts, { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' })

  // Z.AI API and Qwen API apply provider-specific thinkingFormat, supportsReasoningEffort, and per-model compat on official endpoints.
  const zai = dsh()
  zai.rt.ctx.llm.discoverModels = async () => []
  await zai.rt.addProvider({ provider: 'zai-api-cn', key: 'zai-test-key' })
  assert.equal(zai.writes[0][1][0].value.baseURL, 'https://open.bigmodel.cn/api/paas/v4')
  assert.equal(zai.writes[0][1][0].value.compat?.thinkingFormat, 'zai')
  assert.equal(zai.writes[0][1][0].value.compat?.supportsReasoningEffort, true)
  assert.deepEqual(zai.writes[0][1][0].value.models.find(m => m.id === 'glm-5.3')?.reasoningEfforts, { low: 'low', high: 'high', max: 'max' })
  assert.deepEqual(zai.writes[0][1][0].value.models.find(m => m.id === 'glm-4.7')?.compat, { supportsReasoningEffort: false })

  // Explicit reasoningEfforts: false overrides starter defaults, and unofficial baseURL omits vendor thinkingFormat/model compat.
  const zaiProxy = dsh()
  await zaiProxy.rt.addProvider({
    provider: 'zai-api',
    key: 'proxy-key',
    config: { baseURL: 'https://proxy.example/v1', models: [{ id: 'glm-5.3', reasoningEfforts: false }, { id: 'glm-4.7' }] },
  })
  assert.equal(zaiProxy.writes[0][1][0].value.compat?.thinkingFormat, undefined)
  assert.equal(zaiProxy.writes[0][1][0].value.compat?.supportsReasoningEffort, undefined)
  assert.equal(zaiProxy.writes[0][1][0].value.models[0].reasoningEfforts, false)
  assert.equal(zaiProxy.writes[0][1][0].value.models[1].compat, undefined)

  const qwen = dsh()
  qwen.rt.ctx.llm.discoverModels = async () => []
  await qwen.rt.addProvider({ provider: 'qwen-cn', key: 'sk-qwen-cn' })
  assert.equal(qwen.writes[0][1][0].value.baseURL, 'https://dashscope.aliyuncs.com/compatible-mode/v1')
  assert.equal(qwen.writes[0][1][0].value.compat?.thinkingFormat, 'qwen')
  assert.equal(qwen.writes[0][1][0].value.compat?.supportsReasoningEffort, true)
  const qwen4 = qwen.writes[0][1][0].value.models.find(m => m.id === 'qwen4-max-preview')
  assert.equal(qwen4?.maxTokens, 393216)
  assert.deepEqual(qwen4?.reasoningEfforts, { low: 'low', medium: 'medium', xhigh: 'xhigh' })
  assert.deepEqual(qwen.writes[0][1][0].value.models.find(m => m.id === 'qwen3.7-plus')?.compat, { supportsReasoningEffort: false })

  // Unofficial custom route sharing a preset id is not branded as official and gets no official keyUrl.
  const customStep = dsh({
    user: {
      providers: {
        stepfun: { displayName: 'Local Proxy', api: 'openai-completions', baseURL: 'https://proxy.example/v1', apiKeyEnv: 'STEPFUN_API_KEY', models: [{ id: 'm1' }] },
      },
    },
  })
  const customDetail = await customStep.rt.providerDetail('stepfun')
  assert.equal(customDetail.preset, undefined)
  assert.equal(customDetail.keyUrl, undefined)
})

test('built-in preset routes satisfy real dsh-llm-pi-ai resolution and emit expected wire reasoning payloads', async (t) => {
  const captured = []
  const server = createServer(async (req, res) => {
    req.setEncoding('utf8')
    let raw = ''
    for await (const chunk of req) raw += chunk
    captured.push({ url: req.url, body: JSON.parse(raw) })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (req.url?.includes('/messages')) {
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'mock', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`)
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`)
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })}\n\n`)
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`)
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } })}\n\n`)
      res.end(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`)
    } else {
      res.write(`data: ${JSON.stringify({ id: 'cmpl_1', object: 'chat.completion.chunk', created: 1, model: 'mock', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\n`)
      res.end('data: [DONE]\n\n')
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const baseLoopback = `http://127.0.0.1:${server.address().port}`

  // Build real profiles via addProvider for every curated preset with starter models.
  const builtProfiles = {}
  for (const preset of builtinPresets()) {
    if (!Array.isArray(preset.models) || preset.models.length === 0) continue
    const f = dsh()
    f.rt.ctx.llm.discoverModels = async () => []
    await f.rt.addProvider({ provider: preset.id, key: `key-${preset.id}` })
    const written = f.writes[0][1][0].value
    // Validate against real PiAiConfig schema with official URLs intact.
    assert.doesNotThrow(() => PiAiConfig({ providers: { [preset.id]: written } }), `${preset.id} passes PiAiConfig`)
    builtProfiles[preset.id] = {
      ...written,
      baseURL: written.api === 'anthropic-messages' ? `${baseLoopback}/${preset.id}` : `${baseLoopback}/${preset.id}/v1`,
      apiKeyEnv: undefined,
    }
  }

  // Also test protocol switching via saveProvider (Anthropic <-> OpenAI) drops incompatible per-model compat cleanly.
  const switchedMm = dsh()
  switchedMm.rt.ctx.llm.discoverModels = async () => []
  await switchedMm.rt.addProvider({ provider: 'minimax-token-plan-cn', key: 'sk-cp-1' })
  await switchedMm.rt.saveProvider({ provider: 'minimax-token-plan-cn', patch: { api: 'openai-completions', baseURL: 'https://api.minimaxi.com/v1' } })
  const mmOpenAiProfile = (await switchedMm.rt.providerDetail('minimax-token-plan-cn'))
  assert.equal(mmOpenAiProfile.models.user.find(m => m.id === 'MiniMax-M3.1-Flash')?.compat, undefined)
  builtProfiles['minimax-switched'] = {
    displayName: 'MiniMax Switched',
    api: 'openai-completions',
    baseURL: `${baseLoopback}/minimax-switched/v1`,
    models: mmOpenAiProfile.models.user,
  }

  const switchedZai = dsh()
  switchedZai.rt.ctx.llm.discoverModels = async () => []
  await switchedZai.rt.addProvider({ provider: 'zai-api-cn', key: 'zai-1' })
  await switchedZai.rt.saveProvider({ provider: 'zai-api-cn', patch: { api: 'anthropic-messages', baseURL: 'https://open.bigmodel.cn/api/anthropic' } })
  const zaiAnthProfile = (await switchedZai.rt.providerDetail('zai-api-cn'))
  assert.equal(zaiAnthProfile.models.user.find(m => m.id === 'glm-4.7')?.compat, undefined)
  builtProfiles['zai-switched'] = {
    displayName: 'Z.AI Switched',
    api: 'anthropic-messages',
    baseURL: `${baseLoopback}/zai-switched`,
    models: zaiAnthProfile.models.user,
  }

  // Mount real dsh-llm + dsh-llm-pi-ai with every built profile and verify strict resolution + outbound wire payloads.
  const root = new Context()
  await root.plugin(LlmRuntime)
  await root.plugin(PiAiPlugin, {
    providers: Object.fromEntries(
      Object.entries(builtProfiles).map(([id, profile]) => [id, { ...profile, apiKeyEnv: 'TEST_WIRE_KEY' }]),
    ),
  })
  await new Promise(resolve => root.inject(['llm'], resolve))
  t.after(() => root.fiber.dispose())

  // Every route must resolve cleanly with zero modelErrors.
  for (const entry of root.llm.listConfigurableProviders()) {
    if (Object.hasOwn(builtProfiles, entry.provider)) {
      assert.equal(entry.error, undefined, `${entry.provider} resolved cleanly without PiAiCatalogError`)
    }
  }

  const runStream = async (provider, model, reasoningEffort) => {
    const prevEnv = process.env.TEST_WIRE_KEY
    process.env.TEST_WIRE_KEY = 'test-wire-secret'
    try {
      const before = captured.length
      const events = []
      const stream = root.llm.stream({
        provider,
        model,
        system: 'Be brief.',
        messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      })
      for await (const event of stream) events.push(event)
      assert.equal(captured.length, before + 1, `${provider}/${model} issued one HTTP request; events=${JSON.stringify(events)}`)
      return captured.at(-1).body
    } finally {
      if (prevEnv === undefined) delete process.env.TEST_WIRE_KEY
      else process.env.TEST_WIRE_KEY = prevEnv
    }
  }

  // 1. Z.AI glm-5.3 sends thinking + reasoning_effort (high / max); glm-4.7 sends thinking ONLY (no reasoning_effort).
  const zai53High = await runStream('zai-api-cn', 'glm-5.3', 'high')
  assert.deepEqual(zai53High.thinking, { type: 'enabled', clear_thinking: false })
  assert.equal(zai53High.reasoning_effort, 'high')
  const zai53Max = await runStream('zai-api-cn', 'glm-5.3', 'max')
  assert.equal(zai53Max.reasoning_effort, 'max')
  const zai47High = await runStream('zai-api-cn', 'glm-4.7', 'high')
  assert.deepEqual(zai47High.thinking, { type: 'enabled', clear_thinking: false })
  assert.equal(zai47High.reasoning_effort, undefined)
  const zai47Off = await runStream('zai-api-cn', 'glm-4.7', 'off')
  assert.deepEqual(zai47Off.thinking, { type: 'disabled' })
  assert.equal(zai47Off.reasoning_effort, undefined)

  // 2. Qwen qwen4-max-preview sends enable_thinking + reasoning_effort; qwen3.7-plus sends enable_thinking ONLY.
  const qwen4Xhigh = await runStream('qwen-cn', 'qwen4-max-preview', 'xhigh')
  assert.equal(qwen4Xhigh.enable_thinking, true)
  assert.equal(qwen4Xhigh.reasoning_effort, 'xhigh')
  const qwen37High = await runStream('qwen-cn', 'qwen3.7-plus', 'high')
  assert.equal(qwen37High.enable_thinking, true)
  assert.equal(qwen37High.reasoning_effort, undefined)
  const qwen37Off = await runStream('qwen-cn', 'qwen3.7-plus', 'off')
  assert.equal(qwen37Off.enable_thinking, false)
  assert.equal(qwen37Off.reasoning_effort, undefined)

  // 3. MiniMax Token Plan (Anthropic): M3.1-Flash sends adaptive thinking + output_config.effort; M3 uses budget thinking.
  const mm31Xhigh = await runStream('minimax-token-plan-cn', 'MiniMax-M3.1-Flash', 'xhigh')
  assert.equal(mm31Xhigh.thinking?.type, 'adaptive')
  assert.deepEqual(mm31Xhigh.output_config, { effort: 'xhigh' })
  const mm31Max = await runStream('minimax-token-plan-cn', 'MiniMax-M3.1-Flash', 'max')
  assert.equal(mm31Max.thinking?.type, 'adaptive')
  assert.deepEqual(mm31Max.output_config, { effort: 'max' })
  const mm3High = await runStream('minimax-token-plan-cn', 'MiniMax-M3', 'high')
  assert.equal(mm3High.thinking?.type, 'enabled')
  assert.ok(mm3High.thinking?.budget_tokens > 0)
  assert.equal(mm3High.output_config, undefined)

  // 4. Kimi Code Global kimi-for-coding sends reasoning_effort: 'max'.
  const kimiMax = await runStream('kimi-coding-global', 'kimi-for-coding', 'max')
  assert.equal(kimiMax.reasoning_effort, 'max')

  // 5. BaseURL-only official <-> proxy edits reconcile both route compat and starter model compat.
  const zaiMove = dsh()
  zaiMove.rt.ctx.llm.discoverModels = async () => []
  await zaiMove.rt.addProvider({ provider: 'zai-api-cn', key: 'zai-move-key' })
  // Official -> proxy: strips vendor thinkingFormat, supportsReasoningEffort, and glm-4.7 per-model compat.
  await zaiMove.rt.saveProvider({ provider: 'zai-api-cn', patch: { baseURL: 'https://proxy.example/v1' } })
  const zaiAtProxy = zaiMove.rt.ctx.get('settings').describe().find(item => item.ns === 'llm-pi-ai').user.providers['zai-api-cn']
  assert.equal(zaiAtProxy.compat?.thinkingFormat, undefined)
  assert.equal(zaiAtProxy.compat?.supportsReasoningEffort, undefined)
  assert.equal(zaiAtProxy.models.find(m => m.id === 'glm-4.7')?.compat, undefined)
  // Proxy -> official: restores vendor thinkingFormat, supportsReasoningEffort, and glm-4.7 per-model compat.
  await zaiMove.rt.saveProvider({ provider: 'zai-api-cn', patch: { baseURL: 'https://open.bigmodel.cn/api/paas/v4' } })
  const zaiRestored = zaiMove.rt.ctx.get('settings').describe().find(item => item.ns === 'llm-pi-ai').user.providers['zai-api-cn']
  assert.equal(zaiRestored.compat?.thinkingFormat, 'zai')
  assert.equal(zaiRestored.compat?.supportsReasoningEffort, true)
  assert.deepEqual(zaiRestored.models.find(m => m.id === 'glm-4.7')?.compat, { supportsReasoningEffort: false })

  // MiniMax official -> proxy -> official reconciles MiniMax-M3.1-Flash adaptive thinking compat.
  const mmMove = dsh()
  mmMove.rt.ctx.llm.discoverModels = async () => []
  await mmMove.rt.addProvider({ provider: 'minimax-token-plan-cn', key: 'sk-cp-move' })
  await mmMove.rt.saveProvider({ provider: 'minimax-token-plan-cn', patch: { baseURL: 'https://proxy.example/anthropic' } })
  const mmAtProxy = mmMove.rt.ctx.get('settings').describe().find(item => item.ns === 'llm-pi-ai').user.providers['minimax-token-plan-cn']
  assert.equal(mmAtProxy.models.find(m => m.id === 'MiniMax-M3.1-Flash')?.compat, undefined)
  await mmMove.rt.saveProvider({ provider: 'minimax-token-plan-cn', patch: { baseURL: 'https://api.minimaxi.com/anthropic' } })
  const mmRestored = mmMove.rt.ctx.get('settings').describe().find(item => item.ns === 'llm-pi-ai').user.providers['minimax-token-plan-cn']
  assert.deepEqual(mmRestored.models.find(m => m.id === 'MiniMax-M3.1-Flash')?.compat, { forceAdaptiveThinking: true })

  // Resetting a user proxy baseURL back to an inherited official base-layer URL via null/empty restores official compat.
  const inheritedZai = dsh({
    base: {
      providers: {
        'zai-api-cn': {
          displayName: 'Zhipu (GLM) CN',
          api: 'openai-completions',
          baseURL: 'https://open.bigmodel.cn/api/paas/v4',
          models: [{ id: 'glm-5.3' }, { id: 'glm-4.7', compat: { supportsReasoningEffort: false } }],
        },
      },
    },
    user: {
      providers: {
        'zai-api-cn': {
          api: 'openai-completions',
          baseURL: 'https://proxy.example/v1',
          compat: { supportsDeveloperRole: false, supportsStore: false, maxTokensField: 'max_tokens', requiresReasoningContentOnAssistantMessages: true },
          models: [{ id: 'glm-5.3' }, { id: 'glm-4.7' }],
        },
      },
    },
  })
  await inheritedZai.rt.saveProvider({ provider: 'zai-api-cn', patch: { baseURL: null } })
  const afterReset = inheritedZai.rt.ctx.get('settings').describe().find(item => item.ns === 'llm-pi-ai').user.providers['zai-api-cn']
  assert.equal(afterReset.compat?.thinkingFormat, 'zai')
  assert.equal(afterReset.compat?.supportsReasoningEffort, true)
  assert.deepEqual(afterReset.models.find(m => m.id === 'glm-4.7')?.compat, { supportsReasoningEffort: false })
})
