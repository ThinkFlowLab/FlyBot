// Canonical form & settings controls (`Switch`, `SwitchRow`, `InlineText`,
// `SettingSection`, `SettingCard`, `SettingRow`, `Choice`, `StatusAlert`, `EmptyState`,
// `SearchInput`, `MiddleEllipsis`, `useStableBusyWidth`). Re-exports `SelectMenu` and
// `Segmented` so business pages import all standard controls from one place.
import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CloseIcon, SearchIcon } from '../icons.js'
import { t } from '../i18n.js'
import { Segmented } from '../motion.js'
import { SelectMenu } from '../select-menu.js'

export { Segmented, SelectMenu }

// Splits a path, identifier, or long label into `{ head, tail }` so CSS truncates the
// redundant middle while keeping the distinguishing suffix visible. Copy, find-in-page,
// and screen readers still read the exact uninterrupted original string.
export function splitMiddleEllipsis(raw, { kind = 'auto', minLength = 12 } = {}) {
  const text = String(raw ?? '')
  if (text.length <= minLength) return { head: text, tail: '' }
  const isPath = kind === 'path' || (kind === 'auto' && /[\\/]/.test(text))
  if (isPath) {
    const trimmed = text.replace(/[\\/]+$/, '')
    const sep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
    if (sep > 0 && sep < text.length - 1) {
      const tail = text.slice(sep)
      if (tail.length <= 24) return { head: text.slice(0, sep), tail }
      // Very long leaf filename: preserve extension or final distinguishing characters.
      const dot = tail.lastIndexOf('.')
      const suffixLen = dot > 1 && tail.length - dot <= 10 ? Math.min(tail.length - 1, (tail.length - dot) + 6) : 12
      const cut = text.length - suffixLen
      if (cut > 3) return { head: text.slice(0, cut), tail: text.slice(cut) }
    }
    // Bare long filename with no path separator: preserve extension + trailing chars.
    const dot = trimmed.lastIndexOf('.')
    if (dot > 3 && trimmed.length - dot <= 10) {
      const suffixLen = Math.min(trimmed.length - 3, (trimmed.length - dot) + 6)
      const cut = text.length - suffixLen
      if (cut > 3) return { head: text.slice(0, cut), tail: text.slice(cut) }
    }
  }
  const isId = kind === 'id' || (kind === 'auto' && !/\s/.test(text) && /[_-]/.test(text))
  if (isId) {
    const sep = Math.max(text.lastIndexOf('_'), text.lastIndexOf('-'))
    if (sep > 3 && text.length - sep >= 4 && text.length - sep <= 14) {
      return { head: text.slice(0, sep), tail: text.slice(sep) }
    }
    const keep = Math.min(8, Math.max(5, Math.floor(text.length * 0.3)))
    return { head: text.slice(0, text.length - keep), tail: text.slice(text.length - keep) }
  }
  const keep = Math.min(10, Math.max(4, Math.floor(text.length * 0.35)))
  return { head: text.slice(0, text.length - keep), tail: text.slice(text.length - keep) }
}

export function MiddleEllipsis({ text, kind = 'auto', minLength = 12, className = '', title }) {
  const raw = String(text ?? '')
  const { head, tail } = splitMiddleEllipsis(raw, { kind, minLength })
  const cls = className ? `bt-mid-ellipsis ${className}` : 'bt-mid-ellipsis'
  const resolvedTitle = title === null ? undefined : (title ?? raw)
  if (tail === '') return h('span', { className: cls, title: resolvedTitle }, raw)
  return h('span', { className: cls, title: resolvedTitle },
    h('span', { className: 'bt-mid-head' }, head),
    h('span', { className: 'bt-mid-tail' }, tail))
}

// Locks an async action button's minimum width to its pre-busy width so shorter busy labels
// (e.g. "Check for updates" -> "Checking…") never shrink and pull sibling controls sideways,
// while still allowing longer translated busy labels to render without clipping. Releases once idle.
export function useStableBusyWidth(busy) {
  const ref = useRef(null)
  const measured = useRef(0)

  const readWidth = () => {
    const el = ref.current
    if (!el) return 0
    const w = el.getBoundingClientRect?.().width || el.offsetWidth || 0
    return w > 0 ? Math.ceil(w) : 0
  }

  useLayoutEffect(() => {
    if (!busy) {
      const w = readWidth()
      if (w > 0) measured.current = w
    }
  }, [busy])

  const capture = () => {
    const w = readWidth()
    if (w > 0) measured.current = w
  }

  const width = busy ? (measured.current || readWidth()) : 0
  return {
    ref,
    capture,
    style: width > 0 ? { minWidth: `${width}px` } : undefined,
  }
}

export function Switch({ on, label, disabled = false, className = '', onChange }) {
  return h('button', {
    type: 'button',
    role: 'switch',
    className: className ? `bt-switch ${className}` : 'bt-switch',
    'aria-checked': on,
    'aria-label': label,
    disabled,
    onClick: () => onChange(!on),
  }, h('span', { className: 'bt-switch-knob', 'aria-hidden': true }))
}

export function SwitchRow({ label, hint = null, on, disabled = false, onChange, className = '', tour = null, settingId = null }) {
  return h('div', {
    className: className ? `bt-set-row bt-bs-row ${className}` : 'bt-set-row bt-bs-row',
    'data-tour': tour || undefined,
    'data-setting': settingId || undefined,
  },
  h('span', { className: 'bt-set-copy' },
    h('span', { className: 'bt-bs-label' }, label),
    hint ? h('span', { className: 'bt-set-hint' }, hint) : null),
  h(Switch, { on, label, disabled, onChange }))
}

// Settings save on blur or Enter, with no Save button; Escape restores the saved value.
export function InlineText({ label, value, placeholder, required = false, maxLength, multiline = false, className, autoFocus = false, disabled = false, onSave, onDone }) {
  const [draft, setDraft] = useState(null)
  const reverting = useRef(false)
  const field = useRef(null)
  useEffect(() => {
    const node = field.current
    if (!autoFocus || disabled || !node) return
    node.focus()
    node.setSelectionRange(node.value.length, node.value.length)
  }, [])
  const commit = () => {
    if (disabled) return
    const next = draft?.trim()
    if (reverting.current) { reverting.current = false; setDraft(null); onDone?.(); return }
    if (next === undefined || next === (value ?? '') || (required && next === '')) {
      setDraft(null)
      onDone?.()
      return
    }
    const finish = (ok) => {
      if (ok === false) return
      setDraft(null)
      onDone?.()
    }
    const outcome = onSave(next)
    if (outcome && typeof outcome.then === 'function') {
      void outcome.then(finish, () => {})
    } else {
      finish(outcome)
    }
  }
  return h(multiline ? 'textarea' : 'input', {
    ref: field,
    className: className ?? (multiline ? 'bt-bs-input bt-bs-area' : 'bt-bs-input'),
    value: draft ?? value ?? '',
    placeholder,
    maxLength,
    required,
    disabled,
    'aria-label': label,
    spellCheck: false,
    onChange: event => { if (!disabled) setDraft(event.target.value) },
    onBlur: commit,
    onKeyDown: (event) => {
      if (event.key === 'Escape' && !event.nativeEvent?.isComposing && event.keyCode !== 229) {
        event.preventDefault?.()
        event.stopPropagation?.()
        event.nativeEvent?.stopPropagation?.()
        reverting.current = true
        event.currentTarget.blur()
      }
      if (event.key === 'Enter' && !multiline && !event.nativeEvent?.isComposing && event.keyCode !== 229) event.currentTarget.blur()
    },
  })
}

export function SettingSection({ title = null, action = null, className = '', tour = null, settingId = null, children }) {
  return h('section', {
    className: className ? `bt-set-section ${className}` : 'bt-set-section',
    'data-tour': tour || undefined,
    'data-setting': settingId || undefined,
  },
  action ? h('div', { className: 'bt-la-sec-head' }, title ? h('h3', null, title) : null, action) : title ? h('h3', null, title) : null,
  h('div', { className: 'bt-set-card' }, children))
}

export function SettingCard({ title = null, children }) {
  return h(SettingSection, { title }, children)
}

export function SettingRow({ label, hint = null, stack = false, asLabel = false, className = '', tour = null, settingId = null, children = null }) {
  if (asLabel) {
    return h('label', {
      className: [stack ? 'bt-set-row bt-bs-row bt-bs-stack' : 'bt-set-row bt-bs-row', className].filter(Boolean).join(' '),
      'data-tour': tour || undefined,
      'data-setting': settingId || undefined,
    },
    h('span', { className: 'bt-set-copy' },
      h('span', { className: 'bt-bs-label' }, label),
      hint ? h('span', { className: 'bt-set-hint' }, hint) : null),
    children)
  }
  return h('div', {
    className: [stack ? 'bt-set-row bt-bs-stack' : 'bt-set-row', className].filter(Boolean).join(' '),
    'data-tour': tour || undefined,
    'data-setting': settingId || undefined,
  },
  h('div', { className: 'bt-set-copy' },
    h('span', null, label),
    hint ? h('span', { className: 'bt-set-hint' }, hint) : null),
  children ? h('div', { className: 'bt-set-control' }, children) : null)
}

export function Choice({ label, value, options, pick, className = 'bt-look-seg', translate = true, disabled = false }) {
  return h(Segmented, { label, value, className }, options.map(([id, text]) => h('button', {
    key: id,
    type: 'button',
    'aria-pressed': value === id,
    disabled,
    onClick: () => { if (!disabled && value !== id) pick(id) },
  }, translate ? t(text) : text)))
}

export function StatusAlert({ error = '', notice = '', className = '' }) {
  if (!error && !notice) return null
  return h('div', {
    className: [error ? 'bt-error' : 'bt-set-hint', className].filter(Boolean).join(' '),
    role: error ? 'alert' : 'status',
  }, error || notice)
}

export function EmptyState({ children, className = '' }) {
  return h('div', { className: className ? `bt-empty ${className}` : 'bt-empty' }, children)
}

export function SearchInput({ value, onChange, placeholder = '', label = '', className = '', autoFocus = false }) {
  return h('div', { className: className ? `bt-ui-search ${className}` : 'bt-ui-search' },
    h('span', { className: 'bt-ui-search-ico', 'aria-hidden': true }, h(SearchIcon)),
    h('input', {
      type: 'search',
      className: 'bt-ui-search-input',
      value,
      placeholder: placeholder || t('Search'),
      'aria-label': label || placeholder || t('Search'),
      autoFocus,
      spellCheck: false,
      onChange: event => onChange(event.target.value),
    }),
    value ? h('button', {
      type: 'button',
      className: 'bt-ui-search-clear',
      'aria-label': t('Clear'),
      onClick: () => onChange(''),
    }, h(CloseIcon)) : null)
}

export const CONTROLS_CSS = `
:where(.bt-ui-search){display:flex;align-items:center;gap:6px;height:32px;padding:0 8px 0 10px;border:1px solid var(--bt-line);border-radius:8px;background:var(--bt-card);box-sizing:border-box;transition:border-color .12s ease}
:where(.bt-ui-search:focus-within){border-color:var(--bt-accent)}
:where(.bt-ui-search-ico){flex:none;display:inline-flex;color:var(--bt-ink-3)}
:where(.bt-ui-search-ico svg){width:14px;height:14px}
:where(.bt-ui-search-input){flex:1;min-width:0;border:0;background:none;color:var(--bt-ink);font:inherit;font-size:13px;line-height:18px;outline:none}
:where(.bt-ui-search-input::placeholder){color:var(--bt-ink-3)}
:where(.bt-ui-search-input::-webkit-search-cancel-button){display:none}
:where(.bt-ui-search-clear){flex:none;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;padding:0;border:0;border-radius:50%;corner-shape:round;background:none;color:var(--bt-ink-3);cursor:pointer}
:where(.bt-ui-search-clear:hover){background:var(--bt-hover);color:var(--bt-ink)}
:where(.bt-ui-search-clear svg){width:12px;height:12px}
`
