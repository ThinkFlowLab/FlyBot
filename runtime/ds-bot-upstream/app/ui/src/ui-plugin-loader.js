// Loads and hot-reloads external desktop UI & theme plugins exposed by `dsbot-engine`
// at `/api/ui-plugins/manifest` (local `<DSH_HOME>/ui-plugins/` folders, enabled profile
// bundles declaring `dsBot.ui`, and third-party DSH Web `dsh.client` plugins).
import { useCallback, useSyncExternalStore } from 'react'
import { pluginRuntime as defaultRuntime, prepareExternalServices } from './plugin-runtime.js'

const MANIFEST_URL = '/api/ui-plugins/manifest'
const CONSENT_URL = '/api/ui-plugins/consent'

let dshBridgePromise = null
function loadDshBridge() {
  dshBridgePromise ??= import('./dsh-client-bridge.js')
  return dshBridgePromise
}

const state = {
  uiPluginsDir: null,
  loaded: false,
  error: '',
}
let metaSnapshot = Object.freeze({ ...state })
const listeners = new Set()
const mounted = new Map()
const pluginEpochs = new Map()
// Single FIFO async queue so full refreshes and targeted retries never cancel each other.
let queueTail = Promise.resolve()
let pendingDefaultLoad = null
let resetGeneration = 0

function emitMeta() {
  metaSnapshot = Object.freeze({ ...state })
  for (const listener of Array.from(listeners)) {
    try { listener() } catch { /* listener failure */ }
  }
}

function defaultModuleImporter(specifier) {
  return import(/* @vite-ignore */ specifier)
}

function descriptorSignature(desc, epoch) {
  return JSON.stringify({
    epoch,
    id: desc.id,
    name: desc.name,
    source: desc.source,
    kind: desc.kind,
    url: desc.url ?? null,
    assetsBase: desc.assetsBase ?? null,
    clientDir: desc.clientDir ?? null,
    packageName: desc.packageName ?? null,
    theme: desc.theme ?? null,
    pages: desc.pages ?? [],
    inject: desc.inject ?? [],
    gateStatus: desc.gateStatus ?? null,
    consentRequired: desc.consentRequired === true,
    consentDrifted: desc.consentDrifted === true,
    killed: desc.killed === true,
    contentHash: desc.contentHash ?? null,
    error: desc.error ?? null,
  })
}

function registerDescriptor(runtime, desc, epoch, importer, dshLoader) {
  const base = {
    id: desc.id,
    name: desc.name || desc.id,
    source: desc.source || 'local',
    kind: desc.kind || (desc.url ? 'esm' : 'theme'),
    external: true,
    ...(desc.packageName ? { packageName: desc.packageName } : {}),
    ...(desc.dir ? { dir: desc.dir } : {}),
    ...(desc.gateStatus ? { gateStatus: desc.gateStatus } : {}),
    ...(desc.consentRequired ? { consentRequired: true } : {}),
    ...(desc.consentDrifted ? { consentDrifted: true } : {}),
    ...(desc.killed ? { killed: true } : {}),
    pages: Array.isArray(desc.pages) ? desc.pages : [],
    inject: Array.isArray(desc.inject) ? desc.inject : [],
  }

  if (typeof desc.error === 'string' && desc.error.trim() !== '') {
    return runtime.use({ ...base, initialError: desc.error.trim() })
  }

  if (desc.kind === 'dsh-client' && desc.url) {
    const versionedUrl = epoch > 0
      ? `${desc.url}${desc.url.includes('?') ? '&' : '?'}v=${epoch}`
      : desc.url
    return runtime.use({
      ...base,
      kind: 'dsh-client',
      load: async ({ bust, attempt }) => {
        const bridge = dshLoader ?? await loadDshBridge()
        if (epoch > 0 || attempt > 0) {
          bridge.invalidateDshClientPlugin?.(desc.packageName || desc.id)
          bridge.invalidate?.(desc.packageName || desc.id)
        }
        return bridge.loadDshClientPlugin(desc, { url: bust(versionedUrl), runtime })
      },
    })
  }

  if (desc.url) {
    const versionedUrl = epoch > 0
      ? `${desc.url}${desc.url.includes('?') ? '&' : '?'}v=${epoch}`
      : desc.url
    if (desc.theme) {
      return runtime.use({
        ...base,
        load: async ({ bust }) => {
          const mod = await importer(bust(versionedUrl))
          const fn = typeof mod === 'function'
            ? mod
            : (typeof mod?.apply === 'function' ? mod.apply : (typeof mod?.default === 'function' ? mod.default : null))
          if (typeof fn !== 'function') {
            throw new TypeError(`UI plugin "${desc.id}" module did not export an apply function`)
          }
          return (ctx) => {
            ctx.theme(desc.theme.id, desc.theme)
            return fn(ctx)
          }
        },
      })
    }
    return runtime.use({ ...base, url: versionedUrl })
  }

  if (desc.theme) {
    return runtime.use({ ...base, kind: 'theme' }, (ctx) => {
      ctx.theme(desc.theme.id, desc.theme)
    })
  }

  return runtime.use({ ...base, initialError: 'UI plugin manifest has neither entry nor theme.' })
}

export function syncExternalUiPlugins(runtime = defaultRuntime, {
  fetchImpl = globalThis.fetch,
  importer = defaultModuleImporter,
  dshLoader = null,
  forceReload = false,
  onlyId = null,
} = {}) {
  if (typeof fetchImpl !== 'function') return Promise.resolve(metaSnapshot)
  const myGen = resetGeneration
  const targetId = typeof onlyId === 'string' && onlyId.trim() !== '' ? onlyId.trim() : null

  const run = async () => {
    if (myGen !== resetGeneration) return metaSnapshot
    try {
      const res = await fetchImpl(MANIFEST_URL, { cache: 'no-store' })
      if (myGen !== resetGeneration) return metaSnapshot
      if (!res.ok) {
        if (res.status !== 404) {
          state.error = `HTTP ${res.status}`
          emitMeta()
        }
        return metaSnapshot
      }
      const payload = await res.json()
      if (myGen !== resetGeneration) return metaSnapshot

      state.uiPluginsDir = typeof payload?.uiPluginsDir === 'string' && payload.uiPluginsDir.trim() !== ''
        ? payload.uiPluginsDir.trim()
        : null
      state.loaded = true
      state.error = ''

      const incoming = Array.isArray(payload?.plugins) ? payload.plugins : []
      if (incoming.length > 0) {
        await prepareExternalServices(runtime)
        if (myGen !== resetGeneration) return metaSnapshot
      }
      if (targetId !== null) {
        // Targeted retry: only touch the specified plugin so healthy external plugins stay mounted.
        const match = incoming.find(desc => desc && desc.id === targetId)
        const prev = mounted.get(targetId)
        if (!match) {
          if (prev) {
            try { prev.dispose() } catch { /* ignore */ }
            mounted.delete(targetId)
          }
          pluginEpochs.delete(targetId)
          emitMeta()
          return metaSnapshot
        }
        const nextEpoch = (pluginEpochs.get(targetId) ?? 0) + 1
        pluginEpochs.set(targetId, nextEpoch)
        if (prev) {
          try { prev.dispose() } catch { /* ignore */ }
          mounted.delete(targetId)
        }
        const dispose = registerDescriptor(runtime, match, nextEpoch, importer, dshLoader)
        mounted.set(targetId, { sig: descriptorSignature(match, nextEpoch), dispose })
        emitMeta()
        return metaSnapshot
      }

      const nextIds = new Set()
      for (const desc of incoming) {
        if (!desc || typeof desc.id !== 'string' || desc.id.trim() === '') continue
        nextIds.add(desc.id)
        const prevEpoch = pluginEpochs.get(desc.id) ?? 0
        const epoch = forceReload ? prevEpoch + 1 : prevEpoch
        if (forceReload) pluginEpochs.set(desc.id, epoch)
        const sig = descriptorSignature(desc, epoch)
        const prev = mounted.get(desc.id)
        if (prev && prev.sig === sig) continue
        if (prev) {
          try { prev.dispose() } catch { /* ignore */ }
          mounted.delete(desc.id)
        }
        const dispose = registerDescriptor(runtime, desc, epoch, importer, dshLoader)
        mounted.set(desc.id, { sig, dispose })
      }
      for (const [id, entry] of Array.from(mounted.entries())) {
        if (!nextIds.has(id)) {
          try { entry.dispose() } catch { /* ignore */ }
          mounted.delete(id)
          pluginEpochs.delete(id)
        }
      }
      emitMeta()
    } catch (error) {
      if (myGen !== resetGeneration) return metaSnapshot
      state.error = error?.message ?? String(error)
      emitMeta()
    }
    return metaSnapshot
  }

  const task = queueTail.then(run, run)
  queueTail = task.then(() => {}, () => {})
  return task
}

export function loadExternalUiPlugins(runtime = defaultRuntime, options = {}) {
  if (pendingDefaultLoad !== null) return pendingDefaultLoad
  const gen = resetGeneration
  const task = syncExternalUiPlugins(runtime, options)
  const wrapped = task.finally(() => {
    if (gen === resetGeneration && pendingDefaultLoad === wrapped) pendingDefaultLoad = null
  })
  pendingDefaultLoad = wrapped
  return wrapped
}

export function reloadExternalUiPlugins(runtime = defaultRuntime, options = {}) {
  const onlyId = typeof options?.onlyId === 'string' && options.onlyId.trim() !== '' ? options.onlyId.trim() : null
  return syncExternalUiPlugins(runtime, { ...options, forceReload: onlyId === null, onlyId })
}

export async function approveExternalUiPlugin(id, runtime = defaultRuntime, {
  fetchImpl = globalThis.fetch,
  importer = defaultModuleImporter,
  dshLoader = null,
} = {}) {
  const targetId = typeof id === 'string' ? id.trim() : ''
  if (!targetId) throw new Error('Missing UI plugin id.')
  if (typeof fetchImpl !== 'function') throw new Error('Fetch is unavailable.')
  const res = await fetchImpl(CONSENT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: targetId }),
    cache: 'no-store',
  })
  const payload = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(payload?.error || `HTTP ${res.status}`)
  }
  await syncExternalUiPlugins(runtime, { fetchImpl, importer, dshLoader, onlyId: targetId })
  return payload
}

export function resetExternalUiPluginsForTest() {
  resetGeneration += 1
  for (const entry of mounted.values()) {
    try { entry.dispose() } catch { /* ignore */ }
  }
  mounted.clear()
  pluginEpochs.clear()
  state.uiPluginsDir = null
  state.loaded = false
  state.error = ''
  queueTail = Promise.resolve()
  pendingDefaultLoad = null
  emitMeta()
}

export function getUiPluginsMeta() {
  return metaSnapshot
}

export function useUiPluginsMeta() {
  const subscribe = useCallback((listener) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }, [])
  return useSyncExternalStore(subscribe, getUiPluginsMeta, getUiPluginsMeta)
}
