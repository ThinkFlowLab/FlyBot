// Desktop-only lazy wrapper for side-app-card.js. Chat cards for open_canvas /
// open_reader load with the rest of the optional tool cells, not on cold start.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/side-app-card.js'),
  /\/side-app-card(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazySideAppCard = createRetryableLazy(loadMod, m => m.SideAppCard)

export function SideAppCard(props) {
  return h(Suspense, { fallback: null }, h(LazySideAppCard, props))
}
