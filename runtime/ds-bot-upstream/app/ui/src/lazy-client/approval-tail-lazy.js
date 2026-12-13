import { createElement as h, Suspense } from 'react'
import { foregroundApprovalsOf, isApprovalDrawnInAny } from '../../../../ds-bot/src/client/approval-match.js'
import { createChunkLoader, createLazyGate, createRetryableLazy } from '../retryable-lazy.js'

const EMPTY_BUCKET = Object.freeze({})

const loadMod = createChunkLoader(
  () => import('../approval-tail.js'),
  /\/approval-tail(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

export const ApprovalTail = createLazyGate(
  loadMod,
  'ApprovalTail',
  ({ ctx }) => {
    const { botId, sessionId, subagentSessionId = null, use } = ctx
    const targetSessionId = subagentSessionId ?? sessionId
    const candidateKey = use.work((work) => {
      const list = foregroundApprovalsOf(work?.approvals, botId, sessionId, subagentSessionId)
      if (list.length === 0) return ''
      return JSON.stringify(list.map(entry => ({
        id: entry.id,
        callId: entry.callId ?? entry.toolCallId ?? '',
        sessionId: entry.sessionId ?? '',
      })))
    })
    const targetCards = use.cards(state => state?.[targetSessionId] ?? EMPTY_BUCKET)
    const parentCards = use.cards(state => (subagentSessionId && sessionId && sessionId !== subagentSessionId ? (state?.[sessionId] ?? EMPTY_BUCKET) : EMPTY_BUCKET))
    if (!candidateKey) return false
    const cardsForSessions = {}
    const sessionIds = []
    if (targetSessionId && targetCards !== EMPTY_BUCKET) {
      cardsForSessions[targetSessionId] = targetCards
      sessionIds.push(targetSessionId)
    }
    if (subagentSessionId && sessionId && sessionId !== subagentSessionId && parentCards !== EMPTY_BUCKET) {
      cardsForSessions[sessionId] = parentCards
      sessionIds.push(sessionId)
    }
    const candidates = JSON.parse(candidateKey)
    if (sessionIds.length === 0) return candidates.length > 0
    return candidates.some(entry => !isApprovalDrawnInAny(cardsForSessions, sessionIds, entry))
  },
)

const LazyInlineToolApprovals = createRetryableLazy(loadMod, m => m.InlineToolApprovals)

export function InlineToolApprovals(props) {
  if (!Array.isArray(props.approvals) || props.approvals.length === 0) return null
  return h(Suspense, { fallback: null }, h(LazyInlineToolApprovals, props))
}
