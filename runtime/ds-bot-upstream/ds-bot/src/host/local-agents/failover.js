// Same-engine cross-account quota failover, cooldown tracking, and recovery.
//
// A Bot stays bound to its configured local-agent route (e.g. `local-antigravity`
// or `local-antigravity@work`). When that route hits `LOCAL_AGENT_QUOTA`, this
// pool selects a healthy signed-in sibling of the exact same CLI engine without
// rewriting the Bot's saved model config, tracks per-route cooldown deadlines
// parsed from CLI error text or quota meters, and returns cleanly once cooldowns
// expire or credentials/quota recover.
import { ENGINES, splitProfileRoute } from './engines.js'

export const DEFAULT_COOLDOWN_MS = 5 * 60_000
const ESCALATED_COOLDOWN_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000]
export const MIN_COOLDOWN_MS = 15_000
export const MAX_COOLDOWN_MS = 7 * 24 * 60 * 60_000

const clampCooldown = ms => Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, Math.round(ms)))

export function baseRouteOf(route) {
  if (typeof route !== 'string' || route === '') return null
  const split = splitProfileRoute(route)
  if (split !== null) return split.baseRoute
  return Object.hasOwn(ENGINES, route) ? route : null
}

function parseCompoundDurationMs(text) {
  // Matches compound reset strings like "Resets in 71h49m38s", "resets in 1d 2h",
  // "try again in 15 minutes", "retry after 90s", "available in 2h 15m".
  const trigger = /\b(?:resets?|retry|try again|available|wait|cooldown|limit resets?)\s*(?:in|after)?\s*[:=]?\s*((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![a-z])[\s,]*){1,4})/i.exec(text)
  if (trigger === null) return null
  const body = trigger[1]
  const unitRe = /(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![a-z])/gi
  let totalMs = 0
  let matched = false
  for (let m = unitRe.exec(body); m !== null; m = unitRe.exec(body)) {
    const value = Number(m[1])
    if (!Number.isFinite(value) || value < 0) continue
    const unit = m[2].toLowerCase()
    matched = true
    if (unit.startsWith('d')) totalMs += value * 24 * 3_600_000
    else if (unit.startsWith('h')) totalMs += value * 3_600_000
    else if (unit.startsWith('m')) totalMs += value * 60_000
    else if (unit.startsWith('s')) totalMs += value * 1_000
  }
  return matched && totalMs > 0 ? totalMs : null
}

function parseIsoResetMs(text, nowMs) {
  const match = /\b(?:resets?|until|after|at)\s+(?:at\s+)?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\b/i.exec(text)
  if (match === null) return null
  const target = Date.parse(match[1])
  if (!Number.isFinite(target) || target <= nowMs) return null
  return target - nowMs
}

function activeNumericWindows(quotaView) {
  if (quotaView?.status !== 'ok' || !Array.isArray(quotaView.groups)) return []
  const windows = []
  for (const group of quotaView.groups) {
    for (const win of group?.windows ?? []) {
      if (win?.disabled === true) continue
      if (typeof win?.remainingFraction === 'number' && Number.isFinite(win.remainingFraction)) {
        windows.push(win)
      }
    }
  }
  return windows
}

// Extracts the earliest blocking reset time from an already-fetched quota snapshot.
function quotaResetAfterExhaustionMs(quotaView, nowMs) {
  const windows = activeNumericWindows(quotaView)
  let earliest = null
  for (const win of windows) {
    if (win.remainingFraction <= 0 && typeof win.resetAt === 'number' && win.resetAt > nowMs) {
      if (earliest === null || win.resetAt < earliest) earliest = win.resetAt
    }
  }
  return earliest === null ? null : earliest - nowMs
}

// A route is passively treated as exhausted from cached quota only when every
// active numeric window is depleted and carries a future reset timestamp, so a
// single depleted model family on a multi-group account does not falsely block
// healthy sibling models before an actual quota error occurs.
function passiveQuotaCooldown(quotaView, nowMs) {
  if (quotaView?.stale === true) return null
  const windows = activeNumericWindows(quotaView)
  if (windows.length === 0) return null
  let earliestReset = null
  for (const win of windows) {
    if (win.remainingFraction > 0) return null
    if (typeof win.resetAt === 'number' && win.resetAt > nowMs) {
      if (earliestReset === null || win.resetAt < earliestReset) earliestReset = win.resetAt
    }
  }
  if (earliestReset === null) return null
  return {
    exhaustedAt: quotaView.fetchedAt ?? nowMs,
    cooldownUntil: earliestReset,
    remainingMs: earliestReset - nowMs,
    resetsAtKnown: true,
    reason: 'quota-meter-exhausted',
    source: 'quota-probe',
  }
}

export function quotaViewProvesHealthy(quotaView, sinceMs = 0) {
  if (quotaView?.status !== 'ok' || quotaView.stale === true) return false
  if (typeof quotaView.fetchedAt === 'number' && quotaView.fetchedAt <= sinceMs) return false
  const windows = activeNumericWindows(quotaView)
  if (windows.length === 0) return false
  return windows.every(win => win.remainingFraction > 0)
}

function minRemainingFractionOf(quotaView) {
  if (quotaView?.stale === true) return null
  const windows = activeNumericWindows(quotaView)
  if (windows.length === 0) return null
  let min = 1
  for (const win of windows) {
    if (win.remainingFraction < min) min = win.remainingFraction
  }
  return min
}

export function parseQuotaCooldownMs(error, { now = Date.now(), quotaView = null, consecutiveExhaustions = 1 } = {}) {
  const providerAfter = error?.providerRetryAfterMs ?? error?.retryAfterMs
  if (typeof providerAfter === 'number' && Number.isFinite(providerAfter) && providerAfter > 0) {
    const cooldownMs = clampCooldown(providerAfter)
    return { cooldownMs, cooldownUntil: now + cooldownMs, resetsAtKnown: true }
  }
  const message = typeof error === 'string' ? error : String(error?.message ?? '')
  if (message !== '') {
    const fromDuration = parseCompoundDurationMs(message)
    if (fromDuration !== null) {
      const cooldownMs = clampCooldown(fromDuration)
      return { cooldownMs, cooldownUntil: now + cooldownMs, resetsAtKnown: true }
    }
    const fromIso = parseIsoResetMs(message, now)
    if (fromIso !== null) {
      const cooldownMs = clampCooldown(fromIso)
      return { cooldownMs, cooldownUntil: now + cooldownMs, resetsAtKnown: true }
    }
  }
  const fromQuota = quotaResetAfterExhaustionMs(quotaView, now)
  if (fromQuota !== null) {
    const cooldownMs = clampCooldown(fromQuota)
    return { cooldownMs, cooldownUntil: now + cooldownMs, resetsAtKnown: true }
  }
  const idx = Math.min(Math.max(0, (Number.isInteger(consecutiveExhaustions) ? consecutiveExhaustions : 1) - 1), ESCALATED_COOLDOWN_MS.length - 1)
  const cooldownMs = ESCALATED_COOLDOWN_MS[idx]
  return { cooldownMs, cooldownUntil: now + cooldownMs, resetsAtKnown: false }
}

export function formatCooldownRemaining(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return 'now'
  const totalSeconds = Math.max(1, Math.ceil(ms / 1_000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const totalMinutes = Math.ceil(totalSeconds / 60)
  if (totalMinutes < 60) return `${totalMinutes}m`
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours < 24) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`
}

export class QuotaFailoverPool {
  constructor({ now = Date.now } = {}) {
    this.now = now
    this.cooldowns = new Map()      // route -> { route, baseRoute, exhaustedAt, cooldownUntil, resetsAtKnown, consecutiveExhaustions, reason }
    this.generations = new Map()    // route -> monotonically increasing cooldown generation
    this.history = new Map()        // route -> { lastExhaustedAt, consecutiveExhaustions }
    this.sessionRoutes = new Map()  // sessionId -> { requestedRoute, activeRoute, fromRoute, switchedAt, cooldownUntil }
  }

  markExhausted(route, { error, quotaView = null, reason } = {}) {
    if (typeof route !== 'string' || route === '') return null
    const nowMs = this.now()
    const prev = this.history.get(route)
    const consecutiveExhaustions = (prev?.consecutiveExhaustions ?? 0) + 1
    const { cooldownMs, cooldownUntil, resetsAtKnown } = parseQuotaCooldownMs(error, {
      now: nowMs,
      quotaView,
      consecutiveExhaustions,
    })
    const entry = {
      route,
      baseRoute: baseRouteOf(route),
      exhaustedAt: nowMs,
      cooldownUntil,
      remainingMs: cooldownMs,
      resetsAtKnown,
      consecutiveExhaustions,
      reason: typeof reason === 'string' && reason.trim() !== ''
        ? reason.trim()
        : (typeof error?.message === 'string' && error.message.trim() !== '' ? error.message.trim().slice(0, 240) : 'quota-exhausted'),
      source: 'runtime',
    }
    this.cooldowns.set(route, entry)
    this.history.set(route, { lastExhaustedAt: nowMs, consecutiveExhaustions })
    // Every fresh exhaustion bumps the generation so a success report from a request
    // that STARTED before this evidence landed can no longer erase it.
    this.generations.set(route, (this.generations.get(route) ?? 0) + 1)
    return { ...entry }
  }

  // The current cooldown generation of a route. A request that notes this value when
  // it starts can later tell whether fresher exhaustion evidence arrived meanwhile:
  // a newer generation means its own success says nothing about the current cooldown.
  generationOf(route) {
    if (typeof route !== 'string' || route === '') return 0
    return this.generations.get(route) ?? 0
  }

  markHealthy(route, { generation } = {}) {
    if (typeof route !== 'string' || route === '') return
    // Generation-guarded clear: a concurrent request pair on one route can finish out
    // of order — A starts healthy, B hits quota and writes a cooldown, A's long-running
    // turn ends successfully afterwards. A's success only proves the account served
    // requests started BEFORE B's evidence landed; it must not wipe B's cooldown.
    // Reports that pass no generation (live telemetry via observeQuota, admin resets)
    // always clear — they speak about the present, not about an earlier point in time.
    if (generation !== undefined && this.generationOf(route) !== generation) return
    this.cooldowns.delete(route)
    this.history.delete(route)
  }

  // Called when fresh quota telemetry arrives from a live stream or probe.
  observeQuota(route, quotaView) {
    if (typeof route !== 'string' || route === '') return false
    const existing = this.cooldowns.get(route)
    if (existing !== undefined && quotaViewProvesHealthy(quotaView, existing.exhaustedAt)) {
      this.markHealthy(route)
      return true
    }
    return false
  }

  clear(route) {
    if (typeof route !== 'string' || route === '') return
    this.cooldowns.delete(route)
    this.history.delete(route)
    for (const [sessionId, info] of this.sessionRoutes) {
      if (info.activeRoute === route || info.requestedRoute === route) {
        this.sessionRoutes.delete(sessionId)
      }
    }
  }

  clearAll() {
    this.cooldowns.clear()
    this.history.clear()
    this.sessionRoutes.clear()
  }

  cooldownOf(route, { quotaView = null } = {}) {
    if (typeof route !== 'string' || route === '') return null
    const nowMs = this.now()
    const entry = this.cooldowns.get(route)
    if (entry !== undefined) {
      if (nowMs >= entry.cooldownUntil) {
        this.cooldowns.delete(route)
      } else {
        return {
          ...entry,
          remainingMs: Math.max(0, entry.cooldownUntil - nowMs),
        }
      }
    }
    const passive = passiveQuotaCooldown(quotaView, nowMs)
    return passive === null ? null : { route, baseRoute: baseRouteOf(route), ...passive }
  }

  isCoolingDown(route, options) {
    return this.cooldownOf(route, options) !== null
  }

  statusOf(route, { quotaView = null } = {}) {
    const active = this.cooldownOf(route, { quotaView })
    if (active === null) return null
    return {
      coolingDown: true,
      exhaustedAt: active.exhaustedAt,
      cooldownUntil: active.cooldownUntil,
      remainingMs: active.remainingMs,
      remainingLabel: formatCooldownRemaining(active.remainingMs),
      resetsAtKnown: active.resetsAtKnown === true,
      source: active.source ?? 'runtime',
    }
  }

  recordSessionFailover(sessionId, info) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    if (info === null || info === undefined) {
      this.sessionRoutes.delete(sessionId)
      return
    }
    this.sessionRoutes.set(sessionId, {
      requestedRoute: info.requestedRoute,
      activeRoute: info.activeRoute,
      fromRoute: info.fromRoute,
      switchedAt: this.now(),
      cooldownUntil: info.cooldownUntil ?? null,
    })
  }

  sessionFailoverOf(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null
    return this.sessionRoutes.get(sessionId) ?? null
  }

  clearSessionFailover(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    this.sessionRoutes.delete(sessionId)
  }

  // Resolves the execution route for `requestedRoute` within its same-engine account pool.
  // Never crosses engine boundaries, never picks gated or explicitly signed-out routes,
  // and keeps warm sticky affinity while `requestedRoute` cools down.
  selectRoute(requestedRoute, {
    sessionId,
    candidates = [],
    exclude,
    warmRoute,
    hasRouteGate = () => false,
    signInState = () => null,
    peekQuota = () => null,
  } = {}) {
    const requestedBase = baseRouteOf(requestedRoute)
    const excluded = exclude instanceof Set ? exclude : new Set(exclude ?? [])
    // Custom ACP routes or unknown routes do not participate in multi-account pooling.
    if (requestedBase === null) {
      return {
        route: excluded.has(requestedRoute) ? null : requestedRoute,
        switched: false,
        allExhausted: excluded.has(requestedRoute),
        poolSize: 1,
        earliestResetAt: null,
        fromCooldown: null,
      }
    }

    const unique = []
    const seen = new Set()
    for (const candidate of candidates) {
      if (typeof candidate !== 'string' || candidate === '' || seen.has(candidate)) continue
      if (baseRouteOf(candidate) !== requestedBase) continue
      seen.add(candidate)
      unique.push(candidate)
    }
    if (!seen.has(requestedRoute) && baseRouteOf(requestedRoute) === requestedBase) {
      unique.unshift(requestedRoute)
      seen.add(requestedRoute)
    }

    const poolEntries = unique.map((route, order) => {
      const quotaView = peekQuota(route)
      const signedIn = signInState(route)
      const gated = hasRouteGate(route) === true
      const cooldown = this.cooldownOf(route, { quotaView })
      return {
        route,
        order,
        signedIn,
        gated,
        excluded: excluded.has(route),
        cooldown,
        minRemaining: minRemainingFractionOf(quotaView),
        lastExhaustedAt: this.history.get(route)?.lastExhaustedAt ?? 0,
      }
    })

    const eligible = poolEntries.filter(entry => !entry.excluded && !entry.gated && entry.signedIn !== false)
    const healthy = eligible.filter(entry => entry.cooldown === null)
    const requestedEntry = poolEntries.find(entry => entry.route === requestedRoute)

    if (healthy.length === 0) {
      let earliestResetAt = null
      for (const entry of poolEntries) {
        if (entry.cooldown?.cooldownUntil !== undefined && entry.cooldown.cooldownUntil !== null) {
          if (earliestResetAt === null || entry.cooldown.cooldownUntil < earliestResetAt) {
            earliestResetAt = entry.cooldown.cooldownUntil
          }
        }
      }
      // Signed-in members of the same-engine pool only: an account that was never
      // signed in is not a usable pool member and must not inflate the pool count
      // in the error the caller shows.
      const signedInPool = poolEntries.filter(entry => entry.signedIn !== false).map(entry => entry.route)
      return {
        route: null,
        switched: false,
        allExhausted: true,
        poolSize: unique.length,
        signedInPool,
        earliestResetAt,
        fromCooldown: requestedEntry?.cooldown ?? null,
      }
    }

    // Preferred route is healthy: use it directly unless the session already holds a
    // live warm failover session on another healthy sibling (avoids churning context
    // mid-conversation; cold/new turns immediately recover to the preferred account).
    const requestedHealthy = healthy.find(entry => entry.route === requestedRoute)
    if (requestedHealthy !== undefined) {
      if (typeof warmRoute === 'string' && warmRoute !== requestedRoute) {
        const warmHealthy = healthy.find(entry => entry.route === warmRoute)
        if (warmHealthy !== undefined) {
          return {
            route: warmHealthy.route,
            switched: true,
            sticky: true,
            allExhausted: false,
            poolSize: unique.length,
            earliestResetAt: null,
            fromCooldown: null,
          }
        }
      }
      if (typeof sessionId === 'string' && sessionId !== '') this.sessionRoutes.delete(sessionId)
      return {
        route: requestedRoute,
        switched: false,
        allExhausted: false,
        poolSize: unique.length,
        earliestResetAt: null,
        fromCooldown: null,
      }
    }

    // Requested route is cooling down or excluded. Keep sticky affinity on an active
    // healthy failover sibling if one exists.
    const stickyRoute = typeof warmRoute === 'string' && warmRoute !== requestedRoute
      ? warmRoute
      : (typeof sessionId === 'string' ? this.sessionRoutes.get(sessionId)?.activeRoute : undefined)
    if (stickyRoute !== undefined && stickyRoute !== requestedRoute) {
      const stickyEntry = healthy.find(entry => entry.route === stickyRoute)
      if (stickyEntry !== undefined) {
        return {
          route: stickyEntry.route,
          switched: true,
          sticky: true,
          allExhausted: false,
          poolSize: unique.length,
          earliestResetAt: null,
          fromCooldown: requestedEntry?.cooldown ?? null,
        }
      }
    }

    // Rank healthy siblings deterministically:
    // 1. Confirmed signed-in before unknown sign-in state
    // 2. Higher known remaining quota fraction (when metered)
    // 3. Least-recently exhausted (never-exhausted first)
    // 4. Stable account order
    healthy.sort((a, b) => {
      const aSigned = a.signedIn === true ? 1 : 0
      const bSigned = b.signedIn === true ? 1 : 0
      if (aSigned !== bSigned) return bSigned - aSigned
      const aRem = a.minRemaining ?? -1
      const bRem = b.minRemaining ?? -1
      if (aRem !== bRem) return bRem - aRem
      if (a.lastExhaustedAt !== b.lastExhaustedAt) return a.lastExhaustedAt - b.lastExhaustedAt
      return a.order - b.order
    })

    const picked = healthy[0]
    return {
      route: picked.route,
      switched: picked.route !== requestedRoute,
      sticky: false,
      allExhausted: false,
      poolSize: unique.length,
      earliestResetAt: null,
      fromCooldown: requestedEntry?.cooldown ?? null,
    }
  }

  formatAllExhaustedMessage({ engineName, triedNames = [], earliestResetAt = null, lastMessage = '' } = {}) {
    const nowMs = this.now()
    const count = triedNames.length
    const accountsPart = count > 1
      ? `All ${count} ${engineName ?? 'local agent'} accounts (${triedNames.join(', ')}) are out of quota`
      : `${engineName ?? 'The local agent'} is out of quota`
    const resetPart = typeof earliestResetAt === 'number' && earliestResetAt > nowMs
      ? `; earliest cooldown ends in ${formatCooldownRemaining(earliestResetAt - nowMs)}`
      : ''
    const detail = typeof lastMessage === 'string' && lastMessage.trim() !== '' ? ` (${lastMessage.trim()})` : ''
    return `${accountsPart}${resetPart}.${detail}`
  }
}
