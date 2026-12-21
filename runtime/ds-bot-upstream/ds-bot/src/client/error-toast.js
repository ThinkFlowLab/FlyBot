// Lightweight global error toast for actions that fail away from any form
// (menus, the command palette). Kept separate from `feedback.js` so the desktop
// entry never lazy-loads or suspends error notifications while FeedbackPage stays lazy.
import { createElement as h, useEffect, useState } from 'react'
import { t } from './i18n.js'
import { CloseIcon } from './icons.js'

const TOAST_MS = 6000

// One failure at a time, bottom center; a newer one replaces it.
export function ErrorToast({ useUi, actions }) {
  const toast = useUi(state => state.toast)
  const [leaving, setLeaving] = useState(false)
  const [paused, setPaused] = useState(false)
  useEffect(() => {
    if (!toast) return undefined
    setLeaving(false)
    setPaused(false)
    return undefined
  }, [toast?.token])
  useEffect(() => {
    if (!toast || paused || leaving) return undefined
    const fade = setTimeout(() => setLeaving(true), TOAST_MS)
    return () => clearTimeout(fade)
  }, [toast?.token, paused, leaving])
  useEffect(() => {
    if (!toast || !leaving) return undefined
    const gone = setTimeout(() => actions.dismissToast(toast.token), 190)
    return () => clearTimeout(gone)
  }, [toast?.token, leaving])
  if (!toast) return null
  const tone = toast.tone ?? 'error'
  const isError = tone === 'error'
  return h('div', {
    className: 'bt-toast',
    role: isError ? 'alert' : 'status',
    'data-tone': isError ? undefined : tone,
    'data-leaving': leaving || undefined,
    onMouseEnter: () => setPaused(true),
    onMouseLeave: () => setPaused(false),
    onFocus: () => setPaused(true),
    onBlur: (event) => { if (!event.currentTarget.contains(event.relatedTarget)) setPaused(false) },
  },
    h('span', { className: 'bt-toast-text' }, toast.text),
    toast.action && typeof toast.action.run === 'function'
      ? h('button', { type: 'button', className: 'bt-toast-link', onClick: () => { actions.dismissToast(toast.token); toast.action.run() } }, toast.action.label)
      : isError
        ? h('button', { type: 'button', className: 'bt-toast-link', onClick: () => { actions.dismissToast(toast.token); actions.openSettings('feedback') } }, t('Details'))
        : null,
    h('button', { type: 'button', className: 'bt-icon-btn bt-toast-close', 'aria-label': t('Dismiss'), onClick: () => setLeaving(true) }, h(CloseIcon)))
}
