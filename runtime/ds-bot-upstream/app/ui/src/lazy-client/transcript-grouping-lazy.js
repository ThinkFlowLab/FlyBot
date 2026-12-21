// Desktop-only lazy wrappers for ds-bot/src/client/transcript-grouping.js:
// keeps EventGroup, RelayEvent, MemoryEvent, and GroupReplies out of the eager cold-start bundle.
import { createCompactLazy } from './compact-lazy.js'

const loadGrouping = () => import('../../../../ds-bot/src/client/transcript-grouping.js')
const GROUPING_RE = /\/transcript-grouping(?:-[^/?#]+)?\.js(?:$|[?#])/i

export const EventGroup = createCompactLazy({
  name: 'event-group',
  load: loadGrouping,
  chunkPattern: GROUPING_RE,
  pick: m => m.EventGroup,
})

export const RelayEvent = createCompactLazy({
  name: 'relay-event',
  load: loadGrouping,
  chunkPattern: GROUPING_RE,
  pick: m => m.RelayEvent,
})

export const MemoryEvent = createCompactLazy({
  name: 'memory-event',
  load: loadGrouping,
  chunkPattern: GROUPING_RE,
  pick: m => m.MemoryEvent,
})

export const GroupReplies = createCompactLazy({
  name: 'group-replies',
  load: loadGrouping,
  chunkPattern: GROUPING_RE,
  pick: m => m.GroupReplies,
})
