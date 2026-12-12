import { STORAGE } from './storage.js'
import { lruGet, lruSet } from './lru.js'
import { currentPart } from './text.js'

// -------------------------------------------------------------------------
// An unsent draft stays with its chat (#1248). The shell keeps a draft's text under the
// Session it was typed in, but it lets go of the attached images and files when that
// Session's composer closes, and a chat that moves to a fresh part opens with an empty
// box. So the current part's composer keeps the latest draft per chat (a Bot or a
// group): the text in browser storage, the files in memory for as long as the page
// lives. When the chat's composer opens again with nothing attached, the files go
// back in through the shell's own draft intake; when it opens on a newer part with no
// text of its own, the text goes too. An earlier part opened to read keeps its own.

const NO_FILES = []

// Files live only in this page: browser storage cannot hold them, and a reload ends the
// shell's own images too. Live chats' unsent attachments (including long pasted text folded
// into paste cards) are never silently evicted; `pruneDrafts` drops deleted chats.
const keptFiles = new Map()
const unpersistedTextDrafts = new Set()
const pendingConditionalClears = new Map()
const storageCache = new WeakMap()
let listeningStorage = false
let draftRevSeq = 0
let localEditSeq = 0
const DRAFT_SLOT_PREFIX = `${STORAGE.drafts}:slot:`

const safeGet = (storage, key) => {
  try { return storage?.getItem?.(key) ?? null } catch { return null }
}
const safeDel = (storage, key) => {
  try { storage?.removeItem?.(key) } catch { /* best-effort */ }
}

const createDraftRev = () => `${++draftRevSeq}-${typeof globalThis.crypto?.randomUUID === 'function' ? globalThis.crypto.randomUUID().slice(0, 12) : Math.random().toString(36).slice(2, 10) + Date.now().toString(36)}`

const slotKey = chatId => `${DRAFT_SLOT_PREFIX}${chatId}`
const slotSub = (chatId, sub) => `${DRAFT_SLOT_PREFIX}${chatId}:${sub}`
const fenceSuffix = fence => (fence > 0 ? `:f${fence}` : '')
const delKey = (chatId, rev, reqId = null, fence = 0) => slotSub(chatId, `${reqId ? `del:${rev}:req:${reqId}` : `del:${rev}`}${fenceSuffix(fence)}`)
const psKey = (chatId, rev, fence = 0) => slotSub(chatId, `ps:${rev}${fenceSuffix(fence)}`)
const repKey = (chatId, base, fence = 0) => slotSub(chatId, `rep:${base}${fenceSuffix(fence)}`)
const fenceEpochKey = (chatId, n) => slotSub(chatId, `fe:${n}`)
const lockXKey = chatId => slotSub(chatId, 'lx')
const lockYKey = chatId => slotSub(chatId, 'ly')
const lockHolderKey = chatId => slotSub(chatId, 'lh')
const lockSeenKey = chatId => slotSub(chatId, 'ls')
const lockDoneKey = (chatId, owner) => slotSub(chatId, `ld:${owner}`)
const lockAbortKey = (chatId, owner) => slotSub(chatId, `la:${owner}`)
const lockRelKey = (chatId, owner) => slotSub(chatId, `lr:${owner}`)
const COMMIT_LOCK_TTL_MS = 5000
const safeSetBestEffort = (storage, key, val = '1') => { try { storage.setItem(key, val) } catch { /* best-effort */ } }
const parseJsonObj = (raw) => {
  if (typeof raw !== 'string' || raw === '') return null
  try { return JSON.parse(raw) } catch { return null }
}
const parseLockSeen = (raw) => {
  const p = parseJsonObj(raw)
  return typeof p?.x === 'string' && p.x !== '' && typeof p?.y === 'string' && p.y !== '' ? p : null
}

const readFenceEpoch = (storage, chatId) => {
  let n = 0
  while (safeGet(storage, fenceEpochKey(chatId, n + 1)) !== null) n += 1
  return n
}

const parseCommitLock = (raw) => {
  const p = parseJsonObj(raw)
  return typeof p?.owner === 'string' && p.owner !== '' && Number.isFinite(p?.ts) ? p : null
}

const isLockExpired = (storage, chatId, parsedY, now) => (
  parsedY !== null
  && safeGet(storage, lockDoneKey(chatId, parsedY.owner)) === null
  && (now - parsedY.ts >= COMMIT_LOCK_TTL_MS || parsedY.ts > now + COMMIT_LOCK_TTL_MS)
)

const isLockHeld = (storage, chatId, parsedY, now) => (
  parsedY !== null
  && now - parsedY.ts < COMMIT_LOCK_TTL_MS
  && parsedY.ts <= now + COMMIT_LOCK_TTL_MS
  && safeGet(storage, lockDoneKey(chatId, parsedY.owner)) === null
)

const releaseAbortedY = (storage, chatId, owner, setRel = true) => {
  const curY = parseCommitLock(safeGet(storage, lockYKey(chatId)))
  if (curY !== null && curY.owner !== owner) {
    if (setRel) safeSetBestEffort(storage, lockRelKey(chatId, curY.owner), '1')
    if (safeGet(storage, lockAbortKey(chatId, curY.owner)) === '1') {
      safeSetBestEffort(storage, lockDoneKey(chatId, curY.owner), '1')
    }
  }
}

const isXContenderDone = (storage, chatId, xOwner) => {
  if (typeof xOwner !== 'string' || xOwner === '') return false
  if (safeGet(storage, lockDoneKey(chatId, xOwner)) === '1') return true
  const seen = parseLockSeen(safeGet(storage, lockSeenKey(chatId)))
  return seen !== null && seen.x === xOwner && safeGet(storage, lockDoneKey(chatId, seen.y)) === '1'
}

// Lamport fast mutual exclusion (X/Y two-register try-lock) with constant-space per-chat
// holder/seen metadata (:lh, :ls), owner-scoped done/abort/release flags, and immutable
// monotonic fencing epoch keys (:fe:1, :fe:2, ...) verified against Y ownership so no two
// overlapping lock holders can share an epoch and late Y aborters release immediately.
const acquireCommitLock = (storage, chatId) => {
  if (!storage || typeof storage.setItem !== 'function') return null
  const xk = lockXKey(chatId)
  const yk = lockYKey(chatId)
  const now = Date.now()
  const owner = createDraftRev()
  const val = JSON.stringify({ owner, ts: now })
  try { storage.setItem(xk, val) } catch { return null }
  const prevY = parseCommitLock(safeGet(storage, yk))
  if (isLockHeld(storage, chatId, prevY, now)) {
    safeSetBestEffort(storage, lockSeenKey(chatId), JSON.stringify({ x: owner, y: prevY.owner }))
    if (safeGet(storage, lockDoneKey(chatId, prevY.owner)) === '1' && safeGet(storage, xk) === val) {
      releaseAbortedY(storage, chatId, prevY.owner, false)
    }
    return null
  }
  const tookOverExpired = isLockExpired(storage, chatId, prevY, now)
  try { storage.setItem(yk, val) } catch { return null }
  const rawX = safeGet(storage, xk)
  if (rawX !== val) {
    safeSetBestEffort(storage, lockAbortKey(chatId, owner), '1')
    const winner = parseCommitLock(rawX)
    const winnerDone = winner !== null
      && isXContenderDone(storage, chatId, winner.owner)
      && safeGet(storage, xk) === rawX
    if (winnerDone || safeGet(storage, lockRelKey(chatId, owner)) === '1') {
      safeSetBestEffort(storage, lockDoneKey(chatId, owner), '1')
    }
    return null
  }
  let fence = readFenceEpoch(storage, chatId)
  if (tookOverExpired) {
    fence += 1
    try { storage.setItem(fenceEpochKey(chatId, fence), owner) } catch {
      safeSetBestEffort(storage, lockDoneKey(chatId, owner), '1')
      return null
    }
  }
  const abortOwnedLock = () => {
    safeSetBestEffort(storage, lockDoneKey(chatId, owner), '1')
    if (readFenceEpoch(storage, chatId) === fence && safeGet(storage, xk) === val) {
      releaseAbortedY(storage, chatId, owner)
    }
    return null
  }
  if (safeGet(storage, yk) !== val) return abortOwnedLock()
  safeSetBestEffort(storage, lockHolderKey(chatId), owner)
  // Verify Y (and the claimed epoch marker on takeover) still belongs to us AFTER reading/writing
  // fence and publishing :lh so a paused holder can never borrow a later takeover's epoch.
  if (safeGet(storage, yk) !== val || (tookOverExpired && safeGet(storage, fenceEpochKey(chatId, fence)) !== owner)) {
    return abortOwnedLock()
  }
  if (prevY !== null && prevY.owner !== owner) {
    safeDel(storage, lockDoneKey(chatId, prevY.owner))
    safeDel(storage, lockAbortKey(chatId, prevY.owner))
    safeDel(storage, lockRelKey(chatId, prevY.owner))
  }
  return { chatId, owner, val, fence }
}

const releaseCommitLock = (storage, lock) => {
  if (!lock) return
  const { chatId, owner, fence } = lock
  safeSetBestEffort(storage, lockDoneKey(chatId, owner), '1')
  if (readFenceEpoch(storage, chatId) !== fence) return
  if (safeGet(storage, lockHolderKey(chatId)) !== owner) return
  releaseAbortedY(storage, chatId, owner)
}

const purgeLockMeta = (storage, chatId) => {
  if (!storage || !chatId) return
  const maxFence = readFenceEpoch(storage, chatId)
  const seen = parseLockSeen(safeGet(storage, lockSeenKey(chatId)))
  const owners = new Set([
    parseCommitLock(safeGet(storage, lockXKey(chatId)))?.owner,
    parseCommitLock(safeGet(storage, lockYKey(chatId)))?.owner,
    safeGet(storage, lockHolderKey(chatId)),
    seen?.x,
    seen?.y,
  ])
  for (const k of [lockXKey(chatId), lockYKey(chatId), lockHolderKey(chatId), lockSeenKey(chatId)]) safeDel(storage, k)
  for (const owner of owners) {
    if (typeof owner !== 'string' || owner === '') continue
    safeDel(storage, lockDoneKey(chatId, owner))
    safeDel(storage, lockAbortKey(chatId, owner))
    safeDel(storage, lockRelKey(chatId, owner))
  }
  for (let f = 1; f <= maxFence; f += 1) safeDel(storage, fenceEpochKey(chatId, f))
  if (typeof storage.key === 'function' && Number.isFinite(storage.length)) {
    const subPrefix = `${DRAFT_SLOT_PREFIX}${chatId}:`
    const stray = []
    try {
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i)
        if (typeof k === 'string' && k.startsWith(subPrefix)) stray.push(k)
      }
    } catch { /* best-effort */ }
    for (const k of stray) safeDel(storage, k)
  }
}

const clearLocalDraftState = (entry, chatId, { clearRev = false } = {}) => {
  entry.dirtyKeys.delete(chatId)
  entry.dirtyBaselines.delete(chatId)
  entry.dirtyEditId.delete(chatId)
  entry.failedKeys.delete(chatId)
  entry.pendingRetries.delete(chatId)
  entry.pendingAttachRev.delete(chatId)
  entry.unobservedKeys.delete(chatId)
  if (clearRev) entry.knownRev.delete(chatId)
}
const syncEntryRaw = (entry, raw, parsed, storage) => {
  if (entry.dirtyKeys.size === 0 && entry.knownRev.size === 0 && entry.unobservedKeys.size === 0) {
    entry.raw = raw
    entry.texts = parsed ?? parseTexts(raw)
  } else {
    mergeIncoming(entry, raw, storage)
  }
}

const parseDraftSlot = (raw) => {
  const parsed = parseJsonObj(raw)
  if (typeof parsed?.rev !== 'string' || parsed.rev === '') return null
  if (parsed.deleted === true) return { rev: parsed.rev, deleted: true, entry: null }
  return textEntry(parsed.entry) ? { rev: parsed.rev, deleted: false, entry: parsed.entry } : null
}

const parsePendingSendRaw = raw => normalizePendingSend(parseJsonObj(raw))

const resolveSlotWithChain = (storage, chatId) => {
  const usedKeys = new Set()
  if (!chatId) return { slot: null, revs: [], reqIds: [], fromEmpty: false, maxFence: 0, usedKeys }
  const maxFence = readFenceEpoch(storage, chatId)
  const base = parseDraftSlot(safeGet(storage, slotKey(chatId)))
  let fromEmpty = false
  let cur = base
  if (cur === null) {
    for (let f = maxFence; f >= 0; f -= 1) {
      const k = repKey(chatId, 'empty', f)
      const hit = parseDraftSlot(safeGet(storage, k))
      if (hit !== null) { cur = hit; fromEmpty = true; usedKeys.add(k); break }
    }
  }
  if (cur === null) return { slot: null, revs: [], reqIds: [], fromEmpty: false, maxFence, usedKeys }
  const revs = []
  const reqIds = []
  const seen = new Set()
  while (cur !== null && !seen.has(cur.rev)) {
    seen.add(cur.rev)
    revs.push(cur.rev)
    let curDeleted = cur.deleted === true
    let curEntry = curDeleted ? null : cur.entry
    let next = null
    if (curDeleted) {
      for (let f = maxFence; f >= 0; f -= 1) {
        const k = repKey(chatId, `${cur.rev}:del`, f)
        const hit = parseDraftSlot(safeGet(storage, k))
        if (hit !== null) { next = hit; usedKeys.add(k); break }
      }
    } else {
      // Unified epoch visibility across ps / del / rep: a higher-epoch commit of ANY kind
      // strictly shadows lower-epoch commits on the same revision. Collect all ps sidecars
      // across epochs so a higher-epoch request-scoped delete (e.g. f=2 for f=0 req-A) is
      // never hidden by a stale intermediate-epoch ps (e.g. f=1 req-B) arriving later.
      const baseReqId = normalizePendingSend(curEntry.pendingSend)?.requestId ?? null
      const psEntries = []
      for (let f = maxFence; f >= 0; f -= 1) {
        const k = psKey(chatId, cur.rev, f)
        const hit = parsePendingSendRaw(safeGet(storage, k))
        if (hit !== null) psEntries.push({ f, ps: hit, reqId: hit.requestId, key: k })
      }
      const topPs = psEntries[0] ?? null
      const psFence = topPs ? topPs.f : -1
      const seenReqIds = new Set()
      if (baseReqId !== null) { seenReqIds.add(baseReqId); reqIds.push([cur.rev, baseReqId]) }
      for (const item of psEntries) {
        if (!seenReqIds.has(item.reqId)) {
          seenReqIds.add(item.reqId)
          reqIds.push([cur.rev, item.reqId])
        }
      }
      const minFloor = psFence >= 0 ? psFence : 0
      let resolvedByDelOrRep = false
      for (let f = maxFence; f >= minFloor; f -= 1) {
        let matchedDelKey = null
        let matchedPsKey = null
        const checkedReqs = new Set()
        if (f > psFence) {
          for (const item of psEntries) {
            if (item.f > f || checkedReqs.has(item.reqId)) continue
            checkedReqs.add(item.reqId)
            const kPsDel = delKey(chatId, cur.rev, item.reqId, f)
            if (safeGet(storage, kPsDel) !== null) {
              matchedDelKey = kPsDel
              matchedPsKey = item.key
              break
            }
          }
          if (matchedDelKey === null && !checkedReqs.has(baseReqId)) {
            const kBaseDel = delKey(chatId, cur.rev, baseReqId, f)
            if (safeGet(storage, kBaseDel) !== null) matchedDelKey = kBaseDel
          }
        } else {
          // Same epoch as topPs: Lamport mutual exclusion serializes ops within one epoch,
          // so only a delete scoped to topPs's requestId applies here.
          const effReqId = topPs?.reqId ?? baseReqId
          const kSameDel = delKey(chatId, cur.rev, effReqId, f)
          if (safeGet(storage, kSameDel) !== null) {
            matchedDelKey = kSameDel
            matchedPsKey = topPs?.key ?? null
          }
        }
        if (matchedDelKey !== null) {
          if (matchedPsKey !== null) usedKeys.add(matchedPsKey)
          usedKeys.add(matchedDelKey)
          curDeleted = true
          curEntry = null
          resolvedByDelOrRep = true
          for (let df = maxFence; df >= f; df -= 1) {
            const kPostDel = repKey(chatId, `${cur.rev}:del`, df)
            const postDel = parseDraftSlot(safeGet(storage, kPostDel))
            if (postDel !== null) { next = postDel; usedKeys.add(kPostDel); break }
          }
          break
        }
        const kRep = repKey(chatId, cur.rev, f)
        const liveRep = parseDraftSlot(safeGet(storage, kRep))
        if (liveRep !== null) {
          next = liveRep
          usedKeys.add(kRep)
          resolvedByDelOrRep = true
          break
        }
      }
      if (!resolvedByDelOrRep && topPs !== null) {
        usedKeys.add(topPs.key)
        if (!pendingSendEqual(normalizePendingSend(curEntry.pendingSend), topPs.ps)) {
          curEntry = { ...curEntry, pendingSend: topPs.ps }
        }
      }
    }
    if (next === null) {
      return {
        slot: curDeleted ? { rev: cur.rev, deleted: true, entry: null } : { rev: cur.rev, deleted: false, entry: curEntry },
        revs,
        reqIds,
        fromEmpty,
        maxFence,
        usedKeys,
      }
    }
    cur = next
  }
  return {
    slot: cur.deleted ? { rev: cur.rev, deleted: true, entry: null } : cur,
    revs,
    reqIds,
    fromEmpty,
    maxFence,
    usedKeys,
  }
}

const readDraftSlot = (storage, chatId) => resolveSlotWithChain(storage, chatId).slot

const readDraftHead = (storage, chatId) => readDraftSlot(storage, chatId)?.rev ?? null

const slotSignature = (slot) => (
  slot === null
    ? ''
    : (slot.deleted ? `D:${slot.rev}` : `L:${slot.rev}:${JSON.stringify(normalizePendingSend(slot.entry.pendingSend))}`)
)

const cleanupSidecars = (storage, chatId, { revs = [], reqIds = [], fromEmpty = false, maxFence = 0 }, keepRev = null) => {
  for (let f = 0; f <= maxFence; f += 1) {
    if (fromEmpty) safeDel(storage, repKey(chatId, 'empty', f))
    for (const [rev, reqId] of reqIds) {
      if (rev !== keepRev) safeDel(storage, delKey(chatId, rev, reqId, f))
    }
    for (const rev of revs) {
      if (rev === keepRev) continue
      safeDel(storage, repKey(chatId, rev, f))
      safeDel(storage, repKey(chatId, `${rev}:del`, f))
      safeDel(storage, delKey(chatId, rev, null, f))
      safeDel(storage, psKey(chatId, rev, f))
    }
  }
}

const sameDraftContent = (a, b) => (
  textEntry(a) && textEntry(b)
  && a.part === b.part
  && a.text === b.text
  && draftQuotesEqual(normalizeDraftQuotes(a.quotes), normalizeDraftQuotes(b.quotes))
  && pendingSendEqual(normalizePendingSend(a.pendingSend), normalizePendingSend(b.pendingSend))
)

const serializeDraftEntry = value => (textEntry(value) ? JSON.stringify(value) : null)

const parseSingleDraftEntry = (raw) => {
  if (typeof raw !== 'string' || raw === '') return null
  try {
    const parsed = JSON.parse(raw)
    return textEntry(parsed) ? parsed : null
  } catch {
    return null
  }
}

const recordBaselineIfUnset = (storage, entry, chatId) => {
  if (entry.dirtyBaselines.has(chatId)) return
  const existingRetry = entry.pendingRetries.get(chatId)
  if (existingRetry) {
    entry.dirtyBaselines.set(chatId, { baseRaw: existingRetry.baseRaw, baseRev: existingRetry.baseRev })
    return
  }
  const pendingClear = pendingConditionalClears.get(chatId)
  if (pendingClear) {
    entry.dirtyBaselines.set(chatId, {
      baseRaw: serializeDraftEntry(entry.texts[chatId]),
      baseRev: pendingClear.expectedRev ?? entry.knownRev.get(chatId) ?? null,
    })
    return
  }
  if (entry.unobservedKeys.has(chatId)) {
    entry.dirtyBaselines.set(chatId, { baseRaw: null, baseRev: null })
    return
  }
  const baseEntry = entry.texts[chatId]
  let baseRev = entry.knownRev.get(chatId) ?? null
  if (!entry.knownRev.has(chatId) && textEntry(baseEntry)) {
    const slot = readDraftSlot(storage, chatId)
    if (slot !== null && !slot.deleted && sameDraftContent(slot.entry, baseEntry)) {
      entry.knownRev.set(chatId, slot.rev)
      baseRev = slot.rev
    }
  }
  entry.dirtyBaselines.set(chatId, {
    baseRaw: serializeDraftEntry(baseEntry),
    baseRev,
  })
}

const parseTexts = (raw) => {
  try {
    const value = JSON.parse(raw ?? '{}')
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

const mergeIncoming = (entry, raw, storage, { fromEvent = false } = {}) => {
  const incoming = parseTexts(raw)
  if (!fromEvent && entry.dirtyKeys.size === 0 && entry.knownRev.size === 0 && entry.unobservedKeys.size === 0) {
    entry.raw = raw
    entry.texts = incoming
    return
  }
  const merged = { ...incoming }
  if (fromEvent) {
    for (const key of Object.keys(incoming)) {
      if (entry.dirtyKeys.has(key) || entry.knownRev.has(key)) continue
      if (serializeDraftEntry(incoming[key]) !== serializeDraftEntry(entry.texts[key])) {
        entry.unobservedKeys.add(key)
      }
    }
  }
  // Never let a background manifest event silently upgrade a UI-observed chat's
  // cached text or `knownRev` to a newer undisplayed revision written by another window.
  for (const key of Array.from(entry.knownRev.keys())) {
    if (entry.dirtyKeys.has(key)) continue
    if (storage) {
      const slot = readDraftSlot(storage, key)
      if (slot === null) {
        entry.knownRev.delete(key)
        continue
      }
      if (slot.rev === entry.knownRev.get(key)) {
        if (!slot.deleted) merged[key] = slot.entry
        else delete merged[key]
        continue
      }
    }
    if (Object.prototype.hasOwnProperty.call(entry.texts, key)) merged[key] = entry.texts[key]
    else delete merged[key]
  }
  for (const key of entry.dirtyKeys) {
    if (Object.prototype.hasOwnProperty.call(entry.texts, key)) merged[key] = entry.texts[key]
    else delete merged[key]
  }
  entry.raw = raw
  entry.texts = merged
}

const watchStorage = () => {
  if (listeningStorage || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  listeningStorage = true
  window.addEventListener('storage', (event) => {
    if (event.key !== null && event.key !== STORAGE.drafts) return
    const local = globalThis.localStorage
    if (!local) return
    const entry = storageCache.get(local)
    if (entry !== undefined) mergeIncoming(entry, event.newValue ?? null, local, { fromEvent: true })
  })
}

const emptyCacheEntry = (raw = null) => ({
  texts: parseTexts(raw),
  raw,
  dirtyKeys: new Set(),
  failedKeys: new Set(),
  pendingRetries: new Map(),
  pendingAttachRev: new Map(),
  dirtyBaselines: new Map(),
  dirtyEditId: new Map(),
  localEditId: new Map(),
  knownRev: new Map(),
  unobservedKeys: new Set(),
  timer: 0,
})

const entryFor = (storage, { sync = false } = {}) => {
  if (!storage || typeof storage !== 'object') return emptyCacheEntry()
  if (storage === globalThis.localStorage) watchStorage()
  let entry = storageCache.get(storage)
  if (entry === undefined) {
    entry = emptyCacheEntry(safeGet(storage, STORAGE.drafts))
    storageCache.set(storage, entry)
    return entry
  }
  if (sync) {
    const raw = safeGet(storage, STORAGE.drafts)
    if (raw !== entry.raw) {
      mergeIncoming(entry, raw, storage)
      entry.failedKeys.clear()
    }
  }
  return entry
}

const hasNonEmptyDraft = value => textEntry(value) && (value.text !== '' || normalizeDraftQuotes(value.quotes).length > 0)

const applySlotToTexts = (entry, key, slot) => {
  if (slot && !slot.deleted) {
    entry.texts[key] = slot.entry
    entry.knownRev.set(key, slot.rev)
  } else {
    delete entry.texts[key]
    if (slot) entry.knownRev.set(key, slot.rev)
    else entry.knownRev.delete(key)
  }
}

// Best-effort derived mirror from authoritative per-chat slots into the legacy manifest.
// Never rolls back or overwrites any committed slot; repairs the manifest if a concurrent
// writer updates a mirrored slot mid-write.
const mirrorSlotsToManifest = (storage, entry, keys) => {
  let manifestRaw = safeGet(storage, STORAGE.drafts)
  let manifest = parseTexts(manifestRaw)
  for (let pass = 0; pass < 4; pass += 1) {
    const snapshots = []
    for (const key of keys) {
      const slot = readDraftSlot(storage, key)
      snapshots.push({ key, sig: slotSignature(slot) })
      if (slot && !slot.deleted) manifest[key] = slot.entry
      else delete manifest[key]
    }
    const nextManifestRaw = JSON.stringify(manifest)
    try {
      storage?.setItem?.(STORAGE.drafts, nextManifestRaw)
      manifestRaw = nextManifestRaw
    } catch {
      break
    }
    let changed = false
    for (const item of snapshots) {
      if (slotSignature(readDraftSlot(storage, item.key)) !== item.sig) {
        changed = true
        break
      }
    }
    if (!changed) break
    manifest = parseTexts(safeGet(storage, STORAGE.drafts))
  }
  syncEntryRaw(entry, manifestRaw, manifest, storage)
}

const finishSkippedWrite = (entry, keys) => {
  for (const key of keys) {
    entry.dirtyBaselines.delete(key)
    entry.dirtyEditId.delete(key)
    entry.pendingRetries.delete(key)
    unpersistedTextDrafts.delete(key)
  }
  entry.dirtyKeys.clear()
  return true
}

const markLocalEdit = (entry, chatId) => {
  const editId = ++localEditSeq
  entry.localEditId.set(chatId, editId)
  entry.dirtyEditId.set(chatId, editId)
  entry.pendingAttachRev.delete(chatId)
  entry.unobservedKeys.delete(chatId)
  pendingConditionalClears.delete(chatId)
  entry.pendingRetries.delete(chatId)
  entry.dirtyKeys.add(chatId)
}

const queueFailedClear = (key, entryObj, rev, reqId = null, requirePending = false) => {
  if (!textEntry(entryObj)) return
  pendingConditionalClears.set(key, {
    part: entryObj.part,
    text: entryObj.text,
    quotes: normalizeDraftQuotes(entryObj.quotes),
    requestId: reqId ?? normalizePendingSend(entryObj.pendingSend)?.requestId ?? null,
    expectedRev: rev ?? null,
    requireNoSlot: (rev ?? null) === null,
    requirePending,
  })
}

const writeEntry = (storage, entry, { skipDeleteCheck = false, purgeSlots = false } = {}) => {
  if (entry.timer && typeof clearTimeout === 'function') {
    clearTimeout(entry.timer)
    entry.timer = 0
  }
  if (entry.dirtyKeys.size === 0) return true
  const dirtySnapshot = Array.from(entry.dirtyKeys)
  const pendingTexts = new Map()
  const baselines = new Map()
  const dirtyEditIds = new Map()
  for (const key of dirtySnapshot) {
    if (hasNonEmptyDraft(entry.texts[key])) pendingTexts.set(key, entry.texts[key])
    baselines.set(key, entry.dirtyBaselines.get(key) ?? { baseRaw: null, baseRev: entry.knownRev.get(key) ?? null })
    if (entry.dirtyEditId.has(key)) dirtyEditIds.set(key, entry.dirtyEditId.get(key))
  }
  const latestRaw = safeGet(storage, STORAGE.drafts)
  if (latestRaw !== entry.raw) mergeIncoming(entry, latestRaw, storage)
  const latestTexts = parseTexts(latestRaw)
  const skippedDeletes = new Set()
  const deleteExpectedSlots = new Map()
  // When a local clear is rejected because storage holds a different/unseen revision B,
  // clear this window's own displayed entry and mark the chat unobserved so a follow-up
  // empty save (e.g. adding attachments) can NEVER inherit B as its delete baseline.
  const markUnobservedClearReject = (key) => {
    delete entry.texts[key]
    entry.knownRev.delete(key)
    entry.unobservedKeys.add(key)
  }
  for (const key of dirtySnapshot) {
    if (pendingTexts.has(key)) continue
    const diskSlot = readDraftSlot(storage, key)
    const diskSig = slotSignature(diskSlot)
    const diskEntry = diskSlot ? (diskSlot.deleted ? null : diskSlot.entry) : latestTexts[key]
    const diskRev = diskSlot?.rev ?? null
    if (!skipDeleteCheck) {
      const base = baselines.get(key)
      const baseEntry = parseSingleDraftEntry(base?.baseRaw)
      if (!baseEntry) {
        if (textEntry(diskEntry)) {
          skippedDeletes.add(key)
          markUnobservedClearReject(key)
          continue
        }
      } else {
        const revMismatch = diskRev !== null && base.baseRev !== diskRev
        const contentMismatch = !textEntry(diskEntry)
          || diskEntry.part !== baseEntry.part
          || diskEntry.text !== baseEntry.text
          || !draftQuotesMatch(normalizeDraftQuotes(diskEntry.quotes), normalizeDraftQuotes(baseEntry.quotes))
        if (revMismatch || contentMismatch) {
          skippedDeletes.add(key)
          if (textEntry(diskEntry)) markUnobservedClearReject(key)
          else if (diskSlot) applySlotToTexts(entry, key, diskSlot)
          else delete entry.texts[key]
          continue
        }
      }
    }
    deleteExpectedSlots.set(key, { expectedSig: diskSig, expectedRev: diskRev, prevEntry: diskEntry })
  }
  if (skippedDeletes.size === dirtySnapshot.length) return finishSkippedWrite(entry, dirtySnapshot)

  const canWrite = Boolean(storage && typeof storage.setItem === 'function')
  const writtenSlots = []
  const mirrorKeys = []
  const failedWrites = new Set()
  const failedDeletes = new Set()

  for (const key of dirtySnapshot) {
    if (skippedDeletes.has(key)) continue
    const sk = slotKey(key)
    if (pendingTexts.has(key)) {
      if (!canWrite) {
        failedWrites.add(key)
        continue
      }
      const prevChain = resolveSlotWithChain(storage, key)
      const rev = createDraftRev()
      const value = pendingTexts.get(key)
      const writtenRaw = JSON.stringify({ rev, entry: value })
      try {
        storage.setItem(sk, writtenRaw)
        cleanupSidecars(storage, key, prevChain, rev)
        writtenSlots.push({ key, rev, value })
        mirrorKeys.push(key)
      } catch {
        failedWrites.add(key)
      }
    } else {
      const info = deleteExpectedSlots.get(key)
      const nowSlot = readDraftSlot(storage, key)
      if (slotSignature(nowSlot) !== info.expectedSig) {
        skippedDeletes.add(key)
        if (nowSlot && !nowSlot.deleted) markUnobservedClearReject(key)
        else applySlotToTexts(entry, key, nowSlot)
        continue
      }
      if (purgeSlots) {
        const prevChain = resolveSlotWithChain(storage, key)
        entry.knownRev.delete(key)
        safeDel(storage, sk)
        cleanupSidecars(storage, key, prevChain)
        purgeLockMeta(storage, key)
        mirrorKeys.push(key)
        continue
      }
      if (info.expectedRev === null && !textEntry(info.prevEntry)) {
        if (canWrite) mirrorKeys.push(key)
        continue
      }
      if (!canWrite) {
        failedDeletes.add(key)
        continue
      }
      // Scoped conditional tombstone under per-chat commit lock: never overwrite `slot:<chatId>`
      // and serialize against concurrent conditional updates on the same revision.
      const delLock = acquireCommitLock(storage, key)
      if (delLock === null) {
        failedDeletes.add(key)
        continue
      }
      let committedTombRev = null
      try {
        const lockedSlot = readDraftSlot(storage, key)
        if (slotSignature(lockedSlot) !== info.expectedSig) {
          skippedDeletes.add(key)
          if (lockedSlot && !lockedSlot.deleted) markUnobservedClearReject(key)
          else applySlotToTexts(entry, key, lockedSlot)
          continue
        }
        const delReqId = normalizePendingSend(info.prevEntry?.pendingSend)?.requestId ?? null
        const tombRev = info.expectedRev ?? createDraftRev()
        const targetKey = info.expectedRev !== null
          ? delKey(key, info.expectedRev, delReqId, delLock.fence)
          : repKey(key, 'empty', delLock.fence)
        const targetVal = info.expectedRev !== null ? '1' : JSON.stringify({ rev: tombRev, deleted: true })
        try {
          storage.setItem(targetKey, targetVal)
        } catch {
          failedDeletes.add(key)
          continue
        }
        const afterChain = resolveSlotWithChain(storage, key)
        const afterDel = afterChain.slot
        const stillMine = afterChain.maxFence === delLock.fence
        const delMatched = afterDel?.deleted === true && afterDel.rev === tombRev
        const delSucceeded = (stillMine && delMatched)
          || (!stillMine && !delMatched && afterChain.usedKeys.has(targetKey))
        if (!delSucceeded) {
          if (!afterChain.usedKeys.has(targetKey) && safeGet(storage, targetKey) === targetVal) {
            safeDel(storage, targetKey)
          }
          if (!stillMine && delMatched) {
            failedDeletes.add(key)
          } else {
            skippedDeletes.add(key)
            if (afterDel && !afterDel.deleted) markUnobservedClearReject(key)
            else applySlotToTexts(entry, key, afterDel)
          }
          continue
        }
        committedTombRev = tombRev
      } finally {
        releaseCommitLock(storage, delLock)
      }
      entry.knownRev.set(key, committedTombRev)
      entry.pendingAttachRev.delete(key)
      mirrorKeys.push(key)
    }
  }

  // Clear dirtyKeys before mirroring so syncEntryRaw updates the cache cleanly.
  entry.dirtyKeys.clear()
  if (mirrorKeys.length > 0) mirrorSlotsToManifest(storage, entry, mirrorKeys)
  for (const key of failedWrites) {
    const diskSlot = readDraftSlot(storage, key)
    if (diskSlot) applySlotToTexts(entry, key, diskSlot)
    else if (textEntry(latestTexts[key])) entry.texts[key] = latestTexts[key]
    else delete entry.texts[key]
  }
  for (const key of failedDeletes) {
    const info = deleteExpectedSlots.get(key)
    if (textEntry(info?.prevEntry)) entry.texts[key] = info.prevEntry
    else delete entry.texts[key]
  }

  const supersededWrites = new Set()
  for (const item of writtenSlots) {
    const nowSlot = readDraftSlot(storage, item.key)
    if (nowSlot !== null && !nowSlot.deleted && nowSlot.rev === item.rev) {
      applySlotToTexts(entry, item.key, nowSlot)
      entry.pendingAttachRev.delete(item.key)
    } else {
      supersededWrites.add(item.key)
      applySlotToTexts(entry, item.key, nowSlot)
    }
  }

  let allOk = failedWrites.size === 0 && failedDeletes.size === 0 && supersededWrites.size === 0
  if (allOk) entry.failedKeys.clear()
  for (const key of dirtySnapshot) {
    entry.dirtyBaselines.delete(key)
    entry.dirtyEditId.delete(key)
    if (skippedDeletes.has(key)) {
      entry.pendingRetries.delete(key)
      unpersistedTextDrafts.delete(key)
      continue
    }
    if (failedWrites.has(key) || supersededWrites.has(key)) {
      entry.failedKeys.add(key)
      const base = baselines.get(key) ?? { baseRaw: serializeDraftEntry(entry.texts[key]), baseRev: readDraftHead(storage, key) }
      entry.pendingRetries.set(key, {
        value: pendingTexts.get(key),
        baseRaw: base.baseRaw,
        baseRev: base.baseRev,
        editId: dirtyEditIds.get(key) ?? ++localEditSeq,
      })
      unpersistedTextDrafts.add(key)
    } else if (failedDeletes.has(key)) {
      entry.failedKeys.add(key)
      entry.pendingRetries.delete(key)
      unpersistedTextDrafts.delete(key)
      const base = baselines.get(key)
      queueFailedClear(key, parseSingleDraftEntry(base?.baseRaw), base?.baseRev)
    } else {
      entry.failedKeys.delete(key)
      entry.pendingRetries.delete(key)
      unpersistedTextDrafts.delete(key)
    }
  }
  return allOk
}

const textEntry = value => value !== null && typeof value === 'object' && typeof value.part === 'string' && typeof value.text === 'string'

const normalizeDraftQuotes = (quotes) => {
  if (!Array.isArray(quotes) || quotes.length === 0) return []
  const out = []
  for (const item of quotes) {
    const quote = typeof item?.quote === 'string' ? item.quote.trim() : ''
    if (quote === '') continue
    const note = typeof item?.note === 'string' ? item.note.trim() : ''
    const id = typeof item?.id === 'string' && item.id !== '' ? item.id : undefined
    out.push({ quote, note, ...(id ? { id } : {}) })
  }
  return out
}

const draftQuotesMatch = (a, b, { byContent = false } = {}) => {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].quote !== b[i].quote || a[i].note !== b[i].note) return false
    if (!byContent && (a[i].id !== undefined || b[i].id !== undefined) && a[i].id !== b[i].id) return false
  }
  return true
}
const draftQuotesEqual = (a, b) => draftQuotesMatch(a, b)

const normalizePendingSend = (value) => {
  if (!value || typeof value !== 'object') return null
  const requestId = typeof value.requestId === 'string' ? value.requestId.trim() : ''
  if (requestId === '') return null
  const phase = value.phase === 'delivered-unknown' ? 'delivered-unknown' : 'not-delivered'
  const mode = typeof value.mode === 'string' && value.mode !== '' ? value.mode : undefined
  const attachmentCount = Number.isInteger(value.attachmentCount) && value.attachmentCount > 0
    ? value.attachmentCount
    : 0
  return {
    requestId,
    phase,
    ...(mode ? { mode } : {}),
    ...(attachmentCount > 0 ? { attachmentCount } : {}),
  }
}

const pendingSendEqual = (a, b) => {
  if (a === null && b === null) return true
  if (a === null || b === null) return false
  return a.requestId === b.requestId
    && a.phase === b.phase
    && a.mode === b.mode
    && (a.attachmentCount ?? 0) === (b.attachmentCount ?? 0)
}

/**
 * Flush any debounced draft writes to browser storage synchronously.
 * @param {Storage} [storage]
 */
export function flushDrafts(storage = globalThis.localStorage) {
  if (!storage || typeof storage !== 'object') return
  const entry = storageCache.get(storage)
  if (entry !== undefined) {
    if (entry.timer && typeof clearTimeout === 'function') {
      clearTimeout(entry.timer)
      entry.timer = 0
    }
    if (entry.dirtyKeys.size > 0) writeEntry(storage, entry)
    if (entry.pendingRetries.size > 0) {
      for (const [key, retry] of Array.from(entry.pendingRetries.entries())) {
        if (entry.dirtyKeys.has(key)) continue
        const baseEntry = parseSingleDraftEntry(retry.baseRaw)
        const ok = replaceDraftIfMatches({
          chatId: key,
          part: baseEntry?.part,
          expectedText: baseEntry?.text ?? '',
          expectedQuotes: baseEntry?.quotes ?? [],
          expectedRequestId: normalizePendingSend(baseEntry?.pendingSend)?.requestId ?? null,
          expectedRev: retry.baseRev ?? null,
          sourceEditId: retry.editId ?? null,
          isPendingSendAttach: retry.isPendingSendAttach === true,
          requireAbsent: baseEntry === null,
          nextPart: retry.value.part,
          nextText: retry.value.text,
          nextQuotes: retry.value.quotes ?? [],
          nextPendingSend: retry.value.pendingSend ?? null,
        }, storage)
        if (!ok && entry.pendingRetries.has(key)) unpersistedTextDrafts.add(key)
      }
    }
  }
  if (pendingConditionalClears.size > 0) {
    for (const [chatId, spec] of Array.from(pendingConditionalClears.entries())) {
      replaceDraftIfMatches({
        chatId,
        part: spec.part,
        expectedText: spec.text,
        expectedQuotes: spec.quotes,
        expectedRequestId: spec.requestId,
        expectedRev: spec.expectedRev ?? null,
        requireNoSlot: spec.requireNoSlot === true,
        requirePending: spec.requirePending,
        nextText: '',
        nextQuotes: [],
      }, storage)
    }
  }
}

export function readDraftRev(chatId, storage = globalThis.localStorage) {
  if (typeof chatId !== 'string' || chatId === '') return null
  const entry = storageCache.get(storage)
  return entry?.knownRev?.get(chatId) ?? null
}

export function readDraftLocalEditId(chatId, storage = globalThis.localStorage) {
  if (typeof chatId !== 'string' || chatId === '') return null
  return storageCache.get(storage)?.localEditId?.get(chatId) ?? null
}

/**
 * Whether any chat currently holds a non-empty text/quote draft that failed to
 * persist to browser storage and therefore exists only in memory.
 * @returns {boolean}
 */
export function hasUnpersistedDraftTexts() {
  return unpersistedTextDrafts.size > 0
}

/**
 * Read the saved draft text for `chatId` through the in-memory draft cache (including any
 * debounced dirty writes not yet flushed to `localStorage`), while merging newer writes
 * from other tabs.
 * @param {string} chatId
 * @param {Storage} [storage]
 * @returns {string}
 */
const syncStoredDraft = (chatId, storage, { observe = true } = {}) => {
  if (typeof chatId !== 'string' || chatId === '') return null
  if (!observe) {
    // Read-only background probes (e.g. send-confirmed reconciler, cross-tab presence checks)
    // must NEVER mutate this window's UI-observed baseline (`texts` / `knownRev`).
    const slot = readDraftSlot(storage, chatId)
    if (slot !== null) return slot.deleted ? null : { entry: slot.entry, rev: slot.rev }
    const manifest = parseTexts(safeGet(storage, STORAGE.drafts))
    return textEntry(manifest[chatId]) ? { entry: manifest[chatId], rev: null } : null
  }
  const cached = entryFor(storage, { sync: true })
  cached.unobservedKeys.delete(chatId)
  const slot = readDraftSlot(storage, chatId)
  if (slot !== null) {
    cached.knownRev.set(chatId, slot.rev)
    if (!cached.dirtyKeys.has(chatId)) {
      if (slot.deleted) {
        delete cached.texts[chatId]
        return null
      }
      cached.texts[chatId] = slot.entry
      return { entry: slot.entry, rev: slot.rev }
    }
  }
  const entry = cached.texts[chatId]
  return textEntry(entry) ? { entry, rev: slot?.rev ?? null } : null
}

export function readDraftText(chatId, storage = globalThis.localStorage, opts) {
  return syncStoredDraft(chatId, storage, opts)?.entry.text ?? ''
}

export function readDraftQuotes(chatId, storage = globalThis.localStorage, opts) {
  const hit = syncStoredDraft(chatId, storage, opts)
  return hit ? normalizeDraftQuotes(hit.entry.quotes) : []
}

export function readDraftPendingSend(chatId, storage = globalThis.localStorage) {
  const hit = syncStoredDraft(chatId, storage, { observe: false })
  if (!hit) return null
  const pendingSend = normalizePendingSend(hit.entry.pendingSend)
  return pendingSend
    ? { part: hit.entry.part, text: hit.entry.text, quotes: normalizeDraftQuotes(hit.entry.quotes), pendingSend, rev: hit.rev }
    : null
}

/**
 * Authoritative read-only disk snapshot of `chatId` (never mutates local observation
 * state or falls back to stale in-memory cache). Returns `null` when missing, deleted,
 * or unreadable.
 */
export function readDraftSnapshot(chatId, storage = globalThis.localStorage) {
  const hit = syncStoredDraft(chatId, storage, { observe: false })
  if (!hit) return null
  return {
    part: hit.entry.part,
    text: hit.entry.text,
    quotes: normalizeDraftQuotes(hit.entry.quotes),
    pendingSend: normalizePendingSend(hit.entry.pendingSend),
    rev: hit.rev,
  }
}

const isOtherLocalDraft = (candidate, expected, nextRaw) => (
  hasNonEmptyDraft(candidate)
  && !matchesExpectedDraft(candidate, expected)
  && (nextRaw === undefined || serializeDraftEntry(candidate) !== nextRaw)
)

const matchesExpectedDraft = (candidate, { part, expectedText, expQuotes, byContentQuotes }) => (
  textEntry(candidate)
  && (typeof part !== 'string' || part === '' || candidate.part === part)
  && candidate.text === expectedText
  && draftQuotesMatch(normalizeDraftQuotes(candidate.quotes), expQuotes, { byContent: byContentQuotes })
)

const shouldKeepLocalDraft = (candidate, editId, isPendingSendAttach, opts) => {
  if (!hasNonEmptyDraft(candidate)) return false
  if (opts.nextEntryRaw !== undefined && serializeDraftEntry(candidate) === opts.nextEntryRaw) return false
  if (opts.sourceEditId !== null && editId === opts.sourceEditId) return false
  if (isPendingSendAttach) {
    if (opts.isDelete && opts.reqId !== '' && normalizePendingSend(candidate.pendingSend)?.requestId === opts.reqId) return false
    return true
  }
  if (opts.expectedEditId !== null) return editId !== opts.expectedEditId
  if (opts.currentExisted) return true
  if (isOtherLocalDraft(candidate, opts.expectedCheck, opts.nextEntryRaw)) return true
  return opts.requirePending && normalizePendingSend(candidate.pendingSend)?.requestId !== opts.reqId
}

export function replaceDraftIfMatches({
  chatId,
  part,
  expectedText,
  expectedQuotes = [],
  expectedRequestId = null,
  expectedRev = null,
  expectedEditId = null,
  sourceEditId = null,
  isPendingSendAttach = false,
  requireNoSlot = false,
  byContentQuotes = false,
  requirePending = false,
  allowAbsent = false,
  requireAbsent = false,
  nextPart,
  nextText = '',
  nextQuotes = [],
  nextPendingSend = null,
}, storage = globalThis.localStorage) {
  if (typeof chatId !== 'string' || chatId === '') return false
  const reqId = typeof expectedRequestId === 'string' ? expectedRequestId.trim() : ''
  if (requirePending && reqId === '') return false
  if (!storage || typeof storage.getItem !== 'function') return false
  const expQuotes = normalizeDraftQuotes(expectedQuotes)
  const cleanNextQuotes = normalizeDraftQuotes(nextQuotes)
  const cleanNextPending = normalizePendingSend(nextPendingSend)
  const isDelete = nextText === '' && cleanNextQuotes.length === 0
  const entry = entryFor(storage)

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const lock = acquireCommitLock(storage, chatId)
    let shouldRetryLoop = false
    let commitOutcome = null
    try {
      let rawBefore = null
      try { rawBefore = storage.getItem(STORAGE.drafts) ?? null } catch { return false }
      const slotBefore = readDraftSlot(storage, chatId)
      const sigBefore = slotSignature(slotBefore)
      const headBefore = slotBefore?.rev ?? null
      const freshTexts = parseTexts(rawBefore)
      const current = slotBefore ? (slotBefore.deleted ? null : slotBefore.entry) : freshTexts[chatId]
      const currentExisted = textEntry(current)
      const currentPending = currentExisted ? normalizePendingSend(current.pendingSend) : null

      const expectedCheck = { part, expectedText, expQuotes, byContentQuotes }
      const keepOpts = { currentExisted, expectedCheck, expectedEditId, sourceEditId, requirePending, reqId, isDelete }
      const retryBefore = entry.pendingRetries.get(chatId)
      // A local pendingSend attach retry may only satisfy `requirePending` when disk has NO
      // persisted pendingSend yet; a different persisted requestId on disk belongs to another
      // send attempt and must never be erased by this receipt.
      const pendingAttachMatches = isDelete
        && requirePending
        && currentPending === null
        && reqId !== ''
        && retryBefore !== undefined
        && retryBefore.isPendingSendAttach === true
        && (retryBefore.baseRev ?? null) === headBefore
        && normalizePendingSend(retryBefore.value?.pendingSend)?.requestId === reqId
        && matchesExpectedDraft(retryBefore.value, expectedCheck)
      const dropObsoleteAttach = () => {
        if (sourceEditId !== null && isPendingSendAttach) {
          entry.pendingRetries.delete(chatId)
          unpersistedTextDrafts.delete(chatId)
        }
      }
      if (requireAbsent) {
        if (currentExisted || (typeof expectedRev === 'string' && expectedRev !== '' && headBefore !== null && headBefore !== expectedRev)) {
          dropObsoleteAttach()
          return false
        }
      } else if (!currentExisted) {
        if (!allowAbsent) {
          const hasOtherRetry = retryBefore !== undefined && shouldKeepLocalDraft(retryBefore.value, retryBefore.editId ?? null, retryBefore.isPendingSendAttach === true, keepOpts)
          const hasOtherDirty = entry.dirtyKeys.has(chatId) && shouldKeepLocalDraft(entry.texts[chatId], entry.dirtyEditId.get(chatId) ?? null, false, keepOpts)
          if (!isDelete || hasOtherRetry || hasOtherDirty) {
            if (!hasOtherRetry && !hasOtherDirty) dropObsoleteAttach()
            return false
          }
          pendingConditionalClears.delete(chatId)
          clearLocalDraftState(entry, chatId)
          if (headBefore !== null) entry.knownRev.set(chatId, headBefore)
          else entry.knownRev.delete(chatId)
          delete entry.texts[chatId]
          unpersistedTextDrafts.delete(chatId)
          return !requirePending || pendingAttachMatches
        } else if (
          (typeof expectedRev === 'string' && expectedRev !== '')
          || (slotBefore !== null && slotBefore.deleted === true && headBefore !== (entry.knownRev.get(chatId) ?? null))
        ) {
          // Never resurrect an older draft by attaching pendingSend over an explicit tombstone
          // or after the originally saved revision was cleared/replaced in another window.
          return false
        }
      } else {
        const resolvedExpectedRev = expectedRev ?? entry.knownRev.get(chatId) ?? null
        const attached = requirePending && reqId !== '' ? entry.pendingAttachRev.get(chatId) : undefined
        const effectiveExpectedRev = attached
          && attached.requestId === reqId
          && resolvedExpectedRev === attached.fromRev
          && headBefore === attached.toRev
          ? attached.toRev
          : resolvedExpectedRev
        const revBad = (requireNoSlot && headBefore !== null)
          || (typeof effectiveExpectedRev === 'string' && effectiveExpectedRev !== '' && headBefore !== null && headBefore !== effectiveExpectedRev)
        const pendingMatches = (currentPending !== null && reqId !== '' && currentPending.requestId === reqId)
          || pendingAttachMatches
        const pendingBad = requirePending
          ? !pendingMatches
          : (currentPending !== null && reqId !== '' && !pendingMatches)
        const attachConflict = !isDelete
          && isPendingSendAttach
          && currentPending !== null
          && cleanNextPending !== null
          && currentPending.requestId !== cleanNextPending.requestId
        if (revBad || pendingBad || attachConflict || !matchesExpectedDraft(current, expectedCheck)) {
          if (isDelete) {
            pendingConditionalClears.delete(chatId)
            // If disk now holds a different window's pendingSend, still retire our own confirmed
            // local attach retry so a later flushDrafts() never overwrites that other request.
            if (requirePending && reqId !== '' && retryBefore?.isPendingSendAttach === true
              && normalizePendingSend(retryBefore.value?.pendingSend)?.requestId === reqId) {
              entry.pendingRetries.delete(chatId)
              if (!entry.dirtyKeys.has(chatId)) unpersistedTextDrafts.delete(chatId)
            }
          }
          if (!attachConflict && !isPendingSendAttach) dropObsoleteAttach()
          return false
        }
      }

      const resolvedPart = typeof nextPart === 'string' && nextPart !== ''
        ? nextPart
        : (currentExisted ? current.part : part)
      let nextEntry = null
      if (!isDelete) {
        nextEntry = {
          part: resolvedPart,
          text: nextText,
          ...(cleanNextQuotes.length > 0 ? { quotes: cleanNextQuotes } : {}),
          ...(cleanNextPending ? { pendingSend: cleanNextPending } : {}),
        }
      }

      let verifyRaw = null
      try { verifyRaw = storage.getItem(STORAGE.drafts) ?? null } catch { return false }
      if (slotSignature(readDraftSlot(storage, chatId)) !== sigBefore || (slotBefore === null && verifyRaw !== rawBefore)) {
        shouldRetryLoop = true
        continue
      }

      // Scoped-revision commit boundary under per-chat commit lock: conditional deletes,
      // pendingSend attachments, and replacements write only to rev-scoped sidecars (never
      // the mutable `slot:<chatId>` key) and never delete a sidecar still on the live chain.
      const isScopedPsAttach = !isDelete && isPendingSendAttach && headBefore !== null && currentExisted && cleanNextPending !== null
      const writeFence = lock?.fence ?? 0
      let targetRev
      let targetKey
      let targetVal
      if (isDelete) {
        targetRev = headBefore ?? createDraftRev()
        targetKey = headBefore !== null
          ? delKey(chatId, headBefore, currentPending?.requestId ?? null, writeFence)
          : repKey(chatId, 'empty', writeFence)
        targetVal = headBefore !== null ? '1' : JSON.stringify({ rev: targetRev, deleted: true })
      } else if (isScopedPsAttach) {
        targetRev = headBefore
        targetKey = psKey(chatId, headBefore, writeFence)
        targetVal = JSON.stringify(cleanNextPending)
      } else {
        targetRev = createDraftRev()
        const repBase = headBefore === null ? 'empty' : (slotBefore?.deleted ? `${headBefore}:del` : headBefore)
        targetKey = repKey(chatId, repBase, writeFence)
        targetVal = JSON.stringify({ rev: targetRev, entry: nextEntry })
      }
      const matchesTarget = (slot) => {
        if (slot === null || slot.rev !== targetRev) return false
        if (isDelete) return slot.deleted === true
        if (slot.deleted) return false
        if (isScopedPsAttach) return pendingSendEqual(normalizePendingSend(slot.entry?.pendingSend), cleanNextPending)
        return true
      }

      let slotCommitted = false
      if (lock !== null && typeof storage.setItem === 'function') {
        try {
          storage.setItem(targetKey, targetVal)
          slotCommitted = true
        } catch { /* storage unavailable or quota exceeded */ }
      }

      const keepUnsentRetry = (value, baseEntry, baseRev) => {
        if (!entry.pendingRetries.has(chatId)) {
          entry.pendingRetries.set(chatId, {
            value,
            baseRaw: serializeDraftEntry(baseEntry),
            baseRev,
            editId: sourceEditId ?? ++localEditSeq,
            ...(isPendingSendAttach ? { isPendingSendAttach: true } : {}),
          })
        }
        unpersistedTextDrafts.add(chatId)
      }

      if (slotCommitted) {
        const afterChain = resolveSlotWithChain(storage, chatId)
        const afterCommit = afterChain.slot
        const stillMine = afterChain.maxFence === writeFence
        const targetMatched = matchesTarget(afterCommit)
        const committedInLock = (stillMine && targetMatched)
          || (!stillMine && !targetMatched && afterChain.usedKeys.has(targetKey))
        if (!committedInLock) {
          if (!afterChain.usedKeys.has(targetKey) && safeGet(storage, targetKey) === targetVal) {
            safeDel(storage, targetKey)
          }
          if (!targetMatched) applySlotToTexts(entry, chatId, afterCommit)
          if (!isDelete && nextEntry) {
            keepUnsentRetry(nextEntry, current, headBefore)
            return false
          }
          if (isDelete && currentExisted && !stillMine && targetMatched) {
            queueFailedClear(chatId, current, headBefore, reqId || null, requirePending && !pendingAttachMatches)
          } else {
            pendingConditionalClears.delete(chatId)
          }
          return false
        }
        commitOutcome = { headBefore, current, nextEntry, targetRev, isScopedPsAttach, matchesTarget, keepOpts, keepUnsentRetry, targetKey, supersededInLock: !targetMatched }
      } else {
        if (isDelete && currentExisted) {
          if (pendingAttachMatches) {
            entry.pendingRetries.delete(chatId)
            unpersistedTextDrafts.delete(chatId)
          }
          queueFailedClear(chatId, current, headBefore, reqId || null, requirePending && !pendingAttachMatches)
        } else if (!isDelete && nextEntry) {
          keepUnsentRetry(nextEntry, current, headBefore)
        }
        return false
      }
    } finally {
      releaseCommitLock(storage, lock)
    }

    if (shouldRetryLoop) continue
    if (commitOutcome === null) return false

    const { headBefore, nextEntry, targetRev, isScopedPsAttach, matchesTarget, keepOpts, keepUnsentRetry, targetKey, supersededInLock } = commitOutcome
    mirrorSlotsToManifest(storage, entry, [chatId])
    const afterMirrorChain = resolveSlotWithChain(storage, chatId)
    const afterMirror = afterMirrorChain.slot
    if (!matchesTarget(afterMirror)) {
      applySlotToTexts(entry, chatId, afterMirror)
      if (!isDelete && nextEntry) {
        if (supersededInLock || afterMirrorChain.usedKeys.has(targetKey) || (!isScopedPsAttach && afterMirrorChain.revs.includes(targetRev))) {
          entry.pendingRetries.delete(chatId)
          unpersistedTextDrafts.delete(chatId)
          return true
        }
        keepUnsentRetry(nextEntry, commitOutcome.current, headBefore)
        return false
      }
      // For deletes, our tombstone committed before B wrote a newer draft; finish local cleanup without touching B.
      pendingConditionalClears.delete(chatId)
      const retryAfter = entry.pendingRetries.get(chatId)
      if (retryAfter !== undefined && !shouldKeepLocalDraft(retryAfter.value, retryAfter.editId ?? null, retryAfter.isPendingSendAttach === true, { ...keepOpts, nextEntryRaw: null })) {
        entry.pendingRetries.delete(chatId)
        if (!entry.dirtyKeys.has(chatId)) unpersistedTextDrafts.delete(chatId)
      }
      return true
    }

    applySlotToTexts(entry, chatId, afterMirror)
    if (isPendingSendAttach && cleanNextPending && headBefore !== targetRev) {
      entry.pendingAttachRev.set(chatId, { requestId: cleanNextPending.requestId, fromRev: headBefore, toRev: targetRev })
    } else if (!isPendingSendAttach) {
      entry.pendingAttachRev.delete(chatId)
    }

    const retry = entry.pendingRetries.get(chatId)
    const nextEntryRaw = serializeDraftEntry(nextEntry)
    const postOpts = { ...keepOpts, nextEntryRaw }
    const keepOtherRetry = retry !== undefined && shouldKeepLocalDraft(retry.value, retry.editId ?? null, retry.isPendingSendAttach === true, postOpts)
    const keepOtherDirty = entry.dirtyKeys.has(chatId) && shouldKeepLocalDraft(entry.texts[chatId], entry.dirtyEditId.get(chatId) ?? null, false, postOpts)
    const migratedBase = { baseRaw: nextEntryRaw, baseRev: targetRev }
    if (keepOtherRetry) {
      entry.pendingRetries.set(chatId, { ...retry, ...migratedBase })
      unpersistedTextDrafts.add(chatId)
    } else {
      entry.pendingRetries.delete(chatId)
    }
    if (keepOtherDirty) {
      entry.dirtyBaselines.set(chatId, migratedBase)
    } else {
      entry.dirtyKeys.delete(chatId)
      entry.dirtyBaselines.delete(chatId)
      entry.dirtyEditId.delete(chatId)
      entry.failedKeys.delete(chatId)
    }
    pendingConditionalClears.delete(chatId)
    if (!keepOtherRetry && !keepOtherDirty) unpersistedTextDrafts.delete(chatId)
    return true
  }
  return false
}

export function setDraftPendingSend({ chatId, part, text, quotes = [], pendingSend, expectedRev = null }, storage = globalThis.localStorage) {
  const cleanPending = normalizePendingSend(pendingSend)
  if (!cleanPending) return false
  const nextQuotes = normalizeDraftQuotes(quotes)
  if (text === '' && nextQuotes.length === 0) return false
  return replaceDraftIfMatches({
    chatId,
    part,
    expectedText: text,
    expectedQuotes: nextQuotes,
    expectedRev,
    isPendingSendAttach: true,
    allowAbsent: true,
    nextPart: part,
    nextText: text,
    nextQuotes,
    nextPendingSend: cleanPending,
  }, storage)
}

const syncUnpersisted = (chatId, ok) => {
  if (ok) unpersistedTextDrafts.delete(chatId)
  else unpersistedTextDrafts.add(chatId)
}

const clearDraftMode = (opts, requirePending, storage) => replaceDraftIfMatches({
  chatId: opts.chatId,
  part: opts.part,
  expectedText: opts.text,
  expectedQuotes: opts.quotes ?? [],
  expectedRequestId: opts.requestId ?? null,
  expectedRev: opts.expectedRev ?? null,
  expectedEditId: opts.expectedEditId ?? null,
  byContentQuotes: opts.byContentQuotes ?? false,
  requirePending,
  nextText: '',
  nextQuotes: [],
}, storage)

export function clearDraftIfMatches(opts, storage = globalThis.localStorage) {
  return clearDraftMode(opts, true, storage)
}

export function clearDraftIfContentMatches(opts, storage = globalThis.localStorage) {
  return clearDraftMode(opts, false, storage)
}

/**
 * The chat a Session belongs to, with the part its composer is current on.
 * @param {{ byId?: object, roomsById?: object, agentOf?: object, agents?: readonly { sessions?: readonly string[] }[] }} roster
 * @param {string} sessionId
 * @returns {{ id: string, part: string } | undefined}
 */
export function chatOfSession(roster, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  const bots = Object.values(roster?.byId ?? {})
  const rooms = Object.values(roster?.roomsById ?? {})
  const bot = roster?.byId?.[sessionId] ?? bots.find(item => currentPart(item) === sessionId || item.parts?.includes(sessionId))
  if (bot !== undefined) return { id: bot.id, part: currentPart(bot) }
  const room = roster?.roomsById?.[sessionId] ?? rooms.find(item => (item.sessionId ?? item.id) === sessionId || item.ownParts?.includes(sessionId))
  if (room !== undefined) return { id: room.id, part: room.sessionId ?? room.id }
  if (roster?.agentOf?.[sessionId] !== undefined || roster?.agents?.some?.(agent => agent?.sessions?.includes?.(sessionId))) {
    return { id: sessionId, part: sessionId }
  }
  return undefined
}

/**
 * Keep only this page's in-memory attachment draft for `part` without touching shared
 * text storage (for example when another tab owns a newer live text draft).
 * @param {{ chatId: string, part: string, files: readonly { kind: string, file: File }[] }} draft
 */
export function keepDraftFiles({ chatId, part, files }) {
  if (files.length === 0) keptFiles.delete(chatId)
  else keptFiles.set(chatId, { part, files: [...files] })
}

/**
 * Whether any chat in this window currently holds unsent in-memory attachments
 * (files, images, or long pasted text folded into files) that a full reload would discard.
 * @returns {boolean}
 */
export function hasKeptDraftFiles() {
  for (const entry of keptFiles.values()) {
    if (Array.isArray(entry?.files) && entry.files.length > 0) return true
  }
  return false
}

/**
 * Update only the stored text draft for a chat while keeping any in-memory files
 * already held for that chat intact (e.g. a queued-message withdrawal that finishes
 * after the user switched to another chat).
 * @param {{ chatId: string, part: string, text: string }} draft
 * @param {Storage} [storage]
 */
export function keepDraftText({ chatId, part, text }, storage = globalThis.localStorage) {
  const entry = entryFor(storage, { sync: true })
  const texts = entry.texts
  const existingRetry = entry.pendingRetries.get(chatId)
  const pendingClear = pendingConditionalClears.get(chatId)
  const before = existingRetry ? existingRetry.value : (pendingClear ? undefined : texts[chatId])
  const existingQuotes = textEntry(before) ? normalizeDraftQuotes(before.quotes) : []
  let changed = false
  if (text === '' && existingQuotes.length === 0) {
    if (before !== undefined) {
      recordBaselineIfUnset(storage, entry, chatId)
      delete texts[chatId]
      changed = true
    }
  } else if (before?.part !== part || before?.text !== text) {
    recordBaselineIfUnset(storage, entry, chatId)
    texts[chatId] = existingQuotes.length > 0 ? { part, text, quotes: existingQuotes } : { part, text }
    changed = true
  } else if (existingRetry !== undefined) {
    recordBaselineIfUnset(storage, entry, chatId)
    texts[chatId] = existingRetry.value
    changed = true
  }
  if (changed) {
    markLocalEdit(entry, chatId)
    writeEntry(storage, entry)
  } else if (text === '' && existingQuotes.length === 0) {
    entry.pendingRetries.delete(chatId)
    entry.dirtyBaselines.delete(chatId)
    unpersistedTextDrafts.delete(chatId)
  }
}

/**
 * Keep the draft of a chat's current part. A send or a cleared box leaves nothing.
 * @param {{ chatId: string, part: string, text: string, files: readonly { kind: string, file: File }[], quotes?: readonly { id?: string, quote: string, note?: string }[] }} draft
 * @param {Storage} [storage]
 * @param {{ deferMs?: number }} [options]
 */
export function keepDraft({ chatId, part, text, files, quotes, pendingSend }, storage = globalThis.localStorage, { deferMs = 0 } = {}) {
  keepDraftFiles({ chatId, part, files })
  const entry = entryFor(storage)
  const texts = entry.texts
  const existingRetry = entry.pendingRetries.get(chatId)
  const pendingClear = pendingConditionalClears.get(chatId)
  let before = existingRetry ? existingRetry.value : (pendingClear ? undefined : texts[chatId])
  let prevQuotes = textEntry(before) ? normalizeDraftQuotes(before.quotes) : []
  let prevPending = textEntry(before) ? normalizePendingSend(before.pendingSend) : null
  // Callers that do not manage structured quote chips (e.g. plugin composer in another tab)
  // omit `quotes`; preserve any existing quotes rather than silently clearing them.
  let nextQuotes = quotes === undefined ? prevQuotes : normalizeDraftQuotes(quotes)
  let sameContent = textEntry(before) && before.text === text && draftQuotesEqual(prevQuotes, nextQuotes)
  let nextPending = pendingSend !== undefined
    ? normalizePendingSend(pendingSend)
    : (sameContent ? prevPending : null)
  const needsUpdate = (cand, candQuotes, candPending) => (
    text === '' && nextQuotes.length === 0
      ? cand !== undefined
      : (cand?.part !== part || cand?.text !== text || !draftQuotesEqual(candQuotes, nextQuotes) || !pendingSendEqual(candPending, nextPending))
  )
  // On cold load from a stale legacy manifest, verify the authoritative slot before
  // concluding the edit is a no-op so a newer slot value is never silently skipped.
  if (!needsUpdate(before, prevQuotes, prevPending) && existingRetry === undefined && !pendingClear && !entry.knownRev.has(chatId) && !entry.dirtyKeys.has(chatId) && textEntry(before)) {
    const slot = readDraftSlot(storage, chatId)
    if (slot !== null) {
      applySlotToTexts(entry, chatId, slot)
      before = slot.deleted ? undefined : slot.entry
      prevQuotes = textEntry(before) ? normalizeDraftQuotes(before.quotes) : []
      prevPending = textEntry(before) ? normalizePendingSend(before.pendingSend) : null
      nextQuotes = quotes === undefined ? prevQuotes : normalizeDraftQuotes(quotes)
      sameContent = textEntry(before) && before.text === text && draftQuotesEqual(prevQuotes, nextQuotes)
      nextPending = pendingSend !== undefined ? normalizePendingSend(pendingSend) : (sameContent ? prevPending : null)
    }
  }
  let changed = false
  if (text === '' && nextQuotes.length === 0) {
    if (before !== undefined) {
      recordBaselineIfUnset(storage, entry, chatId)
      delete texts[chatId]
      changed = true
    }
  } else if (needsUpdate(before, prevQuotes, prevPending)) {
    recordBaselineIfUnset(storage, entry, chatId)
    texts[chatId] = {
      part,
      text,
      ...(nextQuotes.length > 0 ? { quotes: nextQuotes } : {}),
      ...(nextPending ? { pendingSend: nextPending } : {}),
    }
    changed = true
  } else if (existingRetry !== undefined && deferMs <= 0) {
    recordBaselineIfUnset(storage, entry, chatId)
    texts[chatId] = existingRetry.value
    changed = true
  }
  const isEmpty = text === '' && nextQuotes.length === 0
  if (isEmpty) entry.pendingRetries.delete(chatId)
  if (!changed) {
    if (deferMs <= 0 && entry.dirtyKeys.size > 0) {
      const ok = writeEntry(storage, entry)
      syncUnpersisted(chatId, isEmpty || (!entry.failedKeys.has(chatId) && !entry.pendingRetries.has(chatId)))
      return ok
    }
    const ok = !entry.failedKeys.has(chatId) && Boolean(storage && typeof storage.setItem === 'function')
    syncUnpersisted(chatId, isEmpty || ok)
    return ok
  }
  markLocalEdit(entry, chatId)
  if (deferMs > 0 && typeof setTimeout === 'function' && typeof clearTimeout === 'function') {
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      entry.timer = 0
      if (entry.dirtyKeys.size > 0) writeEntry(storage, entry)
    }, deferMs)
    return true
  }
  return writeEntry(storage, entry)
}

/**
 * Drop the kept draft only when it belongs to `part`, leaving an earlier part's waiting
 * draft untouched. Cancels and flushes any pending debounced write for this storage so
 * a stale timer cannot re-persist the dropped draft.
 * @param {{ chatId: string, part: string }} where
 * @param {Storage} [storage]
 */
export function dropPartDraft({ chatId, part }, storage = globalThis.localStorage) {
  if (keptFiles.get(chatId)?.part === part) keptFiles.delete(chatId)
  unpersistedTextDrafts.delete(chatId)
  pendingConditionalClears.delete(chatId)
  syncStoredDraft(chatId, storage)
  const entry = entryFor(storage)
  entry.pendingRetries.delete(chatId)
  entry.dirtyBaselines.delete(chatId)
  entry.dirtyEditId.delete(chatId)
  if (entry.texts[chatId]?.part !== part) return
  delete entry.texts[chatId]
  entry.dirtyKeys.add(chatId)
  writeEntry(storage, entry, { skipDeleteCheck: true })
}

/**
 * Whether shared storage currently holds a live unsent draft for `part` (for example
 * written in another tab after this page cleared its own draft on send).
 * @param {{ chatId: string, part: string }} where
 * @param {Storage} [storage]
 * @returns {boolean}
 */
export function hasLivePartDraft({ chatId, part }, storage = globalThis.localStorage) {
  const entry = syncStoredDraft(chatId, storage, { observe: false })?.entry
  return textEntry(entry) && entry.part === part && (entry.text !== '' || normalizeDraftQuotes(entry.quotes).length > 0)
}

/**
 * Whether shared storage currently holds a live unsent draft for `part` whose text differs
 * from this page's current box text (written by another tab).
 * @param {{ chatId: string, part: string, text: string }} where
 * @param {Storage} [storage]
 * @returns {boolean}
 */
export function hasOtherTabPartDraft({ chatId, part, text }, storage = globalThis.localStorage) {
  const entry = syncStoredDraft(chatId, storage, { observe: false })?.entry
  return textEntry(entry) && entry.part === part && entry.text !== '' && entry.text !== text
}

const contentText = content => (Array.isArray(content)
  ? content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('')
  : '')

const isQuoteLine = line => line.startsWith('>')

// DSH's serializeDraftPrompt inserts `\n\n` and trims whitespace around quote blocks,
// whereas InputState.draft exposes the inline clipboard projection (`> quote\nhello` or
// `> quote hello`). Normalize quote boundaries without collapsing blank lines in plain text.
function normalizeQuoteText(text) {
  const normalized = text.replace(/\r\n?/gu, '\n').trim()
  if (!normalized.includes('>')) return normalized
  const lines = normalized.split('\n')
  const out = []
  let prevKind = null
  let pendingBlanks = []
  for (const line of lines) {
    if (line.trim() === '') {
      pendingBlanks.push(line)
      continue
    }
    const kind = isQuoteLine(line) ? 'quote' : 'text'
    if (prevKind !== null) {
      if (prevKind === 'quote' && kind === 'quote') {
        out.push('\n')
      } else if (prevKind === 'quote' || kind === 'quote') {
        if (prevKind === 'text') out[out.length - 1] = out[out.length - 1].trimEnd()
        out.push('\n\n')
      } else {
        for (const blank of pendingBlanks) out.push('\n', blank)
        out.push('\n')
      }
    }
    out.push(prevKind === 'quote' && kind === 'text' ? line.trimStart() : line)
    prevKind = kind
    pendingBlanks = []
  }
  return out.join('')
}

function quoteBoundarySegments(text) {
  const lines = text.replace(/\r\n?/gu, '\n').trim().split('\n')
  const segments = []
  let current = []
  let currentKind = null
  let pendingBlanks = []
  const flush = () => {
    if (current.length === 0) return
    segments.push({ kind: currentKind, text: current.join('\n') })
    current = []
  }
  for (const line of lines) {
    if (line.trim() === '') {
      pendingBlanks.push(line)
      continue
    }
    const kind = isQuoteLine(line) ? 'quote' : 'text'
    if (currentKind === null) {
      currentKind = kind
      current.push(line)
    } else if (kind !== currentKind || (kind === 'quote' && pendingBlanks.length > 0)) {
      flush()
      currentKind = kind
      current.push(line)
    } else {
      if (pendingBlanks.length > 0) current.push(...pendingBlanks)
      current.push(line)
    }
    pendingBlanks = []
  }
  flush()
  return segments
}

function matchesAdmittedText(draft, candidate) {
  if (typeof draft !== 'string' || typeof candidate !== 'string') return false
  const wanted = normalizeQuoteText(draft)
  if (wanted === '') return false
  const actual = normalizeQuoteText(candidate)
  if (actual === wanted) return true
  if (!actual.includes('>') || !draft.includes('>')) return false
  const segments = quoteBoundarySegments(candidate)
  if (segments.length < 2 || !segments.some(seg => seg.kind === 'quote')) return false
  const rawDraft = draft.replace(/\r\n?/gu, '\n').trim()
  let pos = 0
  for (let i = 0; i < segments.length; i += 1) {
    if (i > 0) {
      while (pos < rawDraft.length && /\s/u.test(rawDraft[pos])) pos += 1
    }
    const seg = segments[i].text
    if (!rawDraft.startsWith(seg, pos)) return false
    pos += seg.length
  }
  return pos === rawDraft.length
}

const nodeSeq = node => (typeof node?.data?.seq === 'number'
  ? node.data.seq
  : (typeof node?.anchorSeq === 'number' ? node.anchorSeq : 0))

function chatUserNodes(chat) {
  if (chat?.nodes === undefined) return []
  const out = []
  if (typeof chat.nodes.values === 'function') {
    for (const node of chat.nodes.values()) {
      if (node?.kind === 'user' || node?.kind === 'steering') out.push(node)
    }
    return out
  }
  if (Array.isArray(chat.order) && typeof chat.nodes.get === 'function') {
    for (const key of chat.order) {
      const node = chat.nodes.get(key)
      if (node?.kind === 'user' || node?.kind === 'steering') out.push(node)
    }
    return out
  }
  return out
}

/**
 * Highest durable event seq among user/steering nodes currently in a Chat snapshot.
 * @param {object | undefined} chat
 * @returns {number}
 */
export function maxUserSeqOf(chat) {
  if (chat?.nodes === undefined) return 0
  if (Array.isArray(chat.order) && typeof chat.nodes.get === 'function') {
    for (let i = chat.order.length - 1; i >= 0; i -= 1) {
      const node = chat.nodes.get(chat.order[i])
      if (node?.kind !== 'user' && node?.kind !== 'steering') continue
      const seq = nodeSeq(node)
      if (seq > 0) return seq
    }
    return 0
  }
  let max = 0
  for (const node of chatUserNodes(chat)) {
    const seq = nodeSeq(node)
    if (seq > max) max = seq
  }
  return max
}

/**
 * Snapshot the Session's already-admitted user messages at the start of a send attempt
 * so a later check only counts admissions that happened after this send began.
 * @param {{ chat?: object, maxUserSeq?: number, pendingSubmissions?: readonly object[], queue?: readonly object[], nextStep?: readonly object[] }} [state]
 */
export function captureAdmissionBaseline({ chat, maxUserSeq, pendingSubmissions, queue, nextStep } = {}) {
  const pendingIds = new Set()
  for (const item of pendingSubmissions ?? []) {
    if (typeof item?.requestId === 'string') pendingIds.add(item.requestId)
  }
  const queueIds = new Set()
  const queueTexts = []
  for (const list of [queue, nextStep]) {
    for (const item of list ?? []) {
      const id = typeof item?.id === 'string' ? item.id : undefined
      const rpcId = typeof item?.source?.rpcId === 'string' ? item.source.rpcId : undefined
      if (id !== undefined) queueIds.add(id)
      if (rpcId !== undefined) pendingIds.add(rpcId)
      if (item?.source?.kind === undefined || item.source.kind === 'user') {
        const text = contentText(item?.content)
        if (text !== '') queueTexts.push({ id, rpcId, text })
      }
    }
  }
  return {
    maxUserSeq: typeof maxUserSeq === 'number' ? maxUserSeq : maxUserSeqOf(chat),
    pendingIds,
    queueIds,
    queueTexts,
  }
}

/**
 * Whether Host admission is confirmed for a remembered send watch: an accepted
 * pendingSubmission echo, a new user queue or steering inbox item, or a durable
 * user/steering message after the send's baseline whose text matches what was sent
 * (normalized for DSH's serializeDraftPrompt trimming and quote boundaries).
 * Baseline queued/pending items are excluded across inbox-to-transcript drains via
 * durable messageId / source.rpcId identity, with a drained-count guard for any
 * synthetic transcript nodes lacking those IDs.
 * @param {{ text: string, baseline?: { maxUserSeq: number, pendingIds: Set<string>, queueIds: Set<string>, queueTexts?: readonly { id?: string, rpcId?: string, text: string }[] }, admitted?: boolean } | undefined} watch
 * @param {{ chat?: object, pendingSubmissions?: readonly object[], queue?: readonly object[], nextStep?: readonly object[] }} [state]
 * @returns {boolean}
 */
export function isSentAdmitted(watch, { chat, pendingSubmissions, queue, nextStep } = {}) {
  if (watch === undefined || watch.text === '') return false
  if (watch.admitted === true) return true
  if (watch.text.trim() === '') return false
  const baseline = watch.baseline
  for (const sub of pendingSubmissions ?? []) {
    if (typeof sub?.requestId === 'string' && baseline?.pendingIds?.has(sub.requestId)) continue
    if (matchesAdmittedText(watch.text, sub?.text)) return true
  }
  const liveQueueIds = new Set()
  for (const list of [queue, nextStep]) {
    for (const item of list ?? []) {
      if (typeof item?.id === 'string') liveQueueIds.add(item.id)
      if (typeof item?.id === 'string' && baseline?.queueIds?.has(item.id)) continue
      if (typeof item?.source?.rpcId === 'string' && baseline?.pendingIds?.has(item.source.rpcId)) continue
      if (item?.source?.kind !== undefined && item.source.kind !== 'user') continue
      if (matchesAdmittedText(watch.text, contentText(item?.content))) return true
    }
  }
  const minSeq = baseline?.maxUserSeq ?? 0
  const seenBaselineQueueIds = new Set()
  const seenBaselineRpcIds = new Set()
  let unidentifiedMatches = 0
  for (const node of chatUserNodes(chat)) {
    if (nodeSeq(node) <= minSeq) continue
    if (node?.data?.source?.kind !== undefined && node.data.source.kind !== 'user') continue
    const msgId = typeof node?.data?.messageId === 'string' ? node.data.messageId : undefined
    const rpcId = typeof node?.data?.source?.rpcId === 'string' ? node.data.source.rpcId : undefined
    if (msgId !== undefined && baseline?.queueIds?.has(msgId)) {
      seenBaselineQueueIds.add(msgId)
      continue
    }
    if (rpcId !== undefined && baseline?.pendingIds?.has(rpcId)) {
      seenBaselineRpcIds.add(rpcId)
      continue
    }
    if (!matchesAdmittedText(watch.text, contentText(node?.data?.content))) continue
    if (msgId !== undefined || rpcId !== undefined) return true
    unidentifiedMatches += 1
  }
  if (unidentifiedMatches > 0) {
    let drainedBaselineQueued = 0
    for (const item of baseline?.queueTexts ?? []) {
      if (item.id !== undefined && (liveQueueIds.has(item.id) || seenBaselineQueueIds.has(item.id))) continue
      if (item.rpcId !== undefined && seenBaselineRpcIds.has(item.rpcId)) continue
      if (matchesAdmittedText(watch.text, item.text)) drainedBaselineQueued += 1
    }
    if (unidentifiedMatches > drainedBaselineQueued) return true
  }
  return false
}

// The text of a message that was already sent is not a draft. The shell may close its
// composer before it commits the emptied draft and hand the sent text back on the next
// visit; this page remembers the send attempt with its pre-send admission baseline so
// that visit clears the box only once Host admission is confirmed (#1891). The note
// lives in this page's memory, never in browser storage: storage is shared by every
// tab, and a mark another tab left is not this page's to act on (#2003). It belongs
// to the Session that sent it, so another Session of the same chat neither reads it nor
// consumes it (#2003 review).
const sentTexts = new Map()
const MAX_SENT_DRAFTS = 256

const sentKey = (chatId, sessionId) => `${chatId}:${sessionId ?? ''}`

/**
 * Remember an in-flight message send for one Session of a chat, along with its
 * pre-send admission baseline.
 * @param {{ chatId: string, sessionId: string, text: string, baseline?: object }} sent
 */
export function keepSentDraft({ chatId, sessionId, text, baseline }) {
  const key = sentKey(chatId, sessionId)
  if (text === '') sentTexts.delete(key)
  else lruSet(sentTexts, key, { text, baseline, admitted: false }, MAX_SENT_DRAFTS)
}

/**
 * Inspect the pending send watch for this Session without consuming it.
 * @param {{ chatId: string, sessionId: string }} where
 */
export function peekSentDraft({ chatId, sessionId }) {
  return lruGet(sentTexts, sentKey(chatId, sessionId))
}

/**
 * Latch confirmed Host admission on an in-flight send watch for this Session.
 * @param {{ chatId: string, sessionId: string }} where
 */
export function markSentAdmitted({ chatId, sessionId }) {
  const entry = lruGet(sentTexts, sentKey(chatId, sessionId))
  if (entry !== undefined) entry.admitted = true
}

/**
 * Consume the remembered send watch for this Session.
 * @param {{ chatId: string, sessionId: string }} where
 */
export function takeSentDraft({ chatId, sessionId }) {
  const key = sentKey(chatId, sessionId)
  const entry = sentTexts.get(key)
  sentTexts.delete(key)
  return entry
}

/**
 * The composer is open and the send has settled: the shell can no longer hand the text
 * back, so the mark is no longer needed.
 * @param {{ chatId: string, sessionId: string }} where
 */
export function dropSentDraft({ chatId, sessionId }) {
  sentTexts.delete(sentKey(chatId, sessionId))
}

/**
 * What a chat's current part takes back when its composer opens: the files when it has
 * none attached, and the text when the draft was typed in an earlier part and the box
 * is empty (the shell keeps the text of the same part itself).
 * @param {{ chatId: string, part: string, text: string, attached: number }} where
 * @param {Storage} [storage]
 * @returns {{ text: string, files: readonly { kind: string, file: File }[], from: string | undefined }}
 */
export function takeDraft({ chatId, part, text, attached }, storage = globalThis.localStorage) {
  const kept = keptFiles.get(chatId)
  const files = attached === 0 && kept !== undefined ? kept.files : NO_FILES
  const entry = syncStoredDraft(chatId, storage, { observe: false })?.entry
  const carried = textEntry(entry) && entry.part !== part && text.trim() === '' ? entry.text : ''
  if (carried !== '') syncStoredDraft(chatId, storage, { observe: true })
  return { text: carried, files, from: files.length > 0 ? kept.part : (carried === '' ? undefined : entry.part) }
}

/**
 * Forget the drafts of chats that were deleted, so a deleted Bot's text does not stay
 * in browser storage. Only the chats named go: the storage is shared by every team this
 * browser has opened (another data location of the desktop app, another DSH), whose
 * chats this roster does not list.
 * @param {readonly string[]} gone
 * @param {Storage} [storage]
 */
export function pruneDrafts(gone, storage = globalThis.localStorage) {
  if (gone.length === 0) return
  for (const chatId of gone) {
    keptFiles.delete(chatId)
    unpersistedTextDrafts.delete(chatId)
    pendingConditionalClears.delete(chatId)
    const prefix = `${chatId}:`
    for (const key of sentTexts.keys()) if (key.startsWith(prefix)) sentTexts.delete(key)
  }
  const entry = entryFor(storage, { sync: true })
  for (const chatId of gone) {
    entry.pendingRetries.delete(chatId)
    entry.dirtyBaselines.delete(chatId)
    entry.dirtyEditId.delete(chatId)
  }
  const texts = entry.texts
  const listed = gone.filter(chatId => texts[chatId] !== undefined || readDraftSlot(storage, chatId) !== null)
  for (const chatId of gone) {
    if (!listed.includes(chatId)) purgeLockMeta(storage, chatId)
  }
  if (listed.length === 0) return
  for (const chatId of listed) {
    delete texts[chatId]
    entry.dirtyKeys.add(chatId)
  }
  writeEntry(storage, entry, { skipDeleteCheck: true, purgeSlots: true })
}

/** Test seam: start from an empty page. */
export function forgetKeptFiles() {
  keptFiles.clear()
  unpersistedTextDrafts.clear()
  pendingConditionalClears.clear()
  sentTexts.clear()
}
