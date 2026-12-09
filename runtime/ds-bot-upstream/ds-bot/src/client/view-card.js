import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { ViewMenuList as CoreViewMenuList, WidgetView as CoreWidgetView, ViewUi } from 'deep-view/react'
import { MarkdownText } from './dsh-primitives.js'
import { DotsIcon } from './icons.js'
import { t } from './i18n.js'
import { ViewCard, setBlueprintCard } from './ui/card.js'

// -------------------------------------------------------------------------
// show_view blueprints in DS Bot's one card. ViewCard itself lives in `ui/card.js`;
// this module plugs in the blueprint renderer (deep-view's WidgetView inside the
// same frame every host card wears) and re-exports ViewCard, so
// `h(ViewCard, { title, view, onSubmit, onDismiss, raised })` draws a show_view card
// that is the same card as a question or an approval, with different content.

// The core components draw with the host's labels: the submit keeps ds-bot's
// wording, the rest resolve through ds-bot's dictionary.
const viewT = (key, params) => (key === 'Send' ? t('Send to Bot') : t(key, params))
const VIEW_UI = { t: viewT, Markdown: MarkdownText }

const withUi = Component => props => h(ViewUi.Provider, { value: VIEW_UI }, h(Component, props))

// Direct renders (tests, history) still see ds-bot's labels.
export const WidgetView = withUi(CoreWidgetView)
export const ViewMenuList = withUi(CoreViewMenuList)

const ANSWER_TYPES = new Set(['options', 'confirm', 'form', 'submit', 'slider', 'choice', 'toggle', 'number'])
const someNode = (node, test) => node !== null && typeof node === 'object'
  && (test(node) || (Array.isArray(node.children) && node.children.some(child => someNode(child, test))))
export const viewHasControls = view => someNode(view, node => ANSWER_TYPES.has(node.type))
const viewHasCharts = view => someNode(view, node => node.type === 'chart')

// A chart keeps its actions (table view, copy, save) in the card's ⋯ menu: each chart
// registers a handle in mount order and bumps the card so a table switch shows in the
// open menu's wording.
function useChartHandles() {
  const [, bump] = useState(0)
  const charts = useRef(new Map())
  const fns = useRef(null)
  if (fns.current === null) {
    const refresh = () => bump(value => value + 1)
    fns.current = {
      registerChart: (key, handle) => {
        charts.current.set(key, handle)
        refresh()
        return () => { charts.current.delete(key); refresh() }
      },
      refreshCharts: refresh,
    }
  }
  return { charts: [...charts.current.values()], ...fns.current }
}

function ChartMenu({ charts }) {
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
  return h('div', { ref: root, className: 'dv-view-tools', 'data-open': open ? '' : undefined },
    h('button', { type: 'button', className: 'dv-view-more', 'aria-label': t('Chart options'), 'aria-haspopup': 'menu', 'aria-expanded': open, onClick: () => setOpen(value => !value) }, h(DotsIcon)),
    open ? h(ViewMenuList, { charts, pick }) : null)
}

// A show_view blueprint's body: the core's components, without a frame of their own.
export function ViewBody({ view, onSubmit, settled = false, answer = null, busy = false, footStart = null, registerChart, refreshCharts }) {
  return h('div', { className: 'dv-view-body' },
    h(WidgetView, { view, onSubmit, settled, answer, busy, footStart: settled ? null : footStart, registerChart, refreshCharts }))
}

// A settled view's expanded body keeps the chart ⋯ menu (table view, copy, save).
export function SettledViewBody({ view, answer = null }) {
  const { charts, registerChart, refreshCharts } = useChartHandles()
  const body = h(ViewBody, { view, settled: true, answer, registerChart, refreshCharts })
  if (!viewHasCharts(view)) return body
  return h(Fragment, null, h('div', { className: 'bt-view-expand-tools' }, h(ChartMenu, { charts })), body)
}

// A show_view blueprint in the card frame. A view that only shows (a chart, a table,
// a status board) still sits in a card, and gets the wider reading column.
function BlueprintCard({ title, icon, footStart, view, onSubmit, onDismiss, busy = false, raised = false, settled = false, answer = null, className = '' }) {
  const { charts, registerChart, refreshCharts } = useChartHandles()
  const display = !viewHasControls(view)
  const classes = ['bt-view-card', display ? 'bt-view-display' : '', className].filter(Boolean).join(' ')
  const body = h(ViewBody, { view, onSubmit, settled, answer, busy, footStart, registerChart, refreshCharts })
  const menu = viewHasCharts(view) ? h(ChartMenu, { charts }) : null
  const ariaLabel = title ? undefined : t('View')
  if (settled) {
    return h(ViewCard, { settled: true, inline: false, className: classes, title: title || null, icon, badge: menu, answered: true, ariaLabel, summary: body })
  }
  return h(ViewCard, {
    wrap: false,
    raised,
    className: classes,
    busy,
    title: title || null,
    icon,
    badge: menu,
    ariaLabel,
    onDismiss: onDismiss ?? null,
    dismissLabel: t('Dismiss view'),
    dismissTitle: t('Dismiss'),
    dismissDisabled: busy,
  }, body)
}

setBlueprintCard(BlueprintCard)
export { ViewCard }
