// Desktop-only lazy wrapper for changes-card.js (~4.1 KB). Diff summary cards only
// render on turns with recorded workspace edits, not on cold start.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/changes-card.js'),
  /\/changes-card(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyChangesCard = createRetryableLazy(loadMod, m => m.ChangesCard)

export function ChangesCard(props) {
  return h(Suspense, { fallback: null }, h(LazyChangesCard, props))
}
