// A provider's retry policy: the inherited default, retry on transient errors, or retry
// on every error, with the count, the errors and the backoff an empty field inherits.
import { createElement as h, useEffect, useState } from 'react'
import { Segmented } from './motion.js'
import { PlusIcon } from './icons.js'
import { useSwipeSelect } from './model-editor.js'
import { t } from './i18n.js'

const CODE_NAMES = {
  EMPTY_RESPONSE: 'Empty response',
  INVALID_TOOL_ARGUMENTS: 'Invalid tool arguments',
  MALFORMED_RESPONSE: 'Malformed response',
  QUOTA: 'Quota exceeded',
  RATE_LIMIT: 'Rate limited',
  SERVER: 'Server error',
  STREAM_CLOSED: 'Stream closed',
  TIMEOUT: 'Timeout',
  TRANSPORT: 'Network error',
}
const codeName = code => (CODE_NAMES[code] ? t(CODE_NAMES[code]) : code)
const MODE_NAMES = { normal: 'Transient errors', always: 'All errors' }

function NumberField({ label, aria, unit, value, placeholder, integer = false, min = 0, max = Infinity, exclusiveMin = false, disabled, onChange }) {
  const [text, setText] = useState(value === undefined ? '' : String(value))
  useEffect(() => { if (Number(text) !== value || text === '') setText(value === undefined ? '' : String(value)) }, [value])
  const number = Number(text)
  const ok = text.trim() === '' || (Number.isFinite(number) && (!integer || Number.isInteger(number)) && (exclusiveMin ? number > min : number >= min) && number <= max)
  return h('label', { className: 'bt-pv-mini bt-pv-num' },
    label ? h('span', null, label) : null,
    h('span', { className: 'bt-pv-num-box' },
      h('input', {
        className: 'bt-input', inputMode: 'decimal', value: text, placeholder: String(placeholder), disabled, 'aria-invalid': ok ? undefined : true, 'aria-label': aria ?? label,
        onChange: (event) => {
          const next = event.target.value
          setText(next)
          const parsed = Number(next)
          if (next.trim() === '') onChange(undefined)
          else if (Number.isFinite(parsed) && (!integer || Number.isInteger(parsed)) && (exclusiveMin ? parsed > min : parsed >= min) && parsed <= max) onChange(parsed)
        },
        onBlur: () => { if (!ok) setText(value === undefined ? '' : String(value)) },
      }),
      unit ? h('span', { className: 'bt-pv-unit' }, unit) : null))
}

export function RetryEditor({ retry, value, disabled, onChange }) {
  const [custom, setCustom] = useState('')
  const [extra, setExtra] = useState([])
  const defaults = { ...retry.defaults, ...retry.inherited, ...retry.inherited?.backoff }
  const mode = value?.mode ?? 'default'
  const modes = ['default', ...retry.modes.filter(item => MODE_NAMES[item])]
  const pick = (next) => {
    if (next === mode) return
    if (next === 'default') { onChange(undefined); return }
    // Transient-only fields ride along, so a round trip through All errors keeps them.
    const { mode: _mode, ...rest } = value ?? {}
    onChange({ ...rest, mode: next })
  }
  const set = (field, fieldValue) => {
    const next = { ...value }
    if (fieldValue === undefined) delete next[field]
    else next[field] = fieldValue
    onChange(next)
  }
  const setBackoff = (field, fieldValue) => {
    const backoff = { ...value?.backoff }
    if (fieldValue === undefined) delete backoff[field]
    else backoff[field] = fieldValue
    const next = { ...value }
    if (Object.keys(backoff).length === 0) delete next.backoff
    else next.backoff = backoff
    onChange(next)
  }
  const inheritedCodes = Array.isArray(defaults.retryableCodes) ? defaults.retryableCodes : []
  const codes = Array.isArray(value?.retryableCodes) ? value.retryableCodes : inheritedCodes
  const offered = [...new Set([...retry.codes, ...inheritedCodes, ...codes, ...extra])]
  const setCodes = (next) => {
    const same = next.length === inheritedCodes.length && next.every(code => inheritedCodes.includes(code))
    set('retryableCodes', same ? undefined : next)
  }
  const codeSwipe = useSwipeSelect({
    keys: offered,
    isSelected: code => codes.includes(code),
    canCommit: nextSet => nextSet.size > 0,
    disabled,
    onCommit: (nextSet) => {
      const next = offered.filter(code => nextSet.has(code))
      if (next.length > 0) setCodes(next)
    },
  })
  const addCustom = () => {
    const code = custom.trim()
    if (code === '') return
    if (!offered.includes(code)) setExtra(list => [...list, code])
    if (!codes.includes(code)) setCodes([...codes, code])
    setCustom('')
  }
  return h('div', { className: 'bt-pv-retry' },
    h('div', { className: 'bt-pv-field' },
      h('span', { className: 'bt-pv-label' }, t('Retry')),
      h(Segmented, { label: t('Retry'), value: mode, className: 'bt-pv-seg' },
        modes.map(item => h('button', { key: item, type: 'button', 'aria-pressed': mode === item, disabled, onClick: () => pick(item) },
          item === 'default' ? t('Default') : t(MODE_NAMES[item]))))),
    mode === 'default' ? null : h('div', { className: 'bt-pv-retry-body' },
      mode === 'normal' ? h('div', { className: 'bt-pv-field bt-pv-field-top' },
        h('span', { className: 'bt-pv-label' }, t('Errors to retry')),
        h('div', { className: 'bt-pv-codes' },
          h('div', { ...codeSwipe.containerProps, className: 'bt-pv-chips' }, offered.map((code, index) => {
            const itemDisabled = disabled || (codes.length === 1 && codes.includes(code))
            return h('button', {
              key: code, type: 'button', className: 'bt-pv-chip', 'aria-pressed': codes.includes(code), title: code,
              disabled: itemDisabled, ...codeSwipe.itemProps(code, index, itemDisabled),
            }, codeName(code))
          })),
          h('div', { className: 'bt-pv-code-add' },
            h('input', {
              className: 'bt-input bt-pv-mono', value: custom, placeholder: t('Other error code'), 'aria-label': t('Other error code'), disabled, spellCheck: false,
              onChange: event => setCustom(event.target.value),
              onKeyDown: (event) => { if (event.key === 'Enter' && !event.nativeEvent?.isComposing) { event.preventDefault(); addCustom() } },
            }),
            h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Add'), disabled: disabled || custom.trim() === '', onClick: addCustom }, h(PlusIcon))))) : null,
      mode === 'normal' ? h('div', { className: 'bt-pv-field' },
        h('span', { className: 'bt-pv-label' }, t('Max retries')),
        h('div', { className: 'bt-pv-nums' },
          h(NumberField, { value: value?.maxRetries, placeholder: defaults.maxRetries, integer: true, disabled, label: null, aria: t('Max retries'), onChange: next => set('maxRetries', next) }))) : null,
      h('div', { className: 'bt-pv-field bt-pv-field-top' },
        h('span', { className: 'bt-pv-label' }, t('Backoff')),
        h('div', { className: 'bt-pv-nums' },
          h(NumberField, { label: t('First delay'), unit: 'ms', value: value?.backoff?.initialDelayMs, placeholder: defaults.initialDelayMs, min: 0, exclusiveMin: true, disabled, onChange: next => setBackoff('initialDelayMs', next) }),
          h(NumberField, { label: t('Longest delay'), unit: 'ms', value: value?.backoff?.maxDelayMs, placeholder: defaults.maxDelayMs, min: 0, exclusiveMin: true, disabled, onChange: next => setBackoff('maxDelayMs', next) }),
          h(NumberField, { label: t('Jitter'), value: value?.backoff?.jitterRatio, placeholder: defaults.jitterRatio, min: 0, max: 1, disabled, onChange: next => setBackoff('jitterRatio', next) })))))
}

export const RETRY_EDITOR_CSS = `
.bt-pv-retry{display:flex;flex-direction:column}
.bt-pv-retry-body{display:flex;flex-direction:column;animation:bt-veil-in .22s ease-out backwards}
.bt-pv-seg{align-self:flex-start}
.bt-pv-seg button{padding:0 12px}
.bt-pv-codes{display:flex;flex-direction:column;gap:10px;min-width:0}
.bt-pv-code-add{display:flex;align-items:center;gap:6px;max-width:280px}
.bt-pv-code-add .bt-input{flex:1;min-width:0;height:30px}
.bt-pv-nums{display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:10px 12px;min-width:0}
.bt-pv-num-box{position:relative;display:flex;align-items:center}
.bt-pv-num-box .bt-input{height:32px;width:100%;box-sizing:border-box;font-variant-numeric:tabular-nums}
.bt-pv-num-box .bt-input[aria-invalid]{border-color:var(--bt-danger)}
.bt-pv-unit{position:absolute;right:10px;font-size:12px;color:var(--bt-ink-3);pointer-events:none}
.bt-pv-num-box:has(.bt-pv-unit) .bt-input{padding-right:30px}
@media (prefers-reduced-motion:reduce){.bt-pv-retry-body{animation:none}}
`
