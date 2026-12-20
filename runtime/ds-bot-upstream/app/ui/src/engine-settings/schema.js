import { language, t } from '../../../../ds-bot/src/client/i18n.js'
import { LayersIcon, SlidersIcon, TerminalIcon } from '../../../../ds-bot/src/client/icons.js'
import { toTraditional } from '../../../../ds-bot/src/client/locales/zh-tw.js'
import { isBlockedEngineBundle } from '../../../../ds-bot/src/shared/engine-bundles.js'

export function safeExternalUrl(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null
  } catch {
    return null
  }
}

const SAFE_PLUGIN_ICON_URI = /^data:image\/(svg\+xml|png|webp);base64,/i

export const safePluginIconUri = (value) => (typeof value === 'string' && SAFE_PLUGIN_ICON_URI.test(value.trim()) ? value.trim() : null)

const ENGINE_NAMESPACE_META = {
  'agent-loop': { titleKey: 'Agent loop', order: 10 },
  'web-search-deepseek': { titleKey: 'Web search', order: 20 },
  'web-deepseek-api': { titleKey: 'Web search API', order: 21 },
  web: { titleKey: 'Web', order: 22 },
  'bash-sandbox': { titleKey: 'Bash', order: 30 },
  'bash-local': { titleKey: 'Bash', order: 30 },
  'pwsh-sandbox': { titleKey: 'PowerShell', order: 31 },
  'pwsh-local': { titleKey: 'PowerShell', order: 31 },
}

export const DEDICATED_NAMESPACES = new Set([
  'agent-default-model',
  'agent-preset-registry',
  'permission',
  'session-log-deepseek',
  'ds-bot',
  'ui-settings',
  'ui-chat',
  'web',
  'web-deepseek-api',
  'web-search-deepseek',
])

export const WEB_SEARCH_NAMESPACES = ['web-search-deepseek', 'web-deepseek-api', 'web']

export const CREDENTIAL_REF_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

const BANNED_NAMESPACES = new Set([
  'subagent',
  'subagent-model-selection-settings',
])

export const EXTENSION_BUNDLES = [
  '@deepseek-ai/dsh-experimental-voice-input-bundle',
  '@deepseek-ai/dsh-experimental-auto-review',
]

export const MORE_BUNDLES = [
  '@deepseek-ai/dsh-cua-bundle',
  '@deepseek-ai/dsh-experimental-session-search',
  '@deepseek-ai/dsh-experimental-session-titles-bundle',
  '@deepseek-ai/dsh-experimental-badge-skill-bundle',
]

export const MORE_BUNDLE_SET = new Set(MORE_BUNDLES)

export const EXPERIMENTAL_BUNDLES = new Set([
  '@deepseek-ai/dsh-cua-bundle',
  '@deepseek-ai/dsh-experimental-voice-input-bundle',
  '@deepseek-ai/dsh-experimental-auto-review',
  '@deepseek-ai/dsh-experimental-session-search',
  '@deepseek-ai/dsh-experimental-session-titles-bundle',
  '@deepseek-ai/dsh-experimental-badge-skill-bundle',
])

const BUILTIN_CONFIG_GROUPS = [
  {
    id: 'shell',
    titleKey: 'Shell',
    icon: TerminalIcon,
    namespaces: ['bash-sandbox', 'bash-local', 'pwsh-sandbox', 'pwsh-local'],
  },
  {
    id: 'agent-loop',
    titleKey: 'Agent loop',
    icon: SlidersIcon,
    namespaces: ['agent-loop'],
  },
]

const SUBAGENT_CONFIG_GROUP = {
  id: 'subagent',
  titleKey: 'Subagents',
  icon: LayersIcon,
  namespaces: ['subagent', 'subagent-model-selection-settings'],
}

const CLASSIC_SUBAGENT_NAMESPACES = new Set(SUBAGENT_CONFIG_GROUP.namespaces)

export const configGroupsForSurface = (surfaceMode = 'bot') => (
  surfaceMode === 'agent' ? [...BUILTIN_CONFIG_GROUPS, SUBAGENT_CONFIG_GROUP] : BUILTIN_CONFIG_GROUPS
)

export const BUILTIN_GROUP_BY_NS = new Map(
  [...BUILTIN_CONFIG_GROUPS, SUBAGENT_CONFIG_GROUP].flatMap(group => group.namespaces.map(ns => [ns, group.id])),
)

export function isBannedNamespace(ns, surfaceMode = 'bot') {
  if (typeof ns !== 'string') return false
  if (surfaceMode === 'agent' && CLASSIC_SUBAGENT_NAMESPACES.has(ns)) return false
  return BANNED_NAMESPACES.has(ns) || /subagent/i.test(ns)
}

export function isExcludedBundle(bundle) {
  const name = typeof bundle === 'string' ? bundle : bundle?.name
  if (typeof name !== 'string' || name.trim() === '') return true
  const enabled = typeof bundle === 'object' && bundle !== null
    ? Boolean(bundle.enabled || (bundle.installed && bundle.error))
    : false
  return isBlockedEngineBundle(name, { desktop: true, enabled })
}

const CORE_DS_BOT_IDS = new Set(['ds-bot', '@deepseek-ai/ds-bot'])

export function isCoreDsBotEntry(entry) {
  if (!entry || typeof entry !== 'object') return false
  const candidates = [entry.name, entry.pkg, entry.id, entry.moduleName]
    .filter(value => typeof value === 'string')
    .map(value => value.trim().toLowerCase())
  if (candidates.some(value => CORE_DS_BOT_IDS.has(value))) return true
  if (Array.isArray(entry.rows) && entry.rows.some(row => CORE_DS_BOT_IDS.has(String(row?.moduleName ?? '').trim().toLowerCase()))) {
    return true
  }
  return false
}

const UPPERCASE_ACRONYMS = new Set([
  'api', 'url', 'id', 'http', 'https', 'json', 'mcp', 'cli', 'ssh', 'tls', 'ws', 'wss', 'yaml', 'ui',
])

const ENGINE_NS_FIELD_LABELS = {
  'web-search-deepseek:maxUses': 'Max searches per request',
  'web-deepseek-api:count': 'Results per search',
}

const ENGINE_FIELD_LABELS = {
  maxParallelToolCalls: 'Max parallel tool calls',
  apiKey: 'API key',
  apiKeyEnv: 'API key env var',
  baseURL: 'Base URL',
  baseUrl: 'Base URL',
  model: 'Model',
  apiVersion: 'API version',
  maxTokens: 'Max tokens',
  maxUses: 'Max uses',
  count: 'Max results',
  maxResults: 'Max results',
  sendOriginalQuestion: 'Send original question',
  searchProvider: 'Search provider',
  fetchProvider: 'Fetch provider',
  searchBilling: 'Search billing',
  fetchBilling: 'Fetch billing',
  searchRequestsPerSecond: 'Search requests per second',
  cwd: 'Working directory',
  timeout: 'Timeout',
  timeoutMs: 'Timeout (ms)',
  maxTimeoutMs: 'Max timeout (ms)',
  maxOutputBytes: 'Max output bytes',
  maxSpillBytes: 'Max spill bytes',
  graceMs: 'Shutdown grace (ms)',
  pwshPath: 'PowerShell path',
  maxDepth: 'Max depth',
  maxActiveSubagents: 'Max active subagents',
  enabled: 'Enabled',
  defaultProvider: 'Default provider',
  defaultPreset: 'Default preset',
  provider: 'Provider',
  reasoningEffort: 'Reasoning effort',
  language: 'Language',
  targetLanguage: 'Target language',
  maxTurns: 'Max turns',
  workspaceRoot: 'Workspace root',
  mode: 'Mode',
}

export function formatSegment(segment) {
  const raw = String(segment ?? '').trim()
  if (raw === '') return ''
  const words = raw
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (words.length === 0) return raw
  return words.map((word, index) => {
    const lower = word.toLowerCase()
    if (UPPERCASE_ACRONYMS.has(lower)) return lower.toUpperCase()
    if (index === 0) return lower[0].toUpperCase() + lower.slice(1)
    return lower
  }).join(' ')
}

export function formatFieldLabel(path) {
  const segments = Array.isArray(path) ? path : [path]
  const leaf = segments[segments.length - 1] ?? ''
  const formattedLeaf = formatSegment(leaf)
  if (segments.length <= 1) return formattedLeaf
  const prefix = segments.slice(0, -1).map(formatSegment).filter(Boolean).join(' / ')
  return prefix ? `${prefix} · ${formattedLeaf}` : formattedLeaf
}

function fieldLabelKey(path, ns = '') {
  const joined = path.join('.')
  if (ns && Object.hasOwn(ENGINE_NS_FIELD_LABELS, `${ns}:${joined}`)) {
    return ENGINE_NS_FIELD_LABELS[`${ns}:${joined}`]
  }
  if (Object.hasOwn(ENGINE_FIELD_LABELS, joined)) {
    return ENGINE_FIELD_LABELS[joined]
  }
  return null
}

export function resolveFieldLabel(path, ns = '') {
  const key = fieldLabelKey(path, ns)
  if (key) return t(key)
  const leaf = path[path.length - 1] ?? ''
  if (path.length > 1 && Object.hasOwn(ENGINE_FIELD_LABELS, leaf)) {
    const prefix = path.slice(0, -1).map(formatSegment).filter(Boolean).join(' / ')
    const leafText = t(ENGINE_FIELD_LABELS[leaf])
    return prefix ? `${prefix} · ${leafText}` : leafText
  }
  return formatFieldLabel(path)
}

function resolveRef(refs, target, seen = new Set()) {
  if (target === null || target === undefined) return null
  if (typeof target === 'number' || typeof target === 'string') {
    const key = String(target)
    if (seen.has(key)) return null
    const next = new Set(seen)
    next.add(key)
    const node = refs?.[key]
    return node ? { node, seen: next } : null
  }
  if (typeof target === 'object') return { node: target, seen }
  return null
}

export function readPath(obj, path) {
  let cursor = obj
  for (const segment of path) {
    if (cursor === null || cursor === undefined || typeof cursor !== 'object') return undefined
    cursor = cursor[segment]
  }
  return cursor
}

function isHiddenNode(node) {
  return node?.meta?.hidden === true
}

export function extractSchemaFields(schema, value, secrets = [], ns = '') {
  if (schema === null || schema === undefined || typeof schema !== 'object') return []
  const refs = schema.refs && typeof schema.refs === 'object' ? schema.refs : null
  const rootTarget = refs && schema.uid !== undefined ? schema.uid : schema
  const secretSet = new Set(
    (Array.isArray(secrets) ? secrets : [])
      .filter(entry => entry && Array.isArray(entry.path))
      .map(entry => entry.path.join('\0')),
  )
  const secretConfigured = new Map(
    (Array.isArray(secrets) ? secrets : [])
      .filter(entry => entry && Array.isArray(entry.path))
      .map(entry => [entry.path.join('\0'), Boolean(entry.set)]),
  )
  const fields = []

  const unwrapNullableUnion = (node, seen) => {
    if (node.type !== 'union' || !Array.isArray(node.list)) return null
    const resolved = node.list.map(item => resolveRef(refs, item, seen)).filter(Boolean)
    const nonEmpty = resolved.filter(({ node: child }) => !(child.type === 'const' && (child.value === null || child.value === undefined)))
    if (nonEmpty.length === 1 && nonEmpty.length < resolved.length) return nonEmpty[0]
    return null
  }

  const enumValuesOf = (node, seen) => {
    if (node.type !== 'union' || !Array.isArray(node.list) || node.list.length === 0) return null
    const values = []
    for (const item of node.list) {
      const resolved = resolveRef(refs, item, seen)
      if (!resolved) return null
      if (resolved.node.type !== 'const') return null
      if (resolved.node.value === null || resolved.node.value === undefined) continue
      values.push({
        value: resolved.node.value,
        label: typeof resolved.node.meta?.description === 'string' && resolved.node.meta.description !== ''
          ? resolved.node.meta.description
          : String(resolved.node.value),
      })
    }
    return values.length > 0 ? values : null
  }

  let hasRootConfigFallback = false
  const pushRootConfigFallback = (node) => {
    if (hasRootConfigFallback) return
    hasRootConfigFallback = true
    fields.push({
      path: [],
      key: '__root__',
      kind: 'config-file',
      schemaType: node.type || 'any',
      label: ns ? namespaceTitle(ns) : t('Settings'),
      description: typeof node.meta?.description === 'string' ? node.meta.description : '',
      defaultValue: node.meta?.default,
      value,
    })
  }

  const walk = (target, path, seen, depth) => {
    const resolved = resolveRef(refs, target, seen)
    if (!resolved) return
    const { node, seen: nextSeen } = resolved
    if (isHiddenNode(node)) return

    if (depth <= 4) {
      if (path.length === 0) {
        const unwrapped = unwrapNullableUnion(node, nextSeen)
        if (unwrapped) {
          const mergedMeta = { ...node.meta, ...unwrapped.node.meta }
          walk({ ...unwrapped.node, meta: mergedMeta }, path, unwrapped.seen, depth)
          return
        }
      }
      if (node.type === 'intersect' && Array.isArray(node.list)) {
        for (const item of node.list) walk(item, path, nextSeen, depth)
        return
      }
      if (depth < 4 && node.type === 'object' && node.dict && typeof node.dict === 'object' && Object.keys(node.dict).length > 0) {
        for (const [key, childTarget] of Object.entries(node.dict)) {
          walk(childTarget, [...path, key], nextSeen, depth + 1)
        }
        return
      }
    }
    if (path.length === 0) {
      if (node.type === 'object' || node.type === 'const') return
      pushRootConfigFallback(node)
      return
    }

    if (depth <= 4) {
      const unwrapped = unwrapNullableUnion(node, nextSeen)
      if (unwrapped) {
        const mergedMeta = { ...node.meta, ...unwrapped.node.meta }
        walk({ ...unwrapped.node, meta: mergedMeta }, path, unwrapped.seen, depth)
        return
      }
    }

    const pathKey = path.join('\0')
    const isSecret = node.meta?.role === 'secret' || secretSet.has(pathKey)
    const current = readPath(value, path)
    const fallbackDefault = node.meta?.default
    const label = resolveFieldLabel(path, ns)
    const description = typeof node.meta?.description === 'string' ? node.meta.description : ''

    if (isSecret) {
      fields.push({
        path,
        key: pathKey,
        kind: 'secret',
        label,
        description,
        isSet: secretConfigured.get(pathKey) === true,
      })
      return
    }

    if (depth > 4) {
      fields.push({
        path,
        key: pathKey,
        kind: 'config-file',
        schemaType: node.type || 'nested',
        label,
        description,
        defaultValue: fallbackDefault,
        value: current,
      })
      return
    }

    if (node.type === 'const') return

    const enumOptions = enumValuesOf(node, nextSeen)
    if (enumOptions) {
      fields.push({
        path,
        key: pathKey,
        kind: 'select',
        label,
        description,
        options: enumOptions,
        defaultValue: fallbackDefault,
        value: current ?? fallbackDefault ?? enumOptions[0]?.value ?? '',
      })
      return
    }

    if (node.type === 'boolean') {
      fields.push({
        path,
        key: pathKey,
        kind: 'boolean',
        label,
        description,
        defaultValue: fallbackDefault,
        value: typeof current === 'boolean' ? current : Boolean(fallbackDefault),
      })
      return
    }

    if (node.type === 'number' || node.type === 'natural' || node.type === 'percent') {
      fields.push({
        path,
        key: pathKey,
        kind: 'number',
        label,
        description,
        min: Number.isFinite(node.meta?.min) ? node.meta.min : (node.type === 'natural' ? 0 : undefined),
        max: Number.isFinite(node.meta?.max) ? node.meta.max : undefined,
        step: Number.isFinite(node.meta?.step) ? node.meta.step : (node.type === 'natural' ? 1 : undefined),
        defaultValue: fallbackDefault,
        value: typeof current === 'number' ? current : (typeof fallbackDefault === 'number' ? fallbackDefault : ''),
      })
      return
    }

    if (node.type === 'string' || node.type === 'path') {
      fields.push({
        path,
        key: pathKey,
        kind: 'string',
        label,
        description,
        defaultValue: fallbackDefault,
        value: typeof current === 'string' ? current : (typeof fallbackDefault === 'string' ? fallbackDefault : ''),
      })
      return
    }

    // Complex schema types (array, dict, tuple, non-enum union, any, etc.) stay visible
    // with a direct config-file editing action instead of being silently dropped.
    fields.push({
      path,
      key: pathKey,
      kind: 'config-file',
      schemaType: node.type || 'any',
      label,
      description,
      defaultValue: fallbackDefault,
      value: current,
    })
  }

  walk(rootTarget, [], new Set(), 0)
  return fields
}

export function resolveLocalizedMetaText(value, lang = language()) {
  if (typeof value === 'string') return value.trim()
  if (!value || typeof value !== 'object') return ''
  const active = String(lang || 'en').trim()
  const lower = active.toLowerCase()
  const base = lower.split('-')[0]
  const pick = (key) => {
    if (!key) return ''
    for (const [k, v] of Object.entries(value)) {
      if (k.toLowerCase() === key && typeof v === 'string' && v.trim() !== '') return v.trim()
    }
    return ''
  }
  const direct = pick(lower)
  if (direct) return direct
  if (lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-hant') {
    const zh = pick('zh') || pick('zh-cn')
    if (zh) return toTraditional(zh)
  }
  const byBase = pick(base)
  if (byBase) return byBase
  const en = pick('en')
  if (en) return en
  for (const v of Object.values(value)) {
    if (typeof v === 'string' && v.trim() !== '') return v.trim()
  }
  return ''
}

export function shortBundleName(name) {
  const raw = String(name ?? '')
  const unscoped = raw.startsWith('@') && raw.includes('/') ? raw.slice(raw.indexOf('/') + 1) : raw
  return unscoped.replace(/^dsh-(?:experimental-|host-|client-)?/, '').replace(/-bundle$/, '')
}

export function bundleDisplayMeta(bundle, lang) {
  if (isCoreDsBotEntry(bundle)) {
    return {
      title: 'DS Bot',
      description: t('Multi-Bot team chat, scheduled tasks, and group collaboration.'),
    }
  }
  if (bundle?.name === '@deepseek-ai/dsh-cua-bundle') {
    return {
      title: t('Computer use'),
      description: t('Control macOS desktop apps with Accessibility and Screen Recording permissions.'),
    }
  }
  const metaTitle = resolveLocalizedMetaText(bundle.meta?.title, lang)
  const metaName = typeof bundle.meta?.name === 'string' ? bundle.meta.name.trim() : ''
  const title = metaTitle || metaName || formatSegment(shortBundleName(bundle.name)) || bundle.name
  const metaDesc = resolveLocalizedMetaText(bundle.meta?.description, lang)
  const description = metaDesc || (typeof bundle.description === 'string' ? bundle.description.trim() : '')
  return { title, description }
}

export function hasPath(obj, path) {
  let cursor = obj
  for (let i = 0; i < path.length; i += 1) {
    if (cursor === null || cursor === undefined || typeof cursor !== 'object') return false
    const key = path[i]
    if (!Object.prototype.hasOwnProperty.call(cursor, key)) return false
    cursor = cursor[key]
  }
  return cursor !== undefined
}

export function defaultForField(descriptor, field) {
  const fromBase = readPath(descriptor?.base, field.path)
  if (fromBase !== undefined) return fromBase
  if (field.defaultValue !== undefined) return field.defaultValue
  if (field.kind === 'boolean') return false
  return ''
}

export function fieldInputString(value) {
  return value === undefined || value === null ? '' : String(value)
}

export function validateNumberText(text, { min, max, integer = false } = {}) {
  const trimmed = String(text ?? '').trim()
  if (trimmed === '') return { ok: true, empty: true, value: undefined }
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed)) return { ok: false, error: t('Enter a valid number') }
  if (integer && !Number.isInteger(parsed)) return { ok: false, error: t('Enter a whole number') }
  if (min !== undefined && parsed < min) return { ok: false, error: t('Must be at least {min}', { min }) }
  if (max !== undefined && parsed > max) return { ok: false, error: t('Must be at most {max}', { max }) }
  return { ok: true, empty: false, value: parsed }
}

export function namespaceTitle(ns) {
  const known = ENGINE_NAMESPACE_META[ns]
  if (known) return t(known.titleKey)
  return formatSegment(ns)
}
