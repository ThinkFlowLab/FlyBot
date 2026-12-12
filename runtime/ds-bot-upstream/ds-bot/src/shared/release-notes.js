// Pure offline release-notes utilities shared across host, desktop UI, plugin client, and mobile.
import { RELEASE_NOTES } from './release-notes-generated.js'
import { cleanSemver, compareSemver, isNewerRelease, parseSemver } from './semver.js'

export { cleanSemver, compareSemver, isNewerRelease, parseSemver, RELEASE_NOTES }

/**
 * @typedef {{ title: string, body: string, provider?: string, url?: string, ctaLabel?: string, setupLabel?: string }} ReleaseSponsorNote
 * @typedef {{ intro?: string, items: string[], outro?: string, sponsor?: ReleaseSponsorNote } | string[]} ReleaseLocaleNotes
 * @typedef {{ version: string, date?: string, notes: Record<string, ReleaseLocaleNotes | undefined> }} ReleaseNotesEntry
 */

export const SPONSOR_PROVIDER_ID = /^(?=.{1,64}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u

function hasControlChar(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function isValidIpv4(host) {
  const parts = host.split('.')
  if (parts.length !== 4) return false
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/u.test(part)) return false
    if (Number(part) > 255) return false
  }
  return true
}

function isValidIpv6(inner) {
  if (!inner) return false
  const halves = inner.split('::')
  if (halves.length > 2) return false
  const parseSide = (side, allowIpv4Tail) => {
    if (side === '') return []
    const segs = side.split(':')
    const out = []
    for (let i = 0; i < segs.length; i += 1) {
      const seg = segs[i]
      if (allowIpv4Tail && i === segs.length - 1 && seg.includes('.')) {
        if (!isValidIpv4(seg)) return null
        out.push('0', '0')
      } else {
        if (!/^[0-9A-Fa-f]{1,4}$/.test(seg)) return null
        out.push(seg)
      }
    }
    return out
  }
  const left = parseSide(halves[0], halves.length === 1)
  if (left === null) return false
  const right = halves.length === 2 ? parseSide(halves[1], true) : []
  if (right === null) return false
  const total = left.length + right.length
  return halves.length === 2 ? total < 8 : total === 8
}

function isValidHostname(host) {
  if (!host || host.startsWith('.') || host.includes('..')) return false
  const raw = host.endsWith('.') ? host.slice(0, -1) : host
  if (raw === '' || raw.length > 253) return false
  const labels = raw.split('.')
  const last = labels[labels.length - 1]
  // Per WHATWG URL §3.5.3, a host ending in a numeric label is parsed strictly as IPv4.
  if (/^(?:0[Xx][0-9A-Fa-f]+|[0-9]+)$/.test(last)) return isValidIpv4(raw)
  // Restrict hostnames to explicit ASCII LDH labels (no `/iu` Unicode case folding, which
  // would admit U+212A `K` / U+017F `ſ`) so Node, browsers, and React Native 0.88 agree identically.
  for (const label of labels) {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label)) return false
  }
  return true
}

function parseAuthority(authority) {
  if (!authority || authority.includes('@')) return null
  if (authority.startsWith('[')) {
    const match = /^\[([^\]]+)\](?::(\d{1,5}))?$/u.exec(authority)
    if (!match || !isValidIpv6(match[1])) return null
    if (match[2] !== undefined) {
      const port = Number(match[2])
      if (port < 1 || port > 65535) return null
    }
    return authority
  }
  if (authority.includes('[') || authority.includes(']')) return null
  const colonIdx = authority.indexOf(':')
  const host = colonIdx < 0 ? authority : authority.slice(0, colonIdx)
  if (!isValidHostname(host)) return null
  if (colonIdx >= 0) {
    const portStr = authority.slice(colonIdx + 1)
    if (!/^\d{1,5}$/u.test(portStr)) return null
    const port = Number(portStr)
    if (port < 1 || port > 65535) return null
  }
  return authority
}

/**
 * Validate an external https:// URL; rejects non-HTTPS schemes, authority-less forms
 * like `https:example.com`, embedded credentials, invalid hosts/ports, backslashes,
 * control chars, and malformed URLs, returning a canonical absolute URL consistently
 * across Node, browsers, and React Native's URL implementation.
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function safeHttpsUrl(value) {
  if (typeof value !== 'string' || hasControlChar(value)) return undefined
  const trimmed = value.trim()
  if (trimmed.includes('\\') || /\s/u.test(trimmed)) return undefined
  const match = /^[Hh][Tt][Tt][Pp][Ss]:\/\/([^/?#]+)([/?#].*)?$/.exec(trimmed)
  if (!match) return undefined
  const authority = parseAuthority(match[1])
  if (authority === null) return undefined
  const rest = match[2] ?? ''
  const suffix = rest === '' ? '/' : rest.startsWith('/') ? rest : `/${rest}`
  const hashIdx = suffix.indexOf('#')
  const beforeHash = hashIdx >= 0 ? suffix.slice(0, hashIdx) : suffix
  const expectedHash = hashIdx >= 0 ? suffix.slice(hashIdx) : ''
  const queryIdx = beforeHash.indexOf('?')
  const expectedSearch = queryIdx >= 0 ? beforeHash.slice(queryIdx) : ''
  let originUrl
  try {
    // Validate the authority alone first so shims like React Native's URL cannot misparse
    // an `@` in the path/query (e.g. `https://modelgo.ai/a@b`) as embedded credentials.
    originUrl = new URL(`https://${authority}/`)
  } catch {
    return undefined
  }
  if (originUrl.protocol !== 'https:' || originUrl.hostname === '') return undefined
  if ((originUrl.username ?? '') !== '' || (originUrl.password ?? '') !== '') return undefined
  const base = originUrl.href.endsWith('/') ? originUrl.href.slice(0, -1) : originUrl.href
  const canonical = `${base}${suffix}`
  try {
    const parsed = new URL(canonical)
    if (
      parsed.protocol === 'https:'
      && parsed.hostname === originUrl.hostname
      && (parsed.username ?? '') === ''
      && (parsed.password ?? '') === ''
      && (parsed.search ?? '') === expectedSearch
      && (parsed.hash ?? '') === expectedHash
      && !(queryIdx >= 0 && !beforeHash.endsWith('/') && parsed.href.includes('/#'))
    ) {
      return parsed.href
    }
  } catch {
    // Fall through to authority-validated reconstruction for shims with path/query quirks.
  }
  return canonical
}

function normalizeSponsorValue(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const title = typeof raw.title === 'string' && raw.title.trim() !== '' ? raw.title.trim() : undefined
  const body = typeof raw.body === 'string' && raw.body.trim() !== '' ? raw.body.trim() : undefined
  if (!title || !body) return undefined
  const provider = typeof raw.provider === 'string' && SPONSOR_PROVIDER_ID.test(raw.provider.trim())
    ? raw.provider.trim()
    : undefined
  const url = safeHttpsUrl(raw.url)
  const ctaLabel = typeof raw.ctaLabel === 'string' && raw.ctaLabel.trim() !== '' ? raw.ctaLabel.trim() : undefined
  const setupLabel = typeof raw.setupLabel === 'string' && raw.setupLabel.trim() !== '' ? raw.setupLabel.trim() : undefined
  return {
    title,
    body,
    ...(provider ? { provider } : {}),
    ...(url ? { url } : {}),
    ...(ctaLabel ? { ctaLabel } : {}),
    ...(setupLabel ? { setupLabel } : {}),
  }
}

/**
 * Look up one release entry by normalized SemVer.
 * Exact matches always win; prerelease builds (e.g. `0.4.10-alpha.4`) fall back to their
 * base release entry (`0.4.10`) when no prerelease-specific entry is authored.
 * @param {string | null | undefined} version
 * @param {ReadonlyArray<ReleaseNotesEntry>} [releases]
 * @returns {ReleaseNotesEntry | null}
 */
export function getReleaseEntry(version, releases = RELEASE_NOTES) {
  const parsed = parseSemver(version)
  if (parsed === null || !Array.isArray(releases)) return null
  const exact = releases.find(entry => cleanSemver(entry?.version) === parsed.clean)
  if (exact) return exact
  if (parsed.pre !== null) {
    const base = `${parsed.major}.${parsed.minor}.${parsed.patch}`
    return releases.find(entry => cleanSemver(entry?.version) === base) ?? null
  }
  return null
}

/**
 * Determine whether the current release should be shown automatically after an upgrade.
 * - Unknown current version -> []
 * - Existing install upgrading from before lastSeenVersion existed (`lastSeenVersion == null`),
 *   or upgrading from any older version (`lastSeenVersion < current`):
 *   return `[current]` when the current release has bundled notes (never pile older versions).
 * - Consecutive prereleases of the same release cycle that both fall back to the same base
 *   entry (e.g. `0.4.10-alpha.4` -> `0.4.10-alpha.5` both reading `0.4.10`) do not re-pop the
 *   identical dialog automatically; an exact prerelease entry or final stable promotion still shows.
 * - Same version, build-metadata-only change, or downgrade (`lastSeenVersion >= current`): [].
 * @param {{ current?: string | null, lastSeenVersion?: string | null, releases?: ReadonlyArray<ReleaseNotesEntry> }} [options]
 * @returns {string[]}
 */
export function pendingReleaseVersions({ current, lastSeenVersion = null, releases = RELEASE_NOTES } = {}) {
  const curParsed = parseSemver(current)
  if (curParsed === null || !Array.isArray(releases) || releases.length === 0) return []
  const cur = curParsed.clean
  const seen = lastSeenVersion === null || lastSeenVersion === undefined || lastSeenVersion === ''
    ? null
    : cleanSemver(lastSeenVersion)

  if (seen !== null && compareSemver(cur, seen) <= 0) return []

  const match = getReleaseEntry(cur, releases)
  if (!match) return []

  if (seen !== null && curParsed.pre !== null && cleanSemver(match.version) !== cur) {
    const seenMatch = getReleaseEntry(seen, releases)
    if (seenMatch !== null && cleanSemver(seenMatch.version) === cleanSemver(match.version)) {
      return []
    }
  }

  return [cur]
}

function normalizeNoteValue(value) {
  if (Array.isArray(value)) {
    const items = value.filter(item => typeof item === 'string' && item.trim() !== '')
    return items.length > 0 ? { items } : null
  }
  if (value !== null && typeof value === 'object' && Array.isArray(value.items)) {
    const items = value.items.filter(item => typeof item === 'string' && item.trim() !== '')
    if (items.length === 0) return null
    const intro = typeof value.intro === 'string' && value.intro.trim() !== '' ? value.intro.trim() : undefined
    const outro = typeof value.outro === 'string' && value.outro.trim() !== '' ? value.outro.trim() : undefined
    const sponsor = normalizeSponsorValue(value.sponsor)
    return {
      ...(intro ? { intro } : {}),
      items,
      ...(outro ? { outro } : {}),
      ...(sponsor ? { sponsor } : {}),
    }
  }
  return null
}

/**
 * Pick localized release notes with deterministic fallback:
 * - `zh-TW` / `zh-HK` / `zh-MO` / `zh-Hant` -> `zh-TW` -> `zh` -> `en`
 * - `zh` / `zh-CN` / `zh-Hans` -> `zh` -> `en`
 * - Other locales -> exact -> base language -> `en` -> first available locale
 */
export function selectReleaseNotes(entry, locale = 'en') {
  const notes = entry?.notes
  if (notes === null || typeof notes !== 'object') return null

  const byLower = new Map()
  for (const [key, val] of Object.entries(notes)) {
    const normalized = normalizeNoteValue(val)
    if (normalized !== null) byLower.set(key.toLowerCase(), { locale: key, ...normalized })
  }
  if (byLower.size === 0) return null

  const raw = String(locale ?? 'en').trim().toLowerCase().replace(/_/gu, '-')
  const candidates = []
  if (raw === 'zh-tw' || raw === 'zh-hk' || raw === 'zh-mo' || raw === 'zh-hant' || raw.startsWith('zh-hant-')) {
    candidates.push('zh-tw', 'zh', 'en')
  } else if (raw === 'zh' || raw === 'zh-cn' || raw === 'zh-sg' || raw === 'zh-hans' || raw.startsWith('zh-hans-')) {
    candidates.push('zh', 'en')
  } else {
    if (raw) candidates.push(raw)
    const base = raw.split('-')[0]
    if (base && base !== raw) candidates.push(base)
    candidates.push('en')
  }

  for (const candidate of candidates) {
    const hit = byLower.get(candidate)
    if (hit !== undefined) {
      return {
        ...hit,
        exact: candidate === raw || (candidate === 'zh' && (raw === 'zh' || raw === 'zh-cn' || raw === 'zh-hans')),
      }
    }
  }
  const first = byLower.values().next().value
  return first ? { ...first, exact: false } : null
}
