// Runtime-hardening tests for the DSH update install path: concurrent checks,
// synchronous spawn failures (the Windows `.cmd` EINVAL wedge), the exact spawn
// invocation per platform, and the error/close event race. The behavior matrix
// of what is offered and blocked lives in dsh-update.test.js; this file covers
// only the lifecycle around `dshSpawn`.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { afterEach, test } from 'node:test'
import * as dshUpdate from '../src/host/dsh-update.js'

const { install, npmInstallLaunch, stopInstallChild } = dshUpdate

const PKG = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const flush = async () => { for (let index = 0; index < 8; index += 1) await Promise.resolve() }
const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

// The same module-only harness shape as dsh-update.test.js: a stub loader says
// the running DSH version, a stub plugin manager says the npm install source,
// and fetch is scripted; `spawn` records and scripts the child processes.
function start({ current = '0.1.0', source, answers = {}, app = false, spawn, config = {}, profileDir }) {
  const fetched = []
  const spawns = []
  const warnings = []
  globalThis.fetch = async (url) => {
    fetched.push(url)
    const answer = answers[url]
    if (answer === undefined) return { ok: false, status: 404, json: async () => ({}) }
    if (answer instanceof Error) throw answer
    return { ok: true, status: 200, json: async () => answer }
  }
  const loader = current === null ? undefined : {
    import: async name => (name === '@deepseek-ai/dsh-app-boot' ? { getDshRuntimeVersion: () => current } : {}),
    unwrapExports: exports => exports,
  }
  const profileContext = app ? { dir: profileDir, packageManager: { command: 'pnpm' } } : { dir: profileDir }
  const pluginManager = {
    listBundles: async () => (source === undefined ? [] : [{ name: PKG.name, source }]),
    registries: async () => ({ registry: null, fallbackRegistries: ['https://registry.npmmirror.com/'], resolved: 'https://registry.npmjs.org/' }),
  }
  const cleanups = []
  const rt = {
    ctx: {
      get: name => ({ loader, pluginManager, profileContext })[name],
      effect(fn) {
        const dispose = fn?.()
        if (typeof dispose === 'function') cleanups.push(dispose)
      },
    },
    config,
    warn: (...args) => warnings.push(args),
    dshSpawn: spawn ?? ((command, argv, options) => { spawns.push([command, argv, options]); return fakeChild([['close', 0]]) }),
  }
  install(rt)
  return { rt, fetched, spawns, warnings, dispose: () => { for (const fn of cleanups) fn() } }
}

// A scripted child process: `script` entries of ['close', code] or ['error', err]
// fire in order on the next microtasks.
function fakeChild(script = [['close', 0]]) {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  let at = 0
  const step = () => {
    if (at >= script.length) return
    const [event, value] = script[at]
    at += 1
    queueMicrotask(() => {
      child.emit(event, value)
      step()
    })
  }
  step()
  return child
}

const registryLatest = dsBot => ({ [`https://registry.npmjs.org/${PKG.name}/latest`]: { version: PKG.version, dsBot } })
const OFFER = { source: `${PKG.name}@^${PKG.version}`, answers: registryLatest({ verifiedDsh: '9.9.9' }) }

test('concurrent checks share the one fetch and every caller gets the full view', async () => {
  const { rt, fetched } = start(OFFER)
  const [first, second, third] = await Promise.all([rt.dshUpdateCheck(), rt.dshUpdateCheck(), rt.dshUpdateCheck()])
  for (const view of [first, second, third]) {
    assert.equal(typeof view, 'object')
    assert.equal(view.current, '0.1.0')
    assert.equal(view.verified, '9.9.9')
    assert.equal(view.available, true)
  }
  assert.deepEqual(fetched, [`https://registry.npmjs.org/${PKG.name}/latest`])
  // The settled check is inside its TTL, so the next read asks nothing more.
  assert.equal((await rt.dshUpdateCheck()).verified, '9.9.9')
  assert.deepEqual(fetched, [`https://registry.npmjs.org/${PKG.name}/latest`])
})

test('a fresh check in flight answers late concurrent callers with the fresh view', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const slow = {
    [`https://registry.npmjs.org/${PKG.name}/latest`]: { version: PKG.version, dsBot: { verifiedDsh: '9.9.9' } },
  }
  const { rt } = start({
    source: `${PKG.name}@^${PKG.version}`,
    answers: new Proxy(slow, {
      get: (target, key) => (typeof key === 'string' && key in target
        ? new Promise((resolve) => gate.then(() => resolve(target[key])))
        : target[key]),
    }),
  })
  const first = rt.dshUpdateCheck({ fresh: false })
  const second = rt.dshUpdateCheck({ fresh: true })
  release()
  const [one, two] = await Promise.all([first, second])
  assert.equal(one.verified, '9.9.9')
  assert.equal(two.verified, '9.9.9')
})

test('a throwing runCheck clears the in-flight slot so a later check still runs', async () => {
  let failOnce = true
  const { rt, fetched, warnings } = start({
    source: `${PKG.name}@^${PKG.version}`,
    answers: registryLatest({ verifiedDsh: '9.9.9' }),
  })
  const origGet = rt.ctx.get
  rt.ctx.get = (name) => {
    if (name === 'profileContext' && failOnce) {
      failOnce = false
      throw new Error('profile context temporarily unavailable')
    }
    return origGet(name)
  }
  const failed = await rt.dshUpdateCheck({ fresh: true })
  assert.equal(failed.verified, null)
  assert.equal(failed.available, false)
  assert.equal(warnings.length, 1)
  // A fresh check afterwards must not stay wedged on the earlier promise.
  const recovered = await rt.dshUpdateCheck({ fresh: true })
  assert.equal(recovered.verified, '9.9.9')
  assert.equal(recovered.available, true)
  assert.equal(fetched.length, 1)
})

test('a throwing rt.warn during sync spawn failure or disposed teardown never leaves status installing or rejects unhandled', async () => {
  const unhandled = []
  const onUnhandled = reason => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    // 1. Synchronous spawn failure when rt.warn itself throws must still converge status to failed.
    const syncCase = start({
      ...OFFER,
      spawn: () => { throw Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' }) },
    })
    await syncCase.rt.dshUpdateCheck()
    syncCase.rt.warn = () => { throw new Error('context already disposed') }
    const syncView = syncCase.rt.dshUpdateStart()
    assert.equal(syncView.phase, 'failed')
    assert.match(syncView.error, /EINVAL/)

    // 2. Active install killed during plugin dispose when rt.warn throws must still settle cleanly.
    const liveChild = new EventEmitter()
    liveChild.stdout = new EventEmitter()
    liveChild.stderr = new EventEmitter()
    let killed = false
    liveChild.kill = () => {
      killed = true
      queueMicrotask(() => liveChild.emit('close', null))
    }
    const disposeCase = start({ ...OFFER, spawn: () => liveChild })
    await disposeCase.rt.dshUpdateCheck()
    assert.equal(disposeCase.rt.dshUpdateStart().phase, 'installing')
    disposeCase.rt.warn = () => { throw new Error('context already disposed') }
    disposeCase.dispose()
    await flush()
    assert.equal(killed, true)
    assert.equal(disposeCase.rt.dshUpdateView().phase, 'failed')
    assert.equal(unhandled.length, 0)
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('stopInstallChild kills the Windows process tree via taskkill so cmd.exe does not orphan npm', () => {
  const calls = []
  const fakeWinChild = Object.assign(new EventEmitter(), {
    pid: 4321,
    exitCode: null,
    signalCode: null,
    killed: false,
    kill() { calls.push(['kill']) },
  })
  stopInstallChild(fakeWinChild, {
    platform: 'win32',
    spawnKiller: (cmd, args, opts) => {
      calls.push([cmd, args, opts])
      return Object.assign(new EventEmitter(), { unref() {} })
    },
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'taskkill')
  assert.deepEqual(calls[0][1], ['/pid', '4321', '/T', '/F'])
  assert.equal(calls[0][2].windowsHide, true)
})

test('a synchronously throwing spawn reports failed instead of wedging installing, and retry works', async () => {
  let attempt = 0
  const { rt, warnings } = start({
    ...OFFER,
    spawn: () => {
      attempt += 1
      if (attempt === 1) throw Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' })
      return fakeChild([['close', 0]])
    },
  })
  await rt.dshUpdateCheck()
  const started = rt.dshUpdateStart()
  assert.equal(started.phase, 'failed')
  assert.match(started.error, /EINVAL/)
  // The wedge this guards against: nothing may be left in 'installing'.
  assert.notEqual(started.phase, 'installing')
  assert.ok(warnings.some(args => /failed to start/.test(String(args[0]))))
  // A retry is not swallowed: the install runs again and finishes installed.
  const retried = rt.dshUpdateStart()
  assert.equal(retried.phase, 'installing')
  assert.equal(attempt, 2)
  await flush()
  assert.equal((await rt.dshUpdateCheck()).phase, 'installed')
  assert.equal((await rt.dshUpdateCheck()).installed, '9.9.9')
})

test('a child without event methods fails fast instead of parking in installing', async () => {
  const { rt } = start({ ...OFFER, spawn: () => null })
  await rt.dshUpdateCheck()
  const started = rt.dshUpdateStart()
  assert.equal(started.phase, 'failed')
  assert.match(started.error, /did not start/)
})

test('an error event followed by a close keeps the failure verdict', async () => {
  const { rt } = start({
    ...OFFER,
    spawn: () => fakeChild([['error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })], ['close', 0]]),
  })
  await rt.dshUpdateCheck()
  rt.dshUpdateStart()
  await flush()
  const view = await rt.dshUpdateCheck()
  assert.equal(view.phase, 'failed')
  assert.match(view.error, /ENOENT/)
})

test('a non-zero close followed by an error event keeps the failure verdict', async () => {
  const { rt } = start({
    ...OFFER,
    spawn: () => fakeChild([['close', 1], ['error', new Error('late error')]]),
  })
  await rt.dshUpdateCheck()
  rt.dshUpdateStart()
  await flush()
  const view = await rt.dshUpdateCheck()
  assert.equal(view.phase, 'failed')
  assert.match(view.error, /npm exited 1/)
})

test('the npm install spec stays exactly npm install -g on this platform', async () => {
  const { rt, spawns } = start(OFFER)
  await rt.dshUpdateCheck()
  rt.dshUpdateStart()
  await flush()
  assert.equal(spawns.length, 1)
  const [command, argv, options] = spawns[0]
  if (process.platform === 'win32') {
    assert.match(command, /cmd\.exe$/i)
    assert.deepEqual(argv, ['/d', '/s', '/c', '"npm.cmd install -g @deepseek-ai/dsh@9.9.9"'])
    assert.equal(options.windowsHide, true)
    assert.equal(options.windowsVerbatimArguments, true)
  } else {
    assert.equal(command, 'npm')
    assert.deepEqual(argv, ['install', '-g', '@deepseek-ai/dsh@9.9.9'])
    assert.equal(options.windowsHide, true)
  }
})

test('npmInstallLaunch on Windows goes through ComSpec, never a bare npm.cmd', () => {
  const launch = npmInstallLaunch('9.9.9', { platform: 'win32', env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' } })
  assert.equal(launch.command, 'C:\\Windows\\System32\\cmd.exe')
  assert.deepEqual(launch.args, ['/d', '/s', '/c', '"npm.cmd install -g @deepseek-ai/dsh@9.9.9"'])
  assert.equal(launch.options.windowsVerbatimArguments, true)
  assert.equal(launch.options.windowsHide, true)
  assert.deepEqual(launch.options.stdio, ['ignore', 'pipe', 'pipe'])
  // The environment spelling of ComSpec is case-insensitive; blank duplicates are skipped and absent means cmd.exe.
  assert.equal(npmInstallLaunch('9.9.9', { platform: 'win32', env: { COMSPEC: 'D:\\cmd.exe' } }).command, 'D:\\cmd.exe')
  assert.equal(
    npmInstallLaunch('9.9.9', { platform: 'win32', env: { comspec: '   ', ComSpec: 'C:\\Windows\\System32\\cmd.exe' } }).command,
    'C:\\Windows\\System32\\cmd.exe',
  )
  assert.equal(npmInstallLaunch('9.9.9', { platform: 'win32', env: { COMSPEC: '   ' } }).command, 'cmd.exe')
  assert.equal(npmInstallLaunch('9.9.9', { platform: 'win32', env: {} }).command, 'cmd.exe')
  // Build metadata is stripped by cleanVersion before reaching cmd.exe.
  assert.deepEqual(
    npmInstallLaunch('1.2.3-rc.1+build.1', { platform: 'win32', env: {} }).args,
    ['/d', '/s', '/c', '"npm.cmd install -g @deepseek-ai/dsh@1.2.3-rc.1"'],
  )
})

test('npmInstallLaunch off Windows spawns npm directly with the package spec', () => {
  const launch = npmInstallLaunch('9.9.9', { platform: 'darwin' })
  assert.equal(launch.command, 'npm')
  assert.deepEqual(launch.args, ['install', '-g', '@deepseek-ai/dsh@9.9.9'])
  assert.equal(launch.options.windowsHide, true)
  assert.equal('windowsVerbatimArguments' in launch.options, false)
})

test('npmInstallLaunch refuses versions that are no plain semver', () => {
  for (const bad of [
    '9.9.9; calc.exe',
    '9.9.9"&calc',
    '9.9.9 && echo pwned',
    '9.9.9%PATH%',
    '9.9.9!VAR!',
    '9.9.9^calc',
    '9.9.9|calc',
    '9.9.9<in>out',
    '9.9.9(1)',
    '$(rm -rf ~)',
    '9.9.9\nmalicious',
    '../etc/passwd',
    '',
    'latest',
    null,
    undefined,
  ]) {
    assert.equal(npmInstallLaunch(bad, { platform: 'win32', env: {} }), null, String(bad))
    assert.equal(npmInstallLaunch(bad, { platform: 'darwin' }), null, String(bad))
  }
  // Plain semver prereleases stay installable.
  assert.notEqual(npmInstallLaunch('0.2.1-alpha.1', { platform: 'win32', env: {} }), null)
  assert.notEqual(npmInstallLaunch('9.9.9', { platform: 'darwin' }), null)
})
