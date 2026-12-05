import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { probeAntigravityQuota } from '../src/host/local-agents/quota.js'

function fakeAgy(t, body) {
  const dir = mkdtempSync(join(tmpdir(), 'dsbot-quota-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const script = join(dir, 'agy.mjs')
  writeFileSync(script, `#!/usr/bin/env node
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
assert.deepEqual(process.argv.slice(2), ['-p', '/usage', '--output-format', 'json'])
${body}
`, { mode: 0o755 })
  if (process.platform !== 'win32') return { dir, path: script }
  const path = `${script}.cmd`
  writeFileSync(path, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`)
  return { dir, path }
}

test('Antigravity quota keeps real zero distinct from disabled and unknown windows', async t => {
  const reset = '2026-12-01T08:00:00Z'
  const resp = {
    conversation_id: '', num_turns: 0,
    command: { data: { groups: [
      { label: 'Weekly', description: 'Models', window: 'weekly', remaining_fraction: 0, reset_time: reset },
      { label: 'Short', window: '5h', remaining_fraction: 0.5, reset_time: '1970-01-01T00:00:00Z', disabled: true },
      { window: '5h', remaining_fraction: null, reset_time: 0 },
      { window: '5h', remaining_fraction: '0.5', reset_time: 'invalid' },
      { window: 'weekly', remaining_fraction: 2, reset_time: '1969-12-31T23:59:59Z' },
    ] } },
  }
  const { path } = fakeAgy(t, `console.log(JSON.stringify(${JSON.stringify(resp)}))`)
  const view = await probeAntigravityQuota(path)
  assert.equal(view.status, 'ok')
  assert.deepEqual(view.groups[0], {
    label: 'Weekly', description: 'Models',
    windows: [{ window: 'weekly', remainingFraction: 0, resetAt: Date.parse(reset), disabled: false }],
  })
  assert.deepEqual(view.groups[1], {
    label: 'Short', description: null,
    windows: [{ window: '5h', remainingFraction: null, resetAt: null, disabled: true }],
  })
  for (const group of view.groups.slice(2)) {
    assert.equal(group.windows[0].remainingFraction, null)
    assert.equal(group.windows[0].resetAt, null)
    assert.equal(group.windows[0].disabled, false)
  }
})

test('Antigravity quota puts weekly and five-hour windows in the same model group', async t => {
  const fixture = readFileSync(new URL('./fixtures/antigravity-quota.json', import.meta.url), 'utf8')
  const { path } = fakeAgy(t, `console.log(${JSON.stringify(fixture)})`)
  assert.deepEqual(await probeAntigravityQuota(path), {
    status: 'ok',
    groups: [
      { label: 'Gemini Pro', description: 'Pro models', windows: [
        { window: 'weekly', remainingFraction: 0, resetAt: Date.parse('2026-12-08T08:00:00Z'), disabled: false },
        { window: '5h', remainingFraction: null, resetAt: null, disabled: true },
      ] },
      { label: 'Gemini Flash', description: 'Flash models', windows: [
        { window: '5h', remainingFraction: 0.75, resetAt: null, disabled: false },
      ] },
    ],
  })
})

test('Antigravity quota keeps nested groups separate from each other and flat entries', async t => {
  const reset = '2030-06-01T12:00:00Z'
  const groups = [
    { name: 'Example', description: 'First plan', buckets: [
      { window: 'weekly', remaining_fraction: 0, reset_time: reset },
      { window: '5h', disabled: true, remaining_fraction: 0.5 },
    ] },
    { label: 'Example', window: 'weekly', remaining_fraction: 1 },
    { name: 'Example', description: 'Second plan', buckets: [
      { window: '5h', remaining_fraction: 0.25, reset_time: '1970-01-01T00:00:00Z' },
    ] },
    { label: 'Example', description: 'Legacy plan', window: '5h' },
  ]
  const { path } = fakeAgy(t, `console.log(JSON.stringify(${JSON.stringify({ command: { data: { groups } } })}))`)
  assert.deepEqual(await probeAntigravityQuota(path), {
    status: 'ok',
    groups: [
      { label: 'Example', description: 'First plan', windows: [
        { window: 'weekly', remainingFraction: 0, resetAt: Date.parse(reset), disabled: false },
        { window: '5h', remainingFraction: null, resetAt: null, disabled: true },
      ] },
      { label: 'Example', description: 'Legacy plan', windows: [
        { window: 'weekly', remainingFraction: 1, resetAt: null, disabled: false },
        { window: '5h', remainingFraction: null, resetAt: null, disabled: false },
      ] },
      { label: 'Example', description: 'Second plan', windows: [
        { window: '5h', remainingFraction: 0.25, resetAt: null, disabled: false },
      ] },
    ],
  })
})

test('Antigravity quota rejects malformed buckets even when the group has a window', async t => {
  for (const buckets of [null, {}, [{ window: 'weekly' }, { window: ' ' }]]) {
    const groups = [{ name: 'Example', window: '5h', buckets }]
    const { path } = fakeAgy(t, `console.log(JSON.stringify(${JSON.stringify({ command: { data: { groups } } })}))`)
    assert.deepEqual(await probeAntigravityQuota(path), { status: 'error', error: 'invalid-response' })
  }
})

test('Antigravity quota does not return raw CLI output on failure', async t => {
  const invalid = fakeAgy(t, 'console.log("not a quota response")')
  const failed = fakeAgy(t, 'console.error("raw CLI error"); process.exit(1)')
  assert.deepEqual(await probeAntigravityQuota(invalid.path), { status: 'error', error: 'invalid-response' })
  assert.deepEqual(await probeAntigravityQuota(failed.path), { status: 'error', error: 'probe-failed' })
})

test('Antigravity quota times out and reaps the CLI', async t => {
  const { dir, path } = fakeAgy(t, `writeFileSync(new URL('./pid', import.meta.url), String(process.pid))
process.on('SIGTERM', () => {})
setInterval(() => {}, 1000)`)
  assert.deepEqual(await probeAntigravityQuota(path, { timeoutMs: 2000 }), { status: 'error', error: 'timeout' })
  const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'))
  // On Windows the timeout can return while taskkill is still reaping the CLI.
  await t.waitFor(
    () => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `CLI PID ${pid} should have exited`),
    { timeout: 5_000 },
  )
})
