import { createElement as h, Fragment, memo, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { ChatRows, Shimmer } from '../../../ds-bot/src/client/cells.js'
import { isHiddenTurn } from '../../../ds-bot/src/client/text.js'
import { retryShownForFailure } from '../../../ds-bot/src/client/turn-error.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { ArrowDownIcon } from '../../../ds-bot/src/client/icons.js'
import { useRosterPick } from '../../../ds-bot/src/client/memo.js'
import { findMessageRow, highlightMessage, messageJumpStep } from '../../../ds-bot/src/client/message-jump.js'
import { noteScrollTop, reducedMotion } from '../../../ds-bot/src/client/motion.js'
import { pageBefore, writingBlocks } from '../../../ds-bot/src/client/session-log.js'
import { mentionableBots } from '../../../ds-bot/src/client/user-message.js'
import { AgentEmptyHero } from './classic-sidebar.js'
import { SessionTranscript, UserAttachments, useSessionFollow } from './session-chat.js'
import { hasUserInputTurn, isBareHandoffTurn, resolvePendingInboxUsers } from './session-transcript.js'
import { resolveSubagentCatalog } from './subagent-job-tool-views.js'
import { SubagentLineageBar } from './subagent-viewer.js'
import { UserMessageText } from './user-text.js'

// The chat follows its end while the user is this close to it.
const FOLLOW_PX = 80
// Window after a pointer/keyboard interaction inside the transcript flow during which
// column-only resizes (expanding/collapsing cards, tools, long messages, chart tables)
// keep the clicked control anchored instead of pinning the tail.
const LOCAL_INTERACT_MS = 600
const DISCLOSURE_TARGET_SELECTOR = [
  '.bt-q-fold',
  '.bt-q-settled[data-expandable]:not([data-open])',
  '.dsb-tool-head',
  '.dsb-tool-fold',
  '.dsb-turn-proc-head',
  '.dsb-compaction-pill:not([data-static])',
  '.dsb-json-toggle',
  '.bt-more',
  '.bt-learning-more',
  'summary',
  '[aria-expanded]:not([aria-haspopup]):not(.bt-tool)',
].join(',')
const INTERACTIVE_FLOW_SELECTOR = `${DISCLOSURE_TARGET_SELECTOR},button,a,input,select,textarea,label,[role="button"],[role="tab"],[role="switch"],[role="checkbox"],[role="radio"]`
const MAX_JUMP_PAGES = 20
export const MAX_AUTO_FILL_PAGES = 8
const MAX_SCROLL_CACHE = 100
const scrollPositionCache = new Map()

function rememberScrollPosition(key, entry) {
  if (!key) return
  if (scrollPositionCache.has(key)) scrollPositionCache.delete(key)
  scrollPositionCache.set(key, entry)
  if (scrollPositionCache.size > MAX_SCROLL_CACHE) {
    const oldest = scrollPositionCache.keys().next().value
    if (oldest !== undefined) scrollPositionCache.delete(oldest)
  }
}

export function getCachedScrollPosition(key) {
  return key ? (scrollPositionCache.get(key) ?? null) : null
}

export function clearScrollPositionCache() {
  scrollPositionCache.clear()
}

const scrollEnd = node => Math.max(0, node.scrollHeight - node.clientHeight)
const EMPTY_OBJ = {}
const EMPTY_WORK = { bots: {}, approvals: [] }
const EMPTY_SESSIONS = { ids: [], byId: {} }
const NO_OBJ_HOOK = selector => selector(EMPTY_OBJ)
const NO_WORK_HOOK = selector => selector(EMPTY_WORK)
const NO_SESSIONS_HOOK = selector => selector(EMPTY_SESSIONS)
const MemoChatRows = memo(ChatRows)

function watchMessageCenter(node, row, onStop) {
  if (typeof ResizeObserver !== 'function') return undefined
  const column = row.closest('.dsb-column')
  if (!column) return undefined
  const observer = new ResizeObserver(() => {
    const rect = row.getBoundingClientRect()
    const center = node.getBoundingClientRect().top + node.clientHeight / 2
    if (Math.abs(rect.top + rect.height / 2 - center) > 1) {
      row.scrollIntoView({ block: 'center', behavior: 'instant' })
    }
  })
  let watching = true
  const stop = () => {
    if (!watching) return
    watching = false
    observer.disconnect()
    node.removeEventListener('pointerdown', stop)
    node.removeEventListener('wheel', stop)
    node.ownerDocument.removeEventListener('keydown', stop, true)
    onStop()
  }
  node.addEventListener('pointerdown', stop)
  node.addEventListener('wheel', stop, { passive: true })
  node.ownerDocument.addEventListener('keydown', stop, true)
  observer.observe(column)
  observer.observe(row)
  observer.observe(node)
  return stop
}

const itemIdKey = item => (item?.id !== undefined && item?.id !== null
  ? `${item.sessionId ?? ''}:${item.id}`
  : null)

const roomCursorKey = (cursor) => {
  if (!cursor) return null
  if (typeof cursor !== 'object') return String(cursor)
  if (Number.isInteger(cursor.part)) {
    return `${cursor.part}:${Number.isInteger(cursor.beforeSeq) ? cursor.beforeSeq : 'start'}`
  }
  try { return JSON.stringify(cursor) } catch { return null }
}

// Prepends earlier room rows without duplicating items already present in the transcript.
export function prependRoomItems(currentItems, earlierItems) {
  if (!Array.isArray(earlierItems) || earlierItems.length === 0) return currentItems
  if (!Array.isArray(currentItems) || currentItems.length === 0) return earlierItems
  const existing = new Set()
  for (const item of currentItems) {
    const key = itemIdKey(item)
    if (key !== null) existing.add(key)
  }
  const unique = earlierItems.filter((item) => {
    const key = itemIdKey(item)
    return key === null || !existing.has(key)
  })
  return unique.length === 0 ? currentItems : [...unique, ...currentItems]
}

// Decides whether an open transcript following the tail should automatically fetch an
// earlier page: triggers when visible content is empty or fails to fill the viewport
// (so the user cannot scroll up to activate the top IntersectionObserver), bounded by
// `maxPages` and cursor deduplication so runaway scans pause cleanly at `Load earlier`.
export function shouldAutoFillEarlier({
  messageJump = false,
  canAutoLoadEarlier = false,
  deferringHead = false,
  following = true,
  isEmpty = false,
  scroller = null,
  cursorKey = null,
  fillCount = 0,
  tried = null,
  maxPages = MAX_AUTO_FILL_PAGES,
}) {
  if (messageJump || !canAutoLoadEarlier || deferringHead || !following) return false
  if (cursorKey === null || fillCount >= maxPages) return false
  if (tried && tried.has(cursorKey)) return false
  if (isEmpty) return true
  const clientHeight = scroller?.clientHeight
  if (!Number.isFinite(clientHeight) || clientHeight <= 0) return false
  return (scroller?.scrollHeight ?? 0) <= clientHeight + 1
}

// Identity match for merging incremental room pages (`itemsEqual` compares rendered content).
const sameRoomItemIdentity = (a, b) => (a.id !== undefined && b.id !== undefined
  ? a.id === b.id && (a.sessionId ?? null) === (b.sessionId ?? null) && a.kind === b.kind && (a.time ?? null) === (b.time ?? null)
  : a.kind === b.kind && (a.sessionId ?? null) === (b.sessionId ?? null) && a.time === b.time && a.text === b.text)

// `room-chat` speaks the mobile API contract (kind: 'bot' with botId/name/color,
// kind: 'event' with event: 'done'|'failed'|'schedule'|...). `ChatRows` expects
// group rows as 'post' and 'relay' so members stay distinct and round events render
// with RelayEvent instead of falling into the 1:1 'Message from a Bot' row.
export function adaptRoomItem(item) {
  if (!item || typeof item !== 'object') return item
  const seg = item.sessionId !== undefined ? { sessionId: item.sessionId } : {}
  if (item.kind === 'bot') {
    return {
      ...seg,
      id: item.id,
      kind: 'post',
      seq: item.id,
      ...(item.messageId ? { messageId: item.messageId } : {}),
      ...(Number.isInteger(item.turn) ? { turn: item.turn } : {}),
      botId: item.botId,
      name: item.name,
      color: item.color,
      text: item.text,
      ...(item.mentionRefs === undefined ? {} : { mentionRefs: item.mentionRefs }),
      time: item.time,
      ...(Number.isFinite(item.duration) ? { duration: item.duration } : {}),
      ...(item.changes ? { changes: item.changes } : {}),
      ...(item.claims && typeof item.claims === 'object' && !Array.isArray(item.claims)
        && (item.claims.inProgress === true || (Array.isArray(item.claims.missingFiles) && item.claims.missingFiles.length > 0))
        ? { claims: item.claims } : {}),
      ...(Array.isArray(item.files) && item.files.length > 0 ? { presented: item.files } : {}),
      ...(item.whole?.file ? {
        file: item.whole.file,
        length: item.whole.length,
        ...(Number.isFinite(item.whole.displayLength) ? { displayLength: item.whole.displayLength } : {}),
        ...(item.whole.mentionRefs === undefined ? {} : { wholePostMentionRefs: item.whole.mentionRefs }),
      } : {}),
    }
  }
  if (item.kind === 'event') {
    return {
      ...seg,
      id: item.id,
      kind: 'relay',
      time: item.time,
      reply: {
        kind: item.event,
        botId: item.botId,
        name: item.name,
        color: item.color,
        text: item.text,
        code: item.code,
        ...(item.status !== undefined ? { status: item.status } : {}),
        ...(item.requestId ? { requestId: item.requestId } : {}),
        time: item.time,
      },
    }
  }
  if (item.kind === 'user' && item.seq === undefined && typeof item.id === 'string' && /^\d+$/.test(item.id)) {
    const seq = Number.parseInt(item.id, 10)
    if (Number.isSafeInteger(seq)) return { ...item, seq }
  }
  return item
}

export const adaptRoomItems = items => (Array.isArray(items) ? items.map(adaptRoomItem) : [])

// Structural equality with cycle protection (`seen` allocated lazily on nested objects).
function valuesEqual(a, b, seen) {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const visited = seen ?? new WeakMap()
  let pairs = visited.get(a)
  if (pairs) {
    if (pairs.has(b)) return true
    pairs.add(b)
  } else {
    visited.set(a, new Set([b]))
  }
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!valuesEqual(a[i], b[i], visited)) return false
    }
    return true
  }
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.hasOwn(b, key) || !valuesEqual(a[key], b[key], visited)) return false
  }
  return true
}

const itemsEqual = (a, b) => a === b || (sameRoomItemIdentity(a, b) && valuesEqual(a, b))

// Appends incremental room delta items while preserving exact object references of
// unchanged existing rows so memoized `ChatRows` entries skip re-rendering.
export function mergeIncrementalItems(currentItems, deltaItems) {
  if (!Array.isArray(deltaItems) || deltaItems.length === 0) return currentItems
  if (!Array.isArray(currentItems) || currentItems.length === 0) return deltaItems
  const byId = new Map()
  for (let i = 0; i < currentItems.length; i += 1) {
    const key = itemIdKey(currentItems[i])
    if (key !== null) byId.set(key, i)
  }
  let next = null
  for (const incoming of deltaItems) {
    const key = itemIdKey(incoming)
    const existingIdx = key !== null ? byId.get(key) : undefined
    if (existingIdx !== undefined) {
      const cur = (next ?? currentItems)[existingIdx]
      if (itemsEqual(cur, incoming)) continue
      if (next === null) next = currentItems.slice()
      next[existingIdx] = incoming
    } else {
      if (next === null) next = currentItems.slice()
      if (key !== null) byId.set(key, next.length)
      next.push(incoming)
    }
  }
  return next ?? currentItems
}

// Merges a refreshed newest page onto already-loaded history without discarding
// earlier pages, rewinding the cursor, or churning unchanged row object references.
export function mergeLatestPage(currentItems, currentCursor, nextItems, nextCursor) {
  if (currentItems.length === 0) return { items: nextItems, cursor: nextCursor }
  if (nextItems.length === 0) {
    // A freshly rolled-over empty new part (`cursor: { part: N - 1 }` with no `beforeSeq`)
    // keeps already-displayed earlier-part history on screen until messages arrive in it.
    // An intra-part empty scan (`beforeSeq` set) returns the host's resumable checkpoint so
    // auto-fill / `Load earlier` can recover any sandwiched newer message in order without
    // leaving stale live replies stranded behind a discarded cursor.
    if (nextCursor && nextCursor.beforeSeq === undefined && Number.isInteger(nextCursor.part)) {
      return { items: currentItems, cursor: currentCursor }
    }
    return { items: [], cursor: nextCursor }
  }
  const existingById = new Map()
  for (const item of currentItems) {
    const key = itemIdKey(item)
    if (key !== null) existingById.set(key, item)
  }
  const stableNext = nextItems.map((item) => {
    const key = itemIdKey(item)
    const prev = key !== null ? existingById.get(key) : undefined
    return prev && itemsEqual(prev, item) ? prev : item
  })
  let cut = -1
  for (const next of stableNext) {
    for (let i = currentItems.length - 1; i >= 0; i -= 1) {
      if (sameRoomItemIdentity(currentItems[i], next)) { cut = i; break }
    }
    if (cut !== -1) break
  }
  if (cut > 0) {
    const merged = [...currentItems.slice(0, cut), ...stableNext]
    const identical = merged.length === currentItems.length && merged.every((item, idx) => item === currentItems[idx])
    return { items: identical ? currentItems : merged, cursor: currentCursor }
  }
  if (cut === 0) {
    const identical = stableNext.length === currentItems.length && stableNext.every((item, idx) => item === currentItems[idx])
    return { items: identical ? currentItems : stableNext, cursor: nextCursor }
  }
  if (nextCursor && nextCursor.beforeSeq === undefined && Number.isInteger(nextCursor.part)) {
    return { items: [...currentItems, ...stableNext], cursor: currentCursor }
  }
  return { items: stableNext, cursor: nextCursor }
}

const userItemKey = item => (item.id !== undefined
  ? `id:${item.sessionId ?? ''}:${item.id}`
  : `t:${item.sessionId ?? ''}:${item.time ?? ''}:${item.text}`)

const MAX_ROOM_CHAT_CACHE = 8
const MAX_CACHED_ROOM_ITEMS = 250
const ROOM_TAIL_MOUNT_SIZE = 16
const ROOM_TAIL_HYDRATE_BATCH = 16
const ROOM_TAIL_MOUNT_THRESHOLD = 24
const feedRoomChatCaches = new WeakMap()

function getRoomChatCache(feed, fallbackRef) {
  if (feed && typeof feed === 'object') {
    let cache = feedRoomChatCaches.get(feed)
    if (!cache) {
      cache = new Map()
      feedRoomChatCaches.set(feed, cache)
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

function readCachedRoomChat(cache, roomId) {
  if (!cache || !roomId || !cache.has(roomId)) return null
  const entry = cache.get(roomId)
  cache.delete(roomId)
  cache.set(roomId, entry)
  return entry
}

function writeCachedRoomChat(cache, roomId, entry) {
  if (!cache || !roomId || !Array.isArray(entry?.view?.items) || entry.view.items.length === 0) return
  if (entry.view.items.length > MAX_CACHED_ROOM_ITEMS) {
    cache.delete(roomId)
    return
  }
  if (cache.has(roomId)) cache.delete(roomId)
  cache.set(roomId, entry)
  if (cache.size > MAX_ROOM_CHAT_CACHE) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

const EMPTY_PENDING_INBOX = Object.freeze([])

function samePendingInboxList(a, b) {
  const listA = Array.isArray(a) ? a : EMPTY_PENDING_INBOX
  const listB = Array.isArray(b) ? b : EMPTY_PENDING_INBOX
  if (listA === listB) return true
  if (listA.length !== listB.length) return false
  for (let i = 0; i < listA.length; i += 1) {
    if (!itemsEqual(listA[i], listB[i])) return false
  }
  return true
}

function reduceLatestRoomView(current, { pageSessionId, pagePartSessionId, pageItems, pagePendingInbox, pageCursor, isIncremental, refresh }) {
  const nextPendingInbox = samePendingInboxList(current.pendingInbox, pagePendingInbox)
    ? (current.pendingInbox ?? EMPTY_PENDING_INBOX)
    : (pagePendingInbox.length > 0 ? pagePendingInbox : EMPTY_PENDING_INBOX)
  if (isIncremental) {
    if (
      current.sessionId === pageSessionId
      && (pagePartSessionId === null || current.partSessionId === pagePartSessionId)
    ) {
      const nextItems = mergeIncrementalItems(current.items, pageItems)
      if (nextItems === current.items && nextPendingInbox === (current.pendingInbox ?? EMPTY_PENDING_INBOX) && !current.loading && !current.failed) return current
      return { ...current, items: nextItems, pendingInbox: nextPendingInbox, loading: false, failed: false, refreshFailed: false }
    }
    return current.loading ? { ...current, loading: false } : current
  }
  if (refresh && current.sessionId === pageSessionId && current.items.length > 0) {
    const merged = mergeLatestPage(current.items, current.cursor, pageItems, pageCursor)
    const nextCursor = merged.cursor ?? null
    if (merged.items === current.items && nextPendingInbox === (current.pendingInbox ?? EMPTY_PENDING_INBOX) && nextCursor === (current.cursor ?? null) && current.partSessionId === pagePartSessionId && !current.loading && !current.failed) return current
    return { ...current, partSessionId: pagePartSessionId, items: merged.items, pendingInbox: nextPendingInbox, cursor: nextCursor, loading: false, failed: false, refreshFailed: false }
  }
  return { sessionId: pageSessionId, partSessionId: pagePartSessionId, items: pageItems, pendingInbox: nextPendingInbox, cursor: pageCursor ?? null, loading: false, failed: false, refreshFailed: false }
}

function reduceEarlierRoomView(current, { pageSessionId, requestKey, pageItems, pageCursor }) {
  if (current.sessionId !== pageSessionId) return current
  if (roomCursorKey(current.cursor) !== requestKey) {
    return current.loading ? { ...current, loading: false } : current
  }
  return {
    ...current,
    items: prependRoomItems(current.items, pageItems),
    cursor: pageCursor ?? null,
    loading: false,
    failed: false,
    refreshFailed: false,
  }
}

// Group chat: pages from `room-chat`, incrementally appended when the live feed announces room activity.
function useRoomChat(roomId, part, feed, keep, onUserMatch) {
  const active = roomId !== undefined
  const localCacheRef = useRef(null)
  const feedRef = useRef(feed)
  feedRef.current = feed
  const [view, setView] = useState(() => {
    const cached = active ? readCachedRoomChat(getRoomChatCache(feed, localCacheRef), roomId) : null
    return cached ? cached.view : { sessionId: null, partSessionId: null, items: [], pendingInbox: EMPTY_PENDING_INBOX, cursor: null, loading: active, failed: false }
  })
  const viewRef = useRef(view)
  viewRef.current = view
  const cursorRef = useRef(view.cursor)
  cursorRef.current = view.cursor
  const ready = useRef(false)
  const busy = useRef(false)
  const reloadQueued = useRef(false)
  const reloadFullQueued = useRef(false)
  const earlierQueued = useRef(null)
  const tipRef = useRef(null)
  const gen = useRef(0)
  const hasLoaded = useRef(false)
  const knownUserIds = useRef(new Set())
  const knownDurableUserIds = useRef(new Set())
  const onUserMatchRef = useRef(onUserMatch)
  onUserMatchRef.current = onUserMatch

  const load = useCallback(async (cursor, scroller, refresh = false, { incremental = false } = {}) => {
    if (!active) return
    if (busy.current) {
      if (cursor === undefined) {
        reloadQueued.current = true
        if (!incremental) reloadFullQueued.current = true
      } else {
        earlierQueued.current = { cursor, scroller }
      }
      return
    }
    const myGen = gen.current
    busy.current = true
    if (cursor === undefined && !refresh) ready.current = false
    if (!refresh) setView(current => (current.loading && !current.failed ? current : { ...current, loading: true, failed: false }))
    try {
      const after = cursor === undefined && incremental ? tipRef.current : null
      const page = await call('room-chat', {
        roomId,
        ...(cursor ? { cursor } : {}),
        ...(after ? { after } : {}),
      })
      if (gen.current !== myGen) return
      const pageItems = adaptRoomItems(page.items)
      const pagePendingInbox = Array.isArray(page.pendingInbox) && page.pendingInbox.length > 0
        ? adaptRoomItems(page.pendingInbox)
        : EMPTY_PENDING_INBOX
      const pageSessionId = roomId ?? part
      const pagePartSessionId = page.tip?.sessionId ?? null
      if (cursor === undefined) {
        if (page.incremental === true) {
          const snap = viewRef.current
          const matchesSnap = snap.sessionId === pageSessionId
            && (pagePartSessionId === null || snap.partSessionId === pagePartSessionId)
          if (!matchesSnap) {
            tipRef.current = null
            reloadQueued.current = true
            reloadFullQueued.current = true
            setView(current => (current.loading ? { ...current, loading: false } : current))
            return
          }
        }
        ready.current = true
        if (page.tip !== undefined) tipRef.current = page.tip
        const latestParams = {
          pageSessionId,
          pagePartSessionId,
          pageItems,
          pagePendingInbox,
          pageCursor: page.cursor,
          isIncremental: page.incremental === true,
          refresh,
        }
        const nextSnap = reduceLatestRoomView(viewRef.current, latestParams)
        viewRef.current = nextSnap
        cursorRef.current = nextSnap.cursor ?? null
        setView(current => reduceLatestRoomView(current, latestParams))
        const initial = !hasLoaded.current
        hasLoaded.current = true
        const freshUsers = []
        for (const item of pagePendingInbox.length > 0 ? [...pageItems, ...pagePendingInbox] : pageItems) {
          if (item.kind !== 'user') continue
          const key = userItemKey(item)
          const alreadySeen = knownUserIds.current.has(key)
          const newlyDurable = item.durable === true && !knownDurableUserIds.current.has(key)
          if (alreadySeen && !newlyDurable) continue
          knownUserIds.current.add(key)
          if (item.durable === true) knownDurableUserIds.current.add(key)
          freshUsers.push(alreadySeen ? { ...item, pendingAlreadyCleared: true } : item)
        }
        if (freshUsers.length > 0) onUserMatchRef.current?.(freshUsers, initial)
      } else {
        for (const item of pageItems) {
          if (item.kind === 'user') {
            const key = userItemKey(item)
            knownUserIds.current.add(key)
            if (item.durable === true) knownDurableUserIds.current.add(key)
          }
        }
        const earlierParams = {
          pageSessionId,
          requestKey: roomCursorKey(cursor),
          pageItems,
          pageCursor: page.cursor,
        }
        const nextSnap = reduceEarlierRoomView(viewRef.current, earlierParams)
        viewRef.current = nextSnap
        cursorRef.current = nextSnap.cursor ?? null
        // Content added above the viewport would push the view down; keep its distance from the end.
        if (scroller) keep.current = scroller.scrollHeight - scroller.scrollTop
        setView(current => reduceEarlierRoomView(current, earlierParams))
      }
    } catch {
      if (gen.current !== myGen) return
      ready.current = cursor !== undefined || refresh || ready.current
      if (!refresh || !hasLoaded.current) {
        setView(current => ({ ...current, loading: false, failed: true, ...(refresh ? { refreshFailed: true } : {}) }))
      }
    } finally {
      if (gen.current === myGen) {
        busy.current = false
        if (earlierQueued.current !== null) {
          const pendingEarlier = earlierQueued.current
          earlierQueued.current = null
          const activeCursorKey = roomCursorKey(cursorRef.current)
          if (activeCursorKey !== null && roomCursorKey(pendingEarlier.cursor) === activeCursorKey) {
            void loadRef.current(pendingEarlier.cursor, pendingEarlier.scroller)
          } else if (reloadQueued.current) {
            const forceFull = reloadFullQueued.current
            reloadQueued.current = false
            reloadFullQueued.current = false
            void loadRef.current(undefined, undefined, true, { incremental: !forceFull })
          }
        } else if (reloadQueued.current) {
          const forceFull = reloadFullQueued.current
          reloadQueued.current = false
          reloadFullQueued.current = false
          void loadRef.current(undefined, undefined, true, { incremental: !forceFull })
        }
      }
    }
  }, [active, roomId, part, keep])
  const loadRef = useRef(load)
  loadRef.current = load

  const prevPartRef = useRef(part)
  useEffect(() => {
    const myGen = ++gen.current
    prevPartRef.current = part
    busy.current = false
    reloadQueued.current = false
    reloadFullQueued.current = false
    earlierQueued.current = null
    const cache = getRoomChatCache(feedRef.current, localCacheRef)
    const cached = active ? readCachedRoomChat(cache, roomId) : null
    tipRef.current = cached ? cached.tip : null
    ready.current = Boolean(cached)
    hasLoaded.current = false
    knownUserIds.current.clear()
    knownDurableUserIds.current.clear()
    if (cached) {
      viewRef.current = cached.view
      cursorRef.current = cached.view.cursor ?? null
      setView(cached.view)
      void loadRef.current(undefined, undefined, true, { incremental: false })
    } else {
      const emptyView = { sessionId: null, partSessionId: null, items: [], pendingInbox: EMPTY_PENDING_INBOX, cursor: null, loading: active, failed: false }
      viewRef.current = emptyView
      cursorRef.current = null
      setView(emptyView)
      if (active) void loadRef.current(undefined)
    }
    return () => {
      if (active && viewRef.current.sessionId === roomId && viewRef.current.items.length > 0 && !viewRef.current.failed) {
        const cachedTip = tipRef.current && tipRef.current.pendingInboxSig !== undefined
          ? { ...tipRef.current, pendingInboxSig: undefined }
          : tipRef.current
        writeCachedRoomChat(cache, roomId, {
          view: { ...viewRef.current, pendingInbox: EMPTY_PENDING_INBOX, loading: false, failed: false },
          tip: cachedTip,
        })
      }
      if (gen.current === myGen) gen.current += 1
      busy.current = false
      reloadQueued.current = false
      reloadFullQueued.current = false
      earlierQueued.current = null
    }
  }, [active, roomId])

  // When the same room rolls over to a new part (`part` changes while `roomId` stays equal),
  // refresh without wiping already-displayed earlier-part history on screen.
  useEffect(() => {
    const prevPart = prevPartRef.current
    prevPartRef.current = part
    if (!active || prevPart === part || !ready.current) return
    void loadRef.current(undefined, undefined, true, { incremental: false })
  }, [active, roomId, part])

  useEffect(() => {
    if (!active || !feed) return undefined
    return feed.on((event, data) => {
      if (event === 'hello') { if (data?.resumed !== true && ready.current) void loadRef.current(undefined, undefined, true, { incremental: false }); return }
      if (event === 'room' && data?.roomId === roomId) void loadRef.current(undefined, undefined, true, { incremental: true })
    })
  }, [active, feed, roomId])

  return { view, load }
}

const PendingUserRows = memo(function PendingUserRows({ items, sessionId, classic = false, reconnecting = false }) {
  if (!items || items.length === 0) return null
  const meta = h('div', { className: 'dsb-pending-meta', 'data-reconnecting': reconnecting || undefined },
    h('span', { className: 'dsb-pending-dot', 'aria-hidden': true }),
    h('span', null, reconnecting ? t('Waiting to confirm…') : t('Sending…')))
  const rowCls = classic ? 'dsb-dsh-user' : 'bt-umsg'
  const stackCls = classic ? 'dsb-dsh-user-stack' : 'bt-ustack'
  const bodyCls = classic ? 'dsb-dsh-user-bubble' : 'bt-ubody'
  return h('div', { className: 'dsb-pending' }, items.map((entry, index) => h('div', { key: `${entry.time}:${index}`, className: rowCls },
    h('div', { className: stackCls },
      entry.attachments?.length ? h(UserAttachments, { attachments: entry.attachments, sessionId }) : null,
      entry.text !== '' ? h('div', { className: bodyCls }, h(UserMessageText, { text: entry.text, interactive: false })) : null,
      meta))))
})

const NON_RETRYABLE_CLASSIC_CODES = new Set([
  'INPUT_CONTENT_BLOCKED',
  'CONTENT_POLICY',
  'CONTENT_REFUSED',
  'MISSING_CREDENTIAL',
  'INVALID_CREDENTIAL',
  'AUTH',
])
const PAUSED_FAILURE_CODES = new Set(['TURN_PAUSED_LOOP', 'TURN_PAUSED_SWITCH_LIMIT'])

function latestRetryableFailure(events, { bot, roster, sessionId, isAgent }) {
  if (!Array.isArray(events) || events.length === 0) return null
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (!ev) continue
    if (ev.type === 'turn/start' || ev.type === 'turn/end') return null
    if (ev.type === 'turn/error') {
      const data = ev.data ?? {}
      const host = bot?.failures?.[sessionId]
      const merged = host !== undefined && host.turn === data.turn ? { ...data, ...host } : data
      const code = typeof merged.code === 'string' ? merged.code : ''
      if (isAgent) {
        if (NON_RETRYABLE_CLASSIC_CODES.has(code)) return null
        return { turn: merged.turn, code, paused: PAUSED_FAILURE_CODES.has(code) }
      }
      if (!bot || isHiddenTurn(roster, sessionId, merged.turn)) return null
      if (!retryShownForFailure(bot, code, sessionId)) return null
      return { turn: merged.turn, code, paused: PAUSED_FAILURE_CODES.has(code) }
    }
  }
  return null
}

const TRANSCRIPT_ROSTER_FIELDS = [
  'bots', 'byId', 'rooms', 'roomsById', 'agentOf', 'prefs', 'workspace',
  'api', 'apiVia', 'imVia',
  'exchangeTurns', 'questions', 'views', 'closedCards', 'secrets', 'secretRequests',
  'connectors', 'connectorRequests', 'mailRequests', 'learning', 'learningSettled',
  'btwCards', 'browser', 'computer', 'readOnly', 'ready',
]

// Scrollable conversation transcript that owns the live streaming subscription
// (`useSessionFollow` for DM / Classic / Subagent sessions and `useRoomChat` for group chats).
export const Transcript = memo(function Transcript({
  sessionId,
  activeSessionId,
  viewedSessionId,
  viewingSubagent,
  subagentStack,
  subagentAncestors,
  bot,
  room,
  isRoom,
  isAgent,
  isClassic,
  classicData,
  name,
  readOnly,
  pending,
  transcriptPending,
  tail = null,
  scrollerRef,
  transcriptRef,
  onClearPendingUsers,
  onSessionUser,
  onPendingInboxIdsChange,
  onWritingChange,
  onRetryableFailureChange,
  onOpenSubagent,
  onPopSubagent,
  onSelectSubagentDepth,
  onSubagentCatalogChange,
  actions,
  hooks,
  feed,
  registry,
}) {
  const roster = useRosterPick(hooks.useRoster, TRANSCRIPT_ROSTER_FIELDS)
  const {
    useSessions = NO_SESSIONS_HOOK,
    useWork = NO_WORK_HOOK,
    useHeldCards = NO_OBJ_HOOK,
    useComputer = NO_OBJ_HOOK,
    useBrowserHolds = NO_OBJ_HOOK,
    useBrowserTabs = NO_OBJ_HOOK,
    useBrowserPages = NO_OBJ_HOOK,
  } = hooks

  const sessionBlank = useSessions(list => list.byId[activeSessionId]?.blank === true)
  const viewedUpdatedAt = useSessions(list => list.byId[viewedSessionId]?.updatedAt)
  const messageJump = hooks.useUi?.(state => state?.messageJump?.sessionId === sessionId ? state.messageJump : null)
  const sessionRunning = hooks.useSessionStatus(map => map.get(activeSessionId)?.running === true)
  const hasCorruptRecord = hooks.useRoster(r => Boolean(activeSessionId && r?.corruptSessions?.[activeSessionId]))
  const feedDisconnected = hooks.useConnection ? hooks.useConnection(state => state.status !== 'connected') : false

  const earlierTopRef = useRef(null)
  const follow = useRef(true)
  const userBrokeFollowRef = useRef(false)
  const localInteractUntilRef = useRef(0)
  const localDisclosureUntilRef = useRef(0)
  const suppressColumnPinRef = useRef(false)
  const tailActivityRef = useRef(null)
  const lastScrollTopRef = useRef(0)
  const lastScrollEndRef = useRef(0)
  const touchStartYRef = useRef(null)
  const smoothScrollRef = useRef(null)
  const [following, setFollowing] = useState(true)
  const keep = useRef(null)
  const pendingRestoreRef = useRef(null)
  const jumpProgress = useRef(null)
  const stopJumpCentering = useRef()
  const messageJumpRef = useRef(messageJump)
  messageJumpRef.current = messageJump

  const pinTail = useCallback((node, end = scrollEnd(node)) => {
    lastScrollEndRef.current = end
    if (Math.abs(end - node.scrollTop) > 1) {
      smoothScrollRef.current = null
      node.scrollTop = end
      noteScrollTop(node)
    }
    lastScrollTopRef.current = node.scrollTop
  }, [])

  const isInsideNestedScrollable = (target, root) => {
    let el = target
    while (el && el !== root && el.nodeType === 1) {
      if ((el.scrollHeight ?? 0) > (el.clientHeight ?? 0) + 1) {
        const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : el.style
        const oy = style?.overflowY || ''
        if (oy === 'auto' || oy === 'scroll' || oy === 'overlay' || oy === '') {
          // Only treat `<pre>` / scrollable elements with overflow as nested scrollers;
          // elements with explicit `overflowY: visible` or `hidden` pass through.
          if (oy !== '' || el.tagName === 'PRE' || el.tagName === 'TEXTAREA') {
            if ((el.scrollTop ?? 0) > 0) return true
            if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') return true
          }
        }
      }
      el = el.parentNode
    }
    return false
  }

  const deferHeadRef = useRef(false)
  const dmVisibleRef = useRef({ count: 0, hasEarlierBridge: false })
  const maybeAutoFillRef = useRef(null)
  const beforeBreakFollowRef = useRef(null)
  const reconcileAnchorRef = useRef(null)
  const notifyBreakFollow = () => {
    if (typeof beforeBreakFollowRef.current === 'function') beforeBreakFollowRef.current()
  }
  const breakFollow = useCallback((target) => {
    const node = scrollerRef.current
    if (!node || (node.scrollHeight ?? 0) <= (node.clientHeight ?? 0) + 1) return
    if (target && isInsideNestedScrollable(target, node)) return
    smoothScrollRef.current = null
    userBrokeFollowRef.current = true
    lastScrollTopRef.current = node.scrollTop ?? 0
    if (deferHeadRef.current && keep.current === null) {
      keep.current = node.scrollHeight - node.scrollTop
    }
    if (follow.current) {
      notifyBreakFollow()
      follow.current = false
    }
    setFollowing(prev => (prev ? false : prev))
  }, [scrollerRef])

  useLayoutEffect(() => () => stopJumpCentering.current?.(), [viewedSessionId])

  useLayoutEffect(() => {
    keep.current = null
    smoothScrollRef.current = null
    localInteractUntilRef.current = 0
    localDisclosureUntilRef.current = 0
    suppressColumnPinRef.current = false
    const cached = !messageJumpRef.current && activeSessionId ? scrollPositionCache.get(activeSessionId) : null
    if (cached && cached.atBottom === false && Number.isFinite(cached.scrollTop)) {
      follow.current = false
      userBrokeFollowRef.current = true
      lastScrollTopRef.current = cached.scrollTop
      pendingRestoreRef.current = { sessionId: activeSessionId, scrollTop: cached.scrollTop }
      setFollowing(false)
    } else {
      follow.current = true
      userBrokeFollowRef.current = false
      lastScrollTopRef.current = 0
      pendingRestoreRef.current = null
      setFollowing(true)
    }
    return () => {
      const node = scrollerRef.current
      if (!activeSessionId || !node) return
      // Don't overwrite a pending restore that never got a chance to apply (e.g. switched away while still loading).
      if (pendingRestoreRef.current?.sessionId === activeSessionId) return
      rememberScrollPosition(activeSessionId, {
        atBottom: follow.current,
        scrollTop: node.scrollTop ?? lastScrollTopRef.current ?? 0,
      })
    }
  }, [activeSessionId, scrollerRef])

  if (transcriptRef) {
    transcriptRef.current = {
      followBottom() {
        stopJumpCentering.current?.()
        pendingRestoreRef.current = null
        localInteractUntilRef.current = 0
        localDisclosureUntilRef.current = 0
        suppressColumnPinRef.current = false
        follow.current = true
        userBrokeFollowRef.current = false
        setFollowing(true)
        if (activeSessionId) rememberScrollPosition(activeSessionId, { atBottom: true, scrollTop: 0 })
      },
      resetFollow() {
        stopJumpCentering.current?.()
        pendingRestoreRef.current = null
        localInteractUntilRef.current = 0
        localDisclosureUntilRef.current = 0
        suppressColumnPinRef.current = false
        follow.current = true
        userBrokeFollowRef.current = false
        setFollowing(true)
        keep.current = null
        if (activeSessionId) rememberScrollPosition(activeSessionId, { atBottom: true, scrollTop: 0 })
      },
    }
  }

  const subagentReadOnly = Boolean(viewingSubagent && viewingSubagent.mode !== 'continuable')
  const roomChat = useRoomChat(room?.id, sessionId, feed, keep, onClearPendingUsers)
  const dmChat = useSessionFollow({
    sessionId: viewedSessionId,
    parent: viewingSubagent?.parentSessionId,
    mode: viewingSubagent?.mode,
    enabled: !isRoom && Boolean(viewedSessionId),
    feed,
    readOnly,
    readOnlyUpdatedAt: readOnly ? viewedUpdatedAt : undefined,
    onUserMessage: subagentReadOnly ? undefined : onSessionUser,
    onPendingInboxIdsChange: subagentReadOnly ? undefined : onPendingInboxIdsChange,
    onClassicStats: viewingSubagent ? undefined : classicData?.onStats,
    keep,
    ownerKey: !isRoom && !viewingSubagent && bot ? bot.id : null,
    preloadEarlier: !isRoom && !viewingSubagent && typeof actions?.earlier === 'function' ? actions.earlier : null,
  })
  useEffect(() => {
    if (!viewingSubagent) classicData?.setCursor(dmChat.log.cursor)
  }, [classicData, viewingSubagent, dmChat.log.cursor])

  const dmDisplaySessionId = dmChat.displaySessionId ?? viewedSessionId
  const dmWritingHidden = !isRoom
    && dmChat.log.writing !== null
    && !hasUserInputTurn(dmChat.log, dmChat.log.writing.turn)
    && (
      (roster?.exchangeTurns && dmDisplaySessionId ? isHiddenTurn(roster, dmDisplaySessionId, dmChat.log.writing.turn) : false)
      || isBareHandoffTurn(dmChat.log, dmChat.log.writing.turn)
    )
  const dmWriting = !isRoom && dmChat.log.writing !== null && !dmWritingHidden
  useEffect(() => {
    onWritingChange?.(dmWriting)
  }, [dmWriting, onWritingChange])

  const retryableFailure = useMemo(() => {
    if (isRoom || viewingSubagent || dmWriting) return null
    return latestRetryableFailure(dmChat.log.events, { bot, roster, sessionId: activeSessionId, isAgent })
  }, [isRoom, viewingSubagent, dmWriting, dmChat.log.events, bot, roster, activeSessionId, isAgent])
  useEffect(() => {
    onRetryableFailureChange?.(retryableFailure)
  }, [retryableFailure, onRetryableFailureChange])

  // While a DM reply streams text through `api/bot/session`, mark it live with its
  // cumulative text length so `ActivityIndicator` yields immediately and recovers
  // cleanly when streaming resumes after a subagent wait pause.
  const dmWritingBlocks = isRoom || dmWritingHidden ? [] : writingBlocks(dmChat.log)
  let dmWritingTextLen = 0
  for (const block of dmWritingBlocks) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
      dmWritingTextLen += block.text.length
    }
  }
  const dmWritingText = dmWritingTextLen > 0
  const dmLiveReplyRef = useRef({ active: false, sessionId: null, actions: null })
  useEffect(() => {
    const prev = dmLiveReplyRef.current
    const nextActive = !isRoom && Boolean(activeSessionId) && typeof actions.noteLive === 'function' && dmWritingText
    if (prev.active && (!nextActive || prev.sessionId !== activeSessionId || prev.actions !== actions)) {
      prev.actions?.noteLive?.(prev.sessionId, 'session-reply', null)
    }
    if (nextActive) {
      actions.noteLive(activeSessionId, 'session-reply', { text: true, len: dmWritingTextLen })
    }
    dmLiveReplyRef.current = { active: nextActive, sessionId: activeSessionId, actions }
  }, [isRoom, activeSessionId, dmWritingText, dmWritingTextLen, actions])
  useEffect(() => () => {
    const prev = dmLiveReplyRef.current
    if (prev.active) prev.actions?.noteLive?.(prev.sessionId, 'session-reply', null)
    dmLiveReplyRef.current = { active: false, sessionId: null, actions: null }
  }, [])

  const question = roster.questions?.[activeSessionId] ?? roster.questions?.[sessionId]
  const running = sessionRunning || dmWriting

  const contentRevision = isRoom ? roomChat.view.items : dmChat.log.revision
  const contentLoading = isRoom ? roomChat.view.loading : dmChat.loading
  useLayoutEffect(() => {
    const prev = tailActivityRef.current
    const sessionOrSendChanged = prev !== null && (
      prev.activeSessionId !== activeSessionId
      || prev.viewedSessionId !== viewedSessionId
      || (prev.pending !== pending && (pending?.length ?? 0) > 0)
    )
    const disclosureActive = Date.now() < localDisclosureUntilRef.current
    const tailActivityChanged = sessionOrSendChanged || (prev !== null && !disclosureActive && (
      prev.contentRevision !== contentRevision
      || (!prev.running && running)
      || (prev.question !== question && Boolean(question))
    ))
    tailActivityRef.current = { activeSessionId, viewedSessionId, contentRevision, pending, running, question }
    if (tailActivityChanged) {
      localInteractUntilRef.current = 0
      if (sessionOrSendChanged) localDisclosureUntilRef.current = 0
      suppressColumnPinRef.current = false
    }
    const node = scrollerRef.current
    if (!node || messageJump || stopJumpCentering.current) return
    if (pendingRestoreRef.current && pendingRestoreRef.current.sessionId === activeSessionId) {
      const end = scrollEnd(node)
      if (!contentLoading || end >= pendingRestoreRef.current.scrollTop) {
        const targetTop = Math.max(0, Math.min(pendingRestoreRef.current.scrollTop, end))
        node.scrollTop = targetTop
        noteScrollTop(node)
        lastScrollEndRef.current = end
        lastScrollTopRef.current = node.scrollTop
        pendingRestoreRef.current = null
      }
      return
    }
    if (keep.current !== null) {
      node.scrollTop = node.scrollHeight - keep.current
      noteScrollTop(node)
      lastScrollEndRef.current = scrollEnd(node)
      lastScrollTopRef.current = node.scrollTop
      keep.current = null
    } else if (follow.current && !suppressColumnPinRef.current && Date.now() >= localInteractUntilRef.current) {
      pinTail(node)
    }
    if (!follow.current && !userBrokeFollowRef.current && node.scrollHeight - node.scrollTop - node.clientHeight < FOLLOW_PX) {
      follow.current = true
      setFollowing(true)
    }
  }, [activeSessionId, viewedSessionId, contentRevision, contentLoading, pending, running, question, scrollerRef, messageJump, pinTail])

  useLayoutEffect(() => {
    const node = scrollerRef.current
    if (!node || messageJump || typeof ResizeObserver !== 'function') return undefined
    const column = node.querySelector?.(':scope > .dsb-column')
    if (!column) return undefined
    const observer = new ResizeObserver((entries) => {
      if (keep.current !== null || stopJumpCentering.current) return
      const prevEnd = lastScrollEndRef.current
      const end = scrollEnd(node)
      let top = node.scrollTop ?? 0
      let dist = end - top
      const now = Date.now()
      const scrollerResized = Array.isArray(entries) && entries.some(entry => entry.target === node)
      const localActive = now < localInteractUntilRef.current
      if (follow.current) {
        if (!scrollerResized && (localActive || suppressColumnPinRef.current)) {
          if (end !== prevEnd) {
            lastScrollEndRef.current = end
            lastScrollTopRef.current = top
            if (dist > 1) {
              suppressColumnPinRef.current = true
              const disclosure = end > prevEnd && now < localDisclosureUntilRef.current
              if (disclosure || dist >= FOLLOW_PX) {
                if (disclosure) userBrokeFollowRef.current = true
                if (deferHeadRef.current && keep.current === null) keep.current = node.scrollHeight - top
                notifyBreakFollow()
                follow.current = false
                setFollowing(prev => (prev ? false : prev))
              }
            } else {
              suppressColumnPinRef.current = false
            }
          }
          if (end === 0) maybeAutoFillRef.current?.()
          return
        }
        if (end !== prevEnd) {
          suppressColumnPinRef.current = false
          pinTail(node, end)
        }
        if (end === 0) maybeAutoFillRef.current?.()
      } else {
        if (pendingRestoreRef.current === null && typeof reconcileAnchorRef.current === 'function' && reconcileAnchorRef.current()) {
          top = node.scrollTop ?? 0
          dist = end - top
        }
        lastScrollEndRef.current = end
        lastScrollTopRef.current = top
        if (pendingRestoreRef.current !== null) return
        if (end === 0 || (!userBrokeFollowRef.current && dist < FOLLOW_PX) || (dist <= 1 && end < prevEnd)) {
          if (end === 0) pinTail(node, end)
          userBrokeFollowRef.current = false
          suppressColumnPinRef.current = end > 0 && dist > 1
          follow.current = true
          setFollowing(true)
          if (end === 0) maybeAutoFillRef.current?.()
        }
      }
    })
    observer.observe(column)
    observer.observe(node)
    return () => observer.disconnect()
  }, [messageJump, scrollerRef, pinTail])

  const onScroll = () => {
    const node = scrollerRef.current
    if (!node || messageJump || stopJumpCentering.current) return
    const top = node.scrollTop ?? 0
    const delta = top - lastScrollTopRef.current
    const prevEnd = lastScrollEndRef.current
    const end = scrollEnd(node)
    const grew = end > prevEnd
    lastScrollTopRef.current = top
    lastScrollEndRef.current = end
    const dist = end - top
    const localSuppress = suppressColumnPinRef.current || Date.now() < localInteractUntilRef.current
    // A queued scroll event can run before ResizeObserver exposes the new tail.
    if (follow.current && keep.current === null && !localSuppress && grew && delta >= 0 && dist > 1) {
      pinTail(node, end)
      return
    }
    // Upward user scrolling via scrollbar drag or non-wheel gestures (when scrollEnd did
    // not shrink-clamp scrollTop) breaks tail following so async image loads never yank back.
    if (delta < -0.5 && end >= prevEnd - 1 && dist > 1) {
      smoothScrollRef.current = null
      userBrokeFollowRef.current = true
    }
    if (dist <= 1) suppressColumnPinRef.current = false
    // With a scroll range, a reader who scrolled away must travel back down to rejoin the tail.
    const atBottom = (end === 0 && keep.current === null) || (userBrokeFollowRef.current
      ? (dist <= 1 && delta > 0)
      : dist < FOLLOW_PX)
    if (atBottom) {
      smoothScrollRef.current = null
      userBrokeFollowRef.current = false
    } else if (smoothScrollRef.current !== null) {
      // Keep following during an in-flight smooth scroll to bottom unless the user scrolls back up.
      if (top < smoothScrollRef.current.lastTop - 2 || Date.now() > smoothScrollRef.current.until) {
        smoothScrollRef.current = null
      } else {
        smoothScrollRef.current.lastTop = top
        return
      }
    }
    if (follow.current && !atBottom) notifyBreakFollow()
    follow.current = atBottom
    setFollowing(prev => (prev === atBottom ? prev : atBottom))
    if (activeSessionId && pendingRestoreRef.current?.sessionId !== activeSessionId) {
      rememberScrollPosition(activeSessionId, { atBottom, scrollTop: top })
    }
  }

  const noteFlowInteraction = (target, committed = false) => {
    const el = target?.nodeType === 1 ? target : target?.parentElement
    if (!el || typeof el.closest !== 'function') return
    if (!el.closest(INTERACTIVE_FLOW_SELECTOR)) return
    if (running) {
      if (committed && el.closest(DISCLOSURE_TARGET_SELECTOR)) {
        const until = Date.now() + LOCAL_INTERACT_MS
        localInteractUntilRef.current = until
        localDisclosureUntilRef.current = until
      }
      return
    }
    localInteractUntilRef.current = Date.now() + LOCAL_INTERACT_MS
  }

  const onFlowPointerDownCapture = (event) => noteFlowInteraction(event.target, false)
  const onFlowClickCapture = (event) => noteFlowInteraction(event.target, true)
  const onFlowKeyDownCapture = (event) => {
    if (event.key === 'Enter' || event.key === ' ') noteFlowInteraction(event.target, true)
  }

  const onWheel = (event) => {
    if (event.deltaY < 0) breakFollow(event.target)
  }

  const onTouchStart = (event) => {
    touchStartYRef.current = event.touches?.[0]?.clientY ?? null
  }

  const onTouchMove = (event) => {
    const y = event.touches?.[0]?.clientY
    if (touchStartYRef.current !== null && typeof y === 'number' && y - touchStartYRef.current > 4) {
      breakFollow(event.target)
    }
  }

  const onTouchEnd = () => {
    touchStartYRef.current = null
  }

  const onTranscriptKeyDown = (event) => {
    // A focused control that handles the key itself (menus, radio groups, lists) does not scroll the transcript.
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key !== 'PageUp' && event.key !== 'Home' && event.key !== 'ArrowUp') return
    const tag = String(event.target?.tagName ?? '').toUpperCase()
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || event.target?.isContentEditable) return
    breakFollow(event.target)
  }

  const scrollToBottom = () => {
    stopJumpCentering.current?.()
    pendingRestoreRef.current = null
    localInteractUntilRef.current = 0
    localDisclosureUntilRef.current = 0
    suppressColumnPinRef.current = false
    follow.current = true
    userBrokeFollowRef.current = false
    setFollowing(true)
    if (activeSessionId) rememberScrollPosition(activeSessionId, { atBottom: true, scrollTop: 0 })
    const node = scrollerRef.current
    if (!node) return
    const end = scrollEnd(node)
    lastScrollEndRef.current = end
    if (typeof node.scrollTo === 'function' && !reducedMotion()) {
      smoothScrollRef.current = { lastTop: node.scrollTop, until: Date.now() + 1500 }
      node.scrollTo({ top: end, behavior: 'smooth' })
    } else {
      smoothScrollRef.current = null
      pinTail(node, end)
    }
  }

  const roomMatches = Boolean(room?.id) && roomChat.view.sessionId === room.id
  const dmMatches = dmChat.displaySessionId === viewedSessionId
  const busy = isRoom ? roomChat.view.loading : (dmChat.loading || dmChat.paging)
  const canAutoLoadEarlier = isRoom
    ? Boolean(roomMatches && roomChat.view.cursor && !roomChat.view.loading && !roomChat.view.failed)
    : Boolean(dmMatches && dmChat.hasMore && !dmChat.loading && !dmChat.paging && !dmChat.pageFailed)
  const earlierCursorKey = isRoom
    ? (roomMatches ? roomCursorKey(roomChat.view.cursor) : null)
    : (dmMatches && pageBefore(dmChat.log) !== undefined ? String(pageBefore(dmChat.log)) : null)
  const autoLoadKey = isRoom ? (room?.id ? `room:${room.id}` : '') : (viewedSessionId ? `dm:${viewedSessionId}` : '')
  const autoLoadRef = useRef({
    key: '',
    fillCount: 0,
    emptyScrollCount: 0,
    tried: new Set(),
    pendingScrollBaseCount: null,
  })
  if (autoLoadRef.current.key !== autoLoadKey) {
    autoLoadRef.current = {
      key: autoLoadKey,
      fillCount: 0,
      emptyScrollCount: 0,
      tried: new Set(),
      pendingScrollBaseCount: null,
    }
  }
  const resetAutoLoad = useCallback(() => {
    autoLoadRef.current = {
      key: autoLoadKey,
      fillCount: 0,
      emptyScrollCount: 0,
      tried: new Set(),
      pendingScrollBaseCount: null,
    }
  }, [autoLoadKey])
  const loadEarlierRef = useRef(null)
  loadEarlierRef.current = (preserveScroll = true) => {
    const scroller = preserveScroll ? scrollerRef.current : undefined
    if (isRoom) {
      if (roomMatches && roomChat.view.cursor) void roomChat.load(roomChat.view.cursor, scroller)
    } else if (dmMatches && dmChat.hasMore) {
      void dmChat.loadEarlier(scroller)
    }
  }
  const jumpViewRef = useRef(viewedSessionId)
  useLayoutEffect(() => {
    const viewChanged = jumpViewRef.current !== viewedSessionId
    jumpViewRef.current = viewedSessionId
    if (!messageJump) {
      jumpProgress.current = null
      return undefined
    }
    const node = scrollerRef.current
    if (!node) return undefined
    if (viewingSubagent) {
      onSelectSubagentDepth(0)
      return undefined
    }
    if (viewChanged) return undefined
    const failed = isRoom ? roomChat.view.failed : (dmChat.failed || dmChat.pageFailed || dmChat.terminalError)
    if (jumpProgress.current?.target !== messageJump) {
      stopJumpCentering.current?.()
      jumpProgress.current = { target: messageJump, tried: new Set(), followedTail: follow.current, retryPreviousPage: busy || failed }
    }
    pendingRestoreRef.current = null
    follow.current = false
    smoothScrollRef.current = null
    keep.current = null
    setFollowing(false)
    const roomCursor = roomChat.view.cursor
    const cursor = isRoom
      ? (Number.isInteger(roomCursor?.part) ? `${roomCursor.part}:${roomCursor.beforeSeq ?? 'start'}` : null)
      : (pageBefore(dmChat.log) ?? null)
    const tried = jumpProgress.current.tried
    if (!busy && !failed) jumpProgress.current.retryPreviousPage = false
    const willRetry = !busy && failed && jumpProgress.current.retryPreviousPage
    const reachedTurnStart = !isRoom && dmChat.log.events.some(event => event.type === 'turn/start' && event.data?.turn === messageJump.turn)
    const unverifiedSyntheticDm = !isRoom && messageJump.synthetic && !messageJump.messageId && (dmChat.log.hasMore || failed)
    const allowFallback = reachedTurnStart || cursor == null || (failed && !willRetry) || tried.has(cursor)
    const row = busy || unverifiedSyntheticDm ? undefined : findMessageRow(node, messageJump, allowFallback)
    if (!row && willRetry) {
      jumpProgress.current.retryPreviousPage = false
      if (cursor !== null) loadEarlierRef.current(false)
      else if (isRoom) void roomChat.load(undefined)
      else dmChat.retry()
      return undefined
    }
    const step = messageJumpStep({ row, waiting: busy, failed, cursor }, tried)
    if (step === 'load' && tried.size < MAX_JUMP_PAGES) {
      tried.add(cursor)
      if (earlierCursorKey !== null) autoLoadRef.current.tried.add(earlierCursorKey)
      loadEarlierRef.current(false)
    } else if (step === 'found') {
      setJumpPinned(true)
      let frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          keep.current = null
          stopJumpCentering.current = watchMessageCenter(node, row, () => {
            stopJumpCentering.current = undefined
            setJumpPinned(false)
          })
          highlightMessage(row, stopJumpCentering.current)
          actions.finishMessageJump(messageJump)
        })
      })
      return () => cancelAnimationFrame(frame)
    } else if (step === 'stop' || step === 'load') {
      if (jumpProgress.current.followedTail) {
        follow.current = true
        setFollowing(true)
      }
      const notice = failed || (cursor !== null && tried.has(cursor))
        ? t('Could not load earlier messages')
        : cursor !== null
          ? t('Message is further back; scroll up to load more')
          : t('Message not found in history')
      actions.notice?.(notice)
      actions.finishMessageJump(messageJump)
    }
    return undefined
  }, [messageJump, isRoom, busy, dmChat.log, dmChat.failed, dmChat.pageFailed, dmChat.terminalError, roomChat.view, viewedSessionId, viewingSubagent, onSelectSubagentDepth, actions, scrollerRef])

  const [roomTailWindow, setRoomTailWindow] = useState({ roomId: null, count: ROOM_TAIL_MOUNT_SIZE })
  const roomTotal = isRoom ? roomChat.view.items.length : 0
  const rawRoomMounted = roomTailWindow.roomId === room?.id ? roomTailWindow.count : ROOM_TAIL_MOUNT_SIZE
  const forceRoomFull = Boolean(messageJump) || !following
  const roomHydrated = forceRoomFull || rawRoomMounted === Infinity || (roomTotal > 0 && roomTotal <= ROOM_TAIL_MOUNT_THRESHOLD)
  const roomMounted = roomHydrated ? Infinity : rawRoomMounted
  const deferRoomHead = isRoom
    && !roomHydrated
    && roomTotal > ROOM_TAIL_MOUNT_THRESHOLD
    && roomMounted < roomTotal
    && typeof requestAnimationFrame === 'function'
    && globalThis.IS_REACT_ACT_ENVIRONMENT !== true
  if (isRoom) deferHeadRef.current = deferRoomHead

  const visibleCountOf = () => (isRoom ? roomChat.view.items.length : dmVisibleRef.current.count)
  maybeAutoFillRef.current = () => {
    const tracker = autoLoadRef.current
    const isEmpty = isRoom
      ? roomChat.view.items.length === 0
      : (dmVisibleRef.current.count === 0 && !dmVisibleRef.current.hasEarlierBridge)
    if (!shouldAutoFillEarlier({
      messageJump: Boolean(messageJump),
      canAutoLoadEarlier,
      deferringHead: deferHeadRef.current,
      following: follow.current,
      isEmpty,
      scroller: scrollerRef.current,
      cursorKey: earlierCursorKey,
      fillCount: tracker.fillCount,
      tried: tracker.tried,
      maxPages: MAX_AUTO_FILL_PAGES,
    })) return
    tracker.fillCount += 1
    tracker.tried.add(earlierCursorKey)
    loadEarlierRef.current?.(false)
  }

  // While following the tail (`following === true`), automatically pull earlier pages when
  // the opening/current window has zero visible rows or does not fill the viewport yet.
  useEffect(() => {
    maybeAutoFillRef.current?.()
  }, [messageJump, canAutoLoadEarlier, following, isRoom, earlierCursorKey, contentRevision, deferRoomHead, autoLoadKey])

  // Auto-load the previous page when the user scrolls near the top, mirroring `EarlierParts`.
  // Gated on `!following` so tail-following filled views never trigger it; non-empty scrollback
  // stays unlimited while consecutive empty pages pause at `MAX_AUTO_FILL_PAGES` on `Load earlier`.
  useEffect(() => {
    const tracker = autoLoadRef.current
    if (!busy && tracker.pendingScrollBaseCount !== null) {
      const failed = isRoom ? roomChat.view.failed : dmChat.pageFailed
      if (!failed) {
        if (visibleCountOf() > tracker.pendingScrollBaseCount) tracker.emptyScrollCount = 0
        else tracker.emptyScrollCount += 1
      }
      tracker.pendingScrollBaseCount = null
    }
    if (messageJump || !canAutoLoadEarlier || following || earlierCursorKey === null || typeof IntersectionObserver !== 'function') return undefined
    if (tracker.emptyScrollCount >= MAX_AUTO_FILL_PAGES || tracker.tried.has(earlierCursorKey)) return undefined
    const topNode = earlierTopRef.current
    const rootNode = scrollerRef.current
    if (!topNode || !rootNode) return undefined
    const observer = new IntersectionObserver((entries) => {
      if (follow.current) return
      const currentTracker = autoLoadRef.current
      if (currentTracker.emptyScrollCount >= MAX_AUTO_FILL_PAGES || currentTracker.tried.has(earlierCursorKey)) return
      if (entries.some(entry => entry.isIntersecting)) {
        currentTracker.tried.add(earlierCursorKey)
        currentTracker.pendingScrollBaseCount = visibleCountOf()
        loadEarlierRef.current?.(true)
      }
    }, { root: rootNode, rootMargin: '600px 0px 0px 0px' })
    observer.observe(topNode)
    return () => observer.disconnect()
  }, [messageJump, busy, canAutoLoadEarlier, following, isRoom, earlierCursorKey, contentRevision, roomChat.view.failed, dmChat.pageFailed, scrollerRef])

  const syncScrollAfterHydration = useCallback(() => {
    const node = scrollerRef.current
    if (!node || messageJump || stopJumpCentering.current) return false
    if (keep.current !== null) {
      node.scrollTop = node.scrollHeight - keep.current
      noteScrollTop(node)
      lastScrollEndRef.current = scrollEnd(node)
      lastScrollTopRef.current = node.scrollTop
      keep.current = null
      return true
    } else if (follow.current) {
      if (suppressColumnPinRef.current || Date.now() < localInteractUntilRef.current) {
        const end = scrollEnd(node)
        const delta = end - lastScrollEndRef.current
        if (delta > 0) {
          node.scrollTop = Math.max(0, Math.min(end, (node.scrollTop ?? 0) + delta))
          noteScrollTop(node)
        }
        lastScrollEndRef.current = end
        lastScrollTopRef.current = node.scrollTop ?? 0
      } else {
        pinTail(node)
      }
      if (!deferHeadRef.current) maybeAutoFillRef.current?.()
    }
    return false
  }, [scrollerRef, messageJump, pinTail])
  const onProgrammaticScroll = useCallback((delta) => {
    const node = scrollerRef.current
    if (!node || !Number.isFinite(delta) || delta === 0) return
    lastScrollTopRef.current += delta
    lastScrollEndRef.current = scrollEnd(node)
  }, [scrollerRef])
  const onDmDeferState = useCallback((deferring, _mounted, visibleCount = 0, hasEarlierBridge = false) => {
    deferHeadRef.current = deferring
    dmVisibleRef.current = { count: visibleCount, hasEarlierBridge }
  }, [])

  const earlier = isRoom
    ? (roomChat.view.loading && roomMatches ? h(Shimmer, null, t('Loading earlier messages…'))
      : roomChat.view.failed && (roomMatches || roomChat.view.sessionId === null)
        ? h('button', {
          type: 'button',
          className: 'bt-soft',
          onClick: () => {
            resetAutoLoad()
            void roomChat.load(roomChat.view.refreshFailed ? undefined : (roomChat.view.cursor ?? undefined), scrollerRef.current)
          },
        }, t('Couldn’t load earlier messages · Retry'))
        : roomMatches && roomChat.view.cursor
          ? h('button', {
            type: 'button',
            className: 'bt-soft',
            onClick: () => {
              resetAutoLoad()
              void roomChat.load(roomChat.view.cursor, scrollerRef.current)
            },
          }, t('Load earlier'))
          : null)
    : (dmMatches && dmChat.paging ? h(Shimmer, null, t('Loading earlier messages…'))
      : dmMatches && dmChat.pageFailed
        ? h('button', {
          type: 'button',
          className: 'bt-soft',
          onClick: () => {
            resetAutoLoad()
            void dmChat.loadEarlier(scrollerRef.current)
          },
        }, t('Couldn’t load earlier messages · Retry'))
        : dmMatches && dmChat.hasMore
          ? h('button', {
            type: 'button',
            className: 'bt-soft',
            onClick: () => {
              resetAutoLoad()
              void dmChat.loadEarlier(scrollerRef.current)
            },
          }, t('Load earlier'))
          : null)

  const hasRecoveryCard = !isRoom
    && !viewingSubagent
    && viewedSessionId === activeSessionId
    && dmChat.terminalError?.code === 'bot/session-corrupt'
    && hasCorruptRecord
  const sessionNotice = !isRoom && !hasRecoveryCard && (dmChat.terminalError || dmChat.failed)
    ? h('div', { className: 'dsb-session-error', role: 'alert' },
      h('span', null, dmChat.terminalError?.code === 'bot/stream-overflow'
        ? t('Live updates paused: message too large')
        : dmChat.terminalError ? t('Session unavailable') : t('Couldn’t load this conversation')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: dmChat.retry }, t('Retry')))
    : null

  const renderRoomUserAttachments = useCallback((row) => {
    const blocks = [
      ...(Array.isArray(row.imageRefs) ? row.imageRefs.map(ref => ({ type: 'image', attachment: ref })) : []),
      ...(Array.isArray(row.fileRefs) ? row.fileRefs.map(ref => ({ type: 'file', attachment: ref })) : []),
    ]
    if (blocks.length === 0) return null
    return h(UserAttachments, { attachments: blocks, sessionId: row.sessionId ?? activeSessionId })
  }, [activeSessionId])

  const scopeRoomTarget = (target, extra) => (typeof target === 'string'
    ? { path: target, sessionId: activeSessionId, ...extra }
    : { ...target, sessionId: target?.sessionId ?? activeSessionId, ...extra })
  const openRoomFile = useMemo(
    () => (typeof actions?.openFile === 'function' ? target => actions.openFile(scopeRoomTarget(target)) : undefined),
    [actions, activeSessionId],
  )
  const revealRoomFolder = useMemo(() => (typeof actions?.revealFolder === 'function'
    ? target => actions.revealFolder(scopeRoomTarget(target))
    : openRoomFile ? target => openRoomFile(scopeRoomTarget(target, { isDir: true })) : undefined), [actions, activeSessionId, openRoomFile])
  const roomMentionBots = useMemo(
    () => (Array.isArray(roster?.bots) ? mentionableBots(roster, activeSessionId) : []),
    [roster, activeSessionId],
  )
  const renderRoomUserText = useCallback(({ text, fullText, time, mentionRefs, revealedSecrets, onToggleSecret }) => h(UserMessageText, {
    text,
    fullText,
    time,
    mentionRefs,
    bots: roomMentionBots,
    revealedSecrets,
    onToggleSecret,
    onOpenBot: actions?.openSession,
    onOpenFile: openRoomFile,
    onRevealFolder: revealRoomFolder,
  }), [roomMentionBots, actions, openRoomFile, revealRoomFolder])

  const subagentProjection = dmChat.log?.projections?.values?.subagentCatalog
  const rootSubagentCatalog = useMemo(() => {
    if (isRoom || viewingSubagent) return null
    return resolveSubagentCatalog({
      events: dmChat.log?.events,
      projections: subagentProjection === undefined ? null : { values: { subagentCatalog: subagentProjection } },
    })
  }, [isRoom, viewingSubagent, dmChat.log?.events, subagentProjection])
  const rootSubagentCatalogKey = useMemo(
    () => (rootSubagentCatalog === null ? null : JSON.stringify(rootSubagentCatalog)),
    [rootSubagentCatalog],
  )
  useEffect(() => {
    if (typeof onSubagentCatalogChange !== 'function' || rootSubagentCatalog === null) return
    onSubagentCatalogChange(rootSubagentCatalog)
  }, [rootSubagentCatalogKey, onSubagentCatalogChange])

  const hasAgentMessages = isAgent && !isRoom && (
    (Array.isArray(dmChat.log?.events)
      && dmChat.log.events.some(ev => ev?.type === 'user/message' || ev?.type === 'assistant/message' || ev?.type === 'turn/start' || ev?.type === 'tool/call'))
    || resolvePendingInboxUsers(dmChat.log).length > 0
  )
  const showAgentHero = isAgent
    && (!dmChat.loading || sessionBlank)
    && !dmChat.failed
    && !dmChat.terminalError
    && !dmChat.hasMore
    && pending.length === 0
    && dmChat.log.writing === null
    && !hasAgentMessages
  const heroCwd = dmChat.log?.header?.cwd || roster.workspace || ''

  const [jumpPinned, setJumpPinned] = useState(false)
  useEffect(() => { setJumpPinned(false) }, [viewedSessionId])
  useLayoutEffect(() => {
    if (isRoom) syncScrollAfterHydration()
  }, [isRoom, roomMounted, deferRoomHead, syncScrollAfterHydration])
  useEffect(() => {
    if (isRoom && roomHydrated && rawRoomMounted !== Infinity) {
      setRoomTailWindow({ roomId: room?.id ?? null, count: Infinity })
      return undefined
    }
    if (!deferRoomHead) return undefined
    let cancelled = false
    let idleId = null
    let timerId = setTimeout(() => {
      timerId = null
      if (cancelled) return
      const step = () => {
        if (cancelled) return
        startTransition(() => {
          setRoomTailWindow((prev) => {
            const base = prev.roomId === room?.id ? prev.count : ROOM_TAIL_MOUNT_SIZE
            const next = base + ROOM_TAIL_HYDRATE_BATCH
            return { roomId: room?.id ?? null, count: next >= roomTotal ? Infinity : next }
          })
        })
      }
      if (typeof requestIdleCallback === 'function') idleId = requestIdleCallback(step, { timeout: 600 })
      else step()
    }, 60)
    return () => {
      cancelled = true
      if (timerId !== null) clearTimeout(timerId)
      if (idleId !== null && typeof cancelIdleCallback === 'function') cancelIdleCallback(idleId)
    }
  }, [isRoom, deferRoomHead, roomHydrated, rawRoomMounted, room?.id, roomMounted, roomTotal])
  const visibleRoomItems = useMemo(() => {
    const base = deferRoomHead ? roomChat.view.items.slice(-roomMounted) : roomChat.view.items
    const pendingInbox = roomChat.view.pendingInbox
    if (!Array.isArray(pendingInbox) || pendingInbox.length === 0) return base
    const committedRids = new Set()
    for (const item of roomChat.view.items) {
      if (item?.kind === 'user' && typeof item.requestId === 'string' && item.requestId.trim() !== '') {
        committedRids.add(item.requestId.trim())
      }
    }
    const tail = pendingInbox.filter(item => !(
      typeof item?.requestId === 'string'
      && item.requestId.trim() !== ''
      && committedRids.has(item.requestId.trim())
    ))
    return tail.length > 0 ? [...base, ...tail] : base
  }, [deferRoomHead, roomChat.view.items, roomChat.view.pendingInbox, roomMounted])

  return h(Fragment, null,
    viewingSubagent ? h(SubagentLineageBar, {
      stack: subagentStack,
      rootLabel: name || t('Parent session'),
      running: dmChat.log.writing !== null,
      onBack: onPopSubagent,
      onSelectDepth: onSelectSubagentDepth,
    }) : null,
    h('div', {
      ref: scrollerRef,
      className: 'dsb-scroll',
      'data-bt-scroll': '',
      'data-bt-following-tail': following ? 'true' : 'false',
      'data-empty-hero': !viewingSubagent && showAgentHero ? '' : undefined,
      tabIndex: -1,
      onScroll,
      onWheel,
      onTouchStart,
      onTouchMove,
      onTouchEnd,
      onKeyDown: onTranscriptKeyDown,
    },
      !viewingSubagent && showAgentHero ? h(AgentEmptyHero, { cwd: heroCwd, sessionId: activeSessionId, actions, readOnly }) : null,
      h('div', { className: 'dsb-column' },
        earlier ? h('div', { ref: earlierTopRef, className: 'bt-earlier-top' }, earlier) : null,
        sessionNotice,
        h('div', {
          className: 'dsb-flow',
          'data-bt-flow': '',
          role: 'feed',
          'aria-label': name,
          'aria-busy': busy,
          onPointerDownCapture: onFlowPointerDownCapture,
          onClickCapture: onFlowClickCapture,
          onKeyDownCapture: onFlowKeyDownCapture,
        },
          !isRoom && dmChat.historyReloaded ? h('div', { key: 'history-reloaded', className: 'bt-time-sep', role: 'separator' }, t('Conversation history was reloaded')) : null,
          isRoom
            ? h(MemoChatRows, { items: visibleRoomItems, sessionId, roster, actions, useUi: hooks.useUi, clock: true, renderUserAttachments: renderRoomUserAttachments, renderUserText: renderRoomUserText })
            : h(SessionTranscript, {
              log: dmChat.log,
              sessionId: dmChat.displaySessionId ?? viewedSessionId,
              parent: viewingSubagent?.parentSessionId,
              mode: viewingSubagent?.mode,
              ancestors: subagentAncestors,
              bot,
              roster,
              actions,
              classic: isClassic,
              feed,
              readOnly: readOnly || subagentReadOnly,
              onOpenSubagent: onOpenSubagent,
              useUi: hooks.useUi,
              useRoster: hooks.useRoster,
              useWork,
              useTurnClock: hooks.useTurnClock,
              useHeldCards,
              useBrowserHolds,
              useBrowserTabs,
              useBrowserPages,
              useComputer,
              thinkingAt: dmChat.thinkingAt,
              hasMore: dmChat.hasMore,
              quietSeq: dmChat.quietSeq,
              reloadEpoch: dmChat.reloadEpoch,
              forceFullMount: Boolean(messageJump) || jumpPinned,
              scrollerRef,
              following,
              followRef: follow,
              beforeBreakFollowRef,
              reconcileAnchorRef,
              onDeferState: onDmDeferState,
              onTailHydrated: syncScrollAfterHydration,
              onProgrammaticScroll,
              registry,
            }),
          !subagentReadOnly ? h(PendingUserRows, { items: transcriptPending, sessionId: viewedSessionId, classic: isClassic, reconnecting: feedDisconnected }) : null,
          tail,
          // The Bot views' activity row (from the header pill) draws itself in here.
          !viewingSubagent ? h('div', { 'data-bt-running': '' }) : null))),
    !following ? h('button', {
      type: 'button',
      className: 'bt-to-bottom',
      'data-bt-to-bottom': '',
      'aria-label': t('Back to bottom'),
      title: t('Back to bottom'),
      onClick: scrollToBottom,
    }, h(ArrowDownIcon)) : null)
})
