// Failure codes where starting a clean conversation part cannot fix the underlying
// cause (credentials, account sign-in, balance/quota, missing local agent or model,
// invalid config, client upgrade, or explicit loop/switch pauses).
export const NON_CONSECUTIVE_RECOVERY_CODES = new Set([
  'MISSING_CREDENTIAL',
  'INVALID_CREDENTIAL',
  'AUTH',
  'HTTP_401',
  'HTTP_403',
  'ACCOUNT_SIGN_IN_REQUIRED',
  'ACCOUNT_SIGNED_OUT',
  'ACCOUNT_TOKEN_INVALID',
  'QUOTA',
  'ACCOUNT_QUOTA',
  'LOCAL_AGENT_QUOTA',
  'LOCAL_AGENT_SIGNIN',
  'LOCAL_AGENT_MISSING',
  'NO_ADAPTER',
  'UNKNOWN_MODEL',
  'MODEL_UNSUPPORTED',
  'INVALID_CONFIG',
  'CLIENT_UPGRADE_REQUIRED',
  'TURN_PAUSED_LOOP',
  'TURN_PAUSED_SWITCH_LIMIT',
])

export function isConsecutiveRecoverableCode(code, status) {
  if (typeof code !== 'string' || code === '' || NON_CONSECUTIVE_RECOVERY_CODES.has(code)) return false
  const numeric = status === undefined || status === null ? NaN : Number(status)
  if (numeric === 401 || numeric === 402) return false
  if (numeric === 403 && code !== 'CONTENT_POLICY' && code !== 'CONTENT_REFUSED') return false
  return true
}
