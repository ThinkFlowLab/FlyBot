// Deep View declarative UI renderer for DS Bot.
// Adapted from @klarkxy/dsh-deep-view@0.4.0 (Apache-2.0) and deep-view@0.1.2 (Apache-2.0).
import React, { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { ANSWER_TYPES, FRAMED_TYPES, asText, choiceValue, hasInputs, inputDefault, inputsSummary, mathDefaults, resolve, viewInputs, viewScope } from '../core/index.js'
import { isSourceItem, isStepItem } from '../contracts.js'
import { subscribeWorkspaceImageReader } from '../workspace-image.js'
import { PALETTE, WidgetChart, formatNumber, sparkline } from './chart.jsx'
import { HtmlFrame } from './frame.jsx'
import { CheckIcon, CopyIcon, DotsIcon, DownloadIcon, InfoIcon, LinkIcon, Segmented, TableIcon, english, keyLetter, useOptionKeys, useViewUi } from './ui.jsx'
import { cardMarkdown, hasTabular } from './export.js'
import { RichNode } from './rich-lazy.jsx'
import { AskButton } from './ask.jsx'
import { followupText } from '../followup.js'
import { SKELETON_BARS, SKELETON_MIN_HEIGHT } from '../lang/skeleton.js'

const directAnswer = ctx => ctx.onSubmit !== undefined || ctx.onFillDraft === undefined
const TONES = ['good', 'warn', 'bad', 'accent']
const CALLOUT_TONES = ['info', 'good', 'warn', 'bad']
const BADGE_TONES = new Set(['neutral', 'good', 'warn', 'bad', 'accent'])
const optionsOf = node => (Array.isArray(node?.options) ? node.options : [])
  .map(option => (typeof option === 'string' ? { label: option } : option))
  .filter(option => option !== null && typeof option === 'object' && option.label !== undefined)
const fieldsOf = node => (Array.isArray(node?.fields) ? node.fields : [])
  .filter(field => field !== null && typeof field === 'object' && field.id !== undefined)
const sourcesOf = node => (Array.isArray(node?.items) ? node.items : []).filter(isSourceItem)
const stepsOf = node => (Array.isArray(node?.items) ? node.items : []).filter(isStepItem)
const cellText = (value) => {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') {
    if (!Array.isArray(value) && value.type === 'badge') return asText(value.text ?? '')
    return JSON.stringify(value)
  }
  return asText(value)
}
const NUMERIC_CELL = /^[-+]?[\d.,]+\s?(%|[a-zA-Z]{1,4})?$/
const parseNumericCell = (value) => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null
  const leading = /^[-+]?[\d.,]+/.exec(value.trim())
  if (leading === null) return null
  const parsed = Number(leading[0].replace(/,/g, ''))
  return Number.isFinite(parsed) ? parsed : null
}
const sameDefault = (left, right) => JSON.stringify(left) === JSON.stringify(right)
const RICH_MARKDOWN_CELL = /[*`\[_~]/
function hasType(node, types) {
  return types.has(node.type) || (Array.isArray(node.children) && node.children.some(child => hasType(child, types)))
}
const answerValues = (answer, node) => (answer != null && answer.action === node.id ? answer.values : undefined)
const withUnit = (value, unit) => `${asText(value)}${unit ? ` ${unit}` : ''}`
const grouped = value => (typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('en-US', { maximumFractionDigits: 6 }) : asText(value))

function ActionButton({ primary = false, className = '', children, host: Host, ...props }) {
  const classes = `${primary ? 'dvui-submit dv-q-submit' : 'dvui-button dv-q-btn'}${className ? ` ${className}` : ''}`
  return Host
    ? <Host variant={primary ? 'primary' : 'ghost'} size="sm" className={classes} {...props}>{children}</Host>
    : <button type={props.type ?? 'button'} className={classes} {...props}>{children}</button>
}

function FallbackMarkdown({ text }) {
  return <span>{String(text ?? '')}</span>
}

const NO_SKELETONS = []
const ROOT_PATH = []

function skeletonLookup(list) {
  if (list === undefined || list.length === 0) return () => NO_SKELETONS
  const byPath = new Map()
  for (const item of list) {
    const key = item.path.join('.')
    const bucket = byPath.get(key)
    if (bucket === undefined) byPath.set(key, [item])
    else bucket.push(item)
  }
  for (const bucket of byPath.values()) bucket.sort((left, right) => left.index - right.index)
  return path => byPath.get(path.join('.')) ?? NO_SKELETONS
}

function ViewSkeleton({ shape }) {
  return (
    <div className="dvui-skeleton" data-dvui-skeleton={shape} aria-hidden="true" style={{ minHeight: SKELETON_MIN_HEIGHT[shape] }}>
      {SKELETON_BARS[shape].map((width, index) => <span key={index} className="dvui-skeleton-bar" style={{ width }} />)}
    </div>
  )
}

function findControl(view, id) {
  if (ANSWER_TYPES.has(view.type) && view.id === id) return view
  for (const child of view.children ?? []) {
    const found = findControl(child, id)
    if (found) return found
  }
  return undefined
}

export function settledCardSummary(title, view, answer, t = english) {
  const node = findControl(view, answer.action)
  const values = answer.values ?? {}
  let controlPart = ''
  if (Array.isArray(values.selected)) {
    controlPart = values.selected.map(String).join(', ')
  } else if (values.confirmed === true || values.confirmed === false) {
    controlPart = values.confirmed ? (node?.confirmLabel ?? t('Confirm')) : (node?.cancelLabel ?? t('Cancel'))
  } else if (values.canceled === true) {
    controlPart = node?.cancelLabel ?? t('Cancel')
  } else if (node?.type === 'submit') {
    controlPart = node.label || t('Send')
  }
  const inputPart = values.inputs !== null && typeof values.inputs === 'object' && !Array.isArray(values.inputs)
    ? inputsSummary(view, values.inputs)
    : ''
  return [String(title ?? '').trim(), controlPart, inputPart].filter(Boolean).join(' · ') || t('Your answer')
}

function OptionsInput({ node, ctx, t }) {
  const [picked, setPicked] = useState([])
  const [customText, setCustomText] = useState('')
  const [customSelected, setCustomSelected] = useState(false)
  const ownRef = useRef(null)
  const options = optionsOf(node)
  const multi = node.multi === true
  const allowCustom = node.allowCustom === true
  const staged = multi || ctx.onFillDraft !== undefined || allowCustom
  const choose = (label) => {
    if (!ctx.editable) return
    if (multi) setPicked(current => (current.includes(label) ? current.filter(item => item !== label) : [...current, label]))
    else if (staged) { setPicked([label]); setCustomSelected(false) }
    else ctx.onSubmit?.(node.id, { selected: [label] })
  }
  const globalKeys = ctx.keys === true
  const globalHints = useOptionKeys(globalKeys && ctx.editable ? options.length : 0, index => choose(options[index].label), ownRef)
  const showHints = globalKeys ? globalHints : true
  const customTrimmed = customText.trim()
  const activeCustom = allowCustom && customSelected && customTrimmed !== '' ? [customTrimmed] : []
  const effectivePicked = multi
    ? [...picked, ...activeCustom.filter(item => !picked.includes(item))]
    : (activeCustom.length > 0 ? activeCustom : picked)
  const values = () => ({ selected: effectivePicked })
  const onKey = (event) => {
    if (globalKeys) return
    const tag = event.target?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA') return
    if (event.key.length !== 1) return
    const index = event.key.toUpperCase().charCodeAt(0) - 65
    if (index >= 0 && index < options.length && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      choose(options[index].label)
    }
  }
  const customPlaceholder = node.customPlaceholder ?? t('Type your own…')
  return (
    <Fragment>
      <div className="dvui-options dv-q-list" role="group" aria-label={t('Options')} onKeyDown={onKey}>
        {options.map((option, index) => {
          const selected = staged && (multi ? picked.includes(option.label) : !customSelected && picked.includes(option.label))
          return (
            <button
              key={option.label}
              type="button"
              className="dvui-option dv-q-opt"
              disabled={!ctx.editable}
              aria-pressed={staged ? selected : undefined}
              aria-keyshortcuts={showHints ? keyLetter(index).toLowerCase() : undefined}
              onClick={() => choose(option.label)}
            >
              {showHints ? <span className="dvui-key dv-key" aria-hidden="true">{keyLetter(index)}</span> : null}
              <span className="dvui-option-body dv-q-body">
                <span className="dvui-option-label dv-q-label">{option.label}</span>
                {option.description ? <span className="dvui-option-desc dv-q-desc">{option.description}</span> : null}
              </span>
              {selected ? <span className="dvui-check dv-q-check" title={t('Selected')}><CheckIcon /></span> : null}
            </button>
          )
        })}
        {allowCustom ? (
          <div className="dvui-option dv-q-opt dvui-option-custom" data-selected={activeCustom.length > 0 ? '' : undefined}>
            {showHints ? <span className="dvui-key dv-key" aria-hidden="true">{keyLetter(options.length)}</span> : null}
            <input
              ref={ownRef}
              type="text"
              className="dvui-input dvui-custom-input"
              value={customText}
              readOnly={!ctx.editable}
              placeholder={customPlaceholder}
              aria-label={customPlaceholder}
              onFocus={() => { if (ctx.editable && customText.trim() !== '') { setCustomSelected(true); if (!multi) setPicked([]) } }}
              onChange={(event) => {
                const raw = event.target.value
                setCustomText(raw)
                const hasText = raw.trim() !== ''
                setCustomSelected(hasText)
                if (!multi && hasText) setPicked([])
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.nativeEvent?.isComposing || !ctx.editable || effectivePicked.length === 0) return
                event.preventDefault()
                const act = ctx.onSubmit ?? ctx.onFillDraft
                act?.(node.id, values())
              }}
            />
            {activeCustom.length > 0 ? <span className="dvui-check dv-q-check"><CheckIcon /></span> : null}
          </div>
        ) : null}
      </div>
      {staged ? (
        <div className="dvui-actions dv-q-foot">
          {ctx.footStart ? <div className="dv-q-foot-start">{ctx.footStart}</div> : null}
          {ctx.onFillDraft ? (
            <ActionButton host={ctx.ButtonComponent} primary={!directAnswer(ctx)} disabled={ctx.fillLocked || effectivePicked.length === 0} onClick={() => ctx.onFillDraft?.(node.id, values())}>
              {t('Fill composer')}
            </ActionButton>
          ) : null}
          {directAnswer(ctx) ? (
            <ActionButton host={ctx.ButtonComponent} primary disabled={ctx.answerLocked || effectivePicked.length === 0} onClick={() => ctx.onSubmit?.(node.id, values())}>
              {t('Submit')}
            </ActionButton>
          ) : null}
        </div>
      ) : null}
    </Fragment>
  )
}

function SettledOptions({ node, answer, t }) {
  const selected = answerValues(answer, node)?.selected
  const chosen = Array.isArray(selected) ? selected.map(String) : []
  const declared = optionsOf(node)
  const declaredLabels = new Set(declared.map(option => option.label))
  const customChosen = chosen.filter(label => !declaredLabels.has(label))
  return (
    <div className="dvui-options dv-q-list" role="group" aria-label={t('Your answer')}>
      {declared.map(option => (
        <div key={option.label} className="dvui-option dv-q-opt" aria-pressed={chosen.includes(option.label) || undefined}>
          <span className="dvui-option-body dv-q-body">
            <span className="dvui-option-label dv-q-label">{option.label}</span>
            {option.description ? <span className="dvui-option-desc dv-q-desc">{option.description}</span> : null}
          </span>
          {chosen.includes(option.label) ? <span className="dvui-check dv-q-check" role="img" aria-label={t('Selected')} title={t('Selected')}><CheckIcon /></span> : null}
        </div>
      ))}
      {customChosen.map(label => (
        <div key={`custom-${label}`} className="dvui-option dv-q-opt" aria-pressed>
          <span className="dvui-option-body dv-q-body"><span className="dvui-option-label dv-q-label">{label}</span></span>
          <span className="dvui-check dv-q-check" role="img" aria-label={t('Selected')} title={t('Selected')}><CheckIcon /></span>
        </div>
      ))}
    </div>
  )
}

function ConfirmInput({ node, ctx, t }) {
  const act = ctx.onSubmit ?? ctx.onFillDraft
  const locked = ctx.onSubmit ? ctx.answerLocked : ctx.fillLocked
  return (
    <div className="dvui-actions dv-q-foot">
      {ctx.footStart ? <div className="dv-q-foot-start">{ctx.footStart}</div> : null}
      <button type="button" className="dv-q-btn" disabled={locked} onClick={() => act?.(node.id, { confirmed: false })}>
        {node.cancelLabel ?? t('Cancel')}
      </button>
      <button type="button" className="dv-q-submit" disabled={locked} onClick={() => act?.(node.id, { confirmed: true })}>
        {node.confirmLabel ?? t('Confirm')}
      </button>
    </div>
  )
}

function SettledConfirm({ node, answer, t }) {
  const confirmed = answerValues(answer, node)?.confirmed
  if (confirmed !== true && confirmed !== false) {
    return (
      <div className="dvui-actions dv-q-foot">
        <button type="button" className="dv-q-btn" disabled>{node.cancelLabel ?? t('Cancel')}</button>
        <button type="button" className="dv-q-submit" disabled>{node.confirmLabel ?? t('Confirm')}</button>
      </div>
    )
  }
  const label = confirmed ? (node.confirmLabel ?? t('Confirm')) : (node.cancelLabel ?? t('Cancel'))
  return <span className="dv-q-badge">{label}</span>
}

function FormInput({ node, ctx, t }) {
  const fields = fieldsOf(node)
  const [draft, setDraft] = useState(() => Object.fromEntries(fields.map(field => [field.id, field.value ?? ''])))
  const act = ctx.onSubmit ?? ctx.onFillDraft
  const locked = ctx.onSubmit ? ctx.answerLocked : ctx.fillLocked
  const submit = () => {
    if (!locked) act?.(node.id, { fields: Object.fromEntries(fields.map(field => [field.id, field.readOnly === true ? (field.value ?? '') : (draft[field.id] ?? '')])) })
  }
  const cancel = () => {
    if (!locked) act?.(node.id, { canceled: true })
  }
  return (
    <form className="dv-widget-form" onSubmit={(event) => { event.preventDefault(); submit() }}>
      {fields.map((field) => {
        const val = field.readOnly === true ? (field.value ?? '') : (draft[field.id] ?? '')
        const hasLabel = typeof field.label === 'string' && field.label.trim() !== ''
        const multiline = field.multiline === true
        const readOnly = field.readOnly === true
        const heading = !multiline && !hasLabel
        const labelText = hasLabel ? field.label : (field.placeholder ?? field.id)
        return (
          <label
            key={field.id}
            className="dv-widget-field"
            data-inline={!multiline && hasLabel ? '' : undefined}
            data-heading={heading ? '' : undefined}
            data-multiline={multiline ? '' : undefined}
            data-readonly={readOnly ? '' : undefined}
          >
            {hasLabel ? <span className="dv-widget-field-label">{field.label}</span> : null}
            <span className="dv-q-field">
              {multiline ? (
                <textarea
                  className="dv-q-input dv-q-textarea"
                  rows={Math.min(10, Math.max(3, (val.match(/\n/g)?.length ?? 0) + 1))}
                  value={val}
                  autoComplete="off"
                  spellCheck={false}
                  readOnly={locked || readOnly}
                  aria-label={labelText}
                  placeholder={field.placeholder ?? undefined}
                  onChange={(event) => { if (!locked && !readOnly) setDraft(current => ({ ...current, [field.id]: event.target.value })) }}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' || (!event.metaKey && !event.ctrlKey) || event.nativeEvent?.isComposing) return
                    event.preventDefault()
                    submit()
                  }}
                />
              ) : (
                <input
                  className="dv-q-input"
                  type="text"
                  value={val}
                  autoComplete="off"
                  spellCheck={false}
                  readOnly={locked || readOnly}
                  aria-label={labelText}
                  placeholder={field.placeholder ?? undefined}
                  onChange={(event) => { if (!locked && !readOnly) setDraft(current => ({ ...current, [field.id]: event.target.value })) }}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' || event.nativeEvent?.isComposing) return
                    event.preventDefault()
                    submit()
                  }}
                />
              )}
            </span>
          </label>
        )
      })}
      <div className="dvui-actions dv-q-foot">
        {ctx.footStart ? <div className="dv-q-foot-start">{ctx.footStart}</div> : null}
        {node.cancelLabel ? <button type="button" className="dv-q-btn" disabled={locked} onClick={cancel}>{node.cancelLabel}</button> : null}
        <button type="submit" className="dv-q-submit" disabled={locked}>{node.submitLabel ?? t('Submit')}</button>
      </div>
    </form>
  )
}

function SettledForm({ node, answer, t }) {
  const ans = answerValues(answer, node)
  const fields = ans?.fields
  const values = fields !== null && typeof fields === 'object' ? fields : {}
  const canceled = ans?.canceled === true
  const badge = canceled
    ? (node.cancelLabel ?? t('Cancel'))
    : (node.cancelLabel !== undefined && ans !== undefined ? (node.submitLabel ?? t('Submit')) : null)
  return (
    <div className="dv-widget-form">
      {fieldsOf(node).map((field) => {
        const val = values[field.id] ?? field.value ?? ''
        const hasLabel = typeof field.label === 'string' && field.label.trim() !== ''
        const multiline = field.multiline === true
        const heading = !multiline && !hasLabel
        const labelText = hasLabel ? field.label : (field.placeholder ?? field.id)
        return (
          <label
            key={field.id}
            className="dv-widget-field"
            data-inline={!multiline && hasLabel ? '' : undefined}
            data-heading={heading ? '' : undefined}
            data-multiline={multiline ? '' : undefined}
            data-readonly={field.readOnly === true ? '' : undefined}
          >
            {hasLabel ? <span className="dv-widget-field-label">{field.label}</span> : null}
            <span className="dv-q-field">
              {multiline
                ? <textarea className="dv-q-input dv-q-textarea" rows={Math.min(10, Math.max(2, (val.match(/\n/g)?.length ?? 0) + 1))} value={val} disabled readOnly aria-label={labelText} />
                : <input className="dv-q-input" type="text" value={val} disabled readOnly aria-label={labelText} />}
            </span>
          </label>
        )
      })}
      {badge ? <span className="dv-q-badge">{badge}</span> : null}
    </div>
  )
}

function WidgetTable({ node, lookup, Markdown, labels, ask, t }) {
  const columns = Array.isArray(node.columns) ? node.columns : []
  const rawRows = (Array.isArray(node.rows) ? node.rows : []).map(row => (Array.isArray(row) ? row : []).map(cell => resolve(cell, lookup, '')))
  const numeric = columns.map((_, index) => {
    const cells = rawRows.map(row => row[index]).filter(cell => cell !== undefined && cell !== '')
    return cells.length > 0 && cells.every(cell => typeof cell === 'number' || (typeof cell === 'string' && NUMERIC_CELL.test(cell.trim())))
  })
  const caption = node.caption === undefined ? '' : asText(resolve(node.caption, lookup, ''))
  const sortable = node.sortable === true
  const frozen = node.freezeFirstColumn === true
  const highlight = new Set(Array.isArray(node.highlightRows) ? node.highlightRows : [])
  const [sort, setSort] = useState(null)
  const sortBy = index => setSort(current => (current === null || current.index !== index ? { index, desc: false } : current.desc ? null : { index, desc: true }))
  const maxima = columns.map((_, index) => Math.max(0, ...rawRows.map((row) => {
    const value = Number(row[index])
    return Number.isFinite(value) ? Math.abs(value) : 0
  })))
  const order = rawRows.map((_, index) => index)
  if (sortable && sort !== null && sort.index < columns.length) {
    const direction = sort.desc ? -1 : 1
    order.sort((left, right) => {
      const a = rawRows[left][sort.index]
      const b = rawRows[right][sort.index]
      if (numeric[sort.index]) {
        const leftNum = parseNumericCell(a)
        const rightNum = parseNumericCell(b)
        if (leftNum !== null && rightNum !== null) return (leftNum - rightNum) * direction
        return leftNum === null && rightNum === null ? 0 : leftNum === null ? 1 : -1
      }
      if (typeof a === 'number' && typeof b === 'number') return (a - b) * direction
      return String(cellText(a)).localeCompare(String(cellText(b))) * direction
    })
  }
  const renderCell = (raw, column, index) => {
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && raw.type === 'badge') return <BadgeNode node={raw} lookup={lookup} />
    const format = column.format
    if (format === 'sparkline' && Array.isArray(raw)) {
      const values = raw.map(item => Number(item)).filter(item => Number.isFinite(item))
      if (values.length >= 2) {
        const parts = sparkline({
          kind: 'sparkline',
          categories: values.map((_, at) => String(at)),
          series: [{ name: '', color: PALETTE[0], values, type: 'bar' }],
          unit: '',
          stacked: false,
          annotations: [],
        }, 72).parts
        return <svg className="dvui-table-spark" viewBox="0 0 72 44" role="img" aria-label={values.map(item => formatNumber(item)).join(', ')}>{parts}</svg>
      }
    }
    if (format === 'bar' && typeof raw === 'number' && Number.isFinite(raw)) {
      const max = maxima[index] || 1
      return <span className="dvui-table-bar" role="img" aria-label={formatNumber(raw)}><i style={{ width: `${Math.max(0, Math.min(100, (Math.abs(raw) / max) * 100))}%` }} /></span>
    }
    if (format === 'badge') return <span className="dvui-badge" data-tone="neutral">{cellText(raw)}</span>
    if ((format === 'number' || format === 'currency' || format === 'percent') && typeof raw === 'number' && Number.isFinite(raw)) {
      if (format === 'currency') {
        try { return new Intl.NumberFormat('en-US', { style: 'currency', currency: column.currency ?? 'USD' }).format(raw) } catch { return formatNumber(raw) }
      }
      return format === 'percent' ? `${formatNumber(raw)}%` : formatNumber(raw)
    }
    const text = cellText(raw)
    if (text !== '' && RICH_MARKDOWN_CELL.test(text)) return <Markdown text={text} labels={labels} variant="compact" />
    return text
  }
  const rowElement = row => ({
    label: cellText(row[0]),
    detail: columns.slice(1).map((column, index) => {
      const text = cellText(row[index + 1])
      return text === '' ? '' : `${column.label} ${text}`
    }).filter(Boolean).join(' · '),
  })
  const cellClass = index => `${numeric[index] ? 'dvui-num' : ''}${frozen && index === 0 ? ' dvui-table-sticky' : ''}`.trim() || undefined
  return (
    <div className={`dvui-table-wrap${frozen ? ' dvui-table-frozen' : ''}`}>
      <div className="dvui-table">
        <table>
          <thead>
            <tr>
              {columns.map((column, index) => {
                const sorted = sort?.index === index ? (sort.desc ? 'descending' : 'ascending') : 'none'
                return (
                  <th key={column.key ?? index} scope="col" aria-sort={sortable ? sorted : undefined} className={cellClass(index)}>
                    {sortable
                      ? <button type="button" className="dvui-table-sort" onClick={() => sortBy(index)}>{column.label}<span aria-hidden="true">{sort?.index === index ? (sort.desc ? '↓' : '↑') : '↕'}</span></button>
                      : column.label}
                  </th>
                )
              })}
              {ask ? <th scope="col" className="dvui-ask-cell" /> : null}
            </tr>
          </thead>
          <tbody>
            {order.map(rowIndex => (
              <tr key={rowIndex} data-highlight={highlight.has(rowIndex) ? '' : undefined}>
                {columns.map((column, index) => <td key={column.key ?? index} className={cellClass(index)}>{renderCell(rawRows[rowIndex][index], column, index)}</td>)}
                {ask ? <td className="dvui-ask-cell"><AskButton ask={ask} element={rowElement(rawRows[rowIndex])} t={t} /></td> : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {caption !== '' ? <div className="dvui-caption">{caption}</div> : null}
    </div>
  )
}

function WidgetProgress({ node, lookup, t }) {
  const tone = resolve(node.tone, lookup)
  const toneAttr = TONES.includes(String(tone)) ? String(tone) : undefined
  const right = node.valueLabel !== undefined ? asText(resolve(node.valueLabel, lookup, '')) : undefined
  if (Array.isArray(node.segments) && node.segments.length > 0) {
    const parts = node.segments.map(segment => ({
      label: typeof segment?.label === 'string' ? segment.label : '',
      tone: typeof segment?.tone === 'string' ? segment.tone : undefined,
      value: Math.max(0, Number(resolve(segment?.value, lookup, 0)) || 0),
    }))
    const total = parts.reduce((sum, part) => sum + part.value, 0) || 1
    const summary = parts.map(part => `${part.label !== '' ? `${part.label} ` : ''}${Math.round((part.value / total) * 100)}%`).join(', ')
    return (
      <div className="dvui-progress dvui-progress-segmented" data-tone={toneAttr}>
        {node.label !== undefined || right !== undefined ? <span className="dvui-progress-label"><span>{node.label}</span>{right !== undefined ? <span>{right}</span> : null}</span> : null}
        <div className="dvui-progress-track dvui-progress-segments" role="img" aria-label={`${node.label ?? t('Progress')}: ${summary}`} aria-roledescription={t('Segmented bar')}>
          {parts.map((part, index) => <div key={index} className="dvui-progress-fill" data-tone={part.tone} style={{ flexGrow: part.value, flexBasis: 0 }} />)}
        </div>
        {parts.some(part => part.label !== '') ? <div className="dvui-progress-legend">{parts.filter(part => part.label !== '').map((part, index) => <span key={index}><i data-tone={part.tone} />{part.label} {Math.round((part.value / total) * 100)}%</span>)}</div> : null}
      </div>
    )
  }
  let percent
  if (node.percent !== undefined) percent = Number(resolve(node.percent, lookup, 0))
  else {
    const max = Number(resolve(node.max, lookup, 0))
    percent = max > 0 ? (Number(resolve(node.value, lookup, 0)) / max) * 100 : 0
  }
  percent = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0))
  const text = right ?? `${Math.round(percent)}%`
  if (node.variant === 'ring') {
    const size = 96
    const stroke = 10
    const radius = (size - stroke) / 2
    const circumference = 2 * Math.PI * radius
    return (
      <div className="dvui-progress dvui-progress-ring" data-tone={toneAttr}>
        <div className="dvui-progress-ring-figure">
          <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="progressbar" aria-valuenow={Math.round(percent)} aria-valuemin={0} aria-valuemax={100} aria-label={node.label ?? t('Progress')} aria-valuetext={text}>
            <circle className="dvui-progress-ring-track" cx={size / 2} cy={size / 2} r={radius} fill="none" strokeWidth={stroke} />
            <circle className="dvui-progress-ring-fill" cx={size / 2} cy={size / 2} r={radius} fill="none" strokeWidth={stroke} strokeLinecap="round" strokeDasharray={`${(circumference * percent) / 100} ${circumference}`} transform={`rotate(-90 ${size / 2} ${size / 2})`} />
          </svg>
          <span className="dvui-progress-ring-value">{text}</span>
        </div>
        {node.label !== undefined ? <span className="dvui-progress-label"><span>{node.label}</span></span> : null}
      </div>
    )
  }
  return (
    <div className="dvui-progress" data-tone={toneAttr}>
      <span className="dvui-progress-label"><span>{node.label}</span><span>{text}</span></span>
      <div className="dvui-progress-track" role="progressbar" aria-valuenow={Math.round(percent)} aria-valuemin={0} aria-valuemax={100} aria-label={node.label ?? t('Progress')} aria-valuetext={text}>
        <div className="dvui-progress-fill" data-incomplete={Math.round(percent) < 100 ? '' : undefined} style={{ width: `${percent}%` }} />
      </div>
    </div>
  )
}

function useMetricCountUp(value, enabled) {
  const canAnimate = enabled
    && typeof requestAnimationFrame === 'function'
    && !(typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches)
  const [shown, setShown] = useState(canAnimate ? 0 : value)
  const renderedValue = useRef(canAnimate ? 0 : value)
  useEffect(() => {
    if (!canAnimate) {
      if (renderedValue.current !== value) {
        renderedValue.current = value
        setShown(value)
      }
      return undefined
    }
    const from = renderedValue.current
    if (from === value) return undefined
    const decimals = Math.min(6, (String(value).split('.')[1] ?? '').length)
    const factor = decimals === 0 ? 1 : 10 ** decimals
    const started = performance.now()
    let frame = 0
    const tick = (now) => {
      const ratio = Math.min(1, (now - started) / 600)
      if (ratio >= 1) {
        if (renderedValue.current !== value) {
          renderedValue.current = value
          setShown(value)
        }
        return
      }
      const eased = 1 - (1 - ratio) ** 3
      const raw = from + (value - from) * eased
      const rounded = decimals === 0 ? Math.round(raw) : Math.round(raw * factor) / factor
      const next = rounded === 0 ? 0 : rounded
      if (next !== renderedValue.current) {
        renderedValue.current = next
        setShown(next)
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [value, canAnimate])
  return shown
}

function WidgetMetric({ node, lookup, t = english, noMotion = false }) {
  const tone = resolve(node.tone, lookup)
  const caption = node.caption === undefined ? '' : asText(resolve(node.caption, lookup, ''))
  const resolved = resolve(node.value, lookup, '—')
  const unit = node.unit === undefined ? '' : asText(resolve(node.unit, lookup, ''))
  const numeric = typeof resolved === 'number' && Number.isFinite(resolved)
  const counted = useMetricCountUp(numeric ? resolved : 0, numeric && !noMotion)
  const display = `${numeric ? grouped(counted) : asText(resolved)}${unit ? ` ${unit}` : ''}`
  const deltaValue = node.delta === undefined ? undefined : resolve(node.delta, lookup, undefined)
  const delta = typeof deltaValue === 'number' && Number.isFinite(deltaValue) ? deltaValue : undefined
  const deltaToneValue = resolve(node.deltaTone, lookup, undefined)
  const deltaTone = deltaToneValue === 'good' || deltaToneValue === 'bad' || deltaToneValue === 'neutral'
    ? deltaToneValue
    : delta === undefined ? undefined : delta > 0 ? 'good' : delta < 0 ? 'bad' : 'neutral'
  const deltaLabel = node.deltaLabel === undefined ? '' : asText(resolve(node.deltaLabel, lookup, ''))
  const trend = Array.isArray(node.trend) ? node.trend.map(item => Number(resolve(item, lookup, 0))).filter(item => Number.isFinite(item)) : []
  const trendParts = trend.length >= 2
    ? sparkline({
      kind: 'sparkline',
      categories: trend.map((_, index) => String(index)),
      series: [{ name: '', color: PALETTE[0], values: trend, type: 'bar' }],
      unit: '',
      stacked: false,
      annotations: [],
    }, 120).parts
    : null
  const targetValue = node.target === undefined ? undefined : resolve(node.target, lookup, undefined)
  const target = typeof targetValue === 'number' && Number.isFinite(targetValue) ? targetValue : undefined
  const attainment = target !== undefined && numeric && target !== 0 ? Math.round((resolved / target) * 100) : undefined
  return (
    <div className="dvui-metric dv-widget-metric" data-tone={TONES.includes(String(tone)) ? String(tone) : undefined}>
      <span className="dvui-metric-label dv-widget-metric-label">{node.label}</span>
      <span className="dvui-metric-value dv-widget-metric-value">{display}</span>
      {delta !== undefined ? (
        <span className="dvui-metric-delta" data-tone={deltaTone}>
          <span aria-hidden="true">{delta > 0 ? '▲' : delta < 0 ? '▼' : '■'}</span>
          {formatNumber(Math.abs(delta))}{deltaLabel !== '' ? ` ${deltaLabel}` : ''}
        </span>
      ) : null}
      {trendParts !== null ? <span className="dvui-metric-trend"><svg viewBox="0 0 120 44" role="img" aria-label={t('Trend')}>{trendParts}</svg></span> : null}
      {target !== undefined ? (
        <span className="dvui-metric-target">
          <span className="dvui-metric-target-bar"><i style={{ width: `${Math.max(0, Math.min(100, attainment ?? 0))}%` }} /></span>
          <span>{attainment === undefined ? `${formatNumber(target)}${unit ? ` ${unit}` : ''}` : t('{percent}% of {target}', { percent: attainment, target: `${formatNumber(target)}${unit ? ` ${unit}` : ''}` })}</span>
        </span>
      ) : null}
      {caption !== '' ? <span className="dvui-caption">{caption}</span> : null}
    </div>
  )
}

function WidgetCallout({ node, lookup, Markdown, labels }) {
  const tone = resolve(node.tone, lookup)
  return (
    <div className="dvui-callout dv-view-callout" data-tone={CALLOUT_TONES.includes(String(tone)) ? String(tone) : 'info'}>
      <span className="dvui-callout-icon" aria-hidden="true"><InfoIcon /></span>
      <div><Markdown text={asText(resolve(node.text, lookup, ''))} labels={labels} variant="compact" /></div>
    </div>
  )
}

export function sourceHost(url) {
  try { return new URL(url).hostname.replace(/^www\./, '') } catch { return '' }
}

function WidgetSources({ node, t }) {
  const items = sourcesOf(node)
  if (node.numbered !== true) {
    return (
      <div className="dvui-sources" role="list" aria-label={t('Sources')}>
        {items.map((item, index) => (
          <a key={`${item.url}-${index}`} role="listitem" className="dvui-source" href={item.url} target="_blank" rel="noopener noreferrer" title={item.url}>
            <LinkIcon />{item.label}
          </a>
        ))}
      </div>
    )
  }
  const anchor = typeof node.id === 'string' ? node.id.replace(/[\s#]/g, '') : ''
  return (
    <div className="dvui-sources dvui-sources-numbered" role="list" aria-label={t('Sources')}>
      {items.map((item, index) => {
        const host = sourceHost(item.url)
        return (
          <a key={`${item.url}-${index}`} id={anchor !== '' ? `dvui-source-${anchor}-${index + 1}` : undefined} role="listitem" className="dvui-source" href={item.url} target="_blank" rel="noopener noreferrer">
            <span className="dvui-source-number">{index + 1}</span>
            <span className="dvui-source-label">{item.label}</span>
            {host !== '' ? <span className="dvui-source-domain">{host}</span> : null}
            <span className="dvui-source-preview" role="tooltip"><b>{item.label}</b>{host !== '' ? <span>{host}</span> : null}<span>{item.url}</span></span>
          </a>
        )
      })}
    </div>
  )
}

const STEP_STATUSES = new Set(['done', 'active', 'blocked', 'pending'])
const STEP_LABEL = {
  active: { color: 'var(--dsw-alias-label-primary)', fontWeight: 600 },
  blocked: { color: 'var(--dsw-alias-state-error-primary)' },
  pending: { color: 'var(--dsw-alias-label-secondary)' },
  done: { color: 'var(--dsw-alias-label-primary)' },
}

function WidgetSteps({ node, lookup, t }) {
  const items = stepsOf(node)
  return (
    <ol className="dvui-steps" role="list" aria-label={t('Steps')} aria-live="polite" style={{ display: 'flex', flexDirection: 'column', gap: 2, margin: 0, padding: 0, listStyle: 'none' }}>
      {items.map((item, index) => {
        const status = resolve(item.status, lookup, 'pending')
        const state = typeof status === 'string' && STEP_STATUSES.has(status) ? status : 'pending'
        const detail = item.detail === undefined ? '' : asText(resolve(item.detail, lookup, ''))
        const time = item.time === undefined ? '' : asText(resolve(item.time, lookup, ''))
        const last = index === items.length - 1
        return (
          <li key={`${item.label}-${index}`} className="dvui-step" data-status={state} aria-current={state === 'active' ? 'step' : undefined} style={{ display: 'flex', gap: 10, minWidth: 0 }}>
            <span aria-hidden="true" style={{ flex: 'none', width: 12, display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
              <span className="dvui-step-dot" style={{ flex: 'none', width: 9, height: 9, marginTop: 6, borderRadius: '50%' }} />
              {last ? null : <span className="dvui-step-line" style={{ flex: '1 1 auto', minHeight: 8, margin: '2px 0 -2px' }} />}
            </span>
            <span style={{ flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1, paddingBottom: last ? 0 : 10 }}>
              <span style={{ fontSize: 13, lineHeight: '20px', fontWeight: 500, overflowWrap: 'anywhere', ...STEP_LABEL[state] }}>
                {item.label}{time !== '' ? <span className="dvui-step-time">{time}</span> : null}
              </span>
              {detail === '' ? null : node.collapsible === true
                ? <details className="dvui-step-detail"><summary>{t('Details')}</summary><span className="dvui-option-desc">{detail}</span></details>
                : <span className="dvui-option-desc">{detail}</span>}
            </span>
          </li>
        )
      })}
    </ol>
  )
}

function InputHead({ id, label, value }) {
  return (
    <div className="dvui-input-head">
      <label htmlFor={id} className="dvui-input-label">{label}</label>
      {value !== undefined ? <output htmlFor={id} className="dvui-input-value">{value}</output> : null}
    </div>
  )
}
const numericBound = bound => (typeof bound === 'number' && Number.isFinite(bound) ? bound : typeof bound === 'string' && bound.trim() !== '' && Number.isFinite(Number(bound)) ? Number(bound) : undefined)

function SliderInput({ node, ctx }) {
  const id = useId()
  const value = Number(ctx.values[node.id])
  const min = numericBound(resolve(node.min, ctx.lookup, undefined))
  const max = numericBound(resolve(node.max, ctx.lookup, undefined))
  const rawPercent = min !== undefined && max !== undefined && max > min && Number.isFinite(value) ? ((value - min) / (max - min)) * 100 : 0
  const percent = Math.max(0, Math.min(100, rawPercent))
  return (
    <div className="dvui-input-row">
      <InputHead id={id} label={node.label} value={withUnit(grouped(value), node.unit)} />
      <input
        id={id}
        type="range"
        className="dvui-range"
        min={min}
        max={max}
        step={node.step ?? 'any'}
        value={value}
        disabled={ctx.locked}
        style={{ '--_dvui-fill': `${percent}%` }}
        onChange={event => ctx.setInput(node.id, Number(event.target.value))}
      />
    </div>
  )
}

function NumberInput({ node, ctx }) {
  const id = useId()
  const [draft, setDraft] = useState(null)
  const value = ctx.values[node.id]
  const min = numericBound(resolve(node.min, ctx.lookup, undefined))
  const max = numericBound(resolve(node.max, ctx.lookup, undefined))
  return (
    <div className="dvui-input-row">
      <InputHead id={id} label={node.label} />
      <span className="dvui-number">
        <input
          id={id}
          className="dvui-input"
          type="number"
          inputMode="decimal"
          value={draft ?? asText(value)}
          min={min}
          max={max}
          step={node.step ?? 'any'}
          disabled={ctx.locked}
          onChange={(event) => {
            const raw = event.target.value
            setDraft(raw)
            const next = Number(raw)
            if (raw.trim() === '' || !Number.isFinite(next) || (min !== undefined && next < min) || (max !== undefined && next > max)) return
            ctx.setInput(node.id, next)
          }}
          onBlur={() => setDraft(null)}
        />
        {node.unit ? <span className="dvui-unit">{node.unit}</span> : null}
      </span>
    </div>
  )
}

function ChoiceInput({ node, ctx, t }) {
  const labelId = useId()
  const options = optionsOf(node)
  const declaredValues = useMemo(() => new Set(options.map(choiceValue)), [options])
  const current = ctx.values[node.id]
  const multi = node.multi === true
  const allowCustom = node.allowCustom === true
  const customPlaceholder = node.customPlaceholder ?? t('Other…')
  const initialCustom = multi
    ? (Array.isArray(current) ? current.find(item => !declaredValues.has(item)) : undefined)
    : (current !== undefined && !declaredValues.has(current) ? current : undefined)
  const [customDraft, setCustomDraft] = useState(() => (typeof initialCustom === 'string' ? initialCustom : ''))

  if (multi) {
    const list = Array.isArray(current) ? current : []
    const committedCustom = list.find(item => !declaredValues.has(item))
    const customChecked = committedCustom !== undefined
    const toggleDeclared = (val) => {
      const next = list.includes(val) ? list.filter(item => item !== val) : [...list, val]
      ctx.setInput(node.id, next)
    }
    const updateCustom = (raw) => {
      setCustomDraft(raw)
      const base = list.filter(item => declaredValues.has(item))
      const trimmed = raw.trim()
      if (trimmed === '') ctx.setInput(node.id, base)
      else if (declaredValues.has(trimmed)) ctx.setInput(node.id, base.includes(trimmed) ? base : [...base, trimmed])
      else ctx.setInput(node.id, [...base, trimmed])
    }
    return (
      <div className="dvui-input-row">
        <span className="dvui-input-label" id={labelId}>{node.label}</span>
        <div className="dvui-checks" role="group" aria-labelledby={labelId}>
          {options.map((option) => {
            const val = choiceValue(option)
            const checked = list.includes(val)
            return (
              <button key={option.label} type="button" role="checkbox" className="dvui-check-option" aria-checked={checked} disabled={ctx.locked} onClick={() => toggleDeclared(val)}>
                <span className="dvui-check-box" aria-hidden="true">{checked ? <CheckIcon /> : null}</span>
                <span>{option.label}</span>
              </button>
            )
          })}
          {allowCustom ? (
            <div className="dvui-custom-row">
              <button
                type="button"
                role="checkbox"
                className="dvui-check-option"
                aria-checked={customChecked}
                aria-label={customPlaceholder}
                disabled={ctx.locked}
                onClick={() => {
                  const base = list.filter(item => declaredValues.has(item))
                  if (customChecked) ctx.setInput(node.id, base)
                  else if (customDraft.trim() !== '') ctx.setInput(node.id, [...base, customDraft.trim()])
                }}
              >
                <span className="dvui-check-box" aria-hidden="true">{customChecked ? <CheckIcon /> : null}</span>
              </button>
              <input
                type="text"
                className="dvui-input dvui-custom-input"
                value={customDraft}
                disabled={ctx.locked}
                placeholder={customPlaceholder}
                aria-label={customPlaceholder}
                onChange={event => updateCustom(event.target.value)}
              />
            </div>
          ) : null}
        </div>
      </div>
    )
  }

  const onRadioKey = (event) => {
    const tag = event.target?.tagName
    if (ctx.locked || tag === 'INPUT' || tag === 'TEXTAREA') return
    const delta = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 0
    if (delta === 0) return
    const radios = [...event.currentTarget.querySelectorAll('[role="radio"]:not(:disabled)')]
    if (radios.length === 0) return
    const currentIndex = radios.indexOf(event.target)
    const nextIndex = ((currentIndex === -1 ? 0 : currentIndex) + delta + radios.length) % radios.length
    event.preventDefault()
    radios[nextIndex]?.focus()
    if (nextIndex < options.length) ctx.setInput(node.id, choiceValue(options[nextIndex]))
    else if (customDraft.trim() !== '') ctx.setInput(node.id, customDraft.trim())
  }

  if (allowCustom) {
    const isCustom = current !== undefined && !declaredValues.has(current)
    const activeDeclared = options.findIndex(option => choiceValue(option) === current)
    const focusIndex = isCustom ? options.length : (activeDeclared >= 0 ? activeDeclared : 0)
    return (
      <div className="dvui-input-row">
        <span className="dvui-input-label" id={labelId}>{node.label}</span>
        <div className="dvui-radios" role="radiogroup" aria-labelledby={labelId} onKeyDown={onRadioKey}>
          {options.map((option, index) => (
            <button key={option.label} type="button" role="radio" className="dvui-radio" tabIndex={index === focusIndex ? 0 : -1} aria-checked={choiceValue(option) === current} disabled={ctx.locked} onClick={() => ctx.setInput(node.id, choiceValue(option))}>
              <span className="dvui-radio-dot" aria-hidden="true" />{option.label}
            </button>
          ))}
          <div className="dvui-custom-row">
            <button
              type="button"
              role="radio"
              className="dvui-radio"
              tabIndex={options.length === focusIndex ? 0 : -1}
              aria-checked={isCustom}
              aria-label={customPlaceholder}
              disabled={ctx.locked}
              onClick={() => { if (customDraft.trim() !== '') ctx.setInput(node.id, customDraft.trim()) }}
            >
              <span className="dvui-radio-dot" aria-hidden="true" />
            </button>
            <input
              type="text"
              className="dvui-input dvui-custom-input"
              value={customDraft}
              disabled={ctx.locked}
              placeholder={customPlaceholder}
              aria-label={customPlaceholder}
              onFocus={() => { if (!ctx.locked && customDraft.trim() !== '') ctx.setInput(node.id, customDraft.trim()) }}
              onChange={(event) => {
                const raw = event.target.value
                setCustomDraft(raw)
                if (raw.trim() !== '') ctx.setInput(node.id, raw.trim())
              }}
            />
          </div>
        </div>
      </div>
    )
  }

  const side = options.length <= 5 && options.every(option => [...option.label].length <= 16)
  const activeRadio = Math.max(0, options.findIndex(option => choiceValue(option) === current))
  return (
    <div className="dvui-input-row">
      <span className="dvui-input-label" id={labelId}>{node.label}</span>
      {side
        ? (
          <Segmented label={node.label ?? ''} value={options.findIndex(option => choiceValue(option) === current)} className="dvui-choice-seg dv-view-seg">
            {options.map(option => (
              <button key={option.label} type="button" aria-pressed={choiceValue(option) === current} disabled={ctx.locked} onClick={() => ctx.setInput(node.id, choiceValue(option))}>
                {option.label}
              </button>
            ))}
          </Segmented>
        )
        : (
          <div className="dvui-radios" role="radiogroup" aria-labelledby={labelId} onKeyDown={onRadioKey}>
            {options.map((option, index) => (
              <button key={option.label} type="button" role="radio" className="dvui-radio" tabIndex={index === activeRadio ? 0 : -1} aria-checked={choiceValue(option) === current} disabled={ctx.locked} onClick={() => ctx.setInput(node.id, choiceValue(option))}>
                <span className="dvui-radio-dot" aria-hidden="true" />{option.label}
              </button>
            ))}
          </div>
        )}
    </div>
  )
}

function ToggleInput({ node, ctx }) {
  const on = ctx.values[node.id] === true
  return (
    <div className="dvui-toggle">
      <span className="dvui-input-label">{node.label}</span>
      <button type="button" role="switch" className="dvui-switch" aria-checked={on} aria-label={node.label} disabled={ctx.locked} onClick={() => ctx.setInput(node.id, !on)}>
        <span className="dvui-switch-knob" aria-hidden="true" />
      </button>
    </div>
  )
}

function TextInput({ node, ctx }) {
  const id = useId()
  const readOnly = node.readOnly === true
  const value = asText(ctx.values[node.id] ?? '')
  const shared = {
    id,
    className: 'dvui-input',
    value,
    autoComplete: 'off',
    spellCheck: false,
    placeholder: node.placeholder,
    maxLength: typeof node.maxLength === 'number' ? node.maxLength : undefined,
    readOnly: ctx.locked || readOnly,
    'aria-label': node.label,
    onChange: (event) => { if (!readOnly) ctx.setInput(node.id, event.target.value) },
    onKeyDown: (event) => {
      const send = node.multiline === true ? event.metaKey || event.ctrlKey : true
      if (event.key !== 'Enter' || !send || event.nativeEvent?.isComposing || ctx.submitPrimary === undefined) return
      event.preventDefault()
      ctx.submitPrimary()
    },
  }
  return (
    <div className="dvui-input-row">
      <InputHead id={id} label={node.label} />
      {node.multiline === true
        ? <textarea {...shared} rows={Math.min(10, Math.max(3, (value.match(/\n/g)?.length ?? 0) + 1))} />
        : <input {...shared} type="text" />}
    </div>
  )
}

function BadgeNode({ node, lookup }) {
  const tone = resolve(node.tone, lookup)
  return <span className="dvui-badge" data-tone={typeof tone === 'string' && BADGE_TONES.has(tone) ? tone : undefined}>{asText(resolve(node.text, lookup, ''))}</span>
}

function CardImage({ src, alt, caption, t, resolveImage }) {
  const remote = /^https:\/\//i.test(src)
  const [url, setUrl] = useState(remote ? src : undefined)
  const [failed, setFailed] = useState(false)
  const [readerTick, setReaderTick] = useState(0)
  useEffect(() => subscribeWorkspaceImageReader(() => setReaderTick(tick => tick + 1)), [])
  useEffect(() => {
    setFailed(false)
    if (remote) { setUrl(src); return undefined }
    setUrl(undefined)
    if (resolveImage === undefined) { setFailed(true); return undefined }
    let live = true
    void Promise.resolve(resolveImage(src)).then(
      (next) => { if (live) { setUrl(next); setFailed(next === undefined) } },
      () => { if (live) setFailed(true) },
    )
    return () => { live = false }
  }, [src, remote, resolveImage, readerTick])
  return (
    <figure className="dvui-image">
      {failed
        ? <div className="dvui-image-fallback" role="img" aria-label={alt}>{alt || t('Image unavailable')}</div>
        : url === undefined ? null
          : <img className="dvui-image-img" src={url} alt={alt} loading="lazy" onError={() => setFailed(true)} />}
      {caption ? <figcaption className="dvui-caption">{caption}</figcaption> : null}
    </figure>
  )
}

function ImageNode({ node, lookup, t, resolveImage }) {
  const caption = node.caption === undefined ? '' : asText(resolve(node.caption, lookup, ''))
  return <CardImage src={String(node.src ?? '')} alt={typeof node.alt === 'string' ? node.alt : ''} caption={caption} t={t} resolveImage={resolveImage} />
}

function ChildSlots({ node, ctx, Markdown, labels, t, path, skeletons }) {
  const children = node.children ?? []
  const slots = skeletons(path)
  const drawn = []
  for (let position = 0, cursor = 0; position < children.length + slots.length; position += 1) {
    if (cursor < slots.length && slots[cursor].index === position) {
      drawn.push(<ViewSkeleton key={`skeleton-${position}`} shape={slots[cursor].shape} />)
      cursor += 1
      continue
    }
    const index = position - cursor
    const child = children[index]
    if (child === undefined) continue
    drawn.push(<WidgetNode key={child.id ?? `${child.type}-${position}`} node={child} ctx={ctx} Markdown={Markdown} labels={labels} t={t} path={[...path, index]} skeletons={skeletons} />)
  }
  return <Fragment>{drawn}</Fragment>
}

function TabsNode({ node, ctx, Markdown, labels, t, path, skeletons }) {
  const children = node.children ?? []
  const slots = skeletons(path)
  const total = children.length + slots.length
  const [picked, setPicked] = useState(0)
  const current = Math.min(picked, Math.max(0, total - 1))
  const base = useId()
  const list = useRef(null)
  const panels = []
  for (let position = 0, cursor = 0; position < total; position += 1) {
    if (cursor < slots.length && slots[cursor].index === position) {
      panels.push({ title: '', body: <ViewSkeleton shape={slots[cursor].shape} /> })
      cursor += 1
      continue
    }
    const index = position - cursor
    const child = children[index]
    if (child === undefined) continue
    panels.push({
      title: child.label ?? String(position + 1),
      body: <WidgetNode key={child.id ?? `${child.type}-${position}`} node={child} ctx={ctx} Markdown={Markdown} labels={labels} t={t} path={[...path, index]} skeletons={skeletons} />,
    })
  }
  const move = (event) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }
    const at = event.key === 'Home' ? 0
      : event.key === 'End' ? total - 1
        : step[event.key] === undefined ? undefined
          : (current + step[event.key] + total) % total
    if (at === undefined) return
    event.preventDefault()
    setPicked(at)
    list.current?.querySelectorAll('[role=tab]')?.[at]?.focus()
  }
  return (
    <div className="dvui-tabs">
      <div className="dvui-tablist" role="tablist" aria-label={node.label ?? t('Tabs')} ref={list} onKeyDown={move}>
        {panels.map((panel, index) => (
          <button
            key={index}
            type="button"
            role="tab"
            className="dvui-tab"
            id={`${base}-tab-${index}`}
            aria-selected={index === current}
            aria-controls={`${base}-panel-${index}`}
            tabIndex={index === current ? 0 : -1}
            onClick={() => setPicked(index)}
          >
            {panel.title}
          </button>
        ))}
      </div>
      {panels.map((panel, index) => (
        <div
          key={index}
          className="dvui-tabpanel"
          role="tabpanel"
          id={`${base}-panel-${index}`}
          aria-labelledby={`${base}-tab-${index}`}
          tabIndex={0}
          hidden={index !== current}
        >
          {panel.body}
        </div>
      ))}
    </div>
  )
}

function WidgetNode({ node, ctx, Markdown, labels, t, path, skeletons }) {
  const { lookup } = ctx
  switch (node.type) {
    case 'stack':
    case 'row':
      return (
        <div className={node.type === 'row' ? 'dvui-row' : 'dvui-stack dv-widget-stack'}>
          <ChildSlots node={node} ctx={ctx} Markdown={Markdown} labels={labels} t={t} path={path} skeletons={skeletons} />
        </div>
      )
    case 'tabs': return <TabsNode node={node} ctx={ctx} Markdown={Markdown} labels={labels} t={t} path={path} skeletons={skeletons} />
    case 'text': {
      const text = <Markdown text={asText(resolve(node.text, lookup, ''))} labels={labels} variant="compact" />
      return node.tone === 'muted' ? <div className="dvui-muted">{text}</div> : text
    }
    case 'metric': return <WidgetMetric node={node} lookup={lookup} t={t} noMotion={ctx.noMotion} />
    case 'badge': return <BadgeNode node={node} lookup={lookup} />
    case 'image': return <ImageNode node={node} lookup={lookup} t={t} resolveImage={ctx.resolveImage} />
    case 'table': return <WidgetTable node={node} lookup={lookup} Markdown={Markdown} labels={labels} ask={ctx.ask} t={t} />
    case 'chart': return <WidgetChart node={node} lookup={lookup} selected={node.kind === 'scatter' && node.id ? ctx.values[node.id] : undefined} setInput={ctx.setInput} editable={ctx.editable} registerChart={ctx.registerChart} refreshCharts={ctx.refreshCharts} t={t} ask={ctx.ask} />
    case 'progress': return <WidgetProgress node={node} lookup={lookup} t={t} />
    case 'callout': return <WidgetCallout node={node} lookup={lookup} Markdown={Markdown} labels={labels} />
    case 'sources': return <WidgetSources node={node} t={t} />
    case 'steps': return <WidgetSteps node={node} lookup={lookup} t={t} />
    case 'slider': return <SliderInput node={node} ctx={ctx} />
    case 'number': return <NumberInput node={node} ctx={ctx} />
    case 'choice': return <ChoiceInput node={node} ctx={ctx} t={t} />
    case 'toggle': return <ToggleInput node={node} ctx={ctx} />
    case 'input': return <TextInput node={node} ctx={ctx} />
    case 'html': return <HtmlFrame node={node} t={t} />
    case 'confirm': return ctx.settled || (!ctx.onSubmit && !ctx.onFillDraft) ? <SettledConfirm node={node} answer={ctx.answer} t={t} /> : <ConfirmInput node={node} ctx={ctx} t={t} />
    case 'form': return ctx.settled || (!ctx.onSubmit && !ctx.onFillDraft) ? <SettledForm node={node} answer={ctx.answer} t={t} /> : <FormInput node={node} ctx={ctx} t={t} />
    case 'submit': return ctx.settled || ctx.closed ? null : (
      <div className="dvui-actions dv-q-foot">
        {ctx.footStart ? <div className="dv-q-foot-start">{ctx.footStart}</div> : null}
        {ctx.onFillDraft ? (
          <ActionButton host={ctx.ButtonComponent} primary={!directAnswer(ctx)} disabled={ctx.fillLocked} onClick={() => ctx.onFillDraft?.(node.id, {})}>
            {directAnswer(ctx) ? t('Fill composer') : node.label || t('Fill composer')}
          </ActionButton>
        ) : null}
        {directAnswer(ctx) ? (
          <ActionButton host={ctx.ButtonComponent} primary disabled={ctx.answerLocked} onClick={() => ctx.onSubmit?.(node.id, {})}>
            {node.label || t('Send')}
          </ActionButton>
        ) : null}
      </div>
    )
    case 'options': return ctx.settled || (!ctx.onSubmit && !ctx.onFillDraft) ? <SettledOptions node={node} answer={ctx.answer} t={t} /> : <OptionsInput node={node} ctx={ctx} t={t} />
    case 'math':
    case 'flow':
    case 'map':
      return <RichNode node={node} lookup={lookup} setInput={ctx.setInput} editable={ctx.editable} t={t} ask={ctx.ask} />
    default: return null
  }
}

export function WidgetView({
  view,
  onSubmit,
  onFillDraft,
  settled = false,
  closed = false,
  answer = null,
  busy = false,
  keys,
  footStart = null,
  ButtonComponent,
  registerChart,
  refreshCharts,
  t: tProp,
  labels: labelsProp,
  Markdown: MarkdownProp,
  values: controlled,
  onValuesChange,
  skeletons,
  resolveImage,
  ask,
  scopeRef,
  noMotion = false,
}) {
  const ui = useViewUi()
  const t = tProp ?? ui.t ?? english
  const Markdown = MarkdownProp !== undefined ? MarkdownProp : (Object.hasOwn(ui, 'Markdown') ? ui.Markdown : FallbackMarkdown)
  const labels = labelsProp ?? { code: { copyLabel: t('Copy'), copiedLabel: t('Copied') }, footnotes: t('Footnotes') }
  const skeletonAt = useMemo(() => skeletonLookup(skeletons), [skeletons])
  const inputs = useMemo(() => viewInputs(view), [view])
  const [localValues, setLocalValues] = useState(() => Object.fromEntries(inputs.map(node => [node.id, inputDefault(node)])))
  const touched = useRef(new Set())
  const declared = useRef(new Map(inputs.map(node => [node.id, inputDefault(node)])))
  const supplied = controlled ?? localValues
  const values = useMemo(() => Object.fromEntries(inputs.map(node => [
    node.id,
    supplied && Object.hasOwn(supplied, node.id) ? supplied[node.id] : inputDefault(node),
  ])), [inputs, supplied])
  const valueRef = useRef(values)
  valueRef.current = values
  useEffect(() => {
    const next = { ...valueRef.current }
    let changed = false
    for (const node of inputs) {
      const id = node.id
      const fresh = inputDefault(node)
      const known = declared.current.has(id)
      const seen = declared.current.get(id)
      declared.current.set(id, fresh)
      if (known && (touched.current.has(id) || sameDefault(seen, fresh))) continue
      next[id] = fresh
      changed = true
    }
    if (!changed) return
    valueRef.current = next
    setLocalValues(next)
  }, [inputs])
  const changeRef = useRef(onValuesChange)
  changeRef.current = onValuesChange
  const setInput = useCallback((id, value) => {
    const next = { ...valueRef.current }
    const math = inputs.find(node => node.type === 'math' && node.mathPoints?.some(point => `${point.id}X` === id || `${point.id}Y` === id))
    const point = math?.mathPoints?.find(item => `${item.id}X` === id || `${item.id}Y` === id)
    if (math?.id && point) {
      const previous = next[math.id] !== null && typeof next[math.id] === 'object' && !Array.isArray(next[math.id])
        ? next[math.id] : mathDefaults(math)
      const prevPair = Array.isArray(previous[point.id]) ? previous[point.id] : [point.x, point.y]
      const axis = `${point.id}X` === id ? 0 : 1
      if (Object.is(prevPair[axis], value)) return
      const pair = [...prevPair]
      pair[axis] = value
      next[math.id] = { ...previous, [point.id]: pair }
      touched.current.add(math.id)
    } else {
      next[id] = value
      touched.current.add(id)
    }
    valueRef.current = next
    setLocalValues(next)
    changeRef.current?.(next)
  }, [inputs])
  const sent = answer?.values?.inputs
  const current = (settled || closed) && sent !== null && typeof sent === 'object' ? { ...values, ...sent } : values
  const withInputs = extra => (inputs.length > 0 ? { ...extra, inputs: current } : extra)
  const direct = closed ? undefined : onSubmit
  const draft = closed ? undefined : onFillDraft
  const submit = direct === undefined ? undefined : (action, extra) => direct(action, withInputs(extra))
  const fill = draft === undefined ? undefined : (action, extra) => draft(action, withInputs(extra))
  const editable = !settled && !closed && !busy && (submit !== undefined || fill !== undefined || hasInputs(view))
  const primaryId = useMemo(() => {
    const found = []
    const visit = (node) => {
      if (found.length > 0) return
      if (node.type === 'submit' && node.id) { found.push(node.id); return }
      for (const child of node.children ?? []) visit(child)
    }
    visit(view)
    return found[0]
  }, [view])
  const submitPrimary = primaryId === undefined || (submit === undefined && fill === undefined)
    ? undefined
    : () => { (submit ?? fill)(primaryId, {}) }
  const useKeys = keys !== undefined ? keys : (direct !== undefined && draft === undefined)
  const ctx = {
    onSubmit: submit,
    onFillDraft: fill,
    submitPrimary,
    settled,
    closed,
    answer,
    busy,
    editable,
    keys: useKeys,
    footStart: settled ? null : footStart,
    lookup: viewScope(view, current),
    values: current,
    ButtonComponent,
    locked: settled || closed || busy,
    answerLocked: settled || busy || submit === undefined,
    fillLocked: settled || busy || fill === undefined,
    setInput,
    registerChart,
    refreshCharts,
    resolveImage,
    ask,
    noMotion,
  }
  if (scopeRef !== undefined) scopeRef.current = ctx.lookup
  return <WidgetNode node={view} ctx={ctx} Markdown={Markdown} labels={labels} t={t} path={ROOT_PATH} skeletons={skeletonAt} />
}

export function ViewMenuList({ charts, pick, t: tProp }) {
  const ui = useViewUi()
  const t = tProp ?? ui.t ?? english
  const runPick = fn => (pick ? pick(fn) : fn)
  return (
    <div className="dv-menu dv-view-menu" role="menu">
      {charts.map((chart, index) => (
        <Fragment key={index}>
          {charts.length > 1 ? (
            <Fragment>
              {index > 0 ? <div className="dv-menu-sep" role="separator" /> : null}
              <div className="dv-view-menu-label">{chart.label ?? t('Chart {n}', { n: index + 1 })}</div>
            </Fragment>
          ) : null}
          <button type="button" role="menuitem" onClick={runPick(chart.toggleTable)}>
            <TableIcon />{chart.asTable ? t('View as chart') : t('View as table')}
          </button>
          <button type="button" role="menuitem" onClick={runPick(chart.copy)}>
            <CopyIcon />{t('Copy data')}
          </button>
          {typeof chart.save === 'function' ? (
            <button type="button" role="menuitem" onClick={runPick(chart.save)}>
              <DownloadIcon />{t('Download image')}
            </button>
          ) : null}
        </Fragment>
      ))}
    </div>
  )
}

function useChartHandles() {
  const [, bump] = useState(0)
  const charts = useRef(new Map())
  const refreshCharts = useCallback(() => bump(value => value + 1), [])
  const registerChart = useCallback((key, handle) => {
    charts.current.set(key, handle)
    refreshCharts()
    return () => { charts.current.delete(key); refreshCharts() }
  }, [refreshCharts])
  return { charts: [...charts.current.values()], registerChart, refreshCharts }
}

function ViewMenu({ charts, t }) {
  const [open, setOpen] = useState(false)
  const root = useRef(null)
  useEffect(() => {
    if (!open) return undefined
    const away = (event) => { if (!root.current?.contains(event.target)) setOpen(false) }
    const key = (event) => { if (event.key === 'Escape') setOpen(false) }
    document.addEventListener('pointerdown', away, true)
    document.addEventListener('keydown', key)
    return () => { document.removeEventListener('pointerdown', away, true); document.removeEventListener('keydown', key) }
  }, [open])
  const pick = run => () => { setOpen(false); run() }
  return (
    <div ref={root} className="dvui-tools dv-view-tools" data-open={open ? '' : undefined}>
      <button type="button" className="dvui-more dv-view-more" aria-label={t('Chart options')} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        <DotsIcon />
      </button>
      {open ? <ViewMenuList charts={charts} pick={pick} t={t} /> : null}
    </div>
  )
}

export function LegacyViewCard({ legacy, t = english, children }) {
  const heading = legacy.title || t('Legacy component card')
  return (
    <div className="dvui-view dvui-legacy" role="group" aria-label={heading}>
      <div className="dvui-head">
        <p className="dvui-title">{heading}</p>
        <div className="dvui-legacy-badges">
          {legacy.types.map(kind => <span key={kind} className="dvui-badge" data-tone="neutral">{kind}</span>)}
        </div>
      </div>
      <p className="dvui-local-note" role="note">{t('This card uses a retired component and is shown as a read-only summary.')}</p>
      {legacy.summaryLines.length > 0 ? (
        <ul className="dvui-legacy-summary">
          {legacy.summaryLines.map((line, index) => <li key={index}>{line}</li>)}
        </ul>
      ) : null}
      {children ?? (legacy.raw !== '' ? <details className="dvui-fence-source"><summary>{t('View original source')}</summary><pre className="dvui-unknown">{legacy.raw}</pre></details> : null)}
    </div>
  )
}

export function WidgetCard({
  title = '',
  view,
  onSubmit,
  onFillDraft,
  onAsk,
  onDismiss,
  busy = false,
  settled = false,
  closed = false,
  embedded = false,
  answer = null,
  t: tProp,
  labels: labelsProp,
  Markdown: MarkdownProp,
  localOnly = false,
  localNote,
  ButtonComponent,
  values,
  onValuesChange,
  skeletons,
  streaming = false,
  resolveImage,
  actions,
  noMotion = false,
}) {
  const ui = useViewUi()
  const t = tProp ?? ui.t ?? english
  const Markdown = MarkdownProp !== undefined ? MarkdownProp : (Object.hasOwn(ui, 'Markdown') ? ui.Markdown : FallbackMarkdown)
  const labels = labelsProp ?? { code: { copyLabel: t('Copy'), copiedLabel: t('Copied') }, footnotes: t('Footnotes') }
  const titleId = useId()
  const { charts, registerChart, refreshCharts } = useChartHandles()
  const scopeRef = useRef(undefined)
  const [note, setNote] = useState(undefined)
  const flashTimer = useRef(undefined)
  const copyable = actions?.copyMarkdown === true && hasTabular(view)
  const flash = (text) => {
    if (flashTimer.current !== undefined) clearTimeout(flashTimer.current)
    setNote(text)
    flashTimer.current = setTimeout(() => { flashTimer.current = undefined; setNote(undefined) }, 1600)
  }
  useEffect(() => () => { if (flashTimer.current !== undefined) clearTimeout(flashTimer.current) }, [])
  const copyMarkdown = () => {
    const text = cardMarkdown(view, t, scopeRef.current ?? viewScope(view))
    if (text === '') { flash(t('This card has no table data to copy.')); return }
    const written = navigator.clipboard?.writeText(text)
    if (written === undefined) { flash(t('Copy failed')); return }
    void written.then(() => { flash(t('Copied')) }).catch(() => { flash(t('Copy failed')) })
  }
  const ask = useMemo(() => (onAsk === undefined ? undefined : (element) => {
    const text = followupText(title, element, t)
    if (text !== undefined) onAsk(text)
  }), [onAsk, title, t])
  const collapsible = settled && !closed && answer !== null
  const [expanded, setExpanded] = useState(false)
  useEffect(() => { setExpanded(false) }, [answer?.id, answer?.revision])
  const framed = hasType(view, FRAMED_TYPES)
  const selfFramed = !title && !onDismiss && (view.type === 'callout' || view.type === 'sources')
  const showHead = Boolean(title || onDismiss || charts.length > 0 || copyable)
  const toolsOnlyHead = !title && !onDismiss && (charts.length > 0 || copyable)
  const streamed = useRef(false)
  if (streaming) streamed.current = true
  return (
    <div
      className={`dvui-view ${framed ? 'dvui-framed' : 'dvui-bare'}${selfFramed ? ' dvui-bare-inline' : ''}${settled ? ' dvui-settled' : ''}${closed ? ' dvui-closed' : ''}${embedded ? ' dvui-embedded' : ''}${collapsible && !expanded ? ' dvui-collapsed' : ''}`}
      data-dvui-streaming={streaming ? '' : undefined}
      data-dvui-instant={streamed.current ? '' : undefined}
      role="group"
      aria-labelledby={title ? titleId : undefined}
      aria-label={title ? undefined : t('View')}
      aria-busy={busy || undefined}
    >
      {collapsible && answer ? (
        <button type="button" className="dvui-settled-bar" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
          <span className="dvui-settled-check" aria-hidden="true"><CheckIcon /></span>
          <span className="dvui-settled-text">{settledCardSummary(title, view, answer, t)}</span>
          <span className="dvui-settled-toggle">{expanded ? t('Collapse') : t('Expand')}</span>
        </button>
      ) : null}
      {showHead ? (
        <div className={`dvui-head${toolsOnlyHead ? ' dvui-head-tools-only' : ''}`}>
          {title ? <p className="dvui-title" id={titleId}>{title}</p> : null}
          {copyable ? <button type="button" className="dvui-icon-action" aria-label={t('Copy as Markdown table')} onClick={copyMarkdown}><CopyIcon /></button> : null}
          {charts.length > 0 ? <ViewMenu charts={charts} t={t} /> : null}
          {onDismiss ? <button type="button" className="dvui-dismiss" aria-label={t('Dismiss view')} onClick={onDismiss} disabled={busy}>×</button> : null}
        </div>
      ) : null}
      <div className="dvui-body">
        <WidgetView
          view={view}
          onSubmit={onSubmit}
          onFillDraft={onFillDraft}
          ask={ask}
          settled={settled}
          closed={closed}
          answer={answer}
          busy={busy}
          ButtonComponent={ButtonComponent}
          registerChart={registerChart}
          refreshCharts={refreshCharts}
          t={t}
          labels={labels}
          Markdown={Markdown}
          values={values}
          onValuesChange={onValuesChange}
          skeletons={skeletons}
          resolveImage={resolveImage}
          scopeRef={scopeRef}
          noMotion={noMotion}
        />
      </div>
      {note ? <p className="dvui-card-note" role="status">{note}</p> : null}
      {(localOnly || closed) && hasType(view, ANSWER_TYPES) ? <p className="dvui-local-note" role="note">{localNote ?? t('Local preview only; this card does not send an answer.')}</p> : null}
    </div>
  )
}
