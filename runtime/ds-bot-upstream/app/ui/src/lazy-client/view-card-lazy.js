// Desktop-only lazy wrapper for view-card.js (and deep-view ~82 KB) so cold start never
// loads deep-view just for ErrorBoundary's fallback card.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/view-card.js'),
  /\/view-card(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyViewCard = createRetryableLazy(loadMod, m => m.ViewCard)

export function ViewCard(props) {
  return h(Suspense, { fallback: null }, h(LazyViewCard, props))
}
