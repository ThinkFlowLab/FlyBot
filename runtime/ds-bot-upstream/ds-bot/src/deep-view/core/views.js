// Adapted from @klarkxy/dsh-deep-view 0.4.0 (Apache-2.0) with DS Bot backward
// compatibility for `confirm`, `form`, and `html` components.

import { compileFormula, createScope, evaluate, isName, MATH_CONSTANTS, show } from './formula.js'
import {
  ANSWER_TYPES, CANONICAL_TYPE, CHART_KINDS, COMPONENTS, CONTAINER_TYPES,
  INPUT_TYPES, LAYOUT_TYPES, NEEDS_AUTO_ID, PROPS, isInputNode,
} from './registry.js'

let dagreLib = null
export function setDagre(lib) { dagreLib = lib }

export { CHART_KINDS }

// One series describes the whole shape, and a histogram bin count cannot be negative.
const SINGLE_SERIES_KINDS = new Set(['donut', 'waterfall', 'histogram'])
const NON_NEGATIVE_KINDS = new Set(['histogram'])
// Only these kinds draw a value axis, so only they can place a target line or
// an annotation; the others would drop them silently.
const VALUE_AXIS_KINDS = new Set(['bar', 'hbar', 'line', 'area', 'histogram', 'waterfall'])

const TONES = ['good', 'warn', 'bad', 'accent']
const TEXT_TONES = ['muted']
const CALLOUT_TONES = ['info', 'good', 'warn', 'bad']
const BADGE_TONES = ['neutral', 'good', 'warn', 'bad', 'accent']
const TABLE_FORMATS = ['number', 'currency', 'percent', 'badge', 'bar', 'sparkline']
const STEP_STATUSES = ['done', 'active', 'pending', 'blocked']

const INTERACTIVE = ANSWER_TYPES
const INPUTS = new Set(INPUT_TYPES)
const DISPLAY_TYPES = new Set([
  ...LAYOUT_TYPES,
  'text', 'metric', 'table', 'chart', 'progress', 'callout', 'sources', 'steps', 'badge', 'image',
])

const MAX_DEPTH = 8
const MAX_NORMALIZE_DEPTH = 64
const MAX_NODES = 64
const MAX_CHILDREN = 16
const MAX_TEXT = 2000
const MAX_CELL = 400
const MAX_COLUMNS = 8
const MAX_ROWS = 50
const MAX_OPTIONS = 8
const MAX_FIELDS = 6
const FIELD_PROPS = ['id', 'label', 'placeholder', 'value', 'multiline', 'readOnly']
const MAX_PANELS = 8
const MAX_STEPS = 12
const SUMMARY_PART = 40
const SUMMARY_COUNT = 8

// Images come from https URLs or a relative workspace image path.
const TRUSTED_IMAGE = /^https:\/\/[^\s]+$/i
const isTrustedImage = value => typeof value === 'string' && TRUSTED_IMAGE.test(value)
const WORKSPACE_IMAGE = /^(?![/\\])(?!.*(?:^|\/)\.\.(?:\/|$))[\p{L}\p{N}._-][\p{L}\p{N}._\/-]*\.(?:png|jpe?g|gif|webp|avif)$/iu
const isWorkspaceImage = value => typeof value === 'string' && value.length <= 200 && !value.includes('\\') && !value.includes('\0') && WORKSPACE_IMAGE.test(value)
const isImageSource = value => isTrustedImage(value) || isWorkspaceImage(value)

const RESERVED = new Set(['true', 'false'])
const FORBIDDEN_PROPS = new Set(['__proto__', 'constructor', 'prototype'])
// An id that names a prototype member would write through an answer object, so
// it is refused wherever a list of ids is declared.
const isSafeId = value => isName(value) && !RESERVED.has(value) && !FORBIDDEN_PROPS.has(value)
// UTF-8 bytes of the blueprint JSON plus the title. Not a wrapped document:
// the tool rejects a show_view whose viewBytes() is over this before it
// normalizes or validates, so the number has to be the bytes the model sent.
export const VIEW_BYTE_LIMIT = 8192

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const quoted = value => JSON.stringify(value)
const allowed = list => list.join(', ')
const isNumber = value => typeof value === 'number' && Number.isFinite(value)
const isScalar = value => typeof value === 'string' || typeof value === 'boolean' || isNumber(value)
const setOwn = (target, key, value) => Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true })

// `{ "=": "a * b" }`: a value worked out from the view's inputs.
export const isFormula = value => isRecord(value) && Object.keys(value).length === 1 && Object.hasOwn(value, '=')

export function viewBytes(title, view) {
  return new TextEncoder().encode(`${JSON.stringify(view) ?? ''}${title ?? ''}`).length
}

const NUMERIC = ['value', 'percent', 'min', 'max', 'step', 'height']
const numeric = value => (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value)) ? Number(value) : value)

const METRIC_TONE_ALIASES = {
  success: 'good', positive: 'good', ok: 'good',
  warning: 'warn', caution: 'warn',
  error: 'bad', danger: 'bad', critical: 'bad', negative: 'bad',
  info: 'accent', primary: 'accent', highlight: 'accent',
}
const CALLOUT_TONE_ALIASES = {
  neutral: 'info', accent: 'info', primary: 'info', default: 'info', note: 'info', tip: 'info',
  success: 'good', positive: 'good', ok: 'good',
  warning: 'warn', caution: 'warn',
  error: 'bad', danger: 'bad', critical: 'bad',
}
const FLOW_TONE_ALIASES = {
  good: 'success', positive: 'success', ok: 'success',
  info: 'accent', primary: 'accent', highlight: 'accent',
  warning: 'warn', caution: 'warn',
  error: 'bad', danger: 'bad', critical: 'bad',
  default: 'neutral', muted: 'neutral',
}
const CHART_KIND_ALIASES = {
  pie: 'donut',
  column: 'bar', vertical: 'bar',
  horizontal: 'hbar', 'horizontal-bar': 'hbar', 'bar-horizontal': 'hbar',
}
const STEP_STATUS_ALIASES = {
  completed: 'done', complete: 'done', success: 'done', finished: 'done',
  running: 'active', in_progress: 'active', 'in-progress': 'active', current: 'active', ongoing: 'active',
  todo: 'pending', waiting: 'pending', queued: 'pending',
  error: 'blocked', failed: 'blocked',
}
const asArray = value => isRecord(value) ? [value] : value
const boolean = value => typeof value === 'string' && /^(true|false)$/i.test(value.trim()) ? value.trim().toLowerCase() === 'true' : value
const coordinatePair = value => Array.isArray(value) && value.length === 2 ? value.map(numeric) : value
const mapProps = (item, fields) => {
  if (!isRecord(item) || Object.hasOwn(item, '__proto__')) return item
  const next = {}
  for (const key of Object.keys(item)) setOwn(next, key, Object.hasOwn(fields, key) ? fields[key](item[key]) : item[key])
  return next
}

function safeIdentifier(raw, fallbackPrefix, used) {
  const cleaned = typeof raw === 'string'
    ? raw.trim().replace(/[^A-Za-z0-9_]+/g, '_').replace(/^(\d)/, '_$1').replace(/^_+$/, '')
    : ''
  let candidate = cleaned !== '' && isSafeId(cleaned) ? cleaned : fallbackPrefix
  if (used) {
    let suffix = 2
    const base = candidate
    while (used.has(candidate) || !isSafeId(candidate)) candidate = `${base}_${suffix++}`
    used.add(candidate)
  }
  return candidate
}

const FLOW_NODE_WIDTH = 180
const FLOW_NODE_HEIGHT = 64
const FLOW_GROUP_PADDING = 26
const FLOW_GROUP_LABEL = 20

function flowGroupsOf(nodes, declared) {
  if (!Array.isArray(declared) || declared.length === 0) return []
  const groups = new Map()
  for (const group of declared) {
    if (!isRecord(group) || typeof group.id !== 'string' || group.id === '') continue
    groups.set(group.id, { id: group.id, label: typeof group.label === 'string' ? group.label : group.id, nodes: [] })
  }
  const member = new Set()
  for (const group of declared) {
    if (!isRecord(group) || typeof group.id !== 'string' || group.id === '') continue
    const target = groups.get(group.id)
    for (const nodeId of Array.isArray(group.nodes) ? group.nodes : []) {
      if (typeof nodeId !== 'string' || nodeId === '') continue
      target.nodes.push(nodeId)
      member.add(nodeId)
    }
  }
  for (const item of Array.isArray(nodes) ? nodes : []) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.group !== 'string' || member.has(item.id)) continue
    const target = groups.get(item.group)
    if (target === undefined) continue
    target.nodes.push(item.id)
    member.add(item.id)
  }
  return [...groups.values()].filter(group => group.nodes.length > 0)
}

function flowGroupBoxes(groups, nodes) {
  if (groups.length === 0) return groups
  const byId = new Map((Array.isArray(nodes) ? nodes : []).filter(isRecord).map(item => [item.id, item]))
  return groups.map(group => {
    const members = group.nodes.map(id => byId.get(id)).filter(item => item !== undefined && isNumber(item.x) && isNumber(item.y))
    if (members.length === 0) return group
    const xs = members.map(item => item.x)
    const ys = members.map(item => item.y)
    const x = Math.min(...xs) - FLOW_GROUP_PADDING
    const y = Math.min(...ys) - FLOW_GROUP_PADDING - FLOW_GROUP_LABEL
    const width = Math.max(...xs) + FLOW_NODE_WIDTH + FLOW_GROUP_PADDING - x
    const height = Math.max(...ys) + FLOW_NODE_HEIGHT + FLOW_GROUP_PADDING - y
    return { ...group, x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) }
  })
}

function autoLayoutFlow(nodes, edges, direction, groups) {
  const list = Array.isArray(groups) ? groups : []
  if (!Array.isArray(nodes) || nodes.length === 0 || !nodes.every(item => isRecord(item))) {
    return { nodes, groups: flowGroupBoxes(list, nodes) }
  }
  const allMissing = nodes.every(item => item.x === undefined && item.y === undefined)
  const allZero = nodes.length > 1 && nodes.every(item => item.x === 0 && item.y === 0)
  const anyBothMissing = nodes.some(item => item.x === undefined && item.y === undefined)
  if (!allMissing && !allZero && !anyBothMissing) return { nodes, groups: flowGroupBoxes(list, nodes) }

  const ids = nodes.map(item => (typeof item.id === 'string' ? item.id : ''))
  const indexById = new Map(ids.map((id, index) => [id, index]))
  const outgoing = Array.from({ length: nodes.length }, () => [])
  const indegree = new Array(nodes.length).fill(0)
  const links = []
  for (const edge of Array.isArray(edges) ? edges : []) {
    if (!isRecord(edge)) continue
    const u = indexById.get(edge.source)
    const v = indexById.get(edge.target)
    if (u === undefined || v === undefined || u === v) continue
    outgoing[u].push(v)
    indegree[v] += 1
    links.push([edge.source, edge.target])
  }

  const rank = new Array(nodes.length).fill(0)
  const remaining = [...indegree]
  const settled = new Array(nodes.length).fill(false)
  let processed = 0
  while (processed < nodes.length) {
    const queue = []
    for (let index = 0; index < nodes.length; index += 1) if (!settled[index] && remaining[index] <= 0) queue.push(index)
    if (queue.length === 0) {
      const next = settled.findIndex(value => !value)
      if (next >= 0) queue.push(next)
    }
    for (const u of queue) {
      settled[u] = true
      processed += 1
      for (const v of outgoing[u]) {
        if (!settled[v]) rank[v] = Math.max(rank[v], Math.min(nodes.length - 1, rank[u] + 1))
        remaining[v] -= 1
      }
    }
  }
  const rankdir = direction === 'LR' || direction === 'TB' ? direction : Math.max(...rank, 0) >= 4 ? 'TB' : 'LR'

  if (dagreLib === null) {
    const byRank = new Map()
    for (let index = 0; index < nodes.length; index += 1) {
      const listAtRank = byRank.get(rank[index]) ?? []
      listAtRank.push(index)
      byRank.set(rank[index], listAtRank)
    }
    const placed = nodes.map((item, index) => {
      const needs = allMissing || allZero || (item.x === undefined && item.y === undefined)
      if (!needs) return item
      const col = rank[index]
      const row = (byRank.get(col) ?? []).indexOf(index)
      const next = {}
      for (const key of Object.keys(item)) setOwn(next, key, item[key])
      setOwn(next, 'x', rankdir === 'TB' ? row * (FLOW_NODE_WIDTH + 44) : col * (FLOW_NODE_WIDTH + 76))
      setOwn(next, 'y', rankdir === 'TB' ? col * (FLOW_NODE_HEIGHT + 76) : row * (FLOW_NODE_HEIGHT + 44))
      return next
    })
    return { nodes: placed, groups: flowGroupBoxes(list, placed) }
  }

  let graph
  try {
    graph = new dagreLib.graphlib.Graph({ directed: true, multigraph: false, compound: list.length > 0 })
    graph.setGraph({ rankdir, nodesep: 44, ranksep: 76, marginx: 0, marginy: 0 })
    graph.setDefaultEdgeLabel(() => ({}))
    for (const id of ids) if (id !== '') graph.setNode(id, { width: FLOW_NODE_WIDTH, height: FLOW_NODE_HEIGHT })
    for (const group of list) graph.setNode(`group:${group.id}`, {})
    for (const group of list) for (const nodeId of group.nodes) if (graph.hasNode(nodeId)) graph.setParent(nodeId, `group:${group.id}`)
    for (const [source, target] of links) if (graph.hasNode(source) && graph.hasNode(target)) graph.setEdge(source, target)
    dagreLib.layout(graph)
  } catch {
    return { nodes, groups: flowGroupBoxes(list, nodes) }
  }

  const placed = nodes.map((item, index) => {
    const needs = allMissing || allZero || (item.x === undefined && item.y === undefined)
    const position = graph.node(ids[index])
    if (!needs || position === undefined || !isNumber(position.x) || !isNumber(position.y)) return item
    const next = {}
    for (const key of Object.keys(item)) setOwn(next, key, item[key])
    setOwn(next, 'x', Math.round(position.x - FLOW_NODE_WIDTH / 2))
    setOwn(next, 'y', Math.round(position.y - FLOW_NODE_HEIGHT / 2))
    return next
  })
  return { nodes: placed, groups: flowGroupBoxes(list, placed) }
}

// A table cell may hold an inline badge.
function normalizeBadgeCell(cell) {
  if (!isRecord(cell) || Object.hasOwn(cell, '__proto__')) return cell
  const type = typeof cell.type === 'string' ? CANONICAL_TYPE.get(cell.type.trim().toLowerCase()) : undefined
  if (type !== 'badge') return cell
  const next = {}
  for (const key of Object.keys(cell)) {
    if (key === 'type') setOwn(next, 'type', 'badge')
    else if (key === 'text' && isScalar(cell[key]) && typeof cell[key] !== 'string') setOwn(next, 'text', String(cell[key]))
    else if (key === 'tone' && typeof cell[key] === 'string') {
      const tone = cell[key].trim().toLowerCase()
      setOwn(next, 'tone', Object.hasOwn(METRIC_TONE_ALIASES, tone) ? METRIC_TONE_ALIASES[tone] : tone)
    } else setOwn(next, key, cell[key])
  }
  return next
}

function normalizeComponent(out, depth, state) {
  if (Object.hasOwn(out, '__proto__')) return out
  const raw = typeof out.type === 'string' ? out.type.trim() : out.type
  const type = typeof raw === 'string' ? CANONICAL_TYPE.get(raw.toLowerCase()) ?? raw.toLowerCase() : raw
  if (type !== out.type) setOwn(out, 'type', type)
  if (typeof type !== 'string' || !COMPONENTS.includes(type)) return out

  if (type === 'chart' && typeof out.kind === 'string') {
    const foldedKind = out.kind.trim().toLowerCase()
    setOwn(out, 'kind', Object.hasOwn(CHART_KIND_ALIASES, foldedKind) ? CHART_KIND_ALIASES[foldedKind] : foldedKind)
  }

  // Providers and models often omit brackets around a one-item collection.
  const collections = CONTAINER_TYPES.has(type) ? ['children']
    : type === 'table' ? ['columns', 'rows']
      : type === 'chart' ? (out.kind === 'scatter' ? ['data'] : ['categories', 'series', 'annotations'])
        : type === 'steps' || type === 'sources' ? ['items']
          : type === 'flow' ? ['nodes', 'edges', 'groups']
            : type === 'math' ? ['mathPoints', 'curves', 'vectors', 'intervals']
              : type === 'progress' ? ['segments']
                : type === 'map' ? ['locations', 'routes']
                  : type === 'choice' || type === 'options' ? ['options']
                    : type === 'form' ? ['fields'] : []
  for (const key of collections) if (Object.hasOwn(out, key)) setOwn(out, key, asArray(out[key]))

  for (const key of ['delta', 'target']) if (Object.hasOwn(out, key)) setOwn(out, key, numeric(out[key]))
  for (const key of ['stacked', 'sortable', 'freezeFirstColumn', 'numbered', 'collapsible', 'panZoom']) {
    if (Object.hasOwn(out, key)) setOwn(out, key, boolean(out[key]))
  }
  if (Array.isArray(out.trend)) setOwn(out, 'trend', out.trend.map(numeric))
  if (Array.isArray(out.highlightRows)) setOwn(out, 'highlightRows', out.highlightRows.map(numeric))

  if (typeof out.title === 'string') {
    const trimmed = out.title.trim()
    delete out.title
    if (depth > 0 && trimmed !== '') {
      if (PROPS[type].includes('label') && out.label === undefined) setOwn(out, 'label', trimmed)
      else if (PROPS[type].includes('caption') && out.caption === undefined) setOwn(out, 'caption', trimmed)
    }
  }

  if (typeof out.tone === 'string') {
    if (type === 'metric' || type === 'progress') {
      if (out.tone === 'neutral' || out.tone === 'default') delete out.tone
      else if (Object.hasOwn(METRIC_TONE_ALIASES, out.tone)) setOwn(out, 'tone', METRIC_TONE_ALIASES[out.tone])
    } else if (type === 'callout') {
      if (Object.hasOwn(CALLOUT_TONE_ALIASES, out.tone)) setOwn(out, 'tone', CALLOUT_TONE_ALIASES[out.tone])
    } else if (type === 'text') {
      if (out.tone === 'default' || out.tone === 'neutral') delete out.tone
      else if (out.tone === 'secondary' || out.tone === 'subtle') setOwn(out, 'tone', 'muted')
    } else if (type === 'badge') {
      const tone = out.tone.trim().toLowerCase()
      setOwn(out, 'tone', Object.hasOwn(METRIC_TONE_ALIASES, tone) ? METRIC_TONE_ALIASES[tone] : tone)
    }
  }

  const needsAutoId = NEEDS_AUTO_ID.has(type) || (type === 'chart' && out.kind === 'scatter')
  if (needsAutoId) {
    const prefix = type === 'chart' ? 'scatter' : type
    if (out.id === undefined) {
      setOwn(out, 'id', safeIdentifier('', `${prefix}_${++state.seq}`, state.ids))
    } else if (typeof out.id === 'string' && out.id.trim() !== '' && !isName(out.id) && !RESERVED.has(out.id)) {
      setOwn(out, 'id', safeIdentifier(out.id, `${prefix}_${++state.seq}`, state.ids))
    } else if (typeof out.id === 'string' && isName(out.id)) {
      state.ids.add(out.id)
    }
  } else if (INPUTS.has(type) && typeof out.id === 'string' && out.id.trim() !== '' && !isName(out.id) && !RESERVED.has(out.id)) {
    setOwn(out, 'id', safeIdentifier(out.id, `${type}_${++state.seq}`, state.ids))
  }

  if ((type === 'text' || type === 'callout' || type === 'badge') && isScalar(out.text) && typeof out.text !== 'string') {
    setOwn(out, 'text', String(out.text))
  }
  for (const key of ['label', 'caption', 'unit']) {
    if (isScalar(out[key]) && typeof out[key] !== 'string') setOwn(out, key, String(out[key]))
  }
  if (['slider', 'number', 'choice', 'toggle', 'input'].includes(type) && out.label === undefined && typeof out.id === 'string') {
    setOwn(out, 'label', out.id)
  }

  if (type === 'choice' || type === 'options') {
    if (out.multi !== undefined) setOwn(out, 'multi', boolean(out.multi))
    if (out.allowCustom !== undefined) setOwn(out, 'allowCustom', boolean(out.allowCustom))
    if (isScalar(out.customPlaceholder) && typeof out.customPlaceholder !== 'string') setOwn(out, 'customPlaceholder', String(out.customPlaceholder))
    if (Array.isArray(out.options)) {
      setOwn(out, 'options', out.options.map(option => {
        if (isScalar(option)) return { label: String(option), ...(type === 'choice' ? { value: numeric(option) } : {}) }
        if (!isRecord(option) || Object.hasOwn(option, '__proto__')) return option
        const next = {}
        for (const key of Object.keys(option)) {
          if (['title', 'name', 'text'].includes(key) && option.label === undefined) setOwn(next, 'label', option[key])
          else setOwn(next, key, option[key])
        }
        if (isScalar(next.label) && typeof next.label !== 'string') setOwn(next, 'label', String(next.label))
        return next
      }))
    }
    if (type === 'choice' && out.multi === true && Array.isArray(out.value)) setOwn(out, 'value', out.value.map(numeric))
  }
  if (type === 'toggle' && out.value !== undefined) setOwn(out, 'value', boolean(out.value))

  if (type === 'table') {
    if (out.columns === undefined && Array.isArray(out.rows) && out.rows.every(row => isRecord(row) && !isFormula(row))) {
      const keys = []
      for (const row of out.rows) {
        for (const key of Object.keys(row)) if (!FORBIDDEN_PROPS.has(key) && !keys.includes(key)) keys.push(key)
      }
      if (keys.length > 0) setOwn(out, 'columns', keys.map(key => ({ key, label: key })))
    }
    if (Array.isArray(out.columns)) {
      const cols = out.columns.map((col, idx) => {
        if (typeof col === 'string') return { key: `col_${idx}`, label: col }
        if (!isRecord(col) || Object.hasOwn(col, '__proto__')) return col
        const keys = Object.keys(col)
        if (keys.some(k => !['key', 'id', 'label', 'title', 'name', 'format', 'currency'].includes(k))) return col
        const label = typeof col.label === 'string' ? col.label
          : typeof col.title === 'string' ? col.title
            : typeof col.name === 'string' ? col.name : col.label
        const key = typeof col.key === 'string' && col.key !== '' ? col.key
          : typeof col.id === 'string' && col.id !== '' ? col.id
            : typeof label === 'string' ? `col_${idx}` : col.key
        const nextCol = {}
        if (key !== undefined) setOwn(nextCol, 'key', key)
        if (label !== undefined) setOwn(nextCol, 'label', label)
        if (col.format !== undefined) setOwn(nextCol, 'format', col.format)
        if (col.currency !== undefined) setOwn(nextCol, 'currency', col.currency)
        return nextCol
      })
      setOwn(out, 'columns', cols)
      if (Array.isArray(out.rows)) {
        setOwn(out, 'rows', out.rows.map(row => {
          if (!isRecord(row) || isFormula(row)) return row
          return cols.map(col => isRecord(col)
            ? (Object.hasOwn(row, col.key) ? row[col.key] : Object.hasOwn(row, col.label) ? row[col.label] : '')
            : '')
        }))
      }
    }
    if (Array.isArray(out.rows)) {
      const sparklineColumns = new Set((Array.isArray(out.columns) ? out.columns : [])
        .map((col, index) => (isRecord(col) && col.format === 'sparkline' ? index : -1))
        .filter(index => index >= 0))
      setOwn(out, 'rows', out.rows.map(row => Array.isArray(row)
        ? row.map((cell, index) => (sparklineColumns.has(index) && Array.isArray(cell) ? cell.map(numeric) : normalizeBadgeCell(cell)))
        : row))
    }
  } else if (type === 'chart') {
    if (out.kind === 'scatter') {
      if (Array.isArray(out.data)) {
        setOwn(out, 'data', out.data.map(row => {
          if (!isRecord(row) || Object.hasOwn(row, '__proto__')) return row
          const next = {}
          for (const key of Object.keys(row)) setOwn(next, key, key === out.xKey || key === out.yKey ? numeric(row[key]) : row[key])
          return next
        }))
      }
    } else {
      if (out.categories === undefined && Array.isArray(out.labels)) {
        setOwn(out, 'categories', out.labels)
        delete out.labels
      }
      if (Array.isArray(out.annotations)) setOwn(out, 'annotations', out.annotations.map(annotation => mapProps(annotation, { value: numeric })))
      if (Array.isArray(out.series)) {
        setOwn(out, 'series', out.series.map(item => {
          if (!isRecord(item) || Object.hasOwn(item, '__proto__')) return item
          const nextSeries = {}
          for (const k of Object.keys(item)) {
            if (k === 'label' && item.name === undefined) setOwn(nextSeries, 'name', item.label)
            else if (k === 'data' && item.values === undefined && Array.isArray(item.data)) setOwn(nextSeries, 'values', item.data.map(numeric))
            else setOwn(nextSeries, k, item[k])
          }
          return nextSeries
        }))
      }
    }
  } else if (type === 'progress' && Array.isArray(out.segments)) {
    setOwn(out, 'segments', out.segments.map(segment => mapProps(segment, { value: numeric })))
  } else if (type === 'steps' && Array.isArray(out.items)) {
    setOwn(out, 'items', out.items.map(item => {
      if (!isRecord(item) || Object.hasOwn(item, '__proto__')) return item
      const nextStep = {}
      for (const k of Object.keys(item)) {
        if (k === 'title' && item.label === undefined) setOwn(nextStep, 'label', item.title)
        else if ((k === 'description' || k === 'text') && item.detail === undefined) setOwn(nextStep, 'detail', item[k])
        else if (k === 'status' && typeof item.status === 'string' && Object.hasOwn(STEP_STATUS_ALIASES, item.status)) setOwn(nextStep, 'status', STEP_STATUS_ALIASES[item.status])
        else setOwn(nextStep, k, item[k])
      }
      return nextStep
    }))
  } else if (type === 'math') {
    for (const key of ['domain', 'range']) if (Object.hasOwn(out, key)) setOwn(out, key, coordinatePair(out[key]))
    if (Array.isArray(out.vectors)) setOwn(out, 'vectors', out.vectors.map(vector => mapProps(vector, { from: coordinatePair, to: coordinatePair })))
    if (Array.isArray(out.intervals)) setOwn(out, 'intervals', out.intervals.map(interval => mapProps(interval, { from: numeric, to: numeric })))
    if (Array.isArray(out.curves)) {
      setOwn(out, 'curves', out.curves.map(curve => mapProps(curve, {
        parametric: value => (isRecord(value) ? mapProps(value, { t: coordinatePair }) : value),
      })))
    }
    if (Array.isArray(out.mathPoints)) {
      setOwn(out, 'mathPoints', out.mathPoints.map(point => {
        if (!isRecord(point) || Object.hasOwn(point, '__proto__')) return point
        const next = {}
        for (const key of Object.keys(point)) setOwn(next, key, key === 'x' || key === 'y' ? numeric(point[key]) : point[key])
        return next
      }))
    }
  } else if (type === 'flow') {
    const nodeIds = new Set()
    const remap = new Map()
    if (Array.isArray(out.nodes)) {
      const normalizedNodes = out.nodes.map((item, idx) => {
        if (!isRecord(item) || Object.hasOwn(item, '__proto__')) return item
        const nextNode = {}
        for (const k of Object.keys(item)) {
          if (k === 'title' && item.label === undefined) setOwn(nextNode, 'label', item.title)
          else if ((k === 'description' || k === 'subtitle') && item.detail === undefined) setOwn(nextNode, 'detail', item[k])
          else if (k === 'tone' && typeof item.tone === 'string' && Object.hasOwn(FLOW_TONE_ALIASES, item.tone)) setOwn(nextNode, 'tone', FLOW_TONE_ALIASES[item.tone])
          else setOwn(nextNode, k, item[k])
        }
        if (typeof nextNode.id === 'string' && nextNode.id.trim() !== '') {
          const original = nextNode.id
          if (!isName(original) || RESERVED.has(original)) {
            const safe = safeIdentifier(original, `node_${idx + 1}`, nodeIds)
            remap.set(original, safe)
            setOwn(nextNode, 'id', safe)
          } else nodeIds.add(original)
        } else if (nextNode.id === undefined && typeof nextNode.label === 'string' && nextNode.label.trim() !== '') {
          setOwn(nextNode, 'id', safeIdentifier(nextNode.label, `node_${idx + 1}`, nodeIds))
        }
        if (typeof nextNode.x === 'string') setOwn(nextNode, 'x', numeric(nextNode.x))
        if (typeof nextNode.y === 'string') setOwn(nextNode, 'y', numeric(nextNode.y))
        if (nextNode.emphasis !== undefined) setOwn(nextNode, 'emphasis', boolean(nextNode.emphasis))
        return nextNode
      })
      const edgeIds = new Set()
      const normalizedEdges = Array.isArray(out.edges)
        ? out.edges.map((edge, idx) => {
          if (!isRecord(edge) || Object.hasOwn(edge, '__proto__')) return edge
          const nextEdge = {}
          for (const k of Object.keys(edge)) {
            if (k === 'from' && edge.source === undefined) setOwn(nextEdge, 'source', edge.from)
            else if (k === 'to' && edge.target === undefined) setOwn(nextEdge, 'target', edge.to)
            else if (k === 'tone' && typeof edge.tone === 'string' && Object.hasOwn(FLOW_TONE_ALIASES, edge.tone)) setOwn(nextEdge, 'tone', FLOW_TONE_ALIASES[edge.tone])
            else if (k === 'width') setOwn(nextEdge, 'width', numeric(edge[k]))
            else setOwn(nextEdge, k, edge[k])
          }
          if (typeof nextEdge.source === 'string' && remap.has(nextEdge.source)) setOwn(nextEdge, 'source', remap.get(nextEdge.source))
          if (typeof nextEdge.target === 'string' && remap.has(nextEdge.target)) setOwn(nextEdge, 'target', remap.get(nextEdge.target))
          if (nextEdge.id === undefined || (typeof nextEdge.id === 'string' && (!isName(nextEdge.id) || RESERVED.has(nextEdge.id) || edgeIds.has(nextEdge.id)))) {
            setOwn(nextEdge, 'id', safeIdentifier(typeof nextEdge.id === 'string' ? nextEdge.id : '', `edge_${idx + 1}`, edgeIds))
          } else if (typeof nextEdge.id === 'string') {
            edgeIds.add(nextEdge.id)
          }
          return nextEdge
        })
        : out.edges
      if (normalizedEdges !== undefined) setOwn(out, 'edges', normalizedEdges)
      const normalizedGroups = Array.isArray(out.groups)
        ? out.groups.map(group => mapProps(group, {
          nodes: value => (Array.isArray(value) ? value.map(id => (typeof id === 'string' && remap.has(id) ? remap.get(id) : id)) : value),
        }))
        : out.groups
      const laid = autoLayoutFlow(normalizedNodes, normalizedEdges, out.direction, flowGroupsOf(normalizedNodes, normalizedGroups))
      setOwn(out, 'nodes', laid.nodes)
      const declaredGroups = Array.isArray(normalizedGroups) ? normalizedGroups : []
      const safeGroupIds = declaredGroups.filter(group => isRecord(group) && isSafeId(group.id)).map(group => group.id)
      const groupsUsable = safeGroupIds.length === declaredGroups.length && new Set(safeGroupIds).size === safeGroupIds.length
      if (groupsUsable && laid.groups.length > 0) setOwn(out, 'groups', laid.groups)
      else if (!groupsUsable && normalizedGroups !== undefined) setOwn(out, 'groups', normalizedGroups)
    }
  } else if (type === 'map') {
    if (out.center !== undefined) setOwn(out, 'center', coordinatePair(out.center))
    if (out.zoom !== undefined) setOwn(out, 'zoom', numeric(out.zoom))
    if (Array.isArray(out.routes)) {
      setOwn(out, 'routes', out.routes.map(route => isRecord(route) && Array.isArray(route.coordinates)
        ? { ...route, coordinates: route.coordinates.map(coordinatePair) } : route))
    }
    if (Array.isArray(out.locations)) {
      const locIds = new Set()
      setOwn(out, 'locations', out.locations.map((loc, idx) => {
        if (!isRecord(loc) || Object.hasOwn(loc, '__proto__')) return loc
        const nextLoc = {}
        for (const k of Object.keys(loc)) {
          if (k === 'name' && loc.label === undefined) setOwn(nextLoc, 'label', loc.name)
          else if (k === 'description' && loc.detail === undefined) setOwn(nextLoc, 'detail', loc.description)
          else if ((k === 'lat' || k === 'lng' || k === 'lon') && loc.coordinates === undefined) continue
          else setOwn(nextLoc, k, loc[k])
        }
        if (nextLoc.coordinates !== undefined) setOwn(nextLoc, 'coordinates', coordinatePair(nextLoc.coordinates))
        if (nextLoc.coordinates === undefined && isNumber(numeric(loc.lat)) && isNumber(numeric(loc.lng ?? loc.lon))) {
          setOwn(nextLoc, 'coordinates', [numeric(loc.lng ?? loc.lon), numeric(loc.lat)])
        }
        if (nextLoc.id === undefined || (typeof nextLoc.id === 'string' && nextLoc.id.trim() !== '' && (!isName(nextLoc.id) || RESERVED.has(nextLoc.id)))) {
          setOwn(nextLoc, 'id', safeIdentifier(typeof nextLoc.id === 'string' ? nextLoc.id : '', `loc_${idx + 1}`, locIds))
        } else if (typeof nextLoc.id === 'string') locIds.add(nextLoc.id)
        return nextLoc
      }))
    }
  } else if (type === 'input') {
    if (out.multiline !== undefined) setOwn(out, 'multiline', boolean(out.multiline))
    if (out.readOnly !== undefined) setOwn(out, 'readOnly', boolean(out.readOnly))
    if (out.maxLength !== undefined) setOwn(out, 'maxLength', numeric(out.maxLength))
    if (isScalar(out.value) && typeof out.value !== 'string') setOwn(out, 'value', String(out.value))
  } else if (type === 'form' && Array.isArray(out.fields)) {
    setOwn(out, 'fields', out.fields.map(field => {
      if (!isRecord(field) || Object.hasOwn(field, '__proto__')) return field
      const nextField = {}
      for (const key of Object.keys(field)) {
        if (key === 'multiline' || key === 'readOnly') setOwn(nextField, key, boolean(field[key]))
        else setOwn(nextField, key, field[key])
      }
      return nextField
    }))
  } else if (type === 'image') {
    if (isScalar(out.alt) && typeof out.alt !== 'string') setOwn(out, 'alt', String(out.alt))
  }

  if (DISPLAY_TYPES.has(type) && !(type === 'chart' && out.kind === 'scatter')) {
    for (const key of Object.keys(out)) {
      if (key !== 'type' && !PROPS[type].includes(key) && !FORBIDDEN_PROPS.has(key)) delete out[key]
    }
  }
  return out
}

export function normalizeView(value, depth = 0, state = { seq: 0, ids: new Set(), nesting: 0 }) {
  return normalizeNode(value, depth, state, true, false)
}

function normalizeNode(value, depth, state, asComponent, inFormFields = false) {
  if (state.nesting > MAX_NORMALIZE_DEPTH) return value
  state.nesting += 1
  try {
    if (Array.isArray(value)) return value.map(item => normalizeNode(item, depth, state, asComponent, inFormFields))
    if (!isRecord(value)) return value
    const keys = Object.keys(value)
    if (keys.length === 1 && keys[0] === 'item') {
      let cur = value
      while (isRecord(cur) && Object.keys(cur).length === 1 && Object.hasOwn(cur, 'item')) cur = cur.item
      if (Array.isArray(cur)) return normalizeNode(cur, depth, state, asComponent, inFormFields)
    }
    const out = {}
    const isContainer = asComponent && typeof value.type === 'string' && CONTAINER_TYPES.has(value.type.trim().toLowerCase())
    for (const key of keys) {
      const nextDepth = isContainer && key === 'children' ? depth + 1 : depth
      setOwn(out, key, normalizeNode(value[key], nextDepth, state, isContainer && key === 'children', inFormFields || key === 'fields'))
    }
    const textValue = inFormFields || (typeof out.type === 'string' && out.type.trim().toLowerCase() === 'input')
    for (const field of NUMERIC) if ((field !== 'value' || !textValue) && Object.hasOwn(out, field)) out[field] = numeric(out[field])
    if (Array.isArray(out.values)) out.values = out.values.map(numeric)
    return asComponent ? normalizeComponent(out, depth, state) : out
  } finally {
    state.nesting -= 1
  }
}

export function validateView(view) {
  const ctx = { ids: new Set(), nodes: 0, interactive: false, inputs: new Map(), lets: new Map(), formulas: [] }
  const error = checkNode(view, 'view', 1, ctx) ?? checkFormulas(ctx)
  return error === undefined ? { ok: true, interactive: ctx.interactive } : { ok: false, error }
}

export function checkShownView(title, sent) {
  let bytes
  try { bytes = viewBytes(title, sent) } catch { return { error: 'The view is not JSON data.' } }
  if (bytes > VIEW_BYTE_LIMIT) return { error: `The view is ${bytes} bytes; the limit is ${VIEW_BYTE_LIMIT}.` }
  if (title !== undefined && title !== null && typeof title !== 'string') return { error: 'title: expected a string' }
  const inlineTitle = (title === undefined || title === null || title.trim() === '')
    && isRecord(sent) && typeof sent.type === 'string' && typeof sent.title === 'string'
    ? sent.title : undefined
  if (isRecord(sent) && Object.hasOwn(sent, 'title') && sent.title !== undefined && sent.title !== null && typeof sent.title !== 'string') {
    return { error: 'title: expected a string' }
  }
  const named = String(title || inlineTitle || '').trim()
  let view
  let checked
  try {
    view = normalizeView(sent)
    checked = validateView(view)
  } catch (error) {
    if (error instanceof RangeError) return { error: 'The view is nested too deeply to check.' }
    throw error
  }
  if (!checked.ok) return { error: checked.error }
  const normalizedBytes = viewBytes(named, view)
  if (normalizedBytes > VIEW_BYTE_LIMIT) return { error: `After normalization the view is ${normalizedBytes} bytes; the limit is ${VIEW_BYTE_LIMIT}.` }
  return { title: named, view, interactive: checked.interactive }
}

function checkNode(node, path, depth, ctx) {
  if (!isRecord(node)) return `${path}: expected a component object`
  if (depth > MAX_DEPTH) return `${path}: ${depth} levels exceeds the limit of ${MAX_DEPTH}`
  ctx.nodes += 1
  if (ctx.nodes > MAX_NODES) return `${path}: ${ctx.nodes} components exceeds the limit of ${MAX_NODES}`
  const type = node.type
  if (!COMPONENTS.includes(type)) return `${path}.type: unknown component ${quoted(type)}; allowed: ${allowed(COMPONENTS)}`
  if (node.id !== undefined && !isInputNode(node) && !INTERACTIVE.has(type)) {
    const idError = checkId(node, path, ctx)
    if (idError !== undefined) return idError
  }
  const props = PROPS[type]
  for (const key of Object.keys(node)) {
    if (key === 'type' || props.includes(key)) continue
    return `${path}.${key}: unknown property ${quoted(key)}; allowed: ${allowed(props)}`
  }
  if (INTERACTIVE.has(type)) ctx.interactive = true
  switch (type) {
    case 'stack': case 'row': return checkLayout(node, path, depth, ctx)
    case 'tabs': return checkPanels(node, path, depth, ctx)
    case 'text': return checkText(node, path, ctx)
    case 'callout': return checkCallout(node, path, ctx)
    case 'badge': return checkBadge(node, path, ctx)
    case 'metric': return checkMetric(node, path, ctx)
    case 'progress': return checkProgress(node, path, ctx)
    case 'table': return checkTable(node, path, ctx)
    case 'chart': return checkChart(node, path, ctx)
    case 'steps': return checkSteps(node, path, ctx)
    case 'sources': return checkSources(node, path)
    case 'image': return checkImage(node, path, ctx)
    case 'html': return checkHtml(node, path)
    case 'flow': case 'math': case 'map': return checkRichNode(node, path, ctx)
    case 'slider': case 'number': return checkNumberInput(node, path, ctx)
    case 'choice': return checkChoice(node, path, ctx)
    case 'toggle': return checkToggle(node, path, ctx)
    case 'input': return checkTextInput(node, path, ctx)
    case 'options': return checkOptions(node, path, ctx)
    case 'confirm': return checkConfirm(node, path, ctx)
    case 'form': return checkForm(node, path, ctx)
    default: return checkSubmit(node, path, ctx)
  }
}

function checkLayout(node, path, depth, ctx) {
  if (node.let !== undefined) {
    if (depth !== 1) return `${path}.let: only the outermost component can define names`
    if (!isRecord(node.let)) return `${path}.let: expected an object of names to formulas`
    for (const [name, source] of Object.entries(node.let)) {
      if (!isSafeId(name)) return `${path}.let.${name}: a name is letters, digits and _, and starts with a letter or _`
      if (typeof source !== 'string') return `${path}.let.${name}: expected a formula string`
      ctx.lets.set(name, { source, path: `${path}.let.${name}` })
    }
  }
  if (node.label !== undefined && typeof node.label !== 'string') return `${path}.label: expected a string`
  if (!Array.isArray(node.children)) return `${path}.children: expected an array of 1 to ${MAX_CHILDREN} components`
  if (node.children.length < 1 || node.children.length > MAX_CHILDREN) return `${path}.children: expected 1 to ${MAX_CHILDREN} children; got ${node.children.length}`
  for (let index = 0; index < node.children.length; index += 1) {
    const error = checkNode(node.children[index], `${path}.children[${index}]`, depth + 1, ctx)
    if (error !== undefined) return error
  }
  return undefined
}

function checkValue(node, key, path, ctx, kind, { required = false, max = MAX_TEXT } = {}) {
  const value = node[key]
  const at = `${path}.${key}`
  if (value === undefined) return required ? `${at}: ${expected(kind)}` : undefined
  if (isFormula(value)) {
    ctx.formulas.push({ source: value['='], path: at, kind })
    return undefined
  }
  if (kind === 'number') return isNumber(value) ? undefined : `${at}: ${expected(kind)}`
  if (Array.isArray(kind)) return kind.includes(value) ? undefined : `${at}: unknown tone ${quoted(value)}; allowed: ${allowed(kind)}`
  if (kind === 'string') {
    if (typeof value !== 'string') return `${at}: ${expected(kind)}`
    return value.length > max ? `${at}: ${value.length} characters exceeds the limit of ${max}` : undefined
  }
  if (!isScalar(value)) return `${at}: ${expected(kind)}`
  return undefined
}
const expected = kind => (kind === 'number' ? 'expected a number' : kind === 'string' ? 'expected a string' : Array.isArray(kind) ? `expected one of ${allowed(kind)}` : 'expected a string or a number')
const richLabel = (value, at) => typeof value !== 'string' || value.trim() === '' || value.length > MAX_TEXT ? `${at}: expected a non-empty label` : undefined

function checkPanels(node, path, depth, ctx) {
  if (node.label !== undefined && typeof node.label !== 'string') return `${path}.label: expected a string`
  if (!Array.isArray(node.children)) return `${path}.children: expected an array of 2 to ${MAX_PANELS} panels`
  if (node.children.length < 2 || node.children.length > MAX_PANELS) return `${path}.children: expected 2 to ${MAX_PANELS} panels; got ${node.children.length}`
  const labels = new Set()
  for (let index = 0; index < node.children.length; index += 1) {
    const child = node.children[index], at = `${path}.children[${index}]`
    if (!isRecord(child) || (child.type !== 'stack' && child.type !== 'row')) return `${at}: a panel is a stack or a row carrying a label`
    const error = richLabel(child.label, `${at}.label`) ?? (labels.has(child.label) ? `${at}.label: duplicate label ${quoted(child.label)}` : undefined)
    if (error !== undefined) return error
    labels.add(child.label)
    const childError = checkNode(child, at, depth + 1, ctx)
    if (childError !== undefined) return childError
  }
  return undefined
}

function checkText(node, path, ctx) {
  return checkValue(node, 'text', path, ctx, 'string', { required: true })
    ?? checkValue(node, 'tone', path, ctx, TEXT_TONES)
}

function checkCallout(node, path, ctx) {
  return checkValue(node, 'text', path, ctx, 'string', { required: true })
    ?? checkValue(node, 'tone', path, ctx, CALLOUT_TONES)
}

function checkBadge(node, path, ctx) {
  return checkValue(node, 'text', path, ctx, 'string', { required: true })
    ?? checkValue(node, 'tone', path, ctx, BADGE_TONES)
}

function checkMetric(node, path, ctx) {
  if (typeof node.label !== 'string') return `${path}.label: expected a string`
  if (node.value === undefined) return `${path}.value: expected a string or a number`
  if (typeof node.value === 'number' && !Number.isFinite(node.value)) return `${path}.value: expected a finite number`
  return checkValue(node, 'value', path, ctx, 'scalar')
    ?? checkValue(node, 'unit', path, ctx, 'string')
    ?? checkValue(node, 'tone', path, ctx, TONES)
    ?? checkValue(node, 'caption', path, ctx, 'string')
    ?? checkValue(node, 'delta', path, ctx, 'number')
    ?? checkValue(node, 'deltaLabel', path, ctx, 'string')
    ?? checkValue(node, 'deltaTone', path, ctx, ['good', 'bad', 'neutral'])
    ?? checkValue(node, 'target', path, ctx, 'number')
    ?? checkMetricTrend(node, path)
}

function checkMetricTrend(node, path) {
  if (node.trend === undefined) return undefined
  if (!Array.isArray(node.trend) || node.trend.length < 2 || node.trend.length > 40) return `${path}.trend: expected 2 to 40 numbers`
  for (let index = 0; index < node.trend.length; index += 1) {
    if (!isNumber(node.trend[index])) return `${path}.trend[${index}]: expected a number`
  }
  return undefined
}

function checkProgress(node, path, ctx) {
  if (node.label !== undefined && typeof node.label !== 'string') return `${path}.label: expected a string`
  if (node.variant !== undefined && !['bar', 'ring'].includes(node.variant)) return `${path}.variant: expected bar or ring`
  if (node.segments !== undefined) {
    if (!Array.isArray(node.segments) || node.segments.length === 0 || node.segments.length > 8) return `${path}.segments: expected 1 to 8 segments`
    for (let index = 0; index < node.segments.length; index += 1) {
      const segment = node.segments[index], at = `${path}.segments[${index}]`
      if (!isRecord(segment) || Object.keys(segment).some(key => !['label', 'value', 'tone'].includes(key))) return `${at}: expected { label?, value, tone? }`
      if (segment.label !== undefined && typeof segment.label !== 'string') return `${at}.label: expected a string`
      const valueError = checkValue(segment, 'value', at, ctx, 'number', { required: true })
      if (valueError !== undefined) return valueError
      if (!isFormula(segment.value) && segment.value < 0) return `${at}.value: expected a number from 0 up`
      if (segment.tone !== undefined && !['neutral', ...TONES].includes(segment.tone)) return `${at}.tone: unknown tone ${quoted(segment.tone)}; allowed: ${allowed(['neutral', ...TONES])}`
    }
  } else if ((node.percent === undefined) === (node.value === undefined)) {
    return `${path}: give percent (0 to 100), or value with max`
  }
  if (node.percent !== undefined && !isFormula(node.percent)) {
    if (typeof node.percent !== 'number' || !Number.isFinite(node.percent) || node.percent < 0 || node.percent > 100) return `${path}.percent: expected a number from 0 to 100`
  }
  if (node.value !== undefined && node.max === undefined) return `${path}.max: expected a number with value`
  if (node.value === undefined && node.max !== undefined) return `${path}.value: expected a number with max`
  return checkValue(node, 'percent', path, ctx, 'number')
    ?? checkValue(node, 'value', path, ctx, 'number')
    ?? checkValue(node, 'max', path, ctx, 'number')
    ?? checkValue(node, 'valueLabel', path, ctx, 'scalar')
    ?? checkValue(node, 'tone', path, ctx, TONES)
}

function checkTable(node, path, ctx) {
  if (!Array.isArray(node.columns)) return `${path}.columns: expected an array of at most ${MAX_COLUMNS} columns`
  if (node.columns.length > MAX_COLUMNS) return `${path}.columns: ${node.columns.length} columns exceeds the limit of ${MAX_COLUMNS}`
  for (let index = 0; index < node.columns.length; index += 1) {
    const column = node.columns[index]
    const at = `${path}.columns[${index}]`
    if (!isRecord(column)) return `${at}: expected a column object`
    for (const key of Object.keys(column)) {
      if (key !== 'key' && key !== 'label' && key !== 'format' && key !== 'currency') return `${at}.${key}: unknown property ${quoted(key)}; allowed: key, label, format, currency`
    }
    if (typeof column.key !== 'string' || column.key === '') return `${at}.key: expected a non-empty string`
    if (typeof column.label !== 'string') return `${at}.label: expected a string`
    if (column.format !== undefined && !TABLE_FORMATS.includes(column.format)) return `${at}.format: unknown format ${quoted(column.format)}; allowed: ${allowed(TABLE_FORMATS)}`
    if (column.currency !== undefined && (typeof column.currency !== 'string' || !/^[A-Z]{3}$/.test(column.currency))) return `${at}.currency: expected a three-letter ISO code`
  }
  if (!Array.isArray(node.rows)) return `${path}.rows: expected an array of at most ${MAX_ROWS} rows`
  if (node.rows.length > MAX_ROWS) return `${path}.rows: ${node.rows.length} rows exceeds the limit of ${MAX_ROWS}`
  for (let row = 0; row < node.rows.length; row += 1) {
    const cells = node.rows[row]
    if (!Array.isArray(cells)) return `${path}.rows[${row}]: expected an array of cells`
    for (let column = 0; column < cells.length; column += 1) {
      const at = `${path}.rows[${row}][${column}]`
      if (isFormula(cells[column])) { ctx.formulas.push({ source: cells[column]['='], path: at, kind: 'scalar' }); continue }
      if (node.columns[column]?.format === 'sparkline') {
        if (!Array.isArray(cells[column]) || cells[column].length < 2 || cells[column].length > 40 || cells[column].some(item => !isNumber(item))) return `${at}: expected 2 to 40 numbers`
        continue
      }
      if (isRecord(cells[column]) && cells[column].type === 'badge') {
        const badKey = Object.keys(cells[column]).find(key => key !== 'type' && (FORBIDDEN_PROPS.has(key) || !PROPS.badge.includes(key)))
        if (badKey !== undefined) return `${at}.${badKey}: unknown property ${quoted(badKey)}; allowed: ${allowed(PROPS.badge)}`
        const badgeError = checkBadge(cells[column], at, ctx)
        if (badgeError !== undefined) return badgeError
        continue
      }
      const text = cellText(cells[column])
      if (text.length > MAX_CELL) return `${at}: ${text.length} characters exceeds the limit of ${MAX_CELL}`
    }
  }
  if (node.sortable !== undefined && typeof node.sortable !== 'boolean') return `${path}.sortable: expected a boolean`
  if (node.freezeFirstColumn !== undefined && typeof node.freezeFirstColumn !== 'boolean') return `${path}.freezeFirstColumn: expected a boolean`
  if (node.highlightRows !== undefined) {
    if (!Array.isArray(node.highlightRows) || node.highlightRows.length > MAX_ROWS) return `${path}.highlightRows: expected at most ${MAX_ROWS} row indexes`
    for (const row of node.highlightRows) {
      if (!Number.isInteger(row) || row < 0 || row >= node.rows.length) return `${path}.highlightRows: expected row indexes within the table`
    }
  }
  if (node.caption !== undefined) return checkValue(node, 'caption', path, ctx, 'string')
  return undefined
}

const SCATTER_FORBIDDEN = ['categories', 'series', 'unit', 'stacked', 'target', 'annotations']
const STANDARD_CHART_FORBIDDEN = ['data', 'xKey', 'yKey', 'colorKey', 'select']

function checkScatterChart(node, path, ctx) {
  for (const key of SCATTER_FORBIDDEN) {
    if (node[key] !== undefined) return `${path}.${key}: a scatter chart does not take ${key}`
  }
  const idError = richId(node, path, ctx)
  if (idError !== undefined) return idError
  if (node.caption !== undefined && typeof node.caption !== 'string') return `${path}.caption: expected a string`
  if (!Array.isArray(node.data) || node.data.length < 1 || node.data.length > 200) return `${path}.data: expected 1 to 200 inline records`
  for (const key of ['xKey', 'yKey']) if (!isName(node[key])) return `${path}.${key}: expected a safe field name`
  if (node.colorKey !== undefined && !isName(node.colorKey)) return `${path}.colorKey: expected a safe field name`
  if (node.select !== undefined && node.select !== 'point') return `${path}.select: expected point`
  for (let index = 0; index < node.data.length; index++) {
    const row = node.data[index]
    if (!isRecord(row) || Object.keys(row).some(key => !isName(key)) || Object.keys(row).length > 12) return `${path}.data[${index}]: expected a bounded flat record`
    for (const key of ['xKey', 'yKey']) if (!isNumber(row[node[key]]) || Math.abs(row[node[key]]) > 1e12) return `${path}.data[${index}].${node[key]}: expected a finite number`
    if (node.colorKey !== undefined && !isScalar(row[node.colorKey])) return `${path}.data[${index}].${node.colorKey}: expected a scalar category`
    if (Object.values(row).some(value => !isScalar(value) || (typeof value === 'string' && value.length > MAX_CELL))) return `${path}.data[${index}]: cells must be bounded scalars`
  }
  ctx.inputs.set(node.id, [])
  return undefined
}

function checkChart(node, path, ctx) {
  if (node.kind !== undefined && !CHART_KINDS.includes(node.kind)) return `${path}.kind: unknown chart ${quoted(node.kind)}; allowed: ${allowed(CHART_KINDS)}`
  if (node.kind === 'scatter') return checkScatterChart(node, path, ctx)
  for (const key of STANDARD_CHART_FORBIDDEN) {
    if (node[key] !== undefined) return `${path}.${key}: only a scatter chart takes ${key}`
  }
  if (node.kind !== undefined && !VALUE_AXIS_KINDS.has(node.kind) && (node.target !== undefined || node.annotations !== undefined)) {
    return `${path}: a ${node.kind} chart takes no target or annotations; allowed: ${allowed([...VALUE_AXIS_KINDS])}`
  }
  if (!Array.isArray(node.categories) || node.categories.length === 0) return `${path}.categories: expected a non-empty array of labels`
  for (let index = 0; index < node.categories.length; index += 1) {
    const label = node.categories[index]
    if (typeof label !== 'string' && !isNumber(label)) return `${path}.categories[${index}]: expected a string`
  }
  if (!Array.isArray(node.series) || node.series.length === 0) return `${path}.series: expected a non-empty array of { name?, values }`
  if (SINGLE_SERIES_KINDS.has(node.kind) && node.series.length > 1) return `${path}.series: a ${node.kind} takes one series; got ${node.series.length}`
  for (let index = 0; index < node.series.length; index += 1) {
    const series = node.series[index]
    const at = `${path}.series[${index}]`
    if (!isRecord(series)) return `${at}: expected a series object`
    for (const key of Object.keys(series)) {
      if (key !== 'name' && key !== 'values' && key !== 'type') return `${at}.${key}: unknown property ${quoted(key)}; allowed: name, values, type`
    }
    if (series.name !== undefined && typeof series.name !== 'string') return `${at}.name: expected a string`
    if (series.type !== undefined && !['bar', 'line'].includes(series.type)) return `${at}.type: expected bar or line`
    if (!Array.isArray(series.values)) return `${at}.values: expected an array of numbers`
    if (series.values.length !== node.categories.length) return `${at}.values: ${series.values.length} values for ${node.categories.length} categories`
    for (let item = 0; item < series.values.length; item += 1) {
      const value = series.values[item]
      if (isFormula(value)) ctx.formulas.push({ source: value['='], path: `${at}.values[${item}]`, kind: 'number', ...(NON_NEGATIVE_KINDS.has(node.kind) ? { nonNegative: true } : {}) })
      else if (!isNumber(value)) return `${at}.values[${item}]: expected a number`
      else if (NON_NEGATIVE_KINDS.has(node.kind) && value < 0) return `${at}.values[${item}]: a ${node.kind} takes values from 0 up`
    }
  }
  if (node.stacked !== undefined && typeof node.stacked !== 'boolean') return `${path}.stacked: expected a boolean`
  if (node.target !== undefined && !isNumber(node.target)) return `${path}.target: expected a number`
  if (node.annotations !== undefined) {
    if (!Array.isArray(node.annotations) || node.annotations.length > 8) return `${path}.annotations: expected at most 8 annotations`
    const labels = node.categories.map(label => String(label))
    for (let index = 0; index < node.annotations.length; index += 1) {
      const annotation = node.annotations[index], at = `${path}.annotations[${index}]`
      if (!isRecord(annotation) || Object.keys(annotation).some(key => !['label', 'value', 'category'].includes(key))) return `${at}: expected { label, value?, category? }`
      if (typeof annotation.label !== 'string' || annotation.label.trim() === '') return `${at}.label: expected a non-empty string`
      if (annotation.value !== undefined && !isNumber(annotation.value)) return `${at}.value: expected a number`
      if (annotation.category !== undefined && !labels.includes(String(annotation.category))) return `${at}.category: expected a declared category`
    }
  }
  if (node.unit !== undefined && typeof node.unit !== 'string') return `${path}.unit: expected a string`
  if (node.caption !== undefined && typeof node.caption !== 'string') return `${path}.caption: expected a string`
  return undefined
}

function checkSources(node, path) {
  if (node.numbered !== undefined && typeof node.numbered !== 'boolean') return `${path}.numbered: expected a boolean`
  if (!Array.isArray(node.items) || node.items.length === 0) return `${path}.items: expected a non-empty array of { label, url }`
  for (let index = 0; index < node.items.length; index += 1) {
    const item = node.items[index]
    const at = `${path}.items[${index}]`
    if (!isRecord(item)) return `${at}: expected a { label, url } object`
    for (const key of Object.keys(item)) {
      if (key !== 'label' && key !== 'url') return `${at}.${key}: unknown property ${quoted(key)}; allowed: label, url`
    }
    if (typeof item.label !== 'string' || item.label.trim() === '') return `${at}.label: expected a non-empty string`
    if (typeof item.url !== 'string' || !/^https?:\/\/[^\s]+$/i.test(item.url)) return `${at}.url: expected an http(s) address`
  }
  return undefined
}

function checkSteps(node, path, ctx) {
  if (!Array.isArray(node.items) || node.items.length === 0) return `${path}.items: expected an array of 1 to ${MAX_STEPS} steps`
  if (node.items.length > MAX_STEPS) return `${path}.items: ${node.items.length} steps exceeds the limit of ${MAX_STEPS}`
  for (let index = 0; index < node.items.length; index += 1) {
    const item = node.items[index]
    const at = `${path}.items[${index}]`
    if (!isRecord(item)) return `${at}: expected a { label, detail?, status? } object`
    for (const key of Object.keys(item)) {
      if (key !== 'label' && key !== 'detail' && key !== 'status' && key !== 'time') return `${at}.${key}: unknown property ${quoted(key)}; allowed: label, detail, status, time`
    }
    if (typeof item.label !== 'string' || item.label.trim() === '') return `${at}.label: expected a non-empty string`
    const error = checkValue(item, 'detail', at, ctx, 'scalar')
      ?? checkValue(item, 'status', at, ctx, STEP_STATUSES)
      ?? checkValue(item, 'time', at, ctx, 'string')
    if (error !== undefined) return error
  }
  if (node.collapsible !== undefined && typeof node.collapsible !== 'boolean') return `${path}.collapsible: expected a boolean`
  return undefined
}

function checkImage(node, path, ctx) {
  if (!isImageSource(node.src)) return `${path}.src: expected an https address or a workspace image path`
  if (typeof node.alt !== 'string' || node.alt.trim() === '') return `${path}.alt: expected a non-empty string`
  return checkValue(node, 'caption', path, ctx, 'string')
}

function checkHtml(node, path) {
  if (typeof node.html !== 'string' || node.html.trim() === '') return `${path}.html: expected a non-empty string`
  if (typeof node.summary !== 'string' || node.summary.trim() === '') return `${path}.summary: expected one line that says what the view shows`
  if (node.height !== undefined && (!isNumber(node.height) || node.height <= 0)) return `${path}.height: expected a positive number of pixels`
  return undefined
}

function checkInputId(node, path, ctx) {
  if (node.id === '__proto__') return `${path}.id: "__proto__" cannot be an id`
  if (!isSafeId(node.id)) return `${path}.id: an input id is letters, digits and _, and starts with a letter or _, so formulas can use it`
  if (ctx.ids.has(node.id)) return `${path}.id: duplicate id ${quoted(node.id)}`
  ctx.ids.add(node.id)
  if (ctx.inputs.has(node.id)) return `${path}.id: ${quoted(node.id)} collides with a math point binding`
  if (typeof node.label !== 'string') return `${path}.label: expected a string`
  return undefined
}

function checkNumberInput(node, path, ctx) {
  const idError = checkInputId(node, path, ctx)
  if (idError !== undefined) return idError
  for (const key of ['min', 'max', 'step']) {
    if (node[key] !== undefined && !isNumber(node[key])) return `${path}.${key}: expected a number`
  }
  if (node.type === 'slider' && (node.min === undefined || node.max === undefined)) return `${path}: a slider needs min and max`
  if (node.min !== undefined && node.max !== undefined && node.max <= node.min) return `${path}.max: expected more than min (${node.min})`
  if (node.step !== undefined && node.step <= 0) return `${path}.step: expected more than 0`
  if (!isNumber(node.value)) return `${path}.value: expected a number`
  if ((node.min !== undefined && node.value < node.min) || (node.max !== undefined && node.value > node.max)) return `${path}.value: expected a number from ${node.min ?? '-∞'} to ${node.max ?? '∞'}`
  if (node.unit !== undefined && typeof node.unit !== 'string') return `${path}.unit: expected a string`
  ctx.inputs.set(node.id, node.value)
  return undefined
}

function checkChoice(node, path, ctx) {
  const idError = checkInputId(node, path, ctx)
  if (idError !== undefined) return idError
  if (node.multi !== undefined && typeof node.multi !== 'boolean') return `${path}.multi: expected a boolean`
  if (node.allowCustom !== undefined && typeof node.allowCustom !== 'boolean') return `${path}.allowCustom: expected a boolean`
  if (node.customPlaceholder !== undefined) {
    if (typeof node.customPlaceholder !== 'string') return `${path}.customPlaceholder: expected a string`
    if (node.customPlaceholder.length > MAX_TEXT) return `${path}.customPlaceholder: ${node.customPlaceholder.length} characters exceeds the limit of ${MAX_TEXT}`
  }
  if (!Array.isArray(node.options) || node.options.length === 0) return `${path}.options: expected a non-empty array of { label, value }`
  const labels = new Set()
  const values = new Set()
  for (let index = 0; index < node.options.length; index += 1) {
    const option = node.options[index]
    const at = `${path}.options[${index}]`
    if (!isRecord(option)) return `${at}: expected a { label, value } object`
    for (const key of Object.keys(option)) {
      if (key !== 'label' && key !== 'value') return `${at}.${key}: unknown property ${quoted(key)}; allowed: label, value`
    }
    if (typeof option.label !== 'string' || option.label.trim() === '') return `${at}.label: expected a non-empty string`
    if (labels.has(option.label)) return `${at}.label: duplicate label ${quoted(option.label)}`
    labels.add(option.label)
    const value = option.value ?? option.label
    if (!isScalar(value)) return `${at}.value: expected a string, a number or true/false`
    if (values.has(value)) return `${at}.value: duplicate value ${quoted(value)}`
    values.add(value)
  }
  if (node.multi === true) {
    if (node.value !== undefined) {
      if (!Array.isArray(node.value)) return `${path}.value: expected an array of option values`
      const seen = new Set()
      let customCount = 0
      for (let index = 0; index < node.value.length; index += 1) {
        const item = node.value[index]
        if (!isScalar(item)) return `${path}.value[${index}]: expected a string, a number or true/false`
        if (seen.has(item)) return `${path}.value[${index}]: duplicate value ${quoted(item)}`
        seen.add(item)
        if (!values.has(item)) {
          if (node.allowCustom === true && typeof item === 'string' && item.trim() !== '' && item.length <= MAX_TEXT && customCount < 1) customCount += 1
          else return `${path}.value[${index}]: expected one of the options' values`
        }
      }
    }
    ctx.inputs.set(node.id, Array.isArray(node.value) ? [...node.value] : [])
    return undefined
  }
  const chosen = node.value ?? choiceValue(node.options[0])
  const validCustom = node.allowCustom === true && typeof chosen === 'string' && chosen.trim() !== '' && chosen.length <= MAX_TEXT
  if (!values.has(chosen) && !validCustom) return `${path}.value: expected one of the options' values`
  ctx.inputs.set(node.id, chosen)
  return undefined
}

function checkToggle(node, path, ctx) {
  const idError = checkInputId(node, path, ctx)
  if (idError !== undefined) return idError
  if (node.value !== undefined && typeof node.value !== 'boolean') return `${path}.value: expected true or false`
  ctx.inputs.set(node.id, node.value === true)
  return undefined
}

function checkTextInput(node, path, ctx) {
  const idError = checkInputId(node, path, ctx)
  if (idError !== undefined) return idError
  if (node.placeholder !== undefined && typeof node.placeholder !== 'string') return `${path}.placeholder: expected a string`
  if (node.value !== undefined) {
    if (typeof node.value !== 'string') return `${path}.value: expected a string`
    if (node.value.length > MAX_TEXT) return `${path}.value: ${node.value.length} characters exceeds the limit of ${MAX_TEXT}`
  }
  if (node.multiline !== undefined && typeof node.multiline !== 'boolean') return `${path}.multiline: expected a boolean`
  if (node.readOnly !== undefined && typeof node.readOnly !== 'boolean') return `${path}.readOnly: expected a boolean`
  if (node.maxLength !== undefined && (!Number.isInteger(node.maxLength) || node.maxLength < 1 || node.maxLength > MAX_TEXT)) {
    return `${path}.maxLength: expected a whole number from 1 to ${MAX_TEXT}`
  }
  if (node.maxLength !== undefined && typeof node.value === 'string' && node.value.length > node.maxLength) return `${path}.value: ${node.value.length} characters exceeds maxLength ${node.maxLength}`
  ctx.inputs.set(node.id, typeof node.value === 'string' ? node.value : '')
  return undefined
}

function richId(node, path, ctx) {
  if (node.id === '__proto__') return `${path}.id: "__proto__" cannot be an id`
  if (!isSafeId(node.id)) return `${path}.id: an interaction id is letters, digits and _, and starts with a letter or _`
  if (ctx.ids.has(node.id)) return `${path}.id: duplicate id ${quoted(node.id)}`
  ctx.ids.add(node.id)
  if (ctx.inputs.has(node.id)) return `${path}.id: ${quoted(node.id)} collides with a math point binding`
  return undefined
}
const pair = value => Array.isArray(value) && value.length === 2 && value.every(isNumber) && Math.abs(value[0]) <= 1e7 && Math.abs(value[1]) <= 1e7

function checkRichNode(node, path, ctx) {
  const idError = richId(node, path, ctx)
  if (idError !== undefined) return idError
  if (node.caption !== undefined && typeof node.caption !== 'string') return `${path}.caption: expected a string`
  if (node.type === 'math') {
    if (!Array.isArray(node.mathPoints) || node.mathPoints.length < 1 || node.mathPoints.length > 8) return `${path}.mathPoints: expected 1 to 8 points`
    const ids = new Set()
    for (let index = 0; index < node.mathPoints.length; index++) {
      const point = node.mathPoints[index], at = `${path}.mathPoints[${index}]`
      if (!isRecord(point) || !isSafeId(point.id) || ids.has(point.id)) return `${at}.id: expected a unique safe point id`
      if (Object.keys(point).some(key => !['id', 'label', 'x', 'y', 'constrain'].includes(key))) return `${at}: unknown point property`
      if (!isNumber(point.x) || !isNumber(point.y) || Math.abs(point.x) > 1e6 || Math.abs(point.y) > 1e6) return `${at}: expected finite x/y within ±1000000`
      if (point.label !== undefined && typeof point.label !== 'string') return `${at}.label: expected a string`
      if (point.constrain !== undefined && !['free', 'horizontal', 'vertical'].includes(point.constrain)) return `${at}.constrain: expected free, horizontal or vertical`
      ids.add(point.id)
      for (const key of [`${point.id}X`, `${point.id}Y`]) {
        if (ctx.inputs.has(key) || key === node.id) return `${at}: duplicate binding ${key}`
        ctx.inputs.set(key, point[key.endsWith('X') ? 'x' : 'y'])
      }
    }
    if (node.curves !== undefined && (!Array.isArray(node.curves) || node.curves.length > 4)) return `${path}.curves: expected at most 4 curves`
    for (let index = 0; index < (node.curves ?? []).length; index++) {
      const curve = node.curves[index], at = `${path}.curves[${index}]`
      if (!isRecord(curve) || Object.keys(curve).some(key => !['label', 'expression', 'parametric'].includes(key))) return `${at}: unknown curve property`
      if (curve.label !== undefined && typeof curve.label !== 'string') return `${at}.label: expected a string`
      const hasExpression = typeof curve.expression === 'string'
      if (hasExpression === (curve.parametric !== undefined)) return `${at}: give expression, or parametric { x, y, t? }`
      if (hasExpression) {
        if (curve.expression.length > 300) return `${at}.expression: expected a bounded formula`
        const compiled = compileFormula(curve.expression)
        if (compiled.error !== undefined) return `${at}.expression: ${compiled.error}`
        ctx.formulas.push({ source: curve.expression, path: `${at}.expression`, kind: 'curve' })
      } else {
        const parametric = curve.parametric
        if (!isRecord(parametric) || Object.keys(parametric).some(key => !['x', 'y', 't'].includes(key))) return `${at}.parametric: expected { x, y, t? }`
        for (const key of ['x', 'y']) {
          if (typeof parametric[key] !== 'string' || parametric[key].length > 300) return `${at}.parametric.${key}: expected a bounded formula`
          const compiled = compileFormula(parametric[key])
          if (compiled.error !== undefined) return `${at}.parametric.${key}: ${compiled.error}`
          ctx.formulas.push({ source: parametric[key], path: `${at}.parametric.${key}`, kind: 'parametric' })
        }
        if (parametric.t !== undefined && (!pair(parametric.t) || parametric.t[0] === parametric.t[1])) return `${at}.parametric.t: expected two distinct finite numbers`
      }
    }
    for (const key of ['domain', 'range']) if (node[key] !== undefined && (!pair(node[key]) || node[key][0] === node[key][1])) return `${path}.${key}: expected two distinct finite numbers`
    if (node.panZoom !== undefined && typeof node.panZoom !== 'boolean') return `${path}.panZoom: expected a boolean`
    if (node.vectors !== undefined) {
      if (!Array.isArray(node.vectors) || node.vectors.length > 8) return `${path}.vectors: expected at most 8 vectors`
      for (let index = 0; index < node.vectors.length; index += 1) {
        const vector = node.vectors[index], at = `${path}.vectors[${index}]`
        if (!isRecord(vector) || Object.keys(vector).some(key => !['from', 'to', 'label'].includes(key))) return `${at}: expected { from, to, label? }`
        if (!pair(vector.from) || !pair(vector.to)) return `${at}: expected [x, y] for from and to`
        if (vector.label !== undefined && typeof vector.label !== 'string') return `${at}.label: expected a string`
      }
    }
    if (node.intervals !== undefined) {
      if (!Array.isArray(node.intervals) || node.intervals.length > 8) return `${path}.intervals: expected at most 8 intervals`
      for (let index = 0; index < node.intervals.length; index += 1) {
        const interval = node.intervals[index], at = `${path}.intervals[${index}]`
        if (!isRecord(interval) || Object.keys(interval).some(key => !['from', 'to', 'label'].includes(key))) return `${at}: expected { from, to, label? }`
        if (!isNumber(interval.from) || !isNumber(interval.to) || interval.from === interval.to) return `${at}: expected two distinct finite numbers`
        if (interval.label !== undefined && typeof interval.label !== 'string') return `${at}.label: expected a string`
      }
    }
    ctx.inputs.set(node.id, mathDefaults(node))
    return undefined
  }
  if (node.type === 'flow') {
    if (!Array.isArray(node.nodes) || node.nodes.length < 1 || node.nodes.length > 40) return `${path}.nodes: expected 1 to 40 nodes`
    const ids = new Set()
    for (let index = 0; index < node.nodes.length; index++) {
      const item = node.nodes[index], at = `${path}.nodes[${index}]`
      if (!isRecord(item) || !isSafeId(item.id) || ids.has(item.id)) return `${at}.id: expected a unique safe node id`
      if (Object.keys(item).some(key => !['id', 'label', 'detail', 'x', 'y', 'tone', 'emphasis', 'group'].includes(key))) return `${at}: unknown node property`
      const error = richLabel(item.label, `${at}.label`) ?? (item.detail !== undefined && typeof item.detail !== 'string' ? `${at}.detail: expected a string` : undefined) ?? (!isNumber(item.x) || !isNumber(item.y) ? `${at}: expected finite x/y` : undefined)
      if (error) return error
      if (item.tone !== undefined && !['neutral', 'accent', 'success', 'warn', 'bad'].includes(item.tone)) return `${at}.tone: unsupported tone`
      if (item.emphasis !== undefined && typeof item.emphasis !== 'boolean') return `${at}.emphasis: expected a boolean`
      ids.add(item.id)
    }
    if (node.edges !== undefined && (!Array.isArray(node.edges) || node.edges.length > 80)) return `${path}.edges: expected at most 80 edges`
    for (let index = 0; index < (node.edges ?? []).length; index++) {
      const edge = node.edges[index], at = `${path}.edges[${index}]`
      if (!isRecord(edge) || !isName(edge.id) || Object.keys(edge).some(key => !['id', 'source', 'target', 'label', 'tone', 'style', 'flow', 'width'].includes(key))) return `${at}: expected a safe edge object`
      if (edge.width !== undefined && (!isNumber(edge.width) || edge.width < 1 || edge.width > 6)) return `${at}.width: expected a number from 1 to 6`
      if (!ids.has(edge.source) || !ids.has(edge.target) || edge.source === edge.target) return `${at}: source and target must be distinct declared nodes`
      if (edge.label !== undefined && typeof edge.label !== 'string') return `${at}.label: expected a string`
      if (edge.tone !== undefined && !['neutral', 'accent', 'success', 'warn', 'bad'].includes(edge.tone)) return `${at}.tone: unsupported tone`
      if (edge.style !== undefined && !['solid', 'dashed', 'dotted'].includes(edge.style)) return `${at}.style: expected solid, dashed or dotted`
      if (edge.flow !== undefined && !['forward', 'reverse', 'none'].includes(edge.flow)) return `${at}.flow: expected forward, reverse or none`
    }
    if (node.direction !== undefined && !['LR', 'TB'].includes(node.direction)) return `${path}.direction: expected LR or TB`
    if (node.groups !== undefined) {
      if (!Array.isArray(node.groups) || node.groups.length > 8) return `${path}.groups: expected at most 8 groups`
      const groupIds = new Set()
      const owned = new Set()
      for (let index = 0; index < node.groups.length; index += 1) {
        const group = node.groups[index], at = `${path}.groups[${index}]`
        if (!isRecord(group) || !isSafeId(group.id) || groupIds.has(group.id) || ids.has(group.id)) return `${at}.id: expected a unique safe group id that is not a node id`
        if (Object.keys(group).some(key => !['id', 'label', 'nodes', 'x', 'y', 'width', 'height'].includes(key))) return `${at}: unknown group property`
        if (group.label !== undefined && typeof group.label !== 'string') return `${at}.label: expected a string`
        if (group.nodes !== undefined && (!Array.isArray(group.nodes) || group.nodes.some(id => typeof id !== 'string' || !ids.has(id)))) return `${at}.nodes: expected declared node ids`
        for (const id of group.nodes ?? []) {
          if (owned.has(id)) return `${at}.nodes: ${quoted(id)} is already in another group`
          owned.add(id)
        }
        groupIds.add(group.id)
      }
      for (const item of node.nodes) {
        if (item.group !== undefined && (typeof item.group !== 'string' || !groupIds.has(item.group))) return `${path}.nodes: ${quoted(item.group)} is not a declared group`
      }
    } else {
      for (const item of node.nodes) if (item.group !== undefined) return `${path}.nodes: declare groups before assigning a node to one`
    }
    ctx.inputs.set(node.id, '')
    return undefined
  }
  if (!Array.isArray(node.locations) || node.locations.length < 1 || node.locations.length > 60) return `${path}.locations: expected 1 to 60 locations`
  const ids = new Set()
  for (let index = 0; index < node.locations.length; index++) {
    const location = node.locations[index], at = `${path}.locations[${index}]`
    if (!isRecord(location) || !isSafeId(location.id) || ids.has(location.id)) return `${at}.id: expected a unique safe location id`
    if (Object.keys(location).some(key => !['id', 'label', 'detail', 'coordinates'].includes(key))) return `${at}: unknown location property`
    const error = richLabel(location.label, `${at}.label`) ?? (location.detail !== undefined && typeof location.detail !== 'string' ? `${at}.detail: expected a string` : undefined) ?? (!pair(location.coordinates) || Math.abs(location.coordinates[0]) > 180 || Math.abs(location.coordinates[1]) > 90 ? `${at}.coordinates: expected [longitude, latitude]` : undefined)
    if (error) return error
    ids.add(location.id)
  }
  if (node.center !== undefined && (!pair(node.center) || Math.abs(node.center[0]) > 180 || Math.abs(node.center[1]) > 90)) return `${path}.center: expected [longitude, latitude]`
  if (node.zoom !== undefined && (!isNumber(node.zoom) || node.zoom < 0 || node.zoom > 22)) return `${path}.zoom: expected a number from 0 to 22`
  if (node.routes !== undefined && (!Array.isArray(node.routes) || node.routes.length > 8)) return `${path}.routes: expected at most 8 routes`
  for (let index = 0; index < (node.routes ?? []).length; index++) {
    const route = node.routes[index]
    if (!isRecord(route) || Object.keys(route).some(key => !['label', 'coordinates'].includes(key)) || !Array.isArray(route.coordinates) || route.coordinates.length < 2 || route.coordinates.length > 200) return `${path}.routes[${index}]: expected a route with 2 to 200 coordinates`
    if (route.coordinates.some(point => !pair(point) || Math.abs(point[0]) > 180 || Math.abs(point[1]) > 90)) return `${path}.routes[${index}]: invalid coordinates`
  }
  ctx.inputs.set(node.id, '')
  return undefined
}

function checkOptions(node, path, ctx) {
  const idError = checkId(node, path, ctx)
  if (idError !== undefined) return idError
  if (node.multi !== undefined && typeof node.multi !== 'boolean') return `${path}.multi: expected a boolean`
  if (node.allowCustom !== undefined && typeof node.allowCustom !== 'boolean') return `${path}.allowCustom: expected a boolean`
  if (node.customPlaceholder !== undefined) {
    if (typeof node.customPlaceholder !== 'string') return `${path}.customPlaceholder: expected a string`
    if (node.customPlaceholder.length > MAX_TEXT) return `${path}.customPlaceholder: ${node.customPlaceholder.length} characters exceeds the limit of ${MAX_TEXT}`
  }
  if (!Array.isArray(node.options)) return `${path}.options: expected an array of 1 to ${MAX_OPTIONS} options`
  if (node.options.length < 1 || node.options.length > MAX_OPTIONS) return `${path}.options: expected 1 to ${MAX_OPTIONS} options; got ${node.options.length}`
  const labels = new Set()
  for (let index = 0; index < node.options.length; index += 1) {
    const option = node.options[index]
    const at = `${path}.options[${index}]`
    if (!isRecord(option)) return `${at}: expected an option object`
    for (const key of Object.keys(option)) {
      if (key !== 'label' && key !== 'description') return `${at}.${key}: unknown property ${quoted(key)}; allowed: label, description`
    }
    if (typeof option.label !== 'string' || option.label.trim() === '') return `${at}.label: expected a non-empty string`
    if (labels.has(option.label)) return `${at}.label: duplicate label ${quoted(option.label)}`
    labels.add(option.label)
    if (option.description !== undefined && typeof option.description !== 'string') return `${at}.description: expected a string`
  }
  return undefined
}

function checkConfirm(node, path, ctx) {
  const idError = checkId(node, path, ctx)
  if (idError !== undefined) return idError
  if (node.confirmLabel !== undefined && typeof node.confirmLabel !== 'string') return `${path}.confirmLabel: expected a string`
  if (node.cancelLabel !== undefined && typeof node.cancelLabel !== 'string') return `${path}.cancelLabel: expected a string`
  return undefined
}

function checkForm(node, path, ctx) {
  const idError = checkId(node, path, ctx)
  if (idError !== undefined) return idError
  if (node.submitLabel !== undefined && typeof node.submitLabel !== 'string') return `${path}.submitLabel: expected a string`
  if (node.cancelLabel !== undefined && typeof node.cancelLabel !== 'string') return `${path}.cancelLabel: expected a string`
  if (!Array.isArray(node.fields)) return `${path}.fields: expected an array of at most ${MAX_FIELDS} fields`
  if (node.fields.length > MAX_FIELDS) return `${path}.fields: ${node.fields.length} fields exceeds the limit of ${MAX_FIELDS}`
  const seen = new Set()
  for (let index = 0; index < node.fields.length; index += 1) {
    const field = node.fields[index]
    const at = `${path}.fields[${index}]`
    if (!isRecord(field)) return `${at}: expected a field object`
    for (const key of Object.keys(field)) {
      if (!FIELD_PROPS.includes(key)) return `${at}.${key}: unknown property ${quoted(key)}; allowed: ${allowed(FIELD_PROPS)}`
    }
    if (typeof field.id !== 'string' || field.id === '') return `${at}.id: expected a non-empty string`
    if (field.id === '__proto__') return `${at}.id: "__proto__" cannot be an id`
    if (seen.has(field.id)) return `${at}.id: duplicate field id ${quoted(field.id)}`
    seen.add(field.id)
    if (typeof field.label !== 'string') return `${at}.label: expected a string`
    if (field.placeholder !== undefined && typeof field.placeholder !== 'string') return `${at}.placeholder: expected a string`
    if (field.value !== undefined) {
      if (typeof field.value !== 'string') return `${at}.value: expected a string`
      if (field.value.length > MAX_TEXT) return `${at}.value: ${field.value.length} characters exceeds the limit of ${MAX_TEXT}`
    }
    if (field.multiline !== undefined && typeof field.multiline !== 'boolean') return `${at}.multiline: expected a boolean`
    if (field.readOnly !== undefined && typeof field.readOnly !== 'boolean') return `${at}.readOnly: expected a boolean`
  }
  return undefined
}

function checkSubmit(node, path, ctx) {
  const idError = checkId(node, path, ctx)
  if (idError !== undefined) return idError
  if (node.label !== undefined && typeof node.label !== 'string') return `${path}.label: expected a string`
  return undefined
}

function checkId(node, path, ctx) {
  if (typeof node.id !== 'string' || node.id === '') return `${path}.id: expected a non-empty string`
  if (node.id === '__proto__') return `${path}.id: "__proto__" cannot be an id`
  if (ctx.ids.has(node.id)) return `${path}.id: duplicate id ${quoted(node.id)}`
  ctx.ids.add(node.id)
  return undefined
}

function checkFormulas(ctx) {
  const userNames = [...ctx.inputs.keys(), ...ctx.lets.keys()]
  const known = new Set([...userNames, ...MATH_CONSTANTS.keys()])
  const lets = new Map()
  for (const [name, entry] of ctx.lets) {
    if (ctx.inputs.has(name)) return `${entry.path}: ${quoted(name)} is already an input id`
    const compiled = compileFormula(entry.source)
    if (compiled.error !== undefined) return `${entry.path}: ${compiled.error}`
    const unknown = compiled.names.find(item => !known.has(item))
    if (unknown !== undefined) return `${entry.path}: unknown name ${quoted(unknown)}; known: ${allowed(userNames) || '(none)'}`
    lets.set(name, compiled.tree)
  }
  const lookup = createScope(ctx.inputs, lets)
  for (const [name, entry] of ctx.lets) {
    const result = evaluate(lets.get(name), lookup)
    if (result.error !== undefined) return `${entry.path}: ${result.error}`
  }
  for (const formula of ctx.formulas) {
    const compiled = compileFormula(formula.source)
    if (compiled.error !== undefined) return `${formula.path}: ${compiled.error}`
    if (formula.kind === 'curve' || formula.kind === 'parametric') {
      const free = formula.kind === 'curve' ? 'x' : 't'
      const unknown = compiled.names.find(item => item !== free && !known.has(item))
      if (unknown !== undefined) return `${formula.path}: unknown name ${quoted(unknown)}; known: ${allowed([free, ...userNames])}`
      continue
    }
    const unknown = compiled.names.find(item => !known.has(item))
    if (unknown !== undefined) return `${formula.path}: unknown name ${quoted(unknown)}; known: ${allowed(userNames) || '(none)'}`
    const result = evaluate(compiled.tree, lookup)
    if (result.error !== undefined) return `${formula.path}: ${result.error}`
    const problem = kindProblem(result.value, formula.kind)
    if (problem !== undefined) return `${formula.path}: the formula gives ${quoted(result.value)}; ${problem}`
    if (formula.nonNegative === true && isNumber(result.value) && result.value < 0) return `${formula.path}: the formula gives ${quoted(result.value)}; expected a number from 0 up`
  }
  return undefined
}

function kindProblem(value, kind) {
  if (kind === 'number') return isNumber(value) ? undefined : 'expected a number'
  if (Array.isArray(kind)) return kind.includes(value) ? undefined : `expected one of ${allowed(kind)}`
  if (kind === 'string') return isScalar(value) ? undefined : 'expected text'
  return isScalar(value) ? undefined : 'expected a string or a number'
}

function cellText(value) {
  if (typeof value === 'string') return value
  const text = JSON.stringify(value)
  return typeof text === 'string' ? text : ''
}

// -------------------------------------------------------------------------
// Working a blueprint out: the client draws with these, the summary reads them.

const compiled = new WeakMap()
const treeOf = (formula) => {
  let entry = compiled.get(formula)
  if (entry === undefined) {
    entry = compileFormula(formula['='])
    compiled.set(formula, entry)
  }
  return entry
}

export const choiceValue = option => option?.value ?? option?.label

function isContainerNode(node) {
  if (!isRecord(node) || typeof node.type !== 'string') return false
  const canonical = CANONICAL_TYPE.get(node.type.trim().toLowerCase())
  return canonical !== undefined && CONTAINER_TYPES.has(canonical)
}

function walk(node, visit) {
  if (!isRecord(node)) return
  visit(node)
  if (isContainerNode(node) && Array.isArray(node.children)) for (const child of node.children) walk(child, visit)
}

export function viewInputs(view) {
  const found = []
  walk(view, (node) => { if (isInputNode(node)) found.push(node) })
  return found
}

export function inputDefault(node) {
  if (node.type === 'toggle') return node.value === true
  if (node.type === 'choice') return node.multi === true ? (Array.isArray(node.value) ? [...node.value] : []) : (node.value ?? choiceValue(Array.isArray(node.options) ? node.options[0] : undefined))
  if (node.type === 'math') return mathDefaults(node)
  if (node.type === 'chart' && node.kind === 'scatter') return []
  if (node.type === 'flow' || node.type === 'map') return ''
  if (node.type === 'input') return typeof node.value === 'string' ? node.value : ''
  return node.value
}

export function mathDefaults(node) {
  return Object.fromEntries((node.mathPoints ?? []).map(point => [point.id, [point.x, point.y]]))
}

export function viewBindings(view) {
  const bindings = []
  for (const node of viewInputs(view)) {
    if (node.type === 'math') for (const point of node.mathPoints ?? []) {
      bindings.push({ id: `${point.id}X`, value: undefined, kind: 'math', node }, { id: `${point.id}Y`, value: undefined, kind: 'math', node })
    }
    const kind = node.type === 'chart' && node.kind === 'scatter' ? 'scatter' : node.type
    bindings.push({ id: node.id, value: undefined, kind, node })
  }
  return bindings
}

export const hasInputs = view => viewInputs(view).length > 0

export function viewScope(view, values = {}) {
  const inputs = new Map()
  for (const binding of viewBindings(view)) {
    const { id, node } = binding
    if (binding.kind === 'math' && id !== node.id) {
      const point = node.mathPoints.find(item => `${item.id}X` === id || `${item.id}Y` === id)
      const sent = isRecord(values[node.id]) ? values[node.id][point.id] : undefined
      const coordinate = Array.isArray(sent) ? sent[id.endsWith('X') ? 0 : 1] : point[id.endsWith('X') ? 'x' : 'y']
      inputs.set(id, coordinate)
    } else inputs.set(id, Object.hasOwn(values, id) ? values[id] : inputDefault(node))
  }
  const lets = new Map()
  for (const [name, source] of Object.entries(isRecord(view?.let) ? view.let : {})) {
    const entry = compileFormula(source)
    if (entry.tree !== undefined) lets.set(name, entry.tree)
  }
  return createScope(inputs, lets)
}

export function resolve(value, lookup, fallback = undefined) {
  if (!isFormula(value)) return value
  const entry = treeOf(value)
  if (entry.tree === undefined) return fallback
  const result = evaluate(entry.tree, lookup)
  return result.error === undefined ? result.value : fallback
}

export const asText = value => (value === undefined || value === null ? '' : show(value))

function clip(text) {
  const flat = String(text).replace(/\s+/g, ' ').trim()
  return flat.length <= SUMMARY_PART ? flat : flat.slice(0, SUMMARY_PART)
}

const choiceLabel = (node, value) => (Array.isArray(node.options) ? node.options : []).find(option => choiceValue(option) === value)?.label ?? asText(value)

export function richSelectionSummary(node, value) {
  if (node.type === 'math') return Object.fromEntries((node.mathPoints ?? []).map(point => [point.id, value?.[point.id] ?? [point.x, point.y]]))
  if (node.type === 'flow') return { selected: (node.nodes ?? []).find(item => item.id === value)?.label ?? '' }
  if (node.type === 'map') return { selected: (node.locations ?? []).find(item => item.id === value)?.label ?? '' }
  if (node.type === 'chart' && node.kind === 'scatter') return { selected: value }
  return { value }
}

function inputText(node, value) {
  if (node.type === 'toggle') return value === true ? 'on' : 'off'
  if (node.type === 'input') return String(value ?? '').replace(/\s+/g, ' ').trim()
  if (node.type === 'choice') return node.multi === true ? (Array.isArray(value) && value.length > 0 ? value.map(item => choiceLabel(node, item)).join(', ') : 'None') : choiceLabel(node, value)
  if (node.type === 'math') return (node.mathPoints ?? []).map(point => `${point.label || point.id}=(${Array.isArray(value?.[point.id]) ? value[point.id].map(asText).join(', ') : 'unset'})`).join(', ')
  if (node.type === 'flow') return (node.nodes ?? []).find(item => item.id === value)?.label || 'No selection'
  if (node.type === 'map') return (node.locations ?? []).find(item => item.id === value)?.label || 'No selection'
  if (node.type === 'chart' && node.kind === 'scatter') return `${Array.isArray(value) ? value.length : 0} selected`
  return `${asText(value)}${node.unit ? ` ${node.unit}` : ''}`
}

function progressPercent(node, lookup) {
  if (node.percent !== undefined) return Number(resolve(node.percent, lookup, 0))
  const max = Number(resolve(node.max, lookup, 0))
  return max > 0 ? (Number(resolve(node.value, lookup, 0)) / max) * 100 : 0
}

function componentSummary(node, lookup) {
  const value = item => asText(resolve(item, lookup, ''))
  switch (node.type) {
    case 'text': return `text: ${value(node.text)}`
    case 'callout': return `callout: ${value(node.text)}`
    case 'badge': return `badge: ${value(node.text)}`
    case 'metric': return `metric: ${node.label}=${value(node.value)}`
    case 'table': return `table: ${(Array.isArray(node.columns) ? node.columns : []).map(column => column?.label ?? column?.key ?? '').filter(Boolean).join('/')}`
    case 'chart': {
      if (node.kind === 'scatter') return `scatter: ${node.caption || node.id}=${inputText(node, inputDefault(node))}`
      const series = Array.isArray(node.series) ? node.series[0] : undefined
      const values = Array.isArray(series?.values) ? series.values : []
      const unit = node.unit ? ` ${node.unit}` : ''
      return `chart: ${(Array.isArray(node.categories) ? node.categories : []).map((label, index) => `${label}=${value(values[index])}${unit}`).join(', ')}`
    }
    case 'progress': return `progress: ${node.label ? `${node.label} ` : ''}${Math.round(progressPercent(node, lookup))}%`
    case 'sources': return `sources: ${(Array.isArray(node.items) ? node.items : []).map(item => item?.label).filter(Boolean).join('/')}`
    case 'steps': return `steps: ${(Array.isArray(node.items) ? node.items : []).map(item => item?.label).filter(Boolean).join('/')}`
    case 'image': return `image: ${node.alt ?? ''}`
    case 'html': return `html: ${node.summary ?? ''}`
    case 'tabs': return `tabs: ${(Array.isArray(node.children) ? node.children : []).map(child => child?.label).filter(Boolean).join('/')}`
    case 'slider': case 'number': case 'choice': case 'toggle': case 'math': case 'flow': case 'map': case 'input':
      return `${node.type}: ${node.label || node.id}=${inputText(node, inputDefault(node))}`
    case 'options': return `options: ${(Array.isArray(node.options) ? node.options : []).map(option => option?.label).filter(Boolean).join('/')}`
    case 'confirm': return 'confirm'
    case 'form': return `form: ${(Array.isArray(node.fields) ? node.fields : []).map(field => field?.label || field?.id).filter(Boolean).join('/')}`
    case 'submit': return `submit: ${node.label ?? 'Send'}`
    default: return undefined
  }
}

export function viewSummary(view) {
  const parts = []
  const lookup = viewScope(view)
  const visit = (node) => {
    if (parts.length >= SUMMARY_COUNT || !isRecord(node)) return
    const line = componentSummary(node, lookup)
    if (line !== undefined) parts.push(clip(line))
    if (parts.length >= SUMMARY_COUNT || !isContainerNode(node) || !Array.isArray(node.children)) return
    for (const child of node.children) visit(child)
  }
  visit(view)
  return parts.join('; ')
}

export function inputsSummary(view, inputs) {
  if (!isRecord(inputs)) return ''
  return viewInputs(view)
    .filter(node => Object.hasOwn(inputs, node.id))
    .map(node => `${node.label || node.id}=${inputText(node, inputs[node.id])}`)
    .join('; ')
}

export function answersSummary(view, inputs) {
  if (!isRecord(inputs)) return ''
  return viewInputs(view)
    .filter(node => (['math', 'flow', 'map'].includes(node.type) || (node.type === 'chart' && node.kind === 'scatter')) && Object.hasOwn(inputs, node.id))
    .map(node => ({ id: node.id, ...richSelectionSummary(node, inputs[node.id]) }))
}

// -------------------------------------------------------------------------
// Answers

function interactiveNodes(node, found = []) {
  walk(node, (item) => { if (INTERACTIVE.has(item.type)) found.push(item) })
  return found
}

export function validateViewAnswer(view, action, values) {
  const nodes = interactiveNodes(view)
  if (typeof action !== 'string' || action === '') return { error: `action: expected an interactive component id; allowed: ${allowed(nodes.map(node => node.id))}` }
  const node = nodes.find(item => item.id === action)
  if (node === undefined) return { error: `action: no interactive component with id ${quoted(action)}; allowed: ${allowed(nodes.map(item => item.id))}` }
  if (!isRecord(values)) return { error: 'values: expected an object' }
  const inputs = validateInputs(view, values.inputs)
  if (inputs.error !== undefined) return inputs
  const extra = inputs.inputs === undefined ? {} : { inputs: inputs.inputs }
  if (node.type === 'submit') return { ...extra }
  const own = node.type === 'options'
    ? validateOptions(node, values)
    : node.type === 'confirm'
      ? validateConfirm(values)
      : validateForm(node, values)
  return own.error === undefined ? { ...own, ...extra } : own
}

function validateConfirm(values) {
  if (typeof values.confirmed !== 'boolean') return { error: 'values.confirmed: expected a boolean' }
  return { confirmed: values.confirmed }
}

function validateForm(node, values) {
  if (values.canceled === true) return { canceled: true }
  if (!isRecord(values.fields)) return { error: 'values.fields: expected an object of field ids to strings' }
  const declaredFields = (node.fields ?? []).filter(field => typeof field?.id === 'string')
  const declared = declaredFields.map(field => field.id)
  const byId = new Map(declaredFields.map(field => [field.id, field]))
  const allowedIds = new Set(declared)
  const fields = {}
  for (const [key, value] of Object.entries(values.fields)) {
    if (!allowedIds.has(key)) return { error: `values.fields.${key}: unknown field; allowed: ${allowed(declared)}` }
    if (typeof value !== 'string') return { error: `values.fields.${key}: expected a string` }
    if (value.length > MAX_TEXT) return { error: `values.fields.${key}: ${value.length} characters exceeds the limit of ${MAX_TEXT}` }
    const spec = byId.get(key)
    setOwn(fields, key, spec?.readOnly === true ? (spec.value ?? '') : value)
  }
  return { fields }
}

function validateRichInput(node, value, at) {
  if (node.type === 'flow') {
    if (value !== '' && !(node.nodes ?? []).some(item => item.id === value)) return `${at}: expected a declared node id or an empty selection`
  }
  if (node.type === 'map') {
    if (value !== '' && !(node.locations ?? []).some(item => item.id === value)) return `${at}: expected a declared location id or an empty selection`
  }
  if (node.type === 'math') {
    if (!isRecord(value)) return `${at}: expected point coordinates`
    const ids = (node.mathPoints ?? []).map(point => point.id)
    if (Object.keys(value).some(key => !ids.includes(key))) return `${at}: unknown point`
    for (const point of node.mathPoints ?? []) {
      if (!pair(value[point.id]) || Math.abs(value[point.id][0]) > 1e6 || Math.abs(value[point.id][1]) > 1e6) return `${at}.${point.id}: expected finite [x, y] within ±1000000`
    }
  }
  if (node.type === 'chart' && node.kind === 'scatter') {
    const category = node.colorKey ?? node.xKey
    if (!Array.isArray(value) || value.some(item => !isScalar(item) || !node.data.some(row => row[category] === item))) return `${at}: expected declared category values`
    if (new Set(value).size !== value.length) return `${at}: duplicate selection`
    if (value.length > node.data.length) return `${at}: expected declared category values`
  }
  return undefined
}

function validateInputs(view, sent) {
  const nodes = viewInputs(view)
  if (nodes.length === 0) return sent === undefined ? {} : { error: 'values.inputs: this view has no inputs' }
  if (sent !== undefined && !isRecord(sent)) return { error: 'values.inputs: expected an object of input ids to values' }
  const given = sent ?? {}
  const ids = nodes.map(node => node.id)
  const unknown = Object.keys(given).find(key => !ids.includes(key))
  if (unknown !== undefined) return { error: `values.inputs.${unknown}: unknown input; allowed: ${allowed(ids)}` }
  const inputs = {}
  for (const node of nodes) {
    const value = Object.hasOwn(given, node.id) ? given[node.id] : inputDefault(node)
    const at = `values.inputs.${node.id}`
    if (node.type === 'toggle' && typeof value !== 'boolean') return { error: `${at}: expected true or false` }
    if (node.type === 'choice') {
      const checkedChoice = validateChoiceInput(node, value, at)
      if (checkedChoice.error !== undefined) return { error: checkedChoice.error }
      setOwn(inputs, node.id, checkedChoice.value)
      continue
    }
    if (node.type === 'slider' || node.type === 'number') {
      if (!isNumber(value)) return { error: `${at}: expected a number` }
      if ((node.min !== undefined && value < node.min) || (node.max !== undefined && value > node.max)) return { error: `${at}: expected a number from ${node.min ?? '-∞'} to ${node.max ?? '∞'}` }
    }
    if (node.type === 'input') {
      if (typeof value !== 'string') return { error: `${at}: expected a string` }
      if (value.length > MAX_TEXT) return { error: `${at}: ${value.length} characters exceeds the limit of ${MAX_TEXT}` }
      if (node.maxLength !== undefined && value.length > node.maxLength) return { error: `${at}: ${value.length} characters exceeds maxLength ${node.maxLength}` }
      setOwn(inputs, node.id, node.readOnly === true ? (typeof node.value === 'string' ? node.value : '') : value)
      continue
    }
    const richError = validateRichInput(node, value, at)
    if (richError !== undefined) return { error: richError }
    setOwn(inputs, node.id, value)
  }
  return { inputs }
}

function validateChoiceInput(node, value, at) {
  const declared = new Set((Array.isArray(node.options) ? node.options : []).map(choiceValue))
  if (node.multi === true) {
    if (!Array.isArray(value)) return { error: `${at}: expected an array of option values` }
    const normalized = []
    const seen = new Set()
    let customCount = 0
    for (const raw of value) {
      if (!isScalar(raw)) return { error: `${at}: expected scalar option values` }
      if (declared.has(raw)) {
        if (seen.has(raw)) return { error: `${at}: duplicate selection ${quoted(raw)}` }
        seen.add(raw)
        normalized.push(raw)
        continue
      }
      if (node.allowCustom === true && typeof raw === 'string') {
        const trimmed = raw.trim()
        if (trimmed === '') return { error: `${at}: custom value cannot be empty` }
        if (trimmed.length > MAX_TEXT) return { error: `${at}: ${trimmed.length} characters exceeds the limit of ${MAX_TEXT}` }
        if (declared.has(trimmed)) {
          if (seen.has(trimmed)) return { error: `${at}: duplicate selection ${quoted(trimmed)}` }
          seen.add(trimmed)
          normalized.push(trimmed)
          continue
        }
        customCount += 1
        if (customCount > 1) return { error: `${at}: at most one custom value is allowed` }
        seen.add(trimmed)
        normalized.push(trimmed)
        continue
      }
      return { error: `${at}: expected one of the options' values` }
    }
    return { value: normalized }
  }
  if (declared.has(value)) return { value }
  if (node.allowCustom === true && typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return { error: `${at}: custom value cannot be empty` }
    if (trimmed.length > MAX_TEXT) return { error: `${at}: ${trimmed.length} characters exceeds the limit of ${MAX_TEXT}` }
    return { value: trimmed }
  }
  return { error: `${at}: expected one of the options' values` }
}

function validateOptions(node, values) {
  if (!Array.isArray(values.selected)) return { error: 'values.selected: expected an array of option labels' }
  const labels = new Set((node.options ?? []).map(option => option?.label))
  const picked = []
  let customCount = 0
  for (const raw of values.selected) {
    if (typeof raw !== 'string') continue
    if (labels.has(raw)) {
      picked.push(raw)
    } else if (node.allowCustom === true) {
      const trimmed = raw.trim()
      if (trimmed === '') continue
      if (trimmed.length > MAX_TEXT) return { error: `values.selected: ${trimmed.length} characters exceeds the limit of ${MAX_TEXT}` }
      if (labels.has(trimmed)) {
        picked.push(trimmed)
      } else {
        customCount += 1
        if (customCount > 1) return { error: 'values.selected: at most one custom option is allowed' }
        picked.push(trimmed)
      }
    }
  }
  const selected = node.multi === true ? [...new Set(picked)] : picked.slice(0, 1)
  if (selected.length === 0) return { error: 'values.selected: select at least one option' }
  return { selected }
}
