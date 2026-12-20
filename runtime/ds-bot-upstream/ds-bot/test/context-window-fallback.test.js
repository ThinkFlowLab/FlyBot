import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import * as PiAiPlugin from '@deepseek-ai/dsh-llm-pi-ai'
import { install as installContextRuntime, isTokenContextOverflow, parseContextWindowLimit } from '../src/host/context-runtime.js'
import { install as installModels } from '../src/host/models.js'
import { install as installParts } from '../src/host/parts.js'
import { DEEPSEEK_DEFAULTS, PI_AI_DEFAULTS, install as installProviders } from '../src/host/providers.js'
import { DEFAULT_WINDOW, linesFor } from '../src/host/steward.js'
import { fakeContext } from './fake-ctx.js'

test('undeclared model window defaults are conservative (128k) instead of inflated 500k/1M', async () => {
  assert.equal(DEFAULT_WINDOW, 128_000)
  assert.equal(PI_AI_DEFAULTS.contextWindow, 128_000)
  assert.equal(DEEPSEEK_DEFAULTS.contextWindow, 128_000)
  assert.ok(PI_AI_DEFAULTS.maxTokens < PI_AI_DEFAULTS.contextWindow)
  assert.ok(DEEPSEEK_DEFAULTS.maxTokens < DEEPSEEK_DEFAULTS.contextWindow)

  // Steward fallback uses 128k -> check line ~102.4k instead of 400k.
  const fallbackLines = linesFor({})
  assert.equal(fallbackLines.window, 128_000)
  assert.equal(fallbackLines.check, 102_400)
  assert.equal(fallbackLines.hard, 121_600)

  // providerDetail preserves explicit profile.defaultContextWindow (e.g. DeepSeek 1M),
  // and falls back to conservative 128k when omitted.
  const services = {
    settings: {
      describe: () => [
        { ns: 'llm-deepseek', revision: 0, value: { defaultContextWindow: 1_000_000, maxTokens: 256_000 }, user: {}, base: { defaultContextWindow: 1_000_000, maxTokens: 256_000 } },
        { ns: 'llm-pi-ai', revision: 0, value: { providers: { ollama: { api: 'openai-completions', baseURL: 'http://127.0.0.1:11434/v1', models: [{ id: 'qwen3' }] } } }, user: { providers: { ollama: { api: 'openai-completions', baseURL: 'http://127.0.0.1:11434/v1', models: [{ id: 'qwen3' }] } } }, base: {} },
      ],
      mutate: async () => {},
    },
    credentials: { describe: async () => ({ configured: true, writable: true }) },
  }
  const ctx = {
    on: () => () => {},
    get: name => services[name],
    llm: {
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }, { id: 'ollama', name: 'Ollama' }],
      listModels: async () => [],
      listConfigurableProviders: () => [
        { provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: 'llm-deepseek', settingsPath: [] },
        { provider: 'ollama', displayName: 'Ollama', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'ollama'], declared: true },
      ],
      discoverModels: async () => [],
    },
  }
  const rt = { ctx, state: { bots: {} } }
  installModels(rt)
  installProviders(rt)

  const dsDetail = await rt.providerDetail('deepseek-official')
  assert.equal(dsDetail.models.defaults.contextWindow, 1_000_000, 'explicit DeepSeek profile defaultContextWindow is preserved')

  const ollamaDetail = await rt.providerDetail('ollama')
  assert.equal(ollamaDetail.models.defaults.contextWindow, 128_000, 'undeclared custom pi-ai route defaults to conservative 128k')
  assert.equal(ollamaDetail.models.defaults.maxTokens, 16_384)
})

test('parseContextWindowLimit extracts real provider limits without misparsing input sizes, status codes, rate limits, or output limits', () => {
  assert.equal(parseContextWindowLimit("This model's maximum context length is 128000 tokens. However, your messages resulted in 135000 tokens."), 128_000)
  assert.equal(parseContextWindowLimit('prompt is too long: 210500 tokens > 200000 maximum'), 200_000)
  assert.equal(parseContextWindowLimit('The input token count (150000) exceeds the maximum number of tokens allowed (128000).'), 128_000)
  assert.equal(parseContextWindowLimit('Request exceeds context window of 32,768 tokens'), 32_768)
  assert.equal(parseContextWindowLimit('context size (8192) exceeded'), 8_192)
  assert.equal(parseContextWindowLimit('Input exceeds token limit of 65,536'), 65_536)
  assert.equal(parseContextWindowLimit('Prompt exceeds the limit of 128,000 tokens'), 128_000)
  assert.equal(parseContextWindowLimit('prompt limit is 32768 tokens'), 32_768)
  assert.equal(parseContextWindowLimit('input token limit is 32768'), 32_768)
  assert.equal(parseContextWindowLimit('413 Payload Too Large: maximum context length is 32768 tokens'), 32_768)
  assert.equal(parseContextWindowLimit('input length and max_tokens exceed context limit: 200000'), 200_000)

  // Non-context limits, byte/character payload limits, and bare HTTP/payload rejections must NOT be parsed as context windows.
  assert.equal(parseContextWindowLimit('413 Payload Too Large'), undefined)
  assert.equal(parseContextWindowLimit('413 request body too large; input limit is 32768 bytes'), undefined)
  assert.equal(parseContextWindowLimit('413 Payload Too Large: request body limit is 1048576 bytes'), undefined)
  assert.equal(parseContextWindowLimit('input limit is 32768 bytes'), undefined)
  assert.equal(parseContextWindowLimit('prompt limit is 32768 characters'), undefined)
  assert.equal(parseContextWindowLimit('input limit is 65536 chars'), undefined)
  assert.equal(parseContextWindowLimit('context size limit is 32768 bytes'), undefined)
  assert.equal(parseContextWindowLimit('input limit is 32768'), undefined)
  assert.equal(parseContextWindowLimit('max_tokens 4096 is too large'), undefined)
  assert.equal(parseContextWindowLimit('rate limit is 10000 tokens per minute'), undefined)
  assert.equal(parseContextWindowLimit('completion limit of 4096 tokens'), undefined)
  assert.equal(parseContextWindowLimit('output token limit is 4096'), undefined)
  assert.equal(parseContextWindowLimit('completion token limit of 4096'), undefined)
  assert.equal(parseContextWindowLimit('organization TPM limit is 50000 tokens'), undefined)
  assert.equal(parseContextWindowLimit('RPM limit of 10000 tokens'), undefined)
  assert.equal(parseContextWindowLimit('prompt rate limit is 10000 tokens per minute'), undefined)
  assert.equal(parseContextWindowLimit('input token limit is 30000 TPM'), undefined)
  assert.equal(parseContextWindowLimit('Request exceeds the limit of 128,000 tokens'), undefined)
  assert.equal(parseContextWindowLimit(''), undefined)
})

test('ContextRuntime resolves default/config/declared windows cleanly and learns per-model overflow ceilings', async () => {
  const makeRt = ({ declaredWindow, configContextWindow } = {}) => {
    const ctx = fakeContext()
    ctx.llm = {
      resolveModelInfo: async () => (declaredWindow !== undefined ? { context: { contextWindow: declaredWindow }, defaultMaxTokens: 4_000 } : { defaultMaxTokens: 4_000 }),
    }
    const rt = { ctx, config: configContextWindow !== undefined ? { contextWindow: configContextWindow } : {}, state: {} }
    return installContextRuntime(rt)
  }

  const session = { id: 's1', requestHeader: () => ({ config: { provider: 'openrouter', model: 'qwen-32k' } }) }

  // 1) Undeclared model -> conservative 128k tagged source:'default'.
  const crDefault = makeRt()
  const winDefault = await crDefault.resolveWindow(session)
  assert.deepEqual(winDefault, { window: 128_000, reserve: 4_000, source: 'default', reported: false })
  const linesDefault = await crDefault.linesForSession(session)
  assert.equal(linesDefault.window, 128_000)
  assert.equal(linesDefault.source, 'default')

  // 2) Explicit config.contextWindow is respected when model omits metadata.
  const crConfig = makeRt({ configContextWindow: 64_000 })
  const winConfig = await crConfig.resolveWindow(session)
  assert.deepEqual(winConfig, { window: 64_000, reserve: 4_000, source: 'config', reported: false })

  // 3) Model-declared window is preserved (e.g. 1M model).
  const crDeclared = makeRt({ declaredWindow: 1_000_000, configContextWindow: 64_000 })
  const winDeclared = await crDeclared.resolveWindow(session)
  assert.deepEqual(winDeclared, { window: 1_000_000, reserve: 4_000, source: 'model-declared', reported: false })

  // 4) Adaptive ceiling learning from explicit error limit clamps even a declared 1M window.
  const learned1 = crDeclared.learnWindowCeiling({ provider: 'openrouter', model: 'qwen-32k' }, {
    message: "This model's maximum context length is 32768 tokens. However, you requested 40000 tokens.",
    lastInputTokens: 40_000,
  })
  assert.equal(learned1, 32_768)
  const winAfterError = await crDeclared.resolveWindow(session)
  assert.equal(winAfterError.window, 32_768)
  assert.equal(winAfterError.source, 'learned')

  // 5) Without a number in the error message, falls back to Math.floor(lastInputTokens * 0.9) and tightens monotonically
  // only when genuine token/context overflow evidence is present.
  const learned2 = crDefault.learnWindowCeiling({ provider: 'openrouter', model: 'qwen-32k' }, {
    message: 'context length exceeded',
    lastInputTokens: 50_000,
  })
  assert.equal(learned2, 45_000)
  assert.equal((await crDefault.resolveWindow(session)).window, 45_000)
  // A larger estimate later never inflates the learned ceiling back up.
  assert.equal(crDefault.learnWindowCeiling({ provider: 'openrouter', model: 'qwen-32k' }, { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'too big', lastInputTokens: 90_000 }), 45_000)
  // A smaller genuine overflow tightens it further.
  assert.equal(crDefault.learnWindowCeiling({ provider: 'openrouter', model: 'qwen-32k' }, { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'too big', lastInputTokens: 30_000 }), 27_000)
  assert.equal((await crDefault.resolveWindow(session)).window, 27_000)

  // Other models on the same provider stay unaffected.
  const otherSession = { id: 's2', requestHeader: () => ({ config: { provider: 'openrouter', model: 'other-model' } }) }
  assert.equal((await crDefault.resolveWindow(otherSession)).window, 128_000)
})

test('bare HTTP 413 / byte-payload errors never poison learned token-window ceilings, while explicit 413 token limits still learn', async () => {
  assert.equal(isTokenContextOverflow({ code: 'INVALID_REQUEST', status: 413, message: '413 Payload Too Large' }), false)
  assert.equal(isTokenContextOverflow({ code: 'INVALID_REQUEST', status: 413, message: 'Request entity too large (body size exceeds 10MB)' }), false)
  assert.equal(isTokenContextOverflow({ code: 'INVALID_REQUEST', message: 'rate limit is 10000 tokens per minute' }), false)
  assert.equal(isTokenContextOverflow({ code: 'CONTEXT_WINDOW_EXCEEDED', message: 'request rejected' }), true)
  assert.equal(isTokenContextOverflow({ code: 'INVALID_REQUEST', message: 'context length exceeded' }), true)

  const makeHarness = ({ declaredWindow = 128_000, currentTokens = 20_000 } = {}) => {
    const ctx = fakeContext({
      services: {
        tokenMeter: {
          measure: () => ({ totalTokens: currentTokens }),
          estimateMessage: msg => Math.ceil((msg.content ?? []).map(b => b.text ?? '').join('').length / 4),
        },
      },
    })
    ctx.sessions = { flush: async () => {} }
    ctx.workspaceRegistry = { archiveSession: async () => {} }
    ctx.llm = {
      resolveModelInfo: async () => ({ context: { contextWindow: declaredWindow }, defaultMaxTokens: 4_000 }),
    }
    const bot = { id: 'b1', name: 'Kai', sessionId: 's1', model: 'gateway/vision-128k', segments: [] }
    const session = {
      id: 's1',
      header: { cwd: '/tmp/team' },
      requestHeader: () => ({ config: { provider: 'gateway', model: 'vision-128k' } }),
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'image turn' }], source: { kind: 'user' } }],
      toolHistory: () => [],
    }
    const agent = {
      id: 's1', session, status: 'idle',
      whenIdle: async () => {},
      runMaintenance: async job => job(AbortSignal.timeout(5_000)),
      inbox: { nextStep: [], nextTurn: [] },
      followup: () => {},
      send: async () => {},
    }
    const fresh = {
      id: 's2',
      session: { id: 's2', header: { cwd: '/tmp/team' }, requestHeader: () => ({ config: { provider: 'gateway', model: 'vision-128k' } }), deriveMessages: () => [], toolHistory: () => [] },
      status: 'idle',
      whenIdle: async () => {},
      runMaintenance: async job => job(AbortSignal.timeout(5_000)),
      inbox: { nextStep: [], nextTurn: [] },
      followup: () => {},
      send: async () => {},
    }
    const live = new Map()
    const rt = {
      ctx, home: '/unused', config: {},
      state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
      warn: () => {}, load: async () => {}, save: async () => {}, readOnly: () => undefined,
      botOf: id => rt.state.bots[id], roomOf: () => undefined, selfOf: () => 'b1',
      chatOf: () => bot.sessionId, sessionOfRoom: () => undefined,
      isBotSession: id => ['s1', 's2'].includes(id), isLocalAgentRef: () => false, isLocalAgentRoute: () => false,
      chatOwners: new Map([['s1', 'b1']]), groupOwners: new Map(), pastOwners: new Map(), roomOwners: new Map(),
      live, liveOf: id => (live.has(id) ? live.get(id) : (live.set(id, { joined: [] }), live.get(id))),
      teamTools: [], groupSessionsOf: () => [], unreadOf: () => [],
      eventsBackwards: async function* (_sid, _sig, _pages, scan) {
        yield { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'image turn' }], source: { kind: 'user' } } }
        if (scan) scan.complete = true
      },
      resolveAgent: async id => (id === 's2' ? fresh : agent),
      createSession: async () => 's2',
      desiredModel: async subject => subject.model,
      desiredEffort: async () => undefined,
      selectSessionModel: async () => {}, applyPermission: async () => {}, ensureCapabilities: async () => {},
      renewMemory: () => {}, moveSchedules: async () => {}, deliver: async () => {},
      teamFolder: () => '/tmp/team', workDirOf: () => '/tmp/team', isFolder: async () => true,
      roomProgress: new Map(),
    }
    installParts(rt)
    const fireRequestError = async (failure) => {
      const reqErrListeners = ctx.listeners.get('agent/request-error') ?? []
      const payload = { agent, failure }
      const dispatch = i => (i < reqErrListeners.length ? reqErrListeners[i](payload, () => dispatch(i + 1)) : Promise.resolve(undefined))
      await dispatch(0)
    }
    return { rt, session, fresh, fireRequestError }
  }

  // (a) Bare HTTP 413 Payload Too Large at 20k tokens (e.g. large image attachment)
  // must NOT lower/poison the 128k model's resolved window.
  const bare413 = makeHarness({ declaredWindow: 128_000, currentTokens: 20_000 })
  await bare413.fireRequestError({ code: 'INVALID_REQUEST', status: 413, message: '413 Payload Too Large' })
  assert.equal(bare413.rt.contextRuntime.learnedCeilingOf('gateway', 'vision-128k'), undefined)
  const resolvedAfterBare413 = await bare413.rt.contextRuntime.resolveWindow(bare413.fresh.session)
  assert.equal(resolvedAfterBare413.window, 128_000)
  assert.equal(resolvedAfterBare413.source, 'model-declared')

  // Also verify request entity / body size rejections do not poison ceilings directly.
  assert.equal(bare413.rt.contextRuntime.learnWindowCeiling({ provider: 'gateway', model: 'vision-128k' }, {
    code: 'INVALID_REQUEST',
    status: 413,
    message: 'Request entity too large: body size limit exceeded',
    lastInputTokens: 20_000,
  }), undefined)
  assert.equal((await bare413.rt.contextRuntime.resolveWindow(bare413.fresh.session)).window, 128_000)

  // (b) A 413 that explicitly reports a context window token limit MUST still learn 32,768.
  const explicit413 = makeHarness({ declaredWindow: 128_000, currentTokens: 40_000 })
  await explicit413.fireRequestError({
    code: 'INVALID_REQUEST',
    status: 413,
    message: "413 Payload Too Large: This model's maximum context length is 32768 tokens.",
  })
  const resolvedAfterExplicit413 = await explicit413.rt.contextRuntime.resolveWindow(explicit413.fresh.session)
  assert.equal(resolvedAfterExplicit413.window, 32_768)
  assert.equal(resolvedAfterExplicit413.source, 'learned')

  // (c) Standalone max_tokens / output-limit config error mentioning maximum context length
  // must NOT trigger overflow recovery or learn a ceiling.
  const outputConfig = makeHarness({ declaredWindow: 128_000, currentTokens: 20_000 })
  await outputConfig.fireRequestError({
    code: 'INVALID_REQUEST',
    status: 400,
    message: '400 max_tokens is too large: maximum context length is 32768 tokens',
  })
  assert.equal(outputConfig.rt.liveOf('s1').switched, undefined)
  assert.equal(outputConfig.rt.contextRuntime.learnedCeilingOf('gateway', 'vision-128k'), undefined)
})

test('learned ceilings reset cleanly on provider endpoint/metadata updates without wiping unrelated pi-ai providers', async () => {
  let providerUrl = 'http://old-gateway.example:8000/v1'
  let otherUrl = 'http://other.example:8000/v1'
  let revision = 1
  const fullCompat = { supportsDeveloperRole: false, supportsStore: false, maxTokensField: 'max_tokens', requiresReasoningContentOnAssistantMessages: true }
  const settings = {
    describe: () => [
      {
        ns: 'llm-pi-ai',
        revision,
        value: {
          providers: {
            gateway: { api: 'openai-completions', baseURL: providerUrl, compat: fullCompat, models: [{ id: 'qwen-32k' }] },
            other: { api: 'openai-completions', baseURL: otherUrl, compat: fullCompat, models: [{ id: 'llama-32k' }] },
          },
        },
        user: {
          providers: {
            gateway: { api: 'openai-completions', baseURL: providerUrl, compat: fullCompat, models: [{ id: 'qwen-32k' }] },
            other: { api: 'openai-completions', baseURL: otherUrl, compat: fullCompat, models: [{ id: 'llama-32k' }] },
          },
        },
        base: {},
      },
    ],
    mutate: async (_ns, ops) => {
      for (const op of ops) {
        if (op.op === 'set' && op.path.join('.') === 'providers.gateway.baseURL') providerUrl = op.value
        if (op.op === 'set' && op.path.join('.') === 'providers.other.baseURL') otherUrl = op.value
      }
      revision += 1
      // Mirror real DSH SettingsForms.write() + PiAiPlugin reconciliation: both
      // shared-namespace events fire before saveProvider's finally block runs.
      for (const fn of ctx.listeners.get('llm/adapters-updated') ?? []) await fn()
      for (const fn of ctx.listeners.get('settings/document-updated') ?? []) fn('llm-pi-ai', revision)
    },
  }
  const credentials = { describe: async () => ({ configured: true, writable: true }) }
  const ctx = fakeContext({ services: { settings, credentials } })
  let declaredWindow = 128_000
  ctx.llm = {
    listProviders: () => [{ id: 'gateway', name: 'Gateway' }, { id: 'other', name: 'Other' }, { id: 'custom-unconfigured', name: 'Custom' }],
    listModels: async provider => (provider === 'gateway' ? [{ id: 'qwen-32k' }] : [{ id: 'llama-32k' }]),
    listConfigurableProviders: () => [
      { provider: 'gateway', displayName: 'Gateway', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'gateway'], declared: true },
      { provider: 'other', displayName: 'Other', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'other'], declared: true },
    ],
    discoverModels: async () => [],
    resolveModelInfo: async (provider) => ({ context: { contextWindow: provider === 'gateway' ? declaredWindow : 128_000 }, defaultMaxTokens: 4_000 }),
  }
  const rt = { ctx, config: {}, state: { bots: {} } }
  installModels(rt)
  installProviders(rt)
  const cr = installContextRuntime(rt)

  const gwSession = { id: 's-gw', requestHeader: () => ({ config: { provider: 'gateway', model: 'qwen-32k' } }) }
  const otherSession = { id: 's-other', requestHeader: () => ({ config: { provider: 'other', model: 'llama-32k' } }) }
  const customSession = { id: 's-custom', requestHeader: () => ({ config: { provider: 'custom-unconfigured', model: 'm1' } }) }

  // Learn ceilings for both pi-ai providers plus a non-settings custom adapter.
  cr.learnWindowCeiling({ provider: 'gateway', model: 'qwen-32k' }, { message: 'maximum context length is 32768 tokens' })
  cr.learnWindowCeiling({ provider: 'other', model: 'llama-32k' }, { message: 'maximum context length is 16384 tokens' })
  cr.learnWindowCeiling({ provider: 'custom-unconfigured', model: 'm1' }, { message: 'maximum context length is 24576 tokens' })
  assert.equal((await cr.resolveWindow(gwSession)).window, 32_768)
  assert.equal((await cr.resolveWindow(otherSession)).window, 16_384)
  assert.equal((await cr.resolveWindow(customSession)).window, 24_576)

  // 1) Saving gateway (which fires shared-namespace settings/document-updated('llm-pi-ai') AND
  // llm/adapters-updated) clears gateway's learned ceiling without wiping unchanged `other`.
  await rt.saveProvider({ provider: 'gateway', revision, patch: { baseURL: 'http://new-gateway.example:8000/v1' } })
  const gwAfterSave = await cr.resolveWindow(gwSession)
  assert.equal(gwAfterSave.window, 128_000)
  assert.equal(gwAfterSave.source, 'model-declared')
  assert.equal((await cr.resolveWindow(otherSession)).window, 16_384, 'unrelated pi-ai provider keeps its learned ceiling across real settings/document-updated')
  assert.equal((await cr.resolveWindow(customSession)).window, 128_000, 'non-settings adapter clears on llm/adapters-updated')

  // 2) Provider-scoped clearLearnedCeiling(provider) clears only that provider.
  cr.learnWindowCeiling({ provider: 'gateway', model: 'qwen-32k' }, { message: 'maximum context length is 32768 tokens' })
  cr.clearLearnedCeiling('other')
  assert.equal((await cr.resolveWindow(otherSession)).window, 128_000)
  assert.equal((await cr.resolveWindow(gwSession)).window, 32_768)

  // 3) Changing model's declared metadata window invalidates the stale learned ceiling automatically.
  declaredWindow = 65_536
  const gwAfterMetadataFix = await cr.resolveWindow(gwSession)
  assert.equal(gwAfterMetadataFix.window, 65_536)
  assert.equal(gwAfterMetadataFix.source, 'model-declared')

  // 4) External config change to gateway + `settings/document-updated('llm-pi-ai')` clears ONLY gateway,
  // preserving `other`'s learned ceiling.
  cr.learnWindowCeiling({ provider: 'gateway', model: 'qwen-32k' }, { message: 'maximum context length is 32768 tokens' })
  cr.learnWindowCeiling({ provider: 'other', model: 'llama-32k' }, { message: 'maximum context length is 16384 tokens' })
  providerUrl = 'http://external-edit-gateway.example:8000/v1'
  for (const fn of ctx.listeners.get('settings/document-updated') ?? []) fn('llm-pi-ai', revision + 1)
  assert.equal((await cr.resolveWindow(gwSession)).window, 65_536, 'modified gateway clears on settings/document-updated')
  assert.equal((await cr.resolveWindow(otherSession)).window, 16_384, 'unchanged sibling provider survives shared-namespace settings update')

  // 5) `llm/adapters-updated` clears a non-settings adapter while preserving unchanged pi-ai providers.
  cr.learnWindowCeiling({ provider: 'custom-unconfigured', model: 'm1' }, { message: 'maximum context length is 24576 tokens' })
  for (const fn of ctx.listeners.get('llm/adapters-updated') ?? []) await fn()
  assert.equal((await cr.resolveWindow(customSession)).window, 128_000)
  assert.equal((await cr.resolveWindow(otherSession)).window, 16_384, 'unchanged pi-ai provider survives llm/adapters-updated')
})

test('parts.js agent/request-error learns overflow ceiling on CONTEXT_WINDOW_EXCEEDED and applies it immediately to steward lines', async () => {
  let currentTokens = 40_000
  const ctx = fakeContext({
    services: {
      tokenMeter: {
        measure: () => ({ totalTokens: currentTokens }),
        estimateMessage: msg => Math.ceil((msg.content ?? []).map(b => b.text ?? '').join('').length / 4),
      },
    },
  })
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  // Adapter reports an inflated 1M context window for an undeclared 32k BYOK model.
  ctx.llm = {
    resolveModelInfo: async () => ({ context: { contextWindow: 1_000_000 }, defaultMaxTokens: 4_000 }),
  }

  const bot = { id: 'b1', name: 'Kai', sessionId: 's1', model: 'byok/local-32k', segments: [] }
  const session = {
    id: 's1',
    header: { cwd: '/tmp/team' },
    requestHeader: () => ({ config: { provider: 'byok', model: 'local-32k' } }),
    deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }],
    toolHistory: () => [],
  }
  const agent = {
    id: 's1', session, status: 'idle',
    whenIdle: async () => {},
    runMaintenance: async job => job(AbortSignal.timeout(5_000)),
    inbox: { nextStep: [], nextTurn: [] },
    followup: () => {},
    send: async () => {},
  }
  const fresh = {
    id: 's2',
    session: { id: 's2', header: { cwd: '/tmp/team' }, requestHeader: () => ({ config: { provider: 'byok', model: 'local-32k' } }), deriveMessages: () => [], toolHistory: () => [] },
    status: 'idle',
    whenIdle: async () => {},
    runMaintenance: async job => job(AbortSignal.timeout(5_000)),
    inbox: { nextStep: [], nextTurn: [] },
    followup: () => {},
    send: async () => {},
  }
  const live = new Map()
  const rt = {
    ctx, home: '/unused', config: {},
    state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
    warn: () => {}, load: async () => {}, save: async () => {}, readOnly: () => undefined,
    ownRequest: () => false,
    botOf: id => rt.state.bots[id], roomOf: () => undefined, selfOf: () => 'b1',
    chatOf: () => bot.sessionId, sessionOfRoom: () => undefined,
    isBotSession: id => ['s1', 's2'].includes(id), isLocalAgentRef: () => false, isLocalAgentRoute: () => false,
    chatOwners: new Map([['s1', 'b1']]), groupOwners: new Map(), pastOwners: new Map(), roomOwners: new Map(),
    live, liveOf: id => (live.has(id) ? live.get(id) : (live.set(id, { joined: [] }), live.get(id))),
    teamTools: [], groupSessionsOf: () => [], unreadOf: () => [],
    eventsBackwards: async function* (_sid, _sig, _pages, scan) {
      yield { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } } }
      if (scan) scan.complete = true
    },
    resolveAgent: async id => (id === 's2' ? fresh : agent),
    createSession: async () => 's2',
    desiredModel: async subject => subject.model,
    desiredEffort: async () => undefined,
    selectSessionModel: async () => {}, applyPermission: async () => {}, ensureCapabilities: async () => {},
    renewMemory: () => {}, moveSchedules: async () => {}, deliver: async () => {},
    teamFolder: () => '/tmp/team', workDirOf: () => '/tmp/team', isFolder: async () => true,
    roomProgress: new Map(),
  }
  installParts(rt)

  // Before overflow: steward sees the inflated 1M window.
  const before = await rt.contextRuntime.linesForSession(session)
  assert.equal(before.window, 1_000_000)

  // Trigger CONTEXT_WINDOW_EXCEEDED reporting 32,768 limit.
  const reqErrListeners = ctx.listeners.get('agent/request-error') ?? []
  const payload = {
    agent,
    failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: "This model's maximum context length is 32768 tokens." },
  }
  const dispatch = i => (i < reqErrListeners.length ? reqErrListeners[i](payload, () => dispatch(i + 1)) : Promise.resolve(undefined))
  await dispatch(0)

  // Immediately after overflow: contextRuntime learned 32,768 so Part 2's steward triggers at ~23k instead of 796k!
  const after = await rt.contextRuntime.linesForSession(fresh.session)
  assert.equal(after.window, 32_768)
  assert.equal(after.source, 'learned')
  assert.equal(after.usable, 28_768)
  assert.equal(after.check, Math.floor(28_768 * 0.8))
  currentTokens = 25_000
  assert.ok(currentTokens >= after.check && currentTokens < after.hard, 'Part 2 triggers steward cleanly before overflowing again')
})

test('real DSH pi-ai adapter HTTP 413 (mapped to CONTEXT_WINDOW_EXCEEDED) and byte-limit 413 never poison learned ceilings', async (t) => {
  // Unit assertions for HTTP 413 / byte-limit failures that arrive WITH code === 'CONTEXT_WINDOW_EXCEEDED'.
  assert.equal(isTokenContextOverflow({ code: 'CONTEXT_WINDOW_EXCEEDED', message: '413 Payload Too Large' }), false)
  assert.equal(isTokenContextOverflow({ code: 'CONTEXT_WINDOW_EXCEEDED', status: 413, message: 'request rejected' }), false)
  assert.equal(isTokenContextOverflow({ code: 'CONTEXT_WINDOW_EXCEEDED', message: '413 request body too large; input limit is 32768 bytes' }), false)
  assert.equal(isTokenContextOverflow({ code: 'CONTEXT_WINDOW_EXCEEDED', message: 'openai-completions API error (413): Request entity too large' }), false)
  assert.equal(isTokenContextOverflow({ code: 'CONTEXT_WINDOW_EXCEEDED', message: '413 {"error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}' }), false)
  assert.equal(isTokenContextOverflow({ code: 'CONTEXT_WINDOW_EXCEEDED', message: "413 Payload Too Large: This model's maximum context length is 32768 tokens." }), true)

  // Real loopback HTTP server + real DSH LlmRuntime + real dsh-llm-pi-ai adapter.
  let responseBody = 'Payload Too Large'
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(413, { 'content-type': 'text/plain' })
      res.end(responseBody)
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const baseURL = `http://127.0.0.1:${port}/v1`

  const root = new Context()
  root.provide('credentials', { resolve: async () => ({ value: 'sk-loopback-test' }) })
  await root.plugin(LlmRuntime)
  await root.plugin(PiAiPlugin, {
    providers: {
      'loopback-gw': {
        api: 'openai-completions',
        apiKeyEnv: 'LOOPBACK_GW_API_KEY',
        baseURL,
        models: [{ id: 'vision-128k', contextWindow: 128_000 }],
      },
    },
  })
  await new Promise(resolve => root.inject(['llm'], resolve))
  t.after(async () => {
    await root.fiber.dispose()
    await new Promise(resolve => server.close(resolve))
  })

  const stream413Failure = async (bodyText) => {
    responseBody = bodyText
    let finish
    for await (const chunk of root.llm.stream({
      provider: 'loopback-gw',
      model: 'vision-128k',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'image payload' }] }],
    })) {
      if (chunk.type === 'finish') finish = chunk.reason
    }
    return finish?.failure
  }

  // Case 1: bare HTTP 413 Payload Too Large -> real pi-ai maps it to CONTEXT_WINDOW_EXCEEDED.
  const bareFailure = await stream413Failure('Payload Too Large')
  assert.equal(bareFailure?.code, 'CONTEXT_WINDOW_EXCEEDED', 'real dsh-llm-pi-ai translates bare HTTP 413 into CONTEXT_WINDOW_EXCEEDED')
  assert.equal(isTokenContextOverflow(bareFailure), false, 'bare 413 with CONTEXT_WINDOW_EXCEEDED must not be treated as token overflow')

  // Case 2: HTTP 413 byte limit ("input limit is 32768 bytes") -> also mapped to CONTEXT_WINDOW_EXCEEDED.
  const byteLimitFailure = await stream413Failure('413 request body too large; input limit is 32768 bytes')
  assert.equal(byteLimitFailure?.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(parseContextWindowLimit(byteLimitFailure?.message), undefined, 'bytes must never parse as token window')
  assert.equal(isTokenContextOverflow(byteLimitFailure), false)

  // Case 3: HTTP 413 with "maximum context length is 32768 bytes" -> DSH text classifier matches phrase,
  // but byte-unit / 413 guard requires explicit token evidence so 128k ceiling stays untouched.
  const contextBytesFailure = await stream413Failure('413 Payload Too Large: maximum context length is 32768 bytes')
  assert.equal(contextBytesFailure?.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(parseContextWindowLimit(contextBytesFailure?.message), undefined, 'context bytes must never parse as token window')
  assert.equal(isTokenContextOverflow(contextBytesFailure), false)

  // Feed all real adapter failures into parts.js agent/request-error: recovery switch still triggers,
  // while the 128k window ceiling is NEVER poisoned down to 18k or 32,768!
  for (const failure of [bareFailure, byteLimitFailure, contextBytesFailure]) {
    const ctx = fakeContext({
      services: {
        tokenMeter: {
          measure: () => ({ totalTokens: 20_000 }),
          estimateMessage: msg => Math.ceil((msg.content ?? []).map(b => b.text ?? '').join('').length / 4),
        },
      },
    })
    ctx.sessions = { flush: async () => {} }
    ctx.workspaceRegistry = { archiveSession: async () => {} }
    ctx.llm = root.llm
    const bot = { id: 'b1', name: 'Kai', sessionId: 's1', model: 'loopback-gw/vision-128k', segments: [] }
    const session = {
      id: 's1',
      header: { cwd: '/tmp/team' },
      requestHeader: () => ({ config: { provider: 'loopback-gw', model: 'vision-128k' } }),
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'image turn' }], source: { kind: 'user' } }],
      toolHistory: () => [],
    }
    const agent = {
      id: 's1', session, status: 'idle',
      whenIdle: async () => {},
      runMaintenance: async job => job(AbortSignal.timeout(5_000)),
      inbox: { nextStep: [], nextTurn: [] },
      followup: () => {},
      send: async () => {},
    }
    const fresh = {
      id: 's2',
      session: { id: 's2', header: { cwd: '/tmp/team' }, requestHeader: () => ({ config: { provider: 'loopback-gw', model: 'vision-128k' } }), deriveMessages: () => [], toolHistory: () => [] },
      status: 'idle',
      whenIdle: async () => {},
      runMaintenance: async job => job(AbortSignal.timeout(5_000)),
      inbox: { nextStep: [], nextTurn: [] },
      followup: () => {},
      send: async () => {},
    }
    const live = new Map()
    const rt = {
      ctx, home: '/unused', config: {},
      state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
      warn: () => {}, load: async () => {}, save: async () => {}, readOnly: () => undefined,
      botOf: id => rt.state.bots[id], roomOf: () => undefined, selfOf: () => 'b1',
      chatOf: () => bot.sessionId, sessionOfRoom: () => undefined,
      isBotSession: id => ['s1', 's2'].includes(id), isLocalAgentRef: () => false, isLocalAgentRoute: () => false,
      chatOwners: new Map([['s1', 'b1']]), groupOwners: new Map(), pastOwners: new Map(), roomOwners: new Map(),
      live, liveOf: id => (live.has(id) ? live.get(id) : (live.set(id, { joined: [] }), live.get(id))),
      teamTools: [], groupSessionsOf: () => [], unreadOf: () => [],
      eventsBackwards: async function* (_sid, _sig, _pages, scan) {
        yield { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'image turn' }], source: { kind: 'user' } } }
        if (scan) scan.complete = true
      },
      resolveAgent: async id => (id === 's2' ? fresh : agent),
      createSession: async () => 's2',
      desiredModel: async subject => subject.model,
      desiredEffort: async () => undefined,
      selectSessionModel: async () => {}, applyPermission: async () => {}, ensureCapabilities: async () => {},
      renewMemory: () => {}, moveSchedules: async () => {}, deliver: async () => {},
      teamFolder: () => '/tmp/team', workDirOf: () => '/tmp/team', isFolder: async () => true,
      roomProgress: new Map(),
    }
    installParts(rt)
    const reqErrListeners = ctx.listeners.get('agent/request-error') ?? []
    const payload = { agent, failure }
    const dispatch = i => (i < reqErrListeners.length ? reqErrListeners[i](payload, () => dispatch(i + 1)) : Promise.resolve(undefined))
    await dispatch(0)

    assert.equal(live.get('s1')?.switched, true, '413 recovery part switch must still trigger')
    assert.equal(rt.contextRuntime.learnedCeilingOf('loopback-gw', 'vision-128k'), undefined, '413 must never poison learned ceiling')
    const resolved = await rt.contextRuntime.resolveWindow(fresh.session)
    assert.equal(resolved.window, 128_000, '128k window remains intact after real pi-ai 413')
    assert.equal(resolved.source, 'model-declared')
  }
})

test('stale in-flight request from old endpoint is discarded after provider switch and never re-poisons the new endpoint', async () => {
  let providerUrl = 'http://old-gateway.example:8000/v1'
  let revision = 1
  const fullCompat = { supportsDeveloperRole: false, supportsStore: false, maxTokensField: 'max_tokens', requiresReasoningContentOnAssistantMessages: true }
  const settings = {
    describe: () => [
      {
        ns: 'llm-pi-ai',
        revision,
        value: {
          providers: {
            gateway: { api: 'openai-completions', baseURL: providerUrl, compat: fullCompat, models: [{ id: 'qwen' }] },
            other: { api: 'openai-completions', baseURL: 'http://other.example:8000/v1', compat: fullCompat, models: [{ id: 'llama' }] },
          },
        },
        user: {
          providers: {
            gateway: { api: 'openai-completions', baseURL: providerUrl, compat: fullCompat, models: [{ id: 'qwen' }] },
            other: { api: 'openai-completions', baseURL: 'http://other.example:8000/v1', compat: fullCompat, models: [{ id: 'llama' }] },
          },
        },
        base: {},
      },
    ],
    mutate: async (_ns, ops) => {
      for (const op of ops) {
        if (op.op === 'set' && op.path.join('.') === 'providers.gateway.baseURL') providerUrl = op.value
      }
      revision += 1
    },
  }
  const credentials = { describe: async () => ({ configured: true, writable: true }) }
  const ctx = fakeContext({
    services: {
      settings,
      credentials,
      tokenMeter: {
        measure: () => ({ totalTokens: 40_000 }),
        estimateMessage: msg => Math.ceil((msg.content ?? []).map(b => b.text ?? '').join('').length / 4),
      },
    },
  })
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  ctx.llm = {
    listProviders: () => [{ id: 'gateway', name: 'Gateway' }, { id: 'other', name: 'Other' }],
    listModels: async provider => (provider === 'gateway' ? [{ id: 'qwen' }] : [{ id: 'llama' }]),
    listConfigurableProviders: () => [
      { provider: 'gateway', displayName: 'Gateway', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'gateway'], declared: true },
      { provider: 'other', displayName: 'Other', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'other'], declared: true },
    ],
    discoverModels: async () => [],
    resolveModelInfo: async () => ({ context: { contextWindow: 128_000 }, defaultMaxTokens: 4_000 }),
  }
  const bot = { id: 'b1', name: 'Kai', sessionId: 's1', model: 'gateway/qwen', segments: [] }
  const session = {
    id: 's1',
    header: { cwd: '/tmp/team' },
    requestHeader: () => ({ config: { provider: 'gateway', model: 'qwen' } }),
    deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }],
    toolHistory: () => [],
  }
  const agent = {
    id: 's1', session, status: 'running',
    whenIdle: async () => {},
    runMaintenance: async job => job(AbortSignal.timeout(5_000)),
    inbox: { nextStep: [], nextTurn: [] },
    followup: () => {},
    send: async () => {},
  }
  const fresh = {
    id: 's2',
    session: { id: 's2', header: { cwd: '/tmp/team' }, requestHeader: () => ({ config: { provider: 'gateway', model: 'qwen' } }), deriveMessages: () => [], toolHistory: () => [] },
    status: 'idle',
    whenIdle: async () => {},
    runMaintenance: async job => job(AbortSignal.timeout(5_000)),
    inbox: { nextStep: [], nextTurn: [] },
    followup: () => {},
    send: async () => {},
  }
  const live = new Map()
  const rt = {
    ctx, home: '/unused', config: {},
    state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
    warn: () => {}, load: async () => {}, save: async () => {}, readOnly: () => undefined,
    ownRequest: () => false,
    botOf: id => rt.state.bots[id], roomOf: () => undefined, selfOf: () => 'b1',
    chatOf: () => bot.sessionId, sessionOfRoom: () => undefined,
    isBotSession: id => ['s1', 's2'].includes(id), isLocalAgentRef: () => false, isLocalAgentRoute: () => false,
    chatOwners: new Map([['s1', 'b1']]), groupOwners: new Map(), pastOwners: new Map(), roomOwners: new Map(),
    live, liveOf: id => (live.has(id) ? live.get(id) : (live.set(id, { joined: [] }), live.get(id))),
    teamTools: [], groupSessionsOf: () => [], unreadOf: () => [],
    eventsBackwards: async function* (_sid, _sig, _pages, scan) {
      yield { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } } }
      if (scan) scan.complete = true
    },
    resolveAgent: async id => (id === 's2' ? fresh : agent),
    createSession: async () => 's2',
    desiredModel: async subject => subject.model,
    desiredEffort: async () => undefined,
    selectSessionModel: async () => {}, applyPermission: async () => {}, ensureCapabilities: async () => {},
    renewMemory: () => {}, moveSchedules: async () => {}, deliver: async () => {},
    teamFolder: () => '/tmp/team', workDirOf: () => '/tmp/team', isFolder: async () => true,
    roomProgress: new Map(),
  }
  installModels(rt)
  installProviders(rt)
  installParts(rt)

  // 1) Request starts on old 32k endpoint (llm/stream captures routeEpoch before awaiting network).
  const streamListeners = ctx.listeners.get('llm/stream') ?? []
  const dispatchStream = i => (i < streamListeners.length
    ? streamListeners[i]({ sessionId: 's1', provider: 'gateway', model: 'qwen', messages: [] }, () => dispatchStream(i + 1))
    : undefined)
  dispatchStream(0)

  // 2) While request is in flight, user switches `gateway` to a new 128k endpoint via saveProvider.
  const detail = await rt.providerDetail('gateway')
  await rt.saveProvider({ provider: 'gateway', revision: detail.revision, patch: { baseURL: 'http://new-128k.example:8000/v1' } })

  // 3) Late overflow error from the old endpoint arrives on agent/request-error.
  const reqErrListeners = ctx.listeners.get('agent/request-error') ?? []
  const payload = {
    agent,
    failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: "This model's maximum context length is 32768 tokens." },
  }
  const dispatchErr = i => (i < reqErrListeners.length ? reqErrListeners[i](payload, () => dispatchErr(i + 1)) : Promise.resolve(undefined))
  await dispatchErr(0)

  // Must NOT re-poison the new endpoint!
  assert.equal(rt.contextRuntime.learnedCeilingOf('gateway', 'qwen'), undefined, 'stale in-flight error must be discarded')
  assert.equal((await rt.contextRuntime.resolveWindow(fresh.session)).window, 128_000)

  // 4) Direct routeEpoch check: unrelated provider clear does NOT discard gateway's in-flight request,
  // while modifying gateway + settings/document-updated DOES discard stale in-flight requests.
  const gwEpoch = rt.contextRuntime.captureRouteEpoch({ provider: 'gateway', model: 'qwen' })
  rt.contextRuntime.clearLearnedCeiling('other')
  assert.equal(
    rt.contextRuntime.learnWindowCeiling({ provider: 'gateway', model: 'qwen' }, {
      message: 'maximum context length is 65536 tokens',
      routeEpoch: gwEpoch,
    }),
    65_536,
    'clearing unrelated provider keeps gateway routeEpoch valid',
  )

  const staleEpoch = rt.contextRuntime.captureRouteEpoch({ provider: 'gateway', model: 'qwen' })
  providerUrl = 'http://even-newer-gateway.example:8000/v1'
  for (const fn of ctx.listeners.get('settings/document-updated') ?? []) fn('llm-pi-ai', revision + 1)
  assert.equal(
    rt.contextRuntime.learnWindowCeiling({ provider: 'gateway', model: 'qwen' }, {
      message: 'maximum context length is 16384 tokens',
      routeEpoch: staleEpoch,
    }),
    undefined,
    'modifying gateway + settings/document-updated bumps generation and rejects stale in-flight overflow',
  )
  assert.equal(rt.contextRuntime.learnedCeilingOf('gateway', 'qwen'), undefined)
})

test('real dsh-llm-pi-ai custom ID-only model ignores DSH synthetic 1M default and falls back to conservative 128k', async (t) => {
  const userProviders = {
    ollama: {
      api: 'openai-completions',
      baseURL: 'http://127.0.0.1:11434/v1',
      models: [
        { id: 'qwen3-local' },
        { id: 'explicit-1m', contextWindow: 1_000_000 },
      ],
    },
    'explicit-default-gw': {
      api: 'openai-completions',
      baseURL: 'http://127.0.0.1:11435/v1',
      defaultContextWindow: 1_000_000,
      models: [{ id: 'big-model' }],
    },
  }
  const validatedPiAi = PiAiPlugin.Config({ providers: userProviders }).providers.get()

  // Verify that real DSH PiAiConfig indeed injects synthetic 1,000,000 into `value`!
  assert.equal(validatedPiAi.ollama.defaultContextWindow, 1_000_000)

  const root = new Context()
  await root.plugin(LlmRuntime)
  await root.plugin(PiAiPlugin, { providers: userProviders })
  await new Promise(resolve => root.inject(['llm'], resolve))
  t.after(async () => {
    await root.fiber.dispose()
  })

  // Raw real PiAiAdapter reports DSH's synthetic 1,000,000 for the ID-only custom model.
  const rawInfo = await root.llm.resolveModelInfo('ollama', 'qwen3-local')
  assert.equal(rawInfo?.context?.contextWindow, 1_000_000, 'real dsh-llm-pi-ai fills synthetic 1M default')

  const services = {
    settings: {
      describe: () => [
        {
          ns: 'llm-pi-ai',
          revision: 1,
          value: { providers: validatedPiAi },
          user: { providers: userProviders },
          base: {},
        },
      ],
      mutate: async () => {},
    },
    credentials: { describe: async () => ({ configured: true, writable: true }) },
  }
  const ctx = {
    on: () => () => {},
    get: name => services[name],
    llm: root.llm,
  }
  const rt = { ctx, config: {}, state: { bots: {} } }
  installModels(rt)
  installProviders(rt)
  const cr = installContextRuntime(rt)

  // 1) ID-only custom model on real PiAiAdapter -> conservative 128k (`source: 'default'`), NOT synthetic 1M!
  const localSession = { id: 's-local', requestHeader: () => ({ config: { provider: 'ollama', model: 'qwen3-local' } }) }
  const localWin = await cr.resolveWindow(localSession)
  assert.equal(localWin.window, 128_000, 'ID-only custom pi-ai model must fall back to 128k')
  assert.equal(localWin.source, 'default')

  // 2) providerDetail on real PiAiConfig-validated settings still surfaces conservative 128k / 16k defaults!
  const ollamaDetail = await rt.providerDetail('ollama')
  assert.equal(ollamaDetail.models.defaults.contextWindow, 128_000)
  assert.equal(ollamaDetail.models.defaults.maxTokens, 16_384)

  // 3) Model with explicit user-declared contextWindow: 1,000,000 is preserved as 'model-declared'!
  const explicitModelSession = { id: 's-1m-model', requestHeader: () => ({ config: { provider: 'ollama', model: 'explicit-1m' } }) }
  const explicitModelWin = await cr.resolveWindow(explicitModelSession)
  assert.equal(explicitModelWin.window, 1_000_000)
  assert.equal(explicitModelWin.source, 'model-declared')

  // 4) Provider with explicit user-declared defaultContextWindow: 1,000,000 is preserved as 'model-declared'!
  const explicitProvSession = { id: 's-1m-prov', requestHeader: () => ({ config: { provider: 'explicit-default-gw', model: 'big-model' } }) }
  const explicitProvWin = await cr.resolveWindow(explicitProvSession)
  assert.equal(explicitProvWin.window, 1_000_000)
  assert.equal(explicitProvWin.source, 'model-declared')
  const explicitProvDetail = await rt.providerDetail('explicit-default-gw')
  assert.equal(explicitProvDetail.models.defaults.contextWindow, 1_000_000)
})

test('unparsed overflow at/past known hard line does not falsely shrink a healthy declared window, while premature or explicit overflows still learn', async () => {
  const ctx = fakeContext()
  ctx.llm = {
    resolveModelInfo: async () => ({ context: { contextWindow: 100_000 }, defaultMaxTokens: 8_000 }),
  }
  const rt = { ctx, config: {}, state: {} }
  const cr = installContextRuntime(rt)
  const route = { provider: 'deepseek', model: 'v4' }
  const session = { id: 's1', requestHeader: () => ({ config: route }) }

  const before = await cr.linesForSession(session)
  assert.equal(before.window, 100_000)
  assert.equal(before.usable, 92_000)
  assert.equal(before.hard, 87_400)

  // 1) Expected overflow at/past hard line (90k >= 87.4k) with no explicit limit number must NOT shrink 100k -> 81k.
  assert.equal(
    cr.learnWindowCeiling(route, {
      code: 'CONTEXT_WINDOW_EXCEEDED',
      message: 'context window exceeded',
      lastInputTokens: 90_000,
      currentHard: before.hard,
    }),
    undefined,
  )
  assert.equal((await cr.resolveWindow(session)).window, 100_000)
  assert.equal((await cr.resolveWindow(session)).source, 'model-declared')

  // 2) Premature unparsed overflow strictly below hard line (50k < 87.4k) DOES learn 45k.
  assert.equal(
    cr.learnWindowCeiling(route, {
      code: 'CONTEXT_WINDOW_EXCEEDED',
      message: 'context window exceeded',
      lastInputTokens: 50_000,
      currentHard: before.hard,
    }),
    45_000,
  )
  const afterPremature = await cr.linesForSession(session)
  assert.equal(afterPremature.window, 45_000)
  assert.equal(afterPremature.source, 'learned')

  // 3) Later unparsed overflow at/past the new hard line does NOT ratchet 45k down further.
  assert.equal(
    cr.learnWindowCeiling(route, {
      code: 'CONTEXT_WINDOW_EXCEEDED',
      message: 'context window exceeded',
      lastInputTokens: afterPremature.hard,
      currentHard: afterPremature.hard,
    }),
    undefined,
  )
  assert.equal((await cr.resolveWindow(session)).window, 45_000)

  // 4) Explicit limit parsed from the error message STILL learns even at/past hard line.
  assert.equal(
    cr.learnWindowCeiling(route, {
      code: 'CONTEXT_WINDOW_EXCEEDED',
      message: "This model's maximum context length is 32768 tokens.",
      lastInputTokens: 90_000,
      currentHard: afterPremature.hard,
    }),
    32_768,
  )
  assert.equal((await cr.resolveWindow(session)).window, 32_768)
})

test('inherited (base) custom pi-ai routes ignore schema-filled 1M defaults while preserving explicit model/override/base windows', async (t) => {
  const rawInheritedProviders = {
    'inherited-ollama': {
      api: 'openai-completions',
      baseURL: 'http://127.0.0.1:11434/v1',
      models: [
        { id: 'qwen3-local' },
        { id: 'explicit-1m', contextWindow: 1_000_000 },
      ],
    },
    'inherited-explicit-1m': {
      api: 'openai-completions',
      baseURL: 'http://127.0.0.1:11435/v1',
      defaultContextWindow: 1_000_000,
      models: [{ id: 'big-model' }],
    },
    'inherited-64k': {
      api: 'openai-completions',
      baseURL: 'http://127.0.0.1:11436/v1',
      defaultContextWindow: 65_536,
      models: [{ id: 'small-model' }],
    },
  }
  // Real DSH SettingsForms.describe() runs PiAiPlugin.Config validation on `inherited`,
  // injecting synthetic defaultContextWindow: 1_000_000 & defaultMaxTokens: 128_000 into `base`.
  const validatedBaseProviders = PiAiPlugin.Config({ providers: rawInheritedProviders }).providers.get()
  assert.equal(validatedBaseProviders['inherited-ollama'].defaultContextWindow, 1_000_000)
  assert.equal(validatedBaseProviders['inherited-ollama'].defaultMaxTokens, 128_000)

  const root = new Context()
  await root.plugin(LlmRuntime)
  await root.plugin(PiAiPlugin, { providers: rawInheritedProviders })
  await new Promise(resolve => root.inject(['llm'], resolve))
  t.after(async () => {
    await root.fiber.dispose()
  })

  const buildStack = ({ withConfigEditor }) => {
    const services = {
      settings: {
        describe: () => [
          {
            ns: 'llm-pi-ai',
            revision: 1,
            value: { providers: validatedBaseProviders },
            user: {},
            base: { providers: validatedBaseProviders },
          },
        ],
        mutate: async () => {},
      },
      credentials: { describe: async () => ({ configured: true, writable: true }) },
      ...(withConfigEditor
        ? {
            configEditor: {
              configuration: () => [
                {
                  entry: { options: { id: 'llm-pi-ai' } },
                  inherited: { providers: rawInheritedProviders },
                  override: {},
                },
              ],
            },
          }
        : {}),
    }
    const ctx = { on: () => () => {}, get: name => services[name], llm: root.llm }
    const rt = { ctx, config: {}, state: { bots: {} } }
    installModels(rt)
    installProviders(rt)
    const cr = installContextRuntime(rt)
    return { rt, cr }
  }

  // (a) Without configEditor: schema-filled base.defaultContextWindow === 1_000_000 is not treated as explicit.
  const withoutEditor = buildStack({ withConfigEditor: false })
  const idOnlyWithout = await withoutEditor.cr.resolveWindow({
    id: 's1',
    requestHeader: () => ({ config: { provider: 'inherited-ollama', model: 'qwen3-local' } }),
  })
  assert.equal(idOnlyWithout.window, 128_000, 'inherited ID-only custom model falls back to 128k without configEditor')
  assert.equal(idOnlyWithout.source, 'default')
  const detailWithout = await withoutEditor.rt.providerDetail('inherited-ollama')
  assert.equal(detailWithout.models.defaults.contextWindow, 128_000, 'providerDetail ignores schema-filled base 1M')
  assert.equal(detailWithout.models.defaults.maxTokens, 16_384, 'providerDetail ignores schema-filled base 128k maxTokens')

  // Model-entry contextWindow: 1_000_000 and non-1M base defaultContextWindow stay explicit even without configEditor.
  const entry1mWithout = await withoutEditor.cr.resolveWindow({
    id: 's2',
    requestHeader: () => ({ config: { provider: 'inherited-ollama', model: 'explicit-1m' } }),
  })
  assert.equal(entry1mWithout.window, 1_000_000)
  assert.equal(entry1mWithout.source, 'model-declared')

  const small64kWithout = await withoutEditor.cr.resolveWindow({
    id: 's3',
    requestHeader: () => ({ config: { provider: 'inherited-64k', model: 'small-model' } }),
  })
  assert.equal(small64kWithout.window, 65_536)
  assert.equal(small64kWithout.source, 'model-declared')

  // (b) With real configEditor raw inherited config: omitted defaultContextWindow falls back to 128k,
  // while an inherited route that explicitly wrote defaultContextWindow: 1_000_000 preserves 1M!
  const withEditor = buildStack({ withConfigEditor: true })
  const idOnlyWith = await withEditor.cr.resolveWindow({
    id: 's4',
    requestHeader: () => ({ config: { provider: 'inherited-ollama', model: 'qwen3-local' } }),
  })
  assert.equal(idOnlyWith.window, 128_000, 'inherited ID-only custom model falls back to 128k with configEditor')
  assert.equal(idOnlyWith.source, 'default')
  const detailOmittedWith = await withEditor.rt.providerDetail('inherited-ollama')
  assert.equal(detailOmittedWith.models.defaults.contextWindow, 128_000)
  assert.equal(detailOmittedWith.models.defaults.maxTokens, 16_384)

  const explicitBase1mWith = await withEditor.cr.resolveWindow({
    id: 's5',
    requestHeader: () => ({ config: { provider: 'inherited-explicit-1m', model: 'big-model' } }),
  })
  assert.equal(explicitBase1mWith.window, 1_000_000, 'explicit inherited defaultContextWindow: 1M is honored via configEditor')
  assert.equal(explicitBase1mWith.source, 'model-declared')
  const detailExplicit1m = await withEditor.rt.providerDetail('inherited-explicit-1m')
  assert.equal(detailExplicit1m.models.defaults.contextWindow, 1_000_000)
})

test('unknown-window (source: default) unnumbered overflow at/above fallback hard line learns ceiling and shrinks checkpoint retry', async () => {
  // Undeclared model -> fallback window 128,000, reserve 8,000 -> usable 120,000, hard 114,000.
  // Real endpoint only accepts 112,000 total tokens and returns an unnumbered overflow error.
  const calls = []
  const hugeHistory = [
    { role: 'system', content: [{ type: 'text', text: 'System prompt.' }] },
    { role: 'user', content: [{ type: 'text', text: `FIRST_${'A'.repeat(160_000)}` }], source: { kind: 'user' } },
    { role: 'assistant', content: [{ type: 'text', text: `MID_${'B'.repeat(160_000)}` }], source: { provider: 'undeclared-gw', model: 'real-112k' } },
    { role: 'user', content: [{ type: 'text', text: `LAST_${'C'.repeat(90_000)}` }], source: { kind: 'user' } },
  ]
  const compaction = {
    compactIfNeeded: async () => null,
    compactNow: async () => null,
    compactRegion: async () => null,
    summarize: async () => ({ summary: [] }),
  }
  const ctx = fakeContext({
    services: {
      compaction,
      tokenMeter: {
        measure: () => ({ totalTokens: 115_000 }),
        estimateMessage: msg => Math.ceil((msg.content ?? []).map(b => b.text ?? '').join('').length / 3.5),
      },
    },
  })
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  ctx.llm = {
    resolveModelInfo: async () => ({ defaultMaxTokens: 8_000 }),
  }

  const bot = { id: 'b1', name: 'Kai', sessionId: 's1', model: 'undeclared-gw/real-112k', segments: [] }
  const session = {
    id: 's1',
    header: { cwd: '/tmp/team' },
    requestHeader: () => ({ config: { provider: 'undeclared-gw', model: 'real-112k' } }),
    deriveMessages: () => hugeHistory,
    toolHistory: () => [],
  }
  const agent = {
    id: 's1',
    session,
    status: 'idle',
    whenIdle: async () => {},
    runMaintenance: async job => job(AbortSignal.timeout(5_000)),
    inbox: { nextStep: [], nextTurn: [] },
  }
  const rt = {
    ctx, home: '/unused', config: {},
    state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
    warn: () => {}, load: async () => {}, save: async () => {}, readOnly: () => undefined,
    tagUsage: messages => messages,
    botOf: id => rt.state.bots[id], roomOf: () => undefined, selfOf: () => 'b1',
    chatOf: () => bot.sessionId, sessionOfRoom: () => undefined,
    isBotSession: id => id === 's1', isLocalAgentRef: () => false, isLocalAgentRoute: () => false,
    chatOwners: new Map([['s1', 'b1']]), groupOwners: new Map(), pastOwners: new Map(), roomOwners: new Map(),
    live: new Map(), liveOf: () => ({}), teamTools: [], groupSessionsOf: () => [], unreadOf: () => [],
    eventsBackwards: async function* (_sid, _sig, _pages, scan) {
      yield { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'summarize work' }], source: { kind: 'user' } } }
      if (scan) scan.complete = true
    },
    assembleLlm: async (options) => {
      const chars = (options.messages ?? [])
        .flatMap(m => (Array.isArray(m.content) ? m.content : []))
        .reduce((sum, b) => sum + String(b?.text ?? '').length, 0)
      calls.push({ chars, maxTokens: options.maxTokens })
      if (calls.length === 1) {
        return {
          finish: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context window exceeded' } },
          blocks: () => [],
          usage: undefined,
        }
      }
      return {
        finish: { kind: 'stop' },
        blocks: () => [{ type: 'text', text: 'Compact checkpoint summary of prior work.' }],
        usage: { inputTokens: Math.ceil(chars / 3.5), outputTokens: 120 },
      }
    },
  }
  installParts(rt)
  for (const listener of ctx.listeners.get('agent/created') ?? []) listener({ agent })

  // Verify default fallback lines before overflow.
  const beforeLines = await rt.contextRuntime.linesForSession(session)
  assert.equal(beforeLines.source, 'default')
  assert.equal(beforeLines.window, 128_000)
  assert.equal(beforeLines.hard, 114_000)

  // Invoke adopted compaction.summarize (which routes through writeCheckpoint -> summaryThrough):
  // attempt 1 overflows at 115k >= 114k fallback hard line.
  const summarized = await compaction.summarize(
    { messages: hugeHistory, tools: [] },
    agent,
    AbortSignal.timeout(5_000),
  )
  assert.ok((summarized?.summary?.length ?? 0) > 0, 'checkpoint retry must succeed after learning ceiling')
  assert.equal(calls.length, 2, 'attempt 1 overflows and attempt 2 retries with learned ceiling')

  // Learned ceiling must be Math.floor(115_000 * 0.9) = 103_500 (not ignored because source was 'default').
  assert.equal(rt.contextRuntime.learnedCeilingOf('undeclared-gw', 'real-112k'), 103_500)
  const retryEstTokens = Math.ceil(calls[1].chars / 3.5) + calls[1].maxTokens
  assert.ok(
    retryEstTokens <= 103_500,
    `retry total budget (${retryEstTokens} tokens = input ${Math.ceil(calls[1].chars / 3.5)} + output ${calls[1].maxTokens}) must fit learned 103,500 ceiling (< 112k real limit)`,
  )
})

test('noteThrough re-resolves window on compactInput retry after learnWindowCeiling so handoff retry shrinks to learned limit', async () => {
  const calls = []
  const VALID_NOTE = ['Goals', 'Constraints and preferences', 'Progress', 'Decisions', 'Facts to keep', 'Open threads', 'Next step', 'Where to look']
    .map(name => `## ${name}\n- preserved detail`)
    .join('\n\n')
  const bigMessages = [
    { role: 'system', content: [{ type: 'text', text: 'System instructions.' }] },
    { role: 'user', content: [{ type: 'text', text: `START_${'X'.repeat(120_000)}` }], source: { kind: 'user' } },
    { role: 'assistant', content: [{ type: 'text', text: `WORK_${'Y'.repeat(120_000)}` }], source: { provider: 'gw', model: 'small-16k' } },
    { role: 'tool', toolCallId: 'tc-1', content: [{ type: 'text', text: 'tool output' }] },
    { role: 'user', content: [{ type: 'text', text: `RECENT_${'Z'.repeat(80_000)}` }], source: { kind: 'user' } },
  ]
  const ctx = fakeContext({
    services: {
      tokenMeter: {
        measure: () => ({ totalTokens: 80_000 }),
        estimateMessage: msg => Math.ceil((msg.content ?? []).map(b => b.text ?? '').join('').length / 3.5),
      },
    },
  })
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  ctx.llm = {
    resolveModelInfo: async () => ({ defaultMaxTokens: 16_000 }),
  }

  const bot = { id: 'b1', name: 'Kai', sessionId: 's1', model: 'gw/small-16k', segments: [] }
  const session = {
    id: 's1',
    header: { cwd: '/tmp/old-dir' },
    requestHeader: () => ({ config: { provider: 'gw', model: 'small-16k' } }),
    deriveMessages: () => bigMessages,
    toolHistory: () => [],
  }
  const agent = {
    id: 's1', session, status: 'idle',
    whenIdle: async () => {},
    runMaintenance: async job => job(AbortSignal.timeout(5_000)),
    inbox: { nextStep: [], nextTurn: [] },
    followup: () => {},
    send: async () => {},
  }
  const fresh = {
    id: 's2',
    session: { id: 's2', header: { cwd: '/tmp/new-dir' }, requestHeader: () => ({ config: { provider: 'gw', model: 'small-16k' } }), deriveMessages: () => [], toolHistory: () => [] },
    status: 'idle',
    whenIdle: async () => {},
    runMaintenance: async job => job(AbortSignal.timeout(5_000)),
    inbox: { nextStep: [], nextTurn: [] },
    followup: () => {},
    send: async () => {},
  }
  const rt = {
    ctx, home: '/unused', config: {},
    state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
    warn: () => {}, load: async () => {}, save: async () => {}, readOnly: () => undefined,
    tagUsage: messages => messages,
    botOf: id => rt.state.bots[id], roomOf: () => undefined, selfOf: () => 'b1',
    chatOf: () => bot.sessionId, sessionOfRoom: () => undefined,
    isBotSession: id => ['s1', 's2'].includes(id), isLocalAgentRef: () => false, isLocalAgentRoute: () => false,
    chatOwners: new Map([['s1', 'b1']]), groupOwners: new Map(), pastOwners: new Map(), roomOwners: new Map(),
    live: new Map(), liveOf: () => ({}), teamTools: [], groupSessionsOf: () => [], unreadOf: () => [],
    eventsBackwards: async function* (_sid, _sig, _pages, scan) {
      yield { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'folder switch' }], source: { kind: 'user' } } }
      if (scan) scan.complete = true
    },
    resolveAgent: async id => (id === 's2' ? fresh : agent),
    createSession: async () => 's2',
    desiredModel: async () => 'gw/small-16k',
    desiredEffort: async () => undefined,
    selectSessionModel: async () => {}, applyPermission: async () => {}, ensureCapabilities: async () => {},
    renewMemory: () => {}, moveSchedules: async () => {}, deliver: async () => {},
    teamFolder: () => '/tmp/new-dir', workDirOf: () => '/tmp/new-dir', isFolder: async () => true,
    roomProgress: new Map(),
    assembleLlm: async (options) => {
      const chars = (options.messages ?? [])
        .flatMap(m => (Array.isArray(m.content) ? m.content : []))
        .reduce((sum, b) => sum + String(b?.text ?? '').length, 0)
      calls.push({ chars, maxTokens: options.maxTokens })
      if (calls.length === 1) {
        return {
          finish: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: "This model's maximum context length is 16384 tokens." } },
          blocks: () => [],
          usage: undefined,
        }
      }
      return {
        finish: { kind: 'stop' },
        blocks: () => [{ type: 'text', text: VALID_NOTE }],
        usage: { inputTokens: Math.ceil(chars / 3.5), outputTokens: 200 },
      }
    },
  }
  installParts(rt)

  // Trigger a folder-move switch, which runs writeNote -> noteThrough -> noteAttempts.
  await rt.followFolder({ botId: 'b1' })
  const deadline = Date.now() + 5_000
  while (calls.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20))

  assert.equal(calls.length, 2, 'handoff note must retry with compacted input after overflow')
  assert.equal(rt.contextRuntime.learnedCeilingOf('gw', 'small-16k'), 16_384)
  // Attempt 1 planned against 128k fallback; attempt 2 MUST re-resolve notePlan against 16,384!
  assert.ok(calls[1].maxTokens <= Math.floor(16_384 * 0.25), `retry maxTokens (${calls[1].maxTokens}) must be capped to 25% of learned 16,384 window (4,096), not 128k`)
  const retryEstTotal = Math.ceil(calls[1].chars / 3.5) + calls[1].maxTokens
  assert.ok(
    retryEstTotal <= 16_384,
    `retry input+output (${retryEstTotal} tokens) must fit newly learned 16,384 ceiling instead of stale 128k plan`,
  )
})

test('local CLI overflow never learns a DSH-log heuristic ceiling and keeps cli-reported windows authoritative', async () => {
  const localContexts = new Map([
    ['s-cli-1', { used: 198_000, size: 200_000, compactions: 0 }],
    ['s-cli-2', { used: 10_000, size: 200_000, compactions: 0 }],
    ['s-cli-unreported', { used: 10_000, size: undefined, compactions: 0 }],
  ])
  const ctx = fakeContext({
    services: {
      tokenMeter: {
        // DSH persistent log only records 30k tokens while CLI holds 198k in native tool context.
        measure: () => ({ totalTokens: 30_000 }),
      },
    },
  })
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  ctx.llm = {
    resolveModelInfo: async () => ({ context: { contextWindow: 200_000 }, defaultMaxTokens: 0 }),
  }

  const route = { provider: 'codex', model: 'gpt-5' }
  const bot = { id: 'b1', name: 'Coder', sessionId: 's-cli-1', model: 'codex/gpt-5', segments: [] }
  const session1 = {
    id: 's-cli-1',
    header: { cwd: '/tmp/team' },
    requestHeader: () => ({ config: route }),
    deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'big task' }], source: { kind: 'user' } }],
    toolHistory: () => [],
  }
  const session2 = {
    id: 's-cli-2',
    header: { cwd: '/tmp/team' },
    requestHeader: () => ({ config: route }),
    deriveMessages: () => [],
    toolHistory: () => [],
  }
  const sessionUnreported = {
    id: 's-cli-unreported',
    header: { cwd: '/tmp/team' },
    requestHeader: () => ({ config: route }),
    deriveMessages: () => [],
    toolHistory: () => [],
  }
  const agent1 = {
    id: 's-cli-1', session: session1, status: 'running',
    whenIdle: async () => {},
    runMaintenance: async job => job(AbortSignal.timeout(5_000)),
    inbox: { nextStep: [], nextTurn: [] },
    followup: () => {},
    send: async () => {},
  }
  const agent2 = {
    id: 's-cli-2', session: session2, status: 'idle',
    whenIdle: async () => {},
    runMaintenance: async job => job(AbortSignal.timeout(5_000)),
    inbox: { nextStep: [], nextTurn: [] },
    followup: () => {},
    send: async () => {},
  }
  const live = new Map()
  const rt = {
    ctx, home: '/unused', config: {},
    state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
    warn: () => {}, load: async () => {}, save: async () => {}, readOnly: () => undefined,
    botOf: id => rt.state.bots[id], roomOf: () => undefined, selfOf: () => 'b1',
    chatOf: () => bot.sessionId, sessionOfRoom: () => undefined,
    isBotSession: id => ['s-cli-1', 's-cli-2'].includes(id),
    isLocalAgentRef: ref => String(ref ?? '').startsWith('codex/'),
    isLocalAgentRoute: provider => provider === 'codex',
    localAgentContext: sid => localContexts.get(sid),
    chatOwners: new Map([['s-cli-1', 'b1']]), groupOwners: new Map(), pastOwners: new Map(), roomOwners: new Map(),
    live, liveOf: id => (live.has(id) ? live.get(id) : (live.set(id, { joined: [] }), live.get(id))),
    teamTools: [], groupSessionsOf: () => [], unreadOf: () => [],
    eventsBackwards: async function* (_sid, _sig, _pages, scan) {
      yield { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'big task' }], source: { kind: 'user' } } }
      if (scan) scan.complete = true
    },
    resolveAgent: async id => (id === 's-cli-2' ? agent2 : agent1),
    createSession: async () => 's-cli-2',
    desiredModel: async () => 'codex/gpt-5',
    desiredEffort: async () => undefined,
    selectSessionModel: async () => {}, applyPermission: async () => {}, ensureCapabilities: async () => {},
    renewMemory: () => {}, moveSchedules: async () => {}, deliver: async () => {},
    teamFolder: () => '/tmp/team', workDirOf: () => '/tmp/team', isFolder: async () => true,
    roomProgress: new Map(),
  }
  installParts(rt)

  // 1) Numberless overflow on local CLI session with 30k DSH log tokens must NOT learn a 27k route ceiling.
  const reqErrListeners = ctx.listeners.get('agent/request-error') ?? []
  const payload = {
    agent: agent1,
    failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'prompt is too long' },
  }
  const dispatch = i => (i < reqErrListeners.length ? reqErrListeners[i](payload, () => dispatch(i + 1)) : Promise.resolve(undefined))
  await dispatch(0)

  assert.equal(rt.contextRuntime.learnedCeilingOf('codex', 'gpt-5'), undefined, 'local CLI numberless overflow must never learn from DSH log tokens')
  const win2 = await rt.contextRuntime.resolveWindow(session2)
  assert.equal(win2.window, 200_000)
  assert.equal(win2.source, 'cli-reported')

  // 2) Even if an explicit token limit is learned on the local CLI route, a session's authoritative
  // `cli-reported` window stays intact, while an unreported session can still use the explicit limit.
  assert.equal(
    rt.contextRuntime.learnWindowCeiling(route, {
      code: 'CONTEXT_WINDOW_EXCEEDED',
      message: 'maximum context length is 128000 tokens',
    }),
    128_000,
  )
  const reportedWin = await rt.contextRuntime.resolveWindow(session2)
  assert.equal(reportedWin.window, 200_000, 'cli-reported window remains authoritative over route-wide learned ceiling')
  assert.equal(reportedWin.source, 'cli-reported')
  const unreportedWin = await rt.contextRuntime.resolveWindow(sessionUnreported)
  assert.equal(unreportedWin.window, 128_000, 'unreported local CLI session still benefits from explicit learned limit')
  assert.equal(unreportedWin.source, 'learned')
})

test('isSyntheticPiAiDefaultWindow does not cache empty discovery, normalizes model lookup, and refreshes after catalog TTL', async (t) => {
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)

  let discoverCalls = 0
  let discovered = []
  const settings = {
    describe: () => [
      {
        ns: 'llm-pi-ai',
        revision: 1,
        value: { providers: { google: { models: [{ id: 'gemini-2.5-pro' }] } } },
        user: { providers: { google: { models: [{ id: 'gemini-2.5-pro' }] } } },
        base: {},
      },
    ],
  }
  const ctx = fakeContext({ services: { settings } })
  ctx.llm = {
    listConfigurableProviders: () => [
      { provider: 'google', displayName: 'Google', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'google'], declared: false },
    ],
    discoverModels: async () => {
      discoverCalls += 1
      return discovered
    },
    resolveModelInfo: async () => ({ context: { contextWindow: 1_000_000 }, defaultMaxTokens: 8_192 }),
  }
  const rt = { ctx, config: {}, state: {} }
  const cr = installContextRuntime(rt)

  const resolve = model => cr.resolveWindow({
    id: `s-${model}`,
    requestHeader: () => ({ config: { provider: 'google', model } }),
  })

  // 1) Empty catalog discovery must NOT be cached and must NOT slash a real 1M model to 128k.
  discovered = []
  const whileEmpty = await resolve('gemini-2.5-pro')
  assert.equal(whileEmpty.window, 1_000_000)
  assert.equal(whileEmpty.source, 'model-declared')
  assert.equal(discoverCalls, 1)

  // Entries lacking valid contextWindow also yield empty map -> still uncached & safe.
  discovered = [{ id: 'gemini-2.5-pro' }]
  const whileInvalid = await resolve('gemini-2.5-pro')
  assert.equal(whileInvalid.window, 1_000_000)
  assert.equal(whileInvalid.source, 'model-declared')
  assert.equal(discoverCalls, 2)

  // 2) Once discovery returns real entries, cache is populated and normalized matching works
  // (exact, case-insensitive, and provider/ prefix both ways), while unknown custom models fall back to 128k.
  discovered = [
    { id: 'gemini-2.5-pro', contextWindow: 1_000_000 },
    { id: 'google/gemini-2.5-flash', contextWindow: 1_000_000 },
  ]
  assert.equal((await resolve('gemini-2.5-pro')).window, 1_000_000)
  assert.equal(discoverCalls, 3)
  assert.equal((await resolve('Gemini-2.5-Pro')).window, 1_000_000, 'case-insensitive catalog match preserves 1M')
  assert.equal((await resolve('google/gemini-2.5-pro')).window, 1_000_000, 'provider/ prefix on model matches bare catalog id')
  assert.equal((await resolve('gemini-2.5-flash')).window, 1_000_000, 'bare model matches provider/-prefixed catalog id')
  assert.equal((await resolve('Google/Gemini-2.5-Flash')).window, 1_000_000, 'case + prefix normalization preserves 1M')
  const unknownCustom = await resolve('my-custom-undeclared')
  assert.equal(unknownCustom.window, 128_000, 'truly absent custom model still falls back to conservative 128k')
  assert.equal(unknownCustom.source, 'default')
  assert.equal(discoverCalls, 3, 'all lookups within TTL hit catalogWindowCache')

  // 3) After 5-minute TTL expires, catalog is re-queried and picks up newly added 1M models.
  now += 5 * 60_000 + 1
  discovered = [
    { id: 'gemini-2.5-pro', contextWindow: 1_000_000 },
    { id: 'gemini-3-pro', contextWindow: 1_000_000 },
  ]
  const newlyAdded = await resolve('gemini-3-pro')
  assert.equal(newlyAdded.window, 1_000_000, 'expired TTL refreshes catalog and recognizes new 1M model')
  assert.equal(newlyAdded.source, 'model-declared')
  assert.equal(discoverCalls, 4)
})
