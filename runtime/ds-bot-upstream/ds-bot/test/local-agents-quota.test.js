import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  QuotaProbes,
  parseClaudeRateLimitEvent,
  parseClaudeUsageResponse,
  parseCodexRateLimits,
  probeAntigravityQuota,
  probeClaudeQuota,
  probeCodexQuota,
  probeGrokQuota,
  resetQuotaLatches,
} from '../src/host/local-agents/quota.js'

function fakeCli(t, name, body) {
  const dir = mkdtempSync(join(tmpdir(), `dsbot-quota-${name}-`))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const script = join(dir, `${name}.mjs`)
  writeFileSync(script, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 })
  if (process.platform !== 'win32') return { dir, path: script }
  const path = `${script}.cmd`
  writeFileSync(path, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`)
  return { dir, path }
}

function fakeAgy(t, body) {
  return fakeCli(t, 'agy', `import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
assert.deepEqual(process.argv.slice(2), ['-p', '/usage', '--output-format', 'json'])
assert.equal(process.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true')
${body}`)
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
    source: 'cli',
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

test('Antigravity >= 1.5.22 prefers `usage --json` and never falls back to `-p /usage` on unknown command', async t => {
  t.after(() => resetQuotaLatches())
  const resp = {
    status: 'SUCCESS',
    command: { name: 'usage', data: { groups: [{ name: 'Gemini', buckets: [{ window: '5h', remaining_fraction: 0.8 }] }] } },
  }
  const { path } = fakeCli(t, 'agy-sub', `import assert from 'node:assert/strict'
assert.deepEqual(process.argv.slice(2), ['usage', '--json'])
console.log(JSON.stringify(${JSON.stringify(resp)}))`)
  const view = await probeAntigravityQuota(path, { version: 'agy 1.5.22' })
  assert.equal(view.status, 'ok')
  assert.equal(view.groups[0].windows[0].remainingFraction, 0.8)

  const unknown = fakeCli(t, 'agy-unknown', `import { appendFileSync } from 'node:fs'
appendFileSync(new URL('./calls', import.meta.url), process.argv.slice(2).join(' ') + '\\n')
console.error('error: unexpected argument "usage"')
process.exit(2)`)
  assert.deepEqual(await probeAntigravityQuota(unknown.path, { version: 'agy 1.5.22' }), { status: 'unsupported', unsupportedReason: 'version' })
  assert.deepEqual(await probeAntigravityQuota(unknown.path, { version: 'agy 1.5.22' }), { status: 'unsupported', unsupportedReason: 'version' })
  assert.equal(readFileSync(join(unknown.dir, 'calls'), 'utf8').trim(), 'usage --json')
})

test('Antigravity latches unsupported if a CLI turns /usage into a billed model turn', async t => {
  t.after(() => resetQuotaLatches())
  const { dir, path } = fakeCli(t, 'agy-turn', `import { appendFileSync } from 'node:fs'
appendFileSync(new URL('./runs', import.meta.url), '1\\n')
console.log(JSON.stringify({ conversation_id: 'c1', num_turns: 1, response: 'hello' }))`)
  assert.deepEqual(await probeAntigravityQuota(path), { status: 'unsupported', unsupportedReason: 'version' })
  assert.deepEqual(await probeAntigravityQuota(path), { status: 'unsupported', unsupportedReason: 'version' })
  assert.equal(readFileSync(join(dir, 'runs'), 'utf8').trim().split('\n').length, 1)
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
    source: 'cli',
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

test('Codex quota parser maps primary/secondary windows and ignores non-main sub-limits', () => {
  const res = parseCodexRateLimits({
    rateLimits: {
      limitId: 'codex_spark',
      primary: { usedPercent: 90, windowDurationMins: 300, resetsAt: 1_796_000_000 },
    },
    rateLimitsByLimitId: {
      codex_spark: { limitId: 'codex_spark', primary: { usedPercent: 90, windowDurationMins: 300 } },
      codex: {
        limitId: 'codex',
        planType: 'plus',
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_796_000_000 },
        secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: 1_796_500_000 },
      },
    },
  })
  assert.equal(res.status, 'ok')
  assert.equal(res.planType, 'plus')
  assert.deepEqual(res.groups, [{
    label: null,
    description: null,
    windows: [
      { window: '5h', remainingFraction: 0.75, resetAt: 1_796_000_000_000, disabled: false },
      { window: 'weekly', remainingFraction: 0.4, resetAt: 1_796_500_000_000, disabled: false },
    ],
  }])
  assert.equal(parseCodexRateLimits({ limitId: 'codex_spark', primary: { usedPercent: 80 } }, { ignoreNonMain: true }), null)

  // Arbitrary windowDurationMins preserve actual duration instead of forcing `5h`.
  const customDur = parseCodexRateLimits({
    rateLimits: {
      limitId: 'codex',
      primary: { usedPercent: 10, windowDurationMins: 60 },
      secondary: { usedPercent: 20, windowDurationMins: 1440 },
    },
  })
  assert.deepEqual(customDur.groups[0].windows.map(w => w.window), ['1h', '1d'])
})

test('Codex quota probe speaks read-only app-server RPC and reuses live peer first', async t => {
  const live = await probeCodexQuota('/nonexistent', {
    readLive: async () => ({
      rateLimits: { limitId: 'codex', planType: 'team', primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1_796_000_000 } },
    }),
  })
  assert.equal(live.status, 'ok')
  assert.equal(live.planType, 'team')
  assert.equal(live.groups[0].windows[0].remainingFraction, 0.9)

  const { dir, path } = fakeCli(t, 'codex', `import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
assert.deepEqual(process.argv.slice(2), ['-c', 'approval_policy=never', '-c', 'features.plugins=false', 'app-server', '--listen', 'stdio://'])
writeFileSync(new URL('./codex-home', import.meta.url), process.env.CODEX_HOME ?? '')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }))
  else if (msg.method === 'account/rateLimits/read') {
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { rateLimits: { limitId: 'codex', planType: 'plus', primary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1_796_890_527 } } },
    }))
  }
})`)
  const cold = await probeCodexQuota(path, { env: { CODEX_HOME: '/tmp/custom-codex' } })
  assert.equal(cold.status, 'ok')
  assert.equal(cold.planType, 'plus')
  assert.deepEqual(cold.groups[0].windows, [
    { window: 'weekly', remainingFraction: 0.6, resetAt: 1_796_890_527_000, disabled: false },
  ])
  assert.equal(readFileSync(join(dir, 'codex-home'), 'utf8'), '/tmp/custom-codex')
})

test('Claude quota parser and control_request probe map rolling, scoped, spend, and live events', async t => {
  const parsed = parseClaudeUsageResponse({
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 20, resets_at: '2026-12-06T18:00:00Z' },
      seven_day: { utilization: 55, resets_at: '2026-12-12T08:00:00Z' },
      model_scoped: [{ display_name: 'Opus', utilization: 30, resets_at: '2026-12-12T08:00:00Z' }],
      extra_usage: { is_enabled: true, used_credits: 25, monthly_limit: 100 },
    },
  })
  assert.equal(parsed.status, 'ok')
  assert.equal(parsed.groups[0].windows.length, 4)
  assert.equal(parsed.groups[0].windows[0].remainingFraction, 0.8)
  assert.equal(parsed.groups[0].windows[2].label, 'Opus')
  assert.equal(parsed.groups[0].windows[3].label, 'Monthly spend')
  assert.equal(parsed.groups[0].windows[3].remainingFraction, 0.75)

  assert.deepEqual(parseClaudeUsageResponse({ rate_limits_available: false, rate_limits: null }), {
    status: 'unsupported', unsupportedReason: 'api-key',
  })
  assert.deepEqual(parseClaudeUsageResponse({ rate_limits_available: true, rate_limits: null }), {
    status: 'ok', groups: [], source: 'cli',
  })
  const extraWindows = parseClaudeUsageResponse({
    rate_limits_available: true,
    rate_limits: {
      seven_day_opus: { utilization: 10 },
      seven_day_sonnet: { utilization: 25 },
      overage: { utilization: 5 },
    },
  })
  assert.deepEqual(extraWindows.groups[0].windows.map(w => w.label), ['Opus', 'Sonnet', 'Overage'])

  const liveWindows = parseClaudeRateLimitEvent({ rateLimitType: 'five_hour', utilization: 0.35, resetsAt: 1_796_000_000 })
  assert.deepEqual(liveWindows, [{ window: '5h', remainingFraction: 0.65, resetAt: 1_796_000_000_000, disabled: false }])

  // Team/Enterprise unifiedWindows + scoped window types.
  const unifiedLive = parseClaudeRateLimitEvent({
    unifiedWindows: [
      { rateLimitType: 'five_hour', utilization: 0.2, resetsAt: 1_796_000_000 },
      { rateLimitType: 'seven_day_opus', utilization: 0.4, resetsAt: 1_796_500_000 },
      { rateLimitType: 'overage', utilization: 0.1 },
    ],
  })
  assert.equal(unifiedLive.length, 3)
  assert.equal(unifiedLive[1].label, 'Opus')
  assert.equal(unifiedLive[2].label, 'Overage')

  const { path } = fakeCli(t, 'claude', `import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
assert.ok(process.argv.includes('--no-session-persistence'))
assert.ok(process.argv.includes('--strict-mcp-config'))
assert.ok(process.argv.includes('--setting-sources'))
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.request?.subtype === 'initialize') {
    console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } }))
  } else if (msg.request?.subtype === 'get_usage') {
    console.log(JSON.stringify({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: msg.request_id,
        response: { rate_limits_available: true, rate_limits: { five_hour: { utilization: 15, resets_at: '2026-12-06T18:00:00Z' } } },
      },
    }))
  }
})`)
  const probed = await probeClaudeQuota(path)
  assert.equal(probed.status, 'ok')
  assert.equal(probed.groups[0].windows[0].remainingFraction, 0.85)
})

test('Grok quota probe parses usage JSON and latches unsupported subcommands', async t => {
  t.after(() => resetQuotaLatches())
  const okCli = fakeCli(t, 'grok-ok', `console.log(JSON.stringify({ creditUsagePercent: 35, billingPeriodEnd: '2026-12-13T00:00:00Z', subscriptionTier: 'SuperGrok' }))`)
  const res = await probeGrokQuota(okCli.path)
  assert.equal(res.status, 'ok')
  assert.equal(res.planType, 'SuperGrok')
  assert.equal(res.groups[0].windows[0].remainingFraction, 0.65)

  const oldCli = fakeCli(t, 'grok-old', `console.error('error: unknown command "usage"'); process.exit(2)`)
  assert.deepEqual(await probeGrokQuota(oldCli.path), { status: 'unsupported', unsupportedReason: 'version' })
})

test('QuotaProbes keeps last good reading on transient errors, backs off, and accepts live ingestion', async () => {
  let now = 1_000_000
  const probes = new QuotaProbes(() => now)
  const route = 'local-codex-cli'

  const first = await probes.read(route, {
    probe: async () => ({
      status: 'ok',
      planType: 'plus',
      groups: [{ label: null, description: null, windows: [{ window: '5h', remainingFraction: 0.8, resetAt: now + 3_600_000, disabled: false }] }],
    }),
  })
  assert.equal(first.status, 'ok')
  assert.equal(first.stale, undefined)
  assert.equal(probes.peek(route).fetchedAt, now)

  // Transient error on refresh preserves last good data with stale marker.
  now += 70_000
  let probeCalls = 0
  const stale = await probes.read(route, {
    refresh: true,
    probe: async () => { probeCalls += 1; return { status: 'error', error: 'timeout' } },
  })
  assert.equal(stale.status, 'ok')
  assert.equal(stale.stale, true)
  assert.equal(stale.staleError, 'timeout')
  assert.equal(stale.groups[0].windows[0].remainingFraction, 0.8)
  assert.equal(probeCalls, 1)

  // Backoff suppresses automatic re-probe within 60s.
  now += 30_000
  const backedOff = await probes.read(route, {
    probe: async () => { probeCalls += 1; return { status: 'ok', groups: [] } },
  })
  assert.equal(backedOff.stale, true)
  assert.equal(probeCalls, 1)

  // Live session ingestion immediately updates cache and clears stale state.
  now += 5_000
  const live = probes.ingestLive(route, [{ window: '5h', remainingFraction: 0.72, resetAt: now + 3_000_000, disabled: false }])
  assert.equal(live.status, 'ok')
  assert.equal(live.stale, undefined)
  assert.equal(live.source, 'live')
  assert.equal(probes.peek(route).groups[0].windows[0].remainingFraction, 0.72)

  // Live-ingested reading survives an active probe returning api-key (Claude Team/Enterprise),
  // while explicit sign-out still clears it.
  const keptLive = await probes.read(route, {
    refresh: true,
    probe: async () => ({ status: 'unsupported', unsupportedReason: 'api-key' }),
  })
  assert.equal(keptLive.status, 'ok')
  assert.equal(keptLive.source, 'live')
  assert.equal(keptLive.groups[0].windows[0].remainingFraction, 0.72)

  const signedOut = await probes.read(route, {
    refresh: true,
    probe: async () => ({ status: 'unsupported', unsupportedReason: 'not-signed-in' }),
  })
  assert.equal(signedOut.status, 'unsupported')
  assert.equal(signedOut.unsupportedReason, 'not-signed-in')
})

test('probeGrokQuota passes --leader-socket for isolated profiles and fails closed on symlinked socketDir', async (t) => {
  resetQuotaLatches()
  const cli = fakeCli(t, 'grok-isolated', `
    const args = process.argv.slice(2)
    const idx = args.indexOf('--leader-socket')
    if (args[0] !== 'usage' || idx === -1 || !args[idx + 1]?.endsWith('leader.sock') || !args.includes('--json')) {
      process.stderr.write('bad args: ' + JSON.stringify(args))
      process.exit(1)
    }
    process.stdout.write(JSON.stringify({ creditUsagePercent: 25, subscriptionTier: 'supergrok' }))
  `)
  const socketDir = join(cli.dir, 'sock')
  const okResult = await probeGrokQuota(cli.path, { socketDir })
  assert.equal(okResult.status, 'ok')
  assert.equal(okResult.planType, 'supergrok')
  assert.equal(okResult.groups[0].windows[0].remainingFraction, 0.75)

  if (process.platform !== 'win32') {
    const linkDir = join(cli.dir, 'sock-link')
    symlinkSync(socketDir, linkDir)
    const badResult = await probeGrokQuota(cli.path, { socketDir: linkDir })
    assert.equal(badResult.status, 'error')
    assert.equal(badResult.error, 'probe-failed')
  }
})

test('probeGrokQuota with socketDir rejecting flag does not permanently latch the global binary path', async (t) => {
  resetQuotaLatches()
  const cli = fakeCli(t, 'grok-flag-mismatch', `
    const args = process.argv.slice(2)
    if (args.includes('--leader-socket')) {
      process.stderr.write('unknown option --leader-socket\\n')
      process.exit(2)
    }
    process.stdout.write(JSON.stringify({ creditUsagePercent: 10, subscriptionTier: 'supergrok' }))
  `)
  const socketDir = join(cli.dir, 'sock')
  const profileResult = await probeGrokQuota(cli.path, { socketDir })
  assert.equal(profileResult.status, 'unsupported')
  assert.equal(profileResult.unsupportedReason, 'version')

  // Subsequent global probe of the same binary path must still execute and succeed.
  const globalResult = await probeGrokQuota(cli.path)
  assert.equal(globalResult.status, 'ok')
  assert.equal(globalResult.groups[0].windows[0].remainingFraction, 0.9)
})
