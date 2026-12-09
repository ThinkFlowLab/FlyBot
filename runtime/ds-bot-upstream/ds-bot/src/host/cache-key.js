import { createHash } from 'node:crypto'

const CACHE_KEY_MAX = 64
const ISSUED_KEYS_MAX = 4096
const issuedCacheKeys = new Set()

// Cache keys cross the wire to model providers (prompt_cache_key, session-id,
// x-client-request-id), so they are ALWAYS a one-way digest: a raw session id or
// call id must never leak verbatim into an outbound header, no matter how short.
// Structured tuple encoding keeps namespace boundaries unambiguous even when a
// part itself contains colons; the digest itself carries the namespace label so
// operators can still tell one key family from another without reversing it.
export function stableCacheKey(namespace, ...parts) {
  if (typeof namespace !== 'string' || namespace === '' || parts.some(part => typeof part !== 'string')) return undefined
  const encoded = JSON.stringify([namespace, ...parts])
  const label = namespace.replace(/[^\x21-\x7E]/g, '').replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'cache'
  const prefix = `h:${label}`
  const digest = createHash('sha256').update(encoded).digest('hex').slice(0, CACHE_KEY_MAX - prefix.length - 1)
  const key = `${prefix}:${digest}`
  if (issuedCacheKeys.size >= ISSUED_KEYS_MAX) {
    issuedCacheKeys.delete(issuedCacheKeys.values().next().value)
  }
  issuedCacheKeys.add(key)
  return key
}

export function isIssuedCacheKey(value) {
  return typeof value === 'string' && issuedCacheKeys.has(value)
}
