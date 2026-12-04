// Desktop-only lazy wrapper for secret-card.js (~35 KB).
import { createElement as h, Suspense, useRef } from 'react'
import { currentPart } from '../../../../ds-bot/src/client/text.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/secret-card.js'),
  /\/secret-card(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazySecretToolCell = createRetryableLazy(loadMod, m => m.SecretToolCell)
const LazySecretDock = createRetryableLazy(loadMod, m => m.SecretDock)

export function SecretToolCell(props) {
  return h(Suspense, { fallback: null }, h(LazySecretToolCell, props))
}
export function SecretDock(props) {
  const everActiveRef = useRef(false)
  const hasPending = props.useRoster((value) => {
    const bot = value.byId?.[props.sessionId]
    if (!bot || currentPart(bot) !== props.sessionId) return false
    const list = value.secretRequests?.[bot.id]
    return Array.isArray(list) && list.some(entry => entry.status === 'pending')
  })
  if (hasPending) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazySecretDock, props))
}
