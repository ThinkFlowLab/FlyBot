// Reads a provider's editable shape from the serialized settings schema DSH describes:
// the protocols a route may name, the reasoning levels a model may declare, and the
// retry policy's modes, codes and defaults. Each read falls back to what the current
// adapters publish, so an older DSH (or one without a schema) still gets a usable page.

export const PROTOCOLS = ['openai-completions', 'openai-responses', 'anthropic-messages']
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
