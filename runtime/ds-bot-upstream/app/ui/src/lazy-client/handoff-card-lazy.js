// Desktop-only lazy wrapper for handoff-card.js (~6.6 KB). Browser handoff cards only
// render while a Bot holds a browser takeover request, not on cold start.
import { createElement as h, Suspense, useRef } from 'react'
import { CellEmpty } from '../../../../ds-bot/src/client/cell-empty.js'
import { heldCardKey } from '../../../../ds-bot/src/client/sources.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/handoff-card.js'),
  /\/handoff-card(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyHandoffCall = createRetryableLazy(loadMod, m => m.HandoffCall)
const LazyHandoffDock = createRetryableLazy(loadMod, m => m.HandoffDock)

export function HandoffCall(props) {
  const everActiveRef = useRef(false)
  const bot = props.roster?.byId?.[props.sessionId]
  const hold = props.hooks?.useBrowserHolds?.(map => (bot ? map[bot.id] : undefined))
  const gone = !bot || hold?.callId !== props.callId || !props.actions?.browserGiveBack
  const held = props.heldCards?.[heldCardKey('handoff', props.callId)] > 0
  if (!gone && !held) everActiveRef.current = true
  if (!everActiveRef.current) {
    return gone ? h(CellEmpty, { className: 'bt-q-gone' }) : h(CellEmpty)
  }
  return h(Suspense, { fallback: null }, h(LazyHandoffCall, props))
}

export function HandoffDock(props) {
  const everActiveRef = useRef(false)
  const bot = props.useRoster(value => value.byId?.[props.sessionId])
  const hold = props.useBrowserHolds?.(map => (bot ? map[bot.id] : undefined))
  const drawn = props.useCards?.(state => state[props.sessionId]?.[hold?.callId] > 0) === true
  const held = props.useHeldCards?.(state => state[props.sessionId]?.[heldCardKey('handoff', hold?.callId)] > 0) === true
  const active = Boolean(bot && hold?.callId !== undefined && props.actions?.browserGiveBack && (!drawn || held))
  if (active) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyHandoffDock, props))
}
