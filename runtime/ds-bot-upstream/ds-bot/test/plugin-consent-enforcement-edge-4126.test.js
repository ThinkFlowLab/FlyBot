// Edge coverage for bundle gate alignment (#4126):
// - transient package-manager directory relayout recovers on bounded retry without profile disable;
// - persistent unreadable dirs and symlink escapes still fail closed;
// - kill-list revocations still take priority over unreadable trees;
// - enforcement errors in setBundleEnabled do not trigger a 4 Hz retry loop;
// - synchronous plugin-manager/changed emitted during enforcement does not recurse.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const TEMP_ROOT = process.env.DSBOT_LAB_TMP || tmpdir()
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(TEMP_ROOT, prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

function profileBundle(name, dir, version = '1.0.0') {
  return { name, version, source: `link:${dir}`, availability: 'profile', installed: true, enabled: true, removable: true }
}

function startRuntime({ state, config = {}, services = {} } = {}) {
  const home = mkdtempSync(join(TEMP_ROOT, 'ds-bot-plugin-edge-home-'))
  if (state) writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const ctx = fakeContext({ services })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, {
    home,
    pluginFetch: config.pluginFetch ?? (async () => { throw new Error('offline in test') }),
    ...config,
  })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, rt, call, stop, home }
}

const itemOf = (view, id) => view?.value?.plugins?.find(item => item.id === id)

test('transient package-manager relayout recovers on bounded retry with zero profile disables (#4126)', async (t) => {
  const parent = tempDir(t, 'ds-bot-edge-relayout-')
  const dir = join(parent, 'bundle')
  const moved = join(parent, 'bundle-moved')
  mkdirSync(dir)
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')

  const bundles = new Map([['relayout-pkg', profileBundle('relayout-pkg', dir)]])
  const calls = []
  const pm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      calls.push({ name, enabled })
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied' }
    },
  }

  const { rt, call, stop } = startRuntime({ services: { pluginManager: pm } })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()
  assert.ok(rt.state.plugins.consent['dsh:relayout-pkg']?.fingerprint)

  // Move the directory away briefly (<50ms) and restore it during the bounded retry window.
  renameSync(dir, moved)
  const restoreTimer = setTimeout(() => { renameSync(moved, dir) }, 15)
  t.after(() => clearTimeout(restoreTimer))

  await rt.plugins.reconcileAll()
  assert.deepEqual(calls, [], 'a transient relayout must recover without disabling the bundle')
  assert.equal(bundles.get('relayout-pkg').enabled, true)
  const view = await call('plugins-list', {})
  assert.notEqual(itemOf(view, 'dsh:relayout-pkg')?.status, 'unverifiable')
})

test('symlink escape still fails closed and disables the bundle in the profile without retry delay (#4126)', async (t) => {
  const outside = tempDir(t, 'ds-bot-edge-outside-')
  writeFileSync(join(outside, 'secret.txt'), 'secret')
  const dir = tempDir(t, 'ds-bot-edge-symlink-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  symlinkSync(join(outside, 'secret.txt'), join(dir, 'escape.txt'))

  const bundles = new Map([['symlink-pkg', profileBundle('symlink-pkg', dir)]])
  const calls = []
  const pm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      calls.push({ name, enabled })
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied' }
    },
  }

  const { rt, call, stop } = startRuntime({ services: { pluginManager: pm } })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('symlink-pkg').enabled, false)
  assert.deepEqual(calls, [{ name: 'symlink-pkg', enabled: false }])
  const view = await call('plugins-list', {})
  assert.equal(itemOf(view, 'dsh:symlink-pkg')?.status, 'unverifiable')
})

test('kill-list revocation takes priority over an unreadable tree (#4126)', async (t) => {
  const missingDir = join(tempDir(t, 'ds-bot-edge-kill-missing-'), 'gone')
  const bundles = new Map([['revoked-missing', profileBundle('revoked-missing', missingDir)]])
  const calls = []
  const pm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      calls.push({ name, enabled })
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied' }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: pm },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: 'dsh:revoked-missing', reason: 'supply-chain compromise' }],
        },
      }),
    },
  })
  t.after(stop)
  await rt.load()
  await call('plugins-list', { refresh: true })
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('revoked-missing').enabled, false)
  assert.deepEqual(calls, [{ name: 'revoked-missing', enabled: false }])
  const view = await call('plugins-list', {})
  assert.equal(itemOf(view, 'dsh:revoked-missing')?.status, 'killed')
})

test('throwing setBundleEnabled in enforcement does not trigger a 4 Hz retry loop, and sync changed event is suppressed (#4126)', async (t) => {
  const dirA = tempDir(t, 'ds-bot-edge-throw-')
  const dirB = tempDir(t, 'ds-bot-edge-reenter-')
  writeFileSync(join(dirA, 'index.js'), 'export const rev = 1\n')
  writeFileSync(join(dirB, 'index.js'), 'export const rev = 1\n')

  const bundles = new Map([
    ['throw-pkg', profileBundle('throw-pkg', dirA)],
    ['reenter-pkg', profileBundle('reenter-pkg', dirB)],
  ])
  let scans = 0
  let disableAttempts = 0
  let emitChanged = () => {}
  const pm = {
    async listBundles() {
      scans += 1
      return [...bundles.values()].map(b => ({ ...b }))
    },
    async setBundleEnabled(name, enabled) {
      if (name === 'throw-pkg') {
        disableAttempts += 1
        throw new Error('EACCES: profile lock held')
      }
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      // Emit a synchronous plugin-manager/changed inside setBundleEnabled.
      emitChanged()
      return { changed: true, application: 'applied' }
    },
  }
  const { ctx, rt, stop } = startRuntime({ services: { pluginManager: pm } })
  t.after(stop)
  emitChanged = () => ctx.emit('plugin-manager/changed')

  const warnings = []
  rt.warn = (message, ...args) => warnings.push([message, ...args].join(' '))

  await rt.load()
  await rt.plugins.reconcileAll()

  // Trigger drift on both bundles.
  writeFileSync(join(dirA, 'index.js'), 'export const rev = 2\n')
  writeFileSync(join(dirB, 'index.js'), 'export const rev = 2\n')
  await rt.plugins.reconcileAll()

  const scansAfterReconcile = scans
  const attemptsAfterReconcile = disableAttempts
  assert.equal(attemptsAfterReconcile, 1)
  assert.equal(bundles.get('reenter-pkg').enabled, false)

  // Wait > 400ms (past the 250ms debounce): no self-exciting reconcile loop may fire.
  await sleep(450)
  assert.equal(scans, scansAfterReconcile, 'throwing setBundleEnabled or sync plugin-manager/changed must not schedule a 4 Hz retry loop')
  assert.equal(disableAttempts, attemptsAfterReconcile)
})
