// Desktop-only lazy wrapper for deepseek-account-modal.js (~8 KB).
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../deepseek-account-modal.js'),
  /\/deepseek-account-modal(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyDesktopDeepSeekSignInModal = createRetryableLazy(loadMod, m => m.DesktopDeepSeekSignInModal)

export function DesktopDeepSeekSignInModal(props) {
  return h(Suspense, { fallback: null }, h(LazyDesktopDeepSeekSignInModal, props))
}
