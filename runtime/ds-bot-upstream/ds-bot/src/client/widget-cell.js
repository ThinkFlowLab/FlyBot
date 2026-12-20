import { createElement as h, useEffect, useRef, useState } from 'react'
import { CellEmpty } from './cell-empty.js'
import { t } from './i18n.js'
import { reducedMotion, useMorph } from './motion.js'
import { AnsweredCell, clearJustAnswered, closedLabel, noteJustAnswered, sameCardContainer, useAnswerMorph, useFoldCard } from './questions.js'
import { useDockHold } from './card-hold.js'
import { SettledHandoff } from './handoff-card.js'
import { SettledComputerHandoff } from './computer.js'
import { heldCardKey } from './sources.js'
import { DEEP_VIEW_CSS } from '../deep-view/styles.js'
import { asText, choiceValue, inputDefault, resolve, resolveViewInput, viewInputs, viewScope } from '../deep-view/core.js'
import { BlueprintCard, SettledViewBody, ViewMenuList, WidgetView } from './deep-view-blueprint.js'
import { wrapCellBoundary } from './error-boundary.js'
import { DeepView } from './ui/deep-view.js'
import { keyLetter, useCardAction } from './ui/deep-view-blocks.js'

export { BlueprintCard, ViewMenuList, WidgetView }

function walkView(node, visit) {
  if (node === null || typeof node !== 'object') return
  visit(node)
  if ((node.type === 'stack' || node.type === 'row' || node.type === 'tabs') && Array.isArray(node.children)) {
    for (const child of node.children) walkView(child, visit)
  }
}

function stripPromptLine(raw) {
  const first = String(raw).split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? ''
  const clean = first.replace(/^#+\s*/, '').replace(/[*_`~]+/g, '').replace(/\s+/g, ' ').trim()
  return clean.length > 80 ? `${clean.slice(0, 79)}…` : clean
}

const LABELED_NODES = new Set(['metric', 'progress', 'slider', 'number', 'choice', 'toggle', 'input', 'submit', 'steps', 'flow', 'math', 'map', 'tabs'])

function viewPrompt(title, view, answer = null) {
  if (typeof title === 'string' && title.trim() !== '') return title.trim()
  if (view !== null && typeof view === 'object') {
    const sentInputs = answer?.values?.inputs
    const lookup = viewScope(view, sentInputs !== null && typeof sentInputs === 'object' ? sentInputs : {})
    let found = ''
    walkView(view, (node) => {
      if (found !== '') return
      if (node.type === 'text' || node.type === 'callout') {
        const line = stripPromptLine(asText(resolve(node.text, lookup, '')))
        if (line !== '') found = line
      } else if (node.type === 'form') {
        const fields = Array.isArray(node.fields) ? node.fields : []
        const label = fields.map(field => field?.label || field?.placeholder).find(item => typeof item === 'string' && item.trim() !== '')
        if (label) found = label.trim()
      } else if (LABELED_NODES.has(node.type) && typeof node.label === 'string' && node.label.trim() !== '') {
        found = node.label.trim()
      }
    })
    if (found !== '') return found
  }
  return t('View')
}

function collectInputRows(view, sentInputs) {
  return viewInputs(view).map((node) => {
    const raw = sentInputs !== null && typeof sentInputs === 'object' && Object.hasOwn(sentInputs, node.id)
      ? sentInputs[node.id]
      : inputDefault(node)
    let value
    if (node.type === 'toggle') {
      value = raw === true ? '✓' : '—'
    } else if (node.type === 'choice') {
      const options = (Array.isArray(node.options) ? node.options : []).map(option => (typeof option === 'string' ? { label: option } : option))
      if (node.multi === true && Array.isArray(raw)) {
        value = raw.map(item => options.find(option => choiceValue(option) === item)?.label ?? asText(item)).join(', ')
      } else {
        value = options.find(option => choiceValue(option) === raw)?.label ?? asText(raw)
      }
    } else if (node.type === 'chart' && node.kind === 'scatter' && Array.isArray(raw)) {
      value = raw.map(asText).join(', ')
    } else if (node.type === 'math' && raw !== null && typeof raw === 'object') {
      value = Object.entries(raw).map(([key, pair]) => `${key}=(${Array.isArray(pair) ? pair.join(', ') : asText(pair)})`).join(', ')
    } else {
      value = `${asText(raw)}${node.unit ? ` ${node.unit}` : ''}`
    }
    return { key: node.label || node.id, value }
  })
}

function summarizeView(view, answer, closed) {
  if (closed !== undefined || !answer) {
    return { answered: false, badge: { text: closedLabel(closed), accent: false }, options: [], kvRows: [] }
  }
  let target = null
  walkView(view, (node) => {
    if (target === null && node.id === answer.action) target = node
  })
  const inputRows = view !== null && typeof view === 'object' ? collectInputRows(view, answer.values?.inputs) : []
  switch (target?.type) {
    case 'options': {
      const opts = (Array.isArray(target.options) ? target.options : []).map(option => (typeof option === 'string' ? { label: option } : option))
      const selected = Array.isArray(answer.values?.selected) ? answer.values.selected : []
      const options = selected.map(label => ({ label, at: opts.findIndex(option => option?.label === label) }))
      return { answered: true, badge: null, options, kvRows: inputRows }
    }
    case 'confirm': {
      const confirmed = answer.values?.confirmed
      const text = confirmed === false ? (target.cancelLabel || t('Cancel')) : (target.confirmLabel || t('Confirm'))
      return { answered: true, badge: { text, accent: confirmed === true }, options: [], kvRows: inputRows }
    }
    case 'form': {
      if (answer.values?.canceled === true) {
        return { answered: true, badge: { text: target.cancelLabel || t('Cancel'), accent: false }, options: [], kvRows: [] }
      }
      const fields = (Array.isArray(target.fields) ? target.fields : []).filter(field => field !== null && typeof field === 'object' && field.id !== undefined)
      const sentFields = answer.values?.fields && typeof answer.values.fields === 'object' ? answer.values.fields : {}
      const fieldRows = fields.map(field => ({
        key: field.label || field.placeholder || field.id,
        value: String(sentFields[field.id] ?? field.value ?? '').replace(/\s+/g, ' ').trim(),
      })).filter(row => row.value !== '')
      const kvRows = [...fieldRows, ...inputRows]
      const badge = kvRows.length === 0 ? { text: target.submitLabel || t('Submit'), accent: true } : null
      return { answered: true, badge, options: [], kvRows }
    }
    default: {
      const badge = inputRows.length === 0 ? { text: target?.label || t('Send to Bot'), accent: true } : null
      return { answered: true, badge, options: [], kvRows: inputRows }
    }
  }
}

// A settled view card (answered on the card, replied by message, or dismissed): folds
// down to the title and outcome summary, and expands smoothly to the full read-only view.
export function SettledView({ id, title, view, answer = null, closed, sessionId }) {
  const prompt = viewPrompt(title, view, closed === undefined ? answer : null)
  const summary = summarizeView(view, answer, closed)
  const hasDetail = view !== null && typeof view === 'object'
  const cardRef = useRef(null)
  const bodyRef = useRef(null)
  const fold = useFoldCard(cardRef, bodyRef, hasDetail)
  useAnswerMorph(cardRef, 'view', id)
  const badge = summary.badge
    ? h('span', { className: 'bt-q-badge', 'data-accent': summary.badge.accent ? '' : undefined }, summary.badge.text)
    : null
  const hasSummary = summary.options.length > 0 || summary.kvRows.length > 0
  return h(DeepView, {
    settled: true,
    className: 'bt-view-settled',
    cardRef,
    bodyRef,
    title: prompt || null,
    ariaLabel: prompt,
    badge,
    answered: summary.answered,
    dismissed: !summary.answered,
    expandable: hasDetail,
    open: fold.open,
    onToggle: fold.toggle,
    onCardClick: fold.onCardClick,
    showBody: fold.showBody,
    leaving: fold.leaving,
    foldTop: fold.foldTop,
    summary: hasSummary ? h('div', { className: 'bt-q-list bt-q-summary', role: 'group', 'aria-label': t('Your answer') },
      summary.options.map(({ label, at }, index) => h('div', { key: `${label}-${index}`, className: 'bt-q-opt', title: t('Selected') },
        at >= 0 ? h('span', { className: 'bt-key', 'aria-hidden': true }, keyLetter(at)) : null,
        h('span', { className: 'bt-q-body' }, h('span', { className: 'bt-q-label' }, label)))),
      summary.kvRows.map((row, index) => h('div', { key: `${row.key}-${index}`, className: 'bt-q-kv-row' },
        h('span', { className: 'bt-q-kv-key' }, row.key),
        h('span', { className: 'bt-q-kv-val' }, row.value)))) : null,
  }, h(SettledViewBody, { view, answer, sessionId }))
}

// A view waiting for its answer, inline at its call or in the conversation tail.
export function PendingView({ sessionId, view, actions, inline, bare = false }) {
  const [answered, setAnswered] = useState(null)
  const claimedIdRef = useRef(null)
  const boxRef = useRef(null)
  const hold = useDockHold(sessionId, 'view', view.id, actions, inline)
  const { busy, run: runAction } = useCardAction(async ({ make, settle = false, onFail }) => {
    hold()
    try {
      await make()
      if (settle) setAnswered(view.id)
    } catch (failure) {
      // A card the settled reply already claimed stays hidden even if its answer RPC
      // failed afterwards: un-hiding it now would re-expand the transcript frame.
      if (claimedIdRef.current === view.id) return
      onFail?.()
      setAnswered(null)
      actions?.reportError?.(failure, 'view')
      throw failure
    }
  })
  if (answered === view.id) return h(CellEmpty)
  const onSubmit = (action, values) => {
    if (busy) return
    const height = boxRef.current?.firstElementChild?.offsetHeight || boxRef.current?.offsetHeight
    if (inline) {
      noteJustAnswered('view', view.id, height, (settledNode) => {
        const current = boxRef.current
        if (!current) return true
        if (settledNode && !sameCardContainer(current, settledNode)) return false
        claimedIdRef.current = view.id
        if (current.dataset) current.dataset.claimed = ''
        setAnswered(view.id)
        return true
      })
    }
    void runAction({
      make: () => actions.answerView(sessionId, view.id, action, values),
      settle: true,
      onFail: () => {
        if (boxRef.current?.dataset) delete boxRef.current.dataset.claimed
        clearJustAnswered('view', view.id)
      },
    })
  }
  const onDismiss = () => {
    void runAction({ make: () => actions.dismissView(sessionId) })
  }
  return h('div', { ref: boxRef, className: bare ? 'bt-q-hold' : 'bt-q-inline', onFocusCapture: hold, onPointerDownCapture: hold },
    h(BlueprintCard, { key: view.id, title: view.title ?? '', view: view.view, onSubmit, onDismiss, busy, sessionId }))
}

// The show_view call in the transcript.
export function WidgetCell({ sessionId, callId, args, done, isError, roster, actions, heldCards }) {
  const record = roster.views?.[sessionId]
  const isPending = record !== undefined && (record.callSessionId ?? sessionId) === sessionId && record.callId === callId
  const held = isPending && heldCards?.[heldCardKey('view', record.id)] > 0
  const skipShown = isPending || (done && isError)
  // Display-only and closed interactive cards draw from the recorded call arguments,
  // or the persisted resolved snapshot when the call was a `view_id` + `base_revision` patch.
  const savedResolved = !skipShown && callId !== undefined ? roster.resolvedViews?.[sessionId]?.[callId] : undefined
  const rawView = skipShown || savedResolved !== undefined ? null : (args?.value?.('view') ?? args?.text?.('view'))
  const resolved = skipShown ? null : (savedResolved !== undefined ? { shown: savedResolved } : resolveViewInput(args?.text?.('title'), rawView))
  const shown = resolved === null ? null : (resolved.error === undefined ? resolved.shown : { error: resolved.error })
  const interactive = !skipShown && shown.error === undefined && (shown.interactive || args?.value?.('await_reply') === true)
  const closed = interactive && callId !== undefined ? roster.closedCards?.[sessionId]?.[callId] : undefined
  const phase = held ? 'held'
    : isPending ? `pending:${record.id}`
      : (done && isError) || shown?.error !== undefined ? 'error'
        : interactive ? (closed !== undefined ? `closed:${closed}` : 'gone')
          : 'display'
  const cellRef = useRef(null)
  useMorph(cellRef, phase)
  if (held) return h(CellEmpty)
  if (isPending) {
    return h('div', { ref: cellRef, className: 'bt-q-inline' },
      h(PendingView, { key: JSON.stringify([sessionId, record.id]), sessionId, view: record, actions, inline: true, bare: true }))
  }
  if (done && isError) return h(CellEmpty, { className: 'bt-q-gone' })
  if (shown.error !== undefined) return h(CellEmpty, { className: 'bt-q-gone' })
  if (interactive) {
    if (closed === undefined) return h(CellEmpty, { className: 'bt-q-gone' })
    return h('div', { ref: cellRef, className: 'bt-q-inline' },
      h(SettledView, { title: shown.title, view: shown.view, closed, sessionId }))
  }
  return h(TranscriptView, { cellRef, title: shown.title, view: shown.view, sessionId })
}

export function TranscriptView({ cellRef, title, view, sessionId }) {
  if (view === null || typeof view !== 'object' || Array.isArray(view)) return h(CellEmpty)
  return h('div', { ref: cellRef, className: 'bt-q-inline' }, h(BlueprintCard, { title, view, sessionId }))
}

export function ClosedView({ title, view, closed, sessionId }) {
  return h('div', { className: 'bt-q-inline' }, h(SettledView, { title, view, closed, sessionId }))
}

// Tail renderer for views whose call the transcript does not draw inline.
export function ViewTail({ ctx }) {
  const { sessionId, actions, use } = ctx
  const view = use.roster(value => value.views?.[sessionId])
  const drawn = ctx.useDrawn(view?.callId)
  const held = ctx.useHeld('view', view?.id)
  const inPart = (view?.callSessionId ?? sessionId) === sessionId
  const handedOff = inPart && Boolean(view?.callId) && drawn && !held
  const visible = view !== undefined && !handedOff
  const [exiting, setExiting] = useState(null)
  const prevRef = useRef({ sessionId, view: undefined, handedOff: false })
  useEffect(() => {
    const prev = prevRef.current
    prevRef.current = { sessionId, view, handedOff }
    if (visible) {
      if (exiting) setExiting(null)
      return undefined
    }
    if (prev.sessionId === sessionId && prev.view !== undefined && !prev.handedOff && view === undefined && !reducedMotion() && typeof setTimeout === 'function') {
      setExiting(prev.view)
      const timer = setTimeout(() => setExiting(null), 150)
      return () => clearTimeout(timer)
    }
    if (exiting) setExiting(null)
    return undefined
  }, [sessionId, view?.id, visible])
  if (!visible) {
    if (view === undefined && exiting) {
      return wrapCellBoundary(
        h('div', { className: 'bt-q-inline', 'data-leaving': '' },
          h(BlueprintCard, { key: exiting.id, title: exiting.title ?? '', view: exiting.view, busy: true, sessionId })),
        { name: 'show_view', resetKey: `${sessionId}:${exiting.id}:leaving`, actions },
      )
    }
    return null
  }
  const key = JSON.stringify([sessionId, view.id])
  return wrapCellBoundary(
    h(PendingView, { key, sessionId, view, actions, inline: false }),
    { name: 'show_view', resetKey: key, actions },
  )
}

// An answered view rides on the reply message itself: the settled card, read-only.
export function AnsweredView({ node }) {
  const data = node.data ?? {}
  let payload = null
  if (Array.isArray(data.views)) payload = data
  else {
    try { payload = typeof data.text === 'string' ? JSON.parse(data.text) : null } catch { payload = null }
    if (payload?.kind !== 'answer_to_pending_view') payload = null
  }
  const view = payload?.views?.[0]
  if (view === null || typeof view !== 'object' || view.view === undefined) return h(CellEmpty)
  const answers = Array.isArray(payload.answers) ? payload.answers : []
  const answer = answers.find(entry => entry?.id === view.id) ?? answers[0] ?? null
  return h('div', { className: 'bt-q-inline' }, h(SettledView, { id: view.id, title: view.title ?? '', view: view.view, answer, sessionId: data.sessionId }))
}

export function AnsweredReply({ node }) {
  const data = node?.data ?? {}
  if (Array.isArray(data.views) && data.views.length > 0) return h(AnsweredView, { node })
  if (typeof data.handoff?.reason === 'string') return h(SettledHandoff, { handoff: data.handoff })
  if (!Array.isArray(data.questions) || data.questions.length === 0) {
    let parsed = null
    try { parsed = typeof data.text === 'string' ? JSON.parse(data.text) : null } catch { parsed = null }
    if (parsed?.kind === 'answer_to_pending_view') return h(AnsweredView, { node })
    if (parsed?.kind === 'answer_to_pending_handoff' && typeof parsed.reason === 'string') {
      const reply = { reason: parsed.reason, note: parsed.note ?? '', outcome: parsed.outcome }
      return parsed.tool === 'computer_handoff' ? h(SettledComputerHandoff, { handoff: reply }) : h(SettledHandoff, { handoff: reply })
    }
  }
  return h(AnsweredCell, { node })
}

// The core styles, with the --dv-* tokens rebound to ds-bot's --bt-* palette so
// a view card keeps the Bot theme.
export const WIDGET_CSS = `${DEEP_VIEW_CSS}
body{
--dv-ink:var(--bt-ink);--dv-ink-2:var(--bt-ink-2);--dv-ink-3:var(--bt-ink-3);
--dv-line:var(--bt-line);--dv-line-2:var(--bt-line-2);
--dv-card:var(--bt-card);--dv-main:var(--bt-main);
--dv-hover:var(--bt-hover);--dv-active:var(--bt-active);
--dv-accent:var(--bt-accent);--dv-accent-ink:var(--bt-accent-ink);
--dv-green:var(--bt-green);--dv-star:var(--bt-star);--dv-danger:var(--bt-danger);
--dv-knob:var(--bt-knob);--dv-tag-bg:var(--bt-tag-bg);
--dv-ink-tangerine:var(--bt-ink-tangerine);--dv-ink-green:var(--bt-ink-green);
--dv-ink-violet:var(--bt-ink-violet);--dv-ink-sky:var(--bt-ink-sky);
--dv-ink-rose:var(--bt-ink-rose);--dv-ink-yellow:var(--bt-ink-yellow);
--dv-ink-cyan:var(--bt-ink-cyan);--dv-ink-magenta:var(--bt-ink-magenta)}
body[data-bt-layout=flat] .bt-q-inline .bt-q{max-width:calc(var(--bt-flat-w,1) * 100%)}
.bt-q{--dv-q-edge:var(--bt-q-edge);--dv-q-rule:var(--bt-q-rule);--dv-q-rule-2:var(--bt-q-rule-2)}
.bt-view-card:hover .dv-view-tools,.bt-view-settled:hover .dv-view-tools{opacity:1}
.bt-view-card>.bt-q-head>.bt-card-icon{width:22px;height:22px;border-radius:6px;background:var(--bt-hover);color:var(--bt-ink-2)}
.bt-view-expand-tools{display:flex;justify-content:flex-end;margin:0 -6px 2px 0}
.bt-view-card>.bt-q-head:has(+.dv-view-body>.dv-q-list:first-child){padding-bottom:10px;border-bottom:1px solid var(--bt-q-rule)}
.bt-view-card :is(button.dv-q-opt:hover,.dv-q-opt[aria-pressed=true]) .dv-key{background:var(--bt-card);color:var(--bt-ink)}
.bt-view-card>.bt-q-head .dv-view-tools{margin:-4px -6px -4px 0}
.bt-view-card.bt-q-settled .dv-q-list:has(.dv-q-check){counter-reset:bt-opt}
.bt-view-card.bt-q-settled .dv-q-list:has(.dv-q-check)>.dv-q-opt{counter-increment:bt-opt;gap:16px;align-items:center}
.bt-view-card.bt-q-settled .dv-q-list:has(.dv-q-check)>.dv-q-opt:not(:has(.dv-q-check)){visibility:hidden;height:0;min-height:0;padding-block:0;overflow:hidden}
.bt-view-card.bt-q-settled .dv-q-list:has(.dv-q-check)>.dv-q-opt::before{content:counter(bt-opt,upper-alpha);position:static;inset:auto;opacity:1;flex:none;width:24px;height:24px;border-radius:8px;background:var(--bt-accent);color:var(--bt-accent-ink);font-size:12px;line-height:24px;font-weight:500;text-align:center}
.bt-view-card.bt-q-settled .dv-q-list:has(.dv-q-check)>.dv-q-opt .dv-q-label{color:var(--bt-ink)}
.bt-view-card.bt-q-settled .dv-q-list:has(.dv-q-check)>.dv-q-opt .dv-q-desc,.bt-view-card.bt-q-settled .dv-q-list:has(.dv-q-check) .dv-q-check{display:none}
.bt-q-expand .dv-view-body .dv-q-list{counter-reset:bt-opt}
.bt-q-expand .dv-view-body .dv-q-list>.dv-q-opt{counter-increment:bt-opt;gap:16px;padding:6px 8px;cursor:default}
.bt-q-expand .dv-view-body .dv-q-list>.dv-q-opt::before{content:counter(bt-opt,upper-alpha);position:static;inset:auto;opacity:1;flex:none;width:var(--dv-key,24px);height:var(--dv-key,24px);border-radius:8px;background:var(--bt-hover);color:var(--bt-ink-2);font-size:12px;line-height:var(--dv-key,24px);font-weight:500;text-align:center;font-variant-numeric:tabular-nums}
.bt-q-expand .dv-view-body .dv-q-list>.dv-q-opt:has(.dv-q-desc)::before{margin-top:2px;border-radius:10px;font-size:13px}
.bt-q-expand .dv-view-body .dv-q-list>.dv-q-opt:has(.dv-q-check)::before{background:var(--bt-accent);color:var(--bt-accent-ink)}
.bt-q-expand .dv-view-body .dv-q-list>.dv-q-opt .dv-q-label{color:var(--bt-ink-2)}
.bt-q-expand .dv-view-body .dv-q-list>.dv-q-opt:has(.dv-q-check) .dv-q-label{color:var(--bt-ink)}
.dv-seg.dv-view-seg{flex-wrap:wrap}
.dv-seg.dv-view-seg button{flex:0 1 auto;height:auto;min-height:30px;min-width:0;padding-block:5px;white-space:normal;overflow-wrap:anywhere}
.dv-widget-stack:has(>.dv-widget-form){gap:8px}
.dv-widget-stack>.dv-widget-form{display:contents}
.dv-widget-stack>.dv-widget-form>.dv-q-foot{order:2;padding-top:4px}
.dv-widget-field[data-multiline] .dv-q-field{flex:1 1 auto}
.dv-q-textarea{field-sizing:content;min-height:66px;max-height:240px;overflow-y:auto;line-height:22px}
`
