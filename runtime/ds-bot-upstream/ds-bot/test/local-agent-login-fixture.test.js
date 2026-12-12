// Self-tests for the fake login CLI fixtures. These pin the fixtures' own
// behavior — output shapes, credential files, scenario knobs — so the account
// tests can trust them as stand-ins for the official CLIs. They run entirely
// against temporary homes; nothing here touches a real credential or network.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const FIXTURE = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const CLIS = {
  claude: { file: FIXTURE('fake-claude-login.mjs'), envKey: 'CLAUDE_CONFIG_DIR', homeDir: '.claude', credFile: '.credentials.json', flow: 'browser' },
  codex: { file: FIXTURE('fake-codex-login.mjs'), envKey: 'CODEX_HOME', homeDir: '.codex', credFile: 'auth.json', flow: 'device' },
  grok: { file: FIXTURE('fake-grok-login.mjs'), envKey: 'GROK_HOME', homeDir: '.grok', credFile: 'auth.json', flow: 'device' },
}

function runCli(fixture, args, { env = {}, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fixture, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const killer = setTimeout(() => {
      child.kill('SIGTERM')
      reject(new Error(`fake CLI timed out: ${args.join(' ')}`))
    }, timeoutMs)
    killer.unref?.()
    child.on('error', reject)
    child.on('close', code => {
      clearTimeout(killer)
      resolve({ code, stdout, stderr, output: stdout + stderr })
    })
  })
}

// Starts a login in the background and completes it by writing the trigger
// file, the way a test plays the user's browser.
function loginInBackground(fixture, args, env) {
  const child = spawn(process.execPath, [fixture, ...args], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  const done = new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', code => resolve({ code, stdout, stderr, output: stdout + stderr }))
  })
  return { child, done, output: () => stdout + stderr }
}

const CLI_UPPER = { claude: 'CLAUDE', codex: 'CODEX', grok: 'GROK' }

for (const [name, cli] of Object.entries(CLIS)) {
  test(`fake ${name}: device/browser login prints https URL, completes on trigger, writes credentials in its own home only`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), `dsb-fake-${name}-`))
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
    const home = join(root, 'home')
    const confDir = join(home, cli.homeDir)
    const upper = CLI_UPPER[name]
    const trigger = join(confDir, `${name}-complete.trigger`)
    const env = {
      HOME: home,
      USERPROFILE: home,
      [cli.envKey]: confDir,
      [`${upper}_FAKE_COMPLETE`]: trigger,
    }
    const loginArgs = name === 'claude' ? ['auth', 'login'] : ['login', '--device-auth']
    const { child, done } = loginInBackground(cli.file, loginArgs, env)
    // Give the CLI a moment to print its challenge, then complete it.
    await new Promise(r => setTimeout(r, 400))
    mkdirSync(dirname(trigger), { recursive: true })
    writeFileSync(trigger, 'done')
    const result = await Promise.race([done, new Promise((_, reject) => setTimeout(() => reject(new Error('login did not finish')), 6000))])
    assert.equal(child.killed, false)
    assert.equal(result.code, 0, `login should succeed: ${result.output}`)
    // The challenge output carries an https URL from the official domain family.
    const urls = result.output.match(/https:\/\/[^\s"']+/g) ?? []
    assert.ok(urls.length > 0, 'an authorization URL is printed')
    for (const url of urls) {
      const parsed = new URL(url.replace(/[.,;]+$/, ''))
      assert.equal(parsed.protocol, 'https:', 'fixture only prints https authorization URLs')
    }
    if (cli.flow === 'device') assert.match(result.output, /code/i, 'device flow prints a user code')
    // Credentials land in the isolated config dir and nowhere near a real home.
    const credPath = join(confDir, cli.credFile)
    assert.ok(existsSync(credPath), `credentials written at ${credPath}`)
    const creds = JSON.parse(readFileSync(credPath, 'utf8'))
    assert.equal(creds.fake, true, 'fixture credentials are marked fake')
    assert.equal(JSON.stringify(creds).includes('access_token'), false, 'fixture credentials never imitate a token shape')
  })

  test(`fake ${name}: a second login reports already signed in; status and logout round-trip`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), `dsb-fake-${name}-round-`))
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
    const home = join(root, 'home')
    const confDir = join(home, cli.homeDir)
    const upper = CLI_UPPER[name]
    const trigger = join(confDir, `${name}-complete.trigger`)
    mkdirSync(confDir, { recursive: true })
    writeFileSync(trigger, 'done') // pre-armed: login completes immediately
    const env = { HOME: home, USERPROFILE: home, [cli.envKey]: confDir, [`${upper}_FAKE_COMPLETE`]: trigger }
    const loginArgs = name === 'claude' ? ['auth', 'login'] : ['login', '--device-auth']
    const first = await runCli(cli.file, loginArgs, { env })
    assert.equal(first.code, 0, first.output)
    const second = await runCli(cli.file, loginArgs, { env })
    assert.equal(second.code, 0)
    assert.match(second.output, /already/i, 'second login is a no-op')
    const status = await runCli(cli.file, name === 'claude' ? ['auth', 'status'] : ['login', 'status'], { env })
    assert.equal(status.code, 0)
    assert.match(status.output, /logged in|signed in/i)
    const logout = await runCli(cli.file, name === 'claude' ? ['auth', 'logout'] : ['logout'], { env })
    assert.equal(logout.code, 0)
    assert.equal(existsSync(join(confDir, cli.credFile)), false, 'logout removes the credential file')
    const out = await runCli(cli.file, name === 'claude' ? ['auth', 'status'] : ['login', 'status'], { env })
    assert.notEqual(out.code, 0, 'signed-out status exits non-zero')
  })

  test(`fake ${name}: login without completion times out and writes no credentials`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), `dsb-fake-${name}-timeout-`))
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
    const home = join(root, 'home')
    const confDir = join(home, cli.homeDir)
    const upper = CLI_UPPER[name]
    const env = {
      HOME: home, USERPROFILE: home,
      [cli.envKey]: confDir,
      [`${upper}_FAKE_TIMEOUT_MS`]: '500',
      [`${upper}_FAKE_COMPLETE`]: join(confDir, 'never-written.trigger'),
    }
    const loginArgs = name === 'claude' ? ['auth', 'login'] : ['login', '--device-auth']
    const result = await runCli(cli.file, loginArgs, { env, timeoutMs: 8000 })
    assert.equal(result.code, 1)
    assert.match(result.output, /timed out/i)
    assert.equal(existsSync(join(confDir, cli.credFile)), false, 'no credentials on timeout')
  })

  test(`fake ${name}: scenario knobs — fail, deny, ansi, chunked, stderr`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), `dsb-fake-${name}-scen-`))
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
    const home = join(root, 'home')
    const confDir = join(home, cli.homeDir)
    const upper = CLI_UPPER[name]
    const loginArgs = name === 'claude' ? ['auth', 'login'] : ['login', '--device-auth']
    const base = { HOME: home, USERPROFILE: home, [cli.envKey]: confDir }

    const fail = await runCli(cli.file, loginArgs, { env: { ...base, [`${upper}_FAKE_SCENARIO`]: 'fail' } })
    assert.equal(fail.code, 1)
    assert.match(fail.output, /error/i)

    const deny = await runCli(cli.file, loginArgs, { env: { ...base, [`${upper}_FAKE_SCENARIO`]: 'deny', [`${upper}_FAKE_TIMEOUT_MS`]: '300' } })
    assert.equal(deny.code, 1)
    assert.match(deny.output, /denied|cancelled/i)

    const ansi = await runCli(cli.file, loginArgs, {
      env: { ...base, [`${upper}_FAKE_ANSI`]: '1', [`${upper}_FAKE_TIMEOUT_MS`]: '300' },
    })
    // eslint-disable-next-line no-control-regex — the assertion is about ESC bytes by design
    assert.match(ansi.stdout + ansi.stderr, /\x1b\[/, 'ansi mode emits escape sequences')
    const url = (ansi.output.match(/https:\/\/[^\s"']+/) ?? [])[0]
    assert.ok(url, 'the URL is still extractable around ANSI noise')

    const chunked = await runCli(cli.file, loginArgs, {
      env: { ...base, [`${upper}_FAKE_CHUNKED`]: '1', [`${upper}_FAKE_TIMEOUT_MS`]: '300' },
    })
    assert.match(chunked.output, /https:\/\//, 'chunked output reassembles to the same lines')

    const stderrRun = await runCli(cli.file, loginArgs, {
      env: { ...base, [`${upper}_FAKE_STREAM`]: 'stderr', [`${upper}_FAKE_TIMEOUT_MS`]: '300' },
    })
    assert.equal(stderrRun.stdout.trim(), '', 'nothing on stdout in stderr mode')
    assert.match(stderrRun.stderr, /https:\/\//, 'challenge text is on stderr')
  })
}

test('fake grok: GROK_AUTH_PATH redirects the credential file, GROK_HOME stays the default root', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-fake-grok-path-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const home = join(root, 'home')
  const grokHome = join(home, 'grok-home')
  const authPath = join(root, 'elsewhere', 'auth.json')
  mkdirSync(dirname(authPath), { recursive: true })
  const trigger = join(grokHome, 'grok-complete.trigger')
  mkdirSync(grokHome, { recursive: true })
  writeFileSync(trigger, 'done')
  const env = {
    HOME: home, USERPROFILE: home,
    GROK_HOME: grokHome,
    GROK_AUTH_PATH: authPath,
    GROK_FAKE_COMPLETE: trigger,
  }
  const login = await runCli(CLIS.grok.file, ['login', '--device-auth'], { env })
  assert.equal(login.code, 0, login.output)
  assert.equal(existsSync(authPath), true, 'GROK_AUTH_PATH wins for the credential file')
  assert.equal(existsSync(join(grokHome, 'auth.json')), false, 'GROK_HOME copy not written when AUTH_PATH set')
})

test('fake claude: browser flow prints no user code; codex device flow does', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-fake-flowdiff-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const envFor = (cli, upper, dir) => ({
    HOME: root, USERPROFILE: root,
    [cli.envKey]: join(root, dir),
    [`${upper}_FAKE_TIMEOUT_MS`]: '400',
    [`${upper}_FAKE_COMPLETE`]: join(root, 'never.trigger'),
  })
  const claude = await runCli(CLIS.claude.file, ['auth', 'login'], { env: envFor(CLIS.claude, 'CLAUDE', 'c') })
  assert.match(claude.output, /https:\/\/claude\.ai\//)
  const codex = await runCli(CLIS.codex.file, ['login', '--device-auth'], { env: envFor(CLIS.codex, 'CODEX', 'x') })
  assert.match(codex.output, /FCOD-E42A/, 'device flow prints the user code')
  const codexBrowser = await runCli(CLIS.codex.file, ['login'], { env: { ...envFor(CLIS.codex, 'CODEX', 'x2'), CODEX_FAKE_FLOW: 'browser' } })
  assert.match(codexBrowser.output, /localhost:1455/, 'browser flow mentions the loopback listener')
})

test('fake cli: leak scenario prints secret-shaped noise a parser must drop', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-fake-leak-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const env = {
    HOME: root, USERPROFILE: root,
    CODEX_HOME: join(root, '.codex'),
    CODEX_FAKE_SCENARIO: 'leak',
    CODEX_FAKE_TIMEOUT_MS: '300',
  }
  const result = await runCli(CLIS.codex.file, ['login', '--device-auth'], { env })
  assert.match(result.output, /access_token=/, 'the leak scenario does emit token-shaped lines (for negative tests)')
  assert.match(result.output, /FAKELEAK-callback-code/, 'raw callback-shaped query strings appear')
  assert.match(result.output, /FAKELEAK-json-access/, 'JSON-shaped credentials appear')
})

test('fake cli: invalid-url scenario prints dangerous urls for whitelist tests', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-fake-badurl-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const env = {
    HOME: root, USERPROFILE: root,
    GROK_HOME: join(root, '.grok'),
    GROK_FAKE_SCENARIO: 'invalid-url',
  }
  const result = await runCli(CLIS.grok.file, ['login', '--device-auth'], { env })
  assert.equal(result.code, 1)
  assert.match(result.output, /javascript:/)
  assert.match(result.output, /http:\/\/169\.254\.169\.254/)
})

test('fake claude: manual code paste-back accepts the right code and rejects a wrong one', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-fake-code-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const home = join(root, 'home')
  const confDir = join(home, '.claude')
  mkdirSync(confDir, { recursive: true })
  const codeFile = join(root, 'typed-code.txt')
  const base = {
    HOME: home, USERPROFILE: home,
    CLAUDE_CONFIG_DIR: confDir,
    CLAUDE_FAKE_CODE_IN: codeFile,
    CLAUDE_FAKE_EXPECT_CODE: 'right-code-123',
    CLAUDE_FAKE_TIMEOUT_MS: '3000',
  }

  // Wrong code: fails, no credentials.
  writeFileSync(codeFile, 'wrong-code-999')
  const wrong = await runCli(CLIS.claude.file, ['auth', 'login'], { env: { ...base } })
  assert.equal(wrong.code, 1)
  assert.match(wrong.output, /invalid authorization code/i)
  assert.equal(existsSync(join(confDir, '.credentials.json')), false)

  // Right code: succeeds and prints the paste prompt first.
  writeFileSync(codeFile, 'right-code-123')
  const right = await runCli(CLIS.claude.file, ['auth', 'login'], { env: { ...base } })
  assert.equal(right.code, 0, right.output)
  assert.match(right.output, /paste the authorization code/i)
  assert.equal(existsSync(join(confDir, '.credentials.json')), true)

  // No code at all: times out without credentials.
  rmSync(join(confDir, '.credentials.json'), { force: true })
  rmSync(codeFile, { force: true })
  const silent = await runCli(CLIS.claude.file, ['auth', 'login'], { env: { ...base, CLAUDE_FAKE_TIMEOUT_MS: '400' } })
  assert.equal(silent.code, 1)
  assert.match(silent.output, /timed out/i)
  assert.equal(existsSync(join(confDir, '.credentials.json')), false)
})
