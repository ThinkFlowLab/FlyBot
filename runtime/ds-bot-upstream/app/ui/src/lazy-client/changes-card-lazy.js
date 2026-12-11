// Desktop-only lazy wrapper for changes-card.js.
import { createCompactLazy } from './compact-lazy.js'

export const ChangesCard = createCompactLazy({
  name: 'changes-card',
  load: () => import('../../../../ds-bot/src/client/changes-card.js'),
  chunkPattern: /\/changes-card(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  pick: m => m.ChangesCard,
  shouldRender: props => props?.changes !== null
    && typeof props?.changes === 'object'
    && Array.isArray(props.changes.files)
    && props.changes.files.length > 0,
})
