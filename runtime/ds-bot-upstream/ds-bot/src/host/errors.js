// Shared error classification for host channel endpoints and session-follow streams.

// Programming and file system errors are DS Bot's own faults, logged with their stack;
// any other error is a refusal whose message is meant for the user.
export function isInternalError(error) {
  return error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError
    || error instanceof SyntaxError || (typeof error?.code === 'string' && /^E[A-Z_]+$/.test(error.code))
}

export function errorCode(error) {
  if (typeof error?.code === 'string' && error.code.startsWith('bot/')) return error.code
  return isInternalError(error) ? 'bot/internal' : 'bot/refused'
}
