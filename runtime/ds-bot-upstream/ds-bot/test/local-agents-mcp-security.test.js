import assert from 'node:assert/strict'
import { request } from 'node:http'
import { test } from 'node:test'
import { LoopbackMcp } from '../src/host/local-agents/mcp.js'

// DNS-rebinding and cross-site protection for the loopback MCP server: the
// bearer token is necessary but must not be sufficient for a web page. Host
// headers that do not name this server's loopback address, and any non-loopback
// Origin, get a 403 before the token is even looked at; the legitimate shapes
// (127.0.0.1, localhost, [::1], any 127/8 spelling, no Host at all, loopback
// origins) keep working with the token.

function post(mcp, { headers = {}, body = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, method = 'POST', path = '/mcp' } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(mcp.url)
    const req = request({
      hostname: url.hostname,
      port: url.port,
      path,
      method,
      headers: { 'content-type': 'application/json', ...headers },
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body: text }))
    })
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}

const bearer = mcp => ({ authorization: `Bearer ${mcp.token}` })

async function withServer(run) {
  const mcp = new LoopbackMcp(() => [{ name: 'read_own_chat', description: 'd', parameters: { type: 'object', properties: {} } }], async () => ({ text: 'done' }))
  await mcp.listen()
  try {
    await run(mcp)
  } finally {
    mcp.close()
  }
}

test('loopback MCP: the legitimate Host shapes pass with the bearer token', async () => {
  await withServer(async (mcp) => {
    const { port } = new URL(mcp.url)
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, '127.0.0.1', 'localhost', '127.42.0.2:'.concat(port)]) {
      const res = await post(mcp, { headers: { ...bearer(mcp), host } })
      assert.equal(res.status, 200, `Host ${host}`)
      assert.ok(JSON.parse(res.body).result.tools.some(tool => tool.name === 'read_own_chat'))
    }
    // LOCALHOST is case-insensitive.
    const upper = await post(mcp, { headers: { ...bearer(mcp), host: `LOCALHOST:${port}` } })
    assert.equal(upper.status, 200)
    // A missing Host header is a non-browser client: auth decides, not the guard.
    const noHost = await post(mcp, { headers: { ...bearer(mcp), host: '' } })
    assert.equal(noHost.status, 200)
  })
})

test('loopback MCP: rebound, look-alike, and wrong-port Host headers get 403 before auth', async () => {
  await withServer(async (mcp) => {
    const { port } = new URL(mcp.url)
    const rejected = [
      'attacker.example',
      `attacker.example:${port}`,
      '127.0.0.1.evil.com',
      '127.attacker.example',
      'localhost.evil',
      'evillocalhost',
      '0.0.0.0',
      `192.168.1.1:${port}`,
      '169.254.169.254',
      '[::1]evil',
      // Loopback spelling but a port that is not this server's: a rebound or
      // confused-deputy page aimed at the wrong loopback service stays out.
      `127.0.0.1:${Number(port) + 1}`,
      `localhost:${Number(port) + 1}`,
      'localhost:bad',
      'localhost:65536',
    ]
    for (const host of rejected) {
      const res = await post(mcp, { headers: { ...bearer(mcp), host } })
      assert.equal(res.status, 403, `Host ${host} with valid token`)
      assert.equal(JSON.parse(res.body).error.code, -32003)
    }
    // The guard runs before auth: even a correct token cannot rescue a bad Host.
    const wrongBoth = await post(mcp, { headers: { authorization: 'Bearer wrong', host: 'attacker.example' } })
    assert.equal(wrongBoth.status, 403)
  })
})

test('loopback MCP: non-loopback and opaque Origins get 403; loopback origins pass', async () => {
  await withServer(async (mcp) => {
    const { port } = new URL(mcp.url)
    for (const origin of [
      'https://attacker.example',
      `http://attacker.example:${port}`,
      'http://127.0.0.1.evil.com',
      'null',
      'file://',
      'not a url',
    ]) {
      const res = await post(mcp, { headers: { ...bearer(mcp), origin } })
      assert.equal(res.status, 403, `Origin ${origin}`)
    }
    for (const origin of ['http://localhost:6274', `http://127.0.0.1:${port}`, 'https://[::1]:8443', 'http://localhost']) {
      const res = await post(mcp, { headers: { ...bearer(mcp), origin } })
      assert.equal(res.status, 200, `Origin ${origin}`)
    }
    // An empty Origin is treated as absent (non-browser client).
    const empty = await post(mcp, { headers: { ...bearer(mcp), origin: '' } })
    assert.equal(empty.status, 200)
  })
})

test('loopback MCP: non-canonical loopback-looking Origins get 403 (userinfo, path, port 0)', async () => {
  await withServer(async (mcp) => {
    const { port } = new URL(mcp.url)
    // Every one of these parses to a loopback-looking url.host, so a host-only
    // comparison would wave them through — but none of them is a value a
    // browser ever serializes into an Origin header, and several smuggle
    // attacker-controlled structure (userinfo, path, an unusable port).
    for (const origin of [
      'http://evil.com@localhost:3000',
      `http://attacker@127.0.0.1:${port}`,
      'http://localhost:3000/path',
      'http://localhost:3000/',
      'http://localhost:3000?query=1',
      'http://localhost:3000#fragment',
      'http://localhost:0',
      `http://localhost:${port}%20`,
    ]) {
      const res = await post(mcp, { headers: { ...bearer(mcp), origin } })
      assert.equal(res.status, 403, `Origin ${JSON.stringify(origin)}`)
      assert.equal(JSON.parse(res.body).error.code, -32003)
    }
  })
})

test('loopback MCP: auth still applies after the transport guard passes', async () => {
  await withServer(async (mcp) => {
    const bad = await post(mcp, { headers: { authorization: 'Bearer wrong' } })
    assert.equal(bad.status, 401)
    const none = await post(mcp, { headers: {} })
    assert.equal(none.status, 401)
    const good = await post(mcp, { headers: bearer(mcp) })
    assert.equal(good.status, 200)
  })
})
