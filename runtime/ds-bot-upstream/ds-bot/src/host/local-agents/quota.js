import { launchOf, probeEnv, runProbeCommand } from './discover.js'

const QUOTA_TTL_MS = 60_000
const USAGE_TIMEOUT_MS = 20_000
const textOrNull = value => typeof value === 'string' && value.trim() !== '' ? value.trim() : null

function resetTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null
  const time = Date.parse(value)
  return Number.isFinite(time) && time > 0 ? time : null
}

export async function probeAntigravityQuota(path, { signal, timeoutMs = USAGE_TIMEOUT_MS } = {}) {
  const launch = launchOf(path, ['-p', '/usage', '--output-format', 'json'])
  const result = await runProbeCommand(launch.file, launch.args, {
    signal, timeoutMs, env: probeEnv(), spawnOptions: launch.options,
  })
  if (!result.ok) return { status: 'error', error: result.timedOut ? 'timeout' : 'probe-failed' }
  let entries
  try {
    entries = JSON.parse(result.stdout)?.command?.data?.groups
  } catch {
    return { status: 'error', error: 'invalid-response' }
  }
  if (!Array.isArray(entries)) return { status: 'error', error: 'invalid-response' }
  const groups = []
  const groupsByLabel = new Map()
  for (const entry of entries) {
    const nested = entry?.buckets !== undefined
    const buckets = nested ? entry.buckets : [entry]
    if (!Array.isArray(buckets)) return { status: 'error', error: 'invalid-response' }

    const label = textOrNull(entry?.label) ?? textOrNull(entry?.name)
    const description = textOrNull(entry?.description)
    // Only the flat format uses a shared label to identify windows of the same group.
    let group = nested ? undefined : groupsByLabel.get(label)
    if (group === undefined) {
      group = { label, description, windows: [] }
      groups.push(group)
      if (!nested && label !== null) groupsByLabel.set(label, group)
    } else {
      group.description ??= description
    }
    for (const bucket of buckets) {
      const window = textOrNull(bucket?.window)
      if (window === null) return { status: 'error', error: 'invalid-response' }
      const disabled = bucket.disabled === true
      const fraction = bucket.remaining_fraction
      const remainingFraction = !disabled && Number.isFinite(fraction) && fraction >= 0 && fraction <= 1 ? fraction : null
      group.windows.push({ window, remainingFraction, resetAt: resetTime(bucket.reset_time), disabled })
    }
  }
  return { status: 'ok', groups }
}

const quotaView = (result, fetchedAt = null) => ({
  status: result.status,
  fetchedAt,
  groups: result.groups ?? [],
  unsupportedReason: result.unsupportedReason ?? null,
  error: result.error ?? null,
})

export const unsupportedQuota = unsupportedReason => quotaView({ status: 'unsupported', unsupportedReason })

export class QuotaProbes {
  constructor(now) {
    this.now = now
    this.cache = new Map()
    this.inFlight = new Map()
  }

  read(route, { refresh, probe }) {
    const pending = this.inFlight.get(route)
    if (pending !== undefined) return pending.promise
    const cached = this.cache.get(route)
    if (!refresh && cached !== undefined && this.now() - cached.checkedAt < QUOTA_TTL_MS) return cached.view

    const controller = new AbortController()
    const { signal } = controller
    const promise = Promise.resolve()
      .then(() => probe(signal))
      .catch(() => ({ status: 'error', error: 'probe-failed' }))
      .then(result => {
        if (signal.aborted) return quotaView({ status: 'error', error: 'probe-failed' })
        const checkedAt = this.now()
        const view = quotaView(result, result.status === 'ok' ? checkedAt : null)
        this.cache.set(route, { checkedAt, view })
        return view
      })
      .finally(() => this.inFlight.delete(route))
    this.inFlight.set(route, { controller, promise })
    return promise
  }

  invalidate(route) {
    this.cache.delete(route)
    this.inFlight.get(route)?.controller.abort()
  }

  async dispose() {
    this.cache.clear()
    const pending = [...this.inFlight.values()]
    for (const { controller } of pending) controller.abort()
    await Promise.all(pending.map(({ promise }) => promise))
  }
}
