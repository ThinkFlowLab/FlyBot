// Foreground DM & Classic Agent tool-approval tail card.
// Replaces the legacy composer-adjacent `approval-dock.js`: approvals now live in
// the conversation transcript tail via `ChatTail` / `RequestTail`, with `callId`
// deduplication against any inline approval card.
import { createElement as h } from 'react'
import { alwaysAllowScopeLabel, cleanApprovalReason, resolveApprovalReason } from '../../../ds-bot/src/client/approval-helpers.js'
import { InlineToolApprovals, matchApprovalShortcut, ToolApprovalCard } from '../../../ds-bot/src/client/approval-card.js'
import { foregroundApprovalsOf, isApprovalDrawnInAny } from '../../../ds-bot/src/client/approval-match.js'

export { alwaysAllowScopeLabel, cleanApprovalReason, foregroundApprovalsOf, InlineToolApprovals, matchApprovalShortcut, resolveApprovalReason }

const EMPTY_APPROVALS = Object.freeze([])
const EMPTY_BUCKET = Object.freeze({})

/**
 * Renders pending foreground DM or Classic Agent tool approvals in the transcript tail,
 * skipping any approval already drawn inline in the active session (fail-open when
 * `callId` is missing).
 */
export function ApprovalTail({ ctx }) {
  const { botId, sessionId, subagentSessionId = null, actions, readOnly = false, use } = ctx
  const targetSessionId = subagentSessionId ?? sessionId
  const approvals = use.work(work => work?.approvals) ?? EMPTY_APPROVALS
  const botName = use.roster(r => (botId ? (r?.byId?.[botId]?.name ?? r?.byId?.[sessionId]?.name ?? '') : ''))
  const targetCards = use.cards(state => state?.[targetSessionId] ?? EMPTY_BUCKET)
  const parentCards = use.cards(state => (subagentSessionId && sessionId && sessionId !== subagentSessionId ? (state?.[sessionId] ?? EMPTY_BUCKET) : EMPTY_BUCKET))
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
  const pending = foregroundApprovalsOf(approvals, botId, sessionId, subagentSessionId)
    .filter(entry => sessionIds.length === 0 || !isApprovalDrawnInAny(cardsForSessions, sessionIds, entry))
  if (pending.length === 0) return null
  return pending.map(entry => h('div', { key: entry.id, className: 'bt-q-inline' },
    h(ToolApprovalCard, {
      approval: entry,
      botName,
      actions,
      readOnly,
      shortcuts: true,
    })))
}
