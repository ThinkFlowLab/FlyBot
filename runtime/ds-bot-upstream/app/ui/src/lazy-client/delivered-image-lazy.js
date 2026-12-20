// Desktop-only lazy wrapper for delivered-image.js.
import { createElement as h } from 'react'
import { t } from '../../../../ds-bot/src/client/i18n.js'
import { createCompactLazy } from './compact-lazy.js'

const DELIVERED_IMAGE_RE = /\/delivered-image(?:-[^/?#]+)?\.js(?:$|[?#])/i

export const DeliveredImage = createCompactLazy({
  name: 'delivered-image',
  load: () => import('../delivered-image.js'),
  chunkPattern: DELIVERED_IMAGE_RE,
  pick: m => m.DeliveredImage,
  getFallback: props => props?.card ?? null,
})

const loadDeliveredImage = () => import('../delivered-image.js')

export const UserImageThumb = createCompactLazy({
  name: 'user-image-thumb',
  load: loadDeliveredImage,
  chunkPattern: DELIVERED_IMAGE_RE,
  pick: m => m.UserImageThumb,
  getFallback: (props) => {
    const name = props?.attachment?.name || t('Image')
    return h('span', { className: 'bt-ufile', title: name },
      h('span', { className: 'bt-ufile-text' }, h('span', { className: 'bt-ufile-name' }, name)))
  },
})

export const AssistantImages = createCompactLazy({
  name: 'assistant-images',
  load: loadDeliveredImage,
  chunkPattern: DELIVERED_IMAGE_RE,
  pick: m => m.AssistantImages,
})
