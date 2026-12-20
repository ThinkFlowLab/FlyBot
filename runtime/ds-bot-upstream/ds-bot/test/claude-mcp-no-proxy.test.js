// #3347: the local-claude-code engine spawns claude.exe without loopback entries
// in NO_PROXY/no_proxy. Bun-backed claude.exe routes even 127.0.0.1 through
// HTTP_PROXY/HTTPS_PROXY, so the loopback MCP server looks unreachable
// (ECONNREFUSED), the CLI never retries, and team tools stay dead for the whole
// process. These tests pin the fix end to end: the spawned environment always
// excludes loopback from proxies (with a real child process proving its
// proxy-aware HTTP client bypasses a live, rejecting proxy for the LoopbackMcp
// server), and a `system/init` that reports the dsbot server failed produces
// one correlated reconnect request whose control_response verdict decides
// whether a visible diagnostic appears.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'
import { LoopbackMcp } from '../src/host/local-agents/mcp.js'
import { withLoopbackNoProxy } from '../src/host/local-agents/discover.js'

const MCP = { url: 'http://127.0.0.1:4399/mcp', token: 'test-token' }
const LOOPBACK_ENTRIES = ['127.0.0.1', 'localhost', '::1', '[::1]']
const LOOPBACK_LIST = LOOPBACK_ENTRIES.join(',')
// The fake CLI child connects with undici's EnvHttpProxyAgent — a real,
// proxy-aware HTTP client that honors HTTP_PROXY/HTTPS_PROXY and NO_PROXY the
// way a CLI's own runtime would. It is ds-bot's dependency, so its entry file
// is handed to the fixture (spawned in a temp dir with no resolution context)
// as an absolute file URL.
const UNDICI_URL = import.meta.resolve('undici')

// cleanEnv() merges process.env, so proxy variables the developer's shell or CI
// runner sets (NO_PROXY included) leak into every spawned child. On Windows the
// leak is worse: the case-insensitive environment answers `no_proxy` with
// NO_PROXY's value, so a test asserting the lowercase key is absent can never
// pass there. Every test here isolates the whole proxy family and restores it.
function isolateProxyEnv(t) {
  const saved = {}
  for (const key of Object.keys(process.env)) {
    if (!/^(?:https?_proxy|no_proxy|all_proxy)$/iu.test(key)) continue
    saved[key] = process.env[key]
    delete process.env[key]
  }
  t.after(() => {
    for (const key of Object.keys(process.env)) {
      if (/^(?:https?_proxy|no_proxy|all_proxy)$/iu.test(key) && !(key in saved)) delete process.env[key]
    }
    for (const [key, value] of Object.entries(saved)) process.env[key] = value
  })
}

function writeFixture(dir) {
  const path = join(dir, 'fake-claude-mcp.mjs')
  // The fixture is a real child process, not an in-process mock: it logs its
  // own environment keys, speaks the stream-json init/result protocol, answers
  // mcp_reconnect control requests with a control_response the way the real CLI
  // does, and — when FIXTURE_MCP_URL is set — itself performs proxy-aware JSON-RPC
  // against the loopback MCP server, proving which route the child's own
  // environment gave its HTTP traffic.
  writeFileSync(path, `import { appendFileSync } from 'node:fs'
import undici from ${JSON.stringify(UNDICI_URL)}

const log = process.env.FIXTURE_LOG
const writeLog = (entry) => {
  if (log) appendFileSync(log, JSON.stringify(entry) + '\\n')
}
writeLog({
  marker: 'env',
  NO_PROXY: process.env.NO_PROXY ?? null,
  no_proxy: process.env.no_proxy ?? null,
  noProxyKeys: Object.keys(process.env).filter(k => /^no_proxy$/i.test(k)),
  HTTP_PROXY: process.env.HTTP_PROXY ?? null,
  http_proxy: process.env.http_proxy ?? null,
})

// Proxy-aware JSON-RPC exactly as the child process's own environment dictates:
// EnvHttpProxyAgent reads HTTP_PROXY/HTTPS_PROXY/NO_PROXY from process.env.
async function postJson(url, token, payload) {
  try {
    const response = await undici.fetch(url, {
      method: 'POST',
      dispatcher: new undici.EnvHttpProxyAgent(),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify(payload),
    })
    let body = null
    try { body = await response.json() } catch {}
    return { status: response.status, body }
  } catch (error) {
    return { status: null, error: String(error && error.message ? error.message : error) }
  }
}

async function proxyCheck() {
  const url = process.env.FIXTURE_MCP_URL
  if (!url) return
  const token = process.env.FIXTURE_MCP_TOKEN ?? ''
  const call = (id, method) => ({ jsonrpc: '2.0', id, method, params: method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fake-cli', version: '0' } } : {} })
  const init = await postJson(url, token, call(1, 'initialize'))
  const initOk = init.status === 200 && init.body != null && init.body.error == null && init.body.result != null
  const list = await postJson(url, token, call(2, 'tools/list'))
  const listOk = list.status === 200 && list.body != null && list.body.error == null && list.body.result != null
  writeLog({
    marker: 'proxy_check',
    initStatus: init.status,
    initOk,
    initError: init.error ?? null,
    listStatus: list.status,
    listOk,
    toolCount: listOk && Array.isArray(list.body.result.tools) ? list.body.result.tools.length : null,
  })
}

// FIXTURE_NON_LOOPBACK_URL probes a host that matches nothing in the no_proxy
// list: the rejecting test proxy answers 502 when traffic reaches it, so a 502
// (or a proxy CONNECT failure) proves non-exempt traffic still uses the proxy.
async function nonLoopbackCheck() {
  const url = process.env.FIXTURE_NON_LOOPBACK_URL
  if (!url) return
  const probe = await postJson(url, '', { probe: true })
  writeLog({ marker: 'non_loopback_check', status: probe.status, error: probe.error ?? null, hitProxy: probe.status === 502 })
}

const initServers = process.env.FIXTURE_INIT_MCP_SERVERS
const initPayload = { type: 'system', subtype: 'init', session_id: 'claude-mcp-test' }
if (initServers !== undefined) initPayload.mcp_servers = JSON.parse(initServers)

const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n')
const initRepeat = Number.parseInt(process.env.FIXTURE_INIT_REPEAT ?? '1', 10) || 1
for (let i = 0; i < initRepeat; i += 1) send(initPayload)

let rest = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  rest += chunk
  let at
  while ((at = rest.indexOf('\\n')) !== -1) {
    const line = rest.slice(0, at).trim()
    rest = rest.slice(at + 1)
    if (line === '') continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.type === 'control_request') {
      writeLog({ marker: 'control_request', request: msg.request, request_id: msg.request_id ?? null })
      if (msg.request?.subtype === 'mcp_reconnect') {
        // The real CLI answers a control_request with a control_response that
        // echoes the request_id: success once the server reconnects, error with
        // the failure text. FIXTURE_RECONNECT_RESULT picks which, NONE stands
        // in for an old CLI that never answers control requests, WRONG_ID sends
        // a mismatched echo ahead of the real answer, and
        // FIXTURE_RECONNECT_DELAY_MS postpones the answer past the turn.
        const reconnectError = process.env.FIXTURE_RECONNECT_RESULT === 'error'
        const answer = reconnectError
          ? { subtype: 'error', request_id: msg.request_id, error: 'Error: connect ECONNREFUSED 127.0.0.1' }
          : { subtype: 'success', request_id: msg.request_id }
        // A response for a DIFFERENT request id (permissions and other control
        // flows answer the same way) must never satisfy the reconnect wait.
        if (process.env.FIXTURE_RECONNECT_WRONG_ID === '1') {
          send({ type: 'control_response', response: { subtype: 'success', request_id: 'not-the-reconnect-id' } })
        }
        if (process.env.FIXTURE_RECONNECT_RESULT !== 'NONE') {
          const delay = Number.parseInt(process.env.FIXTURE_RECONNECT_DELAY_MS ?? '0', 10) || 0
          if (delay > 0) setTimeout(() => send({ type: 'control_response', response: answer }), delay).unref()
          else send({ type: 'control_response', response: answer })
        }
      }
      continue
    }
    if (msg.type !== 'user') continue
    const text = (msg.message?.content ?? []).filter(b => b.type === 'text').map(b => b.text ?? '').join('\\n')
    send({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok: ' + text }] } })
    send({ type: 'result', subtype: 'success', session_id: 'claude-mcp-test', result: 'ok: ' + text, usage: { input_tokens: 1, output_tokens: 1 } })
    void proxyCheck()
    void nonLoopbackCheck()
  }
})
`)
  return path
}

// Waits until a spawned child's `close` event fires — the point where the OS
// has reaped the process and released its working-directory handle. On Windows
// the engines terminate children through an async `taskkill /T /F` spawn that
// returns before the target tree actually exits, so any cleanup that skips
// this wait can hit EPERM/EBUSY when removing the child's cwd under load. The
// bounded fallback matches stopChildAndRemoveDir: it keeps cleanup moving when
// a wedged child never closes, and it is cleared as soon as `close` lands so
// no stray timer survives the test.
async function waitForChildClose(child, timeoutMs = 2_000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  await new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      child.off?.('close', finish)
      child.off?.('error', finish)
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    child.once('close', finish)
    child.once('error', finish)
  })
}

async function stopChildAndRemoveDir(child, dir) {
  if (child && child.exitCode === null && child.signalCode === null) {
    const closed = new Promise((resolve) => {
      const timer = setTimeout(resolve, 2_000)
      child.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    try { child.kill() } catch {}
    await closed
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

async function openFixture(t, { env = {}, engineEnv, mcp, mcpReconnectTimeoutMs } = {}) {
  isolateProxyEnv(t)
  const dir = mkdtempSync(join(tmpdir(), 'dsb-claude-mcp-'))
  let engine
  // ClaudeEngine.close() only fires the asynchronous termination and returns:
  // on Windows taskkill /T /F has not even reaped the fixture child yet, so the
  // temp dir (the child's cwd) still carries an open directory handle when this
  // hook runs. The child is captured at open() time — session.kill() clears
  // session.child synchronously, so tests that kill early would otherwise leave
  // this hook with nothing to wait on — and `close` is awaited before rmSync.
  let fixtureChild
  t.after(async () => {
    const closing = waitForChildClose(fixtureChild)
    await engine?.close()
    await closing
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const fixture = writeFixture(dir)
  const log = join(dir, 'fixture.log')
  engine = new ClaudeEngine('local-claude-code', {
    name: 'Claude Code', kind: 'claude', command: process.execPath,
    args: [fixture],
    env: { ...engineEnv, FIXTURE_LOG: log, ...env },
  }, { findExecutable: path => path, ...(mcpReconnectTimeoutMs === undefined ? {} : { mcpReconnectTimeoutMs }) })
  const session = await engine.open('s-mcp', { cwd: dir, mcp })
  fixtureChild = session.child
  return { engine, session, log, dir }
}

function logEntries(log) {
  let text = ''
  try { text = readFileSync(log, 'utf8') } catch { return [] }
  return text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}

// Polls the fixture log: the init event is read asynchronously after the first
// prompt reaches the CLI, so the reconnect request lands a few ticks later.
async function waitForEntries(log, count, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const entries = logEntries(log)
    if (entries.length >= count) return entries
    if (Date.now() > deadline) return entries
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

async function waitForEntry(log, predicate, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const entry = logEntries(log).find(predicate)
    if (entry !== undefined) return entry
    if (Date.now() > deadline) return undefined
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

async function drainTurn(session) {
  const seen = []
  for (;;) {
    const event = await session.next()
    seen.push(event)
    if (event.type === 'done' || event.type === 'error') return seen
  }
}

// Events that arrive after the turn's `done` (a control_response verdict is
// one) are still consumed through next(): the session queue keeps them in order.
async function nextEvent(session, timeoutMs = 5_000) {
  let timer
  try {
    return await Promise.race([
      session.next(),
      new Promise(resolve => { timer = setTimeout(() => resolve(undefined), timeoutMs) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

const isUnavailableWarning = event => event?.type === 'status' && /Team tools unavailable/.test(event.text)

// A control_response verdict can land before the turn's result or after it —
// stdin order decides, and both are correct. Collect everything through the
// verdict whichever side of `done` it falls on.
async function collectThroughVerdict(session, events, predicate, timeoutMs = 5_000) {
  const all = [...events]
  if (all.some(predicate)) return all
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return all
    const event = await nextEvent(session, remaining)
    if (event === undefined) return all
    all.push(event)
    if (predicate(event)) return all
  }
}

// A real HTTP proxy that refuses everything with 502 and records each request:
// any traffic routed through it both counts as a hit and fails the caller.
async function startRejectingProxy(t) {
  let hits = 0
  const server = createServer((request, response) => {
    hits += 1
    response.writeHead(502, { 'content-type': 'text/plain' })
    response.end('rejecting test proxy')
  })
  await new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', resolve)
    server.once('error', reject)
  })
  t.after(() => {
    server.close()
    server.closeAllConnections?.()
  })
  return {
    hits: () => hits,
    url: `http://127.0.0.1:${server.address().port}`,
  }
}

function openLoopbackMcp(t, tools = [{ name: 'message_bot', description: 'Message another Bot' }]) {
  const mcp = new LoopbackMcp(() => tools, async () => ({ text: 'ok', isError: false }))
  t.after(() => mcp.close())
  return mcp.listen().then(() => mcp)
}

test('withLoopbackNoProxy adds the loopback entries to an env without NO_PROXY', () => {
  const env = { PATH: '/bin' }
  const out = withLoopbackNoProxy(env, { platform: 'linux' })
  assert.equal(out.NO_PROXY, LOOPBACK_LIST)
  assert.equal(out.no_proxy, LOOPBACK_LIST)
  assert.equal(env.NO_PROXY, undefined, 'the input env is not mutated')
})

test('withLoopbackNoProxy keeps each spelling independent and never duplicates loopback entries', () => {
  const out = withLoopbackNoProxy({ NO_PROXY: 'internal.example, localhost,127.0.0.1' }, { platform: 'linux' })
  assert.equal(out.NO_PROXY, 'internal.example,localhost,127.0.0.1,::1,[::1]')
  assert.equal(out.no_proxy, out.NO_PROXY)
  // Odd casing folds away without leaving duplicate keys; existing lower keeps its own list.
  const folded = withLoopbackNoProxy({ No_Proxy: 'CORP.EXAMPLE,LOCALHOST', no_proxy: 'other.example,corp.example' }, { platform: 'linux' })
  const keys = Object.keys(folded).filter(key => key.toUpperCase() === 'NO_PROXY')
  assert.deepEqual(keys.sort(), ['NO_PROXY', 'no_proxy'])
  assert.equal(folded.no_proxy, 'other.example,corp.example,127.0.0.1,localhost,::1,[::1]')
  assert.equal(folded.NO_PROXY, 'other.example,corp.example,127.0.0.1,localhost,::1,[::1]')
  // When both canonical spellings exist, each preserves its own exclusion list
  // so an overridden uppercase `*` is never promoted into lowercase `no_proxy`.
  const split = withLoopbackNoProxy({ NO_PROXY: '*', no_proxy: 'local.example' }, { platform: 'linux' })
  assert.equal(split.NO_PROXY, '*')
  assert.equal(split.no_proxy, 'local.example,127.0.0.1,localhost,::1,[::1]')
  const reverseSplit = withLoopbackNoProxy({ NO_PROXY: 'corp.example', no_proxy: '*' }, { platform: 'linux' })
  assert.equal(reverseSplit.NO_PROXY, 'corp.example,127.0.0.1,localhost,::1,[::1]')
  assert.equal(reverseSplit.no_proxy, '*')
})

test('withLoopbackNoProxy preserves only the exact literal * wildcard and curl empty-string fallback', () => {
  // curl honors `*` only when the raw string is literally `*` (and falls back
  // across spellings only on literal `''`, not whitespace `' '`).
  for (const input of [
    { NO_PROXY: '*' },
    { no_proxy: '*' },
    { NO_PROXY: '*', no_proxy: '' },
    { NO_PROXY: '', no_proxy: '*' },
  ]) {
    const out = withLoopbackNoProxy(input, { platform: 'linux' })
    assert.equal(out.NO_PROXY, '*', `input ${JSON.stringify(input)}`)
    assert.equal(out.no_proxy, '*')
  }
  for (const raw of [' * ', '*,*', '*,', 'corp.internal, *']) {
    const out = withLoopbackNoProxy({ no_proxy: raw }, { platform: 'linux' })
    assert.notEqual(out.no_proxy, '*', `must not promote ${JSON.stringify(raw)} into bare *`)
    assert.ok(out.no_proxy.includes('127.0.0.1') && out.no_proxy.includes('localhost'))
  }
  const whitespaceLower = withLoopbackNoProxy({ NO_PROXY: '*', no_proxy: ' ' }, { platform: 'linux' })
  assert.equal(whitespaceLower.NO_PROXY, '*')
  assert.equal(whitespaceLower.no_proxy, LOOPBACK_LIST, 'whitespace-only no_proxy must not fall back to uppercase *')
})

test('withLoopbackNoProxy on win32 emits exactly one key and picks the narrow exemption over a conflicting wildcard', () => {
  // The Windows environment block is case-insensitive: several case variants
  // would merge unpredictably in the child (sorting decides which value wins),
  // so a narrow exemption could silently turn into a global bypass or the other
  // way round. On win32 the merge must collapse everything into ONE key whose
  // value follows the POSIX lowercase-first preference.
  const conflict = withLoopbackNoProxy({ NO_PROXY: '*', no_proxy: 'corp.example' }, { platform: 'win32' })
  const keys = Object.keys(conflict)
  assert.deepEqual(keys, ['NO_PROXY'], 'exactly one key survives, no case duplicates')
  assert.equal(conflict.NO_PROXY, 'corp.example,127.0.0.1,localhost,::1,[::1]', 'the narrow lowercase exemption wins over the uppercase wildcard and is never promoted into *')
  // The reverse conflict keeps the wildcard: lowercase is the effective reader.
  const wildcard = withLoopbackNoProxy({ NO_PROXY: 'corp.example', no_proxy: '*' }, { platform: 'win32' })
  assert.deepEqual(Object.keys(wildcard), ['NO_PROXY'])
  assert.equal(wildcard.NO_PROXY, '*')
  // An empty odd-cased duplicate must not shadow a real value.
  const odd = withLoopbackNoProxy({ No_Proxy: '', no_Proxy: 'corp.example' }, { platform: 'win32' })
  assert.equal(odd.NO_PROXY, 'corp.example,127.0.0.1,localhost,::1,[::1]', 'the first NON-EMPTY odd casing counts')
  // Only an odd casing at all still merges fine.
  const onlyOdd = withLoopbackNoProxy({ No_Proxy: 'corp.example' }, { platform: 'win32' })
  assert.deepEqual(Object.keys(onlyOdd), ['NO_PROXY'])
  assert.equal(onlyOdd.NO_PROXY, 'corp.example,127.0.0.1,localhost,::1,[::1]')
  // POSIX keeps the two-spelling behavior untouched.
  const posix = withLoopbackNoProxy({ NO_PROXY: '*', no_proxy: 'corp.example' }, { platform: 'darwin' })
  assert.deepEqual(Object.keys(posix).sort(), ['NO_PROXY', 'no_proxy'])
  assert.equal(posix.NO_PROXY, '*')
  assert.equal(posix.no_proxy, 'corp.example,127.0.0.1,localhost,::1,[::1]')
})

test('claude spawn env carries loopback NO_PROXY merged with the existing entries when MCP is configured (#3347)', async (t) => {
  const { session, log } = await openFixture(t, {
    mcp: MCP,
    engineEnv: { HTTP_PROXY: 'http://proxy.example:8080', HTTPS_PROXY: 'http://proxy.example:8080', NO_PROXY: 'corp.internal' },
  })
  await session.prompt([{ type: 'text', text: 'hello' }])
  await drainTurn(session)
  const [env] = await waitForEntries(log, 1)
  assert.ok(env, 'the fixture logged its environment')
  if (process.platform === 'win32') {
    // Windows environment blocks are case-insensitive: the engine deliberately
    // writes exactly one NO_PROXY key so variants cannot merge unpredictably,
    // and a lowercase lookup answers with that same single value.
    assert.deepEqual(env.noProxyKeys, ['NO_PROXY'], `exactly one no_proxy key reaches the child: ${env.noProxyKeys}`)
  } else {
    assert.deepEqual(env.noProxyKeys.sort(), ['NO_PROXY', 'no_proxy'], 'exactly the two canonical keys reach the child, no case duplicates')
  }
  for (const key of ['NO_PROXY', 'no_proxy']) {
    const entries = String(env[key] ?? '').split(',')
    assert.ok(entries.includes('corp.internal'), `${key} keeps the user's existing entries: ${env[key]}`)
    for (const loopback of LOOPBACK_ENTRIES) {
      assert.ok(entries.includes(loopback), `${key} bypasses the proxy for ${loopback}: ${env[key]}`)
    }
  }
})

test('claude spawn env also carries loopback NO_PROXY when only lowercase no_proxy was set', async (t) => {
  const { session, log } = await openFixture(t, {
    mcp: MCP,
    engineEnv: { no_proxy: 'lan.example' },
  })
  await session.prompt([{ type: 'text', text: 'hello' }])
  await drainTurn(session)
  const [env] = await waitForEntries(log, 1)
  assert.equal(env.NO_PROXY, 'lan.example,127.0.0.1,localhost,::1,[::1]')
  if (process.platform === 'win32') {
    // One merged key only: the lowercase lookup answers with the same value.
    assert.deepEqual(env.noProxyKeys, ['NO_PROXY'])
    assert.equal(env.no_proxy, env.NO_PROXY)
  } else {
    assert.equal(env.no_proxy, env.NO_PROXY)
  }
})

test('claude spawn env is untouched when no MCP server is configured', async (t) => {
  const { session, log } = await openFixture(t, {
    engineEnv: { NO_PROXY: 'corp.internal' },
  })
  await session.prompt([{ type: 'text', text: 'hello' }])
  await drainTurn(session)
  const [env] = await waitForEntries(log, 1)
  assert.equal(env.NO_PROXY, 'corp.internal', 'without team tools there is no loopback MCP traffic to protect')
  assert.deepEqual(env.noProxyKeys, ['NO_PROXY'], 'only the inherited key reaches the child')
  if (process.platform === 'win32') {
    // Windows environment blocks are case-insensitive: the lowercase readout
    // answers with the uppercase key's value, and no distinct key exists.
    assert.equal(env.no_proxy, 'corp.internal')
  } else {
    assert.equal(env.no_proxy, null, 'a POSIX child has no lowercase key unless one was inherited')
  }
})

test('claude --mcp-config stays HTTP and the loopback server answers the configured URL', async (t) => {
  const mcp = await openLoopbackMcp(t)
  const { session } = await openFixture(t, { mcp })
  await session.prompt([{ type: 'text', text: 'hello' }])
  await drainTurn(session)
  const args = session.child.spawnargs
  const config = JSON.parse(args[args.indexOf('--mcp-config') + 1])
  assert.equal(config.mcpServers.dsbot.type, 'http')
  assert.equal(config.mcpServers.dsbot.url, mcp.url)
  // The server the config points at is up before the CLI starts, so the only
  // way it could be unreachable is interference (a proxy); nothing in the
  // engine defers or skips it. The probe goes through a bare undici Agent:
  // Node 24's global fetch honors the ambient proxy environment with a
  // dispatcher that snapshots the proxy hosts at spawn yet re-reads
  // no_proxy live, so isolateProxyEnv deleting the whole family would leave
  // even 127.0.0.1 routed through a dead proxy for this probe alone.
  const undici = (await import(UNDICI_URL)).default
  const direct = new undici.Agent()
  t.after(() => direct.close())
  const response = await undici.fetch(config.mcpServers.dsbot.url, {
    dispatcher: direct,
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: config.mcpServers.dsbot.headers.Authorization },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'probe', version: '0' } } }),
  }).catch(error => error)
  assert.ok(!(response instanceof Error), `loopback MCP answers directly: ${response.message}`)
  assert.equal(response.status, 200)
})

// The contract test's control half: a proxy-aware client in a child whose
// environment lacks the loopback exclusions MUST hit the rejecting proxy for a
// 127.0.0.1 URL and fail — otherwise the engine test below could pass vacuously.
test('control: without loopback NO_PROXY the child process routes even 127.0.0.1 through the proxy', async (t) => {
  isolateProxyEnv(t)
  const dir = mkdtempSync(join(tmpdir(), 'dsb-claude-mcp-control-'))
  let child
  t.after(() => stopChildAndRemoveDir(child, dir))
  const fixture = writeFixture(dir)
  const log = join(dir, 'fixture.log')
  const proxy = await startRejectingProxy(t)
  const mcp = await openLoopbackMcp(t)
  child = spawn(process.execPath, [fixture], {
    env: {
      ...process.env,
      HTTP_PROXY: proxy.url,
      HTTPS_PROXY: proxy.url,
      FIXTURE_LOG: log,
      FIXTURE_MCP_URL: mcp.url,
      FIXTURE_MCP_TOKEN: mcp.token,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  // The fixture performs its proxy-aware MCP check after the first user
  // message, exactly as in the engine-driven tests.
  child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }) + '\n')
  const entry = await waitForEntry(log, item => item.marker === 'proxy_check')
  assert.ok(entry, 'the child performed its proxy-aware MCP check')
  assert.equal(proxy.hits() > 0, true, `the proxy saw the child's loopback traffic (${proxy.hits()} hits)`)
  assert.notEqual(entry.initStatus, 200, 'initialize did not complete through the rejecting proxy')
  assert.equal(entry.initOk, false)
  assert.equal(entry.listOk, false)
})

// The contract test's fix half: with the engine's spawned environment the same
// child performs real proxy-aware JSON-RPC against the real LoopbackMcp server
// and completes a 200 initialize AND tools/list with zero proxy hits — the
// child's own NO_PROXY is what bypasses the active proxy. A 401 would surface
// as initOk/listOk false here; only genuine 200 JSON-RPC answers count.
test('the spawned child bypasses a live proxy for the loopback MCP server and completes real JSON-RPC (#3347)', async (t) => {
  const proxy = await startRejectingProxy(t)
  const mcp = await openLoopbackMcp(t)
  const { session, log } = await openFixture(t, {
    mcp,
    engineEnv: { HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url },
    env: { FIXTURE_MCP_URL: mcp.url, FIXTURE_MCP_TOKEN: mcp.token },
  })
  await session.prompt([{ type: 'text', text: 'hello' }])
  await drainTurn(session)
  const entry = await waitForEntry(log, item => item.marker === 'proxy_check')
  assert.ok(entry, 'the child performed its proxy-aware MCP check')
  assert.equal(proxy.hits(), 0, 'no traffic reached the proxy: the child bypassed it for loopback')
  assert.equal(entry.initStatus, 200, `initialize answered HTTP 200 (initError: ${entry.initError})`)
  assert.equal(entry.initOk, true, 'initialize returned a real JSON-RPC result, not a 401 or an error')
  assert.equal(entry.listStatus, 200, `tools/list answered HTTP 200`)
  assert.equal(entry.listOk, true, 'tools/list returned a real JSON-RPC result')
  assert.equal(entry.toolCount, 1, 'the real LoopbackMcp served its tool list to the child')
})

test('system/init with a failed dsbot server emits one mcp_reconnect, then warns when the reconnect fails (#3347)', async (t) => {
  const { session, log } = await openFixture(t, {
    mcp: MCP,
    env: {
      FIXTURE_INIT_MCP_SERVERS: JSON.stringify([{ name: 'dsbot', status: 'failed' }]),
      FIXTURE_RECONNECT_RESULT: 'error',
    },
  })
  await session.prompt([{ type: 'text', text: 'hello' }])
  const events = await drainTurn(session)
  // The control_response verdict can land on either side of the turn's result;
  // what matters is the single warning it produces, with the CLI's real error.
  // Statuses are counted after the full verdict collection: `reconnecting` is
  // a strict prefix of `reconnected`, so a loose regex would count the success
  // or failure verdict twice and flake with event timing.
  const all = await collectThroughVerdict(session, events, isUnavailableWarning)
  // Positive log counts poll for the entry: the CLI answers over the same pipe
  // it logs to, but file writes are only guaranteed visible once observed.
  assert.ok(await waitForEntry(log, entry => entry.marker === 'control_request' && entry.request?.subtype === 'mcp_reconnect'), 'the reconnect request reaches the CLI')
  const reconnects = logEntries(log).filter(entry => entry.marker === 'control_request' && entry.request?.subtype === 'mcp_reconnect')
  assert.equal(reconnects.length, 1, 'exactly one reconnect request reaches the CLI')
  assert.equal(reconnects[0].request.serverName, 'dsbot')
  assert.ok(reconnects[0].request_id, 'the reconnect request carries its correlation id')
  const reconnectingCount = all.filter(event => event.type === 'status' && /reconnecting/i.test(event.text)).length
  const warnings = all.filter(isUnavailableWarning)
  assert.equal(reconnectingCount, 1, `exactly one reconnecting status, got ${JSON.stringify(all.filter(event => event.type === 'status'))}`)
  assert.equal(warnings.length, 1, `the failed reconnect produces exactly one visible warning, got ${JSON.stringify(all.filter(event => event.type === 'status'))}`)
  assert.match(warnings[0].text, /ECONNREFUSED/, 'the diagnostic carries the CLI\'s connection error')
  // And nothing repeats after the verdict.
  assert.equal(await nextEvent(session, 150), undefined, 'no duplicate warnings follow')
  assert.equal(events.at(-1).type, 'done', 'the turn itself is not disturbed')
})

test('system/init with a failed dsbot server that reconnects cleanly never warns', async (t) => {
  const { session, log } = await openFixture(t, {
    mcp: MCP,
    env: { FIXTURE_INIT_MCP_SERVERS: JSON.stringify([{ name: 'dsbot', status: 'failed' }]) },
  })
  await session.prompt([{ type: 'text', text: 'hello' }])
  const events = await drainTurn(session)
  const isReconnected = event => event?.type === 'status' && /reconnected/.test(event.text)
  // Count every status only after the verdict is fully collected: the success
  // line `reconnected` shares the `reconnect` prefix, so counts must compare
  // the reconnecting wait and the reconnected verdict separately.
  const all = await collectThroughVerdict(session, events, isReconnected)
  assert.ok(await waitForEntry(log, entry => entry.marker === 'control_request' && entry.request?.subtype === 'mcp_reconnect'), 'the reconnect request reaches the CLI')
  const reconnects = logEntries(log).filter(entry => entry.marker === 'control_request' && entry.request?.subtype === 'mcp_reconnect')
  assert.equal(reconnects.length, 1)
  assert.equal(all.filter(event => event.type === 'status' && /reconnecting/i.test(event.text)).length, 1, 'exactly one reconnecting status while the verdict was pending')
  assert.equal(all.filter(isReconnected).length, 1, 'exactly one reconnected verdict closes the loop')
  assert.equal(all.filter(isUnavailableWarning).length, 0, 'a recovered server never shows the unavailable warning')
  assert.equal(await nextEvent(session, 150), undefined, 'no duplicate statuses follow the verdict')
  assert.equal(events.at(-1).type, 'done', 'the turn itself is not disturbed')
})

test('repeated failed system/init frames send one reconnect and never repeat their statuses', async (t) => {
  const { session, log } = await openFixture(t, {
    mcp: MCP,
    env: {
      FIXTURE_INIT_MCP_SERVERS: JSON.stringify([{ name: 'dsbot', status: 'failed' }]),
      FIXTURE_INIT_REPEAT: '3',
    },
  })
  await session.prompt([{ type: 'text', text: 'hello' }])
  const events = await drainTurn(session)
  // The control_response verdict can land before or after the turn's `done`:
  // count the reconnecting wait and the reconnected verdict only after the
  // whole verdict is collected, and never match them with one loose regex
  // (`reconnecting` is a strict prefix of `reconnected`).
  const isReconnected = event => event?.type === 'status' && /reconnected/.test(event.text)
  const all = await collectThroughVerdict(session, events, isReconnected)
  assert.ok(await waitForEntry(log, entry => entry.marker === 'control_request' && entry.request?.subtype === 'mcp_reconnect'), 'the reconnect request reaches the CLI')
  const reconnects = logEntries(log).filter(entry => entry.marker === 'control_request' && entry.request?.subtype === 'mcp_reconnect')
  assert.equal(reconnects.length, 1, 'repeated init frames never resend the reconnect')
  assert.equal(all.filter(event => event.type === 'status' && /reconnecting/i.test(event.text)).length, 1, 'exactly one reconnecting status across all init frames')
  assert.equal(all.filter(isReconnected).length, 1, 'exactly one reconnected verdict')
  assert.equal(all.filter(isUnavailableWarning).length, 0, 'no unavailable warning')
  assert.equal(await nextEvent(session, 150), undefined, 'no statuses repeat after the verdict')
})

test('system/init with a connected dsbot server emits neither reconnect nor warning', async (t) => {
  const { session, log } = await openFixture(t, {
    mcp: MCP,
    env: { FIXTURE_INIT_MCP_SERVERS: JSON.stringify([{ name: 'dsbot', status: 'connected' }]) },
  })
  await session.prompt([{ type: 'text', text: 'hello' }])
  const events = await drainTurn(session)
  await new Promise(resolve => setTimeout(resolve, 150))
  const reconnects = logEntries(log).filter(entry => entry.marker === 'control_request')
  assert.equal(reconnects.length, 0)
  assert.equal(events.filter(event => event.type === 'status').length, 0)
  assert.equal(events.at(-1).type, 'done')
})

test('system/init with a pending dsbot server (cached tools, lazy connect) emits neither reconnect nor warning', async (t) => {
  const { session, log } = await openFixture(t, {
    mcp: MCP,
    env: { FIXTURE_INIT_MCP_SERVERS: JSON.stringify([{ name: 'dsbot', status: 'pending' }]) },
  })
  await session.prompt([{ type: 'text', text: 'hello' }])
  const events = await drainTurn(session)
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(logEntries(log).filter(entry => entry.marker === 'control_request').length, 0)
  assert.equal(events.filter(event => event.type === 'status').length, 0)
})

test('system/init without MCP fields on an older CLI is not treated as a failure', async (t) => {
  const { session, log } = await openFixture(t, { mcp: MCP })
  await session.prompt([{ type: 'text', text: 'hello' }])
  const events = await drainTurn(session)
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(logEntries(log).filter(entry => entry.marker === 'control_request').length, 0)
  assert.equal(events.filter(event => event.type === 'status').length, 0)
})

test('system/init with a dsbot server absent from the list warns once but sends no reconnect the CLI cannot use', async (t) => {
  const { session, log } = await openFixture(t, {
    mcp: MCP,
    env: { FIXTURE_INIT_MCP_SERVERS: JSON.stringify([]) },
  })
  await session.prompt([{ type: 'text', text: 'hello' }])
  const events = await drainTurn(session)
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(logEntries(log).filter(entry => entry.marker === 'control_request').length, 0, 'the server never loaded, so a reconnect has nothing to reconnect')
  const warnings = events.filter(event => event.type === 'status' && /Team tools unavailable/.test(event.text))
  assert.equal(warnings.length, 1, 'the missing server is surfaced exactly once')
})

test('system/init MCP handling stays silent when no MCP server was ever configured', async (t) => {
  const { session, log } = await openFixture(t, {
    env: { FIXTURE_INIT_MCP_SERVERS: JSON.stringify([]) },
  })
  await session.prompt([{ type: 'text', text: 'hello' }])
  const events = await drainTurn(session)
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(logEntries(log).filter(entry => entry.marker === 'control_request').length, 0)
  assert.equal(events.filter(event => event.type === 'status').length, 0)
})

// The narrow exemptions must stay narrow: a target that is NOT loopback keeps
// routing through the proxy — otherwise the merge accidentally granted a global
// bypass, the exact regression a case-variant collapse on Windows could cause.
test('a non-loopback target still routes through the proxy when NO_PROXY carries only narrow exemptions', async (t) => {
  isolateProxyEnv(t)
  const dir = mkdtempSync(join(tmpdir(), 'dsb-claude-mcp-narrow-'))
  let child
  t.after(() => stopChildAndRemoveDir(child, dir))
  const fixture = writeFixture(dir)
  const log = join(dir, 'fixture.log')
  const proxy = await startRejectingProxy(t)
  const mcp = await openLoopbackMcp(t)
  // `nonexistent.invalid` matches nothing in the merged no_proxy list, so the
  // probe can only even reach the network THROUGH the proxy: a 502 (or the
  // proxy refusing its CONNECT) proves non-exempt traffic is still proxied,
  // while the loopback MCP check in the same child bypasses the same proxy.
  child = spawn(process.execPath, [fixture], {
    env: {
      ...process.env,
      HTTP_PROXY: proxy.url,
      HTTPS_PROXY: proxy.url,
      NO_PROXY: withLoopbackNoProxy({ NO_PROXY: 'corp.example' }, { platform: 'linux' }).NO_PROXY,
      FIXTURE_LOG: log,
      FIXTURE_MCP_URL: mcp.url,
      FIXTURE_MCP_TOKEN: mcp.token,
      FIXTURE_NON_LOOPBACK_URL: 'http://nonexistent.invalid/never-reachable',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }) + '\n')
  const entry = await waitForEntry(log, item => item.marker === 'non_loopback_check')
  assert.ok(entry, 'the child probed the non-exempt host')
  assert.equal(entry.hitProxy, true, 'non-exempt traffic was routed through the proxy (502), the exemptions stayed narrow')
  const mcpEntry = await waitForEntry(log, item => item.marker === 'proxy_check')
  assert.ok(mcpEntry, 'the child performed its loopback MCP check')
  assert.equal(mcpEntry.initOk, true, 'loopback MCP still bypasses the proxy with 200 initialize')
  assert.equal(proxy.hits() > 0, true, 'the proxy genuinely saw traffic, so the bypass above is not vacuous')
})

// An old CLI never answers control requests: the reconnect wait is bounded, the
// pending id and timer are cleaned up, and the verdict surfaces once.
test('an old CLI that never answers the reconnect produces one bounded timeout warning and cleans up', async (t) => {
  const { session, log } = await openFixture(t, {
    mcp: MCP,
    mcpReconnectTimeoutMs: 300,
    env: {
      FIXTURE_INIT_MCP_SERVERS: JSON.stringify([{ name: 'dsbot', status: 'failed' }]),
      FIXTURE_RECONNECT_RESULT: 'NONE',
    },
  })
  await session.prompt([{ type: 'text', text: 'hello' }])
  const events = await drainTurn(session)
  // The timeout verdict can land after the turn's result; collect through it.
  const all = await collectThroughVerdict(session, events, isUnavailableWarning)
  // The engine starts its deadline when it writes the request, so the timeout
  // verdict can theoretically beat the CLI's own log flush by milliseconds:
  // poll for the entry instead of assuming the verdict implies it landed.
  assert.ok(await waitForEntry(log, entry => entry.marker === 'control_request' && entry.request?.subtype === 'mcp_reconnect'), 'the reconnect request was sent')
  const reconnects = logEntries(log).filter(entry => entry.marker === 'control_request' && entry.request?.subtype === 'mcp_reconnect')
  assert.equal(reconnects.length, 1, 'the reconnect request was sent once')
  const reconnectingCount = all.filter(event => event.type === 'status' && /reconnecting/i.test(event.text)).length
  const warnings = all.filter(isUnavailableWarning)
  assert.equal(reconnectingCount, 1, `exactly one reconnecting status, got ${JSON.stringify(all.filter(event => event.type === 'status'))}`)
  assert.equal(warnings.length, 1, 'the unanswered reconnect warns exactly once instead of hanging forever')
  assert.match(warnings[0].text, /never answered/, 'the diagnostic says the CLI never answered, distinguishing it from a refusal')
  assert.equal(session.pendingMcpReconnectId, undefined, 'the pending correlation id is cleaned up after the timeout')
  assert.equal(session.mcpReconnectTimer, undefined, 'the timeout timer fired and is gone')
  assert.equal(await nextEvent(session, 150), undefined, 'nothing repeats after the timeout verdict')
})

// Permission answers and other control flows respond through the same
// control_response envelope: only the reconnect's own correlation id may
// consume the pending wait.
test('a control_response with a mismatched request_id never consumes the pending reconnect', async (t) => {
  const { session, log } = await openFixture(t, {
    mcp: MCP,
    mcpReconnectTimeoutMs: 5_000,
    env: {
      FIXTURE_INIT_MCP_SERVERS: JSON.stringify([{ name: 'dsbot', status: 'failed' }]),
      FIXTURE_RECONNECT_WRONG_ID: '1',
      FIXTURE_RECONNECT_RESULT: 'error',
    },
  })
  await session.prompt([{ type: 'text', text: 'hello' }])
  const events = await drainTurn(session)
  const all = await collectThroughVerdict(session, events, isUnavailableWarning)
  assert.ok(await waitForEntry(log, entry => entry.marker === 'control_request' && entry.request?.subtype === 'mcp_reconnect'), 'the reconnect request reaches the CLI')
  const reconnects = logEntries(log).filter(entry => entry.marker === 'control_request' && entry.request?.subtype === 'mcp_reconnect')
  assert.equal(reconnects.length, 1)
  // The wrong-id `success` answer arrived first: if it had consumed the wait,
  // the session would show a false `reconnected` and swallow the real error.
  assert.equal(all.filter(event => event.type === 'status' && /reconnected/.test(event.text)).length, 0, 'the mismatched response was ignored, no false success verdict')
  const warnings = all.filter(isUnavailableWarning)
  assert.equal(warnings.length, 1, 'the real error answer still produced its verdict')
  assert.match(warnings[0].text, /ECONNREFUSED/)
  assert.equal(session.pendingMcpReconnectId, undefined, 'the matching verdict still cleaned the pending id')
  assert.equal(await nextEvent(session, 150), undefined)
})

// A child that exits while its reconnect is still unanswered must not leak the
// pending id or the timeout timer into the host (the wait can never resolve).
test('a child exiting mid-reconnect clears the pending wait and timer without a spurious warning', async (t) => {
  const { session, log } = await openFixture(t, {
    mcp: MCP,
    mcpReconnectTimeoutMs: 10_000,
    env: {
      FIXTURE_INIT_MCP_SERVERS: JSON.stringify([{ name: 'dsbot', status: 'failed' }]),
      FIXTURE_RECONNECT_RESULT: 'NONE',
    },
  })
  await session.prompt([{ type: 'text', text: 'hello' }])
  await drainTurn(session)
  const reconnectEntry = await waitForEntry(log, entry => entry.marker === 'control_request' && entry.request?.subtype === 'mcp_reconnect')
  assert.ok(reconnectEntry, 'the reconnect request reached the CLI')
  assert.ok(session.pendingMcpReconnectId !== undefined, 'the wait is pending when the child is still alive')
  session.kill()
  assert.equal(session.pendingMcpReconnectId, undefined, 'killing the child clears the pending correlation id')
  assert.equal(session.mcpReconnectTimer, undefined, 'killing the child clears the deadline timer')
  // And no late verdict or warning can appear for a dead child.
  assert.equal(await nextEvent(session, 150), undefined, 'no events follow the kill')
})

test('waitForChildClose does not resolve before a slowly exiting child closes (cleanup ordering regression)', async (t) => {
  // Regression pin for the Windows cleanup race: an engine kill is asynchronous
  // there (taskkill /T /F), so cleanup that proceeds on engine.close() alone can
  // rmSync the child's cwd while the process is still alive. The child occupies
  // the directory as its cwd and exits on its own clock: it only starts its
  // ~250ms exit timer AFTER stdin delivers 'exit\n' (or closes), so the parent
  // controls the timing deterministically on every platform — no signals are
  // involved, because child.kill() on Windows is an immediate TerminateProcess
  // that never runs a JS handler and would end the test in ~3ms regardless of
  // what waitForChildClose does. waitForChildClose can therefore only satisfy
  // the ordering assertions if it truly waits for the close event.
  const dir = mkdtempSync(join(tmpdir(), 'dsb-claude-mcp-cleanup-'))
  // node:test runs t.after hooks in FIFO registration order, so splitting
  // cleanup into an early rmSync hook plus a later close hook would remove
  // the child's cwd BEFORE the process is reaped — the exact EPERM race this
  // test exists to prevent. One single hook with try/finally is the only
  // correct shape: wait for close first, remove the directory last.
  t.after(async () => {
    try {
      const closing = waitForChildClose(child)
      try { child.kill() } catch {}
      await closing
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })
  const script = join(dir, 'slow-exit.mjs')
  const readyFile = join(dir, 'slow-exit.ready')
  writeFileSync(script, `
    import { writeFileSync } from 'node:fs'
    const exitAt = Number(process.env.SLOW_EXIT_MS ?? '250')
    let started = false
    const startTimer = () => {
      if (started) return
      started = true
      setTimeout(() => process.exit(0), exitAt)
    }
    process.stdin.on('data', (chunk) => { if (String(chunk).includes('exit')) startTimer() })
    process.stdin.on('end', startTimer)
    process.stdin.resume()
    // Keep the process alive indefinitely until the timer fires.
    setTimeout(() => {}, 30_000)
    // Handshake: the parent must not write 'exit\\n' before the listeners above
    // are installed, or the cue would be lost and the child would run out its
    // 30s lifetime instead of the scripted ~250ms.
    writeFileSync(process.env.SLOW_EXIT_READY_FILE, 'ready')
  `)
  const child = spawn(process.execPath, [script], {
    cwd: dir,
    env: { ...process.env, SLOW_EXIT_MS: '250', SLOW_EXIT_READY_FILE: readyFile },
    stdio: ['pipe', 'ignore', 'ignore'],
  })

  // Wait for the child's stdin listeners to be installed before signalling.
  // Bounded so a failing child cannot hang the test.
  const readyDeadline = Date.now() + 5_000
  let ready = false
  while (Date.now() < readyDeadline) {
    try {
      if (readFileSync(readyFile, 'utf8') === 'ready') { ready = true; break }
    } catch {}
    if (child.exitCode !== null || child.signalCode !== null) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(ready, 'the slow-exit child never signalled readiness — fixture broken, not the cleanup ordering')

  const started = Date.now()
  const waiting = waitForChildClose(child)
  child.stdin.end('exit\n')
  await waiting
  const elapsed = Date.now() - started
  assert.equal(child.exitCode, 0, `the child must exit cleanly on its own clock (exitCode ${child.exitCode}, signal ${child.signalCode})`)
  assert.ok(
    elapsed >= 100,
    `waitForChildClose resolved after ${elapsed}ms although the child only exits at ~250ms — it did not wait for close`,
  )
  // The dir the child occupied as its cwd is removable once close landed, with no EPERM.
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})
