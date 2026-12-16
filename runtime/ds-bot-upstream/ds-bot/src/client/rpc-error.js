// Structured transport and delivery-phase classification for unary client RPCs.
// Distinguishes failures guaranteed to happen before host acceptance (`not-delivered`)
// from ambiguous mid-flight / response-loss faults (`delivered-unknown`) so callers
// never blindly retry non-idempotent sends and the UI can surface clear recovery actions.

export const DELIVERY_PHASE = Object.freeze({
  NOT_DELIVERED: 'not-delivered',
  DELIVERED_UNKNOWN: 'delivered-unknown',
})

export const TRANSPORT_ERROR_CODES = new Set([
  'NETWORK',
  'HTTP_408',
  'HTTP_500',
  'HTTP_502',
  'HTTP_503',
  'HTTP_504',
  'gateway/internal',
  'gateway/timeout',
  'gateway/unavailable',
  'bot/network',
])

const SERVER_HTTP_ERROR_CODE = /^HTTP_5\d\d$/

export function isAbortError(error) {
  return Boolean(error && error.name === 'AbortError')
}

export function isTransportFailure(error) {
  if (!error || isAbortError(error)) return false
  if (error.transport === true) return true
  const code = typeof error.code === 'string' ? error.code : ''
  return TRANSPORT_ERROR_CODES.has(code) || SERVER_HTTP_ERROR_CODE.test(code)
}

export function deliveryPhaseOf(error) {
  if (isAbortError(error)) return DELIVERY_PHASE.NOT_DELIVERED
  if (error?.phase === DELIVERY_PHASE.NOT_DELIVERED || error?.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN) {
    return error.phase
  }
  if (error?.code === 'bot/unavailable' || error?.code === 'bot/internal') return DELIVERY_PHASE.DELIVERED_UNKNOWN
  if (isTransportFailure(error)) return DELIVERY_PHASE.DELIVERED_UNKNOWN
  return DELIVERY_PHASE.NOT_DELIVERED
}

export function classifyRpcFailure(error) {
  if (isAbortError(error)) {
    return { code: null, transport: false, phase: DELIVERY_PHASE.NOT_DELIVERED, aborted: true }
  }
  const code = typeof error?.code === 'string' && error.code !== '' ? error.code : null
  const transport = isTransportFailure(error)
  const phase = deliveryPhaseOf(error)
  return { code, transport, phase }
}
