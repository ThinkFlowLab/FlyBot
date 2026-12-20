// Host-side transport helpers for DS Bot remote access:
//   - Tailscale detection + private `tailscale serve` HTTPS bridge (never `funnel`)
//   - SSH availability probe + managed reverse tunnel (`ssh -N -R`) & manual command builder
//   - Custom Relay Server connectivity & auth-mode latency probe
import { execFile as nodeExecFile, spawn as nodeSpawn } from 'node:child_process'
import { homedir as nodeHomedir, networkInterfaces as nodeNetworkInterfaces } from 'node:os'
import { join as joinPath } from 'node:path'
import { promisify } from 'node:util'
import { LINK_PATH } from '../../link.js'

const execFileAsync = promisify(nodeExecFile)

export const DEFAULT_DIRECT_PORT = 8789
export const DEFAULT_TAILSCALE_SERVE_PORT = 8443
export const DEFAULT_SSH_REMOTE_PORT = 8787
export const DEFAULT_SSH_PORT = 22

const PROBE_TIMEOUT_MS = 4_000
const SERVE_TIMEOUT_MS = 8_000
const TEST_TIMEOUT_MS = 6_000
const TEST_MAX_BODY_BYTES = 16 * 1024
const DEFAULT_SSH_CONNECT_TIMEOUT_SEC = 15
const DEFAULT_SSH_READY_GRACE_MS = (DEFAULT_SSH_CONNECT_TIMEOUT_SEC + 1) * 1_000
const DEFAULT_SSH_MIN_STABLE_MS = 10_000
const DEFAULT_SSH_RETRY_MS = [2_000, 30_000]
const MAX_STDERR_LINE = 240

const SERVER_RE = /^wss?:\/\/[^\s/?#@\\]+(\/[^\s?#\\]*)?$/i
const DNS_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i

function hasControlChar(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

export function isTailscaleIp(ip) {
  if (typeof ip !== 'string') return false
  const parts = ip.split('.')
  if (parts.length !== 4) return false
  const nums = parts.map(part => (/^\d{1,3}$/.test(part) ? Number(part) : -1))
  if (nums.some(n => n < 0 || n > 255)) return false
  // Tailscale IPv4 range is CGNAT 100.64.0.0/10 (100.64.0.0 - 100.127.255.255).
  return nums[0] === 100 && nums[1] >= 64 && nums[1] <= 127
}

export function normalizeWsServerUrl(raw) {
  const entered = String(raw ?? '').trim().replace(/\/+$/, '')
  if (entered === '') return ''
  if (!SERVER_RE.test(entered)) throw new Error('The Server address must start with ws:// or wss://')
  const parsed = new URL(entered)
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('The Server address must not include credentials')
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '')
  if (normalizedPath === '' || normalizedPath === '/') {
    return `${parsed.origin}${LINK_PATH}`
  }
  return `${parsed.origin}${normalizedPath}`
}

export function normalizePort(raw, fallback, { min = 1, max = 65535, allowZero = false } = {}) {
  if (raw === undefined || raw === null || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isInteger(n)) throw new Error(`Port must be an integer between ${min} and ${max}`)
  if (allowZero && n === 0) return 0
  if (n < min || n > max) throw new Error(`Port must be between ${min} and ${max}`)
  return n
}

export function validateSshTarget(raw) {
  const target = String(raw ?? '').trim()
  if (target === '') return ''
  const at = target.lastIndexOf('@')
  const hostPart = at >= 0 ? target.slice(at + 1) : target
  if (
    target.length > 255
    || target.startsWith('-')
    || hostPart === ''
    || hostPart.startsWith('-')
    || /[\s/?#\\]/.test(target)
    || hasControlChar(target)
  ) {
    throw new Error('SSH target must be a valid host (e.g. user@server) without spaces or a leading dash')
  }
  return target
}

export function validateIdentityFile(raw) {
  const value = String(raw ?? '').trim()
  if (value === '') return ''
  if (value.length > 512 || value.startsWith('-') || hasControlChar(value)) {
    throw new Error('SSH identity file path is invalid')
  }
  return value
}

export function tailscaleCandidates(platform = process.platform, homeDir = nodeHomedir()) {
  if (platform === 'darwin') {
    const list = [
      'tailscale',
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    ]
    if (typeof homeDir === 'string' && homeDir.trim() !== '') {
      list.push(joinPath(homeDir, 'Applications', 'Tailscale.app', 'Contents', 'MacOS', 'Tailscale'))
    }
    list.push('/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale')
    return list
  }
  if (platform === 'win32') {
    return [
      'tailscale.exe',
      'tailscale',
      'C:\\Program Files\\Tailscale\\tailscale.exe',
    ]
  }
  return ['tailscale', '/usr/bin/tailscale', '/usr/local/bin/tailscale']
}

const TAILSCALE_IFACE_RE = /^(?:tailscale\d*|Tailscale(?: Tunnel)?)$/i

function findTailscaleInterfaceIp(networkInterfacesFn = nodeNetworkInterfaces) {
  let ifaces
  try { ifaces = networkInterfacesFn() } catch { return null }
  for (const [name, list] of Object.entries(ifaces ?? {})) {
    if (!Array.isArray(list) || !TAILSCALE_IFACE_RE.test(name)) continue
    for (const entry of list) {
      if (!entry || entry.internal) continue
      const family = typeof entry.family === 'number' ? entry.family : (entry.family === 'IPv4' ? 4 : 6)
      if (family !== 4 || !isTailscaleIp(entry.address)) continue
      return entry.address
    }
  }
  return null
}

function defaultExecFile(file, args, options) {
  return execFileAsync(file, args, { windowsHide: true, ...options })
}

// The macOS Tailscale CLI falls back to launching its GUI when the environment has no
// terminal type — and a Finder/Dock-launched Electron main process has no TERM at all —
// printing plain text like `The Tailscale GUI failed to start: ...` instead of the JSON
// the callers parse. Every CLI invocation therefore runs with a guaranteed non-empty
// TERM, copied into a fresh object so neither the caller's env nor process.env is mutated.
function tailscaleExecEnv(baseEnv = process.env, platform = process.platform) {
  const source = baseEnv !== null && typeof baseEnv === 'object' ? baseEnv : process.env
  const env = { ...source }
  if (platform === 'win32') {
    let existing = typeof env.TERM === 'string' && env.TERM.trim() !== '' ? env.TERM : null
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() !== 'TERM') continue
      const value = env[key]
      if (existing === null && typeof value === 'string' && value.trim() !== '') existing = value
      delete env[key]
    }
    env.TERM = existing ?? 'dumb'
    return env
  }
  if (typeof env.TERM !== 'string' || env.TERM.trim() === '') env.TERM = 'dumb'
  return env
}

// Only a plain object is a valid `status --json` payload: arrays, primitives and null
// are treated exactly like non-JSON noise so the probe never reports garbage as a status.
function parseStatusJsonObject(raw) {
  if (typeof raw !== 'string') return null
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

export async function probeTailscale({
  execFileFn = defaultExecFile,
  networkInterfacesFn = nodeNetworkInterfaces,
  platform = process.platform,
  env = process.env,
} = {}) {
  const candidates = tailscaleCandidates(platform)
  const cliEnv = tailscaleExecEnv(env, platform)
  let cliPath = null
  let statusJson = null
  let lastCliError = null

  for (const bin of candidates) {
    try {
      const { stdout, stderr } = await execFileFn(bin, ['status', '--json'], {
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        env: cliEnv,
      })
      cliPath = bin
      statusJson = parseStatusJsonObject(String(stdout ?? ''))
      if (statusJson !== null) break
      // The CLI exited 0 but printed no usable JSON (the TERM-less GUI fallback prints
      // plain text): report the first output line, never a raw JSON SyntaxError.
      lastCliError = firstErrorLine(stderr, stdout) || 'Tailscale returned invalid status output'
      break
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      // CLI exists but tailscaled may be stopped or logged out; remember it and stop searching.
      if (typeof error?.stdout === 'string' && error.stdout.trim().startsWith('{')) {
        const parsed = parseStatusJsonObject(error.stdout)
        if (parsed !== null) {
          cliPath = bin
          statusJson = parsed
          break
        }
      }
      cliPath = bin
      lastCliError = firstErrorLine(error?.stderr, error?.stdout, error?.message, String(error)) || null
      break
    }
  }

  if (statusJson !== null && typeof statusJson === 'object') {
    const backendState = typeof statusJson.BackendState === 'string' ? statusJson.BackendState : 'Unknown'
    const self = statusJson.Self && typeof statusJson.Self === 'object' ? statusJson.Self : {}
    const ips = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs : []
    // When the Tailscale CLI answered, trust only its reported TailscaleIPs.
    const ip = ips.find(isTailscaleIp) ?? null
    const rawDns = typeof self.DNSName === 'string' ? self.DNSName.replace(/\.+$/, '') : ''
    const dnsName = rawDns !== '' && DNS_HOST_RE.test(rawDns) ? rawDns : null
    const nodeName = typeof self.HostName === 'string' && self.HostName.trim() !== ''
      ? self.HostName.trim()
      : (dnsName ? dnsName.split('.')[0] : null)
    const certDomains = Array.isArray(statusJson.CertDomains) ? statusJson.CertDomains.filter(d => typeof d === 'string' && d.trim() !== '') : []
    const running = backendState === 'Running' && (ip !== null || dnsName !== null)
    return {
      installed: true,
      cliPath,
      running,
      backendState,
      ip: ip ?? null,
      dnsName,
      nodeName,
      httpsEnabled: certDomains.length > 0,
      ...(running ? {} : { error: backendState === 'NeedsLogin' ? 'Tailscale is installed but not signed in' : `Tailscale is ${backendState}` }),
    }
  }

  // Without the Tailscale CLI, only trust standard Tailscale interface names so
  // ISP CGNAT, corporate VPNs, or macOS iCloud Private Relay `utun*` interfaces are never misbound.
  const fallbackIp = findTailscaleInterfaceIp(networkInterfacesFn)
  if (fallbackIp !== null) {
    return {
      installed: true,
      cliPath,
      running: true,
      backendState: 'Running',
      ip: fallbackIp,
      dnsName: null,
      nodeName: null,
      httpsEnabled: false,
    }
  }

  return {
    installed: cliPath !== null,
    cliPath,
    running: false,
    backendState: cliPath !== null ? 'Stopped' : 'NotInstalled',
    ip: null,
    dnsName: null,
    nodeName: null,
    httpsEnabled: false,
    error: lastCliError ?? (cliPath !== null ? 'Tailscale is not running' : 'Tailscale is not installed'),
  }
}

export async function probeSsh({ execFileFn = defaultExecFile } = {}) {
  try {
    const { stdout, stderr } = await execFileFn('ssh', ['-V'], { timeout: PROBE_TIMEOUT_MS })
    const version = firstLine(String(stderr || stdout || ''))
    return { available: true, version: version || 'OpenSSH' }
  } catch (error) {
    if (error?.code === 'ENOENT') return { available: false, version: null }
    const version = firstLine(String(error?.stderr || error?.stdout || ''))
    if (/openssh|ssh/i.test(version)) return { available: true, version }
    return { available: false, version: null }
  }
}

// `tailscale serve status --json` prints the raw ServeConfig:
//   { TCP: { "443": { HTTPS: true } },
//     Web: { "<host>:<port>": { Handlers: { "/": { Proxy: "http://127.0.0.1:8789" } } } } }
// or the literal `null` when nothing is configured.
function parseServeStatusJson(stdout, stderr = '') {
  const text = String(stdout ?? '').trim()
  if (text === '') throw new Error(firstErrorLine(stderr) || 'empty serve status output')
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    // Invalid JSON must throw so callers fail closed, but the user deserves the
    // readable first line of CLI output (e.g. the TERM-less GUI fallback text),
    // never a raw `Unexpected token` SyntaxError.
    throw new Error(firstErrorLine(stderr, text) || 'invalid serve status output')
  }
  if (parsed === null) return null
  if (typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('unexpected serve status output')
  return parsed
}

function hostPortMatches(key, port) {
  if (typeof key !== 'string') return false
  const at = key.lastIndexOf(':')
  if (at < 0) return false
  const digits = key.slice(at + 1)
  return /^\d+$/.test(digits) && Number(digits) === port
}

function trimTrailingSlashes(text) {
  return String(text ?? '').replace(/\/+$/, '')
}

function proxyTargetsMatch(a, b) {
  // Tailscale stores the proxy target exactly as passed (normalizing only the port),
  // so compare literal targets after stripping trailing slashes; a user's
  // `http://localhost:<port>` variant is deliberately NOT treated as ours.
  return trimTrailingSlashes(a) === trimTrailingSlashes(b)
}

export function isOwnLoopbackTarget(value) {
  if (typeof value !== 'string') return false
  const match = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(value.trim())
  if (!match) return false
  const port = Number(match[1])
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

/**
 * Inspects a parsed ServeConfig for everything occupying `port` in the node-level
 * (non-service) config. Host keys are not matched to the current node name because
 * the bridge cannot know it reliably; any non-owned `/` handler on the port is a
 * conflict regardless of which host key holds it.
 * `previousTargets` are loopback proxies this same bridge owned in earlier runs
 * (for example an ephemeral port leaked by an unclean exit): a `/` handler pointing
 * at one of them counts as ours too, so it may be replaced instead of blocking.
 */
function analyzeServePort(config, port, ownTarget, previousTargets = []) {
  const state = {
    tcpForwarding: false,
    nonHttpsWeb: false,
    funnelEnabled: false,
    foregroundOccupied: false,
    foreignSlash: false,
    slashHandlers: [],
  }
  if (!config || typeof config !== 'object') return state
  const inspectLayer = (layer, isForeground) => {
    if (!layer || typeof layer !== 'object') return
    const tcp = layer.TCP && typeof layer.TCP === 'object' ? layer.TCP : {}
    let tcpEntry = null
    for (const [key, value] of Object.entries(tcp)) {
      if (Number(key) === port && value && typeof value === 'object') tcpEntry = value
    }
    if (tcpEntry !== null) {
      if (isForeground) state.foregroundOccupied = true
      if (tcpEntry.HTTPS !== true && tcpEntry.HTTP !== true) state.tcpForwarding = true
      if (tcpEntry.HTTP === true) state.nonHttpsWeb = true
    }
    const funnel = layer.AllowFunnel && typeof layer.AllowFunnel === 'object' ? layer.AllowFunnel : {}
    for (const [hostKey, enabled] of Object.entries(funnel)) {
      if (enabled === true && hostPortMatches(hostKey, port)) {
        state.funnelEnabled = true
        if (isForeground) state.foregroundOccupied = true
      }
    }
    const web = layer.Web && typeof layer.Web === 'object' ? layer.Web : {}
    for (const [hostKey, serverConfig] of Object.entries(web)) {
      if (!hostPortMatches(hostKey, port)) continue
      const handlers = serverConfig && typeof serverConfig === 'object' ? serverConfig.Handlers : null
      if (!handlers || typeof handlers !== 'object') continue
      for (const [mount, handler] of Object.entries(handlers)) {
        if (isForeground) {
          state.foregroundOccupied = true
          continue
        }
        if (mount !== '/') continue
        const proxy = handler && typeof handler === 'object' && typeof handler.Proxy === 'string' ? handler.Proxy : ''
        const matchesCurrent = proxy !== '' && proxyTargetsMatch(proxy, ownTarget)
        const ours = matchesCurrent || (proxy !== '' && previousTargets.some(prev => isOwnLoopbackTarget(prev) && proxyTargetsMatch(proxy, prev)))
        state.slashHandlers.push({ hostKey, proxy, matchesCurrent, ours })
      }
    }
  }
  inspectLayer(config, false)
  const foreground = config.Foreground && typeof config.Foreground === 'object' ? config.Foreground : {}
  for (const sessionConfig of Object.values(foreground)) {
    inspectLayer(sessionConfig, true)
  }
  state.foreignSlash = state.slashHandlers.some(entry => !entry.ours)
  return state
}

/**
 * Manages a private `tailscale serve --bg --https=<port> --set-path=/ http://127.0.0.1:<localPort>` route.
 * Never invokes `tailscale funnel`: access stays strictly inside the user's own Tailnet.
 *
 * Ownership discipline (Tailscale's SetWebHandler silently overwrites an existing
 * same-mount handler, and `serve off` without `--set-path` deletes EVERY mount on
 * the port, so blind setup/teardown would destroy the user's own routes):
 *   - start() first reads `serve status --json` and refuses (without touching
 *     anything) when the port already forwards TCP, serves plain HTTP, or has a
 *     `/` mount that does not point at this bridge's own loopback proxy; when the
 *     status cannot be read it fails closed for the same reason.
 *   - A `/` mount pointing at one of `previousTargets` (loopback proxies this same
 *     bridge owned in earlier runs, e.g. an ephemeral port leaked by an unclean
 *     exit) counts as ours: start() replaces it with the current target instead
 *     of refusing, and a rejected write leaves the stale route untouched for a
 *     later retry.
 *   - Ownership is claimed BEFORE the write only when `/` did not already point at
 *     this exact target, so a write that times out after tailscaled persisted the
 *     route is still cleaned up, while a rejected write never deletes a matching
 *     route the bridge did not create.
 *   - The mount is always scoped with `--set-path=/` so sibling mounts such as a
 *     user's `/app` are never overwritten or deleted.
 *   - stop() re-reads the status and only removes `/` when every `/` handler on
 *     the port still points at this bridge's CURRENT proxy, so a route the user
 *     swapped in — or an untouched previous-generation target — is never deleted.
 * The check-then-set sequence is best-effort across separate CLI invocations:
 * `tailscale serve` reads its own config ETag inside each write command rather
 * than accepting a caller ETag, so an external edit landing between `status`
 * and `serve` cannot be prevented atomically from outside the CLI.
 *
 * Optional lifecycle hooks let the host persist which targets it owned so a
 * restart after an unclean exit can adopt its own stale route: `onBeforeWrite`
 * fires immediately before the write command (a throwing hook aborts the write
 * before anything was sent), `onWriteSucceeded` right after it resolves, and
 * `onRouteRemoved` when teardown confirms the route is gone from the port.
 * `onWriteSucceeded`/`onRouteRemoved` are best-effort: their errors never turn a
 * succeeded write into a failure and never interrupt teardown.
 */
export class TailscaleServeBridge {
  constructor({
    cliPath,
    servePort = DEFAULT_TAILSCALE_SERVE_PORT,
    localPort,
    execFileFn = defaultExecFile,
    env = process.env,
    platform = process.platform,
    previousTargets = [],
    onBeforeWrite,
    onWriteSucceeded,
    onRouteRemoved,
  }) {
    this.cliPath = cliPath
    this.servePort = normalizePort(servePort, DEFAULT_TAILSCALE_SERVE_PORT)
    this.localPort = normalizePort(localPort, DEFAULT_DIRECT_PORT)
    this.execFileFn = execFileFn
    this.execEnv = tailscaleExecEnv(env, platform)
    this.previousTargets = Array.isArray(previousTargets)
      ? previousTargets.map(target => (typeof target === 'string' ? target.trim() : '')).filter(isOwnLoopbackTarget)
      : []
    this.onBeforeWrite = typeof onBeforeWrite === 'function' ? onBeforeWrite : null
    this.onWriteSucceeded = typeof onWriteSucceeded === 'function' ? onWriteSucceeded : null
    this.onRouteRemoved = typeof onRouteRemoved === 'function' ? onRouteRemoved : null
    this.active = false
    this.owned = false
    this.stopped = false
    this.writeInFlight = false
    this.writePromise = null
  }

  ownTarget() {
    return `http://127.0.0.1:${this.localPort}`
  }

  async readServeConfig() {
    const { stdout, stderr } = await this.execFileFn(this.cliPath, ['serve', 'status', '--json'], {
      timeout: SERVE_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      env: this.execEnv,
    })
    return parseServeStatusJson(stdout, stderr)
  }

  async start() {
    if (!this.cliPath) throw new Error('Tailscale CLI not found')
    this.stopped = false
    let config = null
    try {
      config = await this.readServeConfig()
    } catch (error) {
      const detail = firstErrorLine(error?.stderr, error?.stdout, error?.message, String(error))
      throw new Error(detail
        ? `Could not verify existing Tailscale Serve routes, leaving them untouched: ${detail}`
        : 'Could not verify existing Tailscale Serve routes, leaving them untouched')
    }
    const state = analyzeServePort(config, this.servePort, this.ownTarget(), this.previousTargets)
    if (state.funnelEnabled) {
      throw new Error(`Tailscale Funnel is enabled on port ${this.servePort}; pick a different port or disable Funnel on that port first`)
    }
    if (state.foregroundOccupied) {
      throw new Error(`Tailscale Serve port ${this.servePort} is currently in use by a foreground serve session; pick a different port or stop that session first`)
    }
    if (state.tcpForwarding) {
      throw new Error(`Tailscale Serve port ${this.servePort} already forwards TCP for another app; pick a different port or remove that route first`)
    }
    if (state.nonHttpsWeb) {
      throw new Error(`Tailscale Serve port ${this.servePort} already serves plain HTTP; pick a different port or remove that route first`)
    }
    if (state.foreignSlash) {
      throw new Error(`Tailscale Serve port ${this.servePort} already serves another app at /; pick a different port or remove that route first`)
    }
    if (this.stopped) return
    const args = ['serve', '--bg', `--https=${this.servePort}`, '--set-path=/', this.ownTarget()]
    // Ownership timing depends on what `/` held BEFORE the write:
    //   - `/` already pointed at this exact target (a pre-existing matching route,
    //     possibly configured by the operator): ownership is claimed only after the
    //     write succeeds, so a rejected or timed-out write never lets stop() delete
    //     a route this start did not create.
    //   - `/` was empty or pointed at one of our stale previousTargets (which this
    //     write replaces): ownership is claimed BEFORE invoking the write command,
    //     so a timeout after tailscaled persisted the route (or a concurrent stop())
    //     still verifies and cleans up our exact ownTarget() mount rather than
    //     leaking it — while a write that never landed leaves the stale route in
    //     place because teardown only removes mounts matching the current target.
    const hadPreexistingOwnTarget = state.slashHandlers.some(entry => entry.matchesCurrent)
    if (!hadPreexistingOwnTarget) {
      this.owned = true
      // The hook runs before the write is sent only when we are creating/replacing
      // a route; never record ownership for a pre-existing matching route before
      // the write actually succeeds.
      if (this.onBeforeWrite !== null) await this.onBeforeWrite(this.ownTarget())
    }
    if (this.stopped) return
    this.writeInFlight = true
    const pendingWrite = Promise.resolve().then(() => this.execFileFn(this.cliPath, args, { timeout: SERVE_TIMEOUT_MS, env: this.execEnv }))
    this.writePromise = pendingWrite
    try {
      await pendingWrite
      // The write settled, so post-write verification snapshots are accurate again
      // (the flag only guards snapshots that may predate an in-flight write).
      this.writeInFlight = false
      this.writePromise = null
      this.owned = true
      try { if (this.onWriteSucceeded !== null) await this.onWriteSucceeded(this.ownTarget()) } catch { /* best-effort hook */ }
      if (this.stopped) {
        const shouldTeardown = this.owned
        this.owned = false
        if (shouldTeardown) await this.teardownOwnedRoute()
        return
      }
      this.active = true
    } catch (error) {
      const detail = firstErrorLine(error?.stderr, error?.stdout, error?.message, String(error))
      throw new Error(detail ? `Tailscale Serve failed: ${detail}` : 'Tailscale Serve failed')
    } finally {
      this.writeInFlight = false
      if (this.writePromise === pendingWrite) this.writePromise = null
    }
  }

  async teardownOwnedRoute() {
    if (!this.cliPath) return
    try {
      const config = await this.readServeConfig()
      // Deliberately analyzed WITHOUT previousTargets: teardown may only remove `/`
      // when it still points exclusively at this bridge's CURRENT target. An
      // untouched previous-generation target is not this run's to delete — it stays
      // in place (and in the host's persisted record) so a later retry can adopt it.
      const state = analyzeServePort(config, this.servePort, this.ownTarget())
      // Remove only when `/` is still exclusively ours on a clean HTTPS Serve port;
      // never delete a route the user swapped in, never touch TCP/HTTP/Funnel ports,
      // and never run `off` without `--set-path`.
      if (
        state.tcpForwarding
        || state.nonHttpsWeb
        || state.funnelEnabled
        || state.foregroundOccupied
      ) return
      if (state.slashHandlers.length > 0) {
        if (state.foreignSlash) {
          // Nothing pointing at the current target or any recorded previous target
          // remains on the port: the route is confirmed gone (someone else owns `/`
          // now), so the host may drop its ownership record. Snapshots taken while
          // our own write may still be in flight say nothing about the final state.
          if (!this.writeInFlight && !state.slashHandlers.some(entry => entry.matchesCurrent || this.previousTargets.some(prev => proxyTargetsMatch(entry.proxy, prev)))) {
            try { if (this.onRouteRemoved !== null) await this.onRouteRemoved() } catch { /* best-effort hook */ }
          }
          return
        }
        await this.execFileFn(this.cliPath, ['serve', `--https=${this.servePort}`, '--set-path=/', 'off'], { timeout: SERVE_TIMEOUT_MS, env: this.execEnv })
        try { if (this.onRouteRemoved !== null) await this.onRouteRemoved() } catch { /* best-effort hook */ }
        return
      }
      // `/` is gone from the port entirely (the user removed it, or a write was
      // rejected before anything landed): the ownership record is confirmed moot.
      // Not while our own write is in flight though — the snapshot may predate it.
      if (!this.writeInFlight) {
        try { if (this.onRouteRemoved !== null) await this.onRouteRemoved() } catch { /* best-effort hook */ }
      }
    } catch { /* best-effort teardown: fail closed, never delete unverified routes */ }
  }

  async stop() {
    this.stopped = true
    this.active = false
    const pendingWrite = this.writePromise
    if (pendingWrite !== null) {
      try { await pendingWrite } catch { /* wait for in-flight write to settle before verifying and cleaning up */ }
    }
    const owned = this.owned
    this.owned = false
    if (!owned || !this.cliPath) return
    await this.teardownOwnedRoute()
  }
}

/**
 * Maintains an outbound `ssh -N -R` reverse tunnel pointing to the host's local DirectHostLink.
 * Uses `BatchMode=yes` and `ExitOnForwardFailure=yes` so auth or bind failures surface immediately,
 * and disables OpenSSH connection multiplexing and background forking so the tunnel stays bound to
 * this child process lifecycle.
 */
export class SshTunnelBridge {
  constructor({
    target,
    sshPort = DEFAULT_SSH_PORT,
    identityFile = '',
    remoteBind = '127.0.0.1',
    remotePort = DEFAULT_SSH_REMOTE_PORT,
    localPort = DEFAULT_DIRECT_PORT,
    spawnFn = nodeSpawn,
    readyGraceMs = DEFAULT_SSH_READY_GRACE_MS,
    minStableMs = DEFAULT_SSH_MIN_STABLE_MS,
    retryMs = DEFAULT_SSH_RETRY_MS,
    onStatus,
  }) {
    this.target = validateSshTarget(target)
    if (!this.target) throw new Error('SSH target is required for managed reverse tunnel')
    this.sshPort = normalizePort(sshPort, DEFAULT_SSH_PORT)
    this.identityFile = validateIdentityFile(identityFile)
    this.remoteBind = remoteBind === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1'
    this.remotePort = normalizePort(remotePort, DEFAULT_SSH_REMOTE_PORT, { min: 1024, max: 65535 })
    this.localPort = normalizePort(localPort, DEFAULT_DIRECT_PORT, { min: 1, max: 65535 })
    this.spawnFn = spawnFn
    this.readyGraceMs = readyGraceMs
    this.minStableMs = Math.min(minStableMs, readyGraceMs)
    this.retryMs = retryMs
    this.onStatus = onStatus

    this.running = false
    this.status = 'stopped'
    this.error = undefined
    this.child = null
    this.probeChild = null
    this.readyTimer = null
    this.retryTimer = null
    this.killTimer = null
    this.exitDrainTimer = null
    this.probeCancel = null
    this.delay = retryMs[0]
    this.disableForkOption = true
  }

  buildArgs() {
    const args = [
      '-N', '-T',
      '-o', 'BatchMode=yes',
      '-o', 'ExitOnForwardFailure=yes',
      // Prevent `~/.ssh/config` ControlMaster/ControlPersist or ForkAfterAuthentication
      // from detaching the reverse forward outside this child process lifecycle.
      '-o', 'ControlMaster=no',
      '-o', 'ControlPath=none',
      '-o', 'ControlPersist=no',
      ...(this.disableForkOption ? ['-o', 'ForkAfterAuthentication=no'] : []),
      '-o', 'ServerAliveInterval=30',
      '-o', 'ServerAliveCountMax=3',
      '-o', `ConnectTimeout=${DEFAULT_SSH_CONNECT_TIMEOUT_SEC}`,
      '-o', 'LogLevel=VERBOSE',
    ]
    if (this.sshPort !== DEFAULT_SSH_PORT) args.push('-p', String(this.sshPort))
    if (this.identityFile) args.push('-i', this.identityFile)
    args.push('-R', `${this.remoteBind}:${this.remotePort}:127.0.0.1:${this.localPort}`, '--', this.target)
    return args
  }

  start() {
    if (this.running) return
    this.running = true
    this.delay = this.retryMs[0]
    this.launch()
  }

  async stop() {
    this.running = false
    this.clearTimers()
    const cancelProbe = this.probeCancel
    this.probeCancel = null
    cancelProbe?.()
    const probe = this.probeChild
    this.probeChild = null
    if (probe && probe.exitCode === null && !probe.killed) {
      try { probe.kill('SIGKILL') } catch {}
    }
    const child = this.child
    this.child = null
    if (child && child.exitCode === null && !child.killed) {
      await new Promise((resolve) => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          if (this.killTimer) { clearTimeout(this.killTimer); this.killTimer = null }
          resolve()
        }
        child.once('exit', finish)
        child.once('error', finish)
        try { child.kill('SIGTERM') } catch { finish(); return }
        this.killTimer = setTimeout(() => {
          this.killTimer = null
          try { child.kill('SIGKILL') } catch {}
          finish()
        }, 2_000)
        this.killTimer.unref?.()
      })
    }
    this.setStatus('stopped')
  }

  setStatus(status) {
    if (status === this.status) return
    this.status = status
    this.onStatus?.(status)
  }

  clearTimers() {
    if (this.readyTimer) { clearTimeout(this.readyTimer); this.readyTimer = null }
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null }
    if (this.killTimer) { clearTimeout(this.killTimer); this.killTimer = null }
    if (this.exitDrainTimer) { clearTimeout(this.exitDrainTimer); this.exitDrainTimer = null }
  }

  probeForkOptionUnsupported(onDone) {
    this.probeCancel?.()
    this.probeCancel = null
    let probe
    try {
      probe = this.spawnFn('ssh', ['-G', '-F', 'none', '-o', 'ForkAfterAuthentication=no', 'localhost'], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      })
    } catch {
      onDone(false)
      return
    }
    this.probeChild = probe
    let probeStderr = ''
    let settled = false
    let probeDrainTimer = null
    const probeTimeout = setTimeout(() => {
      try { probe.kill('SIGKILL') } catch {}
      finish(false)
    }, 2_000)
    probeTimeout.unref?.()
    const clearProbeTimers = () => {
      clearTimeout(probeTimeout)
      if (probeDrainTimer) { clearTimeout(probeDrainTimer); probeDrainTimer = null }
    }
    const finish = (unsupported) => {
      if (settled) return
      settled = true
      clearProbeTimers()
      const isCurrent = this.probeChild === probe
      if (isCurrent) {
        this.probeChild = null
        this.probeCancel = null
      }
      if (!isCurrent) return
      onDone(unsupported)
    }
    this.probeCancel = () => {
      clearProbeTimers()
      if (this.probeChild === probe) this.probeChild = null
      if (probe.exitCode === null && !probe.killed) {
        try { probe.kill('SIGKILL') } catch {}
      }
      settled = true
    }
    probe.stderr?.on('data', (chunk) => {
      probeStderr = `${probeStderr}${String(chunk)}`.slice(-4096)
    })
    probe.once('error', () => finish(false))
    probe.once('close', (code) => {
      finish(code !== 0 && /bad configuration option:\s*forkafterauthentication\b/i.test(probeStderr))
    })
    probe.once('exit', (code) => {
      if (probe.stderr && typeof probe.stderr.readableEnded === 'boolean' && !probe.stderr.readableEnded) {
        probeDrainTimer = setTimeout(() => {
          finish(code !== 0 && /bad configuration option:\s*forkafterauthentication\b/i.test(probeStderr))
        }, 250)
        probeDrainTimer.unref?.()
        return
      }
      finish(code !== 0 && /bad configuration option:\s*forkafterauthentication\b/i.test(probeStderr))
    })
  }

  launch() {
    if (!this.running) return
    this.clearTimers()
    this.setStatus('connecting')
    let stderrBuf = ''
    const usedDisableForkOption = this.disableForkOption
    let child
    try {
      child = this.spawnFn('ssh', this.buildArgs(), {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      })
    } catch (error) {
      this.error = firstLine(error?.message || String(error))
      this.setStatus('offline')
      this.scheduleRetry()
      return
    }
    this.child = child
    let establishedAt = 0
    let exited = false

    const markOnline = () => {
      if (!this.running || this.child !== child || exited || child.exitCode !== null || child.signalCode != null || establishedAt > 0) return
      if (this.readyTimer) { clearTimeout(this.readyTimer); this.readyTimer = null }
      establishedAt = Date.now()
      this.error = undefined
      this.setStatus('online')
    }

    child.stderr?.on('data', (chunk) => {
      const text = String(chunk)
      stderrBuf = `${stderrBuf}${text}`.slice(-4096)
      if (/remote forward success|Allocated port \d+/i.test(stderrBuf)) {
        markOnline()
      }
    })

    // Fallback when a custom ssh wrapper or quiet build omits verbose forward logs;
    // fires only after ConnectTimeout so unreachable hosts never flash false online.
    this.readyTimer = setTimeout(markOnline, this.readyGraceMs)
    this.readyTimer.unref?.()

    const finalizeOffline = (code, signal, err) => {
      if (!this.running) {
        this.setStatus('stopped')
        return
      }
      const stderrLine = lastMeaningfulSshError(stderrBuf)
      this.error = err
        ? firstLine(err.message || String(err))
        : stderrLine || (signal ? `SSH tunnel terminated (${signal})` : `SSH tunnel exited (code ${code ?? 1})`)
      this.setStatus('offline')
      if (establishedAt > 0 && Date.now() - establishedAt >= this.minStableMs) {
        this.delay = this.retryMs[0]
      }
      this.scheduleRetry()
    }

    let settled = false
    let drainTimer = null
    const onEnd = (code, signal, err) => {
      if (settled) return
      settled = true
      exited = true
      if (drainTimer) {
        clearTimeout(drainTimer)
        if (this.exitDrainTimer === drainTimer) this.exitDrainTimer = null
        drainTimer = null
      }
      if (this.child !== child) return
      this.child = null
      if (this.readyTimer) { clearTimeout(this.readyTimer); this.readyTimer = null }
      if (!this.running) {
        this.setStatus('stopped')
        return
      }
      // OpenSSH < 8.7 predates ForkAfterAuthentication; verify locally via an
      // isolated `ssh -G -F none` probe so remote banners or proxy stderr cannot
      // disable foreground protection on newer clients.
      if (!err && code !== 0 && establishedAt === 0 && usedDisableForkOption
        && /bad configuration option:\s*forkafterauthentication\b/i.test(stderrBuf)) {
        this.probeForkOptionUnsupported((unsupported) => {
          if (!this.running || this.child !== null) return
          if (unsupported) {
            this.disableForkOption = false
            this.launch()
            return
          }
          finalizeOffline(code, signal, err)
        })
        return
      }
      finalizeOffline(code, signal, err)
    }

    child.once('error', err => onEnd(null, null, err))
    child.once('close', (code, signal) => onEnd(code, signal, null))
    child.once('exit', (code, signal) => {
      exited = true
      if (this.child === child && this.readyTimer) {
        clearTimeout(this.readyTimer)
        this.readyTimer = null
      }
      // Wait briefly for `close` when stderr is an open Node Readable so late
      // stderr chunks are captured, but bound the wait so a ProxyCommand child
      // keeping stderr open can never stall reconnects.
      if (child.stderr && typeof child.stderr.readableEnded === 'boolean' && !child.stderr.readableEnded) {
        drainTimer = setTimeout(() => onEnd(code, signal, null), 250)
        drainTimer.unref?.()
        this.exitDrainTimer = drainTimer
        return
      }
      onEnd(code, signal, null)
    })
  }

  scheduleRetry() {
    if (!this.running) return
    const wait = this.delay
    this.delay = Math.min(this.delay * 2, this.retryMs[1])
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.launch()
    }, wait)
    this.retryTimer.unref?.()
  }
}

function shellQuote(arg) {
  const str = String(arg)
  if (str.startsWith('~/')) {
    const rest = str.slice(2)
    return /^[a-zA-Z0-9._:@/=-]*$/.test(rest) ? str : `~/${`'${rest.replace(/'/g, `'\\''`)}'`}`
  }
  if (/^[a-zA-Z0-9._:@/=-]+$/.test(str)) return str
  return `'${str.replace(/'/g, `'\\''`)}'`
}

export function buildSshCommands({
  localPort = DEFAULT_DIRECT_PORT,
  remoteBind = '127.0.0.1',
  remotePort = DEFAULT_SSH_REMOTE_PORT,
  target = '',
  sshPort = DEFAULT_SSH_PORT,
  identityFile = '',
  hostLabel = 'this-computer',
} = {}) {
  const safeTarget = target ? shellQuote(target) : 'user@your-server'
  const portFlag = sshPort && Number(sshPort) !== DEFAULT_SSH_PORT ? ` -p ${Number(sshPort)}` : ''
  const keyFlag = identityFile ? ` -i ${shellQuote(identityFile)}` : ''
  const bind = remoteBind === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1'
  return {
    reverseForward: `ssh -N -R ${bind}:${remotePort}:127.0.0.1:${localPort}${portFlag}${keyFlag} -- ${safeTarget}`,
    localForward: `ssh -N -L ${localPort}:127.0.0.1:${localPort} -- ${shellQuote(hostLabel)}`,
  }
}

export function extractSshHostname(target) {
  const clean = String(target ?? '').trim()
  if (!clean) return ''
  const at = clean.lastIndexOf('@')
  const host = (at >= 0 ? clean.slice(at + 1) : clean).trim()
  if (!host) return ''
  if (host.includes(':') && !host.startsWith('[')) return `[${host}]`
  return host
}

async function readBoundedText(res, maxBytes = TEST_MAX_BODY_BYTES) {
  const reader = res.body?.getReader?.()
  if (!reader) {
    const text = await res.text()
    return text.length > maxBytes ? null : text
  }
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock?.()
  }
  return Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf8')
}

export async function testRelayServer(rawUrl, { fetchFn = fetch } = {}) {
  let normalized
  try {
    normalized = normalizeWsServerUrl(rawUrl)
  } catch (error) {
    return { ok: false, error: error.message }
  }
  if (!normalized) return { ok: false, error: 'Enter a Relay Server URL first' }

  const base = new URL(normalized)
  base.protocol = base.protocol === 'wss:' ? 'https:' : 'http:'
  const prefix = base.pathname.replace(/\/v1\/link\/?$/, '').replace(/\/+$/, '')
  const healthUrl = `${base.origin}${prefix}/healthz`
  const authUrl = `${base.origin}${prefix}/v1/auth-info`

  const started = Date.now()
  try {
    const authRes = await fetchFn(authUrl, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    })
    const latencyMs = Math.max(1, Date.now() - started)
    if (authRes.ok) {
      const body = await readBoundedText(authRes)
      let json = null
      try { json = body !== null ? JSON.parse(body) : null } catch { json = null }
      if (json && typeof json === 'object' && (json.authMode === 'required' || json.authMode === 'optional' || json.authMode === 'off')) {
        const authIssuer = typeof json.authIssuer === 'string' ? json.authIssuer : null
        return { ok: true, url: normalized, latencyMs, authMode: json.authMode, authIssuer, status: authRes.status }
      }
      return { ok: false, url: normalized, latencyMs, status: authRes.status, error: 'Server did not return valid DS Bot relay auth info' }
    }
    await authRes.body?.cancel?.().catch(() => {})
    // Older self-hosted relay servers without /v1/auth-info still answer /healthz with "ok".
    const healthStarted = Date.now()
    const healthRes = await fetchFn(healthUrl, {
      redirect: 'error',
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    })
    const healthLatency = Math.max(1, Date.now() - healthStarted)
    if (healthRes.ok) {
      const text = await readBoundedText(healthRes, 128)
      if (text !== null && text.trim().toLowerCase() === 'ok') {
        return { ok: true, url: normalized, latencyMs: healthLatency, authMode: 'off', authIssuer: null, status: healthRes.status }
      }
      return { ok: false, url: normalized, latencyMs: healthLatency, status: healthRes.status, error: 'Server did not answer as a DS Bot relay' }
    }
    await healthRes.body?.cancel?.().catch(() => {})
    return { ok: false, url: normalized, latencyMs: healthLatency, status: healthRes.status, error: `Server answered HTTP ${healthRes.status}` }
  } catch (error) {
    return {
      ok: false,
      url: normalized,
      error: firstLine(error?.cause?.message || error?.message || String(error)) || 'Could not reach the Server',
    }
  }
}

function cleanCliText(text) {
  const raw = String(text ?? '')
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code === 0x1b) {
      const next = raw.charCodeAt(i + 1)
      if (next === 0x5b) {
        i += 2
        while (i < raw.length && (raw.charCodeAt(i) < 0x40 || raw.charCodeAt(i) > 0x7e)) i += 1
        continue
      }
      if (next === 0x5d) {
        i += 2
        while (i < raw.length) {
          const c = raw.charCodeAt(i)
          if (c === 0x07) break
          if (c === 0x1b && raw.charCodeAt(i + 1) === 0x5c) { i += 1; break }
          i += 1
        }
        continue
      }
      if (next >= 0x40 && next <= 0x7e) i += 1
      continue
    }
    if (code === 0x0a || code === 0x0d || code === 0x09) {
      out += raw[i]
      continue
    }
    if (code < 0x20 || code === 0x7f) continue
    out += raw[i]
  }
  return out
}

function firstLine(text) {
  const line = cleanCliText(text).split(/\r?\n|\r/).map(s => s.trim()).find(Boolean) ?? ''
  return line.length > MAX_STDERR_LINE ? `${line.slice(0, MAX_STDERR_LINE)}…` : line
}

function firstErrorLine(...candidates) {
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue
    const line = firstLine(candidate)
    if (line !== '') return line
  }
  return ''
}

function lastMeaningfulSshError(text) {
  const lines = String(text ?? '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]
    if (/^(?:debug\d+:|OpenSSH_|Authenticated to |Transferred: |Bytes per second:)/i.test(line)) continue
    return line.length > MAX_STDERR_LINE ? `${line.slice(0, MAX_STDERR_LINE)}…` : line
  }
  const last = lines[lines.length - 1] ?? ''
  return last.length > MAX_STDERR_LINE ? `${last.slice(0, MAX_STDERR_LINE)}…` : last
}
