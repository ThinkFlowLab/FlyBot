// Connectors: outside services every Bot can use. One engine mounts each
// connected service's MCP server on the plugin context through the local
// gateway (gateway.js), so every Bot gets mcp__<id>__* tools while credentials
// stay DS Bot secrets that never reach the mcp-client config. OAuth sign-in is
// in oauth.js, the service list in catalog.js, mail in mail/.
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { homedir, platform } from 'node:os'
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { CATALOG, entryOf, customId, tokenSecretOf, refreshSecretOf, clientSecretOf, keySecretOf, envSecretOf } from './catalog.js'
import * as oauth from './oauth.js'
import { createGateway, isAllowedConnectorUrl } from './gateway.js'
import { install as installMail } from './mail/index.js'
import { install as installX, X_TOOL_NAMES } from './x/index.js'
import { CONNECTOR_IDS } from '../capabilities.js'
import { matchSecretRefs } from '../secret-refs.js'
import { DS_BOT_REPO } from '../diagnostics.js'
import { preferredCallbackLang, sendOAuthCallbackPage } from '../oauth-callback-page.js'
import { output } from '../tools.js'
import { createMcpClientLoader } from '../mcp-client-loader.js'

export const GITHUB_SECRET = 'GITHUB_TOKEN'
const CHECK_TIMEOUT_MS = 15_000
const SIGN_IN_TIMEOUT_MS = 10 * 60_000
const BOT_RETRY_COOLDOWN_MS = 5_000
const SECRET_REF = /\$DSH_SECRET_([A-Z][A-Z0-9_]*)/g
const MAX_REQUESTS = 20
const GITHUB_API = 'https://api.github.com'

// Asks GitHub who the token belongs to. Any token GitHub accepts passes.
export async function signIn(token, { api = GITHUB_API, fetch: request = fetch } = {}) {
  let response
  try {
    response = await request(`${api.replace(/\/$/, '')}/user`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'ds-bot', 'X-GitHub-Api-Version': '2022-11-28' },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    })
  } catch {
    throw new Error('Could not reach GitHub')
  }
  if (response.status === 401) throw new Error('GitHub did not accept this token')
  if (!response.ok) throw new Error(`GitHub answered ${response.status}`)
  const user = await response.json().catch(() => ({}))
  if (typeof user?.login !== 'string') throw new Error('GitHub did not say who this token belongs to')
  return { login: user.login }
}

export function install(rt) {
  const { ctx, state } = rt
  for (const entry of CATALOG) CONNECTOR_IDS.add(entry.id)
  const options = rt.config.github === false ? null : { api: GITHUB_API, ...rt.config.github }
  const insecure = (url) => !/^https:\/\//i.test(String(url))
  let stopped = false
  let queue = Promise.resolve()
  const mounts = new Map()
  const botRetries = new Map()
  const botRetryCooldowns = new WeakMap()
  const statuses = new Map()
  const pendings = new Map()
  const refreshes = new Map()
  const connectionEpochs = new Map()
  const connectorMutations = new Map()
  const gateways = { gw: null }
  let xApi = null

  // An added remote server that signs in with OAuth takes the same shape as a
  // catalog OAuth entry, so credentials, mounts, refresh, and rows need no
  // separate path. Rows added before this have no `oauth` flag and stay as they were.
  const customEntry = (id, custom) => {
    const added = { id, name: custom.name, category: 'custom', about: custom.url ?? custom.command ?? '', auth: { kind: 'custom' }, custom }
    if (custom.oauth !== true || custom.url === undefined) return added
    return { ...added, auth: { kind: 'oauth' }, remote: { url: custom.url } }
  }
  const entries = () => {
    const list = [...CATALOG.filter(entry => entry.id !== 'github' || options !== null)]
    for (const [id, saved] of Object.entries(state.connectors ?? {})) {
      if (saved?.custom) list.push(customEntry(id, saved.custom))
    }
    return list
  }
  const entryFor = (id) => {
    const catalog = entryOf(id)
    // rt.config.github keeps its url/api overrides from the old single connector.
    if (catalog !== undefined && id === 'github' && options?.url !== undefined) {
      return { ...catalog, remote: { url: options.url } }
    }
    if (catalog !== undefined) return catalog
    const custom = state.connectors?.[id]?.custom
    if (custom !== undefined) return customEntry(id, custom)
    return undefined
  }
  const known = (id) => {
    const entry = entryFor(String(id ?? ''))
    if (entry === undefined || entry.id === 'github' && options === null) throw new Error('No such connector')
    return entry
  }
  const reason = (error) => rt.redactSecrets([error, error?.cause].filter(Boolean).map(part => String(part?.message ?? part)).join(': ') || 'error').slice(0, 300)
  const isAllowlistBlocked = (entry) => Boolean(entry?.auth?.allowlist && !entry.auth.client?.id)
  const allowlistMessage = (entry) => {
    const localUrl = entry.auth?.allowlist?.localUrl
    return localUrl
      ? `${entry.name} remote MCP only allows approved clients. Use the desktop local MCP server (${localUrl}) under Settings → Connectors → Custom instead.`
      : `${entry.name} remote MCP only allows approved clients.`
  }

  // --- credentials ------------------------------------------------------

  const credentialOf = (id) => {
    const entry = entryFor(id)
    if (entry === undefined) return undefined
    if (entry.auth.kind === 'none') return {}
    if (entry.auth.kind === 'oauth') {
      const token = rt.secretValue(tokenSecretOf(id))
      return token === undefined ? undefined : { Authorization: `Bearer ${token}` }
    }
    if (entry.auth.kind === 'key') {
      const key = rt.secretValue(keySecretOf(id))
      return key === undefined ? undefined : { key }
    }
    return {}
  }
  const hasCredential = (id) => {
    const entry = entryFor(id)
    if (entry === undefined) return false
    if (entry.id === 'x') return xApi?.isEnabled?.() ?? state.connectors?.x?.enabled === true
    if (entry.auth.kind === 'none') return state.connectors?.[id] !== undefined
    return credentialOf(id) !== undefined
  }

  // Header names are case-insensitive (RFC 9110 §5.1), but object keys are not:
  // a typed `authorization` must be replaced by the sign-in token, not kept next
  // to it. Replace by name ignoring case so exactly one auth header goes out.
  const setHeader = (headers, name, value) => {
    const lower = name.toLowerCase()
    for (const existing of Object.keys(headers)) {
      if (existing.toLowerCase() === lower) delete headers[existing]
    }
    headers[name] = value
  }

  // What the gateway sends upstream for a connector.
  const upstreamOf = (id) => {
    const entry = entryFor(id)
    if (entry === undefined || !hasCredential(id)) return undefined
    let url = entry.custom?.url ?? entry.remote?.url
    if (url === undefined) return undefined
    const headers = { ...(entry.headers ?? {}) }
    // An added server keeps the headers the user typed; its sign-in token goes on top.
    for (const [name, raw] of Object.entries(entry.custom?.headers ?? {})) {
      headers[name] = String(raw).replace(SECRET_REF, (_m, n) => rt.secretValue(n) ?? '')
    }
    const cred = credentialOf(id)
    if (entry.auth.kind === 'oauth' && cred !== undefined) {
      for (const [name, value] of Object.entries(cred)) setHeader(headers, name, value)
    }
    if (entry.auth.kind === 'key' && cred !== undefined) {
      if (entry.auth.header) setHeader(headers, entry.auth.header, `${entry.auth.prefix ?? ''}${cred.key}`)
      else if (entry.auth.query) {
        const parsed = new URL(url)
        parsed.searchParams.set(entry.auth.query, cred.key)
        url = String(parsed)
      }
    }
    return { url, headers }
  }

  const gateway = async () => {
    gateways.gw ??= createGateway({
      credential: upstreamOf,
      readOnly: id => state.connectors?.[id]?.readOnly === true,
      onUnauthorized: id => refreshConnector(id),
      sessionRecovery: id => {
        const mount = mounts.get(id)
        if (mount?.fiber === undefined || mount.connecting === true || statuses.has(id)) return undefined
        return isCurrent => {
          void remount(id, () => mounts.get(id) === mount && isCurrent())
        }
      },
      log: (...args) => rt.warn(...args),
    })
    await gateways.gw.listen()
    return gateways.gw
  }

  const loadMcpPlugin = createMcpClientLoader(ctx, { unavailableError: 'This DSH cannot load connectors' })

  const resolveRefs = (value) => String(value).replace(SECRET_REF, (_m, name) => rt.secretValue(name) ?? '')

  async function configFor(id) {
    const entry = entryFor(id)
    if (entry?.custom !== undefined && entry.custom.command !== undefined) {
      const env = {}
      for (const [key, raw] of Object.entries(entry.custom.env ?? {})) env[key] = resolveRefs(raw)
      const args = (entry.custom.args ?? []).map(resolveRefs)
      return { transport: 'stdio', serverName: id, command: entry.custom.command, args, env }
    }
    const gw = await gateway()
    return { transport: 'streamable-http', serverName: id, url: gw.urlFor(id), headers: gw.headers() }
  }

  // A mount fingerprint covers the config a change must re-mount for; access and
  // refresh tokens live in the gateway, so changing one never re-mounts.
  async function fingerprint(id) {
    const config = await configFor(id)
    return JSON.stringify(config)
  }

  const epochOf = id => connectionEpochs.get(id) ?? 0
  const bumpEpoch = (id) => {
    const next = epochOf(id) + 1
    connectionEpochs.set(id, next)
    return next
  }

  // Credential write-back and connection teardown are one serialized mutation
  // per connector. A refresh can otherwise interleave its three async writes
  // with disconnect's deletes and resurrect credentials after the row is gone.
  const credentialCommits = new Map()
  const taintedCredentials = new Set()
  const mutateConnector = (id, task) => {
    const previous = connectorMutations.get(id) ?? Promise.resolve()
    const current = previous.catch(() => {}).then(task)
    connectorMutations.set(id, current)
    const cleanup = () => { if (connectorMutations.get(id) === current) connectorMutations.delete(id) }
    current.then(cleanup, cleanup)
    return current
  }

  const updateCredentials = (id, task, { barrier = false } = {}) => {
    // The eager bump invalidates any in-flight refresh right away; the terminal
    // bump in finally closes the gap where a refresh started after the eager
    // bump paired the new epoch with pre-mutation credentials, even if the
    // mutation throws partway through. When `barrier` is set, the commit barrier
    // stays active until AFTER the terminal epoch bump so woken readers observe
    // the post-bump epoch alongside the committed state.
    bumpEpoch(id)
    return mutateConnector(id, async () => {
      let releaseCommit
      let commitDone
      if (barrier) {
        commitDone = new Promise(resolve => { releaseCommit = resolve })
        credentialCommits.set(id, commitDone)
      }
      try {
        return await task()
      } finally {
        bumpEpoch(id)
        if (barrier) {
          if (credentialCommits.get(id) === commitDone) credentialCommits.delete(id)
          releaseCommit()
        }
      }
    })
  }

  const connectorState = (id) => {
    if (id === 'x') return xApi?.currentState?.() ?? { state: 'off' }
    const mount = mounts.get(id)
    const status = statuses.get(id)
    const connected = hasCredential(id)
    const failedMount = connected && mount !== undefined && mount.fiber === undefined
    const state_ = status?.state ?? (!connected ? 'off' : mount?.fiber !== undefined && mount.connecting !== true ? 'ready' : failedMount ? 'error' : 'connecting')
    const error = status?.error ?? (status === undefined && failedMount ? mount.error : undefined)
    return { state: state_, error }
  }

  // Refresh success only clears refresh-owned statuses; mount and sign-in
  // lifecycles own theirs, and a fiberless placeholder always stays retryable.
  const clearRefreshStatus = (id) => {
    const current = statuses.get(id)
    if (current !== undefined && current.owner !== 'mount' && current.owner !== 'sign-in') {
      statuses.delete(id)
    }
    if (!statuses.has(id)) {
      const mount = mounts.get(id)
      if (mount !== undefined && mount.fiber === undefined) {
        statuses.set(id, { state: 'error', error: mount.error ?? 'Could not connect', owner: 'mount' })
      } else if (mount?.connecting === true) {
        statuses.set(id, { state: 'connecting', owner: 'mount' })
      }
    }
  }

  const unmount = (id, { invalidate = false } = {}) => {
    // Only credential loss or replacement invalidates an in-flight OAuth
    // refresh; mount-only restarts keep credentials and must not discard
    // rotated tokens.
    if (invalidate) bumpEpoch(id)
    return mutateConnector(id, async () => {
      const mount = mounts.get(id)
      mounts.delete(id)
      if (invalidate && statuses.get(id)?.owner !== 'sign-in') statuses.delete(id)
      if (mount?.fiber !== undefined) await Promise.resolve().then(() => mount.fiber.dispose()).catch(() => {})
      // The gateway's per-connector session state (handshake replay, dead-session
      // chains, backoff) belongs to the mount: a re-mounted client opens its own
      // fresh session and stale state must never rewrite it. This also cancels any
      // session rebuild still in flight for this connector.
      gateways.gw?.forget(id)
    })
  }

  async function mountOne(id) {
    const fp = await fingerprint(id)
    if (mounts.get(id)?.fp === fp) return
    await unmount(id)
    statuses.set(id, { state: 'connecting', owner: 'mount' })
    try {
      const plugin = await loadMcpPlugin()
      if (stopped) return
      const config = { ...(await configFor(id)), failOnStartupError: true }
      if (stopped) return
      const fiber = ctx.plugin(plugin, config)
      const mount = { fp, fiber, connecting: true }
      mounts.set(id, mount)
      await fiber.await()
      if (stopped || mounts.get(id) !== mount) return
      mount.connecting = false
      if (statuses.get(id)?.owner === 'mount') statuses.delete(id)
      settleRequests(id)
    } catch (error) {
      await unmount(id)
      if (stopped || !hasCredential(id)) return
      const message = reason(error)
      mounts.set(id, { fp, error: message })
      if (statuses.get(id)?.state !== 'needs-sign-in') {
        statuses.set(id, { state: 'error', error: message, owner: 'mount' })
      }
      rt.warn('ds-bot: connector %s failed: %s', id, message)
    }
  }

  function referencedConnectorSecrets(id) {
    const names = new Set()
    const scan = (raw) => {
      if (typeof raw !== 'string') return
      for (const match of raw.matchAll(/\$DSH_SECRET_([A-Z][A-Z0-9_]*)/g)) names.add(match[1])
    }
    for (const entry of entries()) {
      if (entry.id === 'mail' || entry.id === 'x' || id !== undefined && entry.id !== id) continue
      if (state.connectors?.[entry.id] === undefined) continue
      if (entry.auth.kind === 'oauth') names.add(tokenSecretOf(entry.id))
      if (entry.auth.kind === 'key') names.add(keySecretOf(entry.id))
      if (entry.custom !== undefined) {
        for (const val of Object.values(entry.custom.headers ?? {})) scan(val)
        for (const val of Object.values(entry.custom.env ?? {})) scan(val)
        for (const arg of entry.custom.args ?? []) scan(arg)
      }
    }
    return names
  }

  async function resolveConnectorSecrets(id) {
    if (typeof rt.resolveExternalForBot !== 'function') return
    const names = referencedConnectorSecrets(id)
    if (names.size > 0) {
      await rt.resolveExternalForBot(undefined, { names }).catch(() => {})
    }
  }

  async function reconcile(force = false) {
    await resolveConnectorSecrets()
    for (const id of mounts.keys()) {
      const missing = !hasCredential(id)
      if (force || missing) await unmount(id, { invalidate: missing })
    }
    for (const entry of entries()) {
      if (entry.id === 'mail' || entry.id === 'x' || !hasCredential(entry.id)) continue
      await mountOne(entry.id)
    }
  }
  const enqueue = (work) => {
    queue = queue.then(work).catch(error => rt.warn('ds-bot: connectors: %s', reason(error)))
    return queue
  }
  const sync = (force = false) => {
    const mcp = enqueue(() => reconcile(force))
    const x = Promise.resolve()
      .then(() => xApi?.sync?.(force))
      .catch(error => rt.warn('ds-bot: connectors (x): %s', reason(error)))
    return Promise.all([mcp, x]).then(() => {})
  }

  async function restartMount(id) {
    await unmount(id)
    if (!stopped && hasCredential(id)) await mountOne(id)
  }

  function remount(id, shouldRetry) {
    return enqueue(async () => {
      if (stopped || !shouldRetry() || !hasCredential(id)) return
      await restartMount(id)
    })
  }

  // --- secrets ----------------------------------------------------------

  const keptSecret = async (name) => { await rt.loadSecrets(); return rt.secretValue(name) !== undefined }
  const writeSecret = async (name, value, purpose) => {
    const kept = await keptSecret(name)
    await rt.secretEndpoint('secret-set', { name, value, purpose, ...(kept ? {} : { scope: [] }) })
  }
  const dropSecrets = async (id) => {
    await rt.loadSecrets()
    for (const name of [tokenSecretOf(id), refreshSecretOf(id), clientSecretOf(id), keySecretOf(id)]) {
      if (id !== 'github' || name === GITHUB_SECRET || name !== tokenSecretOf(id)) {
        if (rt.secretValue(name) !== undefined) await rt.secretEndpoint('secret-delete', { name }).catch(() => {})
      }
    }
  }
  const saveState = async (id, patch) => {
    state.connectors = { ...(state.connectors ?? {}), [id]: { ...state.connectors?.[id], ...patch } }
    await rt.save()
  }

  // --- OAuth sign-in ----------------------------------------------------

  const finishTokens = async (id, entry, tokens, extra = {}) => {
    const account = await readAccount(id, entry, tokens.access_token).catch(() => undefined)
    return updateCredentials(id, async () => {
      if (typeof extra.canCommit === 'function' && !extra.canCommit()) return false
      await rt.loadSecrets()
      // Re-verify attempt ownership AFTER `await rt.loadSecrets()` with zero awaits
      // before our first mutation so a cancel/replacement during loadSecrets aborts cleanly.
      if (typeof extra.canCommit === 'function' && !extra.canCommit()) return false
      const purpose = `${entry.name} connector`
      const prevConnector = state.connectors?.[id]
      const prevSecrets = {
        access: rt.secretValue(tokenSecretOf(id)),
        refresh: rt.secretValue(refreshSecretOf(id)),
        client: rt.secretValue(clientSecretOf(id)),
      }
      const needsWalMarker = extra.oauth !== undefined || extra.client !== undefined
      const writeSecretDirect = (name, value, hadSecret) => rt.secretEndpoint('secret-set', {
        name,
        value,
        purpose,
        ...(hadSecret ? {} : { scope: [] }),
      })
      let rollbackFailed = false
      const restoreSecret = async (name, value) => {
        try {
          if (value === undefined) {
            if (rt.secretValue(name) !== undefined) await rt.secretEndpoint('secret-delete', { name })
          } else if (rt.secretValue(name) !== value) {
            await writeSecretDirect(name, value, rt.secretValue(name) !== undefined)
          }
        } catch {
          rollbackFailed = true
        }
      }
      const rollback = async () => {
        // Keep `credentialsTainted: true` in memory BEFORE restoring any secret so
        // `secrets.js`'s internal `rt.save()` never persists an untainted state row
        // alongside partially restored secrets. Only clear taint after ALL secrets
        // have been restored cleanly.
        if (needsWalMarker) {
          state.connectors = {
            ...(state.connectors ?? {}),
            [id]: { ...(prevConnector ?? {}), credentialsTainted: true },
          }
        }
        await restoreSecret(tokenSecretOf(id), prevSecrets.access)
        await restoreSecret(refreshSecretOf(id), prevSecrets.refresh)
        await restoreSecret(clientSecretOf(id), prevSecrets.client)
        if (!rollbackFailed) {
          try {
            if (prevConnector === undefined) {
              if (state.connectors?.[id] !== undefined) {
                const next = { ...(state.connectors ?? {}) }
                delete next[id]
                state.connectors = next
                await rt.save()
              }
            } else {
              state.connectors = { ...(state.connectors ?? {}), [id]: prevConnector }
              await rt.save()
            }
          } catch {
            rollbackFailed = true
          }
        }
        if (rollbackFailed) {
          taintedCredentials.add(id)
          if (state.connectors?.[id] !== undefined) {
            state.connectors = {
              ...(state.connectors ?? {}),
              [id]: { ...(prevConnector ?? state.connectors[id]), credentialsTainted: true },
            }
            await rt.save().catch(() => {})
          }
        }
      }
      // Write-ahead taint marker before mutating secrets when pin/client changes:
      // if the process crashes or rollback fails mid-commit, a cold restart still
      // sees `credentialsTainted: true` on disk and refuses to send mixed credentials.
      // If writing the WAL marker itself fails (before any secret changed), restore
      // in-memory state cleanly without tainting the untouched connection.
      if (needsWalMarker) {
        try {
          await saveState(id, { credentialsTainted: true })
        } catch (walError) {
          if (prevConnector === undefined) {
            if (state.connectors?.[id] !== undefined) {
              const next = { ...(state.connectors ?? {}) }
              delete next[id]
              state.connectors = next
            }
          } else if (state.connectors?.[id] !== undefined) {
            const restored = { ...state.connectors[id] }
            if (prevConnector.credentialsTainted === true) restored.credentialsTainted = true
            else delete restored.credentialsTainted
            state.connectors = { ...(state.connectors ?? {}), [id]: restored }
          }
          throw walError
        }
        if (typeof extra.canCommit === 'function' && !extra.canCommit()) {
          await rollback()
          return false
        }
      }
      // Point of no return: claim exclusive commit phase synchronously (zero awaits
      // before the first secret write) so external cancel/re-sign-in waits for this
      // commit barrier instead of interleaving inside the secrets queue.
      extra.onCommitStart?.()
      try {
        await writeSecretDirect(tokenSecretOf(id), tokens.access_token, prevSecrets.access !== undefined)
        if (typeof tokens.refresh_token === 'string' && tokens.refresh_token !== '') {
          await writeSecretDirect(refreshSecretOf(id), tokens.refresh_token, prevSecrets.refresh !== undefined)
        } else if (prevSecrets.refresh !== undefined) {
          await rt.secretEndpoint('secret-delete', { name: refreshSecretOf(id) })
        }
        let clientPatch
        if (extra.client !== undefined) {
          const { clientSecret, ...clientRest } = extra.client
          if (typeof clientSecret === 'string' && clientSecret !== '') {
            await writeSecretDirect(clientSecretOf(id), clientSecret, prevSecrets.client !== undefined)
          } else if (prevSecrets.client !== undefined) {
            await rt.secretEndpoint('secret-delete', { name: clientSecretOf(id) })
          }
          clientPatch = clientRest
        }
        const nextRow = {
          ...state.connectors?.[id],
          account,
          connectedAt: Date.now(),
          tokenExpiresAt: Number.isFinite(tokens.expires_in) ? Date.now() + tokens.expires_in * 1000 : undefined,
          ...(extra.oauth !== undefined ? { oauth: extra.oauth } : {}),
          ...(clientPatch !== undefined ? { client: clientPatch } : {}),
        }
        delete nextRow.credentialsTainted
        state.connectors = { ...(state.connectors ?? {}), [id]: nextRow }
        await rt.save()
        taintedCredentials.delete(id)
        return true
      } catch (error) {
        await rollback()
        throw error
      }
    }, { barrier: true })
  }

  async function readAccount(id, entry, token) {
    if (entry.whoami === undefined) return undefined
    if (id === 'github') return (await signIn(token, { api: options.api })).login
    const response = await fetch(entry.whoami.url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) })
    if (!response.ok) return undefined
    const body = await response.json().catch(() => ({}))
    return typeof body?.[entry.whoami.field] === 'string' ? body[entry.whoami.field] : undefined
  }

  // close() waits for the connections still open on the listener, and a browser
  // keeps one alive: the callback port would stay bound after the attempt ends.
  // When tearing down right after sending the callback HTML (`response`), wait
  // for the response to flush cleanly with `Connection: close` before forcing
  // any lingering sockets closed so the browser never receives a TCP RST.
  const closeListener = (listener, { response } = {}) => new Promise(resolve => {
    if (listener?.listening !== true) { resolve(); return }
    const forceCloseSockets = () => {
      for (const socket of listener.loopbackSockets ?? []) socket.destroy()
      listener.loopbackSockets?.clear()
    }
    if (!response) {
      forceCloseSockets()
      try { listener.close(() => resolve()) } catch { resolve() }
      return
    }
    let settled = false
    let grace = null
    const done = () => {
      if (settled) return
      settled = true
      if (grace !== null) clearTimeout(grace)
      resolve()
    }
    try { listener.close(done) } catch { done(); return }
    listener.closeIdleConnections?.()
    let scheduled = false
    const scheduleForce = () => {
      if (scheduled || settled) return
      scheduled = true
      grace = setTimeout(() => {
        forceCloseSockets()
        done()
      }, 250)
      grace.unref?.()
    }
    if (!response.writableFinished && !response.destroyed) {
      response.once('finish', scheduleForce)
      response.once('close', scheduleForce)
    } else {
      scheduleForce()
    }
  })

  async function endPending(id, status, expectedPending, { response } = {}) {
    // If an external cancel/re-sign-in arrives after `finishTokens` already crossed
    // its point of no return into secret writes, wait for the commit barrier to
    // settle before tearing down so it cannot interleave with the secrets queue.
    if (expectedPending === undefined) {
      while (pendings.get(id)?.committing === true && credentialCommits.has(id)) {
        await credentialCommits.get(id)
      }
    }
    const pending = pendings.get(id)
    if (expectedPending !== undefined && pending !== expectedPending) return false
    pendings.delete(id)
    if (pending?.timer !== undefined) clearTimeout(pending.timer)
    // Update status synchronously before awaiting listener teardown so a newer
    // attempt started while sockets drain can never have its status clobbered.
    if (status !== undefined) statuses.set(id, status)
    else statuses.delete(id)
    await closeListener(pending?.listener, { response })
    return true
  }

  // The loopback server for the browser flow: fixed port first, else a random one.
  async function loopback(ready) {
    const listener = createServer((req, res) => {
      req.on('error', () => res.destroy())
      res.on('error', () => req.destroy())
      let url
      try { url = new URL(req.url ?? '/', 'http://127.0.0.1') } catch { res.writeHead(400); res.end(); return }
      if (url.pathname !== '/callback') { res.writeHead(404); res.end(); return }
      const lang = preferredCallbackLang(req.headers['accept-language'])
      const failed = Boolean(url.searchParams.get('error')) || !url.searchParams.get('code')
      sendOAuthCallbackPage(res, {
        status: 200,
        ok: !failed,
        title: failed
          ? (lang === 'zh' ? '未完成登录' : 'Sign-in not completed')
          : (lang === 'zh' ? '已登录 DS Bot' : 'Signed in'),
        body: lang === 'zh'
          ? '你可以关闭此标签页并返回 DS Bot。'
          : 'You can close this tab and return to DS Bot.',
        lang,
        closeConnection: true,
      })
      void ready({ code: url.searchParams.get('code'), state: url.searchParams.get('state'), iss: url.searchParams.get('iss'), error: url.searchParams.get('error'), errorDescription: url.searchParams.get('error_description'), response: res }).catch(error => rt.warn('ds-bot: connector sign-in callback failed: %s', reason(error)))
    })
    const sockets = new Set()
    listener.loopbackSockets = sockets
    listener.on('connection', socket => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })
    listener.on('error', error => {
      if (listener.listening) rt.warn('ds-bot: connector sign-in listener failed: %s', error?.code ?? 'error')
    })
    const listen = port => new Promise((resolve, reject) => {
      const onError = error => { listener.off('listening', onOk); reject(error) }
      const onOk = () => { listener.off('error', onError); resolve() }
      listener.once('error', onError)
      listener.once('listening', onOk)
      listener.listen(port, '127.0.0.1')
    })
    try {
      await listen(oauth.FIXED_CALLBACK_PORT)
      return { listener, fixed: true, redirectUri: `http://127.0.0.1:${oauth.FIXED_CALLBACK_PORT}/callback` }
    } catch {
      await listen(0)
      const port = listener.address().port
      return { listener, fixed: false, redirectUri: `http://127.0.0.1:${port}/callback` }
    }
  }

  async function startBrowserFlow(id, entry, pending, expectedPending) {
    const bound = pending.listener === undefined
      ? await loopback(({ code, state, iss, error, errorDescription, response }) => completeBrowser(id, { code, state, iss, error, errorDescription, response }))
      : pending
    const { listener, fixed, redirectUri } = bound
    // A reused listener arrives with the replaced attempt's timeout, which would
    // otherwise end this one when it fires.
    const { timer: previousTimer, pendingClient: explicitClient, ...rest } = pending
    if (previousTimer !== undefined) clearTimeout(previousTimer)
    if (stopped || (expectedPending !== undefined && pendings.get(id) !== expectedPending)) {
      if (pending.listener === undefined) await closeListener(listener)
      return
    }
    const attempt = { ...rest, listener, fixed, redirectUri }
    pendings.set(id, attempt)
    try {
      // Wait for any in-flight credential+pin commit so we never pair an older
      // `saved.client` scope with a freshly written `clientSecret`.
      while (credentialCommits.has(id)) {
        await credentialCommits.get(id)
      }
      if (stopped || pendings.get(id) !== attempt) {
        if (stopped) await endPending(id, undefined, attempt)
        return
      }
      const saved = state.connectors?.[id]
      // Never backfill `saved.oauth` onto a legacy client that lacks its own trust
      // scope: older releases persisted `saved.oauth` during `beginSignIn()` before
      // code exchange, so it may point at a different AS than `clientSecret`.
      // If a prior commit crashed or failed rollback (in memory or persisted on disk),
      // treat stored client credentials as tainted.
      const tainted = taintedCredentials.has(id) || saved?.credentialsTainted === true
      const storedClient = explicitClient ?? (!tainted && saved?.client ? {
        ...saved.client,
        clientSecret: rt.secretValue(clientSecretOf(id)),
      } : undefined)
      // Hold any newly registered or selected client in memory until token
      // exchange succeeds so a cancelled or failed re-sign-in never overwrites
      // the active connection's client or secret.
      let registeredClient
      const persist = async (client) => { registeredClient = client }
      const resolved = await oauth.resolveClient(entry, pending.discovery, redirectUri, fixed, storedClient, { persist })
      if (stopped || pendings.get(id) !== attempt) {
        if (stopped) await endPending(id, undefined, attempt)
        return
      }
      if (resolved === null) {
        const timer = setTimeout(() => void expire(id, attempt), SIGN_IN_TIMEOUT_MS)
        timer.unref?.()
        attempt.timer = timer
        statuses.set(id, { state: 'needs-client', owner: 'sign-in' })
        return
      }
      const trustScope = oauth.clientTrustScope(pending.discovery)
      const pendingClient = registeredClient ?? (resolved.via === 'dcr' && storedClient !== undefined
        ? {
          ...storedClient,
          ...trustScope,
          via: 'dcr',
          clientId: resolved.clientInformation.client_id,
          ...(resolved.clientInformation.client_secret !== undefined ? { clientSecret: resolved.clientInformation.client_secret } : {}),
        }
        : {
          via: resolved.via,
          clientId: resolved.clientInformation.client_id,
          ...(resolved.via !== 'cimd' && resolved.via !== 'catalog' && resolved.clientInformation.client_secret !== undefined ? { clientSecret: resolved.clientInformation.client_secret } : {}),
          ...trustScope,
        })
      const stateParam = randomBytes(16).toString('base64url')
      const { url, codeVerifier } = await oauth.beginBrowser(pending.discovery, resolved.clientInformation, redirectUri, { state: stateParam })
      if (stopped || pendings.get(id) !== attempt) {
        if (stopped) await endPending(id, undefined, attempt)
        return
      }
      const timer = setTimeout(() => void expire(id, attempt), SIGN_IN_TIMEOUT_MS)
      timer.unref?.()
      Object.assign(attempt, {
        kind: 'browser',
        codeVerifier,
        expectedState: stateParam,
        clientInformation: resolved.clientInformation,
        pendingClient,
        row: { kind: 'browser', url },
        timer,
      })
      statuses.set(id, { state: 'connecting', owner: 'sign-in' })
    } catch (error) {
      await endPending(id, { state: 'error', error: reason(error), owner: 'sign-in' }, attempt)
      throw error
    }
  }

  async function expire(id, expectedPending) {
    await endPending(id, { state: 'off', error: 'Sign-in timed out', owner: 'sign-in' }, expectedPending)
  }

  async function completeBrowser(id, result) {
    const pending = pendings.get(id)
    if (pending === undefined || pending.kind !== 'browser') return
    try {
      if (result.error !== null && result.error !== undefined) throw new Error(result.errorDescription ?? result.error)
      if (result.state !== pending.expectedState) throw new Error('The sign-in answer did not match this attempt (state mismatch). Try again.')
      const entry = entryFor(id)
      const tokens = await oauth.exchange(pending.discovery, pending.clientInformation, { code: result.code, codeVerifier: pending.codeVerifier, redirectUri: pending.redirectUri, iss: result.iss ?? undefined })
      // Re-confirm this attempt was not cancelled or superseded while `exchange()`
      // was in flight so a late callback can never overwrite credentials or wipe a
      // newer sign-in attempt.
      if (stopped || pendings.get(id) !== pending) return
      const oauthPin = pending.pendingOauth ?? (pending.discovery ? {
        authorizationServerUrl: pending.discovery.authorizationServerUrl,
        resource: pending.discovery.resource,
        scope: pending.discovery.scope,
        issuer: typeof pending.discovery.metadata?.issuer === 'string' ? pending.discovery.metadata.issuer : undefined,
        tokenEndpointOrigin: oauth.tokenEndpointOrigin(pending.discovery.authorizationServerUrl, pending.discovery.metadata),
      } : undefined)
      const committed = await finishTokens(id, entry, tokens, {
        oauth: oauthPin,
        client: pending.pendingClient,
        canCommit: () => !stopped && pendings.get(id) === pending,
        onCommitStart: () => { pending.committing = true },
      })
      if (!committed) return
      await endPending(id, undefined, pending, { response: result.response })
      await sync(true)
    } catch (error) {
      await endPending(id, { state: 'error', error: reason(error), owner: 'sign-in' }, pending, { response: result.response })
    }
  }

  async function startDeviceFlow(id, entry, pending) {
    const clientId = entry.auth.client.id
    const device = await oauth.deviceBegin(clientId, (entry.auth.scopes ?? []).join(' '), { endpoints: rt.config.github?.endpoints })
    if (stopped) return
    const poll = async () => {
      const current = pendings.get(id)
      if (current === undefined || current.kind !== 'device' || stopped) return
      if (Date.now() >= current.device.expiresAt) { await expire(id); return }
      try {
        const step = await oauth.devicePoll(clientId, current.device, { endpoints: rt.config.github?.endpoints })
        if (step.state === 'done') {
          await endPending(id)
          await finishTokens(id, entry, { access_token: step.token })
          await sync(true)
          return
        }
        if (step.state === 'error') { await endPending(id, { state: 'error', error: reason(step.error), owner: 'sign-in' }); return }
        if (step.state === 'slow_down') current.interval += 5
      } catch (error) {
        await endPending(id, { state: 'error', error: reason(error), owner: 'sign-in' })
        return
      }
      current.timer = setTimeout(() => void poll(), current.interval * 1000)
      current.timer.unref?.()
    }
    const timer = setTimeout(() => void poll(), device.interval * 1000)
    timer.unref?.()
    pendings.set(id, {
      ...pending, kind: 'device', device, interval: device.interval,
      row: { kind: 'device', userCode: device.userCode, verificationUri: device.verificationUri, expiresAt: device.expiresAt },
      timer,
    })
  }

  async function beginSignIn(id) {
    const entry = known(id)
    if (entry.auth.kind !== 'oauth') throw new Error('This connector does not sign in')
    if (isAllowlistBlocked(entry)) throw new Error(allowlistMessage(entry))
    if (rt.readOnly() !== undefined) throw new Error(rt.readOnly())
    await rt.loadSecrets()
    const currentStatus = statuses.get(id)
    const previousStatus = pendings.get(id)?.previousStatus
      ?? (currentStatus?.owner === 'refresh' ? currentStatus : undefined)
    if (pendings.has(id)) await endPending(id)
    const marker = { previousStatus }
    pendings.set(id, marker)
    statuses.set(id, { state: 'connecting', owner: 'sign-in' })
    try {
      // GitHub's own flow: device code through github.com, no discovery.
      if (entry.auth.client?.deviceFlow === true) {
        await startDeviceFlow(id, entry, { previousStatus })
        return
      }
      const remote = entry.remote?.url
      if (remote === undefined) throw new Error('This connector has no server address')
      if (insecure(remote)) throw new Error('Connector addresses must start with https://')
      const discovery = await oauth.discover(remote)
      if (stopped || pendings.get(id) !== marker) return
      if (discovery.metadata === undefined) throw new Error('This service does not publish OAuth sign-in metadata')
      // Hold the prospective pin on the pending sign-in session in memory; it
      // is committed atomically with the new tokens once authorization finishes,
      // so a cancelled or failed re-sign-in leaves the existing pin untouched.
      const pendingOauth = {
        authorizationServerUrl: discovery.authorizationServerUrl,
        resource: discovery.resource,
        scope: discovery.scope,
        issuer: typeof discovery.metadata.issuer === 'string' ? discovery.metadata.issuer : undefined,
        tokenEndpointOrigin: oauth.tokenEndpointOrigin(discovery.authorizationServerUrl, discovery.metadata),
      }
      await startBrowserFlow(id, entry, { discovery, pendingOauth, previousStatus }, marker)
    } catch (error) {
      await endPending(id, { state: 'error', error: reason(error), owner: 'sign-in' }, marker)
    }
  }

  // One refresh per connector at a time; read-only windows never write.
  function refreshConnector(id) {
    if (refreshes.has(id)) return refreshes.get(id)
    const job = (async () => {
      const readOnly = rt.readOnly()
      if (readOnly !== undefined) {
        await rt.loadSecrets()
        return false
      }
      // Wait for any in-flight `finishTokens()` credential+pin commit to finish
      // (or roll back) so a refresh can never mix newly written secrets with an
      // older OAuth pin.
      while (credentialCommits.has(id)) {
        await credentialCommits.get(id)
      }
      const saved = state.connectors?.[id]
      if (taintedCredentials.has(id) || saved?.credentialsTainted === true) {
        statuses.set(id, { state: 'needs-sign-in', error: reason(oauth.lockError()), owner: 'refresh' })
        return false
      }
      const refresh = rt.secretValue(refreshSecretOf(id))
      const storedClientSecret = rt.secretValue(clientSecretOf(id))
      const epoch = epochOf(id)
      let path = saved?.client?.via ?? 'inferred'
      if (refresh === undefined || saved?.oauth === undefined) {
        statuses.set(id, { state: 'needs-sign-in', owner: 'refresh' })
        rt.warn('ds-bot: connector %s token refresh failed (client: %s; missing refresh token or OAuth metadata)', id, path)
        return false
      }
      try {
        const discovery = await oauth.rediscover(saved.oauth)
        if (epochOf(id) !== epoch) {
          rt.warn('ds-bot: connector %s token refresh discarded: the connection changed while it was in flight', id)
          return false
        }
        // Refresh with the client that signed in: catalog → the current catalog id,
        // CIMD → the published document id, DCR/manual → the stored id (+ secret).
        // Rows signed in before clients were persisted have no `client`: fall back to
        // CIMD when the AS supports it, otherwise ask the user to sign in again.
        const via = saved.client?.via
        const clientId = via === 'catalog' ? entryFor(id)?.auth?.client?.id
          : via === 'cimd' ? oauth.CIMD_CLIENT_ID
          : saved.client?.clientId ?? (discovery.metadata?.client_id_metadata_document_supported === true ? oauth.CIMD_CLIENT_ID : undefined)
        const clientVia = via ?? (saved.client?.clientId ? 'manual' : 'cimd')
        if (via === undefined && clientId !== undefined) path = `inferred/${clientVia}`
        if (clientId === undefined) {
          statuses.set(id, { state: 'needs-sign-in', owner: 'refresh' })
          rt.warn('ds-bot: connector %s token refresh failed (client: %s; no OAuth client)', id, path)
          return false
        }
        const secret = clientVia !== 'cimd' && clientVia !== 'catalog' ? storedClientSecret : undefined
        const storedClientForScope = saved.client !== undefined
          ? { ...saved.client, ...(secret !== undefined ? { clientSecret: secret } : {}) }
          : undefined
        if (storedClientForScope !== undefined && clientVia !== 'cimd' && clientVia !== 'catalog' && !oauth.clientScopeMatches(storedClientForScope, discovery)) {
          throw oauth.lockError()
        }
        const client = { client_id: clientId, ...(secret !== undefined ? { client_secret: secret } : {}) }
        const tokens = await oauth.refreshTokens(discovery, client, refresh, {
          scope: saved.oauth.scope,
          expectedTokenEndpointOrigin: saved.oauth.tokenEndpointOrigin ?? oauth.originOf(saved.oauth.authorizationServerUrl),
        })
        if (epochOf(id) !== epoch) {
          rt.warn('ds-bot: connector %s token refresh discarded: the connection changed while it was in flight', id)
          return false
        }
        const purpose = `${entryFor(id)?.name ?? id} connector`
        const written = []
        const previousValues = new Map()
        const writeRotated = async (name, value) => {
          if (!previousValues.has(name)) previousValues.set(name, rt.secretValue(name))
          await writeSecret(name, value, purpose)
        }
        const revertWritten = async () => {
          for (const [name, value] of [...written].reverse()) {
            if (rt.secretValue(name) !== value) continue
            const previous = previousValues.get(name)
            if (previous === undefined) await rt.secretEndpoint('secret-delete', { name }).catch(() => {})
            else await writeSecret(name, previous, purpose).catch(() => {})
          }
        }
        const stale = async () => {
          if (epochOf(id) === epoch) return false
          await revertWritten()
          rt.warn('ds-bot: connector %s token refresh discarded: the connection changed while it was being written', id)
          return true
        }
        return await mutateConnector(id, async () => {
          try {
            if (await stale()) return false
            await writeRotated(tokenSecretOf(id), tokens.access_token)
            written.push([tokenSecretOf(id), tokens.access_token])
            if (await stale()) return false
            if (typeof tokens.refresh_token === 'string' && tokens.refresh_token !== '' && tokens.refresh_token !== refresh) {
              // Rotation: the old refresh token stays if this write fails.
              await writeRotated(refreshSecretOf(id), tokens.refresh_token).catch(() => {})
              if (rt.secretValue(refreshSecretOf(id)) === tokens.refresh_token) written.push([refreshSecretOf(id), tokens.refresh_token])
            }
            if (await stale()) return false
            await saveState(id, {
              client: { ...saved.client, via: clientVia, clientId },
              tokenExpiresAt: Number.isFinite(tokens.expires_in) ? Date.now() + tokens.expires_in * 1000 : undefined,
            })
            if (await stale()) return false
            clearRefreshStatus(id)
            rt.warn('ds-bot: connector %s token refresh succeeded (client: %s)', id, path)
            return true
          } catch (error) {
            if (epochOf(id) !== epoch) {
              await revertWritten()
              rt.warn('ds-bot: connector %s token refresh discarded: the connection changed while it was being written', id)
              return false
            }
            throw error
          }
        })
      } catch (error) {
        if (epochOf(id) !== epoch) {
          rt.warn('ds-bot: connector %s token refresh discarded: the connection changed while it was in flight', id)
          return false
        }
        if (error?.code === 'oauth-lock') {
          statuses.set(id, { state: 'needs-sign-in', error: reason(error), owner: 'refresh' })
        } else if (oauth.invalidGrant(error)) {
          statuses.set(id, { state: 'needs-sign-in', error: 'Sign in again', owner: 'refresh' })
        } else {
          statuses.set(id, { state: 'error', error: reason(error), owner: 'refresh' })
        }
        rt.warn('ds-bot: connector %s token refresh failed (client: %s; %s)', id, path, error?.code === 'oauth-lock' ? 'oauth-lock' : oauth.invalidGrant(error) ? 'invalid_grant' : 'refresh error')
        return false
      }
    })().finally(() => refreshes.delete(id))
    refreshes.set(id, job)
    return job
  }

  // --- request cards (request_connector) ---------------------------------

  const requestsOf = (botId) => {
    const requests = (state.connectorRequests ??= {})
    if (!Object.hasOwn(requests, botId) && rt.botOf(botId) === undefined) return []
    return (requests[botId] ??= [])
  }
  const toolHint = id => (id === 'mail'
    ? 'mail_*'
    : id === 'x'
      ? (xApi?.activeToolNames?.().join(', ') || X_TOOL_NAMES.join(', '))
      : `mcp__${id}__*`)
  const settleRequests = async (id) => {
    const notes = []
    for (const [botId, list] of Object.entries(state.connectorRequests ?? {})) {
      for (const request of list) {
        if (request.status !== 'pending' || request.connectorId !== id) continue
        request.status = 'connected'
        request.settledAt = Date.now()
        const entry = entryFor(id)
        notes.push([botId, `The user connected ${entry?.name ?? id}. Its tools are available as ${toolHint(id)} now. Carry on with what you needed it for.`, request.callId, request.rootCallId])
      }
    }
    if (notes.length === 0) return
    await rt.save()
    for (const [botId, text, callId, rootCallId] of notes) {
      await rt.deliver({ toId: botId, role: 'connector', text, ...(callId ? { callId } : {}), ...(rootCallId ? { rootCallId } : {}) }).catch(error => rt.warn('ds-bot: connector note to %s failed: %s', botId, error))
    }
  }

  rt.teamTools.push(defineTool({
    name: 'list_connectors',
    description: 'List the connectors the team can use: name, what it offers, whether it is connected, and any per-Bot restrictions (turned off or unavailable on local-agent Bots; connected connectors without restrictions are available to all visible Bots). Give bot to check one Bot\'s connector availability. Connect one for yourself with request_connector.',
    parameters: {
      bot: { type: 'string', description: 'Optional exact Bot name from list_bots to check connector availability for that Bot' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      const bot = rt.botOf(self)
      if (!bot) return 'Only Bots on the team can use list_connectors.'
      const canSeeBot = candidate => candidate.private !== true || candidate.id === self
      const botRef = typeof args?.bot === 'string' ? args.bot.trim() : ''
      let target
      if (botRef) {
        target = rt.findBot(botRef)
        if (!target) {
          const team = Object.values(state.bots).map(candidate => candidate.name).join(', ')
          return `No Bot named ${botRef}. Team: ${team}`
        }
        if (!canSeeBot(target)) return `${target.name} is a private Bot; other Bots cannot inspect its connectors.`
      }
      const rows = entries().filter(entry => entry.id !== 'mail' || mailHasAccounts())
      if (rows.length === 0) return 'No connectors are set up.'
      const isBridgedConnector = entry => entry.id === 'mail' || entry.id === 'x'
      const aboutOf = entry => (entry.custom !== undefined
        ? (entry.custom.url ? 'custom HTTP MCP server' : 'custom local MCP server')
        : entry.about)
      const labelOf = (entry) => (entry.id === 'mail'
        ? (mailHasAccounts() ? 'connected' : 'not connected')
        : (() => {
          const { state: s } = connectorState(entry.id)
          if (s === 'ready') return 'connected'
          if (s === 'connecting') return 'connecting'
          if ((s === 'off' || s === 'needs-sign-in') && isAllowlistBlocked(entry)) {
            const localUrl = entry.auth.allowlist.localUrl
            return localUrl ? `remote unavailable (allowlist; use local MCP ${localUrl} via Custom)` : 'remote unavailable (allowlist)'
          }
          if (s === 'needs-sign-in') return 'needs sign-in'
          if (s === 'error') return 'error'
          return 'not connected'
        })())
      if (target) {
        const localTarget = rt.isLocalAgentRef?.(target.model ?? target.appliedModel) === true
        const lines = rows.map((entry) => {
          const label = labelOf(entry)
          const off = offFor(entry.id).includes(target.id)
          const bridged = isBridgedConnector(entry)
          let suffix = ''
          if (off) suffix = `; turned off for ${target.id === self ? 'you' : target.name}`
          else if (localTarget && !bridged) suffix = '; unavailable on local-agent Bots'
          else if (label === 'connected') suffix = `; enabled for ${target.id === self ? 'you' : target.name}`
          return `- ${entry.name} (${entry.id}) — ${aboutOf(entry)} — ${label}${suffix}`
        })
        return [`Connectors for ${target.name}${target.id === self ? ' (you)' : ''}:`, ...lines].join('\n')
      }
      const visibleBots = Object.values(state.bots)
        .filter(canSeeBot)
        .sort((a, b) => Number(b.id === self) - Number(a.id === self))
      const localVisibleBots = visibleBots.filter(candidate => rt.isLocalAgentRef?.(candidate.model ?? candidate.appliedModel) === true)
      const lines = rows.map((entry) => {
        const label = labelOf(entry)
        const offSet = new Set(offFor(entry.id))
        const offLabels = visibleBots
          .filter(candidate => offSet.has(candidate.id))
          .map(candidate => (candidate.id === self ? 'you' : candidate.name))
        const parts = []
        if (offLabels.length > 0) parts.push(`turned off for ${offLabels.join(', ')}`)
        if (!isBridgedConnector(entry)) {
          const localUnavailable = localVisibleBots
            .filter(candidate => !offSet.has(candidate.id))
            .map(candidate => (candidate.id === self ? 'you' : candidate.name))
          if (localUnavailable.length === 1 && localUnavailable[0] === 'you') parts.push('unavailable on local-agent Bots')
          else if (localUnavailable.length > 0) parts.push(`unavailable on local-agent Bots (${localUnavailable.join(', ')})`)
        }
        const suffix = parts.length > 0 ? `; ${parts.join('; ')}` : ''
        return `- ${entry.name} (${entry.id}) — ${aboutOf(entry)} — ${label}${suffix}`
      })
      return ['Connectors:', ...lines].join('\n')
    },
  }))

  function retryRefusal(id, agentId) {
    const bot = rt.botOf(rt.selfOf(agentId))
    if (bot === undefined) return 'Only Bots on the team can use retry_connector.'
    const entry = entryFor(id)
    if (entry === undefined || id === 'github' && options === null) return `No connector named ${id}.`
    if (offFor(id).includes(bot.id)) return `${entry.name} is turned off for you. The user can turn it on in your details.`
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) return `The connector cannot be retried now. ${readOnly}`
    if (entry.remote?.url === undefined && entry.custom?.url === undefined) return `${entry.name} is not a remote MCP connector.`
  }

  function queueBotRetry(id, agentId) {
    const mount = mounts.get(id)
    const pending = botRetries.get(id)
    const replacing = pending?.restarting && (mount === undefined || mount.connecting === true || statuses.get(id)?.state === 'connecting')
    if (pending !== undefined && (pending.mount === mount || replacing)) {
      pending.callers.add(agentId)
      return pending
    }
    const retry = { mount, callers: new Set([agentId]), restarting: false, done: undefined }
    const canRestart = () => {
      if (stopped || mounts.get(id) !== mount) return false
      for (const caller of retry.callers) if (retryRefusal(id, caller) === undefined) return true
      return false
    }
    retry.done = enqueue(async () => {
      if (!canRestart()) return
      await rt.loadSecrets()
      await resolveConnectorSecrets(id)
      if (!canRestart() || !hasCredential(id) || statuses.get(id)?.state === 'needs-sign-in') return
      if (!statuses.has(id) && Date.now() < (botRetryCooldowns.get(mount) ?? 0)) return 'recently-retried'
      retry.restarting = true
      await restartMount(id)
      const replacement = mounts.get(id)
      if (replacement?.fiber !== undefined && !statuses.has(id)) {
        botRetryCooldowns.set(replacement, Date.now() + BOT_RETRY_COOLDOWN_MS)
      }
    }).finally(() => {
      retry.restarting = false
      if (botRetries.get(id) === retry) botRetries.delete(id)
    })
    botRetries.set(id, retry)
    return retry
  }

  rt.teamTools.push(defineTool({
    name: 'retry_connector',
    description: 'Restart a connected remote MCP connector if its session stopped working. This keeps its credentials and does not repeat the failed tool call.',
    parameters: { id: { type: 'string', required: true, description: 'Connector id from list_connectors' } },
    output,
    async execute(args, exec) {
      await rt.load()
      const id = String(args.id ?? '').trim()
      const agentId = exec.agent?.id
      const refusal = retryRefusal(id, agentId)
      if (refusal !== undefined) return refusal
      const retry = queueBotRetry(id, agentId)
      const result = await retry.done
      const currentRefusal = retryRefusal(id, agentId)
      if (currentRefusal !== undefined) return currentRefusal
      const entry = entryFor(id)
      if (!hasCredential(id) || statuses.get(id)?.state === 'needs-sign-in') return `${entry.name} needs sign-in. Use request_connector to ask the user to connect it.`
      if (result === 'recently-retried') return `${entry.name} was just retried; use its tools instead of restarting it again.`
      const { state: s, error } = connectorState(id)
      const mount = mounts.get(id)
      if (mount !== retry.mount && s === 'ready' && mount?.fiber !== undefined) return `${entry.name} reconnected.`
      return `${entry.name} did not reconnect.${error === undefined ? '' : ` ${error}`}`
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'request_connector',
    description: 'Ask the user to connect an outside service through a card in your own chat, when you need a service that is not connected. The card shows a Connect button; your turn ends and a note arrives when the user connects or dismisses it. If the connector is already connected, this just tells you its tool prefix.',
    parameters: {
      id: { type: 'string', required: true, description: 'Connector id from list_connectors' },
      purpose: { type: 'string', required: true, description: 'One short line for the user: what you need it for' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const id = String(args.id ?? '').trim()
      const entry = id === 'mail' ? entryOf('mail') : entryFor(id)
      if (entry === undefined) return `No connector named ${id}.`
      const agentId = exec.agent?.id
      const bot = rt.botOf(rt.selfOf(agentId))
      if (bot === undefined) return 'Only Bots on the team can use request_connector.'
      if (id === 'x' && xApi.currentState().state === 'connecting' && state.connectors?.x?.mode !== 'api' && state.connectors?.x?.mode !== 'oauth') {
        await xApi.refreshProbe({ force: false }).catch(() => {})
      }
      const connected = id === 'mail' ? mailHasAccounts() : id === 'x' ? xApi.isReady() : hasCredential(id)
      const signIn = id === 'x' ? xApi.currentState().state === 'needs-sign-in' : statuses.get(id)?.state === 'needs-sign-in'
      if (connected && !signIn && !offFor(id).includes(bot.id)) {
        return `${entry.name} is already connected; use its tools (${toolHint(id)}).`
      }
      if ((!connected || signIn) && isAllowlistBlocked(entry)) return allowlistMessage(entry)
      if (offFor(id).includes(bot.id)) return `${entry.name} is turned off for you. The user can turn it on in your details.`
      if (rt.taskOwners?.has(agentId)) return 'Background tasks cannot show connector cards. Finish or report back to your own chat so it can ask the user.'
      if (rt.groupOwners.has(agentId)) return 'Connector cards only work in your own chat. Tell the group you will ask the user in your own chat, and call request_connector there.'
      if (!rt.chatOwners.has(agentId)) return 'Connector cards only work in your current own chat.'
      const readOnly = rt.readOnly()
      if (readOnly !== undefined) return `No card can be shown now. ${readOnly}`
      const list = requestsOf(bot.id)
      const now = Date.now()
      for (const request of list) if (request.status === 'pending' && request.connectorId === id) { request.status = 'canceled'; request.settledAt = now }
      list.push({
        id: randomUUID(),
        ...(exec.callId ? { callId: exec.callId } : {}),
        ...(typeof exec.rootCallId === 'string' && exec.rootCallId !== '' && exec.rootCallId !== exec.callId ? { rootCallId: exec.rootCallId } : {}),
        sessionId: agentId,
        connectorId: id,
        name: entry.name,
        purpose: String(args.purpose ?? '').trim().slice(0, 300),
        status: 'pending',
        askedAt: now,
      })
      while (list.length > MAX_REQUESTS) { const at = list.findIndex(entry => entry.status !== 'pending'); list.splice(at === -1 ? 0 : at, 1) }
      await rt.save()
      exec.concludeTurn?.()
      return `The card asking the user to connect ${entry.name} is on screen. A note arrives when the user connects or dismisses it.`
    },
  }))

  const offFor = id => state.connectors?.[id]?.offFor ?? []

  async function publishDsBotIssue(botId, { title, body }) {
    const id = 'github'
    if (options?.api !== GITHUB_API || options.endpoints !== undefined || options.url !== undefined) return undefined
    await rt.loadSecrets()
    if (rt.botOf(botId) === undefined || rt.readOnly() !== undefined
      || offFor(id).includes(botId) || state.connectors?.[id]?.readOnly === true
      || statuses.get(id)?.state === 'needs-sign-in') return undefined
    const headers = credentialOf(id)
    if (headers === undefined) return undefined
    const response = await fetch(`${GITHUB_API}/repos/${DS_BOT_REPO}/issues`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/vnd.github+json', 'User-Agent': 'ds-bot', 'X-GitHub-Api-Version': '2022-11-28' },
      body: JSON.stringify({ title, body, labels: ['bug'] }),
      redirect: 'error',
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    })
    if (response.status >= 500) throw new Error('Could not confirm whether GitHub accepted the issue')
    if (!response.ok) return undefined
    const { number } = await response.json()
    if (!Number.isSafeInteger(number) || number < 1) throw new Error('GitHub did not return an issue number')
    return `https://github.com/${DS_BOT_REPO}/issues/${number}`
  }

  // --- import -------------------------------------------------------------

  const importFiles = () => {
    const home = homedir()
    const appData = platform() === 'win32' ? (process.env.APPDATA ?? join(home, 'AppData', 'Roaming')) : null
    const files = [
      { source: 'claude', key: 'mcpServers', path: platform() === 'darwin' ? join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json') : platform() === 'win32' ? join(appData, 'Claude', 'claude_desktop_config.json') : join(home, '.config', 'Claude', 'claude_desktop_config.json') },
      { source: 'cursor', key: 'mcpServers', path: join(home, '.cursor', 'mcp.json') },
      { source: 'vscode', key: 'servers', path: platform() === 'darwin' ? join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json') : platform() === 'win32' ? join(appData, 'Code', 'User', 'mcp.json') : join(home, '.config', 'Code', 'User', 'mcp.json') },
    ]
    return files
  }
  // Scan and import read a server address the same way: only a string counts.
  // A non-string `url` (a number, object or array in a hand-edited config) must
  // not shadow a valid string `serverUrl`, and it must never be stored as-is.
  const importUrl = (spec) => (typeof spec?.url === 'string' ? spec.url : typeof spec?.serverUrl === 'string' ? spec.serverUrl : undefined)
  const importScan = async () => {
    const found = []
    for (const file of importFiles()) {
      let parsed
      try { parsed = JSON.parse(await readFile(file.path, 'utf8')) } catch { continue }
      const servers = parsed?.[file.key]
      if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) continue
      for (const [name, spec] of Object.entries(servers)) {
        if (spec === null || typeof spec !== 'object') continue
        const url = importUrl(spec)
        const command = typeof spec.command === 'string' ? spec.command : undefined
        if (url === undefined && command === undefined) continue
        found.push({
          source: file.source,
          name,
          ...(url !== undefined ? { url } : { command, args: Array.isArray(spec.args) ? spec.args.filter(arg => typeof arg === 'string') : [] }),
          envNames: Object.keys(spec.env ?? {}),
          headersNames: Object.keys(spec.headers ?? {}),
        })
      }
    }
    return found
  }
  const importPick = async (items) => {
    const scanned = await importScan()
    const wanted = new Set((Array.isArray(items) ? items : []).map(item => `${item?.source ?? ''}:${item?.name ?? ''}`))
    const picked = []
    for (const file of importFiles()) {
      let parsed
      try { parsed = JSON.parse(await readFile(file.path, 'utf8')) } catch { continue }
      const servers = parsed?.[file.key] ?? {}
      for (const [name, spec] of Object.entries(servers)) {
        if (!wanted.has(`${file.source}:${name}`) || spec === null || typeof spec !== 'object') continue
        if (scanned.some(entry => entry.source === file.source && entry.name === name)) picked.push({ name, spec })
      }
    }
    return picked
  }

  // --- view & endpoints ---------------------------------------------------

  const rowFor = (entry) => {
    if (entry.id === 'x') return xApi.rowFor(entry)
    const saved = state.connectors?.[entry.id]
    const { state: state_, error } = connectorState(entry.id)
    const connected = hasCredential(entry.id)
    const remote = entry.custom === undefined || entry.custom.url !== undefined
    return {
      id: entry.id,
      name: entry.name,
      category: entry.category,
      about: entry.about,
      auth: entry.auth,
      state: state_,
      ...(error !== undefined ? { error } : {}),
      account: saved?.account ?? (id => id === 'github' ? saved?.login : undefined)(entry.id) ?? null,
      // Signing in rewrites a row's auth to OAuth, so an added remote server asks about
      // read-only by what it has (an address) rather than by how it signs in; a catalog
      // entry with no sign-in keeps the switch off.
      ...(remote && connected && (entry.auth.kind === 'oauth' || entry.auth.kind === 'key' || (entry.custom !== undefined && entry.auth.kind === 'custom')) ? { readOnly: saved?.readOnly === true } : {}),
      offFor: saved?.offFor ?? [],
      tools: gateways.gw?.toolCount?.(entry.id) ?? 0,
      ...(entry.custom !== undefined ? { custom: true } : {}),
      ...(pendings.has(entry.id) ? { pending: pendings.get(entry.id).row } : {}),
      // The client form shows this address: the service's app must answer on it.
      ...(pendings.get(entry.id)?.redirectUri !== undefined ? { redirectUri: pendings.get(entry.id).redirectUri } : {}),
    }
  }

  const connectorsView = () => ({
    connectors: entries().filter(entry => entry.id !== 'mail').map(rowFor),
    mail: rt.mailView?.() ?? { accounts: [], google: false, offFor: [] },
  })

  const HTTP_SECRET_REF_ERROR = 'One-time secret-ref handles can only be consumed by Bot host tools (such as save_capability), not via HTTP endpoints.'
  const rejectSecretRefText = (value) => {
    if (typeof value === 'string' && matchSecretRefs(value).length > 0) throw new Error(HTTP_SECRET_REF_ERROR)
  }

  const endpoints = {
    async 'connector-connect'(body) {
      const entry = known(body.id)
      if (entry.id === 'github' && options === null) throw new Error('No such connector')
      if (entry.id === 'x') {
        const refInput = typeof body.secretRef === 'string' ? body.secretRef.trim() : typeof body.tokenRef === 'string' ? body.tokenRef.trim() : typeof body.clientSecretRef === 'string' ? body.clientSecretRef.trim() : ''
        const rawBearer = typeof body.bearerToken === 'string' ? body.bearerToken : typeof body.token === 'string' ? body.token : ''
        const rawClientSecret = typeof body.clientSecret === 'string' ? body.clientSecret : ''
        if (refInput !== '' || matchSecretRefs(rawBearer).length > 0 || matchSecretRefs(rawClientSecret).length > 0) throw new Error(HTTP_SECRET_REF_ERROR)
        await xApi.connect(body)
        return connectorsView()
      }
      if (entry.auth.kind === 'none') {
        await saveState(entry.id, { connectedAt: Date.now() })
        await sync()
        return connectorsView()
      }
      if (entry.auth.kind === 'key') {
        const remote = entry.remote?.url
        if (remote !== undefined && insecure(remote)) throw new Error('Connector addresses must start with https://')
        if (rt.readOnly() !== undefined) throw new Error(rt.readOnly())
        const refInput = typeof body.secretRef === 'string' ? body.secretRef.trim() : typeof body.keyRef === 'string' ? body.keyRef.trim() : ''
        const rawKey = typeof body.key === 'string' ? body.key.trim() : ''
        if (refInput !== '' || matchSecretRefs(rawKey).length > 0) throw new Error(HTTP_SECRET_REF_ERROR)
        if (rawKey === '') throw new Error('Paste a key first')
        await writeSecret(keySecretOf(entry.id), rawKey, `${entry.name} connector`)
        await saveState(entry.id, { connectedAt: Date.now() })
        await sync()
        return connectorsView()
      }
      const tokenRef = typeof body.secretRef === 'string' ? body.secretRef.trim() : typeof body.tokenRef === 'string' ? body.tokenRef.trim() : ''
      const rawToken = typeof body.token === 'string' ? body.token.trim() : ''
      if (tokenRef !== '' || matchSecretRefs(rawToken).length > 0) throw new Error(HTTP_SECRET_REF_ERROR)
      if (rawToken !== '') {
        const remote = entry.remote?.url
        if (remote !== undefined && insecure(remote)) throw new Error('Connector addresses must start with https://')
        if (entry.id === 'github' && options?.api !== undefined && insecure(options.api)) throw new Error('GitHub addresses must start with https://')
        if (rt.readOnly() !== undefined) throw new Error(rt.readOnly())
        await rt.loadSecrets()
        let account
        if (entry.id === 'github') account = (await signIn(rawToken, { api: options.api })).login
        else if (entry.whoami !== undefined) account = await readAccount(entry.id, entry, rawToken)
        await updateCredentials(entry.id, async () => {
          await writeSecret(tokenSecretOf(entry.id), rawToken, `${entry.name} connector`)
          // A pasted static token replaces any prior OAuth grant; drop stale
          // refresh credentials so a later 401 cannot overwrite it with an old account.
          if (await keptSecret(refreshSecretOf(entry.id))) {
            await rt.secretEndpoint('secret-delete', { name: refreshSecretOf(entry.id) }).catch(() => {})
          }
          await saveState(entry.id, { account, ...(entry.id === 'github' ? { login: account } : {}), connectedAt: Date.now(), oauth: undefined, tokenExpiresAt: undefined })
        })
        await sync()
        return connectorsView()
      }
      if (entry.id === 'github' && (entry.auth.client?.id ?? '') === '') throw new Error('Paste a token first')
      await beginSignIn(entry.id)
      return connectorsView()
    },
    async 'connector-disconnect'(body) {
      const entry = known(body.id)
      if (entry.id === 'x') {
        await xApi.disconnect()
        return connectorsView()
      }
      await updateCredentials(entry.id, async () => {
        await endPending(entry.id)
        await dropSecrets(entry.id)
        taintedCredentials.delete(entry.id)
        if (state.connectors?.[entry.id] !== undefined) {
          delete state.connectors[entry.id]
          await rt.save()
        }
        gateways.gw?.forget(entry.id)
      })
      await sync()
      return connectorsView()
    },
    async 'connector-retry'(body) {
      const entry = known(body.id)
      if (entry.id === 'x') {
        await xApi.retry()
        return connectorsView()
      }
      statuses.delete(entry.id)
      await rt.loadSecrets()
      await sync(true)
      return connectorsView()
    },
    async 'connector-cancel'(body) {
      const entry = known(body.id)
      if (entry.id === 'x') {
        await xApi.cancel()
        return connectorsView()
      }
      const previous = pendings.get(entry.id)?.previousStatus
      const mount = mounts.get(entry.id)
      const next = !hasCredential(entry.id)
        ? { state: 'off' }
        : previous?.owner === 'refresh'
          ? previous
          : mount !== undefined && mount.fiber === undefined
            ? { state: 'error', error: mount.error ?? 'Could not connect', owner: 'mount' }
            : mount?.connecting === true
              ? { state: 'connecting', owner: 'mount' }
              : undefined
      await endPending(entry.id, next)
      return connectorsView()
    },
    async 'connector-sign-in-code'(body) {
      const entry = known(body.id)
      if (entry.id === 'x') {
        await xApi.completeOAuthCode(body.input ?? body.code)
        return connectorsView()
      }
      const pending = pendings.get(entry.id)
      if (pending === undefined || pending.kind !== 'browser') throw new Error('No sign-in is waiting')
      const input = String(body.input ?? body.code ?? '').trim()
      if (input === '') throw new Error('Paste the address or the code')
      let code = input, stateParam, iss
      if (/^https?:\/\//i.test(input)) {
        const url = new URL(input)
        code = url.searchParams.get('code') ?? ''
        stateParam = url.searchParams.get('state')
        iss = url.searchParams.get('iss') ?? undefined
        if (stateParam !== pending.expectedState) throw new Error('This address is not from this sign-in attempt (state mismatch). Copy the whole address again.')
      }
      if (code === '') throw new Error('The address has no code')
      await completeBrowser(entry.id, { code, state: pending.expectedState, iss })
      return connectorsView()
    },
    async 'connector-client'(body) {
      const entry = known(body.id)
      const clientId = String(body.clientId ?? '').trim()
      if (clientId === '') throw new Error('Enter the client ID')
      if (rt.readOnly() !== undefined) throw new Error(rt.readOnly())
      const secretRefInput = typeof body.secretRef === 'string' ? body.secretRef.trim() : typeof body.clientSecretRef === 'string' ? body.clientSecretRef.trim() : ''
      const rawClientSecret = typeof body.clientSecret === 'string' && body.clientSecret.trim() !== '' ? body.clientSecret.trim() : undefined
      if (secretRefInput !== '' || (rawClientSecret !== undefined && matchSecretRefs(rawClientSecret).length > 0)) throw new Error(HTTP_SECRET_REF_ERROR)
      const pending = pendings.get(entry.id)
      if (pending === undefined || pending.discovery === undefined) {
        throw new Error('Start sign-in before entering a client ID')
      }
      const pendingClient = {
        via: 'manual',
        clientId,
        ...(rawClientSecret !== undefined ? { clientSecret: rawClientSecret } : {}),
        ...oauth.clientTrustScope(pending.discovery),
      }
      await startBrowserFlow(entry.id, entry, { ...pending, pendingClient }, pending)
      return connectorsView()
    },
    async 'connector-set'(body) {
      const entry = known(body.id)
      if (entry.id === 'x') {
        await xApi.set(body)
        return connectorsView()
      }
      const patch = {}
      if (body.readOnly !== undefined) patch.readOnly = body.readOnly === true
      if (Array.isArray(body.offFor)) patch.offFor = [...new Set(body.offFor.filter(id => rt.botOf(id) !== undefined))]
      // Share the per-connector mutation queue with credential commits/rollbacks so
      // a failing WAL write or rollback can never overwrite a concurrent readOnly/offFor update.
      await mutateConnector(entry.id, () => saveState(entry.id, patch))
      rt.reapplyToolMasks?.()
      return connectorsView()
    },
    async 'connector-add'(body) {
      const name = String(body.name ?? '').trim()
      if (name === '') throw new Error('Name the connector')
      const url = typeof body.url === 'string' ? body.url.trim() : undefined
      const command = typeof body.command === 'string' ? body.command.trim() : undefined
      if (url !== undefined && !isAllowedConnectorUrl(url)) throw new Error('Connector addresses must start with https://')
      if (url === undefined && command === undefined) throw new Error('Enter an address or a command')
      // An address can sign in with OAuth instead of a fixed header; commands cannot.
      const oauth = body.oauth === true && url !== undefined
      if (body.oauth === true && url === undefined) throw new Error('OAuth sign-in needs an address')
      if (url !== undefined && body.headers !== undefined && (body.headers === null || typeof body.headers !== 'object' || Array.isArray(body.headers))) {
        throw new Error('Headers must be an object')
      }
      if (url === undefined && body.args !== undefined && !Array.isArray(body.args)) {
        throw new Error('Arguments must be a list')
      }
      if (url === undefined && body.env !== undefined && (body.env === null || typeof body.env !== 'object' || Array.isArray(body.env))) {
        throw new Error('Environment variables must be an object')
      }
      if (rt.readOnly() !== undefined) throw new Error(rt.readOnly())
      if (url !== undefined) {
        rejectSecretRefText(url)
        for (const val of Object.values(body.headers ?? {})) rejectSecretRefText(String(val))
      } else {
        for (const arg of body.args ?? []) rejectSecretRefText(String(arg))
        for (const val of Object.values(body.env ?? {})) rejectSecretRefText(String(val))
      }
      const taken = new Set(Object.keys(state.connectors ?? {}))
      const id = customId(name, taken)
      const custom = url !== undefined
        ? { name, url, headers: body.headers && typeof body.headers === 'object' ? body.headers : {}, ...(oauth ? { oauth: true } : {}) }
        : { name, command, args: Array.isArray(body.args) ? body.args.map(String) : [], env: body.env && typeof body.env === 'object' ? body.env : {} }
      await saveState(id, { custom, connectedAt: Date.now() })
      CONNECTOR_IDS.add(id)
      await sync(true)
      return connectorsView()
    },
    async 'connector-remove'(body) {
      const entry = known(body.id)
      if (entry.custom === undefined) throw new Error('Only added connectors can be removed')
      await endpoints['connector-disconnect']({ id: entry.id })
      return connectorsView()
    },
    async 'connector-import-scan'() {
      return importScan()
    },
    async 'connector-import'(body) {
      const picked = await importPick(body.items)
      const created = []
      // Other apps keep arbitrary addresses in their settings; one that is neither
      // https nor loopback is skipped and reported instead of being connected to.
      const skipped = []
      for (const { name, spec } of picked) {
        const taken = new Set(Object.keys(state.connectors ?? {}))
        const id = customId(name, taken)
        const custom = { name }
        const address = importUrl(spec)
        if (address !== undefined) {
          if (!isAllowedConnectorUrl(address)) {
            skipped.push({ name, reason: 'Connector addresses must start with https://' })
            continue
          }
          custom.url = address
          custom.headers = {}
          for (const [header, raw] of Object.entries(spec.headers ?? {})) {
            const secretName = envSecretOf(id, `HEAD_${header}`)
            await writeSecret(secretName, String(raw), `${name} connector`)
            custom.headers[header] = `$DSH_SECRET_${secretName}`
          }
        } else if (typeof spec.command === 'string') {
          custom.command = spec.command
          custom.args = Array.isArray(spec.args) ? spec.args.map(String) : []
          custom.env = {}
          for (const [envName, raw] of Object.entries(spec.env ?? {})) {
            const secretName = envSecretOf(id, envName)
            await writeSecret(secretName, String(raw), `${name} connector`)
            custom.env[envName] = `$DSH_SECRET_${secretName}`
          }
        } else continue
        await saveState(id, { custom, connectedAt: Date.now() })
        created.push(id)
      }
      await sync(true)
      return { view: connectorsView(), created, skipped }
    },
    async 'connector-request-cancel'(body) {
      const found = (() => {
        for (const [botId, list] of Object.entries(state.connectorRequests ?? {})) {
          const request = list.find(entry => entry.id === String(body.requestId ?? ''))
          if (request !== undefined) return { botId, request }
        }
        return undefined
      })()
      if (found === undefined) throw new Error('This request is gone')
      if (found.request.status !== 'pending') throw new Error('This request was already answered')
      found.request.status = 'canceled'
      found.request.settledAt = Date.now()
      await rt.save()
      await rt.deliver({
        toId: found.botId,
        role: 'connector',
        text: `The user dismissed your request to connect ${entryFor(found.request.connectorId)?.name ?? found.request.connectorId}. Carry on without it, or tell the user what you cannot do without it.`,
        ...(found.request.callId ? { callId: found.request.callId } : {}),
        ...(found.request.rootCallId ? { rootCallId: found.request.rootCallId } : {}),
      }).catch(() => {})
      return true
    },
  }

  const mailApi = installMail(rt, { entries: () => entries().find(e => e.id === 'mail'), offFor, secrets: { writeSecret, value: name => rt.secretValue(name) }, reason })
  const mailHasAccounts = () => mailApi.hasAccounts()
  rt.mailView = mailApi.mailView
  const deleteSecret = async (name) => {
    await rt.loadSecrets()
    if (rt.secretValue(name) !== undefined) await rt.secretEndpoint('secret-delete', { name }).catch(() => {})
  }
  xApi = installX(rt, {
    offFor,
    reason,
    settleRequests,
    secrets: {
      writeSecret,
      deleteSecret,
      value: name => rt.secretValue(name),
      load: () => rt.loadSecrets(),
    },
  })

  const connectorEndpoint = async (endpoint, body) => {
    await rt.loadSecrets()
    if (endpoint.startsWith('mail-')) return mailApi.endpoint(endpoint, body)
    return endpoints[endpoint](body ?? {})
  }

  ctx.effect(() => {
    stopped = false
    void rt.load().then(() => rt.loadSecrets()).then(() => sync())
    return () => {
      stopped = true
      const released = [...pendings.values()].map(pending => {
        if (pending.timer !== undefined) clearTimeout(pending.timer)
        return closeListener(pending.listener)
      })
      pendings.clear()
      const closing = [...mounts.values()].map(mount => Promise.resolve().then(() => mount.fiber?.dispose()).catch(() => {}))
      mounts.clear()
      const gw = gateways.gw
      gateways.gw = null
      return Promise.all([...released, ...closing, gw?.close(), mailApi.dispose(), xApi.dispose()])
    }
  }, 'ds-bot: connectors')

  Object.assign(rt, {
    connectorsView,
    connectorEndpoint,
    publishDsBotIssue,
    connectorOffFor: (botId) => {
      const prefixes = []
      for (const entry of entries()) {
        if (!offFor(entry.id).includes(botId)) continue
        if (entry.id === 'mail') prefixes.push('mail_')
        else if (entry.id === 'x') prefixes.push(...X_TOOL_NAMES)
        else prefixes.push(`mcp__${entry.id}__`)
      }
      return prefixes
    },
    connectorSettleRequests: settleRequests,
    secretsChanged: () => { void sync() },
    connectorsInternals: { mounts, statuses, pendings, gateways, refreshConnector, upstreamOf },
  })
}
