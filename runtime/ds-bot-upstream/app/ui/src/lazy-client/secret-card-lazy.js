import { probeSecret } from '../../../../ds-bot/src/client/request-registry.js'
import { createChunkLoader, createLazyGate, createLazyPass } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/secret-card.js'),
  /\/secret-card(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

export const SecretToolCell = createLazyPass(loadMod, 'SecretToolCell')
export const SecretTail = createLazyGate(loadMod, 'SecretTail', ({ ctx }) => ctx.use.roster(v => probeSecret(v, ctx.sessionId)))
