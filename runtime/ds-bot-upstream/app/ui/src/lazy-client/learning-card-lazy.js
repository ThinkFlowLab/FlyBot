// Desktop-only lazy wrapper for learning-card.js (~20 KB).
import { createElement as h, Suspense, useRef } from 'react'
import { currentPart } from '../../../../ds-bot/src/client/text.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/learning-card.js'),
  /\/learning-card(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyPendingLearning = createRetryableLazy(loadMod, m => m.PendingLearning)
const LazyLearningIslandPod = createRetryableLazy(loadMod, m => m.LearningIslandPod)
const LazyLearningDock = createRetryableLazy(loadMod, m => m.LearningDock)
const LazyLearningTurnTail = createRetryableLazy(loadMod, m => m.LearningTurnTail)

function hasLearningItems(roster, sessionId, includeSettled = false) {
  const bot = roster?.byId?.[sessionId]
  if (!bot || currentPart(bot) !== sessionId) return false
  if ((roster.learning?.[bot.id]?.length ?? 0) > 0) return true
  if (includeSettled && (roster.learningSettled?.[bot.id]?.length ?? 0) > 0) return true
  return false
}

export function usePendingLearning(sessionId, useRoster) {
  const proposals = useRoster((roster) => {
    const bot = roster?.byId?.[sessionId]
    return bot && currentPart(bot) === sessionId ? roster.learning?.[bot.id] ?? [] : []
  })
  return { proposals }
}

export function LearningIslandPod(props) {
  const everActiveRef = useRef(false)
  if ((props.proposals?.length ?? 0) > 0) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyLearningIslandPod, props))
}

export function PendingLearning(props) {
  const everActiveRef = useRef(false)
  const active = props.useRoster(value => hasLearningItems(value, props.sessionId, false))
  if (active) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyPendingLearning, props))
}
export function LearningDock(props) {
  const everActiveRef = useRef(false)
  const active = props.useRoster(value => hasLearningItems(value, props.sessionId, true))
  if (active) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyLearningDock, props))
}
export function LearningTurnTail(props) {
  const everActiveRef = useRef(false)
  const active = props.useRoster(value => hasLearningItems(value, props.sessionId, true))
  if (active) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyLearningTurnTail, props))
}
