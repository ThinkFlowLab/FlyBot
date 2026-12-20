// What went wrong in this browser, for Settings → Feedback and the report it builds.
// Calls whose failures the interface swallows (polls, previews) still land here.
import { localAgentHostText, t, language } from './i18n.js'
import {
  FAILURE_SHORT_LABELS as FAILURES,
  LOCAL_AGENT_HOST_REASON_CODES,
  PROVIDER_REASON_MAX as PROVIDER_REASON_MAX_CLIENT,
  extractFailureReason,
  isAuthLikeFailure,
  shouldShowProviderReason,
} from '../shared/failure-reason.js'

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

// Codes whose raw messages are constructed by DS Bot's own local-agent host layer
// (never external HTTP provider error bodies), so localAgentHostText() can safely localize
// them using only local-agent rules without colliding with UI labels or form-validation rules.
const HOST_REASON_CODES = LOCAL_AGENT_HOST_REASON_CODES

export { isAuthLikeFailure, shouldShowProviderReason }

// Extracts a concise, human-readable reason from a raw provider error message
// (unwrapping JSON bodies, HTML gateway pages, and leading status prefixes).
// Returns '' for auth-shaped errors (providers may echo API keys) and uninformative noise.
export function extractProviderReason(raw, code, status) {
  if (isAuthLikeFailure(code, status) || typeof raw !== 'string') return ''
  const extracted = extractFailureReason(raw, { code, max: false })
  if (extracted === '') return ''
  const text = HOST_REASON_CODES.has(code) ? localAgentHostText(extracted) : extracted
  return text.length > PROVIDER_REASON_MAX_CLIENT ? `${text.slice(0, PROVIDER_REASON_MAX_CLIENT - 1).trimEnd()}…` : text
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
