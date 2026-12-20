// ContextRuntime: the single host boundary for context capabilities, window
// resolution, working-vs-log token measurement, and persisted per-part context
// generation state (epoch, partBase, cliCompactions, group boilerplate metadata).
//
// Both model-backed (DSH LLM) parts and local CLI (ACP / Codex / Claude) parts
// are read and managed through this module so parts.js, memory.js, groups.js,
// channel.js, tools.js, and local-agents/ share one source of truth.
import { isContextWindowExceededError } from '@deepseek-ai/dsh-llm'
import { DEFAULT_WINDOW, linesFor } from './steward.js'
import { splitRef } from './text.js'
import { engineOf, isLocalAgentRoute } from './local-agents/engines.js'

const PREFIX_WARN_RATIO = 0.4
const DEFAULT_CACHE_MS = 0
const CATALOG_CACHE_TTL_MS = 5 * 60_000
const MIN_LEARNED_WINDOW = 1_024
const DSH_SYNTHETIC_PI_AI_WINDOW = 1_000_000

const RATE_UNIT_AFTER = /^\s*(?:tokens?\s+)?(?:per\s+(?:minute|second|hour|day|month)|\/\s*(?:min|minute|sec|second|s|m|h|hr|hour|day)\b|\b(?:tpm|rpm|tpd|rpd)\b)/i
const NON_TOKEN_UNIT_AFTER = /^\s*(?:\)?\s*(?:bytes?|octets?|kib|mib|gib|kb|mb|gb|tb|characters?|chars?|codepoints?|words?|lines?|messages?|images?|files?|requests?|ms|sec(?:ond)?s?|min(?:ute)?s?)\b|b\b)/i
const NON_TOKEN_UNIT_IN_MATCH = /\b(?:bytes?|octets?|kib|mib|gib|kb|mb|gb|tb|characters?|chars?)\b/i
const RATE_LIMIT_TEXT = /\b(?:rate[\s_-]*limit|tpm|rpm|tpd|rpd|quota)\b/i
const OUTPUT_LIMIT_TEXT = /\b(?:output|completion|max[_\s-]?output|max[_\s-]?completion|max_tokens)\b/i
const PROMPT_TOKEN_OVERFLOW = /\b(?:prompt|input)\s+(?:is\s+)?too\s+long\b|\btoo\s+many\s+(?:input|prompt|context)\s+tokens\b|\b(?:context|prompt|input)\s+token\s+limit\s+exceeded\b/i
const NON_CONTEXT_OVERFLOW = /\b(?:rate[\s_-]*limit|tokens?\s+per\s+(?:minute|second|hour|day)|tpm|rpm|tpd|rpd|quota|output\s+tokens?\s+limit|completion\s+tokens?\s+limit)\b/i
const BYTE_PAYLOAD_OVERFLOW = /(?:^|\b)(?:413(?:\s|:|$|\))|http\s*413\b|status(?:\s+code)?\s*413\b)|(?<![a-z0-9_])request_too_large(?![a-z0-9_])|\b(?:payload|request\s+entity|entity|request\s+body|body|content|upload)\s+(?:is\s+)?too\s+large\b|\bfailed\s+to\s+buffer\s+the\s+request\s+body\b|\b(?:body|payload|request|content)\s+size\b[^.\n;]{0,40}\b(?:exceed(?:s|ed)?|limit|too\s+large)\b|\b\d+(?:[.,]\d+)?\s*(?:bytes?|octets?|kib|mib|gib|kb|mb|gb|tb)\b/i

const CONTEXT_WINDOW_LIMIT_PATTERNS = [
  { regex: /(?:max(?:imum)?\s+)?context\s+(?:length|window|size)\s*(?:limit)?\s*(?:is|of|:|=|\()\s*([\d,]+)/gi, contextAnchored: true },
  { regex: /\btokens?\s*>\s*([\d,]+)\s*(?:max(?:imum)?|limit|tokens?)/gi, contextAnchored: false },
  { regex: /maximum\s+(?:number\s+of\s+)?(?:input\s+|prompt\s+|context\s+)?tokens?\s*(?:allowed|supported|permitted)?\s*(?:is|of|:|=|\()\s*([\d,]+)/gi, contextAnchored: false },
  { regex: /\bcontext(?:\s+tokens?)?\s+limit\s*(?:is|of|:|=|\()\s*([\d,]+)/gi, contextAnchored: true },
  { regex: /\b(?:(?:input|prompt)\s+)?tokens?\s+limit\s*(?:is|of|:|=|\()\s*([\d,]+)/gi, contextAnchored: false },
  { regex: /\b(?:input|prompt)\s+limit\s*(?:is|of|:|=|\()\s*([\d,]+)\s*\)?\s*tokens?\b/gi, contextAnchored: false },
  { regex: /\b(?:context|prompt|input|window)\b[^.\n;]{0,40}\blimit\s*(?:is|of|:|=)\s*([\d,]+)\s*tokens?\b/gi, contextAnchored: false },
]

const parsePositiveTokens = (raw) => {
  const value = Number(String(raw ?? '').replace(/,/g, ''))
  return Number.isInteger(value) && value >= MIN_LEARNED_WINDOW ? value : undefined
}

const clausePrefixBefore = (text, index) => {
  const start = Math.max(0, index - 40)
  const raw = text.slice(start, index)
  const breakAt = Math.max(raw.lastIndexOf('.'), raw.lastIndexOf(';'), raw.lastIndexOf('\n'))
  return breakAt >= 0 ? raw.slice(breakAt + 1) : raw
}

// Extracts an explicit maximum context-window token limit reported by an LLM
// provider inside an overflow error message (OpenAI, Anthropic, Gemini, vLLM,
// Ollama, OpenRouter, DeepSeek, etc.). Avoids matching HTTP status codes,
// byte/character payload limits, oversized input token counts, output/completion
// limits, and rate/TPM limits.
export function parseContextWindowLimit(message) {
  const text = String(message ?? '')
  if (text === '') return undefined
  for (const { regex, contextAnchored } of CONTEXT_WINDOW_LIMIT_PATTERNS) {
    regex.lastIndex = 0
    for (const match of text.matchAll(regex)) {
      const parsed = parsePositiveTokens(match[1])
      if (parsed === undefined) continue
      if (NON_TOKEN_UNIT_IN_MATCH.test(match[0])) continue
      const after = text.slice(match.index + match[0].length)
      if (RATE_UNIT_AFTER.test(after) || NON_TOKEN_UNIT_AFTER.test(after)) continue
      const span = `${clausePrefixBefore(text, match.index)}${match[0]}`
      if (RATE_LIMIT_TEXT.test(span)) continue
      if (!contextAnchored && OUTPUT_LIMIT_TEXT.test(span)) continue
      return parsed
    }
  }
  return undefined
}

// Distinguishes genuine token/context-window overflow evidence from HTTP
// byte-size payload rejections (including HTTP 413 / payload-too-large errors
// that DSH's pi-ai adapter maps to `CONTEXT_WINDOW_EXCEEDED`) and unrelated
// rate-limit or output-token errors.
export function isTokenContextOverflow(errorOrFailure) {
  if (errorOrFailure === undefined || errorOrFailure === null) return false
  let sawContextCode = false
  let sawByteOr413 = false
  let sawNonContext = false
  let sawParsedLimit = false
  let sawClassifierMatch = false
  let sawPromptOverflow = false
  let sawTokenPromptOverflow = false
  const inspectMessage = (msg) => {
    if (msg === '') return
    if (BYTE_PAYLOAD_OVERFLOW.test(msg)) sawByteOr413 = true
    if (NON_CONTEXT_OVERFLOW.test(msg)) {
      sawNonContext = true
      return
    }
    if (parseContextWindowLimit(msg) !== undefined) {
      sawParsedLimit = true
    } else if (isContextWindowExceededError(msg)) {
      sawClassifierMatch = true
      if (/\btokens?\b/i.test(msg)) sawTokenPromptOverflow = true
    } else if (PROMPT_TOKEN_OVERFLOW.test(msg)) {
      sawPromptOverflow = true
      if (/\btokens?\b/i.test(msg)) sawTokenPromptOverflow = true
    }
  }
  if (typeof errorOrFailure === 'string') {
    inspectMessage(errorOrFailure)
  } else {
    const seen = new Set()
    let current = errorOrFailure
    for (let depth = 0; current !== undefined && current !== null && depth < 8; depth += 1) {
      if (typeof current === 'object') {
        if (seen.has(current)) break
        seen.add(current)
      }
      const code = current?.code ?? current?.failure?.code
      if (code === 'CONTEXT_WINDOW_EXCEEDED') sawContextCode = true
      const status = current?.status ?? current?.statusCode ?? current?.failure?.status ?? current?.failure?.statusCode
      if (status === 413) sawByteOr413 = true
      const message = typeof current === 'string'
        ? current
        : String(current?.message ?? current?.failure?.message ?? '')
      inspectMessage(message)
      current = typeof current === 'object' ? (current.cause ?? current.failure?.cause) : undefined
    }
  }
  if (sawParsedLimit) return true
  if (sawByteOr413) return sawTokenPromptOverflow
  if (sawNonContext) return false
  if (sawClassifierMatch || sawPromptOverflow) return true
  return sawContextCode
}

function parseContextWindowLimitFromError(errorOrFailure, fallbackMessage) {
  const direct = parseContextWindowLimit(fallbackMessage)
  if (direct !== undefined) return direct
  if (errorOrFailure === undefined || errorOrFailure === null) return undefined
  if (typeof errorOrFailure === 'string') return parseContextWindowLimit(errorOrFailure)
  const seen = new Set()
  let current = errorOrFailure
  for (let depth = 0; current !== undefined && current !== null && depth < 8; depth += 1) {
    if (typeof current === 'object') {
      if (seen.has(current)) break
      seen.add(current)
    }
    const message = current?.message ?? current?.failure?.message ?? (typeof current === 'string' ? current : undefined)
    const parsed = parseContextWindowLimit(message)
    if (parsed !== undefined) return parsed
    current = typeof current === 'object' ? (current.cause ?? current.failure?.cause) : undefined
  }
  return undefined
}

export function capabilitiesForKind(kind) {
  const normalized = kind === 'codex' || kind === 'claude' || kind === 'acp' ? kind : 'model'
  const isLocal = normalized !== 'model'
  return {
    kind: normalized,
    isLocal,
    midTurnHook: !isLocal,
    compactionMode: !isLocal ? 'checkpoint' : normalized === 'acp' ? 'self' : 'command',
    selfCompacts: isLocal,
    canFork: !isLocal,
    canMoveToBackground: true,
    instructionChannel: normalized === 'codex' ? 'developer' : normalized === 'acp' ? 'prompt' : 'system',
    prunesToolResults: !isLocal,
    sessionCanBeLost: isLocal,
  }
}

export function install(rt) {
  if (rt.contextRuntime !== undefined) return rt.contextRuntime
  const { ctx, config = {}, state } = rt

  const fallbackStore = {}
  const store = () => {
    if (state === undefined) return fallbackStore
    if (state.contextParts === null || typeof state.contextParts !== 'object' || Array.isArray(state.contextParts)) {
      state.contextParts = {}
    }
    return state.contextParts
  }

  const readOnly = () => rt.readOnly?.() !== undefined
  const saveSoon = () => {
    if (readOnly()) return
    void rt.save?.().catch(() => {})
  }

  const windowCache = new Map()
  const catalogWindowCache = new Map()
  const learnedCeilings = new Map()
  const lastDeclared = new Map()
  const prefixWarned = new Set()
  let nextRouteGeneration = 1
  let globalRouteGeneration = 0
  let nonSettingsRouteGeneration = 0
  const providerRouteGeneration = new Map()
  const modelRouteGeneration = new Map()
  const providerSnapshots = new Map()
  const knownSettingsProviders = new Set()
  let deepseekSnapshot

  const modelRouteKey = (provider, model) => (
    typeof provider === 'string' && provider !== '' && typeof model === 'string' && model !== ''
      ? `${provider}/${model}`
      : undefined
  )

  const routeGenerationOf = (provider, model) => {
    const key = modelRouteKey(provider, model)
    const nonSettingsGen = typeof provider === 'string' && provider !== '' && knownSettingsProviders.has(provider)
      ? 0
      : nonSettingsRouteGeneration
    return Math.max(
      globalRouteGeneration,
      nonSettingsGen,
      typeof provider === 'string' && provider !== '' ? (providerRouteGeneration.get(provider) ?? 0) : 0,
      key !== undefined ? (modelRouteGeneration.get(key) ?? 0) : 0,
    )
  }

  const describeSettingsSections = () => {
    if (typeof ctx?.get !== 'function') return undefined
    try {
      const settings = ctx.get('settings')
      const described = typeof settings?.describe === 'function' ? settings.describe({ redactSecrets: true }) : undefined
      return Array.isArray(described) ? described : undefined
    } catch {
      return undefined
    }
  }

  const piAiSectionOf = (described = describeSettingsSections()) => (
    Array.isArray(described) ? described.find(section => section?.ns === 'llm-pi-ai') : undefined
  )

  const rawPiAiInheritedOf = () => {
    if (typeof ctx?.get !== 'function') return undefined
    try {
      const editor = ctx.get('configEditor')
      const rows = typeof editor?.configuration === 'function' ? editor.configuration() : undefined
      const row = Array.isArray(rows) ? rows.find(item => item?.entry?.options?.id === 'llm-pi-ai') : undefined
      return row?.inherited && typeof row.inherited === 'object' ? row.inherited : undefined
    } catch {
      return undefined
    }
  }

  const allowExplicitBaseDefaultWindow = (provider, baseProfile, rawInherited = rawPiAiInheritedOf()) => {
    if (!baseProfile || typeof baseProfile !== 'object') return false
    if (rawInherited !== undefined) {
      const rawBaseProfile = rawInherited.providers?.[provider]
      return rawBaseProfile !== null && typeof rawBaseProfile === 'object' && rawBaseProfile.defaultContextWindow !== undefined
    }
    return baseProfile.defaultContextWindow !== DSH_SYNTHETIC_PI_AI_WINDOW
  }

  const hasExplicitModelWindow = (profile, model, { allowDefaultWindow = true } = {}) => {
    if (!profile || typeof profile !== 'object') return false
    if (allowDefaultWindow && Number.isInteger(profile.defaultContextWindow) && profile.defaultContextWindow > 0) return true
    const override = profile.modelOverrides && typeof profile.modelOverrides === 'object' ? profile.modelOverrides[model] : undefined
    if (Number.isInteger(override?.contextWindow) && override.contextWindow > 0) return true
    if (Array.isArray(profile.models)) {
      const entry = profile.models.find(m => (typeof m === 'string' ? m : m?.id) === model)
      if (entry && typeof entry === 'object' && Number.isInteger(entry.contextWindow) && entry.contextWindow > 0) return true
    }
    return false
  }

  const stripProviderPrefix = (provider, id) => {
    if (typeof provider !== 'string' || provider === '' || typeof id !== 'string') return id
    const prefix = `${provider}/`
    return id.toLowerCase().startsWith(prefix.toLowerCase()) ? id.slice(prefix.length) : id
  }

  const hasCatalogModel = (byModel, provider, model) => {
    if (typeof model !== 'string' || model === '') return false
    if (byModel.has(model)) return true
    const stripped = stripProviderPrefix(provider, model)
    if (stripped !== model && byModel.has(stripped)) return true
    const targetLower = model.toLowerCase()
    const strippedLower = stripped.toLowerCase()
    for (const id of byModel.keys()) {
      const idLower = id.toLowerCase()
      if (idLower === targetLower || idLower === strippedLower) return true
      const idStrippedLower = stripProviderPrefix(provider, id).toLowerCase()
      if (idStrippedLower === targetLower || idStrippedLower === strippedLower) return true
    }
    return false
  }

  // DSH's `dsh-llm-pi-ai` fills `defaultContextWindow: 1_000_000` into every
  // profile and returns `{ context: { contextWindow: 1_000_000 } }` for custom
  // models that declare no capacity of their own. Detect that synthetic 1M so
  // undeclared custom models fall back to conservative `DEFAULT_WINDOW` (128k).
  // `settings.describe().base` is schema-validated by DSH (so it also carries
  // synthetic `defaultContextWindow: 1_000_000`); inspect `configEditor` raw
  // inherited config when available and otherwise ignore synthetic 1M on `base`.
  async function isSyntheticPiAiDefaultWindow(provider, model, declaredWindow) {
    if (declaredWindow !== DSH_SYNTHETIC_PI_AI_WINDOW) return false
    const section = piAiSectionOf()
    if (!section || (section.user === undefined && section.base === undefined)) return false
    const userProfile = section.user?.providers?.[provider]
    const baseProfile = section.base?.providers?.[provider]
    const valueProfile = section.value?.providers?.[provider]
    if (userProfile === undefined && baseProfile === undefined && valueProfile === undefined) return false
    if (hasExplicitModelWindow(userProfile, model)) return false
    const rawInherited = rawPiAiInheritedOf()
    const allowBaseDefault = allowExplicitBaseDefaultWindow(provider, baseProfile, rawInherited)
    if (hasExplicitModelWindow(baseProfile, model, { allowDefaultWindow: allowBaseDefault })) return false
    const rawBaseProfile = rawInherited?.providers?.[provider]
    if (hasExplicitModelWindow(rawBaseProfile, model)) return false
    let cfgEntry
    try {
      cfgEntry = ctx?.llm?.listConfigurableProviders?.()?.find(entry => entry?.provider === provider)
    } catch {}
    const isCustomRoute = cfgEntry?.declared === true
      || (cfgEntry === undefined && typeof (userProfile ?? baseProfile)?.api === 'string')
    if (isCustomRoute) return true
    if (cfgEntry?.declared === false && typeof ctx?.llm?.discoverModels === 'function') {
      const now = Date.now()
      let cached = catalogWindowCache.get(provider)
      if (cached !== undefined && now - cached.at >= CATALOG_CACHE_TTL_MS) {
        catalogWindowCache.delete(provider)
        cached = undefined
      }
      if (cached === undefined) {
        const byModel = new Map()
        try {
          const catalogModels = await ctx.llm.discoverModels('llm-pi-ai', { provider })
          if (Array.isArray(catalogModels)) {
            for (const entry of catalogModels) {
              if (typeof entry?.id === 'string' && Number.isInteger(entry?.contextWindow) && entry.contextWindow > 0) {
                byModel.set(entry.id, entry.contextWindow)
              }
            }
          }
        } catch {
          return false
        }
        if (byModel.size === 0) return false
        cached = { byModel, at: Date.now() }
        catalogWindowCache.set(provider, cached)
      }
      return !hasCatalogModel(cached.byModel, provider, model)
    }
    return false
  }

  const snapshotSettingsProviders = (described = describeSettingsSections(), rawInherited = rawPiAiInheritedOf()) => {
    if (!Array.isArray(described)) return { hasSettings: false, piAi: new Map(), deepseek: undefined }
    const piAi = new Map()
    const piAiSection = piAiSectionOf(described)
    if (piAiSection && typeof piAiSection === 'object') {
      const names = new Set([
        ...Object.keys(piAiSection.value?.providers ?? {}),
        ...Object.keys(piAiSection.user?.providers ?? {}),
        ...Object.keys(piAiSection.base?.providers ?? {}),
      ])
      for (const name of names) {
        piAi.set(name, JSON.stringify({
          value: piAiSection.value?.providers?.[name] ?? null,
          user: piAiSection.user?.providers?.[name] ?? null,
          base: piAiSection.base?.providers?.[name] ?? null,
          rawBaseDefaultWindow: rawInherited?.providers?.[name]?.defaultContextWindow ?? null,
        }))
      }
    }
    const dsSection = described.find(section => section?.ns === 'llm-deepseek')
    const deepseek = dsSection && typeof dsSection === 'object'
      ? JSON.stringify({
          value: dsSection.value ?? null,
          user: dsSection.user ?? null,
          base: dsSection.base ?? null,
        })
      : undefined
    return { hasSettings: true, piAi, deepseek }
  }

  const rememberSettingsSnapshot = (provider, described, rawInherited) => {
    if (typeof provider !== 'string' || provider === '') return
    const snap = snapshotSettingsProviders(described, rawInherited)
    if (!snap.hasSettings) return
    if (snap.piAi.has(provider)) {
      if (!providerSnapshots.has(provider)) providerSnapshots.set(provider, snap.piAi.get(provider))
      knownSettingsProviders.add(provider)
    } else if ((provider === 'deepseek' || provider === 'deepseek-official') && snap.deepseek !== undefined) {
      if (deepseekSnapshot === undefined) deepseekSnapshot = snap.deepseek
      knownSettingsProviders.add('deepseek')
      knownSettingsProviders.add('deepseek-official')
    }
  }

  const providerFingerprint = (provider, model, route, described = describeSettingsSections(), rawInherited = undefined) => {
    const parts = []
    if (typeof route?.baseURL === 'string' && route.baseURL !== '') parts.push(`route:${route.baseURL}`)
    if (Array.isArray(described)) {
      const piAiSection = piAiSectionOf(described)
      const piAi = piAiSection?.value?.providers?.[provider]
      const piAiUser = piAiSection?.user?.providers?.[provider]
      const piAiBase = piAiSection?.base?.providers?.[provider]
      if (piAi && typeof piAi === 'object') {
        const inherited = rawInherited !== undefined ? rawInherited : rawPiAiInheritedOf()
        const explicitBaseDefaultWindow = allowExplicitBaseDefaultWindow(provider, piAiBase, inherited)
          ? (piAiBase?.defaultContextWindow ?? null)
          : null
        const entry = Array.isArray(piAi.models) ? piAi.models.find(m => (typeof m === 'string' ? m : m?.id) === model) : undefined
        const override = piAi.modelOverrides && typeof piAi.modelOverrides === 'object' ? piAi.modelOverrides[model] : undefined
        const userEntry = Array.isArray(piAiUser?.models) ? piAiUser.models.find(m => (typeof m === 'string' ? m : m?.id) === model) : undefined
        parts.push(`pi-ai:${JSON.stringify({
          baseURL: piAi.baseURL ?? null,
          api: piAi.api ?? null,
          defaultContextWindow: piAi.defaultContextWindow ?? null,
          userDefaultContextWindow: piAiUser?.defaultContextWindow ?? explicitBaseDefaultWindow ?? null,
          entry: entry ?? null,
          userEntry: userEntry ?? null,
          override: override ?? null,
        })}`)
      }
      if (provider === 'deepseek' || provider === 'deepseek-official') {
        const ds = described.find(section => section?.ns === 'llm-deepseek')?.value
        if (ds && typeof ds === 'object') {
          const entry = Array.isArray(ds.models) ? ds.models.find(m => (typeof m === 'string' ? m : m?.id) === model) : undefined
          parts.push(`deepseek:${JSON.stringify({
            baseURL: ds.baseURL ?? null,
            defaultContextWindow: ds.defaultContextWindow ?? null,
            entry: entry ?? null,
          })}`)
        }
      }
    }
    return parts.join('|')
  }

  function routeGeneration(route) {
    return routeGenerationOf(route?.provider, route?.model)
  }

  function captureRouteEpoch(route) {
    if (!route?.provider || !route?.model) return undefined
    const described = describeSettingsSections()
    const rawInherited = rawPiAiInheritedOf()
    rememberSettingsSnapshot(route.provider, described, rawInherited)
    return {
      generation: routeGenerationOf(route.provider, route.model),
      fingerprint: providerFingerprint(route.provider, route.model, route, described, rawInherited),
    }
  }

  function learnedCeilingOf(provider, model, { route, declared } = {}) {
    const key = modelRouteKey(provider, model)
    if (key === undefined) return undefined
    const entry = learnedCeilings.get(key)
    if (entry === undefined) return undefined
    const fingerprint = providerFingerprint(provider, model, route)
    if (entry.fingerprint !== fingerprint) {
      learnedCeilings.delete(key)
      return undefined
    }
    if (declared !== undefined) {
      if (entry.declared === undefined) {
        entry.declared = declared
      } else if (entry.declared !== declared) {
        learnedCeilings.delete(key)
        return undefined
      }
    }
    return entry.window
  }

  // Learns or tightens a per-`provider/model` runtime ceiling after genuine
  // token/context-window overflow: prefers an explicit context limit parsed
  // from the error message (even on HTTP 413), and only falls back to 90% of
  // `lastInputTokens` when the failure carries genuine token-context overflow
  // evidence on a non-local route AND either the route has no known capacity
  // (`currentWindowSource === 'default'`) or the overflow occurred prematurely
  // below the route's known hard line (never for bare HTTP 413 / byte-size
  // payload rejections, local CLI DSH-log heuristics, stale in-flight requests
  // whose provider/config generation has moved on, or expected overflows at/past
  // a known hard line that would falsely shrink a healthy window).
  function learnWindowCeiling(route, { error, code, status, message, lastInputTokens, currentHard, currentWindowSource, routeEpoch, expectedGeneration, expectedFingerprint } = {}) {
    const key = modelRouteKey(route?.provider, route?.model)
    if (key === undefined) return undefined
    rememberSettingsSnapshot(route.provider)
    const currentGeneration = routeGenerationOf(route.provider, route.model)
    const fingerprint = providerFingerprint(route.provider, route.model, route)
    const wantGeneration = expectedGeneration ?? routeEpoch?.generation
    if (wantGeneration !== undefined && wantGeneration !== currentGeneration) return undefined
    const wantFingerprint = expectedFingerprint ?? routeEpoch?.fingerprint
    if (wantFingerprint !== undefined && wantFingerprint !== fingerprint) return undefined
    const parsed = parseContextWindowLimitFromError(error, message)
    const failureSignal = error !== undefined && error !== null
      ? { code, status, message, cause: error }
      : { code, status, message }
    const genuineOverflow = parsed !== undefined || isTokenContextOverflow(failureSignal)
    if (!genuineOverflow) return undefined
    const localRoute = isLocalProvider(route.provider)
    const knownHardEnforced = currentWindowSource !== 'default' && Number.isFinite(currentHard) && currentHard > 0
    const belowKnownHard = !knownHardEnforced || lastInputTokens < currentHard
    const estimated = parsed === undefined && !localRoute && Number.isFinite(lastInputTokens) && lastInputTokens > 0 && belowKnownHard
      ? Math.max(MIN_LEARNED_WINDOW, Math.floor(lastInputTokens * 0.9))
      : undefined
    const candidate = parsed ?? estimated
    if (candidate === undefined) return undefined
    const declared = lastDeclared.get(key)
    const existing = learnedCeilings.get(key)
    const previous = existing !== undefined && existing.fingerprint === fingerprint ? existing.window : undefined
    const next = previous !== undefined ? Math.min(previous, candidate) : candidate
    learnedCeilings.set(key, {
      window: next,
      source: parsed !== undefined ? 'learned-limit' : 'learned-overflow',
      at: Date.now(),
      fingerprint,
      declared,
    })
    return next
  }

  function clearLearnedCeiling(provider, model) {
    const gen = nextRouteGeneration
    nextRouteGeneration += 1
    if (provider === undefined && model === undefined) {
      globalRouteGeneration = gen
      learnedCeilings.clear()
      lastDeclared.clear()
      providerSnapshots.clear()
      deepseekSnapshot = undefined
      return
    }
    if (typeof provider === 'string' && provider !== '' && model === undefined) {
      providerRouteGeneration.set(provider, gen)
      providerSnapshots.delete(provider)
      if (provider === 'deepseek' || provider === 'deepseek-official') deepseekSnapshot = undefined
      const prefix = `${provider}/`
      for (const key of learnedCeilings.keys()) {
        if (key.startsWith(prefix)) learnedCeilings.delete(key)
      }
      for (const key of lastDeclared.keys()) {
        if (key.startsWith(prefix)) lastDeclared.delete(key)
      }
      return
    }
    const key = modelRouteKey(provider, model)
    if (key !== undefined) {
      modelRouteGeneration.set(key, gen)
      learnedCeilings.delete(key)
      lastDeclared.delete(key)
    }
  }

  // Selective invalidation on shared namespace (`llm-pi-ai`, `llm-deepseek`) and
  // adapter-topology updates: preserves learned ceilings for unchanged providers
  // while clearing and bumping route generations for modified/removed providers
  // and any non-settings adapters.
  function reconcileLearnedCeilings({ namespace, adaptersUpdated = false } = {}) {
    const snap = snapshotSettingsProviders()
    if (!snap.hasSettings) {
      clearLearnedCeiling()
      return
    }
    if (namespace === undefined || namespace === 'llm-pi-ai' || adaptersUpdated) {
      const piAiNames = new Set([...providerSnapshots.keys(), ...snap.piAi.keys()])
      for (const provider of piAiNames) {
        const prev = providerSnapshots.get(provider)
        const curr = snap.piAi.get(provider)
        if (curr === undefined) {
          if (prev !== undefined) {
            clearLearnedCeiling(provider)
            providerSnapshots.delete(provider)
            knownSettingsProviders.delete(provider)
          }
        } else {
          if (prev !== undefined && prev !== curr) clearLearnedCeiling(provider)
          providerSnapshots.set(provider, curr)
          knownSettingsProviders.add(provider)
        }
      }
    }
    if (namespace === undefined || namespace === 'llm-deepseek' || adaptersUpdated) {
      const currDs = snap.deepseek
      if (deepseekSnapshot !== undefined && deepseekSnapshot !== currDs) {
        clearLearnedCeiling('deepseek')
        clearLearnedCeiling('deepseek-official')
      }
      deepseekSnapshot = currDs
      if (currDs !== undefined) {
        knownSettingsProviders.add('deepseek')
        knownSettingsProviders.add('deepseek-official')
      } else {
        knownSettingsProviders.delete('deepseek')
        knownSettingsProviders.delete('deepseek-official')
      }
    }
    let activeProviders
    if (adaptersUpdated && typeof ctx?.llm?.listProviders === 'function') {
      try {
        const listed = ctx.llm.listProviders()
        if (Array.isArray(listed) && listed.length > 0) {
          activeProviders = new Set(listed.map(item => item?.id).filter(Boolean))
        }
      } catch {}
    }
    for (const [key, entry] of learnedCeilings.entries()) {
      const slash = key.indexOf('/')
      if (slash <= 0) continue
      const provider = key.slice(0, slash)
      const model = key.slice(slash + 1)
      if (activeProviders !== undefined && !activeProviders.has(provider)) {
        clearLearnedCeiling(provider)
        continue
      }
      const fp = providerFingerprint(provider, model)
      if (entry.fingerprint !== fp) {
        clearLearnedCeiling(provider, model)
        continue
      }
      if (entry.fingerprint === '' && (adaptersUpdated || (namespace !== 'llm-pi-ai' && namespace !== 'llm-deepseek'))) {
        clearLearnedCeiling(provider, model)
      }
    }
    if (adaptersUpdated || namespace === undefined || (namespace !== 'llm-pi-ai' && namespace !== 'llm-deepseek')) {
      nonSettingsRouteGeneration = nextRouteGeneration
      nextRouteGeneration += 1
    }
  }

  const sessionIdOf = (target) => {
    if (typeof target === 'string') return target || undefined
    if (target === null || target === undefined) return undefined
    if (typeof target.sessionId === 'string' && target.sessionId !== '') return target.sessionId
    if (typeof target.session?.id === 'string' && target.session.id !== '') return target.session.id
    if (typeof target.id === 'string' && target.id !== '') return target.id
    return undefined
  }

  const routeFromSession = (session) => {
    const cfg = session?.requestHeader?.()?.config
    return cfg?.provider ? cfg : undefined
  }

  const providerOf = (target, explicitRoute) => {
    if (explicitRoute?.provider) return explicitRoute.provider
    if (target !== null && typeof target === 'object') {
      if (typeof target.provider === 'string' && target.provider !== '') return target.provider
      const fromHeader = target.session?.requestHeader?.()?.config?.provider ?? target.requestHeader?.()?.config?.provider
      if (typeof fromHeader === 'string' && fromHeader !== '') return fromHeader
      if (target.route?.provider) return target.route.provider
      if (target.bot !== undefined) {
        const ref = target.bot.model ?? target.bot.appliedModel
        const parsed = splitRef(ref)
        if (parsed?.provider) return parsed.provider
      }
    }
    const sid = sessionIdOf(target)
    if (sid !== undefined) {
      const bot = rt.botOf?.(rt.selfOf?.(sid))
      const ref = bot?.model ?? bot?.appliedModel
      const parsed = splitRef(ref)
      if (parsed?.provider) return parsed.provider
    }
    return undefined
  }

  const isLocalProvider = (provider) => {
    if (typeof provider !== 'string' || provider === '') return false
    return rt.isLocalAgentRoute?.(provider) === true || isLocalAgentRoute(provider)
  }

  function capabilitiesFor(target, route) {
    const provider = providerOf(target, route)
    if (provider !== undefined && isLocalProvider(provider)) {
      const spec = engineOf(provider, state?.localAgents?.custom)
      const base = capabilitiesForKind(spec?.kind ?? 'acp')
      return { ...base, canFork: rt.localAgentSupportsFork?.(provider) === true }
    }
    if (provider === undefined) {
      const sid = sessionIdOf(target)
      if (sid !== undefined && rt.isLocalAgentSession?.(sid) === true) {
        const bot = rt.botOf?.(rt.selfOf?.(sid))
        const ref = rt.localAgentOf?.(bot) ?? bot?.model ?? bot?.appliedModel
        const parsed = splitRef(ref)
        const spec = parsed?.provider ? engineOf(parsed.provider, state?.localAgents?.custom) : undefined
        const base = capabilitiesForKind(spec?.kind ?? 'acp')
        return { ...base, canFork: parsed?.provider ? rt.localAgentSupportsFork?.(parsed.provider) === true : false }
      }
    }
    return capabilitiesForKind('model')
  }

  const isLocal = (target, route) => capabilitiesFor(target, route).isLocal

  async function resolveRoute(target, explicitRoute) {
    if (explicitRoute?.provider && explicitRoute?.model) return explicitRoute
    if (target !== null && typeof target === 'object') {
      const fromSession = routeFromSession(target.session ?? target)
      if (fromSession?.provider && fromSession?.model) return fromSession
      if (target.route?.provider && target.route?.model) return target.route
      if (target.bot !== undefined) {
        const desired = await rt.desiredModel?.(target.bot).catch(() => undefined)
        const parsed = splitRef(desired ?? target.bot.model ?? target.bot.appliedModel)
        if (parsed?.provider && parsed?.model) return parsed
      }
    }
    const sid = sessionIdOf(target)
    if (sid !== undefined) {
      const bot = rt.botOf?.(rt.selfOf?.(sid))
      if (bot !== undefined) {
        const desired = await rt.desiredModel?.(bot).catch(() => undefined)
        const parsed = splitRef(desired ?? bot.model ?? bot.appliedModel)
        if (parsed?.provider && parsed?.model) return parsed
      }
    }
    return undefined
  }

  async function resolveModelInfoCached(provider, model, { cacheMs = DEFAULT_CACHE_MS } = {}) {
    if (typeof ctx?.llm?.resolveModelInfo !== 'function') return undefined
    const key = `${provider}/${model}`
    if (cacheMs > 0) {
      const hit = windowCache.get(key)
      if (hit !== undefined && Date.now() - hit.at < cacheMs) return hit.info
    }
    const info = await ctx.llm.resolveModelInfo(provider, model).catch(() => undefined)
    if (cacheMs > 0) windowCache.set(key, { at: Date.now(), info })
    return info
  }

  // Canonical window resolution across parts.js, memory.js, and channel.js.
  // Explicitly distinguishes CLI-reported windows, model-declared windows,
  // learned overflow ceilings, explicit config overrides, and unknown windows
  // (source: 'default'), without ever letting a stale local CLI context
  // override a served API model route.
  async function resolveWindow(target, { route: explicitRoute, info: explicitInfo, cacheMs = DEFAULT_CACHE_MS } = {}) {
    const sid = sessionIdOf(target)
    const route = await resolveRoute(target, explicitRoute)
    if (!route?.provider || !route?.model) return undefined
    const key = modelRouteKey(route.provider, route.model)
    const applyLearned = (resolved, observedDeclared) => {
      if (key !== undefined && observedDeclared !== undefined) lastDeclared.set(key, observedDeclared)
      const ceiling = learnedCeilingOf(route.provider, route.model, { route, declared: observedDeclared })
      if (ceiling !== undefined && (resolved.window === undefined || ceiling < resolved.window)) {
        return { ...resolved, window: ceiling, source: 'learned' }
      }
      return resolved
    }
    const configuredWindow = Number.isInteger(config.contextWindow) && config.contextWindow > 0 ? config.contextWindow : undefined
    const local = isLocalProvider(route.provider)
    if (local) {
      const localContext = sid === undefined ? undefined : rt.localAgentContext?.(sid)
      const reported = Number.isFinite(localContext?.size) && localContext.size > 0 ? localContext.size : undefined
      if (reported !== undefined) {
        return { window: reported, reserve: 0, source: 'cli-reported', reported: true, localContext }
      }
      const info = explicitInfo ?? await resolveModelInfoCached(route.provider, route.model, { cacheMs })
      const declared = info?.context?.contextWindow
      const validDeclared = Number.isInteger(declared) && declared > 0 ? declared : null
      if (validDeclared !== null) {
        return applyLearned({ window: validDeclared, reserve: 0, source: 'model-declared', reported: false, localContext }, validDeclared)
      }
      if (configuredWindow !== undefined) {
        return applyLearned({ window: configuredWindow, reserve: 0, source: 'config', reported: false, localContext }, validDeclared)
      }
      return applyLearned({ window: DEFAULT_WINDOW, reserve: 0, source: 'default', reported: false, localContext }, validDeclared)
    }
    const info = explicitInfo ?? await resolveModelInfoCached(route.provider, route.model, { cacheMs })
    const declared = info?.context?.contextWindow
    const rawDeclared = Number.isInteger(declared) && declared > 0 ? declared : null
    const validDeclared = rawDeclared !== null && await isSyntheticPiAiDefaultWindow(route.provider, route.model, rawDeclared)
      ? null
      : rawDeclared
    const reserve = route.maxTokens ?? info?.defaultMaxTokens
    const validReserve = Number.isInteger(reserve) && reserve > 0 ? reserve : 0
    if (validDeclared !== null) {
      return applyLearned({ window: validDeclared, reserve: validReserve, source: 'model-declared', reported: false }, validDeclared)
    }
    if (configuredWindow !== undefined) {
      return applyLearned({ window: configuredWindow, reserve: validReserve, source: 'config', reported: false }, validDeclared)
    }
    return applyLearned({ window: DEFAULT_WINDOW, reserve: validReserve, source: 'default', reported: false }, validDeclared)
  }

  async function linesForSession(session, { route, info, checkRatio = config.checkRatio, checkTokens = config.checkTokens, cacheMs = DEFAULT_CACHE_MS } = {}) {
    const resolved = await resolveWindow(session, { route, info, cacheMs })
    if (resolved === undefined) return undefined
    const lines = linesFor({
      window: resolved.window,
      reserve: resolved.reserve,
      checkRatio,
      checkTokens,
    })
    return { ...lines, source: resolved.source, reported: resolved.reported, localContext: resolved.localContext }
  }

  // Separates working-context tokens (what the active model/CLI actually holds)
  // from DSH persistent log tokens (what read_own_chat archives).
  function measure(session, { logTokens, route } = {}) {
    const sid = sessionIdOf(session)
    const caps = capabilitiesFor(session, route)
    const log = logTokens !== undefined ? logTokens : (session && typeof session === 'object' ? rt.sessionTokens?.(session) : undefined)
    if (caps.isLocal) {
      const localContext = sid === undefined ? undefined : rt.localAgentContext?.(sid)
      return {
        kind: caps.kind,
        isLocal: true,
        workingTokens: localContext?.used,
        logTokens: log,
        stale: localContext?.stale === true,
        reportedWindow: localContext?.size,
        compactions: localContext?.compactions ?? 0,
        epoch: epochOf(sid),
      }
    }
    return {
      kind: 'model',
      isLocal: false,
      workingTokens: log,
      logTokens: log,
      stale: false,
      reportedWindow: undefined,
      compactions: undefined,
      epoch: epochOf(sid),
    }
  }

  function checkPrefixShare(sessionId, { prefixTokens, usable } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    if (!Number.isFinite(prefixTokens) || prefixTokens <= 0 || !Number.isFinite(usable) || usable <= 0) return undefined
    const share = prefixTokens / usable
    if (share >= PREFIX_WARN_RATIO && !prefixWarned.has(sessionId)) {
      prefixWarned.add(sessionId)
      rt.warn?.(
        'ds-bot: fixed prefix for %s uses %d%% of the usable context window (%d / %d tokens)',
        sessionId,
        Math.round(share * 100),
        Math.round(prefixTokens),
        Math.round(usable),
      )
    }
    return share
  }

  // ---------------------------------------------------------------------------
  // Persisted per-part context generation state (`state.contextParts`).

  const entryOf = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const table = store()
    return Object.hasOwn(table, sessionId) ? table[sessionId] : undefined
  }

  const ensureEntry = (sessionId) => {
    const table = store()
    if (!Object.hasOwn(table, sessionId) || table[sessionId] === null || typeof table[sessionId] !== 'object') {
      table[sessionId] = { epoch: 0 }
    }
    return table[sessionId]
  }

  const epochOf = (sessionId) => {
    const raw = entryOf(sessionId)?.epoch
    return Number.isInteger(raw) && raw >= 0 ? raw : 0
  }

  function bumpEpoch(sessionId, reason) {
    if (typeof sessionId !== 'string' || sessionId === '') return 0
    const entry = ensureEntry(sessionId)
    const next = (Number.isInteger(entry.epoch) && entry.epoch >= 0 ? entry.epoch : 0) + 1
    entry.epoch = next
    if (typeof reason === 'string' && reason !== '') entry.lastBumpReason = reason
    delete entry.groupMeta
    saveSoon()
    return next
  }

  const partBaseOf = (sessionId) => {
    const raw = entryOf(sessionId)?.partBase
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined
  }

  function setPartBase(sessionId, value) {
    if (typeof sessionId !== 'string' || sessionId === '' || !Number.isFinite(value)) return
    const entry = ensureEntry(sessionId)
    if (entry.partBase === value) return
    entry.partBase = value
    saveSoon()
  }

  function lowerPartBase(sessionId, tokens) {
    if (!Number.isFinite(tokens)) return
    const current = partBaseOf(sessionId)
    if (current !== undefined && tokens < current) setPartBase(sessionId, tokens)
  }

  const cliCompactionsOf = (sessionId) => {
    const raw = entryOf(sessionId)?.cliCompactions
    return Number.isInteger(raw) && raw >= 0 ? raw : 0
  }

  function setCliCompactions(sessionId, count) {
    if (typeof sessionId !== 'string' || sessionId === '' || !Number.isInteger(count) || count < 0) return
    if (cliCompactionsOf(sessionId) === count) return
    const entry = ensureEntry(sessionId)
    entry.cliCompactions = count
    saveSoon()
  }

  const groupMetaOf = (sessionId) => {
    const meta = entryOf(sessionId)?.groupMeta
    return meta && typeof meta === 'object' ? meta : undefined
  }

  function setGroupMeta(sessionId, meta, { persist = true } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '' || !meta || typeof meta !== 'object') return
    const entry = ensureEntry(sessionId)
    entry.groupMeta = meta
    if (persist) saveSoon()
  }

  const deferredPruneOf = (sessionId) => entryOf(sessionId)?.deferredPrune === true

  function setDeferredPrune(sessionId, flag) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const next = flag === true
    if (deferredPruneOf(sessionId) === next) return
    if (next) {
      ensureEntry(sessionId).deferredPrune = true
    } else {
      const entry = entryOf(sessionId)
      if (entry !== undefined) delete entry.deferredPrune
    }
    saveSoon()
  }

  function forget(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    prefixWarned.delete(sessionId)
    const table = store()
    if (Object.hasOwn(table, sessionId)) {
      delete table[sessionId]
      saveSoon()
    }
  }

  function prune(liveIds) {
    if (!(liveIds instanceof Set)) return 0
    const table = store()
    let removed = 0
    for (const sid of Object.keys(table)) {
      if (!liveIds.has(sid)) {
        delete table[sid]
        prefixWarned.delete(sid)
        removed += 1
      }
    }
    if (removed > 0) saveSoon()
    return removed
  }

  function clearWindowCache() {
    windowCache.clear()
    catalogWindowCache.clear()
  }

  const contextRuntime = {
    capabilitiesFor,
    capabilitiesForKind,
    isLocal,
    resolveWindow,
    linesForSession,
    routeGeneration,
    captureRouteEpoch,
    learnedCeilingOf,
    learnWindowCeiling,
    clearLearnedCeiling,
    reconcileLearnedCeilings,
    measure,
    checkPrefixShare,
    epochOf,
    bumpEpoch,
    partBaseOf,
    setPartBase,
    lowerPartBase,
    cliCompactionsOf,
    setCliCompactions,
    groupMetaOf,
    setGroupMeta,
    deferredPruneOf,
    setDeferredPrune,
    forget,
    prune,
    clearWindowCache,
  }

  rt.contextRuntime = contextRuntime
  return contextRuntime
}
