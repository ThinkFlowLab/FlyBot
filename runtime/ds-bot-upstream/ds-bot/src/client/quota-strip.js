// Compact, auto-refreshed quota meters for local agent CLIs and isolated accounts.
// Auto-fetched and kept warm in Settings → Usage (top-level Quotas card) and expanded
// on demand in Settings → Models → Local agents so the account list stays uncluttered.
// Follows T3 Code and Orca patterns:
// - Automatic fetch on mount in Usage for signed-in quota-capable routes & accounts.
// - Focus/visibility-gated periodic refresh while open, zero polling when hidden/closed.
// - Keep-last-good presentation during refreshes and transient failures (no jarring clears).
// - Compact progress bar + tabular remaining % + relative reset countdown (exact time on hover).
import { createElement as h, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AgentLogo } from './agent-cards.js'
import { call } from './api.js'
import { dateLocale, t } from './i18n.js'
import { ResetIcon } from './icons.js'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'
import { HOVER_TIMING, createHoverGroup, useHoverIntent } from './ui/hover.js'
import { useScrollFade } from './ui/scroll-fade.js'

const AUTO_REFRESH_MS = 120_000
const RETURN_REFETCH_MS = 60_000
const CLOCK_TICK_MS = 30_000
const CLIENT_CACHE_TTL_MS = 55_000
const QUOTA_WARM_DEBOUNCE_MS = 45_000

const isVisiblePage = () => (typeof document === 'undefined' ? true : document.visibilityState !== 'hidden')

// Shared in-memory quota cache across Settings → Models and Settings → Usage so
// prefetched readings are immediately available on hover and across tab switches.
// Monotonic sequence gates (`nextQuotaSeq`, `globalMinSeq`, `routeMinSeq`) prevent
// superseded prefetches or pre-invalidation requests from backfilling stale data.
let nextQuotaSeq = 1
let globalMinSeq = 0
let globalInvalidatedAt = 0
let lastQuotaWarmAt = 0
let quotaWarmDisabled = false
const routeMinSeq = new Map() // route -> min valid seq
const routeInvalidatedAt = new Map() // route -> timestamp of last explicit invalidation
const quotaCache = new Map() // route -> { result, updatedAt }
const quotaInFlight = new Map() // route -> { promise, refresh, seq }
const quotaListeners = new Set()

const minSeqFor = route => Math.max(globalMinSeq, routeMinSeq.get(route) ?? 0)

const notifyQuotaListeners = () => {
  for (const listener of [...quotaListeners]) listener()
}

function seedQuotaEntry(route, value) {
  if (!route || value === null || value === undefined) return false
  const invalidatedAt = Math.max(globalInvalidatedAt, routeInvalidatedAt.get(route) ?? 0)
  if (invalidatedAt > 0 && (typeof value.fetchedAt !== 'number' || value.fetchedAt < invalidatedAt)) {
    return false
  }
  const existing = quotaCache.get(route)?.result
  if (existing === undefined || existing === null || ((value.fetchedAt ?? 0) > (existing.fetchedAt ?? 0))) {
    quotaCache.set(route, { result: value, updatedAt: value.fetchedAt ?? Date.now() })
    return true
  }
  return false
}

function readSharedQuota(route, { refresh = false } = {}) {
  if (!route) return Promise.resolve(null)
  const existingFlight = quotaInFlight.get(route)
  // Reuse an in-flight probe unless a forced refresh needs to supersede a background prefetch.
  if (existingFlight !== undefined && (!refresh || existingFlight.refresh)) {
    return existingFlight.promise
  }
  const cached = quotaCache.get(route)
  if (!refresh && cached !== undefined && (Date.now() - cached.updatedAt) < CLIENT_CACHE_TTL_MS) {
    return Promise.resolve(cached.result)
  }
  if (refresh) routeMinSeq.set(route, nextQuotaSeq++)
  const seq = nextQuotaSeq++
  const promise = call('local-agent-quota', { route, ...(refresh ? { refresh: true } : {}) })
    .then((result) => {
      if (seq >= minSeqFor(route)) {
        quotaCache.set(route, { result, updatedAt: Date.now() })
      }
      return result
    }, () => {
      const prev = quotaCache.get(route)?.result
      const next = prev?.status === 'ok'
        ? { ...prev, stale: true, staleError: 'probe-failed' }
        : { status: 'error', fetchedAt: null, groups: [], unsupportedReason: null, error: 'probe-failed' }
      if (seq >= minSeqFor(route)) {
        quotaCache.set(route, { result: next, updatedAt: Date.now() })
      }
      return next
    })
    .finally(() => {
      if (quotaInFlight.get(route)?.promise === promise) quotaInFlight.delete(route)
      notifyQuotaListeners()
    })
  quotaInFlight.set(route, { promise, refresh, seq })
  notifyQuotaListeners()
  return promise
}

export function invalidateClientQuotas(routes = null) {
  const now = Date.now()
  if (routes === null) {
    globalMinSeq = nextQuotaSeq++
    globalInvalidatedAt = now
    quotaCache.clear()
    quotaInFlight.clear()
  } else {
    for (const route of routes) {
      if (!route) continue
      routeMinSeq.set(route, nextQuotaSeq++)
      routeInvalidatedAt.set(route, now)
      quotaCache.delete(route)
      quotaInFlight.delete(route)
    }
  }
  notifyQuotaListeners()
}

// Warms both host and client quota caches when Settings opens in a local browser session.
// Skips headless/Node test contexts without an http(s) origin and latches off when a remote
// host refuses COMPUTER_ONLY quota endpoints.
export function warmClientQuotas() {
  if (quotaWarmDisabled) return
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof fetch !== 'function') return
  const origin = typeof window.location?.origin === 'string' ? window.location.origin : ''
  if (!/^https?:/i.test(origin)) return
  const now = Date.now()
  if (now - lastQuotaWarmAt < QUOTA_WARM_DEBOUNCE_MS) return
  lastQuotaWarmAt = now
  const seq = nextQuotaSeq++
  void call('local-agent-quotas').then((response) => {
    const entries = response?.quotas
    if (!entries || typeof entries !== 'object') return
    let changed = false
    for (const [route, value] of Object.entries(entries)) {
      if (!route || value === null || value === undefined) continue
      if (seq < minSeqFor(route)) continue
      if (seedQuotaEntry(route, value)) changed = true
    }
    if (changed) notifyQuotaListeners()
  }, (failure) => {
    if (failure?.code === 'bot/refused' || failure?.code === 'bot/not-found') {
      quotaWarmDisabled = true
    }
  })
}

export function formatResetCountdown(resetAt, now = Date.now()) {
  if (typeof resetAt !== 'number' || !Number.isFinite(resetAt)) return null
  const diff = resetAt - now
  if (diff <= 0) return t('Now')
  const totalMins = Math.ceil(diff / 60_000)
  if (totalMins < 60) return t('{m}m', { m: Math.max(1, totalMins) })
  const totalHours = Math.floor(totalMins / 60)
  const remMins = totalMins % 60
  if (totalHours < 24) {
    return remMins > 0 ? t('{h}h {m}m', { h: totalHours, m: remMins }) : t('{h}h', { h: totalHours })
  }
  const days = Math.floor(totalHours / 24)
  const remHours = totalHours % 24
  return remHours > 0 ? t('{d}d {h}h', { d: days, h: remHours }) : t('{d}d', { d: days })
}

function windowLabel(entry) {
  if (typeof entry?.label === 'string' && entry.label !== '') {
    return entry.label === 'Monthly spend' ? t('Monthly spend') : entry.label
  }
  if (entry?.window === '5h') return t('5h')
  if (entry?.window === 'weekly') return t('Weekly')
  if (entry?.window === 'monthly') return t('Monthly')
  return entry?.window ?? ''
}

function quotaTone(remainingFraction, disabled) {
  if (disabled || remainingFraction === null) return 'muted'
  if (remainingFraction === 0) return 'danger'
  if (remainingFraction <= 0.2) return 'warn'
  return 'ok'
}

function formatPlanBadge(planType) {
  if (typeof planType !== 'string' || planType.trim() === '') return null
  const raw = planType.trim().replace(/_/g, ' ')
  return raw.charAt(0).toUpperCase() + raw.slice(1)
}

// Automatically fetches and keeps quota readings warm for `routes` while the view is mounted
// and visible. Seeds immediately from both the shared client cache and any cached snapshots
// attached to the agent list, so hovering a row or switching between Models and Usage shows
// readings with zero wait.
export function useAutoQuotas(routes, initialByRoute = {}) {
  const [, bump] = useState(0)
  const mounted = useRef(true)
  const lastFetchedAt = useRef(0)
  const seededSnapshots = useRef(new Map())
  const routeKey = useMemo(() => routes.join('\u0000'), [routes])
  const routesRef = useRef(routes)
  routesRef.current = routes

  // Seed only when a new host snapshot reference arrives so explicit cache invalidations
  // are never undone by re-renders carrying the previous view's cached snapshot.
  useEffect(() => {
    let changed = false
    for (const [route, value] of Object.entries(initialByRoute)) {
      if (!route || value === null || value === undefined) continue
      if (seededSnapshots.current.get(route) === value) continue
      seededSnapshots.current.set(route, value)
      if (seedQuotaEntry(route, value)) changed = true
    }
    if (changed) notifyQuotaListeners()
  }, [initialByRoute])

  useEffect(() => {
    mounted.current = true
    const onChange = () => { if (mounted.current) bump(n => n + 1) }
    quotaListeners.add(onChange)
    return () => {
      mounted.current = false
      quotaListeners.delete(onChange)
    }
  }, [])

  const fetchRoutes = useCallback(async (targetRoutes, { refresh = false } = {}) => {
    const unique = [...new Set(targetRoutes.filter(Boolean))]
    if (unique.length === 0) return
    await Promise.all(unique.map(route => readSharedQuota(route, { refresh })))
    lastFetchedAt.current = Date.now()
  }, [])

  const refreshOne = useCallback((route) => {
    void fetchRoutes([route], { refresh: true })
  }, [fetchRoutes])

  const refreshRoutes = useCallback((targetRoutes, force = true) => {
    void fetchRoutes(targetRoutes, { refresh: force })
  }, [fetchRoutes])

  const refreshAll = useCallback((force = true) => {
    void fetchRoutes(routesRef.current, { refresh: force })
  }, [fetchRoutes])

  // Auto-fetch on mount / route list change, then gently refresh while visible.
  useEffect(() => {
    if (routesRef.current.length === 0) return undefined
    void fetchRoutes(routesRef.current, { refresh: false })

    const timer = typeof setInterval === 'function'
      ? setInterval(() => {
        if (!mounted.current || !isVisiblePage()) return
        void fetchRoutes(routesRef.current, { refresh: false })
      }, AUTO_REFRESH_MS)
      : null

    const onVisibility = () => {
      if (!mounted.current || !isVisiblePage()) return
      if (Date.now() - lastFetchedAt.current >= RETURN_REFETCH_MS) {
        void fetchRoutes(routesRef.current, { refresh: false })
      }
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibility)
    }
    return () => {
      if (timer !== null) clearInterval(timer)
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibility)
      }
    }
  }, [routeKey, fetchRoutes])

  const quotas = {}
  const loadingByRoute = {}
  for (const route of routes) {
    const cached = quotaCache.get(route)
    if (cached !== undefined) quotas[route] = cached.result
    if (quotaInFlight.has(route)) loadingByRoute[route] = true
  }

  return { quotas, loadingByRoute, refreshOne, refreshRoutes, refreshAll }
}

function MeterRow({ entry, now, datetime, percent, reserveReset = false }) {
  const label = windowLabel(entry)
  const disabled = entry.disabled === true
  const fraction = disabled ? null : entry.remainingFraction
  const tone = quotaTone(fraction, disabled)
  const pct = fraction === null ? null : Math.round(fraction * 100)
  const valueText = disabled ? t('Paused')
    : fraction === null ? '—'
      : fraction === 0 ? '0%'
        : percent.format(fraction)
  const valueLabel = fraction === null && !disabled ? t('Remaining quota unknown') : undefined
  const countdown = entry.resetAt != null ? formatResetCountdown(entry.resetAt, now) : null
  const resetTitle = entry.resetAt != null ? t('Resets: {time}', { time: datetime.format(entry.resetAt) }) : undefined
  const barWidth = fraction === null ? 0 : Math.min(100, Math.max(0, Math.round(fraction * 100)))

  return h('div', { className: 'bt-la-q-meter', 'data-tone': tone },
    h('span', { className: 'bt-la-q-name' }, label),
    h('span', { className: 'bt-la-q-track', role: 'progressbar', 'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': 100, ...(pct !== null ? { 'aria-valuenow': pct } : {}) },
      h('span', { className: 'bt-la-q-fill', style: { width: `${barWidth}%` } })),
    h('span', { className: 'bt-la-q-pct', ...(valueLabel ? { 'aria-label': valueLabel, title: valueLabel } : {}) }, valueText),
    countdown !== null
      ? h('time', { className: 'bt-la-q-reset', dateTime: new Date(entry.resetAt).toISOString(), title: resetTitle }, countdown)
      : reserveReset ? h('span', { className: 'bt-la-q-reset', 'aria-hidden': true }) : null)
}

export function QuotaStrip({ result, loading, onRefresh, compact = false }) {
  const [now, setNow] = useState(() => Date.now())
  const hasReset = result?.status === 'ok' && result.groups?.some(g => g.windows?.some(w => w.resetAt != null))
  useEffect(() => {
    if (!hasReset || typeof setInterval !== 'function') return undefined
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS)
    return () => clearInterval(timer)
  }, [hasReset])

  const locale = dateLocale()
  const datetime = useMemo(() => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }), [locale])
  const percent = useMemo(() => new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 }), [locale])

  // Signed-out or API-key accounts stay completely silent (row already indicates sign-in state).
  if (!loading && result?.status === 'unsupported' && (result.unsupportedReason === 'not-signed-in' || result.unsupportedReason === 'api-key')) {
    return null
  }
  if (!loading && (result === null || result === undefined)) return null

  const refreshBtn = onRefresh
    ? h('button', {
      type: 'button',
      className: 'bt-la-q-refresh',
      disabled: loading,
      'data-spinning': loading ? 'true' : undefined,
      title: result?.fetchedAt != null
        ? t('Last checked: {time}', { time: datetime.format(result.fetchedAt) })
        : t('Refresh quota'),
      'aria-label': t('Refresh quota'),
      onClick: onRefresh,
    }, h(ResetIcon))
    : null

  // Initial loading with no cached data yet.
  if (loading && (result === null || result === undefined || result.status !== 'ok')) {
    return h('div', { className: compact ? 'bt-la-quota bt-la-quota-compact' : 'bt-la-quota', role: 'status', 'aria-label': t('Checking quota…') },
      h('div', { className: 'bt-la-q-loading' },
        h('span', { className: 'bt-la-q-skel' }),
        h('span', { className: 'bt-la-q-hint' }, t('Checking quota…'))))
  }

  if (result?.status === 'unsupported') {
    const msg = result.unsupportedReason === 'version'
      ? t('Update CLI to view quota')
      : result.unsupportedReason === 'unavailable'
        ? t('Quota is unavailable.')
        : t('Quota is not supported.')
    return h('div', { className: compact ? 'bt-la-quota bt-la-quota-compact' : 'bt-la-quota' },
      h('div', { className: 'bt-la-q-status' },
        h('span', { className: 'bt-la-q-hint', role: 'status' }, msg),
        refreshBtn))
  }

  if (result?.status === 'error') {
    const msg = result.error === 'rate-limited'
      ? t('Quota rate limited — try again later.')
      : t('Could not check quota.')
    return h('div', { className: compact ? 'bt-la-quota bt-la-quota-compact' : 'bt-la-quota' },
      h('div', { className: 'bt-la-q-status' },
        h('span', { className: 'bt-la-q-hint', role: 'alert' }, msg),
        onRefresh
          ? h('button', { type: 'button', className: 'bt-la-q-retry', disabled: loading, onClick: onRefresh }, t('Try again'))
          : null))
  }

  const groups = result?.groups ?? []
  const multiGroup = groups.length > 1 || groups.some(g => g.label !== null)
  const plan = formatPlanBadge(result?.planType)

  if (groups.length === 0) {
    return h('div', { className: compact ? 'bt-la-quota bt-la-quota-compact' : 'bt-la-quota' },
      h('div', { className: 'bt-la-q-status' },
        h('span', { className: 'bt-la-q-hint' }, t('No quota data reported.')),
        refreshBtn))
  }

  const meta = h('div', { className: 'bt-la-q-meta' },
    plan ? h('span', { className: 'bt-la-q-plan' }, plan) : null,
    result.stale === true
      ? h('span', { className: 'bt-la-q-stale', title: t('Refresh failed — showing cached data') }, t('Cached'))
      : null,
    refreshBtn)

  if (!multiGroup) {
    const windows = groups[0]?.windows ?? []
    return h('div', { className: compact ? 'bt-la-quota bt-la-quota-compact' : 'bt-la-quota' },
      h('div', { className: 'bt-la-q-inline' },
        h('div', { className: 'bt-la-q-meters' },
          windows.map((entry, at) => h(MeterRow, { key: `${entry.window}:${entry.label ?? at}`, entry, now, datetime, percent }))),
        meta))
  }

  return h('div', { className: compact ? 'bt-la-quota bt-la-quota-compact' : 'bt-la-quota' },
    h('div', { className: 'bt-la-q-groups' },
      groups.map((group, index) => h('div', { key: group.label ?? index, className: 'bt-la-quota-group' },
        h('div', { className: 'bt-la-q-group-head' },
          h('span', { className: 'bt-la-quota-label', title: group.description ?? undefined }, group.label ?? t('Unnamed model')),
          index === 0 ? meta : null),
        h('div', { className: 'bt-la-q-meters' },
          group.windows.map((entry, at) => h(MeterRow, { key: `${entry.window}:${entry.label ?? at}`, entry, now, datetime, percent, reserveReset: hasReset })))))))
}

const SIGNED_OUT_STATES = new Set(['signed-out', 'not-signed-in', 'logged-out', 'needs-login', 'unauthenticated'])

function isSignedOutState(value) {
  if (value === false) return true
  if (typeof value !== 'string') return false
  return SIGNED_OUT_STATES.has(value.trim().toLowerCase().replace(/[\s_]+/g, '-'))
}

function accountsByRoute(accountsView) {
  const list = Array.isArray(accountsView) ? accountsView : (accountsView?.accounts ?? [])
  const map = new Map()
  for (const item of list) {
    const route = item?.route ?? (item?.profileId ? `${item.baseRoute}@${item.profileId}` : item?.baseRoute)
    if (typeof route === 'string' && route !== '') map.set(route, item)
  }
  return map
}

// Builds ordered quota rows from `local-agents` (and optional `local-agent-accounts`
// metadata from the multi-account center), grouping each CLI's Global login with its
// named accounts directly beneath it.
export function collectQuotaTargets(view, accountsView = null) {
  if (!view || view.available === false) return []
  const rich = accountsByRoute(accountsView)
  const profiles = view.profiles ?? []
  const items = []
  const seenProfiles = new Set()

  const pushProfile = (profile) => {
    if (seenProfiles.has(profile.route)) return
    seenProfiles.add(profile.route)
    if (profile.available === false || profile.supportsQuota !== true) return
    const extra = rich.get(profile.route)
    if (isSignedOutState(extra?.loginState ?? profile.signedIn)) return
    items.push({
      route: profile.route,
      name: profile.displayName ?? profile.name,
      accountLabel: typeof extra?.accountLabel === 'string' && extra.accountLabel.trim() !== '' ? extra.accountLabel.trim() : null,
      quota: profile.quota ?? null,
    })
  }

  for (const agent of view.detected ?? []) {
    if (agent.supportsQuota === true) {
      const extra = rich.get(agent.route)
      if (!isSignedOutState(extra?.loginState ?? agent.signedIn)) {
        items.push({
          route: agent.route,
          name: agent.name,
          accountLabel: typeof extra?.accountLabel === 'string' && extra.accountLabel.trim() !== '' ? extra.accountLabel.trim() : null,
          quota: agent.quota ?? null,
        })
      }
    }
    for (const profile of profiles) {
      if (profile.baseRoute === agent.route) pushProfile(profile)
    }
  }
  for (const profile of profiles) pushProfile(profile)
  return items
}

const POPOVER_MAX_WIDTH = 360
const PATHS_POPOVER_MAX_WIDTH = 340
const POPOVER_MAX_HEIGHT = 340
const QUOTA_HOVER_GROUP = createHoverGroup()

// Shared active-popover coordinator:
// - Hovering another row immediately replaces a hover-opened card so lower rows stay unobstructed.
// - Clicking a row pins its card so loose mouse movement never dismisses it; hover on sibling
//   rows will not steal focus from a pinned card until the user clicks elsewhere, clicks the row
//   again, presses Escape, or scrolls.
let activeHover = null // { close: () => void, pinned: boolean }
function claimHoverSlot(closeFn, pinned = false) {
  if (activeHover && activeHover.close !== closeFn) activeHover.close()
  activeHover = { close: closeFn, pinned }
}
function releaseHoverSlot(closeFn) {
  if (activeHover?.close === closeFn) activeHover = null
}
function otherPinned(closeFn) {
  return Boolean(activeHover?.pinned && activeHover.close !== closeFn)
}
export function closeActiveQuotaPopover() {
  if (activeHover) activeHover.close()
}

function quotaVisible(result, loading) {
  if (loading) return true
  if (result === null || result === undefined) return false
  if (result.status === 'unsupported' && (result.unsupportedReason === 'not-signed-in' || result.unsupportedReason === 'api-key')) {
    return false
  }
  return true
}

function computePopoverPlace(rect, pathsOnly = false) {
  if (!rect || (rect.width === 0 && rect.height === 0)) return { style: { right: 16, top: 16 }, side: 'bottom' }
  const vw = typeof window === 'undefined' ? 1280 : window.innerWidth
  const vh = typeof window === 'undefined' ? 800 : window.innerHeight
  const width = Math.max(0, Math.min(pathsOnly ? PATHS_POPOVER_MAX_WIDTH : POPOVER_MAX_WIDTH, vw - 24))
  // Anchor toward the right half of the row so the left column of agent logos, names,
  // and accounts below stays completely unobstructed while scanning down the list.
  const desiredLeft = rect.right - width - 16
  const left = Math.max(12, Math.min(desiredLeft, Math.max(12, vw - width - 12)))
  const below = Math.max(0, vh - rect.bottom)
  const above = Math.max(0, rect.top)
  const needed = pathsOnly ? 140 : 220
  const openBelow = below >= needed || below >= above
  const avail = openBelow ? below : above
  const maxHeight = Math.min(POPOVER_MAX_HEIGHT, Math.max(0, Math.floor(avail - 16)))
  return openBelow
    ? { style: { left, top: rect.bottom + 4, maxHeight }, side: 'bottom' }
    : { style: { left, bottom: vh - rect.top + 4, maxHeight }, side: 'top' }
}

// Wraps a Local agents row so:
// - Hovering opens ONE unified right-aligned detail card (quick peek, never blocks left names;
//   path-only cards stay pointer-events:none while unpinned so scanning straight down never snags).
// - Clicking (or pressing Enter/Space on) the row body pins the card open without strict
//   mouse-leave dismissal, making it easy to read multi-group quotas, click refresh, or copy paths.
export function QuotaHoverRow({
  route = null,
  supportsQuota = true,
  initialQuota = null,
  quota = undefined,
  loading: controlledLoading = undefined,
  onRefresh = undefined,
  paths = [],
  disabled = false,
  children,
}) {
  const popId = useId()
  const anchorRef = useRef(null)
  const popRef = useRef(null)
  const popBodyRef = useRef(null)
  const mounted = useRef(true)
  const seededInitial = useRef(null)
  const [place, setPlace] = useState(null)
  const [pinned, setPinned] = useState(false)
  const [, bump] = useState(0)
  const managed = quota !== undefined || controlledLoading !== undefined || onRefresh !== undefined
  const open = !disabled && place !== null
  const openRef = useRef(open)
  openRef.current = open
  const pinnedRef = useRef(pinned)
  pinnedRef.current = pinned
  const closeNowRef = useRef(null)
  const openNowRef = useRef(null)

  const clearOpenState = useCallback(() => {
    releaseHoverSlot(closeNowRef.current)
    if (mounted.current) {
      setPinned(false)
      setPlace(null)
    }
  }, [])

  const hover = useHoverIntent({
    group: QUOTA_HOVER_GROUP,
    openDelay: HOVER_TIMING.CARD_OPEN_MS,
    closeDelay: HOVER_TIMING.CARD_LEAVE_MS,
    disabled,
    onOpen: (reason) => {
      if (reason !== 'pin') openNowRef.current?.(false)
    },
    onClose: clearOpenState,
  })

  const closeNow = useCallback(() => {
    hover.closeNow('close', { cool: false })
    clearOpenState()
  }, [hover, clearOpenState])
  closeNowRef.current = closeNow

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      releaseHoverSlot(closeNow)
    }
  }, [closeNow])

  useEffect(() => {
    if (managed) return undefined
    const onChange = () => { if (mounted.current) bump(n => n + 1) }
    quotaListeners.add(onChange)
    return () => { quotaListeners.delete(onChange) }
  }, [managed])

  useEffect(() => {
    if (managed || !supportsQuota || !route || initialQuota === null || initialQuota === undefined) return
    if (seededInitial.current === initialQuota) return
    seededInitial.current = initialQuota
    if (seedQuotaEntry(route, initialQuota)) notifyQuotaListeners()
  }, [managed, supportsQuota, route, initialQuota])

  useEffect(() => {
    if (disabled) closeNow()
  }, [disabled, closeNow])

  const result = !supportsQuota ? null : (managed ? quota : (quotaCache.get(route)?.result ?? initialQuota ?? null))
  const loading = !supportsQuota ? false : (managed ? controlledLoading === true : quotaInFlight.has(route))
  const hasQuota = supportsQuota && quotaVisible(result, loading)
  const hasPaths = Array.isArray(paths) && paths.length > 0
  const canShow = hasQuota || hasPaths
  const canOpen = !disabled && (canShow || (supportsQuota && result === null && !loading))

  useEffect(() => {
    if (open && !canShow && !loading) closeNow()
  }, [open, canShow, loading, closeNow])

  const check = useCallback((refresh = false) => {
    if (!supportsQuota || !route) return
    if (refresh && onRefresh) {
      onRefresh()
      return
    }
    void readSharedQuota(route, { refresh })
  }, [supportsQuota, route, onRefresh])

  const pathsOnly = !hasQuota && hasPaths
  const openNow = useCallback((pin = false) => {
    if (!canOpen) return
    if (!pin && otherPinned(closeNow)) {
      hover.closeNow('pinned', { cool: false })
      return
    }
    if (pin && !hover.isOpen()) {
      hover.openNow('pin')
    } else {
      hover.cancelClose()
    }
    claimHoverSlot(closeNow, pin)
    const rect = anchorRef.current?.getBoundingClientRect?.()
    setPlace(computePopoverPlace(rect, pathsOnly))
    if (pin) setPinned(true)
    if (supportsQuota && route) check(false)
  }, [canOpen, closeNow, hover, pathsOnly, supportsQuota, route, check])
  openNowRef.current = openNow

  const isRowInteractive = (event) => {
    const target = event?.target
    if (!target || typeof target.closest !== 'function') return false
    if (popRef.current && typeof popRef.current.contains === 'function' && popRef.current.contains(target)) return false
    return Boolean(target.closest('button, a, input, select, textarea, .bt-la-login'))
  }

  const scheduleOpen = (event) => {
    if (!canOpen || isRowInteractive(event)) return
    if (pinnedRef.current || otherPinned(closeNow)) return
    hover.scheduleOpen(false)
  }

  const scheduleClose = () => {
    // Pinned cards ignore mouse-leave so users can freely move around to read or copy.
    if (pinnedRef.current) return
    // Path-only hover cards have pointer-events:none so they need zero linger delay.
    if (!hasQuota) {
      hover.scheduleClose(0)
      return
    }
    hover.scheduleClose()
  }

  const cancelClose = () => hover.cancelClose()

  const onRowClick = (event) => {
    if (!canOpen) return
    if (isRowInteractive(event)) {
      if (pinnedRef.current) closeNow()
      return
    }
    const target = event?.target
    if (popRef.current && typeof popRef.current.contains === 'function' && target && popRef.current.contains(target)) return
    const sel = typeof window !== 'undefined' ? window.getSelection?.() : null
    if (sel && String(sel).trim() !== '') return
    if (pinnedRef.current) {
      closeNow()
    } else {
      openNow(true)
    }
  }

  const onRowKeyDown = (event) => {
    if (!canOpen) return
    if (event.key !== 'Enter' && event.key !== ' ') return
    if (event.target !== anchorRef.current || isRowInteractive(event)) return
    event.preventDefault?.()
    if (pinnedRef.current) closeNow()
    else openNow(true)
  }

  const showPopover = open && canShow
  useScrollFade(popBodyRef, { axis: 'y', active: showPopover })

  // Pinned cards participate in the shared Escape layer stack above SettingsDialog (0)
  // and below Tour (5), Palette (10), Menu (15), ModalChild (30), and SelectMenu (35),
  // so later menus/selects/palettes always receive Escape first and IME composition is respected.
  useEscape(closeNow, showPopover && pinned, { priority: ESCAPE_PRIORITY.ISLAND })

  useEffect(() => {
    if (!open || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
    const isNode = value => (typeof Node !== 'undefined' ? value instanceof Node : Boolean(value && typeof value.contains === 'function'))
    const onScroll = (event) => {
      const target = event?.target
      if (popRef.current && isNode(target) && popRef.current.contains?.(target)) return
      const doc = typeof document !== 'undefined' ? document : null
      if (target === doc || target === doc?.scrollingElement || (isNode(target) && anchorRef.current && target.contains?.(anchorRef.current))) {
        closeNow()
      }
    }
    const onResize = () => { closeNow() }
    const onPassiveEscape = (event) => {
      if (pinnedRef.current) return
      if (event.defaultPrevented || event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
      closeNow()
    }
    const onPointerDown = (event) => {
      if (!pinnedRef.current) return
      const target = event?.target
      if (isNode(target)) {
        if (popRef.current?.contains?.(target)) return
        if (anchorRef.current?.contains?.(target)) {
          // Clicking an interactive button inside the pinned row (e.g. Sign out / Remove / Sign in)
          // dismisses the popover immediately so it never overlaps expanded row confirmations.
          if (isRowInteractive(event)) closeNow()
          return
        }
      }
      closeNow()
    }
    const onFocusIn = (event) => {
      if (!pinnedRef.current) return
      const target = event?.target
      if (!isNode(target)) return
      if (popRef.current?.contains?.(target) || anchorRef.current?.contains?.(target)) return
      const overlay = typeof target.closest === 'function'
        ? target.closest('.bt-set-palette-layer, .bt-tour-layer, .bt-menu, [aria-modal="true"], [role="alertdialog"]')
        : null
      if (overlay && !overlay.contains?.(anchorRef.current)) closeNow()
    }
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    window.addEventListener('keydown', onPassiveEscape, false)
    window.addEventListener('mousedown', onPointerDown, true)
    const doc = typeof document !== 'undefined' && typeof document.addEventListener === 'function' ? document : null
    doc?.addEventListener('focusin', onFocusIn, true)
    return () => {
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('keydown', onPassiveEscape, false)
      window.removeEventListener('mousedown', onPointerDown, true)
      doc?.removeEventListener('focusin', onFocusIn, true)
    }
  }, [open, closeNow])

  if (!supportsQuota && !hasPaths) return children

  const passThrough = pathsOnly && !pinned
  const popNode = showPopover
    ? h('div', {
      ref: popRef,
      id: popId,
      className: 'bt-la-q-pop',
      'data-side': place.side,
      'data-paths-only': pathsOnly ? 'true' : undefined,
      'data-pinned': pinned ? 'true' : undefined,
      role: hasQuota || pinned ? 'region' : 'tooltip',
      'aria-label': hasQuota ? t('Quotas') : undefined,
      style: place.style,
      ...(passThrough ? {} : {
        onMouseEnter: (event) => { event?.stopPropagation?.(); cancelClose() },
        onMouseMove: (event) => { event?.stopPropagation?.() },
        onMouseLeave: (event) => { event?.stopPropagation?.(); scheduleClose() },
      }),
    }, h('div', { ref: popBodyRef, className: 'bt-la-q-body' },
      hasQuota ? h(QuotaStrip, { result, loading, onRefresh: () => check(true), compact: true }) : null,
      hasPaths ? h('div', { className: hasQuota ? 'bt-la-pop-paths bt-la-pop-paths-sep' : 'bt-la-pop-paths' },
        paths.map((item, idx) => h('div', { key: idx, className: 'bt-la-pop-path' }, item))) : null))
    : null

  const portal = popNode === null
    ? null
    : (typeof document !== 'undefined' && document.body ? createPortal(popNode, document.body) : popNode)

  return h('div', {
    ref: anchorRef,
    className: supportsQuota ? 'bt-la-item bt-la-hover-quota' : 'bt-la-item bt-la-hover-detail',
    tabIndex: canOpen ? 0 : undefined,
    'data-pinned': showPopover && pinned ? 'true' : undefined,
    'aria-expanded': canOpen ? String(showPopover) : undefined,
    'aria-describedby': showPopover ? popId : undefined,
    onClick: onRowClick,
    onKeyDown: onRowKeyDown,
    onMouseEnter: scheduleOpen,
    onMouseMove: (event) => {
      if (pinnedRef.current || otherPinned(closeNow)) return
      if (isRowInteractive(event)) {
        if (openRef.current) scheduleClose()
        else hover.closeNow('button', { cool: true })
        return
      }
      cancelClose()
      if (!openRef.current) scheduleOpen(event)
    },
    onMouseLeave: scheduleClose,
  }, children, portal)
}

// Top-level Quotas overview card for Settings → Usage (mirrors T3 Code's Usage → Limits).
// Renders nothing when no quota-capable signed-in local agents or accounts are present.
export function UsageQuotasCard() {
  const [agents, setAgents] = useState(null)

  useEffect(() => {
    let active = true
    Promise.all([
      call('local-agents'),
      // Optional multi-account metadata (accountLabel / loginState); silently ignored on hosts without it.
      call('local-agent-accounts').catch(() => null),
    ])
      .then(([view, accountsView]) => {
        if (!active || !view || view.available === false) return
        setAgents(collectQuotaTargets(view, accountsView))
      })
      .catch(() => {})
    return () => { active = false }
  }, [])

  const routes = useMemo(() => (agents ?? []).map(a => a.route), [agents])
  const initialByRoute = useMemo(() => {
    const map = {}
    for (const item of agents ?? []) {
      if (item.quota) map[item.route] = item.quota
    }
    return map
  }, [agents])
  const { quotas, loadingByRoute, refreshAll } = useAutoQuotas(routes, initialByRoute)

  if (!agents || agents.length === 0) return null

  const visible = agents.filter((item) => {
    const q = quotas[item.route]
    if (loadingByRoute[item.route]) return true
    if (!q) return true
    return !(q.status === 'unsupported' && (q.unsupportedReason === 'not-signed-in' || q.unsupportedReason === 'api-key'))
  })
  if (visible.length === 0) return null
  const anyLoading = visible.some(item => loadingByRoute[item.route] === true)

  return h('section', { className: 'bt-us-card bt-us-quotas' },
    h('div', { className: 'bt-us-card-head' },
      h('h3', null, t('Quotas')),
      h('div', { className: 'bt-us-card-tools' },
        h('button', {
          type: 'button',
          className: 'bt-us-card-btn',
          disabled: anyLoading,
          'data-spinning': anyLoading ? 'true' : undefined,
          title: t('Refresh quota'),
          'aria-label': t('Refresh quota'),
          onClick: () => refreshAll(true),
        }, h(ResetIcon)))),
    h('div', { className: 'bt-us-quota-list' },
      visible.map(item => h('div', { key: item.route, className: 'bt-us-quota-item' },
        h('div', { className: 'bt-us-quota-who' },
          h(AgentLogo, { route: item.route, name: item.name, size: 20, className: 'bt-us-quota-logo' }),
          h('span', { className: 'bt-us-quota-name' }, item.name),
          item.accountLabel ? h('span', { className: 'bt-us-quota-sub', title: item.accountLabel }, item.accountLabel) : null),
        h(QuotaStrip, {
          result: quotas[item.route] ?? null,
          loading: loadingByRoute[item.route] === true,
          compact: true,
        })))))
}
