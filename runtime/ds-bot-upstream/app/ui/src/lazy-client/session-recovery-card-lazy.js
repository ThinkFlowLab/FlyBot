import { probeSessionRecovery } from '../../../../ds-bot/src/client/request-registry.js'
import { createChunkLoader, createLazyGate } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/session-recovery-card.js'),
  'session-recovery-card',
)

export const SessionRecoveryTail = createLazyGate(loadMod, 'SessionRecoveryTail', ({ ctx }) => ctx.use.roster(v => probeSessionRecovery(v, ctx.sessionId)))
