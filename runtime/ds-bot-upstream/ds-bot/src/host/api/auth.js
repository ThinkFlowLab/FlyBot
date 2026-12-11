// External API configuration, token store, scope/target authorization, rate limits,
// DNS-rebinding guards, and metadata-only audit log.
import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, watch } from 'node:fs'
import { appendFile, chmod, mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { writeFileFlushed, writeFileFlushedSync } from '../files.js'

export const DEFAULT_HOST = '127.0.0.1'
export const DEFAULT_PORT = 17830
export const TOKEN_PREFIX = 'dsb_live_'
export const ALL_SCOPES = ['read', 'message', 'event:ingest', 'memory:write', 'approval', 'team:manage']
export const DEFAULT_SCOPES = ['read', 'message']
export const HIGH_RISK_SCOPES = new Set(['approval', 'team:manage'])

const CONFIG_FILE = 'api-config.json'
const TOKENS_FILE = 'api-tokens.json'
const TOKEN_USAGE_FILE = 'api-token-usage.json'
const AUDIT_FILE = 'api-audit.jsonl'
const LEGACY_MCP_FILE = 'mcp.json'
const LAST_USED_THROTTLE_MS = 60_000
const AUDIT_MAX_ENTRIES = 5_000
const AUDIT_ROTATE_CHECK_EVERY = 200
const TOKEN_NAME_MAX = 80
const QUERY_SECRET_RE = /[?&](?:token|api_key|apikey|access_token|auth|bearer|key)=/i
const scryptAsync = promisify(scrypt)
const DEFAULT_RATE_LIMIT = 120
const DEFAULT_CONCURRENT_RUNS = 4
const AUTH_WINDOW_MS = 60_000
const AUTH_FAILURE_LIMIT = 10
const VERIFICATION_TTL_MS = 30_000
const AUTH_CACHE_LIMIT = 1024
const positiveLimit = (value, fallback) => Number.isInteger(value) && value > 0 ? value : fallback

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return fallback }
}

const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const SYNC_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

function renameSyncWithRetry(temp, target, { attempts = 8 } = {}) {
  let lastError
  for (let i = 0; i < attempts; i += 1) {
    try {
      renameSync(temp, target)
      return
    } catch (error) {
      lastError = error
      if (!RENAME_RETRY_CODES.has(error?.code) || i === attempts - 1) throw error
      Atomics.wait(SYNC_SLEEP_BUFFER, 0, 0, 25 * (i + 1))
    }
  }
  throw lastError
}

function writeJsonAtomic(path, data) {
  mkdirSync(join(path, '..'), { recursive: true })
  const temp = `${path}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
  try {
    writeFileFlushedSync(temp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(temp, 0o600) } catch { /* windows */ }
    renameSyncWithRetry(temp, path)
  } finally {
    // Never strand a temp file next to the token store when the rename fails.
    try { if (existsSync(temp)) rmSync(temp, { force: true }) } catch { /* best-effort */ }
  }
}

// Windows antivirus/search indexing transiently locks freshly written files;
// retry the atomic rename a few times before giving up.
async function renameWithRetry(temp, target, { attempts = 5, canWrite } = {}) {
  let lastError
  for (let i = 0; i < attempts; i += 1) {
    if (canWrite && !canWrite()) return false
    try {
      await rename(temp, target)
      return true
    } catch (error) {
      lastError = error
      if (!RENAME_RETRY_CODES.has(error?.code) || i === attempts - 1) throw error
      await new Promise(resolve => setTimeout(resolve, 25 * (i + 1)))
    }
  }
  throw lastError
}

function hashSha256(salt, secret) {
  return createHash('sha256').update(`${salt}:${secret}`).digest('hex')
}

function hashScrypt(salt, secret) {
  return scryptSync(secret, salt, 32, { N: 16384, r: 8, p: 1 }).toString('hex')
}

function hashSha256Raw(token) {
  return createHash('sha256').update(token).digest('hex')
}

async function verifySecret(entry, secret, fullToken) {
  if (typeof entry?.hash !== 'string' || !/^[0-9a-f]{64}$/i.test(entry.hash)) return false
  let digest
  if (entry.hashAlgo === 'sha256-raw') {
    if (typeof fullToken !== 'string' || fullToken === '') return false
    digest = hashSha256Raw(fullToken)
  } else {
    if (typeof entry?.salt !== 'string') return false
    digest = entry.hashAlgo === 'scrypt'
      ? (await scryptAsync(secret, entry.salt, 32, { N: 16384, r: 8, p: 1 })).toString('hex')
      : hashSha256(entry.salt, secret)
  }
  const actual = Buffer.from(digest, 'hex')
  const expected = Buffer.from(entry.hash, 'hex')
  return actual.length > 0 && actual.length === expected.length && timingSafeEqual(actual, expected)
}

export function isLoopbackHost(host) {
  const clean = String(host ?? '').toLowerCase()
  if (clean === '::1') return true
  const match = /^(?:\[([^\]]+)\]|([^:\s/\\?#@]+))(?::([0-9]+))?$/.exec(clean)
  if (!match || (match[3] !== undefined && Number(match[3]) > 65535)) return false
  const hostname = match[1] ?? match[2]
  if (match[1] !== undefined) return hostname === '::1'
  return hostname === 'localhost' || (isIP(hostname) === 4 && hostname.startsWith('127.'))
}

export function normalizeConfig(raw) {
  const candidate = typeof raw?.host === 'string' ? raw.host.trim() : DEFAULT_HOST
  const validHost = candidate === 'localhost' || isIP(candidate) !== 0
  const host = validHost && (isLoopbackHost(candidate) || raw?.confirmLan === true) ? candidate : DEFAULT_HOST
  const port = Number.isInteger(raw?.port) && raw.port >= 0 && raw.port <= 65535 ? raw.port : DEFAULT_PORT
  return {
    enabled: raw?.enabled === true,
    host,
    confirmLan: !isLoopbackHost(host) && raw?.confirmLan === true,
    port,
    openaiCompat: raw?.openaiCompat === true,
    rateLimitPerMin: positiveLimit(raw?.rateLimitPerMin, DEFAULT_RATE_LIMIT),
    maxConcurrentRuns: positiveLimit(raw?.maxConcurrentRuns, DEFAULT_CONCURRENT_RUNS),
  }
}

function normalizeScopeName(scope) {
  const value = String(scope ?? '').trim()
  // Interop with event-driven branch's push gateway scope alias.
  if (value === 'events:write') return 'event:ingest'
  return value
}

function normalizeTokenScopes(raw) {
  if (!Array.isArray(raw)) return []
  const list = []
  for (const item of raw) {
    const scope = normalizeScopeName(item)
    if (scope === '*') {
      for (const known of ALL_SCOPES) if (!list.includes(known)) list.push(known)
      continue
    }
    if (ALL_SCOPES.includes(scope) && !list.includes(scope)) list.push(scope)
  }
  return list
}

function uniqueIds(list) {
  if (!Array.isArray(list)) return []
  return [...new Set(list.filter(item => typeof item === 'string').map(item => item.trim()).filter(Boolean))]
}

export function createApiAuth(rt) {
  const configPath = join(rt.home, CONFIG_FILE)
  const tokensPath = join(rt.home, TOKENS_FILE)
  const tokenUsagePath = join(rt.home, TOKEN_USAGE_FILE)
  const auditPath = join(rt.home, AUDIT_FILE)
  const legacyMcpPath = join(rt.home, LEGACY_MCP_FILE)

  let config = normalizeConfig(readJson(configPath, {}))
  let tokens = []
  let migratedLegacyMcp = false
  let writesSinceRotate = 0
  let auditDirReady = false
  let auditQueue = Promise.resolve()
  // Lines recorded but not yet consumed by a write. The writer drains this
  // array atomically (splice) at the moment a write starts, so a line pushed
  // after the drain can never be stranded in an already-written batch.
  const auditPending = []
  // Monotonic epoch incremented by clearAudit(): any writer loop started before
  // the clear MUST stop draining, so the clear's rm can never wipe post-clear entries.
  let auditEpoch = 0
  let auditWriteScheduled = false
  // Epoch of the drain currently scheduled or in flight. Entries recorded after
  // clearAudit() belong to a NEWER epoch, so a stale-epoch drain can never cover
  // them: recordAudit must schedule a fresh-epoch drain right away (inside the
  // serial queue, strictly behind clearAudit's rm) instead of trusting the stale
  // drain's tail re-enqueue, which would land behind flushAudit/readAudit/dispose.
  let auditScheduledEpoch = 0
  // High-frequency lastUsedAt timestamps live in their own async sidecar file
  // (api-token-usage.json), merged into reads on load. api-tokens.json keeps a
  // SINGLE synchronous writer (saveTokens) and can never be raced or clobbered
  // by background usage writes.
  let tokenUsage = Object.create(null)
  let usageQueue = Promise.resolve()
  // Bumped by every synchronous token mutation; a slow async reload started
  // before the mutation must never clobber the newer in-memory state.
  let tokenMutationSeq = 0
  let tokenReloadGen = 0
  let appliedReloadGen = 0
  let lastTokensStat = null
  let syncingTokens = false
  const tokenChangeListeners = new Set()
  let tokenWatcher = null
  let externalReloadInFlight = false
  let externalReloadPending = false
  let disposed = false
  // Sliding 60-second request timestamps per token keyId for optional per-minute limits.
  const rateWindows = new Map()
  // Active concurrent run counter per token keyId.
  const activeRuns = new Map()
  const authAttempts = new Map()
  // Per-address gate for uncached secret checks + single-flight map for scrypt
  // deduplication so valid bursts never consume failed-auth slots.
  const verifyGates = new Map()
  const inFlightVerify = new Map()
  const verified = new Map()
  let tokenVersion = ''
  const tokenFingerprint = entry => JSON.stringify({ ...entry, lastUsedAt: undefined })

  const writes = () => rt.readOnly?.() === undefined

  function statFromFs(st) {
    return {
      missing: false,
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
    }
  }

  function statTokensSync() {
    try {
      return statFromFs(statSync(tokensPath, { bigint: true }))
    } catch (error) {
      return error?.code === 'ENOENT' ? { missing: true } : null
    }
  }

  async function statTokensAsync() {
    try {
      return statFromFs(await stat(tokensPath, { bigint: true }))
    } catch (error) {
      return error?.code === 'ENOENT' ? { missing: true } : null
    }
  }

  function sameTokensStat(a, b) {
    if (!a || !b) return false
    if (a.missing || b.missing) return a.missing === b.missing
    return a.dev === b.dev
      && a.ino === b.ino
      && a.size === b.size
      && a.mtimeNs === b.mtimeNs
      && a.ctimeNs === b.ctimeNs
  }

  function stopTokenWatcher() {
    if (tokenWatcher === null) return
    const watcher = tokenWatcher
    tokenWatcher = null
    try { watcher.close() } catch { /* already closed */ }
  }

  function triggerExternalReload() {
    if (disposed) return
    if (externalReloadInFlight) {
      externalReloadPending = true
      return
    }
    externalReloadInFlight = true
    void reloadTokensAsync().finally(() => {
      externalReloadInFlight = false
      if (externalReloadPending) {
        externalReloadPending = false
        if (!disposed && tokenChangeListeners.size > 0) triggerExternalReload()
      }
    })
  }

  function syncTokenWatcher() {
    if (disposed || tokenChangeListeners.size === 0) {
      stopTokenWatcher()
      return
    }
    if (tokenWatcher !== null) return
    try {
      tokenWatcher = watch(rt.home, { persistent: false }, (_eventType, filename) => {
        if (filename && String(filename) !== TOKENS_FILE) return
        triggerExternalReload()
      })
      tokenWatcher.unref?.()
      tokenWatcher.on('error', () => {
        stopTokenWatcher()
      })
    } catch {
      tokenWatcher = null
    }
  }

  function onTokenChange(listener) {
    if (typeof listener !== 'function') return () => {}
    const wasEmpty = tokenChangeListeners.size === 0
    // Catch up synchronously before registering so a cross-process edit made
    // while no watcher was active (including coarse-timestamp same-size in-place
    // edits when starting from idle) is immediately visible without invoking
    // `listener` before the returned unsubscribe handle is assigned, and without
    // leaving an overlapping async read handle open against an immediate sync write.
    if (wasEmpty) reloadTokens()
    else syncTokensIfChangedSync()
    tokenChangeListeners.add(listener)
    syncTokenWatcher()
    let active = true
    return () => {
      if (!active) return
      active = false
      tokenChangeListeners.delete(listener)
      syncTokenWatcher()
    }
  }

  function notifyTokenChange(event = {}) {
    if (tokenChangeListeners.size === 0) return
    for (const listener of tokenChangeListeners) {
      try { listener(event) } catch { /* isolate */ }
    }
  }

  // One-time seamless migration from v0.3.9's standalone mcp.json into unified
  // api-config.json + api-tokens.json so existing MCP clients keep working without
  // rotating tokens or changing ports.
  function migrateLegacyMcpIfNeeded() {
    if (migratedLegacyMcp || !writes()) return
    if (existsSync(configPath)) {
      migratedLegacyMcp = true
      return
    }
    if (!existsSync(legacyMcpPath)) return
    migratedLegacyMcp = true
    const legacy = readJson(legacyMcpPath, null)
    if (!legacy || typeof legacy !== 'object') return
    const wasOn = legacy.on === true
    const legacyPort = Number.isInteger(legacy.port) && legacy.port >= 1024 && legacy.port <= 65535 ? legacy.port : DEFAULT_PORT
    config = normalizeConfig({
      enabled: wasOn,
      host: DEFAULT_HOST,
      port: wasOn ? legacyPort : DEFAULT_PORT,
      openaiCompat: false,
    })
    writeJsonAtomic(configPath, config)
    const legacyClients = Array.isArray(legacy.clients) ? legacy.clients : []
    if (legacyClients.length > 0) {
      const existing = loadTokensSync()
      const list = Array.isArray(existing) ? existing : []
      const usedKeys = new Set(list.map(item => item?.keyId).filter(Boolean))
      for (const client of legacyClients) {
        if (!client || typeof client.hash !== 'string' || !/^[0-9a-f]{64}$/i.test(client.hash)) continue
        const rawId = String(client.id ?? randomBytes(4).toString('hex')).replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || randomBytes(4).toString('hex')
        let keyId = `mcp_${rawId}`
        while (usedKeys.has(keyId)) keyId = `mcp_${randomBytes(4).toString('hex')}`
        usedKeys.add(keyId)
        const botIds = uniqueIds(client.bots).filter(id => rt.botOf?.(id)?.private !== true)
        const roomIds = uniqueIds(client.rooms)
        list.push({
          keyId,
          name: String(client.name ?? 'MCP client').trim().slice(0, TOKEN_NAME_MAX) || 'MCP client',
          prefix: 'dsb_mcp',
          hashAlgo: 'sha256-raw',
          salt: '',
          hash: client.hash.toLowerCase(),
          scopes: ['read', 'message'],
          targetScope: 'selected',
          botIds,
          roomIds,
          privateBotIds: [],
          createdAt: Number.isFinite(client.createdAt) ? client.createdAt : Date.now(),
          expiresAt: null,
          lastUsedAt: Number.isFinite(client.lastUsedAt) ? client.lastUsedAt : null,
          paused: false,
          revoked: false,
          maxConcurrentRuns: null,
          rateLimitPerMin: null,
          migratedFrom: 'mcp.json',
        })
      }
      tokens = list
      writeJsonAtomic(tokensPath, tokens)
    }
  }

  const reloadConfig = () => {
    migrateLegacyMcpIfNeeded()
    config = normalizeConfig(readJson(configPath, {}))
    return config
  }

  const saveConfig = () => {
    if (!writes()) throw Object.assign(new Error(rt.readOnly() ?? 'Host is read-only'), { code: 'bot/read-only' })
    writeJsonAtomic(configPath, config)
  }

  const computeTokenVersion = list => JSON.stringify(list.map(tokenFingerprint))

  // Only ENOENT means "no tokens on disk". A transient EPERM/EBUSY/EACCES read
  // error (Windows file locks) or a torn parse must NEVER wipe the in-memory
  // token set: it is the last good snapshot and dropping it would revoke every
  // token and kill active SSE streams.
  const readTokensSyncResult = () => {
    try {
      return { ok: true, raw: JSON.parse(readFileSync(tokensPath, 'utf8')) }
    } catch (error) {
      return error?.code === 'ENOENT' ? { ok: true, raw: [] } : { ok: false, raw: tokens }
    }
  }

  const readTokensAsyncResult = async () => {
    try {
      return { ok: true, raw: JSON.parse(await readFile(tokensPath, 'utf8')) }
    } catch (error) {
      return error?.code === 'ENOENT' ? { ok: true, raw: [] } : { ok: false, raw: tokens }
    }
  }

  const loadTokensSync = () => readTokensSyncResult().raw

  const loadUsageSync = () => {
    try {
      const raw = JSON.parse(readFileSync(tokenUsagePath, 'utf8'))
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [key, value] of Object.entries(raw)) {
          if (Number.isFinite(value) && value > (tokenUsage[key] ?? 0)) tokenUsage[key] = value
        }
      }
    } catch { /* absent or corrupt sidecar is non-fatal */ }
  }

  const loadUsageAsync = async () => {
    try {
      const raw = JSON.parse(await readFile(tokenUsagePath, 'utf8'))
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [key, value] of Object.entries(raw)) {
          if (Number.isFinite(value) && value > (tokenUsage[key] ?? 0)) tokenUsage[key] = value
        }
      }
    } catch { /* absent or corrupt sidecar is non-fatal */ }
  }

  // Usage sidecar merged with the tokens-file copy: take the newest so a
  // restart never regresses a token's last-use timestamp.
  const usageOf = (entry) => {
    const sidecar = tokenUsage[entry.keyId]
    const embedded = Number.isFinite(entry.lastUsedAt) ? entry.lastUsedAt : null
    if (sidecar === undefined) return embedded
    if (embedded === null) return sidecar
    return Math.max(sidecar, embedded)
  }

  const applyLoadedTokens = (raw) => {
    tokens = Array.isArray(raw) ? raw.filter(item => item && typeof item === 'object' && typeof item.keyId === 'string') : []
    const version = computeTokenVersion(tokens)
    if (version !== tokenVersion) {
      const hadVersion = tokenVersion !== ''
      verified.clear()
      tokenVersion = version
      if (hadVersion) notifyTokenChange({ keyId: null, reason: 'reloaded' })
    }
    return tokens
  }

  function syncTokensIfChangedSync() {
    if (syncingTokens) return
    const currentStat = statTokensSync()
    if (currentStat === null || sameTokensStat(currentStat, lastTokensStat)) return
    syncingTokens = true
    try {
      const { ok, raw } = readTokensSyncResult()
      if (!ok) return
      appliedReloadGen = ++tokenReloadGen
      lastTokensStat = currentStat
      applyLoadedTokens(raw)
    } finally {
      syncingTokens = false
    }
  }

  const reloadTokens = () => {
    loadUsageSync()
    const statBefore = statTokensSync()
    const { ok, raw } = readTokensSyncResult()
    if (!ok) return tokens
    appliedReloadGen = ++tokenReloadGen
    if (statBefore !== null) lastTokensStat = statBefore
    return applyLoadedTokens(raw)
  }

  // Hot-path auth reload reads api-tokens.json only; api-token-usage.json is
  // merged on startup/admin reads and inside the background usage writer.
  const reloadTokensAsync = async () => {
    const seqBefore = tokenMutationSeq
    const gen = ++tokenReloadGen
    const statBefore = await statTokensAsync()
    const { ok, raw } = await readTokensAsyncResult()
    if (!ok || seqBefore !== tokenMutationSeq || gen < appliedReloadGen) return tokens
    appliedReloadGen = gen
    if (statBefore !== null) lastTokensStat = statBefore
    return applyLoadedTokens(raw)
  }

  const saveTokens = () => {
    if (!writes()) throw Object.assign(new Error(rt.readOnly() ?? 'Host is read-only'), { code: 'bot/read-only' })
    tokenMutationSeq += 1
    appliedReloadGen = ++tokenReloadGen
    // The single writer of api-tokens.json: fully synchronous, so create/update/
    // revoke ordering can never be inverted by background async writes.
    writeJsonAtomic(tokensPath, tokens)
    const after = statTokensSync()
    if (after !== null) lastTokensStat = after
  }

  async function ensureHomeDirAsync() {
    if (auditDirReady) return
    await mkdir(rt.home, { recursive: true })
    auditDirReady = true
  }

  async function writeJsonFileAtomicAsync(targetPath, payload, { canWrite } = {}) {
    if (canWrite && !canWrite()) return false
    await ensureHomeDirAsync()
    if (canWrite && !canWrite()) return false
    const temp = `${targetPath}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
    try {
      try {
        await writeFileFlushed(temp, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
        auditDirReady = false
        if (canWrite && !canWrite()) return false
        await ensureHomeDirAsync()
        if (canWrite && !canWrite()) return false
        await writeFileFlushed(temp, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      }
      try { await chmod(temp, 0o600) } catch { /* windows */ }
      if (canWrite && !canWrite()) return false
      return await renameWithRetry(temp, targetPath, { canWrite })
    } finally {
      // A failed rename (or read-only abort) must never strand its temp file beside the target.
      await rm(temp, { force: true }).catch(() => {})
    }
  }

  async function writeUsageNow() {
    // Re-check write lock before touching disk: host may have turned read-only while queued.
    if (!writes()) return
    // Merge the on-disk sidecar with newest-wins semantics before snapshotting so
    // a read-only standby that just took over state.lock never drops timestamps
    // persisted by the previous writer.
    await loadUsageAsync()
    if (!writes()) return
    // Prune entries whose token no longer exists so the sidecar stays bounded.
    const live = new Set(tokens.map(item => item.keyId))
    const snapshot = Object.create(null)
    for (const [key, value] of Object.entries(tokenUsage)) {
      if (live.has(key)) snapshot[key] = value
    }
    try {
      await writeJsonFileAtomicAsync(tokenUsagePath, `${JSON.stringify(snapshot, null, 2)}\n`, { canWrite: writes })
    } catch { /* usage timestamps are best-effort metadata */ }
  }

  // Fire-and-forget usage persistence: serialized on usageQueue, coalesced by
  // snapshot-at-write-time so a burst of authentications collapses into one
  // write chain instead of one link per request.
  function persistUsageAsync() {
    if (!writes()) return Promise.resolve()
    const next = usageQueue.then(writeUsageNow, writeUsageNow)
    usageQueue = next.catch(() => {})
    return usageQueue
  }

  function flushUsage() {
    return usageQueue
  }

  reloadTokens()

  function getConfig() {
    if (!writes()) reloadConfig()
    return { ...config }
  }

  function updateConfig(patch = {}) {
    if (!writes()) throw Object.assign(new Error(rt.readOnly() ?? 'Host is read-only'), { code: 'bot/read-only' })
    const next = { ...config }
    for (const field of ['rateLimitPerMin', 'maxConcurrentRuns']) {
      if (patch[field] !== undefined) {
        next[field] = sanitizeLimit(patch[field], { name: field, max: field === 'rateLimitPerMin' ? 10_000 : 500 })
          ?? (field === 'rateLimitPerMin' ? DEFAULT_RATE_LIMIT : DEFAULT_CONCURRENT_RUNS)
      }
    }
    if (patch.enabled !== undefined) next.enabled = patch.enabled === true
    if (patch.openaiCompat !== undefined) next.openaiCompat = patch.openaiCompat === true
    if (patch.port !== undefined) {
      const port = Number(patch.port)
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw invalid('Port must be a whole number from 0 to 65535')
      next.port = port
    }
    if (patch.host !== undefined) {
      const host = String(patch.host ?? '').trim()
      if (host === '') {
        next.host = DEFAULT_HOST
        next.confirmLan = false
      } else {
        if (host !== 'localhost' && isIP(host) === 0) {
          throw invalid('Host must be 127.0.0.1, localhost, or a valid IP address')
        }
        if (!isLoopbackHost(host) && patch.confirmLan !== true) {
          throw invalid('Binding outside 127.0.0.1 exposes the API to other devices on the network and requires explicit confirmation')
        }
        next.host = host
        next.confirmLan = !isLoopbackHost(host)
      }
    }
    config = next
    saveConfig()
    return { ...config }
  }

  function validateTargets(rt_, { targetScope, botIds, roomIds, privateBotIds, confirmPrivate }) {
    const scope = targetScope === 'all_public' ? 'all_public' : 'selected'
    const cleanBots = uniqueIds(botIds)
    const cleanRooms = uniqueIds(roomIds)
    const cleanPrivate = uniqueIds(privateBotIds)
    // Any private Bot passed in botIds must be explicitly listed in privateBotIds with confirmation.
    const hiddenInBots = cleanBots.filter(id => rt_.botOf(id)?.private === true)
    if (hiddenInBots.length > 0 && confirmPrivate !== true) {
      throw invalid('Authorizing a private Bot requires explicit confirmation')
    }
    if (cleanPrivate.length > 0 && confirmPrivate !== true) {
      throw invalid('Authorizing a private Bot requires explicit confirmation')
    }
    const finalPrivate = [...new Set([...cleanPrivate, ...hiddenInBots])].filter(id => rt_.botOf(id)?.private === true)
    const finalPublicBots = cleanBots.filter(id => rt_.botOf(id)?.private !== true)
    return { targetScope: scope, botIds: finalPublicBots, roomIds: cleanRooms, privateBotIds: finalPrivate }
  }

  function sanitizeLimit(value, { name, min = 1, max = 10_000 }) {
    if (value === undefined || value === null || value === '') return null
    const num = Number(value)
    if (!Number.isInteger(num) || num < min || num > max) throw invalid(`${name} must be a whole number from ${min} to ${max}`)
    return num
  }

  function createToken(input = {}) {
    if (!writes()) throw Object.assign(new Error(rt.readOnly() ?? 'Host is read-only'), { code: 'bot/read-only' })
    const name = String(input.name ?? '').trim().slice(0, TOKEN_NAME_MAX)
    if (name === '') throw invalid('Give the token a name')
    const scopes = normalizeTokenScopes(input.scopes ?? DEFAULT_SCOPES)
    if (scopes.length === 0) throw invalid('Select at least one scope')
    if (scopes.some(scope => HIGH_RISK_SCOPES.has(scope)) && input.confirmHighRisk !== true) {
      throw invalid('High-risk scopes (approval, team:manage) require explicit confirmation')
    }
    const targets = validateTargets(rt, {
      targetScope: input.targetScope,
      botIds: input.botIds,
      roomIds: input.roomIds,
      privateBotIds: input.privateBotIds,
      confirmPrivate: input.confirmPrivate === true,
    })
    let expiresAt = null
    if (input.expiresAt !== undefined && input.expiresAt !== null && input.expiresAt !== '') {
      const ts = typeof input.expiresAt === 'number' ? input.expiresAt : Date.parse(String(input.expiresAt))
      if (!Number.isFinite(ts) || ts <= Date.now()) throw invalid('Expiration time must be in the future')
      expiresAt = Math.floor(ts)
    }
    const maxConcurrentRuns = sanitizeLimit(input.maxConcurrentRuns, { name: 'Max concurrent runs', min: 1, max: 500 }) ?? config.maxConcurrentRuns
    const rateLimitPerMin = sanitizeLimit(input.rateLimitPerMin, { name: 'Rate limit per minute', min: 1, max: 10_000 }) ?? config.rateLimitPerMin

    const keyId = randomBytes(4).toString('hex')
    // 256-bit random secret encoded as URL-safe base64.
    const secret = randomBytes(32).toString('base64url')
    const salt = randomBytes(16).toString('hex')
    const now = Date.now()
    const entry = {
      keyId,
      name,
      prefix: `${TOKEN_PREFIX}${keyId}`,
      hashAlgo: 'scrypt',
      salt,
      hash: hashScrypt(salt, secret),
      scopes,
      targetScope: targets.targetScope,
      botIds: targets.botIds,
      roomIds: targets.roomIds,
      privateBotIds: targets.privateBotIds,
      createdAt: now,
      expiresAt,
      lastUsedAt: null,
      paused: false,
      revoked: false,
      maxConcurrentRuns,
      rateLimitPerMin,
    }
    reloadTokens()
    tokens.push(entry)
    saveTokens()
    tokenVersion = computeTokenVersion(tokens)
    return {
      token: `${TOKEN_PREFIX}${keyId}_${secret}`,
      meta: publicTokenMeta(entry),
    }
  }

  function updateToken(keyId, patch = {}) {
    if (!writes()) throw Object.assign(new Error(rt.readOnly() ?? 'Host is read-only'), { code: 'bot/read-only' })
    reloadTokens()
    const entry = tokens.find(item => item.keyId === String(keyId ?? '') && item.revoked !== true)
    if (entry === undefined) throw Object.assign(new Error('Unknown token'), { code: 'bot/not-found' })
    if (patch.name !== undefined) {
      const name = String(patch.name ?? '').trim().slice(0, TOKEN_NAME_MAX)
      if (name === '') throw invalid('Give the token a name')
      entry.name = name
    }
    if (patch.paused !== undefined) entry.paused = patch.paused === true
    if (patch.scopes !== undefined) {
      const scopes = normalizeTokenScopes(patch.scopes)
      if (scopes.length === 0) throw invalid('Select at least one scope')
      const addedHighRisk = scopes.some(scope => HIGH_RISK_SCOPES.has(scope) && !(entry.scopes ?? []).includes(scope))
      if (addedHighRisk && patch.confirmHighRisk !== true) {
        throw invalid('High-risk scopes (approval, team:manage) require explicit confirmation')
      }
      entry.scopes = scopes
    }
    if (patch.targetScope !== undefined || patch.botIds !== undefined || patch.roomIds !== undefined || patch.privateBotIds !== undefined) {
      const existingPrivate = new Set(entry.privateBotIds ?? [])
      const requestedPrivate = uniqueIds(patch.privateBotIds ?? entry.privateBotIds)
      const addedPrivate = requestedPrivate.some(id => !existingPrivate.has(id))
      const targets = validateTargets(rt, {
        targetScope: patch.targetScope ?? entry.targetScope,
        botIds: patch.botIds ?? entry.botIds,
        roomIds: patch.roomIds ?? entry.roomIds,
        privateBotIds: requestedPrivate,
        confirmPrivate: patch.confirmPrivate === true || !addedPrivate,
      })
      entry.targetScope = targets.targetScope
      entry.botIds = targets.botIds
      entry.roomIds = targets.roomIds
      entry.privateBotIds = targets.privateBotIds
    }
    if (patch.maxConcurrentRuns !== undefined) {
      entry.maxConcurrentRuns = sanitizeLimit(patch.maxConcurrentRuns, { name: 'Max concurrent runs', min: 1, max: 500 })
    }
    if (patch.rateLimitPerMin !== undefined) {
      entry.rateLimitPerMin = sanitizeLimit(patch.rateLimitPerMin, { name: 'Rate limit per minute', min: 1, max: 10_000 })
    }
    saveTokens()
    const nextVersion = computeTokenVersion(tokens)
    if (nextVersion !== tokenVersion) {
      verified.clear()
      tokenVersion = nextVersion
      notifyTokenChange({ keyId: entry.keyId, reason: 'updated' })
    }
    return publicTokenMeta(entry)
  }

  function revokeToken(keyId) {
    if (!writes()) throw Object.assign(new Error(rt.readOnly() ?? 'Host is read-only'), { code: 'bot/read-only' })
    reloadTokens()
    const entry = tokens.find(item => item.keyId === String(keyId ?? ''))
    if (entry === undefined) throw Object.assign(new Error('Unknown token'), { code: 'bot/not-found' })
    entry.revoked = true
    entry.revokedAt = Date.now()
    saveTokens()
    rateWindows.delete(entry.keyId)
    const nextVersion = computeTokenVersion(tokens)
    if (nextVersion !== tokenVersion) {
      verified.clear()
      tokenVersion = nextVersion
    }
    notifyTokenChange({ keyId: entry.keyId, reason: 'revoked' })
    return true
  }

  function publicTokenMeta(entry) {
    return {
      keyId: entry.keyId,
      name: entry.name,
      prefix: entry.prefix ?? `${TOKEN_PREFIX}${entry.keyId}`,
      scopes: normalizeTokenScopes(entry.scopes),
      targetScope: entry.targetScope === 'all_public' ? 'all_public' : 'selected',
      botIds: Array.isArray(entry.botIds) ? entry.botIds : [],
      roomIds: Array.isArray(entry.roomIds) ? entry.roomIds : [],
      privateBotIds: Array.isArray(entry.privateBotIds) ? entry.privateBotIds : [],
      createdAt: entry.createdAt ?? 0,
      expiresAt: entry.expiresAt ?? null,
      lastUsedAt: usageOf(entry),
      paused: entry.paused === true,
      revoked: entry.revoked === true,
      maxConcurrentRuns: positiveLimit(entry.maxConcurrentRuns, config.maxConcurrentRuns),
      rateLimitPerMin: positiveLimit(entry.rateLimitPerMin, config.rateLimitPerMin),
    }
  }

  function listTokens({ includeRevoked = false } = {}) {
    reloadTokens()
    return tokens
      .filter(entry => includeRevoked || entry.revoked !== true)
      .map(publicTokenMeta)
  }

  function tokenById(keyId) {
    reloadTokens()
    const entry = tokens.find(item => item.keyId === keyId && item.revoked !== true)
    return entry ? publicTokenMeta(entry) : undefined
  }

  // DNS rebinding & cross-site browser protection: refuse requests carrying a web Origin
  // header, and when bound to loopback require Host to name a loopback address.
  function checkRequestOrigin(req) {
    if (req.headers.origin !== undefined && String(req.headers.origin).trim() !== '') {
      return { ok: false, status: 403, code: 'api/origin-forbidden', message: 'Cross-origin browser requests are not allowed' }
    }
    if (isLoopbackHost(config.host)) {
      const hostHeader = String(req.headers.host ?? '')
      if (hostHeader !== '') {
        if (!isLoopbackHost(hostHeader)) {
          return { ok: false, status: 403, code: 'api/host-forbidden', message: 'Invalid Host header for local API' }
        }
      }
    }
    return { ok: true }
  }

  function pruneAuthAttempts(now) {
    for (const [address, attempts] of authAttempts) {
      const live = attempts.filter(at => now - at < AUTH_WINDOW_MS)
      if (live.length === 0) authAttempts.delete(address)
      else authAttempts.set(address, live)
    }
  }

  function authRateLimited(address, now) {
    const attempts = authAttempts.get(address)
    if (!attempts || attempts.length < AUTH_FAILURE_LIMIT) return null
    return {
      ok: false,
      status: 429,
      code: 'api/auth-rate-limited',
      message: 'Too many failed authentication attempts',
      details: { retryAfterMs: Math.max(1, AUTH_WINDOW_MS - (now - (attempts[0] ?? now))) },
    }
  }

  function recordAuthFailure(address) {
    const now = Date.now()
    pruneAuthAttempts(now)
    const attempts = authAttempts.get(address) ?? []
    if (!authAttempts.has(address) && authAttempts.size >= AUTH_CACHE_LIMIT) {
      authAttempts.delete(authAttempts.keys().next().value)
    }
    attempts.push(now)
    authAttempts.set(address, attempts)
  }

  function wakeVerifyGate(address) {
    const gate = verifyGates.get(address)
    if (!gate) return
    const now = Date.now()
    pruneAuthAttempts(now)
    const failures = authAttempts.get(address)?.length ?? 0
    if (failures >= AUTH_FAILURE_LIMIT) {
      const all = gate.waiters.splice(0, gate.waiters.length)
      if (gate.inFlight === 0) verifyGates.delete(address)
      for (const wake of all) wake()
      return
    }
    const available = Math.max(0, (AUTH_FAILURE_LIMIT - failures) - gate.inFlight)
    for (let i = 0; i < available && gate.waiters.length > 0; i += 1) {
      const wake = gate.waiters.shift()
      wake()
    }
    if (gate.inFlight === 0 && gate.waiters.length === 0) {
      verifyGates.delete(address)
    }
  }

  async function acquireVerifyGate(address, isCacheHit) {
    while (true) {
      if (isCacheHit()) return { ok: true, cached: true }
      const now = Date.now()
      pruneAuthAttempts(now)
      const limited = authRateLimited(address, now)
      if (limited !== null) return { ok: false, response: limited }
      const failures = authAttempts.get(address)?.length ?? 0
      let gate = verifyGates.get(address)
      if (!gate) {
        gate = { inFlight: 0, waiters: [] }
        verifyGates.set(address, gate)
      }
      if (gate.inFlight < AUTH_FAILURE_LIMIT - failures) {
        gate.inFlight += 1
        let released = false
        return {
          ok: true,
          cached: false,
          release: () => {
            if (released) return
            released = true
            gate.inFlight = Math.max(0, gate.inFlight - 1)
            wakeVerifyGate(address)
          },
        }
      }
      await new Promise(resolve => gate.waiters.push(resolve))
    }
  }

  async function checkSecret(entry, secret, presented, address, gateState) {
    const fingerprint = tokenFingerprint(entry)
    const key = `${entry.keyId}:${hashSha256Raw(secret || presented)}`
    const useSingleFlight = entry.hashAlgo === 'scrypt'
    const flightKey = `${key}:${fingerprint}`
    const isCacheHit = () => {
      const cached = verified.get(key)
      return cached?.fingerprint === fingerprint && cached.until > Date.now()
    }

    while (true) {
      if (isCacheHit()) return { matched: true }

      // Coalesce concurrent cold-cache scrypt checks for the exact same
      // credential without consuming failed-auth slots. Only await an existing
      // single-flight while not holding a gate slot to avoid any lock cycles.
      if (!gateState.slot) {
        if (useSingleFlight) {
          const inflight = inFlightVerify.get(flightKey)
          if (inflight !== undefined) {
            await inflight
            const now = Date.now()
            pruneAuthAttempts(now)
            const limited = authRateLimited(address, now)
            if (limited !== null) return { rateLimited: limited }
            continue
          }
        }
        const acquired = await acquireVerifyGate(address, isCacheHit)
        if (!acquired.ok) return { rateLimited: acquired.response }
        if (acquired.cached) return { matched: true }
        gateState.slot = acquired
        if (useSingleFlight) {
          const inflightAfter = inFlightVerify.get(flightKey)
          if (inflightAfter !== undefined) {
            gateState.slot.release()
            gateState.slot = null
            await inflightAfter
            const now = Date.now()
            pruneAuthAttempts(now)
            const limited = authRateLimited(address, now)
            if (limited !== null) return { rateLimited: limited }
            continue
          }
        }
      }

      if (useSingleFlight && !inFlightVerify.has(flightKey)) {
        let resolveFlight
        const flightPromise = new Promise(resolve => { resolveFlight = resolve })
        inFlightVerify.set(flightKey, flightPromise)
        let done = false
        gateState.flights.push(() => {
          if (done) return
          done = true
          if (inFlightVerify.get(flightKey) === flightPromise) inFlightVerify.delete(flightKey)
          resolveFlight()
        })
      }

      if (!await verifySecret(entry, secret, presented)) return { matched: false, secretChecked: true }
      await reloadTokensAsync()
      if (!tokens.some(item => item.keyId === entry.keyId && tokenFingerprint(item) === fingerprint)) {
        return { matched: false, secretChecked: true }
      }
      if (verified.size >= AUTH_CACHE_LIMIT) verified.delete(verified.keys().next().value)
      verified.set(key, { fingerprint, until: Date.now() + VERIFICATION_TTL_MS })
      return { matched: true }
    }
  }

  async function authenticate(req) {
    const originCheck = checkRequestOrigin(req)
    if (!originCheck.ok) return originCheck
    if (QUERY_SECRET_RE.test(String(req.url ?? ''))) {
      return { ok: false, status: 401, code: 'api/token-in-query', message: 'Send the API token in the Authorization header, never in URL query parameters' }
    }
    const raw = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : ''
    if (!raw.startsWith('Bearer ')) return { ok: false, status: 401, code: 'api/unauthorized', message: 'Missing Bearer token' }
    const presented = raw.slice(7).trim()
    const modern = presented.startsWith(TOKEN_PREFIX)
    const rest = presented.slice(TOKEN_PREFIX.length)
    const separator = rest.indexOf('_')
    if (/\s/.test(presented) || (modern
      ? separator <= 0 || separator === rest.length - 1
      : !presented.startsWith('dsb_') || presented.length <= 4)) {
      return { ok: false, status: 401, code: 'api/unauthorized', message: 'Invalid API token' }
    }
    const address = req.socket?.remoteAddress ?? 'unknown'
    const now = Date.now()
    pruneAuthAttempts(now)
    const alreadyLimited = authRateLimited(address, now)
    if (alreadyLimited !== null) return alreadyLimited

    await reloadTokensAsync()

    const gateState = { slot: null, flights: [] }

    let entry
    let failedSecret = false
    try {
      if (modern) {
        const keyId = rest.slice(0, separator)
        const secret = rest.slice(separator + 1)
        const candidate = tokens.find(item => item.keyId === keyId && item.revoked !== true)
        if (candidate !== undefined) {
          const checked = await checkSecret(candidate, secret, presented, address, gateState)
          if (checked.rateLimited) return checked.rateLimited
          if (checked.matched) entry = candidate
          else if (checked.secretChecked) failedSecret = true
        }
      } else {
        // Support tokens migrated from v0.3.9 mcp.json (raw sha256 hashes of `dsb_<secret>`).
        for (const item of tokens) {
          if (item.revoked !== true && item.hashAlgo === 'sha256-raw') {
            const checked = await checkSecret(item, '', presented, address, gateState)
            if (checked.rateLimited) return checked.rateLimited
            if (checked.matched) {
              entry = item
              break
            }
            if (checked.secretChecked) failedSecret = true
          }
        }
      }
      if (entry === undefined) {
        return { ok: false, status: 401, code: 'api/unauthorized', message: 'Invalid API token' }
      }
      const current = tokens.find(item => item.keyId === entry.keyId)
      if (!current || tokenFingerprint(current) !== tokenFingerprint(entry)) {
        return { ok: false, status: 401, code: 'api/unauthorized', message: 'API token changed during verification' }
      }
      entry = current
      if (entry.paused === true) {
        return { ok: false, status: 403, code: 'api/token-paused', message: 'This API token is paused' }
      }
      if (typeof entry.expiresAt === 'number' && Date.now() >= entry.expiresAt) {
        return { ok: false, status: 401, code: 'api/token-expired', message: 'This API token has expired' }
      }

      // Build the principal BEFORE any further await: once the entry is validated,
      // the auth decision is final. The usage persist is fire-and-forget so no disk
      // latency (and no TOCTOU window) exists on the authentication hot path.
      const principal = buildPrincipal(entry)
      const usedAt = Date.now()
      const lastUsed = usageOf(entry)
      if (!lastUsed || usedAt - lastUsed >= LAST_USED_THROTTLE_MS) {
        tokenUsage[entry.keyId] = usedAt
        void persistUsageAsync()
      }
      return { ok: true, token: principal }
    } finally {
      // Record any confirmed secret failure BEFORE releasing the verify gate
      // and single-flight waiters so confirmedFailures + inFlight stays bounded
      // by AUTH_FAILURE_LIMIT while valid tokens never consume failure slots.
      if (entry === undefined && failedSecret) {
        recordAuthFailure(address)
      }
      gateState.slot?.release?.()
      gateState.slot = null
      for (const finish of gateState.flights) finish()
      gateState.flights.length = 0
    }
  }

  // Builds a live authorization principal that always re-checks current Bot privacy on rt.state.
  function buildPrincipal(entry) {
    const fingerprint = tokenFingerprint(entry)
    const currentError = () => {
      syncTokensIfChangedSync()
      const current = tokens.find(item => item.keyId === entry.keyId)
      if (current === undefined || current.revoked === true) {
        return { status: 401, code: 'api/unauthorized', message: 'API token was revoked' }
      }
      if (current.paused === true) {
        return { status: 403, code: 'api/token-paused', message: 'This API token is paused' }
      }
      if (typeof current.expiresAt === 'number' && Date.now() >= current.expiresAt) {
        return { status: 401, code: 'api/token-expired', message: 'This API token has expired' }
      }
      if (tokenFingerprint(current) !== fingerprint) {
        return { status: 403, code: 'api/token-changed', message: 'Token authorization changed' }
      }
      return null
    }
    const isCurrent = () => currentError() === null
    const scopes = new Set(normalizeTokenScopes(entry.scopes))
    // Compatibility with event-driven branch's `allowedTargets` array.
    const legacyTargets = Array.isArray(entry.allowedTargets) ? entry.allowedTargets.filter(id => typeof id === 'string') : []
    const targetScope = entry.targetScope === 'all_public' ? 'all_public' : 'selected'
    const botIds = new Set(uniqueIds(entry.botIds))
    const roomIds = new Set(uniqueIds(entry.roomIds))
    const privateBotIds = new Set(uniqueIds(entry.privateBotIds))
    if (legacyTargets !== null) {
      for (const item of legacyTargets) {
        if (item.startsWith('bot:')) botIds.add(item.slice(4))
        else if (item.startsWith('room:')) roomIds.add(item.slice(5))
        else { botIds.add(item); roomIds.add(item) }
      }
    }

    const hasScope = scope => {
      if (scope === 'memory:read') return entry.migratedFrom !== 'mcp.json' && scopes.has('read')
      if (scope === 'card:respond') return entry.migratedFrom !== 'mcp.json' && (scopes.has('message') || scopes.has('approval'))
      return scopes.has(normalizeScopeName(scope))
    }

    const canAccessBot = (botId) => {
      const bot = rt.botOf(botId)
      if (bot === undefined) return false
      // Hard privacy rule: turning a public Bot private immediately revokes every token
      // that did not explicitly confirm that Bot in `privateBotIds`.
      if (bot.private === true) return privateBotIds.has(bot.id)
      if (targetScope === 'all_public') return true
      return botIds.has(bot.id)
    }

    const canAccessRoom = (roomId) => {
      const room = rt.roomOf(roomId)
      if (room === undefined) return false
      if (targetScope === 'all_public') return true
      return roomIds.has(room.id)
    }

    // Checks target authorization and returns HTTP status + error code on denial.
    // Private Bots always return 404 when unauthorized so their existence is never leaked.
    const assertBotAccess = (botId) => {
      const bot = rt.botOf(botId)
      if (bot === undefined) return { ok: false, status: 404, code: 'bot/not-found', message: 'Bot not found' }
      if (canAccessBot(bot.id)) return { ok: true, bot }
      if (bot.private === true) return { ok: false, status: 404, code: 'bot/not-found', message: 'Bot not found' }
      return { ok: false, status: 403, code: 'api/target-forbidden', message: 'Token is not authorized for this Bot' }
    }

    const assertRoomAccess = (roomId) => {
      const room = rt.roomOf(roomId)
      if (room === undefined) return { ok: false, status: 404, code: 'room/not-found', message: 'Group not found' }
      if (canAccessRoom(room.id)) return { ok: true, room }
      return { ok: false, status: 403, code: 'api/target-forbidden', message: 'Token is not authorized for this group' }
    }

    return {
      keyId: entry.keyId,
      name: entry.name,
      scopes: [...scopes],
      targetScope,
      expiresAt: entry.expiresAt ?? null,
      maxConcurrentRuns: positiveLimit(entry.maxConcurrentRuns, config.maxConcurrentRuns),
      rateLimitPerMin: positiveLimit(entry.rateLimitPerMin, config.rateLimitPerMin),
      hasScope,
      isCurrent,
      currentError,
      canAccessBot,
      canAccessRoom,
      assertBotAccess,
      assertRoomAccess,
    }
  }

  function checkRateLimit(principal) {
    const limit = principal.rateLimitPerMin
    if (!Number.isInteger(limit) || limit <= 0) return { ok: true }
    const now = Date.now()
    const cutoff = now - 60_000
    let stamps = rateWindows.get(principal.keyId)
    if (stamps === undefined) {
      stamps = []
      rateWindows.set(principal.keyId, stamps)
    }
    while (stamps.length > 0 && stamps[0] <= cutoff) stamps.shift()
    if (stamps.length >= limit) {
      const retryAfterMs = Math.max(250, stamps[0] + 60_000 - now)
      return {
        ok: false,
        status: 429,
        code: 'api/rate-limited',
        message: `Rate limit exceeded (${limit} requests/min)`,
        details: { retryAfterMs, limit },
      }
    }
    stamps.push(now)
    return { ok: true }
  }

  function acquireRunSlot(principal) {
    const limit = principal.maxConcurrentRuns
    const current = activeRuns.get(principal.keyId) ?? 0
    if (Number.isInteger(limit) && limit > 0 && current >= limit) {
      return {
        ok: false,
        status: 429,
        code: 'api/concurrency-limited',
        message: `Concurrent run limit reached (${limit})`,
        details: { retryAfterMs: 1_000, limit, active: current },
      }
    }
    activeRuns.set(principal.keyId, current + 1)
    let released = false
    return {
      ok: true,
      release: () => {
        if (released) return
        released = true
        const left = (activeRuns.get(principal.keyId) ?? 1) - 1
        if (left <= 0) activeRuns.delete(principal.keyId)
        else activeRuns.set(principal.keyId, left)
      },
    }
  }

  function enqueueAudit(fn) {
    const next = auditQueue.then(fn, fn)
    auditQueue = next.catch(() => {})
    return next
  }

  async function rotateAuditAsync(epoch) {
    const canRotate = () => writes() && (epoch === undefined || auditEpoch === epoch)
    if (!canRotate()) return
    try {
      const raw = await readFile(auditPath, 'utf8')
      if (!canRotate()) return
      const lines = raw.split('\n').filter(Boolean)
      if (lines.length <= AUDIT_MAX_ENTRIES) return
      const kept = lines.slice(-AUDIT_MAX_ENTRIES)
      await writeJsonFileAtomicAsync(auditPath, `${kept.join('\n')}\n`, { canWrite: canRotate })
    } catch { /* best-effort */ }
  }

  // `epoch` is captured when the drain is SCHEDULED (inside recordAudit), not
  // when it runs: a drain enqueued before clearAudit() must see the stale epoch
  // even though clearAudit already ran by the time the drain executes.
  async function writePendingAudits(epoch) {
    try {
      while (auditPending.length > 0) {
        // clearAudit() ran while this writer was queued or mid-flight: stop
        // immediately so the clear's rm executes BEFORE any post-clear entries
        // are drained, never deleting lines recorded after the clear.
        if (auditEpoch !== epoch) return
        // Re-check write lock before touching disk: host may have turned
        // read-only after entries were queued.
        if (!writes()) {
          auditPending.length = 0
          return
        }
        const batch = auditPending.splice(0, auditPending.length)
        const payload = batch.join('')
        try {
          await ensureHomeDirAsync()
          if (auditEpoch !== epoch) return
          if (!writes()) {
            auditPending.length = 0
            return
          }
          try {
            await appendFile(auditPath, payload, { encoding: 'utf8', mode: 0o600 })
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error
            auditDirReady = false
            if (auditEpoch !== epoch) return
            if (!writes()) {
              auditPending.length = 0
              return
            }
            await ensureHomeDirAsync()
            if (auditEpoch !== epoch) return
            if (!writes()) {
              auditPending.length = 0
              return
            }
            await appendFile(auditPath, payload, { encoding: 'utf8', mode: 0o600 })
          }
          writesSinceRotate += batch.length
          if (writesSinceRotate >= AUDIT_ROTATE_CHECK_EVERY) {
            writesSinceRotate = 0
            if (writes() && auditEpoch === epoch) await rotateAuditAsync(epoch)
          }
        } catch { /* best-effort */ }
      }
    } finally {
      // Only the drain that matches the scheduled epoch clears the flag: a stale
      // pre-clear drain exiting must not clobber the newer drain's scheduled
      // state. Post-clear entries never need a tail re-enqueue from here —
      // recordAudit itself guarantees a fresh-epoch drain link in the queue, so
      // flushAudit/readAudit/dispose enqueued after such a recordAudit ALWAYS
      // wait for the post-clear entries to hit disk.
      if (auditScheduledEpoch === epoch) auditWriteScheduled = false
    }
  }

  // Metadata-only audit log: never writes token secrets, request bodies, or replies.
  function recordAudit(entry) {
    if (!writes()) return Promise.resolve()
    const record = {
      time: Date.now(),
      tokenId: entry.tokenId ?? null,
      tokenName: entry.tokenName ?? null,
      method: String(entry.method ?? ''),
      path: String(entry.path ?? '').split('?')[0],
      ...(entry.action ? { action: String(entry.action).slice(0, 120) } : {}),
      ...(entry.targetKind ? { targetKind: entry.targetKind } : {}),
      ...(entry.targetId ? { targetId: entry.targetId } : {}),
      ...(entry.targetName ? { targetName: String(entry.targetName).slice(0, 80) } : {}),
      status: Number(entry.status ?? 0),
      ...(entry.runId ? { runId: entry.runId } : {}),
      durationMs: Math.max(0, Math.round(Number(entry.durationMs ?? 0))),
    }
    // Bounded pending memory: drop the oldest line on overflow rather than
    // growing without limit when the disk stalls.
    auditPending.push(`${JSON.stringify(record)}\n`)
    if (auditPending.length > AUDIT_MAX_ENTRIES) auditPending.shift()
    // Coalesce drain scheduling: at most one drain link per flush window
    // instead of chaining one .then() per audit line. A drain scheduled for an
    // OLDER epoch (a clear happened since) can never drain this entry — schedule
    // a fresh-epoch drain synchronously now so it lands in the serial queue
    // before any flushAudit/readAudit/dispose the caller chains next.
    if (!auditWriteScheduled || auditScheduledEpoch !== auditEpoch) {
      auditWriteScheduled = true
      auditScheduledEpoch = auditEpoch
      const epoch = auditEpoch
      return enqueueAudit(() => writePendingAudits(epoch))
    }
    return auditQueue
  }

  function flushAudit() {
    return enqueueAudit(() => {})
  }

  function readAudit({ limit = 100, offset = 0 } = {}) {
    return enqueueAudit(async () => {
      try {
        const raw = await readFile(auditPath, 'utf8')
        const lines = raw.split('\n').filter(Boolean)
        const total = lines.length
        const cap = Math.max(1, Math.min(500, Number(limit) || 100))
        const skip = Math.max(0, Number(offset) || 0)
        const end = Math.max(0, total - skip)
        const start = Math.max(0, end - cap)
        const entries = []
        for (let i = end - 1; i >= start; i -= 1) {
          try { entries.push(JSON.parse(lines[i])) } catch {}
        }
        return { entries, total }
      } catch {
        return { entries: [], total: 0 }
      }
    })
  }

  function clearAudit() {
    if (!writes()) throw Object.assign(new Error(rt.readOnly() ?? 'Host is read-only'), { code: 'bot/read-only' })
    auditEpoch += 1
    auditPending.length = 0
    writesSinceRotate = 0
    return enqueueAudit(async () => {
      if (!writes()) return false
      try { await rm(auditPath, { force: true }) } catch {}
      return true
    })
  }

  function dispose() {
    disposed = true
    tokenChangeListeners.clear()
    stopTokenWatcher()
    return Promise.all([auditQueue, usageQueue]).then(() => {})
  }

  return {
    getConfig,
    reloadConfig,
    updateConfig,
    createToken,
    updateToken,
    revokeToken,
    listTokens,
    tokenById,
    reloadTokens,
    reloadTokensAsync,
    onTokenChange,
    authenticate,
    checkRateLimit,
    acquireRunSlot,
    recordAudit,
    readAudit,
    clearAudit,
    flushAudit,
    flushUsage,
    dispose,
    paths: { configPath, tokensPath, tokenUsagePath, auditPath },
  }
}
