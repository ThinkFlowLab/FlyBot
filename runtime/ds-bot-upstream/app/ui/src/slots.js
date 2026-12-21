import { Component, Fragment, createElement as h, useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { noteClientError } from '../../../ds-bot/src/client/diagnostics.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { getAppLocale } from './locale.js'
import { reloadWindowSafely } from './retryable-lazy.js'

export const TOOL_VIEW_SLOT = 'tool.call.toolview'
export const CHAT_NODE_SLOT = 'conversation.chat.node'
export const MARKDOWN_FENCE_SLOT = 'conversation.chat.markdown.fence'
export const CONVERSATION_INPUT_RIGHT_SLOT = 'conversation.input.right'
export const RIGHT_PANE_TAB_SLOT = 'sidebar.right.pane.tab'
export const SETTINGS_SECTION_SLOT = 'settings.section'
export const SETTINGS_SECTION_ICON_SLOT = 'settings.section.icon'
export const SETTINGS_GENERAL_ITEM_SLOT = 'settings.general.item'
export const SETTINGS_GENERAL_GROUP_ITEM_SLOTS = ['display', 'interaction', 'notifications', 'data', 'updates'].map(k => `settings.general.group.${k}.item`)
export const SHELL_OVERLAY_SLOT = 'shell.overlay'
export const SIDEBAR_PANEL_LIST_SLOT = 'sidebar.panellist'
export const SIDEBAR_ENTRY_SLOT = 'sidebar.entry'
export const SIDEBAR_FOOTER_ACTION_SLOT = 'sidebar.footer.action'
export const SIDEBAR_SETTINGS_SLOT = 'sidebar.settings'
export const MAIN_PANEL_SLOT = 'main'

const EMPTY_LIST = Object.freeze([])
const ROOT_LIST = Object.freeze({ kind: 'list', scope: 'root' })
const SESSION_KEYED = Object.freeze({ kind: 'keyed', scope: 'session' })
const HOST_SPECS = [
  [TOOL_VIEW_SLOT, SESSION_KEYED],
  [CHAT_NODE_SLOT, SESSION_KEYED],
  [MARKDOWN_FENCE_SLOT, Object.freeze({ kind: 'hoc', scope: 'session' })],
  [CONVERSATION_INPUT_RIGHT_SLOT, Object.freeze({ kind: 'list', scope: 'session' })],
  [RIGHT_PANE_TAB_SLOT, SESSION_KEYED],
  [SETTINGS_SECTION_SLOT, ROOT_LIST],
  [SETTINGS_SECTION_ICON_SLOT, Object.freeze({ ...ROOT_LIST, inline: true })],
  [SETTINGS_GENERAL_ITEM_SLOT, ROOT_LIST],
  ['settings.general.group', ROOT_LIST],
  ...SETTINGS_GENERAL_GROUP_ITEM_SLOTS.map(name => [name, ROOT_LIST]),
  ['settings.notice', Object.freeze({ kind: 'single', scope: 'root' })],
  ['settings.action', ROOT_LIST],
  [SHELL_OVERLAY_SLOT, ROOT_LIST],
  [SIDEBAR_PANEL_LIST_SLOT, ROOT_LIST],
  [SIDEBAR_ENTRY_SLOT, ROOT_LIST],
  [SIDEBAR_FOOTER_ACTION_SLOT, ROOT_LIST],
  [SIDEBAR_SETTINGS_SLOT, Object.freeze({ kind: 'single', scope: 'root' })],
  [MAIN_PANEL_SLOT, Object.freeze({ kind: 'keyed', scope: 'root' })],
]

const isReactComponent = value => typeof value === 'function'
  || (typeof value === 'object' && value !== null && '$$typeof' in value)

function installInjection(callback) {
  const effect = callback()
  if (typeof effect === 'function') return effect
  const disposers = []
  const dispose = () => {
    let failure
    while (disposers.length) {
      try { disposers.pop()() } catch (error) { failure ??= error }
    }
    if (failure) throw failure
  }
  try {
    if (effect?.[Symbol.iterator]) {
      for (const cleanup of effect) if (typeof cleanup === 'function') disposers.push(cleanup)
    }
  } catch (error) {
    try { dispose() } catch { /* Preserve the setup failure. */ }
    throw error
  }
  return dispose
}

const identity = value => value
const sourceHookCache = new WeakMap()

function isObservableSource(value) {
  return typeof value === 'object'
    && value !== null
    && typeof value.getSnapshot === 'function'
    && typeof value.subscribe === 'function'
}

function makeSourceHook(source) {
  let cached = sourceHookCache.get(source)
  if (cached) return cached
  cached = function useBoundSource(selector = identity, equal) {
    const selectorRef = useRef(selector)
    selectorRef.current = selector
    const equalRef = useRef(equal)
    equalRef.current = equal
    const lastRef = useRef({ has: false, snap: undefined, value: undefined })
    const getSelected = useCallback(() => {
      const snap = source.getSnapshot()
      if (lastRef.current.has && Object.is(lastRef.current.snap, snap)) return lastRef.current.value
      const sel = selectorRef.current
      const next = typeof sel === 'function' ? sel(snap) : snap
      const eq = equalRef.current
      if (lastRef.current.has && (typeof eq === 'function' ? eq(lastRef.current.value, next) : Object.is(lastRef.current.value, next))) {
        lastRef.current.snap = snap
        return lastRef.current.value
      }
      lastRef.current = { has: true, snap, value: next }
      return next
    }, [])
    return useSyncExternalStore(source.subscribe, getSelected, getSelected)
  }
  sourceHookCache.set(source, cached)
  return cached
}

function hookPropName(name) {
  if (typeof name !== 'string' || name === '') return ''
  return `use${name[0].toUpperCase()}${name.slice(1)}`
}

export function bindInjectedObject(injected) {
  if (!injected || typeof injected !== 'object') return {}
  const { hooks, ...rest } = injected
  if (!hooks || typeof hooks !== 'object') return rest
  const out = { ...rest }
  for (const [key, source] of Object.entries(hooks)) {
    const propName = hookPropName(key)
    if (!propName) continue
    if (isObservableSource(source)) out[propName] = makeSourceHook(source)
    else if (typeof source === 'function') out[propName] = source
  }
  return out
}

const NOOP_SUBSCRIBE = () => () => {}
const ZERO_SNAPSHOT = () => 0

const EMPTY_OBJ = Object.freeze({})
const DEFAULT_THEMES = Object.freeze(['light', 'dark'].map(id => Object.freeze({ id, colorScheme: id })))
const mkTheme = id => Object.freeze({ active: Object.freeze({ id, colorScheme: id, tokens: EMPTY_OBJ }), preference: id, fontSizes: EMPTY_OBJ, fontFamilies: EMPTY_OBJ, themes: DEFAULT_THEMES, revision: 0 })
const LIGHT_THEME = mkTheme('light')
const DARK_THEME = mkTheme('dark')
const useDefaultResource = () => undefined
const themeListeners = new Set()
let themeObserver = null
const defaultUseTheme = makeSourceHook({
  getSnapshot: () => (typeof document !== 'undefined' && document.body?.hasAttribute?.('data-ds-dark-theme') ? DARK_THEME : LIGHT_THEME),
  subscribe(cb) {
    themeListeners.add(cb)
    if (!themeObserver && typeof document !== 'undefined' && document.body && typeof MutationObserver === 'function') {
      themeObserver = new MutationObserver(() => { for (const fn of themeListeners) { try { fn() } catch { /* ignore */ } } })
      themeObserver.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    }
    return () => {
      themeListeners.delete(cb)
      if (!themeListeners.size && themeObserver) { themeObserver.disconnect(); themeObserver = null }
    }
  },
})

const getMql = q => (typeof window !== 'undefined' && window.matchMedia && typeof q === 'string' && q ? window.matchMedia(q) : null)
function useDefaultMediaQuery(q) {
  const sub = useCallback((cb) => {
    const m = getMql(q)
    if (!m) return NOOP_SUBSCRIBE()
    if (m.addEventListener) { m.addEventListener('change', cb); return () => m.removeEventListener('change', cb) }
    if (m.addListener) { m.addListener(cb); return () => m.removeListener(cb) }
    return NOOP_SUBSCRIBE()
  }, [q])
  const snap = useCallback(() => Boolean(getMql(q)?.matches), [q])
  return useSyncExternalStore(sub, snap, () => false)
}
const useDefaultMobile = () => useDefaultMediaQuery('(pointer: coarse) and (max-width: 767px)')

const DEFAULT_VP = Object.freeze({ width: 1280, height: 800 })
let cachedVp = DEFAULT_VP
const readVp = () => {
  if (typeof window === 'undefined') return DEFAULT_VP
  const de = typeof document !== 'undefined' ? document.documentElement : null
  const width = de?.clientWidth || window.innerWidth || 1280
  const height = de?.clientHeight || window.innerHeight || 800
  return cachedVp.width === width && cachedVp.height === height ? cachedVp : (cachedVp = Object.freeze({ width, height }))
}
const subVp = cb => (typeof window !== 'undefined' && window.addEventListener ? (window.addEventListener('resize', cb), () => window.removeEventListener('resize', cb)) : NOOP_SUBSCRIBE())
const useDefaultDocumentViewport = () => useSyncExternalStore(subVp, readVp, () => DEFAULT_VP)

const portalHookCache = new Map()
function makeDocumentPortalHook(pluginId) {
  const key = typeof pluginId === 'string' ? pluginId : ''
  let hook = portalHookCache.get(key)
  if (hook) return hook
  const Portal = function DocumentPortal({ children, onKeyDown, onKeyDownCapture }) {
    const refs = useRef({})
    refs.current = [onKeyDownCapture, onKeyDown]
    const b = typeof onKeyDown === 'function'
    const c = typeof onKeyDownCapture === 'function'
    useEffect(() => {
      if (typeof document === 'undefined' || (!b && !c)) return undefined
      const fns = [[c, true, e => refs.current[0]?.(e)], [b, false, e => refs.current[1]?.(e)]].filter(([on]) => on)
      fns.forEach(([, cap, fn]) => document.addEventListener('keydown', fn, cap))
      return () => fns.forEach(([, cap, fn]) => document.removeEventListener('keydown', fn, cap))
    }, [b, c])
    const body = h('div', { 'data-document-portal': '', ...(key ? { 'data-plugin': key } : {}), style: { display: 'contents' } }, children)
    return typeof document !== 'undefined' && document.body ? createPortal(body, document.body) : body
  }
  portalHookCache.set(key, hook = () => Portal)
  return hook
}

function useEntryLocale(namespace) {
  const service = getAppLocale()
  const subscribe = useCallback(listener => (namespace && service?.subscribe ? service.subscribe(listener) : NOOP_SUBSCRIBE()), [namespace, service])
  const getSnapshot = useCallback(() => (namespace && service?.getSnapshot ? service.getSnapshot().revision : ZERO_SNAPSHOT()), [namespace, service])
  const rev = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  return useMemo(() => {
    void rev
    if (!namespace) return undefined
    if (service?.bind) return service.bind(namespace)
    return key => key
  }, [namespace, service, rev])
}

export function createSlotRegistry() {
  const specs = new Map(HOST_SPECS)
  const injections = new Map()
  const bySlot = new Map()
  const snapshots = new Map()
  const listeners = new Map()
  const versions = new Map()
  let seq = 0

  const notify = (name) => {
    versions.set(name, (versions.get(name) ?? 0) + 1)
    const entries = bySlot.get(name)
    snapshots.set(name, entries && entries.length > 0 ? Object.freeze(entries.slice()) : EMPTY_LIST)
    const group = listeners.get(name)
    if (!group) return
    for (const listener of Array.from(group)) listener()
  }

  const listOf = (name) => {
    let entries = bySlot.get(name)
    if (!entries) {
      entries = []
      bySlot.set(name, entries)
    }
    return entries
  }

  const registry = {
    spec(name) {
      return specs.get(name)
    },
    getVersion(name) {
      return versions.get(name) ?? 0
    },
    declare(name, spec) {
      if (specs.has(name)) throw new Error(`Slot "${name}" is already declared`)
      specs.set(name, spec)
      const update = () => { for (const sync of [...(injections.get(name) ?? [])]) sync() }
      let active = true
      const undeclare = () => {
        if (!active) return
        active = false
        specs.delete(name)
        update()
      }
      try { update() } catch (error) {
        undeclare()
        throw error
      }
      return undeclare
    },
    inject(name, callback) {
      let group = injections.get(name)
      if (!group) injections.set(name, group = new Set())
      let cleanup
      const stop = () => {
        group.delete(sync)
        if (group.size === 0 && injections.get(name) === group) injections.delete(name)
        const dispose = cleanup
        cleanup = undefined
        dispose?.()
      }
      const sync = () => {
        if (!group.has(sync)) return
        if (specs.has(name)) {
          if (cleanup) return
          try {
            const dispose = installInjection(callback)
            if (group.has(sync) && specs.has(name)) cleanup = dispose
            else dispose()
          } catch (error) {
            stop()
            throw error
          }
        } else {
          const dispose = cleanup
          cleanup = undefined
          dispose?.()
        }
      }
      group.add(sync)
      sync()
      return stop
    },
    register(specOrName, maybeComponent) {
      const spec = typeof specOrName === 'string'
        ? { name: specOrName }
        : (specOrName && typeof specOrName === 'object' ? specOrName : {})
      const {
        name, key, id, priority, order, label, locale, children, store, select, inject, meta,
        options: rawOptions, component: specComponent, pluginId, runtime, onRetry,
      } = spec
      const component = maybeComponent ?? specComponent
      if (typeof name !== 'string' || name === '' || !isReactComponent(component)) {
        throw new TypeError('Slot registration requires a slot name and component')
      }
      const options = {
        ...(rawOptions && typeof rawOptions === 'object' ? rawOptions : {}),
        ...Object.fromEntries(
          Object.entries({ key, id, priority, order, label, locale }).filter(([, value]) => value !== undefined),
        ),
      }
      let storeHandle
      if (store && typeof store === 'object') {
        if (typeof store.create === 'function') storeHandle = store.create()
        else if (isObservableSource(store) || store.actions) storeHandle = store
      }
      const childDisposers = []
      if (children && typeof children === 'object' && !Array.isArray(children)) {
        for (const [childName, childSpec] of Object.entries(children)) {
          if (!specs.has(childName) && childSpec && typeof childSpec === 'object') {
            try {
              childDisposers.push(registry.declare(childName, childSpec))
            } catch { /* ignore concurrent declaration */ }
          }
        }
      }
      const entry = {
        key,
        id: id ?? key,
        priority: priority ?? 0,
        order: ++seq,
        options,
        locale: typeof locale === 'string' && locale !== '' ? locale : undefined,
        children: children && typeof children === 'object' ? children : undefined,
        store: storeHandle,
        select: typeof select === 'function' ? select : undefined,
        inject,
        meta,
        pluginId,
        runtime,
        onRetry,
        component,
      }
      const entries = listOf(name)
      entries.push(entry)
      entries.sort((a, b) => (a.priority - b.priority)
        || ((specs.get(name)?.kind === 'list') ? ((a.options.order ?? 0) - (b.options.order ?? 0)) : 0)
        || (a.order - b.order))
      notify(name)
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        while (childDisposers.length > 0) {
          try { childDisposers.pop()() } catch { /* ignore child undeclare failure */ }
        }
        try { storeHandle?.dispose?.() } catch { /* ignore store dispose failure */ }
        const current = bySlot.get(name)
        if (!current) return
        const at = current.indexOf(entry)
        if (at >= 0) current.splice(at, 1)
        notify(name)
      }
    },
    list(name) {
      return snapshots.get(name) ?? EMPTY_LIST
    },
    entries(name) {
      return snapshots.get(name) ?? EMPTY_LIST
    },
    entriesOfSlot(name) {
      return snapshots.get(name) ?? EMPTY_LIST
    },
    resolveEntry(name, key) {
      const entries = bySlot.get(name)
      if (!entries || entries.length === 0) return undefined
      return key === undefined
        ? entries.find(entry => entry.key === undefined)
        : entries.find(entry => entry.key === key)
    },
    resolve(name, key) {
      const entries = bySlot.get(name)
      if (!entries || entries.length === 0) return undefined
      const match = key === undefined
        ? entries.find(entry => entry.key === undefined)
        : entries.find(entry => entry.key === key)
      return match?.component
    },
    subscribe(name, listener) {
      let group = listeners.get(name)
      if (!group) {
        group = new Set()
        listeners.set(name, group)
      }
      group.add(listener)
      return () => { group.delete(listener) }
    },
  }
  return registry
}

// Default window-wide registry; the UI plugin runtime registers into this.
export const slots = createSlotRegistry()
export const defaultSlots = slots

export function useSlotEntries(registry = slots, name) {
  const subscribe = useCallback(listener => registry.subscribe(name, listener), [registry, name])
  const getSnapshot = useCallback(() => registry.list(name), [registry, name])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

// One plugin view throwing must only affect its own block and offer Retry that actually
// resets cached lazy modules / re-activates the owning plugin and remounts fresh.
export class SlotErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { failed: false, resetKey: props.resetKey, retryCount: 0, reloadNotice: null }
  }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  static getDerivedStateFromProps(props, state) {
    return props.resetKey === state.resetKey ? null : { failed: false, resetKey: props.resetKey, retryCount: 0, reloadNotice: null }
  }

  componentDidCatch(error) {
    console.error('ds-bot: slot view failed', this.props.slotName, error)
    noteClientError?.(`slot:${this.props.slotName ?? 'unknown'}`, error)
    this.props.onError?.(error)
  }

  retry() {
    this.props.onRetry?.()
    if (this.props.pluginId && typeof this.props.runtime?.retry === 'function') {
      this.props.runtime.retry(this.props.pluginId, { force: true })
    }
    this.setState(prev => ({ failed: false, retryCount: (prev.retryCount ?? 0) + 1, reloadNotice: null }))
  }

  reload() {
    if (typeof this.props.onReload === 'function') {
      this.props.onReload()
      return
    }
    reloadWindowSafely({
      onBlocked: (reason) => { this.setState({ reloadNotice: reason }) },
    })
  }

  render() {
    if (!this.state.failed) {
      return this.state.retryCount > 0
        ? h(Fragment, { key: this.state.retryCount }, this.props.children)
        : this.props.children
    }
    // First failure gets a cache-busted in-place Retry; if that still fails (e.g. a
    // statically imported sub-chunk is poisoned in Chromium's module map), offer Reload window.
    const needsReload = (this.state.retryCount ?? 0) >= 1
    return h('div', { className: 'dsb-slot-error', role: 'alert' },
      h('span', null, this.state.reloadNotice ?? t('This view could not be shown.')),
      needsReload
        ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => this.reload() }, t('Reload window'))
        : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => this.retry() }, t('Retry')))
  }
}

// Per-fence ErrorBoundary for `conversation.chat.markdown.fence` HOC layers: a crashing layer
// falls back cleanly to its inner `children` (typically the plain code block) for the rest of
// that fence's mount without affecting sibling fences or the surrounding transcript.
export class FenceLayerBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { failed: false }
  }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error) {
    console.error('ds-bot: markdown fence layer failed', this.props.lang, this.props.entryId, error)
    noteClientError?.(`slot:${MARKDOWN_FENCE_SLOT}:${this.props.lang ?? 'unknown'}`, error)
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

function SlotFallback({ render }) {
  return render()
}

export function SlotOutlet({ registry = slots, name, slotKey, resetKey, props, fallback }) {
  const subscribe = useCallback(listener => registry.subscribe(name, listener), [registry, name])
  const getSnapshot = useCallback(() => (
    typeof registry.resolveEntry === 'function' ? registry.resolveEntry(name, slotKey) : registry.resolve(name, slotKey)
  ), [registry, name, slotKey])
  const resolved = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const Registered = typeof resolved === 'object' && resolved !== null && 'component' in resolved ? resolved.component : resolved
  const pluginId = typeof resolved === 'object' && resolved !== null ? resolved.pluginId : undefined
  const runtime = typeof resolved === 'object' && resolved !== null ? resolved.runtime : undefined
  const onRetry = typeof resolved === 'object' && resolved !== null ? resolved.onRetry : undefined
  if (Registered !== undefined) {
    return h(SlotErrorBoundary, {
      slotName: `${name}:${slotKey ?? ''}`,
      resetKey: resetKey ?? slotKey,
      pluginId,
      runtime,
      onRetry: () => {
        Registered?.reset?.()
        onRetry?.()
      },
    }, typeof resolved === 'object' && resolved !== null && 'component' in resolved
      ? h(SlotComponent, { entry: resolved, owner: props, registry })
      : h(Registered, props))
  }
  if (fallback === undefined || fallback === null) return null
  return h(SlotErrorBoundary, {
    slotName: `${name}:${slotKey ?? 'default'}`,
    resetKey: resetKey ?? slotKey,
  }, typeof fallback === 'function' ? h(SlotFallback, { render: fallback }) : fallback)
}

function makeChildRenderSlot(registry) {
  return function renderChildSlot(childName, childOwner = {}, opts = {}) {
    const spec = registry.spec?.(childName)
    if (opts.only !== undefined || opts.entryKey !== undefined) {
      const targetId = opts.only ?? opts.entryKey
      const list = registry.list(childName)
      const match = list.find(item => (opts.only !== undefined ? item.id === targetId : item.key === targetId))
      if (!match) return opts.fallback ?? null
      return h(SlotEntryView, { name: childName, entry: match, owner: childOwner, registry })
    }
    if (spec?.kind === 'single') {
      const match = registry.list(childName)[0]
      if (!match) return opts.fallback ?? null
      return h(SlotEntryView, { name: childName, entry: match, owner: childOwner, registry })
    }
    const list = registry.list(childName)
    if (list.length === 0) return opts.fallback ?? null
    return list.map((item, idx) => h(SlotEntryView, {
      key: item.id ?? item.key ?? idx,
      name: childName,
      entry: item,
      owner: childOwner,
      registry,
    }))
  }
}

const BASE_STANDARD_PROPS = {
  useTheme: defaultUseTheme,
  useMediaQuery: useDefaultMediaQuery,
  useMobile: useDefaultMobile,
  useDocumentViewport: useDefaultDocumentViewport,
  useResource: useDefaultResource,
}

export function SlotComponent({ entry, owner, registry = slots, children }) {
  const boundT = useEntryLocale(entry.locale)
  const rawInjected = typeof entry.inject === 'function'
    ? entry.inject(owner?.sessionId)
    : (entry.inject && typeof entry.inject === 'object' ? entry.inject : undefined)
  const injectedProps = bindInjectedObject(rawInjected)
  const storeProps = entry.store
    ? {
      ...(isObservableSource(entry.store) ? { useStore: makeSourceHook(entry.store) } : {}),
      ...(entry.store.actions ? { actions: entry.store.actions } : {}),
    }
    : undefined
  const childProps = entry.children ? { renderSlot: makeChildRenderSlot(registry) } : undefined
  const merged = {
    ...BASE_STANDARD_PROPS,
    useDocumentPortal: makeDocumentPortalHook(entry.pluginId),
    ...storeProps,
    ...injectedProps,
    ...childProps,
    ...(boundT ? { t: boundT } : {}),
    ...owner,
    ...(children !== undefined ? { children } : {}),
  }
  return h(entry.component, merged)
}

export function SlotEntryView({ name, entry, owner, frame: Frame, frameProps, registry = slots }) {
  const view = h(SlotComponent, { entry, owner, registry })
  return h(SlotErrorBoundary, {
    slotName: `${name}:${entry.id ?? ''}`,
    resetKey: entry.order,
    pluginId: entry.pluginId,
    runtime: entry.runtime,
    onRetry: () => {
      entry.component.reset?.()
      entry.onRetry?.()
    },
  }, Frame ? h(Frame, { ...frameProps, entry }, view) : view)
}

export function MarkdownFenceOutlet({ registry = slots, lang, code, streaming = false, meta, sessionId, fallback }) {
  const entries = useSlotEntries(registry, MARKDOWN_FENCE_SLOT)
  const normalizedLang = typeof lang === 'string' ? lang.trim().toLowerCase() : ''
  if (!normalizedLang || entries.length === 0) return fallback
  const matching = entries.filter(entry => entry.key === normalizedLang || entry.key === undefined)
  if (matching.length === 0) return fallback
  const fenceOwner = {
    lang: normalizedLang,
    code,
    streaming: Boolean(streaming),
    ...(meta !== undefined && meta !== '' ? { meta } : {}),
    ...(sessionId ? { sessionId } : {}),
  }
  let node = fallback
  for (let i = matching.length - 1; i >= 0; i -= 1) {
    const entry = matching[i]
    const inner = node
    node = h(FenceLayerBoundary, {
      key: `${entry.id ?? entry.order}:${i}`,
      lang: normalizedLang,
      entryId: entry.id ?? String(entry.order),
      fallback: inner,
    }, h(SlotComponent, { entry, owner: fenceOwner, registry }, inner))
  }
  return h('div', { className: 'dsb-fence-seat dsb-dsh-plugin-surface', 'data-fence-lang': normalizedLang }, node)
}

export function ShellOverlayHost({ registry = slots, views }) {
  const entries = useSlotEntries(registry, SHELL_OVERLAY_SLOT)
  if (entries.length === 0) return null
  return h(Fragment, null, entries.map((entry, idx) => h(SlotErrorBoundary, {
    key: entry.id ?? entry.key ?? idx,
    slotName: `${SHELL_OVERLAY_SLOT}:${entry.id ?? idx}`,
    resetKey: entry.id ?? entry.key ?? idx,
    pluginId: entry.pluginId ?? entry.meta?.pluginId ?? null,
    runtime: entry.runtime ?? entry.meta?.runtime ?? null,
    onRetry: (typeof entry.component?.reset === 'function' || typeof entry.onRetry === 'function')
      ? () => {
        entry.component?.reset?.()
        entry.onRetry?.()
      }
      : undefined,
  }, h(SlotComponent, { entry, owner: views, registry }))))
}
