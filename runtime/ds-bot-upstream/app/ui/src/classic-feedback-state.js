// State hook and error formatting for Classic Agent reply feedback.
// Kept separate from the modal/action components so Bot-mode cold start never
// downloads or parses Classic feedback dialogs.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'

export const FEEDBACK_CATEGORIES = [
  { id: 'task-result', labelKey: 'Task result' },
  { id: 'instruction-following', labelKey: 'Instruction following' },
  { id: 'product-interaction', labelKey: 'Interaction' },
  { id: 'service-stability', labelKey: 'Stability' },
  { id: 'resource-cost', labelKey: 'Cost & speed' },
  { id: 'security-privacy-permission', labelKey: 'Safety & permissions' },
  { id: 'other', labelKey: 'Other' },
]

export function feedbackErrorMessage(error, fallback) {
  switch (error?.code) {
    case 'version-conflict':
      return t('Feedback changed elsewhere. Try again.')
    case 'note-too-large':
      return Number.isFinite(error?.maxBytes)
        ? t('Note is too long (max {bytes} bytes)', { bytes: error.maxBytes })
        : t('Note is too long')
    case 'note-blank':
      return t('Feedback note cannot be blank')
    case 'target-not-found':
      return t('This message can no longer receive feedback')
    case 'session-not-found':
      return t('This session is no longer available')
    case 'bot/read-only':
      return t('This window is read-only')
    case 'bot/unavailable':
      return t('Message feedback is unavailable')
    default:
      return hostText(error?.message ?? fallback)
  }
}

/**
 * Manages per-session classic reply feedback state, serialized CAS mutations, and
 * version-conflict reconciliation for a single Classic Agent session.
 */
export function useSessionFeedback(sessionId, enabled) {
  const [available, setAvailable] = useState(false)
  const [items, setItems] = useState(() => new Map())
  const [pendingIds, setPendingIds] = useState(() => new Set())
  const itemsRef = useRef(items)
  itemsRef.current = items
  const queuesRef = useRef(new Map())
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId

  useEffect(() => {
    setItems(new Map())
    setPendingIds(new Set())
    queuesRef.current.clear()
    if (!enabled || !sessionId) {
      setAvailable(false)
      return undefined
    }
    let alive = true
    void call('engine-feedback-list', { sessionId })
      .then((res) => {
        if (!alive) return
        setAvailable(res?.available === true)
        const map = new Map()
        for (const item of Array.isArray(res?.items) ? res.items : []) {
          if (typeof item?.messageId === 'string' && item.messageId !== '') {
            map.set(item.messageId, item)
          }
        }
        setItems(map)
      })
      .catch(() => {
        if (!alive) return
        setAvailable(false)
      })
    return () => { alive = false }
  }, [sessionId, enabled])

  const enqueue = useCallback((messageId, fn) => {
    const prev = queuesRef.current.get(messageId) ?? Promise.resolve()
    const run = prev.catch(() => {}).then(async () => {
      setPendingIds(set => new Set(set).add(messageId))
      try {
        return await fn()
      } finally {
        if (sessionRef.current === sessionId) {
          setPendingIds((set) => {
            const next = new Set(set)
            next.delete(messageId)
            return next
          })
        }
      }
    })
    queuesRef.current.set(messageId, run)
    return run
  }, [sessionId])

  const submit = useCallback((messageId, { rating, category, note }) => enqueue(messageId, async () => {
    const current = itemsRef.current.get(messageId) ?? null
    let res
    try {
      res = await call('engine-feedback-put', {
        sessionId,
        messageId,
        rating,
        ...(category ? { category } : {}),
        ...(typeof note === 'string' && note.trim() !== '' ? { note: note.trim() } : {}),
        ifVersion: current?.version ?? null,
      })
    } catch (failure) {
      if (sessionRef.current !== sessionId) return { ok: false, stale: true }
      return { ok: false, code: failure?.code, message: feedbackErrorMessage(failure, t('Could not submit feedback')) }
    }
    if (sessionRef.current !== sessionId) return { ok: false, stale: true }
    if (res?.ok && res.item) {
      setItems((prev) => {
        const next = new Map(prev)
        next.set(messageId, res.item)
        return next
      })
      return { ok: true, item: res.item }
    }
    if (res?.error?.code === 'version-conflict') {
      setItems((prev) => {
        const next = new Map(prev)
        if (res.error.current) next.set(messageId, res.error.current)
        else next.delete(messageId)
        return next
      })
      return {
        ok: false,
        conflict: true,
        code: 'version-conflict',
        current: res.error.current ?? null,
        message: feedbackErrorMessage(res.error, t('Could not submit feedback')),
      }
    }
    return {
      ok: false,
      code: res?.error?.code,
      message: feedbackErrorMessage(res?.error, t('Could not submit feedback')),
    }
  }), [sessionId, enqueue])

  const retract = useCallback((messageId) => enqueue(messageId, async () => {
    const current = itemsRef.current.get(messageId) ?? null
    if (!current?.version) return { ok: true, absent: true }
    let res
    try {
      res = await call('engine-feedback-delete', {
        sessionId,
        messageId,
        ifVersion: current.version,
      })
    } catch (failure) {
      if (sessionRef.current !== sessionId) return { ok: false, stale: true }
      return { ok: false, code: failure?.code, message: feedbackErrorMessage(failure, t('Could not remove feedback')) }
    }
    if (sessionRef.current !== sessionId) return { ok: false, stale: true }
    if (res?.ok) {
      setItems((prev) => {
        const next = new Map(prev)
        next.delete(messageId)
        return next
      })
      return { ok: true, absent: true }
    }
    if (res?.error?.code === 'version-conflict') {
      setItems((prev) => {
        const next = new Map(prev)
        if (res.error.current) next.set(messageId, res.error.current)
        else next.delete(messageId)
        return next
      })
      return {
        ok: !res.error.current,
        conflict: Boolean(res.error.current),
        code: 'version-conflict',
        current: res.error.current ?? null,
        message: feedbackErrorMessage(res.error, t('Could not remove feedback')),
      }
    }
    return {
      ok: false,
      code: res?.error?.code,
      message: feedbackErrorMessage(res?.error, t('Could not remove feedback')),
    }
  }), [sessionId, enqueue])

  return useMemo(
    () => ({ available, items, pendingIds, submit, retract }),
    [available, items, pendingIds, submit, retract],
  )
}
