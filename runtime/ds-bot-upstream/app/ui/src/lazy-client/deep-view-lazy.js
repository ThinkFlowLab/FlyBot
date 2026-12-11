// Desktop-only lazy wrapper for deep-view-blueprint.js (and deep-view ~82 KB) so cold start
// never loads deep-view just for ErrorBoundary's fallback card.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  async () => {
    const [mod, impl] = await Promise.all([
      import('../../../../ds-bot/src/client/deep-view-blueprint.js'),
      import('./deep-view-fence-impl.js'),
    ])
    impl.ensureDeepViewWorkspaceImageReader()
    return mod
  },
  /\/deep-view-blueprint(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyBlueprintCard = createRetryableLazy(loadMod, m => m.BlueprintCard)

export function BlueprintCard(props) {
  return h(Suspense, { fallback: null }, h(LazyBlueprintCard, props))
}
