import {
  isMacPlatform,
  matchShortcutEvent,
} from '../../../ds-bot/src/client/shortcuts-model.js'

export { isMacPlatform }

let liveShortcutContext = null

/**
 * Registers the desktop window's live shortcut context provider (modal, settingsOpen,
 * capabilities) so focused embedded views like xterm mirror the window dispatcher exactly.
 */
export function setLiveShortcutContext(provider) {
  liveShortcutContext = typeof provider === 'function' ? provider : null
  return () => {
    if (liveShortcutContext === provider) liveShortcutContext = null
  }
}

export function getLiveShortcutContext() {
  return liveShortcutContext ? liveShortcutContext() : {}
}

function hasBlockingDomModal(doc) {
  if (!doc) return false
  if (typeof doc.querySelectorAll === 'function') {
    for (const modal of doc.querySelectorAll('[aria-modal="true"], [role="alertdialog"]')) {
      if (typeof modal.closest === 'function' && modal.closest('[data-leaving]')) continue
      if (modal.classList?.contains('bt-ib-page') || (typeof modal.closest === 'function' && modal.closest('.bt-ib-pane'))) {
        continue
      }
      return true
    }
    return false
  }
  return Boolean(typeof doc.querySelector === 'function' && doc.querySelector('[aria-modal="true"]'))
}

/**
 * Resolves the topmost active modal kind following actual z-index stacking
 * (75 shortcuts > 70 palette/groupSearch > 66 releaseNotes > 61 memory > 60 settings > dialogs > inbox).
 */
export function resolveActiveModal(uiSnap, doc = typeof document === 'undefined' ? null : document) {
  if (!uiSnap) return null
  if (uiSnap.shortcuts) return 'shortcuts'
  if (uiSnap.palette) return 'palette'
  if (uiSnap.groupSearch) return 'groupSearch'
  if (uiSnap.releaseNotes) return 'dialog'
  if (uiSnap.memory) return 'memory'
  if (uiSnap.settings) return 'settings'
  if (uiSnap.newChat || uiSnap.exchange || uiSnap.groupActivity || uiSnap.voice || uiSnap.signIn) return 'dialog'
  if (hasBlockingDomModal(doc)) return 'dialog'
  if (uiSnap.inbox) return 'inbox'
  return null
}

/**
 * Matches desktop-wide keyboard shortcuts using the active user bindings.
 * Respects IME composition, already-handled events, recording mode, terminal pass-through,
 * modal boundaries, and Settings' own Cmd/Ctrl+K search.
 */
export function matchGlobalShortcut(event, options = {}) {
  return matchShortcutEvent(event, options)
}
