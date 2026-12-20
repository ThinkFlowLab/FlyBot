import assert from 'node:assert/strict'
import { Agent, request } from 'node:http'
import { test } from 'node:test'
import { DEFAULT_BODY_TIMEOUT_MS, DEFAULT_MAX_BODY_BYTES, LoopbackMcp } from '../src/host/local-agents/mcp.js'

// Bounded request bodies on the loopback MCP server: one JSON-RPC POST may
// carry large tool arguments, but an unbounded body must never grow until the
// host runs out of memory, and a stalled or trickling body must not hold a
// request open forever. Bytes are counted on the wire (UTF-8), not in UTF-16
// string length. A failed read still gets a real JSON-RPC answer on the wire
// (413/408), and a client that vanishes mid-body must not take the host down
// or break the next request.

const CAP = 2048
const NORMAL_TIMEOUT = 5_000
const SHORT_TIMEOUT = 300

function openPost(mcp, { headers = {}, path = '/mcp', agent = false } = {}) {
  const url = new URL(mcp.url)
  const req = request({
    hostname: url.hostname,
    port: url.port,
    path,
    method: 'POST',
    agent,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${mcp.token}`, ...headers },
  })
  const received = new Promise((resolve, reject) => {
    let settled = false
    let responded = false
    const done = (fn, value) => {
      if (settled) return
      settled = true
      fn(value)
    }
    req.on('response', (res) => {
      responded = true
      let text = ''
      let ended = false
      res.setEncoding('utf8')
      res.on('data', chunk => { text += chunk })
      res.on('end', () => {
        ended = true
        done(resolve, { status: res.statusCode, headers: res.headers, body: text, socket: res.socket })
      })
      res.on('error', err => done(reject, err))
      res.on('close', () => {
        if (!ended) done(reject, new Error('response stream closed before end'))
      })
    })
    // A client writing to a connection the server has already answered and
    // closed can still see a write reset; only pre-response errors reject.
    req.on('error', (error) => { if (!responded) done(reject, error) })
  })
  return { req, received }
}

function postJson(mcp, message, { headers = {} } = {}) {
  const { req, received } = openPost(mcp, { headers })
  req.end(JSON.stringify(message))
  return received
}

// Chunked transfer encoding carries no Content-Length, so these bodies exercise
// the streaming byte count rather than the header fast path.
function postChunked(mcp, body) {
  const { req, received } = openPost(mcp, { headers: { 'transfer-encoding': 'chunked' } })
  req.end(body)
  return received
}

// Pads the padding field of an initialize message so the serialized body is
// exactly `targetBytes` UTF-8 bytes. Mostly 3-byte characters, so the UTF-16
// length stays far below the byte length: a reader measuring string length
// instead of bytes misjudges every one of these bodies.
function initializeBodyOfBytes(targetBytes) {
  const build = padding => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' }, padding } })
  let padding = ''
  while (Buffer.byteLength(build(padding), 'utf8') < targetBytes - 3) padding += '€'
  while (Buffer.byteLength(build(padding), 'utf8') < targetBytes) padding += 'x'
  const body = build(padding)
  assert.equal(Buffer.byteLength(body, 'utf8'), targetBytes, 'padding must hit the exact byte target')
  assert.ok(body.length < targetBytes, 'the UTF-16 length must stay below the byte length for this test to mean anything')
  return body
}

async function withServer(run, { onCall, ...mcpOptions } = {}) {
  const mcp = new LoopbackMcp(
    () => [{ name: 'note_bot', description: 'd', parameters: { type: 'object', properties: {} } }],
    onCall ?? (async () => ({ text: 'done' })),
    { maxBodyBytes: CAP, bodyTimeoutMs: NORMAL_TIMEOUT, ...mcpOptions },
  )
  await mcp.listen()
  try {
    await run(mcp)
  } finally {
    mcp.close()
  }
}

test('loopback MCP body cap: defaults exist and constructor validation falls back to them', async () => {
  assert.equal(DEFAULT_MAX_BODY_BYTES, 16 * 1024 * 1024)
  assert.equal(DEFAULT_BODY_TIMEOUT_MS, 30_000)
  const plain = new LoopbackMcp(() => [], async () => ({ text: 'ok' }))
  assert.equal(plain.maxBodyBytes, DEFAULT_MAX_BODY_BYTES)
  assert.equal(plain.bodyTimeoutMs, DEFAULT_BODY_TIMEOUT_MS)
  for (const invalid of [0, -5, 1.5, Number.NaN, '2048', undefined, 0x80000000, Number.MAX_SAFE_INTEGER]) {
    const mcp = new LoopbackMcp(() => [], async () => ({ text: 'ok' }), { maxBodyBytes: invalid, bodyTimeoutMs: invalid })
    assert.equal(mcp.maxBodyBytes, DEFAULT_MAX_BODY_BYTES, `maxBodyBytes ${invalid}`)
    assert.equal(mcp.bodyTimeoutMs, DEFAULT_BODY_TIMEOUT_MS, `bodyTimeoutMs ${invalid}`)
  }
  const custom = new LoopbackMcp(() => [], async () => ({ text: 'ok' }), { maxBodyBytes: 100, bodyTimeoutMs: 50 })
  assert.equal(custom.maxBodyBytes, 100)
  assert.equal(custom.bodyTimeoutMs, 50)
})

test('loopback MCP body cap: initialize, tools/list and tools/call within the limit work normally', async () => {
  await withServer(async (mcp) => {
    const init = await postJson(mcp, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })
    assert.equal(init.status, 200)
    assert.equal(JSON.parse(init.body).result.serverInfo.name, 'ds-bot')

    const list = await postJson(mcp, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    assert.equal(list.status, 200)
    assert.ok(JSON.parse(list.body).result.tools.some(tool => tool.name === 'note_bot'))

    // tools/call answers on a streamable HTTP SSE body.
    const call = await postJson(mcp, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'note_bot', arguments: {} } })
    assert.equal(call.status, 200)
    assert.match(call.headers['content-type'], /text\/event-stream/)
    const frame = call.body.split('\n\n').find(part => part.includes('"result"'))
    assert.ok(frame, 'an SSE data frame carries the tool result')
    const result = JSON.parse(frame.replace(/^data: /, ''))
    assert.equal(result.result.content[0].text, 'done:note_bot')
    assert.equal(result.result.isError, false)
  }, { onCall: async ({ name }) => ({ text: `done:${name}` }) })
})

test('loopback MCP body cap: exactly maxBodyBytes succeeds and maxBodyBytes + 1 is a 413, counted in UTF-8 bytes', async () => {
  await withServer(async (mcp) => {
    // Chunked both ways: the streaming count, not the Content-Length fast
    // path, decides these.
    const exact = await postChunked(mcp, initializeBodyOfBytes(CAP))
    assert.equal(exact.status, 200, 'exactly maxBodyBytes must pass')
    assert.equal(JSON.parse(exact.body).id, 1)

    const over = await postChunked(mcp, initializeBodyOfBytes(CAP + 1))
    assert.equal(over.status, 413, 'one byte over the cap must fail')
    assert.deepEqual(JSON.parse(over.body), { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'request body too large' } })
  })
})

test('loopback MCP body cap: multi-byte characters cannot smuggle bytes past the cap through UTF-16 length', async () => {
  await withServer(async (mcp) => {
    // 1024 times 'é' is 2048 UTF-8 bytes but only 1024 UTF-16 units; with the
    // JSON frame the body is 2118 bytes (over the 2048 cap) while its string
    // length stays far below it. A reader measuring .length would accept it.
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { padding: 'é'.repeat(1024) } })
    assert.ok(Buffer.byteLength(body, 'utf8') > CAP)
    assert.ok(body.length < CAP)
    const res = await postChunked(mcp, body)
    assert.equal(res.status, 413)
  })
})

test('loopback MCP body cap: an oversized Content-Length (including >15-digit uint64 integers) fails fast with 413 and Connection: close', async () => {
  await withServer(async (mcp) => {
    for (const declared of [String(CAP + 1), '9000000000000000000']) {
      const agent = new Agent({ keepAlive: true })
      const { req, received } = openPost(mcp, { headers: { 'content-length': declared }, agent })
      try {
        req.write('{"jsonrpc":"2.0"')
        const res = await received
        assert.equal(res.status, 413)
        assert.equal(res.headers.connection, 'close')
        assert.deepEqual(JSON.parse(res.body), { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'request body too large' } })
        if (res.socket && !res.socket.destroyed) {
          await new Promise(resolve => res.socket.once('close', resolve))
        }
      } finally {
        req.destroy()
        agent.destroy()
      }
    }
  })
})

test('loopback MCP body cap: a chunked body over the limit is rejected mid-stream with 413 and Connection: close', async () => {
  await withServer(async (mcp) => {
    const { req, received } = openPost(mcp, { headers: { 'transfer-encoding': 'chunked' } })
    try {
      // One write already over the cap, and the request is never ended: the 413
      // must come from the streaming byte count while the body is still open,
      // which also proves the server does not buffer unboundedly first.
      req.write('x'.repeat(CAP + 256))
      const res = await received
      assert.equal(res.status, 413)
      assert.equal(res.headers.connection, 'close')
      assert.deepEqual(JSON.parse(res.body), { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'request body too large' } })
    } finally {
      req.destroy()
    }
  })
})

test('loopback MCP body cap: heavily fragmented chunked body copies into bounded slabs cleanly at exact cap and +1', async () => {
  await withServer(async (mcp) => {
    const exactBody = Buffer.from(initializeBodyOfBytes(CAP), 'utf8')
    const { req: reqOk, received: recOk } = openPost(mcp, { headers: { 'transfer-encoding': 'chunked' } })
    try {
      for (let i = 0; i < exactBody.length; i += 4) reqOk.write(exactBody.subarray(i, i + 4))
      reqOk.end()
      const ok = await recOk
      assert.equal(ok.status, 200)
      assert.equal(JSON.parse(ok.body).id, 1)
    } finally {
      reqOk.destroy()
    }

    const overBody = Buffer.from(initializeBodyOfBytes(CAP + 1), 'utf8')
    const { req: reqOver, received: recOver } = openPost(mcp, { headers: { 'transfer-encoding': 'chunked' } })
    try {
      for (let i = 0; i < overBody.length; i += 4) {
        if (reqOver.destroyed) break
        reqOver.write(overBody.subarray(i, i + 4))
      }
      if (!reqOver.destroyed) reqOver.end()
      const over = await recOver
      assert.equal(over.status, 413)
    } finally {
      reqOver.destroy()
    }
  })
})

test('loopback MCP body cap: a stalled body times out with 408 and Connection: close', async () => {
  await withServer(async (mcp) => {
    const started = Date.now()
    const { req, received } = openPost(mcp, { headers: { 'transfer-encoding': 'chunked' } })
    try {
      req.write('{"jsonrpc":"2.0"')
      // The body never continues and the request never ends.
      const res = await received
      const elapsed = Date.now() - started
      assert.equal(res.status, 408)
      assert.equal(res.headers.connection, 'close')
      assert.deepEqual(JSON.parse(res.body), { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'request body timeout' } })
      assert.ok(elapsed < SHORT_TIMEOUT + 2000, `the answer arrives near the deadline, not never (took ${elapsed} ms)`)
    } finally {
      req.destroy()
    }
  }, { bodyTimeoutMs: SHORT_TIMEOUT })
})

test('loopback MCP body cap: trickling bytes cannot extend the total read deadline', async () => {
  await withServer(async (mcp) => {
    const started = Date.now()
    const { req, received } = openPost(mcp, { headers: { 'transfer-encoding': 'chunked' } })
    const trickle = setInterval(() => {
      if (!req.destroyed) req.write('x')
    }, 40)
    try {
      req.write('{"jsonrpc":"2.0"')
      const res = await received
      const elapsed = Date.now() - started
      assert.equal(res.status, 408)
      assert.equal(res.headers.connection, 'close')
      assert.deepEqual(JSON.parse(res.body), { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'request body timeout' } })
      assert.ok(elapsed < 1500, `a continuously trickling body must still hit the total deadline (took ${elapsed} ms)`)
    } finally {
      clearInterval(trickle)
      req.destroy()
    }
  }, { bodyTimeoutMs: SHORT_TIMEOUT })
})

test('loopback MCP body cap: a client destroying its socket mid-body during an active chunked read leaves the server healthy', async () => {
  const rejections = []
  const onUnhandled = (reason) => { rejections.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  try {
    await withServer(async (mcp) => {
      let sawFirstChunkResolve
      const sawFirstChunk = new Promise((resolve) => { sawFirstChunkResolve = resolve })
      mcp.server.once('request', (srvReq) => {
        srvReq.once('data', () => sawFirstChunkResolve())
      })
      const { req, received } = openPost(mcp, { headers: { 'transfer-encoding': 'chunked' } })
      received.catch(() => {})
      try {
        req.write('{"jsonrpc":"2.0","id":1')
        await sawFirstChunk
        req.destroy()
        await new Promise(resolve => setTimeout(resolve, 100))
        const health = await postJson(mcp, { jsonrpc: '2.0', id: 9, method: 'initialize', params: {} })
        assert.equal(health.status, 200, 'the server keeps answering after a client vanished mid-body')
        assert.equal(JSON.parse(health.body).id, 9)
      } finally {
        req.destroy()
      }
    })
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
  }
  assert.deepEqual(rejections, [], 'no unhandled rejection may escape the server')
})

test('loopback MCP body cap: LoopbackMcp.close() aborts an in-flight body read cleanly without unhandled rejections', async () => {
  const rejections = []
  const onUnhandled = (reason) => { rejections.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  try {
    const mcp = new LoopbackMcp(
      () => [],
      async () => ({ text: 'done' }),
      { maxBodyBytes: CAP, bodyTimeoutMs: NORMAL_TIMEOUT },
    )
    await mcp.listen()
    let sawFirstChunkResolve
    const sawFirstChunk = new Promise((resolve) => { sawFirstChunkResolve = resolve })
    mcp.server.once('request', (srvReq) => {
      srvReq.once('data', () => sawFirstChunkResolve())
    })
    const { req, received } = openPost(mcp, { headers: { 'transfer-encoding': 'chunked' } })
    received.catch(() => {})
    try {
      req.write('{"jsonrpc":"2.0","id":1')
      await sawFirstChunk
      mcp.close()
      await new Promise(resolve => setTimeout(resolve, 120))
    } finally {
      req.destroy()
      mcp.close()
    }
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
  }
  assert.deepEqual(rejections, [], 'closing server mid-body must not leak unhandled rejections')
})

test('loopback MCP body cap: transport guards and auth still answer before the body is read', async () => {
  await withServer(async (mcp) => {
    const oversized = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { padding: 'x'.repeat(CAP * 2) } }
    assert.ok(Buffer.byteLength(JSON.stringify(oversized), 'utf8') > CAP)
    // No token at all: 401, not 413 — an unauthenticated client must not even
    // probe the body limit.
    const unauthenticated = await postJson(mcp, oversized, { headers: { authorization: '' } })
    assert.equal(unauthenticated.status, 401)
    // A rebound Host header: 403 before auth and before the body limit.
    const rebind = await postJson(mcp, oversized, { headers: { host: 'attacker.example' } })
    assert.equal(rebind.status, 403)
  })
})

test('loopback MCP admission epoch: a tools/call whose HTTP headers arrived before cancel is refused even after admission reopens for the next turn', async () => {
  const calls = []
  await withServer(async (mcp) => {
    let sawFirstChunkResolve
    const sawFirstChunk = new Promise((resolve) => { sawFirstChunkResolve = resolve })
    mcp.server.once('request', (srvReq) => {
      srvReq.once('data', () => sawFirstChunkResolve())
    })
    const staleBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 77,
      method: 'tools/call',
      params: { name: 'note_bot', arguments: { message: 'from-dead-turn' } },
    })
    const splitAt = Math.floor(staleBody.length / 2)
    const { req, received } = openPost(mcp, { headers: { 'transfer-encoding': 'chunked' } })
    req.write(staleBody.slice(0, splitAt))
    await sawFirstChunk

    // Cancel the turn and then immediately reopen admission for the replacement
    // prompt BEFORE the stale HTTP request finishes streaming its body.
    mcp.closeAdmission('interrupted by user')
    mcp.openAdmission()

    req.end(staleBody.slice(splitAt))
    const staleRes = await received
    assert.equal(staleRes.status, 200)
    const dataLine = staleRes.body.split('\n').find(line => line.startsWith('data: '))
    assert.ok(dataLine, `expected SSE data line, got: ${staleRes.body}`)
    const payload = JSON.parse(dataLine.slice('data: '.length))
    assert.equal(payload.id, 77)
    assert.equal(payload.result?.isError, true, 'pre-cancel request must be refused with isError: true after admission reopens')
    assert.equal(calls.length, 0, 'pre-cancel request must never enter onCall after admission reopens')

    // A fresh request arriving after openAdmission() succeeds normally.
    const freshRes = await postJson(mcp, {
      jsonrpc: '2.0',
      id: 78,
      method: 'tools/call',
      params: { name: 'note_bot', arguments: { message: 'from-new-turn' } },
    })
    assert.equal(freshRes.status, 200)
    const freshLine = freshRes.body.split('\n').find(line => line.startsWith('data: '))
    assert.ok(freshLine)
    const freshPayload = JSON.parse(freshLine.slice('data: '.length))
    assert.equal(freshPayload.id, 78)
    assert.equal(freshPayload.result?.isError, false)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].arguments.message, 'from-new-turn')
  }, {
    onCall: async (call) => {
      calls.push(call)
      return { text: `ok:${call.arguments.message}` }
    },
  })
})
