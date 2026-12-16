// Lazy compatibility runtime for standard third-party DSH Web client plugins (`dsh.client`).
// This module is dynamically imported by `ui-plugin-loader.js` ONLY when `/api/ui-plugins/manifest`
// contains a `kind: 'dsh-client'` plugin, keeping zero eager bytes in the desktop first-load bundle.
import * as React from 'react'
import * as ReactJsxRuntime from 'react/jsx-runtime'
import * as ReactDom from 'react-dom'
import * as ReactDomClient from 'react-dom/client'
import * as Cordis from '@deepseek-ai/cordis'
import * as DshClientStore from './dsh-client-store-compat.js'
import * as DshClientUiSlots from '@deepseek-ai/dsh-client-ui-slots'
import { noteClientError } from '../../../ds-bot/src/client/diagnostics.js'
import { getAppLocale } from './locale.js'
import * as OwnPrimitives from './primitives.js'

const CLIENT_CHUNK_RE = /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/
const CHANNEL_RE = /^\/[A-Za-z0-9._~-]+$/
const ENDPOINT_SEGMENT_RE = /^[A-Za-z0-9_$.-]+$/

const DSH_TOKEN_BRIDGE_CSS = `
html body {
  --dsw-font-family: var(--bt-font, system-ui, -apple-system, sans-serif);
  --dsw-font-markdown-code-font-family: var(--bt-mono, ui-monospace, SFMono-Regular, monospace);
  --dsw-font-xs-13: 13px;
  --dsw-font-markdown-base: 14px;
  --dsw-font-markdown-base-strong: 600;
  --dsw-font-markdown-code: 13px;
  --dsw-font-markdown-code-block: 13px;
  --dsw-font-markdown-h1: 20px;
  --dsw-font-markdown-h2: 17px;
  --dsw-font-markdown-h3: 15px;
  --dsw-font-markdown-h4: 14px;
  --dsw-font-markdown-table: 13px;
  --dsw-font-markdown-table-head: 13px;
  --dsw-radius-xs: 4px;
  --dsw-radius-sm: 6px;
  --dsw-radius-md: 8px;
  --dsw-radius-lg: 12px;
  --dsw-radius-xl: 16px;
  --dsw-radius-panel: 12px;
  --dsw-focus-ring-width: 2px;
  --dsw-focus-ring-color: var(--bt-accent);
  --dsw-alias-bg-base: var(--bt-main);
  --dsw-alias-bg-layer-1: var(--bt-sidebar);
  --dsw-alias-bg-layer-2: var(--bt-card);
  --dsw-alias-bg-layer-3: var(--bt-hover);
  --dsw-alias-bg-layer-4: var(--bt-active);
  --dsw-alias-bg-mask-1: color-mix(in srgb, var(--bt-ink) 32%, transparent);
  --dsw-alias-bg-module-platform: var(--bt-card);
  --dsw-alias-bg-skeleton: var(--bt-hover);
  --dsw-alias-border-l1: var(--bt-line);
  --dsw-alias-border-l2: var(--bt-line-2);
  --dsw-alias-border-l2-darkmode-thin: var(--bt-line);
  --dsw-alias-border-l3: var(--bt-line-2);
  --dsw-alias-border-l4: var(--bt-line-2);
  --dsw-alias-brand-primary: var(--bt-accent);
  --dsw-alias-link: var(--bt-accent);
  --dsw-alias-label-primary: var(--bt-ink);
  --dsw-alias-label-primary-foreground: #fff;
  --dsw-alias-label-secondary: var(--bt-ink-2);
  --dsw-alias-label-tertiary: var(--bt-ink-3);
  --dsw-alias-label-caption: var(--bt-ink-3);
  --dsw-alias-label-dimmed: var(--bt-ink-3);
  --dsw-alias-label-error: var(--bt-danger);
  --dsw-alias-label-shimmer: var(--bt-ink-2);
  --dsw-alias-button-primary-fill: var(--bt-accent);
  --dsw-alias-button-primary-hover: color-mix(in srgb, var(--bt-accent) 88%, var(--bt-ink));
  --dsw-alias-button-ghost-active-fill: var(--bt-active);
  --dsw-alias-button-ghost-active-border: var(--bt-line-2);
  --dsw-alias-button-tool-bar-fill: var(--bt-hover);
  --dsw-alias-button-tool-bar-hover: var(--bt-active);
  --dsw-alias-interactive-bg-hover: var(--bt-hover);
  --dsw-alias-interactive-bg-active: var(--bt-active);
  --dsw-alias-interactive-bg-hover-danger: var(--bt-danger-soft);
  --dsw-alias-state-business-primary: var(--bt-accent);
  --dsw-alias-state-error-primary: var(--bt-danger);
  --dsw-alias-state-idle-primary: var(--bt-ink-3);
  --dsw-alias-state-success-primary: var(--bt-ok, #16a34a);
  --dsw-alias-state-success-tertiary: color-mix(in srgb, var(--bt-ok, #16a34a) 14%, transparent);
  --dsw-alias-state-warn-primary: var(--bt-warn, #d97706);
  --dsw-alias-state-warn-label: var(--bt-warn, #d97706);
  --dsw-alias-state-warn-tertiary: color-mix(in srgb, var(--bt-warn, #d97706) 14%, transparent);
  --dsw-alias-hovercard-bg: var(--bt-card);
  --dsw-alias-hovercard-label-primary: var(--bt-ink);
  --dsw-alias-tooltip-bg: var(--bt-ink);
  --dsw-alias-tooltip-label: var(--bt-main);
  --dsw-alias-tooltip-key-bg: color-mix(in srgb, var(--bt-main) 18%, transparent);
  --dsw-alias-toast-bg: var(--bt-card);
  --dsw-alias-toast-label: var(--bt-ink);
  --dsw-alias-toast-action: var(--bt-accent);
  --dsw-alias-switch-thumb: #fff;
  --dsw-alias-menu-group-header-fill: var(--bt-sidebar);
  --dsw-alias-menu-icon: var(--bt-ink-2);
  --dsw-alias-markdown-code-block: color-mix(in srgb, var(--bt-ink) 4%, var(--bt-main));
  --dsw-alias-markdown-code-block-banner: color-mix(in srgb, var(--bt-ink) 6%, var(--bt-main));
  --dsw-alias-markdown-inline-code: var(--bt-hover);
  --dsw-alias-code-diff-added: color-mix(in srgb, var(--bt-ok, #16a34a) 16%, transparent);
  --dsw-alias-code-diff-deleted: color-mix(in srgb, var(--bt-danger) 16%, transparent);
  --dsw-alias-file-diff-added-bg: color-mix(in srgb, var(--bt-ok, #16a34a) 14%, transparent);
  --dsw-alias-file-diff-added-marker: var(--bt-ok, #16a34a);
  --dsw-alias-file-diff-deleted-bg: color-mix(in srgb, var(--bt-danger) 14%, transparent);
  --dsw-alias-file-diff-deleted-marker: var(--bt-danger);
  --dsw-alias-json-tree-hover: var(--bt-hover);
  --dsw-alias-json-tree-icon: var(--bt-ink-3);
  --dsw-alias-json-tree-keyword: var(--bt-accent);
  --dsw-alias-json-tree-number: var(--bt-warn, #d97706);
  --dsw-alias-json-tree-property: var(--bt-ink);
  --dsw-alias-json-tree-punctuation: var(--bt-ink-3);
  --dsw-alias-json-tree-string: var(--bt-ok, #16a34a);
  --dsw-alias-scrollbar-bg-l2: var(--bt-line-2);
  --dsw-alias-scrollbar-hover-l2: var(--bt-ink-3);
  --dsw-specific-bubble: var(--bt-card);
  --dsw-specific-input-major: var(--bt-card);
  --dsw-specific-menu: var(--bt-card);
  --dsw-menu-surface-fill: var(--bt-card);
  --dsw-menu-backdrop-filter: blur(16px);
  --dsw-mask-blur: blur(4px);
  --dsw-elevation-stroke-color: var(--bt-line);
  --dsw-elevation-soft: 0 2px 8px color-mix(in srgb, var(--bt-ink) 8%, transparent);
  --dsw-elevation-panel: var(--bt-dialog-shadow, 0 8px 24px rgba(0, 0, 0, .14));
  --dsw-elevation-prominent: var(--bt-dialog-shadow, 0 12px 32px rgba(0, 0, 0, .2));
  --dsw-shadow-lv3: var(--bt-dialog-shadow, 0 12px 32px rgba(0, 0, 0, .2));
  --dsw-static-amber-400: #fbbf24;
  --dsw-static-amber-500: #f59e0b;
  --dsw-static-deepseek-450: #4d6bfe;
  --dsw-static-deepseek-500: #3b5bfd;
  --dsw-static-green-500: #22c55e;
  --dsw-static-neutral-bluish-300: #94a3b8;
  --dsw-static-red-600: #dc2626;
}
html body[data-ds-dark-theme] {
  --dsw-alias-bg-mask-1: rgba(0, 0, 0, .56);
  --dsw-elevation-soft: 0 2px 10px rgba(0, 0, 0, .32);
}
`

export function stripClientSuffix(spec) {
  return typeof spec === 'string' && spec.endsWith('/client') ? spec.slice(0, -7) : spec
}

export function ensureDshTokenStyles(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc?.head) return
  if (doc.head.querySelector('style[data-dsb-dsh-tokens]')) return
  const style = doc.createElement('style')
  style.setAttribute('data-dsb-dsh-tokens', '1')
  style.textContent = DSH_TOKEN_BRIDGE_CSS
  doc.head.append(style)
}

function untaggedStyles(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return new Set()
  return new Set(doc.querySelectorAll('style:not([data-plugin])'))
}

function claimStyles(ownerId, before, doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return
  for (const el of untaggedStyles(doc)) {
    if (!before.has(el) && !el.hasAttribute('data-dsb-dsh-tokens')) {
      el.setAttribute('data-plugin', ownerId)
    }
  }
}

export function removeOwnedPluginStyles(ownerId, doc = typeof document !== 'undefined' ? document : null) {
  if (!doc || !ownerId) return
  for (const el of doc.querySelectorAll('style[data-plugin]')) {
    if (el.getAttribute('data-plugin') === ownerId) el.remove()
  }
}

function randomRpcId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID()
  return `rpc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function assertRpcTarget(channel, endpoint) {
  if (typeof channel !== 'string' || !CHANNEL_RE.test(channel)) {
    throw new TypeError(`dsh-bridge: invalid RPC channel ${JSON.stringify(channel)}`)
  }
  if (typeof endpoint !== 'string' || endpoint === '') {
    throw new TypeError(`dsh-bridge: invalid RPC endpoint ${JSON.stringify(endpoint)}`)
  }
  const segments = endpoint.split('/')
  if (segments.some(seg => !ENDPOINT_SEGMENT_RE.test(seg))) {
    throw new TypeError(`dsh-bridge: invalid RPC endpoint ${JSON.stringify(endpoint)}`)
  }
}

function createStaticObservable(initial) {
  const listeners = new Set()
  let value = initial
  return {
    getSnapshot: () => value,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next) {
      if (Object.is(value, next)) return
      value = next
      for (const listener of Array.from(listeners)) {
        try { listener() } catch { /* ignore */ }
      }
    },
  }
}

/**
 * Create a browser DSH Connection unary RPC caller matching `@deepseek-ai/dsh-client-connection`'s wire format.
 */
export function createDshConnectionRpc(fetchImpl = globalThis.fetch) {
  const send = (input, init) => {
    if (typeof fetchImpl !== 'function') {
      return Promise.reject(new Error('dsh-bridge: fetch is unavailable'))
    }
    return fetchImpl(input, init)
  }
  return {
    async call(channel, endpoint, payload, signal) {
      assertRpcTarget(channel, endpoint)
      const rpcId = randomRpcId()
      const route = `${channel}/${endpoint}`.slice(1)
      const response = await send(route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId,
          method: endpoint,
          payload,
        }),
        ...(signal === undefined ? {} : { signal }),
      })
      if (!response.ok) {
        throw new Error(`transport failure for ${channel}/${endpoint}: HTTP ${response.status}`)
      }
      const envelope = await response.json()
      signal?.throwIfAborted?.()
      if (!envelope || envelope.type !== 'server-response' || envelope.rpcId !== rpcId || !envelope.result) {
        throw new Error(`invalid RPC response envelope for ${endpoint}`)
      }
      return envelope.result
    },
  }
}

function makeRemoteError(err) {
  const message = typeof err?.message === 'string' && err.message !== '' ? err.message : 'Remote call failed'
  const error = new Error(message)
  if (err && typeof err === 'object') {
    if (err.code !== undefined) error.code = err.code
    if (err.details !== undefined) error.details = err.details
  }
  return error
}

/**
 * Create a DSH `ctx.remote` facade backed by `connection.rpc.call('/api', '<ns>/<method>', ...)`.
 * Supports both generated `$mount(contribution)` namespaces and dynamic `remote.<ns>.<method>(payload)` calls.
 */
export function createDshRemote(rpc) {
  const namespaces = new Map()
  const eventListeners = new Map()

  const invoke = async (namespace, method, payload, signal) => {
    const result = await rpc.call('/api', `${namespace}/${method}`, payload, signal)
    if (result?.ok) return result.value
    throw makeRemoteError(result?.error)
  }

  const getNamespaceProxy = (namespace) => {
    let nsObj = namespaces.get(namespace)
    if (nsObj) return nsObj
    const installed = Object.create(null)
    nsObj = new Proxy(installed, {
      get(target, prop) {
        if (typeof prop === 'symbol' || prop === 'then') return target[prop]
        if (prop in target) return target[prop]
        const method = String(prop)
        return (payload, options) => invoke(namespace, method, payload, options?.signal ?? (options instanceof AbortSignal ? options : undefined))
      },
    })
    namespaces.set(namespace, nsObj)
    return nsObj
  }

  const hostFacts = {
    get home() { return undefined },
    get isLoopback() {
      const hostname = typeof globalThis.location?.hostname === 'string' ? globalThis.location.hostname : '127.0.0.1'
      return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1'
    },
  }

  const base = {
    $host: hostFacts,
    $on(event, listener) {
      if (typeof listener !== 'function') return () => {}
      let set = eventListeners.get(event)
      if (!set) {
        set = new Set()
        eventListeners.set(event, set)
      }
      set.add(listener)
      return () => { set.delete(listener) }
    },
    $mount(contribution) {
      const descriptors = Array.isArray(contribution)
        ? contribution
        : (Array.isArray(contribution?.descriptors) ? contribution.descriptors : [])
      const mounted = []
      for (const desc of descriptors) {
        if (!desc?.namespace || !desc?.method) continue
        const ns = getNamespaceProxy(desc.namespace)
        const fn = (payload, options) => invoke(
          desc.namespace,
          desc.method,
          payload,
          options?.signal ?? (options instanceof AbortSignal ? options : undefined),
        )
        ns[desc.method] = fn
        mounted.push([ns, desc.method, fn])
      }
      return () => {
        for (const [ns, method, fn] of mounted) {
          if (ns[method] === fn) delete ns[method]
        }
      }
    },
  }

  return new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop]
      if (typeof prop === 'symbol' || prop === 'then') return undefined
      return getNamespaceProxy(String(prop))
    },
  })
}

function createThemeBridge(doc = typeof document !== 'undefined' ? document : null) {
  const readMode = () => (doc?.body?.hasAttribute?.('data-ds-dark-theme') ? 'dark' : 'light')
  const mode = createStaticObservable(readMode())
  let observer = null
  if (doc?.body && typeof globalThis.MutationObserver === 'function') {
    observer = new globalThis.MutationObserver(() => { mode.set(readMode()) })
    observer.observe(doc.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
  }
  return {
    service: {
      mode,
      getSnapshot: mode.getSnapshot,
      subscribe: mode.subscribe,
    },
    dispose() {
      observer?.disconnect()
      observer = null
    },
  }
}

let cachedPrimitivesPromise = null
async function loadDshPrimitives() {
  if (!cachedPrimitivesPromise) {
    cachedPrimitivesPromise = import('./dsh-client-primitives-entry.js').catch(() => OwnPrimitives)
  }
  return cachedPrimitivesPromise
}

function defaultLoadScript(url) {
  if (typeof document === 'undefined' || !document.head) {
    return Promise.reject(new Error(`dsh-bridge: cannot load script ${url} without a DOM document`))
  }
  return new Promise((resolve, reject) => {
    const el = document.createElement('script')
    el.async = true
    el.src = url
    el.addEventListener('load', () => { el.remove(); resolve() }, { once: true })
    el.addEventListener('error', () => {
      el.remove()
      reject(new Error(`dsh-bridge: bundle script ${url} failed to load`))
    }, { once: true })
    document.head.append(el)
  })
}

function resolvePluginAssetUrl(descriptor, reference) {
  if (typeof reference !== 'string' || reference.trim() === '') return ''
  const raw = reference.trim()
  if (/^(?:https?:|data:|blob:)/i.test(raw)) return raw
  const base = descriptor?.assetsBase
  if (typeof base !== 'string' || base === '') return raw
  const cleaned = raw
    .replace(/^\/?plugins\/(?:@[^/]+\/[^/]+|[^@/][^/]*)\//, '')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
  const encoded = cleaned.split('/').filter(Boolean).map(encodeURIComponent).join('/')
  return `${base}${encoded}`
}

function resolveChunkUrl(descriptor, fileName) {
  const base = descriptor?.assetsBase ?? ''
  const dir = descriptor?.clientDir ? `${descriptor.clientDir.replace(/^\/+|\/+$/g, '')}/` : ''
  const rel = `${dir}${fileName}`
  const encoded = rel.split('/').filter(Boolean).map(encodeURIComponent).join('/')
  return `${base}${encoded}`
}

/**
 * Create an isolated DSH `window.__ModuleLoader__` registry + plugin loader.
 */
export function createDshClientLoader({
  targetGlobal = globalThis,
  scriptLoader = defaultLoadScript,
  fetchImpl = globalThis.fetch,
  seedOverrides = null,
} = {}) {
  const factories = new Map()
  const loadCache = new Map()
  const descriptors = new Map()
  const pendingScripts = new Map()
  const materializing = new Set()

  const installGlobalLoader = () => {
    const register = (registration) => {
      if (!registration || typeof registration.id !== 'string' || typeof registration.factory !== 'function') {
        throw new TypeError('dsh-bridge: __ModuleLoader__.load requires { id, factory }')
      }
      const ownerId = stripClientSuffix(registration.id)
      if (registration.chunk !== undefined && !CLIENT_CHUNK_RE.test(registration.chunk)) {
        throw new Error(`dsh-bridge: invalid package-local chunk ${JSON.stringify(registration.chunk)}`)
      }
      const key = registration.chunk === undefined ? ownerId : `${ownerId}/${registration.chunk}`
      factories.set(key, { factory: registration.factory })
    }
    const existing = targetGlobal.__ModuleLoader__
    if (existing && Array.isArray(existing.pendingQueue)) {
      const queued = existing.pendingQueue.splice(0)
      for (const item of queued) {
        try { register(item) } catch { /* ignore stale queued item */ }
      }
    }
    targetGlobal.__ModuleLoader__ = {
      mode: 'live',
      load: register,
    }
  }

  let seedsPromise = null
  const getSeeds = () => {
    seedsPromise ??= (async () => {
      const primitives = seedOverrides?.['@deepseek-ai/dsh-client-ui-primitives'] ?? await loadDshPrimitives()
      const baseSeeds = new Map([
        ['react', React],
        ['react/jsx-runtime', ReactJsxRuntime],
        ['react-dom', ReactDom],
        ['react-dom/client', ReactDomClient],
        ['@deepseek-ai/cordis', Cordis],
        ['@deepseek-ai/dsh-client-store', DshClientStore],
        ['@deepseek-ai/dsh-client-ui-slots', DshClientUiSlots],
        ['@deepseek-ai/dsh-client-ui-primitives', primitives],
      ])
      if (seedOverrides && typeof seedOverrides === 'object') {
        for (const [key, value] of Object.entries(seedOverrides)) {
          baseSeeds.set(key, value)
        }
      }
      return baseSeeds
    })()
    return seedsPromise
  }

  const loadScriptOnce = (url) => {
    let pending = pendingScripts.get(url)
    if (!pending) {
      pending = Promise.resolve().then(() => scriptLoader(url)).finally(() => {
        pendingScripts.delete(url)
      })
      pendingScripts.set(url, pending)
    }
    return pending
  }

  const materialize = (key, ownerId, seeds) => {
    const cached = loadCache.get(key)
    if (cached !== undefined) return cached
    const registered = factories.get(key)
    if (!registered) {
      throw new Error(`dsh-bridge: no registered factory for "${key}"`)
    }
    if (materializing.has(key)) {
      throw new Error(`dsh-bridge: require cycle through "${key}"`)
    }
    materializing.add(key)
    const before = untaggedStyles()
    try {
      const requireFn = (spec) => {
        if (seeds.has(spec)) return seeds.get(spec)
        const normalized = stripClientSuffix(spec)
        if (seeds.has(normalized)) return seeds.get(normalized)
        const hit = loadCache.get(normalized)
        if (hit !== undefined) return hit
        if (factories.has(normalized)) return materialize(normalized, normalized, seeds)
        throw new Error(`dsh-bridge: require("${spec}") is not available in DS Bot desktop`)
      }
      requireFn.asset = (ref) => resolvePluginAssetUrl(descriptors.get(ownerId), ref)
      requireFn.async = async (spec) => {
        if (typeof spec === 'string' && spec.startsWith('./')) {
          const fileName = spec.slice(2)
          if (!CLIENT_CHUNK_RE.test(fileName)) {
            throw new Error(`dsh-bridge: invalid chunk request ${JSON.stringify(spec)}`)
          }
          const chunkKey = `${ownerId}/${fileName}`
          if (loadCache.has(chunkKey)) return loadCache.get(chunkKey)
          if (!factories.has(chunkKey)) {
            const desc = descriptors.get(ownerId)
            const chunkUrl = resolveChunkUrl(desc, fileName)
            await loadScriptOnce(chunkUrl)
            if (!factories.has(chunkKey)) {
              throw new Error(`dsh-bridge: chunk ${chunkUrl} loaded without registering "${chunkKey}"`)
            }
          }
          return materialize(chunkKey, ownerId, seeds)
        }
        return requireFn(spec)
      }
      const exportsObj = registered.factory(requireFn)
      claimStyles(ownerId, before)
      loadCache.set(key, exportsObj)
      return exportsObj
    } catch (error) {
      claimStyles(ownerId, before)
      removeOwnedPluginStyles(ownerId)
      throw error
    } finally {
      materializing.delete(key)
    }
  }

  const invalidate = (packageName) => {
    const normalized = stripClientSuffix(packageName)
    if (!normalized) return
    for (const key of Array.from(factories.keys())) {
      if (key === normalized || key.startsWith(`${normalized}/client.`)) factories.delete(key)
    }
    for (const key of Array.from(loadCache.keys())) {
      if (key === normalized || key.startsWith(`${normalized}/client.`)) loadCache.delete(key)
    }
    removeOwnedPluginStyles(normalized)
  }

  const createDshContext = (ctx, runtime, ownerId) => {
    const rpc = createDshConnectionRpc(fetchImpl)
    const connectionState = createStaticObservable('connected')
    const connection = {
      rpc,
      state: connectionState,
      on: () => () => {},
    }
    const remote = createDshRemote(rpc)
    const themeBridge = createThemeBridge()
    ctx.effect(() => () => themeBridge.dispose())

    const locale = getAppLocale()
    const eventBus = new Map()
    const localServices = new Map([
      ['slots', ctx.slots],
      ['locale', locale],
      ['connection', connection],
      ['remote', remote],
      ['theme', themeBridge.service],
    ])

    const fallbackLayout = {
      activePanel: createStaticObservable(null),
      selectPanel: () => {},
      closePanel: () => {},
      toggleSidebar: () => {},
    }

    const resolveLayout = () => runtime?.get?.('layout') ?? ctx.get?.('layout') ?? fallbackLayout

    const resolveService = (name) => {
      if (name === 'layout') return resolveLayout()
      if (localServices.has(name)) return localServices.get(name)
      if (typeof name === 'string' && name.startsWith('remote.')) {
        return remote[name.slice('remote.'.length)]
      }
      return ctx.get?.(name) ?? runtime?.get?.(name)
    }

    const logger = {
      info: (...args) => console.info(`[dsh-plugin:${ownerId}]`, ...args),
      warn: (...args) => console.warn(`[dsh-plugin:${ownerId}]`, ...args),
      error: (...args) => console.error(`[dsh-plugin:${ownerId}]`, ...args),
      debug: (...args) => console.debug(`[dsh-plugin:${ownerId}]`, ...args),
    }

    const runIsolated = (label, fn, ...args) => {
      try {
        return fn(...args)
      } catch (error) {
        console.error(`ds-bot: third-party plugin "${ownerId}" (${label}) failed`, error)
        noteClientError?.(`dsh-plugin:${ownerId}:${label}`, error)
        return undefined
      }
    }

    const dshCtx = {
      id: ctx.id,
      slots: ctx.slots,
      locale,
      connection,
      remote,
      theme: themeBridge.service,
      get layout() { return resolveLayout() },
      logger,
      get: resolveService,
      has: (name) => name === 'layout' || localServices.has(name) || Boolean(ctx.has?.(name)),
      provide: (name, value) => {
        localServices.set(name, value)
        const disposeRuntime = ctx.provide?.(name, value)
        return ctx.effect(() => () => {
          if (localServices.get(name) === value) localServices.delete(name)
          disposeRuntime?.()
        })
      },
      reflect: {
        provide: (name, value) => dshCtx.provide(name, value),
      },
      effect: (fn, _label) => {
        if (typeof fn !== 'function') return () => {}
        return ctx.effect(() => {
          const cleanup = fn()
          return typeof cleanup === 'function' ? cleanup : undefined
        })
      },
      inject: (deps, callback) => {
        const fn = typeof deps === 'function' ? deps : callback
        if (typeof fn !== 'function') return { dispose: () => {} }
        let disposed = false
        let cleanup = null
        const result = runIsolated('inject', fn, dshCtx)
        if (typeof result === 'function') cleanup = result
        else if (result && typeof result.dispose === 'function') cleanup = () => result.dispose()
        const dispose = () => {
          if (disposed) return
          disposed = true
          try { cleanup?.() } catch { /* ignore */ }
        }
        ctx.effect(() => dispose)
        return { dispose }
      },
      plugin: (subPlugin, subConfig) => {
        const applyFn = resolvePluginApply(subPlugin)
        if (!applyFn) return { dispose: () => {} }
        const result = runIsolated('plugin', applyFn, dshCtx, subConfig)
        const dispose = typeof result === 'function' ? result : (typeof result?.dispose === 'function' ? () => result.dispose() : () => {})
        ctx.effect(() => dispose)
        return { dispose }
      },
      on: (event, listener) => {
        if (typeof listener !== 'function') return () => {}
        let set = eventBus.get(event)
        if (!set) {
          set = new Set()
          eventBus.set(event, set)
        }
        set.add(listener)
        return ctx.effect(() => () => { set.delete(listener) })
      },
      once: (event, listener) => {
        if (typeof listener !== 'function') return () => {}
        let off = () => {}
        off = dshCtx.on(event, (...args) => {
          off()
          return listener(...args)
        })
        return off
      },
      emit: (event, ...args) => {
        const set = eventBus.get(event)
        if (!set) return
        for (const listener of Array.from(set)) {
          runIsolated(`event:${String(event)}`, listener, ...args)
        }
      },
    }

    return dshCtx
  }

  const loadDshClientPlugin = async (descriptor, { url, runtime } = {}) => {
    ensureDshTokenStyles()
    installGlobalLoader()
    const ownerId = stripClientSuffix(descriptor?.packageName || descriptor?.id || '')
    if (!ownerId) throw new Error('dsh-bridge: plugin descriptor is missing packageName')
    descriptors.set(ownerId, descriptor)

    const seeds = await getSeeds()
    if (!factories.has(ownerId) && !loadCache.has(ownerId)) {
      const targetUrl = url || descriptor.url
      if (!targetUrl) throw new Error(`dsh-bridge: plugin "${ownerId}" has no bundle URL`)
      await loadScriptOnce(targetUrl)
      if (!factories.has(ownerId) && !loadCache.has(ownerId)) {
        throw new Error(`dsh-bridge: bundle ${targetUrl} loaded without registering "${ownerId}" via __ModuleLoader__.load`)
      }
    }

    const mod = materialize(ownerId, ownerId, seeds)
    const applyFn = resolvePluginApply(mod)
    if (!applyFn) {
      throw new TypeError(`DSH client plugin "${ownerId}" did not export an apply function`)
    }

    return (ctx) => {
      const dshCtx = createDshContext(ctx, runtime, ownerId)
      ctx.effect(() => () => {
        removeOwnedPluginStyles(ownerId)
      })
      return applyFn(dshCtx, {})
    }
  }

  return {
    loadDshClientPlugin,
    invalidate,
    installGlobalLoader,
  }
}

function resolvePluginApply(mod) {
  if (typeof mod === 'function') return mod
  if (mod && typeof mod === 'object') {
    if (typeof mod.apply === 'function') return mod.apply
    if (typeof mod.default === 'function') return mod.default
    if (mod.default && typeof mod.default === 'object' && typeof mod.default.apply === 'function') {
      return mod.default.apply
    }
  }
  return null
}

let defaultBridge = null
export function getDefaultDshClientBridge() {
  defaultBridge ??= createDshClientLoader()
  return defaultBridge
}

export function loadDshClientPlugin(descriptor, options) {
  return getDefaultDshClientBridge().loadDshClientPlugin(descriptor, options)
}

export function invalidateDshClientPlugin(packageName) {
  defaultBridge?.invalidate(packageName)
}
