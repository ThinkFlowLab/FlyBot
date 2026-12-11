// Session navigation history stack and mouse side-button (Back / Forward) dispatcher,
// shared by standalone DS Bot (Desktop / Web) and DSH plugin mode.
import {
  MOUSE_BACK_CODE,
  MOUSE_FORWARD_CODE,
  dispatchShortcutMouseRecord,
  isShortcutRecording,
  mouseButtonCodeOfEvent,
} from './shortcuts-model.js'

export const DEFAULT_MAX_HISTORY = 100
const DEFAULT_CROSS_CHANNEL_WINDOW_MS = 250
const DEFAULT_AUXCLICK_WINDOW_MS = 200

export function sameNavigationTarget(a, b) {
  if (a === b) return true
  if (!a || !b || a.kind !== b.kind) return false
  if (a.kind === 'inbox') return true
  return a.kind === 'session' && a.id === b.id && a.surface === b.surface
}

/**
 * Resolves the current top-level navigation target from live state.
 * Bots and group chats normalize to their stable entity id so segment rollovers
 * (`part rollover`) stay on the same history entry instead of duplicating it.
 */
export function canonicalNavigationTarget({
  shownId = null,
  roster = null,
  ui = null,
  surfaceMode = 'bot',
  isAgentSession = null,
} = {}) {
  if (!roster?.ready) return null
  const mode = surfaceMode === 'agent' ? 'agent' : 'bot'
  if (mode === 'bot' && ui?.inbox === true) {
    return { kind: 'inbox', surface: 'bot' }
  }
  if (typeof shownId !== 'string' || shownId === '') return null
  const bot = roster.byId?.[shownId]
  if (bot) return { kind: 'session', id: bot.id, surface: 'bot' }
  const room = roster.roomsById?.[shownId]
  if (room) return { kind: 'session', id: room.id, surface: 'bot' }
  const agentOwned = roster.agentOf?.[shownId] !== undefined || Boolean(isAgentSession?.(shownId))
  if (agentOwned) {
    return { kind: 'session', id: shownId, surface: mode }
  }
  return null
}

/**
 * Checks whether a saved navigation target still exists in the current roster/session state.
 */
export function isNavigationTargetReachable(entry, {
  roster = null,
  isAgentSession = null,
  canOpenInbox = true,
} = {}) {
  if (!entry || !roster?.ready) return false
  if (entry.kind === 'inbox') return Boolean(canOpenInbox)
  if (entry.kind !== 'session' || typeof entry.id !== 'string' || entry.id === '') return false
  if (entry.surface === 'agent') {
    return roster.agentOf?.[entry.id] !== undefined || Boolean(isAgentSession?.(entry.id))
  }
  return Boolean(
    roster.byId?.[entry.id]
    || roster.roomsById?.[entry.id]
    || roster.agentOf?.[entry.id] !== undefined
    || isAgentSession?.(entry.id),
  )
}

/**
 * True when a foreground modal dialog, native app card/picker, lightbox, or shortcut
 * recorder owns interaction, so mouse side buttons must not switch chats behind it.
 * Inbox is a top-level full-pane view rather than a blocking modal, so it stays navigable.
 */
export function isSessionNavigationBlocked({
  ui = null,
  doc = typeof document === 'undefined' ? null : document,
  isRecording = isShortcutRecording,
} = {}) {
  if (isRecording?.() === true) return true
  if (ui && (
    ui.shortcuts
    || ui.palette
    || ui.groupSearch
    || ui.releaseNotes
    || ui.memory
    || ui.settings
    || ui.newChat
    || ui.exchange
    || ui.groupActivity
    || ui.voice
    || ui.signIn
  )) {
    return true
  }
  if (doc && typeof doc.querySelectorAll === 'function') {
    for (const modal of doc.querySelectorAll('[aria-modal="true"], [role="alertdialog"]')) {
      if (typeof modal.closest === 'function' && modal.closest('[data-leaving]')) continue
      if (modal.classList?.contains('bt-ib-page') || (typeof modal.closest === 'function' && modal.closest('.bt-ib-pane'))) {
        continue
      }
      return true
    }
  }
  return false
}

/**
 * In-memory back/forward session history stack with deduplication, forward-branch
 * truncation, bounded capacity, deleted-entry skipping, and async travel settling.
 */
export function createSessionHistory({
  maxEntries = DEFAULT_MAX_HISTORY,
} = {}) {
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_MAX_HISTORY
  let entries = []
  let index = -1
  let observed = null
  let pending = null

  const cloneEntry = entry => (entry.kind === 'inbox'
    ? { kind: 'inbox', surface: 'bot' }
    : { kind: 'session', id: entry.id, surface: entry.surface === 'agent' ? 'agent' : 'bot' })

  const compact = (isReachable, pinnedIndex) => {
    const kept = []
    let nextIndex = -1
    for (let i = 0; i < entries.length; i += 1) {
      const item = entries[i]
      const keep = i === pinnedIndex || Boolean(isReachable(item))
      if (!keep) continue
      const prev = kept.at(-1)
      if (prev && sameNavigationTarget(prev, item)) {
        if (i === pinnedIndex) nextIndex = kept.length - 1
        continue
      }
      kept.push(item)
      if (i === pinnedIndex) nextIndex = kept.length - 1
    }
    entries = kept
    if (nextIndex >= 0) index = nextIndex
    else if (entries.length === 0) index = -1
    else index = Math.min(Math.max(0, index), entries.length - 1)
  }

  const record = (raw) => {
    if (!raw || typeof raw !== 'object') return false
    const entry = cloneEntry(raw)
    observed = entry
    pending = null
    if (index >= 0 && sameNavigationTarget(entries[index], entry)) return false
    if (index < entries.length - 1) {
      entries = entries.slice(0, index + 1)
    }
    entries.push(entry)
    index = entries.length - 1
    if (entries.length > limit) {
      const excess = entries.length - limit
      entries = entries.slice(excess)
      index = Math.max(0, index - excess)
    }
    return true
  }

  const sync = (raw) => {
    if (!raw || typeof raw !== 'object') return false
    const entry = cloneEntry(raw)
    // Ignore store notifications where the observed view did not actually change;
    // this prevents slow async host switches from re-recording the departure chat and
    // corrupting the forward stack.
    if (observed !== null && sameNavigationTarget(entry, observed)) return false
    observed = entry
    if (pending !== null) {
      if (sameNavigationTarget(entry, pending.to)) {
        pending = null
        return false
      }
      if (pending.ignored.some(item => sameNavigationTarget(entry, item))) {
        return false
      }
      pending = null
    }
    return record(entry)
  }

  const findTargetIndex = (direction, isReachable) => {
    const delta = direction === 'back' ? -1 : direction === 'forward' ? 1 : 0
    if (delta === 0 || index < 0 || entries.length === 0) return -1
    const current = entries[index]
    for (let i = index + delta; i >= 0 && i < entries.length; i += delta) {
      const candidate = entries[i]
      if (!isReachable(candidate)) continue
      if (sameNavigationTarget(candidate, current)) continue
      return i
    }
    return -1
  }

  const step = (direction, isReachable = () => true) => {
    if (index < 0 || entries.length === 0) return null
    const current = entries[index]
    const targetIdx = findTargetIndex(direction, isReachable)
    if (targetIdx < 0) {
      const currentReachable = Boolean(isReachable(current))
      compact(isReachable, currentReachable ? index : -1)
      return null
    }
    const target = cloneEntry(entries[targetIdx])
    compact(isReachable, targetIdx)
    if (observed !== null && sameNavigationTarget(observed, target)) {
      pending = null
    } else {
      const prevIgnored = pending !== null ? pending.ignored : []
      const ignored = prevIgnored.some(item => sameNavigationTarget(item, current))
        ? prevIgnored
        : [...prevIgnored, current]
      pending = { ignored, to: target }
    }
    return target
  }

  return {
    record,
    sync,
    step,
    canGo: (direction, isReachable = () => true) => findTargetIndex(direction, isReachable) >= 0,
    clearPending: () => { pending = null },
    reset: () => { entries = []; index = -1; observed = null; pending = null },
    snapshot: () => ({ entries: entries.map(cloneEntry), index }),
  }
}

/**
 * Extracts `'back'` / `'forward'` from an unmodified mouse side-button event
 * (`button === 3` = browser back, `button === 4` = browser forward).
 * Ignores events originating inside an embedded `<webview>` guest.
 */
export function mouseSideButtonDirection(event) {
  if (!event || typeof event.button !== 'number') return null
  if (event.button !== 3 && event.button !== 4) return null
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return null
  if (typeof event.target?.closest === 'function' && event.target.closest('webview')) return null
  return event.button === 3 ? 'back' : 'forward'
}

/**
 * Deduplicates mouse side-button input across DOM `mouseup`/`auxclick` and Electron's
 * native `app-command` IPC so one physical click triggers exactly once while rapid
 * consecutive clicks remain responsive.
 *
 * Supports two modes:
 * - Unified shortcut mode (`resolveEvent` + `onCommand`): resolves the mouse event
 *   against the live shortcut store (defaulting `history-back`/`history-forward` to
 *   `MouseBack`/`MouseForward`, honoring custom bindings, modifiers, and unbinds).
 * - Direct navigation mode (`onNavigate` + `isBlocked`): legacy/focused callback mode.
 */
export function createMouseNavDispatcher({
  resolveEvent = null,
  onCommand = null,
  onNavigate = null,
  isBlocked = () => false,
  isActive = () => true,
  isRecording = isShortcutRecording,
  recordFromAppCommand = dispatchShortcutMouseRecord,
  now = () => Date.now(),
  crossChannelWindowMs = DEFAULT_CROSS_CHANNEL_WINDOW_MS,
  auxClickWindowMs = DEFAULT_AUXCLICK_WINDOW_MS,
  mouseDownWindowMs = 5000,
} = {}) {
  // FIFO queue of unpaired cross-channel ('dom' vs 'ipc') events so late or out-of-order
  // IPC echoes during rapid double-clicks pair 1-to-1 instead of overwriting each other.
  const pendingPairs = []
  let lastDomEvent = null
  let pendingMouseDown = null

  const codeToDirection = code => (code === MOUSE_BACK_CODE ? 'back' : code === MOUSE_FORWARD_CODE ? 'forward' : null)
  const directionToCode = dir => (dir === 'back' ? MOUSE_BACK_CODE : dir === 'forward' ? MOUSE_FORWARD_CODE : '')
  const hasAnyModifier = event => Boolean(event?.ctrlKey || event?.metaKey || event?.altKey || event?.shiftKey)

  const prunePairs = (t) => {
    while (pendingPairs.length > 0 && (t - pendingPairs[0].at) > crossChannelWindowMs) {
      pendingPairs.shift()
    }
  }

  const takeCrossChannelPair = (pairKey, source) => {
    const t = now()
    prunePairs(t)
    const matchIdx = pendingPairs.findIndex(item => item.key === pairKey && item.source !== source)
    if (matchIdx >= 0) {
      pendingPairs.splice(matchIdx, 1)
      return true
    }
    return false
  }

  const pushCrossChannelPair = (pairKey, source) => {
    const t = now()
    prunePairs(t)
    pendingPairs.push({ key: pairKey, source, at: t })
    if (pendingPairs.length > 8) pendingPairs.shift()
  }

  const consumeCrossChannelPair = (pairKey, source) => {
    if (takeCrossChannelPair(pairKey, source)) return true
    pushCrossChannelPair(pairKey, source)
    return false
  }

  const dispatchDirect = (direction, source) => {
    if (direction !== 'back' && direction !== 'forward') return false
    if (!isActive()) return false
    if (consumeCrossChannelPair(direction, source)) return false
    if (isBlocked()) return false
    onNavigate?.(direction)
    return true
  }

  const resolveUnified = (event) => {
    const res = resolveEvent(event)
    if (!res || typeof res !== 'object') return { id: null, bound: false }
    return res
  }

  const handleDomRelease = (event, kind) => {
    if (!isActive()) return false
    if (resolveEvent) {
      const code = mouseButtonCodeOfEvent(event)
      if (!code) return false
      if (typeof event.target?.closest === 'function' && event.target.closest('webview')) return false
      const dir = codeToDirection(code)
      const t = now()
      if (pendingMouseDown && pendingMouseDown.code === code) pendingMouseDown = null
      const recording = isRecording?.() === true
      const resolved = recording ? null : resolveUnified(event)
      const shouldPrevent = recording || Boolean(resolved?.bound)
      if (shouldPrevent) event.preventDefault?.()
      if (lastDomEvent && lastDomEvent.code === code && lastDomEvent.kind !== kind && (t - lastDomEvent.at) <= auxClickWindowMs) {
        lastDomEvent = null
        return shouldPrevent
      }
      lastDomEvent = { code, kind, at: t }
      // Always pair/claim every physical DOM side-button release regardless of whether it
      // matched a binding, was chord-mismatched (e.g. Ctrl+MouseBack), was unbound, was
      // blocked by a modal, or occurred during recording. This prevents Windows' modifier-blind
      // `app-command` IPC echo from re-resolving a physical click as bare MouseBack/MouseForward.
      const pairedWithIpc = dir ? takeCrossChannelPair(dir, 'dom') : false
      if (!pairedWithIpc && dir) pushCrossChannelPair(dir, 'dom')
      if (recording) return true
      if (!resolved?.bound) return false
      if (pairedWithIpc) return true
      if (resolved.id) onCommand?.(resolved.id)
      return true
    }

    const direction = mouseSideButtonDirection(event)
    if (!direction) return false
    event.preventDefault?.()
    const t = now()
    if (
      lastDomEvent !== null
      && lastDomEvent.direction === direction
      && lastDomEvent.kind !== kind
      && (t - lastDomEvent.at) <= auxClickWindowMs
    ) {
      lastDomEvent = null
      return true
    }
    lastDomEvent = { direction, kind, at: t }
    dispatchDirect(direction, 'dom')
    return true
  }

  return {
    handleMouseDown(event) {
      if (!isActive()) return false
      if (resolveEvent) {
        const code = mouseButtonCodeOfEvent(event)
        if (!code) return false
        if (typeof event.target?.closest === 'function' && event.target.closest('webview')) return false
        if (lastDomEvent && lastDomEvent.code === code) lastDomEvent = null
        pendingMouseDown = { code, hasModifier: hasAnyModifier(event), at: now() }
        if (isRecording?.() === true || resolveUnified(event).bound) {
          event.preventDefault?.()
          return true
        }
        return false
      }
      const direction = mouseSideButtonDirection(event)
      if (!direction) return false
      if (lastDomEvent && lastDomEvent.direction === direction) lastDomEvent = null
      event.preventDefault?.()
      return true
    },
    handleMouseUp: event => handleDomRelease(event, 'mouseup'),
    handleAuxClick: event => handleDomRelease(event, 'auxclick'),
    handleBlur() {
      pendingMouseDown = null
    },
    handleAppCommand(direction) {
      if (direction !== 'back' && direction !== 'forward') return false
      if (!isActive()) return false
      if (resolveEvent) {
        if (takeCrossChannelPair(direction, 'ipc')) return false
        const code = directionToCode(direction)
        const recording = isRecording?.() === true
        const t = now()
        if (pendingMouseDown && (t - pendingMouseDown.at) > mouseDownWindowMs) {
          pendingMouseDown = null
        }
        // If a physical mouse press for this button is already in flight with modifiers held
        // (or while recording a shortcut), defer to the imminent DOM mouseup/auxclick which
        // carries exact modifier state; do not resolve or record a modifier-stripped bare event.
        if (pendingMouseDown && pendingMouseDown.code === code && (recording || pendingMouseDown.hasModifier)) {
          pendingMouseDown = null
          return false
        }
        if (recording) {
          const handled = recordFromAppCommand?.({ code, mod: false, ctrl: false, alt: false, shift: false }) === true
          if (handled) pushCrossChannelPair(direction, 'ipc')
          return handled
        }
        const resolved = resolveUnified({ code, button: direction === 'back' ? 3 : 4 })
        if (!resolved.id) return false
        pushCrossChannelPair(direction, 'ipc')
        onCommand?.(resolved.id)
        return true
      }
      return dispatchDirect(direction, 'ipc')
    },
  }
}

/**
 * Binds capture-phase DOM mouse side-button listeners plus the optional Electron
 * `dsBotApp.onNavigateHistory` channel, returning a single cleanup function.
 */
export function attachMouseNavigation({
  target = typeof window === 'undefined' ? null : window,
  bridge = null,
  resolveEvent,
  onCommand,
  onNavigate,
  isBlocked,
  isActive,
  isRecording,
  recordFromAppCommand,
  now,
  crossChannelWindowMs,
  auxClickWindowMs,
} = {}) {
  const dispatcher = createMouseNavDispatcher({
    resolveEvent,
    onCommand,
    onNavigate,
    isBlocked,
    isActive,
    isRecording,
    recordFromAppCommand,
    now,
    crossChannelWindowMs,
    auxClickWindowMs,
  })
  const onMouseDown = event => { dispatcher.handleMouseDown(event) }
  const onMouseUp = event => { dispatcher.handleMouseUp(event) }
  const onAuxClick = event => { dispatcher.handleAuxClick(event) }
  const onBlur = () => { dispatcher.handleBlur() }
  if (typeof target?.addEventListener === 'function') {
    target.addEventListener('mousedown', onMouseDown, true)
    target.addEventListener('mouseup', onMouseUp, true)
    target.addEventListener('auxclick', onAuxClick, true)
    target.addEventListener('blur', onBlur)
  }
  const offBridge = typeof bridge?.onNavigateHistory === 'function'
    ? bridge.onNavigateHistory(direction => { dispatcher.handleAppCommand(direction) })
    : null
  return () => {
    if (typeof target?.removeEventListener === 'function') {
      target.removeEventListener('mousedown', onMouseDown, true)
      target.removeEventListener('mouseup', onMouseUp, true)
      target.removeEventListener('auxclick', onAuxClick, true)
      target.removeEventListener('blur', onBlur)
    }
    if (typeof offBridge === 'function') offBridge()
  }
}
