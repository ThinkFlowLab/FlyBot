const HIGHLIGHT_MS = 1800
const HIGHLIGHT_CLASS = 'bt-message-jump'

const hasMessageId = target => typeof target?.messageId === 'string' && target.messageId !== ''

export const messageJumpTarget = (sessionId, target) => (Number.isInteger(target?.turn) || hasMessageId(target))
  && !(target.group && target.synthetic && !hasMessageId(target))
  ? {
    sessionId,
    ...(Array.isArray(target?.sessionIds) && target.sessionIds.length > 0 ? { sessionIds: target.sessionIds } : {}),
    ...(Number.isInteger(target?.turn) ? { turn: target.turn } : {}),
    snippet: target.snippet,
    synthetic: target.synthetic === true,
    role: target.role,
    ...(target.group ? { group: true } : {}),
    ...(hasMessageId(target) ? { messageId: target.messageId } : {}),
  }
  : null

export const messageAnchor = (sessionId, turn, role, messageId, messageIds) => sessionId !== undefined
  ? {
    'data-bt-message-session': sessionId,
    'data-bt-message-turn': Number.isInteger(turn) ? turn : undefined,
    'data-bt-message-role': role,
    'data-bt-message-id': messageId,
    ...(Array.isArray(messageIds) && messageIds.length > 1 ? { 'data-bt-message-ids': messageIds.join(' ') } : {}),
  }
  : undefined

export const sessionEventMessageId = seq => Number.isInteger(seq) ? `event:${seq}` : undefined

const normalized = text => String(text ?? '').replace(/\s+/g, '').toLowerCase()
const rowMatchesMessageId = (row, messageId) => row.getAttribute('data-bt-message-id') === messageId
  || (row.getAttribute('data-bt-message-ids')?.split(' ').includes(messageId) ?? false)

export function findMessageRow(root, { sessionId, sessionIds, turn, snippet, synthetic, role, group, messageId }, allowFallback = true) {
  const selector = messageId ? '[data-bt-message-id]'
    : synthetic ? '[data-bt-message-session]' : `[data-bt-message-turn="${turn}"]`
  const allowedSessions = Array.isArray(sessionIds) && sessionIds.length > 0
    ? new Set([sessionId, ...sessionIds])
    : null
  const rows = [...(root?.querySelectorAll(selector) ?? [])]
    .filter((row) => {
      const rowSession = row.getAttribute('data-bt-message-session')
      return allowedSessions ? allowedSessions.has(rowSession) : rowSession === sessionId
    })
  const preferred = role === undefined ? rows : rows.filter(row => row.getAttribute('data-bt-message-role') === role)
  if (messageId) return preferred.find(row => rowMatchesMessageId(row, messageId))
  if (group) return synthetic ? undefined : preferred[0]
  const match = normalized(snippet).replace(/^…/, '')
  const matches = match ? preferred.filter(row => normalized(row.textContent).includes(match)) : []
  if (synthetic) return matches.length === 1 ? matches[0] : undefined
  return matches[0] ?? (allowFallback ? (preferred[0] ?? rows[0]) : undefined)
}

const highlights = new WeakMap()

export function highlightMessage(row, onClear) {
  highlights.get(row)?.()
  row.scrollIntoView({ block: 'center', behavior: 'instant' })
  row.classList.add(HIGHLIGHT_CLASS)
  const clear = () => {
    clearTimeout(timer)
    row.classList.remove(HIGHLIGHT_CLASS)
    highlights.delete(row)
    onClear?.()
  }
  const timer = setTimeout(clear, HIGHLIGHT_MS)
  highlights.set(row, clear)
}

const jumps = new WeakMap()

/**
 * Cancel the in-flight jump scheduled for this root, if any.
 * @param {object} root
 */
export function cancelJumpToMountedMessage(root) {
  jumps.get(root)?.()
}

/**
 * Poll briefly for a message row after navigation. One root has at most one in-flight
 * jump: a newer jump cancels the older one, and the returned cancel function stops every
 * later DOM query immediately.
 * @returns {() => void} cancel the jump
 */
export function jumpToMountedMessage(root, target, currentSession, isCurrent) {
  if (root !== null && typeof root === 'object') cancelJumpToMountedMessage(root)
  const started = Date.now()
  let timer = 0
  let cancelled = false
  const cancel = () => {
    if (cancelled) return
    cancelled = true
    clearTimeout(timer)
    if (root !== null && typeof root === 'object' && jumps.get(root) === cancel) jumps.delete(root)
  }
  const finish = () => {
    if (root !== null && typeof root === 'object' && jumps.get(root) === cancel) jumps.delete(root)
  }
  const find = () => {
    if (cancelled) return
    if (!isCurrent() || Date.now() - started >= 2000) { finish(); return }
    const row = currentSession() === target.sessionId ? findMessageRow(root, target) : undefined
    if (row) { highlightMessage(row); finish(); return }
    if (!cancelled) timer = setTimeout(find, 50)
  }
  if (root !== null && typeof root === 'object') jumps.set(root, cancel)
  timer = setTimeout(find, 0)
  return cancel
}

const PAGE_GAP_MS = 150
let earlierContinuationSeq = 0

const sessionSnapshot = session => (typeof session?.getSnapshot === 'function' ? session.getSnapshot() : session)

/**
 * Adapt a DSH session-controller `SessionFace` (or a lazy getter returning one) to the
 * paging interface `jumpToMessageThroughHistory` consumes. Lifecycle state is read
 * through the public `getSnapshot()` contract (falling back to plain test stubs).
 * `loadOlder` never throws: a failing page resolves inside the controller and surfaces
 * through `snapshot.historyLoadStatus === 'error'`.
 */
export const sessionHistoryPaging = (sessionOrGetter) => {
  if (sessionOrGetter === undefined || sessionOrGetter === null) return null
  const resolve = typeof sessionOrGetter === 'function' ? sessionOrGetter : () => sessionOrGetter
  return {
    ready: () => sessionSnapshot(resolve())?.openState === 'open',
    hasMore: () => sessionSnapshot(resolve())?.hasMore === true,
    loading: () => sessionSnapshot(resolve())?.loadingOlder === true,
    failed: () => sessionSnapshot(resolve())?.historyLoadStatus === 'error',
    loadOlder: () => {
      const session = resolve()
      if (session && typeof session.loadOlder === 'function') void session.loadOlder()
    },
  }
}

/**
 * True only when a group session has collapsed earlier parts rendered inline above a
 * handoff trigger (`EarlierParts`). Single-part rooms and rooms whose current part began
 * as a clean part (history kept behind the closed `CleanPartHistory` modal) have no
 * inline earlier-parts surface to steer.
 */
export function hasInlineEarlierParts(room, sessionId) {
  const ownParts = Array.isArray(room?.ownParts) ? room.ownParts : []
  if (ownParts.length === 0) return false
  const currentId = room?.sessionId ?? room?.id
  const index = sessionId === currentId ? ownParts.length : ownParts.indexOf(sessionId)
  if (index <= 0) return false
  const cleanParts = Array.isArray(room?.cleanParts) ? room.cleanParts : []
  return !cleanParts.includes(ownParts[index - 1])
}

/**
 * Build the `jumpToMessageThroughHistory` continuation adapter that coordinates with
 * `EarlierParts` through the shared `ui` store. Each continuation owns a unique jump id
 * so cancellation or completion only clears its own `ui.jumpEarlier` state.
 */
export function createEarlierContinuation({ sessionId, messageId, room, ui, isMounted }) {
  if (typeof messageId !== 'string' || !messageId.startsWith('line:')) return undefined
  if (!hasInlineEarlierParts(room, sessionId)) return undefined
  const id = ++earlierContinuationSeq
  const own = () => {
    const current = ui.getSnapshot()?.jumpEarlier
    return current?.id === id ? current : null
  }
  return {
    start: () => ui.set(state => ({ ...state, jumpEarlier: { id, sessionId, messageId, status: 'loading' } })),
    ...(typeof isMounted === 'function' ? { mounted: () => isMounted(sessionId) === true } : {}),
    done: () => own()?.status === 'done',
    limited: () => own()?.status === 'limited',
    failed: () => own()?.status === 'error',
    cancel: () => ui.set(state => (state?.jumpEarlier?.id === id ? { ...state, jumpEarlier: null } : state)),
  }
}

/**
 * Jump to a message that may sit outside the mounted window: poll the DOM exactly like
 * `jumpToMountedMessage`, and once `settleMs` passes without a hit, page the session's
 * older history in until the row mounts, the history runs out, or the page cap is hit.
 *
 * `paging` is null when the surface cannot load earlier history (the jump then behaves
 * like `jumpToMountedMessage`, except the failure is reported instead of silent):
 * - ready(): the history stream can take a page right now
 * - loading(): a page is in flight
 * - failed(): the last page failed to load
 * - hasMore(): older events remain
 * - loadOlder(): start one page; it must not throw
 *
 * A group chat's history continues outside the session's event stream, in the collapsed
 * earlier parts the host pages separately. `continuation` drives and reports that
 * second channel:
 * - start(): tell the earlier-parts surface to walk its pages back
 * - mounted?(): whether an earlier-parts surface is mounted to answer `start()`
 * - done(): the earlier parts ran out — the conversation is truly exhausted
 * - limited?(): the earlier parts hit their automatic page cap — report 'limited'
 * - failed(): the earlier parts failed to load — the search cannot complete
 * - cancel?(): release any shared UI jump state when the jump ends or is cancelled
 *
 * `onFinished` fires exactly once with 'found' | 'exhausted' | 'limited' | 'unavailable',
 * unless the jump is cancelled or superseded first — a cancelled jump never reports.
 * @returns {() => void} cancel the jump
 */
export function jumpToMessageThroughHistory(root, target, currentSession, isCurrent, paging, {
  settleMs = 2000,
  maxPages = 20,
  maxDurationMs = 45_000,
  notReadyTimeoutMs = 5000,
  continuationMountTimeoutMs = 1500,
  continuation,
  onFinished,
} = {}) {
  if (root !== null && typeof root === 'object') cancelJumpToMountedMessage(root)
  const started = Date.now()
  let timer = 0
  let cancelled = false
  let finished = false
  let outcome = null
  let pages = 0
  let lastPageAt = 0
  let pageFailures = 0
  let notReadySince = null
  let awaitingPage = false
  let continuationStarted = false
  let continuationStartedAt = 0
  let continuationStopped = false
  const stopContinuation = () => {
    if (!continuationStarted || continuationStopped) return
    continuationStopped = true
    try { continuation?.cancel?.() } catch {}
  }
  const cancel = () => {
    if (cancelled) return
    cancelled = true
    clearTimeout(timer)
    if (root !== null && typeof root === 'object' && jumps.get(root) === cancel) jumps.delete(root)
    stopContinuation()
  }
  const finish = (result) => {
    if (finished || cancelled) return
    finished = true
    outcome = outcome ?? result ?? 'unavailable'
    clearTimeout(timer)
    if (root !== null && typeof root === 'object' && jumps.get(root) === cancel) jumps.delete(root)
    stopContinuation()
    if (isCurrent()) onFinished?.(outcome)
  }
  const tick = () => {
    if (cancelled || finished) return
    if (!isCurrent()) { finish(); return }
    // Poll the mounted DOM; a hit ends the jump however deep the history had to go.
    if (currentSession() === target.sessionId) {
      const row = findMessageRow(root, target)
      if (row) {
        highlightMessage(row)
        outcome = 'found'
        finish()
        return
      }
    }
    const now = Date.now()
    if (now - started < settleMs) { timer = setTimeout(tick, 50); return }
    // No paging on this surface: the plain poll window applies, then the failure is told.
    if (paging == null) {
      if (now - started >= settleMs) finish('unavailable')
      else timer = setTimeout(tick, 50)
      return
    }
    // Beyond the hard cap a jump must always resolve: while earlier parts still load,
    // the honest verdict is "further back", not "not found".
    if (now - started >= maxDurationMs) { finish(continuation ? 'limited' : 'exhausted'); return }
    if (paging.loading?.() === true) { awaitingPage = true; timer = setTimeout(tick, 50); return }
    if (awaitingPage) {
      awaitingPage = false
      if (paging.failed?.() === true) {
        // Count each real load cycle once so a fast failure (< PAGE_GAP_MS) still gets
        // one retry instead of burning the retry budget while waiting out the gap.
        pageFailures += 1
        if (pageFailures >= 2) { finish('unavailable'); return }
      } else {
        // A page completed without an error: the failure streak is over.
        pageFailures = 0
      }
    }
    if (paging.ready?.() !== true) {
      // The stream is not open yet (or binding is still arriving after async refresh),
      // and a cold stream reports hasMore false before it has loaded anything — readiness
      // must gate every verdict. An unopenable history resolves as unavailable after
      // notReadyTimeoutMs rather than polling forever.
      notReadySince = notReadySince ?? now
      if (now - notReadySince >= notReadyTimeoutMs) { finish('unavailable'); return }
      timer = setTimeout(tick, 100)
      return
    }
    notReadySince = null
    if (paging.hasMore?.() !== true) {
      // The session stream is exhausted. A conversation that continues in collapsed
      // earlier parts is not: start that channel once, then keep polling the DOM
      // while it loads — the end of it is the end of the search, hitting its page cap
      // reports 'limited' immediately, and its failure is a load failure, not "not found".
      if (continuation) {
        if (!continuationStarted) {
          continuationStarted = true
          continuationStartedAt = now
          try { continuation.start?.() } catch {}
        }
        if (continuation.failed?.() === true) { finish('unavailable'); return }
        if (continuation.limited?.() === true) { finish('limited'); return }
        if (continuation.done?.() === true) { finish('exhausted'); return }
        if (typeof continuation.mounted === 'function'
          && continuation.mounted() !== true
          && now - continuationStartedAt >= continuationMountTimeoutMs) {
          // No earlier-parts surface ever answered start(): the walk in the collapsed
          // parts never ran, so nothing was searched there — this is a plain load
          // failure, not "the conversation ran out". Only an explicit done() verdict
          // earns 'exhausted'.
          finish('unavailable')
          return
        }
        timer = setTimeout(tick, 100)
        return
      }
      finish('exhausted')
      return
    }
    if (pages >= maxPages) { finish('limited'); return }
    if (now - lastPageAt < PAGE_GAP_MS) { timer = setTimeout(tick, lastPageAt + PAGE_GAP_MS - now + 10); return }
    pages += 1
    lastPageAt = now
    awaitingPage = true
    try { paging.loadOlder() } catch { finish('unavailable'); return }
    timer = setTimeout(tick, 50)
  }
  if (root !== null && typeof root === 'object') jumps.set(root, cancel)
  timer = setTimeout(tick, 0)
  return cancel
}

export function messageJumpStep({ row, waiting, failed, cursor }, triedCursors) {
  if (row) return 'found'
  if (waiting) return 'wait'
  if (failed || cursor == null || triedCursors.has(cursor)) return 'stop'
  return 'load'
}
