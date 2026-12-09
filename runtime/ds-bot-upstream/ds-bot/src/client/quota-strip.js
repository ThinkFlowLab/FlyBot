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

const AUTO_REFRESH_MS = 120_000
const RETURN_REFETCH_MS = 60_000
const CLOCK_TICK_MS = 30_000

const isVisiblePage = () => (typeof document === 'undefined' ? true : document.visibilityState !== 'hidden')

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
// and visible. Seeds immediately from any cached snapshots attached to the agent list.
export function useAutoQuotas(routes, initialByRoute = {}) {
  const [quotas, setQuotas] = useState(() => ({ ...initialByRoute }))
  const [loadingByRoute, setLoadingByRoute] = useState({})
  const mounted = useRef(true)
  const inFlight = useRef(new Set())
  const lastFetchedAt = useRef(0)
  const routeKey = useMemo(() => routes.join('\u0000'), [routes])
  const routesRef = useRef(routes)
  routesRef.current = routes

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  // Merge fresh cached snapshots from parent refreshes without clobbering newer readings.
  useEffect(() => {
    const entries = Object.entries(initialByRoute)
    if (entries.length === 0) return
    setQuotas((prev) => {
      let changed = false
      const next = { ...prev }
      for (const [route, value] of entries) {
        if (value === null || value === undefined) continue
        const existing = next[route]
        if (existing === undefined || existing === null || ((value.fetchedAt ?? 0) > (existing.fetchedAt ?? 0))) {
          next[route] = value
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [initialByRoute])

  const fetchRoutes = useCallback(async (targetRoutes, { refresh = false } = {}) => {
    const pending = targetRoutes.filter(route => route && !inFlight.current.has(route))
    if (pending.length === 0) return
    for (const route of pending) inFlight.current.add(route)
    setLoadingByRoute((prev) => {
      const next = { ...prev }
      for (const route of pending) next[route] = true
      return next
    })
    try {
      await Promise.all(pending.map(async (route) => {
        try {
          const result = await call('local-agent-quota', { route, ...(refresh ? { refresh: true } : {}) })
          if (!mounted.current) return
          setQuotas(prev => ({ ...prev, [route]: result }))
        } catch {
          if (!mounted.current) return
          setQuotas((prev) => {
            const existing = prev[route]
            // Keep last good reading visible on transient network/host error.
            if (existing?.status === 'ok') {
              return { ...prev, [route]: { ...existing, stale: true, staleError: 'probe-failed' } }
            }
            return { ...prev, [route]: { status: 'error', fetchedAt: null, groups: [], unsupportedReason: null, error: 'probe-failed' } }
          })
        } finally {
          inFlight.current.delete(route)
          if (mounted.current) {
            setLoadingByRoute((prev) => {
              if (!prev[route]) return prev
              const next = { ...prev }
              delete next[route]
              return next
            })
          }
        }
      }))
      lastFetchedAt.current = Date.now()
    } catch { /* per-route errors handled above */ }
  }, [])

  const refreshOne = useCallback((route) => {
    void fetchRoutes([route], { refresh: true })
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

  return { quotas, loadingByRoute, refreshOne, refreshAll }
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

const HOVER_OPEN_MS = 150
const HOVER_CLOSE_MS = 160
const POPOVER_MAX_WIDTH = 360

function computePopoverPlace(rect) {
  if (!rect || (rect.width === 0 && rect.height === 0)) return { right: 16, top: 16 }
  const vw = typeof window === 'undefined' ? 1280 : window.innerWidth
  const vh = typeof window === 'undefined' ? 800 : window.innerHeight
  const width = Math.max(0, Math.min(POPOVER_MAX_WIDTH, vw - 24))
  const desiredLeft = rect.right - width - 16
  const left = Math.max(12, Math.min(desiredLeft, Math.max(12, vw - width - 12)))
  const below = vh - rect.bottom
  return below >= 132 || below >= rect.top
    ? { left, top: rect.bottom + 6 }
    : { left, bottom: vh - rect.top + 6 }
}

// Wraps a Local agents row so hovering over it opens a compact floating quota
// popover without adding any button to the row's action bar (never crowding Edit).
// Portaled to document.body so .bt-set-card's overflow:clip never cuts it off.
export function QuotaHoverRow({ route, initialQuota = null, children }) {
  const popId = useId()
  const anchorRef = useRef(null)
  const popRef = useRef(null)
  const openTimer = useRef(null)
  const closeTimer = useRef(null)
  const pending = useRef(false)
  const mounted = useRef(true)
  const [place, setPlace] = useState(null)
  const [result, setResult] = useState(initialQuota)
  const [loading, setLoading] = useState(false)
  const open = place !== null

  const clearTimers = () => {
    if (openTimer.current !== null) { clearTimeout(openTimer.current); openTimer.current = null }
    if (closeTimer.current !== null) { clearTimeout(closeTimer.current); closeTimer.current = null }
  }

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      clearTimers()
    }
  }, [])

  useEffect(() => {
    if (initialQuota === null || initialQuota === undefined) return
    setResult((prev) => (prev === null || prev === undefined || ((initialQuota.fetchedAt ?? 0) > (prev.fetchedAt ?? 0)) ? initialQuota : prev))
  }, [initialQuota])

  const check = useCallback(async (refresh = false) => {
    if (pending.current) return
    pending.current = true
    setLoading(true)
    try {
      const next = await call('local-agent-quota', { route, ...(refresh ? { refresh: true } : {}) })
      if (mounted.current) setResult(next)
    } catch {
      if (mounted.current) {
        setResult((prev) => (prev?.status === 'ok'
          ? { ...prev, stale: true, staleError: 'probe-failed' }
          : { status: 'error', fetchedAt: null, groups: [], unsupportedReason: null, error: 'probe-failed' }))
      }
    } finally {
      pending.current = false
      if (mounted.current) setLoading(false)
    }
  }, [route])

  const openNow = useCallback(() => {
    clearTimers()
    const rect = anchorRef.current?.getBoundingClientRect?.()
    setPlace(computePopoverPlace(rect))
    void check(false)
  }, [check])

  const isRowButton = (event) => {
    const target = event?.target
    if (!target || typeof target.closest !== 'function') return false
    if (popRef.current && typeof popRef.current.contains === 'function' && popRef.current.contains(target)) return false
    return Boolean(target.closest('button'))
  }

  const scheduleOpen = (event) => {
    // Don't pop up while the user is directly targeting an action button like Edit / Remove.
    if (isRowButton(event)) return
    if (closeTimer.current !== null) { clearTimeout(closeTimer.current); closeTimer.current = null }
    if (open) return
    if (openTimer.current !== null) return
    openTimer.current = setTimeout(() => {
      openTimer.current = null
      if (mounted.current) openNow()
    }, HOVER_OPEN_MS)
  }

  const scheduleClose = () => {
    if (openTimer.current !== null) { clearTimeout(openTimer.current); openTimer.current = null }
    if (!open || closeTimer.current !== null) return
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null
      if (mounted.current) setPlace(null)
    }, HOVER_CLOSE_MS)
  }

  const cancelClose = () => {
    if (closeTimer.current !== null) { clearTimeout(closeTimer.current); closeTimer.current = null }
  }

  useEffect(() => {
    if (!open || typeof window === 'undefined') return undefined
    const onScroll = (event) => {
      if (popRef.current && typeof Node !== 'undefined' && event.target instanceof Node && popRef.current.contains(event.target)) return
      clearTimers()
      setPlace(null)
    }
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        clearTimers()
        setPlace(null)
      }
    }
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const popNode = open
    ? h('div', {
      ref: popRef,
      id: popId,
      className: 'bt-la-q-pop',
      role: 'region',
      'aria-label': t('Quotas'),
      style: place,
      onMouseEnter: (event) => { event?.stopPropagation?.(); cancelClose() },
      onMouseMove: (event) => { event?.stopPropagation?.() },
      onMouseLeave: (event) => { event?.stopPropagation?.(); scheduleClose() },
    }, h(QuotaStrip, { result, loading, onRefresh: () => void check(true), compact: true }))
    : null

  const portal = popNode === null
    ? null
    : (typeof document !== 'undefined' && document.body ? createPortal(popNode, document.body) : popNode)

  return h('div', {
    ref: anchorRef,
    className: 'bt-la-item bt-la-hover-quota',
    'aria-describedby': open ? popId : undefined,
    onMouseEnter: scheduleOpen,
    onMouseMove: (event) => {
      if (isRowButton(event)) {
        if (openTimer.current !== null) { clearTimeout(openTimer.current); openTimer.current = null }
        if (open) scheduleClose()
        return
      }
      cancelClose()
      if (!open && openTimer.current === null) scheduleOpen(event)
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
