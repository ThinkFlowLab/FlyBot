import { createElement as h, useEffect, useRef, useState } from 'react'
import { t } from './i18n.js'
import { CheckIcon, CopyIcon, PencilIcon, QuoteIcon } from './icons.js'
import { reducedMotion, SPRING_TAP } from './motion.js'
import { sendDraft } from './send-request.js'

export const quoteMarkdown = text => text.replace(/\r\n?/gu, '\n').split('\n').map(line => `> ${line}`).join('\n')
export const annotatedMessage = (text, annotation) => [quoteMarkdown(text), annotation.trim()].filter(Boolean).join('\n\n')
export const annotationKey = event => event.key === 'Enter'
  && !event.shiftKey
  && !event.isComposing
  && !event.nativeEvent?.isComposing
  && event.keyCode !== 229
  ? event.ctrlKey || event.metaKey ? 'send' : 'add'
  : null

export function composeQuotedMessage(quotes, text = '') {
  const parts = []
  for (const item of Array.isArray(quotes) ? quotes : []) {
    const excerpt = typeof item?.quote === 'string' ? item.quote.trim() : ''
    if (excerpt === '') continue
    const note = typeof item?.note === 'string' ? item.note : ''
    parts.push(annotatedMessage(excerpt, note))
  }
  const body = typeof text === 'string' ? text.trim() : ''
  if (body !== '') parts.push(body)
  return parts.join('\n\n')
}

export function quotePreviewText(text, maxChars = 72) {
  const compact = String(text ?? '').replace(/\s+/gu, ' ').trim()
  if (compact.length <= maxChars) return compact
  return `${compact.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

export function insertAnnotation(inputActions, text, annotation) {
  const note = annotation.trim()
  if (typeof inputActions.insertAnnotation === 'function') return inputActions.insertAnnotation(text, note)
  if (!inputActions.insertQuote(text)) return false
  return note === '' || inputActions.insertText(`\n\n${note}\n\n`, inputActions.captureInsertion())
}

async function copyFallback(text) {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    await navigator.clipboard.writeText(text)
    return true
  }
  return false
}

// The host's quote interaction owns admission. This renderer keeps the host's
// selection flow intact with Copy, Quote, and Annotate pills on team chats, and
// opens the annotation editor only when the user chooses Annotate.
export function TextSelectionAction({
  sessionId,
  dismiss,
  readText,
  readCopyText,
  clearSelection,
  inputActions,
  useSession,
  useRoster,
  actions,
  t: hostT,
  onCopy,
  canQuote = true,
}) {
  const sessionEnabled = useSession(state => !state.removed && (state.subagent === null || state.subagent.address.mode === 'continuable' && state.subagent.parentAvailable === true))
  const team = useRoster(state => state.byId[sessionId] !== undefined || state.roomsById[sessionId] !== undefined)
  const allowQuote = Boolean(canQuote && sessionEnabled)
  const allowAnnotate = Boolean(allowQuote && team)
  const [editing, setEditing] = useState(false)
  const [excerpt, setExcerpt] = useState(null)
  const [annotation, setAnnotation] = useState('')
  const [sending, setSending] = useState(false)
  const [closing, setClosing] = useState(false)
  const [copied, setCopied] = useState(false)
  const field = useRef(null)
  const pending = useRef(false)
  const pendingSend = useRef(null)
  const closeTimer = useRef(null)
  const mountedRef = useRef(true)
  useEffect(() => { if (!sessionEnabled && !onCopy) dismiss() }, [sessionEnabled, onCopy, dismiss])
  useEffect(() => {
    if (!allowAnnotate || !editing) return
    field.current?.focus()
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('resize'))
  }, [allowAnnotate, editing])
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearTimeout(closeTimer.current)
    }
  }, [])
  if (!sessionEnabled && !onCopy) return null

  // Selection and navigation changes belong to the host. Explicit closes linger
  // here so this card can play its exit before releasing the same host surface.
  const finish = () => {
    setClosing(true)
    clearTimeout(closeTimer.current)
    closeTimer.current = setTimeout(dismiss, reducedMotion() ? 0 : 160)
  }
  const close = () => { clearSelection(); finish() }
  const closeNative = () => {
    clearTimeout(closeTimer.current)
    clearSelection()
    dismiss()
  }
  const quoteText = () => excerpt ?? readText()
  const copyOnly = async () => {
    const text = typeof readCopyText === 'function' ? readCopyText() : readText()
    if (text === null || text === '') { dismiss(); return }
    try {
      const ok = typeof onCopy === 'function' ? await onCopy(text) : await copyFallback(text)
      if (!mountedRef.current || ok === false) return
      setCopied(true)
      clearTimeout(closeTimer.current)
      closeTimer.current = setTimeout(() => {
        if (!mountedRef.current) return
        clearSelection()
        dismiss()
      }, reducedMotion() ? 0 : 420)
    } catch {
      /* clipboard errors stay non-fatal */
    }
  }
  const quoteOnly = () => {
    clearTimeout(closeTimer.current)
    const text = readText()
    if (text === null) { dismiss(); return }
    if (inputActions.insertQuote(text)) closeNative()
  }
  const startAnnotate = () => {
    clearTimeout(closeTimer.current)
    const text = readText()
    if (text === null) { dismiss(); return }
    setCopied(false)
    setExcerpt(text)
    setEditing(true)
  }
  const add = () => {
    const text = quoteText()
    if (text === null) { close(); return }
    if (closing) return
    // Insertion focuses the composer. Clearing the DOM selection now would remove its caret.
    if (insertAnnotation(inputActions, text, annotation)) finish()
  }
  const send = async () => {
    const text = quoteText()
    if (text === null) { close(); return }
    if (pending.current || closing) return
    pending.current = true
    setSending(true)
    try {
      await sendDraft(actions.send, pendingSend, sessionId, annotatedMessage(text, annotation))
      if (!mountedRef.current) return
      close()
    } catch (error) {
      actions.reportError(error, 'text-annotation')
      if (!mountedRef.current) return
      setSending(false)
      pending.current = false
      field.current?.focus()
    }
  }
  const onKeyDown = event => {
    if (event.key === 'Escape' && !event.isComposing && !event.nativeEvent?.isComposing && event.keyCode !== 229) {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    const action = annotationKey(event)
    if (action === null) return
    event.preventDefault()
    event.stopPropagation()
    if (action === 'add') add()
    else void send()
  }

  if (!editing || !allowAnnotate) {
    return h('div', { className: 'bt-selection-actions', role: 'toolbar', 'aria-label': allowQuote ? t('Quote') : t('Copy') },
      h('button', {
        type: 'button',
        className: 'bt-selection-action bt-selection-copy',
        'aria-label': copied ? t('Copied') : t('Copy'),
        'data-copied': copied || undefined,
        onPointerDown: event => event.preventDefault(),
        onClick: () => { void copyOnly() },
      }, copied ? h(CheckIcon) : h(CopyIcon), h('span', null, copied ? t('Copied') : t('Copy'))),
      allowQuote ? h('button', {
        type: 'button',
        className: 'bt-selection-action bt-selection-quote',
        'aria-label': hostT('quote.add'),
        onPointerDown: event => event.preventDefault(),
        onClick: quoteOnly,
      }, h(QuoteIcon), h('span', null, hostT('quote.add'))) : null,
      allowAnnotate ? h('button', {
        type: 'button',
        className: 'bt-selection-action bt-quote-annotate',
        'aria-label': t('Annotate'),
        onPointerDown: event => event.preventDefault(),
        onClick: startAnnotate,
      }, h(PencilIcon), h('span', null, t('Annotate'))) : null)
  }

  return h('section', {
    className: 'bt-annotation', 'aria-label': t('Annotate quote'), 'data-leaving': closing || undefined,
    onPointerDown: event => event.stopPropagation(),
    onKeyDown: (event) => { if (event.key === 'Escape' && !event.nativeEvent?.isComposing && event.keyCode !== 229) { event.preventDefault(); event.stopPropagation(); close() } },
  },
    h('blockquote', { className: 'bt-annotation-quote' },
      h('span', { className: 'bt-annotation-mark', 'aria-hidden': true }, '“'),
      h('span', { className: 'bt-annotation-quote-text' }, quoteText())),
    h('textarea', {
      id: 'bt-annotation-field', ref: field, value: annotation, rows: 2,
      placeholder: t('Add an annotation…'), 'aria-label': t('Annotation'),
      disabled: sending || closing, onChange: event => setAnnotation(event.target.value), onKeyDown,
    }),
    h('div', { className: 'bt-annotation-actions' },
      h('button', { type: 'button', className: 'bt-annotation-add', disabled: sending || closing, onClick: add, title: t('Add quote and annotation to the composer · Enter') }, t('Add')),
      h('button', { type: 'button', className: 'bt-annotation-send', disabled: sending || closing, onClick: () => void send(), title: (() => { const label = t('Send quote and annotation · Ctrl+Enter'); return typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '') ? label.replace('Ctrl+Enter', '⌘↵') : label })() }, sending ? t('Sending…') : t('Send'))))
}

export const ANNOTATION_CSS = `
.bt-selection-actions{display:inline-flex;align-items:stretch;overflow:hidden;border-radius:10px;background:var(--dsw-alias-button-floating-fill,var(--bt-card));border:.5px solid var(--bt-line-2);box-shadow:var(--dsw-elevation-panel,var(--bt-glass-shadow));animation:bt-annotation-in ${SPRING_TAP.duration}ms ${SPRING_TAP.easing},bt-annotation-veil .12s ease-out}
.bt-selection-action{display:inline-flex;align-items:center;gap:5px;height:32px;border:0;border-radius:0;margin:0;padding:0 11px;background:transparent;color:var(--dsw-alias-label-primary,var(--bt-ink));font:500 12.5px/18px var(--bt-font);cursor:pointer;white-space:nowrap;touch-action:manipulation;transition:background-color .12s ease,color .12s ease}
.bt-selection-action svg{width:13.5px;height:13.5px;flex:none;color:var(--bt-ink-2);transition:color .12s ease}
.bt-selection-action:hover svg,.bt-selection-action:focus-visible svg{color:var(--bt-ink)}
.bt-selection-action.bt-selection-quote svg{color:var(--bt-accent)}
.bt-selection-action[data-copied]{color:var(--bt-green)}
.bt-selection-action[data-copied] svg{color:var(--bt-green)}
.bt-selection-action:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-selection-action+.bt-selection-action{border-left:.5px solid var(--bt-line)}
.bt-selection-action:focus-visible,.bt-selection-action:hover{background:var(--dsw-alias-button-floating-hover,var(--bt-hover))}
.bt-annotation{display:flex;flex-direction:column;gap:8px;width:min(368px,calc(100vw - 32px));box-sizing:border-box;padding:10px 12px 12px;background:var(--bt-card);border:.5px solid var(--bt-line-2);border-radius:12px;box-shadow:var(--bt-dialog-shadow,var(--bt-glass-shadow));color:var(--bt-ink);font:13px/18px var(--bt-font);animation:bt-annotation-in ${SPRING_TAP.duration}ms ${SPRING_TAP.easing},bt-annotation-veil .14s ease-out}
.bt-annotation[data-leaving]{animation:bt-annotation-out .16s cubic-bezier(.22,1,.36,1) forwards;pointer-events:none}
.bt-annotation-quote{margin:0;padding:7px 10px;display:flex;align-items:flex-start;gap:6px;border-radius:8px;background:color-mix(in srgb,var(--bt-accent) 9%,transparent);border:.5px solid color-mix(in srgb,var(--bt-accent) 18%,transparent);color:color-mix(in srgb,var(--bt-accent) 62%,var(--bt-ink));font:12.5px/18px var(--bt-font);max-height:88px;overflow:auto}
body[data-ds-dark-theme] .bt-annotation-quote{background:color-mix(in srgb,var(--bt-accent) 16%,transparent);border-color:color-mix(in srgb,var(--bt-accent) 26%,transparent);color:color-mix(in srgb,var(--bt-accent) 34%,var(--bt-ink))}
.bt-annotation-mark{flex:none;font:700 17px/16px Georgia,"Times New Roman",serif;color:var(--bt-accent);margin-top:2px;user-select:none}
.bt-annotation-quote-text{min-width:0;white-space:pre-wrap;overflow-wrap:anywhere}
.bt-annotation textarea{display:block;resize:vertical;width:100%;min-height:68px;max-height:160px;box-sizing:border-box;padding:8px 10px;border:1px solid var(--bt-line);border-radius:10px;outline:none;background:var(--bt-main);color:var(--bt-ink);font:13.5px/20px var(--bt-font);transition:border-color .12s ease,box-shadow .12s ease}
.bt-annotation textarea:focus{border-color:var(--bt-accent);box-shadow:0 0 0 2px var(--bt-accent-soft)}
.bt-annotation textarea::placeholder{color:var(--bt-ink-3)}
.bt-annotation-actions{display:flex;justify-content:flex-end;gap:6px}
.bt-annotation-actions button{height:28px;border:.5px solid var(--bt-line-2);border-radius:999px;padding:0 12px;background:var(--bt-main);color:var(--bt-ink);font:500 12px/16px var(--bt-font);cursor:pointer;touch-action:manipulation;transition:background-color .12s ease,filter .12s ease}
.bt-annotation-actions button:hover{background:var(--bt-hover)}
.bt-annotation-actions button:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-annotation-actions .bt-annotation-send{background:var(--bt-accent);border-color:var(--bt-accent);color:var(--bt-accent-ink)}
.bt-annotation-actions .bt-annotation-send:hover{filter:brightness(1.06)}
.bt-annotation-actions button:disabled{opacity:.55;cursor:default}
@keyframes bt-annotation-in{from{transform:translateY(3px) scale(.98)}to{transform:none}}
@keyframes bt-annotation-veil{from{opacity:0}to{opacity:1}}
@keyframes bt-annotation-out{from{opacity:1;transform:none}to{opacity:0;transform:translateY(2px) scale(.98)}}
@media (prefers-reduced-motion:reduce){.bt-selection-actions,.bt-annotation,.bt-annotation[data-leaving]{animation:none}}
`
