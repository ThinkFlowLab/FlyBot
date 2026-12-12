// React-free window-reload recovery plumbing shared by desktop and plugin views.
// Text drafts persist synchronously in browser storage (`flushDrafts`), while staged
// attachments (files, images, and long pastes folded into files) live only in memory.
// Reload directly when no unsent attachments exist; otherwise ask explicit confirmation first.
import { flushDrafts, hasKeptDraftFiles, hasUnpersistedDraftTexts } from './draft-keep.js'
import { t } from './i18n.js'

const hostListeners = new Set()
const reloadGuards = new Set()
const reloadFlushers = new Set()

export function registerReloadConfirmHost(listener) {
  if (typeof listener !== 'function') return () => {}
  hostListeners.add(listener)
  return () => { hostListeners.delete(listener) }
}

/**
 * Register a synchronous guard returning `true` when the host holds unsent
 * in-memory state (such as failed-send attachments outside `draft-keep.js`)
 * that must require explicit confirmation before reloading the window.
 * @param {() => boolean} check
 * @returns {() => void}
 */
export function registerReloadGuard(check) {
  if (typeof check !== 'function') return () => {}
  reloadGuards.add(check)
  return () => { reloadGuards.delete(check) }
}

/**
 * Register a synchronous flusher called right before reloading the window so
 * persisted recovery stores flush alongside composer drafts.
 * @param {() => void} flush
 * @returns {() => void}
 */
export function registerReloadFlush(flush) {
  if (typeof flush !== 'function') return () => {}
  reloadFlushers.add(flush)
  return () => { reloadFlushers.delete(flush) }
}

/**
 * Inspect unsent in-memory reload risks across staged composer attachments and
 * registered guards, distinguishing unpersisted text drafts from attachments.
 * @returns {{ hasRisk: boolean, attachments: boolean, unpersistedText: boolean }}
 */
export function getUnsentReloadRisk() {
  let attachments = hasKeptDraftFiles()
  let unpersistedText = hasUnpersistedDraftTexts()
  for (const check of Array.from(reloadGuards)) {
    try {
      const result = check()
      if (result === true || result === 'attachments') {
        attachments = true
      } else if (result === 'text') {
        unpersistedText = true
      } else if (result === 'both') {
        attachments = true
        unpersistedText = true
      } else if (result && typeof result === 'object') {
        if (result.attachments) attachments = true
        if (result.unpersistedText) unpersistedText = true
      }
    } catch {
      // Fail closed: an unreadable guard means unsent state is unknown, so require confirmation.
      attachments = true
      unpersistedText = true
    }
  }
  return { hasRisk: attachments || unpersistedText, attachments, unpersistedText }
}

/**
 * Whether any chat in this window holds unsent in-memory state — either
 * staged in the composer (`hasKeptDraftFiles`) or reported by a registered guard.
 * @returns {boolean}
 */
export function hasUnsentReloadRisk() {
  return getUnsentReloadRisk().hasRisk
}

export function reloadRiskWarning(risk = getUnsentReloadRisk()) {
  if (risk.attachments && risk.unpersistedText) {
    return t('Unsent messages and attachments could not be saved and will be removed.')
  }
  if (risk.unpersistedText) {
    return t('Unsent messages could not be saved and will be lost if you reload. Cancel to keep or copy them first.')
  }
  return t('Unsent attachments will be removed.')
}

function flushPendingStores() {
  try {
    flushDrafts()
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
  for (const flush of Array.from(reloadFlushers)) {
    try {
      flush()
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
  }
}

function performReload(reloadFn) {
  flushPendingStores()
  if (typeof reloadFn === 'function') reloadFn()
  else globalThis.location?.reload?.()
}

/**
 * Flush persisted text drafts and reload the window. When any chat holds unsent
 * in-memory attachments or unpersisted text drafts (including debounced writes that
 * fail during flush), open the confirmation dialog first so nothing is silently lost.
 * @param {{ reload?: () => void, onBlocked?: (reason: string) => void, onCancel?: () => void }} [options]
 * @returns {'reloaded' | 'confirming' | 'cancelled' | 'blocked'}
 */
export function requestWindowReload({ reload, onBlocked, onCancel } = {}) {
  flushPendingStores()
  const risk = getUnsentReloadRisk()
  if (!risk.hasRisk) {
    if (typeof reload === 'function') reload()
    else globalThis.location?.reload?.()
    return 'reloaded'
  }
  const warning = reloadRiskWarning(risk)
  const activeHost = Array.from(hostListeners).at(-1)
  if (activeHost) {
    activeHost({
      confirm: () => performReload(reload),
      cancel: () => { onCancel?.() },
      message: warning,
      risk,
    })
    return 'confirming'
  }
  if (typeof globalThis.confirm === 'function') {
    if (globalThis.confirm(warning)) {
      performReload(reload)
      return 'reloaded'
    }
    return 'cancelled'
  }
  onBlocked?.(warning)
  return 'blocked'
}
