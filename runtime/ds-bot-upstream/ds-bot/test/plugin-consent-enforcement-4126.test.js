// Shared DSH host mode must not mass-disable DSH host built-ins or user-installed
// third-party DSH bundles on `plugin-manager/changed` (#4126), while keeping full
// SECURITY_MODEL.md profile-level enforcement for DS Bot-owned bundles, explicit
// kill-list revocations, and dedicated DS Bot profiles.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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

function profileBundle(name, dir, extra = {}) {
  return {
    name,
    version: '1.0.0',
    source: `link:${dir}`,
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    ...extra,
  }
}

function fakePluginManager(bundles, calls) {
  let scans = 0
  return {
    get scans() { return scans },
    async listBundles() {
      scans += 1
      return [...bundles.values()].map(bundle => ({ ...bundle }))
    },
    async installBundle(spec) {
      const name = String(spec).replace(/^link:/, '')
      const pkg = bundles.get(name) ?? [...bundles.values()].find(b => b.source === spec)
      if (!pkg) return { application: 'failed', error: { code: 'not-found' } }
      pkg.installed = true
      pkg.enabled = false
      return { changed: true, application: 'applied', bundle: pkg.name, target: pkg.name }
    },
    async setBundleEnabled(name, enabled) {
      calls.push({ name, enabled })
      const bundle = bundles.get(name)
      if (bundle) bundle.enabled = enabled
      return { changed: true, application: 'applied', stage: enabled ? 'enable' : 'disable', target: name, enabled }
    },
  }
}

function startRuntime({ state, config = {}, services = {} } = {}) {
  const home = mkdtempSync(join(TEMP_ROOT, 'ds-bot-plugin-4126-home-'))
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

async function waitForScans(pm, minScans, { timeout = 5000 } = {}) {
  const deadline = Date.now() + timeout
  while (pm.scans < minScans && Date.now() < deadline) {
    await sleep(25)
  }
}

test('shared DSH Desktop host exempts host built-ins and user-installed bundles even with stale prior consent (#4126)', async (t) => {
  const forgeDir = tempDir(t, 'ds-bot-4126-forge-')
  const localDir = tempDir(t, 'ds-bot-4126-local-')
  const otherDir = tempDir(t, 'ds-bot-4126-other-')
  for (const dir of [forgeDir, localDir, otherDir]) writeFileSync(join(dir, 'index.js'), 'export const rev = 2\n')

  const bundles = new Map([
    ['@deepseek-ai/dsh-desktop-host', {
      name: '@deepseek-ai/dsh-desktop-host',
      version: '0.3.0-rc.4',
      availability: 'installation',
      official: true,
      installed: false,
      enabled: true,
      removable: false,
      optional: false,
    }],
    ['@deepseek-ai/dsh-experimental-forge-bundle', {
      name: '@deepseek-ai/dsh-experimental-forge-bundle',
      version: '0.3.0-rc.4',
      source: `link:${forgeDir}`,
      availability: 'installation',
      official: true,
      installed: false,
      enabled: true,
      removable: false,
      optional: true,
    }],
    ['@local/goal-verifier-gate', profileBundle('@local/goal-verifier-gate', localDir, { version: '2.0.0' })],
    ['@local/flow-panel', profileBundle('@local/flow-panel', otherDir, { version: '1.0.0' })],
  ])

  const calls = []
  const pm = fakePluginManager(bundles, calls)
  // Simulate upgrading from 0.4.13 where stale auto-baselines were already saved in state.json.
  const staleConsent = {
    'dsh:@deepseek-ai/dsh-desktop-host': { fingerprint: '0'.repeat(64), grantedAt: '2026-12-01T00:00:00.000Z' },
    'dsh:@deepseek-ai/dsh-experimental-forge-bundle': { fingerprint: '0'.repeat(64), grantedAt: '2026-12-01T00:00:00.000Z' },
    'dsh:@local/goal-verifier-gate': { fingerprint: '0'.repeat(64), grantedAt: '2026-12-01T00:00:00.000Z' },
  }
  const { ctx, rt, call, stop } = startRuntime({
    state: { version: 1, plugins: { consent: staleConsent } },
    services: {
      pluginManager: pm,
      profileContext: { name: 'desktop', dir: tempDir(t, 'ds-bot-4126-profile-') },
    },
  })
  t.after(stop)

  const warnings = []
  rt.warn = (message, ...args) => warnings.push([message, ...args].join(' '))

  await rt.load()
  await rt.plugins.reconcileAll()

  assert.deepEqual(calls, [], 'shared DSH host must not disable host built-ins or user-installed bundles')
  assert.equal(bundles.get('@deepseek-ai/dsh-desktop-host').enabled, true)
  assert.equal(bundles.get('@deepseek-ai/dsh-experimental-forge-bundle').enabled, true)
  assert.equal(bundles.get('@local/goal-verifier-gate').enabled, true)
  assert.equal(bundles.get('@local/flow-panel').enabled, true)
  assert.equal(rt.state.plugins.consent['dsh:@local/flow-panel'], undefined, 'foreign bundles must not be auto-baselined in shared DSH host')
  assert.equal(warnings.filter(w => w.includes('disabled plugin bundle')).length, 0)

  // Trigger an unrelated plugin-manager/changed event: still zero disables.
  const scansBefore = pm.scans
  ctx.emit('plugin-manager/changed')
  await waitForScans(pm, scansBefore + 1)
  await sleep(60)

  assert.deepEqual(calls, [], 'unrelated plugin-manager/changed must not disable foreign shared-host bundles')
  const view = await call('plugins-list', {})
  assert.equal(view.ok, true)
  assert.equal(itemOf(view, 'dsh:@deepseek-ai/dsh-desktop-host'), undefined, 'dsh-desktop-host is treated as a host system bundle')
  assert.equal(itemOf(view, 'dsh:@local/goal-verifier-gate')?.consentRequired, false)
  assert.equal(itemOf(view, 'dsh:@deepseek-ai/dsh-experimental-forge-bundle')?.consentRequired, false)
})

test('shared DSH host still enforces profile-level security for DS Bot-owned bundles and explicit kill-list hits (#4126)', async (t) => {
  const ownedDir = tempDir(t, 'ds-bot-4126-owned-')
  const foreignDir = tempDir(t, 'ds-bot-4126-foreign-kill-')
  writeFileSync(join(ownedDir, 'index.js'), 'export const rev = 1\n')
  writeFileSync(join(foreignDir, 'index.js'), 'export const rev = 1\n')

  const bundles = new Map([
    ['dsbot-owned-pkg', profileBundle('dsbot-owned-pkg', ownedDir, { enabled: false })],
    ['foreign-revoked-pkg', profileBundle('foreign-revoked-pkg', foreignDir, { enabled: true })],
  ])
  const calls = []
  const pm = fakePluginManager(bundles, calls)
  const { rt, call, stop } = startRuntime({
    services: {
      pluginManager: pm,
      profileContext: { name: 'desktop', dir: tempDir(t, 'ds-bot-4126-profile-owned-') },
    },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: 'dsh:foreign-revoked-pkg', reason: 'malicious supply-chain release' }],
        },
      }),
    },
  })
  t.after(stop)
  await rt.load()

  // Install `dsbot-owned-pkg` through DS Bot so DS Bot records ownership in `managedBundles`.
  const installed = await call('plugins-install', { spec: `link:${ownedDir}` })
  assert.equal(installed.ok, true)
  assert.equal(rt.state.plugins.managedBundles['dsbot-owned-pkg'], true)
  assert.equal(bundles.get('dsbot-owned-pkg').enabled, true)

  // Hydrate kill list and reconcile: the foreign bundle on the kill list MUST be disabled.
  await call('plugins-list', { refresh: true })
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('foreign-revoked-pkg').enabled, false, 'explicit kill-list must still disable foreign bundles')

  // Tamper with the DS Bot-owned bundle's bytes: DS Bot MUST disable it in the profile.
  writeFileSync(join(ownedDir, 'index.js'), 'export const rev = 2 // tampered\n')
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('dsbot-owned-pkg').enabled, false, 'DS Bot-owned bundle drift must still disable in profile')

  // Explicit approval restores the DS Bot-owned bundle.
  const approved = await call('plugins-consent', { id: 'dsh:dsbot-owned-pkg' })
  assert.equal(approved.ok, true)
  assert.equal(bundles.get('dsbot-owned-pkg').enabled, true)
})

test('dedicated DS Bot desktop app mode keeps full profile-level enforcement on non-system bundles (#4126)', async (t) => {
  const dir = tempDir(t, 'ds-bot-4126-dedicated-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const bundles = new Map([['standalone-pkg', profileBundle('standalone-pkg', dir)]])
  const calls = []
  const pm = fakePluginManager(bundles, calls)
  const { rt, stop } = startRuntime({
    config: { ownWindow: true },
    services: {
      pluginManager: pm,
      profileContext: { name: 'ds-bot', dir: tempDir(t, 'ds-bot-4126-profile-dsbot-') },
    },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()
  assert.ok(rt.state.plugins.consent['dsh:standalone-pkg']?.fingerprint)

  writeFileSync(join(dir, 'index.js'), 'export const rev = 2\n')
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('standalone-pkg').enabled, false)
  assert.deepEqual(calls, [{ name: 'standalone-pkg', enabled: false }])
})
