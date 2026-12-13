// Declarative block primitives for DeepView cards:
//   - DeepViewOptions + keyLetter / useOptionKeys / useOptionKeyCount
//   - DeepViewFields + MaskedInput
//   - DeepViewCode + clipLongText
//   - DeepViewDiff
//   - DeepViewActions + useCardAction
//   - DeepViewFileRows
//
// Zero business terms, zero imports of business modules or `deep-view`.
import { createElement as h, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { isImeComposing } from '../enter-key.js'
import { hostText, t } from '../i18n.js'
import { CheckIcon } from '../icons.js'
import { Segmented } from './controls.js'
export { DeepViewActions, DeepViewCode, DeepViewFileRows, clipLongText } from './deep-view.js'

// -------------------------------------------------------------------------
// Option letter shortcuts: bare letters A/B/C… answer a card only while it is
// the sole open card registered here, preventing multiple visible cards from
// racing for the same key.

export const keyLetter = index => String.fromCharCode(65 + index)

const isTypingTarget = (node) => {
  if (!node || typeof node !== 'object') return false
  if (node.isContentEditable === true) return true
  const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : ''
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

const keyCards = (() => {
  let count = 0
  const listeners = new Set()
  return {
    subscribe: fn => (listeners.add(fn), () => listeners.delete(fn)),
    getSnapshot: () => count,
    set: (change) => {
      count = change(count)
      for (const fn of listeners) fn()
    },
  }
})()

export function useOptionKeyCount() {
  return useSyncExternalStore(keyCards.subscribe, keyCards.getSnapshot, keyCards.getSnapshot)
}

export function useOptionKeys(count, onPick, ownRef) {
  const pick = useRef(onPick)
  pick.current = onPick
  const listening = useSyncExternalStore(keyCards.subscribe, keyCards.getSnapshot, keyCards.getSnapshot)
  useEffect(() => {
    if (count === 0 || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
    keyCards.set(value => value + 1)
    const onKey = (event) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.key?.length !== 1) return
      if (isTypingTarget(event.target) || isTypingTarget(document.activeElement)) return
      if (typeof document.querySelector === 'function' && document.querySelector('[role="dialog"], [aria-modal="true"]') !== null) return
      if (keyCards.getSnapshot() !== 1) return
      const index = event.key.toUpperCase().charCodeAt(0) - 65
      if (index >= 0 && index < count) {
        event.preventDefault()
        pick.current?.(index)
      } else if (index === count && ownRef?.current && typeof ownRef.current.focus === 'function') {
        event.preventDefault()
        ownRef.current.focus()
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      keyCards.set(value => value - 1)
    }
  }, [count, ownRef])
  return count > 0 && listening <= 1
}

// -------------------------------------------------------------------------
// DeepViewOptions: flat or grouped option list with optional letter keys,
// multi-select state, recommended tag, and own-answer row.

export function DeepViewOptions({
  options = [],
  groups = null,
  multi = false,
  selectable = false,
  picked = [],
  onPick,
  busy = false,
  keys = true,
  ownAnswer = null,
  recommended = null,
  recommendedLabel = '',
  trailingRow = null,
  footer = null,
  role = 'group',
  ariaLabel = undefined,
  className = '',
  listClassName = '',
}) {
  const fallbackOwnRef = useRef(null)
  const ownRef = ownAnswer?.ref ?? fallbackOwnRef
  const grouped = Array.isArray(groups)
  const flatOptions = useMemo(() => {
    if (!grouped) return Array.isArray(options) ? options : []
    const out = []
    for (const group of groups) {
      for (const opt of group?.options ?? []) out.push(opt)
    }
    return out
  }, [grouped, groups, options])

  const keyCount = keys && !busy ? flatOptions.length : 0
  const liveHints = useOptionKeys(
    keyCount,
    (idx) => {
      const opt = flatOptions[idx]
      if (!opt || opt.disabled || opt.busy) return
      onPick?.(opt.value ?? opt.label, opt)
    },
    ownRef,
  )
  // Keep keycap badges visible while a submission is in flight so option labels don't
  // jump for a frame; the shortcuts themselves are unregistered while busy (keyCount 0).
  const prevHintsRef = useRef(false)
  if (!busy) prevHintsRef.current = liveHints
  const hints = busy ? prevHintsRef.current : liveHints
  const ownLetter = flatOptions.length > 0 ? keyLetter(flatOptions.length) : undefined
  const showPressed = multi || selectable
  const ownMode = ownAnswer
    ? (ownAnswer.row ?? (flatOptions.length > 0 ? 'row' : 'bare'))
    : null

  const renderOption = (option, optionIndex) => {
    const val = option.value ?? option.label
    const selected = showPressed && picked.includes(val)
    const recInfo = typeof recommended === 'function' ? recommended(option) : null
    const isRecommended = option.recommended === true || recInfo === true || recInfo?.recommended === true
    const displayLabel = typeof recInfo === 'object' && recInfo !== null && typeof recInfo.label === 'string'
      ? recInfo.label
      : option.label
    const disabled = Boolean(busy || option.disabled)
    const letter = hints ? keyLetter(optionIndex) : null
    return h('button', {
      key: option.key ?? `${String(val)}:${optionIndex}`,
      type: 'button',
      className: option.className ? `bt-q-opt ${option.className}` : 'bt-q-opt',
      disabled,
      title: option.title,
      'aria-label': option.ariaLabel,
      'aria-busy': option.busy || undefined,
      'aria-pressed': showPressed ? selected : undefined,
      // The badge stays while busy, but the shortcut is unregistered meanwhile, so it must not be announced.
      'aria-keyshortcuts': letter && liveHints ? letter.toLowerCase() : undefined,
      onClick: () => { if (!disabled) onPick?.(val, option) },
    },
    letter ? h('span', { className: 'bt-key', 'aria-hidden': true }, letter) : null,
    option.icon ? h('span', { className: 'bt-q-opt-ico', 'aria-hidden': true }, option.icon) : null,
    h('span', { className: 'bt-q-body' },
      isRecommended
        ? h('span', { className: 'bt-q-label bt-q-opt-head' },
            h('span', null, displayLabel),
            h('span', { className: 'bt-q-rec' }, recommendedLabel || t('Recommended')))
        : h('span', { className: 'bt-q-label' }, displayLabel),
      option.description ? h('span', { className: 'bt-q-desc' }, option.description) : null),
    option.trailing ?? null,
    selected ? h('span', { className: 'bt-q-check', title: t('Selected') }, h(CheckIcon)) : null)
  }

  let optionCursor = 0
  const listContent = grouped
    ? groups.map((group, groupIndex) => h('div', {
        key: group.key ?? `${group.label}:${groupIndex}`,
        className: 'bt-q-group',
        role: 'group',
        'aria-label': group.label,
      },
      group.label ? h('div', { className: 'bt-q-group-label', 'aria-hidden': true }, group.label) : null,
      (group.options ?? []).map(opt => renderOption(opt, optionCursor++))))
    : flatOptions.map(opt => renderOption(opt, optionCursor++))

  const ownInput = ownAnswer
    ? h('textarea', {
        ref: ownRef,
        rows: 1,
        value: ownAnswer.value ?? '',
        readOnly: Boolean(busy || ownAnswer.readOnly),
        disabled: Boolean(ownAnswer.disabled),
        autoComplete: 'off',
        spellCheck: false,
        className: 'bt-q-input',
        'aria-label': ownAnswer.label ?? t('Your own answer'),
        placeholder: ownAnswer.placeholder ?? t('Type your own answer'),
        'aria-keyshortcuts': ownMode === 'row' && liveHints && ownLetter ? ownLetter.toLowerCase() : undefined,
        onChange: (event) => {
          if (busy || ownAnswer.readOnly || ownAnswer.disabled) return
          ownAnswer.onChange?.(event.target.value)
        },
        onKeyDown: (event) => {
          if (event.key !== 'Enter' || event.shiftKey || isImeComposing(event)) return
          const enterToSend = ownAnswer.enterToSend !== false
          const modEnter = event.metaKey || event.ctrlKey
          if (!enterToSend && !(ownAnswer.allowModEnter && modEnter)) return
          event.preventDefault()
          ownAnswer.onSubmit?.()
        },
      })
    : null

  const ownFilled = String(ownAnswer?.value ?? '').trim() !== ''
  const ownRowInsideList = ownInput && (ownMode === 'row' || ownMode === 'bare')
    ? h('label', {
        key: 'own',
        className: ownMode === 'row' && flatOptions.length > 0 ? 'bt-q-opt bt-q-ownrow' : 'bt-q-ownfree',
        'data-filled': ownFilled ? '' : undefined,
      },
      ownMode === 'row' && flatOptions.length > 0 && hints && ownLetter
        ? h('span', { className: 'bt-key', 'aria-hidden': true }, ownLetter)
        : null,
      h('span', { className: 'bt-q-body' }, ownInput))
    : null

  const hasList = flatOptions.length > 0 || ownRowInsideList !== null || trailingRow !== null
  const listNode = hasList
    ? h('div', {
        className: ['bt-q-list', 'bt-q-list-block', listClassName].filter(Boolean).join(' '),
        role,
        'aria-label': ariaLabel,
      },
      listContent,
      ownRowInsideList,
      trailingRow)
    : null

  const inlineOwnNode = ownInput && ownMode === 'inline'
    ? h('div', { className: 'bt-q-custom' },
        h('label', { className: 'bt-q-field' }, ownInput),
        !multi && ownAnswer.canSubmit
          ? h('button', { type: 'submit', className: 'bt-q-submit', disabled: busy }, ownAnswer.submitLabel ?? t('Submit'))
          : null)
    : null

  if (!className && !inlineOwnNode && !footer) return listNode
  return h('div', { className: ['bt-q-options', className].filter(Boolean).join(' ') },
    listNode,
    inlineOwnNode,
    footer)
}

// -------------------------------------------------------------------------
// MaskedInput + DeepViewFields: secret/text/segmented/custom inputs with
// password-manager resistance (`-webkit-text-security` + ignore attributes).

const MIN_MULTI_HEIGHT = 20
const MAX_MULTI_HEIGHT = 160
const MASK_BY_CSS = typeof CSS !== 'undefined'
  && typeof CSS.supports === 'function'
  && CSS.supports('-webkit-text-security', 'disc')

export function MaskedInput({ value, onChange, onEnter, label, placeholder, autoFocus = false, disabled = false, multiline = false }) {
  const ref = useRef(null)
  const fit = () => {
    const el = ref.current
    if (!multiline || !el || typeof el.scrollHeight !== 'number') return
    const scrollTop = el.scrollTop
    const parent = el.parentElement?.style && typeof el.parentElement.offsetHeight === 'number' ? el.parentElement : null
    const prevMinHeight = parent ? parent.style.minHeight : ''
    if (parent && parent.offsetHeight > 0) parent.style.minHeight = `${parent.offsetHeight}px`
    el.style.overflowY = 'hidden'
    el.style.height = '0px'
    const next = Math.min(Math.max(el.scrollHeight, MIN_MULTI_HEIGHT), MAX_MULTI_HEIGHT)
    el.style.height = `${next}px`
    el.style.overflowY = el.scrollHeight > MAX_MULTI_HEIGHT ? 'auto' : 'hidden'
    if (parent) parent.style.minHeight = prevMinHeight
    el.scrollTop = scrollTop
  }
  useLayoutEffect(fit, [value, multiline])
  useLayoutEffect(() => {
    const el = ref.current
    if (!multiline || !el || typeof ResizeObserver !== 'function') return undefined
    let lastWidth = el.clientWidth
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === lastWidth) return
      lastWidth = el.clientWidth
      fit()
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [multiline])

  const common = {
    ref,
    className: multiline ? 'bt-secret-input bt-secret-input-multi' : 'bt-secret-input',
    disabled,
    'data-masked': MASK_BY_CSS ? '' : multiline ? 'blur' : undefined,
    value,
    autoFocus,
    autoComplete: multiline || MASK_BY_CSS ? 'off' : 'new-password',
    autoCorrect: 'off',
    autoCapitalize: 'off',
    spellCheck: false,
    'data-1p-ignore': '',
    'data-lpignore': 'true',
    'data-bwignore': '',
    'data-form-type': 'other',
    'aria-label': label,
    placeholder: placeholder ?? label ?? t('Paste or type the key'),
    onChange: event => onChange?.(event.target.value),
    onKeyDown: (event) => {
      if (event.key !== 'Enter' || isImeComposing(event)) return
      if (multiline && !event.metaKey && !event.ctrlKey) return
      event.preventDefault()
      onEnter?.()
    },
  }
  if (multiline) return h('textarea', { ...common, rows: 1 })
  return h('input', { ...common, type: MASK_BY_CSS ? 'text' : 'password' })
}

export function DeepViewFields({ fields = [], busy = false, onSubmit = null, dense = false, className = '' }) {
  const visible = Array.isArray(fields) ? fields.filter(Boolean) : []
  if (visible.length === 0) return null
  return h('div', { className: ['bt-q-fields', dense ? 'bt-q-fields-dense' : '', className].filter(Boolean).join(' ') },
    visible.map((field) => {
      const disabled = Boolean(busy || field.disabled)
      const invalid = typeof field.validate === 'function' ? field.validate(field.value) : null
      let control = null
      if (field.kind === 'custom') {
        control = field.render?.(field) ?? null
      } else if (field.kind === 'segmented') {
        control = h(Segmented, {
          label: field.ariaLabel ?? field.label ?? '',
          value: field.value,
          className: field.controlClassName ?? '',
        }, (field.options ?? []).map(([id, text]) => h('button', {
          key: id,
          type: 'button',
          disabled,
          'aria-pressed': field.value === id,
          onClick: () => { if (!disabled) field.onChange?.(id) },
        }, text)))
      } else if (field.kind === 'secret' || field.kind === 'multiline-secret') {
        const multiline = field.kind === 'multiline-secret'
        control = h('label', {
          className: ['bt-q-field', 'bt-secret-field', multiline ? 'bt-secret-field-multi' : '', field.controlClassName ?? ''].filter(Boolean).join(' '),
        }, h(MaskedInput, {
          value: field.value ?? '',
          onChange: next => field.onChange?.(next),
          onEnter: () => onSubmit?.(),
          label: field.ariaLabel ?? field.label ?? '',
          placeholder: field.placeholder,
          autoFocus: field.autoFocus === true,
          disabled,
          multiline,
        }))
      } else if (field.kind === 'textarea') {
        control = h('textarea', {
          className: ['bt-q-field-textarea', field.controlClassName ?? ''].filter(Boolean).join(' '),
          value: field.value ?? '',
          placeholder: field.placeholder,
          'aria-label': field.ariaLabel ?? field.label,
          autoFocus: field.autoFocus === true,
          disabled,
          readOnly: field.readOnly === true,
          rows: field.rows ?? 3,
          spellCheck: field.spellCheck ?? true,
          onChange: event => field.onChange?.(event.target.value),
          onKeyDown: (event) => {
            if (event.key !== 'Enter' || isImeComposing(event)) return
            if (!event.metaKey && !event.ctrlKey) return
            event.preventDefault()
            onSubmit?.()
          },
        })
      } else {
        control = h('input', {
          type: field.kind === 'email' ? 'email' : 'text',
          className: ['bt-input', field.controlClassName ?? ''].filter(Boolean).join(' '),
          value: field.value ?? '',
          placeholder: field.placeholder,
          'aria-label': field.ariaLabel ?? field.label,
          autoFocus: field.autoFocus === true,
          disabled,
          readOnly: field.readOnly === true,
          autoComplete: 'off',
          spellCheck: false,
          onChange: event => field.onChange?.(event.target.value),
          onKeyDown: (event) => {
            if (event.key !== 'Enter' || isImeComposing(event)) return
            if (!onSubmit) return
            event.preventDefault()
            onSubmit()
          },
        })
      }

      const showHead = Boolean(field.label && field.inlineLabel !== true) || Boolean(field.headerRight)
      return h('div', {
        key: field.id,
        className: ['bt-q-field-row', field.inlineLabel ? 'bt-q-field-row-inline' : '', field.className ?? ''].filter(Boolean).join(' '),
        'data-field-id': field.id,
      },
      showHead
        ? h('div', { className: 'bt-q-field-bar' },
            field.label && field.inlineLabel !== true ? h('span', { className: 'bt-q-field-label' }, field.label) : null,
            field.headerRight ?? null)
        : null,
      field.inlineLabel && field.label
        ? h('div', { className: 'bt-q-field-inline' },
            h('span', { className: 'bt-q-field-inline-label' }, field.label),
            control)
        : control,
      invalid ? h('div', { className: 'bt-q-field-err', role: 'alert' }, invalid) : null,
      field.note ?? null)
    }))
}

// -------------------------------------------------------------------------
// DeepViewDiff: unified file diff block (freezes `.bt-learning-file*` DOM).

const DIFF_SIGNS = { added: '+', removed: '\u2212', same: '' }

function DiffFileBox({ name, path, state, blocks, why, collapseRows = 8 }) {
  const [open, setOpen] = useState(false)
  const list = Array.isArray(blocks) ? blocks : []
  const all = list.flat()
  const added = all.filter(row => row.kind === 'added').length
  const removed = all.filter(row => row.kind === 'removed').length
  const folds = all.length > collapseRows
  const shut = folds && !open
  const reasons = Array.isArray(why) ? why.filter(Boolean) : (why ? [why] : [])
  return h(Fragment, null,
    h('div', { className: 'bt-learning-file' },
      h('div', { className: 'bt-learning-filehead' },
        h('span', { className: 'bt-learning-name' }, name),
        path ? h('span', { className: 'bt-learning-path' }, path) : null,
        h('span', { className: 'bt-learning-spacer' }),
        added > 0 ? h('span', { className: 'bt-learning-plus' }, `+${added}`) : null,
        removed > 0 ? h('span', { className: 'bt-learning-minus' }, `\u2212${removed}`) : null,
        state ? h('span', { className: `bt-learning-state bt-learning-state-${String(state).toLowerCase()}` }, t(state)) : null),
      h('div', { className: shut ? 'bt-learning-code bt-learning-shut' : 'bt-learning-code' },
        list.map((rows, blockIndex) => [
          blockIndex > 0 ? h('div', { className: 'bt-learning-gap', key: `gap-${blockIndex}` }) : null,
          ...rows.map((row, rowIndex) => h('div', { className: `bt-learning-row bt-learning-${row.kind}`, key: `${blockIndex}-${rowIndex}` },
            h('span', { className: 'bt-learning-num', 'aria-hidden': true }, row.number ?? ''),
            h('span', { className: 'bt-learning-sign', 'aria-hidden': true }, DIFF_SIGNS[row.kind] ?? ''),
            h('span', { className: 'bt-learning-text' }, row.line || '\u00a0'))),
        ])),
      folds ? h('div', { className: shut ? 'bt-learning-morebar bt-learning-morebar-shut' : 'bt-learning-morebar' },
        h('button', { type: 'button', className: 'bt-learning-more', 'aria-expanded': open, onClick: () => setOpen(!open) },
          t(open ? 'Show less' : 'Show all {count} lines', { count: all.length }))) : null),
    reasons.map((note, idx) => h('p', { className: 'bt-learning-why', key: `why-${idx}` }, note)))
}

export function DeepViewDiff({ files = null, rows = null, name = '', path = '', state = '', why = null, collapseRows = 8 }) {
  const entries = Array.isArray(files)
    ? files
    : Array.isArray(rows)
      ? [{ name, path, state, blocks: [rows], why }]
      : []
  if (entries.length === 0) return null
  return h(Fragment, null, entries.map((file, idx) => h(DiffFileBox, {
    key: file.key ?? `${file.name ?? ''}:${file.path ?? ''}:${idx}`,
    name: file.name ?? '',
    path: file.path ?? '',
    state: file.state ?? '',
    blocks: file.blocks ?? (Array.isArray(file.rows) ? [file.rows] : []),
    why: file.why,
    collapseRows,
  })))
}

/**
 * Async action lock for request cards: one in-flight call at a time, sets `busy`,
 * captures host errors into `error`, and avoids stale setState after unmount.
 */
export function useCardAction(send, {
  readOnly = false,
  formatError = hostText,
  keepBusyOnSuccess = false,
  initialError = '',
  onSuccess = null,
  onError = null,
} = {}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(initialError)
  const busyRef = useRef(false)
  const mountedRef = useRef(true)
  const sendRef = useRef(send)
  const onSuccessRef = useRef(onSuccess)
  const onErrorRef = useRef(onError)
  sendRef.current = send
  onSuccessRef.current = onSuccess
  onErrorRef.current = onError
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const run = useCallback(async (...args) => {
    if (busyRef.current || readOnly || typeof sendRef.current !== 'function') return undefined
    busyRef.current = true
    setBusy(true)
    setError('')
    try {
      const value = await sendRef.current(...args)
      onSuccessRef.current?.(value, ...args)
      if (!keepBusyOnSuccess) {
        busyRef.current = false
        if (mountedRef.current) setBusy(false)
      }
      return value
    } catch (failure) {
      busyRef.current = false
      onErrorRef.current?.(failure, ...args)
      if (mountedRef.current) {
        setError(formatError(failure?.message ?? String(failure)))
        setBusy(false)
      }
      return undefined
    }
  }, [readOnly, formatError, keepBusyOnSuccess])
  return { busy, error, setError, run }
}

export const DEEP_VIEW_BLOCKS_CSS = `
.bt-q-options{display:flex;flex-direction:column;gap:8px;min-width:0}
.bt-q-list{display:flex;flex-direction:column;gap:2px;min-width:0;box-sizing:border-box;margin:0 -8px}
.bt-q>.bt-q-head:has(+.bt-q-list),.bt-q>.bt-q-head:has(+.bt-q-options){padding-bottom:10px;border-bottom:1px solid var(--bt-q-rule)}
.bt-q.bt-q-settled>.bt-q-head:not(.bt-q-fold):has(+.bt-q-list){padding-bottom:0;border-bottom:0}
.bt-q-group{display:flex;flex-direction:column;gap:2px;min-width:0}
.bt-q-group+.bt-q-group{margin-top:6px}
.bt-q-group-label{padding:4px 8px 2px;font-size:11.5px;line-height:16px;font-weight:600;color:var(--bt-ink-3);overflow-wrap:anywhere}
.bt-q-opt{position:relative;display:flex;align-items:flex-start;gap:12px;width:100%;min-width:0;box-sizing:border-box;margin:0;border:0;border-radius:12px;background:transparent;padding:9px 8px;font:inherit;color:var(--bt-ink);text-align:start;cursor:pointer;transition:background-color .12s ease}
.bt-q-opt+.bt-q-opt::before{content:"";position:absolute;left:8px;right:8px;top:-1px;height:1px;background:var(--bt-q-rule-2);transition:opacity .12s ease;pointer-events:none}
.bt-q-opt:has(.bt-key)+.bt-q-opt::before{left:calc(var(--bt-key,24px) + 20px)}
button.bt-q-opt:hover::before,button.bt-q-opt:hover+.bt-q-opt::before,.bt-q-opt[aria-pressed=true]::before,.bt-q-opt[aria-pressed=true]+.bt-q-opt::before{opacity:0}
button.bt-q-opt:hover:not(:disabled){background:var(--bt-hover)}
button.bt-q-opt:active:not(:disabled){background:var(--bt-active)}
button.bt-q-opt:disabled{cursor:default}
button.bt-q-opt:disabled:not([aria-busy]){opacity:.5}
.bt-q-opt:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-q-opt[aria-pressed=true]{background:var(--bt-active)}
.bt-q :is(button.bt-q-opt:hover,.bt-q-opt[aria-pressed=true]) .bt-key{background:var(--bt-card);color:var(--bt-ink)}
.bt-key{flex:none;box-sizing:border-box;width:var(--bt-key,24px);height:var(--bt-key,24px);border-radius:8px;background:var(--bt-hover);color:var(--bt-ink-2);font-size:12px;line-height:var(--bt-key,24px);font-weight:500;text-align:center;font-variant-numeric:tabular-nums;transition:background-color .12s ease,color .12s ease}
.bt-q-opt-ico{flex:none;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;color:var(--bt-ink-2)}
.bt-q-body{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:1px;padding-top:2px}
.bt-q-opt:has(.bt-q-desc){--bt-key:34px}
.bt-q-opt:has(.bt-q-desc) .bt-key{margin-top:2px;border-radius:10px;font-size:13px}
.bt-q-opt:has(.bt-q-desc) .bt-q-body{padding-top:0}
.bt-q-label{font-size:14px;line-height:20px;font-weight:500;white-space:normal;overflow-wrap:anywhere}
.bt-q-opt-head{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.bt-q-rec{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:999px;background:color-mix(in srgb,var(--bt-accent) 12%,transparent);color:var(--bt-accent);font-size:11px;line-height:16px;font-weight:500}
.bt-q-desc{font-size:12px;line-height:17px;color:var(--bt-ink-2);overflow-wrap:anywhere}
.bt-q-ownrow{cursor:text}
.bt-q-ownrow:focus-within .bt-key,.bt-q-ownrow[data-filled] .bt-key{background:var(--bt-user);color:var(--bt-user-ink)}
.bt-q-ownrow .bt-q-input{color:var(--bt-ink)}
.bt-q-ownfree{display:flex;padding:8px 10px;margin:4px 8px 2px;border-radius:10px;border:.5px solid var(--bt-line-2);background:var(--bt-main);cursor:text}
.bt-q-ownfree:focus-within{border-color:var(--bt-accent)}
.bt-q-settled .bt-key{opacity:.4}
.bt-q-settled .bt-q-label{color:color-mix(in srgb,var(--bt-ink) 45%,transparent)}
.bt-q-answered .bt-key{opacity:1;background:var(--bt-accent);color:var(--bt-accent-ink)}
.bt-q-answered .bt-q-label{color:var(--bt-ink)}
.bt-q-answered .bt-q-opt+.bt-q-opt::before{display:none}
.bt-q-settled .bt-q-opt{padding:4px 8px}
.bt-q-full-list .bt-q-opt{padding:6px 8px;cursor:default}
.bt-q-full-list .bt-q-opt:not([data-chosen]) .bt-key{opacity:1;background:var(--bt-hover);color:var(--bt-ink-2)}
.bt-q-full-list .bt-q-opt:not([data-chosen]) .bt-q-label{color:var(--bt-ink-2)}
.bt-q-full-list .bt-q-opt[data-chosen] .bt-key{opacity:1;background:var(--bt-accent);color:var(--bt-accent-ink)}
.bt-q-full-list .bt-q-opt[data-chosen] .bt-q-label{color:var(--bt-ink)}
.bt-q-custom{display:flex;align-items:flex-start;gap:8px;width:100%;min-width:0}
.bt-q-field{flex:1 1 0;min-width:0;display:flex;box-sizing:border-box;min-height:32px;padding:5px 11px;border-radius:8px;border:.5px solid var(--bt-line-2);background:none;cursor:text;transition:border-color .12s ease}
.bt-q-field:focus-within{border-color:color-mix(in srgb,var(--bt-ink) 30%,transparent)}
.bt-q-input{flex:1;width:100%;min-width:0;max-height:120px;margin:0;padding:0;border:0;outline:none;background:transparent;color:var(--bt-ink);font:inherit;font-size:14px;line-height:20px;resize:none;overflow-y:hidden;white-space:pre-wrap;overflow-wrap:anywhere}
.bt-q-input:not(:placeholder-shown){field-sizing:content}
.bt-q-input::placeholder{color:var(--bt-ink-3)}
.bt-q-fields{display:flex;flex-direction:column;gap:8px;min-width:0}
.bt-q-fields-dense{gap:6px}
.bt-q-field-row{display:flex;flex-direction:column;gap:4px;min-width:0}
.bt-q-field-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.bt-q-field-label{font-size:12px;line-height:16px;font-weight:500;color:var(--bt-ink-2)}
.bt-q-field-inline{display:flex;align-items:center;gap:8px;min-width:0}
.bt-q-field-inline-label{flex:none;min-width:44px;font-size:12.5px;line-height:18px;color:var(--bt-ink-2)}
.bt-q-field-inline>*:last-child{flex:1 1 auto;min-width:0}
.bt-q-field-textarea{width:100%;min-height:66px;max-height:240px;padding:8px 10px;border:.5px solid var(--bt-line-2);border-radius:8px;background:var(--bt-main);color:var(--bt-ink);font:inherit;font-size:13.5px;line-height:20px;resize:vertical;box-sizing:border-box;outline:none}
.bt-q-field-textarea:focus{border-color:var(--bt-accent)}
.bt-q-field-err{font-size:12px;line-height:16px;color:var(--bt-danger)}
.bt-q-foot-split{justify-content:space-between}
.bt-q-foot-start{display:inline-flex;align-items:center;gap:6px;min-width:0}
.bt-q-foot-end{display:inline-flex;align-items:center;gap:8px;margin-left:auto}
.bt-learning-file{border-radius:12px;overflow:hidden;background:color-mix(in srgb,var(--bt-ink) 2.5%,var(--bt-card));box-shadow:inset 0 0 0 1px var(--bt-q-rule)}
.bt-learning-filehead{display:flex;align-items:center;gap:8px;min-width:0;padding:8px 12px;box-shadow:inset 0 -1px 0 var(--bt-q-rule-2);font-size:12px;line-height:18px}
.bt-learning-name{flex:none;font-weight:600;color:var(--bt-ink)}
.bt-learning-path{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--bt-ink-3)}
.bt-learning-spacer{flex:1}
.bt-learning-plus,.bt-learning-minus{flex:none;font-weight:600;font-variant-numeric:tabular-nums}
.bt-learning-plus{color:var(--bt-green)}
.bt-learning-minus{color:var(--bt-danger)}
.bt-learning-state{flex:none;height:20px;padding:0 8px;border-radius:999px;font-size:11px;line-height:20px;font-weight:500;background:var(--bt-hover);color:var(--bt-ink-2)}
.bt-learning-state-added{background:color-mix(in srgb,var(--bt-green) 13%,transparent);color:color-mix(in srgb,var(--bt-green) 70%,var(--bt-ink))}
.bt-learning-code{padding:6px 0;font-family:var(--bt-mono);font-size:12px;line-height:20px;color:var(--bt-ink)}
.bt-learning-shut{max-height:172px;overflow:hidden}
.bt-learning-row{display:grid;grid-template-columns:36px 16px 1fr}
.bt-learning-num{padding-right:6px;text-align:right;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;user-select:none}
.bt-learning-sign{text-align:center;user-select:none}
.bt-learning-text{min-width:0;padding-right:12px;white-space:pre-wrap;overflow-wrap:anywhere}
.bt-learning-added{background:color-mix(in srgb,var(--bt-green) 9%,transparent)}
.bt-learning-added .bt-learning-sign{color:var(--bt-green)}
.bt-learning-removed{background:color-mix(in srgb,var(--bt-danger) 7%,transparent)}
.bt-learning-removed .bt-learning-sign{color:var(--bt-danger)}
.bt-learning-removed .bt-learning-text{color:var(--bt-ink-2)}
.bt-learning-gap{height:1px;margin:6px 12px;background:var(--bt-q-rule)}
.bt-learning-morebar{display:flex;justify-content:center;padding:4px 0 8px}
.bt-learning-morebar-shut{position:relative;margin-top:-36px;padding-top:28px;background:linear-gradient(transparent,color-mix(in srgb,var(--bt-ink) 2.5%,var(--bt-card)) 60%)}
.bt-learning-more{height:24px;padding:0 10px;border:0;border-radius:999px;background:var(--bt-card);box-shadow:inset 0 0 0 1px var(--bt-q-edge);font:inherit;font-size:12px;color:var(--bt-ink-2);cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-learning-more:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-learning-more:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-learning-why{margin:0;font-size:12px;line-height:17px;color:var(--bt-ink-2)}
.dsb-deliverables{display:flex;flex-direction:column;gap:6px;margin:4px 0;max-width:min(680px,100%)}
.dsb-deliverable{display:flex;align-items:center;gap:10px;padding:8px 12px;border-radius:12px;background:var(--bt-card);box-shadow:inset 0 0 0 1px var(--bt-line);box-sizing:border-box}
.dsb-deliverable-icon{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:8px;background:var(--bt-hover);color:var(--bt-ink-2)}
.dsb-deliverable-icon svg{width:15px;height:15px}
.dsb-deliverable-text{display:flex;flex-direction:column;min-width:0;flex:1 1 auto;gap:1px}
.dsb-deliverable-name{font-size:13px;line-height:18px;font-weight:500;color:var(--bt-ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsb-deliverable-link{display:inline-flex;align-items:center;min-height:28px;padding:0;border:0;background:none;color:var(--bt-ink);font:inherit;font-size:13px;line-height:18px;font-weight:500;text-align:left;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
.dsb-deliverable-link:hover{color:var(--bt-accent);text-decoration:underline}
.dsb-deliverable-link:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px;border-radius:6px}
.dsb-deliverable-desc{font-size:12px;line-height:16px;color:var(--bt-ink-2);overflow-wrap:anywhere}
.dsb-deliverable-actions{display:inline-flex;align-items:center;gap:4px;flex:none}
.dsb-deliverable-act{width:28px;height:28px;min-width:28px;min-height:28px;color:var(--bt-ink-2)}
.dsb-deliverable-act svg{width:14px;height:14px}
.dsb-deliverables-toggle{display:inline-flex;align-items:center;gap:6px;align-self:flex-start;min-height:28px;padding:2px 10px;border:0;border-radius:8px;background:var(--bt-hover);color:var(--bt-ink-2);font:inherit;font-size:12px;line-height:16px;font-weight:500;cursor:pointer}
.dsb-deliverables-toggle:hover{background:var(--bt-active);color:var(--bt-ink)}
.dsb-deliverables-toggle:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.dsb-deliverables-toggle svg{width:13px;height:13px}
`
