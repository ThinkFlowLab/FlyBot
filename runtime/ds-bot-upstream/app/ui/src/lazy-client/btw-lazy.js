// Desktop-only lazy wrapper for btw.js: keeps `/btw` aside cards out of cold-start JS
// until a session actually holds `/btw` cards.
import { createElement as h, Suspense } from 'react'
import { probeBtw } from '../../../../ds-bot/src/client/request-registry.js'
import { createChunkLoader, createLazyGate, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/btw.js'),
  /\/btw(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyBtwCardView = createRetryableLazy(loadMod, m => m.BtwCardView)

export const BtwTail = createLazyGate(loadMod, 'BtwTail', ({ ctx }) => ctx.use.roster(v => probeBtw(v, ctx.sessionId)))
export const BtwTurnTail = createLazyGate(loadMod, 'BtwTurnTail', props => props.useRoster(v => probeBtw(v, props.sessionId)))

export function BtwCardView(props) {
  if (!props?.card) return null
  return h(Suspense, { fallback: null }, h(LazyBtwCardView, props))
}
