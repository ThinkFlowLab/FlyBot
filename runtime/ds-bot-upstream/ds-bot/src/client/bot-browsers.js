// Bot browsers in DSH Desktop and the desktop app: per Bot, a tab strip of pages. Each tab
// is one Electron webview in the Bot's own storage partition (`browser.acquire('bot:<id>')`
// on either one's bridge — the same key always yields the same partition, so cookies and logins
// never cross Bots while a Bot may hold several pages). Moving a webview to another
// parent reloads its guest, so every webview lives in one body-level layer for its
// whole life: the panel reports a rectangle, the shown tab's webview is placed over
// it, and the others stay at the same size (their layout, and so what a read sees,
// stays the same) but hidden.

import { setEntry, sharedMap } from './shared-map.js'
import { STORAGE } from './storage.js'

let readPageScriptPromise
const loadReadPageScript = () => (readPageScriptPromise ??= import('./read-page.js').then(
  mod => mod.READ_PAGE_SCRIPT,
  (err) => { readPageScriptPromise = undefined; throw err },
))

const STORE_KEY = STORAGE.browsers
// Each live guest is a renderer process; past this many across every Bot and tab,
// the least recently shown one is released (its address and excerpt are kept and
// it reloads when it is shown again).
const MAX_LIVE = 6
const READ_TIMEOUT_MS = 10_000
const PREVIEW_TIMEOUT_MS = 3000
const RESIZE_LATER_MS = 200
const SEARCH_URL = 'https://www.bing.com/search?q='
// The drawer cards preview a page by its own words: its description, else its first
// real paragraph. Webview capturePage() is not used: on Windows a failed capture
// (UnknownVizError) takes the whole app renderer down.
export const PREVIEW_SCRIPT = `(() => {
  const meta = key => document.querySelector('meta[name="' + key + '"],meta[property="' + key + '"]')?.content ?? ''
  const paragraph = [...document.querySelectorAll('main p, article p, p')].map(node => node.innerText ?? '').find(text => text.trim().length > 40) ?? ''
  const text = meta('description') || meta('og:description') || paragraph || document.body?.innerText || ''
  return text.replace(/\\s+/g, ' ').trim().slice(0, 200)
})()`

const EMPTY = {
  url: '', title: '', favicon: null, loading: false, canGoBack: false, canGoForward: false,
  error: null, live: false, excerpt: '', consoleErrors: [],
  previewViewport: 'fit', previewAppearance: 'system', previewZoom: 100, previewBarOverride: null,
}
const MAX_CONSOLE_ERRORS = 20
const CLASSIC_BROWSER_OWNER = 'classic'
const normalizeGuestUrl = url => (!url || url === 'about:blank' || String(url).startsWith('about:blank#') ? '' : String(url))
const sanitizeErrorSource = (rawSource) => {
  if (typeof rawSource !== 'string') return ''
  const trimmed = rawSource.trim()
  if (trimmed === '') return ''
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? `${parsed.origin}${parsed.pathname}` : ''
    } catch {
      return ''
    }
  }
  return trimmed.split(/[?#]/)[0]
}
const normalizeViewChange = (change) => {
  if (!change || typeof change !== 'object') return change
  const next = { ...change }
  if ('url' in next) next.url = normalizeGuestUrl(next.url)
  if (typeof next.previewZoom === 'number' && Number.isFinite(next.previewZoom)) {
    next.previewZoom = next.previewZoom <= 10 ? Math.round(next.previewZoom * 100) : Math.round(next.previewZoom)
  }
  return next
}
export function createAppViewProxy(bridge, botId, tabId) {
  const listeners = new Map()
  const state = { url: '', title: '', loading: false, canGoBack: false, canGoForward: false }
  let readyOnce = false
  const fire = (name, event = {}) => {
    for (const listener of listeners.get(name) ?? []) listener({ type: name, ...event })
  }
  return {
    isAppViewProxy: true, style: {}, dataset: {},
    addEventListener(name, listener, options = {}) {
      listeners.set(name, [...(listeners.get(name) ?? []), listener])
      options.signal?.addEventListener('abort', () => this.removeEventListener(name, listener), { once: true })
    },
    removeEventListener(name, listener) { listeners.set(name, (listeners.get(name) ?? []).filter(item => item !== listener)) },
    setAttribute() {},
    remove() { void bridge.views.place(tabId, null, false) },
    getURL() { return state.url },
    getTitle() { return state.title },
    isLoading() { return state.loading },
    canGoBack() { return state.canGoBack },
    canGoForward() { return state.canGoForward },
    loadURL(url) { return bridge.views.navigate(botId, tabId, url) },
    executeJavaScript(script) { return bridge.views.read(botId, tabId, script) },
    setPreview(options) { return bridge.views.preview?.(botId, tabId, options) },
    goBack() { return bridge.views.command(botId, tabId, 'back') },
    goForward() { return bridge.views.command(botId, tabId, 'forward') },
    reload() { return bridge.views.command(botId, tabId, 'reload') },
    stop() { return bridge.views.command(botId, tabId, 'stop') },
    focus() { return bridge.views.focus(botId, tabId) },
    update(next, { silent = false } = {}) {
      const wasLoading = state.loading
      const prevUrl = state.url
      const prevTitle = state.title
      Object.assign(state, next)
      if (silent) {
        if (!state.loading && state.live !== false) readyOnce = true
        return
      }
      if (!state.loading && !readyOnce) {
        readyOnce = true
        fire('dom-ready')
        return
      }
      if (wasLoading && !state.loading) {
        fire('did-stop-loading')
        return
      }
      if (state.url !== prevUrl) fire('did-navigate')
      else if (state.title !== prevTitle) fire('page-title-updated')
    },
  }
}
// Local and LAN pages open; cloud metadata services do not, since on a cloud machine they
// hand out account credentials. The Desktop shell already refuses its own host port.
const METADATA_HOST = /^(169\.254\.\d+\.\d+|\[fd00:ec2::254\]|metadata\.google\.internal)$/i
const BLOCKED = 'Cloud metadata addresses do not open here.'
export const blockedAddress = url => URL.canParse(url) && METADATA_HOST.test(new URL(url).hostname)

/**
 * An address-bar entry as a URL: an explicit http(s) URL, a host (local and private
 * addresses over http), or else a web search.
 * @returns {string|null} null for a refused scheme.
 */
export function browserAddress(input) {
  const text = String(input ?? '').trim()
  if (text === '') return null
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(text)) return /^https?:\/\//i.test(text) && URL.canParse(text) ? new URL(text).href : null
  if (/^(about|javascript|data|file|blob|chrome|devtools|view-source):/i.test(text)) return null
  const host = text.split(/[/?#]/)[0]
  const local = /^(localhost|127(\.\d+){3}|10(\.\d+){3}|192\.168(\.\d+){2}|172\.(1[6-9]|2\d|3[01])(\.\d+){2}|\[[\da-f:]+\])(:\d+)?$/i.test(host)
  const looksLikeHost = !/\s/.test(text) && (local || /^[^\s.]+(\.[^\s.]+)+(:\d+)?$/.test(host))
  if (looksLikeHost && URL.canParse(`http://${text}`)) return new URL(`${local ? 'http' : 'https'}://${text}`).href
  return `${SEARCH_URL}${encodeURIComponent(text)}`
}

/**
 * @param {{ bridge: any, createSource: (initial:any) => any, storage?: Storage, document?: Document }} options
 */
export function createBotBrowsers({ bridge, createSource, storage = globalThis.localStorage, document: doc = globalThis.document, guestFactory }) {
  /** @type {Map<string, any>} tabId -> guest entry */
  const views = new Map()
  /** @type {Map<string, string>} tabId -> owning Bot id */
  const owner = new Map()
  const previewing = new Set()
  // Per Bot: { ids: [tabId...], active: tabId | null }.
  const tabs = createSource({})
  // Per tab: { url, title, favicon, loading, canGoBack, canGoForward, error, live, readAt?, excerpt }
  const pages = createSource({})
  const holds = createSource({})
  // Per Bot, what survives a reload: { tabs: [{id,url,title}], active }. Another window
  // saves its own Bots' tabs into the same object.
  const store = sharedMap(STORE_KEY, storage)
  let saved = store.read()
  // Bots this window has seen on the team: one deleted later is forgotten even if it never had a tab.
  const seen = new Set()
  let layer
  let shown = null
  // The last panel rectangle sizes every guest, shown or not; `visible` says whether the
  // shown tab's guest is on screen.
  let rect = null
  let visible = false
  let resizeLater = 0
  let disposed = false
  let serial = 0
  const makeGuest = guestFactory ?? (bridge.views
    ? ({ botId, tabId }) => ({ element: createAppViewProxy(bridge, botId, tabId), appView: true })
    : ({ document }) => ({ element: document.createElement('webview'), appView: false }))
  const appViewEvents = bridge.views?.subscribe?.((change) => {
    const { botId, tabId } = change ?? {}
    if (!botId || !tabId) return
    if (change.type === 'closed') {
      const entry = views.get(tabId)
      entry?.stop()
      views.delete(tabId)
      owner.delete(tabId)
      const hadLiveStrip = tabs.getSnapshot()[botId] !== undefined
      tabs.set(snapshot => {
        const current = snapshot[botId]
        if (!current) return snapshot
        const ids = current.ids.filter(id => id !== tabId)
        if (ids.length === 0) { const next = { ...snapshot }; delete next[botId]; return next }
        return { ...snapshot, [botId]: { ids, active: current.active === tabId ? ids.at(-1) : current.active } }
      })
      pages.set(snapshot => { const { [tabId]: _, ...rest } = snapshot; return rest })
      if (hadLiveStrip) {
        persist(botId)
      } else if (saved[botId]?.tabs?.some(item => item.id === tabId)) {
        // The strip was never restored into this window (a close arriving during the
        // lazy chunk's cold load, replayed before any ensureTabs): writing the empty
        // live state here would erase every saved tab of the Bot, and doing nothing
        // would resurrect the closed tab on the next restore. Remove exactly this tab
        // from the persisted strip instead.
        const strip = saved[botId]
        const at = strip.tabs.findIndex(item => item.id === tabId)
        const rest = strip.tabs.filter(item => item.id !== tabId)
        save(botId, rest.length === 0 ? undefined : {
          ...strip,
          tabs: rest,
          active: strip.active === tabId ? (rest[Math.min(at, rest.length - 1)]?.id ?? null) : strip.active,
        })
      }
      return
    }
    if (!owner.has(tabId)) owner.set(tabId, botId)
    if (change.type === 'created') {
      ensureTabs(botId)
      tabs.set(snapshot => {
        const own = snapshot[botId] ?? { ids: [], active: null }
        if (own.ids.includes(tabId)) return snapshot
        return { ...snapshot, [botId]: { ids: [...own.ids, tabId], active: tabId } }
      })
      publish(tabId, { url: normalizeGuestUrl(change.url), title: change.title ?? '', live: true })
      persist(botId)
      void open(tabId)
    }
    const cleanChange = normalizeViewChange(change)
    const entry = views.get(tabId)
    if (entry?.appView) {
      const wasLoading = entry.element.isLoading()
      const prevUrl = entry.element.getURL()
      entry.botAttached = cleanChange.botAttached === true
      entry.ready = cleanChange.live !== false && cleanChange.loading !== true
      entry.element.update(cleanChange, { silent: true })
      if (entry.ready) {
        observe(entry, cleanChange)
        const nextUrl = entry.element.getURL()
        if (wasLoading || nextUrl !== prevUrl) {
          void preview(tabId)
        }
      } else {
        publish(tabId, cleanChange)
      }
      return
    }
    publish(tabId, cleanChange)
  })

  const savedTab = (botId, tabId) => saved[botId]?.tabs?.find(entry => entry.id === tabId)
  const publish = (tabId, patch) => pages.set((state) => {
    const botId = owner.get(tabId)
    return { ...state, [tabId]: { ...EMPTY, ...savedTab(botId, tabId), ...state[tabId], ...patch } }
  })
  const save = (botId, entry) => { saved = store.update(stored => setEntry(stored, botId, entry), saved) }
  const persist = (botId) => {
    const state = tabs.getSnapshot()[botId]
    const snapshot = pages.getSnapshot()
    const next = state && {
      tabs: state.ids.map(id => ({ id, url: snapshot[id]?.url ?? '', title: snapshot[id]?.title ?? '' })),
      active: state.active,
    }
    if (JSON.stringify(saved[botId] ?? null) === JSON.stringify(next ?? null)) return
    save(botId, next)
  }

  // Saved tabs come back as placeholders: they show in the strip and open their
  // guest only when the panel puts them on screen.
  const ensureTabs = (botId) => {
    if (tabs.getSnapshot()[botId] !== undefined) return
    const entries = saved[botId]?.tabs ?? []
    const ids = entries.map(entry => entry.id)
    const active = ids.includes(saved[botId]?.active) ? saved[botId].active : (ids.at(-1) ?? null)
    for (const entry of entries) owner.set(entry.id, botId)
    tabs.set(state => ({ ...state, [botId]: { ids, active } }))
    for (const entry of entries) publish(entry.id, { url: entry.url ?? '', title: entry.title ?? '', live: false })
  }

  const ensureLayer = () => {
    if (layer?.isConnected) return layer
    layer = doc.createElement('div')
    layer.className = 'bt-browser-layer'
    // Inline, not in BROWSER_CSS: Agent mode withdraws the Bot styles, and the
    // webviews must stay out of the page flow then too. Keep the container 0x0 and
    // neutral for app-region: DSH marks every `body > :not(#root)` as no-drag on
    // macOS, and Chromium ignores pointer-events:none when subtracting no-drag boxes
    // from the window drag region (#1571). Each child webview is position:fixed and
    // owns its own panel rectangle.
    Object.assign(layer.style, {
      position: 'fixed', top: '0', left: '0', width: '0', height: '0',
      zIndex: '41', pointerEvents: 'none', webkitAppRegion: 'initial',
    })
    doc.body.append(layer)
    return layer
  }

  const place = (entry) => {
    const box = rect ?? { left: 0, top: 0, width: 800, height: 600 }
    const onScreen = shown === entry.tabId && visible && Boolean(rect)
    if (entry.appView) {
      void bridge.views.place(entry.tabId, box, onScreen)
      return
    }
    Object.assign(entry.element.style, {
      left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px`,
      visibility: onScreen ? 'visible' : 'hidden',
      pointerEvents: onScreen ? 'auto' : 'none',
    })
  }

  // A settled page leaves a short excerpt for the drawer cards, shown or hidden; a
  // failed or empty read keeps the excerpt the tab already has.
  async function preview(tabId) {
    const entry = views.get(tabId)
    const url = entry?.element.getURL() ?? ''
    if (entry === undefined || !entry.ready || !/^https?:/i.test(url) || previewing.has(tabId)) return false
    previewing.add(tabId)
    let timer
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(''), PREVIEW_TIMEOUT_MS) })
    try {
      const excerpt = await Promise.race([entry.element.executeJavaScript(PREVIEW_SCRIPT), timeout])
      if (typeof excerpt !== 'string' || excerpt === '' || views.get(tabId) !== entry) return false
      entry.previewedUrl = url
      publish(tabId, { excerpt })
      return true
    } catch { return false } finally { clearTimeout(timer); previewing.delete(tabId) }
  }

  // A navigation queued while a webview guest was waiting for dom-ready goes out
  // the moment it becomes ready. The newest navigation wins (it overwrote pending),
  // the entry must still own its tab, and clearing before loadURL keeps a re-entrant
  // call a no-op.
  const consumePending = (entry) => {
    if (!entry.ready || !entry.pending) return
    if (views.get(entry.tabId) !== entry) { entry.pending = undefined; return }
    const url = entry.pending
    entry.pending = undefined
    void entry.element.loadURL(url).catch(() => {})
  }

  const observe = (entry, extra) => {
    const { element } = entry
    if (!entry.ready) return
    const rawUrl = element.getURL()
    if (rawUrl === 'about:blank' || rawUrl.startsWith('about:blank#')) return
    const url = normalizeGuestUrl(rawUrl)
    if (entry.fresh) {
      // The lease-bearing bootstrap document is not a history entry.
      element.clearHistory()
      entry.fresh = false
    }
    const title = element.getTitle()
    const safeExtra = extra && 'url' in extra ? { ...extra, url: normalizeGuestUrl(extra.url) } : extra
    publish(entry.tabId, { ...safeExtra, url, title, loading: element.isLoading(), canGoBack: element.canGoBack(), canGoForward: element.canGoForward(), live: extra?.live ?? true })
    persist(entry.botId)
  }

  async function create(tabId) {
    const botId = owner.get(tabId)
    const guest = await makeGuest({ bridge, document: doc, botId, tabId })
    const pending = pages.getSnapshot()[tabId]?.url || savedTab(botId, tabId)?.url || undefined
    const reservation = guest.appView ? undefined : await bridge.acquire(`bot:${botId}`)
    if (disposed) {
      if (reservation) await bridge.release(reservation.lease).catch(() => {})
      else await bridge.views.close(botId, tabId).catch(() => {})
      return undefined
    }
    if (guest.appView) await bridge.views.create(botId, tabId, pending ?? '')
    const element = guest.element
    // The shell forwards app shortcuts from a focused webview that carries these
    // attributes, as it does for its own Sidebar browser.
    element.dataset.sidebarBrowserFrame = 'webview'
    Object.assign(element.style, { position: 'fixed', display: 'flex', border: '0', pointerEvents: 'auto', background: '#fff' })
    element.dataset.btBrowser = tabId
    if (!guest.appView) {
      element.setAttribute('name', reservation.lease)
      element.setAttribute('partition', reservation.partition)
      element.setAttribute('allowpopups', '')
      element.setAttribute('src', `about:blank#${reservation.lease}`)
    }
    const entry = { botId, tabId, element, lease: reservation?.lease, appView: guest.appView, botAttached: false, ready: false, fresh: !guest.appView, pending: guest.appView ? undefined : pending, usedAt: Date.now() }
    const lifetime = new AbortController()
    entry.stop = () => lifetime.abort()
    const { signal } = lifetime
    // A page that asks for a new window gets a new tab in the same Bot, activated.
    if (!guest.appView) {
      const unsubscribe = bridge.onOpenRequested(reservation.lease, url => void openTab(botId, url))
      signal.addEventListener('abort', unsubscribe, { once: true })
    }
    element.addEventListener('dom-ready', () => {
      entry.ready = true
      observe(entry)
      consumePending(entry)
    }, { signal })
    for (const name of ['did-navigate', 'did-navigate-in-page', 'did-start-loading', 'did-stop-loading', 'page-title-updated']) {
      element.addEventListener(name, () => observe(entry), { signal })
    }
    element.addEventListener('did-stop-loading', () => { void preview(tabId) }, { signal })
    element.addEventListener('page-favicon-updated', (event) => {
      const favicon = event.favicons?.[0]
      // The tab strip renders in the outer renderer, outside the Bot's webview
      // partition; only self-contained icons may load there, the rest stay globes.
      if (typeof favicon === 'string' && favicon.startsWith('data:')) publish(tabId, { favicon })
    }, { signal })
    element.addEventListener('did-start-navigation', (event) => {
      if (!event.isMainFrame) return
      if (blockedAddress(event.url)) {
        element.stop()
        publish(tabId, { loading: false, error: BLOCKED })
        return
      }
      publish(tabId, event.isSameDocument ? { loading: true, error: null } : { loading: true, error: null, consoleErrors: [] })
    }, { signal })
    element.addEventListener('console-message', (event) => {
      const level = event?.level
      if (level !== 3 && level !== 'error') return
      const message = String(event?.message ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)
      if (message === '') return
      const source = sanitizeErrorSource(String(event?.sourceId ?? '')).slice(-160)
      const rawLine = Number(event?.line ?? event?.lineNumber ?? 0)
      const line = Number.isFinite(rawLine) && rawLine > 0 ? Math.trunc(rawLine) : 0
      const prev = Array.isArray(pages.getSnapshot()[tabId]?.consoleErrors) ? pages.getSnapshot()[tabId].consoleErrors : []
      const next = [...prev, { message, source, line, at: Date.now() }].slice(-MAX_CONSOLE_ERRORS)
      publish(tabId, { consoleErrors: next })
    }, { signal })
    element.addEventListener('did-fail-load', (event) => {
      // -3 is an aborted load: another navigation replaced it.
      if (event.isMainFrame && event.errorCode !== -3) publish(tabId, { loading: false, error: event.errorDescription || `Error ${event.errorCode}` })
    }, { signal })
    element.addEventListener('render-process-gone', () => {
      // A gone renderer while the entry is still live is a crash: drop the guest
      // and leave a retryable error, since the open effect will not fire again
      // for an unchanged tab. (Closing a tab removes the entry first, so its own
      // teardown never lands here.)
      if (views.get(tabId) === undefined) return
      void release(tabId)
      publish(tabId, { loading: false, error: 'The page crashed.' })
    }, { signal })
    views.set(tabId, entry)
    if (!guest.appView) ensureLayer().append(element)
    place(entry)
    publish(tabId, { live: true, loading: Boolean(entry.pending) })
    if (guest.appView) {
      const state = (await bridge.views.sync(botId)).find(view => view.tabId === tabId)
      if (state) {
        const cleanState = normalizeViewChange(state)
        entry.botAttached = cleanState.botAttached === true
        if (cleanState.live === false) {
          entry.ready = false
          element.update(cleanState, { silent: true })
          publish(tabId, cleanState)
        } else {
          entry.ready = cleanState.loading !== true
          element.update(cleanState, { silent: true })
          if (entry.ready) {
            observe(entry, cleanState)
            void preview(tabId)
          } else {
            publish(tabId, cleanState)
          }
        }
      }
    }
    return entry
  }

  // One acquisition at a time per tab.
  const opening = new Map()
  function open(tabId) {
    const entry = views.get(tabId)
    if (entry) return Promise.resolve(entry)
    let job = opening.get(tabId)
    if (job === undefined) {
      // A refused lease (the Desktop's browser service is not up yet, or the
      // acquire failed) leaves the tab with an error it can retry from; the
      // job resolves undefined instead of rejecting, so no caller drops one.
      job = create(tabId)
        .catch((error) => {
          console.warn('[ds-bot] browser acquire', error)
          publish(tabId, { loading: false, error: String(error?.message ?? error) })
          return undefined
        })
        .finally(() => opening.delete(tabId))
      opening.set(tabId, job)
      void job.then(() => trim())
    }
    return job
  }

  // Release the least recently shown guests beyond the limit, never the one on screen.
  function trim() {
    const idle = [...views.values()].filter(entry => !entry.appView && !entry.botAttached && entry.tabId !== shown).sort((a, b) => a.usedAt - b.usedAt)
    while ([...views.values()].filter(entry => !entry.appView).length > MAX_LIVE && idle.length > 0) void release(idle.shift().tabId)
  }

  async function release(tabId) {
    const entry = views.get(tabId)
    if (entry === undefined) return
    if (entry.appView) {
      await bridge.views.place(tabId, rect ?? { left: 0, top: 0, width: 800, height: 600 }, false)
      return
    }
    views.delete(tabId)
    entry.stop()
    entry.element.remove()
    publish(tabId, { live: false, loading: false })
    await bridge.release(entry.lease).catch(error => console.warn('[ds-bot] browser release', error))
  }

  function openTab(botId, url) {
    ensureTabs(botId)
    const tabId = `t${Date.now().toString(36)}-${++serial}`
    owner.set(tabId, botId)
    tabs.set((state) => {
      const own = state[botId] ?? { ids: [], active: null }
      return { ...state, [botId]: { ids: [...own.ids, tabId], active: tabId } }
    })
    publish(tabId, { url: '', title: '', live: false })
    if (typeof url === 'string' && url !== '') void navigate(tabId, url)
    persist(botId)
    return tabId
  }

  async function closeTab(botId, tabId) {
    const state = tabs.getSnapshot()[botId]
    if (state === undefined || !state.ids.includes(tabId)) return
    await opening.get(tabId)?.catch(() => {})
    if (shown === tabId) await show(null)
    if (views.get(tabId)?.appView) {
      await bridge.views.close(botId, tabId)
      views.get(tabId)?.stop()
      views.delete(tabId)
    } else await release(tabId)
    // The waits above can overlap a new tab or an active-tab switch; drop the
    // target from the latest state, not the snapshot taken before them.
    tabs.set((snapshot) => {
      const current = snapshot[botId]
      if (current === undefined || !current.ids.includes(tabId)) return snapshot
      const at = current.ids.indexOf(tabId)
      const ids = current.ids.filter(id => id !== tabId)
      // The tab after the closed one takes over; closing the last picks the new last.
      const active = current.active === tabId ? (ids[Math.min(at, ids.length - 1)] ?? null) : current.active
      const next = { ...snapshot }
      if (ids.length === 0) delete next[botId]
      else next[botId] = { ids, active }
      return next
    })
    owner.delete(tabId)
    pages.set((snapshot) => {
      if (snapshot[tabId] === undefined) return snapshot
      const { [tabId]: _, ...rest } = snapshot
      return rest
    })
    persist(botId)
  }

  function activate(botId, tabId) {
    ensureTabs(botId)
    const state = tabs.getSnapshot()[botId]
    if (state === undefined || !state.ids.includes(tabId) || state.active === tabId) return
    tabs.set(snapshot => ({ ...snapshot, [botId]: { ...state, active: tabId } }))
    persist(botId)
  }

  const activeTab = botId => tabs.getSnapshot()[botId]?.active ?? null

  /**
   * Select the tab whose guest goes on screen, or none with `null`. With a `box`
   * (viewport pixels) its guest is placed there; without one it stays hidden, as
   * while the panel slides in or shows its own empty or error state.
   */
  async function show(tabId, box = null) {
    // The shown guest only moved (the panel is being dragged): it follows at once, the
    // hidden ones take the new size once the rectangle stops changing.
    if (tabId !== null && tabId === shown && visible && box !== null) {
      rect = box
      const entry = views.get(tabId)
      if (entry) place(entry)
      clearTimeout(resizeLater)
      resizeLater = setTimeout(() => { for (const other of views.values()) place(other) }, RESIZE_LATER_MS)
      return
    }
    shown = tabId
    if (box) rect = box
    visible = tabId !== null && box !== null
    for (const entry of views.values()) place(entry)
    if (tabId === null) return
    if (box === null && !views.has(tabId)) {
      const knownUrl = normalizeGuestUrl(pages.getSnapshot()[tabId]?.url || savedTab(owner.get(tabId), tabId)?.url)
      if (!knownUrl) return
    }
    const entry = await open(tabId)
    if (entry === undefined || shown !== tabId) return
    entry.usedAt = Date.now()
    place(entry)
  }

  // Bounds how long navigate() waits for an app-view native load before assuming the
  // main process accepted it and is still downloading (well under the host's 15s open
  // timeout). Immediate rejections (blocked app host, unowned tab, IPC failure) settle
  // in milliseconds and are reported synchronously as navigation failures.
  const NAV_SETTLE_MS = 8_000
  const isAbortedNavError = (error) => {
    if (!error || typeof error !== 'object') return false
    if (error.errno === -3 || error.code === 'ERR_ABORTED') return true
    return typeof error.message === 'string' && error.message.includes('ERR_ABORTED')
  }

  async function navigate(tabId, input) {
    const url = browserAddress(input)
    if (url === null || blockedAddress(url)) {
      publish(tabId, { error: url === null ? 'Only http and https addresses open here.' : BLOCKED })
      return false
    }
    const entry = await open(tabId)
    if (entry === undefined) return false
    const seq = (entry.navSeq = (entry.navSeq ?? 0) + 1)
    publish(tabId, { url, loading: true, error: null })
    persist(owner.get(tabId))
    // An app view is a live WebContentsView the moment its create call returned:
    // the main process accepts a navigation at once (interrupting the bootstrap
    // about:blank load, or resurrecting an evicted view), and its proxy never fires
    // dom-ready, so queueing for it would wait forever. Await settlement (bounded)
    // so main-process refusals (e.g. app-host guard) surface an error and return
    // false instead of claiming success and leaving the tab stuck loading.
    if (entry.appView) {
      const nav = Promise.resolve()
        .then(() => entry.element.loadURL(url))
        .then((result) => {
          if (result === false) {
            if (views.get(tabId) === entry && entry.navSeq === seq) {
              publish(tabId, { loading: false, error: 'Could not open that page.' })
            }
            return false
          }
          return true
        }, (error) => {
          if (isAbortedNavError(error)) return true
          const message = error instanceof Error && error.message ? error.message : String(error || 'Could not open that page.')
          if (views.get(tabId) === entry && entry.navSeq === seq) {
            publish(tabId, { loading: false, error: message })
          }
          return false
        })
      let timer
      try {
        return await Promise.race([
          nav,
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(true), NAV_SETTLE_MS)
            timer.unref?.()
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    if (entry.ready) void entry.element.loadURL(url).catch(() => {})
    else entry.pending = url
    return true
  }

  /** A deleted Bot: close its tabs and drop its saved strip. */
  async function forget(botId) {
    ensureTabs(botId)
    for (const tabId of tabs.getSnapshot()[botId]?.ids ?? []) {
      await opening.get(tabId)?.catch(() => {})
      if (shown === tabId) await show(null)
      if (views.get(tabId)?.appView) {
        await bridge.views.close(botId, tabId)
        views.get(tabId)?.stop()
        views.delete(tabId)
      } else await release(tabId)
      owner.delete(tabId)
      pages.set((snapshot) => {
        if (snapshot[tabId] === undefined) return snapshot
        const { [tabId]: _, ...rest } = snapshot
        return rest
      })
    }
    tabs.set((snapshot) => {
      if (snapshot[botId] === undefined) return snapshot
      const { [botId]: _, ...rest } = snapshot
      return rest
    })
    save(botId, undefined)
    seen.delete(botId)
    // The desktop app keeps a Bot's logins on disk; they go with the Bot.
    await bridge.forget?.(`bot:${botId}`)?.catch(error => console.warn('[ds-bot] browser forget', error))
  }

  return {
    tabs,
    pages,
    holds,
    setHolds(value) { holds.set(value && typeof value === 'object' ? value : {}) },
    /** Restore a Bot's saved strip (or an empty one) so the panel can render it. */
    ensureTabs,
    openTab,
    closeTab,
    activate,
    preview,
    show,
    navigate,
    command(tabId, name) {
      const entry = views.get(tabId)
      if (!entry?.ready) return
      if (name === 'back' && entry.element.canGoBack()) entry.element.goBack()
      else if (name === 'forward' && entry.element.canGoForward()) entry.element.goForward()
      else if (name === 'reload') entry.element.reload()
      else if (name === 'stop') entry.element.stop()
    },
    focus(tabId) { views.get(tabId)?.element.focus() },
    /** Execute a script in a specific live tab (used by the in-page element picker). */
    async execute(tabId, script, { allowWhileLoading = false } = {}) {
      const entry = views.get(tabId)
      if (!entry || (!entry.ready && !allowWhileLoading)) return null
      return await entry.element.executeJavaScript(String(script))
    },
    /** Apply preview settings (viewport, bar override, zoom factor, prefers-color-scheme, or error reset) on a tab. */
    async setPreview(tabId, options = {}) {
      if (!tabId || !options || typeof options !== 'object') return false
      const patch = {}
      if (options.clearErrors === true) patch.consoleErrors = []
      if (typeof options.viewport === 'string') patch.previewViewport = options.viewport
      if ('barOverride' in options) patch.previewBarOverride = options.barOverride === null ? null : Boolean(options.barOverride)
      if (typeof options.appearance === 'string') patch.previewAppearance = options.appearance
      if (typeof options.zoom === 'number' && Number.isFinite(options.zoom)) {
        const factor = Math.max(0.25, Math.min(3, options.zoom))
        patch.previewZoom = Math.round(factor * 100)
      }
      if (Object.keys(patch).length > 0) publish(tabId, patch)

      const nativeOptions = {}
      if (options.clearErrors === true) nativeOptions.clearErrors = true
      if (typeof options.appearance === 'string') nativeOptions.appearance = options.appearance
      if (typeof options.zoom === 'number' && Number.isFinite(options.zoom)) nativeOptions.zoom = options.zoom
      if (typeof options.picking === 'boolean') nativeOptions.picking = options.picking
      if (Object.keys(nativeOptions).length === 0) return true

      const entry = views.get(tabId)
      if (!entry) return false
      if (entry.appView) {
        await entry.element.setPreview?.(nativeOptions)
        return true
      }
      if (entry.ready && typeof nativeOptions.zoom === 'number' && typeof entry.element.setZoomFactor === 'function') {
        entry.element.setZoomFactor(Math.max(0.25, Math.min(3, nativeOptions.zoom)))
      }
      return true
    },
    clearConsoleErrors(tabId) {
      publish(tabId, { consoleErrors: [] })
      const entry = views.get(tabId)
      if (entry?.appView) void Promise.resolve(entry.element.setPreview?.({ clearErrors: true })).catch(() => {})
    },
    /** Pages a read can reach: each Bot's active tab, live and showing a document. */
    openPages() {
      const open = {}
      const snapshot = pages.getSnapshot()
      for (const [botId, state] of Object.entries(tabs.getSnapshot())) {
        if (botId === CLASSIC_BROWSER_OWNER) continue
        const tabId = state.active
        const entry = tabId ? views.get(tabId) : undefined
        const page = tabId ? snapshot[tabId] : undefined
        const url = normalizeGuestUrl(page?.url)
        if (entry?.ready && page?.live !== false && url) open[botId] = { url, title: page.title }
      }
      return open
    },
    /** A Bot's read reaches its active tab. */
    async read(botId) {
      const tabId = activeTab(botId)
      const entry = tabId ? views.get(tabId) : undefined
      if (!entry?.ready) throw new Error('This Bot has no browser page open.')
      let timer
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('The page took too long to read.')), READ_TIMEOUT_MS) })
      try {
        const script = await Promise.race([loadReadPageScript(), timeout])
        return await Promise.race([entry.element.executeJavaScript(script), timeout])
      } finally {
        clearTimeout(timer)
      }
    },
    noteRead(botId) {
      const tabId = activeTab(botId)
      if (tabId) publish(tabId, { readAt: Date.now() })
    },
    release,
    forget,
    /** Forget every Bot outside `botIds`, as when Bots were deleted from another window. */
    retain(botIds) {
      const keep = new Set(botIds)
      const known = new Set([...Object.keys(tabs.getSnapshot()), ...Object.keys(saved), ...owner.values(), ...seen])
      for (const entry of views.values()) known.add(entry.botId)
      for (const botId of keep) seen.add(botId)
      return Promise.all([...known].filter(botId => !keep.has(botId)).map(forget))
    },
    dispose() {
      disposed = true
      clearTimeout(resizeLater)
      for (const entry of views.values()) {
        if (entry.appView) void bridge.views.place(entry.tabId, rect ?? { left: 0, top: 0, width: 800, height: 600 }, false)
        else void release(entry.tabId)
      }
      appViewEvents?.()
      layer?.remove()
    },
  }
}

// Longer than the host's idle wait, with time for a round trip before the
// Desktop update inspection deadline. Older hosts may still hold polls longer.
const POLL_TIMEOUT_MS = 8_000

/**
 * Answers `read_browser` and `open_browser` for this window: a long poll (`browser-wait`)
 * reports which Bots have a page open here and brings back read and open requests, each
 * answered with `browser-result`. A change in the open pages ends the poll so the host
 * learns at once.
 * @param {{ browsers: ReturnType<typeof createBotBrowsers>, post: (endpoint:string, payload:any, signal?:AbortSignal) => Promise<any>, clientId?: string, retryMs?: number }} options
 * @returns {() => void} stop
 */
export function serveBrowserReads({ browsers, post, clientId = globalThis.crypto.randomUUID(), retryMs = 1000 }) {
  let stopped = false
  let poll
  let stopBackoff
  let reported = ''
  // The host hands a request out again until the result lands; the job is cached
  // the moment it starts, so a resend during a slow read shares it, and a resend
  // after a failed submit posts the cached answer again.
  const answered = new Map()
  const answer = async ({ id, botId, open: wantOpen = false, url }) => {
    let job = answered.get(id)
    if (job === undefined) {
      job = (async () => {
        try {
          if (wantOpen) {
            const opened = await browsers.openUrl?.(botId, url)
            if (opened === true || opened?.ok === true) return { id, ok: true, opened: true }
            const message = typeof opened?.error === 'string' && opened.error.trim() !== ''
              ? opened.error.trim()
              : 'This Bot has no browser panel here.'
            throw new Error(message)
          }
          const result = { id, ok: true, page: await browsers.read(botId) }
          browsers.noteRead(botId)
          return result
        } catch (error) {
          return { id, ok: false, error: error instanceof Error ? error.message : String(error) }
        }
      })()
      answered.set(id, job)
      if (answered.size > 200) answered.delete(answered.keys().next().value)
    }
    await post('browser-result', await job).catch(error => console.warn('[ds-bot] browser result', error))
  }
  const loop = async () => {
    let failures = 0
    while (!stopped) {
      const current = poll = new AbortController()
      const open = browsers.openPages()
      reported = JSON.stringify(open)
      let expired = false
      const timeout = setTimeout(() => {
        expired = true
        current.abort()
      }, POLL_TIMEOUT_MS)
      try {
        const response = await post('browser-wait', { clientId, open }, current.signal)
        browsers.setHolds?.(response?.holds)
        failures = 0
        const requests = Array.isArray(response) ? response : response?.requests
        for (const request of Array.isArray(requests) ? requests : []) void answer(request)
        continue
      } catch (error) {
        if (stopped) return
        // Page changes can re-poll at once. A lock refusal or a timed-out
        // request should still back off even if the signal was aborted.
        if (current.signal.aborted && !expired && error?.code !== 'HTTP_503') continue
        failures += 1
      } finally {
        clearTimeout(timeout)
      }
      await new Promise(resolve => {
        const timer = setTimeout(resolve, Math.min(30_000, retryMs * 2 ** Math.min(failures, 5)))
        stopBackoff = () => { clearTimeout(timer); resolve() }
      })
      stopBackoff = undefined
    }
  }
  // Both sources feed openPages(): pages carries each tab's state, tabs carries which
  // tab is active. Switching the active tab touches only the tabs source, and the host
  // must still learn at once which page a read would reach. The serialized signature
  // keeps the poll alive when a change does not alter what a read sees.
  const reReport = () => {
    if (JSON.stringify(browsers.openPages()) !== reported) poll?.abort()
  }
  const offPages = browsers.pages.subscribe(reReport)
  const offTabs = browsers.tabs?.subscribe?.(reReport) ?? (() => {})
  void loop()
  return () => {
    stopped = true
    offPages()
    offTabs()
    poll?.abort()
    stopBackoff?.()
  }
}
