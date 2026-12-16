// Single canonical classification of non-waking / context-only messages shared
// across delivery, parts, and local-agent adapters.
import { SOURCE_KIND } from './constants.js'
import { GROUP_MEMORY_SOURCE, MEMORY_RECALL_SOURCE, MEMORY_UPDATE_SOURCE, OWN_MEMORY_SOURCE } from './memory-copy.js'
import { imPlatform, viaIsIm, viaOf } from '../shared/im-platforms.js'

export const CLOCK_SOURCE_KINDS = new Set([
  'runtime-context',
  'time-context',
  'ds-bot-time-context',
])

export const FORWARDED_UNKNOWN_SOURCE_KIND = 'ds-bot-forwarded'
export const IM_CHANNEL_SOURCE_KIND = 'ds-bot-im-channel'

// The privacy-safe label of the IM platform a user message arrived on. `viaOf`
// parses only the platform segment of im:<platform>:<id>; transport ids, chat keys,
// sender ids and credentials never enter this label.
export const imChannelNameOfSource = (source) => {
  const via = viaOf(source)
  return viaIsIm(via) ? imPlatform(via).name : undefined
}

export const CONTEXT_ONLY_SOURCE_KINDS = new Set([
  'working-directory',
  'runtime-context',
  'time-context',
  'ds-bot-time-context',
  'agent-instructions',
  'bot-memory',
  'skill-catalog',
  'compact-checkpoint',
  'snapshot',
  FORWARDED_UNKNOWN_SOURCE_KIND,
  IM_CHANNEL_SOURCE_KIND,
  OWN_MEMORY_SOURCE,
  GROUP_MEMORY_SOURCE,
  MEMORY_UPDATE_SOURCE,
  MEMORY_RECALL_SOURCE,
])

export const CONTEXT_ONLY_SOURCE_FORMS = new Set([
  'snapshot',
  'instructions',
  'catalog',
])

export const isSilentBotSource = source => source?.kind === SOURCE_KIND
  && (source?.silent === true || ['note', 'cancelled', 'stopped', 'update'].includes(source?.role))

export const isClockSource = source => CLOCK_SOURCE_KINDS.has(source?.kind)

// Snapshot-style context replaces earlier snapshots of the same kind (latest wins).
// Incremental memory updates and per-query auto-recall carry `form: 'snapshot'` in
// DSH metadata so they stay non-waking, but each carries distinct delta/recalled
// entries that must be preserved in order rather than overwritten by a later one.
const INCREMENTAL_CONTEXT_KINDS = new Set([
  MEMORY_UPDATE_SOURCE,
  MEMORY_RECALL_SOURCE,
  IM_CHANNEL_SOURCE_KIND,
])

export const isSnapshotContextSource = source => !INCREMENTAL_CONTEXT_KINDS.has(source?.kind) && (
  source?.form === 'snapshot'
  || CLOCK_SOURCE_KINDS.has(source?.kind)
  || source?.kind === OWN_MEMORY_SOURCE
  || source?.kind === GROUP_MEMORY_SOURCE
)

export const isContextOnlySource = source => CONTEXT_ONLY_SOURCE_FORMS.has(source?.form)
  || CONTEXT_ONLY_SOURCE_KINDS.has(source?.kind)
  || isSilentBotSource(source)

export const isContextOnlyMessage = message => message?.role === 'user' && isContextOnlySource(message.source)
