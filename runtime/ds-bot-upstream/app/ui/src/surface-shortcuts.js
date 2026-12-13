// Layered Cmd/Ctrl+W (close active overlay/tab/panel) and Cmd/Ctrl+R (refresh active panel/browser)
// dispatcher shared by window keydown listeners and Electron's macOS File/View menu IPC.
import { isImeComposing } from '../../../ds-bot/src/client/enter-key.js'

const CLASSIC_BROWSER_OWNER = 'classic'

function matchesLetter(event, letter, fallbackCode) {
  const key = typeof event.key === 'string' ? event.key.toLowerCase() : ''
  if (/^[a-z]$/.test(key)) return key === letter
  return event.code === fallbackCode
}

function hasPlainMod(event, mac) {
  if (!event || event.defaultPrevented || event.repeat || isImeComposing(event)) return false
  if (event.altKey || event.shiftKey) return false
  return mac ? (Boolean(event.metaKey) && !event.ctrlKey) : (Boolean(event.ctrlKey) && !event.metaKey)
}

export function isSurfaceCloseKeyEvent(event, mac) {
  return hasPlainMod(event, mac) && matchesLetter(event, 'w', 'KeyW')
}

export function isSurfaceReloadKeyEvent(event, mac) {
  return hasPlainMod(event, mac) && matchesLetter(event, 'r', 'KeyR')
}

function browserOwnerOf(uiSnap, rosterSnap, surfaceMode) {
  if (!uiSnap?.details) return null
  if (surfaceMode === 'agent') return CLASSIC_BROWSER_OWNER
  return rosterSnap?.byId?.[uiSnap.details]?.id ?? uiSnap.details
}

function closeTopUiModal(uiSnap, actions) {
  if (!uiSnap || !actions) return false
  // Mirrors z-index stacking in resolveActiveModal:
  // shortcuts > palette / groupSearch > releaseNotes > memory > settings > dialogs > inbox.
  if (uiSnap.shortcuts) { actions.closeShortcuts?.(); return true }
  if (uiSnap.palette) { actions.closePalette?.(); return true }
  if (uiSnap.groupSearch) { actions.closeGroupSearch?.(); return true }
  if (uiSnap.releaseNotes) { actions.closeReleaseNotes?.(); return true }
  if (uiSnap.memory) { actions.closeMemory?.(); return true }
  if (uiSnap.settings) { actions.closeSettings?.(); return true }
  if (uiSnap.newChat) { (actions.closeNewChat ?? actions.closeOverlay)?.(); return true }
  if (uiSnap.exchange) { (actions.closeExchange ?? actions.closeOverlay)?.(); return true }
  if (uiSnap.voice) { actions.closeVoice?.(); return true }
  if (uiSnap.signIn) { actions.closeSignIn?.(); return true }
  if (uiSnap.inbox) { actions.closeInbox?.(); return true }
  return false
}

/**
 * Closes the topmost active inner surface (lightbox, modal, drawer, terminal sub-tab,
 * workspace tab, side chat, Bot browser tab, or right panel) before falling back to window close.
 * Returns `true` when an inner surface was closed (or shortcut recording suppressed close),
 * and `false` when nothing closable is open so macOS can close/hide the window as usual.
 */
export function closeActiveSurface({
  uiSnap,
  rosterSnap,
  surfaceMode = 'bot',
  browserTabsSnap,
  actions,
  closeTopOverlay,
  closeActiveTerminal,
  isRecording,
} = {}) {
  if (isRecording?.() === true) return true
  if (closeTopOverlay?.() === true) return true
  if (closeTopUiModal(uiSnap, actions)) return true

  if (uiSnap?.details) {
    if (uiSnap.view === 'workspace') {
      const tab = uiSnap.rightPanel?.tab
      if (tab === 'terminal') {
        const result = closeActiveTerminal?.()
        if (result === 'closed-subtab') return true
        actions?.closeWorkspaceTab?.('terminal')
        return true
      }
      if (tab) {
        actions?.closeWorkspaceTab?.(tab)
        return true
      }
      actions?.closePanel?.()
      return true
    }
    if (uiSnap.view === 'side') {
      if (uiSnap.side) void actions?.closeSideChat?.(uiSnap.side)
      else actions?.closePanel?.()
      return true
    }
    if (uiSnap.view === 'browser') {
      const ownerId = browserOwnerOf(uiSnap, rosterSnap, surfaceMode)
      const activeTab = ownerId ? browserTabsSnap?.[ownerId]?.active : null
      if (ownerId && activeTab) void actions?.browserCloseTab?.(ownerId, activeTab)
      else actions?.closePanel?.()
      return true
    }
    actions?.closePanel?.()
    return true
  }

  return false
}

/**
 * Refreshes the active workspace pane or reloads the active Bot browser tab when focus is inside
 * the right panel (or inside a focused Bot browser WebContentsView).
 * Returns `false` otherwise so the host window can perform its normal reload.
 */
export function reloadActiveSurface({
  fromBrowserView = false,
  inRightPanel = false,
  modal = null,
  uiSnap,
  rosterSnap,
  surfaceMode = 'bot',
  browserTabsSnap,
  actions,
  triggerWorkspaceRefresh,
  isRecording,
} = {}) {
  if (isRecording?.() === true) return true
  if (modal && !fromBrowserView) return false
  if (!uiSnap?.details) return false
  if (!fromBrowserView && !inRightPanel) return false

  if (uiSnap.view === 'browser') {
    const ownerId = browserOwnerOf(uiSnap, rosterSnap, surfaceMode)
    const activeTab = ownerId ? browserTabsSnap?.[ownerId]?.active : null
    if (activeTab) {
      void actions?.browserCommand?.(activeTab, 'reload')
      return true
    }
    return false
  }
  if (uiSnap.view === 'workspace') {
    triggerWorkspaceRefresh?.()
    return true
  }
  return false
}
