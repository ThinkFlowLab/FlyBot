// DSH updates: a released DS Bot may name the DSH release it was verified
// against (`dsBot.verifiedDsh` in package.json); a release that names none
// offers nothing. The newest released bot wins: offering that version and
// nothing newer keeps the update path away from DSH releases we have not
// checked. A DSH installed from npm swaps with `npm i -g`; a packaged app's
// runtime lives inside its bundle and only its own updater moves it, to the
// newest release it finds, so the client offers it only when that release is
// the verified one.
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { terminateChild } from './local-agents/discover.js'
import {
  CHECK_TTL_MS, cleanVersion, encodeName, fetchJson, installSpecOf,
  newer, registryPlan, repoSlug, sourceOf,
} from './update.js'

const PKG = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
const APP_BOOT = '@deepseek-ai/dsh-app-boot'
const DSH_PACKAGE = '@deepseek-ai/dsh'

// The Windows command interpreter, spelled whatever case the environment uses.
function comspecOf(env) {
  if (env && typeof env === 'object') {
    const key = Object.keys(env).find(
      name => name.toUpperCase() === 'COMSPEC' && typeof env[name] === 'string' && env[name].trim() !== '',
    )
    if (key) return env[key].trim()
  }
  return 'cmd.exe'
}

// The spawn invocation for `npm install -g @deepseek-ai/dsh@<version>`, or null
// when the version is not a plain semver: `target` only ever carries a
// `cleanVersion` output, but anything else must never reach a command line.
// On Windows npm is a `.cmd` batch shim Node cannot start without a shell
// (spawn EINVAL since CVE-2024-27980), so it goes through ComSpec exactly the
// way `local-agents/discover.js` launches batch files: `/d /s /c` with the
// whole line double-quoted and `windowsVerbatimArguments` keeping Node's own
// quoting out of it. The semver-only guard above keeps the line free of shell
// metacharacters, so no further escaping exists to get wrong.
export function npmInstallLaunch(version, { platform = process.platform, env = process.env } = {}) {
  const cleaned = cleanVersion(version)
  if (cleaned === null) return null
  const spec = `${DSH_PACKAGE}@${cleaned}`
  if (platform !== 'win32') {
    return {
      command: 'npm',
      args: ['install', '-g', spec],
      options: { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    }
  }
  const line = ['npm.cmd', 'install', '-g', spec].join(' ')
  return {
    command: comspecOf(env),
    args: ['/d', '/s', '/c', `"${line}"`],
    options: { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true },
  }
}

/** Clip an install failure the way the status report carries it. */
function failureText(error, output = '') {
  return `${error?.message ?? error}${output ? ` — ${output.trim().slice(-400)}` : ''}`.slice(0, 600)
}

/** Tear down an active install child without orphaning npm under Windows cmd.exe. */
export function stopInstallChild(child, options) {
  if (!child) return
  if (Number.isSafeInteger(child.pid) && child.pid > 0) {
    terminateChild(child, options)
    return
  }
  try { child.kill?.() } catch {}
}

export function install(rt) {
  const { ctx, config } = rt
  const enabled = config.updateCheck !== false
  // Logging can fail after the Cordis context disposes (e.g. a killed install closing
  // during plugin teardown); keep warning calls best-effort so status updates never abort.
  const note = (...args) => { try { rt.warn?.(...args) } catch {} }

  const status = {
    current: null, verified: null, kind: 'npm', blockedBy: null,
    checkedAt: 0, phase: 'idle', installed: null, error: null,
  }
  let target = null
  let checking = null
  let running = null

  // A newer `minBot` than the running bot gates the offer: the bot goes first.
  const blocked = () => status.blockedBy !== null && newer(status.blockedBy, PKG.version)

  const view = () => ({
    current: status.current, verified: status.verified, kind: status.kind, blockedBy: status.blockedBy,
    checkedAt: status.checkedAt, phase: status.phase, installed: status.installed, error: status.error,
    // Nothing is offered without a current version to compare against.
    available: status.phase !== 'installed' && target !== null && status.current !== null
      && status.verified !== null && status.verified !== status.current && !blocked(),
  })

  // The version of the DSH that is running us: the app-boot export, or — where
  // that import cannot see it — the nearest @deepseek-ai package.json above the
  // entry script.
  async function currentDsh() {
    try {
      const loader = ctx.get?.('loader')
      const loaded = await loader?.import?.(APP_BOOT)
      const appBoot = loader?.unwrapExports?.(loaded) ?? loaded?.default ?? loaded
      const version = cleanVersion(appBoot?.getDshRuntimeVersion?.())
      if (version) return version
    } catch { /* the export is not visible here: read the install instead */ }
    let dir = dirname(String(process.argv[1] ?? ''))
    for (let depth = 0; depth < 12; depth += 1) {
      try {
        const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
        if (manifest?.name?.startsWith?.('@deepseek-ai/')) {
          const version = cleanVersion(manifest.version)
          if (version) return version
        }
      } catch { /* not a package directory */ }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    return null
  }

  // A bundled package manager means the runtime came with the app and only the
  // app's own updater can move it.
  const installKind = () =>
    typeof ctx.get?.('profileContext')?.packageManager?.command === 'string' ? 'app' : 'npm'

  // The newest released DS Bot's `dsBot` block, through the same channel the bot
  // itself updates from: its registry, or the public repo's latest release.
  async function releasedDeclaration(source) {
    if (source.kind === 'registry') {
      for (const registry of await registryPlan(config, ctx.get?.('pluginManager'))) {
        try {
          const manifest = await fetchJson(`${registry}${encodeName(PKG.name)}/latest`)
          if (manifest?.dsBot?.verifiedDsh) return manifest.dsBot
        } catch { /* unreachable or not published there: ask the next one */ }
      }
      return null
    }
    const repo = repoSlug()
    if (!repo) return null
    try {
      const release = await fetchJson(`https://api.github.com/repos/${repo}/releases/latest`, { 'user-agent': `${PKG.name}/${PKG.version}` })
      const tag = cleanVersion(release?.tag_name)
      if (!tag) return null
      const manifest = await fetchJson(`https://raw.githubusercontent.com/${repo}/${release.tag_name}/ds-bot/package.json`, { 'user-agent': `${PKG.name}/${PKG.version}` })
      return manifest?.dsBot?.verifiedDsh ? manifest.dsBot : null
    } catch { return null }
  }

  async function runCheck() {
    try {
      status.current = await currentDsh()
      status.kind = installKind()
      // The desktop app pins its DSH and updates it as a whole, so it has nothing to offer.
      const inApp = process.env.DS_BOT_APP === '1'
      // The release the running package itself verified stays the floor: a bot
      // older than its own declaration has nothing newer to offer.
      const declared = inApp ? [] : [{ verifiedDsh: PKG.dsBot?.verifiedDsh }]
      const released = inApp ? null : await releasedDeclaration(sourceOf(await installSpecOf(ctx)))
      if (released) declared.push(released)
      const newestDeclared = declared
        .filter(entry => cleanVersion(entry.verifiedDsh))
        .sort((a, b) => (newer(cleanVersion(a.verifiedDsh), cleanVersion(b.verifiedDsh)) ? -1 : 1))[0]
      status.verified = cleanVersion(newestDeclared?.verifiedDsh)
      // A release may gate the DSH update on a newer bot: offer nothing until
      // the bot itself is at least `minBot`.
      status.blockedBy = cleanVersion(newestDeclared?.minBot)
      target = status.current !== null && status.verified !== null && status.verified !== status.current
        ? { version: status.verified }
        : null
      status.error = null
    } catch (error) {
      status.verified = null
      status.blockedBy = null
      target = null
      note('ds-bot: dsh update check failed: %s', error?.message ?? error)
    }
    status.checkedAt = Date.now()
  }

  /** Read current and verified DSH versions; a fresh check ignores the last answer. */
  async function check({ fresh = false } = {}) {
    if (!enabled) return view()
    if (!checking && (fresh || Date.now() - status.checkedAt >= CHECK_TTL_MS)) {
      checking = runCheck().finally(() => { checking = null })
    }
    // A concurrent caller rides the check already in flight and still answers
    // the finished view; returning the bare `checking` promise would resolve
    // `undefined` because runCheck() reports through `status` instead.
    if (checking) await checking
    return view()
  }

  /** Swap an npm-installed DSH for the verified version; the answer comes back through `check`. */
  function start() {
    if (status.phase === 'installing') return view()
    if (target === null || blocked()) throw new Error('No DSH update is available')
    if (status.kind !== 'npm') throw new Error('This DSH updates with its app')
    const chosen = target
    const launch = npmInstallLaunch(chosen.version)
    if (launch === null) {
      // A version that is no plain semver never reaches a command line; the
      // install is refused the same way a failed one is, so it can be retried.
      Object.assign(status, { phase: 'failed', error: `Refusing to install a DSH version that is no plain semver: ${String(chosen.version).slice(0, 120)}` })
      return view()
    }
    Object.assign(status, { phase: 'installing', error: null })
    const runner = rt.dshSpawn ?? ((command, argv, options) => spawn(command, argv, options))
    let child = null
    try {
      child = runner(launch.command, launch.args, launch.options)
    } catch (error) {
      // spawn() throws synchronously for a launch it cannot even start (on
      // Windows a shell-less `.cmd` EINVALs this way); the error belongs in
      // the report — never a silent wedge in 'installing' only a restart undid.
      Object.assign(status, { phase: 'failed', error: failureText(error) })
      note('ds-bot: dsh update to %s failed to start: %s', chosen.version, error?.message ?? error)
      return view()
    }
    if (!child || typeof child.once !== 'function') {
      Object.assign(status, { phase: 'failed', error: 'npm did not start: the child process has no events to wait on' })
      return view()
    }
    running = child
    let output = ''
    child.stdout?.on?.('data', chunk => { output = `${output}${chunk}`.slice(-4000) })
    child.stderr?.on?.('data', chunk => { output = `${output}${chunk}`.slice(-4000) })
    const done = new Promise((resolve, reject) => {
      // The promise settles exactly once, so a `close` after `error` (or the
      // reverse) can never overwrite the first verdict.
      child.once('error', reject)
      child.once('close', code => (code === 0 ? resolve() : reject(new Error(`npm exited ${code}`))))
    })
    void done
      .then(() => Object.assign(status, { phase: 'installed', installed: chosen.version }))
      .catch((error) => {
        Object.assign(status, { phase: 'failed', error: failureText(error, output) })
        note('ds-bot: dsh update to %s failed: %s', chosen.version, error?.message ?? error)
      })
      .finally(() => { if (running === child) running = null })
    return view()
  }

  // Whatever npm is still running when the plugin unloads dies with it.
  ctx.effect(() => () => stopInstallChild(running), 'ds-bot: dsh update install')

  Object.assign(rt, { dshUpdateCheck: check, dshUpdateStart: start, dshUpdateView: view })
}
