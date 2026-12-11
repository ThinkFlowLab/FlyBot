// Desktop-only lazy wrapper for goal.js (~34 KB): keeps lightweight pure
// helpers (`goalView`, `goalEventText`, `hasGoalAdmin`, `canSetGoal`) synchronous via
// `goal-model.js` while splitting `GoalIsland` into an on-demand chunk.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

export { canSetGoal, goalEventText, goalView, hasGoalAdmin } from '../../../../ds-bot/src/client/goal-model.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/goal.js'),
  /\/goal(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyGoalIsland = createRetryableLazy(loadMod, m => m.GoalIsland)

export function GoalIsland(props) {
  return h(Suspense, { fallback: props.pill ?? null }, h(LazyGoalIsland, props))
}
