import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Config as PiAiConfig } from '@deepseek-ai/dsh-llm-pi-ai'
import { install as installModels } from '../src/host/models.js'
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
  assert.deepEqual(view.addable, [{ id: 'anthropic', name: 'anthropic' }])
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
