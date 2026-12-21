// Model providers and their API keys, for a window that has no DSH Models page of its
// own. DSH keeps all of it: a provider route in the settings of the adapter that serves
// it, the route's key in DSH's credential store under the reference the route names.
// The providers to add are the ones DSH's directory of configurable providers offers.

import { isIP } from 'node:net'
import { serviceOf } from './services.js'
import { CHATGPT_PROVIDER } from './chatgpt.js'
import { XAI_PLAN_PROVIDER, fallbackXaiReasoningEfforts } from './xai-plan.js'
import {
  builtinPresets,
  displayNameOf,
  isHiddenAddableProvider,
  isOfficialPresetEndpoint,
  isOfficialPresetRoute,
  presetBaseURL,
  presetCompat,
  presetModelCompat,
  presetOf,
  providerMeta,
  reconcileStarterCompat,
} from './provider-presets.js'
import {
  DSH_PI_AI_DEFAULT_CONTEXT_WINDOW,
  PROTOCOLS,
  geminiLevelsOf,
  maxTokensFitsWindow,
  protocolsOf,
  reasoningLevelsOf,
  retryShapeOf,
  sanitizeMaxTokens,
  schemaDefault,
  schemaOf,
} from './provider-schema.js'
import {
  PROBE_TIMEOUT_MS,
  codeFromStatus,
  fetchDeepSeekListing,
  isAuthStatus,
  probeHttpModel,
  probeStreamModel,
  sanitizeProbeError,
  statusFromError,
} from './provider-probe.js'
export { PROTOCOLS, maxTokensFitsWindow, sanitizeMaxTokens } from './provider-schema.js'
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
//
// Local OpenAI-compatible vision servers (llama.cpp on loopback or a private LAN
// address) decode images with stb_image, which has no WebP decoder: any WebP data
// URL is refused with "Failed to load image or audio file" (#3964). Upstream, an
// alpha-bearing screenshot is re-encoded to WebP at the request layer whenever it
// exceeds the route's 1 MiB inline budget, so even a PNG tool screenshot reached
// llama.cpp as WebP. Raising the byte budget to the attachment normalization
// target (4 MiB — a ladder target, not a hard cap: the smallest ladder output is
// kept when nothing fits) makes the request layer pass already-normalized
// PNG/JPEG bytes through untouched. The pixel budget needs no pin: normalized
// images are already bounded to pi-ai's 2048^2 default by that same policy.
// Scope is deliberately partial: uploads already stored as .webp pass through as
// WebP, and alpha images whose smallest normalized form still exceeds 4 MiB
// re-encode to WebP upstream. Closing those needs route-level format negotiation
// in DSH (dsh-attachment-local / dsh-llm-pi-ai), not a budget here.
// Remote endpoints keep pi-ai's defaults: their payloads get no larger, and
// hosted vision APIs accept WebP.
const LOCAL_IMAGE_REQUEST_BUDGET = {
  requestImageMaxBytes: 4 * 1024 * 1024,
}

const PRIVATE_IPV4 = /^(?:10\.|127\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/
const LOOPBACK_HOSTS = new Set(['localhost', '::1', '0.0.0.0'])

// A host is "local" only when it is a real IP literal in a private/loopback
// range, or a loopback hostname. Domain names that merely start like a
// private address (10.gateway.example, 192.168.corp.example, fc00.example)
// are public DNS names and must not match: gate on `node:net`'s
// `isIP` first, then check the range. `*.localhost` is loopback by
// definition (RFC 6761) and always resolves to 127.0.0.0/8.

// IPv6 loopback-adjacent locals: ULA fc00::/7, link-local fe80::/10, and
// IPv4-mapped ::ffff:a.b.c.d (WHATWG URL normalizes the dotted form to hex
// groups, e.g. [::ffff:127.0.0.1] -> ::ffff:7f00:1). Callers must already
// have verified the host is an IPv6 literal via `isIP`.
function isLocalIpv6(host) {
  const mapped = host.match(/^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/)
  if (mapped !== null) {
    const ipv4 = mapped[1] ?? `${parseInt(mapped[2], 16) >> 8}.${parseInt(mapped[2], 16) & 0xff}.${parseInt(mapped[3], 16) >> 8}.${parseInt(mapped[3], 16) & 0xff}`
    return isIP(ipv4) === 4 && PRIVATE_IPV4.test(ipv4)
  }
  const first = parseInt(host.split(':')[0] || '0', 16)
  if (Number.isNaN(first)) return false
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80
}

const isLocalEndpoint = (baseURL) => {
  if (typeof baseURL !== 'string') return false
  let url
  try { url = new URL(baseURL) } catch { return false }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  const kind = isIP(host)
  if (kind === 4) return LOOPBACK_HOSTS.has(host) || PRIVATE_IPV4.test(host)
  if (kind === 6) return host === '::1' || isLocalIpv6(host)
  return false
}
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
const ANTHROPIC_PROVIDERS = new Set(['anthropic', 'minimax', 'minimax-cn'])
const GEMINI_PROVIDERS = new Set(['google'])
const COMPLETIONS_PROVIDERS = new Set([
  'ant-ling', 'baseten', 'cerebras', 'cloudflare-ai-gateway', 'cloudflare-workers-ai',
  'deepseek', 'fireworks', 'github-copilot', 'groq', 'huggingface', 'kimi-coding',
  'moonshotai', 'moonshotai-cn', 'nvidia', 'opencode', 'opencode-go', 'openrouter',
  'qwen-token-plan', 'qwen-token-plan-cn', 'qwen-token-plan-individual', 'qwen-token-plan-individual-cn', 'together',
  'xiaomi', 'xiaomi-token-plan-ams', 'xiaomi-token-plan-cn', 'xiaomi-token-plan-sgp',
  'zai', 'zai-coding-cn',
])
const catalogProtocol = id => (
  RESPONSES_PROVIDERS.has(id) ? 'openai-responses'
    : ANTHROPIC_PROVIDERS.has(id) ? 'anthropic-messages'
      : GEMINI_PROVIDERS.has(id) ? 'google-generative-ai'
        : COMPLETIONS_PROVIDERS.has(id) ? 'openai-completions'
          : undefined
)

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

const whole = value => (Number.isInteger(value) && value > 0 ? value : undefined)
const isRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value)

// A model as the route stores it: what discovery told about it, under pi-ai's names,
// with any missing capacity or modalities filled from a known catalog model of the same id.
function modelEntry(model, known, defaultContextWindow) {
  const id = typeof model === 'string' ? model.trim() : typeof model?.id === 'string' ? model.id.trim() : ''
  if (id === '') throw invalid('Every model needs an id')
  const match = lookupKnownModel(known, id)
  const contextWindow = whole(model?.contextWindow) ?? whole(match?.contextWindow)
  const maxTokens = sanitizeMaxTokens(contextWindow ?? whole(defaultContextWindow), whole(model?.maxTokens))
  const rawInput = Array.isArray(model?.inputModalities) && model.inputModalities.length > 0
    ? model.inputModalities
    : Array.isArray(model?.input) && model.input.length > 0
      ? model.input
      : match?.inputModalities
  const input = Array.isArray(rawInput) ? rawInput.filter(kind => typeof kind === 'string') : []
  const reasoningEfforts = normalizeReasoningEfforts(model?.reasoningEfforts)
  const compat = isRecord(model?.compat) && Object.keys(model.compat).length > 0 ? { ...model.compat } : undefined
  return {
    id,
    ...(typeof model?.name === 'string' && model.name.trim() !== '' ? { name: model.name.trim() } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxTokens ? { maxTokens } : {}),
    ...(input.length > 0 ? { input } : {}),
    ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
    ...(compat !== undefined ? { compat } : {}),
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

// The route's inline image budget: a local vision server keeps the normalized
// PNG/JPEG bytes (see LOCAL_IMAGE_REQUEST_BUDGET); anything else inherits pi-ai's
// defaults by leaving the field unset. Explicit user settings win per field.
// A route with no recorded protocol is an OpenAI-completions custom route by the
// same fallback CUSTOM_COMPAT uses, so a local custom profile saved without
// `api` (DSH Models page legacy) still gets the budget.
// `profile` here is the effective (base + user merged) route; `explicit` names
// the layers that carry a hand-set field, so a base-layer preset value is
// never overwritten by a user-layer endpoint change.
function imageApiForRoute(id, profile) {
  const api = typeof profile?.api === 'string'
    ? profile.api
    : (typeof profile?.baseURL === 'string' || Array.isArray(profile?.models)) ? catalogProtocol(id) : undefined
  if (api !== undefined && api !== 'openai-completions') return false
  if (!isLocalEndpoint(profile?.baseURL)) return false
  return true
}

function imageBudgetForRoute(id, profile, explicit) {
  if (!imageApiForRoute(id, profile)) return undefined
  const budget = {}
  for (const field of Object.keys(LOCAL_IMAGE_REQUEST_BUDGET)) {
    if (explicit?.some(layer => layer[field] !== undefined)) continue
    const value = LOCAL_IMAGE_REQUEST_BUDGET[field]
    if (!sameValue(profile[field], value)) budget[field] = value
  }
  return Object.keys(budget).length > 0 ? budget : undefined
}

// Ops writing a machine-filled budget into the user layer at `path` (the
// provider's settings path). Machine-filled values are write-only by design:
// once persisted, a value's provenance can never be verified again — writes
// through DSH's own Models page cannot be intercepted, and even a provenance
// stamp cannot survive a user editing away and back between observations.
// So no path in this file ever deletes a budget value: a leftover 4 MiB on a
// route that moved to a remote endpoint merely keeps larger images inline
// (a cost the user can see and override), while deleting a value the user
// actually set is unrecoverable. See #3964 review history.
function imageBudgetWriteOps(path, budget) {
  const ops = []
  for (const [field, value] of Object.entries(budget)) {
    ops.push({ op: 'set', path: [...path, field], value })
  }
  return ops
}

const stale = () => Object.assign(new Error('The provider settings changed in another window; open the provider again and retry'), { code: 'bot/stale' })
const MODALITIES = ['text', 'image']
const modelWindowMap = (models) => {
  const map = new Map()
  if (!Array.isArray(models)) return map
  for (const model of models) {
    if (isRecord(model) && typeof model.id === 'string' && whole(model.contextWindow) !== undefined) {
      map.set(model.id, model.contextWindow)
    }
  }
  return map
}
const needsCatalogWindowLookup = (raw) => {
  if (Array.isArray(raw)) {
    return raw.some(item => isRecord(item) && item.maxTokens !== undefined && whole(item.contextWindow) === undefined)
  }
  if (isRecord(raw)) {
    return Object.values(raw).some(item => isRecord(item) && item.maxTokens !== undefined && whole(item.contextWindow) === undefined)
  }
  return false
}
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
function cleanModel(raw, family, { withId = true, contextWindow, preferImageTargetBytes = false } = {}) {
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
  if (out.maxTokens !== undefined) {
    const effectiveWindow = out.contextWindow ?? whole(contextWindow)
    if (!maxTokensFitsWindow(effectiveWindow, out.maxTokens)) {
      const limitWindow = effectiveWindow ?? DSH_PI_AI_DEFAULT_CONTEXT_WINDOW
      throw invalid(`Max output (${out.maxTokens}) leaves no compaction budget below the context window (${limitWindow}); lower max output or raise context window`)
    }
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
  // DSH 0.3.0 renamed `imageMaxBytes` to `imageTargetBytes`; drop both when images are off,
  // and migrate legacy `imageMaxBytes` -> `imageTargetBytes` when the active schema uses the new name.
  if (family === 'deepseek') {
    if (!(out.inputModalities ?? []).includes('image')) {
      delete out.imagePixelBudget
      delete out.imageMaxBytes
      delete out.imageTargetBytes
    } else if (preferImageTargetBytes && Object.hasOwn(out, 'imageMaxBytes')) {
      if (out.imageTargetBytes === undefined) out.imageTargetBytes = out.imageMaxBytes
      delete out.imageMaxBytes
    }
  }
  if (family === 'pi-ai' && out.reasoningEfforts !== undefined) {
    const efforts = normalizeReasoningEfforts(out.reasoningEfforts)
    if (efforts === undefined) delete out.reasoningEfforts
    else out.reasoningEfforts = efforts
  }
  return out
}

function cleanModels(raw, family, declared, { contextWindowFor, preferImageTargetBytes = false } = {}) {
  if (!Array.isArray(raw)) throw invalid('The model list must be a list')
  if (raw.length > MAX_MODELS) throw invalid(`At most ${MAX_MODELS} models can be kept`)
  const models = raw.map(model => cleanModel(model, family, {
    contextWindow: typeof model?.id === 'string' ? contextWindowFor?.(model.id.trim()) : undefined,
    preferImageTargetBytes,
  }))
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
function cleanField(field, value, { family, declared, protocols, contextWindowFor, preferImageTargetBytes = false }) {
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
      return cleanModels(value, family, declared, { contextWindowFor, preferImageTargetBytes })
    case 'modelOverrides': {
      if (!isRecord(value)) throw invalid('Model customizations must be an object')
      const out = {}
      for (const [id, override] of Object.entries(value)) {
        const cleaned = cleanModel(override, family, { withId: false, contextWindow: contextWindowFor?.(id), preferImageTargetBytes })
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

export function providerRoutes(rt) {
  return {
    'provider-test': {
      readOnly: true,
      handler: async ({ body }) => await rt.testProvider(body),
    },
  }
}

export function install(rt, { fetchImpl = globalThis.fetch } = {}) {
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

  async function installedContextWindows(provider) {
    const windows = new Map()
    let installed = []
    try { installed = await ctx.llm.discoverModels(PI_AI, { provider }) } catch { installed = [] }
    for (const model of installed) {
      if (typeof model?.id === 'string' && whole(model.contextWindow) !== undefined) {
        windows.set(model.id, model.contextWindow)
      }
    }
    return windows
  }

  // DSH's llm-pi-ai schema fills `requestImageMaxBytes: 1 MiB` into every provider when
  // `settings.describe()` runs `base` through PiAiConfig, so `section.base` is already
  // default-expanded. Feeding that expanded object into `imageBudgetForRoute`'s explicit
  // layers would mistake the schema default for a hand-set 1 MiB and skip the local 4 MiB
  // backfill. `configEditor` is the one seam that exposes the raw inherited configuration
  // before expansion; when it is unavailable there is no way to distinguish provenance, so
  // the schema-expanded base must stand as the conservative fallback.
  const rawPiAiInherited = () => {
    if (typeof ctx?.get !== 'function') return undefined
    try {
      const rows = ctx.get('configEditor')?.configuration?.()
      const row = Array.isArray(rows) ? rows.find(item => item?.entry?.options?.id === PI_AI) : undefined
      const inherited = row?.inherited
      // Anything structurally abnormal cannot prove provenance: an array
      // `inherited`, a non-object `providers`, or a non-object provider entry
      // all mean the raw layer is unreadable. Falling through to `undefined`
      // is the conservative choice — the schema-expanded base then stands in,
      // so a hand-set budget visible there is never overwritten by a machine
      // 4 MiB merely because this seam returned garbage.
      if (!isRecord(inherited)) return undefined
      const providers = inherited.providers
      if (providers !== undefined && !isRecord(providers)) return undefined
      if (isRecord(providers)) {
        for (const entry of Object.values(providers)) {
          if (entry !== undefined && !isRecord(entry)) return undefined
        }
      }
      return inherited
    } catch {
      return undefined
    }
  }

  // Effective route data and explicit provenance layers for pi-ai image-budget decisions.
  // `baseForEffective`/`userForEffective` may carry schema-expanded endpoint/protocol values;
  // `baseExplicit`/`userExplicit` are the raw layers used solely to decide whether a human
  // already chose `requestImageMaxBytes`.
  const piAiRouteLayers = (id, { userProfile = {}, baseProfile } = {}) => {
    const user = isRecord(userProfile) ? userProfile : {}
    const expandedBase = isRecord(baseProfile) ? baseProfile : {}
    const rawInherited = rawPiAiInherited()
    const rawBase = rawInherited?.providers?.[id]
    const explicitBase = rawInherited !== undefined ? (isRecord(rawBase) ? rawBase : {}) : expandedBase
    return {
      baseForEffective: expandedBase,
      userForEffective: user,
      explicitBase,
      explicitUser: user,
    }
  }

  let repairing = Promise.resolve()
  async function repairStoredRoutes() {
    const found = seams()
    if (found === undefined || found.settings.writable === false) return
    const map = sections(found.settings)
    const section = map.get(PI_AI)
    const userProviders = section?.user?.providers
    let changed = false
    try {
      if (isRecord(userProviders)) {
        const baseProviders = section?.base?.providers && typeof section.base.providers === 'object' ? section.base.providers : {}
        const ops = []
        for (const [id, profile] of Object.entries(userProviders)) {
          if (!isRecord(profile)) continue
          const nextCompat = compatForRoute(id, profile)
          if (nextCompat !== undefined) ops.push({ op: 'set', path: ['providers', id, 'compat'], value: nextCompat })
          // Judge locality and existing budgets on the effective (base + user)
          // route, not the raw user layer: a preset in `base` may already carry
          // the endpoint or an explicit budget, and a user-layer endpoint change
          // must never silently overwrite it. The explicit side reads the raw
          // inherited config before PiAiConfig expands schema defaults, so the
          // schema's own 1 MiB is never mistaken for a hand-set value.
          const layers = piAiRouteLayers(id, { userProfile: profile, baseProfile: baseProviders[id] })
          const effective = { ...layers.baseForEffective, ...layers.userForEffective }
          const budget = imageBudgetForRoute(id, effective, [layers.explicitBase, layers.explicitUser])
          if (budget !== undefined) {
            ops.push(...imageBudgetWriteOps(['providers', id], budget))
          }
          // No cleanup of any kind here: once written, a persisted budget value
          // can never be proven machine-made again, so it is never deleted —
          // see `imageBudgetWriteOps`.
          const hasModels = Array.isArray(profile.models)
          const hasOverrides = isRecord(profile.modelOverrides)
          if (!hasModels && !hasOverrides) continue
          const mergedProfile = section?.value?.providers?.[id]
          const baseProfile = section?.base?.providers?.[id]
          const baseWindows = modelWindowMap(baseProfile?.models)
          const defaultWindow = whole(mergedProfile?.defaultContextWindow) ?? whole(profile.defaultContextWindow) ?? whole(baseProfile?.defaultContextWindow)
          const entry = entryOf(id)
          const needsInstalled = entry?.declared === false
            && ((hasModels && needsCatalogWindowLookup(profile.models)) || (hasOverrides && needsCatalogWindowLookup(profile.modelOverrides)))
          const installedWindows = needsInstalled ? await installedContextWindows(id) : undefined
          const effectiveWindowOf = (modelId, explicitWindow) => (
            whole(explicitWindow) ?? installedWindows?.get(modelId) ?? baseWindows.get(modelId) ?? defaultWindow
          )
          if (hasModels) {
            let modelsChanged = false
            const nextModels = profile.models.map((model) => {
              if (!isRecord(model) || model.maxTokens === undefined) return model
              const effectiveW = effectiveWindowOf(typeof model.id === 'string' ? model.id : '', model.contextWindow)
              if (maxTokensFitsWindow(effectiveW, model.maxTokens)) return model
              modelsChanged = true
              const { maxTokens: _drop, ...rest } = model
              return rest
            })
            if (modelsChanged) ops.push({ op: 'set', path: ['providers', id, 'models'], value: nextModels })
          }
          if (hasOverrides) {
            let overridesChanged = false
            const nextOverrides = {}
            for (const [modelId, override] of Object.entries(profile.modelOverrides)) {
              if (!isRecord(override) || override.maxTokens === undefined) {
                nextOverrides[modelId] = override
                continue
              }
              const effectiveW = effectiveWindowOf(modelId, override.contextWindow)
              if (maxTokensFitsWindow(effectiveW, override.maxTokens)) {
                nextOverrides[modelId] = override
                continue
              }
              overridesChanged = true
              const { maxTokens: _drop, ...rest } = override
              if (Object.keys(rest).length > 0) nextOverrides[modelId] = rest
            }
            if (overridesChanged) {
              if (Object.keys(nextOverrides).length === 0) ops.push({ op: 'unset', path: ['providers', id, 'modelOverrides'] })
              else ops.push(...leafOps(['providers', id, 'modelOverrides'], profile.modelOverrides, nextOverrides))
            }
          }
        }
        if (ops.length > 0) {
          await found.settings.mutate(PI_AI, ops, section.revision)
          changed = true
        }
      }
      const dsSection = map.get(DEEPSEEK)
      if (Array.isArray(dsSection?.user?.models)) {
        const dsBaseWindows = modelWindowMap(Array.isArray(dsSection?.base?.models) ? dsSection.base.models : schemaDefault(dsSection, ['models']))
        const dsDefaultWindow = whole(dsSection?.value?.defaultContextWindow) ?? whole(dsSection?.user?.defaultContextWindow) ?? whole(dsSection?.base?.defaultContextWindow)
        let dsChanged = false
        const nextDsModels = dsSection.user.models.map((model) => {
          if (!isRecord(model) || model.maxTokens === undefined) return model
          const effectiveW = whole(model.contextWindow) ?? dsBaseWindows.get(typeof model.id === 'string' ? model.id : '') ?? dsDefaultWindow
          if (maxTokensFitsWindow(effectiveW, model.maxTokens)) return model
          dsChanged = true
          const { maxTokens: _drop, ...rest } = model
          return rest
        })
        if (dsChanged) {
          await found.settings.mutate(DEEPSEEK, [{ op: 'set', path: ['models'], value: nextDsModels }], dsSection.revision)
          changed = true
        }
      }
    } finally {
      if (changed) {
        rt.dropCatalog()
        rt.contextRuntime?.clearWindowCache?.()
      }
    }
  }
  function repairRoutes() {
    repairing = repairing.then(repairStoredRoutes, repairStoredRoutes).catch(() => {})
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
    const configuredIds = new Set()
    const addableIds = new Set()
    const addableMetaFields = (meta) => ({
      ...(meta.tileName ? { tileName: meta.tileName } : {}),
      ...(meta.billing ? { billing: meta.billing } : {}),
      ...(meta.planLabel ? { planLabel: meta.planLabel } : {}),
      ...(meta.region ? { region: meta.region } : {}),
      ...(meta.regionDetail ? { regionDetail: meta.regionDetail } : {}),
      ...(meta.dualRegion ? { dualRegion: true } : {}),
      ...(meta.showSub ? { showSub: true } : {}),
      ...(meta.aliases ? { aliases: meta.aliases } : {}),
      ...(meta.sponsored ? { sponsored: true } : {}),
      ...(meta.popular !== undefined ? { popular: meta.popular } : {}),
    })
    for (const entry of ctx.llm.listConfigurableProviders()) {
      const profile = profileOf(entry, map)
      const meta = providerMeta(entry.provider, { declared: entry.declared === true, baseURL: profile?.baseURL })
      if (entry.settingsNs === PI_AI && profile === undefined) {
        if (entry.declared !== true) {
          if (isHiddenAddableProvider(entry.provider)) continue
          addableIds.add(entry.provider)
          addable.push({
            id: entry.provider,
            name: displayNameOf(entry.provider, entry.displayName),
            ...addableMetaFields(meta),
          })
        }
        continue
      }
      const ref = refOf(profile)
      const models = catalog.filter(model => model.provider === entry.provider).map(model => ({ id: model.id, ref: model.ref, name: model.name }))
      configuredIds.add(entry.provider)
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
      const officialPreset = isOfficialPresetRoute(entry.provider, { declared: entry.declared === true, baseURL: profile?.baseURL })
      providers.push({
        id: entry.provider,
        ...(entry.provider === CHATGPT_PROVIDER ? { auth: 'chatgpt' } : entry.provider === XAI_PLAN_PROVIDER ? { auth: 'xai-plan' } : {}),
        name: entry.declared === true && !officialPreset && entry.provider !== CHATGPT_PROVIDER && entry.provider !== XAI_PLAN_PROVIDER
          ? entry.displayName
          : displayNameOf(entry.provider, entry.displayName),
        models,
        declaredModels: declared,
        refreshable,
        key: ref === undefined ? null : { configured: info?.configured === true, writable: entry.provider !== CHATGPT_PROVIDER && entry.provider !== XAI_PLAN_PROVIDER && info?.writable !== false },
        removable: entry.provider !== CHATGPT_PROVIDER && entry.provider !== XAI_PLAN_PROVIDER && entry.settingsNs === PI_AI && profileOf(entry, map, 'user') !== undefined && profileOf(entry, map, 'base') === undefined,
        custom: entry.declared === true,
        ...(officialPreset ? { preset: true } : {}),
        editable: fieldsOf(entry).length > 0,
        ...(meta.sponsored ? { sponsored: true } : {}),
        ...(entry.error ? { error: entry.error } : {}),
      })
    }
    for (const preset of builtinPresets()) {
      if (configuredIds.has(preset.id) || addableIds.has(preset.id)) continue
      const meta = providerMeta(preset.id, { declared: true, baseURL: preset.baseURL })
      addable.push({
        id: preset.id,
        name: preset.name,
        preset: true,
        ...addableMetaFields(meta),
      })
    }
    // The ones that come with the setup first, then the added ones as DSH lists them.
    providers.sort((a, b) => Number(a.removable) - Number(b.removable))
    if (typeof rt.chatgpt === 'function' && map.has(PI_AI)
      && !configuredIds.has(CHATGPT_PROVIDER)
      && !addable.some(item => item.id === CHATGPT_PROVIDER)) {
      const meta = providerMeta(CHATGPT_PROVIDER)
      addable.push({
        id: CHATGPT_PROVIDER,
        name: displayNameOf(CHATGPT_PROVIDER, 'ChatGPT Plan'),
        auth: 'chatgpt',
        ...addableMetaFields(meta),
      })
    }
    if (typeof rt.xaiPlanEndpoint === 'function' && map.has(PI_AI)
      && !configuredIds.has(XAI_PLAN_PROVIDER)
      && !addable.some(item => item.id === XAI_PLAN_PROVIDER)) {
      const meta = providerMeta(XAI_PLAN_PROVIDER)
      addable.push({
        id: XAI_PLAN_PROVIDER,
        name: displayNameOf(XAI_PLAN_PROVIDER, 'SpaceXSI Plan'),
        auth: 'xai-plan',
        ...addableMetaFields(meta),
      })
    }
    return { available: true, providers, addable, protocols: protocolsOf(map.get(PI_AI)), revision: map.get(PI_AI)?.revision }
  }

  async function writableRef(provider) {
    if (provider === CHATGPT_PROVIDER) throw invalid('Use ChatGPT sign-in and sign-out to manage this connection, not an API key.')
    if (provider === XAI_PLAN_PROVIDER) throw invalid('Use SpaceXSI plan sign-in and sign-out to manage this connection, not an API key.')
    const ref = keyRefs().get(provider)
    if (ref === undefined) throw invalid(`${provider} takes no API key here`)
    if ((await usable().credentials.describe(ref)).writable === false) throw invalid(`The API key for ${provider} is set outside DS Bot and cannot be changed here`)
    return ref
  }

  // A key is only ever written; nothing here reads one back.
  async function setProviderKey(provider, value) {
    if (provider === CHATGPT_PROVIDER) throw invalid('Use ChatGPT sign-in and sign-out to manage this connection, not an API key.')
    if (provider === XAI_PLAN_PROVIDER) throw invalid('Use SpaceXSI plan sign-in and sign-out to manage this connection, not an API key.')
    const key = checkKey(value)
    await usable().credentials.set(await writableRef(provider), key)
    rt.dropCatalog()
  }

  async function clearProviderKey(provider) {
    await usable().credentials.unset(await writableRef(provider))
    rt.dropCatalog()
  }

  // `provider` from DSH's directory, a built-in preset, or a route the user declares
  // (`custom`) for an endpoint DSH ships nothing about. The route goes in first, then its
  // key, as DSH's own Models page does it: a failed key write leaves a provider that asks
  // for one.
  async function addProvider(body) {
    await repairing
    const { settings, credentials } = usable()
    const provider = String(body.provider ?? '').trim()
    if (provider === CHATGPT_PROVIDER) throw invalid('Use ChatGPT sign-in to add this connection.')
    if (provider === XAI_PLAN_PROVIDER) throw invalid('Use SpaceXSI plan sign-in to add this connection.')
    const custom = body.custom === true
    let map = sections(settings)
    const entry = entryOf(provider)
    const preset = entry === undefined ? presetOf(provider) : undefined
    if (entry !== undefined && (entry.settingsNs !== PI_AI || profileOf(entry, map) !== undefined)) throw invalid(`${provider} is already set up`)
    if (!custom && preset === undefined && (entry === undefined || entry.declared === true)) throw invalid(`DSH offers no provider ${provider}`)
    if (custom && !ROUTE_ID.test(provider)) throw invalid('A provider id is lowercase letters, digits and dashes, starting with a letter')
    if (custom && (entry !== undefined || preset !== undefined)) throw invalid(`DSH already offers ${provider}; add it from its list`)
    const key = typeof body.key === 'string' && body.key.trim() !== '' ? checkKey(body.key) : undefined
    const ref = keyRefFor(provider)
    const info = await credentials.describe(ref)
    if (key !== undefined && info.writable === false) throw invalid(`The API key for ${provider} is set outside DS Bot and cannot be changed here`)
    // A blank key keeps a key that is already there, else the provider's own sign-in.
    const keyed = key !== undefined || info.configured === true
    const protocols = protocolsOf(map.get(PI_AI))
    const extra = body.config && typeof body.config === 'object' ? body.config : {}
    let profile
    if (custom) {
      const known = await knownCatalogModels()
      profile = customProfile(body, known, protocols)
      for (const [field, raw] of Object.entries(extra)) {
        if (field !== 'retryPolicy') throw invalid(`${provider} cannot set ${field} here`)
        const value = raw === null ? undefined : cleanField(field, raw, { family: 'pi-ai', declared: true, protocols })
        if (value !== undefined) profile[field] = value
      }
    } else if (preset !== undefined) {
      profile = await presetProfile(preset, body, extra, { key, keyConfigured: info.configured === true, protocols })
      // Re-read after any model-discovery network call so concurrent writes are respected.
      map = sections(settings)
      const latestEntry = entryOf(provider)
      if (latestEntry !== undefined && (latestEntry.settingsNs !== PI_AI || profileOf(latestEntry, map) !== undefined)) {
        throw invalid(`${provider} is already set up`)
      }
    } else {
      profile = {}
      // What the page set before adding: an endpoint, a model list, a retry policy.
      const allowed = ['baseURL', 'models', 'modelOverrides', 'retryPolicy']
      const baseProfile = profileOf(entry, map, 'base')
      const needsLookup = needsCatalogWindowLookup(extra.models) || needsCatalogWindowLookup(extra.modelOverrides)
      const installedWindows = needsLookup ? await installedContextWindows(provider) : undefined
      const baseWindows = modelWindowMap(baseProfile?.models)
      const defaultWindow = whole(baseProfile?.defaultContextWindow)
      const contextWindowFor = id => installedWindows?.get(id) ?? baseWindows.get(id) ?? defaultWindow
      for (const [field, raw] of Object.entries(extra)) {
        if (!allowed.includes(field)) throw invalid(`${provider} cannot set ${field} here`)
        const value = raw === null ? undefined : cleanField(field, raw, { family: 'pi-ai', declared: false, protocols, contextWindowFor })
        if (value !== undefined) profile[field] = value
      }
    }
    if (keyed) profile.apiKeyEnv = ref
    try {
      await settings.mutate(PI_AI, [{ op: 'set', path: entry?.settingsPath ?? ['providers', provider], value: profile }], map.get(PI_AI)?.revision)
    } catch (error) {
      if (error?.code === 'SETTINGS_CONFLICT' || error?.code === 'settings/conflict') throw stale()
      throw error
    }
    try {
      if (key !== undefined) await credentials.set(ref, key)
    } finally {
      rt.dropCatalog()
      rt.contextRuntime?.clearWindowCache?.()
      rt.contextRuntime?.clearLearnedCeiling?.(provider)
    }
    return providersView()
  }

  async function presetProfile(preset, body, extra, { key, keyConfigured, protocols }) {
    const allowed = ['displayName', 'baseURL', 'api', 'models', 'retryPolicy']
    for (const field of Object.keys(extra)) {
      if (!allowed.includes(field)) throw invalid(`${preset.id} cannot set ${field} here`)
    }
    if (key === undefined && !keyConfigured) {
      throw invalid('Enter the API key')
    }
    const rawName = extra.displayName !== undefined ? extra.displayName : body.name
    const displayName = rawName === undefined || rawName === null
      ? preset.name
      : (cleanField('displayName', rawName, { family: 'pi-ai', declared: true, protocols }) ?? preset.name)
    const rawApi = extra.api !== undefined ? extra.api : body.api
    const api = rawApi === undefined || rawApi === null || rawApi === ''
      ? preset.api
      : cleanField('api', rawApi, { family: 'pi-ai', declared: true, protocols })
    const rawURL = extra.baseURL !== undefined ? extra.baseURL : body.baseURL
    const baseURL = rawURL === undefined || rawURL === null || (typeof rawURL === 'string' && rawURL.trim() === '')
      ? presetBaseURL(preset, api)
      : checkEndpoint(rawURL)
    const rawModels = extra.models !== undefined ? extra.models : body.models
    if (rawModels !== undefined && rawModels !== null && !Array.isArray(rawModels)) {
      throw invalid('The model list must be a list')
    }
    const official = isOfficialPresetEndpoint(preset, baseURL)
    const starterModels = Array.isArray(preset.models) && preset.models.length > 0 ? preset.models : undefined
    const starterById = starterModels ? new Map(starterModels.map(model => [model.id.toLowerCase(), model])) : undefined
    let models
    if (Array.isArray(rawModels) && rawModels.length > 0) {
      const known = await knownCatalogModels()
      const cleaned = cleanModels(rawModels, 'pi-ai', true, {
        contextWindowFor: (id) => {
          const starter = starterById?.get(id.toLowerCase())
          return whole(starter?.contextWindow) ?? whole(lookupKnownModel(known, id)?.contextWindow)
        },
      })
      models = cleaned.map((model) => {
        const starter = starterById?.get(model.id.toLowerCase())
        const match = lookupKnownModel(known, model.id)
        const refInput = starter?.input ?? match?.inputModalities
        const input = model.input ?? (Array.isArray(refInput) ? MODALITIES.filter(kind => refInput.includes(kind)) : [])
        const refContext = whole(starter?.contextWindow) ?? whole(match?.contextWindow)
        const effectiveContext = model.contextWindow ?? refContext
        const refMaxTokens = sanitizeMaxTokens(effectiveContext, whole(starter?.maxTokens))
        const refEfforts = starter?.reasoningEfforts
        const { compatByApi: _internalCompat, compat: rawCompat, maxTokens: rawMaxTokens, ...rest } = model
        const modelCompat = reconcileStarterCompat(rawCompat, starter, api, { official })
        const maxTokens = sanitizeMaxTokens(effectiveContext, rawMaxTokens ?? refMaxTokens)
        return {
          ...rest,
          ...(rest.contextWindow === undefined && refContext ? { contextWindow: refContext } : {}),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
          ...(rest.input === undefined && input.length > 0 ? { input } : {}),
          ...(rest.reasoningEfforts === undefined && refEfforts !== undefined
            ? { reasoningEfforts: refEfforts === false ? false : { ...refEfforts } }
            : {}),
          ...(modelCompat !== undefined ? { compat: modelCompat } : {}),
        }
      })
    } else {
      let discovered
      let discoverError
      try {
        discovered = await ctx.llm.discoverModels(PI_AI, {
          baseURL,
          api,
          ...(key !== undefined ? { apiKey: key } : {}),
        })
      } catch (error) {
        discoverError = error
      }
      const seen = new Set()
      const unique = (Array.isArray(discovered) ? discovered : []).filter((model) => {
        const id = typeof model?.id === 'string' ? model.id.trim() : ''
        if (id === '' || seen.has(id)) return false
        seen.add(id)
        return true
      }).slice(0, MAX_MODELS)
      if (unique.length > 0) {
        const known = await knownCatalogModels()
        models = unique.map((model) => {
          const starter = starterById?.get(String(model.id ?? '').trim().toLowerCase())
          const modelCompat = reconcileStarterCompat(model.compat, starter, api, { official })
          const enriched = starter
            ? {
                ...starter,
                ...model,
                name: typeof model.name === 'string' && model.name.trim() !== '' ? model.name : starter.name,
                contextWindow: model.contextWindow ?? starter.contextWindow,
                maxTokens: model.maxTokens ?? starter.maxTokens,
                inputModalities: model.inputModalities ?? starter.input,
                reasoningEfforts: model.reasoningEfforts !== undefined ? model.reasoningEfforts : starter.reasoningEfforts,
                compat: modelCompat,
              }
            : model
          return modelEntry(enriched, known)
        })
      } else if (starterModels !== undefined) {
        models = starterModels.map((model) => {
          const modelCompat = reconcileStarterCompat(undefined, model, api, { official })
          return modelEntry({ ...model, compat: modelCompat }, undefined)
        })
      } else if (discoverError !== undefined) {
        if (key === undefined && keyConfigured) {
          throw invalid('Add at least one model, or paste the API key to fetch models')
        }
        throw discoverError
      } else {
        throw invalid('The endpoint lists no models. Add them by id.')
      }
    }
    const retryPolicy = extra.retryPolicy === undefined || extra.retryPolicy === null
      ? undefined
      : cleanField('retryPolicy', extra.retryPolicy, { family: 'pi-ai', declared: true, protocols })
    const baseCompat = CUSTOM_COMPAT[api]
    const extraCompat = official ? presetCompat(preset, api) : undefined
    const compat = baseCompat || extraCompat ? { ...baseCompat, ...extraCompat } : undefined
    const imageBudget = imageBudgetForRoute(preset.id, { api, baseURL })
    return {
      displayName,
      api,
      baseURL,
      ...(compat ? { compat } : {}),
      ...(imageBudget ?? {}),
      models,
      ...(retryPolicy !== undefined ? { retryPolicy } : {}),
    }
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
    const baseURL = checkEndpoint(body.baseURL)
    const imageBudget = imageBudgetForRoute(body.provider, { api: body.api, baseURL })
    return {
      ...(name ? { displayName: name } : {}),
      api: body.api,
      baseURL,
      ...(compat ? { compat: { ...compat } } : {}),
      ...(imageBudget ?? {}),
      models,
    }
  }

  // Cached unmodified catalog reasoning level ids per `provider\0modelId`, observed only
  // when the user layer has no explicit reasoningEfforts override on that model. Stores
  // supported level ids (never fabricated wire spellings) or `false` for non-reasoning.
  const nativeCatalogLevels = new Map()

  const deepSeekBaseURL = (entry, profile) => {
    if (typeof profile?.baseURL === 'string' && profile.baseURL.trim() !== '') return profile.baseURL.trim()
    const env = ctx.get?.('launchEnvironment')
    const envURL = [...(entry?.baseURLEnv ?? []), 'DEEPSEEK_BASE_URL']
      .map(name => env?.get?.(name)?.value)
      .find(value => typeof value === 'string' && value.trim() !== '')
    return envURL?.trim() || entry?.defaultBaseURL || DEEPSEEK_ENDPOINT
  }

  const credentialRefsFor = (entry, profile) => {
    if (entry === undefined) return []
    const named = refOf(profile)
    if (named !== undefined) return [named]
    const out = []
    if (profile === undefined && familyOf(entry) === 'pi-ai') out.push(keyRefFor(entry.provider))
    if (entry.declared === false) {
      for (const name of credentialHints(entry)) {
        if (!name.toLowerCase().includes('oauth') && !out.includes(name)) out.push(name)
      }
    }
    return out
  }

  async function resolveStoredKey(entry, profile, credentials) {
    if (typeof credentials?.resolve !== 'function') return undefined
    for (const ref of credentialRefsFor(entry, profile)) {
      const resolved = await credentials.resolve(ref).catch(() => undefined)
      if (typeof resolved?.value === 'string' && resolved.value.trim() !== '') {
        try { return checkKey(resolved.value) } catch { return undefined }
      }
    }
    return undefined
  }

  async function hasStoredKey(entry, profile, credentials) {
    for (const ref of credentialRefsFor(entry, profile)) {
      const info = await credentials.describe(ref).catch(() => undefined)
      if (info?.configured === true) return true
    }
    return false
  }

  // A preset's curated starter rows fill in what a bare listing omits (display name,
  // capacities, modalities, reasoning levels); the endpoint's own values win.
  const starterMapFor = (starterPreset) => (
    Array.isArray(starterPreset?.models) && starterPreset.models.length > 0
      ? new Map(starterPreset.models.map(model => [model.id.toLowerCase(), model]))
      : undefined
  )
  const mapDiscovered = (models, known, starterById, defaultContextWindow) => models.slice(0, MAX_MODELS).map((model) => {
    const starter = starterById?.get(String(model.id ?? '').trim().toLowerCase())
    const match = lookupKnownModel(known, model.id)
    const name = typeof model.name === 'string' && model.name.trim() !== '' ? model.name : starter?.name
    const contextWindow = model.contextWindow ?? starter?.contextWindow ?? match?.contextWindow
    const maxTokens = sanitizeMaxTokens(contextWindow ?? whole(defaultContextWindow), model.maxTokens ?? starter?.maxTokens)
    const inputModalities = model.inputModalities ?? starter?.input ?? match?.inputModalities
    const reasoningEfforts = model.reasoningEfforts !== undefined ? model.reasoningEfforts : starter?.reasoningEfforts
    return {
      id: model.id,
      ...(name ? { name } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxTokens ? { maxTokens } : {}),
      ...(inputModalities ? { inputModalities: [...inputModalities] } : {}),
      ...(reasoningEfforts !== undefined
        ? { reasoningEfforts: reasoningEfforts === false ? false : { ...reasoningEfforts } }
        : {}),
    }
  })

  const SKIPPED_KEY_FETCH_HINT = 'Save the endpoint changes first, or paste the API key to fetch models from this endpoint'
  const SKIPPED_KEY_TEST_HINT = 'Save the endpoint changes first, or paste the API key to test this endpoint'

  // The models an endpoint (or a provider DSH ships) says it serves. The key typed for
  // the question goes with it and is not stored.
  async function discoverModels(rawBody, { fetchImpl: overrideFetch, signal: outerSignal } = {}) {
    const body = rawBody && typeof rawBody === 'object' ? rawBody : {}
    const { settings, credentials } = usable()
    const map = sections(settings)
    const protocols = protocolsOf(map.get(PI_AI))
    const source = body.source === 'catalog' || body.source === 'remote' ? body.source : undefined
    const provider = typeof body.provider === 'string' && body.provider !== '' ? body.provider : undefined
    const entry = provider === undefined ? undefined : entryOf(provider)
    const family = familyOf(entry)
    // A preset not added yet has no route of its own; the preset supplies the endpoint.
    const preset = entry === undefined && provider !== undefined ? presetOf(provider) : undefined
    const keyRemoved = body.key === null
    const typedKey = !keyRemoved && typeof body.key === 'string' && body.key.trim() !== '' ? checkKey(body.key) : undefined
    const timeoutSignal = AbortSignal.timeout(rt.config?.providerTestTimeoutMs ?? PROBE_TIMEOUT_MS)
    const signal = outerSignal ? AbortSignal.any([outerSignal, timeoutSignal]) : timeoutSignal

    if (family === 'deepseek') {
      const profile = profileOf(entry, map)
      const savedBaseURL = deepSeekBaseURL(entry, profile)
      const draftURL = typeof body.baseURL === 'string' && body.baseURL.trim() !== '' ? checkEndpoint(body.baseURL) : undefined
      const drafted = draftURL !== undefined && draftURL !== savedBaseURL
      const targetURL = draftURL ?? savedBaseURL
      const apiKey = typedKey ?? (!drafted && !keyRemoved ? await resolveStoredKey(entry, profile, credentials) : undefined)
      const storedKeySkipped = drafted && typedKey === undefined && !keyRemoved && await hasStoredKey(entry, profile, credentials)
      try {
        const models = await fetchDeepSeekListing({ baseURL: targetURL, apiKey, signal, fetchImpl: overrideFetch ?? fetchImpl })
        return mapDiscovered(models, undefined, undefined, profile?.defaultContextWindow)
      } catch (error) {
        const status = statusFromError(error)
        if (storedKeySkipped && isAuthStatus(status)) {
          throw Object.assign(new Error(SKIPPED_KEY_FETCH_HINT), { code: 'AUTH', status })
        }
        throw Object.assign(new Error(sanitizeProbeError(error?.message ?? String(error), apiKey)), {
          ...(error?.code ? { code: error.code } : {}),
          ...(status !== undefined ? { status } : {}),
        })
      }
    }

    if (provider === CHATGPT_PROVIDER) {
      throw invalid('Use ChatGPT sign-in to refresh its models')
    }

    const profile = entry !== undefined && entry.settingsNs === PI_AI ? profileOf(entry, map) : undefined
    const stored = entry !== undefined && entry.settingsNs === PI_AI
      && (profile !== undefined || entry.declared === false)
    // An existing route is discovered through the profile DSH already has: the endpoint,
    // protocol, headers and the credential reference it names. The stored key never comes
    // back to the client; DSH's stored profile resolves it for the named provider.
    // An endpoint or protocol edited on the page but not saved yet is asked as a draft,
    // with only the key typed for it: a stored key never goes to an unsaved endpoint.
    const savedBaseURL = (typeof profile?.baseURL === 'string' && profile.baseURL !== '' ? profile.baseURL : undefined) ?? entry?.defaultBaseURL
    const draftURL = typeof body.baseURL === 'string' && body.baseURL.trim() !== '' ? checkEndpoint(body.baseURL) : undefined
    const draftApi = protocols.includes(body.api) ? body.api : undefined
    const savedApi = (typeof profile?.api === 'string' ? profile.api : undefined) ?? (entry?.declared === false ? catalogProtocol(provider) : 'openai-completions')
    const drafted = stored && ((draftURL !== undefined && draftURL !== savedBaseURL) || (draftApi !== undefined && savedApi !== undefined && draftApi !== savedApi))

    if (source === 'catalog' && entry?.settingsNs === PI_AI && entry.declared === false) {
      const models = await ctx.llm.discoverModels(PI_AI, { provider }, signal)
      return mapDiscovered(models, undefined, undefined, profile?.defaultContextWindow)
    }

    let request
    let usedKey = typedKey
    if (source === 'remote' && entry?.settingsNs === PI_AI && entry.declared === false) {
      const targetURL = draftURL ?? savedBaseURL
      if (!targetURL) throw invalid('Enter the endpoint first')
      const targetApi = draftApi ?? savedApi
      if (!targetApi || !LISTABLE_PROTOCOLS.has(targetApi)) {
        throw invalid(`${provider} does not support live model fetching`)
      }
      if (usedKey === undefined && !drafted && !keyRemoved) {
        usedKey = await resolveStoredKey(entry, profile, credentials)
      }
      // Omit `provider` so `dsh-llm-pi-ai` queries the live endpoint instead of returning its bundled catalog.
      request = {
        baseURL: targetURL,
        api: targetApi,
        ...(usedKey !== undefined ? { apiKey: usedKey } : {}),
      }
    } else if (stored && !drafted && !keyRemoved) {
      request = {
        provider,
        ...(typeof profile?.baseURL === 'string' && profile.baseURL !== '' ? { baseURL: profile.baseURL } : {}),
        ...(typeof profile?.api === 'string' ? { api: profile.api } : {}),
        ...(typedKey !== undefined ? { apiKey: typedKey } : {}),
      }
    } else if (stored && (drafted || keyRemoved)) {
      const targetURL = draftURL ?? savedBaseURL
      if (!targetURL) throw invalid('Enter the endpoint first')
      const targetApi = draftApi ?? (typeof profile?.api === 'string' ? profile.api : (entry?.declared === false ? savedApi : undefined))
      request = {
        baseURL: targetURL,
        ...(targetApi ? { api: targetApi } : {}),
        ...(typedKey !== undefined ? { apiKey: typedKey } : {}),
      }
    } else if (preset !== undefined) {
      // A preset before it is added: its curated endpoint, asked live with the typed key.
      request = {
        baseURL: draftURL ?? presetBaseURL(preset, draftApi ?? preset.api),
        ...(protocols.includes(draftApi ?? preset.api) ? { api: draftApi ?? preset.api } : {}),
        ...(typedKey !== undefined ? { apiKey: typedKey } : {}),
      }
    } else {
      request = {
        baseURL: checkEndpoint(body.baseURL),
        ...(protocols.includes(body.api) ? { api: body.api } : {}),
        ...(typedKey !== undefined ? { apiKey: typedKey } : {}),
      }
    }

    const storedKeySkipped = drafted && typedKey === undefined && !keyRemoved && entry !== undefined && await hasStoredKey(entry, profile, credentials)
    let models
    try {
      models = await ctx.llm.discoverModels(PI_AI, request, signal)
    } catch (error) {
      const status = statusFromError(error)
      if (storedKeySkipped && isAuthStatus(status)) {
        throw Object.assign(new Error(SKIPPED_KEY_FETCH_HINT), { code: 'AUTH', status })
      }
      if (signal.aborted && error?.code === 'ABORTED') {
        throw Object.assign(new Error('Connection timed out'), { code: 'TIMEOUT' })
      }
      throw Object.assign(new Error(sanitizeProbeError(error?.message ?? String(error), usedKey)), {
        ...(error?.code ? { code: error.code } : {}),
        ...(status !== undefined ? { status } : {}),
      })
    }
    const known = request.provider === undefined ? await knownCatalogModels() : undefined
    // Discovered rows on a preset's official endpoint pick up the preset's curated
    // starter metadata for whatever the listing leaves out.
    const starterPreset = preset
      ?? (entry !== undefined && isOfficialPresetRoute(provider, { declared: entry.declared === true, baseURL: request.baseURL ?? (typeof profile?.baseURL === 'string' && profile.baseURL !== '' ? profile.baseURL : undefined) })
        ? presetOf(provider)
        : undefined)
    return mapDiscovered(models, known, starterMapFor(starterPreset), profile?.defaultContextWindow)
  }

  // Probe one provider connection or model without persisting changes or retrying.
  // Saved, unmodified routes serving the named model run through `ctx.llm.stream` so
  // native auth, OAuth and adapter compatibility match real turns; drafts, typed keys,
  // custom providers and unsaved models run a bounded, no-redirect HTTP probe.
  async function testProvider(rawBody, { fetchImpl: overrideFetch } = {}) {
    const body = rawBody && typeof rawBody === 'object' ? rawBody : {}
    const { settings, credentials } = usable()
    const map = sections(settings)
    const protocols = protocolsOf(map.get(PI_AI))
    const provider = typeof body.provider === 'string' && body.provider.trim() !== '' ? body.provider.trim() : undefined
    const model = typeof body.model === 'string' ? body.model.trim() : ''
    const entry = provider === undefined ? undefined : entryOf(provider)
    if (provider !== undefined && entry === undefined) throw invalid(`${provider} is not set up`)
    const family = familyOf(entry)
    const profile = entry === undefined ? undefined : profileOf(entry, map)
    const keyRemoved = body.key === null
    const typedKey = !keyRemoved && typeof body.key === 'string' && body.key.trim() !== '' ? checkKey(body.key) : undefined
    const draftURL = typeof body.baseURL === 'string' && body.baseURL.trim() !== '' ? checkEndpoint(body.baseURL) : undefined
    if (typeof body.api === 'string' && body.api !== '' && !protocols.includes(body.api)) {
      throw invalid(`The protocol must be one of ${protocols.join(', ')}`)
    }
    const draftApi = typeof body.api === 'string' && body.api !== '' ? body.api : undefined
    const started = Date.now()
    const elapsed = () => Math.max(1, Date.now() - started)
    const timeoutMs = rt.config?.providerTestTimeoutMs ?? PROBE_TIMEOUT_MS
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort(Object.assign(new Error('Connection timed out'), { code: 'TIMEOUT' }))
    }, timeoutMs)

    try {
      if (model === '') {
        try {
          const found = await discoverModels({ ...body, source: 'remote' }, { fetchImpl: overrideFetch, signal: controller.signal })
          return { ok: true, mode: 'models', count: found.length, latencyMs: elapsed() }
        } catch (error) {
          if (error?.code === 'bot/invalid') throw error
          const status = statusFromError(error)
          const code = typeof error?.code === 'string' && error.code !== '' && error.code !== 'DISCOVERY_FAILED'
            ? error.code
            : (status !== undefined ? codeFromStatus(status, 'models') : 'TRANSPORT')
          return {
            ok: false,
            mode: 'models',
            latencyMs: elapsed(),
            ...(status !== undefined ? { status } : {}),
            code,
            error: sanitizeProbeError(error?.message ?? String(error), typedKey),
          }
        }
      }

      const savedBaseURL = family === 'deepseek'
        ? deepSeekBaseURL(entry, profile)
        : ((typeof profile?.baseURL === 'string' && profile.baseURL !== '' ? profile.baseURL : undefined) ?? entry?.defaultBaseURL)
      const savedApi = family === 'deepseek'
        ? 'anthropic-messages'
        : ((typeof profile?.api === 'string' ? profile.api : undefined) ?? (entry?.declared === false ? catalogProtocol(provider) : 'openai-completions'))
      const drafted = entry !== undefined && (
        (draftURL !== undefined && draftURL !== savedBaseURL)
        || (draftApi !== undefined && savedApi !== undefined && draftApi !== savedApi)
      )

      const canUseStream = entry !== undefined
        && profile !== undefined
        && !drafted
        && typedKey === undefined
        && !keyRemoved
        && typeof ctx.llm.stream === 'function'
        && (ctx.llm.listProviders?.() ?? []).some(item => item.id === provider)
      if (canUseStream) {
        const catalog = await rt.catalog({ fresh: true })
        if (catalog.some(item => item.provider === provider && item.id === model)) {
          const secret = await resolveStoredKey(entry, profile, credentials).catch(() => undefined)
          const result = await probeStreamModel({ llm: ctx.llm, provider, model, signal: controller.signal, secret })
          return { ...result, mode: 'model', model, latencyMs: elapsed() }
        }
      }

      if (provider === CHATGPT_PROVIDER || (entry !== undefined && family !== 'pi-ai' && family !== 'deepseek')) {
        return { ok: false, mode: 'model', model, latencyMs: elapsed(), code: 'UNSUPPORTED', error: 'Save changes first to test this model' }
      }
      const targetURL = draftURL ?? savedBaseURL
      if (!targetURL) throw invalid('Enter the endpoint first')
      const targetApi = family === 'deepseek' ? 'anthropic-messages' : (draftApi ?? savedApi)
      if (!targetApi || !LISTABLE_PROTOCOLS.has(targetApi)) {
        return { ok: false, mode: 'model', model, latencyMs: elapsed(), code: 'UNSUPPORTED', error: 'Save changes first to test this model' }
      }
      const apiKey = typedKey ?? (!drafted && !keyRemoved && entry !== undefined ? await resolveStoredKey(entry, profile, credentials) : undefined)
      const storedKeySkipped = drafted && typedKey === undefined && !keyRemoved && entry !== undefined && await hasStoredKey(entry, profile, credentials)
      const extraHeaders = !drafted && !keyRemoved && isRecord(profile?.headers) ? profile.headers : undefined
      const result = await probeHttpModel({
        baseURL: targetURL,
        api: targetApi,
        apiKey,
        headers: extraHeaders,
        model,
        signal: controller.signal,
        fetchImpl: overrideFetch ?? fetchImpl,
      })
      if (!result.ok && storedKeySkipped && isAuthStatus(result.status)) {
        return { ...result, mode: 'model', model, latencyMs: elapsed(), error: SKIPPED_KEY_TEST_HINT }
      }
      return { ...result, mode: 'model', model, latencyMs: elapsed() }
    } finally {
      clearTimeout(timer)
    }
  }

  // Which editor a provider's settings take: a pi-ai route, the DeepSeek section, or none.
  const familyOf = entry => (entry?.settingsNs === PI_AI ? 'pi-ai' : entry?.settingsNs === DEEPSEEK ? 'deepseek' : undefined)
  // The profile fields this page edits. A route the adapter ships keeps its own name and
  // protocol; only a hand-declared route names them.
  const fieldsOf = (entry) => {
    const family = familyOf(entry)
    if (family === 'deepseek') return ['baseURL', 'models', 'retryPolicy']
    if (family !== 'pi-ai') return []
    // Subscription plan routes own their endpoint and relay; only their models and retries are the user's.
    if (entry.provider === CHATGPT_PROVIDER || entry.provider === XAI_PLAN_PROVIDER) return ['models', 'retryPolicy']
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
    const geminiLevels = geminiLevelsOf(section)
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
      models: {
        user: null, overrides: null, inherited: [], installed: [], served: [],
        defaults: PI_AI_DEFAULTS,
        reasoningLevels: reasoningLevelsOf(section),
        ...(geminiLevels.includes('xhigh') ? { geminiLevels } : {}),
        levelsOnly: false, listable: true, hasCatalog: false, maxModels: MAX_MODELS,
      },
      retry: { ...retryShapeOf(section, ['providers', '_', 'retryPolicy']) ?? retryShapeOf(undefined, []), value: null, inherited: null },
    }
  }

  async function presetTemplate(preset, map, settings, credentials) {
    const section = map.get(PI_AI)
    const ref = keyRefFor(preset.id)
    const info = await credentials.describe(ref).catch(() => undefined)
    const configured = info?.configured === true
    const key = {
      ref,
      configured,
      writable: info?.writable !== false,
      ...(configured && typeof info?.source === 'string' ? { source: info.source } : {}),
      ...(configured && typeof info?.masked === 'string' && info.masked !== '' ? { masked: info.masked } : {}),
    }
    const starterModels = Array.isArray(preset.models) && preset.models.length > 0
      ? preset.models.map((model) => {
          const { compatByApi: _internalCompat, ...rest } = model
          const modelCompat = presetModelCompat(model, preset.api)
          return {
            ...rest,
            ...(Array.isArray(rest.input) ? { input: [...rest.input] } : {}),
            ...(rest.reasoningEfforts !== undefined
              ? { reasoningEfforts: rest.reasoningEfforts === false ? false : { ...rest.reasoningEfforts } }
              : {}),
            ...(modelCompat !== undefined ? { compat: { ...modelCompat } } : {}),
          }
        })
      : null
    const geminiLevels = geminiLevelsOf(section)
    return {
      id: preset.id,
      name: preset.name,
      family: 'pi-ai',
      declared: true,
      isNew: true,
      preset: true,
      ...(preset.sponsored ? { sponsored: true } : {}),
      ...(preset.keyUrl ? { keyUrl: preset.keyUrl } : {}),
      revision: section?.revision,
      writable: settings.writable !== false,
      removable: false,
      key,
      env: configured ? [] : [{ name: ref, configured: false }],
      fields: ['displayName', 'baseURL', 'api', 'models', 'retryPolicy'],
      displayName: { value: preset.name, placeholder: preset.name },
      baseURL: { value: preset.baseURL, placeholder: preset.baseURL, env: [], ...(preset.baseURLs ? { byApi: preset.baseURLs } : {}) },
      api: { value: preset.api, choices: preset.baseURLs ? protocolsOf(section).filter(item => Object.hasOwn(preset.baseURLs, item)) : protocolsOf(section) },
      models: {
        user: starterModels, overrides: null, inherited: [], installed: [], served: [],
        defaults: PI_AI_DEFAULTS,
        reasoningLevels: reasoningLevelsOf(section),
        ...(geminiLevels.includes('xhigh') ? { geminiLevels } : {}),
        levelsOnly: false, listable: true, maxModels: MAX_MODELS,
      },
      retry: { ...retryShapeOf(section, ['providers', '_', 'retryPolicy']) ?? retryShapeOf(undefined, []), value: null, inherited: null },
    }
  }

  function planTemplate(id, name, auth) {
    return {
      id,
      name,
      auth,
      isNew: true,
      custom: false,
      writable: true,
      removable: false,
      key: null,
      env: [],
      fields: [],
      models: {
        user: null,
        overrides: null,
        inherited: [],
        installed: [],
        served: [],
        defaults: PI_AI_DEFAULTS,
        reasoningLevels: [],
        levelsOnly: false,
        listable: false,
        maxModels: MAX_MODELS,
      },
      retry: null,
    }
  }

  async function providerDetail(provider, { custom = false } = {}) {
    await repairRoutes()
    const { settings, credentials } = usable()
    const map = sections(settings)
    if (custom) return customTemplate(map, settings)
    const providerId = String(provider ?? '')
    const entry = entryOf(providerId)
    if (entry === undefined) {
      if (providerId === CHATGPT_PROVIDER && typeof rt.chatgpt === 'function' && map.has(PI_AI)) {
        return planTemplate(CHATGPT_PROVIDER, displayNameOf(CHATGPT_PROVIDER, 'ChatGPT Plan'), 'chatgpt')
      }
      if (providerId === XAI_PLAN_PROVIDER && typeof rt.xaiPlanEndpoint === 'function' && map.has(PI_AI)) {
        return planTemplate(XAI_PLAN_PROVIDER, displayNameOf(XAI_PLAN_PROVIDER, 'SpaceXSI Plan'), 'xai-plan')
      }
      const preset = presetOf(providerId)
      if (preset !== undefined) return presetTemplate(preset, map, settings, credentials)
      throw invalid(`${provider} is not set up`)
    }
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
    const isXaiPlan = entry.provider === XAI_PLAN_PROVIDER
    const isPlanAuth = isChatGPT || isXaiPlan
    // The key: the reference the profile names, else the provider's own environment
    // variables. A route that authenticates only by an OAuth sign-in has no key field.
    const ref = refOf(profile)
    let key = null
    if (!isPlanAuth && ref !== undefined) {
      const info = await credentials.describe(ref).catch(() => undefined)
      key = {
        ref,
        configured: info?.configured === true,
        writable: info?.writable !== false,
        ...(typeof info?.source === 'string' ? { source: info.source } : {}),
        ...(typeof info?.masked === 'string' && info.masked !== '' ? { masked: info.masked } : {}),
      }
    } else if (!isPlanAuth && family === 'pi-ai' && !(entry.nativeAuth?.env?.length === 0 && entry.nativeAuth?.oauth)) {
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
    // Subscription plan routes list their models through their own sign-in, not an endpoint.
    const effectiveBaseURL = (typeof profile?.baseURL === 'string' && profile.baseURL !== '' ? profile.baseURL : undefined) ?? entry.defaultBaseURL
    const effectiveApi = api ?? (declared ? 'openai-completions' : catalogProtocol(entry.provider))
    const listable = family === 'deepseek'
      ? true
      : family === 'pi-ai' && !isPlanAuth && (declared || effectiveBaseURL !== undefined)
        ? effectiveApi !== undefined && LISTABLE_PROTOCOLS.has(effectiveApi)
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
    const geminiLevels = family === 'pi-ai' ? geminiLevelsOf(section) : []
    const reasoningLevels = isBuiltInGemini
      ? rawLevels.filter(level => geminiLevels.includes(level))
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
    const officialPreset = isOfficialPresetRoute(entry.provider, { declared, baseURL: profile?.baseURL })
    const configuredPreset = officialPreset ? presetOf(entry.provider) : undefined
    const meta = providerMeta(entry.provider, { declared, baseURL: profile?.baseURL })
    return {
      id: entry.provider,
      name: declared && !officialPreset && !isPlanAuth
        ? entry.displayName
        : displayNameOf(entry.provider, entry.displayName),
      family: family ?? null,
      declared,
      ...(isNew ? { isNew: true } : {}),
      ...(officialPreset ? { preset: true } : {}),
      ...(meta.sponsored ? { sponsored: true } : {}),
      ...(meta.keyUrl ? { keyUrl: meta.keyUrl } : {}),
      ...(isChatGPT ? { auth: 'chatgpt' } : isXaiPlan ? { auth: 'xai-plan' } : {}),
      ...(entry.error ? { error: entry.error } : {}),
      revision: section?.revision,
      writable: settings.writable !== false && fields.length > 0,
      removable: !isNew && !isPlanAuth && family === 'pi-ai' && profileOf(entry, map, 'user') !== undefined && profileOf(entry, map, 'base') === undefined,
      key,
      env,
      fields,
      displayName: { value: typeof user.displayName === 'string' ? user.displayName : '', placeholder: typeof base.displayName === 'string' && base.displayName !== '' ? base.displayName : (declared && !officialPreset ? entry.provider : displayNameOf(entry.provider, entry.provider)) },
      baseURL: {
        value: typeof user.baseURL === 'string' ? user.baseURL : '',
        placeholder: (typeof base.baseURL === 'string' && base.baseURL) || entry.defaultBaseURL || (family === 'deepseek' ? DEEPSEEK_ENDPOINT : ''),
        env: entry.baseURLEnv ?? [],
        ...(configuredPreset?.baseURLs ? { byApi: configuredPreset.baseURLs } : {}),
      },
      api: {
        value: api ?? '',
        choices: family === 'pi-ai'
          ? (configuredPreset?.baseURLs
              ? protocolsOf(map.get(PI_AI)).filter(item => Object.hasOwn(configuredPreset.baseURLs, item) || item === api)
              : protocolsOf(map.get(PI_AI)))
          : [],
      },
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
        ...(family === 'pi-ai' && geminiLevels.includes('xhigh') ? { geminiLevels } : {}),
        levelsOnly: isGemini,
        listable,
        hasCatalog: family === 'pi-ai' && !declared && installed.length > 0,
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
    const baseProfile = profileOf(entry, map, 'base')
    const patch = body?.patch && typeof body.patch === 'object' ? body.patch : {}
    const protocols = protocolsOf(map.get(PI_AI))
    const needsLookup = family === 'pi-ai' && entry.declared !== true
      && (needsCatalogWindowLookup(patch.models) || needsCatalogWindowLookup(patch.modelOverrides))
    const installedWindows = needsLookup ? await installedContextWindows(provider) : undefined
    const baseWindows = modelWindowMap(Array.isArray(baseProfile?.models) ? baseProfile.models : (family === 'deepseek' ? schemaDefault(section, ['models']) : undefined))
    const defaultWindow = whole(profile?.defaultContextWindow)
    const contextWindowFor = id => installedWindows?.get(id) ?? baseWindows.get(id) ?? defaultWindow
    const sectionWalk = family === 'deepseek' ? schemaOf(section) : undefined
    const modelItemNode = sectionWalk ? sectionWalk.at(sectionWalk.at(sectionWalk.nodeAt(sectionPath(entry, 'models')))?.inner) : undefined
    const preferImageTargetBytes = family === 'deepseek'
      && modelItemNode?.dict?.imageTargetBytes !== undefined
      && modelItemNode?.dict?.imageMaxBytes === undefined
    const cleaned = {}
    for (const [field, raw] of Object.entries(patch)) {
      if (!fields.includes(field)) throw invalid(`${provider} cannot change ${field} here`)
      cleaned[field] = raw === null ? undefined : cleanField(field, raw, { family, declared: entry.declared === true, protocols, contextWindowFor, preferImageTargetBytes })
    }
    const oldApi = profile?.api ?? 'openai-completions'
    const nextApi = Object.hasOwn(cleaned, 'api') ? (cleaned.api ?? baseProfile?.api ?? 'openai-completions') : oldApi
    const nextBaseURL = Object.hasOwn(cleaned, 'baseURL') ? (cleaned.baseURL ?? baseProfile?.baseURL) : profile?.baseURL
    const knownPreset = presetOf(provider)
    const wasOfficialPreset = isOfficialPresetRoute(provider, { declared: entry.declared === true, baseURL: profile?.baseURL })
      ? knownPreset
      : undefined
    const officialPreset = isOfficialPresetRoute(provider, { declared: entry.declared === true, baseURL: nextBaseURL })
      ? knownPreset
      : undefined
    const starterById = Array.isArray(knownPreset?.models) && knownPreset.models.length > 0
      ? new Map(knownPreset.models.map(model => [model.id.toLowerCase(), model]))
      : undefined
    const reconcileModelList = (list) => list.map((model) => {
      if (!isRecord(model) || typeof model.id !== 'string') return model
      const starter = starterById?.get(model.id.toLowerCase())
      if (!starter) return model
      const { compatByApi: _internalCompat, compat: rawCompat, ...rest } = model
      const modelCompat = reconcileStarterCompat(rawCompat, starter, nextApi, { official: officialPreset !== undefined })
      return modelCompat !== undefined ? { ...rest, compat: modelCompat } : rest
    })
    const ops = []
    for (const [field, rawValue] of Object.entries(cleaned)) {
      let value = rawValue
      if (field === 'models' && value !== undefined && provider === CHATGPT_PROVIDER) {
        const saved = new Set((Array.isArray(user.models) ? user.models : []).map(model => model?.id))
        value = await chatgptEfforts(value, saved, map)
      }
      if (field === 'models' && value !== undefined && provider === XAI_PLAN_PROVIDER) {
        const saved = new Set((Array.isArray(user.models) ? user.models : []).map(model => model?.id))
        value = value.map((model) => {
          if (model.reasoningEfforts !== undefined || saved.has(model.id)) return model
          const efforts = fallbackXaiReasoningEfforts(model.id)
          return efforts === undefined ? model : { ...model, reasoningEfforts: efforts }
        })
      }
      if (field === 'models' && value !== undefined && starterById !== undefined) {
        value = reconcileModelList(value)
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
    // A remote→local move through this save fills the budget the same way
    // the startup scan does, unless either layer already set it explicitly.
    // Only pi-ai routes know `requestImageMaxBytes`: writing it onto a non-pi-ai
    // namespace (for example `llm-deepseek`) violates that adapter's schema, so
    // the backfill is namespaced as strictly as the schema itself.
    const movedToLocal = entry.settingsNs === PI_AI
      && Object.hasOwn(cleaned, 'baseURL')
      && !isLocalEndpoint(profile?.baseURL) && isLocalEndpoint(nextBaseURL)
    if (movedToLocal) {
      // `effectiveNext.api` must carry only the protocol actually stored on the
      // route. `nextApi` is a write-time fallback that defaults to
      // 'openai-completions'; using it here would misclassify catalog routes
      // that never persisted `api` (anthropic/google/minimax) as OpenAI routes
      // and wrongly backfill 4 MiB on them.
      const storedNextApi = Object.hasOwn(cleaned, 'api')
        ? (cleaned.api ?? baseProfile?.api)
        : (user.api ?? baseProfile?.api)
      // `section.base` is schema-expanded, so it may contain PiAiConfig's default
      // `requestImageMaxBytes: 1 MiB`. Explicit provenance therefore comes from
      // the raw inherited configuration (or, when unavailable, the conservative
      // expanded base), while locality/protocol still judge the effective route.
      const layers = piAiRouteLayers(provider, { userProfile: user, baseProfile })
      const effectiveNext = { ...layers.baseForEffective, ...layers.userForEffective, baseURL: nextBaseURL, api: storedNextApi }
      const moveBudget = imageBudgetForRoute(provider, effectiveNext, [layers.explicitBase, layers.explicitUser])
      if (moveBudget !== undefined) {
        ops.push(...imageBudgetWriteOps(entry.settingsPath, moveBudget))
      }
    }
    // A protocol change or official↔unofficial endpoint transition reconciles route and
    // starter model compatibility switches so vendor-only switches neither stick to a proxy
    // nor vanish when returning to an official endpoint (including null/empty reset to base).
    const apiChanged = Object.hasOwn(cleaned, 'api') && nextApi !== profile?.api
    const officialChanged = knownPreset !== undefined && (wasOfficialPreset !== undefined) !== (officialPreset !== undefined)
    if (apiChanged || officialChanged) {
      const baseCompat = CUSTOM_COMPAT[nextApi]
      const extraCompat = presetCompat(officialPreset, nextApi)
      const compat = baseCompat || extraCompat ? { ...baseCompat, ...extraCompat } : undefined
      const oldDefaults = { ...CUSTOM_COMPAT[oldApi], ...presetCompat(wasOfficialPreset, oldApi) }
      const presetManagedKeys = new Set(Object.keys(presetCompat(knownPreset, nextApi) ?? {}))
      const tuned = isRecord(user.compat)
        ? Object.fromEntries(Object.entries(user.compat).filter(([key, value]) => {
            if (sameValue(value, oldDefaults[key])) return false
            if (apiChanged) return compat !== undefined && Object.hasOwn(compat, key)
            return !presetManagedKeys.has(key) || (extraCompat !== undefined && Object.hasOwn(extraCompat, key))
          }))
        : {}
      const nextCompat = compat !== undefined || Object.keys(tuned).length > 0 ? { ...compat, ...tuned } : undefined
      if (nextCompat !== undefined) {
        if (!sameValue(user.compat, nextCompat)) ops.push({ op: 'set', path: sectionPath(entry, 'compat'), value: nextCompat })
      } else if (user.compat !== undefined) {
        ops.push({ op: 'unset', path: sectionPath(entry, 'compat') })
      }
      if (patch.models === undefined && starterById !== undefined && Array.isArray(user.models)) {
        const reconciled = reconcileModelList(user.models)
        if (!sameValue(user.models, reconciled)) {
          ops.push({ op: 'set', path: sectionPath(entry, 'models'), value: reconciled })
        }
      }
    }
    let newKey
    let dropRef
    if (body?.key !== undefined) {
      if (provider === CHATGPT_PROVIDER) throw invalid('Use ChatGPT sign-in and sign-out to manage this connection, not an API key.')
      if (provider === XAI_PLAN_PROVIDER) throw invalid('Use SpaceXSI plan sign-in and sign-out to manage this connection, not an API key.')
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
    await repairing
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
      } else if (provider === XAI_PLAN_PROVIDER && !incomingHasEfforts && saved?.reasoningEfforts === undefined && id) {
        fallbackEfforts = fallbackXaiReasoningEfforts(id)
      }
      const mergedInput = { ...saved, ...incoming, ...(fallbackEfforts !== undefined ? { reasoningEfforts: fallbackEfforts } : {}) }
      const next = modelEntry(mergedInput, known, profile?.defaultContextWindow)
      const combined = { ...saved, ...next }
      // If the caller explicitly supplied reasoningEfforts that normalized to nothing
      // (e.g. invalid keys or off-only), do not resurrect a stale saved.reasoningEfforts.
      if (incomingHasEfforts && next.reasoningEfforts === undefined) delete combined.reasoningEfforts
      if (next.maxTokens === undefined) delete combined.maxTokens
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
    if (provider === XAI_PLAN_PROVIDER) throw invalid('Use SpaceXSI plan sign-out to disconnect this connection; its model route is retained.')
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

  // Whether one route's positive thinking levels can go out in a shape an adaptive-only
  // endpoint accepts — assuring it when they cannot yet. Only an endpoint whose own
  // refusal demanded adaptive thinking ever triggers this (#4057): the recovery steps
  // the cleared `off` selection up to the first positive level, and on an adaptive-only
  // endpoint that level fails identically in the budget wire shape pi-ai sends without
  // `forceAdaptiveThinking`. The return answers "may the recovery step up":
  // - `true` when adaptive compat does not apply to this route (no pi-ai settings
  //   plane — a non-pi-ai adapter whose wire is its own — or a catalog model whose
  //   compat the installed catalog owns), when the flag already stands, or when the
  //   write landed;
  // - `false` only when the route IS a hand-declared pi-ai anthropic-messages route
  //   whose model lacks the switch and nothing could be written — the one case where
  //   stepping up provably re-asks the exact shape the endpoint just refused. The
  //   recovery then keeps the cleared selection, whose omission the endpoint's own
  //   refusal named as acceptable.
  //
  // The write is one user-layer setting, never a route-wide default: pi-ai resolves a
  // model's compat field by field (model entry, then route block, then the installed
  // catalog), so every OTHER model on the route keeps its own wire shape. DSH merges
  // settings layers wholesale for arrays, so a `models` list is rewritten whole — the
  // effective array with the one flag added — because writing a bare index path would
  // shadow every sibling entry the user layer does not restate. `modelOverrides` merge
  // key by key, so there the leaf write is the correct one. A catalog model served
  // unchanged (no `models` list, no override) keeps pi-ai's own catalog compat, which
  // catalog maintenance owns: nothing is written.
  async function enableAdaptiveCompat(provider, model) {
    const found = seams()
    if (found === undefined) return true
    const { settings } = found
    const map = sections(settings)
    const section = map.get(PI_AI)
    if (section === undefined) return true
    const user = isRecord(section.user?.providers?.[provider]) ? section.user.providers[provider] : {}
    const base = isRecord(section.base?.providers?.[provider]) ? section.base.providers[provider] : {}
    if (Object.keys(user).length === 0 && Object.keys(base).length === 0) return true
    // The route's wire protocol decides whether the switch exists at all: pi-ai refuses
    // a compat key its protocol does not offer, and adaptive thinking is an
    // anthropic-messages concept — on any other protocol the positive level goes out
    // in the route's native shape, which this switch could never affect.
    const routeApi = typeof (user.api ?? base.api) === 'string' ? (user.api ?? base.api) : catalogProtocol(provider)
    if (routeApi !== 'anthropic-messages') return true
    const routeFlag = { ...(isRecord(base.compat) ? base.compat : {}), ...(isRecord(user.compat) ? user.compat : {}) }.forceAdaptiveThinking
    const write = async (ops) => {
      try {
        await settings.mutate(PI_AI, ops, section.revision)
      } catch (error) {
        if (error?.code === 'SETTINGS_CONFLICT' || error?.code === 'settings/conflict') throw stale()
        throw error
      }
      rt.dropCatalog()
      rt.contextRuntime?.clearWindowCache?.()
      return true
    }
    const compatOf = entry => (isRecord(entry?.compat) ? entry.compat : {})
    // Layers merge arrays wholesale, so the effective list is the user's when the key
    // exists there at all — an empty user list deliberately clears a base one — and
    // the base's otherwise, mirroring how DSH's own mergeLayers resolves the two.
    const list = Array.isArray(user.models) ? user.models : (Array.isArray(base.models) ? base.models : [])
    if (list.length > 0) {
      const index = list.findIndex(entry => isRecord(entry) && entry.id === model)
      const target = index >= 0 && isRecord(list[index]) ? list[index] : undefined
      // The served model missing from the route's own declaration can only be a
      // catalog-resolved entry; the installed catalog owns its compat and nothing is
      // writable here, so the step-up proceeds on the catalog's word.
      if (target === undefined) return true
      // Model entries carry no api field of their own: pi-ai resolves the model's
      // protocol from the route's `api` or its catalog entry, both of which `routeApi`
      // already reflects.
      if ((compatOf(target).forceAdaptiveThinking ?? routeFlag) === true) return true
      // An explicit false on the entry is someone's deployment choice, but the
      // endpoint's own refusal just proved it wrong on the wire; the correction goes
      // into the user layer and the durable refusal record deliberately ignores compat
      // blocks, so this write never invalidates the evidence that caused it.
      const next = list.map((entry, at) => (at !== index || !isRecord(entry) ? entry : {
        ...entry,
        compat: { ...compatOf(entry), forceAdaptiveThinking: true },
      }))
      return await write([{ op: 'set', path: ['providers', provider, 'models'], value: next }])
    }
    const overridesUser = isRecord(user.modelOverrides) ? user.modelOverrides : {}
    const overridesBase = isRecord(base.modelOverrides) ? base.modelOverrides : {}
    const overrideUser = isRecord(overridesUser[model]) ? overridesUser[model] : undefined
    const overrideBase = isRecord(overridesBase[model]) ? overridesBase[model] : undefined
    if (overrideUser !== undefined || overrideBase !== undefined) {
      const flag = { ...(overrideBase !== undefined ? compatOf(overrideBase) : {}), ...(overrideUser !== undefined ? compatOf(overrideUser) : {}) }.forceAdaptiveThinking
      if ((flag ?? routeFlag) === true) return true
      return await write([{ op: 'set', path: ['providers', provider, 'modelOverrides', model, 'compat', 'forceAdaptiveThinking'], value: true }])
    }
    // A catalog model served unchanged: pi-ai's catalog entry owns its compat, and the
    // route-level block still wins over it when set — so an adaptive route default
    // already drives this model adaptive-shaped without any write, and otherwise the
    // step-up proceeds on the catalog's word.
    return true
  }

  Object.assign(rt, { keyRefs, missingKeys, providersView, providerDetail, saveProvider, saveProviderModels, setProviderKey, clearProviderKey, addProvider, discoverModels, testProvider, removeProvider, enableAdaptiveCompat })
}
