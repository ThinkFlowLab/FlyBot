// Desktop-only lazy wrapper for computer.js (~27 KB).
import { createElement as h, Suspense, useRef } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/computer.js'),
  /\/computer(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyAppAccessCall = createRetryableLazy(loadMod, m => m.AppAccessCall)
const LazyComputerCallRow = createRetryableLazy(loadMod, m => m.ComputerCallRow)
const LazyComputerHandoffCall = createRetryableLazy(loadMod, m => m.ComputerHandoffCall)
const LazyAppAccessDock = createRetryableLazy(loadMod, m => m.AppAccessDock)
const LazyComputerHandoffDock = createRetryableLazy(loadMod, m => m.ComputerHandoffDock)
const LazyComputerIndicator = createRetryableLazy(loadMod, m => m.ComputerIndicator)

const NO_COMP = () => undefined

export function AppAccessCall(props) {
  return h(Suspense, { fallback: null }, h(LazyAppAccessCall, props))
}
export function ComputerCallRow(props) {
  return h(Suspense, { fallback: null }, h(LazyComputerCallRow, props))
}
export function ComputerHandoffCall(props) {
  return h(Suspense, { fallback: null }, h(LazyComputerHandoffCall, props))
}
export function AppAccessDock(props) {
  const everActiveRef = useRef(false)
  const botId = props.useRoster(value => value.byId?.[props.sessionId]?.id ?? null)
  const useComp = props.useComputer ?? NO_COMP
  const hasAsk = useComp(map => Boolean(botId && Object.values(map?.asks ?? {}).some(item => item.botId === botId && item.roomId === undefined)))
  if (hasAsk) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyAppAccessDock, props))
}
export function ComputerHandoffDock(props) {
  const everActiveRef = useRef(false)
  const botId = props.useRoster(value => value.byId?.[props.sessionId]?.id ?? null)
  const useComp = props.useComputer ?? NO_COMP
  const hasHold = useComp(map => Boolean(botId && map?.holds?.[botId]))
  if (hasHold) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyComputerHandoffDock, props))
}
export function ComputerIndicator(props) {
  const everActiveRef = useRef(false)
  const useComp = props.useComputer ?? NO_COMP
  const active = useComp(map => Boolean(
    (map?.leases?.length ?? 0) > 0
    || Object.values(map?.bots ?? {}).some(entry => entry?.waitingFor === 'user-idle'),
  ))
  if (active) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyComputerIndicator, props))
}
