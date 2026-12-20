// Updates: compare this package's version with the newest release where it was
// installed from (the npm registry, or a GitHub tag for a versioned git install)
// and, when the user asks, reinstall it through DSH's plugin manager. A new version
// runs from the next DSH start. A linked or local checkout is never offered one.
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { replaceFile } from './files.js'

const PKG = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
export const OFFICIAL_REGISTRY = 'https://registry.npmjs.org/'
export const MIRROR_REGISTRY = 'https://registry.npmmirror.com/'
// Every window that opens asks; within this long the last answer stands.
export const CHECK_TTL_MS = 10 * 60_000
export const FETCH_TIMEOUT_MS = 8000
// The first check waits until the host has settled its own start.
const STARTUP_DELAY_MS = 90_000
// Slow registries can take >10 minutes without printing progress while downloading a
// tarball (#2574); use a 30-minute silence bound for in-place upgrades.
export const IN_PLACE_IDLE_TIMEOUT_MS = 30 * 60_000
// Bounded fresh timeout for repairing node_modules after a failed/aborted upgrade.
export const ROLLBACK_REPAIR_TIMEOUT_MS = 2 * 60_000
const PLUGIN_OPERATIONS = '@deepseek-ai/dsh-plugin-manager/operations'
const ATOMIC_WRITE = '@deepseek-ai/dsh-atomic-write'
const VERSION = /^v?(\d+\.\d+\.\d+(?:-[\w.]+)?)(?:\+[\w.]+)?$/

/** A release version without its `v` and build metadata, or null. */
export const cleanVersion = value => VERSION.exec(String(value ?? '').trim())?.[1] ?? null

/** Normalize an update channel preference (`'stable' | 'alpha'`), or return `null`. */
export function normalizeUpdateChannel(value) {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return normalized === 'stable' || normalized === 'alpha' ? normalized : null
}

/** Derive the default update channel from a package version (`-alpha.` -> `'alpha'`, else `'stable'`). */
export function defaultUpdateChannel(version) {
  const cleaned = cleanVersion(version)
  return cleaned !== null && cleaned.includes('-') ? 'alpha' : 'stable'
}

/** Whether version `a` is newer than `b` (semver order, prereleases before their release). */
export function newer(a, b) {
  const parse = (value) => {
    const [core, pre] = (cleanVersion(value) ?? '0.0.0').split(/-(.*)/s)
    return { nums: core.split('.').map(Number), pre: pre ?? null }
  }
  const x = parse(a)
  const y = parse(b)
  for (let index = 0; index < 3; index++) if (x.nums[index] !== y.nums[index]) return x.nums[index] > y.nums[index]
  if (x.pre === y.pre) return false
  if (x.pre === null) return true
  if (y.pre === null) return false
  return x.pre.localeCompare(y.pre, 'en', { numeric: true }) > 0
}

/**
 * Whether `candidate` is an eligible monotonic update from `current` on `channel`.
 * Follows standard SemVer ordering (`0.4.10-alpha.5 < 0.4.10`): the stable channel
 * never installs prereleases, and both channels reject downgrades/same-version
 * reinstalls while allowing the same-core stable promotion from an Alpha build.
 */
export function isEligiblePluginUpdate(candidate, current, channel) {
  const cleanCand = cleanVersion(candidate)
  const cleanCur = cleanVersion(current)
  if (cleanCand === null || cleanCur === null) return false
  const candPre = cleanCand.split(/-(.*)/s)[1] ?? null
  const resolved = normalizeUpdateChannel(channel) ?? defaultUpdateChannel(current)
  if (resolved === 'stable' && candPre !== null) return false
  return newer(cleanCand, cleanCur)
}

/**
 * How the profile installed this package, from the plugin manager's `source` spec:
 * `registry` (name@range), `git` (with `owner`, `repo`, the version `ref` and the
 * other fragment parts when it pins a GitHub tag), `path` (link:, file: or a folder),
 * `tarball`, or `unknown`.
 */
export function sourceOf(spec) {
  const text = typeof spec === 'string' ? spec.trim() : ''
  if (text === '') return { kind: 'unknown' }
  if (/^(link|file):/i.test(text) || /^([a-z]:[\\/]|[\\/]|~|\.)/i.test(text)) return { kind: 'path' }
  const github = /^(?:github:|git\+https:\/\/github\.com\/|https:\/\/github\.com\/|git@github\.com:)?([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:#(.*))?$/i.exec(text)
  const gitLike = /^(git\+|git:|git@|github:|gitlab:|bitbucket:)/i.test(text) || /\.git(#|$)/i.test(text)
  if (github && (gitLike || !text.startsWith('@'))) {
    const parts = (github[3] ?? '').split('&').filter(Boolean)
    const ref = parts.find(part => !part.includes(':')) ?? ''
    return {
      kind: 'git', owner: github[1], repo: github[2],
      ...(cleanVersion(ref) ? { ref } : {}),
      rest: parts.filter(part => part !== ref),
    }
  }
  if (gitLike) return { kind: 'git' }
  if (/^https?:/i.test(text)) return { kind: 'tarball' }
  return { kind: 'registry' }
}

const normalizeRegistry = url => `${String(url).trim().replace(/\/+$/, '')}/`
export const encodeName = name => (name.startsWith('@') ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name))

export const fetchJson = async (url, headers = {}) => {
  const response = await fetch(url, { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  if (!response.ok) throw new Error(`${url} answered ${response.status}`)
  return response.json()
}

// The registries the plugin manager installs from, in its order: its configured
// first one (else pnpm's own), then the fallbacks, unless that first one is private.
export async function registryPlan(config, manager) {
  if (typeof config.updateRegistry === 'string' && config.updateRegistry !== '') return [normalizeRegistry(config.updateRegistry)]
  const configured = await Promise.resolve(manager?.registries?.()).catch(() => null)
  if (!configured) return [OFFICIAL_REGISTRY, MIRROR_REGISTRY]
  const fallbacks = (configured.fallbackRegistries ?? []).map(normalizeRegistry)
  const own = configured.resolved ? normalizeRegistry(configured.resolved) : null
  const first = configured.registry ? normalizeRegistry(configured.registry) : own ?? OFFICIAL_REGISTRY
  const isPublic = first === OFFICIAL_REGISTRY || fallbacks.includes(first)
  return isPublic ? [...new Set([first, ...fallbacks])] : [first]
}

// The plugin manager's `source` for this package; DSH releases before it reported
// one leave the profile's own dependency entry to say the same.
export async function installSpecOf(ctx) {
  const manager = ctx.get?.('pluginManager')
  const bundles = await Promise.resolve(manager?.listBundles?.()).catch(() => null)
  const own = Array.isArray(bundles) ? bundles.find(bundle => bundle.name === PKG.name) : undefined
  if (typeof own?.source === 'string') return own.source
  const dir = ctx.get?.('profileContext')?.dir
  if (typeof dir !== 'string') return undefined
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).dependencies?.[PKG.name]
  } catch { return undefined }
}

// The public repository the releases live in, for tags and the "what's new" link.
export const repoSlug = () =>
  /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?$/i.exec(String(PKG.repository?.url ?? PKG.repository ?? ''))?.[1] ?? null

const repoUrl = () => {
  const repo = repoSlug()
  return repo ? `https://github.com/${repo}` : null
}
const releasesUrl = () => {
  const repo = repoUrl()
  return repo ? `${repo}/releases` : (PKG.homepage ?? null)
}

export const STARS_TTL_MS = 60 * 60_000

async function loadDshModule(ctx, specifier) {
  const loader = ctx.get?.('loader')
  if (typeof loader?.import === 'function') {
    try {
      const loaded = await loader.import(specifier)
      return loader.unwrapExports?.(loaded) ?? loaded?.default ?? loaded
    } catch { /* fall through to direct import */ }
  }
  try {
    return await import(specifier)
  } catch {
    return null
  }
}

// An existing manifest/lockfile keeps its own permission mode when overwritten: a
// shared POSIX profile often carries 0o644, and silently tightening it to 0o600 on
// every rollback write can break other accounts that share the profile.
function existingMode(filePath) {
  try {
    return existsSync(filePath) ? (statSync(filePath).mode & 0o777) : 0o600
  } catch {
    return 0o600
  }
}

async function writeFileAtomically(filePath, content, atomic) {
  const mode = existingMode(filePath)
  if (typeof atomic?.writeFileAtomic === 'function') {
    await atomic.writeFileAtomic(filePath, content, { mode })
    return
  }
  const temp = `${filePath}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(temp, content, { mode, flag: 'wx' })
    await replaceFile(temp, filePath)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

function readInstalledPackageState(dir, name) {
  const pkgDir = join(dir, 'node_modules', name)
  const manifestPath = join(pkgDir, 'package.json')
  if (!existsSync(manifestPath)) return { exists: false, raw: undefined, version: null, entryExists: false, entryRaw: undefined }
  try {
    const raw = readFileSync(manifestPath, 'utf8')
    const parsed = JSON.parse(raw)
    const version = cleanVersion(parsed?.version)
    const main = typeof parsed?.main === 'string' && parsed.main.trim() !== '' ? parsed.main.trim() : 'index.js'
    const candidate = join(pkgDir, main)
    const entryPath = existsSync(candidate) || /\.[cm]?js$/i.test(main)
      ? candidate
      : existsSync(`${candidate}.js`) ? `${candidate}.js` : candidate
    let entryExists = false
    let entryRaw
    if (existsSync(entryPath)) {
      try {
        entryRaw = readFileSync(entryPath, 'utf8')
        entryExists = true
      } catch {
        entryExists = false
      }
    }
    return { exists: true, raw, version, entryExists, entryRaw }
  } catch {
    return { exists: true, raw: undefined, version: null, entryExists: false, entryRaw: undefined }
  }
}

const NON_REGISTRY_ALIASED_PROTOCOL = /^(workspace|jsr|catalog|portal|patch):/i
const NPM_ALIAS_PACKAGE = /^npm:(@[^/\s@]+\/[^/\s@]+|[^/\s@]+)(?:@[\s\S]*)?$/i

function parseNpmAliasPackage(spec) {
  return typeof spec === 'string' ? NPM_ALIAS_PACKAGE.exec(spec)?.[1] ?? null : null
}

function readProfileDependencySpec(pkgContent, name) {
  if (typeof pkgContent !== 'string') return null
  try {
    const parsed = JSON.parse(pkgContent)
    const spec = parsed?.dependencies?.[name] ?? parsed?.optionalDependencies?.[name]
    return typeof spec === 'string' && spec.trim() !== '' ? spec.trim() : null
  } catch {
    return null
  }
}

function snapshotProfileState(dir) {
  const files = ['package.json', 'pnpm-lock.yaml'].map((name) => {
    const filePath = join(dir, name)
    return { name, filePath, content: existsSync(filePath) ? readFileSync(filePath, 'utf8') : undefined }
  })
  const installed = readInstalledPackageState(dir, PKG.name)
  const manifest = files.find(file => file.name === 'package.json')?.content
  return {
    files,
    hadLockfile: files.some(file => file.name === 'pnpm-lock.yaml' && file.content !== undefined),
    originalSpec: readProfileDependencySpec(manifest, PKG.name),
    installed,
    oldVersion: installed.exists ? installed.version : cleanVersion(PKG.version),
  }
}

async function restoreProfileFiles(files, atomic, note) {
  let ok = true
  for (const { filePath, content } of files) {
    try {
      const current = existsSync(filePath) ? readFileSync(filePath, 'utf8') : undefined
      if (current === content) continue
      if (content === undefined) await rm(filePath, { force: true })
      else await writeFileAtomically(filePath, content, atomic)
    } catch (error) {
      ok = false
      note('ds-bot: rollback failed to restore %s: %s', filePath, error?.message ?? error)
    }
  }
  return ok
}

function inspectInstalledState(after, snapshot) {
  if (!snapshot.installed.exists) {
    return after.exists
      ? { ok: false, reason: `unexpected installed package ${after.version ?? 'unreadable'} remains` }
      : { ok: true, reason: null }
  }
  if (!after.exists) {
    return { ok: false, reason: `installed package is missing (expected ${snapshot.oldVersion})` }
  }
  if (after.version !== snapshot.oldVersion) {
    return { ok: false, reason: `installed version is ${after.version ?? 'unreadable'} (expected ${snapshot.oldVersion})` }
  }
  if (snapshot.installed.raw !== undefined && after.raw !== snapshot.installed.raw) {
    return { ok: false, reason: `installed package.json does not match pre-update snapshot for ${snapshot.oldVersion}` }
  }
  if (!after.entryExists) {
    return { ok: false, reason: `installed entry file is missing for ${after.version ?? 'unreadable'}` }
  }
  if (snapshot.installed.entryExists && after.entryRaw !== snapshot.installed.entryRaw) {
    return { ok: false, reason: `installed entry file content does not match pre-update snapshot for ${after.version}` }
  }
  return { ok: true, reason: null }
}

function rollbackRepairArgs(snapshot, chosen) {
  if (snapshot.hadLockfile) {
    return ['install', '--frozen-lockfile', '--prefer-offline', '--force']
  }
  if (!snapshot.installed.exists) {
    return ['install', '--config.lockfile=false', '--prefer-offline', '--force']
  }
  const spec = snapshot.originalSpec
  if (spec) {
    if (/^npm:/i.test(spec)) {
      const aliasPkg = parseNpmAliasPackage(spec)
      const pinned = Boolean(aliasPkg && snapshot.oldVersion)
      return [
        'add',
        pinned ? `${PKG.name}@npm:${aliasPkg}@${snapshot.oldVersion}` : `${PKG.name}@${spec}`,
        ...(pinned ? ['--save-exact'] : []),
        '--config.lockfile=false',
        '--prefer-offline',
        '--force',
        ...(chosen.registry ? [`--registry=${chosen.registry}`] : []),
      ]
    }
    if (NON_REGISTRY_ALIASED_PROTOCOL.test(spec)) {
      return [
        'add',
        `${PKG.name}@${spec}`,
        '--config.lockfile=false',
        '--prefer-offline',
        '--force',
      ]
    }
    const kind = sourceOf(spec).kind
    if ((kind !== 'registry' && kind !== 'unknown') || /^[a-z][a-z0-9+.-]*:/i.test(spec)) {
      return [
        'add',
        spec,
        '--config.lockfile=false',
        '--prefer-offline',
        '--force',
      ]
    }
  }
  // Without an original lockfile, running `pnpm install` against a range like
  // `^0.4.2` could resolve to the NEW version. Pin the exact old version during
  // repair and then atomically restore the original package.json (and remove
  // any lockfile pnpm created).
  return [
    'add',
    `${PKG.name}@${snapshot.oldVersion}`,
    '--save-exact',
    '--config.lockfile=false',
    '--prefer-offline',
    '--force',
    ...(chosen.registry ? [`--registry=${chosen.registry}`] : []),
  ]
}

export function install(rt) {
  const { ctx, config } = rt
  const enabled = config.updateCheck !== false
  const channel = normalizeUpdateChannel(config.updateChannel) ?? defaultUpdateChannel(PKG.version)
  const manager = () => ctx.get?.('pluginManager')
  const lifetime = new AbortController()

  const status = {
    name: PKG.name, current: PKG.version, latest: null, source: 'unknown', notesUrl: releasesUrl(),
    checkedAt: 0, phase: 'idle', installed: null, error: null,
  }
  // Where the newest version was found, and the spec that installs it.
  let target = null
  let checking = null
  // The in-flight update/rollback promise: stopping DSH aborts the running pnpm, but
  // the rollback repair that follows must finish rather than die with the host.
  let inFlight = null

  // A remove-and-install update under hot reload drops this host with its bundle;
  // a note in the data folder carries the result to the start that follows it.
  const markerPath = typeof rt.home === 'string' ? join(rt.home, 'update.json') : null
  if (markerPath !== null && existsSync(markerPath)) {
    let marker = null
    try {
      marker = JSON.parse(readFileSync(markerPath, 'utf8'))
    } catch (error) {
      rt.warn('ds-bot: could not read the update note: %s', error?.message ?? error)
    }
    if (marker === null) {
      try { unlinkSync(markerPath) } catch { /* gone is what we want */ }
    } else if (marker.to === PKG.version) {
      Object.assign(status, { phase: 'updated', installed: PKG.version })
      try { unlinkSync(markerPath) } catch { /* gone is what we want */ }
    } else if (typeof marker.error === 'string' || marker.from !== PKG.version) {
      rt.warn('ds-bot: the update to %s did not finish: %s', marker.to ?? 'a newer version', typeof marker.error === 'string' ? marker.error.slice(0, 600) : 'the install did not complete')
      try { unlinkSync(markerPath) } catch { /* gone is what we want */ }
    }
    // A clean note on the version that wrote it stays: a reload can still be
    // running the old modules (the hoisted profile layout keeps one path), and
    // the next start that runs the new code reports the update then.
  }

  const view = () => ({
    name: status.name, current: status.current, latest: status.latest, source: status.source, notesUrl: status.notesUrl,
    repoUrl: repoUrl(), enabled, channel,
    checkedAt: status.checkedAt, phase: status.phase, installed: status.installed, error: status.error,
    available: status.phase !== 'installed' && status.phase !== 'updated' && target !== null && status.latest !== null && isEligiblePluginUpdate(status.latest, status.current, channel),
  })

  // Asked only while the About page is open, so a closed page never calls GitHub.
  // A failed answer keeps the last count and is asked again next time.
  let stars = { count: null, at: 0 }
  let starring = null
  async function repoStars() {
    const repo = repoSlug()
    if (repo === null) return null
    if (Date.now() - stars.at < STARS_TTL_MS) return stars.count
    starring ??= fetchJson(`https://api.github.com/repos/${repo}`, { 'user-agent': `${PKG.name}/${PKG.version}` })
      .then((info) => { if (Number.isInteger(info?.stargazers_count)) stars = { count: info.stargazers_count, at: Date.now() } })
      .catch(error => rt.warn('ds-bot: star count failed: %s', error?.message ?? error))
      .finally(() => { starring = null })
    await starring
    return stars.count
  }

  async function newestFromRegistry() {
    const tags = channel === 'alpha' ? ['alpha', 'latest'] : ['latest']
    for (const registry of await registryPlan(config, manager())) {
      let bestEligible = null
      let bestAny = null
      for (const distTag of tags) {
        try {
          const version = cleanVersion((await fetchJson(`${registry}${encodeName(PKG.name)}/${distTag}`)).version)
          if (!version) continue
          const candidate = { version, spec: `${PKG.name}@${version}`, registry }
          if (bestAny === null || newer(version, bestAny.version)) bestAny = candidate
          if (isEligiblePluginUpdate(version, status.current, channel)
            && (bestEligible === null || newer(version, bestEligible.version))) {
            bestEligible = candidate
          }
        } catch { /* tag absent or registry unreachable */ }
      }
      if (bestEligible !== null) return bestEligible
      if (bestAny !== null) return bestAny
    }
    return null
  }

  async function newestFromGitHub(source) {
    if (!source.ref) return null
    if (channel === 'alpha') {
      const releases = await fetchJson(`https://api.github.com/repos/${source.owner}/${source.repo}/releases?per_page=100`, { 'user-agent': `${PKG.name}/${PKG.version}` })
      if (!Array.isArray(releases)) return null
      let best = null
      let sawCurrentOrNewerStable = false
      const acceptRelease = (release) => {
        if (!release || typeof release !== 'object' || release.draft === true) return
        const version = cleanVersion(release.tag_name)
        if (!version) return
        const htmlUrl = release.html_url
        if (htmlUrl !== undefined && htmlUrl !== null
          && (typeof htmlUrl !== 'string' || !/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/releases\//.test(htmlUrl))) {
          return
        }
        if (release.prerelease !== true && !version.includes('-')
          && cleanVersion(status.current) !== null && !newer(status.current, version)) {
          sawCurrentOrNewerStable = true
        }
        if (!isEligiblePluginUpdate(version, status.current, 'alpha')) return
        if (best === null || newer(version, best.version)) {
          const current = typeof htmlUrl === 'string'
            ? /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/releases\//.exec(htmlUrl)
            : null
          const [owner, repo] = current ? [current[1], current[2]] : [source.owner, source.repo]
          const fragment = [release.tag_name, ...source.rest].join('&')
          best = { version, spec: `github:${owner}/${repo}#${fragment}` }
        }
      }
      for (const release of releases) acceptRelease(release)
      if (!sawCurrentOrNewerStable && releases.length >= 100) {
        try {
          acceptRelease(await fetchJson(`https://api.github.com/repos/${source.owner}/${source.repo}/releases/latest`, { 'user-agent': `${PKG.name}/${PKG.version}` }))
        } catch { /* non-fatal fallback */ }
      }
      return best
    }
    const release = await fetchJson(`https://api.github.com/repos/${source.owner}/${source.repo}/releases/latest`, { 'user-agent': `${PKG.name}/${PKG.version}` })
    const version = cleanVersion(release?.tag_name)
    if (!version) return null
    // The API answers through redirects, so the release's html_url names the
    // repository's current address; the install moves to it.
    const current = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/releases\//.exec(release.html_url ?? '')
    const [owner, repo] = current ? [current[1], current[2]] : [source.owner, source.repo]
    const fragment = [release.tag_name, ...source.rest].join('&')
    return { version, spec: `github:${owner}/${repo}#${fragment}` }
  }

  async function runCheck() {
    // The desktop app updates as a whole, with this package inside it.
    const source = process.env.DS_BOT_APP === '1' ? { kind: 'app' } : sourceOf(await installSpecOf(ctx))
    status.source = source.kind
    let found = null
    try {
      if (source.kind === 'registry') found = await newestFromRegistry()
      else if (source.kind === 'git') found = await newestFromGitHub(source)
    } catch (error) {
      rt.warn('ds-bot: update check failed: %s', error?.message ?? error)
    }
    status.checkedAt = Date.now()
    // Nothing found now (a linked checkout, a moved tag, an unreachable registry)
    // retires the version a check before it found; offering it would install over
    // a source that never updates.
    if (found === null) {
      status.latest = null
      target = null
      return
    }
    status.latest = found.version
    target = isEligiblePluginUpdate(found.version, status.current, channel) ? found : null
    // The note that reported the last update is a one-time message; a newer
    // release found later in the same run still offers itself.
    if (target !== null && status.phase === 'updated') status.phase = 'idle'
  }

  /** Ask where the package came from for its newest version; a fresh check ignores the last answer. */
  async function check({ fresh = false } = {}) {
    if (!enabled) return view()
    if (checking) return checking
    if (!fresh && Date.now() - status.checkedAt < CHECK_TTL_MS) return view()
    checking = runCheck().finally(() => { checking = null })
    await checking
    return view()
  }

  /** Start reinstalling the newest version; the answer comes back through `check`. */
  function start() {
    if (status.phase === 'installing') return view()
    if (target === null) throw new Error('No DS Bot update is available')
    const service = manager()
    if (typeof service?.installBundle !== 'function') throw new Error('The DSH plugin manager is not available in this profile')
    const chosen = target
    Object.assign(status, { phase: 'installing', error: null })
    const options = chosen.registry ? { registry: chosen.registry } : {}
    const note = (template, ...args) => { try { rt.warn(template, ...args) } catch { /* our context is disposed */ } }
    const mark = async (error) => {
      if (markerPath === null) return
      try {
        await writeFileAtomically(markerPath, JSON.stringify({
          from: PKG.version, to: chosen.version, spec: chosen.spec, startedAt: new Date().toISOString(),
          ...(error === undefined ? {} : { error: String(error).slice(0, 600) }),
        }), null)
      } catch { /* a note that cannot be written just is not there */ }
    }

    // Under HMR, DSH's `pluginManager.installBundle` refuses already-installed packages
    // with `already-installed`, and removing `ds-bot` before reinstalling leaves an
    // uninstalled gap where a restart, cancellation, or slow-network timeout wipes DS Bot
    // from the profile (#2574). Upgrade in place through DSH's profile package operation
    // under the same profile lock so the running version stays installed until the new
    // package is validated and linked; the new version loads on the next DSH start.
    const upgradeInPlace = async () => {
      const profile = ctx.get?.('profileContext')
      const hasCustomRunner = typeof rt.runPluginCommand === 'function'
      if (typeof profile?.dir !== 'string' || profile.dir === '' || (!hasCustomRunner && (typeof profile.installAnchor !== 'string' || profile.installAnchor === ''))) {
        return {
          application: 'failed',
          error: {
            code: 'in-place-unavailable',
            diagnostic: `In-place update is unavailable in this profile; update ${PKG.name} from DSH Plugins or run "pnpm add ${chosen.spec}" in the profile directory.`,
          },
        }
      }
      const operations = hasCustomRunner ? null : await loadDshModule(ctx, PLUGIN_OPERATIONS)
      const atomic = hasCustomRunner ? null : await loadDshModule(ctx, ATOMIC_WRITE)
      if (!hasCustomRunner && (typeof atomic?.withFileLock !== 'function' || typeof operations?.runProfilePnpm !== 'function')) {
        return {
          application: 'failed',
          error: {
            code: 'in-place-unavailable',
            diagnostic: `In-place update is unavailable in this profile because DSH transactional profile locking is unavailable; update ${PKG.name} from DSH Plugins or run "pnpm add ${chosen.spec}" in the profile directory.`,
          },
        }
      }
      const context = {
        profile: profile.name ?? 'default',
        dir: profile.dir,
        installAnchor: profile.installAnchor ?? '',
        cwd: profile.cwd ?? profile.dir,
        ...(profile.home ? { home: profile.home } : {}),
      }
      const args = [
        'add',
        chosen.spec,
        ...(chosen.registry ? ['--save-exact', `--registry=${chosen.registry}`] : []),
      ]
      // The profile's configured package manager wins; without one the plugin
      // manager's own configured pnpm command beats a bare 'pnpm', which a host that
      // relies on the configured path does not have on PATH.
      const managerPnpm = typeof manager()?.pnpmCommand === 'string' && manager().pnpmCommand.trim() !== '' ? manager().pnpmCommand.trim() : undefined
      const baseOptions = {
        execution: 'service',
        ...(profile.packageManager ?? { command: managerPnpm ?? 'pnpm' }),
        outputBytes: 16_384,
      }
      const runOptions = {
        ...baseOptions,
        signal: lifetime.signal,
        activateNewBundles: true,
        idleTimeoutMs: IN_PLACE_IDLE_TIMEOUT_MS,
        expected: { name: PKG.name, version: chosen.version },
      }
      const rollbackProfile = async (snapshot, invoke) => {
        // Never bind rollback to `lifetime.signal` (which may already be aborted on host
        // shutdown/restart): atomically restore package.json + pnpm-lock.yaml first, then
        // remove any corrupted/mismatched installed package and repair node_modules under
        // a fresh bounded timeout so pnpm genuinely re-materializes it.
        const restored = await restoreProfileFiles(snapshot.files, atomic, note)
        if (!restored) return 'failed to restore profile manifest/lockfile'
        const beforeRepair = inspectInstalledState(readInstalledPackageState(profile.dir, PKG.name), snapshot)
        if (beforeRepair.ok) return null
        const pkgDir = join(profile.dir, 'node_modules', PKG.name)
        if (existsSync(pkgDir)) {
          try {
            // Windows file handles from an antivirus or the just-killed pnpm child
            // release with a delay; plain rm fails the first time they are still held.
            await rm(pkgDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
          } catch (error) {
            note('ds-bot: rollback could not remove corrupted node_modules/%s before repair: %s', PKG.name, error?.message ?? error)
          }
        }
        const repairOptions = {
          ...baseOptions,
          signal: AbortSignal.timeout(ROLLBACK_REPAIR_TIMEOUT_MS),
          activateNewBundles: false,
          idleTimeoutMs: ROLLBACK_REPAIR_TIMEOUT_MS,
        }
        try {
          const repairArgs = rollbackRepairArgs(snapshot, chosen)
          let repaired
          let restoredAfterRepair = true
          if (!snapshot.hadLockfile && snapshot.installed.exists) {
            try {
              repaired = await invoke(repairArgs, repairOptions)
            } finally {
              restoredAfterRepair = await restoreProfileFiles(snapshot.files, atomic, note)
            }
          } else {
            repaired = await invoke(repairArgs, repairOptions)
          }
          const verified = inspectInstalledState(readInstalledPackageState(profile.dir, PKG.name), snapshot)
          if (repaired?.exitCode !== 0 || repaired?.timedOut === true || !restoredAfterRepair || !verified.ok) {
            const detail = repaired?.timedOut === true
              ? 'repair timed out'
              : repaired?.exitCode !== 0
                ? `pnpm exited ${repaired?.exitCode ?? 'unknown'}`
                : !restoredAfterRepair
                  ? 'failed to restore profile manifest after repair'
                  : verified.reason
            note('ds-bot: rollback restored manifest/lockfile but failed to repair node_modules/%s to %s: %s', PKG.name, snapshot.oldVersion, detail)
            return detail
          }
          return null
        } catch (error) {
          const detail = error?.message ?? String(error)
          note('ds-bot: rollback restored manifest/lockfile but node_modules/%s repair threw: %s', PKG.name, detail)
          return detail
        }
      }
      const runWithRollback = async (invoke) => {
        const snapshot = snapshotProfileState(profile.dir)
        if (!snapshot.oldVersion) {
          return {
            unavailable: `In-place update is unavailable because the installed ${PKG.name} version could not be determined.`,
          }
        }
        let run
        try {
          run = await invoke(args, runOptions)
        } catch (error) {
          await rollbackProfile(snapshot, invoke)
          throw error
        }
        if (lifetime.signal.aborted || run?.exitCode !== 0 || run?.timedOut === true) {
          const rollbackError = await rollbackProfile(snapshot, invoke)
          if (rollbackError) return { ...run, rollbackError }
        }
        return run
      }
      // DSH 0.2.2-rc.5 exposes no HMR-serialized in-place upgrade API: `installBundle`
      // refuses already-installed packages under HMR, `updateBundle` still removes the
      // bundle before reinstalling (reintroducing the #2574 uninstall gap on crash or
      // restart), and `hmr.runExclusive` cannot safely wrap a multi-minute network pnpm
      // run or shutdown rollback because HMR disposal awaits queued exclusive tasks and
      // rejects new ones once closing. Holding DSH's profile `package.json` file lock
      // via `withFileLock` + `runProfilePnpm` serializes the entire snapshot + upgrade +
      // rollback/repair transaction against all `pluginManager` and CLI package mutations.
      const run = hasCustomRunner
        ? await runWithRollback((cmdArgs, cmdOptions) => rt.runPluginCommand(context, cmdArgs, cmdOptions))
        : await atomic.withFileLock(
          join(profile.dir, 'package.json'),
          () => runWithRollback((cmdArgs, cmdOptions) => operations.runProfilePnpm(context, cmdArgs, cmdOptions)),
          { waitMs: 120_000 },
        )
      if (run?.unavailable) {
        return {
          application: 'failed',
          error: { code: 'in-place-unavailable', diagnostic: run.unavailable },
        }
      }
      if (lifetime.signal.aborted) {
        const diagnostic = run?.rollbackError
          ? `update cancelled (rollback repair failed: ${run.rollbackError})`
          : 'update cancelled'
        return { application: 'cancelled', error: { code: 'cancelled', diagnostic } }
      }
      if (run?.exitCode !== 0 || run?.timedOut === true) {
        const tail = typeof run?.output === 'string' ? run.output.trim().slice(-400) : ''
        const baseDiagnostic = run?.incompatible?.length
          ? `incompatible-version: ${run.incompatible.map(item => `${item.name}@${item.version}`).join(', ')}`
          : run?.unmet
            ? (tail ? `${run.unmet}: ${tail}` : run.unmet)
            : run?.timedOut
              ? (tail || 'pnpm timed out')
              : (tail || `pnpm exited ${run?.exitCode ?? 'unknown'}`)
        const diagnostic = run?.rollbackError
          ? `${baseDiagnostic} (rollback repair failed: ${run.rollbackError})`
          : baseDiagnostic
        return {
          application: 'failed',
          error: {
            code: run?.incompatible?.length ? 'incompatible-version' : (run?.unmet ?? 'operation-error'),
            diagnostic,
          },
        }
      }
      // Record the completed in-place update so the next DSH start reports `updated` once.
      await mark()
      return { application: 'restart-required', version: chosen.version }
    }

    Promise.resolve(service.installBundle(chosen.spec, options))
      .then(async (result) => {
        if (result?.error?.code !== 'already-installed') return result
        if (lifetime.signal.aborted) {
          return { application: 'cancelled', error: { code: 'cancelled', diagnostic: 'update cancelled' } }
        }
        // Track and drain ONLY the DS Bot-owned in-place transaction (never the initial
        // `service.installBundle` call, which may itself await fiber disposal during DSH
        // HMR reconciliation and would otherwise deadlock shutdown until timeout).
        const run = upgradeInPlace()
        inFlight = run
        try {
          return await run
        } finally {
          if (inFlight === run) inFlight = null
        }
      })
      .then((result) => {
        if (result?.error || !['applied', 'restart-required'].includes(result?.application)) {
          throw new Error(result?.error?.diagnostic ?? result?.error?.code ?? `install ${result?.application ?? 'failed'}`)
        }
        Object.assign(status, { phase: 'installed', installed: cleanVersion(result.version) ?? chosen.version })
      })
      .catch((error) => {
        note('ds-bot: update to %s failed: %s', chosen.spec, error?.message ?? error)
        Object.assign(status, { phase: 'failed', error: String(error?.message ?? error).slice(0, 600) })
      })
    return view()
  }

  ctx.effect(() => {
    const timer = enabled ? setTimeout(() => { void check() }, STARTUP_DELAY_MS) : null
    // A pending first check never keeps the process alive.
    timer?.unref?.()
    return async () => {
      if (timer !== null) clearTimeout(timer)
      lifetime.abort()
      // Disposal of the host must not kill a rollback mid-repair: the launcher that
      // exits after disposal would leave node_modules without the plugin. Wait for
      // the update chain to settle, bounded so a hung repair cannot hang shutdown.
      const pending = inFlight
      if (pending !== null) {
        let timeout
        try {
          await Promise.race([
            pending.catch(() => {}),
            new Promise((resolve) => {
              timeout = setTimeout(resolve, ROLLBACK_REPAIR_TIMEOUT_MS + 10_000)
              timeout.unref?.()
            }),
          ])
        } catch { /* draining never blocks disposal with an error */ } finally {
          if (timeout !== undefined) clearTimeout(timeout)
        }
      }
    }
  }, 'ds-bot: update check')

  Object.assign(rt, { updateCheck: check, updateStart: start, updateView: view, repoStars })
}
