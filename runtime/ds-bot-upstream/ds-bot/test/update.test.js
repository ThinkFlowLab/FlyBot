import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { cleanVersion, defaultUpdateChannel, IN_PLACE_IDLE_TIMEOUT_MS, install, isEligiblePluginUpdate, newer, ROLLBACK_REPAIR_TIMEOUT_MS, sourceOf } from '../src/host/update.js'

const PKG = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const flush = async () => { for (let index = 0; index < 14; index += 1) await Promise.resolve() }
// Longer chains than `flush` covers: wait until the update leaves 'installing', yielding
// to I/O callbacks so async atomic rollback writes and repairs always settle.
const settle = async (rt, tries = 200) => {
  for (let index = 0; index < tries && (await rt.updateCheck()).phase === 'installing'; index += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}
const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

test('startup update checks wait 90 seconds, but manual checks run immediately', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let listed = 0
  let stop
  const rt = {
    ctx: {
      get: name => name === 'pluginManager' ? { listBundles: async () => { listed++; return [] } } : undefined,
      effect: execute => { stop = execute() },
    },
    config: {},
    warn: () => {},
  }
  install(rt)
  t.mock.timers.tick(89_999)
  assert.equal(listed, 0)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(listed, 1)

  install(rt)
  await rt.updateCheck({ fresh: true })
  assert.equal(listed, 2)
  stop()
  t.mock.timers.tick(90_000)
  assert.equal(listed, 2)
})

// The update module alone, on a stub plugin manager and a scripted fetch.
function start({ source, registries, answers = {}, result = { application: 'restart-required' }, remove = { application: 'applied' }, enable = { application: 'applied', changed: true }, config = {}, profileDir, profile, loader, runPluginCommand, home, pnpmCommand }) {
  const fetched = []
  const installs = []
  const removes = []
  const enables = []
  const warnings = []
  let dispose
  globalThis.fetch = async (url) => {
    fetched.push(url)
    const answer = answers[url]
    if (answer === undefined) return { ok: false, status: 404, json: async () => ({}) }
    if (answer instanceof Error) throw answer
    return { ok: true, status: 200, json: async () => answer }
  }
  const pluginManager = {
    ...(typeof pnpmCommand === 'string' ? { pnpmCommand } : {}),
    listBundles: async () => [{ name: 'other', source: 'other@^1.0.0' }, ...(source === undefined ? [] : [{ name: PKG.name, source }])],
    registries: async () => registries ?? { registry: null, fallbackRegistries: ['https://registry.npmmirror.com/'], resolved: 'https://registry.npmjs.org/' },
    installBundle: async (spec, options) => { installs.push([spec, options]); return typeof result === 'function' ? result(installs.length) : result },
    removeBundle: async (name) => { removes.push(name); return typeof remove === 'function' ? remove() : remove },
    setBundleEnabled: async (name, on) => { enables.push([name, on]); return typeof enable === 'function' ? enable() : enable },
  }
  const profileContext = profile ?? (profileDir ? { dir: profileDir } : undefined)
  // Pin default channel to 'stable' unless a test explicitly configures or omits it via
  // `Object.hasOwn(config, 'updateChannel')`, so stable-channel tests stay deterministic
  // when Alpha CI stamps package.json with a `-alpha.N` prerelease version.
  const effectiveConfig = Object.hasOwn(config, 'updateChannel')
    ? config
    : { updateChannel: 'stable', ...config }
  const rt = {
    ctx: {
      get: name => (name === 'pluginManager' ? pluginManager : name === 'profileContext' ? profileContext : name === 'loader' ? loader : undefined),
      effect: execute => { dispose = execute() },
    },
    config: effectiveConfig,
    home,
    ...(runPluginCommand ? { runPluginCommand } : {}),
    warn: (...args) => warnings.push(args),
  }
  install(rt)
  return { rt, fetched, installs, removes, enables, warnings, dispose: () => dispose?.() }
}

test('versions compare in semver order and lose their v and build metadata', () => {
  assert.equal(cleanVersion('v1.2.3+build.5'), '1.2.3')
  assert.equal(cleanVersion('latest'), null)
  assert.equal(newer('0.2.0', '0.1.9'), true)
  assert.equal(newer('0.10.0', '0.9.0'), true)
  assert.equal(newer('1.0.0', '1.0.0'), false)
  assert.equal(newer('1.0.0', '1.0.0-beta.2'), true)
  assert.equal(newer('1.0.0-beta.10', '1.0.0-beta.2'), true)
  assert.equal(newer('0.1.0', '0.2.0'), false)
})

test('the install source decides where a newer version is looked for', () => {
  assert.deepEqual(sourceOf('ds-bot@^0.1.0'), { kind: 'registry' })
  assert.deepEqual(sourceOf('@scope/ds-bot@latest'), { kind: 'registry' })
  // A profile's own dependency entry says the same without the package name.
  assert.deepEqual(sourceOf('^0.1.0'), { kind: 'registry' })
  assert.deepEqual(sourceOf('npm:ds-bot@^0.1.0'), { kind: 'registry' })
  assert.deepEqual(sourceOf('link:E:/项目库/My Bots/ds-bot'), { kind: 'path' })
  assert.deepEqual(sourceOf('/home/user/ds-bot'), { kind: 'path' })
  assert.deepEqual(sourceOf('github:Fei2411/DS-Bot#v0.1.0&path:/ds-bot'),
    { kind: 'git', owner: 'Fei2411', repo: 'DS-Bot', ref: 'v0.1.0', rest: ['path:/ds-bot'] })
  assert.deepEqual(sourceOf('git+https://github.com/Fei2411/DS-Bot.git#main'),
    { kind: 'git', owner: 'Fei2411', repo: 'DS-Bot', rest: [] })
  assert.deepEqual(sourceOf('https://example.com/ds-bot-0.1.0.tgz'), { kind: 'tarball' })
  assert.deepEqual(sourceOf(undefined), { kind: 'unknown' })
})

test('a registry install finds the newest version on the next registry and installs it from there', async () => {
  const { rt, fetched, installs } = start({
    source: `${PKG.name}@^${PKG.version}`,
    answers: {
      [`https://registry.npmjs.org/${PKG.name}/latest`]: new Error('offline'),
      [`https://registry.npmmirror.com/${PKG.name}/latest`]: { version: '9.0.0' },
    },
    result: { application: 'restart-required', version: '9.0.0' },
  })
  const view = await rt.updateCheck()
  assert.deepEqual(fetched, [`https://registry.npmjs.org/${PKG.name}/latest`, `https://registry.npmmirror.com/${PKG.name}/latest`])
  assert.equal(view.available, true)
  assert.equal(view.latest, '9.0.0')
  assert.equal(view.current, PKG.version)
  assert.equal(view.source, 'registry')
  assert.equal(view.notesUrl, 'https://github.com/Fei-Craft/DS-Bot/releases')
  assert.equal(rt.updateStart().phase, 'installing')
  await flush()
  assert.deepEqual(installs, [[`${PKG.name}@9.0.0`, { registry: 'https://registry.npmmirror.com/' }]])
  const done = await rt.updateCheck()
  assert.equal(done.phase, 'installed')
  assert.equal(done.installed, '9.0.0')
  assert.equal(done.available, false)
})

test('a private registry of pnpm\'s own is asked alone, and an answer stands for a while', async () => {
  const { rt, fetched } = start({
    source: `${PKG.name}@^${PKG.version}`,
    registries: { registry: null, fallbackRegistries: ['https://registry.npmmirror.com/'], resolved: 'https://npm.corp.example/' },
    answers: { [`https://npm.corp.example/${PKG.name}/latest`]: { version: PKG.version } },
  })
  const view = await rt.updateCheck()
  assert.equal(view.available, false)
  assert.deepEqual(fetched, [`https://npm.corp.example/${PKG.name}/latest`])
  await rt.updateCheck()
  assert.equal(fetched.length, 1)
  await rt.updateCheck({ fresh: true })
  assert.equal(fetched.length, 2)
})

test('a versioned GitHub install follows the latest release tag and keeps its path', async () => {
  const { rt, installs } = start({
    source: 'github:Fei2411/DS-Bot#v0.1.0&path:/ds-bot',
    answers: { 'https://api.github.com/repos/Fei2411/DS-Bot/releases/latest': { tag_name: 'v9.1.0' } },
  })
  const view = await rt.updateCheck()
  assert.equal(view.available, true)
  assert.equal(view.latest, '9.1.0')
  rt.updateStart()
  await flush()
  assert.deepEqual(installs, [['github:Fei2411/DS-Bot#v9.1.0&path:/ds-bot', {}]])
})

test('a versioned GitHub install follows the release to the repository\'s current address', async () => {
  const { rt, installs } = start({
    source: 'github:old-owner/retired-dsbot#v0.1.0&path:/ds-bot',
    answers: {
      'https://api.github.com/repos/old-owner/retired-dsbot/releases/latest': {
        tag_name: 'v9.1.0',
        html_url: 'https://github.com/Fei2411/DS-Bot/releases/tag/v9.1.0',
      },
    },
  })
  const view = await rt.updateCheck()
  assert.equal(view.available, true)
  assert.equal(view.latest, '9.1.0')
  rt.updateStart()
  await flush()
  assert.deepEqual(installs, [['github:Fei2411/DS-Bot#v9.1.0&path:/ds-bot', {}]])
})

test('a linked checkout, an unversioned git install, or a disabled check never asks the network', async () => {
  for (const source of [`link:/work/${PKG.name}`, 'github:Fei2411/DS-Bot#main', undefined]) {
    const { rt, fetched } = start({ source })
    const view = await rt.updateCheck()
    assert.equal(view.available, false)
    assert.deepEqual(fetched, [])
    assert.throws(() => rt.updateStart(), /No DS Bot update/)
  }
  const { rt, fetched } = start({ source: `${PKG.name}@^${PKG.version}`, config: { updateCheck: false } })
  assert.equal((await rt.updateCheck({ fresh: true })).available, false)
  assert.deepEqual(fetched, [])
})

test('in the desktop app, which updates as a whole, it never asks the network and offers nothing', async (t) => {
  process.env.DS_BOT_APP = '1'
  t.after(() => { delete process.env.DS_BOT_APP })
  const { rt, fetched } = start({ source: `${PKG.name}@^${PKG.version}`, answers: { [`https://registry.npmjs.org/${PKG.name}/latest`]: { version: '9.0.0' } } })
  const view = await rt.updateCheck({ fresh: true })
  assert.equal(view.source, 'app')
  assert.equal(view.available, false)
  assert.deepEqual(fetched, [])
  assert.throws(() => rt.updateStart(), /No DS Bot update/)
})

test('the star count comes from the repository, is kept for an hour, and survives a failed answer', async () => {
  const repo = 'https://api.github.com/repos/Fei-Craft/DS-Bot'
  const answers = { [repo]: new Error('offline') }
  const { rt, fetched } = start({ source: `${PKG.name}@^${PKG.version}`, answers })
  assert.equal(rt.updateView().repoUrl, 'https://github.com/Fei-Craft/DS-Bot')
  assert.equal(await rt.repoStars(), null)
  answers[repo] = { stargazers_count: 42 }
  assert.equal(await rt.repoStars(), 42)
  answers[repo] = new Error('offline')
  assert.equal(await rt.repoStars(), 42)
  assert.deepEqual(fetched, [repo, repo])
})

test('without a source from the plugin manager, the profile\'s own dependency entry decides', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-update-'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { [PKG.name]: `^${PKG.version}` } }))
  const { rt } = start({
    profileDir: dir,
    answers: { [`https://registry.npmjs.org/${PKG.name}/latest`]: { version: '9.0.0' } },
  })
  const view = await rt.updateCheck()
  assert.equal(view.source, 'registry')
  assert.equal(view.available, true)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { [PKG.name]: 'link:/work/ds-bot' } }))
  assert.equal((await rt.updateCheck({ fresh: true })).source, 'path')
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

test('a check that finds nothing clears the version a check before it found', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-update-'))
  const setSource = source => writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { [PKG.name]: source } }))
  setSource(`^${PKG.version}`)
  const latest = `https://registry.npmjs.org/${PKG.name}/latest`
  const answers = { [latest]: { version: '9.0.0' } }
  const { rt } = start({ profileDir: dir, answers })
  const offered = await rt.updateCheck()
  assert.equal(offered.available, true)
  assert.equal(offered.latest, '9.0.0')
  // The profile now links a local checkout: the old registry offer must go.
  setSource('link:/work/ds-bot')
  const linked = await rt.updateCheck({ fresh: true })
  assert.equal(linked.available, false)
  assert.equal(linked.latest, null)
  assert.throws(() => rt.updateStart(), /No DS Bot update/)
  // Back on the registry with no copy answering: the offer stays cleared.
  delete answers[latest]
  setSource(`^${PKG.version}`)
  const gone = await rt.updateCheck({ fresh: true })
  assert.equal(gone.available, false)
  assert.equal(gone.latest, null)
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

test('a failed install reports why and can be tried again', async () => {
  let attempt = 0
  const { rt, installs } = start({
    source: `${PKG.name}@^${PKG.version}`,
    config: { updateRegistry: 'https://registry.example' },
    answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
    result: () => (++attempt === 1
      ? { application: 'failed', error: { code: 'incompatible-version', diagnostic: 'needs a newer DSH' } }
      : { application: 'restart-required', version: '9.0.0' }),
  })
  await rt.updateCheck()
  rt.updateStart()
  await flush()
  const failed = await rt.updateCheck()
  assert.equal(failed.phase, 'failed')
  assert.equal(failed.error, 'needs a newer DSH')
  assert.equal(failed.available, true)
  rt.updateStart()
  await flush()
  assert.equal((await rt.updateCheck()).phase, 'installed')
  assert.equal(installs.length, 2)
  assert.deepEqual(installs[0][1], { registry: 'https://registry.example/' })
})

// Under HMR the manager refuses a spec the profile already depends on with
// 'already-installed'; the update upgrades in place through DSH's profile package
// operation without ever calling removeBundle, and leaves a clean note at
// <home>/update.json for the next DSH start (#2574).
const NOTE = `${PKG.name}@9.0.0`
const newHome = () => mkdtempSync(join(tmpdir(), 'ds-bot-update-home-'))
const newProfile = () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-update-profile-'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-profile',
    dependencies: { [PKG.name]: `^${PKG.version}` },
    dsh: { profile: { bundles: [PKG.name] } },
  }, null, 2))
  writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  return dir
}
const noteIn = home => JSON.parse(readFileSync(join(home, 'update.json'), 'utf8'))

test('a plain refusal or success needs no removal and writes no note', async () => {
  const home = newHome()
  const { rt, installs, removes } = start({
    source: `${PKG.name}@^${PKG.version}`,
    config: { updateRegistry: 'https://registry.example' },
    answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
    result: { application: 'restart-required', version: '9.0.0' },
    home,
  })
  await rt.updateCheck()
  rt.updateStart()
  await flush()
  assert.equal((await rt.updateCheck()).phase, 'installed')
  assert.equal(installs.length, 1)
  assert.deepEqual(removes, [])
  assert.equal(existsSync(join(home, 'update.json')), false)
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('an already-installed refusal upgrades in place without removing the bundle and leaves a note', async () => {
  const home = newHome()
  const profileDir = newProfile()
  const runs = []
  const { rt, installs, removes } = start({
    source: `${PKG.name}@^${PKG.version}`,
    config: { updateRegistry: 'https://registry.example' },
    answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
    result: { error: { code: 'already-installed' } },
    profile: {
      name: 'desktop',
      dir: profileDir,
      installAnchor: join(profileDir, 'anchor.json'),
      cwd: profileDir,
      packageManager: { command: '/bundled/pnpm', args: ['--bundled'], env: { FOO: 'bar' } },
    },
    runPluginCommand: async (context, args, options) => {
      runs.push({ context, args, options })
      return { exitCode: 0, output: '', truncated: false, logPath: '' }
    },
    home,
  })
  await rt.updateCheck()
  rt.updateStart()
  await settle(rt)
  assert.deepEqual(installs, [[NOTE, { registry: 'https://registry.example/' }]])
  assert.deepEqual(removes, [])
  assert.equal(runs.length, 1)
  assert.deepEqual(runs[0].args, ['add', NOTE, '--save-exact', '--registry=https://registry.example/'])
  assert.equal(runs[0].context.profile, 'desktop')
  assert.equal(runs[0].context.dir, profileDir)
  assert.equal(runs[0].options.command, '/bundled/pnpm')
  assert.deepEqual(runs[0].options.args, ['--bundled'])
  assert.deepEqual(runs[0].options.expected, { name: PKG.name, version: '9.0.0' })
  assert.equal(runs[0].options.idleTimeoutMs, IN_PLACE_IDLE_TIMEOUT_MS)
  assert.ok(runs[0].options.idleTimeoutMs > 600_000)
  const note = noteIn(home)
  assert.equal(note.from, PKG.version)
  assert.equal(note.to, '9.0.0')
  assert.equal(note.spec, NOTE)
  assert.equal(typeof note.startedAt, 'string')
  assert.equal(note.error, undefined)
  const view = await rt.updateCheck()
  assert.equal(view.phase, 'installed')
  assert.equal(view.installed, '9.0.0')
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 })
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('a failed or timed-out in-place upgrade rolls back profile files and leaves the old version intact', async () => {
  const home = newHome()
  const profileDir = newProfile()
  const manifestPath = join(profileDir, 'package.json')
  const lockPath = join(profileDir, 'pnpm-lock.yaml')
  const beforeManifest = readFileSync(manifestPath, 'utf8')
  const beforeLock = readFileSync(lockPath, 'utf8')
  const { rt, removes } = start({
    source: `${PKG.name}@^${PKG.version}`,
    config: { updateRegistry: 'https://registry.example' },
    answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
    result: { error: { code: 'already-installed' } },
    profileDir,
    runPluginCommand: async () => {
      // Simulate partial manifest/lockfile writes before pnpm fails.
      writeFileSync(manifestPath, JSON.stringify({ name: 'dsh-profile', dependencies: { [PKG.name]: '9.0.0' }, dsh: { profile: { bundles: [] } } }))
      writeFileSync(lockPath, 'corrupted-lockfile\n')
      return { exitCode: 1, timedOut: true, output: 'dsh: pnpm printed nothing and was terminated', truncated: false, logPath: '' }
    },
    home,
  })
  await rt.updateCheck()
  rt.updateStart()
  await settle(rt)
  assert.deepEqual(removes, [])
  assert.equal(readFileSync(manifestPath, 'utf8'), beforeManifest)
  assert.equal(readFileSync(lockPath, 'utf8'), beforeLock)
  assert.equal(existsSync(join(home, 'update.json')), false)
  const view = await rt.updateCheck()
  assert.equal(view.phase, 'failed')
  assert.match(view.error, /terminated/)
  assert.equal(view.available, true)
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 })
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('an in-place upgrade aborted on host shutdown/restart cancels cleanly and preserves the old version', async () => {
  const home = newHome()
  const profileDir = newProfile()
  const manifestPath = join(profileDir, 'package.json')
  const beforeManifest = readFileSync(manifestPath, 'utf8')
  let capturedSignal
  let releaseRun
  const { rt, removes, dispose } = start({
    source: `${PKG.name}@^${PKG.version}`,
    config: { updateRegistry: 'https://registry.example' },
    answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
    result: { error: { code: 'already-installed' } },
    profileDir,
    runPluginCommand: async (_context, _args, options) => {
      capturedSignal = options.signal
      writeFileSync(manifestPath, JSON.stringify({ name: 'dsh-profile', dependencies: { [PKG.name]: '9.0.0' }, dsh: { profile: { bundles: [PKG.name] } } }))
      await new Promise((resolve) => {
        releaseRun = resolve
        options.signal.addEventListener('abort', resolve, { once: true })
      })
      return { exitCode: 1, output: 'cancelled', truncated: false, logPath: '' }
    },
    home,
  })
  await rt.updateCheck()
  rt.updateStart()
  await flush()
  assert.equal(capturedSignal.aborted, false)
  // Simulate DSH Desktop restart/unload mid-download.
  dispose()
  assert.equal(capturedSignal.aborted, true)
  releaseRun?.()
  await settle(rt)
  assert.deepEqual(removes, [])
  assert.equal(readFileSync(manifestPath, 'utf8'), beforeManifest)
  assert.equal(existsSync(join(home, 'update.json')), false)
  const view = await rt.updateCheck()
  assert.equal(view.phase, 'failed')
  assert.match(view.error, /cancelled/)
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 })
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('an incompatible in-place upgrade surfaces incompatible-version and keeps the old version', async () => {
  const home = newHome()
  const profileDir = newProfile()
  const { rt, removes } = start({
    source: `${PKG.name}@^${PKG.version}`,
    config: { updateRegistry: 'https://registry.example' },
    answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
    result: { error: { code: 'already-installed' } },
    profileDir,
    runPluginCommand: async () => ({
      exitCode: 1,
      output: 'needs a newer DSH',
      incompatible: [{ name: PKG.name, version: '9.0.0', runtimeVersion: '0.2.2-rc.5', requirements: { 'engines.dsh': '>=0.3.0' } }],
      truncated: false,
      logPath: '',
    }),
    home,
  })
  await rt.updateCheck()
  rt.updateStart()
  await settle(rt)
  assert.deepEqual(removes, [])
  const view = await rt.updateCheck()
  assert.equal(view.phase, 'failed')
  assert.match(view.error, /incompatible-version/)
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 })
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('an already-installed refusal with a loader-backed runProfilePnpm runs under DSH file lock', async () => {
  const home = newHome()
  const profileDir = newProfile()
  const events = []
  const { rt, removes } = start({
    source: `${PKG.name}@^${PKG.version}`,
    config: { updateRegistry: 'https://registry.example' },
    answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
    result: { error: { code: 'already-installed' } },
    profile: { name: 'desktop', dir: profileDir, installAnchor: join(profileDir, 'anchor.json'), cwd: profileDir },
    loader: {
      import: async (specifier) => {
        if (specifier === '@deepseek-ai/dsh-plugin-manager/operations') {
          return {
            runProfilePnpm: async (context, args, options) => {
              events.push(['runProfilePnpm', context.dir, args, options.expected])
              return { exitCode: 0, output: '', truncated: false, logPath: '' }
            },
          }
        }
        if (specifier === '@deepseek-ai/dsh-atomic-write') {
          return {
            withFileLock: async (target, fn) => {
              events.push(['lock', target])
              return fn()
            },
          }
        }
        throw new Error(`unexpected import ${specifier}`)
      },
      unwrapExports: mod => mod,
    },
    home,
  })
  await rt.updateCheck()
  rt.updateStart()
  await settle(rt)
  assert.deepEqual(removes, [])
  assert.equal(events.length, 2)
  assert.deepEqual(events[0], ['lock', join(profileDir, 'package.json')])
  assert.deepEqual(events[1], ['runProfilePnpm', profileDir, ['add', NOTE, '--save-exact', '--registry=https://registry.example/'], { name: PKG.name, version: '9.0.0' }])
  assert.equal((await rt.updateCheck()).phase, 'installed')
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 })
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('when already-installed has no profileContext for in-place update, it fails safely without removing DS Bot', async () => {
  const home = newHome()
  const { rt, removes, installs } = start({
    source: `${PKG.name}@^${PKG.version}`,
    config: { updateRegistry: 'https://registry.example' },
    answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
    result: { error: { code: 'already-installed' } },
    home,
  })
  await rt.updateCheck()
  rt.updateStart()
  await settle(rt)
  assert.equal(installs.length, 1)
  assert.deepEqual(removes, [])
  const view = await rt.updateCheck()
  assert.equal(view.phase, 'failed')
  assert.match(view.error, /In-place update is unavailable/)
  assert.equal(existsSync(join(home, 'update.json')), false)
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('a newer release is offered in the run that reported the last update', async () => {
  const home = newHome()
  writeFileSync(join(home, 'update.json'), JSON.stringify({ from: '0.2.0', to: PKG.version, spec: `${PKG.name}@${PKG.version}`, startedAt: new Date().toISOString() }))
  const { rt } = start({
    home,
    source: `${PKG.name}@^${PKG.version}`,
    answers: { [`https://registry.npmjs.org/${PKG.name}/latest`]: { version: '9.0.0' } },
  })
  assert.equal(rt.updateView().phase, 'updated')
  const view = await rt.updateCheck({ fresh: true })
  assert.equal(view.available, true)
  assert.equal(view.phase, 'idle')
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('the note for the version now running shows the update once and is consumed', async () => {
  const home = newHome()
  writeFileSync(join(home, 'update.json'), JSON.stringify({ from: '0.2.0', to: PKG.version, spec: `${PKG.name}@${PKG.version}`, startedAt: new Date().toISOString() }))
  const { rt, warnings } = start({ home })
  const view = rt.updateView()
  assert.equal(view.phase, 'updated')
  assert.equal(view.installed, PKG.version)
  assert.equal(view.available, false)
  assert.equal(existsSync(join(home, 'update.json')), false)
  assert.deepEqual(warnings, [])
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('a note for another version warns and is consumed', async () => {
  const home = newHome()
  writeFileSync(join(home, 'update.json'), JSON.stringify({ from: '0.2.0', to: '9.0.0', spec: NOTE, startedAt: new Date().toISOString(), error: 'pnpm: tarball 500' }))
  const { rt, warnings } = start({ home })
  assert.equal(rt.updateView().phase, 'idle')
  assert.equal(warnings.length, 1)
  assert.match(String(warnings[0][1] ?? warnings[0][0]), /9\.0\.0|pnpm/)
  assert.equal(existsSync(join(home, 'update.json')), false)
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('a clean note on the version that wrote it waits for a start that runs the target', async () => {
  const home = newHome()
  writeFileSync(join(home, 'update.json'), JSON.stringify({ from: PKG.version, to: '9.0.0', spec: NOTE, startedAt: new Date().toISOString() }))
  const { rt, warnings } = start({ home })
  assert.equal(rt.updateView().phase, 'idle')
  assert.deepEqual(warnings, [])
  assert.equal(existsSync(join(home, 'update.json')), true)
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('a note that cannot be read is warned about and deleted', async () => {
  const home = newHome()
  writeFileSync(join(home, 'update.json'), 'not json {')
  const { rt, warnings } = start({ home })
  assert.equal(rt.updateView().phase, 'idle')
  assert.equal(warnings.length, 1)
  assert.equal(existsSync(join(home, 'update.json')), false)
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('issue #2574 regression: already-installed never removes the plugin before installing when cancelled or failed', async () => {
  const home = newHome()
  const profileDir = mkdtempSync(join(tmpdir(), 'ds-bot-profile-2574-'))
  const manifestPath = join(profileDir, 'package.json')
  const initialManifest = JSON.stringify({
    name: 'dsh-profile',
    dependencies: { [PKG.name]: `^${PKG.version}` },
    dsh: { profile: { bundles: [PKG.name] } },
  }, null, 2)
  writeFileSync(manifestPath, initialManifest)
  const { rt, removes } = start({
    source: `${PKG.name}@^${PKG.version}`,
    config: { updateRegistry: 'https://registry.example' },
    answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
    result: count => (count === 1 ? { error: { code: 'already-installed' } } : { application: 'cancelled' }),
    remove: () => {
      // Simulate DSH Desktop removeBundle wiping ds-bot from manifest and returning package-moved.
      writeFileSync(manifestPath, JSON.stringify({ name: 'dsh-profile', dependencies: {}, dsh: { profile: { bundles: [] } } }))
      return { application: 'restart-required', restartReason: 'package-moved', changed: true }
    },
    profileDir,
    home,
  })
  await rt.updateCheck()
  rt.updateStart()
  await settle(rt)
  // ds-bot must NEVER be removed before the replacement is installed!
  assert.deepEqual(removes, [])
  const after = JSON.parse(readFileSync(manifestPath, 'utf8'))
  assert.equal(after.dependencies[PKG.name], `^${PKG.version}`)
  assert.deepEqual(after.dsh.profile.bundles, [PKG.name])
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 })
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('rollback restores manifest/lockfile atomically and repairs mutated or deleted node_modules inside the profile lock', async () => {
  const home = newHome()
  const profileDir = newProfile()
  const manifestPath = join(profileDir, 'package.json')
  const lockPath = join(profileDir, 'pnpm-lock.yaml')
  const installedDir = join(profileDir, 'node_modules', PKG.name)
  const installedManifest = join(installedDir, 'package.json')
  const installedEntry = join(installedDir, 'plugin.js')
  mkdirSync(installedDir, { recursive: true })
  writeFileSync(installedManifest, JSON.stringify({ name: PKG.name, version: PKG.version, main: 'plugin.js' }, null, 2))
  writeFileSync(installedEntry, 'export default {}\n')
  const beforeManifest = readFileSync(manifestPath, 'utf8')
  const beforeLock = readFileSync(lockPath, 'utf8')
  const events = []
  let lockDepth = 0
  const { rt, removes, warnings } = start({
    source: `${PKG.name}@^${PKG.version}`,
    config: { updateRegistry: 'https://registry.example' },
    answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
    result: { error: { code: 'already-installed' } },
    profile: { name: 'desktop', dir: profileDir, installAnchor: join(profileDir, 'anchor.json'), cwd: profileDir },
    loader: {
      import: async (specifier) => {
        if (specifier === '@deepseek-ai/dsh-plugin-manager/operations') {
          return {
            runProfilePnpm: async (_context, args, options) => {
              events.push({ kind: 'pnpm', args, locked: lockDepth > 0, aborted: options.signal?.aborted, idleTimeoutMs: options.idleTimeoutMs, expected: options.expected, activateNewBundles: options.activateNewBundles })
              if (args[0] === 'add') {
                // Mutate package.json, pnpm-lock.yaml, AND node_modules/ds-bot before failing.
                writeFileSync(manifestPath, JSON.stringify({ name: 'dsh-profile', dependencies: { [PKG.name]: '9.0.0' }, dsh: { profile: { bundles: [] } } }))
                writeFileSync(lockPath, 'mutated-lockfile\n')
                writeFileSync(installedManifest, JSON.stringify({ name: PKG.name, version: '9.0.0', main: 'plugin.js' }, null, 2))
                return { exitCode: 1, output: 'network error after partial unpack', truncated: false, logPath: '' }
              }
              // Repair command must observe the already-restored manifest and lockfile,
              // and the mutated node_modules/ds-bot directory removed before clean reinstall.
              assert.equal(readFileSync(manifestPath, 'utf8'), beforeManifest)
              assert.equal(readFileSync(lockPath, 'utf8'), beforeLock)
              assert.equal(existsSync(installedDir), false)
              mkdirSync(installedDir, { recursive: true })
              writeFileSync(installedManifest, JSON.stringify({ name: PKG.name, version: PKG.version, main: 'plugin.js' }, null, 2))
              writeFileSync(installedEntry, 'export default {}\n')
              return { exitCode: 0, output: '', truncated: false, logPath: '' }
            },
          }
        }
        if (specifier === '@deepseek-ai/dsh-atomic-write') {
          return {
            withFileLock: async (target, fn) => {
              events.push({ kind: 'lock-enter', target })
              lockDepth += 1
              try { return await fn() } finally {
                lockDepth -= 1
                events.push({ kind: 'lock-exit', target })
              }
            },
            writeFileAtomic: async (filePath, content) => {
              events.push({ kind: 'atomic-write', filePath, locked: lockDepth > 0 })
              writeFileSync(filePath, content)
            },
          }
        }
        throw new Error(`unexpected import ${specifier}`)
      },
      unwrapExports: mod => mod,
    },
    home,
  })
  await rt.updateCheck()
  rt.updateStart()
  await settle(rt)
  assert.deepEqual(removes, [])
  assert.equal(readFileSync(manifestPath, 'utf8'), beforeManifest)
  assert.equal(readFileSync(lockPath, 'utf8'), beforeLock)
  assert.equal(JSON.parse(readFileSync(installedManifest, 'utf8')).version, PKG.version)
  assert.equal(readdirSync(profileDir).some(name => name.endsWith('.tmp')), false)
  // Both pnpm add, atomic file restores, and node_modules repair ran inside the same file lock.
  assert.equal(events[0].kind, 'lock-enter')
  assert.equal(events.at(-1).kind, 'lock-exit')
  const pnpmCalls = events.filter(item => item.kind === 'pnpm')
  assert.equal(pnpmCalls.length, 2)
  assert.equal(pnpmCalls[0].locked, true)
  assert.equal(pnpmCalls[1].locked, true)
  assert.deepEqual(pnpmCalls[1].args, ['install', '--frozen-lockfile', '--prefer-offline', '--force'])
  assert.equal(pnpmCalls[1].aborted, false)
  assert.equal(pnpmCalls[1].idleTimeoutMs, ROLLBACK_REPAIR_TIMEOUT_MS)
  assert.equal(pnpmCalls[1].expected, undefined)
  assert.equal(pnpmCalls[1].activateNewBundles, false)
  const atomicWrites = events.filter(item => item.kind === 'atomic-write')
  assert.equal(atomicWrites.length, 2)
  assert.ok(atomicWrites.every(item => item.locked === true))
  // Only the outer update-failed warning is logged; repair succeeded cleanly.
  assert.equal(warnings.filter(args => String(args[0]).includes('failed to repair')).length, 0)
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 })
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('aborted upgrade that deleted node_modules repairs with pinned exact oldVersion without lockfile and logs if repair fails', async () => {
  const home = newHome()
  const profileDir = mkdtempSync(join(tmpdir(), 'ds-bot-update-nolock-'))
  const manifestPath = join(profileDir, 'package.json')
  writeFileSync(manifestPath, JSON.stringify({
    name: 'dsh-profile',
    dependencies: { [PKG.name]: `^${PKG.version}` },
    dsh: { profile: { bundles: [PKG.name] } },
  }, null, 2))
  const installedDir = join(profileDir, 'node_modules', PKG.name)
  const installedManifest = join(installedDir, 'package.json')
  mkdirSync(installedDir, { recursive: true })
  writeFileSync(installedManifest, JSON.stringify({ name: PKG.name, version: PKG.version }, null, 2))
  writeFileSync(join(installedDir, 'index.js'), 'export default {}\n')
  const beforeManifest = readFileSync(manifestPath, 'utf8')
  const calls = []
  let releaseAdd
  const { rt, warnings, dispose } = start({
    source: `${PKG.name}@^${PKG.version}`,
    config: { updateRegistry: 'https://registry.example' },
    answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
    result: { error: { code: 'already-installed' } },
    profileDir,
    runPluginCommand: async (_context, args, options) => {
      calls.push({ args, signal: options.signal, abortedAtStart: options.signal?.aborted })
      if (calls.length === 1) {
        writeFileSync(manifestPath, JSON.stringify({ name: 'dsh-profile', dependencies: { [PKG.name]: '9.0.0' } }))
        rmSync(installedDir, { recursive: true, force: true })
        await new Promise((resolve) => {
          releaseAdd = resolve
          options.signal.addEventListener('abort', resolve, { once: true })
        })
        return { exitCode: 1, output: 'cancelled', truncated: false, logPath: '' }
      }
      // Simulate repair modifying package.json before failing so we verify original manifest is still restored.
      writeFileSync(manifestPath, JSON.stringify({ name: 'dsh-profile', dependencies: { [PKG.name]: PKG.version } }))
      return { exitCode: 1, output: 'offline cache miss', truncated: false, logPath: '' }
    },
    home,
  })
  await rt.updateCheck()
  rt.updateStart()
  await flush()
  dispose()
  releaseAdd?.()
  await settle(rt)
  assert.equal(readFileSync(manifestPath, 'utf8'), beforeManifest)
  assert.equal(readdirSync(profileDir).some(name => name.endsWith('.tmp')), false)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].signal.aborted, true)
  // Without an original lockfile, repair pins exact oldVersion so `^oldVersion` cannot re-resolve to the new release.
  assert.deepEqual(calls[1].args, ['add', `${PKG.name}@${PKG.version}`, '--save-exact', '--config.lockfile=false', '--prefer-offline', '--force', '--registry=https://registry.example/'])
  assert.notEqual(calls[1].signal, calls[0].signal)
  assert.equal(calls[1].abortedAtStart, false)
  assert.ok(warnings.some(args => String(args[0]).includes('failed to repair node_modules')), JSON.stringify(warnings))
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 })
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('no-lockfile rollback installs pinned oldVersion and atomically restores original range package.json', async () => {
  const home = newHome()
  const profileDir = mkdtempSync(join(tmpdir(), 'ds-bot-update-nolock-ok-'))
  const manifestPath = join(profileDir, 'package.json')
  writeFileSync(manifestPath, JSON.stringify({
    name: 'dsh-profile',
    dependencies: { [PKG.name]: `^${PKG.version}` },
    dsh: { profile: { bundles: [PKG.name] } },
  }, null, 2))
  const installedDir = join(profileDir, 'node_modules', PKG.name)
  const installedManifest = join(installedDir, 'package.json')
  const installedEntry = join(installedDir, 'plugin.js')
  mkdirSync(installedDir, { recursive: true })
  writeFileSync(installedManifest, JSON.stringify({ name: PKG.name, version: PKG.version, main: 'plugin.js' }, null, 2))
  writeFileSync(installedEntry, 'export const v = 1\n')
  const beforeManifest = readFileSync(manifestPath, 'utf8')
  const calls = []
  const { rt, warnings } = start({
    source: `${PKG.name}@^${PKG.version}`,
    config: { updateRegistry: 'https://registry.example' },
    answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
    result: { error: { code: 'already-installed' } },
    profileDir,
    runPluginCommand: async (_context, args) => {
      calls.push(args)
      if (calls.length === 1) {
        writeFileSync(manifestPath, JSON.stringify({ name: 'dsh-profile', dependencies: { [PKG.name]: '9.0.0' } }))
        writeFileSync(installedManifest, JSON.stringify({ name: PKG.name, version: '9.0.0', main: 'plugin.js' }, null, 2))
        return { exitCode: 1, output: 'failed mid-install', truncated: false, logPath: '' }
      }
      // Simulate pnpm add pinning package.json and restoring node_modules to oldVersion.
      assert.equal(existsSync(installedDir), false)
      writeFileSync(manifestPath, JSON.stringify({ name: 'dsh-profile', dependencies: { [PKG.name]: PKG.version } }))
      writeFileSync(join(profileDir, 'pnpm-lock.yaml'), 'accidental-lock\n')
      mkdirSync(installedDir, { recursive: true })
      writeFileSync(installedManifest, JSON.stringify({ name: PKG.name, version: PKG.version, main: 'plugin.js' }, null, 2))
      writeFileSync(installedEntry, 'export const v = 1\n')
      return { exitCode: 0, output: '', truncated: false, logPath: '' }
    },
    home,
  })
  await rt.updateCheck()
  rt.updateStart()
  await settle(rt)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1], ['add', `${PKG.name}@${PKG.version}`, '--save-exact', '--config.lockfile=false', '--prefer-offline', '--force', '--registry=https://registry.example/'])
  assert.equal(readFileSync(manifestPath, 'utf8'), beforeManifest)
  assert.equal(existsSync(join(profileDir, 'pnpm-lock.yaml')), false)
  assert.equal(JSON.parse(readFileSync(installedManifest, 'utf8')).version, PKG.version)
  assert.equal(warnings.filter(args => String(args[0]).includes('failed to repair')).length, 0)
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 })
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('rollback still repairs when package.json version matches but entry file is missing or corrupted', async () => {
  for (const mode of ['missing-entry', 'corrupted-entry']) {
    const home = newHome()
    const profileDir = newProfile()
    const installedDir = join(profileDir, 'node_modules', PKG.name)
    const installedManifest = join(installedDir, 'package.json')
    const installedEntry = join(installedDir, 'plugin.js')
    mkdirSync(installedDir, { recursive: true })
    writeFileSync(installedManifest, JSON.stringify({ name: PKG.name, version: PKG.version, main: 'plugin.js' }, null, 2))
    writeFileSync(installedEntry, 'export const healthy = true\n')
    const calls = []
    const { rt, warnings } = start({
      source: `${PKG.name}@^${PKG.version}`,
      config: { updateRegistry: 'https://registry.example' },
      answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
      result: { error: { code: 'already-installed' } },
      profileDir,
      runPluginCommand: async (_context, args) => {
        calls.push(args)
        if (calls.length === 1) {
          // Leave both root package.json and node_modules/ds-bot/package.json untouched,
          // but delete or corrupt the package entry file.
          if (mode === 'missing-entry') rmSync(installedEntry, { force: true })
          else writeFileSync(installedEntry, 'truncated-partial-write')
          return { exitCode: 1, output: 'failed after corrupting entry', truncated: false, logPath: '' }
        }
        assert.equal(existsSync(installedDir), false, `${mode} must remove corrupted node_modules/${PKG.name} before reinstall`)
        mkdirSync(installedDir, { recursive: true })
        writeFileSync(installedManifest, JSON.stringify({ name: PKG.name, version: PKG.version, main: 'plugin.js' }, null, 2))
        writeFileSync(installedEntry, 'export const healthy = true\n')
        return { exitCode: 0, output: '', truncated: false, logPath: '' }
      },
      home,
    })
    await rt.updateCheck()
    rt.updateStart()
    await settle(rt)
    assert.equal(calls.length, 2, `${mode} must run node_modules repair`)
    assert.deepEqual(calls[1], ['install', '--frozen-lockfile', '--prefer-offline', '--force'])
    assert.equal(readFileSync(installedEntry, 'utf8'), 'export const healthy = true\n')
    assert.equal(warnings.filter(args => String(args[0]).includes('failed to repair')).length, 0)
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('in-place update refuses safely when transactional file lock API is unavailable instead of falling back to unlocked runPluginCommand', async () => {
  const home = newHome()
  const profileDir = newProfile()
  let fallbackCalled = 0
  const { rt, removes } = start({
    source: `${PKG.name}@^${PKG.version}`,
    config: { updateRegistry: 'https://registry.example' },
    answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
    result: { error: { code: 'already-installed' } },
    profile: { name: 'desktop', dir: profileDir, installAnchor: join(profileDir, 'anchor.json'), cwd: profileDir },
    loader: {
      import: async (specifier) => {
        if (specifier === '@deepseek-ai/dsh-plugin-manager/operations') {
          return {
            runPluginCommand: async () => {
              fallbackCalled += 1
              return { exitCode: 0, output: '', truncated: false, logPath: '' }
            },
          }
        }
        if (specifier === '@deepseek-ai/dsh-atomic-write') return {}
        throw new Error(`unexpected import ${specifier}`)
      },
      unwrapExports: mod => mod,
    },
    home,
  })
  await rt.updateCheck()
  rt.updateStart()
  await settle(rt)
  assert.equal(fallbackCalled, 0)
  assert.deepEqual(removes, [])
  const view = await rt.updateCheck()
  assert.equal(view.phase, 'failed')
  assert.match(view.error, /transactional profile locking is unavailable/)
  assert.equal(existsSync(join(home, 'update.json')), false)
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 })
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('in-place update refuses safely when installed oldVersion cannot be determined', async () => {
  const home = newHome()
  const profileDir = newProfile()
  const installedDir = join(profileDir, 'node_modules', PKG.name)
  mkdirSync(installedDir, { recursive: true })
  writeFileSync(join(installedDir, 'package.json'), JSON.stringify({ name: PKG.name, version: 'not-a-semver' }))
  let invoked = 0
  const { rt, removes } = start({
    source: `${PKG.name}@^${PKG.version}`,
    config: { updateRegistry: 'https://registry.example' },
    answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
    result: { error: { code: 'already-installed' } },
    profileDir,
    runPluginCommand: async () => {
      invoked += 1
      return { exitCode: 0, output: '', truncated: false, logPath: '' }
    },
    home,
  })
  await rt.updateCheck()
  rt.updateStart()
  await settle(rt)
  assert.equal(invoked, 0)
  assert.deepEqual(removes, [])
  const view = await rt.updateCheck()
  assert.equal(view.phase, 'failed')
  assert.match(view.error, /version could not be determined/)
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 })
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('rollback detects when repair exits 0 without restoring pre-update entry content and succeeds when re-materialized', async () => {
  for (const outcome of ['noop-exit-0', 'corrupted-entry-exit-0', 'restored']) {
    const home = newHome()
    const profileDir = newProfile()
    const installedDir = join(profileDir, 'node_modules', PKG.name)
    const installedManifest = join(installedDir, 'package.json')
    const installedEntry = join(installedDir, 'plugin.js')
    const healthyManifest = JSON.stringify({ name: PKG.name, version: PKG.version, main: 'plugin.js' }, null, 2)
    const healthyEntry = 'export const healthy = true\n'
    mkdirSync(installedDir, { recursive: true })
    writeFileSync(installedManifest, healthyManifest)
    writeFileSync(installedEntry, healthyEntry)
    const calls = []
    let removedBeforeRepair = false
    const { rt, warnings } = start({
      source: `${PKG.name}@^${PKG.version}`,
      config: { updateRegistry: 'https://registry.example' },
      answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
      result: { error: { code: 'already-installed' } },
      profileDir,
      runPluginCommand: async (_context, args) => {
        calls.push(args)
        if (calls.length === 1) {
          writeFileSync(installedEntry, 'corrupted-partial-write')
          return { exitCode: 1, output: 'failed after corrupting entry', truncated: false, logPath: '' }
        }
        removedBeforeRepair = !existsSync(installedDir)
        if (outcome === 'corrupted-entry-exit-0') {
          // Simulate pnpm exiting 0 while still leaving a corrupted-but-readable entry file of the same version.
          mkdirSync(installedDir, { recursive: true })
          writeFileSync(installedManifest, healthyManifest)
          writeFileSync(installedEntry, 'corrupted-partial-write')
        } else if (outcome === 'restored') {
          mkdirSync(installedDir, { recursive: true })
          writeFileSync(installedManifest, healthyManifest)
          writeFileSync(installedEntry, healthyEntry)
        }
        return { exitCode: 0, output: '', truncated: false, logPath: '' }
      },
      home,
    })
    await rt.updateCheck()
    rt.updateStart()
    await settle(rt)
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[1], ['install', '--frozen-lockfile', '--prefer-offline', '--force'])
    assert.equal(removedBeforeRepair, true, `${outcome}: corrupted node_modules/${PKG.name} must be removed before repair`)
    const view = await rt.updateCheck()
    assert.equal(view.phase, 'failed')
    const repairWarnings = warnings.filter(args => String(args[0]).includes('failed to repair node_modules'))
    if (outcome === 'restored') {
      assert.equal(repairWarnings.length, 0)
      assert.equal(readFileSync(installedEntry, 'utf8'), healthyEntry)
      assert.doesNotMatch(view.error, /rollback repair failed/)
    } else {
      assert.equal(repairWarnings.length, 1, `${outcome}: must report rollback repair failure`)
      assert.match(view.error, /rollback repair failed/)
      if (outcome === 'corrupted-entry-exit-0') {
        assert.match(view.error, /entry file content does not match pre-update snapshot/)
      } else {
        assert.match(view.error, /installed package is missing/)
      }
    }
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('no-lockfile rollback preserves original GitHub-tag install spec instead of pinning an npm version', async () => {
  const home = newHome()
  const profileDir = mkdtempSync(join(tmpdir(), 'ds-bot-update-gh-nolock-'))
  const originalSpec = 'github:Fei-Craft/DS-Bot#v0.4.0&path:/ds-bot'
  const manifestPath = join(profileDir, 'package.json')
  writeFileSync(manifestPath, JSON.stringify({
    name: 'dsh-profile',
    dependencies: { [PKG.name]: originalSpec },
    dsh: { profile: { bundles: [PKG.name] } },
  }, null, 2))
  const installedDir = join(profileDir, 'node_modules', PKG.name)
  const installedManifest = join(installedDir, 'package.json')
  const installedEntry = join(installedDir, 'plugin.js')
  const healthyManifest = JSON.stringify({ name: PKG.name, version: PKG.version, main: 'plugin.js' }, null, 2)
  const healthyEntry = 'export const fromGithub = true\n'
  mkdirSync(installedDir, { recursive: true })
  writeFileSync(installedManifest, healthyManifest)
  writeFileSync(installedEntry, healthyEntry)
  const beforeManifest = readFileSync(manifestPath, 'utf8')
  const calls = []
  const { rt, warnings } = start({
    source: originalSpec,
    answers: { 'https://api.github.com/repos/Fei-Craft/DS-Bot/releases/latest': { tag_name: 'v9.1.0' } },
    result: { error: { code: 'already-installed' } },
    profileDir,
    runPluginCommand: async (_context, args) => {
      calls.push(args)
      if (calls.length === 1) {
        writeFileSync(manifestPath, JSON.stringify({ name: 'dsh-profile', dependencies: { [PKG.name]: 'github:Fei-Craft/DS-Bot#v9.1.0&path:/ds-bot' } }))
        writeFileSync(installedManifest, JSON.stringify({ name: PKG.name, version: '9.1.0', main: 'plugin.js' }, null, 2))
        return { exitCode: 1, output: 'git fetch failed mid-install', truncated: false, logPath: '' }
      }
      assert.equal(existsSync(installedDir), false)
      writeFileSync(join(profileDir, 'pnpm-lock.yaml'), 'accidental-lock\n')
      mkdirSync(installedDir, { recursive: true })
      writeFileSync(installedManifest, healthyManifest)
      writeFileSync(installedEntry, healthyEntry)
      return { exitCode: 0, output: '', truncated: false, logPath: '' }
    },
    home,
  })
  await rt.updateCheck()
  rt.updateStart()
  await settle(rt)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0], ['add', 'github:Fei-Craft/DS-Bot#v9.1.0&path:/ds-bot'])
  assert.deepEqual(calls[1], ['add', originalSpec, '--config.lockfile=false', '--prefer-offline', '--force'])
  assert.equal(readFileSync(manifestPath, 'utf8'), beforeManifest)
  assert.equal(existsSync(join(profileDir, 'pnpm-lock.yaml')), false)
  assert.equal(readFileSync(installedEntry, 'utf8'), healthyEntry)
  assert.equal(warnings.filter(args => String(args[0]).includes('failed to repair')).length, 0)
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 })
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('no-lockfile rollback preserves non-registry git, tarball, file, and workspace specs', async () => {
  const cases = [
    {
      originalSpec: 'git+https://github.com/Fei-Craft/DS-Bot.git#v0.4.0',
      expectedArgs: ['add', 'git+https://github.com/Fei-Craft/DS-Bot.git#v0.4.0', '--config.lockfile=false', '--prefer-offline', '--force'],
    },
    {
      originalSpec: 'https://example.com/ds-bot-0.4.0.tgz',
      expectedArgs: ['add', 'https://example.com/ds-bot-0.4.0.tgz', '--config.lockfile=false', '--prefer-offline', '--force'],
    },
    {
      originalSpec: 'file:../local-ds-bot',
      expectedArgs: ['add', 'file:../local-ds-bot', '--config.lockfile=false', '--prefer-offline', '--force'],
    },
    {
      originalSpec: 'workspace:*',
      expectedArgs: ['add', `${PKG.name}@workspace:*`, '--config.lockfile=false', '--prefer-offline', '--force'],
    },
  ]
  for (const { originalSpec, expectedArgs } of cases) {
    const home = newHome()
    const profileDir = mkdtempSync(join(tmpdir(), 'ds-bot-update-spec-nolock-'))
    const manifestPath = join(profileDir, 'package.json')
    writeFileSync(manifestPath, JSON.stringify({
      name: 'dsh-profile',
      dependencies: { [PKG.name]: originalSpec },
      dsh: { profile: { bundles: [PKG.name] } },
    }, null, 2))
    const installedDir = join(profileDir, 'node_modules', PKG.name)
    const installedManifest = join(installedDir, 'package.json')
    const installedEntry = join(installedDir, 'plugin.js')
    const healthyManifest = JSON.stringify({ name: PKG.name, version: PKG.version, main: 'plugin.js' }, null, 2)
    const healthyEntry = 'export const intact = true\n'
    mkdirSync(installedDir, { recursive: true })
    writeFileSync(installedManifest, healthyManifest)
    writeFileSync(installedEntry, healthyEntry)
    const beforeManifest = readFileSync(manifestPath, 'utf8')
    const calls = []
    const { rt, warnings } = start({
      source: `${PKG.name}@^${PKG.version}`,
      config: { updateRegistry: 'https://registry.example' },
      answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
      result: { error: { code: 'already-installed' } },
      profileDir,
      runPluginCommand: async (_context, args) => {
        calls.push(args)
        if (calls.length === 1) {
          writeFileSync(installedManifest, JSON.stringify({ name: PKG.name, version: '9.0.0', main: 'plugin.js' }, null, 2))
          return { exitCode: 1, output: 'failed mid-install', truncated: false, logPath: '' }
        }
        mkdirSync(installedDir, { recursive: true })
        writeFileSync(installedManifest, healthyManifest)
        writeFileSync(installedEntry, healthyEntry)
        return { exitCode: 0, output: '', truncated: false, logPath: '' }
      },
      home,
    })
    await rt.updateCheck()
    rt.updateStart()
    await settle(rt)
    assert.equal(calls.length, 2, originalSpec)
    assert.deepEqual(calls[1], expectedArgs, originalSpec)
    assert.equal(readFileSync(manifestPath, 'utf8'), beforeManifest, originalSpec)
    assert.equal(warnings.filter(args => String(args[0]).includes('failed to repair')).length, 0, originalSpec)
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('no-lockfile rollback pins npm alias targets to exact oldVersion and restores original package.json', async () => {
  const cases = [
    { originalSpec: 'npm:alt-ds-bot@^0.4.0', aliasPkg: 'alt-ds-bot' },
    { originalSpec: 'npm:alt-ds-bot@latest', aliasPkg: 'alt-ds-bot' },
    { originalSpec: 'npm:alt-ds-bot', aliasPkg: 'alt-ds-bot' },
    { originalSpec: 'npm:@scope/alt-ds-bot@^0.4.0', aliasPkg: '@scope/alt-ds-bot' },
    { originalSpec: 'npm:@scope/alt-ds-bot', aliasPkg: '@scope/alt-ds-bot' },
  ]
  for (const { originalSpec, aliasPkg } of cases) {
    const home = newHome()
    const profileDir = mkdtempSync(join(tmpdir(), 'ds-bot-update-npm-alias-nolock-'))
    const manifestPath = join(profileDir, 'package.json')
    writeFileSync(manifestPath, JSON.stringify({
      name: 'dsh-profile',
      dependencies: { [PKG.name]: originalSpec },
      dsh: { profile: { bundles: [PKG.name] } },
    }, null, 2))
    const installedDir = join(profileDir, 'node_modules', PKG.name)
    const installedManifest = join(installedDir, 'package.json')
    const installedEntry = join(installedDir, 'plugin.js')
    const healthyManifest = JSON.stringify({ name: aliasPkg, version: PKG.version, main: 'plugin.js' }, null, 2)
    const healthyEntry = `export const alias = ${JSON.stringify(aliasPkg)}\n`
    mkdirSync(installedDir, { recursive: true })
    writeFileSync(installedManifest, healthyManifest)
    writeFileSync(installedEntry, healthyEntry)
    const beforeManifest = readFileSync(manifestPath, 'utf8')
    const calls = []
    const { rt, warnings } = start({
      source: originalSpec,
      config: { updateRegistry: 'https://registry.example' },
      answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
      result: { error: { code: 'already-installed' } },
      profileDir,
      runPluginCommand: async (_context, args) => {
        calls.push(args)
        if (calls.length === 1) {
          writeFileSync(manifestPath, JSON.stringify({ name: 'dsh-profile', dependencies: { [PKG.name]: '9.0.0' } }))
          writeFileSync(installedManifest, JSON.stringify({ name: PKG.name, version: '9.0.0', main: 'plugin.js' }, null, 2))
          return { exitCode: 1, output: 'failed mid-install', truncated: false, logPath: '' }
        }
        assert.equal(existsSync(installedDir), false, originalSpec)
        writeFileSync(manifestPath, JSON.stringify({
          name: 'dsh-profile',
          dependencies: { [PKG.name]: `npm:${aliasPkg}@${PKG.version}` },
        }))
        writeFileSync(join(profileDir, 'pnpm-lock.yaml'), 'accidental-lock\n')
        mkdirSync(installedDir, { recursive: true })
        writeFileSync(installedManifest, healthyManifest)
        writeFileSync(installedEntry, healthyEntry)
        return { exitCode: 0, output: '', truncated: false, logPath: '' }
      },
      home,
    })
    await rt.updateCheck()
    rt.updateStart()
    await settle(rt)
    assert.equal(calls.length, 2, originalSpec)
    assert.deepEqual(
      calls[1],
      ['add', `${PKG.name}@npm:${aliasPkg}@${PKG.version}`, '--save-exact', '--config.lockfile=false', '--prefer-offline', '--force', '--registry=https://registry.example/'],
      originalSpec,
    )
    assert.equal(readFileSync(manifestPath, 'utf8'), beforeManifest, originalSpec)
    assert.equal(existsSync(join(profileDir, 'pnpm-lock.yaml')), false, originalSpec)
    assert.equal(readFileSync(installedEntry, 'utf8'), healthyEntry, originalSpec)
    assert.equal(warnings.filter(args => String(args[0]).includes('failed to repair')).length, 0, originalSpec)
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('a missing profile.packageManager falls back to the plugin manager\'s configured pnpm command', async () => {
  const home = newHome()
  const profileDir = newProfile()
  const runs = []
  const { rt } = start({
    source: `${PKG.name}@^${PKG.version}`,
    config: { updateRegistry: 'https://registry.example' },
    answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
    result: { error: { code: 'already-installed' } },
    profile: { name: 'desktop', dir: profileDir, installAnchor: join(profileDir, 'anchor.json'), cwd: profileDir },
    pnpmCommand: '/configured/bin/pnpm',
    runPluginCommand: async (_context, args, options) => {
      runs.push({ args, options })
      return { exitCode: 0, output: '', truncated: false, logPath: '' }
    },
    home,
  })
  await rt.updateCheck()
  rt.updateStart()
  await settle(rt)
  assert.equal(runs.length, 1)
  assert.equal(runs[0].options.command, '/configured/bin/pnpm')
  assert.equal((await rt.updateCheck()).phase, 'installed')
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 })
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('disposal waits for the in-flight update rollback to finish instead of killing it mid-repair', async () => {
  const home = newHome()
  const profileDir = newProfile()
  const installedDir = join(profileDir, 'node_modules', PKG.name)
  const installedManifest = join(installedDir, 'package.json')
  mkdirSync(installedDir, { recursive: true })
  writeFileSync(installedManifest, JSON.stringify({ name: PKG.name, version: PKG.version, main: 'index.js' }))
  writeFileSync(join(installedDir, 'index.js'), 'export default {}\n')
  const calls = []
  let releaseAdd
  let releaseRepair
  const { rt, dispose } = start({
    source: `${PKG.name}@^${PKG.version}`,
    config: { updateRegistry: 'https://registry.example' },
    answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
    result: { error: { code: 'already-installed' } },
    profileDir,
    runPluginCommand: async (_context, args, options) => {
      calls.push(args)
      if (calls.length === 1) {
        writeFileSync(installedManifest, JSON.stringify({ name: PKG.name, version: '9.0.0', main: 'index.js' }))
        options.signal.addEventListener('abort', () => releaseAdd?.(), { once: true })
        await new Promise((resolve) => { releaseAdd = resolve })
        return { exitCode: 1, output: 'cancelled', truncated: false, logPath: '' }
      }
      // The rollback repair is fresh-signal and never aborts with the host; hold it
      // until the test releases it, so disposal can be proven to drain it.
      await new Promise((resolve) => { releaseRepair = resolve })
      mkdirSync(installedDir, { recursive: true })
      writeFileSync(installedManifest, JSON.stringify({ name: PKG.name, version: PKG.version, main: 'index.js' }))
      writeFileSync(join(installedDir, 'index.js'), 'export default {}\n')
      return { exitCode: 0, output: '', truncated: false, logPath: '' }
    },
    home,
  })
  await rt.updateCheck()
  rt.updateStart()
  await flush()
  // Simulate DSH stopping while the add is still downloading: dispose aborts the run,
  // but must then wait for the rollback chain instead of settling at once.
  const disposing = dispose()
  let settled = false
  void Promise.resolve(disposing).then(() => { settled = true })
  releaseAdd?.()
  await settle(rt)
  for (let index = 0; index < 20; index += 1) await new Promise(resolve => setTimeout(resolve, 2))
  assert.equal(calls.length, 2, 'the rollback repair started')
  assert.equal(settled, false, 'disposal must wait while the rollback repair runs')
  releaseRepair?.()
  await disposing
  assert.equal(settled, true, 'disposal settles once the rollback finishes')
  const view = await rt.updateCheck()
  assert.equal(view.phase, 'failed')
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 })
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('rollback restore preserves the existing manifest file mode instead of forcing 0o600', { skip: process.platform === 'win32' }, async () => {
  const home = newHome()
  const profileDir = newProfile()
  const manifestPath = join(profileDir, 'package.json')
  const lockPath = join(profileDir, 'pnpm-lock.yaml')
  chmodSync(manifestPath, 0o640)
  chmodSync(lockPath, 0o640)
  const beforeManifest = readFileSync(manifestPath, 'utf8')
  const { rt } = start({
    source: `${PKG.name}@^${PKG.version}`,
    config: { updateRegistry: 'https://registry.example' },
    answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
    result: { error: { code: 'already-installed' } },
    profileDir,
    runPluginCommand: async () => {
      // Mutate the manifest the way a partial pnpm run does (rewrite keeps its mode),
      // then fail so rollback restores it through writeFileAtomically.
      writeFileSync(manifestPath, JSON.stringify({ name: 'dsh-profile', dependencies: { [PKG.name]: '9.0.0' } }))
      return { exitCode: 1, output: 'failed mid-install', truncated: false, logPath: '' }
    },
    home,
  })
  await rt.updateCheck()
  rt.updateStart()
  await settle(rt)
  assert.equal(readFileSync(manifestPath, 'utf8'), beforeManifest)
  assert.equal((statSync(manifestPath).mode & 0o777).toString(8), '640', 'restored manifest keeps the original mode')
  assert.equal((statSync(lockPath).mode & 0o777).toString(8), '640', 'restored lockfile keeps the original mode')
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 })
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('the real withFileLock path serializes the upgrade around real pnpm child processes', async () => {
  const home = newHome()
  const profileDir = newProfile()
  const fakePnpmScript = join(profileDir, 'fake-pnpm.mjs')
  const lockLog = join(profileDir, 'lock-log.txt')
  writeFileSync(fakePnpmScript, `import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
// The real file lock must be held around this child: the lock file is a sibling of package.json.
appendFileSync(${JSON.stringify(lockLog)}, 'lock-held:' + existsSync(join(process.cwd(), 'package.json.lock')) + '\\n')
if (process.argv[2] !== 'add') process.exit(1)
const spec = process.argv[3] ?? ''
const match = /ds-bot@([\\d.]+)/.exec(spec)
if (!match) process.exit(1)
const dir = join(process.cwd(), 'node_modules', 'ds-bot')
mkdirSync(dir, { recursive: true })
writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'ds-bot', version: match[1], main: 'index.js', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
writeFileSync(join(dir, 'cordis.patch.yml'), '[]\\n')
writeFileSync(join(dir, 'index.js'), 'export default {}\\n')
process.exit(0)
`)
  const fakePnpm = join(profileDir, 'fake-pnpm.sh')
  writeFileSync(fakePnpm, `#!/bin/sh
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakePnpmScript)} "$@"
`)
  chmodSync(fakePnpm, 0o755)
  // No loader, no custom runner: loadDshModule falls back to direct imports of the real
  // dsh-plugin-manager operations and dsh-atomic-write, so withFileLock and the pnpm
  // child-process plumbing run for real against the fake pnpm binary. The configured
  // pnpmCommand reaches the runner through the plugin-manager fallback.
  const { rt } = start({
    source: `${PKG.name}@^${PKG.version}`,
    config: { updateRegistry: 'https://registry.example' },
    answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
    result: { error: { code: 'already-installed' } },
    profile: { name: 'desktop', dir: profileDir, installAnchor: join(profileDir, 'anchor.json'), cwd: profileDir },
    pnpmCommand: fakePnpm,
    home,
  })
  await rt.updateCheck()
  rt.updateStart()
  // Real child-process startup takes ~600ms alone, and parallel test files stretch it further.
  await settle(rt, 2000)
  const view = await rt.updateCheck()
  assert.equal(view.phase, 'installed', view.error ?? '')
  // The fake pnpm ran under the real file lock and wrote the upgraded package; the
  // lock file itself is released afterwards.
  assert.equal(JSON.parse(readFileSync(join(profileDir, 'node_modules', PKG.name, 'package.json'), 'utf8')).version, '9.0.0')
  assert.match(readFileSync(lockLog, 'utf8'), /lock-held:true/, 'the pnpm child runs inside the real withFileLock')
  assert.equal(existsSync(join(profileDir, 'package.json.lock')), false)
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 })
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('disposal does not deadlock on pluginManager.installBundle HMR reconciliation and skips late in-place fallback after disposal', async () => {
  const home = newHome()
  const profileDir = newProfile()
  let releaseInstall
  let runCalls = 0
  const { rt, dispose } = start({
    source: `${PKG.name}@^${PKG.version}`,
    config: { updateRegistry: 'https://registry.example' },
    answers: { [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' } },
    result: async () => new Promise((resolve) => { releaseInstall = resolve }),
    profileDir,
    runPluginCommand: async () => {
      runCalls += 1
      return { exitCode: 0, output: '', truncated: false, logPath: '' }
    },
    home,
  })
  await rt.updateCheck()
  rt.updateStart()
  await flush()
  assert.equal(typeof releaseInstall, 'function', 'installBundle is in flight')

  // Simulate DSH HMR stopping the old DS Bot fiber while pluginManager.installBundle awaits
  // reconciliation: dispose() must settle immediately without waiting on installBundle.
  const startMs = Date.now()
  await dispose()
  assert.ok(Date.now() - startMs < 1000, 'dispose must not deadlock waiting for pluginManager.installBundle')

  // Even if installBundle later returns `already-installed` after disposal, no new
  // in-place pnpm transaction may start.
  releaseInstall({ error: { code: 'already-installed' } })
  await flush()
  await flush()
  assert.equal(runCalls, 0, 'late already-installed refusal after disposal must never start upgradeInPlace')
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 })
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

test('plugin update channel supports alpha dist-tag and allows same-core stable promotion', async () => {
  assert.equal(defaultUpdateChannel('0.4.10'), 'stable')
  assert.equal(defaultUpdateChannel('0.4.10-alpha.1'), 'alpha')
  // Stable channel never installs prereleases.
  assert.equal(isEligiblePluginUpdate('0.4.10-alpha.6', '0.4.10-alpha.5', 'stable'), false)
  assert.equal(isEligiblePluginUpdate('0.4.11-alpha.1', '0.4.10', 'stable'), false)
  assert.equal(isEligiblePluginUpdate('0.4.10-alpha.6', '0.4.10', 'stable'), false)
  assert.equal(isEligiblePluginUpdate('0.4.7-alpha.1', '0.4.6', 'stable'), false)
  assert.equal(isEligiblePluginUpdate('0.4.7-alpha.1', '0.4.6', 'alpha'), true)
  // Standard SemVer: 0.4.10-alpha.5 < 0.4.10, so same-core stable promotion is an upgrade.
  assert.equal(isEligiblePluginUpdate('0.4.10', '0.4.10-alpha.5', 'stable'), true)
  assert.equal(isEligiblePluginUpdate('0.4.10', '0.4.10-alpha.5', 'alpha'), true)
  assert.equal(isEligiblePluginUpdate('0.4.7', '0.4.7-alpha.3', 'alpha'), true)
  assert.equal(isEligiblePluginUpdate('0.4.7', '0.4.7-alpha.3', 'stable'), true)
  assert.equal(isEligiblePluginUpdate('0.4.8', '0.4.7-alpha.3', 'stable'), true)
  // Alpha channel advances monotonically; both channels reject downgrades.
  assert.equal(isEligiblePluginUpdate('0.4.10-alpha.6', '0.4.10-alpha.5', 'alpha'), true)
  assert.equal(isEligiblePluginUpdate('0.4.11-alpha.1', '0.4.10-alpha.5', 'alpha'), true)
  assert.equal(isEligiblePluginUpdate('0.4.11', '0.4.10-alpha.5', 'alpha'), true)
  assert.equal(isEligiblePluginUpdate('0.4.11-alpha.1', '0.4.10', 'alpha'), true)
  assert.equal(isEligiblePluginUpdate('0.4.10-alpha.6', '0.4.10', 'alpha'), false)
  assert.equal(isEligiblePluginUpdate('0.4.10-alpha.4', '0.4.10-alpha.5', 'alpha'), false)
  assert.equal(isEligiblePluginUpdate('0.4.9', '0.4.10-alpha.5', 'stable'), false)
  assert.equal(isEligiblePluginUpdate('0.4.9', '0.4.10-alpha.5', 'alpha'), false)
  assert.equal(isEligiblePluginUpdate('0.4.10', '0.4.10', 'stable'), false)
  assert.equal(isEligiblePluginUpdate('0.4.10', '0.4.10', 'alpha'), false)

  const { rt, fetched } = start({
    source: `${PKG.name}@^${PKG.version}`,
    config: { updateChannel: 'alpha', updateRegistry: 'https://registry.example' },
    answers: {
      [`https://registry.example/${PKG.name}/alpha`]: { version: '9.1.0-alpha.2' },
      [`https://registry.example/${PKG.name}/latest`]: { version: '9.0.0' },
    },
  })
  const view = await rt.updateCheck({ fresh: true })
  assert.equal(view.channel, 'alpha')
  assert.equal(view.latest, '9.1.0-alpha.2')
  assert.equal(view.available, true)
  assert.ok(fetched.includes(`https://registry.example/${PKG.name}/alpha`))

  // When stable channel sees an older latest and alpha tag exists, stable ignores alpha completely.
  const { rt: stableRt, fetched: stableFetched } = start({
    source: `${PKG.name}@^${PKG.version}`,
    config: { updateChannel: 'stable', updateRegistry: 'https://registry.example' },
    answers: {
      [`https://registry.example/${PKG.name}/alpha`]: { version: '9.1.0-alpha.2' },
      [`https://registry.example/${PKG.name}/latest`]: { version: PKG.version },
    },
  })
  const stableView = await stableRt.updateCheck({ fresh: true })
  assert.equal(stableView.channel, 'stable')
  assert.equal(stableView.available, false)
  assert.equal(stableFetched.includes(`https://registry.example/${PKG.name}/alpha`), false)

  // Versioned GitHub installs on the alpha channel query the full releases list and pick prereleases.
  const { rt: ghAlphaRt, fetched: ghAlphaFetched } = start({
    source: 'github:Fei-Craft/DS-Bot#v0.4.0&path:/ds-bot',
    config: { updateChannel: 'alpha' },
    answers: {
      'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100': [
        { tag_name: 'v9.2.0-alpha.1', draft: false, prerelease: true },
        { tag_name: 'v9.1.0', draft: false, prerelease: false },
      ],
    },
  })
  const ghAlphaView = await ghAlphaRt.updateCheck({ fresh: true })
  assert.equal(ghAlphaView.channel, 'alpha')
  assert.equal(ghAlphaView.available, true)
  assert.equal(ghAlphaView.latest, '9.2.0-alpha.1')
  assert.deepEqual(ghAlphaFetched, ['https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100'])

  // Alpha channel falls back to /releases/latest when 100 page-1 entries have no eligible release.
  const { rt: ghAlphaFallbackRt, fetched: ghAlphaFallbackFetched } = start({
    source: 'github:Fei-Craft/DS-Bot#v0.4.0&path:/ds-bot',
    config: { updateChannel: 'alpha' },
    answers: {
      'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100': Array.from({ length: 100 }, (_, i) => ({
        tag_name: `v0.0.1-alpha.${i + 1}`,
        draft: false,
        prerelease: true,
      })),
      'https://api.github.com/repos/Fei-Craft/DS-Bot/releases/latest': {
        tag_name: 'v9.3.0',
        draft: false,
        prerelease: false,
        html_url: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v9.3.0',
      },
    },
  })
  const ghAlphaFallbackView = await ghAlphaFallbackRt.updateCheck({ fresh: true })
  assert.equal(ghAlphaFallbackView.available, true)
  assert.equal(ghAlphaFallbackView.latest, '9.3.0')
  assert.deepEqual(ghAlphaFallbackFetched, [
    'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100',
    'https://api.github.com/repos/Fei-Craft/DS-Bot/releases/latest',
  ])

  // Alpha channel with 100 eligible prereleases on page 1 (up to 9.3.0-alpha.100) must still
  // consult /releases/latest when no valid current-or-newer stable appeared on page 1, so off-page 9.3.0 wins.
  const { rt: ghAlphaBeatsPrereleaseRt, fetched: ghAlphaBeatsPrereleaseFetched } = start({
    source: 'github:Fei-Craft/DS-Bot#v0.4.0&path:/ds-bot',
    config: { updateChannel: 'alpha' },
    answers: {
      'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100': Array.from({ length: 100 }, (_, i) => ({
        tag_name: `v9.3.0-alpha.${100 - i}`,
        draft: false,
        prerelease: true,
      })),
      'https://api.github.com/repos/Fei-Craft/DS-Bot/releases/latest': {
        tag_name: 'v9.3.0',
        draft: false,
        prerelease: false,
        html_url: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v9.3.0',
      },
    },
  })
  const ghAlphaBeatsPrereleaseView = await ghAlphaBeatsPrereleaseRt.updateCheck({ fresh: true })
  assert.equal(ghAlphaBeatsPrereleaseView.available, true)
  assert.equal(ghAlphaBeatsPrereleaseView.latest, '9.3.0')
  assert.deepEqual(ghAlphaBeatsPrereleaseFetched, [
    'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100',
    'https://api.github.com/repos/Fei-Craft/DS-Bot/releases/latest',
  ])

  // Alpha channel: a page-1 stable entry at current version with non-HTTPS html_url must NOT block /releases/latest fallback.
  const { rt: ghInsecureHtmlRt, fetched: ghInsecureHtmlFetched } = start({
    source: 'github:Fei-Craft/DS-Bot#v0.4.0&path:/ds-bot',
    config: { updateChannel: 'alpha' },
    answers: {
      'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100': [
        {
          tag_name: `v${PKG.version}`,
          draft: false,
          prerelease: false,
          html_url: `http://github.com/Fei-Craft/DS-Bot/releases/tag/v${PKG.version}`,
        },
        ...Array.from({ length: 99 }, (_, i) => ({
          tag_name: `v9.3.0-alpha.${99 - i}`,
          draft: false,
          prerelease: true,
        })),
      ],
      'https://api.github.com/repos/Fei-Craft/DS-Bot/releases/latest': {
        tag_name: 'v9.3.0',
        draft: false,
        prerelease: false,
        html_url: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v9.3.0',
      },
    },
  })
  const ghInsecureHtmlView = await ghInsecureHtmlRt.updateCheck({ fresh: true })
  assert.equal(ghInsecureHtmlView.available, true)
  assert.equal(ghInsecureHtmlView.latest, '9.3.0')
  assert.deepEqual(ghInsecureHtmlFetched, [
    'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100',
    'https://api.github.com/repos/Fei-Craft/DS-Bot/releases/latest',
  ])
})
