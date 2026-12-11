import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

function startRuntime({ state, config = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-2929-'))
  if (state) writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const ctx = fakeContext({ services: {} })
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => register(options)
  const rt = createRuntime(ctx, { home, pluginFetch: async () => { throw new Error('offline in test') }, ...config })
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, rt, stop, home }
}

// A read-only host must not mount synchronously: the saved target is not known yet, and every
// async mount path checks the same guard.
test('a read-only host does not mount the browser slot synchronously (#2929)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-2929-ro-'))
  // A lock another process holds, so this host is read-only.
  writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other' }))
  const ctx = fakeContext({ services: {} })
  const rt = createRuntime(ctx, { home, pluginFetch: async () => { throw new Error('offline in test') } })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  assert.notEqual(rt.readOnly(), undefined, 'the fixture really is read-only')
  assert.equal(rt.plugins.getActiveMount('slot:browser'), null, 'nothing was mounted past the read-only guard')
})

// A bundle target needs the catalog a full pass refreshes; reconciling it alone would call an
// installed bundle unavailable and fall back, so this change leaves it to the full store sync.
test('a saved bundle target is left to the full store sync (#2929)', async (t) => {
  const { rt, stop } = startRuntime({ state: { version: 1, bots: {}, plugins: { slots: { browser: 'dsh:some-bundle' } } } })
  t.after(stop)
  await rt.load()
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(rt.plugins.desiredSlotTarget('browser'), 'dsh:some-bundle', 'the saved target is still what the slot wants')
  assert.equal(rt.plugins.getActiveMount('slot:browser'), null, 'and this change does not try to mount it alone')
})

// The same gap on the other side: a legacy config names one target, the store saved another. The
// synchronous pre-mount only handles the case where the two agree, and the startup sync is gone by
// then, so the saved target has to be reconciled the same way.
test('a saved slot that differs from the legacy config still comes back (#2929)', async (t) => {
  const { rt, stop } = startRuntime({
    state: { version: 1, bots: {}, plugins: { slots: { browser: 'builtin:refs' } } },
    config: { browserPlugin: 'script' },
  })
  t.after(stop)
  await rt.load()
  for (let i = 0; i < 100 && rt.plugins.getActiveMount('slot:browser') === null; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const active = rt.plugins.getActiveMount('slot:browser')
  assert.equal(rt.plugins.desiredSlotTarget('browser'), 'builtin:refs', 'the saved target wins over the legacy config')
  assert.equal(active?.slotTargetId, 'builtin:refs', 'and it is mounted, not left empty')
})

test('a saved builtin:refs browser slot survives a restart (#2929)', async (t) => {
  const { rt, stop } = startRuntime({ state: { version: 1, bots: {}, plugins: { slots: { browser: 'builtin:refs' } } } })
  t.after(stop)
  await rt.load()
  for (let i = 0; i < 100 && rt.plugins.getActiveMount('slot:browser') === null; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const active = rt.plugins.getActiveMount('slot:browser')
  assert.equal(rt.plugins.desiredSlotTarget('browser'), 'builtin:refs', 'the saved target is what the slot wants')
  assert.equal(active?.slotTargetId, 'builtin:refs', 'and a restart mounts it instead of falling back')
})

// A reconcile that leaves the slot without what it saved used to be silent, and the panel's
// `getActive()` default made an empty slot read as "read-only browser in use". One line names
// wanted / before / after, so the next report starts from facts.
test('a slot reconcile that does not land what was saved says so (#2929)', async (t) => {
  const { rt, stop } = startRuntime({ state: { version: 1, bots: {}, plugins: { slots: { browser: 'builtin:does-not-exist' } } } })
  t.after(stop)
  const warnings = []
  rt.warn = (template, ...args) => {
    let i = 0
    warnings.push(String(template).replace(/%s/g, () => String(args[i++])))
  }
  await rt.load()
  warnings.length = 0
  await rt.plugins.reconcileSlot('browser')
  const line = warnings.find(entry => entry.includes('plugin slot browser reconciled'))
  assert.ok(line, 'the reconcile reports what it wanted and what it got')
  assert.match(line, /wanted builtin:does-not-exist/)
  assert.match(line, /before /)
  assert.match(line, /after /)
})

// The same line must stay quiet when the slot already holds what it wants, or every pass would
// print it.
test('a slot reconcile that lands the saved target stays quiet (#2929)', async (t) => {
  const { rt, stop } = startRuntime({ state: { version: 1, bots: {}, plugins: { slots: { browser: 'builtin:refs' } } } })
  t.after(stop)
  const warnings = []
  rt.warn = (template, ...args) => {
    let i = 0
    warnings.push(String(template).replace(/%s/g, () => String(args[i++])))
  }
  await rt.load()
  for (let i = 0; i < 100 && rt.plugins.getActiveMount('slot:browser') === null; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(rt.plugins.getActiveMount('slot:browser')?.slotTargetId, 'builtin:refs')
  warnings.length = 0
  await rt.plugins.reconcileSlot('browser')
  assert.deepEqual(warnings.filter(entry => entry.includes('plugin slot browser reconciled')), [], 'nothing moved, so nothing is logged')
})

// A read-only host mounts nothing on purpose; logging that as a failed reconcile would make the
// real "saved a target, got nothing" signature unrecognisable.
test('a read-only host does not log a reconcile it never ran (#2929)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-2929-ro-log-'))
  writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other' }))
  const ctx = fakeContext({ services: {} })
  const rt = createRuntime(ctx, { home, pluginFetch: async () => { throw new Error('offline in test') } })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const warnings = []
  rt.warn = (template, ...args) => {
    let i = 0
    warnings.push(String(template).replace(/%s/g, () => String(args[i++])))
  }
  await rt.load()
  await rt.plugins.reconcileSlot('browser')
  assert.deepEqual(warnings.filter(entry => entry.includes('plugin slot browser reconciled')), [], 'a read-only host stays quiet')
})
