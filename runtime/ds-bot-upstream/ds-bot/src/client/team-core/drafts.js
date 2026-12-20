// Shared draft attachment pool, failed-send recovery state, and removed-chat
// draft cleanup shared by both hosts.
import { pruneDrafts } from '../draft-keep.js'
import { registerReloadFlush, registerReloadGuard } from '../reload-action.js'
import { DELIVERY_PHASE } from '../rpc-error.js'
import { STORAGE } from '../storage.js'

// Failed sends held per chat when a send fails due to a transport outage, while the
// user is already typing, or after switching away to another chat. Keeps their preview
// URLs alive until retried, restored into the composer, confirmed on reconnect,
// dismissed, or the owning chat is deleted.
export const pendingFailedByChat = new Map()
export const heldFailedUrls = new Set()
export const inFlightUrls = new Set()
export const retryingFailedIds = new Set()
const retryingRequestIds = new Set()
const inFlightSendsByChat = new Map()
const confirmedSendsByChat = new Map()
const failedSendListeners = new Set()
const draftConfirmReconcilers = new Set()
const unpersistedFailedIds = new Set()
const pendingOpsByChat = new Map()
const knownDiskIdsByChat = new Map()
const storageSnapshotCache = new WeakMap()
let listeningFailedStorage = false
const MAX_CONFIRMED_PER_CHAT = 256
const FAILED_REC_PREFIX = `${STORAGE.failedSends}:rec:`
const FAILED_DEL_PREFIX = `${STORAGE.failedSends}:del:`
const FAILED_LAST_KEY = `${STORAGE.failedSends}:__last`
const recKey = id => `${FAILED_REC_PREFIX}${id}`
const delKey = id => `${FAILED_DEL_PREFIX}${id}`
const tryRemoveKey = (storage, key) => { try { storage?.removeItem?.(key) } catch { /* best-effort */ } }

export function createSendRequestId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID()
  const hex = (len) => {
    let out = ''
    for (let i = 0; i < len; i += 1) out += Math.floor(Math.random() * 16).toString(16)
    return out
  }
  const variant = ['8', '9', 'a', 'b'][Math.floor(Math.random() * 4)]
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${variant}${hex(3)}-${hex(12)}`
}

function nonEmptyId(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : ''
}

function extractItemRequestId(item) {
  return nonEmptyId(item?.requestId ?? item?.rpcId ?? item?.source?.rpcId)
}

function normalizeFailedQuotes(quotes) {
  if (!Array.isArray(quotes) || quotes.length === 0) return []
  const out = []
  for (const item of quotes) {
    const quote = typeof item?.quote === 'string' ? item.quote.trim() : ''
    if (quote === '') continue
    const note = typeof item?.note === 'string' ? item.note : ''
    out.push({ quote, note })
  }
  return out
}

function attachmentCountOf(entry) {
  if (Array.isArray(entry?.items) && entry.items.length > 0) return entry.items.length
  if (Number.isInteger(entry?.attachmentCount) && entry.attachmentCount > 0) return entry.attachmentCount
  if (Number.isInteger(entry?.missingAttachments) && entry.missingAttachments > 0) return entry.missingAttachments
  return 0
}

function serializeFailedEntry(entry) {
  if (!entry || typeof entry !== 'object') return null
  const id = typeof entry.id === 'string' && entry.id !== '' ? entry.id : ''
  const text = typeof entry.text === 'string' ? entry.text : ''
  const rawText = typeof entry.rawText === 'string' ? entry.rawText : text
  const quotes = normalizeFailedQuotes(entry.quotes)
  if (id === '' || (text.trim() === '' && rawText.trim() === '' && quotes.length === 0)) return null
  const requestId = nonEmptyId(entry.requestId ?? entry.request?.requestId)
  const phase = entry.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN
    ? DELIVERY_PHASE.DELIVERED_UNKNOWN
    : DELIVERY_PHASE.NOT_DELIVERED
  const attachmentCount = attachmentCountOf(entry)
  return {
    id,
    ...(requestId !== '' ? { requestId } : {}),
    text,
    rawText,
    ...(quotes.length > 0 ? { quotes } : {}),
    ...(typeof entry.mode === 'string' && entry.mode !== '' ? { mode: entry.mode } : {}),
    ...(typeof entry.error === 'string' ? { error: entry.error } : {}),
    ...(typeof entry.code === 'string' && entry.code !== '' ? { code: entry.code } : {}),
    phase,
    transport: entry.transport === true,
    ...(attachmentCount > 0 ? { attachmentCount } : {}),
    ...(Number.isFinite(entry.time) ? { time: entry.time } : {}),
  }
}

function hydrateFailedEntry(raw) {
  const clean = serializeFailedEntry(raw)
  if (!clean) return null
  const requestId = nonEmptyId(clean.requestId)
  const request = requestId !== ''
    ? {
        requestId,
        ...(clean.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN ? { phase: DELIVERY_PHASE.DELIVERED_UNKNOWN } : {}),
      }
    : undefined
  const missingAttachments = Number.isInteger(clean.attachmentCount) && clean.attachmentCount > 0
    ? clean.attachmentCount
    : 0
  return {
    ...clean,
    ...(request ? { request } : {}),
    ...(missingAttachments > 0 ? { missingAttachments } : {}),
    quotes: clean.quotes ?? [],
    items: [],
  }
}

function parseFailedMap(raw) {
  if (typeof raw !== 'string' || raw === '') return {}
  try {
    const value = JSON.parse(raw)
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

function readRawFailedSends(storage) {
  if (!storage || typeof storage.getItem !== 'function') return { ok: false, raw: null }
  try {
    return { ok: true, raw: storage.getItem(STORAGE.failedSends) ?? null }
  } catch {
    return { ok: false, raw: null }
  }
}

function readPerRecordEntry(storage, id) {
  if (!storage || typeof storage.getItem !== 'function' || !id) return { ok: false, record: null }
  try {
    const raw = storage.getItem(`${FAILED_REC_PREFIX}${id}`)
    if (raw === null || raw === undefined || raw === '') return { ok: true, record: null }
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || typeof parsed.chatKey !== 'string' || parsed.chatKey === '') {
      return { ok: true, record: null }
    }
    const clean = serializeFailedEntry(parsed.entry)
    if (!clean || clean.id !== id) return { ok: true, record: null }
    return { ok: true, record: { chatKey: parsed.chatKey, entry: clean } }
  } catch {
    return { ok: false, record: null }
  }
}

function isRecordDeleted(storage, id) {
  if (!storage || typeof storage.getItem !== 'function' || !id) return false
  try {
    return storage.getItem(`${FAILED_DEL_PREFIX}${id}`) !== null
  } catch {
    return false
  }
}

function readAllDiskRecords(storage) {
  const base = readRawFailedSends(storage)
  if (!base.ok) return { ok: false, raw: null, disk: {} }
  const parsed = parseFailedMap(base.raw)
  const disk = {}
  const byChatId = new Map()
  const tombstones = new Set()
  const recordKeys = []
  if (typeof storage.length === 'number' && typeof storage.key === 'function') {
    for (let i = 0; i < storage.length; i += 1) {
      let k = null
      try { k = storage.key(i) } catch { continue }
      if (typeof k !== 'string') continue
      if (k.startsWith(FAILED_DEL_PREFIX)) tombstones.add(k.slice(FAILED_DEL_PREFIX.length))
      else if (k.startsWith(FAILED_REC_PREFIX)) recordKeys.push(k.slice(FAILED_REC_PREFIX.length))
    }
  }
  const addEntry = (chatKey, rawItem) => {
    const clean = serializeFailedEntry(rawItem)
    if (!clean || !chatKey) return
    if (tombstones.has(clean.id) || isRecordDeleted(storage, clean.id)) return
    let map = byChatId.get(chatKey)
    if (!map) {
      map = new Map()
      byChatId.set(chatKey, map)
    }
    map.set(clean.id, clean)
  }
  for (const [chatKey, list] of Object.entries(parsed)) {
    if (!Array.isArray(list)) continue
    for (const item of list) addEntry(chatKey, item)
  }
  for (const id of recordKeys) {
    if (tombstones.has(id)) continue
    const rec = readPerRecordEntry(storage, id)
    if (rec.ok && rec.record) addEntry(rec.record.chatKey, rec.record.entry)
  }
  try {
    const lastId = storage.getItem(FAILED_LAST_KEY)
    if (typeof lastId === 'string' && lastId !== '' && !tombstones.has(lastId)) {
      const rec = readPerRecordEntry(storage, lastId)
      if (rec.ok && rec.record) addEntry(rec.record.chatKey, rec.record.entry)
    }
  } catch { /* breadcrumb optional */ }

  for (const [chatKey, map] of byChatId.entries()) {
    if (map.size > 0) disk[chatKey] = Array.from(map.values())
  }
  return { ok: true, raw: base.raw, disk }
}

function releaseRemovedEntryUrls(entry) {
  for (const item of entry?.items ?? []) {
    if (!item?.previewUrl) continue
    heldFailedUrls.delete(item.previewUrl)
    if (!inFlightUrls.has(item.previewUrl)) revokeUrl(item.previewUrl)
  }
}

function recordPendingOp(chatKey, entryId, op) {
  if (!chatKey || !entryId) return
  let ops = pendingOpsByChat.get(chatKey)
  if (!ops) {
    ops = new Map()
    pendingOpsByChat.set(chatKey, ops)
  }
  ops.set(entryId, op)
}

function watchFailedSendsStorage() {
  if (listeningFailedStorage || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  listeningFailedStorage = true
  window.addEventListener('storage', (event) => {
    if (event.key !== null
      && event.key !== STORAGE.failedSends
      && !event.key.startsWith(FAILED_REC_PREFIX)
      && !event.key.startsWith(FAILED_DEL_PREFIX)) return
    const local = globalThis.localStorage
    if (!local) return
    hydrateFailedSends(local, { notify: true })
  })
}

function mergeDiskSnapshotIntoMemory(disk, { notify = false } = {}) {
  const allChats = new Set([
    ...pendingFailedByChat.keys(),
    ...knownDiskIdsByChat.keys(),
    ...Object.keys(disk),
  ])
  const changedChats = []
  for (const chatKey of allChats) {
    const ops = pendingOpsByChat.get(chatKey)
    const prevKnown = knownDiskIdsByChat.get(chatKey) ?? new Set()
    const rawDiskList = Array.isArray(disk[chatKey]) ? disk[chatKey] : []
    const diskById = new Map()
    const nextKnown = new Set()
    for (const rawItem of rawDiskList) {
      const clean = serializeFailedEntry(rawItem)
      if (!clean) continue
      diskById.set(clean.id, clean)
      nextKnown.add(clean.id)
    }
    if (nextKnown.size > 0) knownDiskIdsByChat.set(chatKey, nextKnown)
    else knownDiskIdsByChat.delete(chatKey)

    const existing = pendingFailedByChat.get(chatKey) ?? []
    const next = []
    const keptIds = new Set()
    let chatChanged = false

    for (const localEntry of existing) {
      const id = localEntry?.id
      if (!id) continue
      const op = ops?.get(id)
      if (op?.kind === 'delete') {
        chatChanged = true
        continue
      }
      const diskItem = diskById.get(id)
      if (diskItem) {
        keptIds.add(id)
        if (Array.isArray(localEntry.items) && localEntry.items.length > 0) {
          // Local owner holds live File blobs; merge updated disk error/phase/requestId metadata.
          const mergedReqId = nonEmptyId(diskItem.requestId ?? localEntry.requestId)
          const mergedPhase = diskItem.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN || localEntry.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN
            ? DELIVERY_PHASE.DELIVERED_UNKNOWN
            : diskItem.phase
          const mergedRequest = localEntry.request
            ? {
                ...localEntry.request,
                ...(mergedReqId ? { requestId: mergedReqId } : {}),
                ...(mergedPhase === DELIVERY_PHASE.DELIVERED_UNKNOWN ? { phase: DELIVERY_PHASE.DELIVERED_UNKNOWN } : {}),
              }
            : (mergedReqId ? { requestId: mergedReqId, ...(mergedPhase === DELIVERY_PHASE.DELIVERED_UNKNOWN ? { phase: DELIVERY_PHASE.DELIVERED_UNKNOWN } : {}) } : undefined)
          const updated = {
            ...localEntry,
            ...(mergedReqId ? { requestId: mergedReqId } : {}),
            ...(mergedRequest ? { request: mergedRequest } : {}),
            error: diskItem.error ?? localEntry.error,
            code: diskItem.code,
            phase: mergedPhase,
            transport: diskItem.transport,
          }
          if (updated.error !== localEntry.error || updated.phase !== localEntry.phase || updated.requestId !== localEntry.requestId) {
            chatChanged = true
          }
          next.push(updated)
        } else {
          const hydrated = hydrateFailedEntry(diskItem)
          if (hydrated) {
            if (JSON.stringify(serializeFailedEntry(localEntry)) !== JSON.stringify(diskItem)) chatChanged = true
            next.push(hydrated)
          }
        }
      } else if (prevKnown.has(id) && op?.kind !== 'create') {
        // Previously persisted on disk, now absent from disk and not a brand-new uncommitted create:
        // deleted/reconciled by another window/tab. Drop any stale pending `update` too so it can
        // never resurrect the deleted row, and release any held URLs.
        chatChanged = true
        unpersistedFailedIds.delete(id)
        if (op?.kind === 'update') {
          ops.delete(id)
          if (ops.size === 0) pendingOpsByChat.delete(chatKey)
        }
        releaseRemovedEntryUrls(localEntry)
      } else {
        keptIds.add(id)
        next.push(localEntry)
      }
    }

    for (const [id, diskItem] of diskById.entries()) {
      if (keptIds.has(id)) continue
      if (ops?.get(id)?.kind === 'delete') continue
      const hydrated = hydrateFailedEntry(diskItem)
      if (hydrated) {
        keptIds.add(id)
        next.push(hydrated)
        chatChanged = true
      }
    }

    if (next.length > 0) pendingFailedByChat.set(chatKey, next)
    else if (pendingFailedByChat.has(chatKey)) pendingFailedByChat.delete(chatKey)
    if (chatChanged) changedChats.push(chatKey)
  }
  if (notify) {
    for (const chatKey of changedChats) notifyFailedSends(chatKey)
  }
}

export function hydrateFailedSends(storage = globalThis.localStorage, { notify = false } = {}) {
  if (!storage || typeof storage !== 'object' || typeof storage.getItem !== 'function') return
  if (storage === globalThis.localStorage) watchFailedSendsStorage()
  const { ok, raw, disk } = readAllDiskRecords(storage)
  if (!ok) return
  const fingerprint = JSON.stringify(disk)
  const cached = storageSnapshotCache.has(storage) ? storageSnapshotCache.get(storage) : undefined
  if (cached !== undefined && cached === `${raw ?? ''}\0${fingerprint}`) return
  storageSnapshotCache.set(storage, `${raw ?? ''}\0${fingerprint}`)
  mergeDiskSnapshotIntoMemory(disk, { notify })
}

function commitFailedSendOps(chatKeys = null, storage = globalThis.localStorage) {
  const targetKeys = chatKeys === null
    ? Array.from(pendingOpsByChat.keys())
    : Array.from(new Set(Array.isArray(chatKeys) ? chatKeys : [chatKeys])).filter(key => pendingOpsByChat.has(key))
  if (targetKeys.length === 0) return true

  const failCommit = (rollback) => {
    rollback?.()
    for (const key of targetKeys) {
      for (const [id, op] of pendingOpsByChat.get(key) ?? []) {
        if (op.kind === 'create') unpersistedFailedIds.add(id)
      }
    }
    return false
  }

  if (!storage || typeof storage !== 'object') return failCommit()

  const writtenIds = new Set()
  const deletedIds = new Set()

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const snap = readAllDiskRecords(storage)
    const verify = snap.ok ? readRawFailedSends(storage) : snap
    if (!verify.ok) return failCommit()
    if (verify.raw !== snap.raw) continue

    const disk = Object.fromEntries(Object.entries(snap.disk).map(([k, list]) => [k, list.slice()]))
    let diskChanged = false
    const recordDeletes = []
    const recordWrites = []
    const createdRecIds = []
    const droppedStaleUpdates = []

    for (const key of targetKeys) {
      const ops = pendingOpsByChat.get(key)
      if (!ops || ops.size === 0) continue
      const nextList = disk[key] ?? []
      for (const [id, op] of ops.entries()) {
        const at = nextList.findIndex(item => item.id === id)
        if (op.kind === 'delete') {
          deletedIds.add(id)
          recordDeletes.push(id)
          if (at >= 0) { nextList.splice(at, 1); diskChanged = true }
        } else if (op.entry && (op.kind === 'create' || op.kind === 'update')) {
          if (isRecordDeleted(storage, id)) {
            droppedStaleUpdates.push({ chatKey: key, id })
            continue
          }
          if (op.kind === 'update') {
            const perRec = readPerRecordEntry(storage, id)
            if (at < 0 && !(perRec.ok && perRec.record !== null)) {
              droppedStaleUpdates.push({ chatKey: key, id })
              continue
            }
          } else if (at < 0) {
            createdRecIds.push(id)
          }
          writtenIds.add(id)
          recordWrites.push({ chatKey: key, id, kind: op.kind, entry: op.entry })
          if (at >= 0) nextList[at] = op.entry
          else nextList.push(op.entry)
          diskChanged = true
        }
      }
      if (nextList.length > 0) disk[key] = nextList
      else if (Object.prototype.hasOwnProperty.call(disk, key)) { delete disk[key]; diskChanged = true }
    }

    const rollbackCreatedRecs = () => {
      for (const id of createdRecIds) tryRemoveKey(storage, recKey(id))
    }
    try {
      for (const id of recordDeletes) {
        let tombstoned = false
        try {
          if (typeof storage.setItem === 'function') {
            storage.setItem(delKey(id), '1')
            tombstoned = true
          }
        } catch { /* quota full; free record first then retry tombstone */ }
        storage.removeItem?.(recKey(id))
        if (!tombstoned && typeof storage.setItem === 'function') storage.setItem(delKey(id), '1')
      }
      if (recordWrites.length > 0 && typeof storage.setItem !== 'function') return failCommit()
      for (const rec of recordWrites) {
        if (isRecordDeleted(storage, rec.id)) {
          droppedStaleUpdates.push({ chatKey: rec.chatKey, id: rec.id })
          continue
        }
        storage.setItem(recKey(rec.id), JSON.stringify({ chatKey: rec.chatKey, entry: rec.entry }))
        if (rec.kind === 'update' && isRecordDeleted(storage, rec.id)) {
          tryRemoveKey(storage, recKey(rec.id))
          droppedStaleUpdates.push({ chatKey: rec.chatKey, id: rec.id })
          continue
        }
        try { storage.setItem(FAILED_LAST_KEY, rec.id) } catch { /* breadcrumb optional */ }
      }
    } catch {
      return failCommit(rollbackCreatedRecs)
    }

    for (const chatKey of Object.keys(disk)) {
      const kept = disk[chatKey].filter(item => !isRecordDeleted(storage, item.id))
      if (kept.length !== disk[chatKey].length) diskChanged = true
      if (kept.length > 0) disk[chatKey] = kept
      else delete disk[chatKey]
    }
    if (!diskChanged && recordDeletes.length > 0 && snap.raw !== null) {
      if (Object.keys(disk).length === 0 ? snap.raw !== '{}' : JSON.stringify(disk) !== snap.raw) {
        diskChanged = true
      }
    }

    let nextRaw = snap.raw
    if (diskChanged) {
      try {
        if (Object.keys(disk).length === 0) {
          if (typeof storage.removeItem === 'function') { storage.removeItem(STORAGE.failedSends); nextRaw = null }
          else if (typeof storage.setItem === 'function') { storage.setItem(STORAGE.failedSends, '{}'); nextRaw = '{}' }
          else return failCommit(rollbackCreatedRecs)
        } else {
          if (typeof storage.setItem !== 'function') return failCommit(rollbackCreatedRecs)
          nextRaw = JSON.stringify(disk)
          storage.setItem(STORAGE.failedSends, nextRaw)
        }
      } catch {
        return failCommit(rollbackCreatedRecs)
      }

      try {
        const lastAfter = storage.getItem(FAILED_LAST_KEY)
        if (typeof lastAfter === 'string' && lastAfter !== '' && !writtenIds.has(lastAfter) && !deletedIds.has(lastAfter) && !isRecordDeleted(storage, lastAfter)) {
          const rec = readPerRecordEntry(storage, lastAfter)
          if (rec.ok && rec.record && !(disk[rec.record.chatKey] ?? []).some(item => item.id === rec.record.entry.id)) {
            disk[rec.record.chatKey] = [...(disk[rec.record.chatKey] ?? []), rec.record.entry]
            nextRaw = JSON.stringify(disk)
            storage.setItem?.(STORAGE.failedSends, nextRaw)
          }
        }
      } catch { /* ignore breadcrumb read/merge errors */ }
    }

    for (const stale of droppedStaleUpdates) {
      const list = pendingFailedByChat.get(stale.chatKey) ?? []
      const kept = list.filter(item => item?.id !== stale.id)
      if (kept.length > 0) pendingFailedByChat.set(stale.chatKey, kept)
      else pendingFailedByChat.delete(stale.chatKey)
      const removed = list.find(item => item?.id === stale.id)
      if (removed) releaseRemovedEntryUrls(removed)
    }

    storageSnapshotCache.set(storage, `${nextRaw ?? ''}\0${JSON.stringify(disk)}`)
    for (const key of targetKeys) {
      for (const id of pendingOpsByChat.get(key)?.keys() ?? []) unpersistedFailedIds.delete(id)
      pendingOpsByChat.delete(key)
    }
    mergeDiskSnapshotIntoMemory(disk, { notify: false })
    return true
  }

  return failCommit()
}

export function persistFailedSends(chatKeys = null, storage = globalThis.localStorage) {
  return commitFailedSendOps(chatKeys, storage)
}

export function upsertFailedSend(chatKey, entry, { storage = globalThis.localStorage, create } = {}) {
  hydrateFailedSends(storage)
  if (!chatKey || !entry?.id) return true
  const current = pendingFailedByChat.get(chatKey) ?? []
  const at = current.findIndex(item => item?.id === entry.id)
  const next = at >= 0
    ? current.map((item, idx) => (idx === at ? entry : item))
    : [...current, entry]
  pendingFailedByChat.set(chatKey, next)
  const serialized = serializeFailedEntry(entry)
  if (!serialized) return true
  const existingOp = pendingOpsByChat.get(chatKey)?.get(entry.id)
  const isCreate = existingOp?.kind === 'create'
    ? true
    : (typeof create === 'boolean' ? create : !knownDiskIdsByChat.get(chatKey)?.has(entry.id))
  recordPendingOp(chatKey, entry.id, { kind: isCreate ? 'create' : 'update', entry: serialized })
  return commitFailedSendOps([chatKey], storage)
}

export function deleteFailedSend(chatKey, entryId, { storage = globalThis.localStorage } = {}) {
  hydrateFailedSends(storage)
  if (!chatKey || !entryId) return true
  const current = pendingFailedByChat.get(chatKey) ?? []
  const next = current.filter(item => item?.id !== entryId)
  if (next.length > 0) pendingFailedByChat.set(chatKey, next)
  else pendingFailedByChat.delete(chatKey)
  unpersistedFailedIds.delete(entryId)
  recordPendingOp(chatKey, entryId, { kind: 'delete' })
  return commitFailedSendOps([chatKey], storage)
}

export function retireFailedSendsByRequestId(chatKey, requestId, { storage = globalThis.localStorage } = {}) {
  const reqId = nonEmptyId(requestId)
  if (!chatKey || reqId === '') return false
  hydrateFailedSends(storage)
  const list = pendingFailedByChat.get(chatKey)
  if (!Array.isArray(list) || list.length === 0) return false
  const removed = []
  const next = []
  for (const entry of list) {
    if (nonEmptyId(entry?.requestId ?? entry?.request?.requestId) === reqId) removed.push(entry)
    else next.push(entry)
  }
  if (removed.length === 0) return false
  if (next.length > 0) pendingFailedByChat.set(chatKey, next)
  else pendingFailedByChat.delete(chatKey)
  for (const entry of removed) {
    if (entry?.id) {
      unpersistedFailedIds.delete(entry.id)
      recordPendingOp(chatKey, entry.id, { kind: 'delete' })
    }
    releaseRemovedEntryUrls(entry)
  }
  commitFailedSendOps([chatKey], storage)
  notifyFailedSends(chatKey)
  return true
}

export function getFailedSends(chatKey, storage = globalThis.localStorage) {
  hydrateFailedSends(storage)
  if (!chatKey) return []
  return (pendingFailedByChat.get(chatKey) ?? []).slice()
}

export function setFailedSendsForChat(chatKey, list, { storage = globalThis.localStorage } = {}) {
  hydrateFailedSends(storage)
  if (!chatKey) return true
  const prev = pendingFailedByChat.get(chatKey) ?? []
  const next = Array.isArray(list) ? list.slice() : []
  const prevById = new Map(prev.filter(item => item?.id).map(item => [item.id, item]))
  const nextById = new Map(next.filter(item => item?.id).map(item => [item.id, item]))

  for (const [id] of prevById) {
    if (!nextById.has(id)) {
      unpersistedFailedIds.delete(id)
      recordPendingOp(chatKey, id, { kind: 'delete' })
    }
  }
  for (const [id, entry] of nextById) {
    const serialized = serializeFailedEntry(entry)
    if (!serialized) continue
    const prevEntry = prevById.get(id)
    const prevSerialized = prevEntry ? serializeFailedEntry(prevEntry) : null
    if (!prevEntry || JSON.stringify(prevSerialized) !== JSON.stringify(serialized)) {
      const existingOp = pendingOpsByChat.get(chatKey)?.get(id)
      const isCreate = existingOp?.kind === 'create' || (!prevEntry && !knownDiskIdsByChat.get(chatKey)?.has(id))
      recordPendingOp(chatKey, id, { kind: isCreate ? 'create' : 'update', entry: serialized })
    }
  }
  if (next.length > 0) pendingFailedByChat.set(chatKey, next)
  else pendingFailedByChat.delete(chatKey)
  return commitFailedSendOps([chatKey], storage)
}

export function flushFailedSends(storage = globalThis.localStorage) {
  if (pendingOpsByChat.size === 0) return true
  return commitFailedSendOps(null, storage)
}

export function registerDraftConfirmReconciler(reconciler) {
  if (typeof reconciler !== 'function') return () => {}
  draftConfirmReconcilers.add(reconciler)
  return () => { draftConfirmReconcilers.delete(reconciler) }
}

export function subscribeFailedSends(listener) {
  if (typeof listener !== 'function') return () => {}
  failedSendListeners.add(listener)
  return () => { failedSendListeners.delete(listener) }
}

export function notifyFailedSends(chatKey = null) {
  for (const listener of Array.from(failedSendListeners)) {
    try { listener(chatKey) } catch { /* listener failure */ }
  }
}

export function isFailedSendRetrying(entryOrId) {
  if (typeof entryOrId === 'string') return retryingFailedIds.has(entryOrId)
  if (!entryOrId || typeof entryOrId !== 'object') return false
  if (entryOrId.id && retryingFailedIds.has(entryOrId.id)) return true
  const reqId = nonEmptyId(entryOrId.requestId)
  return reqId !== '' && retryingRequestIds.has(reqId)
}

export function beginFailedSendRetry(chatKey, entry) {
  if (!entry?.id || isFailedSendRetrying(entry)) return false
  retryingFailedIds.add(entry.id)
  const reqId = nonEmptyId(entry.requestId)
  if (reqId !== '') retryingRequestIds.add(reqId)
  notifyFailedSends(chatKey ?? null)
  return true
}

export function endFailedSendRetry(chatKey, entry) {
  if (!entry?.id) return
  let changed = retryingFailedIds.delete(entry.id)
  const reqId = nonEmptyId(entry.requestId)
  if (reqId !== '' && retryingRequestIds.delete(reqId)) changed = true
  if (changed) notifyFailedSends(chatKey ?? null)
}

export function recordConfirmedSend(chatKey, requestId) {
  const reqId = nonEmptyId(requestId)
  if (!chatKey || reqId === '') return
  let confirmed = confirmedSendsByChat.get(chatKey)
  if (!confirmed) {
    confirmed = new Set()
    confirmedSendsByChat.set(chatKey, confirmed)
  }
  if (confirmed.has(reqId)) confirmed.delete(reqId)
  confirmed.add(reqId)
  while (confirmed.size > MAX_CONFIRMED_PER_CHAT) {
    const oldest = confirmed.values().next().value
    if (oldest === undefined) break
    confirmed.delete(oldest)
  }
  const active = inFlightSendsByChat.get(chatKey)?.get(reqId)
  if (active) active.confirmed = true
}

export function isSendConfirmed(chatKey, requestId) {
  const reqId = nonEmptyId(requestId)
  if (!chatKey || reqId === '') return false
  if (confirmedSendsByChat.get(chatKey)?.has(reqId)) return true
  return inFlightSendsByChat.get(chatKey)?.get(reqId)?.confirmed === true
}

export function trackInFlightSend(chatKey, { requestId, text = '', items = [], time = Date.now(), failedEntryId = null } = {}) {
  const reqId = nonEmptyId(requestId)
  if (!chatKey || reqId === '') return
  let map = inFlightSendsByChat.get(chatKey)
  if (!map) {
    map = new Map()
    inFlightSendsByChat.set(chatKey, map)
  }
  map.set(reqId, {
    requestId: reqId,
    text: typeof text === 'string' ? text : '',
    items: Array.isArray(items) ? items : [],
    time: Number.isFinite(time) ? time : Date.now(),
    failedEntryId: failedEntryId ?? null,
    confirmed: isSendConfirmed(chatKey, reqId),
  })
}

export function finishInFlightSend(chatKey, requestId, { succeeded = false, confirmedRequestId = null, unconfirm = false } = {}) {
  const reqId = nonEmptyId(requestId)
  const altId = nonEmptyId(confirmedRequestId)
  if (!chatKey || reqId === '') return { confirmed: false }
  const map = inFlightSendsByChat.get(chatKey)
  const record = map?.get(reqId)
  if (map) {
    map.delete(reqId)
    if (map.size === 0) inFlightSendsByChat.delete(chatKey)
  }
  if (unconfirm) {
    const confirmedSet = confirmedSendsByChat.get(chatKey)
    if (confirmedSet) {
      confirmedSet.delete(reqId)
      if (altId !== '') confirmedSet.delete(altId)
      if (confirmedSet.size === 0) confirmedSendsByChat.delete(chatKey)
    }
    return { confirmed: false }
  }
  if (succeeded) {
    recordConfirmedSend(chatKey, reqId)
    return { confirmed: true }
  }
  const confirmed = Boolean(
    record?.confirmed === true
    || isSendConfirmed(chatKey, reqId)
    || (altId !== '' && isSendConfirmed(chatKey, altId)),
  )
  return { confirmed }
}

/**
 * Whether any chat's failed-send recovery bar currently holds unsent attachments
 * in memory that a full window reload would discard.
 * @returns {boolean}
 */
export function hasPendingFailedAttachments() {
  for (const list of pendingFailedByChat.values()) {
    for (const entry of list ?? []) {
      if (Array.isArray(entry?.items) && entry.items.length > 0) return true
    }
  }
  return false
}

/**
 * Whether any failed-send recovery entry could not be persisted to browser storage
 * and therefore only exists in memory.
 * @returns {boolean}
 */
export function hasUnpersistedFailedSends() {
  if (unpersistedFailedIds.size === 0) return false
  for (const list of pendingFailedByChat.values()) {
    for (const entry of list ?? []) {
      if (entry?.id && unpersistedFailedIds.has(entry.id)) return true
    }
  }
  return false
}

export function hasPendingFailedDeletes() {
  for (const ops of pendingOpsByChat.values()) {
    for (const op of ops.values()) {
      if (op?.kind === 'delete') return true
    }
  }
  return false
}

// Guard full window reloads whenever failed sends hold in-memory attachments, an
// unpersisted recovery copy, or an uncommitted delete/tombstone, and flush ONLY
// this window's uncommitted delta ops on reload.
registerReloadGuard(() => ({
  attachments: hasPendingFailedAttachments(),
  unpersistedText: hasUnpersistedFailedSends() || hasPendingFailedDeletes(),
}))
registerReloadFlush(() => { flushFailedSends() })

export function revokeUrl(url) {
  if (url && typeof URL?.revokeObjectURL === 'function') URL.revokeObjectURL(url)
}

export function trackFailedUrls(items, hold) {
  for (const item of items ?? []) {
    if (!item?.previewUrl) continue
    if (hold) heldFailedUrls.add(item.previewUrl)
    else heldFailedUrls.delete(item.previewUrl)
  }
}

export function trackInFlightUrls(items, hold) {
  for (const item of items ?? []) {
    if (!item?.previewUrl) continue
    if (hold) inFlightUrls.add(item.previewUrl)
    else inFlightUrls.delete(item.previewUrl)
  }
}

export function reconcileFailedSends(chatKey, freshUsers) {
  if (!chatKey || !Array.isArray(freshUsers) || freshUsers.length === 0) return false
  hydrateFailedSends()
  const list = pendingFailedByChat.get(chatKey)
  const next = Array.isArray(list) ? list.slice() : []
  const removed = []
  const confirmedIds = new Set()
  const recoveredIds = new Set()

  for (const item of freshUsers) {
    if (!item || typeof item !== 'object') continue
    // Only host-confirmed durable receipts with an exact requestId may confirm delivery or
    // clear failed-send recovery state:
    // - Live SSE frames, in-memory queue projections (`fromQueue`), and running-round ledger
    //   projections may arrive before disk flush (which can still fail with `bot/unavailable`),
    //   so they drive optimistic pending bubbles separately and never clear recovery entries.
    // - Legacy hosts that omit `requestId` cannot prove whether a matching message came from
    //   this failed send or another client/window, so keep the recovery entry visible rather
    //   than fuzzy-matching by text/time.
    if (item.fromQueue === true || item.durable !== true) continue

    const itemRequestId = extractItemRequestId(item)
    if (itemRequestId === '') continue

    const isRecovered = item.recovered === true
    confirmedIds.add(itemRequestId)
    if (isRecovered) recoveredIds.add(itemRequestId)
    recordConfirmedSend(chatKey, itemRequestId)
    const at = next.findIndex(entry => (
      (entry?.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN
        || (isRecovered && entry?.phase === DELIVERY_PHASE.NOT_DELIVERED))
      && nonEmptyId(entry.requestId) === itemRequestId
    ))
    if (at >= 0) removed.push(...next.splice(at, 1))
  }

  let reconciledDraft = false
  if (confirmedIds.size > 0) {
    for (const reconciler of Array.from(draftConfirmReconcilers)) {
      try {
        if (reconciler(chatKey, confirmedIds, { recoveredIds }) === true) reconciledDraft = true
      } catch { /* reconciler failure */ }
    }
  }

  if (removed.length === 0) return reconciledDraft
  if (next.length > 0) pendingFailedByChat.set(chatKey, next)
  else pendingFailedByChat.delete(chatKey)
  for (const entry of removed) {
    if (entry?.id) {
      unpersistedFailedIds.delete(entry.id)
      recordPendingOp(chatKey, entry.id, { kind: 'delete' })
    }
    releaseRemovedEntryUrls(entry)
  }
  commitFailedSendOps([chatKey])
  notifyFailedSends(chatKey)
  return true
}

export function pruneFailedSends(chatIds) {
  hydrateFailedSends()
  const removedKeys = []
  for (const chatId of chatIds ?? []) {
    inFlightSendsByChat.delete(chatId)
    confirmedSendsByChat.delete(chatId)
    const list = pendingFailedByChat.get(chatId)
    const knownIds = knownDiskIdsByChat.get(chatId)
    if (!list && (!knownIds || knownIds.size === 0)) continue
    pendingFailedByChat.delete(chatId)
    removedKeys.push(chatId)
    const deletedIds = new Set(knownIds ?? [])
    for (const entry of list ?? []) {
      if (entry?.id) {
        unpersistedFailedIds.delete(entry.id)
        retryingFailedIds.delete(entry.id)
        deletedIds.add(entry.id)
      }
      const reqId = nonEmptyId(entry?.requestId)
      if (reqId !== '') retryingRequestIds.delete(reqId)
      releaseRemovedEntryUrls(entry)
    }
    for (const id of deletedIds) recordPendingOp(chatId, id, { kind: 'delete' })
    notifyFailedSends(chatId)
  }
  if (removedKeys.length > 0) commitFailedSendOps(removedKeys)
}

export function clearFailedSends() {
  const knownIds = new Set()
  for (const list of pendingFailedByChat.values()) {
    for (const entry of list) {
      if (entry?.id) knownIds.add(entry.id)
      for (const item of entry.items ?? []) {
        if (item?.previewUrl) {
          heldFailedUrls.delete(item.previewUrl)
          revokeUrl(item.previewUrl)
        }
      }
    }
  }
  for (const set of knownDiskIdsByChat.values()) {
    for (const id of set) knownIds.add(id)
  }
  pendingFailedByChat.clear()
  pendingOpsByChat.clear()
  knownDiskIdsByChat.clear()
  unpersistedFailedIds.clear()
  heldFailedUrls.clear()
  inFlightUrls.clear()
  retryingFailedIds.clear()
  retryingRequestIds.clear()
  inFlightSendsByChat.clear()
  confirmedSendsByChat.clear()
  const storage = globalThis.localStorage
  if (storage && typeof storage === 'object') {
    try {
      if (typeof storage.removeItem === 'function') {
        storage.removeItem(STORAGE.failedSends)
        storage.removeItem(FAILED_LAST_KEY)
        for (const id of knownIds) {
          storage.removeItem(`${FAILED_REC_PREFIX}${id}`)
          storage.removeItem(`${FAILED_DEL_PREFIX}${id}`)
        }
        if (typeof storage.length === 'number' && typeof storage.key === 'function') {
          const toDelete = []
          for (let i = 0; i < storage.length; i += 1) {
            const k = storage.key(i)
            if (typeof k === 'string' && (k.startsWith(FAILED_REC_PREFIX) || k.startsWith(FAILED_DEL_PREFIX))) toDelete.push(k)
          }
          for (const k of toDelete) storage.removeItem(k)
        }
      }
    } catch { /* storage unavailable */ }
    storageSnapshotCache.set(storage, `\0{}`)
  }
  notifyFailedSends(null)
}

// Standalone in-memory draft file store matching DSH's conversation draft-file intake.
export function createDraftFiles() {
  const store = new Map()
  let seq = 0
  return {
    draftFiles: (ids) => {
      if (!Array.isArray(ids) || ids.length === 0) return []
      const out = []
      for (const id of ids) {
        const entry = store.get(id)
        if (entry) out.push({ kind: entry.kind, file: entry.file })
      }
      return out
    },
    restoreDraftFiles: (sessionId, files) => {
      if (!Array.isArray(files) || files.length === 0) return []
      const ids = []
      for (const item of files) {
        if (!item || typeof item !== 'object') continue
        const isWrapper = item.file && typeof item.file === 'object'
        const file = isWrapper ? item.file : item
        if (typeof file.name !== 'string' && typeof file.size !== 'number' && typeof file.type !== 'string') continue
        const mime = typeof file.type === 'string' ? file.type : ''
        const kind = isWrapper && typeof item.kind === 'string'
          ? item.kind
          : (mime.startsWith('image/') ? 'image' : 'file')
        const id = `draft-file-${++seq}`
        store.set(id, { sessionId: sessionId ?? null, kind, file })
        ids.push(id)
      }
      return ids
    },
    releaseDraftFiles: (ids) => {
      if (!Array.isArray(ids)) return
      for (const id of ids) store.delete(id)
    },
    pruneBySessions: (keep) => {
      for (const [fileId, entry] of store.entries()) {
        if (entry?.sessionId && !keep(entry.sessionId)) store.delete(fileId)
      }
    },
  }
}

// Prune kept text drafts, rescued question drafts, and failed sends for removed chats.
export function pruneRemovedChatDrafts(gone, questionDrafts, { storage = globalThis.localStorage } = {}) {
  if (!Array.isArray(gone) || gone.length === 0) return
  questionDrafts?.pruneChats(gone)
  pruneDrafts(gone, storage)
  pruneFailedSends(gone)
}
