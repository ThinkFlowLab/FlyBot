// Language-agnostic failure reason extraction, shared by the web client
// (src/client/diagnostics.js) and the phone app (mobile/): unwrap embedded JSON
// error bodies and HTML gateway pages, parse the host-built local-agent message
// wrappers, and keep foreign stderr source markers ("CUDA: out of memory" keeps
// its "CUDA:") while known noise prefixes (rethrown failure codes, HTTP status
// digits, JS error class names) are dropped.

// Failure codes whose raw messages the local-agent host layer itself constructs
// (never an external HTTP provider error body): only these may be parsed with the
// wrapper rules and localized with the local-agent templates.
export const LOCAL_AGENT_FAILURE_CODES = new Set([
  'LOCAL_AGENT_MISSING',
  'LOCAL_AGENT_SIGNIN',
  'LOCAL_AGENT_QUOTA',
  'LOCAL_AGENT_BUSY',
  'LOCAL_AGENT_EXIT',
  'LOCAL_AGENT_ERROR',
  'LOCAL_AGENT_MODEL',
  'LOCAL_AGENT_MODE',
  'LOCAL_AGENT_SESSION_LOST',
])

// Codes whose raw messages run through the host wrapper/extraction path: sign-in,
// quota and busy messages never embed JSON payloads or stderr tails.
// LOCAL_AGENT_MISSING joins for the mid-run route stop below; its other messages
// match no wrapper and fall back to the plain extraction.
export const LOCAL_AGENT_HOST_REASON_CODES = new Set([
  'LOCAL_AGENT_MISSING',
  'LOCAL_AGENT_EXIT',
  'LOCAL_AGENT_MODEL',
  'LOCAL_AGENT_MODE',
  'LOCAL_AGENT_SESSION_LOST',
])

// Outer host-constructed local-agent messages that embed an arbitrary inner detail
// (an ACP JSON-RPC error payload or CLI stderr). Structured extraction runs only on
// the inner detail so the Agent name, model ID, and trailing guidance stay intact.
// Keep in step with the throw sites in src/host/local-agents/{acp,claude,codex}.js.
export const LOCAL_AGENT_DETAIL_WRAPPERS = [
  /^(.+? did not switch to the model .+?:\s+)([\s\S]+?)(\.\s*Pick another model in the Bot's settings\.?)?$/,
  /^(.+? could not start:\s+)([\s\S]+)()$/,
  /^(.+? stopped reading input:\s+)([\s\S]+)()$/,
  /^(.+? exited with code [^:]+:\s+)([\s\S]+)()$/,
  /^(.+? exited on [^:]+:\s+)([\s\S]+)()$/,
  /^(.+? exited \([^)]+\):\s+)([\s\S]+)()$/,
  /^(.+? exited:\s+)([\s\S]+)()$/,
]

// The mid-run route stop of adapter.js closeRoute when the user removes a running
// local agent profile: the one LOCAL_AGENT_MISSING message whose words add to the
// card's headline ("not available") by saying why.
export const LOCAL_AGENT_PROFILE_REMOVED = /\bstopped: the local agent profile was removed\.?\s*$/

// Short words for the provider-neutral failure codes of DSH's LLM layer.
// Shared by desktop (src/client/diagnostics.js) and mobile (mobile/src/ui/i18n.ts)
// so both surfaces translate the exact same keys through the desktop dictionary.
export const FAILURE_SHORT_LABELS = {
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
  IMAGE_REQUEST_TOO_LARGE: 'An image in the request is too large for the model service',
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
export const DETAIL_BEARING_CODES = new Set([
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
  'LOCAL_AGENT_SESSION_LOST',
  'COORDINATION',
  'SESSION',
  'SESSION_RESET',
])

// Auth-shaped failures (exact AUTH, HTTP_401/403, or non-policy 401/403 status)
// must never surface raw provider messages because providers may echo API keys.
/**
 * @param {string | undefined} code
 * @param {number | string | undefined} [status]
 * @returns {boolean}
 */
export function isAuthLikeFailure(code, status) {
  if (code === 'AUTH' || code === 'HTTP_401' || code === 'HTTP_403') return true
  if (code === 'CONTENT_POLICY' || code === 'CONTENT_REFUSED') return false
  const numeric = Number(status)
  return numeric === 401 || numeric === 403
}

// Whether showing the extracted provider reason directly in the UI clarifies the error.
// `message` lets a code that usually says it all show the one message that adds why:
// a running local agent whose profile the user removed.
/**
 * @param {string | undefined} code
 * @param {number | string | undefined} [status]
 * @param {string | undefined} [message]
 * @returns {boolean}
 */
export function shouldShowProviderReason(code, status, message) {
  if (isAuthLikeFailure(code, status)) return false
  if (typeof code !== 'string' || code === '') return true
  if (DETAIL_BEARING_CODES.has(code) || /^HTTP_\d{3}$/.test(code)) return true
  if (code === 'LOCAL_AGENT_MISSING') return typeof message === 'string' && LOCAL_AGENT_PROFILE_REMOVED.test(message.trim())
  return !Object.hasOwn(FAILURE_SHORT_LABELS, code)
}

export const PROVIDER_REASON_MAX = 180

// Rethrown wrappers that carry no information of their own: JS exception class
// names are classification noise, never a stderr source marker.
const CLASS_PREFIX = /^(?:BadRequestError|AuthenticationError|PermissionDeniedError|NotFoundError|ConflictError|UnprocessableEntityError|RateLimitError|InternalServerError|APIConnectionError|APIError|LlmError|Error)\s*:\s*/i
// HTTP status digits ahead of the payload ("400: {...}", "502 <html>…"); the status
// itself is a fact the host keeps next to the code, not part of the reason.
const STATUS_PREFIX = /^(?:(?:HTTP\s*)?\d{3})(?::\s*|\s+)/i
// A screaming-snake token, optionally carrying its status: "INVALID_REQUEST 400: ".
const FOREIGN_PREFIX = /^([A-Z][A-Z0-9_]{2,})(?:\s+(\d{3}))?\s*:\s*/

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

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

// The concise reason inside a JSON error body, or '' when the text holds no parseable
// payload. Truncated JSON (the host slices long messages) still yields its `"message"`.
export function jsonEmbeddedReason(text) {
  const jsonStart = text.search(/[{[]/)
  if (jsonStart < 0 || (jsonStart > 0 && !/[:\s]$/.test(text.slice(0, jsonStart)))) return ''
  const candidate = text.slice(jsonStart)
  try {
    const picked = pickJsonReason(JSON.parse(candidate))
    if (picked !== '') return picked
    return ''
  } catch {
    const match = /"(?:message|msg|detail)"\s*:\s*"((?:[^"\\]|\\.)+)"/.exec(candidate)
    if (match !== null) return decodeJsonString(match[1])
    // The host cut the message mid-string (turns.js keeps 500 characters): the
    // string never closes. Its complete escapes still decode; a half escape drops.
    const cut = /"(?:message|msg|detail)"\s*:\s*"((?:[^"\\]|\\(?:u[0-9a-fA-F]{4}|[^u]))*)(?:\\(?:u[0-9a-fA-F]{0,3})?)?$/.exec(candidate)
    if (cut === null) return ''
    const partial = decodeJsonString(cut[1]).trim()
    return partial === '' ? '' : `${partial}…`
  }
}

const decodeJsonString = (body) => {
  try {
    return JSON.parse(`"${body}"`)
  } catch {
    return body
  }
}

// A gateway error page (nginx/Cloudflare 502/413) reads as its <title>, or as its
// text when there is none. Returns '' for non-HTML text.
// Like a JSON body, the page may follow a prefix that ends in a colon or a space
// ("write EPIPE: <html>…"); the page's words win over the prefix.
export function htmlEmbeddedReason(text) {
  const start = text.search(/<(?:!doctype|html|head|body)\b/i)
  if (start < 0 || (start > 0 && !/[:\s]$/.test(text.slice(0, start)))) return ''
  const page = text.slice(start)
  const title = /<title[^>]*>([^<]+)<\/title>/i.exec(page)?.[1]?.trim()
  return title || stripHtmlTags(page)
}

// Tag-free readable text; a tag the host cut in half drops too.
const stripHtmlTags = text => text.replace(/<[^>]*>/g, ' ').replace(/<[^>]*$/, ' ').replace(/\s+/g, ' ').trim()
const HTML_TAG = /<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/i

const structuredReason = text => jsonEmbeddedReason(text) || htmlEmbeddedReason(text)

// The trailing request-id annotation belongs in Technical details, not the reason.
const stripRequestId = text => text.replace(/\s*[([]\s*(?:request[-_ ]?id|x-request-id)\s*[:=]\s*[^\])]+[)\]]\s*$/i, '')

// Unwraps an embedded payload and strips noise prefixes. `code` is the failure code
// the host already classified: a rethrown copy of it ahead of the payload is noise.
// A foreign screaming-snake token ("CUDA:") only loses its prefix when the remainder
// genuinely unwraps as JSON or HTML — plain-text stderr keeps its source marker.
/**
 * @param {string} rawText
 * @param {{ code?: string }} [options]
 * @returns {string}
 */
export function extractEmbeddedReason(rawText, { code } = {}) {
  let text = rawText.trim()
  if (text === '') return ''
  const exactCode = typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : undefined
  for (let guard = 0; guard < 6 && text !== ''; guard += 1) {
    if (exactCode !== undefined) {
      const own = new RegExp(`^${escapeRegExp(exactCode)}(?:\\s+\\d{3})?\\s*:\\s*`).exec(text)
      if (own !== null) { text = text.slice(own[0].length).trim(); continue }
    }
    const direct = structuredReason(text)
    if (direct !== '') { text = direct; continue }
    const status = STATUS_PREFIX.exec(text)
    if (status !== null) {
      // Bare digits alone are not noise-proof: strip them only when a structured
      // payload or a noise/foreign chain follows, so a sentence that opens with a
      // year-like number keeps it. "502 <html>" and "400 {" always qualify.
      const rest = text.slice(status[0].length)
      if (structuredReason(rest) !== '' || CLASS_PREFIX.test(rest) || FOREIGN_PREFIX.test(rest) || /^\s*</.test(rest)) { text = rest.trim(); continue }
    }
    const klass = CLASS_PREFIX.exec(text)
    if (klass !== null) { text = text.slice(klass[0].length).trim(); continue }
    const foreign = FOREIGN_PREFIX.exec(text)
    if (foreign !== null) {
      const rest = text.slice(foreign[0].length).trim()
      // The prefix carries the rethrown status ("INVALID_REQUEST 400: ") or the
      // remainder unwraps as a structured payload: both make the token noise.
      // Anything else is a stderr source marker and stays ("CUDA: out of memory").
      if (foreign[2] !== undefined || structuredReason(rest) !== '') { text = rest; continue }
    }
    break
  }
  return stripRequestId(text.replace(/\s+/g, ' ')).trim()
}

// The host's own guidance tails of wrapper-built messages. They duplicate the fix the
// card already offers, so extraction drops them; Chinese displays print the localized
// guidance instead (the localization templates append it themselves).
const HOST_GUIDANCE_TAILS = [
  /(?:^|\s+)Pick another model in the Bot's settings\.?\s*$/i,
  /(?:^|\s+)Pick a permission preset for this Session\.?\s*$/i,
]

const dropHostGuidance = (text) => {
  for (const tail of HOST_GUIDANCE_TAILS) {
    if (tail.test(text)) return text.replace(tail, '').trim()
  }
  return text
}

// Truncated or opaque JSON payload with no extractable message/msg/detail field
// (e.g. `400 {"error":{"code":"bad_thing","extra":"...`): never dump raw JSON to UI.
const RAW_JSON_PAYLOAD = /^(?:(?:HTTP\s*)?\d{3}(?::\s*|\s+))?(?:\{|\[(?:\s*\{|\s*"|\s*\]))/i

// The reason inside one host-built local-agent failure message: the wrapper prefix
// stays verbatim, only the embedded detail unwraps, and the host guidance tail drops
// (the card's own fix carries it; localization re-adds its translated copy). Returns
// null when no wrapper matches, so the caller falls back to the plain extraction.
export function extractLocalAgentDetail(message) {
  const stripped = message.trim()
  for (const pattern of LOCAL_AGENT_DETAIL_WRAPPERS) {
    const match = pattern.exec(stripped)
    if (match === null) continue
    const [, prefix, inner] = match
    let cleanedInner = dropHostGuidance(extractEmbeddedReason(inner) || inner.trim().replace(/\s+/g, ' '))
    // Stray markup in a stderr tail reads as its text.
    if (HTML_TAG.test(cleanedInner)) cleanedInner = stripHtmlTags(cleanedInner)
    // A payload with nothing readable left (an opaque or cut JSON body) is junk on a
    // card: the host summary alone stays, without its dangling colon. Bracketed log
    // prefixes like "[Errno 2] ..." or "[ERROR] ..." are plain text and stay intact.
    if (cleanedInner === '' || RAW_JSON_PAYLOAD.test(cleanedInner)) return prefix.replace(/:\s*$/, '').trim()
    // The wrapper's trailing group only ever holds the host guidance tail, which drops
    // like everywhere else: the card's own fix carries it, and Chinese re-adds its copy.
    return `${prefix}${cleanedInner}`.replace(/\s+/g, ' ').trim()
  }
  return null
}

// Generic noise words that explain nothing ("400 Bad Request", "Request failed").
export const GENERIC_NOISE_MESSAGE = /^(?:(?:http\s*)?\d{3}(?:\s*[:\-–]\s*|\s+)?)?(?:bad request|invalid request|payload too large|request entity too large|content too large|internal server error|bad gateway|service unavailable|gateway timeout|forbidden|unauthorized|not found|too many requests|status code(?:\s*\(no body\))?|request failed|the model call failed|unknown error|error)\.?$/i

// Full extraction for one failure message, as the web client's extractProviderReason
// shapes it before localization: local-agent host codes parse their wrapper first,
// everything else unwraps embedded payloads directly. '' means no usable reason.
// Callers localize BEFORE enforcing the length cap, so a host guidance tail never
// survives half-cut to poison the localization match.
/**
 * @param {string} raw
 * @param {{ code?: string, max?: number | false }} [options]
 * @returns {string}
 */
export function extractFailureReason(raw, { code, max = PROVIDER_REASON_MAX } = {}) {
  if (typeof raw !== 'string') return ''
  const text = raw.trim()
  if (text === '') return ''
  let extracted
  if (LOCAL_AGENT_HOST_REASON_CODES.has(code)) {
    const withoutCode = typeof code === 'string'
      ? text.replace(new RegExp(`^${escapeRegExp(code)}(?:\\s+\\d{3})?\\s*:\\s*`), '').trim()
      : text
    extracted = extractLocalAgentDetail(withoutCode) ?? extractEmbeddedReason(withoutCode, { code })
  } else {
    extracted = extractEmbeddedReason(text, { code })
  }
  if (extracted === '' || RAW_JSON_PAYLOAD.test(extracted) || GENERIC_NOISE_MESSAGE.test(extracted) || /^\d{3}\s+status\s+code\b(?:\s*\(no body\))?$/i.test(extracted)) return ''
  return max !== false && extracted.length > max ? `${extracted.slice(0, max - 1).trimEnd()}…` : extracted
}
