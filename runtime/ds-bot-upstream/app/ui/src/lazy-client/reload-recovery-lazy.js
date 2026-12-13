// Desktop-only lazy wrapper for reload-recovery.js. The confirm dialog is only
// needed when a reload is requested, not on cold start.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/reload-recovery.js'),
  /\/reload-recovery(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyReloadConfirmHost = createRetryableLazy(loadMod, m => m.ReloadConfirmHost)

export function ReloadConfirmHost(props) {
  return h(Suspense, { fallback: null }, h(LazyReloadConfirmHost, props))
}
