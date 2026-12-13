// Desktop-only lazy wrapper for failed-send-bar.js: keeps store helpers and reload guard
// eager while only downloading the FailedSendBar UI chunk when a failed send exists.
import { createElement as h, Suspense, useEffect, useRef } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

export {
  beginFailedSendRetry,
  clearFailedSends,
  createSendRequestId,
  deleteFailedSend,
  endFailedSendRetry,
  finishInFlightSend,
  flushFailedSends,
  getFailedSends,
  hasPendingFailedAttachments,
  hasUnpersistedFailedSends,
  heldFailedUrls,
  hydrateFailedSends,
  inFlightUrls,
  isFailedSendRetrying,
  isSendConfirmed,
  notifyFailedSends,
  pendingFailedByChat,
  persistFailedSends,
  pruneFailedSends,
  reconcileFailedSends,
  recordConfirmedSend,
  registerDraftConfirmReconciler,
  retireFailedSendsByRequestId,
  retryingFailedIds,
  revokeUrl,
  setFailedSendsForChat,
  subscribeFailedSends,
  trackFailedUrls,
  trackInFlightSend,
  trackInFlightUrls,
  upsertFailedSend,
} from '../../../../ds-bot/src/client/team-core/drafts.js'

let loadFailed = false
const baseLoadMod = createChunkLoader(
  () => import('../failed-send-bar.js'),
  /\/failed-send-bar(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const loadMod = (attempt = 0) => Promise.resolve()
  .then(() => baseLoadMod(attempt))
  .then(
    (mod) => {
      loadFailed = false
      return mod
    },
    (err) => {
      loadFailed = true
      throw err
    },
  )
const LazyFailedSendBar = createRetryableLazy(loadMod, m => m.FailedSendBar)

export function FailedSendBar(props) {
  const attemptedRef = useRef(false)
  useEffect(() => () => {
    if (loadFailed) {
      loadFailed = false
      LazyFailedSendBar.reset()
    }
  }, [])
  if (!Array.isArray(props?.items) || props.items.length === 0) {
    attemptedRef.current = false
    return null
  }
  if (loadFailed && !attemptedRef.current) {
    loadFailed = false
    LazyFailedSendBar.reset()
  }
  attemptedRef.current = true
  return h(Suspense, { fallback: null }, h(LazyFailedSendBar, props))
}
FailedSendBar.reset = () => {
  loadFailed = false
  LazyFailedSendBar.reset()
}
