// Desktop-only lazy wrapper for member-status.js (~23 KB + approval-helpers/zh-tw).
// Keeps pure `roomApprovals` and `memberWorkCount` synchronous while loading
// `ApprovalIslandPod` and `MemberWorkIslandPod` only when active work or approvals exist.
import { createElement as h, Suspense } from 'react'
import { memberWorkCount, roomApprovals } from '../../../../ds-bot/src/client/member-model.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

export { memberWorkCount, roomApprovals }

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/member-status.js'),
  /\/member-status(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyApprovalIslandPod = createRetryableLazy(loadMod, m => m.ApprovalIslandPod)
const LazyMemberWorkIslandPod = createRetryableLazy(loadMod, m => m.MemberWorkIslandPod)

export function ApprovalIslandPod(props) {
  return h(Suspense, { fallback: null }, h(LazyApprovalIslandPod, props))
}

export function MemberWorkIslandPod(props) {
  return h(Suspense, { fallback: null }, h(LazyMemberWorkIslandPod, props))
}
