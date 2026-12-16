// Desktop-only lazy wrapper for model-menu.js (~36 KB).
import { createElement as h, Suspense, useEffect, useRef } from 'react'
import { probeModelChoiceState } from '../../../../ds-bot/src/client/request-registry.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/model-menu.js'),
  /\/model-menu(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyModelChoiceTail = createRetryableLazy(loadMod, m => m.ModelChoiceTail)
const LazyDeepSeekSignIn = createRetryableLazy(loadMod, m => m.DeepSeekSignIn)
const LazyModelKeyCard = createRetryableLazy(loadMod, m => m.ModelKeyCard)

export const manageModels = actions => actions.openModels ?? (actions.openSettings ? () => actions.openSettings('models') : undefined)

export function ModelKeyCard(props) {
  return h(Suspense, { fallback: null }, h(LazyModelKeyCard, props))
}

export function ModelChoiceTail(props) {
  const everMountedRef = useRef(false)
  const { ctx } = props
  const { sessionId, actions, use } = ctx
  // Primitive return keeps useSyncExternalStore snapshots referentially stable.
  const mode = use.roster(value => probeModelChoiceState(value, sessionId))
  if (mode === 2) everMountedRef.current = true
  // Only refresh models from the lightweight wrapper while the full ModelChoiceTail is not mounted
  // (once mounted, ModelChoiceTail itself handles refreshing without double-fetching).
  const refreshInWrapper = mode === 1 && !everMountedRef.current
  useEffect(() => {
    if (refreshInWrapper) void actions.refreshModels?.()
  }, [refreshInWrapper, sessionId, actions])
  if (!everMountedRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyModelChoiceTail, props))
}

export function DeepSeekSignIn(props) {
  const open = props.useUi(state => Boolean(state.signIn))
  if (!open) return null
  return h(Suspense, { fallback: null }, h(LazyDeepSeekSignIn, props))
}
