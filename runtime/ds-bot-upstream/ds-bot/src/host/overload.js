// Overload/failure-code classification shared by the host's turn pipeline and
// the local-agent adapter. Kept in one dependency-free module so `adapter.js`
// never imports the whole turn pipeline (or vice versa) just to classify errors.

// DSH maps every HTTP 403 to AUTH, but an upstream also uses 403 for a content audit,
// and the body says which one it is. A rekey cannot fix an audit, so it keeps its own
// code; the audit body stays for the card and the diagnostics.
export const CONTENT_POLICY = /content[\s_-]?polic|content[\s_-]?violation|content[\s_-]?filter|内容审计|内容安全|风险规则/i
export const INPUT_CONTENT_BLOCKED = 'INPUT_CONTENT_BLOCKED'
export const REQUEST_TOO_LARGE = 'REQUEST_TOO_LARGE'
export const TOOL_HISTORY_INVALID = 'TOOL_HISTORY_INVALID'

const INPUT_CONTENT_BLOCKED_CODES = new Set([
  'data_inspection_failed',
  'content_filter',
  'content_policy_violation',
  'moderation_blocked',
  'sensitive_words_detected',
  'input_content_blocked',
])
const LOCAL_AGENT_INPUT_BLOCK_CODES = new Set([
  ...INPUT_CONTENT_BLOCKED_CODES, 'usage_policy_violation', 'safety_violation', 'cyber_policy', 'misalignment_policy_violation',
])
export const isLocalAgentInputBlockCode = code => typeof code === 'string'
  && LOCAL_AGENT_INPUT_BLOCK_CODES.has(code.trim().replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().replace(/-/g, '_'))

const LOCAL_REFUSAL_PREFIX = String.raw`^(?:(?:api[ \t]+)?error:[ \t]*)?`
const LOCAL_INPUT_SUBJECT = String.raw`(?:(?:this|the|your)\s+)?(?:content|input|prompt|message|request)\s+`
const LOCAL_INPUT_REJECTION = String.raw`(?:${LOCAL_INPUT_SUBJECT}(?:(?:was|is|has been)\s+)?)?(?:blocked|rejected|refused)\s+`
const LOCAL_POLICY_OWNER = String.raw`(?:(?:the|our|its|an|[\w-]+['’]s)\s+)?(?:automated\s+)?`
const LOCAL_NAMED_CONTENT_POLICY = String.raw`(?:safety|content|usage|acceptable\s+use)\s+polic(?:y|ies)`
const LOCAL_CONTENT_POLICY = String.raw`(?:${LOCAL_NAMED_CONTENT_POLICY}|safety\s+system|content\s+(?:filter|moderation(?:\s+(?:system|policy))?))`
const LOCAL_INPUT_REFUSALS = [
  new RegExp(`${LOCAL_REFUSAL_PREFIX}${LOCAL_INPUT_SUBJECT}(?:(?:was|is|has been)\\s+)?flagged for possible\\s+(?:[a-z-]+\\s+){0,4}(?:risks?|violations?)\\b`, 'i'),
  new RegExp(`${LOCAL_REFUSAL_PREFIX}${LOCAL_INPUT_REJECTION}(?:by|as a result of|due to)\\s+${LOCAL_POLICY_OWNER}${LOCAL_CONTENT_POLICY}\\b`, 'i'),
  new RegExp(`${LOCAL_REFUSAL_PREFIX}${LOCAL_INPUT_REJECTION}due to (?:a )?violation of\\s+${LOCAL_POLICY_OWNER}${LOCAL_NAMED_CONTENT_POLICY}\\b`, 'i'),
  new RegExp(`${LOCAL_REFUSAL_PREFIX}${LOCAL_INPUT_SUBJECT}(?:violates|violated)\\s+${LOCAL_POLICY_OWNER}${LOCAL_CONTENT_POLICY}\\b`, 'i'),
  // Claude Code's current refusal includes its Usage Policy link. Older versions name the policy in the refusal itself.
  /^API Error:[ \t]+[^\r\n]+? can['’]t help with this\. Start a new session to continue\.\s*[^\r\n]*?\bhttps:\/\/(?:www\.)?anthropic\.com\/legal\/aup(?=$|[\s)\]?#]|[.,](?=\s|$))/i,
  new RegExp(`${LOCAL_REFUSAL_PREFIX}(?:Claude Code is )?unable to respond to this request, which appears to violate\\s+${LOCAL_POLICY_OWNER}${LOCAL_NAMED_CONTENT_POLICY}\\b`, 'i'),
  /^(?:该|这条|您的)?(?:输入|内容|提示词|消息|请求)(?:因|由于)(?:触发|违反)?(?:内容(?:安全|审核|审计)(?:策略)?|内容策略|安全策略|使用政策)(?:而)?(?:被)?(?:拒绝|拦截|阻止)/,
]
const CONTENT_MODERATION_CODES = new Set([
  INPUT_CONTENT_BLOCKED,
  'CONTENT_POLICY',
  'CONTENT_REFUSED',
])
const GENERIC_REQUEST_CODES = new Set(['INVALID_REQUEST', 'BAD_REQUEST', 'PI_AI_ERROR', 'UNKNOWN'])
const GENERIC_HTTP_REQUEST_CODE = /^HTTP_(?:400|404|413|422)$/

const EMBEDDED_HTTP_STATUS = /\b(?:http(?:\/\d(?:\.\d)?)?\s+|status(?:[\s_-]*code)?\s*[:=(]?\s*|(?:error\s*code|returned)\s*[:=(]?\s*)(4\d{2}|5\d{2})(?=$|[\s:,)\]-]|\.(?:\s|$))/i

function structuredHttpStatus(error) {
  const info = error?.codexErrorInfo
  const variants = info !== null && typeof info === 'object' ? Object.values(info) : []
  return [error?.status, error?.statusCode, error?.httpStatusCode, info?.httpStatusCode, ...variants.map(value => value?.httpStatusCode)]
    .find(status => Number.isInteger(status) && status >= 100 && status <= 599)
}

// Extract the HTTP error status (400-599) from structured fields, an `HTTP_NNN`
// code, a leading numeric status prefix, or an explicit embedded status phrase.
export function httpStatusOfError(error, message = typeof error?.message === 'string' ? error.message.trim() : '') {
  if (typeof error?.status === 'number') return error.status
  if (typeof error?.statusCode === 'number') return error.statusCode
  const structured = [error, error?.data?.error, error?.data, error?.error].map(structuredHttpStatus).find(status => status !== undefined)
  if (structured !== undefined) return structured
  const codeMatch = /^HTTP_(\d{3})$/.exec(typeof error?.code === 'string' ? error.code : '')
  if (codeMatch !== null) {
    const parsed = Number(codeMatch[1])
    if (parsed >= 400 && parsed <= 599) return parsed
  }
  const text = String(message ?? '').trim()
  if (text === '') return undefined
  const prefix = /^(\d{3})(?::\s*|\s+)/.exec(text)
  if (prefix !== null) {
    const parsed = Number(prefix[1])
    if (parsed >= 400 && parsed <= 599) return parsed
  }
  const embedded = EMBEDDED_HTTP_STATUS.exec(text)
  if (embedded !== null) {
    const parsed = Number(embedded[1])
    if (parsed >= 400 && parsed <= 599) return parsed
  }
  return undefined
}

export function isImageUrlRejection(error, message = error?.message) {
  return typeof message === 'string' && /'url' field must be a base64[- ]encoded image\b/i.test(message)
    && httpStatusOfError(error, message) === 400
}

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
  const status = typeof error?.status === 'number'
    ? error.status
    : (inferredStatus ?? (error?.code === 'HTTP_400' || error?.code === 'BAD_REQUEST' ? 400 : undefined))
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

function codexInputBlocked(info) {
  if (info !== null && typeof info === 'object' && !Array.isArray(info)) {
    return [info.code, info.type, ...Object.keys(info)].some(isLocalAgentInputBlockCode)
  }
  return isLocalAgentInputBlockCode(info)
}

function localAgentContentBlocked(error, raw) {
  const body = parseEmbeddedJsonObject(raw)
  const details = [error, error.error, error.data, error.data?.error, body, body?.error].filter(value => value !== null && typeof value === 'object')
  const messages = [raw, ...details.slice(1).flatMap(value => [value.message, value.detail, value.additionalDetails])]
    .filter(value => typeof value === 'string').map(value => value.trim())
  const non400 = status => status !== undefined && status !== 400
  if (non400(httpStatusOfError(error, raw)) || details.some(value => non400(structuredHttpStatus(value)))
    || messages.some(message => non400(httpStatusOfError(undefined, message) ?? statusFromHead(message).status)
      || isContextOverflowMessage(message) || isRequestTooLargeMessage(error, message))) return false
  return details.some(value => [value.providerCode, value.errorCode, value.code, value.type].some(isLocalAgentInputBlockCode)
    || codexInputBlocked(value.codexErrorInfo))
    || messages.some(message => LOCAL_INPUT_REFUSALS.some(pattern => pattern.test(message.replace(/^Internal error\r?\n/, '').trimStart())))
}

const TOOL_HISTORY_PATTERNS = [
  /\btool_use\b[^.\n]{0,80}\bwithout\b[^.\n]{0,40}\btool_result\b/i,
  /\btool_result\b[^.\n]{0,80}\bwithout\b[^.\n]{0,40}\btool_use\b/i,
  /\bunexpected\s+[`'"]?tool_use_id[`'"]?\b/i,
  /\bmessages?\s+with\s+role\s+[`'"]?tool[`'"]?\s+must\s+be\s+a\s+response\s+to\b/i,
  /\btool_call_id\b[^.\n]{0,80}\b(?:did\s+not\s+have\s+response|missing\s+tool|without\s+(?:a\s+)?(?:matching\s+)?tool)\b/i,
  /\bassistant\s+message\s+with\s+[`'"]?tool_calls[`'"]?\s+must\s+be\s+followed\s+by\s+tool\s+messages\b/i,
  /\bno\s+tool\s+output\s+found\s+for\s+function\s+call\b/i,
  /\bfunction_call\b[^.\n]{0,80}\bwithout\b[^.\n]{0,40}\bfunction_call_output\b/i,
]
export const isToolHistoryInvalidMessage = (message) => {
  const text = String(message ?? '')
  return text !== '' && TOOL_HISTORY_PATTERNS.some(pattern => pattern.test(text))
}

const NON_CONTEXT_LIMIT = /\b(?:rate[\s_-]*limit|tokens?\s+per\s+(?:minute|second|hour|day)|tpm|rpm|tpd|rpd|quota|output\s+tokens?\s+limit|completion\s+tokens?\s+limit)\b/i
// Combined input+output overflow (e.g. "input length and max_tokens exceed context limit",
// "max_tokens and input length exceed context limit") IS genuine context overflow; only
// standalone output-parameter configuration errors are excluded.
const INPUT_LENGTH_TERM = /\b(?:input(?:\s+(?:length|tokens?))?|prompt(?:\s+(?:length|tokens?))?|messages?)\b/i
const OUTPUT_LIMIT_TERM = /\b(?:max[_\s-]?tokens|max[_\s-]?output[_\s-]?tokens|max[_\s-]?completion[_\s-]?tokens)\b/i
const CONTEXT_LIMIT_TERM = /\b(?:context\s+(?:length|window|limit)|exceed(?:s|ed)?\s+(?:the\s+)?(?:model(?:'s)?\s+)?(?:maximum\s+)?context|too\s+many\s+(?:input|prompt|context)\s+tokens?)\b/i
const OUTPUT_CONFIG_LIMIT = /\b(?:max[_\s-]?tokens|max[_\s-]?output[_\s-]?tokens|max[_\s-]?completion[_\s-]?tokens)\b[^.\n;]{0,60}\b(?:too\s+(?:large|high|big)|exceed(?:s|ed)?|must\s+be\s+(?:at\s+most|less|<=)|invalid|out\s+of\s+range|greater\s+than|limit|>\s*\d)|\b(?:invalid|unsupported)\s+(?:value\s+for\s+)?[`'"]?(?:max_tokens|max_output_tokens|max_completion_tokens)[`'"]?|\b(?:output|completion)\s+tokens?\s+(?:limit|exceed(?:s|ed)?|too\s+large)\b/i
const BYTE_PAYLOAD_LIMIT = /(?:^|\b)(?:413(?:\s|:|$|\))|http\s*413\b|status(?:\s+code)?\s*413\b)|(?<![a-z0-9_])request_too_large(?![a-z0-9_])|\b(?:payload|request\s+entity|entity|request\s+body|content|upload)\s+(?:is\s+)?too\s+large\b|\bfailed\s+to\s+buffer\s+the\s+request\s+body\b|\blength\s+limit\s+exceeded\b|\b(?:body|payload|request|content)\s+size\b[^.\n;]{0,40}\b(?:exceed(?:s|ed)?|limit|too\s+large)\b/i
const CONTEXT_OVERFLOW_PATTERNS = [
  /(?:^|[^a-z0-9])context[\s_-](?:length|window|limit)[\s_-](?:exceed(?:ed|s)?|overflow(?:ed)?|limit[\s_-]exceeded)(?:$|[^a-z0-9])/i,
  /\b(?:maximum|max)(?:\s+(?:allowed|supported))?\s+context\s+(?:length|window)\b/i,
  /\b(?:request|prompt|input|messages?)\s+(?:is\s+|are\s+)?too\s+(?:large|long)\s+for\s+(?:(?:this|the)\s+)?(?:model(?:'s)?\s+)?(?:context(?:\s+window)?|model)\b/i,
  /\b(?:prompt|input)\s+(?:is\s+)?too\s+long\b/i,
  /\b(?:input|prompt|request|messages?)\b.{0,45}\b(?:exceed(?:s|ed)?|overflows?|is\s+larger\s+than)\b.{0,40}\b(?:the\s+)?(?:model(?:'s)?\s+)?(?:context(?:\s+(?:length|window|limit))?|maximum\s+(?:number\s+of\s+)?(?:input\s+|prompt\s+|context\s+)?tokens?)\b/i,
  /\btoo\s+many\s+(?:input|prompt|context)\s+tokens\b/i,
  /\b(?:context|prompt|input)\s+token\s+limit\s+exceeded\b/i,
  /\breduce\s+the\s+length\s+of\s+the\s+messages\b/i,
]

export function isOutputConfigLimitMessage(message) {
  const text = String(message ?? '')
  if (text === '') return false
  if (INPUT_LENGTH_TERM.test(text) && OUTPUT_LIMIT_TERM.test(text) && CONTEXT_LIMIT_TERM.test(text)) return false
  return OUTPUT_CONFIG_LIMIT.test(text)
}

export function isContextOverflowMessage(message) {
  const text = String(message ?? '')
  if (text === '' || NON_CONTEXT_LIMIT.test(text) || isOutputConfigLimitMessage(text)) return false
  if (BYTE_PAYLOAD_LIMIT.test(text) && !/\btokens?\b/i.test(text)) return false
  return CONTEXT_OVERFLOW_PATTERNS.some(pattern => pattern.test(text))
}

export function isRequestTooLargeMessage(error, message) {
  const text = String(message ?? '')
  if (httpStatusOfError(error, text) === 413) return !isContextOverflowMessage(text)
  return text !== '' && BYTE_PAYLOAD_LIMIT.test(text) && !isContextOverflowMessage(text)
}

const UNSUPPORTED_CONTENT_PATTERNS = [
  /\b(?:does\s+not|doesn't|cannot|can't)\s+support\s+(?:image|images|vision|multimodal|audio|video|file|files|pdf|document)\b/i,
  /\b(?:image|images|vision|multimodal|audio|video|pdf|document)\s+(?:input|inputs|content|attachments?|blocks?)\s+(?:is|are)\s+not\s+supported\b/i,
  /\bunsupported\s+(?:image|media|content|file|attachment)\s+type\b/i,
  /\bmodel\s+is\s+not\s+multimodal\b/i,
]
const isUnsupportedContentMessage = message => message !== '' && UNSUPPORTED_CONTENT_PATTERNS.some(pattern => pattern.test(message))

const UNKNOWN_MODEL_PATTERNS = [
  /(?<![a-z0-9_])model_not_found(?![a-z0-9_])/i,
  /\bmodel\b[^.\n]{0,80}\b(?:does\s+not\s+exist|not\s+found|is\s+unavailable|no\s+longer\s+available)\b/i,
  /\b(?:unknown|invalid|no\s+such|unsupported)\s+model\b/i,
]
const isUnknownModelMessage = message => message !== '' && UNKNOWN_MODEL_PATTERNS.some(pattern => pattern.test(message))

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
  'CONTEXT_WINDOW_EXCEEDED', REQUEST_TOO_LARGE, TOOL_HISTORY_INVALID,
  'UNKNOWN_MODEL', 'MODEL_UNSUPPORTED', 'UNSUPPORTED_CONTENT',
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
  const status = httpStatusOfError(error, raw)
  if (rawCode === 'AUTH' || rawCode === 'HTTP_401' || rawCode === 'HTTP_403'
    || (rawCode === 'UNKNOWN' && (status === 401 || status === 403))) {
    if (status === 403 && CONTENT_POLICY.test(raw)) return 'CONTENT_POLICY'
    return 'AUTH'
  }
  if (rawCode === 'HTTP_402' || (rawCode === 'UNKNOWN' && status === 402)) return 'QUOTA'
  if ((rawCode === 'INVALID_REQUEST' || rawCode === 'BAD_REQUEST' || rawCode === 'HTTP_400') && inputContentBlocked(error, raw)) {
    return INPUT_CONTENT_BLOCKED
  }
  if ((rawCode === 'CONTEXT_WINDOW_EXCEEDED' || GENERIC_REQUEST_CODES.has(rawCode) || rawCode === 'HTTP_400')
    && isImageUrlRejection(error, raw)) return 'INVALID_REQUEST'
  if (rawCode === 'PI_AI_ERROR' && isOverloadFailure(error)) return 'SERVER'
  if (rawCode === 'LOCAL_AGENT_ERROR') {
    if (isOverloadFailure(error)) return 'LOCAL_AGENT_BUSY'
    if (localAgentContentBlocked(error, raw)) return INPUT_CONTENT_BLOCKED
  }
  if (GENERIC_REQUEST_CODES.has(rawCode) || GENERIC_HTTP_REQUEST_CODE.test(rawCode)) {
    if (isToolHistoryInvalidMessage(raw)) return TOOL_HISTORY_INVALID
    if (isContextOverflowMessage(raw)) return 'CONTEXT_WINDOW_EXCEEDED'
    if (isRequestTooLargeMessage(error, raw)) return REQUEST_TOO_LARGE
    if (isUnsupportedContentMessage(raw)) return 'UNSUPPORTED_CONTENT'
    if (isUnknownModelMessage(raw)) return 'UNKNOWN_MODEL'
    if (rawCode === 'HTTP_400' || rawCode === 'HTTP_422' || rawCode === 'BAD_REQUEST') return 'INVALID_REQUEST'
  }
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
  if (error.code === 'LOCAL_AGENT_ERROR' || error.code === 'LOCAL_AGENT_BUSY') return false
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
