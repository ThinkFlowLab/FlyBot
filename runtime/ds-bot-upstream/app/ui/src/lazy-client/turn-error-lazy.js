// Desktop-only lazy wrapper for ds-bot/src/client/turn-error.js: keeps lightweight pure
// helpers (`retryShown`, `failureFacts`, `failureText`) synchronous while deferring
// `FailureCell` UI into an on-demand chunk isolated inside a compact error boundary.
import { isAuthLikeFailure, knownFailure } from '../../../../ds-bot/src/client/diagnostics.js'
import { t } from '../../../../ds-bot/src/client/i18n.js'
import { createCompactLazy } from './compact-lazy.js'

const SIGNED_OUT = new Set(['ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_TOKEN_INVALID'])
const KEY_CODES = new Set(['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH'])
const CREDENTIAL_CODES = new Set([...KEY_CODES, ...SIGNED_OUT])
const INPUT_CONTENT_BLOCKED = 'INPUT_CONTENT_BLOCKED'

export const retryShown = (code, blocked) => (
  code !== INPUT_CONTENT_BLOCKED && (!CREDENTIAL_CODES.has(code) || blocked === undefined)
)

export function blockedForFailure(bot, code, sessionId) {
  const blocked = bot?.blocked
  return blocked != null && blocked.code === code && (blocked.sessionId === undefined || blocked.sessionId === sessionId)
    ? blocked : undefined
}

export function retryShownForFailure(bot, code, sessionId) {
  const blocked = CREDENTIAL_CODES.has(code) && bot?.blocked?.code === code ? bot.blocked : blockedForFailure(bot, code, sessionId)
  return retryShown(code, blocked)
}

export function failureFacts(data, blocked) {
  const facts = []
  if (data.code) facts.push(['Code', t('Code'), data.code])
  const status = data.status ?? blocked?.status
  if (status !== undefined) facts.push(['HTTP status', t('HTTP status'), String(status)])
  const requestId = data.requestId ?? blocked?.requestId
  if (requestId) facts.push(['Request ID', t('Request ID'), requestId])
  if (!isAuthLikeFailure(data.code, status) && data.message) facts.push(['Message', t('Provider message'), data.message])
  return facts
}

export function failureText(code) {
  return knownFailure(code) ?? t('This turn failed.')
}

export const FailureCell = createCompactLazy({
  name: 'turn-error',
  load: () => import('../../../../ds-bot/src/client/turn-error.js'),
  chunkPattern: /\/turn-error(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  pick: m => m.FailureCell,
})
