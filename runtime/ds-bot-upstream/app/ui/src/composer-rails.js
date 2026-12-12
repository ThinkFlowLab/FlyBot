// Composer sub-rails & Classic Agent "+" menu split out of eager composer-area.js so
// empty Bot-mode cold start does not download quote, attachment, or Classic "+" UI.
import { createElement as h, Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { fileExtension, fileSizeText } from '../../../ds-bot/src/client/dsh-primitives.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { CloseIcon, FileIcon, FolderIcon, PaperclipIcon, PlusIcon, TerminalIcon } from '../../../ds-bot/src/client/icons.js'
import { stepMenuFocus, useLinger, useViewport, viewBottom } from '../../../ds-bot/src/client/motion.js'
import { PasteCard } from '../../../ds-bot/src/client/paste-card.js'
import { quotePreviewText } from '../../../ds-bot/src/client/text-annotation.js'

const keepComposerFocus = event => event.preventDefault()

export function ComposerQuotes({ items, onUpdateNote, onRemove }) {
  const [expandedId, setExpandedId] = useState(null)
  const [editingId, setEditingId] = useState(null)
  const [draftNote, setDraftNote] = useState('')
  const editInputRef = useRef(null)

  useEffect(() => {
    if (!editingId) return
    editInputRef.current?.focus?.()
    editInputRef.current?.select?.()
  }, [editingId])

  if (!items || items.length === 0) return null

  const commitEdit = (id) => {
    onUpdateNote?.(id, draftNote.trim())
    setEditingId(null)
  }

  return h('div', { className: 'dsb-quote-rail', role: 'list', 'aria-label': t('Quote') }, items.map((item) => {
    const preview = quotePreviewText(item.quote, 72)
    const isExpandable = item.quote.includes('\n') || preview !== item.quote.trim()
    const expanded = expandedId === item.id
    const editing = editingId === item.id
    const hasNote = Boolean(item.note && item.note.trim() !== '')
    const isRow = hasNote || editing || expanded

    const pill = h('button', {
      type: 'button',
      className: 'dsb-quote-pill',
      title: item.quote,
      'aria-expanded': isExpandable ? expanded : undefined,
      onClick: () => {
        if (isExpandable) setExpandedId(cur => (cur === item.id ? null : item.id))
      },
    },
    h('span', { className: 'dsb-quote-mark', 'aria-hidden': true }, '“'),
    h('span', { className: 'dsb-quote-excerpt' }, preview))

    const removeBtn = h('button', {
      type: 'button',
      className: 'dsb-quote-x',
      'aria-label': t('Remove'),
      title: t('Remove'),
      onMouseDown: event => event.preventDefault(),
      onClick: () => {
        if (editingId === item.id) setEditingId(null)
        if (expandedId === item.id) setExpandedId(null)
        onRemove(item.id)
      },
    }, h(CloseIcon))

    if (!isRow) {
      return h('div', { key: item.id, className: 'dsb-quote-chip', role: 'listitem' }, pill, removeBtn)
    }

    const editRows = Math.min(5, Math.max(1, draftNote.split('\n').length))
    return h('div', { key: item.id, className: 'dsb-quote-row', role: 'listitem' },
      h('div', { className: 'dsb-quote-row-main' },
        pill,
        editing
          ? h('textarea', {
            ref: editInputRef,
            rows: editRows,
            className: 'dsb-quote-note-input',
            value: draftNote,
            placeholder: t('Add an annotation…'),
            'aria-label': t('Annotation'),
            onChange: event => setDraftNote(event.target.value),
            onBlur: () => commitEdit(item.id),
            onKeyDown: (event) => {
              const composing = Boolean(event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229)
              if (event.key === 'Enter' && !event.shiftKey && !composing) {
                event.preventDefault()
                commitEdit(item.id)
              } else if (event.key === 'Escape' && !composing) {
                event.preventDefault()
                event.stopPropagation()
                setEditingId(null)
              }
            },
          })
          : hasNote
            ? h('button', {
              type: 'button',
              className: 'dsb-quote-note',
              title: t('Edit'),
              onClick: () => {
                setDraftNote(item.note)
                setEditingId(item.id)
              },
            }, item.note)
            : null,
        removeBtn),
      expanded ? h('blockquote', { className: 'dsb-quote-full' }, item.quote) : null)
  }))
}

export function ComposerAttachments({ items, onRemove, onRetry, onZoom, onPutBackPaste }) {
  if (!items || items.length === 0) return null
  return h('div', { className: 'dsb-attach-rail' }, items.map((item) => {
    if (item.pastedText) {
      return h(PasteCard, {
        key: item.id,
        text: item.pastedText,
        onPutBack: () => onPutBackPaste?.(item),
        onRemove: () => onRemove(item.id),
      })
    }
    const status = item.status ?? 'ready'
    const progress = Number.isFinite(item.progress) ? Math.max(0, Math.min(100, item.progress)) : 0
    const baseMeta = [fileExtension(item.name)?.toUpperCase().slice(0, 8), fileSizeText(item.size)].filter(Boolean).join(' · ')
    const meta = status === 'uploading'
      ? t('Uploading…')
      : status === 'error'
        ? (item.uploadError || t('Upload failed'))
        : baseMeta
    if (item.isImage && item.previewUrl) {
      return h('div', {
        key: item.id,
        className: 'dsb-attach-thumb',
        'data-status': status,
        'aria-busy': status === 'uploading' || undefined,
        title: item.uploadError || item.name,
      },
      h('button', {
        type: 'button',
        className: 'dsb-attach-thumb-btn',
        'aria-label': item.name,
        onClick: () => onZoom?.(item),
      }, h('img', { src: item.previewUrl, alt: item.name })),
      status === 'uploading' ? h('span', { className: 'dsb-attach-prog', role: 'progressbar', 'aria-valuenow': progress, 'aria-valuemin': 0, 'aria-valuemax': 100 },
        h('span', { className: 'dsb-attach-prog-bar', style: { width: `${progress}%` } })) : null,
      status === 'error' ? h('button', {
        type: 'button',
        className: 'dsb-attach-retry',
        'aria-label': t('Retry upload'),
        title: item.uploadError || t('Retry upload'),
        onClick: () => onRetry?.(item.id),
      }, t('Retry')) : null,
      h('button', {
        type: 'button',
        className: 'dsb-attach-x',
        'aria-label': t('Remove {name}', { name: item.name }),
        title: t('Remove'),
        onClick: () => onRemove(item.id),
      }, h(CloseIcon)))
    }
    return h('div', {
      key: item.id,
      className: 'dsb-attach-chip',
      'data-status': status,
      'aria-busy': status === 'uploading' || undefined,
      title: item.uploadError || item.name,
    },
    h('span', { className: 'dsb-attach-icon', 'aria-hidden': true }, h(FileIcon)),
    h('span', { className: 'dsb-attach-text' },
      h('span', { className: 'dsb-attach-name' }, item.name),
      meta ? h('span', { className: 'dsb-attach-meta' }, meta) : null),
    status === 'error' ? h('button', {
      type: 'button',
      className: 'dsb-attach-retry-btn',
      'aria-label': t('Retry upload'),
      onClick: () => onRetry?.(item.id),
    }, t('Retry')) : null,
    h('button', {
      type: 'button',
      className: 'dsb-attach-x',
      'aria-label': t('Remove {name}', { name: item.name }),
      title: t('Remove'),
      onClick: () => onRemove(item.id),
    }, h(CloseIcon)),
    status === 'uploading' ? h('span', { className: 'dsb-attach-prog', role: 'progressbar', 'aria-valuenow': progress, 'aria-valuemin': 0, 'aria-valuemax': 100 },
      h('span', { className: 'dsb-attach-prog-bar', style: { width: `${progress}%` } })) : null)
  }))
}

// The composer's "+" menu for DSH Agent sessions (in Bot & group chats, ComposerPlus owns
// the seat). Shares the exact .bt-plus trigger, spring rotation, and portal menu chrome.
export function AgentComposerPlus({ disabled, fileInput, actions }) {
  const [open, setOpen] = useState(false)
  const [shown, leaving] = useLinger(open, 120)
  const buttonRef = useRef(null)
  const menuRef = useRef(null)
  const tick = useViewport()

  useEffect(() => {
    if (!open) return undefined
    const onDown = (event) => {
      if (![buttonRef.current, menuRef.current].some(node => node?.contains?.(event.target))) setOpen(false)
    }
    const onKey = (event) => {
      if (stepMenuFocus(menuRef.current, event, buttonRef.current)) return
      if (event.key === 'Escape') {
        event.stopPropagation()
        setOpen(false)
      }
    }
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open])

  const place = useMemo(() => {
    if (!shown || !buttonRef.current?.getBoundingClientRect) return null
    const rect = buttonRef.current.getBoundingClientRect()
    const cardTop = buttonRef.current.closest?.('[data-bt-composer]')?.getBoundingClientRect?.().top
    const anchorTop = Number.isFinite(cardTop) ? Math.min(rect.top, cardTop) : rect.top
    return { left: rect.left, bottom: viewBottom() - anchorTop + 8 }
  }, [shown, open, tick])

  const canAttach = !disabled
  const canFiles = typeof actions?.openFiles === 'function'
  const canTerminal = !disabled && actions?.canOpenTerminal?.() === true && typeof actions?.newTerminal === 'function'
  const hasAny = canAttach || canFiles || canTerminal

  const attach = () => {
    setOpen(false)
    fileInput?.current?.click?.()
  }
  const openFiles = () => {
    setOpen(false)
    actions.openFiles()
  }
  const openTerminal = () => {
    setOpen(false)
    actions.newTerminal()
  }

  return h(Fragment, null,
    h('button', {
      ref: buttonRef,
      type: 'button',
      className: 'bt-plus',
      disabled: !hasAny,
      'aria-label': t('Add'),
      title: t('Add'),
      'aria-haspopup': 'menu',
      'aria-expanded': Boolean(open),
      onMouseDown: keepComposerFocus,
      onClick: () => { if (hasAny) setOpen(value => !value) },
    }, h(PlusIcon)),
    shown ? createPortal(h('div', {
      ref: menuRef,
      className: 'bt-menu bt-menu-up bt-plus-menu',
      role: 'menu',
      'aria-label': t('Add'),
      style: place ?? {},
      'data-leaving': leaving || undefined,
    },
    canAttach ? h('button', { type: 'button', role: 'menuitem', onClick: attach }, h(PaperclipIcon), h('span', { className: 'bt-menu-label' }, t('Add files'))) : null,
    canFiles ? h('button', { type: 'button', role: 'menuitem', onClick: openFiles }, h(FolderIcon), h('span', { className: 'bt-menu-label' }, t('Files'))) : null,
    canTerminal ? h('button', { type: 'button', role: 'menuitem', onClick: openTerminal }, h(TerminalIcon), h('span', { className: 'bt-menu-label' }, t('Terminal'))) : null), document.body) : null)
}
