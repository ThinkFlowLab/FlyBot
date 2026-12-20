import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { ENGINES, signedInFor } from '../src/host/local-agents/engines.js'
import { probeSignIn } from '../src/host/local-agents/discover.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { fakeContext } from './fake-ctx.js'

const CUSTOM_TOML = `model_provider = "magpie"

[model_providers.magpie]
name = "Magpie"
base_url = "http://127.0.0.1:3425/v1"
`

// A real executable that behaves like `codex login status`: signed out prints
// "Not logged in" and exits 1; signed in prints the ChatGPT line and exits 0.
function makeCodexStatusStub(root, { loggedIn = false } = {}) {
  const file = join(root, loggedIn ? 'codex-status-in.mjs' : 'codex-status-out.mjs')
  const status = loggedIn
    ? "console.log('Logged in using ChatGPT')\n  process.exit(0)"
    : "console.log('Not logged in')\n  process.exit(1)"
  writeFileSync(file, `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args.length === 2 && args[0] === 'login' && args[1] === 'status') {
  ${status}
}
console.error('unexpected codex arguments: ' + args.join(' '))
process.exit(2)
`)
  chmodSync(file, 0o755)
  if (process.platform === 'win32') {
    const cmd = `${file}.cmd`
    writeFileSync(cmd, `@ECHO off\r\n"${process.execPath}" "${file}" %*\r\n`)
    return cmd
  }
  return file
}

function makeRoot(t, prefix = 'dsb-codex-provider-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function writeConfig(dir, text) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.toml'), text)
}

async function probeWithHomeConfig(t, configText, { codexHome = '', loggedIn = false } = {}) {
  const root = makeRoot(t)
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  if (configText !== undefined) writeConfig(join(home, '.codex'), configText)
  const codex = makeCodexStatusStub(root, { loggedIn })
  const signedIn = await probeSignIn(codex, signedInFor(ENGINES['local-codex-cli'], codex), {
    home,
    env: { ...process.env, CODEX_HOME: codexHome },
  })
  return { root, home, signedIn }
}

async function probeIsolatedProfile(t, { profileConfig, globalConfig, codexHome } = {}) {
  const root = makeRoot(t, 'dsb-codex-profile-')
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  if (globalConfig !== undefined) writeConfig(join(home, '.codex'), globalConfig)
  const profileDir = join(root, 'profile-codex')
  if (profileConfig !== undefined) writeConfig(profileDir, profileConfig)
  const codex = makeCodexStatusStub(root)
  const signedIn = await probeSignIn(codex, signedInFor(ENGINES['local-codex-cli'], codex), {
    home,
    extraEnv: { CODEX_HOME: codexHome ?? profileDir },
    isolated: true,
  })
  return signedIn
}

test('Codex CLI with a custom model_provider is not reported as signed out (#4080)', async (t) => {
  const { home, signedIn } = await probeWithHomeConfig(t, CUSTOM_TOML)
  assert.equal(existsSync(join(home, '.codex', 'auth.json')), false)
  assert.equal(
    signedIn,
    null,
    'a custom model_provider does not use OpenAI account login, so the status command must not report the CLI as signed out',
  )
})

test('Codex CLI without a custom model_provider stays signed out when the status command says so (#4080)', async (t) => {
  const { home, signedIn } = await probeWithHomeConfig(t, undefined)
  assert.equal(existsSync(join(home, '.codex', 'auth.json')), false)
  assert.equal(signedIn, false)
})

test('a custom provider that still requires OpenAI auth stays signed out (#4080)', async (t) => {
  const text = `model_provider = "magpie"

[model_providers.magpie]
name = "Magpie"
requires_openai_auth = true
`
  const { signedIn } = await probeWithHomeConfig(t, text)
  assert.equal(signedIn, false)
})

test('openai with requires_openai_auth = false is not reported as signed out (#4080)', async (t) => {
  const text = `[model_providers.openai]
requires_openai_auth = false
`
  const { signedIn } = await probeWithHomeConfig(t, text)
  assert.equal(signedIn, null)
})

test('a selected profile resolves its model_provider through quoted tables, comments, multiline strings, and a BOM (#4080)', async (t) => {
  const text = `\uFEFFmodel_provider = "nonexistent"
profile = "local"

[profiles.local]
model_provider = "my-gw"
# model_provider = "fake"
note = """
model_provider = "nonexistent"
[model_providers.magpie]
requires_openai_auth = false
"""
snippet = '''
model_provider = "magpie"
'''

[model_providers."my-gw"]
name = "My Gateway"
base_url = "http://127.0.0.1:3425/v1#with-fragment"
# requires_openai_auth = true
`
  const { signedIn } = await probeWithHomeConfig(t, text)
  assert.equal(signedIn, null)
})

test('quoted dotted profile and provider ids resolve with literal TOML strings (#4080)', async (t) => {
  const tableForm = `profile = "my.work"

[profiles."my.work"]
model_provider = 'my.gw'

[model_providers.'my.gw']
name = "Gateway"
`
  assert.equal((await probeWithHomeConfig(t, tableForm)).signedIn, null)

  const dottedForm = `profile = "my.work"
profiles."my.work".model_provider = "my.gw"

[model_providers."my.gw"]
name = "Gateway"
`
  assert.equal((await probeWithHomeConfig(t, dottedForm)).signedIn, null)
})

test('built-in non-OpenAI providers skip OpenAI auth, while an undefined provider stays signed out (#4080)', async (t) => {
  for (const provider of ['oss', 'ollama', 'lmstudio']) {
    assert.equal((await probeWithHomeConfig(t, `model_provider = "${provider}"\n`)).signedIn, null, provider)
  }
  assert.equal((await probeWithHomeConfig(t, 'model_provider = "nonexistent"\n')).signedIn, false)
})

test('comments and multiline strings cannot spoof a custom provider (#4080)', async (t) => {
  const text = `# model_provider = "magpie"
# [model_providers.magpie]
title = "# [model_providers.magpie]"
notes = """
model_provider = "magpie"
[model_providers.magpie]
requires_openai_auth = false
"""
poem = '''
model_provider = "magpie"
[model_providers.magpie]
requires_openai_auth = false
'''
`
  const { signedIn } = await probeWithHomeConfig(t, text)
  assert.equal(signedIn, false)
})

test('an isolated profile reads its own CODEX_HOME config and never falls back to the global home (#4080)', async (t) => {
  assert.equal(await probeIsolatedProfile(t, { profileConfig: CUSTOM_TOML }), null)
  assert.equal(await probeIsolatedProfile(t, { globalConfig: CUSTOM_TOML }), false)
})

test('a relative CODEX_HOME is ignored instead of guessing a working directory (#4080)', async (t) => {
  assert.equal((await probeWithHomeConfig(t, CUSTOM_TOML, { codexHome: 'relative-codex' })).signedIn, false)
  const profile = await probeIsolatedProfile(t, {
    globalConfig: CUSTOM_TOML,
    codexHome: 'relative-codex',
  })
  assert.equal(profile, false)
})

test('a logged-in Codex CLI stays signed in even with a custom model_provider (#4080)', async (t) => {
  const { signedIn } = await probeWithHomeConfig(t, CUSTOM_TOML, { loggedIn: true })
  assert.equal(signedIn, true)
})

test('a non-file or oversized config.toml is ignored safely (#4080)', async (t) => {
  const dirRoot = makeRoot(t)
  const dirHome = join(dirRoot, 'home')
  mkdirSync(join(dirHome, '.codex', 'config.toml'), { recursive: true })
  const dirStub = makeCodexStatusStub(dirRoot)
  assert.equal(await probeSignIn(dirStub, signedInFor(ENGINES['local-codex-cli'], dirStub), {
    home: dirHome,
    env: { ...process.env, CODEX_HOME: '' },
  }), false)

  const bigRoot = makeRoot(t)
  const bigHome = join(bigRoot, 'home')
  const bigConfig = `${CUSTOM_TOML}\n# ${'x'.repeat(256 * 1024)}\n`
  writeConfig(join(bigHome, '.codex'), bigConfig)
  const bigStub = makeCodexStatusStub(bigRoot)
  assert.equal(await probeSignIn(bigStub, signedInFor(ENGINES['local-codex-cli'], bigStub), {
    home: bigHome,
    env: { ...process.env, CODEX_HOME: '' },
  }), false)
})

test('inline tables expand into provider and profile paths instead of failing open (#4080)', async (t) => {
  const requiresAuth = [
    'model_provider = "magpie"\nmodel_providers.magpie = { base_url = "http://127.0.0.1:3425/v1", requires_openai_auth = true }\n',
    'model_provider = "magpie"\n[model_providers]\nmagpie = { base_url = "http://127.0.0.1:3425/v1", requires_openai_auth = true }\n',
    'model_provider = "magpie"\nprofile = "cloud"\nprofiles.cloud = { model_provider = "openai" }\n[model_providers.magpie]\nname = "Magpie"\n',
  ]
  for (const text of requiresAuth) {
    assert.equal((await probeWithHomeConfig(t, text)).signedIn, false, text)
  }

  const customProviders = [
    'model_provider = "magpie"\nmodel_providers = { magpie = { name = "Magpie", base_url = "http://127.0.0.1:3425/v1" } }\n',
    'profile = "local"\nprofiles.local = { model_provider = "magpie" }\n[model_providers.magpie]\nname = "Magpie"\n',
    'model_provider = "magpie"\nmodel_providers = {\n  magpie = {\n    name = "Magpie", # comment\n    base_url = "http://127.0.0.1:3425/v1",\n  }, # trailing comma\n}\n',
    'model_provider = "magpie"\nmodel_providers.magpie = {}\n',
    'model_provider = "magpie"\n[model_providers]\nmagpie = {}\n',
  ]
  for (const text of customProviders) {
    assert.equal((await probeWithHomeConfig(t, text)).signedIn, null, text)
  }
})

test('malformed inline tables fail closed (#4080)', async (t) => {
  const malformed = [
    'model_provider = "magpie"\nmodel_providers.magpie = { base_url = "http://127.0.0.1:3425/v1", requires_openai_auth = true\n',
    'model_provider = "magpie"\nmodel_providers.magpie = { base_url = "http://127.0.0.1:3425/v1" requires_openai_auth = true }\n',
    'model_provider = "magpie"\nmodel_providers.magpie = { base_url "http://127.0.0.1:3425/v1" }\n',
    'model_provider = "magpie"\nmodel_providers.magpie = { = "http://127.0.0.1:3425/v1" }\n',
    'model_provider = "magpie"\nmodel_providers.magpie = { base_url = }\n',
    'model_provider = "magpie"\nmodel_providers.magpie = { requires_openai_auth = yes }\n',
  ]
  for (const text of malformed) {
    assert.equal((await probeWithHomeConfig(t, text)).signedIn, false, text)
  }
})

test('multiline basic strings accept TOML line continuations with trailing horizontal whitespace (#4080)', async (t) => {
  const lf = 'model_provider = "magpie"\nnotes = """line one \\  \n    line two"""\n[model_providers.magpie]\nname = "Magpie"\n'
  assert.equal((await probeWithHomeConfig(t, lf)).signedIn, null)
  const crlf = 'model_provider = "magpie"\r\nnotes = """line one \\\t\r\n  line two"""\r\n[model_providers.magpie]\r\nname = "Magpie"\r\n'
  assert.equal((await probeWithHomeConfig(t, crlf)).signedIn, null)
})

test('bare carriage returns inside multiline basic strings fail closed (#4080)', async (t) => {
  const afterContinuation = 'model_provider = "ollama"\nnotes = """abc\\\r"""\n'
  assert.equal((await probeWithHomeConfig(t, afterContinuation)).signedIn, false)
  const bareCr = 'model_provider = "ollama"\nnotes = """abc\rdef"""\n'
  assert.equal((await probeWithHomeConfig(t, bareCr)).signedIn, false)
})

test('TOML 1.1 \\e and \\xHH escapes parse while invalid hex fails closed (#4080)', async (t) => {
  const valid = 'model_provider = "ollama"\nnotes = "a\\eb\\x41c"\n'
  assert.equal((await probeWithHomeConfig(t, valid)).signedIn, null)
  const invalidHex = 'model_provider = "ollama"\nnotes = "a\\xZZ"\n'
  assert.equal((await probeWithHomeConfig(t, invalidHex)).signedIn, false)
  const shortHex = 'model_provider = "ollama"\nnotes = "a\\x4"\n'
  assert.equal((await probeWithHomeConfig(t, shortHex)).signedIn, false)
})

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(check, timeoutMs = 8000, label = 'condition') {
  const start = Date.now()
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await delay(30)
  }
}

function withProcessEnv(t, env) {
  const backup = {}
  for (const key of Object.keys(env)) backup[key] = process.env[key]
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (backup[key] === undefined) delete process.env[key]
      else process.env[key] = backup[key]
    }
  })
}

function swapCodexEngine(t, shim) {
  const saved = ENGINES['local-codex-cli']
  ENGINES['local-codex-cli'] = { ...saved, command: shim, commands: [shim] }
  t.after(() => { ENGINES['local-codex-cli'] = saved })
}

function writeCodexShim(root, mode) {
  const file = join(root, `codex-${mode}.mjs`)
  const logoutFails = mode === 'logout-fail' ? 'true' : 'false'
  writeFileSync(file, `#!/usr/bin/env node
import { existsSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
const args = process.argv.slice(2)
const home = process.env.CODEX_HOME || join(process.env.HOME || process.env.USERPROFILE || '', '.codex')
const auth = join(home, 'auth.json')
if (args[0] === 'login' && args[1] === 'status') {
  if (existsSync(auth)) { console.log('Logged in using ChatGPT'); process.exit(0) }
  console.log('Not logged in'); process.exit(1)
}
if (args[0] === 'logout') {
  if (${logoutFails}) { console.error('No active session'); process.exit(1) }
  try { unlinkSync(auth) } catch {}
  process.exit(0)
}
if (args[0] === 'login') process.exit(0)
process.exit(0)
`)
  chmodSync(file, 0o755)
  if (process.platform === 'win32') {
    const cmd = `${file}.cmd`
    writeFileSync(cmd, `@ECHO off\r\n"${process.execPath}" "${file}" %*\r\n`)
    return cmd
  }
  return file
}

function setupAgentsHost(t, root) {
  const home = join(root, 'bot-home')
  mkdirSync(home, { recursive: true })
  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
  const realEffect = ctx.effect?.bind(ctx)
  ctx.effect = (fn, label) => (realEffect ? realEffect(fn, label) : fn())
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: { custom: [], profiles: [], retiredProfiles: [], sessions: {} },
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
  installLocalAgents(rt, { probeVersion: async () => ({ version: '9.9.9' }) })
  return { rt, ctx, home }
}

test('AccountManager login with a custom Codex provider verifies raw OpenAI sign-in and fails a credential-less exit 0 (#4080)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-4080-login-'))
  const codexHome = join(root, 'codex-home')
  mkdirSync(codexHome, { recursive: true })
  writeConfig(codexHome, CUSTOM_TOML)
  withProcessEnv(t, { CODEX_HOME: codexHome })
  swapCodexEngine(t, writeCodexShim(root, 'pseudo-login'))
  const { rt } = setupAgentsHost(t, root)

  await rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-codex-cli' })
  const status = await until(async () => {
    const current = await rt.localAgentsEndpoint('local-agent-login-status', { route: 'local-codex-cli' }).catch(() => null)
    return current !== null && (current.state === 'failed' || current.state === 'complete') ? current : null
  }, 8000, 'the credential-less login to settle')
  assert.equal(status.state, 'failed')
  assert.match(status.error ?? '', /no sign-in/)
  const list = await rt.localAgentsEndpoint('local-agents', {})
  const codex = list.detected.find(agent => agent.route === 'local-codex-cli')
  assert.ok(codex)
  assert.equal(codex.signedIn, null, 'a failed credential-less login must not mark a custom-provider route signed in')
})

test('AccountManager logout is idempotent when a custom Codex provider route is already signed out (#4080)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-4080-logout-idem-'))
  const codexHome = join(root, 'codex-home')
  mkdirSync(codexHome, { recursive: true })
  writeConfig(codexHome, CUSTOM_TOML)
  withProcessEnv(t, { CODEX_HOME: codexHome })
  swapCodexEngine(t, writeCodexShim(root, 'logout-fail'))
  const { rt } = setupAgentsHost(t, root)

  const out = await rt.localAgentsEndpoint('local-agent-logout', { route: 'local-codex-cli' })
  assert.equal(out.ok, true)
  assert.equal(out.verified, true)
  const list = await rt.localAgentsEndpoint('local-agents', {})
  const codex = list.detected.find(agent => agent.route === 'local-codex-cli')
  assert.ok(codex)
  assert.equal(codex.signedIn, null)
})

test('successful logout on a custom Codex provider route converges the listing to unknown instead of signed out (#4080)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-4080-logout-ok-'))
  const codexHome = join(root, 'codex-home')
  mkdirSync(codexHome, { recursive: true })
  writeConfig(codexHome, CUSTOM_TOML)
  writeFileSync(join(codexHome, 'auth.json'), JSON.stringify({ fake: true }))
  withProcessEnv(t, { CODEX_HOME: codexHome })
  swapCodexEngine(t, writeCodexShim(root, 'logout-ok'))
  const { rt } = setupAgentsHost(t, root)

  const before = await rt.localAgentsEndpoint('local-agents', {})
  const beforeCodex = before.detected.find(agent => agent.route === 'local-codex-cli')
  assert.equal(beforeCodex?.signedIn, true, 'test sanity: the logged-in status is visible before logout')
  const out = await rt.localAgentsEndpoint('local-agent-logout', { route: 'local-codex-cli' })
  assert.equal(out.ok, true)
  assert.equal(existsSync(join(codexHome, 'auth.json')), false)
  const after = await rt.localAgentsEndpoint('local-agents', {})
  const afterCodex = after.detected.find(agent => agent.route === 'local-codex-cli')
  assert.equal(afterCodex?.signedIn, null, 'a custom-provider route must not be pinned to signed out after logout')
})
