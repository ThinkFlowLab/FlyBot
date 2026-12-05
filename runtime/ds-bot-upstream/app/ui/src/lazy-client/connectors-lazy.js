// Desktop-only lazy wrapper for connectors.js + connector-marks.js (~81 KB).
import { createElement as h, Suspense, useRef } from 'react'
import { currentPart } from '../../../../ds-bot/src/client/text.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/connectors.js'),
  /\/connectors(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyConnectorToolCell = createRetryableLazy(loadMod, m => m.ConnectorToolCell)
const LazyMailToolCell = createRetryableLazy(loadMod, m => m.MailToolCell)
const LazyConnectorDock = createRetryableLazy(loadMod, m => m.ConnectorDock)
const LazyMailDock = createRetryableLazy(loadMod, m => m.MailDock)

export function ConnectorToolCell(props) {
  return h(Suspense, { fallback: null }, h(LazyConnectorToolCell, props))
}
export function MailToolCell(props) {
  return h(Suspense, { fallback: null }, h(LazyMailToolCell, props))
}
export function ConnectorDock(props) {
  const everActiveRef = useRef(false)
  const hasPending = props.useRoster((value) => {
    const bot = value.byId?.[props.sessionId]
    if (!bot || currentPart(bot) !== props.sessionId) return false
    const list = value.connectorRequests?.[bot.id]
    return Array.isArray(list) && list.some(entry => entry.status === 'pending')
  })
  if (hasPending) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyConnectorDock, props))
}
export function MailDock(props) {
  const everActiveRef = useRef(false)
  const hasPending = props.useRoster((value) => {
    const bot = value.byId?.[props.sessionId]
    if (!bot || currentPart(bot) !== props.sessionId) return false
    const list = value.mailRequests?.[bot.id]
    return Array.isArray(list) && list.some(entry => entry.status === 'pending')
  })
  if (hasPending) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyMailDock, props))
}
