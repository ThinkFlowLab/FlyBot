// Desktop-only lazy wrapper for tool-card.js + ansi.js (~21 KB): keeps generic tool-card
// rendering and ANSI escape parsing out of cold-start JS until a transcript mounts a tool call.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../tool-card.js'),
  /\/tool-card(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyGenericToolCard = createRetryableLazy(loadMod, m => m.GenericToolCard)
const LazyToolCallCard = createRetryableLazy(loadMod, m => m.ToolCallCard)

export function GenericToolCard(props) {
  return h(Suspense, { fallback: null }, h(LazyGenericToolCard, props))
}

export function ToolCallCard(props) {
  return h(Suspense, { fallback: null }, h(LazyToolCallCard, props))
}
