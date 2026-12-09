import { randomUUID } from 'node:crypto'
import { serviceOf } from './services.js'
import { isIssuedCacheKey, stableCacheKey } from './cache-key.js'
import { isPrefixReusableCompaction } from './cache-prefix.js'

export const CHATGPT_PROVIDER = 'openai-chatgpt'
const KEY_REF = 'OPENAI_CHATGPT_API_KEY'
const unsupported = () => ({ state: 'unsupported' })
const unavailable = () => Object.assign(new Error('The desktop ChatGPT connection did not respond.'), { code: 'bot/refused' })

export function appChatGPTRequest(method, body, ipc = process) {
  if (typeof ipc.send !== 'function') return Promise.reject(unavailable())
  const id = randomUUID()
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { ipc.off('message', receive); reject(unavailable()) }, method === 'chatgpt:sign-in' ? 310_000 : 120_000)
    const receive = message => {
      if (message?.type !== 'ds-bot:chatgpt-response' || message.id !== id) return
      clearTimeout(timeout)
      ipc.off('message', receive)
      if (message.error) reject(Object.assign(new Error('ChatGPT request could not complete. Check the connection status.'), { code: 'bot/refused', state: message.error.state }))
      else resolve(message.result)
    }
    ipc.on('message', receive)
    try { ipc.send({ type: 'ds-bot:chatgpt', id, method, body }, error => { if (error) receive({ type: 'ds-bot:chatgpt-response', id, error: true }) }) }
    catch { receive({ type: 'ds-bot:chatgpt-response', id, error: true }) }
  })
}

export function install(rt, { env = process.env, request = appChatGPTRequest, ipc = process } = {}) {
  const enabled = env.DS_BOT_APP === '1'
  const call = (method, body) => enabled ? request(method, body) : Promise.resolve(unsupported())
  let pending = Promise.resolve()
  const section = settings => settings.describe({ redactSecrets: true }).find(item => item.ns === 'llm-pi-ai')
  const synchronize = (status, refreshModels = false) => {
    const work = async () => {
      const settings = serviceOf(rt.ctx, 'settings')
      const credentials = serviceOf(rt.ctx, 'credentials')
      if (!settings || !credentials) throw unavailable()
      const current = section(settings)
      const previous = current?.value?.providers?.[CHATGPT_PROVIDER]
      if (status.state === 'signed-out' && !status.account) {
        if (current?.user?.providers?.[CHATGPT_PROVIDER]) {
          await settings.mutate('llm-pi-ai', [{ op: 'unset', path: ['providers', CHATGPT_PROVIDER] }], current.revision)
          await credentials.unset(KEY_REF)
          rt.dropCatalog()
        }
        return []
      }
      if (!previous && status.state !== 'connected' && !refreshModels) return []
      let models = previous?.models ?? []
      const route = await call('chatgpt:route')
      await credentials.set(KEY_REF, route.secret)
      const write = async list => {
        // The sync owns the route's connection and models; what the provider page set
        // beside them (its retry policy) stays.
        const stored = section(settings)?.user?.providers?.[CHATGPT_PROVIDER]
        const { displayName: _name, api: _api, baseURL: _url, apiKeyEnv: _ref, models: _models, compat: _compat, ...kept } = stored && typeof stored === 'object' ? stored : {}
        const profile = { ...kept, displayName: 'ChatGPT (plan)', api: 'openai-responses', baseURL: route.baseURL,
          apiKeyEnv: KEY_REF, models: list, compat: { supportsDeveloperRole: true },
        }
        await settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', CHATGPT_PROVIDER], value: profile }], section(settings)?.revision)
        rt.dropCatalog()
      }
      if (previous) await write(models)
      if (refreshModels || status.state === 'connected') models = await call('chatgpt:models')
      // Seed the route with bare ids/names so saveProviderModels writes the normalized
      // pi-ai fields (input, contextWindow, reasoningEfforts) without leaving extra keys.
      if (!previous && models.length) {
        await write(models.map(({ id, name }) => ({ id, ...(typeof name === 'string' && name.trim() !== '' ? { name: name.trim() } : {}) })))
      }
      if (models.length) await rt.saveProviderModels({ provider: CHATGPT_PROVIDER, models })
      return models
    }
    const result = pending.then(work)
    pending = result.catch(() => {})
    return result
  }
  const chatgpt = () => call('chatgpt:status')
  const chatgptSignIn = async body => {
    const status = await call('chatgpt:sign-in', { consent: body?.consent === true })
    if (enabled) await synchronize(status)
    return status
  }
  const chatgptModels = async () => {
    if (!enabled) return unsupported()
    return synchronize(await chatgpt(), true)
  }
  // Route forked sessions onto their parent cache affinity root so providers that
  // partition prompt KV caches by session/cache key (such as OpenAI Responses /
  // ChatGPT plan) hit the parent's warm cache on step 1 instead of cold-starting.
  // Installed right before `usage` so all earlier hooks (tool scoping, images,
  // secrets) observe the real child sessionId first, while `usage` stays the last
  // `llm/stream` listener and still journals the real child via `originalSessionId`.
  const affinityOriginal = new WeakMap()
  const isCacheAffinityRewritten = options => options !== null && typeof options === 'object' && affinityOriginal.has(options)
  const originalSessionId = options => (options !== null && typeof options === 'object' ? affinityOriginal.get(options) : undefined)
  // Cordis waterfall listeners cannot pass a replacement request to `next()`, while
  // dsh-agent-loop freezes the request it built. A frozen request therefore re-enters
  // `llm/stream` through DSH's official public re-entry pattern, exactly like the tool
  // scoping, image, built-in pack, and secrets hooks: the rewritten copy is already
  // registered in `affinityOriginal`, so this listener passes it straight through while
  // every earlier DS Bot hook skips on `isCacheAffinityRewritten`, and `usage` (the
  // last listener) still journals the real child session via `originalSessionId`.
  rt.ctx.on?.('llm/stream', function cacheAffinitySession(options, next) {
    if (affinityOriginal.has(options)) return next()
    if (typeof options.sessionId !== 'string' || options.sessionId === '') return next()
    if (rt.ownRequest?.(options) && !['aside', 'compaction', 'handoff', 'steward'].includes(options.purpose)) return next()
    if (rt.isLocalAgentRoute?.(options.provider) === true) return next()
    const affinity = rt.cacheAffinityOf?.(options.sessionId) ?? options.sessionId
    let cacheSessionId
    if (options.purpose === 'session-title') {
      cacheSessionId = stableCacheKey('title', options.sessionId)
    } else if (options.purpose === 'aside' || (['compaction', 'handoff'].includes(options.purpose) && isPrefixReusableCompaction(options))) {
      // A compaction checkpoint or handoff note written on the conversation's exact
      // byte prefix shares the live session's cache key; every other checkpoint,
      // handoff retry, or steward decision stays inside the isolated compact namespace.
      cacheSessionId = stableCacheKey('session', affinity)
    } else if (['compaction', 'handoff', 'steward'].includes(options.purpose)) {
      cacheSessionId = stableCacheKey('compact', options.sessionId)
    } else if (options.purpose !== undefined) {
      return next()
    } else {
      cacheSessionId = stableCacheKey('session', affinity)
    }
    if (cacheSessionId === undefined || cacheSessionId === options.sessionId) return next()
    if (!Object.isFrozen(options)) {
      affinityOriginal.set(options, options.sessionId)
      options.sessionId = cacheSessionId
      return next()
    }
    const rewritten = Object.freeze({ ...options, sessionId: cacheSessionId })
    affinityOriginal.set(rewritten, options.sessionId)
    return rt.ctx.llm.stream(rewritten)
  })
  // Contribute standard session-affinity routing headers (`x-session-affinity`,
  // `x-session-id`) through DSH's official `llm-pi-ai/request-headers` waterfall
  // so multi-replica OpenAI-compatible clusters and gateways pin consecutive turns
  // to the same KV-cache replica. Only reuses digests genuinely minted in-process
  // by `stableCacheKey` (raw lookalike IDs are still hashed) and preserves any
  // user-configured header overrides.
  rt.ctx.on?.('llm-pi-ai/request-headers', function sessionAffinityHeaders(request, headers, next) {
    const raw = typeof request?.sessionId === 'string' ? request.sessionId : ''
    if (raw !== '' && typeof headers?.has === 'function' && typeof headers?.set === 'function') {
      const affinity = isIssuedCacheKey(raw) ? raw : stableCacheKey('session', raw)
      if (affinity !== undefined) {
        if (!headers.has('x-session-affinity')) headers.set('x-session-affinity', affinity)
        if (!headers.has('x-session-id')) headers.set('x-session-id', affinity)
      }
    }
    return next()
  })
  Object.assign(rt, { chatgpt, chatgptSignIn, chatgptModels, isCacheAffinityRewritten, originalSessionId,
    chatgptCancel: () => call('chatgpt:cancel'),
    chatgptSignOut: async () => {
      const status = await call('chatgpt:sign-out')
      if (enabled) await synchronize(status)
      return status
    },
  })
  if (enabled) rt.ctx.effect(() => {
    const changed = message => {
      if (message?.type === 'chatgpt:changed') rt.chatgptStatus = message.status
    }
    ipc.on('message', changed)
    void chatgpt().then(status => synchronize(status)).catch(() => rt.warn?.('ds-bot: ChatGPT route could not be refreshed.'))
    return () => ipc.off('message', changed)
  }, 'ds-bot: ChatGPT connection')
}
