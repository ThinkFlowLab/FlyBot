// Overload/failure-code classification shared by the host's turn pipeline and
// the local-agent adapter. Kept in one dependency-free module so `adapter.js`
// never imports the whole turn pipeline (or vice versa) just to classify errors.

// DSH maps every HTTP 403 to AUTH, but an upstream also uses 403 for a content audit,
// and the body says which one it is. A rekey cannot fix an audit, so it keeps its own
// code; the audit body stays for the card and the diagnostics.
export const CONTENT_POLICY = /content[\s_-]?polic|content[\s_-]?violation|content[\s_-]?filter|内容审计|内容安全|风险规则/i
export const INPUT_CONTENT_BLOCKED = 'INPUT_CONTENT_BLOCKED'

const INPUT_CONTENT_BLOCKED_CODES = new Set([
  'data_inspection_failed',
  'content_filter',
  'content_policy_violation',
  'sensitive_words_detected',
  'input_content_blocked',
])
const CONTENT_MODERATION_CODES = new Set([
  INPUT_CONTENT_BLOCKED,
  'CONTENT_POLICY',
  'CONTENT_REFUSED',
])
const HTTP_STATUS_IN_HEAD = /\b(?:http(?:\/\d(?:\.\d)?)?\s+|status(?:[\s_-]*code)?\s*[:=(]?\s*|api\s+error\s*\(\s*)(\d{3})(?=$|[\s:),\]])/i

const MAX_JSON_SCAN_STEPS = 65_536
const MAX_JSON_PARSE_ATTEMPTS = 12

function parseEmbeddedJsonObject(text) {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {}
    // If the body begins with an unclosed (truncated) outer JSON object, never slide
    // into nested `{...}` fragments inside quoted string values.
    let depth = 0
    let inString = false
    let escaped = false
    const limit = Math.min(trimmed.length, MAX_JSON_SCAN_STEPS)
    for (let i = 0; i < limit; i += 1) {
      const ch = trimmed[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') inString = true
      else if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) break
      }
    }
    if (depth > 0) return undefined
  }
  const lastClose = text.lastIndexOf('}')
  if (lastClose === -1) return undefined
  let steps = 0
  let attempts = 0
  for (let start = text.indexOf('{'); start !== -1 && start < lastClose && steps < MAX_JSON_SCAN_STEPS && attempts < MAX_JSON_PARSE_ATTEMPTS; start = text.indexOf('{', start + 1)) {
    let depth = 0
    let inString = false
    let escaped = false
    for (let i = start; i <= lastClose && steps < MAX_JSON_SCAN_STEPS; i += 1) {
      steps += 1
      const ch = text[i]
      if (inString) {
        if (escaped) {
          escaped = false
        } else if (ch === '\\') {
          escaped = true
        } else if (ch === '"') {
          inString = false
        }
        continue
      }
      if (ch === '"') {
        inString = true
      } else if (ch === '{') {
        depth += 1
      } else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          attempts += 1
          try {
            const parsed = JSON.parse(text.slice(start, i + 1))
            if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
          } catch {}
          start = i
          break
        }
      }
    }
    if (depth > 0) return undefined
  }
  return undefined
}

function statusFromHead(message) {
  const prefix = /^(\d{3})(?::\s*|\s+)/.exec(message)
  if (prefix !== null) return { status: Number(prefix[1]), bodyStart: prefix[0].length }
  const jsonStart = message.indexOf('{')
  const head = jsonStart >= 0 ? message.slice(0, jsonStart) : message
  const match = HTTP_STATUS_IN_HEAD.exec(head)
  return { status: match === null ? undefined : Number(match[1]), bodyStart: 0 }
}

// The pinned OpenAI-compatible adapter preserves the provider JSON in the failure message.
function inputContentBlocked(error, message) {
  const { status: inferredStatus, bodyStart } = statusFromHead(message)
  const status = typeof error?.status === 'number' ? error.status : inferredStatus
  if (status !== 400 || (inferredStatus !== undefined && inferredStatus !== 400)) return false
  const body = parseEmbeddedJsonObject(message.slice(bodyStart))
    ?? (error?.error !== null && typeof error?.error === 'object' ? error.error : undefined)
  if (body === undefined) return false
  const detail = body?.error !== null && typeof body?.error === 'object' ? body.error : body
  for (const field of [detail?.code, detail?.type]) {
    if (typeof field === 'string' && INPUT_CONTENT_BLOCKED_CODES.has(field.trim().toLowerCase())) return true
  }
  return false
}
// Explicit auth/quota/billing signals (including explicit HTTP/status 401/402/403)
// always take precedence so non-standard provider errors are never misclassified as
// transient server overload (#2555).
const NON_OVERLOAD_INDICATOR = /\b(?:insufficient_quota|quota|billing|unauthorized|invalid[_\s-]?api[_\s-]?key|api[_\s-]?key\s+(?:is\s+)?invalid|authentication\s+fail(?:ed|ure)?|payment\s+required|credit\s+balance|out\s+of\s+(?:quota|balance|credits?)|usage\s+limit\s+exceeded)\b|(?:^(?:401|402|403)(?:\s|:|$)|\b(?:http(?:\/\d(?:\.\d)?)?\s+|status(?:[\s_-]*code)?\s*[:=(]?\s*|(?:error|code|returned)\s*[:=(]?\s*)(?:401|402|403)(?=$|[\s:,)\]]|\.(?:\s|$)))/i
const NON_OVERLOAD_STATUSES = new Set([401, 402, 403])
const NON_OVERLOAD_CODES = new Set([
  'AUTH', 'QUOTA', 'ACCOUNT_QUOTA', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL',
  'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_TOKEN_INVALID',
  'LOCAL_AGENT_QUOTA', 'LOCAL_AGENT_SIGNIN', 'LOCAL_AGENT_MISSING',
  'CONTENT_POLICY', 'CONTENT_REFUSED', INPUT_CONTENT_BLOCKED, 'INVALID_REQUEST', 'INVALID_CONFIG',
  'CONTEXT_WINDOW_EXCEEDED',
])
const OVERLOAD_STATUSES = new Set([503, 529])
const OVERLOAD_PROVIDER_CODES = new Set(['overloaded_error', 'service_unavailable'])
// Narrow text matching to explicit capacity/overload phrases, provider error
// codes, or HTTP/status-prefixed 503/529 (never bare 503 inside paths/ids such as 503/model.json).
const OVERLOAD_MESSAGE = /\b(?:overloaded_error|service_unavailable|service\s+(?:is\s+)?(?:temporarily\s+)?unavailable|overloaded|at\s+capacity|server(?:s)?\s+(?:is|are)\s+(?:currently\s+)?busy|high\s+demand|temporarily\s+overloaded)\b|(?:^(?:503|529)(?:\s|:|$)|\b(?:http(?:\/\d(?:\.\d)?)?\s+|status(?:[\s_-]*code)?\s*[:=(]?\s*|(?:error|code|returned)\s*[:=(]?\s*)(?:503|529)(?=$|[\s:,)\]]|\.(?:\s|$)))/i

/**
 * Whether an error/failure represents a temporary provider capacity/overload
 * condition, prioritizing structured HTTP status (503/529) and provider error
 * codes while giving explicit auth/quota/billing indicators precedence. A nested
 * upstream error body (`error.error.type` / `error.error.code`, the shape many
 * providers echo inside their JSON-RPC or SDK errors) is checked as well.
 */
export function isOverloadFailure(error) {
  if (error == null || typeof error !== 'object') return false
  const rawCode = typeof error.code === 'string' ? error.code : ''
  const status = typeof error.status === 'number' ? error.status : undefined
  const raw = typeof error.message === 'string' ? error.message.trim() : ''
  if (NON_OVERLOAD_CODES.has(rawCode) || (status !== undefined && NON_OVERLOAD_STATUSES.has(status))) return false
  if (raw !== '' && NON_OVERLOAD_INDICATOR.test(raw)) return false
  if (rawCode === 'LOCAL_AGENT_BUSY') return true
  if (status !== undefined && OVERLOAD_STATUSES.has(status)) return true
  const nested = error.error !== null && typeof error.error === 'object' ? error.error : undefined
  for (const field of [error.providerCode, error.errorCode, error.type, nested?.type, nested?.code]) {
    if (typeof field === 'string' && OVERLOAD_PROVIDER_CODES.has(field.trim().toLowerCase())) return true
  }
  return raw !== '' && OVERLOAD_MESSAGE.test(raw)
}

/**
 * Normalize raw provider failures across turn and retry paths.
 */
export function normalizeFailureCode(error) {
  const rawCode = typeof error?.code === 'string' && error.code !== '' ? error.code : 'UNKNOWN'
  const raw = typeof error?.message === 'string' ? error.message.trim() : ''
  if (rawCode === 'AUTH' && error?.status === 403 && CONTENT_POLICY.test(raw)) return 'CONTENT_POLICY'
  if (rawCode === 'INVALID_REQUEST' && inputContentBlocked(error, raw)) return INPUT_CONTENT_BLOCKED
  if (rawCode === 'PI_AI_ERROR' && isOverloadFailure(error)) return 'SERVER'
  if (rawCode === 'LOCAL_AGENT_ERROR' && isOverloadFailure(error)) return 'LOCAL_AGENT_BUSY'
  return rawCode
}

/**
 * Whether an error/failure represents an upstream content-moderation rejection
 * (structured 400 input block, 403 content policy, content refusal, or explicit
 * HTTP 400/403 with content-policy wording). Used by overflow recovery so
 * moderation rejections at high context are never misclassified as overflows.
 */
export function isContentModerationFailure(error) {
  if (error == null || typeof error !== 'object') return false
  if (error.code === 'CONTEXT_WINDOW_EXCEEDED') return false
  if (CONTENT_MODERATION_CODES.has(normalizeFailureCode(error))) return true
  const raw = typeof error.message === 'string' ? error.message.trim() : ''
  if (raw === '') return false
  const { status: inferred, bodyStart } = statusFromHead(raw)
  if (inferred !== undefined && inferred !== 400 && inferred !== 403) return false
  const status = typeof error.status === 'number' ? error.status : inferred
  if (status !== 400 && status !== 403) return false
  if (status === 400) {
    // A structured 400 with an explicit non-moderation error code/type (such as
    // `invalid_request_error` mentioning a parameter named `content_filter`) is a
    // regular bad request, not a content-moderation block.
    const body = parseEmbeddedJsonObject(raw.slice(bodyStart))
      ?? (error.error !== null && typeof error.error === 'object' ? error.error : undefined)
    if (body !== undefined) {
      const detail = body.error !== null && typeof body.error === 'object' ? body.error : body
      const explicitCodes = [detail?.code, detail?.type].filter(value => typeof value === 'string' && value.trim() !== '')
      if (explicitCodes.length > 0 && !explicitCodes.some(value => INPUT_CONTENT_BLOCKED_CODES.has(value.trim().toLowerCase()))) {
        return false
      }
    }
  }
  return CONTENT_POLICY.test(raw)
}

const parseRetryAfterHeaderValue = (raw) => {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? raw * 1000 : undefined
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const seconds = Number(trimmed)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  const at = Date.parse(trimmed)
  if (Number.isFinite(at)) return Math.max(0, at - Date.now())
  return undefined
}

/**
 * Extracts a validated, non-negative provider retry delay in milliseconds from
 * structured error fields (`providerRetryAfterMs`, `retryAfterMs`, `details.retryAfterMs`,
 * `retryAfter` in seconds or HTTP-date) or `Retry-After` response headers.
 */
export function providerRetryAfterMsOf(failure) {
  const candidates = [failure?.providerRetryAfterMs, failure?.retryAfterMs, failure?.details?.retryAfterMs]
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === '') continue
    const value = Number(candidate)
    return Number.isFinite(value) && value >= 0 ? value : undefined
  }
  if (failure?.retryAfter !== undefined && failure.retryAfter !== null && failure.retryAfter !== '') {
    return parseRetryAfterHeaderValue(failure.retryAfter)
  }
  const header = typeof failure?.headers?.get === 'function'
    ? failure.headers.get('retry-after')
    : failure?.headers?.['retry-after'] ?? failure?.headers?.['Retry-After']
  return parseRetryAfterHeaderValue(header)
}
