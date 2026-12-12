// Failed-send recovery cards projected into the conversation tail (`IntoTranscript`)
// when a message fails to send while the user is already typing the next message.
// Never overwrites the user's active draft; lets them Retry, Restore to input, or Dismiss.
// State and reload-guard registration live in `ds-bot/src/client/team-core/drafts.js`.
import { createElement as h } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { DELIVERY_PHASE } from '../../../ds-bot/src/client/rpc-error.js'
import { DeepView, DeepViewActions, IntoTranscript } from '../../../ds-bot/src/client/ui/deep-view.js'
import {
  beginFailedSendRetry,
  clearFailedSends,
  createSendRequestId,
  deleteFailedSend,
  endFailedSendRetry,
  finishInFlightSend,
  flushFailedSends,
  getFailedSends,
  hasPendingFailedAttachments,
  hasUnpersistedFailedSends,
  heldFailedUrls,
  hydrateFailedSends,
  inFlightUrls,
  isFailedSendRetrying,
  isSendConfirmed,
  notifyFailedSends,
  pendingFailedByChat,
  persistFailedSends,
  pruneFailedSends,
  reconcileFailedSends,
  recordConfirmedSend,
  registerDraftConfirmReconciler,
  retireFailedSendsByRequestId,
  retryingFailedIds,
  revokeUrl,
  setFailedSendsForChat,
  subscribeFailedSends,
  trackFailedUrls,
  trackInFlightSend,
  trackInFlightUrls,
  upsertFailedSend,
} from '../../../ds-bot/src/client/team-core/drafts.js'
export {
  beginFailedSendRetry,
  clearFailedSends,
  createSendRequestId,
  deleteFailedSend,
  endFailedSendRetry,
  finishInFlightSend,
  flushFailedSends,
  getFailedSends,
  hasPendingFailedAttachments,
  hasUnpersistedFailedSends,
  heldFailedUrls,
  hydrateFailedSends,
  inFlightUrls,
  isFailedSendRetrying,
  isSendConfirmed,
  notifyFailedSends,
  pendingFailedByChat,
  persistFailedSends,
  pruneFailedSends,
  reconcileFailedSends,
  recordConfirmedSend,
  registerDraftConfirmReconciler,
  retireFailedSendsByRequestId,
  retryingFailedIds,
  revokeUrl,
  setFailedSendsForChat,
  subscribeFailedSends,
  trackFailedUrls,
  trackInFlightSend,
  trackInFlightUrls,
  upsertFailedSend,
}

function missingAttachmentCountOf(entry) {
  if ((entry?.items?.length ?? 0) > 0) return 0
  return Number.isInteger(entry?.missingAttachments) && entry.missingAttachments > 0 ? entry.missingAttachments : 0
}

function previewText(entry) {
  const flat = String(entry?.text ?? '').replace(/\s+/g, ' ').trim()
  if (flat !== '') return flat.length > 96 ? `${flat.slice(0, 95)}…` : flat
  const count = (entry?.items?.length ?? 0) || missingAttachmentCountOf(entry)
  if (count === 1) return t('1 attachment')
  if (count > 1) return t('{n} attachments', { n: count })
  return t('Message could not be sent')
}

function statusNoteOf(entry, reconnecting) {
  const missingAtt = missingAttachmentCountOf(entry)
  if (missingAtt > 0) {
    const attNote = t('Attachments are unavailable here — restore to re-attach before sending')
    if (entry?.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN) {
      return `${t('Delivery unconfirmed — check before retrying')} · ${attNote}`
    }
    return attNote
  }
  if (reconnecting) return t('Reconnecting…')
  if (entry?.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN) return t('Delivery unconfirmed — check before retrying')
  return null
}

export function FailedSendBar({ items, disabled = false, reconnecting = false, retryingId = null, onRetry, onRestore, onDismiss }) {
  if (!Array.isArray(items) || items.length === 0) return null
  return h(IntoTranscript, { blank: true },
    h('div', { className: 'bt-tail dsb-failed-list', 'data-failed-sends': '', role: 'region', 'aria-label': t('Failed to send') },
      items.map((entry) => {
        const busy = retryingId === entry.id || isFailedSendRetrying(entry)
        const missingAtt = missingAttachmentCountOf(entry)
        const attCount = (entry.items?.length ?? 0) || missingAtt
        const hasText = String(entry.text ?? '').trim() !== ''
        const note = statusNoteOf(entry, reconnecting)
        return h('div', { key: entry.id, className: 'bt-q-inline' },
          h(DeepView, {
            role: 'alert',
            className: 'dsb-failed-card',
            dotTone: 'danger',
            busy,
            dataAttrs: {
              'data-phase': entry.phase || undefined,
              'data-missing-attachments': missingAtt > 0 ? String(missingAtt) : undefined,
              'data-reconnecting': reconnecting || undefined,
            },
            title: h('span', { className: 'dsb-failed-preview', title: entry.text || undefined }, previewText(entry)),
            detail: entry.error || null,
            headMeta: note ? h('div', { className: 'dsb-failed-meta' }, note) : null,
            badge: hasText && attCount > 0
              ? h('span', { className: 'bt-q-badge' }, attCount === 1 ? t('1 attachment') : t('{n} attachments', { n: attCount }))
              : null,
            onDismiss: () => { if (!busy) onDismiss?.(entry) },
            dismissDisabled: busy,
            dismissLabel: t('Dismiss failed message'),
            dismissTitle: t('Dismiss'),
            footer: h(DeepViewActions, {
              actions: [
                {
                  key: 'restore',
                  label: t('Restore to input'),
                  ariaLabel: t('Restore failed message to input'),
                  variant: 'secondary',
                  disabled: disabled || busy,
                  onClick: () => onRestore?.(entry),
                },
                {
                  key: 'retry',
                  label: busy ? t('Retrying…') : t('Retry'),
                  ariaLabel: t('Retry send'),
                  variant: 'primary',
                  busy,
                  disabled: disabled || busy || missingAtt > 0,
                  onClick: () => { if (missingAtt === 0) onRetry?.(entry) },
                },
              ],
            }),
          }))
      })))
}
