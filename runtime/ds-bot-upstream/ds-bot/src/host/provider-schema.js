// Reads a provider's editable shape from the serialized settings schema DSH describes:
// the protocols a route may name, the reasoning levels a model may declare, and the
// retry policy's modes, codes and defaults. Each read falls back to what the current
// adapters publish, so an older DSH (or one without a schema) still gets a usable page.

export const PROTOCOLS = ['openai-completions', 'openai-responses', 'anthropic-messages']
export const COMPACTION_HEADROOM_TOKENS = 65_536
export const COMPACTION_THRESHOLD_RATIO = 0.8
export const COMPACTION_RETAIN_RATIO = 0.16
export const DSH_PI_AI_DEFAULT_CONTEXT_WINDOW = 1_000_000
const MIN_DEFAULT_HEADROOM_WINDOW = 78_020

// Matches DSH compaction-basic defaults (65,536 headroom, 0.8 threshold, 0.16 retain);
// small windows below 78,020 cannot satisfy the 65k headroom even at zero reserve, so only
// require maxTokens < contextWindow there to preserve small-window configs.
export function maxTokensFitsWindow(contextWindow, maxTokens) {
  if (!Number.isInteger(maxTokens) || maxTokens <= 0) return false
  const W = Number.isInteger(contextWindow) && contextWindow > 0 ? contextWindow : DSH_PI_AI_DEFAULT_CONTEXT_WINDOW
  if (maxTokens >= W) return false
  if (W < MIN_DEFAULT_HEADROOM_WINDOW) return true
  const M = W - maxTokens
  const P = M - COMPACTION_HEADROOM_TOKENS
  if (P <= 0) return false
  const threshold = Math.floor(Math.min(W * COMPACTION_THRESHOLD_RATIO, P))
  const retain = Math.floor(M * COMPACTION_RETAIN_RATIO)
  return retain < threshold
}

export function sanitizeMaxTokens(contextWindow, maxTokens) {
  return maxTokensFitsWindow(contextWindow, maxTokens) ? maxTokens : undefined
}
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
export const RETRY_FALLBACK = {
  modes: ['normal', 'always'],
  codes: ['EMPTY_RESPONSE', 'INVALID_TOOL_ARGUMENTS', 'MALFORMED_RESPONSE', 'QUOTA', 'RATE_LIMIT', 'SERVER', 'STREAM_CLOSED', 'TIMEOUT', 'TRANSPORT'],
  defaults: {
    mode: 'normal',
    maxRetries: 5,
    retryableCodes: ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'],
    initialDelayMs: 500,
    maxDelayMs: 10000,
    jitterRatio: 0.1,
  },
}

export function schemaOf(section) {
  const schema = section?.schema
  const refs = schema?.refs
  const at = node => (typeof node === 'number' || typeof node === 'string' ? refs?.[String(node)] : node)
  const root = at(schema?.uid ?? schema)
  const child = (raw, key) => {
    const node = at(raw)
    if (node === undefined || node === null) return undefined
    if (node.type === 'object') return at(node.dict?.[key])
    if (node.type === 'dict') return at(node.inner)
    if (node.type === 'union') {
      for (const item of node.list ?? []) {
        const found = child(item, key)
        if (found !== undefined) return found
      }
    }
    return undefined
  }
  const nodeAt = path => path.reduce((node, key) => (node === undefined ? undefined : child(node, key)), root)
  const consts = raw => (at(raw)?.list ?? []).map(at).filter(node => node?.type === 'const' && typeof node.value === 'string').map(node => node.value)
  return { at, root, nodeAt, consts }
}

export function protocolsOf(section) {
  const found = schemaOf(section).consts(schemaOf(section).nodeAt(['providers', '_', 'api']))
  return found.length > 0 ? found : PROTOCOLS
}

// The level keys a hand-declared model's `reasoningEfforts` dict accepts, in escalation order.
export function reasoningLevelsOf(section) {
  const walk = schemaOf(section)
  const efforts = walk.nodeAt(['providers', '_', 'models'])
  const item = walk.at(walk.at(efforts)?.inner)
  const union = walk.at(item?.dict?.reasoningEfforts)
  const dict = (union?.list ?? []).map(walk.at).find(node => node?.type === 'dict')
  const keys = walk.consts(dict?.sKey)
  if (keys.length === 0) return THINKING_LEVELS
  return [...THINKING_LEVELS.filter(level => keys.includes(level)), ...keys.filter(level => !THINKING_LEVELS.includes(level))]
}

// DSH 0.3.0 accepts `xhigh` on Gemini (`google-generative-ai`) routes alongside the new
// pi-ai compat switches (`promptCacheKeyMode` / `supportsMessageThreads`); 0.2.2 accepts
// only minimal..high. Detect from the live pi-ai schema so both versions stay exact.
export function geminiLevelsOf(section) {
  const walk = schemaOf(section)
  const item = walk.at(walk.at(walk.nodeAt(['providers', '_', 'models']))?.inner)
  const compat = walk.at(item?.dict?.compat)
  const supportsXhigh = compat?.dict?.promptCacheKeyMode !== undefined || compat?.dict?.supportsMessageThreads !== undefined
  return supportsXhigh ? ['minimal', 'low', 'medium', 'high', 'xhigh'] : ['minimal', 'low', 'medium', 'high']
}

// The modes, the failure codes a transient policy may name, and the defaults an empty
// field keeps, from the `retryPolicy` node at `path`.
export function retryShapeOf(section, path) {
  const walk = schemaOf(section)
  const union = walk.nodeAt(path)
  if (union === undefined) return section?.schema === undefined ? RETRY_FALLBACK : undefined
  const variants = (union.list ?? []).map(walk.at).filter(node => node?.type === 'object')
  const modeOf = node => walk.at(node.dict?.mode)?.value
  const normal = variants.find(node => modeOf(node) === 'normal')
  const modes = variants.map(modeOf).filter(mode => typeof mode === 'string')
  const number = (node, fallback) => {
    const value = walk.at(node)?.meta?.default
    return typeof value === 'number' ? value : fallback
  }
  const codesNode = walk.at(normal?.dict?.retryableCodes)
  const codes = walk.consts(codesNode?.inner)
  const backoff = walk.at(normal?.dict?.backoff ?? variants[0]?.dict?.backoff)
  const fallback = RETRY_FALLBACK.defaults
  return {
    modes: modes.length > 0 ? modes : RETRY_FALLBACK.modes,
    codes: codes.length > 0 ? codes : RETRY_FALLBACK.codes,
    defaults: {
      mode: modes[0] ?? fallback.mode,
      maxRetries: number(normal?.dict?.maxRetries, fallback.maxRetries),
      retryableCodes: Array.isArray(codesNode?.meta?.default) ? [...codesNode.meta.default] : fallback.retryableCodes,
      initialDelayMs: number(backoff?.dict?.initialDelayMs, fallback.initialDelayMs),
      maxDelayMs: number(backoff?.dict?.maxDelayMs, fallback.maxDelayMs),
      jitterRatio: number(backoff?.dict?.jitterRatio, fallback.jitterRatio),
    },
  }
}

// The default a section's schema gives one field, such as DeepSeek's model catalog.
export function schemaDefault(section, path) {
  return schemaOf(section).nodeAt(path)?.meta?.default
}
