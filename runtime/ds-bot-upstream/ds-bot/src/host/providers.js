// Model providers and their API keys, for a window that has no DSH Models page of its
// own. DSH keeps all of it: a provider route in the settings of the adapter that serves
// it, the route's key in DSH's credential store under the reference the route names.
// The providers to add are the ones DSH's directory of configurable providers offers.

import { serviceOf } from './services.js'
import { CHATGPT_PROVIDER } from './chatgpt.js'
import { PROTOCOLS, protocolsOf, reasoningLevelsOf, retryShapeOf, schemaDefault } from './provider-schema.js'
export { PROTOCOLS } from './provider-schema.js'
const PI_AI = 'llm-pi-ai'
const DEEPSEEK = 'llm-deepseek'
const ROUTE_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
// The protocols whose model-listing the pi-ai adapter can read. A route on any other
// protocol has no refresh entry: the adapter would answer DISCOVERY_UNSUPPORTED.
const LISTABLE_PROTOCOLS = new Set([...PROTOCOLS, 'google-generative-ai'])
// DeepSeek's Messages endpoint when neither the profile nor $DEEPSEEK_BASE_URL names one.
const DEEPSEEK_ENDPOINT = 'https://api.deepseek.com/anthropic'
// What an empty capacity field is worth on each adapter family, shown beside the field.
export const PI_AI_DEFAULTS = { contextWindow: 128000, maxTokens: 16384, input: ['text'] }
export const DEEPSEEK_DEFAULTS = { contextWindow: 128000, maxTokens: 16384, input: ['text'] }
const MAX_MODELS = 500
// pi-ai guesses compatibility from the endpoint hostname and treats any unrecognized
// gateway as OpenAI's own server (sending the `developer` role, `store: false`, and
// `max_completion_tokens`). Every OpenAI-compatible server accepts `system` and
// `max_tokens`, and reasoning models such as Kimi and DeepSeek require
// `reasoning_content` on replayed assistant messages.
const CUSTOM_COMPAT = {
  'openai-completions': {
    supportsDeveloperRole: false,
    supportsStore: false,
    maxTokensField: 'max_tokens',
    requiresReasoningContentOnAssistantMessages: true,
  },
  'openai-responses': {
    supportsDeveloperRole: false,
  },
}
const RESPONSES_PROVIDERS = new Set(['openai', 'xai', 'meta'])
const COMPLETIONS_PROVIDERS = new Set([
  'ant-ling', 'baseten', 'cerebras', 'cloudflare-ai-gateway', 'cloudflare-workers-ai',
  'deepseek', 'fireworks', 'github-copilot', 'groq', 'huggingface', 'kimi-coding',
  'moonshotai', 'moonshotai-cn', 'nvidia', 'opencode', 'opencode-go', 'openrouter',
  'qwen-token-plan', 'qwen-token-plan-cn', 'qwen-token-plan-individual', 'together',
  'xiaomi', 'xiaomi-token-plan-ams', 'xiaomi-token-plan-cn', 'xiaomi-token-plan-sgp',
  'zai', 'zai-coding-cn',
])
const catalogProtocol = id => (RESPONSES_PROVIDERS.has(id) ? 'openai-responses' : COMPLETIONS_PROVIDERS.has(id) ? 'openai-completions' : undefined)

// The reference DSH's own Models page derives for a route's key, so a provider added
// here and one added there read the same key.
export const keyRefFor = provider => `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

// What an HTTP header can carry, like DSH's own key check: a pasted `NAME=value` line
// or a quoted value would be stored as the key and refused by the provider.
export function checkKey(value) {
  const key = typeof value === 'string' ? value.trim() : ''
  if (key === '') throw invalid('Enter the API key')
  if (/^[A-Za-z_][A-Za-z0-9_]*=[^=]/.test(key)) throw invalid('Paste only the key, not a NAME=value line')
  if (/^(["']).*\1$/.test(key)) throw invalid('Paste the key without quotes')
  if (!/^[\x21-\x7E]+$/.test(key)) throw invalid('An API key has no spaces or special characters')
  return key
}

function checkEndpoint(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  let url
  try { url = new URL(text) } catch { throw invalid('Enter the endpoint as an http or https address') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw invalid('Enter the endpoint as an http or https address')
  return text
}

function lookupKnownModel(known, rawId) {
  if (!known || known.size === 0 || typeof rawId !== 'string') return undefined
  const id = rawId.trim().toLowerCase()
  if (id === '') return undefined
  const bare = id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id
  return known.get(id) ?? known.get(bare) ?? (bare.startsWith('kimi-') ? known.get(bare.slice(5)) : known.get(`kimi-${bare}`))
}

const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

// DSH's llm-pi-ai schema accepts `false` (explicit non-reasoning) or a dict of
// pi-ai thinking levels with at least one level beyond `off`.
function normalizeReasoningEfforts(raw) {
  if (raw === false) return false
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const mapped = {}
  for (const [level, wire] of Object.entries(raw)) {
    if (!THINKING_LEVELS.has(level)) continue
    if (wire === null && level === 'off') mapped.off = null
    else if (typeof wire === 'string' && wire.trim() !== '') mapped[level] = wire.trim()
  }
  return Object.keys(mapped).some(level => level !== 'off') ? mapped : undefined
}

function reasoningLevelsFromModelInfo(info) {
  const efforts = info?.reasoning?.efforts
  if (!Array.isArray(efforts) || efforts.length === 0) return undefined
  const levels = []
  for (const effort of efforts) {
    const id = typeof effort?.id === 'string' ? effort.id : ''
    if (!THINKING_LEVELS.has(id) || levels.includes(id)) continue
    levels.push(id)
  }
  return levels.some(level => level !== 'off') ? levels : undefined
}

function openaiReasoningEfforts(info) {
  const efforts = info?.reasoning?.efforts
  if (!Array.isArray(efforts) || efforts.length === 0) return undefined
  const mapped = {}
  for (const effort of efforts) {
    const id = typeof effort?.id === 'string' ? effort.id : ''
    // Omit 'off' unless the server explicitly confirmed default_reasoning_level === 'none',
    // so Default (unset effort) keeps omitting `reasoning` instead of sending effort='none'.
    if (id === 'off' || !THINKING_LEVELS.has(id)) continue
    mapped[id] = id
  }
  return normalizeReasoningEfforts(mapped)
}

// Conservative fallback for OpenAI Responses reasoning families when /v1/models omits
// supported_reasoning_levels and no official `openai` route is configured. Never guesses
// 'off' so Default preserves upstream server defaults, and never matches chat-only models.
function fallbackChatGPTReasoningEfforts(rawId) {
  const id = typeof rawId === 'string' ? rawId.trim().toLowerCase() : ''
  if (id === '' || id.includes('chat-latest') || /^gpt-4\b|^gpt-4[.-]|^gpt-3\b|^gpt-3[.-]/.test(id)) return undefined
  if (/^gpt-5-pro(?:$|-)/.test(id)) return { high: 'high' }
  if (/^gpt-5\.[245]-pro(?:$|-)/.test(id)) return { medium: 'medium', high: 'high', xhigh: 'xhigh' }
  if (/^gpt-5(?:-mini|-nano)?(?:$|-\d)/.test(id)) return { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high' }
  if (/^gpt-5\.1(?:$|-)/.test(id)) return { low: 'low', medium: 'medium', high: 'high' }
  if (/^gpt-5\.[2345](?:$|-)/.test(id)) return { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' }
  if (/^gpt-(?:5\.[6-9]|[6-9](?:\.\d+)?)(?:$|-)/.test(id)) return { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' }
  if (/^(?:o1|o3|o4-mini)(?:$|-)/.test(id)) return { low: 'low', medium: 'medium', high: 'high' }
  return undefined
}

// A model as the route stores it: what discovery told about it, under pi-ai's names,
// with any missing capacity or modalities filled from a known catalog model of the same id.
function modelEntry(model, known) {
  const id = typeof model === 'string' ? model.trim() : typeof model?.id === 'string' ? model.id.trim() : ''
  if (id === '') throw invalid('Every model needs an id')
  const match = lookupKnownModel(known, id)
  const whole = value => (Number.isInteger(value) && value > 0 ? value : undefined)
  const contextWindow = whole(model?.contextWindow) ?? whole(match?.contextWindow)
  const maxTokens = whole(model?.maxTokens)
  const rawInput = Array.isArray(model?.inputModalities) && model.inputModalities.length > 0
    ? model.inputModalities
    : Array.isArray(model?.input) && model.input.length > 0
      ? model.input
      : match?.inputModalities
  const input = Array.isArray(rawInput) ? rawInput.filter(kind => typeof kind === 'string') : []
  const reasoningEfforts = normalizeReasoningEfforts(model?.reasoningEfforts)
  return {
    id,
    ...(typeof model?.name === 'string' && model.name.trim() !== '' ? { name: model.name.trim() } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxTokens ? { maxTokens } : {}),
    ...(input.length > 0 ? { input } : {}),
    ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
  }
}

function compatForRoute(id, profile) {
  if (typeof profile !== 'object' || profile === null) return undefined
  const api = typeof profile.api === 'string'
    ? profile.api
    : (typeof profile.baseURL === 'string' || Array.isArray(profile.models)) ? catalogProtocol(id) : undefined
  const defaults = CUSTOM_COMPAT[api]
  if (defaults === undefined) return undefined
  const current = typeof profile.compat === 'object' && profile.compat !== null ? profile.compat : {}
  if (Object.keys(defaults).every(key => current[key] !== undefined)) return undefined
  return { ...defaults, ...current }
}

const stale = () => Object.assign(new Error('The provider settings changed in another window; open the provider again and retry'), { code: 'bot/stale' })
const whole = value => (Number.isInteger(value) && value > 0 ? value : undefined)
const isRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value)
const MODALITIES = ['text', 'image']
const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b)
// Path writes that turn `before` into `after` leaf by leaf, as DSH's own Models page
// writes them: an object field the page did not restate keeps what it holds. Arrays
// and other values are written whole.
function leafOps(path, before, after) {
  if (!isRecord(before) || !isRecord(after)) return sameValue(before, after) ? [] : [{ op: 'set', path, value: after }]
  const ops = []
  for (const key of Object.keys(before)) {
    if (!Object.hasOwn(after, key)) ops.push({ op: 'unset', path: [...path, key] })
  }
  for (const [key, value] of Object.entries(after)) {
    if (!Object.hasOwn(before, key)) ops.push({ op: 'set', path: [...path, key], value })
    else ops.push(...leafOps([...path, key], before[key], value))
  }
  return ops
}
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
// Node timers, which DSH's retry backoff uses, take at most this many milliseconds.
const MAX_DELAY_MS = 2_147_483_647

// One model as the page sent it, with the fields this page edits checked and every other
// field (compatibility switches, descriptions, image limits) kept as stored.
function cleanModel(raw, family, { withId = true } = {}) {
  if (!isRecord(raw)) throw invalid('Every model needs an id')
  const out = {}
  for (const [field, value] of Object.entries(raw)) {
    if (value === undefined || value === null || UNSAFE_KEYS.has(field)) continue
    out[field] = value
  }
  if (withId) {
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    if (id === '') throw invalid('Every model needs an id')
    out.id = id
  } else {
    delete out.id
  }
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 120) : ''
  if (name === '' || name === out.id) delete out.name
  else out.name = name
  for (const field of ['contextWindow', 'maxTokens']) {
    if (out[field] === undefined) continue
    if (whole(out[field]) === undefined) throw invalid(`${field === 'contextWindow' ? 'Context window' : 'Max output'} must be a whole number above zero`)
  }
  // pi-ai names its input types `input`, DeepSeek `inputModalities`.
  const inputField = family === 'deepseek' ? 'inputModalities' : 'input'
  const otherField = family === 'deepseek' ? 'input' : 'inputModalities'
  if (out[otherField] !== undefined && out[inputField] === undefined) out[inputField] = out[otherField]
  delete out[otherField]
  if (out[inputField] !== undefined) {
    const kinds = Array.isArray(out[inputField]) ? MODALITIES.filter(kind => out[inputField].includes(kind)) : []
    if (kinds.length === 0) delete out[inputField]
    else out[inputField] = kinds
  }
  // DeepSeek refuses image limits on a model that takes no images, text-only by default.
  if (family === 'deepseek' && !(out.inputModalities ?? []).includes('image')) {
    delete out.imagePixelBudget
    delete out.imageMaxBytes
  }
  if (family === 'pi-ai' && out.reasoningEfforts !== undefined) {
    const efforts = normalizeReasoningEfforts(out.reasoningEfforts)
    if (efforts === undefined) delete out.reasoningEfforts
    else out.reasoningEfforts = efforts
  }
  return out
}

function cleanModels(raw, family, declared) {
  if (!Array.isArray(raw)) throw invalid('The model list must be a list')
  if (raw.length > MAX_MODELS) throw invalid(`At most ${MAX_MODELS} models can be kept`)
  const models = raw.map(model => cleanModel(model, family))
  if (new Set(models.map(model => model.id)).size !== models.length) throw invalid('Two models have the same id')
  // An empty list on a catalog route serves the whole catalog again.
  if (models.length === 0) {
    if (family === 'pi-ai' && !declared) return undefined
    throw invalid('Add at least one model')
  }
  return models
}

function cleanRetry(raw) {
  if (!isRecord(raw)) throw invalid('The retry policy must be an object')
  const mode = raw.mode === 'always' ? 'always' : raw.mode === 'normal' ? 'normal' : undefined
  if (mode === undefined) throw invalid('Choose a retry mode')
  const out = { mode }
  if (mode === 'normal') {
    if (raw.maxRetries !== undefined) {
      if (!Number.isInteger(raw.maxRetries) || raw.maxRetries < 0) throw invalid('Retries must be a whole number')
      out.maxRetries = raw.maxRetries
    }
    if (raw.retryableCodes !== undefined) {
      const codes = Array.isArray(raw.retryableCodes) ? [...new Set(raw.retryableCodes.filter(code => typeof code === 'string').map(code => code.trim()).filter(Boolean))] : []
      if (codes.length === 0) throw invalid('Keep at least one error to retry')
      out.retryableCodes = codes
    }
  }
  if (raw.backoff !== undefined) {
    if (!isRecord(raw.backoff)) throw invalid('The backoff must be an object')
    const backoff = {}
    for (const field of ['initialDelayMs', 'maxDelayMs']) {
      const value = raw.backoff[field]
      if (value === undefined || value === null) continue
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw invalid('A delay must be a number above zero')
      if (value > MAX_DELAY_MS) throw invalid('A delay must be at most 2147483647 ms')
      backoff[field] = value
    }
    if (backoff.initialDelayMs !== undefined && backoff.maxDelayMs !== undefined && backoff.initialDelayMs > backoff.maxDelayMs) {
      throw invalid('The first delay cannot be longer than the longest delay')
    }
    const jitter = raw.backoff.jitterRatio
    if (jitter !== undefined && jitter !== null) {
      if (typeof jitter !== 'number' || !Number.isFinite(jitter) || jitter < 0 || jitter > 1) throw invalid('Jitter must be between 0 and 1')
      backoff.jitterRatio = jitter
    }
    if (Object.keys(backoff).length > 0) out.backoff = backoff
  }
  return out
}

// A field from the provider page, checked; undefined means put it back to what it inherits.
function cleanField(field, value, { family, declared, protocols }) {
  switch (field) {
    case 'displayName': {
      const name = typeof value === 'string' ? value.trim().slice(0, 80) : ''
      return name === '' ? undefined : name
    }
    case 'baseURL':
      return typeof value === 'string' && value.trim() === '' ? undefined : checkEndpoint(value)
    case 'api':
      if (!protocols.includes(value)) throw invalid(`The protocol must be one of ${protocols.join(', ')}`)
      return value
    case 'models':
      return cleanModels(value, family, declared)
    case 'modelOverrides': {
      if (!isRecord(value)) throw invalid('Model customizations must be an object')
      const out = {}
      for (const [id, override] of Object.entries(value)) {
        const cleaned = cleanModel(override, family, { withId: false })
        if (Object.keys(cleaned).length > 0) out[id] = cleaned
      }
      return Object.keys(out).length === 0 ? undefined : out
    }
    case 'retryPolicy':
      return cleanRetry(value)
    default:
      throw invalid(`Unknown field ${field}`)
  }
}

export function install(rt) {
  const { ctx } = rt

  const seams = () => {
    const settings = ctx.get?.('settings')
    const credentials = ctx.get?.('credentials')
    return settings && credentials && ctx.llm.listConfigurableProviders ? { settings, credentials } : undefined
  }
  const usable = () => {
    const found = seams()
    if (found === undefined) throw invalid('This DSH cannot set up model providers')
    return found
  }
  const sections = settings => new Map(settings.describe({ redactSecrets: true }).map(section => [section.ns, section]))
  const profileOf = (entry, map, layer = 'value') => entry.settingsPath.reduce((value, key) => value?.[key], map.get(entry.settingsNs)?.[layer])
  const refOf = profile => (typeof profile?.apiKeyEnv === 'string' && profile.apiKeyEnv !== '' ? profile.apiKeyEnv : undefined)
  const entryOf = provider => ctx.llm.listConfigurableProviders().find(entry => entry.provider === provider)

  let knownCache
  async function knownCatalogModels() {
    if (knownCache !== undefined) return knownCache
    const entries = (ctx.llm.listConfigurableProviders?.() ?? [])
      .filter(entry => entry.settingsNs === PI_AI && entry.declared === false && (entry.nativeAuth !== undefined || entry.defaultBaseURL !== undefined))
    if (entries.length === 0) return new Map()
    const map = new Map()
    const remember = (key, model) => {
      if (key && !map.has(key)) map.set(key, model)
    }
    for (const entry of entries) {
      let list = []
      try { list = await ctx.llm.discoverModels(PI_AI, { provider: entry.provider }) } catch { continue }
      for (const model of list) {
        const id = typeof model?.id === 'string' ? model.id.trim().toLowerCase() : ''
        if (!id) continue
        remember(id, model)
        const bare = id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id
        remember(bare, model)
        if (bare.startsWith('kimi-')) remember(bare.slice(5), model)
      }
    }
    knownCache = map
    return map
  }

  // Backfill compatibility defaults onto custom routes (and catalog routes pointed at a
  // custom gateway) that were saved before DS Bot wrote `compat`, or added through DSH's
  // own Models page. Explicit user settings win per field.
  let repairing = Promise.resolve()
  async function ensureCustomCompat() {
    const found = seams()
    if (found === undefined) return
    const section = sections(found.settings).get(PI_AI)
    const userProviders = section?.user?.providers
    if (!userProviders || typeof userProviders !== 'object') return
    const ops = []
    for (const [id, profile] of Object.entries(userProviders)) {
      const nextCompat = compatForRoute(id, profile)
      if (nextCompat !== undefined) ops.push({ op: 'set', path: ['providers', id, 'compat'], value: nextCompat })
    }
    if (ops.length === 0) return
    await found.settings.mutate(PI_AI, ops, section.revision)
    rt.dropCatalog()
  }
  function repairRoutes() {
    repairing = repairing.then(ensureCustomCompat, ensureCustomCompat).catch(() => {})
    return repairing
  }
  repairRoutes()

  // Per provider route, the credential its DSH settings name as its API key. A
  // provider with none authenticates some other way.
  function keyRefs() {
    const found = seams()
    if (found === undefined) return new Map()
    const map = sections(found.settings)
    const refs = new Map()
    const llm = serviceOf(ctx, 'llm')
    if (llm === undefined) return refs
    for (const entry of llm.listConfigurableProviders()) {
      const ref = refOf(profileOf(entry, map))
      if (ref !== undefined) refs.set(entry.provider, ref)
    }
    return refs
  }

  async function missingKeys(providers) {
    await repairRoutes()
    let refs
    try { refs = keyRefs() } catch { return new Set() }
    const missing = new Set()
    await Promise.all(providers.filter(id => refs.has(id)).map(async (id) => {
      const info = await seams().credentials.describe(refs.get(id)).catch(() => undefined)
      if (info?.configured === false) missing.add(id)
    }))
    return missing
  }

  // The providers set up in DSH, with their models and key state, and the ones DSH
  // can add. A provider with no key and no models (DeepSeek's account route before a
  // sign-in) is left out.
  async function providersView() {
    await repairRoutes()
    const found = seams()
    if (found === undefined) return { available: false }
    const map = sections(found.settings)
    const catalog = await rt.catalog({ fresh: true })
    const providers = []
    const addable = []
    for (const entry of ctx.llm.listConfigurableProviders()) {
      const profile = profileOf(entry, map)
      if (entry.settingsNs === PI_AI && profile === undefined) {
        if (entry.declared !== true) addable.push({ id: entry.provider, name: entry.displayName })
        continue
      }
      const ref = refOf(profile)
      const models = catalog.filter(model => model.provider === entry.provider).map(model => ({ id: model.id, ref: model.ref, name: model.name }))
      if (ref === undefined && models.length === 0 && entry.error === undefined) continue
      const info = ref === undefined ? undefined : await found.credentials.describe(ref).catch(() => undefined)
      // A route can be refreshed when DSH's pi-ai discovery can list its endpoint and
      // the route has a user layer to write the new model list into. Native and
      // subscription routes (other settings namespaces, or base-only routes) have no
      // such entry; they are not named here.
      const listable = entry.settingsNs === PI_AI && profile !== undefined
        && typeof profile.baseURL === 'string' && profile.baseURL !== ''
        && LISTABLE_PROTOCOLS.has(typeof profile.api === 'string' ? profile.api : 'openai-completions')
      const refreshable = listable && profileOf(entry, map, 'user') !== undefined
      const declared = (Array.isArray(profile?.models) ? profile.models : []).map(model => {
        const id = typeof model === 'string' ? model : model?.id
        if (typeof id !== 'string' || id.trim() === '') return undefined
        return { id, ref: `${entry.provider}/${id}`, name: typeof model?.name === 'string' && model.name.trim() !== '' ? model.name : id }
      }).filter(Boolean)
      providers.push({
        id: entry.provider,
        ...(entry.provider === CHATGPT_PROVIDER ? { auth: 'chatgpt' } : {}),
        name: entry.displayName,
        models,
        declaredModels: declared,
        refreshable,
        key: ref === undefined ? null : { configured: info?.configured === true, writable: entry.provider !== CHATGPT_PROVIDER && info?.writable !== false },
        removable: entry.provider !== CHATGPT_PROVIDER && entry.settingsNs === PI_AI && profileOf(entry, map, 'user') !== undefined && profileOf(entry, map, 'base') === undefined,
        custom: entry.declared === true,
        editable: fieldsOf(entry).length > 0,
        ...(entry.error ? { error: entry.error } : {}),
      })
    }
    // The ones that come with the setup first, then the added ones as DSH lists them.
    providers.sort((a, b) => Number(a.removable) - Number(b.removable))
    return { available: true, providers, addable, protocols: protocolsOf(map.get(PI_AI)), revision: map.get(PI_AI)?.revision }
  }

  async function writableRef(provider) {
    if (provider === CHATGPT_PROVIDER) throw invalid('Use ChatGPT sign-in and sign-out to manage this connection, not an API key.')
    const ref = keyRefs().get(provider)
    if (ref === undefined) throw invalid(`${provider} takes no API key here`)
    if ((await usable().credentials.describe(ref)).writable === false) throw invalid(`The API key for ${provider} is set outside DS Bot and cannot be changed here`)
    return ref
  }

  // A key is only ever written; nothing here reads one back.
  async function setProviderKey(provider, value) {
    if (provider === CHATGPT_PROVIDER) throw invalid('Use ChatGPT sign-in and sign-out to manage this connection, not an API key.')
    const key = checkKey(value)
    await usable().credentials.set(await writableRef(provider), key)
    rt.dropCatalog()
  }

  async function clearProviderKey(provider) {
    await usable().credentials.unset(await writableRef(provider))
    rt.dropCatalog()
  }

  // `provider` from DSH's directory, or a route the user declares (`custom`) for an
  // endpoint DSH ships nothing about. The route goes in first, then its key, as DSH's
  // own Models page does it: a failed key write leaves a provider that asks for one.
  async function addProvider(body) {
    await repairing
    const { settings, credentials } = usable()
    const provider = String(body.provider ?? '').trim()
    if (provider === CHATGPT_PROVIDER) throw invalid('Use ChatGPT sign-in to add this connection.')
    const custom = body.custom === true
    const known = custom ? await knownCatalogModels() : undefined
    const map = sections(settings)
    const entry = entryOf(provider)
    if (entry !== undefined && (entry.settingsNs !== PI_AI || profileOf(entry, map) !== undefined)) throw invalid(`${provider} is already set up`)
    if (!custom && (entry === undefined || entry.declared === true)) throw invalid(`DSH offers no provider ${provider}`)
    if (custom && !ROUTE_ID.test(provider)) throw invalid('A provider id is lowercase letters, digits and dashes, starting with a letter')
    if (custom && entry !== undefined) throw invalid(`DSH already offers ${provider}; add it from its list`)
    const key = typeof body.key === 'string' && body.key.trim() !== '' ? checkKey(body.key) : undefined
    const ref = keyRefFor(provider)
    const info = await credentials.describe(ref)
    if (key !== undefined && info.writable === false) throw invalid(`The API key for ${provider} is set outside DS Bot and cannot be changed here`)
    // A blank key keeps a key that is already there, else the provider's own sign-in.
    const keyed = key !== undefined || info.configured === true
    const protocols = protocolsOf(map.get(PI_AI))
    const profile = custom ? customProfile(body, known, protocols) : {}
    // What the page set before adding: an endpoint, a model list, a retry policy.
    const extra = body.config && typeof body.config === 'object' ? body.config : {}
    const allowed = custom ? ['retryPolicy'] : ['baseURL', 'models', 'modelOverrides', 'retryPolicy']
    for (const [field, raw] of Object.entries(extra)) {
      if (!allowed.includes(field)) throw invalid(`${provider} cannot set ${field} here`)
      const value = raw === null ? undefined : cleanField(field, raw, { family: 'pi-ai', declared: custom, protocols })
      if (value !== undefined) profile[field] = value
    }
    if (keyed) profile.apiKeyEnv = ref
    await settings.mutate(PI_AI, [{ op: 'set', path: entry?.settingsPath ?? ['providers', provider], value: profile }], map.get(PI_AI)?.revision)
    if (key !== undefined) await credentials.set(ref, key)
    rt.dropCatalog()
    rt.contextRuntime?.clearWindowCache?.()
    rt.contextRuntime?.clearLearnedCeiling?.(provider)
    return providersView()
  }

  function customProfile(body, known, protocols = PROTOCOLS) {
    if (!protocols.includes(body.api)) throw invalid(`The protocol must be one of ${protocols.join(', ')}`)
    const rawModels = Array.isArray(body.models) ? body.models : []
    if (rawModels.length > MAX_MODELS) throw invalid(`At most ${MAX_MODELS} models can be kept`)
    const models = rawModels.map(model => modelEntry(model, known))
    if (models.length === 0) throw invalid('Add at least one model')
    if (new Set(models.map(model => model.id)).size !== models.length) throw invalid('Two models have the same id')
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : ''
    const compat = CUSTOM_COMPAT[body.api]
    return {
      ...(name ? { displayName: name } : {}),
      api: body.api,
      baseURL: checkEndpoint(body.baseURL),
      ...(compat ? { compat: { ...compat } } : {}),
      models,
    }
  }

  // Cached unmodified catalog reasoning level ids per `provider\0modelId`, observed only
  // when the user layer has no explicit reasoningEfforts override on that model. Stores
  // supported level ids (never fabricated wire spellings) or `false` for non-reasoning.
  const nativeCatalogLevels = new Map()

  // The models an endpoint (or a provider DSH ships) says it serves. The key typed for
  // the question goes with it and is not stored.
  async function discoverModels(body) {
    const { settings } = usable()
    const map = sections(settings)
    const protocols = protocolsOf(map.get(PI_AI))
    const provider = typeof body.provider === 'string' && body.provider !== '' ? body.provider : undefined
    const entry = provider === undefined ? undefined : entryOf(provider)
    const profile = entry !== undefined && entry.settingsNs === PI_AI ? profileOf(entry, map) : undefined
    const stored = entry !== undefined && entry.settingsNs === PI_AI
      && (profile !== undefined || entry.declared === false)
    // An existing route is discovered through the profile DSH already has: the endpoint,
    // protocol, headers and the credential reference it names. The stored key never comes
    // back to the client; DSH's stored profile resolves it for the named provider.
    // An endpoint or protocol edited on the page but not saved yet is asked as a draft,
    // with only the key typed for it: a stored key never goes to an unsaved endpoint.
    const draftURL = typeof body.baseURL === 'string' && body.baseURL.trim() !== '' ? checkEndpoint(body.baseURL) : undefined
    const draftApi = protocols.includes(body.api) ? body.api : undefined
    const savedApi = profile?.api ?? (entry?.declared === false ? catalogProtocol(provider) : 'openai-completions')
    const drafted = stored && ((draftURL !== undefined && draftURL !== (profile?.baseURL ?? entry.defaultBaseURL)) || (draftApi !== undefined && savedApi !== undefined && draftApi !== savedApi))
    const typedKey = typeof body.key === 'string' && body.key.trim() !== '' ? checkKey(body.key) : undefined
    const request = stored && !drafted
      ? {
          provider,
          ...(typeof profile?.baseURL === 'string' && profile.baseURL !== '' ? { baseURL: profile.baseURL } : {}),
          ...(typeof profile?.api === 'string' ? { api: profile.api } : {}),
          ...(typedKey !== undefined ? { apiKey: typedKey } : {}),
        }
      : drafted
        ? { baseURL: draftURL ?? profile?.baseURL ?? entry.defaultBaseURL, ...(draftApi ?? profile?.api ? { api: draftApi ?? profile.api } : {}), ...(typedKey !== undefined ? { apiKey: typedKey } : {}) }
        : {
          baseURL: checkEndpoint(body.baseURL),
          ...(protocols.includes(body.api) ? { api: body.api } : {}),
          ...(typeof body.key === 'string' && body.key.trim() !== '' ? { apiKey: checkKey(body.key) } : {}),
        }
    const models = await ctx.llm.discoverModels(PI_AI, request)
    const known = request.provider === undefined ? await knownCatalogModels() : undefined
    return models.slice(0, MAX_MODELS).map((model) => {
      const match = lookupKnownModel(known, model.id)
      const contextWindow = model.contextWindow ?? match?.contextWindow
      const inputModalities = model.inputModalities ?? match?.inputModalities
      return {
        id: model.id,
        ...(model.name ? { name: model.name } : {}),
        ...(contextWindow ? { contextWindow } : {}),
        ...(model.maxTokens ? { maxTokens: model.maxTokens } : {}),
        ...(inputModalities ? { inputModalities: [...inputModalities] } : {}),
      }
    })
  }

  // Which editor a provider's settings take: a pi-ai route, the DeepSeek section, or none.
  const familyOf = entry => (entry?.settingsNs === PI_AI ? 'pi-ai' : entry?.settingsNs === DEEPSEEK ? 'deepseek' : undefined)
  // The profile fields this page edits. A route the adapter ships keeps its own name and
  // protocol; only a hand-declared route names them.
  const fieldsOf = (entry) => {
    const family = familyOf(entry)
    if (family === 'deepseek') return ['baseURL', 'models', 'retryPolicy']
    if (family !== 'pi-ai') return []
    // ChatGPT's route and endpoint belong to its sign-in; only its models and retries are the user's.
    if (entry.provider === CHATGPT_PROVIDER) return ['models', 'retryPolicy']
    return entry.declared === true
      ? ['displayName', 'baseURL', 'api', 'models', 'retryPolicy']
      : ['baseURL', 'models', 'modelOverrides', 'retryPolicy']
  }
  const sectionPath = (entry, field) => [...entry.settingsPath, field]
  const credentialHints = (entry) => {
    const endpointEnv = new Set(entry.baseURLEnv ?? [])
    return (entry.nativeAuth?.env ?? []).filter(name => !endpointEnv.has(name))
  }

  // Everything one provider's page shows: its key, endpoint and protocol, its model list
  // as the user layer holds it beside what it inherits, and its retry policy. Secrets
  // never ride: a stored key shows only the store's masked preview.
  // A blank route for an endpoint DSH ships nothing about: what the add page offers.
  function customTemplate(map, settings) {
    const section = map.get(PI_AI)
    return {
      id: '', name: '', family: 'pi-ai', declared: true, isNew: true,
      revision: section?.revision,
      writable: settings.writable !== false,
      removable: false,
      key: { ref: '', configured: false, writable: true },
      env: [],
      fields: ['displayName', 'baseURL', 'api', 'models', 'retryPolicy'],
      displayName: { value: '', placeholder: '' },
      baseURL: { value: '', placeholder: '', env: [] },
      api: { value: '', choices: protocolsOf(section) },
      models: { user: null, overrides: null, inherited: [], installed: [], served: [], defaults: PI_AI_DEFAULTS, reasoningLevels: reasoningLevelsOf(section), levelsOnly: false, listable: true, maxModels: MAX_MODELS },
      retry: { ...retryShapeOf(section, ['providers', '_', 'retryPolicy']) ?? retryShapeOf(undefined, []), value: null, inherited: null },
    }
  }

  async function providerDetail(provider, { custom = false } = {}) {
    await repairRoutes()
    const { settings, credentials } = usable()
    const map = sections(settings)
    if (custom) return customTemplate(map, settings)
    const entry = entryOf(String(provider ?? ''))
    if (entry === undefined) throw invalid(`${provider} is not set up`)
    const section = map.get(entry.settingsNs)
    const profile = profileOf(entry, map)
    const user = profileOf(entry, map, 'user') ?? {}
    const base = profileOf(entry, map, 'base') ?? {}
    // A route DSH ships but nobody added yet opens as the page that adds it.
    const isNew = familyOf(entry) === 'pi-ai' && profile === undefined
    if (isNew && entry.declared === true) throw invalid(`${provider} is not set up`)
    const family = familyOf(entry)
    const fields = fieldsOf(entry)
    const catalog = (await rt.catalog({ fresh: true })).filter(model => model.provider === entry.provider)
    const isChatGPT = entry.provider === CHATGPT_PROVIDER
    // The key: the reference the profile names, else the provider's own environment
    // variables. A route that authenticates only by an OAuth sign-in has no key field.
    const ref = refOf(profile)
    let key = null
    if (!isChatGPT && ref !== undefined) {
      const info = await credentials.describe(ref).catch(() => undefined)
      key = {
        ref,
        configured: info?.configured === true,
        writable: info?.writable !== false,
        ...(typeof info?.source === 'string' ? { source: info.source } : {}),
        ...(typeof info?.masked === 'string' && info.masked !== '' ? { masked: info.masked } : {}),
      }
    } else if (!isChatGPT && family === 'pi-ai' && !(entry.nativeAuth?.env?.length === 0 && entry.nativeAuth?.oauth)) {
      // Adding keeps a key already stored under the derived reference; an existing route
      // that names no reference does not read it.
      const info = await credentials.describe(keyRefFor(entry.provider)).catch(() => undefined)
      const configured = isNew && info?.configured === true
      key = {
        ref: keyRefFor(entry.provider), configured, writable: info?.writable !== false,
        ...(configured && typeof info?.source === 'string' ? { source: info.source } : {}),
        ...(configured && typeof info?.masked === 'string' && info.masked !== '' ? { masked: info.masked } : {}),
      }
    }
    const env = key === null || key.configured ? [] : await Promise.all(credentialHints(entry)
      .filter(name => !name.toLowerCase().includes('oauth'))
      .slice(0, 8)
      .map(async name => ({ name, configured: (await credentials.describe(name).catch(() => undefined))?.configured === true })))
    const declared = entry.declared === true
    const api = typeof profile?.api === 'string' ? profile.api : undefined
    // ChatGPT's route lists its models through its own sign-in, not an endpoint.
    const listable = family === 'pi-ai' && !isChatGPT && (declared || typeof profile?.baseURL === 'string')
      ? LISTABLE_PROTOCOLS.has(api ?? 'openai-completions')
      : false
    // A catalog route's installed models, read from the adapter's own registry without
    // asking the endpoint; a hand-declared route has none behind its list.
    let installed = []
    if (family === 'pi-ai' && !declared) {
      try { installed = await ctx.llm.discoverModels(PI_AI, { provider: entry.provider }) } catch { installed = [] }
    }
    const inheritedModels = family === 'deepseek'
      ? (Array.isArray(base.models) ? base.models : schemaDefault(section, ['models']) ?? [])
      : (Array.isArray(base.models) ? base.models : [])
    const number = (value, fallback) => (typeof value === 'number' && value > 0 ? value : fallback)
    const rawInheritedPiAi = family === 'pi-ai' ? (() => {
      try {
        const rows = ctx.get?.('configEditor')?.configuration?.()
        const row = Array.isArray(rows) ? rows.find(item => item?.entry?.options?.id === PI_AI) : undefined
        return row?.inherited && typeof row.inherited === 'object' ? row.inherited : undefined
      } catch {
        return undefined
      }
    })() : undefined
    const rawBasePiAi = rawInheritedPiAi?.providers?.[entry.provider]
    const baseDefaultWindow = family === 'pi-ai'
      ? (rawInheritedPiAi !== undefined
          ? (rawBasePiAi?.defaultContextWindow !== undefined ? number(base.defaultContextWindow, undefined) : undefined)
          : (base.defaultContextWindow !== 1_000_000 ? number(base.defaultContextWindow, undefined) : undefined))
      : number(base.defaultContextWindow, undefined)
    const baseDefaultMaxTokens = family === 'pi-ai'
      ? (rawInheritedPiAi !== undefined
          ? (rawBasePiAi?.defaultMaxTokens !== undefined ? number(base.defaultMaxTokens, undefined) : undefined)
          : (base.defaultMaxTokens !== 128_000 ? number(base.defaultMaxTokens, undefined) : undefined))
      : number(base.defaultMaxTokens, undefined)
    const explicitDefaultWindow = number(user.defaultContextWindow, baseDefaultWindow)
    const explicitDefaultMaxTokens = number(user.defaultMaxTokens, baseDefaultMaxTokens)
    const defaults = family === 'deepseek'
      ? {
          contextWindow: explicitDefaultWindow ?? number(profile?.defaultContextWindow, DEEPSEEK_DEFAULTS.contextWindow),
          maxTokens: number(user.maxTokens, number(base.maxTokens, number(profile?.maxTokens, DEEPSEEK_DEFAULTS.maxTokens))),
          input: DEEPSEEK_DEFAULTS.input,
        }
      : {
          // DSH's llm-pi-ai schema fills 1,000,000 / 128,000 on `value` when neither
          // user nor base declared defaults; surface DS Bot's conservative defaults instead.
          contextWindow: explicitDefaultWindow ?? (profile?.defaultContextWindow !== 1_000_000 ? number(profile?.defaultContextWindow, PI_AI_DEFAULTS.contextWindow) : PI_AI_DEFAULTS.contextWindow),
          maxTokens: explicitDefaultMaxTokens ?? (profile?.defaultMaxTokens !== 128_000 ? number(profile?.defaultMaxTokens, PI_AI_DEFAULTS.maxTokens) : PI_AI_DEFAULTS.maxTokens),
          input: Array.isArray(profile?.defaultInput) && profile.defaultInput.length > 0 ? profile.defaultInput : PI_AI_DEFAULTS.input,
        }
    const retry = fields.includes('retryPolicy') ? retryShapeOf(section, sectionPath(entry, 'retryPolicy')) : undefined
    const isBuiltInGemini = !declared && entry.provider === 'google'
    const isGemini = api === 'google-generative-ai' || isBuiltInGemini
    const rawLevels = family === 'pi-ai' ? reasoningLevelsOf(section) : []
    const reasoningLevels = isBuiltInGemini
      ? rawLevels.filter(level => ['minimal', 'low', 'medium', 'high'].includes(level))
      : rawLevels
    // Surface each built-in pi-ai model's native supported reasoning level ids (without
    // guessing wire spellings) so the editor can show inherited reasoning state and write
    // `false` when disabled. Verified non-reasoning models carry `reasoningLevels: false`
    // to distinguish them from unknown cold-start state over an existing override.
    const nativeReasoning = new Map()
    if (family === 'pi-ai' && !declared && !isNew) {
      const explicitIds = new Set()
      if (user.modelOverrides && typeof user.modelOverrides === 'object') {
        for (const [id, override] of Object.entries(user.modelOverrides)) {
          if (override && typeof override === 'object' && Object.hasOwn(override, 'reasoningEfforts') && override.reasoningEfforts !== undefined) {
            explicitIds.add(id)
          }
        }
      }
      if (Array.isArray(user.models)) {
        for (const item of user.models) {
          if (item && typeof item === 'object' && typeof item.id === 'string' && Object.hasOwn(item, 'reasoningEfforts') && item.reasoningEfforts !== undefined) {
            explicitIds.add(item.id)
          }
        }
      }
      const ids = [...new Set([...installed.slice(0, MAX_MODELS).map(model => model.id), ...catalog.map(model => model.id)])]
      const toQuery = []
      for (const id of ids) {
        const cacheKey = `${entry.provider}\u0000${id}`
        if (nativeCatalogLevels.has(cacheKey)) {
          nativeReasoning.set(id, nativeCatalogLevels.get(cacheKey))
        } else if (!explicitIds.has(id) && typeof ctx.llm.resolveModelInfo === 'function') {
          toQuery.push([id, cacheKey])
        }
      }
      if (toQuery.length > 0) {
        await Promise.all(toQuery.map(async ([id, cacheKey]) => {
          const info = await ctx.llm.resolveModelInfo(entry.provider, id).catch(() => undefined)
          if (info === undefined) return
          const levels = reasoningLevelsFromModelInfo(info) ?? false
          nativeCatalogLevels.set(cacheKey, levels)
          nativeReasoning.set(id, levels)
        }))
      }
    }
    return {
      id: entry.provider,
      name: entry.displayName,
      family: family ?? null,
      declared,
      ...(isNew ? { isNew: true } : {}),
      ...(isChatGPT ? { auth: 'chatgpt' } : {}),
      ...(entry.error ? { error: entry.error } : {}),
      revision: section?.revision,
      writable: settings.writable !== false && fields.length > 0,
      removable: !isNew && !isChatGPT && family === 'pi-ai' && profileOf(entry, map, 'user') !== undefined && profileOf(entry, map, 'base') === undefined,
      key,
      env,
      fields,
      displayName: { value: typeof user.displayName === 'string' ? user.displayName : '', placeholder: typeof base.displayName === 'string' ? base.displayName : entry.provider },
      baseURL: {
        value: typeof user.baseURL === 'string' ? user.baseURL : '',
        placeholder: (typeof base.baseURL === 'string' && base.baseURL) || entry.defaultBaseURL || (family === 'deepseek' ? DEEPSEEK_ENDPOINT : ''),
        env: entry.baseURLEnv ?? [],
      },
      api: { value: api ?? '', choices: family === 'pi-ai' ? protocolsOf(map.get(PI_AI)) : [] },
      models: {
        user: Array.isArray(user.models) ? user.models : null,
        overrides: user.modelOverrides && typeof user.modelOverrides === 'object' ? user.modelOverrides : null,
        inherited: inheritedModels,
        installed: installed.slice(0, MAX_MODELS).map(model => ({
          id: model.id,
          ...(model.name ? { name: model.name } : {}),
          ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
          ...(model.maxTokens ? { maxTokens: model.maxTokens } : {}),
          ...(model.inputModalities ? { input: [...model.inputModalities] } : {}),
          ...(nativeReasoning.has(model.id) ? { reasoningLevels: nativeReasoning.get(model.id) } : {}),
        })),
        served: catalog.map(model => ({
          id: model.id,
          ref: model.ref,
          name: model.name,
          ...(model.input ? { input: model.input } : {}),
          ...(nativeReasoning.has(model.id) ? { reasoningLevels: nativeReasoning.get(model.id) } : {}),
        })),
        defaults,
        reasoningLevels,
        levelsOnly: isGemini,
        listable,
        maxModels: MAX_MODELS,
      },
      retry: retry === undefined ? null : {
        ...retry,
        value: user.retryPolicy && typeof user.retryPolicy === 'object' ? user.retryPolicy : null,
        inherited: base.retryPolicy && typeof base.retryPolicy === 'object' ? base.retryPolicy : null,
      },
    }
  }

  // ChatGPT's route lists models with no reasoning levels of their own; a model added to
  // it takes the levels the official OpenAI route reports, else the known families'.
  async function chatgptEfforts(models, saved, map) {
    const openaiEntry = entryOf('openai')
    const openaiProfile = openaiEntry ? profileOf(openaiEntry, map) : undefined
    const official = typeof ctx.llm.resolveModelInfo === 'function'
      && (ctx.llm.listProviders?.() ?? []).some(item => item.id === 'openai')
      && (typeof openaiProfile?.baseURL !== 'string' || openaiProfile.baseURL === '')
    return Promise.all(models.map(async (model) => {
      if (model.reasoningEfforts !== undefined || saved.has(model.id)) return model
      let efforts
      if (official) efforts = openaiReasoningEfforts(await ctx.llm.resolveModelInfo('openai', model.id).catch(() => undefined))
      efforts ??= fallbackChatGPTReasoningEfforts(model.id)
      return efforts === undefined ? model : { ...model, reasoningEfforts: efforts }
    }))
  }

  // One provider's edits as path writes against its stored section, then its key. `patch`
  // names fields the page edits; null puts a field back to what it inherits. `key` is a
  // new key, or null to remove the stored one. Nothing outside the named fields changes.
  async function saveProvider(body) {
    await repairing
    const { settings, credentials } = usable()
    const provider = String(body?.provider ?? '').trim()
    const entry = entryOf(provider)
    if (entry === undefined) throw invalid(`${provider} is not set up`)
    const family = familyOf(entry)
    const fields = fieldsOf(entry)
    const map = sections(settings)
    const section = map.get(entry.settingsNs)
    const profile = profileOf(entry, map)
    if (family === 'pi-ai' && profile === undefined) throw invalid(`${provider} is not set up`)
    if (body?.revision !== undefined && section !== undefined && body.revision !== section.revision) throw stale()
    const user = profileOf(entry, map, 'user') ?? {}
    const patch = body?.patch && typeof body.patch === 'object' ? body.patch : {}
    const ops = []
    for (const [field, raw] of Object.entries(patch)) {
      if (!fields.includes(field)) throw invalid(`${provider} cannot change ${field} here`)
      let value = raw === null ? undefined : cleanField(field, raw, { family, declared: entry.declared === true, protocols: protocolsOf(map.get(PI_AI)) })
      if (field === 'models' && value !== undefined && provider === CHATGPT_PROVIDER) {
        const saved = new Set((Array.isArray(user.models) ? user.models : []).map(model => model?.id))
        value = await chatgptEfforts(value, saved, map)
      }
      if (value === undefined) {
        if (user[field] !== undefined) ops.push({ op: 'unset', path: sectionPath(entry, field) })
      } else if ((field === 'retryPolicy' || field === 'modelOverrides') && isRecord(user[field])) {
        ops.push(...leafOps(sectionPath(entry, field), user[field], value))
      } else {
        ops.push({ op: 'set', path: sectionPath(entry, field), value })
      }
    }
    // A catalog route's model list replaces the catalog, so per-model customizations
    // beside it would be refused; the list carries them instead.
    if (patch.models !== undefined && patch.models !== null && user.modelOverrides !== undefined && patch.modelOverrides === undefined) {
      ops.push({ op: 'unset', path: sectionPath(entry, 'modelOverrides') })
    }
    // A protocol change takes that protocol's compatibility switches; the old ones would
    // be refused by a protocol that does not declare them.
    // A switch between the two OpenAI protocols keeps switches the user set by hand to
    // something other than the old defaults, where the new protocol has them too.
    if (typeof patch.api === 'string' && patch.api !== profile?.api) {
      const compat = CUSTOM_COMPAT[patch.api]
      const oldDefaults = CUSTOM_COMPAT[profile?.api ?? 'openai-completions'] ?? {}
      const tuned = compat !== undefined && isRecord(user.compat)
        ? Object.fromEntries(Object.entries(user.compat).filter(([key, value]) => Object.hasOwn(compat, key) && !sameValue(value, oldDefaults[key])))
        : {}
      if (compat !== undefined) ops.push({ op: 'set', path: sectionPath(entry, 'compat'), value: { ...compat, ...tuned } })
      else if (user.compat !== undefined) ops.push({ op: 'unset', path: sectionPath(entry, 'compat') })
    }
    let newKey
    let dropRef
    if (body?.key !== undefined) {
      if (provider === CHATGPT_PROVIDER) throw invalid('Use ChatGPT sign-in and sign-out to manage this connection, not an API key.')
      const named = refOf(profile)
      if (body.key === null) {
        if (named === undefined) throw invalid(`${provider} has no stored API key`)
        const info = await credentials.describe(named)
        // Only a key DS Bot stored can be removed here; one from the environment stays.
        if (info.writable === false || (info.source !== undefined && info.source !== 'file')) throw invalid(`The API key for ${provider} is set outside DS Bot and cannot be changed here`)
        dropRef = named
        // A catalog route that authenticates natively goes back to it once the key this
        // page derived is gone; any other reference stays for its environment fallback.
        if (family === 'pi-ai' && entry.nativeAuth !== undefined && user.apiKeyEnv === keyRefFor(provider) && profileOf(entry, map, 'base')?.apiKeyEnv === undefined) {
          ops.push({ op: 'unset', path: sectionPath(entry, 'apiKeyEnv') })
        }
      } else {
        const value = checkKey(body.key)
        const ref = named ?? keyRefFor(provider)
        const info = await credentials.describe(ref)
        if (info.writable === false) throw invalid(`The API key for ${provider} is set outside DS Bot and cannot be changed here`)
        if (named === undefined) {
          if (family !== 'pi-ai') throw invalid(`${provider} takes no API key here`)
          ops.push({ op: 'set', path: sectionPath(entry, 'apiKeyEnv'), value: ref })
        }
        newKey = { ref, value }
      }
    }
    // The settings write goes first: it is the step that can be refused (a stale revision,
    // a schema check), and a refused save then leaves the stored key as it was. A key
    // step that fails after it still drops the catalog, and the page reads the provider
    // again.
    try {
      if (ops.length > 0) {
        try {
          await settings.mutate(entry.settingsNs, ops, section?.revision)
        } catch (error) {
          if (error?.code === 'SETTINGS_CONFLICT' || error?.code === 'settings/conflict') throw stale()
          throw error
        }
      }
      if (dropRef !== undefined) await credentials.unset(dropRef)
      if (newKey !== undefined) await credentials.set(newKey.ref, newKey.value)
    } finally {
      if (ops.length > 0 || dropRef !== undefined || newKey !== undefined) rt.dropCatalog()
      if (ops.length > 0) {
        rt.contextRuntime?.clearWindowCache?.()
        rt.contextRuntime?.clearLearnedCeiling?.(provider)
      }
    }
    return providerDetail(provider)
  }

  // Replace only one provider's models, merging what each one already stores (ChatGPT's
  // sign-in refreshes its route this way). The route, its endpoint, protocol, key
  // reference, headers and compatibility settings stay as they are; a Bot's model
  // choice is not touched here.
  async function saveProviderModels(body) {
    const { settings } = usable()
    const provider = String(body.provider ?? '').trim()
    if (provider === '') throw invalid('Choose a provider')
    const map = sections(settings)
    const entry = entryOf(provider)
    if (entry === undefined || entry.settingsNs !== PI_AI) throw invalid(`No editable provider ${provider}`)
    if (profileOf(entry, map, 'user') === undefined) throw invalid(`${provider} cannot be changed here`)
    const profile = profileOf(entry, map)
    const listable = typeof profile?.baseURL === 'string' && profile.baseURL !== ''
      && LISTABLE_PROTOCOLS.has(typeof profile.api === 'string' ? profile.api : 'openai-completions')
    if (!listable) throw invalid(`${provider} has no model list to refresh here`)
    const section = map.get(PI_AI)
    if (body.revision !== undefined && section !== undefined && body.revision !== section.revision) {
      throw Object.assign(new Error('The provider settings changed in another window; refresh the models and try again'), { code: 'bot/stale' })
    }
    const list = Array.isArray(body.models) ? body.models : []
    if (list.length === 0) throw invalid('Select at least one model')
    if (list.length > MAX_MODELS) throw invalid(`At most ${MAX_MODELS} models can be kept`)
    const known = await knownCatalogModels()
    const current = new Map((Array.isArray(profile?.models) ? profile.models : [])
      .map(model => [typeof model === 'string' ? model : model?.id, model])
      .filter(([id]) => typeof id === 'string' && id !== ''))
    const openaiEntry = provider === CHATGPT_PROVIDER ? entryOf('openai') : undefined
    const openaiProfile = openaiEntry ? profileOf(openaiEntry, map) : undefined
    const hasOfficialOpenAI = provider === CHATGPT_PROVIDER
      && typeof ctx.llm.resolveModelInfo === 'function'
      && (ctx.llm.listProviders?.() ?? []).some(item => item.id === 'openai')
      && (typeof openaiProfile?.baseURL !== 'string' || openaiProfile.baseURL === '')
    const models = await Promise.all(list.map(async (model) => {
      const id = typeof model === 'string' ? model.trim() : model?.id?.trim()
      const old = current.get(id)
      const saved = typeof old === 'string' ? { id: old } : old
      const incoming = typeof model === 'string' ? { id: model } : model
      const incomingHasEfforts = Object.prototype.hasOwnProperty.call(incoming, 'reasoningEfforts') && incoming.reasoningEfforts !== undefined
      let fallbackEfforts
      if (provider === CHATGPT_PROVIDER && !incomingHasEfforts && saved?.reasoningEfforts === undefined && id) {
        if (hasOfficialOpenAI) {
          const info = await ctx.llm.resolveModelInfo('openai', id).catch(() => undefined)
          fallbackEfforts = openaiReasoningEfforts(info)
        }
        fallbackEfforts ??= fallbackChatGPTReasoningEfforts(id)
      }
      const mergedInput = { ...saved, ...incoming, ...(fallbackEfforts !== undefined ? { reasoningEfforts: fallbackEfforts } : {}) }
      const next = modelEntry(mergedInput, known)
      const combined = { ...saved, ...next }
      // If the caller explicitly supplied reasoningEfforts that normalized to nothing
      // (e.g. invalid keys or off-only), do not resurrect a stale saved.reasoningEfforts.
      if (incomingHasEfforts && next.reasoningEfforts === undefined) delete combined.reasoningEfforts
      return combined
    }))
    if (new Set(models.map(model => model.id)).size !== models.length) throw invalid('Two models have the same id')
    await settings.mutate(PI_AI, [{ op: 'set', path: [...entry.settingsPath, 'models'], value: models }], section?.revision)
    rt.dropCatalog()
    rt.contextRuntime?.clearWindowCache?.()
    rt.contextRuntime?.clearLearnedCeiling?.(provider)
    return providersView()
  }

  // Only a route the user added goes; its key goes with it when it is the one this page
  // derives and no other provider names it.
  async function removeProvider(provider) {
    if (provider === CHATGPT_PROVIDER) throw invalid('Use ChatGPT sign-out to disconnect this connection; its model route is retained.')
    await repairing
    const { settings, credentials } = usable()
    const map = sections(settings)
    const entry = entryOf(provider)
    if (entry === undefined || entry.settingsNs !== PI_AI || profileOf(entry, map) === undefined) throw invalid(`${provider} is not set up`)
    if (profileOf(entry, map, 'user') === undefined || profileOf(entry, map, 'base') !== undefined) throw invalid(`${provider} comes with this setup and cannot be removed`)
    const ref = refOf(profileOf(entry, map))
    const shared = [...keyRefs()].some(([other, otherRef]) => other !== provider && otherRef === ref)
    await settings.mutate(PI_AI, [{ op: 'unset', path: entry.settingsPath }], map.get(PI_AI)?.revision)
    if (ref === keyRefFor(provider) && !shared) {
      const info = await credentials.describe(ref)
      if (info.configured && info.writable) await credentials.unset(ref)
    }
    rt.dropCatalog()
    rt.contextRuntime?.clearWindowCache?.()
    rt.contextRuntime?.clearLearnedCeiling?.(provider)
    return providersView()
  }

  Object.assign(rt, { keyRefs, missingKeys, providersView, providerDetail, saveProvider, saveProviderModels, setProviderKey, clearProviderKey, addProvider, discoverModels, removeProvider })
}
