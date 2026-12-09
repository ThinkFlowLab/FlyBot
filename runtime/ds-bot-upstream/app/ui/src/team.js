// The team as the window keeps it: the Bot views' own sources and actions, fed by the
// engine's `state` endpoint and live feed. The views also read a few Session facts that
// DSH keeps for them in the plugin; here the window keeps those as well.
import { useRef, useSyncExternalStore } from 'react'
import { agentSessionToReuse, singleFlight } from '../../../ds-bot/src/client/agent-new.js'
import { watchAgentTerminals } from '../../../ds-bot/src/client/agent-terminals.js'
import { call } from '../../../ds-bot/src/client/api.js'
import { noticeApprovals } from '../../../ds-bot/src/client/approval-notices.js'
import { watchBotCompletions } from '../../../ds-bot/src/client/bot-completions.js'
import { workPhrase } from '../../../ds-bot/src/client/cells.js'
import { frameLayout } from '../../../ds-bot/src/client/frame-layout.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { messageJumpTarget } from '../../../ds-bot/src/client/message-jump.js'
import { requestPreparation } from '../../../ds-bot/src/client/speech.js'
import {
  canonicalNavigationTarget,
  createSessionHistory,
  isNavigationTargetReachable,
} from '../../../ds-bot/src/client/session-history.js'
import { writeMode } from '../../../ds-bot/src/client/surface.js'
import {
  createBrowserController,
  createDraftFiles,
  createFeedController,
  createNavigationActions,
  createSessionStore,
  createStoreActions,
  createTeamPull,
  createTeamStore,
  createUpdateController,
  EMPTY_PENDING,
  ownerOfSession,
  pruneRemovedChatDrafts,
  sectionFoldWrites,
  startComputerBridge,
  teamActions,
} from '../../../ds-bot/src/client/team-core/index.js'
import { currentPart } from '../../../ds-bot/src/client/text.js'
import { deepEqual } from '../../../ds-bot/src/client/sources.js'
import { registry } from '../../../ds-bot/src/client/themes.js'
import { activityTime, mergeActivityTime } from '../../../ds-bot/src/shared/conversation-order.js'
import { openFeed } from './api.js'
import { consumeInitialStatePrefetch } from './boot-prefetch.js'
import { uploadAttachment as uploadAttachmentHttp } from './upload.js'
import { createDesktopAccountBridge, publishDesktopAccountState, subscribeDesktopAccountState } from './deepseek-account.js'

export { publishDesktopAccountState, subscribeDesktopAccountState }
import { pruneFailedSends } from './failed-send-bar.js'
import { slots } from './slots.js'

// Memory news and connector states change without a notice on the feed.
const CATCH_UP_MS = 15_000
const RECONNECT_NOTICE_MS = 2_000
const SHOWN_SESSION_KEY = 'ds-bot:desktop-session'
export const CLASSIC_BROWSER_OWNER = 'classic'

// A selection from a source. The value is kept per snapshot and selector, so React reads
// one value until the source changes.
function useSelect(source, selector) {
  const kept = useRef(null)
  const read = () => {
    const snapshot = source.getSnapshot()
    const last = kept.current
    if (last?.snapshot === snapshot && last.selector === selector) return last.value
    const value = selector(snapshot)
    kept.current = { snapshot, selector, value: last && Object.is(last.value, value) ? last.value : value }
    return kept.current.value
  }
  return useSyncExternalStore(source.subscribe, read)
}

const setChanged = (source, value) => { if (!deepEqual(source.getSnapshot(), value)) source.set(value) }

export function createTeam() {
  const store = createTeamStore({ extraUi: { rightPanel: null }, initialViewport: 1280 })
  const {
    roster,
    ui,
    activity,
    work,
    computer,
    memoryNews,
    live,
    cards,
    heldCards,
    turnClock,
    botCompletions,
    update,
    surface,
    sidebarPref,
    layout,
    questionDrafts,
    partFor,
  } = store

  let restartFeed = () => {}

  // Remember positions in both modes so switching Bot <-> Classic preserves each side.
  let lastTeamSession = null
  let lastAgentSession = null
  const sessionHistory = createSessionHistory()
  let applyingHistory = 0
  // Session storage survives a reload of this window, including after renderer loss.
  let restoreSession = null
  try { restoreSession = globalThis.sessionStorage?.getItem(SHOWN_SESSION_KEY) ?? null } catch { /* storage unavailable */ }
  let terminalNonceSeq = 0
  const agentNewInFlight = new Map()
  const pendingAgentSession = new Map()
  let classicSeq = 0
  const sessionHooks = new Map()
  const draftFilesCtrl = createDraftFiles()

  const sessionStore = createSessionStore({
    store,
    workPhrase,
    onNoteLive: (sid, kind, value) => actions.noteLive(sid, kind, value),
    onShow: (id, snap) => {
      if (snap.agentOf?.[id] !== undefined) lastAgentSession = id
      else if (snap.byId?.[id] !== undefined || snap.roomsById?.[id] !== undefined) lastTeamSession = id
    },
    onPruneExtra: (keep) => {
      for (const id of [...sessionHooks.keys()]) if (!keep(id)) sessionHooks.delete(id)
      draftFilesCtrl.pruneBySessions(keep)
    },
  })
  const {
    sessions,
    status,
    sent,
    shown,
    userQuestions,
    sessionQueues,
    connection,
    chat,
    editRow,
    setStatus,
    clearShown,
    show,
    mergeSessionQueues,
    setUserQuestions,
    followWork,
    pruneSessions,
  } = sessionStore

  // Bot browsers need a webview bridge: DSH Desktop's, or the desktop app's of the
  // same shape. Classic mode shares the same browser view plumbing under a dedicated owner key.
  const resolveBrowserOwner = (id) => {
    const snap = roster.getSnapshot()
    const bot = id ? snap.byId?.[id] : undefined
    if (bot) return { ownerId: bot.id, detailsId: id, isClassic: false, toggleId: bot.id }
    if (id === CLASSIC_BROWSER_OWNER || surface.getSnapshot().mode === 'agent') {
      return { ownerId: CLASSIC_BROWSER_OWNER, detailsId: shown.getSnapshot() || CLASSIC_BROWSER_OWNER, isClassic: true, toggleId: CLASSIC_BROWSER_OWNER }
    }
    return null
  }
  const browserCtrl = createBrowserController({
    call,
    store,
    resolveOwner: resolveBrowserOwner,
    extraRetainIds: () => [CLASSIC_BROWSER_OWNER],
    yieldBrowser: () => true,
    onClosePanel: () => actions.closePanel(),
    onTabsEmptied: (botId) => {
      const snap = roster.getSnapshot()
      ui.set((state) => {
        if (!state.details || state.view !== 'browser') return state
        const subjectBot = snap.byId?.[state.details]
        if (subjectBot && subjectBot.id !== botId) return state
        if (!subjectBot && botId !== CLASSIC_BROWSER_OWNER) return state
        const hasWorkspace = (state.rightPanel?.tabs?.length ?? 0) > 0
        if (hasWorkspace) return { ...state, view: 'workspace', renaming: false, tab: null }
        const hasSide = Boolean(subjectBot && state.side && (snap.sideChats?.[subjectBot.id] ?? []).some(entry => entry?.id === state.side))
        if (hasSide) return { ...state, view: 'side', renaming: false, tab: null }
        if (subjectBot || snap.roomsById?.[state.details]) return { ...state, view: 'details', renaming: false, tab: null }
        return { ...state, details: null, view: 'details', renaming: false, tab: null, side: null, task: null, panelYield: false, rightPanel: null }
      })
    },
    reconcileUi: (snapshot, on) => {
      // A panel open on a deleted subject or unavailable browser falls back cleanly to
      // workspace (if open), details (if subject still exists), or closes completely.
      ui.set((state) => {
        if (!state.details) return state
        const hasBot = Boolean(snapshot.byId[state.details])
        const hasRoom = Boolean(snapshot.roomsById?.[state.details])
        const hasWorkspace = (state.rightPanel?.tabs?.length ?? 0) > 0
        const isClassicBrowser = !hasBot && !hasRoom && surface.getSnapshot().mode === 'agent'
        if (state.view === 'browser') {
          if (on && (hasBot || isClassicBrowser)) return state
          if (hasWorkspace) return { ...state, view: 'workspace' }
          if (hasBot || hasRoom) return { ...state, view: 'details' }
          return { ...state, details: null, view: 'details', renaming: false, tab: null, side: null, task: null, panelYield: false, rightPanel: null }
        }
        if (!hasBot && !hasRoom && !hasWorkspace) {
          return { ...state, details: null, view: 'details', renaming: false, tab: null, side: null, task: null, panelYield: false, rightPanel: null }
        }
        return state
      })
    },
  })
  const { hasBrowser, browserHolds, browserPages, browserTabs } = browserCtrl

  const updateCtrl = createUpdateController({ call, update })

  const isAgentSessionId = id => Boolean(id && roster.getSnapshot().agentOf?.[id] !== undefined)
  const latestAgentSession = (agentId) => {
    const agent = roster.getSnapshot().agentsById?.[agentId]
    const ids = agent?.sessions ?? []
    if (ids.length === 0) return undefined
    const list = sessions.getSnapshot().byId
    return [...ids].sort((a, b) => {
      const diff = activityTime(list[b]?.updatedAt) - activityTime(list[a]?.updatedAt)
      return diff || ids.indexOf(b) - ids.indexOf(a)
    })[0]
  }

  const refreshClassicSessions = async () => {
    const mySeq = ++classicSeq
    try {
      const res = await call('engine-classic-sessions')
      if (mySeq !== classicSeq) return
      const rows = Array.isArray(res?.sessions) ? res.sessions : []
      if (rows.length === 0) return
      sessions.set((list) => {
        const nextIds = [...list.ids]
        const nextById = { ...list.byId }
        for (const item of rows) {
          if (!item?.id) continue
          if (!nextIds.includes(item.id)) nextIds.push(item.id)
          const prev = nextById[item.id] ?? { id: item.id }
          nextById[item.id] = {
            ...prev,
            id: item.id,
            title: item.title || prev.title || '',
            displayTitle: item.title || prev.displayTitle || '',
            updatedAt: mergeActivityTime(prev.updatedAt, item.updatedAt),
            running: item.running === true,
            blank: item.blank === true,
            ...(item.workspaceId ? { workspaceId: item.workspaceId } : {}),
          }
        }
        return { ids: nextIds, byId: nextById }
      })
    } catch { /* host without classic metadata leaves existing rows intact */ }
  }

  const foldWrites = sectionFoldWrites()
  const pullCall = (endpoint, payload, signal) => {
    if (endpoint === 'state' && payload?.since === -1 && signal === undefined) {
      const prefetched = consumeInitialStatePrefetch(payload?.locale)
      if (prefetched !== null) return prefetched
    }
    return call(endpoint, payload, signal)
  }
  const { pull, reset: resetPull } = createTeamPull({
    call: pullCall,
    store,
    foldWrites,
    onLiveValue: (value) => {
      if (value.userQuestions !== undefined) setUserQuestions(value.userQuestions)
      if (value.sessionQueues !== undefined) mergeSessionQueues(value.sessionQueues)
      if (value.browserHolds !== undefined) setChanged(browserHolds, value.browserHolds)
    },
    onChatsRemoved: (gone) => {
      pruneRemovedChatDrafts(gone, questionDrafts)
    },
    onHydrated: (indexed) => {
      if ((indexed.agents ?? []).some(agent => (agent.sessions?.length ?? 0) > 0)) {
        void refreshClassicSessions()
      }
      // Follow a Bot or group chat onto its new segment when context rolls over or moves to background.
      // On first load in Bot mode, land on the chosen chat in the same tick as `roster.set` so the
      // team window paints the chat immediately instead of sitting 400 ms on a blank main area.
      const open = shown.getSnapshot()
      const remembered = restoreSession
      restoreSession = null
      if (open) {
        const target = indexed.byId[open] ?? indexed.roomsById[open]
        const nextPart = target ? currentPart(target) : open
        if (nextPart && nextPart !== open) show(nextPart)
      } else if (surface.getSnapshot().mode === 'agent') {
        const firstAgent = (indexed.agents ?? [])[0]
        const target = remembered && indexed.agentOf?.[remembered] !== undefined
          ? remembered
          : firstAgent && (latestAgentSession(firstAgent.id) ?? firstAgent.sessions?.[0])
        if (target) show(target)
      } else {
        const target = (remembered ? (indexed.byId[remembered] ?? indexed.roomsById[remembered])?.id : undefined)
          ?? indexed.mainBotId ?? indexed.bots?.[0]?.id
        if (target) show(partFor(target))
      }
      pruneSessions(indexed)
    },
  })
  const after = promise => promise.then(async (value) => { await pull().catch(() => {}); return value })

  const currentFrameMetrics = () => {
    const state = ui.getSnapshot()
    const rawViewport = typeof window === 'undefined' ? 1280 : window.innerWidth
    const isNarrow = rawViewport <= 768
    const lay = layout.getSnapshot()
    const effectiveSideW = isNarrow
      ? Math.min(lay.width, Math.max(264, Math.round(rawViewport * 0.84)))
      : Math.min(lay.width, Math.max(264, rawViewport - 420))
    const viewport = isNarrow ? Math.min(rawViewport, 680) : rawViewport
    const pref = isNarrow ? (state.leftDrawer ? 'open' : 'hidden') : lay.pref
    return { viewport, sidebarWidth: effectiveSideW, pref }
  }

  const panelFolded = (view) => {
    const state = ui.getSnapshot()
    const metrics = currentFrameMetrics()
    return frameLayout({
      viewport: metrics.viewport,
      sidebarWidth: metrics.sidebarWidth,
      pref: metrics.pref,
      drawer: state.leftDrawer === true,
      panel: { view: view ?? state.view, yielded: state.panelYield === true },
    }).panel === 'folded'
  }

  // The panel's yield flag and the drawer's flag follow the frame: opening a panel
  // that does not fit yields the column to the rail; a panel that fits again, or is
  // closed, and a drawer that no longer applies drop their flags.
  const installFrameSync = () => {
    let lastDetails = ui.getSnapshot().details
    const sync = () => {
      const s = ui.getSnapshot()
      const metrics = currentFrameMetrics()
      const opened = s.details !== null && lastDetails === null
      lastDetails = s.details
      const computed = frameLayout({
        viewport: metrics.viewport,
        sidebarWidth: metrics.sidebarWidth,
        pref: metrics.pref,
        drawer: s.leftDrawer === true,
        panel: s.details === null ? null : { view: s.view, yielded: false },
      })
      if (s.details === null) {
        if (s.panelYield) actions.setPanelYield(false)
      } else if (!s.panelYield && opened && computed.panel === 'folded') actions.setPanelYield(true)
      else if (s.panelYield && computed.panel === 'shown') actions.setPanelYield(false)
      if (s.leftDrawer === true && computed.left !== 'drawer') actions.setLeftDrawer(false)
    }
    const offs = [ui.subscribe(sync), layout.subscribe(sync), sidebarPref.subscribe(sync)]
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', sync)
      offs.push(() => window.removeEventListener('resize', sync))
    }
    return () => { for (const off of offs) off() }
  }

  const accountBridge = createDesktopAccountBridge({
    call,
    after,
    work,
    refreshModels: () => pull().catch(() => {}),
  })
  const nav = createNavigationActions({
    call,
    after,
    pull,
    store,
    onRetry: target => actions.openSession(target),
    onRecovered: target => actions.openSession(target),
    onMissingAfterRecover: () => ui.set(state => (state.pendingOpen === null ? state : { ...state, pendingOpen: null })),
    onLand: target => show(target),
    reportError: (error, where) => actions.reportError?.(error, where),
  })
  const baseActions = teamActions({ call, after, partFor, roster, ui, live, cards, heldCards, turnClock, panelFolded, questionDrafts, foldWrites })
  const speechCall = (endpoint, payload, signal) => call(endpoint, payload, signal).then(
    value => ({ ok: true, value }),
    error => ({ ok: false, error: { code: error?.code ?? 'speech/error', message: error?.message ?? String(error) } }),
  )
  const speechClient = {
    catalog: () => speechCall('speech-catalog', {}),
    configure: patch => speechCall('speech-configure', patch ?? {}),
    prepare: (providerId, options) => speechCall('speech-prepare', { providerId, ...(options === undefined ? {} : { options }) }),
    cancelPreparation: providerId => speechCall('speech-cancel', { providerId }),
    transcribe: (request, signal) => speechCall('speech-transcribe', request ?? {}, signal),
  }

  // Unified right sidebar workspace state: coexists with Bot/Group details, browser, side
  // chats, and tasks inside one shared `BotPanel` strip.
  const WORKSPACE_TABS_STORAGE_KEY = 'dsb.workspace.tabs.v1'
  const MAX_SAVED_WORKSPACE_SESSIONS = 30
  const EMPTY_RIGHT_PANEL = { tabs: [], tab: 'files', previews: {}, collapsedPreviewTabs: [], file: null, fileLine: null, fileEndLine: null, fileSessionId: null, fileRoot: null, fileFallback: null, revealDir: null, revealNonce: 0, changes: null, terminalNonce: 0 }
  const isPreviewTabId = id => id === 'preview' || (typeof id === 'string' && id.startsWith('preview:'))
  const loadSavedWorkspaceMap = () => {
    const out = new Map()
    try {
      const raw = globalThis.localStorage?.getItem(WORKSPACE_TABS_STORAGE_KEY)
      if (!raw) return out
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out
      for (const [key, entry] of Object.entries(parsed)) {
        if (!key || !entry || typeof entry !== 'object') continue
        const previews = {}
        for (const [pid, meta] of Object.entries(entry.previews ?? {})) {
          if (!isPreviewTabId(pid) || pid.startsWith('preview:doc:') || meta?.virtual === true || !meta || typeof meta.path !== 'string' || meta.path === '') continue
          previews[pid] = {
            id: pid,
            path: meta.path,
            line: Number.isInteger(meta.line) && meta.line > 0 ? meta.line : null,
            endLine: Number.isInteger(meta.endLine) && meta.endLine > 0 ? meta.endLine : null,
            lineNonce: 0,
            sessionId: typeof meta.sessionId === 'string' && meta.sessionId !== '' ? meta.sessionId : null,
            botId: typeof meta.botId === 'string' && meta.botId !== '' ? meta.botId : null,
            root: typeof meta.root === 'string' && meta.root !== '' ? meta.root : null,
            fallback: null,
          }
        }
        const previewTabs = Array.isArray(entry.tabs)
          ? entry.tabs.filter(id => typeof id === 'string' && isPreviewTabId(id) && Boolean(previews[id]))
          : Object.keys(previews)
        if (previewTabs.length === 0) continue
        out.set(key, {
          tabs: previewTabs,
          tab: typeof entry.tab === 'string' && entry.tab !== '' ? entry.tab : null,
          previews,
        })
      }
    } catch { /* ignore storage errors */ }
    return out
  }
  const savedWorkspaceBySession = loadSavedWorkspaceMap()
  const persistSavedWorkspaceMap = () => {
    try {
      const obj = {}
      for (const [key, entry] of savedWorkspaceBySession.entries()) obj[key] = entry
      globalThis.localStorage?.setItem(WORKSPACE_TABS_STORAGE_KEY, JSON.stringify(obj))
    } catch { /* ignore storage errors */ }
  }
  const workspaceScopeKey = (sid) => {
    if (!sid || typeof sid !== 'string') return ''
    const snap = roster.getSnapshot?.()
    return snap?.byId?.[sid]?.id ?? snap?.roomsById?.[sid]?.id ?? sid
  }
  const saveSessionWorkspace = (sid, panel) => {
    const key = workspaceScopeKey(sid)
    if (!key) return
    if (!panel) {
      if (savedWorkspaceBySession.delete(key)) persistSavedWorkspaceMap()
      return
    }
    const normalized = normalizeRightPanel(panel)
    const previews = {}
    for (const id of normalized.tabs) {
      if (!isPreviewTabId(id) || id.startsWith('preview:doc:')) continue
      const entry = normalized.previews?.[id]
      if (!entry || entry.virtual === true || typeof entry.path !== 'string' || entry.path === '') continue
      previews[id] = {
        id,
        path: entry.path,
        line: Number.isInteger(entry.line) && entry.line > 0 ? entry.line : null,
        endLine: Number.isInteger(entry.endLine) && entry.endLine > 0 ? entry.endLine : null,
        lineNonce: 0,
        sessionId: typeof entry.sessionId === 'string' && entry.sessionId !== '' ? entry.sessionId : null,
        botId: typeof entry.botId === 'string' && entry.botId !== '' ? entry.botId : null,
        root: typeof entry.root === 'string' && entry.root !== '' ? entry.root : null,
        fallback: null,
      }
    }
    const previewTabs = normalized.tabs.filter(id => isPreviewTabId(id) && Boolean(previews[id]))
    if (previewTabs.length === 0) {
      if (savedWorkspaceBySession.delete(key)) persistSavedWorkspaceMap()
      return
    }
    savedWorkspaceBySession.delete(key)
    savedWorkspaceBySession.set(key, {
      tabs: previewTabs,
      tab: normalized.tab && normalized.tab !== 'changes' ? normalized.tab : null,
      previews,
    })
    while (savedWorkspaceBySession.size > MAX_SAVED_WORKSPACE_SESSIONS) {
      const oldest = savedWorkspaceBySession.keys().next().value
      if (oldest === undefined) break
      savedWorkspaceBySession.delete(oldest)
    }
    persistSavedWorkspaceMap()
  }
  const switchWorkspaceForSession = (prevSid, nextSid, currentPanel, panelOpen = Boolean(currentPanel)) => {
    if (prevSid && currentPanel) saveSessionWorkspace(prevSid, currentPanel)
    const pruned = pruneStaleWorkspace(currentPanel)
    const nextKey = workspaceScopeKey(nextSid)
    const saved = nextKey ? savedWorkspaceBySession.get(nextKey) : null
    if (!saved || saved.tabs.length === 0) return pruned
    // Only restore saved preview tabs when the right panel is open; if the panel
    // was completely closed, keep it closed until reopened.
    if (!panelOpen && !currentPanel) return null
    const baseTabs = pruned?.tabs ?? []
    const mergedTabs = [...baseTabs]
    for (const id of saved.tabs) {
      if (!mergedTabs.includes(id)) mergedTabs.push(id)
    }
    const restoredPreviews = { ...saved.previews }
    const activeTab = saved.tab && mergedTabs.includes(saved.tab)
      ? saved.tab
      : (pruned?.tab && mergedTabs.includes(pruned.tab) ? pruned.tab : mergedTabs[mergedTabs.length - 1])
    return syncActivePreviewFields({
      ...(pruned ?? EMPTY_RIGHT_PANEL),
      tabs: mergedTabs,
      tab: activeTab,
      previews: restoredPreviews,
      collapsedPreviewTabs: [],
      revealDir: null,
      changes: null,
    })
  }
  const normalizePreviewPosix = (raw) => {
    if (typeof raw !== 'string' || raw === '') return ''
    const isUnc = raw.startsWith('\\\\') || raw.startsWith('//')
    let s = raw.replace(/\\/g, '/')
    let prefix = ''
    if (isUnc) {
      prefix = '//'
      s = s.replace(/^\/+/, '')
    } else if (/^[A-Za-z]:\//.test(s)) {
      prefix = `${s[0].toLowerCase()}:/`
      s = s.slice(3)
    } else if (s.startsWith('/')) {
      prefix = '/'
      s = s.slice(1)
    }
    const out = []
    for (const part of s.split('/')) {
      if (part === '' || part === '.') continue
      if (part === '..') {
        if (out.length > 0 && out.at(-1) !== '..') out.pop()
        else if (!prefix) out.push('..')
      } else {
        out.push(part)
      }
    }
    return prefix + out.join('/')
  }
  const canonicalPreviewPath = (target, root = null) => {
    const normTarget = normalizePreviewPosix(target)
    if (!normTarget) return ''
    if (normTarget.startsWith('/') || /^[a-z]:\//.test(normTarget)) return normTarget
    const normRoot = normalizePreviewPosix(root)
    if (!normRoot) return normTarget
    return normalizePreviewPosix(`${normRoot}/${normTarget}`)
  }
  const previewTabIdFor = (path, sessionId, root) => {
    const canon = canonicalPreviewPath(path, root)
    if (canon.startsWith('/') || /^[a-z]:\//.test(canon)) return `preview:${canon}`
    return `preview:${sessionId ?? ''}:${root ?? ''}:${canon || path}`
  }
  const syncActivePreviewFields = (panel) => {
    const activePreview = isPreviewTabId(panel.tab) ? (panel.previews?.[panel.tab] ?? null) : null
    if (activePreview) {
      return {
        ...panel,
        file: activePreview.path,
        fileLine: activePreview.line ?? null,
        fileEndLine: activePreview.endLine ?? null,
        fileSessionId: activePreview.sessionId ?? null,
        fileRoot: activePreview.root ?? null,
        fileFallback: activePreview.fallback ?? null,
      }
    }
    const firstPreviewId = panel.tabs.find(id => isPreviewTabId(id) && panel.previews?.[id])
    const fallbackPreview = firstPreviewId ? panel.previews[firstPreviewId] : null
    return {
      ...panel,
      file: fallbackPreview?.path ?? null,
      fileLine: fallbackPreview?.line ?? null,
      fileEndLine: fallbackPreview?.endLine ?? null,
      fileSessionId: fallbackPreview?.sessionId ?? null,
      fileRoot: fallbackPreview?.root ?? null,
      fileFallback: fallbackPreview?.fallback ?? null,
    }
  }
  const normalizeRightPanel = (prev) => {
    if (!prev || typeof prev !== 'object') return { ...EMPTY_RIGHT_PANEL, tabs: [], previews: {} }
    const tabs = Array.isArray(prev.tabs)
      ? prev.tabs.filter(id => typeof id === 'string' && id !== '')
      : (typeof prev.tab === 'string' && prev.tab !== '' ? [prev.tab] : [])
    const previews = prev.previews && typeof prev.previews === 'object' ? { ...prev.previews } : {}
    if (tabs.includes('preview') && prev.file && !previews.preview) {
      previews.preview = {
        id: 'preview',
        path: prev.file,
        line: prev.fileLine ?? null,
        endLine: prev.fileEndLine ?? null,
        sessionId: prev.fileSessionId ?? null,
        root: prev.fileRoot ?? null,
        fallback: prev.fileFallback ?? null,
      }
    }
    return { ...EMPTY_RIGHT_PANEL, ...prev, tabs, previews }
  }
  const pruneStaleWorkspace = (prev) => {
    if (!prev) return null
    const normalized = normalizeRightPanel(prev)
    const keptTabs = normalized.tabs.filter(id => !isPreviewTabId(id) && id !== 'changes')
    if (keptTabs.length === 0) return null
    const nextTab = keptTabs.includes(normalized.tab) ? normalized.tab : keptTabs[keptTabs.length - 1]
    const hadPreviews = Object.keys(normalized.previews).length > 0
    const changed = keptTabs.length !== normalized.tabs.length
      || nextTab !== prev.tab
      || hadPreviews
      || prev.file !== null
      || prev.fileLine !== null
      || prev.fileEndLine !== null
      || prev.fileSessionId !== null
      || prev.fileRoot !== null
      || prev.revealDir !== null
      || prev.changes !== null
    if (!changed) return prev
    return {
      ...normalized,
      tabs: keptTabs,
      tab: nextTab,
      previews: {},
      collapsedPreviewTabs: [],
      file: null,
      fileLine: null,
      fileEndLine: null,
      fileSessionId: null,
      fileRoot: null,
      fileFallback: null,
      revealDir: null,
      changes: null,
    }
  }
  const openWorkspaceTab = (tabId, updateFn, fallbackSubject = null) => {
    if (typeof tabId !== 'string' || tabId === '') return
    const snap = roster.getSnapshot()
    const fallbackId = shown.getSnapshot() ?? fallbackSubject ?? snap.mainBotId ?? snap.bots?.[0]?.id ?? null
    ui.set((state) => {
      const prev = normalizeRightPanel(state.rightPanel)
      const isNewTab = !prev.tabs.includes(tabId)
      const nextTabs = isNewTab ? [...prev.tabs, tabId] : prev.tabs
      const base = { ...prev, tabs: nextTabs, tab: tabId }
      const nextPanel = typeof updateFn === 'function' ? updateFn(base) : base
      const fromCollapsed = (state.details === null && prev.tabs.length === 0)
        || (state.view === 'workspace' && prev.collapsedPreviewTabs.includes(prev.tab))
      const inheritsCollapse = isNewTab && isPreviewTabId(tabId) && fromCollapsed
      const collapsedPreviewTabs = nextPanel.tabs.filter(id => prev.collapsedPreviewTabs.includes(id) || (inheritsCollapse && id === tabId))
      const details = state.details ?? fallbackId
      const nextRightPanel = { ...nextPanel, collapsedPreviewTabs }
      saveSessionWorkspace(shown.getSnapshot() ?? fallbackSubject, nextRightPanel)
      return {
        ...state,
        details,
        view: 'workspace',
        renaming: false,
        tab: null,
        panelYield: true,
        rightPanel: nextRightPanel,
      }
    })
  }

  const actions = {
    ...baseActions,
    ...createStoreActions({ store, clearPanelYieldOnToggle: true }),
    ...nav.actions,
    ...updateCtrl.actions,
    ...browserCtrl.actions,
    openGroupActivity: (roomId, botId, since, switching) => {
      if (!roster.getSnapshot().roomsById[roomId]?.members.includes(botId)) return
      ui.set(state => ({ ...state, groupActivity: { roomId, botId, since, switching } }))
    },
    closeGroupActivity: () => ui.set(state => (state.groupActivity ? { ...state, groupActivity: null } : state)),
    draftFiles: draftFilesCtrl.draftFiles,
    restoreDraftFiles: draftFilesCtrl.restoreDraftFiles,
    releaseDraftFiles: draftFilesCtrl.releaseDraftFiles,
    closePanel: () => {
      baseActions.closePanel()
      ui.set(state => (state.rightPanel !== null || state.panelYield ? { ...state, rightPanel: null, panelYield: false } : state))
    },
    closeOverlay: () => {
      if (ui.getSnapshot().groupActivity) {
        actions.closeGroupActivity()
        return
      }
      const hadDialog = Boolean(ui.getSnapshot().newChat || ui.getSnapshot().exchange)
      baseActions.closeOverlay()
      if (!hadDialog) {
        ui.set(state => (state.details === null && (state.rightPanel !== null || state.panelYield) ? { ...state, rightPanel: null, panelYield: false } : state))
      }
    },
    toggleDetails: (id, force) => {
      baseActions.toggleDetails(id, force)
      ui.set(state => (state.details === null && (state.rightPanel !== null || state.panelYield) ? { ...state, rightPanel: null, panelYield: false } : state))
    },
    selectPanel: (id) => {
      if (typeof id !== 'string' || id === '') return
      if (id === 'files' || id === 'terminal' || id === 'preview' || id === 'changes') {
        openWorkspaceTab(id)
        return
      }
      if (
        id === 'overview' || id === 'account' || id === 'general' || id === 'shortcuts' || id === 'appearance'
        || id === 'models' || id === 'local-agents' || id === 'bot-models' || id === 'deepseek-services'
        || id === 'bots' || id === 'groups' || id === 'schedules'
        || id === 'connectors' || id === 'im' || id === 'phone' || id === 'api'
        || id === 'computer' || id === 'browser' || id === 'web-search' || id === 'capabilities' || id === 'secrets'
        || id === 'plugins' || id === 'usage' || id === 'about' || id === 'privacy' || id === 'feedback'
      ) {
        actions.openSettings(id)
        return
      }
      actions.openSettings('overview')
    },
    // The full-pane overlays sit above the conversation, so opening one dismisses them.
    // Switching conversations also clears any preview/diff belonging to the previous workspace.
    isAgentSession: id => isAgentSessionId(id),
    setSurface: async (mode) => {
      const nextMode = mode === 'agent' ? 'agent' : 'bot'
      const prevShown = shown.getSnapshot()
      if (prevShown) {
        if (isAgentSessionId(prevShown)) lastAgentSession = prevShown
        else lastTeamSession = prevShown
      }
      if ((nextMode === 'agent' && prevShown && !isAgentSessionId(prevShown))
        || (nextMode === 'bot' && prevShown && isAgentSessionId(prevShown))) {
        clearShown()
      }
      ui.set(state => ({
        ...state,
        details: null,
        view: 'details',
        renaming: false,
        tab: null,
        side: null,
        task: null,
        panelYield: false,
        rightPanel: null,
        newChat: null,
        inbox: false,
        exchange: null,
        menu: null,
        palette: null,
        groupSearch: null,
        groupActivity: null,
        settings: null,
        releaseNotes: null,
        shortcuts: false,
      }))
      writeMode(nextMode)
      surface.set({ mode: nextMode })
      const snap = roster.getSnapshot()
      if (nextMode === 'agent') {
        const agent = (snap.agents ?? [])[0]
        if (lastAgentSession && snap.agentOf?.[lastAgentSession] !== undefined) {
          actions.openAgentSession(lastAgentSession)
          return
        }
        if (agent) {
          const latest = latestAgentSession(agent.id)
          if (latest) { actions.openAgentSession(latest); return }
          if (!snap.readOnly) {
            try { await actions.newAgentSession(agent.id) } catch (error) { actions.reportError?.(error, 'agent-session') }
          }
          return
        }
        if (!snap.readOnly) {
          try { await actions.addAgent() } catch (error) { actions.reportError?.(error, 'agent-session') }
        }
        return
      }
      const targetTeam = lastTeamSession && (snap.byId?.[lastTeamSession] !== undefined || snap.roomsById?.[lastTeamSession] !== undefined)
        ? lastTeamSession
        : (snap.mainBotId ?? snap.bots?.[0]?.id)
      if (targetTeam) actions.openSession(targetTeam)
    },
    openSession: (id, message) => {
      if (isAgentSessionId(id)) {
        actions.openAgentSession(id)
        return
      }
      nav.bumpNavSeq()
      if (surface.getSnapshot().mode === 'agent') {
        writeMode('bot')
        surface.set({ mode: 'bot' })
      }
      lastTeamSession = id
      const prevShown = shown.getSnapshot()
      const next = partFor(id)
      const switched = next !== prevShown
      const fromInbox = ui.getSnapshot().inbox === true
      show(next)
      ui.set((state) => {
        const messageJump = next === id ? messageJumpTarget(id, message) : null
        const dropOverlay = Boolean(state.newChat || state.exchange || state.menu || state.palette || state.groupSearch || state.groupActivity || state.shortcuts || state.inbox || state.inboxTarget || state.pendingOpen)
        const rp = switched ? switchWorkspaceForSession(prevShown, next, state.rightPanel, Boolean(state.details)) : state.rightPanel
        const foldWorkspace = switched && state.view === 'workspace' && rp === null
        if (!dropOverlay && rp === state.rightPanel && !foldWorkspace && !messageJump && !state.messageJump) return state
        return {
          ...state,
          messageJump,
          ...(dropOverlay ? { newChat: null, exchange: null, menu: null, palette: null, groupSearch: null, groupActivity: null, shortcuts: false, inbox: false, inboxTarget: fromInbox ? next : null, pendingOpen: null } : {}),
          ...(foldWorkspace ? { view: 'details' } : {}),
          rightPanel: rp,
        }
      })
    },
    openAgentSession: (sessionId) => {
      if (!sessionId) return
      nav.bumpNavSeq()
      const prevShown = shown.getSnapshot()
      const switched = sessionId !== prevShown
      const fromInbox = ui.getSnapshot().inbox === true
      lastAgentSession = sessionId
      const hasClassicBrowser = Boolean(
        roster.getSnapshot().browser === true
        && hasBrowser
        && (browserTabs.getSnapshot()[CLASSIC_BROWSER_OWNER]?.ids?.length ?? 0) > 0,
      )
      show(sessionId)
      ui.set((state) => {
        const rp = switched ? switchWorkspaceForSession(prevShown, sessionId, state.rightPanel, Boolean(state.details)) : state.rightPanel
        const hasWorkspace = rp !== null && rp.tabs.length > 0
        const keepBrowser = Boolean(state.details && state.view === 'browser' && hasClassicBrowser)
        const keepWorkspace = Boolean(state.details && hasWorkspace)
        const keepPanel = keepBrowser || keepWorkspace
        return {
          ...state,
          ...(keepPanel
            ? {
                details: sessionId,
                view: keepBrowser ? 'browser' : 'workspace',
                renaming: false,
                tab: null,
                side: null,
                task: null,
              }
            : { details: null, view: 'details', renaming: false, tab: null, side: null, task: null, panelYield: false }),
          newChat: null,
          exchange: null,
          menu: null,
          palette: null,
          groupSearch: null,
          groupActivity: null,
          shortcuts: false,
          inbox: false,
          inboxTarget: fromInbox ? sessionId : null,
          pendingOpen: null,
          rightPanel: keepWorkspace ? rp : null,
        }
      })
    },
    addAgent: async (options = {}) => {
      const agentPreset = typeof options?.agentPreset === 'string' && options.agentPreset.trim() !== '' ? options.agentPreset.trim() : undefined
      const agent = await after(call('add-agent', agentPreset ? { agentPreset } : {}))
      await refreshClassicSessions()
      if (agent?.sessions?.[0] !== undefined) actions.openAgentSession(agent.sessions[0])
      return agent
    },
    openAgent: (agentId) => {
      const agent = roster.getSnapshot().agentsById?.[agentId]
      if (agent === undefined) return undefined
      const latest = latestAgentSession(agentId)
      if (latest === undefined) return actions.newAgentSession(agentId)
      actions.openAgentSession(latest)
      return latest
    },
    newAgentSession: async (agentId, options = {}) => {
      const agent = roster.getSnapshot().agentsById?.[agentId]
      if (agent === undefined) return undefined
      const agentPreset = typeof options?.agentPreset === 'string' && options.agentPreset.trim() !== '' ? options.agentPreset.trim() : undefined
      const flightKey = agentPreset ? `${agentId}:${agentPreset}` : agentId
      return singleFlight(agentNewInFlight, flightKey, async () => {
        const list = sessions.getSnapshot()
        const latest = latestAgentSession(agentId)
        if (!agentPreset) {
          const pending = pendingAgentSession.get(agentId)
          const pendingRow = pending !== undefined ? list.byId[pending] : undefined
          const agentHasPending = pending !== undefined && (agent.sessions ?? []).includes(pending)
          if (pending !== undefined && ((pendingRow !== undefined && agentHasPending) || pendingRow?.blank === false)) {
            pendingAgentSession.delete(agentId)
          }
          const candidateLatest = pending !== undefined && !agentHasPending && pendingRow?.blank === true ? pending : latest
          const reuse = agentSessionToReuse(list, candidateLatest, pendingAgentSession.get(agentId))
          if (reuse !== undefined) {
            actions.openAgentSession(reuse)
            return reuse
          }
        }
        const latestRow = latest ? list.byId[latest] : undefined
        const { sessionId } = await after(call('agent-session', {
          agentId,
          ...(typeof options?.workDir === 'string'
            ? { workDir: options.workDir }
            : (latestRow?.workspaceId ? { workspaceId: latestRow.workspaceId } : {})),
          ...(agentPreset ? { agentPreset } : {}),
        }))
        if (!agentPreset && sessions.getSnapshot().byId[sessionId] === undefined) {
          pendingAgentSession.set(agentId, sessionId)
        }
        editRow(sessionId, row => ({ ...row, id: sessionId, updatedAt: Date.now(), blank: true }))
        actions.openAgentSession(sessionId)
        void refreshClassicSessions()
        return sessionId
      })
    },
    archiveAgentSession: async (agentId, sessionId) => {
      await after(call('agent-archive', { agentId, sessionId }))
      if (pendingAgentSession.get(agentId) === sessionId) pendingAgentSession.delete(agentId)
      pruneRemovedChatDrafts([sessionId], questionDrafts)
      pruneFailedSends([sessionId])
      if (lastAgentSession === sessionId) lastAgentSession = null
      if (shown.getSnapshot() === sessionId) {
        const snap = roster.getSnapshot()
        const rest = snap.agentsById?.[agentId]?.sessions ?? []
        if (rest.length > 0) actions.openAgent(agentId)
        else if (surface.getSnapshot().mode === 'agent') shown.set(null)
        else if (snap.mainBotId) actions.openSession(snap.mainBotId)
        else shown.set(null)
      }
      void refreshClassicSessions()
    },
    renameAgentSession: async (agentId, sessionId, title) => {
      await after(call('agent-rename', { agentId, sessionId, title }))
      const clean = String(title ?? '').trim()
      editRow(sessionId, row => ({ ...row, title: clean, displayTitle: clean, blank: false }))
      void refreshClassicSessions()
    },
    forkSession: async (sessionId, options = {}) => {
      if (!sessionId) return undefined
      const res = await after(call('session-fork', {
        sessionId,
        ...(Number.isSafeInteger(options?.atSeq) && options.atSeq >= 0 ? { atSeq: options.atSeq } : {}),
      }))
      const forkedId = res?.sessionId
      if (typeof forkedId === 'string' && forkedId !== '') {
        editRow(forkedId, row => ({ ...row, id: forkedId, updatedAt: Date.now(), blank: false }))
        actions.openAgentSession(forkedId)
        void refreshClassicSessions()
      }
      return forkedId
    },
    setClassicWorkDir: async (sessionId, path) => {
      const snap = roster.getSnapshot()
      if (snap.readOnly) return undefined
      const agentId = (sessionId && snap.agentOf?.[sessionId]) ?? (snap.agents ?? [])[0]?.id
      if (!agentId) return undefined
      const prevRow = sessionId ? sessions.getSnapshot().byId?.[sessionId] : undefined
      const wasBlank = prevRow?.blank === true && !(Array.isArray(prevRow?.projectionValues?.turnOutline) && prevRow.projectionValues.turnOutline.length > 0)
      const { sessionId: nextId } = await after(call('agent-session', {
        agentId,
        workDir: typeof path === 'string' ? path : '',
      }))
      editRow(nextId, row => ({ ...row, id: nextId, updatedAt: Date.now(), blank: true }))
      actions.openAgentSession(nextId)
      if (wasBlank && sessionId && sessionId !== nextId) {
        void actions.archiveAgentSession(agentId, sessionId).catch(() => {})
      }
      void refreshClassicSessions()
      return nextId
    },
    removeAgent: async (agentId) => {
      const owned = roster.getSnapshot().agentsById?.[agentId]?.sessions ?? []
      const result = await after(call('remove-agent', { agentId }))
      pendingAgentSession.delete(agentId)
      if (owned.length > 0) {
        pruneRemovedChatDrafts(owned, questionDrafts)
        pruneFailedSends(owned)
      }
      if (owned.includes(lastAgentSession)) lastAgentSession = null
      const currentShown = shown.getSnapshot()
      if (currentShown !== null && owned.includes(currentShown)) {
        const snap = roster.getSnapshot()
        if (surface.getSnapshot().mode === 'agent') shown.set(null)
        else if (snap.mainBotId) actions.openSession(snap.mainBotId)
        else shown.set(null)
      }
      return result
    },
    stopAgent: (agentId, sessionId) => after(call('stop-agent', sessionId ? { agentId, sessionId } : { agentId })),
    stopSubagent: (sessionId, parentSessionId) => after(call('stop-subagent', {
      sessionId,
      ...(parentSessionId ? { parentSessionId } : {}),
    })),
    sessionControls: sessionId => call('session-controls', { sessionId }),
    selectSessionModel: (sessionId, ref, effort) => after(call('session-model', {
      sessionId,
      ...(ref !== undefined ? { ref } : {}),
      ...(effort !== undefined ? { effort } : {}),
    })),
    setSessionPermission: (sessionId, preset) => after(call('session-permission', { sessionId, preset })),
    sessionCommands: (sessionId, options) => call('session-commands', {
      sessionId,
      ...(options?.wake ? { wake: true } : {}),
    }),
    runSessionCommand: (sessionId, line, extra) => after(call('session-command-run', {
      sessionId,
      line,
      ...(extra?.images?.length ? { images: extra.images } : {}),
      ...(extra?.files?.length ? { files: extra.files } : {}),
    })),
    sessionSkills: sessionId => call('session-skills', { sessionId }),
    sessionFiles: (sessionId, query = '') => call('session-files', { sessionId, query }),
    recordSessionFeedback: (sessionId, { text, category } = {}) => after(call('session-feedback', {
      sessionId,
      ...(typeof text === 'string' && text.trim() !== '' ? { text: text.trim() } : {}),
      ...(typeof category === 'string' && category !== '' ? { category } : {}),
    })),
    uploadAttachment: (file, opts) => uploadAttachmentHttp(file, opts),
    answerUserQuestion: (sessionId, requestId, answers) => after(call('session-question-answer', { sessionId, requestId, answers })),
    dismissUserQuestion: (sessionId, requestId) => after(call('session-question-dismiss', { sessionId, requestId })),
    holdUserQuestion: (sessionId, requestId, held = true) => after(call('session-question-hold', { sessionId, requestId, held })),
    updateSessionQueue: (sessionId, itemId, action) => after(call('session-queue-update', { sessionId, itemId, action })),
    steerSessionQueue: (sessionId, itemIds) => after(call('session-queue-update', {
      sessionId,
      ...(Array.isArray(itemIds) && itemIds.length > 0 ? { itemIds } : {}),
      action: { kind: 'steer-all' },
    })),
    createClassicSession: (options = {}) => {
      const snap = roster.getSnapshot()
      if (snap.readOnly) return undefined
      const agent = (snap.agents ?? [])[0]
      return agent ? actions.newAgentSession(agent.id, options) : actions.addAgent(options)
    },
    startPresetCreator: async () => {
      const snap = roster.getSnapshot()
      if (snap.readOnly) return undefined
      const prevShown = shown.getSnapshot()
      if (prevShown && !isAgentSessionId(prevShown)) lastTeamSession = prevShown
      if (surface.getSnapshot().mode !== 'agent') {
        clearShown()
        surface.set({ mode: 'agent' })
        writeMode('agent')
      }
      return actions.createClassicSession({ agentPreset: 'cordis' })
    },
    refreshLocale: () => pull().catch(() => {}),
    refreshClassicSessions: async () => {
      await pull().catch(() => {})
      await refreshClassicSessions()
    },
    steerQueued: async (sessionId) => {
      if (!sessionId) return
      const rows = sessionQueues.getSnapshot()[sessionId] ?? []
      const ids = rows
        .filter(row => typeof row?.id === 'string' && row.id !== '' && row?.source?.kind === 'user')
        .map(row => row.id)
      if (ids.length === 0) return
      try {
        if (roster.getSnapshot().byId?.[sessionId] !== undefined && typeof actions.steerQueueBatch === 'function') {
          try {
            const result = await actions.steerQueueBatch(sessionId, ids)
            if (result?.fallback !== true) return
          } catch (error) {
            if (error?.code !== 'bot/not-found') throw error
          }
        }
        await actions.steerSessionQueue(sessionId, ids)
      } catch {
        actions.reportError?.(new Error(t('Couldn’t steer the queued messages. Try again.')), 'steer-queue')
      }
    },
    holdSettingsLook: () => () => {},
    watchAgentTerminals: sessionId => watchAgentTerminals(slots, sessionId, error => actions.reportError?.(error, 'right-sidebar')),
    signInEntry: () => accountBridge.signInEntry(),
    canSignIn: () => accountBridge.canSignIn(),
    accountT: () => accountBridge.accountT(),
    toggleSidebar: () => actions.toggleLeftHidden(),
    setSidebarWide: next => actions.setSidebarPref(next ? 'open' : 'hidden'),
    openShortcuts: () => ui.set(state => ({ ...state, shortcuts: true, menu: null, palette: null, groupSearch: null })),
    closeShortcuts: () => ui.set(state => (state.shortcuts ? { ...state, shortcuts: false } : state)),
    hasRightSidebar: () => true,
    canOpenFiles: () => true,
    canOpenTerminal: () => !roster.getSnapshot().readOnly,
    openFiles: () => openWorkspaceTab('files'),
    revealFolder: (input) => {
      const raw = typeof input === 'string' ? input : (typeof input?.path === 'string' ? input.path : '')
      const target = raw.replace(/[\\/]+$/, '')
      const revealSessionId = typeof input?.sessionId === 'string' && input.sessionId !== '' ? input.sessionId : null
      openWorkspaceTab('files', prev => ({
        ...prev,
        revealDir: target,
        revealNonce: (prev?.revealNonce ?? 0) + 1,
      }), revealSessionId)
    },
    openFile: (path) => {
      const target = typeof path === 'string' ? path : (typeof path?.path === 'string' ? path.path : '')
      if (target === '') return
      const fileSessionId = typeof path?.sessionId === 'string' && path.sessionId !== '' ? path.sessionId : null
      const fileBotId = typeof path?.botId === 'string' && path.botId !== '' ? path.botId : null
      const isDir = path?.isDir === true || (/[\\/]$/.test(target) && target !== '/' && !/^[A-Za-z]:[\\/]$/.test(target))
      if (isDir) {
        actions.revealFolder({ path: target, sessionId: fileSessionId })
        return
      }
      const fileRoot = typeof path?.root === 'string' && path.root !== '' ? path.root : null
      const fileLine = Number.isInteger(path?.line) && path.line > 0 ? path.line : null
      const fileEndLine = Number.isInteger(path?.endLine) && path.endLine > 0 ? path.endLine : null
      const fileFallback = typeof path?.onUnavailable === 'function' ? path.onUnavailable : null
      const currentPanel = ui.getSnapshot().rightPanel
      const existingEntries = Object.values(currentPanel?.previews ?? {})
      const normTarget = normalizePreviewPosix(target)
      const targetIsAbs = normTarget.startsWith('/') || /^[a-z]:\//.test(normTarget)
      const activeSid = fileSessionId ?? currentPanel?.sessionId ?? ui.getSnapshot().subject ?? null
      const rosterSnap = roster.getSnapshot?.() ?? null
      const resolvePrimaryRootFor = (sid, botId) => {
        if (!sid || !rosterSnap) return null
        const room = rosterSnap.roomsById?.[sid]
          ?? (rosterSnap.rooms ?? []).find(item => item.id === sid || item.sessionId === sid || (item.parts ?? []).includes(sid))
          ?? null
        if (room) {
          if (room.workDir) return room.workDir
          if (botId && Array.isArray(room.members) && room.members.includes(botId)) {
            return rosterSnap.byId?.[botId]?.workDir || null
          }
          return null
        }
        const bot = rosterSnap.byId?.[sid]
          ?? (rosterSnap.bots ?? []).find(item => item.id === sid || item.sessionId === sid || (item.parts ?? []).includes(sid))
          ?? null
        return bot?.workDir || null
      }
      const primaryRoot = resolvePrimaryRootFor(activeSid, fileBotId)
      // Never borrow an arbitrary open preview's root for an unqualified relative chat link:
      // resolve relative links only against an explicit `fileRoot` or the session's primary root.
      const effectiveRoot = fileRoot ?? (targetIsAbs ? null : primaryRoot)
      const targetCanon = canonicalPreviewPath(target, effectiveRoot)
      const matchedExisting = existingEntries.find((entry) => {
        if (!entry) return false
        const entryNorm = normalizePreviewPosix(entry.path)
        const entryIsAbs = entryNorm.startsWith('/') || /^[a-z]:\//.test(entryNorm)
        const entryPrimaryRoot = resolvePrimaryRootFor(entry.sessionId ?? activeSid, entry.botId ?? null)
        const entryRoot = entry.root ?? (entryIsAbs ? null : entryPrimaryRoot)
        // Without a known primary root, do not match an unqualified relative link against an explicit-root tab.
        if (!targetIsAbs && effectiveRoot === null && entryRoot !== null) return false
        if (!targetIsAbs && effectiveRoot === null && entryRoot === null && (entry.botId ?? null) !== fileBotId) return false
        const entryCanon = canonicalPreviewPath(entry.path, entryRoot)
        return entryCanon !== '' && entryCanon === targetCanon
      })
      const tabId = matchedExisting?.id ?? previewTabIdFor(target, fileBotId ? `${fileSessionId ?? activeSid ?? ''}:${fileBotId}` : fileSessionId, effectiveRoot)
      openWorkspaceTab(tabId, (prev) => {
        const prevEntry = prev.previews?.[tabId] ?? null
        const nextLineNonce = fileLine !== null ? ((prevEntry?.lineNonce ?? 0) + 1) : (prevEntry?.lineNonce ?? 0)
        const nextPreviews = {
          ...prev.previews,
          [tabId]: {
            id: tabId,
            path: matchedExisting && prevEntry?.root && !fileRoot ? prevEntry.path : target,
            line: fileLine ?? prevEntry?.line ?? null,
            endLine: fileLine !== null ? fileEndLine : (prevEntry?.endLine ?? null),
            lineNonce: nextLineNonce,
            sessionId: fileSessionId ?? prevEntry?.sessionId ?? null,
            botId: fileBotId ?? prevEntry?.botId ?? null,
            root: fileRoot ?? (matchedExisting ? (prevEntry?.root ?? null) : null),
            fallback: fileFallback ?? prevEntry?.fallback ?? null,
          },
        }
        return syncActivePreviewFields({ ...prev, previews: nextPreviews })
      }, fileSessionId)
    },
    openMarkdownPreview: ({ id, title, content, sessionId: docSessionId = null } = {}) => {
      if (typeof content !== 'string' || content.trim() === '') return
      const label = typeof title === 'string' && title.trim() !== '' ? title.trim() : t('Plan')
      const rawId = typeof id === 'string' && id.trim() !== '' ? id.trim() : label
      const tabId = `preview:doc:${rawId}`
      openWorkspaceTab(tabId, (prev) => {
        const nextPreviews = {
          ...prev.previews,
          [tabId]: {
            id: tabId,
            path: label,
            virtual: true,
            kind: 'markdown',
            text: content,
            sessionId: docSessionId ?? prev.sessionId ?? null,
          },
        }
        return syncActivePreviewFields({ ...prev, previews: nextPreviews })
      }, docSessionId)
    },
    openChanges: async (changes) => {
      if (!changes || typeof changes !== 'object' || typeof changes.sessionId !== 'string' || !Number.isInteger(changes.seq)) return
      let available = false
      try { available = (await call('changes-check', { sessionId: changes.sessionId, seq: changes.seq })) === true } catch { available = false }
      if (!available) { actions.notice?.(t('These changes are no longer available')); return }
      openWorkspaceTab('changes', prev => ({ ...prev, changes }), changes.sessionId)
    },
    newTerminal: () => openWorkspaceTab('terminal', prev => ({ ...prev, terminalNonce: ++terminalNonceSeq })),
    consumeTerminalNonce: (nonce) => {
      if (!nonce) return
      ui.set((state) => {
        if (!state.rightPanel || state.rightPanel.terminalNonce !== nonce) return state
        return { ...state, rightPanel: { ...state.rightPanel, terminalNonce: 0 } }
      })
    },
    setRightPanelTab: (tabId) => openWorkspaceTab(tabId, (prev) => {
      if (tabId === 'preview' && !prev.previews?.preview) {
        const firstPreviewId = prev.tabs.find(id => isPreviewTabId(id) && prev.previews?.[id])
        if (firstPreviewId) {
          return syncActivePreviewFields({
            ...prev,
            tabs: prev.tabs.filter(id => id !== 'preview'),
            tab: firstPreviewId,
          })
        }
      }
      return syncActivePreviewFields(prev)
    }),
    closeWorkspaceTab: (tabId) => {
      if (typeof tabId !== 'string' || tabId === '') return
      const snap = roster.getSnapshot()
      ui.set((state) => {
        if (!state.rightPanel) return state
        const prev = normalizeRightPanel(state.rightPanel)
        const targetId = tabId === 'preview' && !prev.tabs.includes('preview')
          ? (isPreviewTabId(prev.tab) ? prev.tab : prev.tabs.find(id => isPreviewTabId(id)) ?? tabId)
          : tabId
        const restoreCollapsed = prev.collapsedPreviewTabs.includes(targetId)
        const remaining = prev.tabs.filter(id => id !== targetId)
        const nextPreviews = { ...prev.previews }
        if (isPreviewTabId(targetId)) delete nextPreviews[targetId]
        if (remaining.length > 0) {
          const nextRightPanel = syncActivePreviewFields({
            ...prev,
            tabs: remaining,
            tab: prev.tab === targetId ? remaining[remaining.length - 1] : prev.tab,
            previews: nextPreviews,
            collapsedPreviewTabs: prev.collapsedPreviewTabs.filter(id => id !== targetId),
            ...(targetId === 'changes' ? { changes: null } : {}),
            ...(targetId === 'terminal' ? { terminalNonce: 0 } : {}),
          })
          saveSessionWorkspace(shown.getSnapshot(), nextRightPanel)
          return {
            ...state,
            rightPanel: nextRightPanel,
          }
        }
        saveSessionWorkspace(shown.getSnapshot(), null)
        if (state.view !== 'workspace') return { ...state, rightPanel: null }
        const subjectId = state.details
        const bot = subjectId ? snap.byId?.[subjectId] : undefined
        const room = subjectId ? snap.roomsById?.[subjectId] : undefined
        if (!restoreCollapsed && (bot || room)) {
          const hasSide = Boolean(bot && state.side && (snap.sideChats?.[bot.id] ?? []).some(chat => chat?.id === state.side))
          const hasBotBrowser = Boolean(
            bot
            && snap.browser === true
            && hasBrowser
            && (browserTabs.getSnapshot()[bot.id]?.ids?.length ?? 0) > 0,
          )
          return {
            ...state,
            rightPanel: null,
            view: hasSide ? 'side' : hasBotBrowser ? 'browser' : 'details',
            ...(hasSide ? {} : { side: null }),
            renaming: false,
            tab: null,
          }
        }
        if (!restoreCollapsed && surface.getSnapshot().mode === 'agent'
          && snap.browser === true
          && hasBrowser
          && (browserTabs.getSnapshot()[CLASSIC_BROWSER_OWNER]?.ids?.length ?? 0) > 0) {
          return {
            ...state,
            rightPanel: null,
            view: 'browser',
            renaming: false,
            tab: null,
            side: null,
            task: null,
          }
        }
        return {
          ...state,
          details: null,
          view: 'details',
          renaming: false,
          tab: null,
          side: null,
          task: null,
          panelYield: false,
          rightPanel: null,
        }
      })
    },
    closeOtherWorkspaceTabs: (keepTabId) => {
      if (typeof keepTabId !== 'string' || keepTabId === '') return
      ui.set((state) => {
        if (!state.rightPanel) return state
        const prev = normalizeRightPanel(state.rightPanel)
        if (!prev.tabs.includes(keepTabId)) return state
        const remaining = [keepTabId]
        const nextPreviews = {}
        if (isPreviewTabId(keepTabId) && prev.previews?.[keepTabId]) nextPreviews[keepTabId] = prev.previews[keepTabId]
        const nextRightPanel = syncActivePreviewFields({
          ...prev,
          tabs: remaining,
          tab: keepTabId,
          previews: nextPreviews,
          collapsedPreviewTabs: prev.collapsedPreviewTabs.filter(id => id === keepTabId),
          ...(keepTabId !== 'changes' ? { changes: null } : {}),
          ...(keepTabId !== 'terminal' ? { terminalNonce: 0 } : {}),
        })
        saveSessionWorkspace(shown.getSnapshot(), nextRightPanel)
        return { ...state, rightPanel: nextRightPanel }
      })
    },
    closeWorkspaceTabsToRight: (anchorTabId) => {
      if (typeof anchorTabId !== 'string' || anchorTabId === '') return
      ui.set((state) => {
        if (!state.rightPanel) return state
        const prev = normalizeRightPanel(state.rightPanel)
        const idx = prev.tabs.indexOf(anchorTabId)
        if (idx < 0 || idx === prev.tabs.length - 1) return state
        const remaining = prev.tabs.slice(0, idx + 1)
        const keepSet = new Set(remaining)
        const nextPreviews = {}
        for (const [id, entry] of Object.entries(prev.previews ?? {})) {
          if (keepSet.has(id)) nextPreviews[id] = entry
        }
        const nextRightPanel = syncActivePreviewFields({
          ...prev,
          tabs: remaining,
          tab: keepSet.has(prev.tab) ? prev.tab : anchorTabId,
          previews: nextPreviews,
          collapsedPreviewTabs: prev.collapsedPreviewTabs.filter(id => keepSet.has(id)),
          ...(!keepSet.has('changes') ? { changes: null } : {}),
          ...(!keepSet.has('terminal') ? { terminalNonce: 0 } : {}),
        })
        saveSessionWorkspace(shown.getSnapshot(), nextRightPanel)
        return { ...state, rightPanel: nextRightPanel }
      })
    },
    closeRightPanel: () => actions.closePanel(),
    toggleRightPanel: () => {
      const state = ui.getSnapshot()
      if (state.details && state.view === 'workspace') actions.closePanel()
      else actions.openFiles()
    },
    canReferenceChat: () => true,
    referenceChat: (sessionId, insertion) => chat.emit('reference-chat', { sessionId, insertion }),
    mentionWorkspaceFile: (sessionId, relPath) => {
      const clean = String(relPath ?? '').trim()
      if (!clean) return
      const text = /\s/.test(clean) ? `@"${clean}" ` : `@${clean} `
      chat.emit('insert-file-mention', { sessionId: sessionId ?? shown.getSnapshot(), path: clean, text })
    },
    speech: () => (roster.getSnapshot().speech === true ? speechClient : undefined),
    hasPluginMic: () => false,
    voiceSetup: (providerId) => (roster.getSnapshot().speech === true && providerId !== undefined
      ? { prepare: () => requestPreparation(speechClient, providerId) }
      : null),
    noteTurnFacts: (sessionId, facts) => sessionStore.noteTurnFacts(sessionId, facts),
    closingReply: (sessionId, turn) => sessionStore.closingReply(sessionId, turn),
    turnFacts: sessionId => sessionStore.turnFacts(sessionId),
    watchTurns: (sessionId, listener) => sessionStore.watchTurns(sessionId, listener),
    noteSent: (sessionId, meta) => sessionStore.noteSent(sessionId, meta),
    noteReplyArrival: (sessionId, delta) => sessionStore.noteReplyArrival(sessionId, delta),
    reconnectFeed: () => { restartFeed() },
    navigateHistory: (direction) => {
      syncHistory()
      const target = sessionHistory.step(direction, isHistoryEntryReachable)
      if (!target) return false
      applyHistoryEntry(target)
      return true
    },
    canGoBack: () => sessionHistory.canGo('back', isHistoryEntryReachable),
    canGoForward: () => sessionHistory.canGo('forward', isHistoryEntryReachable),
  }

  const syncHistory = () => {
    if (applyingHistory > 0) return
    const entry = canonicalNavigationTarget({
      shownId: shown.getSnapshot(),
      roster: roster.getSnapshot(),
      ui: ui.getSnapshot(),
      surfaceMode: surface.getSnapshot().mode,
      isAgentSession: isAgentSessionId,
    })
    if (entry) sessionHistory.sync(entry)
  }

  const isHistoryEntryReachable = entry => isNavigationTargetReachable(entry, {
    roster: roster.getSnapshot(),
    isAgentSession: isAgentSessionId,
    canOpenInbox: typeof actions.openInbox === 'function',
  })

  const resetModeChrome = () => {
    ui.set(state => ({
      ...state,
      details: null,
      view: 'details',
      renaming: false,
      tab: null,
      side: null,
      task: null,
      panelYield: false,
      rightPanel: null,
      newChat: null,
      inbox: false,
      exchange: null,
      menu: null,
      palette: null,
      groupSearch: null,
      groupActivity: null,
      settings: null,
      releaseNotes: null,
      shortcuts: false,
    }))
  }

  const applyHistoryEntry = (entry) => {
    applyingHistory += 1
    try {
      const snap = roster.getSnapshot()
      const prevMode = surface.getSnapshot().mode
      const prevShown = shown.getSnapshot()
      if (entry.kind === 'inbox') {
        if (prevMode !== 'bot') {
          if (prevShown && isAgentSessionId(prevShown)) lastAgentSession = prevShown
          resetModeChrome()
          writeMode('bot')
          surface.set({ mode: 'bot' })
          const fallbackTeam = lastTeamSession && (snap.byId?.[lastTeamSession] || snap.roomsById?.[lastTeamSession])
            ? lastTeamSession
            : (snap.mainBotId ?? snap.bots?.[0]?.id)
          if (fallbackTeam) show(partFor(fallbackTeam))
        }
        actions.openInbox?.()
        return
      }
      if (entry.surface === 'agent') {
        if (prevMode !== 'agent') {
          if (prevShown && !isAgentSessionId(prevShown)) lastTeamSession = prevShown
          resetModeChrome()
          writeMode('agent')
          surface.set({ mode: 'agent' })
        }
        actions.openAgentSession(entry.id)
        return
      }
      if (snap.byId?.[entry.id] || snap.roomsById?.[entry.id]) {
        if (prevMode !== 'bot') {
          if (prevShown && isAgentSessionId(prevShown)) lastAgentSession = prevShown
          resetModeChrome()
        }
        actions.openSession(entry.id)
        return
      }
      if (!isAgentSessionId(entry.id)) return
      if (prevMode !== 'bot') {
        if (prevShown && isAgentSessionId(prevShown)) lastAgentSession = prevShown
        resetModeChrome()
        writeMode('bot')
        surface.set({ mode: 'bot' })
      }
      actions.openAgentSession(entry.id)
    } finally {
      applyingHistory -= 1
      syncHistory()
    }
  }

  // Running and the tool at work come with the team's state; the plugin reads them from
  // DSH's Session status and its own tool cells.
  roster.subscribe(followWork)
  work.subscribe(followWork)
  shown.subscribe(syncHistory)
  ui.subscribe(syncHistory)
  surface.subscribe(syncHistory)
  roster.subscribe(syncHistory)
  const isCovered = snap => snap.inbox === true || Boolean(snap.newChat) || snap.chatCovered === true
  let wasCovered = isCovered(ui.getSnapshot())
  ui.subscribe(() => {
    const covered = isCovered(ui.getSnapshot())
    if (wasCovered && !covered) {
      const active = shown.getSnapshot()
      if (active) setStatus(active, { completionUnread: false })
    }
    wasCovered = covered
  })

  const start = () => {
    let stopped = false
    let timer
    let bootMisses = 0
    const read = () => {
      void pull().then(() => {
        if (stopped) return
        bootMisses = 0
        ui.set(state => (state.bootFailed ? { ...state, bootFailed: false } : state))
      }, (error) => {
        if (stopped) return
        console.warn('[ds-bot] state', error)
        if (!roster.getSnapshot().ready) {
          bootMisses += 1
          if (bootMisses >= 10) ui.set(state => (state.bootFailed ? state : { ...state, bootFailed: true }))
          actions.reportError(error, 'state')
        }
      })
    }
    const feed = createFeedController({
      store,
      sessionStore,
      openFeed,
      read,
      onNoteLive: (sid, kind, value) => actions.noteLive(sid, kind, value),
      isCovered,
      reconnectNoticeMs: RECONNECT_NOTICE_MS,
    })
    restartFeed = () => feed.restart()
    const startTimer = () => {
      if (timer !== undefined || stopped) return
      timer = setInterval(read, CATCH_UP_MS)
    }
    const stopTimer = () => {
      if (timer === undefined) return
      clearInterval(timer)
      timer = undefined
    }
    const onVisibility = () => {
      if (stopped) return
      if (document.hidden) stopTimer()
      else {
        read()
        startTimer()
      }
    }
    read()
    const stopUpdates = updateCtrl.start()
    const stopAccountExternal = accountBridge.subscribeExternal()
    void accountBridge.refresh()
    const stopBotCompletions = watchBotCompletions({
      roster,
      sessions,
      statuses: status,
      unread: botCompletions,
      ui,
      onReconcile: sessionStore.onOutlineReconcile,
    })
    const stopTakeoverNotice = chat.on(event => {
      if (event === 'team-lock-takeover' && roster.getSnapshot().ready) {
        actions.notice(t('This window now saves changes to the team.'))
      }
    })
    const stopFeed = feed.start()
    const stopApprovalNotices = noticeApprovals({
      work,
      roster,
      shownSession: () => shown.getSnapshot(),
      chatCovered: () => {
        const snap = ui.getSnapshot()
        return Boolean(snap.settings || snap.memory || isCovered(snap))
      },
      openSession: (id) => {
        actions.closeSettings()
        actions.closeMemory()
        actions.openSession(id)
      },
    })
    const stopBrowsers = browserCtrl.start()
    const blockingQuestionKey = (entry) => {
      const token = entry?.callId !== undefined && entry?.callId !== null && entry?.callId !== ''
        ? entry.callId
        : entry?.id
      if (token === undefined || token === null || token === '') return ''
      return typeof entry?.sessionId === 'string' && entry.sessionId !== ''
        ? `${entry.sessionId}:${token}`
        : String(token)
    }
    const reconcileBlockingQuestions = () => {
      // Never falsely rescue in-progress Classic question text while the live feed is disconnected.
      if ((connection.getSnapshot()?.status ?? 'connected') !== 'connected') return
      const list = userQuestions.getSnapshot()
      const statusMap = new Map()
      for (const item of Array.isArray(list) ? list : []) {
        if (!item?.sessionId) continue
        if (item.kind === 'plan-review') {
          if (!statusMap.has(item.sessionId)) {
            statusMap.set(item.sessionId, { pendingInteraction: { kind: 'plan-review', id: blockingQuestionKey(item) } })
          }
          continue
        }
        statusMap.set(item.sessionId, { pendingInteraction: { kind: 'question', id: blockingQuestionKey(item) } })
      }
      questionDrafts.reconcileBlocking(statusMap, roster.getSnapshot())
    }
    const cleanups = [
      startComputerBridge({
        call,
        store,
        onStop: (botId, all) => actions.computerStop(botId, all),
        onAllowForeground: botId => actions.computerAllowForeground(botId),
      }),
      installFrameSync(),
      shown.subscribe(() => {
        const id = shown.getSnapshot()
        const snap = roster.getSnapshot()
        const remembered = snap.agentOf?.[id] !== undefined ? id : ownerOfSession(snap, id)?.id
        try {
          if (remembered) globalThis.sessionStorage?.setItem(SHOWN_SESSION_KEY, remembered)
          else globalThis.sessionStorage?.removeItem(SHOWN_SESSION_KEY)
        } catch { /* storage unavailable */ }
      }),
      roster.subscribe(() => { questionDrafts.reconcileRoster(roster.getSnapshot()) }),
      userQuestions.subscribe(reconcileBlockingQuestions),
      status.subscribe(reconcileBlockingQuestions),
      store.attachWindowListeners(globalThis.window),
    ]
    if (typeof document === 'undefined' || !document.hidden) startTimer()
    if (typeof document?.addEventListener === 'function') document.addEventListener('visibilitychange', onVisibility)
    return () => {
      stopped = true
      stopUpdates()
      restartFeed = () => {}
      stopAccountExternal()
      stopBotCompletions()
      resetPull()
      stopFeed()
      stopTakeoverNotice()
      stopApprovalNotices()
      stopBrowsers()
      for (const cleanup of cleanups) cleanup()
      stopTimer()
      if (typeof document?.removeEventListener === 'function') document.removeEventListener('visibilitychange', onVisibility)
    }
  }

  const use = source => selector => useSelect(source, selector)
  const hooks = {
    useRoster: use(roster),
    useUi: use(ui),
    useActivity: use(activity),
    useWork: use(work),
    useUserQuestions: use(userQuestions),
    useSessionQueues: use(sessionQueues),
    useMemoryNews: use(memoryNews),
    useLive: use(live),
    useCards: use(cards),
    useHeldCards: use(heldCards),
    useRescuedDrafts: use(questionDrafts.rescued),
    useTurnClock: use(turnClock),
    useUpdate: use(update),
    useConnection: use(connection),
    useRegistry: use(registry),
    useComputer: use(computer),
    useBrowserHolds: use(browserHolds),
    useBrowserPages: use(browserPages),
    useBrowserTabs: use(browserTabs),
    useBotCompletions: use(botCompletions),
    useSessions: use(sessions),
    useSessionStatus: use(status),
    useSessionRetainInfo: (id, selector) => useSelect(sessions, list => selector(list.byId[id])),
    useLayout: use(layout),
    useSurface: use(surface),
    useShown: use(shown),
  }
  // The Session one view shows, as DSH hands it to a view: what was just sent there.
  const sessionHook = (sessionId) => {
    let hook = sessionHooks.get(sessionId)
    if (hook === undefined) {
      let lastPending = EMPTY_PENDING
      let lastSlice = { pendingSubmissions: EMPTY_PENDING }
      hook = selector => useSelect(sent, (state) => {
        const pending = state[sessionId] ?? EMPTY_PENDING
        if (pending !== lastPending) {
          lastPending = pending
          lastSlice = { pendingSubmissions: pending }
        }
        return selector(lastSlice)
      })
      sessionHooks.set(sessionId, hook)
    }
    return hook
  }
  const snapshots = {
    roster: () => roster.getSnapshot(),
    sessions: () => sessions.getSnapshot(),
    ui: () => ui.getSnapshot(),
    shown: () => shown.getSnapshot(),
    surface: () => surface.getSnapshot(),
    status: () => status.getSnapshot(),
    connection: () => connection.getSnapshot(),
    browserTabs: () => browserTabs.getSnapshot(),
    history: () => sessionHistory.snapshot(),
  }
  return { actions, hooks, snapshots, sessionHook, chat, start }
}
