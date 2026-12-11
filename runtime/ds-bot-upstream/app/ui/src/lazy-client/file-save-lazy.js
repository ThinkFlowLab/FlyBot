// Desktop-only lazy wrapper for file-save.js.
import { createCompactLazy } from './compact-lazy.js'

export const SaveFileAction = createCompactLazy({
  name: 'file-save',
  load: () => import('../../../../ds-bot/src/client/file-save.js'),
  chunkPattern: /\/file-save(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  pick: m => m.SaveFileAction,
  shouldRender: props => typeof props?.actionUrl === 'string' && props.actionUrl !== '',
})
