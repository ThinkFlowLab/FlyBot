// Computer-only engine settings & Classic Agent metadata bridge (`engine-*` endpoints).
// Keeps the desktop window talking solely to `api/bot`, never calling DSH services directly.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openOsPath } from './workspace-panel.js'

const MAX_OPS = 64
const MAX_PATH_DEPTH = 16
const MAX_SPEC_LENGTH = 500
const AGENT_PRESET_SETTINGS_NS = 'agent-preset-registry'
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const CREDENTIAL_REF_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const MAX_CREDENTIAL_REFS = 16
const MAX_CREDENTIAL_VALUE_BYTES = 16 * 1024
const APP_BOOT_MODULE = '@deepseek-ai/dsh-app-boot'
const PLUGIN_INVENTORY_MODULE = '@deepseek-ai/dsh-host-plugin-inventory'
const CORE_DS_BOT_BUNDLES = new Set(['ds-bot', '@deepseek-ai/ds-bot', 'dsbot-engine', '@deepseek-ai/dsh-base'])
const MAX_PKG_JSON_BYTES = 256 * 1024
const INACTIVITY_DAYS = new Set([7, 30, 90])
const DAY_MS = 86_400_000

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const refused = message => Object.assign(new Error(message), { code: 'bot/refused' })
const notFound = message => Object.assign(new Error(message), { code: 'bot/not-found' })
const stale = message => Object.assign(new Error(message), { code: 'bot/stale' })

function plainSchema(schema) {
  if (schema !== null && (typeof schema === 'object' || typeof schema === 'function') && typeof schema.toJSON === 'function') {
    try { return schema.toJSON() } catch { /* fall through */ }
  }
  return schema ?? null
}

function namespaceView(descriptor) {
  return {
    ns: String(descriptor.ns),
    autoGenerate: descriptor.autoGenerate !== false,
    schema: plainSchema(descriptor.schema),
    value: descriptor.value ?? null,
    ...(descriptor.base === undefined ? {} : { base: descriptor.base }),
    ...(descriptor.user === undefined ? {} : { user: descriptor.user }),
    applies: descriptor.applies ?? 'live',
    secrets: Array.isArray(descriptor.secrets)
      ? descriptor.secrets.map(secret => ({
        path: Array.isArray(secret.path) ? secret.path.map(String) : [],
        set: Boolean(secret.set),
      }))
      : [],
    revision: Number.isInteger(descriptor.revision) ? descriptor.revision : 0,
  }
}

function validateOps(rawOps) {
  if (!Array.isArray(rawOps) || rawOps.length === 0 || rawOps.length > MAX_OPS) {
    throw invalid('Settings mutation requires 1 to 64 operations')
  }
  return rawOps.map((raw) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw invalid('Invalid settings operation')
    }
    const op = raw.op
    if (op !== 'set' && op !== 'unset') throw invalid(`Unsupported settings operation: ${String(op)}`)
    if (!Array.isArray(raw.path) || raw.path.length === 0 || raw.path.length > MAX_PATH_DEPTH) {
      throw invalid('Settings operation path must be a non-empty array of keys')
    }
    const path = raw.path.map((segment) => {
      if (typeof segment !== 'string' || segment === '' || segment.length > 128 || FORBIDDEN_SEGMENTS.has(segment)) {
        throw invalid('Invalid settings path segment')
      }
      return segment
    })
    if (op === 'set' && raw.value === undefined) throw invalid('Settings set operation requires a value')
    return op === 'set' ? { op: 'set', path, value: raw.value } : { op: 'unset', path }
  })
}

function validateCallbackOrigin(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') throw invalid('A loopback callback origin is required')
  let parsed
  try { parsed = new URL(raw) } catch { throw invalid('Invalid callback origin') }
  if (parsed.protocol !== 'http:' || !LOOPBACK_HOSTS.has(parsed.hostname) || parsed.username !== '' || parsed.password !== '') {
    throw refused('Sign-in callback must use a local loopback HTTP origin')
  }
  return parsed.origin
}

function accountClientOf(body, rt) {
  const locale = typeof body?.locale === 'string' && /^[a-z]{2,3}(-[\w-]+)?$/i.test(body.locale)
    ? body.locale
    : 'en-US'
  const offset = Number.isFinite(body?.timezoneOffsetSeconds)
    ? Math.trunc(body.timezoneOffsetSeconds)
    : -new Date().getTimezoneOffset() * 60
  const version = typeof rt.config?.version === 'string' && rt.config.version !== ''
    ? rt.config.version
    : '0.4.0'
  return { version, locale, timezoneOffsetSeconds: offset }
}

function titleFromItem(item) {
  const projected = item?.projections?.values?.title
  if (typeof projected === 'string') return projected
  if (typeof projected?.title === 'string') return projected.title
  if (typeof item?.displayTitle === 'string') return item.displayTitle
  if (typeof item?.title === 'string') return item.title
  return ''
}

function readPackageJsonAt(dir) {
  if (typeof dir !== 'string' || dir.trim() === '') return null
  const pkgPath = join(dir, 'package.json')
  if (!existsSync(pkgPath)) return null
  try {
    const info = statSync(pkgPath)
    if (!info.isFile() || info.size > MAX_PKG_JSON_BYTES) return null
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function classifyPackageSurface(pkg) {
  if (!pkg || typeof pkg !== 'object') return { hasDshClient: false, hasDsBotUi: false }
  const dshClient = Boolean(pkg.dsh && typeof pkg.dsh === 'object' && pkg.dsh.client && typeof pkg.dsh.client === 'object')
  const clientExport = Boolean(pkg.exports && typeof pkg.exports === 'object' && Object.prototype.hasOwnProperty.call(pkg.exports, './client'))
  const depNames = [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
  ]
  const dependsOnDshWeb = depNames.some(dep =>
    dep === '@deepseek-ai/dsh-web-app'
    || dep.startsWith('@deepseek-ai/dsh-client-ui-')
    || dep === '@deepseek-ai/dsh-client-modules'
    || dep === '@deepseek-ai/dsh-cordis-client-runner')
  const rawUi = pkg.dsBot?.ui
  const hasDsBotUi = (typeof rawUi === 'string' && rawUi.trim() !== '')
    || Boolean(rawUi && typeof rawUi === 'object' && !Array.isArray(rawUi) && (rawUi.entry || rawUi.theme))
  return { hasDshClient: dshClient || clientExport || dependsOnDshWeb, hasDsBotUi }
}

function surfaceLabelOf({ hasDshClient, hasDsBotUi }) {
  if (hasDsBotUi && hasDshClient) return 'both'
  if (hasDsBotUi) return 'ds-bot'
  if (hasDshClient) return 'dsh-web-only'
  return 'host'
}

function resolveLocalModulePath(moduleName, baseDir = '') {
  const raw = String(moduleName ?? '').trim()
  if (raw === '') return null
  if (raw.startsWith('file://')) {
    try { return fileURLToPath(raw) } catch { return null }
  }
  if (isAbsolute(raw)) return raw
  if ((raw.startsWith('./') || raw.startsWith('../')) && baseDir) {
    return resolve(baseDir, raw)
  }
  return null
}

function findNearestPackageDir(targetPath, stopDir = '') {
  if (!targetPath) return null
  let dir
  try {
    dir = existsSync(targetPath) && statSync(targetPath).isDirectory() ? targetPath : dirname(targetPath)
  } catch {
    dir = dirname(targetPath)
  }
  const stop = stopDir ? resolve(stopDir) : ''
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(join(dir, 'package.json'))) return dir
    if (stop && resolve(dir) === stop) break
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

function cleanBundle(bundle, extras = {}) {
  return {
    name: String(bundle.name ?? ''),
    official: Boolean(bundle.official),
    availability: bundle.availability ?? 'missing',
    ...(bundle.version === undefined ? {} : { version: String(bundle.version) }),
    ...(bundle.description === undefined ? {} : { description: String(bundle.description) }),
    ...(bundle.meta === undefined ? {} : { meta: bundle.meta }),
    enabled: Boolean(bundle.enabled),
    installed: Boolean(bundle.installed),
    optional: Boolean(bundle.optional),
    removable: Boolean(bundle.removable),
    updatable: Boolean(bundle.updatable),
    ...(typeof bundle.source === 'string' && bundle.source.trim() !== '' ? { source: bundle.source.trim() } : {}),
    ...(bundle.listedByDefault === undefined ? {} : { listedByDefault: Boolean(bundle.listedByDefault) }),
    ...(bundle.readOnlyReason === undefined ? {} : { readOnlyReason: bundle.readOnlyReason }),
    ...(bundle.error === undefined ? {} : { error: bundle.error }),
    ...(extras.clientSurface ? { clientSurface: extras.clientSurface } : {}),
    ...(extras.sourcePath ? { sourcePath: extras.sourcePath } : {}),
    rows: Array.isArray(bundle.rows)
      ? bundle.rows.map(row => ({
        rowId: String(row.rowId ?? ''),
        moduleName: String(row.moduleName ?? ''),
        ...(row.entryId === undefined ? {} : { entryId: String(row.entryId) }),
        ...(row.meta === undefined ? {} : { meta: row.meta }),
      }))
      : [],
  }
}

function cleanPlugin(plugin, extras = {}) {
  const id = plugin.entryId ?? plugin.id ?? ''
  const status = plugin.status ?? (plugin.fiberPhase === 'failed' ? 'error' : plugin.fiberPhase ?? (plugin.enabled === false ? 'disabled' : 'inactive'))
  const error = plugin.error ?? (typeof plugin.diagnostic === 'string' && plugin.diagnostic !== '' ? { diagnostic: plugin.diagnostic } : undefined)
  return {
    id: String(id),
    moduleName: String(plugin.moduleName ?? ''),
    ...(plugin.name === undefined ? {} : { name: String(plugin.name) }),
    enabled: plugin.enabled !== false,
    status,
    ...(plugin.patchId === undefined ? {} : { patchId: String(plugin.patchId) }),
    ...(plugin.readOnlyReason === undefined ? {} : { readOnlyReason: plugin.readOnlyReason }),
    ...(plugin.meta === undefined ? {} : { meta: plugin.meta }),
    ...(error === undefined ? {} : { error }),
    ...(extras.custom === undefined ? {} : { custom: Boolean(extras.custom) }),
    ...(extras.clientSurface ? { clientSurface: extras.clientSurface } : {}),
    ...(extras.sourcePath ? { sourcePath: extras.sourcePath } : {}),
  }
}

function cleanPresetRow(row) {
  return {
    id: String(row.id ?? ''),
    isDefault: Boolean(row.isDefault),
    ...(row.name === undefined ? {} : { name: String(row.name) }),
    ...(row.description === undefined ? {} : { description: String(row.description) }),
    ...(row.broken === undefined ? {} : { broken: String(row.broken) }),
  }
}

export function install(rt) {
  const { ctx, state } = rt

  const writeCheck = () => {
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) throw Object.assign(new Error(readOnly), { code: 'bot/read-only' })
  }

  const PASSIVE_LIST_TTL_MS = 3_000
  let passiveCache
  let passiveInFlight
  let passiveEpoch = 0
  const dropPassiveCache = () => {
    passiveEpoch += 1
    passiveCache = undefined
    passiveInFlight = undefined
  }
  const offSaved = rt.onSaved?.(dropPassiveCache)
  const offReleased = rt.onSessionReleased?.(dropPassiveCache)
  const offUnarchiving = rt.onSessionUnarchiving?.(dropPassiveCache)
  const safeEffect = (fn, label) => {
    try {
      if (typeof ctx.effect === 'function') ctx.effect(fn, label)
    } catch { /* test stubs may expose a strict Proxy without `effect` */ }
  }
  safeEffect(() => () => {
    offSaved?.()
    offReleased?.()
    offUnarchiving?.()
    passiveEpoch += 1
    passiveCache = undefined
    passiveInFlight = undefined
  }, 'ds-bot: engine-settings passive session cache')

  async function fetchPassiveSessionMap() {
    const byId = new Map()
    const timeout = AbortSignal.timeout(15_000)
    if (typeof ctx.sessionController?.list === 'function') {
      try {
        const listed = await ctx.sessionController.list({}, timeout)
        const items = Array.isArray(listed?.items) ? listed.items : (Array.isArray(listed) ? listed : [])
        for (const item of items) {
          const id = item?.sessionId ?? item?.id
          if (typeof id !== 'string' || id === '') continue
          const updatedAt = Number.isFinite(item.updatedAt) ? item.updatedAt : 0
          const projections = item.projections?.values
          const lastPromptAt = projections?.sessionListMetadata?.lastPromptAt
          byId.set(id, {
            id,
            title: titleFromItem(item),
            updatedAt,
            ...(Number.isFinite(lastPromptAt) && lastPromptAt > 0 && updatedAt >= lastPromptAt
              ? { activityHintAt: updatedAt } : {}),
            running: item.running === true,
            blank: item.blank === true,
            subagent: item.origin === 'subagent',
            awaitingInput: (projections?.userQuestions?.active?.length ?? 0) > 0
              || (projections?.inbox?.['next-turn']?.length ?? 0) > 0
              || (projections?.inbox?.['next-step']?.length ?? 0) > 0,
            cwd: typeof item.cwd === 'string' ? item.cwd : undefined,
          })
        }
        return byId
      } catch { /* fall back to persistence list */ }
    }
    const persistence = ctx.get?.('sessionPersistence')
    if (typeof persistence?.list === 'function') {
      try {
        const snaps = await persistence.list({ signal: AbortSignal.timeout(15_000) })
        for (const snap of snaps ?? []) {
          const id = snap?.header?.id
          if (typeof id !== 'string' || id === '') continue
          byId.set(id, {
            id,
            title: '',
            updatedAt: Number.isFinite(snap.header.createdAt) ? snap.header.createdAt : 0,
            running: false,
            blank: (snap.eventCount ?? 0) === 0,
            cwd: typeof snap.header.cwd === 'string' ? snap.header.cwd : undefined,
          })
        }
      } catch { /* best-effort metadata */ }
    }
    return byId
  }

  async function passiveSessionMap(signal) {
    if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' })
    if (passiveCache !== undefined && Date.now() - passiveCache.at < PASSIVE_LIST_TTL_MS) {
      return passiveCache.byId
    }
    if (passiveInFlight === undefined) {
      const epoch = passiveEpoch
      const run = fetchPassiveSessionMap().then((byId) => {
        if (passiveInFlight === run) passiveInFlight = undefined
        if (passiveEpoch === epoch) passiveCache = { at: Date.now(), byId }
        return byId
      }, (error) => {
        if (passiveInFlight === run) passiveInFlight = undefined
        throw error
      })
      passiveInFlight = run
    }
    const pending = passiveInFlight
    if (!signal) return pending
    return await new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      signal.addEventListener('abort', onAbort, { once: true })
      pending.then(
        (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
        (error) => { signal.removeEventListener('abort', onAbort); reject(error) },
      )
    })
  }

  function workspaceIdBySession() {
    const map = new Map()
    const workspaces = typeof ctx.workspaceRegistry?.list === 'function' ? ctx.workspaceRegistry.list() : []
    for (const ws of workspaces ?? []) {
      for (const sid of ws?.sessionIds ?? []) map.set(sid, ws.id)
    }
    return map
  }

  const ownedByTeam = id => (typeof rt.isTeamSession === 'function'
    ? rt.isTeamSession(id)
    : rt.selfOf?.(id) !== undefined
      || rt.botOf?.(id) !== undefined
      || rt.roomOf?.(id) !== undefined
      || rt.pastOwners?.has?.(id) === true)

  function classicSessionIds() {
    const ids = new Set()
    for (const agent of Object.values(state.agents ?? {})) {
      for (const id of agent.sessions ?? []) ids.add(id)
    }
    return ids
  }

  const archivedIds = () => Array.isArray(ctx.workspaceRegistry?.archivedSessionIds)
    ? ctx.workspaceRegistry.archivedSessionIds
    : []

  function hasBlockedWork(id) {
    const agent = safeService('agents')?.get?.(id)
    if (agent?.status === 'running'
      || (agent?.inbox?.nextTurn?.length ?? 0) > 0
      || (agent?.inbox?.nextStep?.length ?? 0) > 0
      || rt.live?.get(id)?.turn !== undefined
      || rt.hasPendingRecovery?.(id) === true
      || rt.hasSubagents?.(id) === true
      || rt.hasPendingApproval?.(id) === true
      || rt.waitsForApproval?.(id) === true
      || state.questions?.[id] !== undefined
      || state.views?.[id] !== undefined
      || (rt.unreadOf?.(id)?.length ?? 0) > 0) return true
    if (typeof rt.runningJobs !== 'function') return false
    const jobs = rt.runningJobs(id)
    return jobs === undefined || jobs.length > 0
  }

  async function sessionActivityAt(id, signal) {
    const query = safeService('sessionQuery')
    if (typeof query?.observeSession !== 'function') return undefined
    let observation
    try {
      observation = await query.observeSession(id, { projectionMode: 'all', signal })
      const projections = observation.projections?.values
      const nextTurn = projections?.inbox?.['next-turn']
      const nextStep = projections?.inbox?.['next-step']
      const questions = projections?.userQuestions?.active
      if (![nextTurn, nextStep, questions].every(items => Array.isArray(items) && items.length === 0)) return undefined
      let latest
      for (const event of observation.events) {
        if (event.type !== 'user/message' && event.type !== 'assistant/message'
          && !(event.type === 'agent/inbox/spliced'
            && event.data.inserted.some(message => message.source.kind === 'schedule'))) continue
        if (!Number.isFinite(event.time) || event.time <= 0) return undefined
        latest = Math.max(latest ?? 0, event.time)
      }
      return latest
    } catch {
      return undefined
    } finally {
      observation?.[Symbol.dispose]()
    }
  }

  function safeService(name) {
    if (typeof ctx.get === 'function') return ctx.get(name)
    return ctx[name]
  }

  function settingsService() {
    return safeService('settings')
  }

  function accountService() {
    return safeService('deepseekAccount')
  }

  function pluginManagerService() {
    return safeService('pluginManager')
  }

  function pluginInventoryService() {
    return safeService('pluginInventory')
  }

  let pluginInventoryPromise = null
  const loadPluginInventory = () => {
    pluginInventoryPromise ??= (async () => {
      try {
        const loader = ctx.get?.('loader')
        if (typeof loader?.import === 'function') {
          const exports = await loader.import(PLUGIN_INVENTORY_MODULE)
          return exports?.readPluginInventory ?? exports?.default?.readPluginInventory ?? null
        }
        const mod = await import(PLUGIN_INVENTORY_MODULE)
        return mod?.readPluginInventory ?? null
      } catch {
        return null
      }
    })()
    return pluginInventoryPromise
  }

  function agentPresetsService() {
    return safeService('agentPresets')
  }

  function webService() {
    return safeService('web')
  }

  function llmService() {
    return safeService('llm')
  }

  function credentialsService() {
    return safeService('credentials')
  }

  function validateCredentialRef(raw) {
    const ref = typeof raw === 'string' ? raw.trim() : ''
    if (!CREDENTIAL_REF_RE.test(ref)) throw invalid('A valid credential reference is required')
    return ref
  }

  const providerKeyRefFor = provider => `${String(provider).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`

  function addValidRef(set, raw) {
    if (typeof raw !== 'string') return
    const trimmed = raw.trim()
    if (CREDENTIAL_REF_RE.test(trimmed)) set.add(trimmed)
  }

  function schemaDefaultOf(schema, key) {
    if (!schema || typeof schema !== 'object') return undefined
    const refs = schema.refs
    const at = node => (typeof node === 'number' || typeof node === 'string' ? refs?.[String(node)] : node)
    const root = at(schema.uid ?? schema)
    const dict = root?.dict ?? (Array.isArray(root?.list) ? root.list.map(at).find(item => item?.dict)?.dict : undefined)
    const field = at(dict?.[key])
    return typeof field?.meta?.default === 'string' ? field.meta.default.trim() : undefined
  }

  function collectSchemaCredentialDefaults(schema, out) {
    if (!schema || typeof schema !== 'object') return
    const refs = schema.refs
    const at = node => (typeof node === 'number' || typeof node === 'string' ? refs?.[String(node)] : node)
    const seen = new Set()
    const walk = (rawNode, depth) => {
      if (depth > 6) return
      const node = at(rawNode)
      if (!node || typeof node !== 'object' || seen.has(node)) return
      seen.add(node)
      if (node.meta?.role === 'credential-ref' && typeof node.meta?.default === 'string') {
        addValidRef(out, node.meta.default)
      }
      if (node.dict && typeof node.dict === 'object') {
        for (const child of Object.values(node.dict)) walk(child, depth + 1)
      }
      if (Array.isArray(node.list)) {
        for (const child of node.list) walk(child, depth + 1)
      }
      if (node.inner) walk(node.inner, depth + 1)
    }
    walk(schema.uid ?? schema, 0)
  }

  function collectObjApiKeyEnvs(node, out, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 5) return
    if (Array.isArray(node)) {
      for (const item of node) collectObjApiKeyEnvs(item, out, depth + 1)
      return
    }
    for (const [key, val] of Object.entries(node)) {
      if (typeof val === 'string' && /apikeyenv$/i.test(key)) {
        addValidRef(out, val)
      } else if (val && typeof val === 'object') {
        collectObjApiKeyEnvs(val, out, depth + 1)
      }
    }
  }

  const WEB_CREDENTIAL_FIELDS = {
    'web-search-deepseek': ['apiKeyEnv'],
    'web-deepseek-api': ['searchApiKeyEnv', 'fetchApiKeyEnv'],
  }

  async function webCredentialPolicy() {
    const staticDefaults = new Set()
    const configured = new Set()
    const modelRefs = new Set()

    const settings = settingsService()
    let descriptors = []
    if (settings && typeof settings.describe === 'function') {
      try {
        const listed = settings.describe({ redactSecrets: true })
        if (Array.isArray(listed)) descriptors = listed
      } catch {}
    }

    for (const desc of descriptors) {
      const ns = String(desc?.ns ?? '')
      const webFields = WEB_CREDENTIAL_FIELDS[ns]
      if (webFields) {
        for (const field of webFields) {
          addValidRef(staticDefaults, schemaDefaultOf(desc?.schema, field))
          addValidRef(staticDefaults, desc?.base?.[field])
          addValidRef(configured, desc?.value?.[field])
        }
        continue
      }
      // Every non-web-search namespace's credential refs (e.g. llm-deepseek-api-key, llm-pi-ai)
      // are owned by that component and must never be mutated through web-search settings.
      collectSchemaCredentialDefaults(desc?.schema, modelRefs)
      collectObjApiKeyEnvs(desc?.value, modelRefs)
      collectObjApiKeyEnvs(desc?.base, modelRefs)
      collectObjApiKeyEnvs(desc?.user, modelRefs)
      if (ns === 'llm-pi-ai') {
        for (const layer of [desc?.value?.providers, desc?.base?.providers, desc?.user?.providers]) {
          if (!layer || typeof layer !== 'object') continue
          for (const id of Object.keys(layer)) addValidRef(modelRefs, providerKeyRefFor(id))
        }
      }
    }

    const llm = llmService()
    if (llm && typeof llm.listConfigurableProviders === 'function') {
      try {
        for (const entry of llm.listConfigurableProviders() ?? []) {
          if (typeof entry?.provider === 'string' && entry.provider.trim() !== '') {
            addValidRef(modelRefs, providerKeyRefFor(entry.provider.trim()))
          }
          for (const env of entry?.nativeAuth?.env ?? []) addValidRef(modelRefs, env)
          for (const env of entry?.baseURLEnv ?? []) addValidRef(modelRefs, env)
        }
      } catch {}
    }
    if (llm && typeof llm.listProviders === 'function') {
      try {
        for (const provider of llm.listProviders() ?? []) {
          if (typeof provider?.id === 'string' && provider.id.trim() !== '') {
            addValidRef(modelRefs, providerKeyRefFor(provider.id.trim()))
          }
        }
      } catch {}
    }
    if (typeof rt.cachedCatalog === 'function') {
      try {
        for (const entry of rt.cachedCatalog() ?? []) {
          if (typeof entry?.provider === 'string' && entry.provider.trim() !== '') {
            addValidRef(modelRefs, providerKeyRefFor(entry.provider.trim()))
          }
        }
      } catch {}
    }

    const creds = credentialsService()
    if (creds && typeof creds.listRecords === 'function') {
      try {
        for (const record of await creds.listRecords() ?? []) {
          const key = typeof record?.key === 'string' ? record.key : ''
          const scope = key.includes('/') ? key.slice(0, key.indexOf('/')) : ''
          const id = key.includes('/') ? key.slice(key.indexOf('/') + 1) : ''
          if (/^(?:llm|model|provider|deepseek-account)/i.test(scope)) {
            addValidRef(modelRefs, record?.ref)
            addValidRef(modelRefs, record?.env)
            if (id) addValidRef(modelRefs, providerKeyRefFor(id))
          }
        }
      } catch {}
    }

    return { staticDefaults, configured, modelRefs }
  }

  function checkWebCredentialAccess(ref, policy, { forWrite }) {
    const inStatic = policy.staticDefaults.has(ref)
    const inConfigured = policy.configured.has(ref)
    if (!inStatic && !inConfigured) {
      throw refused(`Credential reference "${ref}" is not managed by web search settings`)
    }
    if (policy.modelRefs.has(ref)) {
      if (forWrite || !inStatic) {
        throw refused(`Credential "${ref}" is managed by model settings. Update it in Settings → Models.`)
      }
      return { managedBy: 'models' }
    }
    return { managedBy: null }
  }

  function cleanCredentialInfo(info, extra = {}) {
    return {
      configured: Boolean(info?.configured),
      writable: extra.managedBy === 'models' ? false : info?.writable !== false,
      ...(typeof info?.source === 'string' && info.source !== '' ? { source: info.source } : {}),
      ...(extra.managedBy ? { managedBy: extra.managedBy } : {}),
    }
  }

  function cleanWebProvider(provider) {
    return {
      id: String(provider?.id ?? ''),
      ...(typeof provider?.title === 'string' && provider.title !== '' ? { title: provider.title } : {}),
      ...(typeof provider?.description === 'string' && provider.description !== '' ? { description: provider.description } : {}),
    }
  }

  function profileContextService() {
    return safeService('profileContext') ?? null
  }

  function resolveUiPluginsPath() {
    const profile = profileContextService()
    const home = typeof profile?.home === 'string' && profile.home.trim() !== ''
      ? profile.home.trim()
      : (typeof profile?.dir === 'string' && profile.dir.trim() !== ''
        ? dirname(dirname(profile.dir.trim()))
        : (typeof rt.home === 'string' && rt.home.trim() !== '' ? dirname(rt.home.trim()) : ''))
    return home !== '' ? join(resolve(home), 'ui-plugins') : null
  }

  let appBootPromise = null
  const loadAppBoot = () => {
    appBootPromise ??= (async () => {
      try {
        const loader = ctx.get?.('loader')
        if (typeof loader?.import === 'function') {
          const exports = await loader.import(APP_BOOT_MODULE)
          return loader.unwrapExports?.(exports) ?? exports?.default ?? exports
        }
        return await import(APP_BOOT_MODULE)
      } catch {
        return null
      }
    })()
    return appBootPromise
  }

  async function resolveBundleDirFor(pkgName) {
    if (!pkgName) return null
    if (typeof rt.resolveBundleDir === 'function') {
      try { return await rt.resolveBundleDir(pkgName) } catch { return null }
    }
    const profile = profileContextService()
    if (!profile?.installAnchor || !profile?.dir) return null
    const appBoot = await loadAppBoot()
    if (typeof appBoot?.resolveBundleDir !== 'function') return null
    try {
      const dir = appBoot.resolveBundleDir('dsh', pkgName, profile.installAnchor, profile.dir)
      return typeof dir === 'string' && dir !== '' ? dir : null
    } catch {
      return null
    }
  }

  async function inspectBundleSurface(bundle) {
    const name = String(bundle?.name ?? '')
    if (!name || CORE_DS_BOT_BUNDLES.has(name)) return { clientSurface: 'host' }
    let pkgDir = await resolveBundleDirFor(name)
    if (!pkgDir && typeof bundle?.source === 'string') {
      const localPath = resolveLocalModulePath(bundle.source)
      if (localPath) pkgDir = findNearestPackageDir(localPath)
    }
    const pkg = pkgDir ? readPackageJsonAt(pkgDir) : null
    let { hasDshClient, hasDsBotUi } = classifyPackageSurface(pkg)
    // A bundle may delegate its client UI to row packages declared in its patch.
    if ((!hasDshClient || !hasDsBotUi) && Array.isArray(bundle?.rows)) {
      for (const row of bundle.rows) {
        const mod = String(row?.moduleName ?? '').trim()
        if (!mod) continue
        if (mod.startsWith('@deepseek-ai/dsh-client-ui-') || mod === '@deepseek-ai/dsh-web-app') {
          hasDshClient = true
        }
        const subDir = pkgDir ? join(pkgDir, 'node_modules', mod) : null
        const subPkg = subDir && existsSync(subDir) ? readPackageJsonAt(subDir) : null
        if (subPkg) {
          const sub = classifyPackageSurface(subPkg)
          if (sub.hasDshClient) hasDshClient = true
          if (sub.hasDsBotUi) hasDsBotUi = true
        }
      }
    }
    return {
      clientSurface: surfaceLabelOf({ hasDshClient, hasDsBotUi }),
      ...(pkgDir ? { sourcePath: pkgDir } : {}),
    }
  }

  function inspectCustomPlugin(plugin, profileDir) {
    const mod = String(plugin?.moduleName ?? '').trim()
    const localPath = resolveLocalModulePath(mod, profileDir)
    let pkgDir = localPath ? findNearestPackageDir(localPath, profileDir) : null
    if (!pkgDir && profileDir && mod && !mod.startsWith('.') && !isAbsolute(mod) && !mod.startsWith('file://')) {
      const candidate = join(profileDir, 'node_modules', mod)
      if (existsSync(candidate)) pkgDir = candidate
    }
    const pkg = pkgDir ? readPackageJsonAt(pkgDir) : null
    const flags = classifyPackageSurface(pkg)
    return {
      clientSurface: surfaceLabelOf(flags),
      ...(localPath ? { sourcePath: localPath } : (pkgDir ? { sourcePath: pkgDir } : {})),
    }
  }

  async function readPresetsRoster() {
    const presets = agentPresetsService()
    if (presets === undefined) return { available: false, writable: false, revision: null, presets: [] }
    const raw = typeof presets.remoteExportList === 'function'
      ? await presets.remoteExportList()
      : (typeof presets.list === 'function' ? await presets.list() : { presets: [] })
    const list = Array.isArray(raw?.presets) ? raw.presets.map(cleanPresetRow) : []
    const settings = settingsService()
    let revision = null
    let writable = false
    if (settings !== undefined) {
      writable = Boolean(settings.writable)
      const descriptor = settings.describe({ redactSecrets: true }).find(entry => String(entry.ns) === AGENT_PRESET_SETTINGS_NS)
      if (descriptor && Number.isInteger(descriptor.revision)) revision = descriptor.revision
    }
    return { available: true, writable, revision, presets: list }
  }

  rt.engineEndpoint = async (name, body = {}, signal, meta = {}) => {
    switch (name) {
      case 'settings-list': {
        const settings = settingsService()
        if (settings === undefined) return { available: false, writable: false, namespaces: [] }
        const descriptors = settings.describe({ redactSecrets: true })
        const documentPath = typeof settings.documentPath === 'string' && settings.documentPath.trim() !== ''
          ? settings.documentPath.trim()
          : null
        return {
          available: true,
          writable: Boolean(settings.writable),
          ...(documentPath ? { documentPath } : {}),
          namespaces: Array.isArray(descriptors) ? descriptors.map(namespaceView) : [],
        }
      }
      case 'settings-open-file': {
        writeCheck()
        const settings = settingsService()
        if (settings === undefined) throw refused('Engine settings are not available on this host')
        if (!settings.writable) throw refused('Engine settings are read-only in this profile')
        const rawPath = typeof settings.prepareDocument === 'function'
          ? await settings.prepareDocument()
          : settings.documentPath
        const target = typeof rawPath === 'string' ? rawPath.trim() : ''
        if (target === '') throw notFound('No configuration file is available for this profile')
        if (!isAbsolute(target)) throw refused('Configuration file path must be absolute')
        if (!existsSync(target)) {
          await mkdir(dirname(target), { recursive: true })
          try {
            await writeFile(target, '[]\n', { flag: 'wx', mode: 0o600 })
          } catch (error) {
            if (error?.code !== 'EEXIST') throw error
          }
        }
        if (typeof rt.openConfigFile === 'function') {
          await rt.openConfigFile(target)
        } else {
          await openOsPath(target, 'edit', false)
        }
        return { ok: true, path: target }
      }
      case 'settings-mutate': {
        writeCheck()
        const settings = settingsService()
        if (settings === undefined) throw refused('Engine settings are not available on this host')
        if (!settings.writable) throw refused('Engine settings are read-only in this profile')
        const ns = typeof body.ns === 'string' ? body.ns.trim() : ''
        if (ns === '' || ns.length > 128) throw invalid('A settings namespace is required')
        const ops = validateOps(body.ops)
        const expectedRevision = body.expectedRevision === undefined || body.expectedRevision === null
          ? undefined
          : body.expectedRevision
        if (expectedRevision !== undefined && (!Number.isInteger(expectedRevision) || expectedRevision < 0)) {
          throw invalid('expectedRevision must be a non-negative integer')
        }
        try {
          await settings.mutate(ns, ops, expectedRevision)
        } catch (error) {
          if (error?.code === 'SETTINGS_CONFLICT') {
            throw stale(error.message || 'Settings changed elsewhere; reload and try again')
          }
          throw error
        }
        const updated = settings.describe({ redactSecrets: true }).find(entry => String(entry.ns) === ns)
        if (updated === undefined) throw notFound(`Settings namespace "${ns}" is no longer available`)
        return namespaceView(updated)
      }
      case 'account-state': {
        const account = accountService()
        if (account === undefined) return { available: false, view: null, profile: null, balance: null }
        const view = await account.getState()
        let profile = null
        let balance = null
        if (view?.status === 'credential-stored' && body.details !== false) {
          const client = accountClientOf(body, rt)
          const [prof, bal] = await Promise.all([
            typeof account.getProfile === 'function' ? account.getProfile(client).catch(() => ({ status: 'failed' })) : null,
            typeof account.getBalance === 'function' ? account.getBalance(client).catch(() => ({ status: 'failed' })) : null,
          ])
          profile = prof
          balance = bal
        }
        return { available: true, view, profile, balance }
      }
      case 'account-signin': {
        writeCheck()
        const account = accountService()
        if (account === undefined) throw refused('DeepSeek account is not available on this host')
        const rawOrigin = body.callbackOrigin !== undefined && body.callbackOrigin !== null && body.callbackOrigin !== ''
          ? body.callbackOrigin
          : meta?.requestOrigin
        const callbackOrigin = validateCallbackOrigin(rawOrigin)
        const loginSource = body.loginSource === 'web' ? 'web' : 'desktop'
        const view = await account.startSignIn(accountClientOf(body, rt), callbackOrigin, loginSource)
        return { available: true, view }
      }
      case 'account-cancel': {
        writeCheck()
        const account = accountService()
        if (account === undefined) throw refused('DeepSeek account is not available on this host')
        const attemptId = typeof body.attemptId === 'string' ? body.attemptId.trim() : ''
        if (attemptId === '') throw invalid('An attempt id is required')
        const view = await account.cancelSignIn(attemptId)
        return { available: true, view }
      }
      case 'account-signout': {
        writeCheck()
        const account = accountService()
        if (account === undefined) throw refused('DeepSeek account is not available on this host')
        const view = await account.signOut(accountClientOf(body, rt))
        return { available: true, view }
      }
      case 'account-running-tasks': {
        const account = accountService()
        if (account === undefined) return { available: false, running: false }
        let running = false
        let unknown = false
        if (typeof account.hasRunningAccountTasks === 'function') {
          try {
            running = Boolean(await account.hasRunningAccountTasks())
          } catch {
            unknown = true
          }
        }
        if (!running) {
          for (const viewFn of [rt.workView, rt.roomWorkView, rt.agentWorkView, rt.turnsView]) {
            if (typeof viewFn !== 'function') continue
            try {
              const map = viewFn()
              if (map && typeof map === 'object' && Object.keys(map).length > 0) {
                running = true
                break
              }
            } catch {
              unknown = true
            }
          }
        }
        return { available: true, running, ...(unknown ? { unknown: true } : {}) }
      }
      case 'plugins-list': {
        const pm = pluginManagerService()
        if (pm === undefined) return { available: false, bundles: [], plugins: [] }
        const [rawBundles, rawPlugins] = await Promise.all([
          typeof pm.listBundles === 'function' ? pm.listBundles() : [],
          typeof pm.listPlugins === 'function' ? pm.listPlugins() : [],
        ])
        const bundleList = Array.isArray(rawBundles) ? rawBundles : []
        const pluginList = Array.isArray(rawPlugins) ? rawPlugins : []
        const bundleEntryIds = new Set()
        const bundleRowIds = new Set()
        for (const bundle of bundleList) {
          for (const row of bundle?.rows ?? []) {
            if (row?.entryId) bundleEntryIds.add(String(row.entryId))
            if (row?.rowId) bundleRowIds.add(String(row.rowId))
          }
        }
        const profile = profileContextService()
        const profileDir = typeof profile?.dir === 'string' && profile.dir.trim() !== '' ? profile.dir.trim() : null
        const patchPath = typeof profile?.patchPath === 'string' && profile.patchPath.trim() !== '' ? profile.patchPath.trim() : null
        const uiPluginsDir = resolveUiPluginsPath()

        const bundles = await Promise.all(bundleList.map(async (bundle) => {
          const extras = await inspectBundleSurface(bundle)
          return cleanBundle(bundle, extras)
        }))
        const plugins = pluginList.map((plugin) => {
          const id = String(plugin.entryId ?? plugin.id ?? '')
          const bareId = id.replace(/^include:/, '')
          const patchId = plugin.patchId !== undefined ? String(plugin.patchId) : ''
          const fromBundle = (id !== '' && bundleEntryIds.has(id))
            || (bareId !== '' && bundleRowIds.has(bareId))
            || (patchId !== '' && bundleRowIds.has(patchId))
            || (id !== '' && bundleRowIds.has(id))
          const isInternalModule = /^@deepseek-ai\/(?:dsh-|cordis-)|^cordis:|^dsbot-engine(?:\/|$)|^ds-bot(?:\/|$)|^@deepseek-ai\/ds-bot(?:\/|$)/i.test(String(plugin.moduleName ?? '').trim())
          const custom = !fromBundle && (!isInternalModule || Boolean(resolveLocalModulePath(plugin.moduleName, profileDir ?? '')))
          const extras = custom ? inspectCustomPlugin(plugin, profileDir ?? '') : {}
          return cleanPlugin(plugin, { custom, ...extras })
        })
        return {
          available: true,
          ...(profileDir ? { profileDir } : {}),
          ...(patchPath ? { patchPath } : {}),
          ...(uiPluginsDir ? { uiPluginsDir } : {}),
          bundles,
          plugins,
        }
      }
      case 'plugins-inventory': {
        const fiberPhaseOf = (phase, state) => {
          if (typeof phase === 'string' || phase === null) return phase
          if (state === 0) return 'pending'
          if (state === 1) return 'loading'
          if (state === 2) return 'active'
          if (state === 3) return 'failed'
          if (state === 5) return 'unloading'
          return null
        }
        const cleanInventoryEntry = entry => ({
          entryId: String(entry?.entryId ?? entry?.id ?? ''),
          moduleName: String(entry?.moduleName ?? ''),
          enabled: entry?.enabled !== false,
          fiberPhase: fiberPhaseOf(entry?.fiberPhase, entry?.fiberState),
          ...(typeof entry?.diagnostic === 'string' && entry.diagnostic !== '' ? { diagnostic: entry.diagnostic } : {}),
          ...(entry?.meta === undefined ? {} : { meta: entry.meta }),
        })
        const cleanPresetGroup = group => ({
          id: String(group?.id ?? ''),
          ...(typeof group?.name === 'string' && group.name !== '' ? { name: group.name } : {}),
          isDefault: Boolean(group?.isDefault),
          ...(typeof group?.broken === 'string' && group.broken !== '' ? { broken: group.broken } : {}),
          rows: Array.isArray(group?.rows)
            ? group.rows.map(row => ({
              entryId: row?.entryId === null || row?.entryId === undefined ? null : String(row.entryId),
              moduleName: String(row?.moduleName ?? ''),
              enabled: row?.enabled === 'conditional' ? 'conditional' : Boolean(row?.enabled),
              ...(typeof row?.condition === 'string' && row.condition !== '' ? { condition: row.condition } : {}),
              fiberPhase: fiberPhaseOf(row?.fiberPhase, row?.fiberState),
              ...(row?.meta === undefined ? {} : { meta: row.meta }),
            }))
            : [],
        })
        const svc = pluginInventoryService()
        if (svc !== undefined && typeof svc.list === 'function') {
          try {
            const snap = await svc.list()
            return {
              available: true,
              entries: Array.isArray(snap?.entries) ? snap.entries.map(cleanInventoryEntry) : [],
              agentPresets: Array.isArray(snap?.agentPresets) ? snap.agentPresets.map(cleanPresetGroup) : [],
            }
          } catch {}
        }
        const readFn = await loadPluginInventory()
        const loader = safeService('loader')
        if (typeof readFn === 'function' && loader && typeof loader.entries === 'function') {
          try {
            const snap = await readFn({ get: safeService, loader, baseUrl: ctx.baseUrl })
            return {
              available: true,
              entries: Array.isArray(snap?.entries) ? snap.entries.map(cleanInventoryEntry) : [],
              agentPresets: Array.isArray(snap?.agentPresets) ? snap.agentPresets.map(cleanPresetGroup) : [],
            }
          } catch {}
        }
        const pm = pluginManagerService()
        const presets = agentPresetsService()
        if (pm === undefined && presets === undefined) {
          return { available: false, entries: [], agentPresets: [] }
        }
        const [rawPlugins, rawCompositions] = await Promise.all([
          typeof pm?.listPlugins === 'function' ? pm.listPlugins() : [],
          typeof presets?.compositionInventory === 'function' ? presets.compositionInventory() : [],
        ])
        return {
          available: true,
          entries: Array.isArray(rawPlugins) ? rawPlugins.map(cleanInventoryEntry) : [],
          agentPresets: Array.isArray(rawCompositions) ? rawCompositions.map(cleanPresetGroup) : [],
        }
      }
      case 'plugins-open-ui-dir': {
        writeCheck()
        const dir = resolveUiPluginsPath()
        if (!dir) throw notFound('No UI plugins folder is available for this profile')
        await mkdir(dir, { recursive: true })
        if (typeof rt.openUiPluginsDir === 'function') {
          await rt.openUiPluginsDir(dir)
        } else {
          await openOsPath(dir, 'open', true)
        }
        return { ok: true, path: dir }
      }
      case 'plugins-exempt-version': {
        writeCheck()
        const pm = pluginManagerService()
        if (pm === undefined || typeof pm.setVersionExemption !== 'function') {
          throw refused('Version exemptions are not available on this host')
        }
        const target = typeof body.target === 'string' ? body.target.trim() : ''
        const runtimeVersion = typeof body.runtimeVersion === 'string' ? body.runtimeVersion.trim() : ''
        if (target === '' || runtimeVersion === '' || typeof body.enabled !== 'boolean') {
          throw invalid('Package version, runtime version, and enabled flag are required')
        }
        if (body.enabled && body.acceptRisk !== true) {
          throw refused('Explicit risk acknowledgement is required to exempt an incompatible plugin version')
        }
        return await pm.setVersionExemption(target, runtimeVersion, body.enabled, body.acceptRisk === true)
      }
      case 'plugins-toggle-bundle': {
        writeCheck()
        const pm = pluginManagerService()
        if (pm === undefined) throw refused('Plugin manager is not available on this host')
        const bundleName = typeof body.name === 'string' ? body.name.trim() : ''
        if (bundleName === '' || typeof body.enabled !== 'boolean') throw invalid('Bundle name and enabled flag are required')
        const res = await pm.setBundleEnabled(bundleName, body.enabled)
        await rt.reconcilePlugins?.().catch((error) => {
          rt.warn?.('ds-bot: reconcile after bundle toggle failed: %s', error)
        })
        return res
      }
      case 'plugins-toggle-plugin': {
        writeCheck()
        const pm = pluginManagerService()
        if (pm === undefined) throw refused('Plugin manager is not available on this host')
        const id = typeof body.id === 'string' ? body.id.trim() : ''
        if (id === '' || typeof body.enabled !== 'boolean') throw invalid('Plugin id and enabled flag are required')
        return await pm.setPluginEnabled(id, body.enabled)
      }
      case 'plugins-install': {
        writeCheck()
        const pm = pluginManagerService()
        if (pm === undefined) throw refused('Plugin manager is not available on this host')
        const spec = typeof body.spec === 'string' ? body.spec.trim() : ''
        // eslint-disable-next-line no-control-regex
        if (spec === '' || spec.length > MAX_SPEC_LENGTH || /[\x00-\x1f\x7f]/.test(spec)) {
          throw invalid('A valid plugin package spec is required')
        }
        return await pm.installBundle(spec, { enabled: body.enabled !== false })
      }
      case 'plugins-remove': {
        writeCheck()
        const pm = pluginManagerService()
        if (pm === undefined) throw refused('Plugin manager is not available on this host')
        const bundleName = typeof body.name === 'string' ? body.name.trim() : ''
        if (bundleName === '') throw invalid('Bundle name is required')
        return await pm.removeBundle(bundleName)
      }
      case 'presets-list':
        return await readPresetsRoster()
      case 'presets-read': {
        const presets = agentPresetsService()
        if (presets === undefined || typeof presets.readDocument !== 'function') {
          throw refused('Agent presets are not available on this host')
        }
        const id = typeof body.id === 'string' ? body.id.trim() : ''
        if (id === '' || id.length > 128) throw invalid('A preset id is required')
        try {
          const doc = await presets.readDocument(id)
          return {
            id: String(doc?.agentPreset ?? id),
            content: typeof doc?.content === 'string' ? doc.content : '',
            ...(typeof doc?.name === 'string' && doc.name !== '' ? { name: doc.name } : {}),
            ...(typeof doc?.description === 'string' && doc.description !== '' ? { description: doc.description } : {}),
          }
        } catch (error) {
          if (error?.code === 'agent-preset/not-found') {
            throw notFound(error.message || `Unknown agent preset "${id}"`)
          }
          throw error
        }
      }
      case 'presets-default': {
        writeCheck()
        const settings = settingsService()
        const presets = agentPresetsService()
        if (settings === undefined || presets === undefined) {
          throw refused('Agent presets cannot be updated on this host')
        }
        if (!settings.writable) throw refused('Engine settings are read-only in this profile')
        const target = body.id === null ? null : (typeof body.id === 'string' ? body.id.trim() : '')
        if (target === '') throw invalid('A preset id or null is required')
        let current = null
        if (target !== null) {
          current = await readPresetsRoster()
          const match = current.presets.find(entry => entry.id === target)
          if (match === undefined) throw notFound(`Unknown agent preset "${target}"`)
          if (match.broken !== undefined) throw refused(`Agent preset "${target}" cannot be selected: ${match.broken}`)
        }
        const expectedRevision = Number.isInteger(body.expectedRevision) ? body.expectedRevision : undefined
        const ops = target === null
          ? [{ op: 'unset', path: ['selectedDefault'] }]
          : [{ op: 'set', path: ['selectedDefault'], value: target }]
        try {
          await settings.mutate(AGENT_PRESET_SETTINGS_NS, ops, expectedRevision)
        } catch (error) {
          if (error?.code === 'SETTINGS_CONFLICT') {
            throw stale(error.message || 'Preset settings changed elsewhere; reload and try again')
          }
          throw error
        }
        if (current !== null) {
          const descriptor = settings.describe({ redactSecrets: true }).find(entry => String(entry.ns) === AGENT_PRESET_SETTINGS_NS)
          const revision = descriptor && Number.isInteger(descriptor.revision) ? descriptor.revision : current.revision
          return {
            available: true,
            writable: Boolean(settings.writable),
            revision,
            presets: current.presets.map(entry => ({ ...entry, isDefault: entry.id === target })),
          }
        }
        return await readPresetsRoster()
      }
      case 'archived-list': {
        await rt.load()
        const restorableIds = [...archivedIds()].reverse().filter(id => !ownedByTeam(id))
        const byId = restorableIds.length > 0 ? await passiveSessionMap(signal) : new Map()
        const sessions = restorableIds.map((id) => {
          const meta = byId.get(id)
          return {
            id,
            title: meta?.title || '',
            updatedAt: meta?.updatedAt ?? 0,
            kind: 'classic',
            ...(meta?.cwd ? { cwd: meta.cwd } : {}),
          }
        })
        return { sessions }
      }
      case 'archived-unarchive': {
        writeCheck()
        await rt.load()
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
        if (sessionId === '') throw invalid('A session id is required')
        if (!archivedIds().includes(sessionId)) throw notFound('This session is not archived')
        if (ownedByTeam(sessionId)) throw refused('Bot and group conversation segments cannot be restored into Classic mode')
        await ctx.workspaceRegistry.unarchiveSession(sessionId)
        dropPassiveCache()
        let adoptedAgentId = null
        const ownedByAgent = rt.agentOf?.(sessionId) !== undefined
        if (!ownedByAgent && body.adopt !== false) {
          const agent = Object.values(state.agents ?? {})[0]
          if (agent !== undefined && typeof rt.adoptAgentSession === 'function') {
            try {
              await rt.adoptAgentSession(agent.id, sessionId)
              adoptedAgentId = agent.id
            } catch { /* keep unarchived even if adoption declines */ }
          }
        }
        return { sessionId, restored: true, ...(adoptedAgentId ? { adoptedAgentId } : {}) }
      }
      case 'web-providers': {
        const web = webService()
        if (web === undefined || typeof web.listProviders !== 'function') {
          return { available: false, search: [], fetch: [] }
        }
        const raw = await web.listProviders()
        return {
          available: true,
          search: Array.isArray(raw?.search) ? raw.search.map(cleanWebProvider).filter(p => p.id !== '') : [],
          fetch: Array.isArray(raw?.fetch) ? raw.fetch.map(cleanWebProvider).filter(p => p.id !== '') : [],
        }
      }
      case 'credentials-describe': {
        const creds = credentialsService()
        if (creds === undefined || typeof creds.describe !== 'function') {
          return { available: false, views: {} }
        }
        const rawRefs = Array.isArray(body.refs) ? body.refs : (body.ref !== undefined ? [body.ref] : [])
        if (rawRefs.length === 0 || rawRefs.length > MAX_CREDENTIAL_REFS) {
          throw invalid('Credential describe requires 1 to 16 references')
        }
        const unique = [...new Set(rawRefs.map(validateCredentialRef))]
        const policy = await webCredentialPolicy()
        const accessByRef = new Map()
        for (const ref of unique) {
          accessByRef.set(ref, checkWebCredentialAccess(ref, policy, { forWrite: false }))
        }
        const views = {}
        for (const ref of unique) {
          const info = await creds.describe(ref)
          views[ref] = cleanCredentialInfo(info, accessByRef.get(ref))
        }
        return { available: true, views }
      }
      case 'credentials-set': {
        writeCheck()
        const settings = settingsService()
        if (settings !== undefined && !settings.writable) {
          throw refused('Engine settings are read-only in this profile')
        }
        const creds = credentialsService()
        if (creds === undefined || typeof creds.set !== 'function') {
          throw refused('Credential storage is not available on this host')
        }
        const ref = validateCredentialRef(body.ref)
        const policy = await webCredentialPolicy()
        checkWebCredentialAccess(ref, policy, { forWrite: true })
        const value = typeof body.value === 'string' ? body.value.trim() : ''
        if (value === '' || Buffer.byteLength(value, 'utf8') > MAX_CREDENTIAL_VALUE_BYTES) {
          throw invalid('A non-empty credential value is required')
        }
        if (typeof creds.describe === 'function') {
          const current = await creds.describe(ref)
          if (current?.writable === false) {
            throw refused(`Credential "${ref}" is managed externally and cannot be modified here`)
          }
        }
        await creds.set(ref, value)
        const info = typeof creds.describe === 'function' ? await creds.describe(ref) : { configured: true, writable: true }
        return { ref, ...cleanCredentialInfo(info) }
      }
      case 'credentials-unset': {
        writeCheck()
        const settings = settingsService()
        if (settings !== undefined && !settings.writable) {
          throw refused('Engine settings are read-only in this profile')
        }
        const creds = credentialsService()
        if (creds === undefined || typeof creds.unset !== 'function') {
          throw refused('Credential storage is not available on this host')
        }
        const ref = validateCredentialRef(body.ref)
        const policy = await webCredentialPolicy()
        checkWebCredentialAccess(ref, policy, { forWrite: true })
        if (typeof creds.describe === 'function') {
          const current = await creds.describe(ref)
          if (current?.writable === false || current?.source === 'env') {
            throw refused(`Credential "${ref}" is managed externally and cannot be cleared here`)
          }
        }
        await creds.unset(ref)
        const info = typeof creds.describe === 'function' ? await creds.describe(ref) : { configured: false, writable: true }
        return { ref, ...cleanCredentialInfo(info) }
      }
      case 'model-catalog': {
        const llm = llmService()
        if (llm !== undefined && typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
          const providers = llm.listProviders() ?? []
          let partial = false
          const groups = []
          for (const provider of providers) {
            if (!provider?.id) continue
            try {
              const rawModels = await llm.listModels(provider.id)
              const models = Array.isArray(rawModels)
                ? rawModels
                  .filter(model => typeof model?.id === 'string' && model.id !== '')
                  .map(model => ({ id: model.id, name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id }))
                : []
              if (models.length > 0) {
                groups.push({
                  id: String(provider.id),
                  name: typeof provider.name === 'string' && provider.name !== '' ? provider.name : String(provider.id),
                  models,
                })
              }
            } catch {
              partial = true
            }
          }
          return { available: true, partial, groups }
        }
        const cached = typeof rt.cachedCatalog === 'function' ? rt.cachedCatalog() : []
        const byProvider = new Map()
        for (const entry of cached ?? []) {
          const provider = typeof entry?.provider === 'string' ? entry.provider : ''
          const modelId = typeof entry?.id === 'string' && entry.id !== ''
            ? entry.id
            : (typeof entry?.ref === 'string' && provider && entry.ref.startsWith(`${provider}/`) ? entry.ref.slice(provider.length + 1) : '')
          if (!provider || !modelId) continue
          let group = byProvider.get(provider)
          if (!group) {
            group = { id: provider, name: String(entry.providerName ?? provider), models: [] }
            byProvider.set(provider, group)
          }
          group.models.push({ id: modelId, name: String(entry.name ?? modelId) })
        }
        return { available: byProvider.size > 0, partial: false, groups: [...byProvider.values()] }
      }
      case 'classic-sessions': {
        await rt.load()
        const agentIds = classicSessionIds()
        if (agentIds.size === 0) return { sessions: [] }
        const [byId, wsBySession] = await Promise.all([
          passiveSessionMap(signal),
          Promise.resolve(workspaceIdBySession()),
        ])
        const sessions = [...agentIds].map((id) => {
          const meta = byId.get(id)
          return {
            id,
            title: meta?.title ?? '',
            updatedAt: meta?.updatedAt ?? 0,
            running: meta?.running === true,
            blank: meta?.blank === true,
            ...(wsBySession.has(id) ? { workspaceId: wsBySession.get(id) } : {}),
          }
        })
        return { sessions }
      }
      case 'inactive-sessions-set': {
        writeCheck()
        await rt.load()
        const { days } = body
        if (days !== null && !INACTIVITY_DAYS.has(days)) throw invalid('Classic inactivity preview must be Off, 7, 30, or 90 days')
        const commit = () => {
          if (days === null) delete state.prefs.classicInactivityDays
          else state.prefs.classicInactivityDays = days
        }
        await rt.save({
          required: true,
          stage: () => {
            const prefs = state.prefs
            const hadValue = Object.hasOwn(prefs, 'classicInactivityDays')
            const previous = prefs.classicInactivityDays
            commit()
            return () => {
              if (hadValue) prefs.classicInactivityDays = previous
              else delete prefs.classicInactivityDays
            }
          },
          commit,
        })
        return { enabled: days !== null, days }
      }
      case 'inactive-sessions': {
        await rt.load()
        const days = state.prefs?.classicInactivityDays
        if (!INACTIVITY_DAYS.has(days)) return { enabled: false, days: null, sessions: [] }
        const result = { enabled: true, days, sessions: [] }
        if (classicSessionIds().size === 0 || rt.schedulesPending?.() === true) return result
        const [byId, scheduled] = await Promise.all([
          passiveSessionMap(signal),
          rt.blockedScheduleSessionIds?.(),
        ])
        if (rt.schedulesPending?.() === true) return result
        const archived = new Set(archivedIds())
        const workspaces = workspaceIdBySession()
        const now = Date.now()
        const cutoff = now - days * DAY_MS
        const timeout = AbortSignal.timeout(15_000)
        const historySignal = signal ? AbortSignal.any([signal, timeout]) : timeout
        for (const id of classicSessionIds()) {
          const meta = byId.get(id)
          if (meta?.activityHintAt === undefined || meta.activityHintAt >= cutoff
            || meta.running || meta.blank || meta.subagent || meta.awaitingInput
            || ownedByTeam(id) || archived.has(id) || scheduled?.has(id) || hasBlockedWork(id)) continue
          if (historySignal.aborted) break
          const activityAt = await sessionActivityAt(id, historySignal)
          if (activityAt === undefined || hasBlockedWork(id)) continue
          const updatedAt = Math.max(meta.activityHintAt, activityAt)
          if (updatedAt >= cutoff) continue
          result.sessions.push({
            id,
            title: meta.title,
            updatedAt,
            inactiveDays: Math.floor((now - updatedAt) / DAY_MS),
            ...(workspaces.has(id) ? { workspaceId: workspaces.get(id) } : {}),
            ...(meta.cwd ? { cwd: meta.cwd } : {}),
          })
        }
        signal?.throwIfAborted()
        if (timeout.aborted) throw refused('Classic inactivity preview timed out')
        if (rt.schedulesPending?.() === true) return { ...result, sessions: [] }
        result.sessions.sort((a, b) => a.updatedAt - b.updatedAt)
        return result
      }
      default:
        throw notFound(`Unknown endpoint engine-${name}`)
    }
  }
}
