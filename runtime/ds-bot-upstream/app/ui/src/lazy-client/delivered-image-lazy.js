// Desktop-only lazy wrapper for delivered-image.js.
import { createCompactLazy } from './compact-lazy.js'

export const DeliveredImage = createCompactLazy({
  name: 'delivered-image',
  load: () => import('../delivered-image.js'),
  chunkPattern: /\/delivered-image(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  pick: m => m.DeliveredImage,
  getFallback: props => props?.card ?? null,
})
