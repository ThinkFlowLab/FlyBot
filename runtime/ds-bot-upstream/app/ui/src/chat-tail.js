// Desktop conversation-tail adapter.
//
// Assembles all Desktop request kinds via `defineRequestKinds` and renders `RequestTail`
// directly inside `[data-bt-flow]` (no portal needed on Desktop).
import { createElement as h, memo } from 'react'
import { BtwTail } from '../../../ds-bot/src/client/btw.js'
import { AppAccessTail, ComputerHandoffTail } from '../../../ds-bot/src/client/computer.js'
import { ConnectorTail, MailTail } from '../../../ds-bot/src/client/connectors.js'
import { HandoffTail } from '../../../ds-bot/src/client/handoff-card.js'
import { LearningTail } from '../../../ds-bot/src/client/learning-card.js'
import { ModelChoiceTail } from '../../../ds-bot/src/client/model-menu.js'
import { QuestionTail } from '../../../ds-bot/src/client/questions.js'
import { TAIL_ORDER, defineRequestKinds, makeTailContext } from '../../../ds-bot/src/client/request-registry.js'
import { SecretTail } from '../../../ds-bot/src/client/secret-card.js'
import { SessionRecoveryTail } from '../../../ds-bot/src/client/session-recovery-card.js'
import { RequestTail } from '../../../ds-bot/src/client/transcript-tail.js'
import { ViewTail } from '../../../ds-bot/src/client/widget-cell.js'
import { ApprovalTail } from './approval-tail.js'
import { ClassicPlanReviewTail, ClassicQuestionTail } from './classic-questions.js'

const entry = (kind, order, scope, Comp) => ({ kind, order, scope, render: ctx => h(Comp, { ctx }) })

export const DESKTOP_REQUEST_KINDS = defineRequestKinds([
  entry('session-recovery', TAIL_ORDER.SESSION_RECOVERY, 'any', SessionRecoveryTail),
  entry('model-choice', TAIL_ORDER.MODEL_CHOICE, 'any', ModelChoiceTail),
  entry('ask_user', TAIL_ORDER.ASK_USER, 'any', QuestionTail),
  entry('show_view', TAIL_ORDER.SHOW_VIEW, 'dm', ViewTail),
  entry('request_secret', TAIL_ORDER.REQUEST_SECRET, 'dm', SecretTail),
  entry('request_connector', TAIL_ORDER.REQUEST_CONNECTOR, 'dm', ConnectorTail),
  entry('mail_send', TAIL_ORDER.MAIL_SEND, 'dm', MailTail),
  entry('browser_handoff', TAIL_ORDER.BROWSER_HANDOFF, 'dm', HandoffTail),
  entry('computer_handoff', TAIL_ORDER.COMPUTER_HANDOFF, 'dm', ComputerHandoffTail),
  entry('app-access', TAIL_ORDER.APP_ACCESS, 'dm', AppAccessTail),
  entry('approval', TAIL_ORDER.APPROVAL, 'dm', ApprovalTail),
  entry('classic-plan', TAIL_ORDER.CLASSIC_PLAN, 'dm', ClassicPlanReviewTail),
  entry('classic-question', TAIL_ORDER.CLASSIC_QUESTION, 'dm', ClassicQuestionTail),
  entry('btw', TAIL_ORDER.BTW, 'dm', BtwTail),
  entry('learning', TAIL_ORDER.LEARNING, 'dm', LearningTail),
])

export const SUBAGENT_REQUEST_KINDS = defineRequestKinds([
  entry('approval', TAIL_ORDER.APPROVAL, 'dm', ApprovalTail),
])

export const ChatTail = memo(function ChatTail({
  sessionId,
  botId,
  subagentSessionId = null,
  isRoom = false,
  isClassic = false,
  readOnly = false,
  viewingSubagent = false,
  actions,
  hooks,
}) {
  if (viewingSubagent && (!isClassic || isRoom)) return null
  const ctx = makeTailContext({
    sessionId,
    botId,
    subagentSessionId: viewingSubagent ? subagentSessionId : null,
    isRoom,
    isClassic,
    readOnly,
    actions,
    hooks,
  })
  return h(RequestTail, { ctx, entries: viewingSubagent ? SUBAGENT_REQUEST_KINDS : DESKTOP_REQUEST_KINDS })
})
