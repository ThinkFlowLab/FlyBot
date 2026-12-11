// PR 1a (Issue #2791): tests for the CLI account center — the account base and
// the official guided login flows. What is pinned here follows the group's
// frozen contract of 2026-12-01:
//
//   endpoints   local-agent-accounts (rich desktop view) + login-begin/status/
//               submit/cancel + logout, all with { route } (submit adds { code })
//   remote      every new endpoint is explicitly COMPUTER_ONLY, never TEAM
//   read-only   accounts + login-status are in READS; the write endpoints are not
//   challenge   { flow, url?, userCode?, expiresAt?, acceptsCode, state } — the
//               URL is https or loopback http only; never a token or raw callback
//   accounts    { id, baseRoute, profileId?, isGlobal, label, configDir, refs:
//               { bots, rooms, classic, archived }, loginState, capabilities }
//
// Rows that cannot pass before Leia's backend lands fail against the frozen
// contract by design; each failure names the seam it waits for. No real CLI,
// credential, keychain, network or paid API is involved anywhere.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { ENGINES } from '../src/host/local-agents/engines.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { isComputerOnlyEndpoint, isTeamEndpoint, TEAM_ENDPOINTS, COMPUTER_ONLY_ENDPOINTS } from '../src/shared/remote-endpoints.js'
import { fakeContext } from './fake-ctx.js'

const FIXTURE = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
export const LOGIN_FIXTURES = {
  claude: FIXTURE('fake-claude-login.mjs'),
  codex: FIXTURE('fake-codex-login.mjs'),
  grok: FIXTURE('fake-grok-login.mjs'),
}

// ---------------------------------------------------------------------------
// Test harness: swaps the CLIs for the fake login fixtures, keeps everything
// else real (spec derivation, endpoints, state). Command shims make the fake
// .mjs files executable on every platform.

function writeCliShim(root, name, script) {
  if (process.platform === 'win32') {
    const cmd = join(root, `${name}.cmd`)
    writeFileSync(cmd, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`)
    return cmd
  }
  const shim = join(root, name)
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
  chmodSync(shim, 0o755)
  return shim
}

// A child environment that never inherits the host's real CLI variables: the
// fake must not accidentally read a real GROK_AUTH_PATH/CLAUDE_CONFIG_DIR.
export function cleanChildEnv(extra = {}) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^(CLAUDE_CONFIG_DIR|CODEX_HOME|GROK_HOME|GROK_AUTH_PATH|ANTHROPIC_|OPENAI_|XAI_)/i.test(key)) delete env[key]
  }
  return { ...env, ...extra }
}

// swapEngines(t, root, kinds) points the built-in engine entries at the fake
// login CLIs and restores ENGINES afterwards. The override keeps each spec's
// real signIn/args/version — only the command paths change.
function swapEngines(t, root, specs) {
  const saved = {}
  for (const [route, patch] of Object.entries(specs)) {
    saved[route] = ENGINES[route]
    ENGINES[route] = { ...ENGINES[route], ...patch }
  }
  t.after(() => {
    for (const [route, spec] of Object.entries(saved)) ENGINES[route] = spec
  })
  return saved
}

// The standard login-fake wiring for one CLI: command shim + engine spec patch.
export function fakeCliSpec(root, kind) {
  const shim = writeCliShim(root, `fake-${kind}-bin`, LOGIN_FIXTURES[kind])
  const base = { claude: 'local-claude-code', codex: 'local-codex-cli', grok: 'local-grok-cli' }[kind]
  return { base, shim, patch: { command: shim, commands: [shim] } }
}

function setupHost(t, root, { state = {}, installOptions = {} } = {}) {
  const home = join(root, 'bot-home')
  mkdirSync(home, { recursive: true })
  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
  const effects = []
  const realEffect = ctx.effect?.bind(ctx)
  // Track ctx.effect registrations so tests can fire host disposal manually.
  ctx.effect = (fn, label) => {
    effects.push({ fn, label })
    return realEffect ? realEffect(fn, label) : fn()
  }
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: { custom: [], profiles: [], retiredProfiles: [], sessions: {} },
      ...state,
    },
    save: async () => {},
    catalog: async () => [],
  }
  t.after(async () => {
    try {
      await ctx.dispose()
      await owner.fiber.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })
  installLocalAgents(rt, {
    probeVersion: async () => ({ version: '2.0.0' }),
    probeSignIn: async () => null,
    ...installOptions,
  })
  return { rt, ctx, owner, llm, home, effects }
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

// Sets process env keys for the length of one test: cleanEnv inherits process.env,
// so this is how global-account logins receive CODEX_HOME and the fake knobs.
// Every key is restored exactly afterwards so scenarios cannot leak across tests.
function withProcessEnv(t, env) {
  const backup = {}
  for (const key of Object.keys(env)) backup[key] = process.env[key]
  Object.assign(process.env, env)
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (backup[key] === undefined) delete process.env[key]
      else process.env[key] = backup[key]
    }
  })
}

// A snapshot read that tolerates both the nested challenge the manager currently
// emits and the flattened wire shape of the frozen contract. The exact shape is
// pinned separately by 'login challenge wire shape'; these helpers never weaken it.
function flatOf(snapshot) {
  if (snapshot === null || snapshot === undefined) return snapshot
  return { ...snapshot.challenge, ...snapshot }
}

// Wait until `check` returns truthy, polling every 50ms up to timeoutMs.
async function until(check, timeoutMs = 8000, label = 'condition') {
  const start = Date.now()
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await delay(50)
  }
}

// ---------------------------------------------------------------------------
// 1. Remote boundary and sanitization helpers.

test('remote boundary: every new account endpoint is explicitly COMPUTER_ONLY and never TEAM', () => {
  const writes = ['local-agent-login-begin', 'local-agent-login-submit', 'local-agent-login-cancel', 'local-agent-logout']
  const reads = ['local-agent-accounts', 'local-agent-login-status']
  for (const endpoint of [...writes, ...reads]) {
    assert.equal(COMPUTER_ONLY_ENDPOINTS.has(endpoint), true, `${endpoint} must be explicitly listed in COMPUTER_ONLY_ENDPOINTS`)
    assert.equal(isComputerOnlyEndpoint(endpoint), true, `${endpoint} must classify as computer-only`)
    assert.equal(isTeamEndpoint(endpoint), false, `${endpoint} must never be callable from a paired phone`)
    assert.equal(TEAM_ENDPOINTS.has(endpoint), false, `${endpoint} must not sit in the team set`)
  }
  // The pre-existing local-agent surface stays team-reachable and unchanged in shape.
  for (const endpoint of ['local-agents', 'local-agent-refresh', 'local-agent-profile-add', 'local-agent-profile-update', 'local-agent-profile-remove']) {
    assert.equal(isTeamEndpoint(endpoint), true, `${endpoint} keeps its existing phone compatibility`)
  }
})

test("login URL sanitizer: only credential-free https on the CLI's own auth hosts or loopback http survives", async () => {
  // The sanitizer is provider-scoped: the second argument is the allowlist of
  // authorization hosts the CLI's official flow is documented to use. Anything
  // else — a valid https URL on another host included — is not a challenge.
  const { sanitizeLoginUrl, scanLoginUrls } = await import('../src/host/local-agents/accounts.js')
  const openai = ['auth.openai.com']
  const xai = ['accounts.x.ai']
  assert.equal(sanitizeLoginUrl('https://auth.openai.com/codex/device', openai), 'https://auth.openai.com/codex/device')
  assert.equal(sanitizeLoginUrl('https://sub.auth.openai.com/codex/device', openai), 'https://sub.auth.openai.com/codex/device', 'subdomains of the documented host count')
  assert.equal(sanitizeLoginUrl('https://auth.openai.com.evil.example/codex/device', openai), undefined, 'suffix-lookalike hosts do not count')
  assert.equal(sanitizeLoginUrl('https://auth.openai.com/codex/device', xai), undefined, "another provider's host never counts")
  assert.equal(sanitizeLoginUrl('https://auth.openai.com/codex/device'), undefined, 'without host evidence no https URL is a challenge')
  assert.equal(sanitizeLoginUrl('https://evil-phish.example.com/device', openai), undefined, 'arbitrary https never becomes a challenge')
  assert.equal(sanitizeLoginUrl('http://localhost:1455/callback'), 'http://localhost:1455/callback')
  assert.equal(sanitizeLoginUrl('http://127.0.0.1:1455/'), 'http://127.0.0.1:1455/')
  assert.equal(sanitizeLoginUrl('javascript:alert(1)'), undefined)
  assert.equal(sanitizeLoginUrl('http://169.254.169.254/latest/meta-data'), undefined)
  assert.equal(sanitizeLoginUrl('http://example.com/insecure'), undefined)
  assert.equal(sanitizeLoginUrl('https://user:pw@auth.openai.com/login', openai), undefined)
  assert.equal(sanitizeLoginUrl('https://auth.openai.com/callback?access_token=abc', openai), undefined)
  assert.equal(sanitizeLoginUrl('https://auth.openai.com/callback?code=4/0Araw', openai), undefined)
  assert.equal(scanLoginUrls('Open https://auth.openai.com/codex/device.', openai)[0]?.url, 'https://auth.openai.com/codex/device')
  assert.equal(scanLoginUrls('bad http://169.254.169.254/x then https://accounts.x.ai/device', xai)[0]?.url, 'https://accounts.x.ai/device')
  assert.equal(scanLoginUrls('phish https://evil.example.com/device then real https://accounts.x.ai/device', xai).length, 1, 'scanning keeps only the provider URL')
  assert.equal(scanLoginUrls('phish https://evil.example.com/device then real https://accounts.x.ai/device', xai)[0]?.url, 'https://accounts.x.ai/device')
})

test('rich accounts view: one row per global and named account with contract fields and login state machine', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acct-view-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  const route = `${base}@work`
  const { rt } = setupHost(t, root, {
    state: {
      bots: { b1: { id: 'b1', model: `${route}/default` } },
      localAgents: {
        custom: [], retiredProfiles: [], sessions: {},
        profiles: [{ id: 'work', baseRoute: base, name: 'Work' }],
      },
    },
  })
  const homeDir = join(root, 'cli-home')
  withProcessEnv(t, { HOME: homeDir, USERPROFILE: homeDir, CODEX_HOME: join(homeDir, '.codex') })

  const view = await rt.localAgentsEndpoint('local-agent-accounts', {})
  assert.equal(Array.isArray(view.accounts), true, 'the rich view is an object with an accounts array')
  const globalRow = view.accounts.find(entry => entry.route === base && entry.isGlobal === true)
  const workRow = view.accounts.find(entry => entry.route === route)
  assert.ok(globalRow, 'the global account row exists')
  assert.ok(workRow, 'the named account row exists')

  for (const row of [globalRow, workRow]) {
    assert.equal(typeof row.id, 'string', 'deterministic view id')
    assert.equal(typeof row.baseRoute, 'string')
    assert.equal(typeof row.loginState, 'string')
    assert.equal(['signed-in', 'signed-out', 'pending', 'unknown'].includes(row.loginState), true, `loginState in the frozen enum, got ${row.loginState}`)
    assert.equal(typeof row.capabilities, 'object', 'capabilities travel with the row')
    assert.equal(Array.isArray(row.capabilities?.loginFlows), true, 'loginFlows is an array')
    assert.equal(typeof row.refs, 'object', 'reference counts travel with the row')
    for (const key of ['bots', 'rooms', 'classic', 'archived']) {
      assert.equal(typeof row.refs?.[key], 'number', `refs.${key} is a number`)
    }
    const rowJson = JSON.stringify(row)
    assert.equal(/access_token|refresh_token|client_secret/i.test(rowJson), false, 'a view row never carries secret material')
    assert.equal(rowJson.includes('password'), false)
  }
  assert.equal(globalRow.isGlobal, true)
  assert.equal(workRow.isGlobal, false)
  assert.equal(workRow.profileId, 'work')
  assert.equal(workRow.refs.bots >= 1, true, 'the bot binding counts against the named account')
  assert.deepEqual(globalRow.capabilities.loginFlows, ['device'], 'codex exposes its device login flow')
  assert.equal(globalRow.capabilities.logout, true, 'logout capability is declared')

  // A running login flips the row into pending; completion settles it signed-in.
  await rt.localAgentsEndpoint('local-agent-login-begin', { route: base })
  const pending = await rt.localAgentsEndpoint('local-agent-accounts', {})
  assert.equal(pending.accounts.find(entry => entry.route === base)?.loginState, 'pending', 'an active login shows pending')

  const trigger = join(homeDir, '.codex', 'codex-complete.trigger')
  mkdirSync(dirname(trigger), { recursive: true })
  writeFileSync(trigger, 'done')
  const settled = await until(async () => {
    const next = await rt.localAgentsEndpoint('local-agent-accounts', {})
    return next.accounts.find(entry => entry.route === base)?.loginState === 'signed-in' ? true : null
  }, 6000, 'signed-in state')
  assert.ok(settled)
})

// ---------------------------------------------------------------------------
// 2. Login state machine over the official-CLI-shaped fakes.

// The frozen contract names the wire shape the UI renders: flat fields and the
// terminal spelling `complete`. This test pins exactly that and nothing else;
// it stays red until the backend and the UI are unified on one shape.
test('login challenge wire shape: flat fields, frozen terminal spelling (contract)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acct-shape-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  const { rt } = setupHost(t, root)
  const homeDir = join(root, 'cli-home')
  withProcessEnv(t, { HOME: homeDir, USERPROFILE: homeDir, CODEX_HOME: join(homeDir, '.codex') })

  await rt.localAgentsEndpoint('local-agent-login-begin', { route: base })
  const waiting = await until(async () => {
    const status = await rt.localAgentsEndpoint('local-agent-login-status', { route: base }).catch(() => null)
    return status?.state === 'waiting' ? status : null
  }, 6000, 'device challenge')
  // Flat, not nested: the UI reads these directly off the status payload.
  assert.equal('challenge' in waiting, false, 'the wire shape is flat, not nested under `challenge`')
  assert.equal(typeof waiting.url, 'string')
  assert.equal(typeof waiting.userCode, 'string')
  assert.equal(waiting.flow, 'device')
  assert.equal(typeof waiting.expiresAt, 'number')
  assert.equal(waiting.acceptsCode, false)

  const trigger = join(homeDir, '.codex', 'codex-complete.trigger')
  mkdirSync(dirname(trigger), { recursive: true })
  writeFileSync(trigger, 'done')
  const final = await until(async () => {
    const status = await rt.localAgentsEndpoint('local-agent-login-status', { route: base }).catch(() => null)
    return ['complete', 'completed'].includes(status?.state) ? status : null
  }, 12000, 'login completion')
  assert.equal(final.state, 'complete', 'the frozen terminal spelling is `complete`')
  await rt.localAgentsEndpoint('local-agent-login-cancel', { route: base }).catch(() => {})
})

// Reads a fixture marker file as [{event, pid}] lines.
function markerLines(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => {
    const [event, pid] = line.split(' ')
    return { event, pid: Number(pid) }
  })
}

test('login begin→status→complete: device flow yields url+userCode, completion flips state and writes no secrets', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acct-device-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  const { rt } = setupHost(t, root)
  const homeDir = join(root, 'cli-home')
  withProcessEnv(t, { HOME: homeDir, USERPROFILE: homeDir, CODEX_HOME: join(homeDir, '.codex') })

  const begin = await rt.localAgentsEndpoint('local-agent-login-begin', { route: base })
  assert.equal(begin.state === 'starting' || begin.state === 'waiting', true, 'the login run begins immediately')

  // The challenge arrives asynchronously as the CLI prints it: poll until waiting.
  const waiting = await until(async () => {
    const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route: base }).catch(() => null))
    return status?.state === 'waiting' ? status : null
  }, 6000, 'device challenge')
  assert.equal(waiting.flow, 'device')
  const parsed = new URL(waiting.url)
  assert.equal(parsed.protocol, 'https:', 'the challenge url is https')
  assert.match(waiting.userCode ?? '', /^[A-Z0-9-]{4,}$/, 'the device flow carries a user code')
  assert.equal(typeof waiting.expiresAt === 'number', true, 'challenge carries a parsed expiry')
  // Never secret material, never a raw callback.
  const challengeJson = JSON.stringify(waiting)
  assert.equal(/access_token|refresh_token|client_secret/i.test(challengeJson), false, 'no token in the challenge')
  assert.equal(/[?&]code=4\//.test(challengeJson), false, 'no raw callback code in the challenge')

  // The user completes the device authorization in the browser: the fake CLI
  // writes credentials and exits. The run already reached 'waiting', so the
  // login process is up and polling for the trigger file; write it directly.
  const trigger = join(homeDir, '.codex', 'codex-complete.trigger')
  mkdirSync(dirname(trigger), { recursive: true })
  writeFileSync(trigger, 'done')
  const final = await until(async () => {
    const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route: base }).catch(() => null))
    return ['complete', 'completed'].includes(status?.state) ? status : null
  }, 12000, 'login completion')
  assert.equal(['complete', 'completed'].includes(final.state), true)
  const finalJson = JSON.stringify(final)
  assert.equal(/access_token|refresh_token/i.test(finalJson), false, 'the completed state exposes no token')
})

test('login cancel kills the CLI process tree and ends in cancelled state', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acct-cancel-'))
  const { base, patch } = fakeCliSpec(root, 'grok')
  swapEngines(t, root, { [base]: patch })
  const { rt } = setupHost(t, root)
  const homeDir = join(root, 'cli-home')
  const marker = join(root, 'login-marker.log')
  withProcessEnv(t, { HOME: homeDir, USERPROFILE: homeDir, GROK_HOME: join(homeDir, '.grok'), GROK_FAKE_MARKER: marker })

  await rt.localAgentsEndpoint('local-agent-login-begin', { route: base })
  const running = await until(() => markerLines(marker).some(line => line.event === 'start'), 4000, 'login process start')
  assert.ok(running)
  const pid = markerLines(marker).find(line => line.event === 'start').pid

  const cancel = await rt.localAgentsEndpoint('local-agent-login-cancel', { route: base })
  assert.equal(['cancelled', 'canceled'].includes(cancel.state) || cancel.ok === true || cancel.state === undefined, true, 'cancel is accepted')

  // The process is dead (killed, not merely forgotten) within a bounded time.
  // The budget absorbs Windows taskkill and scheduler stalls under full-suite
  // load; the assertion itself — a genuinely dead process — is unchanged.
  await until(() => {
    if (markerLines(marker).some(line => line.event === 'end' && line.pid === pid)) return true
    try {
      process.kill(pid, 0)
      return false
    } catch {
      return true
    }
  }, 10000, 'login process exit after cancel')
})

test('login timeout cleans up the process and reports a timed-out state without credentials', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acct-timeout-'))
  const { base, patch } = fakeCliSpec(root, 'claude')
  swapEngines(t, root, { [base]: patch })
  const { rt } = setupHost(t, root)
  const homeDir = join(root, 'cli-home')
  const confDir = join(homeDir, '.claude')
  withProcessEnv(t, {
    HOME: homeDir, USERPROFILE: homeDir,
    CLAUDE_CONFIG_DIR: confDir,
    CLAUDE_FAKE_TIMEOUT_MS: '700',
    CLAUDE_FAKE_COMPLETE: join(confDir, 'never.trigger'),
  })

  await rt.localAgentsEndpoint('local-agent-login-begin', { route: base })
  const final = await until(async () => {
    const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route: base }).catch(() => null))
    return ['expired', 'failed'].includes(status?.state) ? status : null
  }, 6000, 'login timeout state')
  assert.ok(final)
  assert.equal(existsSync(join(confDir, '.credentials.json')), false, 'no credentials after a timeout')
})

test('challenge url whitelist: javascript/metadata/non-loopback-http urls are rejected, never surfaced', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acct-badurl-'))
  const { base, patch } = fakeCliSpec(root, 'grok')
  swapEngines(t, root, { [base]: patch })
  const { rt } = setupHost(t, root)
  const homeDir = join(root, 'cli-home')
  withProcessEnv(t, {
    HOME: homeDir, USERPROFILE: homeDir,
    GROK_HOME: join(homeDir, '.grok'),
    GROK_FAKE_SCENARIO: 'invalid-url',
  })

  const begin = await rt.localAgentsEndpoint('local-agent-login-begin', { route: base }).then(
    value => ({ value }),
    error => ({ error }),
  )
  if (begin.value !== undefined) {
    // If a challenge is returned at all, it must not carry any of the dangerous urls.
    const json = JSON.stringify(begin.value)
    assert.equal(/javascript:/i.test(json), false, 'javascript: urls never reach the client')
    assert.equal(json.includes('169.254.169.254'), false, 'metadata endpoints never reach the client')
    assert.equal(/http:\/\/(?!localhost|127\.|::1)/i.test(json), false, 'non-loopback http never reaches the client')
    if (begin.value.url !== undefined && begin.value.url !== null) {
      const parsed = new URL(begin.value.url)
      const loopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]'
      assert.equal(parsed.protocol === 'https:' || (parsed.protocol === 'http:' && loopback), true, 'only https or loopback http survives')
    }
  } else {
    assert.match(String(begin.error?.message ?? begin.error), /url|invalid|refus/i, 'dangerous output fails the login instead of surfacing')
  }
})

test('token-shaped CLI output never surfaces in challenge or status payloads (leak scan)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acct-leak-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  const { rt } = setupHost(t, root)
  const homeDir = join(root, 'cli-home')
  const confDir = join(homeDir, '.codex')
  withProcessEnv(t, {
    HOME: homeDir, USERPROFILE: homeDir,
    CODEX_HOME: confDir,
    CODEX_FAKE_SCENARIO: 'leak',
    CODEX_FAKE_COMPLETE: join(confDir, 'never.trigger'),
    CODEX_FAKE_TIMEOUT_MS: '900',
  })

  const begin = await rt.localAgentsEndpoint('local-agent-login-begin', { route: base }).then(v => v, () => null)
  await until(async () => {
    const status = await rt.localAgentsEndpoint('local-agent-login-status', { route: base }).catch(() => null)
    return status !== null && status.state !== 'waiting' ? true : null
  }, 6000, 'leak login settling')
  const status = await rt.localAgentsEndpoint('local-agent-login-status', { route: base }).catch(() => null)
  const blob = JSON.stringify({ begin, status })
  for (const forbidden of ['access_token', 'refresh_token', 'code=4/0A', 'client_secret']) {
    assert.equal(blob.includes(forbidden), false, `"${forbidden}" never leaks into a payload`)
  }
})

// ---------------------------------------------------------------------------
// 3. Account lifecycle: isolation, invalidation, removal, locking.

test('two named accounts of one CLI log in concurrently with isolated homes; global stays untouched', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acct-dual-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  const home = join(root, 'bot-home')
  const { rt } = setupHost(t, root, {
    state: {
      localAgents: {
        custom: [],
        retiredProfiles: [],
        sessions: {},
        profiles: [
          { id: 'work', baseRoute: base, name: 'Work' },
          { id: 'personal', baseRoute: base, name: 'Personal' },
        ],
      },
    },
  })
  const homeDir = join(root, 'cli-home')
  const workDir = join(home, 'cli-profiles', 'codex-cli-work')
  const personalDir = join(home, 'cli-profiles', 'codex-cli-personal')
  mkdirSync(workDir, { recursive: true })
  mkdirSync(personalDir, { recursive: true })

  const [w, p] = await Promise.all([
    rt.localAgentsEndpoint('local-agent-login-begin', { route: `${base}@work` }),
    rt.localAgentsEndpoint('local-agent-login-begin', { route: `${base}@personal` }),
  ])
  assert.ok(w)
  assert.ok(p)
  await until(async () => {
    const a = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route: `${base}@work` }).catch(() => null))
    const b = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route: `${base}@personal` }).catch(() => null))
    return a?.state === 'waiting' && b?.state === 'waiting' ? true : null
  }, 6000, 'both profile challenges waiting')

  // Complete only the work login: the personal one must keep waiting, and the
  // credentials land strictly inside the work profile dir.
  writeFileSync(join(workDir, 'codex-complete.trigger'), 'done')
  await until(() => existsSync(join(workDir, 'auth.json')), 6000, 'work credentials')
  // Since round 4 the completion chain carries process-tree proof before it
  // publishes: completion is allowed to cost real time, so the pin waits for
  // the state deterministically instead of sampling it after a fixed nap.
  const workStatus = await until(async () => {
    const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route: `${base}@work` }).catch(() => null))
    return status !== null && ['complete', 'completed'].includes(status.state) ? status : null
  }, 10000, 'work login completion')
  assert.ok(workStatus, 'the work login reaches its terminal state')
  assert.equal(existsSync(join(personalDir, 'auth.json')), false, 'personal account untouched by the work login')
  // Nothing spilled into a global home either.
  const globalHome = join(homeDir, '.codex')
  assert.equal(existsSync(join(globalHome, 'auth.json')), false, 'global account untouched by profile logins')
  // The completion path must not have disturbed the still-open personal round.
  const personalStatus = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route: `${base}@personal` }).catch(() => null))
  assert.equal(personalStatus?.state, 'waiting', `the personal login keeps its own live round (got ${personalStatus?.state})`)
})

test('logout removes credentials, closes the route and clears every session of it (classic and archived included)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acct-logout-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  const route = `${base}@work`
  const sessions = {
    's-bot': { route, cliSessionId: 'thr-bot' },
    's-group': { route, cliSessionId: 'thr-group' },
    's-classic': { route, cliSessionId: 'thr-classic' },
    's-archived': { route, cliSessionId: 'thr-archived' },
    's-other': { route: 'local-claude-code', cliSessionId: 'thr-keep' },
  }
  const { rt, ctx } = setupHost(t, root, {
    state: {
      localAgents: {
        custom: [],
        retiredProfiles: [],
        sessions,
        profiles: [{ id: 'work', baseRoute: base, name: 'Work' }],
      },
      agents: { classic1: { id: 'classic1', sessions: ['s-classic'] } },
    },
  })
  ctx.workspaceRegistry = { archivedSessionIds: ['s-archived'] }
  // Pre-arm a completed login for the work profile.
  const home = join(root, 'bot-home')
  const workDir = join(home, 'cli-profiles', 'codex-cli-work')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(workDir, 'auth.json'), JSON.stringify({ fake: true, cli: 'codex', account: { label: 'x' } }))

  await rt.localAgentsEndpoint('local-agent-logout', { route })
  await delay(300)
  assert.equal(existsSync(join(workDir, 'auth.json')), false, 'logout removes the profile credentials')
  // Every session bound to the route is cleared; other routes keep theirs.
  const left = rt.state.localAgents.sessions
  for (const id of ['s-bot', 's-group', 's-classic', 's-archived']) {
    assert.equal(left[id], undefined, `${id} must be cleared on logout`)
  }
  assert.equal(left['s-other']?.route, 'local-claude-code', 'other routes are untouched')
})

test('the global account is never logged out or altered by a profile logout', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acct-globalkeep-'))
  const { base, patch } = fakeCliSpec(root, 'claude')
  swapEngines(t, root, { [base]: patch })
  const { rt } = setupHost(t, root, {
    state: {
      localAgents: {
        custom: [], retiredProfiles: [], sessions: {},
        profiles: [{ id: 'work', baseRoute: base, name: 'Work' }],
      },
    },
  })
  const homeDir = join(root, 'cli-home')
  const globalCred = join(homeDir, '.claude', '.credentials.json')
  mkdirSync(dirname(globalCred), { recursive: true })
  writeFileSync(globalCred, JSON.stringify({ fake: true, cli: 'claude' }))
  const home = join(root, 'bot-home')
  const workDir = join(home, 'cli-profiles', 'claude-code-work')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(workDir, '.credentials.json'), JSON.stringify({ fake: true, cli: 'claude' }))

  await rt.localAgentsEndpoint('local-agent-logout', { route: `${base}@work` })
  await delay(300)
  assert.equal(existsSync(join(workDir, '.credentials.json')), false, 'profile credentials removed')
  assert.equal(existsSync(globalCred), true, 'the global login is strictly preserved')
})

test('per-account single-flight: concurrent logins of one account never run two CLI processes', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acct-singleflight-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  const { rt } = setupHost(t, root)
  const homeDir = join(root, 'cli-home')
  const marker = join(root, 'single-flight-marker.log')
  withProcessEnv(t, {
    HOME: homeDir, USERPROFILE: homeDir,
    CODEX_HOME: join(homeDir, '.codex'),
    CODEX_FAKE_MARKER: marker,
  })

  const [a, b] = await Promise.all([
    rt.localAgentsEndpoint('local-agent-login-begin', { route: base }),
    rt.localAgentsEndpoint('local-agent-login-begin', { route: base }),
  ])
  // Both callers see the same single run: one process, one state.
  assert.ok(a)
  assert.ok(b)
  await until(() => {
    const starts = markerLines(marker).filter(line => line.event === 'start')
    return starts.length >= 1 ? true : null
  }, 5000, 'login process start')
  await delay(500)
  const starts = markerLines(marker).filter(line => line.event === 'start')
  assert.equal(starts.length, 1, `exactly one login process ran for the account, saw ${starts.length}`)
  await rt.localAgentsEndpoint('local-agent-login-cancel', { route: base }).catch(() => {})
})

// A hung login must die with the host: ctx.dispose() runs the local-agents
// effect disposer (index.js:459-475), which calls manager.dispose() — the real
// production wiring, not a test-double cleanup.
test('host dispose kills a hung login process tree and retires its run state', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acct-hostdispose-'))
  const { base, patch } = fakeCliSpec(root, 'grok')
  swapEngines(t, root, { [base]: patch })
  const { rt, ctx } = setupHost(t, root)
  const homeDir = join(root, 'cli-home')
  const grokHome = join(homeDir, '.grok')
  const marker = join(root, 'host-dispose-marker.log')
  withProcessEnv(t, {
    HOME: homeDir, USERPROFILE: homeDir,
    GROK_HOME: grokHome,
    GROK_FAKE_SCENARIO: 'hang',
    GROK_FAKE_MARKER: marker,
  })

  await rt.localAgentsEndpoint('local-agent-login-begin', { route: base })
  const started = await until(() => {
    const pid = markerLines(marker).find(line => line.event === 'start')?.pid
    return Number.isInteger(pid) ? pid : null
  }, 5000, 'hung login process start')
  const aliveBefore = (() => { try { process.kill(started, 0); return true } catch { return false } })()
  assert.equal(aliveBefore, true, 'the hung login process is running before disposal')
  const waitingBefore = await until(async () => {
    const status = flatOf(await rt.localAgentsEndpoint('local-agent-login-status', { route: base }).catch(() => null))
    return status?.state === 'waiting' ? status : null
  }, 5000, 'challenge live before disposal')
  assert.equal(waitingBefore.state, 'waiting', 'the challenge was live before disposal')

  // The exact production path: the host context is torn down, the local-agents
  // effect disposer fires, manager.dispose() must terminate the child.
  await ctx.dispose()

  const dead = await until(() => {
    if (markerLines(marker).some(line => line.event === 'end' && line.pid === started)) return true
    try { process.kill(started, 0); return null } catch { return true }
  }, 6000, 'login process exit after host dispose')
  assert.equal(dead, true, 'the hung login process tree is dead after host dispose')

  // The run state is retired: no dangling timer, no resumable challenge. After
  // disposal the endpoint either reports idle or refuses — never a live 'waiting'.
  const after = await rt.localAgentsEndpoint('local-agent-login-status', { route: base })
    .then(value => ({ value }), error => ({ error }))
  if (after.value !== undefined) {
    assert.notEqual(after.value.state, 'waiting', 'a disposed host never reports a live login')
  }

  // Nothing was written: no credential, and no directory mutation outside the
  // test-owned fake home (the fake never leaves GROK_HOME/HOME by construction).
  assert.equal(existsSync(join(grokHome, 'auth.json')), false, 'no credentials after a killed login')
})

test('removing a referenced account keeps its route retired and reports reference counts first', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acct-remove-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  const route = `${base}@work`
  const { rt, ctx } = setupHost(t, root, {
    state: {
      bots: {
        b1: { id: 'b1', model: `${route}/default` },
        b2: { id: 'b2', model: 'local-claude-code/default' },
      },
      rooms: { r1: { id: 'r1', members: ['b1'] } },
      agents: { c1: { id: 'c1', sessions: ['s-classic'] } },
      localAgents: {
        custom: [],
        retiredProfiles: [],
        profiles: [{ id: 'work', baseRoute: base, name: 'Work' }],
        sessions: {
          's-classic': { route, cliSessionId: 'thr-c' },
          's-archived': { route, cliSessionId: 'thr-a' },
        },
      },
    },
  })
  ctx.workspaceRegistry = { archivedSessionIds: ['s-archived'] }

  const view = await rt.localAgentsEndpoint('local-agent-accounts', {})
  const account = (view.accounts ?? view).find?.(entry => entry.id?.includes('work') || entry.route === route)
  assert.ok(account, 'the rich view lists the work account')
  assert.ok(account.refs.bots >= 1, 'counts the bot binding')
  assert.ok(account.refs.classic >= 1, 'counts the classic session')
  assert.ok(account.refs.archived >= 1, 'counts the restorable archived session')

  await rt.localAgentsEndpoint('local-agent-profile-remove', { route })
  assert.equal(rt.state.localAgents.retiredProfiles.includes(route), true, 'the route is permanently retired')
  const viewAfter = await rt.localAgentsEndpoint('local-agent-accounts', {})
  const gone = (viewAfter.accounts ?? viewAfter).find?.(entry => entry.route === route)
  assert.equal(gone, undefined, 'the removed account leaves the active view')

  // Recreating the same id is refused while the retired binding exists.
  await assert.rejects(
    rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: base, id: 'work', name: 'Work Again' }),
    /previously removed|referenced/i,
  )
})

// Hiro finding 8: reference counts cover every usage class, rooms included, and
// stay available for a named account even after its CLI leaves the machine.
test('reference counts count group rooms and the total covers them', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acct-roomrefs-'))
  const { base, patch } = fakeCliSpec(root, 'codex')
  swapEngines(t, root, { [base]: patch })
  const route = `${base}@work`
  const { rt } = setupHost(t, root, {
    state: {
      bots: { b1: { id: 'b1', model: `${route}/default` } },
      rooms: {
        r1: { id: 'r1', members: ['b1'] },
        r2: { id: 'r2', members: ['b1'] },
      },
      agents: {},
      localAgents: {
        custom: [], retiredProfiles: [], sessions: {},
        profiles: [{ id: 'work', baseRoute: base, name: 'Work' }],
      },
    },
  })
  const view = await rt.localAgentsEndpoint('local-agent-accounts', {})
  const account = (view.accounts ?? view).find?.(entry => entry.route === route)
  assert.ok(account, 'the rich view lists the work account')
  assert.equal(account.refs.rooms, 2, `both rooms the account's Bots sit in are counted, got ${account.refs.rooms}`)
  assert.equal(account.refs.bots, 1, 'the Bot itself counts once however many rooms it is in')
  assert.equal(account.refs.total, account.refs.bots + account.refs.rooms + account.refs.classic + account.refs.archived,
    `total must cover every reference class including rooms (bots ${account.refs.bots}, rooms ${account.refs.rooms}, classic ${account.refs.classic}, archived ${account.refs.archived}, total ${account.refs.total})`)
})

test('a named account keeps its row and reference counts after its CLI leaves the machine', async (t) => {
  // Uninstalling the CLI must not silently drop the profile's row and its
  // reference data: the user must still be able to see (and remove) the
  // orphaned account that Bots still reference. Detection here is genuinely
  // PATH-driven: the engine entry carries only the shim's BARE name, the shim
  // lives in a directory on PATH, and the "uninstall" deletes the executable
  // itself — the scan then finds nothing anywhere, exactly like a removal.
  const root = mkdtempSync(join(tmpdir(), 'dsb-acct-offline-'))
  const bindir = join(root, 'bin')
  mkdirSync(bindir, { recursive: true })
  const base = 'local-codex-cli'
  const shimName = 'fake-offline-codex'
  const shim = writeCliShim(bindir, shimName, LOGIN_FIXTURES.codex)
  // swapEngines replaces the command with a bare name, so findExecutable only
  // resolves it while the shim directory is on PATH and the file exists.
  swapEngines(t, root, { [base]: { command: shimName, commands: [shimName] } })
  const delimiter = process.platform === 'win32' ? ';' : ':'
  const originalPath = process.env.PATH ?? ''
  withProcessEnv(t, { PATH: `${bindir}${delimiter}${originalPath}` })
  const route = `${base}@work`
  const { rt } = setupHost(t, root, {
    state: {
      bots: { b1: { id: 'b1', model: `${route}/default` } },
      rooms: { r1: { id: 'r1', members: ['b1'] } },
      localAgents: {
        custom: [], retiredProfiles: [], sessions: {},
        profiles: [{ id: 'work', baseRoute: base, name: 'Work' }],
      },
    },
  })

  // Phase 1 sanity: the scan really detects the CLI through PATH before the
  // uninstall — the offline assertions below are meaningless otherwise.
  const before = await rt.localAgentsEndpoint('local-agents', {})
  assert.equal((before.detected ?? []).some(entry => entry.route === base), true,
    'test setup sanity: the PATH-driven scan detects the CLI before its uninstall')

  // The uninstall: the executable leaves the machine. No PATH trickery — the
  // file itself is gone, so no scan order or extra search dir can resurrect it.
  rmSync(shim, { force: true })
  const legacy = await rt.localAgentsEndpoint('local-agents', {})
  assert.equal((legacy.detected ?? []).some(entry => entry.route === base), false, 'test setup sanity: the CLI is truly undetected after its executable is gone')

  const view = await rt.localAgentsEndpoint('local-agent-accounts', {})
  const account = (view.accounts ?? []).find?.(entry => entry.route === route)
  assert.ok(account !== undefined, `the offline CLI's named account stays listed with its data (view rows: ${(view.accounts ?? []).map(entry => entry.route).join(', ') || 'none'})`)
  assert.equal(account.refs?.bots, 1, 'the Bot reference survives the uninstall')
  assert.equal(account.refs?.rooms, 1, 'the room reference survives the uninstall')
  assert.equal(account.isGlobal, false, 'it is still the named account row')
  assert.equal(account.available, false, 'the row reads unavailable rather than pretending the CLI is still there')
})

// ---------------------------------------------------------------------------
// 4. Grok-specific isolation contract (spec §5/§9).

test('grok profile specs isolate GROK_HOME and never honor a GROK_AUTH_PATH override', async () => {
  const { engineOf } = await import('../src/host/local-agents/engines.js')
  const home = join(tmpdir(), 'dsb-grok-spec')
  const spec = engineOf('local-grok-cli@work', [], [{ id: 'work', baseRoute: 'local-grok-cli', name: 'Work' }], { home })
  if (spec === undefined) {
    assert.fail('grok profile routes must resolve once named accounts are supported; if the capability is fail-closed, this row documents the blocked entrance')
  }
  assert.equal(typeof spec.env?.GROK_HOME, 'string', 'the profile carries its own GROK_HOME')
  assert.notEqual(spec.env.GROK_HOME, '', 'GROK_HOME is set')
  assert.equal(spec.env.GROK_AUTH_PATH, undefined, 'GROK_AUTH_PATH must never be honored for profile isolation')
  // The leader socket isolation travels in args (spec §5): a per-profile socket
  // namespace, short enough for POSIX sun_path limits.
  const socketArg = (spec.args ?? []).find(arg => /socket|sock/i.test(String(arg)))
  assert.ok(socketArg !== undefined, 'grok profile isolates its leader socket through args')
  if (process.platform !== 'win32') {
    const socketValue = String((spec.args ?? []).join(' '))
    assert.ok(socketValue.length < 100, `socket path material stays well below the 104-108 byte sun_path limit, got ${socketValue.length}`)
  }
})

// ---------------------------------------------------------------------------
// 5. liveFor spec.args recycling (spec §4.2).

test('liveFor recycles the CLI process when spec.args changes even if env is identical', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-acct-args-'))
  const { LocalAgentAdapter } = await import('../src/host/local-agents/adapter.js')
  const { AcpEngine } = await import('../src/host/local-agents/acp.js')
  const fixture = FIXTURE('echo-acp-pid.mjs')
  const records = {}
  const spawnedEngines = []
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    home: root,
    customAgents: () => [{
      id: 'argtest',
      name: 'Arg Test',
      command: process.execPath,
      args: [fixture, 'v1'],
    }],
    findExecutable: path => path,
    spawnEngine: (kind, route, spec) => {
      const engine = new AcpEngine(route, spec, { findExecutable: path => path })
      spawnedEngines.push({ spec, engine })
      return engine
    },
    record: id => records[id],
    saveRecord: (id, rec) => { records[id] = rec },
    presetFor: () => 'workspace-write',
    cwdFor: async () => root,
    probeCwd: () => root,
    toolsFor: () => [],
  })
  t.after(async () => {
    await adapter.dispose().catch(() => {})
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  let turn = 0
  const run = async () => {
    turn += 1
    let text = ''
    for await (const chunk of adapter.stream({ provider: 'local-acp-argtest', model: 'default', sessionId: 's-args', messages: [user(`m${turn}`, `hi ${turn}`)], tools: [] })) {
      if (chunk.type === 'text-delta') text += chunk.text
    }
    return text
  }
  const first = JSON.parse(await run())
  assert.equal(first.argv.includes('v1'), true, 'the first process runs the original args')

  // Mutate only args — env identical. The next turn must run in a NEW process:
  // a recycled spec.args (Grok socket or CLI flag change) never reuses the old one.
  adapter.deps.customAgents = () => [{
    id: 'argtest', name: 'Arg Test', command: process.execPath, args: [fixture, 'v2-changed'],
  }]
  const second = JSON.parse(await run())
  assert.equal(second.argv.includes('v2-changed'), true, 'the second turn sees the updated args')
  assert.notEqual(second.pid, first.pid, 'spec.args changes must recycle the process (spec §4.2)')
})
