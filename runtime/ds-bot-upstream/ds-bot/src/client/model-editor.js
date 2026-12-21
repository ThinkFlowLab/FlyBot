// One provider's model list on its settings page: rows that open in place to edit a
// model's name, capacity, input types and reasoning levels, drag to reorder, a typed id
// to add, and a picker over what the endpoint (or the installed catalog) offers. The
// list is a draft; the page saves it with everything else.
import { createElement as h, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { BoltIcon, CheckIcon, ChevronDownIcon, CloseIcon, GripIcon, ImageIcon, PlusIcon, RefreshIcon, SearchIcon, SpinnerIcon, TextIcon, TrashIcon } from './icons.js'
import { SPRING_SHAPE, reducedMotion, useFlip, useMorph } from './motion.js'
import { t } from './i18n.js'
import { SelectMenu, Switch } from './ui/controls.js'
export { Switch }

const SCALE = { k: 1000, m: 1000000 }
const CAPACITY = /^(\d+(?:\.\d+)?)\s*([kKmM])?$/

// "128K" or "1.5M" or "200000" as a count; undefined for an empty field, NaN for nonsense.
export function parseCapacity(text) {
  const trimmed = String(text ?? '').replace(/[,_\s]/g, '')
  if (trimmed === '') return undefined
  const match = CAPACITY.exec(trimmed)
  if (match === null) return Number.NaN
  const scaled = Number(match[1]) * (match[2] ? SCALE[match[2].toLowerCase()] : 1)
  const rounded = Math.round(scaled)
  return Math.abs(scaled - rounded) < 1e-6 ? rounded : scaled
}

// The shortest spelling that reads back to the same count.
export function formatCapacity(value) {
  if (!Number.isInteger(value) || value <= 0) return value === undefined ? '' : String(value)
  if (value % SCALE.m === 0) return `${value / SCALE.m}M`
  if (value % SCALE.k === 0) return `${value / SCALE.k}K`
  return value.toLocaleString('en-US')
}

// A count as a short label: 1048576 reads as 1M, 131072 as 128K.
export function shortCapacity(value) {
  if (!Number.isFinite(value) || value <= 0) return ''
  const binaryM = 1024 * 1024
  if (value % SCALE.m === 0) return `${value / SCALE.m}M`
  if (value % binaryM === 0) return `${value / binaryM}M`
  if (value >= SCALE.m) return `${Number((value / SCALE.m).toFixed(1))}M`
  if (value % SCALE.k === 0) return `${value / SCALE.k}K`
  if (value % 1024 === 0) return `${value / 1024}K`
  if (value >= SCALE.k) return `${Math.round(value / SCALE.k)}K`
  return String(value)
}

const LONG_LIST = 12
const SHORT_LIST = 8
const inputKey = family => (family === 'deepseek' ? 'inputModalities' : 'input')
const recordOf = value => (value && typeof value === 'object' && !Array.isArray(value) ? value : {})
// Context windows models commonly ship with; 256K is the binary 262,144 most such
// models state. Any other size is typed in the model's form.
export const CONTEXT_PRESETS = [200000, 262144, 300000, 400000, 500000, 700000, 1000000]
const CUSTOM_CONTEXT = 'custom'
// A current size that reads like a preset (DeepSeek's 1,048,576 is "1M" too) takes
// that preset's place, so the menu never lists one label twice.
const presetOptions = (value) => {
  const current = Number.isInteger(value) && value > 0 ? value : undefined
  const label = current === undefined ? undefined : shortCapacity(current)
  const presets = CONTEXT_PRESETS.map(size => ({ value: shortCapacity(size) === label ? current : size, label: shortCapacity(size) }))
  return current === undefined || presets.some(option => option.value === current) ? presets : [{ value: current, label }, ...presets]
}

const LEVEL_NAMES = { off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' }
const levelName = level => (LEVEL_NAMES[level] ? t(LEVEL_NAMES[level]) : level)

// Default reasoning levels for a newly added hand-declared model, and when toggling
// Reasoning on: models reason by default unless turned off. Never guesses `off: null`,
// because omitting reasoning_effort on OpenAI-family endpoints runs the server default
// rather than disabling thinking; users can still enable Off explicitly when supported.
export function starterEfforts(levels, levelsOnly = false) {
  if (!Array.isArray(levels) || levels.length === 0) return undefined
  const shown = levelsOnly ? levels.filter(level => level !== 'off') : levels
  const base = ['low', 'medium', 'high']
  const picked = base.filter(level => shown.includes(level))
  const effective = picked.length > 0 ? picked : shown.filter(level => level !== 'off').slice(0, 1)
  if (effective.length === 0) return undefined
  return Object.fromEntries(effective.map(level => [level, level]))
}

const SWIPE_MAX_DY = 24
const SWIPE_MAX_DX = 32
const SWIPE_SCROLL_EDGE = 36
const SWIPE_SCROLL_OUTSIDE = 64

// Resolve which [data-swipe-index] item a pointer maps to, tolerating gaps between
// chips and slight drift off a row while capping fallback distance so moving far away
// does not keep mutating selections.
export function hitSwipeIndex(container, clientX, clientY) {
  if (!container || typeof container.querySelectorAll !== 'function') return -1
  const nodes = [...container.querySelectorAll('[data-swipe-index]')]
  if (nodes.length === 0) return -1
  const scrollable = container.scrollHeight > container.clientHeight + 1
  const box = scrollable && typeof container.getBoundingClientRect === 'function' ? container.getBoundingClientRect() : null
  let y = clientY
  if (box) {
    if (clientX < box.left - SWIPE_MAX_DX || clientX > box.right + SWIPE_MAX_DX) return -1
    if (clientY < box.top - SWIPE_SCROLL_OUTSIDE || clientY > box.bottom + SWIPE_SCROLL_OUTSIDE) return -1
    y = Math.max(box.top, Math.min(box.bottom, clientY))
  }
  const rects = nodes.map(node => ({ index: Number(node.dataset.swipeIndex), rect: node.getBoundingClientRect() }))
    .filter(item => item.rect.width > 0 && item.rect.height > 0 && (!box || (item.rect.bottom > box.top && item.rect.top < box.bottom)))
  if (rects.length === 0) return -1
  for (const item of rects) {
    if (clientX >= item.rect.left && clientX <= item.rect.right && y >= item.rect.top && y <= item.rect.bottom) {
      return item.index
    }
  }
  const rows = []
  for (const item of rects) {
    const midY = (item.rect.top + item.rect.bottom) / 2
    const row = rows.find(group => Math.abs(group.midY - midY) < Math.min(group.height, item.rect.height) * 0.6)
    if (row) {
      row.items.push(item)
      row.top = Math.min(row.top, item.rect.top)
      row.bottom = Math.max(row.bottom, item.rect.bottom)
      row.height = row.bottom - row.top
      row.midY = (row.top + row.bottom) / 2
    } else {
      rows.push({ top: item.rect.top, bottom: item.rect.bottom, height: item.rect.height, midY, items: [item] })
    }
  }
  let bestRow = rows[0]
  let bestDy = Infinity
  for (const row of rows) {
    const dy = y < row.top ? row.top - y : y > row.bottom ? y - row.bottom : 0
    if (dy < bestDy) { bestDy = dy; bestRow = row }
  }
  if (bestDy > SWIPE_MAX_DY) return -1
  let best = bestRow.items[0]
  let bestDx = Infinity
  for (const item of bestRow.items) {
    const dx = clientX < item.rect.left ? item.rect.left - clientX : clientX > item.rect.right ? clientX - item.rect.right : 0
    if (dx < bestDx) { bestDx = dx; best = item }
  }
  if (bestDx > SWIPE_MAX_DX) return -1
  return best.index
}

// Press and drag across chips or options to select or deselect a range in one stroke.
// The first item touched chooses whether the stroke selects or deselects; dragging back
// restores items outside the active span from the snapshot taken at pointerdown.
export function useSwipeSelect({ keys, isSelected, onCommit, canCommit, captureSnapshot, disabled = false, touch = true }) {
  const containerRef = useRef(null)
  const [swiping, setSwiping] = useState(false)
  const dragRef = useRef(null)
  const suppressClickRef = useRef(false)
  const suppressTimerRef = useRef(null)
  const rafRef = useRef(null)
  const latestRef = useRef({ keys, isSelected, onCommit, canCommit, captureSnapshot })
  latestRef.current = { keys, isSelected, onCommit, canCommit, captureSnapshot }

  const clearSuppressTimer = () => {
    if (suppressTimerRef.current !== null) {
      clearTimeout(suppressTimerRef.current)
      suppressTimerRef.current = null
    }
  }

  const stopAutoScroll = () => {
    if (rafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafRef.current)
    }
    rafRef.current = null
  }

  useEffect(() => () => {
    dragRef.current = null
    clearSuppressTimer()
    stopAutoScroll()
  }, [])

  const buildRange = (state, endIndex) => {
    const currentKeys = latestRef.current.keys
    const from = Math.min(state.startIndex, endIndex)
    const to = Math.max(state.startIndex, endIndex)
    const next = new Set(state.base)
    for (let i = from; i <= to; i += 1) {
      if (state.paint) next.add(currentKeys[i])
      else next.delete(currentKeys[i])
    }
    return next
  }

  const applyRange = (state, endIndex) => {
    const currentKeys = latestRef.current.keys
    if (endIndex < 0 || endIndex >= currentKeys.length || state.startIndex >= currentKeys.length || state.lastIndex === endIndex) return
    state.lastIndex = endIndex
    const check = latestRef.current.canCommit
    let target = endIndex
    const step = target > state.startIndex ? -1 : 1
    while (true) {
      const next = buildRange(state, target)
      if (!check || check(next)) {
        latestRef.current.onCommit(next, state.snapshot)
        return
      }
      if (target === state.startIndex) return
      target += step
    }
  }

  const releaseCapture = (state) => {
    const container = containerRef.current
    if (!state?.captured || !container || typeof container.releasePointerCapture !== 'function') return
    state.captured = false
    try {
      if (typeof container.hasPointerCapture !== 'function' || container.hasPointerCapture(state.pointerId)) {
        container.releasePointerCapture(state.pointerId)
      }
    } catch {}
  }

  const finish = (event) => {
    const state = dragRef.current
    if (!state || (event && event.pointerId !== undefined && event.pointerId !== state.pointerId)) return
    const wasActive = state.active
    dragRef.current = null
    releaseCapture(state)
    stopAutoScroll()
    setSwiping(false)
    if (wasActive) {
      clearSuppressTimer()
      suppressClickRef.current = true
      suppressTimerRef.current = setTimeout(() => {
        suppressClickRef.current = false
        suppressTimerRef.current = null
      }, 0)
    }
  }

  const cancel = (event) => {
    const state = dragRef.current
    if (!state || (event && event.pointerId !== undefined && event.pointerId !== state.pointerId)) return
    const shouldRevert = state.pointerType === 'touch' && state.active
    dragRef.current = null
    releaseCapture(state)
    stopAutoScroll()
    setSwiping(false)
    if (shouldRevert) latestRef.current.onCommit(new Set(state.base), state.snapshot)
  }

  const scrollDeltaFor = (container, clientX, clientY) => {
    if (!container || container.scrollHeight <= container.clientHeight + 1 || typeof container.getBoundingClientRect !== 'function') return 0
    const box = container.getBoundingClientRect()
    if (clientX < box.left - SWIPE_MAX_DX || clientX > box.right + SWIPE_MAX_DX) return 0
    if (clientY < box.top + SWIPE_SCROLL_EDGE && clientY >= box.top - SWIPE_SCROLL_OUTSIDE && container.scrollTop > 0) {
      const ratio = Math.min(1, (box.top + SWIPE_SCROLL_EDGE - clientY) / SWIPE_SCROLL_EDGE)
      return -Math.max(2, Math.round(ratio * 12))
    }
    if (clientY > box.bottom - SWIPE_SCROLL_EDGE && clientY <= box.bottom + SWIPE_SCROLL_OUTSIDE && container.scrollTop + container.clientHeight < container.scrollHeight) {
      const ratio = Math.min(1, (clientY - (box.bottom - SWIPE_SCROLL_EDGE)) / SWIPE_SCROLL_EDGE)
      return Math.max(2, Math.round(ratio * 12))
    }
    return 0
  }

  const ensureAutoScroll = () => {
    if (rafRef.current !== null || typeof requestAnimationFrame !== 'function') return
    const step = () => {
      rafRef.current = null
      const state = dragRef.current
      const container = containerRef.current
      if (!state || !state.active || !container || !state.captured) return
      if (typeof container.hasPointerCapture === 'function' && !container.hasPointerCapture(state.pointerId)) {
        finish({ pointerId: state.pointerId })
        return
      }
      const delta = scrollDeltaFor(container, state.clientX, state.clientY)
      if (delta === 0) return
      const before = container.scrollTop
      container.scrollTop = before + delta
      if (container.scrollTop !== before) {
        const index = hitSwipeIndex(container, state.clientX, state.clientY)
        if (index >= 0) applyRange(state, index)
        rafRef.current = requestAnimationFrame(step)
      }
    }
    rafRef.current = requestAnimationFrame(step)
  }

  useEffect(() => {
    if (!disabled) return
    releaseCapture(dragRef.current)
    dragRef.current = null
    stopAutoScroll()
    setSwiping(false)
  }, [disabled])

  useEffect(() => {
    if (!swiping || typeof window === 'undefined') return undefined
    const move = (event) => {
      const state = dragRef.current
      if (!state || event.pointerId !== state.pointerId) return
      // A mouse button released outside the window can drop pointerup; end the stroke once
      // primary button is no longer held so later hover movement never mutates selections.
      if (state.pointerType !== 'touch' && typeof event.buttons === 'number' && (event.buttons & 1) === 0) {
        finish(event)
        return
      }
      state.clientX = event.clientX
      state.clientY = event.clientY
      if (!state.active) {
        const dx = Math.abs(event.clientX - state.startX)
        const dy = Math.abs(event.clientY - state.startY)
        if (dx < 6 || dx <= dy) return
        state.active = true
        suppressClickRef.current = true
      }
      const index = hitSwipeIndex(containerRef.current, event.clientX, event.clientY)
      if (index >= 0) applyRange(state, index)
      if (state.captured && scrollDeltaFor(containerRef.current, event.clientX, event.clientY) !== 0) ensureAutoScroll()
      else stopAutoScroll()
    }
    const onBlur = () => finish()
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('blur', onBlur)
    return () => {
      stopAutoScroll()
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('blur', onBlur)
    }
  }, [swiping])

  const containerProps = {
    ref: containerRef,
    'data-swiping': swiping ? '' : undefined,
    onPointerUp: finish,
    onPointerCancel: cancel,
    onLostPointerCapture: finish,
  }

  const itemProps = (key, index, itemDisabled = false) => ({
    'data-swipe-index': index,
    onPointerDown: (event) => {
      if (disabled || itemDisabled || dragRef.current !== null) return
      if (event.button !== undefined && event.button !== 0) return
      const pointerType = event.pointerType ?? 'mouse'
      if (pointerType === 'touch' && !touch) return
      if (pointerType !== 'touch') event.preventDefault?.()
      const currentKeys = latestRef.current.keys
      const base = new Set(currentKeys.filter(item => latestRef.current.isSelected(item)))
      const snapshot = latestRef.current.captureSnapshot?.()
      let captured = false
      if (pointerType !== 'touch' && event.pointerId !== undefined && typeof containerRef.current?.setPointerCapture === 'function') {
        try { containerRef.current.setPointerCapture(event.pointerId); captured = true } catch {}
      }
      const state = {
        pointerId: event.pointerId,
        pointerType,
        captured,
        startIndex: index,
        startX: event.clientX ?? 0,
        startY: event.clientY ?? 0,
        clientX: event.clientX ?? 0,
        clientY: event.clientY ?? 0,
        lastIndex: -1,
        base,
        snapshot,
        paint: !base.has(key),
        active: pointerType !== 'touch',
      }
      dragRef.current = state
      setSwiping(true)
      if (state.active) {
        clearSuppressTimer()
        suppressClickRef.current = true
        applyRange(state, index)
      }
    },
    onPointerEnter: (event) => {
      const state = dragRef.current
      if (!state || !state.active) return
      if (event.pointerId !== undefined && event.pointerId !== state.pointerId) return
      if (state.pointerType !== 'touch' && typeof event.buttons === 'number' && (event.buttons & 1) === 0) {
        finish(event)
        return
      }
      applyRange(state, index)
    },
    onClick: () => {
      if (suppressClickRef.current) { suppressClickRef.current = false; return }
      if (disabled || itemDisabled) return
      const currentKeys = latestRef.current.keys
      const next = new Set(currentKeys.filter(item => latestRef.current.isSelected(item)))
      if (next.has(key)) next.delete(key)
      else next.add(key)
      if (latestRef.current.canCommit && !latestRef.current.canCommit(next)) return
      latestRef.current.onCommit(next, latestRef.current.captureSnapshot?.())
    },
  })

  return { containerProps, itemProps }
}

// What the page lists for a provider and how an edit lands: an explicit model list, a
// catalog route's per-model customizations, DeepSeek's inherited catalog, or a list it
// can only show.
export function modelRows(detail, draft) {
  const family = detail.family
  const models = detail.models ?? {}
  const installed = new Map((models.installed ?? []).map(model => [model.id, model]))
  const inherited = models.inherited ?? []
  const inheritedById = new Map(inherited.map(model => [model?.id, model]))
  if (family === null || family === undefined) {
    return { mode: 'readonly', rows: (models.served ?? []).map(model => ({ id: model.id, model: { id: model.id, name: model.name, input: model.input }, info: null })) }
  }
  if (Array.isArray(draft.models)) {
    const rows = draft.models.filter(model => typeof model?.id === 'string' && model.id !== '')
    return { mode: 'list', rows: rows.map(model => ({ id: model.id, model, info: installed.get(model.id) ?? inheritedById.get(model.id) ?? null })) }
  }
  // DeepSeek's catalog, or the list a hand-declared route takes from the base settings.
  if (family === 'deepseek' || (detail.declared && inherited.length > 0)) {
    return { mode: 'inherited', rows: inherited.filter(model => typeof model?.id === 'string' && model.id !== '').map(model => ({ id: model.id, model, info: null })) }
  }
  if (detail.declared) return { mode: 'list', rows: [] }
  const base = (models.installed?.length ?? 0) > 0 ? models.installed : (models.served ?? [])
  const overrides = recordOf(draft.overrides)
  return {
    mode: 'catalog',
    rows: base.map(model => ({ id: model.id, model: { id: model.id, ...recordOf(overrides[model.id]) }, info: model })),
  }
}

// The explicit list an edit that adds, removes or moves a row works on.
function materialize(detail, draft, rows) {
  if (Array.isArray(draft.models)) return draft.models.map(model => ({ ...model }))
  if (detail.family === 'deepseek' || (detail.declared && !Array.isArray(draft.models))) return rows.map(row => structuredClone(row.model))
  return rows.map(row => ({ ...row.model }))
}

// An endpoint's candidate as a row: what it disclosed, under this family's names.
function adopt(candidate, family, defaultEfforts) {
  const input = candidate.inputModalities ?? candidate.input
  const reasoningEfforts = candidate.reasoningEfforts === false
    ? undefined
    : candidate.reasoningEfforts && typeof candidate.reasoningEfforts === 'object'
      ? { ...candidate.reasoningEfforts }
      : defaultEfforts ? { ...defaultEfforts } : undefined
  return {
    id: candidate.id,
    ...(candidate.name && candidate.name !== candidate.id ? { name: candidate.name } : {}),
    ...(candidate.contextWindow ? { contextWindow: candidate.contextWindow } : {}),
    ...(candidate.maxTokens ? { maxTokens: candidate.maxTokens } : {}),
    ...(Array.isArray(input) && input.length > 0 ? { [inputKey(family)]: [...input] } : {}),
    ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
  }
}

// What a row says about itself at a glance: context, images, reasoning.
function facts(row, detail) {
  const key = inputKey(detail.family)
  const model = row.model
  const context = model.contextWindow ?? row.info?.contextWindow
  const fallbackContext = context ?? (detail.family === 'pi-ai' ? detail.models?.defaults?.contextWindow : undefined)
  const input = model[key] ?? model.input ?? row.info?.input ?? row.info?.inputModalities ?? (detail.family === 'deepseek' ? undefined : detail.models?.defaults?.input)
  const hasInheritedReasoning = Array.isArray(row.info?.reasoningLevels) && row.info.reasoningLevels.length > 0
  const reasoning = model.reasoningEfforts === false
    ? false
    : Boolean((model.reasoningEfforts && typeof model.reasoningEfforts === 'object') || hasInheritedReasoning)
  return { context, fallbackContext, image: Array.isArray(input) && input.includes('image'), reasoning }
}

// Splits a single or pasted batch of model ids separated by commas, semicolons, or whitespace.
export function parseModelIds(raw) {
  const seen = new Set()
  const out = []
  for (const part of String(raw ?? '').split(/[\s,，;；、]+/u)) {
    if (part === '' || seen.has(part)) continue
    seen.add(part)
    out.push(part)
  }
  return out
}

// A probe round-trip duration as a short tabular label: "240 ms", "1.4 s", "12 s".
export function formatLatency(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ''
  const rounded = Math.round(ms)
  if (rounded < 1000) return `${rounded} ms`
  return `${(rounded / 1000).toFixed(rounded >= 10_000 ? 0 : 1)} s`
}

function testBadgeText(entry) {
  if (!entry) return ''
  if (entry.status === 'ok') return formatLatency(entry.latencyMs) || t('OK')
  if (Number.isInteger(entry.statusCode) && entry.statusCode >= 400) return String(entry.statusCode)
  if (entry.code === 'TIMEOUT') return t('Timeout')
  if (entry.code === 'MISSING_CREDENTIAL') return t('No key')
  return t('Failed')
}

export function ModelsEditor({
  detail, draft, update, disabled, discover, discoverCatalog,
  onTestModel, modelTests, onDismissTest, onNeedEndpoint, expandId, onExpanded,
}) {
  const view = modelRows(detail, draft)
  const editable = view.mode !== 'readonly' && !disabled
  const [open, setOpen] = useState(null)
  const [adding, setAdding] = useState(false)
  const [picker, setPicker] = useState(null)
  const [asking, setAsking] = useState(false)
  const [askError, setAskError] = useState('')
  const [askSource, setAskSource] = useState(null)
  const [addError, setAddError] = useState('')
  const [filter, setFilter] = useState('')
  const [showAll, setShowAll] = useState(false)
  // "Custom…" on a row's context window opens its form at that field.
  const [focusContext, setFocusContext] = useState(null)
  const list = useRef(null)
  const box = useRef(null)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => { setAskError(''); setAskSource(null); setPicker(null) }, [draft.baseURL, draft.api, draft.key])
  const order = view.rows.map(row => row.id).join('\u0000')
  useFlip(list, order, '[data-flip]:not([data-dragging])')
  useMorph(box, picker === null ? 'list' : 'picker')
  useEffect(() => {
    if (expandId === undefined || expandId === null) return
    setOpen(expandId)
    onExpanded?.()
  }, [expandId])

  const overridden = Array.isArray(draft.models) || (draft.overrides !== undefined && Object.keys(recordOf(draft.overrides)).length > 0)
  const canReset = overridden && (view.mode === 'list' || view.mode === 'catalog') && (!detail.declared || (detail.models?.inherited?.length ?? 0) > 0)
  const setList = models => update({ models, overrides: undefined })
  const editRow = (index, next) => {
    if (view.mode === 'catalog') {
      const { id, ...rest } = next
      const overrides = { ...recordOf(draft.overrides) }
      const kept = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined))
      if (Object.keys(kept).length === 0) delete overrides[id]
      else overrides[id] = kept
      update({ overrides: Object.keys(overrides).length === 0 ? undefined : overrides })
      return
    }
    const models = materialize(detail, draft, view.rows)
    const before = models[index]?.id
    models[index] = next
    setList(models)
    if (before !== undefined && next.id !== before) {
      if (open === before) setOpen(next.id)
      onDismissTest?.(before)
    }
  }
  const removeRow = (index) => {
    const models = materialize(detail, draft, view.rows)
    const removedId = models[index]?.id
    models.splice(index, 1)
    setList(models)
    if (open === removedId) setOpen(null)
    if (removedId !== undefined) onDismissTest?.(removedId)
  }
  const moveRow = (from, to) => {
    if (to < 0 || to >= view.rows.length || from === to) return
    const models = materialize(detail, draft, view.rows)
    const [moved] = models.splice(from, 1)
    models.splice(to, 0, moved)
    setList(models)
  }
  const defaultEfforts = starterEfforts(detail.models?.reasoningLevels, detail.models?.levelsOnly === true)
  const installedIds = new Set((detail.models?.installed ?? []).map(model => model.id))
  const maxModels = detail.models?.maxModels ?? 500
  const addRow = (raw) => {
    const ids = parseModelIds(raw)
    if (ids.length === 0) return false
    const have = new Set(view.rows.map(row => row.id))
    const added = ids.filter(id => !have.has(id))
    if (added.length === 0) {
      setAddError('')
      if (ids.length === 1) setOpen(ids[0])
      return true
    }
    if (view.rows.length + added.length > maxModels) {
      setAddError(t('At most {max} models can be kept', { max: maxModels }))
      return false
    }
    setAddError('')
    setList([
      ...materialize(detail, draft, view.rows),
      ...added.map(id => ({ id, ...(defaultEfforts && !installedIds.has(id) ? { reasoningEfforts: { ...defaultEfforts } } : {}) })),
    ])
    setOpen(ids.length === 1 ? added[0] : null)
    return true
  }
  const canFetchRemote = Boolean(detail.models?.listable)
  const hasCatalog = detail.models?.hasCatalog !== undefined
    ? Boolean(detail.models.hasCatalog)
    : (view.mode === 'catalog' || (detail.family === 'pi-ai' && !detail.declared && (detail.models?.installed?.length ?? 0) > 0))
  const showAsk = canFetchRemote || hasCatalog || view.mode === 'catalog' || (detail.family === 'pi-ai' && !detail.declared)
  const ask = (source = canFetchRemote ? 'remote' : 'catalog') => {
    if (asking) return
    if (source === 'remote' && (detail.isCustom || (detail.declared && !detail.baseURL?.placeholder)) && String(draft.baseURL ?? '').trim() === '') {
      setAskError(t('Enter the endpoint first'))
      setAskSource('validation')
      onNeedEndpoint?.()
      return
    }
    setAsking(true)
    setAskError('')
    setAskSource(source)
    const runDiscover = source === 'catalog' && typeof discoverCatalog === 'function' ? discoverCatalog : discover
    void Promise.resolve(runDiscover())
      .then((candidates) => {
        if (!mounted.current) return
        // Gateways can list an id twice; the first entry stands.
        const seen = new Set()
        const found = (Array.isArray(candidates) ? candidates : []).filter((model) => {
          if (typeof model?.id !== 'string' || model.id === '' || seen.has(model.id)) return false
          seen.add(model.id)
          return true
        })
        if (found.length === 0) { setAskError(t('The endpoint lists no models. Add them by id.')); return }
        setAskSource(null)
        setPicker(found)
      })
      .catch((error) => { if (mounted.current) setAskError(error?.message ?? String(error)) })
      .finally(() => { if (mounted.current) setAsking(false) })
  }
  // A catalog the user never edited is not a list of their choices: what the picker
  // checks becomes the list. An edited list keeps the ids the endpoint does not name.
  const keepUnlisted = view.mode !== 'catalog'
  const applyPicker = (selected) => {
    const returned = new Set(picker.map(model => model.id))
    const current = materialize(detail, draft, view.rows)
    const kept = current.filter(model => selected.has(model.id) || (keepUnlisted && !returned.has(model.id)))
    const have = new Set(kept.map(model => model.id))
    const added = picker.filter(model => selected.has(model.id) && !have.has(model.id)).map(model => adopt(model, detail.family, installedIds.has(model.id) ? undefined : defaultEfforts))
    if (kept.length + added.length > maxModels) {
      setAskError(t('At most {max} models can be kept', { max: maxModels }))
      return
    }
    setAskError('')
    setList([...kept, ...added])
    setPicker(null)
  }

  // A long list opens on its first rows with a filter; the rest is one click away.
  const long = view.rows.length > LONG_LIST
  const needle = filter.trim().toLowerCase()
  const indexed = view.rows.map((row, index) => ({ ...row, index }))
  const matched = needle === '' ? indexed : indexed.filter(row => row.id.toLowerCase().includes(needle) || String(row.model.name ?? row.info?.name ?? '').toLowerCase().includes(needle))
  const shownRows = long && needle === '' && !showAll ? matched.slice(0, SHORT_LIST).concat(open !== null && matched.findIndex(row => row.id === open) >= SHORT_LIST ? [matched.find(row => row.id === open)] : []) : matched
  const hidden = needle === '' ? view.rows.length - shownRows.length : 0
  const fetchLabel = canFetchRemote ? t('Fetch models') : t('Choose models')
  const head = h('div', { className: 'bt-la-sec-head' },
    h('h3', null, t('Models'), view.rows.length > 0 ? h('span', { className: 'bt-pv-count' }, view.rows.length) : null),
    editable && picker === null ? h('div', { className: 'bt-pv-sec-actions' },
      showAsk
        ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', disabled: asking, 'aria-busy': asking || undefined, onClick: () => ask(canFetchRemote ? 'remote' : 'catalog') },
            h('span', { className: 'bt-pv-spin', 'data-on': asking || undefined }, h(RefreshIcon)), asking ? t('Asking…') : fetchLabel)
        : null,
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', 'aria-expanded': adding, onClick: () => setAdding(value => !value) }, h(PlusIcon), t('Add'))) : null)

  const canDelete = view.rows.length > 1
  const body = picker !== null
    ? h(ModelPicker, { key: 'picker', candidates: picker, rows: view.rows, catalogMode: view.mode === 'catalog' && !overridden, keepUnlisted, error: askError, onClearError: () => { if (askError) setAskError('') }, onCancel: () => { setAskError(''); setPicker(null) }, onApply: applyPicker })
    : h('div', { key: 'list' },
        adding && editable ? h(AddModel, { onAdd: id => addRow(id), onEdit: () => { if (addError) setAddError('') }, onClose: () => { setAdding(false); setAddError('') }, error: addError }) : null,
        askError ? h('div', { className: 'bt-pv-row-note bt-pv-note-bar bt-pv-note-top', 'data-error': '', role: 'alert' },
          h('span', { className: 'bt-pv-note-text' }, askError),
          askSource === 'remote' && hasCatalog && typeof discoverCatalog === 'function'
            ? h('button', { type: 'button', className: 'bt-pv-link', disabled: asking, onClick: () => ask('catalog') }, t('Choose built-in models'))
            : null) : null,
        long ? h('div', { className: 'bt-pv-filter' },
          h('label', { className: 'bt-pv-search' }, h(SearchIcon),
            h('input', { value: filter, placeholder: t('Filter {count} models', { count: view.rows.length }), 'aria-label': t('Filter models'), spellCheck: false, onChange: event => setFilter(event.target.value) }))) : null,
        view.rows.length === 0
          ? h('div', { className: 'bt-pv-empty' }, view.mode === 'readonly' ? t('No models') : t('Add the models this provider serves by id, or fetch them from the endpoint.'))
          : h(DragList, {
              listRef: list, rows: shownRows, open, draggable: editable && needle === '' && view.rows.length > 1, detail,
              onToggle: id => setOpen(current => (current === id ? null : id)),
              onMove: moveRow,
              onRemove: removeRow,
              canDelete,
              editable,
              onTestModel,
              modelTests,
              onDismissTest,
              onContext: (row, value) => {
                if (value === CUSTOM_CONTEXT) { setOpen(row.id); setFocusContext(row.id); return }
                editRow(row.index, { ...row.model, contextWindow: value })
              },
              renderEditor: (row, index) => h(ModelForm, {
                key: `${row.id}-form`, row, index, detail, mode: view.mode, disabled: !editable,
                focusContext: focusContext === row.id, onFocused: () => setFocusContext(null),
                taken: new Set(view.rows.filter(other => other.id !== row.id).map(other => other.id)),
                canDelete,
                onTest: onTestModel ? () => onTestModel(row.id) : undefined,
                testing: modelTests?.[row.id]?.status === 'running',
                onChange: next => editRow(index, next),
                onDelete: () => removeRow(index),
              }),
            }),
        needle !== '' && shownRows.length === 0 ? h('div', { className: 'bt-pv-empty' }, t('No model matches')) : null,
        hidden > 0 ? h('div', { className: 'bt-pv-list-foot bt-pv-more' },
          h('button', { type: 'button', className: 'bt-pv-link', onClick: () => setShowAll(true) }, t('Show all {count} models', { count: view.rows.length }))) : null,
        canReset ? h('div', { className: 'bt-pv-list-foot' },
          h('button', { type: 'button', className: 'bt-pv-link', disabled, onClick: () => { update({ models: undefined, overrides: undefined }); setOpen(null) } },
            detail.family === 'deepseek' ? t('Restore default models') : t('Restore the built-in model list'))) : null)

  return h('section', { className: 'bt-set-section bt-pv-models', 'data-tour': 'provider-models' },
    head,
    h('div', { ref: box, className: 'bt-set-card bt-pv-card' }, body))
}

function AddModel({ onAdd, onEdit, onClose, error = '' }) {
  const [value, setValue] = useState('')
  const submit = () => { if (onAdd(value)) setValue('') }
  const change = (next) => { setValue(next); onEdit?.() }
  const onPaste = (event) => {
    const pasted = event.clipboardData?.getData?.('text')
    if (typeof pasted !== 'string' || !/[\r\n]/u.test(pasted)) return
    event.preventDefault()
    const normalized = pasted.trim().replace(/\s*[\r\n]+\s*/gu, ', ')
    const start = event.currentTarget?.selectionStart ?? value.length
    const end = event.currentTarget?.selectionEnd ?? value.length
    change(value.slice(0, start) + normalized + value.slice(end))
  }
  return h('div', null,
    h('div', { className: 'bt-pv-add' },
      h('input', {
        className: 'bt-input bt-pv-mono', autoFocus: true, value, spellCheck: false, autoComplete: 'off',
        placeholder: t('Model ids, e.g. gpt-5, o3'), 'aria-label': t('Model id'),
        onChange: event => change(event.target.value),
        onPaste,
        onKeyDown: (event) => {
          if (event.nativeEvent?.isComposing) return
          if (event.key === 'Enter') { event.preventDefault(); submit() }
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose() }
        },
      }),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: parseModelIds(value).length === 0, onClick: submit }, t('Add')),
      h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Close'), onClick: onClose }, h(CloseIcon))),
    error ? h('div', { className: 'bt-pv-row-note', 'data-error': '', role: 'alert' }, error) : null)
}

// Rows that drag by their handle (or move with the arrow keys on it) and slide aside for
// each other; a row opens in place to show its form.
function DragList({
  listRef, rows, open, draggable, detail, editable, canDelete,
  onToggle, onMove, onRemove, onContext, onTestModel, modelTests, onDismissTest, renderEditor,
}) {
  const drag = useRef(null)
  const [dragging, setDragging] = useState(null)
  const positionDragged = () => {
    const state = drag.current
    if (!state?.node) return
    state.node.style.translate = `0 ${state.startTop + state.dy - state.node.offsetTop}px`
  }
  useLayoutEffect(positionDragged)
  const start = (event, row) => {
    if (!draggable || event.button !== 0) return
    const node = event.currentTarget.closest('[data-row]')
    if (!node) return
    event.preventDefault()
    event.currentTarget.setPointerCapture?.(event.pointerId)
    drag.current = { id: row.id, node, startY: event.clientY, startTop: node.offsetTop, dy: 0 }
    setDragging(row.id)
  }
  const move = (event) => {
    const state = drag.current
    if (!state) return
    state.dy = event.clientY - state.startY
    const container = listRef.current
    const nodes = container ? [...container.querySelectorAll('[data-row]')] : []
    const from = nodes.indexOf(state.node)
    const center = state.startTop + state.dy + state.node.offsetHeight / 2
    let to = from
    nodes.forEach((node, index) => {
      if (node === state.node) return
      const middle = node.offsetTop + node.offsetHeight / 2
      if (index < from && center < middle) to = Math.min(to, index)
      if (index > from && center > middle) to = Math.max(to, index)
    })
    if (to !== from && from >= 0) onMove(rows[from].index, rows[to].index)
    else positionDragged()
  }
  const end = () => {
    const state = drag.current
    if (!state) return
    drag.current = null
    const node = state.node
    const offset = state.startTop + state.dy - node.offsetTop
    node.style.translate = ''
    if (Math.abs(offset) > 0.5 && !reducedMotion()) {
      node.animate([{ translate: `0 ${offset}px` }, { translate: '0 0' }], { duration: SPRING_SHAPE.duration, easing: SPRING_SHAPE.easing })
    }
    setDragging(null)
  }
  return h('div', { ref: listRef, className: 'bt-pv-rows', 'data-dragging': dragging ? '' : undefined },
    rows.map((row) => {
      const index = row.index
      const { context, fallbackContext, image, reasoning } = facts(row, detail)
      const shownContext = context ?? fallbackContext
      const name = row.model.name || row.info?.name || row.id
      const expanded = open === row.id
      const rowTest = modelTests?.[row.id]
      const testing = rowTest?.status === 'running'
      const badge = rowTest && rowTest.status !== 'running' ? testBadgeText(rowTest) : ''
      return h('div', {
        key: row.id, 'data-row': '', 'data-flip': row.id, className: 'bt-pv-model',
        'data-open': expanded || undefined, 'data-dragging': dragging === row.id ? '' : undefined,
      },
      h('div', { className: 'bt-pv-model-line' },
        draggable ? h('button', {
          type: 'button', className: 'bt-pv-grip', 'aria-label': t('Reorder {name}', { name }), title: t('Drag to reorder'),
          onPointerDown: event => start(event, row), onPointerMove: move, onPointerUp: end, onPointerCancel: end,
          onKeyDown: (event) => {
            if (event.key === 'ArrowUp') { event.preventDefault(); onMove(index, index - 1) }
            if (event.key === 'ArrowDown') { event.preventDefault(); onMove(index, index + 1) }
          },
        }, h(GripIcon)) : null,
        h('button', { type: 'button', className: 'bt-pv-model-main', 'aria-expanded': expanded, onClick: () => onToggle(row.id) },
          h('span', { className: 'bt-pv-model-name' }, h('span', { className: 'bt-pv-model-title' }, name), name !== row.id ? h('code', { className: 'bt-pv-model-id' }, row.id) : null)),
        badge ? h('span', {
          className: 'bt-pv-test-badge',
          'data-state': rowTest.status,
          role: rowTest.status === 'ok' ? 'status' : undefined,
          'aria-hidden': rowTest.status === 'error' && rowTest.message ? true : undefined,
          title: rowTest.status === 'error' ? (rowTest.message || badge) : t('Connected · {latency}', { latency: badge }),
        }, rowTest.status === 'ok' ? h(CheckIcon) : null, badge) : null,
        h('span', { className: 'bt-pv-facts' },
          editable && shownContext
            ? h(SelectMenu, {
                value: shownContext, variant: 'compact', minMenuWidth: 112,
                className: context === undefined ? 'bt-pv-fact-sel bt-pv-fact-inherited' : 'bt-pv-fact-sel',
                'aria-label': t('Context window'), title: t('Context window'),
                options: [...presetOptions(shownContext), { value: CUSTOM_CONTEXT, label: t('Custom…') }],
                onChange: value => onContext(row, value),
              })
            : context ? h('span', { className: 'bt-pv-fact', title: t('Context window') }, shortCapacity(context)) : null,
          image ? h('span', { className: 'bt-pv-fact', title: t('Images') }, h(ImageIcon)) : null,
          reasoning ? h('span', { className: 'bt-pv-fact', title: t('Reasoning') }, t('Reasoning')) : null),
        h('span', { className: 'bt-pv-row-actions' },
          onTestModel ? h('button', {
            type: 'button',
            className: 'bt-icon-btn bt-pv-row-btn',
            'data-testing': testing || undefined,
            disabled: testing,
            'aria-busy': testing || undefined,
            'aria-label': t('Test {name}', { name }),
            title: testing ? t('Testing…') : t('Test model'),
            onClick: (event) => { event.stopPropagation(); onTestModel(row.id) },
          }, testing ? h('span', { className: 'bt-pv-spin', 'data-on': '' }, h(SpinnerIcon)) : h(BoltIcon)) : null,
          editable ? h('button', {
            type: 'button',
            className: 'bt-icon-btn bt-pv-row-btn bt-pv-row-del',
            disabled: !canDelete,
            'aria-label': t('Remove {name}', { name }),
            title: canDelete ? t('Remove model') : t('Keep at least one model'),
            onClick: (event) => { event.stopPropagation(); if (canDelete) onRemove(index) },
          }, h(TrashIcon)) : null,
          h('button', { type: 'button', className: 'bt-pv-model-toggle', tabIndex: -1, 'aria-hidden': true, onClick: () => onToggle(row.id) },
            h('span', { className: 'bt-chevron bt-collapse-chevron', 'data-open': expanded || undefined }, h(ChevronDownIcon))))),
      rowTest?.status === 'error' && rowTest.message ? h('div', { className: 'bt-pv-model-err', role: 'alert' },
        h('span', { className: 'bt-pv-model-err-text' }, rowTest.message),
        onDismissTest ? h('button', {
          type: 'button', className: 'bt-icon-btn bt-pv-err-close',
          'aria-label': t('Dismiss'), title: t('Dismiss'),
          onClick: () => onDismissTest(row.id),
        }, h(CloseIcon)) : null) : null,
      expanded ? renderEditor(row, index) : null)
    }))
}

function CapacityField({ label, value, placeholder, disabled, presets = false, autoFocus = false, onFocused, onChange }) {
  const [text, setText] = useState(formatCapacity(value))
  const field = useRef(null)
  useEffect(() => {
    if (!autoFocus) return
    field.current?.focus?.()
    field.current?.select?.()
    onFocused?.()
  }, [autoFocus])
  useEffect(() => { if (parseCapacity(text) !== value) setText(formatCapacity(value)) }, [value])
  const parsed = parseCapacity(text)
  const bad = text.trim() !== '' && !(Number.isInteger(parsed) && parsed > 0)
  const input = h('input', {
      ref: field, className: 'bt-input', inputMode: 'numeric', value: text, placeholder, disabled, spellCheck: false, 'aria-invalid': bad || undefined, 'aria-label': label,
      onChange: (event) => {
        setText(event.target.value)
        const next = parseCapacity(event.target.value)
        if (next === undefined) onChange(undefined)
        else if (Number.isInteger(next) && next > 0) onChange(next)
      },
      onBlur: () => { if (bad) setText(formatCapacity(value)) },
    })
  return h('div', { className: 'bt-pv-mini' },
    h('span', null, label),
    presets
      ? h('div', { className: 'bt-pv-capacity' }, input,
          h(SelectMenu, {
            value: null, placeholder: '', variant: 'compact', minMenuWidth: 112, disabled, className: 'bt-pv-preset',
            'aria-label': t('Choose a context window'), title: t('Choose a context window'),
            options: presetOptions(undefined),
            onChange: (next) => { setText(formatCapacity(next)); onChange(next) },
          }))
      : input)
}

// A model's id, renamed when the field is left so the row keeps its place meanwhile.
function IdField({ id, disabled, taken, onChange }) {
  const [text, setText] = useState(id)
  useEffect(() => setText(id), [id])
  const clean = text.trim()
  const clash = clean !== id && taken.has(clean)
  const commit = () => {
    if (clean === '' || clash) { setText(id); return }
    if (clean !== id) onChange(clean)
  }
  return h('label', { className: 'bt-pv-mini' }, h('span', null, clash ? t('Another model has this id') : t('Model id')),
    h('input', {
      className: 'bt-input bt-pv-mono', value: text, disabled, spellCheck: false, autoComplete: 'off', 'aria-invalid': clash || undefined,
      onChange: event => setText(event.target.value),
      onBlur: commit,
      onKeyDown: (event) => { if (event.key === 'Enter' && !event.nativeEvent?.isComposing) { event.preventDefault(); event.currentTarget.blur() } },
    }))
}

// One model's form, opened under its row.
function ModelForm({ row, detail, mode, disabled, canDelete, taken, focusContext, onFocused, onTest, testing = false, onChange, onDelete }) {
  const model = row.model
  const info = row.info ?? {}
  const family = detail.family
  const key = inputKey(family)
  const defaults = detail.models?.defaults ?? {}
  const set = (field, value) => {
    const next = { ...model }
    if (value === undefined || value === '') delete next[field]
    else next[field] = value
    onChange(next)
  }
  const inheritedInput = info.input ?? info.inputModalities ?? defaults.input ?? ['text']
  const explicitInput = Array.isArray(model[key]) ? model[key] : (Array.isArray(model.input) ? model.input : undefined)
  const input = explicitInput ?? inheritedInput
  const inputSwipe = useSwipeSelect({
    keys: ['text', 'image'],
    isSelected: kind => input.includes(kind),
    canCommit: nextSet => nextSet.size > 0,
    disabled,
    onCommit: (nextSet) => {
      const next = ['text', 'image'].filter(kind => nextSet.has(kind))
      if (next.length === 0) return
      const updated = { ...model, [key]: next }
      if (family === 'deepseek' && !next.includes('image')) { delete updated.imagePixelBudget; delete updated.imageMaxBytes; delete updated.imageTargetBytes }
      onChange(updated)
    },
  })
  const idEditable = mode === 'list' || mode === 'inherited'
  const reasoningLevels = detail.models?.reasoningLevels ?? []
  return h('div', { className: 'bt-pv-form' },
    h('div', { className: 'bt-pv-grid' },
      h('label', { className: 'bt-pv-mini' }, h('span', null, t('Display name')),
        h('input', { className: 'bt-input', value: model.name ?? '', placeholder: info.name ?? row.id, disabled, onChange: event => set('name', event.target.value) })),
      h(IdField, { id: model.id, disabled: disabled || !idEditable, taken, onChange: id => onChange({ ...model, id }) }),
      h(CapacityField, { label: t('Context window'), value: model.contextWindow, placeholder: formatCapacity(info.contextWindow ?? defaults.contextWindow) || '1M', disabled, presets: true, autoFocus: focusContext, onFocused, onChange: value => set('contextWindow', value) }),
      h(CapacityField, { label: t('Max output'), value: model.maxTokens, placeholder: formatCapacity(info.maxTokens ?? defaults.maxTokens) || '128K', disabled, onChange: value => set('maxTokens', value) })),
    h('div', { className: 'bt-pv-inline' },
      h('span', { className: 'bt-pv-inline-label' }, t('Input')),
      h('div', { ...inputSwipe.containerProps, className: 'bt-pv-chips', role: 'group', 'aria-label': t('Input') },
        [['text', t('Text'), TextIcon], ['image', t('Images'), ImageIcon]].map(([kind, label, Icon], index) => {
          const itemDisabled = disabled || (input.length === 1 && input.includes(kind))
          return h('button', {
            key: kind, type: 'button', className: 'bt-pv-chip', 'aria-pressed': input.includes(kind), disabled: itemDisabled,
            ...inputSwipe.itemProps(kind, index, itemDisabled),
          }, h(Icon), label)
        }))),
    reasoningLevels.length > 0 ? h(ReasoningEditor, {
      value: model.reasoningEfforts,
      inherited: info.reasoningLevels,
      isCatalog: !detail.declared && row.info !== null,
      savedValue: detail.models?.overrides?.[row.id]?.reasoningEfforts
        ?? detail.models?.user?.find(item => item?.id === row.id)?.reasoningEfforts,
      levels: reasoningLevels,
      levelsOnly: detail.models?.levelsOnly === true,
      disabled,
      onChange: value => set('reasoningEfforts', value),
    }) : null,
    (canDelete || onTest) ? h('div', { className: 'bt-pv-form-foot' },
      onTest ? h('button', { type: 'button', className: 'bt-pv-link', disabled: testing, 'aria-busy': testing || undefined, onClick: onTest },
        testing ? h('span', { className: 'bt-pv-spin', 'data-on': '' }, h(SpinnerIcon)) : h(BoltIcon), testing ? t('Testing…') : t('Test model')) : null,
      canDelete ? h('button', { type: 'button', className: 'bt-pv-link bt-pv-danger', disabled, onClick: onDelete }, h(TrashIcon), t('Remove model')) : null) : null)
}

// A model's reasoning levels: which levels it offers, and the value each one sends.
// Off accepts null (omit parameter) or an explicit wire string (e.g. "none" for OpenAI).
// Built-in catalog models show their native supported level ids without fabricating wire
// spellings; editing levels creates an explicit override (never silently seeding `off: null`)
// with editable API values for every selected level and a one-click reset to built-in.
function ReasoningEditor({ value, inherited, isCatalog = false, savedValue, levels, levelsOnly, disabled, onChange }) {
  const inheritedLevels = Array.isArray(inherited) && inherited.length > 0 ? inherited : undefined
  const customEfforts = value && typeof value === 'object' ? recordOf(value) : undefined
  const usingInherited = value === undefined && inheritedLevels !== undefined
  const restoringCatalog = isCatalog && savedValue === false && value === undefined && inherited === undefined
  const on = value === false ? false : (customEfforts !== undefined || usingInherited || restoringCatalog)
  const shown = levelsOnly ? levels.filter(level => level !== 'off') : levels
  const enable = (next) => {
    if (!next) {
      onChange(isCatalog && inherited !== false ? false : undefined)
      return
    }
    if (value === false && isCatalog && inherited !== false) {
      onChange(undefined)
      return
    }
    onChange(starterEfforts(levels, levelsOnly))
  }
  const levelSwipe = useSwipeSelect({
    keys: shown,
    isSelected: level => (customEfforts ? level in customEfforts : usingInherited ? inheritedLevels.includes(level) : false),
    canCommit: nextSet => [...nextSet].some(level => level !== 'off'),
    disabled: disabled || !on,
    captureSnapshot: () => ({ efforts: customEfforts ? { ...customEfforts } : undefined, fromInherited: usingInherited }),
    onCommit: (nextSet, snapshot) => {
      const source = snapshot ? snapshot.efforts : customEfforts
      const fromInherited = snapshot ? snapshot.fromInherited : usingInherited
      const next = {}
      for (const level of shown) {
        if (!nextSet.has(level)) continue
        // Never silently carry an unverified `off: null` from native catalog metadata
        // (e.g. OpenAI models use `off: "none"` rather than omission). Users can still
        // select `Off` explicitly in their custom override and set its API value below.
        if (level === 'off' && fromInherited && inheritedLevels?.includes('off')) continue
        next[level] = source && Object.hasOwn(source, level) ? source[level] : (level === 'off' ? null : level)
      }
      if (!Object.keys(next).some(item => item !== 'off')) return
      onChange(next)
    },
  })
  const setWire = (level, wire) => {
    if (!customEfforts) return
    onChange({ ...customEfforts, [level]: wire })
  }
  const wired = customEfforts ? shown.filter(level => level in customEfforts) : []
  return h('div', { className: 'bt-pv-reasoning' },
    h('div', { className: 'bt-pv-inline' },
      h('span', { className: 'bt-pv-inline-label' }, t('Reasoning')),
      h(Switch, { on, label: t('Reasoning'), disabled, onChange: enable }),
      isCatalog && customEfforts !== undefined && !disabled
        ? h('button', { type: 'button', className: 'bt-pv-link', onClick: () => onChange(undefined) }, t('Use built-in'))
        : null),
    on ? h('div', { ...levelSwipe.containerProps, className: 'bt-pv-chips bt-pv-levels', role: 'group', 'aria-label': t('Reasoning levels') },
      shown.map((level, index) => h('button', {
        key: level, type: 'button', className: 'bt-pv-chip',
        'aria-pressed': customEfforts ? level in customEfforts : usingInherited ? inheritedLevels.includes(level) : false,
        disabled,
        ...levelSwipe.itemProps(level, index, disabled),
      }, levelName(level)))) : null,
    restoringCatalog ? h('div', { className: 'bt-pv-row-note' }, t('Save to restore the built-in reasoning levels.')) : null,
    on && !levelsOnly && wired.length > 0 ? h('div', { className: 'bt-pv-wires' },
      h('span', { className: 'bt-pv-inline-label' }, t('API value')),
      h('div', { className: 'bt-pv-wire-list' }, wired.map(level => h('label', { key: level, className: 'bt-pv-wire' },
        h('span', null, levelName(level)),
        h('input', {
          className: 'bt-input bt-pv-mono',
          value: customEfforts[level] ?? '',
          placeholder: level === 'off' ? t('Omit') : level,
          disabled,
          spellCheck: false,
          onChange: event => setWire(level, level === 'off' && event.target.value === '' ? null : event.target.value),
          onBlur: (event) => {
            const trimmed = event.target.value.trim()
            if (level === 'off') { setWire('off', trimmed === '' ? null : trimmed); return }
            if (trimmed === '') setWire(level, level)
          },
        }))))) : null)
}

// What the endpoint (or the installed catalog) offers, checked against the list: Update
// list adds the newly checked and drops the unchecked; rows it does not list stay.
function ModelPicker({ candidates, rows, catalogMode, keepUnlisted, error = '', onClearError, onCancel, onApply }) {
  const configured = useMemo(() => new Set(rows.map(row => row.id)), [rows])
  const [selected, setSelected] = useState(() => new Set(candidates.filter(model => catalogMode || configured.has(model.id) || configured.size === 0).map(model => model.id)))
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const visible = needle === '' ? candidates : candidates.filter(model => model.id.toLowerCase().includes(needle) || (model.name ?? '').toLowerCase().includes(needle))
  const added = candidates.filter(model => selected.has(model.id) && !configured.has(model.id)).length
  const removed = candidates.filter(model => !selected.has(model.id) && configured.has(model.id)).length
  const kept = keepUnlisted ? rows.filter(row => !candidates.some(model => model.id === row.id)).length : 0
  const total = candidates.filter(model => selected.has(model.id)).length + kept
  const allVisible = visible.length > 0 && visible.every(model => selected.has(model.id))
  const visibleIds = visible.map(model => model.id)
  const visibleSet = new Set(visibleIds)
  const pickerSwipe = useSwipeSelect({
    keys: visibleIds,
    isSelected: id => selected.has(id),
    touch: false,
    onCommit: (nextVisible) => {
      onClearError?.()
      setSelected((current) => {
        const next = new Set()
        for (const id of current) if (!visibleSet.has(id)) next.add(id)
        for (const id of nextVisible) next.add(id)
        return next
      })
    },
  })
  const toggleVisible = () => {
    onClearError?.()
    setSelected((current) => {
      const next = new Set(current)
      for (const model of visible) {
        if (allVisible) next.delete(model.id)
        else next.add(model.id)
      }
      return next
    })
  }
  return h('div', { className: 'bt-pv-picker' },
    h('div', { className: 'bt-pv-picker-head' },
      h('label', { className: 'bt-pv-search' }, h(SearchIcon),
        h('input', { autoFocus: true, value: query, placeholder: t('Search {count} models', { count: candidates.length }), 'aria-label': t('Search models'), spellCheck: false, onChange: event => setQuery(event.target.value), onKeyDown: (event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onCancel() } } })),
      h('button', { type: 'button', className: 'bt-pv-link', disabled: visible.length === 0, onClick: toggleVisible }, allVisible ? t('Deselect all') : t('Select all'))),
    h('div', { ...pickerSwipe.containerProps, className: 'bt-pv-picker-list', role: 'listbox', 'aria-multiselectable': true, 'aria-label': t('Models') },
      visible.length === 0
        ? h('div', { className: 'bt-pv-empty' }, t('No model matches'))
        : visible.map((model, index) => h('button', {
            key: model.id, type: 'button', role: 'option', className: 'bt-pv-option', 'aria-selected': selected.has(model.id),
            title: model.name && model.name !== model.id ? model.name : model.id,
            ...pickerSwipe.itemProps(model.id, index),
          },
          h('span', { className: 'bt-pv-check', 'aria-hidden': true }, selected.has(model.id) ? h(CheckIcon) : null),
          h('code', { className: 'bt-pv-option-id' }, model.id),
          model.name && model.name !== model.id ? h('span', { className: 'bt-pv-option-name' }, model.name) : null,
          configured.has(model.id) ? h('span', { className: 'bt-pv-option-tag' }, t('In list')) : null))),
    error ? h('div', { className: 'bt-pv-row-note', 'data-error': '', role: 'alert' }, error) : null,
    h('div', { className: 'bt-pv-picker-foot' },
      h('span', { className: 'bt-set-hint' }, t('{count} selected', { count: total }), added > 0 ? ` · +${added}` : '', removed > 0 ? ` · −${removed}` : ''),
      h('div', { className: 'bt-pv-picker-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onCancel }, t('Cancel')),
        h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: total === 0, onClick: () => onApply(selected) }, t('Update list')))))
}

export const MODEL_EDITOR_CSS = `
.bt-pv-models .bt-pv-card{padding:0;overflow:hidden}
.bt-pv-models .bt-pv-card[data-morph]{overflow:hidden}
.bt-pv-rows{display:flex;flex-direction:column}
.bt-pv-model{position:relative;background:var(--bt-card)}
.bt-pv-model+.bt-pv-model{border-top:1px solid var(--bt-line)}
.bt-pv-model[data-dragging]{z-index:2;box-shadow:0 10px 20px -3px rgba(0,0,0,.1),0 4px 6px -4px rgba(0,0,0,.1);border-radius:12px;border-top-color:transparent}
.bt-pv-model[data-dragging]+.bt-pv-model{border-top-color:transparent}
.bt-pv-rows[data-dragging]{user-select:none;-webkit-user-select:none}
.bt-pv-model-line{display:flex;align-items:center;min-height:48px;padding:0 8px 0 4px}
.bt-pv-grip{flex:none;width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;border:0;background:none;color:var(--bt-ink-3);border-radius:6px;cursor:grab;opacity:0;transition:opacity .12s ease,background .12s ease,color .12s ease;touch-action:none}
.bt-pv-model:hover .bt-pv-grip,.bt-pv-grip:focus-visible,.bt-pv-model[data-dragging] .bt-pv-grip{opacity:1}
.bt-pv-grip:hover{background:var(--bt-hover);color:var(--bt-ink-2)}
.bt-pv-model[data-dragging] .bt-pv-grip{cursor:grabbing}
.bt-pv-model-main{flex:1;min-width:0;display:flex;align-items:center;gap:12px;min-height:48px;padding:0 12px 0 8px;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer;border-radius:8px}
.bt-pv-model-line:not(:has(.bt-pv-grip)) .bt-pv-model-main{padding-left:12px}
.bt-pv-model-name{flex:1;min-width:0;display:flex;align-items:baseline;gap:8px;overflow:hidden}
.bt-pv-model-title{font-size:13px;line-height:18px;color:var(--bt-ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:0 1 auto;min-width:0}
.bt-pv-model-id{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:16px;color:var(--bt-ink-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:0 1 auto;min-width:0}
.bt-pv-facts{flex:none;display:flex;align-items:center;gap:4px}
.bt-pv-fact{display:inline-flex;align-items:center;gap:3px;height:20px;padding:0 6px;border-radius:4px;background:var(--bt-tag-bg);color:var(--bt-tag-ink);font-size:11px;line-height:16px;font-variant-numeric:tabular-nums}
.bt-pv-fact svg{width:12px;height:12px}
.bt-pv-facts .bt-sel.bt-pv-fact-sel{min-width:0;height:20px;gap:2px;padding:0 3px 0 6px;border:0;border-radius:4px;background:var(--bt-tag-bg);color:var(--bt-tag-ink);font-size:11px;line-height:16px;font-weight:400;font-variant-numeric:tabular-nums}
.bt-pv-facts .bt-sel.bt-pv-fact-sel:hover:not(:disabled),.bt-pv-facts .bt-sel.bt-pv-fact-sel[aria-expanded=true]{background:var(--bt-hover);border:0}
.bt-pv-facts .bt-sel.bt-pv-fact-sel .bt-sel-caret svg{width:10px;height:10px}
.bt-pv-facts .bt-sel.bt-pv-fact-inherited .bt-sel-label{color:var(--bt-ink-3)}
.bt-pv-row-actions{flex:none;display:inline-flex;align-items:center;gap:2px;margin-left:6px}
.bt-pv-row-btn{flex:none;width:28px;height:28px;border-radius:6px;color:var(--bt-ink-3);transition:background .12s ease,color .12s ease,opacity .12s ease}
.bt-pv-row-btn svg{width:14px;height:14px}
.bt-pv-model:hover .bt-pv-row-btn:not(:disabled){color:var(--bt-ink-2)}
.bt-pv-row-btn:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink)}
.bt-pv-row-btn[data-testing]{color:var(--bt-accent);opacity:1}
.bt-pv-row-del:hover:not(:disabled),.bt-pv-row-del:focus-visible:not(:disabled){color:var(--bt-danger);background:color-mix(in srgb,var(--bt-danger) 10%,transparent)}
.bt-pv-row-btn:disabled:not([data-testing]){opacity:.28;cursor:default}
.bt-pv-row-btn:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-1px}
.bt-pv-test-badge{flex:none;display:inline-flex;align-items:center;gap:3px;height:20px;margin-right:6px;padding:0 6px;border-radius:4px;font-size:11px;line-height:16px;font-weight:500;font-variant-numeric:tabular-nums;white-space:nowrap}
.bt-pv-test-badge svg{width:11px;height:11px}
.bt-pv-test-badge[data-state=ok]{background:color-mix(in srgb,var(--bt-green) 12%,transparent);color:var(--bt-green)}
.bt-pv-test-badge[data-state=error]{background:color-mix(in srgb,var(--bt-danger) 10%,transparent);color:var(--bt-danger)}
.bt-pv-model-err{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:-6px;padding:0 8px 8px 40px;font-size:12px;line-height:16px;color:var(--bt-danger);animation:bt-veil-in .22s ease-out backwards}
.bt-pv-model-line:not(:has(.bt-pv-grip))+.bt-pv-model-err{padding-left:16px}
.bt-pv-model-err-text{min-width:0;overflow-wrap:anywhere}
.bt-pv-err-close{flex:none;width:28px;height:28px;border-radius:6px;color:var(--bt-ink-3)}
.bt-pv-err-close svg{width:12px;height:12px}
.bt-pv-err-close:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-pv-model-toggle{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:6px;background:none;color:inherit;cursor:pointer;transition:background .12s ease}
.bt-pv-model-toggle:hover{background:var(--bt-hover)}
.bt-pv-capacity{position:relative;display:flex;align-items:center;min-width:0}
.bt-pv-capacity .bt-input{flex:1;padding-right:34px}
.bt-pv-capacity .bt-sel.bt-pv-preset{position:absolute;right:2px;top:2px;min-width:0;width:28px;height:28px;padding:0;justify-content:center;border:0;border-radius:6px;background:none}
.bt-pv-capacity .bt-sel.bt-pv-preset:hover:not(:disabled),.bt-pv-capacity .bt-sel.bt-pv-preset[aria-expanded=true]{background:var(--bt-hover)}
.bt-pv-capacity .bt-sel.bt-pv-preset .bt-sel-label{display:none}
.bt-pv-model .bt-chevron{flex:none;color:var(--bt-ink-3)}
.bt-pv-model-main:focus-visible,.bt-pv-grip:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-pv-form{display:flex;flex-direction:column;gap:12px;padding:4px 16px 16px 44px;animation:bt-veil-in .22s ease-out backwards}
.bt-pv-model-line:not(:has(.bt-pv-grip))+.bt-pv-form{padding-left:20px}
.bt-pv-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px 12px}
.bt-pv-mini{display:flex;flex-direction:column;gap:6px;min-width:0}
.bt-pv-mini>span{font-size:12px;line-height:16px;color:var(--bt-ink-2)}
.bt-pv-mini .bt-input{height:32px;width:100%;min-width:0;box-sizing:border-box}
.bt-pv-mini .bt-input[aria-invalid]{border-color:var(--bt-danger)}
.bt-pv-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px}
.bt-pv-inline{display:flex;align-items:center;gap:12px;min-height:28px}
.bt-pv-inline-label{flex:none;width:72px;font-size:12px;line-height:16px;color:var(--bt-ink-2)}
.bt-pv-chips{display:flex;flex-wrap:wrap;gap:6px;touch-action:pan-y;user-select:none;-webkit-user-select:none}
.bt-pv-chip{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 10px;border-radius:999px;border:1px solid var(--bt-line);background:transparent;color:var(--bt-ink-2);font:inherit;font-size:12px;cursor:pointer;transition:background .12s ease,border-color .12s ease,color .12s ease}
.bt-pv-chip svg{width:13px;height:13px}
.bt-pv-chip:hover:not(:disabled){background:var(--bt-hover)}
.bt-pv-chip[aria-pressed=true]{background:color-mix(in srgb,var(--bt-accent) 12%,transparent);border-color:color-mix(in srgb,var(--bt-accent) 45%,transparent);color:var(--bt-ink)}
.bt-pv-chip:disabled{cursor:default}
.bt-pv-chip[aria-pressed=false]:disabled{opacity:.5}
.bt-pv-chip:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-pv-reasoning{display:flex;flex-direction:column;gap:10px}
.bt-pv-levels{padding-left:84px}
.bt-pv-wires{display:flex;align-items:flex-start;gap:12px}
.bt-pv-wires .bt-pv-inline-label{padding-top:8px}
.bt-pv-wire-list{flex:1;display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px}
.bt-pv-wire{display:flex;align-items:center;gap:6px;min-width:0}
.bt-pv-wire>span{flex:none;font-size:12px;color:var(--bt-ink-3);min-width:44px}
.bt-pv-wire .bt-input{height:30px;flex:1;min-width:0}
.bt-pv-form-foot{display:flex;justify-content:flex-end;gap:8px}
.bt-pv-add{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--bt-line);animation:bt-veil-in .22s ease-out backwards}
.bt-pv-add .bt-input{flex:1;min-width:0;height:32px}
.bt-pv-filter{padding:8px 10px;border-bottom:1px solid var(--bt-line)}
.bt-pv-filter .bt-pv-search{height:30px}
.bt-pv-list-foot.bt-pv-more{justify-content:center}
.bt-pv-empty{padding:20px 16px;text-align:center;font-size:13px;line-height:18px;color:var(--bt-ink-3)}
.bt-pv-list-foot{display:flex;justify-content:flex-start;padding:8px 12px;border-top:1px solid var(--bt-line)}
.bt-pv-row-note{padding:8px 16px;font-size:12px;line-height:16px;color:var(--bt-ink-2);border-top:1px solid var(--bt-line)}
.bt-pv-row-note[data-error]{color:var(--bt-danger)}
.bt-pv-note-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px 6px 14px}
.bt-pv-note-top{border-top:0;border-bottom:1px solid var(--bt-line);animation:bt-veil-in .22s ease-out backwards}
.bt-pv-note-text{min-width:0;overflow-wrap:anywhere}
.bt-pv-conn-status{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px 6px 14px;border-top:1px solid var(--bt-line);font-size:12px;line-height:16px;color:var(--bt-ink-2);animation:bt-veil-in .22s ease-out backwards}
.bt-pv-conn-status-copy{display:inline-flex;align-items:center;gap:6px;min-width:0;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.bt-pv-conn-status[data-state=ok] .bt-pv-conn-status-copy{color:var(--bt-green)}
.bt-pv-conn-status[data-state=ok] .bt-pv-conn-status-copy svg{flex:none;width:13px;height:13px}
.bt-pv-conn-status[data-state=error] .bt-pv-conn-status-copy{color:var(--bt-danger)}
.bt-pv-spin{display:inline-flex}
.bt-pv-spin[data-on]{animation:bt-pv-turn .9s linear infinite}
@keyframes bt-pv-turn{to{rotate:360deg}}
.bt-pv-picker{display:flex;flex-direction:column;animation:bt-veil-in .22s ease-out backwards}
.bt-pv-picker-head{display:flex;align-items:center;gap:12px;padding:10px 12px;border-bottom:1px solid var(--bt-line)}
.bt-pv-search{flex:1;display:flex;align-items:center;gap:8px;height:32px;padding:0 10px;border-radius:8px;background:var(--bt-hover);color:var(--bt-ink-3);min-width:0}
.bt-pv-search input{flex:1;min-width:0;border:0;background:none;outline:none;font:inherit;font-size:13px;color:var(--bt-ink)}
.bt-pv-picker-list{max-height:320px;overflow-y:auto;scrollbar-width:thin;padding:4px}
.bt-pv-picker-list[data-swiping]{user-select:none;-webkit-user-select:none}
.bt-pv-option{display:flex;align-items:center;gap:10px;width:100%;min-height:34px;padding:0 10px;border:0;border-radius:6px;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.bt-pv-option:hover{background:var(--bt-hover)}
.bt-pv-option:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-pv-check{flex:none;width:16px;height:16px;border-radius:4px;border:1px solid var(--bt-line-2);display:inline-flex;align-items:center;justify-content:center;color:var(--bt-accent-ink);transition:background .12s ease,border-color .12s ease}
.bt-pv-check svg{width:12px;height:12px}
.bt-pv-option[aria-selected=true] .bt-pv-check{background:var(--bt-accent);border-color:var(--bt-accent)}
.bt-pv-option-id{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;color:var(--bt-ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;flex:0 1 auto}
.bt-pv-option-name{font-size:12px;color:var(--bt-ink-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;flex:1}
.bt-pv-option-tag{margin-left:auto;flex:none;font-size:11px;line-height:16px;color:var(--bt-ink-3)}
.bt-pv-picker-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 12px;border-top:1px solid var(--bt-line)}
.bt-pv-picker-foot .bt-set-hint{margin:0;font-variant-numeric:tabular-nums}
.bt-pv-picker-actions{display:flex;gap:8px}
@container (max-width:520px){.bt-pv-grid{grid-template-columns:minmax(0,1fr)}.bt-pv-form{padding-left:16px}.bt-pv-model-err,.bt-pv-model-line:not(:has(.bt-pv-grip))+.bt-pv-model-err{padding-left:16px}.bt-pv-levels{padding-left:0}.bt-pv-facts{display:none}}
@media (max-width:768px){.bt-pv-grid{grid-template-columns:minmax(0,1fr)}.bt-pv-form{padding-left:16px}.bt-pv-model-err,.bt-pv-model-line:not(:has(.bt-pv-grip))+.bt-pv-model-err{padding-left:16px}.bt-pv-levels{padding-left:0}.bt-pv-grip{opacity:1}}
@media (prefers-reduced-motion:reduce){.bt-pv-form,.bt-pv-add,.bt-pv-picker,.bt-pv-model-err,.bt-pv-conn-status,.bt-pv-note-top{animation:none}.bt-pv-spin[data-on]{animation:none}}
`
