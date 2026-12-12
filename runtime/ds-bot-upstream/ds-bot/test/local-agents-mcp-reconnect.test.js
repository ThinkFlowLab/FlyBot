import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request as httpRequest } from 'node:http'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { LoopbackMcp } from '../src/host/local-agents/mcp.js'

const FAKE_ACP = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))

const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const toolResult = (id, callId, text, isError = false) => ({ id, role: 'tool', content: [{ type: 'text', text }], toolCallId: callId, isError, source: { kind: 'tool', callId } })

function makeAdapter({ records = {}, preset = 'workspace-write', acpArgs = [], cwdFor, toolsFor, specPatch } = {}) {
  const spawned = []
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [
      { id: 'fake', name: 'Fake ACP', command: 'x', args: [] },
      { id: 'fake2', name: 'Fake ACP 2', command: 'x', args: [] },
    ],
    findExecutable: path => path,
    spawnEngine: (_kind, route, spec) => {
      const merged = specPatch ? { ...spec, ...specPatch(route, spec) } : spec
      const engine = new AcpEngine(route, { ...merged, command: process.execPath, args: [FAKE_ACP, ...acpArgs] }, { findExecutable: path => path })
      spawned.push(engine)
      return engine
    },
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, record) => { records[sessionId] = record },
    presetFor: typeof preset === 'function' ? preset : () => preset,
    reviewFor: () => false,
    cwdFor: cwdFor ?? (async () => mkdtempSync(join(tmpdir(), 'dsb-mcp-reconnect-'))),
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-mcp-probe-')),
    toolsFor: toolsFor ?? (() => [{ name: 'message_bot', description: 'Message another Bot', parameters: { type: 'object', properties: { to: { type: 'string' }, message: { type: 'string' } } } }]),
  })
  adapter._spawned = spawned
  return adapter
}

async function collect(stream) {
  const out = { text: '', thinking: '', calls: [], finish: undefined }
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') out.text += chunk.text
    else if (chunk.type === 'reasoning-delta') out.thinking += chunk.text
    else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') out.calls.push(chunk.block)
    else if (chunk.type === 'finish') out.finish = chunk.reason
  }
  return out
}

const options = (sessionId, messages, extra = {}) => ({
  provider: 'local-acp-fake',
  model: 'default',
  sessionId,
  messages,
  tools: [{ name: 'message_bot' }],
  signal: AbortSignal.timeout(30_000),
  ...extra,
})

async function mcpPost(mcp, body) {
  return fetch(mcp.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${mcp.token}` },
    body: JSON.stringify(body),
  })
}

async function mcpCallDirect(mcp, name, args = {}) {
  const response = await mcpPost(mcp, { jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name, arguments: args } })
  assert.equal(response.status, 200)
  const text = await response.text()
  const dataLine = text.split('\n').map(row => row.trim()).find(row => row.startsWith('data: ') && row.includes('"result"'))
  assert.ok(dataLine, `expected JSON-RPC result SSE line, got: ${text}`)
  return JSON.parse(dataLine.slice(6)).result
}

async function openSseStream(mcp) {
  const controller = new AbortController()
  const response = await fetch(mcp.url, {
    method: 'GET',
    headers: { authorization: `Bearer ${mcp.token}`, accept: 'text/event-stream' },
    signal: controller.signal,
  })
  assert.equal(response.status, 200)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  return {
    controller,
    reader,
    async nextEvent(timeoutMs = 5_000) {
      let buf = ''
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const remaining = Math.max(1, deadline - Date.now())
        const { done, value } = await Promise.race([
          reader.read(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for SSE event')), remaining)),
        ])
        if (done) return undefined
        buf += decoder.decode(value, { stream: true })
        const at = buf.indexOf('\n\n')
        if (at !== -1) {
          const block = buf.slice(0, at)
          const data = block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n')
          if (data !== '') return JSON.parse(data)
          buf = buf.slice(at + 2)
        }
      }
      throw new Error('timed out waiting for SSE data event')
    },
    async close() {
      controller.abort()
      await reader.cancel().catch(() => {})
    },
  }
}

function watchClosed(server, timeoutMs = 5_000) {
  assert.equal(server.listening, true, 'expected server to be listening before subscribing close')
  return once(server, 'close', { signal: AbortSignal.timeout(timeoutMs) }).then(() => {
    assert.equal(server.listening, false)
  })
}

test('LoopbackMcp detach fails in-flight calls, rejects direct detached calls safely, keeps SSE open, and rebind restores calls', async (t) => {
  let tools = [{ name: 'message_bot', description: 'Send message' }]
  let holdCall
  let listedCount = 0
  let streamsEmptyCount = 0
  const mcp = new LoopbackMcp(
    () => tools,
    () => new Promise((resolve) => { holdCall = resolve }),
    {
      onToolsListed: () => { listedCount += 1 },
      onStreamsEmpty: () => { streamsEmptyCount += 1 },
    },
  )
  t.after(() => mcp.close())
  await mcp.listen()

  const sse = await openSseStream(mcp)
  t.after(() => sse.close())
  assert.equal(mcp.streams.size, 1)

  // Start an in-flight tools/call that will hang until detach().
  const inFlightPromise = mcpCallDirect(mcp, 'message_bot', { to: 'Chief', message: 'hi' })
  while (holdCall === undefined) await new Promise(resolve => setTimeout(resolve, 5))

  mcp.detach()

  const inFlightResult = await inFlightPromise
  assert.equal(inFlightResult.isError, true)
  assert.equal(inFlightResult.content[0].text, 'the session closed')

  // Server & SSE remain alive after detach().
  assert.equal(mcp.server.listening, true)
  assert.equal(mcp.streams.size, 1)

  // tools/list returns the snapshotted tools without invoking the cleared callback.
  tools = [{ name: 'should_not_appear', description: 'stale ref' }]
  const listRes = await (await mcpPost(mcp, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })).json()
  assert.deepEqual(listRes.result.tools.map(entry => entry.name), ['message_bot'])
  assert.equal(listedCount, 0)

  // Direct tools/call while detached returns a safe error stub.
  const detachedResult = await mcpCallDirect(mcp, 'message_bot', { to: 'Chief', message: 'hello' })
  assert.equal(detachedResult.isError, true)
  assert.equal(detachedResult.content[0].text, 'The session is idle and not accepting tool calls.')

  // Rebind to new callbacks and updated tools.
  let reboundListed = 0
  const updatedTools = [
    { name: 'message_bot', description: 'Send message' },
    { name: 'delegate_work', description: 'Delegate work' },
  ]
  mcp.rebind(
    () => updatedTools,
    async ({ name, arguments: args }) => ({ isError: false, text: `rebound:${name}:${args.to}` }),
    { onToolsListed: () => { reboundListed += 1 } },
  )

  const reboundList = await (await mcpPost(mcp, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })).json()
  assert.deepEqual(reboundList.result.tools.map(entry => entry.name), ['message_bot', 'delegate_work'])
  assert.equal(reboundListed, 1)

  const reboundCall = await mcpCallDirect(mcp, 'message_bot', { to: 'Kai' })
  assert.equal(reboundCall.isError, false)
  assert.equal(reboundCall.content[0].text, 'rebound:message_bot:Kai')

  // Detach again and verify idempotent close() while detached cleans up server & SSE.
  mcp.detach()
  const closed = watchClosed(mcp.server)
  mcp.close()
  mcp.close()
  await closed
  assert.equal(mcp.streams.size, 0)
  assert.equal(streamsEmptyCount, 0)
})

for (const transport of ['HTTP', 'stdio']) {
  test(`shared-process ACP retains and rebinds ${transport} MCP across idle teardown and notifies tool changes (#3119)`, async (t) => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-shared-mcp-retain-')))
    const records = {}
    let currentTools = [
      { name: 'message_bot', description: 'Message another Bot', parameters: { type: 'object', properties: { to: { type: 'string' }, message: { type: 'string' } } } },
    ]
    const acpArgs = ['--keep-loaded-mcp', ...(transport === 'stdio' ? ['--no-http-mcp'] : [])]
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      acpArgs,
      toolsFor: () => currentTools,
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    const useTool = async (id, messages, replyId, result) => {
      const call = await send(id, messages)
      assert.equal(call.calls[0]?.name, 'message_bot', call.text)
      const reply = toolResult(replyId, call.calls[0].id, result)
      const answer = await send(id, [...messages, reply])
      assert.equal(answer.text, `tool said: ${result}`)
      return [...messages, reply]
    }

    const first = [user('m1', 'call-tool')]
    const aHistory = await useTool('a', first, 'm2', 'initial A')
    const bHistory = await useTool('b', first, 'm2', 'initial B')

    const a = adapter.live.get('a')
    const b = adapter.live.get('b')
    assert.equal(a.engine, b.engine)
    const sharedPid = a.engine.child.pid
    const originalMcp = a.mcp
    const originalUrl = originalMcp.url
    const originalToken = originalMcp.token

    // Establish an open SSE stream and record initial served tools on `a`.
    const sse = await openSseStream(originalMcp)
    t.after(() => sse.close())
    const initialList = await (await mcpPost(originalMcp, { jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} })).json()
    assert.deepEqual(initialList.result.tools.map(entry => entry.name), ['message_bot'])
    assert.equal(originalMcp.streams.size, 1)

    // Idle-close `a` while `b` keeps the shared CLI process alive.
    await adapter.closeLive(a, { idle: true })
    assert.equal(adapter.live.has('a'), false)
    assert.equal(b.engine.child.pid, sharedPid)
    assert.equal(originalMcp.server.listening, true)
    assert.equal(originalMcp.streams.size, 1)

    // Detached MCP rejects direct tools/call safely.
    const detachedCall = await mcpCallDirect(originalMcp, 'message_bot', { to: 'Chief', message: 'ping' })
    assert.equal(detachedCall.isError, true)
    assert.equal(detachedCall.content[0].text, 'The session is idle and not accepting tool calls.')

    // Session `b` continues calling team tools unaffected on the same process.
    const bHistory2 = await useTool('b', [...bHistory, user('m3', 'call-tool')], 'm4', 'still alive B')
    assert.equal(adapter.live.get('b').engine.child.pid, sharedPid)

    // Change the Bot's tool list while `a` is idle.
    currentTools = [
      ...currentTools,
      { name: 'delegate_work', description: 'Delegate work to another Bot', parameters: { type: 'object', properties: { to: { type: 'string' } } } },
    ]

    // Resume `a` with a team tool call; it must reuse the exact same MCP & PID and notify SSE.
    const notified = sse.nextEvent()
    const aHistory2 = await useTool('a', [...aHistory, user('m3', 'call-tool')], 'm4', 'resumed A')
    const aResumed = adapter.live.get('a')
    assert.equal(aResumed.engine.child.pid, sharedPid)
    assert.equal(aResumed.engineSession.resumed, true)
    assert.equal(aResumed.mcp, originalMcp)
    assert.equal(aResumed.mcp.url, originalUrl)
    assert.equal(aResumed.mcp.token, originalToken)

    const notice = await notified
    assert.equal(notice?.method, 'notifications/tools/list_changed')

    const refreshedList = await (await mcpPost(originalMcp, { jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} })).json()
    assert.deepEqual(refreshedList.result.tools.map(entry => entry.name), ['message_bot', 'delegate_work'])

    // Verify `b` still works and then closing the last session shuts down all retained MCPs.
    await useTool('b', [...bHistory2, user('m5', 'call-tool')], 'm6', 'final B')
    assert.ok(aHistory2.length > aHistory.length)

    // Idle-close `a` again (retains MCP), then close `b` (last session) -> engine closes all retained MCPs.
    await adapter.closeLive(aResumed, { idle: true })
    assert.equal(originalMcp.server.listening, true)
    const bLive = adapter.live.get('b')
    const closedA = watchClosed(originalMcp.server)
    const closedB = watchClosed(bLive.mcp.server)
    await adapter.closeLive(bLive, { idle: true })
    await closedA
    await closedB
    assert.equal(aResumed.engine.retainedMcps.size, 0)
  })
}

test('shared-process ACP model and preset switch hot-recycle reuses the same MCP and PID', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-shared-recycle-')))
  const records = {}
  let presetA = 'workspace-write'
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    preset: sessionId => (sessionId === 'a' ? presetA : 'workspace-write'),
    acpArgs: ['--keep-loaded-mcp'],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages, extra = {}) => collect(adapter.stream(options(id, messages, extra)))
  const useTool = async (id, messages, replyId, result, extra = {}) => {
    const call = await send(id, messages, extra)
    assert.equal(call.calls[0]?.name, 'message_bot', call.text)
    const reply = toolResult(replyId, call.calls[0].id, result)
    const answer = await send(id, [...messages, reply], extra)
    assert.equal(answer.text, `tool said: ${result}`)
    return [...messages, reply]
  }

  const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'before switch', { model: 'fake-large' })
  await useTool('b', [user('m1', 'call-tool')], 'm2', 'keep warm B', { model: 'fake-large' })

  const engine = adapter.live.get('a').engine
  const sharedPid = engine.child.pid
  const originalMcp = adapter.live.get('a').mcp

  // Switch model on `a` (triggers hot-recycle via closeLive({ idle: true })).
  const hA2 = await useTool('a', [...hA1, user('m3', 'call-tool')], 'm4', 'after model switch', { model: 'fake-small' })
  const afterModel = adapter.live.get('a')
  assert.equal(engine.child.pid, sharedPid)
  assert.equal(afterModel.mcp, originalMcp)
  assert.equal(afterModel.mcp.url, originalMcp.url)
  assert.equal(afterModel.mcp.token, originalMcp.token)

  // Switch preset on `a` (triggers hot-recycle again).
  presetA = 'danger-full-access'
  await useTool('a', [...hA2, user('m5', 'call-tool')], 'm6', 'after preset switch', { model: 'fake-small' })
  const afterPreset = adapter.live.get('a')
  assert.equal(engine.child.pid, sharedPid)
  assert.equal(afterPreset.mcp, originalMcp)
})

test('shared CLI crash (SIGKILL) closes retained MCPs immediately and recovers on respawn', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-shared-crash-')))
  const records = {}
  const adapter = makeAdapter({ records, cwdFor: async () => cwd, acpArgs: ['--keep-loaded-mcp'] })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages) => collect(adapter.stream(options(id, messages)))
  const first = [user('m1', 'hello')]
  await send('a', first)
  await send('b', first)

  const a = adapter.live.get('a')
  const engine = a.engine
  const oldPid = engine.child.pid
  const retainedMcp = a.mcp

  await adapter.closeLive(a, { idle: true })
  assert.equal(retainedMcp.server.listening, true)
  assert.equal(engine.retainedMcps.size, 1)

  const mcpClosed = watchClosed(retainedMcp.server)
  engine.child.kill('SIGKILL')
  await mcpClosed
  assert.equal(engine.retainedMcps.size, 0)

  // Respawn via `b`, then resume `a` -> `a` gets a fresh MCP on the new CLI process and calls team tools.
  await send('b', [...first, user('m2', 'after crash B')])
  const newPid = engine.child.pid
  assert.notEqual(newPid, oldPid)

  const aMsgs = [...first, user('m2', 'call-tool')]
  const call = await send('a', aMsgs)
  assert.equal(call.calls[0]?.name, 'message_bot', call.text)
  const aNew = adapter.live.get('a')
  assert.notEqual(aNew.mcp, retainedMcp)
  assert.notEqual(aNew.mcp.url, retainedMcp.url)
  const answer = await send('a', [...aMsgs, toolResult('m3', call.calls[0].id, 'recovered A')])
  assert.equal(answer.text, 'tool said: recovered A')
})

test('explicit closeSession, closeRoute, dispose, and route switch clean up retained MCPs', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-shared-cleanup-')))
  const recordPath = join(cwd, 'rpc.jsonl')
  const records = {}
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    acpArgs: ['--keep-loaded-mcp', '--record', recordPath],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages, provider = 'local-acp-fake') => collect(adapter.stream(options(id, messages, { provider })))
  const useTool = async (id, messages, replyId, result, provider = 'local-acp-fake') => {
    const call = await send(id, messages, provider)
    assert.equal(call.calls[0]?.name, 'message_bot', call.text)
    const reply = toolResult(replyId, call.calls[0].id, result)
    const answer = await send(id, [...messages, reply], provider)
    assert.equal(answer.text, `tool said: ${result}`)
    return [...messages, reply]
  }
  const recordedCloses = () => readFileSync(recordPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line))
    .filter(entry => entry.method === 'session/close')

  // 1. Explicit closeSession on an active session closes MCP + sends session/close while `b` stays alive.
  const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'A1')
  const hB1 = await useTool('b', [user('m1', 'call-tool')], 'm2', 'B1')
  const engine = adapter.live.get('a').engine
  const sharedPid = engine.child.pid
  const mcpA1 = adapter.live.get('a').mcp
  const savedCliIdA = records.a.cliSessionId

  const closedA1 = watchClosed(mcpA1.server)
  await adapter.closeSession('a')
  await closedA1
  assert.equal(engine.child.pid, sharedPid)
  assert.equal(engine.retainedMcps.size, 0)
  assert.ok(recordedCloses().some(entry => entry.params.sessionId === savedCliIdA))

  // Re-opening `a` on the same shared CLI gets a fresh MCP and team tools still work because session/close unloaded it.
  const hA2 = await useTool('a', [...hA1, user('m3', 'call-tool')], 'm4', 'A2')
  const mcpA2 = adapter.live.get('a').mcp
  assert.notEqual(mcpA2, mcpA1)
  assert.equal(engine.child.pid, sharedPid)

  // 2. Explicit closeSession on an ALREADY-IDLE session closes its retained MCP + sends session/close.
  await adapter.closeLive(adapter.live.get('a'), { idle: true })
  assert.equal(mcpA2.server.listening, true)
  const closesBefore = recordedCloses().length
  const closedA2 = watchClosed(mcpA2.server)
  await adapter.closeSession('a')
  await closedA2
  assert.equal(engine.retainedMcps.size, 0)
  assert.equal(recordedCloses().length, closesBefore + 1)

  // Re-opening `a` again works with fresh MCP on same PID.
  const hA3 = await useTool('a', [...hA2, user('m5', 'call-tool')], 'm6', 'A3')
  const mcpA3 = adapter.live.get('a').mcp
  assert.notEqual(mcpA3, mcpA2)

  // 3. Route switch from an idle session releases its retained MCP on the old route via session/close.
  await adapter.closeLive(adapter.live.get('a'), { idle: true })
  assert.equal(mcpA3.server.listening, true)
  const closedA3 = watchClosed(mcpA3.server)
  await send('a', [...hA3, user('m7', 'switched route')], 'local-acp-fake2')
  await closedA3
  assert.equal(engine.retainedMcps.size, 0)
  // `b` on the old route is still alive and working.
  await useTool('b', [...hB1, user('m3', 'call-tool')], 'm4', 'B2')

  // 4. closeRoute closes both live and retained MCPs on that route.
  await send('c', [user('m1', 'hello')], 'local-acp-fake')
  const mcpC = adapter.live.get('c').mcp
  await adapter.closeLive(adapter.live.get('c'), { idle: true })
  assert.equal(mcpC.server.listening, true)
  const mcpB = adapter.live.get('b').mcp
  const closedC = watchClosed(mcpC.server)
  const closedB = watchClosed(mcpB.server)
  await adapter.closeRoute('local-acp-fake')
  await closedC
  await closedB

  // 5. dispose() closes retained MCPs across remaining routes.
  await send('d', [user('m1', 'hello')], 'local-acp-fake2')
  const mcpD = adapter.live.get('d').mcp
  await adapter.closeLive(adapter.live.get('d'), { idle: true })
  assert.equal(mcpD.server.listening, true)
  const closedD = watchClosed(mcpD.server)
  await adapter.dispose()
  await closedD
})

test('maintain() (note and compact) preserves an idle session retained MCP and unloads cold sessions so future tools are not poisoned', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-shared-maintain-')))
  const recordPath = join(cwd, 'rpc.jsonl')
  const records = {}
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    acpArgs: ['--keep-loaded-mcp', '--record', recordPath],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages) => collect(adapter.stream(options(id, messages)))
  const useTool = async (id, messages, replyId, result) => {
    const call = await send(id, messages)
    assert.equal(call.calls[0]?.name, 'message_bot', call.text)
    const reply = toolResult(replyId, call.calls[0].id, result)
    const answer = await send(id, [...messages, reply])
    assert.equal(answer.text, `tool said: ${result}`)
    return [...messages, reply]
  }

  // Warm sessions `a` and `b` share one CLI process.
  const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'before maintain A')
  await send('b', [user('m1', 'keep warm B')])
  const engine = adapter.live.get('a').engine
  const sharedPid = engine.child.pid
  const mcpA = adapter.live.get('a').mcp

  // Idle-close `a` so its MCP is retained.
  await adapter.closeLive(adapter.live.get('a'), { idle: true })
  assert.equal(mcpA.server.listening, true)

  // Running note() and compact() on idle `a` must NOT close or release its retained MCP.
  const noteText = await adapter.note('a', 'write a handoff note')
  assert.match(noteText, /ok: write a handoff note/)
  assert.equal(mcpA.server.listening, true)
  assert.equal(engine.hasRetainedMcp('a', { cwd }), true)

  const compactResult = await adapter.compact('a')
  assert.equal(compactResult, 'done')
  assert.equal(mcpA.server.listening, true)
  assert.equal(engine.hasRetainedMcp('a', { cwd }), true)

  // Resuming `a` reuses the retained MCP and calls team tools on the same PID.
  await useTool('a', [...hA1, user('m3', 'call-tool')], 'm4', 'after maintain A')
  assert.equal(adapter.live.get('a').mcp, mcpA)
  assert.equal(engine.child.pid, sharedPid)

  // Cold session `cold` was never loaded in this shared CLI process (no retained MCP).
  records.cold = {
    route: 'local-acp-fake',
    cliSessionId: 'acp-cold-saved',
    cwd,
    model: 'default',
    handedId: 'm0',
  }
  const coldNote = await adapter.note('cold', 'cold handoff')
  assert.match(coldNote, /ok: cold handoff/)
  assert.equal(engine.child.pid, sharedPid)

  // Cold maintain() must have called session/close so the next real turn can attach MCP cleanly.
  const closeEvents = readFileSync(recordPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line))
    .filter(entry => entry.method === 'session/close')
  assert.ok(closeEvents.some(entry => entry.params.sessionId === 'acp-cold-saved'))

  await useTool('cold', [user('m0', 'old'), user('m1', 'call-tool')], 'm2', 'cold tool works')
  assert.equal(engine.child.pid, sharedPid)
})

test('cwdPerProcess shared ACP retains per-worker MCPs and closes them when the worker retires', async (t) => {
  const dirA = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-cwd-retain-a-')))
  const dirB = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-cwd-retain-b-')))
  const records = {}
  const cwds = { a1: dirA, a2: dirA, b1: dirB }
  const adapter = makeAdapter({
    records,
    cwdFor: async sessionId => cwds[sessionId],
    acpArgs: ['--keep-loaded-mcp'],
    specPatch: () => ({ cwdPerProcess: true, sessionPerProcess: false }),
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(dirA, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    rmSync(dirB, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages) => collect(adapter.stream(options(id, messages)))
  const useTool = async (id, messages, replyId, result) => {
    const call = await send(id, messages)
    assert.equal(call.calls[0]?.name, 'message_bot', call.text)
    const reply = toolResult(replyId, call.calls[0].id, result)
    const answer = await send(id, [...messages, reply])
    assert.equal(answer.text, `tool said: ${result}`)
    return [...messages, reply]
  }

  const hA1 = await useTool('a1', [user('m1', 'call-tool')], 'm2', 'A1 init')
  await send('a2', [user('m1', 'keep dirA alive')])
  await send('b1', [user('m1', 'keep dirB alive')])

  const engine = adapter.live.get('a1').engine
  const workerA = engine.workerOf(adapter.live.get('a1').engineSession)
  const workerB = engine.workerOf(adapter.live.get('b1').engineSession)
  assert.notEqual(workerA, workerB)
  const pidA = workerA.child.pid
  const mcpA1 = adapter.live.get('a1').mcp

  // Idling `a1` while `a2` stays on workerA retains `a1`'s MCP on workerA.
  await adapter.closeLive(adapter.live.get('a1'), { idle: true })
  assert.equal(mcpA1.server.listening, true)
  assert.equal(workerA.retired, false)

  // Resuming `a1` in dirA claims the retained MCP on workerA.
  await useTool('a1', [...hA1, user('m3', 'call-tool')], 'm4', 'A1 resumed')
  assert.equal(adapter.live.get('a1').mcp, mcpA1)
  assert.equal(engine.workerOf(adapter.live.get('a1').engineSession).child.pid, pidA)

  // Idling `a1` again, then idling `a2` (last session in dirA) retires workerA and closes both MCPs even while dirB stays live.
  await adapter.closeLive(adapter.live.get('a1'), { idle: true })
  assert.equal(mcpA1.server.listening, true)
  const mcpA2 = adapter.live.get('a2').mcp
  const closedA1 = watchClosed(mcpA1.server)
  const closedA2 = watchClosed(mcpA2.server)
  await adapter.closeLive(adapter.live.get('a2'), { idle: true })
  await closedA1
  await closedA2
  assert.equal(workerA.retired, true)
  assert.equal(workerB.retired, false)
})

// ---------------------------------------------------------------------------
// Regression tests for Codex R1 P1-1..P1-4 and P2-1..P2-6
// ---------------------------------------------------------------------------

test('P1-1: stale session from crashed peer never cancels, closes, or wipes cache of a new peer session with the same CLI id', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-p1-1-peer-bind-')))
  const recordPath = join(cwd, 'rpc.jsonl')
  const records = {}
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    acpArgs: ['--keep-loaded-mcp', '--thought-levels', '--record', recordPath],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages, extra = {}) => collect(adapter.stream(options(id, messages, extra)))
  const useTool = async (id, messages, replyId, result, extra = {}) => {
    const call = await send(id, messages, extra)
    assert.equal(call.calls[0]?.name, 'message_bot', call.text)
    const reply = toolResult(replyId, call.calls[0].id, result)
    const answer = await send(id, [...messages, reply], extra)
    assert.equal(answer.text, `tool said: ${result}`)
    return [...messages, reply]
  }

  // 1. Open `a` on peer P1 -> gets CLI session id `acp-1`.
  await send('a', [user('m1', 'hello A')])
  const liveA = adapter.live.get('a')
  const engine = liveA.engine
  const oldPid = engine.child.pid
  assert.equal(liveA.cliSessionId, 'acp-1')

  // 2. Crash peer P1 while `liveA` still holds `engineSession` pointing at P1 (`acp-1`).
  const oldChildExited = once(engine.child, 'close', { signal: AbortSignal.timeout(5_000) })
  engine.child.kill('SIGKILL')
  await oldChildExited
  while (engine.peer !== undefined) await new Promise(resolve => setTimeout(resolve, 5))

  // 3. Open `b` on the same engine -> spawns peer P2 -> gets the SAME CLI session id `acp-1`.
  const hB1 = await useTool('b', [user('m1', 'call-tool')], 'm2', 'B initial', { reasoningEffort: 'high' })
  const liveB = adapter.live.get('b')
  const newPid = engine.child.pid
  assert.notEqual(newPid, oldPid)
  assert.equal(liveB.cliSessionId, 'acp-1')
  assert.ok(engine.commands.has('acp-1'))
  assert.equal(engine.sessionEfforts.get('acp-1'), 'high')

  // 4. Closing stale `a` must NOT send session/close or session/cancel to P2 or wipe P2's cache.
  const closedMcpA = watchClosed(liveA.mcp.server)
  await adapter.closeSession('a')
  await closedMcpA

  const rpcs = readFileSync(recordPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  const closeOnNewPeer = rpcs.filter(entry => entry.method === 'session/close' && entry.pid === newPid)
  assert.equal(closeOnNewPeer.length, 0, 'stale session close must not send session/close to the new peer')
  assert.ok(engine.commands.has('acp-1'), 'stale session close must not delete new peer commands')
  assert.equal(engine.sessionEfforts.get('acp-1'), 'high', 'stale session close must not delete new peer session effort')

  // 5. `b` on P2 continues calling team tools cleanly (not unloaded / not `Not connected`).
  await useTool('b', [...hB1, user('m3', 'call-tool')], 'm4', 'B unaffected')
  assert.equal(engine.child.pid, newPid)
})

for (const closeMode of ['caps-close', 'no-session-close', 'fail-session-close']) {
  test(`P1-2a: empty live after idle + no-new-input stream + closeSession never strands warm peer (${closeMode})`, async (t) => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), `dsb-p1-2a-${closeMode}-`)))
    const recordPath = join(cwd, 'rpc.jsonl')
    const records = {}
    const modeArgs = closeMode === 'no-session-close'
      ? ['--no-session-close']
      : closeMode === 'fail-session-close'
        ? ['--fail-session-close']
        : []
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      acpArgs: ['--keep-loaded-mcp', '--record', recordPath, ...modeArgs],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    const useTool = async (id, messages, replyId, result) => {
      const call = await send(id, messages)
      assert.equal(call.calls[0]?.name, 'message_bot', call.text)
      const reply = toolResult(replyId, call.calls[0].id, result)
      const answer = await send(id, [...messages, reply])
      assert.equal(answer.text, `tool said: ${result}`)
      return [...messages, reply]
    }

    const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'A1')
    await send('b', [user('m1', 'keep warm B')])
    const engine = adapter.live.get('a').engine
    const sharedPid = engine.child.pid
    const mcpA1 = adapter.live.get('a').mcp

    // Idle `a` -> retains `mcpA1`.
    await adapter.closeLive(adapter.live.get('a'), { idle: true })
    assert.equal(mcpA1.server.listening, true)

    // No-new-input stream creates an empty `live` (no mcp, no engineSession).
    const noop = await send('a', hA1)
    assert.equal(noop.finish?.kind, 'stop')
    const emptyLive = adapter.live.get('a')
    assert.ok(emptyLive)
    assert.equal(emptyLive.mcp, undefined)
    assert.equal(emptyLive.engineSession, undefined)

    if (closeMode === 'caps-close') {
      const closedMcp = watchClosed(mcpA1.server)
      await adapter.closeSession('a')
      await closedMcp
      const closes = readFileSync(recordPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.method === 'session/close')
      assert.ok(closes.some(entry => entry.params.sessionId === records.a.cliSessionId))
    } else {
      await adapter.closeSession('a')
      // Peer is still alive and could not confirm unload: retained MCP must stay bound to the peer.
      assert.equal(mcpA1.server.listening, true)
      assert.equal(engine.hasRetainedMcp('a', { cwd, cliSessionId: records.a.cliSessionId }), true)
    }

    // Resuming `a` must succeed with team tools (never `fetch failed`) on the same warm peer.
    await useTool('a', [...hA1, user('m3', 'call-tool')], 'm4', 'A2 after closeSession')
    assert.equal(engine.child.pid, sharedPid)
    if (closeMode !== 'caps-close') {
      assert.equal(adapter.live.get('a').mcp, mcpA1)
    }

    // Closing both sessions closes all listeners (zero FD leak).
    const mcpFinalA = adapter.live.get('a').mcp
    const mcpFinalB = adapter.live.get('b').mcp
    const closedFinalA = watchClosed(mcpFinalA.server)
    const closedFinalB = watchClosed(mcpFinalB.server)
    await adapter.closeLive(adapter.live.get('a'), { idle: true })
    await adapter.closeLive(adapter.live.get('b'), { idle: true })
    await closedFinalA
    await closedFinalB
    assert.equal(engine.retainedMcps.size, 0)
  })
}

for (const closeMode of ['caps-close', 'no-session-close']) {
  test(`P1-2b: cwdPerProcess cwd switch and switch back never leaves a warm worker holding a closed MCP (${closeMode})`, async (t) => {
    const dirA = realpathSync(mkdtempSync(join(tmpdir(), `dsb-p1-2b-a-${closeMode}-`)))
    const dirB = realpathSync(mkdtempSync(join(tmpdir(), `dsb-p1-2b-b-${closeMode}-`)))
    const records = {}
    const cwds = { a1: dirA, a2: dirA }
    const adapter = makeAdapter({
      records,
      cwdFor: async id => cwds[id],
      acpArgs: ['--keep-loaded-mcp', ...(closeMode === 'no-session-close' ? ['--no-session-close'] : [])],
      specPatch: () => ({ cwdPerProcess: true, sessionPerProcess: false }),
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(dirA, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
      rmSync(dirB, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    const useTool = async (id, messages, replyId, result) => {
      const call = await send(id, messages)
      assert.equal(call.calls[0]?.name, 'message_bot', call.text)
      const reply = toolResult(replyId, call.calls[0].id, result)
      const answer = await send(id, [...messages, reply])
      assert.equal(answer.text, `tool said: ${result}`)
      return [...messages, reply]
    }

    const hA1 = await useTool('a1', [user('m1', 'call-tool')], 'm2', 'A1 dirA')
    await send('a2', [user('m1', 'keep dirA warm')])
    const engine = adapter.live.get('a1').engine
    const workerA = engine.workerOf(adapter.live.get('a1').engineSession)
    const pidA = workerA.child.pid
    const mcpInDirA = adapter.live.get('a1').mcp

    // Idle `a1` -> retains `mcpInDirA` on workerA.
    await adapter.closeLive(adapter.live.get('a1'), { idle: true })
    assert.equal(mcpInDirA.server.listening, true)

    // Switch `a1` to dirB and run a turn there.
    cwds.a1 = dirB
    const closedInDirA = closeMode === 'caps-close' ? watchClosed(mcpInDirA.server) : undefined
    const hA2 = await useTool('a1', [...hA1, user('m3', 'call-tool')], 'm4', 'A1 dirB')
    if (closeMode === 'caps-close') {
      await closedInDirA
    } else {
      assert.equal(mcpInDirA.server.listening, true)
    }

    // Idle `a1` in dirB, then switch BACK to dirA while `a2` still keeps workerA warm.
    await adapter.closeLive(adapter.live.get('a1'), { idle: true })
    cwds.a1 = dirA
    await useTool('a1', [...hA2, user('m5', 'call-tool')], 'm6', 'A1 back in dirA')
    assert.equal(engine.workerOf(adapter.live.get('a1').engineSession).child.pid, pidA)
    if (closeMode === 'no-session-close') {
      assert.equal(adapter.live.get('a1').mcp, mcpInDirA)
    }

    // Retiring workerA closes all retained MCPs (zero FD leak).
    const finalMcpA1 = adapter.live.get('a1').mcp
    const finalMcpA2 = adapter.live.get('a2').mcp
    const closedFinalA1 = watchClosed(finalMcpA1.server)
    const closedFinalA2 = watchClosed(finalMcpA2.server)
    await adapter.closeLive(adapter.live.get('a1'), { idle: true })
    await adapter.closeLive(adapter.live.get('a2'), { idle: true })
    await closedFinalA1
    await closedFinalA2
    assert.equal(workerA.retired, true)
  })
}

for (const closeMode of ['caps-close', 'no-session-close']) {
  test(`P1-2c: route switch and switch back never leaves a warm peer holding a closed MCP (${closeMode})`, async (t) => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), `dsb-p1-2c-${closeMode}-`)))
    const records = {}
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      acpArgs: ['--keep-loaded-mcp', ...(closeMode === 'no-session-close' ? ['--no-session-close'] : [])],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages, provider = 'local-acp-fake') => collect(adapter.stream(options(id, messages, { provider })))
    const useTool = async (id, messages, replyId, result, provider = 'local-acp-fake') => {
      const call = await send(id, messages, provider)
      assert.equal(call.calls[0]?.name, 'message_bot', call.text)
      const reply = toolResult(replyId, call.calls[0].id, result)
      const answer = await send(id, [...messages, reply], provider)
      assert.equal(answer.text, `tool said: ${result}`)
      return [...messages, reply]
    }

    const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'A route1')
    await send('b', [user('m1', 'keep route1 warm')])
    const savedRoute1Record = { ...records.a }
    const engine1 = adapter.live.get('a').engine
    const pid1 = engine1.child.pid
    const mcpRoute1 = adapter.live.get('a').mcp

    // Idle `a` on route1, then switch to route2.
    await adapter.closeLive(adapter.live.get('a'), { idle: true })
    assert.equal(mcpRoute1.server.listening, true)
    const closedRoute1 = closeMode === 'caps-close' ? watchClosed(mcpRoute1.server) : undefined
    await send('a', [...hA1, user('m3', 'on route2')], 'local-acp-fake2')
    if (closeMode === 'caps-close') {
      await closedRoute1
    } else {
      assert.equal(mcpRoute1.server.listening, true)
    }

    // Switch back to route1 with route1's saved CLI session record while `b` keeps route1 warm.
    await adapter.closeLive(adapter.live.get('a'), { idle: true })
    records.a = { ...savedRoute1Record }
    await useTool('a', [...hA1, user('m4', 'call-tool')], 'm5', 'A back on route1', 'local-acp-fake')
    assert.equal(engine1.child.pid, pid1)
    if (closeMode === 'no-session-close') {
      assert.equal(adapter.live.get('a').mcp, mcpRoute1)
    }
  })
}

for (const closeMode of ['no-session-close', 'fail-session-close']) {
  test(`P1-3: cold maintain() (note and compact) isolates from warm shared CLI when unload cannot be confirmed (${closeMode})`, async (t) => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), `dsb-p1-3-${closeMode}-`)))
    const recordPath = join(cwd, 'rpc.jsonl')
    const records = {}
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      acpArgs: ['--keep-loaded-mcp', '--record', recordPath, `--${closeMode}`],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    const useTool = async (id, messages, replyId, result) => {
      const call = await send(id, messages)
      assert.equal(call.calls[0]?.name, 'message_bot', call.text)
      const reply = toolResult(replyId, call.calls[0].id, result)
      const answer = await send(id, [...messages, reply])
      assert.equal(answer.text, `tool said: ${result}`)
      return [...messages, reply]
    }

    // `b` keeps the shared CLI process warm.
    await send('b', [user('m1', 'keep warm B')])
    const engine = adapter.live.get('b').engine
    const sharedPid = engine.child.pid

    // Cold session `cold` is NOT loaded in the shared process.
    records.cold = {
      route: 'local-acp-fake',
      cliSessionId: 'acp-cold-isolated',
      cwd,
      model: 'default',
      handedId: 'm0',
    }

    const noteText = await adapter.note('cold', 'cold handoff')
    assert.match(noteText, /ok: cold handoff/)
    const compactRes = await adapter.compact('cold')
    assert.equal(compactRes, 'done')
    assert.equal(records.cold.compactions, 1)
    assert.equal(engine.child.pid, sharedPid)

    // Verify cold maintain NEVER sent session/load for `acp-cold-isolated` to `sharedPid`.
    const rpcsBeforeTurn = readFileSync(recordPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
    const coldLoadsOnShared = rpcsBeforeTurn.filter(e => e.method === 'session/load' && e.params.sessionId === 'acp-cold-isolated' && e.pid === sharedPid)
    assert.equal(coldLoadsOnShared.length, 0, 'cold maintain must not load into the shared warm peer')

    // Subsequent normal turn on `cold` runs on `sharedPid` and attaches MCP cleanly (no `Not connected`).
    await useTool('cold', [user('m0', 'old'), user('m1', 'call-tool')], 'm2', 'cold tool unpoisoned')
    assert.equal(engine.child.pid, sharedPid)
  })
}

test('P1-4: concurrent stream() serializes behind async closeSession() and cold maintain() barriers', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-p1-4-barrier-')))
  const recordPath = join(cwd, 'rpc.jsonl')
  const records = {}
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    acpArgs: ['--keep-loaded-mcp', '--delay-session-close=120', '--record', recordPath],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages) => collect(adapter.stream(options(id, messages)))
  const useTool = async (id, messages, replyId, result) => {
    const call = await send(id, messages)
    assert.equal(call.calls[0]?.name, 'message_bot', call.text)
    const reply = toolResult(replyId, call.calls[0].id, result)
    const answer = await send(id, [...messages, reply])
    assert.equal(answer.text, `tool said: ${result}`)
    return [...messages, reply]
  }

  const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'A before race')
  await send('b', [user('m1', 'keep warm B')])
  const engine = adapter.live.get('a').engine
  const sharedPid = engine.child.pid
  const oldMcpA = adapter.live.get('a').mcp
  const closedOldMcpA = watchClosed(oldMcpA.server)

  // Fire closeSession() (delayed 120ms in fake-acp) and immediately fire stream() on the same tick.
  const closePromise = adapter.closeSession('a')
  const streamPromise = useTool('a', [...hA1, user('m3', 'call-tool')], 'm4', 'A after barrier')

  await Promise.all([closePromise, streamPromise])
  await closedOldMcpA
  assert.equal(engine.child.pid, sharedPid)
  assert.notEqual(adapter.live.get('a').mcp, oldMcpA)

  // Verify ordering: session/close for `a` occurred before the new session/load and session/prompt.
  const rpcs = readFileSync(recordPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
  const closeIdx = rpcs.findIndex(e => e.method === 'session/close' && e.params.sessionId === records.a.cliSessionId)
  const loadIdx = rpcs.findIndex((e, idx) => idx > closeIdx && e.method === 'session/load' && e.params.sessionId === records.a.cliSessionId)
  assert.ok(closeIdx !== -1 && loadIdx > closeIdx, 'concurrent stream must wait for session/close before session/load')

  // Also verify concurrent stream() serializes behind cold maintain().
  records.cold = { route: 'local-acp-fake', cliSessionId: 'acp-cold-race', cwd, model: 'default', handedId: 'm0' }
  const maintPromise = adapter.note('cold', 'handoff during race')
  const coldTurnPromise = useTool('cold', [user('m0', 'old'), user('m1', 'call-tool')], 'm2', 'cold after maint')
  const [maintText] = await Promise.all([maintPromise, coldTurnPromise])
  assert.match(maintText, /ok: handoff during race/)
  assert.equal(engine.child.pid, sharedPid)
})

test('P2-1: explicit closeSession() retires the idle cwdPerProcess worker and kills its child process', async (t) => {
  const dirA = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-p2-1-a-')))
  const dirB = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-p2-1-b-')))
  const records = {}
  const cwds = { a1: dirA, b1: dirB }
  const adapter = makeAdapter({
    records,
    cwdFor: async id => cwds[id],
    acpArgs: ['--keep-loaded-mcp'],
    specPatch: () => ({ cwdPerProcess: true, sessionPerProcess: false }),
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(dirA, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    rmSync(dirB, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages) => collect(adapter.stream(options(id, messages)))
  await send('a1', [user('m1', 'hello A1')])
  await send('b1', [user('m1', 'hello B1')])

  const engine = adapter.live.get('a1').engine
  const workerA = engine.workerOf(adapter.live.get('a1').engineSession)
  const workerB = engine.workerOf(adapter.live.get('b1').engineSession)
  assert.notEqual(workerA, workerB)
  const mcpA1 = adapter.live.get('a1').mcp
  const childA = workerA.child
  const childAExited = once(childA, 'close', { signal: AbortSignal.timeout(5_000) })
  const closedMcpA1 = watchClosed(mcpA1.server)

  await adapter.closeSession('a1')
  await closedMcpA1
  await childAExited

  assert.equal(workerA.retired, true)
  assert.equal(workerA.keepWarm, false)
  assert.equal(workerA.child, undefined)
  assert.equal(workerB.retired, false)
  assert.equal(workerB.child.exitCode, null)
})

test('P2-2: does not retain MCP when transport fell back to none (--reject-mcp) and rejects undefined cliSessionId claims', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-p2-2-reject-')))
  const records = {}
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    acpArgs: ['--reject-mcp'],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages) => collect(adapter.stream(options(id, messages)))
  await send('a', [user('m1', 'hello A')])
  await send('b', [user('m1', 'hello B')])

  const liveA = adapter.live.get('a')
  assert.equal(liveA.engineSession.mcpAttached, false)
  const closedMcpA = watchClosed(liveA.mcp.server)
  await adapter.closeLive(liveA, { idle: true })
  await closedMcpA
  assert.equal(liveA.engine.retainedMcps.size, 0)

  // Also verify claimRetainedMcp rejects undefined/empty cliSessionId and never hands out a retained MCP.
  const adapter2 = makeAdapter({ records: {}, cwdFor: async () => cwd, acpArgs: ['--keep-loaded-mcp'] })
  t.after(async () => { await adapter2.dispose() })
  await collect(adapter2.stream(options('x', [user('m1', 'hello X')])))
  await collect(adapter2.stream(options('y', [user('m1', 'hello Y')])))
  const liveX = adapter2.live.get('x')
  const engine2 = liveX.engine
  const mcpX = liveX.mcp
  await adapter2.closeLive(liveX, { idle: true })
  assert.equal(engine2.retainedMcps.size, 1)

  const closedX = watchClosed(mcpX.server)
  const claimed = await engine2.claimRetainedMcp('x', { cwd, cliSessionId: undefined })
  assert.equal(claimed, undefined, 'claimRetainedMcp must not treat undefined cliSessionId as compatible')
  await closedX
  assert.equal(engine2.retainedMcps.size, 0)
})

test('P2-3: interleaved LoopbackMcp.listen() and closeLive() never leaks a listening server', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-p2-3-listen-race-')))
  const records = {}
  const adapter = makeAdapter({ records, cwdFor: async () => cwd })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const live = await adapter.liveFor(options('a', [user('m1', 'hi')]))
  const origListen = LoopbackMcp.prototype.listen
  let capturedMcp
  let releaseListen
  const listenEntered = new Promise((resolve) => {
    LoopbackMcp.prototype.listen = async function patchedListen() {
      capturedMcp = this
      resolve()
      await new Promise(r => { releaseListen = r })
      return await origListen.call(this)
    }
  })
  t.after(() => { LoopbackMcp.prototype.listen = origListen })

  const ensurePromise = adapter.ensureMcp(live, () => [{ name: 'message_bot', description: 'Send' }], cwd)
  await listenEntered
  assert.ok(capturedMcp, 'expected LoopbackMcp instance to be constructed')
  assert.equal(live.pendingMcp, capturedMcp)

  // Close live while listen() is still pending.
  await adapter.closeLive(live)
  assert.equal(live.dead, true)
  assert.equal(capturedMcp.closed, true)

  // Now let listen() resume -> ensureMcp must reject and the server must NOT be left listening.
  releaseListen()
  await assert.rejects(ensurePromise, err => err?.code === 'LOCAL_AGENT_EXIT')
  assert.equal(capturedMcp.server.listening, false)
  assert.equal(live.mcp, undefined)
})

test('P2-4: LoopbackMcp POST headers arriving before rebind() and body finishing after rebind() never dispatch to new live', async (t) => {
  let reboundCalls = 0
  let reboundListed = 0
  const mcp = new LoopbackMcp(
    () => [{ name: 'message_bot', description: 'Send' }],
    async () => ({ isError: false, text: 'old' }),
  )
  t.after(() => mcp.close())
  await mcp.listen()
  mcp.detach()

  const sendSplitPost = (payloadObj, onHeadersSent) => new Promise((resolve, reject) => {
    const body = JSON.stringify(payloadObj)
    const half = Math.floor(body.length / 2)
    const url = new URL(mcp.url)
    const req = httpRequest({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${mcp.token}`,
        'content-length': Buffer.byteLength(body),
      },
    }, (res) => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { data += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body: data }))
    })
    req.on('error', reject)
    req.write(body.slice(0, half))
    setTimeout(() => {
      onHeadersSent()
      req.end(body.slice(half))
    }, 30)
  })

  // 1. tools/call crossing detach -> rebind.
  const callRes = await sendSplitPost(
    { jsonrpc: '2.0', id: 101, method: 'tools/call', params: { name: 'message_bot', arguments: { to: 'Kai' } } },
    () => {
      mcp.rebind(
        () => [{ name: 'message_bot', description: 'Send' }],
        async () => { reboundCalls += 1; return { isError: false, text: 'should not run' } },
        { onToolsListed: () => { reboundListed += 1 } },
      )
    },
  )
  assert.equal(callRes.status, 200)
  const parsedCall = JSON.parse(callRes.body)
  assert.equal(parsedCall.id, 101)
  assert.equal(parsedCall.error?.code, -32000)
  assert.equal(reboundCalls, 0, 'in-flight detached POST must not invoke rebound onCall')

  // 2. tools/list crossing bound -> detach -> rebind.
  mcp.detach()
  const listRes = await sendSplitPost(
    { jsonrpc: '2.0', id: 102, method: 'tools/list', params: {} },
    () => {
      mcp.rebind(
        () => [{ name: 'message_bot', description: 'Send' }],
        async () => { reboundCalls += 1; return { isError: false, text: 'ok' } },
        { onToolsListed: () => { reboundListed += 1 } },
      )
    },
  )
  assert.equal(listRes.status, 200)
  const parsedList = JSON.parse(listRes.body)
  assert.equal(parsedList.id, 102)
  assert.equal(parsedList.error?.code, -32000)
  assert.equal(reboundListed, 0, 'in-flight detached tools/list must not invoke rebound onToolsListed')
})

test('P2-5: LoopbackMcp tracks lastServedToolSig across detached tools/list so rebind detects A -> B (detached) -> A drift', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-p2-5-sig-')))
  const records = {}
  const toolsA = [{ name: 'message_bot', description: 'Message another Bot', parameters: { type: 'object', properties: {} } }]
  const toolsB = [
    ...toolsA,
    { name: 'delegate_work', description: 'Delegate work', parameters: { type: 'object', properties: {} } },
  ]
  let currentTools = toolsA
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    acpArgs: ['--keep-loaded-mcp'],
    toolsFor: () => currentTools,
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages) => collect(adapter.stream(options(id, messages)))
  const hA1 = [user('m1', 'hello A')]
  await send('a', hA1)
  await send('b', [user('m1', 'keep warm B')])

  const liveA = adapter.live.get('a')
  const mcpA = liveA.mcp
  const sse = await openSseStream(mcpA)
  t.after(() => sse.close())

  // Client fetches tools/list while live -> receives A (`liveA.servedToolSig` = sig(A)).
  const listA = await (await mcpPost(mcpA, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })).json()
  assert.deepEqual(listA.result.tools.map(entry => entry.name), ['message_bot'])

  // Before idle-detach, `currentTools` changes to B without another tools/list, so detach() snapshots B
  // while `liveA.servedToolSig` is still A.
  currentTools = toolsB
  await adapter.closeLive(liveA, { idle: true })
  assert.equal(mcpA.server.listening, true)

  // While detached, client calls tools/list and receives snapshot B!
  const listB = await (await mcpPost(mcpA, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })).json()
  assert.deepEqual(listB.result.tools.map(entry => entry.name), ['message_bot', 'delegate_work'])

  // Tools revert back to A before `a` resumes. Comparing against old `liveA.servedToolSig` (A)
  // would miss the drift; comparing against `mcpA.lastServedToolSig` (B) must emit list_changed!
  currentTools = toolsA
  const notified = sse.nextEvent()
  await send('a', [...hA1, user('m2', 'resume A')])
  const notice = await notified
  assert.equal(notice?.method, 'notifications/tools/list_changed')
})

// ---------------------------------------------------------------------------
// Regression tests for Cursor GPT-6.2 Sol Review R2 (P1-1..P1-5 and P2-1)
// ---------------------------------------------------------------------------

test('R2 P1-1: concurrent maintain() calls on the same session serialize FIFO without deadlocking', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r2-p1-1-')))
  const records = {}
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    acpArgs: ['--keep-loaded-mcp'],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages) => collect(adapter.stream(options(id, messages)))
  const hA1 = [user('m1', 'hello A')]
  await send('a', hA1)
  await send('b', [user('m1', 'keep warm B')])

  const liveA = adapter.live.get('a')
  const mcpA = liveA.mcp
  await adapter.closeLive(liveA, { idle: true })
  assert.equal(adapter.live.has('a'), false)
  assert.equal(liveA.engine.retainedMcps.size, 1)

  // Two concurrent note() calls on the same idle session with a retained MCP
  // previously deadlocked: B waited on A while A's liveFor() waited on B.
  const [note1, note2] = await Promise.all([
    adapter.note('a', 'first note', AbortSignal.timeout(10_000)),
    adapter.note('a', 'second note', AbortSignal.timeout(10_000)),
  ])
  assert.equal(note1, 'ok: first note')
  assert.equal(note2, 'ok: second note')

  // Also verify 3 concurrent maintain() calls when the middle one aborts:
  // #3 must still wait for #1 and succeed cleanly.
  const abortMid = new AbortController()
  const p1 = adapter.note('a', 'note A', AbortSignal.timeout(10_000))
  const p2 = adapter.note('a', 'note B', abortMid.signal)
  const p3 = adapter.note('a', 'note C', AbortSignal.timeout(10_000))
  abortMid.abort(new Error('cancel middle'))
  const [r1, r2, r3] = await Promise.allSettled([p1, p2, p3])
  assert.equal(r1.status, 'fulfilled')
  assert.equal(r2.status, 'rejected')
  assert.equal(r3.status, 'fulfilled')

  // Retained MCP is still alive and usable on the next turn.
  assert.equal(mcpA.server.listening, true)
  const hA2 = [...hA1, user('m2', 'call-tool after concurrent notes')]
  const step1 = await send('a', hA2)
  assert.equal(step1.finish?.kind, 'tool-calls')
  const step2 = await send('a', [...hA2, toolResult('t1', step1.calls[0].id, 'delivered')])
  assert.equal(step2.finish?.kind, 'stop')
  assert.equal(step2.text, 'tool said: delivered')
})

for (const closeMode of ['no-session-close', 'fail-session-close']) {
  test(`R2 P1-2a: closeSession() mid-session/load re-retains claimed MCP when unload is unavailable (${closeMode})`, async (t) => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r2-p1-2a-')))
    const recordFile = join(cwd, 'rpc.jsonl')
    const records = {}
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      acpArgs: ['--keep-loaded-mcp', `--${closeMode}`, '--delay-load=200', '--record', recordFile],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    const hA1 = [user('m1', 'hello A')]
    await send('a', hA1)
    await send('b', [user('m1', 'keep warm B')])

    const liveA = adapter.live.get('a')
    const engine = liveA.engine
    const mcpA = liveA.mcp
    await adapter.closeLive(liveA, { idle: true })
    assert.equal(engine.retainedMcps.size, 1)

    // Start a resume stream; claimRetainedMcp succeeds synchronously/immediately
    // and then session/load is delayed by 200ms while live.engineSession is still undefined.
    const interrupted = send('a', [...hA1, user('m2', 'mid-load interrupted')])
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      let seenLoad = false
      try {
        const lines = readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
        seenLoad = lines.some(entry => entry.method === 'session/load' && entry.params?.sessionId === records.a.cliSessionId)
      } catch {}
      if (seenLoad) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }

    // Call closeSession() while session/load is still in flight!
    await adapter.closeSession('a')
    await assert.rejects(interrupted, /session closed|stopped|moved on/i)

    // Because unload is unsupported/failed on the warm peer, mcpA MUST be re-retained (not closed!).
    assert.equal(mcpA.server.listening, true, 'claimed MCP must stay listening when closeSession arrives mid-session/load without confirmed unload')
    assert.equal(engine.retainedMcps.has('a'), true)

    // Next turn reclaims mcpA and executes call-tool cleanly (no fetch failed).
    const hA2 = [...hA1, user('m3', 'call-tool after mid-load close')]
    const step1 = await send('a', hA2)
    assert.equal(step1.finish?.kind, 'tool-calls')
    const step2 = await send('a', [...hA2, toolResult('t1', step1.calls[0].id, 'survived-mid-load')])
    assert.equal(step2.finish?.kind, 'stop')
    assert.equal(step2.text, 'tool said: survived-mid-load')
  })

  test(`R2 P1-2b: claimRetainedMcp cliSessionId mismatch leaves retained MCP intact when unload fails (${closeMode})`, async (t) => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r2-p1-2b-')))
    const records = {}
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      acpArgs: ['--keep-loaded-mcp', `--${closeMode}`],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    const hA1 = [user('m1', 'hello A')]
    await send('a', hA1)
    await send('b', [user('m1', 'keep warm B')])

    const liveA = adapter.live.get('a')
    const engine = liveA.engine
    const mcpA = liveA.mcp
    await adapter.closeLive(liveA, { idle: true })
    assert.equal(engine.retainedMcps.size, 1)

    // Mismatched or undefined cliSessionId must reject the claim WITHOUT closing the live listener.
    assert.equal(await engine.claimRetainedMcp('a', { cwd, cliSessionId: 'wrong-id' }), undefined)
    assert.equal(await engine.claimRetainedMcp('a', { cwd, cliSessionId: undefined }), undefined)
    assert.equal(mcpA.server.listening, true, 'retained MCP must not be closed on cliSessionId mismatch when unload fails')
    assert.equal(engine.retainedMcps.size, 1)

    // Resuming with the real cliSessionId still claims mcpA and runs tools cleanly.
    const hA2 = [...hA1, user('m2', 'call-tool after mismatch')]
    const step1 = await send('a', hA2)
    assert.equal(step1.finish?.kind, 'tool-calls')
    const step2 = await send('a', [...hA2, toolResult('t1', step1.calls[0].id, 'still-alive')])
    assert.equal(step2.finish?.kind, 'stop')
    assert.equal(step2.text, 'tool said: still-alive')
  })
}

test('R2 P1-3: post-crash compact() preserves saved cliSessionId, only resumes, and never clears cliSessionId on failure', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r2-p1-3-')))
  const stateFile = join(cwd, 'acp-state.json')
  const recordFile = join(cwd, 'rpc.jsonl')
  const records = {}
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    acpArgs: ['--keep-loaded-mcp', `--state-file=${stateFile}`, '--record', recordFile],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages) => collect(adapter.stream(options(id, messages)))
  await send('a', [user('m1', 'hello A')])

  const liveA = adapter.live.get('a')
  const savedCliId = records.a.cliSessionId
  assert.ok(savedCliId, 'expected non-empty saved cliSessionId')
  assert.equal(liveA.record, undefined, 'fresh live started with undefined record snapshot')
  assert.equal(liveA.cliSessionId, savedCliId)

  // Crash the shared CLI process while liveA is still in adapter.live.
  const child = liveA.engine.child
  const exited = once(child, 'close', { signal: AbortSignal.timeout(5_000) })
  child.kill('SIGKILL')
  await exited
  const waitDead = Date.now() + 2_000
  while (!liveA.engineSession?.dead && Date.now() < waitDead) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(liveA.engineSession.dead, true)

  const rpcBefore = readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).length

  // Post-crash compact() must resume savedCliId via session/load (never session/new)
  // and must preserve records.a.cliSessionId after saving compaction state.
  const compactResult = await adapter.compact('a', AbortSignal.timeout(10_000))
  assert.equal(compactResult, 'done')
  assert.equal(records.a.cliSessionId, savedCliId, 'post-crash compact() must not overwrite saved cliSessionId with undefined')
  assert.equal(records.a.compactions, 1)

  const rpcAfter = readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).slice(rpcBefore).map(line => JSON.parse(line))
  assert.equal(rpcAfter.some(entry => entry.method === 'session/new'), false, 'maintenance must never fall back to session/new')
  assert.equal(rpcAfter.some(entry => entry.method === 'session/load' && entry.params?.sessionId === savedCliId), true)

  // Also verify failed resume during maintenance never overwrites or clears persisted cliSessionId.
  const recordsFail = { a: { route: 'local-acp-fake', cliSessionId: 'acp-preserved', cwd, model: 'default' } }
  const adapterFail = makeAdapter({
    records: recordsFail,
    cwdFor: async () => cwd,
    acpArgs: ['--fail-load'],
  })
  t.after(async () => { await adapterFail.dispose() })
  await assert.rejects(
    adapterFail.compact('a', AbortSignal.timeout(10_000)),
    { code: 'LOCAL_AGENT_SESSION_LOST' },
  )
  assert.equal(recordsFail.a.cliSessionId, 'acp-preserved', 'resume failure during maintain() must never clear persisted cliSessionId')
})

test('R2 P1-4: shared maintain() falls back to isolated worker if verified peer dies before openFor()', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r2-p1-4-')))
  const stateFile = join(cwd, 'acp-state.json')
  const records = {}
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    acpArgs: ['--keep-loaded-mcp', '--no-session-close', '--state-file', stateFile],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages) => collect(adapter.stream(options(id, messages)))
  const hA1 = [user('m1', 'hello A')]
  await send('a', hA1)
  await send('b', [user('m1', 'keep warm B')])

  const liveA = adapter.live.get('a')
  const sharedEngine = liveA.engine
  await adapter.closeLive(liveA, { idle: true })
  assert.ok(sharedEngine.retainedMcpPeer('a', { cwd, cliSessionId: records.a.cliSessionId }), 'expected verified peer before race')

  // Simulate the shared peer dying right between retainedMcpPeer() and openFor().
  const origOpenFor = adapter.openFor.bind(adapter)
  let killedPeer = false
  adapter.openFor = async (live, sessionId, opts) => {
    if (!killedPeer && opts?.expectedPeer !== undefined) {
      killedPeer = true
      const child = sharedEngine.child
      const exited = once(child, 'close', { signal: AbortSignal.timeout(5_000) })
      child.kill('SIGKILL')
      await exited
      const waitPeerDead = Date.now() + 2_000
      while (sharedEngine.peer !== undefined && Date.now() < waitPeerDead) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
    }
    return origOpenFor(live, sessionId, opts)
  }

  const noteText = await adapter.note('a', 'summarize after peer died', AbortSignal.timeout(10_000))
  assert.equal(noteText, 'ok: summarize after peer died')
  assert.equal(killedPeer, true)
  // The shared engine MUST NOT have spawned a replacement shared peer loaded with mcp: undefined!
  assert.equal(sharedEngine.peer, undefined, 'maintain() must not spawn a replacement shared peer with mcp: undefined')

  // Subsequent stream() spawns a fresh shared peer with a live MCP and call-tool succeeds (no Not connected).
  const hA2 = [...hA1, user('m2', 'call-tool after peer-death maintain')]
  const step1 = await send('a', hA2)
  assert.equal(step1.finish?.kind, 'tool-calls')
  const step2 = await send('a', [...hA2, toolResult('t1', step1.calls[0].id, 'clean-shared-peer')])
  assert.equal(step2.finish?.kind, 'stop')
  assert.equal(step2.text, 'tool said: clean-shared-peer')
})

test('R2 P1-5: concurrent cold stream() with input + empty stream() across multi-route engines do not clobber each other', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r2-p1-5-')))
  const records = {}
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    acpArgs: ['--keep-loaded-mcp'],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  // Warm a second route engine so liveFor() awaits otherEngines.closeRetainedSession().
  await collect(adapter.stream(options('other-route', [user('o1', 'warm route 2')], { provider: 'local-acp-fake2' })))

  // Establish session 'a' on route 1, then close idle so 'a' is cold.
  const hA1 = [user('m1', 'hello A')]
  await collect(adapter.stream(options('a', hA1)))
  await collect(adapter.stream(options('b', [user('m1', 'keep warm B')])))
  await adapter.closeLive(adapter.live.get('a'), { idle: true })
  assert.equal(adapter.live.has('a'), false)

  // Launch concurrent cold stream with new input + empty stream (no new input) on 'a'.
  const hA2 = [...hA1, user('m2', 'call-tool concurrent cold')]
  const [withInput, emptyDelta] = await Promise.all([
    collect(adapter.stream(options('a', hA2))),
    collect(adapter.stream(options('a', hA1))),
  ])

  assert.equal(emptyDelta.finish?.kind, 'stop')
  assert.equal(withInput.finish?.kind, 'tool-calls')
  const step2 = await collect(adapter.stream(options('a', [...hA2, toolResult('t1', withInput.calls[0].id, 'no-clobber')])))
  assert.equal(step2.finish?.kind, 'stop')
  assert.equal(step2.text, 'tool said: no-clobber')
})

test('R2 P2-1: spawnIsolatedWorker uses isolated sessionEfforts and commands caches without mutating shared peer', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r2-p2-1-')))
  const stateFile = join(cwd, 'acp-state.json')
  const records = {}
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    acpArgs: ['--keep-loaded-mcp', '--no-session-close', '--state-file', stateFile],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  await collect(adapter.stream(options('a', [user('m1', 'hello A')])))
  const sharedEngine = adapter.live.get('a').engine

  // Seed shared peer's sessionEfforts and commands for a saved session id, then run
  // cold isolated maintenance for that same cliSessionId.
  const sharedCliId = 'acp-shared-effort'
  sharedEngine.sessionEfforts.set(sharedCliId, 'high')
  sharedEngine.commands.set(sharedCliId, ['compact', 'shared-only-cmd'])
  records.cold = { route: 'local-acp-fake', cliSessionId: sharedCliId, cwd, model: 'default' }

  const noteText = await adapter.note('cold', 'isolated maintenance check', AbortSignal.timeout(10_000))
  assert.equal(noteText, 'ok: isolated maintenance check')
  assert.equal(sharedEngine.sessionEfforts.get(sharedCliId), 'high', 'isolated worker must not delete or overwrite shared sessionEfforts')
  assert.deepEqual(sharedEngine.commands.get(sharedCliId), ['compact', 'shared-only-cmd'], 'isolated worker must not mutate shared commands cache')
})

// ---------------------------------------------------------------------------
// Regression tests for Cursor GPT-6.2 Sol Review R3 (P1-1..P1-4 and P2-1)
// ---------------------------------------------------------------------------

test('R3 P1-1: same-tick stream() + note() and mid-setup note() never race on event-consumer ownership', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r3-p1-1-')))
  const records = {}
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    acpArgs: ['--keep-loaded-mcp'],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages) => collect(adapter.stream(options(id, messages)))
  const hA1 = [user('m1', 'hello A')]
  await send('a', hA1)
  assert.equal(adapter.live.get('a')?.state, 'idle')

  // 1. Issue stream() and note() in the exact same tick on a warm idle live.
  const hA2 = [...hA1, user('m2', 'user chat reply')]
  const chatPromise = send('a', hA2)
  const notePromise = adapter.note('a', 'background handoff', AbortSignal.timeout(10_000))
  const [chatRes, noteRes] = await Promise.all([chatPromise, notePromise])
  assert.equal(noteRes, 'ok: background handoff', 'note() must not lose its events to stream()')
  assert.equal(chatRes.text, 'ok: user chat reply', 'stream() must not receive background handoff output')
  assert.equal(adapter.live.get('a')?.activeStreams, 0)

  // 2. When stream() already owns live (activeStreams > 0) and is still awaiting setup
  //    (live.state === 'idle'), a concurrent note() must return LOCAL_AGENT_BUSY rather
  //    than hijacking events from live.
  let releaseEnsure
  let ensureEntered
  const ensureStarted = new Promise((resolve) => { ensureEntered = resolve })
  const origEnsureMcp = adapter.ensureMcp.bind(adapter)
  let intercepted = false
  adapter.ensureMcp = async (live, tools, targetCwd) => {
    if (!intercepted && live.sessionId === 'a') {
      intercepted = true
      ensureEntered()
      await new Promise((resolve) => { releaseEnsure = resolve })
    }
    return origEnsureMcp(live, tools, targetCwd)
  }

  const hA3 = [...hA2, user('m3', 'after paused setup')]
  const pausedChat = send('a', hA3)
  await ensureStarted
  assert.equal(adapter.live.get('a')?.state, 'idle')
  assert.equal(adapter.live.get('a')?.activeStreams, 1)

  await assert.rejects(
    adapter.note('a', 'mid-setup handoff', AbortSignal.timeout(10_000)),
    { code: 'LOCAL_AGENT_BUSY' },
  )
  releaseEnsure()
  const pausedRes = await pausedChat
  assert.equal(pausedRes.text, 'ok: after paused setup')
  assert.equal(adapter.live.get('a')?.activeStreams, 0)
})

test('R3 P1-2: closeSession() mid-session/load awaits open teardown and never closes a newly reopened session', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r3-p1-2-')))
  const recordFile = join(cwd, 'rpc.jsonl')
  const records = {}
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    acpArgs: ['--keep-loaded-mcp', '--delay-load=200', '--record', recordFile],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages) => collect(adapter.stream(options(id, messages)))
  const readRpcs = () => {
    try {
      return readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    } catch {
      return []
    }
  }

  const hA1 = [user('m1', 'hello A')]
  await send('a', hA1)
  await send('b', [user('m1', 'keep warm B')])

  const liveA = adapter.live.get('a')
  const engine = liveA.engine
  const cliIdA = records.a.cliSessionId
  await adapter.closeLive(liveA, { idle: true })
  assert.equal(engine.retainedMcps.has('a'), true)

  const rpcStart = readRpcs().length
  const firstResume = send('a', [...hA1, user('m2', 'aborted resume')])

  // Wait until session/load #1 reaches the CLI before calling closeSession('a').
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const recent = readRpcs().slice(rpcStart)
    if (recent.some(entry => entry.method === 'session/load' && entry.params?.sessionId === cliIdA)) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }

  await adapter.closeSession('a')
  await assert.rejects(firstResume, /session closed|stopped|moved on/i)

  // Immediately reopen 'a' and execute a team tool call on the same shared peer.
  const hA2 = [...hA1, user('m3', 'call-tool after close')]
  const step1 = await send('a', hA2)
  assert.equal(step1.finish?.kind, 'tool-calls', `expected tool-calls, got text=${step1.text}`)
  const step2 = await send('a', [...hA2, toolResult('t1', step1.calls[0].id, 'reopened-clean')])
  assert.equal(step2.finish?.kind, 'stop')
  assert.equal(step2.text, 'tool said: reopened-clean')

  // Verify RPC order for cliIdA: load #1 -> close #1 -> load #2 -> prompt (no stale close after load #2).
  const lifecycle = readRpcs()
    .slice(rpcStart)
    .filter(entry => entry.params?.sessionId === cliIdA && (entry.method === 'session/load' || entry.method === 'session/close'))
    .map(entry => entry.method)
  assert.deepEqual(lifecycle, ['session/load', 'session/close', 'session/load'])

  // Defense-in-depth: a stale-generation session object must never send session/close for an active generation.
  const liveAfter = adapter.live.get('a')
  const staleSession = { ...liveAfter.engineSession, _generation: (liveAfter.engineSession._generation ?? 1) - 1 }
  const closesBefore = readRpcs().filter(entry => entry.method === 'session/close' && entry.params?.sessionId === cliIdA).length
  await engine.closeSession(staleSession)
  const closesAfter = readRpcs().filter(entry => entry.method === 'session/close' && entry.params?.sessionId === cliIdA).length
  assert.equal(closesAfter, closesBefore, 'stale generation must never send session/close')
})

for (const closeMode of ['no-session-close', 'fail-session-close']) {
  test(`R3 P1-3: closeSession() mid-load on fresh attach (first resume of saved session) retains MCP when unload fails (${closeMode})`, async (t) => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r3-p1-3-')))
    const stateFile = join(cwd, 'acp-state.json')
    const recordFile = join(cwd, 'rpc.jsonl')
    const records = {}
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      acpArgs: ['--keep-loaded-mcp', `--${closeMode}`, '--delay-load=200', `--state-file=${stateFile}`, '--record', recordFile],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    const readRpcs = () => {
      try {
        return readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      } catch {
        return []
      }
    }

    // Create and persist session 'a', then shut down its process so 'a' has NO retained MCP.
    const hA1 = [user('m1', 'initial saved A')]
    await send('a', hA1)
    const savedCliId = records.a.cliSessionId
    await adapter.closeLive(adapter.live.get('a'), { idle: true })
    assert.equal(adapter.live.size, 0)

    // Warm a fresh shared CLI process via session 'b'; retainedMcps is empty for 'a'.
    await send('b', [user('m1', 'keep warm B')])
    const engine = adapter.live.get('b').engine
    assert.equal(engine.retainedMcps.has('a'), false, 'first resume must start as a fresh attach with no retained MCP')

    const rpcStart = readRpcs().length
    const firstResume = send('a', [...hA1, user('m2', 'fresh attach interrupted')])

    // Wait until session/load for savedCliId reaches the warm shared CLI.
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const recent = readRpcs().slice(rpcStart)
      if (recent.some(entry => entry.method === 'session/load' && entry.params?.sessionId === savedCliId)) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const freshMcp = adapter.live.get('a')?.mcp
    assert.ok(freshMcp, 'expected fresh LoopbackMcp to be created before session/load')
    assert.equal(adapter.live.get('a')?.claimedMcpMeta, undefined, 'fresh attach must not have claimedMcpMeta')

    // Close session 'a' mid-load while unload is unsupported/failing.
    await adapter.closeSession('a')
    await assert.rejects(firstResume, /session closed|stopped|moved on/i)

    assert.equal(freshMcp.server.listening, true, 'fresh MCP listener must be retained when unload fails mid-load')
    assert.equal(engine.retainedMcps.has('a'), true)

    // Next turn reclaims freshMcp and runs call-tool cleanly (no fetch failed).
    const hA2 = [...hA1, user('m3', 'call-tool after fresh mid-load close')]
    const step1 = await send('a', hA2)
    assert.equal(step1.finish?.kind, 'tool-calls', `expected tool-calls, got text=${step1.text}`)
    assert.equal(adapter.live.get('a')?.mcp, freshMcp)
    const step2 = await send('a', [...hA2, toolResult('t1', step1.calls[0].id, 'fresh-attach-survived')])
    assert.equal(step2.finish?.kind, 'stop')
    assert.equal(step2.text, 'tool said: fresh-attach-survived')
  })
}

test('R3 P1-4: shared maintain() falls back to isolated worker if retained MCP entry is unloaded between check and load on same peer', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r3-p1-4-')))
  const stateFile = join(cwd, 'acp-state.json')
  const recordFile = join(cwd, 'rpc.jsonl')
  const records = {}
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    acpArgs: ['--keep-loaded-mcp', `--state-file=${stateFile}`, '--record', recordFile],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages) => collect(adapter.stream(options(id, messages)))
  const readRpcs = () => {
    try {
      return readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    } catch {
      return []
    }
  }

  const hA1 = [user('m1', 'hello A')]
  await send('a', hA1)
  await send('b', [user('m1', 'keep warm B')])

  const liveA = adapter.live.get('a')
  const sharedEngine = liveA.engine
  const sharedPeer = sharedEngine.peer
  const sharedPid = sharedEngine.child.pid
  const savedCliId = records.a.cliSessionId
  await adapter.closeLive(liveA, { idle: true })
  assert.ok(sharedEngine.retainedMcpEntry('a', { cwd, cliSessionId: savedCliId }), 'expected pinned retained entry before race')

  const rpcStart = readRpcs().length
  const origOpenFor = adapter.openFor.bind(adapter)
  let unloadedMidway = false
  adapter.openFor = async (live, sessionId, opts) => {
    if (!unloadedMidway && opts?.expectedRetainedEntry !== undefined) {
      unloadedMidway = true
      // Unload the retained entry while keeping the exact same shared peer alive!
      await sharedEngine.closeRetainedSession(sessionId)
      assert.equal(sharedEngine.peer, sharedPeer, 'shared peer must remain identical after unloading retained entry')
      assert.equal(sharedEngine.retainedMcps.has(sessionId), false)
    }
    return origOpenFor(live, sessionId, opts)
  }

  const noteText = await adapter.note('a', 'summarize after retained unload', AbortSignal.timeout(10_000))
  assert.equal(noteText, 'ok: summarize after retained unload')
  assert.equal(unloadedMidway, true)

  // Verify no empty-MCP session/load was ever sent to the shared peer PID.
  const sharedEmptyLoads = readRpcs()
    .slice(rpcStart)
    .filter(entry => entry.pid === sharedPid
      && entry.method === 'session/load'
      && entry.params?.sessionId === savedCliId
      && (entry.params?.mcpServers?.length ?? 0) === 0)
  assert.equal(sharedEmptyLoads.length, 0, 'maintain() must not send empty-MCP session/load to shared peer after retained entry was unloaded')

  // Next turn on the same shared peer binds a fresh MCP and executes call-tool cleanly (no Not connected).
  const hA2 = [...hA1, user('m2', 'call-tool after pinned fallback')]
  const step1 = await send('a', hA2)
  assert.equal(step1.finish?.kind, 'tool-calls', `expected tool-calls, got text=${step1.text}`)
  assert.equal(adapter.live.get('a')?.engine.child.pid, sharedPid)
  const step2 = await send('a', [...hA2, toolResult('t1', step1.calls[0].id, 'not-poisoned')])
  assert.equal(step2.finish?.kind, 'stop')
  assert.equal(step2.text, 'tool said: not-poisoned')
})

test('R3 P2-1: spawnIsolatedWorker clones catalog so isolated available_commands_update never mutates shared catalog.commands', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r3-p2-1-')))
  const stateFile = join(cwd, 'acp-state.json')
  const records = {}
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    acpArgs: ['--keep-loaded-mcp', '--no-session-close', `--state-file=${stateFile}`, '--load-commands=isolated-only-cmd'],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  await collect(adapter.stream(options('a', [user('m1', 'hello A')])))
  const sharedEngine = adapter.live.get('a').engine
  assert.deepEqual(sharedEngine.catalog.commands, ['status', 'compact'])

  // Direct clone check: isolated worker inherits a snapshot without sharing the catalog object.
  const directWorker = sharedEngine.spawnIsolatedWorker(cwd)
  t.after(() => directWorker.close())
  assert.notEqual(directWorker.catalog, sharedEngine.catalog)
  assert.deepEqual(directWorker.catalog.commands, ['status', 'compact'])
  directWorker.onNotice('session/update', {
    sessionId: 'acp-direct',
    update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'mutated-cmd' }] },
  })
  assert.deepEqual(directWorker.catalog.commands, ['mutated-cmd'])
  assert.deepEqual(sharedEngine.catalog.commands, ['status', 'compact'])

  // End-to-end isolated maintenance check: isolated CLI emits available_commands_update on session/load.
  records.cold = { route: 'local-acp-fake', cliSessionId: 'acp-cold-cmd', cwd, model: 'default' }
  const noteText = await adapter.note('cold', 'isolated commands check', AbortSignal.timeout(10_000))
  assert.equal(noteText, 'ok: isolated commands check')
  assert.deepEqual(sharedEngine.catalog.commands, ['status', 'compact'], 'isolated worker available_commands_update must not mutate shared catalog.commands')
})

// ---------------------------------------------------------------------------
// Regression tests for Cursor GPT-6.2 Sol Review R4 (P1-1..P1-3)
// ---------------------------------------------------------------------------

test('R4 P1-1: permission change during shared maintain() retry retires retained entry and falls back to isolated worker without losing MCP', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r4-p1-1-')))
  const stateFile = join(cwd, 'acp-state.json')
  const recordFile = join(cwd, 'rpc.jsonl')
  const records = {}
  let presetA = 'workspace-write'
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    preset: sessionId => (sessionId === 'a' ? presetA : 'workspace-write'),
    acpArgs: ['--keep-loaded-mcp', `--state-file=${stateFile}`, '--record', recordFile],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages) => collect(adapter.stream(options(id, messages)))
  const useTool = async (id, messages, replyId, result) => {
    const call = await send(id, messages)
    assert.equal(call.calls[0]?.name, 'message_bot', call.text)
    const reply = toolResult(replyId, call.calls[0].id, result)
    const answer = await send(id, [...messages, reply])
    assert.equal(answer.text, `tool said: ${result}`)
    return [...messages, reply]
  }
  const readRpcs = () => {
    try {
      return readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    } catch {
      return []
    }
  }

  const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'initial A')
  await send('b', [user('m1', 'keep warm B')])

  const liveA = adapter.live.get('a')
  const sharedEngine = liveA.engine
  const sharedPid = sharedEngine.child.pid
  const savedCliId = records.a.cliSessionId
  const mcpA = liveA.mcp

  await adapter.closeLive(liveA, { idle: true })
  assert.equal(mcpA.server.listening, true)
  assert.equal(sharedEngine.retainedMcps.has('a'), true)

  // Flip preset mid-open on attempt 0 of shared maintain() so openEngineSession tears down
  // and retries; once session/close unloads savedCliId, attempt 1 must see the retired entry
  // and fall back to an isolated worker instead of sending an empty-MCP session/load to sharedPid.
  const origOpen = sharedEngine.open.bind(sharedEngine)
  let flippedOnce = false
  sharedEngine.open = async (sessionId, openArgs) => {
    const session = await origOpen(sessionId, openArgs)
    if (!flippedOnce && sessionId === 'a' && openArgs.expectedRetainedEntry !== undefined) {
      flippedOnce = true
      presetA = 'danger-full-access'
    }
    return session
  }

  const rpcStart = readRpcs().length
  const noteText = await adapter.note('a', 'handoff during preset flip', AbortSignal.timeout(10_000))
  assert.equal(noteText, 'ok: handoff during preset flip')
  assert.equal(flippedOnce, true)
  assert.equal(mcpA.server.listening, false, 'unloaded retained MCP must be retired and closed')
  assert.equal(sharedEngine.retainedMcps.has('a'), false)

  const sharedRpcs = readRpcs().slice(rpcStart).filter(entry => entry.pid === sharedPid && entry.params?.sessionId === savedCliId)
  const closeIdx = sharedRpcs.findIndex(entry => entry.method === 'session/close')
  assert.notEqual(closeIdx, -1, 'expected permission-change teardown to send session/close on shared peer')
  const emptyLoadAfterClose = sharedRpcs
    .slice(closeIdx + 1)
    .filter(entry => entry.method === 'session/load' && (entry.params?.mcpServers?.length ?? 0) === 0)
  assert.equal(emptyLoadAfterClose.length, 0, 'retry must never send empty-MCP session/load to shared peer after session/close')

  // Next user turn attaches a fresh MCP on the same shared peer and executes call-tool cleanly (no Not connected).
  await useTool('a', [...hA1, user('m3', 'call-tool')], 'm4', 'after-permission-retry')
  assert.equal(adapter.live.get('a')?.engine.child.pid, sharedPid)
  assert.notEqual(adapter.live.get('a')?.mcp, mcpA)
  assert.equal(adapter.live.get('b')?.engine.child.pid, sharedPid)
})

for (const closeKind of ['closeSession', 'closeRoute', 'dispose']) {
  test(`R4 P1-2: explicit ${closeKind}() during paused shared maintain() terminates immediately without spawning an isolated worker`, async (t) => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), `dsb-r4-p1-2-${closeKind}-`)))
    const stateFile = join(cwd, 'acp-state.json')
    const recordFile = join(cwd, 'rpc.jsonl')
    const records = {}
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      acpArgs: ['--keep-loaded-mcp', `--state-file=${stateFile}`, '--record', recordFile],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    const readRpcs = () => {
      try {
        return readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      } catch {
        return []
      }
    }

    const hA1 = [user('m1', 'hello A')]
    await send('a', hA1)
    await send('b', [user('m1', 'keep warm B')])

    const liveA = adapter.live.get('a')
    const sharedEngine = liveA.engine
    const sharedPid = sharedEngine.child.pid
    await adapter.closeLive(liveA, { idle: true })
    assert.equal(sharedEngine.retainedMcps.has('a'), true)

    let isolatedSpawns = 0
    const origSpawnIsolated = sharedEngine.spawnIsolatedWorker.bind(sharedEngine)
    sharedEngine.spawnIsolatedWorker = (...args) => {
      isolatedSpawns += 1
      return origSpawnIsolated(...args)
    }

    let openEntered
    let releaseOpen
    const openPaused = new Promise((resolve) => { openEntered = resolve })
    const origOpenFor = adapter.openFor.bind(adapter)
    let intercepted = false
    adapter.openFor = async (live, sessionId, opts) => {
      if (!intercepted && sessionId === 'a' && opts?.expectedPeer !== undefined) {
        intercepted = true
        openEntered()
        await new Promise((resolve) => { releaseOpen = resolve })
      }
      return origOpenFor(live, sessionId, opts)
    }

    const notePromise = adapter.note('a', 'cancelled maintenance note', AbortSignal.timeout(10_000))
    await openPaused

    if (closeKind === 'closeSession') {
      await adapter.closeSession('a')
    } else if (closeKind === 'closeRoute') {
      await adapter.closeRoute('local-acp-fake')
    } else {
      await adapter.dispose()
    }

    const rpcsBeforeResume = readRpcs().length
    const noteRejected = assert.rejects(
      notePromise,
      (error) => {
        assert.equal(error?.code, closeKind === 'dispose' ? 'NO_ADAPTER' : 'LOCAL_AGENT_EXIT')
        assert.equal(error?.reachedCli, false, 'note() closed during holdMode before session/prompt must report reachedCli=false')
        return true
      },
    )
    releaseOpen()

    await noteRejected
    assert.equal(isolatedSpawns, 0, `${closeKind}() must never trigger isolated worker fallback`)
    const promptsAfterResume = readRpcs().slice(rpcsBeforeResume).filter(entry => entry.method === 'session/prompt')
    assert.equal(promptsAfterResume.length, 0, `${closeKind}() must never dispatch maintenance prompt after resume`)

    if (closeKind === 'closeSession') {
      assert.equal(adapter.live.get('b')?.engine.child.pid, sharedPid)
    }
  })
}

for (const closeMode of ['no-session-close', 'fail-session-close', 'caps-close']) {
  test(`R4 P1-3: non-timeout session/load auth failure + concurrent close preserves MCP liveness so next turn succeeds (${closeMode})`, async (t) => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), `dsb-r4-p1-3-${closeMode}-`)))
    const recordFile = join(cwd, 'rpc.jsonl')
    const records = {}
    const modeArgs = closeMode === 'no-session-close'
      ? ['--no-session-close']
      : closeMode === 'fail-session-close'
        ? ['--fail-session-close']
        : []
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      acpArgs: ['--keep-loaded-mcp', '--record', recordFile, ...modeArgs],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    const useTool = async (id, messages, replyId, result) => {
      const call = await send(id, messages)
      assert.equal(call.calls[0]?.name, 'message_bot', call.text)
      const reply = toolResult(replyId, call.calls[0].id, result)
      const answer = await send(id, [...messages, reply])
      assert.equal(answer.text, `tool said: ${result}`)
      return [...messages, reply]
    }
    const readRpcs = () => {
      try {
        return readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      } catch {
        return []
      }
    }

    const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'initial A')
    await send('b', [user('m1', 'keep warm B')])

    const liveA = adapter.live.get('a')
    const sharedEngine = liveA.engine
    const sharedPid = sharedEngine.child.pid
    const savedCliId = records.a.cliSessionId
    const mcpA = liveA.mcp

    await adapter.closeLive(liveA, { idle: true })
    assert.equal(mcpA.server.listening, true)
    assert.equal(sharedEngine.retainedMcps.has('a'), true)

    // Inject a deterministic non-timeout auth error on the next session/load for savedCliId
    // and trigger a concurrent closeSession('a') while session/load is in flight.
    const peer = sharedEngine.peer
    const origRequest = peer.request.bind(peer)
    let loadEntered
    let rejectLoad
    const loadStarted = new Promise((resolve) => { loadEntered = resolve })
    let injected = false
    peer.request = (method, params, opts) => {
      if (!injected && method === 'session/load' && params?.sessionId === savedCliId) {
        injected = true
        loadEntered()
        return new Promise((_, reject) => {
          rejectLoad = () => reject(Object.assign(new Error('Unauthorized: authentication failed'), { code: -32001 }))
        })
      }
      return origRequest(method, params, opts)
    }

    const rpcStart = readRpcs().length
    const failedTurn = send('a', [...hA1, user('m3', 'auth failure turn')])
    await loadStarted

    const closing = adapter.closeSession('a')
    const failedTurnCheck = assert.rejects(failedTurn, /Unauthorized|authentication|closed|moved on/i)
    await new Promise(resolve => setTimeout(resolve, 15))
    rejectLoad()

    await closing
    await failedTurnCheck

    if (closeMode === 'caps-close') {
      const sentClose = readRpcs().slice(rpcStart).some(entry => entry.method === 'session/close' && entry.params?.sessionId === savedCliId)
      assert.equal(sentClose, true, 'caps-close must actually send session/close rather than skipping due to bumped generation')
      assert.equal(mcpA.server.listening, false, 'confirmed unload may close old loopback MCP listener')
    } else {
      assert.equal(mcpA.server.listening, true, 'loopback MCP listener must stay open when CLI unload is not confirmed')
      assert.equal(sharedEngine.retainedMcps.has('a'), true)
    }

    // Next turn's tool call on the same shared peer must succeed (never `fetch failed`).
    const hA2 = await useTool('a', [...hA1, user('m4', 'call-tool')], 'm5', 'after-auth-fail-close')
    assert.equal(adapter.live.get('a')?.engine.child.pid, sharedPid)
    if (closeMode !== 'caps-close') {
      assert.equal(adapter.live.get('a')?.mcp, mcpA)
    }

    // Also verify idle close after a non-timeout auth failure retains the MCP listener even with caps-close.
    const currentMcp = adapter.live.get('a').mcp
    await adapter.closeLive(adapter.live.get('a'), { idle: true })
    assert.equal(currentMcp.server.listening, true)
    let injectedIdle = false
    peer.request = (method, params, opts) => {
      if (!injectedIdle && method === 'session/load' && params?.sessionId === savedCliId) {
        injectedIdle = true
        return Promise.reject(Object.assign(new Error('Unauthorized: token expired'), { code: -32001 }))
      }
      return origRequest(method, params, opts)
    }
    await assert.rejects(send('a', [...hA2, user('m6', 'idle auth failure')]), { code: 'LOCAL_AGENT_SIGNIN' })
    await adapter.closeLive(adapter.live.get('a'), { idle: true })
    assert.equal(currentMcp.server.listening, true, 'idle close after non-timeout load error must retain MCP listener')
    assert.equal(sharedEngine.retainedMcps.has('a'), true)

    await useTool('a', [...hA2, user('m7', 'call-tool')], 'm8', 'after-idle-auth-fail')
    assert.equal(adapter.live.get('a')?.mcp, currentMcp)
    assert.equal(adapter.live.get('a')?.engine.child.pid, sharedPid)
  })
}

// ---------------------------------------------------------------------------
// Regression tests for Cursor GPT-6.2 Sol Review R5 (P1-1, P1-2)
// ---------------------------------------------------------------------------

test('R5 P1-1a: explicit closeSession() aborts shared maintain() stuck in cwd resolution and releases session barrier', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r5-p1-1a-')))
  const recordFile = join(cwd, 'rpc.jsonl')
  const records = {}
  let holdCwd = false
  let cwdEntered
  let releaseCwd
  const cwdPaused = new Promise((resolve) => { cwdEntered = resolve })
  const adapter = makeAdapter({
    records,
    cwdFor: async (sessionId) => {
      if (holdCwd && sessionId === 'a') {
        holdCwd = false
        cwdEntered()
        await new Promise((resolve) => { releaseCwd = resolve })
      }
      return cwd
    },
    acpArgs: ['--keep-loaded-mcp', '--record', recordFile],
  })
  t.after(async () => {
    releaseCwd?.()
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages) => collect(adapter.stream(options(id, messages)))
  const useTool = async (id, messages, replyId, result) => {
    const call = await send(id, messages)
    assert.equal(call.calls[0]?.name, 'message_bot', call.text)
    const reply = toolResult(replyId, call.calls[0].id, result)
    const answer = await send(id, [...messages, reply])
    assert.equal(answer.text, `tool said: ${result}`)
    return [...messages, reply]
  }
  const readRpcs = () => {
    try {
      return readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    } catch {
      return []
    }
  }

  const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'initial A')
  await send('b', [user('m1', 'keep warm B')])

  const liveA = adapter.live.get('a')
  const sharedEngine = liveA.engine
  const sharedPid = sharedEngine.child.pid
  await adapter.closeLive(liveA, { idle: true })
  assert.equal(sharedEngine.retainedMcps.has('a'), true)

  let isolatedSpawns = 0
  const origSpawnIsolated = sharedEngine.spawnIsolatedWorker.bind(sharedEngine)
  sharedEngine.spawnIsolatedWorker = (...args) => {
    isolatedSpawns += 1
    return origSpawnIsolated(...args)
  }

  holdCwd = true
  const rpcStart = readRpcs().length
  const notePromise = adapter.note('a', 'stuck in cwd resolution', AbortSignal.timeout(10_000))
  const noteRejected = assert.rejects(notePromise, { code: 'LOCAL_AGENT_EXIT' })
  await cwdPaused

  await adapter.closeSession('a')
  await noteRejected
  assert.equal(adapter.maintainingSessions.has('a'), false, 'cancelled shared maintenance must release session barrier immediately')
  assert.equal(isolatedSpawns, 0, 'cancelled shared maintenance must not spawn isolated worker')

  const rpcsDuringCancel = readRpcs().slice(rpcStart)
  assert.equal(rpcsDuringCancel.filter(entry => entry.method === 'session/load').length, 0)
  assert.equal(rpcsDuringCancel.filter(entry => entry.method === 'session/prompt').length, 0)

  // Reopen immediately while the old cwdFor promise is still unresolved: must not block on the dead barrier.
  await useTool('a', [...hA1, user('m3', 'call-tool')], 'm4', 'after-cwd-cancel')
  assert.equal(adapter.live.get('a')?.engine.child.pid, sharedPid)
  assert.equal(adapter.live.get('b')?.engine.child.pid, sharedPid)
  releaseCwd?.()
})

for (const closeKind of ['closeSession', 'closeRoute', 'dispose']) {
  test(`R5 P1-1b: explicit ${closeKind}() during shared maintain() note() holdMode rejects cleanly, never resolves "", and never sends session/prompt`, async (t) => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), `dsb-r5-p1-1b-${closeKind}-`)))
    const recordFile = join(cwd, 'rpc.jsonl')
    const records = {}
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      acpArgs: ['--keep-loaded-mcp', '--record', recordFile],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    const readRpcs = () => {
      try {
        return readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      } catch {
        return []
      }
    }

    await send('a', [user('m1', 'hello A')])
    await send('b', [user('m1', 'keep warm B')])

    const liveA = adapter.live.get('a')
    const sharedEngine = liveA.engine
    const sharedPid = sharedEngine.child.pid

    // Pause acp.prompt() right at holdMode() before session/prompt is written to stdin.
    let holdEntered
    let releaseHold
    const holdPaused = new Promise((resolve) => { holdEntered = resolve })
    const origHoldMode = sharedEngine.holdMode.bind(sharedEngine)
    let intercepted = false
    sharedEngine.holdMode = async (session, signal) => {
      if (!intercepted && session?.dshSessionId === 'a') {
        intercepted = true
        holdEntered()
        await new Promise((resolve) => { releaseHold = resolve })
      }
      return origHoldMode(session, signal)
    }

    const rpcStart = readRpcs().length
    const notePromise = adapter.note('a', 'must not reach cli', AbortSignal.timeout(10_000))
    const noteRejected = assert.rejects(
      notePromise,
      (error) => {
        assert.equal(error?.code, closeKind === 'dispose' ? 'NO_ADAPTER' : 'LOCAL_AGENT_EXIT')
        assert.equal(error?.reachedCli, false, 'note() closed during holdMode before session/prompt must report reachedCli=false')
        return true
      },
    )
    await holdPaused

    if (closeKind === 'closeSession') {
      await adapter.closeSession('a')
    } else if (closeKind === 'closeRoute') {
      await adapter.closeRoute('local-acp-fake')
    } else {
      await adapter.dispose()
    }

    await noteRejected

    // Resume holdMode() after close completed and confirm acp.prompt() still refuses to send session/prompt.
    releaseHold()
    await new Promise(resolve => setTimeout(resolve, 40))

    const promptsSent = readRpcs().slice(rpcStart).filter(entry => entry.method === 'session/prompt')
    assert.equal(promptsSent.length, 0, `${closeKind}() must never allow cancelled shared note() to send session/prompt`)

    if (closeKind === 'closeSession') {
      assert.equal(adapter.live.get('b')?.engine.child.pid, sharedPid)
    }
  })
}

for (const claimMode of ['sync-handoff', 'deferred-without-callback']) {
  test(`R5 P1-2: interleaving claimRetainedMcp + closeSession() + reopen waits for old session/close before new session/load (${claimMode})`, async (t) => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), `dsb-r5-p1-2-${claimMode}-`)))
    const recordFile = join(cwd, 'rpc.jsonl')
    const records = {}
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      acpArgs: ['--keep-loaded-mcp', '--record', recordFile],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    const useTool = async (id, messages, replyId, result) => {
      const call = await send(id, messages)
      assert.equal(call.calls[0]?.name, 'message_bot', call.text)
      const reply = toolResult(replyId, call.calls[0].id, result)
      const answer = await send(id, [...messages, reply])
      assert.equal(answer.text, `tool said: ${result}`)
      return [...messages, reply]
    }
    const readRpcs = () => {
      try {
        return readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      } catch {
        return []
      }
    }

    const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'initial A')
    await send('b', [user('m1', 'keep warm B')])

    const liveA = adapter.live.get('a')
    const sharedEngine = liveA.engine
    const sharedPid = sharedEngine.child.pid
    const savedCliId = records.a.cliSessionId
    const mcpA = liveA.mcp

    await adapter.closeLive(liveA, { idle: true })
    assert.equal(mcpA.server.listening, true)
    assert.equal(sharedEngine.retainedMcps.has('a'), true)

    // Delay the session/close RPC reply so any unload-barrier bypass lets reopen's
    // session/load race ahead of session/close deterministically.
    const peer = sharedEngine.peer
    const origRequest = peer.request.bind(peer)
    let closeEntered
    let releaseClose
    const closeInFlight = new Promise((resolve) => { closeEntered = resolve })
    let closeDelayed = false
    let closeReplyDone = false
    let loadObservedWhileCloseInFlight = false
    peer.request = (method, params, opts) => {
      if (method === 'session/load' && params?.sessionId === savedCliId && closeDelayed && !closeReplyDone) {
        loadObservedWhileCloseInFlight = true
      }
      if (!closeDelayed && method === 'session/close' && params?.sessionId === savedCliId) {
        closeDelayed = true
        closeEntered()
        return new Promise((resolve, reject) => {
          releaseClose = () => {
            origRequest(method, params, opts).then(
              (result) => { closeReplyDone = true; resolve(result) },
              (error) => { closeReplyDone = true; reject(error) },
            )
          }
        })
      }
      return origRequest(method, params, opts)
    }

    // Pause right after claimRetainedMcp deletes the entry from retainedMcps.
    const origClaim = sharedEngine.claimRetainedMcp.bind(sharedEngine)
    let claimDeleted
    let releaseClaim
    const claimPaused = new Promise((resolve) => { claimDeleted = resolve })
    let claimIntercepted = false
    sharedEngine.claimRetainedMcp = async (dshSessionId, opts) => {
      if (!claimIntercepted && String(dshSessionId) === 'a') {
        claimIntercepted = true
        const passOpts = claimMode === 'deferred-without-callback'
          ? { cwd: opts?.cwd, cliSessionId: opts?.cliSessionId, canClaim: opts?.canClaim }
          : opts
        const res = await origClaim(dshSessionId, passOpts)
        assert.equal(sharedEngine.retainedMcps.has('a'), false, 'retained entry should already be removed')
        claimDeleted()
        await new Promise((resolve) => { releaseClaim = resolve })
        return res
      }
      return origClaim(dshSessionId, opts)
    }

    const rpcStart = readRpcs().length
    const abortedTurn = send('a', [...hA1, user('m3', 'call-tool')])
    await claimPaused

    let closeSettled = false
    const closing = adapter.closeSession('a').then(() => { closeSettled = true })
    const abortedTurnCheck = assert.rejects(abortedTurn, { code: 'LOCAL_AGENT_EXIT' })
    releaseClaim()

    await closeInFlight
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(closeSettled, false, 'closeSession() must wait for in-flight claim session/close to finish')

    // Concurrently reopen while session/close is still in flight; it must block behind the unload barrier.
    const reopenedTurn = useTool('a', [...hA1, user('m4', 'call-tool')], 'm5', 'after-claim-close-reopen')
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(loadObservedWhileCloseInFlight, false, 'new session/load must never race ahead of in-flight session/close')
    assert.equal(closeSettled, false)

    releaseClose()
    await closing
    await abortedTurnCheck
    await reopenedTurn

    assert.equal(loadObservedWhileCloseInFlight, false)
    assert.equal(mcpA.server.listening, false, 'old claimed MCP must be closed after confirmed unload')
    assert.equal(adapter.live.get('a')?.engine.child.pid, sharedPid)
    assert.notEqual(adapter.live.get('a')?.mcp, mcpA)
    assert.equal(adapter.live.get('b')?.engine.child.pid, sharedPid)

    const sessionRpcs = readRpcs().slice(rpcStart).filter(entry => entry.pid === sharedPid && entry.params?.sessionId === savedCliId)
    const closeIdx = sessionRpcs.findIndex(entry => entry.method === 'session/close')
    const loadIdx = sessionRpcs.findIndex(entry => entry.method === 'session/load')
    assert.notEqual(closeIdx, -1, 'expected session/close RPC to be sent')
    assert.notEqual(loadIdx, -1, 'expected reopen session/load RPC to be sent')
    assert.ok(closeIdx < loadIdx, `expected session/close (${closeIdx}) strictly before session/load (${loadIdx})`)
  })
}

test('R6 P1-2: toolsFor throw inside claimRetainedMcp onClaimed keeps retained MCP owned for retry and dispose cleanup', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r6-p1-2-')))
  const records = {}
  let failOnToolsCallNumber = 0
  let toolsCalls = 0
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    toolsFor: () => {
      toolsCalls += 1
      if (failOnToolsCallNumber > 0 && toolsCalls === failOnToolsCallNumber) {
        failOnToolsCallNumber = 0
        throw new Error('transient tool catalog failure')
      }
      return [{ name: 'message_bot', description: 'Message another Bot', parameters: { type: 'object', properties: { to: { type: 'string' }, message: { type: 'string' } } } }]
    },
    acpArgs: ['--keep-loaded-mcp'],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages) => collect(adapter.stream(options(id, messages)))
  const useTool = async (id, messages, replyId, result) => {
    const call = await send(id, messages)
    assert.equal(call.calls[0]?.name, 'message_bot', call.text)
    const reply = toolResult(replyId, call.calls[0].id, result)
    const answer = await send(id, [...messages, reply])
    assert.equal(answer.text, `tool said: ${result}`)
    return [...messages, reply]
  }

  const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'first')
  await send('b', [user('m1', 'keep warm B')])

  const liveA = adapter.live.get('a')
  const sharedEngine = liveA.engine
  const sharedPid = sharedEngine.child.pid
  const mcpA = liveA.mcp

  await adapter.closeLive(liveA, { idle: true })
  assert.equal(sharedEngine.retainedMcps.has('a'), true)
  assert.equal(mcpA.server.listening, true)

  // Spy claimRetainedMcp to prove onClaimed actually ran and threw on the 2nd toolsFor read (inside attachClaimed).
  const origClaim = sharedEngine.claimRetainedMcp.bind(sharedEngine)
  let onClaimedEntered = 0
  sharedEngine.claimRetainedMcp = (dshSessionId, opts) => origClaim(dshSessionId, {
    ...opts,
    onClaimed: opts?.onClaimed === undefined ? undefined : (claimed) => {
      onClaimedEntered += 1
      return opts.onClaimed(claimed)
    },
  })

  // 1st toolsFor call is in ensureMcp() preamble; 2nd toolsFor call is inside attachClaimed() (onClaimed).
  failOnToolsCallNumber = toolsCalls + 2
  await assert.rejects(
    send('a', [...hA1, user('m3', 'call-tool')]),
    /transient tool catalog failure/,
  )
  assert.equal(onClaimedEntered, 1, 'throw must occur inside onClaimed, not ensureMcp preamble')
  assert.equal(sharedEngine.retainedMcps.has('a'), true, 'retained entry must remain owned when onClaimed throws')
  assert.equal(sharedEngine.retainedMcps.get('a')?.mcp, mcpA)
  assert.equal(mcpA.server.listening, true)

  // Retry succeeds by reclaiming and rebinding the exact same MCP listener.
  const hA2 = await useTool('a', [...hA1, user('m4', 'call-tool')], 'm5', 'after-retry')
  assert.equal(adapter.live.get('a')?.mcp, mcpA, 'retry must reclaim the retained MCP rather than detaching or leaking it')
  assert.equal(adapter.live.get('a')?.engine.child.pid, sharedPid)

  // Repeat onClaimed failure without retry: dispose() must close the retained MCP listener cleanly.
  await adapter.closeLive(adapter.live.get('a'), { idle: true })
  assert.equal(sharedEngine.retainedMcps.has('a'), true)
  failOnToolsCallNumber = toolsCalls + 2
  await assert.rejects(
    send('a', [...hA2, user('m6', 'call-tool')]),
    /transient tool catalog failure/,
  )
  assert.equal(onClaimedEntered, 3)
  assert.equal(sharedEngine.retainedMcps.has('a'), true)
  await adapter.dispose()
  assert.equal(mcpA.server.listening, false, 'dispose() must close retained MCP after failed claim')
})

test('R6 P1-3: local session/close timeout keeps unload barrier active until delayed CLI close finishes', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r6-p1-3-')))
  const recordFile = join(cwd, 'rpc.jsonl')
  const records = {}
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    acpArgs: ['--keep-loaded-mcp', '--delay-session-close=220', '--record', recordFile],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages) => collect(adapter.stream(options(id, messages)))
  const useTool = async (id, messages, replyId, result) => {
    const call = await send(id, messages)
    assert.equal(call.calls[0]?.name, 'message_bot', call.text)
    const reply = toolResult(replyId, call.calls[0].id, result)
    const answer = await send(id, [...messages, reply])
    assert.equal(answer.text, `tool said: ${result}`)
    return [...messages, reply]
  }
  const readRpcs = () => {
    try {
      return readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    } catch {
      return []
    }
  }

  const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'before-slow-close')
  await send('b', [user('m1', 'keep warm B')])

  const liveA = adapter.live.get('a')
  const sharedEngine = liveA.engine
  const sharedPid = sharedEngine.child.pid
  const savedCliId = records.a.cliSessionId
  const mcpA = liveA.mcp

  await adapter.closeLive(liveA, { idle: true })
  assert.equal(sharedEngine.retainedMcps.has('a'), true)

  // Shorten local close timeout below CLI's 220ms session/close delay.
  sharedEngine.closeTimeoutMs = 40
  const rpcStart = readRpcs().length
  const closeStart = Date.now()
  await adapter.closeSession('a')
  const closeElapsed = Date.now() - closeStart
  assert.ok(closeElapsed < 180, `closeSession() should not hang past local closeTimeoutMs (took ${closeElapsed}ms)`)
  assert.equal(sharedEngine.hasPendingUnload(sharedEngine.peer, savedCliId), true, 'unload barrier must stay active after local close timeout')

  // Immediately reopen while delayed session/close is still running on the CLI.
  // The reopen must wait for the delayed close, then session/load with a fresh MCP, and team tools must succeed.
  await useTool('a', [...hA1, user('m3', 'call-tool')], 'm4', 'after-delayed-close')
  assert.equal(mcpA.server.listening, false, 'old retained MCP must close once delayed session/close completes')
  assert.notEqual(adapter.live.get('a')?.mcp, mcpA)
  assert.equal(adapter.live.get('a')?.engine.child.pid, sharedPid)

  const sessionRpcs = readRpcs().slice(rpcStart).filter(entry => entry.pid === sharedPid && entry.params?.sessionId === savedCliId)
  const closeIdx = sessionRpcs.findIndex(entry => entry.method === 'session/close')
  const loadIdx = sessionRpcs.findIndex(entry => entry.method === 'session/load')
  assert.notEqual(closeIdx, -1)
  assert.notEqual(loadIdx, -1)
  assert.ok(closeIdx < loadIdx, `delayed session/close (${closeIdx}) must precede reopen session/load (${loadIdx})`)
})

test('R6 P2: cancelling note() aborts in-flight open() config RPC and releases maintenance barrier immediately', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r6-p2-')))
  const records = {}
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    acpArgs: ['--keep-loaded-mcp'],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages) => collect(adapter.stream(options(id, messages)))
  const useTool = async (id, messages, replyId, result) => {
    const call = await send(id, messages)
    assert.equal(call.calls[0]?.name, 'message_bot', call.text)
    const reply = toolResult(replyId, call.calls[0].id, result)
    const answer = await send(id, [...messages, reply])
    assert.equal(answer.text, `tool said: ${result}`)
    return [...messages, reply]
  }

  const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'initial')
  await send('b', [user('m1', 'keep warm B')])

  const liveA = adapter.live.get('a')
  const sharedEngine = liveA.engine
  const mcpA = liveA.mcp
  await adapter.closeLive(liveA, { idle: true })
  assert.equal(sharedEngine.retainedMcps.has('a'), true)

  // Block the post-session/load mode config RPC until aborted (simulating a hung/slow config reply).
  const peer = sharedEngine.peer
  const origRequest = peer.request.bind(peer)
  let modeRpcEntered
  const modeRpcStarted = new Promise((resolve) => { modeRpcEntered = resolve })
  let sawAbortSignal = false
  let intercepted = false
  peer.request = (method, params, opts) => {
    if (!intercepted && method === 'session/set_config_option' && params?.configId === 'mode') {
      intercepted = true
      sawAbortSignal = opts?.signal !== undefined
      modeRpcEntered()
      return new Promise((_, reject) => {
        if (opts?.signal?.aborted) { reject(opts.signal.reason ?? new Error('aborted')); return }
        opts?.signal?.addEventListener('abort', () => reject(opts.signal.reason ?? new Error('aborted')), { once: true })
      })
    }
    return origRequest(method, params, opts)
  }

  const ac = new AbortController()
  const startedAt = Date.now()
  const notePromise = adapter.note('a', 'handoff note', ac.signal)
  await modeRpcStarted
  assert.equal(sawAbortSignal, true, 'open() mode config RPC must receive the abort signal')

  ac.abort(new Error('caller cancelled note'))
  await assert.rejects(notePromise, (error) => {
    assert.equal(error?.reachedCli, false)
    return true
  })
  const elapsed = Date.now() - startedAt
  assert.ok(elapsed < 1_000, `note() and maintenance barrier must settle immediately on abort (took ${elapsed}ms)`)
  assert.equal(adapter.maintainingSessions.has('a'), false, 'maintenance barrier must be released immediately after abort')

  // Retained MCP remains healthy for the next real turn.
  assert.equal(sharedEngine.retainedMcps.has('a'), true)
  await useTool('a', [...hA1, user('m3', 'call-tool')], 'm4', 'after-aborted-note')
  assert.equal(adapter.live.get('a')?.mcp, mcpA)
})

test('R7 P1-1/P1-2/P1-3: failed prompt write sets reachedCli=false, detach() tolerates toolsFor throw, and close retry deduplicates session/close', async (t) => {
  // Part 1: Synchronous peer.write throw on session/prompt leaves reachedCli === false.
  {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r7-p1-1-')))
    const recordFile = join(cwd, 'rpc.jsonl')
    const records = {}
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      acpArgs: ['--keep-loaded-mcp', '--record', recordFile],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    await send('a', [user('m1', 'hello')])
    const peer = adapter.live.get('a').engine.peer
    const origWrite = peer.write
    peer.write = (msg) => {
      if (msg?.method === 'session/prompt') throw new Error('EPIPE simulated')
      return origWrite(msg)
    }

    const readRpcs = () => {
      try {
        return readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      } catch {
        return []
      }
    }
    const beforeCount = readRpcs().filter(entry => entry.method === 'session/prompt').length
    await assert.rejects(
      adapter.note('a', 'must not count as reachedCli', AbortSignal.timeout(10_000)),
      (error) => {
        assert.match(String(error?.message ?? error), /EPIPE simulated/)
        assert.equal(error?.reachedCli, false, 'unwritten session/prompt must report reachedCli=false')
        return true
      },
    )
    const afterCount = readRpcs().filter(entry => entry.method === 'session/prompt').length
    assert.equal(afterCount, beforeCount)
  }

  // Part 2: toolsFor throwing during idle detach() keeps MCP retained and closes on dispose().
  {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r7-p1-2-')))
    const records = {}
    let failTools = false
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      toolsFor: () => {
        if (failTools) throw new Error('tools unavailable during detach')
        return [{ name: 'message_bot', description: 'Message another Bot', parameters: { type: 'object', properties: { to: { type: 'string' }, message: { type: 'string' } } } }]
      },
      acpArgs: ['--keep-loaded-mcp'],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    await send('a', [user('m1', 'hello')])
    await send('b', [user('m1', 'keep warm B')])
    const liveA = adapter.live.get('a')
    const sharedEngine = liveA.engine
    const mcpA = liveA.mcp

    failTools = true
    await adapter.closeLive(liveA, { idle: true })
    failTools = false

    assert.equal(sharedEngine.retainedMcps.has('a'), true, 'idle MCP must stay owned in retainedMcps even if live.tools() threw in detach()')
    assert.equal(mcpA.server.listening, true)
    await adapter.dispose()
    assert.equal(mcpA.server.listening, false, 'dispose() must close the retained MCP listener')
  }

  // Part 3: Retrying closeSession() after a local timeout reuses the in-flight session/close
  // instead of sending a duplicate RPC, so reopen proceeds immediately once the first close replies.
  {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r7-p1-3-')))
    const recordFile = join(cwd, 'rpc.jsonl')
    const records = {}
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      acpArgs: ['--keep-loaded-mcp', '--delay-session-close=220', '--record', recordFile],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    const useTool = async (id, messages, replyId, result) => {
      const call = await send(id, messages)
      assert.equal(call.calls[0]?.name, 'message_bot', call.text)
      const reply = toolResult(replyId, call.calls[0].id, result)
      const answer = await send(id, [...messages, reply])
      assert.equal(answer.text, `tool said: ${result}`)
      return [...messages, reply]
    }
    const readRpcs = () => {
      try {
        return readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      } catch {
        return []
      }
    }

    const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'before-retry-close')
    await send('b', [user('m1', 'keep warm B')])

    const liveA = adapter.live.get('a')
    const sharedEngine = liveA.engine
    const sharedPid = sharedEngine.child.pid
    const savedCliId = records.a.cliSessionId
    const mcpA = liveA.mcp

    sharedEngine.closeTimeoutMs = 40
    const rpcStart = readRpcs().length
    // First closeSession on active live times out locally at 40ms, retaining MCP while first session/close is still in flight.
    await adapter.closeSession('a')
    assert.equal(sharedEngine.retainedMcps.has('a'), true)
    // Second closeSession retries on the retained entry while first session/close is still in flight.
    await adapter.closeSession('a')

    // Reopen waits for the single in-flight session/close, then loads cleanly.
    await useTool('a', [...hA1, user('m3', 'call-tool')], 'm4', 'after-dedup-close')
    assert.equal(mcpA.server.listening, false)

    const sessionRpcs = readRpcs().slice(rpcStart).filter(entry => entry.pid === sharedPid && entry.params?.sessionId === savedCliId)
    const closes = sessionRpcs.filter(entry => entry.method === 'session/close')
    const loads = sessionRpcs.filter(entry => entry.method === 'session/load')
    assert.equal(closes.length, 1, `expected exactly 1 deduplicated session/close RPC, got ${closes.length}`)
    assert.equal(loads.length, 1, `expected 1 reopen session/load RPC, got ${loads.length}`)
  }
})

test('R8 P1-1/P1-2: wedged session/close recovers session A on isolated worker without disrupting B, and closed/async-failing stdin reports reachedCli=false', async (t) => {
  // Part 1: When the CLI never answers session/close for session A, retrying close and
  // reopening A recovers cleanly via a recovery worker while preserving the unload barrier
  // on the shared PID and keeping session B alive on the shared PID.
  {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r8-p1-1-')))
    const recordFile = join(cwd, 'rpc.jsonl')
    const records = {}
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      acpArgs: ['--keep-loaded-mcp', '--record', recordFile],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    const useTool = async (id, messages, replyId, result) => {
      const call = await send(id, messages)
      assert.equal(call.calls[0]?.name, 'message_bot', call.text)
      const reply = toolResult(replyId, call.calls[0].id, result)
      const answer = await send(id, [...messages, reply])
      assert.equal(answer.text, `tool said: ${result}`)
      return [...messages, reply]
    }
    const readRpcs = () => {
      try {
        return readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      } catch {
        return []
      }
    }

    const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'before-wedged-close')
    const hB1 = await useTool('b', [user('m1', 'call-tool')], 'm2', 'b-initial')

    const liveA = adapter.live.get('a')
    const sharedEngine = liveA.engine
    const sharedPid = sharedEngine.child.pid
    const savedCliId = records.a.cliSessionId
    const mcpA = liveA.mcp

    // Simulate a CLI that drops/never replies to session/close for session A.
    const peer = sharedEngine.peer
    const origRequest = peer.request.bind(peer)
    peer.request = (method, params, opts) => {
      if (method === 'session/close' && params?.sessionId === savedCliId) {
        return new Promise((_, reject) => {
          const checkClosed = () => {
            if (peer.closeError !== undefined) reject(peer.closeError)
          }
          const origClose = peer.close.bind(peer)
          peer.close = (err) => {
            origClose(err)
            checkClosed()
          }
        })
      }
      return origRequest(method, params, opts)
    }

    sharedEngine.closeTimeoutMs = 40
    sharedEngine.unloadWaitTimeoutMs = 60
    const rpcStart = readRpcs().length

    await adapter.closeSession('a')
    await adapter.closeSession('a')
    assert.equal(sharedEngine.hasPendingUnload(peer, savedCliId), true, 'shared peer unload barrier must remain intact')

    // Reopen session A: must recover via a recovery worker instead of failing forever with LOCAL_AGENT_TIMEOUT.
    await useTool('a', [...hA1, user('m3', 'call-tool')], 'm4', 'recovered-A')
    const recoveredWorker = sharedEngine.workerOf(adapter.live.get('a')?.engineSession)
    assert.ok(recoveredWorker !== undefined && recoveredWorker !== sharedEngine, 'session A must recover in a separate worker')
    assert.notEqual(recoveredWorker.child.pid, sharedPid)
    assert.equal(mcpA.server.listening, false, 'old retained MCP on wedged shared peer must close once session A recovers elsewhere')

    // No session/load for A was ever sent to the wedged shared PID.
    const sharedLoadsForA = readRpcs().slice(rpcStart).filter(entry => entry.pid === sharedPid && entry.method === 'session/load' && entry.params?.sessionId === savedCliId)
    assert.equal(sharedLoadsForA.length, 0, 'wedged shared PID must never receive session/load for session A')

    // Session B continues working undisturbed on the original shared PID.
    await useTool('b', [...hB1, user('m3', 'call-tool')], 'm4', 'b-still-working')
    assert.equal(adapter.live.get('b')?.engine.child.pid, sharedPid)

    // Dispose closes both the recovery worker and the shared peer cleanly.
    await adapter.dispose()
    assert.equal(mcpA.server.listening, false)
  }

  // Part 1b (R9 P1-1): cwdPerProcess shared engine preserves recovery worker routing across prompts and close.
  {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r9-p1-1-cwd-')))
    const recordFile = join(cwd, 'rpc.jsonl')
    const records = {}
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      specPatch: () => ({ cwdPerProcess: true }),
      acpArgs: ['--keep-loaded-mcp', '--record', recordFile],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    const useTool = async (id, messages, replyId, result) => {
      const call = await send(id, messages)
      assert.equal(call.calls[0]?.name, 'message_bot', call.text)
      const reply = toolResult(replyId, call.calls[0].id, result)
      const answer = await send(id, [...messages, reply])
      assert.equal(answer.text, `tool said: ${result}`)
      return [...messages, reply]
    }

    const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'cwd-a1')
    const hB1 = await useTool('b', [user('m1', 'call-tool')], 'm2', 'cwd-b1')

    const liveA = adapter.live.get('a')
    const coord = liveA.engine
    const cwdWorker = liveA.engineSession._worker
    const sharedPid = cwdWorker.child.pid
    const savedCliId = records.a.cliSessionId
    const mcpA = liveA.mcp

    const peer = cwdWorker.peer
    const origRequest = peer.request.bind(peer)
    peer.request = (method, params, opts) => {
      if (method === 'session/close' && params?.sessionId === savedCliId) {
        return new Promise((_, reject) => {
          const origClose = peer.close.bind(peer)
          peer.close = (err) => {
            origClose(err)
            reject(err)
          }
        })
      }
      return origRequest(method, params, opts)
    }

    cwdWorker.closeTimeoutMs = 40
    cwdWorker.unloadWaitTimeoutMs = 60
    await adapter.closeSession('a')

    // Reopen A on cwdPerProcess: must recover on recovery worker AND keep routing prompts there (no LOCAL_AGENT_EXIT).
    const hA2 = await useTool('a', [...hA1, user('m3', 'call-tool')], 'm4', 'cwd-recovered-1')
    await useTool('a', [...hA2, user('m5', 'call-tool')], 'm6', 'cwd-recovered-2')
    const recWorker = cwdWorker.workerOf(adapter.live.get('a')?.engineSession)
    assert.ok(recWorker !== undefined && recWorker !== cwdWorker)
    assert.notEqual(recWorker.child.pid, sharedPid)
    assert.equal(mcpA.server.listening, false, 'old MCP on wedged cwdWorker must be closed')

    // Session B continues working on original cwdWorker PID.
    await useTool('b', [...hB1, user('m3', 'call-tool')], 'm4', 'cwd-b2')
    assert.equal(adapter.live.get('b')?.engineSession?._worker?.child?.pid, sharedPid)

    // Closing A retires recovery worker cleanly while keeping coordinator & B alive.
    await adapter.closeSession('a')
    assert.equal(cwdWorker.recoveryWorkers.size, 0)
    assert.equal(coord.workers.get(cwd)?.child?.pid, sharedPid)
  }

  // Part 1c (R9 P1-2): A late session/close error on the wedged shared peer must NOT lift quarantine.
  {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r9-p1-2-err-')))
    const recordFile = join(cwd, 'rpc.jsonl')
    const records = {}
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      acpArgs: ['--keep-loaded-mcp', '--record', recordFile],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    const useTool = async (id, messages, replyId, result) => {
      const call = await send(id, messages)
      assert.equal(call.calls[0]?.name, 'message_bot', call.text)
      const reply = toolResult(replyId, call.calls[0].id, result)
      const answer = await send(id, [...messages, reply])
      assert.equal(answer.text, `tool said: ${result}`)
      return [...messages, reply]
    }
    const readRpcs = () => {
      try {
        return readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      } catch {
        return []
      }
    }

    const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'before-late-err')
    await useTool('b', [user('m1', 'call-tool')], 'm2', 'b-keepalive')

    const liveA = adapter.live.get('a')
    const sharedEngine = liveA.engine
    const sharedPid = sharedEngine.child.pid
    const savedCliId = records.a.cliSessionId
    const mcpA = liveA.mcp

    let rejectClose
    const peer = sharedEngine.peer
    const origRequest = peer.request.bind(peer)
    peer.request = (method, params, opts) => {
      if (method === 'session/close' && params?.sessionId === savedCliId) {
        return new Promise((_, reject) => { rejectClose = reject })
      }
      return origRequest(method, params, opts)
    }

    sharedEngine.closeTimeoutMs = 40
    sharedEngine.unloadWaitTimeoutMs = 60
    const rpcStart = readRpcs().length
    await adapter.closeSession('a')

    // Recover A on recovery worker.
    const hA2 = await useTool('a', [...hA1, user('m3', 'call-tool')], 'm4', 'recovered-turn-1')
    const recWorker = sharedEngine.workerOf(adapter.live.get('a')?.engineSession)
    assert.ok(recWorker !== undefined)
    assert.equal(mcpA.server.listening, false)

    // Now the delayed session/close on the old shared peer rejects with an error (not unloaded!).
    rejectClose(new Error('session/close failed late'))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(sharedEngine.isUnloadWedged(peer, savedCliId), true, 'late session/close error must NOT clear quarantine on wedged peer')

    // Idle A and wake up again: must stay on recovery worker, NEVER reattach to old shared PID.
    await adapter.closeLive(adapter.live.get('a'), { idle: true })
    await useTool('a', [...hA2, user('m5', 'call-tool')], 'm6', 'recovered-turn-2')
    assert.equal(sharedEngine.workerOf(adapter.live.get('a')?.engineSession), recWorker)
    const sharedLoadsForA = readRpcs().slice(rpcStart).filter(entry => entry.pid === sharedPid && entry.method === 'session/load' && entry.params?.sessionId === savedCliId)
    assert.equal(sharedLoadsForA.length, 0, 'wedged shared PID must remain quarantined even after late session/close error')
  }

  // Part 2: Closed stdin AND async stdin write callback error both report reachedCli === false.
  for (const failureMode of ['stdin-ended', 'async-write-error']) {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), `dsb-r8-p1-2-${failureMode}-`)))
    const recordFile = join(cwd, 'rpc.jsonl')
    const records = {}
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      acpArgs: ['--keep-loaded-mcp', '--record', recordFile],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    await send('a', [user('m1', 'hello')])
    const engine = adapter.live.get('a').engine
    const readRpcs = () => {
      try {
        return readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      } catch {
        return []
      }
    }
    const beforePrompts = readRpcs().filter(entry => entry.method === 'session/prompt').length

    if (failureMode === 'stdin-ended') {
      engine.child.stdin.end()
    } else {
      const origWrite = engine.child.stdin.write.bind(engine.child.stdin)
      engine.child.stdin.write = (chunk, cb) => {
        if (String(chunk).includes('"session/prompt"')) {
          queueMicrotask(() => cb?.(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })))
          return false
        }
        return origWrite(chunk, cb)
      }
    }

    await assert.rejects(
      adapter.note('a', 'must not reach cli', AbortSignal.timeout(10_000)),
      (error) => {
        assert.equal(error?.reachedCli, false, `${failureMode}: unwritten note prompt must report reachedCli=false`)
        return true
      },
    )
    const afterPrompts = readRpcs().filter(entry => entry.method === 'session/prompt').length
    assert.equal(afterPrompts, beforePrompts, `${failureMode}: CLI must not receive session/prompt`)
  }
})

test('R10: recovery worker fallback to shared after crash, nested recovery, late idle close retire, and cwdPerProcess pinned maintenance', async (t) => {
  // Part 1 (R10 P1-1): Original shared peer finishes late unload, recovery worker crashes -> reopen on shared peer routes prompts to shared peer.
  {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r10-p1-1-')))
    const records = {}
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      acpArgs: ['--keep-loaded-mcp'],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    const useTool = async (id, messages, replyId, result) => {
      const call = await send(id, messages)
      assert.equal(call.calls[0]?.name, 'message_bot', call.text)
      const reply = toolResult(replyId, call.calls[0].id, result)
      const answer = await send(id, [...messages, reply])
      assert.equal(answer.text, `tool said: ${result}`)
      return [...messages, reply]
    }

    const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'init-a')
    await useTool('b', [user('m1', 'call-tool')], 'm2', 'keep-shared')

    const sharedEngine = adapter.live.get('a').engine
    const sharedPid = sharedEngine.child.pid
    const savedCliId = records.a.cliSessionId
    const sharedPeer = sharedEngine.peer

    let releaseLateClose
    const origRequest = sharedPeer.request.bind(sharedPeer)
    sharedPeer.request = (method, params, opts) => {
      if (method === 'session/close' && params?.sessionId === savedCliId) {
        return new Promise((resolve, reject) => {
          releaseLateClose = () => { origRequest(method, params, opts).then(resolve, reject) }
        })
      }
      return origRequest(method, params, opts)
    }

    sharedEngine.closeTimeoutMs = 40
    sharedEngine.unloadWaitTimeoutMs = 60
    await adapter.closeSession('a')

    // Recover A on recovery worker.
    const hA2 = await useTool('a', [...hA1, user('m3', 'call-tool')], 'm4', 'rec-turn')
    const recWorker = sharedEngine.workerOf(adapter.live.get('a')?.engineSession)
    assert.ok(recWorker !== undefined)

    // Original shared peer completes unload late (lifts quarantine), then recovery worker crashes.
    releaseLateClose()
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(sharedEngine.isUnloadWedged(sharedPeer, savedCliId), false)

    // Idle A so recovery worker is warm-retained, then crash recovery worker's child process.
    await adapter.closeLive(adapter.live.get('a'), { idle: true })
    const exited = new Promise(resolve => recWorker.child.once('close', resolve))
    recWorker.child.kill('SIGKILL')
    await exited
    await new Promise(resolve => setTimeout(resolve, 20))

    // Reopen A: shared peer is unblocked and recovery worker is dead -> opens back on shared peer and prompts succeed!
    const hA3 = await useTool('a', [...hA2, user('m5', 'call-tool')], 'm6', 'back-on-shared')
    assert.equal(sharedEngine.workerOf(adapter.live.get('a')?.engineSession), undefined, 'reopened session must belong to shared peer, not dead recovery worker')
    assert.equal(sharedEngine.child.pid, sharedPid)
    assert.equal(sharedEngine.recoveryWorkers.size, 0, 'dead stale recovery worker must be retired once shared peer owns session again')
    await useTool('a', [...hA3, user('m7', 'call-tool')], 'm8', 'shared-follow-up')
  }

  // Part 2 (R10 P1-2): Nested recovery when recovery worker R1's own session/close wedges -> routes prompts to R2 and closes cleanly.
  {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r10-p1-2-')))
    const records = {}
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      acpArgs: ['--keep-loaded-mcp'],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    const useTool = async (id, messages, replyId, result) => {
      const call = await send(id, messages)
      assert.equal(call.calls[0]?.name, 'message_bot', call.text)
      const reply = toolResult(replyId, call.calls[0].id, result)
      const answer = await send(id, [...messages, reply])
      assert.equal(answer.text, `tool said: ${result}`)
      return [...messages, reply]
    }

    const wedgePeerClose = (engine, cliSessionId) => {
      const peer = engine.peer
      const origRequest = peer.request.bind(peer)
      peer.request = (method, params, opts) => {
        if (method === 'session/close' && params?.sessionId === cliSessionId) {
          return new Promise((_, reject) => {
            const origClose = peer.close.bind(peer)
            peer.close = (err) => { origClose(err); reject(err) }
          })
        }
        return origRequest(method, params, opts)
      }
      engine.closeTimeoutMs = 40
      engine.unloadWaitTimeoutMs = 60
    }

    const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'shared-1')
    await useTool('b', [user('m1', 'call-tool')], 'm2', 'keep-b')

    const sharedEngine = adapter.live.get('a').engine
    const savedCliId = records.a.cliSessionId
    wedgePeerClose(sharedEngine, savedCliId)
    await adapter.closeSession('a')

    // Recover onto R1.
    const hA2 = await useTool('a', [...hA1, user('m3', 'call-tool')], 'm4', 'r1-turn')
    const r1 = sharedEngine.workerOf(adapter.live.get('a')?.engineSession)
    assert.ok(r1 !== undefined)
    const r1Pid = r1.child.pid

    // Idle A on R1, then wedge R1's own session/close and trigger explicit closeRetainedSession (leaving R1 wedged).
    await adapter.closeLive(adapter.live.get('a'), { idle: true })
    wedgePeerClose(r1, savedCliId)
    await sharedEngine.closeRetainedSession('a')

    // Reopen A: R1 is wedged -> must spawn nested R2 and route prompts to R2 without LOCAL_AGENT_EXIT.
    const hA3 = await useTool('a', [...hA2, user('m5', 'call-tool')], 'm6', 'r2-turn-1')
    const sessionOnR2 = adapter.live.get('a')?.engineSession
    assert.equal(sharedEngine.workerOf(sessionOnR2), r1)
    const r2 = r1.workerOf(sessionOnR2)
    assert.ok(r2 !== undefined && r2 !== r1)
    assert.notEqual(r2.child.pid, r1Pid)
    await useTool('a', [...hA3, user('m7', 'call-tool')], 'm8', 'r2-turn-2')

    // Explicit close must retire both R2 and R1 cleanly.
    await adapter.closeSession('a')
    assert.equal(r1.recoveryWorkers.size, 0, 'R2 must retire on explicit close')
    assert.equal(sharedEngine.recoveryWorkers.size, 0, 'R1 must retire once R2 is gone')
  }

  // Part 3 (R10 P2-1): Explicit close of idle session on recovery worker times out first, then late session/close settles -> retires recovery worker.
  {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r10-p2-1-')))
    const records = {}
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      acpArgs: ['--keep-loaded-mcp'],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    const useTool = async (id, messages, replyId, result) => {
      const call = await send(id, messages)
      assert.equal(call.calls[0]?.name, 'message_bot', call.text)
      const reply = toolResult(replyId, call.calls[0].id, result)
      const answer = await send(id, [...messages, reply])
      assert.equal(answer.text, `tool said: ${result}`)
      return [...messages, reply]
    }

    const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'init-a')
    await useTool('b', [user('m1', 'call-tool')], 'm2', 'keep-b')

    const sharedEngine = adapter.live.get('a').engine
    const savedCliId = records.a.cliSessionId
    const sharedPeer = sharedEngine.peer
    const origSharedReq = sharedPeer.request.bind(sharedPeer)
    sharedPeer.request = (method, params, opts) => {
      if (method === 'session/close' && params?.sessionId === savedCliId) {
        return new Promise((_, reject) => {
          const origClose = sharedPeer.close.bind(sharedPeer)
          sharedPeer.close = (err) => { origClose(err); reject(err) }
        })
      }
      return origSharedReq(method, params, opts)
    }
    sharedEngine.closeTimeoutMs = 40
    sharedEngine.unloadWaitTimeoutMs = 60
    await adapter.closeSession('a')

    // Recover onto R1, then go idle so R1 holds retained MCP.
    await useTool('a', [...hA1, user('m3', 'call-tool')], 'm4', 'r1-active')
    const r1 = sharedEngine.workerOf(adapter.live.get('a')?.engineSession)
    assert.ok(r1 !== undefined)
    await adapter.closeLive(adapter.live.get('a'), { idle: true })
    assert.equal(r1.retainedMcps.has('a'), true)

    // Delay R1's session/close past closeTimeoutMs, then resolve it late.
    let resolveR1Close
    const r1Peer = r1.peer
    const origR1Req = r1Peer.request.bind(r1Peer)
    r1Peer.request = (method, params, opts) => {
      if (method === 'session/close' && params?.sessionId === savedCliId) {
        return new Promise((resolve) => { resolveR1Close = resolve })
      }
      return origR1Req(method, params, opts)
    }
    r1.closeTimeoutMs = 40
    const r1Exited = new Promise(resolve => r1.child.once('close', resolve))

    const closedImmediate = await sharedEngine.closeRetainedSession('a')
    assert.equal(closedImmediate, false, 'should time out initially while session/close is pending')
    assert.equal(r1.retired, false)

    // Now the late session/close confirms unload -> must clear keepWarm and retire/exit R1.
    resolveR1Close({})
    await r1Exited
    assert.equal(r1.keepWarm, false)
    assert.equal(r1.retired, true)
    assert.equal(sharedEngine.recoveryWorkers.size, 0)
  }

  // Part 4 (R10 P2-2): cwdPerProcess maintenance (note) reuses recovery worker's retained MCP without LOCAL_AGENT_PEER_MISMATCH or spawning an isolated process.
  {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r10-p2-2-')))
    const recordFile = join(cwd, 'rpc.jsonl')
    const records = {}
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      specPatch: () => ({ cwdPerProcess: true }),
      acpArgs: ['--keep-loaded-mcp', '--record', recordFile],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    const useTool = async (id, messages, replyId, result) => {
      const call = await send(id, messages)
      assert.equal(call.calls[0]?.name, 'message_bot', call.text)
      const reply = toolResult(replyId, call.calls[0].id, result)
      const answer = await send(id, [...messages, reply])
      assert.equal(answer.text, `tool said: ${result}`)
      return [...messages, reply]
    }
    const readRpcs = () => {
      try {
        return readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      } catch {
        return []
      }
    }

    const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'cwd-a1')
    await useTool('b', [user('m1', 'call-tool')], 'm2', 'cwd-b1')

    const coord = adapter.live.get('a').engine
    const cwdWorker = coord.workers.get(cwd)
    const savedCliId = records.a.cliSessionId
    const peer = cwdWorker.peer
    const origReq = peer.request.bind(peer)
    peer.request = (method, params, opts) => {
      if (method === 'session/close' && params?.sessionId === savedCliId) {
        return new Promise((_, reject) => {
          const origClose = peer.close.bind(peer)
          peer.close = (err) => { origClose(err); reject(err) }
        })
      }
      return origReq(method, params, opts)
    }
    cwdWorker.closeTimeoutMs = 40
    cwdWorker.unloadWaitTimeoutMs = 60
    await adapter.closeSession('a')

    // Recover A on recovery worker under cwdWorker, then idle A so recovery worker holds retained MCP.
    await useTool('a', [...hA1, user('m3', 'call-tool')], 'm4', 'cwd-rec-1')
    const recWorker = cwdWorker.workerOf(adapter.live.get('a')?.engineSession)
    assert.ok(recWorker !== undefined)
    const recPid = recWorker.child.pid
    await adapter.closeLive(adapter.live.get('a'), { idle: true })

    // Run maintenance note(): must reuse recWorker's PID without spawning any isolated process.
    const rpcBeforeNote = readRpcs().length
    const noteText = await adapter.note('a', 'handoff on recovered cwdPerProcess', AbortSignal.timeout(10_000))
    assert.equal(noteText, 'ok: handoff on recovered cwdPerProcess')
    const notePrompts = readRpcs().slice(rpcBeforeNote).filter(entry => entry.method === 'session/prompt')
    assert.equal(notePrompts.length, 1)
    assert.equal(notePrompts[0].pid, recPid, 'note() must execute on recovery worker PID instead of spawning an isolated worker')
    assert.equal(recWorker.retainedMcps.has('a'), true, 'MCP must remain retained on recovery worker after maintenance')
  }
})

test('R11: peer-scoped unload never closes another cwd worker MCP, and returning to shared cleans nested recovery subtree', async (t) => {
  // Part 1 (R11 P1): Unload confirmation on cwd B must NEVER close retained MCP on cwd A whose own unload failed.
  {
    const cwdA = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r11-p1-a-')))
    const cwdB = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r11-p1-b-')))
    const stateFile = join(cwdA, 'acp-state.json')
    const records = {}
    let activeCwd = cwdA
    const adapter = makeAdapter({
      records,
      cwdFor: async (id) => (id === 'keepA' ? cwdA : id === 'keepB' ? cwdB : activeCwd),
      specPatch: () => ({ cwdPerProcess: true }),
      acpArgs: ['--keep-loaded-mcp', `--state-file=${stateFile}`],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwdA, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
      rmSync(cwdB, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    const useTool = async (id, messages, replyId, result) => {
      const call = await send(id, messages)
      assert.equal(call.calls[0]?.name, 'message_bot', call.text)
      const reply = toolResult(replyId, call.calls[0].id, result)
      const answer = await send(id, [...messages, reply])
      assert.equal(answer.text, `tool said: ${result}`)
      return [...messages, reply]
    }

    // Keep both cwdA and cwdB workers alive via companion sessions.
    await send('keepA', [user('ka1', 'hello keepA')])
    await send('keepB', [user('kb1', 'hello keepB')])

    const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'cwdA-turn1')
    const coord = adapter.live.get('a').engine
    const workerA = coord.workers.get(cwdA)
    const savedCliId = records.a.cliSessionId
    const mcpA = adapter.live.get('a').mcp

    // Make cwdA's session/close fail for session 'a' so workerA retains mcpA on close/switch.
    const origReqA = workerA.peer.request.bind(workerA.peer)
    workerA.peer.request = (method, params, opts) => {
      if (method === 'session/close' && params?.sessionId === savedCliId) {
        return Promise.reject(new Error('cwdA cannot unload'))
      }
      return origReqA(method, params, opts)
    }

    // Idle 'a' on cwdA (retaining mcpA), then switch 'a' to cwdB so workerB owns 'a' (workerA's close fails so workerA keeps mcpA).
    await adapter.closeLive(adapter.live.get('a'), { idle: true })
    assert.equal(workerA.retainedMcps.has('a'), true)

    activeCwd = cwdB
    await send('a', [...hA1, user('mb1', 'warm on cwdB')])
    assert.equal(mcpA.server.listening, true, 'switching to cwdB while cwdA unload fails must keep mcpA listening')
    const workerB = coord.workers.get(cwdB)
    let releasePromptB
    let promptEnteredB
    const promptStartedB = new Promise(resolve => { promptEnteredB = resolve })
    const origReqB = workerB.peer.request.bind(workerB.peer)
    workerB.peer.request = (method, params, opts) => {
      if (method === 'session/prompt' && params?.sessionId === savedCliId) {
        promptEnteredB()
        return new Promise((resolve, reject) => {
          releasePromptB = () => { origReqB(method, params, opts).then(resolve, reject) }
        })
      }
      return origReqB(method, params, opts)
    }

    const notePromise = adapter.note('a', 'note on cwdB', AbortSignal.timeout(10_000)).catch(error => error)
    await promptStartedB
    // Unload on cwdB succeeds during closeSession('a'), while cwdA's unload fails.
    const closing = adapter.closeSession('a')
    releasePromptB()
    await closing
    workerB.peer.request = origReqB
    assert.ok((await notePromise) instanceof Error)

    // Crucial: cwdA's retained MCP listener MUST remain alive because cwdA never confirmed unload!
    assert.equal(mcpA.server.listening, true, 'cwdB unload confirmation must NOT close cwdA retained MCP listener')
    assert.equal(workerA.retainedMcps.has('a'), true)

    // Returning to cwdA rebinds mcpA and executes team tools without fetch failed!
    activeCwd = cwdA
    await useTool('a', [...hA1, user('m3', 'call-tool')], 'm4', 'cwdA-still-works')

    // R12 P2: When cwdA retains mcpA again, switch to cwdB (so live.mcp !== undefined on cwdB),
    // restore cwdA's unload capability, and call closeSession('a') ONCE -> must sweep BOTH cwdB and cwdA!
    await adapter.closeLive(adapter.live.get('a'), { idle: true })
    activeCwd = cwdB
    await send('a', [...hA1, user('mb2', 'active with live.mcp on cwdB')])
    assert.ok(adapter.live.get('a')?.mcp !== undefined)
    workerA.peer.request = origReqA
    await adapter.closeSession('a')
    assert.equal(workerA.retainedMcps.has('a'), false, 'single closeSession() with live.mcp must also sweep retained entry on other cwd worker')
    assert.equal(mcpA.server.listening, false)
  }

  // Part 2 (R11 P2): Returning to shared peer after nested recovery (R1 -> R2) cleans up idle R1/R2 subtree instead of orphaning it.
  {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-r11-p2-')))
    const records = {}
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      acpArgs: ['--keep-loaded-mcp'],
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    const useTool = async (id, messages, replyId, result) => {
      const call = await send(id, messages)
      assert.equal(call.calls[0]?.name, 'message_bot', call.text)
      const reply = toolResult(replyId, call.calls[0].id, result)
      const answer = await send(id, [...messages, reply])
      assert.equal(answer.text, `tool said: ${result}`)
      return [...messages, reply]
    }

    const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'shared-1')
    await useTool('b', [user('m1', 'call-tool')], 'm2', 'keep-b')

    const sharedEngine = adapter.live.get('a').engine
    const savedCliId = records.a.cliSessionId
    const sharedPeer = sharedEngine.peer

    // Delay shared peer's session/close so we can release it later.
    let releaseSharedClose
    const origSharedReq = sharedPeer.request.bind(sharedPeer)
    sharedPeer.request = (method, params, opts) => {
      if (method === 'session/close' && params?.sessionId === savedCliId) {
        return new Promise((resolve, reject) => {
          releaseSharedClose = () => { origSharedReq(method, params, opts).then(resolve, reject) }
        })
      }
      return origSharedReq(method, params, opts)
    }
    sharedEngine.closeTimeoutMs = 40
    sharedEngine.unloadWaitTimeoutMs = 60
    await adapter.closeSession('a')

    // Recover onto R1, then wedge R1 and recover onto nested R2.
    const hA2 = await useTool('a', [...hA1, user('m3', 'call-tool')], 'm4', 'r1-turn')
    const r1 = sharedEngine.workerOf(adapter.live.get('a')?.engineSession)
    assert.ok(r1 !== undefined)
    await adapter.closeLive(adapter.live.get('a'), { idle: true })

    const origR1Req = r1.peer.request.bind(r1.peer)
    r1.peer.request = (method, params, opts) => {
      if (method === 'session/close' && params?.sessionId === savedCliId) {
        return new Promise((_, reject) => {
          const origClose = r1.peer.close.bind(r1.peer)
          r1.peer.close = (err) => { origClose(err); reject(err) }
        })
      }
      return origR1Req(method, params, opts)
    }
    r1.closeTimeoutMs = 40
    r1.unloadWaitTimeoutMs = 60
    await sharedEngine.closeRetainedSession('a')

    const hA3 = await useTool('a', [...hA2, user('m5', 'call-tool')], 'm6', 'r2-turn')
    const r2 = r1.workerOf(adapter.live.get('a')?.engineSession)
    assert.ok(r2 !== undefined)

    // Idle on R2, then crash R2 (leaving R2 with 0 retainedMcps/sessions but keepWarm=true under R1)
    // and release shared peer's late close so next turn opens back on shared peer.
    await adapter.closeLive(adapter.live.get('a'), { idle: true })
    const r2Exited = new Promise(resolve => r2.child.once('close', resolve))
    r2.child.kill('SIGKILL')
    await r2Exited
    releaseSharedClose()
    await new Promise(resolve => setTimeout(resolve, 40))

    // Next turn opens back on shared peer -> nested idle subtree (R2 & R1) must retire cleanly!
    await useTool('a', [...hA3, user('m7', 'call-tool')], 'm8', 'back-on-shared')
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(r1.recoveryWorkers.size, 0, 'idle nested R2 must retire when returning to shared peer')
    assert.equal(sharedEngine.recoveryWorkers.size, 0, 'idle outer R1 must retire once R2 retires')
  }
})
