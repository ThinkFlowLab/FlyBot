import { usePendingLearning } from '../../../../ds-bot/src/client/learning-state.js'
import { probeLearning } from '../../../../ds-bot/src/client/request-registry.js'
import { createChunkLoader, createLazyGate } from '../retryable-lazy.js'

export { usePendingLearning }

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/learning-card.js'),
  /\/learning-card(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

export const LearningIslandPod = createLazyGate(loadMod, 'LearningIslandPod', props => (props.proposals?.length ?? 0) > 0)
export const PendingLearning = createLazyGate(loadMod, 'PendingLearning', props => props.useRoster(v => probeLearning(v, props.sessionId, false)))
export const LearningTail = createLazyGate(loadMod, 'LearningTail', ({ ctx }) => ctx.use.roster(v => probeLearning(v, ctx.sessionId, true)))
export const LearningTurnTail = createLazyGate(loadMod, 'LearningTurnTail', props => props.useRoster(v => probeLearning(v, props.sessionId, true)))
