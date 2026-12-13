// DSH plugin conversation-tail adapter.
//
// Assembles all DSH-visible request kinds via `defineRequestKinds` and renders them
// inside `IntoTranscript` (unmount-free persistent DOM portal host into `[data-bt-flow]`),
// so `conversation.input.dock` shrinks to 2 entries (`bot-tail`, `queue`)
// and `conversation.composer` never mounts business UI above the composer.
import { createElement as h } from 'react'
import { ToolApprovalCard } from './approval-card.js'
import {
  interactionApprovalOf,
  interactionQuestionOf,
  isApprovalDrawnInSession,
} from './approval-match.js'
import { BtwTail } from './btw.js'
import { AppAccessTail, ComputerHandoffTail } from './computer.js'
import { ConnectorTail, MailTail } from './connectors.js'
import { HandoffTail } from './handoff-card.js'
import { LearningTail } from './learning-card.js'
import { ModelChoiceTail } from './model-menu.js'
import { blockingQuestionId } from './question-draft.js'
import { QuestionCard, QuestionTail } from './questions.js'
import {
  TAIL_ORDER,
  defineRequestKinds,
  makeTailContext,
} from './request-registry.js'
import { SecretTail } from './secret-card.js'
import { IntoTranscript, RequestTail } from './transcript-tail.js'
import { ViewTail } from './widget-cell.js'

/**
 * Renders DSH's blocking `pendingInteraction` (question or tool approval) directly in
 * the conversation tail, reading from `useSessionStatus` with `ctx.use.cards` available
 * so inline-drawn approvals never double-render (and fail open when `callId` is absent).
 */
export function InteractionTail({ ctx }) {
  const raw = ctx.use.sessionStatus(map => map?.get?.(ctx.sessionId)?.pendingInteraction)
    ?? ctx.pendingInteraction
  const apv = interactionApprovalOf(raw)
  const drawn = ctx.use.cards(state => (apv ? isApprovalDrawnInSession(state, ctx.sessionId, apv) : false))
  const botName = ctx.use.roster(r => (ctx.botId ? (r?.byId?.[ctx.botId]?.name ?? r?.byId?.[ctx.sessionId]?.name ?? '') : ''))
  const question = interactionQuestionOf(raw)
  if (question) {
    return h(QuestionCard, {
      key: raw?.key ?? blockingQuestionId(question),
      sessionId: ctx.sessionId,
      matched: question,
      actions: ctx.actions,
    })
  }
  if (apv && !drawn) {
    return h('div', { className: 'bt-q-inline' },
      h(ToolApprovalCard, {
        key: apv.key,
        approval: apv.approval,
        botName,
        onAnswer: apv.answer ?? undefined,
        actions: ctx.actions,
        readOnly: ctx.readOnly,
        shortcuts: true,
      }))
  }
  return null
}

export const PLUGIN_REQUEST_KINDS = defineRequestKinds([
  {
    kind: 'model-choice',
    order: TAIL_ORDER.MODEL_CHOICE,
    scope: 'any',
    render: ctx => h(ModelChoiceTail, { ctx }),
  },
  {
    kind: 'interaction',
    order: TAIL_ORDER.INTERACTION,
    scope: 'any',
    render: ctx => h(InteractionTail, { ctx }),
  },
  {
    kind: 'ask_user',
    order: TAIL_ORDER.ASK_USER,
    scope: 'any',
    render: ctx => h(QuestionTail, { ctx }),
  },
  {
    kind: 'show_view',
    order: TAIL_ORDER.SHOW_VIEW,
    scope: 'dm',
    render: ctx => h(ViewTail, { ctx }),
  },
  {
    kind: 'request_secret',
    order: TAIL_ORDER.REQUEST_SECRET,
    scope: 'dm',
    render: ctx => h(SecretTail, { ctx }),
  },
  {
    kind: 'request_connector',
    order: TAIL_ORDER.REQUEST_CONNECTOR,
    scope: 'dm',
    render: ctx => h(ConnectorTail, { ctx }),
  },
  {
    kind: 'mail_send',
    order: TAIL_ORDER.MAIL_SEND,
    scope: 'dm',
    render: ctx => h(MailTail, { ctx }),
  },
  {
    kind: 'browser_handoff',
    order: TAIL_ORDER.BROWSER_HANDOFF,
    scope: 'dm',
    render: ctx => h(HandoffTail, { ctx }),
  },
  {
    kind: 'computer_handoff',
    order: TAIL_ORDER.COMPUTER_HANDOFF,
    scope: 'dm',
    render: ctx => h(ComputerHandoffTail, { ctx }),
  },
  {
    kind: 'app-access',
    order: TAIL_ORDER.APP_ACCESS,
    scope: 'dm',
    render: ctx => h(AppAccessTail, { ctx }),
  },
  {
    kind: 'btw',
    order: TAIL_ORDER.BTW,
    scope: 'dm',
    render: ctx => h(BtwTail, { ctx }),
  },
  {
    kind: 'learning',
    order: TAIL_ORDER.LEARNING,
    scope: 'dm',
    render: ctx => h(LearningTail, { ctx }),
  },
])

const DSH_COLUMN_SELECTORS = Object.freeze({
  center: '[data-bt-center], [data-conversation-content], [class*="_centerCol"], .dshDesktopConversationSurface',
  flow: '[data-bt-flow], [data-chat-flow]',
  seat: '[data-composer-seat]',
})

export function PluginTail({
  sessionId,
  actions,
  useRoster,
  useCards,
  useHeldCards,
  useComputer,
  useBrowserHolds,
  useBrowserTabs,
  useBrowserPages,
  useWork,
  useUi,
  useSessionStatus,
  useSessions,
  pendingInteraction = null,
}) {
  const isRoom = useRoster?.(value => value.roomsById?.[sessionId] !== undefined) === true
  const readOnly = useRoster?.(value => Boolean(value.readOnly)) === true
  const botId = useRoster?.(value => value.byId?.[sessionId]?.id)
  const ctx = makeTailContext({
    sessionId,
    botId,
    isRoom,
    readOnly,
    actions,
    pendingInteraction,
    hooks: {
      useRoster,
      useCards,
      useHeldCards,
      useComputer,
      useBrowserHolds,
      useBrowserTabs,
      useBrowserPages,
      useWork,
      useUi,
      useSessionStatus,
      useSessions,
    },
  })
  return h(IntoTranscript, { key: sessionId, blank: true, selectors: DSH_COLUMN_SELECTORS },
    h(RequestTail, { ctx, entries: PLUGIN_REQUEST_KINDS }))
}
