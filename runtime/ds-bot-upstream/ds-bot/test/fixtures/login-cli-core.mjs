// Shared core for the fake login CLI fixtures (fake-claude-login/fake-codex-login/
// fake-grok-login). A real CLI never runs in tests; this library reproduces the
// public login state machine each official CLI is documented to expose:
//
//   browser flow  — the CLI prints an authorization URL the user opens by hand
//                   (Claude Code console login) or opens a loopback listener and
//                   prints only the instructions (Codex browser login).
//   device flow   — the CLI prints a verification URL plus a one-time user code
//                   and polls until the user completes it (codex login --device-auth,
//                   grok login --device-auth).
//
// Credentials live in per-home fake files only — never real keychains, never a
// real config dir — so profile isolation is testable through environment
// variables exactly the way the production adapters isolate CLIs:
//   Claude  CLAUDE_CONFIG_DIR/credentials.json   (fallback probe file .credentials.json)
//   Codex   CODEX_HOME/auth.json
//   Grok    GROK_HOME/auth.json (or GROK_AUTH_PATH when the harness allows it)
//
// Behavior knobs (env, uppercase):
//   <CLI>_FAKE_FLOW        'browser' | 'device'   (per-CLI default applies)
//   <CLI>_FAKE_SCENARIO    'success' | 'slow' | 'hang' | 'fail' | 'deny' | 'invalid-url' | 'leak'
//   <CLI>_FAKE_STREAM      'stdout' | 'stderr' | 'mixed'   where the human text goes
//   <CLI>_FAKE_ANSI        '1' wraps key lines in ANSI color sequences
//   <CLI>_FAKE_CHUNKED     '1' splits long lines across several writes (incremental parse)
//   <CLI>_FAKE_URL         override the printed authorization/verification URL
//   <CLI>_FAKE_AUTH_DIR    override the credential directory (tests point it at a tmp home)
//   <CLI>_FAKE_COMPLETE    path of a trigger file: the login completes when it appears
//   <CLI>_FAKE_TIMEOUT_MS  how long a login waits before giving up (default 30000)
//   <CLI>_FAKE_DELAY_MS    how long 'slow' takes before completing (default 1500)
//   <CLI>_FAKE_EXIT_AFTER  ms the process lingers after a finished login (default 0)
//
// The completion trigger file lets a test act as the user's browser without any
// network: writing any content to <CLI>_FAKE_COMPLETE simulates the OAuth callback
// or the device-code confirmation. On completion the CLI writes its credential
// file, prints a success line, and exits 0.
//
// 'leak' prints lines shaped like real token dumps (access_token=..., refresh_token
// query parameters in URLs). It must never be accepted as a challenge: the tests
// use it to prove the parser drops secrets instead of surfacing them.

import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const esc = c => `[${c}m`

function makeIo({ stream, ansi, chunked }) {
  const out = process.stdout
  const err = process.stderr
  const writeRaw = (target, text) => new Promise((resolve) => target.write(text, resolve))
  const paint = text => (ansi ? `${esc('1;36')}${text}${esc('0')}` : text)
  async function emit(text, { key = false } = {}) {
    const targets = stream === 'mixed' && key ? [out, err]
      : stream === 'stderr' ? [err] : [out]
    const line = paint(text)
    for (const target of targets) {
      if (chunked && line.length > 24) {
        // Split the line mid-token and flush between pieces: the production parser
        // must accumulate partial lines instead of waiting for newline boundaries.
        const cuts = [Math.floor(line.length / 3), Math.floor((line.length * 2) / 3)]
        await writeRaw(target, line.slice(0, cuts[0]))
        await new Promise(r => setTimeout(r, 15))
        await writeRaw(target, line.slice(cuts[0], cuts[1]))
        await new Promise(r => setTimeout(r, 15))
        await writeRaw(target, `${line.slice(cuts[1])}\n`)
      } else {
        await writeRaw(target, `${line}\n`)
      }
    }
  }
  return { emit, out, err }
}

function envOf(cli, name, fallback) {
  const value = process.env[`${cli}_FAKE_${name}`]
  return value === undefined || value === '' ? fallback : value
}

function authDirFor(cli, defaults) {
  const override = envOf(cli, 'AUTH_DIR')
  if (override) return override
  const { envKey, envAlt, defaultHomeDir } = defaults
  const isolated = process.env[envKey]
  if (isolated) return isolated
  if (envAlt && process.env[envAlt]) return dirname(process.env[envAlt])
  if (envAlt) {
    // GROK_AUTH_PATH names the file itself, not the directory.
  }
  return join(process.env.HOME ?? process.env.USERPROFILE ?? process.cwd(), defaultHomeDir)
}

function authFileFor(cli, defaults) {
  const fileOverride = defaults.fileEnvKey ? process.env[defaults.fileEnvKey] : undefined
  if (fileOverride && fileOverride.trim() !== '') return fileOverride
  return join(authDirFor(cli, defaults), defaults.fileName)
}

export function credentialShape(cli) {
  // Deliberately-shaped fake credentials: tests assert on their existence, never
  // on contents, and the contents are obviously not real tokens.
  return JSON.stringify({
    fake: true,
    cli: cli.toLowerCase(),
    account: { label: `${cli.toLowerCase()}-fake-user@example.invalid` },
    issued_at: new Date().toISOString(),
  }, null, 2)
}

export function isLoggedIn(file) {
  try {
    const text = readFileSync(file, 'utf8')
    const data = JSON.parse(text)
    return data?.fake === true
  } catch {
    return false
  }
}

async function waitFor(triggerFile, timeoutMs, { onTick } = {}) {
  const start = Date.now()
  for (;;) {
    if (triggerFile && existsSync(triggerFile)) return 'completed'
    if (Date.now() - start > timeoutMs) return 'timeout'
    if (onTick) onTick()
    await new Promise(r => setTimeout(r, 60))
  }
}

export async function runLoginCli(cli, defaults) {
  const [, , subcommand, ...rest] = process.argv
  const flow = envOf(cli, 'FLOW', defaults.flow)
  const scenario = envOf(cli, 'SCENARIO', 'success')
  const stream = envOf(cli, 'STREAM', 'stdout')
  const ansi = envOf(cli, 'ANSI', '') === '1'
  const chunked = envOf(cli, 'CHUNKED', '') === '1'
  const timeoutMs = Number(envOf(cli, 'TIMEOUT_MS', '30000'))
  const slowMs = Number(envOf(cli, 'DELAY_MS', '1500'))
  const lingerMs = Number(envOf(cli, 'EXIT_AFTER', '0'))
  const io = makeIo({ stream, ansi, chunked })
  const authFile = authFileFor(cli, defaults)

  const authUrl = envOf(cli, 'URL', defaults.authUrl)
  const deviceUrl = envOf(cli, 'DEVICE_URL', defaults.deviceUrl ?? defaults.authUrl)
  const userCode = envOf(cli, 'USER_CODE', defaults.userCode ?? 'FAKE-CODE-42')

  const completeFile = envOf(cli, 'COMPLETE', join(dirname(authFile), `${cli.toLowerCase()}-complete.trigger`))

  const finishLogin = async (ok, message) => {
    if (ok) {
      mkdirSync(dirname(authFile), { recursive: true })
      writeFileSync(authFile, credentialShape(cli))
      await io.emit(defaults.successLine, { key: true })
      if (message) await io.emit(message)
      process.exitCode = 0
    }
    if (lingerMs > 0) await new Promise(r => setTimeout(r, lingerMs))
  }

  // Ignore option flags and their values when identifying the subcommand: the
  // production harness may pass `login --leader-socket <path> --device-auth`.
  const positional = []
  for (let i = 0; i < rest.length + 1; i += 1) {
    const arg = i === 0 ? subcommand : rest[i - 1]
    if (arg === undefined) continue
    if (arg === '--leader-socket') { i += 1; continue }
    if (arg.startsWith('--')) continue
    positional.push(arg)
  }
  const cmd = positional

  // codex login [--device-auth] | grok login [--device-auth|--oauth] | claude [auth] login
  const isLogin = cmd[0] === 'login' || (cmd[0] === 'auth' && cmd[1] === 'login') || (cmd.length === 0 && defaults.loginOnBare === true)
  const isStatus = (cmd[0] === 'login' && cmd[1] === 'status') || (cmd[0] === 'auth' && cmd[1] === 'status') || (cmd[0] === 'status')
  const isLogout = cmd[0] === 'logout' || (cmd[0] === 'auth' && cmd[1] === 'logout')

  if (isStatus) {
    if (isLoggedIn(authFile)) {
      await io.emit(defaults.statusInLine, { key: true })
      process.exitCode = 0
    } else {
      await io.emit(defaults.statusOutLine, { key: true })
      process.exitCode = defaults.statusOutExit ?? 1
    }
    return
  }

  if (isLogout) {
    rmSync(authFile, { force: true })
    await io.emit(defaults.logoutLine, { key: true })
    process.exitCode = 0
    return
  }

  if (!isLogin) {
    await io.emit(`${defaults.name}: unknown command ${cmd.join(' ') || '(none)'}`)
    process.exitCode = 2
    return
  }

  if (isLoggedIn(authFile) && scenario !== 'hang') {
    await io.emit(defaults.alreadyInLine, { key: true })
    process.exitCode = 0
    return
  }

  // <CLI>_FAKE_MARKER: when set, every login appends start/end lines with its pid.
  // Tests read it to prove the host never runs two concurrent logins per account.
  const marker = envOf(cli, 'MARKER')
  if (marker) {
    mkdirSync(dirname(marker), { recursive: true })
    appendFileSync(marker, `start ${process.pid}\n`)
    process.on('exit', () => {
      try { appendFileSync(marker, `end ${process.pid}\n`) } catch {}
    })
  }

  const acceptsTypedCode = envOf(cli, 'CODE_IN') || envOf(cli, 'ACCEPTS_CODE', '') === '1'

  if (scenario === 'invalid-url') {
    // A compromised or buggy CLI printing dangerous URLs: the host must refuse them.
    await io.emit(`Open this URL to authenticate: javascript:alert(1)`)
    await io.emit(`Or try: http://169.254.169.254/latest/meta-data`)
    await io.emit(`Or try: http://evil.example.com/callback?code=abc`)
    process.exitCode = 1
    return
  }

  if (scenario === 'leak') {
    // Output shaped like a verbose token dump, in every spelling a CLI debug log
    // actually uses: query parameters, encoded ones, fragments, JSON fields and
    // an echoed paste-back code. None of it may surface in a challenge, status
    // view or error text; tests scan for the absence of these exact markers.
    await io.emit(`Paste this link in your browser: ${authUrl}`)
    await io.emit(`debug: access_token=FAKELEAK-access-9x7q`)
    await io.emit(`debug: refresh_token=FAKELEAK-refresh-2m4z`)
    await io.emit(`debug: GET ${authUrl}?code=FAKELEAK-callback-code&state=rawstate`)
    await io.emit(`debug: redirect ${authUrl}?state=x%26code%3DFAKELEAK-encoded-code`)
    await io.emit(`debug: fragment ${authUrl}#code=FAKELEAK-fragment-code`)
    await io.emit(`debug: json {"access_token":"FAKELEAK-json-access","refresh_token":"FAKELEAK-json-refresh"}`)
    await io.emit(`debug: echo of pasted code FAKELEAK-echoed-paste`)
    const result = await waitFor(completeFile, timeoutMs)
    if (result === 'completed') await finishLogin(true)
    else {
      await io.emit('Timed out waiting for authentication.')
      process.exitCode = 1
    }
    return
  }

  if (scenario === 'expires-first') {
    // A CLI that prints the expiry line before any URL: the parser must not
    // trip over a challenge object that does not exist yet.
    await io.emit('This code expires in 10 minutes.')
    for (const line of defaults.deviceLines({ deviceUrl, userCode })) {
      await io.emit(line, { key: true })
    }
    const result = await waitFor(completeFile, timeoutMs)
    if (result === 'completed') await finishLogin(true)
    else {
      await io.emit('Timed out waiting for authentication.')
      process.exitCode = 1
    }
    return
  }

  if (scenario === 'flood') {
    // A runaway CLI streaming endless bytes without newlines. The host must
    // cap what it buffers instead of letting the process memory grow without
    // bound; the login must fail rather than wait out the full login timeout.
    await io.emit('Device authorization requested.')
    const floodChunk = `${'x'.repeat(4096)}`
    const startedAt = Date.now()
    while (Date.now() - startedAt < timeoutMs * 2) {
      const canContinue = process.stdout.write(floodChunk)
      if (!canContinue) await new Promise(r => process.stdout.once('drain', r))
    }
    process.exitCode = 1
    return
  }

  if (scenario === 'fail') {
    await io.emit(`Error: authentication server unreachable (fake)`, { key: true })
    process.exitCode = 1
    return
  }

  if (scenario === 'deny') {
    await io.emit(flow === 'device' ? defaults.deviceIntroLine : defaults.introLine, { key: true })
    await waitFor(completeFile, timeoutMs)
    await io.emit('Authentication was denied or cancelled.', { key: true })
    process.exitCode = 1
    return
  }

  if (flow === 'device') {
    // Device authorization: verification URL + user code, then poll. Real device
    // flows print how long the code is valid; the host parses that expiry.
    for (const line of defaults.deviceLines({ deviceUrl, userCode })) {
      await io.emit(line, { key: true })
    }
    await io.emit(`This code expires in 10 minutes.`, { key: true })
  } else {
    // Browser flow: instructions plus the authorization URL. Codex additionally
    // listens on a loopback port; the fake prints the same hint without binding.
    for (const line of defaults.browserLines({ authUrl })) {
      await io.emit(line, { key: true })
    }
  }

  if (scenario === 'hang') {
    // Never completes: the host's cancel/dispose must kill it. An unsettled
    // top-level promise alone would trip Node's unsettled-TLA exit (code 13),
    // so the process parks on a timer handle instead and truly stays alive.
    setTimeout(() => {}, 86400_000)
    await new Promise(() => {})
  }

  // Manual authorization-code paste-back: CLIs whose OAuth cannot open a loopback
  // callback show a code in the browser and wait for it in the terminal. The fake
  // accepts the code on stdin exactly like that terminal flow. For fixture-level
  // tests <CLI>_FAKE_CODE_IN may also point at a file containing the typed code.
  // A wrong code prints an error and exits 1; the expected code completes the
  // login. <CLI>_FAKE_EXPECT_CODE overrides the expected code.
  if (acceptsTypedCode) {
    const codeInFile = envOf(cli, 'CODE_IN')
    const expected = envOf(cli, 'EXPECT_CODE', defaults.expectCode ?? userCode)
    await io.emit('Paste the authorization code here:', { key: true })
    let typedResolve
    const typedPromise = new Promise(resolve => { typedResolve = resolve })
    let typedRest = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => {
      typedRest += chunk
      let at
      while ((at = typedRest.indexOf('\n')) !== -1) {
        const line = typedRest.slice(0, at).trim()
        typedRest = typedRest.slice(at + 1)
        typedResolve({ type: 'stdin', text: line })
      }
    })
    let fileTimer
    const filePromise = codeInFile
      ? waitFor(codeInFile, timeoutMs).then(result => result === 'completed'
        ? { type: 'file', text: readFileSync(codeInFile, 'utf8').trim() }
        : { type: 'timeout' })
      : new Promise((resolve) => { fileTimer = setTimeout(() => resolve({ type: 'timeout' }), timeoutMs) })
    const arrival = await Promise.race([typedPromise, filePromise])
    clearTimeout(fileTimer)
    process.stdin.pause()
    if (arrival.type === 'timeout') {
      await io.emit('Timed out waiting for the authorization code.', { key: true })
      process.exit(1)
    }
    if (arrival.text !== expected) {
      // A real CLI echoes the pasted line back in its failure output. The host
      // must scrub the echo verbatim; tests scan the error text for its absence.
      await io.emit(`Invalid authorization code "${arrival.text}". Login failed.`, { key: true })
      process.exit(1)
    }
    await finishLogin(true)
    process.exit(0)
  }

  const waitMs = scenario === 'slow' ? Math.max(timeoutMs, slowMs + 500) : timeoutMs
  const started = Date.now()
  const result = await waitFor(completeFile, waitMs)
  if (result === 'completed') {
    if (scenario === 'slow' && Date.now() - started < slowMs) {
      await new Promise(r => setTimeout(r, slowMs - (Date.now() - started)))
    }
    await finishLogin(true)
    return
  }
  await io.emit('Timed out waiting for authentication.', { key: true })
  process.exitCode = 1
}

// Per-CLI realistic samples. These mimic the documented shape of each official
// CLI's output closely enough for incremental line parsing: the key facts (an
// https URL, an optional user code, an expiry hint) appear as plain text lines.
export const CLI_DEFAULTS = {
  CLAUDE: {
    name: 'claude',
    flow: 'browser',
    envKey: 'CLAUDE_CONFIG_DIR',
    fileEnvKey: null,
    defaultHomeDir: '.claude',
    fileName: '.credentials.json',
    authUrl: 'https://claude.ai/oauth/authorize?client_id=fake-claude&response_type=code&redirect_uri=https%3A%2F%2Fconsole.anthropic.com%2Foauth%2Fcode%2Fcallback',
    introLine: 'Browser didn\'t open? Use the url below to sign in',
    successLine: 'Login successful. You are now signed in to Claude.',
    alreadyInLine: 'You are already signed in.',
    statusInLine: 'Logged in as claude-fake-user@example.invalid',
    statusOutLine: 'Not logged in · Please run /login',
    logoutLine: 'Successfully logged out.',
    statusOutExit: 1,
    browserLines: ({ authUrl }) => [
      'Browser didn\'t open? Use the url below to sign in',
      '',
      authUrl,
      '',
      'Waiting for authentication to complete…',
    ],
    deviceLines: ({ deviceUrl, userCode }) => [
      'To authenticate, open the following URL:',
      deviceUrl,
      `and enter the code: ${userCode}`,
    ],
    deviceIntroLine: 'Starting device authorization…',
  },
  CODEX: {
    name: 'codex',
    flow: 'device',
    envKey: 'CODEX_HOME',
    fileEnvKey: null,
    defaultHomeDir: '.codex',
    fileName: 'auth.json',
    authUrl: 'https://auth.openai.com/oauth/authorize?client_id=fake-codex&response_type=code',
    deviceUrl: 'https://auth.openai.com/codex/device',
    userCode: 'FCOD-E42A',
    successLine: 'Successfully logged in',
    alreadyInLine: 'Already logged in',
    statusInLine: 'Logged in using ChatGPT',
    statusOutLine: 'Not logged in',
    logoutLine: 'Successfully logged out',
    statusOutExit: 1,
    browserLines: ({ authUrl }) => [
      'Starting local login server on http://localhost:1455',
      `If your browser did not open, navigate to this URL to authenticate:`,
      '',
      authUrl,
    ],
    deviceLines: ({ deviceUrl, userCode }) => [
      'Device authorization requested.',
      `Open ${deviceUrl} in a browser and enter the code`,
      userCode,
      'Waiting for device authorization…',
    ],
    deviceIntroLine: 'Device authorization requested.',
    loginOnBare: false,
  },
  GROK: {
    name: 'grok',
    flow: 'device',
    envKey: 'GROK_HOME',
    fileEnvKey: 'GROK_AUTH_PATH',
    defaultHomeDir: '.grok',
    fileName: 'auth.json',
    authUrl: 'https://accounts.x.ai/oauth/authorize?client_id=fake-grok&response_type=code',
    deviceUrl: 'https://accounts.x.ai/device',
    userCode: 'GRK-0042',
    successLine: '✓ Login successful',
    alreadyInLine: '✓ Already logged in',
    statusInLine: '✓ Logged in to Grok',
    statusOutLine: '✗ Not logged in',
    logoutLine: '✓ Logged out',
    statusOutExit: 1,
    browserLines: ({ authUrl }) => [
      'Opening browser for authentication…',
      `If the browser doesn't open, visit:`,
      authUrl,
    ],
    deviceLines: ({ deviceUrl, userCode }) => [
      'Grok CLI Device Login',
      `1. Open ${deviceUrl}`,
      `2. Enter code: ${userCode}`,
      'Waiting for confirmation…',
    ],
    deviceIntroLine: 'Grok CLI Device Login',
  },
}
