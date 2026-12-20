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
    case 'session/not-found':
      return t('This session is no longer available')
    case 'session/agent-busy':
      return t('Session is busy. Try again shortly.')
    case 'session/writer-held':
      return t('Session is open in another window')
    case 'gateway/internal':
      return t('Could not load session feedback')
    case 'bot/read-only':
      return t('This window is read-only')
    case 'bot/unavailable':
      return t('Message feedback is unavailable')
    default:
      return hostText(error?.message ?? fallback)
  }
}

export async function listSessionFeedbackRpc(sessionId) {
  try {
    const res = await call('engine-feedback-list', { sessionId })
    const map = new Map()
    for (const item of Array.isArray(res?.items) ? res.items : []) {
      if (typeof item?.messageId === 'string' && item.messageId !== '') {
        map.set(item.messageId, item)
      }
    }
    return { available: res?.available === true, items: map }
  } catch {
    return { available: false, items: new Map() }
  }
}

export async function submitSessionFeedbackRpc(sessionId, messageId, { rating, category, note }, current) {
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
    return { ok: false, code: failure?.code, message: feedbackErrorMessage(failure, t('Could not submit feedback')) }
  }
  if (res?.ok && res.item) {
    return { ok: true, item: res.item }
  }
  if (res?.error?.code === 'version-conflict') {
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
}

export async function retractSessionFeedbackRpc(sessionId, messageId, current) {
  if (!current?.version) return { ok: true, absent: true }
  let res
  try {
    res = await call('engine-feedback-delete', {
      sessionId,
      messageId,
      ifVersion: current.version,
    })
  } catch (failure) {
    return { ok: false, code: failure?.code, message: feedbackErrorMessage(failure, t('Could not remove feedback')) }
  }
  if (res?.ok) {
    return { ok: true, absent: true }
  }
  if (res?.error?.code === 'version-conflict') {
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
    void listSessionFeedbackRpc(sessionId).then((res) => {
      if (!alive) return
      setAvailable(res.available)
      setItems(res.items)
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

  const submit = useCallback((messageId, payload) => enqueue(messageId, async () => {
    const current = itemsRef.current.get(messageId) ?? null
    const outcome = await submitSessionFeedbackRpc(sessionId, messageId, payload, current)
    if (sessionRef.current !== sessionId) return { ok: false, stale: true }
    if (outcome.ok && outcome.item) {
      setItems((prev) => {
        const next = new Map(prev)
        next.set(messageId, outcome.item)
        return next
      })
    } else if (outcome.code === 'version-conflict') {
      setItems((prev) => {
        const next = new Map(prev)
        if (outcome.current) next.set(messageId, outcome.current)
        else next.delete(messageId)
        return next
      })
    }
    return outcome
  }), [sessionId, enqueue])

  const retract = useCallback((messageId) => enqueue(messageId, async () => {
    const current = itemsRef.current.get(messageId) ?? null
    const outcome = await retractSessionFeedbackRpc(sessionId, messageId, current)
    if (sessionRef.current !== sessionId) return { ok: false, stale: true }
    if (outcome.ok && outcome.absent) {
      setItems((prev) => {
        const next = new Map(prev)
        next.delete(messageId)
        return next
      })
    } else if (outcome.code === 'version-conflict') {
      setItems((prev) => {
        const next = new Map(prev)
        if (outcome.current) next.set(messageId, outcome.current)
        else next.delete(messageId)
        return next
      })
    }
    return outcome
  }), [sessionId, enqueue])

  return useMemo(
    () => ({ available, items, pendingIds, submit, retract }),
    [available, items, pendingIds, submit, retract],
  )
}
