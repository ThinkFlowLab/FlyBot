// Small in-memory preload cache for earlier-parts pages during a same-Bot
// segment rollover (e.g. engine switch), so EarlierParts renders immediately with no flash.
const MAX_ENTRIES = 8
const TTL_MS = 10_000
const cache = new Map()

export function primeEarlierPages(sessionId, entries) {
  if (!sessionId || !Array.isArray(entries) || entries.length === 0) return
  cache.delete(sessionId)
  cache.set(sessionId, { entries, at: Date.now() })
  while (cache.size > MAX_ENTRIES) {
    cache.delete(cache.keys().next().value)
  }
}

export function peekEarlierPages(sessionId) {
  if (!sessionId) return null
  const entry = cache.get(sessionId)
  if (!entry) return null
  if (Date.now() - entry.at > TTL_MS) {
    cache.delete(sessionId)
    return null
  }
  return entry.entries
}

export function consumeEarlierPages(sessionId) {
  if (!sessionId) return
  cache.delete(sessionId)
}

export function primeEarlierPage(sessionId, page) {
  if (!sessionId || !page) return
  primeEarlierPages(sessionId, [{ page, cursorUsed: undefined }])
}

export function peekEarlierPage(sessionId) {
  const entries = peekEarlierPages(sessionId)
  return entries?.[0]?.page ?? null
}
