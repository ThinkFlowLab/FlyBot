// Desktop-only lazy wrapper for widget-cell.js + deep-view (~102 KB).
import { createElement as h, Suspense, useRef } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/widget-cell.js'),
  /\/widget-cell(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyWidgetCell = createRetryableLazy(loadMod, m => m.WidgetCell)
const LazyWidgetDock = createRetryableLazy(loadMod, m => m.WidgetDock)
const LazyClosedView = createRetryableLazy(loadMod, m => m.ClosedView)
const LazyAnsweredReply = createRetryableLazy(loadMod, m => m.AnsweredReply)

export function WidgetCell(props) {
  return h(Suspense, { fallback: null }, h(LazyWidgetCell, props))
}
export function ClosedView(props) {
  return h(Suspense, { fallback: null }, h(LazyClosedView, props))
}
export function AnsweredReply(props) {
  return h(Suspense, { fallback: null }, h(LazyAnsweredReply, props))
}
export function WidgetDock(props) {
  const everActiveRef = useRef(false)
  const hasView = props.useRoster(value => Boolean(value.views?.[props.sessionId]))
  if (hasView) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyWidgetDock, props))
}
