import { createHash } from 'node:crypto'
import { BUILTIN_CAPABILITIES } from './catalog-skills.js'
import { encodeUrlComponent, externalSecretMetaDigest } from './secrets.js'
import { matchSecretRefs } from './secret-refs.js'
import { serviceOf } from './services.js'
import { createMcpClientLoader } from './mcp-client-loader.js'
import { own } from './store.js'
import { activeTasksOf, isMissingSessionError } from './threads.js'

const NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const SECRET_REFERENCE = /\$\{DSH_SECRET_([A-Z][A-Z0-9_]*)\}|\$DSH_SECRET_([A-Z][A-Z0-9_]*)/g
const ENSURE_TIMEOUT_MS = 15_000
const STARTUP_BOT_CONCURRENCY = 4
const PREPARE_CONCURRENCY = 4
const MOUNT_CONCURRENCY = 4

const replaceSecretReferences = (raw, resolveName) =>
  String(raw).replace(SECRET_REFERENCE, (_match, braced, bare) => resolveName(braced ?? bare))

const sanitizeSecretSegment = (raw) => String(raw ?? '')
  .replace(/[^A-Za-z0-9_]+/g, '_')
  .replace(/_+/g, '_')
  .replace(/^_+|_+$/g, '')
  .toUpperCase()

function referencedSecretNames(item) {
  const names = new Set()
  const scan = (raw) => {
    if (typeof raw !== 'string') return
    for (const match of raw.matchAll(SECRET_REFERENCE)) names.add(match[1] ?? match[2])
  }
  if (item?.kind === 'mcp') {
    if (item.transport === 'stdio') {
      for (const arg of item.args ?? []) scan(arg)
      for (const val of Object.values(item.env ?? {})) scan(val)
    } else {
      scan(item.url)
      for (const val of Object.values(item.headers ?? {})) scan(val)
    }
  }
  return names
}

// Connector ids are reserved: a capability named like one would collide with
// its mcp__<id>__* tool prefix. The connectors module registers its ids here.
export const CONNECTOR_IDS = new Set(['github', 'mail', 'x'])
export function validateCapabilityName(value, reserved = CONNECTOR_IDS) {
  const name = String(value ?? '').trim()
  if (name.length > 32 || !NAME.test(name) || name === 'github' || reserved.has(name)) {
    throw new Error('Use a capability name with lowercase letters, digits, and single hyphens; connector names are reserved.')
  }
  return name
}

export function expandCapabilityNames(capabilities, library) {
  const expanded = new Set()
  for (const name of capabilities ?? []) {
    const item = own(library, name)
    if (!item) throw new Error(`No capability named ${name}.`)
    if (item.kind === 'pack') {
      for (const childName of item.items ?? []) {
        const child = own(library, childName)
        if (!child || !['mcp', 'skill'].includes(child.kind)) throw new Error(`Pack ${name} refers to an unavailable capability ${childName}.`)
        expanded.add(childName)
      }
    } else if (item.kind === 'mcp' || item.kind === 'skill') {
      expanded.add(name)
    } else {
      throw new Error(`Capability ${name} has an unknown kind.`)
    }
  }
  return expanded
}

// Saved items shadow a built-in of the same name, so an older saved capability keeps working;
// a built-in pack then leaves that name out instead of loading the saved item in its place.
export function mergeCapabilityLibrary(savedItems) {
  const saved = savedItems ?? {}
  const merged = { ...BUILTIN_CAPABILITIES, ...saved }
  for (const item of Object.values(BUILTIN_CAPABILITIES)) {
    if (item.kind !== 'pack' || Object.hasOwn(saved, item.name) || !item.items.some(child => Object.hasOwn(saved, child))) continue
    merged[item.name] = { ...item, items: item.items.filter(child => !Object.hasOwn(saved, child)) }
  }
  return merged
}

// The edit-permission rules as pure functions so `editCheck` inside `install` and the
// learning review share one source of truth and cannot drift: when a skill's update
// proposal passes review but the write here refuses it, the approval card can never be
// settled and blocks every later pass for that Bot (#3294).
// Whether Bots other than `botId` use the capability: attached directly, or through a
// pack they hold that references it. `library` is the merged built-in and saved map.
export const capabilityUsedByOthers = ({ bots, library }, name, botId) => Object.values(bots ?? {}).some(bot => bot.id !== botId
  && [...(bot.capabilities ?? []), ...(bot.packs ?? [])].some((attached) => {
    const item = own(library, attached)
    return attached === name || (item?.kind === 'pack' && (item.items ?? []).includes(name))
  }))
// Why `botId` cannot change or delete `item`: 'missing' when absent, 'builtin' for
// read-only built-ins, 'creator' when only its creator or a Main Bot may, or 'shared'
// when another Bot uses it, so only a Main Bot may. undefined means edit is allowed.
export const capabilityEditBlocker = ({ isMain, bots, library }, item, botId) => {
  if (!item) return 'missing'
  if (item.builtin === true) return 'builtin'
  if (isMain(botId)) return undefined
  if (typeof botId !== 'string' || botId === '' || item.createdBy !== botId) return 'creator'
  if (capabilityUsedByOthers({ bots, library }, item.name, botId)) return 'shared'
  return undefined
}
// The same permission `editCheck` + `builtinOnly` enforce at write time, as a pure
// check the learning review asks before proposing an update a Bot could never approve (#3294).
export const canBotEditCapability = ({ isMain, bots, savedItems }, name, botId) => {
  const key = String(name ?? '')
  const saved = savedItems ?? {}
  if (Object.hasOwn(BUILTIN_CAPABILITIES, key) && !Object.hasOwn(saved, key)) return false
  const item = own(saved, key)
  if (item === undefined) return false
  return capabilityEditBlocker({ isMain, bots, library: mergeCapabilityLibrary(saved) }, item, botId) === undefined
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const isUnapprovedStdio = candidate => candidate?.kind === 'mcp' && candidate.transport === 'stdio' && candidate.approved !== true
const canonicalJson = value => {
  if (Array.isArray(value)) {
    return `[${value.map(entry => (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol' ? 'null' : canonicalJson(entry))).join(',')}]`
  }
  if (value && typeof value === 'object') {
    if (typeof value.toJSON === 'function') return canonicalJson(value.toJSON())
    const entries = Object.keys(value)
      .sort()
      .flatMap(key => {
        const entry = value[key]
        if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') return []
        return [`${JSON.stringify(key)}:${canonicalJson(entry)}`]
      })
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value)
}
const canonicalHeaders = headers => {
  const grouped = new Map()
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') continue
    const lower = key.toLowerCase()
    let values = grouped.get(lower)
    if (!values) grouped.set(lower, values = [])
    values.push(value)
  }
  return [...grouped.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}
const canonicalItemForKey = item => (item?.kind === 'mcp' && item.transport !== 'stdio'
  ? { ...item, headers: canonicalHeaders(item.headers) }
  : item)
const mountSpecFor = item => {
  if (!item) return null
  if (item.kind === 'skill') {
    return { kind: 'skill', name: item.name, description: item.description, content: item.content }
  }
  if (item.kind === 'mcp') {
    const ownedSecrets = Array.isArray(item.ownedSecrets) ? [...new Set(item.ownedSecrets)].sort() : []
    if (item.transport === 'stdio') {
      return {
        kind: 'mcp',
        name: item.name,
        transport: 'stdio',
        approved: item.approved === true,
        command: item.command,
        args: item.args ?? [],
        env: item.env ?? {},
        ownedSecrets,
      }
    }
    return {
      kind: 'mcp',
      name: item.name,
      transport: 'streamable-http',
      url: item.url,
      headers: canonicalHeaders(item.headers),
      ownedSecrets,
    }
  }
  return item
}
const strings = value => {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error('Arguments must be a list of text values.')
  return [...value]
}
const stringMap = (value, label) => {
  if (value === undefined) return {}
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || Object.values(value).some(item => typeof item !== 'string')) throw new Error(`${label} must contain text values.`)
  return Object.fromEntries(Object.entries(value))
}

export function install(rt) {
  const { ctx, state } = rt
  const agents = new Map()
  // Mounted fibers live in each Agent's own context, so they outlive this plugin unless
  // its cleanup disposes them; a strong map keeps them reachable for that.
  const mounts = new Map()
  // One reconcile chain per Agent: a slow MCP server holds up only its own Agent.
  const chains = new WeakMap()
  const queued = new WeakSet()
  const activeReconciles = new WeakSet()
  const reconcileStalled = new WeakSet()
  const sessionStatuses = new Map()
  const loaded = new Map()
  const pendingDrops = new Map()
  const frozenCatalogs = new Map()
  let statusesCache
  let statusesKey
  let scheduled = null
  let syncLoadingSecrets = 0
  let secretRevision = 0
  let stopped = false
  let startupTelemetry = null
  let activeStartupMetrics = null
  const stopWaiters = new Set()
  const preparations = new WeakMap()
  const mountAttempts = new WeakMap()
  const inflightMounts = new WeakMap()
  const activeMountTasks = new WeakMap()
  const agentGenerations = new WeakMap()
  const agentReleaseWaiters = new WeakMap()
  const inflightDrainWaiters = new WeakMap()
  const agentBgSlots = new WeakMap()
  let nextMountAttempt = 0
  let nextAgentGeneration = 0
  const isAgentTracked = (agent, sessionId = agent?.session?.id) =>
    !stopped && typeof sessionId === 'string' && agents.get(sessionId)?.deref() === agent
  const bumpAgentGeneration = agent => {
    if (agent) agentGenerations.set(agent, ++nextAgentGeneration)
  }
  const addWeakWaiter = (map, agent, fn) => {
    let set = map.get(agent)
    if (!set) map.set(agent, set = new Set())
    set.add(fn)
    return () => {
      set.delete(fn)
      if (set.size === 0 && map.get(agent) === set) map.delete(agent)
    }
  }
  const notifyWeakWaiters = (map, agent) => {
    if (!agent) return
    const set = map.get(agent)
    if (!set) return
    map.delete(agent)
    for (const fn of set) fn()
  }
  const addAgentReleaseWaiter = (agent, fn) => addWeakWaiter(agentReleaseWaiters, agent, fn)
  const notifyAgentReleased = agent => notifyWeakWaiters(agentReleaseWaiters, agent)
  const addInflightDrainWaiter = (agent, generation, fn) => {
    let byGen = inflightDrainWaiters.get(agent)
    if (!byGen) inflightDrainWaiters.set(agent, byGen = new Map())
    let set = byGen.get(generation)
    if (!set) byGen.set(generation, set = new Set())
    set.add(fn)
    return () => {
      set.delete(fn)
      if (set.size === 0 && byGen.get(generation) === set) byGen.delete(generation)
      if (byGen.size === 0 && inflightDrainWaiters.get(agent) === byGen) inflightDrainWaiters.delete(agent)
    }
  }
  const notifyInflightDrain = (agent, generation) => {
    if (!agent) return
    const byGen = inflightDrainWaiters.get(agent)
    const set = byGen?.get(generation)
    if (!set) return
    byGen.delete(generation)
    if (byGen.size === 0 && inflightDrainWaiters.get(agent) === byGen) inflightDrainWaiters.delete(agent)
    for (const fn of set) fn()
  }
  const beginMountAttempt = (agent, name) => {
    let attempts = mountAttempts.get(agent)
    if (!attempts) mountAttempts.set(agent, attempts = new Map())
    const token = ++nextMountAttempt
    attempts.set(name, token)
    return token
  }
  const isMountAttemptCurrent = (agent, name, token) => mountAttempts.get(agent)?.get(name) === token
  const invalidateMountAttempt = (agent, name) => {
    mountAttempts.get(agent)?.delete(name)
  }
  const hasActiveMountTasks = (agent, generation = agentGenerations.get(agent)) => {
    const tasks = activeMountTasks.get(agent)
    if (!tasks) return false
    for (const task of tasks) {
      if (generation === undefined || task.generation === generation) return true
    }
    return false
  }
  const addActiveMountTask = (agent, entry) => {
    let tasks = activeMountTasks.get(agent)
    if (!tasks) activeMountTasks.set(agent, tasks = new Set())
    tasks.add(entry)
  }
  const removeActiveMountTask = (agent, entry) => {
    const tasks = activeMountTasks.get(agent)
    if (!tasks || !tasks.delete(entry)) return
    if (tasks.size === 0) activeMountTasks.delete(agent)
    if (!hasActiveMountTasks(agent, entry.generation)) notifyInflightDrain(agent, entry.generation)
  }
  const hasTimedOutInflightMounts = agent => {
    const byName = inflightMounts.get(agent)
    if (!byName) return false
    for (const entry of byName.values()) {
      if (entry.timedOut) return true
    }
    return false
  }
  const clearSettledTimedOutState = agent => {
    if (hasTimedOutInflightMounts(agent)) return
    const preparation = preparations.get(agent)
    if (preparation?.retained) preparations.delete(agent)
    if (!activeReconciles.has(agent) && !queued.has(agent)) reconcileStalled.delete(agent)
  }
  const deleteInflightMount = (agent, name, expected) => {
    const byName = inflightMounts.get(agent)
    if (!byName) return
    if (expected !== undefined && byName.get(name) !== expected) return
    if (!byName.delete(name)) return
    const drained = byName.size === 0
    if (drained) inflightMounts.delete(agent)
    clearSettledTimedOutState(agent)
  }
  const startupSessions = new Map()
  const visibleSessions = new Map()
  const beginVisibleCapabilities = (sessionId) => {
    if (stopped || !sessionId) return () => {}
    visibleSessions.set(sessionId, (visibleSessions.get(sessionId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (visibleSessions.get(sessionId) ?? 0) - 1
      if (next > 0) visibleSessions.set(sessionId, next)
      else visibleSessions.delete(sessionId)
    }
  }
  const inflightResolutions = new Map()

  const redact = value => (typeof rt.redactSecrets === 'function' ? rt.redactSecrets(String(value)) : String(value))
  const positiveInt = (value, fallback) => {
    if (value == null || value === '') return fallback
    const num = Number(value)
    return Number.isFinite(num) && num >= 1 ? Math.floor(num) : fallback
  }
  const ensureTimeoutMs = () => {
    const raw = rt.capabilityEnsureTimeoutMs
    if (raw == null || raw === '') return ENSURE_TIMEOUT_MS
    const num = Number(raw)
    return Number.isFinite(num) && num >= 0 ? num : ENSURE_TIMEOUT_MS
  }
  const startupConcurrency = () => positiveInt(rt.capabilityStartupConcurrency ?? rt.capabilityConcurrency, STARTUP_BOT_CONCURRENCY)
  const prepareConcurrency = () => positiveInt(rt.capabilityPrepareConcurrency ?? rt.capabilityConcurrency, PREPARE_CONCURRENCY)
  const mountConcurrency = () => positiveInt(rt.capabilityMountConcurrency ?? rt.capabilityConcurrency, MOUNT_CONCURRENCY)
  const runBounded = async (items, limit, worker, shouldStop) => {
    const list = [...items]
    if (list.length === 0) return
    const width = Math.max(1, Math.min(list.length, limit))
    let index = 0
    const next = async () => {
      while (!stopped && !shouldStop?.() && index < list.length) {
        const item = list[index++]
        await worker(item)
      }
    }
    await Promise.all(Array.from({ length: width }, next))
  }
  const createLimiter = (getLimit) => {
    let active = 0
    const waiters = []
    const drain = () => {
      const limit = getLimit()
      while (!stopped && active < limit && waiters.length > 0) {
        const waiter = waiters.shift()
        if (waiter.done) continue
        waiter.done = true
        active += 1
        waiter.grant()
      }
    }
    const makeRelease = () => {
      let released = false
      return () => {
        if (released) return
        released = true
        active = Math.max(0, active - 1)
        drain()
      }
    }
    const acquire = () => {
      if (stopped) return { promise: Promise.resolve(null), cancel: () => {}, isCancelled: () => true }
      if (active < getLimit()) {
        active += 1
        const release = makeRelease()
        let cancelled = false
        return {
          promise: Promise.resolve(release),
          cancel: () => {
            if (cancelled) return
            cancelled = true
            release()
          },
          isCancelled: () => cancelled,
        }
      }
      let cancel = () => {}
      let cancelled = false
      const promise = new Promise(resolve => {
        let grantedRelease = null
        const waiter = { done: false, grant: null, resolveNull: null }
        const finishNull = () => {
          cancelled = true
          if (waiter.done) {
            grantedRelease?.()
            return
          }
          waiter.done = true
          stopWaiters.delete(onStop)
          const idx = waiters.indexOf(waiter)
          if (idx !== -1) waiters.splice(idx, 1)
          resolve(null)
        }
        const onStop = () => finishNull()
        cancel = () => finishNull()
        waiter.resolveNull = () => {
          stopWaiters.delete(onStop)
          resolve(null)
        }
        waiter.grant = () => {
          stopWaiters.delete(onStop)
          grantedRelease = makeRelease()
          resolve(grantedRelease)
        }
        stopWaiters.add(onStop)
        waiters.push(waiter)
      })
      return { promise, cancel, isCancelled: () => cancelled }
    }
    const cancelAll = () => {
      while (waiters.length > 0) {
        const waiter = waiters.shift()
        if (waiter.done) continue
        waiter.done = true
        waiter.resolveNull?.()
      }
      active = 0
    }
    return { acquire, cancelAll }
  }
  const foregroundLimiter = createLimiter(prepareConcurrency)
  // Timed-out queued foreground preparations spill into this bounded pool so a
  // timeout burst neither blocks healthy foreground callers nor bypasses concurrency limits.
  const backgroundLimiter = createLimiter(startupConcurrency)
  const raceWithTimeout = (promise, timeoutMs, { signal, agent } = {}) => {
    if (stopped) return Promise.resolve('stopped')
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'))
    return new Promise((resolve, reject) => {
      let settled = false
      let timer
      let removeReleaseWaiter
      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        stopWaiters.delete(onStop)
        removeReleaseWaiter?.()
        removeReleaseWaiter = undefined
        signal?.removeEventListener?.('abort', onAbort)
      }
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        cleanup()
        fn(value)
      }
      const onStop = () => finish(resolve, 'stopped')
      const onAbort = () => finish(reject, signal.reason ?? new Error('Aborted'))
      stopWaiters.add(onStop)
      if (agent) removeReleaseWaiter = addAgentReleaseWaiter(agent, onStop)
      signal?.addEventListener?.('abort', onAbort, { once: true })
      timer = setTimeout(() => finish(resolve, 'timeout'), timeoutMs)
      promise.then(
        value => finish(resolve, value === 'timeout' || value === 'replaced' ? value : 'completed'),
        error => finish(reject, error),
      )
    })
  }
  const raceWithStop = promise => {
    if (stopped) return Promise.resolve(undefined)
    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        stopWaiters.delete(onStop)
        fn(value)
      }
      const onStop = () => finish(resolve, undefined)
      stopWaiters.add(onStop)
      promise.then(
        value => finish(resolve, value),
        error => finish(reject, error),
      )
    })
  }

  const library = () => mergeCapabilityLibrary(state.capabilities?.items)
  const builtinOnly = name => Object.hasOwn(BUILTIN_CAPABILITIES, name) && !Object.hasOwn(state.capabilities?.items ?? {}, name)
  const catalogOnlyIn = names => [...names].filter(builtinOnly)
  // One mutation at a time: every writer snapshots state, awaits a save and
  // rolls back on failure, so two mutations racing unserialized would let the
  // later one snapshot the first one's speculative (uncommitted, possibly
  // rolled-back) state — or its rollback clobber the first one's committed
  // change. `rt.save()` serializes the disk write but not the memory mutation
  // around it (#2576).
  let mutationQueue = Promise.resolve()
  const serializeMutation = (operation) => {
    const run = mutationQueue.then(() => operation())
    mutationQueue = run.catch(() => {})
    return run
  }
  // Stage -> snapshot -> revert happens synchronously inside store.js's serialized
  // write step so concurrent `rt.save()` callers and live readers never observe or
  // flush uncommitted capability mutations (#2576). Test doubles whose `rt.save()`
  // ignores `stage`/`commit` still commit cleanly after `rt.save` resolves.
  const commitMutation = async ({ apply, rollback }) => {
    let applied = false
    const stage = () => {
      if (applied) return rollback
      applied = true
      apply()
      return () => {
        if (!applied) return
        applied = false
        rollback()
      }
    }
    const commit = () => {
      if (!applied) {
        applied = true
        apply()
      }
    }
    try {
      await rt.save({ required: true, stage, commit })
    } catch (error) {
      if (applied) {
        applied = false
        rollback()
      }
      throw error
    }
    commit()
  }
  const ensureLibrary = () => {
    state.capabilities ??= { items: {} }
    state.capabilities.items ??= {}
    return state.capabilities.items
  }
  const writeCheck = () => {
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) throw new Error(readOnly)
  }
  const usedByOthers = (name, botId) => capabilityUsedByOthers({ bots: state.bots, library: library() }, name, botId)
  const editBlocker = (item, botId) => capabilityEditBlocker({ isMain: id => rt.isMain(id), bots: state.bots, library: library() }, item, botId)
  // A creator that is not a Main Bot could otherwise rewrite what a Main Bot runs.
  const editCheck = (item, botId, verb) => {
    const blocker = editBlocker(item, botId)
    if (blocker === 'creator') throw new Error(`Only ${item.createdBy ? 'its creator or a Main Bot' : 'a Main Bot'} can ${verb} ${item.name}.`)
    if (blocker === 'shared') throw new Error(`Another Bot uses ${item.name}, so only a Main Bot can ${verb} it.`)
  }
  const buildItemInput = (body, { botId, ui }) => {
    const name = validateCapabilityName(body.name)
    const kind = body.kind
    if (!['mcp', 'skill', 'pack'].includes(kind)) throw new Error('Choose an MCP server, skill, or pack.')
    if (builtinOnly(name)) throw new Error(`${name} is a built-in DS Bot capability and cannot be changed. Save a copy under another name.`)
    const items = ensureLibrary()
    const previous = own(items, name)
    if (previous && !ui) editCheck(previous, botId, 'change')
    if (previous && previous.kind !== kind) throw new Error('A capability cannot change its kind. Delete it and save a new one.')
    const now = Date.now()
    const item = {
      name,
      kind,
      description: String(body.description ?? '').trim().slice(0, 2000),
      createdBy: previous?.createdBy ?? (ui ? null : botId),
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    }
    if (kind === 'mcp') {
      const transport = body.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
      if (transport === 'stdio') {
        const command = String(body.command ?? '').trim()
        if (command === '') throw new Error('Enter a command for the MCP server.')
        const args = strings(body.args)
        const env = stringMap(body.env, 'Environment variables')
        const changed = !previous || previous.kind !== 'mcp' || previous.transport !== 'stdio'
          || previous.command !== command || !same(previous.args ?? [], args) || !same(previous.env ?? {}, env)
        Object.assign(item, { transport, command, args, env, approved: ui ? true : changed ? false : previous.approved === true })
      } else {
        const url = String(body.url ?? '').trim()
        try {
          const parsed = new URL(url)
          if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error()
        } catch { throw new Error('Enter a valid HTTP or HTTPS URL.') }
        Object.assign(item, { transport, url, headers: stringMap(body.headers, 'Headers'), approved: true })
      }
    } else if (kind === 'skill') {
      item.content = String(body.content ?? '').trim()
    } else {
      const names = [...new Set(strings(body.items))]
      for (const childName of names) {
        const child = own(library(), childName)
        if (!child || !['mcp', 'skill'].includes(child.kind)) throw new Error(`Packs can include only saved MCP servers and skills. ${childName} is not one.`)
      }
      const builtins = catalogOnlyIn(names)
      const alwaysOn = Object.values(state.bots ?? {}).find(bot => bot.capabilities?.includes(name))
      if (builtins.length > 0 && alwaysOn) throw new Error(`${builtins.join(', ')} can be loaded only from the Catalog, and ${name} is Always on for ${alwaysOn.name ?? alwaysOn.id}. Switch it to In catalog first.`)
      item.items = names
    }
    return { item, previous }
  }
  const replaceSecretRefsInText = (text, secretNamesByRef) => {
    let out = String(text ?? '')
    for (const [ref] of matchSecretRefs(out)) {
      const secretName = secretNamesByRef.get(ref)
      if (secretName !== undefined) {
        out = out.replaceAll(ref, `\${DSH_SECRET_${secretName}}`)
      }
    }
    return out
  }
  const consumeSecretRefsInBody = async (body, { botId }) => {
    if (!body || body.kind !== 'mcp' || !botId) return { body, createdSecrets: [] }
    const capName = String(body.name ?? '').trim() || 'mcp'
    const transport = body.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
    // 1. Collect all unique secret-ref handles in active transport fields BEFORE consuming any.
    /** @type {Map<string, { hex: string, field: string }>} */
    const refMeta = new Map()
    const collectFromText = (raw, field) => {
      if (typeof raw !== 'string') return
      for (const [ref, hex] of matchSecretRefs(raw)) {
        if (!refMeta.has(ref)) refMeta.set(ref, { hex, field })
      }
    }
    if (transport === 'stdio') {
      if (Array.isArray(body.args)) {
        for (let i = 0; i < body.args.length; i += 1) collectFromText(body.args[i], `ARG_${i}`)
      }
      if (body.env && typeof body.env === 'object' && !Array.isArray(body.env)) {
        for (const [key, val] of Object.entries(body.env)) collectFromText(val, key)
      }
    } else {
      collectFromText(body.url, 'URL')
      if (body.headers && typeof body.headers === 'object' && !Array.isArray(body.headers)) {
        for (const [key, val] of Object.entries(body.headers)) collectFromText(val, key)
      }
    }
    if (refMeta.size === 0) return { body, createdSecrets: [] }
    if (typeof rt.secrets?.consumeRefs !== 'function' && typeof rt.secrets?.consumeRef !== 'function') {
      throw new Error('Secret references can only be consumed by a Bot.')
    }
    if (rt.secretStoreStatus?.().locked) {
      throw new Error('The secrets store is locked. Unlock it to use secret references.')
    }

    // 2. Atomically validate and consume every handle in one batch so a bad/expired
    //    handle never destroys sibling valid handles.
    const uniqueRefs = [...refMeta.keys()]
    const resolvedValues = typeof rt.secrets.consumeRefs === 'function'
      ? await rt.secrets.consumeRefs(uniqueRefs, { botId })
      : new Map(await Promise.all(uniqueRefs.map(async ref => [ref, await rt.secrets.consumeRef(ref, { botId })])))

    // 3. Store each resolved value in host-only scope [] and rewrite fields using braced
    //    `${DSH_SECRET_<NAME>}` placeholders so adjacent uppercase/underscore suffixes stay unambiguous.
    const secretNamesByRef = new Map()
    const createdSecrets = []
    try {
      const capPart = sanitizeSecretSegment(capName) || 'MCP'
      for (const [ref, { hex, field }] of refMeta.entries()) {
        const fieldPart = sanitizeSecretSegment(field) || 'VALUE'
        const suffix = hex.slice(0, 8).toUpperCase()
        const prefix = `CAP_${capPart}_${fieldPart}`.replace(/_+/g, '_').slice(0, 55).replace(/_+$/, '')
        const secretName = `${prefix}_${suffix}`
        await rt.secretEndpoint('secret-set', {
          name: secretName,
          value: resolvedValues.get(ref),
          purpose: `${capName} MCP capability`,
          scope: [],
        })
        secretNamesByRef.set(ref, secretName)
        createdSecrets.push(secretName)
      }
    } catch (error) {
      for (const secretName of createdSecrets) {
        await rt.secretEndpoint('secret-delete', { name: secretName }).catch(() => {})
      }
      throw error
    }

    const next = { ...body }
    if (transport === 'stdio') {
      if (Array.isArray(next.args)) {
        next.args = next.args.map(arg => (typeof arg === 'string' ? replaceSecretRefsInText(arg, secretNamesByRef) : arg))
      }
      if (next.env && typeof next.env === 'object' && !Array.isArray(next.env)) {
        next.env = Object.fromEntries(
          Object.entries(next.env).map(([key, val]) => [key, typeof val === 'string' ? replaceSecretRefsInText(val, secretNamesByRef) : val]),
        )
      }
    } else {
      if (typeof next.url === 'string') {
        next.url = replaceSecretRefsInText(next.url, secretNamesByRef)
      }
      if (next.headers && typeof next.headers === 'object' && !Array.isArray(next.headers)) {
        next.headers = Object.fromEntries(
          Object.entries(next.headers).map(([key, val]) => [key, typeof val === 'string' ? replaceSecretRefsInText(val, secretNamesByRef) : val]),
        )
      }
    }
    return { body: next, createdSecrets }
  }
  const capabilitySave = async (body, options = {}) => serializeMutation(async () => {
    await rt.load()
    writeCheck()
    const input = body ?? {}
    // Validate the full capability payload BEFORE consuming any one-time secret-ref handles.
    buildItemInput(input, options)
    const { body: resolvedBody, createdSecrets } = await consumeSecretRefsInBody(input, options)
    let item
    let nextOwned = []
    // `previous` is re-read here, inside the serialized section and after the
    // secret-ref consumption awaited: the snapshot the dry-run validation took
    // before that await is not the state this write commits against.
    let previous
    try {
      writeCheck()
      ;({ item, previous } = buildItemInput(resolvedBody, options))
      const referenced = referencedSecretNames(item)
      const keptOwned = (previous?.ownedSecrets ?? []).filter(secretName => referenced.has(secretName))
      nextOwned = [...new Set([...keptOwned, ...createdSecrets])]
      if (nextOwned.length > 0) item.ownedSecrets = nextOwned
      // A save the store skips (read-only mid-flight) or fails must surface here
      // without exposing uncommitted edits to concurrent `rt.save()` callers (#2576).
      await commitMutation({
        apply: () => { ensureLibrary()[item.name] = item },
        rollback: () => {
          const lib = ensureLibrary()
          if (lib[item.name] === item) {
            if (previous !== undefined) lib[item.name] = previous
            else delete lib[item.name]
          }
        },
      })
    } catch (error) {
      for (const secretName of createdSecrets) {
        await rt.secretEndpoint('secret-delete', { name: secretName }).catch(() => {})
      }
      throw error
    }
    for (const stale of previous?.ownedSecrets ?? []) {
      if (!nextOwned.includes(stale)) {
        await rt.secretEndpoint('secret-delete', { name: stale }).catch(() => {})
      }
    }
    return item
  })
  const capabilityDelete = async (name, { botId, ui } = {}) => serializeMutation(async () => {
    await rt.load()
    writeCheck()
    if (builtinOnly(String(name ?? ''))) throw new Error(`${name} is a built-in DS Bot capability and cannot be deleted. Detach it from a Bot instead.`)
    const items = ensureLibrary()
    const item = own(items, String(name ?? ''))
    if (!item) throw new Error(`No capability named ${name}.`)
    if (!ui) editCheck(item, botId, 'delete')
    let snapshot
    await commitMutation({
      apply: () => {
        const lib = ensureLibrary()
        const packBefore = new Map()
        const packAfter = new Map()
        const botBefore = new Map()
        const botAfter = new Map()
        delete lib[item.name]
        for (const pack of Object.values(lib)) if (pack.kind === 'pack') {
          packBefore.set(pack, pack.items)
          pack.items = (pack.items ?? []).filter(child => child !== item.name)
          packAfter.set(pack, pack.items)
        }
        for (const bot of Object.values(state.bots)) {
          botBefore.set(bot, [bot.capabilities, bot.packs])
          bot.capabilities = (bot.capabilities ?? []).filter(attached => attached !== item.name)
          bot.packs = (bot.packs ?? []).filter(attached => attached !== item.name)
          botAfter.set(bot, [bot.capabilities, bot.packs])
        }
        snapshot = { lib, packBefore, packAfter, botBefore, botAfter }
      },
      rollback: () => {
        if (!snapshot) return
        const { lib, packBefore, packAfter, botBefore, botAfter } = snapshot
        if (own(lib, item.name) === undefined) lib[item.name] = item
        for (const [pack, before] of packBefore) {
          if (pack.items === packAfter.get(pack)) pack.items = before
        }
        for (const [bot, [capabilities, packs]] of botBefore) {
          const after = botAfter.get(bot)
          if (bot.capabilities === after?.[0]) bot.capabilities = capabilities
          if (bot.packs === after?.[1]) bot.packs = packs
        }
      },
    })
    for (const owned of item.ownedSecrets ?? []) {
      await rt.secretEndpoint('secret-delete', { name: owned }).catch(() => {})
    }
    return true
  })
  // Called with the Bot being deleted, after it left the team. The shared list belongs to
  // the user, so only a local MCP this Bot added, nobody approved and no other Bot or pack
  // uses goes: no one is left to ask for it, and approving it would start a server for no one.
  // Anything a pack lists stays.
  const dropOrphanCapabilities = (bot) => serializeMutation(async () => {
    await rt.load()
    const items = ensureLibrary()
    const packed = name => Object.values(items).some(item => item.kind === 'pack' && (item.items ?? []).includes(name))
    const dropped = []
    for (const name of new Set([...(bot.capabilities ?? []), ...(bot.packs ?? [])])) {
      const item = own(items, name)
      if (item === undefined || item.kind !== 'mcp' || item.transport !== 'stdio' || item.approved === true) continue
      if (item.createdBy !== bot.id || usedByOthers(name, bot.id) || packed(name)) continue
      dropped.push(item)
    }
    if (dropped.length === 0) return undefined
    // Detection and deletion share this mutation queue with attach/detach: an
    // attach already writing commits first and then counts as another user, or
    // the orphan delete commits first and the later attach revalidates and fails.
    await commitMutation({
      apply: () => {
        const lib = ensureLibrary()
        for (const item of dropped) if (lib[item.name] === item) delete lib[item.name]
      },
      rollback: () => {
        const lib = ensureLibrary()
        for (const item of dropped) if (own(lib, item.name) === undefined) lib[item.name] = item
      },
    })
    const droppedSecrets = dropped.flatMap(item => item.ownedSecrets ?? [])
    if (droppedSecrets.length === 0) return undefined
    return Promise.allSettled(
      droppedSecrets.map(name => rt.secretEndpoint('secret-delete', { name }).catch(() => {})),
    )
  })
  // Validation, existence/permission checks, mutation, and persistence all run inside
  // the same serialized critical section so concurrent delete + attach can never leave
  // a dangling attachment in state.json (#2576).
  const applyAttachment = async (bot, name, attached, mode = 'always') => {
    if (!['always', 'catalog'].includes(mode)) throw new Error('Capability mode must be always or catalog.')
    if (attached && mode !== 'catalog' && builtinOnly(name)) throw new Error(`${name} is a built-in Catalog capability: attach it with mode catalog, and the Bot loads it with use_pack when a task needs it.`)
    const builtins = attached && mode !== 'catalog' ? catalogOnlyIn(expandCapabilityNames([name], library())) : []
    if (builtins.length > 0) throw new Error(`${name} includes the built-in Catalog skill ${builtins.join(', ')}: attach it with mode catalog, and the Bot loads it with use_pack when a task needs it.`)
    const hadCapabilities = Object.hasOwn(bot, 'capabilities')
    const hadPacks = Object.hasOwn(bot, 'packs')
    const prevCapabilities = bot.capabilities
    const prevPacks = bot.packs
    const beforeCapabilities = prevCapabilities ?? []
    const beforePacks = prevPacks ?? []
    const wasEmpty = beforeCapabilities.length === 0
    const nextCapabilities = beforeCapabilities.filter(entry => entry !== name)
    const nextPacks = beforePacks.filter(entry => entry !== name)
    if (attached) (mode === 'catalog' ? nextPacks : nextCapabilities).push(name)
    // Nothing changed: identical tier contents in the same order. No save either —
    // a no-op detach must not claim success, and a no-op save must not freeze the
    // caller into thinking a write it needed has landed.
    const changed = JSON.stringify(beforeCapabilities) !== JSON.stringify(nextCapabilities) || JSON.stringify(beforePacks) !== JSON.stringify(nextPacks)
    if (changed) {
      await commitMutation({
        apply: () => {
          bot.capabilities = nextCapabilities
          bot.packs = nextPacks
        },
        rollback: () => {
          if (bot.capabilities === nextCapabilities) {
            if (hadCapabilities) bot.capabilities = prevCapabilities
            else delete bot.capabilities
          }
          if (bot.packs === nextPacks) {
            if (hadPacks) bot.packs = prevPacks
            else delete bot.packs
          }
        },
      })
    }
    const capabilities = bot.capabilities ?? []
    const packs = bot.packs ?? []
    // Packs still attached to this Bot whose items include the detached name:
    // the capability stays mounted through the always-on ones, or stays
    // available through the catalog-only ones — the caller must disclose both
    // instead of reporting a clean detach (#2576).
    const inherited = entry => {
      if (entry === name) return false
      const pack = own(library(), entry)
      return pack?.kind === 'pack' && (pack.items ?? []).includes(name)
    }
    const inheritedVia = attached ? [] : [...new Set(capabilities)].filter(inherited)
    const inheritedViaCatalog = attached ? [] : [...new Set(packs)].filter(inherited)
    if (wasEmpty && capabilities.length > 0) {
      await trackBotAgents(bot)
      void scheduleReconcile()
    }
    return { capabilities, packs, changed, inheritedVia, inheritedViaCatalog }
  }
  const changeAttachment = async (endpoint, { name, bot: targetRef, mode }, callerId) => serializeMutation(async () => {
    await rt.load()
    writeCheck()
    const caller = rt.botOf(callerId)
    if (!caller) throw new Error('Only Bots on the team can change capabilities.')
    const target = targetRef ? rt.findBot(targetRef) : caller
    if (!target) throw new Error(`No Bot named ${targetRef}.`)
    if (target.id !== caller.id && target.private === true) throw new Error('Other Bots cannot change a private Bot’s capabilities.')
    if (target.id !== caller.id && !rt.isMain(callerId)) throw new Error('Only a Main Bot can change another Bot’s capabilities.')
    const item = own(library(), String(name ?? ''))
    if (!item) throw new Error(`No capability named ${name}.`)
    const result = await applyAttachment(target, item.name, endpoint === 'attach', mode)
    return { bot: target.name, attached: endpoint === 'attach', changed: result.changed, inheritedVia: result.inheritedVia, inheritedViaCatalog: result.inheritedViaCatalog }
  })

  const statusSet = (botId, itemName, sessionId, status) => {
    statusesCache = undefined
    let byItem = sessionStatuses.get(botId)
    if (!byItem) sessionStatuses.set(botId, byItem = new Map())
    let bySession = byItem.get(itemName)
    if (!bySession) byItem.set(itemName, bySession = new Map())
    bySession.set(sessionId, status)
  }
  const clearStatus = (botId, itemName, sessionId) => {
    statusesCache = undefined
    const byItem = sessionStatuses.get(botId)
    const bySession = byItem?.get(itemName)
    bySession?.delete(sessionId)
    if (bySession?.size === 0) byItem.delete(itemName)
    if (byItem?.size === 0) sessionStatuses.delete(botId)
  }
  const clearSession = sessionId => {
    statusesCache = undefined
    for (const [botId, byItem] of sessionStatuses) {
      for (const [name, bySession] of byItem) {
        bySession.delete(sessionId)
        if (bySession.size === 0) byItem.delete(name)
      }
      if (byItem.size === 0) sessionStatuses.delete(botId)
    }
  }
  const aggregateStatusValues = (values) => {
    if (values.some(status => status.state === 'error')) return values.find(status => status.state === 'error')
    if (values.some(status => status.state === 'needs-approval')) return { state: 'needs-approval' }
    if (values.some(status => status.state === 'connecting')) return { state: 'connecting' }
    return values.length > 0 ? { state: 'ready' } : undefined
  }
  const statusFor = (botId, name, allowedSessions) => {
    const bySession = sessionStatuses.get(botId)?.get(name)
    if (!bySession || bySession.size === 0) return undefined
    if (allowedSessions === undefined) return aggregateStatusValues([...bySession.values()])
    const values = []
    for (const [sessionId, status] of bySession) {
      if (allowedSessions.has(sessionId)) values.push(status)
    }
    return aggregateStatusValues(values)
  }
  const statusesForBot = (bot, lib, allowedSessions) => {
    const statuses = {}
    const caps = bot.capabilities
    if (Array.isArray(caps)) {
      for (let j = 0; j < caps.length; j += 1) {
        const name = caps[j]
        const item = own(lib, name)
        if (!item) continue
        if (item.kind !== 'pack') {
          const status = statusFor(bot.id, name, allowedSessions)
          if (status) statuses[name] = status
          continue
        }
        const children = (item.items ?? []).map(child => statusFor(bot.id, child, allowedSessions)).filter(Boolean)
        const status = children.find(status => status.state === 'error')
          ?? children.find(status => status.state === 'needs-approval')
          ?? children.find(status => status.state === 'connecting')
          ?? children[0]
        if (status) statuses[name] = status
      }
    }
    return statuses
  }
  const capabilityStatusesView = (allowedSessionsByBot) => {
    // The unfiltered view is shared and cached for the user UI; callers must not mutate it.
    // Peer tool views pass a Map<botId, Set<sessionId>> so hidden room/task sessions never
    // leak into another Bot's status aggregation.
    const lib = library()
    const bots = Object.values(state.bots)
    if (allowedSessionsByBot instanceof Map) {
      const result = {}
      for (let i = 0; i < bots.length; i += 1) {
        const bot = bots[i]
        if (!allowedSessionsByBot.has(bot.id)) continue
        const allowed = allowedSessionsByBot.get(bot.id)
        result[bot.id] = statusesForBot(bot, lib, allowed instanceof Set ? allowed : new Set(allowed ?? []))
      }
      return result
    }
    let key = `${bots.length}`
    for (let i = 0; i < bots.length; i += 1) {
      const bot = bots[i]
      const caps = bot.capabilities
      key += `\0${bot.id}`
      if (Array.isArray(caps) && caps.length > 0) {
        key += `:${caps.length}`
        for (let j = 0; j < caps.length; j += 1) {
          const name = caps[j]
          const item = own(lib, name)
          key += `\x01${name}\x02${item?.kind ?? ''}`
          if (item?.kind === 'pack' && Array.isArray(item.items)) {
            key += `\x03${item.items.join(',')}`
          }
        }
      }
    }
    if (statusesCache && statusesKey === key) return statusesCache
    const result = {}
    for (let i = 0; i < bots.length; i += 1) {
      const bot = bots[i]
      result[bot.id] = statusesForBot(bot, lib)
    }
    statusesKey = key
    statusesCache = result
    return result
  }
  const libraryView = () => Object.values(library()).map(item => ({
    ...item,
    ...(item.env ? { env: { ...item.env } } : {}),
    ...(item.headers ? { headers: { ...item.headers } } : {}),
    ...(item.items ? { items: [...item.items] } : {}),
    ...(item.ownedSecrets ? { ownedSecrets: [...item.ownedSecrets] } : {}),
  }))

  const loadMcpPlugin = createMcpClientLoader(ctx, { unavailableError: 'This DSH cannot load MCP servers.' })
  function secretFor(name, botId, item) {
    const owned = Array.isArray(item?.ownedSecrets) && item.ownedSecrets.includes(name)
    const value = (rt.canUseSecret(name, botId) || owned) ? rt.secretValue(name) : undefined
    if (value === undefined) throw new Error(`Secret ${name} is missing or unavailable for this Bot.`)
    return value
  }
  function resolveValues(values, botId, item) {
    const resolved = {}
    for (const [key, raw] of Object.entries(values ?? {})) {
      resolved[key] = replaceSecretReferences(raw, name => secretFor(name, botId, item))
    }
    return resolved
  }
  const resolveUrl = (url, botId, item) => replaceSecretReferences(url, name => encodeUrlComponent(secretFor(name, botId, item)))
  const resolveList = (list, botId, item) => (list ?? []).map(raw => replaceSecretReferences(raw, name => secretFor(name, botId, item)))
  const configFor = (item, botId) => {
    if (item.kind === 'skill') return { name: item.name, description: item.description, content: item.content }
    if (item.transport === 'stdio') return { transport: 'stdio', serverName: item.name, command: item.command, args: resolveList(item.args, botId, item), env: resolveValues(item.env, botId, item), failOnStartupError: true }
    return { transport: 'streamable-http', serverName: item.name, url: resolveUrl(item.url, botId, item), headers: resolveValues(item.headers, botId, item), failOnStartupError: true }
  }
  // Disposal can race the host unloading the agent scope this mount registered its
  // tools into: calling the unregister after the fiber is gone throws INACTIVE_EFFECT.
  // DSH ends the whole host process on an unhandled rejection, so one throwing
  // unregister must neither escape nor keep the fiber disposal from running.
  const disposeMount = async mount => {
    if (mount) {
      mount.active = false
      for (const unregister of mount.registrations) {
        try { unregister() } catch (error) { rt.warn('ds-bot: dropping the %s registration in %s failed: %s', mount.name ?? '?', mount.sessionId ?? '?', error?.message ?? error) }
      }
    }
    if (mount?.fiber) await Promise.resolve().then(() => mount.fiber.dispose()).catch(() => {})
  }
  const reusableInflightMount = (agent, bot, name, item = own(library(), name)) => {
    if (!item) return undefined
    const existing = inflightMounts.get(agent)?.get(name)
    if (!existing) return undefined
    if (!isMountAttemptCurrent(agent, name, existing.attempt)) return undefined
    if (existing.connectionKey !== connectionKeyFor(item, bot?.id)) return undefined
    return existing
  }
  const refreshInflightSnapshot = (entry, item, botId) => {
    const nextSnapshotKey = mountSnapshotKeyFor(item, botId)
    if (entry.snapshotKey !== nextSnapshotKey) entry.snapshotKey = nextSnapshotKey
    return entry
  }
  const mountOne = (agent, bot, agentMounts, name, generation = agentGenerations.get(agent)) => {
    const sessionId = agent.session.id
    if (!isAgentTracked(agent, sessionId) || mounts.get(agent) !== agentMounts || agentGenerations.get(agent) !== generation) {
      return Promise.resolve()
    }
    const item = own(library(), name)
    if (!item) {
      invalidateMountAttempt(agent, name)
      deleteInflightMount(agent, name)
      return Promise.resolve()
    }
    try {
      if (!desiredFor(agent, botOfSession(sessionId)).has(name)) {
        invalidateMountAttempt(agent, name)
        deleteInflightMount(agent, name)
        return Promise.resolve()
      }
    } catch {
      return Promise.resolve()
    }
    const existing = reusableInflightMount(agent, bot, name, item)
    if (existing) {
      refreshInflightSnapshot(existing, item, bot?.id)
      return existing.promise
    }
    const startSecretRevision = secretRevision
    const startSpecKey = mountSpecKeyFor(item)
    const attempt = beginMountAttempt(agent, name)
    const entry = {
      connectionKey: connectionKeyFor(item, bot?.id),
      snapshotKey: mountSnapshotKeyFor(item, bot?.id),
      attempt,
      generation,
      timedOut: false,
      promise: null,
    }
    let byName = inflightMounts.get(agent)
    if (!byName) inflightMounts.set(agent, byName = new Map())
    const previousEntry = byName.get(name)
    byName.set(name, entry)
    if (previousEntry && preparations.get(agent)?.retained) preparations.delete(agent)
    const run = async () => {
      addActiveMountTask(agent, entry)
      try {
        const isAttemptCurrent = () => isMountAttemptCurrent(agent, name, attempt)
        const isStale = () => !isAgentTracked(agent, sessionId) || mounts.get(agent) !== agentMounts || agentGenerations.get(agent) !== generation
        const isSuperseded = () => isStale() || !isAttemptCurrent()
        const isSameMountItem = candidate => Boolean(candidate) && mountSpecKeyFor(candidate) === startSpecKey
        const desiredStillIncludes = () => {
          try {
            return desiredFor(agent, botOfSession(sessionId)).has(name)
          } catch {
            return false
          }
        }
        const drop = async expected => {
          if (expected === undefined) return
          const mount = agentMounts.get(name)
          if (mount !== expected) return
          agentMounts.delete(name)
          await disposeMount(mount)
        }
        let activeItem = item
        if (isUnapprovedStdio(activeItem)) {
          const previous = agentMounts.get(name)
          if (previous !== undefined) await drop(previous)
          const currentItem = own(library(), name)
          if (isSuperseded() || !isSameMountItem(currentItem) || !isUnapprovedStdio(currentItem) || !desiredStillIncludes()) return
          statusSet(bot.id, name, sessionId, { state: 'needs-approval' })
          return
        }
        if (activeItem.kind === 'mcp' && typeof rt.resolveExternalForBot === 'function') {
          const secretNames = referencedSecretNames(activeItem)
          if (secretNames.size > 0) {
            await rt.resolveExternalForBot(bot.id, { names: secretNames }).catch(() => {})
            if (isSuperseded()) return
            const currentItem = own(library(), name)
            if (!isSameMountItem(currentItem) || isUnapprovedStdio(currentItem) || !desiredStillIncludes()) return
            activeItem = currentItem
            if (secretRevision === startSecretRevision) {
              entry.connectionKey = connectionKeyFor(currentItem, bot.id)
              entry.snapshotKey = mountSnapshotKeyFor(currentItem, bot.id)
            }
          }
        }
        let config
        try {
          config = configFor(activeItem, bot.id)
        } catch (error) {
          const previous = agentMounts.get(name)
          if (previous !== undefined) await drop(previous)
          const currentItem = own(library(), name)
          if (isSuperseded() || !isSameMountItem(currentItem) || isUnapprovedStdio(currentItem) || !desiredStillIncludes()) return
          statusSet(bot.id, name, sessionId, { state: 'error', error: redact(error.message).slice(0, 300) })
          return
        }
        const configKeyValue = config.transport === 'streamable-http'
          ? { ...config, headers: canonicalHeaders(config.headers) }
          : config
        const key = `${name}:${createHash('sha256').update(canonicalJson(configKeyValue)).digest('hex')}`
        const previous = agentMounts.get(name)
        if (previous?.key === key && previous.active && (previous.settled || previous.generation === generation)) {
          if (isSuperseded()) return
          previous.attempt = attempt
          previous.connectionKey = entry.connectionKey
          previous.snapshotKey = entry.snapshotKey
          if (previous.settled) return
          const rootEntry = previous.entry
          if (rootEntry) {
            rootEntry.attempt = attempt
            rootEntry.connectionKey = entry.connectionKey
            rootEntry.snapshotKey = entry.snapshotKey
            rootEntry.timedOut = rootEntry.timedOut || entry.timedOut
            const currentByName = inflightMounts.get(agent)
            if (currentByName?.get(name) === entry) currentByName.set(name, rootEntry)
            if (rootEntry.timedOut) return
          }
          await previous.done
          return
        }
        if (previous !== undefined) await drop(previous)
        const latestItem = own(library(), name)
        if (isSuperseded() || agentMounts.has(name) || !isSameMountItem(latestItem) || isUnapprovedStdio(latestItem) || !desiredStillIncludes()) return
        activeItem = latestItem
        statusSet(bot.id, name, sessionId, { state: 'connecting' })
        const mountDone = Promise.withResolvers()
        const mounted = {
          key,
          connectionKey: entry.connectionKey,
          snapshotKey: entry.snapshotKey,
          active: true,
          registrations: new Set(),
          name,
          sessionId,
          attempt,
          generation,
          entry,
          settled: false,
          done: mountDone.promise,
        }
        agentMounts.set(name, mounted)
        try {
          const register = create => {
            if (!mounted.active) return () => {}
            const unregister = create()
            const remove = () => {
              mounted.registrations.delete(remove)
              return unregister()
            }
            mounted.registrations.add(remove)
            return remove
          }
          const plugin = activeItem.kind === 'skill'
            ? {
              name: `ds-bot-capability-skill-${name}`,
              inject: ['skills'],
              apply(c) {
                c.effect(() => register(() => c.skills.register({ name: config.name, description: config.description, source: 'runtime', content: config.content })))
              },
            }
            : await loadMcpPlugin()
          if (isStale() || agentMounts.get(name) !== mounted) {
            if (agentMounts.get(name) === mounted) agentMounts.delete(name)
            mounted.active = false
            return
          }
          if (!desiredStillIncludes() || isUnapprovedStdio(own(library(), name))) {
            await drop(mounted)
            return
          }
          let mountContext = agent.ctx
          if (activeItem.kind === 'mcp') {
            const tools = agent.ctx.tools
            const scopedTools = Object.create(tools ?? null)
            scopedTools.register = (...args) => register(() => tools.register(...args))
            mountContext = agent.ctx.extend({ tools: scopedTools })
          }
          const fiber = activeItem.kind === 'skill' ? mountContext.plugin(plugin) : mountContext.plugin(plugin, config)
          mounted.fiber = fiber
          await fiber.await()
          if (isStale() || agentMounts.get(name) !== mounted) {
            if (agentMounts.get(name) === mounted) agentMounts.delete(name)
            if (mounted.active) await disposeMount(mounted)
            return
          }
          statusSet(bot.id, name, sessionId, { state: 'ready' })
        } catch (error) {
          if (isStale() || agentMounts.get(name) !== mounted) {
            if (agentMounts.get(name) === mounted) agentMounts.delete(name)
            if (mounted.active) await disposeMount(mounted)
            return
          }
          await drop(mounted)
          if (isStale() || !isMountAttemptCurrent(agent, name, mounted.attempt) || agentMounts.has(name) || !desiredStillIncludes()) return
          const message = redact([error, error?.cause].filter(Boolean).map(part => String(part?.message ?? part)).join(': ') || 'Connection failed').slice(0, 300)
          statusSet(bot.id, name, sessionId, { state: 'error', error: message })
          rt.warn('ds-bot: capability %s mount for %s failed: %s', name, sessionId, message)
        } finally {
          mounted.settled = true
          mounted.entry = null
          mountDone.resolve()
        }
      } finally {
        deleteInflightMount(agent, name, entry)
        removeActiveMountTask(agent, entry)
      }
    }
    entry.promise = run()
    return entry.promise
  }
  const desiredFor = (agent, bot) => {
    const sessionId = agent.session.id
    const desired = bot ? expandCapabilityNames(bot.capabilities, library()) : new Set()
    for (const name of catalogOnlyIn(desired)) desired.delete(name)
    const entries = loaded.get(sessionId)
    if (agent.status !== 'running') {
      for (const root of entries?.keys() ?? []) {
        if (!bot?.packs?.includes(root) || !own(library(), root)) entries.delete(root)
        else entries.set(root, expandCapabilityNames([root], library()))
      }
      if (entries?.size === 0) loaded.delete(sessionId)
    }
    for (const [root, leaves] of entries ?? []) {
      if (bot?.packs?.includes(root) && own(library(), root)) {
        for (const name of expandCapabilityNames([root], library())) leaves.add(name)
      }
      for (const name of leaves) desired.add(name)
    }
    return desired
  }
  const pruneAgent = agent => {
    const sessionId = agent.session.id
    if (stopped || agents.get(sessionId)?.deref() !== agent) return
    const bot = botOfSession(sessionId)
    const desired = desiredFor(agent, bot)
    if (bot) {
      for (const name of sessionStatuses.get(bot.id)?.keys() ?? []) {
        if (!desired.has(name)) clearStatus(bot.id, name, sessionId)
      }
    } else {
      clearSession(sessionId)
    }
    const agentMounts = mounts.get(agent)
    for (const [name, mount] of agentMounts ?? []) {
      if (desired.has(name)) continue
      invalidateMountAttempt(agent, name)
      agentMounts.delete(name)
      void disposeMount(mount)
    }
    const attempts = mountAttempts.get(agent)
    if (attempts) {
      for (const name of attempts.keys()) {
        if (!desired.has(name)) attempts.delete(name)
      }
    }
    const pending = inflightMounts.get(agent)
    if (pending) {
      for (const name of pending.keys()) {
        if (!desired.has(name)) deleteInflightMount(agent, name)
      }
    }
  }
  const safePruneAgent = agent => {
    try {
      pruneAgent(agent)
    } catch {
      // Invalid or dangling capability references are logged once inside reconcileOne.
    }
  }
  const reconcileAgent = async (agent, bot) => {
    pruneAgent(agent)
    const sessionId = agent.session.id
    if (!isAgentTracked(agent, sessionId)) return 'completed'
    const generation = agentGenerations.get(agent)
    const desired = desiredFor(agent, bot)
    if (desired.size === 0) {
      const existingMounts = mounts.get(agent)
      if (existingMounts?.size === 0) mounts.delete(agent)
      return 'completed'
    }
    const agentMounts = mounts.get(agent) ?? new Map()
    mounts.set(agent, agentMounts)
    const isLive = () => isAgentTracked(agent, sessionId)
      && mounts.get(agent) === agentMounts
      && agentGenerations.get(agent) === generation
    const lib = library()
    const skills = []
    const mcps = []
    for (const name of desired) {
      if (own(lib, name)?.kind === 'skill') skills.push(name)
      else mcps.push(name)
    }
    const runMount = async name => {
      if (!isLive()) return
      try {
        await mountOne(agent, bot, agentMounts, name, generation)
      } catch (error) {
        if (isLive()) rt.warn('ds-bot: capability %s mount for %s failed: %s', name, sessionId, redact(error))
      }
    }
    const mountStartedAt = performance.now()
    const trackStartupMount = activeStartupMetrics !== null && startupSessions.has(sessionId)
    if (trackStartupMount) activeStartupMetrics.onMountStart(sessionId, mountStartedAt)
    try {
      // Mount in-memory skills before bounded MCP handshakes so slow servers never delay skills.
      await Promise.all(skills.map(runMount))
      if (!isLive()) return 'completed'
      // Skip MCPs whose unchanged in-flight mount already timed out so newly added or healthy
      // sibling MCPs do not re-wait behind them or invalidate an almost-finished attempt.
      const pendingMcps = []
      for (const name of mcps) {
        const item = own(lib, name)
        const reusable = reusableInflightMount(agent, bot, name, item)
        if (reusable?.timedOut) {
          refreshInflightSnapshot(reusable, item, bot?.id)
          continue
        }
        pendingMcps.push(name)
      }
      await runBounded(pendingMcps, mountConcurrency(), async name => {
        if (!isLive()) return
        const item = own(library(), name)
        const reusable = reusableInflightMount(agent, bot, name, item)
        if (reusable?.timedOut) {
          refreshInflightSnapshot(reusable, item, bot?.id)
          return
        }
        const mountPromise = runMount(name).catch(() => {})
        if (!isLive()) return
        const activeEntry = inflightMounts.get(agent)?.get(name)
        if (activeEntry?.timedOut) return
        const outcome = await raceWithTimeout(mountPromise, ensureTimeoutMs(), { agent })
        if (outcome === 'timeout' && isLive() && activeEntry && inflightMounts.get(agent)?.get(name) === activeEntry) {
          activeEntry.timedOut = true
        }
      }, () => !isLive())
      const anyTimedOut = isLive() && hasTimedOutInflightMounts(agent)
      if (!anyTimedOut && agentMounts.size === 0 && mounts.get(agent) === agentMounts) mounts.delete(agent)
      return anyTimedOut ? 'timeout' : 'completed'
    } finally {
      if (trackStartupMount && activeStartupMetrics !== null) {
        activeStartupMetrics.onMountEnd(performance.now())
      }
    }
  }
  const botOfSession = sessionId => (rt.isBotSession(sessionId) ? rt.botOf(rt.selfOf(sessionId)) : undefined)
  // At most one run waits behind the running one; it reads the latest state when it starts.
  const reconcileOne = agent => {
    safePruneAgent(agent)
    if (!isAgentTracked(agent)) return Promise.resolve('completed')
    if (queued.has(agent)) return chains.get(agent)
    queued.add(agent)
    activeReconciles.add(agent)
    let run
    run = (chains.get(agent) ?? Promise.resolve()).then(async () => {
      queued.delete(agent)
      const sessionId = agent.session.id
      if (!isAgentTracked(agent, sessionId)) return 'completed'
      const outcome = await reconcileAgent(agent, botOfSession(sessionId))
      if (outcome === 'timeout' && chains.get(agent) === run && isAgentTracked(agent, sessionId)) reconcileStalled.add(agent)
      return outcome
    }).catch(error => {
      if (!stopped) rt.warn('ds-bot: capability reconcile for %s failed: %s', agent.session?.id, redact(error))
      return 'completed'
    }).finally(() => {
      if (chains.get(agent) === run) {
        activeReconciles.delete(agent)
        if (stopped || !hasTimedOutInflightMounts(agent)) reconcileStalled.delete(agent)
      }
    })
    chains.set(agent, run)
    return run
  }
  const loadInputs = async () => {
    if (stopped) return
    await rt.load()
    if (stopped) return
    let pending
    syncLoadingSecrets += 1
    try {
      pending = rt.loadSecrets()
    } finally {
      syncLoadingSecrets -= 1
    }
    await pending
  }
  async function reconcile() {
    if (stopped) return
    await loadInputs()
    if (stopped) return
    lastReconcileFingerprint = capabilityFingerprint()
    const readyAgents = []
    const busyAgents = []
    const idleStalledAgents = []
    const activeStalledAgents = []
    for (const [sessionId, reference] of agents) {
      const agent = reference.deref()
      if (agent) {
        safePruneAgent(agent)
        const isStalled = preparations.get(agent)?.timedOut === true || reconcileStalled.has(agent)
        if (isStalled) {
          if (activeReconciles.has(agent) || queued.has(agent)) activeStalledAgents.push(agent)
          else idleStalledAgents.push(agent)
        } else if (activeReconciles.has(agent)) {
          busyAgents.push(agent)
        } else {
          readyAgents.push(agent)
        }
        continue
      }
      agents.delete(sessionId)
      clearSession(sessionId)
      if (rt.isIdleUnloading?.(sessionId) !== true) {
        loaded.delete(sessionId)
        pendingDrops.delete(sessionId)
        frozenCatalogs.delete(sessionId)
      }
    }
    for (const agent of activeStalledAgents) {
      if (stopped) return
      const sessionId = agent.session?.id
      if (typeof sessionId !== 'string' || agents.get(sessionId)?.deref() !== agent) continue
      void reconcileOne(agent)
    }
    await runBounded([...readyAgents, ...busyAgents, ...idleStalledAgents], prepareConcurrency(), async agent => {
      if (stopped) return
      const sessionId = agent.session?.id
      if (typeof sessionId !== 'string' || agents.get(sessionId)?.deref() !== agent) return
      const outcome = await raceWithTimeout(reconcileOne(agent), ensureTimeoutMs(), { agent })
      if (outcome === 'timeout' && isAgentTracked(agent, sessionId) && (activeReconciles.has(agent) || queued.has(agent) || hasTimedOutInflightMounts(agent))) {
        reconcileStalled.add(agent)
      }
    })
  }
  const scheduleReconcile = () => {
    if (!scheduled) {
      scheduled = new Promise(resolve => queueMicrotask(() => {
        scheduled = null
        resolve(reconcile().catch(error => {
          if (!stopped) rt.warn('ds-bot: capability reconcile failed: %s', redact(error))
        }))
      }))
    }
    return scheduled
  }
  const enterStartupSession = sessionId => startupSessions.set(sessionId, (startupSessions.get(sessionId) ?? 0) + 1)
  const leaveStartupSession = sessionId => {
    const count = (startupSessions.get(sessionId) ?? 0) - 1
    if (count > 0) startupSessions.set(sessionId, count)
    else startupSessions.delete(sessionId)
  }
  const cancelPreparationBackgroundAcquire = preparation => {
    const cancelBgAcquire = preparation?.cancelBgAcquire
    if (cancelBgAcquire) {
      preparation.cancelBgAcquire = null
      cancelBgAcquire()
    }
  }
  const cancelAgentBgDrain = holder => {
    const remove = holder?.removeDrainWaiter
    if (remove) {
      holder.removeDrainWaiter = null
      remove()
    }
  }
  const releaseAgentBackgroundSlot = (agent, holder = agentBgSlots.get(agent)) => {
    if (!holder || agentBgSlots.get(agent) !== holder) return
    agentBgSlots.delete(agent)
    holder.owner = null
    const stopWaiter = holder.stopWaiter
    if (stopWaiter) {
      holder.stopWaiter = null
      stopWaiters.delete(stopWaiter)
    }
    const removeRelease = holder.removeReleaseWaiter
    if (removeRelease) {
      holder.removeReleaseWaiter = null
      removeRelease()
    }
    cancelAgentBgDrain(holder)
    holder.release()
  }
  const finishPreparationBackgroundSlot = (agent, sessionId, preparation) => {
    cancelPreparationBackgroundAcquire(preparation)
    const holder = agentBgSlots.get(agent)
    if (!holder || holder.owner !== preparation) return
    holder.owner = null
    const generation = holder.generation
    if (!isAgentTracked(agent, sessionId) || agentGenerations.get(agent) !== generation || !hasActiveMountTasks(agent, generation)) {
      releaseAgentBackgroundSlot(agent, holder)
      return
    }
    cancelAgentBgDrain(holder)
    // Keep the background slot occupied until this agent generation's unsettled in-flight
    // handshakes drain (or the session/plugin disposes) so concurrent background handshakes stay bounded.
    holder.removeDrainWaiter = addInflightDrainWaiter(agent, generation, () => {
      if (holder.owner === null) releaseAgentBackgroundSlot(agent, holder)
    })
  }
  const releasePreparationSlot = preparation => {
    if (!preparation) return
    const stopWaiter = preparation.stopWaiter
    if (stopWaiter) {
      preparation.stopWaiter = null
      stopWaiters.delete(stopWaiter)
    }
    const cancelAcquire = preparation.cancelAcquire
    if (cancelAcquire) {
      preparation.cancelAcquire = null
      cancelAcquire()
    }
    const release = preparation.releaseSlot
    if (release) {
      preparation.releaseSlot = null
      release()
    }
  }
  const secretSnapshotFor = (item, botId, viewCache) => {
    const names = [...referencedSecretNames(item)].sort()
    if (names.length === 0) return null
    const cache = viewCache ?? { map: undefined }
    const secretViewOf = (secretName) => {
      if (cache.map === undefined) {
        const list = rt.secretsView?.()
        const map = new Map()
        if (Array.isArray(list)) {
          for (const entry of list) {
            if (typeof entry?.name === 'string' && entry.name !== '') map.set(entry.name, entry)
          }
        }
        cache.map = map
      }
      return cache.map.get(secretName)
    }
    return names.map(name => {
      try {
        const owned = Array.isArray(item?.ownedSecrets) && item.ownedSecrets.includes(name)
        const allowed = Boolean(botId && (rt.canUseSecret?.(name, botId) || owned))
        if (!allowed) return [name, false, null, null]
        const value = rt.secretValue?.(name)
        const view = secretViewOf(name)
        const externalMeta = view?.kind === 'external'
          ? externalSecretMetaDigest(
              view,
              state?.prefs?.secretProviders,
              typeof view.providerId === 'string' ? rt.secrets?.externalRefreshVersion?.(view.providerId) : null,
            )
          : null
        if (value === undefined) return [name, false, null, externalMeta]
        return [name, true, createHash('sha256').update(String(value)).digest('hex'), externalMeta]
      } catch {
        return [name, 'error', null, null]
      }
    })
  }
  const itemSnapshotKeyFor = item => (item === undefined ? null : canonicalJson(canonicalItemForKey(item)))
  const mountSpecKeyFor = item => (item === undefined ? null : canonicalJson(mountSpecFor(item)))
  const connectionKeyFor = (item, botId) => {
    const secrets = secretSnapshotFor(item, botId)
    return JSON.stringify([botId ?? null, mountSpecKeyFor(item), secrets ? [secretRevision, secrets] : null])
  }
  const mountSnapshotKeyFor = (item, botId) => {
    const secrets = secretSnapshotFor(item, botId)
    return JSON.stringify([botId ?? null, itemSnapshotKeyFor(item), secrets ? [secretRevision, secrets] : null])
  }
  const allNonTimedOutCapabilitiesSettled = (agent, sessionId) => {
    if (!hasTimedOutInflightMounts(agent)) return false
    const bot = botOfSession(sessionId)
    let desired
    try {
      desired = desiredFor(agent, bot)
    } catch {
      return false
    }
    const lib = library()
    const agentMounts = mounts.get(agent)
    let sawTimedOut = false
    for (const name of desired) {
      const item = own(lib, name)
      if (!item) return false
      const reusable = reusableInflightMount(agent, bot, name, item)
      if (reusable) {
        if (reusable.timedOut) {
          sawTimedOut = true
          continue
        }
        return false
      }
      if (isUnapprovedStdio(item)) {
        const status = bot ? sessionStatuses.get(bot.id)?.get(name)?.get(sessionId) : undefined
        if (status?.state === 'needs-approval' && !agentMounts?.has(name)) continue
        return false
      }
      const mounted = agentMounts?.get(name)
      if (!mounted || !mounted.active || !mounted.settled) return false
      if (mounted.connectionKey !== connectionKeyFor(item, bot?.id)) return false
    }
    return sawTimedOut
  }
  const preparationKeyFor = (agent, sessionId) => {
    const bot = botOfSession(sessionId)
    let desired
    try {
      desired = [...desiredFor(agent, bot)].sort()
    } catch {
      return canonicalJson([
        'invalid',
        secretRevision,
        bot?.id ?? null,
        bot?.capabilities ?? null,
        bot?.packs ?? null,
      ])
    }
    const lib = library()
    const secretViewCache = { map: undefined }
    return canonicalJson([
      'valid',
      secretRevision,
      bot?.id ?? null,
      desired.map(name => {
        const item = own(lib, name)
        return [name, canonicalItemForKey(item), secretSnapshotFor(item, bot?.id, secretViewCache)]
      }),
    ])
  }
  const startPreparation = (agent, sessionId, key, { background }) => {
    const previous = preparations.get(agent)
    const preparation = {
      key,
      timedOut: false,
      timeoutLogged: false,
      retained: false,
      started: false,
      abandoned: false,
      replaced: false,
      waiters: 0,
      run: null,
      releaseSlot: null,
      cancelAcquire: null,
      stopWaiter: null,
      cancelBgAcquire: null,
    }
    preparations.set(agent, preparation)
    if (previous) {
      previous.abandoned = true
      previous.replaced = true
      releasePreparationSlot(previous)
      cancelPreparationBackgroundAcquire(previous)
    }
    const releaseOnStop = () => releasePreparationSlot(preparation)
    let runOutcome
    const execute = async () => {
      try {
        if (!background) {
          const ticket = foregroundLimiter.acquire()
          preparation.cancelAcquire = ticket.cancel
          const release = await ticket.promise
          if (preparation.cancelAcquire === ticket.cancel) preparation.cancelAcquire = null
          const stillTracked = isAgentTracked(agent, sessionId)
          const current = preparations.get(agent)
          if (!stillTracked) {
            release?.()
            return 'completed'
          }
          if (current !== preparation) {
            release?.()
            return preparation.replaced ? 'replaced' : 'completed'
          }
          if (preparation.abandoned) {
            release?.()
            return 'completed'
          }
          if (preparation.timedOut) {
            const heldForeground = Boolean(release) && !ticket.isCancelled()
            release?.()
            if (!heldForeground) {
              const existingHolder = agentBgSlots.get(agent)
              if (existingHolder) {
                cancelAgentBgDrain(existingHolder)
                existingHolder.owner = preparation
              } else {
                const bgTicket = backgroundLimiter.acquire()
                preparation.cancelBgAcquire = bgTicket.cancel
                const bgRelease = await bgTicket.promise
                if (preparation.cancelBgAcquire === bgTicket.cancel) preparation.cancelBgAcquire = null
                if (!isAgentTracked(agent, sessionId)) {
                  bgRelease?.()
                  return 'completed'
                }
                if (preparations.get(agent) !== preparation) {
                  bgRelease?.()
                  return preparation.replaced ? 'replaced' : 'completed'
                }
                if (preparation.abandoned || !bgRelease || bgTicket.isCancelled()) {
                  bgRelease?.()
                  return 'completed'
                }
                const concurrentHolder = agentBgSlots.get(agent)
                if (concurrentHolder) {
                  bgRelease()
                  cancelAgentBgDrain(concurrentHolder)
                  concurrentHolder.owner = preparation
                } else {
                  const holder = {
                    release: bgRelease,
                    owner: preparation,
                    generation: agentGenerations.get(agent),
                    stopWaiter: null,
                    removeReleaseWaiter: null,
                    removeDrainWaiter: null,
                  }
                  holder.stopWaiter = () => releaseAgentBackgroundSlot(agent, holder)
                  stopWaiters.add(holder.stopWaiter)
                  holder.removeReleaseWaiter = addAgentReleaseWaiter(agent, () => releaseAgentBackgroundSlot(agent, holder))
                  agentBgSlots.set(agent, holder)
                }
              }
            }
          } else if (!release || ticket.isCancelled() || preparation.waiters === 0) {
            release?.()
            if (preparations.get(agent) === preparation) preparations.delete(agent)
            return 'completed'
          } else {
            preparation.releaseSlot = release
            preparation.stopWaiter = releaseOnStop
            stopWaiters.add(releaseOnStop)
          }
        }
        preparation.started = true
        await loadInputs()
        if (!isAgentTracked(agent, sessionId)) return 'completed'
        const current = preparations.get(agent)
        if (current !== preparation) {
          releasePreparationSlot(preparation)
          return preparation.replaced ? 'replaced' : 'completed'
        }
        const refreshedKey = preparationKeyFor(agent, sessionId)
        if (refreshedKey !== preparation.key) {
          preparation.key = refreshedKey
          preparation.timedOut = false
          preparation.timeoutLogged = false
        }
        const outcome = await reconcileOne(agent)
        if (preparation.replaced) return 'replaced'
        runOutcome = outcome
        return outcome
      } catch (error) {
        if (!stopped) rt.warn('ds-bot: capability mount for %s failed: %s', sessionId, redact(error))
        return 'completed'
      } finally {
        releasePreparationSlot(preparation)
        finishPreparationBackgroundSlot(agent, sessionId, preparation)
        const retainTimedOut = runOutcome === 'timeout'
          && preparations.get(agent) === preparation
          && !preparation.abandoned
          && !preparation.replaced
          && isAgentTracked(agent, sessionId)
          && allNonTimedOutCapabilitiesSettled(agent, sessionId)
        if (retainTimedOut) {
          preparation.timedOut = true
          preparation.retained = true
        } else if (preparations.get(agent) === preparation) {
          preparations.delete(agent)
        }
      }
    }
    preparation.run = execute()
    return preparation
  }
  const hasPendingCapabilityWork = (agent, sessionId) => {
    const bot = botOfSession(sessionId)
    if (!bot) return false
    let desired
    try {
      desired = desiredFor(agent, bot)
    } catch {
      return false
    }
    if (desired.size === 0) return false
    const lib = library()
    const agentMounts = mounts.get(agent)
    for (const name of desired) {
      const item = own(lib, name)
      if (!item) continue
      if (isUnapprovedStdio(item)) {
        const status = sessionStatuses.get(bot.id)?.get(name)?.get(sessionId)
        if (status?.state === 'needs-approval' && !agentMounts?.has(name)) continue
      }
      const reusable = reusableInflightMount(agent, bot, name, item)
      if (reusable?.timedOut) continue
      const mounted = agentMounts?.get(name)
      if (mounted && mounted.active && mounted.settled && mounted.connectionKey === connectionKeyFor(item, bot.id)) {
        continue
      }
      return true
    }
    return false
  }
  // A run that outlasts the limit goes on in the background, and later requests for the
  // same Agent and settings do not wait for it again. Concurrent callers for the same
  // Agent coalesce single-flight; startup work stays off the foreground concurrency pool.
  const prepare = async (agent, sessionId, { signal, background = false, foreground = false, visible = false } = {}) => {
    if (stopped || agents.get(sessionId)?.deref() !== agent) return
    signal?.throwIfAborted?.()
    safePruneAgent(agent)
    if (stopped || agents.get(sessionId)?.deref() !== agent) return
    const totalTimeoutMs = ensureTimeoutMs()
    const deadline = Date.now() + totalTimeoutMs
    const isStartup = background || (!foreground && startupSessions.has(sessionId))
    let firstPass = true
    while (true) {
      if (!firstPass) {
        if (stopped || agents.get(sessionId)?.deref() !== agent) return
        signal?.throwIfAborted?.()
        safePruneAgent(agent)
        if (stopped || agents.get(sessionId)?.deref() !== agent) return
      }
      const remainingMs = firstPass ? totalTimeoutMs : Math.max(0, deadline - Date.now())
      firstPass = false
      const key = preparationKeyFor(agent, sessionId)
      const isVisible = visible === true || visibleSessions.has(sessionId)
      const needsPreparing = isVisible && !isStartup && hasPendingCapabilityWork(agent, sessionId)
      let preparation = preparations.get(agent)
      const shouldPromoteQueued = !isStartup && preparation?.timedOut && !preparation.started && !preparation.retained
      // A request after a settings, secret, or pack change — or when any non-timed-out sibling
      // failed or is unmounted, or when a foreground caller arrives for a prep still queued in
      // backgroundLimiter — must run a fresh preparation (while skipping timed-out siblings).
      if (!preparation || preparation.key !== key || shouldPromoteQueued || (preparation.retained && !allNonTimedOutCapabilitiesSettled(agent, sessionId))) {
        preparation = startPreparation(agent, sessionId, key, { background: isStartup })
      }
      if (preparation.timedOut) return
      preparation.waiters += 1
      const endPreparing = needsPreparing ? rt.beginPreparing?.(sessionId) : undefined
      let outcome
      let failed = false
      let firstTimeout = false
      try {
        outcome = await raceWithTimeout(preparation.run, remainingMs, { signal, agent })
      } catch (error) {
        failed = true
        throw error
      } finally {
        endPreparing?.()
        preparation.waiters -= 1
        if (outcome === 'timeout') {
          preparation.timedOut = true
          if (!preparation.timeoutLogged) {
            preparation.timeoutLogged = true
            firstTimeout = true
          }
        }
        if (preparation.waiters === 0 || outcome === 'timeout') {
          if (failed && preparation.waiters === 0 && !preparation.timedOut && !preparation.started) {
            preparation.abandoned = true
            if (preparations.get(agent) === preparation) preparations.delete(agent)
          }
          releasePreparationSlot(preparation)
        }
      }
      if (outcome === 'replaced') {
        if (Date.now() >= deadline) {
          rt.warn('ds-bot: capability mount for %s did not finish within %dms; continuing', sessionId, totalTimeoutMs)
          return
        }
        continue
      }
      if (outcome === 'completed' || outcome === 'stopped' || stopped) return
      if (firstTimeout) {
        rt.warn('ds-bot: capability mount for %s did not finish within %dms; continuing', sessionId, totalTimeoutMs)
      }
      return
    }
  }
  const resolveCapabilityAgent = async (sessionId, { options, rethrowTimeouts = false, quietMissing = false } = {}) => {
    if (stopped) return undefined
    const hasOptions = options !== undefined && Object.keys(options).length > 0
    const run = async () => {
      const agent = hasOptions ? await rt.resolveAgent(sessionId, options) : await rt.resolveAgent(sessionId)
      if (stopped) return undefined
      trackAgent(agent)
      return agent
    }
    try {
      if (hasOptions) return await raceWithStop(run())
      let pending = inflightResolutions.get(sessionId)
      if (!pending) {
        pending = run().finally(() => {
          if (inflightResolutions.get(sessionId) === pending) inflightResolutions.delete(sessionId)
        })
        inflightResolutions.set(sessionId, pending)
      }
      return await raceWithStop(pending)
    } catch (error) {
      if (rethrowTimeouts && (error?.code === 'session/activation-timeout' || error?.code === 'coordination/dispatch-timeout')) throw error
      if (quietMissing && isMissingSessionError(error)) return undefined
      if (!stopped) rt.warn('ds-bot: capability Agent for %s could not be resolved: %s', sessionId, redact(error))
      return undefined
    }
  }
  async function ensureCapabilities(sessionId, options = {}) {
    if (stopped) return
    await rt.load()
    if (stopped) return
    const bot = botOfSession(sessionId)
    if (!bot) return
    if ((bot.capabilities ?? []).length === 0 && !loaded.get(sessionId)?.size && !mounts.get(agents.get(sessionId)?.deref())?.size) return
    const { visible, ...resolveOpts } = options ?? {}
    const endVisible = visible === true ? beginVisibleCapabilities(sessionId) : undefined
    try {
      const agent = await resolveCapabilityAgent(sessionId, { options: resolveOpts, rethrowTimeouts: true })
      if (stopped || !agent) return
      await prepare(agent, sessionId, { foreground: true, visible: visible === true })
    } finally {
      endVisible?.()
    }
  }
  const effectRegistered = new WeakSet()
  const releaseTrackedSession = (sessionId, agent) => {
    const tracked = agents.get(sessionId)?.deref()
    const target = agent ?? tracked
    if (tracked === undefined || target === tracked) {
      agents.delete(sessionId)
      clearSession(sessionId)
      if (rt.isIdleUnloading?.(sessionId) !== true) {
        loaded.delete(sessionId)
        pendingDrops.delete(sessionId)
        frozenCatalogs.delete(sessionId)
      }
    }
    if (target === undefined) return undefined
    bumpAgentGeneration(target)
    const preparation = preparations.get(target)
    if (preparation) {
      preparation.abandoned = true
      preparations.delete(target)
      releasePreparationSlot(preparation)
      cancelPreparationBackgroundAcquire(preparation)
    }
    const agentMounts = mounts.get(target)
    const pending = [...(agentMounts?.values() ?? [])].map(mount => disposeMount(mount))
    agentMounts?.clear()
    mounts.delete(target)
    mountAttempts.delete(target)
    inflightMounts.delete(target)
    inflightDrainWaiters.delete(target)
    chains.delete(target)
    queued.delete(target)
    activeReconciles.delete(target)
    reconcileStalled.delete(target)
    notifyAgentReleased(target)
    return pending.length > 0 ? Promise.allSettled(pending).then(() => {}) : undefined
  }
  const trackAgent = agent => {
    const sessionId = agent?.session?.id
    if (stopped || typeof sessionId !== 'string' || !agent.ctx) return
    const previous = agents.get(sessionId)?.deref()
    if (previous === agent) return
    agents.set(sessionId, new WeakRef(agent))
    bumpAgentGeneration(agent)
    if (previous) {
      bumpAgentGeneration(previous)
      const preparation = preparations.get(previous)
      if (preparation) {
        preparation.abandoned = true
        preparations.delete(previous)
        releasePreparationSlot(preparation)
        cancelPreparationBackgroundAcquire(preparation)
      }
      notifyAgentReleased(previous)
    }
    if (!effectRegistered.has(agent)) {
      effectRegistered.add(agent)
      agent.ctx.effect(() => () => releaseTrackedSession(sessionId, agent), `ds-bot: capabilities ${sessionId}`)
    }
  }
  const offReleased = rt.onSessionReleased?.((sessionId, { agent } = {}) => releaseTrackedSession(sessionId, agent))
  const offArchived = ctx.on?.('workspace/session-archived', ({ sessionId } = {}) => {
    if (typeof sessionId !== 'string') return
    const tracked = agents.get(sessionId)?.deref()
    agents.delete(sessionId)
    clearSession(sessionId)
    loaded.delete(sessionId)
    pendingDrops.delete(sessionId)
    frozenCatalogs.delete(sessionId)
    if (tracked) {
      bumpAgentGeneration(tracked)
      const preparation = preparations.get(tracked)
      if (preparation) {
        preparation.abandoned = true
        preparations.delete(tracked)
        releasePreparationSlot(preparation)
        cancelPreparationBackgroundAcquire(preparation)
      }
      activeReconciles.delete(tracked)
      reconcileStalled.delete(tracked)
      mountAttempts.delete(tracked)
      inflightMounts.delete(tracked)
      inflightDrainWaiters.delete(tracked)
      chains.delete(tracked)
      queued.delete(tracked)
      notifyAgentReleased(tracked)
    }
  })
  const liveAgentsService = () => {
    const svc = serviceOf(ctx, 'agents')
    return typeof svc?.get === 'function' ? svc : undefined
  }
  const botSessionIds = bot => {
    const sessionIds = new Set()
    const missing = typeof bot.sessionMissing === 'string' ? bot.sessionMissing : undefined
    try {
      const sessionId = rt.chatOf(bot.id)
      if (typeof sessionId === 'string' && sessionId !== missing) sessionIds.add(sessionId)
    } catch (error) {
      if (!stopped) rt.warn('ds-bot: capability chat session for %s could not be read: %s', bot.id, redact(error))
    }
    try {
      for (const sessionId of rt.groupSessionsOf(bot.id) ?? []) {
        if (typeof sessionId === 'string' && sessionId !== missing) sessionIds.add(sessionId)
      }
    } catch (error) {
      if (!stopped) rt.warn('ds-bot: capability group sessions for %s could not be read: %s', bot.id, redact(error))
    }
    return sessionIds
  }
  const resolveStartupAgent = async (sessionId, { liveOnly = false } = {}) => {
    if (stopped) return undefined
    const agentsSvc = liveAgentsService()
    const live = agentsSvc?.get(sessionId)
    if (live !== undefined) {
      trackAgent(live)
      return live
    }
    // Startup only tracks already-live Agents when ctx.agents is available; cold
    // Sessions mount capabilities via agent/created when activated instead of
    // force-resuming every Bot at boot.
    if (liveOnly && agentsSvc !== undefined) return undefined
    return resolveCapabilityAgent(sessionId, { quietMissing: true })
  }
  const trackBotAgents = async (bot, { liveOnly = false } = {}) => {
    await runBounded(botSessionIds(bot), startupConcurrency(), async sessionId => {
      await resolveStartupAgent(sessionId, { liveOnly })
    })
  }
  const formatStartupTelemetry = m => Object.entries(m).map(([k, v]) => `${k}=${v}`).join(' ')
  const prewarmCapabilities = async () => {
    const totalStartedAt = performance.now()
    const loadStartedAt = performance.now()
    await rt.load()
    const loadMs = Math.max(0, Math.round(performance.now() - loadStartedAt))
    if (stopped) return
    const allBots = Object.values(state.bots ?? {})
    const bots = allBots.filter(bot => (bot.capabilities ?? []).length > 0)
    const metrics = {
      bots: allBots.length,
      capBots: bots.length,
      warmSessions: 0,
      coldSessions: 0,
      installMs: Number.isFinite(rt.installMs) ? Math.max(0, Math.round(rt.installMs)) : 0,
      loadMs,
      prepareMs: 0,
      mountMs: 0,
      totalMs: 0,
      timedOut: 0,
      failed: 0,
      needsApproval: 0,
      degraded: 0,
    }
    const recordStartupSummary = () => {
      if (stopped) return
      metrics.totalMs = Math.max(0, Math.round(performance.now() - totalStartedAt))
      metrics.degraded = metrics.timedOut + metrics.failed
      startupTelemetry = { ...metrics }
      if (metrics.bots === 0) return
      const summary = formatStartupTelemetry(metrics)
      ctx.logger?.info?.('ds-bot: startup capabilities %s', summary)
      if (metrics.degraded > 0) {
        rt.noteFailure?.({
          level: 'warn',
          source: 'startup',
          text: `startup capabilities ${summary}`,
        })
      }
    }
    if (bots.length === 0) {
      const agentsSvc = liveAgentsService()
      if (agentsSvc !== undefined) {
        for (const bot of allBots) {
          for (const sessionId of botSessionIds(bot)) {
            if (agentsSvc.get(sessionId) !== undefined) metrics.warmSessions += 1
            else metrics.coldSessions += 1
          }
        }
      }
      recordStartupSummary()
      return
    }
    const startVersion = `${state.revision}:${secretRevision}`
    const prepareStartedAt = performance.now()
    let mountFirstStart = Infinity
    let mountLastEnd = 0
    const startedMountSessions = new Set()
    const mountTracker = {
      onMountStart(sessionId, ts) {
        if (ts < mountFirstStart) mountFirstStart = ts
        startedMountSessions.add(sessionId)
      },
      onMountEnd(ts) {
        if (ts > mountLastEnd) mountLastEnd = ts
      },
    }
    activeStartupMetrics = mountTracker
    try {
      // Bound startup prewarming by Bot so a slow or hung MCP server occupies at
      // most one background worker while other Bots and foreground requests proceed.
      await runBounded(bots, startupConcurrency(), async bot => {
        for (const sessionId of botSessionIds(bot)) {
          if (stopped) return
          if ((botOfSession(sessionId)?.capabilities ?? []).length === 0) continue
          enterStartupSession(sessionId)
          try {
            const agent = await resolveStartupAgent(sessionId, { liveOnly: true })
            if (stopped) return
            if (!agent) {
              metrics.coldSessions += 1
              continue
            }
            metrics.warmSessions += 1
            await prepare(agent, sessionId, { background: true })
            if (!stopped) {
              if (startedMountSessions.has(sessionId)) mountTracker.onMountEnd(performance.now())
              let sessionTimedOut = 0
              for (const entry of inflightMounts.get(agent)?.values() ?? []) {
                if (entry.timedOut) sessionTimedOut += 1
              }
              if (sessionTimedOut === 0 && preparations.get(agent)?.timedOut === true) sessionTimedOut = 1
              metrics.timedOut += sessionTimedOut
              const byItem = sessionStatuses.get(bot.id)
              if (byItem !== undefined) {
                for (const bySession of byItem.values()) {
                  const st = bySession.get(sessionId)
                  if (st?.state === 'error') metrics.failed += 1
                  else if (st?.state === 'needs-approval') metrics.needsApproval += 1
                }
              }
            }
          } catch (error) {
            metrics.failed += 1
            if (!stopped) rt.warn('ds-bot: capability startup for %s failed: %s', sessionId, redact(error))
          } finally {
            leaveStartupSession(sessionId)
          }
        }
      })
    } finally {
      if (activeStartupMetrics === mountTracker) activeStartupMetrics = null
    }
    if (stopped) return
    metrics.prepareMs = Math.max(0, Math.round(performance.now() - prepareStartedAt))
    metrics.mountMs = mountFirstStart < Infinity && mountLastEnd >= mountFirstStart
      ? Math.max(0, Math.round(mountLastEnd - mountFirstStart))
      : 0
    if (`${state.revision}:${secretRevision}` === startVersion) {
      lastReconcileFingerprint = capabilityFingerprint()
    }
    recordStartupSummary()
  }

  async function capabilityEndpoint(endpoint, body = {}) {
    if (endpoint === 'capability-save') return capabilitySave(body, { ui: true })
    if (endpoint === 'capability-delete') return capabilityDelete(body.name, { ui: true })
    if (endpoint === 'capability-approve') return serializeMutation(async () => {
      await rt.load()
      writeCheck()
      const items = ensureLibrary()
      const item = own(items, String(body.name ?? ''))
      if (!item || item.kind !== 'mcp' || item.transport !== 'stdio') throw new Error(`No unapproved stdio MCP named ${body.name}.`)
      const beforeApproved = item.approved
      const beforeUpdatedAt = item.updatedAt
      const nextUpdatedAt = Date.now()
      await commitMutation({
        apply: () => {
          item.approved = true
          item.updatedAt = nextUpdatedAt
        },
        rollback: () => {
          if (own(ensureLibrary(), item.name) === item && item.updatedAt === nextUpdatedAt) {
            item.approved = beforeApproved
            item.updatedAt = beforeUpdatedAt
          }
        },
      })
      return item
    })
    if (endpoint === 'bot-capability') return serializeMutation(async () => {
      await rt.load()
      writeCheck()
      const bot = rt.botOf(String(body.botId ?? ''))
      if (!bot) throw new Error('Unknown Bot')
      const name = String(body.name ?? '')
      if (!own(library(), name)) throw new Error(`No capability named ${name}.`)
      return applyAttachment(bot, name, body.attached === true, body.mode)
    })
    throw new Error('Unknown capability operation.')
  }
  let secretsRev = 0
  let lastReconcileFingerprint = null
  const capabilityFingerprint = () => JSON.stringify([
    secretsRev,
    state.capabilities?.items,
    Object.values(state.bots ?? {}).map(bot => [
      bot.id,
      bot.sessionId,
      bot.capabilities,
      bot.packs,
      activeTasksOf(bot).map(task => task.sessionId),
    ]),
    Object.values(state.rooms ?? {}).map(room => [room.id, room.sessions]),
  ])
  const secretsChanged = rt.secretsChanged
  rt.secretsChanged = () => {
    secretsRev += 1
    secretsChanged?.()
    if (syncLoadingSecrets === 0) {
      secretRevision += 1
      void scheduleReconcile()
    }
  }
  rt.capabilitiesStateSaved = () => {
    const fingerprint = capabilityFingerprint()
    if (fingerprint === lastReconcileFingerprint) return
    void scheduleReconcile()
  }
  const renderCatalog = sessionId => {
    const bot = botOfSession(sessionId)
    if (!bot) return ''
    const lines = [...(bot.packs ?? [])].sort().flatMap(name => {
      const item = own(library(), name)
      if (!item) return []
      const summary = String(item.description || (item.kind === 'mcp' ? 'MCP server' : item.kind === 'skill' ? 'Skill instructions' : `Includes ${(item.items ?? []).join(', ') || 'no items'}`)).replace(/\s+/g, ' ').trim().slice(0, 120)
      return [`- ${name}: ${summary}`]
    })
    return lines.length ? ['# Feature packs', ...lines, 'Call use_pack when a task needs one of these packs.'].join('\n') : ''
  }
  const catalogFor = sessionId => {
    if (!botOfSession(sessionId)) return ''
    if (frozenCatalogs.has(sessionId)) return frozenCatalogs.get(sessionId)
    const text = renderCatalog(sessionId)
    frozenCatalogs.set(sessionId, text)
    return text
  }
  ctx.systemPrompt.section({ name: 'feature-packs', order: 10310, text: ({ agent }) => {
    if (agent?.ctx) trackAgent(agent)
    return catalogFor(agent?.id)
  } })
  const usePack = async (sessionId, name) => {
    if (stopped) return ''
    await rt.load()
    if (stopped) return ''
    const bot = botOfSession(sessionId)
    if (!bot) throw new Error('Only Bots on the team can use feature packs.')
    writeCheck()
    if (bot.capabilities?.includes(name)) return `${name} is already always on.`
    if (!bot.packs?.includes(name)) throw new Error(`${name} is not in your feature pack catalog.`)
    const leaves = expandCapabilityNames([name], library())
    const agent = await raceWithStop(rt.resolveAgent(sessionId))
    if (stopped || !agent) return ''
    trackAgent(agent)
    let entries = loaded.get(sessionId)
    if (!entries) loaded.set(sessionId, entries = new Map())
    for (const child of entries.get(name) ?? []) leaves.add(child)
    entries.set(name, leaves)
    pendingDrops.get(sessionId)?.delete(name)
    const outcome = await raceWithTimeout(reconcileOne(agent), ensureTimeoutMs(), { agent })
    if (stopped || outcome === 'stopped') return ''
    const completed = outcome === 'completed'
    const summary = [...leaves].map(child => {
      const status = sessionStatuses.get(bot.id)?.get(child)?.get(sessionId)
      if (!status || status.state === 'connecting') return `${child}: error (${completed ? 'mount did not publish a status' : 'mount did not finish within the time limit'})`
      return `${child}: ${status.state}${status.error ? ` (${status.error})` : ''}`
    }).join('\n') || `${name}: ready (empty pack)`
    if (typeof rt.codeModeDeltaFor === 'function') {
      const prefixes = [...leaves].map(child => `mcp__${child}__`)
      const allSchemas = agent.ctx?.tools?.schemas?.(agent) ?? []
      const mountedSchemas = allSchemas.filter(schema => prefixes.some(prefix => schema.name.startsWith(prefix)))
      const delta = rt.codeModeDeltaFor(sessionId, mountedSchemas)
      if (delta) return `${summary}\n\n${delta}`
    }
    return summary
  }
  const dropPack = async (sessionId, name) => {
    if (stopped) return ''
    await rt.load()
    if (stopped) return ''
    if (!botOfSession(sessionId)) throw new Error('Only Bots on the team can use feature packs.')
    writeCheck()
    if (!loaded.get(sessionId)?.has(name)) return `${name} is not loaded in this session.`
    let drops = pendingDrops.get(sessionId)
    if (!drops) pendingDrops.set(sessionId, drops = new Set())
    drops.add(name)
    return `${name} will be dropped at the end of this turn.`
  }
  ctx.on('session/event', async function finishFeaturePacks(session, event) {
    if (stopped) return
    if (event.type !== 'turn/start' && event.type !== 'turn/end') return
    const sessionId = session?.id
    if (frozenCatalogs.has(sessionId) && frozenCatalogs.get(sessionId) !== renderCatalog(sessionId)) frozenCatalogs.delete(sessionId)
    if (event.type !== 'turn/end') return
    const entries = loaded.get(sessionId)
    if (!entries) return
    const bot = botOfSession(sessionId)
    for (const name of entries.keys()) {
      if (pendingDrops.get(sessionId)?.has(name) || !bot?.packs?.includes(name) || !own(library(), name)) entries.delete(name)
      else entries.set(name, expandCapabilityNames([name], library()))
    }
    pendingDrops.delete(sessionId)
    if (!entries.size) {
      loaded.delete(sessionId)
      rt.syncScopedSession?.(sessionId)
    }
    const agent = agents.get(sessionId)?.deref()
    if (agent) {
      safePruneAgent(agent)
      void reconcileOne(agent).catch(error => {
        if (!stopped) rt.warn('ds-bot: capability reconcile for %s failed: %s', sessionId, redact(error))
      })
    }
  })
  // Creation waits for these listeners, so a new Agent's first request already has its
  // tools and skill catalog. agent/pre-step is too late: a step assembles its tools first.
  ctx.on('agent/created', async function prepareCapabilities({ agent, signal }) {
    if (stopped) return
    trackAgent(agent)
    try {
      signal?.throwIfAborted?.()
      await rt.load()
      if (stopped) return
      signal?.throwIfAborted?.()
      const bot = botOfSession(agent.session.id)
      const sessionId = agent.session.id
      if ((bot?.capabilities ?? []).length > 0 || (loaded.get(sessionId)?.size ?? 0) > 0) {
        const isVisible = visibleSessions.has(sessionId)
        await prepare(agent, sessionId, { signal, foreground: isVisible, visible: isVisible })
      }
    } catch (error) {
      if (!stopped && !signal?.aborted) rt.warn('ds-bot: capability load failed: %s', redact(error))
    }
  })
  ctx.effect(() => {
    void prewarmCapabilities().catch(error => {
      if (!stopped) rt.warn('ds-bot: capability startup failed: %s', redact(error))
    })
    return async () => {
      stopped = true
      activeStartupMetrics = null
      offReleased?.()
      offArchived?.()
      const waiters = [...stopWaiters]
      stopWaiters.clear()
      for (const wake of waiters) wake()
      foregroundLimiter.cancelAll()
      backgroundLimiter.cancelAll()
      inflightResolutions.clear()
      startupSessions.clear()
      visibleSessions.clear()
      const live = [...mounts.values()]
      const trackedAgents = new Set(mounts.keys())
      for (const reference of agents.values()) {
        const agent = reference.deref()
        if (agent) trackedAgents.add(agent)
      }
      for (const agent of trackedAgents) {
        bumpAgentGeneration(agent)
        const preparation = preparations.get(agent)
        if (preparation) {
          preparation.abandoned = true
          preparations.delete(agent)
          releasePreparationSlot(preparation)
          cancelPreparationBackgroundAcquire(preparation)
        }
        inflightMounts.delete(agent)
        inflightDrainWaiters.delete(agent)
        mountAttempts.delete(agent)
        activeReconciles.delete(agent)
        reconcileStalled.delete(agent)
        queued.delete(agent)
        notifyAgentReleased(agent)
      }
      mounts.clear()
      agents.clear()
      sessionStatuses.clear()
      loaded.clear()
      pendingDrops.clear()
      frozenCatalogs.clear()
      statusesCache = undefined
      await Promise.all(live.flatMap(agentMounts => [...agentMounts.values()].map(disposeMount)))
    }
  }, 'ds-bot: capabilities')
  const loadedPackStatusesOf = (sessionId) => {
    const result = new Map()
    const entries = loaded.get(sessionId)
    if (!entries || entries.size === 0) return result
    const bot = botOfSession(sessionId)
    const byItem = bot ? sessionStatuses.get(bot.id) : undefined
    for (const [packName, leaves] of entries) {
      if (!leaves || leaves.size === 0) {
        result.set(packName, { state: 'ready', readyLeaves: [] })
        continue
      }
      const readyLeaves = []
      let errorStatus
      let needsApproval = false
      for (const leaf of leaves) {
        const st = byItem?.get(leaf)?.get(sessionId)
        if (st?.state === 'ready') readyLeaves.push(leaf)
        else if (st?.state === 'error' && !errorStatus) errorStatus = st
        else if (st?.state === 'needs-approval') needsApproval = true
      }
      if (readyLeaves.length === leaves.size) {
        result.set(packName, { state: 'ready', readyLeaves })
      } else if (readyLeaves.length > 0) {
        const blocker = errorStatus ? 'error' : needsApproval ? 'needs-approval' : 'connecting'
        result.set(packName, {
          state: 'partial',
          blocker,
          ...(errorStatus?.error ? { error: errorStatus.error } : {}),
          readyLeaves,
        })
      } else if (errorStatus) {
        result.set(packName, {
          state: 'error',
          ...(errorStatus.error ? { error: errorStatus.error } : {}),
          readyLeaves: [],
        })
      } else if (needsApproval) {
        result.set(packName, { state: 'needs-approval', readyLeaves: [] })
      } else {
        result.set(packName, { state: 'connecting', readyLeaves: [] })
      }
    }
    return result
  }
  Object.assign(rt, {
    capabilitySave,
    capabilityDelete,
    dropOrphanCapabilities,
    capabilityEndpoint,
    capabilityLibraryView: libraryView,
    capabilityStatusesView,
    capabilityStartupTelemetry: () => (startupTelemetry ? { ...startupTelemetry } : null),
    reconcileCapabilities: reconcile,
    scheduleCapabilitiesReconcile: scheduleReconcile,
    ensureCapabilities,
    beginVisibleCapabilities,
    expandCapabilities: names => expandCapabilityNames(names, library()),
    changeCapabilityAttachment: changeAttachment,
    usePack,
    dropPack,
    hasLoadedPacks: sessionId => (loaded.get(sessionId)?.size ?? 0) > 0,
    loadedPacksOf: sessionId => new Set(loaded.get(sessionId)?.keys() ?? []),
    loadedPackStatusesOf,
  })
}
