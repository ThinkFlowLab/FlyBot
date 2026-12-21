import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { createGateway } from '../src/host/connectors/gateway.js'

for (const refreshing of [false, true]) {
  test(`an upstream stream error cannot crash the engine${refreshing ? ' during refresh' : ''}`, () => {
    const script = `
      import assert from 'node:assert/strict'
      import { createServer } from 'node:http'
      import { createGateway } from ${JSON.stringify(new URL('../src/host/connectors/gateway.js', import.meta.url).href)}
      const upstream = createServer((req, res) => {
        res.writeHead(${refreshing ? 401 : 200}, { 'content-type': 'text/event-stream' })
        res.write('data: {}\\n\\n')
        setTimeout(() => res.destroy(), 10)
      })
      await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
      const gw = createGateway({
        credential: () => ({ url: 'http://127.0.0.1:' + upstream.address().port, headers: {} }),
        readOnly: () => false,
        onUnauthorized: async () => { await new Promise(resolve => setTimeout(resolve, 30)); return false },
      })
      await gw.listen()
      try {
        const response = await fetch(gw.urlFor('svc'), { headers: gw.headers(), signal: AbortSignal.timeout(1000) })
        ${refreshing ? `// Two legal timings for the destroy: inside the refresh the gateway
        // already saw the stream error and answers 502 itself; after it, the
        // 401 headers were already forwarded and the piped body then breaks.
        // Either way the engine must answer without hanging or crashing.
        if (response.status === 502) {
          assert.match(await response.text(), /connector upstream failed/)
        } else {
          assert.equal(response.status, 401)
          await assert.rejects(response.text(), error => error.name !== 'TimeoutError' && error.name !== 'AbortError')
        }` : "await assert.rejects(response.text(), error => error.name !== 'TimeoutError' && error.name !== 'AbortError')"}
      } finally { await gw.close(); await new Promise(resolve => upstream.close(resolve)) }
    `
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 5000 })
    assert.equal(result.status, 0, result.stderr || result.error?.message)
  })
}

for (const limited of [false, true]) {
  test(`a 401 that refresh cannot fix answers the call with a sign-in reason${limited ? ' (read-only list)' : ''}`, async (t) => {
    let hits = 0
    const upstream = createServer((req, res) => {
      hits += 1
      req.resume()
      req.on('end', () => { res.writeHead(401, { 'www-authenticate': 'Bearer' }); res.end() })
    })
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
    t.after(() => upstream.close())
    let refreshes = 0
    const gw = createGateway({
      credential: () => ({ url: `http://127.0.0.1:${upstream.address().port}/mcp`, headers: {} }),
      readOnly: () => limited,
      onUnauthorized: async () => { refreshes += 1; return false },
    })
    await gw.listen()
    t.after(() => gw.close())
    const method = limited ? 'tools/list' : 'tools/call'
    const response = await fetch(gw.urlFor('notion'), {
      method: 'POST',
      headers: { ...gw.headers(), accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params: { name: 'notion-search' } }),
    })
    assert.equal(response.status, 200)
    const answer = await response.json()
    assert.equal(answer.id, 7)
    assert.match(answer.error.message, /notion connector needs sign-in again.*request_connector/)
    assert.equal(refreshes, 1)
    assert.equal(hits, 1)
  })
}

test('gateway preserves MCP POST headers and bodies and reports expired sessions without replaying calls', async (t) => {
  const seen = []
  const upstream = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      seen.push({ headers: req.headers, body: Buffer.concat(chunks).toString(), url: req.url })
      res.writeHead(seen.length === 1 ? 200 : 404, {
        'content-type': seen.length === 1 ? 'text/event-stream' : 'application/json',
        'mcp-session-id': 'private-session',
      })
      res.end(seen.length === 1 ? 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n' : '{"error":"Session not found"}')
    })
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => upstream.close())
  const logs = []
  let refreshes = 0
  const gw = createGateway({
    credential: () => ({ url: `http://127.0.0.1:${upstream.address().port}/mcp?key=private-key`, headers: { Authorization: 'Bearer private-token' } }),
    readOnly: () => false,
    onUnauthorized: async () => { refreshes += 1; return false },
    log: (...args) => logs.push(args),
  })
  await gw.listen()
  t.after(() => gw.close())
  const headers = { ...gw.headers(), accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2025-03-26' }
  const body = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}'
  const response = await fetch(gw.urlFor('notion'), { method: 'POST', headers, body })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('mcp-session-id'), 'private-session')
  assert.equal(response.headers.get('content-type'), 'text/event-stream')
  assert.match(await response.text(), /event: message/)
  assert.equal(seen[0].body, body)
  assert.equal(seen[0].headers.accept, headers.accept)
  assert.equal(seen[0].headers['mcp-protocol-version'], headers['mcp-protocol-version'])
  assert.equal(seen[0].headers.authorization, 'Bearer private-token')
  const expired = await fetch(gw.urlFor('notion'), {
    method: 'POST', headers: { ...headers, 'mcp-session-id': 'private-session' },
    body: '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"write"}}',
  })
  assert.equal(expired.status, 404)
  assert.equal((await expired.json()).error, 'Session not found')
  assert.equal(seen[1].headers['mcp-session-id'], 'private-session')
  assert.equal(seen.length, 2)
  assert.equal(refreshes, 0)
  assert.match(JSON.stringify(logs), /notion.*POST.*404/)
  assert.equal(JSON.stringify(logs).includes('private-'), false)
})


test('a refused upstream connection answers read-only tools/list with 502 JSON and no secret material', async (t) => {
  const probe = createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  const logs = []
  const gw = createGateway({
    credential: () => ({ url: `http://127.0.0.1:${port}/mcp?key=private-key`, headers: { Authorization: 'Bearer private-token' } }),
    readOnly: () => true,
    onUnauthorized: async () => false,
    log: (...args) => logs.push(args),
  })
  await gw.listen()
  t.after(() => gw.close())
  const response = await fetch(gw.urlFor('svc'), {
    method: 'POST',
    headers: { ...gw.headers(), 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }),
    signal: AbortSignal.timeout(2000),
  })
  assert.equal(response.status, 502)
  assert.match(response.headers.get('content-type') ?? '', /application\/json/)
  assert.deepEqual(await response.json(), { error: 'connector upstream failed' })
  assert.equal(JSON.stringify(logs).includes('private-key'), false)
  assert.equal(JSON.stringify(logs).includes('private-token'), false)
})

for (const limited of [false, true]) {
  test(`a broken upstream tools/list body answers 502 JSON${limited ? ' in read-only mode' : ''}`, async (t) => {
    const upstream = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.write('{"jsonrpc":"2.0"')
        setTimeout(() => res.destroy(), 10)
      })
    })
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
    t.after(() => upstream.close())
    const gw = createGateway({
      credential: () => ({ url: `http://127.0.0.1:${upstream.address().port}/mcp`, headers: {} }),
      readOnly: () => limited,
      onUnauthorized: async () => false,
    })
    await gw.listen()
    t.after(() => gw.close())
    const response = await fetch(gw.urlFor('svc'), {
      method: 'POST',
      headers: { ...gw.headers(), 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} }),
      signal: AbortSignal.timeout(2000),
    })
    assert.equal(response.status, 502)
    assert.match(response.headers.get('content-type') ?? '', /application\/json/)
    assert.deepEqual(await response.json(), { error: 'connector upstream failed' })
  })
}

test('gateway ignores straggler 404s from already-replaced sessions, bounds hung re-init, and clears state on DELETE', async (t) => {
  let initCount = 0
  let holdSlow404
  let hangNextInit = false
  const heldResponses = []
  const upstream = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      if (req.method === 'DELETE') {
        res.writeHead(200).end()
        return
      }
      const rpc = JSON.parse(Buffer.concat(chunks).toString())
      const sid = req.headers['mcp-session-id']
      if (rpc.method === 'initialize') {
        initCount += 1
        if (hangNextInit) {
          heldResponses.push(res)
          return
        }
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': `u-${initCount}` })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26' } }))
        return
      }
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202).end()
        return
      }
      if (rpc.params?.name === 'slow-expired' && sid === 'u-1') {
        holdSlow404 = () => {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end('{"error":"expired"}')
        }
        return
      }
      if (sid === 'u-1') {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end('{"error":"expired"}')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { upstreamSession: sid } }))
    })
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    for (const r of heldResponses) r.destroy()
    upstream.closeAllConnections?.()
    upstream.close()
  })

  let recoveryTriggers = 0
  const gw = createGateway({
    credential: () => ({ url: `http://127.0.0.1:${upstream.address().port}/mcp`, headers: {} }),
    readOnly: () => false,
    onUnauthorized: async () => false,
    sessionRecovery: () => isCurrent => { if (isCurrent()) recoveryTriggers += 1 },
    reinitTimeoutMs: 120,
  })
  await gw.listen()
  t.after(() => gw.close())
  const baseHeaders = { ...gw.headers(), 'content-type': 'application/json' }

  // 1. Initial handshake -> u-1.
  const initRes = await fetch(gw.urlFor('svc'), {
    method: 'POST', headers: baseHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  assert.equal(initRes.status, 200)
  const clientSid = initRes.headers.get('mcp-session-id')
  assert.equal(clientSid, 'u-1')
  const callHeaders = { ...baseHeaders, 'mcp-session-id': clientSid }

  // 2. Start a slow call on u-1 while a fast call gets 404 and the next call re-inits to u-2.
  const slowReq = fetch(gw.urlFor('svc'), {
    method: 'POST', headers: callHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'slow-expired' } }),
  })
  while (holdSlow404 === undefined) await new Promise(r => setTimeout(r, 10))
  const fast404 = await fetch(gw.urlFor('svc'), {
    method: 'POST', headers: callHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'fast' } }),
  })
  assert.equal(fast404.status, 404)
  await fast404.text()
  const recovered = await fetch(gw.urlFor('svc'), {
    method: 'POST', headers: callHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'ok' } }),
  })
  assert.equal(recovered.status, 200)
  assert.equal((await recovered.json()).result.upstreamSession, 'u-2')
  assert.equal(initCount, 2)

  // Release the straggler 404 from u-1: it MUST NOT re-arm needsReinit on healthy u-2!
  holdSlow404()
  assert.equal((await slowReq).status, 404)
  const afterStraggler = await fetch(gw.urlFor('svc'), {
    method: 'POST', headers: callHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ok' } }),
  })
  assert.equal(afterStraggler.status, 200)
  assert.equal((await afterStraggler.json()).result.upstreamSession, 'u-2')
  assert.equal(initCount, 2, 'straggler 404 from u-1 must not trigger another re-initialize')

  // 3. Client DELETE clears gateway session state (subsequent call forwards raw header without re-init).
  const del = await fetch(gw.urlFor('svc'), { method: 'DELETE', headers: callHeaders })
  assert.equal(del.status, 200)
  await del.text()
  const postDel = await fetch(gw.urlFor('svc'), {
    method: 'POST', headers: callHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'after-delete' } }),
  })
  assert.equal(postDel.status, 404, 'after DELETE, gateway must not resurrect the deleted session')
  await postDel.text()
  assert.equal(initCount, 2)

  // 4. Re-establish a fresh session, then hang re-init: timeout must trigger sessionRecovery instead of deadlocking.
  const init2 = await fetch(gw.urlFor('svc'), {
    method: 'POST', headers: baseHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'initialize', params: {} }),
  })
  assert.equal(init2.status, 200)
  const sid2 = init2.headers.get('mcp-session-id')
  // Force u-3 to 404 by sending through a temporary fresh gateway? No, let's test directly via hangNextInit on a fresh init!
  assert.equal(sid2, 'u-3')
  assert.equal(recoveryTriggers, 0)

  // Trigger a 404 on a dedicated hung-init gateway to prove reinitTimeoutMs unblocks and fires sessionRecovery.
  hangNextInit = true
  let firstCall = true
  const hungServer = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const rpc = JSON.parse(Buffer.concat(chunks).toString())
      if (rpc.method === 'initialize') {
        if (firstCall) {
          firstCall = false
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'h-1' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26' } }))
          return
        }
        heldResponses.push(res) // Hang re-init forever!
        return
      }
      res.writeHead(404).end('expired')
    })
  })
  await new Promise(resolve => hungServer.listen(0, '127.0.0.1', resolve))
  t.after(() => { hungServer.closeAllConnections?.(); hungServer.close() })
  let hungRecoveries = 0
  const hungGw = createGateway({
    credential: () => ({ url: `http://127.0.0.1:${hungServer.address().port}/mcp`, headers: {} }),
    readOnly: () => false,
    onUnauthorized: async () => false,
    sessionRecovery: () => isCurrent => { if (isCurrent()) hungRecoveries += 1 },
    reinitTimeoutMs: 120,
  })
  await hungGw.listen()
  t.after(() => hungGw.close())
  const hHeaders = { ...hungGw.headers(), 'content-type': 'application/json' }
  const hi = await fetch(hungGw.urlFor('hung'), {
    method: 'POST', headers: hHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  const hSid = hi.headers.get('mcp-session-id')
  const h404 = await fetch(hungGw.urlFor('hung'), {
    method: 'POST', headers: { ...hHeaders, 'mcp-session-id': hSid },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'a' } }),
  })
  assert.equal(h404.status, 404)
  await h404.text()
  const hNext = await fetch(hungGw.urlFor('hung'), {
    method: 'POST', headers: { ...hHeaders, 'mcp-session-id': hSid },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'b' } }),
    signal: AbortSignal.timeout(2000),
  })
  assert.equal(hNext.status, 404)
  await hNext.text()
  assert.equal(hungRecoveries, 1, 'timed-out re-init must unblock and trigger sessionRecovery fallback')
})

test('gateway commits re-init only after notifications/initialized succeeds, rejects invalid init, skips re-init on DELETE, and uses refreshed credentials', async (t) => {
  let initCount = 0
  let notifMode = 'ok' // 'ok' | 'reject-delayed'
  let initMode = 'ok' // 'ok' | 'jsonrpc-error' | 'version-mismatch' | 'missing-version' | 'array-result' | 'wrong-id'
  let requireToken = 'tok-1'
  let currentToken = 'tok-1'
  const seenCalls = []
  let releaseDelayedNotif
  let holdDelete = false
  let releaseDelete

  const upstream = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      if (req.headers.authorization !== `Bearer ${requireToken}`) {
        res.writeHead(401).end('unauthorized')
        return
      }
      if (req.method === 'DELETE') {
        seenCalls.push({ method: 'DELETE', sid: req.headers['mcp-session-id'] })
        if (holdDelete) {
          releaseDelete = () => res.writeHead(200).end()
          return
        }
        res.writeHead(200).end()
        return
      }
      const rpc = JSON.parse(Buffer.concat(chunks).toString())
      const sid = req.headers['mcp-session-id']
      if (rpc.method === 'initialize') {
        initCount += 1
        if (initMode === 'jsonrpc-error') {
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': `bad-${initCount}` })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32600, message: 'bad init' } }))
          return
        }
        if (initMode === 'version-mismatch') {
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': `mismatch-${initCount}` })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '1999-01-01' } }))
          return
        }
        if (initMode === 'missing-version') {
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': `nover-${initCount}` })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: {} }))
          return
        }
        if (initMode === 'array-result') {
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': `arr-${initCount}` })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: [] }))
          return
        }
        if (initMode === 'wrong-id') {
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': `wrongid-${initCount}` })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: 9999, result: { protocolVersion: '2025-03-26' } }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': `s-${initCount}` })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26' } }))
        return
      }
      if (rpc.method === 'notifications/initialized') {
        if (notifMode === 'reject-delayed') {
          releaseDelayedNotif = () => {
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'not initialized' }))
          }
          return
        }
        res.writeHead(202).end()
        return
      }
      seenCalls.push({ method: rpc.method, name: rpc.params?.name, sid, auth: req.headers.authorization })
      if (sid === 's-1' || sid === 's-3') {
        res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"expired"}')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { sid, auth: req.headers.authorization } }))
    })
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => { upstream.closeAllConnections?.(); upstream.close() })

  let recoveries = 0
  const gw = createGateway({
    credential: () => ({ url: `http://127.0.0.1:${upstream.address().port}/mcp`, headers: { authorization: `Bearer ${currentToken}` } }),
    readOnly: () => false,
    onUnauthorized: async () => { currentToken = requireToken; return true },
    sessionRecovery: () => isCurrent => { if (isCurrent()) recoveries += 1 },
    reinitTimeoutMs: 500,
  })
  await gw.listen()
  t.after(() => gw.close())
  const baseHeaders = { ...gw.headers(), 'content-type': 'application/json' }

  // 1. Initial handshake s-1 + notifications/initialized.
  const init1 = await fetch(gw.urlFor('svc'), {
    method: 'POST', headers: baseHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
  })
  assert.equal(init1.status, 200)
  const sid1 = init1.headers.get('mcp-session-id')
  const h1 = { ...baseHeaders, 'mcp-session-id': sid1, 'mcp-protocol-version': '2025-03-26' }
  const notif1 = await fetch(gw.urlFor('svc'), {
    method: 'POST', headers: h1,
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  })
  assert.equal(notif1.status, 202)
  await notif1.text()

  // 2. s-1 expires (404), then delayed + rejected notifications/initialized happens during re-init.
  const expired = await fetch(gw.urlFor('svc'), {
    method: 'POST', headers: h1,
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'expire' } }),
  })
  assert.equal(expired.status, 404)
  await expired.text()

  notifMode = 'reject-delayed'
  const reqA = fetch(gw.urlFor('svc'), {
    method: 'POST', headers: h1,
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'a' } }),
  })
  while (releaseDelayedNotif === undefined) await new Promise(r => setTimeout(r, 10))
  // Concurrent request B arrives while notifications/initialized is STILL pending:
  // it MUST wait on the same reinitPromise rather than sneaking through on uncommitted s-2!
  const reqB = fetch(gw.urlFor('svc'), {
    method: 'POST', headers: h1,
    body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'b' } }),
  })
  await new Promise(r => setTimeout(r, 25))
  assert.equal(seenCalls.filter(c => c.name === 'a' || c.name === 'b').length, 0, 'no caller may bypass pending notifications/initialized')

  // Reject notifications/initialized: uncommitted s-2 MUST NOT be published, dead upstream is not called,
  // and sessionRecovery MUST fire!
  releaseDelayedNotif()
  releaseDelayedNotif = undefined
  const [resA, resB] = await Promise.all([reqA, reqB])
  assert.equal(resA.status, 404)
  assert.equal(resB.status, 404)
  await Promise.all([resA.text(), resB.text()])
  assert.equal(seenCalls.filter(c => c.name === 'a' || c.name === 'b').length, 0, 'failed re-init must end immediately without forwarding to dead upstream or uncommitted s-2')
  assert.ok(recoveries >= 1, 'failed notifications/initialized must trigger sessionRecovery fallback')

  // 3. DELETE on a needsReinit session MUST immediately block concurrent POSTs from re-initializing while DELETE is in flight!
  const beforeDelInit = initCount
  holdDelete = true
  const delPromise = fetch(gw.urlFor('svc'), { method: 'DELETE', headers: h1 })
  while (releaseDelete === undefined) await new Promise(r => setTimeout(r, 10))
  const concurrentPost = await fetch(gw.urlFor('svc'), {
    method: 'POST', headers: h1,
    body: JSON.stringify({ jsonrpc: '2.0', id: 40, method: 'tools/call', params: { name: 'during-delete' } }),
  })
  assert.equal(concurrentPost.status, 404)
  await concurrentPost.text()
  assert.equal(initCount, beforeDelInit, 'concurrent POST during in-flight DELETE must never trigger re-initialize')
  releaseDelete()
  releaseDelete = undefined
  holdDelete = false
  const delRes = await delPromise
  assert.equal(delRes.status, 200)
  await delRes.text()
  assert.equal(initCount, beforeDelInit, 'DELETE must never trigger re-initialize')

  // 4. Fresh session s-3 -> expires -> verify strict initialize response validation & OAuth rotation.
  notifMode = 'ok'
  recoveries = 0
  const init3 = await fetch(gw.urlFor('svc'), {
    method: 'POST', headers: baseHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
  })
  const sid3 = init3.headers.get('mcp-session-id')
  assert.equal(sid3, 's-3')
  const h3 = { ...baseHeaders, 'mcp-session-id': sid3, 'mcp-protocol-version': '2025-03-26' }
  const exp3 = await fetch(gw.urlFor('svc'), {
    method: 'POST', headers: h3,
    body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'expire3' } }),
  })
  assert.equal(exp3.status, 404)
  await exp3.text()

  // Every malformed initialize answer (JSON-RPC error, missing protocolVersion, version mismatch, array result, wrong id)
  // MUST be rejected and trigger sessionRecovery without publishing the bad session id.
  for (const mode of ['jsonrpc-error', 'missing-version', 'version-mismatch', 'array-result', 'wrong-id']) {
    const prevRecoveries = recoveries
    initMode = mode
    const badRes = await fetch(gw.urlFor('svc'), {
      method: 'POST', headers: h3,
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: `bad-${mode}` } }),
    })
    assert.equal(badRes.status, 404, `re-init mode ${mode} must fail with 404`)
    await badRes.text()
    assert.equal(recoveries, prevRecoveries + 1, `re-init mode ${mode} must reject handshake and trigger recovery`)
  }

  // Next test OAuth rotation during valid re-init -> refreshed tok-2 is immediately used by the forwarded request.
  initMode = 'ok'
  requireToken = 'tok-2'
  const refreshedCall = await fetch(gw.urlFor('svc'), {
    method: 'POST', headers: h3,
    body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'after-refresh' } }),
  })
  assert.equal(refreshedCall.status, 200)
  const refreshedJson = await refreshedCall.json()
  assert.equal(refreshedJson.result.auth, 'Bearer tok-2')
})

test('gateway bounds OAuth refresh timeout during re-init and triggers recovery without falling into sendWithRefresh', async (t) => {
  let token = 'tok-1'
  let authRefreshCalls = 0
  const upstream = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401).end('unauthorized')
        return
      }
      const rpc = JSON.parse(Buffer.concat(chunks).toString())
      if (rpc.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'o-1' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26' } }))
        return
      }
      res.writeHead(404).end('expired')
    })
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => { upstream.closeAllConnections?.(); upstream.close() })

  let recoveries = 0
  let releaseRefresh
  const gw = createGateway({
    credential: () => ({ url: `http://127.0.0.1:${upstream.address().port}/mcp`, headers: { authorization: 'Bearer tok-1' } }),
    readOnly: () => false,
    onUnauthorized: () => {
      authRefreshCalls += 1
      return new Promise(resolve => { releaseRefresh = () => resolve(false) })
    },
    sessionRecovery: () => isCurrent => { if (isCurrent()) recoveries += 1 },
    reinitTimeoutMs: 60,
  })
  await gw.listen()
  t.after(() => { releaseRefresh?.(); gw.close() })
  const baseHeaders = { ...gw.headers(), 'content-type': 'application/json' }

  const init = await fetch(gw.urlFor('oa'), {
    method: 'POST', headers: baseHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
  })
  const sid = init.headers.get('mcp-session-id')
  const h = { ...baseHeaders, 'mcp-session-id': sid }
  const exp = await fetch(gw.urlFor('oa'), {
    method: 'POST', headers: h,
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'expire' } }),
  })
  assert.equal(exp.status, 404)
  await exp.text()

  // Upstream now returns 401 and OAuth refresh hangs past reinitTimeoutMs (60ms):
  // request MUST finish promptly with 404 (not hang waiting on sendWithRefresh!) and fire sessionRecovery.
  token = 'tok-2'
  const startedAt = Date.now()
  const timedOut = await fetch(gw.urlFor('oa'), {
    method: 'POST', headers: h,
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'call' } }),
    signal: AbortSignal.timeout(400),
  })
  const elapsed = Date.now() - startedAt
  assert.equal(timedOut.status, 404)
  await timedOut.text()
  assert.equal(authRefreshCalls, 1, 'failed re-init must not re-enter sendWithRefresh for a second OAuth wait')
  assert.equal(recoveries, 1, 'OAuth-timed-out re-init must immediately trigger sessionRecovery')
  assert.ok(elapsed < 300, `expected prompt timeout near 60ms, took ${elapsed}ms`)
})

test('gateway refuses to record id-less initialize and rejects empty result even when no protocolVersion was previously known', async (t) => {
  let initCount = 0
  const upstream = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const rpc = JSON.parse(Buffer.concat(chunks).toString())
      if (rpc.method === 'initialize') {
        initCount += 1
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': `e-${initCount}` })
        // Deliberately return empty result: {} with no protocolVersion.
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? null, result: {} }))
        return
      }
      res.writeHead(404).end('expired')
    })
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => { upstream.closeAllConnections?.(); upstream.close() })

  let recoveries = 0
  const gw = createGateway({
    credential: () => ({ url: `http://127.0.0.1:${upstream.address().port}/mcp`, headers: {} }),
    readOnly: () => false,
    onUnauthorized: async () => false,
    sessionRecovery: () => isCurrent => { if (isCurrent()) recoveries += 1 },
  })
  await gw.listen()
  t.after(() => gw.close())
  const baseHeaders = { ...gw.headers(), 'content-type': 'application/json' }

  // 1) initialize without a JSON-RPC id -> gateway does NOT record session.init, so 404 immediately triggers recovery.
  const noIdInit = await fetch(gw.urlFor('noid'), {
    method: 'POST', headers: baseHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', method: 'initialize', params: {} }),
  })
  const noIdSid = noIdInit.headers.get('mcp-session-id')
  const noIdCall = await fetch(gw.urlFor('noid'), {
    method: 'POST', headers: { ...baseHeaders, 'mcp-session-id': noIdSid },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'x' } }),
  })
  assert.equal(noIdCall.status, 404)
  await noIdCall.text()
  assert.equal(recoveries, 1, 'id-less initialize must not be recorded for transparent re-init')
  assert.equal(initCount, 1)

  // 2) initialize WITH valid id but NO params.protocolVersion -> re-init receiving empty result: {} MUST still be rejected!
  const validInit = await fetch(gw.urlFor('emptyres'), {
    method: 'POST', headers: baseHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} }),
  })
  const emptySid = validInit.headers.get('mcp-session-id')
  const eh = { ...baseHeaders, 'mcp-session-id': emptySid }
  const first404 = await fetch(gw.urlFor('emptyres'), {
    method: 'POST', headers: eh,
    body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'expire' } }),
  })
  assert.equal(first404.status, 404)
  await first404.text()
  const second = await fetch(gw.urlFor('emptyres'), {
    method: 'POST', headers: eh,
    body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'retry' } }),
  })
  assert.equal(second.status, 404)
  await second.text()
  assert.equal(recoveries, 2, 'empty result: {} without protocolVersion must always reject re-init and trigger recovery')
})

test('transparent re-init refuses a forbidden connector URL with 502 and recovers once fixed', async (t) => {
  let hits = 0
  let activeSid = null
  const upstream = createServer((req, res) => {
    hits += 1
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const rpc = JSON.parse(Buffer.concat(chunks).toString())
      if (rpc.method === 'initialize') {
        activeSid = `s-${hits}`
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': activeSid })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }))
        return
      }
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202).end()
        return
      }
      if (req.headers['mcp-session-id'] !== activeSid) {
        res.writeHead(404).end('expired')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { ok: true } }))
    })
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => { upstream.closeAllConnections?.(); upstream.close() })

  const goodUrl = `http://127.0.0.1:${upstream.address().port}/mcp`
  let currentUrl = goodUrl
  const gw = createGateway({
    credential: () => ({ url: currentUrl, headers: {} }),
    readOnly: () => false,
    onUnauthorized: async () => false,
  })
  await gw.listen()
  t.after(() => gw.close())
  const baseHeaders = { ...gw.headers(), 'content-type': 'application/json' }

  const init = await fetch(gw.urlFor('urlcheck'), {
    method: 'POST', headers: baseHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
  })
  const sid = init.headers.get('mcp-session-id')
  const h = { ...baseHeaders, 'mcp-session-id': sid }
  await (await fetch(gw.urlFor('urlcheck'), {
    method: 'POST', headers: h,
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  })).text()

  // Expire upstream session so the next request triggers transparent re-init.
  activeSid = 'expired-server-side'
  const expired = await fetch(gw.urlFor('urlcheck'), {
    method: 'POST', headers: h,
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'a' } }),
  })
  assert.equal(expired.status, 404)
  await expired.text()

  // Switch credential to a forbidden look-alike URL before re-init runs.
  const hitsBeforeBad = hits
  currentUrl = 'http://localhost.evil.com/mcp'
  const bad = await fetch(gw.urlFor('urlcheck'), {
    method: 'POST', headers: h,
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'b' } }),
  })
  assert.equal(bad.status, 502)
  assert.deepEqual(await bad.json(), { error: 'connector address must be https' })
  assert.equal(hits, hitsBeforeBad, 'forbidden URL during re-init must never reach any upstream')

  // Restoring a valid URL allows transparent re-init and the call to succeed.
  currentUrl = goodUrl
  const ok = await fetch(gw.urlFor('urlcheck'), {
    method: 'POST', headers: h,
    body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'c' } }),
  })
  assert.equal(ok.status, 200)
  assert.deepEqual((await ok.json()).result, { ok: true })
})
