// Live file-session registry for Canvas/Reader tabs. Kept free of React and of the
// host read/preview hooks so team-core can drop a tab without pulling those into the
// desktop cold-start graph. The Map is the same one side-file-source.js fills.
const sessions = new Map()
export const KEY_SEP = '\u0001'
export const sessionKey = tab => `${tab.sessionId ?? ''}${KEY_SEP}${tab.key}`

export function sessionAt(key) {
  return sessions.get(key)
}

export function rememberSession(key, session) {
  sessions.set(key, session)
  return session
}

// Closing a tab drops the reading state of that tab in its own conversation only: the
// same file open in another conversation keeps what it read and what was reviewed.
export function dropSession(tabKey, sessionId) {
  const own = key => key.endsWith(`${KEY_SEP}${tabKey}`) && (sessionId === undefined || key.startsWith(`${sessionId}${KEY_SEP}`))
  for (const key of [...sessions.keys()]) {
    if (own(key)) { sessions.get(key)?.stop(); sessions.delete(key) }
  }
}
