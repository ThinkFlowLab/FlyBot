// Mouse side-button (Back / Forward) navigation dispatcher and listener binding,
// split out of `session-history.js` so cold-start eager JS only loads the history stack.
import {
  MOUSE_BACK_CODE,
  MOUSE_FORWARD_CODE,
  dispatchShortcutMouseRecord,
  isShortcutRecording,
  mouseButtonCodeOfEvent,
} from './shortcuts-model.js'

const DEFAULT_CROSS_CHANNEL_WINDOW_MS = 250
const DEFAULT_AUXCLICK_WINDOW_MS = 200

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
