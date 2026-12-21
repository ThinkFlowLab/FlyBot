// DM current-segment chat over `api/bot/session` (host/session-follow.js) and
// `ds-bot/src/client/session-log.js`: follows DSH frames directly, pages earlier
// messages via `session-page`, bridges earlier segments via `EarlierParts`, and renders
// user messages, settled card replies, Markdown replies, thinking, tool calls
// (via `tool.call.toolview` -> `WidgetCell` for `show_view` / `GenericToolCard`),
// compaction markers, Bot/schedule events, and failed turns (`FailureCell`).
import { createElement as h, Fragment, memo, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { BtwTurnTail } from '../../../ds-bot/src/client/btw.js'
import { AgentActivityRow, Bubbles, EarlierParts, NewDivider, PartLine, ThinkingRow, ToolCell, isBotTool, unseenSince } from '../../../ds-bot/src/client/cells.js'
import { primeEarlierPages } from '../../../ds-bot/src/client/earlier-cache.js'
import { MarkdownText, fileExtension, fileSizeText, writeClipboard } from '../../../ds-bot/src/client/dsh-primitives.js'
import { JsonBlock } from './json-block.js'
import { FOLD_HUGE, useFold } from '../../../ds-bot/src/client/fold.js'
import { CheckIcon, CopyIcon, FileIcon } from '../../../ds-bot/src/client/icons.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { LearningTurnTail } from '../../../ds-bot/src/client/learning-card.js'
import { BotMark } from '../../../ds-bot/src/client/mark.js'
import { noHover, noteScrollTop } from '../../../ds-bot/src/client/motion.js'
import { botReactionIdentity } from '../../../ds-bot/src/client/reaction-key.js'
import { ReplyGuide } from '../../../ds-bot/src/client/reading.js'
import { addPage, applyFrame, emptyLog, pageBefore, writingBlocks } from '../../../ds-bot/src/client/session-log.js'
import { messageAnchor, sessionEventMessageId } from '../../../ds-bot/src/client/message-jump.js'
import { deepEqual } from '../../../ds-bot/src/client/sources.js'
import { clockLabel, messageClock, normalizeFileLinks, toolName } from '../../../ds-bot/src/client/text.js'
import { layoutOf, thinkingShown } from '../../../ds-bot/src/client/themes.js'
import { ViaTag, contentParts, mentionableBots } from '../../../ds-bot/src/client/user-message.js'
import { AnsweredReply } from '../../../ds-bot/src/client/widget-cell.js'
import { openSessionFollow } from './api.js'
import { claimPrefetchedSessionFollow } from './boot-prefetch.js'
import { ComputerToolView, isComputerToolName } from './browser-computer-tool-views.js'
import { ClassicFeedbackActions, ClassicFeedbackDialog, useSessionFeedback } from './classic-feedback.js'
import { AssistantImages, UserImageThumb } from './delivered-image.js'
import { resolveSubagentCatalog } from './subagent-job-tool-views.js'
import { getAppLocale } from './locale.js'
import { MarkdownImageSession } from './markdown-image.js'
import { CompactionRow, ContextInjectionRow, DeliverablesRow, ModelRetryRow, SessionChangesRow, SessionEventGroupRow, SessionEventRow, TurnErrorRow, TurnProcessBar, TurnStatusRow, TurnTriggerRow } from './session-rare-rows.js'
import { buildSessionRowParts, compactSessionRows, extractTurnFacts, groupClassicTurnRows, resolvePendingInboxUsers } from './session-transcript.js'
import { CHAT_NODE_SLOT, SlotErrorBoundary, SlotOutlet, slots as defaultSlots, useSlotEntries } from './slots.js'
import { UserMessageText, copyableUserText } from './user-text.js'

const NO_LOCALE = () => {}

// Subscribe to the active interface language so memoized transcript rows receive `lang`
// and re-render on a language switch without pulling React into pure `./locale.js`.
function useUiLanguage() {
  const subscribe = useCallback((notify) => {
    const service = getAppLocale()
    return typeof service?.subscribe === 'function' ? service.subscribe(notify) : NO_LOCALE
  }, [])
  const snapshot = useCallback(() => {
    const svc = getAppLocale()
    const active = svc?.getLocale?.().active ?? 'en'
    const revision = svc?.getSnapshot?.().revision ?? 0
    return `${active}:${revision}`
  }, [])
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}
import { buildImageUrl, computeImageCacheBudgetBytes, createImageCache, decodeBase64ToBytes, previewImageCache } from './image-cache.js'
import { GenericToolCard, ToolCallCard } from './tool-card.js'

export { TurnProcessBar, computeImageCacheBudgetBytes, createImageCache, decodeBase64ToBytes }

const PAGE_SIZE = 40
const MAX_SESSION_LOG_CACHE = 6
const MAX_CACHED_SESSION_EVENTS = 250
const MAX_SESSION_LOG_CACHE_BYTES = 16 * 1024 * 1024
const SEPARATOR_GAP_MS = 30 * 60 * 1000
const EMPTY_OBJ = {}
const EMPTY_WORK = { bots: {}, approvals: [] }
const NO_OBJECT_HOOK = selector => selector(EMPTY_OBJ)
const NO_WORK_HOOK = selector => selector(EMPTY_WORK)
const NO_HELD_CARDS_HOOK = () => undefined

function estimateValueBytes(value, depth = 0) {
  if (value === null || value === undefined) return 8
  const type = typeof value
  if (type === 'string') return value.length * 2 + 16
  if (type === 'number' || type === 'boolean') return 8
  if (depth >= 4 || type !== 'object') return 32
  let total = 32
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) total += estimateValueBytes(value[i], depth + 1)
    return total
  }
  for (const key in value) {
    if (Object.hasOwn(value, key)) total += key.length * 2 + estimateValueBytes(value[key], depth + 1)
  }
  return total
}

function estimateSessionLogBytes(log) {
  const events = log?.events
  if (!Array.isArray(events)) return 1024
  let total = 1024
  for (let i = 0; i < events.length; i += 1) total += estimateValueBytes(events[i], 0)
  return total
}

// Scoped per `feed` instance so different sessions/tests never share cached logs,
// while switching Bots or visiting Settings and returning paints instantaneously.
const feedSessionLogCaches = new WeakMap()

function getSessionLogCache(feed, fallbackRef) {
  if (feed && typeof feed === 'object') {
    let cache = feedSessionLogCaches.get(feed)
    if (!cache) {
      cache = new Map()
      feedSessionLogCaches.set(feed, cache)
    }
    return cache
  }
  if (!fallbackRef || !(fallbackRef.current instanceof Map)) {
    const map = new Map()
    if (fallbackRef) fallbackRef.current = map
    return map
  }
  return fallbackRef.current
}

function readCachedSessionLog(cache, key) {
  if (!cache || !key || !cache.has(key)) return null
  const entry = cache.get(key)
  cache.delete(key)
  cache.set(key, entry)
  return entry
}

function writeCachedSessionLog(cache, key, entry) {
  if (!cache || !key || !entry?.log?.header) return
  if (entry.log.events.length > MAX_CACHED_SESSION_EVENTS) {
    cache.delete(key)
    return
  }
  const bytes = estimateSessionLogBytes(entry.log)
  if (bytes > MAX_SESSION_LOG_CACHE_BYTES) {
    cache.delete(key)
    return
  }
  if (cache.has(key)) cache.delete(key)
  cache.set(key, { ...entry, _bytes: bytes })
  let totalBytes = 0
  for (const item of cache.values()) totalBytes += item._bytes ?? 0
  while (cache.size > MAX_SESSION_LOG_CACHE || (cache.size > 1 && totalBytes > MAX_SESSION_LOG_CACHE_BYTES)) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    totalBytes -= cache.get(oldest)?._bytes ?? 0
    cache.delete(oldest)
  }
}

function snapshotMatchesCachedLog(cached, frame) {
  if (!cached?.header?.id || !deepEqual(cached.header, frame?.header)) return false
  if (cached.cursor !== frame.cursor) return false
  if (cached.writing !== null || frame.assistantStream?.activeAttempt !== undefined) return false
  if ((cached.streamRevision ?? null) !== (frame.assistantStream?.revision ?? null)) return false
  if (!deepEqual(cached.projections ?? null, frame.projections ?? null)) return false
  const records = Array.isArray(frame.records) ? frame.records : []
  if (records.length === 0) return cached.events.length === 0
  if (cached.events.length < records.length) return false
  const tailStart = cached.events.length - records.length
  if (cached.events[tailStart]?.seq !== records[0]?.event?.seq) return false
  if (cached.events[cached.events.length - 1]?.seq !== records[records.length - 1]?.event?.seq) return false
  if (tailStart === 0 && cached.hasMore !== Boolean(frame.hasMore)) return false
  return true
}

const imageCache = previewImageCache
const imageInflight = new Map()

export function loadAttachmentImage(sessionId, attachmentId, { parent, mode, ancestors, preview = true, fresh = false } = {}) {
  const ancKey = Array.isArray(ancestors) && ancestors.length > 0 ? ancestors.map(a => a.sessionId).join('>') : ''
  const key = `${sessionId}:${parent ?? ''}:${mode ?? ''}:${ancKey}:${attachmentId}:${preview ? 'p' : 'f'}`
  if (preview && !fresh && imageCache.has(key)) {
    return Promise.resolve(imageCache.get(key))
  }
  const existing = preview && !fresh ? imageInflight.get(key) : null
  if (existing) return existing
  const params = {
    sessionId,
    attachmentId,
    preview,
    ...(parent ? { parent } : {}),
    ...(mode ? { mode } : {}),
    ...(Array.isArray(ancestors) && ancestors.length > 0 ? { ancestors } : {}),
  }
  const promise = Promise.resolve(call('image', params))
    .then((res) => {
      if (!res?.mime || !res?.data) return null
      // Full-size images (`preview: false`) use a dedicated blob URL owned and revoked by
      // `ImageLightbox` on close/unmount; compact previews stay in the byte-budgeted LRU cache.
      const built = buildImageUrl(res.mime, res.data, { blob: !preview })
      if (!preview) return built.url
      if (imageInflight.get(key) !== promise) return imageCache.peek(key) ?? built.url
      return imageCache.set(key, built)
    })
    .catch(() => null)
    .finally(() => { if (preview && imageInflight.get(key) === promise) imageInflight.delete(key) })
  if (preview) imageInflight.set(key, promise)
  return promise
}

function userMessageSummary(data) {
  const { text, attachments } = contentParts(data?.content)
  let images = 0
  let files = 0
  const imageList = []
  const fileList = []
  for (const block of attachments) {
    if (block?.type === 'image') {
      images += 1
      imageList.push({
        name: typeof block.attachment?.name === 'string' ? block.attachment.name : '',
        mediaType: block.attachment?.mediaType ?? block.attachment?.mime ?? block.attachment?.mimeType ?? '',
        bytes: Number.isFinite(block.attachment?.bytes) ? block.attachment.bytes : null,
      })
    } else if (block?.type === 'file') {
      files += 1
      fileList.push({
        name: typeof block.attachment?.name === 'string' ? block.attachment.name : '',
        mediaType: block.attachment?.mediaType ?? block.attachment?.mime ?? block.attachment?.mimeType ?? '',
        bytes: Number.isFinite(block.attachment?.bytes) ? block.attachment.bytes : null,
      })
    }
  }
  const requestId = typeof data?.source?.rpcId === 'string' && data.source.rpcId.trim() !== ''
    ? data.source.rpcId.trim()
    : undefined
  return {
    text,
    images,
    files,
    imageList,
    fileList,
    ...(data?.id !== undefined ? { id: data.id } : {}),
    ...(requestId ? { requestId } : {}),
  }
}

function userSummaryOf(event, sessionId) {
  return {
    ...userMessageSummary(event?.data),
    ...(typeof sessionId === 'string' && sessionId !== '' ? { sessionId } : {}),
    ...(Number.isSafeInteger(event?.seq) ? { seq: event.seq } : {}),
    ...(event?.durable === true ? { durable: true } : {}),
  }
}

function collectUserEvents(events) {
  const out = []
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type === 'user/message' && event.data?.source?.kind === 'user') out.push(event)
  }
  return out
}

function stepStartTimeOf(events, turn, step) {
  if (!Array.isArray(events) || !Number.isInteger(turn)) return undefined
  let hasEarlierAssistant = false
  let turnStart
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (
      event?.type === 'step/start'
      && event.data?.turn === turn
      && event.data?.step === step
      && Number.isFinite(event.time)
      && event.time > 0
    ) {
      return event.time
    }
    if (event?.type === 'assistant/message' && event.data?.turn === turn && event.data?.step !== step) {
      hasEarlierAssistant = true
    }
    if (event?.type === 'turn/start' && event.data?.turn === turn) {
      if (Number.isFinite(event.time) && event.time > 0) turnStart = event.time
      break
    }
  }
  return !hasEarlierAssistant ? turnStart : undefined
}

// Recover reasoning start time from server timestamps (live chunks, activeAttempt's
// compact stream on reconnect, or the step/turn start event), falling back to `now`
// only when no server timestamp exists.
export function reasoningStartFrom(log, existing, now) {
  const writing = log.writing
  if (!writing) return Object.keys(existing).length === 0 ? existing : {}
  const attemptId = writing.attemptId ?? 'live'
  let serverStart = Number.isFinite(writing.reasoningStartedAt) && writing.reasoningStartedAt > 0
    ? writing.reasoningStartedAt
    : undefined
  if (serverStart === undefined) {
    for (const record of Array.isArray(writing.base) ? writing.base : []) {
      if (record?.type === 'reasoning-chunks' && Number.isFinite(record.time0) && record.time0 > 0) {
        serverStart = record.time0
        break
      }
      if (
        record?.type === 'chunk'
        && Number.isFinite(record.time)
        && record.time > 0
        && (
          (record.chunk?.type === 'block-start' && record.chunk?.blockType === 'reasoning')
          || record.chunk?.type === 'reasoning-delta'
        )
      ) {
        serverStart = record.time
        break
      }
    }
  }
  if (serverStart !== undefined) {
    return existing[attemptId] === serverStart ? existing : { ...existing, [attemptId]: serverStart }
  }
  if (attemptId in existing) return existing
  const blocks = writingBlocks(log)
  if (blocks.some(block => block?.type === 'reasoning' && typeof block.text === 'string' && block.text.trim() !== '')) {
    const stepStart = stepStartTimeOf(log.events, writing.turn, writing.step)
    return { ...existing, [attemptId]: stepStart ?? now }
  }
  return existing
}

/**
 * Follows one Bot's current Session via `api/bot/session` and pages older records
 * via `session-page`, keeping `SessionLog` in sync across reconnects and read-only updates.
 */
const ROLLOVER_PRELOAD_TIMEOUT_MS = 1500
const fnOr = (fn, fallback) => (typeof fn === 'function' ? fn : fallback)
const sameFollowState = (a, b) => a.log === b.log
  && a.displaySessionId === b.displaySessionId
  && a.thinkingAt === b.thinkingAt
  && a.loading === b.loading
  && a.paging === b.paging
  && a.failed === b.failed
  && a.pageFailed === b.pageFailed
  && a.terminalError === b.terminalError
  && a.historyReloaded === b.historyReloaded
  && a.quietSeq === b.quietSeq
  && a.reloadEpoch === b.reloadEpoch
const makeFollowState = (sessionId, cached, enabled) => ({
  log: cached ? cached.log : emptyLog(),
  displaySessionId: sessionId,
  thinkingAt: cached ? cached.thinkingAt : {},
  loading: cached ? false : enabled,
  paging: false,
  failed: false,
  pageFailed: false,
  terminalError: null,
  historyReloaded: false,
  quietSeq: cached ? cached.quietSeq : -1,
  reloadEpoch: 0,
})

export function useSessionFollow({ sessionId, parent, mode, enabled, feed, readOnly, readOnlyUpdatedAt, onUserMessage, onPendingInboxIdsChange, onClassicStats, keep, openFollow = openSessionFollow, ownerKey = null, preloadEarlier = null }) {
  const localCacheRef = useRef(null)
  const cacheKey = enabled && sessionId ? `${sessionId}\0${parent ?? ''}\0${mode ?? ''}` : ''
  const [state, setState] = useState(() => makeFollowState(
    sessionId,
    cacheKey ? readCachedSessionLog(getSessionLogCache(feed, localCacheRef), cacheKey) : null,
    enabled,
  ))
  const logRef = useRef(state.log)
  const thinkingAtRef = useRef(state.thinkingAt)
  const quietSeqRef = useRef(state.quietSeq)
  const followRef = useRef(null)
  const flushFramesRef = useRef(null)
  const reopenFollowRef = useRef(null)
  const genRef = useRef(0)
  const gapGenRef = useRef(0)
  const pagingRef = useRef(false)
  const openedRef = useRef(false)
  const resyncRef = useRef(false)
  const seenUserSeqsRef = useRef(new Set())
  const seenDurableUserSeqsRef = useRef(new Set())
  const seenInboxKeysRef = useRef(new Set())
  const pendingIdsSigRef = useRef('')
  const readOnlyUpdatedAtRef = useRef(readOnlyUpdatedAt)
  const prevTargetRef = useRef({ ownerKey, sessionId })
  const holdingRolloverRef = useRef(false)
  const onUserRef = useRef(onUserMessage)
  onUserRef.current = onUserMessage
  const onPendingIdsRef = useRef(onPendingInboxIdsChange)
  onPendingIdsRef.current = onPendingInboxIdsChange
  const openFollowRef = useRef(openFollow)
  openFollowRef.current = openFollow
  const feedRef = useRef(feed)
  feedRef.current = feed
  const preloadEarlierRef = useRef(preloadEarlier)
  preloadEarlierRef.current = preloadEarlier

  useEffect(() => {
    const myGen = ++genRef.current
    gapGenRef.current += 1
    pagingRef.current = false
    openedRef.current = false
    resyncRef.current = false
    readOnlyUpdatedAtRef.current = readOnlyUpdatedAt
    const cache = getSessionLogCache(feedRef.current, localCacheRef)
    const key = enabled && sessionId ? `${sessionId}\0${parent ?? ''}\0${mode ?? ''}` : ''
    const cached = key ? readCachedSessionLog(cache, key) : null
    const prevTarget = prevTargetRef.current
    const sameOwnerRollover = Boolean(
      enabled
      && sessionId
      && ownerKey
      && prevTarget.ownerKey === ownerKey
      && prevTarget.sessionId
      && prevTarget.sessionId !== sessionId
      && !cached,
    )
    prevTargetRef.current = { ownerKey, sessionId }
    holdingRolloverRef.current = sameOwnerRollover
    const initialLog = cached ? cached.log : emptyLog()
    const initialThinkingAt = cached ? cached.thinkingAt : {}
    const initialQuietSeq = cached ? cached.quietSeq : -1
    seenUserSeqsRef.current = new Set()
    seenDurableUserSeqsRef.current = new Set()
    seenInboxKeysRef.current = new Set()
    logRef.current = initialLog
    thinkingAtRef.current = initialThinkingAt
    quietSeqRef.current = initialQuietSeq
    flushFramesRef.current = null
    reopenFollowRef.current = null
    let rolloverPreloadDone = !sameOwnerRollover
    let rolloverPreloadPromise = null
    let rolloverTimer = null
    const clearRolloverTimer = () => {
      if (rolloverTimer !== null) {
        clearTimeout(rolloverTimer)
        rolloverTimer = null
      }
    }
    if (sameOwnerRollover && typeof preloadEarlierRef.current === 'function') {
      const preload = preloadEarlierRef.current
      const preloadPages = async () => {
        const entries = []
        let cursor
        let itemCount = 0
        for (let i = 0; i < 3; i += 1) {
          if (genRef.current !== myGen) return
          const page = await Promise.resolve(preload(sessionId, cursor, true))
          if (genRef.current !== myGen || !page) break
          entries.push({ page, cursorUsed: cursor })
          itemCount += Array.isArray(page.items) ? page.items.length : 0
          cursor = page.cursor
          if (!cursor || itemCount >= 12) break
        }
        if (genRef.current === myGen && entries.length > 0) primeEarlierPages(sessionId, entries)
      }
      rolloverPreloadPromise = Promise.race([
        preloadPages().catch(() => {}),
        new Promise((resolve) => { rolloverTimer = setTimeout(resolve, ROLLOVER_PRELOAD_TIMEOUT_MS) }),
      ]).finally(() => {
        clearRolloverTimer()
        rolloverPreloadDone = true
      })
    } else {
      rolloverPreloadDone = true
    }
    if (!sameOwnerRollover) {
      const nextState = makeFollowState(sessionId, cached, enabled)
      nextState.log = initialLog
      nextState.thinkingAt = initialThinkingAt
      nextState.quietSeq = initialQuietSeq
      setState(current => (sameFollowState(current, nextState) ? current : nextState))
    }
    const syncPendingIds = (entries) => {
      let sig = ''
      if (entries.length > 0) {
        const ids = []
        for (const { message } of entries) {
          if (typeof message?.id === 'string' && message.id !== '') ids.push(message.id)
          if (typeof message?.source?.rpcId === 'string' && message.source.rpcId !== '') ids.push(message.source.rpcId)
        }
        sig = ids.join('\0')
      }
      if (sig === pendingIdsSigRef.current) return
      pendingIdsSigRef.current = sig
      onPendingIdsRef.current?.(sig === '' ? null : new Set(sig.split('\0')))
    }

    if (!enabled || !sessionId) {
      syncPendingIds([])
      return undefined
    }
    syncPendingIds(cached ? resolvePendingInboxUsers(cached.log) : [])

    const notifyUserEvents = (events, isInitial, eventSessionId) => {
      const sid = eventSessionId ?? logRef.current?.header?.id ?? sessionId
      for (const userEv of collectUserEvents(events)) {
        const alreadySeen = seenUserSeqsRef.current.has(userEv.seq)
        const newlyDurable = userEv.durable === true && !seenDurableUserSeqsRef.current.has(userEv.seq)
        if (alreadySeen && !newlyDurable) continue
        seenUserSeqsRef.current.add(userEv.seq)
        if (userEv.durable === true) seenDurableUserSeqsRef.current.add(userEv.seq)
        const summary = userSummaryOf(userEv, sid)
        onUserRef.current?.(
          summary.text,
          userEv.time,
          isInitial,
          alreadySeen
            ? { ...summary, committed: true, pendingAlreadyCleared: true }
            : { ...summary, committed: true },
        )
      }
    }

    const notifyPendingInbox = (nextLog, isInitial) => {
      const entries = resolvePendingInboxUsers(nextLog)
      syncPendingIds(entries)
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]
        const summary = userMessageSummary(entry.message)
        const key = entry.message?.id ? `id:${entry.message.id}`
          : (summary.requestId ? `rpc:${summary.requestId}` : `anon:${entry.origin}:${i}:${entry.time ?? ''}:${summary.text}`)
        if (seenInboxKeysRef.current.has(key)) continue
        seenInboxKeysRef.current.add(key)
        const time = isInitial && !summary.requestId && !Number.isFinite(entry.time) ? 0 : entry.time
        onUserRef.current?.(summary.text, time, isInitial, summary)
      }
    }

    const fillGap = async (myGapGen, prevLastSeq, openingFirstSeq, snapshotCursor, snapshotHasMore) => {
      const isCurrent = () => genRef.current === myGen && gapGenRef.current === myGapGen
      const fallbackToOpening = () => {
        if (!isCurrent()) return
        flushFramesRef.current?.()
        const cur = logRef.current
        const kept = cur.events.filter(ev => ev.seq >= openingFirstSeq)
        const replaced = { ...cur, events: kept, hasMore: snapshotHasMore, revision: cur.revision + 1 }
        logRef.current = replaced
        notifyPendingInbox(replaced, false)
        setState(current => ({
          ...current,
          log: replaced,
          historyReloaded: true,
          pageFailed: false,
          reloadEpoch: current.reloadEpoch + 1,
          quietSeq: Number.isFinite(replaced.cursor) ? Math.max(0, replaced.cursor) : current.quietSeq,
        }))
      }
      const pages = []
      let beforeSeq = openingFirstSeq
      let bridged = false
      try {
        for (;;) {
          const page = await call('session-page', {
            sessionId,
            ...(parent ? { parent } : {}),
            ...(mode ? { mode } : {}),
            beforeSeq,
            throughSeq: snapshotCursor,
            maxMessages: PAGE_SIZE,
          })
          if (!isCurrent()) return
          const events = (page?.records ?? []).map(record => record.event).filter(ev => Number.isSafeInteger(ev?.seq))
          if (events.length === 0) break
          pages.unshift(events)
          const oldest = events[0].seq
          if (oldest >= beforeSeq) break
          if (oldest <= prevLastSeq + 1) {
            bridged = true
            break
          }
          if (!page?.hasMore) break
          beforeSeq = oldest
        }
      } catch {
        // Never leave a permanent silent hole in the middle of the transcript when gap paging fails.
        fallbackToOpening()
        return
      }
      if (!isCurrent()) return
      if (bridged) {
        flushFramesRef.current?.()
        const cur = logRef.current
        const gapEvents = pages.flat().filter(ev => ev.seq > prevLastSeq && ev.seq < openingFirstSeq)
        notifyUserEvents(gapEvents, false, cur.header?.id ?? sessionId)
        const head = cur.events.filter(ev => ev.seq <= prevLastSeq)
        const tail = cur.events.filter(ev => ev.seq >= openingFirstSeq)
        const spliced = { ...cur, events: [...head, ...gapEvents, ...tail], revision: cur.revision + 1 }
        logRef.current = spliced
        notifyPendingInbox(spliced, false)
        setState(current => ({ ...current, log: spliced, pageFailed: false, quietSeq: Math.max(current.quietSeq, openingFirstSeq - 1) }))
      } else {
        // The durable log genuinely no longer reaches the earlier prefix; fall back cleanly.
        fallbackToOpening()
      }
    }

    // Buffer high-frequency `assistant-stream` frames and commit state at most once per
    // animation frame in the foreground. While hidden/minimized/occluded (when Chromium
    // suspends rAF), a low-frequency fallback timer keeps buffering bounded and lossless,
    // and returning to visible flushes immediately. Authoritative `snapshot` frames and
    // any reopen/end clear stale buffered stream frames so old chunks can never drop a
    // fresh snapshot or leak across reconnects.
    const BACKGROUND_FLUSH_MS = 250
    const pendingFrames = []
    let rafId = null
    let timerId = null
    let microScheduled = false
    const cancelScheduled = () => {
      if (rafId !== null) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
        rafId = null
      }
      if (timerId !== null) {
        clearTimeout(timerId)
        timerId = null
      }
      microScheduled = false
    }
    const clearPending = () => {
      cancelScheduled()
      pendingFrames.length = 0
    }
    const reopenFollow = () => {
      clearPending()
      followRef.current?.reopen()
    }
    reopenFollowRef.current = reopenFollow
    const flushFrames = () => {
      cancelScheduled()
      if (genRef.current !== myGen || pendingFrames.length === 0) {
        pendingFrames.length = 0
        return
      }
      const rawBatch = pendingFrames.splice(0, pendingFrames.length)
      // An authoritative snapshot carries the full cursor and active stream state, so drop
      // any older buffered frames preceding the latest snapshot in the same batch.
      let startIndex = 0
      for (let i = rawBatch.length - 1; i >= 0; i -= 1) {
        if (rawBatch[i]?.type === 'snapshot') { startIndex = i; break }
      }
      const batch = startIndex > 0 ? rawBatch.slice(startIndex) : rawBatch
      let anySnapshot = false
      let anyReloaded = false
      let needReopen = false
      for (const data of batch) {
        if (data?.type === 'snapshot') gapGenRef.current += 1
        const resyncing = data?.type === 'snapshot' && resyncRef.current
        let next
        let reloaded = false
        if (resyncing) {
          resyncRef.current = false
          const prev = logRef.current
          const opening = Array.isArray(data.records) ? data.records.map(record => record.event) : []
          const prevLastSeq = prev.events.length > 0 ? prev.events.at(-1).seq : undefined
          const openingFirstSeq = opening.length > 0 ? opening[0].seq : undefined
          const sameSession = prev.header?.id !== undefined && prev.header.id === data.header?.id
          const rewound = Number.isSafeInteger(data.cursor) && data.cursor < prev.cursor
          if (!sameSession || rewound) {
            next = applyFrame(emptyLog(), data)
            reloaded = true
          } else if (opening.length === 0 || prevLastSeq === undefined || prevLastSeq >= openingFirstSeq - 1) {
            next = applyFrame(prev, data)
          } else {
            // Preserve already-loaded earlier pages across a forward stale gap and page in only the gap.
            const myGapGen = gapGenRef.current
            const freshSnap = applyFrame(emptyLog(), data)
            next = {
              log: {
                ...freshSnap.log,
                events: [...prev.events, ...opening],
                hasMore: prev.hasMore,
                revision: prev.revision + 1,
              },
              reopen: false,
            }
            void fillGap(myGapGen, prevLastSeq, openingFirstSeq, data.cursor, data.hasMore === true)
          }
        } else if (data?.type === 'snapshot' && !openedRef.current && snapshotMatchesCachedLog(logRef.current, data)) {
          next = { log: logRef.current, reopen: false }
        } else {
          next = applyFrame(logRef.current, data)
        }
        logRef.current = next.log
        // Notify new user messages and host-authoritative pending inbox rows (steered / claimed)
        // so optimistic "Sending…" bubbles hand off one-for-one without duplication or gaps.
        if (data?.type === 'snapshot') {
          anySnapshot = true
          const initial = !openedRef.current
          openedRef.current = true
          notifyUserEvents(data.records?.map(record => record.event), initial, data.header?.id ?? logRef.current?.header?.id ?? sessionId)
          notifyPendingInbox(next.log, initial)
        } else if (!next.reopen && data?.type === 'event') {
          const evType = data.event?.type
          if (evType === 'user/message') notifyUserEvents([data.event], false, logRef.current?.header?.id ?? sessionId)
          if (evType === 'agent/inbox/spliced' || pendingIdsSigRef.current !== '') notifyPendingInbox(next.log, false)
        }
        if (reloaded) anyReloaded = true
        if (next.reopen) {
          needReopen = true
          break
        }
      }
      const commitLogState = () => {
        const committedLog = logRef.current
        const now = Date.now()
        const nextCursor = Number.isFinite(committedLog.cursor) ? committedLog.cursor : -1
        setState((current) => {
          const rolled = current.displaySessionId !== sessionId
          const nextThinkingAt = reasoningStartFrom(committedLog, rolled ? {} : current.thinkingAt, now)
          const nextQuietSeq = (rolled || anyReloaded)
            ? Math.max(0, nextCursor)
            : (anySnapshot ? Math.max(current.quietSeq, nextCursor) : current.quietSeq)
          thinkingAtRef.current = nextThinkingAt
          quietSeqRef.current = nextQuietSeq
          const nextState = {
            ...current,
            log: committedLog,
            displaySessionId: sessionId,
            thinkingAt: nextThinkingAt,
            loading: false,
            paging: rolled ? false : current.paging,
            failed: false,
            pageFailed: rolled ? false : current.pageFailed,
            terminalError: null,
            historyReloaded: rolled ? anyReloaded : (current.historyReloaded || anyReloaded),
            reloadEpoch: rolled ? (anyReloaded ? 1 : 0) : (anyReloaded ? current.reloadEpoch + 1 : current.reloadEpoch),
            quietSeq: nextQuietSeq,
          }
          return sameFollowState(current, nextState) ? current : nextState
        })
      }
      if (holdingRolloverRef.current) {
        if (!openedRef.current) {
          if (needReopen) reopenFollow()
          return
        }
        if (!rolloverPreloadDone && rolloverPreloadPromise) {
          void rolloverPreloadPromise.then(() => {
            if (genRef.current !== myGen || !holdingRolloverRef.current) return
            holdingRolloverRef.current = false
            commitLogState()
          })
          if (needReopen) reopenFollow()
          return
        }
        holdingRolloverRef.current = false
      }
      commitLogState()
      if (needReopen) reopenFollow()
    }
    flushFramesRef.current = flushFrames
    const scheduleFlush = () => {
      if (rafId !== null || timerId !== null || microScheduled) return
      const hidden = typeof document !== 'undefined' && document.hidden === true
      if (hidden) {
        timerId = setTimeout(() => {
          timerId = null
          flushFrames()
        }, BACKGROUND_FLUSH_MS)
        return
      }
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(() => {
          rafId = null
          flushFrames()
        })
        // Fallback timer for occluded windows (e.g. macOS) where rAF is suspended even
        // while `document.hidden` remains false; cancelled on every foreground rAF tick.
        timerId = setTimeout(() => {
          timerId = null
          flushFrames()
        }, BACKGROUND_FLUSH_MS)
      } else {
        microScheduled = true
        queueMicrotask(() => {
          if (microScheduled) flushFrames()
        })
      }
    }
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden && pendingFrames.length > 0) {
        flushFrames()
      }
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    const afterCursor = () => (resyncRef.current || !openedRef.current ? undefined : logRef.current.cursor)
    const onFollowEvent = (event, data) => {
      if (genRef.current !== myGen) return
      if (event === 'frame') {
        if (data?.type === 'snapshot') {
          clearPending()
          pendingFrames.push(data)
          flushFrames()
        } else if (data?.type === 'assistant-stream') {
          pendingFrames.push(data)
          scheduleFlush()
        } else {
          pendingFrames.push(data)
          flushFrames()
        }
      } else if (event === 'classic-stats') {
        if (!parent) onClassicStats?.(data)
      } else if (event === 'end') {
        clearPending()
      } else if (event === 'error') {
        if (data?.code === 'bot/stale' && !resyncRef.current) {
          // The durable log no longer reaches this window's cursor. Reopen once without
          // `after` and keep any already-loaded earlier pages by paging only the missing gap.
          resyncRef.current = true
          reopenFollow()
          return
        }
        if (pendingFrames.length > 0) flushFrames()
        const terminal = data?.code === 'bot/not-found'
          || data?.code === 'bot/refused'
          || data?.code === 'bot/invalid'
          || data?.code === 'bot/stale'
          || data?.code === 'bot/stream-overflow'
          || data?.code === 'bot/session-corrupt'
        holdingRolloverRef.current = false
        setState(current => ({
          ...current,
          displaySessionId: sessionId,
          loading: false,
          failed: !terminal && !openedRef.current,
          terminalError: terminal ? data : current.terminalError,
        }))
      } else if (event === 'lost') {
        if (pendingFrames.length > 0) flushFrames()
        holdingRolloverRef.current = false
        setState(current => (openedRef.current ? current : { ...current, displaySessionId: sessionId, failed: true, loading: false }))
      }
    }
    const prefetched = openFollowRef.current === openSessionFollow && !onClassicStats
      ? claimPrefetchedSessionFollow(sessionId, { parent, mode, onEvent: onFollowEvent, after: afterCursor })
      : null
    const handle = prefetched
      ? prefetched.handle
      : openFollowRef.current({
        sessionId,
        ...(parent ? { parent } : {}),
        ...(mode ? { mode } : {}),
        max: PAGE_SIZE,
        after: afterCursor,
        ...(onClassicStats && !parent ? { stats: true } : {}),
      }, onFollowEvent)
    followRef.current = handle
    if (prefetched && prefetched.queued.length > 0) {
      for (const [ev, data] of prefetched.queued) onFollowEvent(ev, data)
    }
    return () => {
      if (key && logRef.current?.header && logRef.current.writing === null) {
        writeCachedSessionLog(cache, key, {
          log: logRef.current,
          thinkingAt: thinkingAtRef.current,
          quietSeq: quietSeqRef.current,
        })
      }
      if (genRef.current === myGen) genRef.current += 1
      gapGenRef.current += 1
      clearRolloverTimer()
      clearPending()
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      if (flushFramesRef.current === flushFrames) flushFramesRef.current = null
      if (reopenFollowRef.current === reopenFollow) reopenFollowRef.current = null
      handle.close()
      if (!parent) onClassicStats?.(null)
      if (followRef.current === handle) followRef.current = null
    }
  }, [sessionId, parent, mode, enabled, onClassicStats, ownerKey])

  // Read-only windows only receive the opening snapshot from DSH (host/session-follow.js):
  // reopen when the team live feed reports a revision/unresumed reconnect, or when the
  // catalog reports a newer updatedAt for this same segment written by another process.
  useEffect(() => {
    if (!enabled || !sessionId || !feed) return undefined
    return feed.on((event, data) => {
      if (readOnly && (event === 'revision' || (event === 'hello' && data?.resumed !== true))) reopenFollowRef.current?.()
    })
  }, [enabled, sessionId, parent, mode, feed, readOnly])

  useEffect(() => {
    const prev = readOnlyUpdatedAtRef.current
    readOnlyUpdatedAtRef.current = readOnlyUpdatedAt
    if (!enabled || !readOnly || !sessionId) return
    if (Number.isFinite(readOnlyUpdatedAt) && Number.isFinite(prev) && readOnlyUpdatedAt > prev) {
      reopenFollowRef.current?.()
    }
  }, [enabled, readOnly, sessionId, readOnlyUpdatedAt])

  const loadEarlier = useCallback(async (scroller) => {
    if (!enabled || !sessionId || pagingRef.current) return
    const beforeSeq = pageBefore(logRef.current)
    if (beforeSeq === undefined) return
    const myGen = genRef.current
    pagingRef.current = true
    setState(current => ({ ...current, paging: true, pageFailed: false }))
    try {
      const page = await call('session-page', {
        sessionId,
        ...(parent ? { parent } : {}),
        ...(mode ? { mode } : {}),
        beforeSeq,
        maxMessages: PAGE_SIZE,
      })
      if (genRef.current !== myGen) return
      flushFramesRef.current?.()
      const currentFirst = pageBefore(logRef.current)
      const records = Array.isArray(page?.records) ? page.records : []
      let next = addPage(logRef.current, page)
      if (next !== logRef.current) {
        for (const userEv of collectUserEvents(records.map(record => record.event))) {
          seenUserSeqsRef.current.add(userEv.seq)
        }
        // Only anchor scroll when the page actually prepended onto the active log.
        if (scroller && keep) keep.current = scroller.scrollHeight - scroller.scrollTop
        logRef.current = next
      } else if (currentFirst === beforeSeq && records.length === 0 && page?.hasMore === false) {
        // Exhausted current segment with zero older records: clear `hasMore` so `Load earlier`
        // does not stay stuck and `EarlierParts` can mount for previous parts.
        next = { ...logRef.current, hasMore: false, revision: logRef.current.revision + 1 }
        logRef.current = next
      }
      setState(current => ({ ...current, log: next, paging: false, pageFailed: false }))
    } catch {
      if (genRef.current !== myGen) return
      setState(current => ({ ...current, paging: false, pageFailed: true }))
    } finally {
      if (genRef.current === myGen) pagingRef.current = false
    }
  }, [enabled, sessionId, parent, mode, keep])

  const retry = useCallback(() => {
    setState(current => ({ ...current, loading: true, failed: false, terminalError: null }))
    reopenFollowRef.current?.()
  }, [])

  return {
    log: state.log,
    displaySessionId: state.displaySessionId,
    loading: state.loading,
    paging: state.paging,
    failed: state.failed,
    pageFailed: state.pageFailed,
    terminalError: state.terminalError,
    historyReloaded: state.historyReloaded,
    quietSeq: state.quietSeq,
    reloadEpoch: state.reloadEpoch,
    hasMore: pageBefore(state.log) !== undefined,
    thinkingAt: state.thinkingAt,
    loadEarlier,
    retry,
  }
}

function CopyTextButton({ text, className = 'bt-tool' }) {
  const [copied, setCopied] = useState(false)
  const copy = () => {
    void writeClipboard(text).then((ok) => {
      if (!ok) return
      setCopied(true)
      setTimeout(() => setCopied(false), 1000)
    })
  }
  return h('button', {
    type: 'button',
    className,
    'aria-label': copied ? t('Copied') : t('Copy'),
    title: copied ? t('Copied') : t('Copy'),
    onClick: copy,
  }, copied ? h(CheckIcon) : h(CopyIcon))
}

export function UserAttachments({ attachments, sessionId, parent, mode, ancestors }) {
  if (!attachments || attachments.length === 0) return null
  return h('div', { className: 'bt-uattach' }, attachments.map((block, index) => {
    const file = block.attachment ?? {}
    if (block.type === 'image') {
      return h(UserImageThumb, { key: file.attachmentId ?? file.previewUrl ?? index, sessionId, parent, mode, ancestors, attachment: file, loadImage: loadAttachmentImage })
    }
    const meta = [fileExtension(file.name)?.toUpperCase().slice(0, 8), fileSizeText(file.bytes)].filter(Boolean).join(' · ')
    const fallbackName = file.name || t('File')
    return h('span', { key: file.attachmentId ?? `${fallbackName}:${index}`, className: 'bt-ufile', title: fallbackName },
      h('span', { className: 'dsb-ufile-icon', 'aria-hidden': true }, h(FileIcon)),
      h('span', { className: 'bt-ufile-text' },
        h('span', { className: 'bt-ufile-name' }, fallbackName),
        meta ? h('span', { className: 'bt-ufile-meta' }, meta) : null))
  }))
}

// Message rows are memoized: while a reply streams in, the transcript rebuilds per chunk
// but the rows before it are the very same objects (the committed-row cache in
// session-transcript.js), so a memoized row renders once and the stream never re-renders
// the history behind it. Roster, actions, bot, hooks and thinkingAt keep their object
// identity across stream chunks, which is what the memo relies on.
const UserRow = memo(function UserRow({ row, sessionId, parent, mode, ancestors, roster, mentionBots, actions, classic = false, onOpenFile, onRevealFolder }) {
  const { shown, folded, control, shownMentionRefs } = useFold(row.text ?? '', { markdown: false, mentionRefs: row.mentionRefs })
  const container = useRef(null)
  const [toolsOpen, setToolsOpen] = useState(false)
  const [revealedSecrets, setRevealedSecrets] = useState(() => new Set())
  useEffect(() => {
    setRevealedSecrets(prev => (prev.size === 0 ? prev : new Set()))
  }, [row.text])
  useEffect(() => {
    if (!toolsOpen) return undefined
    const onDown = (event) => { if (!container.current?.contains(event.target)) setToolsOpen(false) }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('touchstart', onDown)
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('touchstart', onDown) }
  }, [toolsOpen])
  const toggleSecret = useCallback((key) => {
    setRevealedSecrets((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])
  const copyText = useMemo(() => copyableUserText(row.text ?? '', revealedSecrets), [row.text, revealedSecrets])
  const bots = useMemo(
    () => (Array.isArray(mentionBots) ? mentionBots : (Array.isArray(roster?.bots) ? mentionableBots(roster, sessionId) : [])),
    [mentionBots, roster, sessionId],
  )
  const hasAttachments = Array.isArray(row.attachments) && row.attachments.length > 0
  const hasRest = Array.isArray(row.rest) && row.rest.length > 0
  const referenceLabels = Array.isArray(row.referenceLabels) ? row.referenceLabels : []
  if (row.text === '' && !hasAttachments && !hasRest) return null
  const tapTools = (event) => {
    if (!noHover() || (event.target instanceof Element && event.target.closest('a,button,input,textarea,select,pre,code,[role=button],[role=link]'))) return
    setToolsOpen(value => !value)
  }
  const body = h(UserMessageText, {
    text: shown,
    fullText: row.text ?? '',
    time: row.time ?? row.queuedAt,
    mentionRefs: shownMentionRefs,
    skillNames: row.skillNames,
    bots,
    revealedSecrets,
    onToggleSecret: toggleSecret,
    onOpenBot: actions?.openSession,
    onOpenSession: actions?.openSession,
    onOpenFile,
    onRevealFolder,
  })
  const restBlocks = hasRest && typeof JsonBlock === 'function'
    ? row.rest.map((block, index) => h(JsonBlock, { key: `rest:${index}`, label: t('Content'), payload: block }))
    : null
  const refLine = referenceLabels.length > 0
    ? h('div', { className: 'bt-urefs' }, t('Referenced {labels}', { labels: referenceLabels.join(t(', ')) }))
    : null
  const pendingSteering = row.pendingSteering === true
  const pendingClaimed = row.pendingClaimed === true
  const steering = pendingSteering || (pendingClaimed && row.claimedFrom === 'next-step')
  const hasTime = Number.isFinite(row.time)
  const sentAt = hasTime ? messageClock(row.time) : undefined
  const tooltipTime = hasTime ? row.time : (Number.isFinite(row.queuedAt) ? row.queuedAt : undefined)
  const timeTitle = tooltipTime !== undefined ? clockLabel(tooltipTime) : undefined
  const unreadLabel = pendingSteering ? t('Not read yet') : undefined
  const metaText = unreadLabel ?? sentAt
  const pendingAttrs = {
    'data-steering': steering ? '' : undefined,
    'data-pending-steering': pendingSteering ? '' : undefined,
    'data-pending-claimed': pendingClaimed ? '' : undefined,
  }
  const attachNode = h(UserAttachments, { attachments: row.attachments, sessionId, parent, mode, ancestors })
  const bubbleNode = (row.text !== '' || hasRest) ? h('div', {
    className: classic ? 'dsb-dsh-user-bubble' : 'bt-ubody',
    title: timeTitle,
    'data-folded': folded || undefined,
    'data-text-interaction-source': row.text !== '' ? '' : undefined,
    onClick: tapTools,
  },
  row.text !== '' ? (control ? h('div', { className: 'bt-fold-body' }, body) : body) : null,
  row.text !== '' ? control : null,
  restBlocks) : null
  if (classic) {
    return h('div', {
      ref: container,
      className: 'dsb-dsh-user',
      'data-bt-flow-kind': 'user',
      'data-open': toolsOpen || undefined,
      ...pendingAttrs,
    },
    h('div', { className: 'dsb-dsh-user-stack' },
      attachNode,
      bubbleNode,
      refLine,
      pendingSteering ? h('div', {
        className: 'dsb-pending-meta dsb-steer-unread',
        'data-pending-steering-label': '',
        title: timeTitle,
      }, unreadLabel) : null),
    (row.text !== '' || sentAt) ? h('div', { className: 'dsb-dsh-user-actions' },
      sentAt ? h('span', { className: 'dsb-dsh-msg-time', title: timeTitle }, sentAt) : null,
      row.text !== '' ? h(CopyTextButton, { text: copyText, className: 'dsb-dsh-act-btn' }) : null) : null)
  }
  const anchor = (pendingSteering || pendingClaimed) ? {} : messageAnchor(sessionId, row.turn, 'prompt', sessionEventMessageId(row.seq))
  return h('div', {
    ref: container,
    className: 'bt-umsg',
    ...pendingAttrs,
    ...anchor,
  },
  h('div', { className: 'bt-ustack' },
    attachNode,
    bubbleNode,
    refLine,
    (metaText || row.via) ? h('div', {
      className: 'bt-utime',
      title: timeTitle,
      'data-pending-steering-label': pendingSteering ? '' : undefined,
    },
    row.via ? h(ViaTag, { via: row.via }) : null,
    metaText) : null),
  row.text === '' ? null : h('div', { className: 'bt-utools', 'data-open': toolsOpen || undefined }, h(CopyTextButton, { text: copyText })))
})

function SpeakerHead({ bot, time }) {
  return h('div', { className: 'bt-group-name' },
    h('span', { className: 'bt-lead' }, h(BotMark, { bot, size: 22 })), bot.name,
    Number.isFinite(time) ? h('span', { className: 'bt-group-time', title: clockLabel(time) }, messageClock(time)) : null)
}

const MAX_TURN_THINKING_CACHE = 500
const turnThinkingCache = new Map()
const turnThinkingInflight = new Map()

function readCachedTurnThinking(key) {
  if (!turnThinkingCache.has(key)) return undefined
  const value = turnThinkingCache.get(key)
  turnThinkingCache.delete(key)
  turnThinkingCache.set(key, value)
  return value
}

function writeCachedTurnThinking(key, ms) {
  if (turnThinkingCache.has(key)) turnThinkingCache.delete(key)
  turnThinkingCache.set(key, ms)
  if (turnThinkingCache.size > MAX_TURN_THINKING_CACHE) {
    const oldest = turnThinkingCache.keys().next().value
    if (oldest !== undefined) turnThinkingCache.delete(oldest)
  }
}

function fetchTurnThinkingMs(sessionId, turn) {
  const key = `${sessionId}:${turn}`
  const cached = readCachedTurnThinking(key)
  if (cached !== undefined) return Promise.resolve(cached)
  const inflight = turnThinkingInflight.get(key)
  if (inflight) return inflight
  const promise = Promise.resolve(call('thinking', { sessionId, turn }))
    .then((res) => {
      const ms = Number.isFinite(res?.ms) ? res.ms : undefined
      if (ms !== undefined) writeCachedTurnThinking(key, ms)
      return ms
    })
    .catch(() => undefined)
    .finally(() => {
      if (turnThinkingInflight.get(key) === promise) turnThinkingInflight.delete(key)
    })
  turnThinkingInflight.set(key, promise)
  return promise
}

const AssistantRow = memo(function AssistantRow({
  row, showSpeaker, bot, sessionId, parent, mode, ancestors, roster, actions, useUi, thinkingAt, lang, classic = false, readOnly = false,
  onOpenFile, onRevealFolder, fileMentions,
  isTurnFinalAssistant = true, inProcess = false,
  feedbackAvailable = false, feedbackItem = null, feedbackPending = false, feedbackConfirmed = false, onSelectFeedback, onRetractFeedback,
}) {
  const showThinking = thinkingShown(roster.prefs)
  const selfId = bot?.id ?? sessionId
  const flat = layoutOf(roster.prefs) === 'flat'
  const reactionId = useMemo(
    () => (row.streaming ? null : botReactionIdentity({
      partSessionId: sessionId,
      sessionId,
      roster,
      seq: row.seq,
      turn: row.turn,
      step: row.step,
      time: row.time,
    })),
    [row.streaming, sessionId, roster, row.seq, row.turn, row.step, row.time],
  )
  const msgKey = reactionId?.key
  const legacyMsgKeys = reactionId?.legacy
  const classicBodyRef = useRef(null)

  const hasThinking = showThinking && row.reasoning !== ''
  const hasActivity = showThinking && row.activity.length > 0
  const hasTexts = row.texts.length > 0
  const hasImages = Array.isArray(row.images) && row.images.length > 0
  // Only the primary (final) reasoning row in a multi-step turn displays the cumulative turn total;
  // earlier steps show their own step duration so a 2-step turn does not repeat the same total twice.
  const showCumulativeTurnMs = row.isPrimaryTurnThinking !== false
  // When a multi-step turn was sliced by window pagination (`turnHasStart === false`),
  // fetch the host's exact cumulative turn thinking duration via a shared per-turn LRU cache + inflight dedup.
  const needHostThinkingMs = hasThinking && !row.thinkingLive && !classic && showCumulativeTurnMs && row.turnHasStart === false && Number.isInteger(row.turn) && Boolean(sessionId)
  const thinkingKey = needHostThinkingMs ? `${sessionId}:${row.turn}` : ''
  const [fetchedTurnMs, setFetchedTurnMs] = useState(() => (thinkingKey ? readCachedTurnThinking(thinkingKey) : undefined))
  useEffect(() => {
    if (!needHostThinkingMs) { setFetchedTurnMs(undefined); return undefined }
    const cached = readCachedTurnThinking(thinkingKey)
    if (cached !== undefined) { setFetchedTurnMs(cached); return undefined }
    let alive = true
    void fetchTurnThinkingMs(sessionId, row.turn).then((ms) => {
      if (alive && ms !== undefined) setFetchedTurnMs(ms)
    })
    return () => { alive = false }
  }, [needHostThinkingMs, thinkingKey, sessionId, row.turn])
  if (!hasThinking && !hasActivity && !hasTexts && !hasImages) return null
  const rawLiveAt = row.thinkingLive ? thinkingAt?.[row.attemptId ?? 'live'] : undefined
  const liveAt = typeof rawLiveAt === 'number' ? rawLiveAt - (row.priorReasoningMs ?? 0) : undefined
  const settledThinkingMs = showCumulativeTurnMs ? (fetchedTurnMs ?? row.turnReasoningMs ?? row.reasoningMs) : row.reasoningMs
  const imageNodes = hasImages ? h(AssistantImages, { images: row.images, sessionId, parent, mode, ancestors, loadImage: loadAttachmentImage }) : null
  const activityViewKey = `act:${sessionId}:${row.turn ?? row.seq ?? row.attemptId ?? 'live'}`
  const classicMdLabels = useMemo(
    () => ({ code: { copyLabel: t('Copy'), copiedLabel: t('Copied') } }),
    [lang],
  )
  if (classic) {
    const combinedText = row.texts.join('\n\n')
    const hasTime = Number.isFinite(row.time)
    const showFeedback = !inProcess && isTurnFinalAssistant && !row.streaming && feedbackAvailable && typeof row.messageId === 'string' && row.messageId !== ''
    return h(Fragment, null,
      hasActivity ? h(AgentActivityRow, { lines: row.activity, viewKey: activityViewKey }) : null,
      hasThinking ? h(ThinkingRow, {
        text: row.reasoning,
        live: row.thinkingLive,
        viewKey: `${sessionId}:${row.turn ?? 't'}:${row.step ?? row.seq ?? row.attemptId ?? 'live'}`,
        textInteractionSource: !row.streaming,
        ...(row.thinkingLive ? { at: liveAt } : { ms: settledThinkingMs }),
      }) : null,
      (hasTexts || hasImages) ? h('div', {
        className: 'dsb-dsh-asst',
        'data-bt-flow-kind': 'assistant',
        'data-in-process': inProcess ? '' : undefined,
        'data-streaming': row.streaming ? '' : undefined,
        ...messageAnchor(sessionId, row.turn, 'response', sessionEventMessageId(row.seq)),
      },
      h('div', {
        ref: classicBodyRef,
        className: 'dsb-dsh-asst-body',
        'data-text-interaction-source': !row.streaming && hasTexts ? '' : undefined,
      },
      h(MarkdownImageSession.Provider, { value: sessionId },
        row.texts.map((text, index) => h(MarkdownText, {
          key: index,
          text: normalizeFileLinks(text),
          labels: classicMdLabels,
          streaming: row.streaming && index === row.texts.length - 1,
          onOpenFile,
          onRevealFolder,
          fileMentions,
          ...(typeof actions?.browserOpenUrl === 'function' && selfId ? { onOpenPreview: url => actions.browserOpenUrl(selfId, url) } : {}),
        }))),
      imageNodes),
      !inProcess && hasTexts ? h(ReplyGuide, { box: classicBodyRef, active: !row.streaming }) : null,
      !inProcess && !row.streaming ? h('div', { className: 'dsb-dsh-asst-actions' },
        hasTexts ? h(CopyTextButton, { text: combinedText, className: 'dsb-dsh-act-btn' }) : null,
        showFeedback ? h(ClassicFeedbackActions, {
          messageId: row.messageId,
          item: feedbackItem,
          pending: feedbackPending,
          confirmed: feedbackConfirmed,
          readOnly: Boolean(readOnly || roster?.readOnly),
          onSelect: onSelectFeedback,
          onRetract: onRetractFeedback,
        }) : null,
        hasTime ? h('span', { className: 'dsb-dsh-msg-time dsb-dsh-asst-time', title: clockLabel(row.time) }, messageClock(row.time)) : null) : null) : null)
  }
  return h(Fragment, null,
    showSpeaker && flat && bot ? h(SpeakerHead, { bot, time: row.time }) : null,
    hasActivity ? h(AgentActivityRow, { lines: row.activity, viewKey: activityViewKey }) : null,
    hasThinking ? h(ThinkingRow, {
      text: row.reasoning,
      live: row.thinkingLive,
      viewKey: `${sessionId}:${row.turn ?? 't'}:${row.step ?? row.seq ?? row.attemptId ?? 'live'}`,
      textInteractionSource: !row.streaming,
      ...(row.thinkingLive ? { at: liveAt } : { ms: settledThinkingMs }),
    }) : null,
    hasTexts ? h(MarkdownImageSession.Provider, { value: sessionId }, h(Bubbles, {
      texts: row.texts,
      roster,
      selfId,
      actions,
      streaming: row.streaming,
      sessionId,
      turn: row.turn,
      messageId: sessionEventMessageId(row.seq),
      msgKey,
      legacyMsgKeys,
      mentions: fileMentions,
      useUi,
      lang,
      fold: FOLD_HUGE,
      time: flat || row.streaming || hasImages || row.suppressTime ? undefined : row.time,
      mentionTime: row.time,
      mentionRefsByText: row.mentionRefsByText,
      textInteractionSource: !row.streaming,
    })) : null,
    imageNodes ? h('div', { className: 'bt-astack dsb-asst-img-stack' },
      imageNodes,
      !flat && !row.streaming && !row.suppressTime && Number.isFinite(row.time)
        ? h('div', { className: 'bt-utime', title: clockLabel(row.time) }, messageClock(row.time))
        : null) : null)
})

// Returns true if the tool call tree (root or any nested PTC sub-call) contains a
// Bot-level tool rendered by DS Bot's `ToolCell`.
const walkCallTree = (root) => {
  if (!root || typeof root !== 'object') return []
  const out = []
  const seen = new Set()
  const stack = Array.isArray(root.computerGroup) ? [...root.computerGroup].reverse() : [root]
  while (stack.length > 0) {
    const cur = stack.pop()
    if (!cur || typeof cur !== 'object' || seen.has(cur.callId ?? cur)) continue
    seen.add(cur.callId ?? cur)
    out.push(cur)
    if (Array.isArray(cur.subCalls)) for (let i = cur.subCalls.length - 1; i >= 0; i -= 1) stack.push(cur.subCalls[i])
  }
  return out
}
// 0 = no Bot tool, 1 = computer-use calls only, 2 = includes another Bot-drawn tool.
function classifyToolTree(block) {
  if (!block || typeof isBotTool !== 'function') return 0
  let kind = 0
  for (const cur of walkCallTree(block)) {
    const name = toolName(cur)
    if (name !== '' && isBotTool(name)) {
      if (name === 'cua' || name === 'cua_run_code' || name.startsWith('cua_driver_native__')) kind = 1
      else return 2
    }
  }
  return kind
}
const hasBotToolInTree = block => classifyToolTree(block) > 0

function coalesceBotComputerRows(rows) {
  if (!Array.isArray(rows) || rows.length < 2) return rows
  let out = null, grp = null, silent = []
  const flush = (at) => {
    if (!grp) return
    if (grp.length > 1) {
      out ??= rows.slice(0, at - grp.length - silent.length)
      const [first] = grp
      out.push({ ...first, block: { callId: first.block?.callId, turn: first.turn, kind: grp.every(r => r.block?.kind === 'tool-result') ? 'tool-result' : undefined, computerGroup: grp.map(r => r.block) } })
    } else if (out) out.push(grp[0])
    if (out && silent.length) out.push(...silent)
    grp = null; silent = []
  }
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    const tree = row?.kind === 'tool' ? classifyToolTree(row.block) : -1
    if (tree === 1) {
      if (grp && row.turn === grp[0].turn) { grp.push(row); continue }
      flush(i); grp = [row]; continue
    }
    if (grp && tree === 0 && row.turn === grp[0].turn && row.block?.kind === 'tool-result') { silent.push(row); continue }
    flush(i)
    if (out) out.push(row)
  }
  flush(rows.length)
  return out ?? rows
}

// A tool row, memoized like the message rows: the fallback closures exist only when the
// row itself renders, so a committed tool card renders once per roster or language change
// and never per stream chunk. `lang` rides along because the cards carry translated copy.
const SessionToolRow = memo(function SessionToolRow({
  row, classic = false, cwd, sessionId, bot, roster, actions, registry, lang,
  loadImage, feed, readOnly, subagentCatalog, onOpenSubagent,
  useRoster, useUi, useWork, useHeldCards, useBrowserHolds, useBrowserTabs, useBrowserPages, useComputer,
}) {
  const toolHooks = useMemo(
    () => ({ useWork, useHeldCards, useBrowserHolds, useBrowserTabs, useBrowserPages, useComputer }),
    [useWork, useHeldCards, useBrowserHolds, useBrowserTabs, useBrowserPages, useComputer],
  )
  // Bot DM mode delegates the full call tree (including PTC sub-calls) to DS Bot's
  // `ToolCell`, matching plugin mode: only Bot-level cards/events draw while non-Bot
  // and MCP tools stay quiet in the transcript and report running phrases via live notes.
  if (!classic) {
    const callId = row.block?.callId || row.callId || ''
    return h('div', {
      className: 'dsb-tool-wrap',
      'data-bt-anchor-key': callId ? `call:${callId}` : undefined,
      'data-bt-call-id': callId || undefined,
    }, h(ToolCell, {
      node: {
        key: callId || row.key,
        data: { root: row.block },
        location: { turn: { turn: row.turn } },
      },
      sessionId,
      useRoster,
      useUi,
      useWork,
      useHeldCards,
      useBrowserHolds,
      useBrowserTabs,
      useBrowserPages,
      useComputer,
      actions,
    }))
  }

  const renderToolFallback = (ownerProps) => {
    if (isComputerToolName(ownerProps.toolName)) {
      return h(ComputerToolView, ownerProps)
    }
    if (typeof isBotTool === 'function' && isBotTool(ownerProps.toolName)) {
      if (ownerProps.toolName === 'show_view' && ownerProps.phase === 'preparing') {
        return h(GenericToolCard, ownerProps)
      }
      return h(ToolCell, {
        node: {
          key: ownerProps.callId || row.key,
          data: { root: { ...ownerProps.block, subCalls: [] } },
          location: { turn: { turn: row.turn } },
        },
        sessionId,
        useRoster,
        useUi,
        useWork,
        useHeldCards,
        useBrowserHolds,
        useBrowserTabs,
        useBrowserPages,
        useComputer,
        actions,
      })
    }
    return h(GenericToolCard, ownerProps)
  }

  return h(ToolCallCard, {
    entry: row,
    turn: row.turn,
    cwd,
    openFile: actions?.openFile,
    loadImage,
    sessionId,
    botId: bot?.id,
    roster,
    actions,
    feed,
    readOnly,
    hooks: toolHooks,
    subagentCatalog,
    onOpenSubagent,
    registry,
    fallback: renderToolFallback,
  })
})

/**
 * Renders the projected DM session transcript (earlier segments via EarlierParts,
 * time separators, user messages, settled card replies, thinking, Markdown replies,
 * tool call cards via `tool.call.toolview` / DS Bot `ToolCell` / `GenericToolCard`,
 * compaction checkpoints, Bot/schedule events, and failed turns).
 */
function turnFactsSignature(facts) {
  if (!facts?.turns && !Array.isArray(facts?.userMessages)) return ''
  const parts = [`open:${facts.openTurn ?? ''}`]
  for (const entry of facts.turns?.values() ?? []) {
    const replyLen = facts.closingReplies?.get(entry.turn)?.length ?? 0
    parts.push(`${entry.turn}:${entry.status}:${entry.start?.seq ?? ''}:${entry.start?.time ?? ''}:${entry.end?.seq ?? ''}:${entry.end?.time ?? ''}:${replyLen}`)
  }
  const users = Array.isArray(facts.userMessages) ? facts.userMessages : []
  if (users.length > 0) {
    const lastUser = users[users.length - 1]
    parts.push(`users:${users.length}:${lastUser?.seq ?? ''}:${lastUser?.time ?? ''}`)
  }
  return parts.join('|')
}

const TurnTailRow = memo(function TurnTailRow({ row, sessionId, useRoster, actions }) {
  if (typeof actions?.turnFacts !== 'function' || typeof actions?.watchTurns !== 'function') return null
  return h(Fragment, null,
    h(BtwTurnTail, { turn: row.turnInfo, sessionId, useRoster, actions }),
    h(LearningTurnTail, { turn: row.turnInfo, sessionId, useRoster, actions }))
})

const EMPTY_SPEAKERS = new Set()

function wrapEarlierBotReply(reply, sessionId, key) {
  return h(MarkdownImageSession.Provider, { value: sessionId, key }, reply)
}

function FastSlotFallback({ render }) {
  return render()
}

function renderTranscriptRows(props) {
  const {
    rows, initialSpeakers = EMPTY_SPEAKERS, initialPrevTime = undefined, initialPrevWasUser = false, wrapVirtualRow = null, canLoadEarlierParts, firstUnreadKey = null, finalAssistantKeyByTurn = null, inProcess = false,
    sessionId, bot, roster, mentionBots, actions, toolActions, classic, useUi, useRoster, useTurnClock, thinkingAt, registry, hasChatNodeSlot = true, lang,
    resolvedUseRoster, resolvedUseUi, resolvedUseWork, resolvedUseHeldCards,
    resolvedUseBrowserHolds, resolvedUseBrowserTabs, resolvedUseBrowserPages, resolvedUseComputer,
    selfId, cwd, showThinking,
    openSessionFile, revealSessionFolder, turnFileMentions, feedback, confirmedFeedbackId = null,
    onSelectFeedback, onRetractFeedback, earlierPartsProps,
    parent, mode, ancestors, safeRoster, loadImage, feed, readOnly, subagentCatalog, onOpenSubagent,
  } = props
  const seenTurnSpeaker = new Set(initialSpeakers)
  let prevTime = initialPrevTime
  let prevWasUser = initialPrevWasUser
  let usedStableEarlierKey = false

  return rows.flatMap((row) => {
    const afterUser = prevWasUser
    const wrap = (children, outerKey = row.key, isAfterUser = afterUser) => wrapVirtualRow
      ? [h('div', {
        key: outerKey,
        className: 'dsb-vrow',
        'data-bt-vrow': wrapVirtualRow === 'committed' ? row.key : undefined,
        'data-vkind': row.kind === 'user' ? 'u' : (row.kind === 'part-start' ? 'earlier' : undefined),
        'data-after-u': isAfterUser ? '' : undefined,
      }, ...children)]
      : children

    if (row.kind === 'part-start') {
      prevTime = undefined
      prevWasUser = false
      const earlierKey = !usedStableEarlierKey
        ? (usedStableEarlierKey = true, `earlier-parts:${bot?.id ?? sessionId}`)
        : row.key
      return wrap([canLoadEarlierParts
        ? h(EarlierParts, { key: earlierKey, ...earlierPartsProps })
        : h(PartLine, { key: row.key, time: row.time })], canLoadEarlierParts ? earlierKey : row.key, false)
    }

    // A Bot condenses its conversation quietly; compaction checkpoints & system context injections belong to Classic mode.
    if (row.kind === 'compaction' && !classic) return []
    if (row.kind === 'context' && !classic) return []

    // Bot DM mode hides settled non-Bot/MCP tools completely and keeps running ones silent
    // (mounted only so `ToolCell` can report live activity phrases via `useLiveNote`).
    let silentTool = false
    if (row.kind === 'tool' && !classic) {
      if (!hasBotToolInTree(row.block)) {
        if (row.block?.kind === 'tool-result') return []
        silentTool = true
      }
    }

    // Track whether a flat-layout turn still needs its opening Bot avatar+name line.
    let showSpeaker = false
    if (row.kind === 'assistant') {
      const visible = row.texts.length > 0 || (row.images?.length ?? 0) > 0 || (showThinking && (row.activity.length > 0 || row.reasoning !== ''))
      if (!visible) return []
      const turnKey = row.turn ?? row.key
      if (!seenTurnSpeaker.has(turnKey)) {
        seenTurnSpeaker.add(turnKey)
        showSpeaker = true
      }
    }

    const pause = !classic && !silentTool && Number.isFinite(row.time) && (prevTime === undefined || row.time - prevTime >= SEPARATOR_GAP_MS)
    const rowEndTime = Number.isFinite(row.endTime) ? row.endTime : row.time
    if (!silentTool && Number.isFinite(rowEndTime)) prevTime = rowEndTime
    if (!silentTool) prevWasUser = row.kind === 'user'

    const renderDefault = () => {
      switch (row.kind) {
        case 'user': return h(UserRow, { row, sessionId, parent, mode, ancestors, roster, mentionBots, actions, lang, classic, onOpenFile: openSessionFile, onRevealFolder: revealSessionFolder })
        case 'answer': return h(AnsweredReply, { node: { data: row.data } })
        case 'assistant': {
          const feedbackEnabled = Boolean(classic && !readOnly && !parent)
          const isTurnFinalAssistant = !inProcess && (!classic || finalAssistantKeyByTurn === null || !Number.isInteger(row.turn)
            || finalAssistantKeyByTurn.get(row.turn) === row.key)
          return h(AssistantRow, {
            row, showSpeaker, bot, sessionId, parent, mode, ancestors, roster, actions, useUi, thinkingAt, lang, classic, readOnly,
            onOpenFile: openSessionFile,
            onRevealFolder: revealSessionFolder,
            fileMentions: turnFileMentions.get(row.turn ?? 'none'),
            isTurnFinalAssistant,
            inProcess,
            feedbackAvailable: feedbackEnabled && feedback.available,
            feedbackItem: feedbackEnabled && row.messageId ? (feedback.items.get(row.messageId) ?? null) : null,
            feedbackPending: feedbackEnabled && row.messageId ? feedback.pendingIds.has(row.messageId) : false,
            feedbackConfirmed: feedbackEnabled && row.messageId ? confirmedFeedbackId === row.messageId : false,
            onSelectFeedback,
            onRetractFeedback,
          })
        }
        case 'tool': return h(SessionToolRow, {
          row, classic, bot, cwd, sessionId, roster: safeRoster, actions: toolActions, registry, lang,
          loadImage, feed, readOnly, subagentCatalog, onOpenSubagent,
          useRoster: resolvedUseRoster, useUi: resolvedUseUi, useWork: resolvedUseWork,
          useHeldCards: resolvedUseHeldCards, useBrowserHolds: resolvedUseBrowserHolds,
          useBrowserTabs: resolvedUseBrowserTabs, useBrowserPages: resolvedUseBrowserPages,
          useComputer: resolvedUseComputer,
        })
        case 'compaction': return h(CompactionRow, { row, lang })
        case 'event-group': {
          const items = Array.isArray(row.items) ? row.items : []
          const inner = renderTranscriptRows({
            ...props,
            rows: items,
            initialSpeakers: seenTurnSpeaker,
            initialPrevTime: Number.isFinite(row.time) ? row.time : prevTime,
            initialPrevWasUser: false,
            wrapVirtualRow: null,
            firstUnreadKey: null,
          })
          return h(SessionEventGroupRow, { groupKey: `${sessionId}:${row.key}`, items, roster, sessionId, lang }, inner)
        }
        case 'event': return h(SessionEventRow, { row, selfId, roster, actions, lang, classic })
        case 'turn-trigger': return h(TurnTriggerRow, { row, lang })
        case 'context': return h(ContextInjectionRow, { row, lang })
        case 'turn-status': return h(TurnStatusRow, { row, lang })
        case 'model-retry': return h(ModelRetryRow, { row, lang })
        case 'deliverables': return h(DeliverablesRow, { row, sessionId, cwd, onOpenFile: openSessionFile, onRevealFolder: revealSessionFolder, actions, lang })
        case 'changes': return h(SessionChangesRow, {
          row,
          sessionId,
          actions,
          showGroupTime: !classic && layoutOf(roster?.prefs) !== 'flat' && row.attachedToAssistant === true && Number.isFinite(row.groupTime),
          lang,
        })
        case 'turn-error': return h(TurnErrorRow, { row, bot, sessionId, useRoster, useTurnClock, actions, lang })
        case 'turn-tail': return h(TurnTailRow, { row, sessionId, useRoster: resolvedUseRoster, actions, lang })
        default: return null
      }
    }

    const rk = row.domKey ?? row.key
    const node = hasChatNodeSlot
      ? h(SlotOutlet, {
        key: rk,
        registry,
        name: CHAT_NODE_SLOT,
        slotKey: row.kind,
        resetKey: rk,
        props: { row, sessionId, bot, roster, actions, useUi, usePresentation: () => 'comfortable' },
        fallback: renderDefault,
      })
      : h(SlotErrorBoundary, {
        key: rk,
        slotName: `${CHAT_NODE_SLOT}:${row.kind}`,
        resetKey: rk,
      }, h(FastSlotFallback, { render: renderDefault }))

    const showNew = firstUnreadKey !== null && (row.key === firstUnreadKey || row.unreadHere === true)
    if (!pause && !showNew) return wrap([node])
    const out = []
    if (showNew) out.push(h(NewDivider, { key: `${rk}:new` }))
    if (pause) out.push(h('div', { key: `${rk}:clock`, className: 'bt-time-sep', role: 'separator' }, clockLabel(row.time)))
    out.push(node)
    return wrap(out)
  })
}

// Advances the tail-reply watermark for a DM session. Prepended historical pages
// (`loadEarlier`), gap-fill backfills (`fillGap`), resync/reconnect snapshots, and
// full reloads (`historyReloaded` / rewound cursor) advance or reset the watermark
// with 0 new arrivals; only newly appended live tail assistant replies increment the pill.
export function advanceReplyWatermark(state, sessionId, ready, rows, options = {}) {
  if (!sessionId || !ready) return { next: state, added: 0 }
  const cursor = Number.isFinite(options?.cursor) ? options.cursor : -1
  const floorSeq = Number.isFinite(options?.floorSeq) ? options.floorSeq : -1
  const reloadEpoch = Number.isFinite(options?.reloadEpoch) ? options.reloadEpoch : 0
  const sameSession = state?.sessionId === sessionId
  const current = sameSession
    ? state
    : { sessionId, maxSeq: null, reloadEpoch }
  let highestRowSeq = 0
  for (const row of rows) {
    if (row.kind === 'assistant' && (row.texts.length > 0 || (row.images?.length ?? 0) > 0) && Number.isFinite(row.seq) && row.seq > highestRowSeq) {
      highestRowSeq = row.seq
    }
  }
  const rewound = current.maxSeq !== null && cursor >= 0 && cursor < current.maxSeq
  const reloaded = sameSession && reloadEpoch !== (current.reloadEpoch ?? 0)
  if (current.maxSeq === null || ((rewound || reloaded) && floorSeq < 0)) {
    const baseline = Math.max(0, highestRowSeq, cursor, floorSeq)
    return { next: { sessionId, maxSeq: baseline, reloadEpoch }, added: 0 }
  }
  let maxSeq = (rewound || reloaded) ? Math.max(0, floorSeq) : Math.max(current.maxSeq, floorSeq)
  let added = 0
  for (const row of rows) {
    if (row.kind === 'assistant' && (row.texts.length > 0 || (row.images?.length ?? 0) > 0) && Number.isFinite(row.seq) && row.seq > maxSeq) {
      added += 1
      maxSeq = row.seq
    }
  }
  if (cursor > maxSeq) maxSeq = cursor
  if (maxSeq === current.maxSeq && reloadEpoch === (current.reloadEpoch ?? 0)) {
    return { next: current, added }
  }
  return { next: { sessionId, maxSeq, reloadEpoch }, added }
}

function renderClassicGroupedRows(props) {
  const segments = groupClassicTurnRows(props.rows)
  return segments.flatMap((seg) => {
    if (seg.kind === 'turn-process') {
      const inner = renderTranscriptRows({ ...props, rows: seg.rows, inProcess: true })
      if (inner.length === 0) return []
      return [h(TurnProcessBar, { key: seg.key, group: seg }, inner)]
    }
    return renderTranscriptRows({ ...props, rows: [seg.row] })
  })
}

function splitClassicTrailingOpenTurn(committed, live) {
  if (!Array.isArray(live) || live.length === 0) return { settled: committed, trailing: [] }
  const liveTurn = live.find(row => Number.isInteger(row?.turn))?.turn
  if (!Number.isInteger(liveTurn)) return { settled: committed, trailing: [] }
  let splitAt = committed.length
  for (let i = committed.length - 1; i >= 0; i -= 1) {
    const row = committed[i]
    if (row?.turn === liveTurn) splitAt = i
    else if (Number.isInteger(row?.turn) && row.turn !== liveTurn) break
    else if (row?.kind === 'turn-tail') break
  }
  if (splitAt === committed.length) return { settled: committed, trailing: [] }
  return { settled: committed.slice(0, splitAt), trailing: committed.slice(splitAt) }
}

function scanRowMeta(rows, end, classic, showThinking) {
  const speakers = new Set()
  let prevTime
  let prevWasUser = false
  for (let i = 0; i < end; i += 1) {
    const row = rows[i]
    if (row.kind === 'part-start') { prevTime = undefined; prevWasUser = false; continue }
    if ((row.kind === 'compaction' || row.kind === 'context') && !classic) continue
    let silent = false
    if (row.kind === 'tool' && !classic && !hasBotToolInTree(row.block)) {
      if (row.block?.kind === 'tool-result') continue
      silent = true
    }
    if (row.kind === 'assistant') {
      if (row.texts.length === 0 && (row.images?.length ?? 0) === 0 && !(showThinking && (row.activity.length > 0 || row.reasoning !== ''))) continue
      speakers.add(row.turn ?? row.key)
    }
    const rowEndTime = Number.isFinite(row.endTime) ? row.endTime : row.time
    if (!silent && Number.isFinite(rowEndTime)) prevTime = rowEndTime
    if (!silent) prevWasUser = row.kind === 'user'
  }
  return { speakers, prevTime, prevWasUser }
}

const TAIL_MOUNT_SIZE = 16
const TAIL_HYDRATE_BATCH = 16
const TAIL_MOUNT_THRESHOLD = 24
const VIRTUAL_THRESHOLD = 48
const VIRTUAL_OVERSCAN_PX = 1600
const VIRTUAL_MIN_ROWS = 20
const VIRTUAL_ROW_GAP_PX = 6

const IMAGE_FILE_RE = /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i
const MD_IMAGE_RE = /!\[[^\]]*\]\(/g

function countLines(text) {
  let n = 1
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) n += 1
  }
  return n
}

function estimateCommittedRowHeight(row, { classic, showThinking }) {
  if (!row) return 0
  if ((row.kind === 'compaction' || row.kind === 'context') && !classic) return 0
  if (row.kind === 'tool' && !classic && !hasBotToolInTree(row.block)) return 0
  let base = 0
  switch (row.kind) {
    case 'user': {
      const text = typeof row.text === 'string' ? row.text : ''
      const len = text.length
      const extraLines = len > 0 ? countLines(text) - 1 : 0
      const imgCount = (Array.isArray(row.imageRefs) ? row.imageRefs.length : 0)
        + (Array.isArray(row.attachments) ? row.attachments.filter(a => a?.type === 'image').length : 0)
      base = 74 + Math.min(1200, Math.max(extraLines * 22, Math.ceil(len * 0.28))) + imgCount * 220
      break
    }
    case 'assistant': {
      const texts = Array.isArray(row.texts) ? row.texts : []
      const imgCount = Array.isArray(row.images) ? row.images.length : 0
      const hasThink = showThinking && ((row.activity?.length ?? 0) > 0 || Boolean(row.reasoning))
      if (texts.length === 0 && imgCount === 0 && !hasThink) return 0
      let chars = 0
      let extraLines = 0
      let mdImgs = 0
      for (const part of texts) {
        if (typeof part !== 'string' || part === '') continue
        chars += part.length
        extraLines += countLines(part) - 1
        const matches = part.match(MD_IMAGE_RE)
        if (matches) mdImgs += matches.length
      }
      const textH = chars > 0 ? Math.min(6000, Math.max(extraLines * 22, Math.ceil(chars * 0.34))) : 0
      base = 64 + textH + imgCount * 320 + mdImgs * 360 + (hasThink ? 40 : 0)
      break
    }
    case 'tool': base = 64; break
    case 'changes': base = 78; break
    case 'deliverables': {
      const files = Array.isArray(row.files) ? row.files : []
      let imgFiles = 0
      for (const f of files) {
        if (IMAGE_FILE_RE.test(f?.name || f?.path || '')) imgFiles += 1
      }
      base = 72 + imgFiles * 320
      break
    }
    case 'event-group': base = 34; break
    case 'event': base = 40; break
    case 'part-start': base = 44; break
    // Empty on most turns (`BtwTurnTail` / `LearningTurnTail` return null); non-empty rows self-measure on mount.
    case 'turn-tail': return 0
    default: base = 54; break
  }
  // Match `measureMountedSlice`, which stores `hPx + VIRTUAL_ROW_GAP_PX` for non-zero rows.
  return base > 0 ? base + VIRTUAL_ROW_GAP_PX : 0
}

function findOffsetIndex(offsets, target, upper = false) {
  let lo = 0
  let hi = offsets.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (upper ? offsets[mid] <= target : offsets[mid] < target) lo = mid + 1
    else hi = mid
  }
  return lo
}

// Upper bound: first index whose offset strictly exceeds `target`, so a run of
// zero-height rows sitting right at `target` never cuts off the visible row after them.
const findOffsetEndIndex = (offsets, target) => findOffsetIndex(offsets, target, true)

// Measures where offset 0 of the virtualized rows actually starts in scroller document
// coordinates, accounting for any non-virtual prefix siblings (e.g. `EarlierParts`).
export function computeVirtualOriginTop(scroller, flow) {
  if (!scroller || !flow) return 0
  if (typeof scroller.getBoundingClientRect !== 'function') return flow.offsetTop || 0
  const sr = scroller.getBoundingClientRect()
  const scrollTop = scroller.scrollTop || 0
  let prefixBottom = null
  for (let el = flow.firstElementChild; el; el = el.nextElementSibling) {
    if (el.getAttribute?.('data-bt-vspacer') === 'top') {
      const r = el.getBoundingClientRect()
      return Math.max(0, scrollTop + (r.top - sr.top))
    }
    if (el.hasAttribute?.('data-bt-vrow')) {
      if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) continue
      const r = el.getBoundingClientRect()
      if (r.height > 0 || r.width > 0) return Math.max(0, scrollTop + (r.top - sr.top))
      continue
    }
    if (el.classList?.contains('dsb-vspacer') || el.classList?.contains('dsb-vrow')) break
    if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) continue
    const r = el.getBoundingClientRect()
    if (r.height > 0 || r.width > 0) prefixBottom = r.bottom
  }
  if (prefixBottom !== null) return Math.max(0, scrollTop + (prefixBottom - sr.top) + VIRTUAL_ROW_GAP_PX)
  if (typeof flow.getBoundingClientRect === 'function') {
    const fr = flow.getBoundingClientRect()
    if (fr.height > 0 || fr.width > 0 || fr.top !== 0) {
      return Math.max(0, scrollTop + (fr.top - sr.top))
    }
  }
  return flow.offsetTop || 0
}

function sameMentionBotList(a, b) {
  if (a === b) return true
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]
    const y = b[i]
    if (x === y) continue
    if (!x || !y || x.id !== y.id || x.name !== y.name || x.sessionId !== y.sessionId
      || x.createdAt !== y.createdAt || x.mentionNames !== y.mentionNames
      || x.avatar?.shape !== y.avatar?.shape || x.avatar?.color !== y.avatar?.color || x.avatar?.image !== y.avatar?.image) {
      return false
    }
  }
  return true
}

const ATOMIC_ANCHOR_TAGS = new Set(['P', 'LI', 'BLOCKQUOTE', 'PRE', 'TABLE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BUTTON', 'IMG'])

function pickInnerAnchor(row, scrollerTop, scrollerBottom) {
  let container = row
  let best = null
  for (let depth = 0; depth < 8; depth += 1) {
    let first = null
    for (let el = container.firstElementChild; el; el = el.nextElementSibling) {
      if (typeof el.getBoundingClientRect !== 'function') continue
      if (el.getAttribute?.('aria-hidden') === 'true') continue
      const cls = typeof el.className === 'string' ? el.className : ''
      if (cls.includes('bt-utools') || cls.includes('dsb-dsh-user-actions') || cls.includes('dsb-dsh-asst-actions')) continue
      const r = el.getBoundingClientRect()
      if (r.height <= 0 || r.bottom <= scrollerTop || r.top >= scrollerBottom) continue
      first = { el, rect: r }
      break
    }
    if (!first) break
    best = first
    // Stop once we reach a block starting inside the viewport or an atomic leaf block
    // (paragraph/pending image wrapper) crossing the top edge, so images expanding below
    // the reading point inside the same block never push the reading point off-screen.
    if (first.rect.top >= scrollerTop - 1) return first
    const tag = typeof first.el.tagName === 'string' ? first.el.tagName.toUpperCase() : ''
    if (ATOMIC_ANCHOR_TAGS.has(tag) || first.el.hasAttribute?.('data-bt-img-pending')) return first
    container = first.el
  }
  return best
}

export function captureViewportAnchor(scroller, flow) {
  if (!scroller || !flow) return null
  const scrollerRect = scroller.getBoundingClientRect()
  const scrollerTop = scrollerRect.top
  const scrollerBottom = scrollerRect.bottom
  const scrollTop = scroller.scrollTop
  for (let child = flow.firstElementChild; child; child = child.nextElementSibling) {
    if (!child.hasAttribute('data-bt-vrow') && !child.classList?.contains('dsb-vrow') && !child.classList?.contains('bt-earlier')) continue
    const rect = child.getBoundingClientRect()
    if (rect.height > 0 && rect.bottom > scrollerTop && rect.top < scrollerBottom) {
      const rowViewportTop = rect.top - scrollerTop
      // When a tall virtual row (e.g. multiple images or a long reply) starts above the
      // viewport top, anchor to the first visible block inside it so intra-row image loads
      // above the viewport compensate scrollTop instead of shifting visible content down.
      const inner = rect.top < scrollerTop - 1 ? pickInnerAnchor(child, scrollerTop, scrollerBottom) : null
      const el = inner ? inner.el : child
      const viewportTop = inner ? (inner.rect.top - scrollerTop) : rowViewportTop
      return {
        el,
        docTop: scrollTop + viewportTop,
        viewportTop,
        scrollTop,
        scrollHeight: scroller.scrollHeight || 0,
        ...(inner ? { rowEl: child, rowDocTop: scrollTop + rowViewportTop, rowViewportTop } : {}),
      }
    }
  }
  return null
}

// Computes the remaining scrollTop adjustment needed to hold `anchor` visually steady.
// Combining `docDrift` (invariant under pure user scrolling) with `visualDrift` (zero when
// native Scroll Anchoring, `EarlierParts`, or browser clamping already shifted `scrollTop`)
// guarantees zero double-compensation and zero interference with manual scrolling.
export function computeAnchorDrift(anchor, scroller) {
  if (!anchor || !scroller) return 0
  const useEl = anchor.el?.isConnected
    ? { el: anchor.el, docTop: anchor.docTop, viewportTop: anchor.viewportTop }
    : (anchor.rowEl?.isConnected
      ? { el: anchor.rowEl, docTop: anchor.rowDocTop, viewportTop: anchor.rowViewportTop }
      : null)
  if (!useEl) return 0
  const scrollerTop = scroller.getBoundingClientRect().top
  const curViewportTop = useEl.el.getBoundingClientRect().top - scrollerTop
  const docDrift = (scroller.scrollTop + curViewportTop) - useEl.docTop
  if (Math.abs(docDrift) <= 0.5) return 0
  if (Number.isFinite(useEl.viewportTop)) {
    const visualDrift = curViewportTop - useEl.viewportTop
    if (Math.abs(visualDrift) <= 0.5 || Math.sign(visualDrift) !== Math.sign(docDrift)) return 0
    return Math.sign(docDrift) * Math.min(Math.abs(docDrift), Math.abs(visualDrift))
  }
  return docDrift
}

function isVisibleSessionRow(row, { classic, showThinking }) {
  if (!row || row.kind === 'part-start' || row.kind === 'turn-tail') return false
  if (!classic && (row.kind === 'compaction' || row.kind === 'context')) return false
  if (!classic && row.kind === 'tool' && !hasBotToolInTree(row.block)) return false
  if (row.kind === 'assistant') {
    return row.texts.length > 0
      || (row.images?.length ?? 0) > 0
      || (showThinking && (row.activity.length > 0 || row.reasoning !== ''))
  }
  return true
}

export function SessionTranscript({
  log, sessionId, parent, mode, ancestors, bot, roster, actions, classic = false, feed, readOnly = false, onOpenSubagent,
  useUi, useRoster, useWork, useTurnClock, useHeldCards,
  useBrowserHolds, useBrowserTabs, useBrowserPages, useComputer,
  thinkingAt, hasMore = false, quietSeq = -1, reloadEpoch = 0, forceFullMount = false,
  scrollerRef, following = true, followRef, beforeBreakFollowRef, reconcileAnchorRef,
  onDeferState, onTailHydrated, onProgrammaticScroll, registry = defaultSlots,
}) {
  // The memoized rows read `t()` at render time, so the language travels as a prop:
  // a switch re-renders them in the new language, and a stream chunk never changes it.
  const lang = useUiLanguage()
  const hasChatNodeSlot = useSlotEntries(registry, CHAT_NODE_SLOT).length > 0
  const rowParts = useMemo(() => {
    const parts = buildSessionRowParts(log, { roster, sessionId, classic })
    if (classic) return parts
    const committed = coalesceBotComputerRows(parts.committed)
    const live = coalesceBotComputerRows(parts.live)
    return committed === parts.committed && live === parts.live ? parts : { ...parts, committed, live }
  }, [log, roster, sessionId, classic])
  const showThinking = thinkingShown(roster?.prefs)
  const resolvedUseUi = fnOr(useUi, NO_OBJECT_HOOK)
  const visit = resolvedUseUi(state => state?.visits?.[sessionId])
  const firstUnreadIn = (rows) => {
    for (const row of rows) {
      if (row.kind === 'part-start' || row.kind === 'compaction' || row.kind === 'turn-tail' || row.kind === 'context') continue
      if (!isVisibleSessionRow(row, { classic: false, showThinking })) continue
      if (unseenSince(visit, row.time)) return row.key
    }
    return null
  }
  const committedFirstUnreadKey = useMemo(
    () => (classic || typeof visit?.seen !== 'number' ? null : firstUnreadIn(rowParts.committed)),
    [classic, visit?.seen, visit?.entered, rowParts.committed, showThinking],
  )
  const firstUnreadKey = useMemo(
    () => (committedFirstUnreadKey !== null || classic || typeof visit?.seen !== 'number'
      ? committedFirstUnreadKey
      : firstUnreadIn(rowParts.live)),
    [committedFirstUnreadKey, classic, visit?.seen, visit?.entered, rowParts.live, showThinking],
  )
  const displayCommitted = useMemo(
    () => compactSessionRows(rowParts.committed, {
      classic,
      roster,
      sessionId,
      showThinking,
      firstUnreadKey,
      separatorGapMs: SEPARATOR_GAP_MS,
    }),
    [rowParts.committed, classic, roster, sessionId, showThinking, firstUnreadKey],
  )
  const totalCommitted = displayCommitted.length

  // True bidirectional windowed virtualization for long Bot transcripts (#3002):
  // measures real rendered DOM heights (via commit + ResizeObserver) into `measuredHeightsRef`,
  // anchors scroll position to the first visible DOM element before/after window slides, and
  // keeps only rows near the viewport (plus generous overscan) mounted in the DOM.
  const measuredHeightsRef = useRef({ sessionId: null, map: new Map() })
  const pendingShrinkKeysRef = useRef(new Set())
  const heightsDirtyRef = useRef(false)
  const anchorRef = useRef(null)
  const prevHeadRef = useRef({ sessionId: null, firstKey: null, len: 0 })
  const lastObservedWidthRef = useRef(0)
  if (measuredHeightsRef.current.sessionId !== sessionId) {
    measuredHeightsRef.current = { sessionId, map: new Map() }
    pendingShrinkKeysRef.current = new Set()
    heightsDirtyRef.current = false
    anchorRef.current = null
    prevHeadRef.current = { sessionId, firstKey: null, len: 0 }
    lastObservedWidthRef.current = 0
  }
  const [heightTick, setHeightTick] = useState(0)
  const earlierPartsMountedRef = useRef(null)
  const [viewportMetrics, setViewportMetrics] = useState({ sessionId: null, scrollTop: 0, height: 0, flowTop: 0 })
  const activeMetrics = viewportMetrics.sessionId === sessionId
    ? viewportMetrics
    : { sessionId, scrollTop: 0, height: 0, flowTop: 0 }
  const canVirtualize = !classic
    && !forceFullMount
    && totalCommitted > VIRTUAL_THRESHOLD
    && Boolean(scrollerRef)
    && typeof requestAnimationFrame === 'function'
    && globalThis.IS_REACT_ACT_ENVIRONMENT !== true

  const measureFlowRowsRef = useRef(null)
  const scheduleSyncRef = useRef(null)
  const onProgrammaticScrollRef = useRef(onProgrammaticScroll)
  onProgrammaticScrollRef.current = onProgrammaticScroll
  const wasFollowingRef = useRef(following)
  const followingRef = useRef(following)
  followingRef.current = following
  const isLiveFollowingRef = useRef(false)
  isLiveFollowingRef.current = following && rowParts.live.length > 0
  const applyScrollDrift = useCallback((scroller, drift) => {
    const beforeTop = scroller.scrollTop
    scroller.scrollTop = beforeTop + drift
    const applied = scroller.scrollTop - beforeTop
    if (applied !== 0) {
      noteScrollTop(scroller)
      onProgrammaticScrollRef.current?.(applied)
    }
  }, [])
  const isFollowingTail = (scroller) => (followRef
    ? followRef.current === true
    : (followingRef.current || scroller?.getAttribute?.('data-bt-following-tail') === 'true'))
  useEffect(() => {
    if (!canVirtualize) return undefined
    const scroller = scrollerRef?.current
    if (!scroller) return undefined
    const flow = scroller.querySelector('[data-bt-flow]')
    let rafId = 0
    const anchorAlive = (a) => Boolean(a && (a.el?.isConnected || a.rowEl?.isConnected))
    const reconcileAnchorDrift = () => {
      const atEnd = Math.max(0, scroller.scrollHeight - scroller.clientHeight) - scroller.scrollTop <= 1
      if (!isFollowingTail(scroller) && anchorAlive(anchorRef.current)) {
        const drift = computeAnchorDrift(anchorRef.current, scroller)
        if (Math.abs(drift) > 0.5 && (!atEnd || drift < -0.5)) {
          applyScrollDrift(scroller, drift)
          anchorRef.current = captureViewportAnchor(scroller, flow)
          return true
        }
        const curScrollHeight = scroller.scrollHeight || 0
        if (Number.isFinite(anchorRef.current.scrollHeight) && Math.abs(curScrollHeight - anchorRef.current.scrollHeight) > 1) {
          anchorRef.current = captureViewportAnchor(scroller, flow)
        }
      }
      return false
    }
    const sync = () => {
      reconcileAnchorDrift()
      // Re-measure rows whose shrink was deferred while `[data-bt-img-pending]` was mounted
      // before clearing `rafId`, so `measureMountedSlice()` does not enqueue a redundant rAF.
      if (pendingShrinkKeysRef.current.size > 0) measureFlowRowsRef.current?.()
      rafId = 0
      const nextHeight = scroller.clientHeight || 0
      const nextTop = scroller.scrollTop || 0
      const nextFlowTop = flow ? computeVirtualOriginTop(scroller, flow) : 0
      const bumpHeights = heightsDirtyRef.current
      heightsDirtyRef.current = false
      const followingNow = isFollowingTail(scroller)
      if (!followingNow) anchorRef.current = captureViewportAnchor(scroller, flow)
      setViewportMetrics((prev) => (
        prev.sessionId === sessionId
          && (followingNow || Math.abs(prev.scrollTop - nextTop) < 80)
          && Math.abs(prev.height - nextHeight) < 16
          && Math.abs(prev.flowTop - nextFlowTop) < 16
          ? prev
          : { sessionId, scrollTop: nextTop, height: nextHeight, flowTop: nextFlowTop }
      ))
      if (bumpHeights) setHeightTick(tick => tick + 1)
    }
    const schedule = () => {
      if (rafId !== 0) return
      rafId = requestAnimationFrame(sync)
    }
    scheduleSyncRef.current = schedule
    const onFlowResize = () => {
      const nextWidth = scroller.clientWidth || 0
      const widthChanged = lastObservedWidthRef.current > 0 && Math.abs(nextWidth - lastObservedWidthRef.current) > 1
      if (nextWidth > 0) lastObservedWidthRef.current = nextWidth
      reconcileAnchorDrift()
      if (!isLiveFollowingRef.current || widthChanged) measureFlowRowsRef.current?.()
      schedule()
    }
    const onMediaSettled = (event) => {
      if (event?.target?.tagName === 'IMG') {
        measureFlowRowsRef.current?.()
        schedule()
      }
    }
    const onScrollerScroll = () => {
      // Only read layout when an anchor is active; refreshing immediately (before rAF) ensures
      // a pre-rAF ResizeObserver expansion on a newly revealed row anchors to that row instead of
      // compensating it offscreen.
      const anchor = anchorRef.current
      if (anchorAlive(anchor)) {
        const curScrollHeight = scroller.scrollHeight || 0
        const curTop = scroller.scrollTop || 0
        const curEnd = Math.max(0, curScrollHeight - (scroller.clientHeight || 0))
        if (isFollowingTail(scroller) && curEnd - curTop <= 1 && curTop > anchor.scrollTop + 0.5) {
          anchorRef.current = null
        } else if (!Number.isFinite(anchor.scrollHeight) || Math.abs(curScrollHeight - anchor.scrollHeight) <= 1) {
          if (Math.abs(curTop - anchor.scrollTop) > 0.5) {
            const next = captureViewportAnchor(scroller, flow)
            if (next) {
              anchorRef.current = next
            } else {
              anchor.scrollTop = curTop
              anchor.viewportTop = anchor.docTop - curTop
              if (Number.isFinite(anchor.rowDocTop)) anchor.rowViewportTop = anchor.rowDocTop - curTop
            }
          }
        } else if (Math.abs(computeAnchorDrift(anchor, scroller)) <= 0.5) {
          anchorRef.current = captureViewportAnchor(scroller, flow)
        }
      }
      schedule()
    }
    const captureBreakAnchor = () => {
      anchorRef.current = captureViewportAnchor(scroller, flow)
    }
    if (beforeBreakFollowRef) beforeBreakFollowRef.current = captureBreakAnchor
    if (reconcileAnchorRef) reconcileAnchorRef.current = reconcileAnchorDrift
    sync()
    scroller.addEventListener('scroll', onScrollerScroll, { passive: true })
    if (flow) {
      flow.addEventListener('load', onMediaSettled, { capture: true, passive: true })
      flow.addEventListener('error', onMediaSettled, { capture: true, passive: true })
    }
    let ro = null
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(onFlowResize)
      ro.observe(scroller)
      if (flow) ro.observe(flow)
    }
    return () => {
      if (scheduleSyncRef.current === schedule) scheduleSyncRef.current = null
      if (beforeBreakFollowRef?.current === captureBreakAnchor) beforeBreakFollowRef.current = null
      if (reconcileAnchorRef?.current === reconcileAnchorDrift) reconcileAnchorRef.current = null
      scroller.removeEventListener('scroll', onScrollerScroll)
      if (flow) {
        flow.removeEventListener('load', onMediaSettled, { capture: true })
        flow.removeEventListener('error', onMediaSettled, { capture: true })
      }
      ro?.disconnect()
      if (rafId !== 0) cancelAnimationFrame(rafId)
    }
  }, [canVirtualize, scrollerRef, sessionId, following, followRef, beforeBreakFollowRef, reconcileAnchorRef, applyScrollDrift])

  const virtualActive = canVirtualize && activeMetrics.height > 0
  useLayoutEffect(() => {
    const scroller = scrollerRef?.current
    if (!scroller || !virtualActive) return undefined
    scroller.setAttribute('data-bt-virtual', '')
    return () => { scroller.removeAttribute('data-bt-virtual') }
  }, [scrollerRef, virtualActive])
  const virtualLayout = useMemo(() => {
    if (!virtualActive) return null
    const rows = displayCommitted
    const n = rows.length
    const measured = measuredHeightsRef.current.map
    const offsets = new Float64Array(n + 1)
    let acc = 0
    for (let i = 0; i < n; i += 1) {
      offsets[i] = acc
      const est = estimateCommittedRowHeight(rows[i], { classic, showThinking })
      const real = measured.get(rows[i].key)
      acc += real !== undefined ? real : est
    }
    offsets[n] = acc
    const vh = activeMetrics.height
    // Count visible (non-zero-height) rows for the minimum window floor so long runs of
    // silent tool calls never collapse the mounted tail to a couple of visible messages.
    let maxStart = 0
    let tailVisible = 0
    for (let i = n - 1; i >= 0; i -= 1) {
      if (offsets[i + 1] > offsets[i]) {
        tailVisible += 1
        if (tailVisible >= VIRTUAL_MIN_ROWS) { maxStart = i; break }
      }
    }
    const maxTop = Math.max(0, acc - vh - VIRTUAL_OVERSCAN_PX)
    let start = 0
    let end = n
    let livePrependDelta = 0
    if (following) {
      start = Math.max(0, Math.min(maxStart, findOffsetIndex(offsets, maxTop) - 1))
      end = n
    } else {
      // Shift the window down on the exact commit render where older rows are prepended at the
      // head, keeping the previously visible slice mounted and anchored across `keep.current`.
      const prevHead = prevHeadRef.current
      if (
        prevHead.sessionId === sessionId
        && prevHead.firstKey !== null
        && n > prevHead.len
        && rows[0]?.key !== prevHead.firstKey
      ) {
        const searchLimit = Math.min(n, n - prevHead.len + 2)
        for (let i = 1; i < searchLimit; i += 1) {
          if (rows[i]?.key === prevHead.firstKey) {
            livePrependDelta = offsets[i]
            break
          }
        }
      }
      // On the first render after breaking follow (`true -> false`) or when `measuredHeightsRef`
      // was mutated before `sync()` flushed `viewportMetrics`, read live scrollTop and virtual
      // origin together so `relScroll` and `offsets` stay in the same coordinate frame.
      const needsLiveMetrics = wasFollowingRef.current || heightsDirtyRef.current
      const scroller = scrollerRef?.current
      const liveFlow = needsLiveMetrics && scroller ? scroller.querySelector?.('[data-bt-flow]') : null
      const effectiveTop = needsLiveMetrics
        ? (scroller?.scrollTop ?? Math.max(0, acc - vh))
        : activeMetrics.scrollTop
      const effectiveFlowTop = liveFlow ? computeVirtualOriginTop(scroller, liveFlow) : activeMetrics.flowTop
      const relScroll = Math.max(0, effectiveTop - effectiveFlowTop) + livePrependDelta
      const top = Math.min(maxTop, Math.max(0, relScroll - VIRTUAL_OVERSCAN_PX))
      const bottom = relScroll + vh + VIRTUAL_OVERSCAN_PX
      start = Math.max(0, Math.min(maxStart, findOffsetIndex(offsets, top) - 1))
      let minEnd = start
      let sliceVisible = 0
      for (let i = start; i < n; i += 1) {
        minEnd = i + 1
        if (offsets[i + 1] > offsets[i]) {
          sliceVisible += 1
          if (sliceVisible >= VIRTUAL_MIN_ROWS) break
        }
      }
      end = Math.min(n, Math.max(minEnd, findOffsetEndIndex(offsets, bottom) + 1))
    }
    return {
      start,
      end,
      topPx: offsets[start],
      bottomPx: Math.max(0, acc - offsets[end]),
      totalPx: acc,
      livePrependDelta,
    }
  }, [sessionId, virtualActive, displayCommitted, classic, showThinking, activeMetrics.height, activeMetrics.scrollTop, activeMetrics.flowTop, following, heightTick])

  // Idle-chunked tail-first mount fallback for short/classic/non-virtualized transcripts.
  const [tailWindow, setTailWindow] = useState({ sessionId: null, count: TAIL_MOUNT_SIZE })
  const rawMountedCount = tailWindow.sessionId === sessionId ? tailWindow.count : TAIL_MOUNT_SIZE
  const hydrated = virtualActive || forceFullMount || rawMountedCount === Infinity || (totalCommitted > 0 && totalCommitted <= TAIL_MOUNT_THRESHOLD)
  const mountedCount = hydrated ? Infinity : rawMountedCount
  const deferHead = !virtualActive
    && !hydrated
    && totalCommitted > TAIL_MOUNT_THRESHOLD
    && mountedCount < totalCommitted
    && typeof requestAnimationFrame === 'function'
    && globalThis.IS_REACT_ACT_ENVIRONMENT !== true
  const prevTopRef = useRef({ sessionId: null, start: 0, topPx: 0 })
  const measureMountedSlice = useCallback(() => {
    if (!virtualActive) {
      pendingShrinkKeysRef.current.clear()
      return
    }
    const flow = scrollerRef?.current?.querySelector?.('[data-bt-flow]')
    if (!flow) {
      pendingShrinkKeysRef.current.clear()
      return
    }
    const map = measuredHeightsRef.current.map
    const nextPending = new Set()
    let changed = false
    for (let el = flow.firstElementChild; el; el = el.nextElementSibling) {
      const key = el.getAttribute('data-bt-vrow')
      if (!key) continue
      const hPx = el.getBoundingClientRect().height
      const nextH = hPx > 0 ? hPx + VIRTUAL_ROW_GAP_PX : 0
      const prevH = map.get(key)
      // Do not overwrite a previously measured full height with a smaller loading-placeholder
      // height while async images inside this remounted row are still loading; retain only
      // currently mounted deferred keys so unmounted rows never leak into `sync()`.
      if (prevH !== undefined && nextH < prevH && el.querySelector?.('[data-bt-img-pending]') !== null) {
        nextPending.add(key)
        continue
      }
      if (prevH === undefined || Math.abs(prevH - nextH) > 2) {
        map.set(key, nextH)
        changed = true
      }
    }
    pendingShrinkKeysRef.current = nextPending
    if (changed) {
      heightsDirtyRef.current = true
      scheduleSyncRef.current?.()
    }
  }, [virtualActive, scrollerRef])
  measureFlowRowsRef.current = measureMountedSlice
  useLayoutEffect(() => {
    wasFollowingRef.current = following
    // Run `onTailHydrated` first so `dmChat.loadEarlier` (`keep.current`) restores scrollTop
    // before we decide whether to apply anchor drift or capture a fresh post-commit anchor.
    const keepRestored = typeof onTailHydrated === 'function' && onTailHydrated() === true
    if (virtualActive) {
      const scroller = scrollerRef?.current
      const flow = scroller?.querySelector?.('[data-bt-flow]')
      const prevTop = prevTopRef.current
      const topChanged = prevTop.sessionId === sessionId
        && (prevTop.start !== virtualLayout.start || Math.abs(prevTop.topPx - virtualLayout.topPx) > 0.5)
      const followingNow = isFollowingTail(scroller)
      const atEnd = !topChanged && scroller
        && Math.max(0, scroller.scrollHeight - scroller.clientHeight) - scroller.scrollTop <= 1
      const hasAnchor = anchorRef.current && (anchorRef.current.el?.isConnected || anchorRef.current.rowEl?.isConnected)
      if (!keepRestored && !followingNow && scroller && hasAnchor) {
        const drift = computeAnchorDrift(anchorRef.current, scroller)
        if (Math.abs(drift) > 0.5 && (!atEnd || drift < -0.5)) {
          applyScrollDrift(scroller, drift)
        }
      }
      if (virtualLayout.livePrependDelta > 0 && scroller) {
        const curTop = scroller.scrollTop || 0
        const curH = scroller.clientHeight || 0
        const curFlowTop = flow ? computeVirtualOriginTop(scroller, flow) : 0
        setViewportMetrics(prev => (
          prev.sessionId === sessionId
            && Math.abs(prev.scrollTop - curTop) < 1
            && Math.abs(prev.height - curH) < 1
            && Math.abs(prev.flowTop - curFlowTop) < 1
            ? prev
            : { sessionId, scrollTop: curTop, height: curH, flowTop: curFlowTop }
        ))
      }
      prevTopRef.current = { sessionId, start: virtualLayout.start, topPx: virtualLayout.topPx }
      measureMountedSlice()
      anchorRef.current = !followingNow && scroller && flow ? captureViewportAnchor(scroller, flow) : null
    }
    prevHeadRef.current = { sessionId, firstKey: displayCommitted[0]?.key ?? null, len: totalCommitted }
  }, [mountedCount, deferHead, onTailHydrated, virtualActive, following, followRef, scrollerRef, sessionId, displayCommitted, totalCommitted, virtualLayout?.start, virtualLayout?.end, virtualLayout?.topPx, virtualLayout?.livePrependDelta, measureMountedSlice, applyScrollDrift])
  useEffect(() => {
    if (hydrated && rawMountedCount !== Infinity) {
      setTailWindow({ sessionId, count: Infinity })
      return undefined
    }
    if (!deferHead) return undefined
    let cancelled = false
    let idleId = null
    let timerId = null
    const step = () => {
      if (cancelled) return
      startTransition(() => {
        setTailWindow((prev) => {
          const base = prev.sessionId === sessionId ? prev.count : TAIL_MOUNT_SIZE
          const next = base + TAIL_HYDRATE_BATCH
          return { sessionId, count: next >= totalCommitted ? Infinity : next }
        })
      })
    }
    // Wait one short beat past the first two paint frames so initial open & rapid switching
    // finish cleanly before background idle hydration starts filling above-the-fold history.
    timerId = setTimeout(() => {
      timerId = null
      if (cancelled) return
      if (typeof requestIdleCallback === 'function') {
        idleId = requestIdleCallback(step, { timeout: 600 })
      } else {
        step()
      }
    }, 60)
    return () => {
      cancelled = true
      if (timerId !== null) clearTimeout(timerId)
      if (idleId !== null && typeof cancelIdleCallback === 'function') cancelIdleCallback(idleId)
    }
  }, [deferHead, hydrated, rawMountedCount, sessionId, mountedCount, totalCommitted])
  const { visibleCommitted, sliceSpeakers, slicePrevTime, slicePrevWasUser } = useMemo(() => {
    const start = virtualActive
      ? virtualLayout.start
      : (deferHead ? Math.max(0, displayCommitted.length - mountedCount) : 0)
    const end = virtualActive ? virtualLayout.end : displayCommitted.length
    if (start === 0 && end === displayCommitted.length) {
      return { visibleCommitted: displayCommitted, sliceSpeakers: EMPTY_SPEAKERS, slicePrevTime: undefined, slicePrevWasUser: false }
    }
    const { speakers, prevTime, prevWasUser } = scanRowMeta(displayCommitted, start, classic, showThinking)
    return {
      visibleCommitted: displayCommitted.slice(start, end),
      sliceSpeakers: speakers,
      slicePrevTime: prevTime,
      slicePrevWasUser: prevWasUser,
    }
  }, [virtualActive, virtualLayout?.start, virtualLayout?.end, deferHead, displayCommitted, mountedCount, showThinking, classic])
  const subagentProjection = log?.projections?.values?.subagentCatalog
  const subagentCatalog = useMemo(
    () => resolveSubagentCatalog({
      events: log?.events,
      projections: subagentProjection === undefined ? null : { values: { subagentCatalog: subagentProjection } },
    }),
    [log?.events, subagentProjection],
  )
  const loadImage = useCallback(
    (attachmentId, options) => loadAttachmentImage(sessionId, attachmentId, { parent, mode, ancestors, preview: options?.preview ?? true }),
    [sessionId, parent, mode, ancestors],
  )
  const turnFacts = useMemo(() => extractTurnFacts(log?.events, { roster, sessionId, classic }), [log?.events, roster, sessionId, classic])
  const turnSig = useMemo(() => turnFactsSignature(turnFacts), [turnFacts])
  const turnFactsRef = useRef(turnFacts)
  turnFactsRef.current = turnFacts
  const safeRoster = useMemo(() => ({
    bots: [], rooms: [], byId: {}, roomsById: {}, exchangeTurns: {}, ...roster,
  }), [roster])
  const fallbackUseRoster = useCallback(selector => selector(safeRoster), [safeRoster])
  const resolvedUseRoster = fnOr(useRoster, fallbackUseRoster)
  const resolvedUseWork = fnOr(useWork, NO_WORK_HOOK)
  const resolvedUseHeldCards = fnOr(useHeldCards, NO_HELD_CARDS_HOOK)
  const resolvedUseBrowserHolds = fnOr(useBrowserHolds, NO_OBJECT_HOOK)
  const resolvedUseBrowserTabs = fnOr(useBrowserTabs, NO_OBJECT_HOOK)
  const resolvedUseBrowserPages = fnOr(useBrowserPages, NO_OBJECT_HOOK)
  const resolvedUseComputer = fnOr(useComputer, NO_OBJECT_HOOK)
  // Sync turn facts (`{ turns, openTurn }`) only when turn boundaries actually change so
  // non-turn streaming events do not fan out re-renders across every turn tail.
  useEffect(() => {
    if (typeof actions?.noteTurnFacts !== 'function' || !sessionId) return undefined
    actions.noteTurnFacts(sessionId, turnFactsRef.current)
    return undefined
  }, [turnSig, sessionId, actions])
  useEffect(() => () => {
    if (typeof actions?.noteTurnFacts === 'function' && sessionId) actions.noteTurnFacts(sessionId, null)
  }, [sessionId, actions])
  // Sync turn start/end timestamps straight from `log.events` so `FailureCell` settles as
  // soon as a Retry turn starts, even before the new turn emits any assistant text. A
  // stream chunk replaces neither the events array nor any committed row (the cache in
  // session-transcript.js), and writing rows carry no time, so when the events array is
  // the same one the effect already noted there is nothing new to note and it skips.
  const notedEventsRef = useRef(null)
  useEffect(() => {
    if (typeof actions?.noteTurnTime !== 'function') return
    const prev = notedEventsRef.current
    if (log?.events !== undefined
      && prev !== null
      && prev.events === log.events
      && prev.sessionId === sessionId
      && prev.noteTurnTime === actions.noteTurnTime) return
    notedEventsRef.current = { events: log?.events ?? null, sessionId, noteTurnTime: actions.noteTurnTime }
    for (const event of Array.isArray(log?.events) ? log.events : []) {
      const turn = event?.data?.turn
      if (!Number.isInteger(turn) || !Number.isFinite(event.time)) continue
      if (event.type === 'turn/start') actions.noteTurnTime(sessionId, turn, 'first', event.time)
      else if (event.type === 'turn/end') actions.noteTurnTime(sessionId, turn, 'end', event.time)
    }
    for (const row of rowParts.committed) {
      if (Number.isInteger(row.turn) && Number.isFinite(row.time)) {
        actions.noteTurnTime(sessionId, row.turn, 'first', row.time)
      }
    }
  }, [log?.events, rowParts.committed, sessionId, actions])

  const selfId = bot?.id ?? sessionId
  const cwd = log?.header?.cwd
  const canLoadEarlierParts = typeof actions?.earlier === 'function'
  const hasPartStart = useMemo(() => rowParts.committed.some(row => row.kind === 'part-start'), [rowParts.committed])
  const scopeTarget = (target, extra) => (typeof target === 'string'
    ? { path: target, sessionId, ...extra }
    : { ...target, sessionId: target?.sessionId ?? sessionId, ...extra })
  const openSessionFile = useMemo(
    () => (typeof actions?.openFile === 'function' ? target => actions.openFile(scopeTarget(target)) : undefined),
    [actions, sessionId],
  )
  const revealSessionFolder = useMemo(() => (typeof actions?.revealFolder === 'function'
    ? target => actions.revealFolder(scopeTarget(target))
    : openSessionFile ? target => openSessionFile(scopeTarget(target, { isDir: true })) : undefined), [actions, sessionId, openSessionFile])

  // Build per-turn delivered file maps from committed `log.events` (not `rows`) so stream
  // chunks keep identical Map references and never invalidate memoized committed rows.
  const turnFileMentions = useMemo(() => {
    const byTurn = new Map()
    for (const item of Array.isArray(log?.events) ? log.events : []) {
      if (item?.type !== 'deliverables/presented' || !Array.isArray(item.data?.files)) continue
      const key = item.data?.turn ?? 'none'
      let map = byTurn.get(key)
      if (!map) { map = new Map(); byTurn.set(key, map) }
      for (const file of item.data.files) {
        if (!file?.path) continue
        const entry = { path: file.path, display: file.path }
        map.set(file.path, entry)
        const base = String(file.path).split(/[\\/]/).filter(Boolean).at(-1)
        if (base && !map.has(base)) map.set(base, entry)
      }
    }
    return byTurn
  }, [log?.events])

  // Classic Agent reply feedback (strictly top-level Classic sessions; read-only child subagent views never show rating controls).
  const feedbackEnabled = Boolean(classic && !readOnly && !parent)
  const feedback = useSessionFeedback(sessionId, feedbackEnabled)
  const { retract: retractFeedback, submit: submitFeedback } = feedback
  const [feedbackDraft, setFeedbackDraft] = useState(null)
  const [feedbackError, setFeedbackError] = useState('')
  const [confirmedFeedbackId, setConfirmedFeedbackId] = useState(null)
  const confirmTimerRef = useRef(0)
  useEffect(() => {
    setFeedbackDraft(null)
    setFeedbackError('')
    setConfirmedFeedbackId(null)
    if (confirmTimerRef.current) {
      clearTimeout(confirmTimerRef.current)
      confirmTimerRef.current = 0
    }
  }, [sessionId, feedbackEnabled])
  useEffect(() => () => {
    if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current)
  }, [])
  const handleSelectFeedback = useCallback((messageId, rating) => {
    setFeedbackError('')
    setFeedbackDraft({ messageId, rating })
  }, [])
  const handleRetractFeedback = useCallback(async (messageId) => {
    const res = await retractFeedback(messageId)
    if (res?.ok) setConfirmedFeedbackId(prev => (prev === messageId ? null : prev))
    else if (res?.message) actions?.notice?.(res.message)
  }, [retractFeedback, actions])
  const handleSubmitFeedback = useCallback(async ({ messageId, rating, category, note }) => {
    setFeedbackError('')
    const res = await submitFeedback(messageId, { rating, category, note })
    if (res?.ok) {
      setFeedbackDraft(null)
      setConfirmedFeedbackId(messageId)
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current)
      confirmTimerRef.current = setTimeout(() => {
        confirmTimerRef.current = 0
        setConfirmedFeedbackId(prev => (prev === messageId ? null : prev))
      }, 2500)
    } else if (res?.message) {
      setFeedbackError(res.message)
    }
  }, [submitFeedback])

  const stableMentionBotsRef = useRef([])
  const earlierMentionBots = useMemo(() => {
    const next = Array.isArray(roster?.bots) ? mentionableBots(roster, sessionId) : []
    if (sameMentionBotList(stableMentionBotsRef.current, next)) return stableMentionBotsRef.current
    stableMentionBotsRef.current = next
    return next
  }, [roster, sessionId])
  const renderEarlierUserText = useCallback(({ text, fullText, time, mentionRefs, revealedSecrets, onToggleSecret }) => h(UserMessageText, {
    text,
    fullText,
    time,
    mentionRefs,
    bots: earlierMentionBots,
    revealedSecrets,
    onToggleSecret,
    onOpenBot: actions?.openSession,
    onOpenFile: openSessionFile,
    onRevealFolder: revealSessionFolder,
  }), [earlierMentionBots, actions, openSessionFile, revealSessionFolder])
  const renderEarlierDeliverables = useCallback(row => h(DeliverablesRow, {
    row,
    sessionId: row.sessionId,
    onOpenFile: openSessionFile && (path => openSessionFile({ path, sessionId: row.sessionId })),
    lang,
  }), [openSessionFile, lang])

  const renderEarlierUserAttachments = useCallback((row) => {
    const blocks = [
      ...(Array.isArray(row?.imageRefs) ? row.imageRefs.map(ref => ({ type: 'image', attachment: ref })) : []),
      ...(Array.isArray(row?.fileRefs) ? row.fileRefs.map(ref => ({ type: 'file', attachment: ref })) : []),
    ]
    if (blocks.length === 0) return null
    return h(UserAttachments, { attachments: blocks, sessionId: row?.sessionId ?? sessionId })
  }, [sessionId])

  // `bot.parts` holds only earlier segments (host/channel.js), not current `bot.sessionId`.
  // Wait until the opening snapshot lands (`log.header !== null`) before mounting EarlierParts
  // so we never issue wasted RPCs while loading or duplicate a snapshot's `part-start`.
  // Once mounted for this session, keep EarlierParts mounted so scrolling back down does not discard it.
  if ((!virtualActive || virtualLayout.start === 0) && log?.header !== null && !hasMore && !hasPartStart && canLoadEarlierParts && (bot?.parts?.length ?? 0) > 0) {
    earlierPartsMountedRef.current = sessionId
  }
  const showTopEarlierParts = !deferHead && (!virtualActive || virtualLayout.start === 0 || earlierPartsMountedRef.current === sessionId) && log?.header !== null && !hasMore && !hasPartStart && canLoadEarlierParts && (bot?.parts?.length ?? 0) > 0
  const visibleRowCount = useMemo(() => {
    let count = 0
    for (const list of [rowParts.committed, rowParts.live, rowParts.pendingInbox]) {
      for (const row of list) if (isVisibleSessionRow(row, { classic, showThinking })) count += 1
    }
    return count
  }, [rowParts.committed, rowParts.live, rowParts.pendingInbox, classic, showThinking])
  if (typeof onDeferState === 'function') {
    onDeferState(deferHead, virtualActive ? (virtualLayout.end - virtualLayout.start) : mountedCount, visibleRowCount, showTopEarlierParts || hasPartStart)
  }
  const { speakers: committedSpeakers, prevTime: committedLastTime, prevWasUser: committedLastWasUser } = useMemo(
    () => scanRowMeta(displayCommitted, displayCommitted.length, classic, showThinking),
    [displayCommitted, classic, showThinking],
  )
  const finalAssistantKeyByTurn = useMemo(() => {
    if (!classic) return null
    const map = new Map()
    for (const row of rowParts.committed) {
      if (row.kind !== 'assistant' || !Number.isInteger(row.turn) || row.streaming) continue
      if (row.texts.length === 0 && (row.images?.length ?? 0) === 0) continue
      if (typeof row.messageId === 'string' && row.messageId !== '') {
        map.set(row.turn, row.key)
      }
    }
    return map
  }, [classic, rowParts.committed])
  const toolActions = useMemo(() => {
    const rawShot = typeof actions?.computerShot === 'function' ? actions.computerShot : null
    // Prefer durable session attachment reads so persisted `cua` screenshots survive restart,
    // falling back to the host's in-memory `computer-shot` buffer for live captures.
    const computerShot = async (id) => {
      try {
        const dataUrl = await loadImage(id)
        if (dataUrl) return { dataUrl }
      } catch { /* fall through to live computer-shot buffer */ }
      if (rawShot) {
        try {
          const live = await rawShot(id)
          if (live?.dataUrl) return live
        } catch { /* unavailable */ }
      }
      return null
    }
    return {
      ...actions,
      ...(typeof actions?.noteLive === 'function' ? {} : { noteLive() {} }),
      computerShot,
    }
  }, [actions, loadImage])
  useEffect(() => {
    if (classic || !sessionId || typeof actions?.noteTurnTime !== 'function') return
    for (const row of rowParts.committed) {
      if (row.kind === 'part-start' || row.kind === 'compaction' || row.kind === 'turn-tail') continue
      if (Number.isFinite(row.time)) actions.noteTurnTime(sessionId, row.turn ?? row.key, 'first', row.time)
    }
  }, [classic, sessionId, rowParts.committed, actions])
  const tailReplyRef = useRef({ sessionId: null, maxSeq: null, reloadEpoch: 0 })
  useEffect(() => {
    if (classic || !sessionId || typeof actions?.noteReplyArrival !== 'function') return
    const { next, added } = advanceReplyWatermark(tailReplyRef.current, sessionId, log?.header !== null, rowParts.committed, {
      cursor: log?.cursor,
      floorSeq: quietSeq,
      reloadEpoch,
    })
    tailReplyRef.current = next
    if (added > 0) actions.noteReplyArrival(sessionId, added)
  }, [classic, sessionId, log?.header, log?.cursor, quietSeq, reloadEpoch, rowParts.committed, actions])

  const earlierPartsProps = useMemo(() => ({
    sessionId,
    roster,
    actions,
    openFile: openSessionFile,
    useUi: resolvedUseUi,
    renderUserAttachments: renderEarlierUserAttachments,
    renderUserText: renderEarlierUserText,
    renderDeliverables: renderEarlierDeliverables,
    wrapBotReply: wrapEarlierBotReply,
  }), [sessionId, roster, actions, openSessionFile, resolvedUseUi, renderEarlierUserAttachments, renderEarlierUserText, renderEarlierDeliverables])
  const baseRowProps = useMemo(() => ({
    canLoadEarlierParts, firstUnreadKey, finalAssistantKeyByTurn, sessionId, bot, roster, mentionBots: earlierMentionBots, actions, toolActions, classic, useUi, useRoster, useTurnClock, registry, hasChatNodeSlot, lang,
    resolvedUseRoster, resolvedUseUi, resolvedUseWork, resolvedUseHeldCards,
    resolvedUseBrowserHolds, resolvedUseBrowserTabs, resolvedUseBrowserPages, resolvedUseComputer,
    selfId, cwd, showThinking,
    openSessionFile, revealSessionFolder, turnFileMentions, feedback, confirmedFeedbackId,
    onSelectFeedback: handleSelectFeedback, onRetractFeedback: handleRetractFeedback, earlierPartsProps,
    parent, mode, ancestors, safeRoster, loadImage, feed, readOnly, subagentCatalog, onOpenSubagent,
  }), [
    canLoadEarlierParts, firstUnreadKey, finalAssistantKeyByTurn, sessionId, bot, roster, earlierMentionBots, actions, toolActions, classic, useUi, useRoster, useTurnClock, registry, hasChatNodeSlot, lang,
    resolvedUseRoster, resolvedUseUi, resolvedUseWork, resolvedUseHeldCards,
    resolvedUseBrowserHolds, resolvedUseBrowserTabs, resolvedUseBrowserPages, resolvedUseComputer,
    selfId, cwd, showThinking,
    openSessionFile, revealSessionFolder, turnFileMentions, feedback, confirmedFeedbackId,
    handleSelectFeedback, handleRetractFeedback, earlierPartsProps,
    parent, mode, ancestors, safeRoster, loadImage, feed, readOnly, subagentCatalog, onOpenSubagent,
  ])
  const rowProps = { ...baseRowProps, thinkingAt }

  const classicSettledCacheRef = useRef({ source: null, len: -1, settled: null })
  const classicSplit = useMemo(() => {
    if (!classic) return null
    const split = splitClassicTrailingOpenTurn(visibleCommitted, rowParts.live)
    const cache = classicSettledCacheRef.current
    if (cache.source === visibleCommitted && cache.len === split.settled.length && cache.settled !== null) {
      return { settled: cache.settled, trailing: split.trailing }
    }
    classicSettledCacheRef.current = { source: visibleCommitted, len: split.settled.length, settled: split.settled }
    return split
  }, [classic, visibleCommitted, rowParts.live])
  const committedTargetRows = classic ? classicSplit.settled : visibleCommitted

  // Committed and live rows must be siblings in one keyed list: a live tool call that
  // commits keeps the same component instance instead of unmounting into another subtree.
  // The committed elements are memoized without `thinkingAt`, so stream chunks and
  // reasoning clocks never repaint finished history.
  const committedElements = useMemo(() => (classic ? renderClassicGroupedRows : renderTranscriptRows)({
    ...baseRowProps,
    thinkingAt: undefined,
    rows: committedTargetRows,
    initialSpeakers: sliceSpeakers,
    initialPrevTime: slicePrevTime,
    initialPrevWasUser: slicePrevWasUser,
    wrapVirtualRow: virtualActive ? 'committed' : null,
  }), [baseRowProps, virtualActive, committedTargetRows, sliceSpeakers, slicePrevTime, slicePrevWasUser])
  const liveElements = classic
    ? (classicSplit.trailing.length === 0 && rowParts.live.length === 0
      ? []
      : renderClassicGroupedRows({
        ...rowProps,
        rows: [...classicSplit.trailing, ...rowParts.live],
        initialSpeakers: committedSpeakers,
      }))
    : (rowParts.live.length === 0
      ? []
      : renderTranscriptRows({
        ...rowProps,
        rows: rowParts.live,
        initialSpeakers: committedSpeakers,
        initialPrevWasUser: committedLastWasUser,
        wrapVirtualRow: virtualActive ? 'live' : null,
      }))
  const topSpacerPx = virtualActive && virtualLayout.start > 0
    ? Math.max(0, Math.round(virtualLayout.topPx) - VIRTUAL_ROW_GAP_PX)
    : 0
  const topSpacer = topSpacerPx > 0
    ? [h('div', {
      key: '__vtop',
      className: 'dsb-vspacer',
      'data-bt-vspacer': 'top',
      'aria-hidden': true,
      style: { height: `${topSpacerPx}px`, flexShrink: 0, overflowAnchor: 'none' },
    })]
    : []
  const bottomSpacerPx = virtualActive && virtualLayout.end < totalCommitted
    ? Math.max(0, Math.round(virtualLayout.bottomPx) - VIRTUAL_ROW_GAP_PX)
    : 0
  const bottomSpacer = bottomSpacerPx > 0
    ? [h('div', {
      key: '__vbot',
      className: 'dsb-vspacer',
      'aria-hidden': true,
      style: { height: `${bottomSpacerPx}px`, flexShrink: 0, overflowAnchor: 'none' },
    })]
    : []
  // Memoized independently of `rowParts.live` and `thinkingAt` so streaming chunks never
  // repaint pending steered or claimed user rows sitting below the active reply.
  const pendingInboxElements = useMemo(() => (rowParts.pendingInbox.length === 0
    ? []
    : renderTranscriptRows({
      ...baseRowProps,
      thinkingAt: undefined,
      rows: rowParts.pendingInbox,
      initialPrevTime: committedLastTime,
    })), [baseRowProps, rowParts.pendingInbox, committedLastTime])
  const projected = pendingInboxElements.length === 0
    ? [...topSpacer, ...committedElements, ...bottomSpacer, ...liveElements]
    : [...topSpacer, ...committedElements, ...bottomSpacer, ...liveElements, ...pendingInboxElements]

  const feedbackDialog = feedbackEnabled ? h(ClassicFeedbackDialog, {
    key: 'classic-feedback-dialog',
    draft: feedbackDraft,
    current: feedbackDraft ? (feedback.items.get(feedbackDraft.messageId) ?? null) : null,
    pending: feedbackDraft ? feedback.pendingIds.has(feedbackDraft.messageId) : false,
    error: feedbackError,
    onClose: () => { setFeedbackDraft(null); setFeedbackError('') },
    onSubmit: handleSubmitFeedback,
  }) : null

  return [
    ...(showTopEarlierParts ? [h(EarlierParts, { key: `earlier-parts:${bot?.id ?? sessionId}`, ...earlierPartsProps })] : []),
    ...projected,
    ...(feedbackDialog ? [feedbackDialog] : []),
  ]
}
