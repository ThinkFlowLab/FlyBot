// Desktop-only lazy wrapper for reading.js (`ReplyGuide`): keeps scroll-tracking
// outline pill logic out of the cold-start bundle while preserving exact behavior
// once a settled reply mounts.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/reading.js'),
  /\/reading(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const LazyReplyGuide = createRetryableLazy(loadMod, m => m.ReplyGuide)

export function ReplyGuide(props) {
  if (!props?.active) return null
  return h(Suspense, { fallback: null }, h(LazyReplyGuide, props))
}
