// P1 hardening contracts for the connector gateway and connector address validation:
// strict parser-based loopback/https validation (the old prefix regex passed
// `http://localhost.evil.com` and `http://127.0.0.1:8080@evil.com` as loopback) and
// the byte cap on buffered tools/list answers. Upstreams are real loopback node:http
// servers; the JSON-RPC payloads are what real streamable-HTTP MCP servers send.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const { createRuntime } = await import('../index.js')
const { fakeContext } = await import('./fake-ctx.js')
const { createGateway, loopbackHttp, isAllowedConnectorUrl, ResponseTooLargeError, DEFAULT_MAX_TOOLS_LIST_BYTES } = await import('../src/host/connectors/gateway.js')

const TEAM = {
  version: 1, mainBotIds: ['m1'], revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {}, exchanges: [], exchangeTurns: {}, questions: {},
}
const teamHome = (extra = {}) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-gw-hard-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEAM, ...extra }))
  return home
}
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))

// close() only settles once every connection is gone; a streamed upstream answer
// can still be open when a test ends, so teardown forces it and awaits the close.
const closeServer = server => new Promise((resolve) => {
  try {
    server.closeAllConnections?.()
    server.close(() => resolve())
  } catch { resolve() }
})

// Polls a condition with a timer the finally block always clears, so no test
// leaves a live timeout behind whether the condition met, timed out, or threw.
const waitUntil = async (condition, { timeoutMs = 3000, stepMs = 10, message = 'condition never met' } = {}) => {
  const deadline = Date.now() + timeoutMs
  let timer
  try {
    for (;;) {
      if (condition()) return
      if (Date.now() > deadline) throw new Error(message)
      await new Promise(resolve => { timer = setTimeout(resolve, stepMs) })
    }
  } finally {
    clearTimeout(timer)
  }
}

const post = (gw, id, rpc) => fetch(gw.urlFor(id), {
  method: 'POST',
  headers: { ...gw.headers(), accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
  body: JSON.stringify(rpc),
  signal: AbortSignal.timeout(5000),
})

// --- strict address validation -----------------------------------------------

test('loopbackHttp parses instead of matching a prefix, so look-alike hosts fail', () => {
  // The prefix-regex bypasses from the audit: all of these matched before.
  for (const url of [
    'http://localhost.evil.com/mcp',
    'http://127.evil.com/mcp',
    'http://127.0.0.1.evil.com/mcp',
    'http://127.0.0.1:8080@evil.com/mcp',
    'http://127.0.0.1%25.evil.com/mcp',
    'ftp://127.0.0.1/mcp',
    'javascript:alert(1)',
    'http://127.0.0.256/mcp',
    'http://[::ffff:127.0.0.1]/mcp',
    'https://127.0.0.1/mcp',
    'https://localhost/mcp',
  ]) assert.equal(loopbackHttp(url), false, url)

  for (const url of [
    'http://127.0.0.1/mcp',
    'http://127.0.0.1:8080/mcp',
    'http://localhost/mcp',
    'http://localhost:8080/mcp',
    'http://[::1]:9000/mcp',
    'http://[0:0:0:0:0:0:0:1]:9000/mcp',
    'http://LOCALHOST/mcp',
    // The same WHATWG parser the HTTP client uses normalizes these to loopback.
    'http://127.1/mcp',
    'http://127.0.1/mcp',
    'http://2130706433/mcp',
    'http://0x7f000001/mcp',
    'http://127.0.0.1./mcp',
    // Userinfo on a real loopback host is parsed away from the host, so it stays loopback.
    'http://user:pass@127.0.0.1:8080/mcp',
  ]) assert.equal(loopbackHttp(url), true, url)

  for (const bad of [undefined, null, '', 'http://', 'not a url', 42, {}]) {
    assert.equal(loopbackHttp(bad), false, String(bad))
  }
})

test('isAllowedConnectorUrl accepts exactly https or strict loopback http', () => {
  for (const url of [
    'https://mcp.example.com/mcp',
    'https://user:pass@mcp.example.com/mcp',
    'http://127.0.0.1:8080/mcp',
    'http://localhost:8080/mcp',
    'http://[::1]:9000/mcp',
  ]) assert.equal(isAllowedConnectorUrl(url), true, url)

  for (const url of [
    'http://localhost.evil.com/mcp',
    'http://127.evil.com/mcp',
    'http://127.0.0.1.evil.com/mcp',
    'http://127.0.0.1:8080@evil.com/mcp',
    'http://mcp.example.com/mcp',
    'ftp://127.0.0.1/mcp',
    'javascript:alert(1)',
    'https://',
    'not a url',
    undefined,
  ]) assert.equal(isAllowedConnectorUrl(url), false, url)
})

test('connector-add rejects non-https non-loopback addresses including the bypass forms', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()

  for (const url of [
    'http://localhost.evil.com/mcp',
    'http://127.evil.com/mcp',
    'http://127.0.0.1.evil.com/mcp',
    'http://127.0.0.1:8080@evil.com/mcp',
    'http://mcp.example.com/mcp',
    'ftp://127.0.0.1/mcp',
    'javascript:alert(1)',
  ]) {
    await assert.rejects(
      rt.connectorEndpoint('connector-add', { name: `Bypass ${url}`, url }),
      /must start with https/,
      url,
    )
  }
  assert.deepEqual(Object.keys(rt.state.connectors ?? {}), [], 'no bypass row is stored')

  for (const [name, url] of [
    ['Loop IPv4', 'http://127.0.0.1:8080/mcp'],
    ['Loop Name', 'http://localhost:8080/mcp'],
    ['Loop IPv6', 'http://[::1]:9000/mcp'],
    ['Secure', 'https://mcp.example.com/mcp'],
  ]) {
    const view = await rt.connectorEndpoint('connector-add', { name, url })
    assert.ok(view.connectors.some(row => row.name === name), `${name} is added`)
  }
})

test('connector-import skips non-https non-loopback addresses and still imports the rest', async (t) => {
  // The fixture covers all three platform locations (macOS, Linux and the
  // Windows %APPDATA% one) so the scan finds it whatever the CI host is, and
  // both HOME and APPDATA are saved and restored around it.
  const fakeHome = mkdtempSync(join(tmpdir(), 'dsb-fakehome-'))
  const appData = join(fakeHome, 'AppData', 'Roaming')
  const servers = {
    'docs': { url: 'https://docs.example.com/mcp' },
    'local-loop': { url: 'http://127.0.0.1:9333/mcp' },
    'evil-suffix': { url: 'http://localhost.evil.com/mcp' },
    'evil-userinfo': { url: 'http://127.0.0.1:8080@evil.com/mcp' },
    'evil-plain': { url: 'http://mcp.example.com/mcp' },
    'jira': { command: 'npx', args: ['-y', 'jira-mcp'], env: { JIRA_TOKEN: 'RAW-SECRET' } },
    // A non-string url must not shadow a valid string serverUrl, and a spec with
    // no string address at all is not a remote server.
    'shadowed': { url: 42, serverUrl: 'https://shadow.example.com/mcp' },
    'broken': { url: { nested: true }, serverUrl: ['https://array.example.com/mcp'] },
  }
  const dirs = [join(fakeHome, 'Library', 'Application Support', 'Claude'), join(fakeHome, '.config', 'Claude'), join(appData, 'Claude')]
  for (const dir of dirs) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'claude_desktop_config.json'), JSON.stringify({ mcpServers: servers }))
  }

  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }); rmSync(fakeHome, { recursive: true, force: true }) })
  await rt.load()
  const realHome = process.env.HOME
  const realAppData = process.env.APPDATA
  const realUserProfile = process.env.USERPROFILE
  process.env.HOME = fakeHome
  process.env.APPDATA = appData
  process.env.USERPROFILE = fakeHome
  t.after(() => {
    if (realHome === undefined) delete process.env.HOME
    else process.env.HOME = realHome
    if (realAppData === undefined) delete process.env.APPDATA
    else process.env.APPDATA = realAppData
    if (realUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = realUserProfile
  })

  const scanned = await rt.connectorEndpoint('connector-import-scan', {})
  const names = scanned.map(entry => `${entry.source}:${entry.name}`)
  for (const name of Object.keys(servers).filter(name => name !== 'broken')) assert.ok(names.includes(`claude:${name}`), `scan still lists ${name}`)
  assert.equal(names.includes('claude:broken'), false, 'a spec without any string address or command is not scanned')
  assert.equal(scanned.find(entry => entry.name === 'shadowed')?.url, 'https://shadow.example.com/mcp', 'the string serverUrl wins over a non-string url')

  const imported = await rt.connectorEndpoint('connector-import', {
    items: Object.keys(servers).map(name => ({ source: 'claude', name })),
  })
  const createdNames = imported.created.map(id => rt.state.connectors[id]?.custom?.name).sort()
  assert.deepEqual(createdNames, ['docs', 'jira', 'local-loop', 'shadowed'], 'https, loopback http and command servers import')
  assert.deepEqual(imported.skipped.map(entry => entry.name).sort(), ['evil-plain', 'evil-suffix', 'evil-userinfo'])
  for (const entry of imported.skipped) assert.match(entry.reason, /must start with https/)
  assert.equal(JSON.stringify(rt.state.connectors).includes('evil.com'), false, 'no bypass address is stored')
  // The imported loopback address is usable: strict validation passes it on purpose.
  const loopId = imported.created.find(id => rt.state.connectors[id]?.custom?.name === 'local-loop')
  assert.equal(rt.state.connectors[loopId].custom.url, 'http://127.0.0.1:9333/mcp')
  // The shadowed import stores the string serverUrl, never the non-string url.
  const shadowId = imported.created.find(id => rt.state.connectors[id]?.custom?.name === 'shadowed')
  assert.equal(rt.state.connectors[shadowId].custom.url, 'https://shadow.example.com/mcp')
  assert.equal(typeof rt.state.connectors[shadowId].custom.url, 'string')
})

test('the gateway itself refuses a connector address that is not https or strict loopback', async (t) => {
  let hits = 0
  const upstream = createServer((req, res) => {
    hits += 1
    req.resume()
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}') })
  })
  await listen(upstream)
  t.after(() => closeServer(upstream))

  let url = `http://127.0.0.1:${upstream.address().port}/mcp`
  const gw = createGateway({
    credential: () => ({ url, headers: {} }),
    readOnly: () => false,
    onUnauthorized: async () => false,
  })
  await gw.listen()
  t.after(() => gw.close())

  // Control: a genuine loopback address is proxied.
  const ok = await post(gw, 'svc', { jsonrpc: '2.0', id: 1, method: 'ping' })
  assert.equal(ok.status, 200)
  assert.equal(hits, 1)

  for (const bad of [
    'http://localhost.evil.com/mcp',
    'http://127.0.0.1.evil.com/mcp',
    'http://127.0.0.1:8080@evil.com/mcp',
    'ftp://127.0.0.1/mcp',
    'definitely not a url',
  ]) {
    url = bad
    const response = await post(gw, 'svc', { jsonrpc: '2.0', id: 2, method: 'ping' })
    assert.equal(response.status, 502, bad)
    assert.deepEqual(await response.json(), { error: 'connector address must be https' })
  }
  assert.equal(hits, 1, 'a rejected address never reaches any upstream')

  // The gateway recovers for the next well-formed address.
  url = `http://127.0.0.1:${upstream.address().port}/mcp`
  const after = await post(gw, 'svc', { jsonrpc: '2.0', id: 3, method: 'ping' })
  assert.equal(after.status, 200)
  assert.equal(hits, 2)
})

test('the retry after a 401 refresh validates the refreshed address before speaking to it', async (t) => {
  let hits = 0
  const upstream = createServer((req, res) => {
    hits += 1
    req.resume()
    req.on('end', () => {
      if (hits % 2 === 1) { res.writeHead(401); res.end(); return }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"jsonrpc":"2.0","id":1,"result":{}}')
    })
  })
  await listen(upstream)
  t.after(() => closeServer(upstream))

  let url = `http://127.0.0.1:${upstream.address().port}/mcp`
  const gw = createGateway({
    credential: () => ({ url, headers: {} }),
    readOnly: () => false,
    onUnauthorized: async () => true,
  })
  await gw.listen()
  t.after(() => gw.close())

  // Control: a refresh that keeps a valid address retries and succeeds.
  const ok = await post(gw, 'svc', { jsonrpc: '2.0', id: 1, method: 'ping' })
  assert.equal(ok.status, 200)
  assert.equal(hits, 2, 'the first attempt 401s and the refresh retry reaches the upstream')

  // A refresh that replaces the credential with a forbidden address must not be
  // spoken to either: the retry validates again before anything leaves the process.
  let refreshed = false
  const gw2 = createGateway({
    credential: () => ({ url: refreshed ? 'http://localhost.evil.com/mcp' : url, headers: {} }),
    readOnly: () => false,
    onUnauthorized: async () => { refreshed = true; return true },
  })
  await gw2.listen()
  t.after(() => gw2.close())
  const before = hits
  const response = await post(gw2, 'svc', { jsonrpc: '2.0', id: 2, method: 'ping' })
  assert.equal(response.status, 502)
  assert.deepEqual(await response.json(), { error: 'connector address must be https' })
  assert.equal(hits, before + 1, 'the first attempt hit the upstream, the evil retry never did')
})

// --- tools/list byte cap ------------------------------------------------------

const TOOLS = [
  { name: 'read-thing', description: 'reads', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'write-thing', description: 'writes', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: false } },
]
const listResult = (id, tools = TOOLS) => JSON.stringify({ jsonrpc: '2.0', id, result: { tools } })

// Writes a payload upstream in fixed-size slices, so the gateway's buffering
// sees chunk boundaries that line up with nothing: fragmentation on purpose.
const writeSlices = (res, payload, sliceBytes) => {
  const buffer = Buffer.from(payload, 'utf8')
  let at = 0
  const writeNext = () => {
    if (at >= buffer.length) { res.end(); return }
    res.write(buffer.subarray(at, at + sliceBytes), () => { at += sliceBytes; setImmediate(writeNext) })
  }
  writeNext()
}

// An upstream that streams an endless chunked tools/list answer, one chunk at a
// time, and records how far it got when the connection closed.
const streamingUpstream = async (t, { chunkBytes = 32 * 1024, chunks = 20, delayMs = 10, sse = false } = {}) => {
  const state = { hits: 0, closed: false, finished: false, writtenAtClose: null }
  const ssePrefix = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"pad":"'
  const sseSuffix = '"}}\n\n'
  const chunk = sse
    ? Buffer.from(`${ssePrefix}${'x'.repeat(Math.max(1, chunkBytes - ssePrefix.length - sseSuffix.length))}${sseSuffix}`, 'utf8')
    : Buffer.alloc(chunkBytes, 'x')
  const server = createServer((req, res) => {
    state.hits += 1
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': sse ? 'text/event-stream' : 'application/json' })
      res.on('error', () => {})
      let sent = 0
      res.on('close', () => { state.closed = true; state.finished = res.writableFinished; state.writtenAtClose = sent })
      const writeNext = () => {
        if (sent >= chunks || res.destroyed || res.writableEnded) return
        // The response is never ended on purpose: a client that kept consuming
        // would still be reading, so `closed` can only mean the stream was destroyed.
        res.write(chunk, () => { sent += 1; setTimeout(writeNext, delayMs) })
      }
      writeNext()
    })
  })
  await listen(server)
  t.after(() => closeServer(server))
  return { server, state }
}

// A normal MCP upstream answering tools/list and tools/call.
const toolsUpstream = async (t, { sse = false } = {}) => {
  const state = { hits: 0, calls: [] }
  const server = createServer((req, res) => {
    state.hits += 1
    const chunks = []
    req.on('data', part => chunks.push(part))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      let rpc = null
      try { rpc = JSON.parse(body) } catch { /* not JSON */ }
      if (rpc?.method === 'tools/list') {
        const payload = listResult(rpc.id)
        if (sse) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(`event: message\ndata: ${payload}\n\n`)
        } else {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(payload)
        }
        return
      }
      state.calls.push(rpc?.params?.name ?? rpc?.method)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc?.id ?? null, result: { content: [] } }))
    })
  })
  await listen(server)
  t.after(() => closeServer(server))
  return { server, state }
}

test('an oversize filtered (read-only) tools/list answers 502, kills the upstream early, and the gateway stays healthy', async (t) => {
  const maxToolsListBytes = 64 * 1024
  const big = await streamingUpstream(t)
  const logs = []
  let url = `http://127.0.0.1:${big.server.address().port}/mcp`
  const gw = createGateway({
    credential: () => ({ url, headers: {} }),
    readOnly: () => true,
    onUnauthorized: async () => false,
    maxToolsListBytes,
    log: (...args) => logs.push(args),
  })
  await gw.listen()
  t.after(() => gw.close())

  const response = await post(gw, 'svc', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.equal(response.status, 502)
  assert.deepEqual(await response.json(), { error: 'connector upstream failed' })
  assert.ok(logs.some(args => args.some(part => String(part).includes('exceeded'))), 'the cap, not another failure, caused the 502')

  // The upstream stream was destroyed long before its 20 chunks were written.
  await waitUntil(() => big.state.closed, { message: 'upstream never closed' })
  assert.equal(big.state.finished, false, 'the upstream answer never completed')
  assert.ok(big.state.writtenAtClose < 20, `upstream stopped early (at chunk ${big.state.writtenAtClose}) instead of being consumed whole`)

  // The same gateway keeps working: a normal tools/list is filtered to read-only tools.
  const normal = await toolsUpstream(t)
  url = `http://127.0.0.1:${normal.server.address().port}/mcp`
  const list = await post(gw, 'svc', { jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal(list.status, 200)
  const answer = await list.json()
  assert.deepEqual(answer.result.tools.map(tool => tool.name), ['read-thing'], 'write tools are filtered out')
})

test('an oversize unfiltered tools/list answers 502 and later lists still feed the annotation cache', async (t) => {
  const maxToolsListBytes = 64 * 1024
  const big = await streamingUpstream(t)
  const normal = await toolsUpstream(t)
  let url = `http://127.0.0.1:${big.server.address().port}/mcp`
  const flags = { limited: false }
  const logs = []
  const gw = createGateway({
    credential: () => ({ url, headers: {} }),
    readOnly: () => flags.limited,
    onUnauthorized: async () => false,
    maxToolsListBytes,
    log: (...args) => logs.push(args),
  })
  await gw.listen()
  t.after(() => gw.close())

  const response = await post(gw, 'svc', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.equal(response.status, 502)
  assert.deepEqual(await response.json(), { error: 'connector upstream failed' })
  await waitUntil(() => big.state.closed, { message: 'upstream never closed' })
  assert.equal(big.state.finished, false)
  assert.ok(big.state.writtenAtClose < 20, `upstream stopped early (at chunk ${big.state.writtenAtClose})`)

  // A healthy unfiltered list passes through whole, write tools included.
  url = `http://127.0.0.1:${normal.server.address().port}/mcp`
  const list = await post(gw, 'svc', { jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal(list.status, 200)
  const answer = await list.json()
  assert.deepEqual(answer.result.tools.map(tool => tool.name).sort(), ['read-thing', 'write-thing'])

  // The annotations it carried feed the read-only filter: with the switch on, a
  // write call is refused locally without touching the upstream, while a read-only
  // call is still forwarded.
  flags.limited = true
  const hitsBefore = normal.state.hits
  const refused = await post(gw, 'svc', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'write-thing', arguments: {} } })
  assert.equal(refused.status, 200)
  assert.match((await refused.json()).error.message, /read-only/)
  assert.equal(normal.state.hits, hitsBefore, 'a write call never reaches the upstream')
  const forwarded = await post(gw, 'svc', { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'read-thing', arguments: {} } })
  assert.equal(forwarded.status, 200)
  assert.equal((await forwarded.json()).error, undefined)
  assert.equal(normal.state.hits, hitsBefore + 1, 'a read-only call is still forwarded')
})

test('a filtered tools/list over SSE is capped the same way and a healthy SSE list still filters', async (t) => {
  const maxToolsListBytes = 64 * 1024
  const big = await streamingUpstream(t, { sse: true })
  const normal = await toolsUpstream(t, { sse: true })
  let url = `http://127.0.0.1:${big.server.address().port}/mcp`
  const logs = []
  const gw = createGateway({
    credential: () => ({ url, headers: {} }),
    readOnly: () => true,
    onUnauthorized: async () => false,
    maxToolsListBytes,
    log: (...args) => logs.push(args),
  })
  await gw.listen()
  t.after(() => gw.close())

  const response = await post(gw, 'svc', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.equal(response.status, 502)
  assert.deepEqual(await response.json(), { error: 'connector upstream failed' })
  await waitUntil(() => big.state.closed, { message: 'SSE upstream never closed' })
  assert.equal(big.state.finished, false)
  assert.ok(big.state.writtenAtClose < 20, `SSE upstream stopped early (at chunk ${big.state.writtenAtClose})`)
  assert.ok(logs.some(args => args.some(arg => String(arg).includes('exceeded'))), 'rejection must come from the byte cap')

  url = `http://127.0.0.1:${normal.server.address().port}/mcp`
  const list = await post(gw, 'svc', { jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal(list.status, 200)
  const data = (await list.text()).split('\n').find(line => line.startsWith('data:'))?.slice(5).trimStart()
  const answer = JSON.parse(data)
  assert.deepEqual(answer.result.tools.map(tool => tool.name), ['read-thing'])
})

test('the cap boundary is exact: exactly maxBytes passes, one byte more answers 502', async (t) => {
  const maxToolsListBytes = 4096
  const within = listResult(1)
  const padded = within + ' '.repeat(maxToolsListBytes - within.length)
  const sizes = { small: padded, over: padded + ' ' }
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const which = req.url.includes('over') ? 'over' : 'small'
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(sizes[which])
    })
  })
  await listen(server)
  t.after(() => closeServer(server))
  const base = `http://127.0.0.1:${server.address().port}`
  let url = `${base}/small`
  // Unfiltered: the answer passes through byte-for-byte, so the boundary shows in the body itself.
  const gw = createGateway({
    credential: () => ({ url, headers: {} }),
    readOnly: () => false,
    onUnauthorized: async () => false,
    maxToolsListBytes,
  })
  await gw.listen()
  t.after(() => gw.close())

  const ok = await post(gw, 'svc', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.equal(ok.status, 200)
  assert.equal((await ok.text()).length, maxToolsListBytes)

  url = `${base}/over`
  const over = await post(gw, 'svc', { jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal(over.status, 502)
  assert.deepEqual(await over.json(), { error: 'connector upstream failed' })
})

test('the cap error is typed and the default is 16 MiB', () => {
  assert.equal(DEFAULT_MAX_TOOLS_LIST_BYTES, 16 * 1024 * 1024)
  const error = new ResponseTooLargeError(10)
  assert.equal(error.code, 'RESPONSE_TOO_LARGE')
  assert.equal(error.name, 'ResponseTooLargeError')
  assert.ok(error instanceof Error)
})

test('a broken maxToolsListBytes falls back to the default instead of weakening the cap', async (t) => {
  const normal = await toolsUpstream(t)
  const url = `http://127.0.0.1:${normal.server.address().port}/mcp`
  // Every one of these would silently break the cap if it reached readAll: 0 and
  // negative values reject every answer, non-integers never compare as written.
  // They all fall back to the 16 MiB default, so a small real list still passes.
  for (const broken of [0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER, '65536']) {
    const gw = createGateway({
      credential: () => ({ url, headers: {} }),
      readOnly: () => false,
      onUnauthorized: async () => false,
      maxToolsListBytes: broken,
    })
    await gw.listen()
    t.after(() => gw.close())
    const list = await post(gw, 'svc', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    assert.equal(list.status, 200, `maxToolsListBytes ${String(broken)} falls back to the default`)
    assert.deepEqual((await list.json()).result.tools.map(tool => tool.name).sort(), ['read-thing', 'write-thing'])
    await gw.close()
  }
  // Prove the fallback still enforces the 16 MiB default cap (not unlimited).
  const overDefault = await streamingUpstream(t, { chunkBytes: 1024 * 1024, chunks: 20, delayMs: 0 })
  const overDefaultUrl = `http://127.0.0.1:${overDefault.server.address().port}/mcp`
  const gwFallback = createGateway({
    credential: () => ({ url: overDefaultUrl, headers: {} }),
    readOnly: () => false,
    onUnauthorized: async () => false,
    maxToolsListBytes: Number.NaN,
  })
  await gwFallback.listen()
  t.after(() => gwFallback.close())
  const rejected = await post(gwFallback, 'svc', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.equal(rejected.status, 502, 'invalid maxToolsListBytes still enforces the 16 MiB default cap')
  await waitUntil(() => overDefault.state.closed, { message: 'over-default upstream never closed' })
  assert.equal(overDefault.state.finished, false)
  await gwFallback.close()

  // Valid overrides within the ceiling are honored as they are.
  for (const valid of [1, 4096, 256 * 1024 * 1024]) {
    const gw = createGateway({
      credential: () => ({ url, headers: {} }),
      readOnly: () => false,
      onUnauthorized: async () => false,
      maxToolsListBytes: valid,
    })
    await gw.listen()
    t.after(() => gw.close())
    const list = await post(gw, 'svc', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    // 1 byte caps everything real; 4096 and the ceiling pass this small list.
    assert.equal(list.status, valid === 1 ? 502 : 200, `maxToolsListBytes ${valid} is honored`)
    await gw.close()
  }
})

// --- slab buffering of fragmented answers -------------------------------------

test('the buffered answer is reassembled byte-for-byte when the upstream answer arrives in tiny fragments', async (t) => {
  // 4-byte slices: the worst fragmentation an HTTP/1 receive buffer can cause.
  // The payload is bigger than one 64 KiB slab so the reassembly crosses slabs.
  const description = 'a'.repeat(70 * 1024)
  const payload = listResult(1, [
    { name: 'read-thing', description, inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
    { name: 'write-thing', description: 'writes', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: false } },
  ])
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      writeSlices(res, payload, 4)
    })
  })
  await listen(server)
  t.after(() => closeServer(server))
  const url = `http://127.0.0.1:${server.address().port}/mcp`
  const flags = { limited: false }
  const gw = createGateway({
    credential: () => ({ url, headers: {} }),
    readOnly: () => flags.limited,
    onUnauthorized: async () => false,
  })
  await gw.listen()
  t.after(() => gw.close())

  // Unfiltered: pass-through must be byte-exact however the bytes arrived.
  const raw = await post(gw, 'svc', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.equal(raw.status, 200)
  assert.ok(Buffer.from(await raw.arrayBuffer()).equals(Buffer.from(payload, 'utf8')), 'the fragmented answer passes through byte-for-byte')

  // Filtered: decoding, parsing and filtering all work on the reassembled bytes.
  flags.limited = true
  const filtered = await post(gw, 'svc', { jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal(filtered.status, 200)
  const answer = await filtered.json()
  assert.deepEqual(answer.result.tools.map(tool => tool.name), ['read-thing'])
  assert.equal(answer.result.tools[0].description, description, 'the long fragmented description decodes intact')
})

test('a multi-byte UTF-8 character split across the 64 KiB slab boundary decodes intact', async (t) => {
  // `中` is 3 UTF-8 bytes. Its description offset is padded so the character
  // starts at byte 65535: the first byte lands in the last byte of slab one,
  // the other two in slab two. Split chunks (997 bytes) line up with neither
  // the slabs nor the character.
  const probe = listResult(1, [{ name: 'read-thing', description: '', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }])
  const at = probe.indexOf('"description":"') + '"description":"'.length
  const pad = 64 * 1024 - 1 - at
  assert.ok(pad > 0, 'the fixture leaves room before the slab boundary')
  const description = `${'a'.repeat(pad)}中${'b'.repeat(137)}`
  const payload = listResult(1, [
    { name: 'read-thing', description, inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
    { name: 'write-thing', description: 'writes', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: false } },
  ])
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      writeSlices(res, payload, 997)
    })
  })
  await listen(server)
  t.after(() => closeServer(server))
  const url = `http://127.0.0.1:${server.address().port}/mcp`
  const flags = { limited: false }
  const gw = createGateway({
    credential: () => ({ url, headers: {} }),
    readOnly: () => flags.limited,
    onUnauthorized: async () => false,
  })
  await gw.listen()
  t.after(() => gw.close())

  // Unfiltered: byte-exact across the slab boundary.
  const raw = await post(gw, 'svc', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.equal(raw.status, 200)
  assert.ok(Buffer.from(await raw.arrayBuffer()).equals(Buffer.from(payload, 'utf8')), 'the boundary answer passes through byte-for-byte')

  // Filtered: the split character survives decoding — a buffer assembled wrong
  // would carry replacement characters or a shifted description instead.
  flags.limited = true
  const filtered = await post(gw, 'svc', { jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal(filtered.status, 200)
  const answer = await filtered.json()
  assert.equal(answer.result.tools.length, 1)
  assert.equal(answer.result.tools[0].description, description, 'the multi-byte character decodes intact across the slab boundary')
  assert.ok(answer.result.tools[0].description.includes('中'), 'the character itself is present')
})
