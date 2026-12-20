export function newSendRequestId() {
  return globalThis.crypto?.randomUUID?.() ?? `send-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export function updateSendRequest(request, error) {
  const details = error?.details
  if (error?.code !== 'bot/unavailable' || typeof details?.requestId !== 'string' || details.requestId.trim() === '') return false
  request.requestId = details.requestId
  return true
}

export async function sendDraft(send, draft, sessionId, text) {
  const previous = draft.current
  const request = previous?.sessionId === sessionId && previous.text === text
    ? previous
    : { sessionId, text, requestId: newSendRequestId() }
  draft.current = request
  await send(sessionId, text, { request })
  if (draft.current === request) draft.current = null
}
