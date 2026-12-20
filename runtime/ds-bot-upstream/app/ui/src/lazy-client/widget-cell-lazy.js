import { probeView } from '../../../../ds-bot/src/client/request-registry.js'
import { createChunkLoader, createLazyGate, createLazyPass } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  async () => {
    const [mod, impl] = await Promise.all([
      import('../../../../ds-bot/src/client/widget-cell.js'),
      import('./deep-view-fence-impl.js'),
    ])
    impl.ensureDeepViewWorkspaceImageReader()
    return mod
  },
  'widget-cell',
)

export const WidgetCell = createLazyPass(loadMod, 'WidgetCell')
export const ClosedView = createLazyPass(loadMod, 'ClosedView')
export const TranscriptView = createLazyPass(loadMod, 'TranscriptView')
export const AnsweredReply = createLazyPass(loadMod, 'AnsweredReply')
export const ViewTail = createLazyGate(loadMod, 'ViewTail', ({ ctx }) => ctx.use.roster(v => probeView(v, ctx.sessionId)))
