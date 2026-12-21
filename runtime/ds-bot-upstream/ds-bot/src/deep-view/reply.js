// DS Bot wire format for show_view answers and history text, upgraded to support
// both JSON blueprints and deepui-lang strings plus all Deep View 0.4.0 inputs.
import { checkShownView, inputsSummary, validateViewAnswer, viewSummary } from './core/index.js'
import { compileDeepUiLang, LANG_SOURCE_MAX_CHARS, mergePatch, patchRewritesTitle, withTitleStatement } from './lang/index.js'

export { viewSummary }

const REPLY_KIND = 'user-question-reply'
export const REPLY_SOURCE_KIND = 'deep-view-reply'

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * Resolve a `show_view` `view` argument: a ViewNode (object or JSON text) or a
 * `deepui-lang` string (full card or statement patch against `base`).
 */
export function resolveViewInput(title, view, base = undefined) {
  // A serialized component has no Lang root statement. Decode it once,
  // keeping statement patches and their base revision on the Lang path.
  if (base === undefined && typeof view === 'string' && view.length <= LANG_SOURCE_MAX_CHARS && view.trimStart().startsWith('{')) {
    try { view = JSON.parse(view) } catch { return { error: 'The view is not JSON data.' } }
    if (isRecord(view.view) && view.type === undefined) {
      return { error: 'Pass the show_view arguments separately. The view field must contain only the component.' }
    }
  }
  if (typeof view !== 'string') {
    const shown = checkShownView(title, view)
    return shown.error !== undefined ? { error: shown.error } : { shown }
  }
  const patch = base?.source
  let source = view
  if (patch !== undefined) {
    const merged = mergePatch(patch, view)
    if ('error' in merged) {
      return { error: `Deep View Lang patch could not be merged with the current card: ${merged.error}` }
    }
    source = merged.source
  }
  const compiled = compileDeepUiLang(source, true)
  if (compiled.state !== 'complete') {
    if (compiled.state !== 'invalid') return { error: 'Deep View Lang did not compile to a complete card' }
    return {
      error: patch === undefined
        ? compiled.error
        : `Deep View Lang patch did not compile after merging with the current card: ${compiled.error}`,
    }
  }
  const inherited = base !== undefined && patch !== undefined && !patchRewritesTitle(view) ? base.title : undefined
  const shown = checkShownView(
    title === undefined || title === null ? (inherited ?? compiled.shown.title) : title,
    compiled.shown.view,
  )
  if (shown.error !== undefined) return { error: shown.error }
  return {
    shown,
    source: shown.title === compiled.shown.title ? source : withTitleStatement(source, shown.title),
  }
}

export function viewCardText(args) {
  let card = args
  if (typeof card === 'string') {
    try { card = JSON.parse(card) } catch { return '' }
  }
  const resolved = resolveViewInput(card?.title, card?.view)
  if (resolved.error !== undefined) return ''
  const shown = resolved.shown
  if (!shown.interactive && card?.await_reply === true) return ''
  if (shown.interactive && card?.await_reply === false) return ''
  const summary = viewSummary(shown.view)
  const head = shown.title === '' ? '[View card]' : `[View card] ${shown.title}`
  return summary === '' ? head : `${head}\n${summary}`
}

export function viewReply(record, action, values, sourceKind = REPLY_KIND) {
  const checked = validateViewAnswer(record?.view, action, values)
  if (checked.error !== undefined) return undefined
  const callId = record.callId ?? record.id
  const shown = { id: record.id, title: record.title, view: record.view }
  const given = { id: record.id, action, values: checked }
  return {
    text: JSON.stringify({ kind: 'answer_to_pending_view', tool: 'show_view', callId, views: [shown], answers: [given] }),
    source: { kind: sourceKind, callId, ...(typeof record?.rootCallId === 'string' && record.rootCallId !== '' ? { rootCallId: record.rootCallId } : {}), outcome: 'answered' },
  }
}

function eachNode(view, visit) {
  if (!isRecord(view)) return
  visit(view)
  for (const child of Array.isArray(view.children) ? view.children : []) eachNode(child, visit)
}

export function viewAnswerText(view, answer) {
  const values = answer?.values
  if (!isRecord(values)) return ''
  const parts = []
  if (Array.isArray(values.selected)) {
    const labels = new Map()
    eachNode(view, node => {
      for (const option of Array.isArray(node.options) ? node.options : []) {
        for (const key of [option?.label, option?.value]) if (key !== undefined) labels.set(key, option?.label)
      }
    })
    parts.push(...values.selected.map(value => labels.get(value) ?? String(value)))
  } else if (typeof values.confirmed === 'boolean') {
    let confirmLabel
    let cancelLabel
    eachNode(view, node => { if (node.id === answer.action) { confirmLabel = node.confirmLabel; cancelLabel = node.cancelLabel } })
    parts.push(values.confirmed ? (confirmLabel ?? 'Confirmed') : (cancelLabel ?? 'Cancelled'))
  } else if (values.canceled === true) {
    let cancelLabel
    eachNode(view, node => { if (node.id === answer.action) cancelLabel = node.cancelLabel })
    parts.push(cancelLabel ?? 'Cancelled')
  } else if (isRecord(values.fields)) {
    const labels = new Map()
    eachNode(view, node => { for (const field of Array.isArray(node.fields) ? node.fields : []) labels.set(field?.id, field?.label || field?.id) })
    parts.push(...Object.entries(values.fields).map(([key, value]) => `${labels.get(key) ?? key}: ${value}`))
  }
  if (isRecord(values.inputs)) {
    const summary = inputsSummary(view, values.inputs)
    if (summary !== '') parts.push(summary)
  }
  const text = parts.join('; ')
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}

export function readViewReply(text) {
  let value
  try { value = JSON.parse(text) } catch { return undefined }
  if (value?.kind === 'answer_to_pending_view' || (Array.isArray(value?.views) && value.views.length > 0 && value?.kind !== 'answer_to_pending_question')) {
    const views = (Array.isArray(value.views) ? value.views : []).filter(item => typeof item?.id === 'string' && typeof item.title === 'string' && isRecord(item.view))
    if (views.length === 0) return undefined
    const answers = (Array.isArray(value.answers) ? value.answers : []).filter(item => typeof item?.id === 'string' && typeof item.action === 'string' && isRecord(item.values))
    return { views, answers }
  }
  return undefined
}

function actionSummary(answer, view) {
  const values = answer?.values
  if (!isRecord(values)) return '(skipped)'
  const inputs = inputsSummary(view, values.inputs)
  let text
  if (Array.isArray(values.selected)) text = `selected: ${values.selected.join(', ')}`
  else if (typeof values.confirmed === 'boolean') text = values.confirmed ? 'confirmed' : 'cancelled'
  else if (values.canceled === true) text = 'cancelled'
  else if (isRecord(values.fields)) text = Object.entries(values.fields).map(([key, value]) => `${key}: ${value}`).join('; ')
  else if (inputs !== '') text = ''
  else text = typeof answer.action === 'string' && answer.action !== '' ? answer.action : '(skipped)'
  if (inputs !== '') text = text === '' ? inputs : `${text}; ${inputs}`
  if (text === '') text = '(empty)'
  return text.length > 500 ? text.slice(0, 500) : text
}

export function viewReplyText(text) {
  const reply = readViewReply(text)
  if (reply === undefined) return text
  return reply.views.map((view) => {
    const answer = reply.answers.find(item => item.id === view.id)
    return `${view.title === '' ? '[Answer to view card]' : `[Answer to view card] ${view.title}`}\nAnswer: ${actionSummary(answer, view.view)}`
  }).join('\n\n')
}
