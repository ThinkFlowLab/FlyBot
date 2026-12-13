// Desktop-only lazy wrapper for paste-card.js.
import { createCompactLazy } from './compact-lazy.js'

export const PASTE_LIMIT = 1500
export const foldPastedText = text => (typeof text === 'string' && text.length > PASTE_LIMIT ? text : null)
export const pastedName = text => `Pasted text (${text.length} characters).txt`

export const PasteCard = createCompactLazy({
  name: 'paste-card',
  load: () => import('../../../../ds-bot/src/client/paste-card.js'),
  chunkPattern: /\/paste-card(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  pick: m => m.PasteCard,
})
