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

// DeepSeek passes the message and status separately. pi-ai flattens the HTTP
// status and provider error object into a single string.
function isInternalMaasFailure(message) {
  if (!message.includes('[400001]')) return false
  const { status, bodyStart } = statusFromHead(message)
  if (status !== undefined && status !== 400) return false
  let text = message.slice(bodyStart).trim()
  if (text.startsWith('{')) {
    let body
    try { body = JSON.parse(text) } catch { return false }
    if (body.type !== 'invalid_request_error') return false
    text = body.message
  }
  return text === 'Upstream request failed: [400001] The request is invalid: the request was rejected by an internal MaaS component. Please check the request body, required fields, and request format.'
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

// A structured 400 whose `param` (or an equivalent path field) points into the
// request's tool list or the conversation history is evidence about that tool or that
// message, never about the request-level thinking/reasoning switch: a tool schema that
// happens to declare a parameter NAMED `effort`, or a historical assistant thinking
// block the endpoint rejects inside `messages`, fails identically no matter which
// reasoning level the new request asks for, so dropping `off` for it would heal nothing
// (#4057 review). Such failures are excluded before any positive match is read.
const OFF_REFUSAL_PATH_EXCLUSION = /\btools\s*(?:\[\s*\d+\s*\]|\.\s*[\w\d])|\bmessages\s*(?:\[\s*\d+\s*\]|\.\s*[\w\d]|\s*:)|(?:^|[\s"'`(])\/(?:tools|messages)\/\s*[\w\d]/i
const OFF_REFUSAL_TOOL_WORDING = /\btool_use\b|\btool_calls?\b|\btool\s+(?:schema|definition)s?\b/i
const OFF_REFUSAL_PARAM_PREFIX = /^\/?(?:tools|messages)(?:\b|[.[\]/]|$)/i
// The request-level reasoning parameters a refusal may legitimately accuse: pi-ai's
// anthropic-messages wire writes `thinking` (+ `output_config.effort`) or nothing,
// OpenAI-compatible wires write `reasoning_effort`/`reasoning`, and older Anthropic
// wires write `thinking.budget_tokens` — all bare top-level parameter names or direct
// children of them (`output_config` narrowed to `output_config.effort` so unrelated
// `output_config.format` / `output_config.schema` 400s never misclassify).
const OFF_REFUSAL_PARAM = /^\/?(?:(?:thinking|reasoning|reasoning_effort)(?:\s*(?:[[./]|$))|output_config(?:\s*\.\s*effort|\s*\[\s*['"]?effort['"]?\s*\]|\/effort)(?:\s*(?:[[./]|$)))/i
function offRefusalParamOf(value) {
  if (typeof value !== 'string' || value.trim() === '') return false
  const param = value.trim()
  if (OFF_REFUSAL_PARAM_PREFIX.test(param)) return false
  return OFF_REFUSAL_PARAM.test(param)
}
function structuredRefusalParams(detail, seen = new Set(), depth = 0) {
  if (detail === null || typeof detail !== 'object' || depth >= 4 || seen.has(detail)) return []
  seen.add(detail)
  const params = []
  for (const field of [detail.param, detail.parameter, detail.path, detail.pointer, detail.field]) {
    if (typeof field === 'string' && field.trim() !== '') params.push(field.trim())
  }
  for (const nested of [detail.error, detail.details]) {
    if (nested !== null && typeof nested === 'object') params.push(...structuredRefusalParams(nested, seen, depth + 1))
  }
  return params
}

// Sentences in which the thinking/reasoning words name a tool or the conversation
// history rather than the request-level switch. `hasThought` sits on the error's own
// scanner because even the positive patterns must not match past them.
function hasOffRefusalExclusion(text) {
  if (OFF_REFUSAL_PATH_EXCLUSION.test(text)) return true
  if (OFF_REFUSAL_TOOL_WORDING.test(text)) return true
  return false
}

// Positive text evidence: only sentences that unmistakably refuse the request-level
// thinking/reasoning switch itself. Bare keyword presence is NOT evidence — it is how
// an unrelated tool-parameter or history-shape 400 used to wipe a healthy `off` (#4057).
const OFF_REFUSAL_ADAPTIVE = /\badaptive[\s_-]+(?:thinking|reasoning)\b|\badaptive\b(?=[^.\n]{0,20}\bthinking\b)|\bthinking[\s_.=-]+(?:type[\s_.:=/ -]*?)?adaptive\b|\buse\s+thinking\b[^.\n]{0,30}\badaptive\b/i
// The wire spellings whose refusal proves the request-level switch: `output_config`
// counts only qualified as `output_config.effort` — the block also carries
// `max_tokens`, and a 400 about the output cap must never read as reasoning evidence.
// Bare `effort` never counts at all: no wire writes a top-level `effort` parameter, so
// a bare `effort` sentence is a tool schema's own parameter, not the switch (#4057).
const OFF_REFUSAL_SWITCH = /(?:\bthinking\b|\breasoning\b|\breasoning_effort\b|\bbudget_tokens\b|\boutput_config\s*[._[\]-]*\s*effort\b)/i
const OFF_REFUSAL_NEGATED = new RegExp(
  `${OFF_REFUSAL_SWITCH.source}[^.\\n]{0,70}\\b(?:not\\s+supported|unsupported|not\\s+allowed|must\\s+not\\s+be\\s+(?:set|present|used)|invalid|unknown|unrecognized|forbidden|disabled\\s+here)\\b`
    + `|\\b(?:not\\s+supported|unsupported|not\\s+allowed|invalid|unknown|unrecognized|forbidden)\\b[^.\\n]{0,70}${OFF_REFUSAL_SWITCH.source}`,
  'i',
)
const OFF_REFUSAL_REQUIRED = new RegExp(
  `\\b(?:requires?|only\\s+(?:accepts?|supports?)|must\\s+(?:use|be|have|enable))\\b[^.\\n]{0,80}${OFF_REFUSAL_SWITCH.source}`,
  'i',
)
// The endpoint's own adaptive-only proof: it names adaptive thinking/reasoning AND a
// requirement phrase, in either order within one message — the real gateway wording is
// "requires adaptive thinking; omit thinking or use thinking.type=adaptive and
// output_config.effort". Compat repair is justified by this shape alone: a refusal that
// never demands adaptive thinking leaves budget-based thinking open, which forcing the
// adaptive wire shape would break instead. A mention of adaptive thinking merely as
// something UNSUPPORTED carries no requirement phrase and never reaches here.
const ADAPTIVE_REQUIRED = /\b(?:requires?|required|only\s+(?:accepts?|supports?)|must\s+(?:use|be|have|enable)|only\b[^.\n]{0,30}\b(?:accepted|supported))\b/i
function isAdaptiveOnlyRefusal(text) {
  if (!OFF_REFUSAL_ADAPTIVE.test(text) || !ADAPTIVE_REQUIRED.test(text)) return false
  // "does not require adaptive thinking" and friends are the one reading in which the
  // requirement words sit on the adaptive mention without demanding it.
  return !/\b(?:does?\s+not|don't|no\s+longer|not)\s+(?:require|need)[sd]?\b[^.\n]{0,40}\badaptive\b/i.test(text)
}

function offRefusalTextEvidence(message) {
  const text = String(message ?? '')
  if (text === '' || hasOffRefusalExclusion(text)) return { refusal: false, adaptive: false }
  const refusal = OFF_REFUSAL_ADAPTIVE.test(text) || OFF_REFUSAL_NEGATED.test(text) || OFF_REFUSAL_REQUIRED.test(text)
  return { refusal, adaptive: isAdaptiveOnlyRefusal(text) }
}

// Walk one failure level: the message text, the structured param fields of the error
// object itself, and the provider JSON body many gateways echo inside the message
// (`400 {"error":{"message":...,"type":"invalid_request_error","param":"thinking"}}`).
function offRefusalEvidenceOf(error, message) {
  const texts = []
  if (typeof message === 'string' && message !== '') texts.push(message)
  const body = typeof message === 'string' ? parseEmbeddedJsonObject(message) : undefined
  const details = []
  if (error !== null && typeof error === 'object') {
    details.push(error)
    if (error.error !== null && typeof error.error === 'object') details.push(error.error)
    if (error.details !== null && typeof error.details === 'object') details.push(error.details)
    if (error.failure !== null && typeof error.failure === 'object') details.push(error.failure)
  }
  if (body !== undefined) details.push(body, body.error)
  let refusal = false
  let adaptive = false
  for (const detail of details) {
    if (detail === null || typeof detail !== 'object') continue
    if (typeof detail.message === 'string' && detail.message !== message) texts.push(detail.message)
    for (const param of structuredRefusalParams(detail)) {
      if (OFF_REFUSAL_PARAM_PREFIX.test(param)) return { refusal: false, adaptive: false, excluded: true }
      if (offRefusalParamOf(param)) refusal = true
    }
  }
  for (const text of texts) {
    const evidence = offRefusalTextEvidence(text)
    if (evidence.refusal) refusal = true
    if (evidence.adaptive) adaptive = true
  }
  return { refusal, adaptive }
}

// Whether a plain 400 accuses the request-level thinking/reasoning parameter itself —
// the only shape of evidence that re-asking a reasoning level is what broke (#4057).
// Everything else a 400 can mean (content audit, image urls, output budget, bad tool
// schema, tool parameter names, historical thinking blocks) stays the user's own input
// problem: clearing `off` for it would heal nothing and silently rewrites the user's
// explicit selection. Returns `{ refusal, adaptive }`; `adaptive` marks the endpoint's
// own statement that it accepts ONLY adaptive thinking, which justifies the
// forceAdaptiveThinking compat repair.
export function offEffortRefusalOf(failure) {
  const seen = new Set()
  let current = failure
  let refusal = false
  let adaptive = false
  for (let depth = 0; current !== undefined && current !== null && depth < 8; depth += 1) {
    if (typeof current === 'object') {
      if (seen.has(current)) break
      seen.add(current)
    }
    if (isContentModerationFailure(current)) return { refusal: false, adaptive: false }
    const message = typeof current?.message === 'string' ? current.message : ''
    if (isImageUrlRejection(current, message)) return { refusal: false, adaptive: false }
    if (isOutputConfigLimitMessage(message)) return { refusal: false, adaptive: false }
    const evidence = offRefusalEvidenceOf(current, message)
    if (evidence.excluded) return { refusal: false, adaptive: false }
    if (evidence.refusal) refusal = true
    if (evidence.adaptive) adaptive = true
    current = typeof current === 'object' ? (current.cause ?? current.failure?.cause) : undefined
  }
  return { refusal, adaptive: refusal && adaptive }
}

export function isOffEffortRefusal(failure) {
  return offEffortRefusalOf(failure).refusal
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
  'CONTEXT_WINDOW_EXCEEDED', 'IMAGE_REQUEST_TOO_LARGE', REQUEST_TOO_LARGE, TOOL_HISTORY_INVALID,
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
  // pi-ai 1.8+ classifies HTTP 413 payload-too-large responses as CONTEXT_WINDOW_EXCEEDED;
  // map byte-size / 413 rejections back to REQUEST_TOO_LARGE so overflow compaction does not spin.
  if (rawCode === 'CONTEXT_WINDOW_EXCEEDED' && isRequestTooLargeMessage(error, raw)) return REQUEST_TOO_LARGE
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
    if (rawCode === 'INVALID_REQUEST' && status === 400 && isInternalMaasFailure(raw)) return 'SERVER'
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
