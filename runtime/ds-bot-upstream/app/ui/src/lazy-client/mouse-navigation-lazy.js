// Desktop-only retryable lazy entry for mouse side-button navigation so the
// dispatcher stays out of cold-start eager JS while DOM / Electron IPC entry
// listeners remain synchronously armed and recover cleanly from chunk load failures.
import { MOUSE_BACK_CODE, MOUSE_FORWARD_CODE, dispatchShortcutMouseRecord, isShortcutRecording, mouseButtonCodeOfEvent } from '../../../../ds-bot/src/client/shortcuts-model.js'
import { createChunkLoader } from '../retryable-lazy.js'

const loadMouseNavigationChunk = createChunkLoader(
  () => import('../../../../ds-bot/src/client/mouse-navigation.js'),
  /\/mouse-navigation(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

let cachedModule = null
let inflightModule = null
let loadAttempt = 0

export function loadMouseNavigationModule() {
  if (cachedModule !== null) return Promise.resolve(cachedModule)
  if (inflightModule === null) {
    const attempt = loadAttempt
    inflightModule = loadMouseNavigationChunk(attempt)
      .then((mod) => {
        cachedModule = mod
        return mod
      })
      .catch((err) => {
        loadAttempt = attempt + 1
        throw err
      })
      .finally(() => {
        inflightModule = null
      })
  }
  return inflightModule
}

// Same windows the real dispatcher pairs with (`mouse-navigation.js`).
const CROSS_CHANNEL_WINDOW_MS = 250
const AUXCLICK_WINDOW_MS = 200
const MOUSE_DOWN_WINDOW_MS = 5000

/**
 * Binds lightweight synchronous DOM capture listeners and the Electron
 * `dsBotApp.onNavigateHistory` IPC channel. On first side-button input (or after
 * a transient chunk failure), loads `mouse-navigation.js` through a retryable
 * cache-busting loader and forwards events in order while honoring unmount cleanup.
 */
export function attachLazyMouseNavigation({
  target = typeof window === 'undefined' ? null : window,
  bridge = null,
  resolveEvent,
  onCommand,
  loadModule = loadMouseNavigationModule,
  isRecording = isShortcutRecording,
  recordFromAppCommand = dispatchShortcutMouseRecord,
  now = () => Date.now(),
} = {}) {
  let disposed = false
  let dispatcher = null
  let pendingLoad = null

  const ensureDispatcher = () => {
    if (disposed) return Promise.resolve(null)
    if (dispatcher !== null) return Promise.resolve(dispatcher)
    if (pendingLoad === null) {
      let raw
      try {
        raw = loadModule()
      } catch (err) {
        raw = Promise.reject(err)
      }
      pendingLoad = Promise.resolve(raw)
        .then((mod) => {
          if (disposed || typeof mod?.createMouseNavDispatcher !== 'function') return null
          dispatcher = mod.createMouseNavDispatcher({ resolveEvent, onCommand, isRecording, recordFromAppCommand, now })
          return dispatcher
        })
        .catch(() => null)
        .finally(() => {
          pendingLoad = null
        })
    }
    return pendingLoad
  }

  const isSideButtonEvent = event => Boolean(event && (event.button === 3 || event.button === 4 || mouseButtonCodeOfEvent(event)))
  const codeDirection = code => (code === MOUSE_BACK_CODE ? 'back' : code === MOUSE_FORWARD_CODE ? 'forward' : null)
  const inWebview = event => typeof event?.target?.closest === 'function' && Boolean(event.target.closest('webview'))

  // One physical side-button click arrives on Windows as a DOM release plus a native
  // `app-command` IPC echo. Events the lazy layer drops itself (blocked at arrival, or
  // recorded straight from IPC) never reach the real dispatcher, so their half of that
  // DOM/IPC pair is kept here: the other half, arriving late (after a modal closed, or
  // after the chunk loaded), is swallowed instead of navigating a second time.
  const pairs = []
  let swallowed = null
  let coldMouseDown = null

  const prunePairs = (t) => {
    while (pairs.length > 0 && (t - pairs[0].at) > CROSS_CHANNEL_WINDOW_MS) pairs.shift()
  }
  const takePair = (direction, source) => {
    prunePairs(now())
    const idx = pairs.findIndex(item => item.direction === direction && item.source !== source)
    if (idx < 0) return false
    pairs.splice(idx, 1)
    return true
  }
  const pushPair = (direction, source) => {
    const t = now()
    prunePairs(t)
    pairs.push({ direction, source, at: t })
    if (pairs.length > 8) pairs.shift()
  }

  // A bound-but-not-executable resolution (`bound: true`, `id: null`) means the event is
  // intercepted right now by a foreground modal or an active shortcut recording. Such an
  // event must never be queued for replay: by the time the chunk finishes loading the
  // modal may be gone, and replaying it would execute a navigation the user never meant.
  // Events legitimate at arrival time still re-resolve against the live state inside the
  // real dispatcher, so a modal opened during the load keeps blocking them there.
  const interceptedAtArrival = (probe) => {
    if (typeof resolveEvent !== 'function') return false
    let resolved = null
    try { resolved = resolveEvent(probe) } catch { resolved = null }
    return Boolean(resolved && resolved.bound && !resolved.id)
  }

  const preventIfBound = (event) => {
    if (inWebview(event)) return
    let bound = false
    try { bound = isRecording?.() === true || Boolean(resolveEvent?.(event)?.bound) } catch { bound = false }
    if (bound) event.preventDefault?.()
  }

  const forwardMouseDown = (event) => {
    if (dispatcher !== null) {
      if (swallowed && isSideButtonEvent(event) && swallowed.code === mouseButtonCodeOfEvent(event)) swallowed = null
      dispatcher.handleMouseDown(event)
      return
    }
    if (!isSideButtonEvent(event)) return
    const code = mouseButtonCodeOfEvent(event)
    if (code && !inWebview(event)) coldMouseDown = { code, at: now() }
    if (swallowed && swallowed.code === code) swallowed = null
    preventIfBound(event)
    if (isRecording?.() === true || interceptedAtArrival(event)) return
    void ensureDispatcher().then((inst) => {
      if (!disposed && inst) inst.handleMouseDown(event)
    })
  }

  const forwardRelease = (method, event) => {
    const code = isSideButtonEvent(event) && !inWebview(event) ? mouseButtonCodeOfEvent(event) : ''
    const direction = codeDirection(code)
    if (code) {
      const kind = method === 'handleMouseUp' ? 'mouseup' : 'auxclick'
      const t = now()
      if (coldMouseDown?.code === code) coldMouseDown = null
      // The mouseup/auxclick twin of a release this layer already swallowed.
      if (swallowed && swallowed.code === code && swallowed.kind !== kind && (t - swallowed.at) <= AUXCLICK_WINDOW_MS) {
        swallowed = null
        preventIfBound(event)
        return
      }
      // The DOM half of a click whose IPC half this layer already dropped or recorded.
      if (direction && takePair(direction, 'dom')) {
        swallowed = { code, kind, at: t }
        preventIfBound(event)
        return
      }
    }
    if (dispatcher !== null) {
      dispatcher[method](event)
      return
    }
    if (!isSideButtonEvent(event)) return
    preventIfBound(event)
    if (isRecording?.() === true || interceptedAtArrival(event)) {
      if (direction) {
        swallowed = { code, kind: method === 'handleMouseUp' ? 'mouseup' : 'auxclick', at: now() }
        pushPair(direction, 'dom')
      }
      return
    }
    void ensureDispatcher().then((inst) => {
      if (!disposed && inst) inst[method](event)
    })
  }

  const onMouseDown = (event) => { if (!disposed) forwardMouseDown(event) }
  const onMouseUp = (event) => { if (!disposed) forwardRelease('handleMouseUp', event) }
  const onAuxClick = (event) => { if (!disposed) forwardRelease('handleAuxClick', event) }
  const onBlur = () => {
    if (disposed) return
    coldMouseDown = null
    if (dispatcher !== null) {
      dispatcher.handleBlur()
      return
    }
    if (pendingLoad !== null) {
      void pendingLoad.then((inst) => {
        if (!disposed && inst) inst.handleBlur()
      })
    }
  }

  if (typeof target?.addEventListener === 'function') {
    target.addEventListener('mousedown', onMouseDown, true)
    target.addEventListener('mouseup', onMouseUp, true)
    target.addEventListener('auxclick', onAuxClick, true)
    target.addEventListener('blur', onBlur)
  }

  const onAppCommand = (direction) => {
    if (disposed) return
    const known = direction === 'back' || direction === 'forward'
    // The IPC half of a click whose DOM half this layer already dropped.
    if (known && takePair(direction, 'ipc')) return
    if (dispatcher !== null) {
      dispatcher.handleAppCommand(direction)
      return
    }
    if (!known) return
    const code = direction === 'back' ? MOUSE_BACK_CODE : MOUSE_FORWARD_CODE
    // Recording is not navigation: an IPC-only side button (no DOM event at all) must
    // still reach the shortcut recorder without waiting for the dispatcher chunk.
    if (isRecording?.() === true) {
      const t = now()
      if (coldMouseDown && (t - coldMouseDown.at) > MOUSE_DOWN_WINDOW_MS) coldMouseDown = null
      if (coldMouseDown?.code === code) {
        // A DOM press is in flight: its release carries the exact modifiers and the
        // recorder reads that one itself.
        coldMouseDown = null
        return
      }
      if (recordFromAppCommand?.({ code, mod: false, ctrl: false, alt: false, shift: false }) === true) pushPair(direction, 'ipc')
      return
    }
    // Same interception gate as DOM events, using the synthetic probe the real
    // dispatcher itself resolves for an app command of this direction.
    if (interceptedAtArrival({ code, button: direction === 'back' ? 3 : 4 })) {
      pushPair(direction, 'ipc')
      return
    }
    void ensureDispatcher().then((inst) => {
      if (!disposed && inst) inst.handleAppCommand(direction)
    })
  }

  const offBridge = typeof bridge?.onNavigateHistory === 'function'
    ? bridge.onNavigateHistory(onAppCommand)
    : null

  return () => {
    disposed = true
    dispatcher = null
    pairs.length = 0
    if (typeof target?.removeEventListener === 'function') {
      target.removeEventListener('mousedown', onMouseDown, true)
      target.removeEventListener('mouseup', onMouseUp, true)
      target.removeEventListener('auxclick', onAuxClick, true)
      target.removeEventListener('blur', onBlur)
    }
    if (typeof offBridge === 'function') offBridge()
  }
}
