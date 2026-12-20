// Host-only IM text formatter for Deep View cards. Kept separate from core-lite
// so Web/Desktop/mobile client bundles stay untouched and under eager JS budgets.
import {
  ANSWER_TYPES,
  INPUT_TYPES,
  asText,
  choiceValue,
  inputDefault,
  normalizeView,
  resolve,
  viewScope,
} from './core/index.js'
import { resolveViewInput } from './reply.js'

export const IM_VIEW_TEXT_BUDGET = 6000

const INTERACTIVE = ANSWER_TYPES
const INPUTS = new Set(INPUT_TYPES)
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

const choiceLabel = (node, value) => (Array.isArray(node.options) ? node.options : []).find(option => choiceValue(option) === value)?.label ?? asText(value)

function choiceText(node, value) {
  return node.multi === true
    ? (Array.isArray(value) && value.length > 0 ? value.map(item => choiceLabel(node, item)).join(', ') : 'None')
    : choiceLabel(node, value)
}

function progressPercent(node, lookup) {
  if (node.percent !== undefined) return Number(resolve(node.percent, lookup, 0))
  const max = Number(resolve(node.max, lookup, 0))
  return max > 0 ? (Number(resolve(node.value, lookup, 0)) / max) * 100 : 0
}

const imLineValue = value => {
  if (value === undefined || value === null) return ''
  if (Array.isArray(value)) return value.map(imLineValue).join(', ')
  if (isRecord(value)) {
    if (value.type === 'badge') return imLineValue(value.text)
    try {
      const json = JSON.stringify(value)
      return json === undefined ? '' : json
    } catch {
      return ''
    }
  }
  return asText(value)
}

const imTableValue = value => imLineValue(value).replace(/\r?\n/g, ' / ').replaceAll('|', '\\|')

const escapeLinkLabel = value => String(value ?? '').replaceAll('\\', '\\\\').replaceAll(']', '\\]')

class ImTextWriter {
  constructor(budget) {
    this.budget = Math.max(0, Number.isFinite(budget) ? Math.floor(budget) : IM_VIEW_TEXT_BUDGET)
    this.entries = []
    this.used = 0
    this.rowsOmitted = 0
    this.itemsOmitted = 0
  }

  cost(line) {
    return line.length + (this.entries.length === 0 ? 0 : 1)
  }

  add(line, unit = 'item') {
    const cost = this.cost(line)
    if (this.used + cost > this.budget) return false
    this.entries.push({ line, unit })
    this.used += cost
    return true
  }

  addBlock(lines, unit = 'item') {
    if (!Array.isArray(lines) || lines.length === 0) return true
    return this.add(lines.join('\n'), unit)
  }

  omitRows(count) {
    if (count > 0) this.rowsOmitted += count
  }

  omitItems(count) {
    if (count > 0) this.itemsOmitted += count
  }

  omissionNote() {
    const parts = []
    if (this.rowsOmitted > 0) parts.push(`${this.rowsOmitted} ${this.rowsOmitted === 1 ? 'row' : 'rows'}`)
    if (this.itemsOmitted > 0) parts.push(`${this.itemsOmitted} ${this.itemsOmitted === 1 ? 'item' : 'items'}`)
    return `… omitted ${parts.join(' and ')} because the view is too long for IM`
  }

  popLast() {
    const removed = this.entries.pop()
    if (!removed) return undefined
    this.used -= removed.line.length + (this.entries.length === 0 ? 0 : 1)
    if (removed.unit === 'row') this.rowsOmitted += 1
    else if (removed.unit === 'item') this.itemsOmitted += 1
    return removed
  }

  finish() {
    if (this.rowsOmitted > 0 || this.itemsOmitted > 0) {
      const savedEntries = this.entries.slice()
      const savedUsed = this.used
      const savedRows = this.rowsOmitted
      const savedItems = this.itemsOmitted
      let note = this.omissionNote()
      while (this.entries.length > 0 && this.used + this.cost(note) > this.budget) {
        this.popLast()
        note = this.omissionNote()
      }
      const cost = this.cost(note)
      if (this.used + cost <= this.budget) {
        this.entries.push({ line: note, unit: 'note' })
        this.used += cost
      } else {
        this.entries = savedEntries
        this.used = savedUsed
        this.rowsOmitted = savedRows
        this.itemsOmitted = savedItems
      }
    }
    return this.entries.map(entry => entry.line).join('\n')
  }
}

function imResolved(node, key, lookup) {
  return resolve(node[key], lookup, undefined)
}

function imDetail(lines, label, value) {
  if (value !== undefined && value !== '') lines.push(`  ${label}: ${imLineValue(value)}`)
}

function imDetailLines(writer, label, value) {
  if (value === undefined) return
  if (!writer.add(`  ${label}: ${imLineValue(value)}`)) writer.omitItems(1)
}

function renderImMetric(node, writer, lookup) {
  const value = imLineValue(resolve(node.value, lookup, ''))
  const unit = imResolved(node, 'unit', lookup)
  const lines = [`Metric: ${node.label ?? ''} = ${value}${unit ? ` ${unit}` : ''}`]
  imDetail(lines, 'Caption', imResolved(node, 'caption', lookup))
  const delta = imResolved(node, 'delta', lookup)
  if (delta !== undefined) {
    const deltaLabel = imResolved(node, 'deltaLabel', lookup)
    lines.push(`  Delta: ${imLineValue(delta)}${deltaLabel ? ` (${imLineValue(deltaLabel)})` : ''}`)
  }
  imDetail(lines, 'Target', imResolved(node, 'target', lookup))
  if (Array.isArray(node.trend)) lines.push(`  Trend: ${node.trend.map(imLineValue).join(', ')}`)
  if (!writer.addBlock(lines)) writer.omitItems(1)
}

function renderImTextLike(node, writer, lookup) {
  const text = asText(resolve(node.text, lookup, ''))
  const prefix = node.type === 'text' ? '' : node.type === 'callout' ? 'Note: ' : 'Badge: '
  const lines = text.split('\n').map((line, index) => `${index === 0 ? prefix : ''}${line}`)
  if (!writer.addBlock(lines)) writer.omitItems(1)
}

function renderImProgress(node, writer, lookup) {
  const lines = []
  if (Array.isArray(node.segments)) {
    lines.push(`Progress:${node.label ? ` ${node.label}` : ''}`)
    for (const segment of node.segments) {
      if (!isRecord(segment)) continue
      const label = segment.label === undefined ? '' : `${segment.label}: `
      lines.push(`  - ${label}${imLineValue(resolve(segment.value, lookup, ''))}`)
    }
  } else {
    const percent = Math.round(progressPercent(node, lookup) * 10) / 10
    const value = imResolved(node, 'value', lookup)
    const max = imResolved(node, 'max', lookup)
    const fraction = value !== undefined && max !== undefined ? ` (${imLineValue(value)}/${imLineValue(max)})` : ''
    const valueLabel = imResolved(node, 'valueLabel', lookup)
    lines.push(`Progress:${node.label ? ` ${node.label}` : ''} ${percent}%${fraction}${valueLabel ? ` — ${imLineValue(valueLabel)}` : ''}`)
  }
  if (!writer.addBlock(lines)) writer.omitItems(1)
}

function renderImTable(node, writer, lookup) {
  const rows = Array.isArray(node.rows) ? node.rows : []
  const columns = Array.isArray(node.columns) ? node.columns : []
  const width = Math.max(columns.length, ...rows.map(row => Array.isArray(row) ? row.length : 0), 0)
  if (width === 0) return
  const labels = Array.from({ length: width }, (_, index) => {
    const column = columns[index]
    return imTableValue(column?.label ?? column?.key ?? `Column ${index + 1}`)
  })
  const head = []
  head.push(`Table:${node.caption ? ` ${imLineValue(resolve(node.caption, lookup, node.caption))}` : ''}`)
  head.push(`| ${labels.join(' | ')} |`)
  head.push(`| ${labels.map(() => '---').join(' | ')} |`)
  if (!writer.addBlock(head, 'header')) {
    if (rows.length > 0) writer.omitRows(rows.length)
    else writer.omitItems(1)
    return
  }
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = Array.isArray(rows[rowIndex]) ? rows[rowIndex] : []
    const cells = Array.from({ length: width }, (_, columnIndex) => {
      const cell = resolve(row[columnIndex], lookup, '')
      if (isRecord(cell) && cell.type === 'badge') return imTableValue(resolve(cell.text, lookup, ''))
      return imTableValue(cell)
    })
    if (!writer.add(`| ${cells.join(' | ')} |`, 'row')) {
      writer.omitRows(rows.length - rowIndex)
      break
    }
  }
}

function renderImChart(node, writer, lookup) {
  const caption = node.caption ? ` — ${node.caption}` : ''
  const header = [`Chart: ${node.kind ?? 'bar'}${node.unit ? ` (${node.unit})` : ''}${caption}`]
  const dataCount = node.kind === 'scatter'
    ? (Array.isArray(node.data) ? node.data.length : 0)
    : (Array.isArray(node.categories) ? node.categories.length : 0)
  if (!writer.addBlock(header, 'header')) {
    writer.omitItems(dataCount > 0 ? dataCount : 1)
    return
  }
  if (node.kind === 'scatter') {
    const rows = Array.isArray(node.data) ? node.data : []
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]
      const parts = [`${node.xKey}=${imLineValue(row?.[node.xKey])}`, `${node.yKey}=${imLineValue(row?.[node.yKey])}`]
      if (node.colorKey !== undefined) parts.push(`${node.colorKey}=${imLineValue(row?.[node.colorKey])}`)
      if (!writer.add(`  - ${parts.join(', ')}`)) {
        writer.omitItems(rows.length - index)
        break
      }
    }
    return
  }
  imDetailLines(writer, 'Target', node.target)
  const series = (Array.isArray(node.series) ? node.series : []).map((entry, index) => ({
    name: entry?.name || `Series ${index + 1}`,
    type: entry?.type,
    values: Array.isArray(entry?.values) ? entry.values : [],
  }))
  const categories = Array.isArray(node.categories) ? node.categories : []
  for (let index = 0; index < categories.length; index += 1) {
    const values = series.map((entry) => {
      const value = imLineValue(resolve(entry.values[index], lookup, ''))
      const type = entry.type === undefined ? '' : ` ${entry.type}`
      return `${entry.name}${type}=${value}`
    }).join('; ')
    if (!writer.add(`  - ${imLineValue(categories[index])}: ${values}${node.unit ? ` ${node.unit}` : ''}`)) {
      writer.omitItems(categories.length - index)
      break
    }
  }
  for (const annotation of Array.isArray(node.annotations) ? node.annotations : []) {
    if (!isRecord(annotation)) continue
    const at = annotation.category !== undefined ? ` at ${imLineValue(annotation.category)}` : ''
    const value = annotation.value !== undefined ? ` = ${imLineValue(annotation.value)}` : ''
    if (!writer.add(`  Annotation: ${annotation.label ?? ''}${at}${value}`)) writer.omitItems(1)
  }
}

function renderImSteps(node, writer, lookup) {
  const items = Array.isArray(node.items) ? node.items : []
  if (!writer.add('Steps:', 'header')) {
    writer.omitItems(items.length > 0 ? items.length : 1)
    return
  }
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (!isRecord(item)) continue
    const status = imLineValue(resolve(item.status, lookup, item.status ?? 'pending'))
    const detail = resolve(item.detail, lookup, undefined)
    const time = resolve(item.time, lookup, undefined)
    const suffix = [detail === undefined ? '' : ` — ${imLineValue(detail)}`, time === undefined ? '' : ` (${imLineValue(time)})`].join('')
    if (!writer.add(`  ${index + 1}. [${status}] ${item.label ?? ''}${suffix}`)) {
      writer.omitItems(items.length - index)
      break
    }
  }
}

function renderImSources(node, writer) {
  const items = Array.isArray(node.items) ? node.items : []
  if (!writer.add('Sources:', 'header')) {
    writer.omitItems(items.length > 0 ? items.length : 1)
    return
  }
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (!isRecord(item)) continue
    const marker = node.numbered === false ? '-' : `${index + 1}.`
    if (!writer.add(`  ${marker} [${escapeLinkLabel(item.label)}](${item.url ?? ''})`)) {
      writer.omitItems(items.length - index)
      break
    }
  }
}

function renderImImage(node, writer, lookup) {
  const alt = escapeLinkLabel(node.alt)
  const lines = [`![${alt}](${node.src ?? ''})`]
  imDetail(lines, 'Caption', imResolved(node, 'caption', lookup))
  if (!writer.addBlock(lines)) writer.omitItems(1)
}

function renderImInput(node, writer) {
  const label = node.label || node.id || ''
  const lines = []
  if (node.type === 'slider' || node.type === 'number') {
    const details = []
    for (const key of ['min', 'max', 'step']) if (node[key] !== undefined) details.push(`${key} ${imLineValue(node[key])}`)
    if (node.unit !== undefined) details.push(`unit ${node.unit}`)
    lines.push(`${node.type === 'slider' ? 'Slider' : 'Number'}: ${label} = ${imLineValue(node.value)}${details.length > 0 ? ` (${details.join(', ')})` : ''}`)
  } else if (node.type === 'choice') {
    const selected = choiceText(node, inputDefault(node))
    const options = (Array.isArray(node.options) ? node.options : []).filter(isRecord).map(option => option.label).join(' / ')
    lines.push(`Choice: ${label} = ${selected}; options: ${options}${node.allowCustom === true ? '; custom allowed' : ''}`)
  } else if (node.type === 'toggle') {
    lines.push(`Toggle: ${label} = ${node.value === true ? 'on' : 'off'}`)
  } else if (node.type === 'input') {
    const value = typeof node.value === 'string' && node.value !== '' ? ` = ${node.value}` : ''
    const details = [node.placeholder ? `placeholder: ${node.placeholder}` : '', node.multiline === true ? 'multiline' : '', node.readOnly === true ? 'read-only' : ''].filter(Boolean)
    lines.push(`Input: ${label}${value}${details.length > 0 ? ` (${details.join('; ')})` : ''}`)
  } else if (node.type === 'math') {
    lines.push(`Math: ${label}`)
    for (const point of Array.isArray(node.mathPoints) ? node.mathPoints : []) {
      if (!isRecord(point)) continue
      lines.push(`  - ${point.label || point.id}: (${imLineValue(point.x)}, ${imLineValue(point.y)})`)
    }
    for (const curve of Array.isArray(node.curves) ? node.curves : []) {
      if (!isRecord(curve)) continue
      const expression = curve.expression ?? (curve.parametric === undefined ? '' : `x=${curve.parametric.x}, y=${curve.parametric.y}`)
      lines.push(`  Curve${curve.label ? ` ${curve.label}` : ''}: ${expression}`)
    }
  } else if (node.type === 'flow') {
    lines.push(`Flow:${node.caption ? ` ${node.caption}` : ''}`)
    const nodes = (Array.isArray(node.nodes) ? node.nodes : []).filter(isRecord)
    for (const item of nodes) lines.push(`  Node ${item.label}${item.detail ? `: ${item.detail}` : ''}`)
    for (const edge of Array.isArray(node.edges) ? node.edges : []) {
      if (!isRecord(edge)) continue
      const source = nodes.find(item => item.id === edge.source)?.label ?? edge.source
      const target = nodes.find(item => item.id === edge.target)?.label ?? edge.target
      lines.push(`  Edge ${source} → ${target}${edge.label ? `: ${edge.label}` : ''}`)
    }
  } else if (node.type === 'map') {
    lines.push(`Map:${node.caption ? ` ${node.caption}` : ''}`)
    for (const location of Array.isArray(node.locations) ? node.locations : []) {
      if (!isRecord(location)) continue
      const coordinates = Array.isArray(location.coordinates) ? ` (${imLineValue(location.coordinates[0])}, ${imLineValue(location.coordinates[1])})` : ''
      lines.push(`  Location ${location.label}${coordinates}${location.detail ? `: ${location.detail}` : ''}`)
    }
    for (const route of Array.isArray(node.routes) ? node.routes : []) {
      if (!isRecord(route)) continue
      lines.push(`  Route${route.label ? ` ${route.label}` : ''}: ${(Array.isArray(route.coordinates) ? route.coordinates : []).length} points`)
    }
  }
  if (!writer.addBlock(lines)) writer.omitItems(1)
}

function renderImAnswer(node, writer) {
  const lines = []
  if (node.type === 'options') {
    const options = (Array.isArray(node.options) ? node.options : []).filter(isRecord).map(option => option.label).join(' / ')
    lines.push(`Options: ${options}${node.multi === true ? ' (choose one or more)' : ''}${node.allowCustom === true ? ' (custom allowed)' : ''}`)
  } else if (node.type === 'confirm') {
    lines.push(`Confirm: ${node.confirmLabel ?? 'Confirm'} / ${node.cancelLabel ?? 'Cancel'}`)
  } else if (node.type === 'form') {
    lines.push('Form:')
    for (const field of Array.isArray(node.fields) ? node.fields : []) {
      if (!isRecord(field)) continue
      const details = [field.value !== undefined && field.value !== '' ? `default: ${field.value}` : '', field.placeholder ? `placeholder: ${field.placeholder}` : '', field.multiline === true ? 'multiline' : '', field.readOnly === true ? 'read-only' : ''].filter(Boolean)
      lines.push(`  - ${field.label || field.id}${details.length > 0 ? ` (${details.join('; ')})` : ''}`)
    }
    lines.push(`  Submit: ${node.submitLabel ?? 'Submit'}${node.cancelLabel === undefined ? '' : ` / ${node.cancelLabel}`}`)
  } else if (node.type === 'submit') {
    lines.push(`Submit: ${node.label ?? 'Submit'}`)
  }
  if (!writer.addBlock(lines)) writer.omitItems(1)
}

function renderImNode(node, writer, lookup, { skipLabel = false } = {}) {
  if (!isRecord(node)) return
  if (node.type === 'stack' || node.type === 'row') {
    if (!skipLabel && typeof node.label === 'string' && node.label.trim() !== '' && !writer.add(node.label)) writer.omitItems(1)
    for (const child of Array.isArray(node.children) ? node.children : []) renderImNode(child, writer, lookup)
    return
  }
  if (node.type === 'tabs') {
    if (!skipLabel && typeof node.label === 'string' && node.label.trim() !== '' && !writer.add(node.label)) writer.omitItems(1)
    for (const child of Array.isArray(node.children) ? node.children : []) {
      if (!isRecord(child)) continue
      const label = typeof child.label === 'string' && child.label.trim() !== '' ? `Tab: ${child.label}` : 'Tab'
      if (!writer.add(label)) writer.omitItems(1)
      renderImNode(child, writer, lookup, { skipLabel: true })
    }
    return
  }
  if (node.type === 'text' || node.type === 'callout' || node.type === 'badge') return renderImTextLike(node, writer, lookup)
  if (node.type === 'metric') return renderImMetric(node, writer, lookup)
  if (node.type === 'progress') return renderImProgress(node, writer, lookup)
  if (node.type === 'table') return renderImTable(node, writer, lookup)
  if (node.type === 'chart') return renderImChart(node, writer, lookup)
  if (node.type === 'steps') return renderImSteps(node, writer, lookup)
  if (node.type === 'sources') return renderImSources(node, writer)
  if (node.type === 'image') return renderImImage(node, writer, lookup)
  if (node.type === 'html') {
    if (!writer.add(`HTML: ${node.summary ?? ''}`)) writer.omitItems(1)
    return
  }
  if (INPUTS.has(node.type)) return renderImInput(node, writer)
  if (INTERACTIVE.has(node.type)) return renderImAnswer(node, writer)
}

// A fuller text rendering for IM chats. Unlike viewSummary, which is a compact
// archive hint, this keeps tabular data and input values; the fixed budget is
// enforced by dropping only whole rows/items and saying how many were omitted.
export function viewImText(view, { budget = IM_VIEW_TEXT_BUDGET } = {}) {
  const normalized = normalizeView(view)
  if (!isRecord(normalized)) return ''
  const writer = new ImTextWriter(budget)
  renderImNode(normalized, writer, viewScope(normalized))
  return writer.finish()
}

export function viewCardImText(args, { budget = IM_VIEW_TEXT_BUDGET } = {}) {
  let card = args
  if (typeof card === 'string') {
    try { card = JSON.parse(card) } catch { return '' }
  }
  const resolved = resolveViewInput(card?.title, card?.view)
  if (resolved.error !== undefined) return ''
  const shown = resolved.shown
  if (!shown.interactive && card?.await_reply === true) return ''
  if (shown.interactive && card?.await_reply === false) return ''
  const totalBudget = Math.max(0, Number.isFinite(budget) ? Math.floor(budget) : IM_VIEW_TEXT_BUDGET)
  const head = shown.title === '' ? '[View card]' : `[View card] ${shown.title}`
  if (head.length >= totalBudget) return head.slice(0, totalBudget)
  const bodyBudget = Math.max(0, totalBudget - head.length - 1)
  const summary = viewImText(shown.view, { budget: bodyBudget })
  return summary === '' ? head : `${head}\n${summary}`
}
