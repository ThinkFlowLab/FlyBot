// Local agent quota probing, normalization, live ingestion, and bounded caching.
//
// Follows T3 Code and Orca patterns:
// - Official CLI/RPC protocols only (zero tokens, no private OAuth scraping):
//   * Antigravity: `agy usage --json` (>= 1.5.22) or `agy -p /usage --output-format json`
//   * Codex: live peer or short-lived read-only app-server `account/rateLimits/read`
//   * Claude Code: stream-json `control_request` (`get_usage` + `skip_behaviors: true`)
//   * Grok CLI: `grok usage --json`
// - Passive live ingestion from running Codex (`account/rateLimits/updated`) and
//   Claude (`rate_limit_event`) sessions refreshes cached meters at zero cost.
// - Keep-last-good on transient refresh failures, single-flight dedup, exponential
//   backoff, and model-turn latch so a stale CLI never bills a turn.
import { spawn } from 'node:child_process'
import { chmodSync, lstatSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { satisfies } from 'semver'
import {
  PROBE_FORCE_KILL_AFTER_MS,
  launchOf,
  probeEnv,
  runProbeCommand,
  terminateChild,
} from './discover.js'

export const QUOTA_TTL_MS = 60_000
const UNSUPPORTED_TTL_MS = 5 * 60_000
const ERROR_BACKOFF_BASE_MS = 60_000
const ERROR_BACKOFF_MAX_MS = 10 * 60_000
const RATE_LIMIT_BACKOFF_MS = 2 * 60_000
const USAGE_TIMEOUT_MS = 20_000
const CODEX_INIT_TIMEOUT_MS = 15_000
const CODEX_RPC_TIMEOUT_MS = 10_000
const CLAUDE_TIMEOUT_MS = 12_000
const GROK_TIMEOUT_MS = 12_000
const MAX_STREAM_BYTES = 256 * 1024

// Antigravity >= 1.5.22 ships the dedicated `agy usage --json` subcommand (no print-mode turn risk).
const AGY_USAGE_SUBCOMMAND_MIN = '1.5.22'
const WEEKLY_MINS = 7 * 24 * 60
const MONTHLY_MINS = 30 * 24 * 60

const textOrNull = value => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)
const clamp01 = value => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : null)

// Paths that proved `/usage` ran a billed model turn or unknown subcommand are latched for the process lifetime.
const latchedUnsupportedAgy = new Set()
const latchedUnsupportedGrok = new Set()

export function resetQuotaLatches() {
  latchedUnsupportedAgy.clear()
  latchedUnsupportedGrok.clear()
}

function resetTimeIso(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null
  const time = Date.parse(value)
  return Number.isFinite(time) && time > 0 ? time : null
}

function resetTimeEpoch(value) {
  if (typeof value === 'string') return resetTimeIso(value)
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
  // Epoch seconds vs epoch milliseconds.
  return value < 1e12 ? Math.round(value * 1000) : Math.round(value)
}

function extractSemver(raw) {
  return /\d+\.\d+\.\d+(?:-[\w.-]+)?/.exec(String(raw ?? ''))?.[0] ?? ''
}

function looksLikeSignInError(text) {
  return /please sign in|not signed in|not logged in|login required|sign in again|unauthorized|unauthenticated|could not be refreshed|authentication/i.test(String(text ?? ''))
}

function looksLikeRateLimitError(text) {
  return /\b429\b|rate[\s_-]?limit|too many requests/i.test(String(text ?? ''))
}

function looksLikeApiKeyError(text) {
  return /api[\s_-]?key|no subscription/i.test(String(text ?? ''))
}

function looksLikeUnknownCommand(text) {
  return /unexpected argument|unknown (?:command|subcommand|option|argument|flag)|unrecognized (?:command|option|arguments?)|not a valid command|invalid command/i.test(String(text ?? ''))
}

// ---------------------------------------------------------------------------
// Antigravity quota parser & probe

export function parseAntigravityQuotaOutput(stdout) {
  let parsed
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return { status: 'error', error: 'invalid-response' }
  }
  const entries = parsed?.command?.data?.groups
  if (!Array.isArray(entries)) {
    // Guard against older CLIs interpreting `/usage` as a real prompt turn.
    if (typeof parsed?.num_turns === 'number' && parsed.num_turns > 0) {
      return { status: 'unsupported', unsupportedReason: 'version', sawModelTurn: true }
    }
    return { status: 'error', error: 'invalid-response' }
  }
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
      group.windows.push({ window, remainingFraction, resetAt: resetTimeIso(bucket.reset_time), disabled })
    }
  }
  return { status: 'ok', groups, source: 'cli' }
}

const CLAUDE_READ_ONLY_ARGS = [
  '--print',
  '--input-format', 'stream-json',
  '--output-format', 'stream-json',
  '--verbose',
  '--no-session-persistence',
  '--strict-mcp-config',
  '--mcp-config', '{"mcpServers":{}}',
  '--setting-sources', 'user',
]

function terminateAndWait(child, { processGroup = false, waitMs = 1_500 } = {}) {
  try { child.stdin?.end() } catch {}
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      child.off('close', finish)
      child.off('exit', finish)
      resolve()
    }
    const timer = setTimeout(finish, waitMs)
    timer.unref?.()
    child.once('close', finish)
    child.once('exit', finish)
    terminateChild(child, { forceKillAfterMs: PROBE_FORCE_KILL_AFTER_MS, processGroup })
  })
}

export async function probeAntigravityQuota(path, { signal, timeoutMs = USAGE_TIMEOUT_MS, env = {}, version } = {}) {
  if (latchedUnsupportedAgy.has(path)) {
    return { status: 'unsupported', unsupportedReason: 'version' }
  }
  const agyEnv = probeEnv({ ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' })
  const semver = extractSemver(version)
  const useSubcommand = semver !== '' && satisfies(semver, `>=${AGY_USAGE_SUBCOMMAND_MIN}`)
  const launch = launchOf(path, useSubcommand ? ['usage', '--json'] : ['-p', '/usage', '--output-format', 'json'])
  const result = await runProbeCommand(launch.file, launch.args, {
    signal, timeoutMs, env: agyEnv, spawnOptions: launch.options,
  })
  if (!result.ok) {
    if (result.timedOut) return { status: 'error', error: 'timeout' }
    // Never fall back from an unknown `usage` subcommand to `-p /usage` (could bill a prompt turn).
    if (useSubcommand && looksLikeUnknownCommand(result.stderr)) {
      latchedUnsupportedAgy.add(path)
      return { status: 'unsupported', unsupportedReason: 'version' }
    }
    if (looksLikeSignInError(result.stderr)) return { status: 'unsupported', unsupportedReason: 'not-signed-in' }
    if (looksLikeRateLimitError(result.stderr)) return { status: 'error', error: 'rate-limited' }
    return { status: 'error', error: 'probe-failed' }
  }
  const parsed = parseAntigravityQuotaOutput(result.stdout)
  if (parsed.sawModelTurn) {
    latchedUnsupportedAgy.add(path)
    return { status: 'unsupported', unsupportedReason: 'version' }
  }
  return parsed
}

// ---------------------------------------------------------------------------
// Codex quota parser & probe (reuses live peer or spawns short-lived read-only app-server)

function codexWindowKind(mins, fallback) {
  const duration = typeof mins === 'number' && Number.isFinite(mins) && mins > 0 ? mins : fallback
  if (duration >= MONTHLY_MINS) return 'monthly'
  if (duration >= WEEKLY_MINS) return 'weekly'
  if (duration === 300) return '5h'
  if (duration >= 1_440 && duration % 1_440 === 0) return `${duration / 1_440}d`
  if (duration >= 60) return `${Math.round(duration / 60)}h`
  return `${Math.round(duration)}m`
}

export function parseCodexRateLimits(payload, { source = 'rpc', ignoreNonMain = false } = {}) {
  if (payload === undefined || payload === null || typeof payload !== 'object') {
    return { status: 'error', error: 'invalid-response' }
  }
  const snapshot = payload.rateLimitsByLimitId?.codex ?? payload.rateLimits ?? payload
  if (snapshot === undefined || snapshot === null || typeof snapshot !== 'object') {
    return { status: 'error', error: 'invalid-response' }
  }
  // Model-specific sub-limits (e.g. codex_bengalfox) must not replace the main Codex allowance.
  if (snapshot.limitId && snapshot.limitId !== 'codex') {
    if (ignoreNonMain) return null
    return { status: 'ok', groups: [], ...(textOrNull(snapshot.planType) ? { planType: textOrNull(snapshot.planType) } : {}), source }
  }
  const planType = textOrNull(snapshot.planType)
  const isMonthlyPlan = planType === 'free' || planType === 'go'
  const windows = []
  const seen = new Set()
  const addWindow = (raw, fallbackMins, label = null) => {
    if (raw === undefined || raw === null || typeof raw !== 'object') return
    if (typeof raw.usedPercent !== 'number' || !Number.isFinite(raw.usedPercent)) return
    const window = codexWindowKind(raw.windowDurationMins, fallbackMins)
    const key = `${window}:${label ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    windows.push({
      window,
      ...(label !== null ? { label } : {}),
      remainingFraction: clamp01(1 - raw.usedPercent / 100),
      resetAt: resetTimeEpoch(raw.resetsAt),
      disabled: false,
    })
  }
  addWindow(snapshot.primary, isMonthlyPlan ? MONTHLY_MINS : 300)
  addWindow(snapshot.secondary, WEEKLY_MINS)
  if (snapshot.individualLimit && typeof snapshot.individualLimit.remainingPercent === 'number' && Number.isFinite(snapshot.individualLimit.remainingPercent)) {
    const remaining = clamp01(snapshot.individualLimit.remainingPercent / 100)
    if (windows.length === 0) {
      windows.push({
        window: 'monthly',
        remainingFraction: remaining,
        resetAt: resetTimeEpoch(snapshot.individualLimit.resetsAt),
        disabled: false,
      })
    }
  }
  const groups = windows.length > 0 ? [{ label: null, description: null, windows }] : []
  return {
    status: 'ok',
    groups,
    ...(planType !== null ? { planType } : {}),
    source,
  }
}

export async function probeCodexQuota(path, {
  signal,
  timeoutMs = CODEX_INIT_TIMEOUT_MS,
  rpcTimeoutMs = CODEX_RPC_TIMEOUT_MS,
  env = {},
  readLive,
  args = ['-c', 'approval_policy=never', '-c', 'features.plugins=false', 'app-server', '--listen', 'stdio://'],
} = {}) {
  if (signal?.aborted) return { status: 'error', error: 'probe-failed' }
  if (typeof readLive === 'function') {
    try {
      const live = await readLive(signal)
      if (live !== undefined && live !== null) {
        const parsed = parseCodexRateLimits(live, { source: 'rpc' })
        if (parsed?.status === 'ok') return parsed
      }
    } catch (error) {
      if (signal?.aborted) return { status: 'error', error: 'probe-failed' }
      const message = error?.message ?? String(error ?? '')
      if (looksLikeApiKeyError(message)) return { status: 'unsupported', unsupportedReason: 'api-key' }
      if (looksLikeSignInError(message)) return { status: 'unsupported', unsupportedReason: 'not-signed-in' }
      if (looksLikeRateLimitError(message)) return { status: 'error', error: 'rate-limited' }
    }
  }

  let launch
  try {
    launch = launchOf(path, args)
  } catch {
    return { status: 'error', error: 'probe-failed' }
  }
  const processGroup = process.platform !== 'win32'
  let child
  try {
    child = spawn(launch.file, launch.args, {
      ...launch.options,
      cwd: tmpdir(),
      env: probeEnv(env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: processGroup,
    })
  } catch {
    return { status: 'error', error: 'probe-failed' }
  }

  return new Promise((resolve) => {
    let settled = false
    let buffer = ''
    let stderr = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    let timer
    let rateLimitsId = null
    const decoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')

    const settle = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      void terminateAndWait(child, { processGroup }).then(() => resolve(result))
    }

    const armTimer = (ms) => {
      clearTimeout(timer)
      timer = setTimeout(() => settle({ status: 'error', error: 'timeout' }), ms)
      timer.unref?.()
    }

    const onAbort = () => settle({ status: 'error', error: 'probe-failed' })
    signal?.addEventListener('abort', onAbort, { once: true })
    armTimer(timeoutMs)

    const send = (payload) => {
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`)
      } catch {
        settle({ status: 'error', error: 'probe-failed' })
      }
    }

    child.stdin.on('error', () => {})
    child.stderr.on('data', (chunk) => {
      if (settled || stderrBytes >= 32 * 1024) return
      stderrBytes += chunk.length
      stderr += stderrDecoder.write(chunk)
    })
    child.stdout.on('data', (chunk) => {
      if (settled) return
      stdoutBytes += chunk.length
      if (stdoutBytes > MAX_STREAM_BYTES) {
        settle({ status: 'error', error: 'invalid-response' })
        return
      }
      buffer += decoder.write(chunk)
      let newline
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (!line) continue
        let message
        try { message = JSON.parse(line) } catch { continue }
        if (message.id === 1) {
          armTimer(rpcTimeoutMs)
          send({ jsonrpc: '2.0', method: 'initialized', params: {} })
          rateLimitsId = 2
          send({ jsonrpc: '2.0', id: rateLimitsId, method: 'account/rateLimits/read', params: {} })
          continue
        }
        if (rateLimitsId !== null && message.id === rateLimitsId) {
          if (message.error) {
            const msg = `${message.error.message ?? ''} ${stderr}`
            if (looksLikeApiKeyError(msg)) settle({ status: 'unsupported', unsupportedReason: 'api-key' })
            else if (looksLikeSignInError(msg)) settle({ status: 'unsupported', unsupportedReason: 'not-signed-in' })
            else if (looksLikeRateLimitError(msg)) settle({ status: 'error', error: 'rate-limited' })
            else if (message.error.code === -32601) settle({ status: 'unsupported', unsupportedReason: 'version' })
            else settle({ status: 'error', error: 'probe-failed' })
            return
          }
          settle(parseCodexRateLimits(message.result, { source: 'rpc' }))
          return
        }
      }
    })
    child.once('error', () => settle({ status: 'error', error: 'probe-failed' }))
    child.once('close', () => {
      if (settled) return
      if (looksLikeApiKeyError(stderr)) settle({ status: 'unsupported', unsupportedReason: 'api-key' })
      else if (looksLikeSignInError(stderr)) settle({ status: 'unsupported', unsupportedReason: 'not-signed-in' })
      else if (looksLikeRateLimitError(stderr)) settle({ status: 'error', error: 'rate-limited' })
      else settle({ status: 'error', error: 'probe-failed' })
    })

    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'ds-bot', title: null, version: '1' } } })
  })
}

// ---------------------------------------------------------------------------
// Claude Code quota parser & probe (control_request `get_usage` + live `rate_limit_event`)

function ratioPercent(used, limit) {
  if (typeof used !== 'number' || typeof limit !== 'number' || !Number.isFinite(used) || !Number.isFinite(limit) || used < 0 || limit <= 0) {
    return null
  }
  return (used / limit) * 100
}

const CLAUDE_RATE_LIMIT_TYPES = {
  five_hour: { window: '5h', label: null },
  seven_day: { window: 'weekly', label: null },
  seven_day_opus: { window: 'weekly', label: 'Opus' },
  seven_day_sonnet: { window: 'weekly', label: 'Sonnet' },
  seven_day_oauth_apps: { window: 'weekly', label: 'OAuth apps' },
  seven_day_overage_included: { window: 'weekly', label: 'Overage' },
  overage: { window: 'weekly', label: 'Overage' },
}

export function parseClaudeUsageResponse(response, { source = 'cli' } = {}) {
  if (response === undefined || response === null || typeof response !== 'object') {
    return { status: 'error', error: 'invalid-response' }
  }
  if (response.rate_limits_available === false) {
    return { status: 'unsupported', unsupportedReason: 'api-key' }
  }
  const limits = response.rate_limits
  // Claude schema permits `rate_limits: null` when available before a turn populates headers.
  if (limits === null) {
    return { status: 'ok', groups: [], source }
  }
  if (limits === undefined || typeof limits !== 'object') {
    return { status: 'error', error: 'invalid-response' }
  }
  const windows = []
  const seen = new Set()
  const addWindow = (window, entry, label = null) => {
    if (entry === undefined || entry === null || typeof entry !== 'object') return
    if (typeof entry.utilization !== 'number' || !Number.isFinite(entry.utilization)) return
    const key = `${window}:${label ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    windows.push({
      window,
      ...(label !== null ? { label } : {}),
      remainingFraction: clamp01(1 - entry.utilization / 100),
      resetAt: resetTimeEpoch(entry.resets_at ?? entry.resetsAt),
      disabled: false,
    })
  }
  addWindow('5h', limits.five_hour)
  addWindow('weekly', limits.seven_day)
  addWindow('weekly', limits.seven_day_opus, 'Opus')
  addWindow('weekly', limits.seven_day_sonnet, 'Sonnet')
  addWindow('weekly', limits.seven_day_oauth_apps, 'OAuth apps')
  addWindow('weekly', limits.overage, 'Overage')
  if (Array.isArray(limits.model_scoped)) {
    for (const scoped of limits.model_scoped) {
      const displayName = textOrNull(scoped?.display_name)
      if (displayName === null) continue
      addWindow('weekly', scoped, displayName)
    }
  }
  let spendPct = null
  const spend = limits.spend
  if (spend?.enabled === true && spend.used && spend.limit
    && textOrNull(spend.used.currency) !== null
    && spend.used.currency === spend.limit.currency
    && spend.used.exponent === spend.limit.exponent) {
    spendPct = ratioPercent(spend.used.amount_minor, spend.limit.amount_minor)
  }
  if (spendPct === null && limits.extra_usage?.is_enabled === true) {
    spendPct = ratioPercent(limits.extra_usage.used_credits, limits.extra_usage.monthly_limit)
      ?? (typeof limits.extra_usage.utilization === 'number' && Number.isFinite(limits.extra_usage.utilization) ? limits.extra_usage.utilization : null)
  }
  if (spendPct !== null) {
    windows.push({
      window: 'monthly',
      label: 'Monthly spend',
      remainingFraction: clamp01(1 - spendPct / 100),
      resetAt: null,
      disabled: false,
    })
  }
  const groups = windows.length > 0 ? [{ label: null, description: null, windows }] : []
  return { status: 'ok', groups, source }
}

function parseClaudeLiveEntry(entry) {
  if (entry === undefined || entry === null || typeof entry !== 'object') return null
  const rawType = entry.rateLimitType ?? entry.rate_limit_type ?? entry.type ?? entry.window
  const mapped = typeof rawType === 'string' && Object.hasOwn(CLAUDE_RATE_LIMIT_TYPES, rawType)
    ? CLAUDE_RATE_LIMIT_TYPES[rawType]
    : null
  if (mapped === null) return null
  if (typeof entry.utilization !== 'number' || !Number.isFinite(entry.utilization)) return null
  // Stream utilization is 0..1, whereas some structured payloads report 0..100.
  const fractionUsed = entry.utilization > 1 ? entry.utilization / 100 : entry.utilization
  const customLabel = textOrNull(entry.displayName ?? entry.display_name ?? entry.label) ?? mapped.label
  return {
    window: mapped.window,
    ...(customLabel !== null ? { label: customLabel } : {}),
    remainingFraction: clamp01(1 - fractionUsed),
    resetAt: resetTimeEpoch(entry.resetsAt ?? entry.resets_at),
    disabled: false,
  }
}

// Handles both top-level `rate_limit_info` fields and Team/Enterprise `unifiedWindows` entries.
export function parseClaudeRateLimitEvent(info) {
  if (info === undefined || info === null || typeof info !== 'object') return null
  const windows = []
  const seen = new Set()
  const push = (parsed) => {
    if (parsed === null) return
    const key = `${parsed.window}:${parsed.label ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    windows.push(parsed)
  }
  const unified = info.unifiedWindows ?? info.unified_windows
  if (Array.isArray(unified)) {
    for (const item of unified) push(parseClaudeLiveEntry(item))
  } else if (unified !== undefined && unified !== null && typeof unified === 'object') {
    for (const [key, item] of Object.entries(unified)) {
      if (item !== null && typeof item === 'object') {
        push(parseClaudeLiveEntry({ rateLimitType: key, ...item }))
      }
    }
  }
  push(parseClaudeLiveEntry(info))
  return windows.length > 0 ? windows : null
}

export async function probeClaudeQuota(path, {
  signal,
  timeoutMs = CLAUDE_TIMEOUT_MS,
  env = {},
  args = CLAUDE_READ_ONLY_ARGS,
  cwd = tmpdir(),
} = {}) {
  if (signal?.aborted) return { status: 'error', error: 'probe-failed' }
  let launch
  try {
    launch = launchOf(path, args)
  } catch {
    return { status: 'error', error: 'probe-failed' }
  }
  const processGroup = process.platform !== 'win32'
  let child
  try {
    child = spawn(launch.file, launch.args, {
      ...launch.options,
      cwd,
      env: probeEnv(env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: processGroup,
    })
  } catch {
    return { status: 'error', error: 'probe-failed' }
  }

  return new Promise((resolve) => {
    let settled = false
    let buffer = ''
    let stderr = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    let usageRequested = false
    const decoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')

    const settle = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      void terminateAndWait(child, { processGroup }).then(() => resolve(result))
    }

    const onAbort = () => settle({ status: 'error', error: 'probe-failed' })
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => settle({ status: 'error', error: 'timeout' }), timeoutMs)
    timer.unref?.()

    const send = (payload) => {
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`)
      } catch {
        settle({ status: 'error', error: 'probe-failed' })
      }
    }

    const requestUsage = () => {
      if (usageRequested || settled) return
      usageRequested = true
      send({
        type: 'control_request',
        request_id: 'usage-1',
        request: { subtype: 'get_usage', skip_behaviors: true },
      })
    }

    child.stdin.on('error', () => {})
    child.stderr.on('data', (chunk) => {
      if (settled || stderrBytes >= 32 * 1024) return
      stderrBytes += chunk.length
      stderr += stderrDecoder.write(chunk)
    })
    child.stdout.on('data', (chunk) => {
      if (settled) return
      stdoutBytes += chunk.length
      if (stdoutBytes > MAX_STREAM_BYTES) {
        settle({ status: 'error', error: 'invalid-response' })
        return
      }
      buffer += decoder.write(chunk)
      let newline
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (!line) continue
        let event
        try { event = JSON.parse(line) } catch { continue }
        if (event?.type === 'control_response') {
          const resp = event.response ?? {}
          if (resp.request_id === 'init-1') {
            if (resp.subtype === 'error') {
              const msg = `${resp.error ?? ''} ${stderr}`
              if (looksLikeSignInError(msg)) settle({ status: 'unsupported', unsupportedReason: 'not-signed-in' })
              else settle({ status: 'unsupported', unsupportedReason: 'version' })
              return
            }
            requestUsage()
            continue
          }
          if (resp.request_id === 'usage-1') {
            if (resp.subtype === 'error') {
              const msg = `${resp.error ?? ''} ${stderr}`
              if (looksLikeApiKeyError(msg)) settle({ status: 'unsupported', unsupportedReason: 'api-key' })
              else if (looksLikeSignInError(msg)) settle({ status: 'unsupported', unsupportedReason: 'not-signed-in' })
              else if (looksLikeRateLimitError(msg)) settle({ status: 'error', error: 'rate-limited' })
              else if (/unknown|unsupported|invalid|subtype/i.test(msg)) settle({ status: 'unsupported', unsupportedReason: 'version' })
              else settle({ status: 'error', error: 'probe-failed' })
              return
            }
            settle(parseClaudeUsageResponse(resp.response ?? resp, { source: 'cli' }))
            return
          }
        }
      }
    })
    child.once('error', () => settle({ status: 'error', error: 'probe-failed' }))
    child.once('close', () => {
      if (settled) return
      if (looksLikeApiKeyError(stderr)) settle({ status: 'unsupported', unsupportedReason: 'api-key' })
      else if (looksLikeSignInError(stderr)) settle({ status: 'unsupported', unsupportedReason: 'not-signed-in' })
      else if (looksLikeRateLimitError(stderr)) settle({ status: 'error', error: 'rate-limited' })
      else settle({ status: 'error', error: 'probe-failed' })
    })

    send({ type: 'control_request', request_id: 'init-1', request: { subtype: 'initialize' } })
  })
}

// ---------------------------------------------------------------------------
// Grok CLI quota parser & probe (`grok usage --json`)

function parseMoneyNumber(value) {
  const raw = typeof value === 'object' && value !== null ? value.val : value
  const num = typeof raw === 'string' ? Number.parseFloat(raw) : raw
  return typeof num === 'number' && Number.isFinite(num) ? num : null
}

export function parseGrokUsagePayload(stdout) {
  let parsed
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return { status: 'error', error: 'invalid-response' }
  }
  if (parsed === null || typeof parsed !== 'object') {
    return { status: 'error', error: 'invalid-response' }
  }
  const config = parsed.config ?? parsed
  const windows = []
  const periodEnd = resetTimeEpoch(config.currentPeriod?.end ?? config.billingPeriodEnd ?? config.resetAt ?? config.reset_time)
  const usedPercent = typeof config.creditUsagePercent === 'number' && Number.isFinite(config.creditUsagePercent)
    ? config.creditUsagePercent
    : typeof config.usedPercent === 'number' && Number.isFinite(config.usedPercent)
      ? config.usedPercent
      : null
  if (usedPercent !== null) {
    const isMonthly = /month/i.test(String(config.currentPeriod?.type ?? ''))
    windows.push({
      window: isMonthly ? 'monthly' : 'weekly',
      remainingFraction: clamp01(1 - usedPercent / 100),
      resetAt: periodEnd,
      disabled: false,
    })
  } else {
    const limit = parseMoneyNumber(config.monthlyLimit)
    const used = parseMoneyNumber(config.used)
    if (limit !== null && used !== null && limit > 0) {
      windows.push({
        window: 'monthly',
        remainingFraction: clamp01(1 - used / limit),
        resetAt: periodEnd,
        disabled: false,
      })
    }
  }
  if (windows.length === 0 && Array.isArray(config.windows)) {
    for (const item of config.windows) {
      const window = textOrNull(item?.window) ?? textOrNull(item?.name)
      if (window === null) continue
      const remaining = typeof item.remainingFraction === 'number'
        ? clamp01(item.remainingFraction)
        : typeof item.remaining_fraction === 'number'
          ? clamp01(item.remaining_fraction)
          : typeof item.usedPercent === 'number'
            ? clamp01(1 - item.usedPercent / 100)
            : null
      windows.push({
        window,
        remainingFraction: remaining,
        resetAt: resetTimeEpoch(item.resetAt ?? item.reset_time ?? item.resetsAt),
        disabled: item.disabled === true,
      })
    }
  }
  if (windows.length === 0) return { status: 'error', error: 'invalid-response' }
  const planType = textOrNull(config.subscriptionTier ?? config.planType)
  return {
    status: 'ok',
    groups: [{ label: null, description: null, windows }],
    ...(planType !== null ? { planType } : {}),
    source: 'cli',
  }
}

function hasInvalidPathChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code === 0 || code === 10 || code === 13) return true
  }
  return false
}

function prepareGrokSocketPath(socketDir) {
  if (typeof socketDir !== 'string' || socketDir.trim() === '' || hasInvalidPathChars(socketDir)) {
    return null
  }
  let stat
  try {
    stat = lstatSync(socketDir)
  } catch (error) {
    if (error?.code !== 'ENOENT') return null
  }
  if (stat === undefined) {
    try {
      mkdirSync(socketDir, { recursive: true, mode: 0o700 })
      stat = lstatSync(socketDir)
    } catch {
      return null
    }
  }
  if (!stat.isDirectory()) return null
  if (process.platform !== 'win32') {
    if ((stat.mode & 0o077) !== 0) return null
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
    if (uid !== undefined && stat.uid !== uid) return null
  }
  try { chmodSync(socketDir, 0o700) } catch {}
  return join(socketDir, 'leader.sock')
}

export async function probeGrokQuota(path, { signal, timeoutMs = GROK_TIMEOUT_MS, env = {}, socketDir } = {}) {
  if (latchedUnsupportedGrok.has(path)) {
    return { status: 'unsupported', unsupportedReason: 'version' }
  }
  const args = ['usage']
  if (socketDir !== undefined && socketDir !== null) {
    const socketPath = prepareGrokSocketPath(socketDir)
    if (socketPath === null) return { status: 'error', error: 'probe-failed' }
    args.push('--leader-socket', socketPath)
  }
  args.push('--json')
  const launch = launchOf(path, args)
  const result = await runProbeCommand(launch.file, launch.args, {
    signal, timeoutMs, env: probeEnv(env), spawnOptions: launch.options,
  })
  if (!result.ok) {
    if (result.timedOut) return { status: 'error', error: 'timeout' }
    if (looksLikeUnknownCommand(result.stderr)) {
      // Only latch process-wide when probing the default global CLI without profile flags.
      if (socketDir === undefined || socketDir === null) latchedUnsupportedGrok.add(path)
      return { status: 'unsupported', unsupportedReason: 'version' }
    }
    if (looksLikeSignInError(result.stderr)) return { status: 'unsupported', unsupportedReason: 'not-signed-in' }
    if (looksLikeRateLimitError(result.stderr)) return { status: 'error', error: 'rate-limited' }
    return { status: 'error', error: 'probe-failed' }
  }
  return parseGrokUsagePayload(result.stdout)
}

// ---------------------------------------------------------------------------
// Normalized quota view + single-flight cache with keep-last-good & backoff

const quotaView = (result, fetchedAt = null, extras = {}) => ({
  status: result.status,
  fetchedAt,
  groups: result.groups ?? [],
  unsupportedReason: result.unsupportedReason ?? null,
  error: result.error ?? null,
  ...(result.planType ? { planType: result.planType } : {}),
  ...(extras.stale ? { stale: true, staleError: extras.staleError ?? null } : {}),
  ...(extras.source ?? result.source ? { source: extras.source ?? result.source } : {}),
})

export const unsupportedQuota = unsupportedReason => quotaView({ status: 'unsupported', unsupportedReason })

export class QuotaProbes {
  constructor(now = Date.now) {
    this.now = now
    this.cache = new Map()      // route -> { checkedAt, retryAt, view }
    this.lastGood = new Map()   // route -> { fetchedAt, groups, planType, source }
    this.failureStreak = new Map()
    this.inFlight = new Map()
  }

  // Returns the latest cached snapshot without starting a probe.
  peek(route) {
    return this.cache.get(route)?.view ?? null
  }

  // Merges live-streamed rate-limit windows from an active Codex/Claude session
  // directly into the cache at zero probe cost.
  ingestLive(route, windows, { planType = null } = {}) {
    if (!route || !Array.isArray(windows) || windows.length === 0) return null
    const checkedAt = this.now()
    const prev = this.lastGood.get(route)
    const mergedWindows = [...(prev?.groups?.[0]?.windows ?? [])]
    for (const incoming of windows) {
      const idx = mergedWindows.findIndex(w => w.window === incoming.window && (w.label ?? null) === (incoming.label ?? null))
      if (idx === -1) mergedWindows.push(incoming)
      else mergedWindows[idx] = incoming
    }
    const groups = [{ label: null, description: null, windows: mergedWindows }]
    const resolvedPlan = planType ?? prev?.planType ?? null
    const good = { fetchedAt: checkedAt, groups, planType: resolvedPlan, source: 'live' }
    this.lastGood.set(route, good)
    this.failureStreak.delete(route)
    const view = quotaView({ status: 'ok', groups, planType: resolvedPlan, source: 'live' }, checkedAt)
    this.cache.set(route, { checkedAt, retryAt: checkedAt + QUOTA_TTL_MS, view })
    return view
  }

  read(route, { refresh = false, probe }) {
    const pending = this.inFlight.get(route)
    if (pending !== undefined) return pending.promise
    const cached = this.cache.get(route)
    const now = this.now()
    if (!refresh && cached !== undefined && now < cached.retryAt) {
      return cached.view
    }

    const controller = new AbortController()
    const { signal } = controller
    const promise = Promise.resolve()
      .then(() => probe(signal))
      .catch(() => ({ status: 'error', error: 'probe-failed' }))
      .then((result) => {
        if (signal.aborted) {
          const good = this.lastGood.get(route)
          return good
            ? quotaView({ status: 'ok', groups: good.groups, planType: good.planType, source: good.source }, good.fetchedAt, { stale: true, staleError: 'probe-failed' })
            : quotaView({ status: 'error', error: 'probe-failed' })
        }
        const checkedAt = this.now()
        if (result.status === 'ok') {
          this.failureStreak.delete(route)
          const good = {
            fetchedAt: checkedAt,
            groups: result.groups ?? [],
            planType: result.planType ?? null,
            source: result.source ?? null,
          }
          this.lastGood.set(route, good)
          const view = quotaView(result, checkedAt)
          this.cache.set(route, { checkedAt, retryAt: checkedAt + QUOTA_TTL_MS, view })
          return view
        }
        if (result.status === 'unsupported') {
          this.failureStreak.delete(route)
          const ttl = result.unsupportedReason === 'version' || result.unsupportedReason === 'api-key'
            ? UNSUPPORTED_TTL_MS
            : QUOTA_TTL_MS
          // Preserve live-ingested session readings (e.g. Claude Team/Enterprise where `get_usage`
          // reports `rate_limits_available: false` while real turns stream `rate_limit_event`).
          const good = this.lastGood.get(route)
          if (good?.source === 'live' && result.unsupportedReason === 'api-key') {
            const view = quotaView({ status: 'ok', groups: good.groups, planType: good.planType, source: good.source }, good.fetchedAt)
            this.cache.set(route, { checkedAt, retryAt: checkedAt + ttl, view })
            return view
          }
          this.lastGood.delete(route)
          const view = quotaView(result, null)
          this.cache.set(route, { checkedAt, retryAt: checkedAt + ttl, view })
          return view
        }
        // Transient error: apply exponential backoff and keep the last good reading visible.
        const streak = (this.failureStreak.get(route) ?? 0) + 1
        this.failureStreak.set(route, streak)
        const baseBackoff = result.error === 'rate-limited' ? RATE_LIMIT_BACKOFF_MS : ERROR_BACKOFF_BASE_MS
        const backoffMs = Math.min(baseBackoff * (2 ** Math.min(streak - 1, 4)), ERROR_BACKOFF_MAX_MS)
        const good = this.lastGood.get(route)
        const view = good !== undefined
          ? quotaView(
              { status: 'ok', groups: good.groups, planType: good.planType, source: good.source },
              good.fetchedAt,
              { stale: true, staleError: result.error ?? 'probe-failed' },
            )
          : quotaView(result, null)
        this.cache.set(route, { checkedAt, retryAt: checkedAt + backoffMs, view })
        return view
      })
      .finally(() => {
        if (this.inFlight.get(route)?.controller === controller) this.inFlight.delete(route)
      })
    this.inFlight.set(route, { controller, promise })
    return promise
  }

  invalidate(route, { dropLastGood = true } = {}) {
    this.cache.delete(route)
    this.failureStreak.delete(route)
    if (dropLastGood) this.lastGood.delete(route)
    const pending = this.inFlight.get(route)
    if (pending !== undefined) {
      this.inFlight.delete(route)
      pending.controller.abort()
    }
  }

  async dispose() {
    this.cache.clear()
    this.lastGood.clear()
    this.failureStreak.clear()
    const pending = [...this.inFlight.values()]
    this.inFlight.clear()
    for (const { controller } of pending) controller.abort()
    await Promise.all(pending.map(({ promise }) => promise))
  }
}
