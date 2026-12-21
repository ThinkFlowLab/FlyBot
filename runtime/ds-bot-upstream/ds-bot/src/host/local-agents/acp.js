// The Agent Client Protocol engine: one child process per route (or per working
// folder when the CLI pins shell commands to its process cwd), ACP over stdio.
// A process multiplexes sessions: each DS Bot Session maps to one ACP session,
// created or resumed with our loopback MCP server attached.
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import { redactSecretsForLog } from '../../shared/secret-mask.js'
import { JsonRpcPeer, wireProcess, EventQueue } from './jsonrpc.js'
import { PROBE_FORCE_KILL_AFTER_MS, cleanEnv, findEngineExecutable, launchOf, probeEnv, runProbeCommand, spawnAgent, terminateChild } from './discover.js'
import { EFFORT_ORDER, acpMode, ensureSecureSocketDir, isMetaToolCall, sortEfforts } from './engines.js'
import { stdioBridgePath } from './mcp-bridge.js'

const CLIENT = { name: 'ds-bot', version: '1' }
// DS Bot's loopback MCP server, which carries the Bot's team tools.
const MCP_SERVER = 'dsbot'
const AUTH_ERROR = /not signed in|not logged in|login required|unauthorized|authentication/i
const AUTH_CODE = /^(?:auth[-_]failed|unauthorized|unauthenticated|authentication[-_]failed|not[-_]logged[-_]in|local[-_]agent[-_]signin)$/i
const TIMEOUT_ERROR = /timed out|timeout/i
const EMPTY_MODEL_CATALOG = Symbol('empty model catalog')
const DEFAULT_CATALOG_RETRY_DELAYS_MS = [500, 1_500]

function isModelAuthError(error) {
  const upstream = [error, error?.data, error?.data?.error]
  return upstream.some(info => AUTH_ERROR.test(String(info?.message ?? info?.detail ?? '')) || AUTH_CODE.test(info?.code ?? ''))
}

function normalizeCatalogRetryDelays(catalogRetryDelaysMs, catalogRetryDelayMs) {
  if (Array.isArray(catalogRetryDelaysMs)) {
    return catalogRetryDelaysMs.map(ms => (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : 0))
  }
  if (catalogRetryDelayMs !== undefined) {
    return [typeof catalogRetryDelayMs === 'number' && Number.isFinite(catalogRetryDelayMs) && catalogRetryDelayMs >= 0 ? catalogRetryDelayMs : 0]
  }
  return [...DEFAULT_CATALOG_RETRY_DELAYS_MS]
}
// One switch in the per-model walk gets a bounded share of the walk's total
// budget, so a single slow answer cannot starve the models behind it (#2564).
const MODEL_EFFORT_PROBE_REQUEST_MS = 5_000
const MODEL_EFFORT_PROBE_BUDGET_MS = 20_000
const MODEL_EFFORT_PROBE_INTERNAL_ERRORS = 3
const CANCEL_ACK_TIMEOUT_MS = 3_000
const STDERR_KEEP_CHARS = 4_000
const STDERR_SUMMARY_LINES = 5
const STDERR_SUMMARY_CHARS = 600
const EXIT_DRAIN_GRACE_MS = 250
const DEFAULT_FORCE_KILL_AFTER_MS = 5_000
const POST_KILL_CLOSE_MS = 250

// Synchronously signals child termination via terminateChild() and returns a
// bounded exit Promise for real OS subprocesses so callers awaiting close() or
// forget() observe deterministic process exit.
function closeAcpChild(child, { forceKillAfterMs } = {}) {
  if (child === undefined || child === null) return undefined
  if (child.exitCode != null || child.signalCode != null) return undefined
  terminateChild(child, forceKillAfterMs === undefined ? undefined : { forceKillAfterMs })
  if (child.exitCode != null || child.signalCode != null) return undefined
  if (typeof child.once !== 'function' || !Number.isSafeInteger(child.pid) || child.pid <= 0) return undefined
  const killAfterMs = forceKillAfterMs === undefined ? DEFAULT_FORCE_KILL_AFTER_MS : Math.max(0, forceKillAfterMs)
  const maxWaitMs = killAfterMs + POST_KILL_CLOSE_MS
  return new Promise((resolve) => {
    let settled = false
    let timer
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.off?.('exit', finish)
      child.off?.('close', finish)
      child.off?.('error', finish)
      resolve()
    }
    child.once('exit', finish)
    child.once('close', finish)
    child.once('error', finish)
    timer = setTimeout(finish, maxWaitMs)
    timer.unref?.()
    if (child.exitCode != null || child.signalCode != null) finish()
  })
}

function summarizeStderr(raw) {
  if (typeof raw !== 'string' || raw === '') return ''
  const lines = stripVTControlCharacters(raw)
    .split(/\r?\n/)
    .map(line => line.split('\r').at(-1).trim())
    .filter(Boolean)
  if (lines.length === 0) return ''
  const joined = redactSecretsForLog(lines.slice(-STDERR_SUMMARY_LINES).join(' | '))
  return joined.length > STDERR_SUMMARY_CHARS
    ? `${joined.slice(0, STDERR_SUMMARY_CHARS - 1).trimEnd()}…`
    : joined
}

const EFFORT_NAMES = { off: 'Off', none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' }
// Config arrays a session or the catalog applied, stamped with the shared
// catalog generation at the time they were applied. discoveredModels() compares
// the stamps to parse against the fresher config rather than a stale session
// snapshot, while unstamped ad-hoc arrays keep the session-first fallback.
const configStamps = new WeakMap()
const replyMcpAttached = new WeakMap()
const TOOL_CALL_CACHE_MAX = 100
const REPORTED_TOOL_CALLS_MAX = 1_000

// Events a driver reports, normalized for the adapter:
// {type:'text'|'thought',text} | {type:'activity',text} (one compact line of the
// agent's own work) | {type:'permission',id,action,detail,options,changes,reply} |
// {type:'done',reason,usage?} | {type:'error',error} | {type:'usage',usage} |
// {type:'context',used?,size?} (how full the CLI's own context is) |
// {type:'compaction',status:'started'|'completed'|'failed'}
const modeRefused = (name, preset) => Object.assign(new Error(`${name} did not switch to a ${preset} mode, so the turn did not start. Pick a permission preset for this Session.`), { code: 'LOCAL_AGENT_MODE' })
const openingClosed = name => Object.assign(new Error(`${name} session closed while opening`), { code: 'LOCAL_AGENT_EXIT' })

export class AcpEngine {
  constructor(route, engine, { findExecutable, defaultEfforts = new Map(), sessionEfforts, cancelAckTimeoutMs = CANCEL_ACK_TIMEOUT_MS, closeTimeoutMs = 15_000, unloadWaitTimeoutMs = 30_000, catalogRetryDelayMs, catalogRetryDelaysMs, onListedUpdate, catalog, secretEnv, secretIsolated = false } = {}) {
    this.route = route
    this.engine = engine
    this.findExecutable = findExecutable
    this.defaultEfforts = defaultEfforts
    this.ownsSessionEfforts = sessionEfforts === undefined
    this.sessionEfforts = sessionEfforts ?? new Map()
    this.cancelAckTimeoutMs = cancelAckTimeoutMs
    this.closeTimeoutMs = closeTimeoutMs
    this.unloadWaitTimeoutMs = unloadWaitTimeoutMs
    this.catalogRetryDelaysMs = normalizeCatalogRetryDelays(catalogRetryDelaysMs, catalogRetryDelayMs)
    this.onListedUpdate = onListedUpdate
    this.child = undefined
    this.peer = undefined
    this.starting = undefined
    this.sessions = new Map()
    this.retainedMcps = new Map()
    this.inFlightClaimCloses = new Map()
    this.sessionGenerations = new WeakMap()
    this.closingUnloads = new WeakMap()
    this.inFlightCloses = new WeakMap()
    this.wedgedUnloads = new WeakMap()
    this.caps = {}
    // What the CLI listed: its modes, config options and model variants. None of it
    // is per-process state — every worker of a cwdPerProcess engine runs the same
    // CLI — so the workers of one family share one catalog object, and a partial
    // or bare answer from one process cannot erase what another already listed
    // (#2145). A probe's temporary worker gets no catalog: its evidence reaches
    // the family only through the guarded sync in listModels().
    this.catalog = catalog ?? { listed: { modes: [], configOptions: [], models: [] }, writeEpoch: 0, invalidateEpoch: 0, configGeneration: 0 }
    // Config evidence is ordered by send time, not by what the catalog has
    // applied so far: every open()/setOption() mints its own strictly
    // increasing sequence synchronously before its first await, and every
    // unsolicited config notification mints its own on arrival — strictly
    // newer than every request sent before it. A captured-at-apply counter
    // cannot order concurrent requests at all: two in-flight requests would
    // read the same value and whichever replied first would win, rejecting
    // the semantically newer one (#2564). Per-model and shared-config slots
    // record the sequence of the evidence they last applied, so a late reply
    // — from any session — can restore neither what a newer complete snapshot
    // cleared for that model nor the shared config slot itself, while
    // sessions working on different models never block each other.
    this.catalog.configGeneration ??= 0
    this.catalog.nextConfigSeq ??= 0
    this.catalog.modelAppliedSeq ??= new Map()
    this.catalog.configAppliedSeq ??= 0
    this.catalog.configModelSeq ??= 0
    this.listed = this.catalog.listed
    // The commands each agent session lists, by the agent's session id.
    this.commands = new Map()
    // Workers isolate either a CLI's process cwd or a session's MCP connection.
    this.usesWorkers = Boolean(engine?.cwdPerProcess || engine?.sessionPerProcess)
    this.secretEnv = secretEnv !== undefined && secretEnv !== null && Object.keys(secretEnv).length > 0 ? { ...secretEnv } : undefined
    this.secretIsolated = secretIsolated === true || this.secretEnv !== undefined
    this.workers = new Map()
    this.sessionWorkers = new Map()
    this.pendingOpens = new Map()
    this.probeWorkers = new Set()
    this.recoveryWorkers = new Set()
    this.secretWorkers = new Set()
    this.closingWorkers = new Set()
    this.sessionOwner = new WeakMap()
    // Lifecycle state for a child worker owned by this coordinator:
    // a worker stays alive iff !retired && (inFlight > 0 || committed.size > 0 || keepWarm).
    this.committed = new Map()
    this.inFlight = 0
    this.keepWarm = false
    this.retired = false
  }

  activeWorker() {
    let fallback
    for (const worker of this.workers.values()) {
      if (worker.retired || worker.secretIsolated || worker.peer === undefined) continue
      if (worker.keepWarm) return worker
      fallback ??= worker
    }
    return fallback
  }

  hasPersistentSession(worker) {
    for (const entry of worker.committed.values()) if (!entry.ephemeral) return true
    return false
  }

  detachWorker(worker) {
    if (worker.retired) return false
    worker.retired = true
    for (const [key, entry] of this.workers) if (entry === worker) this.workers.delete(key)
    worker.closeRetainedMcps()
    return true
  }

  maybeRetireWorker(worker) {
    if (worker.retired || worker.inFlight > 0 || worker.committed.size > 0 || worker.recoveryWorkers.size > 0 || worker.keepWarm) return false
    return this.detachWorker(worker)
  }

  uncommitSession(worker, dshSessionId, { forget = false, expectedSession } = {}) {
    const entry = worker.committed.get(dshSessionId)
    if (entry !== undefined && (expectedSession === undefined || entry.session === expectedSession)) {
      worker.committed.delete(dshSessionId)
      if (this.sessionWorkers.get(dshSessionId) === worker) this.sessionWorkers.delete(dshSessionId)
      if (forget && !entry.ephemeral && !this.hasPersistentSession(worker)) worker.keepWarm = false
    }
    if (expectedSession === undefined || worker.sessions.get(dshSessionId) === expectedSession || worker.sessionOwner.has(expectedSession)) {
      worker.forget(dshSessionId, { expectedSession })
    }
    return this.maybeRetireWorker(worker) ? worker : undefined
  }

  knownCommands() {
    if (this.commands.size > 0) return [...this.commands.values()].at(-1)
    for (const worker of this.workers.values()) {
      if (worker.commands.size > 0) return [...worker.commands.values()].at(-1)
    }
    return this.catalog.commands
  }

  spawnIsolatedWorker(cwd) {
    const catalogClone = {
      ...this.catalog,
      listed: {
        modes: [...(this.catalog.listed?.modes ?? [])],
        configOptions: [...(this.catalog.listed?.configOptions ?? [])],
        models: [...(this.catalog.listed?.models ?? [])],
      },
      modelAppliedSeq: new Map(this.catalog.modelAppliedSeq ?? []),
      commands: this.catalog.commands ? [...this.catalog.commands] : undefined,
    }
    const worker = this.spawnWorker(this.engine.cwdPerProcess && cwd ? resolve(cwd) : undefined, {
      isolatedEfforts: true,
      catalog: catalogClone,
    })
    const known = this.knownCommands()
    if (known !== undefined) worker.commands.set('__inherited__', [...known])
    return worker
  }

  bumpSessionGeneration(peer, acpSessionId) {
    if (peer === undefined || typeof acpSessionId !== 'string' || acpSessionId === '') return undefined
    let map = this.sessionGenerations.get(peer)
    if (map === undefined) {
      map = new Map()
      this.sessionGenerations.set(peer, map)
    }
    const next = (map.get(acpSessionId) ?? 0) + 1
    map.set(acpSessionId, next)
    return next
  }

  isSessionGenerationCurrent(peer, acpSessionId, generation) {
    if (generation === undefined || peer === undefined || typeof acpSessionId !== 'string' || acpSessionId === '') return true
    return this.sessionGenerations.get(peer)?.get(acpSessionId) === generation
  }

  isRetainedEntryCurrent(dshSessionId, expectedEntry) {
    if (expectedEntry === undefined) return true
    const key = String(dshSessionId)
    const entry = this.retainedMcps.get(key)
    return entry === expectedEntry
      && entry.closing === undefined
      && entry.unloadPromise === undefined
      && !this.hasPendingUnload(entry.peer, entry.cliSessionId)
      && entry.peer === this.peer
      && this.peer?.closeError === undefined
      && entry.mcp?.server?.listening === true
      && entry.mcp.closed !== true
  }

  matchesPinned(dshSessionId, { expectedPeer, expectedRetainedEntry } = {}) {
    if (this.retired) return false
    const selfPeerOk = expectedPeer === undefined || (this.peer === expectedPeer && expectedPeer.closeError === undefined)
    const selfRetainedOk = expectedRetainedEntry === undefined || this.isRetainedEntryCurrent(dshSessionId, expectedRetainedEntry)
    if (selfPeerOk && selfRetainedOk) return true
    const recovery = this.sessionWorkers.get(String(dshSessionId))
    if (recovery !== undefined && recovery !== this && !recovery.retired && this.recoveryWorkers.has(recovery)) {
      return recovery.matchesPinned(dshSessionId, { expectedPeer, expectedRetainedEntry })
    }
    return false
  }

  isSessionPeerCurrent(session) {
    if (this.peer === undefined || this.peer.closeError !== undefined) return false
    return session?._peer === undefined || session._peer === this.peer
  }

  hasPendingUnload(peer, cliSessionId) {
    if (peer === undefined || typeof cliSessionId !== 'string' || cliSessionId === '') return false
    const set = this.closingUnloads.get(peer)?.get(cliSessionId)
    return set !== undefined && set.size > 0
  }

  markUnloadWedged(peer, cliSessionId) {
    if (peer === undefined || typeof cliSessionId !== 'string' || cliSessionId === '') return
    let set = this.wedgedUnloads.get(peer)
    if (set === undefined) {
      set = new Set()
      this.wedgedUnloads.set(peer, set)
    }
    set.add(cliSessionId)
    // The unload barrier lives in closingUnloads/wedgedUnloads; the old retained
    // MCP listener on the wedged peer will never be reclaimed again, so close it now.
    this.retireRetainedForSession(peer, cliSessionId)
  }

  clearUnloadWedged(peer, cliSessionId) {
    const set = this.wedgedUnloads.get(peer)
    if (set === undefined) return
    set.delete(cliSessionId)
    if (set.size === 0) this.wedgedUnloads.delete(peer)
  }

  isUnloadWedged(peer, cliSessionId) {
    if (peer === undefined || typeof cliSessionId !== 'string' || cliSessionId === '') return false
    return this.wedgedUnloads.get(peer)?.has(cliSessionId) === true
  }

  maybeRetireRecoveryWorker(worker, dshSessionId) {
    if (!this.recoveryWorkers.has(worker)) return undefined
    if (worker.inFlight > 0 || worker.sessions.size > 0 || worker.retainedMcps.size > 0 || worker.recoveryWorkers.size > 0 || worker.keepWarm) return undefined
    this.recoveryWorkers.delete(worker)
    worker.retired = true
    if (dshSessionId !== undefined && this.sessionWorkers.get(dshSessionId) === worker) {
      this.sessionWorkers.delete(dshSessionId)
    }
    for (const [sid, w] of this.sessionWorkers) if (w === worker) this.sessionWorkers.delete(sid)
    return worker
  }

  trackClosing(promise) {
    if (promise === undefined || promise === null) return undefined
    const tracked = Promise.resolve(promise).catch(() => {})
    this.closingWorkers.add(tracked)
    tracked.finally(() => { this.closingWorkers.delete(tracked) })
    return tracked
  }

  closeWorkerTracked(worker, opts) {
    if (worker === undefined || worker === null) return undefined
    return this.trackClosing(worker.close(opts))
  }

  retireIdleRecoveryTree(worker, dshSessionId) {
    if (!this.recoveryWorkers.has(worker)) return false
    const key = dshSessionId === undefined ? undefined : String(dshSessionId)
    if (key !== undefined) {
      const nested = worker.sessionWorkers.get(key)
      if (nested !== undefined && nested !== worker && worker.recoveryWorkers.has(nested)) {
        worker.retireIdleRecoveryTree(nested, key)
      }
    }
    if (worker.inFlight > 0 || worker.sessions.size > 0 || worker.retainedMcps.size > 0 || worker.recoveryWorkers.size > 0) {
      return false
    }
    worker.keepWarm = false
    const retired = this.maybeRetireRecoveryWorker(worker, key)
    if (retired !== undefined) {
      this.closeWorkerTracked(retired)
      return true
    }
    return false
  }

  drainSupersededRecoveryTree(worker, key) {
    worker.keepWarm = false
    worker.superseded = true
    worker.closeRetainedMcps()
    for (const [sid, session] of Array.from(worker.sessions)) {
      worker.abortSession(session)
      const closing = worker.forget(sid, { expectedSession: session })
      if (closing !== undefined) worker.trackClosing(closing)
    }
    for (const nested of Array.from(worker.recoveryWorkers)) {
      const retiredNested = worker.drainSupersededRecoveryTree(nested, key)
      if (retiredNested !== undefined) worker.closeWorkerTracked(retiredNested)
    }
    return this.maybeRetireRecoveryWorker(worker, key)
  }

  maybeRetireSecretWorker(worker, key) {
    if (!this.secretWorkers.has(worker)) return undefined
    if (worker.inFlight > 0 || worker.committed.size > 0 || worker.recoveryWorkers.size > 0) return undefined
    this.secretWorkers.delete(worker)
    worker.retired = true
    if (key !== undefined && this.sessionWorkers.get(key) === worker) {
      this.sessionWorkers.delete(key)
    }
    for (const [sid, w] of this.sessionWorkers) if (w === worker) this.sessionWorkers.delete(sid)
    return worker
  }

  uncommitSecretWorker(worker, key, { expectedSession } = {}) {
    const entry = worker.committed.get(key)
    if (entry !== undefined && (expectedSession === undefined || entry.session === expectedSession)) {
      worker.committed.delete(key)
      if (this.sessionWorkers.get(key) === worker) this.sessionWorkers.delete(key)
    }
    if (expectedSession === undefined || worker.sessions.get(key) === expectedSession || worker.sessions.get(expectedSession?.dshSessionId) === expectedSession) {
      worker.forget(expectedSession?.dshSessionId ?? key, { expectedSession })
    }
    return this.maybeRetireSecretWorker(worker, key)
  }

  async openInSecretWorker(dshSessionId, openArgs) {
    const { env: secretEnv, ...workerOpenArgs } = openArgs
    const key = String(dshSessionId)
    if (workerOpenArgs.expectedPeer !== undefined || workerOpenArgs.expectedRetainedEntry !== undefined) {
      throw Object.assign(new Error(`${this.engine.name} expected peer is no longer active`), { code: 'LOCAL_AGENT_PEER_MISMATCH' })
    }
    const worker = this.spawnWorker(undefined, { secretEnv, secretIsolated: true })
    this.secretWorkers.add(worker)
    const openToken = { forgotten: false, dedicatedWorker: worker }
    let pending = this.pendingOpens.get(key)
    if (pending === undefined) {
      pending = new Set()
      this.pendingOpens.set(key, pending)
    }
    pending.add(openToken)
    worker.inFlight += 1
    try {
      const session = await worker.open(dshSessionId, workerOpenArgs)
      if (openToken.forgotten || worker.retired) {
        if (worker.sessions.get(dshSessionId) === session) worker.forget(dshSessionId)
        if (openToken.forgotten && !worker.retired && (worker.committed.size > 0 || worker.inFlight > 1)) {
          await worker.closeSession(session).catch(() => {})
        }
        throw Object.assign(new Error(`${this.engine.name} session closed while opening`), { code: 'LOCAL_AGENT_EXIT' })
      }
      const prevWorker = this.sessionWorkers.get(key)
      let retiredPrev
      if (prevWorker !== undefined && prevWorker !== worker) {
        if (this.secretWorkers.has(prevWorker)) {
          retiredPrev = this.uncommitSecretWorker(prevWorker, key)
        } else if (this.recoveryWorkers.has(prevWorker)) {
          if (!this.retireIdleRecoveryTree(prevWorker, key)) {
            retiredPrev = this.drainSupersededRecoveryTree(prevWorker, key)
          }
        }
      }
      worker.committed.set(key, { session, ephemeral: workerOpenArgs.ephemeral === true })
      this.sessionOwner.set(session, worker)
      this.sessionWorkers.set(key, worker)
      this.caps.image = worker.caps.image
      if (retiredPrev !== undefined) this.closeWorkerTracked(retiredPrev)
      return session
    } finally {
      pending.delete(openToken)
      if (pending.size === 0) this.pendingOpens.delete(key)
      worker.inFlight -= 1
      const retired = this.maybeRetireSecretWorker(worker, key)
      if (retired !== undefined) await this.closeWorkerTracked(retired)
    }
  }

  markSessionStale(session) {
    if (session === undefined || session === null) return
    const worker = this.workerOf(session)
    if (worker !== undefined && worker !== this) {
      worker.markSessionStale(session)
      return
    }
    if (session._peer !== undefined && typeof session.acpSessionId === 'string' && session.acpSessionId !== '') {
      this.markUnloadWedged(session._peer, session.acpSessionId)
    }
  }

  async openInRecoveryWorker(dshSessionId, openArgs) {
    const key = String(dshSessionId)
    let worker = this.sessionWorkers.get(key)
    if (worker === undefined || worker.retired || worker.superseded || !this.recoveryWorkers.has(worker)) {
      worker = this.spawnWorker(openArgs.cwd ? resolve(openArgs.cwd) : undefined)
      this.recoveryWorkers.add(worker)
      this.sessionWorkers.set(key, worker)
    }
    worker.inFlight += 1
    try {
      const session = await worker.open(dshSessionId, openArgs)
      if (worker.superseded || worker.retired) {
        worker.abortSession(session)
        const closing = worker.forget(dshSessionId, { expectedSession: session })
        if (closing !== undefined) await worker.trackClosing(closing)
        if (!worker.retired && (worker.sessions.size > 0 || worker.inFlight > 1)) {
          await worker.closeSession(session).catch(() => {})
        }
        throw Object.assign(new Error(`${this.engine.name} session closed while opening`), { code: 'LOCAL_AGENT_EXIT' })
      }
      if (openArgs.ephemeral !== true) worker.keepWarm = true
      this.sessionOwner.set(session, worker)
      this.sessionWorkers.set(key, worker)
      this.caps.image = worker.caps.image
      return session
    } finally {
      worker.inFlight -= 1
      const retired = this.maybeRetireRecoveryWorker(worker, key)
      if (retired !== undefined) await this.closeWorkerTracked(retired)
    }
  }

  trackUnload(peer, cliSessionId, promise) {
    if (peer === undefined || typeof cliSessionId !== 'string' || cliSessionId === '') return promise
    let bySession = this.closingUnloads.get(peer)
    if (bySession === undefined) {
      bySession = new Map()
      this.closingUnloads.set(peer, bySession)
    }
    let set = bySession.get(cliSessionId)
    if (set === undefined) {
      set = new Set()
      bySession.set(cliSessionId, set)
    }
    set.add(promise)
    return promise.finally(() => {
      set.delete(promise)
      if (set.size === 0 && bySession.get(cliSessionId) === set) bySession.delete(cliSessionId)
    })
  }

  startSessionClose(peer, cliSessionId, generation, { onSettled } = {}) {
    // Deduplicate in-flight `session/close` per `(peer, cliSessionId, generation)`
    // so a retry after local timeout reuses the first RPC instead of queuing a
    // second `session/close` that could outlive the first and block reopen.
    let bySession = this.inFlightCloses.get(peer)
    const existing = bySession?.get(cliSessionId)
    if (existing !== undefined && existing.generation === generation) {
      if (onSettled !== undefined) {
        void existing.promise.then((unloaded) => { onSettled(unloaded) })
      }
      return existing.promise
    }
    // Keep the underlying JSON-RPC entry alive until the CLI actually answers or
    // the peer exits so the unload barrier never lifts while a delayed
    // `session/close` can still race with a subsequent `session/load`.
    const rpc = peer.request('session/close', { sessionId: cliSessionId }, { timeout: 0 })
    let entry
    const settled = rpc.then(
      () => {
        if (peer === this.peer && this.isSessionGenerationCurrent(peer, cliSessionId, generation)) {
          this.commands.delete(cliSessionId)
          this.sessionEfforts.delete(cliSessionId)
          this.retireRetainedForSession(peer, cliSessionId, generation)
        }
        return true
      },
      () => peer !== this.peer || peer.closeError !== undefined,
    )
    const tracked = this.trackUnload(peer, cliSessionId, settled).finally(() => {
      if (bySession?.get(cliSessionId) === entry) bySession.delete(cliSessionId)
    })
    void tracked.then((unloaded) => {
      if (unloaded) this.clearUnloadWedged(peer, cliSessionId)
    })
    if (bySession === undefined) {
      bySession = new Map()
      this.inFlightCloses.set(peer, bySession)
    }
    entry = { generation, promise: tracked }
    bySession.set(cliSessionId, entry)
    if (onSettled !== undefined) {
      void tracked.then((unloaded) => { onSettled(unloaded) })
    }
    return tracked
  }

  awaitSessionClose(promise, timeout = this.closeTimeoutMs) {
    if (!(timeout > 0)) return promise
    let timer
    return Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), timeout)
      }),
    ]).finally(() => { clearTimeout(timer) })
  }

  async waitForUnload(peer, cliSessionId, { signal, timeout = this.unloadWaitTimeoutMs } = {}) {
    if (peer === undefined || typeof cliSessionId !== 'string' || cliSessionId === '') return
    const deadline = timeout > 0 ? Date.now() + timeout : undefined
    for (;;) {
      signal?.throwIfAborted()
      const set = this.closingUnloads.get(peer)?.get(cliSessionId)
      if (set === undefined || set.size === 0) return
      const remaining = deadline === undefined ? 0 : deadline - Date.now()
      if (deadline !== undefined && remaining <= 0) {
        throw Object.assign(new Error('session/close timed out'), { code: 'LOCAL_AGENT_TIMEOUT' })
      }
      let timer
      let onAbort
      try {
        await Promise.race([
          Promise.allSettled(set),
          new Promise((_, reject) => {
            onAbort = () => reject(signal.reason ?? new Error('aborted'))
            signal?.addEventListener('abort', onAbort, { once: true })
            if (deadline !== undefined) {
              timer = setTimeout(() => reject(Object.assign(new Error('session/close timed out'), { code: 'LOCAL_AGENT_TIMEOUT' })), remaining)
            }
          }),
        ])
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
    }
  }

  trackClaimClose(dshSessionId, promise) {
    if (dshSessionId === undefined) return promise
    const key = String(dshSessionId)
    let set = this.inFlightClaimCloses.get(key)
    if (set === undefined) {
      set = new Set()
      this.inFlightClaimCloses.set(key, set)
    }
    set.add(promise)
    return promise.finally(() => {
      set.delete(promise)
      if (set.size === 0 && this.inFlightClaimCloses.get(key) === set) this.inFlightClaimCloses.delete(key)
    })
  }

  async waitForClaimCloses(dshSessionId) {
    const key = String(dshSessionId)
    for (;;) {
      const set = this.inFlightClaimCloses.get(key)
      if (set === undefined || set.size === 0) return
      await Promise.allSettled(set)
    }
  }

  retireRetainedForSession(peer, cliSessionId, generation) {
    if (peer === undefined || typeof cliSessionId !== 'string' || cliSessionId === '') return
    for (const [key, entry] of this.retainedMcps) {
      if (entry.peer !== peer || entry.cliSessionId !== cliSessionId) continue
      if (generation !== undefined && entry.generation !== undefined && entry.generation > generation) continue
      this.retainedMcps.delete(key)
      entry.mcp?.close()
    }
  }

  spawnWorker(cwd, { isolated = false, isolatedEfforts = isolated, catalog, secretEnv, secretIsolated = false } = {}) {
    return new AcpEngine(
      this.route,
      { ...this.engine, cwdPerProcess: false, sessionPerProcess: false, ...(cwd ? { spawnCwd: cwd } : {}) },
      {
        findExecutable: this.findExecutable,
        defaultEfforts: new Map(this.defaultEfforts),
        ...(isolatedEfforts ? {} : { sessionEfforts: this.sessionEfforts }),
        cancelAckTimeoutMs: this.cancelAckTimeoutMs,
        closeTimeoutMs: this.closeTimeoutMs,
        unloadWaitTimeoutMs: this.unloadWaitTimeoutMs,
        ...(catalog !== undefined ? {} : { onListedUpdate: (update, configSeq, extra) => this.remember(update, { ...(configSeq === undefined ? {} : { configSeq }), ...extra }) }),
        ...(isolated ? {} : { catalog: catalog ?? this.catalog }),
        ...(secretEnv !== undefined ? { secretEnv } : {}),
        ...(secretIsolated ? { secretIsolated: true } : {}),
      },
    )
  }

  catalogEpoch() {
    return { write: this.catalog.writeEpoch, invalidate: this.catalog.invalidateEpoch }
  }

  catalogEpochMatches(epoch) {
    return epoch.write === this.catalog.writeEpoch && epoch.invalidate === this.catalog.invalidateEpoch
  }

  workerOf(session, dshSessionId = session?.dshSessionId) {
    if (this.usesWorkers) {
      return session?._worker ?? (dshSessionId !== undefined ? this.sessionWorkers.get(dshSessionId) : undefined)
    }
    const owned = session !== undefined
      ? this.sessionOwner.get(session)
      : (dshSessionId !== undefined ? this.sessionWorkers.get(String(dshSessionId)) : undefined)
    return owned !== undefined && (this.recoveryWorkers.has(owned) || this.secretWorkers.has(owned)) ? owned : undefined
  }

  async ensure({ probe = false } = {}) {
    if (this.retired) throw Object.assign(new Error(`${this.engine.name} worker is closed`), { code: 'LOCAL_AGENT_EXIT' })
    // A peer exists before its handshake has finished; other callers wait for it.
    if (this.starting !== undefined) return this.starting
    if (this.peer !== undefined) return this.peer
    const starting = this.startPeer({ probe })
    this.starting = starting
    try {
      return await starting
    } finally {
      if (this.starting === starting) this.starting = undefined
    }
  }

  async startPeer({ probe = false } = {}) {
    const bin = findEngineExecutable(this.engine, name => this.findExecutable(name))
    if (bin === undefined) throw Object.assign(new Error(`${this.engine.name} is not installed`), { code: 'NO_ADAPTER' })
    this.bin = bin
    // A profile's Grok leader socket lives in its own secured folder; login,
    // logout and this engine share the one recreate-and-verify check so no
    // pre-existing foreign directory is ever trusted.
    if (typeof this.engine.socketDir === 'string' && this.engine.socketDir !== '') {
      ensureSecureSocketDir(this.engine.socketDir)
    }
    const spawnCwd = this.engine.spawnCwd && existsSync(this.engine.spawnCwd) ? this.engine.spawnCwd : undefined
    let args = this.engine.args ?? []
    if (this.engine.id === 'devin-cli' && args.length === 1 && args[0] === 'acp') {
      // A shared Devin daemon retains the old bridge across launcher restarts.
      // Older versions only run in-process and do not accept this flag.
      const controller = this.launchProbe = new AbortController()
      const help = launchOf(bin, ['acp', '--help'])
      try {
        const result = await runProbeCommand(help.file, help.args, {
          env: probeEnv(this.engine.env ?? {}), spawnOptions: help.options, timeoutMs: 5_000, signal: controller.signal,
        })
        controller.signal.throwIfAborted()
        const helpText = (result.stdout + result.stderr).trim()
        if (!result.ok || !helpText) {
          throw new Error(`Could not check Devin ACP options: ${result.error?.message ?? 'empty help output'}`)
        }
        if (/--process-model\b/u.test(helpText)) args = [...args, '--process-model=in-process']
      } finally {
        if (this.launchProbe === controller) this.launchProbe = undefined
      }
    }
    if (this.retired) throw Object.assign(new Error(`${this.engine.name} worker is closed`), { code: 'LOCAL_AGENT_EXIT' })
    const baseEnv = this.engine.env ?? {}
    const child = spawnAgent(bin, args, {
      ...(spawnCwd !== undefined ? { cwd: spawnCwd } : {}),
      env: probe ? probeEnv(baseEnv) : cleanEnv(this.secretEnv !== undefined ? { ...baseEnv, ...this.secretEnv } : baseEnv),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child
    let stderr = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-STDERR_KEEP_CHARS)
    })
    const readStderr = () => summarizeStderr(stderr)
    this.lastStderr = readStderr
    const exitError = (base) => {
      const detail = readStderr()
      return Object.assign(
        new Error(detail === '' ? base : `${base}: ${detail}`),
        { code: 'LOCAL_AGENT_EXIT' },
      )
    }
    const peer = this.peer = new JsonRpcPeer((line, onWritten) => {
      if (child.stdin.destroyed || child.stdin.writableEnded || !child.stdin.writable) {
        if (onWritten !== undefined) throw new Error(`${this.engine.name} stdin is closed`)
        return
      }
      child.stdin.write(`${JSON.stringify(line)}\n`, (err) => {
        onWritten?.(err ?? undefined)
      })
    })
    wireProcess(child, peer)
    let settledExit = false
    let exitDrainTimer
    const gone = (error) => {
      if (settledExit) return
      settledExit = true
      clearTimeout(exitDrainTimer)
      // A process close() let go of must not take the one that replaced it along.
      if (this.child !== child) {
        this.closeRetainedMcps(peer)
        peer.close(error)
        return
      }
      this.child = undefined
      this.peer = undefined
      this.closeRetainedMcps(peer)
      const runningWithoutPendingPrompt = []
      for (const session of this.sessions.values()) {
        session.dead = true
        if (session.running && session.pendingPrompt === undefined) runningWithoutPendingPrompt.push(session)
      }
      peer.close(error)
      for (const session of runningWithoutPendingPrompt) {
        session.push({ type: 'error', error })
      }
    }
    const onProcessEnded = (code, signal) => {
      gone(exitError(`${this.engine.name} exited${signal ? ` (${signal})` : code !== null ? ` (${code})` : ''}`))
    }
    // Wait for `close` so buffered stdout JSON-RPC replies/errors and stderr lines drain
    // first; cap the wait after `exit` in case a grandchild keeps a stdio descriptor open.
    child.on('exit', (code, signal) => {
      if (settledExit) return
      exitDrainTimer = setTimeout(() => onProcessEnded(code, signal), EXIT_DRAIN_GRACE_MS)
      exitDrainTimer.unref?.()
    })
    child.on('close', (code, signal) => onProcessEnded(code, signal))
    // A CLI that cannot start at all (a broken install, a missing interpreter)
    // raises 'error', never 'exit'; unheard it takes the host down.
    child.on('error', error => gone(exitError(`${this.engine.name} could not start: ${error.message}`)))
    peer.notificationHandler = (method, params) => {
      if (this.peer !== peer) return
      this.onNotice(method, params, peer)
    }
    peer.requestHandler = (method, params) => {
      if (this.peer !== peer) return Promise.reject({ code: -32603, message: 'stale peer' })
      return this.onRequest(method, params, peer)
    }
    try {
      const reply = await peer.request('initialize', {
        protocolVersion: 1,
        // `session.compaction` asks for compaction_update notices, so DS Bot hears when
        // the agent condenses its own context.
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, session: { compaction: {} } },
        clientInfo: CLIENT,
      }, { timeout: 30_000 })
      if (this.child !== child) {
        throw Object.assign(new Error(`${this.engine.name} closed while starting`), { code: 'LOCAL_AGENT_EXIT' })
      }
      const agentCaps = reply?.agentCapabilities ?? {}
      const mcpCaps = agentCaps.mcpCapabilities ?? agentCaps.mcp_capabilities
      const sessionCaps = agentCaps.sessionCapabilities ?? agentCaps.session_capabilities
      const promptCaps = agentCaps.promptCapabilities ?? agentCaps.prompt_capabilities
      const mcpHttp = mcpCaps?.http
      this.caps = {
        // Prefer Streamable HTTP MCP when declared, bridge via stdio MCP when HTTP is
        // false, or probe HTTP -> stdio -> plain when mcpCapabilities is omitted.
        mcpMode: mcpHttp === true ? 'http' : mcpHttp === false ? 'stdio' : undefined,
        mcpSse: mcpCaps?.sse === true,
        close: sessionCaps?.close != null,
        image: promptCaps?.image === true,
      }
      return peer
    } catch (error) {
      peer.close(error)
      if (this.child === child) {
        this.child = undefined
        this.peer = undefined
        this.trackClosing(closeAcpChild(child, probe ? { forceKillAfterMs: PROBE_FORCE_KILL_AFTER_MS } : undefined))
      }
      throw error
    }
  }

  createSession(dshSessionId) {
    const queue = new EventQueue()
    return {
      dshSessionId,
      acpSessionId: undefined,
      dead: false,
      modes: [],
      // Per-session ordering of config snapshots: only a notification for THIS
      // session can make an in-flight RPC reply semantically older. One shared
      // counter across parallel opens would let two sessions steal each other's
      // config and discard each other's perfectly valid replies. Partial notices
      // (such as mode-only updates) advance only their own categories in
      // configGenerations so unrelated in-flight switches (model, thought_level)
      // still apply.
      configGeneration: 0,
      configGenerations: new Map(),
      modelChangeGeneration: 0,
      thoughtGenerationsByModel: new Map(),
      toolCalls: new Map(),
      reportedToolCalls: new Set(),
      failedToolCalls: new Set(),
      push: event => queue.push(event),
      next: () => queue.next(),
      drainQueue: () => queue.drain(),
    }
  }

  sessionFor(dshSessionId) {
    // Each open owns its queue. A forgotten attempt may finish after its replacement;
    // sharing this object would let the stale cleanup unregister the replacement.
    const session = this.createSession(dshSessionId)
    this.sessions.set(dshSessionId, session)
    return session
  }

  onNotice(method, params, peer = this.peer) {
    // Devin lists a session's commands before it answers session/new, so they are
    // kept by the agent's session id rather than on a session not known yet.
    if (params?.update?.sessionUpdate === 'available_commands_update') {
      const names = (params.update.availableCommands ?? []).map(command => command?.name).filter(Boolean)
      this.commands.set(params.sessionId, names)
      this.catalog.commands = names
    }
    const session = [...this.sessions.values()].find(entry => entry.acpSessionId === params?.sessionId && (peer === undefined || entry._peer === undefined || entry._peer === peer))
    if (session === undefined) return
    this.noteMode(session, method, params?.update)
    if (session.promptTurn?.cancelled) return
    // Devin CLI 3000.12 reports its compaction this way, not as compaction_update.
    if (method === '_cognition.ai/compaction') {
      if (session.running) session.promptTurn?.onProgress?.()
      session.push({ type: 'compaction', status: compactionStatus(params?.status) })
      return
    }
    if (method !== 'session/update') return
    const update = params?.update ?? {}
    if (session.running && typeof update.sessionUpdate === 'string') session.promptTurn?.onProgress?.()
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        if (session.promptTurn !== undefined) session.promptTurn.sawStepWork = true
        session.push({ type: 'text', text: textOf(update.content) })
        break
      case 'agent_thought_chunk':
        if (session.promptTurn !== undefined) session.promptTurn.sawStepWork = true
        session.push({ type: 'thought', text: textOf(update.content) })
        break
      case 'tool_call':
      case 'tool_call_update': {
        if (session.promptTurn !== undefined) session.promptTurn.sawStepWork = true
        // A permission request names the call only by id; its title, kind and
        // input came with the call's own updates, so they are kept here.
        const id = update.toolCallId
        const known = id === undefined ? undefined : session.toolCalls.get(id)
        const call = mergeCall(known, update)
        const alreadyFailed = id !== undefined && (known?.status === 'failed' || session.failedToolCalls.has(id))
        const terminal = update.status === 'completed' || update.status === 'failed'
        if (id !== undefined && session.promptTurn !== undefined) {
          if (terminal) {
            session.promptTurn.openToolCalls.delete(id)
            session.promptTurn.closedToolCalls.add(id)
          } else if (!session.promptTurn.closedToolCalls.has(id)) session.promptTurn.openToolCalls.add(id)
        }
        if (id !== undefined) {
          if (terminal) {
            session.toolCalls.delete(id)
            if (update.status === 'failed') {
              session.failedToolCalls.delete(id)
              session.failedToolCalls.add(id)
              if (session.failedToolCalls.size > REPORTED_TOOL_CALLS_MAX) {
                session.failedToolCalls.delete(session.failedToolCalls.values().next().value)
              }
            }
          } else {
            session.toolCalls.delete(id)
            session.toolCalls.set(id, call)
            if (session.toolCalls.size > TOOL_CALL_CACHE_MAX) {
              session.toolCalls.delete(session.toolCalls.keys().next().value)
            }
          }
        }
        if (call.status !== 'pending' && !['read', 'search', 'think'].includes(call.kind)) session.cwd = undefined
        const team = ownToolCall(call)
        const asyncSubagent = !team && isAsyncSubagentCall(call)
        if (!team && session.promptTurn !== undefined) {
          if (asyncSubagent && id !== undefined) {
            if (update.status === 'failed') {
              session.promptTurn.asyncSubagents.delete(id)
            } else {
              const label = subagentLabel(call) || session.promptTurn.asyncSubagents.get(id) || ''
              session.promptTurn.asyncSubagents.set(id, label)
            }
          } else if (terminal && update.status !== 'failed' && isSubagentClearCall(call)) {
            session.promptTurn.asyncSubagents.clear()
          }
        }
        const described = describeCall(call)
        const reported = id !== undefined && session.reportedToolCalls.has(id)
        const markReported = () => {
          if (id === undefined) return
          session.reportedToolCalls.delete(id)
          session.reportedToolCalls.add(id)
          if (session.reportedToolCalls.size > REPORTED_TOOL_CALLS_MAX) {
            session.reportedToolCalls.delete(session.reportedToolCalls.values().next().value)
          }
        }
        // The CLI's own discovery plumbing (search_tool/use_tool and friends) is
        // noise in the user's chat: demoted to a transient status unless it fails,
        // which stays an activity line as a diagnostic.
        const meta = !team && isMetaToolCall(call)
        if (!reported) {
          if (update.status === 'failed' && !alreadyFailed) {
            markReported()
            session.push({ type: 'activity', text: `▸ ${described} — failed`, failed: true, ...(team ? { team: true } : {}) })
          } else if (id === undefined || !isAnonymousMcpPlaceholder(call)) {
            markReported()
            // A demoted meta call gets a generic transient: its described line still
            // names the query and target, which is exactly the leak this demotion
            // exists to hide. Failures above keep the real line as the diagnostic.
            session.push({ type: meta ? 'status' : 'activity', text: meta ? 'Working…' : `▸ ${described}`, ...(team ? { team: true } : {}) })
          }
        } else if (update.status === 'failed' && !alreadyFailed) {
          session.push({ type: 'activity', text: `▸ ${described} — failed`, failed: true, ...(team ? { team: true } : {}) })
        } else if (update.status !== 'completed' && known !== undefined && described !== describeCall(known)) {
          // A follow-up update can complete the call's input (the query arrives
          // with the second in_progress, not the first). A meta call's refresh
          // stays generic for the same reason its first line is.
          session.push({ type: 'status', text: meta ? 'Working…' : described, ...(team ? { team: true } : {}) })
        }
        // The CLI can resume thinking without another activity event; once the
        // last tracked call ends, the live indicator must stop naming that call.
        // Only an async subagent launch that just completed transitions to a
        // waiting status; unrelated later tools return to idle normally.
        if (terminal && session.toolCalls.size === 0) {
          const waiting = asyncSubagent && update.status !== 'failed' ? waitingSubagentStatus(session.promptTurn) : undefined
          if (waiting !== undefined) session.push({ type: 'status', text: waiting, waiting: true })
          else if (known !== undefined) session.push({ type: 'idle' })
        }
        break
      }
      case 'plan':
        if (session.promptTurn !== undefined) session.promptTurn.sawStepWork = true
        session.push({ type: 'thought', text: planText(update.entries) })
        break
      case 'usage_update': {
        // Devin sends each one twice, the second marked as a subagent's; a real
        // subagent's context is not the session's.
        if (update._meta?.['cognition.ai/subagent_context'] !== undefined) break
        if (typeof update.used === 'number') {
          session.push({ type: 'context', used: update.used, ...(typeof update.size === 'number' ? { size: update.size } : {}) })
          // Count internal LLM steps during an active prompt turn (ignoring session/load
          // replays, zero-token placeholders, and back-to-back duplicate snapshots).
          const turn = session.promptTurn
          if (turn !== undefined && session.running === true && update.used > 0
            && (turn.steps === 0 || update.used !== turn.lastUsed || turn.sawStepWork)) {
            turn.steps += 1
            turn.lastUsed = update.used
            turn.sawStepWork = false
          }
        }
        break
      }
      case 'config_option_update': {
        if (Array.isArray(update.configOptions)) {
          if (update.configOptions.length > 0) {
            const complete = isCompleteConfigSnapshot(update.configOptions)
            const prevConfig = session.configOptions
            const prevModel = currentModelOf(prevConfig)
            const incomingModel = currentModelOf(update.configOptions)
            const modelChanged = incomingModel !== undefined && prevModel !== undefined && incomingModel !== prevModel
            const merged = mergeConfigOptions(prevConfig, update.configOptions, { complete })
            session.configOptions = merged
            session.modes = update.modes?.availableModes ?? configOptionsOf(update.configOptions, 'mode')?.options ?? session.modes
            // A complete notification carries the CLI's full state as of now
            // and supersedes every in-flight config request on this session; a
            // partial notification (such as a mode-only update) advances only
            // the categories it actually carries so an in-flight model switch
            // can still deliver its model and thought_level (#2564). Model
            // changes and explicit per-model `thought_level` updates are
            // tracked separately so a model-only notice confirming a new model
            // invalidates prior-model and model-less thought_level replies
            // without discarding the new model's own thought_level when the
            // switch reply arrives.
            if (complete) {
              session.configGeneration = (session.configGeneration ?? 0) + 1
            } else {
              session.configGenerations ??= new Map()
              const bumped = new Set()
              for (const option of update.configOptions) {
                const key = configOptionKey(option)
                if (key !== undefined && !bumped.has(key)) {
                  bumped.add(key)
                  session.configGenerations.set(key, (session.configGenerations.get(key) ?? 0) + 1)
                }
              }
              if (modelChanged) {
                session.modelChangeGeneration = (session.modelChangeGeneration ?? 0) + 1
              }
              if (bumped.has('thought_level')) {
                session.thoughtGenerationsByModel ??= new Map()
                const thoughtModel = currentModelOf(merged) ?? ''
                session.thoughtGenerationsByModel.set(thoughtModel, (session.thoughtGenerationsByModel.get(thoughtModel) ?? 0) + 1)
              }
            }
            const configSeq = (this.catalog.nextConfigSeq = (this.catalog.nextConfigSeq ?? 0) + 1)
            const contextModel = contextModelOf(update.configOptions, merged)
            const rememberOpts = contextModel !== undefined ? { configSeq, contextModel } : { configSeq }
            this.remember(update, rememberOpts)
            const stamp = configStamps.get(update.configOptions) ?? configStamps.get(prevConfig)
            if (!complete && stamp !== undefined && merged !== prevConfig) configStamps.set(merged, stamp)
            this.onListedUpdate?.(update, configSeq, contextModel !== undefined ? { contextModel } : undefined)
            // Notices carry the config but no model variants, so the catalog is
            // parsed from what the CLI has listed so far, not this update alone:
            // parsing it bare would drop the per-model thinking tiers (#2145).
            if (complete || configOptionsOf(update.configOptions, 'model') !== undefined || configOptionsOf(update.configOptions, 'thought_level') !== undefined) {
              const discovered = this.modelsFromListing({ configOptions: merged, models: { availableModels: this.listed.models } }, session.cwd)
              if (discovered.length > 0) session.push({
                type: 'models', models: discovered, liveModel: this.observedModel(merged),
              })
            }
          } else {
            session.configOptions = update.configOptions
            session.modes = update.modes?.availableModes ?? session.modes
          }
        }
        break
      }
      case 'compaction_update': session.push({ type: 'compaction', status: compactionStatus(update.status) }); break
      default: break
    }
  }

  // Agent → client requests: permission prompts bridge to the approval tool;
  // the rest are refused — we hold no editor or terminal of our own.
  onRequest(method, params, peer = this.peer) {
    if (method === 'session/request_permission') {
      const session = [...this.sessions.values()].find(entry => entry.acpSessionId === params?.sessionId && (peer === undefined || entry._peer === undefined || entry._peer === peer))
      if (session === undefined) return Promise.reject({ code: -32603, message: 'unknown session' })
      if (session.promptTurn?.cancelled === true) return Promise.resolve({ outcome: { outcome: 'cancelled' } })
      if (session.running) session.promptTurn?.onProgress?.()
      const options = (params?.options ?? []).map(option => ({ optionId: option.optionId, name: option.name, kind: option.kind }))
      const call = callOf(session, params?.toolCall)
      // Cursor, Devin and Antigravity ask before MCP tool calls. A call to DS Bot's
      // own server is approved once here: toolsFor() already narrowed what the Bot
      // may call. Other tools, and an agent that offers no one-time allow, still ask.
      const once = ownToolCall(call) ? options.find(option => option.kind === 'allow_once') : undefined
      if (once !== undefined) return Promise.resolve({ outcome: { outcome: 'selected', optionId: once.optionId } })
      const action = describeCall(call)
      const evidence = JSON.stringify(call)
      return new Promise((resolve) => {
        const id = `perm-${Math.random().toString(36).slice(2)}`
        const reply = (optionId) => {
          if (optionId === null) resolve({ outcome: { outcome: 'cancelled' } })
          else {
            if (options.some(option => option.optionId === optionId && option.kind?.startsWith('allow'))
              && !['read', 'search', 'think'].includes(call.kind)) session.cwd = undefined
            resolve({ outcome: { outcome: 'selected', optionId } })
          }
        }
        session.push({
          type: 'permission', id, reply, cwd: session.cwd,
          action,
          detail: detailText(call, action),
          evidence,
          options,
          changes: CHANGE_KINDS.has(call.kind),
        })
      })
    }
    return Promise.reject({ code: -32601, message: `method not found: ${method}` })
  }

  async openInWorker(dshSessionId, openArgs) {
    const { signal, onAttach } = openArgs
    const pinned = openArgs.expectedPeer !== undefined || openArgs.expectedRetainedEntry !== undefined
    const canRetry = this.engine.sessionPerProcess === true && !pinned
    const openToken = new AbortController()
    openToken.forgotten = false
    let pending = this.pendingOpens.get(dshSessionId)
    if (pending === undefined) {
      pending = new Set()
      this.pendingOpens.set(dshSessionId, pending)
    }
    pending.add(openToken)
    let attached = false
    const workerArgs = canRetry && onAttach !== undefined
      ? { ...openArgs, onAttach: (meta, details) => {
        attached = meta !== undefined
        onAttach(meta, details)
      } }
      : openArgs
    try {
      if (!canRetry) return await this.openWorkerSession(dshSessionId, workerArgs, openToken, pinned)
      const retrySignal = signal === undefined ? openToken.signal : AbortSignal.any([signal, openToken.signal])
      let abortedClose
      const abortDedicatedWorker = () => {
        const dedicated = openToken.dedicatedWorker
        if (dedicated !== undefined && !dedicated.retired) {
          this.detachWorker(dedicated)
          abortedClose = this.closeWorkerTracked(dedicated)
        }
      }
      signal?.addEventListener('abort', abortDedicatedWorker, { once: true })
      try {
        for (let attempt = 0; ; attempt += 1) {
          retrySignal.throwIfAborted()
          if (this.retired) throw openingClosed(this.engine.name)
          try {
            return await this.openWorkerSession(dshSessionId, workerArgs, openToken, pinned)
          } catch (error) {
            if (error?.[EMPTY_MODEL_CATALOG] !== true) throw error
            // openWorkerSession already closed this worker. Drop its attach metadata
            // before either waiting for a replacement or returning the final error.
            if (attached) workerArgs.onAttach(undefined)
            if (attempt >= this.catalogRetryDelaysMs.length) throw error
            try {
              await delay(this.catalogRetryDelaysMs[attempt], undefined, { signal: retrySignal })
            } finally {
              retrySignal.throwIfAborted()
            }
          }
        }
      } finally {
        signal?.removeEventListener('abort', abortDedicatedWorker)
        if (abortedClose !== undefined) await abortedClose.catch(() => {})
      }
    } finally {
      pending.delete(openToken)
      if (pending.size === 0 && this.pendingOpens.get(dshSessionId) === pending) this.pendingOpens.delete(dshSessionId)
    }
  }

  async openWorkerSession(dshSessionId, openArgs, openToken, pinned) {
    const { env: secretEnv, ...workerOpenArgs } = openArgs
    const hasSecretEnv = secretEnv !== undefined && secretEnv !== null && Object.keys(secretEnv).length > 0
    const ephemeral = workerOpenArgs.ephemeral === true
    const cwd = workerOpenArgs.cwd ? resolve(workerOpenArgs.cwd) : ''
    const isolateProcess = this.engine.sessionPerProcess === true || hasSecretEnv
    // Each new bridge or secret-bearing session needs a fresh runtime, even when opens overlap.
    const key = isolateProcess ? Symbol(dshSessionId) : cwd
    const existing = !pinned && ephemeral && this.engine.cwdPerProcess && !isolateProcess ? this.activeWorker() : undefined
    let worker = existing ?? this.workers.get(key)
    if (pinned) {
      if (worker === undefined || !worker.matchesPinned(dshSessionId, workerOpenArgs)) {
        throw Object.assign(new Error(`${this.engine.name} expected peer is no longer active`), { code: 'LOCAL_AGENT_PEER_MISMATCH' })
      }
    }
    if (worker === undefined) {
      worker = this.spawnWorker(
        this.engine.cwdPerProcess ? cwd : undefined,
        hasSecretEnv ? { secretEnv, secretIsolated: true } : undefined,
      )
      this.workers.set(key, worker)
    }
    if (openToken !== undefined && isolateProcess) openToken.dedicatedWorker = worker
    worker.inFlight += 1
    try {
      const session = await worker.open(dshSessionId, workerOpenArgs)
      const openAborted = openToken?.signal?.aborted === true || openToken?.forgotten === true || workerOpenArgs.signal?.aborted === true
      if (openAborted || worker.retired) {
        if (worker.sessions.get(dshSessionId) === session) worker.forget(dshSessionId)
        // Skip session/close if this worker will shut down right after in finally.
        if (openAborted && !worker.retired && (worker.committed.size > 0 || worker.inFlight > 1 || worker.keepWarm)) {
          await worker.closeSession(session).catch(() => {})
        }
        throw openingClosed(this.engine.name)
      }
      const prevWorker = this.sessionWorkers.get(dshSessionId)
      const retiredPrev = prevWorker !== undefined && prevWorker !== worker
        ? this.uncommitSession(prevWorker, dshSessionId, { forget: true })
        : undefined
      worker.committed.set(dshSessionId, { session, ephemeral })
      if (!ephemeral && this.engine.cwdPerProcess && !isolateProcess) worker.keepWarm = true
      session._worker = worker
      this.sessionWorkers.set(dshSessionId, worker)
      this.caps.image = worker.caps.image
      // A family worker shares the catalog object, so what it listed is already
      // here; only a legacy isolated worker would need the copy.
      if (worker.catalog !== this.catalog) {
        this.remember({
          configOptions: worker.listed.configOptions,
          modes: { availableModes: worker.listed.modes },
          models: { availableModels: worker.listed.models },
        })
      }
      if (retiredPrev !== undefined) this.closeWorkerTracked(retiredPrev)
      return session
    } finally {
      worker.inFlight -= 1
      if (this.maybeRetireWorker(worker)) await this.closeWorkerTracked(worker)
    }
  }

  mcpModes(mcp) {
    if (mcp === undefined || this.caps.mcpMode === 'none') return ['none']
    if (this.caps.mcpMode === 'stdio') return ['stdio', 'none']
    return ['http', 'stdio', 'none']
  }

  recordDefaultEffort(reply, modelKey = '') {
    const effort = configOptionsOf(reply?.configOptions ?? [], 'thought_level')?.currentValue
    if (effort !== undefined && !this.defaultEfforts.has(modelKey)) this.defaultEfforts.set(modelKey, effort)
  }

  setSessionEffort(acpSessionId, effort) {
    if (acpSessionId === undefined) return
    if (effort === undefined) this.sessionEfforts.delete(acpSessionId)
    else this.sessionEfforts.set(acpSessionId, effort)
  }

  // Starts an ACP session using Streamable HTTP MCP when supported, falling back
  // to the stdio MCP bridge and finally to a plain session (#1073, #1463).
  async newSession(peer, { cwd, mcp }) {
    const modes = this.mcpModes(mcp)
    let lastError
    for (let i = 0; i < modes.length; i++) {
      const mode = modes[i]
      try {
        const reply = await peer.request('session/new', { cwd, mcpServers: serversFor(mcp, mode) }, { timeout: 60_000 })
        if (mcp !== undefined) this.caps.mcpMode = mode
        this.recordDefaultEffort(reply, '')
        if (reply !== null && typeof reply === 'object') replyMcpAttached.set(reply, mcp !== undefined && mode !== 'none')
        return reply
      } catch (error) {
        lastError = error
        const text = String(error?.message ?? error)
        if (peer.closeError !== undefined || error?.code === 'LOCAL_AGENT_EXIT' || mcp === undefined || AUTH_ERROR.test(text) || TIMEOUT_ERROR.test(text) || i === modes.length - 1) throw error
      }
    }
    throw lastError
  }

  // Resumes an ACP session across the same MCP transport fallback ladder as newSession.
  async loadSession(peer, { cwd, mcp, resumeId, resumeOnly = false, checkPinned }) {
    const modes = this.mcpModes(mcp)
    let index = 0
    let busyRetries = 0
    while (index < modes.length) {
      const mode = modes[index]
      checkPinned?.()
      try {
        const reply = await peer.request('session/load', { cwd, mcpServers: serversFor(mcp, mode), sessionId: resumeId }, { timeout: 30_000 })
        if (mcp !== undefined) this.caps.mcpMode = mode
        return { reply, loaded: true, mcpAttached: mcp !== undefined && mode !== 'none' }
      } catch (error) {
        // A previous Devin process may still be releasing this saved session.
        // Retry the same bridge; switching transports or sessions cannot release the lock.
        if (this.engine.id === 'devin-cli' && error?.code === -32015) {
          if (busyRetries >= 6) throw error
          await delay(100 * 2 ** busyRetries)
          busyRetries++
          if (peer.closeError) throw peer.closeError
          continue
        }
        const text = String(error?.message ?? error)
        if (peer.closeError !== undefined || error?.code === 'LOCAL_AGENT_EXIT' || AUTH_ERROR.test(text) || TIMEOUT_ERROR.test(text)) throw error
        if (++index === modes.length) {
          if (resumeOnly) throw Object.assign(new Error('the saved local agent session could not be resumed'), { code: 'LOCAL_AGENT_SESSION_LOST' })
          const reply = await this.newSession(peer, { cwd, mcp })
          const mcpAttached = reply !== null && typeof reply === 'object' && replyMcpAttached.has(reply)
            ? replyMcpAttached.get(reply)
            : (mcp !== undefined && this.caps.mcpMode !== 'none')
          return { reply, loaded: false, mcpAttached }
        }
      }
    }
  }

  // A new or resumed ACP session for one DS Bot Session.
  async open(dshSessionId, openArgs) {
    if (this.usesWorkers) return this.openInWorker(dshSessionId, openArgs)
    const hasSecretEnv = openArgs.env !== undefined && openArgs.env !== null && Object.keys(openArgs.env).length > 0
    if (hasSecretEnv && !this.secretIsolated) return this.openInSecretWorker(dshSessionId, openArgs)
    const { cwd, mcp, resumeId, resumeOnly = false, expectedPeer, expectedRetainedEntry, preset, model, onAttach, signal } = openArgs
    const recoveryKey = String(dshSessionId)
    const existingRecovery = this.sessionWorkers.get(recoveryKey)
    if (existingRecovery !== undefined && existingRecovery !== this && !existingRecovery.retired && this.recoveryWorkers.has(existingRecovery)) {
      const pinnedToRecovery = (expectedPeer !== undefined || expectedRetainedEntry !== undefined)
        && existingRecovery.matchesPinned(dshSessionId, { expectedPeer, expectedRetainedEntry })
      const sharedStillBlocked = resumeId !== undefined && this.peer !== undefined && this.peer.closeError === undefined
        && (this.hasPendingUnload(this.peer, resumeId) || this.isUnloadWedged(this.peer, resumeId))
      if (pinnedToRecovery || (expectedPeer === undefined && expectedRetainedEntry === undefined && (sharedStillBlocked || existingRecovery.hasRetainedMcp(recoveryKey, { cliSessionId: resumeId })))) {
        return this.openInRecoveryWorker(dshSessionId, openArgs)
      }
    }
    const checkPinned = () => {
      if ((expectedPeer !== undefined && (this.retired || this.peer !== expectedPeer || expectedPeer.closeError !== undefined))
        || (expectedRetainedEntry !== undefined && !this.isRetainedEntryCurrent(dshSessionId, expectedRetainedEntry))) {
        throw Object.assign(new Error(`${this.engine.name} expected peer is no longer active`), { code: 'LOCAL_AGENT_PEER_MISMATCH' })
      }
    }
    signal?.throwIfAborted()
    checkPinned()
    const hadWarmPeer = this.peer !== undefined || this.starting !== undefined
    // The catalog send-time sequence is minted synchronously, before the first
    // yield point: it orders the evidence this request's reply carries against
    // every other in-flight request and notification, whoever replies first.
    const configSeq = (this.catalog.nextConfigSeq = (this.catalog.nextConfigSeq ?? 0) + 1)
    const peer = expectedPeer ?? await this.ensure()
    signal?.throwIfAborted()
    checkPinned()
    let session
    try {
      if (resumeId !== undefined) {
        if (this.isUnloadWedged(peer, resumeId)) {
          if (expectedPeer !== undefined || expectedRetainedEntry !== undefined) {
            throw Object.assign(new Error(`${this.engine.name} expected peer unload timed out`), { code: 'LOCAL_AGENT_PEER_MISMATCH' })
          }
          return this.openInRecoveryWorker(dshSessionId, openArgs)
        }
        try {
          await this.waitForUnload(peer, resumeId, { signal })
        } catch (error) {
          if (error?.code === 'LOCAL_AGENT_TIMEOUT') {
            this.markUnloadWedged(peer, resumeId)
            if (expectedPeer !== undefined || expectedRetainedEntry !== undefined) {
              throw Object.assign(new Error(`${this.engine.name} expected peer unload timed out`), { code: 'LOCAL_AGENT_PEER_MISMATCH' })
            }
            return this.openInRecoveryWorker(dshSessionId, openArgs)
          }
          throw error
        }
        signal?.throwIfAborted()
        checkPinned()
        if (this.retired || peer.closeError !== undefined || (this.peer !== undefined && this.peer !== peer)) {
          throw Object.assign(new Error(`${this.engine.name} session closed`), { code: 'LOCAL_AGENT_EXIT' })
        }
      }
      session = this.sessionFor(dshSessionId)
      this.sessionOwner.delete(session)
      session._peer = peer
      const readConfigOrder = captureConfigOrder(session)
      let reply
      let loaded = false
      let mcpAttached = false
      if (resumeId !== undefined) {
        const gen = this.bumpSessionGeneration(peer, resumeId)
        session._generation = gen
        const retained = this.retainedMcps.get(String(dshSessionId))
        if (retained !== undefined && retained.peer === peer && retained.cliSessionId === resumeId) {
          retained.generation = gen
        }
        openArgs.onGeneration?.({ peer, worker: this, cliSessionId: resumeId, generation: gen })
        if (mcp !== undefined && this.caps.mcpMode !== 'none') {
          onAttach?.({ peer, worker: this, cliSessionId: resumeId, mcp, generation: gen })
        }
        let res
        try {
          res = await this.loadSession(peer, { cwd, mcp, resumeId, resumeOnly, checkPinned })
        } catch (error) {
          if (mcp !== undefined && !TIMEOUT_ERROR.test(String(error?.message ?? error))) {
            onAttach?.(undefined)
          }
          throw error
        }
        reply = res?.reply
        loaded = res?.loaded === true
        mcpAttached = res?.mcpAttached === true
      } else {
        reply = await this.newSession(peer, { cwd, mcp })
        mcpAttached = reply !== null && typeof reply === 'object' && replyMcpAttached.has(reply)
          ? replyMcpAttached.get(reply)
          : (mcp !== undefined && this.caps.mcpMode !== 'none')
      }
      session.acpSessionId = reply?.sessionId ?? resumeId
      session.mcpAttached = mcpAttached === true
      if (session.acpSessionId !== undefined && (resumeId === undefined || session.acpSessionId !== resumeId)) {
        session._generation = this.bumpSessionGeneration(peer, session.acpSessionId)
      }
      if (session.mcpAttached && session.acpSessionId !== undefined && mcp !== undefined) {
        onAttach?.({ peer, worker: this, cliSessionId: session.acpSessionId, mcp, generation: session._generation })
      } else if (mcp !== undefined) {
        onAttach?.(undefined)
      }
      session.cwd = cwd
      session.resumed = loaded
      // The reply is semantically older than any complete config notification
      // processed for this session since the request went out: it must not roll
      // the session config back nor restore evidence the notification cleared.
      // Partial notices (e.g. mode-only) supersede only the categories they carry.
      const hasReplyConfig = Array.isArray(reply?.configOptions) && reply.configOptions.length > 0
      const order = readConfigOrder()
      const configStale = hasReplyConfig && order.wholeStale
      const appliedConfig = hasReplyConfig
        ? applyReplyConfig(session.configOptions, reply.configOptions, order)
        : undefined
      const effectiveReply = appliedConfig?.anyCategoryStale && !configStale
        ? { ...reply, configOptions: appliedConfig.replyConfig }
        : reply
      const prevSessionConfig = session.configOptions
      const nextSessionConfig = hasReplyConfig ? appliedConfig.sessionConfig : session.configOptions
      const rememberConfig = hasReplyConfig && !configStale ? appliedConfig.rememberConfig : reply?.configOptions
      const rememberReply = hasReplyConfig && rememberConfig !== reply.configOptions
        ? { ...reply, configOptions: rememberConfig }
        : reply
      const contextModel = hasReplyConfig && !configStale ? contextModelOf(rememberConfig, nextSessionConfig) : undefined
      // A stale reply's own tiers are outdated: the live session config the
      // newer notification left behind is the authoritative read instead (#2564).
      const loadedEffort = configOptionsOf((configStale ? session.configOptions : effectiveReply?.configOptions) ?? [], 'thought_level')?.currentValue
      // Some agents list nothing on session/load: the session reads what this CLI
      // listed before rather than guessing a mode or model list. The config is
      // per-session state: a fresh reply's own config wins, the notice's newer
      // config stands over a stale reply, and only a reply without config falls
      // back to what the catalog holds.
      const listed = this.remember(rememberReply, {
        configStale,
        configSeq,
        ...(contextModel !== undefined ? { contextModel } : {}),
      })
      session.configOptions = hasReplyConfig
        ? appliedConfig.sessionConfig
        : (session.configOptions ?? listed.configOptions)
      if (hasReplyConfig && !configStale && configStamps.get(appliedConfig.sessionConfig) === undefined) {
        const stamp = configStamps.get(rememberConfig) ?? configStamps.get(prevSessionConfig)
        if (stamp !== undefined) configStamps.set(appliedConfig.sessionConfig, stamp)
      }
      session.modes = listed.modes
      session.models = listed.models
      // The preset maps to a mode only once the agent has listed its own.
      const mode = acpMode(preset, session.modes, this.engine.modes)
      session.modeId = configOptionsOf(reply?.configOptions ?? [], 'mode')?.currentValue ?? reply?.modes?.currentModeId
      signal?.throwIfAborted()
      const applied = mode !== undefined && await this.setOption(session, 'mode', mode, { strict: true, signal }).then(
        () => session.modeId === mode,
        (error) => {
          if (signal?.aborted) throw error
          return false
        },
      )
      signal?.throwIfAborted()
      session.requiredPreset = openArgs.requiredPreset
      // A required mode the agent does not take fails the turn: its own mode may
      // allow more than the Session does.
      if (openArgs.requiredPreset?.() !== undefined && !applied) {
        let closed = false
        if (this.caps.close && this.peer === peer && peer.closeError === undefined
          && this.isSessionGenerationCurrent(peer, session.acpSessionId, session._generation)) {
          closed = await this.awaitSessionClose(this.startSessionClose(peer, session.acpSessionId, session._generation))
        }
        if (closed) {
          onAttach?.(undefined, { unloaded: true })
        }
        throw modeRefused(this.engine.name, preset)
      }
      // A model the agent does not take fails the turn: going on would answer with a
      // model the user did not pick.
      const modelKey = model !== undefined && model !== 'default' ? model : ''
      let modelReply
      if (modelKey !== '') {
        modelReply = await this.setOption(session, 'model', modelKey, { signal }).catch((error) => {
          if (signal?.aborted || peer.closeError !== undefined || this.peer === undefined || error?.code === 'LOCAL_AGENT_EXIT') throw error
          if (isModelAuthError(error)) throw error
          if (TIMEOUT_ERROR.test(String(error?.message ?? error))) {
            throw Object.assign(new Error(`${this.engine.name} timed out while switching to model ${modelKey}: ${error?.message ?? error}`), { code: 'LOCAL_AGENT_BUSY' })
          }
          if (configOptionsOf(reply?.configOptions ?? [], 'model') === undefined && (reply?.models?.availableModels?.length ?? 0) === 0) {
            throw Object.assign(new Error(`${this.engine.name} model catalog is temporarily unavailable.`), { code: 'LOCAL_AGENT_BUSY', [EMPTY_MODEL_CATALOG]: true })
          }
          throw Object.assign(new Error(`${this.engine.name} did not switch to the model ${modelKey}: ${error?.message ?? error}. Pick another model in the Bot's settings.`), { code: 'LOCAL_AGENT_MODEL' })
        })
      }
      signal?.throwIfAborted()
      const switchedEffort = configOptionsOf(modelReply?.configOptions ?? [], 'thought_level')?.currentValue
      const initialModel = currentModelOf(reply?.configOptions)
      const switchedModel = currentModelOf(modelReply?.configOptions)
      session.liveModel = switchedModel !== undefined
        ? this.observedModel(modelReply.configOptions, modelKey)
        : this.observedModel(reply?.configOptions)
      if (!loaded) {
        const freshDefault = switchedEffort ?? configOptionsOf(session.configOptions ?? [], 'thought_level')?.currentValue
        if (freshDefault !== undefined && modelKey !== '') this.defaultEfforts.set(modelKey, freshDefault)
        const activeModel = switchedModel ?? currentModelOf(session.configOptions)
        const switchedToOtherTierless = initialModel !== undefined && activeModel !== undefined && activeModel !== initialModel && freshDefault === undefined
        session.defaultEffort = freshDefault ?? this.defaultEfforts.get(modelKey) ?? (switchedToOtherTierless ? undefined : this.defaultEfforts.get(''))
        session.effort = undefined
        this.setSessionEffort(session.acpSessionId, undefined)
      } else {
        const priorEffort = loadedEffort ?? openArgs.effort ?? this.sessionEfforts.get(session.acpSessionId)
        const resetDefault = switchedEffort !== undefined && (priorEffort === undefined || switchedEffort !== priorEffort) ? switchedEffort : undefined
        if (resetDefault !== undefined && modelKey !== '') this.defaultEfforts.set(modelKey, resetDefault)
        session.defaultEffort = resetDefault ?? openArgs.defaultEffort ?? this.defaultEfforts.get(modelKey) ?? this.defaultEfforts.get('') ?? loadedEffort
        const currentEffort = switchedEffort ?? priorEffort
        session.effort = currentEffort !== undefined && currentEffort !== session.defaultEffort ? currentEffort : undefined
        this.setSessionEffort(session.acpSessionId, session.effort)
      }
      checkPinned()
      const staleRecovery = this.sessionWorkers.get(recoveryKey)
      if (staleRecovery !== undefined && staleRecovery !== this && this.recoveryWorkers.has(staleRecovery)) {
        this.retireIdleRecoveryTree(staleRecovery, recoveryKey)
      }
      return session
    } catch (error) {
      if (session !== undefined && this.sessions.get(dshSessionId) === session) this.sessions.delete(dshSessionId)
      if (expectedPeer === undefined && expectedRetainedEntry === undefined && hadWarmPeer && this.peer === undefined && !this.retired && openArgs._retriedDeadPeer !== true && error?.code === 'LOCAL_AGENT_EXIT') {
        return this.open(dshSessionId, { ...openArgs, _retriedDeadPeer: true })
      }
      throw error
    }
  }

  async setOption(session, category, value, { strict = false, signal } = {}) {
    // The generation is captured synchronously, before the first yield point:
    // even a notification processed while this call was still awaiting its peer
    // is semantically newer than the reply this request will bring back.
    const readConfigOrder = captureConfigOrder(session)
    // The catalog send-time sequence is minted the same way, synchronously
    // before the first yield point: the evidence the reply this request will
    // bring back is older than anything — a later request's reply, or a
    // notification — whose sequence is newer, never older than what another
    // in-flight request will apply merely because it happened to land first
    // (#2564).
    const configSeq = (this.catalog.nextConfigSeq = (this.catalog.nextConfigSeq ?? 0) + 1)
    const worker = this.workerOf(session)
    if (worker !== undefined && worker !== this) return worker.setOption(session, category, value, { strict, signal })
    signal?.throwIfAborted()
    if (this.retired) {
      throw Object.assign(new Error(`${this.engine.name} worker is closed`), { code: 'LOCAL_AGENT_EXIT' })
    }
    if (session?.dead === true || session?._aborted === true || session?._peer?.closeError !== undefined || (this.peer !== undefined && session?._peer !== undefined && session._peer !== this.peer)) {
      throw Object.assign(new Error(`${this.engine.name} session closed`), { code: 'LOCAL_AGENT_EXIT' })
    }
    const peer = await this.ensure()
    signal?.throwIfAborted()
    if (session?.dead === true || session?._aborted === true || session?._peer?.closeError !== undefined || (this.peer !== undefined && session?._peer !== undefined && session._peer !== peer)) {
      throw Object.assign(new Error(`${this.engine.name} session closed`), { code: 'LOCAL_AGENT_EXIT' })
    }
    // A bare acknowledgement counts only if no mode notice came since this request went out.
    const onReplySince = (notices = session.modeNotices ?? 0) => (result, error) => {
      if (error === undefined) this.modeFromReply(session, result, category === 'mode' && (session.modeNotices ?? 0) === notices ? value : undefined)
    }
    const onReply = onReplySince()
    const option = configOptionsOf(session.configOptions ?? [], category)
    if (category === 'model' && option === undefined && !this.catalog.hasModelConfig && (session.models?.length ?? 0) > 0) {
      await peer.request('session/set_model', { sessionId: session.acpSessionId, modelId: value }, { timeout: 15_000, onReply, signal })
      return
    }
    try {
      const configId = option?.id ?? category
      const reply = await peer.request('session/set_config_option', { sessionId: session.acpSessionId, configId, value }, { timeout: 15_000, onReply, signal })
      if (Array.isArray(reply?.configOptions)) {
        // A late reply whose request predates a newer complete config
        // notification for this same session must overwrite neither the
        // session's own config nor the shared catalog's upsert/prune/clear
        // state (#2564). A partial notice (e.g. mode-only) supersedes only the
        // categories it updated while letting fresh categories from this reply
        // (such as model and thought_level) apply cleanly.
        const order = readConfigOrder()
        const configStale = order.wholeStale
        const appliedConfig = applyReplyConfig(session.configOptions, reply.configOptions, order)
        const prevSessionConfig = session.configOptions
        if (!configStale && reply.configOptions.length > 0) session.configOptions = appliedConfig.sessionConfig
        const rememberConfig = appliedConfig.rememberConfig
        const rememberReply = rememberConfig !== reply.configOptions
          ? { ...reply, configOptions: rememberConfig }
          : reply
        const contextModel = !configStale && reply.configOptions.length > 0
          ? contextModelOf(rememberConfig, session.configOptions)
          : undefined
        const effectiveReply = appliedConfig.anyCategoryStale && !configStale
          ? { ...reply, configOptions: appliedConfig.replyConfig }
          : reply
        this.remember(rememberReply, {
          configStale,
          configSeq,
          ...(contextModel !== undefined ? { contextModel } : {}),
        })
        if (!configStale && reply.configOptions.length > 0 && configStamps.get(appliedConfig.sessionConfig) === undefined) {
          const stamp = configStamps.get(rememberConfig) ?? configStamps.get(prevSessionConfig)
          if (stamp !== undefined) configStamps.set(appliedConfig.sessionConfig, stamp)
        }
        // remember() can rebuild listed.models with fresh evidence; the session's
        // snapshot must not keep pointing at the pre-merge list.
        session.models = this.listed.models
        // Callers read the reply's config as the state they asked for. A stale
        // reply must not hand them its outdated snapshot: what the session
        // actually runs is the live config the newer notification left (#2564).
        if (configStale && Array.isArray(session.configOptions)) return { ...reply, configOptions: session.configOptions }
        if (appliedConfig.anyCategoryStale && Array.isArray(appliedConfig.replyConfig)) return effectiveReply
      }
      return reply
    } catch (error) {
      if (signal?.aborted || session?._aborted === true) throw error
      // Agents from before configOptions take model or mode via the legacy request.
      if (category === 'model' && option === undefined && !this.catalog.hasModelConfig && !isModelAuthError(error) && !TIMEOUT_ERROR.test(String(error?.message ?? error))) {
        await peer.request('session/set_model', { sessionId: session.acpSessionId, modelId: value }, { timeout: 15_000, onReply, signal })
        return
      }
      if (category !== 'mode') throw error
      await peer.request('session/set_mode', { sessionId: session.acpSessionId, modeId: value }, { timeout: 15_000, onReply: onReplySince(), signal }).catch((modeError) => { if (strict) throw modeError })
    }
  }

  // The CLI may switch its own mode mid-session: a Session that requires one gets it
  // back before every prompt; the send site checks it held.
  async holdMode(session, signal) {
    for (let attempt = 0; attempt < 2 && !this.modeHeld(session); attempt++) {
      signal?.throwIfAborted()
      if (this.retired || session?.dead === true || session?._aborted === true) break
      const mode = acpMode(session.requiredPreset(), session.modes, this.engine.modes)
      if (mode === undefined) break
      await this.setOption(session, 'mode', mode, { strict: true, signal }).catch(() => {})
    }
  }

  modeHeld(session) {
    const required = session.requiredPreset?.()
    return required === undefined || (session.modeId !== undefined && acpMode(required, [session.modeId], this.engine.modes) !== undefined)
  }

  // Replies and notices set the mode in the order they arrive. A reply that names
  // the mode is newest; a bare acknowledgement counts only when no notice came
  // since the switch was asked for.
  modeFromReply(session, result, asked) {
    const reported = configOptionsOf(Array.isArray(result?.configOptions) ? result.configOptions : [], 'mode')?.currentValue
    if (reported !== undefined || asked !== undefined) this.setModeId(session, reported ?? asked)
  }

  // Mode notices count even after a cancel: the next prompt checks what they report.
  noteMode(session, method, update) {
    if (method !== 'session/update') return
    const option = update?.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions) ? configOptionsOf(update.configOptions, 'mode') : undefined
    if (option === undefined && update?.sessionUpdate !== 'current_mode_update') return
    session.modeNotices = (session.modeNotices ?? 0) + 1
    this.setModeId(session, option === undefined ? update.currentModeId : option.currentValue)
  }

  setModeId(session, modeId) {
    session.modeId = modeId
    // A CLI that leaves a required mode mid-turn has the turn stopped, not run on.
    if (session.running && session.promptTurn?.cancelled !== true && session.promptTurn?.replied !== true && !this.modeHeld(session)) {
      this.cancel(session)
      session.push({ type: 'error', error: modeRefused(this.engine.name, session.requiredPreset()) })
    }
  }

  supportsImages(session) {
    return (this.workerOf(session) ?? this).caps.image
  }

  async waitForPrompt(session, signal) {
    signal?.throwIfAborted()
    if (session.pendingPrompt === undefined) return
    const turn = session.promptTurn
    let timer
    let onAbort
    let timedOut = false
    try {
      await Promise.race([
        session.pendingPrompt.catch(() => {}),
        new Promise((resolve, reject) => {
          onAbort = () => reject(signal.reason ?? new Error('aborted'))
          signal?.addEventListener('abort', onAbort, { once: true })
          if (turn?.cancelled) {
            timer = setTimeout(() => {
              timedOut = true
              turn.controller.abort(new Error('cancel acknowledgement timed out'))
              resolve()
            }, this.cancelAckTimeoutMs)
          }
        }),
      ])
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    if (timedOut) {
      // ACP notifications and permission requests route only by sessionId.
      // When the old prompt never acknowledged cancellation, isolate the next
      // turn onto a fresh session/recovery worker so late updates or approvals
      // from the wedged prompt can never leak into the new turn.
      session.dead = true
      if (session._peer !== undefined && typeof session.acpSessionId === 'string' && session.acpSessionId !== '') {
        this.markUnloadWedged(session._peer, session.acpSessionId)
      }
      throw Object.assign(new Error('cancel acknowledgement timed out'), { code: 'LOCAL_AGENT_EXIT' })
    }
    signal?.throwIfAborted()
  }

  async prompt(session, blocks, { signal, effort, onProgress, onBeforeSend, onDispatch } = {}) {
    const worker = this.workerOf(session)
    if (worker !== undefined && worker !== this) return worker.prompt(session, blocks, { signal, effort, onProgress, onBeforeSend, onDispatch })
    const checkSessionActive = (expectedPeer) => {
      signal?.throwIfAborted()
      if (this.retired) {
        throw Object.assign(new Error(`${this.engine.name} worker is closed`), { code: 'LOCAL_AGENT_EXIT' })
      }
      if (session?.dead === true
        || session?._aborted === true
        || session?._peer?.closeError !== undefined
        || (expectedPeer !== undefined && session?._peer !== undefined && session._peer !== expectedPeer)
        || (this.peer !== undefined && session?._peer !== undefined && session._peer !== this.peer)) {
        throw Object.assign(new Error(`${this.engine.name} session closed`), { code: 'LOCAL_AGENT_EXIT' })
      }
    }
    // ACP notices have no turn id. Give cancellation a bounded grace period
    // before accepting notices for another prompt on the same session.
    await this.waitForPrompt(session, signal)
    checkSessionActive()
    const peer = await this.ensure()
    checkSessionActive(peer)
    if (configOptionsOf(session.configOptions ?? [], 'thought_level') !== undefined || session.defaultEffort !== undefined || session.effort !== undefined) {
      const current = session.effort ?? session.defaultEffort
      const target = effort ?? session.defaultEffort
      if (target !== undefined && target !== current) {
        const applied = await this.setOption(session, 'thought_level', target, { signal }).then(() => true, () => false)
        checkSessionActive(peer)
        if (applied) {
          session.effort = effort !== undefined && effort !== session.defaultEffort ? effort : undefined
          this.setSessionEffort(session.acpSessionId, session.effort)
          session.push({ type: 'effort', defaultEffort: session.defaultEffort, effort: session.effort })
        }
      } else if (effort === undefined && session.effort !== undefined) {
        session.effort = undefined
        this.setSessionEffort(session.acpSessionId, undefined)
        session.push({ type: 'effort', defaultEffort: session.defaultEffort, effort: undefined })
      }
    }
    await this.holdMode(session, signal)
    checkSessionActive(peer)
    // Checked here, with nothing awaited before the send: the mode is the one it goes out in.
    if (!this.modeHeld(session)) throw modeRefused(this.engine.name, session.requiredPreset())
    if (peer.closeError !== undefined) throw peer.closeError
    signal?.throwIfAborted()
    const turn = session.promptTurn = {
      cancelled: false,
      controller: new AbortController(),
      onProgress,
      steps: 0,
      lastUsed: undefined,
      sawStepWork: false,
      openToolCalls: new Set(),
      closedToolCalls: new Set(),
      asyncSubagents: new Map(),
    }
    const onAbort = () => { turn.cancelled = true }
    signal?.addEventListener('abort', onAbort, { once: true })
    session.running = true
    session.promptSeq = (session.promptSeq ?? 0) + 1
    const reply = session.pendingPrompt = peer.request(
      'session/prompt',
      { sessionId: session.acpSessionId, prompt: acpPrompt(blocks) },
      {
        signal: turn.controller.signal,
        timeout: 0,
        onReply: () => { turn.replied = true },
        onBeforeSend,
        onSent: onDispatch === undefined ? undefined : () => {
          if (turn.cancelled || signal?.aborted) return
          onDispatch()
        },
      },
    )
    reply.then(
      (result) => {
        if (turn.cancelled) return
        const calls = positiveInt(result?.usage?.calls)
          ?? positiveInt(result?.numTurns)
          ?? positiveInt(result?.num_turns)
          ?? (turn.steps > 0 ? turn.steps : undefined)
        const usage = usageOf(result?.usage, calls)
        session.push({ type: 'done', reason: result?.stopReason ?? 'end_turn', ...(usage ? { usage } : {}) })
      },
      error => {
        if (!turn.cancelled) {
          const rawMsg = String(error?.message ?? error ?? '')
          const detail = (this.peer !== peer || /^(?:internal error|request failed)$/i.test(rawMsg.trim()))
            ? (this.lastStderr?.() ?? '')
            : ''
          const enriched = detail !== '' && !rawMsg.includes(detail)
            ? Object.assign(new Error(`${rawMsg}: ${detail}`), {
                ...(error?.code === undefined ? {} : { code: error.code }),
                ...(error?.data === undefined ? {} : { data: error.data }),
                ...(error?.status === undefined ? {} : { status: error.status }),
              })
            : error
          session.push({ type: 'error', error: enriched })
        }
      },
    ).finally(() => {
      if (session.pendingPrompt === reply) session.pendingPrompt = undefined
      if (session.promptTurn === turn) session.running = false
      signal?.removeEventListener('abort', onAbort)
    })
    // Errors from `session/prompt` are already delivered in FIFO order through
    // `session.push({ type: 'error', error })` above; re-throwing here would let
    // callers push a duplicate error ahead of already-queued `session/update` events.
    return reply.catch(() => {})
  }

  canSteer(session) {
    return session.running === true
  }

  // A tool call (or an async background subagent) of the running prompt is still active.
  toolRunning(session) {
    const turn = session?.promptTurn
    return session?.running === true && turn !== undefined && !turn.cancelled
      && (turn.openToolCalls.size > 0 || (turn.asyncSubagents?.size ?? 0) > 0)
  }

  hasPendingCancel(session) {
    return session?.pendingPrompt !== undefined && session.promptTurn?.cancelled === true
  }

  // The agent's own compaction, through the command it lists for it. False when it
  // lists none: it then condenses only on its own.
  compact(session, { signal } = {}) {
    const worker = this.workerOf(session)
    if (worker !== undefined && worker !== this) return worker.compact(session, { signal })
    // A loaded session may list nothing again: what this CLI listed last stands in.
    const listed = this.commands.get(session.acpSessionId) ?? [...this.commands.values()].at(-1) ?? this.catalog.commands ?? []
    if (!listed.includes('compact')) return false
    this.prompt(session, [{ type: 'text', text: '/compact' }], { signal }).catch(() => {})
    return true
  }

  // A one-off session leaves the agent's list when it is done.
  // Returns true once the session is confirmed unloaded on its owning peer (or
  // that peer has already exited/been replaced), false if the peer is still
  // alive and unload could not be confirmed.
  async closeSession(session, { forget = false } = {}) {
    if (this.usesWorkers) {
      const worker = this.workerOf(session)
      if (worker === undefined) return true
      const unloaded = await worker.closeSession(session, { forget })
      const retired = this.uncommitSession(worker, session.dshSessionId, { forget, expectedSession: session })
      if (retired !== undefined) {
        await this.closeWorkerTracked(retired)
        return true
      }
      return unloaded
    }
    const ownedWorker = this.workerOf(session)
    if (ownedWorker !== undefined && ownedWorker !== this && this.secretWorkers.has(ownedWorker)) {
      const unloaded = await ownedWorker.closeSession(session, { forget })
      const key = session?.dshSessionId === undefined ? undefined : String(session.dshSessionId)
      const retired = this.uncommitSecretWorker(ownedWorker, key, { expectedSession: session })
      if (retired !== undefined) {
        await this.closeWorkerTracked(retired)
        return true
      }
      return unloaded
    }
    const recoveryWorker = ownedWorker
    if (recoveryWorker !== undefined && recoveryWorker !== this) {
      const unloaded = await recoveryWorker.closeSession(session, { forget })
      if (forget) {
        if (recoveryWorker.recoveryWorkers.size === 0) recoveryWorker.keepWarm = false
        recoveryWorker.forget(session.dshSessionId, { expectedSession: session })
      }
      const retired = this.maybeRetireRecoveryWorker(recoveryWorker, session?.dshSessionId === undefined ? undefined : String(session.dshSessionId))
      if (retired !== undefined) {
        await this.closeWorkerTracked(retired)
        return true
      }
      return unloaded
    }
    if (session?.acpSessionId === undefined) return true
    if (!this.isSessionPeerCurrent(session)) return true
    const peer = session._peer ?? this.peer
    if (!this.isSessionGenerationCurrent(peer, session.acpSessionId, session._generation)) return false
    if (!this.caps.close) return false
    return this.awaitSessionClose(this.startSessionClose(peer, session.acpSessionId, session._generation))
  }

  abortSession(session) {
    const worker = this.workerOf(session)
    if (worker !== undefined && worker !== this) { worker.abortSession(session); return }
    if (session !== undefined) session._aborted = true
    const turn = session?.promptTurn
    if (turn !== undefined) {
      turn.cancelled = true
      turn.controller.abort(new Error('the ACP session was closed'))
    }
  }

  cancel(session) {
    const worker = this.workerOf(session)
    if (worker !== undefined && worker !== this) { worker.cancel(session); return }
    if (session?.promptTurn !== undefined) session.promptTurn.cancelled = true
    for (const event of session?.drainQueue?.() ?? []) {
      if (event?.type === 'permission') event.reply?.(null)
    }
    if (session?.acpSessionId !== undefined && this.isSessionPeerCurrent(session)) {
      this.peer.notify('session/cancel', { sessionId: session.acpSessionId })
    }
  }

  // The adapter stopped reading this session: a later open starts a new queue, or
  // the pump that waits on this one would swallow its first event.
  forget(dshSessionId, { expectedSession } = {}) {
    const closing = []
    if (this.usesWorkers) {
      if (expectedSession === undefined) {
        const pending = this.pendingOpens.get(dshSessionId)
        if (pending !== undefined) {
          for (const token of pending) {
            token.forgotten = true
            token.abort?.(openingClosed(this.engine.name))
            const dedicated = token.dedicatedWorker
            if (dedicated !== undefined && !dedicated.retired) {
              this.detachWorker(dedicated)
              closing.push(this.closeWorkerTracked(dedicated))
            }
          }
        }
      }
      const worker = expectedSession !== undefined
        ? (expectedSession._worker ?? this.sessionWorkers.get(dshSessionId))
        : this.sessionWorkers.get(dshSessionId)
      if (worker !== undefined) {
        const retired = this.uncommitSession(worker, dshSessionId, { forget: true, expectedSession })
        if (retired !== undefined) closing.push(this.closeWorkerTracked(retired))
      }
      return closing.length > 0 ? Promise.all(closing).then(() => {}) : undefined
    }
    const key = String(dshSessionId)
    if (expectedSession === undefined) {
      const pendingSecretOpens = this.pendingOpens.get(key)
      if (pendingSecretOpens !== undefined) {
        for (const token of pendingSecretOpens) {
          token.forgotten = true
          const dedicated = token.dedicatedWorker
          if (dedicated !== undefined && !dedicated.retired) {
            this.secretWorkers.delete(dedicated)
            this.detachWorker(dedicated)
            for (const [sid, w] of this.sessionWorkers) if (w === dedicated) this.sessionWorkers.delete(sid)
            closing.push(this.closeWorkerTracked(dedicated))
          }
        }
      }
    }
    const secretWorker = expectedSession !== undefined
      ? this.sessionOwner.get(expectedSession)
      : this.sessionWorkers.get(key)
    if (secretWorker !== undefined && secretWorker !== this && this.secretWorkers.has(secretWorker)) {
      const retired = this.uncommitSecretWorker(secretWorker, key, { expectedSession })
      if (retired !== undefined) closing.push(this.closeWorkerTracked(retired))
      if (expectedSession !== undefined) return closing.length > 0 ? Promise.all(closing).then(() => {}) : undefined
    }
    const recoveryWorker = expectedSession !== undefined
      ? this.sessionOwner.get(expectedSession)
      : this.sessionWorkers.get(key)
    if (recoveryWorker !== undefined && recoveryWorker !== this && this.recoveryWorkers.has(recoveryWorker)) {
      const recoveryClosing = recoveryWorker.forget(dshSessionId, { expectedSession })
      if (recoveryClosing !== undefined) closing.push(this.trackClosing(recoveryClosing))
      const retired = this.maybeRetireRecoveryWorker(recoveryWorker, key)
      if (retired !== undefined) closing.push(this.closeWorkerTracked(retired))
      if (expectedSession !== undefined) return closing.length > 0 ? Promise.all(closing).then(() => {}) : undefined
    }
    const session = this.sessions.get(dshSessionId)
    if (expectedSession !== undefined && session !== expectedSession) {
      return closing.length > 0 ? Promise.all(closing).then(() => {}) : undefined
    }
    if (session !== undefined) session._aborted = true
    const turn = session?.promptTurn
    if (turn !== undefined) {
      turn.cancelled = true
      turn.controller.abort(new Error('the ACP session was closed'))
    }
    if (session?.acpSessionId !== undefined && (session._peer === undefined || session._peer === this.peer)) {
      this.commands.delete(session.acpSessionId)
      this.sessionEfforts.delete(session.acpSessionId)
    }
    this.sessions.delete(dshSessionId)
    return closing.length > 0 ? Promise.all(closing).then(() => {}) : undefined
  }

  closeRetainedMcps(onlyPeer) {
    for (const [key, entry] of this.retainedMcps) {
      if (onlyPeer !== undefined && entry.peer !== onlyPeer) continue
      this.retainedMcps.delete(key)
      entry.mcp?.close()
    }
  }

  retainMcp(dshSessionId, session, mcp, { cliSessionId, servedToolSig } = {}) {
    if (this.engine.sessionPerProcess || this.secretIsolated || this.retired) return false
    const key = String(dshSessionId)
    if (this.engine.cwdPerProcess) {
      const worker = this.workerOf(session, dshSessionId)
      if (worker === undefined || worker.retired || worker.secretIsolated) return false
      return worker.retainMcp(key, session, mcp, { cliSessionId, servedToolSig })
    }
    const ownedWorker = this.workerOf(session, key)
    if (ownedWorker !== undefined && ownedWorker !== this) {
      if (ownedWorker.retired || ownedWorker.secretIsolated || this.secretWorkers.has(ownedWorker)) return false
      return ownedWorker.retainMcp(key, session, mcp, { cliSessionId, servedToolSig })
    }
    const effectiveCliId = typeof cliSessionId === 'string' && cliSessionId !== ''
      ? cliSessionId
      : typeof session?.acpSessionId === 'string' && session.acpSessionId !== ''
        ? session.acpSessionId
        : undefined
    if (session === undefined || session.dead === true || session.mcpAttached !== true
      || effectiveCliId === undefined || !this.isSessionPeerCurrent(session)
      || !this.isSessionGenerationCurrent(this.peer, effectiveCliId, session._generation)
      || mcp?.server?.listening !== true || mcp.closed === true) {
      return false
    }
    const prev = this.retainedMcps.get(key)
    if (prev !== undefined && prev.mcp !== mcp) prev.mcp.close()
    mcp.detach()
    this.retainedMcps.set(key, { mcp, peer: this.peer, cliSessionId: effectiveCliId, servedToolSig, generation: session._generation })
    return true
  }

  async claimRetainedMcp(dshSessionId, { cwd, cliSessionId, signal, canClaim, onClaimed } = {}) {
    if (this.engine.sessionPerProcess || this.secretIsolated) return undefined
    const key = String(dshSessionId)
    if (this.engine.cwdPerProcess) {
      const target = this.workers.get(cwd ? resolve(cwd) : '')
      await Promise.all(
        [...this.workers.values()]
          .filter(worker => worker !== target)
          .map(worker => worker.closeRetainedSession(key).catch(() => {})),
      )
      if (canClaim?.() === false) return undefined
      if (target === undefined || target.retired || target.secretIsolated) return undefined
      return target.claimRetainedMcp(key, { cliSessionId, signal, canClaim, onClaimed })
    }
    const recoveryWorker = this.sessionWorkers.get(key)
    if (recoveryWorker !== undefined && recoveryWorker !== this && !recoveryWorker.retired && this.recoveryWorkers.has(recoveryWorker)) {
      const claimedFromRecovery = await recoveryWorker.claimRetainedMcp(key, { cliSessionId, signal, canClaim, onClaimed })
      if (claimedFromRecovery !== undefined || canClaim?.() === false) return claimedFromRecovery
    }
    if (this.inFlightClaimCloses.has(key)) {
      await this.waitForClaimCloses(key)
      if (canClaim?.() === false) return undefined
    }
    let entry = this.retainedMcps.get(key)
    if (entry?.closing !== undefined) {
      await entry.closing.catch(() => {})
      if (canClaim?.() === false) return undefined
      entry = this.retainedMcps.get(key)
    }
    if (entry !== undefined && (entry.unloadPromise !== undefined || this.hasPendingUnload(entry.peer, entry.cliSessionId))) {
      if (this.isUnloadWedged(entry.peer, entry.cliSessionId)) return undefined
      try {
        await this.waitForUnload(entry.peer, entry.cliSessionId, { signal })
      } catch (error) {
        if (error?.code === 'LOCAL_AGENT_TIMEOUT') {
          this.markUnloadWedged(entry.peer, entry.cliSessionId)
          return undefined
        }
        throw error
      }
      if (canClaim?.() === false) return undefined
      entry = this.retainedMcps.get(key)
    }
    if (entry === undefined) return undefined
    const validStoredId = typeof entry.cliSessionId === 'string' && entry.cliSessionId !== ''
    const validClaimId = typeof cliSessionId === 'string' && cliSessionId !== ''
    const cliCompatible = validStoredId && validClaimId && entry.cliSessionId === cliSessionId
    if (entry.peer === this.peer && this.peer?.closeError === undefined && entry.mcp?.server?.listening === true && entry.mcp.closed !== true && cliCompatible) {
      if (canClaim?.() === false) return undefined
      const claimed = {
        dshSessionId: key,
        mcp: entry.mcp,
        servedToolSig: entry.servedToolSig,
        peer: entry.peer,
        cliSessionId: entry.cliSessionId,
        worker: this,
        generation: entry.generation,
      }
      if (onClaimed !== undefined) {
        const attached = onClaimed(claimed)
        if (attached === false) return undefined
      }
      if (this.retainedMcps.get(key) === entry) this.retainedMcps.delete(key)
      return claimed
    }
    if (entry.peer === this.peer && this.peer?.closeError === undefined && validStoredId && entry.mcp?.server?.listening === true && entry.mcp.closed !== true) {
      await this.closeRetainedSession(key)
      return undefined
    }
    if (this.retainedMcps.get(key) === entry) this.retainedMcps.delete(key)
    entry.mcp?.close()
    return undefined
  }

  reRetainMcp(dshSessionId, claimed, mcp, { servedToolSig } = {}) {
    if (this.engine.sessionPerProcess || this.secretIsolated || this.retired || claimed === undefined) return false
    const key = String(dshSessionId)
    const target = claimed.worker ?? this
    if (target !== this) return target.reRetainMcp(key, { ...claimed, worker: target }, mcp, { servedToolSig })
    const { peer, cliSessionId, generation } = claimed
    if (peer === undefined || this.peer !== peer || peer.closeError !== undefined) return false
    if (typeof cliSessionId !== 'string' || cliSessionId === '') return false
    if (!this.isSessionGenerationCurrent(peer, cliSessionId, generation)) return false
    if (mcp?.server?.listening !== true || mcp.closed === true) return false
    const prev = this.retainedMcps.get(key)
    if (prev !== undefined && prev.mcp !== mcp) prev.mcp.close()
    mcp.detach()
    this.retainedMcps.set(key, { mcp, peer, cliSessionId, servedToolSig, generation })
    return true
  }

  async closeClaimedSession(claimed) {
    if (this.engine.sessionPerProcess || claimed === undefined) return true
    const target = claimed.worker ?? this
    if (target !== this) return target.closeClaimedSession({ ...claimed, worker: target })
    const { peer, cliSessionId, generation } = claimed
    if (target.retired || peer === undefined || target.peer !== peer || peer.closeError !== undefined) return true
    if (!target.isSessionGenerationCurrent(peer, cliSessionId, generation)) return false
    if (!target.caps.close || typeof cliSessionId !== 'string' || cliSessionId === '') return false
    const rpcTracked = target.startSessionClose(peer, cliSessionId, generation)
    return target.trackClaimClose(claimed.dshSessionId, target.awaitSessionClose(rpcTracked))
  }

  retainedMcpEntry(dshSessionId, { cwd, cliSessionId } = {}) {
    if (this.engine.sessionPerProcess || this.secretIsolated) return undefined
    const key = String(dshSessionId)
    if (this.engine.cwdPerProcess) {
      const worker = this.workers.get(cwd ? resolve(cwd) : '')
      return worker !== undefined && !worker.retired && !worker.secretIsolated ? worker.retainedMcpEntry(key, { cliSessionId }) : undefined
    }
    const recoveryWorker = this.sessionWorkers.get(key)
    if (recoveryWorker !== undefined && recoveryWorker !== this && !recoveryWorker.retired && this.recoveryWorkers.has(recoveryWorker)) {
      const recoveryEntry = recoveryWorker.retainedMcpEntry(key, { cliSessionId })
      if (recoveryEntry !== undefined) return recoveryEntry
    }
    const entry = this.retainedMcps.get(key)
    if (entry === undefined || entry.closing !== undefined || entry.unloadPromise !== undefined || this.hasPendingUnload(entry.peer, entry.cliSessionId)) return undefined
    if (typeof entry.cliSessionId !== 'string' || entry.cliSessionId === '') return undefined
    if (cliSessionId !== undefined && entry.cliSessionId !== cliSessionId) return undefined
    if (entry.peer === this.peer
      && this.peer?.closeError === undefined
      && entry.mcp?.server?.listening === true
      && entry.mcp.closed !== true) {
      return { peer: entry.peer, entry }
    }
    return undefined
  }

  retainedMcpPeer(dshSessionId, opts = {}) {
    return this.retainedMcpEntry(dshSessionId, opts)?.peer
  }

  hasRetainedMcp(dshSessionId, opts = {}) {
    return this.retainedMcpEntry(dshSessionId, opts) !== undefined
  }

  async closeRetainedSession(dshSessionId, { unloadedTarget, excludeMcp, onUnloaded, forceRelease = false } = {}) {
    if (this.engine.sessionPerProcess || this.secretIsolated) return true
    const key = String(dshSessionId)
    if (this.engine.cwdPerProcess) {
      const results = await Promise.all([...this.workers.values()].map(worker => worker.closeRetainedSession(key, {
        unloadedTarget,
        excludeMcp,
        forceRelease,
        onUnloaded: () => {
          if (this.maybeRetireWorker(worker)) this.closeWorkerTracked(worker)
          onUnloaded?.()
        },
      })))
      return results.every(Boolean)
    }
    const recoveryWorker = this.sessionWorkers.get(key)
    let recoveryClosed = true
    if (recoveryWorker !== undefined && recoveryWorker !== this && this.recoveryWorkers.has(recoveryWorker)) {
      const retireRecoveryIfIdle = () => {
        if (recoveryWorker.inFlight === 0 && recoveryWorker.sessions.size === 0
          && recoveryWorker.retainedMcps.size === 0 && recoveryWorker.recoveryWorkers.size === 0) {
          recoveryWorker.keepWarm = false
        }
        const retired = this.maybeRetireRecoveryWorker(recoveryWorker, key)
        if (retired !== undefined) {
          this.closeWorkerTracked(retired)
          onUnloaded?.()
        } else if (recoveryWorker.retainedMcps.size === 0 && recoveryWorker.recoveryWorkers.size === 0) {
          onUnloaded?.()
        }
      }
      recoveryClosed = await recoveryWorker.closeRetainedSession(key, {
        unloadedTarget,
        excludeMcp,
        forceRelease,
        onUnloaded: retireRecoveryIfIdle,
      })
      if (recoveryClosed && recoveryWorker.inFlight === 0 && recoveryWorker.sessions.size === 0
        && recoveryWorker.retainedMcps.size === 0 && recoveryWorker.recoveryWorkers.size === 0) {
        recoveryWorker.keepWarm = false
      }
      const retired = this.maybeRetireRecoveryWorker(recoveryWorker, key)
      if (retired !== undefined) await this.closeWorkerTracked(retired)
    }
    if (this.inFlightClaimCloses.has(key)) {
      await this.waitForClaimCloses(key)
    }
    const entry = this.retainedMcps.get(key)
    if (entry === undefined) return recoveryClosed
    if (excludeMcp !== undefined && entry.mcp === excludeMcp) return false
    let callerUnloaded = false
    const fireCallerUnloaded = onUnloaded === undefined ? undefined : () => {
      if (callerUnloaded) return
      callerUnloaded = true
      onUnloaded()
    }
    const registerEntryUnloaded = (targetEntry, cb) => {
      if (cb === undefined) return
      if (targetEntry.unloaded === true) {
        cb()
        return
      }
      targetEntry.onUnloadedCallbacks ??= new Set()
      targetEntry.onUnloadedCallbacks.add(cb)
    }
    const settleEntryUnloaded = (targetEntry) => {
      if (targetEntry.unloaded === true) return
      targetEntry.unloaded = true
      const callbacks = targetEntry.onUnloadedCallbacks
      targetEntry.onUnloadedCallbacks = undefined
      if (callbacks !== undefined) {
        for (const cb of callbacks) cb()
      }
    }
    const evictEntry = (targetEntry, { wedge = false } = {}) => {
      if (this.retainedMcps.get(key) === targetEntry) this.retainedMcps.delete(key)
      targetEntry.mcp?.close()
      if (wedge
        && targetEntry.peer !== undefined
        && typeof targetEntry.cliSessionId === 'string'
        && targetEntry.cliSessionId !== ''
        && this.isSessionGenerationCurrent(targetEntry.peer, targetEntry.cliSessionId, targetEntry.generation)) {
        this.markUnloadWedged(targetEntry.peer, targetEntry.cliSessionId)
      }
      settleEntryUnloaded(targetEntry)
    }
    if (entry.closing !== undefined) {
      registerEntryUnloaded(entry, fireCallerUnloaded)
      if (!forceRelease) return entry.closing
      return entry.closing.then((unloaded) => {
        if (unloaded) {
          evictEntry(entry, { wedge: false })
          return recoveryClosed
        }
        if (this.retainedMcps.get(key) === entry) {
          evictEntry(entry, { wedge: true })
          return recoveryClosed
        }
        if (entry.unloaded === true || entry.mcp?.closed === true) {
          settleEntryUnloaded(entry)
          return recoveryClosed
        }
        return false
      })
    }
    if (entry.peer !== this.peer || this.peer === undefined || this.peer.closeError !== undefined) {
      registerEntryUnloaded(entry, fireCallerUnloaded)
      evictEntry(entry, { wedge: false })
      return recoveryClosed
    }
    const targetUnloaded = unloadedTarget !== undefined
      && entry.peer === unloadedTarget.peer
      && entry.cliSessionId === unloadedTarget.cliSessionId
      && (unloadedTarget.generation === undefined || entry.generation === unloadedTarget.generation)
    if (targetUnloaded) {
      registerEntryUnloaded(entry, fireCallerUnloaded)
      evictEntry(entry, { wedge: false })
      return recoveryClosed
    }
    if (!this.isSessionGenerationCurrent(entry.peer, entry.cliSessionId, entry.generation)) {
      if (forceRelease) {
        registerEntryUnloaded(entry, fireCallerUnloaded)
        evictEntry(entry, { wedge: false })
        return recoveryClosed
      }
      return false
    }
    if (!this.caps.close || typeof entry.cliSessionId !== 'string' || entry.cliSessionId === '') {
      if (forceRelease) {
        registerEntryUnloaded(entry, fireCallerUnloaded)
        evictEntry(entry, { wedge: true })
        return recoveryClosed
      }
      return false
    }
    registerEntryUnloaded(entry, fireCallerUnloaded)
    const peer = entry.peer
    let unloadPromise = entry.unloadPromise
    if (unloadPromise === undefined) {
      unloadPromise = this.startSessionClose(peer, entry.cliSessionId, entry.generation, {
        onSettled: (unloaded) => {
          if (unloaded) {
            evictEntry(entry, { wedge: false })
          }
        },
      }).finally(() => {
        if (entry.unloadPromise === unloadPromise) entry.unloadPromise = undefined
      })
      entry.unloadPromise = unloadPromise
    }
    const tracked = this.awaitSessionClose(unloadPromise).then((unloaded) => {
      if (unloaded) {
        evictEntry(entry, { wedge: false })
        return recoveryClosed
      }
      if (forceRelease) {
        evictEntry(entry, { wedge: true })
        return recoveryClosed
      }
      return false
    }).finally(() => {
      if (entry.closing === tracked) entry.closing = undefined
    })
    entry.closing = tracked
    return tracked
  }

  async close({ forceKillAfterMs } = {}) {
    this.launchProbe?.abort(new Error(`${this.engine.name} closed`))
    this.closeRetainedMcps()
    const toClose = new Set(this.probeWorkers)
    this.probeWorkers.clear()
    for (const pending of this.pendingOpens.values()) {
      for (const token of pending) {
        token.forgotten = true
        token.abort?.(openingClosed(this.engine.name))
        if (token.dedicatedWorker !== undefined) {
          this.detachWorker(token.dedicatedWorker)
          toClose.add(token.dedicatedWorker)
        }
      }
    }
    this.pendingOpens.clear()
    for (const worker of this.workers.values()) {
      this.detachWorker(worker)
      toClose.add(worker)
    }
    this.workers.clear()
    for (const worker of this.recoveryWorkers) {
      this.detachWorker(worker)
      toClose.add(worker)
    }
    this.recoveryWorkers.clear()
    for (const worker of this.secretWorkers) {
      this.detachWorker(worker)
      toClose.add(worker)
    }
    this.secretWorkers.clear()
    this.sessionWorkers.clear()
    for (const session of this.sessions.values()) {
      if (session?.acpSessionId !== undefined && (session._peer === undefined || session._peer === this.peer)) this.sessionEfforts.delete(session.acpSessionId)
    }
    this.sessions.clear()
    this.commands.clear()
    if (this.ownsSessionEfforts) this.sessionEfforts.clear()
    const child = this.child
    const peer = this.peer
    this.child = undefined
    this.peer = undefined
    this.starting = undefined
    peer?.close?.(new Error(`${this.engine.name} closed`))
    for (const worker of toClose) this.closeWorkerTracked(worker, { forceKillAfterMs })
    const childClose = closeAcpChild(child, forceKillAfterMs === undefined ? undefined : { forceKillAfterMs })
    if (childClose !== undefined) this.trackClosing(childClose)
    while (this.closingWorkers.size > 0) {
      const batch = [...this.closingWorkers]
      await Promise.allSettled(batch)
      if (batch.every(entry => this.closingWorkers.has(entry))) break
    }
  }

  invalidateListed() {
    // Advance generation to reject late pre-refresh probes without wiping already-
    // discovered modes needed by concurrent session/load resumes before re-probe
    // completes. The catalog object is shared across the family's workers, so
    // invalidating it once resets them all; only an isolated probe worker would
    // need its own, and probe workers never join this.workers.
    this.catalog.invalidateEpoch += 1
    this.catalog.writeEpoch += 1
    this.listed.models = []
    this.catalog.modelThoughtOptions = undefined
    for (const worker of this.workers.values()) {
      if (worker.catalog !== this.catalog) worker.invalidateListed()
    }
  }

  remember(reply, { epoch, configSeq, configStale = false, contextModel } = {}) {
    // A probe passes the generation it started in. After an invalidation its
    // evidence is from before the refresh and drops entirely; after ordinary
    // concurrent writes only its replacing slots (config, modes) drop, while
    // its variant evidence still unions in — a slower probe's `agy models`
    // listing is additive either way and losing it would re-degrade notices.
    const preRefresh = epoch !== undefined && epoch.invalidate !== this.catalog.invalidateEpoch
    if (preRefresh) return this.listed
    if (reply?.modelThoughtOptions !== undefined) {
      this.catalog.modelThoughtOptions = reply.modelThoughtOptions
      this.catalog.modelThoughtWorkspace = reply.modelThoughtWorkspace
    }
    const stale = epoch !== undefined && epoch.write !== this.catalog.writeEpoch
    // The sequence orders config evidence by send time: requests mint theirs
    // synchronously before their first await, notifications mint theirs on
    // arrival — strictly newer than every request sent before them. Anything
    // remembered without one (a probe's reply, a legacy catalog sync) mints
    // its own here on arrival. Two concurrent requests can therefore never
    // share a sequence, and the semantically newer one applies no matter
    // which reply lands first (#2564).
    const seq = configSeq ?? (this.catalog.nextConfigSeq = (this.catalog.nextConfigSeq ?? 0) + 1)
    // The shared config slot applies only evidence at least as new as what it
    // last applied: a late reply can never roll it back to a stale snapshot,
    // and configStale still stops a reply whose request predates a newer
    // notification for that same session. A model-switching reply is ordered
    // against `configModelSeq` so an intervening partial `thought_level`-only
    // notice for the old model cannot strand the shared config on the old
    // model's thinking levels. Per-model evidence is ordered separately, by
    // the per-model applied sequence below.
    const rawReplyConfig = Array.isArray(reply?.configOptions) && reply.configOptions.length > 0 ? reply.configOptions : undefined
    const hasOwnModel = rawReplyConfig !== undefined && configOptionsOf(rawReplyConfig, 'model') !== undefined
    const catalogModel = currentModelOf(this.listed.configOptions)
    const switchesCatalogModel = hasOwnModel
      && currentModelOf(rawReplyConfig) !== undefined
      && catalogModel !== undefined
      && currentModelOf(rawReplyConfig) !== catalogModel
    const configOutdated = configStale || seq < (switchesCatalogModel ? (this.catalog.configModelSeq ?? 0) : (this.catalog.configAppliedSeq ?? 0))
    const rawSharedConfig = !stale && !configOutdated ? rawReplyConfig : undefined
    const contextModelId = typeof contextModel === 'string'
      ? contextModel.trim() || undefined
      : scalarValueOf(contextModel?.id).trim() || undefined
    // A thought-only update carries no `model` selector of its own: never merge
    // the originating session's cached model selector into the shared catalog,
    // and merge its `thought_level` into the shared catalog only when its
    // contextual model matches the shared catalog's selected model (or when
    // neither side selects a model). Otherwise record it strictly as per-model
    // effort evidence below.
    const dropMismatchedThought = rawSharedConfig !== undefined
      && !hasOwnModel
      && configOptionsOf(rawSharedConfig, 'thought_level') !== undefined
      && (contextModelId !== undefined || catalogModel !== undefined)
      && contextModelId !== catalogModel
    const filteredSharedConfig = dropMismatchedThought
      ? rawSharedConfig.filter(option => configOptionKey(option) !== 'thought_level')
      : rawSharedConfig
    const configOptions = filteredSharedConfig !== undefined && filteredSharedConfig.length > 0
      ? filteredSharedConfig
      : undefined
    // seq orders per-model effort evidence, so a late reply — from any
    // session — cannot restore what a newer complete snapshot already cleared
    // or refreshed for that model (#2564).
    const rawConfig = !stale ? rawReplyConfig : undefined
    const appliedSeqs = this.catalog.modelAppliedSeq ??= new Map()
    const stampModel = modelId => appliedSeqs.set(modelId, seq)
    const evidenceFresh = modelId => seq >= (appliedSeqs.get(modelId) ?? 0)
    if (configOptionsOf(configOptions ?? [], 'model') !== undefined) this.catalog.hasModelConfig = true
    const rawModes = !stale ? reply?.modes?.availableModes ?? configOptionsOf(configOptions ?? [], 'mode')?.options : undefined
    const modes = Array.isArray(rawModes) && rawModes.length > 0 ? rawModes : undefined
    const rawModels = reply?.models?.availableModels
    const models = Array.isArray(rawModels) && rawModels.length > 0 ? rawModels : undefined
    let wrote = false
    if (configOptions !== undefined || modes !== undefined || models !== undefined) {
      if (!stale) {
        this.catalog.writeEpoch += 1
        wrote = true
      }
      // Variant evidence merges by union within an invalidation epoch: the CLI
      // can answer mid-build with a partial catalog (#2145), and a partial
      // answer must not erase what a fuller one already listed. The config
      // keeps last-write-wins: its entries are the CLI's select state, and
      // variant families it omits still surface through the parse. A real
      // removal joins with the next invalidation, which clears this state.
      if (configOptions !== undefined) {
        const complete = isCompleteConfigSnapshot(configOptions)
        const hasModelOrThought = complete
          || hasOwnModel
          || configOptionsOf(configOptions, 'thought_level') !== undefined
        const prevCatalog = this.listed.configOptions
        const nextCatalog = mergeConfigOptions(prevCatalog, configOptions, { complete })
        this.listed.configOptions = nextCatalog
        if (hasModelOrThought) {
          this.catalog.configAppliedSeq = Math.max(this.catalog.configAppliedSeq ?? 0, seq)
          if (complete || hasOwnModel) this.catalog.configModelSeq = Math.max(this.catalog.configModelSeq ?? 0, seq)
          this.catalog.configGeneration = (this.catalog.configGeneration ?? 0) + 1
          configStamps.set(nextCatalog, this.catalog.configGeneration)
          if (configOptions !== nextCatalog) configStamps.set(configOptions, this.catalog.configGeneration)
        } else {
          const prevStamp = configStamps.get(prevCatalog)
          if (prevStamp !== undefined && nextCatalog !== prevCatalog) configStamps.set(nextCatalog, prevStamp)
        }
      }
      if (modes !== undefined) this.listed.modes = modes
      if (models !== undefined) this.listed.models = unionById(this.listed.models, models, { stale })
    }
    // A model-scoped CLI (OpenCode) records per-model evidence in
    // catalog.modelThoughtOptions through its probe instead: the upserts below
    // would write inert entries its parse never reads, so they apply only to
    // engines whose evidence lives on the shared catalog entries (#2564).
    if (!this.engine.modelScopedThoughtLevels && rawConfig !== undefined) {
      // Per-model effort evidence applies even when the shared config slot above
      // was outdated for this session: the snapshot can still be the freshest
      // knowledge the catalog has for the model it names, and only the per-model
      // generation decides whether it is semantically older than what landed.
      const effortEvidence = liveModelEffortEvidence(rawConfig, contextModel)
      if (effortEvidence !== undefined && evidenceFresh(effortEvidence.modelId) && !liveEvidenceSuppressed(this.listed.models, rawConfig, effortEvidence, this.listed.configOptions)) {
        if (!wrote) {
          this.catalog.writeEpoch += 1
          wrote = true
        }
        // A live update can name a model the CLI's own catalog never listed:
        // the entry created for it is a synthetic inference, flagged so the
        // variant catalog can prune it later without ever pruning a model
        // the CLI itself listed (#2564).
        this.listed.models = upsertModelEffortEvidence(this.listed.models, { ...effortEvidence, synthetic: true })
        stampModel(effortEvidence.modelId)
      }
      if (isClearingShape(rawConfig)) {
        const modelId = scalarValueOf(configOptionsOf(rawConfig, 'model')?.currentValue).trim()
        if (modelId !== '' && evidenceFresh(modelId)) {
          if (!wrote) {
            this.catalog.writeEpoch += 1
            wrote = true
          }
          // A complete snapshot that shows no thought_level is the newest word
          // on this model: it always records an explicit empty effort list —
          // even when the model never had a catalog entry before — so the
          // parse never falls back to the shared session-wide thought_level
          // for it, and older in-flight replies can neither re-add the efforts
          // it no longer offers nor resurrect them through the fallback
          // (#2564). The CLI's own native efforts are never touched: the
          // upsert leaves a native entry alone.
          this.listed.models = upsertModelEffortEvidence(this.listed.models, { modelId, efforts: [], synthetic: true })
          stampModel(modelId)
        }
      }
    }
    // A reply that carries models but no config still prunes: the variants the
    // listing itself just delivered are what retire the synthetic base entries.
    if (!this.engine.modelScopedThoughtLevels && (rawConfig !== undefined || models !== undefined)) {
      this.listed.models = pruneSyntheticBaseEntries(this.listed.models, this.listed.configOptions)
    }
    return this.listed
  }

  observedModel(options = [], selected) {
    if (!this.engine.modelScopedThoughtLevels || !Array.isArray(options)) return undefined
    const current = configOptionsOf(options, 'model')?.currentValue
    if (current !== undefined && (current === selected || Array.isArray(configOptionsOf(options, 'thought_level')?.options))) return current
  }

  discoveredModels(session) {
    const seen = new Set()
    const availableModels = []
    // The session's snapshot can go stale behind the catalog's enriched entries;
    // the union keeps extra ids the session alone knows while fresher _meta
    // evidence in the catalog wins per entry (#2564). A synthetic inference the
    // current catalog no longer carries is dropped before the union at all:
    // whether it was pruned when the CLI's <base>-<tier> variants arrived or
    // never had evidence, the stale snapshot must not resurrect it — even when
    // the CLI's entries carry no efforts of their own and the tier vocabulary
    // the prune relies on cannot come from them (#2564). An empty catalog (post-
    // invalidation) proves nothing, so it keeps the union as it is.
    const catalogModels = Array.isArray(this.listed.models) ? this.listed.models : []
    const sessionModels = Array.isArray(session?.models) && catalogModels.length > 0
      ? session.models.filter((entry) => {
          if (entry?._meta?.[SYNTHETIC_BASE_ENTRY] !== true) return true
          return catalogModels.some(listed => catalogEntryId(listed) === catalogEntryId(entry))
        })
      : session?.models
    const sessionConfig = session?.configOptions
    const catalogConfig = this.listed.configOptions
    // Config snapshots are stamped when the catalog applies them: for shared-
    // config engines, the parse uses the fresher of the session's and the
    // catalog's config so a stale session config cannot revive what a newer
    // complete CLI config no longer offers. For model-scoped engines (OpenCode),
    // thought_level in configOptions belongs exclusively to the session's own
    // selected model, so a non-empty sessionConfig must never be replaced by
    // another session's catalogConfig (#2564).
    const hasSessionConfig = Array.isArray(sessionConfig) && sessionConfig.length > 0
    const config = !hasSessionConfig
      ? (catalogConfig ?? sessionConfig)
      : (!this.engine.modelScopedThoughtLevels && catalogConfig !== undefined
        && (configStamps.get(catalogConfig) ?? 0) > (configStamps.get(sessionConfig) ?? 0)
        ? catalogConfig
        : sessionConfig)
    const union = pruneSyntheticBaseEntries(unionById(sessionModels, this.listed.models), config)
    for (const entry of union) {
      if (seen.has(catalogEntryId(entry))) continue
      seen.add(catalogEntryId(entry))
      availableModels.push(entry)
    }
    return this.modelsFromListing({
      configOptions: config,
      models: availableModels.length > 0 ? { availableModels } : undefined,
    }, session?.cwd)
  }

  modelsFromListing(reply, workspace) {
    return modelsFromProbe(reply, {
      modelScopedThoughtLevels: this.engine.modelScopedThoughtLevels,
      modelThoughtOptions: reply?.modelThoughtOptions ?? (this.hasProbedThoughtOptions(workspace) ? this.catalog.modelThoughtOptions : undefined),
    })
  }

  hasProbedThoughtOptions(workspace, targets = []) {
    const options = this.catalog.modelThoughtOptions
    return options !== undefined && this.catalog.modelThoughtWorkspace === workspace && targets.every(target => options.has(target))
  }

  async probeThoughtOptions(peer, reply, { target, previousThoughtOptions }) {
    const model = configOptionsOf(reply.configOptions ?? [], 'model')
    const modelThoughtOptions = new Map(previousThoughtOptions)
    if (model?.currentValue === undefined) return modelThoughtOptions
    const deadline = Date.now() + MODEL_EFFORT_PROBE_BUDGET_MS
    modelThoughtOptions.set(model.currentValue, configOptionsOf(reply.configOptions, 'thought_level')?.options ?? [])
    for (const entry of model.options ?? []) {
      const value = entry.value ?? entry.id
      if (typeof value !== 'string' || modelThoughtOptions.has(value)) continue
      if (target !== undefined && value !== target) continue
      const remaining = deadline - Date.now()
      if (remaining <= 0 || this.peer !== peer) break
      try {
        const switched = await peer.request('session/set_config_option', {
          sessionId: reply.sessionId, configId: model.id, value,
        }, { timeout: Math.min(MODEL_EFFORT_PROBE_REQUEST_MS, remaining) })
        if (!Array.isArray(switched?.configOptions)) {
          // A bare acknowledgement carries no per-model state: model switching
          // cannot be observed this way, so the walk stops after one request.
          break
        }
        const configOptions = switched.configOptions
        if (configOptionsOf(configOptions, 'model')?.currentValue !== value) continue
        modelThoughtOptions.set(value, configOptionsOf(configOptions, 'thought_level')?.options ?? [])
      } catch (error) {
        if (this.peer !== peer) break
        // The method itself does not exist: every later candidate would fail
        // the same way, so one request is the whole answer.
        if (error?.code === -32601) break
        // After a timeout the session may sit on the model the switch was
        // still applying: what a later switch would report can no longer be
        // trusted, so the walk ends here and the missing models stay
        // unprobed, free for a targeted retry (#2564).
        if (TIMEOUT_ERROR.test(String(error?.message ?? error))) break
      }
    }
    return modelThoughtOptions
  }

  // Some ACP agents expose `thought_level` only after the session leaves a
  // non-reasoning default model. A cold probe cannot use that default snapshot
  // as evidence for every model, so it walks the model select once on its
  // temporary session and records what each target actually offers — pinned
  // onto the catalog entries themselves, the shape non-scoped parses read.
  async probeModelEffortEvidence(peer, reply, target) {
    const configOptions = reply?.configOptions ?? []
    const modelOption = configOptionsOf(configOptions, 'model')
    const thought = configOptionsOf(configOptions, 'thought_level')
    if (hasModelSpecificEffortEvidence(reply, thought)) return reply
    const candidates = []
    const seen = new Set()
    for (const entry of modelOption?.options ?? []) {
      const id = optionValueOf(entry)
      if (id === '' || seen.has(id)) continue
      seen.add(id)
      candidates.push({ id, name: optionNameOf(entry) })
    }
    if (candidates.length === 0 || reply?.sessionId === undefined) return reply

    // The model the session already runs needs no switch: its thought levels are
    // the snapshot's own. They count as evidence only once a switch proves the
    // CLI answers per model — otherwise the snapshot may be one session-wide
    // default that must not be pinned on this model (#2564).
    const currentModelId = scalarValueOf(modelOption?.currentValue)
    const currentEfforts = effortEvidenceOf(thought?.options ?? [])
    const targetIndex = candidates.findIndex(candidate => candidate.id === target && target !== currentModelId)
    if (targetIndex > 0) candidates.unshift(...candidates.splice(targetIndex, 1))
    let supported = false
    let internalErrors = 0

    const evidence = []
    const deadline = Date.now() + MODEL_EFFORT_PROBE_BUDGET_MS
    for (const candidate of candidates) {
      if (candidate.id === currentModelId) continue
      const remaining = deadline - Date.now()
      if (remaining <= 0 || this.peer !== peer) break
      try {
        const switched = await peer.request('session/set_config_option', {
          sessionId: reply.sessionId,
          configId: modelOption?.id ?? 'model',
          value: candidate.id,
        }, { timeout: Math.min(MODEL_EFFORT_PROBE_REQUEST_MS, remaining) })
        internalErrors = 0
        if (!Array.isArray(switched?.configOptions)) {
          // A bare acknowledgement carries no per-model state: model switching
          // cannot be observed this way, so the walk stops after one request.
          break
        }
        const switchedOptions = switched.configOptions
        const switchedModel = configOptionsOf(switchedOptions, 'model')
        if (scalarValueOf(switchedModel?.currentValue) !== candidate.id) continue
        supported = true
        evidence.push({ modelId: candidate.id, name: candidate.name, efforts: effortEvidenceOf(configOptionsOf(switchedOptions, 'thought_level')?.options ?? []) })
      } catch (error) {
        if (this.peer !== peer) break
        // The method itself does not exist: every later candidate would fail
        // the same way, so one request is the whole answer.
        if (error?.code === -32601) break
        // After a timeout the session may sit on the model the switch was
        // still applying, so the walk ends here rather than recording what a
        // state it cannot trust (#2564).
        if (TIMEOUT_ERROR.test(String(error?.message ?? ''))) break
        // Some peers fail every switch with the same internal error. Give an
        // isolated failure room to recover without scanning the whole catalog.
        internalErrors = error?.code === -32603 ? internalErrors + 1 : 0
        if (internalErrors >= MODEL_EFFORT_PROBE_INTERNAL_ERRORS) break
      }
    }

    // One model needs no walk at all: nothing can differ from it.
    if (candidates.length <= 1) supported = true
    // Once one switch proved the CLI answers per model, the default model's own
    // levels count as evidence even when empty: `[]` vs a switched model's list
    // is exactly the per-model variation that pins unprobed models to `[]`, so a
    // bare or timed-out switch late in the walk cannot let the shared fallback
    // flatten a reasoning model's tiers onto the non-reasoning default (#2564).
    if (supported && candidates.some(candidate => candidate.id === currentModelId)) {
      const current = candidates.find(candidate => candidate.id === currentModelId)
      evidence.push({ modelId: current.id, name: current.name, efforts: currentEfforts })
    }
    if (evidence.length === 0) return reply

    // The walk proved the levels differ per model, so nothing may inherit the
    // snapshot's shared list: a model the walk never reached (budget, dead peer,
    // a failed switch) gets an explicit empty list that blocks the shared
    // fallback. Selecting it later still lets a live config notice fill it in.
    const distinctEfforts = new Set(evidence.map(item => JSON.stringify(item.efforts.map(effort => effort.id))))
    if (distinctEfforts.size >= 2) {
      for (const candidate of candidates) {
        if (!evidence.some(item => item.modelId === candidate.id)) {
          evidence.push({ modelId: candidate.id, name: candidate.name, efforts: [] })
        }
      }
    }
    return withModelEffortEvidence(reply, evidence)
  }

  async probeOnOwnPeer({ cwd, mcp, probe, target, previousThoughtOptions }) {
    const peer = await this.ensure({ probe })
    const listing = this.probeModelsListing()
    const reply = await this.newSession(peer, { cwd, mcp })
    // The CLI's own listing merges in before the non-scoped effort walk decides
    // whether variant evidence already covers the catalog: without it an
    // `agy models` answer could never spare the walk.
    let evidence = mergeModelEvidence(reply, await listing)
    if (reply?.sessionId !== undefined) {
      try {
        if (this.engine.modelScopedThoughtLevels) {
          evidence.modelThoughtOptions = await this.probeThoughtOptions(peer, evidence, { target, previousThoughtOptions })
        } else {
          evidence = await this.probeModelEffortEvidence(peer, evidence, target).catch(() => evidence)
        }
      } finally {
        this.commands.delete(reply.sessionId)
        // A dead or replaced peer must not be asked for one more request: it
        // would sit out the close timeout on a connection that is already gone.
        if (this.caps.close && this.peer === peer) await peer.request('session/close', { sessionId: reply.sessionId }, { timeout: 15_000 }).catch(() => {})
      }
    }
    return evidence
  }

  // Some CLIs advertise their catalog in two places at once: the ACP session reply
  // and a plain listing command (`agy models`). The ACP reply can be a partial
  // snapshot while the CLI's own catalog is still being built (#2145): the listing
  // then carries the variants the reply lacks, so both are merged before parsing.
  async probeModelsListing() {
    const args = this.engine.modelsArgs
    if (!Array.isArray(args) || args.length === 0) return []
    try {
      const bin = this.bin ?? findEngineExecutable(this.engine, name => this.findExecutable(name))
      if (bin === undefined) return []
      const launch = launchOf(bin, args)
      const result = await runProbeCommand(launch.file, launch.args, {
        timeoutMs: 10_000,
        forceKillAfterMs: PROBE_FORCE_KILL_AFTER_MS,
        spawnOptions: launch.options,
      })
      return result.ok ? parseModelListing(result.stdout) : []
    } catch {
      return []
    }
  }

  // Models (and per-model thinking levels) the agent advertises on a probe session.
  async listModels({ cwd, mcp, workspace, target, publishModels, publishWorkspaceModels }) {
    const epoch = this.catalogEpoch()
    const fresherModels = modelThoughtOptions => this.modelsFromListing({ configOptions: this.listed.configOptions, models: { availableModels: this.listed.models }, modelThoughtOptions }, workspace)
    if (this.engine.cwdPerProcess) {
      const live = this.engine.sessionPerProcess ? undefined : this.activeWorker()
      if (live !== undefined) {
        live.inFlight += 1
        try {
          const liveCwd = live.engine.spawnCwd && existsSync(live.engine.spawnCwd) ? live.engine.spawnCwd : cwd
          const models = await live.listModels({ cwd: liveCwd, mcp, target })
          if (this.catalogEpochMatches(epoch)) {
            this.caps.image = live.caps.image
            if (live.catalog !== this.catalog) {
              this.remember({
                configOptions: live.listed.configOptions,
                modes: { availableModes: live.listed.modes },
                models: { availableModels: live.listed.models },
              }, { epoch })
            }
            return models
          }
          const fresher = fresherModels()
          return fresher.length > 0 ? fresher : models
        } finally {
          live.inFlight -= 1
          if (this.maybeRetireWorker(live)) await live.close().catch(() => {})
        }
      }
      const temp = this.spawnWorker(cwd, { isolated: true })
      this.probeWorkers.add(temp)
      try {
        const reply = await temp.probeOnOwnPeer({ cwd, mcp, probe: true, target })
        const models = this.modelsFromListing(reply)
        if (this.catalogEpochMatches(epoch)) {
          this.caps.image = temp.caps.image
          this.remember(reply, { epoch })
          // The adapter caches what this returns, so it must be the merged
          // catalog — where native per-model efforts survive the probe's own
          // observed evidence — not the probe's bare parse (#2564).
          const merged = fresherModels()
          return merged.length > 0 ? merged : models
        }
        // Even when fresher writes landed mid-probe the evidence unions in; only
        // an invalidation discards a probe wholesale (see remember()).
        this.remember(reply, { epoch })
        const fresher = fresherModels()
        return fresher.length > 0 ? fresher : models
      } finally {
        this.probeWorkers.delete(temp)
        await temp.close({ forceKillAfterMs: PROBE_FORCE_KILL_AFTER_MS }).catch(() => {})
      }
    }
    // Reuse a live peer unless the probe switches models. Without a live peer,
    // isolate probeEnv so a concurrent session never inherits MISE_OFFLINE=1.
    if (!this.secretIsolated && !this.engine.modelScopedThoughtLevels && (this.peer !== undefined || this.starting !== undefined)) {
      const probe = await this.probeOnOwnPeer({ cwd, mcp, probe: false, target })
      this.remember(probe, { epoch })
      // The merged catalog the probe's evidence just enriched is what the
      // adapter caches; a stale epoch falls back to the probe's own parse.
      const merged = fresherModels()
      return merged.length > 0 ? merged : this.modelsFromListing(probe)
    }
    const temp = new AcpEngine(
      this.route,
      { ...this.engine, cwdPerProcess: false, sessionPerProcess: false },
      { findExecutable: this.findExecutable, defaultEfforts: new Map(this.defaultEfforts), sessionEfforts: this.sessionEfforts, cancelAckTimeoutMs: this.cancelAckTimeoutMs },
    )
    this.probeWorkers.add(temp)
    try {
      if (this.engine.modelScopedThoughtLevels) {
        const previousThoughtOptions = this.hasProbedThoughtOptions(workspace) ? this.catalog.modelThoughtOptions : undefined
        const probe = await temp.probeOnOwnPeer({ cwd, mcp, probe: true, target, previousThoughtOptions })
        if (publishWorkspaceModels !== undefined) {
          const models = this.modelsFromListing(probe)
          publishWorkspaceModels(probe.modelThoughtOptions)
          return models
        }
        probe.modelThoughtWorkspace = workspace
        const stale = !this.catalogEpochMatches(epoch)
        const fresher = stale ? fresherModels(probe.modelThoughtOptions) : []
        const models = fresher.length > 0 ? fresher : this.modelsFromListing(probe)
        if (publishModels?.(models) !== false) {
          this.remember(probe, { epoch })
          if (!stale) this.caps.image = temp.caps.image
        }
        return models
      }
      const probe = await temp.probeOnOwnPeer({ cwd, mcp, probe: true, target })
      const stale = !this.catalogEpochMatches(epoch)
      this.remember(probe, { epoch })
      if (!stale) this.caps.image = temp.caps.image
      // The adapter caches what this returns, so it must be the merged
      // catalog — where native per-model efforts survive the probe's own
      // observed evidence — not the probe's bare parse (#2564).
      const fresher = fresherModels()
      return fresher.length > 0 ? fresher : this.modelsFromListing(probe)
    } finally {
      this.probeWorkers.delete(temp)
      await temp.close({ forceKillAfterMs: PROBE_FORCE_KILL_AFTER_MS }).catch(() => {})
    }
  }
}

function acpPrompt(blocks) {
  const out = []
  for (const block of blocks) {
    if (block.type === 'image') {
      out.push({ type: 'image', mimeType: block.mimeType ?? block.mediaType ?? 'image/png', data: block.data })
    } else if ((block.text ?? '') !== '') {
      out.push({ type: 'text', text: block.text })
    }
  }
  return out.length > 0 ? out : [{ type: 'text', text: '' }]
}

// The trailing token of a concrete variant id, when it is a known thinking level.
const tierSuffixOf = (id, vocabulary) => vocabulary.find(token => id.endsWith(`-${token}`))

const catalogEntryId = entry => String(entry?.modelId ?? entry?.id ?? entry?.value ?? entry?.name ?? '')
const optionValueOf = entry => String(typeof entry === 'string' ? entry : entry?.id ?? entry?.value ?? entry?.name ?? '')
const optionNameOf = entry => String(typeof entry === 'string' ? entry : entry?.name ?? entry?.label ?? optionValueOf(entry))
const scalarValueOf = value => typeof value === 'string' ? value : String(value ?? '')

function effortEvidenceOf(options = []) {
  return options.map((entry) => {
    const id = optionValueOf(entry).trim()
    const name = optionNameOf(entry).trim()
    return {
      id,
      name: name || id,
      ...(typeof entry === 'object' && entry?.description ? { description: String(entry.description) } : {}),
    }
  }).filter(entry => entry.id !== '')
}

function upsertModelEffortEvidence(availableModels, { modelId, name, efforts, synthetic = false }) {
  const entries = [...availableModels]
  const index = entries.findIndex(entry => catalogEntryId(entry) === modelId)
  if (index === -1) {
    entries.push({
      modelId,
      name: name ?? modelId,
      _meta: {
        reasoningEfforts: efforts,
        [OBSERVED_EFFORTS]: true,
        ...(synthetic ? { [SYNTHETIC_BASE_ENTRY]: true } : {}),
      },
    })
    return entries
  }
  const entry = entries[index]
  // The upserted evidence is always DS Bot's own observation, so it must never
  // overwrite the CLI's native per-model list (same rule as mergeCatalogEntry).
  if (Array.isArray(entry?._meta?.reasoningEfforts) && entry._meta[OBSERVED_EFFORTS] !== true) return entries
  entries[index] = { ...entry, _meta: { ...entry?._meta, reasoningEfforts: efforts, [OBSERVED_EFFORTS]: true } }
  return entries
}

function withModelEffortEvidence(reply, evidence) {
  let availableModels = [...(reply?.models?.availableModels ?? [])]
  for (const item of evidence) availableModels = upsertModelEffortEvidence(availableModels, { ...item, synthetic: true })
  return { ...reply, models: { ...reply?.models, availableModels } }
}

// `_meta` flag on reasoningEfforts DS Bot itself observed (a probe walk or a live
// config notice). The CLI's own per-model lists carry no flag, so they stay
// authoritative and a session-wide thought_level snapshot can never overwrite
// them (Grok), while observed evidence may be refreshed by newer observations.
const OBSERVED_EFFORTS = 'reasoningEffortsObserved'
// `_meta` flag on a base entry DS Bot itself inferred — created by the effort
// upsert because the CLI's own models catalog never listed it. Only these may
// be pruned once `<base>-<tier>` variants arrive; a real CLI-listed model that
// merely carries observed efforts must never be pruned (#2564). The flag
// clears as soon as the CLI's own listing confirms the entry.
const SYNTHETIC_BASE_ENTRY = 'syntheticBaseEntry'

const effortVocabulary = thought => [...new Set([...EFFORT_ORDER, ...effortEvidenceOf(thought?.options ?? []).map(entry => entry.id)])]

// baseId -> Set(tier) for every CLI-listed catalog entry whose id ends in a
// known level token. Entries synthesized solely to hold observed efforts are
// skipped so a separate selectable model like `example-high` never masquerades
// as a variant of `example`. Shared by the probe's skip decision and the
// live-evidence guard.
function variantGroupsOf(available, vocabulary) {
  const groups = new Map()
  for (const entry of available) {
    if (entry?._meta?.[SYNTHETIC_BASE_ENTRY] === true) continue
    const id = catalogEntryId(entry)
    const tier = tierSuffixOf(id, vocabulary)
    if (tier === undefined || id.length <= tier.length + 1) continue
    const baseId = id.slice(0, -(tier.length + 1))
    const tiers = groups.get(baseId) ?? new Set()
    tiers.add(tier)
    groups.set(baseId, tiers)
  }
  return groups
}

function hasModelSpecificEffortEvidence(reply, thought) {
  const available = reply?.models?.availableModels ?? []
  if (available.some(entry => Array.isArray(entry?._meta?.reasoningEfforts))) return true
  const groups = variantGroupsOf(available, effortVocabulary(thought))
  // The exact predicate modelsFromProbe parses on: variants count as evidence
  // when the model config itself lists their base. A looser read would skip the
  // walk for variant families the config does not even offer (OpenCode).
  const configBases = (configOptionsOf(reply?.configOptions ?? [], 'model')?.options ?? []).map(entry => optionValueOf(entry))
  return configBases.some(base => groups.has(base))
}

// The live session-wide thought_level must not be written onto the catalog when:
// the model already carries the CLI's own per-model list (Grok), or the catalog
// speaks in `<base>-<tier>` variants — a synthetic bare entry would pollute it
// (Antigravity).
function liveEvidenceSuppressed(availableModels, configOptions, { modelId }, catalogConfigOptions) {
  const entries = Array.isArray(availableModels) ? availableModels : []
  const existing = entries.find(entry => catalogEntryId(entry) === modelId)
  if (Array.isArray(existing?._meta?.reasoningEfforts) && existing._meta[OBSERVED_EFFORTS] !== true) return true
  const thought = configOptionsOf(configOptions ?? [], 'thought_level')
  const groups = variantGroupsOf(entries, effortVocabulary(thought))
  if (groups.has(modelId)) return true
  const modelOption = configOptionsOf(configOptions ?? [], 'model') ?? configOptionsOf(catalogConfigOptions ?? [], 'model')
  const configBases = (modelOption?.options ?? []).map(entry => optionValueOf(entry))
  return configBases.some(base => groups.has(base))
}

// A live config update that arrives before the CLI's own variant catalog can add
// a synthetic bare base entry. Once the `<base>-<tier>` variants themselves are
// listed, that entry only pollutes the parse as an untiered duplicate, so it is
// dropped. Native entries never carry the synthetic flag, and an entry whose
// variants never arrive is kept — it is the only evidence for that model.
function pruneSyntheticBaseEntries(availableModels, configOptions) {
  const entries = Array.isArray(availableModels) ? availableModels : []
  const thought = configOptionsOf(configOptions ?? [], 'thought_level')
  const groups = variantGroupsOf(entries, effortVocabulary(thought))
  if (groups.size === 0) return entries
  return entries.filter((entry) => {
    const id = catalogEntryId(entry)
    return !(entry?._meta?.[SYNTHETIC_BASE_ENTRY] === true && groups.has(id))
  })
}

// The shape that proves a model has no thought levels at all: a complete live
// config snapshot — carrying both the model and the mode select, as a full
// session/new, session/set_config_option or full update does — that shows no
// thought_level. A partial update proves nothing.
function isClearingShape(configOptions) {
  if (!Array.isArray(configOptions)) return false
  if (configOptionsOf(configOptions, 'model') === undefined || configOptionsOf(configOptions, 'mode') === undefined) return false
  if (configOptionsOf(configOptions, 'thought_level') !== undefined) return false
  return scalarValueOf(configOptionsOf(configOptions, 'model')?.currentValue).trim() !== ''
}

function liveModelEffortEvidence(configOptions, contextModel) {
  const model = configOptionsOf(configOptions ?? [], 'model')
  const thought = configOptionsOf(configOptions ?? [], 'thought_level')
  const contextId = typeof contextModel === 'string' ? contextModel : contextModel?.id
  const contextName = typeof contextModel === 'object' && contextModel !== null ? contextModel.name : undefined
  const modelId = scalarValueOf(model?.currentValue ?? contextId).trim()
  const efforts = effortEvidenceOf(thought?.options ?? [])
  if (modelId === '' || efforts.length === 0) return undefined
  const own = (model?.options ?? []).find(entry => optionValueOf(entry) === modelId)
  return { modelId, name: optionNameOf(own ?? contextName ?? modelId), efforts }
}

// An entry the CLI's own listing confirms is no longer a synthetic inference,
// so the prune flag clears even when the listing carries no effort evidence.
function confirmCatalogEntry(entry) {
  if (entry?._meta?.[SYNTHETIC_BASE_ENTRY] !== true) return entry
  const meta = { ...entry._meta }
  delete meta[SYNTHETIC_BASE_ENTRY]
  return { ...entry, _meta: meta }
}

function mergeCatalogEntry(previous, next, { stale = false } = {}) {
  const nextMeta = next?._meta
  if (!Array.isArray(nextMeta?.reasoningEfforts)) return confirmCatalogEntry(previous)
  const nextObserved = nextMeta[OBSERVED_EFFORTS] === true
  const previousNative = Array.isArray(previous?._meta?.reasoningEfforts) && previous._meta[OBSERVED_EFFORTS] !== true
  // The CLI's own per-model list is authoritative in either arrival order:
  // DS Bot's observed or probed evidence may refresh itself, but it can never
  // overwrite a native entry — a reply that omits availableModels must not let
  // probed tiers widen what the CLI itself narrowed (Grok's per-model
  // reasoningEfforts, #2564) — and a native list arriving late overrides the
  // observed evidence that landed before it, even across a stale write.
  if (nextObserved && previousNative) return previous
  if (!nextObserved && previous?._meta?.[OBSERVED_EFFORTS] === true) {
    return { ...previous, ...next, _meta: { ...nextMeta } }
  }
  // A write from before the catalog's latest refresh must not push its older
  // level evidence over what a fresher answer already recorded.
  if (stale && Array.isArray(previous?._meta?.reasoningEfforts)) return previous
  const meta = { ...nextMeta, ...previous?._meta, reasoningEfforts: nextMeta.reasoningEfforts }
  if (nextObserved) meta[OBSERVED_EFFORTS] = true
  else delete meta[OBSERVED_EFFORTS]
  // The merged entry stays a synthetic inference only when both sides are:
  // a CLI-confirmed listing on either side clears the flag for good.
  if (nextMeta[SYNTHETIC_BASE_ENTRY] === true && previous?._meta?.[SYNTHETIC_BASE_ENTRY] === true) meta[SYNTHETIC_BASE_ENTRY] = true
  else delete meta[SYNTHETIC_BASE_ENTRY]
  return {
    ...next,
    ...previous,
    _meta: meta,
  }
}

function unionById(previous = [], next = [], { stale = false } = {}) {
  const indexes = new Map()
  const out = []
  for (const entry of [...(Array.isArray(previous) ? previous : []), ...(Array.isArray(next) ? next : [])]) {
    const id = catalogEntryId(entry)
    if (id === '') continue
    const index = indexes.get(id)
    if (index === undefined) {
      indexes.set(id, out.length)
      out.push(entry)
    } else {
      out[index] = mergeCatalogEntry(out[index], entry, { stale })
    }
  }
  return out
}

// Model entries of a CLI's plain listing command output (`agy models` style):
// one model per line, the id first, its display name after a tab or spacing.
// Header and progress lines have no id-shaped first token and drop out.
export function parseModelListing(stdout) {
  const entries = []
  const seen = new Set()
  for (const raw of String(stdout ?? '').split(/\r?\n/u)) {
    // A listing printed for a terminal may carry color; the id is read uncolored.
    // eslint-disable-next-line no-control-regex
    const trimmed = raw.replace(/\x1b\[[0-9;]*m/gu, '').trim()
    if (trimmed === '') continue
    const match = /^(\S+)(?:[\t ]{2,}|\t)(.+)$/u.exec(trimmed) ?? /^(\S+)$/u.exec(trimmed)
    if (match === null) continue
    const id = match[1]
    // Model ids carry a digit or a separator; a word alone is a header or noise.
    if (!/^[\w][\w./-]*$/u.test(id) || !/[\d._-]/u.test(id) || seen.has(id)) continue
    seen.add(id)
    entries.push({ modelId: id, name: (match[2] ?? '').trim() || id })
  }
  return entries
}

// The probe reply plus the CLI's own listing entries merged into one evidence set:
// variant ids either source knows count as variant evidence for the parse.
function mergeModelEvidence(reply, listingEntries = []) {
  if (!Array.isArray(listingEntries) || listingEntries.length === 0) return reply ?? {}
  const availableModels = [...(reply?.models?.availableModels ?? [])]
  const seen = new Set(availableModels.map(entry => String(entry?.modelId ?? entry?.id ?? '')))
  for (const entry of listingEntries) {
    const id = String(entry?.modelId ?? entry?.id ?? '')
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    availableModels.push(entry)
  }
  return { ...reply, models: { ...reply?.models, availableModels } }
}

// The catalog one probe's evidence describes. Base models come from the model
// config's options when the CLI lists them; `models.availableModels` is variant
// evidence: an entry `<base>-<level>` proves that base serves that thinking level.
// The config and the variants can disagree when the CLI answered mid-build (#2145),
// so variant families the config does not list become bases of their own (when the
// family shows at least two levels, which tells a real tier suffix from a trailing
// word of the model's own name), and a concrete entry neither config nor family
// explains is listed as itself.
const normalizeThoughtOptions = options => (options ?? []).map(entry => ({
  id: String(entry.id ?? entry.value ?? entry.name),
  name: String(entry.name ?? entry.id ?? entry.value),
  ...(entry.description ? { description: String(entry.description) } : {}),
}))

export function modelsFromProbe(probe, { modelScopedThoughtLevels, modelThoughtOptions } = {}) {
  const option = configOptionsOf(probe?.configOptions ?? [], 'model')
  const available = probe?.models?.availableModels ?? []
  const thought = configOptionsOf(probe?.configOptions ?? [], 'thought_level')
  const thoughtOptions = normalizeThoughtOptions(thought?.options)
  const configBases = (option?.options ?? []).map(entry => ({ id: String(entry.id ?? entry.value ?? entry.name), name: String(entry.name ?? entry.id ?? entry.value) }))
  if (modelScopedThoughtLevels && option !== undefined) {
    return configBases.map((model) => {
      const options = modelThoughtOptions?.get(model.id)
      const efforts = sortEfforts(model.id === option.currentValue ? thoughtOptions : normalizeThoughtOptions(options))
      return efforts.length === 0 ? model : { ...model, reasoning: { efforts } }
    })
  }
  const thoughtById = new Map(thoughtOptions.map(entry => [entry.id, entry]))
  const vocabulary = [...new Set([...EFFORT_ORDER, ...thoughtOptions.map(entry => entry.id)])]
  const effortOf = id => thoughtById.get(id) ?? { id, name: EFFORT_NAMES[id] ?? id }

  // Group the available entries that end in a known level token by their base id.
  const groups = new Map() // baseId -> Map(tierId -> entry)
  const groupOf = (baseId) => {
    let group = groups.get(baseId)
    if (group === undefined) {
      group = new Map()
      groups.set(baseId, group)
    }
    return group
  }
  const entries = available.map((entry) => {
    const id = String(entry.modelId ?? entry.id ?? entry.name)
    // Entries synthesized only to attach observed efforts (not CLI-listed
    // availableModels) keep exact-ID effort lookups but never participate in
    // `<base>-<tier>` suffix grouping, so separate selectable models such as
    // `example` and `example-high` never invent levels for each other.
    const synthetic = entry?._meta?.[SYNTHETIC_BASE_ENTRY] === true
    const tier = synthetic ? undefined : tierSuffixOf(id, vocabulary)
    if (tier !== undefined && id.length > tier.length + 1) groupOf(id.slice(0, -(tier.length + 1))).set(tier, entry)
    return { entry, id, synthetic, tier, baseId: tier === undefined ? undefined : id.slice(0, -(tier.length + 1)) }
  })

  // A catalog entry's own level list (the CLI's native per-model
  // `_meta.reasoningEfforts`, or evidence DS Bot observed), normalized
  // weak-to-strong: the CLI's own order is never trusted. An explicit empty
  // list is evidence the model has no levels and comes back as null; a missing
  // list is no evidence at all and comes back undefined.
  const nativeLevelsOf = (id) => {
    const own = entries.find(item => item.id === id)?.entry?._meta?.reasoningEfforts
    if (!Array.isArray(own)) return undefined
    const efforts = sortEfforts(own.map((entry) => {
      const raw = typeof entry === 'string' ? entry : (entry?.id ?? entry?.value ?? entry?.name)
      const effortId = String(raw ?? '').trim()
      const label = typeof entry === 'string' ? effortId : String(entry?.name ?? entry?.label ?? raw ?? '').trim()
      return {
        id: effortId,
        name: label || effortId,
        ...(typeof entry === 'object' && entry?.description ? { description: String(entry.description) } : {}),
      }
    }).filter(entry => entry.id !== ''))
    return efforts.length > 0 ? efforts : null
  }
  // Variant tiers and the entry's own list both count as evidence: a catalog
  // entry that carries native efforts alongside its <base>-<tier> variants must
  // not lose either side. The union is weak-to-strong by effort id, each id once.
  const unionEfforts = (variantTiers, own) => {
    if (own === undefined || own === null) return variantTiers
    const merged = [...variantTiers]
    const known = new Set(merged.map(effort => effort.id))
    for (const effort of own) if (!known.has(effort.id)) merged.push(effort)
    return sortEfforts(merged)
  }
  // A variant family's native evidence can sit on any of its entries: the base
  // id itself, or attached to one concrete variant (<base>-<tier>) — folding
  // the family must not drop either side. An explicit empty list anywhere is
  // evidence of its own and contributes nothing to the union.
  const familyNativeOf = (baseId) => {
    const seen = new Map()
    let found = false
    const collect = (own) => {
      if (own === undefined || own === null) return
      found = true
      for (const effort of own) if (!seen.has(effort.id)) seen.set(effort.id, effort)
    }
    collect(nativeLevelsOf(baseId))
    const group = groups.get(baseId)
    if (group !== undefined) for (const tier of group.keys()) collect(nativeLevelsOf(`${baseId}-${tier}`))
    return found ? sortEfforts([...seen.values()]) : undefined
  }

  const configIds = new Set(configBases.map(base => base.id))
  const variantMode = configBases.some(base => groups.has(base.id))
  if (!variantMode) {
    // No evidence this CLI publishes one id per level. A model's own level list
    // wins over the session-wide one — Grok's availableModels carry
    // `_meta.reasoningEfforts` (descending, and per model: grok-4.5 has no xhigh),
    // which the shared option cannot say. An explicit empty list is evidence the
    // model has no levels; only a missing list may use the shared option.
    const ownLevelsOf = model => nativeLevelsOf(model.id)
    const shared = sortEfforts(thoughtOptions)
    const baseModels = configBases.length > 0
      ? configBases
      : entries.map(({ entry, id }) => ({ id, name: String(entry.name ?? id) }))
    return baseModels.map((model) => {
      const own = ownLevelsOf(model)
      const efforts = own === undefined ? (shared.length > 0 ? shared : undefined) : own ?? undefined
      return efforts === undefined ? model : { ...model, reasoning: { efforts } }
    })
  }

  const consumed = new Set()
  const tiersOf = (baseId) => {
    const group = groups.get(baseId)
    if (group === undefined) return []
    for (const tier of group.keys()) consumed.add(`${baseId}-${tier}`)
    return vocabulary.filter(tier => group.has(tier)).map(effortOf)
  }
  const out = configBases.map((model) => {
    // Leave defaultEffort unset so a Bot without a chosen level keeps the CLI's default.
    const efforts = unionEfforts(tiersOf(model.id), familyNativeOf(model.id))
    return efforts.length > 0 ? { ...model, reasoning: { efforts } } : model
  })

  // A variant family the config does not list at all: the CLI's own model ids,
  // collapsed to their base so a pick reaches it the way the config entries do.
  for (const [baseId, group] of groups) {
    if (configIds.has(baseId) || group.size < 2) continue
    // The config already lists this family's variants explicitly: it serves
    // the concrete tier ids as models of their own, so collapsing them into a
    // base id would synthesize an entry the CLI does not offer — and would
    // re-derive the pruned synthetic base in a mixed catalog (#2564).
    let explicit = true
    for (const tier of group.keys()) {
      if (!configIds.has(`${baseId}-${tier}`)) { explicit = false; break }
    }
    if (explicit) continue
    for (const tier of group.keys()) consumed.add(`${baseId}-${tier}`)
    const first = group.values().next().value
    const stripped = String(first?.name ?? '').replace(/\s*\([^()]*\)\s*$/u, '').trim()
    out.push({
      id: baseId,
      name: stripped !== '' ? stripped : baseId,
      reasoning: { efforts: unionEfforts(vocabulary.filter(tier => group.has(tier)).map(effortOf), familyNativeOf(baseId)) },
    })
  }

  // Whatever is left over is a concrete model of its own (a single-level model
  // whose id happens to end in a level word, or a variant of a family too thin
  // to read). It is listed as itself, with its own native levels when it carries
  // them, rather than dropped.
  for (const { entry, id, synthetic } of entries) {
    if (synthetic || consumed.has(id) || configIds.has(id)) continue
    const own = nativeLevelsOf(id)
    out.push(own !== undefined && own !== null ? { id, name: String(entry.name ?? id), reasoning: { efforts: own } } : { id, name: String(entry.name ?? id) })
  }

  const seen = new Set()
  return out.filter((model) => {
    if (seen.has(model.id)) return false
    seen.add(model.id)
    return true
  })
}

function serversFor(mcp, mode = 'http') {
  if (mcp === undefined || mode === 'none') return []
  if (mode === 'stdio') {
    return [{
      name: MCP_SERVER,
      command: process.execPath,
      args: [stdioBridgePath()],
      env: [
        { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
        { name: 'DSBOT_MCP_URL', value: mcp.url },
        { name: 'DSBOT_MCP_TOKEN', value: mcp.token },
      ],
    }]
  }
  return [{ type: 'http', name: MCP_SERVER, url: mcp.url, headers: [{ name: 'Authorization', value: `Bearer ${mcp.token}` }] }]
}

// ACP has no standard field for the MCP server of a call, so each CLI marks it
// differently: provider/server fields in input/_meta, permissionRule, or name prefixes.
const ownToolCall = (call) => {
  const input = inputOf(call)
  const args = call?.args !== null && typeof call?.args === 'object' ? call.args : {}
  const name = String(call?.name ?? call?.toolName ?? '')
  return input.providerIdentifier === MCP_SERVER
    || input.serverName === MCP_SERVER
    || input.mcpServer === MCP_SERVER
    || call?._meta?.mcpServer === MCP_SERVER
    || call?._meta?.serverName === MCP_SERVER
    || String(call?._meta?.['cognition.ai/toolName'] ?? '').startsWith(`mcp__${MCP_SERVER}__`)
    || String(call?._meta?.['cognition.ai/permissionRule'] ?? '').startsWith(`mcp__${MCP_SERVER}__`)
    || name.startsWith(`mcp__${MCP_SERVER}__`)
    || name.startsWith(`mcp_${MCP_SERVER}_`)
    || name.startsWith(`${MCP_SERVER}__`)
    || name.startsWith(`${MCP_SERVER}:`)
    || name.startsWith(`${MCP_SERVER}/`)
    || (name === 'call_mcp_tool' && (input.ServerName === MCP_SERVER || args.ServerName === MCP_SERVER))
}
const ANONYMOUS_MCP_TITLE = /^mcp(?:\s*:\s*tool)?$/i
// Cursor opens an MCP call as an empty placeholder (`MCP: tool`) and names the
// provider only in a follow-up tool_call_update; defer activity until identity arrives.
const isAnonymousMcpPlaceholder = (call) => {
  if (ownToolCall(call)) return false
  const title = typeof call?.title === 'string' ? call.title.trim() : ''
  if (!ANONYMOUS_MCP_TITLE.test(title)) return false
  if (call?.name !== undefined || call?.toolName !== undefined) return false
  if (Object.keys(inputOf(call)).length > 0) return false
  if ((call?.locations?.length ?? 0) > 0) return false
  const meta = call?._meta
  if (meta !== null && typeof meta === 'object' && (
    meta.mcpServer !== undefined
    || meta.serverName !== undefined
    || meta['cognition.ai/toolName'] !== undefined
    || meta['cognition.ai/permissionRule'] !== undefined
  )) return false
  return true
}
const configOptionKey = option => option?.category ?? option?.id
const configOptionsOf = (options, category) => options.find(option => configOptionKey(option) === category)
const currentModelOf = (options) => {
  if (!Array.isArray(options)) return undefined
  const value = configOptionsOf(options, 'model')?.currentValue
  if (value === undefined || value === null) return undefined
  const id = scalarValueOf(value).trim()
  return id === '' ? undefined : id
}
const isCompleteConfigSnapshot = options => Array.isArray(options)
  && configOptionsOf(options, 'model') !== undefined
  && configOptionsOf(options, 'mode') !== undefined

function contextModelOf(configOptions, sessionConfig) {
  if (!Array.isArray(configOptions) || configOptions.length === 0) return undefined
  if (configOptionsOf(configOptions, 'thought_level') === undefined || configOptionsOf(configOptions, 'model') !== undefined) return undefined
  const sessionModel = configOptionsOf(Array.isArray(sessionConfig) ? sessionConfig : [], 'model')
  const id = scalarValueOf(sessionModel?.currentValue).trim()
  if (id === '') return undefined
  const own = (sessionModel?.options ?? []).find(entry => optionValueOf(entry) === id)
  return { id, name: optionNameOf(own ?? id) }
}

function captureConfigOrder(session) {
  const configGen = session.configGeneration ?? 0
  const categoryGens = new Map(session.configGenerations)
  const modelChangeGen = session.modelChangeGeneration ?? 0
  const thoughtModelGens = new Map(session.thoughtGenerationsByModel)
  const sentModel = currentModelOf(session.configOptions)
  return () => {
    const currentModel = currentModelOf(session.configOptions)
    return {
      wholeStale: (session.configGeneration ?? 0) > configGen,
      isCategoryStale: key => key !== undefined && (session.configGenerations?.get(key) ?? 0) > (categoryGens.get(key) ?? 0),
      modelChangedSinceSend: (session.modelChangeGeneration ?? 0) > modelChangeGen
        || (sentModel !== undefined && currentModel !== undefined && currentModel !== sentModel),
      isThoughtStaleForModel: modelId => (session.thoughtGenerationsByModel?.get(modelId) ?? 0) > (thoughtModelGens.get(modelId) ?? 0)
        || (currentModel === undefined && (session.thoughtGenerationsByModel?.get('') ?? 0) > (thoughtModelGens.get('') ?? 0)),
    }
  }
}

function mergeConfigOptions(previous, incoming, { complete = isCompleteConfigSnapshot(incoming) } = {}) {
  if (!Array.isArray(incoming) || incoming.length === 0) return previous
  if (complete || !Array.isArray(previous) || previous.length === 0) return incoming
  const replacements = new Map()
  const anonymous = []
  for (const option of incoming) {
    const key = configOptionKey(option)
    if (key === undefined) anonymous.push(option)
    else replacements.set(key, option)
  }
  const prevModel = currentModelOf(previous)
  const incomingModel = currentModelOf(incoming)
  // `thought_level` is coupled to the active model: a partial update that
  // switches to another model without supplying `thought_level` drops the
  // previous model's thinking levels instead of carrying them across models.
  const dropPriorThought = incomingModel !== undefined
    && prevModel !== undefined
    && incomingModel !== prevModel
    && !replacements.has('thought_level')
  const seen = new Set()
  const merged = []
  for (const option of previous) {
    const key = configOptionKey(option)
    if (dropPriorThought && key === 'thought_level') continue
    if (key !== undefined && replacements.has(key)) {
      if (!seen.has(key)) {
        seen.add(key)
        merged.push(replacements.get(key))
      }
    } else {
      merged.push(option)
    }
  }
  for (const [key, option] of replacements) {
    if (!seen.has(key)) merged.push(option)
  }
  return [...merged, ...anonymous]
}

function applyReplyConfig(current, replyOptions, { wholeStale = false, isCategoryStale, modelChangedSinceSend = false, isThoughtStaleForModel } = {}) {
  if (!Array.isArray(replyOptions) || replyOptions.length === 0) {
    return { sessionConfig: current, replyConfig: replyOptions, rememberConfig: replyOptions, anyCategoryStale: false }
  }
  if (wholeStale) {
    return { sessionConfig: current, replyConfig: Array.isArray(current) ? current : replyOptions, rememberConfig: replyOptions, anyCategoryStale: true }
  }
  const complete = isCompleteConfigSnapshot(replyOptions)
  const currentModel = currentModelOf(current)
  const replyModel = currentModelOf(replyOptions)
  const modelStale = isCategoryStale?.('model') === true
  const replyChangesModel = !modelStale
    && replyModel !== undefined
    && currentModel !== undefined
    && replyModel !== currentModel
  // `model` and `thought_level` are coupled:
  // - When this reply advances to a different model, its `thought_level` (or
  //   absence of one) belongs to the new model, so an intervening notice for
  //   the old model's `thought_level` must neither discard nor backfill it.
  // - When a newer notice already superseded `model` with another model, this
  //   reply's `thought_level` belongs to the old model and is stale too.
  // - When a model-only notice already confirmed this reply's own model
  //   without supplying `thought_level` for it, the reply's `thought_level`
  //   still applies unless a newer notice explicitly updated `thought_level`
  //   for that same model.
  // - A thought-only reply whose model is unknown is stale if `thought_level`
  //   was explicitly updated or if the session's model changed while in flight.
  const isOptionStale = (key) => {
    if (key === undefined) return false
    if (key === 'thought_level') {
      if (replyChangesModel) return false
      if (replyModel !== undefined) {
        if (modelStale && currentModel !== undefined && replyModel !== currentModel) return true
        if (isThoughtStaleForModel !== undefined) return isThoughtStaleForModel(replyModel) === true
        return isCategoryStale?.('thought_level') === true
      }
      return isCategoryStale?.('thought_level') === true || modelChangedSinceSend === true
    }
    return isCategoryStale?.(key) === true
  }
  const fresh = []
  const staleKeys = new Set()
  for (const option of replyOptions) {
    const key = configOptionKey(option)
    if (isOptionStale(key)) staleKeys.add(key)
    else fresh.push(option)
  }
  const modelMismatched = modelStale && (replyModel === undefined || replyModel !== currentModel)
  if (complete) {
    const keptStale = []
    for (const option of (Array.isArray(current) ? current : [])) {
      const key = configOptionKey(option)
      if (key !== undefined && isOptionStale(key)) {
        keptStale.push(option)
      }
    }
    if (keptStale.length === 0 && staleKeys.size === 0) {
      return { sessionConfig: replyOptions, replyConfig: replyOptions, rememberConfig: replyOptions, anyCategoryStale: false }
    }
    const combined = [...fresh, ...keptStale]
    // When `model` was superseded by a newer partial notice for another model,
    // `combined` splices this reply's non-model categories with that notice's
    // model; pass only `fresh` to remember() so it never masquerades as a
    // complete clearing snapshot for the newer model.
    const rememberConfig = modelMismatched ? fresh : combined
    return { sessionConfig: combined, replyConfig: combined, rememberConfig, anyCategoryStale: true }
  }
  const sessionConfig = fresh.length > 0 ? mergeConfigOptions(current, fresh, { complete: false }) : current
  if (staleKeys.size === 0) {
    return { sessionConfig, replyConfig: replyOptions, rememberConfig: replyOptions, anyCategoryStale: false }
  }
  const currentByKey = new Map()
  for (const option of (Array.isArray(current) ? current : [])) {
    const key = configOptionKey(option)
    if (key !== undefined) currentByKey.set(key, option)
  }
  const replyConfig = [...fresh]
  for (const key of staleKeys) {
    const live = currentByKey.get(key)
    if (live !== undefined) replyConfig.push(live)
  }
  const rememberConfig = modelMismatched ? fresh : replyConfig
  return { sessionConfig, replyConfig, rememberConfig, anyCategoryStale: true }
}
const textOf = content => (Array.isArray(content) ? content : [content]).filter(block => block?.type === 'text').map(block => block.text).join('')
const planText = entries => (entries ?? []).map(entry => `- ${entry.content ?? entry.title ?? ''}`).join('\n')
const mergeCall = (known, update) => ({
  ...known,
  ...Object.fromEntries(Object.entries(update).filter(([key, value]) => key !== 'sessionUpdate' && value !== undefined && value !== null)),
  ...(known?._meta !== null && typeof known?._meta === 'object' && update?._meta !== null && typeof update?._meta === 'object'
    ? { _meta: { ...known._meta, ...update._meta } }
    : {}),
})
const callOf = (session, toolCall) => mergeCall(toolCall?.toolCallId === undefined ? undefined : session.toolCalls.get(toolCall.toolCallId), toolCall ?? {})
// ACP tool kinds that change files or run something.
const CHANGE_KINDS = new Set(['edit', 'delete', 'move', 'execute'])
const VERBS = { read: 'Read', edit: 'Edit', delete: 'Delete', move: 'Move', search: 'Search', execute: 'Run', think: 'Think', fetch: 'Fetch' }
const inputOf = call => (call?.rawInput !== null && typeof call?.rawInput === 'object' ? call.rawInput : {})
const callInputOf = (call) => {
  const raw = inputOf(call)
  if (Object.keys(raw).length > 0) return raw
  return call?.args !== null && typeof call?.args === 'object' ? call.args : {}
}
const toolNameOf = call => String(call?.name ?? call?.toolName ?? call?._meta?.['cognition.ai/toolName'] ?? '').trim()
const firstText = (...values) => values.find(value => typeof value === 'string' && value.trim() !== '')?.trim()
const clipText = (text, max = 120) => {
  const oneLine = String(text ?? '').replace(/\s+/g, ' ').trim()
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine
}
const EXPLICIT_SUBAGENT_TOOL = /^(?:invoke_subagent|subagent(?:_fork)?|spawn_(?:sub)?agent)$/i
const GENERIC_SUBAGENT_TOOL = /^(?:agent|task)$/i
const ASYNC_SUBAGENT_TOOL = /^invoke_subagent$/i
const isSwarmSpawn = (name, input) => /^swarm$/i.test(name) && String(input.action ?? '').toLowerCase() === 'add'
const hasSubagentInput = (input) => firstText(input.Role, input.role, input.TypeName, input.type_name, input.subagent_type, input.subagentType, input.Prompt, input.prompt) !== undefined
const isSubagentCall = (call) => {
  if (ownToolCall(call)) return false
  const name = toolNameOf(call)
  const input = callInputOf(call)
  if (EXPLICIT_SUBAGENT_TOOL.test(name)) return true
  if (GENERIC_SUBAGENT_TOOL.test(name)) return hasSubagentInput(input)
  if (/^run_workflow$/i.test(name)) return firstText(input.Description, input.description, input.ScriptPath, input.Script) !== undefined
  return isSwarmSpawn(name, input)
}
const isAsyncSubagentCall = (call) => {
  if (ownToolCall(call)) return false
  const name = toolNameOf(call)
  if (ASYNC_SUBAGENT_TOOL.test(name)) return true
  return isSwarmSpawn(name, callInputOf(call))
}
const isSubagentClearCall = (call) => {
  const name = toolNameOf(call)
  if (!/^manage_subagents$/i.test(name)) return false
  return /^kill_?all$/i.test(String(callInputOf(call).Action ?? callInputOf(call).action ?? '').trim())
}
const subagentLabel = (call) => {
  const name = toolNameOf(call)
  const input = callInputOf(call)
  const role = firstText(input.Role, input.role, input.name, input.Name)
  if (role !== undefined) return clipText(role, 48)
  const kind = firstText(input.TypeName, input.type_name, input.subagent_type, input.subagentType, input.type)
  if (kind !== undefined) return clipText(kind, 48)
  if (/^run_workflow$/i.test(name)) {
    const desc = firstText(input.Description, input.description)
    return desc !== undefined ? clipText(desc, 48) : 'workflow'
  }
  return ''
}
const describeSubagentCall = (call) => {
  const name = toolNameOf(call)
  const input = callInputOf(call)
  const role = firstText(input.Role, input.role, input.name, input.Name)
  const kind = firstText(input.TypeName, input.type_name, input.subagent_type, input.subagentType, input.type)
  const summary = firstText(input.Description, input.description, input.brief, input.Prompt, input.prompt)
  if (/^run_workflow$/i.test(name)) {
    return summary ? `Subagent workflow: ${clipText(summary)}` : 'Subagent workflow'
  }
  const tag = role && kind && role.toLowerCase() !== kind.toLowerCase()
    ? `${clipText(role, 48)} · ${clipText(kind, 32)}`
    : (role ? clipText(role, 48) : kind ? clipText(kind, 32) : '')
  const head = tag ? `Subagent (${tag})` : 'Subagent'
  return summary ? `${head}: ${clipText(summary)}` : head
}
const waitingSubagentStatus = (turn) => {
  const count = turn?.asyncSubagents?.size ?? 0
  if (count === 0) return undefined
  if (count > 1) return `Waiting on ${count} subagents`
  const [label] = turn.asyncSubagents.values()
  return label ? `Waiting on subagent · ${label}` : 'Waiting on subagent'
}
// One line a person can act on: what kind of action, on what.
export const describeCall = (call) => {
  if (isSubagentCall(call)) return describeSubagentCall(call)
  const input = inputOf(call)
  const command = input.command ?? input.cmd ?? input.CommandLine
  const target = typeof command === 'string' ? `\`${command.length > 160 ? `${command.slice(0, 157)}…` : command}\``
    : (call.locations ?? []).map(location => location?.path).filter(Boolean).join(', ')
      || input.path || input.file_path || input.Path || input.TargetFile || input.url || input.query || input.pattern || ''
  const verb = VERBS[call.kind]
  const title = typeof call.title === 'string' && call.title.trim() !== '' ? call.title.trim() : undefined
  const rawTarget = String(target).replaceAll('`', '')
  if (title !== undefined && (target === '' || (title.includes(rawTarget) && (verb === undefined || title !== rawTarget)))) return title
  if (verb !== undefined && target !== '') return `${verb} ${target}`
  return [title ?? verb ?? 'Use a tool', target].filter(Boolean).join(': ')
}
// What the card adds under its one-line action: the call's other inputs, one
// per line; what the action line already says is not repeated.
const detailText = (call, action = '') => {
  const lines = Object.entries(inputOf(call))
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)])
    .filter(([, value]) => !action.includes(value))
    .map(([key, value]) => `${key}: ${value}`)
  const paths = (call.locations ?? []).map(location => location?.path).filter(path => path && !action.includes(path))
  if (paths.length > 0) lines.push(paths.join(', '))
  return lines.join('\n').slice(0, 4_000)
}
const positiveInt = value => (Number.isSafeInteger(value) && value > 0 ? value : undefined)
// A prompt's usage. Some CLIs fold cached input into inputTokens (Devin: totalTokens is
// inputTokens + outputTokens), while others (Antigravity) count cachedReadTokens apart.
export const usageOf = (usage, calls) => {
  if (typeof usage?.inputTokens !== 'number' && typeof usage?.outputTokens !== 'number') return undefined
  const read = usage.cachedReadTokens ?? 0
  const write = usage.cachedWriteTokens ?? 0
  const input = usage.inputTokens ?? 0
  const output = usage.outputTokens ?? 0
  const separate = typeof usage.totalTokens === 'number' && read + write > 0 && usage.totalTokens >= input + read + write + output
  const resolvedCalls = positiveInt(calls) ?? positiveInt(usage.calls)
  return {
    inputTokens: !separate && read + write <= input ? input - read - write : input,
    outputTokens: output,
    ...(read > 0 ? { cacheReadTokens: read } : {}),
    ...(write > 0 ? { cacheWriteTokens: write } : {}),
    ...(usage.thoughtTokens ? { reasoningTokens: usage.thoughtTokens } : {}),
    ...(resolvedCalls !== undefined && resolvedCalls > 1 ? { calls: resolvedCalls } : {}),
  }
}
const compactionStatus = status => (status === 'completed' ? 'completed' : status === 'started' || status === 'in_progress' ? 'started' : 'failed')
