// Cold-start prefetch: overlaps the initial `POST api/bot` (`state`) AND the initial DM
// `/api/bot/session` stream with locale chunk loading and initial React mount so cold start
// renders Sidebar + Chat + messages in one pass instead of a 3-step serial waterfall.
import { call } from '../../../ds-bot/src/client/api.js'
import { SESSION_STORAGE, STORAGE } from '../../../ds-bot/src/client/storage.js'
import { currentPart } from '../../../ds-bot/src/client/text.js'

const PREFETCH_SESSION_TTL_MS = 5_000
const INITIAL_SESSION_PAGE_SIZE = 40
const MAX_PREFETCH_FRAMES = 512

let pendingState = null
let prefetchedSession = null

function readStorageSafe(key, area = 'local') {
  if (typeof key !== 'string' || !key) return null
  try {
    const store = area === 'session' ? globalThis.sessionStorage : globalThis.localStorage
    return store ? store.getItem(key) : null
  } catch {
    return null
  }
}

export function predictInitialDmSession(state) {
  if (!state || typeof state !== 'object') return null
  if (readStorageSafe(STORAGE.surface, 'local') === 'agent') return null
  const bots = Array.isArray(state.bots) ? state.bots : []
  if (bots.length === 0) return null
  const saved = readStorageSafe(SESSION_STORAGE.desktopSession, 'session')
  if (saved) {
    const savedBot = bots.find(b => b?.id === saved || b?.sessionId === saved || (Array.isArray(b?.parts) && b.parts.includes(saved)))
    if (savedBot) return currentPart(savedBot)
    // If the user last had a group room or agent open, skip DM session prefetch.
    const rooms = Array.isArray(state.rooms) ? state.rooms : []
    if (rooms.some(r => r?.id === saved || r?.sessionId === saved || (Array.isArray(r?.ownParts) && r.ownParts.includes(saved)))) return null
  }
  const main = (state.mainBotId ? bots.find(b => b?.id === state.mainBotId) : null) ?? bots[0]
  return main ? currentPart(main) : null
}

function startSessionPrefetch(sessionId, openFollow) {
  if (!sessionId || prefetchedSession !== null || typeof openFollow !== 'function') return
  const buffer = []
  let listener = null
  let afterFn = null
  let closed = false
  let timer = null
  let entry = null
  const handle = openFollow({
    sessionId,
    max: INITIAL_SESSION_PAGE_SIZE,
    after: () => afterFn?.(),
  }, (event, data) => {
    if (closed) return
    if (listener) {
      listener(event, data)
      return
    }
    if (buffer.length >= MAX_PREFETCH_FRAMES) {
      entry?.dispose()
      return
    }
    buffer.push([event, data])
  })
  entry = {
    sessionId,
    handle,
    buffer,
    claim(onEvent, after) {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (prefetchedSession === entry) prefetchedSession = null
      afterFn = after ?? null
      listener = onEvent
      const queued = buffer.splice(0, buffer.length)
      return { handle, queued }
    },
    dispose() {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (prefetchedSession === entry) prefetchedSession = null
      if (!closed && !listener) {
        closed = true
        buffer.length = 0
        handle.close()
      }
    },
  }
  timer = setTimeout(() => entry.dispose(), PREFETCH_SESSION_TTL_MS)
  prefetchedSession = entry
}

export function startInitialStatePrefetch(locale, openFollow) {
  if (pendingState !== null) return pendingState.promise
  const entry = { locale: locale || 'en', promise: null, discarded: false }
  const promise = call('state', {
    since: -1,
    models: '',
    live: undefined,
    locale: entry.locale,
    avatars: 'ref',
  })
  entry.promise = promise
  promise.then((value) => {
    if (entry.discarded) return
    const sid = predictInitialDmSession(value)
    if (sid) startSessionPrefetch(sid, openFollow)
  }, () => {})
  pendingState = entry
  return promise
}

export function consumeInitialStatePrefetch(locale) {
  if (pendingState === null) return null
  const entry = pendingState
  pendingState = null
  if (entry.locale !== (locale || 'en')) {
    entry.discarded = true
    prefetchedSession?.dispose()
    return null
  }
  return entry.promise
}

export function claimPrefetchedSessionFollow(sessionId, { parent, mode, onEvent, after }) {
  if (!prefetchedSession || parent || mode) return null
  if (prefetchedSession.sessionId !== sessionId) {
    prefetchedSession.dispose()
    return null
  }
  return prefetchedSession.claim(onEvent, after)
}
