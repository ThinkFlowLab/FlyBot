// Generic conversation-tail renderer (`RequestTail`) and persistent unmount-free
// DOM portal host (`IntoTranscript`).
//
// Architectural boundaries:
//   - `RequestTail` is purely data-driven (`entries` supplied by plugin-tail / chat-tail)
//     and imports ZERO business card components or `deep-view*`.
//   - `IntoTranscript` creates one lifetime-stable detached `<div class="bt-tail-host">`
//     (`display: contents`) so moving from an empty conversation (before `[data-composer-seat]`)
//     into `[data-bt-flow]` NEVER changes the `createPortal` target and NEVER unmounts React
//     state, textarea drafts, selection, or multi-step question progress.
//   - Never falls back to global `document.querySelector` (strictly scoped to this column).
import { createElement as h } from 'react'
import { wrapCellBoundary } from './error-boundary.js'
import { visibleKinds } from './request-registry.js'
export { IntoTranscript } from './ui/deep-view-row.js'

function KindSlot({ entry, ctx }) {
  return entry.render(ctx) ?? null
}

/**
 * Renders every scope-matching request kind for the current conversation, isolating
 * each kind inside its own `CellErrorBoundary`.
 */
export function RequestTail({ ctx, entries, className = '' }) {
  const kinds = visibleKinds(entries, ctx)
  if (kinds.length === 0) return null
  return h('div', {
    className: className ? `bt-tail ${className}` : 'bt-tail',
    'data-bt-tail': '',
  },
  kinds.map(entry => wrapCellBoundary(
    h(KindSlot, { entry, ctx }),
    {
      key: entry.kind,
      name: entry.kind,
      resetKey: `${ctx?.sessionId ?? ''}:${entry.kind}`,
      actions: ctx?.actions,
    },
  )))
}
