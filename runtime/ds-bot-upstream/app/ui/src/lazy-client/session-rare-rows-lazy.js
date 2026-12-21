// Desktop-only lazy wrappers for rarely-rendered transcript rows split out of session-chat.js.
import { createChunkLoader, createLazyPass } from '../retryable-lazy.js'

const loadRareRows = createChunkLoader(
  () => import('../session-rare-rows.js'),
  'session-rare-rows',
)

export const CompactionRow = createLazyPass(loadRareRows, 'CompactionRow')
export const SessionEventRow = createLazyPass(loadRareRows, 'SessionEventRow')
export const SessionEventGroupRow = createLazyPass(loadRareRows, 'SessionEventGroupRow')
export const TurnTriggerRow = createLazyPass(loadRareRows, 'TurnTriggerRow')
export const ContextInjectionRow = createLazyPass(loadRareRows, 'ContextInjectionRow')
export const TurnStatusRow = createLazyPass(loadRareRows, 'TurnStatusRow')
export const ModelRetryRow = createLazyPass(loadRareRows, 'ModelRetryRow')
export const TurnErrorRow = createLazyPass(loadRareRows, 'TurnErrorRow')
export const DeliverablesRow = createLazyPass(loadRareRows, 'DeliverablesRow')
export const SessionChangesRow = createLazyPass(loadRareRows, 'SessionChangesRow')
export const TurnProcessBar = createLazyPass(loadRareRows, 'TurnProcessBar')
