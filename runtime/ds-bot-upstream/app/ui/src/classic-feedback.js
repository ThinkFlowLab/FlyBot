// Reply feedback for Classic Agent sessions (thumbs up / down, optional category + note,
// submit and retract) routed exclusively through DS Bot's `api/bot` (`engine-feedback-*`).
// Never mounted in Bot chats or groups, which keep their own emoji reaction bar.
import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { CloseIcon, ThumbDownIcon, ThumbUpIcon } from '../../../ds-bot/src/client/icons.js'
import { useLinger } from '../../../ds-bot/src/client/motion.js'
import { Dialog } from '../../../ds-bot/src/client/ui/dialog.js'
import { FEEDBACK_CATEGORIES, feedbackErrorMessage, useSessionFeedback } from './classic-feedback-state.js'

export { FEEDBACK_CATEGORIES, feedbackErrorMessage, useSessionFeedback }

const MAX_NOTE_BYTES = 8192

function utf8Bytes(value) {
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(value).length
  return value.length
}

/**
 * Thumbs-up / thumbs-down action buttons shown on completed Classic Agent replies.
 */
export function ClassicFeedbackActions({ messageId, item, pending = false, confirmed = false, readOnly = false, onSelect, onRetract }) {
  if (!messageId || readOnly) return null
  const isPositive = item?.rating === 'positive'
  const isNegative = item?.rating === 'negative'
  const upLabel = isPositive ? t('Remove positive feedback') : t('Good response')
  const downLabel = isNegative ? t('Remove negative feedback') : t('Poor response')

  return h(Fragment, null,
    h('button', {
      type: 'button',
      className: `dsb-dsh-act-btn dsb-fb-btn${isPositive ? ' is-active is-positive' : ''}`,
      'aria-label': upLabel,
      'aria-pressed': isPositive,
      title: upLabel,
      disabled: pending,
      'data-feedback-rating': 'positive',
      onClick: () => {
        if (isPositive) onRetract?.(messageId)
        else onSelect?.(messageId, 'positive')
      },
    }, h(ThumbUpIcon)),
    h('button', {
      type: 'button',
      className: `dsb-dsh-act-btn dsb-fb-btn${isNegative ? ' is-active is-negative' : ''}`,
      'aria-label': downLabel,
      'aria-pressed': isNegative,
      title: downLabel,
      disabled: pending,
      'data-feedback-rating': 'negative',
      onClick: () => {
        if (isNegative) onRetract?.(messageId)
        else onSelect?.(messageId, 'negative')
      },
    }, h(ThumbDownIcon)),
    confirmed ? h('span', { className: 'dsb-fb-confirmed', role: 'status' }, t('Feedback submitted')) : null)
}

/**
 * Modal dialog collecting optional category and note when rating a Classic Agent reply.
 */
export function ClassicFeedbackDialog({ draft, current, pending = false, error = '', onClose, onSubmit }) {
  const [shown, leaving] = useLinger(draft, 160)
  const [category, setCategory] = useState('')
  const [note, setNote] = useState('')
  const noteRef = useRef(null)

  const currentRef = useRef(current)
  currentRef.current = current

  // Seed inputs when opening a dialog for a message/rating; never overwrite unsaved edits
  // when `current` refreshes in the background (e.g. after a version-conflict reconciliation).
  useEffect(() => {
    if (!draft) return
    const cur = currentRef.current
    setCategory(cur?.rating === draft.rating && typeof cur?.category === 'string' ? cur.category : '')
    setNote(cur?.rating === draft.rating && typeof cur?.note === 'string' ? cur.note : '')
  }, [draft?.messageId, draft?.rating])

  useEffect(() => {
    if (!draft) return undefined
    const id = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(() => noteRef.current?.focus())
      : 0
    return () => { if (id && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id) }
  }, [draft])

  if (!shown) return null

  const bytes = utf8Bytes(note)
  const tooLong = bytes > MAX_NOTE_BYTES
  const title = shown.rating === 'positive' ? t('Good response') : t('Poor response')

  const handleSubmit = (event) => {
    event?.preventDefault?.()
    if (pending || tooLong) return
    onSubmit?.({
      messageId: shown.messageId,
      rating: shown.rating,
      category: category || undefined,
      note,
    })
  }

  return h(Dialog, {
    open: Boolean(draft),
    leaving,
    as: 'form',
    size: 'sm',
    portal: true,
    autoFocus: false,
    label: title,
    maskClassName: 'dsb-fb-backdrop',
    className: 'dsb-fb-dialog',
    closeOnBackdrop: !pending,
    onClose: pending ? null : onClose,
    onSubmit: handleSubmit,
    header: h('div', { className: 'dsb-fb-head' },
      h('h2', { className: 'dsb-fb-title' }, title),
      h('button', {
        type: 'button',
        className: 'bt-icon-btn',
        'aria-label': t('Close'),
        title: t('Close'),
        disabled: pending,
        onClick: onClose,
      }, h(CloseIcon))),
  },
  h('div', { className: 'dsb-fb-cats', role: 'group', 'aria-label': t('Category') },
    FEEDBACK_CATEGORIES.map((cat) => {
      const active = category === cat.id
      return h('button', {
        key: cat.id,
        type: 'button',
        className: `dsb-fb-cat${active ? ' is-selected' : ''}`,
        'aria-pressed': active,
        disabled: pending,
        onClick: () => setCategory(value => (value === cat.id ? '' : cat.id)),
      }, t(cat.labelKey))
    })),
  h('textarea', {
    ref: noteRef,
    className: 'dsb-fb-note',
    rows: 4,
    value: note,
    disabled: pending,
    placeholder: t('Add an optional note…'),
    'aria-label': t('Feedback note'),
    onChange: event => setNote(event.target.value),
    onKeyDown: (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault()
        handleSubmit()
      }
    },
  }),
  tooLong ? h('div', { className: 'dsb-fb-err', role: 'alert' }, t('Note is too long')) : null,
  error ? h('div', { className: 'dsb-fb-err', role: 'alert' }, error) : null,
  h('p', { className: 'dsb-fb-hint' }, t('Submitting feedback includes this conversation log to help improve responses.')),
  h('div', { className: 'dsb-fb-foot' },
    h('button', {
      type: 'button',
      className: 'bt-soft',
      disabled: pending,
      onClick: onClose,
    }, t('Cancel')),
    h('button', {
      type: 'submit',
      className: 'dsb-fb-submit',
      disabled: pending || tooLong,
    }, pending ? t('Submitting…') : t('Submit'))))
}

/**
 * Session-level feedback dialog triggered by bare `/feedback` (or `/反馈`) in Classic mode.
 */
export function ClassicSessionFeedbackDialog({ open, pending = false, error = '', onClose, onSubmit }) {
  const [shown, leaving] = useLinger(open, 160)
  const [category, setCategory] = useState('')
  const [note, setNote] = useState('')
  const noteRef = useRef(null)

  useEffect(() => {
    if (!open) return undefined
    setCategory('')
    setNote('')
    const id = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(() => noteRef.current?.focus())
      : 0
    return () => { if (id && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id) }
  }, [open])

  if (!shown) return null

  const bytes = utf8Bytes(note)
  const tooLong = bytes > MAX_NOTE_BYTES
  const canSubmit = !pending && !tooLong && (note.trim() !== '' || category !== '')
  const title = t('Send feedback')

  const handleSubmit = (event) => {
    event?.preventDefault?.()
    if (!canSubmit) return
    onSubmit?.({
      category: category || undefined,
      text: note.trim(),
    })
  }

  return h(Dialog, {
    open: Boolean(open),
    leaving,
    as: 'form',
    size: 'sm',
    portal: true,
    autoFocus: false,
    label: title,
    maskClassName: 'dsb-fb-backdrop',
    className: 'dsb-fb-dialog',
    closeOnBackdrop: !pending,
    onClose: pending ? null : onClose,
    onSubmit: handleSubmit,
    header: h('div', { className: 'dsb-fb-head' },
      h('h2', { className: 'dsb-fb-title' }, title),
      h('button', {
        type: 'button',
        className: 'bt-icon-btn',
        'aria-label': t('Close'),
        title: t('Close'),
        disabled: pending,
        onClick: onClose,
      }, h(CloseIcon))),
  },
  h('div', { className: 'dsb-fb-cats', role: 'group', 'aria-label': t('Category') },
    FEEDBACK_CATEGORIES.map((cat) => {
      const active = category === cat.id
      return h('button', {
        key: cat.id,
        type: 'button',
        className: `dsb-fb-cat${active ? ' is-selected' : ''}`,
        'aria-pressed': active,
        disabled: pending,
        onClick: () => setCategory(value => (value === cat.id ? '' : cat.id)),
      }, t(cat.labelKey))
    })),
  h('textarea', {
    ref: noteRef,
    className: 'dsb-fb-note',
    rows: 4,
    value: note,
    disabled: pending,
    placeholder: t('Share feedback about this session…'),
    'aria-label': t('Feedback note'),
    onChange: event => setNote(event.target.value),
    onKeyDown: (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault()
        handleSubmit()
      }
    },
  }),
  tooLong ? h('div', { className: 'dsb-fb-err', role: 'alert' }, t('Note is too long')) : null,
  error ? h('div', { className: 'dsb-fb-err', role: 'alert' }, error) : null,
  h('div', { className: 'dsb-fb-foot' },
    h('button', {
      type: 'button',
      className: 'bt-soft',
      disabled: pending,
      onClick: onClose,
    }, t('Cancel')),
    h('button', {
      type: 'submit',
      className: 'dsb-fb-submit',
      disabled: !canSubmit,
    }, pending ? t('Submitting…') : t('Submit'))))
}
