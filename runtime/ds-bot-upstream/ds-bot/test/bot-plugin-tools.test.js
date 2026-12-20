import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { reviewApproval } from '../src/host/approval-review.js'
import { fakeContext } from './fake-ctx.js'

function fakeCatalogFetch(entries = [], killEntries = []) {
  const payload = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    plugins: entries,
    ...(killEntries.length > 0 ? {
      killList: {
        schemaVersion: 1,
        issuedAt: new Date().toISOString(),
        entries: killEntries,
      },
    } : {}),
  }
  return async () => new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function makeFakePluginManager(initialBundles = [], overrides = {}) {
  const bundles = initialBundles.map(b => ({
    official: false,
    availability: 'profile',
    installed: true,
    optional: false,
    removable: true,
    updatable: true,
    rows: [],
    overrides: [],
    ...b,
  }))
  const plugins = (overrides.plugins ?? []).map(p => ({ ...p }))
  const exemptions = { exemptions: {}, warnings: [], ...overrides.exemptions }
  const calls = []
  return {
    calls,
    bundles,
    plugins,
    async listBundles() {
      return bundles.map(b => ({ ...b }))
    },
    async listPlugins() {
      return plugins.map(p => ({ ...p }))
    },
    listVersionExemptions() {
      return {
        exemptions: { ...exemptions.exemptions },
        warnings: [...exemptions.warnings],
      }
    },
    async setPluginEnabled(entryId, enabled) {
      calls.push({ op: 'setPluginEnabled', entryId, enabled })
      if (overrides.setPluginEnabled) return overrides.setPluginEnabled(entryId, enabled, plugins)
      const p = plugins.find(item => item.entryId === entryId)
      if (!p) return { changed: false, application: 'failed', error: { code: 'unknown-plugin' } }
      p.enabled = Boolean(enabled)
      return { changed: true, application: 'applied', stage: 'enable', target: entryId }
    },
    async setVersionExemption(target, runtimeVersion, enabled, acceptRisk) {
      calls.push({ op: 'setVersionExemption', target, runtimeVersion, enabled, acceptRisk })
      if (overrides.setVersionExemption) return overrides.setVersionExemption(target, runtimeVersion, enabled, acceptRisk)
      return { changed: true, application: 'applied', stage: 'exemption', target }
    },
    async installBundle(spec, opts = {}) {
      calls.push({ op: 'installBundle', spec, opts })
      if (overrides.installBundle) return overrides.installBundle(spec, opts, bundles)
      const pkgName = spec.replace(/@[^/]+$/, '')
      const version = spec.includes('@') && !spec.startsWith('@')
        ? spec.split('@').pop()
        : spec.indexOf('@', 1) !== -1
          ? spec.slice(spec.indexOf('@', 1) + 1)
          : '1.0.0'
      const existing = bundles.find(b => b.name === pkgName)
      if (existing) {
        existing.version = version
        existing.enabled = opts.enabled !== false
      } else {
        bundles.push({
          name: pkgName,
          official: false,
          availability: 'profile',
          installed: true,
          optional: false,
          version,
          enabled: opts.enabled !== false,
          removable: true,
          updatable: true,
          rows: [],
          overrides: [],
        })
      }
      return { changed: true, application: 'applied', stage: 'install', target: spec, bundle: pkgName }
    },
    async setBundleEnabled(name, enabled) {
      calls.push({ op: 'setBundleEnabled', name, enabled })
      if (overrides.setBundleEnabled) return overrides.setBundleEnabled(name, enabled, bundles)
      const b = bundles.find(item => item.name === name)
      if (!b) return { changed: false, application: 'failed', error: { code: 'unknown-plugin' } }
      b.enabled = Boolean(enabled)
      return { changed: true, application: 'applied', stage: 'enable', target: name }
    },
    async removeBundle(name) {
      calls.push({ op: 'removeBundle', name })
      if (overrides.removeBundle) return overrides.removeBundle(name, bundles)
      const at = bundles.findIndex(item => item.name === name)
      if (at !== -1) bundles.splice(at, 1)
      return { changed: true, application: 'applied', stage: 'remove', target: name }
    },
  }
}

function startEnv({
  state,
  bundles = [],
  catalog = [],
  killList = [],
  pmOverrides = {},
  withoutPm = false,
  approvalOutcome = 'allowed-once',
  withoutApproval = false,
  readOnly,
  runtimeVersion,
} = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-plugin-bridge-'))
  const baseState = state ?? {
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1 },
      agy1: { id: 'agy1', name: 'agy1', sessionId: 'sess-agy1', createdAt: 2 },
    },
    rooms: {},
    plugins: { slots: {}, enabled: {}, offFor: {}, custom: {}, snapshots: {}, sources: [], knownPrefixes: {}, consent: {} },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(baseState))

  const pm = withoutPm ? null : makeFakePluginManager(bundles, pmOverrides)
  const approvalRequests = []
  const approvalService = withoutApproval ? undefined : {
    async request(req) {
      approvalRequests.push(req)
      if (typeof approvalOutcome === 'function') return approvalOutcome(req)
      return approvalOutcome
    },
  }
  const services = {
    ...(pm ? { pluginManager: pm } : {}),
    ...(approvalService ? { approval: approvalService } : {}),
    ...(runtimeVersion ? {
      loader: {
        import: async mod => (mod === '@deepseek-ai/dsh-app-boot' ? { getDshRuntimeVersion: () => runtimeVersion } : {}),
      },
    } : {}),
  }
  const ctx = fakeContext({ services })
  if (withoutApproval) {
    const origGet = ctx.get.bind(ctx)
    ctx.get = key => (key === 'approval' ? undefined : origGet(key))
  }
  const rt = createRuntime(ctx, {
    home,
    pluginFetch: fakeCatalogFetch(catalog, killList),
  })
  if (readOnly) rt.readOnly = () => readOnly

  const recordedEvidence = []
  if (!withoutApproval) {
    rt.requestActionApproval = async (req, evidence) => {
      recordedEvidence.push(evidence)
      return approvalService.request(req)
    }
  }

  let nextCalls = 0
  const invokePluginManager = async (args, { botId = 'agy1', sessionId, signal } = {}) => {
    const sid = sessionId ?? baseState.bots[botId]?.sessionId ?? `sess-${botId}`
    const exec = {
      name: 'plugin_manager',
      callId: 'pm-call-1',
      arguments: args,
      agent: { id: sid, session: { id: sid } },
      signal: signal ?? new AbortController().signal,
    }
    const listeners = ctx.listeners.get('tools/execute') ?? []
    const bridge = listeners.find(fn => fn.name === 'bridgeBotPluginManager')
    assert.ok(bridge, 'bridgeBotPluginManager listener must be registered on tools/execute')
    const res = await bridge(exec, async () => {
      nextCalls += 1
      return { isError: false, value: JSON.stringify({ passthrough: true, action: args.action }) }
    })
    return { raw: res, parsed: JSON.parse(res.value) }
  }

  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return {
    ctx,
    rt,
    pm,
    invokePluginManager,
    getNextCalls: () => nextCalls,
    approvalRequests,
    recordedEvidence,
    stop,
    home,
  }
}

test('zero new tools added to rt.teamTools; list_* bypasses danger-full-access prompt while classic sessions pass through', async (t) => {
  const env = startEnv({
    bundles: [
      {
        name: 'dsh-ego-browser',
        version: '0.5.1',
        enabled: true,
        removable: true,
        meta: { title: 'Ego Browser' },
        rows: [{ rowId: 'ego-row', moduleName: 'dsh-ego-browser', entryId: 'entry-ego', meta: { title: 'Ego' } }],
      },
    ],
    pmOverrides: {
      plugins: [{ entryId: 'entry-ego', moduleName: 'dsh-ego-browser', patchId: 'ego-row', enabled: true, meta: { title: 'Ego' } }],
      exemptions: { exemptions: { 'pkg@1.0.0': ['0.9.0'] }, warnings: [] },
    },
    runtimeVersion: '0.10.2',
  })
  t.after(env.stop)
  await env.rt.load()

  assert.equal(env.rt.teamTools.some(tool => tool.name === 'list_plugins' || tool.name === 'manage_plugin'), false)

  // Read-only list_bundles runs directly without DSH next() (no danger-full-access prompt) or approval.
  const listRes = await env.invokePluginManager({ action: 'list_bundles' }, { botId: 'agy1' })
  assert.equal(env.getNextCalls(), 0)
  assert.equal(env.approvalRequests.length, 0)
  assert.equal(listRes.parsed.total, 1)
  assert.equal(listRes.parsed.entries[0].name, 'dsh-ego-browser')
  assert.equal(listRes.parsed.entries[0].meta, undefined)
  assert.equal(listRes.parsed.entries[0].dsBotId, 'dsh:dsh-ego-browser')
  assert.equal(listRes.parsed.entries[0].slot, 'browser')

  // list_plugins and list_version_exemptions also run directly without approval or next().
  const listPluginsRes = await env.invokePluginManager({ action: 'list_plugins' }, { botId: 'agy1' })
  assert.equal(listPluginsRes.parsed.total, 1)
  assert.equal(listPluginsRes.parsed.entries[0].entryId, 'entry-ego')
  assert.equal(listPluginsRes.parsed.entries[0].meta, undefined)

  const listExemptRes = await env.invokePluginManager({ action: 'list_version_exemptions' }, { botId: 'agy1' })
  assert.deepEqual(listExemptRes.parsed.exemptions, { 'pkg@1.0.0': ['0.9.0'] })
  assert.equal(listExemptRes.parsed.runtimeVersion, '0.10.2')
  assert.equal(env.getNextCalls(), 0)
  assert.equal(env.approvalRequests.length, 0)

  // Unknown actions fail fast on Bot sessions without falling through to next().
  const badRes = await env.invokePluginManager({ action: 'drop_everything' }, { botId: 'agy1' })
  assert.equal(badRes.parsed.application, 'failed')
  assert.equal(badRes.parsed.error.code, 'invalid-spec')
  assert.equal(env.getNextCalls(), 0)

  // Non-Bot classic session passes straight through.
  const classicRes = await env.invokePluginManager(
    { action: 'remove_bundle', target: 'dsh-ego-browser' },
    { sessionId: 'classic-session-1' },
  )
  assert.equal(classicRes.parsed.passthrough, true)
  assert.equal(env.getNextCalls(), 1)
})

test('plugin_manager remove_bundle removes dsh-ego-browser, resets browser slot to builtin:bot-browser, and requires human approval', async (t) => {
  const env = startEnv({
    bundles: [
      { name: 'dsh-ego-browser', version: '0.5.1', enabled: true, removable: true },
    ],
    state: {
      version: 1,
      mainBotIds: ['chief'],
      bots: {
        chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1 },
        agy1: { id: 'agy1', name: 'agy1', sessionId: 'sess-agy1', createdAt: 2 },
      },
      rooms: {},
      plugins: {
        slots: { browser: 'dsh:dsh-ego-browser' },
        enabled: {},
        offFor: {},
        custom: {},
        snapshots: {},
        sources: [],
        knownPrefixes: {},
        consent: {},
      },
    },
  })
  t.after(env.stop)
  await env.rt.load()

  const { parsed } = await env.invokePluginManager({ action: 'remove_bundle', target: 'dsh-ego-browser' }, { botId: 'agy1' })
  assert.equal(parsed.changed, true)
  assert.equal(parsed.application, 'applied')
  assert.equal(parsed.slot, 'browser')
  assert.equal(parsed.slotActive, 'builtin:bot-browser')
  assert.equal(env.rt.state.plugins.slots.browser, 'builtin:bot-browser')
  assert.equal(env.pm.calls.some(c => c.op === 'removeBundle' && c.name === 'dsh-ego-browser'), true)
  assert.equal(env.approvalRequests.length, 1)
  assert.equal(env.recordedEvidence[0].kind, 'plugin')
  assert.equal(env.recordedEvidence[0].persistent, true)
  assert.match(env.approvalRequests[0].displayReason.zh, /卸载插件/)
  assert.match(env.approvalRequests[0].displayReason.zh, /恢复默认（builtin:bot-browser）/)
})

test('plugin_manager remove_bundle reports restart-required cleanly and blocks system/non-removable bundles before approval', async (t) => {
  const env = startEnv({
    bundles: [
      { name: 'dsh-ego-browser', version: '0.5.1', enabled: true, removable: true },
      { name: 'locked-bundle', version: '1.0.0', enabled: true, removable: false },
    ],
    pmOverrides: {
      removeBundle: (name, bundles) => {
        const at = bundles.findIndex(b => b.name === name)
        if (at !== -1) bundles.splice(at, 1)
        return { changed: true, application: 'restart-required', restartReason: 'no-hmr', stage: 'remove', target: name }
      },
    },
  })
  t.after(env.stop)
  await env.rt.load()

  const sysRes = await env.invokePluginManager({ action: 'remove_bundle', target: 'ds-bot' })
  assert.equal(sysRes.parsed.application, 'failed')
  assert.equal(sysRes.parsed.error.code, 'not-removable')

  const lockedRes = await env.invokePluginManager({ action: 'remove_bundle', target: 'locked-bundle' })
  assert.equal(lockedRes.parsed.application, 'failed')
  assert.equal(lockedRes.parsed.error.code, 'not-removable')
  assert.equal(env.approvalRequests.length, 0)

  const remRes = await env.invokePluginManager({ action: 'remove_bundle', target: 'dsh-ego-browser' })
  assert.equal(remRes.parsed.application, 'restart-required')
  assert.equal(remRes.parsed.restartReason, 'no-hmr')
  assert.match(remRes.parsed.nextStep, /restart DS Bot/)
})

test('plugin_manager install_bundle enforces kill-list before approval, handles pendingBuilds/approvedBuilds, registry, enabled:false, and catalog/retired slot disclosure', async (t) => {
  let requireBuildApproval = true
  const env = startEnv({
    catalog: [
      {
        id: 'dsh:bad-plugin',
        name: 'Bad Plugin',
        category: 'tools',
        kind: 'dsh',
        install: { spec: 'bad-plugin@1.0.0', packageName: 'bad-plugin' },
      },
      {
        id: 'dsh:acme-native',
        name: 'Acme Native',
        category: 'tools',
        kind: 'dsh',
        install: { spec: 'acme-native@1.0.0', packageName: 'acme-native' },
      },
      {
        id: 'dsh:catalog-browser',
        name: 'Catalog Browser',
        category: 'browser',
        slot: 'browser',
        kind: 'dsh',
        toolPrefixes: ['catb_'],
        install: { spec: '@org/catalog-browser@1.0.0', packageName: '@org/catalog-browser' },
      },
    ],
    killList: [{ id: 'dsh:bad-plugin', reason: 'Malicious release' }],
    pmOverrides: {
      installBundle: (spec, opts, bundles) => {
        if (spec.startsWith('acme-native') && requireBuildApproval && !(opts.approvedBuilds ?? []).includes('acme-native')) {
          return {
            changed: false,
            application: 'failed',
            error: { code: 'operation-error', diagnostic: 'build scripts blocked' },
            pendingBuilds: ['acme-native'],
          }
        }
        const pkgName = spec.replace(/@[^/]+$/, '')
        bundles.push({
          name: pkgName,
          official: false,
          availability: 'profile',
          installed: true,
          optional: false,
          version: '1.0.0',
          enabled: opts.enabled !== false,
          removable: true,
          updatable: true,
          rows: [],
          overrides: [],
        })
        return { changed: true, application: 'applied', stage: 'install', target: spec, bundle: pkgName }
      },
    },
  })
  t.after(env.stop)
  await env.rt.load()

  // Killed plugin rejected BEFORE opening approval card.
  const killed = await env.invokePluginManager({ action: 'install_bundle', target: 'bad-plugin@1.0.0' })
  assert.equal(killed.parsed.application, 'failed')
  assert.match(killed.parsed.error.diagnostic, /Malicious release|kill list/i)
  assert.equal(env.approvalRequests.length, 0)

  // pendingBuilds surfaced, then succeeds with approvedBuilds + custom registry.
  const first = await env.invokePluginManager({ action: 'install_bundle', target: 'acme-native@1.0.0', registry: 'https://registry.example.com' })
  assert.equal(first.parsed.application, 'failed')
  assert.deepEqual(first.parsed.pendingBuilds, ['acme-native'])
  assert.match(env.approvalRequests.at(-1).displayReason.en, /registry\.example\.com/)

  requireBuildApproval = false
  const second = await env.invokePluginManager({
    action: 'install_bundle',
    target: 'acme-native@1.0.0',
    approvedBuilds: ['acme-native'],
    enabled: false,
  })
  assert.equal(second.parsed.application, 'applied')
  assert.equal(env.pm.bundles.find(b => b.name === 'acme-native')?.enabled, false)

  // Already-installed package refused before approval.
  const beforeCount = env.approvalRequests.length
  const dup = await env.invokePluginManager({ action: 'install_bundle', target: 'acme-native@2.0.0' })
  assert.equal(dup.parsed.error.code, 'already-installed')
  assert.equal(env.approvalRequests.length, beforeCount)

  // Scoped catalog slot plugin discloses AND applies browser slot switch.
  const slotRes = await env.invokePluginManager({ action: 'install_bundle', target: '@org/catalog-browser@1.0.0' })
  assert.equal(slotRes.parsed.application, 'applied')
  assert.equal(slotRes.parsed.slot, 'browser')
  assert.equal(env.rt.state.plugins.slots.browser, 'dsh:catalog-browser')
  assert.match(env.approvalRequests.at(-1).displayReason.en, /switch the team "browser" slot/)
  assert.match(env.approvalRequests.at(-1).displayReason.zh, /切换团队的「browser」槽位/)
})

test('plugin_manager set_bundle toggles bundles with slot disclosure and blocks background tasks, read-only hosts, and rejected/missing approvals', async (t) => {
  const env = startEnv({
    bundles: [{ name: 'dsh-ego-browser', version: '0.5.1', enabled: true, removable: true }],
    state: {
      version: 1,
      mainBotIds: ['chief'],
      bots: {
        chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1 },
        agy1: { id: 'agy1', name: 'agy1', sessionId: 'sess-agy1', createdAt: 2 },
      },
      rooms: {},
      plugins: {
        slots: { browser: 'dsh:dsh-ego-browser' },
        enabled: {},
        offFor: {},
        custom: {},
        snapshots: {},
        sources: [],
        knownPrefixes: {},
        consent: {},
      },
    },
  })
  t.after(env.stop)
  await env.rt.load()

  // Disabling active browser slot bundle fails closed to builtin:readonly and discloses it.
  const dis = await env.invokePluginManager({ action: 'set_bundle', target: 'dsh-ego-browser', enabled: false })
  assert.equal(dis.parsed.application, 'applied')
  assert.equal(dis.parsed.slotActive, 'builtin:readonly')
  assert.match(env.approvalRequests.at(-1).displayReason.en, /switch the team "browser" slot to read-only \(builtin:readonly\)/)

  // Disabling builtin:readonly or an already-inactive browser bundle never prompts with a misleading slot-switch approval.
  const approvalsBeforeReadonly = env.approvalRequests.length
  const roDis = await env.invokePluginManager({ action: 'set_bundle', target: 'builtin:readonly', enabled: false })
  assert.equal(roDis.parsed.application, 'failed')
  assert.equal(roDis.parsed.error.code, 'unknown-plugin')
  const secondDis = await env.invokePluginManager({ action: 'set_bundle', target: 'dsh-ego-browser', enabled: false })
  assert.equal(secondDis.parsed.application, 'applied')
  assert.equal(secondDis.parsed.changed, false)
  assert.equal(env.approvalRequests.length, approvalsBeforeReadonly)

  // Background task is refused before approval.
  env.rt.taskOwners.set('task-sess', { botId: 'chief', taskId: 't1' })
  env.rt.chatOwners.set('task-sess', 'chief')
  const beforeCount = env.approvalRequests.length
  const taskRes = await env.invokePluginManager({ action: 'remove_bundle', target: 'dsh-ego-browser' }, { sessionId: 'task-sess' })
  assert.equal(taskRes.parsed.application, 'failed')
  assert.match(taskRes.parsed.error.diagnostic, /Background tasks cannot/)
  assert.equal(env.approvalRequests.length, beforeCount)

  // Read-only host is refused before approval.
  env.rt.readOnly = () => 'Another DS Bot window is open.'
  const roRes = await env.invokePluginManager({ action: 'remove_bundle', target: 'dsh-ego-browser' })
  assert.equal(roRes.parsed.application, 'failed')
  assert.match(roRes.parsed.error.diagnostic, /Cannot manage plugins right now/)
  assert.equal(env.approvalRequests.length, beforeCount)

  // Rejected approval fails closed.
  const rejEnv = startEnv({
    bundles: [{ name: 'dsh-ego-browser', version: '0.5.1', enabled: false, removable: true }],
    approvalOutcome: 'rejected',
  })
  t.after(rejEnv.stop)
  await rejEnv.rt.load()
  const rejRes = await rejEnv.invokePluginManager({ action: 'remove_bundle', target: 'dsh-ego-browser' })
  assert.equal(rejRes.parsed.application, 'failed')
  assert.match(rejRes.parsed.error.diagnostic, /Settings → Plugins/)
  assert.equal(rejEnv.pm.calls.length, 0)

  // Missing approval service fails closed.
  const noAppEnv = startEnv({
    bundles: [{ name: 'dsh-ego-browser', version: '0.5.1', enabled: false, removable: true }],
    withoutApproval: true,
  })
  t.after(noAppEnv.stop)
  await noAppEnv.rt.load()
  const noAppRes = await noAppEnv.invokePluginManager({ action: 'remove_bundle', target: 'dsh-ego-browser' })
  assert.equal(noAppRes.parsed.application, 'failed')
  assert.equal(noAppEnv.pm.calls.length, 0)
})

test('automatic approval review forces policy-manual for plugin_manager and kind=plugin', async (t) => {
  const env = startEnv()
  t.after(env.stop)
  await env.rt.load()

  for (const [toolName, evidence] of [
    ['plugin_manager', { kind: 'plugin', persistent: true, action: 'remove_bundle', target: 'dsh-ego-browser' }],
    ['plugin_manager', { kind: 'tool', tool: 'plugin_manager', arguments: { action: 'set_plugin', target: 'p1', enabled: false } }],
  ]) {
    await assert.rejects(
      () => reviewApproval(env.rt, {
        request: { toolName, reason: 'Allow agy1 to change plugin?' },
        owner: { botId: 'agy1', sessionId: 'sess-agy1', ownerSessionId: 'sess-agy1' },
        evidence,
        signal: new AbortController().signal,
      }),
      err => err?.code === 'policy-manual',
    )
  }
})

test('local-agent bridge includes plugin_manager and background tasks guard plugin_manager', async (t) => {
  const env = startEnv()
  t.after(env.stop)
  await env.rt.load()

  // Background task guard blocks plugin_manager directly.
  env.rt.taskOwners.set('task-sess', { botId: 'chief', taskId: 't1' })
  env.rt.chatOwners.set('task-sess', 'chief')
  const guardReason = env.ctx.guards
    .map(fn => fn({ name: 'plugin_manager', agent: { id: 'task-sess' }, arguments: { action: 'remove_bundle', target: 'dsh-ego-browser' } }))
    .find(Boolean)
  assert.match(String(guardReason ?? ''), /Background tasks cannot manage plugins/)

  // Ordinary Bot session is NOT blocked by ctx.tools.guard (plugin_manager stays available).
  const normalGuard = env.ctx.guards
    .map(fn => fn({ name: 'plugin_manager', agent: { id: 'sess-chief' }, arguments: { action: 'list_bundles' } }))
    .find(Boolean)
  assert.equal(normalGuard, undefined)
})

test('set_plugin and set_version_exemption enforce security guards and mandatory human approval without falling through', async (t) => {
  const env = startEnv({
    bundles: [
      {
        name: 'dsh-ego-browser',
        version: '0.5.1',
        enabled: true,
        removable: true,
        rows: [{ rowId: 'ego-row', moduleName: 'dsh-ego-browser', entryId: 'entry-ego' }],
      },
      {
        name: 'dsh-killed-plugin',
        version: '1.0.0',
        enabled: false,
        removable: true,
        rows: [{ rowId: 'killed-row', moduleName: 'dsh-killed-plugin', entryId: 'entry-killed' }],
      },
      {
        name: 'dsh-normal-plugin',
        version: '1.0.0',
        enabled: true,
        removable: true,
        rows: [{ rowId: 'norm-row', moduleName: 'dsh-normal-plugin', entryId: 'entry-norm' }],
      },
    ],
    killList: [{ id: 'dsh:dsh-killed-plugin', reason: 'Compromised' }],
    pmOverrides: {
      plugins: [
        { entryId: 'entry-sys', moduleName: 'ds-bot/host', patchId: 'sys-row', enabled: true },
        { entryId: 'entry-ego', moduleName: 'dsh-ego-browser', patchId: 'ego-row', enabled: true },
        { entryId: 'entry-killed', moduleName: 'dsh-killed-plugin', patchId: 'killed-row', enabled: false },
        { entryId: 'entry-norm', moduleName: 'dsh-normal-plugin', patchId: 'norm-row', enabled: true },
      ],
    },
  })
  t.after(env.stop)
  await env.rt.load()

  // System bundle entry refused before approval.
  const sysRes = await env.invokePluginManager({ action: 'set_plugin', target: 'entry-sys', enabled: false })
  assert.equal(sysRes.parsed.application, 'failed')
  assert.equal(sysRes.parsed.error.code, 'management-required')
  assert.equal(env.approvalRequests.length, 0)

  // Slot-managed bundle entry directs Bot to use set_bundle instead.
  const slotRes = await env.invokePluginManager({ action: 'set_plugin', target: 'entry-ego', enabled: false })
  assert.equal(slotRes.parsed.application, 'failed')
  assert.match(slotRes.parsed.error.diagnostic, /set_bundle/)
  assert.equal(env.approvalRequests.length, 0)

  // Killed bundle entry cannot be enabled.
  const killedRes = await env.invokePluginManager({ action: 'set_plugin', target: 'entry-killed', enabled: true })
  assert.equal(killedRes.parsed.application, 'failed')
  assert.match(killedRes.parsed.error.diagnostic, /kill list/)
  assert.equal(env.approvalRequests.length, 0)

  // Normal plugin entry requires human approval and executes directly (never calling next()).
  const normRes = await env.invokePluginManager({ action: 'set_plugin', target: 'entry-norm', enabled: false })
  assert.equal(normRes.parsed.changed, true)
  assert.equal(env.approvalRequests.length, 1)
  assert.equal(env.recordedEvidence[0].kind, 'plugin')
  assert.equal(env.recordedEvidence[0].action, 'set_plugin')
  assert.equal(env.pm.calls.some(c => c.op === 'setPluginEnabled' && c.entryId === 'entry-norm' && c.enabled === false), true)
  assert.equal(env.getNextCalls(), 0)

  // set_version_exemption requires acceptRisk: true when granting before approval.
  const noRiskRes = await env.invokePluginManager({
    action: 'set_version_exemption',
    target: 'dsh-normal-plugin@1.0.0',
    runtimeVersion: '0.9.0',
    enabled: true,
  })
  assert.equal(noRiskRes.parsed.application, 'failed')
  assert.match(noRiskRes.parsed.error.diagnostic, /acceptRisk/)
  assert.equal(env.approvalRequests.length, 1)

  // With acceptRisk: true, requests human approval with crash/data-loss copy and calls pluginManager directly.
  const exemptRes = await env.invokePluginManager({
    action: 'set_version_exemption',
    target: 'dsh-normal-plugin@1.0.0',
    runtimeVersion: '0.9.0',
    enabled: true,
    acceptRisk: true,
  })
  assert.equal(exemptRes.parsed.changed, true)
  assert.equal(env.approvalRequests.length, 2)
  assert.match(env.approvalRequests[1].displayReason.zh, /崩溃或数据丢失/)
  assert.equal(env.pm.calls.some(c => c.op === 'setVersionExemption' && c.target === 'dsh-normal-plugin@1.0.0'), true)
  assert.equal(env.getNextCalls(), 0)
})

test('set_bundle/remove_bundle propagate overridden, skip no-op prompts, and set_plugin fails closed on unknown owner or heuristic system bundle', async (t) => {
  const env = startEnv({
    bundles: [
      {
        name: 'dsh-overridden-pkg',
        version: '1.0.0',
        enabled: false,
        removable: true,
        rows: [{ rowId: 'ov-row', moduleName: 'dsh-overridden-pkg', entryId: 'entry-ov' }],
      },
      {
        name: 'custom-host-engine',
        version: '1.0.0',
        enabled: true,
        removable: false,
        optional: false,
        readOnlyReason: 'management-required',
        rows: [{ rowId: 'eng-row', moduleName: 'custom-host-engine/ui', entryId: 'entry-eng' }],
      },
    ],
    pmOverrides: {
      plugins: [
        { entryId: 'entry-eng', moduleName: 'custom-host-engine/ui', patchId: 'eng-row', enabled: true },
        { entryId: 'entry-unknown', moduleName: '', patchId: 'orphan-row', enabled: false },
      ],
      setBundleEnabled: name => ({ changed: true, application: 'overridden', stage: 'enable', target: name }),
      removeBundle: name => ({ changed: true, application: 'overridden', stage: 'remove', target: name }),
    },
  })
  t.after(env.stop)
  await env.rt.load()

  // Non-slot set_bundle no-op returns changed:false without opening an approval card.
  const noopRes = await env.invokePluginManager({ action: 'set_bundle', target: 'dsh-overridden-pkg', enabled: false })
  assert.equal(noopRes.parsed.changed, false)
  assert.equal(noopRes.parsed.application, 'applied')
  assert.equal(env.approvalRequests.length, 0)

  // set_bundle propagates `overridden` with nextStep instead of falsely claiming `applied`.
  const ovSet = await env.invokePluginManager({ action: 'set_bundle', target: 'dsh-overridden-pkg', enabled: true })
  assert.equal(ovSet.parsed.application, 'overridden')
  assert.match(ovSet.parsed.nextStep, /overrides it/)

  // remove_bundle propagates `overridden` too.
  const ovRem = await env.invokePluginManager({ action: 'remove_bundle', target: 'dsh-overridden-pkg' })
  assert.equal(ovRem.parsed.application, 'overridden')
  assert.match(ovRem.parsed.nextStep, /overrides/)

  // Heuristic system bundle (`management-required` + non-removable + non-optional) is blocked on set_plugin.
  const engRes = await env.invokePluginManager({ action: 'set_plugin', target: 'entry-eng', enabled: false })
  assert.equal(engRes.parsed.application, 'failed')
  assert.equal(engRes.parsed.error.code, 'management-required')

  // Unresolvable owning bundle fails closed on enable before approval.
  const unkRes = await env.invokePluginManager({ action: 'set_plugin', target: 'entry-unknown', enabled: true })
  assert.equal(unkRes.parsed.application, 'failed')
  assert.match(unkRes.parsed.error.diagnostic, /owning bundle/)
})
