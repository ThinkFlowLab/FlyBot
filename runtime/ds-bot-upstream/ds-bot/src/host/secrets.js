// Secrets: keys the user types into a card for a Bot. A value lives only in
// secrets.json (mode 600) and in this process; Bots use it as $DSH_SECRET_<NAME> in
// their shell, tool results lose it before they are saved, and every model request
// has it replaced by [secret:<NAME>] before it leaves.
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, copyFileSync, readFileSync, statSync } from 'node:fs'
import { chmod, mkdir, unlink } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { approveEscalation, ESCALATION_TARGETS, validateEscalationArgs } from '@deepseek-ai/dsh-sandbox'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { carryPrefixReusableCompaction } from './cache-prefix.js'
import { VAULT_SHELL_TOOL } from './constants.js'
import { secretWaitTargetOf, TERMINAL_WORK_STATUSES } from './coordination-db.js'
import { lookupExecutableTool } from './dsh-tools-compat.js'
import { cleanPassphrase, decryptSecrets, encryptSecrets, isEncryptedSecretsFile, passphraseFromEnv } from './secrets-crypto.js'
import { createSecretRefs, hashShellValue, shellFileKey } from './secret-refs.js'
import { createDefaultProviderRegistry } from './secret-providers/registry.js'
import { createSecretResolver } from './secret-providers/resolver.js'
import { serviceOf } from './services.js'
import { replaceFile, syncDir, syncDirRequired, writeFileFlushed } from './files.js'
import { output } from './tools.js'

export const GROUP_SCHEDULE_LOCKED = 'The vault is locked or unavailable. Open Settings → Secrets before scheduling a group message.'

export const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/
export const ENV_PREFIX = 'DSH_SECRET_'
export const ENV_FILE_PREFIX = 'DSH_SECRET_FILE_'
// A short value (a PIN, a short password) would also hit ordinary words if it were
// replaced wherever it appears, so below WHOLE_VALUE it is replaced only where it
// stands alone: no letter or digit right before or after it.
export const MIN_VALUE = 4
export const WHOLE_VALUE = 8
export const MAX_VALUE = 16384
const MAX_REQUESTS = 20
const MAX_EPHEMERAL_REDACTIONS = 256
const USED_SAVE_MS = 5000
const DELIVERIES = new Set(['vault', 'ref', 'file'])
const SHELL_ENV_TOOLS = new Set(['bash', 'pwsh', 'terminal_open', 'terminal_send', VAULT_SHELL_TOOL])

export const envName = name => `${ENV_PREFIX}${name}`

const canonicalMetaValue = (value) => {
  if (Array.isArray(value)) return value.map(canonicalMetaValue)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = canonicalMetaValue(value[key])
    return out
  }
  return value ?? null
}

// Non-plaintext SHA-256 digest of external secret metadata (excluding `lastUsedAt`) so
// both `delivery.js` and `capabilities.js` invalidate cached preparations across
// reference/config/status changes and `invalidateExternal` refreshes while the secret
// value itself remains `undefined`.
export function externalSecretMetaDigest(view, secretProviders, refreshVersion = null) {
  if (view?.kind !== 'external') return null
  const providerId = typeof view.providerId === 'string' ? view.providerId : null
  const providerConfig = providerId !== null
    && secretProviders !== null
    && typeof secretProviders === 'object'
    && Object.hasOwn(secretProviders, providerId)
    ? secretProviders[providerId]
    : null
  return createHash('sha256').update(JSON.stringify([
    providerId,
    typeof view.reference === 'string' ? view.reference : null,
    view.updatedAt ?? null,
    typeof view.externalStatus === 'string' ? view.externalStatus : null,
    typeof view.externalError === 'string' ? view.externalError : null,
    canonicalMetaValue(providerConfig),
    canonicalMetaValue(refreshVersion),
  ])).digest('hex')
}
export const envFileName = name => `${ENV_FILE_PREFIX}${name}`
const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// Injection is intentionally literal: the variable name must appear in the executed
// shell command string. Scripts that reference it only internally or build the name
// indirectly are not auto-injected.
export const secretKeyReferenced = (command, key, { caseInsensitive = false } = {}) => typeof command === 'string' && command !== ''
  && new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(key)}(?![A-Za-z0-9_])`, caseInsensitive ? 'i' : '').test(command)
export const canUse = (secret, botId) => secret !== undefined && botId !== undefined
  && (secret.scope === 'all' || (Array.isArray(secret.scope) && secret.scope.includes(botId)))

export function normalizeName(raw) {
  return String(raw ?? '').trim().replace(/^\$(env:)?/i, '').replace(/^DSH_SECRET_/i, '').replace(/[\s-]+/g, '_').toUpperCase()
}

// encodeURIComponent leaves ' as is, but new URL() turns it into %27 in a query, so the
// URL sent out would hold a form the redactor does not know. Encoding these characters
// too keeps the sent URL equal to the text the redactor looks for.
export const encodeUrlComponent = value => encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())

const WORD_CHAR = /^[\p{L}\p{N}]$/u
const prevCodePoint = (text, index) => {
  if (index <= 0) return ''
  const code = text.codePointAt(index - 1)
  if (code >= 0xDC00 && code <= 0xDFFF && index >= 2) {
    const pair = text.codePointAt(index - 2)
    if (pair >= 0x10000) return String.fromCodePoint(pair)
  }
  return String.fromCodePoint(code)
}
const nextCodePoint = (text, index) => (index >= text.length ? '' : String.fromCodePoint(text.codePointAt(index)))
const isWordChar = char => char !== '' && WORD_CHAR.test(char)

const findNextMatch = (text, [needle, , short], from) => {
  let at = from
  while (at <= text.length - needle.length) {
    const pos = text.indexOf(needle, at)
    if (pos === -1) return -1
    const before = prevCodePoint(text, pos)
    const after = nextCodePoint(text, pos + needle.length)
    if (!short || (!isWordChar(before) && !isWordChar(after) && (short !== 'name' || (before !== '_' && after !== '_')))) {
      return pos
    }
    at = pos + 1
  }
  return -1
}

// One function that replaces every known value in a string, longest first so a value
// that contains another is replaced whole. JSON-escaped, URL-encoded, CRLF/LF, and
// space-folded multiline forms are covered too. Pure literal scanning avoids V8's
// 32 KiB RegExp atom limit and keeps secret text out of SyntaxError messages.
export function redactor(entries, { anonymous = false, metadata = [] } = {}) {
  const pairs = []
  const minLength = anonymous ? 1 : MIN_VALUE
  const add = (seen, variant, label, short, priority) => {
    if (variant.length < minLength || seen.has(variant)) return
    seen.add(variant)
    pairs.push([variant, label, !anonymous && short, priority])
  }
  const addEncoded = (seen, raw, label, short, priority) => {
    add(seen, raw, label, short, priority)
    const escaped = JSON.stringify(raw).slice(1, -1)
    if (escaped !== raw) add(seen, escaped, label, short, priority)
    // encodeURIComponent throws on a lone surrogate; such a value cannot sit in a URL anyway.
    const encoded = raw.isWellFormed() ? encodeUrlComponent(raw) : raw
    if (encoded !== raw && encoded !== escaped) add(seen, encoded, label, short, priority)
  }
  for (const { name, value } of entries) {
    if (typeof value !== 'string' || value.length < minLength) continue
    const label = anonymous ? '[secret]' : `[secret:${name}]`
    const multiline = /[\r\n]/.test(value)
    const lf = multiline ? value.replace(/\r\n?/g, '\n') : value
    const short = lf.length < WHOLE_VALUE
    const seen = new Set()
    addEncoded(seen, value, label, short, 0)
    // Cover trailing-newline-stripped and trimmed forms too (e.g. file-delivered
    // secrets with leading whitespace and trailing `\n` when POSIX command
    // substitution `$(cat "$file")` strips only trailing newlines).
    const withoutTrailingNewlines = lf.replace(/\n+$/, '')
    if (withoutTrailingNewlines !== lf && withoutTrailingNewlines.length >= MIN_VALUE) {
      addEncoded(seen, withoutTrailingNewlines, label, withoutTrailingNewlines.length < WHOLE_VALUE, 0)
    }
    const trimmed = lf.trim()
    if (trimmed !== lf && trimmed.length >= MIN_VALUE) {
      addEncoded(seen, trimmed, label, trimmed.length < WHOLE_VALUE, 0)
    }
    if (multiline) {
      const crlf = lf.replace(/\n/g, '\r\n')
      addEncoded(seen, lf, label, short, 0)
      addEncoded(seen, crlf, label, short, 0)
      if (withoutTrailingNewlines !== lf && withoutTrailingNewlines.includes('\n') && withoutTrailingNewlines.length >= MIN_VALUE) {
        addEncoded(seen, withoutTrailingNewlines.replace(/\n/g, '\r\n'), label, withoutTrailingNewlines.length < WHOLE_VALUE, 0)
      }
      // Unquoted shell expansion (`echo $DSH_SECRET_NAME`) and single-line logs fold
      // line breaks into spaces; cover those when long enough not to hit ordinary prose.
      const spaced = lf.replace(/\n/g, ' ')
      if (spaced.length >= WHOLE_VALUE) addEncoded(seen, spaced, label, false, 1)
      const collapsed = lf.replace(/\s+/g, ' ').trim()
      if (collapsed.length >= WHOLE_VALUE) addEncoded(seen, collapsed, label, false, 1)
    }
  }
  for (const { name, purpose } of metadata) {
    if (name) {
      for (const token of [name, envName(name), envFileName(name)]) {
        pairs.push([token, '[secret]', 'name', 0])
      }
    }
    if (purpose) addEncoded(new Set(), purpose, '[secret]', false, 0)
  }
  // Longest first; when two secrets share a variant of equal length, exact forms win over
  // synthetic space-folded forms.
  pairs.sort((a, b) => b[0].length - a[0].length || a[3] - b[3])
  if (pairs.length === 0) return Object.assign(text => text, { pendingAt: text => text.length })
  const seenNeedles = new Set()
  const unique = []
  const byFirstChar = new Map()
  let minNeedleLen = Infinity
  let maxNeedleLen = 0
  for (const [needle, label, short] of pairs) {
    if (seenNeedles.has(needle)) continue
    seenNeedles.add(needle)
    const entry = [needle, label, short]
    unique.push(entry)
    const len = needle.length
    if (len < minNeedleLen) minNeedleLen = len
    if (len > maxNeedleLen) maxNeedleLen = len
    const code = needle.charCodeAt(0)
    let bucket = byFirstChar.get(code)
    if (bucket === undefined) {
      bucket = []
      byFirstChar.set(code, bucket)
    }
    bucket.push(needle)
  }
  const mask = (text) => {
    if (typeof text !== 'string') return text
    const textLen = text.length
    if (textLen < minNeedleLen) return text
    const hits = []
    for (let i = 0; i < unique.length; i += 1) {
      const entry = unique[i]
      if (entry[0].length <= textLen && text.includes(entry[0])) hits.push(entry)
    }
    if (hits.length === 0) return text
    const positions = hits.map(entry => findNextMatch(text, entry, 0))
    let out = ''
    let cursor = 0
    while (true) {
      let bestIndex = -1
      let bestPos = Infinity
      for (let i = 0; i < hits.length; i += 1) {
        const pos = positions[i]
        // `hits` is ordered longest-first (and exact before folded), so `<` picks the
        // earliest match and breaks ties by longest / highest priority.
        if (pos !== -1 && pos < bestPos) {
          bestPos = pos
          bestIndex = i
        }
      }
      if (bestIndex === -1) break
      const [needle, label] = hits[bestIndex]
      out += text.slice(cursor, bestPos) + label
      cursor = bestPos + needle.length
      for (let i = 0; i < hits.length; i += 1) {
        if (positions[i] !== -1 && positions[i] < cursor) {
          positions[i] = findNextMatch(text, hits[i], cursor)
        }
      }
    }
    return cursor === 0 ? text : out + text.slice(cursor)
  }
  const suffixMatchesPrefix = (needle, text, start, rem) => {
    for (let k = 1; k < rem; k += 1) {
      if (needle.charCodeAt(k) !== text.charCodeAt(start + k)) return false
    }
    return true
  }
  mask.pendingAt = text => {
    const textLen = text.length
    let hold = textLen
    const start = Math.max(0, textLen - maxNeedleLen)
    outer: for (let i = start; i < textLen; i += 1) {
      const bucket = byFirstChar.get(text.charCodeAt(i))
      if (bucket === undefined) continue
      const rem = textLen - i
      for (let b = 0; b < bucket.length; b += 1) {
        const needle = bucket[b]
        if (needle.length >= rem && suffixMatchesPrefix(needle, text, i, rem)) {
          hold = i
          break outer
        }
      }
    }
    // When no needle prefix matches any suffix of `text`, no complete needle can end at
    // or cross `textLen` either (any exact match ending at `textLen` would have matched above).
    if (hold === textLen) return hold
    // A complete match can overlap the withheld suffix. Do not emit its prefix.
    while (hold > 0) {
      const scanStart = Math.max(0, hold - maxNeedleLen + 1)
      let nextHold = hold
      overlap: for (let i = scanStart; i < hold; i += 1) {
        const bucket = byFirstChar.get(text.charCodeAt(i))
        if (bucket === undefined) continue
        const minSpan = hold - i
        for (let b = 0; b < bucket.length; b += 1) {
          const needle = bucket[b]
          // Strictly cross `hold` (`i + needle.length > hold`), matching `i >= hold - needle.length + 1`.
          if (needle.length > minSpan && text.startsWith(needle, i)) {
            nextHold = i
            break overlap
          }
        }
      }
      if (nextHold === hold) break
      hold = nextHold
    }
    return hold
  }
  return mask
}

export function streamVaultText(getMask) {
  const pending = new Map()
  return (chunk, attempt = '') => {
    const key = `${attempt}:${chunk.index}`
    const mask = getMask()
    if (mask === undefined) {
      const prefix = pending.get(key)
      pending.delete(key)
      return prefix !== undefined && (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta')
        ? { ...chunk, text: prefix + chunk.text } : chunk
    }
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
      const text = (pending.get(key) ?? '') + chunk.text
      const cut = mask.pendingAt?.(text) ?? text.length
      if (cut < text.length) pending.set(key, text.slice(cut))
      else pending.delete(key)
      return { ...chunk, text: mask(text.slice(0, cut)) }
    }
    if (chunk.type === 'block-end' && (chunk.block?.type === 'text' || chunk.block?.type === 'reasoning')) {
      pending.delete(key)
      return { ...chunk, block: { ...chunk.block, text: mask(chunk.block.text) } }
    }
    return chunk
  }
}

// Returns the same reference when nothing changed, so callers can tell cheaply.
export function redactDeep(value, redact) {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) {
    let next = null
    for (let i = 0; i < value.length; i += 1) {
      if (!(i in value)) continue
      const item = value[i]
      const replaced = redactDeep(item, redact)
      if (next !== null) {
        next[i] = replaced
      } else if (replaced !== item) {
        next = []
        next.length = value.length
        for (let j = 0; j < i; j += 1) {
          if (j in value) next[j] = value[j]
        }
        next[i] = replaced
      }
    }
    return next ?? value
  }
  if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    let next = null
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue
      const item = value[key]
      const replaced = redactDeep(item, redact)
      if (next !== null) {
        Object.defineProperty(next, key, { value: replaced, enumerable: true, configurable: true, writable: true })
      } else if (replaced !== item) {
        next = {}
        for (const prev in value) {
          if (prev === key) break
          if (Object.hasOwn(value, prev)) Object.defineProperty(next, prev, { value: value[prev], enumerable: true, configurable: true, writable: true })
        }
        Object.defineProperty(next, key, { value: replaced, enumerable: true, configurable: true, writable: true })
      }
    }
    return next ?? value
  }
  return value
}

export function install(rt) {
  const { ctx, home, state } = rt
  const path = join(home, 'secrets.json')
  const writableCoordDb = () => (rt.coordDb && !rt.coordDb.readonly && !rt.coordDb.isClosed?.() ? rt.coordDb : null)
  const existingReadableCoordDb = () => {
    const db = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    return db && !db.isClosed?.() ? db : null
  }
  const existingWritableCoordDb = () => {
    const db = existingReadableCoordDb()
    return db?.readonly ? null : db
  }

  // How the file holds the values. `plaintext` is the default and the format older
  // versions wrote; `encrypted` is the optional envelope. The passphrase lives only in
  // this process: never in state.json, a log, or the view.
  const store = { mode: 'plaintext', locked: false, source: null, reason: null, passphrase: null }
  const secretStoreStatus = () => ({
    mode: store.mode,
    locked: store.locked === true,
    source: store.locked ? null : store.source,
    ...(store.locked && store.reason ? { reason: store.reason } : {}),
  })
  const LOCKED = 'The secrets store is locked. Unlock it in Settings → Secrets, or start DS Bot with DS_BOT_SECRETS_PASSPHRASE_FILE set to a file that holds the passphrase.'

  /** @type {Map<string, {name:string, value?:string, kind?:'external', providerId?:string, reference?:string, purpose:string, scope:'all'|string[], requestedBy:string|null, groupPrivate?:boolean, approvedRequesters?:string[], createdAt:number, updatedAt:number, lastUsedAt?:number}>} */
  const secrets = new Map()
  let groupTombstones = []
  const providerRegistry = createDefaultProviderRegistry({
    ...rt.config?.secretProviders,
    onepassword: {
      tempDir: join(home, 'secret-files', '_op'),
      ...rt.config?.secretProviders?.onepassword,
    },
  })
  const resolver = createSecretResolver({ registry: providerRegistry })
  // Process-lifetime redaction memory for external secret values that may already have
  // been injected into running MCP servers or shell subprocesses. Kept in memory only,
  // deduplicated by value, never written to disk, and cleared when the host disposes.
  /** @type {Map<string, string>} */
  const retiredExternalRedactions = new Map()
  /** @type {Map<string, { name: string, value: string, expiresAt: number }>} */
  const ephemeralRedactions = new Map()
  let hasRedactions = false
  let hasExternalSecrets = false
  const shellMode = () => (state.prefs?.secretShellMode === 'file' ? 'file' : 'env')
  const providerConfigOf = (providerId) => state.prefs?.secretProviders?.[providerId] ?? {}
  const resolvedValueOf = (secret) => {
    if (secret === undefined) return undefined
    if (secret.kind === 'external') {
      const hit = resolver.getCached(secret.providerId, providerConfigOf(secret.providerId), secret.reference)
      return hit?.ok ? hit.value : undefined
    }
    return secret.value
  }
  const retireExternalValue = (name, value) => {
    if (typeof value === 'string' && value.length > 0) {
      retiredExternalRedactions.set(value, name)
    }
  }
  const retireSecretValue = (secret) => {
    if (secret?.kind !== 'external') return
    const value = resolvedValueOf(secret)
    if (value !== undefined) retireExternalValue(secret.name, value)
  }
  const retireCachedExternals = (providerId) => {
    for (const secret of secrets.values()) {
      if (secret.kind !== 'external') continue
      if (providerId !== undefined && secret.providerId !== providerId) continue
      retireSecretValue(secret)
    }
  }
  const hasExternalRef = (providerId, reference, { exceptName } = {}) => {
    for (const secret of secrets.values()) {
      if (secret.kind === 'external' && secret.providerId === providerId && secret.reference === reference && secret.name !== exceptName) {
        return true
      }
    }
    return false
  }
  const invalidateRefIfUnused = (providerId, reference, options) => {
    if (!hasExternalRef(providerId, reference, options)) {
      resolver.invalidateRef(providerId, providerConfigOf(providerId), reference)
    }
  }
  const pruneExpiredEphemeral = (current = Date.now()) => {
    let removed = false
    for (const [id, entry] of ephemeralRedactions.entries()) {
      if (Number.isFinite(entry.expiresAt) && entry.expiresAt <= current) {
        ephemeralRedactions.delete(id)
        removed = true
      }
    }
    return removed
  }
  let writingPreviousPlaintext
  let redactionEntries = []
  let redactAnonymous = text => text
  const activeShellRedactions = new Set()
  const rebuildRedactor = () => {
    pruneExpiredEphemeral()
    const entries = []
    hasExternalSecrets = false
    for (const secret of secrets.values()) {
      if (secret.kind === 'external') hasExternalSecrets = true
      const value = resolvedValueOf(secret)
      if (typeof value === 'string' && value.length > 0) {
        entries.push({ name: secret.name, value })
      }
    }
    if (writingPreviousPlaintext !== undefined) entries.push(writingPreviousPlaintext)
    for (const [value, name] of retiredExternalRedactions.entries()) {
      if (typeof value === 'string' && value.length > 0) {
        entries.push({ name, value })
      }
    }
    for (const { name, value } of ephemeralRedactions.values()) {
      if (typeof value === 'string' && value.length >= MIN_VALUE) {
        entries.push({ name, value })
      }
    }
    hasRedactions = entries.length > 0
    for (const active of activeShellRedactions) {
      for (const entry of entries) {
        if (!active.has(entry.value)) active.set(entry.value, entry)
      }
    }
    redactionEntries = entries
    redact = redactor(entries)
    redactAnonymous = redactor(entries, { anonymous: true })
    redactedMessages = new WeakMap()
    vaultMaskCache.clear()
    vaultNameMaskCache.clear()
  }
  const MAX_VAULT_MASK_CACHE = 128
  const vaultMaskCache = new Map()
  const vaultNameMaskCache = new Map()
  const secretRequestsSignature = (botId) => {
    const all = state.secretRequests
    if (!all) return ''
    if (botId !== undefined) {
      const list = all[botId]
      if (!Array.isArray(list) || list.length === 0) return ''
      return JSON.stringify(list.map(req => [req?.name ?? '', req?.purpose ?? '']))
    }
    const entries = []
    for (const [k, list] of Object.entries(all)) {
      if (!Array.isArray(list) || list.length === 0) continue
      entries.push([k, list.map(req => [req?.name ?? '', req?.purpose ?? ''])])
    }
    return entries.length === 0 ? '' : JSON.stringify(entries)
  }
  const cacheSetBounded = (cache, key, value) => {
    if (cache.size >= MAX_VAULT_MASK_CACHE) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(key, value)
  }
  const trackEphemeralPlaintext = (value, label, { id, expiresAt } = {}) => {
    if (typeof value !== 'string' || value.length < MIN_VALUE) return
    pruneExpiredEphemeral()
    const name = String(label || 'TEMP')
    const entryId = typeof id === 'string' && id !== '' ? id : `${name}:${randomUUID()}`
    if (ephemeralRedactions.has(entryId)) ephemeralRedactions.delete(entryId)
    ephemeralRedactions.set(entryId, {
      name,
      value,
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + 86_400_000,
    })
    while (ephemeralRedactions.size > MAX_EPHEMERAL_REDACTIONS) {
      const oldest = ephemeralRedactions.keys().next().value
      if (oldest === undefined) break
      ephemeralRedactions.delete(oldest)
    }
    rebuildRedactor()
  }
  const secretRefs = createSecretRefs({
    home,
    getEncryption: () => ({ mode: store.mode, locked: store.locked, passphrase: store.passphrase }),
    warn: (...args) => rt.warn(...args),
    onPlaintext: trackEphemeralPlaintext,
    onSweep: (current, removedIds = []) => {
      let changedEphemeral = pruneExpiredEphemeral(current)
      for (const id of removedIds) {
        if (ephemeralRedactions.delete(id)) changedEphemeral = true
      }
      if (changedEphemeral) rebuildRedactor()
    },
  })

  let loaded = null
  let writing = Promise.resolve()
  let mutating = Promise.resolve()
  const mutate = (run) => {
    const job = mutating.then(run)
    mutating = job.catch(() => {})
    return job
  }
  let redact = text => text
  let redactedMessages = new WeakMap()
  let refreshEnv = () => {}
  let refreshQueued = false
  let seenStamp = null
  let inFlightCommitIdentity = ''
  let syncPending = false
  let reloadGeneration = 0
  const statOf = (target) => {
    try {
      const { dev, ino, ctimeMs, mtimeMs, size } = statSync(target)
      return {
        id: `${dev}:${ino}:${mtimeMs}:${size}`,
        stamp: `${ino}:${ctimeMs}:${mtimeMs}:${size}`,
      }
    } catch {
      return null
    }
  }
  const fileStamp = () => statOf(path)?.stamp ?? ''
  const isOwnInFlightCommit = () => {
    if (inFlightCommitIdentity === '') return false
    const current = statOf(path)
    return current !== null && current.id === inFlightCommitIdentity
  }
  const scheduleRefreshEnv = () => {
    if (refreshQueued) return
    refreshQueued = true
    queueMicrotask(() => {
      refreshQueued = false
      refreshEnv()
    })
  }

  const pruneShellFiles = (excludeBotId = null) => {
    if (shellMode() !== 'file') {
      secretRefs.cleanupShellFiles()
      return
    }
    const keepKeys = new Set()
    const keepHashes = new Map()
    const botIds = Object.keys(state.bots ?? {})
    for (const secret of secrets.values()) {
      const value = resolvedValueOf(secret)
      if (typeof value !== 'string') continue
      const valHash = hashShellValue(value)
      for (const botId of botIds) {
        if (botId === excludeBotId || !canUse(secret, botId)) continue
        const key = shellFileKey(botId, secret.name)
        keepKeys.add(key)
        keepHashes.set(key, valHash)
      }
    }
    secretRefs.cleanupShellFiles({ keepKeys, keepHashes })
  }

  const notify = ({ declare = true } = {}) => {
    rebuildRedactor()
    pruneShellFiles()
    if (declare) refreshEnv()
    else scheduleRefreshEnv()
    rt.secretsChanged?.()
  }
  const changed = () => notify({ declare: true })

  // Error messages from JSON.parse quote the file, so only the code or name is logged.
  const reason = error => error?.code ?? error?.name ?? 'error'

  // While another dsh holds the team (or before store.load() has checked the lock),
  // that host owns secrets.json, so this host neither chmods nor writes backups and
  // re-reads before resolving or changing keys.
  let loadedReadOnly = false
  const leaseAware = () => typeof rt.teamWriteLease === 'function' && typeof rt.assertTeamWriteLease === 'function'
  const readOnlyNow = () => rt.readOnly() !== undefined
    || rt.hasLoaded?.() === false
    || (typeof rt.teamWriteAccess === 'function' && rt.teamWriteAccess() === undefined)
  // An existing secrets file that cannot be read is not an empty one: writing over it
  // would lose every key in it. While `blocked` holds the reason nothing is written,
  // and each load reads the file again (a busy file may only be briefly unreadable).
  let blocked
  const shouldReload = () => {
    if (loaded === null || blocked !== undefined) return true
    const roNow = readOnlyNow()
    if (roNow && rt.hasLoaded?.() !== false) syncPending = true
    // Atomic rename publishes secrets.json before the write continuation that records
    // seenStamp can run. Only skip when the file currently at `path` still matches our
    // own in-flight temp file's identity; any external replacement fails this check and
    // reloads immediately.
    if (isOwnInFlightCommit()) return false
    if (syncPending) {
      if (fileStamp() !== seenStamp) return true
      if (!roNow) {
        syncPending = false
        return loadedReadOnly
      }
      return false
    }
    if (!loadedReadOnly && !roNow) return false
    if (loadedReadOnly && !roNow) return true
    return fileStamp() !== seenStamp
  }
  const loadSecrets = () => {
    if (loaded !== null && shouldReload()) loaded = null
    return loaded ??= readSecrets()
  }
  // The parsed body becomes the map. Only entries that name a key are kept.
  const fillSecrets = (parsed) => {
    secrets.clear()
    groupTombstones = (Array.isArray(parsed.groupTombstones) ? parsed.groupTombstones : [])
      .filter(entry => SECRET_NAME.test(entry?.name ?? '') && typeof entry.purpose === 'string'
        && (entry.value === undefined || typeof entry.value === 'string') && Array.isArray(entry.bots)
        && (entry.rooms === undefined || Array.isArray(entry.rooms) && entry.rooms.every(id => typeof id === 'string')))
    for (const entry of parsed.secrets) {
      if (!SECRET_NAME.test(entry?.name ?? '')) continue
      const common = {
        name: entry.name,
        purpose: typeof entry.purpose === 'string' ? entry.purpose : '',
        scope: entry.scope === 'all' ? 'all' : Array.isArray(entry.scope) ? entry.scope.filter(id => typeof id === 'string') : 'all',
        requestedBy: typeof entry.requestedBy === 'string' ? entry.requestedBy : null,
        ...(entry.groupPrivate === true ? {
          groupPrivate: true,
          approvedRequesters: Array.isArray(entry.approvedRequesters)
            ? [...new Set(entry.approvedRequesters.filter(id => typeof id === 'string' && id !== ''))]
            : typeof entry.requestedBy === 'string' && entry.requestedBy !== '' ? [entry.requestedBy] : [],
        } : {}),
        createdAt: Number(entry.createdAt) || Date.now(),
        updatedAt: Number(entry.updatedAt) || Date.now(),
        ...(Number.isFinite(entry.lastUsedAt) ? { lastUsedAt: entry.lastUsedAt } : {}),
      }
      if (entry.kind === 'external' && typeof entry.providerId === 'string' && typeof entry.reference === 'string') {
        secrets.set(entry.name, {
          ...common,
          kind: 'external',
          providerId: entry.providerId,
          reference: entry.reference,
        })
      } else if (typeof entry.value === 'string') {
        secrets.set(entry.name, {
          ...common,
          value: entry.value,
        })
      }
    }
  }
  const setPlaintext = () => {
    store.mode = 'plaintext'
    store.locked = false
    store.source = null
    store.reason = null
    store.passphrase = null
  }

  // Synchronous on purpose: a shell resolves its environment without an await, so the
  // map must be full before the first resolve after a start reads it.
  const readSecretsSync = ({ declare = true } = {}) => {
    reloadGeneration += 1
    loadedReadOnly = readOnlyNow()
    syncPending = false
    let contents
    try {
      contents = readFileSync(path, 'utf8')
      seenStamp = fileStamp()
    } catch (error) {
      seenStamp = fileStamp()
      if (error?.code === 'ENOENT') {
        blocked = undefined
        // A store this process knew as encrypted keeps its mode: losing the file must
        // not make the next write plaintext. A fresh process has no file and starts
        // plaintext, which is the default.
        if (store.mode === 'encrypted') {
          store.locked = true
          store.reason = 'missing-passphrase'
        } else {
          setPlaintext()
        }
        secrets.clear()
      } else {
        blocked = reason(error)
        rt.warn('ds-bot: unreadable secrets file %s (%s)', path, blocked)
      }
      notify({ declare })
      return
    }
    let parsed
    try {
      parsed = JSON.parse(contents)
    } catch {
      parsed = null
    }
    if (isEncryptedSecretsFile(parsed)) {
      store.mode = 'encrypted'
      store.locked = false
      store.reason = null
      let passphrase = store.passphrase
      let source = store.source
      if (passphrase === null) {
        const fromEnv = passphraseFromEnv()
        if (fromEnv?.passphrase !== undefined) {
          passphrase = fromEnv.passphrase
          source = fromEnv.source
        } else if (fromEnv?.error !== undefined) {
          store.locked = true
          store.reason = 'passphrase-source'
          secrets.clear()
          notify({ declare })
          rt.warn('ds-bot: %s Secrets stay locked until it is fixed.', fromEnv.error)
          return
        }
      }
      if (passphrase === null) {
        store.locked = true
        store.reason = 'missing-passphrase'
        secrets.clear()
        notify({ declare })
        rt.warn('ds-bot: secrets are encrypted and locked. Unlock them in Settings → Secrets, or set DS_BOT_SECRETS_PASSPHRASE_FILE.')
        return
      }
      let payload
      try {
        payload = decryptSecrets(parsed, passphrase)
      } catch (error) {
        store.locked = true
        store.reason = 'wrong-passphrase'
        store.passphrase = null
        secrets.clear()
        notify({ declare })
        rt.warn('ds-bot: the secrets file could not be unlocked (%s). Unlock it in Settings → Secrets or fix the passphrase source.', error?.message ?? error)
        return
      }
      store.locked = false
      store.passphrase = passphrase
      store.source = source ?? 'user'
      blocked = undefined
      fillSecrets(payload)
      if (!loadedReadOnly) try { chmodSync(path, 0o600) } catch {}
      notify({ declare })
      return
    }
    if (parsed !== null && typeof parsed === 'object' && (parsed.encrypted === true || typeof parsed.ciphertext === 'string')) {
      blocked = 'secrets/format'
      store.mode = 'encrypted'
      store.locked = true
      store.reason = 'format'
      secrets.clear()
      notify({ declare })
      return
    }
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.secrets)) {
      if (loadedReadOnly) {
        blocked = 'secrets/format'
        setPlaintext()
        secrets.clear()
        rt.warn('ds-bot: unreadable secrets file %s (read-only mode)', path)
        notify({ declare })
        return
      }
      // A file that is not a secrets file is kept aside, like a broken state.json, then
      // the store goes on with an empty one.
      const backup = `${path}.broken-${Date.now()}`
      try {
        copyFileSync(path, backup)
        blocked = undefined
        setPlaintext()
        secrets.clear()
        rt.warn('ds-bot: unreadable secrets file %s; backed up as %s', path, backup)
      } catch (error) {
        blocked = reason(error)
        rt.warn('ds-bot: unreadable secrets file %s; backup failed: %s', path, error)
      }
      notify({ declare })
      return
    }
    blocked = undefined
    setPlaintext()
    fillSecrets(parsed)
    if (!loadedReadOnly) try { chmodSync(path, 0o600) } catch {}
    notify({ declare })
  }
  let restoredFilesPromise = null
  const ensureRestoredSecretFiles = () => {
    if (restoredFilesPromise !== null) return restoredFilesPromise
    const cleanExpired = !readOnlyNow()
    restoredFilesPromise = secretRefs.restoreSecretFiles({ cleanExpired })
      .catch(error => {
        restoredFilesPromise = null
        rt.warn('ds-bot: secret-files restore failed: %s', reason(error))
        return 0
      })
    return restoredFilesPromise
  }
  const readSecrets = async () => {
    readSecretsSync({ declare: true })
    await ensureRestoredSecretFiles()
  }

  // Resolves once secrets.json holds the current map; rejects when the write failed.
  // `durable: true` turns the write into a durability barrier: the rename's
  // directory entry must be proven flushed before the call resolves, so a
  // caller whose ordering guarantee spans two files (the im account swap
  // ordering credential durability before the account commit in state.json)
  // never treats a merely-published write as a proven-durable one. A failure —
  // a real fsync error or, on POSIX, a directory fsync that cannot even be
  // attempted — rejects with `EDURABILITY`/`published: true`: the write IS
  // committed atomically on disk, only its power-loss durability is unproven,
  // so the caller must never pretend nothing was written (it rolls forward or
  // rewrites, never assumes the file carries the pre-write content). Windows
  // degrades to the flushed-bytes write: directory durability does not exist
  // there at all.
  const persist = ({ durable = false } = {}) => {
    if (blocked !== undefined) return Promise.reject(new Error(`The secrets file ${path} could not be read (${blocked}). DS Bot does not change it; fix or move the file and reload.`))
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) {
      syncPending = true
      return Promise.reject(Object.assign(new Error(readOnly), { code: 'bot/read-only' }))
    }
    if (store.mode === 'encrypted' && (store.locked || store.passphrase === null)) return Promise.reject(new Error(LOCKED))
    const useLease = leaseAware()
    let lease
    if (useLease) {
      lease = rt.teamWriteLease()
      try {
        rt.assertTeamWriteLease(lease, 'secrets.json')
      } catch (error) {
        syncPending = true
        return Promise.reject(error)
      }
    }
    const assertLease = () => {
      if (useLease) {
        rt.assertTeamWriteLease(lease, 'secrets.json')
      } else {
        const currentReadOnly = rt.readOnly()
        if (currentReadOnly !== undefined) throw Object.assign(new Error(currentReadOnly), { code: 'bot/read-only' })
      }
    }
    const payload = { version: 1, secrets: [...secrets.values()], ...(groupTombstones.length > 0 ? { groupTombstones } : {}) }
    let snapshot
    try {
      snapshot = JSON.stringify(store.mode === 'encrypted' ? encryptSecrets(payload, store.passphrase) : payload, null, 2)
    } catch (error) {
      return Promise.reject(error)
    }
    let commitId = ''
    const job = writing.then(async () => {
      let temp
      let publishedRecorded = false
      const recordPublished = () => {
        if (publishedRecorded) return
        publishedRecorded = true
        const published = statOf(path)
        if (commitId !== '' && published !== null && published.id === commitId) {
          seenStamp = published.stamp
        } else {
          // Another process replaced or deleted secrets.json before our continuation ran
          // (or the filesystem reassigned identity on rename). Use null so it never
          // collides with ENOENT's '' stamp.
          seenStamp = null
          syncPending = true
        }
        if (commitId !== '' && inFlightCommitIdentity === commitId) inFlightCommitIdentity = ''
      }
      try {
        assertLease()
        await mkdir(home, { recursive: true })
        temp = `${path}.${process.pid}.${randomUUID()}.tmp`
        await writeFileFlushed(temp, snapshot, { encoding: 'utf8', mode: 0o600 })
        await chmod(temp, 0o600)
        assertLease()
        commitId = statOf(temp)?.id ?? ''
        inFlightCommitIdentity = commitId
        await replaceFile(temp, path, assertLease, { sync: useLease, onReplaced: recordPublished })
        recordPublished()
        if (durable === true) {
          // The barrier flushes the containing directory AFTER the atomic
          // publish (on Windows `syncDirRequired` degrades to a documented
          // no-op, the strongest ordering that platform offers). The write is
          // already the truth on disk — this rejection never means "nothing
          // was written", so it carries `published: true` exactly like the
          // store.js durability barrier, and a cross-file ordering caller
          // treats it as committed-but-unproven (its own protocol decides what
          // must not proceed), never as a rollback of the file content.
          try {
            await syncDirRequired(home)
          } catch (error) {
            throw Object.assign(
              new Error(`the secrets file is saved but its directory could not be proven durable: ${error?.cause?.message ?? error?.message ?? error}`),
              { code: 'EDURABILITY', published: true, durable: false, cause: error },
            )
          }
        } else {
          // Ordinary writes flush the directory best-effort, exactly like the
          // other small-file writers: the rename is already published, so a
          // failure can never un-publish it — it only means this write may
          // reappear or vanish after a power loss before the next flush.
          try {
            await syncDir(home)
          } catch (error) {
            rt.warn('ds-bot: the secrets file is saved but its directory could not be flushed, so a power loss before the next write may lose this change: %s', error)
          }
        }
        if (syncPending && readOnlyNow()) void loadSecrets()
      } catch (error) {
        if (temp !== undefined) await unlink(temp).catch(() => {})
        // A failed write (for instance after losing the write lease) may coincide with
        // an external update; force reconciliation on the next read/sync/write even if
        // this host regains write ownership before reading.
        syncPending = true
        throw error
      } finally {
        if (commitId !== '' && inFlightCommitIdentity === commitId) inFlightCommitIdentity = ''
      }
    })
    writing = job.catch(error => rt.warn('ds-bot: secrets write failed (%s)', reason(error)))
    return job
  }

  let usedTimer = null
  const noteUsed = () => {
    if (usedTimer !== null) return
    usedTimer = setTimeout(() => {
      usedTimer = null
      if (loadedReadOnly || readOnlyNow() || blocked !== undefined || syncPending) return
      void mutate(() => persist()).catch(() => {})
    }, USED_SAVE_MS)
    usedTimer.unref?.()
  }

  // A Bot's pending secret cards, keyed by its id. A key that is not a real Bot (and
  // never an inherited name like "__proto__", which a plain assignment would not even
  // set as a key) gets a throwaway list instead of a stored one.
  const requestsOf = (botId) => {
    const requests = (state.secretRequests ??= {})
    if (!Object.hasOwn(requests, botId) && rt.botOf(botId) === undefined) return []
    return (requests[botId] ??= [])
  }
  const findRequest = (id) => {
    for (const [botId, list] of Object.entries(state.secretRequests ?? {})) {
      const request = list.find(entry => entry.id === id)
      if (request !== undefined) return { botId, request }
    }
    return undefined
  }
  const trimRequests = (list) => {
    while (list.length > MAX_REQUESTS) {
      const settled = list.findIndex(entry => entry.status !== 'pending' && entry.answerPending !== true)
      const drop = settled === -1 ? list.findIndex(entry => entry.answerPending !== true) : settled
      if (drop === -1) return
      list.splice(drop, 1)
    }
  }

  const listMatchingOpenSecretWaits = (db, target, botId) => {
    if (!target) return []
    if (!target.hasExplicitId && (typeof botId !== 'string' || botId === '')) return []
    const waits = db.listWaits({ kind: 'secret', status: 'open', targetId: target.targetId, limit: null })
    if (target.hasExplicitId) return waits
    return waits.filter(wait => db.getWork(wait.workId)?.botId === botId)
  }

  const cancelCoordSecretWait = (request, why = 'superseded', botId) => {
    const db = existingWritableCoordDb()
    const target = secretWaitTargetOf(request)
    if (!db || !target) return
    try {
      db.transaction(() => {
        const waits = listMatchingOpenSecretWaits(db, target, botId)
        for (const wait of waits) {
          db.resolveWait({
            waitId: wait.waitId,
            status: 'cancelled',
            resolution: {
              ...(target.hasExplicitId ? { requestId: target.key } : { name: target.key }),
              reason: why,
            },
            wake: false,
          })
        }
      })
    } catch { /* best-effort */ }
  }

  const openCoordSecretWait = (botId, sessionId, request) => {
    const db = writableCoordDb()
    if (!db) return
    try {
      const turn = rt.live.get(sessionId)
      const group = request.roomId !== undefined
      const groupWorkId = group && turn !== undefined ? rt.activeRoomBatchKey?.(sessionId, turn.info) : undefined
      const work = group && turn !== undefined
        ? (groupWorkId === undefined ? undefined : db.getWork(groupWorkId))
        : db.getWorkBySessionId(sessionId)
          ?? (group ? undefined : (db.getForegroundWork(botId) ?? db.ensureForegroundWork({ botId, sessionId }).work))
      if (!work) return
      if (group && (work.kind !== 'room_work' || work.roomId !== request.roomId || work.botId !== botId)) return
      db.addWait({
        waitId: `wt_sec_${request.id}`,
        workId: work.workId,
        kind: 'secret',
        targetId: `secret:${request.id}`,
        required: true,
        meta: {
          requestId: request.id,
          botId,
          sessionId,
          ...(group ? { roomId: request.roomId } : { name: request.name, purpose: request.purpose }),
          kind: request.kind,
          askedAt: request.askedAt,
        },
      })
    } catch (error) {
      rt.warn?.('ds-bot: failed to open secret wait %s: %s', request.id, error?.message ?? error)
    }
  }

  const scopeText = (scope) => {
    if (scope === 'all') return 'every Bot'
    const names = scope.map(id => rt.botOf(id)?.name).filter(Boolean)
    return names.length === 0 ? 'no Bot' : names.join(', ')
  }
  const usage = (name) => {
    if (shellMode() === 'file') {
      return `the file path in $${envFileName(name)} in bash, or $env:${envFileName(name)} in PowerShell`
    }
    return `$${envName(name)} in bash, or $env:${envName(name)} in PowerShell`
  }

  const groupAnswerText = status => status === 'canceled'
    ? 'The user canceled your private request. Do not ask again unless the user brings it up; carry on without it or explain what is blocked without naming the key.'
    : groupKeyReady('The key you requested privately is ready.')

  const groupAnswerWait = (db, request) => db?.listWaits({ kind: 'secret', targetId: `secret:${request.id}`, limit: 1 })[0]

  function closeOrphanedGroupRequest(botId, request, db) {
    if (request.roomId === undefined || (request.status !== 'pending' && request.answerPending !== true)) return false
    const wait = groupAnswerWait(db, request)
    const work = wait === undefined ? undefined : db.getWork(wait.workId)
    if (groupSecretSession(botId, request) !== undefined
      && (wait === undefined || (work && !TERMINAL_WORK_STATUSES.has(work.status)))) return false
    settle(botId, request, 'canceled')
    delete request.answerPending
    cancelCoordSecretWait(request, 'group_work_gone', botId)
    return true
  }

  async function deliverGroupAnswer(botId, request, { recover = false } = {}) {
    const db = existingWritableCoordDb()
    const wait = groupAnswerWait(db, request)
    const work = wait === undefined ? undefined : db.getWork(wait.workId)
    const sessionId = groupVaultSession(botId, request)
    if (request.answerPending !== true || sessionId === undefined
      || (wait !== undefined && (!work || TERMINAL_WORK_STATUSES.has(work.status)))) {
      throw new Error('The group work for this request is gone')
    }
    const text = groupAnswerText(request.status)
    const key = `secret:${request.id}`
    const resume = async () => {
      const priorSession = request.answerSessionId ?? (recover ? request.sessionId : undefined)
      if (priorSession !== undefined) {
        const delivery = await rt.queryDeliveryStatus(priorSession, { idempotencyKey: key })
        if (delivery?.consumed === true || ['queued', 'running', 'completed', 'yielded'].includes(delivery?.status)) return false
      }
      request.answerSessionId = sessionId
      await rt.save({ required: true })
      if (request.answerPending !== true) throw new Error('The group work for this request is gone')
      if (groupVaultSession(botId, request) !== sessionId) throw new Error('The group part changed; retry answering the request')
      if (work) {
        const attempt = db.recordDirectDeliveryAttempt({ workId: work.workId, idempotencyKey: key, sessionId })
        if (TERMINAL_WORK_STATUSES.has(attempt.status)) throw new Error('The group work for this request is gone')
      }
      let enqueued = false
      await rt.deliver({
        toId: botId, role: 'secret', text, sessionId, roomId: request.roomId, work: work?.workId, idempotencyKey: key,
        ...(request?.callId ? { callId: request.callId } : {}),
        ...(request?.rootCallId ? { rootCallId: request.rootCallId } : {}),
        shouldEnqueue: () => (enqueued = request.answerPending === true && groupVaultSession(botId, request) === sessionId
          && (!work || db.getWork(work.workId)?.activeDeliveryKey === key)),
      })
      if (!enqueued) throw new Error('The group work for this request changed; retry answering the request')
      return true
    }
    let resumed
    try {
      resumed = await resume()
    } catch {
      resumed = await resume()
    }
    if (wait?.status === 'open') {
      const renderedText = `[Secret card]\n${text}`
      db.transaction(() => {
        const res = db.resolveWait({
          waitId: wait.waitId,
          status: request.status === 'canceled' ? 'cancelled' : 'resolved',
          resolution: { requestId: request.id, status: request.status },
          inboxMessage: {
            kind: 'answer',
            senderAddress: 'user',
            dedupKey: key,
            bodyPreview: renderedText,
            payload: {
              text, renderedText, role: 'secret', requestId: request.id, status: request.status,
              ...(request.callId ? { callId: request.callId } : {}),
              ...(request.rootCallId ? { rootCallId: request.rootCallId } : {}),
            },
          },
          wake: false,
        })
        if (res.message) db.ackInboxSeq(wait.workId, res.message.seq)
      })
    }
    request.answerDelivered = true
    delete request.answerPending
    await rt.save({ required: true })
    return resumed
  }

  async function recoverGroupSecretAnswers() {
    const db = existingWritableCoordDb()
    const recovering = new Set()
    await mutate(async () => {
      let closed = false
      for (const [botId, requests] of Object.entries(state.secretRequests ?? {})) {
        for (const request of requests) {
          if (closeOrphanedGroupRequest(botId, request, db)) {
            closed = true
            continue
          }
          if (request.roomId === undefined || request.status === 'pending' || request.answerPending !== true || request.answerDelivered
            || groupVaultSession(botId, request) === undefined) continue
          const wait = groupAnswerWait(db, request)
          if (wait?.resolution?.reason) continue
          if (wait) {
            const work = db.getWork(wait.workId)
            if (!work || TERMINAL_WORK_STATUSES.has(work.status)) continue
            if (wait.status !== 'open' && db.listInbox(wait.workId, { limit: Infinity })
              .some(message => message.waitId === wait.waitId && message.readAt != null)) continue
          }
          try {
            if (await deliverGroupAnswer(botId, request, { recover: true }) && wait) recovering.add(wait.workId)
          } catch (error) {
            if (wait) recovering.add(wait.workId)
            rt.warn('ds-bot: recovering private group request %s failed: %s', request.id, error?.message ?? error)
          }
        }
      }
      if (closed) await rt.save({ required: true })
    })
    return recovering
  }

  async function tell(botId, text, request, status) {
    if (rt.botOf(botId) === undefined) return
    if (request?.roomId !== undefined) return deliverGroupAnswer(botId, request)
    const db = existingWritableCoordDb()
    const target = secretWaitTargetOf(request)
    let delivered = false
    try {
      await rt.deliver({
        toId: botId,
        role: 'secret',
        text,
        ...(target?.hasExplicitId ? { idempotencyKey: target.targetId } : {}),
        ...(request?.callId ? { callId: request.callId } : {}),
        ...(request?.rootCallId ? { rootCallId: request.rootCallId } : {}),
      })
      delivered = true
    } catch (error) {
      rt.warn('ds-bot: secret note to %s failed: %s', botId, error)
    }
    if (!db || !target) return
    const wokeWorkIds = new Set()
    try {
      db.transaction(() => {
        const waits = listMatchingOpenSecretWaits(db, target, botId)
        if (waits.length === 0) return
        const foregroundWorkId = db.getForegroundWork(botId)?.workId
        const answerWait = (foregroundWorkId !== undefined
          ? waits.find(wait => wait.workId === foregroundWorkId)
          : undefined) ?? waits[0]
        const renderedText = `[Secret card]\n${text}`
        // A migrated request may block more than one work, but has only one answer.
        for (const wait of waits) {
          const isAnswerWait = wait === answerWait
          const shouldWake = isAnswerWait
            ? !delivered
            : db.listInbox(wait.workId, { unreadOnly: true, includeNotes: false, limit: 1 }).length > 0
          const res = db.resolveWait({
            waitId: wait.waitId,
            status: status === 'canceled' ? 'cancelled' : 'resolved',
            resolution: {
              ...(target.hasExplicitId ? { requestId: target.key } : {}),
              name: request.name,
              status: status ?? request.status,
              ...(request.scope !== undefined ? { scope: request.scope } : {}),
            },
            inboxMessage: !isAnswerWait ? undefined : {
              kind: 'answer',
              senderAddress: 'user',
              ...(target.hasExplicitId ? { dedupKey: target.targetId } : {}),
              bodyPreview: renderedText,
              payload: {
                text,
                renderedText,
                role: 'secret',
                secretName: request.name,
                ...(target.hasExplicitId ? { requestId: target.key } : {}),
                status: status ?? request.status,
                ...(request.callId ? { callId: request.callId } : {}),
                ...(request.rootCallId ? { rootCallId: request.rootCallId } : {}),
              },
            },
            wake: shouldWake,
          })
          if (delivered && res?.message?.seq !== undefined) {
            db.ackInboxSeq(wait.workId, res.message.seq)
          }
          if (res?.workWoken === true) {
            wokeWorkIds.add(wait.workId)
          }
        }
      })
    } catch (error) {
      rt.warn?.('ds-bot: resolving secret wait %s failed: %s', target.key, error?.message ?? error)
      return
    }
    for (const workId of wokeWorkIds) {
      void Promise.resolve(rt.kickScheduler?.({ botId, workId })).catch(() => {})
    }
  }
  const shellSecretEnvStatus = (botId, { group = false } = {}) => {
    const cap = rt.localAgentCapability?.(botId)
    if (cap?.supportsSecretEnv === false) return 'unsupported-engine'
    if (group && cap?.isLocalAgent === true) return 'group-local-agent'
    return 'available'
  }
  const shellEnvUnavailableGuidance = (status) => (status === 'group-local-agent'
    ? 'shell environment injection ($DSH_SECRET_*) is unavailable for local agents in group sessions; use it in your own chat instead'
    : 'shell environment injection ($DSH_SECRET_*) is unavailable on this local agent; request delivery="ref" for Bot host tools or delivery="file" for a private 0600 file')
  const savedNote = (name, lead, botId) => {
    const status = botId === undefined ? 'available' : shellSecretEnvStatus(botId)
    const how = status === 'available'
      ? `Use it as ${usage(name)}.`
      : `Note: ${shellEnvUnavailableGuidance(status)}.`
    return [
      `${lead} ${how}`,
      'You cannot see the value. Never print, echo, or log it, and never ask the user to paste it into the chat. Carry on with what you needed it for.',
    ].join(' ')
  }
  const groupKeyReady = lead => savedNote('<NAME>', `${lead} Replace <NAME> below with the name you requested; do not reveal the name or purpose in the group.`)

  function groupSecretSession(botId, request) {
    const room = rt.roomOf(request.roomId)
    if (!room?.members.includes(botId)) return undefined
    const sessionId = rt.own(room.sessions, botId)
    if (rt.groupOwners.get(sessionId)?.roomId !== room.id) return undefined
    if (sessionId === request.sessionId
      || rt.own(room.segments, botId)?.some(part => part.sessionId === request.sessionId)) return sessionId
  }

  function groupVaultSession(botId, request) {
    const sessionId = groupSecretSession(botId, request)
    return sessionId !== undefined && rt.isLocalAgentSession?.(sessionId) !== true ? sessionId : undefined
  }

  function settle(botId, request, status) {
    request.status = status
    request.settledAt = Date.now()
    if (status === 'saved' || status === 'allowed') request.scope = secrets.get(request.name)?.scope ?? 'all'
  }

  function cancelGroupSecretRequests(roomId, botId, sessionIds) {
    for (const request of rt.own(state.secretRequests, botId) ?? []) {
      if (request.roomId !== roomId || !sessionIds.includes(request.sessionId)
        || (request.status !== 'pending' && request.answerPending !== true)) continue
      settle(botId, request, 'canceled')
      delete request.answerPending
      cancelCoordSecretWait(request, 'group_session_removed', botId)
    }
  }

  function actionableGroupSecretSession(botId, request) {
    if (request?.status !== 'pending' && request?.answerPending !== true) return undefined
    const sessionId = groupVaultSession(botId, request)
    if (sessionId === undefined) return undefined
    const db = existingReadableCoordDb()
    const wait = groupAnswerWait(db, request)
    if (wait !== undefined) {
      const work = db.getWork(wait.workId)
      if (!work || TERMINAL_WORK_STATUSES.has(work.status)
        || (wait.status !== 'open' && request.answerPending !== true)) return undefined
    }
    return sessionId
  }

  const groupRequestTurns = new WeakMap()
  function cancelStoppedGroupSecretRequests(roomId, botId, { includeDirect = false, requestIds, workIds, sessionId, turn } = {}) {
    const db = existingWritableCoordDb()
    const scopedRequestIds = requestIds instanceof Set ? requestIds : undefined
    const scopedWorkIds = workIds instanceof Set ? workIds : undefined
    let canceled = false
    for (const request of rt.own(state.secretRequests, botId) ?? []) {
      if (request.roomId !== roomId || (request.status !== 'pending' && request.answerPending !== true)) continue
      if (Number.isInteger(turn) && (request.sessionId !== sessionId || groupRequestTurns.get(request) !== turn)) continue
      const wait = groupAnswerWait(db, request)
      if (wait === undefined) {
        if (!includeDirect || groupSecretSession(botId, request) === undefined) continue
        if (scopedRequestIds !== undefined && !scopedRequestIds.has(request.id)) continue
      } else {
        if (scopedWorkIds !== undefined && !scopedWorkIds.has(wait.workId)) continue
        if (db.getWork(wait.workId)?.status !== 'stopped') continue
      }
      settle(botId, request, 'canceled')
      request.closedByStop = true
      delete request.answerPending
      cancelCoordSecretWait(request, 'group_work_stopped', botId)
      canceled = true
    }
    return canceled
  }

  // After any change to `name`, every pending card for it either resolves (its Bot can
  // use the key now) or shows the form that still applies.
  function reconcile(name, notes, except) {
    const secret = secrets.get(name)
    const db = existingReadableCoordDb()
    for (const [botId, list] of Object.entries(state.secretRequests ?? {})) {
      for (const request of list) {
        if (request.name !== name || request === except) continue
        if (closeOrphanedGroupRequest(botId, request, db) || request.status !== 'pending') continue
        if ((request.delivery ?? 'vault') !== 'vault') continue
        if (request.roomId !== undefined && groupVaultSession(botId, request) === undefined) continue
        if (except?.roomId === undefined && canUse(secret, botId)) {
          settle(botId, request, 'saved')
          if (request.roomId !== undefined) request.answerPending = true
          notes.push([botId, savedNote(name, `The user saved ${name}, and you may use it now.`, botId), request, 'saved'])
        } else {
          request.kind = secret ? 'allow' : 'fill'
        }
      }
    }
  }

  async function commit(name, previous, request, onPersisted, { durable = false } = {}) {
    const priorTombstones = groupTombstones
    const current = secrets.get(name)
    if (previous !== undefined) {
      const changedMatch = current === undefined || current.purpose !== previous.purpose
        || current.value !== previous.value || current.kind !== previous.kind
        || current.reference !== previous.reference || current.providerId !== previous.providerId
      const bots = Object.keys(state.bots ?? {}).filter(botId => canUse(previous, botId)
        && (changedMatch || !canUse(current, botId)) && rt.hasGroupVaultHistory?.(botId))
      if (bots.length > 0 || changedMatch) {
        const values = previous.kind === 'external'
          ? [...new Set([resolvedValueOf(previous), ...[...retiredExternalRedactions].filter(([, key]) => key === name).map(([value]) => value)])]
          : [previous.value]
        const matches = values.map(value => ({ name, purpose: previous.purpose, ...(value === undefined ? {} : { value }), bots }))
        const mask = redactor(matches, { anonymous: true, metadata: matches })
        const rooms = changedMatch ? rt.roomsMatchingVault?.(mask) ?? [] : []
        if (changedMatch && (rt.roomsMatchingSchedules !== undefined || rt.roomsMatchingPendingInput !== undefined)) {
          groupTombstones = [...priorTombstones, ...matches.map(entry => ({ ...entry, rooms: Object.keys(state.rooms) }))]
          try {
            if (rt.roomsMatchingSchedules !== undefined) rooms.push(...await rt.roomsMatchingSchedules(mask))
            if (rt.roomsMatchingPendingInput !== undefined) rooms.push(...await rt.roomsMatchingPendingInput(mask, new Set(rooms)))
          } finally {
            groupTombstones = priorTombstones
          }
        }
        if (bots.length > 0 || rooms.length > 0) {
          groupTombstones = [...groupTombstones, ...matches.map(entry => rooms.length === 0 ? entry : { ...entry, rooms: [...new Set(rooms)] })]
        }
      }
    }
    if (typeof previous?.value === 'string' && previous.value.length >= MIN_VALUE) {
      writingPreviousPlaintext = { name, value: previous.value }
    }
    const attempted = secrets.get(name)
    const genBefore = reloadGeneration
    try {
      rebuildRedactor()
      await persist({ durable })
    } catch (error) {
      if (attempted !== previous && attempted?.kind === 'external') retireSecretValue(attempted)
      else if (attempted?.value !== previous?.value) trackEphemeralPlaintext(attempted?.value, name)
      // Only restore pre-write memory if no newer disk state was loaded while persist() was in flight;
      // otherwise rollback would resurrect a key another host already revoked.
      if (reloadGeneration === genBefore) {
        groupTombstones = priorTombstones
        if (previous === undefined) secrets.delete(name)
        else secrets.set(name, previous)
      }
      throw error
    } finally {
      writingPreviousPlaintext = undefined
      changed()
    }
    const notes = []
    if (request?.status === 'pending') onPersisted(notes)
    reconcile(name, notes, request)
    await rt.save({ required: notes.some(([, , request]) => request?.roomId !== undefined) })
    for (const [botId, text, noteRequest, status] of notes) {
      try {
        await tell(botId, text, noteRequest, status)
      } catch (error) {
        if (noteRequest?.roomId === undefined
          || (!closeOrphanedGroupRequest(botId, noteRequest, existingReadableCoordDb()) && noteRequest.status !== 'canceled')) throw error
        await rt.save({ required: true })
      }
    }
  }

  const cleanValue = (raw) => {
    if (typeof raw !== 'string') throw new Error('Type the key first')
    const value = raw.replace(/\r\n?/g, '\n').trim()
    if (value.includes('\0')) throw new Error('A key cannot contain null bytes')
    if (value.length < MIN_VALUE) throw new Error(`A key must have at least ${MIN_VALUE} characters`)
    if (value.length > MAX_VALUE) throw new Error(`A key can have at most ${MAX_VALUE} characters`)
    return value
  }
  // Preserves exact bytes (including leading/trailing whitespace and trailing `\n`
  // required by OpenSSH private keys) for `delivery: 'file'` temp files.
  const cleanFileValue = (raw) => {
    if (typeof raw !== 'string') throw new Error('Type the key first')
    if (raw.includes('\0')) throw new Error('A key cannot contain null bytes')
    const trimmedLen = raw.trim().length
    if (trimmedLen === 0) throw new Error('Type the key first')
    if (trimmedLen < MIN_VALUE) throw new Error(`A key must have at least ${MIN_VALUE} characters`)
    if (raw.length > MAX_VALUE) throw new Error(`A key can have at most ${MAX_VALUE} characters`)
    return raw
  }
  const cleanScope = (raw) => {
    if (raw === 'all') return 'all'
    if (!Array.isArray(raw)) throw new Error('Choose every Bot or a list of Bots')
    return [...new Set(raw.filter(id => typeof id === 'string' && rt.botOf(id) !== undefined))]
  }
  const pendingRequest = (id) => {
    const found = findRequest(String(id ?? ''))
    if (found === undefined) throw new Error('This request is gone')
    if (found.request.status !== 'pending') throw new Error('This request was already answered')
    if (found.request.roomId !== undefined && actionableGroupSecretSession(found.botId, found.request) === undefined) {
      throw new Error('The group work for this request is gone')
    }
    return found
  }

  const cleanReference = (raw) => {
    const reference = String(raw ?? '').trim()
    const driver = providerRegistry.findForReference(reference)
    if (driver === undefined) {
      throw new Error('Enter a valid 1Password reference like op://vault/item/field')
    }
    return { providerId: driver.kind, reference }
  }
  const secretView = (secret) => {
    const base = {
      name: secret.name,
      purpose: secret.purpose,
      scope: secret.scope,
      requestedBy: secret.requestedBy,
      createdAt: secret.createdAt,
      updatedAt: secret.updatedAt,
      ...(secret.lastUsedAt !== undefined ? { lastUsedAt: secret.lastUsedAt } : {}),
    }
    if (secret.kind !== 'external') return base
    const hit = resolver.getCached(secret.providerId, providerConfigOf(secret.providerId), secret.reference)
    return {
      ...base,
      kind: 'external',
      providerId: secret.providerId,
      reference: secret.reference,
      externalStatus: hit === undefined ? 'pending' : hit.ok ? 'ready' : 'error',
      ...(hit && !hit.ok ? { externalError: String(hit.error?.message ?? 'Failed to resolve').slice(0, 200) } : {}),
    }
  }
  const secretsView = () => [...secrets.values()].sort((a, b) => a.name.localeCompare(b.name)).map(secretView)

  const groupPrivacy = (secret, approvedBotId) => ({
    groupPrivate: true,
    approvedRequesters: approvedBotId === undefined
      ? secret.approvedRequesters
      : [...new Set([...(secret?.approvedRequesters ?? []), approvedBotId])],
  })

  const externalItemsForBot = (botId, names) => {
    const nameSet = names === undefined ? null : (names instanceof Set ? names : new Set(names))
    if (nameSet !== null && nameSet.size === 0) return []
    const items = []
    for (const secret of secrets.values()) {
      if (secret.kind !== 'external') continue
      if (nameSet !== null && !nameSet.has(secret.name)) continue
      if (botId !== undefined && !canUse(secret, botId)) continue
      items.push({
        name: secret.name,
        providerId: secret.providerId,
        config: providerConfigOf(secret.providerId),
        reference: secret.reference,
      })
    }
    return items
  }
  const hasUncachedExternalForBot = (botId) => {
    if (!hasExternalSecrets) return false
    for (const secret of secrets.values()) {
      if (secret.kind !== 'external') continue
      if (botId !== undefined && !canUse(secret, botId)) continue
      if (resolver.getCached(secret.providerId, providerConfigOf(secret.providerId), secret.reference) === undefined) return true
    }
    return false
  }
  async function resolveExternalForBot(botId, { signal, names } = {}) {
    if (loaded === null) await loadSecrets()
    if (!hasExternalSecrets) return { resolved: 0, failed: 0, errors: {} }
    const items = externalItemsForBot(botId, names)
    if (items.length === 0) return { resolved: 0, failed: 0, errors: {} }
    const hadBefore = items.map(item => resolver.getCached(item.providerId, item.config, item.reference))
    const results = await resolver.resolve(items, { signal })
    let resolved = 0
    let failed = 0
    let changedAny = false
    const errors = {}
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]
      const res = results.get(item.reference)
      if (res?.ok) {
        resolved += 1
        retireExternalValue(item.name, res.value)
        if (!hadBefore[i]?.ok || hadBefore[i].value !== res.value) changedAny = true
      } else {
        failed += 1
        errors[item.name] = res?.error?.message ?? 'Failed to resolve external secret'
        if (hadBefore[i] === undefined) changedAny = true
      }
    }
    if (changedAny) {
      rebuildRedactor()
      scheduleRefreshEnv()
    }
    return { resolved, failed, errors }
  }
  function resolveUncachedExternalForBot(botId, signal, names) {
    if (botId === undefined || !hasUncachedExternalForBot(botId)) return
    if (names !== undefined && names.length === 0) return
    return resolveExternalForBot(botId, { signal, names }).catch(error => {
      if (!signal?.aborted) rt.warn('ds-bot: external secret resolution failed: %s', error?.message ?? 'error')
    })
  }
  const referencedExternalNames = (botId, command, caseInsensitive) => {
    if (typeof command !== 'string' || command === '') return []
    const names = []
    const mode = shellMode()
    for (const secret of secrets.values()) {
      if (secret.kind !== 'external' || !canUse(secret, botId)) continue
      const key = mode === 'file' ? envFileName(secret.name) : envName(secret.name)
      if (secretKeyReferenced(command, key, { caseInsensitive })) names.push(secret.name)
    }
    return names
  }
  const botForSecretSession = sessionId => blocked === undefined && !store.locked ? rt.selfOf(sessionId) : undefined
  async function prepareSecretEnvForSession(sessionId, signal) {
    signal?.throwIfAborted()
    if (rt.hasLoaded?.() === false) await rt.load()
    if (isGroupSession(sessionId)) return
    if (shouldReload()) await loadSecrets()
    let botId = botForSecretSession(sessionId)
    if (botId === undefined && rt.readOnly() !== undefined) {
      rt.syncReadOnly?.()
      botId = botForSecretSession(sessionId)
    }
    if (rt.botOf(botId) !== undefined) await resolveUncachedExternalForBot(botId, signal)
  }
  let externalGlobalRefresh = 0
  const externalProviderRefresh = new Map()
  const externalRefreshVersion = (providerId) => [
    externalGlobalRefresh,
    typeof providerId === 'string' && providerId !== '' ? (externalProviderRefresh.get(providerId) ?? 0) : 0,
  ]
  const invalidateExternal = (providerId) => {
    retireCachedExternals(providerId)
    resolver.invalidate(providerId)
    if (typeof providerId === 'string' && providerId !== '') {
      externalProviderRefresh.set(providerId, (externalProviderRefresh.get(providerId) ?? 0) + 1)
    } else {
      externalGlobalRefresh += 1
    }
    if (shellMode() === 'file') secretRefs.cleanupShellFiles()
    rebuildRedactor()
    scheduleRefreshEnv()
  }
  const onPrefsChanged = ({ shellModeChanged = false, providersChanged = false } = {}) => {
    if (providersChanged) {
      retireCachedExternals()
      resolver.invalidate()
    }
    if (shellModeChanged || providersChanged) {
      secretRefs.cleanupShellFiles()
      changed()
    }
  }

  // The encrypted envelope on disk, for unlock and rollback. A plaintext file stays a
  // valid plaintext file; only the two explicit actions move between the modes.
  const readEnvelope = () => {
    let parsed
    try { parsed = JSON.parse(readFileSync(path, 'utf8')) } catch { parsed = null }
    if (!isEncryptedSecretsFile(parsed)) throw new Error('The secrets file is not encrypted.')
    return parsed
  }

  const endpoints = {
    // The settings card: the mode, whether this process can read the values, and why not.
    async 'secret-store'() {
      return secretStoreStatus()
    },
    // A typed passphrase unlocks the store for this process; the file is unchanged.
    async 'secret-unlock'(body) {
      const passphrase = cleanPassphrase(body.passphrase)
      await writing
      const payload = decryptSecrets(readEnvelope(), passphrase)
      store.mode = 'encrypted'
      store.locked = false
      store.reason = null
      store.source = 'user'
      store.passphrase = passphrase
      blocked = undefined
      fillSecrets(payload)
      changed()
      if (rt.readOnly() === undefined) {
        for (const botId of new Set(groupTombstones.flatMap(entry => entry.bots))) {
          await purgeGroupTombstones(botId).catch(error => rt.warn('ds-bot: could not purge group vault history: %s', error?.code ?? error?.name))
        }
        await purgeRemovedRoomTombstones().catch(error => rt.warn('ds-bot: could not purge room vault history: %s', error?.code ?? error?.name))
      }
      // A reading host cannot save; unlocking still works in this process.
      await rt.save().catch(() => {})
      return secretStoreStatus()
    },
    // Rewrite the same file as an envelope. The plaintext file is replaced atomically,
    // so the two forms never sit on disk together.
    async 'secret-encrypt'(body) {
      const passphrase = cleanPassphrase(body.passphrase)
      if (store.mode === 'encrypted') throw new Error('Secrets are already encrypted.')
      const readOnly = rt.readOnly()
      if (readOnly !== undefined) throw new Error(readOnly)
      const previous = { ...store }
      store.mode = 'encrypted'
      store.passphrase = passphrase
      store.source = 'user'
      store.locked = false
      store.reason = null
      let persisted = false
      const genBefore = reloadGeneration
      try {
        await persist()
        persisted = true
        await secretRefs.rekeyRefs({ fromPassphrase: null, toPassphrase: passphrase })
      } catch (error) {
        if (reloadGeneration === genBefore) {
          if (persisted) {
            await secretRefs.rekeyRefs({ fromPassphrase: passphrase, toPassphrase: null }).catch(() => {})
          }
          Object.assign(store, previous)
          if (persisted) await persist().catch(() => {})
          changed()
        }
        throw error
      }
      changed()
      await rt.save()
      return secretStoreStatus()
    },
    // Write the values back as the plaintext file, after proving the passphrase against
    // the current envelope. This is also the recovery path while the store is locked.
    async 'secret-decrypt'(body) {
      const passphrase = cleanPassphrase(body.passphrase)
      if (store.mode !== 'encrypted') throw new Error('Secrets are not encrypted.')
      const readOnly = rt.readOnly()
      if (readOnly !== undefined) throw new Error(readOnly)
      await writing
      const payload = decryptSecrets(readEnvelope(), passphrase)
      const previous = { ...store }
      const before = [...secrets.values()]
      const priorTombstones = groupTombstones
      fillSecrets(payload)
      store.mode = 'plaintext'
      store.locked = false
      store.reason = null
      store.source = null
      // Keep the verified passphrase available while in-flight encrypted secret-refs are
      // decrypted so concurrent consumeRef calls never hit SECRET_STORE_LOCKED.
      store.passphrase = passphrase
      let persisted = false
      const genBefore = reloadGeneration
      try {
        await persist()
        persisted = true
        await secretRefs.rekeyRefs({ fromPassphrase: passphrase, toPassphrase: null })
      } catch (error) {
        if (reloadGeneration === genBefore) {
          if (persisted) {
            await secretRefs.rekeyRefs({ fromPassphrase: null, toPassphrase: passphrase }).catch(() => {})
          }
          Object.assign(store, previous)
          groupTombstones = priorTombstones
          secrets.clear()
          for (const secret of before) secrets.set(secret.name, secret)
          if (persisted) await persist().catch(() => {})
        }
        changed()
        throw error
      }
      store.passphrase = null
      changed()
      await rt.save()
      return secretStoreStatus()
    },
    // From a card (requestId) or from the settings page (name).
    async 'secret-set'(body) {
      const now = Date.now()
      const hasRefInput = typeof body.reference === 'string' && body.reference.trim() !== ''
      if (body.requestId !== undefined) {
        const { botId, request } = pendingRequest(body.requestId)
        const delivery = request.delivery ?? 'vault'
        if (delivery === 'ref') {
          const value = cleanValue(body.value)
          const ref = await secretRefs.issueRef({
            botId,
            sessionId: request.sessionId ?? botId,
            requestId: request.id,
            field: request.name,
            value,
          })
          settle(botId, request, 'saved')
          await rt.save()
          await tell(botId, `The user provided ${request.name} as a one-time secret reference: ${ref}. Pass this handle to a Bot host tool that accepts secret-ref handles (such as save_capability); it is deleted on first use and expires in 24 hours. You cannot see the value.`, request, 'saved')
          return { name: request.name, delivery: 'ref', status: 'saved' }
        }
        if (delivery === 'file') {
          const value = cleanFileValue(body.value)
          const { filePath, expiresAt } = await secretRefs.writeSecretFile({
            botId,
            sessionId: request.sessionId ?? botId,
            name: request.name,
            value,
          })
          settle(botId, request, 'saved')
          await rt.save()
          await tell(botId, `The user provided ${request.name} in a private temporary file (0600): ${filePath} (expires at ${new Date(expiresAt).toISOString()}). Read it from that path in your command and never print, echo, or log its contents.`, request, 'saved')
          return { name: request.name, delivery: 'file', expiresAt, status: 'saved' }
        }
        const existing = secrets.get(request.name)
        const groupPrivate = request.roomId !== undefined || existing?.groupPrivate === true
        const purpose = existing?.purpose || (groupPrivate ? '' : request.purpose)
        const privacy = groupPrivate ? groupPrivacy(existing, botId) : {}
        const requestedBy = request.roomId !== undefined && existing?.groupPrivate !== true
          ? botId : existing?.requestedBy ?? botId
        let scope
        if (existing === undefined || request.kind === 'fill') scope = body.scope === 'bot' ? [botId] : 'all'
        else scope = existing.scope === 'all' ? 'all' : [...new Set([...existing.scope, botId])]
        if (hasRefInput) {
          const { providerId, reference } = cleanReference(body.reference)
          retireSecretValue(existing)
          secrets.set(request.name, {
            name: request.name,
            kind: 'external',
            providerId,
            reference,
            purpose,
            ...privacy,
            scope,
            requestedBy,
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
            ...(existing?.lastUsedAt !== undefined ? { lastUsedAt: existing.lastUsedAt } : {}),
          })
          if (existing?.kind === 'external' && (existing.providerId !== providerId || existing.reference !== reference)) {
            invalidateRefIfUnused(existing.providerId, existing.reference)
          }
          invalidateRefIfUnused(providerId, reference, { exceptName: request.name })
        } else {
          const value = cleanValue(body.value)
          retireSecretValue(existing)
          secrets.set(request.name, {
            name: request.name,
            value,
            purpose,
            ...privacy,
            scope,
            requestedBy,
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
            ...(existing?.lastUsedAt !== undefined ? { lastUsedAt: existing.lastUsedAt } : {}),
          })
          if (existing?.kind === 'external') {
            invalidateRefIfUnused(existing.providerId, existing.reference)
          }
        }
        await commit(request.name, existing, request, (notes) => {
          settle(botId, request, 'saved')
          if (request.roomId !== undefined) request.answerPending = true
          notes.push([botId, savedNote(request.name, `The user saved ${request.name} for ${scopeText(scope)}.`, botId), request, 'saved'])
        })
        return secretView(secrets.get(request.name))
      }
      const name = normalizeName(body.name)
      if (!SECRET_NAME.test(name)) throw new Error('A name uses capitals, digits, and underscores, and starts with a letter')
      const existing = secrets.get(name)
      if (hasRefInput) {
        const { providerId, reference } = cleanReference(body.reference)
        retireSecretValue(existing)
        secrets.set(name, {
          name,
          kind: 'external',
          providerId,
          reference,
          purpose: typeof body.purpose === 'string' && body.purpose.trim() !== '' ? body.purpose.trim().slice(0, 300) : existing?.purpose ?? '',
          scope: body.scope !== undefined ? cleanScope(body.scope) : existing?.scope ?? 'all',
          requestedBy: existing?.requestedBy ?? null,
          ...(existing?.groupPrivate === true ? groupPrivacy(existing) : {}),
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
          ...(existing?.lastUsedAt !== undefined ? { lastUsedAt: existing.lastUsedAt } : {}),
        })
        if (existing?.kind === 'external' && (existing.providerId !== providerId || existing.reference !== reference)) {
          invalidateRefIfUnused(existing.providerId, existing.reference)
        }
        invalidateRefIfUnused(providerId, reference, { exceptName: name })
      } else {
        const value = cleanValue(body.value)
        retireSecretValue(existing)
        secrets.set(name, {
          name,
          value,
          purpose: typeof body.purpose === 'string' && body.purpose.trim() !== '' ? body.purpose.trim().slice(0, 300) : existing?.purpose ?? '',
          scope: body.scope !== undefined ? cleanScope(body.scope) : existing?.scope ?? 'all',
          requestedBy: existing?.requestedBy ?? null,
          ...(existing?.groupPrivate === true ? groupPrivacy(existing) : {}),
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
          ...(existing?.lastUsedAt !== undefined ? { lastUsedAt: existing.lastUsedAt } : {}),
        })
        if (existing?.kind === 'external') {
          invalidateRefIfUnused(existing.providerId, existing.reference)
        }
      }
      await commit(name, existing, undefined, undefined, { durable: body.durable === true })
      return secretView(secrets.get(name))
    },
    async 'secret-refresh-external'(body) {
      const providerId = typeof body.providerId === 'string' && body.providerId !== '' ? body.providerId : undefined
      invalidateExternal(providerId)
      if (body.resolve === true) {
        return resolveExternalForBot(undefined)
      }
      return { refreshed: true }
    },
    async 'secret-allow'(body) {
      const { botId, request } = pendingRequest(body.requestId)
      if ((request.delivery ?? 'vault') !== 'vault') throw new Error('This request cannot be answered with an existing key')
      const existing = secrets.get(request.name)
      if (existing === undefined) throw new Error(`${request.name} is not saved yet`)
      const scope = canUse(existing, botId) ? existing.scope : [...new Set([...existing.scope, botId])]
      const secret = {
        ...existing,
        ...(existing.groupPrivate === true ? groupPrivacy(existing, botId) : {}),
        scope,
        updatedAt: Date.now(),
      }
      secrets.set(request.name, secret)
      await commit(request.name, existing, request, (notes) => {
        settle(botId, request, 'allowed')
        if (request.roomId !== undefined) request.answerPending = true
        notes.push([botId, savedNote(request.name, `The user let you use ${request.name}.`, botId), request, 'allowed'])
      })
      return secretView(secret)
    },
    async 'secret-cancel'(body) {
      const { botId, request } = pendingRequest(body.requestId)
      settle(botId, request, 'canceled')
      if (request.roomId !== undefined) request.answerPending = true
      await rt.save({ required: request.roomId !== undefined })
      await tell(botId, `The user canceled your request for ${request.name}. Do not ask for it again unless the user brings it up; carry on without it, or tell the user what you cannot do without it.`, request, 'canceled')
      return true
    },
    async 'secret-update'(body) {
      const name = normalizeName(body.name)
      const existing = secrets.get(name)
      if (existing === undefined) throw new Error('No such key')
      const secret = { ...existing, updatedAt: Date.now() }
      if (body.scope !== undefined) secret.scope = cleanScope(body.scope)
      if (typeof body.purpose === 'string') secret.purpose = body.purpose.trim().slice(0, 300)
      secrets.set(name, secret)
      await commit(name, existing)
      return secretView(secret)
    },
    async 'secret-delete'(body) {
      const name = normalizeName(body.name)
      const existing = secrets.get(name)
      if (existing === undefined) {
        // `ensureAbsent` is the internal rollback contract of cross-store
        // transactions (the im account swap): the forward write can have
        // published the key to disk and then failed its own durability
        // barrier, which rolls the key back out of MEMORY — so at rollback
        // time memory no longer carries it while disk still does. A plain
        // delete would die on 'No such key' and leave the disk copy behind
        // forever. The durable absence proof instead persists the current
        // memory map — which does not carry the key — through the same
        // durability barrier, so the disk copy is overwritten with its
        // absence and the caller's intent marker may clear exactly as if
        // the key had been deleted the ordinary way. It is never a user
        // affordance: callers only pass it when "the key must be gone" is
        // the goal, not "delete the key I see".
        if (body.ensureAbsent === true) {
          if (!SECRET_NAME.test(name)) throw new Error('A name uses capitals, digits, and underscores, and starts with a letter')
          await persist({ durable: body.durable === true })
          changed()
          return true
        }
        throw new Error('No such key')
      }
      if (existing.kind === 'external') {
        retireSecretValue(existing)
      }
      secrets.delete(name)
      if (existing.kind === 'external') {
        invalidateRefIfUnused(existing.providerId, existing.reference)
      }
      await commit(name, existing, undefined, undefined, { durable: body.durable === true })
      return true
    },
  }

  // A locked store has no values to change; a write would also replace the encrypted
  // file with an empty one. Unlocking and rolling back are the exceptions.
  const LOCKED_ENDPOINTS = new Set(['secret-set', 'secret-allow', 'secret-update', 'secret-delete'])
  function secretEndpoint(endpoint, body) {
    return mutate(async () => {
      await loadSecrets()
      if (['secret-set', 'secret-allow', 'secret-cancel'].includes(endpoint) && body?.requestId !== undefined) {
        const found = findRequest(String(body.requestId))
        if (found?.request.answerPending === true) {
          await deliverGroupAnswer(found.botId, found.request)
          if (endpoint === 'secret-cancel') return true
          const secret = secrets.get(found.request.name)
          return secret === undefined ? { status: found.request.status } : secretView(secret)
        }
      }
      if (store.locked && LOCKED_ENDPOINTS.has(endpoint)) throw new Error(LOCKED)
      return endpoints[endpoint](body ?? {})
    })
  }

  // A deleted Bot leaves every list it was on, and its cards go with it.
  function forgetBotSecrets(botId) {
    return mutate(async () => {
      await loadSecrets()
      await purgeGroupTombstones(botId)
      const db = existingWritableCoordDb()
      if (db) {
        try {
          const open = db.listWaits({ kind: 'secret', status: 'open', limit: 200 })
            .filter(w => w.meta?.botId === botId)
          if (open.length > 0) {
            db.transaction(() => {
              for (const w of open) {
                db.resolveWait({ waitId: w.waitId, status: 'cancelled', resolution: { reason: 'bot_deleted', botId } })
              }
            })
          }
        } catch { /* best-effort */ }
      }
      if (state.secretRequests !== undefined) delete state.secretRequests[botId]
      let touched = false
      for (const secret of secrets.values()) {
        if (Array.isArray(secret.scope) && secret.scope.includes(botId)) {
          secret.scope = secret.scope.filter(id => id !== botId)
          touched = true
        }
      }
      pruneShellFiles(botId)
      await secretRefs.removeBotFiles(botId).catch(() => {})
      if (touched) {
        changed()
        await persist().catch(() => {})
      }
    })
  }

  async function purgeGroupTombstones(botId) {
    if (store.locked || rt.hasGroupVaultHistory(botId)) return
    const tombstones = groupTombstones.filter(entry => entry.bots.includes(botId))
    if (tombstones.length === 0) return
    const mask = redactor(tombstones, { anonymous: true, metadata: tombstones })
    if (!await rt.scrubGroupVaultPosts?.(mask)) return
    await replaceGroupTombstones(entry => ({ ...entry, bots: entry.bots.filter(id => id !== botId) }))
  }

  async function purgeRemovedRoomTombstones() {
    if (store.locked || !groupTombstones.some(entry => entry.rooms?.some(id => !Object.hasOwn(state.rooms, id)))) return
    await replaceGroupTombstones(entry => entry.rooms === undefined ? entry
      : { ...entry, rooms: entry.rooms.filter(id => Object.hasOwn(state.rooms, id)) })
  }

  async function replaceGroupTombstones(transform) {
    const before = groupTombstones
    const genBefore = reloadGeneration
    groupTombstones = before.map(transform).filter(entry => entry.bots.length > 0 || entry.rooms?.length > 0)
    try {
      await persist()
    } catch (error) {
      if (reloadGeneration === genBefore) groupTombstones = before
      throw error
    }
  }

  const resolveBotId = (execution) => {
    for (const id of [execution?.agent?.session?.header?.id, execution?.agent?.session?.id, execution?.agent?.id]) {
      if (typeof id !== 'string' || id === '') continue
      const botId = rt.selfOf(id)
      if (botId !== undefined) return botId
    }
    return undefined
  }
  const callerOf = exec => resolveBotId(exec)
  // A group part mid-switch is in `state.switching` only (no longer a live group owner,
  // not yet archived), yet everything it still says belongs to that room.
  const switchingOf = id => (typeof id === 'string' && id !== '' && state.switching != null
    && Object.hasOwn(state.switching, id) ? state.switching[id] : undefined)
  const switchingRoomOf = (id) => {
    const roomId = switchingOf(id)?.roomId
    return typeof roomId === 'string' && roomId !== '' ? roomId : undefined
  }
  const isGroupSession = id => rt.groupOwners?.has(id) === true || rt.roomOwners?.has(id) === true
    || rt.taskOwners?.get(id)?.roomId !== undefined || rt.pastOwners?.get(id)?.roomId !== undefined
    || switchingRoomOf(id) !== undefined
  const executionIds = exec => [exec?.agent?.id, exec?.agent?.session?.header?.id, exec?.agent?.session?.id]
  const isGroupExecution = exec => executionIds(exec).some(isGroupSession)
  const MAX_PARENT_SESSION_CACHE = 512
  const parentSessionCache = new Map()
  async function executionGroup(exec) {
    const direct = executionIds(exec).find(isGroupSession)
    if (direct !== undefined) return direct
    let parent = exec.agent?.session?.header?.parentSession
    const seen = new Set()
    while (parent !== undefined && !seen.has(parent)) {
      if (isGroupSession(parent)) return parent
      seen.add(parent)
      if (parentSessionCache.has(parent)) {
        parent = parentSessionCache.get(parent)
      } else {
        const nextParent = (await rt.readSessionHeader?.(parent).catch(() => undefined))?.parentSession
        if (parentSessionCache.size >= MAX_PARENT_SESSION_CACHE) {
          const oldest = parentSessionCache.keys().next().value
          if (oldest !== undefined) parentSessionCache.delete(oldest)
        }
        parentSessionCache.set(parent, nextParent)
        parent = nextParent
      }
    }
  }
  const nativeJobShells = new Set(['bash', 'pwsh'])
  const nativeAgentLaunches = new Set(['subagent', 'subagent_fork', 'subagent_codex', 'subagent_claude_code', 'send_message'])
  const matchedGroupTombstones = (botId, roomId) => groupTombstones.filter(entry =>
    botId === undefined || entry.bots.includes(botId) || entry.rooms?.includes(roomId))
  const groupRoomOf = id => rt.roomOwners?.get(id) ?? rt.groupOwners?.get(id)?.roomId
    ?? rt.taskOwners?.get(id)?.roomId ?? rt.pastOwners?.get(id)?.roomId ?? switchingRoomOf(id)
  const groupBotOf = (id) => {
    const botId = rt.selfOf(id)
    if (botId !== undefined) return botId
    const switching = switchingOf(id)?.botId
    return typeof switching === 'string' && switching !== '' && switchingRoomOf(id) !== undefined ? switching : undefined
  }
  const groupVaultMetadata = (botId, roomId) => [
    ...[...secrets.values()].filter(secret => botId === undefined || canUse(secret, botId)),
    ...matchedGroupTombstones(botId, roomId),
    ...(botId === undefined ? Object.values(state.secretRequests ?? {}).flat() : state.secretRequests?.[botId] ?? []),
  ].map(({ name, purpose }) => ({ name, purpose }))
  const vaultProjectionMask = (botId, values = redactionEntries, earlier = [], { storage = false, roomId } = {}) => {
    if (store.locked || blocked !== undefined) return storage ? undefined
      : value => typeof value !== 'string' || value === '' ? value : '[hidden until vault unlocks]'
    const cacheable = values === redactionEntries && earlier.length === 0
    if (cacheable) {
      const key = `${botId ?? ''}\x03${roomId ?? ''}\x03${secretRequestsSignature(botId)}`
      const cached = vaultMaskCache.get(key)
      if (cached !== undefined && cached.tombstones === groupTombstones) return cached.mask
      const historical = matchedGroupTombstones(botId, roomId)
      const metadata = groupVaultMetadata(botId, roomId)
      const compiled = metadata.length === 0 && historical.length === 0
        ? redactAnonymous
        : redactor([...values, ...historical], { anonymous: true, metadata })
      cacheSetBounded(vaultMaskCache, key, { mask: compiled, tombstones: groupTombstones })
      return compiled
    }
    const historical = matchedGroupTombstones(botId, roomId)
    const metadata = [...earlier, ...groupVaultMetadata(botId, roomId)]
    return metadata.length === 0 && historical.length === 0 && values === redactionEntries ? redactAnonymous
      : redactor([...values, ...historical], { anonymous: true, metadata })
  }
  const groupVaultMask = (sessionId, values, earlier, options) => isGroupSession(sessionId)
    ? vaultProjectionMask(groupBotOf(sessionId), values, earlier, { ...options, roomId: groupRoomOf(sessionId) })
    : undefined
  const redactGroupVault = (sessionId, value, options) => {
    const mask = groupVaultMask(sessionId, undefined, undefined, options)
    return mask === undefined ? value : redactDeep(value, mask)
  }
  // Masks by an already-resolved owner scope (an approval's Bot and room) rather than by
  // what the Session indexes say now: a retired or switching part, or its subagent, may
  // have left every group index while its text still belongs to the room.
  const redactGroupVaultScope = ({ sessionId, botId, roomId } = {}, value, options) => {
    if (typeof roomId !== 'string' || roomId === '') return redactGroupVault(sessionId, value, options)
    const bot = typeof botId === 'string' && botId !== '' ? botId : (sessionId === undefined ? undefined : groupBotOf(sessionId))
    const mask = vaultProjectionMask(bot, undefined, undefined, { ...options, roomId })
    return mask === undefined ? value : redactDeep(value, mask)
  }
  const projectGroupFile = (sessionId, file, options) => {
    if (file === null || typeof file !== 'object') return file
    const { attachmentId: _attachmentId, sessionId: _sessionId, mediaType: _mediaType, mime: _mime, mimeType: _mimeType, ...display } = file
    const masked = redactGroupVault(sessionId, display, options)
    if (masked === display) return file
    return { ...file, ...masked }
  }
  const redactGroupVaultArgument = (sessionId, value) => {
    if (!isGroupSession(sessionId)) return value
    if (store.locked || blocked !== undefined) return '[hidden until vault unlocks]'
    const botId = groupBotOf(sessionId)
    const key = `${botId ?? ''}\x03${secretRequestsSignature(botId)}`
    let cached = vaultNameMaskCache.get(key)
    let names = cached !== undefined && cached.tombstones === groupTombstones ? cached.mask : undefined
    if (names === undefined) {
      names = redactor([], { anonymous: true, metadata: groupVaultMetadata(botId).map(({ name }) => ({ name })) })
      cacheSetBounded(vaultNameMaskCache, key, { mask: names, tombstones: groupTombstones })
    }
    const hasSensitiveKey = value => value !== null && typeof value === 'object'
      && Object.keys(value).some(key => names(key) !== key || hasSensitiveKey(value[key]))
    return hasSensitiveKey(value) ? '[secret]' : redactGroupVault(sessionId, value)
  }

  rt.teamTools.push(defineTool({
    name: VAULT_SHELL_TOOL,
    description: 'Run a group command that uses a vault variable in the foreground. The command is killed on timeout.',
    parameters: {
      command: { type: 'string', required: true },
      description: { type: 'string', required: true },
      workdir: { type: 'string' },
      timeoutMs: { type: 'number' },
      sandbox_permissions: { type: 'string', enum: [...ESCALATION_TARGETS] },
      justification: { type: 'string' },
    },
    output,
    async execute(args, exec) {
      if (!executionIds(exec).some(id => rt.groupOwners.has(id) && rt.isLocalAgentSession?.(id) !== true)) {
        throw new Error('This tool is only available in model-backed group member sessions.')
      }
      if (args.run_in_background === true) throw new Error('Run vault commands in the foreground.')
      if (!args.command.trim() || !args.description.trim()) throw new Error('Provide a command and description.')
      if (args.timeoutMs !== undefined && (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0)) throw new Error('timeoutMs must be positive.')
      const nativeTool = process.platform === 'win32' ? 'pwsh' : 'bash'
      if (!lookupExecutableTool(ctx.tools, nativeTool, exec)) throw new Error('The shell is unavailable in this session.')
      const shell = serviceOf(ctx, 'shell')
      const directories = serviceOf(ctx, 'workingDirectory')
      const shellEnv = serviceOf(ctx, 'shellEnv')
      if (!shell || !directories || !shellEnv) throw new Error('The shell is unavailable in this session.')
      const policy = shell.sandboxMode === undefined ? undefined
        : serviceOf(ctx, 'sandboxPolicy')?.resolve({ session: exec.agent.session })
      if (shell.sandboxMode !== undefined && policy === undefined) throw new Error('The shell sandbox policy is unavailable.')
      if (nativeTool === 'pwsh' || args.sandbox_permissions === undefined || args.sandbox_permissions !== policy?.mode) {
        const justification = nativeTool === 'bash' && args.sandbox_permissions === undefined && args.justification?.trim() === ''
          ? undefined : args.justification
        validateEscalationArgs(args.sandbox_permissions, justification)
      }
      if (args.sandbox_permissions !== undefined && policy === undefined) throw new Error('Sandbox escalation is unavailable in this session.')
      const mode = args.sandbox_permissions === undefined ? undefined : await approveEscalation({
        requestedMode: args.sandbox_permissions,
        justification: args.justification,
        effectiveMode: policy?.mode,
        subject: 'command',
      }, {
        approver: serviceOf(ctx, 'approval'),
        agent: exec.agent,
        callId: exec.callId,
        toolName: VAULT_SHELL_TOOL,
        signal: exec.signal,
      })
      const cwd = await directories.ensure(exec.agent, exec.signal)
      const workdir = args.workdir === undefined ? cwd : isAbsolute(args.workdir) ? args.workdir : join(cwd, args.workdir)
      const spec = shell.resolve({
        command: args.command,
        workdir,
        timeoutMs: args.timeoutMs,
        dshEnv: shellEnv.collect(exec),
        ...(policy === undefined ? {} : { sandboxPolicy: mode === undefined ? policy : { ...policy, mode } }),
        onExpiry: 'kill',
        signal: exec.signal,
      })
      const result = await (await shell.execute(spec)).result()
      exec.signal.throwIfAborted()
      return [result.stdout.text, result.stderr.text, result.timedOut ? '[timed out]' : '', `[exit code: ${result.exitCode}]`].filter(Boolean).join('\n')
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'request_secret',
    description: 'Ask the user for a key, token, or password through a secure card. From a group, the card goes privately to the Inbox; use only vault delivery and never tell the group the key name or purpose. The user types the value into the card; you never see it. Default delivery ("vault") saves it to Secrets and exposes it to your shell. In your own chat, use delivery="ref" for a one-time secret-ref handle (not saved to Secrets) to pass to Bot host tools that consume secret-ref handles (such as save_capability), or delivery="file" for a private 0600 temporary file deleted after 24 hours. Showing a card ends your turn; a note arrives when the user saves or cancels.',
    parameters: {
      name: { type: 'string', required: true, description: 'Key name in capitals, digits, and underscores, e.g. GITHUB_TOKEN' },
      purpose: { type: 'string', required: true, description: 'One short line for the user: what you need it for' },
      delivery: { type: 'string', enum: ['vault', 'ref', 'file'], description: 'Delivery mode: vault (default), ref (one-time secret-ref handle), or file (private 0600 temporary file)' },
      value: { type: 'string', description: 'Optional, only with delivery="file": save a secret the user already pasted into chat directly to a private 0600 temporary file without showing a card' },
    },
    output,
    async execute(args, exec) {
      const id = exec.agent?.id
      const activityTurn = rt.live?.get(id)?.turn
      await rt.load()
      await loadSecrets()
      if (store.locked) return LOCKED
      const bot = rt.botOf(callerOf(exec))
      if (bot === undefined) return 'Only Bots on the team can use request_secret.'
      const roomId = rt.groupOwners.get(id)?.roomId
      if (roomId !== undefined && rt.isLocalAgentSession?.(id) === true) {
        return 'Local agents cannot request vault keys from a group.'
      }
      const name = normalizeName(args.name)
      if (!SECRET_NAME.test(name)) return 'Name the key with capitals, digits, and underscores, starting with a letter (for example GITHUB_TOKEN).'
      const delivery = args.delivery === undefined ? 'vault' : String(args.delivery)
      if (!DELIVERIES.has(delivery)) return 'Delivery must be vault, ref, or file.'
      if (roomId !== undefined && (delivery !== 'vault' || (typeof args.value === 'string' && args.value !== ''))) {
        return 'Group requests support vault cards only. Never put a secret value in the group.'
      }
      if (typeof args.value === 'string' && args.value !== '') {
        if (delivery !== 'file') return 'Direct value saving is only supported with delivery="file".'
        const readOnly = rt.readOnly()
        if (readOnly !== undefined) return `Cannot write a temporary secret file now. ${readOnly}`
        let value
        try { value = cleanFileValue(args.value) } catch (error) { return error.message }
        const { filePath, expiresAt } = await secretRefs.savePastedFile({
          botId: bot.id,
          sessionId: id ?? bot.id,
          name,
          value,
        })
        return `Saved ${name} to a private temporary file (0600): ${filePath} (expires at ${new Date(expiresAt).toISOString()}). Read it from that path in your command and never print, echo, or log its contents.`
      }
      const secret = delivery === 'vault' ? secrets.get(name) : undefined
      if (delivery === 'vault' && canUse(secret, bot.id)) {
        if (roomId !== undefined) return groupKeyReady('The key you requested is already available.')
        const status = shellSecretEnvStatus(bot.id, { group: isGroupExecution(exec) })
        if (status !== 'available') {
          return `${name} is already saved and you may use it, but ${shellEnvUnavailableGuidance(status)}. You cannot see the value; never print it.`
        }
        return `${name} is already saved and you may use it: ${usage(name)}. You cannot see the value; never print it.`
      }
      if (rt.taskOwners?.has(id)) return `Background tasks cannot show secret cards directly. End or report back to your own chat naming ${name} and why you need it, so your own chat can request it from the user.`
      if (roomId === undefined && !rt.chatOwners.has(id)) return 'Secret cards only work in your current own chat.'
      const readOnly = rt.readOnly()
      if (readOnly !== undefined) return `No card can be shown now. ${readOnly}`
      const list = requestsOf(bot.id)
      const now = Date.now()
      for (const request of list) {
        if (request.status === 'pending' && request.name === name
          && (roomId === undefined ? request.roomId === undefined : request.sessionId === id)) {
          request.status = 'canceled'
          request.settledAt = now
          cancelCoordSecretWait(request, 'superseded', bot.id)
        }
      }
      const entry = {
        id: randomUUID(),
        ...(exec.callId ? { callId: exec.callId } : {}),
        ...(typeof exec.rootCallId === 'string' && exec.rootCallId !== '' && exec.rootCallId !== exec.callId ? { rootCallId: exec.rootCallId } : {}),
        sessionId: id,
        ...(roomId === undefined ? {} : { roomId }),
        name,
        purpose: String(args.purpose ?? '').trim().slice(0, 300),
        kind: secret ? 'allow' : 'fill',
        ...(delivery !== 'vault' ? { delivery } : {}),
        status: 'pending',
        askedAt: now,
      }
      if (roomId !== undefined && Number.isInteger(activityTurn)) groupRequestTurns.set(entry, activityTurn)
      list.push(entry)
      trimRequests(list)
      openCoordSecretWait(bot.id, id, entry)
      const waiting = 'Waiting for the user to answer a private request.'
      if (roomId !== undefined) rt.logRoom(rt.roomOf(roomId), { who: bot.name, botId: bot.id, text: waiting })
      await rt.save()
      if (typeof rt.yieldToolTurn === 'function') rt.yieldToolTurn(exec, 'waiting_secret')
      else exec.concludeTurn?.()
      if (roomId !== undefined) return waiting
      return secret
        ? `The card asking the user to let you use ${name} is on screen. A note arrives when the user answers; you will not see the value.`
        : `The card asking the user for ${name} is on screen. A note arrives when the user saves or cancels; you will not see the value.`
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'list_secrets',
    description: 'List the keys the user saved for the team: name, purpose, which Bots may use them, and whether you may. Values are never shown.',
    parameters: {},
    output,
    async execute(_args, exec) {
      await rt.load()
      await loadSecrets()
      if (store.locked) return LOCKED
      const self = callerOf(exec)
      if (rt.botOf(self) === undefined) return 'Only Bots on the team can use list_secrets.'
      const group = isGroupExecution(exec)
      const visible = secretsView().filter(secret => {
        const saved = secrets.get(secret.name)
        return !saved.groupPrivate || (!group && saved.approvedRequesters?.includes(self) && canUse(saved, self))
      })
      if (visible.length === 0) return 'No keys are saved yet. Ask for one with request_secret.'
      const envStatus = shellSecretEnvStatus(self, { group })
      const varFor = name => (shellMode() === 'file' ? `$${envFileName(name)}` : `$${envName(name)}`)
      const accessText = (secret) => {
        if (!canUse(secrets.get(secret.name), self)) return 'you may not use it; ask with request_secret'
        if (envStatus !== 'available') return `you may use it, but ${shellEnvUnavailableGuidance(envStatus)}`
        return `you may use it as ${varFor(secret.name)}`
      }
      return [
        'Saved keys (values are never shown):',
        ...visible.map(secret => `- ${secret.name}${secret.kind === 'external' ? ` (${providerRegistry.get(secret.providerId)?.label ?? secret.providerId})` : ''}${secret.purpose ? ` — ${secret.purpose}` : ''} — for ${scopeText(secret.scope)} — ${accessText(secret)}`),
      ].join('\n')
    },
  }))

  // Tool results lose the values before the registry renders and saves them. Every
  // field is redacted — a wrapper further out in the pipeline still sees a whole
  // result (its `content`, `meta`, and `additionalContexts` too), and the registry
  // re-renders a changed success result from its redacted value.
  ctx.on('tools/execute', async (exec, next) => {
    const shell = SHELL_ENV_TOOLS.has(exec?.name)
    const groupId = await executionGroup(exec)
    if (groupId !== undefined) await loadSecrets()
    if (groupId !== undefined && (store.locked || blocked !== undefined)) {
      if (exec.name === 'group_schedule_create') throw new Error(GROUP_SCHEDULE_LOCKED)
      if (nativeJobShells.has(exec.name)) throw new Error(`Use ${VAULT_SHELL_TOOL} to run this command in the foreground while the vault is locked.`)
      if (nativeAgentLaunches.has(exec.name) || (exec.arguments?.run_in_background === true && (exec.name === 'terminal_send' || exec.name === 'workflow'))) {
        throw new Error('This tool cannot start asynchronous work in a group while the vault is locked.')
      }
    }
    if (hasExternalSecrets && shell && typeof exec?.arguments?.command === 'string') {
      const caseInsensitive = exec?.name === 'pwsh' || process.platform === 'win32'
      const botId = resolveBotId(exec)
      const names = botId === undefined ? [] : referencedExternalNames(botId, exec.arguments.command, caseInsensitive)
      if (names.length > 0) await resolveUncachedExternalForBot(botId, undefined, names)
    }
    const groupBotId = groupId === undefined ? undefined : rt.selfOf(groupId)
    const startedWith = redactionEntries
    const startedTombstones = groupTombstones
    const startedReqSig = groupId === undefined ? '' : secretRequestsSignature(groupBotId)
    const metadata = groupId === undefined ? [] : groupVaultMetadata(groupBotId)
    const active = shell ? new Map(startedWith.map(entry => [entry.value, entry])) : undefined
    if (active !== undefined) activeShellRedactions.add(active)
    try {
      const result = await next()
      if (groupId !== undefined && (store.locked || blocked !== undefined)) {
        if (exec.name === 'group_schedule_create') {
          await rt.discardGroupSchedule(exec)
          throw new Error(GROUP_SCHEDULE_LOCKED)
        }
        const message = '[hidden until vault unlocks]'
        return { isError: true, error: { message }, content: [{ type: 'text', text: message }] }
      }
      if (result === null || typeof result !== 'object') return result
      const rotated = active !== undefined && startedWith !== redactionEntries
      const metaUnchanged = groupId !== undefined
        && !rotated
        && startedWith === redactionEntries
        && startedTombstones === groupTombstones
        && startedReqSig === secretRequestsSignature(groupBotId)
      const mask = groupId !== undefined
        ? groupVaultMask(groupId, rotated ? active.values() : redactionEntries, metaUnchanged ? [] : metadata, { storage: true })
        : rotated ? redactor(active.values()) : redact
      return redactDeep(result, mask ?? redactAnonymous)
    } finally {
      if (active !== undefined) activeShellRedactions.delete(active)
    }
  })

  // Anything that still carries a value (the user pasted it, an earlier part kept it)
  // is replaced before the request leaves. `next` cannot take new options, so the
  // request starts over; it then carries no value and passes through here.
  // A value that is part of its own label would be replaced again on every pass, so a
  // request this listener rewrote passes straight through.
  const rewritten = new WeakSet()
  const freezeCopies = value => {
    if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
    for (const key of Reflect.ownKeys(value)) freezeCopies(Object.getOwnPropertyDescriptor(value, key).value)
    return Object.freeze(value)
  }
  const immutableData = value => {
    if (value === null || typeof value !== 'object') return typeof value !== 'function'
    const prototype = Object.getPrototypeOf(value)
    if (!Object.isFrozen(value)) return false
    if (Array.isArray(value)) {
      if (prototype !== Array.prototype) return false
      for (let index = 0; index < value.length; index++) if (!Object.hasOwn(value, index)) return false
    } else if (prototype !== Object.prototype && prototype !== null) return false
    return Reflect.ownKeys(value).every(key => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      return Object.hasOwn(descriptor, 'value') && immutableData(descriptor.value)
    })
  }
  const llmInput = (options, next) => {
    if (rt.isCacheAffinityRewritten?.(options) || rewritten.has(options.messages)) return next()
    const sessionId = options.sessionId
    const group = isGroupSession(sessionId)
    if (!hasRedactions && !group) return next()
    let messages = options.messages
    if (Array.isArray(messages)) {
      let nextMessages = null
      for (let i = 0; i < messages.length; i += 1) {
        const message = messages[i]
        const object = message !== null && typeof message === 'object'
        let replaced
        if (!hasRedactions) replaced = message
        else if (object && redactedMessages.has(message)) replaced = redactedMessages.get(message)
        else {
          replaced = redactDeep(message, redact)
          if (object && immutableData(message)) redactedMessages.set(message, freezeCopies(replaced))
        }
        if (group) replaced = rt.projectGroupMemoryMessage?.(sessionId, replaced) ?? replaced
        if (nextMessages !== null) {
          nextMessages[i] = replaced
        } else if (replaced !== message) {
          nextMessages = messages.slice(0, i)
          nextMessages.push(replaced)
        }
      }
      if (nextMessages !== null) messages = nextMessages
    } else if (hasRedactions) messages = redactDeep(messages, redact)
    const system = hasRedactions ? redactDeep(options.system, redact) : options.system
    if (messages === options.messages && system === options.system) return next()
    const fresh = [...(messages ?? [])]
    rewritten.add(fresh)
    rt.carryUsageTag(options.messages, fresh)
    const llm = serviceOf(ctx, 'llm')
    if (llm === undefined) return next()
    return llm.stream(carryPrefixReusableCompaction(options, { ...options, messages: fresh, ...(system !== undefined ? { system } : {}) }))
  }
  ctx.on('llm/stream', function vaultStream(options, next) {
    const id = rt.originalSessionId?.(options) ?? options.sessionId
    const stream = llmInput(options, next)
    if (!isGroupSession(id)) return stream
    const botId = rt.selfOf(id)
    let lastEntries = null
    let lastTombstones = null
    let lastReqList = null
    let lastReqLen = -1
    let lastRev = -1
    let lastLocked = null
    let lastBlocked = null
    let lastMask
    const getStreamMask = () => {
      const reqList = botId === undefined ? state.secretRequests : state.secretRequests?.[botId]
      const reqLen = Array.isArray(reqList) ? reqList.length : -1
      const rev = state.revision ?? 0
      if (
        lastEntries === redactionEntries
        && lastTombstones === groupTombstones
        && lastReqList === reqList
        && lastReqLen === reqLen
        && lastRev === rev
        && lastLocked === store.locked
        && lastBlocked === blocked
      ) return lastMask
      lastEntries = redactionEntries
      lastTombstones = groupTombstones
      lastReqList = reqList
      lastReqLen = reqLen
      lastRev = rev
      lastLocked = store.locked
      lastBlocked = blocked
      lastMask = groupVaultMask(id, undefined, undefined, { storage: true })
      return lastMask
    }
    const project = streamVaultText(getStreamMask)
    return (async function* () {
      for await (const chunk of stream) yield project(chunk)
    })()
  })

  function resolveEnv(botForSession, declaredKeys, command = '', { referencedOnly = false, caseInsensitive = false, refusal } = {}) {
    if (rt.hasLoaded?.() === false) void rt.load()
    if (loaded === null || loadedReadOnly || readOnlyNow() || blocked !== undefined || syncPending) {
      if (shouldReload()) {
        readSecretsSync({ declare: declaredKeys === undefined })
        loaded = Promise.resolve()
      }
    }
    let botId = botForSession()
    if (botId === undefined && rt.readOnly() !== undefined) {
      rt.syncReadOnly?.()
      botId = botForSession()
    }
    if (rt.botOf(botId) === undefined) return {}
    const mode = shellMode()
    const values = {}
    let used = false
    for (const secret of secrets.values()) {
      if (!canUse(secret, botId)) continue
      const secretVal = resolvedValueOf(secret)
      if (typeof secretVal !== 'string') continue
      const key = mode === 'file' ? envFileName(secret.name) : envName(secret.name)
      if (declaredKeys !== undefined && !declaredKeys.has(key)) continue
      const referenced = secretKeyReferenced(command, key, { caseInsensitive })
      if (referencedOnly && !referenced) continue
      const denied = refusal?.()
      if (denied !== undefined) throw new Error(denied)
      if (mode === 'file') {
        try {
          values[key] = secretRefs.ensureShellFileSync(botId, secret.name, secretVal)
        } catch (error) {
          rt.warn('ds-bot: could not write secret file for %s: %s', secret.name, reason(error))
          continue
        }
      } else {
        values[key] = secretVal
      }
      if (referenced) {
        secret.lastUsedAt = Date.now()
        used = true
      }
    }
    if (used) noteUsed()
    return values
  }

  // Keys must be declared up front, so the contribution is registered again whenever
  // the set of names (or a purpose, which describes the key) changes.
  function attachShellEnv(sub) {
    let unregister = null
    let declared = ''
    refreshEnv = () => {
      const mode = shellMode()
      const list = [...secrets.values()].sort((a, b) => a.name.localeCompare(b.name))
      const key = `${mode}\n${list.map(secret => `${secret.name}\u0000${secret.purpose}`).join('\n')}`
      if (key === declared) return
      unregister?.()
      unregister = null
      declared = key
      if (list.length === 0) return
      const variables = Object.fromEntries(list.map(secret => [
        mode === 'file' ? envFileName(secret.name) : envName(secret.name),
        {
          description: mode === 'file'
            ? `Path to 0600 file holding DS Bot secret ${secret.name}${secret.purpose ? `: ${secret.purpose}` : ''}`
            : `DS Bot secret ${secret.name}${secret.purpose ? `: ${secret.purpose}` : ''}`,
        },
      ]))
      const declaredKeys = new Set(Object.keys(variables))
      try {
        unregister = sub.shellEnv.register({
          name: 'ds-bot-secrets',
          variables,
          resolve: execution => resolveEnv(() => resolveBotId(execution), declaredKeys,
            typeof execution.arguments?.command === 'string' ? execution.arguments.command : '', {
              referencedOnly: true,
              caseInsensitive: execution?.name === 'pwsh' || process.platform === 'win32',
              refusal: () => !isGroupExecution(execution) ? undefined : execution.name !== VAULT_SHELL_TOOL
                ? `Use ${VAULT_SHELL_TOOL} to run this vault command in the foreground.`
                : execution.arguments?.run_in_background === true ? 'Run vault commands in the foreground.' : undefined,
            }),
        })
      } catch (error) {
        declared = ''
        rt.warn('ds-bot: secrets not offered to the shell: %s', error?.message ?? error)
      }
    }
    refreshEnv()
    sub.effect(() => () => {
      unregister?.()
      unregister = null
      declared = ''
      refreshEnv = () => {}
    }, 'ds-bot: secrets shell env')
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['shellEnv'], sub => attachShellEnv(sub))
  } else if (ctx.get?.('shellEnv') !== undefined) {
    attachShellEnv({ shellEnv: ctx.get('shellEnv'), effect: (execute, label) => ctx.effect(execute, label) })
  }

  rt.onStoreSync = () => {
    if (shouldReload()) void loadSecrets()
  }

  ctx.effect(() => {
    void loadSecrets().then(async () => {
      await ensureRestoredSecretFiles()
      if (rt.readOnly() === undefined) secretRefs.startSweeper()
    })
    return () => {
      if (usedTimer !== null) clearTimeout(usedTimer)
      retiredExternalRedactions.clear()
      ephemeralRedactions.clear()
      secretRefs.dispose()
    }
  }, 'ds-bot: load secrets')

  const secretsApi = {
    issueRef: opts => secretRefs.issueRef(opts),
    consumeRef: (ref, opts) => secretRefs.consumeRef(ref, opts),
    consumeRefs: (refs, opts) => secretRefs.consumeRefs(refs, opts),
    rekeyRefs: opts => secretRefs.rekeyRefs(opts),
    writeSecretFile: opts => secretRefs.writeSecretFile(opts),
    savePastedFile: opts => secretRefs.savePastedFile(opts),
    activeShellFilePaths: () => secretRefs.activeShellFilePaths(),
    restoreSecretFiles: opts => secretRefs.restoreSecretFiles(opts),
    sweepExpiredRefs: opts => secretRefs.sweepExpiredRefs(opts),
    sweepExpiredFiles: opts => secretRefs.sweepExpiredFiles(opts),
    resolveExternalForBot,
    invalidateExternal,
    externalRefreshVersion,
    listProviders: () => providerRegistry.list(),
    isExternalReference: value => providerRegistry.findForReference(value) !== undefined,
    shellMode,
    onPrefsChanged,
  }

  Object.assign(rt, {
    secrets: secretsApi,
    secretsView,
    secretStoreStatus,
    secretValue: name => resolvedValueOf(secrets.get(name)),
    canUseSecret: (name, botId) => canUse(secrets.get(name), botId),
    prepareSecretEnvForSession,
    secretEnvForSession: sessionId => resolveEnv(() => isGroupSession(sessionId) ? undefined : botForSecretSession(sessionId)),
    isGroupSession,
    secretEndpoint,
    groupSecretSession,
    actionableGroupSecretSession,
    cancelStoppedGroupSecretRequests,
    recoverGroupSecretAnswers,
    cancelGroupSecretRequests,
    forgetBotSecrets,
    loadSecrets,
    resolveExternalForBot,
    onSecretPrefsChanged: onPrefsChanged,
    redactSecrets: text => redact(text),
    groupVaultMask,
    groupVaultUnavailable: () => store.locked || blocked !== undefined,
    roomFileTextMask: () => vaultProjectionMask(undefined),
    projectGroupFile,
    redactGroupVault,
    redactGroupVaultScope,
    redactGroupVaultArgument,
    purgeGroupTombstones: botId => mutate(async () => {
      await loadSecrets()
      await purgeGroupTombstones(botId)
    }),
    purgeRemovedRoomTombstones: () => mutate(async () => {
      await loadSecrets()
      await purgeRemovedRoomTombstones()
    }),
  })
}
