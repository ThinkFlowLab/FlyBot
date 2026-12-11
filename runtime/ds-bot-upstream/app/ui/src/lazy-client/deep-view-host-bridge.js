// Host-side reactive bridge so lazy Markdown fence slots can read the active
// composer draft actions and snapshot without pulling Deep View into cold start.
import { useSyncExternalStore } from 'react'

const EMPTY_DRAFT = Object.freeze({ draft: '', phase: 'plain' })

let activeInputActions = undefined
let activeDraftSnapshot = EMPTY_DRAFT
const actionListeners = new Set()
const draftListeners = new Set()

const notify = (listeners) => { for (const fn of [...listeners]) fn() }
const subscribeActions = (fn) => { actionListeners.add(fn); return () => actionListeners.delete(fn) }
const subscribeDraft = (fn) => { draftListeners.add(fn); return () => draftListeners.delete(fn) }

export function setDeepViewInputActions(actions) {
  const next = actions || undefined
  if (next === activeInputActions) return
  activeInputActions = next
  notify(actionListeners)
}

export const getDeepViewInputActions = () => activeInputActions
export const useDeepViewInputActions = () => useSyncExternalStore(subscribeActions, getDeepViewInputActions, getDeepViewInputActions)

export function setDeepViewDraftSnapshot(draft, phase = 'plain') {
  const nextDraft = typeof draft === 'string' ? draft : ''
  const nextPhase = typeof phase === 'string' && phase !== '' ? phase : 'plain'
  if (activeDraftSnapshot.draft === nextDraft && activeDraftSnapshot.phase === nextPhase) return
  activeDraftSnapshot = Object.freeze({ draft: nextDraft, phase: nextPhase })
  notify(draftListeners)
}

export const getDeepViewDraftSnapshot = () => activeDraftSnapshot
export function useDeepViewInput(selector) {
  const snap = useSyncExternalStore(subscribeDraft, getDeepViewDraftSnapshot, getDeepViewDraftSnapshot)
  return typeof selector === 'function' ? selector(snap) : snap
}
