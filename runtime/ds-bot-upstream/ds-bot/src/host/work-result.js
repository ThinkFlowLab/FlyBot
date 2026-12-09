// Canonical terminal work result text shared by live settlement, restart recovery,
// manual close/cancel paths, and invariant sweeps so user-facing formats cannot drift.

export function terminalWorkContinuation(grandAsker) {
  return grandAsker === undefined ? '' : ` · for the work ${grandAsker} asked you for; your answer goes to ${grandAsker} once everything you handed on is back`
}

export function terminalWorkHeader({ outcome, workRef, senderName, grandAsker }) {
  const tag = workRef ? ` #${workRef}` : ''
  const actor = senderName === undefined || senderName === '' ? '' : ` · ${senderName}`
  const goesOn = terminalWorkContinuation(grandAsker)
  if (outcome === 'done') {
    return `[Work${tag} completed by ${senderName ?? 'The other Bot'} · closed${goesOn}; reply [PASS] if nothing needs to be told to the user]`
  }
  if (outcome === 'failed') return `[Work${tag} failed${actor}]`
  return `[Work${tag} stopped${actor}]`
}

export function terminalFailureDetail(failure) {
  return failure?.code
    ? ` (${failure.code}${failure.message ? `: ${failure.message}` : ''})`
    : ''
}

export function terminalWorkFallbackBody({ outcome, senderName = 'The other Bot', failure }) {
  if (outcome === 'failed') return `${senderName} could not complete this work${terminalFailureDetail(failure)}.`
  if (outcome === 'stopped') return `${senderName} was stopped before this work finished.`
  return ''
}

export function terminalWorkResultText({
  outcome,
  workRef,
  senderName,
  grandAsker,
  body,
  failure,
  includeBody = outcome === 'done',
  fallbackBody,
}) {
  const header = terminalWorkHeader({ outcome, workRef, senderName, grandAsker })
  if (outcome === 'done') {
    return typeof body === 'string' && body !== '' ? `${header}\n${body}` : header
  }
  const text = includeBody && typeof body === 'string' && body !== ''
    ? body
    : (fallbackBody ?? terminalWorkFallbackBody({ outcome, senderName, failure }))
  return `${header}\n${text}`
}
