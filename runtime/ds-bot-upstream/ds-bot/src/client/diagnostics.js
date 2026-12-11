// What went wrong in this browser, for Settings → Feedback and the report it builds.
// Calls whose failures the interface swallows (polls, previews) still land here.
import { t, language } from './i18n.js'

const MAX = 30
// The same failure again within this window bumps a count instead of a new line.
const REPEAT_MS = 5 * 60 * 1000
const entries = []
// An API failure is noted where it happens; the menu or form that shows it must not add it again.
const noted = new WeakSet()
export const markNoted = (error) => {
  if (error !== null && typeof error === 'object') noted.add(error)
  return error
}

export function noteClientError(where, error) {
  if (error !== null && typeof error === 'object') {
    if (noted.has(error)) return
    noted.add(error)
  }
  const message = String(error?.message ?? error ?? 'error').slice(0, 300)
  const code = typeof error?.code === 'string' ? error.code : undefined
  const text = `${where}: ${message}`
  const now = Date.now()
  const last = entries.at(-1)
  if (last && last.text === text && now - last.time < REPEAT_MS) {
    last.time = now
    last.count = (last.count ?? 1) + 1
    return
  }
  entries.push({ time: now, level: 'error', text, ...(code ? { code } : {}) })
  if (entries.length > MAX) entries.splice(0, entries.length - MAX)
}

// A catch handler that keeps the failure without bothering the user.
export const quietly = where => error => noteClientError(where, error)

export const clearClientErrors = () => { entries.length = 0 }

export const clientErrors = () => entries.map(entry => (entry.count > 1 ? { ...entry, text: `${entry.text} (×${entry.count})` } : { ...entry }))

export function clientFacts() {
  return {
    surface: globalThis.dsBotApp ? 'DS Bot Desktop' : globalThis.dsBotPlugins ? 'DS Bot Web' : window.dshDesktop ? 'DSH Desktop' : 'DSH Web',
    language: language(),
    userAgent: navigator.userAgent,
  }
}

// Short words for the provider-neutral failure codes of DSH's LLM layer.
const FAILURES = {
  MISSING_CREDENTIAL: 'The model has no API key',
  INVALID_CREDENTIAL: 'The API key is not in the right format',
  AUTH: 'The API key was rejected',
  CONTENT_POLICY: 'The model service blocked the content',
  CONTENT_REFUSED: 'The model service refused the content',
  INPUT_CONTENT_BLOCKED: 'The model service blocked this input',
  QUOTA: 'The account is out of quota',
  ACCOUNT_QUOTA: 'The account is out of quota',
  ACCOUNT_SIGN_IN_REQUIRED: 'The DeepSeek account needs a sign-in',
  ACCOUNT_SIGNED_OUT: 'The DeepSeek account is signed out',
  ACCOUNT_TOKEN_INVALID: 'The DeepSeek account sign-in has expired',
  RATE_LIMIT: 'Too many requests to the model',
  CONTEXT_WINDOW_EXCEEDED: 'The conversation is too long for the model',
  REQUEST_TOO_LARGE: 'The request is too large for the model service',
  TOOL_HISTORY_INVALID: 'The conversation history has an incomplete tool call',
  LOCAL_AGENT_SESSION_LOST: 'The local agent session could not be resumed',
  LOCAL_AGENT_MISSING: 'The local agent is not available',
  LOCAL_AGENT_SIGNIN: 'The local agent needs a sign-in',
  LOCAL_AGENT_QUOTA: 'The local agent is out of quota',
  LOCAL_AGENT_BUSY: 'The local agent is busy right now',
  LOCAL_AGENT_EXIT: 'The local agent closed unexpectedly',
  LOCAL_AGENT_ERROR: 'The local agent failed',
  LOCAL_AGENT_MODEL: 'The local agent could not switch to that model',
  LOCAL_AGENT_MODE: 'The local agent could not switch permission mode',
  INVALID_REQUEST: 'The model service refused the request',
  BAD_REQUEST: 'The model service refused the request',
  SERVER: 'The model service failed',
  NO_ADAPTER: 'The model service this Bot is set to no longer exists',
  UNKNOWN_MODEL: 'This model is unavailable or not found',
  MODEL_UNSUPPORTED: 'This model is not supported by the provider',
  UNSUPPORTED_CONTENT: 'This model does not support part of the message',
  UNSUPPORTED_OPTION: 'This model does not support one of the request settings',
  UNSUPPORTED_REASONING_EFFORT: 'This model does not support the chosen thinking level',
  EMPTY_RESPONSE: 'The model returned an empty reply',
  STREAM_CLOSED: 'The connection closed before the model finished',
  INVALID_TOOL_ARGUMENTS: 'The model returned an unreadable reply',
  MALFORMED_RESPONSE: 'The model returned an unreadable reply',
  INVALID_REPLAY_STATE: 'The conversation history could not be replayed',
  INVALID_CONFIG: 'The model configuration is invalid',
  CLIENT_UPGRADE_REQUIRED: 'DS Bot needs to be updated to use this model service',
  TIMEOUT: 'The model took too long to answer',
  TRANSPORT: 'Could not reach the model service',
  INTERRUPTED: 'DeepSeek Harness stopped before this turn finished',
  MODEL_SWITCH_COMPACTION_FAILED: 'The conversation could not be compacted for the model switch',
  TURN_PAUSED_LOOP: 'Paused to prevent a repeating loop',
  TURN_PAUSED_SWITCH_LIMIT: 'Paused after repeated automatic part switches',
  COORDINATION: 'The team coordination service hit an error',
  SESSION: 'Its group conversation could not open',
  SESSION_RESET: 'Its group conversation could not open, so it starts a new one next time',
}

// Codes where surfacing the concise extracted provider reason materially explains
// why the request failed (AUTH is never included because providers may echo keys).
const DETAIL_BEARING_CODES = new Set([
  'INVALID_REQUEST',
  'BAD_REQUEST',
  'PI_AI_ERROR',
  'UNKNOWN',
  'SERVER',
  'UNSUPPORTED_CONTENT',
  'UNSUPPORTED_OPTION',
  'UNSUPPORTED_REASONING_EFFORT',
  'INVALID_CONFIG',
  'INVALID_REPLAY_STATE',
  'LOCAL_AGENT_ERROR',
  'LOCAL_AGENT_EXIT',
  'LOCAL_AGENT_MODEL',
  'LOCAL_AGENT_MODE',
  'COORDINATION',
  'SESSION',
  'SESSION_RESET',
])

const GENERIC_NOISE_MESSAGE = /^(?:(?:http\s*)?\d{3}(?:\s*[:\-–]\s*|\s+)?)?(?:bad request|invalid request|payload too large|request entity too large|content too large|internal server error|bad gateway|service unavailable|gateway timeout|forbidden|unauthorized|not found|too many requests|status code(?:\s*\(no body\))?|request failed|the model call failed|unknown error|error)\.?$/i
const PROVIDER_REASON_MAX = 180

const pickJsonReason = (value, depth = 0) => {
  if (depth > 4 || value === null || value === undefined) return ''
  if (typeof value === 'string') return value.trim()
  if (Array.isArray(value)) {
    for (const item of value) {
      const picked = pickJsonReason(item, depth + 1)
      if (picked !== '') return picked
    }
    return ''
  }
  if (typeof value !== 'object') return ''
  if (value.error !== undefined) {
    const nested = pickJsonReason(value.error, depth + 1)
    if (nested !== '') return nested
  }
  if (Array.isArray(value.errors)) {
    const nested = pickJsonReason(value.errors, depth + 1)
    if (nested !== '') return nested
  }
  for (const key of ['message', 'msg', 'detail', 'error_description', 'reason']) {
    if (typeof value[key] === 'string' && value[key].trim() !== '') return value[key].trim()
  }
  const code = typeof value.code === 'string' ? value.code.trim() : ''
  const type = typeof value.type === 'string' ? value.type.trim() : ''
  if (code !== '' && !/^invalid_request_error$/i.test(code)) return code
  if (type !== '' && !/^(?:error|invalid_request_error)$/i.test(type)) return type
  return ''
}

// Auth-shaped failures (exact AUTH, HTTP_401/403, or non-policy 401/403 status)
// must never surface raw provider messages because providers may echo API keys.
export function isAuthLikeFailure(code, status) {
  if (code === 'AUTH' || code === 'HTTP_401' || code === 'HTTP_403') return true
  if (code === 'CONTENT_POLICY' || code === 'CONTENT_REFUSED') return false
  const numeric = Number(status)
  return numeric === 401 || numeric === 403
}

// Extracts a concise, human-readable reason from a raw provider error message
// (unwrapping JSON bodies, HTML gateway pages, and leading status prefixes).
// Returns '' for auth-shaped errors (providers may echo API keys) and uninformative noise.
export function extractProviderReason(raw, code, status) {
  if (isAuthLikeFailure(code, status) || typeof raw !== 'string') return ''
  let text = raw.trim()
  if (text === '') return ''
  // Strip repeated leading failure-code or HTTP-status wrappers, e.g. "INVALID_REQUEST 400: ..." or "400: {...}".
  text = text.replace(/^[A-Z][A-Z0-9_]{2,}(?:\s+\d{3})?\s*:\s*/, '')
  text = text.replace(/^(?:(?:HTTP\s*)?\d{3})(?::\s*|\s+)/i, '')
  text = text.replace(/^(?:BadRequestError|APIError|LlmError|Error)\s*:\s*/i, '').trim()
  // Unwrap embedded JSON payloads such as `400 {"error":{"message":"..."}}` or `Request failed: {...}`.
  const jsonStart = text.search(/[{[]/)
  if (jsonStart >= 0 && (jsonStart === 0 || /[:\s]$/.test(text.slice(0, jsonStart)))) {
    const candidate = text.slice(jsonStart)
    try {
      const parsed = JSON.parse(candidate)
      const picked = pickJsonReason(parsed)
      if (picked !== '') text = picked
    } catch {
      // Truncated JSON from host slicing: salvage `"message": "..."` when present.
      const match = /"(?:message|msg|detail)"\s*:\s*"((?:[^"\\]|\\.)+)"/.exec(candidate)
      if (match !== null) {
        try {
          text = JSON.parse(`"${match[1]}"`)
        } catch {
          text = match[1]
        }
      }
    }
  }
  // Unwrap HTML gateway error pages (e.g. nginx/Cloudflare 502/413).
  if (/^\s*<(?:!doctype|html|head|body)\b/i.test(text)) {
    const title = /<title[^>]*>([^<]+)<\/title>/i.exec(text)?.[1]?.trim()
    text = title || text.replace(/<[^>]+>/g, ' ')
  }
  // Drop trailing request_id annotations already shown in Technical details.
  text = text.replace(/\s*[([]\s*(?:request[-_ ]?id|x-request-id)\s*[:=]\s*[^\])]+[)\]]\s*$/i, '')
  text = text.replace(/\s+/g, ' ').trim()
  if (text === '' || GENERIC_NOISE_MESSAGE.test(text) || /^\d{3}\s+status\s+code\b(?:\s*\(no body\))?$/i.test(text)) return ''
  return text.length > PROVIDER_REASON_MAX ? `${text.slice(0, PROVIDER_REASON_MAX - 1).trimEnd()}…` : text
}

// Whether showing the extracted provider reason directly in the UI clarifies the error.
export function shouldShowProviderReason(code, status) {
  if (isAuthLikeFailure(code, status)) return false
  if (typeof code !== 'string' || code === '') return true
  if (DETAIL_BEARING_CODES.has(code) || /^HTTP_\d{3}$/.test(code)) return true
  return !Object.hasOwn(FAILURES, code)
}

// The short words for a known code, or undefined.
export const knownFailure = code => (Object.hasOwn(FAILURES, code ?? '') ? t(FAILURES[code]) : undefined)

export function failureLabel(code, message, status) {
  if (isAuthLikeFailure(code, status)) return knownFailure('AUTH')
  return knownFailure(code) ?? (message || code || t('Unknown error'))
}

export function failureLabelWithStatus(code, status, message) {
  const authLike = isAuthLikeFailure(code, status)
  const base = authLike
    ? knownFailure('AUTH')
    : (knownFailure(code) ?? (extractProviderReason(message, code, status) || message || code || t('Unknown error')))
  if (status === undefined || status === null || status === '') return base
  const codeText = String(status)
  return base.includes(`(${codeText})`) ? base : `${base} (${codeText})`
}

// GitHub refuses very long addresses; past this the diagnostics go by the clipboard.
const URL_LIMIT = 7000
export const WHAT_MAX = 2000
const PASTE_NOTE = 'DS Bot copied the diagnostics to the clipboard. Paste them here.'
const REST_NOTE = 'The recent errors do not fit in the link. DS Bot copied the diagnostics to the clipboard: paste them below this line.'

export function issueUrl(base, { what = '', diagnostics }) {
  const text = what.trim().slice(0, WHAT_MAX)
  const title = text.split('\n')[0].slice(0, 80)
  const build = body => `${base}?${new URLSearchParams({ template: 'bug.yml', ...(title ? { title } : {}), ...(text ? { what: text } : {}), diagnostics: body })}`
  const full = build(diagnostics)
  if (full.length <= URL_LIMIT) return { url: full, inline: true }
  // The versions table leads the report and stays short; only the errors make it
  // long, and a report that lost the versions is hard to act on.
  const facts = build(`${diagnostics.split('\n\n')[0]}\n\n${REST_NOTE}`)
  return { url: facts.length <= URL_LIMIT ? facts : build(PASTE_NOTE), inline: false }
}
