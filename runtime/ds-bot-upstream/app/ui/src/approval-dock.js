import { createElement as h } from 'react'
import { alwaysAllowScopeLabel, cleanApprovalReason, resolveApprovalReason } from '../../../ds-bot/src/client/approval-helpers.js'
import { matchApprovalShortcut, ToolApprovalCard } from '../../../ds-bot/src/client/approval-card.js'

export { alwaysAllowScopeLabel, cleanApprovalReason, matchApprovalShortcut, resolveApprovalReason }

const EMPTY_APPROVALS = []

/**
 * Selects pending foreground DM or Classic Agent tool approvals (excludes group &
 * background-task approvals, which `HeaderPill` already owns via `ApprovalIslandPod` / `TaskIslandPod`).
 */
export function foregroundApprovalsOf(approvals, botId, sessionId = null, subagentSessionId = null) {
  if (!Array.isArray(approvals) || approvals.length === 0) return EMPTY_APPROVALS
  if (botId) {
    return approvals.filter(entry => entry
      && entry.botId === botId
      && !entry.taskId
      && !entry.roomId
      && entry.answerable !== false)
  }
  if (sessionId || subagentSessionId) {
    return approvals.filter(entry => entry
      && (
        (sessionId && (entry.sessionId === sessionId || entry.ownerSessionId === sessionId))
        || (subagentSessionId && (entry.sessionId === subagentSessionId || entry.ownerSessionId === subagentSessionId))
      )
      && !entry.botId
      && !entry.taskId
      && !entry.roomId
      && entry.answerable !== false)
  }
  return EMPTY_APPROVALS
}

/**
 * Foreground DM tool approval dock above the composer: the same approval card the
 * island, Inbox and task deck draw, raised, with the Enter / Esc shortcuts.
 */
export function ApprovalDock({ botId, sessionId, subagentSessionId = null, useWork, actions, readOnly = false }) {
  const approvals = useWork?.(work => work?.approvals) ?? EMPTY_APPROVALS
  const pending = foregroundApprovalsOf(approvals, botId, sessionId, subagentSessionId)
  if (pending.length === 0) return null
  return h('div', { className: 'dsb-approval-dock', 'data-approval-dock': '' },
    pending.map(entry => h(ToolApprovalCard, {
      key: entry.id,
      approval: entry,
      actions,
      readOnly,
      raised: true,
    })))
}
