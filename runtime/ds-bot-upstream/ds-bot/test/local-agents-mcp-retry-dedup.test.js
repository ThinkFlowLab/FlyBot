import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'

const TOOLS = [
  {
    name: 'ask_user',
    description: 'Ask the user a question',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } },
      },
      required: ['question'],
    },
  },
  {
    name: 'bot_remember',
    description: 'Remember a note',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
]

function makeLive(t) {
  const adapter = new LocalAgentAdapter({
    toolsFor: () => TOOLS,
    cwdFor: async () => process.cwd(),
    presetFor: () => 'standard',
    record: () => ({}),
    saveRecord: () => {},
  })
  const events = []
  const live = {
    sessionId: 'sess-retry-1',
    spec: { kind: 'acp', id: 'local-devin-cli' },
    pending: new Map(),
    events,
    push: event => events.push(event),
  }
  t.after(async () => {
    live.mcp?.close()
    await adapter.dispose()
  })
  return { adapter, live, events }
}

const initializeMcp = async (mcp, id = 1) => {
  const res = await fetch(mcp.url, {
    method: 'POST',
    headers: { authorization: `Bearer ${mcp.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'initialize', params: {} }),
  })
  assert.equal(res.status, 200)
  return res.json()
}

const startToolCall = (mcp, { id, name, arguments: args, signal }) => fetch(mcp.url, {
  method: 'POST',
  headers: { authorization: `Bearer ${mcp.token}`, 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  signal,
})

const readSseResult = async (response) => {
  assert.equal(response.status, 200)
  const text = await response.text()
  const lines = text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
  return lines.findLast(msg => msg.result !== undefined)
}

const waitUntil = async (predicate, timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('condition timed out')
}

test('loopback MCP reconnect + retry of ask_user coalesces onto the pending card instead of emitting a duplicate (#2279)', async (t) => {
  const { adapter, live, events } = makeLive(t)
  const mcp = await adapter.ensureMcp(live, () => TOOLS)

  await initializeMcp(mcp, 1)
  const ac1 = new AbortController()
  const firstReq = startToolCall(mcp, {
    id: 2,
    name: 'ask_user',
    arguments: { question: 'Deploy to staging?', options: ['Yes', 'No'] },
    signal: ac1.signal,
  })
  // Prevent unhandled rejection when we intentionally abort the first SSE transport.
  firstReq.catch(() => {})

  await waitUntil(() => events.length === 1)
  assert.equal(events.length, 1)
  assert.equal(live.pending.size, 1)
  const [originalDshCallId, pendingEntry] = [...live.pending.entries()][0]

  // Simulate the CLI's MCP HTTP/SSE transport dropping while the user is still thinking.
  ac1.abort()
  await waitUntil(() => pendingEntry.detached === true)

  // The CLI re-initializes and retries ask_user with a new JSON-RPC id and reordered keys.
  await initializeMcp(mcp, 10)
  const retryReq = startToolCall(mcp, {
    id: 11,
    name: 'ask_user',
    arguments: { options: ['Yes', 'No'], question: 'Deploy to staging?' },
  })
  await waitUntil(() => pendingEntry.detached === false && pendingEntry.waiters.size === 1)

  // Still only one DSH tool call and one pending card.
  assert.equal(events.length, 1, 'retry must not emit a duplicate ask_user call')
  assert.equal(live.pending.size, 1)

  // Answer the original card and confirm the retried SSE receives the exact answer.
  live.pending.delete(originalDshCallId)
  pendingEntry.resolve({ text: 'Yes', isError: false })
  const retryResponse = await retryReq
  const rpc = await readSseResult(retryResponse)
  assert.equal(rpc.id, 11)
  assert.equal(rpc.result.isError, false)
  assert.equal(rpc.result.content[0].text, 'Yes')

  // Once answered and cleared, an intentional repeat of the same ask_user opens a fresh card.
  const freshReq = startToolCall(mcp, {
    id: 20,
    name: 'ask_user',
    arguments: { question: 'Deploy to staging?', options: ['Yes', 'No'] },
  })
  await waitUntil(() => events.length === 2)
  assert.equal(live.pending.size, 1)
  const [secondId, secondEntry] = [...live.pending.entries()][0]
  assert.notEqual(secondId, originalDshCallId)
  live.pending.delete(secondId)
  secondEntry.resolve({ text: 'No', isError: false })
  const freshRpc = await readSseResult(await freshReq)
  assert.equal(freshRpc.id, 20)
  assert.equal(freshRpc.result.content[0].text, 'No')
})

test('half-open duplicate ask_user before the first SSE closes still coalesces onto the open card (#2279)', async (t) => {
  const { adapter, live, events } = makeLive(t)
  const mcp = await adapter.ensureMcp(live, () => TOOLS)

  const req1 = startToolCall(mcp, { id: 1, name: 'ask_user', arguments: { question: 'Proceed?' } })
  await waitUntil(() => events.length === 1)
  const req2 = startToolCall(mcp, { id: 2, name: 'ask_user', arguments: { question: 'Proceed?' } })
  await waitUntil(() => [...live.pending.values()][0].waiters.size === 2)

  assert.equal(events.length, 1)
  const [dshId, entry] = [...live.pending.entries()][0]
  live.pending.delete(dshId)
  entry.resolve({ text: 'Go ahead', isError: false })

  const [res1, res2] = await Promise.all([req1.then(readSseResult), req2.then(readSseResult)])
  assert.equal(res1.result.content[0].text, 'Go ahead')
  assert.equal(res2.result.content[0].text, 'Go ahead')
})

test('non-card tools coalesce only after disconnect, never when genuinely invoked concurrently (#2279)', async (t) => {
  const { adapter, live, events } = makeLive(t)
  const mcp = await adapter.ensureMcp(live, () => TOOLS)

  // Two live concurrent calls with identical arguments both run independently.
  const concurrent1 = startToolCall(mcp, { id: 1, name: 'bot_remember', arguments: { text: 'note A' } })
  await waitUntil(() => events.length === 1)
  const concurrent2 = startToolCall(mcp, { id: 2, name: 'bot_remember', arguments: { text: 'note A' } })
  await waitUntil(() => events.length === 2)
  assert.equal(live.pending.size, 2)

  for (const [id, entry] of Array.from(live.pending.entries())) {
    live.pending.delete(id)
    entry.resolve({ text: `ok:${id}`, isError: false })
  }
  await Promise.all([concurrent1.then(readSseResult), concurrent2.then(readSseResult)])

  // A call whose SSE dropped before settling coalesces on reconnect retry.
  const ac = new AbortController()
  const dropped = startToolCall(mcp, { id: 3, name: 'bot_remember', arguments: { text: 'note B' }, signal: ac.signal })
  dropped.catch(() => {})
  await waitUntil(() => events.length === 3)
  const [pendingId, pendingEntry] = [...live.pending.entries()][0]
  ac.abort()
  await waitUntil(() => pendingEntry.detached === true)

  const retried = startToolCall(mcp, { id: 4, name: 'bot_remember', arguments: { text: 'note B' } })
  await waitUntil(() => pendingEntry.detached === false)
  assert.equal(events.length, 3, 'reconnected retry after SSE drop reuses the in-flight call')

  live.pending.delete(pendingId)
  pendingEntry.resolve({ text: 'saved B', isError: false })
  const retryRpc = await readSseResult(await retried)
  assert.equal(retryRpc.id, 4)
  assert.equal(retryRpc.result.content[0].text, 'saved B')
})
