// Desktop-only lazy wrappers for rarely-rendered transcript rows split out of session-chat.js.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadRareRows = createChunkLoader(
  () => import('../session-rare-rows.js'),
  /\/session-rare-rows(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyCompactionRow = createRetryableLazy(loadRareRows, m => m.CompactionRow)
const LazySessionEventRow = createRetryableLazy(loadRareRows, m => m.SessionEventRow)
const LazyTurnTriggerRow = createRetryableLazy(loadRareRows, m => m.TurnTriggerRow)
const LazyContextInjectionRow = createRetryableLazy(loadRareRows, m => m.ContextInjectionRow)
const LazyTurnStatusRow = createRetryableLazy(loadRareRows, m => m.TurnStatusRow)
const LazyModelRetryRow = createRetryableLazy(loadRareRows, m => m.ModelRetryRow)
const LazyTurnErrorRow = createRetryableLazy(loadRareRows, m => m.TurnErrorRow)
const LazyDeliverablesRow = createRetryableLazy(loadRareRows, m => m.DeliverablesRow)
const LazySessionChangesRow = createRetryableLazy(loadRareRows, m => m.SessionChangesRow)

export function CompactionRow(props) {
  return h(Suspense, { fallback: null }, h(LazyCompactionRow, props))
}
export function SessionEventRow(props) {
  return h(Suspense, { fallback: null }, h(LazySessionEventRow, props))
}
export function TurnTriggerRow(props) {
  return h(Suspense, { fallback: null }, h(LazyTurnTriggerRow, props))
}
export function ContextInjectionRow(props) {
  return h(Suspense, { fallback: null }, h(LazyContextInjectionRow, props))
}
export function TurnStatusRow(props) {
  return h(Suspense, { fallback: null }, h(LazyTurnStatusRow, props))
}
export function ModelRetryRow(props) {
  return h(Suspense, { fallback: null }, h(LazyModelRetryRow, props))
}
export function TurnErrorRow(props) {
  return h(Suspense, { fallback: null }, h(LazyTurnErrorRow, props))
}
export function DeliverablesRow(props) {
  return h(Suspense, { fallback: null }, h(LazyDeliverablesRow, props))
}
export function SessionChangesRow(props) {
  return h(Suspense, { fallback: null }, h(LazySessionChangesRow, props))
}
