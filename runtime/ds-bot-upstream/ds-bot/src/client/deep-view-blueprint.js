// Stable blueprint renderer seam: sole caller of `setBlueprintRenderer(BlueprintCard)`.
//
// Engine contract (compatible with npm `deep-view/react` 0.1.2 and vendored #3440 0.4.0):
//   - Only requires `WidgetView`, `ViewMenuList`, `ViewUi`, `useOptionKeys` (and optional `DvuiRoot` in 0.4.0).
//   - Injects host `{ t, Markdown }` via `ViewUi.Provider`; the engine stays host-agnostic.
//   - Chart menu registration (`registerChart` / `refreshCharts`) is preserved verbatim.
//   - Heavy vendors (xyflow / mafs / maplibre / dagre / jsonrepair) stay behind dynamic lazy boundaries.
//
// When #3440 lands, only this single import line needs to change:
//   import { DvuiRoot, ViewMenuList as CoreViewMenuList, WidgetView as CoreWidgetView, ViewUi, useOptionKeys as useCoreOptionKeys } from '../deep-view/react.js'
import { createElement as h, Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { DvuiRoot, ViewMenuList as CoreViewMenuList, WidgetView as CoreWidgetView, ViewUi, useOptionKeys as useCoreOptionKeys, createWorkspaceImageResolver, getWorkspaceImageReader } from '../deep-view/react.js'
import { ANSWER_TYPES, INPUT_SET } from '../deep-view/core.js'
import { MarkdownText } from './dsh-primitives.js'
import { DotsIcon } from './icons.js'
import { t } from './i18n.js'
import { DeepView, setBlueprintRenderer } from './ui/deep-view.js'
import { useOptionKeyCount, useOptionKeys } from './ui/deep-view-blocks.js'

const noop = () => {}

// The core components draw with the host's labels: submit keeps ds-bot's wording,
// the rest resolve through ds-bot's dictionary.
const viewT = (key, params) => (key === 'Send' ? t('Send to Bot') : t(key, params))
const VIEW_UI = { t: viewT, Markdown: MarkdownText }

const withUi = Component => props => h(ViewUi.Provider, { value: VIEW_UI }, h(Component, props))

export const WidgetView = withUi(CoreWidgetView)
export const ViewMenuList = withUi(CoreViewMenuList)

const someNode = (node, test) => node !== null && typeof node === 'object'
  && (test(node) || (Array.isArray(node.children) && node.children.some(child => someNode(child, test))))
export const viewHasControls = view => someNode(view, node => ANSWER_TYPES.has(node.type) || INPUT_SET.has(node.type) || (node.type === 'chart' && node.kind === 'scatter' && typeof node.id === 'string' && node.id !== ''))
const viewHasCharts = view => someNode(view, node => node.type === 'chart')
const viewHasOptions = view => someNode(view, node => node.type === 'options')

// Coordinates deep-view's internal option-key registry with DeepViewOptions' registry so
// bare letter keys stay suppressed whenever both a blueprint options card and a host
// DeepViewOptions card (or Inbox OptionKeyGuard) are open simultaneously.
function useBlueprintOptionKeySync(active) {
  const emptyRef = useRef(null)
  useOptionKeys(active ? 1 : 0, noop, emptyRef)
  const blocksCount = useOptionKeyCount()
  useCoreOptionKeys(active && blocksCount > 1 ? 1 : 0, noop, emptyRef)
}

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

export function ViewBody({ view, onSubmit, settled = false, answer = null, busy = false, footStart = null, registerChart, refreshCharts, sessionId, resolveImage }) {
  const autoResolveImage = useMemo(
    () => (resolveImage || !sessionId ? undefined : createWorkspaceImageResolver(getWorkspaceImageReader, sessionId)),
    [resolveImage, sessionId],
  )
  useEffect(() => () => autoResolveImage?.dispose(), [autoResolveImage])
  return h(DvuiRoot, { className: 'dv-view-body' },
    h(WidgetView, { view, onSubmit, settled, answer, busy, footStart: settled ? null : footStart, registerChart, refreshCharts, resolveImage: resolveImage ?? autoResolveImage }))
}

export function SettledViewBody({ view, answer = null, sessionId, resolveImage }) {
  const { charts, registerChart, refreshCharts } = useChartHandles()
  const body = h(ViewBody, { view, settled: true, answer, registerChart, refreshCharts, sessionId, resolveImage })
  if (!viewHasCharts(view)) return body
  return h(Fragment, null, h('div', { className: 'bt-view-expand-tools' }, h(ChartMenu, { charts })), body)
}

export function BlueprintCard({
  title,
  icon,
  footStart,
  view,
  onSubmit,
  onDismiss,
  busy = false,
  settled = false,
  answer = null,
  wide = false,
  className = '',
  sessionId,
  resolveImage,
}) {
  const { charts, registerChart, refreshCharts } = useChartHandles()
  const display = !viewHasControls(view)
  useBlueprintOptionKeySync(!settled && !busy && viewHasOptions(view))
  const classes = ['bt-view-card', display ? 'bt-view-display' : '', className].filter(Boolean).join(' ')
  const body = h(ViewBody, { view, onSubmit, settled, answer, busy, footStart, registerChart, refreshCharts, sessionId, resolveImage })
  const menu = viewHasCharts(view) ? h(ChartMenu, { charts }) : null
  const ariaLabel = title ? undefined : t('View')
  if (settled) {
    return h(DeepView, {
      settled: true,
      wide: wide || display,
      className: classes,
      title: title || null,
      icon,
      headerAction: menu,
      answered: true,
      ariaLabel,
      summary: body,
    })
  }
  return h(DeepView, {
    wide: wide || display,
    className: classes,
    busy,
    title: title || null,
    icon,
    headerAction: menu,
    ariaLabel,
    onDismiss: onDismiss ?? null,
    dismissLabel: t('Dismiss view'),
    dismissTitle: t('Dismiss'),
    dismissDisabled: busy,
  }, body)
}

setBlueprintRenderer(BlueprintCard)
export { DeepView }
