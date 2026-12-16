import { probeConnector, probeMail } from '../../../../ds-bot/src/client/request-registry.js'
import { createChunkLoader, createLazyGate, createLazyPass } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/connectors.js'),
  /\/connectors(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

export const ConnectorToolCell = createLazyPass(loadMod, 'ConnectorToolCell')
export const MailToolCell = createLazyPass(loadMod, 'MailToolCell')
export const ConnectorTail = createLazyGate(loadMod, 'ConnectorTail', ({ ctx }) => ctx.use.roster(v => probeConnector(v, ctx.sessionId)))
export const MailTail = createLazyGate(loadMod, 'MailTail', ({ ctx }) => ctx.use.roster(v => probeMail(v, ctx.sessionId)))
