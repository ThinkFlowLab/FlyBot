const HIGHLIGHT_MS = 1800
const HIGHLIGHT_CLASS = 'bt-message-jump'

const hasMessageId = target => typeof target?.messageId === 'string' && target.messageId !== ''

export const messageJumpTarget = (sessionId, target) => (Number.isInteger(target?.turn) || hasMessageId(target))
  && !(target.group && target.synthetic && !hasMessageId(target))
  ? {
    sessionId,
    ...(Array.isArray(target?.sessionIds) && target.sessionIds.length > 0 ? { sessionIds: target.sessionIds } : {}),
    ...(Number.isInteger(target?.turn) ? { turn: target.turn } : {}),
    snippet: target.snippet,
    synthetic: target.synthetic === true,
    role: target.role,
    ...(target.group ? { group: true } : {}),
    ...(hasMessageId(target) ? { messageId: target.messageId } : {}),
  }
  : null

export const messageAnchor = (sessionId, turn, role, messageId, messageIds) => sessionId !== undefined
  ? {
    'data-bt-message-session': sessionId,
    'data-bt-message-turn': Number.isInteger(turn) ? turn : undefined,
    'data-bt-message-role': role,
    'data-bt-message-id': messageId,
    ...(Array.isArray(messageIds) && messageIds.length > 1 ? { 'data-bt-message-ids': messageIds.join(' ') } : {}),
  }
  : undefined

export const sessionEventMessageId = seq => Number.isInteger(seq) ? `event:${seq}` : undefined

const normalized = text => String(text ?? '').replace(/\s+/g, '').toLowerCase()
const rowMatchesMessageId = (row, messageId) => row.getAttribute('data-bt-message-id') === messageId
  || (row.getAttribute('data-bt-message-ids')?.split(' ').includes(messageId) ?? false)

export function findMessageRow(root, { sessionId, sessionIds, turn, snippet, synthetic, role, group, messageId }, allowFallback = true) {
  const selector = messageId ? '[data-bt-message-id]'
    : synthetic ? '[data-bt-message-session]' : `[data-bt-message-turn="${turn}"]`
  const allowedSessions = Array.isArray(sessionIds) && sessionIds.length > 0
    ? new Set([sessionId, ...sessionIds])
    : null
  const rows = [...(root?.querySelectorAll(selector) ?? [])]
    .filter((row) => {
      const rowSession = row.getAttribute('data-bt-message-session')
      return allowedSessions ? allowedSessions.has(rowSession) : rowSession === sessionId
    })
  const preferred = role === undefined ? rows : rows.filter(row => row.getAttribute('data-bt-message-role') === role)
  if (messageId) return preferred.find(row => rowMatchesMessageId(row, messageId))
  if (group) return synthetic ? undefined : preferred[0]
  const match = normalized(snippet).replace(/^…/, '')
  const matches = match ? preferred.filter(row => normalized(row.textContent).includes(match)) : []
  if (synthetic) return matches.length === 1 ? matches[0] : undefined
  return matches[0] ?? (allowFallback ? (preferred[0] ?? rows[0]) : undefined)
}

const highlights = new WeakMap()

export function highlightMessage(row, onClear) {
  highlights.get(row)?.()
  row.scrollIntoView({ block: 'center', behavior: 'instant' })
  row.classList.add(HIGHLIGHT_CLASS)
  const clear = () => {
    clearTimeout(timer)
    row.classList.remove(HIGHLIGHT_CLASS)
    highlights.delete(row)
    onClear?.()
  }
  const timer = setTimeout(clear, HIGHLIGHT_MS)
  highlights.set(row, clear)
}

const jumps = new WeakMap()

/**
 * Cancel the in-flight jump scheduled for this root, if any.
 * @param {object} root
 */
export function cancelJumpToMountedMessage(root) {
  jumps.get(root)?.()
}

/**
 * Poll briefly for a message row after navigation. One root has at most one in-flight
 * jump: a newer jump cancels the older one, and the returned cancel function stops every
 * later DOM query immediately.
 * @returns {() => void} cancel the jump
 */
export function jumpToMountedMessage(root, target, currentSession, isCurrent) {
  if (root !== null && typeof root === 'object') cancelJumpToMountedMessage(root)
  const started = Date.now()
  let timer = 0
  let cancelled = false
  const cancel = () => {
    if (cancelled) return
    cancelled = true
    clearTimeout(timer)
    if (root !== null && typeof root === 'object' && jumps.get(root) === cancel) jumps.delete(root)
  }
  const finish = () => {
    if (root !== null && typeof root === 'object' && jumps.get(root) === cancel) jumps.delete(root)
  }
  const find = () => {
    if (cancelled) return
    if (!isCurrent() || Date.now() - started >= 2000) { finish(); return }
    const row = currentSession() === target.sessionId ? findMessageRow(root, target) : undefined
    if (row) { highlightMessage(row); finish(); return }
    if (!cancelled) timer = setTimeout(find, 50)
  }
  if (root !== null && typeof root === 'object') jumps.set(root, cancel)
  timer = setTimeout(find, 0)
  return cancel
}

export function messageJumpStep({ row, waiting, failed, cursor }, triedCursors) {
  if (row) return 'found'
  if (waiting) return 'wait'
  if (failed || cursor == null || triedCursors.has(cursor)) return 'stop'
  return 'load'
}
